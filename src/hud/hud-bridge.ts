import type { CDP } from '../cdp.js';
import type { ApiPricingEntry } from '../pricing.js';
import type {
  ConversationHudMetrics,
  HudClientEvent,
  ICdpHudBridge,
} from './types.js';
import { ConversationMetricsEngine } from './metrics-engine.js';
import type { RemoteRpcClientLike } from '../ssh-remote-rpc.js';
import {
  buildActivePaneSessionFromEvent,
  computeMetricsFingerprint,
  computeNextPollDelayMs,
  extractConversationIdFromDbFilename,
  HudFsWatchController,
  selectDuePolls,
} from './hud-bridge-fs-watch.js';
import {
  buildRemoteUnbridgedMetrics,
  purgeRemoteCacheForDifferentOrigin,
  refreshRemotePaneMetricsForHost,
  resolveRemoteMaskIndex,
  type ActivePaneSession,
  type AttachedTargetEntry,
  type RemoteRpcSessionCacheEntry,
} from './hud-bridge-remote.js';

export { extractConversationIdFromDbFilename };
export type { ActivePaneSession };

export interface HudTargetMeta {
  sourceKind?: 'local' | 'remote';
  remoteKey?: string;
  hostLabel?: string;
  origin?: string;
  rpcClient?: RemoteRpcClientLike;
}

export const HUD_BRIDGE_BINDING_NAME = '__gravityboxHudBridge';

/**
 * CDP HUD 双向通信与多窗口/多分栏会话协调桥
 * 复用 Controller 维护的 PageSession CDP 通道与 GRAVITYBOX-localization-v1 隔离世界
 */
export class CdpHudBridge implements ICdpHudBridge {
  private readonly engine: ConversationMetricsEngine;
  private readonly targets = new Map<string, AttachedTargetEntry>();
  public readonly activePanes = new Map<string, ActivePaneSession>();
  public readonly remoteSessionCache = new Map<string, RemoteRpcSessionCacheEntry>();
  private readonly inFlightPaneRefreshes = new Map<string, ActivePaneSession>();
  private readonly inFlightSessionRefreshCounts = new WeakMap<ActivePaneSession, number>();
  private readonly pendingPaneRefreshForce = new Map<string, boolean>();
  private readonly pendingLocalPaneRefresh = new Set<string>();
  private readonly clientEventHandlers = new Set<(event: HudClientEvent) => void>();
  private pollTimer: NodeJS.Timeout | null = null;
  private pollTimerDueAt = 0;
  private readonly fsWatcher: HudFsWatchController;
  private localPollInFlight = false;
  private lastLocalPollStartedAt = 0;
  private readonly remotePollTokenByTarget = new Map<string, number>();
  private pollTokenCounter = 0;
  private readonly lastRemotePollStartedAtByTarget = new Map<string, number>();
  private sequenceCounter = Date.now();
  private readonly basePollIntervalMs: number;
  public disposed = false;
  public privacyMaskAccounts = false;
  public readonly remoteMaskIndexByKey = new Map<string, number>();
  public nextRemoteMaskIndex = 1;

  constructor(options?: {
    engine?: ConversationMetricsEngine;
    geminiDir?: string;
    conversationsDir?: string;
    stateDir?: string;
    pollIntervalMs?: number;
    privacyMaskAccounts?: boolean;
  }) {
    this.engine =
      options?.engine ??
      new ConversationMetricsEngine({
        geminiDir: options?.geminiDir,
        conversationsDir: options?.conversationsDir,
        stateDir: options?.stateDir,
      });
    const interval = options?.pollIntervalMs ?? 250;
    this.basePollIntervalMs = interval;
    this.privacyMaskAccounts = options?.privacyMaskAccounts === true;
    this.fsWatcher = new HudFsWatchController({
      isDisposed: () => this.disposed,
      getBasePollIntervalMs: () => this.basePollIntervalMs,
      getConversationsDir: () =>
        typeof (this.engine as { getConversationsDir?: unknown }).getConversationsDir === 'function'
          ? this.engine.getConversationsDir()
          : '',
      listLocalPanes: () => {
        const list: Array<{ paneKey: string; conversationId: string; childConversationIds: readonly string[] }> = [];
        for (const [paneKey, pane] of this.activePanes.entries()) {
          const target = this.targets.get(pane.targetId);
          if (!target || target.sourceKind === 'remote') continue;
          list.push({
            paneKey,
            conversationId: pane.conversationId,
            childConversationIds: pane.childConversationIds,
          });
        }
        return list;
      },
      onMatchedLocalPanes: (matchedPaneKeys, totalLocalPanes) => {
        // 仅当本次 fs.watch 覆盖了全部活跃本地分栏时才推迟全局本地周期轮询，避免单分栏持续流式输出饿死其他分栏
        if (matchedPaneKeys.length >= totalLocalPanes) {
          this.lastLocalPollStartedAt = Date.now();
        }
        for (const paneKey of matchedPaneKeys) {
          void this.refreshPaneMetrics(paneKey, false, { queueIfInFlight: true }).catch(() => {});
        }
      },
    });
  }

  public nextSequence(): number {
    return ++this.sequenceCounter;
  }

  public getPrivacyMaskAccounts(): boolean {
    return this.privacyMaskAccounts;
  }

  public async setPrivacyMaskAccounts(masked: boolean): Promise<void> {
    const next = Boolean(masked);
    if (this.privacyMaskAccounts === next) return;
    this.privacyMaskAccounts = next;
    await this.refreshAllForLocaleChange();
  }

  private clearPollTimer(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.pollTimerDueAt = 0;
  }

  public isConversationsWatcherActive(): boolean {
    return this.fsWatcher.isActive();
  }

  private scheduleNextPoll(rescheduleIfSooner = false): void {
    this.fsWatcher.sync();
    const now = Date.now();
    const delayMs = computeNextPollDelayMs({
      disposed: this.disposed,
      basePollIntervalMs: this.basePollIntervalMs,
      activePanes: this.activePanes,
      targets: this.targets,
      localPollInFlight: this.localPollInFlight,
      lastLocalPollStartedAt: this.lastLocalPollStartedAt,
      watcherActive: this.fsWatcher.isActive(),
      remotePollTokenByTarget: this.remotePollTokenByTarget,
      lastRemotePollStartedAtByTarget: this.lastRemotePollStartedAtByTarget,
      now,
    });
    if (delayMs === null) {
      this.clearPollTimer();
      return;
    }
    const targetDueAt = now + delayMs;
    if (this.pollTimer !== null) {
      if (!rescheduleIfSooner || targetDueAt >= this.pollTimerDueAt - 20) {
        return;
      }
      this.clearPollTimer();
    }
    this.pollTimerDueAt = targetDueAt;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      this.pollTimerDueAt = 0;
      const tasks = this.dispatchDuePolls(false);
      for (const task of tasks) {
        void task.catch(() => {});
      }
      this.scheduleNextPoll(false);
    }, delayMs);
    this.pollTimer.unref?.();
  }

  public isPollTimerScheduled(): boolean {
    return this.pollTimer !== null;
  }

  public updateTargetOrigin(targetId: string, nextOrigin: string): void {
    const target = this.targets.get(targetId);
    if (!target || !nextOrigin) return;
    target.origin = nextOrigin;
    if (target.sourceKind === 'remote' && target.remoteKey) {
      purgeRemoteCacheForDifferentOrigin(this.remoteSessionCache, target.remoteKey, nextOrigin);
    }
  }

  /**
   * 绑定到已连接的 CDP PageSession
   */
  public async attachToTarget(
    targetId: string,
    cdp?: CDP,
    getContextId?: () => number | undefined,
    worldName = 'GRAVITYBOX-localization-v1',
    meta?: HudTargetMeta
  ): Promise<void> {
    if (this.disposed || !cdp || !getContextId) return;
    const sourceKind: 'local' | 'remote' = meta?.sourceKind === 'remote' ? 'remote' : 'local';
    const remoteKey = meta?.remoteKey;
    const origin = meta?.origin ?? '';
    if (sourceKind === 'remote' && remoteKey && origin) {
      purgeRemoteCacheForDifferentOrigin(this.remoteSessionCache, remoteKey, origin);
    }
    this.targets.set(targetId, {
      cdp,
      getContextId,
      sourceKind,
      ...(remoteKey ? { remoteKey } : {}),
      ...(meta?.hostLabel ? { hostLabel: meta.hostLabel } : {}),
      ...(origin ? { origin } : {}),
      ...(meta?.rpcClient ? { rpcClient: meta.rpcClient } : {}),
    });
    for (const [paneKey, pane] of this.activePanes.entries()) {
      if (paneKey.startsWith(`${targetId}::`)) {
        pane.lastMetricsKey = '';
      }
    }
    this.scheduleNextPoll(true);
    try {
      await cdp.send('Runtime.addBinding', {
        name: HUD_BRIDGE_BINDING_NAME,
        executionContextName: worldName,
      });
    } catch {
      // 若已绑定或目标窗口正在切换，忽略重复绑定错误
    }
  }

  public detachTarget(targetId: string): void {
    this.targets.delete(targetId);
    this.remotePollTokenByTarget.delete(targetId);
    this.lastRemotePollStartedAtByTarget.delete(targetId);
    this.detachTargetPanes(targetId);
  }

  public detachTargetPanes(targetId: string): void {
    for (const key of this.activePanes.keys()) {
      if (key.startsWith(`${targetId}::`)) {
        this.activePanes.delete(key);
        this.inFlightPaneRefreshes.delete(key);
        this.pendingPaneRefreshForce.delete(key);
        this.pendingLocalPaneRefresh.delete(key);
      }
    }
    this.scheduleNextPoll(false);
  }

  public clearActivePanes(): void {
    this.activePanes.clear();
    this.inFlightPaneRefreshes.clear();
    this.pendingPaneRefreshForce.clear();
    this.pendingLocalPaneRefresh.clear();
    this.clearPollTimer();
    this.fsWatcher.close();
  }

  /**
   * 处理来自隔离世界 `window.__gravityboxHudBridge(jsonPayload)` 的事件
   */
  public handleRawBindingPayload(targetId: string, rawPayload: string): void {
    if (this.disposed || typeof rawPayload !== 'string' || rawPayload.length > 32_768) return;
    let parsed: HudClientEvent;
    try {
      parsed = JSON.parse(rawPayload) as HudClientEvent;
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || !['SESSION_ATTACHED', 'MODEL_CHANGED', 'STREAMING_CHANGED', 'REQUEST_REFRESH', 'SESSION_DETACHED'].includes(parsed.type)) return;

    const cascadeId = String(parsed.cascadeId || 'default-pane');
    const paneSlotId = String(parsed.paneSlotId || cascadeId);
    const conversationId = String(parsed.conversationId || '');
    const revision = parsed.sessionRevision;
    if (!conversationId || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return;

    const paneKey = `${targetId}::${paneSlotId}`;
    const existing = this.activePanes.get(paneKey);
    if (existing && (revision < existing.sessionRevision || revision === existing.sessionRevision && conversationId !== existing.conversationId)) return;

    if (!existing) {
      let targetPaneCount = 0;
      const prefix = `${targetId}::`;
      for (const key of this.activePanes.keys()) {
        if (key.startsWith(prefix)) targetPaneCount += 1;
      }
      if (targetPaneCount >= 16) return;
    }

    for (const handler of this.clientEventHandlers) {
      try {
        handler(parsed);
      } catch {}
    }

    if (parsed.type === 'SESSION_DETACHED') {
      if (!existing || revision !== existing.sessionRevision || conversationId !== existing.conversationId) return;
      this.activePanes.delete(paneKey);
      if (this.inFlightPaneRefreshes.get(paneKey) === existing) {
        this.inFlightPaneRefreshes.delete(paneKey);
      }
      this.pendingPaneRefreshForce.delete(paneKey);
      this.pendingLocalPaneRefresh.delete(paneKey);
      if (paneSlotId === cascadeId) {
        const legacyKey = `${targetId}::${cascadeId}`;
        this.activePanes.delete(legacyKey);
        if (this.inFlightPaneRefreshes.get(legacyKey) === existing) {
          this.inFlightPaneRefreshes.delete(legacyKey);
        }
        this.pendingPaneRefreshForce.delete(legacyKey);
        this.pendingLocalPaneRefresh.delete(legacyKey);
      }
      this.scheduleNextPoll(false);
      return;
    }

    const sameConv = existing && existing.conversationId === conversationId ? existing : undefined;
    const { session, isSoftWake } = buildActivePaneSessionFromEvent({
      targetId,
      paneSlotId,
      cascadeId,
      conversationId,
      revision,
      parsed,
      sameConv,
      nowMs: Date.now(),
    });

    this.activePanes.set(paneKey, session);
    this.scheduleNextPoll(true);
    if (isSoftWake) {
      void this.refreshPaneMetrics(paneKey, false, { queueIfInFlight: true }).catch(() => {});
    } else {
      void this.refreshPaneMetrics(paneKey, true).catch(() => {});
    }
  }

  public async resolvePricingForRemote(): Promise<Record<string, ApiPricingEntry> | undefined> {
    try {
      const getter = (this.engine as unknown as {
        getEffectivePricingTable?: () => Promise<Record<string, ApiPricingEntry>>;
      }).getEffectivePricingTable;
      if (typeof getter === 'function') {
        return await getter.call(this.engine);
      }
    } catch {}
    return undefined;
  }

  private isPaneStillCurrent(paneKey: string, session: ActivePaneSession, metrics: ConversationHudMetrics, seq: number): boolean {
    const latest = this.activePanes.get(paneKey);
    return Boolean(
      latest &&
      latest === session &&
      latest.conversationId === metrics.conversationId &&
      latest.sessionRevision <= metrics.sessionRevision &&
      latest.metricsSequence <= seq
    );
  }

  public async commitMetricsIfChanged(
    paneKey: string,
    session: ActivePaneSession,
    metrics: ConversationHudMetrics,
    nextSeq: number,
    forcePush: boolean
  ): Promise<void> {
    if (!this.isPaneStillCurrent(paneKey, session, metrics, nextSeq)) {
      return;
    }
    const fingerprint = computeMetricsFingerprint(metrics);
    if (!forcePush && session.lastMetricsKey === fingerprint) {
      session.metricsSequence = Math.max(session.metricsSequence, nextSeq);
      return;
    }
    const pushed = await this.pushMetricsToTarget(session.targetId, metrics);
    if (pushed && this.isPaneStillCurrent(paneKey, session, metrics, nextSeq)) {
      session.metricsSequence = Math.max(session.metricsSequence, nextSeq);
      session.lastMetricsKey = fingerprint;
      session.lastUpdatedAt = Date.now();
      session.isStreaming = Boolean(session.foregroundStreaming || metrics.isStreaming);
      session.activityPhase =
        metrics.activityPhase ?? (session.foregroundStreaming ? 'generating' : 'idle');
      if (session.foregroundStreaming || metrics.isStreaming || metrics.isSubagentRunning) {
        session.lastActivityAt = Date.now();
        this.scheduleNextPoll(true);
      }
      if (metrics.availability === 'partial' || metrics.availability === 'cached') {
        const attempts = session.autoHealAttempts ?? 0;
        if (attempts < 5) {
          session.autoHealAttempts = attempts + 1;
          session.lastActivityAt = Date.now();
          this.scheduleNextPoll(true);
        }
      } else {
        session.autoHealAttempts = 0;
      }
    }
  }

  /**
   * 计算并向指定分栏所在窗口推送最新 ConversationHudMetrics
   */
  public async refreshPaneMetrics(
    paneKey: string,
    forcePush = false,
    options?: {
      recomputeFromCacheOnly?: boolean;
      queueIfInFlight?: boolean;
      sharedTrajectoriesRes?: Awaited<ReturnType<RemoteRpcClientLike['getAllCascadeTrajectories']>>;
    }
  ): Promise<void> {
    if (this.disposed) return;
    const session = this.activePanes.get(paneKey);
    if (!session) return;

    const target = this.targets.get(session.targetId);
    const isRemote = target?.sourceKind === 'remote';
    if (isRemote && target) {
      // HR-07: 仅阻塞同一 session 的并发远端刷新；切换会话或重连产生的新 session 立即放行
      const inFlightSession = this.inFlightPaneRefreshes.get(paneKey);
      if (inFlightSession === session && !options?.recomputeFromCacheOnly) {
        if (forcePush) {
          this.pendingPaneRefreshForce.set(paneKey, true);
        }
        return;
      }
      this.inFlightPaneRefreshes.set(paneKey, session);
      this.inFlightSessionRefreshCounts.set(session, (this.inFlightSessionRefreshCounts.get(session) ?? 0) + 1);
      try {
        await refreshRemotePaneMetricsForHost(
          this,
          paneKey,
          session,
          target,
          forcePush,
          options?.recomputeFromCacheOnly === true,
          options?.sharedTrajectoriesRes
        );
      } finally {
        const nextCount = Math.max(0, (this.inFlightSessionRefreshCounts.get(session) ?? 1) - 1);
        if (nextCount === 0) {
          this.inFlightSessionRefreshCounts.delete(session);
          if (this.inFlightPaneRefreshes.get(paneKey) === session) {
            this.inFlightPaneRefreshes.delete(paneKey);
          }
        } else {
          this.inFlightSessionRefreshCounts.set(session, nextCount);
        }
        if (
          !this.disposed &&
          nextCount === 0 &&
          this.activePanes.get(paneKey) === session &&
          this.pendingPaneRefreshForce.has(paneKey)
        ) {
          const nextForce = this.pendingPaneRefreshForce.get(paneKey) ?? false;
          this.pendingPaneRefreshForce.delete(paneKey);
          void this.refreshPaneMetrics(paneKey, nextForce).catch(() => {});
        }
      }
      return;
    }

    // 本机路径复用 inFlightPaneRefreshes 对同 session 周期轮询 (forcePush=false) 去重；
    // 若由 fs.watch 明确告知磁盘有新写入 (queueIfInFlight=true)，登记待补刷标记在当前读完后立即补跑；
    // 显式事件触发 (forcePush=true) 立即推进并消费已有待补刷标记，避免产生多余第 3 轮。
    if (!forcePush && this.inFlightPaneRefreshes.get(paneKey) === session) {
      if (options?.queueIfInFlight) {
        this.pendingLocalPaneRefresh.add(paneKey);
      }
      return;
    }
    if (forcePush) {
      this.pendingLocalPaneRefresh.delete(paneKey);
    }
    this.inFlightPaneRefreshes.set(paneKey, session);
    this.inFlightSessionRefreshCounts.set(session, (this.inFlightSessionRefreshCounts.get(session) ?? 0) + 1);
    try {
      const nextSeq = ++this.sequenceCounter;
      const metrics = await this.engine.getConversationMetrics({
        conversationId: session.conversationId,
        paneSlotId: session.paneSlotId,
        sessionRevision: session.sessionRevision,
        metricsSequence: nextSeq,
        modelId: session.modelId,
        modelCapacity: session.modelCapacity,
        isStreaming: session.foregroundStreaming,
        activityPhase: session.activityPhase,
        isSubagentRunning: session.isSubagentRunning,
        runningSubagentCount: session.runningSubagentCount,
        childConversationIds: session.childConversationIds,
      });

      await this.commitMetricsIfChanged(paneKey, session, metrics, nextSeq, forcePush);
    } finally {
      const nextCount = Math.max(0, (this.inFlightSessionRefreshCounts.get(session) ?? 1) - 1);
      if (nextCount === 0) {
        this.inFlightSessionRefreshCounts.delete(session);
        if (this.inFlightPaneRefreshes.get(paneKey) === session) {
          this.inFlightPaneRefreshes.delete(paneKey);
        }
      } else {
        this.inFlightSessionRefreshCounts.set(session, nextCount);
      }
      if (
        !this.disposed &&
        nextCount === 0 &&
        this.activePanes.get(paneKey) === session &&
        this.pendingLocalPaneRefresh.delete(paneKey)
      ) {
        void this.refreshPaneMetrics(paneKey, false).catch(() => {});
      }
    }
  }

  /**
   * 广播度量数据到所有已绑定本机目标窗口（绝不向远端窗口广播本机指标）
   */
  public async broadcastMetrics(metrics: ConversationHudMetrics): Promise<void> {
    if (this.disposed) return;
    await Promise.allSettled(
      [...this.targets.entries()]
        .filter(([, target]) => target.sourceKind !== 'remote')
        .map(([targetId]) => this.pushMetricsToTarget(targetId, metrics))
    );
  }

  private async pushMetricsToTarget(
    targetId: string,
    metrics: ConversationHudMetrics
  ): Promise<boolean> {
    const target = this.targets.get(targetId);
    if (!target) return false;
    const contextId = target.getContextId();
    if (typeof contextId !== 'number' || !Number.isSafeInteger(contextId) || contextId <= 0) return false;
    const serialized = JSON.stringify(metrics);
    try {
      const accepted = await target.cdp.evaluate(
        `((m) => Boolean(globalThis.__gravityboxUpdateHudMetrics ? globalThis.__gravityboxUpdateHudMetrics(m) : globalThis.__GRAVITYBOX_HUD_V1__?.dispatchMetrics?.(m)))(${serialized})`,
        contextId
      );
      return Boolean(accepted);
    } catch {
      // 忽略窗口关闭或导航瞬间的执行上下文失效
      return false;
    }
  }

  private dispatchDuePolls(force = false): Promise<unknown>[] {
    const now = Date.now();
    const { dueLocalPaneKeys, dueRemoteTargets } = selectDuePolls({
      disposed: this.disposed,
      force,
      basePollIntervalMs: this.basePollIntervalMs,
      now,
      activePanes: this.activePanes,
      targets: this.targets,
      localPollInFlight: this.localPollInFlight,
      lastLocalPollStartedAt: this.lastLocalPollStartedAt,
      watcherActive: this.fsWatcher.isActive(),
      remotePollTokenByTarget: this.remotePollTokenByTarget,
      lastRemotePollStartedAtByTarget: this.lastRemotePollStartedAtByTarget,
    });

    const tasks: Promise<unknown>[] = [];

    if (dueLocalPaneKeys.length > 0) {
      this.localPollInFlight = true;
      this.lastLocalPollStartedAt = now;
      const localTask = Promise.allSettled(
        dueLocalPaneKeys.map((paneKey) => this.refreshPaneMetrics(paneKey, false))
      ).finally(() => {
        this.localPollInFlight = false;
        if (!this.disposed) {
          this.scheduleNextPoll(true);
        }
      });
      tasks.push(localTask);
    }

    for (const { targetId, paneKeys } of dueRemoteTargets) {
      const pollToken = ++this.pollTokenCounter;
      this.remotePollTokenByTarget.set(targetId, pollToken);
      this.lastRemotePollStartedAtByTarget.set(targetId, now);
      const targetEntry = this.targets.get(targetId);
      const remoteTask = (async () => {
        let sharedTrajectoriesRes:
          | Awaited<ReturnType<RemoteRpcClientLike['getAllCascadeTrajectories']>>
          | undefined;
        if (paneKeys.length > 1 && targetEntry?.rpcClient) {
          try {
            sharedTrajectoriesRes = await targetEntry.rpcClient.getAllCascadeTrajectories();
          } catch {}
        }
        await Promise.allSettled(
          paneKeys.map((paneKey) =>
            this.refreshPaneMetrics(paneKey, false, sharedTrajectoriesRes ? { sharedTrajectoriesRes } : undefined)
          )
        );
      })().finally(() => {
        if (this.remotePollTokenByTarget.get(targetId) === pollToken) {
          this.remotePollTokenByTarget.delete(targetId);
        }
        if (!this.disposed) {
          this.scheduleNextPoll(true);
        }
      });
      tasks.push(remoteTask);
    }

    return tasks;
  }

  /**
   * 定时增量轮询所有活跃会话：
   * - 本机窗口与各远端窗口完全独立调度（慢远端绝不阻塞本机轮询）
   * - 本机：活跃/15s宽限期 300ms，空闲 1000ms
   * - 远端：活跃/15s宽限期 1000ms，空闲 5000ms
   */
  public async pollActiveSessions(force = true): Promise<void> {
    const tasks = this.dispatchDuePolls(force);
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  }

  /**
   * 语言切换后清空各分栏指纹缓存并立即重推本地化后的 HUD 度量快照
   */
  public async refreshAllForLocaleChange(): Promise<void> {
    if (this.disposed) return;
    (this.engine as { invalidateBuiltMetricsCache?: () => void }).invalidateBuiltMetricsCache?.();
    if (this.activePanes.size === 0) return;
    for (const session of this.activePanes.values()) {
      session.lastMetricsKey = '';
    }
    await Promise.allSettled(
      [...this.activePanes.entries()].map(([paneKey, session]) => {
        const target = this.targets.get(session.targetId);
        return this.refreshPaneMetrics(
          paneKey,
          true,
          target?.sourceKind === 'remote' ? { recomputeFromCacheOnly: true } : undefined
        );
      })
    );
  }

  /**
   * 价格基准同步后使 HUD 定价缓存失效，并立即重推所有活跃分栏的度量快照
   */
  public async refreshAllForPricingChange(): Promise<void> {
    this.engine.invalidatePricingCache();
    await this.refreshAllForLocaleChange();
  }

  public onClientEvent(handler: (event: HudClientEvent) => void): void {
    this.clientEventHandlers.add(handler);
  }

  public getEngine(): ConversationMetricsEngine {
    return this.engine;
  }

  public getActivePanes(): ActivePaneSession[] {
    return [...this.activePanes.values()];
  }

  public resolveRemoteMaskIndex(target: AttachedTargetEntry): number {
    return resolveRemoteMaskIndex(this, target);
  }

  public buildRemoteUnbridgedMetrics(
    session: ActivePaneSession,
    target: AttachedTargetEntry,
    nextSeq: number
  ): ConversationHudMetrics {
    return buildRemoteUnbridgedMetrics(this, session, target, nextSeq);
  }

  public dispose(): void {
    this.disposed = true;
    this.clearPollTimer();
    this.fsWatcher.close();
    this.targets.clear();
    this.activePanes.clear();
    this.remoteMaskIndexByKey.clear();
    this.remoteSessionCache.clear();
    this.inFlightPaneRefreshes.clear();
    this.pendingPaneRefreshForce.clear();
    this.pendingLocalPaneRefresh.clear();
    this.remotePollTokenByTarget.clear();
    this.lastRemotePollStartedAtByTarget.clear();
    this.clientEventHandlers.clear();
    this.engine.clearCache();
  }
}
