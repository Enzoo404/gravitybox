import type { DatabaseSync } from 'node:sqlite';
import type { LedgerEvent } from '../usage-ledger.js';
import type { LocalSourceReceipt, SyncReceipt } from '../usage-types.js';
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

export interface ExistingAliasLookup {
    get(legacyKey: string): unknown;
}

export interface SaveAliasTracker {
    hasAny(): boolean;
    getTarget(legacyKey: string): string | undefined;
    getExistingRow(legacyKey: string): { event_key: string } | undefined;
    readonly existingAliasLookup: ExistingAliasLookup;
    getCanonicalRow(eventKey: string): CanonicalCandidateRow | undefined;
    deleteSelf(key: string): number;
    writeAlias(legacyKey: string, targetKey: string, seq: number): number;
    redirectTarget(newTargetKey: string, oldTargetKey: string): number;
}

const MAX_IN_MEMORY_ALIAS_MAP_ENTRIES = 4096;

export function createSaveAliasTracker(params: {
    db: DatabaseSync;
    previous: ReturnType<DatabaseSync['prepare']>;
    selectExistingAlias: ReturnType<DatabaseSync['prepare']>;
    deleteSelfAlias: ReturnType<DatabaseSync['prepare']>;
    redirectAlias: ReturnType<DatabaseSync['prepare']>;
    aliasWrite: (legacyKey: string, targetKey: string, seq: number) => { changes?: number | bigint };
}): SaveAliasTracker {
    const { db, previous, selectExistingAlias, deleteSelfAlias, redirectAlias, aliasWrite } = params;
    const initialRows = db
        .prepare(`SELECT legacy_key, event_key FROM event_aliases LIMIT ${MAX_IN_MEMORY_ALIAS_MAP_ENTRIES + 1}`)
        .all() as Array<{ legacy_key?: unknown; event_key?: unknown }>;
    let hasAnyAliases = initialRows.length > 0;
    let inMemoryExact = initialRows.length <= MAX_IN_MEMORY_ALIAS_MAP_ENTRIES;
    let aliasMap: Map<string, string> | null = inMemoryExact ? new Map<string, string>() : null;
    if (aliasMap) {
        for (const row of initialRows) {
            const lk = typeof row.legacy_key === 'string' ? row.legacy_key : '';
            const ek = typeof row.event_key === 'string' ? row.event_key : '';
            if (lk && ek) aliasMap.set(lk, ek);
        }
    }

    const getTarget = (legacyKey: string): string | undefined => {
        if (!hasAnyAliases || !legacyKey) return undefined;
        if (inMemoryExact && aliasMap) {
            return aliasMap.get(legacyKey);
        }
        const row = selectExistingAlias.get(legacyKey) as { event_key?: unknown } | undefined;
        return typeof row?.event_key === 'string' && row.event_key ? row.event_key : undefined;
    };

    const getExistingRow = (legacyKey: string): { event_key: string } | undefined => {
        const target = getTarget(legacyKey);
        return target ? { event_key: target } : undefined;
    };

    const existingAliasLookup: ExistingAliasLookup = {
        get: (legacyKey: string) => getExistingRow(legacyKey),
    };

    return {
        hasAny: () => hasAnyAliases,
        getTarget,
        getExistingRow,
        existingAliasLookup,
        getCanonicalRow(eventKey: string): CanonicalCandidateRow | undefined {
            const target = getTarget(eventKey);
            if (!target || target === eventKey) return undefined;
            return decodeStoredEventRow(previous.get(target) as Record<string, unknown> | undefined);
        },
        deleteSelf(key: string): number {
            if (!hasAnyAliases || !key) return 0;
            if (inMemoryExact && aliasMap) {
                if (!aliasMap.has(key)) return 0;
                const changes = Number(deleteSelfAlias.run(key).changes ?? 0);
                aliasMap.delete(key);
                if (aliasMap.size === 0) hasAnyAliases = false;
                return changes;
            }
            if (!selectExistingAlias.get(key)) return 0;
            return Number(deleteSelfAlias.run(key).changes ?? 0);
        },
        writeAlias(legacyKey: string, targetKey: string, seq: number): number {
            const changes = Number(aliasWrite(legacyKey, targetKey, seq).changes ?? 0);
            if (changes > 0) {
                hasAnyAliases = true;
                if (inMemoryExact && aliasMap) {
                    aliasMap.set(legacyKey, targetKey);
                    if (aliasMap.size > MAX_IN_MEMORY_ALIAS_MAP_ENTRIES) {
                        inMemoryExact = false;
                        aliasMap = null;
                    }
                }
            }
            return changes;
        },
        redirectTarget(newTargetKey: string, oldTargetKey: string): number {
            if (!hasAnyAliases || !oldTargetKey || newTargetKey === oldTargetKey) return 0;
            if (inMemoryExact && aliasMap) {
                let hasMatch = false;
                for (const target of aliasMap.values()) {
                    if (target === oldTargetKey) {
                        hasMatch = true;
                        break;
                    }
                }
                if (!hasMatch) return 0;
                const changes = Number(redirectAlias.run(newTargetKey, oldTargetKey).changes ?? 0);
                if (changes > 0) {
                    for (const [lk, target] of aliasMap.entries()) {
                        if (target === oldTargetKey) aliasMap.set(lk, newTargetKey);
                    }
                }
                return changes;
            }
            return Number(redirectAlias.run(newTargetKey, oldTargetKey).changes ?? 0);
        },
    };
}

export function isCleanSqlPushdownRateLock(
    price: ApiPricing,
    usd: number,
    totalTokens: number,
    cacheWriteTokens: number,
): boolean {
    if (!Number.isFinite(usd) || usd < 0) return false;
    if (usd === 0 && totalTokens > 0) {
        const verification = price.provenance?.verification;
        if (verification !== 'user' && verification !== 'confirmed') return false;
    }
    if (cacheWriteTokens > 0) {
        if (typeof price.cacheWrite !== 'number' || !Number.isFinite(price.cacheWrite) || price.cacheWrite < 0) {
            return false;
        }
        if (Array.isArray(price.contextTiers)) {
            for (const tier of price.contextTiers) {
                if (
                    tier &&
                    typeof tier.cacheWrite === 'number' &&
                    (!Number.isFinite(tier.cacheWrite) || tier.cacheWrite < 0)
                ) {
                    return false;
                }
            }
        }
    }
    return true;
}

export function findLegacyCanonicalFallback(
    event: LedgerEvent,
    byLegacyKey: ReturnType<DatabaseSync['prepare']>,
    selectExistingAlias: ExistingAliasLookup,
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
    selectExistingAlias: ExistingAliasLookup,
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

export function writeSaveReceiptsInTx(
    db: DatabaseSync,
    receiptList: readonly SyncReceipt[],
    localSourceReceiptList: readonly LocalSourceReceipt[],
): { receiptsWritten: number; localSourceReceiptsWritten: number } {
    let receiptsWritten = 0;
    let localSourceReceiptsWritten = 0;
    if (receiptList.length > 0) {
        const upsertReceipt = db.prepare(
            'INSERT INTO sync_receipts(source_id,environment_id,cursor_offset,step_offset,last_modified_sec,step_count,committed_at,incomplete,unresolved_ts_offset) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET environment_id=excluded.environment_id,cursor_offset=excluded.cursor_offset,step_offset=excluded.step_offset,last_modified_sec=excluded.last_modified_sec,step_count=excluded.step_count,committed_at=excluded.committed_at,incomplete=excluded.incomplete,unresolved_ts_offset=excluded.unresolved_ts_offset WHERE excluded.committed_at > sync_receipts.committed_at OR (excluded.committed_at = sync_receipts.committed_at AND (excluded.cursor_offset > sync_receipts.cursor_offset OR (excluded.cursor_offset = sync_receipts.cursor_offset AND excluded.incomplete < sync_receipts.incomplete)))'
        );
        const upsertEnvReceipt = db.prepare(
            'INSERT INTO sync_receipts_by_env(environment_id,source_id,cursor_offset,step_offset,last_modified_sec,step_count,committed_at,incomplete,unresolved_ts_offset) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(environment_id,source_id) DO UPDATE SET cursor_offset=excluded.cursor_offset,step_offset=excluded.step_offset,last_modified_sec=excluded.last_modified_sec,step_count=excluded.step_count,committed_at=excluded.committed_at,incomplete=excluded.incomplete,unresolved_ts_offset=excluded.unresolved_ts_offset WHERE excluded.committed_at > sync_receipts_by_env.committed_at OR (excluded.committed_at = sync_receipts_by_env.committed_at AND (excluded.cursor_offset > sync_receipts_by_env.cursor_offset OR (excluded.cursor_offset = sync_receipts_by_env.cursor_offset AND excluded.incomplete < sync_receipts_by_env.incomplete)))'
        );
        for (const rec of receiptList) {
            const unresolvedTsOffset =
                typeof rec.unresolved_ts_offset === 'number' && Number.isSafeInteger(rec.unresolved_ts_offset) && rec.unresolved_ts_offset >= 0
                    ? rec.unresolved_ts_offset
                    : -1;
            upsertReceipt.run(
                rec.source_id,
                rec.environment_id,
                rec.cursor_offset,
                rec.step_offset,
                rec.last_modified_sec,
                rec.step_count,
                rec.committed_at,
                rec.incomplete ? 1 : 0,
                unresolvedTsOffset
            );
            upsertEnvReceipt.run(
                rec.environment_id,
                rec.source_id,
                rec.cursor_offset,
                rec.step_offset,
                rec.last_modified_sec,
                rec.step_count,
                rec.committed_at,
                rec.incomplete ? 1 : 0,
                unresolvedTsOffset
            );
            receiptsWritten++;
        }
    }
    if (localSourceReceiptList.length > 0) {
        const upsertLocalSourceReceipt = db.prepare(
            'INSERT INTO local_source_receipts(source_id,mtime_ms,size,wal_mtime_ms,wal_size,projection_version,committed_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET mtime_ms=excluded.mtime_ms,size=excluded.size,wal_mtime_ms=excluded.wal_mtime_ms,wal_size=excluded.wal_size,projection_version=excluded.projection_version,committed_at=excluded.committed_at'
        );
        for (const lrec of localSourceReceiptList) {
            upsertLocalSourceReceipt.run(
                lrec.source_id,
                lrec.mtime_ms,
                lrec.size,
                lrec.wal_mtime_ms,
                lrec.wal_size,
                lrec.projection_version,
                lrec.committed_at
            );
            localSourceReceiptsWritten++;
        }
    }
    return { receiptsWritten, localSourceReceiptsWritten };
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
    ): boolean {
        if (finalEvent.timestamp_seconds <= 0 || isSyntheticRecoveredDb(finalEvent.db_file)) return true;
        if (!billingPrices) return false;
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
            return isCleanSqlPushdownRateLock(locked, nextUsd, finalEvent.total_tokens, cw);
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
            return isCleanSqlPushdownRateLock(compactPriceObj, nextUsd, finalEvent.total_tokens, cw);
        }
        return false;
    };
}
