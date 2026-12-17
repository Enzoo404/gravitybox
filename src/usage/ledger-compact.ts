import type { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync } from 'node:fs';
import { safeRollback } from './aggregate-env-pricing.js';
import {
    LedgerCompactionError,
    type LedgerCommitWatermark,
    type LedgerCompactionPhase,
    type LedgerRecoveryStatus,
    type LedgerVerificationSnapshot,
    captureLedgerCommitWatermark,
    coordinateCompactionRecovery,
    createVerifiedConsistentBackup,
    removeFileQuietly,
    verifyDatabaseIntegrity,
} from './ledger-compact-backup.js';
import {
    RATE_PROFILES_TABLE_SQL,
    STORAGE_COMPACTION_VERSION,
    createRateProfileEncoder,
    deleteSupersededAliasRateLocks,
    ensureEventSeqColumns,
    getActivePinBounds,
    hasEventSeqColumns,
    hasRateProfilesTable,
    hasTable,
    isTableWithoutRowid,
    rateProfilesLeftJoinSql,
    resolvedRatePriceExpr,
} from './ledger-storage.js';

export {
    LedgerCompactionError,
    captureLedgerCommitWatermark,
    verifyDatabaseIntegrity,
    type LedgerCommitWatermark,
    type LedgerCompactionPhase,
    type LedgerRecoveryStatus,
    type LedgerVerificationSnapshot,
};

export function captureLedgerVerificationSnapshot(db: DatabaseSync): LedgerVerificationSnapshot {
    const hasAliases = hasTable(db, 'event_aliases');
    const hasRateLocks = hasTable(db, 'rate_locks');
    const hasRevisions = hasTable(db, 'event_revisions');
    const hasProfiles = hasRateProfilesTable(db);
    const aliasJoin = hasAliases ? 'LEFT JOIN event_aliases a ON a.legacy_key = e.event_key' : '';
    const aliasWhere = hasAliases ? 'WHERE a.legacy_key IS NULL' : '';

    const totalEventsRows = Number(db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n ?? 0);
    const evRow = db.prepare(`
        SELECT COUNT(*) AS cnt,
               COALESCE(SUM(CAST(json_extract(e.payload, '$.input_tokens') AS INTEGER)), 0) AS in_tok,
               COALESCE(SUM(CAST(json_extract(e.payload, '$.output_tokens') AS INTEGER)), 0) AS out_tok,
               COALESCE(SUM(CAST(json_extract(e.payload, '$.cached_tokens') AS INTEGER)), 0) AS ca_tok,
               COALESCE(SUM(COALESCE(CAST(json_extract(e.payload, '$.cache_write_tokens') AS INTEGER), 0)), 0) AS cw_tok,
               COALESCE(SUM(CAST(json_extract(e.payload, '$.total_tokens') AS INTEGER)), 0) AS tot_tok
        FROM events e
        ${aliasJoin}
        ${aliasWhere}
    `).get() as Record<string, unknown>;

    let activeLockedCount = 0;
    let activeLockedUsd = 0;
    let unmatchedReceiptCount = 0;
    let unmatchedReceiptUsd = 0;
    if (hasRateLocks) {
        const joinProfiles = rateProfilesLeftJoinSql('l', 'rp', hasProfiles);
        const priceExpr = resolvedRatePriceExpr('l', 'rp', hasProfiles);
        const lockRow = db.prepare(`
            SELECT COUNT(*) AS cnt, COALESCE(SUM(l.usd), 0) AS usd
            FROM events e
            ${aliasJoin}
            JOIN rate_locks l ON l.event_key = e.event_key
            ${joinProfiles}
            ${aliasWhere ? `${aliasWhere} AND` : 'WHERE'} ${priceExpr} IS NOT NULL
        `).get() as { cnt?: unknown; usd?: unknown };
        activeLockedCount = Number(lockRow?.cnt ?? 0);
        activeLockedUsd = Number(lockRow?.usd ?? 0);

        const unmatchedRow = db.prepare(
            hasAliases
                ? 'SELECT COUNT(*) AS cnt, COALESCE(SUM(l.usd), 0) AS usd FROM rate_locks l LEFT JOIN events e ON e.event_key = l.event_key LEFT JOIN event_aliases a ON a.legacy_key = l.event_key WHERE e.event_key IS NULL AND a.legacy_key IS NULL'
                : 'SELECT COUNT(*) AS cnt, COALESCE(SUM(l.usd), 0) AS usd FROM rate_locks l LEFT JOIN events e ON e.event_key = l.event_key WHERE e.event_key IS NULL'
        ).get() as { cnt?: unknown; usd?: unknown };
        unmatchedReceiptCount = Number(unmatchedRow?.cnt ?? 0);
        unmatchedReceiptUsd = Number(unmatchedRow?.usd ?? 0);
    }

    const maxSeq = hasRevisions
        ? Number(db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM event_revisions').get()?.n ?? 0)
        : 0;

    return {
        activeEventCount: Number(evRow?.cnt ?? 0),
        totalEventsRows,
        totalInputTokens: Number(evRow?.in_tok ?? 0),
        totalOutputTokens: Number(evRow?.out_tok ?? 0),
        totalCachedTokens: Number(evRow?.ca_tok ?? 0),
        totalCacheWriteTokens: Number(evRow?.cw_tok ?? 0),
        totalTokens: Number(evRow?.tot_tok ?? 0),
        activeLockedCount,
        activeLockedUsd,
        unmatchedReceiptCount,
        unmatchedReceiptUsd,
        maxSeq,
    };
}

export function diffVerificationSnapshots(
    before: LedgerVerificationSnapshot,
    after: LedgerVerificationSnapshot
): string[] {
    const diffs: string[] = [];
    const checkExact = (field: keyof LedgerVerificationSnapshot) => {
        if (before[field] !== after[field]) {
            diffs.push(`${field}: before=${before[field]} after=${after[field]}`);
        }
    };
    const checkFloat = (field: 'activeLockedUsd' | 'unmatchedReceiptUsd') => {
        if (Math.abs(before[field] - after[field]) > 1e-6) {
            diffs.push(`${field}: before=${before[field]} after=${after[field]}`);
        }
    };
    checkExact('activeEventCount');
    checkExact('totalInputTokens');
    checkExact('totalOutputTokens');
    checkExact('totalCachedTokens');
    checkExact('totalCacheWriteTokens');
    checkExact('totalTokens');
    checkExact('activeLockedCount');
    checkFloat('activeLockedUsd');
    checkExact('unmatchedReceiptCount');
    checkFloat('unmatchedReceiptUsd');
    checkExact('maxSeq');
    return diffs;
}

export interface CompactLedgerResult {
    compacted: boolean;
    alreadyCompacted: boolean;
    backupPath: string | null;
    keptBackup: boolean;
    before: LedgerVerificationSnapshot;
    after: LedgerVerificationSnapshot;
    stats: {
        deadAliasLocksRemoved: number;
        redundantLegacyAliasesRemoved: number;
        prunedRevisionsRemoved: number;
        prunedAliasSequencesRemoved: number;
        rateProfilesCount: number;
        pageCountBefore: number;
        pageCountAfter: number;
        pageSize: number;
    };
}

export interface CompactLedgerOptions {
    force?: boolean;
    keepBackup?: boolean;
    backupPath?: string;
    hooks?: {
        afterBackup?: () => void;
        afterTxCommitBeforeVacuum?: () => void;
        afterVacuumBeforeVerify?: () => void;
        beforeRecoverySwitch?: () => void;
    };
}

export function isLedgerStorageCompacted(db: DatabaseSync): boolean {
    try {
        const metaRow = db.prepare("SELECT value FROM ledger_meta WHERE key='storage_compaction_v'").get() as { value?: unknown } | undefined;
        if (metaRow?.value !== STORAGE_COMPACTION_VERSION) return false;
        return (
            hasRateProfilesTable(db) &&
            hasEventSeqColumns(db) &&
            isTableWithoutRowid(db, 'rate_locks') &&
            isTableWithoutRowid(db, 'event_aliases') &&
            isTableWithoutRowid(db, 'event_alias_sequences')
        );
    } catch {
        return false;
    }
}

/**
 * In-place transactional compaction of a ledger database (user_version remains 2).
 * Callers wanting file-level rollback protection should invoke `compactLedgerFileWithRollback`.
 */
export function compactLedgerInTransaction(
    db: DatabaseSync,
    options?: {
        force?: boolean;
        vacuum?: boolean;
        hooks?: {
            afterTxCommitBeforeVacuum?: () => void;
            afterVacuumBeforeVerify?: () => void;
        };
        onTxCommitted?: () => void;
    }
): Omit<CompactLedgerResult, 'backupPath' | 'keptBackup'> {
    const before = captureLedgerVerificationSnapshot(db);
    const pageSize = Number(db.prepare('PRAGMA page_size').get()?.page_size ?? 4096);
    const pageCountBefore = Number(db.prepare('PRAGMA page_count').get()?.page_count ?? 0);

    if (!options?.force && isLedgerStorageCompacted(db)) {
        const rateProfilesCount = hasRateProfilesTable(db)
            ? Number(db.prepare('SELECT COUNT(*) AS n FROM rate_profiles').get()?.n ?? 0)
            : 0;
        return {
            compacted: false,
            alreadyCompacted: true,
            before,
            after: before,
            stats: {
                deadAliasLocksRemoved: 0,
                redundantLegacyAliasesRemoved: 0,
                prunedRevisionsRemoved: 0,
                prunedAliasSequencesRemoved: 0,
                rateProfilesCount,
                pageCountBefore,
                pageCountAfter: pageCountBefore,
                pageSize,
            },
        };
    }

    let deadAliasLocksRemoved = 0;
    let redundantLegacyAliasesRemoved = 0;
    let prunedRevisionsRemoved = 0;
    let prunedAliasSequencesRemoved = 0;
    let rateProfilesCount = 0;

    db.exec('BEGIN IMMEDIATE');
    try {
        db.prepare('DELETE FROM snapshot_pins WHERE expires < ?').run(Date.now());
        const maxSeq = Number(db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM event_revisions').get()?.n ?? 0);
        const pinBounds = getActivePinBounds(db);
        const cutoff = pinBounds.hasActivePins && pinBounds.minPinRevision !== null
            ? pinBounds.minPinRevision
            : maxSeq;

        ensureEventSeqColumns(db);
        if (maxSeq > 0) {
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

        if (hasTable(db, 'event_aliases') && hasTable(db, 'rate_locks')) {
            const hasProfilesBefore = hasRateProfilesTable(db);
            const joinProfiles = rateProfilesLeftJoinSql('l', 'rp', hasProfilesBefore);
            const priceExpr = resolvedRatePriceExpr('l', 'rp', hasProfilesBefore);
            db.exec(`
                INSERT OR IGNORE INTO rate_locks(event_key, unit_price, usd)
                SELECT a.event_key, ${priceExpr}, l.usd
                FROM event_aliases a
                JOIN events ce ON ce.event_key = a.event_key
                JOIN rate_locks l ON l.event_key = a.legacy_key
                ${joinProfiles}
                WHERE a.legacy_key <> a.event_key
            `);
        }

        if (hasTable(db, 'event_aliases') && hasTable(db, 'event_alias_sequences')) {
            prunedRevisionsRemoved += Number(db.prepare(`
                DELETE FROM event_revisions
                WHERE seq < ?
                  AND seq <> ?
                  AND EXISTS (
                      SELECT 1 FROM event_aliases a
                      JOIN events ce ON ce.event_key = a.event_key
                      LEFT JOIN event_alias_sequences seq ON seq.legacy_key = a.legacy_key
                      WHERE a.legacy_key = event_revisions.event_key
                        AND a.legacy_key <> a.event_key
                        AND COALESCE(seq.created_seq, 0) <= ?
                  )
            `).run(cutoff, maxSeq, cutoff).changes ?? 0);

            db.prepare(`
                DELETE FROM events
                WHERE EXISTS (
                    SELECT 1 FROM event_aliases a
                    JOIN events ce ON ce.event_key = a.event_key
                    LEFT JOIN event_alias_sequences seq ON seq.legacy_key = a.legacy_key
                    WHERE a.legacy_key = events.event_key
                      AND a.legacy_key <> a.event_key
                      AND COALESCE(seq.created_seq, 0) <= ?
                )
                AND (events.updated_seq = 0 OR events.updated_seq < ?)
                AND NOT EXISTS (
                    SELECT 1 FROM event_revisions r
                    WHERE r.event_key = events.event_key
                      AND r.seq >= ?
                )
            `).run(cutoff, cutoff, cutoff);
        }

        if (maxSeq > 0) {
            if (!pinBounds.hasActivePins) {
                prunedRevisionsRemoved += Number(
                    db.prepare('DELETE FROM event_revisions WHERE seq < ?').run(maxSeq).changes ?? 0
                );
            } else {
                prunedRevisionsRemoved += Number(db.prepare(`
                    DELETE FROM event_revisions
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
                      )
                `).run(cutoff, maxSeq, cutoff, cutoff).changes ?? 0);
            }
        }

        deadAliasLocksRemoved = deleteSupersededAliasRateLocks(db, cutoff);
        db.exec(RATE_PROFILES_TABLE_SQL);
        if (hasTable(db, 'rate_locks')) {
            const needsLockRebuild = !isTableWithoutRowid(db, 'rate_locks') || Boolean(
                db.prepare("SELECT 1 AS hit FROM rate_locks WHERE LENGTH(unit_price) > 16 AND SUBSTR(unit_price, 1, 1) = '{' LIMIT 1").get()?.hit
            );
            if (needsLockRebuild) {
                const encoder = createRateProfileEncoder(db);
                db.exec('DROP TABLE IF EXISTS rate_locks_compact_tmp;');
                db.exec('CREATE TABLE rate_locks_compact_tmp(event_key TEXT PRIMARY KEY, unit_price TEXT NOT NULL, usd REAL NOT NULL) WITHOUT ROWID;');
                const insertCompact = db.prepare('INSERT INTO rate_locks_compact_tmp(event_key, unit_price, usd) VALUES(?, ?, ?)');
                const readLocksSql = `
                    SELECT l.event_key, COALESCE(rp.unit_price, l.unit_price) AS unit_price, l.usd
                    FROM rate_locks l
                    LEFT JOIN rate_profiles rp ON rp.ref = l.unit_price
                `;
                for (const row of db.prepare(readLocksSql).iterate() as Iterable<{ event_key?: unknown; unit_price?: unknown; usd?: unknown }>) {
                    insertCompact.run(String(row.event_key ?? ''), encoder.encode(String(row.unit_price ?? '')), Number(row.usd ?? 0));
                }
                db.exec('DROP TABLE rate_locks; ALTER TABLE rate_locks_compact_tmp RENAME TO rate_locks;');
            }
        }
        rateProfilesCount = Number(db.prepare('SELECT COUNT(*) AS n FROM rate_profiles').get()?.n ?? 0);

        if (hasTable(db, 'event_aliases')) {
            const hasAliasSeq = hasTable(db, 'event_alias_sequences');
            if (hasAliasSeq) {
                prunedAliasSequencesRemoved += Number(
                    db.prepare('DELETE FROM event_alias_sequences WHERE created_seq <= ?').run(cutoff).changes ?? 0
                );
            }
            const seqJoin = hasAliasSeq ? 'LEFT JOIN event_alias_sequences seq ON seq.legacy_key = event_aliases.legacy_key' : '';
            const seqCond = hasAliasSeq ? 'AND COALESCE(seq.created_seq, 0) <= ?' : '';
            const delStmt = db.prepare(`
                DELETE FROM event_aliases
                WHERE EXISTS (
                    SELECT 1 FROM events ce
                    ${seqJoin}
                    WHERE ce.event_key = event_aliases.event_key
                      AND json_extract(ce.payload, '$.legacy_event_key') = event_aliases.legacy_key
                      ${seqCond}
                )
                AND NOT EXISTS (SELECT 1 FROM events le WHERE le.event_key = event_aliases.legacy_key)
                AND NOT EXISTS (SELECT 1 FROM event_revisions lr WHERE lr.event_key = event_aliases.legacy_key)
                AND NOT EXISTS (SELECT 1 FROM rate_locks ll WHERE ll.event_key = event_aliases.legacy_key)
            `);
            redundantLegacyAliasesRemoved = Number((hasAliasSeq ? delStmt.run(cutoff) : delStmt.run()).changes ?? 0);

            if (!isTableWithoutRowid(db, 'event_aliases')) {
                db.exec(`
                    DROP TRIGGER IF EXISTS alias_sequence_on_insert;
                    DROP TRIGGER IF EXISTS alias_sequence_on_delete;
                    DROP TABLE IF EXISTS event_aliases_compact_tmp;
                    CREATE TABLE event_aliases_compact_tmp(legacy_key TEXT PRIMARY KEY, event_key TEXT NOT NULL) WITHOUT ROWID;
                    INSERT INTO event_aliases_compact_tmp(legacy_key, event_key) SELECT legacy_key, event_key FROM event_aliases WHERE legacy_key <> event_key;
                    DROP TABLE event_aliases;
                    ALTER TABLE event_aliases_compact_tmp RENAME TO event_aliases;
                    CREATE INDEX IF NOT EXISTS aliases_event_key ON event_aliases(event_key);
                `);
            }
            if (hasAliasSeq && !isTableWithoutRowid(db, 'event_alias_sequences')) {
                db.exec(`
                    DROP TABLE IF EXISTS event_alias_sequences_compact_tmp;
                    CREATE TABLE event_alias_sequences_compact_tmp(legacy_key TEXT PRIMARY KEY, created_seq INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
                    INSERT INTO event_alias_sequences_compact_tmp(legacy_key, created_seq) SELECT legacy_key, created_seq FROM event_alias_sequences;
                    DROP TABLE event_alias_sequences;
                    ALTER TABLE event_alias_sequences_compact_tmp RENAME TO event_alias_sequences;
                `);
            }
            db.exec(`
                CREATE TRIGGER IF NOT EXISTS alias_sequence_on_insert BEFORE INSERT ON event_aliases
                BEGIN DELETE FROM event_alias_sequences WHERE legacy_key=NEW.legacy_key; END;
                CREATE TRIGGER IF NOT EXISTS alias_sequence_on_delete AFTER DELETE ON event_aliases
                BEGIN DELETE FROM event_alias_sequences WHERE legacy_key=OLD.legacy_key; END;
            `);
        }

        db.exec('DROP INDEX IF EXISTS event_index_time; DROP INDEX IF EXISTS event_index_acc_time; DROP INDEX IF EXISTS events_account_time;');

        const idxRevRow = db.prepare("SELECT value FROM ledger_meta WHERE key='event_index_rev'").get() as { value?: unknown } | undefined;
        if (idxRevRow?.value === String(maxSeq)) {
            const aliasCount = hasTable(db, 'event_aliases')
                ? Number(db.prepare('SELECT COUNT(*) AS n FROM event_aliases').get()?.n ?? 0)
                : 0;
            const eventsCount = Number(db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n ?? 0);
            const putMeta = db.prepare('INSERT OR REPLACE INTO ledger_meta(key, value) VALUES(?, ?)');
            putMeta.run('event_index_aliases', String(aliasCount));
            putMeta.run('event_index_events_n', String(eventsCount));
        }

        db.prepare("INSERT OR REPLACE INTO ledger_meta(key, value) VALUES('storage_compaction_v', ?)").run(STORAGE_COMPACTION_VERSION);
        db.prepare("INSERT OR REPLACE INTO ledger_maintenance VALUES('alias_dead_rows', ?)").run(Date.now());
        db.prepare("INSERT OR REPLACE INTO ledger_maintenance VALUES('revisions', ?)").run(Date.now());
        db.exec('PRAGMA user_version = 2;');

        const afterTx = captureLedgerVerificationSnapshot(db);
        const txDiffs = diffVerificationSnapshots(before, afterTx);
        if (txDiffs.length > 0) {
            throw new Error(`LEDGER_COMPACT_VERIFICATION_FAILED: ${txDiffs.join('; ')}`);
        }

        db.exec('COMMIT');
        options?.onTxCommitted?.();
    } catch (error) {
        safeRollback(db);
        throw error;
    }

    options?.hooks?.afterTxCommitBeforeVacuum?.();

    if (options?.vacuum !== false) {
        db.exec('VACUUM;');
        // Best-effort WAL truncate; if a concurrent reader holds an older WAL frame,
        // the committed compacted state remains fully readable and durable in WAL.
        try {
            db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
        } catch {
            // ignore checkpoint busy when readers are active
        }
        db.prepare("INSERT OR REPLACE INTO ledger_maintenance VALUES('vacuum', ?)").run(Date.now());
    }

    options?.hooks?.afterVacuumBeforeVerify?.();

    const after = captureLedgerVerificationSnapshot(db);
    const finalDiffs = diffVerificationSnapshots(before, after);
    if (finalDiffs.length > 0) {
        throw new Error(`LEDGER_COMPACT_POST_VACUUM_MISMATCH: ${finalDiffs.join('; ')}`);
    }
    const pageCountAfter = Number(db.prepare('PRAGMA page_count').get()?.page_count ?? 0);

    return {
        compacted: true,
        alreadyCompacted: false,
        before,
        after,
        stats: {
            deadAliasLocksRemoved,
            redundantLegacyAliasesRemoved,
            prunedRevisionsRemoved,
            prunedAliasSequencesRemoved,
            rateProfilesCount,
            pageCountBefore,
            pageCountAfter,
            pageSize,
        },
    };
}

export function compactLedgerFileWithRollback(
    dbPath: string,
    openDb: (path: string) => DatabaseSync,
    options?: CompactLedgerOptions
): CompactLedgerResult {
    const backupPath = options?.backupPath ?? `${dbPath}.pre-compact-backup.sqlite`;
    const keepBackup = Boolean(options?.keepBackup);
    let db: DatabaseSync | null = null;
    let backupCreated = false;
    let backupWatermark: LedgerCommitWatermark | null = null;
    let compactionCommitted = false;
    let phase: LedgerCompactionPhase = 'prepare';

    try {
        db = openDb(dbPath);
        db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;');
        if (!options?.force && isLedgerStorageCompacted(db)) {
            const res = compactLedgerInTransaction(db, { force: false, vacuum: false });
            db.close();
            db = null;
            return { ...res, backupPath: null, keptBackup: false };
        }

        phase = 'backup';
        const backup = createVerifiedConsistentBackup({
            db,
            backupPath,
            captureSnapshot: captureLedgerVerificationSnapshot,
            diffSnapshots: diffVerificationSnapshots,
        });
        backupWatermark = backup.watermark;
        backupCreated = true;

        db.close();
        db = null;

        options?.hooks?.afterBackup?.();

        phase = 'reopen';
        db = openDb(dbPath);
        db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');

        phase = 'compact';
        const res = compactLedgerInTransaction(db, {
            force: options?.force,
            vacuum: true,
            hooks: options?.hooks,
            onTxCommitted: () => {
                compactionCommitted = true;
            },
        });

        phase = 'verify';
        const integrity = verifyDatabaseIntegrity(db);
        if (!integrity.ok) {
            throw new Error(`LEDGER_COMPACT_POST_VERIFY_INTEGRITY_FAILED: ${integrity.detail}`);
        }
        db.close();
        db = null;
        if (process.platform !== 'win32') {
            try { chmodSync(dbPath, 0o600); } catch {}
        }

        if (!keepBackup) {
            removeFileQuietly(backupPath);
        }
        return {
            ...res,
            backupPath: keepBackup ? backupPath : null,
            keptBackup: keepBackup,
        };
    } catch (error) {
        if (db) {
            try { db.close(); } catch {}
            db = null;
        }
        if (error instanceof LedgerCompactionError && !backupCreated) {
            throw error;
        }
        if (!backupCreated || !backupWatermark) {
            const msg = error instanceof Error ? error.message : String(error);
            const isBusy = /locked|busy/i.test(msg);
            throw new LedgerCompactionError({
                code: isBusy ? 'LEDGER_COMPACT_DEFERRED_BUSY' : 'LEDGER_COMPACT_PREPARE_FAILED',
                message: msg,
                phase,
                recoveryStatus: 'not_needed',
                safeToContinueWrites: isBusy,
                backupPath: null,
                cause: error,
            });
        }

        const recovery = coordinateCompactionRecovery({
            dbPath,
            backupPath,
            backupWatermark,
            compactionCommitted,
            keepBackup,
            captureSnapshot: captureLedgerVerificationSnapshot,
            diffSnapshots: diffVerificationSnapshots,
            beforeSwitch: options?.hooks?.beforeRecoverySwitch,
        });
        const origMsg = error instanceof Error ? error.message : String(error);
        const code = recovery.recoveryStatus === 'deferred_busy'
            ? 'LEDGER_COMPACT_RECOVERY_DEFERRED'
            : recovery.recoveryStatus === 'failed'
                ? 'LEDGER_COMPACT_RECOVERY_FAILED'
                : recovery.recoveryStatus === 'preserved_live_newer_data'
                    ? 'LEDGER_COMPACT_RECOVERY_PRESERVED_NEWER_DATA'
                    : 'LEDGER_COMPACT_FAILED_RECOVERED';
        throw new LedgerCompactionError({
            code,
            message: `${origMsg} [recovery=${recovery.recoveryStatus}: ${recovery.detail}]`,
            phase,
            recoveryStatus: recovery.recoveryStatus,
            safeToContinueWrites: recovery.safeToContinueWrites,
            backupPath: recovery.backupRetained && existsSync(backupPath) ? backupPath : null,
            cause: error,
        });
    }
}
