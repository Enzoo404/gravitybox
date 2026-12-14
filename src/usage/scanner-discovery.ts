import { readdir, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { UsageDataDirectoryName } from '../application-target.js';
import type { runUsageDbScanInWorker } from '../sqlite-read.js';
import { ProtobufReader, skipProtobufField } from '../protobuf.js';
import type { LedgerEvent } from '../usage-ledger.js';
import type {
  FileCacheEntry,
  TokenUsageSummary,
} from '../usage-types.js';
import { bt } from '../i18n.js';

const MAX_DURATION_SECONDS = 86400;

/**
 * Parse a google.protobuf.Duration message (varint field 1 seconds + varint field 2 nanos)
 * bounded to [0, 86400] seconds; returns rounded positive seconds or undefined.
 */
export function parseProtobufDurationSeconds(buf: Buffer | Uint8Array | null | undefined): number | undefined {
  if (!buf || buf.length === 0) return undefined;
  const rawBuf = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  let offset = 0;
  let seconds = 0;
  let nanos = 0;
  while (offset < rawBuf.length) {
    const tagRes = ProtobufReader.readVarint(rawBuf, offset);
    if (!tagRes) return undefined;
    const [tag, afterTag] = tagRes;
    if (!Number.isSafeInteger(tag) || tag < 8 || tag > 0xffffffff) return undefined;
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x07;
    if (wireType === 0) {
      const valRes = ProtobufReader.readVarint(rawBuf, afterTag);
      if (!valRes) return undefined;
      const [val, nextOffset] = valRes;
      if (fieldNum === 1) seconds = val;
      else if (fieldNum === 2) nanos = val;
      offset = nextOffset;
    } else {
      const cursor = { pos: afterTag };
      if (!skipProtobufField(rawBuf, cursor, wireType)) return undefined;
      offset = cursor.pos;
    }
  }
  if (!Number.isFinite(seconds) || !Number.isFinite(nanos) || seconds < 0 || nanos < 0 || nanos >= 1_000_000_000 || seconds > MAX_DURATION_SECONDS) {
    return undefined;
  }
  const total = seconds + nanos / 1e9;
  if (!Number.isFinite(total) || total <= 0 || total > MAX_DURATION_SECONDS) return undefined;
  return total;
}

export interface DiscoveredDbStat {
  dev: number;
  ino: number;
  birthtimeMs: number;
  mtimeMs: number;
  size: number;
  walMtimeMs: number;
  walSize: number;
  at: number;
}

export type UsageWorkerScanner = (
  req: { dbPath: string },
  signal?: AbortSignal
) => Promise<
  Awaited<ReturnType<typeof runUsageDbScanInWorker>> & {
    trajectoryType?: number;
    forkStepIndex?: number;
    forkParentCascadeId?: string;
  }
>;

export interface LocalSourceFingerprint {
  sourceId: string;
  mtimeMs: number;
  size: number;
  walMtimeMs: number;
  walSize: number;
  projectionVersion: number;
}

export interface UsageScanContext {
  discoveredStats: Map<string, DiscoveredDbStat>;
  fileCache: Map<string, FileCacheEntry>;
  setFileCacheEntry: (dbPath: string, entry: FileCacheEntry) => void;
  markFileCacheDirty: () => void;
  lookupObservedContext: (timestampSec: number) => { id?: string; email?: string; account_type: 'consumer' | 'enterprise_vertex' | 'unknown' } | null;
  loadUsageLedger: () => Promise<void>;
  upsertLedger: (event: LedgerEvent) => LedgerEvent | void;
  getLedgerEvent: (eventKey: string) => LedgerEvent | undefined;
  allowLedgerFlushedCacheHit?: (fingerprint: LocalSourceFingerprint) => boolean;
  scanDbWorker?: UsageWorkerScanner;
}

export interface StepLinkCandidate {
  timestamp: number;
  usage: Buffer | null;
  execution: Buffer | null;
}

interface TokenUsageTuple {
  input: number;
  output: number;
  cacheWrite: number;
  cached: number;
}

function extractTokenTuple(usage: Buffer | null): TokenUsageTuple | null {
  if (!usage || usage.length === 0) return null;
  const input = ProtobufReader.findVarint(usage, 2) ?? 0;
  const output = ProtobufReader.findVarint(usage, 3) ?? 0;
  const cacheWrite = ProtobufReader.findVarint(usage, 4) ?? 0;
  const cached = ProtobufReader.findVarint(usage, 5) ?? 0;
  if (
    !Number.isSafeInteger(input) || input < 0 ||
    !Number.isSafeInteger(output) || output < 0 ||
    !Number.isSafeInteger(cacheWrite) || cacheWrite < 0 ||
    !Number.isSafeInteger(cached) || cached < 0
  ) {
    return null;
  }
  return { input, output, cacheWrite, cached };
}

function tokenTuplesEqual(a: TokenUsageTuple | null, b: TokenUsageTuple | null): boolean {
  return Boolean(
    a && b &&
    a.input === b.input &&
    a.output === b.output &&
    a.cacheWrite === b.cacheWrite &&
    a.cached === b.cached
  );
}

/**
 * Resolve a generation timestamp from linked step metadata rows.
 * Primary: exact single-step execution + raw usage byte equality.
 * Secondary fallback: when linked contains extra non-matching/zero-timestamp steps or usage protobuf
 * adds new fields, match uniquely by executionId byte equality + token 4-tuple (f2/f3/f4/f5) equality.
 */
export function resolveLinkedStepTimestamp(
  linked: readonly StepLinkCandidate[],
  execution: Buffer | null,
  usage: Buffer | null
): number {
  if (!execution || !usage || linked.length === 0) return 0;
  if (
    linked.length === 1 &&
    linked[0]!.timestamp > 0 &&
    linked[0]!.execution?.equals(execution) &&
    linked[0]!.usage?.equals(usage)
  ) {
    return linked[0]!.timestamp;
  }
  // Multi-step exact match fallback (requires a single unambiguous valid step)
  const exactMatches = linked.filter(
    (step) => step.timestamp > 0 && step.execution?.equals(execution) && step.usage?.equals(usage)
  );
  if (exactMatches.length === 1) {
    return exactMatches[0]!.timestamp;
  }
  if (exactMatches.length > 1) {
    return 0;
  }
  // Protobuf field-evolution fallback: executionId + token 4-tuple (f2/f3/f4/f5) equality (single unambiguous valid step)
  const targetTuple = extractTokenTuple(usage);
  if (!targetTuple) return 0;
  const tupleMatches = linked.filter(
    (step) =>
      step.timestamp > 0 &&
      step.execution?.equals(execution) &&
      tokenTuplesEqual(extractTokenTuple(step.usage), targetTuple)
  );
  if (tupleMatches.length === 1) {
    return tupleMatches[0]!.timestamp;
  }
  return 0;
}

export async function discoverDatabaseFiles(
  geminiDir: string,
  dataDirectoryNames: readonly UsageDataDirectoryName[],
  discoveredStats: Map<string, DiscoveredDbStat>,
  maxFiles = Number.POSITIVE_INFINITY
): Promise<{
  paths: string[];
  errors: NonNullable<TokenUsageSummary['database_diagnostics']>;
  discoveredCount: number;
}> {
  const errors: NonNullable<TokenUsageSummary['database_diagnostics']> = [];
  const issue = (path: string, error: unknown) => errors.push({
    id: createHash('sha256').update(path).digest('hex').slice(0, 10),
    state: 'discovery_failed',
    category: (error as NodeJS.ErrnoException).code === 'EACCES' ? bt('scanner.err.access_denied') : bt('scanner.err.discovery_failed'),
  });
  const list: { path: string; mtime: number }[] = [];
  const now = Date.now();
  discoveredStats.clear();
  const allowedDirs = new Set<string>(dataDirectoryNames);
  try {
    const entries = await readdir(geminiDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !allowedDirs.has(entry.name)) continue;
      const convDir = join(geminiDir, entry.name, 'conversations');
      try {
        const convFiles = await readdir(convDir);
        const fileSet = new Set(convFiles);
        const dbFiles = convFiles.filter(f => f.endsWith('.db'));
        const batchSize = 32;
        for (let i = 0; i < dbFiles.length; i += batchSize) {
          const slice = dbFiles.slice(i, i + batchSize);
          await Promise.all(slice.map(async file => {
            const fullPath = join(convDir, file);
            try {
              const st = await lstat(fullPath);
              if (!st.isFile() || st.isSymbolicLink()) return;
              const wal = fileSet.has(file + '-wal') ? await lstat(fullPath + '-wal').catch(() => null) : null;
              const walMtimeMs = wal?.mtimeMs ?? 0;
              const walSize = wal?.size ?? 0;
              discoveredStats.set(fullPath, {
                dev: st.dev,
                ino: st.ino,
                birthtimeMs: st.birthtimeMs,
                mtimeMs: st.mtimeMs,
                size: st.size,
                walMtimeMs,
                walSize,
                at: now,
              });
              list.push({ path: fullPath, mtime: Math.max(st.mtimeMs, walMtimeMs) });
            } catch (error) { issue(fullPath, error); }
          }));
        }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') issue(convDir, error); }
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') issue(geminiDir, error); }

  // 检查归档库
  for (const dirName of dataDirectoryNames) {
    const archivePath = join(geminiDir, dirName, 'token_usage_archive.db');
    try {
      const st = await lstat(archivePath);
      if (st.isFile() && !st.isSymbolicLink()) {
        const wal = await lstat(archivePath + '-wal').catch(() => null);
        const walMtimeMs = wal?.mtimeMs ?? 0;
        const walSize = wal?.size ?? 0;
        discoveredStats.set(archivePath, {
          dev: st.dev,
          ino: st.ino,
          birthtimeMs: st.birthtimeMs,
          mtimeMs: st.mtimeMs,
          size: st.size,
          walMtimeMs,
          walSize,
          at: now,
        });
        list.push({ path: archivePath, mtime: Math.max(st.mtimeMs, walMtimeMs) });
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && (error as NodeJS.ErrnoException).code !== 'ENOTDIR') issue(archivePath, error); }
  }

  list.sort((a, b) => b.mtime - a.mtime);
  return { paths: list.slice(0, maxFiles).map(x => x.path), errors, discoveredCount: list.length };
}

export function isTransientSqliteReadError(message = ''): boolean {
  return /跨批读取期间变化|changed across batches|busy|locked|no such table|连接已关闭|connection closed|超出单批预算|exceeded batch budget|unable to open/i.test(message);
}

export async function isInitializingOrRemovedDb(dbPath: string, errorMessage = ''): Promise<boolean> {
  const stat = await lstat(dbPath).catch((err: NodeJS.ErrnoException) => (err?.code === 'ENOENT' ? null : undefined));
  if (stat === null) return true;
  if (stat && /no such table/i.test(errorMessage) && (stat.size <= 4096 || Date.now() - stat.mtimeMs < 60_000)) {
    return true;
  }
  return false;
}
