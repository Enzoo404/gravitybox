import type { DatabaseSync } from 'node:sqlite';
import type { LedgerEvent } from '../usage-ledger.js';
import {
    isCompatibleExecutionBackfillMatch,
} from '../usage-event-merge.js';
import {
    createLegacyRateLockVerifier,
    isCompatibleLegacyEventMatch,
    isUnpricedZeroSentinel,
    parseValidRateLockPriceJson,
} from '../usage-aggregate.js';
import {
    calculateEstimatedUsd,
    lookupPricingEntry,
    resolveContextTierPricing,
    resolvePricingForTimestamp,
    type ApiPricing,
    type ApiPricingEntry,
} from '../pricing.js';
import { resolveDatabaseModelFullName } from '../usage-types.js';
import { compactUnitPrice, isSyntheticRecoveredDb } from './worker-validation.js';
import {
    selectFirstEventSeq,
    type RateProfileEncoder,
} from './ledger-storage.js';

export interface CanonicalCandidateRow {
    event_key: string;
    timestamp: number;
    payload: string;
    observed_at: number;
    updated_seq: number;
}

export function findLegacyCanonicalFallback(
    event: LedgerEvent,
    byLegacyKey: ReturnType<DatabaseSync['prepare']>,
    selectExistingAlias: ReturnType<DatabaseSync['prepare']>,
): CanonicalCandidateRow | undefined {
    const legacyCanonRows = byLegacyKey.all(event.event_key!, event.event_key!) as unknown as CanonicalCandidateRow[];
    const compatibleCanonRows: CanonicalCandidateRow[] = [];
    for (const row of legacyCanonRows) {
        if (selectExistingAlias.get(row.event_key)) continue;
        try {
            const parsedRow = JSON.parse(String(row.payload)) as LedgerEvent;
            if (parsedRow.legacy_event_key !== event.event_key) continue;
            if (isCompatibleLegacyEventMatch(event, parsedRow)) {
                compatibleCanonRows.push(row);
            } else {
                return undefined;
            }
        } catch {}
    }
    return compatibleCanonRows.length === 1 ? compatibleCanonRows[0] : undefined;
}

export function findReverseExecutionCanonical(
    event: LedgerEvent,
    bySourceGenWithExecution: ReturnType<DatabaseSync['prepare']>,
    selectExistingAlias: ReturnType<DatabaseSync['prepare']>,
): CanonicalCandidateRow | undefined {
    if (
        event.execution ||
        !event.source_id ||
        typeof event.generation_index !== 'number' ||
        !Number.isSafeInteger(event.generation_index)
    ) {
        return undefined;
    }
    const slotRows = bySourceGenWithExecution.all(
        event.source_id,
        event.generation_index,
        event.event_key!
    ) as unknown as CanonicalCandidateRow[];
    const compatibleExecRows: CanonicalCandidateRow[] = [];
    for (const row of slotRows) {
        if (selectExistingAlias.get(row.event_key)) continue;
        try {
            const parsedRow = JSON.parse(String(row.payload)) as LedgerEvent;
            if (isCompatibleExecutionBackfillMatch(parsedRow, event)) {
                compatibleExecRows.push(row);
                if (compatibleExecRows.length > 1) break;
            }
        } catch {}
    }
    return compatibleExecRows.length === 1 ? compatibleExecRows[0] : undefined;
}

export function createSaveRateLockApplier(params: {
    db: DatabaseSync;
    billingPrices: Record<string, ApiPricingEntry> | undefined;
    selectRateLock: ReturnType<DatabaseSync['prepare']>;
    saveRateLock: ReturnType<DatabaseSync['prepare']>;
    rateEncoder: RateProfileEncoder;
    firstSequence: ReturnType<DatabaseSync['prepare']>;
    firstSequenceFromEvents: ReturnType<DatabaseSync['prepare']> | null;
    onLockWritten: (key: string, usd: number, price: ApiPricing, firstSeq: number | undefined) => void;
}) {
    const {
        db,
        billingPrices,
        selectRateLock,
        saveRateLock,
        rateEncoder,
        firstSequence,
        firstSequenceFromEvents,
        onLockWritten,
    } = params;
    const saveLegacyLockVerifier = createLegacyRateLockVerifier(db, { cacheResults: false });

    return function applyRateLockForEvent(finalKey: string, finalEvent: LedgerEvent): void {
        if (!billingPrices || finalEvent.timestamp_seconds <= 0 || isSyntheticRecoveredDb(finalEvent.db_file)) return;
        const rawLockRow = selectRateLock.get(finalKey) as { unit_price?: string; usd?: number } | undefined;
        const rawLock = rawLockRow && rawLockRow.unit_price !== undefined
            ? { unit_price: String(rawLockRow.unit_price), usd: Number(rawLockRow.usd) }
            : undefined;
        const canInheritLegacy = Boolean(
            !rawLock &&
            finalEvent.legacy_event_key &&
            saveLegacyLockVerifier.canInheritLegacyLock(finalKey, finalEvent.legacy_event_key, finalEvent)
        );
        const legacyLockRow = canInheritLegacy
            ? (selectRateLock.get(finalEvent.legacy_event_key!) as { unit_price?: string; usd?: number } | undefined)
            : undefined;
        const legacyLock = legacyLockRow && legacyLockRow.unit_price !== undefined
            ? { unit_price: String(legacyLockRow.unit_price), usd: Number(legacyLockRow.usd) }
            : undefined;
        const lockPriceJson = rawLock?.unit_price ?? legacyLock?.unit_price;
        // P2-01: Validate lock JSON shape safely so one corrupt historical lock never aborts an entire save batch.
        const locked = lockPriceJson ? parseValidRateLockPriceJson(lockPriceJson) : null;
        const zeroSentinel = isUnpricedZeroSentinel(locked);
        const cw = finalEvent.cache_write_tokens ?? 0;
        const lockedMissingCw = Boolean(
            locked &&
            cw > 0 &&
            (() => {
                const eff = resolveContextTierPricing(locked, finalEvent.input_tokens + finalEvent.cached_tokens + cw);
                return !Number.isFinite(eff.cacheWrite) || eff.cacheWrite! < 0;
            })()
        );
        const canReuseLocked = Boolean(locked && !zeroSentinel && !lockedMissingCw);
        if (canReuseLocked && locked) {
            const preservedUsd = !finalEvent.source_id && rawLock?.usd !== undefined && rawLock?.usd !== null
                ? Number(rawLock.usd)
                : null;
            const nextUsd = preservedUsd !== null && Number.isFinite(preservedUsd)
                ? preservedUsd
                : calculateEstimatedUsd(
                    finalEvent.input_tokens,
                    finalEvent.output_tokens,
                    finalEvent.cached_tokens,
                    locked,
                    cw
                );
            if (!rawLock || Number(rawLock.usd) !== nextUsd) {
                saveRateLock.run(finalKey, rateEncoder.encode(lockPriceJson!), nextUsd);
                const firstSeq = selectFirstEventSeq(db, finalKey, {
                    fromEvents: firstSequenceFromEvents,
                    fromRevisions: firstSequence,
                });
                onLockWritten(finalKey, nextUsd, locked, firstSeq);
            }
            return;
        }
        const normalizedModel = resolveDatabaseModelFullName(finalEvent.model, null);
        const priceEntry = lookupPricingEntry(billingPrices, normalizedModel)?.entry;
        const resolvedPrice = resolvePricingForTimestamp(priceEntry, finalEvent.timestamp_seconds, normalizedModel);
        const effectivePrice = resolvedPrice
            ? resolveContextTierPricing(resolvedPrice, finalEvent.input_tokens + finalEvent.cached_tokens + cw)
            : null;
        if (
            resolvedPrice &&
            !isUnpricedZeroSentinel(resolvedPrice) &&
            effectivePrice &&
            (cw === 0 || (Number.isFinite(effectivePrice.cacheWrite) && effectivePrice.cacheWrite! >= 0))
        ) {
            const nextUsd = calculateEstimatedUsd(
                finalEvent.input_tokens,
                finalEvent.output_tokens,
                finalEvent.cached_tokens,
                resolvedPrice,
                cw
            );
            const compactPriceObj = compactUnitPrice(resolvedPrice);
            const compactJson = JSON.stringify(compactPriceObj);
            saveRateLock.run(finalKey, rateEncoder.encode(compactJson), nextUsd);
            const firstSeq = selectFirstEventSeq(db, finalKey, {
                fromEvents: firstSequenceFromEvents,
                fromRevisions: firstSequence,
            });
            onLockWritten(finalKey, nextUsd, compactPriceObj, firstSeq);
        }
    };
}
