import type { DatabaseSync } from 'node:sqlite';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { LedgerEvent } from '../usage-ledger.js';
import {
    confidenceRank,
    mergeOlderObservationInPlace,
} from '../usage-event-merge.js';
import { isOwnedByCurrentUser } from '../platform/index.js';
import {
    invalidateAggregateIndexCache,
    isCompatibleLegacyEventMatch,
    resetEventIndexBackfillState,
    safeRollback,
} from '../usage-aggregate.js';
import { readRateMirror } from '../usage-revalue.js';
import { bt } from '../i18n.js';
import {
    compactUnitPrice,
    getDbIdentity,
    isSyntheticRecoveredDb,
    readLedgerMeta,
    regular,
    validLedgerEvent,
    writeLedgerMeta,
} from './worker-validation.js';
import {
    createRateProfileEncoder,
    createRevisionUndoHelper,
    hasEventSeqColumns,
} from './ledger-storage.js';

interface LegacyBaselineCache {
    path: string;
    dev: number;
    ino: number;
    size: number;
    mtimeMs: number;
    events: LedgerEvent[];
}

interface LegacyRateMirrorEntry {
    price?: unknown;
    p?: number;
    usd?: number;
}

interface LegacyRateMirrorFile {
    version?: number;
    profiles?: unknown[];
    entries?: Record<string, LegacyRateMirrorEntry>;
}

let cachedLegacyBaseline: LegacyBaselineCache | null = null;

export function ensureImportedLegacyRates(db: DatabaseSync, dbPath: string): void {
    const dbIdentity = getDbIdentity(dbPath);
    const ratesPath = join(dirname(dbPath), 'usage-rate-locks.json');
    if (!existsSync(ratesPath)) return;
    regular(ratesPath);
    const ratesStat = lstatSync(ratesPath);
    const ratesStamp = `${ratesStat.dev}:${ratesStat.ino}:${ratesStat.size}:${ratesStat.mtimeMs}`;
    if (readLedgerMeta(db, 'imported_rates_stamp') === ratesStamp) {
        return;
    }
    const bytes = readRateMirror(ratesPath);
    if (!bytes) return;
    const rates = JSON.parse(bytes.toString('utf8')) as LegacyRateMirrorFile;
    if (rates.version !== 1 || !rates.entries || typeof rates.entries !== 'object')
        throw Error(bt('ledger.err.legacy_rates_invalid'));
    const entries = Object.entries<LegacyRateMirrorEntry>(rates.entries);
    let insertedCount = 0;
    if (entries.length > 0) {
        const insertRate = db.prepare('INSERT OR IGNORE INTO rate_locks VALUES(?,?,?)');
        const rateEncoder = createRateProfileEncoder(db);
        db.exec('BEGIN IMMEDIATE');
        try {
            for (const [key, item] of entries) {
                const rawPrice = item?.price ?? (typeof item?.p === 'number' ? rates.profiles?.[item.p] : undefined);
                const price = compactUnitPrice(rawPrice);
                if (!price || typeof item?.usd !== 'number' || !Number.isFinite(item.usd) || item.usd < 0)
                    throw Error(bt('ledger.err.legacy_rate_entry_invalid'));
                insertedCount += Number(insertRate.run(key, rateEncoder.encode(JSON.stringify(price)), item.usd).changes ?? 0);
            }
            if (insertedCount > 0) {
                db.prepare('INSERT INTO rate_changes VALUES((SELECT COALESCE(MAX(version),0)+1 FROM rate_changes),0)').run();
                db.prepare("DELETE FROM ledger_meta WHERE key='rates_reconciled_rev'").run();
            }
            writeLedgerMeta(db, 'imported_rates_stamp', ratesStamp);
            db.exec('COMMIT');
        } catch (error) {
            safeRollback(db);
            throw error;
        }
    } else {
        writeLedgerMeta(db, 'imported_rates_stamp', ratesStamp);
    }
    if (insertedCount > 0) {
        invalidateAggregateIndexCache(dbIdentity);
    }
}

export function ensureImportedLegacyBaseline(
    db: DatabaseSync,
    dbPath: string,
    legacyPath: string,
    legacyEvents: LedgerEvent[],
    importRates = true
): void {
    const dbIdentity = getDbIdentity(dbPath);
    if (importRates) ensureImportedLegacyRates(db, dbPath);
    const legacyStamp = cachedLegacyBaseline?.path === legacyPath
        ? `${cachedLegacyBaseline.dev}:${cachedLegacyBaseline.ino}:${cachedLegacyBaseline.size}:${cachedLegacyBaseline.mtimeMs}`
        : `len:${legacyEvents.length}`;
    if (legacyEvents.length > 0) {
        if (readLedgerMeta(db, 'imported_legacy_stamp') === legacyStamp) {
            return;
        }
        const importable = legacyEvents.filter(event => !isSyntheticRecoveredDb(event.db_file));
        let insertedLegacy = 0;
        if (importable.length > 0) {
            const hasSeqCols = hasEventSeqColumns(db);
            const insert = db.prepare('INSERT OR IGNORE INTO events(event_key,timestamp,account_id,model,payload) VALUES(?,?,?,?,?)');
            const revision = db.prepare('INSERT INTO event_revisions(event_key,timestamp,payload) VALUES(?,?,?)');
            const setEventSeq = hasSeqCols
                ? db.prepare('UPDATE events SET created_seq=CASE WHEN created_seq>0 THEN created_seq ELSE ? END, updated_seq=? WHERE event_key=?')
                : null;
            db.exec('BEGIN IMMEDIATE');
            try {
                for (const event of importable) {
                    const payload = JSON.stringify({ ...event, account_id: undefined, account_email: undefined, account_confidence: 'legacy' });
                    if (insert.run(event.event_key!, event.timestamp_seconds, null, event.model, payload).changes) {
                        const revInfo = revision.run(event.event_key!, event.timestamp_seconds, payload);
                        const seq = Number(revInfo.lastInsertRowid ?? 0);
                        if (setEventSeq && seq > 0) {
                            setEventSeq.run(seq, seq, event.event_key!);
                        }
                        insertedLegacy++;
                    }
                }
                if (insertedLegacy > 0) {
                    resetEventIndexBackfillState(db);
                    db.prepare("DELETE FROM ledger_meta WHERE key='rates_reconciled_rev'").run();
                }
                writeLedgerMeta(db, 'imported_legacy_stamp', legacyStamp);
                db.exec('COMMIT');
            } catch (error) {
                safeRollback(db);
                throw error;
            }
        } else {
            writeLedgerMeta(db, 'imported_legacy_stamp', legacyStamp);
        }
        if (insertedLegacy > 0) {
            invalidateAggregateIndexCache(dbIdentity);
        }
    }
}

export function readValidatedLegacyEvents(legacyPath: string): LedgerEvent[] {
    if (!existsSync(legacyPath)) {
        if (cachedLegacyBaseline?.path === legacyPath) cachedLegacyBaseline = null;
        return [];
    }
    const stat = lstatSync(legacyPath);
    if (!stat.isFile() || stat.isSymbolicLink() || !isOwnedByCurrentUser(stat))
        throw Error(bt('ledger.err.file_identity_mismatch'));
    if (stat.size > 64 * 1024 * 1024)
        throw Error(bt('ledger.err.legacy_json_budget'));
    if (
        cachedLegacyBaseline &&
        cachedLegacyBaseline.path === legacyPath &&
        cachedLegacyBaseline.dev === stat.dev &&
        cachedLegacyBaseline.ino === stat.ino &&
        cachedLegacyBaseline.size === stat.size &&
        cachedLegacyBaseline.mtimeMs === stat.mtimeMs
    ) {
        return cachedLegacyBaseline.events;
    }
    const legacy = JSON.parse(readFileSync(legacyPath, 'utf8')) as { version?: unknown; events?: unknown } | null;
    if (![1, 2].includes(Number(legacy?.version)) || !Array.isArray(legacy?.events) || !legacy.events.every(validLedgerEvent)) {
        throw Error(bt('ledger.err.legacy_corrupt'));
    }
    cachedLegacyBaseline = {
        path: legacyPath,
        dev: stat.dev,
        ino: stat.ino,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        events: legacy.events,
    };
    return legacy.events;
}

export function mergeLegacyMetadataIntoEvent(
    target: LedgerEvent,
    old: LedgerEvent,
    options?: { preserveTargetEnvironment?: boolean }
): void {
    mergeOlderObservationInPlace(target, old, {
        preserveTargetEnvironment: options?.preserveTargetEnvironment ?? false,
    });
}

export interface LegacyCandidateRow {
    event_key: string;
    payload: string;
    observed_at: number;
    parsed: LedgerEvent;
}

export function findMatchingLegacyRows(
    stmt: ReturnType<DatabaseSync['prepare']>,
    incoming: LedgerEvent,
    selectByKey?: ReturnType<DatabaseSync['prepare']>,
): { matched: LegacyCandidateRow[]; hasConflict: boolean } {
    const legacyKey = incoming.legacy_event_key;
    const excludeKey = incoming.event_key!;
    if (!legacyKey) return { matched: [], hasConflict: false };
    const rows = stmt.all(legacyKey, excludeKey) as Array<{ event_key: string; payload: string; observed_at: number }>;
    const matched: LegacyCandidateRow[] = [];
    const seenKeys = new Set<string>();
    let hasConflict = false;
    const considerRow = (row: { event_key: string; payload: string; observed_at: number }, requireLegacyFieldMatch: boolean) => {
        const rowKey = String(row.event_key);
        if (!rowKey || rowKey === excludeKey || seenKeys.has(rowKey)) return;
        seenKeys.add(rowKey);
        try {
            const parsed = JSON.parse(String(row.payload)) as LedgerEvent;
            if (requireLegacyFieldMatch && parsed.legacy_event_key !== legacyKey) return;
            // D01: Require conservative equivalence (db_file, timestamp, account, env, trajectory, execution)
            if (isCompatibleLegacyEventMatch(incoming, parsed)) {
                matched.push({
                    event_key: rowKey,
                    payload: String(row.payload),
                    observed_at: Number(row.observed_at ?? 0),
                    parsed,
                });
            } else {
                hasConflict = true;
            }
        } catch {
            // ignore unparseable historical row
        }
    };
    for (const row of rows) {
        considerRow(row, true);
    }
    if (selectByKey && legacyKey !== excludeKey) {
        const directRow = selectByKey.get(legacyKey) as { payload?: string; observed_at?: number } | undefined;
        if (directRow?.payload) {
            considerRow({ event_key: legacyKey, payload: String(directRow.payload), observed_at: Number(directRow.observed_at ?? 0) }, false);
        }
    }
    matched.sort((a, b) => a.observed_at - b.observed_at);
    return { matched, hasConflict };
}

const DEDUP_MAINTENANCE_KEY = 'dedup_legacy_aliases_v1';
const REPAIR_CONFLICTING_ALIASES_KEY = 'repair_conflicting_legacy_aliases_v1';

export function prepareAliasWrite(
    db: DatabaseSync,
    options?: { shouldRecordSequence?: (createdSeq: number) => boolean }
) {
    const writeAlias = db.prepare('INSERT OR REPLACE INTO event_aliases VALUES(?,?)');
    const writeSequence = db.prepare('INSERT OR REPLACE INTO event_alias_sequences VALUES(?,?)');
    const shouldRecord = options?.shouldRecordSequence;
    return (legacyKey: string, eventKey: string, createdSeq: number) => {
        const result = writeAlias.run(legacyKey, eventKey);
        if (!shouldRecord || shouldRecord(createdSeq)) {
            writeSequence.run(legacyKey, createdSeq);
        }
        return result;
    };
}

export function repairConflictingLegacyAliases(db: DatabaseSync): void {
    const done = db.prepare('SELECT last_run FROM ledger_maintenance WHERE key=?').get(REPAIR_CONFLICTING_ALIASES_KEY);
    if (done) return;
    const hasAliases = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='event_aliases'").get()?.ok);
    if (!hasAliases) {
        db.prepare('INSERT OR REPLACE INTO ledger_maintenance VALUES(?,?)').run(REPAIR_CONFLICTING_ALIASES_KEY, Date.now());
        return;
    }
    const rows = db.prepare(`
        SELECT a.legacy_key, a.event_key AS target_key,
               e1.payload AS src_payload, e1.timestamp AS src_ts,
               e2.payload AS dst_payload
        FROM event_aliases a
        JOIN events e1 ON e1.event_key = a.legacy_key
        JOIN events e2 ON e2.event_key = a.event_key
        WHERE a.legacy_key <> a.event_key
    `).all() as Array<{
        legacy_key: string;
        target_key: string;
        src_payload: string;
        src_ts: number;
        dst_payload: string;
    }>;

    const toUnbind: Array<{ legacy_key: string; src_ts: number; src_payload: string; ambiguous_legacy_key?: string }> = [];
    for (const row of rows) {
        try {
            const srcParsed = JSON.parse(String(row.src_payload)) as LedgerEvent;
            const dstParsed = JSON.parse(String(row.dst_payload)) as LedgerEvent;
            // D01: Only unbind when both rows are distinct canonical events with explicit incompatible evidence
            if (srcParsed.source_id && dstParsed.source_id && !isCompatibleLegacyEventMatch(srcParsed, dstParsed)) {
                toUnbind.push({
                    legacy_key: String(row.legacy_key),
                    src_ts: Number(row.src_ts ?? srcParsed.timestamp_seconds ?? 0),
                    src_payload: String(row.src_payload),
                    ...(srcParsed.legacy_event_key && srcParsed.legacy_event_key === dstParsed.legacy_event_key
                        ? { ambiguous_legacy_key: srcParsed.legacy_event_key }
                        : {}),
                });
            }
        } catch {
            // ignore unparseable rows
        }
    }

    db.exec('BEGIN IMMEDIATE');
    try {
        if (toUnbind.length > 0) {
            const hasSeqCols = hasEventSeqColumns(db);
            const deleteAlias = db.prepare('DELETE FROM event_aliases WHERE legacy_key=?');
            const insertRevision = db.prepare('INSERT INTO event_revisions(event_key,timestamp,payload) VALUES(?,?,?)');
            const setEventSeq = hasSeqCols
                ? db.prepare('UPDATE events SET created_seq=CASE WHEN created_seq>0 THEN created_seq ELSE ? END, updated_seq=? WHERE event_key=?')
                : null;
            const hasCanonicalEvent = db.prepare('SELECT 1 AS ok FROM events WHERE event_key=?');
            for (const item of toUnbind) {
                deleteAlias.run(item.legacy_key);
                const revInfo = insertRevision.run(item.legacy_key, item.src_ts, item.src_payload);
                const seq = Number(revInfo.lastInsertRowid ?? 0);
                if (setEventSeq && seq > 0) {
                    setEventSeq.run(seq, seq, item.legacy_key);
                }
                if (item.ambiguous_legacy_key && !hasCanonicalEvent.get(item.ambiguous_legacy_key)) {
                    deleteAlias.run(item.ambiguous_legacy_key);
                }
            }
            resetEventIndexBackfillState(db);
        }
        db.prepare('INSERT OR REPLACE INTO ledger_maintenance VALUES(?,?)').run(REPAIR_CONFLICTING_ALIASES_KEY, Date.now());
        db.exec('COMMIT');
    } catch (error) {
        safeRollback(db);
        throw error;
    }
}

export function reconcileDuplicateLegacyAliases(db: DatabaseSync): void {
    const done = db.prepare('SELECT last_run FROM ledger_maintenance WHERE key=?').get(DEDUP_MAINTENANCE_KEY);
    if (done) return;

    const dupRows = db.prepare(`
        SELECT e.event_key, e.timestamp, e.observed_at, e.payload,
               json_extract(e.payload, '$.legacy_event_key') AS leg
        FROM events e
        JOIN (
            SELECT json_extract(e2.payload, '$.legacy_event_key') AS leg
            FROM events e2
            LEFT JOIN event_aliases a2 ON a2.legacy_key = e2.event_key
            WHERE a2.legacy_key IS NULL
              AND COALESCE(json_extract(e2.payload, '$.db_file'), '') NOT IN ('recovered_session.db', 'recovered_enterprise_session.db')
              AND json_extract(e2.payload, '$.legacy_event_key') IS NOT NULL
            GROUP BY leg
            HAVING COUNT(*) > 1
        ) d ON json_extract(e.payload, '$.legacy_event_key') = d.leg
        LEFT JOIN event_aliases a ON a.legacy_key = e.event_key
        WHERE a.legacy_key IS NULL
          AND COALESCE(json_extract(e.payload, '$.db_file'), '') NOT IN ('recovered_session.db', 'recovered_enterprise_session.db')
    `).all() as Array<{ event_key: string; timestamp: number; observed_at: number; payload: string; leg: string }>;

    if (dupRows.length === 0) {
        db.prepare('INSERT OR REPLACE INTO ledger_maintenance VALUES(?,?)').run(DEDUP_MAINTENANCE_KEY, Date.now());
        return;
    }

    const byLegacy = new Map<string, Array<{ event_key: string; timestamp: number; observed_at: number; payload: string; parsed: LedgerEvent }>>();
    for (const row of dupRows) {
        try {
            const parsed = JSON.parse(String(row.payload)) as LedgerEvent;
            const arr = byLegacy.get(row.leg) ?? [];
            arr.push({
                event_key: String(row.event_key),
                timestamp: Number(row.timestamp ?? 0),
                observed_at: Number(row.observed_at ?? 0),
                payload: String(row.payload),
                parsed,
            });
            byLegacy.set(row.leg, arr);
        } catch {
            // ignore
        }
    }

    const hasSeqCols = hasEventSeqColumns(db);
    const revisionUndo = createRevisionUndoHelper(db);
    const alias = prepareAliasWrite(db, {
        shouldRecordSequence: seq => revisionUndo.shouldRecordAliasSequence(seq),
    });
    const redirectAlias = db.prepare('UPDATE event_aliases SET event_key=? WHERE event_key=?');
    const deleteSelfAlias = db.prepare('DELETE FROM event_aliases WHERE legacy_key=?');
    const copyLock = db.prepare('INSERT OR IGNORE INTO rate_locks(event_key,unit_price,usd) SELECT ?,unit_price,usd FROM rate_locks WHERE event_key=?');
    const updateWinner = db.prepare('UPDATE events SET timestamp=?,account_id=?,payload=?,observed_at=? WHERE event_key=?');
    const selectWinnerSeq = hasSeqCols ? db.prepare('SELECT updated_seq FROM events WHERE event_key=?') : null;
    const setEventSeq = hasSeqCols
        ? db.prepare('UPDATE events SET created_seq=CASE WHEN created_seq>0 THEN created_seq ELSE ? END, updated_seq=? WHERE event_key=?')
        : null;
    const insertRevision = db.prepare('INSERT INTO event_revisions(event_key,timestamp,payload) VALUES(?,?,?)');

    const scoreCandidate = (item: { event_key: string; timestamp: number; observed_at: number; parsed: LedgerEvent }): [number, number, number, number] => [
        item.parsed.source_id ? 1 : 0,
        item.observed_at,
        item.timestamp > 0 ? 1 : 0,
        confidenceRank(item.parsed.account_confidence),
    ];
    const compareCandidate = (
        a: { event_key: string; timestamp: number; observed_at: number; parsed: LedgerEvent },
        b: { event_key: string; timestamp: number; observed_at: number; parsed: LedgerEvent }
    ): number => {
        const sa = scoreCandidate(a);
        const sb = scoreCandidate(b);
        for (let i = 0; i < sa.length; i++) {
            if (sb[i]! !== sa[i]!) return sb[i]! - sa[i]!;
        }
        return b.event_key < a.event_key ? -1 : b.event_key > a.event_key ? 1 : 0;
    };

    let reconciledGroups = 0;
    let revisionsInserted = 0;
    let lastWinner: { event_key: string; timestamp: number; payload: string } | null = null;

    db.exec('BEGIN IMMEDIATE');
    try {
        for (const [leg, items] of byLegacy.entries()) {
            const buckets = new Map<string, typeof items>();
            for (const item of items) {
                const dbName = typeof item.parsed.db_file === 'string' ? item.parsed.db_file : '';
                const list = buckets.get(dbName) ?? [];
                list.push(item);
                buckets.set(dbName, list);
            }
            const emptyBucket = buckets.get('');
            if (emptyBucket && buckets.size === 2) {
                for (const [dbName, list] of buckets.entries()) {
                    if (dbName !== '') {
                        list.push(...emptyBucket);
                        buckets.delete('');
                        break;
                    }
                }
            }
            const allClusters: Array<typeof items> = [];
            for (const bucket of buckets.values()) {
                // D01: Partition each db_file bucket into pairwise-compatible clusters so distinct events never merge
                const clusters: Array<typeof items> = [];
                for (const item of bucket) {
                    let placed = false;
                    for (const cluster of clusters) {
                        if (cluster.every(existing => isCompatibleLegacyEventMatch(existing.parsed, item.parsed))) {
                            cluster.push(item);
                            placed = true;
                            break;
                        }
                    }
                    if (!placed) clusters.push([item]);
                }
                allClusters.push(...clusters);
            }
            const hasMultipleDistinctClusters = allClusters.length > 1;
            for (const cluster of allClusters) {
                if (cluster.length <= 1) continue;
                cluster.sort(compareCandidate);
                const winner = cluster[0]!;
                const merged: LedgerEvent = { ...winner.parsed };
                let maxObserved = winner.observed_at;
                for (let i = cluster.length - 1; i >= 1; i--) {
                    const loser = cluster[i]!;
                    mergeLegacyMetadataIntoEvent(merged, loser.parsed, { preserveTargetEnvironment: true });
                    if (loser.observed_at > maxObserved) maxObserved = loser.observed_at;
                }
                if (maxObserved > (merged.source_observed_at ?? 0)) {
                    merged.source_observed_at = maxObserved;
                }
                const nextPayload = JSON.stringify(merged);
                const nextTs = merged.timestamp_seconds || winner.timestamp;
                if (nextPayload !== winner.payload || nextTs !== winner.timestamp || maxObserved !== winner.observed_at) {
                    if (selectWinnerSeq) {
                        const prevSeq = Number((selectWinnerSeq.get(winner.event_key) as { updated_seq?: unknown } | undefined)?.updated_seq ?? 0);
                        revisionUndo.preserveBeforeOverwrite(winner.event_key, winner.timestamp, winner.payload, prevSeq);
                    }
                    updateWinner.run(nextTs, merged.account_id ?? null, nextPayload, maxObserved, winner.event_key);
                }
                const revInfo = insertRevision.run(winner.event_key, nextTs, nextPayload);
                const aliasSeq = Number(revInfo.lastInsertRowid ?? 0);
                if (setEventSeq && aliasSeq > 0) {
                    setEventSeq.run(aliasSeq, aliasSeq, winner.event_key);
                }
                revisionsInserted++;
                lastWinner = { event_key: winner.event_key, timestamp: nextTs, payload: nextPayload };
                for (let i = 1; i < cluster.length; i++) {
                    const loser = cluster[i]!;
                    copyLock.run(winner.event_key, loser.event_key);
                    alias(loser.event_key, winner.event_key, aliasSeq);
                    redirectAlias.run(winner.event_key, loser.event_key);
                }
                if (!hasMultipleDistinctClusters && leg && leg !== winner.event_key) {
                    alias(leg, winner.event_key, aliasSeq);
                }
                deleteSelfAlias.run(winner.event_key);
                reconciledGroups++;
            }
        }
        if (reconciledGroups > 0 && revisionsInserted === 0 && lastWinner) {
            insertRevision.run(lastWinner.event_key, lastWinner.timestamp, lastWinner.payload);
        }
        if (reconciledGroups > 0) {
            resetEventIndexBackfillState(db);
        }
        db.prepare('INSERT OR REPLACE INTO ledger_maintenance VALUES(?,?)').run(DEDUP_MAINTENANCE_KEY, Date.now());
        db.exec('COMMIT');
    } catch (error) {
        safeRollback(db);
        throw error;
    }
}
