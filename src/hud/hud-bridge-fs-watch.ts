import { watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import type {
  ConversationHudMetrics,
  HudActivityPhase,
  HudClientEvent,
  HudPaneKind,
} from './types.js';
import {
  ACTIVITY_GRACE_WINDOW_MS,
  REMOTE_ACTIVE_POLL_INTERVAL_MS,
  REMOTE_IDLE_POLL_INTERVAL_MS,
  type ActivePaneSession,
  type AttachedTargetEntry,
} from './hud-bridge-remote.js';

export const LOCAL_IDLE_FALLBACK_POLL_WITH_WATCHER_MS = 4000;
const LOCAL_FS_WATCH_DEBOUNCE_MS = 60;
const DIR_WATCH_RETRY_BACKOFF_MS = 5000;
const MAX_LOCAL_FILE_WATCHERS = 32;
const CONVERSATION_DB_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db(?:-wal|-shm)?$/i;

export function extractConversationIdFromDbFilename(filename: unknown): string | null {
  if (typeof filename !== 'string' || !filename) return null;
  const trimmed = filename.trim();
  const matched = CONVERSATION_DB_FILE_RE.exec(trimmed);
  return matched ? matched[1]!.toLowerCase() : null;
}

export interface LocalPaneWatchDescriptor {
  paneKey: string;
  conversationId: string;
  childConversationIds: readonly string[];
}

export interface HudFsWatchHooks {
  isDisposed: () => boolean;
  getBasePollIntervalMs: () => number;
  getConversationsDir: () => string;
  listLocalPanes: () => LocalPaneWatchDescriptor[];
  onMatchedLocalPanes: (matchedPaneKeys: string[], totalLocalPanes: number) => void;
  watchImpl?: (
    path: string,
    listener: (eventType: string, filename: string | Buffer | null) => void,
  ) => FSWatcher;
}

export class HudFsWatchController {
  private conversationsWatcher: FSWatcher | null = null;
  private conversationsWatcherDir = '';
  private activeFilesDir = '';
  private lastWatchedLocalConvKey = '';
  private allDesiredFileWatchersAttached = false;
  private dirWatchRetryAfterMs = 0;
  private readonly conversationFileWatchers = new Map<string, FSWatcher>();
  private fsWatchDebounceTimer: NodeJS.Timeout | null = null;
  private readonly pendingFsWatchConvIds = new Set<string>();

  constructor(private readonly hooks: HudFsWatchHooks) {}

  public isActive(): boolean {
    if (this.conversationsWatcher !== null) return true;
    return this.allDesiredFileWatchersAttached && this.conversationFileWatchers.size > 0;
  }

  private closeConversationsWatcher(): void {
    if (this.conversationsWatcher) {
      try {
        this.conversationsWatcher.close();
      } catch {}
      this.conversationsWatcher = null;
      this.conversationsWatcherDir = '';
    }
  }

  public close(): void {
    if (this.fsWatchDebounceTimer) {
      clearTimeout(this.fsWatchDebounceTimer);
      this.fsWatchDebounceTimer = null;
    }
    this.pendingFsWatchConvIds.clear();
    this.closeConversationsWatcher();
    for (const watcher of this.conversationFileWatchers.values()) {
      try {
        watcher.close();
      } catch {}
    }
    this.conversationFileWatchers.clear();
    this.activeFilesDir = '';
    this.lastWatchedLocalConvKey = '';
    this.allDesiredFileWatchersAttached = false;
    this.dirWatchRetryAfterMs = 0;
  }

  private collectActiveLocalConversationIds(): Set<string> {
    const ids = new Set<string>();
    for (const pane of this.hooks.listLocalPanes()) {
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
    const watchFn = this.hooks.watchImpl ?? watch;
    let allDesiredAttached = true;
    for (const [filePath, convId] of desiredPaths.entries()) {
      if (this.conversationFileWatchers.has(filePath)) continue;
      try {
        const fileWatcher = watchFn(filePath, (eventType) => {
          if (this.hooks.isDisposed() || this.conversationFileWatchers.get(filePath) !== fileWatcher) return;
          this.pendingFsWatchConvIds.add(convId);
          this.scheduleFsWatchFlush();
          if (eventType === 'rename') {
            try {
              fileWatcher.close();
            } catch {}
            this.conversationFileWatchers.delete(filePath);
            this.lastWatchedLocalConvKey = '';
            this.allDesiredFileWatchersAttached = false;
          }
        });
        fileWatcher.on('error', () => {
          if (this.conversationFileWatchers.get(filePath) === fileWatcher) {
            try {
              fileWatcher.close();
            } catch {}
            this.conversationFileWatchers.delete(filePath);
            this.lastWatchedLocalConvKey = '';
            this.allDesiredFileWatchersAttached = false;
          }
        });
        fileWatcher.unref?.();
        this.conversationFileWatchers.set(filePath, fileWatcher);
      } catch {
        // 文件尚未创建（例如新会话尚未生成 -wal），不缓存已完整挂载标记，待目录事件或下次调度自动补挂
        allDesiredAttached = false;
      }
    }
    this.allDesiredFileWatchersAttached = desiredPaths.size > 0 && allDesiredAttached;
    this.lastWatchedLocalConvKey = allDesiredAttached ? convKey : '';
  }

  public sync(): void {
    const localPanes = this.hooks.listLocalPanes();
    if (this.hooks.isDisposed() || this.hooks.getBasePollIntervalMs() <= 0 || localPanes.length === 0) {
      this.close();
      return;
    }
    const dir = this.hooks.getConversationsDir();
    if (!dir) {
      this.close();
      return;
    }
    const prevDir = this.conversationsWatcherDir || this.activeFilesDir;
    if (prevDir && prevDir !== dir) {
      this.close();
    }
    const now = Date.now();
    if ((!this.conversationsWatcher || this.conversationsWatcherDir !== dir) && now >= this.dirWatchRetryAfterMs) {
      this.closeConversationsWatcher();
      const watchFn = this.hooks.watchImpl ?? watch;
      try {
        const watcher = watchFn(dir, (eventType, filename) => {
          if (this.hooks.isDisposed() || this.conversationsWatcher !== watcher) return;
          // 忽略纯 -shm 目录事件：SQLite 只读打开 WAL 库本身会刷新 -shm mtime，
          // 否则会与 sqlite-worker 形成自触发死循环；真实数据写入总会触发 .db 或 .db-wal 事件。
          if (typeof filename === 'string' && filename.trim().toLowerCase().endsWith('.db-shm')) {
            return;
          }
          const convId = extractConversationIdFromDbFilename(filename);
          if (!convId) return;
          this.pendingFsWatchConvIds.add(convId);
          const activeIds = this.collectActiveLocalConversationIds();
          if (activeIds.has(convId)) {
            const cleanId = convId.replace(/[^a-zA-Z0-9_-]/g, '');
            const missingFileWatcher =
              process.platform !== 'win32' &&
              Boolean(cleanId) &&
              (!this.conversationFileWatchers.has(join(dir, `${cleanId}.db-wal`)) ||
                !this.conversationFileWatchers.has(join(dir, `${cleanId}.db`)));
            if (eventType === 'rename' || missingFileWatcher) {
              this.syncConversationFileWatchers(dir, true);
            }
          }
          this.scheduleFsWatchFlush();
        });
        watcher.on('error', () => {
          // 仅关闭失效的目录 watcher，保留已挂载的单文件 watcher，避免误降级全量文件实时推送
          if (this.conversationsWatcher === watcher) {
            this.closeConversationsWatcher();
            this.dirWatchRetryAfterMs = Date.now() + DIR_WATCH_RETRY_BACKOFF_MS;
          }
        });
        watcher.unref?.();
        this.conversationsWatcher = watcher;
        this.conversationsWatcherDir = dir;
        this.dirWatchRetryAfterMs = 0;
      } catch {
        this.closeConversationsWatcher();
        this.dirWatchRetryAfterMs = now + DIR_WATCH_RETRY_BACKOFF_MS;
      }
    }
    this.activeFilesDir = dir;
    this.syncConversationFileWatchers(dir);
  }

  private scheduleFsWatchFlush(): void {
    if (this.hooks.isDisposed() || this.fsWatchDebounceTimer !== null) return;
    this.fsWatchDebounceTimer = setTimeout(() => {
      this.fsWatchDebounceTimer = null;
      this.flushFsWatchRefreshes();
    }, LOCAL_FS_WATCH_DEBOUNCE_MS);
    this.fsWatchDebounceTimer.unref?.();
  }

  private flushFsWatchRefreshes(): void {
    if (this.hooks.isDisposed()) return;
    const changedIds = new Set(this.pendingFsWatchConvIds);
    this.pendingFsWatchConvIds.clear();
    if (changedIds.size === 0) return;

    const localPanes = this.hooks.listLocalPanes();
    const matchedPaneKeys: string[] = [];
    for (const pane of localPanes) {
      const paneConvLower = pane.conversationId.toLowerCase();
      if (
        changedIds.has(paneConvLower) ||
        pane.childConversationIds.some((cid) => changedIds.has(cid.toLowerCase()))
      ) {
        matchedPaneKeys.push(pane.paneKey);
      }
    }
    if (matchedPaneKeys.length === 0) return;
    this.hooks.onMatchedLocalPanes(matchedPaneKeys, localPanes.length);
  }
}

export function computeNextPollDelayMs(params: {
  disposed: boolean;
  basePollIntervalMs: number;
  activePanes: ReadonlyMap<string, ActivePaneSession>;
  targets: ReadonlyMap<string, AttachedTargetEntry>;
  localPollInFlight: boolean;
  lastLocalPollStartedAt: number;
  watcherActive: boolean;
  remotePollTokenByTarget: ReadonlyMap<string, number>;
  lastRemotePollStartedAtByTarget: ReadonlyMap<string, number>;
  now: number;
}): number | null {
  const {
    disposed,
    basePollIntervalMs,
    activePanes,
    targets,
    localPollInFlight,
    lastLocalPollStartedAt,
    watcherActive,
    remotePollTokenByTarget,
    lastRemotePollStartedAtByTarget,
    now,
  } = params;
  if (disposed || basePollIntervalMs <= 0 || activePanes.size === 0) {
    return null;
  }
  let hasLocal = false;
  let anyLocalActive = false;
  const remoteActiveByTarget = new Map<string, boolean>();
  for (const pane of activePanes.values()) {
    const target = targets.get(pane.targetId);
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
  const floorMs = Math.min(50, basePollIntervalMs);
  if (hasLocal && !localPollInFlight) {
    const localInterval = anyLocalActive
      ? Math.min(basePollIntervalMs, watcherActive ? 250 : 180)
      : Math.max(
          basePollIntervalMs,
          watcherActive ? LOCAL_IDLE_FALLBACK_POLL_WITH_WATCHER_MS : 1000
        );
    const remaining = lastLocalPollStartedAt > 0
      ? Math.max(floorMs, lastLocalPollStartedAt + localInterval - now)
      : localInterval;
    minDelay = Math.min(minDelay, remaining);
  }
  for (const [targetId, anyRemoteActive] of remoteActiveByTarget.entries()) {
    if (remotePollTokenByTarget.has(targetId)) continue;
    const remoteInterval = anyRemoteActive
      ? REMOTE_ACTIVE_POLL_INTERVAL_MS
      : REMOTE_IDLE_POLL_INTERVAL_MS;
    const lastStarted = lastRemotePollStartedAtByTarget.get(targetId) ?? 0;
    const remaining = lastStarted > 0
      ? Math.max(floorMs, lastStarted + remoteInterval - now)
      : remoteInterval;
    minDelay = Math.min(minDelay, remaining);
  }
  if (!Number.isFinite(minDelay)) return null;
  return Math.max(floorMs, Math.min(REMOTE_IDLE_POLL_INTERVAL_MS, Math.ceil(minDelay)));
}

export function computeMetricsFingerprint(metrics: ConversationHudMetrics): string {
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

export function selectDuePolls(params: {
  disposed: boolean;
  force: boolean;
  basePollIntervalMs: number;
  now: number;
  activePanes: ReadonlyMap<string, ActivePaneSession>;
  targets: ReadonlyMap<string, AttachedTargetEntry>;
  localPollInFlight: boolean;
  lastLocalPollStartedAt: number;
  watcherActive: boolean;
  remotePollTokenByTarget: ReadonlyMap<string, number>;
  lastRemotePollStartedAtByTarget: ReadonlyMap<string, number>;
}): {
  dueLocalPaneKeys: string[];
  dueRemoteTargets: Array<{ targetId: string; paneKeys: string[] }>;
} {
  const {
    disposed,
    force,
    basePollIntervalMs,
    now,
    activePanes,
    targets,
    localPollInFlight,
    lastLocalPollStartedAt,
    watcherActive,
    remotePollTokenByTarget,
    lastRemotePollStartedAtByTarget,
  } = params;
  if (disposed || activePanes.size === 0) {
    return { dueLocalPaneKeys: [], dueRemoteTargets: [] };
  }
  const localPaneKeys: string[] = [];
  const remotePaneKeysByTarget = new Map<string, string[]>();
  for (const [paneKey, pane] of activePanes.entries()) {
    const target = targets.get(pane.targetId);
    if (!target) continue;
    if (target.sourceKind === 'remote') {
      const list = remotePaneKeysByTarget.get(pane.targetId) ?? [];
      list.push(paneKey);
      remotePaneKeysByTarget.set(pane.targetId, list);
    } else {
      localPaneKeys.push(paneKey);
    }
  }
  let dueLocalPaneKeys: string[] = [];
  if (localPaneKeys.length > 0 && !localPollInFlight) {
    let shouldPollLocal = force || basePollIntervalMs <= 0;
    if (!shouldPollLocal) {
      const anyLocalActive = localPaneKeys.some((k) => {
        const p = activePanes.get(k);
        return Boolean(
          p &&
          (p.isStreaming ||
            p.isSubagentRunning ||
            (p.lastActivityAt && now - p.lastActivityAt < ACTIVITY_GRACE_WINDOW_MS))
        );
      });
      const localInterval = anyLocalActive
        ? Math.min(basePollIntervalMs, watcherActive ? 250 : 180)
        : Math.max(
            basePollIntervalMs,
            watcherActive ? LOCAL_IDLE_FALLBACK_POLL_WITH_WATCHER_MS : 1000
          );
      shouldPollLocal = now - lastLocalPollStartedAt >= localInterval - 20;
    }
    if (shouldPollLocal) dueLocalPaneKeys = localPaneKeys;
  }
  const dueRemoteTargets: Array<{ targetId: string; paneKeys: string[] }> = [];
  for (const [targetId, paneKeys] of remotePaneKeysByTarget.entries()) {
    if (remotePollTokenByTarget.has(targetId)) continue;
    let shouldPollRemote = force || basePollIntervalMs <= 0;
    if (!shouldPollRemote) {
      const anyRemoteActive = paneKeys.some((k) => {
        const p = activePanes.get(k);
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
      const lastStarted = lastRemotePollStartedAtByTarget.get(targetId) ?? 0;
      shouldPollRemote = now - lastStarted >= remoteInterval - 20;
    }
    if (shouldPollRemote) {
      dueRemoteTargets.push({ targetId, paneKeys });
    }
  }
  return { dueLocalPaneKeys, dueRemoteTargets };
}

export function buildActivePaneSessionFromEvent(params: {
  targetId: string;
  paneSlotId: string;
  cascadeId: string;
  conversationId: string;
  revision: number;
  parsed: Exclude<HudClientEvent, { type: 'SESSION_DETACHED' }>;
  sameConv?: ActivePaneSession;
  nowMs: number;
}): { session: ActivePaneSession; isSoftWake: boolean } {
  const { targetId, paneSlotId, cascadeId, conversationId, revision, parsed, sameConv, nowMs } = params;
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
    sessionRevision: revision,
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
      revision > sameConv.sessionRevision
        ? ''
        : sameConv.lastMetricsKey,
    lastActivityAt:
      resolvedStreaming || parsed.type === 'STREAMING_CHANGED' || isSubagentRunning
        ? nowMs
        : sameConv?.lastActivityAt ?? nowMs,
    ...(sameConv?.autoHealAttempts ? { autoHealAttempts: sameConv.autoHealAttempts } : {}),
  };
  return { session, isSoftWake };
}
