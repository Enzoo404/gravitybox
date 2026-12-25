import { createHash } from 'node:crypto';
import { lstat, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DEFAULT_API_PRICES, computeActivePricingWindowSignature } from '../pricing.js';
import type { UsageManagerHost } from './manager-types.js';
import { loadRawPricingTable } from './pricing-local.js';

/** Maximum window for zero-worker disk-fingerprint reuse (kept strictly below the 600s SQLite snapshot_pins TTL). */
export const SUMMARY_DISK_REUSE_WINDOW_MS = 480_000;

/**
 * Lightweight main-thread content sample (<128B) to defeat Windows NTFS 15.625ms mtime tick
 * collisions when two equal-size writes occur within the same clock tick:
 * - SQLite header bytes [0..100) include `file_change_counter` (bytes 24..27) and `version_valid_for` (92..95).
 * - WAL & JSON files sample first 64B + last 64B (covering WAL salt/frame checksums & trailing entries).
 */
async function sampleContentTag(filePath: string, size: bigint): Promise<string> {
  if (size <= 0n) return '0';
  const totalBytes = Number(size > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : size);
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(filePath, 'r');
    const hash = createHash('sha256');
    const headLen = Math.min(100, totalBytes);
    const headBuf = Buffer.allocUnsafe(headLen);
    const headRes = await fh.read(headBuf, 0, headLen, 0);
    if (headRes.bytesRead > 0) hash.update(headBuf.subarray(0, headRes.bytesRead));
    if (totalBytes > 100) {
      const tailLen = Math.min(64, totalBytes - headLen);
      const tailBuf = Buffer.allocUnsafe(tailLen);
      const tailRes = await fh.read(tailBuf, 0, tailLen, totalBytes - tailLen);
      if (tailRes.bytesRead > 0) hash.update(tailBuf.subarray(0, tailRes.bytesRead));
    }
    return hash.digest('hex').slice(0, 16);
  } catch {
    return 'unreadable';
  } finally {
    await fh?.close().catch(() => {});
  }
}

async function statToken(filePath: string): Promise<string> {
  try {
    const st = await lstat(filePath, { bigint: true });
    const contentTag = st.isFile() ? await sampleContentTag(filePath, st.size) : 'nonfile';
    return `${st.dev}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}:${st.size}:${contentTag}`;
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
    const contentTag = st.isFile() ? await sampleContentTag(filePath, st.size) : 'nonfile';
    return `${st.dev}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}:${st.size}:${contentTag}`;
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
  nowSec = Math.floor(Date.now() / 1000),
): Promise<string> {
  const sortedPaths = [...dbPaths].sort();
  const fallbackStateDir = dirname(host.ledger.path);
  const remotePricingPath = host.remotePricingCachePath || join(fallbackStateDir, 'remote_pricing.json');
  const customPricingPath = host.pricingCachePath || join(fallbackStateDir, 'pricing.json');
  const [ledgerStat, ledgerWalStat, archivedStat, rateLocksStat, remotePricingStat, customPricingStat, rawPricingResult] =
    await Promise.all([
      statToken(host.ledger.path),
      walStatToken(`${host.ledger.path}-wal`),
      statToken(host.archivedEventsPath),
      statToken(host.rateLocksPath),
      statToken(remotePricingPath),
      statToken(customPricingPath),
      loadRawPricingTable(remotePricingPath, customPricingPath).catch(() => null),
    ]);
  const pricingWindowSig = computeActivePricingWindowSignature(
    rawPricingResult?.billingPrices ?? DEFAULT_API_PRICES,
    nowSec,
  );

  const hash = createHash('sha256');
  hash.update(`cal=${host.calendarKey()}|ep=${mappingEpoch}|rem=${host.remoteSyncRevision}`);
  hash.update(`|prc=${host.getPricingRevision()}|pwin=${pricingWindowSig}|rl=${host.rateLocksRevision}|env=${host.onlineRemoteEnvSig}`);
  hash.update(`|discErr=${host.discoveryErrors.length}|archUnavail=${host.archivedUnavailable ? 1 : 0}`);
  hash.update(
    `|ledger=${ledgerStat}|wal=${ledgerWalStat}|arch=${archivedStat}|locks=${rateLocksStat}|rprc=${remotePricingStat}|cprc=${customPricingStat}`,
  );
  const knownAccSig = host.knownAccounts
    .map((a) => `${a.id}:${a.email.toLowerCase()}:${a.name ?? ''}`)
    .sort()
    .join(',');
  hash.update(`|acc=${knownAccSig}`);
  hash.update(`|dbs=${sortedPaths.length}`);

  for (const dbPath of sortedPaths) {
    const stat = host.discoveredStats.get(dbPath);
    if (stat) {
      const safeSize = Number.isFinite(stat.size) && stat.size > 0 ? BigInt(Math.trunc(stat.size)) : 0n;
      const safeWalSize = Number.isFinite(stat.walSize) && stat.walSize > 0 ? BigInt(Math.trunc(stat.walSize)) : 0n;
      const [dbContentTag, walContentTag] = await Promise.all([
        sampleContentTag(dbPath, safeSize),
        safeWalSize > 0n ? sampleContentTag(`${dbPath}-wal`, safeWalSize) : Promise.resolve(''),
      ]);
      const walPart = stat.walSize > 0 ? `${stat.walMtimeMs}:${stat.walSize}:${walContentTag}` : 'empty';
      hash.update(`|${dbPath}=${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.size}:${dbContentTag}:${walPart}`);
    } else {
      const [dbTok, walTok] = await Promise.all([statToken(dbPath), walStatToken(`${dbPath}-wal`)]);
      hash.update(`|${dbPath}=${dbTok}:${walTok}`);
    }
  }
  return hash.digest('hex');
}
