import {
  chmodSync,
  existsSync,
  readFileSync,
  renameSync,
  statfsSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  type LedgerVerificationSnapshot,
  removeFileQuietly,
  verifyDatabaseIntegrity,
} from './ledger-compact-backup.js';
import { copyV2DataIntoV3Stage } from './ledger-migrate-v3-copy.js';
import {
  createV3BaseTables,
  getLedgerUserVersion,
  hasV3EventsTable,
  LEDGER_SCHEMA_VERSION_V2,
  LEDGER_SCHEMA_VERSION_V3,
} from './ledger-schema-v3.js';
import { hasRateProfilesTable, hasTable, rateProfilesLeftJoinSql, resolvedRatePriceExpr } from './ledger-storage.js';

export interface LedgerV3MigrationResult {
  migrated: boolean;
  alreadyV3: boolean;
  recoveredFromJournal: boolean;
  bytesBefore: number;
  bytesAfter: number;
  durationMs: number;
  before: LedgerVerificationSnapshot | null;
  after: LedgerVerificationSnapshot | null;
}

export interface LedgerV3MigrationOptions {
  minFreeBytesOverride?: number;
  hooks?: {
    afterStageBuild?: (stagePath: string) => void;
    afterStageVerify?: (stagePath: string) => void;
    afterBackupRenameBeforeStageSwap?: (paths: { dbPath: string; backupPath: string; stagePath: string }) => void;
    afterSwapBeforeReopenVerify?: (paths: { dbPath: string; backupPath: string }) => void;
  };
}

interface ParityFingerprint {
  instanceId: string | null;
  snapshot: LedgerVerificationSnapshot;
  tableCounts: Record<string, number>;
}

interface SwapJournalPayload {
  backupPath: string;
  stagePath: string;
  createdAt: number;
}

const SECONDARY_COUNT_TABLES = [
  'event_revisions',
  'event_aliases',
  'event_alias_sequences',
  'rate_locks',
  'rate_changes',
  'snapshot_pins',
  'sync_receipts',
  'sync_receipts_by_env',
  'local_source_receipts',
  'quota_cycle_snapshots',
  'quota_cycle_snapshot_observations',
  'quota_cycle_snapshot_legacy_bounds',
] as const;

export function getV3MigrationPaths(dbPath: string): {
  stagePath: string;
  backupPath: string;
  journalPath: string;
} {
  return {
    stagePath: `${dbPath}.v3-stage.tmp`,
    backupPath: `${dbPath}.v2-pre-v3.bak`,
    journalPath: `${dbPath}.v3-swap.journal`,
  };
}

function removeDbWithSidecars(targetPath: string): void {
  removeFileQuietly(targetPath);
  removeFileQuietly(`${targetPath}-wal`);
  removeFileQuietly(`${targetPath}-shm`);
}

function renameSyncWithRetry(fromPath: string, toPath: string): void {
  const maxAttempts = process.platform === 'win32' ? 8 : 2;
  let lastError: unknown = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      renameSync(fromPath, toPath);
      return;
    } catch (error) {
      lastError = error;
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (process.platform !== 'win32' || (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES')) {
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
    }
  }
  throw lastError;
}

function unlinkSyncWithRetry(targetPath: string): void {
  if (!existsSync(targetPath)) return;
  const maxAttempts = process.platform === 'win32' ? 8 : 2;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      unlinkSync(targetPath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') return;
      if (process.platform !== 'win32' || (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES')) {
        return;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
    }
  }
}

function setPosixPrivateMode(filePath: string): void {
  if (process.platform === 'win32') return;
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // ignore chmod failures on exotic filesystems
  }
}

function probeDbHealthyV3(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  let conn: DatabaseSync | null = null;
  try {
    conn = new DatabaseSync(filePath, { readOnly: true });
    if (getLedgerUserVersion(conn) !== LEDGER_SCHEMA_VERSION_V3) return false;
    if (!hasV3EventsTable(conn)) return false;
    return verifyDatabaseIntegrity(conn).ok;
  } catch {
    return false;
  } finally {
    try {
      conn?.close();
    } catch {}
  }
}

/**
 * Recovers from a crash that occurred during the two-step rename swap of a v2 -> v3 migration,
 * and cleans up any orphaned `.v3-stage.tmp` files.
 */
export function recoverInterruptedV3MigrationIfNeeded(dbPath: string): boolean {
  const { stagePath, backupPath, journalPath } = getV3MigrationPaths(dbPath);
  if (!existsSync(journalPath)) {
    if (existsSync(stagePath)) {
      removeDbWithSidecars(stagePath);
    }
    return false;
  }

  let journal: SwapJournalPayload | null = null;
  try {
    const parsed = JSON.parse(readFileSync(journalPath, 'utf8')) as Partial<SwapJournalPayload>;
    if (typeof parsed?.backupPath === 'string' && typeof parsed?.stagePath === 'string') {
      journal = {
        backupPath: parsed.backupPath,
        stagePath: parsed.stagePath,
        createdAt: Number(parsed.createdAt ?? 0),
      };
    }
  } catch {
    journal = null;
  }

  const effectiveBackup = journal?.backupPath ?? backupPath;
  const effectiveStage = journal?.stagePath ?? stagePath;

  if (existsSync(dbPath)) {
    if (probeDbHealthyV3(dbPath)) {
      removeDbWithSidecars(effectiveBackup);
      removeDbWithSidecars(effectiveStage);
      removeFileQuietly(journalPath);
      return true;
    }
    if (existsSync(effectiveBackup)) {
      removeDbWithSidecars(dbPath);
      renameSyncWithRetry(effectiveBackup, dbPath);
      removeDbWithSidecars(effectiveStage);
      removeFileQuietly(journalPath);
      return true;
    }
    removeFileQuietly(journalPath);
    return false;
  }

  // Primary path missing because crash landed right after moving dbPath -> backupPath.
  if (existsSync(effectiveStage) && probeDbHealthyV3(effectiveStage)) {
    removeFileQuietly(`${dbPath}-wal`);
    removeFileQuietly(`${dbPath}-shm`);
    renameSyncWithRetry(effectiveStage, dbPath);
    setPosixPrivateMode(dbPath);
    if (probeDbHealthyV3(dbPath)) {
      removeDbWithSidecars(effectiveBackup);
      removeFileQuietly(journalPath);
      return true;
    }
    removeDbWithSidecars(dbPath);
  }

  if (existsSync(effectiveBackup)) {
    removeFileQuietly(`${dbPath}-wal`);
    removeFileQuietly(`${dbPath}-shm`);
    renameSyncWithRetry(effectiveBackup, dbPath);
    removeDbWithSidecars(effectiveStage);
    removeFileQuietly(journalPath);
    return true;
  }

  removeDbWithSidecars(effectiveStage);
  removeFileQuietly(journalPath);
  return false;
}

export function captureUnifiedVerificationSnapshot(db: DatabaseSync): LedgerVerificationSnapshot {
  const isV3 = hasV3EventsTable(db);
  const hasAliases = hasTable(db, 'event_aliases');
  const hasRateLocks = hasTable(db, 'rate_locks');
  const hasRevisions = hasTable(db, 'event_revisions');
  const hasProfiles = hasRateProfilesTable(db);
  const aliasJoin = hasAliases ? 'LEFT JOIN event_aliases a ON a.legacy_key = e.event_key' : '';
  const aliasWhere = hasAliases ? 'WHERE a.legacy_key IS NULL' : '';

  const totalEventsRows = Number(db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n ?? 0);
  const evRow = isV3
    ? (db
        .prepare(
          `SELECT COUNT(*) AS cnt,
                  COALESCE(SUM(e.input_tokens), 0) AS in_tok,
                  COALESCE(SUM(e.output_tokens), 0) AS out_tok,
                  COALESCE(SUM(e.cached_tokens), 0) AS ca_tok,
                  COALESCE(SUM(e.cache_write_tokens), 0) AS cw_tok,
                  COALESCE(SUM(e.total_tokens), 0) AS tot_tok
           FROM events e
           ${aliasJoin}
           ${aliasWhere}`,
        )
        .get() as Record<string, unknown>)
    : (db
        .prepare(
          `SELECT COUNT(*) AS cnt,
                  COALESCE(SUM(CAST(json_extract(e.payload, '$.input_tokens') AS INTEGER)), 0) AS in_tok,
                  COALESCE(SUM(CAST(json_extract(e.payload, '$.output_tokens') AS INTEGER)), 0) AS out_tok,
                  COALESCE(SUM(CAST(json_extract(e.payload, '$.cached_tokens') AS INTEGER)), 0) AS ca_tok,
                  COALESCE(SUM(COALESCE(CAST(json_extract(e.payload, '$.cache_write_tokens') AS INTEGER), 0)), 0) AS cw_tok,
                  COALESCE(SUM(CAST(json_extract(e.payload, '$.total_tokens') AS INTEGER)), 0) AS tot_tok
           FROM events e
           ${aliasJoin}
           ${aliasWhere}`,
        )
        .get() as Record<string, unknown>);

  let activeLockedCount = 0;
  let activeLockedUsd = 0;
  let unmatchedReceiptCount = 0;
  let unmatchedReceiptUsd = 0;
  if (hasRateLocks) {
    const joinProfiles = rateProfilesLeftJoinSql('l', 'rp', hasProfiles);
    const priceExpr = resolvedRatePriceExpr('l', 'rp', hasProfiles);
    const lockRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt, COALESCE(SUM(l.usd), 0) AS usd
         FROM events e
         ${aliasJoin}
         JOIN rate_locks l ON l.event_key = e.event_key
         ${joinProfiles}
         ${aliasWhere ? `${aliasWhere} AND` : 'WHERE'} ${priceExpr} IS NOT NULL`,
      )
      .get() as { cnt?: unknown; usd?: unknown };
    activeLockedCount = Number(lockRow?.cnt ?? 0);
    activeLockedUsd = Number(lockRow?.usd ?? 0);

    const unmatchedRow = db
      .prepare(
        hasAliases
          ? 'SELECT COUNT(*) AS cnt, COALESCE(SUM(l.usd), 0) AS usd FROM rate_locks l LEFT JOIN events e ON e.event_key = l.event_key LEFT JOIN event_aliases a ON a.legacy_key = l.event_key WHERE e.event_key IS NULL AND a.legacy_key IS NULL'
          : 'SELECT COUNT(*) AS cnt, COALESCE(SUM(l.usd), 0) AS usd FROM rate_locks l LEFT JOIN events e ON e.event_key = l.event_key WHERE e.event_key IS NULL',
      )
      .get() as { cnt?: unknown; usd?: unknown };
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

function captureParityFingerprint(db: DatabaseSync): ParityFingerprint {
  let instanceId: string | null = null;
  if (hasTable(db, 'ledger_meta')) {
    const row = db.prepare("SELECT value FROM ledger_meta WHERE key = 'ledger_instance_id'").get() as
      | { value?: unknown }
      | undefined;
    if (typeof row?.value === 'string' && row.value.length > 0) instanceId = row.value;
  }
  const tableCounts: Record<string, number> = {};
  for (const tableName of SECONDARY_COUNT_TABLES) {
    tableCounts[tableName] = hasTable(db, tableName)
      ? Number(db.prepare(`SELECT COUNT(*) AS n FROM ${tableName}`).get()?.n ?? 0)
      : 0;
  }
  return {
    instanceId,
    snapshot: captureUnifiedVerificationSnapshot(db),
    tableCounts,
  };
}

function diffParityFingerprints(before: ParityFingerprint, after: ParityFingerprint): string[] {
  const diffs: string[] = [];
  if (before.instanceId && before.instanceId !== after.instanceId) {
    diffs.push(`instanceId: before=${before.instanceId} after=${after.instanceId}`);
  }
  const exactKeys: Array<keyof LedgerVerificationSnapshot> = [
    'activeEventCount',
    'totalEventsRows',
    'totalInputTokens',
    'totalOutputTokens',
    'totalCachedTokens',
    'totalCacheWriteTokens',
    'totalTokens',
    'activeLockedCount',
    'unmatchedReceiptCount',
    'maxSeq',
  ];
  for (const key of exactKeys) {
    if (before.snapshot[key] !== after.snapshot[key]) {
      diffs.push(`${key}: before=${before.snapshot[key]} after=${after.snapshot[key]}`);
    }
  }
  for (const key of ['activeLockedUsd', 'unmatchedReceiptUsd'] as const) {
    if (Math.abs(before.snapshot[key] - after.snapshot[key]) > 1e-6) {
      diffs.push(`${key}: before=${before.snapshot[key]} after=${after.snapshot[key]}`);
    }
  }
  for (const tableName of SECONDARY_COUNT_TABLES) {
    if ((before.tableCounts[tableName] ?? 0) !== (after.tableCounts[tableName] ?? 0)) {
      diffs.push(`table[${tableName}]: before=${before.tableCounts[tableName]} after=${after.tableCounts[tableName]}`);
    }
  }
  return diffs;
}

function getDbFootprintBytes(dbPath: string): number {
  let total = 0;
  for (const candidate of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      if (existsSync(candidate)) total += statSync(candidate).size;
    } catch {
      // ignore stat failure
    }
  }
  return total;
}

function assertDiskSpaceHeadroom(dbPath: string, sourceBytes: number, minFreeBytesOverride?: number): void {
  const requiredBytes = minFreeBytesOverride ?? Math.ceil(sourceBytes * 1.2) + 32 * 1024 * 1024;
  let availBytes: number | null = null;
  try {
    const fsStats = statfsSync(dirname(dbPath));
    availBytes = Number(fsStats.bavail) * Number(fsStats.bsize);
  } catch {
    return;
  }
  if (availBytes !== null && Number.isFinite(availBytes) && availBytes < requiredBytes) {
    const needMb = Math.ceil(requiredBytes / (1024 * 1024));
    const haveMb = Math.floor(availBytes / (1024 * 1024));
    throw new Error(`Insufficient disk space for ledger v3 migration (need ~${needMb} MB, available ${haveMb} MB)`);
  }
}

/**
 * Out-of-place atomic migration from SQLite ledger user_version=2 to user_version=3.
 * Never mutates the original v2 file while building the clean v3 file, verifies 100% parity
 * before swapping, re-verifies after atomic rename, and removes the temporary v2 backup once verified.
 */
export function migrateLedgerV2ToV3(dbPath: string, options?: LedgerV3MigrationOptions): LedgerV3MigrationResult {
  const startedAt = Date.now();
  const recoveredFromJournal = recoverInterruptedV3MigrationIfNeeded(dbPath);
  const { stagePath, backupPath, journalPath } = getV3MigrationPaths(dbPath);

  if (!existsSync(dbPath)) {
    return {
      migrated: false,
      alreadyV3: false,
      recoveredFromJournal,
      bytesBefore: 0,
      bytesAfter: 0,
      durationMs: Date.now() - startedAt,
      before: null,
      after: null,
    };
  }

  const bytesBefore = getDbFootprintBytes(dbPath);
  let srcDb: DatabaseSync | null = new DatabaseSync(dbPath);
  let stageDb: DatabaseSync | null = null;
  let beforeFp: ParityFingerprint;

  try {
    srcDb.exec('PRAGMA busy_timeout=5000;');
    const version = getLedgerUserVersion(srcDb);
    if (version === LEDGER_SCHEMA_VERSION_V3) {
      srcDb.close();
      srcDb = null;
      return {
        migrated: false,
        alreadyV3: true,
        recoveredFromJournal,
        bytesBefore,
        bytesAfter: bytesBefore,
        durationMs: Date.now() - startedAt,
        before: null,
        after: null,
      };
    }
    if (version !== LEDGER_SCHEMA_VERSION_V2) {
      throw new Error(`Unsupported ledger user_version=${version} for v3 migration`);
    }

    assertDiskSpaceHeadroom(dbPath, bytesBefore, options?.minFreeBytesOverride);

    const quickCheck = srcDb.prepare('PRAGMA quick_check(1)').get() as { quick_check?: unknown } | undefined;
    if (String(quickCheck?.quick_check ?? '') !== 'ok') {
      throw new Error(`Source v2 ledger failed quick_check before migration: ${String(quickCheck?.quick_check ?? '')}`);
    }

    // Acquire write lock on source while capturing parity fingerprint and staging v3
    srcDb.exec('BEGIN IMMEDIATE;');
    beforeFp = captureParityFingerprint(srcDb);

    removeDbWithSidecars(stagePath);
    stageDb = new DatabaseSync(stagePath);
    setPosixPrivateMode(stagePath);
    stageDb.exec(
      'PRAGMA page_size=4096; PRAGMA journal_mode=MEMORY; PRAGMA synchronous=OFF; PRAGMA temp_store=MEMORY;',
    );
    createV3BaseTables(stageDb);
    copyV2DataIntoV3Stage(srcDb, stageDb);

    stageDb.exec('PRAGMA optimize; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA wal_checkpoint(TRUNCATE);');
    options?.hooks?.afterStageBuild?.(stagePath);

    const integrity = verifyDatabaseIntegrity(stageDb);
    if (!integrity.ok) {
      throw new Error(`Staged v3 ledger failed integrity_check: ${integrity.detail}`);
    }
    if (getLedgerUserVersion(stageDb) !== LEDGER_SCHEMA_VERSION_V3) {
      throw new Error(`Staged v3 ledger user_version mismatch: ${getLedgerUserVersion(stageDb)}`);
    }

    const afterStageFp = captureParityFingerprint(stageDb);
    const stageDiffs = diffParityFingerprints(beforeFp, afterStageFp);
    if (stageDiffs.length > 0) {
      throw new Error(`Staged v3 ledger parity mismatch: ${stageDiffs.join('; ')}`);
    }

    options?.hooks?.afterStageVerify?.(stagePath);

    stageDb.close();
    stageDb = null;
    removeFileQuietly(`${stagePath}-wal`);
    removeFileQuietly(`${stagePath}-shm`);
    setPosixPrivateMode(stagePath);

    // Release source lock, truncate WAL cleanly into main file, and close before atomic swap
    srcDb.exec('COMMIT;');
    try {
      srcDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // ignore if source wasn't in WAL mode
    }
    srcDb.close();
    srcDb = null;
  } catch (error) {
    try {
      stageDb?.close();
    } catch {}
    try {
      srcDb?.exec('ROLLBACK;');
    } catch {}
    try {
      srcDb?.close();
    } catch {}
    removeDbWithSidecars(stagePath);
    throw error;
  }

  // Phase 4: Minimal-window atomic swap with crash-recovery journal & post-swap reopen verification
  removeDbWithSidecars(backupPath);
  const journalPayload: SwapJournalPayload = {
    backupPath,
    stagePath,
    createdAt: Date.now(),
  };
  writeFileSync(journalPath, JSON.stringify(journalPayload), { mode: 0o600 });

  let movedOriginalToBackup = false;
  let movedStageToLive = false;
  try {
    unlinkSyncWithRetry(`${dbPath}-wal`);
    unlinkSyncWithRetry(`${dbPath}-shm`);

    renameSyncWithRetry(dbPath, backupPath);
    movedOriginalToBackup = true;
    options?.hooks?.afterBackupRenameBeforeStageSwap?.({ dbPath, backupPath, stagePath });

    renameSyncWithRetry(stagePath, dbPath);
    movedStageToLive = true;
    setPosixPrivateMode(dbPath);
    options?.hooks?.afterSwapBeforeReopenVerify?.({ dbPath, backupPath });

    // Reopen fresh live DB to verify on-disk v3 integrity and parity before deleting temporary v2 backup
    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    let reopenedFp: ParityFingerprint;
    try {
      if (getLedgerUserVersion(verifyDb) !== LEDGER_SCHEMA_VERSION_V3) {
        throw new Error(`Reopened v3 ledger user_version mismatch: ${getLedgerUserVersion(verifyDb)}`);
      }
      const integrity = verifyDatabaseIntegrity(verifyDb);
      if (!integrity.ok) {
        throw new Error(`Reopened v3 ledger failed integrity_check: ${integrity.detail}`);
      }
      reopenedFp = captureParityFingerprint(verifyDb);
      const liveDiffs = diffParityFingerprints(beforeFp, reopenedFp);
      if (liveDiffs.length > 0) {
        throw new Error(`Reopened v3 ledger parity mismatch: ${liveDiffs.join('; ')}`);
      }
    } finally {
      verifyDb.close();
    }

    // Verified on disk — immediately remove temporary v2 backup & swap journal to free disk space
    removeDbWithSidecars(backupPath);
    removeFileQuietly(journalPath);

    const bytesAfter = getDbFootprintBytes(dbPath);
    return {
      migrated: true,
      alreadyV3: false,
      recoveredFromJournal,
      bytesBefore,
      bytesAfter,
      durationMs: Date.now() - startedAt,
      before: beforeFp.snapshot,
      after: reopenedFp.snapshot,
    };
  } catch (swapError) {
    // Roll back to untouched original v2 backup on any swap/reopen failure
    if (movedOriginalToBackup && existsSync(backupPath)) {
      try {
        if (movedStageToLive && existsSync(dbPath)) {
          removeDbWithSidecars(dbPath);
        }
        renameSyncWithRetry(backupPath, dbPath);
        removeDbWithSidecars(stagePath);
        removeFileQuietly(journalPath);
      } catch {
        // Leave swap journal in place so next startup recovery can complete rollback
      }
    } else {
      removeDbWithSidecars(stagePath);
      removeFileQuietly(journalPath);
    }
    throw swapError;
  }
}
