import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  ParsedConversationStep,
  ParsedExecutorMetadata,
  ParsedGenMetadata,
} from './types.js';
import { resetAndRegisterRemoteModelMetadata } from '../model-catalog.js';
import { DEFAULT_API_PRICES, type ApiPricingEntry } from '../pricing.js';
import { loadRawPricingTable } from '../usage-pricing.js';
import { runHudDbScanInWorker, runSummariesLookupInWorker } from '../sqlite-read.js';
import type { HudWorkerRawStepRow } from '../sqlite-worker.js';
import {
  EXACT_UUID_RE,
  parentReferences,
  parseStepMetadataBlob,
  parseLatestGenMetadataBlob,
  parseExecutorMetadataBlob,
  mergeExecutorMetadataHistory,
} from './step-parser.js';

export const MAX_CACHED_CONVERSATIONS = 128;
export const MAX_TERMINAL_CHILD_CACHE_ENTRIES = 512;
export const ACTIVE_DB_RECENCY_MS = 60 * 60 * 1000;
export const ACTIVE_WAL_FORCE_RECHECK_MS = 500;
export const PRICING_STAT_TTL_MS = 3_000;
export const TERMINAL_CHILD_STAT_THROTTLE_MS = 10_000;
export const MAX_BUILT_METRICS_CACHE_ENTRIES = 32;
export const SQLITE_WAL_INDEX_VERSION = 3_007_000;
export const INLINE_BLOB_LIMIT_BYTES = 65_536;

export interface CachedConversationState {
  fileId: string;
  mtimeMs: number;
  size: number;
  walMtimeMs: number;
  walSize: number;
  shmMtimeMs: number;
  shmCtimeMs: number;
  shmHeaderHex?: string | null;
  lastScannedAtMs: number;
  lastTerminalStatCheckMs?: number;
  lastStepIdx: number;
  lastGenIdx: number;
  parentMetaDigest: string;
  executorMetaDigest: string;
  executorMetadata?: ParsedExecutorMetadata;
  executorHistoryMaxIdx?: number;
  stepPrefixCutoffIdx: number;
  stepPrefixDigest: string;
  genDigest: string;
  genPrefixCutoffIdx: number;
  genPrefixDigest: string;
  observedAt: number;
  lastSuccessAt: number;
  fromErrorFallback?: boolean;
  parentMetaReadError?: boolean;
  hasDataColumn?: boolean;
  hasRenderInfoColumn?: boolean;
  hasStepPayloadColumn?: boolean;
  hasTrajectoryMeta?: boolean;
  hasParentMetadataBlob?: boolean;
  trajectoryId?: string;
  trajectoryType?: number;
  forkStepIndex?: number;
  forkParentCascadeId?: string;
  referencedUuidsInMetaBlob: Set<string>;
  rawSteps: ParsedConversationStep[];
  steps: ParsedConversationStep[];
  childConversationIds: Set<string>;
  verifiedSniffedChildren: Set<string>;
  genMetadata?: ParsedGenMetadata;
  generations: Map<number, ParsedGenMetadata>;
  unmatchedUsageGenerations: Array<{
    generation: ParsedGenMetadata;
    timestampSeconds: number | null;
  }>;
  isCompactTerminalChild?: boolean;
}

export interface SummariesCacheEntry {
  sig: string;
  childIds: string[];
  terminalChildIds: string[];
  runningChildIds: string[];
  selfRunning: boolean;
}

export interface VerifiedSniffRecord {
  fileId: string;
  stepCount: number;
  children: Set<string>;
}

export type GenerationLinkerFn = (params: {
  baseSteps: ParsedConversationStep[];
  sortedGenerations: Array<[number, ParsedGenMetadata]>;
  mode: 'local';
}) => {
  genMetadata?: ParsedGenMetadata;
  unmatchedUsageGenerations: Array<{
    generation: ParsedGenMetadata;
    timestampSeconds: number | null;
  }>;
};

export interface PricingTableLoaderHost {
  readonly remotePricingCachePath: string | null;
  readonly pricingCachePath: string | null;
  readonly pricingGeneration: number;
  cachedPricingTable: { key: string; table: Record<string, ApiPricingEntry>; checkedAtMs: number } | null;
  pricingResolveInFlight: Promise<Record<string, ApiPricingEntry>> | null;
  hasLoadedRemotePricing: boolean;
}

export async function resolveEffectivePricingTableForHost(
  host: PricingTableLoaderHost
): Promise<Record<string, ApiPricingEntry>> {
  if (!host.remotePricingCachePath || !host.pricingCachePath) {
    return DEFAULT_API_PRICES;
  }
  const gen = host.pricingGeneration;
  const nowMs = Date.now();
  if (
    host.cachedPricingTable &&
    nowMs - host.cachedPricingTable.checkedAtMs < PRICING_STAT_TTL_MS
  ) {
    return host.cachedPricingTable.table;
  }
  return (host.pricingResolveInFlight ??= (async () => {
    try {
      const [remoteStat, customStat] = await Promise.all([
        lstat(host.remotePricingCachePath!).catch(() => null),
        lstat(host.pricingCachePath!).catch(() => null),
      ]);
      const checkedAtMs = Date.now();
      const key = `${remoteStat ? `${remoteStat.mtimeMs}:${remoteStat.size}` : 'none'}|${customStat ? `${customStat.mtimeMs}:${customStat.size}` : 'none'}`;
      if (key === 'none|none') {
        if (host.pricingGeneration === gen) {
          if (host.hasLoadedRemotePricing) {
            host.hasLoadedRemotePricing = false;
            resetAndRegisterRemoteModelMetadata({});
          }
          host.cachedPricingTable = { key, table: DEFAULT_API_PRICES, checkedAtMs };
        }
        return DEFAULT_API_PRICES;
      }
      if (host.pricingGeneration === gen && host.cachedPricingTable?.key === key) {
        host.cachedPricingTable.checkedAtMs = checkedAtMs;
        return host.cachedPricingTable.table;
      }
      const { billingPrices } = await loadRawPricingTable(host.remotePricingCachePath!, host.pricingCachePath!);
      if (host.pricingGeneration === gen) {
        host.hasLoadedRemotePricing = true;
        host.cachedPricingTable = { key, table: billingPrices, checkedAtMs };
      }
      return billingPrices;
    } catch {
      return DEFAULT_API_PRICES;
    } finally {
      if (host.pricingGeneration === gen) {
        host.pricingResolveInFlight = null;
      }
    }
  })());
}

export async function readSqliteWalIndexHeaderHex(shmPath: string): Promise<string | null> {
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(shmPath, 'r');
    const buf = Buffer.allocUnsafe(96);
    const { bytesRead } = await fh.read(buf, 0, 96, 0);
    if (bytesRead < 96) return null;
    const hdr1 = buf.subarray(0, 48);
    const hdr2 = buf.subarray(48, 96);
    // SQLite WAL 索引文件头部保存双份 48 字节 WalIndexHdr，两者一致才代表非撕裂的完整已提交头
    if (!hdr1.equals(hdr2)) return null;
    const vLe = hdr1.readUInt32LE(0);
    const vBe = hdr1.readUInt32BE(0);
    if (vLe !== SQLITE_WAL_INDEX_VERSION && vBe !== SQLITE_WAL_INDEX_VERSION) {
      return null;
    }
    return hdr1.toString('hex');
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

export interface SummariesLookupHost {
  readonly conversationsDir: string;
  readonly summariesDbPath: string;
  readonly cacheGeneration: number;
  readonly summariesChildCache: Map<string, SummariesCacheEntry>;
  summariesMissingUntilMs: number;
}

export async function lookupIndexedChildrenFromSummariesDbForHost(
  host: SummariesLookupHost,
  parentIds: string[],
  selfIds: string[] = []
): Promise<{
  available: boolean;
  childIds: Set<string>;
  terminalChildIds: Set<string>;
  runningChildIds: Set<string>;
  selfRunning: boolean;
}> {
  const cleanParents = [...new Set(parentIds.map(p => p.trim().toLowerCase()).filter(Boolean))].sort();
  const cleanSelf = [...new Set(selfIds.map(s => s.trim().toLowerCase()).filter(Boolean))].sort();
  const emptyRes = () => ({
    available: false,
    childIds: new Set<string>(),
    terminalChildIds: new Set<string>(),
    runningChildIds: new Set<string>(),
    selfRunning: false,
  });
  if (cleanParents.length === 0 && cleanSelf.length === 0) return emptyRes();
  const cacheGen = host.cacheGeneration;
  const now = Date.now();
  if (now < host.summariesMissingUntilMs) {
    return emptyRes();
  }
  let targetPath = host.summariesDbPath;
  let st = await lstat(targetPath).catch(() => null);
  if (!st || !st.isFile() || st.isSymbolicLink()) {
    const altPath = join(host.conversationsDir, 'conversation_summaries.db');
    st = await lstat(altPath).catch(() => null);
    if (!st || !st.isFile() || st.isSymbolicLink()) {
      if (host.cacheGeneration === cacheGen) {
        host.summariesMissingUntilMs = now + 2000;
      }
      return emptyRes();
    }
    targetPath = altPath;
  }
  const walSt = await lstat(`${targetPath}-wal`).catch(() => null);
  const sig = `${targetPath}|${st.mtimeMs}:${st.size}:${walSt?.mtimeMs ?? 0}:${walSt?.size ?? 0}`;
  const cacheKey = `p:${cleanParents.join('|')}#s:${cleanSelf.join('|')}`;
  const cached = host.summariesChildCache.get(cacheKey);
  if (cached && cached.sig === sig) {
    return {
      available: true,
      childIds: new Set(cached.childIds),
      terminalChildIds: new Set(cached.terminalChildIds),
      runningChildIds: new Set(cached.runningChildIds),
      selfRunning: cached.selfRunning,
    };
  }
  const res = await runSummariesLookupInWorker({ dbPath: targetPath, parentIds: cleanParents, selfIds: cleanSelf });
  if (!res || !res.foundTable) {
    return emptyRes();
  }
  const terminalList = Array.isArray(res.terminalChildIds) ? res.terminalChildIds : [];
  const runningList = Array.isArray(res.runningChildIds) ? res.runningChildIds : [];
  const selfRunning = Boolean(res.selfRunning);
  if (host.cacheGeneration === cacheGen) {
    if (host.summariesChildCache.size >= MAX_CACHED_CONVERSATIONS && !host.summariesChildCache.has(cacheKey)) {
      const oldest = host.summariesChildCache.keys().next().value;
      if (oldest !== undefined) host.summariesChildCache.delete(oldest);
    }
    host.summariesChildCache.set(cacheKey, {
      sig,
      childIds: res.childIds,
      terminalChildIds: terminalList,
      runningChildIds: runningList,
      selfRunning,
    });
  }
  return {
    available: true,
    childIds: new Set(res.childIds),
    terminalChildIds: new Set(terminalList),
    runningChildIds: new Set(runningList),
    selfRunning,
  };
}

export interface DbStateLoaderHost {
  readonly cacheGeneration: number;
  readonly cache: Map<string, CachedConversationState>;
  readonly terminalChildCache: Map<string, CachedConversationState>;
  readonly verifiedSniffedChildrenByDb: Map<string, VerifiedSniffRecord>;
  setCachedState(dbPath: string, state: CachedConversationState): void;
  setTerminalChildCache(dbPath: string, state: CachedConversationState): void;
  linkGenerations: GenerationLinkerFn;
}

export async function loadSingleDbStateForHost(
  host: DbStateLoaderHost,
  dbPath: string,
  selfConversationId: string,
  options?: { forceRescanIfWalActive?: boolean; allowTerminalStatThrottle?: boolean }
): Promise<CachedConversationState | null> {
  const cacheGen = host.cacheGeneration;
  let dbStat: { mtimeMs: number; size: number; fileId: string } | null = null;
  let walStat: { mtimeMs: number; size: number } | null = null;
  let shmStat: { mtimeMs: number; ctimeMs: number; size: number } | null = null;
  try {
    const [st, wst, sst] = await Promise.all([
      lstat(dbPath),
      lstat(`${dbPath}-wal`).catch(() => null),
      lstat(`${dbPath}-shm`).catch(() => null),
    ]);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    dbStat = { mtimeMs: st.mtimeMs, size: st.size, fileId: `${st.dev}:${st.ino}` };
    if (wst && wst.isFile() && !wst.isSymbolicLink()) {
      walStat = { mtimeMs: wst.mtimeMs, size: wst.size };
    }
    if (sst && sst.isFile() && !sst.isSymbolicLink()) {
      shmStat = { mtimeMs: sst.mtimeMs, ctimeMs: sst.ctimeMs, size: sst.size };
    }
  } catch {
    return null;
  }

  const cached = host.cache.get(dbPath) ?? host.terminalChildCache.get(dbPath);
  const existing = cached?.fileId === dbStat.fileId ? cached : undefined;
  const walMtimeMs = walStat?.mtimeMs ?? 0;
  const walSize = walStat?.size ?? 0;
  const shmMtimeMs = shmStat?.mtimeMs ?? 0;
  const shmCtimeMs = shmStat?.ctimeMs ?? 0;
  const nowBeforeCheck = Date.now();
  let shouldRecheckActiveWal = Boolean(
    options?.forceRescanIfWalActive &&
    walSize > 0 &&
    existing &&
    nowBeforeCheck - existing.lastScannedAtMs >= ACTIVE_WAL_FORCE_RECHECK_MS
  );
  const dbAndWalUnchanged = Boolean(
    existing &&
    !existing.fromErrorFallback &&
    existing.fileId === dbStat.fileId &&
    existing.mtimeMs === dbStat.mtimeMs &&
    existing.size === dbStat.size &&
    existing.walMtimeMs === walMtimeMs &&
    existing.walSize === walSize
  );
  // walSize === 0 时 WAL 无任何未提交帧，-shm 时间戳变动仅来自只读打开/锁管理，不应触发重扫；
  // walSize > 0 且 -shm 时间戳变化或进入活跃强制复查时，先校验 48 字节 WalIndexHdr：
  // 若校验头与上次扫描字节一致，证明上游零 WAL 帧提交，可 0.03ms 安全跳过 Worker 扫描并同步最新 -shm 时间戳。
  let shmStatChanged = Boolean(
    walSize > 0 &&
    existing &&
    (existing.shmMtimeMs !== shmMtimeMs || existing.shmCtimeMs !== shmCtimeMs)
  );
  let probedShmHeaderHex: string | null | undefined;
  if (
    dbAndWalUnchanged &&
    (shouldRecheckActiveWal || shmStatChanged) &&
    shmStat &&
    shmStat.size >= 96 &&
    existing?.shmHeaderHex
  ) {
    probedShmHeaderHex = await readSqliteWalIndexHeaderHex(`${dbPath}-shm`);
    if (probedShmHeaderHex && probedShmHeaderHex === existing.shmHeaderHex) {
      shouldRecheckActiveWal = false;
      shmStatChanged = false;
      existing.shmMtimeMs = shmMtimeMs;
      existing.shmCtimeMs = shmCtimeMs;
      existing.lastScannedAtMs = nowBeforeCheck;
    }
  }

  if (dbAndWalUnchanged && !shouldRecheckActiveWal && !shmStatChanged) {
    if (host.cacheGeneration === cacheGen) {
      if (existing!.isCompactTerminalChild) {
        existing!.lastTerminalStatCheckMs = nowBeforeCheck;
        host.setTerminalChildCache(dbPath, existing!);
      } else {
        host.setCachedState(dbPath, existing!);
      }
    }
    return existing!;
  }

  if (probedShmHeaderHex === undefined && walSize > 0 && shmStat && shmStat.size >= 96) {
    probedShmHeaderHex = await readSqliteWalIndexHeaderHex(`${dbPath}-shm`);
  }

  const canReuseIncremental = Boolean(
    existing && !existing.fromErrorFallback && !existing.isCompactTerminalChild
  );
  const prevStepPrefixCutoffIdx =
    canReuseIncremental && existing!.stepPrefixCutoffIdx >= 0
      ? existing!.stepPrefixCutoffIdx
      : undefined;
  const prevGenPrefixCutoffIdx =
    canReuseIncremental && existing!.genPrefixCutoffIdx >= 0
      ? existing!.genPrefixCutoffIdx
      : undefined;
  const scanParams = {
    dbPath,
    inlineBlobLimitBytes: INLINE_BLOB_LIMIT_BYTES,
    selfCascadeIdHint: EXACT_UUID_RE.test(selfConversationId)
      ? selfConversationId.toLowerCase()
      : undefined,
    knownColumns:
      existing &&
      existing.hasDataColumn !== undefined &&
      existing.hasRenderInfoColumn !== undefined &&
      existing.hasStepPayloadColumn !== undefined
        ? {
            hasDataColumn: existing.hasDataColumn,
            hasRenderInfoColumn: existing.hasRenderInfoColumn,
            hasStepPayloadColumn: existing.hasStepPayloadColumn,
          }
        : undefined,
    cachedTrajectoryId: existing?.trajectoryId,
    prevParentMetaDigest:
      canReuseIncremental && !existing!.parentMetaReadError && existing!.parentMetaDigest
        ? existing!.parentMetaDigest
        : undefined,
    prevExecutorMetaDigest:
      canReuseIncremental && existing!.executorMetaDigest
        ? existing!.executorMetaDigest
        : undefined,
    prevExecutorHistoryMaxIdx:
      canReuseIncremental &&
      existing!.executorMetadata &&
      (existing!.executorHistoryMaxIdx ?? -1) >= 0
        ? existing!.executorHistoryMaxIdx
        : undefined,
    prevStepPrefixCutoffIdx,
    prevStepPrefixDigest:
      prevStepPrefixCutoffIdx !== undefined ? existing!.stepPrefixDigest : undefined,
    prevGenDigest: canReuseIncremental ? existing!.genDigest : undefined,
    prevGenPrefixCutoffIdx,
    prevGenPrefixDigest:
      prevGenPrefixCutoffIdx !== undefined ? existing!.genPrefixDigest : undefined,
  };

  try {
    let workerRes: Awaited<ReturnType<typeof runHudDbScanInWorker>>;
    try {
      workerRes = await runHudDbScanInWorker(scanParams);
    } catch (firstErr) {
      const msg = (firstErr as Error)?.message ?? '';
      if (!/busy|locked|投影失败|工作线程|预算|projection|worker|budget|timeout|no such table|unable to open/i.test(msg)) {
        throw firstErr;
      }
      await new Promise(resolve => setTimeout(resolve, 60));
      workerRes = await runHudDbScanInWorker(scanParams);
    }

    const {
      hasDataColumn,
      hasRenderInfoColumn,
      hasStepPayloadColumn,
      hasTrajectoryMeta,
      hasParentMetadataBlob,
      parentMetaReadError,
      parentMetaUnchanged,
      parentMetaDigest,
      executorMetaUnchanged,
      executorMetaDigest,
      executorMetaBlob,
      executorMetaHistoryBlobs,
      executorMetaHistoryMaxIdx,
      executorMetaHistoryMode,
      trajectoryId,
      trajectoryType,
      forkStepIndex,
      forkParentCascadeId,
      metaBlobProjectedSlices,
      maxIdx,
      stepsMode,
      stepPrefixCutoffIdx,
      stepPrefixDigest,
      appendedSteps,
      genMode,
      lastGenIdx,
      genDigest,
      genPrefixCutoffIdx,
      genPrefixDigest,
      genBlobs,
    } = workerRes;

    const baseExecutorMetadata: ParsedExecutorMetadata | undefined =
      executorMetaUnchanged && existing
        ? existing.executorMetadata
        : executorMetaBlob && executorMetaBlob.byteLength > 0
        ? parseExecutorMetadataBlob(executorMetaBlob)
        : undefined;
    let executorMetadata: ParsedExecutorMetadata | undefined = baseExecutorMetadata;
    let nextExecutorHistoryMaxIdx: number | undefined = existing?.executorHistoryMaxIdx;
    if (executorMetaUnchanged) {
      nextExecutorHistoryMaxIdx = existing?.executorHistoryMaxIdx ?? -1;
    } else if (baseExecutorMetadata && executorMetaHistoryBlobs) {
      executorMetadata = mergeExecutorMetadataHistory(
        baseExecutorMetadata,
        executorMetaHistoryMode === 'append' ? existing?.executorMetadata : undefined,
        executorMetaHistoryBlobs.map((blob) => parseExecutorMetadataBlob(blob))
      );
      nextExecutorHistoryMaxIdx = executorMetaHistoryMaxIdx ?? -1;
    } else if (baseExecutorMetadata) {
      executorMetadata = mergeExecutorMetadataHistory(
        baseExecutorMetadata,
        existing?.executorMetadata,
        []
      );
      nextExecutorHistoryMaxIdx = existing?.executorHistoryMaxIdx ?? -1;
    }

    const selfLower = selfConversationId.toLowerCase();
    const selfTrajLower = trajectoryId?.toLowerCase() ?? '';
    const referencedUuidsInMetaBlob = new Set<string>(
      parentMetaReadError || (parentMetaUnchanged && existing)
        ? existing?.referencedUuidsInMetaBlob ?? []
        : []
    );
    if (!parentMetaReadError && !parentMetaUnchanged) {
      for (const slice of metaBlobProjectedSlices) {
        for (const u of parentReferences(slice)) {
          if (u === selfLower || (selfTrajLower && u === selfTrajLower)) continue;
          referencedUuidsInMetaBlob.add(u);
        }
      }
    }

    const childConversationIds = new Set<string>();

    const parseStepRow = (row: HudWorkerRawStepRow): ParsedConversationStep => {
      const extraList = [row.render_info, row.step_payload].filter(
        (b): b is Uint8Array => Boolean(b && b.length > 0)
      );
      const extraBlobs = extraList.length > 0 ? extraList : undefined;
      const parsed = parseStepMetadataBlob(
        Number(row.idx),
        Number(row.step_type),
        Number(row.status),
        row.metadata,
        row.data,
        extraBlobs
      );
      parsed.metadataByteLength = Number(row.metadata_len ?? 0);
      return parsed;
    };

    const rawSteps: ParsedConversationStep[] =
      stepsMode === 'append' && existing && prevStepPrefixCutoffIdx !== undefined
        ? existing.rawSteps.filter(s => s.idx < prevStepPrefixCutoffIdx)
        : [];
    for (const row of appendedSteps) {
      rawSteps.push(parseStepRow(row));
    }
    const baseSteps: ParsedConversationStep[] = rawSteps.map(s => ({
      ...s,
      ...(s.childConversationIds ? { childConversationIds: [...s.childConversationIds] } : {}),
    }));
    let lastIdx = baseSteps.length > 0 ? baseSteps[baseSteps.length - 1]!.idx : -1;
    if (maxIdx > lastIdx) {
      lastIdx = maxIdx;
    }

    let generations: Map<number, ParsedGenMetadata>;
    if (genMode === 'unchanged' && existing) {
      generations = existing.generations;
    } else if (genMode === 'append' && existing && prevGenPrefixCutoffIdx !== undefined) {
      generations = new Map<number, ParsedGenMetadata>();
      for (const [k, v] of existing.generations) {
        if (k < prevGenPrefixCutoffIdx) generations.set(k, v);
      }
      for (const item of genBlobs) {
        generations.set(item.idx, parseLatestGenMetadataBlob(item.data));
      }
    } else {
      generations = new Map<number, ParsedGenMetadata>();
      for (const item of genBlobs) {
        generations.set(item.idx, parseLatestGenMetadataBlob(item.data));
      }
    }

    const sortedGenerations = [...generations.entries()].sort((a, b) => a[0] - b[0]);
    const { genMetadata, unmatchedUsageGenerations } = host.linkGenerations({
      baseSteps,
      sortedGenerations,
      mode: 'local',
    });
    for (const step of baseSteps) {
      for (const childId of step.childConversationIds ?? []) {
        if (childId !== selfLower && childId !== selfTrajLower) childConversationIds.add(childId);
      }
    }

    const persistedSniff = host.verifiedSniffedChildrenByDb.get(dbPath);
    const timelineShrunk =
      (existing && baseSteps.length < existing.steps.length) ||
      (persistedSniff && (persistedSniff.fileId !== dbStat.fileId || baseSteps.length < persistedSniff.stepCount));
    const verifiedSniffedChildren = new Set<string>(
      timelineShrunk ? [] : (persistedSniff?.children ?? existing?.verifiedSniffedChildren ?? [])
    );
    if (host.cacheGeneration === cacheGen) {
      if (timelineShrunk) {
        host.verifiedSniffedChildrenByDb.delete(dbPath);
      } else if (persistedSniff) {
        persistedSniff.stepCount = Math.max(persistedSniff.stepCount, baseSteps.length);
      }
    }

    // SQLite WAL 模式下只读打开并关闭库本身可能刷新 -shm 的 mtime/ctime；
    // 仅当扫描前后双份 WalIndexHdr 完全一致（证明无并发 WAL 新提交）时才同步 postShmStat，
    // 绝不用新头覆盖扫描前快照头，避免 TOCTOU 竞态吞掉并发提交。
    let finalShmMtimeMs = shmMtimeMs;
    let finalShmCtimeMs = shmCtimeMs;
    const finalShmHeaderHex = probedShmHeaderHex ?? null;
    const postShmStat = await lstat(`${dbPath}-shm`).catch(() => null);
    if (postShmStat && postShmStat.isFile() && !postShmStat.isSymbolicLink()) {
      if (walSize === 0) {
        finalShmMtimeMs = postShmStat.mtimeMs;
        finalShmCtimeMs = postShmStat.ctimeMs;
      } else if (probedShmHeaderHex && postShmStat.size >= 96) {
        const postHeader = await readSqliteWalIndexHeaderHex(`${dbPath}-shm`);
        if (postHeader && postHeader === probedShmHeaderHex) {
          finalShmMtimeMs = postShmStat.mtimeMs;
          finalShmCtimeMs = postShmStat.ctimeMs;
        }
      }
    }

    const nowMs = Date.now();
    const observedAt = Math.max(Math.round(dbStat.mtimeMs), Math.round(walMtimeMs)) || nowMs;
    const nextState: CachedConversationState = {
      fileId: dbStat.fileId,
      mtimeMs: dbStat.mtimeMs,
      size: dbStat.size,
      walMtimeMs,
      walSize,
      shmMtimeMs: finalShmMtimeMs,
      shmCtimeMs: finalShmCtimeMs,
      shmHeaderHex: finalShmHeaderHex,
      lastScannedAtMs: nowMs,
      lastStepIdx: lastIdx,
      lastGenIdx,
      parentMetaDigest: parentMetaReadError ? existing?.parentMetaDigest ?? '' : parentMetaDigest,
      executorMetaDigest: executorMetaDigest ?? '',
      executorMetadata,
      executorHistoryMaxIdx: nextExecutorHistoryMaxIdx,
      stepPrefixCutoffIdx,
      stepPrefixDigest,
      genDigest,
      genPrefixCutoffIdx,
      genPrefixDigest,
      observedAt,
      lastSuccessAt: nowMs,
      fromErrorFallback: false,
      parentMetaReadError,
      hasDataColumn,
      hasRenderInfoColumn,
      hasStepPayloadColumn,
      hasTrajectoryMeta,
      hasParentMetadataBlob,
      trajectoryId,
      trajectoryType,
      forkStepIndex,
      forkParentCascadeId,
      referencedUuidsInMetaBlob,
      rawSteps,
      steps: baseSteps,
      childConversationIds,
      verifiedSniffedChildren,
      genMetadata,
      generations,
      unmatchedUsageGenerations,
    };
    if (host.cacheGeneration === cacheGen) {
      host.setCachedState(dbPath, nextState);
    }
    return nextState;
  } catch {
    if (existing) {
      return { ...existing, fromErrorFallback: true };
    }
    return null;
  }
}
