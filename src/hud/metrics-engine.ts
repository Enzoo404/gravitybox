import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { bt, getActiveLocale } from '../i18n.js';
import type {
  ConversationHudMetrics,
  HudActivityPhase,
  HudDataAvailability,
  ParsedConversationStep,
  ParsedGenMetadata,
} from './types.js';
import type { ApiPricingEntry } from '../pricing.js';
import { getModelMappingEpoch, getRemoteRegistryRevision } from '../model-catalog.js';
import { linkGenerationsToConversationSteps } from '../upstream/generation-step-linker.js';
import { TERMINAL_ABORTED_STEP_STATUSES } from './cortex-status.js';
import {
  EXACT_UUID_RE,
  findLastSubstantiveStep,
} from './step-parser.js';
import { buildConversationHudMetrics } from './metrics-builder.js';
import {
  refreshLiveMetricsTurnDuration,
  type LiveTurnDurationBaseParams,
} from './metrics-turn-duration.js';
import {
  ACTIVE_DB_RECENCY_MS,
  MAX_BUILT_METRICS_CACHE_ENTRIES,
  MAX_CACHED_CONVERSATIONS,
  MAX_TERMINAL_CHILD_CACHE_ENTRIES,
  TERMINAL_CHILD_STAT_THROTTLE_MS,
  loadSingleDbStateForHost,
  lookupIndexedChildrenFromSummariesDbForHost,
  resolveEffectivePricingTableForHost,
  type CachedConversationState,
  type SummariesCacheEntry,
  type VerifiedSniffRecord,
} from './metrics-engine-loader.js';
import {
  collectAndEvaluateChildren,
  normalizeSubagentContextSteps,
} from './metrics-engine-children.js';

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

/**
 * 零阻塞、单语句自动提交 (Auto-Commit) 会话指标采集引擎
 * 通过只读 Worker 线程池执行短生命周期查询，严禁显式 BEGIN 事务，每条语句结束释放读取状态，避免长期持有 WAL 快照
 */
export class ConversationMetricsEngine {
  public readonly conversationsDir: string;
  public readonly summariesDbPath: string;
  public readonly remotePricingCachePath: string | null;
  public readonly pricingCachePath: string | null;
  public cachedPricingTable: { key: string; table: Record<string, ApiPricingEntry>; checkedAtMs: number } | null = null;
  public pricingResolveInFlight: Promise<Record<string, ApiPricingEntry>> | null = null;
  public hasLoadedRemotePricing = false;
  public cacheGeneration = 0;
  public pricingGeneration = 0;
  private readonly builtMetricsCache = new Map<
    string,
    {
      sig: string;
      metrics: ConversationHudMetrics;
      turnDurationBase: LiveTurnDurationBaseParams | null;
    }
  >();
  public readonly cache = new Map<string, CachedConversationState>();
  public readonly terminalChildCache = new Map<string, CachedConversationState>();
  public readonly protectedMainDbPaths = new Map<string, number>();
  private readonly pendingReads = new Map<string, Promise<CachedConversationState | null>>();
  public readonly verifiedSniffedChildrenByDb = new Map<string, VerifiedSniffRecord>();
  public readonly recentActiveChildUntilByDb = new Map<string, number>();
  public readonly coldSniffedByDb = new Map<string, { fileId: string; stepCount: number }>();
  public readonly rejectedSniffMtimeByKey = new Map<string, number>();
  public readonly summariesChildCache = new Map<string, SummariesCacheEntry>();
  public summariesMissingUntilMs = 0;
  public sniffDirCache: { at: number; dirMtimeMs: number; allEntries: Array<{ id: string; mtimeMs: number }> } | null = null;
  public sniffDirListCache: { dirMtimeMs: number; dbEntries: Array<{ file: string; id: string }> } | null = null;
  public sniffInFlight: Promise<Array<{ id: string; mtimeMs: number }>> | null = null;
  public readonly linkGenerations = linkGenerationsToConversationSteps;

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
    return resolveEffectivePricingTableForHost(this);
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

  public lookupIndexedChildrenFromSummariesDb(
    parentIds: string[],
    selfIds: string[] = []
  ): Promise<{ available: boolean; childIds: Set<string>; terminalChildIds: Set<string>; runningChildIds: Set<string>; selfRunning: boolean }> {
    return lookupIndexedChildrenFromSummariesDbForHost(this, parentIds, selfIds);
  }

  public setCachedState(dbPath: string, state: CachedConversationState): void {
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

  public setTerminalChildCache(dbPath: string, state: CachedConversationState): void {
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

  public demoteTerminalChildToCompactCache(dbPath: string, state: CachedConversationState): void {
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

  public async readSingleDbState(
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
    const operation = loadSingleDbStateForHost(this, dbPath, selfConversationId, options);
    this.pendingReads.set(dbPath, operation);
    try {
      return await operation;
    } finally {
      if (this.pendingReads.get(dbPath) === operation) this.pendingReads.delete(dbPath);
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

    const {
      descendants,
      childUnmatchedGenerations,
      totalSubagentSteps,
      activeChildSubagents,
      failedChildCount,
      verifiedChildIds,
      activeVerifiedChildIds,
      isSubagentTrajectory,
      selfSummaryRunning,
    } = await collectAndEvaluateChildren(this, {
      callCacheGen,
      nowMs,
      dbPath,
      mainState,
      mainIsRecent,
      mainIdLower,
      mainTrajLower,
      hasForkSlice,
      isBtwTrajectory,
      ownSteps,
      isStreaming,
      isSubagentRunning,
      domHintChildIds,
      dbPathOverride,
    });

    const normalizedContextSteps = normalizeSubagentContextSteps(
      ownSteps,
      verifiedChildIds,
      activeVerifiedChildIds,
      activeChildSubagents,
      failedChildCount
    );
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

    const pricingTable = await resolveEffectivePricingTableForHost(this);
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
      !mainState.fromErrorFallback &&
      this.cacheGeneration === callCacheGen;
    let metricsSig = '';
    if (canLookupBuiltMetricsCache) {
      const pricingKey = this.cachedPricingTable?.key ?? 'default';
      const activeLocale = getActiveLocale();
      const utcDay = Math.floor(nowMs / 86_400_000);
      // 仅纳入真实内容指纹（不含随零变化 WAL 复查更新的 lastScannedAtMs），
      // 使稳态与流式/活跃走表态在 DB 未变化时均可命中，流式期仅刷新走表字段。
      const childPart = verifiedChildIds.size > 0
        ? [...verifiedChildIds].sort().map((cid) => {
            const cPath = this.resolveDbPath(cid);
            const st = this.cache.get(cPath) ?? this.terminalChildCache.get(cPath);
            return st
              ? `${cid}:${st.fileId}:${st.mtimeMs}:${st.walMtimeMs}:${st.walSize}:${st.lastStepIdx}:${st.lastGenIdx}:${st.shmHeaderHex ?? ''}:${st.observedAt}`
              : cid;
          }).join(',')
        : '';
      metricsSig = `${callCacheGen}|${this.pricingGeneration}|${pricingKey}|${getModelMappingEpoch()}:${getRemoteRegistryRevision()}|${activeLocale}|${utcDay}|${allowActiveInference ? 1 : 0}|${resolvedStreaming ? 1 : 0}|${effectiveSubagentRunning ? 1 : 0}|${effectiveRunningSubagents}|${isSubagentTrajectory ? 1 : 0}|${isBtwTrajectory ? 1 : 0}|${availability}|${hasForkSlice ? 1 : 0}|${mainState.fileId}:${mainState.mtimeMs}:${mainState.size}:${mainState.walMtimeMs}:${mainState.walSize}:${mainState.lastStepIdx}:${mainState.lastGenIdx}:${mainState.shmHeaderHex ?? ''}:${mainState.observedAt}|${failedChildCount}|${totalSubagentSteps}|${modelId ?? ''}|${modelCapacity ?? ''}|${activityPhase ?? ''}|${dbPathOverride ?? ''}|${childPart}`;
      const hit = this.builtMetricsCache.get(conversationId);
      if (hit && hit.sig === metricsSig) {
        if (hit.turnDurationBase) {
          return refreshLiveMetricsTurnDuration(hit.metrics, hit.turnDurationBase, {
            paneSlotId,
            sessionRevision,
            metricsSequence,
            nowMs: Date.now(),
          });
        }
        return {
          ...hit.metrics,
          paneSlotId,
          sessionRevision,
          metricsSequence,
        };
      }
    }

    let capturedTurnDurationBase: LiveTurnDurationBaseParams | null = null;
    const metrics = buildConversationHudMetrics(
      {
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
      },
      (base) => {
        capturedTurnDurationBase = base;
      }
    );

    if (canLookupBuiltMetricsCache && Boolean(metricsSig)) {
      const needsLiveTick =
        metrics.isStreaming ||
        metrics.isSubagentRunning ||
        Number(metrics.session.inFlightModelDurationSeconds) > 0 ||
        Number(metrics.session.inFlightToolDurationSeconds) > 0;
      if (this.builtMetricsCache.has(conversationId)) {
        this.builtMetricsCache.delete(conversationId);
      } else if (this.builtMetricsCache.size >= MAX_BUILT_METRICS_CACHE_ENTRIES) {
        const oldest = this.builtMetricsCache.keys().next().value;
        if (oldest !== undefined) this.builtMetricsCache.delete(oldest);
      }
      this.builtMetricsCache.set(conversationId, {
        sig: metricsSig,
        metrics,
        turnDurationBase: needsLiveTick ? capturedTurnDurationBase : null,
      });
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
