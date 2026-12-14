import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ParsedConversationStep, ParsedGenMetadata } from './types.js';
import {
  ACTIVE_STEP_STATUSES,
  RUNNING_SUBAGENT_STEP_STATUSES,
  TERMINAL_ABORTED_STEP_STATUSES,
} from './cortex-status.js';
import {
  EXACT_UUID_RE,
  TRANSPARENT_HANDOFF_STEP_TYPES,
  SUBAGENT_TOOL_NAMES,
  isWaitingSubagentToolName,
} from './step-parser.js';
import {
  ACTIVE_DB_RECENCY_MS,
  MAX_CACHED_CONVERSATIONS,
  type CachedConversationState,
  type VerifiedSniffRecord,
} from './metrics-engine-loader.js';

export interface ChildrenCollectionHost {
  readonly conversationsDir: string;
  readonly cacheGeneration: number;
  readonly protectedMainDbPaths: Map<string, number>;
  readonly verifiedSniffedChildrenByDb: Map<string, VerifiedSniffRecord>;
  readonly recentActiveChildUntilByDb: Map<string, number>;
  readonly coldSniffedByDb: Map<string, { fileId: string; stepCount: number }>;
  readonly rejectedSniffMtimeByKey: Map<string, number>;
  sniffDirCache: { at: number; dirMtimeMs: number; allEntries: Array<{ id: string; mtimeMs: number }> } | null;
  sniffDirListCache: { dirMtimeMs: number; dbEntries: Array<{ file: string; id: string }> } | null;
  sniffInFlight: Promise<Array<{ id: string; mtimeMs: number }>> | null;
  resolveDbPath(conversationId: string): string;
  readSingleDbState(
    dbPath: string,
    selfConversationId: string,
    options?: { forceRescanIfWalActive?: boolean; allowTerminalStatThrottle?: boolean }
  ): Promise<CachedConversationState | null>;
  lookupIndexedChildrenFromSummariesDb(
    parentIds: string[],
    selfIds?: string[]
  ): Promise<{
    available: boolean;
    childIds: Set<string>;
    terminalChildIds: Set<string>;
    runningChildIds: Set<string>;
    selfRunning: boolean;
  }>;
  setCachedState(dbPath: string, state: CachedConversationState): void;
  demoteTerminalChildToCompactCache(dbPath: string, state: CachedConversationState): void;
}

export interface CollectChildrenParams {
  callCacheGen: number;
  nowMs: number;
  dbPath: string;
  mainState: CachedConversationState;
  mainIsRecent: boolean;
  mainIdLower: string;
  mainTrajLower: string;
  hasForkSlice: boolean;
  isBtwTrajectory: boolean;
  ownSteps: ParsedConversationStep[];
  isStreaming: boolean;
  isSubagentRunning: boolean;
  domHintChildIds?: string[];
  dbPathOverride?: string;
}

export interface CollectChildrenResult {
  descendants: ParsedConversationStep[];
  childUnmatchedGenerations: Array<{ generation: ParsedGenMetadata; isChildStep: true; timestampSeconds: number | null }>;
  totalSubagentSteps: number;
  activeChildSubagents: number;
  failedChildCount: number;
  verifiedChildIds: Set<string>;
  activeVerifiedChildIds: Set<string>;
  isSubagentTrajectory: boolean;
  selfSummaryRunning: boolean;
}

export async function collectAndEvaluateChildren(
  host: ChildrenCollectionHost,
  params: CollectChildrenParams
): Promise<CollectChildrenResult> {
  const {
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
  } = params;

  const descendants: ParsedConversationStep[] = [];
  const childUnmatchedGenerations: Array<{ generation: ParsedGenMetadata; isChildStep: true; timestampSeconds: number | null }> = [];
  let totalSubagentSteps = 0;
  let activeChildSubagents = 0;
  let failedChildCount = 0;
  const verifiedChildIds = new Set<string>();
  const activeVerifiedChildIds = new Set<string>();

  const persistedSniffEntry = host.verifiedSniffedChildrenByDb.get(dbPath);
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
    const summaryLookup = await host.lookupIndexedChildrenFromSummariesDb(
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
  const coldSniffRec = host.coldSniffedByDb.get(dbPath);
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
    await sniffCandidateChildIds(host, {
      callCacheGen,
      nowMs,
      dbPath,
      mainState,
      mainIdLower,
      mainTrajLower,
      isActiveSearch: isSubagentRunning || hasActiveSubagentStep,
      candidateChildIds,
    });
  }

  if (!dbPathOverride) {
    const protectedOnEntry = host.cacheGeneration === callCacheGen;
    if (protectedOnEntry) {
      host.protectedMainDbPaths.set(dbPath, (host.protectedMainDbPaths.get(dbPath) ?? 0) + 1);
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
          wave.push({ edge, childId, childDbPath: host.resolveDbPath(childId) });
        }
        if (deferredEdges.length > 0) {
          pendingChildren.unshift(...deferredEdges);
        }
        if (wave.length === 0) continue;
        const results = await Promise.all(wave.map(async (item) => {
          try {
            const childState = await host.readSingleDbState(item.childDbPath, item.childId, {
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
            if (edge.sniffed && host.cacheGeneration === callCacheGen) {
              recordRejectedSniff(host, mainIdLower, mainTrajLower, childId, childState);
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
              if (edge.sniffed && host.cacheGeneration === callCacheGen) {
                recordRejectedSniff(host, mainIdLower, mainTrajLower, childId, childState);
              }
              continue;
            }
          } else if (!edge.indexed && (!edge.explicit || childState.hasTrajectoryMeta)) {
            continue;
          }
          verifiedChildIds.add(childId);
          if (edge.sniffed) {
            mainState.verifiedSniffedChildren.add(childId);
            if (host.cacheGeneration === callCacheGen) {
              let sniffRecord = host.verifiedSniffedChildrenByDb.get(dbPath);
              if (!sniffRecord || sniffRecord.fileId !== mainState.fileId) {
                sniffRecord = { fileId: mainState.fileId, stepCount: mainState.steps.length, children: new Set() };
                if (host.verifiedSniffedChildrenByDb.size >= MAX_CACHED_CONVERSATIONS) {
                  const oldestSniffKey = host.verifiedSniffedChildrenByDb.keys().next().value;
                  if (oldestSniffKey !== undefined) host.verifiedSniffedChildrenByDb.delete(oldestSniffKey);
                }
              } else {
                host.verifiedSniffedChildrenByDb.delete(dbPath);
              }
              sniffRecord.children.add(childId);
              host.verifiedSniffedChildrenByDb.set(dbPath, sniffRecord);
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
          appendChildStepsWithModelFallback(childState, descendants);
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
          if (host.cacheGeneration === callCacheGen) {
            if (host.recentActiveChildUntilByDb.has(childDbPath)) {
              host.recentActiveChildUntilByDb.delete(childDbPath);
            } else if (host.recentActiveChildUntilByDb.size >= MAX_CACHED_CONVERSATIONS * 2) {
              const oldestActiveKey = host.recentActiveChildUntilByDb.keys().next().value;
              if (oldestActiveKey !== undefined) host.recentActiveChildUntilByDb.delete(oldestActiveKey);
            }
            host.recentActiveChildUntilByDb.set(childDbPath, nowMs + 12_000);
          }
        } else if (!childTurnTerminated && childState.steps.length > 0) {
          const holdUntil = host.recentActiveChildUntilByDb.get(childDbPath) ?? 0;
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
          } else if (holdUntil > 0 && !parentCorroboratesActive && host.cacheGeneration === callCacheGen) {
            host.recentActiveChildUntilByDb.delete(childDbPath);
          }
        } else if (childTurnTerminated) {
          if (host.cacheGeneration === callCacheGen) {
            host.recentActiveChildUntilByDb.delete(childDbPath);
          }
          terminatedRecentChildIds.add(childId);
        }
        if (childActive) {
          activeChildSubagents++;
          activeVerifiedChildIds.add(childId);
        }
      }

      // 将已确认终态且非活跃的历史子库降级为轻量不可变聚合缓存（释放 rawSteps/generations 并提容至 512），消除超长 Swarm 会话 LRU 抖动风暴
      if (host.cacheGeneration === callCacheGen) {
        for (const record of verifiedChildRecords) {
          if (activeVerifiedChildIds.has(record.childId)) continue;
          if (!record.recent || terminatedRecentChildIds.has(record.childId)) {
            host.demoteTerminalChildToCompactCache(record.childDbPath, record.childState);
          }
        }
        if (!mainState.fromErrorFallback && !mainState.isCompactTerminalChild) {
          host.setCachedState(dbPath, mainState);
        }
      }
    } finally {
      if (protectedOnEntry && host.cacheGeneration === callCacheGen) {
        const nextRefs = (host.protectedMainDbPaths.get(dbPath) ?? 1) - 1;
        if (nextRefs <= 0) host.protectedMainDbPaths.delete(dbPath);
        else host.protectedMainDbPaths.set(dbPath, nextRefs);
      }
    }
  }

  return {
    descendants,
    childUnmatchedGenerations,
    totalSubagentSteps,
    activeChildSubagents,
    failedChildCount,
    verifiedChildIds,
    activeVerifiedChildIds,
    isSubagentTrajectory,
    selfSummaryRunning,
  };
}

function recordRejectedSniff(
  host: ChildrenCollectionHost,
  mainIdLower: string,
  mainTrajLower: string,
  childId: string,
  childState: CachedConversationState
): void {
  const rejectKey = `${mainIdLower}::${mainTrajLower}::${childId}`;
  const latestChildMtime = Math.max(childState.mtimeMs, childState.walMtimeMs);
  if (host.rejectedSniffMtimeByKey.size >= 1024 && !host.rejectedSniffMtimeByKey.has(rejectKey)) {
    const oldestReject = host.rejectedSniffMtimeByKey.keys().next().value;
    if (oldestReject !== undefined) host.rejectedSniffMtimeByKey.delete(oldestReject);
  }
  host.rejectedSniffMtimeByKey.set(rejectKey, latestChildMtime);
}

function appendChildStepsWithModelFallback(
  childState: CachedConversationState,
  descendants: ParsedConversationStep[]
): void {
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
}

async function sniffCandidateChildIds(
  host: ChildrenCollectionHost,
  params: {
    callCacheGen: number;
    nowMs: number;
    dbPath: string;
    mainState: CachedConversationState;
    mainIdLower: string;
    mainTrajLower: string;
    isActiveSearch: boolean;
    candidateChildIds: Set<string>;
  }
): Promise<void> {
  const { callCacheGen, nowMs, dbPath, mainState, mainIdLower, mainTrajLower, isActiveSearch, candidateChildIds } = params;
  try {
    const sniffGen = host.cacheGeneration;
    const allEntries = await (host.sniffInFlight ??= (async () => {
      try {
        const dirStat = await lstat(host.conversationsDir).catch(() => null);
        const dirMtimeMs = dirStat?.mtimeMs ?? -1;
        const checkNow = Date.now();
        const sniffCacheWindowMs = isActiveSearch ? 800 : 2500;
        if (
          host.sniffDirCache &&
          checkNow - host.sniffDirCache.at < sniffCacheWindowMs &&
          host.sniffDirCache.dirMtimeMs === dirMtimeMs
        ) {
          return host.sniffDirCache.allEntries;
        }
        let dbEntries: Array<{ file: string; id: string }>;
        if (dirStat && host.sniffDirListCache && host.sniffDirListCache.dirMtimeMs === dirStat.mtimeMs) {
          dbEntries = host.sniffDirListCache.dbEntries;
        } else {
          const files = await readdir(host.conversationsDir).catch(() => [] as string[]);
          dbEntries = [];
          for (const file of files) {
            if (!file.endsWith('.db') || file.length < 39) continue;
            const potentialChildId = file.slice(0, -3).toLowerCase();
            if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(potentialChildId)) {
              dbEntries.push({ file, id: potentialChildId });
            }
          }
          if (dirStat && host.cacheGeneration === sniffGen) {
            host.sniffDirListCache = { dirMtimeMs: dirStat.mtimeMs, dbEntries };
          }
        }
        const found: Array<{ id: string; mtimeMs: number }> = [];
        for (let i = 0; i < dbEntries.length; i += 48) {
          const batch = dbEntries.slice(i, i + 48);
          await Promise.all(batch.map(async ({ file, id: potentialChildId }) => {
            const fullChildPath = join(host.conversationsDir, file);
            const [st, walSt] = await Promise.all([
              lstat(fullChildPath).catch(() => null),
              lstat(`${fullChildPath}-wal`).catch(() => null),
            ]);
            if (!st || !st.isFile() || st.isSymbolicLink()) return;
            const latestMtime = Math.max(st.mtimeMs, walSt?.mtimeMs ?? 0);
            found.push({ id: potentialChildId, mtimeMs: latestMtime });
          }));
        }
        if (host.cacheGeneration === sniffGen) {
          host.sniffDirCache = { at: checkNow, dirMtimeMs, allEntries: found };
        }
        return found;
      } finally {
        if (host.cacheGeneration === sniffGen) {
          host.sniffInFlight = null;
        }
      }
    })());

    let candidateEntries: Array<{ id: string; mtimeMs: number }>;
    if (isActiveSearch) {
      candidateEntries = allEntries.filter((e) => nowMs - e.mtimeMs <= ACTIVE_DB_RECENCY_MS);
    } else {
      if (host.cacheGeneration === callCacheGen) {
        if (host.coldSniffedByDb.size >= MAX_CACHED_CONVERSATIONS && !host.coldSniffedByDb.has(dbPath)) {
          const oldestCold = host.coldSniffedByDb.keys().next().value;
          if (oldestCold !== undefined) host.coldSniffedByDb.delete(oldestCold);
        }
        host.coldSniffedByDb.set(dbPath, { fileId: mainState.fileId, stepCount: mainState.steps.length });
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
        const rejectedMtime = host.rejectedSniffMtimeByKey.get(rejectKey);
        if (rejectedMtime !== undefined && rejectedMtime >= candidateMtime) continue;
        candidateChildIds.add(potentialChildId);
      }
    }
  } catch {}
}

export function normalizeSubagentContextSteps(
  ownSteps: ParsedConversationStep[],
  verifiedChildIds: ReadonlySet<string>,
  activeVerifiedChildIds: ReadonlySet<string>,
  activeChildSubagents: number,
  failedChildCount: number
): ParsedConversationStep[] {
  if (verifiedChildIds.size === 0) return ownSteps;
  let latestMainModelStepPos = -1;
  for (let i = ownSteps.length - 1; i >= 0; i--) {
    if (ownSteps[i]!.stepType === 15) {
      latestMainModelStepPos = i;
      break;
    }
  }
  return ownSteps.map((step, idx) => {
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
  });
}
