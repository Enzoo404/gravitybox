import { DatabaseSync } from 'node:sqlite';
import { chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, lstatSync, openSync, renameSync, unlinkSync } from 'node:fs';
import { getActivePinBounds, hasEventSeqColumns, hasTable } from './ledger-storage.js';

const RETRY_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(RETRY_SLEEP_BUF, 0, 0, ms);
  } catch {
    // fallback no-op if Atomics.wait unavailable on main thread
  }
}

function assertNotSymlinkIfPresent(filePath: string): void {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Refusing non-regular file or symlink: ${filePath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
}

function fsyncFileBestEffort(filePath: string): void {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, 'r+');
    fsyncSync(fd);
  } catch {
    // best-effort durability sync (some virtual FS do not allow fsync on r+)
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function renameSyncWithRetry(src: string, dst: string): void {
  const maxAttempts = process.platform === 'win32' ? 8 : 2;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      renameSync(src, dst);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const retryable = code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
      if (!retryable || attempt >= maxAttempts - 1) throw err;
      sleepSyncMs(Math.min(200, 20 * (attempt + 1)));
    }
  }
}

export interface LedgerVerificationSnapshot {
  activeEventCount: number;
  totalEventsRows: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCachedTokens: number;
  totalCacheWriteTokens: number;
  totalTokens: number;
  activeLockedCount: number;
  activeLockedUsd: number;
  unmatchedReceiptCount: number;
  unmatchedReceiptUsd: number;
  maxSeq: number;
}

export type LedgerRecoveryStatus =
  'not_needed' | 'restored' | 'preserved_live' | 'preserved_live_newer_data' | 'deferred_busy' | 'failed';

export type LedgerCompactionPhase = 'prepare' | 'backup' | 'reopen' | 'compact' | 'verify' | 'recovery';

export interface LedgerCommitWatermark {
  instanceId: string | null;
  userVersion: number;
  snapshot: LedgerVerificationSnapshot;
  eventRevisionsCount: number;
  maxEventUpdatedSeq: number;
  activePinCount: number;
  syncReceiptCount: number;
  syncReceiptMaxCommittedAt: number;
  syncReceiptByEnvCount: number;
  syncReceiptByEnvMaxCommittedAt: number;
  localSourceReceiptCount: number;
  localSourceReceiptMaxCommittedAt: number;
  quotaSnapshotCount: number;
}

export class LedgerCompactionError extends Error {
  readonly code: string;
  readonly phase: LedgerCompactionPhase;
  readonly recoveryStatus: LedgerRecoveryStatus;
  readonly safeToContinueWrites: boolean;
  readonly backupPath: string | null;

  constructor(options: {
    code: string;
    message: string;
    phase: LedgerCompactionPhase;
    recoveryStatus: LedgerRecoveryStatus;
    safeToContinueWrites: boolean;
    backupPath: string | null;
    cause?: unknown;
  }) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'LedgerCompactionError';
    this.code = options.code;
    this.phase = options.phase;
    this.recoveryStatus = options.recoveryStatus;
    this.safeToContinueWrites = options.safeToContinueWrites;
    this.backupPath = options.backupPath;
  }
}

export function removeFileQuietly(target: string): void {
  try {
    if (existsSync(target)) unlinkSync(target);
  } catch {
    // ignore cleanup error
  }
}

export function escapeSqlStringLiteral(value: string): string {
  return value.replaceAll("'", "''");
}

export function verifyDatabaseIntegrity(db: DatabaseSync): { ok: boolean; detail: string } {
  try {
    const row = db.prepare('PRAGMA integrity_check(1)').get() as { integrity_check?: unknown } | undefined;
    const result = String(row?.integrity_check ?? '');
    return { ok: result === 'ok', detail: result || 'empty integrity_check result' };
  } catch (error) {
    return {
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

function readInstanceId(db: DatabaseSync): string | null {
  if (!hasTable(db, 'ledger_meta')) return null;
  try {
    const row = db.prepare("SELECT value FROM ledger_meta WHERE key = 'ledger_instance_id'").get() as
      | { value?: unknown }
      | undefined;
    return typeof row?.value === 'string' && row.value.length > 0 ? row.value : null;
  } catch {
    return null;
  }
}

function queryTableCountAndMax(db: DatabaseSync, tableName: string, maxCol: string): { count: number; maxVal: number } {
  if (!hasTable(db, tableName)) return { count: 0, maxVal: 0 };
  const row = db.prepare(`SELECT COUNT(*) AS cnt, COALESCE(MAX(${maxCol}), 0) AS max_val FROM ${tableName}`).get() as
    | { cnt?: unknown; max_val?: unknown }
    | undefined;
  return {
    count: Number(row?.cnt ?? 0),
    maxVal: Number(row?.max_val ?? 0),
  };
}

export function captureLedgerCommitWatermark(
  db: DatabaseSync,
  captureSnapshot: (conn: DatabaseSync) => LedgerVerificationSnapshot,
): LedgerCommitWatermark {
  const userVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
  const instanceId = readInstanceId(db);
  const snapshot = captureSnapshot(db);
  const eventRevisionsCount = hasTable(db, 'event_revisions')
    ? Number(db.prepare('SELECT COUNT(*) AS n FROM event_revisions').get()?.n ?? 0)
    : 0;
  const maxEventUpdatedSeq =
    hasTable(db, 'events') && hasEventSeqColumns(db)
      ? Number(db.prepare('SELECT COALESCE(MAX(updated_seq), 0) AS n FROM events').get()?.n ?? 0)
      : 0;
  const pinBounds = getActivePinBounds(db);
  const activePinCount =
    pinBounds.hasActivePins && hasTable(db, 'snapshot_pins')
      ? Number(db.prepare('SELECT COUNT(*) AS n FROM snapshot_pins WHERE expires >= ?').get(Date.now())?.n ?? 0)
      : 0;
  const syncReceipts = queryTableCountAndMax(db, 'sync_receipts', 'committed_at');
  const syncReceiptsByEnv = queryTableCountAndMax(db, 'sync_receipts_by_env', 'committed_at');
  const localReceipts = queryTableCountAndMax(db, 'local_source_receipts', 'committed_at');
  const quotaSnapshotCount = hasTable(db, 'quota_cycle_snapshots')
    ? Number(db.prepare('SELECT COUNT(*) AS n FROM quota_cycle_snapshots').get()?.n ?? 0)
    : 0;

  return {
    instanceId,
    userVersion,
    snapshot,
    eventRevisionsCount,
    maxEventUpdatedSeq,
    activePinCount,
    syncReceiptCount: syncReceipts.count,
    syncReceiptMaxCommittedAt: syncReceipts.maxVal,
    syncReceiptByEnvCount: syncReceiptsByEnv.count,
    syncReceiptByEnvMaxCommittedAt: syncReceiptsByEnv.maxVal,
    localSourceReceiptCount: localReceipts.count,
    localSourceReceiptMaxCommittedAt: localReceipts.maxVal,
    quotaSnapshotCount,
  };
}

export function hasNewerCommits(live: LedgerCommitWatermark, baseline: LedgerCommitWatermark): boolean {
  if (live.snapshot.totalEventsRows > baseline.snapshot.totalEventsRows) return true;
  if (live.snapshot.activeEventCount > baseline.snapshot.activeEventCount) return true;
  if (live.snapshot.maxSeq > baseline.snapshot.maxSeq) return true;
  const baselineEffectiveSeq = Math.max(baseline.maxEventUpdatedSeq, baseline.snapshot.maxSeq);
  if (live.maxEventUpdatedSeq > baselineEffectiveSeq) return true;
  if (live.snapshot.totalTokens > baseline.snapshot.totalTokens) return true;
  if (live.snapshot.totalInputTokens > baseline.snapshot.totalInputTokens) return true;
  if (live.snapshot.totalOutputTokens > baseline.snapshot.totalOutputTokens) return true;
  if (live.snapshot.totalCachedTokens > baseline.snapshot.totalCachedTokens) return true;
  if (live.snapshot.totalCacheWriteTokens > baseline.snapshot.totalCacheWriteTokens) return true;
  if (live.snapshot.activeLockedCount > baseline.snapshot.activeLockedCount) return true;
  if (live.snapshot.activeLockedUsd > baseline.snapshot.activeLockedUsd + 1e-6) return true;
  if (live.snapshot.unmatchedReceiptCount > baseline.snapshot.unmatchedReceiptCount) return true;
  if (live.syncReceiptCount > baseline.syncReceiptCount) return true;
  if (live.syncReceiptMaxCommittedAt > baseline.syncReceiptMaxCommittedAt) return true;
  if (live.syncReceiptByEnvCount > baseline.syncReceiptByEnvCount) return true;
  if (live.syncReceiptByEnvMaxCommittedAt > baseline.syncReceiptByEnvMaxCommittedAt) return true;
  if (live.localSourceReceiptCount > baseline.localSourceReceiptCount) return true;
  if (live.localSourceReceiptMaxCommittedAt > baseline.localSourceReceiptMaxCommittedAt) return true;
  if (live.quotaSnapshotCount > baseline.quotaSnapshotCount) return true;
  return false;
}

export function diffCommitWatermarks(
  expected: LedgerCommitWatermark,
  actual: LedgerCommitWatermark,
  diffSnapshots: (a: LedgerVerificationSnapshot, b: LedgerVerificationSnapshot) => string[],
): string[] {
  const diffs: string[] = [];
  if (expected.userVersion !== actual.userVersion) {
    diffs.push(`userVersion: expected=${expected.userVersion} actual=${actual.userVersion}`);
  }
  if (expected.instanceId !== actual.instanceId) {
    diffs.push(`instanceId: expected=${expected.instanceId} actual=${actual.instanceId}`);
  }
  diffs.push(...diffSnapshots(expected.snapshot, actual.snapshot));
  const checkNum = (
    key:
      | 'syncReceiptCount'
      | 'syncReceiptMaxCommittedAt'
      | 'syncReceiptByEnvCount'
      | 'syncReceiptByEnvMaxCommittedAt'
      | 'localSourceReceiptCount'
      | 'localSourceReceiptMaxCommittedAt'
      | 'quotaSnapshotCount',
  ) => {
    if (expected[key] !== actual[key]) {
      diffs.push(`${key}: expected=${expected[key]} actual=${actual[key]}`);
    }
  };
  checkNum('syncReceiptCount');
  checkNum('syncReceiptMaxCommittedAt');
  checkNum('syncReceiptByEnvCount');
  checkNum('syncReceiptByEnvMaxCommittedAt');
  checkNum('localSourceReceiptCount');
  checkNum('localSourceReceiptMaxCommittedAt');
  checkNum('quotaSnapshotCount');
  return diffs;
}

export function createVerifiedConsistentBackup(options: {
  db: DatabaseSync;
  backupPath: string;
  captureSnapshot: (conn: DatabaseSync) => LedgerVerificationSnapshot;
  diffSnapshots: (a: LedgerVerificationSnapshot, b: LedgerVerificationSnapshot) => string[];
}): { watermark: LedgerCommitWatermark } {
  const { db, backupPath, captureSnapshot, diffSnapshots } = options;
  const beforeWatermark = captureLedgerCommitWatermark(db, captureSnapshot);
  if (beforeWatermark.userVersion !== 2 && beforeWatermark.userVersion !== 3) {
    throw new LedgerCompactionError({
      code: 'LEDGER_COMPACT_UNSUPPORTED_VERSION',
      message: `Unsupported ledger user_version=${beforeWatermark.userVersion} before backup`,
      phase: 'prepare',
      recoveryStatus: 'not_needed',
      safeToContinueWrites: false,
      backupPath: null,
    });
  }

  assertNotSymlinkIfPresent(backupPath);
  const stagingPath = `${backupPath}.staging.${process.pid}.${Date.now()}`;
  removeFileQuietly(stagingPath);
  removeFileQuietly(`${stagingPath}-wal`);
  removeFileQuietly(`${stagingPath}-shm`);

  try {
    db.exec(`VACUUM INTO '${escapeSqlStringLiteral(stagingPath)}'`);
    if (process.platform !== 'win32') {
      try {
        chmodSync(stagingPath, 0o600);
      } catch {}
    }

    const verifyDb = new DatabaseSync(stagingPath, { readOnly: true });
    let backupWatermark: LedgerCommitWatermark;
    try {
      const integrity = verifyDatabaseIntegrity(verifyDb);
      if (!integrity.ok) {
        throw new Error(`backup integrity_check failed: ${integrity.detail}`);
      }
      backupWatermark = captureLedgerCommitWatermark(verifyDb, captureSnapshot);
    } finally {
      verifyDb.close();
    }

    if (backupWatermark.userVersion !== beforeWatermark.userVersion) {
      throw new Error(`backup user_version mismatch: ${backupWatermark.userVersion}`);
    }
    if (backupWatermark.instanceId !== beforeWatermark.instanceId) {
      throw new Error(
        `backup instanceId mismatch: expected=${beforeWatermark.instanceId} actual=${backupWatermark.instanceId}`,
      );
    }
    if (hasNewerCommits(beforeWatermark, backupWatermark)) {
      throw new Error('backup watermark lags behind pre-backup source database');
    }

    const postBackupLive = captureLedgerCommitWatermark(db, captureSnapshot);
    if (hasNewerCommits(postBackupLive, backupWatermark)) {
      removeFileQuietly(stagingPath);
      throw new LedgerCompactionError({
        code: 'LEDGER_COMPACT_DEFERRED_CONCURRENT_WRITE',
        message: 'Compaction deferred: concurrent commit occurred during backup creation',
        phase: 'backup',
        recoveryStatus: 'not_needed',
        safeToContinueWrites: true,
        backupPath: null,
      });
    }

    const backupVsLiveDiffs = diffCommitWatermarks(postBackupLive, backupWatermark, diffSnapshots);
    if (backupVsLiveDiffs.length > 0) {
      throw new Error(`backup watermark mismatch with live db: ${backupVsLiveDiffs.join('; ')}`);
    }

    removeFileQuietly(backupPath);
    try {
      renameSync(stagingPath, backupPath);
    } catch {
      copyFileSync(stagingPath, backupPath);
      removeFileQuietly(stagingPath);
    }
    if (process.platform !== 'win32') {
      try {
        chmodSync(backupPath, 0o600);
      } catch {}
    }
    return { watermark: backupWatermark };
  } catch (error) {
    removeFileQuietly(stagingPath);
    removeFileQuietly(`${stagingPath}-wal`);
    removeFileQuietly(`${stagingPath}-shm`);
    if (error instanceof LedgerCompactionError) {
      throw error;
    }
    throw new LedgerCompactionError({
      code: 'LEDGER_COMPACT_BACKUP_FAILED',
      message: error instanceof Error ? error.message : String(error),
      phase: 'backup',
      recoveryStatus: 'not_needed',
      safeToContinueWrites: true,
      backupPath: null,
      cause: error,
    });
  }
}

function inspectDatabaseReadOnly(
  targetPath: string,
  captureSnapshot: (conn: DatabaseSync) => LedgerVerificationSnapshot,
): { ok: true; watermark: LedgerCommitWatermark } | { ok: false; reason: string } {
  if (!existsSync(targetPath)) {
    return { ok: false, reason: 'database file does not exist' };
  }
  let conn: DatabaseSync | null = null;
  try {
    conn = new DatabaseSync(targetPath, { readOnly: true });
    conn.exec('PRAGMA busy_timeout=500;');
    const integrity = verifyDatabaseIntegrity(conn);
    if (!integrity.ok) {
      return { ok: false, reason: `integrity_check failed: ${integrity.detail}` };
    }
    const watermark = captureLedgerCommitWatermark(conn, captureSnapshot);
    return { ok: true, watermark };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  } finally {
    try {
      conn?.close();
    } catch {}
  }
}

function checkCanQuiesceLiveDbForReplace(dbPath: string): { ok: true } | { ok: false; busy: boolean; reason: string } {
  let conn: DatabaseSync | null = null;
  try {
    conn = new DatabaseSync(dbPath);
    conn.exec('PRAGMA busy_timeout=200;');
    conn.exec('BEGIN IMMEDIATE');
    conn.exec('ROLLBACK');
    const row = conn.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as
      | { busy?: unknown; log?: unknown; checkpointed?: unknown }
      | undefined;
    const busy = Number(row?.busy ?? 1);
    const log = Number(row?.log ?? 0);
    const checkpointed = Number(row?.checkpointed ?? 0);
    if (busy !== 0 || (log > 0 && checkpointed < log)) {
      return {
        ok: false,
        busy: true,
        reason: `wal_checkpoint(TRUNCATE) busy=${busy} log=${log} checkpointed=${checkpointed}`,
      };
    }
    return { ok: true };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const isBusy = /locked|busy/i.test(msg);
    return { ok: false, busy: isBusy, reason: msg };
  } finally {
    try {
      conn?.close();
    } catch {}
  }
}

export interface CoordinatedRecoveryResult {
  recoveryStatus: LedgerRecoveryStatus;
  safeToContinueWrites: boolean;
  backupRetained: boolean;
  detail: string;
}

export function coordinateCompactionRecovery(options: {
  dbPath: string;
  backupPath: string;
  backupWatermark: LedgerCommitWatermark;
  compactionCommitted: boolean;
  keepBackup: boolean;
  captureSnapshot: (conn: DatabaseSync) => LedgerVerificationSnapshot;
  diffSnapshots: (a: LedgerVerificationSnapshot, b: LedgerVerificationSnapshot) => string[];
  beforeSwitch?: () => void;
}): CoordinatedRecoveryResult {
  const {
    dbPath,
    backupPath,
    backupWatermark,
    compactionCommitted,
    keepBackup,
    captureSnapshot,
    diffSnapshots,
    beforeSwitch,
  } = options;

  // 1. Inspect current live database (including any active WAL) BEFORE touching any file.
  const liveInspection = inspectDatabaseReadOnly(dbPath, captureSnapshot);
  if (
    liveInspection.ok &&
    liveInspection.watermark.userVersion === backupWatermark.userVersion &&
    liveInspection.watermark.instanceId === backupWatermark.instanceId
  ) {
    if (hasNewerCommits(liveInspection.watermark, backupWatermark)) {
      return {
        recoveryStatus: 'preserved_live_newer_data',
        safeToContinueWrites: true,
        backupRetained: true,
        detail: 'Live ledger contains newer commits than pre-compact backup; preserved live DB and WAL',
      };
    }

    const liveDiffs = diffCommitWatermarks(backupWatermark, liveInspection.watermark, diffSnapshots);
    if (!compactionCommitted && liveDiffs.length === 0) {
      if (!keepBackup) {
        removeFileQuietly(backupPath);
      }
      return {
        recoveryStatus: 'preserved_live',
        safeToContinueWrites: true,
        backupRetained: keepBackup,
        detail: 'Compaction aborted before commit and live ledger matches backup watermark intact',
      };
    }
  }

  // 2. Live DB is corrupted, unreadable, or diverged post-commit without newer data -> verify backup first.
  const backupInspection = inspectDatabaseReadOnly(backupPath, captureSnapshot);
  if (!backupInspection.ok) {
    return {
      recoveryStatus: 'failed',
      safeToContinueWrites: false,
      backupRetained: existsSync(backupPath),
      detail: `Backup verification failed before restore: ${backupInspection.reason}`,
    };
  }
  const backupDiffs = diffCommitWatermarks(backupWatermark, backupInspection.watermark, diffSnapshots);
  if (backupDiffs.length > 0) {
    return {
      recoveryStatus: 'failed',
      safeToContinueWrites: false,
      backupRetained: true,
      detail: `Backup watermark drift detected before restore: ${backupDiffs.join('; ')}`,
    };
  }

  // 3. Before replacing live files, ensure we can safely quiesce WAL if the live DB is still readable.
  if (liveInspection.ok) {
    const quiesce = checkCanQuiesceLiveDbForReplace(dbPath);
    if (!quiesce.ok) {
      return {
        recoveryStatus: quiesce.busy ? 'deferred_busy' : 'failed',
        safeToContinueWrites: false,
        backupRetained: true,
        detail: `Cannot safely switch live DB for restore: ${quiesce.reason}`,
      };
    }
  }

  // 4. Re-check live DB right before switch (guards against concurrent commit C racing before swap).
  beforeSwitch?.();
  const preSwitchLive = inspectDatabaseReadOnly(dbPath, captureSnapshot);
  if (
    preSwitchLive.ok &&
    preSwitchLive.watermark.userVersion === backupWatermark.userVersion &&
    preSwitchLive.watermark.instanceId === backupWatermark.instanceId &&
    hasNewerCommits(preSwitchLive.watermark, backupWatermark)
  ) {
    return {
      recoveryStatus: 'preserved_live_newer_data',
      safeToContinueWrites: true,
      backupRetained: true,
      detail: 'Concurrent commit detected immediately before restore switch; preserved live DB and WAL',
    };
  }

  // 5. Perform safe atomic switch using a staged copy of backup so backup remains intact until post-verify passes.
  const restoreStaging = `${dbPath}.restore-staging.${process.pid}.${Date.now()}`;
  try {
    assertNotSymlinkIfPresent(backupPath);
    assertNotSymlinkIfPresent(dbPath);
    assertNotSymlinkIfPresent(restoreStaging);
    copyFileSync(backupPath, restoreStaging);
    if (process.platform !== 'win32') {
      try {
        chmodSync(restoreStaging, 0o600);
      } catch {}
    }
    fsyncFileBestEffort(restoreStaging);
    renameSyncWithRetry(restoreStaging, dbPath);
    // Only remove stale WAL/SHM after atomic rename succeeds so a failed swap never corrupts the live DB.
    removeFileQuietly(`${dbPath}-wal`);
    removeFileQuietly(`${dbPath}-shm`);
    if (process.platform !== 'win32') {
      try {
        chmodSync(dbPath, 0o600);
      } catch {}
    }
  } catch (error) {
    removeFileQuietly(restoreStaging);
    return {
      recoveryStatus: 'failed',
      safeToContinueWrites: false,
      backupRetained: existsSync(backupPath),
      detail: `Failed to swap verified backup into place: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  // 6. Verify restored live database before concluding recovery succeeded.
  const restoredInspection = inspectDatabaseReadOnly(dbPath, captureSnapshot);
  if (!restoredInspection.ok) {
    return {
      recoveryStatus: 'failed',
      safeToContinueWrites: false,
      backupRetained: existsSync(backupPath),
      detail: `Post-restore integrity verification failed: ${restoredInspection.reason}`,
    };
  }
  const restoredDiffs = diffCommitWatermarks(backupWatermark, restoredInspection.watermark, diffSnapshots);
  if (restoredDiffs.length > 0) {
    return {
      recoveryStatus: 'failed',
      safeToContinueWrites: false,
      backupRetained: existsSync(backupPath),
      detail: `Post-restore watermark mismatch: ${restoredDiffs.join('; ')}`,
    };
  }

  if (!keepBackup) {
    removeFileQuietly(backupPath);
  }
  return {
    recoveryStatus: 'restored',
    safeToContinueWrites: true,
    backupRetained: keepBackup,
    detail: 'Restored live ledger from verified consistent backup',
  };
}
