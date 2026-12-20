import type { CDP } from '../cdp.js';
import type { ApiPricingEntry } from '../pricing.js';
import type {
  ConversationHudMetrics,
  HudActivityPhase,
  HudPaneKind,
  ParsedExecutorMetadata,
} from './types.js';
import { buildConversationHudMetrics } from './metrics-engine.js';
import {
  computeRemoteConversationHudMetrics,
  isRemoteChildTrajectoryTerminal,
  isStrictSubagentSummary,
  type RemoteGenMetadataRecord,
  type RemoteRpcClientLike,
  type RemoteStepRecord,
  type RemoteTrajectorySummary,
} from '../ssh-remote-rpc.js';

export const MAX_REMOTE_SESSION_CACHE_ENTRIES = 64;
export const REMOTE_ACTIVE_POLL_INTERVAL_MS = 600;
export const REMOTE_IDLE_POLL_INTERVAL_MS = 8000;
export const ACTIVITY_GRACE_WINDOW_MS = 15_000;
const MAX_REMOTE_MASK_KEYS = 128;

export interface AttachedTargetEntry {
  cdp: CDP;
  getContextId: () => number | undefined;
  sourceKind: 'local' | 'remote';
  remoteKey?: string;
  hostLabel?: string;
  origin?: string;
  rpcClient?: RemoteRpcClientLike;
}

export interface RemoteChildTrajectoryCache {
  cascadeId: string;
  summary?: RemoteTrajectorySummary | null;
  steps: RemoteStepRecord[];
  generatorMetadata: RemoteGenMetadataRecord[];
  signature?: string;
  isTerminal?: boolean;
}

export interface RemoteRpcSessionCacheEntry {
  cacheKey: string;
  remoteKey: string;
  origin: string;
  conversationId: string;
  summary?: RemoteTrajectorySummary | null;
  steps: RemoteStepRecord[];
  generatorMetadata: RemoteGenMetadataRecord[];
  executorMetadata?: ParsedExecutorMetadata | null;
  childTrajectories: RemoteChildTrajectoryCache[];
  childCursor?: number;
  hasUncollectedChildren?: boolean;
  failedChildCount: number;
  lastMetrics: ConversationHudMetrics;
  lastSuccessAt: number;
  isStale: boolean;
  idleMetricsContextKey?: string;
  idlePricingTableRef?: Record<string, ApiPricingEntry>;
}

export interface ActivePaneSession {
  targetId: string;
  paneSlotId: string;
  paneKind?: HudPaneKind;
  cascadeId: string;
  conversationId: string;
  sessionRevision: number;
  metricsSequence: number;
  modelId: string;
  modelCapacity?: number;
  foregroundStreaming: boolean;
  isStreaming: boolean;
  activityPhase: HudActivityPhase;
  isSubagentRunning: boolean;
  runningSubagentCount: number;
  childConversationIds: string[];
  lastUpdatedAt: number;
  lastMetricsKey: string;
  lastActivityAt: number;
  autoHealAttempts?: number;
}

export interface RemoteHudBridgeHost {
  readonly disposed: boolean;
  readonly privacyMaskAccounts: boolean;
  readonly activePanes: Map<string, ActivePaneSession>;
  readonly remoteSessionCache: Map<string, RemoteRpcSessionCacheEntry>;
  readonly remoteMaskIndexByKey: Map<string, number>;
  nextRemoteMaskIndex: number;
  nextSequence(): number;
  resolvePricingForRemote(): Promise<Record<string, ApiPricingEntry> | undefined>;
  commitMetricsIfChanged(
    paneKey: string,
    session: ActivePaneSession,
    metrics: ConversationHudMetrics,
    nextSeq: number,
    forcePush: boolean
  ): Promise<void>;
}

export function buildRemoteCacheKey(remoteKey: string, origin: string, conversationId: string): string {
  return `${remoteKey}::${origin}::${conversationId}`;
}

function buildIdleMetricsContextKey(
  session: ActivePaneSession,
  host: RemoteHudBridgeHost,
  target: AttachedTargetEntry,
): string {
  const hostLabel = host.privacyMaskAccounts ? '' : (target.hostLabel ?? '');
  return `${session.paneSlotId}|${session.sessionRevision}|${session.modelId}|${session.modelCapacity ?? ''}|${host.privacyMaskAccounts ? '1' : '0'}|${hostLabel}`;
}

export function setRemoteCacheEntry(
  cache: Map<string, RemoteRpcSessionCacheEntry>,
  entry: RemoteRpcSessionCacheEntry
): void {
  if (cache.has(entry.cacheKey)) {
    cache.delete(entry.cacheKey);
  }
  cache.set(entry.cacheKey, entry);
  while (cache.size > MAX_REMOTE_SESSION_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (!oldestKey) break;
    cache.delete(oldestKey);
  }
}

export function purgeRemoteCacheForDifferentOrigin(
  cache: Map<string, RemoteRpcSessionCacheEntry>,
  remoteKey: string,
  nextOrigin: string
): void {
  if (!remoteKey || !nextOrigin) return;
  for (const [key, entry] of cache.entries()) {
    if (entry.remoteKey === remoteKey && entry.origin !== nextOrigin) {
      cache.delete(key);
    }
  }
}

export function resolveRemoteMaskIndex(
  host: RemoteHudBridgeHost,
  target: AttachedTargetEntry
): number {
  const cleanHost = (target.hostLabel || '').trim().toLowerCase();
  const stableKey =
    cleanHost && cleanHost !== 'ssh-host' && cleanHost !== 'ssh host' && cleanHost !== 'remote'
      ? `host:${cleanHost}`
      : (target.remoteKey || target.origin || 'remote').trim().toLowerCase();
  const existing = host.remoteMaskIndexByKey.get(stableKey);
  if (existing !== undefined) return existing;
  while (host.remoteMaskIndexByKey.size >= MAX_REMOTE_MASK_KEYS) {
    const oldest = host.remoteMaskIndexByKey.keys().next().value;
    if (oldest === undefined) break;
    host.remoteMaskIndexByKey.delete(oldest);
  }
  const next = host.nextRemoteMaskIndex++;
  host.remoteMaskIndexByKey.set(stableKey, next);
  return next;
}

export function applyRemoteHostPrivacyFields(
  host: RemoteHudBridgeHost,
  metrics: ConversationHudMetrics,
  target: AttachedTargetEntry
): ConversationHudMetrics {
  metrics.privacyMaskAccounts = host.privacyMaskAccounts;
  if (host.privacyMaskAccounts) {
    delete metrics.remoteHostLabel;
    metrics.remoteHostMaskIndex = resolveRemoteMaskIndex(host, target);
  } else {
    delete metrics.remoteHostMaskIndex;
    if (target.hostLabel) {
      metrics.remoteHostLabel = target.hostLabel;
    } else {
      delete metrics.remoteHostLabel;
    }
  }
  return metrics;
}

export function buildRemoteUnbridgedMetrics(
  host: RemoteHudBridgeHost,
  session: ActivePaneSession,
  target: AttachedTargetEntry,
  nextSeq: number
): ConversationHudMetrics {
  const metrics = buildConversationHudMetrics({
    conversationId: session.conversationId,
    paneSlotId: session.paneSlotId,
    sessionRevision: session.sessionRevision,
    metricsSequence: nextSeq,
    availability: 'remote_unbridged',
    observedAt: null,
    lastSuccessAt: null,
    isStreaming: session.foregroundStreaming,
    activityPhase: session.activityPhase,
    isSubagentRunning: session.isSubagentRunning,
    runningSubagentCount: session.runningSubagentCount,
    modelId: session.modelId,
    modelCapacity: session.modelCapacity,
    steps: [],
  });
  metrics.sourceKind = 'remote';
  return applyRemoteHostPrivacyFields(host, metrics, target);
}

export async function refreshRemotePaneMetricsForHost(
  host: RemoteHudBridgeHost,
  paneKey: string,
  session: ActivePaneSession,
  target: AttachedTargetEntry,
  forcePush: boolean,
  recomputeFromCacheOnly = false,
  sharedTrajectoriesRes?: Awaited<ReturnType<RemoteRpcClientLike['getAllCascadeTrajectories']>>
): Promise<void> {
  const isSessionStillActive = (): boolean =>
    !host.disposed && host.activePanes.get(paneKey) === session;
  const remoteKey = target.remoteKey ?? session.targetId;
  const origin = target.origin ?? '';
  const cacheKey = buildRemoteCacheKey(remoteKey, origin, session.conversationId);
  const cached = origin ? host.remoteSessionCache.get(cacheKey) : undefined;
  const pricingTable = await host.resolvePricingForRemote();
  if (!isSessionStillActive()) return;

  if (recomputeFromCacheOnly) {
    const nextSeq = host.nextSequence();
    if (cached) {
      const recomputed = computeRemoteConversationHudMetrics({
        conversationId: session.conversationId,
        paneSlotId: session.paneSlotId,
        sessionRevision: session.sessionRevision,
        metricsSequence: nextSeq,
        availability: cached.isStale
          ? 'remote_stale'
          : cached.failedChildCount > 0 || cached.hasUncollectedChildren
          ? 'partial'
          : 'ready',
        observedAt: cached.lastSuccessAt,
        lastSuccessAt: cached.lastSuccessAt,
        allowDbActiveStepInference: !cached.isStale,
        isStreaming: cached.isStale ? false : session.foregroundStreaming,
        activityPhase: cached.isStale ? 'idle' : session.activityPhase,
        isSubagentRunning: cached.isStale ? false : session.isSubagentRunning,
        runningSubagentCount: cached.isStale ? 0 : session.runningSubagentCount,
        modelId: session.modelId,
        modelCapacity: session.modelCapacity,
        pricingTable,
        summary: cached.summary,
        steps: cached.steps,
        generatorMetadata: cached.generatorMetadata,
        executorMetadata: cached.executorMetadata,
        childTrajectories: cached.childTrajectories,
        failedChildCount: cached.failedChildCount,
        remoteHostLabel: host.privacyMaskAccounts ? undefined : target.hostLabel,
      });
      applyRemoteHostPrivacyFields(host, recomputed, target);
      cached.lastMetrics = recomputed;
      setRemoteCacheEntry(host.remoteSessionCache, cached);
      await host.commitMetricsIfChanged(paneKey, session, recomputed, nextSeq, forcePush);
      return;
    }
    const unbridged = buildRemoteUnbridgedMetrics(host, session, target, nextSeq);
    await host.commitMetricsIfChanged(paneKey, session, unbridged, nextSeq, forcePush);
    return;
  }

  const rpc = target.rpcClient;
  if (!rpc) {
    const nextSeq = host.nextSequence();
    const unbridged = buildRemoteUnbridgedMetrics(host, session, target, nextSeq);
    await host.commitMetricsIfChanged(paneKey, session, unbridged, nextSeq, forcePush);
    return;
  }

  const fallbackToStaleOrUnbridged = async (authExpired: boolean): Promise<void> => {
    if (!isSessionStillActive()) return;
    const nextSeq = host.nextSequence();
    if (!authExpired && cached && origin) {
      cached.isStale = true;
      setRemoteCacheEntry(host.remoteSessionCache, cached);
      const staleMetrics = computeRemoteConversationHudMetrics({
        conversationId: session.conversationId,
        paneSlotId: session.paneSlotId,
        sessionRevision: session.sessionRevision,
        metricsSequence: nextSeq,
        availability: 'remote_stale',
        observedAt: cached.lastSuccessAt,
        lastSuccessAt: cached.lastSuccessAt,
        allowDbActiveStepInference: false,
        isStreaming: false,
        activityPhase: 'idle',
        isSubagentRunning: false,
        runningSubagentCount: 0,
        modelId: session.modelId,
        modelCapacity: session.modelCapacity,
        pricingTable,
        summary: cached.summary,
        steps: cached.steps,
        generatorMetadata: cached.generatorMetadata,
        executorMetadata: cached.executorMetadata,
        childTrajectories: cached.childTrajectories,
        failedChildCount: cached.failedChildCount,
        remoteHostLabel: host.privacyMaskAccounts ? undefined : target.hostLabel,
      });
      applyRemoteHostPrivacyFields(host, staleMetrics, target);
      cached.lastMetrics = staleMetrics;
      await host.commitMetricsIfChanged(paneKey, session, staleMetrics, nextSeq, forcePush);
      return;
    }
    const unbridged = buildRemoteUnbridgedMetrics(host, session, target, nextSeq);
    await host.commitMetricsIfChanged(paneKey, session, unbridged, nextSeq, forcePush);
  };

  const isTrulyIdleForFastCheck = Boolean(
    session.lastActivityAt && Date.now() - session.lastActivityAt >= ACTIVITY_GRACE_WINDOW_MS
  );
  const canFastCheckSummary = Boolean(
    !forcePush &&
    isTrulyIdleForFastCheck &&
    cached &&
    !cached.isStale &&
    cached.failedChildCount === 0 &&
    !cached.hasUncollectedChildren &&
    cached.summary &&
    cached.summary.lastModifiedTime &&
    !session.foregroundStreaming &&
    !session.isSubagentRunning &&
    !cached.lastMetrics?.isStreaming &&
    !cached.lastMetrics?.isSubagentRunning
  );

  let trajectoriesRes: Awaited<ReturnType<RemoteRpcClientLike['getAllCascadeTrajectories']>>;
  let stepsRes: Awaited<ReturnType<RemoteRpcClientLike['getTrajectorySteps']>>;
  let genRes: Awaited<ReturnType<RemoteRpcClientLike['getGeneratorMetadata']>>;
  let execMetaRes:
    | Awaited<ReturnType<NonNullable<RemoteRpcClientLike['getExecutorMetadata']>>>
    | { ok: true; data: ParsedExecutorMetadata | null; latencyMs: number };

  if (canFastCheckSummary && cached) {
    trajectoriesRes = sharedTrajectoriesRes ?? (await rpc.getAllCascadeTrajectories());
    if (!isSessionStillActive()) return;
    if (trajectoriesRes.authExpired) {
      await fallbackToStaleOrUnbridged(true);
      return;
    }
    if (trajectoriesRes.ok) {
      const allSum = trajectoriesRes.data;
      const sameModifiedTime = (a: unknown, b: unknown): boolean =>
        a === b || (typeof a === 'object' && a !== null && typeof b === 'object' && b !== null && JSON.stringify(a) === JSON.stringify(b));
      const nextMain = allSum.find((s) => s.cascadeId === session.conversationId) ?? null;
      if (
        nextMain &&
        cached.summary &&
        nextMain.stepCount === cached.summary.stepCount &&
        sameModifiedTime(nextMain.lastModifiedTime, cached.summary.lastModifiedTime) &&
        nextMain.status === cached.summary.status
      ) {
        const sumMap = new Map(allSum.map((s) => [s.cascadeId, s]));
        const lineage = new Set<string>([session.conversationId]);
        const nextChildIds = new Set<string>();
        let expanded = true;
        while (expanded) {
          expanded = false;
          for (const s of allSum) {
            if (nextChildIds.has(s.cascadeId) || s.cascadeId === session.conversationId) continue;
            if (!isStrictSubagentSummary(s.cascadeId, s)) continue;
            if (
              (s.parentConversationId && lineage.has(s.parentConversationId)) ||
              (s.rootConversationId && lineage.has(s.rootConversationId))
            ) {
              nextChildIds.add(s.cascadeId);
              lineage.add(s.cascadeId);
              expanded = true;
            }
          }
        }
        const prevChildren = cached.childTrajectories;
        const childrenUnchanged =
          nextChildIds.size === prevChildren.length &&
          prevChildren.every((pc) => {
            if (!nextChildIds.has(pc.cascadeId)) return false;
            const ns = sumMap.get(pc.cascadeId);
            return Boolean(
              ns &&
              pc.summary &&
              ns.stepCount === pc.summary.stepCount &&
              sameModifiedTime(ns.lastModifiedTime, pc.summary.lastModifiedTime) &&
              ns.status === pc.summary.status
            );
          });
        if (childrenUnchanged) {
          const nextSeq = host.nextSequence();
          const nowMs = Date.now();
          cached.lastSuccessAt = nowMs;
          const idleContextKey = buildIdleMetricsContextKey(session, host, target);
          const prev = cached.lastMetrics;
          const canReuseIdleMetrics =
            prev.availability === 'ready' &&
            !prev.isStreaming &&
            prev.activityPhase === 'idle' &&
            !prev.isSubagentRunning &&
            (prev.runningSubagentCount ?? 0) === 0 &&
            (prev.failedChildCount ?? 0) === 0 &&
            cached.idleMetricsContextKey === idleContextKey &&
            cached.idlePricingTableRef === pricingTable;
          const nextMetrics: ConversationHudMetrics = canReuseIdleMetrics
            ? {
                ...prev,
                metricsSequence: nextSeq,
                lastSuccessAt: nowMs,
              }
            : computeRemoteConversationHudMetrics({
                conversationId: session.conversationId,
                paneSlotId: session.paneSlotId,
                sessionRevision: session.sessionRevision,
                metricsSequence: nextSeq,
                availability: 'ready',
                observedAt: nowMs,
                lastSuccessAt: nowMs,
                allowDbActiveStepInference: false,
                isStreaming: false,
                activityPhase: 'idle',
                isSubagentRunning: false,
                runningSubagentCount: 0,
                modelId: session.modelId,
                modelCapacity: session.modelCapacity,
                pricingTable,
                summary: nextMain,
                steps: cached.steps,
                generatorMetadata: cached.generatorMetadata,
                executorMetadata: cached.executorMetadata,
                childTrajectories: cached.childTrajectories,
                failedChildCount: 0,
                remoteHostLabel: host.privacyMaskAccounts ? undefined : target.hostLabel,
              });
          applyRemoteHostPrivacyFields(host, nextMetrics, target);
          cached.summary = nextMain;
          cached.lastMetrics = nextMetrics;
          cached.idleMetricsContextKey = idleContextKey;
          cached.idlePricingTableRef = pricingTable;
          setRemoteCacheEntry(host.remoteSessionCache, cached);
          await host.commitMetricsIfChanged(paneKey, session, nextMetrics, nextSeq, false);
          return;
        }
      }
    }
    [stepsRes, genRes, execMetaRes] = await Promise.all([
      rpc.getTrajectorySteps(session.conversationId, 0),
      rpc.getGeneratorMetadata(session.conversationId, 0),
      typeof rpc.getExecutorMetadata === 'function'
        ? rpc.getExecutorMetadata(session.conversationId)
        : Promise.resolve({ ok: true as const, data: null as ParsedExecutorMetadata | null, latencyMs: 0 }),
    ]);
  } else {
    [trajectoriesRes, stepsRes, genRes, execMetaRes] = await Promise.all([
      sharedTrajectoriesRes ? Promise.resolve(sharedTrajectoriesRes) : rpc.getAllCascadeTrajectories(),
      rpc.getTrajectorySteps(session.conversationId, 0),
      rpc.getGeneratorMetadata(session.conversationId, 0),
      typeof rpc.getExecutorMetadata === 'function'
        ? rpc.getExecutorMetadata(session.conversationId)
        : Promise.resolve({ ok: true as const, data: null as ParsedExecutorMetadata | null, latencyMs: 0 }),
    ]);
  }

  if (!isSessionStillActive()) return;

  const hasAuthExpired = (res: { ok: boolean; authExpired?: boolean }): boolean =>
    Boolean(res.authExpired);
  const isCompleteOk = (res: { ok: boolean; complete?: boolean }): boolean =>
    res.ok && res.complete !== false;

  if (
    hasAuthExpired(trajectoriesRes) ||
    hasAuthExpired(stepsRes) ||
    hasAuthExpired(genRes) ||
    hasAuthExpired(execMetaRes)
  ) {
    await fallbackToStaleOrUnbridged(true);
    return;
  }

  if (!stepsRes.ok && !genRes.ok) {
    await fallbackToStaleOrUnbridged(false);
    return;
  }

  const trajectoriesFailed = !trajectoriesRes.ok;
  const allSummaries = trajectoriesRes.ok ? trajectoriesRes.data : [];
  const mainSummary = trajectoriesRes.ok
    ? (allSummaries.find(s => s.cascadeId === session.conversationId) ?? null)
    : (cached?.summary ?? null);
  const summaryById = new Map(allSummaries.map(s => [s.cascadeId, s]));
  const childIdSet = new Set<string>();
  if (trajectoriesFailed) {
    // HR-03: GetAllCascadeTrajectories 瞬时超时时保留缓存中的已发现子轨迹，防止 BTW/子智能体归零闪烁
    for (const prevChild of cached?.childTrajectories ?? []) {
      if (!prevChild.cascadeId || prevChild.cascadeId === session.conversationId) continue;
      childIdSet.add(prevChild.cascadeId);
      if (prevChild.summary && !summaryById.has(prevChild.cascadeId)) {
        summaryById.set(prevChild.cascadeId, prevChild.summary);
      }
    }
  } else {
    const lineageIds = new Set<string>([session.conversationId]);
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const sum of allSummaries) {
        if (childIdSet.has(sum.cascadeId) || sum.cascadeId === session.conversationId) continue;
        if (!isStrictSubagentSummary(sum.cascadeId, sum)) continue;
        if (
          (sum.parentConversationId && lineageIds.has(sum.parentConversationId)) ||
          (sum.rootConversationId && lineageIds.has(sum.rootConversationId))
        ) {
          childIdSet.add(sum.cascadeId);
          lineageIds.add(sum.cascadeId);
          expanded = true;
        }
      }
    }
    for (const hintId of session.childConversationIds) {
      if (!hintId || hintId === session.conversationId || childIdSet.has(hintId)) continue;
      const cSum = summaryById.get(hintId);
      if (
        cSum &&
        isStrictSubagentSummary(cSum.cascadeId, cSum) &&
        ((cSum.parentConversationId && lineageIds.has(cSum.parentConversationId)) ||
          (cSum.rootConversationId && lineageIds.has(cSum.rootConversationId)))
      ) {
        childIdSet.add(cSum.cascadeId);
      }
    }
  }
  childIdSet.delete(session.conversationId);

  const allChildIds = [...childIdSet];
  const cachedByChildId = new Map(
    (cached?.childTrajectories ?? []).map(entry => [entry.cascadeId, entry])
  );
  const buildChildSignature = (cSum: RemoteTrajectorySummary | null | undefined): string => {
    if (!cSum) return '';
    const count = Number(cSum.stepCount) || 0;
    const lastMod = cSum.lastModifiedTime !== undefined ? JSON.stringify(cSum.lastModifiedTime) : '';
    const statusStr = cSum.status !== undefined ? String(cSum.status) : '';
    return `${count}|${lastMod}|${statusStr}`;
  };

  const childTrajectoriesById = new Map<string, RemoteChildTrajectoryCache>();
  const needFetchIds: string[] = [];
  for (const cid of allChildIds) {
    const cSum = summaryById.get(cid) ?? null;
    const prevChild = cachedByChildId.get(cid);
    const sig = buildChildSignature(cSum);
    if (prevChild?.isTerminal && sig && sig !== '0||' && prevChild.signature === sig) {
      childTrajectoriesById.set(cid, {
        ...prevChild,
        summary: cSum ?? prevChild.summary,
      });
    } else {
      needFetchIds.push(cid);
    }
  }

  const REMOTE_CHILD_FETCH_BUDGET = 32;
  let childIdsToFetch = needFetchIds;
  let nextChildCursor = 0;
  let uncollectedChildCount = 0;
  if (needFetchIds.length > REMOTE_CHILD_FETCH_BUDGET) {
    const startIdx = (cached?.childCursor ?? 0) % needFetchIds.length;
    const rotated = [...needFetchIds.slice(startIdx), ...needFetchIds.slice(0, startIdx)];
    childIdsToFetch = rotated.slice(0, REMOTE_CHILD_FETCH_BUDGET);
    nextChildCursor = (startIdx + childIdsToFetch.length) % needFetchIds.length;
    for (const deferredCid of rotated.slice(REMOTE_CHILD_FETCH_BUDGET)) {
      const prevChild = cachedByChildId.get(deferredCid);
      if (prevChild) {
        childTrajectoriesById.set(deferredCid, prevChild);
      } else {
        uncollectedChildCount++;
      }
    }
  }

  const mainPartial =
    trajectoriesFailed || !isCompleteOk(stepsRes) || !isCompleteOk(genRes) || !execMetaRes.ok;
  let failedChildCount = mainPartial ? 1 : 0;

  if (childIdsToFetch.length > 0) {
    const REMOTE_CHILD_BATCH_SIZE = 4;
    for (let i = 0; i < childIdsToFetch.length; i += REMOTE_CHILD_BATCH_SIZE) {
      if (!isSessionStillActive()) return;
      const batch = childIdsToFetch.slice(i, i + REMOTE_CHILD_BATCH_SIZE);
      const childResults = await Promise.all(
        batch.map(async cid => {
          const cSum = summaryById.get(cid) ?? null;
          const [cSteps, cGen] = await Promise.all([
            rpc.getTrajectorySteps(cid, 0, cSum?.stepCount ?? 0),
            rpc.getGeneratorMetadata(cid, 0),
          ]);
          return { cid, cSum, cSteps, cGen };
        })
      );
      if (!isSessionStillActive()) return;
      for (const item of childResults) {
        if (hasAuthExpired(item.cSteps) || hasAuthExpired(item.cGen)) {
          await fallbackToStaleOrUnbridged(true);
          return;
        }
        const prevChild = cachedByChildId.get(item.cid);
        const childCompleteOk = isCompleteOk(item.cSteps) && isCompleteOk(item.cGen);
        if (!childCompleteOk) {
          failedChildCount++;
        }
        if (!item.cSteps.ok && !item.cGen.ok) {
          if (prevChild) {
            childTrajectoriesById.set(item.cid, prevChild);
          }
          continue;
        }
        const stepsData = item.cSteps.ok ? item.cSteps.data : (prevChild?.steps ?? []);
        const genData = item.cGen.ok ? item.cGen.data : (prevChild?.generatorMetadata ?? []);
        const sig = buildChildSignature(item.cSum);
        const isTerminal =
          childCompleteOk && Boolean(sig) && sig !== '0||' && isRemoteChildTrajectoryTerminal(item.cSum, stepsData);
        childTrajectoriesById.set(item.cid, {
          cascadeId: item.cid,
          summary: item.cSum ?? prevChild?.summary ?? null,
          steps: stepsData,
          generatorMetadata: genData,
          ...(sig ? { signature: sig } : {}),
          isTerminal,
        });
      }
    }
  }

  if (!isSessionStillActive()) return;

  const childTrajectories = allChildIds
    .map(cid => childTrajectoriesById.get(cid))
    .filter((entry): entry is RemoteChildTrajectoryCache => Boolean(entry));
  const hasUncollectedChildren = uncollectedChildCount > 0;

  // HR-07: RPC 采集全部完成后再分配权威提交序号，避免并发 recomputeFromCacheOnly 超车丢弃鲜活数据
  const nextSeq = host.nextSequence();
  const nowMs = Date.now();
  // HR-03: 主轨迹单端失败时回退旧缓存，防止空数组覆写污染 remoteSessionCache
  const steps = stepsRes.ok ? stepsRes.data : (cached?.steps ?? []);
  const generatorMetadata = genRes.ok ? genRes.data : (cached?.generatorMetadata ?? []);
  const executorMetadata = execMetaRes.ok ? execMetaRes.data : (cached?.executorMetadata ?? null);
  const metrics = computeRemoteConversationHudMetrics({
    conversationId: session.conversationId,
    paneSlotId: session.paneSlotId,
    sessionRevision: session.sessionRevision,
    metricsSequence: nextSeq,
    availability: failedChildCount > 0 || hasUncollectedChildren ? 'partial' : 'ready',
    observedAt: nowMs,
    lastSuccessAt: nowMs,
    isStreaming: session.foregroundStreaming,
    activityPhase: session.activityPhase,
    isSubagentRunning: session.isSubagentRunning,
    runningSubagentCount: session.runningSubagentCount,
    modelId: session.modelId,
    modelCapacity: session.modelCapacity,
    pricingTable,
    summary: mainSummary,
    steps,
    generatorMetadata,
    executorMetadata,
    childTrajectories,
    failedChildCount,
    remoteHostLabel: host.privacyMaskAccounts ? undefined : target.hostLabel,
  });
  applyRemoteHostPrivacyFields(host, metrics, target);

  if (origin) {
    setRemoteCacheEntry(host.remoteSessionCache, {
      cacheKey,
      remoteKey,
      origin,
      conversationId: session.conversationId,
      summary: mainSummary,
      steps,
      generatorMetadata,
      executorMetadata,
      childTrajectories,
      childCursor: nextChildCursor,
      hasUncollectedChildren,
      failedChildCount,
      lastMetrics: metrics,
      lastSuccessAt: nowMs,
      isStale: false,
      idleMetricsContextKey: buildIdleMetricsContextKey(session, host, target),
      idlePricingTableRef: pricingTable,
    });
  }

  await host.commitMetricsIfChanged(paneKey, session, metrics, nextSeq, forcePush);
}
