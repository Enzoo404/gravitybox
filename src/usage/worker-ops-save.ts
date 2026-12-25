import type { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { warnThrottled } from '../diag-log.js';
import type { LedgerEvent } from '../usage-ledger.js';
import {
    computeEmptyExecutionCandidateKeys,
    computeEmptyExecutionEventKey,
    isCompatibleExecutionBackfillMatch,
    olderObservationEnrichesNewer,
    shouldIncomingEventReplaceValues,
} from '../usage-event-merge.js';
import {
    invalidateAggregateIndexCache,
    isCompatibleLegacyEventMatch,
    safeRollback,
} from '../usage-aggregate.js';
import { settlePendingRevalueJournal } from '../usage-revalue.js';
import type { ApiPricing, ApiPricingEntry } from '../pricing.js';
import type { LocalSourceReceipt, SyncReceipt } from '../usage-types.js';
import {
    areSameKeyEventsCompatible,
    buildConflictScopedEventKey,
    resolveConflictScopedEventKey,
    selectCompatibleConflictCandidate,
} from '../remote-observation-store.js';
import { bt } from '../i18n.js';
import {
    getDbIdentity,
    hasCompletedLegacyImport,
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
import {
    createRateProfileEncoder,
    createRevisionUndoHelper,
    hasEventSeqColumns,
    hasRateProfilesTable,
    selectRateLockByKeyStmt,
} from './ledger-storage.js';
import {
    createSaveAliasTracker,
    createSaveRateLockApplier,
    decodeStoredEventRow,
    findLegacyCanonicalFallback,
    findReverseExecutionCanonical,
    writeSaveReceiptsInTx,
    type CanonicalCandidateRow,
    type SaveAliasTracker,
} from './worker-ops-save-helpers.js';
import {
    V3_EVENTS_SELECT_EVENT_COLS,
    V3_UPSERT_EVENT_SQL,
    areLedgerEventsEqualIgnoringObservedAt,
    ledgerEventToV3BindParams,
    v3RowToLedgerEvent,
} from './ledger-schema-v3.js';

export function handleSaveOp(
    db: DatabaseSync,
    path: string,
    events: unknown,
    options: {
        receipts?: unknown[];
        localSourceReceipts?: unknown[];
        billingPrices?: Record<string, ApiPricingEntry>;
        archivedFileStamp?: string;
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
        try { ensureImportedLegacyRates(db, path); } catch (error) {
            warnThrottled('usage-ledger', 'import legacy rate locks failed', error, { ignoreMissing: true });
        }
    }

    const hasSeqCols = hasEventSeqColumns(db);
    const hasRateProfiles = hasRateProfilesTable(db);
    const rateEncoder = createRateProfileEncoder(db);
    const revisionUndo = createRevisionUndoHelper(db);
    const upsert = db.prepare(V3_UPSERT_EVENT_SQL);
    const updateObserved = db.prepare('UPDATE events SET observed_at=MAX(observed_at,?) WHERE event_key=?');
    const setEventSeq = hasSeqCols
        ? db.prepare('UPDATE events SET created_seq=CASE WHEN created_seq>0 THEN created_seq ELSE ? END, updated_seq=? WHERE event_key=?')
        : null;
    const revision = db.prepare('INSERT INTO event_revisions(event_key,timestamp,payload) VALUES(?,?,?)');
    const selectCols = V3_EVENTS_SELECT_EVENT_COLS('e');
    const previous = db.prepare(`SELECT ${selectCols} FROM events e WHERE e.event_key=?`);
    const byLegacyKey = db.prepare(`SELECT ${selectCols} FROM events e WHERE e.legacy_event_key=? AND e.event_key<>?`);
    const bySourceGen = db.prepare(`SELECT ${selectCols} FROM events e WHERE e.source_id=? AND e.generation_index=? AND e.event_key<>?`);
    const bySourceGenWithExecution = db.prepare(`SELECT ${selectCols} FROM events e WHERE e.source_id=? AND e.generation_index=? AND e.execution<>'' AND e.event_key<>?`);
    const copyLock = db.prepare('INSERT OR IGNORE INTO rate_locks(event_key,unit_price,usd) SELECT ?,unit_price,usd FROM rate_locks WHERE event_key=?');
    const alias = prepareAliasWrite(db, {
        shouldRecordSequence: seq => revisionUndo.shouldRecordAliasSequence(seq),
    });
    const redirectAlias = db.prepare('UPDATE event_aliases SET event_key=? WHERE event_key=?');
    const deleteSelfAlias = db.prepare('DELETE FROM event_aliases WHERE legacy_key=?');
    const selectExistingAlias = db.prepare('SELECT event_key FROM event_aliases WHERE legacy_key=?');
    const selectRateLock = selectRateLockByKeyStmt(db, hasRateProfiles);
    const saveRateLock = db.prepare('INSERT INTO rate_locks(event_key,unit_price,usd) VALUES(?,?,?) ON CONFLICT(event_key) DO UPDATE SET unit_price=excluded.unit_price,usd=excluded.usd');
    const firstSequence = db.prepare('SELECT MIN(seq) AS seq FROM event_revisions WHERE event_key=?');
    const firstSequenceFromEvents = hasSeqCols
        ? db.prepare('SELECT created_seq AS seq FROM events WHERE event_key=?')
        : null;
    db.exec(
        "CREATE TABLE IF NOT EXISTS sync_receipts_by_env(environment_id TEXT NOT NULL, source_id TEXT NOT NULL, cursor_offset INTEGER NOT NULL DEFAULT 0, step_offset INTEGER NOT NULL DEFAULT 0, last_modified_sec REAL NOT NULL DEFAULT 0, step_count INTEGER NOT NULL DEFAULT 0, committed_at INTEGER NOT NULL DEFAULT 0, incomplete INTEGER NOT NULL DEFAULT 0, unresolved_ts_offset INTEGER NOT NULL DEFAULT -1, PRIMARY KEY(environment_id, source_id));"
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
    const applyRateLockForEvent = createSaveRateLockApplier({
        db,
        billingPrices,
        selectRateLock,
        saveRateLock,
        rateEncoder,
        firstSequence,
        firstSequenceFromEvents,
        onLockWritten: (key, usd, price, firstSeq) => {
            recordWrittenLock(key, usd, price);
            locksWritten++;
            if (typeof firstSeq === 'number') {
                changedRateMinSeq = Math.min(changedRateMinSeq, firstSeq);
            }
        },
    });

    let aliasTracker!: SaveAliasTracker;
    let canAdvanceRatesReconciled = false;
    let canAdvanceRatesClean = false;
    const markRatesDirty = () => {
        canAdvanceRatesReconciled = false;
        canAdvanceRatesClean = false;
    };
    const deleteSelfAliasTracked = (key: string) => {
        if (aliasTracker.deleteSelf(key) > 0) {
            markRatesDirty();
        }
    };
    const applyTrackedRateLock = (finalKey: string, finalEvent: LedgerEvent, knownFirstSeq?: number | null) => {
        if (!applyRateLockForEvent(finalKey, finalEvent, knownFirstSeq)) {
            markRatesDirty();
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
        if (matches.length === 0 && (!legacyKey || legacyKey === targetKey)) {
            deleteSelfAliasTracked(targetKey);
            return;
        }
        const matchedKeySet = new Set(matches.map(m => m.event_key));
        const newAliasKeys: string[] = [];
        for (let i = matches.length - 1; i >= 0; i--) {
            const match = matches[i]!;
            if (match.event_key === targetKey) continue;
            const existing = aliasTracker.getExistingRow(match.event_key);
            if (!existing) {
                newAliasKeys.push(match.event_key);
            }
        }
        const existingLegacyAlias = legacyKey && legacyKey !== targetKey ? aliasTracker.getExistingRow(legacyKey) : undefined;
        const legacyKeyHasHistory = Boolean(
            legacyKey &&
            legacyKey !== targetKey &&
            (
                matchedKeySet.has(legacyKey) ||
                Boolean(existingLegacyAlias) ||
                Boolean(previous.get(legacyKey)) ||
                Boolean(selectRateLock.get(legacyKey))
            )
        );
        const needsLegacyAlias = Boolean(
            !hasLegacyConflict &&
            legacyKey &&
            legacyKey !== targetKey &&
            legacyKeyHasHistory &&
            !existingLegacyAlias
        );
        let aliasSeq = existingRevisionSeq;
        if ((newAliasKeys.length > 0 || needsLegacyAlias) && aliasSeq === null) {
            const payload = JSON.stringify(targetEvent);
            const revInfo = revision.run(targetKey, targetEvent.timestamp_seconds, payload);
            aliasSeq = Number(revInfo.lastInsertRowid ?? 0);
            if (setEventSeq && aliasSeq > 0) {
                setEventSeq.run(aliasSeq, aliasSeq, targetKey);
            }
        }
        const effectiveSeq = aliasSeq ?? Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
        for (let i = matches.length - 1; i >= 0; i--) {
            const match = matches[i]!;
            if (match.event_key === targetKey) continue;
            copiedLocks += Number(copyLock.run(targetKey, match.event_key).changes ?? 0);
            const existing = aliasTracker.getExistingRow(match.event_key);
            if (!existing) {
                aliasesWritten += aliasTracker.writeAlias(match.event_key, targetKey, effectiveSeq);
            } else if (existing.event_key !== targetKey) {
                aliasesWritten += aliasTracker.redirectTarget(targetKey, String(existing.event_key));
            }
            if (aliasTracker.hasAny()) {
                aliasesWritten += aliasTracker.redirectTarget(targetKey, match.event_key);
            }
        }
        if (legacyKey && legacyKey !== targetKey) {
            if (hasLegacyConflict) {
                // D01: Ambiguous legacy_event_key shared by incompatible canonical events must not redirect/claim alias
                if (aliasTracker.hasAny() && !previous.get(legacyKey)) {
                    deleteSelfAliasTracked(legacyKey);
                }
            } else if (legacyKeyHasHistory) {
                const existing = aliasTracker.getExistingRow(legacyKey);
                if (!existing) {
                    aliasesWritten += aliasTracker.writeAlias(legacyKey, targetKey, effectiveSeq);
                } else if (existing.event_key !== targetKey && matchedKeySet.has(String(existing.event_key))) {
                    aliasesWritten += aliasTracker.redirectTarget(targetKey, String(existing.event_key));
                }
            }
        }
        deleteSelfAliasTracked(targetKey);
    };

    db.exec('BEGIN IMMEDIATE');
    try {
        aliasTracker = createSaveAliasTracker({
            db,
            previous,
            selectExistingAlias,
            deleteSelfAlias,
            redirectAlias,
            aliasWrite: alias,
        });
        const preMaxSeq = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
        const preRateRev = Number(db.prepare('SELECT COALESCE(MAX(version),0) AS n FROM rate_changes').get()?.n ?? 0);
        const preRevStamp = `${preMaxSeq}:${preRateRev}`;
        let preReconciled = '';
        let preClean = '';
        for (const metaRow of db.prepare(
            "SELECT key, value FROM ledger_meta WHERE key IN ('rates_reconciled_rev', 'rates_clean_rev')"
        ).all() as Array<{ key?: unknown; value?: unknown }>) {
            if (metaRow.key === 'rates_reconciled_rev' && typeof metaRow.value === 'string') preReconciled = metaRow.value;
            if (metaRow.key === 'rates_clean_rev' && typeof metaRow.value === 'string') preClean = metaRow.value;
        }
        canAdvanceRatesReconciled = preReconciled === preRevStamp;
        canAdvanceRatesClean = canAdvanceRatesReconciled && preClean === preRevStamp;

        for (const rawEvent of eventList) {
            let event: LedgerEvent = { ...rawEvent };
            let existingCanonical = aliasTracker.getCanonicalRow(event.event_key!);
            let bindIncomingKeyToCanonical = false;
            let isReverseExecutionBackfill = false;
            // Cache the initial 35-column primary-key lookup once per incoming event so fallback/reverse/same-key
            // checks never execute 2-3 redundant `SELECT ... FROM events WHERE event_key=?` roundtrips.
            let initialSameKeyFetched = false;
            let initialSameKeyRaw: Record<string, unknown> | undefined;
            const getInitialSameKeyRaw = (): Record<string, unknown> | undefined => {
                if (!initialSameKeyFetched) {
                    initialSameKeyRaw = previous.get(event.event_key!) as Record<string, unknown> | undefined;
                    initialSameKeyFetched = true;
                }
                return initialSameKeyRaw;
            };
            // Fallback lookup via events_legacy_key index when an incoming legacy-keyed event arrives
            // whose target canonical row never needed a pre-populated placeholder entry in event_aliases.
            if (!existingCanonical && !getInitialSameKeyRaw()) {
                const fallbackCanon = findLegacyCanonicalFallback(event, byLegacyKey, aliasTracker.existingAliasLookup);
                if (fallbackCanon) {
                    existingCanonical = fallbackCanon;
                    bindIncomingKeyToCanonical = true;
                }
            }
            // P0-01 reverse arrival: an observation missing `execution` arrives after the same
            // (source_id, generation_index) slot was already committed with an explicit `execution`.
            if (!existingCanonical && !getInitialSameKeyRaw()) {
                const reverseCanon = findReverseExecutionCanonical(event, bySourceGenWithExecution, aliasTracker.existingAliasLookup);
                if (reverseCanon) {
                    existingCanonical = reverseCanon;
                    bindIncomingKeyToCanonical = true;
                    isReverseExecutionBackfill = true;
                }
            }
            if (existingCanonical) {
                const canonicalParsed = existingCanonical.parsed;
                let compatibleCanonical = isReverseExecutionBackfill
                    ? isCompatibleExecutionBackfillMatch(canonicalParsed, event)
                    : isCompatibleLegacyEventMatch(event, canonicalParsed);
                // F11: 历史缺 execution 映射命中带 execution 的主记录时，复核同槽位兼容执行候选是否仍唯一；
                // 若已出现多个兼容执行（歧义），解绑旧 alias 并独立保留，避免覆盖明确执行并与内存路径漂移。
                if (
                    compatibleCanonical && !isReverseExecutionBackfill && !event.execution && canonicalParsed.execution &&
                    event.source_id && typeof event.generation_index === 'number' && Number.isSafeInteger(event.generation_index)
                ) {
                    const slotRows = bySourceGenWithExecution.all(event.source_id, event.generation_index, event.event_key!) as Array<Record<string, unknown>>;
                    let compatExecCount = 0;
                    for (const row of slotRows) {
                        const rowKey = String(row.event_key ?? '');
                        if (!rowKey || aliasTracker.getExistingRow(rowKey)) continue;
                        if (isCompatibleExecutionBackfillMatch(v3RowToLedgerEvent(row), event)) {
                            if (++compatExecCount > 1) { compatibleCanonical = false; break; }
                        }
                    }
                }
                if (!compatibleCanonical) {
                    // D01: Existing alias points to an incompatible canonical event — unbind and keep incoming independent
                    if (!bindIncomingKeyToCanonical) deleteSelfAliasTracked(event.event_key!);
                } else if (canonicalParsed.source_id || !event.source_id) {
                    copiedLocks += Number(copyLock.run(existingCanonical.event_key, event.event_key!).changes ?? 0);
                    const canonicalObservedAt = existingCanonical.observed_at;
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
                    const canonicalFieldsChanged = !areLedgerEventsEqualIgnoringObservedAt(canonicalParsed, mergedCanonical)
                        || (mergedCanonical.source_observed_at ?? null) !== (canonicalParsed.source_observed_at ?? null);
                    const nextCanonicalPayload = JSON.stringify(mergedCanonical);
                    let canonicalRevSeq: number | null = null;
                    if (canonicalFieldsChanged || nextObserved > canonicalObservedAt) {
                        if (canonicalFieldsChanged) {
                            revisionUndo.preserveBeforeOverwrite(
                                existingCanonical.event_key,
                                Number(existingCanonical.timestamp ?? canonicalParsed.timestamp_seconds ?? 0),
                                JSON.stringify(canonicalParsed),
                                Number(existingCanonical.updated_seq ?? 0)
                            );
                            const revInfo = revision.run(existingCanonical.event_key, nextTs, nextCanonicalPayload);
                            canonicalRevSeq = Number(revInfo.lastInsertRowid ?? 0);
                            upsert.run(
                                ...ledgerEventToV3BindParams(mergedCanonical, {
                                    observedAt: nextObserved,
                                    createdSeq: canonicalRevSeq,
                                    updatedSeq: canonicalRevSeq,
                                })
                            );
                        } else if (nextObserved > canonicalObservedAt) {
                            updateObserved.run(nextObserved, existingCanonical.event_key);
                        }
                    }
                    if (bindIncomingKeyToCanonical && event.event_key && event.event_key !== existingCanonical.event_key) {
                        if (canonicalRevSeq === null) {
                            const revInfo = revision.run(existingCanonical.event_key, nextTs, nextCanonicalPayload);
                            canonicalRevSeq = Number(revInfo.lastInsertRowid ?? 0);
                            if (setEventSeq && canonicalRevSeq > 0) {
                                setEventSeq.run(canonicalRevSeq, canonicalRevSeq, existingCanonical.event_key);
                            }
                        }
                        aliasesWritten += aliasTracker.writeAlias(event.event_key, existingCanonical.event_key, canonicalRevSeq);
                    }
                    if (event.legacy_event_key && event.legacy_event_key !== existingCanonical.event_key) {
                        const { hasConflict: legacyConflictOnCanonical } = findMatchingLegacyRows(byLegacyKey, mergedCanonical, previous);
                        if (!legacyConflictOnCanonical) {
                            const existingLegacy = aliasTracker.getExistingRow(event.legacy_event_key);
                            const legacyHasHist = Boolean(
                                existingLegacy ||
                                previous.get(event.legacy_event_key) ||
                                selectRateLock.get(event.legacy_event_key)
                            );
                            if (!existingLegacy && legacyHasHist) {
                                if (canonicalRevSeq === null) {
                                    const revInfo = revision.run(existingCanonical.event_key, nextTs, nextCanonicalPayload);
                                    canonicalRevSeq = Number(revInfo.lastInsertRowid ?? 0);
                                    if (setEventSeq && canonicalRevSeq > 0) {
                                        setEventSeq.run(canonicalRevSeq, canonicalRevSeq, existingCanonical.event_key);
                                    }
                                }
                                aliasesWritten += aliasTracker.writeAlias(event.legacy_event_key, existingCanonical.event_key, canonicalRevSeq);
                            } else if (existingLegacy && existingLegacy.event_key !== existingCanonical.event_key && String(existingLegacy.event_key) === event.event_key) {
                                aliasesWritten += aliasTracker.redirectTarget(existingCanonical.event_key, String(existingLegacy.event_key));
                            }
                        }
                    }
                    deleteSelfAliasTracked(existingCanonical.event_key);
                    const canonicalFirstSeq = existingCanonical.created_seq > 0
                        ? existingCanonical.created_seq
                        : (canonicalRevSeq ?? undefined);
                    applyTrackedRateLock(existingCanonical.event_key, mergedCanonical, canonicalFirstSeq);
                    continue;
                }
            }
            let sameKeyStored = decodeStoredEventRow(getInitialSameKeyRaw());
            if (sameKeyStored) {
                const existingSameKey = sameKeyStored.parsed;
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
                    sameKeyStored.observed_at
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
                        row: CanonicalCandidateRow;
                    }> = [];
                    const seenCandKeys = new Set<string>([baseKey]);
                    const pushCand = (candKey: string, row: CanonicalCandidateRow | undefined) => {
                        if (!candKey || seenCandKeys.has(candKey) || !row) return;
                        if (aliasTracker.getExistingRow(candKey)) return;
                        seenCandKeys.add(candKey);
                        conflictCandidates.push({
                            event_key: candKey,
                            event: row.parsed,
                            observed_at: row.observed_at,
                            row,
                        });
                    };
                    if (
                        event.source_id &&
                        typeof event.generation_index === 'number' &&
                        Number.isSafeInteger(event.generation_index)
                    ) {
                        const slotRows = bySourceGen.all(event.source_id, event.generation_index, baseKey) as Array<Record<string, unknown>>;
                        for (const slotRaw of slotRows) {
                            const slotRow = decodeStoredEventRow(slotRaw);
                            if (slotRow) pushCand(slotRow.event_key, slotRow);
                        }
                    }
                    const stableScopedKey = resolveConflictScopedEventKey(baseKey, event);
                    pushCand(stableScopedKey, decodeStoredEventRow(previous.get(stableScopedKey) as Record<string, unknown> | undefined));
                    if (event.environment_id) {
                        const legacyEnvScopedKey = buildConflictScopedEventKey(baseKey, event.environment_id);
                        pushCand(legacyEnvScopedKey, decodeStoredEventRow(previous.get(legacyEnvScopedKey) as Record<string, unknown> | undefined));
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
                        sameKeyStored = decodeStoredEventRow(previous.get(stableScopedKey) as Record<string, unknown> | undefined);
                    }
                }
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
                const storedAliasEnvs = sameKeyStored?.parsed.alias_environment_ids ?? [];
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
                    const existingEmptyAlias = aliasTracker.getExistingRow(emptyExecKey);
                    if (!existingEmptyAlias || String(existingEmptyAlias.event_key) === event.event_key) {
                        const emptyRow = decodeStoredEventRow(previous.get(emptyExecKey) as Record<string, unknown> | undefined);
                        if (emptyRow) {
                            const parsedEmpty = emptyRow.parsed;
                            if (isCompatibleExecutionBackfillMatch(event, parsedEmpty)) {
                                const otherExecs = bySourceGenWithExecution.all(event.source_id, event.generation_index, event.event_key!) as Array<Record<string, unknown>>;
                                const ambiguousSlot = otherExecs.some(rawOther => {
                                    const otherKey = String(rawOther.event_key ?? '');
                                    if (!otherKey || otherKey === emptyExecKey || aliasTracker.getExistingRow(otherKey)) return false;
                                    const p = v3RowToLedgerEvent(rawOther);
                                    return Boolean(p.execution && p.execution !== event.execution && isCompatibleExecutionBackfillMatch(p, parsedEmpty));
                                });
                                if (ambiguousSlot) continue;
                                legacyMatches.push({
                                    event_key: emptyExecKey,
                                    observed_at: emptyRow.observed_at,
                                    parsed: parsedEmpty,
                                });
                                legacyMatches.sort((a, b) => a.observed_at - b.observed_at);
                            }
                        }
                    }
                }
            }
            if (sameKeyStored) {
                const old = sameKeyStored.parsed;
                const storedObservedAt = sameKeyStored.observed_at;
                const incomingObservedAt = event.source_observed_at ?? 0;
                const isOlderObservation = !shouldIncomingEventReplaceValues(old, event, storedObservedAt);
                const enrichesOlderObservation = isOlderObservation && olderObservationEnrichesNewer(old, event);
                if (isOlderObservation && legacyMatches.length === 0 && !enrichesOlderObservation) {
                    try {
                        applyTrackedRateLock(event.event_key!, old, sameKeyStored.created_seq > 0 ? sameKeyStored.created_seq : undefined);
                    } catch (error) {
                        markRatesDirty();
                        warnThrottled('usage-ledger', 'backfill rate lock for existing event failed', error);
                    }
                    continue;
                }
                const maxObserved = Math.max(
                    incomingObservedAt,
                    storedObservedAt,
                    ...legacyMatches.map(m => m.observed_at)
                );
                if (isOlderObservation) {
                    if (!enrichesOlderObservation) {
                        // 当前事件观测更旧且无补全增量时，不覆写新观测的记录，仅完成孤立旧别名归并
                        const preserved: LedgerEvent = { ...old };
                        for (const legacyMatch of legacyMatches) {
                            mergeLegacyMetadataIntoEvent(preserved, legacyMatch.parsed, { preserveTargetEnvironment: true });
                        }
                        bindAliases(event.event_key!, preserved, event.legacy_event_key, legacyMatches, null, hasLegacyConflict);
                        applyTrackedRateLock(event.event_key!, preserved, sameKeyStored.created_seq > 0 ? sameKeyStored.created_seq : undefined);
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
                    if (areLedgerEventsEqualIgnoringObservedAt(old, event)) {
                        if (maxObserved > storedObservedAt) {
                            updateObserved.run(maxObserved, event.event_key!);
                        }
                        bindAliases(event.event_key!, old, event.legacy_event_key, legacyMatches, null, hasLegacyConflict);
                        applyTrackedRateLock(event.event_key!, old, sameKeyStored.created_seq > 0 ? sameKeyStored.created_seq : undefined);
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
            if (sameKeyStored) {
                revisionUndo.preserveBeforeOverwrite(
                    event.event_key!,
                    Number(sameKeyStored.timestamp ?? 0),
                    JSON.stringify(sameKeyStored.parsed),
                    Number(sameKeyStored.updated_seq ?? 0)
                );
            }
            const revInfo = revision.run(event.event_key!, event.timestamp_seconds, payload);
            const insertedSeq = Number(revInfo.lastInsertRowid ?? 0);
            upsert.run(
                ...ledgerEventToV3BindParams(event, {
                    observedAt: event.source_observed_at ?? 0,
                    createdSeq: insertedSeq,
                    updatedSeq: insertedSeq,
                })
            );
            bindAliases(event.event_key!, event, event.legacy_event_key, legacyMatches, insertedSeq, hasLegacyConflict);
            const knownFirstSeq = sameKeyStored && sameKeyStored.created_seq > 0 ? sameKeyStored.created_seq : insertedSeq;
            applyTrackedRateLock(event.event_key!, event, knownFirstSeq);
        }
        if (Number.isFinite(changedRateMinSeq)) {
            db.prepare('INSERT INTO rate_changes VALUES((SELECT COALESCE(MAX(version),0)+1 FROM rate_changes),?)').run(changedRateMinSeq);
        } else if (locksWritten > 0) {
            db.prepare('INSERT INTO rate_changes VALUES((SELECT COALESCE(MAX(version),0)+1 FROM rate_changes),?)').run(0);
        }
        if (canAdvanceRatesReconciled) {
            const postTxMaxSeq = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
            const postTxRateRev = Number(db.prepare('SELECT COALESCE(MAX(version),0) AS n FROM rate_changes').get()?.n ?? 0);
            const postRevStamp = `${postTxMaxSeq}:${postTxRateRev}`;
            if (postRevStamp !== preRevStamp) {
                db.prepare("INSERT OR REPLACE INTO ledger_meta(key,value) VALUES('rates_reconciled_rev',?)").run(postRevStamp);
                if (canAdvanceRatesClean) {
                    db.prepare("INSERT OR REPLACE INTO ledger_meta(key,value) VALUES('rates_clean_rev',?)").run(postRevStamp);
                }
            }
        } else if (preClean) {
            db.prepare("DELETE FROM ledger_meta WHERE key='rates_clean_rev'").run();
        }
        const receiptCounts = writeSaveReceiptsInTx(db, receiptList, localSourceReceiptList);
        receiptsWritten = receiptCounts.receiptsWritten;
        localSourceReceiptsWritten = receiptCounts.localSourceReceiptsWritten;
        if (typeof options?.archivedFileStamp === 'string' && options.archivedFileStamp.length > 0 && options.archivedFileStamp.length <= 256) {
            db.prepare("INSERT OR REPLACE INTO ledger_meta(key,value) VALUES('imported_archived_file_stamp',?)").run(options.archivedFileStamp);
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
