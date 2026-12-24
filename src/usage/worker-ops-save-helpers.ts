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
import { resolveHydratedModelInfo } from './model-hydration-cache.js';
import { compactUnitPrice, isSyntheticRecoveredDb } from './worker-validation.js';
import {
    selectFirstEventSeq,
    type RateProfileEncoder,
} from './ledger-storage.js';
import { v3RowToLedgerEvent } from './ledger-schema-v3.js';

export interface CanonicalCandidateRow {
    event_key: string;
    timestamp: number;
    observed_at: number;
    created_seq: number;
    updated_seq: number;
    parsed: LedgerEvent;
}

export function decodeStoredEventRow(row: Record<string, unknown> | undefined): CanonicalCandidateRow | undefined {
    if (!row || typeof row.event_key !== 'string' || !row.event_key) return undefined;
    return {
        event_key: row.event_key,
        timestamp: Number(row.timestamp ?? 0),
        observed_at: Number(row.observed_at ?? 0),
        created_seq: Number(row.created_seq ?? 0),
        updated_seq: Number(row.updated_seq ?? 0),
        parsed: v3RowToLedgerEvent(row),
    };
}

export function findLegacyCanonicalFallback(
    event: LedgerEvent,
    byLegacyKey: ReturnType<DatabaseSync['prepare']>,
    selectExistingAlias: ReturnType<DatabaseSync['prepare']>,
): CanonicalCandidateRow | undefined {
    const legacyCanonRows = byLegacyKey.all(event.event_key!, event.event_key!) as Array<Record<string, unknown>>;
    const compatibleCanonRows: CanonicalCandidateRow[] = [];
    for (const rawRow of legacyCanonRows) {
        const row = decodeStoredEventRow(rawRow);
        if (!row) continue;
        if (selectExistingAlias.get(row.event_key)) continue;
        if (row.parsed.legacy_event_key !== event.event_key) continue;
        if (isCompatibleLegacyEventMatch(event, row.parsed)) {
            compatibleCanonRows.push(row);
        } else {
            return undefined;
        }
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
    ) as Array<Record<string, unknown>>;
    const compatibleExecRows: CanonicalCandidateRow[] = [];
    for (const rawRow of slotRows) {
        const row = decodeStoredEventRow(rawRow);
        if (!row) continue;
        if (selectExistingAlias.get(row.event_key)) continue;
        if (isCompatibleExecutionBackfillMatch(row.parsed, event)) {
            compatibleExecRows.push(row);
            if (compatibleExecRows.length > 1) break;
        }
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

    return function applyRateLockForEvent(
        finalKey: string,
        finalEvent: LedgerEvent,
        knownFirstSeq?: number | null,
    ): void {
        if (!billingPrices || finalEvent.timestamp_seconds <= 0 || isSyntheticRecoveredDb(finalEvent.db_file)) return;
        const resolveFirstSeq = (): number | undefined => {
            if (typeof knownFirstSeq === 'number' && knownFirstSeq > 0) return knownFirstSeq;
            return selectFirstEventSeq(db, finalKey, {
                fromEvents: firstSequenceFromEvents,
                fromRevisions: firstSequence,
            });
        };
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
                onLockWritten(finalKey, nextUsd, locked, resolveFirstSeq());
            }
            return;
        }
        const normalizedModel = resolveHydratedModelInfo(finalEvent.model).resolved;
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
            onLockWritten(finalKey, nextUsd, compactPriceObj, resolveFirstSeq());
        }
    };
}
