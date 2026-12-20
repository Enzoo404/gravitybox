import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  statfsSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { warnThrottled } from '../diag-log.js';
import {
  type LedgerVerificationSnapshot,
  removeFileQuietly,
  verifyDatabaseIntegrity,
} from './ledger-compact-backup.js';
import { copyV2DataIntoV3Stage } from './ledger-migrate-v3-copy.js';
import {
  captureParityFingerprint,
  captureUnifiedVerificationSnapshot,
  diffParityFingerprints,
  hasPendingAppUpdateTransaction,
  isValidParityFingerprint,
  type ParityFingerprint,
  validateV2SourceForMigration,
} from './ledger-migrate-v3-verify.js';
import {
  createV3BaseTables,
  getLedgerUserVersion,
  hasV3EventsTable,
  LEDGER_SCHEMA_VERSION_V2,
  LEDGER_SCHEMA_VERSION_V3,
} from './ledger-schema-v3.js';

export { captureUnifiedVerificationSnapshot, hasPendingAppUpdateTransaction };

export interface LedgerV3MigrationResult {
  migrated: boolean;
  alreadyV3: boolean;
  recoveredFromJournal: boolean;
  bytesBefore: number;
  bytesAfter: number;
  durationMs: number;
  before: LedgerVerificationSnapshot | null;
  after: LedgerVerificationSnapshot | null;
  diagnostics?: string[];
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

interface SwapJournalPayload {
  version?: number;
  dbPath?: string;
  backupPath?: string;
  stagePath?: string;
  sourceInstanceId?: string | null;
  expectedFingerprint?: ParityFingerprint;
  createdAt: number;
}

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

export function hasPendingV3MigrationArtifacts(dbPath: string): boolean {
  const { backupPath, journalPath } = getV3MigrationPaths(dbPath);
  if (existsSync(journalPath)) return true;
  if (!existsSync(dbPath) && existsSync(backupPath)) return true;
  return false;
}

function isSymlinkPath(targetPath: string): boolean {
  try {
    return lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function assertNotSymlinkPath(targetPath: string, label: string): void {
  if (isSymlinkPath(targetPath)) {
    throw new Error(`Refusing ledger migration operation on symbolic link (${label}): ${targetPath}`);
  }
}

function removeDbWithSidecars(targetPath: string): void {
  if (isSymlinkPath(targetPath)) return;
  removeFileQuietly(targetPath);
  if (!isSymlinkPath(`${targetPath}-wal`)) removeFileQuietly(`${targetPath}-wal`);
  if (!isSymlinkPath(`${targetPath}-shm`)) removeFileQuietly(`${targetPath}-shm`);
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

function fsyncFileBestEffort(filePath: string): void {
  let fd: number | null = null;
  try {
    try {
      // Windows FlushFileBuffers requires write access ('r+'); fall back to 'r' for read-only POSIX files.
      fd = openSync(filePath, 'r+');
    } catch (openErr) {
      const openCode = (openErr as NodeJS.ErrnoException | undefined)?.code;
      if (process.platform === 'win32' || (openCode !== 'EACCES' && openCode !== 'EROFS' && openCode !== 'EPERM')) {
        throw openErr;
      }
      fd = openSync(filePath, 'r');
    }
    fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'EINVAL' && code !== 'ENOTSUP' && code !== 'EBADF' && code !== 'EPERM' && code !== 'EACCES') {
      throw error;
    }
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function fsyncDirBestEffort(dirPath: string): void {
  if (process.platform === 'win32') return;
  let fd: number | null = null;
  try {
    fd = openSync(dirPath, 'r');
    fsyncSync(fd);
  } catch {
    // Some filesystems do not support fsync on directories (EINVAL/ENOTSUP)
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function unlinkSyncWithRetry(targetPath: string): void {
  if (!existsSync(targetPath) || isSymlinkPath(targetPath)) return;
  const maxAttempts = process.platform === 'win32' ? 8 : 3;
  let lastError: unknown = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      unlinkSync(targetPath);
      return;
    } catch (error) {
      lastError = error;
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') return;
      if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES') {
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
    }
  }
  if (existsSync(targetPath)) {
    throw lastError ?? new Error(`Failed to unlink sidecar file: ${targetPath}`);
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

function probeDbHealthyV2(filePath: string): boolean {
  if (!existsSync(filePath) || isSymlinkPath(filePath)) return false;
  let conn: DatabaseSync | null = null;
  try {
    conn = new DatabaseSync(filePath, { readOnly: true });
    if (getLedgerUserVersion(conn) !== LEDGER_SCHEMA_VERSION_V2) return false;
    const quick = conn.prepare('PRAGMA quick_check(1)').get() as { quick_check?: unknown } | undefined;
    return String(quick?.quick_check ?? '') === 'ok';
  } catch {
    return false;
  } finally {
    try {
      conn?.close();
    } catch {}
  }
}

function readFingerprintFromReadOnlyDb(filePath: string, expectedVersion: number): ParityFingerprint | null {
  if (!existsSync(filePath) || isSymlinkPath(filePath)) return null;
  let conn: DatabaseSync | null = null;
  try {
    conn = new DatabaseSync(filePath, { readOnly: true });
    if (getLedgerUserVersion(conn) !== expectedVersion) return null;
    if (expectedVersion === LEDGER_SCHEMA_VERSION_V3) {
      if (!hasV3EventsTable(conn)) return null;
      if (!verifyDatabaseIntegrity(conn).ok) return null;
    } else {
      const quick = conn.prepare('PRAGMA quick_check(1)').get() as { quick_check?: unknown } | undefined;
      if (String(quick?.quick_check ?? '') !== 'ok') return null;
    }
    return captureParityFingerprint(conn);
  } catch {
    return null;
  } finally {
    try {
      conn?.close();
    } catch {}
  }
}

function verifyV3CandidateMatchesBaseline(
  candidatePath: string,
  expectedFromJournal: ParityFingerprint | null,
  localBackupPath: string,
): boolean {
  const candidateFp = readFingerprintFromReadOnlyDb(candidatePath, LEDGER_SCHEMA_VERSION_V3);
  if (!candidateFp) return false;

  const hasLocalBackup = existsSync(localBackupPath);
  if (hasLocalBackup) {
    const backupFp = readFingerprintFromReadOnlyDb(localBackupPath, LEDGER_SCHEMA_VERSION_V2);
    if (!backupFp) {
      // Backup exists on disk but cannot be verified as intact v2 — refuse to declare candidate verified & delete backup.
      return false;
    }
    if (expectedFromJournal && diffParityFingerprints(expectedFromJournal, backupFp).length > 0) {
      return false;
    }
    return diffParityFingerprints(backupFp, candidateFp).length === 0;
  }

  if (!expectedFromJournal) {
    // Neither an intact local v2 backup nor a valid expected business fingerprint is available.
    return false;
  }
  return diffParityFingerprints(expectedFromJournal, candidateFp).length === 0;
}

/**
 * Recovers from a crash that occurred during the two-step rename swap of a v2 -> v3 migration,
 * and cleans up any orphaned `.v3-stage.tmp` files.
 *
 * Security & data-integrity invariants:
 * - Caller MUST hold the cross-process ledger lease (`dbPath + '.lock'`).
 * - Always derives fixed sibling paths from `dbPath`; NEVER deletes or renames paths read from journal JSON.
 * - Rejects symbolic links and stale journals copied from another directory.
 * - Never deletes `backupPath` unless the live v3 DB matches the full business fingerprint of the source v2 DB.
 */
export function recoverInterruptedV3MigrationIfNeeded(dbPath: string): boolean {
  const { stagePath, backupPath, journalPath } = getV3MigrationPaths(dbPath);
  assertNotSymlinkPath(dbPath, 'dbPath');
  assertNotSymlinkPath(stagePath, 'stagePath');
  assertNotSymlinkPath(backupPath, 'backupPath');
  assertNotSymlinkPath(journalPath, 'journalPath');

  if (!existsSync(journalPath)) {
    // If primary is missing while a healthy sibling v2 backup remains, restore it immediately.
    if (!existsSync(dbPath) && existsSync(backupPath) && probeDbHealthyV2(backupPath)) {
      removeFileQuietly(`${dbPath}-wal`);
      removeFileQuietly(`${dbPath}-shm`);
      renameSyncWithRetry(backupPath, dbPath);
      removeDbWithSidecars(stagePath);
      return true;
    }
    if (existsSync(stagePath)) {
      removeDbWithSidecars(stagePath);
    }
    return false;
  }

  const resolvedDb = resolve(dbPath);
  const resolvedBackup = resolve(backupPath);
  const resolvedStage = resolve(stagePath);

  let journalExpectedFp: ParityFingerprint | null = null;
  let journalPathMismatch = false;
  try {
    const parsed = JSON.parse(readFileSync(journalPath, 'utf8')) as Partial<SwapJournalPayload>;
    if (typeof parsed?.dbPath === 'string' && resolve(parsed.dbPath) !== resolvedDb) {
      journalPathMismatch = true;
    }
    if (typeof parsed?.backupPath === 'string' && resolve(parsed.backupPath) !== resolvedBackup) {
      journalPathMismatch = true;
    }
    if (typeof parsed?.stagePath === 'string' && resolve(parsed.stagePath) !== resolvedStage) {
      journalPathMismatch = true;
    }
    if (!journalPathMismatch && isValidParityFingerprint(parsed?.expectedFingerprint)) {
      journalExpectedFp = parsed.expectedFingerprint;
    }
  } catch {
    journalExpectedFp = null;
  }

  // If the journal came from another directory (e.g. copied state dir), never touch the external paths
  // and refuse to auto-delete local backup unless verified against local files.
  if (journalPathMismatch) {
    if (existsSync(dbPath) && !existsSync(backupPath)) {
      removeDbWithSidecars(stagePath);
      removeFileQuietly(journalPath);
      return false;
    }
    if (!existsSync(dbPath) && existsSync(backupPath) && probeDbHealthyV2(backupPath)) {
      removeFileQuietly(`${dbPath}-wal`);
      removeFileQuietly(`${dbPath}-shm`);
      renameSyncWithRetry(backupPath, dbPath);
      removeDbWithSidecars(stagePath);
      removeFileQuietly(journalPath);
      return true;
    }
    // Keep both dbPath and backupPath untouched when a relocated journal is ambiguous.
    return false;
  }

  if (existsSync(dbPath)) {
    // Case A: Crash happened after writing journal but before moving original v2 -> backupPath.
    if (!existsSync(backupPath) && probeDbHealthyV2(dbPath)) {
      removeDbWithSidecars(stagePath);
      removeFileQuietly(journalPath);
      return true;
    }
    // Case B: Live DB is v3 and matches the exact source business fingerprint -> safe to finalize & drop backup.
    if (verifyV3CandidateMatchesBaseline(dbPath, journalExpectedFp, backupPath)) {
      removeDbWithSidecars(backupPath);
      removeDbWithSidecars(stagePath);
      removeFileQuietly(journalPath);
      return true;
    }
    // Case C: Live DB failed parity/integrity (e.g. truncated/missing rows/tampered) -> roll back to intact local v2 backup.
    if (existsSync(backupPath) && probeDbHealthyV2(backupPath)) {
      removeDbWithSidecars(dbPath);
      renameSyncWithRetry(backupPath, dbPath);
      removeDbWithSidecars(stagePath);
      removeFileQuietly(journalPath);
      return true;
    }
    // Neither live DB nor local backup can be verified safely — preserve all files and refuse destructive cleanup.
    return false;
  }

  // Primary path missing because crash landed right after moving dbPath -> backupPath.
  if (existsSync(stagePath) && verifyV3CandidateMatchesBaseline(stagePath, journalExpectedFp, backupPath)) {
    removeFileQuietly(`${dbPath}-wal`);
    removeFileQuietly(`${dbPath}-shm`);
    renameSyncWithRetry(stagePath, dbPath);
    setPosixPrivateMode(dbPath);
    if (verifyV3CandidateMatchesBaseline(dbPath, journalExpectedFp, backupPath)) {
      removeDbWithSidecars(backupPath);
      removeFileQuietly(journalPath);
      return true;
    }
    removeDbWithSidecars(dbPath);
  }

  if (existsSync(backupPath) && probeDbHealthyV2(backupPath)) {
    removeFileQuietly(`${dbPath}-wal`);
    removeFileQuietly(`${dbPath}-shm`);
    renameSyncWithRetry(backupPath, dbPath);
    removeDbWithSidecars(stagePath);
    removeFileQuietly(journalPath);
    return true;
  }

  // Backup missing or unreadable — preserve remaining artifacts rather than deleting them blindly.
  return false;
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
 * (including deterministic row-level business digest) before swapping, persists the fingerprint
 * in the swap journal for crash recovery, re-verifies after atomic rename, and removes the
 * temporary v2 backup only after full verification passes.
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
  let diagnostics: string[] = [];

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

    // Acquire write lock on source while validating non-standard shapes, capturing parity fingerprint, and staging v3
    srcDb.exec('BEGIN IMMEDIATE;');
    diagnostics = validateV2SourceForMigration(srcDb);
    for (const notice of diagnostics) {
      warnThrottled('ledger-migrate', notice, undefined);
    }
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
    fsyncFileBestEffort(stagePath);

    // Release source lock, truncate WAL cleanly into main file, and verify zero uncheckpointed WAL frames before swap
    srcDb.exec('COMMIT; PRAGMA busy_timeout=500;');
    let walTruncatedCleanly = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const cp = srcDb.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as
          | { busy?: unknown; log?: unknown; checkpointed?: unknown }
          | undefined;
        const busy = Number(cp?.busy ?? 0);
        const logFrames = Number(cp?.log ?? 0);
        const checkpointed = Number(cp?.checkpointed ?? 0);
        if (busy === 0 && (logFrames <= 0 || logFrames === checkpointed)) {
          walTruncatedCleanly = true;
          break;
        }
      } catch {
        // Source may not be in WAL mode — verify on disk after close below
        walTruncatedCleanly = true;
        break;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30 * (attempt + 1));
    }
    srcDb.close();
    srcDb = null;

    if (!walTruncatedCleanly) {
      throw new Error('LEDGER_V3_MIGRATION_WAL_BUSY: source WAL could not be fully checkpointed before atomic swap');
    }
    const walPath = `${dbPath}-wal`;
    if (existsSync(walPath) && !isSymlinkPath(walPath)) {
      let walSize = 0;
      try {
        walSize = statSync(walPath).size;
      } catch {
        walSize = 0;
      }
      if (walSize > 0) {
        throw new Error(
          `LEDGER_V3_MIGRATION_WAL_NONEMPTY: refusing to swap while ${walSize}-byte unmerged WAL remains`,
        );
      }
    }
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
    version: 2,
    dbPath: resolve(dbPath),
    backupPath: resolve(backupPath),
    stagePath: resolve(stagePath),
    sourceInstanceId: beforeFp.instanceId,
    expectedFingerprint: beforeFp,
    createdAt: Date.now(),
  };
  writeFileSync(journalPath, JSON.stringify(journalPayload), { mode: 0o600, flush: true });
  fsyncDirBestEffort(dirname(dbPath));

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
    fsyncDirBestEffort(dirname(dbPath));
    options?.hooks?.afterSwapBeforeReopenVerify?.({ dbPath, backupPath });

    // Reopen fresh live DB to verify on-disk v3 integrity and full business parity before deleting temporary v2 backup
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
      ...(diagnostics.length > 0 ? { diagnostics } : {}),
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
