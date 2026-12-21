import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import type { UsageManagerHost } from './manager-types.js';

/** Maximum window for zero-worker disk-fingerprint reuse (kept strictly below the 600s SQLite snapshot_pins TTL). */
export const SUMMARY_DISK_REUSE_WINDOW_MS = 480_000;

async function statToken(filePath: string): Promise<string> {
  try {
    const st = await lstat(filePath, { bigint: true });
    return `${st.dev}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

/**
 * SQLite WAL stat token: a 0-byte `-wal` placeholder created by a read-only connection
 * carries zero uncommitted frames and is semantically identical to a missing `-wal`
 * (which SQLite unlinks once the pooled read connection closes). Real uncommitted writes
 * always produce `size > 0n`, and checkpoints mutate the main `.sqlite`/`.db` stat token.
 */
async function walStatToken(filePath: string): Promise<string> {
  try {
    const st = await lstat(filePath, { bigint: true });
    if (st.size === 0n) return 'empty';
    return `${st.dev}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}:${st.size}`;
  } catch {
    return 'empty';
  }
}

/**
 * Pure main-thread filesystem & state fingerprint for `TokenUsageSummary` reuse.
 * Allows `getUsageSummary(false)` to return immediately without respawning the idle
 * UsageLedger/SQLite workers whenever no local DB, WAL, ledger, archive, pricing,
 * account, or remote-sync state has changed.
 */
export async function computeSummaryDiskFingerprint(
  host: UsageManagerHost,
  dbPaths: readonly string[],
  mappingEpoch: number,
): Promise<string> {
  const sortedPaths = [...dbPaths].sort();
  const [ledgerStat, ledgerWalStat, archivedStat, rateLocksStat] = await Promise.all([
    statToken(host.ledger.path),
    walStatToken(`${host.ledger.path}-wal`),
    statToken(host.archivedEventsPath),
    statToken(host.rateLocksPath),
  ]);

  const hash = createHash('sha256');
  hash.update(`cal=${host.calendarKey()}|ep=${mappingEpoch}|rem=${host.remoteSyncRevision}`);
  hash.update(`|prc=${host.getPricingRevision()}|rl=${host.rateLocksRevision}|env=${host.onlineRemoteEnvSig}`);
  hash.update(`|discErr=${host.discoveryErrors.length}|archUnavail=${host.archivedUnavailable ? 1 : 0}`);
  hash.update(`|ledger=${ledgerStat}|wal=${ledgerWalStat}|arch=${archivedStat}|locks=${rateLocksStat}`);
  const knownAccSig = host.knownAccounts
    .map((a) => `${a.id}:${a.email.toLowerCase()}:${a.name ?? ''}`)
    .sort()
    .join(',');
  hash.update(`|acc=${knownAccSig}`);
  hash.update(`|dbs=${sortedPaths.length}`);

  for (const dbPath of sortedPaths) {
    const stat = host.discoveredStats.get(dbPath);
    if (stat) {
      const walPart = stat.walSize > 0 ? `${Math.trunc(stat.walMtimeMs)}:${stat.walSize}` : 'empty';
      hash.update(
        `|${dbPath}=${stat.dev}:${stat.ino}:${Math.trunc(stat.mtimeMs)}:${stat.size}:${walPart}`,
      );
    } else {
      const [dbTok, walTok] = await Promise.all([statToken(dbPath), walStatToken(`${dbPath}-wal`)]);
      hash.update(`|${dbPath}=${dbTok}:${walTok}`);
    }
  }
  return hash.digest('hex');
}
