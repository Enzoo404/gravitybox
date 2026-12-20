import type { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { LedgerEvent } from '../usage-ledger.js';
import {
    aggregateLedger,
    collectQuotaIdentityPairs,
    computePinnedIdentityDigest,
    isEventIndexCurrent,
    markEventIndexSynced,
    safeRollback,
    stepEventIndexBackfill,
    type AggregateOptions,
} from '../usage-aggregate.js';
import type { LocalSourceReceipt, SyncReceipt } from '../usage-types.js';
import { bt } from '../i18n.js';
import {
    getDbRuntimeIdentity,
    hasCompletedLegacyImport,
    isSyntheticRecoveredDb,
    isUninitializedOrPartialDb,
    validLedgerEvent,
    withReadTransaction,
} from './worker-validation.js';
import {
    ensureImportedLegacyBaseline,
    reconcileDuplicateLegacyAliases,
    repairConflictingLegacyAliases,
} from './worker-legacy-migration.js';
import {
    deleteSupersededAliasRateLocks,
    ensureEventSeqColumns,
    getActivePinBounds,
    hasEventSeqColumns,
    hasRateProfilesTable,
    hasTable,
    rateProfilesLeftJoinSql,
    resolvedRatePriceExpr,
} from './ledger-storage.js';
import {
    LEDGER_SCHEMA_VERSION_V2,
    LEDGER_SCHEMA_VERSION_V3,
    V3_EVENTS_SELECT_EVENT_COLS,
    hasV3EventsTable,
    v3RowToLedgerEvent,
} from './ledger-schema-v3.js';

function isSupportedLedgerVersion(version: number): boolean {
    return version === LEDGER_SCHEMA_VERSION_V2 || version === LEDGER_SCHEMA_VERSION_V3;
}

export function handleReviewOp(legacyPath: string, getLegacyEvents: () => LedgerEvent[]) {
    const legacyEvents = getLegacyEvents();
    const suspicious = legacyEvents.filter(event => isSyntheticRecoveredDb(event.db_file) || !event.source_id);
    const synthetic = suspicious.filter(event => isSyntheticRecoveredDb(event.db_file));
    return {
        readOnly: true,
        baselinePath: existsSync(legacyPath) ? legacyPath : null,
        baselineSha256: existsSync(legacyPath) ? createHash('sha256').update(readFileSync(legacyPath)).digest('hex') : null,
        originalEventCount: legacyEvents.length,
        syntheticCount: synthetic.length,
        identityReviewCount: suspicious.length - synthetic.length,
        proposedExcludedTokens: synthetic.reduce((sum, event) => sum + event.total_tokens, 0),
        proposedExcludedRequests: synthetic.length,
        samples: suspicious.slice(0, 50).map(event => ({
            eventKey: event.event_key,
            reason: isSyntheticRecoveredDb(event.db_file) ? bt('ledger.review.reason_synthetic') : bt('ledger.review.reason_missing_attribution'),
            before: { model: event.model, tokens: event.total_tokens, timestamp: event.timestamp_seconds, account: event.account_email ?? event.account_id ?? null },
            after: isSyntheticRecoveredDb(event.db_file) ? bt('ledger.review.after_synthetic') : bt('ledger.review.after_unverified'),
        })),
        message: bt('ledger.review.message'),
    };
}

export function handleLoadOp(db: DatabaseSync, getLegacyEvents: () => LedgerEvent[]) {
    const result = new Map<string, LedgerEvent>();
    return withReadTransaction(db, () => {
        const uv = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
        if (isUninitializedOrPartialDb(db, uv)) {
            for (const event of getLegacyEvents()) {
                result.set(event.event_key!, {
                    ...event, account_id: undefined, account_email: undefined, account_confidence: 'legacy',
                });
            }
            return [...result.values()];
        }
        if (!isSupportedLedgerVersion(uv)) {
            throw Error(bt('ledger.err.unsupported_version'));
        }
        if (!hasCompletedLegacyImport(db)) {
            for (const event of getLegacyEvents()) {
                result.set(event.event_key!, {
                    ...event, account_id: undefined, account_email: undefined, account_confidence: 'legacy',
                });
            }
        }
        if (hasV3EventsTable(db)) {
            const cols = V3_EVENTS_SELECT_EVENT_COLS('e');
            const loadSql = `SELECT ${cols} FROM events e WHERE e.is_superseded = 0 ORDER BY e.timestamp, e.event_key`;
            for (const row of db.prepare(loadSql).iterate() as Iterable<Record<string, unknown>>) {
                const event = v3RowToLedgerEvent(row, { applyObservedAtFallback: true });
                if (!validLedgerEvent(event)) {
                    throw Error(bt('ledger.err.corrupt_event_stop'));
                }
                result.set(event.event_key!, event);
            }
            return [...result.values()];
        }
        const hasAliases = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='event_aliases'").get()?.ok);
        const loadSql = hasAliases
            ? 'SELECT e.payload,e.observed_at FROM events e LEFT JOIN event_aliases a ON a.legacy_key=e.event_key WHERE a.legacy_key IS NULL ORDER BY e.timestamp, e.event_key'
            : 'SELECT payload,observed_at FROM events ORDER BY timestamp, event_key';
        for (const row of db.prepare(loadSql).iterate()) {
            const event: unknown = JSON.parse(String(row.payload));
            if (!validLedgerEvent(event)) {
                throw Error(bt('ledger.err.corrupt_event_stop'));
            }
            if (Number(row.observed_at) > 0) event.source_observed_at = Number(row.observed_at);
            result.set(event.event_key!, event);
        }
        return [...result.values()];
    });
}

export function handleReceiptsOp(db: DatabaseSync, version: number, options: unknown) {
    if (isUninitializedOrPartialDb(db, version)) {
        return {};
    }
    if (!isSupportedLedgerVersion(version)) {
        throw Error(bt('ledger.err.unsupported_version'));
    }
    const hasReceipts = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='sync_receipts'").get()?.ok);
    if (!hasReceipts) return {};
    const receiptCols = new Set((db.prepare('PRAGMA table_info(sync_receipts)').all() as Array<{ name: string }>).map(c => c.name));
    const incompleteExpr = receiptCols.has('incomplete') ? 'incomplete' : '0 AS incomplete';
    const unresolvedTsExpr = receiptCols.has('unresolved_ts_offset') ? 'unresolved_ts_offset' : '-1 AS unresolved_ts_offset';
    const selectSql = `SELECT source_id,environment_id,cursor_offset,step_offset,last_modified_sec,step_count,committed_at,${incompleteExpr},${unresolvedTsExpr} FROM sync_receipts`;
    const mapReceiptRow = (row: Record<string, unknown>): SyncReceipt => {
        const unresolvedTsOffset = Number(row.unresolved_ts_offset ?? -1);
        return {
            source_id: String(row.source_id),
            environment_id: String(row.environment_id ?? 'local'),
            cursor_offset: Number(row.cursor_offset ?? 0),
            step_offset: Number(row.step_offset ?? 0),
            last_modified_sec: Number(row.last_modified_sec ?? 0),
            step_count: Number(row.step_count ?? 0),
            committed_at: Number(row.committed_at ?? 0),
            ...(Number(row.incomplete ?? 0) === 1 ? { incomplete: true } : {}),
            ...(Number.isSafeInteger(unresolvedTsOffset) && unresolvedTsOffset >= 0 ? { unresolved_ts_offset: unresolvedTsOffset } : {}),
        };
    };
    const scopedByEnv = Boolean((options as { scopedByEnvironment?: unknown } | undefined)?.scopedByEnvironment);
    const out: Record<string, SyncReceipt> = {};
    for (const row of db.prepare(selectSql).all() as Array<Record<string, unknown>>) {
        const rec = mapReceiptRow(row);
        out[rec.source_id] = rec;
        if (scopedByEnv && rec.environment_id) {
            out[`${rec.environment_id}::${rec.source_id}`] = rec;
        }
    }
    if (scopedByEnv) {
        const hasEnvReceipts = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='sync_receipts_by_env'").get()?.ok);
        if (hasEnvReceipts) {
            for (const row of db.prepare(
                'SELECT source_id,environment_id,cursor_offset,step_offset,last_modified_sec,step_count,committed_at,incomplete,unresolved_ts_offset FROM sync_receipts_by_env'
            ).all() as Array<Record<string, unknown>>) {
                const rec = mapReceiptRow(row);
                if (rec.environment_id) {
                    out[`${rec.environment_id}::${rec.source_id}`] = rec;
                }
                if (!out[rec.source_id]) {
                    out[rec.source_id] = rec;
                }
            }
        }
    }
    return out;
}

export function handleLocalSourceReceiptsOp(db: DatabaseSync, version: number) {
    if (isUninitializedOrPartialDb(db, version)) {
        return {};
    }
    if (!isSupportedLedgerVersion(version)) {
        throw Error(bt('ledger.err.unsupported_version'));
    }
    const hasLocalReceipts = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='local_source_receipts'").get()?.ok);
    if (!hasLocalReceipts) return {};
    return Object.fromEntries(
        db.prepare('SELECT source_id,mtime_ms,size,wal_mtime_ms,wal_size,projection_version,committed_at FROM local_source_receipts').all().map(row => [
            String(row.source_id),
            {
                source_id: String(row.source_id),
                mtime_ms: Number(row.mtime_ms ?? 0),
                size: Number(row.size ?? 0),
                wal_mtime_ms: Number(row.wal_mtime_ms ?? 0),
                wal_size: Number(row.wal_size ?? 0),
                projection_version: Number(row.projection_version ?? 0),
                committed_at: Number(row.committed_at ?? 0),
            } satisfies LocalSourceReceipt,
        ])
    );
}

export function handleLedgerStateOp(db: DatabaseSync, options: { includeReceipts?: boolean } | undefined) {
    return withReadTransaction(db, () => {
        const txVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
        if (isUninitializedOrPartialDb(db, txVersion)) {
            return { exists: false, instanceId: null, maxSeq: 0, rateRevision: 0, eventsCount: 0, localSourceReceipts: {} };
        }
        if (!isSupportedLedgerVersion(txVersion)) {
            throw Error(bt('ledger.err.unsupported_version'));
        }
        const hasMeta = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='ledger_meta'").get()?.ok);
        const hasRevisions = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='event_revisions'").get()?.ok);
        const hasRateChanges = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='rate_changes'").get()?.ok);
        const hasEvents = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='events'").get()?.ok);
        const includeReceipts = options?.includeReceipts !== false;
        const hasLocalReceipts = includeReceipts && Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='local_source_receipts'").get()?.ok);
        const instanceId = hasMeta
            ? ((db.prepare("SELECT value FROM ledger_meta WHERE key='ledger_instance_id'").get() as { value?: unknown } | undefined)?.value as string | undefined) ?? null
            : null;
        const archivedFileStamp = hasMeta
            ? ((db.prepare("SELECT value FROM ledger_meta WHERE key='imported_archived_file_stamp'").get() as { value?: unknown } | undefined)?.value as string | undefined) ?? null
            : null;
        const maxSeq = hasRevisions ? Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0) : 0;
        const rateRevision = hasRateChanges ? Number(db.prepare('SELECT COALESCE(MAX(version),0) AS n FROM rate_changes').get()?.n ?? 0) : 0;
        const eventsCount = hasEvents ? Number(db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n ?? 0) : 0;
        const localSourceReceipts = hasLocalReceipts
            ? Object.fromEntries(
                db.prepare('SELECT source_id,mtime_ms,size,wal_mtime_ms,wal_size,projection_version,committed_at FROM local_source_receipts').all().map(row => [
                    String(row.source_id),
                    {
                        source_id: String(row.source_id),
                        mtime_ms: Number(row.mtime_ms ?? 0),
                        size: Number(row.size ?? 0),
                        wal_mtime_ms: Number(row.wal_mtime_ms ?? 0),
                        wal_size: Number(row.wal_size ?? 0),
                        projection_version: Number(row.projection_version ?? 0),
                        committed_at: Number(row.committed_at ?? 0),
                    } satisfies LocalSourceReceipt,
                ])
            )
            : {};
        return {
            exists: true,
            instanceId,
            maxSeq,
            rateRevision,
            eventsCount,
            schemaVersion: txVersion,
            legacyImportCompleted: hasCompletedLegacyImport(db),
            ...(archivedFileStamp ? { archivedFileStamp } : {}),
            localSourceReceipts,
        };
    });
}

export function handleVersionOp(db: DatabaseSync) {
    return withReadTransaction(db, () => {
        const txVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
        if (isUninitializedOrPartialDb(db, txVersion)) return JSON.stringify([0, 0]);
        return JSON.stringify([db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n, db.prepare('SELECT COALESCE(MAX(version),0) AS n FROM rate_changes').get()?.n]);
    });
}

export function handleLocksOp(db: DatabaseSync, version: number) {
    if (isUninitializedOrPartialDb(db, version)) return {};
    if (!isSupportedLedgerVersion(version)) {
        throw Error(bt('ledger.err.rate_index_unsupported'));
    }
    const hasProfiles = hasRateProfilesTable(db);
    const joinSql = rateProfilesLeftJoinSql('l', 'rp', hasProfiles);
    const priceExpr = resolvedRatePriceExpr('l', 'rp', hasProfiles);
    const lockRows = db.prepare(`SELECT l.event_key,l.usd,${priceExpr} AS unit_price FROM rate_locks l ${joinSql} LIMIT 50001`).all();
    if (lockRows.length > 50000) {
        throw Error('RATE_LOCKS_EXCEED_MEMORY_LIMIT');
    }
    const parsedByRaw = new Map<string, Record<string, unknown>>();
    return Object.fromEntries(lockRows.map(row => {
        const rawPrice = String(row.unit_price);
        let price = parsedByRaw.get(rawPrice);
        if (!price) {
            const parsed = JSON.parse(rawPrice) as Record<string, unknown>;
            if (!['input', 'output', 'cached'].every(key => typeof parsed[key] === 'number' && Number.isFinite(parsed[key]) && (parsed[key] as number) >= 0)) {
                throw Error(bt('ledger.err.rate_index_corrupt'));
            }
            price = Object.freeze(parsed);
            parsedByRaw.set(rawPrice, price);
        }
        if (!Number.isFinite(row.usd) || Number(row.usd) < 0) {
            throw Error(bt('ledger.err.rate_index_corrupt'));
        }
        return [String(row.event_key), { usd: Number(row.usd), price }];
    }));
}

export function handleBackfillIndexStepOp(db: DatabaseSync, options: { batchSize?: number; timeBudgetMs?: number } | undefined) {
    if (hasV3EventsTable(db)) {
        return { done: true, processed: 0, ready: true, progressed: true, schemaVersion: 3 };
    }
    const currentRev = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
    return stepEventIndexBackfill(db, currentRev, {
        batchSize: typeof options?.batchSize === 'number' ? options.batchSize : undefined,
        timeBudgetMs: typeof options?.timeBudgetMs === 'number' ? options.timeBudgetMs : undefined,
    });
}

export function handleRenewOp(
    db: DatabaseSync,
    options: { revision?: number; snapshotId?: string; pinnedQuotaIdentityPairs?: Array<[string, string]> }
): boolean {
    const revision = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n);
    if (options.revision !== revision || !options.snapshotId) {
        return false;
    }
    if (Array.isArray(options.pinnedQuotaIdentityPairs)) {
        const pinnedDigest = computePinnedIdentityDigest([], options.pinnedQuotaIdentityPairs);
        const currentDigest = computePinnedIdentityDigest([], collectQuotaIdentityPairs(db));
        if (pinnedDigest !== currentDigest) {
            return false;
        }
    }
    db.prepare('INSERT INTO snapshot_pins VALUES(?,?,?) ON CONFLICT(snapshot_id) DO UPDATE SET expires=excluded.expires').run(options.snapshotId, revision, Date.now() + 600000);
    return true;
}

export function runPruneMaintenance(db: DatabaseSync, operation: string): void {
    db.prepare('DELETE FROM snapshot_pins WHERE expires<?').run(Date.now());
    const currentRevBeforePrune = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
    const indexWasCurrentBeforePrune = isEventIndexCurrent(db, currentRevBeforePrune);
    const pinBounds = getActivePinBounds(db);
    const cutoff = pinBounds.hasActivePins && pinBounds.minPinRevision !== null
        ? pinBounds.minPinRevision
        : currentRevBeforePrune;
    const lastDeadRowCompaction = Number(db.prepare("SELECT last_run FROM ledger_maintenance WHERE key='alias_dead_rows'").get()?.last_run ?? 0);
    const shouldCompactAliasedDeadRows = operation === 'prune' || (Date.now() - lastDeadRowCompaction > 3600 * 1000);
    db.exec('BEGIN IMMEDIATE');
    try {
        ensureEventSeqColumns(db);
        const hasSeqCols = hasEventSeqColumns(db);
        if (hasSeqCols && currentRevBeforePrune > 0) {
            // Backfill missing created_seq/updated_seq from event_revisions before pruning unchanged revisions
            // so pinned MVCC queries and event_index backfill always reconstruct exact event versions.
            if (db.prepare('SELECT 1 AS hit FROM events WHERE created_seq = 0 OR updated_seq = 0 LIMIT 1').get()?.hit) {
                db.exec(`
                    UPDATE events
                    SET created_seq = CASE
                            WHEN created_seq > 0 THEN created_seq
                            ELSE COALESCE((SELECT MIN(r.seq) FROM event_revisions r WHERE r.event_key = events.event_key), 0)
                        END,
                        updated_seq = CASE
                            WHEN updated_seq > 0 THEN MAX(updated_seq, COALESCE((SELECT MAX(r.seq) FROM event_revisions r WHERE r.event_key = events.event_key), 0))
                            ELSE COALESCE((SELECT MAX(r.seq) FROM event_revisions r WHERE r.event_key = events.event_key), 0)
                        END
                    WHERE created_seq = 0 OR updated_seq = 0
                `);
            }
        }
        if (shouldCompactAliasedDeadRows) {
            // Preserve all historical locked rates on canonical keys before compacting superseded alias payload rows.
            db.exec(`INSERT OR IGNORE INTO rate_locks(event_key, unit_price, usd)
                     SELECT a.event_key, l.unit_price, l.usd
                     FROM event_aliases a
                     JOIN events ce ON ce.event_key = a.event_key
                     JOIN rate_locks l ON l.event_key = a.legacy_key
                     WHERE a.legacy_key <> a.event_key`);
            // Remove historical revision payloads belonging strictly to aliases already superseded at or before the active pin cutoff.
            db.prepare(`DELETE FROM event_revisions
                        WHERE seq < ?
                          AND seq <> ?
                          AND EXISTS (
                              SELECT 1 FROM event_aliases a
                              JOIN events ce ON ce.event_key = a.event_key
                              LEFT JOIN event_alias_sequences seq ON seq.legacy_key = a.legacy_key
                              WHERE a.legacy_key = event_revisions.event_key
                                AND a.legacy_key <> a.event_key
                                AND COALESCE(seq.created_seq,0) <= ?
                          )`).run(cutoff, currentRevBeforePrune, cutoff);
            // Remove superseded alias payload rows from events when no active pinned revision still references them.
            db.prepare(`DELETE FROM events
                        WHERE EXISTS (
                            SELECT 1 FROM event_aliases a
                            JOIN events ce ON ce.event_key = a.event_key
                            LEFT JOIN event_alias_sequences seq ON seq.legacy_key = a.legacy_key
                            WHERE a.legacy_key = events.event_key
                              AND a.legacy_key <> a.event_key
                              AND COALESCE(seq.created_seq,0) <= ?
                        )
                        AND (events.updated_seq = 0 OR events.updated_seq < ?)
                        AND NOT EXISTS (
                            SELECT 1 FROM event_revisions r
                            WHERE r.event_key = events.event_key
                              AND r.seq >= ?
                        )`).run(cutoff, cutoff, cutoff);
            // Remove superseded alias rate_locks whose canonical target is already locked and legacy key has no remaining rows.
            deleteSupersededAliasRateLocks(db, cutoff);
            db.prepare("INSERT OR REPLACE INTO ledger_maintenance VALUES('alias_dead_rows',?)").run(Date.now());
        }
        // Prune redundant event_revisions rows while always keeping:
        //   - the single global maxSeq anchor row (preserves MAX(seq) watermark),
        //   - any row with seq >= cutoff (visible to or newer than active pins),
        //   - when active pins exist, the latest <= cutoff before-image for events mutated or deleted after cutoff.
        if (currentRevBeforePrune > 0) {
            if (!pinBounds.hasActivePins) {
                db.prepare('DELETE FROM event_revisions WHERE seq < ?').run(currentRevBeforePrune);
            } else {
                db.prepare(`DELETE FROM event_revisions
                            WHERE seq < ?
                              AND seq <> ?
                              AND (
                                  seq <> COALESCE((SELECT MAX(n.seq) FROM event_revisions n WHERE n.event_key = event_revisions.event_key AND n.seq <= ?), -1)
                                  OR EXISTS (
                                      SELECT 1 FROM events e
                                      WHERE e.event_key = event_revisions.event_key
                                        AND e.updated_seq > 0
                                        AND e.updated_seq <= ?
                                  )
                              )`).run(cutoff, currentRevBeforePrune, cutoff, cutoff);
            }
        }
        // Any alias sequence <= cutoff is already visible to all active and future pins (identical to COALESCE(created_seq, 0) <= pin).
        if (hasTable(db, 'event_alias_sequences')) {
            db.prepare('DELETE FROM event_alias_sequences WHERE created_seq <= ?').run(cutoff);
        }
        if (!hasV3EventsTable(db)) {
            // Drop superseded overlapping secondary indexes if still present on upgraded ledgers.
            db.exec('DROP INDEX IF EXISTS event_index_time; DROP INDEX IF EXISTS event_index_acc_time; DROP INDEX IF EXISTS events_account_time;');
            if (indexWasCurrentBeforePrune) {
                const currentRevAfterPrune = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
                markEventIndexSynced(db, currentRevAfterPrune, { skipCounts: true });
            }
        }
        db.prepare("INSERT OR REPLACE INTO ledger_maintenance VALUES('revisions',?)").run(Date.now());
        db.exec('COMMIT');
    } catch (error) {
        safeRollback(db);
        throw error;
    }
    try {
        db.exec('PRAGMA wal_checkpoint(PASSIVE);');
        const pageSize = Number(db.prepare('PRAGMA page_size').get()?.page_size ?? 4096);
        const pageCount = Number(db.prepare('PRAGMA page_count').get()?.page_count ?? 0);
        const freePages = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0);
        const freeBytes = freePages * pageSize;
        const lastVacuum = Number(db.prepare("SELECT last_run FROM ledger_maintenance WHERE key='vacuum'").get()?.last_run ?? 0);
        const shouldVacuum =
            (operation === 'prune' && freeBytes >= 4 * 1024 * 1024) ||
            (Date.now() - lastVacuum > 6 * 3600 * 1000 &&
                freeBytes >= 32 * 1024 * 1024 &&
                pageCount > 0 &&
                freePages / pageCount >= 0.25);
        if (shouldVacuum) {
            db.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');
            db.prepare("INSERT OR REPLACE INTO ledger_maintenance VALUES('vacuum',?)").run(Date.now());
        }
    } catch {
        // 只读并发持有快照时延后至下个维护周期执行物理紧缩，不阻断写入
    }
}

export function handleCountOp(db: DatabaseSync, version: number, getLegacyEvents: () => LedgerEvent[]): number {
    if (isUninitializedOrPartialDb(db, version)) {
        return getLegacyEvents().length;
    }
    const isV3 = hasV3EventsTable(db);
    const hasAliases = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='event_aliases'").get()?.ok);
    const dbCount = Number(
        (isV3
            ? db.prepare('SELECT COUNT(*) AS count FROM events WHERE is_superseded = 0').get()
            : hasAliases
                ? db.prepare('SELECT COUNT(*) AS count FROM events e LEFT JOIN event_aliases a ON a.legacy_key=e.event_key WHERE a.legacy_key IS NULL').get()
                : db.prepare('SELECT COUNT(*) AS count FROM events').get())?.count ?? 0
    );
    if (hasCompletedLegacyImport(db)) return dbCount;
    const legacyEvents = getLegacyEvents();
    if (legacyEvents.length === 0) return dbCount;
    const checkExists = isV3
        ? db.prepare(
            hasAliases
                ? 'SELECT 1 AS ok FROM events WHERE event_key=? UNION ALL SELECT 1 AS ok FROM event_aliases WHERE legacy_key=? UNION ALL SELECT 1 AS ok FROM events WHERE legacy_event_key=? LIMIT 1'
                : 'SELECT 1 AS ok FROM events WHERE event_key=? UNION ALL SELECT 1 AS ok FROM events WHERE legacy_event_key=? LIMIT 1'
        )
        : db.prepare(
            hasAliases
                ? "SELECT 1 AS ok FROM events WHERE event_key=? UNION ALL SELECT 1 AS ok FROM event_aliases WHERE legacy_key=? UNION ALL SELECT 1 AS ok FROM events WHERE json_extract(payload,'$.legacy_event_key')=? LIMIT 1"
                : "SELECT 1 AS ok FROM events WHERE event_key=? UNION ALL SELECT 1 AS ok FROM events WHERE json_extract(payload,'$.legacy_event_key')=? LIMIT 1"
        );
    let unimported = 0;
    for (const ev of legacyEvents) {
        if (isSyntheticRecoveredDb(ev.db_file) || !ev.event_key) continue;
        const hit = hasAliases
            ? checkExists.get(ev.event_key, ev.event_key, ev.event_key)
            : checkExists.get(ev.event_key, ev.event_key);
        if (!hit) unimported++;
    }
    return dbCount + unimported;
}

export function handleAggregateOp(
    db: DatabaseSync,
    path: string,
    legacyPath: string,
    options: AggregateOptions,
    getLegacyEvents: () => LedgerEvent[]
) {
    const isV3 = hasV3EventsTable(db);
    let legacyEvents: LedgerEvent[] = [];
    if (isV3 && !hasCompletedLegacyImport(db)) {
        legacyEvents = getLegacyEvents();
        ensureImportedLegacyBaseline(db, path, legacyPath, legacyEvents);
    } else {
        try {
            legacyEvents = getLegacyEvents();
        } catch {
            legacyEvents = [];
        }
    }
    if (isV3) {
        reconcileDuplicateLegacyAliases(db);
        repairConflictingLegacyAliases(db);
    }
    const aggregated = aggregateLedger(db, { ...options, cacheKey: getDbRuntimeIdentity(db, path) });
    return {
        ...aggregated,
        legacy_import_pending: !isV3 && !hasCompletedLegacyImport(db) && legacyEvents.length > 0,
        ledger_review_records: legacyEvents.filter(event => !event.source_id || isSyntheticRecoveredDb(event.db_file)).length,
    };
}
