import { watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import type { CDP } from '../cdp.js';
import type {
  ConversationHudMetrics,
  HudActivityPhase,
  HudClientEvent,
  HudPaneKind,
  ICdpHudBridge,
  ParsedExecutorMetadata,
} from './types.js';
import { ConversationMetricsEngine, buildConversationHudMetrics } from './metrics-engine.js';
import {
  computeRemoteConversationHudMetrics,
  isRemoteChildTrajectoryTerminal,
  isStrictSubagentSummary,
  type RemoteGenMetadataRecord,
  type RemoteRpcClientLike,
  type RemoteStepRecord,
  type RemoteTrajectorySummary,
} from '../ssh-remote-rpc.js';

export interface HudTargetMeta {
  sourceKind?: 'local' | 'remote';
  remoteKey?: string;
  hostLabel?: string;
  origin?: string;
  rpcClient?: RemoteRpcClientLike;
}

interface AttachedTargetEntry {
  cdp: CDP;
  getContextId: () => number | undefined;
  sourceKind: 'local' | 'remote';
  remoteKey?: string;
  hostLabel?: string;
  origin?: string;
  rpcClient?: RemoteRpcClientLike;
}

interface RemoteChildTrajectoryCache {
  cascadeId: string;
  summary?: RemoteTrajectorySummary | null;
  steps: RemoteStepRecord[];
  generatorMetadata: RemoteGenMetadataRecord[];
  signature?: string;
  isTerminal?: boolean;
}

interface RemoteRpcSessionCacheEntry {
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
}

const MAX_REMOTE_SESSION_CACHE_ENTRIES = 64;
const REMOTE_ACTIVE_POLL_INTERVAL_MS = 600;
const REMOTE_IDLE_POLL_INTERVAL_MS = 8000;
const LOCAL_IDLE_FALLBACK_POLL_WITH_WATCHER_MS = 4000;
const LOCAL_FS_WATCH_DEBOUNCE_MS = 60;
const MAX_LOCAL_FILE_WATCHERS = 32;

const CONVERSATION_DB_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db(?:-wal|-shm)?$/i;

export function extractConversationIdFromDbFilename(filename: unknown): string | null {
  if (typeof filename !== 'string' || !filename) return null;
  const trimmed = filename.trim();
  const matched = CONVERSATION_DB_FILE_RE.exec(trimmed);
  return matched ? matched[1]!.toLowerCase() : null;
}

export const HUD_BRIDGE_BINDING_NAME = '__gravityboxHudBridge';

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

const ACTIVITY_GRACE_WINDOW_MS = 15_000;

/**
 * CDP HUD 双向通信与多窗口/多分栏会话协调桥
 * 复用 Controller 维护的 PageSession CDP 通道与 GRAVITYBOX-localization-v1 隔离世界
 */
export class CdpHudBridge implements ICdpHudBridge {
  private readonly engine: ConversationMetricsEngine;
  private readonly targets = new Map<string, AttachedTargetEntry>();
  private readonly activePanes = new Map<string, ActivePaneSession>();
  private readonly remoteSessionCache = new Map<string, RemoteRpcSessionCacheEntry>();
  private readonly inFlightPaneRefreshes = new Map<string, ActivePaneSession>();
  private readonly inFlightSessionRefreshCounts = new WeakMap<ActivePaneSession, number>();
  private readonly pendingPaneRefreshForce = new Map<string, boolean>();
  private readonly pendingLocalPaneRefresh = new Set<string>();
  private readonly clientEventHandlers = new Set<(event: HudClientEvent) => void>();
  private pollTimer: NodeJS.Timeout | null = null;
  private pollTimerDueAt = 0;
  private conversationsWatcher: FSWatcher | null = null;
  private conversationsWatcherDir = '';
  private lastWatchedLocalConvKey = '';
  private readonly conversationFileWatchers = new Map<string, FSWatcher>();
  private fsWatchDebounceTimer: NodeJS.Timeout | null = null;
  private readonly pendingFsWatchConvIds = new Set<string>();
  private localPollInFlight = false;
  private lastLocalPollStartedAt = 0;
  private readonly remotePollTokenByTarget = new Map<string, number>();
  private pollTokenCounter = 0;
  private readonly lastRemotePollStartedAtByTarget = new Map<string, number>();
  private sequenceCounter = Date.now();
  private readonly basePollIntervalMs: number;
  private disposed = false;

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
  }

  private privacyMaskAccounts = false;
  private readonly remoteMaskIndexByKey = new Map<string, number>();
  private nextRemoteMaskIndex = 1;
  private static readonly MAX_REMOTE_MASK_KEYS = 128;

  private resolveRemoteMaskIndex(target: AttachedTargetEntry): number {
    const cleanHost = (target.hostLabel || '').trim().toLowerCase();
    const stableKey =
      cleanHost && cleanHost !== 'ssh-host' && cleanHost !== 'ssh host' && cleanHost !== 'remote'
        ? `host:${cleanHost}`
        : (target.remoteKey || target.origin || 'remote').trim().toLowerCase();
    const existing = this.remoteMaskIndexByKey.get(stableKey);
    if (existing !== undefined) return existing;
    while (this.remoteMaskIndexByKey.size >= CdpHudBridge.MAX_REMOTE_MASK_KEYS) {
      const oldest = this.remoteMaskIndexByKey.keys().next().value;
      if (oldest === undefined) break;
      this.remoteMaskIndexByKey.delete(oldest);
    }
    const next = this.nextRemoteMaskIndex++;
    this.remoteMaskIndexByKey.set(stableKey, next);
    return next;
  }

  private applyRemoteHostPrivacyFields(metrics: ConversationHudMetrics, target: AttachedTargetEntry): ConversationHudMetrics {
    metrics.privacyMaskAccounts = this.privacyMaskAccounts;
    if (this.privacyMaskAccounts) {
      delete metrics.remoteHostLabel;
      metrics.remoteHostMaskIndex = this.resolveRemoteMaskIndex(target);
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

  private closeConversationsWatcher(): void {
    if (this.fsWatchDebounceTimer) {
      clearTimeout(this.fsWatchDebounceTimer);
      this.fsWatchDebounceTimer = null;
    }
    this.pendingFsWatchConvIds.clear();
    if (this.conversationsWatcher) {
      try {
        this.conversationsWatcher.close();
      } catch {}
      this.conversationsWatcher = null;
      this.conversationsWatcherDir = '';
    }
    for (const watcher of this.conversationFileWatchers.values()) {
      try {
        watcher.close();
      } catch {}
    }
    this.conversationFileWatchers.clear();
    this.lastWatchedLocalConvKey = '';
  }

  private collectActiveLocalConversationIds(): Set<string> {
    const ids = new Set<string>();
    for (const pane of this.activePanes.values()) {
      const target = this.targets.get(pane.targetId);
      if (!target || target.sourceKind === 'remote') continue;
      const mainId = pane.conversationId.trim().toLowerCase();
      if (mainId) ids.add(mainId);
      for (const cid of pane.childConversationIds) {
        const clean = cid.trim().toLowerCase();
        if (clean) ids.add(clean);
      }
    }
    return ids;
  }

  private syncConversationFileWatchers(dir: string, forceResync = false): void {
    // Windows ReadDirectoryChangesW 已在目录级上报文件内容写入，跳过单文件句柄监听以避免锁文件冲突；
    // macOS / Linux 目录 kqueue/inotify 需要文件级 watcher 才能实时捕获已打开 .db / .db-wal 的持续追加写入。
    if (process.platform === 'win32') return;
    const activeIds = this.collectActiveLocalConversationIds();
    const convKey = `${dir}|${[...activeIds].sort().join(',')}`;
    if (!forceResync && convKey === this.lastWatchedLocalConvKey) {
      return;
    }
    const desiredPaths = new Map<string, string>();
    for (const convId of activeIds) {
      if (desiredPaths.size >= MAX_LOCAL_FILE_WATCHERS) break;
      const cleanId = convId.replace(/[^a-zA-Z0-9_-]/g, '');
      if (!cleanId) continue;
      const dbPath = join(dir, `${cleanId}.db`);
      desiredPaths.set(`${dbPath}-wal`, convId);
      if (desiredPaths.size < MAX_LOCAL_FILE_WATCHERS) {
        desiredPaths.set(dbPath, convId);
      }
    }
    for (const [filePath, watcher] of [...this.conversationFileWatchers.entries()]) {
      if (!desiredPaths.has(filePath)) {
        try {
          watcher.close();
        } catch {}
        this.conversationFileWatchers.delete(filePath);
      }
    }
    let allDesiredAttached = true;
    for (const [filePath, convId] of desiredPaths.entries()) {
      if (this.conversationFileWatchers.has(filePath)) continue;
      try {
        const fileWatcher = watch(filePath, (eventType) => {
          if (this.disposed) return;
          this.pendingFsWatchConvIds.add(convId);
          this.scheduleFsWatchFlush();
          if (eventType === 'rename' && this.conversationFileWatchers.get(filePath) === fileWatcher) {
            try {
              fileWatcher.close();
            } catch {}
            this.conversationFileWatchers.delete(filePath);
            this.lastWatchedLocalConvKey = '';
          }
        });
        fileWatcher.on('error', () => {
          if (this.conversationFileWatchers.get(filePath) === fileWatcher) {
            try {
              fileWatcher.close();
            } catch {}
            this.conversationFileWatchers.delete(filePath);
            this.lastWatchedLocalConvKey = '';
          }
        });
        fileWatcher.unref?.();
        this.conversationFileWatchers.set(filePath, fileWatcher);
      } catch {
        // 文件尚未创建（例如新会话尚未生成 -wal），不缓存已完整挂载标记，待目录事件或下次调度自动补挂
        allDesiredAttached = false;
      }
    }
    this.lastWatchedLocalConvKey = allDesiredAttached ? convKey : '';
  }

  private hasActiveLocalPane(): boolean {
    for (const pane of this.activePanes.values()) {
      const target = this.targets.get(pane.targetId);
      if (target && target.sourceKind !== 'remote') return true;
    }
    return false;
  }

  private syncConversationsWatcher(): void {
    if (this.disposed || this.basePollIntervalMs <= 0 || !this.hasActiveLocalPane()) {
      this.closeConversationsWatcher();
      return;
    }
    const dir = typeof (this.engine as { getConversationsDir?: unknown }).getConversationsDir === 'function'
      ? this.engine.getConversationsDir()
      : '';
    if (!dir) return;
    if (!this.conversationsWatcher || this.conversationsWatcherDir !== dir) {
      this.closeConversationsWatcher();
      try {
        const watcher = watch(dir, (eventType, filename) => {
          if (this.disposed) return;
          // 忽略纯 -shm 目录事件：SQLite 只读打开 WAL 库本身会刷新 -shm mtime，
          // 否则会与 sqlite-worker 形成自触发死循环；真实数据写入总会触发 .db 或 .db-wal 事件。
          if (typeof filename === 'string' && filename.trim().toLowerCase().endsWith('.db-shm')) {
            return;
          }
          const convId = extractConversationIdFromDbFilename(filename);
          if (!convId) return;
          this.pendingFsWatchConvIds.add(convId);
          const cleanId = convId.replace(/[^a-zA-Z0-9_-]/g, '');
          const missingFileWatcher =
            process.platform !== 'win32' &&
            Boolean(cleanId) &&
            (!this.conversationFileWatchers.has(join(dir, `${cleanId}.db-wal`)) ||
              !this.conversationFileWatchers.has(join(dir, `${cleanId}.db`)));
          if (eventType === 'rename' || missingFileWatcher) {
            this.syncConversationFileWatchers(dir, true);
          }
          this.scheduleFsWatchFlush();
        });
        watcher.on('error', () => {
          if (this.conversationsWatcher === watcher) {
            this.closeConversationsWatcher();
          }
        });
        watcher.unref?.();
        this.conversationsWatcher = watcher;
        this.conversationsWatcherDir = dir;
      } catch {
        this.conversationsWatcher = null;
        this.conversationsWatcherDir = '';
        return;
      }
    }
    this.syncConversationFileWatchers(dir);
  }

  private scheduleFsWatchFlush(): void {
    if (this.disposed || this.fsWatchDebounceTimer !== null) return;
    this.fsWatchDebounceTimer = setTimeout(() => {
      this.fsWatchDebounceTimer = null;
      this.flushFsWatchRefreshes();
    }, LOCAL_FS_WATCH_DEBOUNCE_MS);
    this.fsWatchDebounceTimer.unref?.();
  }

  private flushFsWatchRefreshes(): void {
    if (this.disposed) return;
    const changedIds = new Set(this.pendingFsWatchConvIds);
    this.pendingFsWatchConvIds.clear();
    if (changedIds.size === 0) return;

    const matchedPaneKeys: string[] = [];
    let totalLocalPanes = 0;
    for (const [paneKey, pane] of this.activePanes.entries()) {
      const target = this.targets.get(pane.targetId);
      if (!target || target.sourceKind === 'remote') continue;
      totalLocalPanes++;
      const paneConvLower = pane.conversationId.toLowerCase();
      if (
        changedIds.has(paneConvLower) ||
        pane.childConversationIds.some((cid) => changedIds.has(cid.toLowerCase()))
      ) {
        matchedPaneKeys.push(paneKey);
      }
    }
    if (matchedPaneKeys.length === 0) return;
    // 仅当本次 fs.watch 覆盖了全部活跃本地分栏时才推迟全局本地周期轮询，避免单分栏持续流式输出饿死其他分栏
    if (matchedPaneKeys.length >= totalLocalPanes) {
      this.lastLocalPollStartedAt = Date.now();
    }
    for (const paneKey of matchedPaneKeys) {
      void this.refreshPaneMetrics(paneKey, false, { queueIfInFlight: true }).catch(() => {});
    }
  }

  public isConversationsWatcherActive(): boolean {
    return this.conversationsWatcher !== null;
  }

  private computeNextPollDelayMs(now: number): number | null {
    if (this.disposed || this.basePollIntervalMs <= 0 || this.activePanes.size === 0) {
      return null;
    }
    let hasLocal = false;
    let anyLocalActive = false;
    const remoteActiveByTarget = new Map<string, boolean>();
    for (const pane of this.activePanes.values()) {
      const target = this.targets.get(pane.targetId);
      if (!target) continue;
      const isPaneActive = Boolean(
        pane.isStreaming ||
        pane.isSubagentRunning ||
        (pane.lastActivityAt && now - pane.lastActivityAt < ACTIVITY_GRACE_WINDOW_MS)
      );
      if (target.sourceKind === 'remote') {
        remoteActiveByTarget.set(
          pane.targetId,
          Boolean(remoteActiveByTarget.get(pane.targetId) || isPaneActive)
        );
      } else {
        hasLocal = true;
        if (isPaneActive) anyLocalActive = true;
      }
    }
    if (!hasLocal && remoteActiveByTarget.size === 0) {
      return null;
    }
    let minDelay = Number.POSITIVE_INFINITY;
    const floorMs = Math.min(50, this.basePollIntervalMs);
    if (hasLocal && !this.localPollInFlight) {
      const localInterval = anyLocalActive
        ? Math.min(this.basePollIntervalMs, this.conversationsWatcher ? 250 : 180)
        : Math.max(
            this.basePollIntervalMs,
            this.conversationsWatcher ? LOCAL_IDLE_FALLBACK_POLL_WITH_WATCHER_MS : 1000
          );
      const remaining = this.lastLocalPollStartedAt > 0
        ? Math.max(floorMs, this.lastLocalPollStartedAt + localInterval - now)
        : localInterval;
      minDelay = Math.min(minDelay, remaining);
    }
    for (const [targetId, anyRemoteActive] of remoteActiveByTarget.entries()) {
      if (this.remotePollTokenByTarget.has(targetId)) continue;
      const remoteInterval = anyRemoteActive
        ? REMOTE_ACTIVE_POLL_INTERVAL_MS
        : REMOTE_IDLE_POLL_INTERVAL_MS;
      const lastStarted = this.lastRemotePollStartedAtByTarget.get(targetId) ?? 0;
      const remaining = lastStarted > 0
        ? Math.max(floorMs, lastStarted + remoteInterval - now)
        : remoteInterval;
      minDelay = Math.min(minDelay, remaining);
    }
    if (!Number.isFinite(minDelay)) return null;
    return Math.max(floorMs, Math.min(REMOTE_IDLE_POLL_INTERVAL_MS, Math.ceil(minDelay)));
  }

  private scheduleNextPoll(rescheduleIfSooner = false): void {
    this.syncConversationsWatcher();
    const now = Date.now();
    const delayMs = this.computeNextPollDelayMs(now);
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

  private buildRemoteCacheKey(remoteKey: string, origin: string, conversationId: string): string {
    return `${remoteKey}::${origin}::${conversationId}`;
  }

  private setRemoteCacheEntry(entry: RemoteRpcSessionCacheEntry): void {
    if (this.remoteSessionCache.has(entry.cacheKey)) {
      this.remoteSessionCache.delete(entry.cacheKey);
    }
    this.remoteSessionCache.set(entry.cacheKey, entry);
    while (this.remoteSessionCache.size > MAX_REMOTE_SESSION_CACHE_ENTRIES) {
      const oldestKey = this.remoteSessionCache.keys().next().value;
      if (!oldestKey) break;
      this.remoteSessionCache.delete(oldestKey);
    }
  }

  private purgeRemoteCacheForDifferentOrigin(remoteKey: string, nextOrigin: string): void {
    if (!remoteKey || !nextOrigin) return;
    for (const [key, entry] of this.remoteSessionCache.entries()) {
      if (entry.remoteKey === remoteKey && entry.origin !== nextOrigin) {
        this.remoteSessionCache.delete(key);
      }
    }
  }

  public updateTargetOrigin(targetId: string, nextOrigin: string): void {
    const target = this.targets.get(targetId);
    if (!target || !nextOrigin) return;
    target.origin = nextOrigin;
    if (target.sourceKind === 'remote' && target.remoteKey) {
      this.purgeRemoteCacheForDifferentOrigin(target.remoteKey, nextOrigin);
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
      this.purgeRemoteCacheForDifferentOrigin(remoteKey, origin);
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
    this.closeConversationsWatcher();
  }

  /**
   * 处理来自隔离世界 `window.__gravityboxHudBridge(jsonPayload)` 的事件
   */
  public handleRawBindingPayload(targetId: string, rawPayload: string): void {
    if (this.disposed || typeof rawPayload !== 'string') return;
    let parsed: HudClientEvent;
    try {
      parsed = JSON.parse(rawPayload) as HudClientEvent;
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || !['SESSION_ATTACHED', 'MODEL_CHANGED', 'STREAMING_CHANGED', 'REQUEST_REFRESH', 'SESSION_DETACHED'].includes(parsed.type)) return;

    for (const handler of this.clientEventHandlers) {
      try {
        handler(parsed);
      } catch {}
    }

    const cascadeId = String(parsed.cascadeId || 'default-pane');
    const paneSlotId = String(parsed.paneSlotId || cascadeId);
    const conversationId = String(parsed.conversationId || '');
    if (!conversationId) return;

    const paneKey = `${targetId}::${paneSlotId}`;
    const existing = this.activePanes.get(paneKey);
    const revision = parsed.sessionRevision;
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return;
    if (existing && (revision < existing.sessionRevision || revision === existing.sessionRevision && conversationId !== existing.conversationId)) return;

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
    const nextRevision = revision;

    const isSubagentRunning =
      typeof parsed.isSubagentRunning === 'boolean'
        ? parsed.isSubagentRunning
        : sameConv
        ? sameConv.isSubagentRunning
        : false;

    const runningSubagentCount =
      typeof parsed.runningSubagentCount === 'number' && parsed.runningSubagentCount >= 0
        ? parsed.runningSubagentCount
        : isSubagentRunning
        ? Math.max(1, sameConv?.runningSubagentCount ?? 1)
        : 0;

    const childConversationIds = Array.isArray(parsed.childConversationIds)
      ? parsed.childConversationIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : sameConv
      ? sameConv.childConversationIds
      : [];

    const foregroundStreaming =
      typeof parsed.isStreaming === 'boolean'
        ? parsed.isStreaming
        : (sameConv?.foregroundStreaming ?? false);
    const resolvedStreaming = foregroundStreaming || isSubagentRunning;
    const resolvedPhase: HudActivityPhase = !foregroundStreaming
      ? 'idle'
      : parsed.activityPhase === 'generating' || parsed.activityPhase === 'executing'
      ? parsed.activityPhase
      : sameConv?.activityPhase && sameConv.activityPhase !== 'idle'
      ? sameConv.activityPhase
      : 'generating';

    const nowMs = Date.now();
    const parsedModelId =
      (typeof parsed.modelId === 'string' && parsed.modelId.trim()) ||
      sameConv?.modelId ||
      '';
    const modelChanged = Boolean(sameConv && parsedModelId && parsedModelId !== sameConv.modelId);
    const parsedModelCapacity =
      typeof parsed.modelCapacity === 'number' &&
      Number.isSafeInteger(parsed.modelCapacity) &&
      parsed.modelCapacity > 0
        ? parsed.modelCapacity
        : modelChanged
        ? undefined
        : sameConv?.modelCapacity;
    const parsedPaneKind: HudPaneKind | undefined =
      parsed.paneKind === 'main' || parsed.paneKind === 'subagent' || parsed.paneKind === 'btw'
        ? parsed.paneKind
        : sameConv?.paneKind;
    const isSoftWake = parsed.type === 'REQUEST_REFRESH' && parsed.softWake === true;
    const session: ActivePaneSession = {
      targetId,
      paneSlotId,
      ...(parsedPaneKind ? { paneKind: parsedPaneKind } : {}),
      cascadeId,
      conversationId,
      sessionRevision: nextRevision,
      metricsSequence: sameConv?.metricsSequence ?? 0,
      modelId: parsedModelId,
      ...(parsedModelCapacity !== undefined ? { modelCapacity: parsedModelCapacity } : {}),
      foregroundStreaming,
      isStreaming: resolvedStreaming,
      activityPhase: resolvedPhase,
      isSubagentRunning,
      runningSubagentCount,
      childConversationIds,
      lastUpdatedAt: nowMs,
      lastMetricsKey:
        !sameConv ||
        parsed.type === 'SESSION_ATTACHED' ||
        (parsed.type === 'REQUEST_REFRESH' && !isSoftWake) ||
        nextRevision > sameConv.sessionRevision
          ? ''
          : sameConv.lastMetricsKey,
      lastActivityAt:
        resolvedStreaming || parsed.type === 'STREAMING_CHANGED' || isSubagentRunning
          ? nowMs
          : sameConv?.lastActivityAt ?? nowMs,
      ...(sameConv?.autoHealAttempts ? { autoHealAttempts: sameConv.autoHealAttempts } : {}),
    };

    this.activePanes.set(paneKey, session);
    this.scheduleNextPoll(true);
    if (isSoftWake) {
      void this.refreshPaneMetrics(paneKey, false, { queueIfInFlight: true }).catch(() => {});
    } else {
      void this.refreshPaneMetrics(paneKey, true).catch(() => {});
    }
  }

  private buildRemoteUnbridgedMetrics(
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
    return this.applyRemoteHostPrivacyFields(metrics, target);
  }

  private async resolvePricingForRemote(): Promise<Record<string, any> | undefined> {
    try {
      const getter = (this.engine as unknown as { getEffectivePricingTable?: () => Promise<Record<string, any>> })
        .getEffectivePricingTable;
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

  private computeMetricsFingerprint(metrics: ConversationHudMetrics): string {
    const sessionForFingerprint = metrics.isStreaming
      ? {
          ...metrics.session,
          currentTurnDurationSeconds: 0,
          currentTurnDurationFormatted: '',
          currentTurnDurationFormattedEn: '',
          currentTurnDurationCompactZh: '',
          currentTurnDurationCompactEn: '',
          currentTurnModelDurationSeconds: 0,
          currentTurnToolDurationSeconds: 0,
          inFlightModelDurationSeconds: 0,
          inFlightToolDurationSeconds: 0,
          hasTurnDurationAnchor: (metrics.session.currentTurnDurationSeconds ?? 0) > 0,
          hasInFlightModelAnchor: (metrics.session.inFlightModelDurationSeconds ?? 0) > 0,
          hasInFlightToolAnchor: (metrics.session.inFlightToolDurationSeconds ?? 0) > 0,
        }
      : {
          ...metrics.session,
          currentTurnDurationSeconds: Math.round(metrics.session.currentTurnDurationSeconds ?? 0),
          currentTurnModelDurationSeconds: Math.round(metrics.session.currentTurnModelDurationSeconds ?? 0),
          currentTurnToolDurationSeconds: Math.round(metrics.session.currentTurnToolDurationSeconds ?? 0),
          inFlightModelDurationSeconds: Math.round(metrics.session.inFlightModelDurationSeconds ?? 0),
          inFlightToolDurationSeconds: Math.round(metrics.session.inFlightToolDurationSeconds ?? 0),
        };
    return JSON.stringify({
      session: sessionForFingerprint,
      tokens: metrics.tokens,
      context: metrics.context,
      availability: metrics.availability,
      sourceKind: metrics.sourceKind ?? 'local',
      remoteHostLabel: metrics.remoteHostLabel ?? '',
      privacyMaskAccounts: metrics.privacyMaskAccounts === true,
      remoteHostMaskIndex: metrics.remoteHostMaskIndex ?? 0,
      observedAt: metrics.isStreaming && metrics.availability === 'ready' ? 0 : metrics.observedAt,
      lastSuccessAt: metrics.availability === 'remote_stale' ? metrics.lastSuccessAt : undefined,
      failedChildCount: metrics.failedChildCount,
      isStreaming: metrics.isStreaming,
      activityPhase: metrics.activityPhase,
      isSubagentRunning: metrics.isSubagentRunning,
      runningSubagentCount: metrics.runningSubagentCount,
    });
  }

  private async commitMetricsIfChanged(
    paneKey: string,
    session: ActivePaneSession,
    metrics: ConversationHudMetrics,
    nextSeq: number,
    forcePush: boolean
  ): Promise<void> {
    if (!this.isPaneStillCurrent(paneKey, session, metrics, nextSeq)) {
      return;
    }
    const fingerprint = this.computeMetricsFingerprint(metrics);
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

  private async refreshRemotePaneMetrics(
    paneKey: string,
    session: ActivePaneSession,
    target: AttachedTargetEntry,
    forcePush: boolean,
    recomputeFromCacheOnly = false,
    sharedTrajectoriesRes?: Awaited<ReturnType<RemoteRpcClientLike['getAllCascadeTrajectories']>>
  ): Promise<void> {
    const isSessionStillActive = (): boolean =>
      !this.disposed && this.activePanes.get(paneKey) === session;
    const remoteKey = target.remoteKey ?? session.targetId;
    const origin = target.origin ?? '';
    const cacheKey = this.buildRemoteCacheKey(remoteKey, origin, session.conversationId);
    const cached = origin ? this.remoteSessionCache.get(cacheKey) : undefined;
    const pricingTable = await this.resolvePricingForRemote();
    if (!isSessionStillActive()) return;

    if (recomputeFromCacheOnly) {
      const nextSeq = ++this.sequenceCounter;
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
          remoteHostLabel: this.privacyMaskAccounts ? undefined : target.hostLabel,
        });
        this.applyRemoteHostPrivacyFields(recomputed, target);
        cached.lastMetrics = recomputed;
        this.setRemoteCacheEntry(cached);
        await this.commitMetricsIfChanged(paneKey, session, recomputed, nextSeq, forcePush);
        return;
      }
      const unbridged = this.buildRemoteUnbridgedMetrics(session, target, nextSeq);
      await this.commitMetricsIfChanged(paneKey, session, unbridged, nextSeq, forcePush);
      return;
    }

    const rpc = target.rpcClient;
    if (!rpc) {
      const nextSeq = ++this.sequenceCounter;
      const unbridged = this.buildRemoteUnbridgedMetrics(session, target, nextSeq);
      await this.commitMetricsIfChanged(paneKey, session, unbridged, nextSeq, forcePush);
      return;
    }

    const fallbackToStaleOrUnbridged = async (authExpired: boolean): Promise<void> => {
      if (!isSessionStillActive()) return;
      const nextSeq = ++this.sequenceCounter;
      if (!authExpired && cached && origin) {
        cached.isStale = true;
        this.setRemoteCacheEntry(cached);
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
          remoteHostLabel: this.privacyMaskAccounts ? undefined : target.hostLabel,
        });
        this.applyRemoteHostPrivacyFields(staleMetrics, target);
        cached.lastMetrics = staleMetrics;
        await this.commitMetricsIfChanged(paneKey, session, staleMetrics, nextSeq, forcePush);
        return;
      }
      const unbridged = this.buildRemoteUnbridgedMetrics(session, target, nextSeq);
      await this.commitMetricsIfChanged(paneKey, session, unbridged, nextSeq, forcePush);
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
            const nextSeq = ++this.sequenceCounter;
            cached.lastSuccessAt = Date.now();
            const recomputed = computeRemoteConversationHudMetrics({
              conversationId: session.conversationId,
              paneSlotId: session.paneSlotId,
              sessionRevision: session.sessionRevision,
              metricsSequence: nextSeq,
              availability: 'ready',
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
              summary: nextMain,
              steps: cached.steps,
              generatorMetadata: cached.generatorMetadata,
              executorMetadata: cached.executorMetadata,
              childTrajectories: cached.childTrajectories,
              failedChildCount: 0,
              remoteHostLabel: this.privacyMaskAccounts ? undefined : target.hostLabel,
            });
            this.applyRemoteHostPrivacyFields(recomputed, target);
            cached.summary = nextMain;
            cached.lastMetrics = recomputed;
            this.setRemoteCacheEntry(cached);
            await this.commitMetricsIfChanged(paneKey, session, recomputed, nextSeq, false);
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
    const nextSeq = ++this.sequenceCounter;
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
      remoteHostLabel: this.privacyMaskAccounts ? undefined : target.hostLabel,
    });
    this.applyRemoteHostPrivacyFields(metrics, target);

    if (origin) {
      this.setRemoteCacheEntry({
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
      });
    }

    await this.commitMetricsIfChanged(paneKey, session, metrics, nextSeq, forcePush);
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
        await this.refreshRemotePaneMetrics(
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
    if (this.disposed || this.activePanes.size === 0) return [];
    const now = Date.now();
    const localPaneKeys: string[] = [];
    const remotePaneKeysByTarget = new Map<string, string[]>();

    for (const [paneKey, pane] of this.activePanes.entries()) {
      const target = this.targets.get(pane.targetId);
      if (!target) continue;
      if (target.sourceKind === 'remote') {
        const list = remotePaneKeysByTarget.get(pane.targetId) ?? [];
        list.push(paneKey);
        remotePaneKeysByTarget.set(pane.targetId, list);
      } else {
        localPaneKeys.push(paneKey);
      }
    }

    const tasks: Promise<unknown>[] = [];

    if (localPaneKeys.length > 0 && !this.localPollInFlight) {
      let shouldPollLocal = force || this.basePollIntervalMs <= 0;
      if (!shouldPollLocal) {
        const anyLocalActive = localPaneKeys.some((k) => {
          const p = this.activePanes.get(k);
          return Boolean(
            p &&
            (p.isStreaming ||
              p.isSubagentRunning ||
              (p.lastActivityAt && now - p.lastActivityAt < ACTIVITY_GRACE_WINDOW_MS))
          );
        });
        const localInterval = anyLocalActive
          ? Math.min(this.basePollIntervalMs, this.conversationsWatcher ? 250 : 180)
          : Math.max(
              this.basePollIntervalMs,
              this.conversationsWatcher ? LOCAL_IDLE_FALLBACK_POLL_WITH_WATCHER_MS : 1000
            );
        shouldPollLocal = now - this.lastLocalPollStartedAt >= localInterval - 20;
      }
      if (shouldPollLocal) {
        this.localPollInFlight = true;
        this.lastLocalPollStartedAt = now;
        const localTask = Promise.allSettled(
          localPaneKeys.map((paneKey) => this.refreshPaneMetrics(paneKey, false))
        ).finally(() => {
          this.localPollInFlight = false;
          if (!this.disposed) {
            this.scheduleNextPoll(true);
          }
        });
        tasks.push(localTask);
      }
    }

    for (const [targetId, paneKeys] of remotePaneKeysByTarget.entries()) {
      if (this.remotePollTokenByTarget.has(targetId)) continue;
      let shouldPollRemote = force || this.basePollIntervalMs <= 0;
      if (!shouldPollRemote) {
        const anyRemoteActive = paneKeys.some((k) => {
          const p = this.activePanes.get(k);
          return Boolean(
            p &&
            (p.isStreaming ||
              p.isSubagentRunning ||
              (p.lastActivityAt && now - p.lastActivityAt < ACTIVITY_GRACE_WINDOW_MS))
          );
        });
        const remoteInterval = anyRemoteActive
          ? REMOTE_ACTIVE_POLL_INTERVAL_MS
          : REMOTE_IDLE_POLL_INTERVAL_MS;
        const lastStarted = this.lastRemotePollStartedAtByTarget.get(targetId) ?? 0;
        shouldPollRemote = now - lastStarted >= remoteInterval - 20;
      }
      if (shouldPollRemote) {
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

  public dispose(): void {
    this.disposed = true;
    this.clearPollTimer();
    this.closeConversationsWatcher();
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
