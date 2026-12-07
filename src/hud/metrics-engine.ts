import { lstat, open, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { bt, getActiveLocale } from '../i18n.js';
import type {
  ConversationHudMetrics,
  HudActivityPhase,
  HudDataAvailability,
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
  ACTIVE_STEP_STATUSES,
  RUNNING_SUBAGENT_STEP_STATUSES,
  TERMINAL_ABORTED_STEP_STATUSES,
} from './cortex-status.js';
import {
  EXACT_UUID_RE,
  TRANSPARENT_HANDOFF_STEP_TYPES,
  SUBAGENT_TOOL_NAMES,
  findLastSubstantiveStep,
  isWaitingSubagentToolName,
  parentReferences,
  parseStepMetadataBlob,
  parseLatestGenMetadataBlob,
  parseExecutorMetadataBlob,
  mergeExecutorMetadataHistory,
} from './step-parser.js';
import { buildConversationHudMetrics } from './metrics-builder.js';

export {
  formatTurnDurationCompact,
  parseProtobufTimestamp,
  parseModelUsageStatsField9,
  parseStepMetadataBlob,
  parseLatestGenMetadataBlob,
  parseExecutorMetadataBlob,
  mergeExecutorMetadataHistory,
  computeTps,
  formatCompactTokenNumber,
  formatThousandsTokens,
  formatDurationSeconds,
  formatTurnDurationCard,
  formatHudUsd,
} from './step-parser.js';
export {
  type ComputeHudMetricsInput,
  buildConversationHudMetrics,
} from './metrics-builder.js';

const MAX_CACHED_CONVERSATIONS = 128;
const MAX_TERMINAL_CHILD_CACHE_ENTRIES = 512;
const ACTIVE_DB_RECENCY_MS = 60 * 60 * 1000;
const ACTIVE_WAL_FORCE_RECHECK_MS = 500;
const PRICING_STAT_TTL_MS = 3_000;
const TERMINAL_CHILD_STAT_THROTTLE_MS = 10_000;
const MAX_BUILT_METRICS_CACHE_ENTRIES = 32;
const SQLITE_WAL_INDEX_VERSION = 3_007_000;
const INLINE_BLOB_LIMIT_BYTES = 65_536;

async function readSqliteWalIndexHeaderHex(shmPath: string): Promise<string | null> {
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

interface CachedConversationState {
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

/**
 * 零阻塞、单语句自动提交 (Auto-Commit) 会话指标采集引擎
 * 通过只读 Worker 线程池执行短生命周期查询，严禁显式 BEGIN 事务，每条语句结束释放读取状态，避免长期持有 WAL 快照
 */
export class ConversationMetricsEngine {
  private readonly conversationsDir: string;
  private readonly summariesDbPath: string;
  private readonly remotePricingCachePath: string | null;
  private readonly pricingCachePath: string | null;
  private cachedPricingTable: { key: string; table: Record<string, ApiPricingEntry>; checkedAtMs: number } | null = null;
  private pricingResolveInFlight: Promise<Record<string, ApiPricingEntry>> | null = null;
  private hasLoadedRemotePricing = false;
  private cacheGeneration = 0;
  private pricingGeneration = 0;
  private readonly builtMetricsCache = new Map<string, { sig: string; metrics: ConversationHudMetrics }>();
  private readonly cache = new Map<string, CachedConversationState>();
  private readonly terminalChildCache = new Map<string, CachedConversationState>();
  private readonly protectedMainDbPaths = new Map<string, number>();
  private readonly pendingReads = new Map<string, Promise<CachedConversationState | null>>();
  private readonly verifiedSniffedChildrenByDb = new Map<string, { fileId: string; stepCount: number; children: Set<string> }>();
  private readonly recentActiveChildUntilByDb = new Map<string, number>();
  private readonly coldSniffedByDb = new Map<string, { fileId: string; stepCount: number }>();
  private readonly rejectedSniffMtimeByKey = new Map<string, number>();
  private readonly summariesChildCache = new Map<string, { sig: string; childIds: string[]; terminalChildIds: string[]; runningChildIds: string[]; selfRunning: boolean }>();
  private summariesMissingUntilMs = 0;
  private sniffDirCache: { at: number; dirMtimeMs: number; allEntries: Array<{ id: string; mtimeMs: number }> } | null = null;
  private sniffDirListCache: { dirMtimeMs: number; dbEntries: Array<{ file: string; id: string }> } | null = null;
  private sniffInFlight: Promise<Array<{ id: string; mtimeMs: number }>> | null = null;

  constructor(options?: { geminiDir?: string; conversationsDir?: string; stateDir?: string }) {
    const baseGemini = options?.geminiDir ?? join(homedir(), '.gemini');
    this.conversationsDir =
      options?.conversationsDir ?? join(baseGemini, 'antigravity', 'conversations');
    this.summariesDbPath = join(dirname(this.conversationsDir), 'conversation_summaries.db');
    const cleanStateDir = typeof options?.stateDir === 'string' && options.stateDir.trim()
      ? options.stateDir.trim()
      : null;
    this.remotePricingCachePath = cleanStateDir ? join(cleanStateDir, 'remote_pricing.json') : null;
    this.pricingCachePath = cleanStateDir ? join(cleanStateDir, 'api_pricing.json') : null;
  }

  public invalidatePricingCache(): void {
    this.pricingGeneration++;
    this.cachedPricingTable = null;
    this.pricingResolveInFlight = null;
    this.builtMetricsCache.clear();
  }

  public invalidateBuiltMetricsCache(): void {
    this.builtMetricsCache.clear();
  }

  public getEffectivePricingTable(): Promise<Record<string, ApiPricingEntry>> {
    return this.resolveEffectivePricingTable();
  }

  private async resolveEffectivePricingTable(): Promise<Record<string, ApiPricingEntry>> {
    if (!this.remotePricingCachePath || !this.pricingCachePath) {
      return DEFAULT_API_PRICES;
    }
    const gen = this.pricingGeneration;
    const nowMs = Date.now();
    if (
      this.cachedPricingTable &&
      nowMs - this.cachedPricingTable.checkedAtMs < PRICING_STAT_TTL_MS
    ) {
      return this.cachedPricingTable.table;
    }
    return (this.pricingResolveInFlight ??= (async () => {
      try {
        const [remoteStat, customStat] = await Promise.all([
          lstat(this.remotePricingCachePath!).catch(() => null),
          lstat(this.pricingCachePath!).catch(() => null),
        ]);
        const checkedAtMs = Date.now();
        const key = `${remoteStat ? `${remoteStat.mtimeMs}:${remoteStat.size}` : 'none'}|${customStat ? `${customStat.mtimeMs}:${customStat.size}` : 'none'}`;
        if (key === 'none|none') {
          if (this.pricingGeneration === gen) {
            if (this.hasLoadedRemotePricing) {
              this.hasLoadedRemotePricing = false;
              resetAndRegisterRemoteModelMetadata({});
            }
            this.cachedPricingTable = { key, table: DEFAULT_API_PRICES, checkedAtMs };
          }
          return DEFAULT_API_PRICES;
        }
        if (this.pricingGeneration === gen && this.cachedPricingTable?.key === key) {
          this.cachedPricingTable.checkedAtMs = checkedAtMs;
          return this.cachedPricingTable.table;
        }
        const { billingPrices } = await loadRawPricingTable(this.remotePricingCachePath!, this.pricingCachePath!);
        if (this.pricingGeneration === gen) {
          this.hasLoadedRemotePricing = true;
          this.cachedPricingTable = { key, table: billingPrices, checkedAtMs };
        }
        return billingPrices;
      } catch {
        return DEFAULT_API_PRICES;
      } finally {
        if (this.pricingGeneration === gen) {
          this.pricingResolveInFlight = null;
        }
      }
    })());
  }

  public getConversationsDir(): string {
    return this.conversationsDir;
  }

  public resolveDbPath(conversationId: string): string {
    const cleanId = conversationId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanId) {
      throw new Error(bt('metrics.err.invalid_conversation_id'));
    }
    return join(this.conversationsDir, `${cleanId}.db`);
  }

  private async lookupIndexedChildrenFromSummariesDb(
    parentIds: string[],
    selfIds: string[] = []
  ): Promise<{ available: boolean; childIds: Set<string>; terminalChildIds: Set<string>; runningChildIds: Set<string>; selfRunning: boolean }> {
    const cleanParents = [...new Set(parentIds.map(p => p.trim().toLowerCase()).filter(Boolean))].sort();
    const cleanSelf = [...new Set(selfIds.map(s => s.trim().toLowerCase()).filter(Boolean))].sort();
    const emptyRes = () => ({ available: false, childIds: new Set<string>(), terminalChildIds: new Set<string>(), runningChildIds: new Set<string>(), selfRunning: false });
    if (cleanParents.length === 0 && cleanSelf.length === 0) return emptyRes();
    const cacheGen = this.cacheGeneration;
    const now = Date.now();
    if (now < this.summariesMissingUntilMs) {
      return emptyRes();
    }
    let targetPath = this.summariesDbPath;
    let st = await lstat(targetPath).catch(() => null);
    if (!st || !st.isFile() || st.isSymbolicLink()) {
      const altPath = join(this.conversationsDir, 'conversation_summaries.db');
      st = await lstat(altPath).catch(() => null);
      if (!st || !st.isFile() || st.isSymbolicLink()) {
        if (this.cacheGeneration === cacheGen) {
          this.summariesMissingUntilMs = now + 2000;
        }
        return emptyRes();
      }
      targetPath = altPath;
    }
    const walSt = await lstat(`${targetPath}-wal`).catch(() => null);
    const sig = `${targetPath}|${st.mtimeMs}:${st.size}:${walSt?.mtimeMs ?? 0}:${walSt?.size ?? 0}`;
    const cacheKey = `p:${cleanParents.join('|')}#s:${cleanSelf.join('|')}`;
    const cached = this.summariesChildCache.get(cacheKey);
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
    if (this.cacheGeneration === cacheGen) {
      if (this.summariesChildCache.size >= MAX_CACHED_CONVERSATIONS && !this.summariesChildCache.has(cacheKey)) {
        const oldest = this.summariesChildCache.keys().next().value;
        if (oldest !== undefined) this.summariesChildCache.delete(oldest);
      }
      this.summariesChildCache.set(cacheKey, { sig, childIds: res.childIds, terminalChildIds: terminalList, runningChildIds: runningList, selfRunning });
    }
    return {
      available: true,
      childIds: new Set(res.childIds),
      terminalChildIds: new Set(terminalList),
      runningChildIds: new Set(runningList),
      selfRunning,
    };
  }

  private setCachedState(dbPath: string, state: CachedConversationState): void {
    this.terminalChildCache.delete(dbPath);
    if (this.cache.has(dbPath)) {
      this.cache.delete(dbPath);
    }
    this.cache.set(dbPath, state);
    while (this.cache.size > MAX_CACHED_CONVERSATIONS) {
      let oldestKey: string | undefined;
      for (const candidateKey of this.cache.keys()) {
        if (candidateKey !== dbPath && !this.protectedMainDbPaths.has(candidateKey)) {
          oldestKey = candidateKey;
          break;
        }
      }
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
  }

  private setTerminalChildCache(dbPath: string, state: CachedConversationState): void {
    if (this.terminalChildCache.has(dbPath)) {
      this.terminalChildCache.delete(dbPath);
    }
    this.terminalChildCache.set(dbPath, state);
    while (this.terminalChildCache.size > MAX_TERMINAL_CHILD_CACHE_ENTRIES) {
      const oldestKey = this.terminalChildCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.terminalChildCache.delete(oldestKey);
    }
  }

  private demoteTerminalChildToCompactCache(dbPath: string, state: CachedConversationState): void {
    if (state.fromErrorFallback || this.protectedMainDbPaths.has(dbPath)) return;
    const compact: CachedConversationState = state.isCompactTerminalChild
      ? state
      : {
          ...state,
          rawSteps: [],
          generations: new Map(),
          stepPrefixCutoffIdx: -1,
          stepPrefixDigest: '',
          genPrefixCutoffIdx: -1,
          genPrefixDigest: '',
          isCompactTerminalChild: true,
        };
    this.cache.delete(dbPath);
    this.setTerminalChildCache(dbPath, compact);
  }

  private async readSingleDbState(
    dbPath: string,
    selfConversationId: string,
    options?: { forceRescanIfWalActive?: boolean; allowTerminalStatThrottle?: boolean }
  ): Promise<CachedConversationState | null> {
    if (options?.allowTerminalStatThrottle) {
      const termCached = this.terminalChildCache.get(dbPath);
      if (termCached && termCached.isCompactTerminalChild && !termCached.fromErrorFallback) {
        const nowMs = Date.now();
        const latestMtime = Math.max(termCached.mtimeMs, termCached.walMtimeMs);
        if (
          nowMs - latestMtime > ACTIVE_DB_RECENCY_MS &&
          nowMs - (termCached.lastTerminalStatCheckMs ?? termCached.lastScannedAtMs) < TERMINAL_CHILD_STAT_THROTTLE_MS
        ) {
          return termCached;
        }
      }
    }
    const pending = this.pendingReads.get(dbPath);
    if (pending) return pending;
    const operation = this.loadSingleDbState(dbPath, selfConversationId, options);
    this.pendingReads.set(dbPath, operation);
    try {
      return await operation;
    } finally {
      if (this.pendingReads.get(dbPath) === operation) this.pendingReads.delete(dbPath);
    }
  }

  private async loadSingleDbState(
    dbPath: string,
    selfConversationId: string,
    options?: { forceRescanIfWalActive?: boolean; allowTerminalStatThrottle?: boolean }
  ): Promise<CachedConversationState | null> {
    const cacheGen = this.cacheGeneration;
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

    const cached = this.cache.get(dbPath) ?? this.terminalChildCache.get(dbPath);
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
      if (this.cacheGeneration === cacheGen) {
        if (existing!.isCompactTerminalChild) {
          existing!.lastTerminalStatCheckMs = nowBeforeCheck;
          this.setTerminalChildCache(dbPath, existing!);
        } else {
          this.setCachedState(dbPath, existing!);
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

      const stepByIndex = new Map(baseSteps.map(step => [step.idx, step]));
      const sortedGenerations = [...generations.entries()].sort((a, b) => a[0] - b[0]);
      const claimedUsageStepIdxs = new Set<number>();
      const matchedGenIdxs = new Set<number>();
      const resolveCandidate15Steps = (generation: ParsedGenMetadata): ParsedConversationStep[] => {
        const fromIndices = [...new Set(generation.stepIndices ?? [])]
          .map(index => stepByIndex.get(index))
          .filter((step): step is ParsedConversationStep => step?.stepType === 15);
        if (fromIndices.length > 0) return fromIndices;
        if (generation.executionId && (!generation.stepIndices || generation.stepIndices.length === 0)) {
          return baseSteps.filter(step => step.stepType === 15 && step.executionId === generation.executionId);
        }
        return [];
      };

      const stripTimingFromGeneration = (gen: ParsedGenMetadata): ParsedGenMetadata => {
        const { timeToFirstTokenSeconds: _ttft, streamingDurationSeconds: _stream, ...rest } = gen;
        return rest;
      };
      const canAttachAuthoritativeTiming = (
        gen: ParsedGenMetadata,
        candidate15Count: number,
        step: ParsedConversationStep
      ): boolean =>
        candidate15Count === 1 &&
        Boolean(gen.executionId) &&
        Boolean(step.executionId) &&
        step.executionId === gen.executionId;

      // 第 1 遍：精确对齐 steps.metadata.field 9 与 gen_metadata.usage 一致的模型步（1:1 认领，防止同轮多次 API 调用被误吞）
      const attachCompactionStepModel = (generation: ParsedGenMetadata): void => {
        if (
          !(
            generation.responseModel ||
            generation.modelDisplayName ||
            generation.plannerModelName ||
            generation.modelEnum ||
            generation.maxContextTokens
          )
        ) {
          return;
        }
        const modelOnlyGen: ParsedGenMetadata = {
          ...(generation.responseModel ? { responseModel: generation.responseModel } : {}),
          ...(generation.modelDisplayName ? { modelDisplayName: generation.modelDisplayName } : {}),
          ...(generation.plannerModelName ? { plannerModelName: generation.plannerModelName } : {}),
          ...(generation.modelEnum ? { modelEnum: generation.modelEnum } : {}),
          ...(generation.planModelEnum ? { planModelEnum: generation.planModelEnum } : {}),
          ...(generation.executionModelEnum ? { executionModelEnum: generation.executionModelEnum } : {}),
          ...(generation.maxContextTokens ? { maxContextTokens: generation.maxContextTokens } : {}),
        };
        for (const stepIdx of new Set(generation.stepIndices ?? [])) {
          const cpStep = stepByIndex.get(stepIdx);
          if (
            cpStep &&
            cpStep.stepType === 23 &&
            !cpStep.generation &&
            (!generation.executionId || !cpStep.executionId || cpStep.executionId === generation.executionId)
          ) {
            cpStep.generation = modelOnlyGen;
          }
        }
      };

      for (const [genIdx, generation] of sortedGenerations) {
        const linked = resolveCandidate15Steps(generation);
        if (generation.usage) {
          const u = generation.usage;
          const uTotal = u.rawInputTokens + u.cachedReadTokens + u.cacheWriteTokens + u.outputTokens;
          if (uTotal > 0) {
            const exactMatch = linked.find(
              step =>
                !claimedUsageStepIdxs.has(step.idx) &&
                step.hasUsage &&
                (!generation.executionId || !step.executionId || step.executionId === generation.executionId) &&
                step.rawInputTokens === u.rawInputTokens &&
                step.outputTokens === u.outputTokens &&
                step.cachedReadTokens === u.cachedReadTokens &&
                step.cacheWriteTokens === u.cacheWriteTokens
            );
            if (exactMatch) {
              if (exactMatch.reasoningTokens === 0 && u.reasoningTokens > 0) {
                exactMatch.reasoningTokens = u.reasoningTokens;
              }
              if (exactMatch.candidateTokens === 0 && u.candidateTokens > 0) {
                exactMatch.candidateTokens = u.candidateTokens;
              }
              exactMatch.generation = canAttachAuthoritativeTiming(generation, linked.length, exactMatch)
                ? generation
                : stripTimingFromGeneration(generation);
              attachCompactionStepModel(generation);
              claimedUsageStepIdxs.add(exactMatch.idx);
              matchedGenIdxs.add(genIdx);
              continue;
            }
          }
        }
        const hasEstimatedTokensUsed =
          typeof generation.estimatedTokensUsed === 'number' &&
          Number.isFinite(generation.estimatedTokensUsed) &&
          generation.estimatedTokensUsed > 0;
        if (
          generation.responseModel ||
          generation.modelDisplayName ||
          generation.plannerModelName ||
          generation.modelEnum ||
          generation.planModelEnum ||
          generation.executionModelEnum ||
          generation.maxContextTokens ||
          hasEstimatedTokensUsed
        ) {
          const modelOnlyGen: ParsedGenMetadata = {
            ...(generation.responseModel ? { responseModel: generation.responseModel } : {}),
            ...(generation.modelDisplayName ? { modelDisplayName: generation.modelDisplayName } : {}),
            ...(generation.plannerModelName ? { plannerModelName: generation.plannerModelName } : {}),
            ...(generation.modelEnum ? { modelEnum: generation.modelEnum } : {}),
            ...(generation.planModelEnum ? { planModelEnum: generation.planModelEnum } : {}),
            ...(generation.executionModelEnum ? { executionModelEnum: generation.executionModelEnum } : {}),
            ...(generation.maxContextTokens ? { maxContextTokens: generation.maxContextTokens } : {}),
            ...(hasEstimatedTokensUsed ? { estimatedTokensUsed: generation.estimatedTokensUsed } : {}),
          };
          for (const step of linked) {
            if (!generation.executionId || !step.executionId || step.executionId === generation.executionId) {
              if (!step.generation) {
                step.generation = modelOnlyGen;
              } else if (
                hasEstimatedTokensUsed &&
                !(
                  typeof step.generation.estimatedTokensUsed === 'number' &&
                  step.generation.estimatedTokensUsed > 0
                )
              ) {
                step.generation = {
                  ...step.generation,
                  estimatedTokensUsed: generation.estimatedTokensUsed,
                };
              }
            }
          }
          attachCompactionStepModel(generation);
        }
      }

      // 第 2 遍：回填缺失内联 field 9 / cacheWriteTokens 的 stepType=15，并收集压缩步 (step_type=23)、重试/中断等独立计费 gen_metadata
      const unmatchedUsageGenerations: Array<{ generation: ParsedGenMetadata; timestampSeconds: number | null }> = [];
      const genCountByStepIdx = new Map<number, number>();
      const singleStepCompetitors = new Map<number, number[]>();
      for (const [genIdx, generation] of sortedGenerations) {
        const u = generation.usage;
        if (!u || u.rawInputTokens + u.cachedReadTokens + u.cacheWriteTokens + u.outputTokens <= 0) continue;
        const allLinked = resolveCandidate15Steps(generation);
        for (const step of allLinked) {
          genCountByStepIdx.set(step.idx, (genCountByStepIdx.get(step.idx) ?? 0) + 1);
        }
        if (matchedGenIdxs.has(genIdx)) continue;
        const missingCandidates = allLinked.filter(
          step =>
            !claimedUsageStepIdxs.has(step.idx) &&
            !step.hasUsage &&
            (!generation.executionId || !step.executionId || step.executionId === generation.executionId)
        );
        if (missingCandidates.length === 1) {
          const targetIdx = missingCandidates[0]!.idx;
          const list = singleStepCompetitors.get(targetIdx) ?? [];
          list.push(genIdx);
          singleStepCompetitors.set(targetIdx, list);
        }
      }
      // 竞争仲裁（对齐 ssh-remote-rpc.ts）：多条 gen_metadata 竞争同一缺失内联 usage 的 stepType=15 时，
      // 优先选择 outputTokens > 0 且时间靠后（最大 genIdx）的最终响应回填步骤，早先失败/中断重试留给 unmatchedUsageGenerations。
      for (const [stepIdx, genIdxList] of singleStepCompetitors.entries()) {
        const targetStep = stepByIndex.get(stepIdx);
        if (!targetStep || claimedUsageStepIdxs.has(stepIdx) || targetStep.hasUsage) continue;
        let winnerGenIdx = genIdxList[genIdxList.length - 1]!;
        for (let k = genIdxList.length - 1; k >= 0; k--) {
          const candidateIdx = genIdxList[k]!;
          const candidateGen = generations.get(candidateIdx);
          if ((candidateGen?.usage?.outputTokens ?? 0) > 0) {
            winnerGenIdx = candidateIdx;
            break;
          }
        }
        const winnerGen = generations.get(winnerGenIdx);
        const u = winnerGen?.usage;
        if (!winnerGen || !u) continue;
        const linked = resolveCandidate15Steps(winnerGen);
        targetStep.hasUsage = true;
        targetStep.rawInputTokens = u.rawInputTokens;
        targetStep.outputTokens = u.outputTokens;
        targetStep.cacheWriteTokens = u.cacheWriteTokens;
        targetStep.cachedReadTokens = u.cachedReadTokens;
        targetStep.reasoningTokens = u.reasoningTokens;
        targetStep.candidateTokens = u.candidateTokens;
        targetStep.generation = canAttachAuthoritativeTiming(winnerGen, linked.length, targetStep)
          ? winnerGen
          : stripTimingFromGeneration(winnerGen);
        claimedUsageStepIdxs.add(targetStep.idx);
        matchedGenIdxs.add(winnerGenIdx);
      }
      for (const [genIdx, generation] of sortedGenerations) {
        if (matchedGenIdxs.has(genIdx) || !generation.usage) continue;
        const u = generation.usage;
        const uTotal = u.rawInputTokens + u.cachedReadTokens + u.cacheWriteTokens + u.outputTokens;
        if (uTotal <= 0) continue;
        const linked = resolveCandidate15Steps(generation);
        const missingUsageStep = linked.find(
          step =>
            !claimedUsageStepIdxs.has(step.idx) &&
            !step.hasUsage &&
            (!generation.executionId || !step.executionId || step.executionId === generation.executionId)
        );
        if (missingUsageStep) {
          missingUsageStep.hasUsage = true;
          missingUsageStep.rawInputTokens = u.rawInputTokens;
          missingUsageStep.outputTokens = u.outputTokens;
          missingUsageStep.cacheWriteTokens = u.cacheWriteTokens;
          missingUsageStep.cachedReadTokens = u.cachedReadTokens;
          missingUsageStep.reasoningTokens = u.reasoningTokens;
          missingUsageStep.candidateTokens = u.candidateTokens;
          missingUsageStep.generation = canAttachAuthoritativeTiming(generation, linked.length, missingUsageStep)
            ? generation
            : stripTimingFromGeneration(generation);
          claimedUsageStepIdxs.add(missingUsageStep.idx);
          matchedGenIdxs.add(genIdx);
          continue;
        }
        if (linked.length === 1) {
          const soleStep = linked[0]!;
          if (
            !claimedUsageStepIdxs.has(soleStep.idx) &&
            (genCountByStepIdx.get(soleStep.idx) ?? 0) === 1 &&
            soleStep.hasUsage &&
            (!generation.executionId || !soleStep.executionId || soleStep.executionId === generation.executionId)
          ) {
            if (
              soleStep.rawInputTokens === u.rawInputTokens &&
              soleStep.outputTokens === u.outputTokens &&
              soleStep.cachedReadTokens === u.cachedReadTokens &&
              soleStep.cacheWriteTokens === 0 &&
              u.cacheWriteTokens > 0
            ) {
              soleStep.cacheWriteTokens = u.cacheWriteTokens;
              if (soleStep.reasoningTokens === 0 && u.reasoningTokens > 0) soleStep.reasoningTokens = u.reasoningTokens;
              if (soleStep.candidateTokens === 0 && u.candidateTokens > 0) soleStep.candidateTokens = u.candidateTokens;
              soleStep.generation = canAttachAuthoritativeTiming(generation, linked.length, soleStep)
                ? generation
                : stripTimingFromGeneration(generation);
              claimedUsageStepIdxs.add(soleStep.idx);
              matchedGenIdxs.add(genIdx);
              continue;
            }
            if (Boolean(generation.executionId) && soleStep.executionId === generation.executionId) {
              claimedUsageStepIdxs.add(soleStep.idx);
              matchedGenIdxs.add(genIdx);
              continue;
            }
          }
        }
        let fallbackStepTs: number | null = generation.startedAtSeconds ?? null;
        if (fallbackStepTs === null && generation.stepIndices?.length) {
          for (const sIdx of generation.stepIndices) {
            const anyStep = stepByIndex.get(sIdx);
            const ts = anyStep?.startTimeSeconds ?? anyStep?.createdAtSeconds ?? anyStep?.completedAtSeconds ?? null;
            if (ts !== null && ts > 0) {
              fallbackStepTs = ts;
              break;
            }
          }
        }
        unmatchedUsageGenerations.push({ generation, timestampSeconds: fallbackStepTs });
      }
      const latestModelStep = [...baseSteps].reverse().find(step => step.stepType === 15 && step.hasUsage);
      let genMetadata = latestModelStep?.generation;
      if (!genMetadata && generations.size > 0) {
        const fallbackGens = [...generations.entries()].sort((a, b) => a[0] - b[0]);
        const lastGen = fallbackGens[fallbackGens.length - 1]?.[1];
        const indices = lastGen?.stepIndices;
        const compatible = !latestModelStep
          ? true
          : (!indices?.length || indices.includes(latestModelStep.idx)) &&
            (!lastGen?.executionId || !latestModelStep.executionId || lastGen.executionId === latestModelStep.executionId);
        if (lastGen && compatible) {
          genMetadata = lastGen;
        }
      }
      for (const step of baseSteps) {
        for (const childId of step.childConversationIds ?? []) {
          if (childId !== selfLower && childId !== selfTrajLower) childConversationIds.add(childId);
        }
      }

      const persistedSniff = this.verifiedSniffedChildrenByDb.get(dbPath);
      const timelineShrunk =
        (existing && baseSteps.length < existing.steps.length) ||
        (persistedSniff && (persistedSniff.fileId !== dbStat.fileId || baseSteps.length < persistedSniff.stepCount));
      const verifiedSniffedChildren = new Set<string>(
        timelineShrunk ? [] : (persistedSniff?.children ?? existing?.verifiedSniffedChildren ?? [])
      );
      if (this.cacheGeneration === cacheGen) {
        if (timelineShrunk) {
          this.verifiedSniffedChildrenByDb.delete(dbPath);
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
      if (this.cacheGeneration === cacheGen) {
        this.setCachedState(dbPath, nextState);
      }
      return nextState;
    } catch {
      if (existing) {
        return { ...existing, fromErrorFallback: true };
      }
      return null;
    }
  }

  public async getConversationMetrics(options: {
    conversationId: string;
    paneSlotId?: string;
    sessionRevision?: number;
    metricsSequence?: number;
    modelId?: string;
    modelCapacity?: number;
    isStreaming?: boolean;
    activityPhase?: HudActivityPhase;
    isSubagentRunning?: boolean;
    runningSubagentCount?: number;
    childConversationIds?: string[];
    dbPathOverride?: string;
  }): Promise<ConversationHudMetrics> {
    const {
      conversationId,
      paneSlotId,
      sessionRevision = 1,
      metricsSequence,
      modelId,
      modelCapacity,
      isStreaming = false,
      activityPhase,
      isSubagentRunning = false,
      runningSubagentCount = 0,
      childConversationIds: domHintChildIds,
      dbPathOverride,
    } = options;

    const callCacheGen = this.cacheGeneration;
    const dbPath = dbPathOverride || this.resolveDbPath(conversationId);
    const mainState = await this.readSingleDbState(dbPath, conversationId, {
      forceRescanIfWalActive: Boolean(isStreaming || isSubagentRunning),
    });
    if (!mainState) {
      return buildConversationHudMetrics({
        conversationId,
        paneSlotId,
        sessionRevision,
        metricsSequence,
        availability: isStreaming || isSubagentRunning ? 'ready' : 'unavailable',
        observedAt: null,
        lastSuccessAt: null,
        isStreaming,
        activityPhase,
        isSubagentRunning,
        runningSubagentCount,
        modelId,
        modelCapacity,
        steps: [],
      });
    }

    const nowMs = Date.now();
    const mainIsRecent = nowMs - Math.max(mainState.mtimeMs, mainState.walMtimeMs) <= ACTIVE_DB_RECENCY_MS;
    const mainIdLower = conversationId.toLowerCase();
    const mainTrajLower = mainState.trajectoryId?.toLowerCase() ?? '';
    const forkParentLower = mainState.forkParentCascadeId?.toLowerCase();
    const forkStepCutoff = mainState.forkStepIndex;
    const isBtwTrajectory = mainState.trajectoryType === 22;
    const hasForkSlice = Boolean(
      forkParentLower &&
        EXACT_UUID_RE.test(forkParentLower) &&
        forkParentLower !== mainIdLower &&
        (!mainTrajLower || forkParentLower !== mainTrajLower) &&
        typeof forkStepCutoff === 'number' &&
        Number.isSafeInteger(forkStepCutoff) &&
        forkStepCutoff >= 0 &&
        forkStepCutoff < 10_000_000
    );
    const ownSteps = hasForkSlice
      ? mainState.steps.filter(s => s.idx > forkStepCutoff!)
      : mainState.steps;

    let descendants: ParsedConversationStep[] = [];
    const childUnmatchedGenerations: Array<{ generation: ParsedGenMetadata; isChildStep: true; timestampSeconds: number | null }> = [];
    let totalSubagentSteps = 0;
    let activeChildSubagents = 0;
    let failedChildCount = 0;
    const verifiedChildIds = new Set<string>();
    const activeVerifiedChildIds = new Set<string>();

    const persistedSniffEntry = this.verifiedSniffedChildrenByDb.get(dbPath);
    const candidateChildIds = new Set<string>();
    if (hasForkSlice) {
      for (const s of ownSteps) {
        for (const cid of s.childConversationIds ?? []) {
          if (cid !== mainIdLower && cid !== mainTrajLower) {
            candidateChildIds.add(cid);
          }
        }
      }
    } else {
      for (const cid of mainState.childConversationIds) {
        candidateChildIds.add(cid);
      }
    }
    for (const persistedChild of mainState.verifiedSniffedChildren) {
      candidateChildIds.add(persistedChild);
    }
    if (persistedSniffEntry && persistedSniffEntry.fileId === mainState.fileId) {
      for (const persistedChild of persistedSniffEntry.children) {
        candidateChildIds.add(persistedChild);
      }
    }
    if (Array.isArray(domHintChildIds)) {
      for (const rawHint of domHintChildIds) {
        if (typeof rawHint !== 'string') continue;
        const trimmed = rawHint.trim().toLowerCase();
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(trimmed)) {
          candidateChildIds.add(trimmed);
        }
      }
    }

    const hasActiveSubagentStep = mainIsRecent && ownSteps.some(
      (s) =>
        !isWaitingSubagentToolName(s.toolCallName) &&
        (s.isSubagentStep || (s.toolCallName && SUBAGENT_TOOL_NAMES.has(s.toolCallName))) &&
        RUNNING_SUBAGENT_STEP_STATUSES.has(s.status)
    );
    const hasSubagentEvidenceInMain = ownSteps.some(
      (s) =>
        s.isSubagentStep ||
        s.stepType === 132 ||
        Boolean(s.toolCallName && SUBAGENT_TOOL_NAMES.has(s.toolCallName))
    );

    let hasExternalParentRef = false;
    for (const ref of mainState.referencedUuidsInMetaBlob) {
      if (ref !== mainIdLower && (!mainTrajLower || ref !== mainTrajLower)) {
        hasExternalParentRef = true;
        break;
      }
    }
    const isSubagentTrajectory =
      !isBtwTrajectory &&
      !hasForkSlice &&
      Boolean(dbPathOverride || (mainState.hasParentMetadataBlob && hasExternalParentRef));
    // 优先通过官方 conversation_summaries.db 索引表 O(log N) 精确检索全量子会话与分屏子智能体自身运行态
    const indexedSummaryChildren = new Set<string>();
    const terminalSummaryChildren = new Set<string>();
    const runningSummaryChildren = new Set<string>();
    let selfSummaryRunning = false;
    let summariesIndexAvailable = false;
    const shouldQueryChildrenInSummaries =
      !dbPathOverride && (isSubagentRunning || hasActiveSubagentStep || hasSubagentEvidenceInMain || candidateChildIds.size > 0);
    const shouldQuerySelfInSummaries = isSubagentTrajectory && !isStreaming;
    if (shouldQueryChildrenInSummaries || shouldQuerySelfInSummaries) {
      const selfIdentityIds = mainTrajLower ? [mainIdLower, mainTrajLower] : [mainIdLower];
      const summaryLookup = await this.lookupIndexedChildrenFromSummariesDb(
        shouldQueryChildrenInSummaries ? selfIdentityIds : [],
        shouldQuerySelfInSummaries ? selfIdentityIds : []
      );
      summariesIndexAvailable = summaryLookup.available;
      for (const indexedId of summaryLookup.childIds) {
        if (indexedId !== mainIdLower && indexedId !== mainTrajLower) {
          indexedSummaryChildren.add(indexedId);
          candidateChildIds.add(indexedId);
        }
      }
      for (const termId of summaryLookup.terminalChildIds) {
        terminalSummaryChildren.add(termId);
      }
      for (const runId of summaryLookup.runningChildIds) {
        runningSummaryChildren.add(runId);
      }
      selfSummaryRunning = summaryLookup.selfRunning;
    }

    // 反向子会话文件嗅探回退：仅当官方 summaries 索引库不存在或运行期尚未登记任何子会话时启用
    const coldSniffRec = this.coldSniffedByDb.get(dbPath);
    const needsColdHistoricalSniff =
      !dbPathOverride &&
      !summariesIndexAvailable &&
      !(isSubagentRunning || hasActiveSubagentStep) &&
      hasSubagentEvidenceInMain &&
      (!coldSniffRec || coldSniffRec.fileId !== mainState.fileId || coldSniffRec.stepCount !== mainState.steps.length);
    const needsActiveFallbackSniff =
      !dbPathOverride &&
      (isSubagentRunning || hasActiveSubagentStep) &&
      (!summariesIndexAvailable || candidateChildIds.size === 0);
    if (needsActiveFallbackSniff || needsColdHistoricalSniff) {
      try {
        const sniffGen = this.cacheGeneration;
        const allEntries = await (this.sniffInFlight ??= (async () => {
          try {
            const dirStat = await lstat(this.conversationsDir).catch(() => null);
            const dirMtimeMs = dirStat?.mtimeMs ?? -1;
            const checkNow = Date.now();
            const sniffCacheWindowMs = isSubagentRunning || hasActiveSubagentStep ? 800 : 2500;
            if (
              this.sniffDirCache &&
              checkNow - this.sniffDirCache.at < sniffCacheWindowMs &&
              this.sniffDirCache.dirMtimeMs === dirMtimeMs
            ) {
              return this.sniffDirCache.allEntries;
            }
            let dbEntries: Array<{ file: string; id: string }>;
            if (dirStat && this.sniffDirListCache && this.sniffDirListCache.dirMtimeMs === dirStat.mtimeMs) {
              dbEntries = this.sniffDirListCache.dbEntries;
            } else {
              const files = await readdir(this.conversationsDir).catch(() => [] as string[]);
              dbEntries = [];
              for (const file of files) {
                if (!file.endsWith('.db') || file.length < 39) continue;
                const potentialChildId = file.slice(0, -3).toLowerCase();
                if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(potentialChildId)) {
                  dbEntries.push({ file, id: potentialChildId });
                }
              }
              if (dirStat && this.cacheGeneration === sniffGen) {
                this.sniffDirListCache = { dirMtimeMs: dirStat.mtimeMs, dbEntries };
              }
            }
            const found: Array<{ id: string; mtimeMs: number }> = [];
            for (let i = 0; i < dbEntries.length; i += 48) {
              const batch = dbEntries.slice(i, i + 48);
              await Promise.all(batch.map(async ({ file, id: potentialChildId }) => {
                const fullChildPath = join(this.conversationsDir, file);
                const [st, walSt] = await Promise.all([
                  lstat(fullChildPath).catch(() => null),
                  lstat(`${fullChildPath}-wal`).catch(() => null),
                ]);
                if (!st || !st.isFile() || st.isSymbolicLink()) return;
                const latestMtime = Math.max(st.mtimeMs, walSt?.mtimeMs ?? 0);
                found.push({ id: potentialChildId, mtimeMs: latestMtime });
              }));
            }
            if (this.cacheGeneration === sniffGen) {
              this.sniffDirCache = { at: checkNow, dirMtimeMs, allEntries: found };
            }
            return found;
          } finally {
            if (this.cacheGeneration === sniffGen) {
              this.sniffInFlight = null;
            }
          }
        })());
        let candidateEntries: Array<{ id: string; mtimeMs: number }>;
        if (isSubagentRunning || hasActiveSubagentStep) {
          candidateEntries = allEntries.filter((e) => nowMs - e.mtimeMs <= ACTIVE_DB_RECENCY_MS);
        } else {
          if (this.cacheGeneration === callCacheGen) {
            if (this.coldSniffedByDb.size >= MAX_CACHED_CONVERSATIONS && !this.coldSniffedByDb.has(dbPath)) {
              const oldestCold = this.coldSniffedByDb.keys().next().value;
              if (oldestCold !== undefined) this.coldSniffedByDb.delete(oldestCold);
            }
            this.coldSniffedByDb.set(dbPath, { fileId: mainState.fileId, stepCount: mainState.steps.length });
          }
          const mainLatestMs = Math.max(mainState.mtimeMs, mainState.walMtimeMs);
          let minEpochSec = Number.POSITIVE_INFINITY;
          let maxEpochSec = 0;
          for (const stp of mainState.steps) {
            for (const ts of [stp.startTimeSeconds, stp.createdAtSeconds, stp.endTimeSeconds, stp.completedAtSeconds, stp.finishedGeneratingSeconds]) {
              if (typeof ts === 'number' && Number.isFinite(ts) && ts >= 946_684_800) {
                if (ts < minEpochSec) minEpochSec = ts;
                if (ts > maxEpochSec) maxEpochSec = ts;
              }
            }
          }
          const windowStartMs = Number.isFinite(minEpochSec)
            ? Math.min(minEpochSec * 1000, mainLatestMs) - 120_000
            : mainLatestMs - 3_600_000;
          const windowEndMs = (maxEpochSec > 0 ? Math.max(maxEpochSec * 1000, mainLatestMs) : mainLatestMs) + 900_000;
          candidateEntries = allEntries
            .filter((e) => e.mtimeMs >= windowStartMs && e.mtimeMs <= windowEndMs)
            .sort((a, b) => Math.abs(a.mtimeMs - mainLatestMs) - Math.abs(b.mtimeMs - mainLatestMs))
            .slice(0, 32);
        }
        for (const { id: potentialChildId, mtimeMs: candidateMtime } of candidateEntries) {
          if (
            potentialChildId !== mainIdLower &&
            potentialChildId !== mainTrajLower &&
            !candidateChildIds.has(potentialChildId)
          ) {
            const rejectKey = `${mainIdLower}::${mainTrajLower}::${potentialChildId}`;
            const rejectedMtime = this.rejectedSniffMtimeByKey.get(rejectKey);
            if (rejectedMtime !== undefined && rejectedMtime >= candidateMtime) continue;
            candidateChildIds.add(potentialChildId);
          }
        }
      } catch {}
    }

    if (!dbPathOverride) {
      const protectedOnEntry = this.cacheGeneration === callCacheGen;
      if (protectedOnEntry) {
        this.protectedMainDbPaths.set(dbPath, (this.protectedMainDbPaths.get(dbPath) ?? 0) + 1);
      }
      try {
      const pendingChildren = [...candidateChildIds].map(childId => ({
        childId,
        parentId: mainIdLower,
        explicit: mainState.childConversationIds.has(childId),
        indexed: indexedSummaryChildren.has(childId),
        sniffed: !mainState.childConversationIds.has(childId) && !indexedSummaryChildren.has(childId),
      }));
      const processedEdges = new Set<string>();
      const verifiedChildRecords: Array<{
        childId: string;
        childDbPath: string;
        childState: CachedConversationState;
        latestChildMtime: number;
        recent: boolean;
      }> = [];
      const SUBAGENT_READ_CONCURRENCY = 4;
      while (pendingChildren.length > 0) {
        const wave: Array<{
          edge: { childId: string; parentId: string; explicit: boolean; indexed: boolean; sniffed: boolean };
          childId: string;
          childDbPath: string;
        }> = [];
        const waveChildIds = new Set<string>();
        const deferredEdges: typeof pendingChildren = [];
        while (wave.length < SUBAGENT_READ_CONCURRENCY && pendingChildren.length > 0) {
          const edge = pendingChildren.shift()!;
          const childId = edge.childId.toLowerCase();
          if (waveChildIds.has(childId)) {
            deferredEdges.push(edge);
            continue;
          }
          const edgeKey = `${edge.parentId}::${childId}`;
          if (processedEdges.has(edgeKey) || verifiedChildIds.has(childId) ||
              childId === mainIdLower || childId === mainTrajLower) continue;
          processedEdges.add(edgeKey);
          waveChildIds.add(childId);
          wave.push({ edge, childId, childDbPath: this.resolveDbPath(childId) });
        }
        if (deferredEdges.length > 0) {
          pendingChildren.unshift(...deferredEdges);
        }
        if (wave.length === 0) continue;
        const results = await Promise.all(wave.map(async (item) => {
          try {
            const childState = await this.readSingleDbState(item.childDbPath, item.childId, {
              allowTerminalStatThrottle: true,
            });
            if (!childState) {
              if (item.edge.explicit) {
                const childStat = await lstat(item.childDbPath).catch(() => null);
                if (childStat && childStat.size > 4096) return { item, childState: null, failed: true };
              }
              return { item, childState: null, failed: false };
            }
            return { item, childState, failed: false };
          } catch {
            return { item, childState: null, failed: item.edge.explicit };
          }
        }));
        for (const { item, childState, failed } of results) {
          if (failed) {
            failedChildCount++;
            continue;
          }
          if (!childState) {
            if (item.edge.indexed) {
              verifiedChildIds.add(item.childId);
            }
            continue;
          }
          const { edge, childId } = item;
          if (verifiedChildIds.has(childId)) continue;
          const childForkParent = childState.forkParentCascadeId?.toLowerCase();
          const childTrajLower = childState.trajectoryId?.toLowerCase() ?? '';
          const childHasExternalForkParent = Boolean(
            childForkParent &&
              EXACT_UUID_RE.test(childForkParent) &&
              childForkParent !== childId &&
              (!childTrajLower || childForkParent !== childTrajLower)
          );
          if (childState.trajectoryType === 22 || childHasExternalForkParent) {
            if (edge.sniffed && this.cacheGeneration === callCacheGen) {
              const rejectKey = `${mainIdLower}::${mainTrajLower}::${childId}`;
              const latestChildMtime = Math.max(childState.mtimeMs, childState.walMtimeMs);
              if (this.rejectedSniffMtimeByKey.size >= 1024 && !this.rejectedSniffMtimeByKey.has(rejectKey)) {
                const oldestReject = this.rejectedSniffMtimeByKey.keys().next().value;
                if (oldestReject !== undefined) this.rejectedSniffMtimeByKey.delete(oldestReject);
              }
              this.rejectedSniffMtimeByKey.set(rejectKey, latestChildMtime);
            }
            continue;
          }
          if (childState.fromErrorFallback) {
            failedChildCount++;
          }
          const belongsToParent =
            childState.referencedUuidsInMetaBlob.has(edge.parentId) ||
            ((edge.explicit || edge.indexed) &&
              (childState.referencedUuidsInMetaBlob.has(mainIdLower) ||
                (mainTrajLower !== '' && childState.referencedUuidsInMetaBlob.has(mainTrajLower)))) ||
            (edge.sniffed &&
              mainTrajLower !== '' &&
              childState.referencedUuidsInMetaBlob.has(mainTrajLower));
          if (childState.parentMetaReadError) {
            failedChildCount++;
            continue;
          }
          if (childState.hasParentMetadataBlob) {
            const indexedWithoutConflict =
              edge.indexed && childState.referencedUuidsInMetaBlob.size === 0;
            if (!belongsToParent && !indexedWithoutConflict) {
              if (edge.sniffed && this.cacheGeneration === callCacheGen) {
                const rejectKey = `${mainIdLower}::${mainTrajLower}::${childId}`;
                const latestChildMtime = Math.max(childState.mtimeMs, childState.walMtimeMs);
                if (this.rejectedSniffMtimeByKey.size >= 1024 && !this.rejectedSniffMtimeByKey.has(rejectKey)) {
                  const oldestReject = this.rejectedSniffMtimeByKey.keys().next().value;
                  if (oldestReject !== undefined) this.rejectedSniffMtimeByKey.delete(oldestReject);
                }
                this.rejectedSniffMtimeByKey.set(rejectKey, latestChildMtime);
              }
              continue;
            }
          } else if (!edge.indexed && (!edge.explicit || childState.hasTrajectoryMeta)) {
            continue;
          }
          verifiedChildIds.add(childId);
          if (edge.sniffed) {
            mainState.verifiedSniffedChildren.add(childId);
            if (this.cacheGeneration === callCacheGen) {
              let sniffRecord = this.verifiedSniffedChildrenByDb.get(dbPath);
              if (!sniffRecord || sniffRecord.fileId !== mainState.fileId) {
                sniffRecord = { fileId: mainState.fileId, stepCount: mainState.steps.length, children: new Set() };
                if (this.verifiedSniffedChildrenByDb.size >= MAX_CACHED_CONVERSATIONS) {
                  const oldestSniffKey = this.verifiedSniffedChildrenByDb.keys().next().value;
                  if (oldestSniffKey !== undefined) this.verifiedSniffedChildrenByDb.delete(oldestSniffKey);
                }
              } else {
                this.verifiedSniffedChildrenByDb.delete(dbPath);
              }
              sniffRecord.children.add(childId);
              this.verifiedSniffedChildrenByDb.set(dbPath, sniffRecord);
            }
          }
          totalSubagentSteps += childState.steps.length;
          const latestChildMtime = Math.max(childState.mtimeMs, childState.walMtimeMs);
          const recent = nowMs - latestChildMtime <= ACTIVE_DB_RECENCY_MS;
          verifiedChildRecords.push({
            childId,
            childDbPath: item.childDbPath,
            childState,
            latestChildMtime,
            recent,
          });
          const cg = childState.genMetadata;
          const hasGenModel = (g: ParsedGenMetadata | undefined): boolean =>
            Boolean(g && (g.responseModel || g.modelDisplayName || g.plannerModelName || g.modelEnum));
          const sameChildStepModel = (() => {
            for (const cs of childState.steps) {
              const g = cs.generation;
              if (g && hasGenModel(g)) {
                return {
                  ...(g.responseModel ? { responseModel: g.responseModel } : {}),
                  ...(g.modelDisplayName ? { modelDisplayName: g.modelDisplayName } : {}),
                  ...(g.plannerModelName ? { plannerModelName: g.plannerModelName } : {}),
                  ...(g.modelEnum ? { modelEnum: g.modelEnum } : {}),
                };
              }
              if (cs.modelName) {
                return { plannerModelName: cs.modelName };
              }
            }
            return undefined;
          })();
          const childFallbackGen: ParsedGenMetadata | undefined = cg && hasGenModel(cg)
            ? {
                ...(cg.responseModel ? { responseModel: cg.responseModel } : {}),
                ...(cg.modelDisplayName ? { modelDisplayName: cg.modelDisplayName } : {}),
                ...(cg.plannerModelName ? { plannerModelName: cg.plannerModelName } : {}),
                ...(cg.modelEnum ? { modelEnum: cg.modelEnum } : {}),
              }
            : sameChildStepModel;
          for (const cStep of childState.steps) {
            if (childFallbackGen && cStep.stepType === 15 && cStep.hasUsage && !hasGenModel(cStep.generation) && !cStep.modelName) {
              descendants.push({
                ...cStep,
                generation: cStep.generation ? { ...childFallbackGen, ...cStep.generation } : childFallbackGen,
              });
            } else {
              descendants.push(cStep);
            }
          }
          for (const extraGen of childState.unmatchedUsageGenerations) {
            childUnmatchedGenerations.push({
              generation: extraGen.generation,
              isChildStep: true,
              timestampSeconds: extraGen.timestampSeconds,
            });
          }
          for (const nested of childState.childConversationIds) {
            pendingChildren.push({ childId: nested, parentId: childId, explicit: true, indexed: false, sniffed: false });
          }
        }
      }

      // 第一阶段：跨全部分波扫描所有近期子库，先确立实锤活跃子库数量，消除并发分波/数组顺序造成的兄弟漏计竞态
      let confirmedActiveChildCount = 0;
      const evaluatedRecentChildren: Array<{
        record: (typeof verifiedChildRecords)[number];
        explicitActive: boolean;
        childTurnTerminated: boolean;
      }> = [];
      for (const record of verifiedChildRecords) {
        if (!record.recent && !runningSummaryChildren.has(record.childId)) continue;
        const { childId, childState } = record;
        let explicitActive = false;
        let childTurnTerminated = terminalSummaryChildren.has(childId);
        let sawWaitingTailStep = false;
        let tailInspectionDone = false;
        for (let idx = childState.steps.length - 1; idx >= 0; idx--) {
          const step = childState.steps[idx]!;
          if (step.stepType === 14) break;
          if (step.stepType === 2 && (step.status === 3 || step.status === 5)) {
            childTurnTerminated = true;
            break;
          }
          if (!tailInspectionDone && !TRANSPARENT_HANDOFF_STEP_TYPES.has(step.stepType)) {
            tailInspectionDone = true;
            if (TERMINAL_ABORTED_STEP_STATUSES.has(step.status)) {
              childTurnTerminated = true;
              break;
            }
            if (isWaitingSubagentToolName(step.toolCallName)) {
              childTurnTerminated = true;
              break;
            }
            if (step.status === 9) {
              sawWaitingTailStep = true;
            }
          }
          if (isWaitingSubagentToolName(step.toolCallName)) {
            if (ACTIVE_STEP_STATUSES.has(step.status)) {
              childTurnTerminated = true;
              break;
            }
            continue;
          }
          if (RUNNING_SUBAGENT_STEP_STATUSES.has(step.status)) {
            explicitActive = true;
            break;
          }
        }
        if (!explicitActive && sawWaitingTailStep) {
          childTurnTerminated = true;
        }
        if (!childTurnTerminated && runningSummaryChildren.has(childId)) {
          explicitActive = true;
        }
        if (explicitActive) {
          confirmedActiveChildCount++;
        }
        evaluatedRecentChildren.push({ record, explicitActive, childTurnTerminated });
      }
      // 第二阶段：基于全局实锤活跃兄弟数统一结算过渡防抖保活（绝不混入前台 isStreaming）
      const terminatedRecentChildIds = new Set<string>();
      for (const { record, explicitActive, childTurnTerminated } of evaluatedRecentChildren) {
        const { childId, childDbPath, childState, latestChildMtime } = record;
        let childActive = explicitActive;
        if (childActive) {
          if (this.cacheGeneration === callCacheGen) {
            if (this.recentActiveChildUntilByDb.has(childDbPath)) {
              this.recentActiveChildUntilByDb.delete(childDbPath);
            } else if (this.recentActiveChildUntilByDb.size >= MAX_CACHED_CONVERSATIONS * 2) {
              const oldestActiveKey = this.recentActiveChildUntilByDb.keys().next().value;
              if (oldestActiveKey !== undefined) this.recentActiveChildUntilByDb.delete(oldestActiveKey);
            }
            this.recentActiveChildUntilByDb.set(childDbPath, nowMs + 12_000);
          }
        } else if (!childTurnTerminated && childState.steps.length > 0) {
          const holdUntil = this.recentActiveChildUntilByDb.get(childDbPath) ?? 0;
          const parentCorroboratesActive = Boolean(
            isSubagentRunning ||
              hasActiveSubagentStep ||
              confirmedActiveChildCount > 0 ||
              runningSummaryChildren.size > 0
          );
          const childMidStepTransition =
            nowMs - latestChildMtime <= 15_000 && parentCorroboratesActive;
          if ((holdUntil > nowMs && parentCorroboratesActive) || childMidStepTransition) {
            childActive = true;
          } else if (holdUntil > 0 && !parentCorroboratesActive && this.cacheGeneration === callCacheGen) {
            this.recentActiveChildUntilByDb.delete(childDbPath);
          }
        } else if (childTurnTerminated) {
          if (this.cacheGeneration === callCacheGen) {
            this.recentActiveChildUntilByDb.delete(childDbPath);
          }
          terminatedRecentChildIds.add(childId);
        }
        if (childActive) {
          activeChildSubagents++;
          activeVerifiedChildIds.add(childId);
        }
      }
      // 将已确认终态且非活跃的历史子库降级为轻量不可变聚合缓存（释放 rawSteps/generations 并提容至 512），消除超长 Swarm 会话 LRU 抖动风暴
      if (this.cacheGeneration === callCacheGen) {
        for (const record of verifiedChildRecords) {
          if (activeVerifiedChildIds.has(record.childId)) continue;
          if (!record.recent || terminatedRecentChildIds.has(record.childId)) {
            this.demoteTerminalChildToCompactCache(record.childDbPath, record.childState);
          }
        }
        if (!mainState.fromErrorFallback && !mainState.isCompactTerminalChild) {
          this.setCachedState(dbPath, mainState);
        }
      }
      } finally {
        if (protectedOnEntry && this.cacheGeneration === callCacheGen) {
          const nextRefs = (this.protectedMainDbPaths.get(dbPath) ?? 1) - 1;
          if (nextRefs <= 0) this.protectedMainDbPaths.delete(dbPath);
          else this.protectedMainDbPaths.set(dbPath, nextRefs);
        }
      }
    }

    let latestMainModelStepPos = -1;
    for (let i = ownSteps.length - 1; i >= 0; i--) {
      if (ownSteps[i]!.stepType === 15) {
        latestMainModelStepPos = i;
        break;
      }
    }
    const normalizedContextSteps =
      verifiedChildIds.size > 0
        ? ownSteps.map((step, idx) => {
            if (!RUNNING_SUBAGENT_STEP_STATUSES.has(step.status)) return step;
            const isSubStep =
              !isWaitingSubagentToolName(step.toolCallName) &&
              (Boolean(step.isSubagentStep) ||
                step.stepType === 127 ||
                Boolean(step.toolCallName && SUBAGENT_TOOL_NAMES.has(step.toolCallName)));
            if (!isSubStep) return step;
            if (step.childConversationIds && step.childConversationIds.length > 0) {
              const linkedVerified = step.childConversationIds
                .map((cid) => cid.toLowerCase())
                .filter((cid) => verifiedChildIds.has(cid));
              if (linkedVerified.length > 0) {
                if (
                  failedChildCount === 0 &&
                  linkedVerified.every((cid) => !activeVerifiedChildIds.has(cid))
                ) {
                  return { ...step, status: 3 };
                }
                return step;
              }
            }
            // 无显式内联 UUID 的历史批次派发步（如通过 summaries/嗅探识别的 Swarm 步），若其后已有新的模型生成步或全部验证子库均已完结，不再重复占活跃位
            if (failedChildCount === 0 && (activeChildSubagents === 0 || idx < latestMainModelStepPos)) {
              return { ...step, status: 3 };
            }
            return step;
          })
        : ownSteps;
    const combinedSteps = dbPathOverride ? normalizedContextSteps : [...normalizedContextSteps, ...descendants];

    let ownUnmatchedGens = mainState.unmatchedUsageGenerations;
    if (hasForkSlice) {
      let hasPreForkSteps = false;
      let maxPreForkTs: number | null = null;
      for (const s of mainState.steps) {
        if (s.idx > forkStepCutoff!) continue;
        hasPreForkSteps = true;
        for (const ts of [
          s.startTimeSeconds,
          s.createdAtSeconds,
          s.endTimeSeconds,
          s.completedAtSeconds,
          s.finishedGeneratingSeconds,
          s.generation?.startedAtSeconds,
        ]) {
          if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
            maxPreForkTs = maxPreForkTs === null ? ts : Math.max(maxPreForkTs, ts);
          }
        }
      }
      ownUnmatchedGens = mainState.unmatchedUsageGenerations.filter((item) => {
        const indices = item.generation.stepIndices;
        if (indices && indices.length > 0) {
          return indices.every((idx) => idx > forkStepCutoff!);
        }
        if (!hasPreForkSteps) {
          return item.timestampSeconds !== null && item.timestampSeconds > 0;
        }
        if (maxPreForkTs === null) return false;
        return item.timestampSeconds !== null && item.timestampSeconds > maxPreForkTs;
      });
    }

    let latestOwnModelStep: ParsedConversationStep | undefined;
    for (let i = normalizedContextSteps.length - 1; i >= 0; i--) {
      const candidate = normalizedContextSteps[i]!;
      if (candidate.stepType === 15 && candidate.hasUsage) {
        latestOwnModelStep = candidate;
        break;
      }
    }
    let effectiveGenMetadata = latestOwnModelStep?.generation;
    let inheritedContextStep: ParsedConversationStep | undefined;
    let inheritedGenMetadata: ParsedGenMetadata | undefined;
    if (hasForkSlice) {
      if (!effectiveGenMetadata) {
        const ownGens = [...mainState.generations.entries()]
          .filter(([, g]) => g.stepIndices && g.stepIndices.length > 0 && g.stepIndices.every(idx => idx > forkStepCutoff!))
          .sort((a, b) => a[0] - b[0]);
        effectiveGenMetadata = ownGens[ownGens.length - 1]?.[1];
      }
      if (!latestOwnModelStep) {
        for (let i = mainState.steps.length - 1; i >= 0; i--) {
          const s = mainState.steps[i]!;
          if (s.idx <= forkStepCutoff! && s.stepType === 15 && s.hasUsage) {
            inheritedContextStep = s;
            break;
          }
        }
        inheritedGenMetadata = inheritedContextStep?.generation ?? mainState.genMetadata;
      }
    } else if (!effectiveGenMetadata) {
      effectiveGenMetadata = mainState.genMetadata;
    }

    const effectiveRunningSubagents = Math.max(runningSubagentCount, activeChildSubagents);
    const effectiveSubagentRunning = Boolean(isSubagentRunning || effectiveRunningSubagents > 0);
    const availability: HudDataAvailability = mainState.fromErrorFallback
      ? 'cached'
      : failedChildCount > 0 || mainState.parentMetaReadError
      ? 'partial'
      : 'ready';

    const pricingTable = await this.resolveEffectivePricingTable();
    const resolvedStreaming = Boolean(
      isStreaming ||
        (selfSummaryRunning &&
          !(() => {
            const tail = findLastSubstantiveStep(normalizedContextSteps);
            if (!tail) return false;
            if (tail.stepType === 2 && (tail.status === 3 || tail.status === 5)) return true;
            return TERMINAL_ABORTED_STEP_STATUSES.has(tail.status);
          })())
    );
    const allowActiveInference = mainIsRecent || isStreaming || effectiveSubagentRunning || selfSummaryRunning;
    const canLookupBuiltMetricsCache =
      !resolvedStreaming &&
      !effectiveSubagentRunning &&
      !selfSummaryRunning &&
      !mainState.fromErrorFallback &&
      this.cacheGeneration === callCacheGen;
    let idleMetricsSig = '';
    if (canLookupBuiltMetricsCache) {
      const pricingKey = this.cachedPricingTable?.key ?? 'default';
      const activeLocale = getActiveLocale();
      const childPart = verifiedChildIds.size > 0
        ? [...verifiedChildIds].sort().map((cid) => {
            const cPath = this.resolveDbPath(cid);
            const st = this.cache.get(cPath) ?? this.terminalChildCache.get(cPath);
            return st
              ? `${cid}:${st.fileId}:${st.mtimeMs}:${st.walMtimeMs}:${st.walSize}:${st.lastStepIdx}:${st.lastGenIdx}:${st.lastScannedAtMs}:${st.shmHeaderHex ?? ''}:${st.observedAt}`
              : cid;
          }).join(',')
        : '';
      idleMetricsSig = `${callCacheGen}|${this.pricingGeneration}|${pricingKey}|${activeLocale}|${allowActiveInference ? 1 : 0}|${mainState.fileId}:${mainState.mtimeMs}:${mainState.size}:${mainState.walMtimeMs}:${mainState.walSize}:${mainState.lastStepIdx}:${mainState.lastGenIdx}:${mainState.lastScannedAtMs}:${mainState.shmHeaderHex ?? ''}:${mainState.observedAt}|${failedChildCount}|${totalSubagentSteps}|${modelId ?? ''}|${modelCapacity ?? ''}|${activityPhase ?? ''}|${dbPathOverride ?? ''}|${childPart}`;
      const hit = this.builtMetricsCache.get(conversationId);
      if (hit && hit.sig === idleMetricsSig) {
        return {
          ...hit.metrics,
          paneSlotId,
          sessionRevision,
          metricsSequence,
        };
      }
    }

    const metrics = buildConversationHudMetrics({
      conversationId,
      paneSlotId,
      sessionRevision,
      metricsSequence,
      availability,
      observedAt: mainState.observedAt,
      lastSuccessAt: mainState.lastSuccessAt,
      failedChildCount,
      // 传入前台流式信号（分屏子智能体无独立停止按钮时结合 summaries.db 实锤 RUNNING 且末步未完结信号保活）
      isStreaming: resolvedStreaming,
      activityPhase,
      isSubagentRunning: effectiveSubagentRunning,
      runningSubagentCount: effectiveRunningSubagents,
      subagentCount: dbPathOverride ? undefined : verifiedChildIds.size,
      subagentSteps: totalSubagentSteps,
      totalStepsOverride: ownSteps.length + totalSubagentSteps,
      allowDbActiveStepInference: allowActiveInference,
      isSubagentTrajectory,
      isBtwTrajectory,
      inheritedContextStep,
      inheritedGenMetadata,
      modelId,
      modelCapacity,
      pricingTable,
      genMetadata: effectiveGenMetadata,
      executorMetadata: mainState.executorMetadata,
      extraUsageGenerations: [
        ...ownUnmatchedGens.map(item => ({
          generation: item.generation,
          isChildStep: false,
          timestampSeconds: item.timestampSeconds,
        })),
        ...(dbPathOverride ? [] : childUnmatchedGenerations),
      ],
      contextSteps: normalizedContextSteps,
      steps: combinedSteps,
    });

    // 仅当计算结果已完全终结（无进行中的流式/子代理/在途耗时，不依赖 Date.now() 走表）时写入构建缓存
    const canStoreBuiltMetricsCache =
      canLookupBuiltMetricsCache &&
      Boolean(idleMetricsSig) &&
      !metrics.isStreaming &&
      !metrics.isSubagentRunning &&
      !(Number(metrics.session.inFlightModelDurationSeconds) > 0) &&
      !(Number(metrics.session.inFlightToolDurationSeconds) > 0);
    if (canStoreBuiltMetricsCache) {
      if (this.builtMetricsCache.has(conversationId)) {
        this.builtMetricsCache.delete(conversationId);
      } else if (this.builtMetricsCache.size >= MAX_BUILT_METRICS_CACHE_ENTRIES) {
        const oldest = this.builtMetricsCache.keys().next().value;
        if (oldest !== undefined) this.builtMetricsCache.delete(oldest);
      }
      this.builtMetricsCache.set(conversationId, { sig: idleMetricsSig, metrics });
    }

    return metrics;
  }

  public clearCache(): void {
    this.cacheGeneration++;
    this.pricingGeneration++;
    this.cache.clear();
    this.terminalChildCache.clear();
    this.builtMetricsCache.clear();
    this.protectedMainDbPaths.clear();
    this.pendingReads.clear();
    this.verifiedSniffedChildrenByDb.clear();
    this.recentActiveChildUntilByDb.clear();
    this.coldSniffedByDb.clear();
    this.rejectedSniffMtimeByKey.clear();
    this.summariesChildCache.clear();
    this.summariesMissingUntilMs = 0;
    this.sniffDirCache = null;
    this.sniffDirListCache = null;
    this.sniffInFlight = null;
    this.cachedPricingTable = null;
    this.pricingResolveInFlight = null;
  }
}
