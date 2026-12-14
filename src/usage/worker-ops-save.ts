import type { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { LedgerEvent } from '../usage-ledger.js';
import {
    computeEmptyExecutionCandidateKeys,
    computeEmptyExecutionEventKey,
    isCompatibleExecutionBackfillMatch,
    olderObservationEnrichesNewer,
    shouldIncomingEventReplaceValues,
} from '../usage-event-merge.js';
import {
    UPSERT_EVENT_INDEX_SQL,
    createLegacyRateLockVerifier,
    getActiveEventIndexBackfillCursor,
    invalidateAggregateIndexCache,
    isCompatibleLegacyEventMatch,
    isEventIndexCurrent,
    isUnpricedZeroSentinel,
    markEventIndexSynced,
    parseValidRateLockPriceJson,
    runUpsertEventIndex,
    safeRollback,
} from '../usage-aggregate.js';
import { settlePendingRevalueJournal } from '../usage-revalue.js';
import {
    calculateEstimatedUsd,
    lookupPricingEntry,
    resolveContextTierPricing,
    resolvePricingForTimestamp,
    type ApiPricing,
    type ApiPricingEntry,
} from '../pricing.js';
import { resolveDatabaseModelFullName, type LocalSourceReceipt, type SyncReceipt } from '../usage-types.js';
import {
    areSameKeyEventsCompatible,
    buildConflictScopedEventKey,
    resolveConflictScopedEventKey,
    selectCompatibleConflictCandidate,
} from '../remote-observation-store.js';
import { bt } from '../i18n.js';
import {
    compactUnitPrice,
    getDbIdentity,
    hasCompletedLegacyImport,
    isSyntheticRecoveredDb,
    refreshImportedRatesStamp,
    syncRateLocksJsonMirrorIfBounded,
    validLedgerEvent,
    validLocalSourceReceipt,
    validSyncReceipt,
} from './worker-validation.js';
import {
    ensureImportedLegacyRates,
    findMatchingLegacyRows,
    mergeLegacyMetadataIntoEvent,
    prepareAliasWrite,
    reconcileDuplicateLegacyAliases,
    repairConflictingLegacyAliases,
    type LegacyCandidateRow,
} from './worker-legacy-migration.js';

export function handleSaveOp(
    db: DatabaseSync,
    path: string,
    events: unknown,
    options: {
        receipts?: unknown[];
        localSourceReceipts?: unknown[];
        billingPrices?: Record<string, ApiPricingEntry>;
    } | undefined,
    getLegacyEvents: () => LedgerEvent[]
) {
    if (!hasCompletedLegacyImport(db)) {
        getLegacyEvents();
    }
    try {
        settlePendingRevalueJournal(db, path);
        refreshImportedRatesStamp(path, db);
    } catch {
        // 磁盘异常导致重估回执暂无法落盘时，不阻断正常使用事件入账；后续 revalue 入口会再次结算
    }
    reconcileDuplicateLegacyAliases(db);
    repairConflictingLegacyAliases(db);
    const eventList: LedgerEvent[] = Array.isArray(events) ? (events as LedgerEvent[]) : [];
    if (!eventList.every(validLedgerEvent)) {
        throw Error(bt('ledger.err.invalid_usage_event'));
    }
    const receiptList: SyncReceipt[] = Array.isArray(options?.receipts) ? (options.receipts as SyncReceipt[]) : [];
    if (!receiptList.every(validSyncReceipt)) {
        throw Error(bt('ledger.err.invalid_usage_event'));
    }
    const localSourceReceiptList: LocalSourceReceipt[] = Array.isArray(options?.localSourceReceipts)
        ? (options.localSourceReceipts as LocalSourceReceipt[])
        : [];
    if (!localSourceReceiptList.every(validLocalSourceReceipt)) {
        throw Error(bt('ledger.err.invalid_usage_event'));
    }
    const billingPrices: Record<string, ApiPricingEntry> | undefined =
        options?.billingPrices && typeof options.billingPrices === 'object' ? options.billingPrices : undefined;
    const ratesPath = join(dirname(path), 'usage-rate-locks.json');
    if (billingPrices) {
        ensureImportedLegacyRates(db, path);
    } else if (existsSync(ratesPath)) {
        try { ensureImportedLegacyRates(db, path); } catch {}
    }

    const upsert = db.prepare('INSERT INTO events(event_key,timestamp,account_id,model,payload,observed_at) VALUES(?,?,?,?,?,?) ON CONFLICT(event_key) DO UPDATE SET timestamp=excluded.timestamp,account_id=excluded.account_id,model=excluded.model,payload=excluded.payload,observed_at=excluded.observed_at WHERE payload<>excluded.payload');
    const updateObserved = db.prepare('UPDATE events SET observed_at=MAX(observed_at,?) WHERE event_key=?');
    const revision = db.prepare('INSERT INTO event_revisions(event_key,timestamp,payload) VALUES(?,?,?)');
    const previous = db.prepare('SELECT payload,observed_at FROM events WHERE event_key=?');
    const byLegacyKey = db.prepare("SELECT event_key,payload,observed_at FROM events WHERE json_extract(payload,'$.legacy_event_key')=? AND event_key<>?");
    const bySourceGen = db.prepare("SELECT event_key,payload,observed_at FROM events WHERE json_extract(payload,'$.source_id')=? AND json_extract(payload,'$.generation_index')=? AND event_key<>?");
    const bySourceGenWithExecution = db.prepare("SELECT event_key,payload,observed_at FROM events WHERE json_extract(payload,'$.source_id')=? AND json_extract(payload,'$.generation_index')=? AND COALESCE(json_extract(payload,'$.execution'),'')<>'' AND event_key<>?");
    const copyLock = db.prepare('INSERT OR IGNORE INTO rate_locks(event_key,unit_price,usd) SELECT ?,unit_price,usd FROM rate_locks WHERE event_key=?');
    const alias = prepareAliasWrite(db);
    const redirectAlias = db.prepare('UPDATE event_aliases SET event_key=? WHERE event_key=?');
    const deleteSelfAlias = db.prepare('DELETE FROM event_aliases WHERE legacy_key=?');
    const selectCanonicalByAlias = db.prepare('SELECT a.event_key, e.payload, e.observed_at FROM event_aliases a JOIN events e ON e.event_key=a.event_key WHERE a.legacy_key=? AND a.event_key<>?');
    const selectExistingAlias = db.prepare('SELECT event_key FROM event_aliases WHERE legacy_key=?');
    const selectRateLock = db.prepare('SELECT unit_price,usd FROM rate_locks WHERE event_key=?');
    const saveRateLock = db.prepare('INSERT INTO rate_locks(event_key,unit_price,usd) VALUES(?,?,?) ON CONFLICT(event_key) DO UPDATE SET unit_price=excluded.unit_price,usd=excluded.usd');
    const firstSequence = db.prepare('SELECT MIN(seq) AS seq FROM event_revisions WHERE event_key=?');
    db.exec(
        "CREATE TABLE IF NOT EXISTS sync_receipts_by_env(environment_id TEXT NOT NULL, source_id TEXT NOT NULL, cursor_offset INTEGER NOT NULL DEFAULT 0, step_offset INTEGER NOT NULL DEFAULT 0, last_modified_sec REAL NOT NULL DEFAULT 0, step_count INTEGER NOT NULL DEFAULT 0, committed_at INTEGER NOT NULL DEFAULT 0, incomplete INTEGER NOT NULL DEFAULT 0, unresolved_ts_offset INTEGER NOT NULL DEFAULT -1, PRIMARY KEY(environment_id, source_id));"
    );
    const upsertReceipt = db.prepare(
        'INSERT INTO sync_receipts(source_id,environment_id,cursor_offset,step_offset,last_modified_sec,step_count,committed_at,incomplete,unresolved_ts_offset) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET environment_id=excluded.environment_id,cursor_offset=excluded.cursor_offset,step_offset=excluded.step_offset,last_modified_sec=excluded.last_modified_sec,step_count=excluded.step_count,committed_at=excluded.committed_at,incomplete=excluded.incomplete,unresolved_ts_offset=excluded.unresolved_ts_offset WHERE excluded.committed_at > sync_receipts.committed_at OR (excluded.committed_at = sync_receipts.committed_at AND (excluded.cursor_offset > sync_receipts.cursor_offset OR (excluded.cursor_offset = sync_receipts.cursor_offset AND excluded.incomplete < sync_receipts.incomplete)))'
    );
    const upsertEnvReceipt = db.prepare(
        'INSERT INTO sync_receipts_by_env(environment_id,source_id,cursor_offset,step_offset,last_modified_sec,step_count,committed_at,incomplete,unresolved_ts_offset) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(environment_id,source_id) DO UPDATE SET cursor_offset=excluded.cursor_offset,step_offset=excluded.step_offset,last_modified_sec=excluded.last_modified_sec,step_count=excluded.step_count,committed_at=excluded.committed_at,incomplete=excluded.incomplete,unresolved_ts_offset=excluded.unresolved_ts_offset WHERE excluded.committed_at > sync_receipts_by_env.committed_at OR (excluded.committed_at = sync_receipts_by_env.committed_at AND (excluded.cursor_offset > sync_receipts_by_env.cursor_offset OR (excluded.cursor_offset = sync_receipts_by_env.cursor_offset AND excluded.incomplete < sync_receipts_by_env.incomplete)))'
    );
    const upsertLocalSourceReceipt = db.prepare(
        'INSERT INTO local_source_receipts(source_id,mtime_ms,size,wal_mtime_ms,wal_size,projection_version,committed_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET mtime_ms=excluded.mtime_ms,size=excluded.size,wal_mtime_ms=excluded.wal_mtime_ms,wal_size=excluded.wal_size,projection_version=excluded.projection_version,committed_at=excluded.committed_at'
    );

    let locksWritten = 0;
    let copiedLocks = 0;
    let aliasesWritten = 0;
    let receiptsWritten = 0;
    let localSourceReceiptsWritten = 0;
    let changedRateMinSeq = Number.POSITIVE_INFINITY;

    const writtenLocks: Record<string, { usd: number; price: ApiPricing }> = Object.create(null);
    const MAX_RETURNED_WRITTEN_LOCKS = 2048;
    let writtenLocksTruncated = false;
    const recordWrittenLock = (key: string, usd: number, price: ApiPricing) => {
        if (writtenLocksTruncated) return;
        if (!Object.hasOwn(writtenLocks, key) && Object.keys(writtenLocks).length >= MAX_RETURNED_WRITTEN_LOCKS) {
            writtenLocksTruncated = true;
            return;
        }
        writtenLocks[key] = { usd, price };
    };
    const saveLegacyLockVerifier = createLegacyRateLockVerifier(db, { cacheResults: false });
    const applyRateLockForEvent = (finalKey: string, finalEvent: LedgerEvent) => {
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
                saveRateLock.run(finalKey, lockPriceJson!, nextUsd);
                recordWrittenLock(finalKey, nextUsd, locked);
                locksWritten++;
                const seqRow = firstSequence.get(finalKey) as { seq?: number } | undefined;
                if (typeof seqRow?.seq === 'number') {
                    changedRateMinSeq = Math.min(changedRateMinSeq, seqRow.seq);
                }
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
            saveRateLock.run(finalKey, compactJson, nextUsd);
            recordWrittenLock(finalKey, nextUsd, compactPriceObj);
            locksWritten++;
            const seqRow = firstSequence.get(finalKey) as { seq?: number } | undefined;
            if (typeof seqRow?.seq === 'number') {
                changedRateMinSeq = Math.min(changedRateMinSeq, seqRow.seq);
            }
        }
    };

    const revBeforeSave = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
    const indexWasCurrentBeforeSave = isEventIndexCurrent(db, revBeforeSave);
    const activeBackfillCursor = indexWasCurrentBeforeSave ? null : getActiveEventIndexBackfillCursor(db);
    const shouldMaintainIndexForKey = (key: string): boolean =>
        indexWasCurrentBeforeSave || (activeBackfillCursor !== null && key <= activeBackfillCursor);
    const upsertEventIndex = (indexWasCurrentBeforeSave || activeBackfillCursor !== null)
        ? db.prepare(UPSERT_EVENT_INDEX_SQL)
        : null;
    const deleteEventIndex = (indexWasCurrentBeforeSave || activeBackfillCursor !== null)
        ? db.prepare('DELETE FROM event_index WHERE event_key=?')
        : null;
    const upsertEventIndexIfNeeded = (ev: LedgerEvent, seq: number) => {
        if (upsertEventIndex && ev.event_key && shouldMaintainIndexForKey(ev.event_key)) {
            runUpsertEventIndex(upsertEventIndex, ev, seq);
        }
    };
    const deleteEventIndexIfNeeded = (key: string) => {
        if (deleteEventIndex && key && shouldMaintainIndexForKey(key)) {
            deleteEventIndex.run(key);
        }
    };

    const bindAliases = (
        targetKey: string,
        targetEvent: LedgerEvent,
        legacyKey: string | undefined,
        matches: LegacyCandidateRow[],
        existingRevisionSeq: number | null,
        hasLegacyConflict: boolean
    ) => {
        const matchedKeySet = new Set(matches.map(m => m.event_key));
        const newAliasKeys: string[] = [];
        for (let i = matches.length - 1; i >= 0; i--) {
            const match = matches[i]!;
            if (match.event_key === targetKey) continue;
            const existing = selectExistingAlias.get(match.event_key) as { event_key?: unknown } | undefined;
            if (!existing) {
                newAliasKeys.push(match.event_key);
            }
        }
        const needsLegacyAlias = Boolean(
            !hasLegacyConflict &&
            legacyKey &&
            legacyKey !== targetKey &&
            !selectExistingAlias.get(legacyKey)
        );
        let aliasSeq = existingRevisionSeq;
        let wroteTargetIndex = existingRevisionSeq !== null;
        if ((newAliasKeys.length > 0 || needsLegacyAlias) && aliasSeq === null) {
            const payload = JSON.stringify(targetEvent);
            const revInfo = revision.run(targetKey, targetEvent.timestamp_seconds, payload);
            aliasSeq = Number(revInfo.lastInsertRowid ?? 0);
            upsertEventIndexIfNeeded({ ...targetEvent, event_key: targetKey }, aliasSeq);
            wroteTargetIndex = true;
        }
        const effectiveSeq = aliasSeq ?? Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
        for (let i = matches.length - 1; i >= 0; i--) {
            const match = matches[i]!;
            if (match.event_key === targetKey) continue;
            copiedLocks += Number(copyLock.run(targetKey, match.event_key).changes ?? 0);
            const existing = selectExistingAlias.get(match.event_key) as { event_key?: unknown } | undefined;
            if (!existing) {
                aliasesWritten += Number(alias(match.event_key, targetKey, effectiveSeq).changes ?? 0);
            } else if (existing.event_key !== targetKey) {
                aliasesWritten += Number(redirectAlias.run(targetKey, String(existing.event_key)).changes ?? 0);
            }
            aliasesWritten += Number(redirectAlias.run(targetKey, match.event_key).changes ?? 0);
            deleteEventIndexIfNeeded(match.event_key);
        }
        if (legacyKey && legacyKey !== targetKey) {
            if (hasLegacyConflict) {
                // D01: Ambiguous legacy_event_key shared by incompatible canonical events must not redirect/claim alias
                if (!previous.get(legacyKey)) {
                    deleteSelfAlias.run(legacyKey);
                }
            } else {
                const existing = selectExistingAlias.get(legacyKey) as { event_key?: unknown } | undefined;
                if (!existing) {
                    aliasesWritten += Number(alias(legacyKey, targetKey, effectiveSeq).changes ?? 0);
                    deleteEventIndexIfNeeded(legacyKey);
                } else if (existing.event_key !== targetKey && matchedKeySet.has(String(existing.event_key))) {
                    aliasesWritten += Number(redirectAlias.run(targetKey, String(existing.event_key)).changes ?? 0);
                    deleteEventIndexIfNeeded(legacyKey);
                }
            }
        }
        const removedSelfAlias = Number(deleteSelfAlias.run(targetKey).changes ?? 0) > 0;
        if (removedSelfAlias && !wroteTargetIndex) {
            const targetSeq = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions WHERE event_key=?').get(targetKey)?.n ?? 0);
            upsertEventIndexIfNeeded({ ...targetEvent, event_key: targetKey }, targetSeq);
        }
    };

    db.exec('BEGIN IMMEDIATE');
    try {
        for (const rawEvent of eventList) {
            let event: LedgerEvent = { ...rawEvent };
            let existingCanonical = selectCanonicalByAlias.get(event.event_key!, event.event_key!) as { event_key: string; payload: string; observed_at: number } | undefined;
            let bindIncomingKeyToCanonical = false;
            // P0-01 reverse arrival: an observation missing `execution` arrives after the same
            // (source_id, generation_index) slot was already committed with an explicit `execution`.
            // Only merge when there is a single unambiguous compatible canonical event (never across reused slots).
            if (
                !existingCanonical &&
                !event.execution &&
                event.source_id &&
                typeof event.generation_index === 'number' &&
                Number.isSafeInteger(event.generation_index) &&
                !previous.get(event.event_key!)
            ) {
                const slotRows = bySourceGenWithExecution.all(event.source_id, event.generation_index, event.event_key!) as Array<{
                    event_key: string;
                    payload: string;
                    observed_at: number;
                }>;
                const compatibleExecRows: Array<{ event_key: string; payload: string; observed_at: number }> = [];
                for (const row of slotRows) {
                    if (selectExistingAlias.get(row.event_key)) continue;
                    try {
                        const parsedRow = JSON.parse(String(row.payload)) as LedgerEvent;
                        if (isCompatibleExecutionBackfillMatch(parsedRow, event)) {
                            compatibleExecRows.push(row);
                            // 仅在唯一无歧义匹配时合并，超过 1 条即可提前结束扫描
                            if (compatibleExecRows.length > 1) break;
                        }
                    } catch {}
                }
                if (compatibleExecRows.length === 1) {
                    existingCanonical = compatibleExecRows[0]!;
                    bindIncomingKeyToCanonical = true;
                }
            }
            if (existingCanonical) {
                try {
                    const canonicalParsed = JSON.parse(String(existingCanonical.payload)) as LedgerEvent;
                    let compatibleCanonical = bindIncomingKeyToCanonical
                        ? isCompatibleExecutionBackfillMatch(canonicalParsed, event)
                        : isCompatibleLegacyEventMatch(event, canonicalParsed);
                    // F11: 历史缺 execution 映射命中带 execution 的主记录时，复核同槽位兼容执行候选是否仍唯一；
                    // 若已出现多个兼容执行（歧义），解绑旧 alias 并独立保留，避免覆盖明确执行并与内存路径漂移。
                    if (
                        compatibleCanonical && !bindIncomingKeyToCanonical && !event.execution && canonicalParsed.execution &&
                        event.source_id && typeof event.generation_index === 'number' && Number.isSafeInteger(event.generation_index)
                    ) {
                        const slotRows = bySourceGenWithExecution.all(event.source_id, event.generation_index, event.event_key!) as Array<{ event_key: string; payload: string }>;
                        let compatExecCount = 0;
                        for (const row of slotRows) {
                            if (selectExistingAlias.get(row.event_key)) continue;
                            try {
                                if (isCompatibleExecutionBackfillMatch(JSON.parse(String(row.payload)) as LedgerEvent, event)) {
                                    if (++compatExecCount > 1) { compatibleCanonical = false; break; }
                                }
                            } catch {}
                        }
                    }
                    if (!compatibleCanonical) {
                        // D01: Existing alias points to an incompatible canonical event — unbind and keep incoming independent
                        if (!bindIncomingKeyToCanonical) deleteSelfAlias.run(event.event_key!);
                    } else if (canonicalParsed.source_id || !event.source_id) {
                        copiedLocks += Number(copyLock.run(existingCanonical.event_key, event.event_key!).changes ?? 0);
                        const canonicalObservedAt = Number(existingCanonical.observed_at ?? 0);
                        const incomingObservedAt = event.source_observed_at ?? 0;
                        const incomingReplacesValues = shouldIncomingEventReplaceValues(canonicalParsed, event, canonicalObservedAt);
                        // F05 + F09: 分离记录身份与业务数值，并与内存路径共享同毫秒优先级判定；
                        // 较新或胜出观测修订用量数值，同时保留主记录键、执行 ID、原环境与别名表；否则仅补充缺失元数据。
                        const mergedCanonical: LedgerEvent = incomingReplacesValues
                            ? { ...event, event_key: existingCanonical.event_key, execution: canonicalParsed.execution ?? event.execution }
                            : { ...canonicalParsed };
                        if (incomingReplacesValues) {
                            mergeLegacyMetadataIntoEvent(mergedCanonical, canonicalParsed, { preserveTargetEnvironment: false });
                        } else {
                            mergeLegacyMetadataIntoEvent(mergedCanonical, event, { preserveTargetEnvironment: true });
                        }
                        const nextObserved = Math.max(canonicalObservedAt, incomingObservedAt);
                        if (nextObserved > (mergedCanonical.source_observed_at ?? 0)) {
                            mergedCanonical.source_observed_at = nextObserved;
                        }
                        const nextTs = mergedCanonical.timestamp_seconds || canonicalParsed.timestamp_seconds || 0;
                        mergedCanonical.timestamp_seconds = nextTs;
                        const nextCanonicalPayload = JSON.stringify(mergedCanonical);
                        let canonicalRevSeq: number | null = null;
                        if (nextCanonicalPayload !== String(existingCanonical.payload) || nextObserved > canonicalObservedAt) {
                            if (upsert.run(existingCanonical.event_key, nextTs, mergedCanonical.account_id ?? null, mergedCanonical.model, nextCanonicalPayload, nextObserved).changes) {
                                const revInfo = revision.run(existingCanonical.event_key, nextTs, nextCanonicalPayload);
                                canonicalRevSeq = Number(revInfo.lastInsertRowid ?? 0);
                                upsertEventIndexIfNeeded({ ...mergedCanonical, event_key: existingCanonical.event_key }, canonicalRevSeq);
                            } else if (nextObserved > canonicalObservedAt) {
                                updateObserved.run(nextObserved, existingCanonical.event_key);
                            }
                        }
                        if (bindIncomingKeyToCanonical && event.event_key && event.event_key !== existingCanonical.event_key) {
                            if (canonicalRevSeq === null) {
                                const revInfo = revision.run(existingCanonical.event_key, nextTs, nextCanonicalPayload);
                                canonicalRevSeq = Number(revInfo.lastInsertRowid ?? 0);
                                upsertEventIndexIfNeeded({ ...mergedCanonical, event_key: existingCanonical.event_key }, canonicalRevSeq);
                            }
                            aliasesWritten += Number(alias(event.event_key, existingCanonical.event_key, canonicalRevSeq).changes ?? 0);
                        }
                        if (event.legacy_event_key && event.legacy_event_key !== existingCanonical.event_key) {
                            const { hasConflict: legacyConflictOnCanonical } = findMatchingLegacyRows(byLegacyKey, mergedCanonical, previous);
                            if (!legacyConflictOnCanonical) {
                                const existingLegacy = selectExistingAlias.get(event.legacy_event_key) as { event_key?: unknown } | undefined;
                                if (!existingLegacy) {
                                    if (canonicalRevSeq === null) {
                                        const revInfo = revision.run(existingCanonical.event_key, nextTs, nextCanonicalPayload);
                                        canonicalRevSeq = Number(revInfo.lastInsertRowid ?? 0);
                                        upsertEventIndexIfNeeded({ ...mergedCanonical, event_key: existingCanonical.event_key }, canonicalRevSeq);
                                    }
                                    aliasesWritten += Number(alias(event.legacy_event_key, existingCanonical.event_key, canonicalRevSeq).changes ?? 0);
                                } else if (existingLegacy.event_key !== existingCanonical.event_key && String(existingLegacy.event_key) === event.event_key) {
                                    aliasesWritten += Number(redirectAlias.run(existingCanonical.event_key, String(existingLegacy.event_key)).changes ?? 0);
                                }
                                deleteEventIndexIfNeeded(event.legacy_event_key);
                            }
                        }
                        deleteEventIndexIfNeeded(event.event_key!);
                        deleteSelfAlias.run(existingCanonical.event_key);
                        applyRateLockForEvent(existingCanonical.event_key, mergedCanonical);
                        continue;
                    }
                } catch {
                    // fall through to standard upsert
                }
            }
            let sameKeyStored = previous.get(event.event_key!) as { payload: string; observed_at: number } | undefined;
            if (sameKeyStored) {
                try {
                    const existingSameKey = JSON.parse(String(sameKeyStored.payload)) as LedgerEvent;
                    const isCrossEnvCollision = Boolean(
                        existingSameKey.environment_id &&
                        event.environment_id &&
                        existingSameKey.environment_id !== event.environment_id
                    );
                    const hasRemoteExecKeyCollision = Boolean(existingSameKey.execution || event.execution);
                    const isLegacySharedEmptyExecKeyCollision = Boolean(
                        !existingSameKey.execution &&
                        !event.execution &&
                        event.source_id &&
                        typeof event.generation_index === 'number' &&
                        Number.isSafeInteger(event.generation_index) &&
                        event.event_key === computeEmptyExecutionEventKey(event.source_id, event.generation_index)
                    );
                    const existingObservedAt = Math.max(
                        typeof existingSameKey.source_observed_at === 'number' ? existingSameKey.source_observed_at : 0,
                        Number(sameKeyStored.observed_at ?? 0)
                    );
                    const incomingObservedAt = typeof event.source_observed_at === 'number' ? event.source_observed_at : 0;
                    const isStaleSameSourceReplay = Boolean(
                        existingSameKey.source_id &&
                        event.source_id &&
                        existingSameKey.source_id === event.source_id &&
                        incomingObservedAt > 0 &&
                        existingObservedAt > 0 &&
                        incomingObservedAt < existingObservedAt
                    );
                    if (
                        !areSameKeyEventsCompatible(existingSameKey, event) &&
                        isCrossEnvCollision &&
                        (hasRemoteExecKeyCollision || isLegacySharedEmptyExecKeyCollision || !isStaleSameSourceReplay)
                    ) {
                        const baseKey = event.event_key!;
                        const conflictCandidates: Array<{
                            event_key: string;
                            event: LedgerEvent;
                            observed_at: number;
                            row: { payload: string; observed_at: number };
                        }> = [];
                        const seenCandKeys = new Set<string>([baseKey]);
                        const pushCand = (candKey: string, row: { payload: string; observed_at: number } | undefined) => {
                            if (!candKey || seenCandKeys.has(candKey) || !row?.payload) return;
                            if (selectExistingAlias.get(candKey)) return;
                            seenCandKeys.add(candKey);
                            try {
                                const parsedCand = JSON.parse(String(row.payload)) as LedgerEvent;
                                conflictCandidates.push({
                                    event_key: candKey,
                                    event: parsedCand,
                                    observed_at: Number(row.observed_at ?? 0),
                                    row,
                                });
                            } catch {}
                        };
                        if (
                            event.source_id &&
                            typeof event.generation_index === 'number' &&
                            Number.isSafeInteger(event.generation_index)
                        ) {
                            const slotRows = bySourceGen.all(event.source_id, event.generation_index, baseKey) as Array<{
                                event_key: string;
                                payload: string;
                                observed_at: number;
                            }>;
                            for (const slotRow of slotRows) {
                                pushCand(slotRow.event_key, { payload: slotRow.payload, observed_at: slotRow.observed_at });
                            }
                        }
                        const stableScopedKey = resolveConflictScopedEventKey(baseKey, event);
                        pushCand(stableScopedKey, previous.get(stableScopedKey) as { payload: string; observed_at: number } | undefined);
                        if (event.environment_id) {
                            const legacyEnvScopedKey = buildConflictScopedEventKey(baseKey, event.environment_id);
                            pushCand(legacyEnvScopedKey, previous.get(legacyEnvScopedKey) as { payload: string; observed_at: number } | undefined);
                        }
                        const matchedConflict = selectCompatibleConflictCandidate(baseKey, event, conflictCandidates);
                        if (event.legacy_event_key === baseKey) {
                            delete event.legacy_event_key;
                        }
                        if (matchedConflict) {
                            event.event_key = matchedConflict.event_key;
                            sameKeyStored = matchedConflict.row;
                        } else {
                            event.event_key = stableScopedKey;
                            sameKeyStored = previous.get(stableScopedKey) as { payload: string; observed_at: number } | undefined;
                        }
                    }
                } catch {}
            }
            const legacyLookup = event.legacy_event_key
                ? findMatchingLegacyRows(byLegacyKey, event, previous)
                : { matched: [], hasConflict: false };
            const legacyMatches = legacyLookup.matched;
            const hasLegacyConflict = legacyLookup.hasConflict;
            // P0-01 forward arrival: executionId appeared later for an existing empty-execution record
            // at the same (source_id, generation_index). Merge it via the existing alias + rate-lock pipeline.
            if (
                event.execution &&
                event.source_id &&
                typeof event.generation_index === 'number' &&
                Number.isSafeInteger(event.generation_index)
            ) {
                const storedAliasEnvs = sameKeyStored?.payload
                    ? ((JSON.parse(String(sameKeyStored.payload)) as LedgerEvent).alias_environment_ids ?? [])
                    : [];
                const emptyExecKeys = computeEmptyExecutionCandidateKeys(
                    event.source_id,
                    event.generation_index,
                    event.environment_id,
                    [...(event.alias_environment_ids ?? []), ...storedAliasEnvs]
                );
                for (const emptyExecKey of emptyExecKeys) {
                    if (
                        emptyExecKey === event.event_key ||
                        legacyMatches.some(m => m.event_key === emptyExecKey)
                    ) {
                        continue;
                    }
                    const existingEmptyAlias = selectExistingAlias.get(emptyExecKey) as { event_key?: unknown } | undefined;
                    if (!existingEmptyAlias || String(existingEmptyAlias.event_key) === event.event_key) {
                        const emptyRow = previous.get(emptyExecKey) as { payload?: string; observed_at?: number } | undefined;
                        if (emptyRow?.payload) {
                            try {
                                const parsedEmpty = JSON.parse(String(emptyRow.payload)) as LedgerEvent;
                                if (isCompatibleExecutionBackfillMatch(event, parsedEmpty)) {
                                    const otherExecs = bySourceGenWithExecution.all(event.source_id, event.generation_index, event.event_key!) as Array<{ event_key: string; payload: string }>;
                                    const ambiguousSlot = otherExecs.some(row => {
                                        if (row.event_key === emptyExecKey || selectExistingAlias.get(row.event_key)) return false;
                                        try {
                                            const p = JSON.parse(String(row.payload)) as LedgerEvent;
                                            return Boolean(p.execution && p.execution !== event.execution && isCompatibleExecutionBackfillMatch(p, parsedEmpty));
                                        } catch { return false; }
                                    });
                                    if (ambiguousSlot) continue;
                                    legacyMatches.push({
                                        event_key: emptyExecKey,
                                        payload: String(emptyRow.payload),
                                        observed_at: Number(emptyRow.observed_at ?? 0),
                                        parsed: parsedEmpty,
                                    });
                                    legacyMatches.sort((a, b) => a.observed_at - b.observed_at);
                                }
                            } catch {}
                        }
                    }
                }
            }
            if (sameKeyStored) {
                const old = JSON.parse(String(sameKeyStored.payload)) as LedgerEvent;
                const storedObservedAt = Number(sameKeyStored.observed_at ?? 0);
                const incomingObservedAt = event.source_observed_at ?? 0;
                const isOlderObservation = !shouldIncomingEventReplaceValues(old, event, storedObservedAt);
                const enrichesOlderObservation = isOlderObservation && olderObservationEnrichesNewer(old, event);
                if (isOlderObservation && legacyMatches.length === 0 && !enrichesOlderObservation) {
                    try {
                        applyRateLockForEvent(event.event_key!, old);
                    } catch {}
                    continue;
                }
                const maxObserved = Math.max(
                    incomingObservedAt,
                    storedObservedAt,
                    ...legacyMatches.map(m => m.observed_at)
                );
                if (isOlderObservation) {
                    if (!enrichesOlderObservation) {
                        // 当前事件观测更旧且无补全增量时，不覆写新观测的 payload，仅完成孤立旧别名归并
                        const preserved: LedgerEvent = { ...old };
                        for (const legacyMatch of legacyMatches) {
                            mergeLegacyMetadataIntoEvent(preserved, legacyMatch.parsed, { preserveTargetEnvironment: true });
                        }
                        bindAliases(event.event_key!, preserved, event.legacy_event_key, legacyMatches, null, hasLegacyConflict);
                        applyRateLockForEvent(event.event_key!, preserved);
                        continue;
                    }
                    // P0-03: Never let a stale observation become the base record or overwrite newer tokens/account/env/model.
                    const enriched: LedgerEvent = { ...old };
                    mergeLegacyMetadataIntoEvent(enriched, event, { preserveTargetEnvironment: true });
                    for (const legacyMatch of legacyMatches) {
                        mergeLegacyMetadataIntoEvent(enriched, legacyMatch.parsed, { preserveTargetEnvironment: true });
                    }
                    enriched.source_observed_at = maxObserved;
                    event = enriched;
                } else {
                    for (const legacyMatch of legacyMatches) {
                        mergeLegacyMetadataIntoEvent(event, legacyMatch.parsed);
                    }
                    mergeLegacyMetadataIntoEvent(event, old);
                    const comparable = { ...event, source_observed_at: old.source_observed_at };
                    if (JSON.stringify(comparable) === String(sameKeyStored.payload)) {
                        if (maxObserved > storedObservedAt) {
                            updateObserved.run(maxObserved, event.event_key!);
                        }
                        bindAliases(event.event_key!, old, event.legacy_event_key, legacyMatches, null, hasLegacyConflict);
                        applyRateLockForEvent(event.event_key!, old);
                        continue;
                    }
                    if (maxObserved > (event.source_observed_at ?? 0)) {
                        event.source_observed_at = maxObserved;
                    }
                }
            } else if (legacyMatches.length > 0) {
                // 换机、备份恢复或空执行键补齐导致主键变化时，归并全部兼容旧版本；若旧行观测更新，保留较新观测的业务字段
                const incomingObservedAt = event.source_observed_at ?? 0;
                const newestMatch = legacyMatches[legacyMatches.length - 1]!;
                const maxObserved = Math.max(incomingObservedAt, ...legacyMatches.map(m => m.observed_at));
                if (newestMatch.observed_at > incomingObservedAt) {
                    const base: LedgerEvent = {
                        ...newestMatch.parsed,
                        event_key: event.event_key,
                        ...(event.execution ? { execution: event.execution } : {}),
                        ...(event.legacy_event_key ? { legacy_event_key: event.legacy_event_key } : {}),
                    };
                    mergeLegacyMetadataIntoEvent(base, event, { preserveTargetEnvironment: true });
                    for (const legacyMatch of legacyMatches) {
                        if (legacyMatch.event_key !== newestMatch.event_key) {
                            mergeLegacyMetadataIntoEvent(base, legacyMatch.parsed, { preserveTargetEnvironment: true });
                        }
                    }
                    base.source_observed_at = maxObserved;
                    event = base;
                } else {
                    for (const legacyMatch of legacyMatches) {
                        mergeLegacyMetadataIntoEvent(event, legacyMatch.parsed);
                    }
                    if (maxObserved > incomingObservedAt) {
                        event.source_observed_at = maxObserved;
                    }
                }
            }
            const payload = JSON.stringify(event);
            let insertedSeq: number | null = null;
            if (upsert.run(event.event_key!, event.timestamp_seconds, event.account_id ?? null, event.model, payload, event.source_observed_at ?? 0).changes) {
                const revInfo = revision.run(event.event_key!, event.timestamp_seconds, payload);
                insertedSeq = Number(revInfo.lastInsertRowid ?? 0);
                upsertEventIndexIfNeeded(event, insertedSeq);
            }
            bindAliases(event.event_key!, event, event.legacy_event_key, legacyMatches, insertedSeq, hasLegacyConflict);
            applyRateLockForEvent(event.event_key!, event);
        }
        if (Number.isFinite(changedRateMinSeq)) {
            db.prepare('INSERT INTO rate_changes VALUES((SELECT COALESCE(MAX(version),0)+1 FROM rate_changes),?)').run(changedRateMinSeq);
        } else if (locksWritten > 0) {
            db.prepare('INSERT INTO rate_changes VALUES((SELECT COALESCE(MAX(version),0)+1 FROM rate_changes),?)').run(0);
        }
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
        if (indexWasCurrentBeforeSave) {
            const revAfterSave = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
            markEventIndexSynced(db, revAfterSave, { skipCounts: true });
        }
        db.exec('COMMIT');
    } catch (error) {
        safeRollback(db);
        throw error;
    }
    if (process.platform !== 'win32') chmodSync(path, 0o600);
    if (locksWritten > 0 || copiedLocks > 0 || aliasesWritten > 0) {
        invalidateAggregateIndexCache(getDbIdentity(path));
    }
    if (locksWritten > 0 || (copiedLocks > 0 && existsSync(ratesPath))) {
        syncRateLocksJsonMirrorIfBounded(db, path, ratesPath);
    }
    const postSaveInstanceId = ((db.prepare("SELECT value FROM ledger_meta WHERE key='ledger_instance_id'").get() as { value?: unknown } | undefined)?.value as string | undefined) ?? null;
    const postSaveMaxSeq = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
    const postSaveRateRev = Number(db.prepare('SELECT COALESCE(MAX(version),0) AS n FROM rate_changes').get()?.n ?? 0);
    const postSaveEventsCount = Number(db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n ?? 0);
    return {
        saved: eventList.length,
        locksWritten,
        receiptsWritten,
        localSourceReceiptsWritten,
        ...(locksWritten > 0 && !writtenLocksTruncated && copiedLocks === 0 ? { writtenLocks } : {}),
        ledgerState: {
            instanceId: postSaveInstanceId,
            maxSeq: postSaveMaxSeq,
            rateRevision: postSaveRateRev,
            eventsCount: postSaveEventsCount,
        },
    };
}
