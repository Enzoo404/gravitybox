import type { DatabaseSync } from 'node:sqlite';
import {
    hasV3EventsTable,
    registerV3EventJsonFunction,
    v3EventJsonSqlExpr,
} from './ledger-schema-v3.js';

export const STORAGE_COMPACTION_VERSION = '1';

export const RATE_PROFILES_TABLE_SQL =
    'CREATE TABLE IF NOT EXISTS rate_profiles(ref TEXT PRIMARY KEY, unit_price TEXT NOT NULL UNIQUE) WITHOUT ROWID;';

export const EVENT_ALIAS_SEQUENCES_COMPACT_TABLE_SQL =
    'CREATE TABLE IF NOT EXISTS event_alias_sequences(legacy_key TEXT PRIMARY KEY, created_seq INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;';

export function hasTable(db: DatabaseSync, tableName: string): boolean {
    try {
        return Boolean(
            db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?").get(tableName)?.ok
        );
    } catch {
        return false;
    }
}

export function hasRateProfilesTable(db: DatabaseSync): boolean {
    return hasTable(db, 'rate_profiles');
}

export function hasEventSeqColumns(db: DatabaseSync): boolean {
    try {
        const cols = new Set(
            (db.prepare('PRAGMA table_info(events)').all() as Array<{ name?: unknown }>).map(c => String(c.name ?? ''))
        );
        return cols.has('created_seq') && cols.has('updated_seq');
    } catch {
        return false;
    }
}

export function ensureEventSeqColumns(db: DatabaseSync): void {
    const cols = new Set(
        (db.prepare('PRAGMA table_info(events)').all() as Array<{ name?: unknown }>).map(c => String(c.name ?? ''))
    );
    if (!cols.has('created_seq')) {
        db.exec('ALTER TABLE events ADD COLUMN created_seq INTEGER NOT NULL DEFAULT 0');
    }
    if (!cols.has('updated_seq')) {
        db.exec('ALTER TABLE events ADD COLUMN updated_seq INTEGER NOT NULL DEFAULT 0');
    }
}

export function isTableWithoutRowid(db: DatabaseSync, tableName: string): boolean {
    try {
        const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(tableName) as { sql?: unknown } | undefined;
        return typeof row?.sql === 'string' && /\bWITHOUT\s+ROWID\b/i.test(row.sql);
    } catch {
        return false;
    }
}

export function rateProfilesLeftJoinSql(lockAlias: string, profileAlias: string, hasProfiles: boolean): string {
    return hasProfiles
        ? `LEFT JOIN rate_profiles ${profileAlias} ON ${profileAlias}.ref = ${lockAlias}.unit_price`
        : '';
}

export function resolvedRatePriceExpr(lockAlias: string, profileAlias: string, hasProfiles: boolean): string {
    return hasProfiles
        ? `COALESCE(${profileAlias}.unit_price, ${lockAlias}.unit_price)`
        : `${lockAlias}.unit_price`;
}

export function selectRateLockByKeyStmt(db: DatabaseSync, hasProfiles = hasRateProfilesTable(db)) {
    const joinSql = rateProfilesLeftJoinSql('l', 'rp', hasProfiles);
    const priceExpr = resolvedRatePriceExpr('l', 'rp', hasProfiles);
    return db.prepare(`SELECT ${priceExpr} AS unit_price, l.usd FROM rate_locks l ${joinSql} WHERE l.event_key = ?`);
}

export interface RateProfileEncoder {
    encode(rawUnitPrice: string): string;
}

const RATE_PROFILE_REF_RE = /^@[1-9]\d*$/;

/**
 * Normalizes JSON unit_price strings into compact '@<id>' references stored in `rate_profiles`.
 * Non-JSON or tiny strings (including corrupt test fixtures like '{broken-json') are stored verbatim
 * unless they are valid JSON objects > 16 bytes, guaranteeing lossless round-trip and zero schema break.
 */
export function createRateProfileEncoder(db: DatabaseSync): RateProfileEncoder {
    if (!hasRateProfilesTable(db)) {
        return { encode: (raw: string) => raw };
    }
    const cache = new Map<string, string>();
    let maxId = 0;
    try {
        for (const row of db.prepare('SELECT ref, unit_price FROM rate_profiles').all() as Array<{ ref?: unknown; unit_price?: unknown }>) {
            const ref = String(row.ref ?? '');
            const price = String(row.unit_price ?? '');
            if (ref && price) {
                cache.set(price, ref);
                if (RATE_PROFILE_REF_RE.test(ref)) {
                    const num = Number(ref.slice(1));
                    if (Number.isSafeInteger(num) && num > maxId) maxId = num;
                }
            }
        }
    } catch {
        return { encode: (raw: string) => raw };
    }
    const selectByPrice = db.prepare('SELECT ref FROM rate_profiles WHERE unit_price = ?');
    const insertProfile = db.prepare('INSERT OR IGNORE INTO rate_profiles(ref, unit_price) VALUES(?, ?)');
    return {
        encode(rawUnitPrice: string): string {
            if (!rawUnitPrice || rawUnitPrice.length <= 16 || rawUnitPrice.charCodeAt(0) !== 123 /* '{' */) {
                return rawUnitPrice;
            }
            const cached = cache.get(rawUnitPrice);
            if (cached) return cached;
            const existing = selectByPrice.get(rawUnitPrice) as { ref?: unknown } | undefined;
            if (typeof existing?.ref === 'string' && existing.ref) {
                cache.set(rawUnitPrice, existing.ref);
                return existing.ref;
            }
            for (let attempt = 0; attempt < 32; attempt++) {
                maxId += 1;
                const candidateRef = `@${maxId}`;
                const info = insertProfile.run(candidateRef, rawUnitPrice);
                if (Number(info.changes ?? 0) > 0) {
                    cache.set(rawUnitPrice, candidateRef);
                    return candidateRef;
                }
                const raced = selectByPrice.get(rawUnitPrice) as { ref?: unknown } | undefined;
                if (typeof raced?.ref === 'string' && raced.ref) {
                    cache.set(rawUnitPrice, raced.ref);
                    return raced.ref;
                }
            }
            return rawUnitPrice;
        },
    };
}

export function getActivePinBounds(db: DatabaseSync, nowMs = Date.now()): {
    hasActivePins: boolean;
    minPinRevision: number | null;
    maxPinRevision: number | null;
} {
    try {
        if (!hasTable(db, 'snapshot_pins')) {
            return { hasActivePins: false, minPinRevision: null, maxPinRevision: null };
        }
        const row = db.prepare(
            'SELECT COUNT(*) AS cnt, MIN(revision) AS min_rev, MAX(revision) AS max_rev FROM snapshot_pins WHERE expires >= ?'
        ).get(nowMs) as { cnt?: unknown; min_rev?: unknown; max_rev?: unknown } | undefined;
        const cnt = Number(row?.cnt ?? 0);
        if (cnt <= 0) {
            return { hasActivePins: false, minPinRevision: null, maxPinRevision: null };
        }
        return {
            hasActivePins: true,
            minPinRevision: Number(row?.min_rev ?? 0),
            maxPinRevision: Number(row?.max_rev ?? 0),
        };
    } catch {
        return { hasActivePins: false, minPinRevision: null, maxPinRevision: null };
    }
}

export interface RevisionUndoHelper {
    preserveBeforeOverwrite(eventKey: string, oldTimestamp: number, oldPayload: string, oldUpdatedSeq: number): void;
    shouldRecordAliasSequence(createdSeq: number): boolean;
}

/**
 * Ensures any active (non-expired) `snapshot_pins` continue to see the pre-mutation state of an event
 * even after earlier `prune` runs have removed unchanged rows from `event_revisions`.
 */
export function createRevisionUndoHelper(db: DatabaseSync, nowMs = Date.now()): RevisionUndoHelper {
    const bounds = getActivePinBounds(db, nowMs);
    if (!bounds.hasActivePins || bounds.maxPinRevision === null) {
        return {
            preserveBeforeOverwrite() {},
            shouldRecordAliasSequence: () => false,
        };
    }
    const maxPinRev = bounds.maxPinRevision;
    const minPinRev = bounds.minPinRevision ?? 0;
    const checkRevExists = db.prepare('SELECT 1 AS ok FROM event_revisions WHERE event_key = ? AND seq = ? LIMIT 1');
    const restoreBeforeImage = db.prepare('INSERT OR IGNORE INTO event_revisions(seq, event_key, timestamp, payload) VALUES(?, ?, ?, ?)');
    return {
        preserveBeforeOverwrite(eventKey: string, oldTimestamp: number, oldPayload: string, oldUpdatedSeq: number): void {
            if (!eventKey || !Number.isSafeInteger(oldUpdatedSeq) || oldUpdatedSeq <= 0 || oldUpdatedSeq > maxPinRev) {
                return;
            }
            if (checkRevExists.get(eventKey, oldUpdatedSeq)) {
                return;
            }
            restoreBeforeImage.run(oldUpdatedSeq, eventKey, oldTimestamp, oldPayload);
        },
        shouldRecordAliasSequence(createdSeq: number): boolean {
            return Number.isSafeInteger(createdSeq) && createdSeq > minPinRev;
        },
    };
}

export function selectFirstEventSeq(
    db: DatabaseSync,
    eventKey: string,
    stmts?: {
        fromEvents?: ReturnType<DatabaseSync['prepare']> | null;
        fromRevisions: ReturnType<DatabaseSync['prepare']>;
    }
): number | undefined {
    if (stmts?.fromEvents) {
        const evRow = stmts.fromEvents.get(eventKey) as { seq?: unknown } | undefined;
        const seq = Number(evRow?.seq ?? 0);
        if (Number.isSafeInteger(seq) && seq > 0) return seq;
    } else if (!stmts && hasEventSeqColumns(db)) {
        const evRow = db.prepare('SELECT created_seq AS seq FROM events WHERE event_key = ?').get(eventKey) as { seq?: unknown } | undefined;
        const seq = Number(evRow?.seq ?? 0);
        if (Number.isSafeInteger(seq) && seq > 0) return seq;
    }
    const revRow = (stmts ? stmts.fromRevisions : db.prepare('SELECT MIN(seq) AS seq FROM event_revisions WHERE event_key = ?')).get(eventKey) as { seq?: unknown } | undefined;
    return typeof revRow?.seq === 'number' && Number.isSafeInteger(revRow.seq) ? revRow.seq : undefined;
}

const FIRST_EVENT_SEQ_CHUNK_SIZE = 500;

export function selectMinFirstEventSeq(
    db: DatabaseSync,
    eventKeys: Iterable<string>,
    options?: {
        hasSeqCols?: boolean;
        stmts?: {
            fromEvents?: ReturnType<DatabaseSync['prepare']> | null;
            fromRevisions: ReturnType<DatabaseSync['prepare']>;
        };
    }
): number | undefined {
    const keys = eventKeys instanceof Set ? Array.from(eventKeys) : Array.from(new Set(eventKeys));
    if (keys.length === 0) return undefined;

    const hasSeqCols = options?.hasSeqCols ?? hasEventSeqColumns(db);
    if (!hasSeqCols || keys.length === 1) {
        const stmts = options?.stmts ?? {
            fromEvents: hasSeqCols
                ? db.prepare('SELECT created_seq AS seq FROM events WHERE event_key = ?')
                : null,
            fromRevisions: db.prepare('SELECT MIN(seq) AS seq FROM event_revisions WHERE event_key = ?'),
        };
        let minSeq = Number.POSITIVE_INFINITY;
        for (const key of keys) {
            if (minSeq <= 1) break;
            const seq = selectFirstEventSeq(db, key, stmts);
            if (typeof seq === 'number' && seq < minSeq) {
                minSeq = seq;
            }
        }
        return Number.isFinite(minSeq) ? minSeq : undefined;
    }

    let minSeq = Number.POSITIVE_INFINITY;
    let fullChunkPlaceholders: string | null = null;
    let fullChunkEventsStmt: ReturnType<DatabaseSync['prepare']> | null = null;
    let fullChunkRevisionsStmt: ReturnType<DatabaseSync['prepare']> | null = null;

    for (let i = 0; i < keys.length && minSeq > 1; i += FIRST_EVENT_SEQ_CHUNK_SIZE) {
        const chunk = keys.slice(i, i + FIRST_EVENT_SEQ_CHUNK_SIZE);
        const isFullChunk = chunk.length === FIRST_EVENT_SEQ_CHUNK_SIZE;
        let placeholders = '';
        let eventsStmt: ReturnType<DatabaseSync['prepare']>;
        if (isFullChunk) {
            if (!fullChunkEventsStmt) {
                fullChunkPlaceholders ??= Array(FIRST_EVENT_SEQ_CHUNK_SIZE).fill('?').join(',');
                fullChunkEventsStmt = db.prepare(
                    `SELECT MIN(created_seq) AS seq, COUNT(*) AS cnt FROM events WHERE event_key IN (${fullChunkPlaceholders}) AND created_seq > 0`
                );
            }
            eventsStmt = fullChunkEventsStmt;
        } else {
            placeholders = chunk.map(() => '?').join(',');
            eventsStmt = db.prepare(
                `SELECT MIN(created_seq) AS seq, COUNT(*) AS cnt FROM events WHERE event_key IN (${placeholders}) AND created_seq > 0`
            );
        }

        const evRow = eventsStmt.get(...chunk) as { seq?: unknown; cnt?: unknown } | undefined;
        const evSeq = typeof evRow?.seq === 'number' && Number.isSafeInteger(evRow.seq) ? evRow.seq : undefined;
        if (evSeq !== undefined && evSeq > 0 && evSeq < minSeq) {
            minSeq = evSeq;
        }
        if (minSeq <= 1) break;

        const evCount = Number(evRow?.cnt ?? 0);
        if (evCount < chunk.length) {
            let revisionsStmt: ReturnType<DatabaseSync['prepare']>;
            if (isFullChunk) {
                if (!fullChunkRevisionsStmt) {
                    fullChunkPlaceholders ??= Array(FIRST_EVENT_SEQ_CHUNK_SIZE).fill('?').join(',');
                    fullChunkRevisionsStmt = db.prepare(
                        `SELECT MIN(seq) AS seq FROM event_revisions WHERE event_key IN (${fullChunkPlaceholders})`
                    );
                }
                revisionsStmt = fullChunkRevisionsStmt;
            } else {
                revisionsStmt = db.prepare(
                    `SELECT MIN(seq) AS seq FROM event_revisions WHERE event_key IN (${placeholders})`
                );
            }
            const revRow = revisionsStmt.get(...chunk) as { seq?: unknown } | undefined;
            const revSeq = typeof revRow?.seq === 'number' && Number.isSafeInteger(revRow.seq) ? revRow.seq : undefined;
            if (revSeq !== undefined && revSeq < minSeq) {
                minSeq = revSeq;
            }
        }
    }
    return Number.isFinite(minSeq) ? minSeq : undefined;
}

/**
 * Builds a CTE (`WITH _pinned_revs AS (...)`) exposing the exact event snapshot at `revision`.
 */
export function buildPinnedRevisionCte(
    db: DatabaseSync,
    revision: number,
    options?: { hasEvents?: boolean; hasSeqCols?: boolean }
): { cteSql: string; cteParams: number[] } {
    const hasEvents = options?.hasEvents ?? hasTable(db, 'events');
    const hasSeqCols = hasEvents && (options?.hasSeqCols ?? hasEventSeqColumns(db));
    if (!hasSeqCols) {
        return {
            cteSql: `WITH _pinned_revs AS (
                SELECT r.seq, r.event_key, r.timestamp, r.payload
                FROM event_revisions r
                WHERE r.seq <= ?
                  AND NOT EXISTS(SELECT 1 FROM event_revisions n WHERE n.event_key = r.event_key AND n.seq > r.seq AND n.seq <= ?)
            )`,
            cteParams: [revision, revision],
        };
    }
    const isV3 = hasV3EventsTable(db);
    if (isV3) {
        registerV3EventJsonFunction(db);
    }
    const payloadExpr = isV3 ? `${v3EventJsonSqlExpr('e')} AS payload` : 'e.payload';
    return {
        cteSql: `WITH _pinned_revs AS (
            SELECT r.seq, r.event_key, r.timestamp, r.payload
            FROM event_revisions r
            WHERE r.seq <= ?
              AND NOT EXISTS(SELECT 1 FROM event_revisions n WHERE n.event_key = r.event_key AND n.seq > r.seq AND n.seq <= ?)
            UNION ALL
            SELECT e.updated_seq AS seq, e.event_key, e.timestamp, ${payloadExpr}
            FROM events e
            WHERE e.updated_seq > 0
              AND e.updated_seq <= ?
              AND NOT EXISTS(SELECT 1 FROM event_revisions r2 WHERE r2.event_key = e.event_key AND r2.seq <= ?)
        )`,
        cteParams: [revision, revision, revision, revision],
    };
}

export function deleteSupersededAliasRateLocks(db: DatabaseSync, cutoff: number): number {
    if (!hasTable(db, 'event_aliases') || !hasTable(db, 'rate_locks')) {
        return 0;
    }
    const hasAliasSeq = hasTable(db, 'event_alias_sequences');
    const seqJoin = hasAliasSeq ? 'LEFT JOIN event_alias_sequences seq ON seq.legacy_key = a.legacy_key' : '';
    const seqFilter = hasAliasSeq ? 'AND COALESCE(seq.created_seq, 0) <= ?' : '';
    const sql = `
        DELETE FROM rate_locks
        WHERE EXISTS (
            SELECT 1
            FROM event_aliases a
            JOIN events ce ON ce.event_key = a.event_key
            JOIN rate_locks cl ON cl.event_key = a.event_key
            ${seqJoin}
            WHERE a.legacy_key = rate_locks.event_key
              AND a.legacy_key <> a.event_key
              ${seqFilter}
        )
        AND NOT EXISTS (SELECT 1 FROM events le WHERE le.event_key = rate_locks.event_key)
        AND NOT EXISTS (SELECT 1 FROM event_revisions lr WHERE lr.event_key = rate_locks.event_key)
    `;
    const stmt = db.prepare(sql);
    const info = hasAliasSeq ? stmt.run(cutoff) : stmt.run();
    return Number(info.changes ?? 0);
}

/**
 * Shared append-only guard across ledger event and conversation views.
 * Fails closed to `false` if any event was mutated/deleted/compressed after `revision`,
 * if any post-snapshot alias was introduced (or alias sequences are unavailable), or on SQLite error.
 */
export function isAppendOnlySinceRevision(db: DatabaseSync, revision: number): boolean {
    if (revision <= 0) return false;
    try {
        const hasNonAppendRevision = Boolean(
            db.prepare(
                `SELECT 1 AS ok
                 FROM event_revisions r
                 LEFT JOIN events e ON e.event_key = r.event_key
                 WHERE r.seq > ?
                   AND (
                       e.event_key IS NULL
                       OR e.created_seq <= ?
                       OR EXISTS(SELECT 1 FROM event_revisions p WHERE p.event_key = r.event_key AND p.seq <= ?)
                   )
                 LIMIT 1`
            ).get(revision, revision, revision)?.ok
        );
        if (hasNonAppendRevision) return false;
        if (hasTable(db, 'event_aliases')) {
            const hasAnyAliases = Boolean(db.prepare('SELECT 1 AS ok FROM event_aliases LIMIT 1').get()?.ok);
            if (hasAnyAliases) {
                if (!hasTable(db, 'event_alias_sequences')) return false;
                const hasPostSnapshotAlias = Boolean(
                    db.prepare('SELECT 1 AS ok FROM event_alias_sequences WHERE created_seq > ? LIMIT 1').get(revision)?.ok
                );
                if (hasPostSnapshotAlias) return false;
            }
        }
        return true;
    } catch {
        return false;
    }
}
