import type { AccountsManager, QuotaData } from './accounts.js';
import type { Controller, RemoteSessionState } from './controller.js';
import {
  EnvironmentRegistry,
  type EnvironmentRegistryLocalAccountInput,
  type RemoteQuotaCandidate,
} from './ipc-projections.js';
import { formatResetTime } from './ipc/utils.js';
import { resolveUnsavedLiveSubscriptionTier } from './ipc/dashboard-aggregate.js';
import { registerObservedModelsFromSource } from './pricing-catalog-runtime.js';
import {
  RemoteUsageSyncCoordinator,
  resolveSessionRemoteEnvironmentId,
  type RemoteUsageSyncReceipt,
} from './remote-usage-sync.js';
import { cleanHostLabel } from './ssh-context.js';
import type { UsageStatsManager } from './usage.js';
import type {
  AvailableEnvironmentUsageOption,
  EnvironmentLifecycleState,
  KnownEnvironmentContext,
} from './usage-types.js';

export function isAutoQuotaRefreshMinutes(minutes: number): boolean {
  return [5, 10, 15, 30, 60].includes(minutes);
}

export function toRemoteQuotaCandidates(sessions: RemoteSessionState[]): RemoteQuotaCandidate[] {
  return sessions.map(s => {
    const host = cleanHostLabel(s.hostLabel) || s.hostLabel || 'ssh-host';
    const envId =
      s.environmentId ||
      resolveSessionRemoteEnvironmentId({ hostLabel: host, machineId: s.machineId, remoteKey: s.remoteKey });
    const pendingVerify = s.needsIdentityVerify === true;
    const lifecycleState: EnvironmentLifecycleState =
      s.state === 'disconnected' || pendingVerify
        ? 'offline_recent'
        : s.state === 'auth_expired'
          ? 'auth_expired'
          : 'online';
    return {
      environmentId: envId,
      email: s.email,
      lifecycleState,
      quota: s.quota,
      observedAtMs: s.observedAt,
      ...(pendingVerify ? { needsIdentityVerify: true } : {}),
    };
  });
}

export interface RemoteEnvCoordinatorDeps {
  controller: Pick<
    Controller,
    | 'getConnectedRemoteRpcTargets'
    | 'getRemoteSessionsSnapshot'
    | 'getEnvironmentWindowCounts'
    | 'getLocalWindowsCount'
    | 'getLocalFocusedAt'
    | 'getFocusedEnvironmentId'
    | 'probeRemoteSessions'
    | 'snapshot'
  >;
  accountsManager: Pick<
    AccountsManager,
    | 'loadIndex'
    | 'getAccountQuotaOverview'
    | 'getConfiguredQuotaRefreshMinutes'
    | 'getConfiguredQuotaStaleSeconds'
    | 'syncRemoteObservedQuota'
  >;
  usageManager: Pick<UsageStatsManager, 'getRemoteSyncRevision' | 'setOnlineRemoteEnvironments'> & {
    recordQuotaCycleObservation?: UsageStatsManager['recordQuotaCycleObservation'];
  };
  environmentRegistry: EnvironmentRegistry;
  remoteSyncCoordinator: RemoteUsageSyncCoordinator;
  isStopping: () => boolean;
  isFixture: () => boolean;
  isAutoQuotaRefreshEnabled: () => boolean;
  matchCachedAccountId: (email: string) => string | null;
  refreshCachedAccountIds: (accounts: ReadonlyArray<{ id?: string; email?: string }>) => void;
  onStatus: (status: ReturnType<Controller['snapshot']>) => void;
  periodicSyncIntervalMs?: number;
}

/**
 * SSH 远端环境快照聚合、按需用量同步触发与远端配额探测协调器（零汉化模块依赖）。
 */
export class RemoteEnvCoordinator {
  private lastConnectedRemoteEnvs = new Map<string, { hostLabel: string; state: string; email: string }>();
  private readonly lastRemoteHeartbeatAtMs = new Map<string, number>();
  private readonly remoteLastSyncedAtSec = new Map<string, number>();
  private cachedLocalAccountSnapshot: EnvironmentRegistryLocalAccountInput | null = null;
  private cachedAvailableEnvironments: AvailableEnvironmentUsageOption[] = [];
  private cachedLocalUsageSyncedAtSec: number | null = null;
  private periodicRemoteSyncTimer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly deps: RemoteEnvCoordinatorDeps) {}

  setCachedLocalAccountSnapshot(snapshot: EnvironmentRegistryLocalAccountInput | null): void {
    this.cachedLocalAccountSnapshot = snapshot;
  }

  invalidateCachedLocalAccountSnapshot(): void {
    this.cachedLocalAccountSnapshot = null;
  }

  setCachedAvailableEnvironments(envs: AvailableEnvironmentUsageOption[]): void {
    this.cachedAvailableEnvironments = envs;
  }

  setCachedLocalUsageSyncedAtSec(sec: number | null): void {
    this.cachedLocalUsageSyncedAtSec = sec;
  }

  recordCommittedReceipts(
    receipts: ReadonlyArray<{ environment_id?: string; committed_at?: number }> | undefined,
  ): void {
    if (!receipts) return;
    for (const rec of receipts) {
      if (rec?.environment_id && typeof rec.committed_at === 'number' && rec.committed_at > 0) {
        const prev = this.remoteLastSyncedAtSec.get(rec.environment_id) ?? 0;
        if (rec.committed_at > prev) {
          this.remoteLastSyncedAtSec.set(rec.environment_id, rec.committed_at);
        }
      }
    }
  }

  buildUnifiedEnvironmentSnapshot(options?: {
    nowMs?: number;
    remoteSessionsOverride?: RemoteSessionState[];
    availableEnvironments?: AvailableEnvironmentUsageOption[];
  }) {
    const nowMs = options?.nowMs ?? Date.now();
    const sessions = options?.remoteSessionsOverride ?? this.deps.controller.getRemoteSessionsSnapshot(nowMs);
    const windowCounts = this.deps.controller.getEnvironmentWindowCounts();
    const availEnvs = options?.availableEnvironments ?? this.cachedAvailableEnvironments;
    if (options?.availableEnvironments) {
      this.cachedAvailableEnvironments = options.availableEnvironments;
    }
    const histMap = new Map<string, { environmentId: string; hostLabel?: string; lastSyncedAtSec?: number | null }>();
    for (const envOpt of availEnvs) {
      if (envOpt?.kind !== 'ssh' || !envOpt.id || envOpt.id === 'local') continue;
      if (envOpt.last_synced_at && envOpt.last_synced_at > 0) {
        const prev = this.remoteLastSyncedAtSec.get(envOpt.id) ?? 0;
        if (envOpt.last_synced_at > prev) this.remoteLastSyncedAtSec.set(envOpt.id, envOpt.last_synced_at);
      }
      histMap.set(envOpt.id, {
        environmentId: envOpt.id,
        hostLabel: envOpt.host_label || envOpt.label || envOpt.id,
        lastSyncedAtSec: envOpt.last_synced_at ?? this.remoteLastSyncedAtSec.get(envOpt.id) ?? null,
      });
    }
    for (const obsEnv of this.deps.remoteSyncCoordinator.observationStore.listEnvironments()) {
      if (!obsEnv.environmentId || obsEnv.environmentId === 'local') continue;
      if (obsEnv.lastSyncedAt && obsEnv.lastSyncedAt > 0) {
        const prev = this.remoteLastSyncedAtSec.get(obsEnv.environmentId) ?? 0;
        if (obsEnv.lastSyncedAt > prev) this.remoteLastSyncedAtSec.set(obsEnv.environmentId, obsEnv.lastSyncedAt);
      }
      if (!histMap.has(obsEnv.environmentId)) {
        histMap.set(obsEnv.environmentId, {
          environmentId: obsEnv.environmentId,
          hostLabel: obsEnv.hostLabel,
          lastSyncedAtSec: obsEnv.lastSyncedAt ?? this.remoteLastSyncedAtSec.get(obsEnv.environmentId) ?? null,
        });
      }
    }
    for (const [envId, syncedSec] of this.remoteLastSyncedAtSec.entries()) {
      if (envId === 'local' || histMap.has(envId)) continue;
      histMap.set(envId, {
        environmentId: envId,
        hostLabel: envId,
        lastSyncedAtSec: syncedSec,
      });
    }

    const localSnapshot: EnvironmentRegistryLocalAccountInput | null = this.cachedLocalAccountSnapshot
      ? {
          ...this.cachedLocalAccountSnapshot,
          ...(this.cachedLocalUsageSyncedAtSec ? { lastSyncedAtSec: this.cachedLocalUsageSyncedAtSec } : {}),
        }
      : (this.cachedLocalUsageSyncedAtSec ? { lastSyncedAtSec: this.cachedLocalUsageSyncedAtSec } : null);

    return this.deps.environmentRegistry.buildSnapshot({
      nowMs,
      localWindowCount: this.deps.controller.getLocalWindowsCount(),
      localFocusedAt: this.deps.controller.getLocalFocusedAt(),
      focusedEnvironmentId: this.deps.controller.getFocusedEnvironmentId(),
      localAccount: localSnapshot,
      remoteSessions: sessions,
      windowCountsByEnvId: windowCounts,
      historicalEnvironments: [...histMap.values()],
      receiptSyncTimes: this.remoteLastSyncedAtSec,
      remoteSyncRevision: this.deps.usageManager.getRemoteSyncRevision(),
      staleAfterSeconds: this.deps.accountsManager.getConfiguredQuotaStaleSeconds(),
      matchAccountId: this.deps.matchCachedAccountId,
      getQuotaOverview: (quota, tsMs) => this.deps.accountsManager.getAccountQuotaOverview({ quota }, { nowMs: tsMs }),
      formatResetTime,
      resolveUnsavedTier: (live, overview) => resolveUnsavedLiveSubscriptionTier(live, overview),
    });
  }

  syncRemoteTargetStateAndMaybeTriggerSync(): void {
    if (this.deps.isStopping()) return;
    const targets = this.deps.controller.getConnectedRemoteRpcTargets();
    const sessions = this.deps.controller.getRemoteSessionsSnapshot();
    const windowCounts = this.deps.controller.getEnvironmentWindowCounts();
    const envMap = new Map<string, KnownEnvironmentContext>();
    const currentConnected = new Map<string, { hostLabel: string; state: string; email: string }>();
    let shouldTriggerSync = false;

    for (const t of targets) {
      const lastSynced = this.remoteLastSyncedAtSec.get(t.environmentId);
      const online = t.state !== 'disconnected';
      const lifecycleState: EnvironmentLifecycleState = t.state === 'auth_expired' ? 'auth_expired' : 'online';
      envMap.set(t.environmentId, {
        id: t.environmentId,
        kind: 'ssh',
        host_label: t.hostLabel,
        label: t.hostLabel,
        online,
        lifecycle_state: lifecycleState,
        window_count: windowCounts.get(t.environmentId) ?? t.windowCount ?? 1,
        ...(lastSynced !== undefined ? { last_synced_at: lastSynced } : {}),
      });
      if (online) {
        currentConnected.set(t.environmentId, { hostLabel: t.hostLabel, state: t.state, email: t.email });
        const prev = this.lastConnectedRemoteEnvs.get(t.environmentId);
        const nowMs = Date.now();
        const heartbeatDue = nowMs - (this.lastRemoteHeartbeatAtMs.get(t.environmentId) ?? 0) >= 30_000;
        if (!prev || prev.state !== t.state || prev.email !== t.email) {
          shouldTriggerSync = true;
        }
        if (heartbeatDue) {
          this.lastRemoteHeartbeatAtMs.set(t.environmentId, nowMs);
          this.deps.remoteSyncCoordinator.observationStore.recordConnectionHeartbeat(
            t.environmentId,
            t.hostLabel,
            Math.floor(nowMs / 1000)
          );
        }
        const verifiedAtMs =
          typeof t.lastIdentityVerifiedAt === 'number' && Number.isFinite(t.lastIdentityVerifiedAt) && t.lastIdentityVerifiedAt > 0
            ? t.lastIdentityVerifiedAt
            : 0;
        const identityVerified = !t.reconnected && t.state === 'connected' && Boolean(t.email) && verifiedAtMs > 0;
        if (identityVerified && (!prev || prev.state !== t.state || prev.email !== t.email)) {
          this.deps.remoteSyncCoordinator.recordObservation({
            hostLabel: t.hostLabel,
            environmentId: t.environmentId,
            email: t.email,
            matchedLocalAccountId: t.matchedLocalAccountId ?? this.deps.matchCachedAccountId(t.email) ?? null,
            accountType: t.accountType,
            observedAtSec: Math.floor(verifiedAtMs / 1000),
          });
        }
      }
    }

    for (const s of sessions) {
      const envId =
        s.environmentId ||
        resolveSessionRemoteEnvironmentId({ hostLabel: s.hostLabel, machineId: s.machineId, remoteKey: s.remoteKey });
      if (envMap.has(envId)) continue;
      const lastSynced = this.remoteLastSyncedAtSec.get(envId);
      const online = s.state !== 'disconnected';
      const lifecycleState: EnvironmentLifecycleState =
        s.state === 'disconnected'
          ? 'offline_recent'
          : s.state === 'auth_expired'
            ? 'auth_expired'
            : 'online';
      envMap.set(envId, {
        id: envId,
        kind: 'ssh',
        host_label: cleanHostLabel(s.hostLabel) || s.hostLabel,
        label: cleanHostLabel(s.hostLabel) || s.hostLabel,
        online,
        lifecycle_state: lifecycleState,
        window_count: online ? (windowCounts.get(envId) ?? 1) : 0,
        ...(lastSynced !== undefined ? { last_synced_at: lastSynced } : {}),
      });
    }

    for (const prevEnvId of this.lastConnectedRemoteEnvs.keys()) {
      if (!currentConnected.has(prevEnvId)) {
        this.lastRemoteHeartbeatAtMs.delete(prevEnvId);
        this.deps.remoteSyncCoordinator.markEnvironmentDisconnected(prevEnvId);
      }
    }
    this.lastConnectedRemoteEnvs = currentConnected;
    this.deps.usageManager.setOnlineRemoteEnvironments([...envMap.values()]);

    if (shouldTriggerSync && !this.deps.isFixture()) {
      this.deps.remoteSyncCoordinator.triggerSync();
    }
  }

  async runBoundedRemoteSyncForDemand(maxWaitMs = 12_000, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    this.syncRemoteTargetStateAndMaybeTriggerSync();
    if (this.deps.isStopping() || this.deps.isFixture()) return;
    if (this.deps.controller.getConnectedRemoteRpcTargets().length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const syncAc = new AbortController();
    let onCallerAbort: (() => void) | undefined;
    try {
      await Promise.race([
        this.deps.remoteSyncCoordinator.syncNow({ force: true, signal: syncAc.signal }).catch(() => {}),
        new Promise<void>(resolve => {
          const finish = () => {
            if (!syncAc.signal.aborted) syncAc.abort();
            resolve();
          };
          timer = setTimeout(finish, maxWaitMs);
          timer.unref();
          if (signal) {
            if (signal.aborted) {
              finish();
              return;
            }
            onCallerAbort = finish;
            signal.addEventListener('abort', finish, { once: true });
          }
        }),
      ]);
    } catch {
      // 远端同步超时或失败绝不阻塞本机用量查询返回
    } finally {
      if (timer) clearTimeout(timer);
      if (signal && onCallerAbort) {
        signal.removeEventListener('abort', onCallerAbort);
      }
      this.syncRemoteTargetStateAndMaybeTriggerSync();
    }
  }

  async refreshRemoteSessionsSnapshot(options?: {
    force?: boolean;
    remoteKey?: string;
    environmentId?: string;
    nonBlocking?: boolean;
    nowMs?: number;
    shouldContinue?: () => boolean;
  }): Promise<RemoteSessionState[]> {
    const isExplicitManualForce = options?.force === true && !options?.shouldContinue;
    const isAllowedToProbeQuota = () => {
      if (this.deps.isStopping()) return false;
      if (options?.shouldContinue && !options.shouldContinue()) return false;
      if (!isExplicitManualForce && !this.deps.isAutoQuotaRefreshEnabled()) return false;
      return true;
    };
    const index = await this.deps.accountsManager.loadIndex().catch(() => null);
    if (index?.accounts) {
      this.deps.refreshCachedAccountIds(index.accounts);
    }
    const matchAccountId = (email: string): string | null => {
      if (!index || !email) return null;
      const targetEmail = email.toLowerCase();
      const found = index.accounts.find(a => a.email.toLowerCase() === targetEmail);
      return found?.id ?? null;
    };
    const getQuotaOverview = (quota: QuotaData, nowMs: number) =>
      this.deps.accountsManager.getAccountQuotaOverview({ quota }, { nowMs });

    const nowMs = options?.nowMs ?? Date.now();
    if (options?.shouldContinue && !options.shouldContinue()) {
      return this.deps.controller.getRemoteSessionsSnapshot(nowMs);
    }
    const resolveSshAutoRefreshIntervalMs = (): number => {
      const minutes = this.deps.accountsManager.getConfiguredQuotaRefreshMinutes();
      if (!isAutoQuotaRefreshMinutes(minutes)) return 0;
      const cooldownMs = minutes * 60_000;
      const staleMs = this.deps.accountsManager.getConfiguredQuotaStaleSeconds() * 1000;
      return Math.max(30_000, Math.min(cooldownMs, staleMs));
    };
    const autoRefreshEnabled = this.deps.isAutoQuotaRefreshEnabled();
    const sshAutoRefreshIntervalMs = autoRefreshEnabled ? resolveSshAutoRefreshIntervalMs() : 0;
    const includeQuota = options?.force === true ? isAllowedToProbeQuota() : autoRefreshEnabled;
    const quotaGuard = includeQuota && !isExplicitManualForce ? isAllowedToProbeQuota : options?.shouldContinue;
    let sessions: RemoteSessionState[];
    if (options?.nonBlocking) {
      sessions = this.deps.controller.getRemoteSessionsSnapshot(nowMs);
      const needsBgProbe = sessions.some(
        s => s.state === 'connected' && (autoRefreshEnabled
          ? (!s.observedAt || nowMs - s.observedAt >= sshAutoRefreshIntervalMs)
          : !s.observedAt && !s.initialProbeAttempted)
      );
      if (needsBgProbe) {
        void this.deps.controller.probeRemoteSessions({
          onlyUnobserved: !autoRefreshEnabled,
          includeQuota: autoRefreshEnabled,
          ...(autoRefreshEnabled ? { cacheTtlMs: sshAutoRefreshIntervalMs } : {}),
          matchAccountId,
          getQuotaOverview,
          ...(quotaGuard ? { shouldContinue: quotaGuard } : {}),
        }).then(async probed => {
          if (!autoRefreshEnabled || (quotaGuard && !quotaGuard())) return;
          const staleAfterSeconds = this.deps.accountsManager.getConfiguredQuotaStaleSeconds();
          for (const s of probed) {
            if (s.state === 'connected' && !s.needsIdentityVerify && s.quota?.models?.length) {
              const remoteEnvId =
                s.environmentId ||
                resolveSessionRemoteEnvironmentId({
                  hostLabel: cleanHostLabel(s.hostLabel) || s.hostLabel,
                  machineId: s.machineId,
                  remoteKey: s.remoteKey,
                });
              let syncedAccount = null;
              if (s.matchedLocalAccountId) {
                syncedAccount = await this.deps.accountsManager.syncRemoteObservedQuota(s.matchedLocalAccountId, s.quota, s.tier, { environmentId: remoteEnvId }).catch(() => null);
              }
              if (!this.deps.isFixture() && !syncedAccount) {
                void this.deps.usageManager.recordQuotaCycleObservation?.({
                  accountId: s.matchedLocalAccountId ?? null,
                  accountEmail: s.email || null,
                  subscriptionTier: s.tier || s.quota.subscription_tier || null,
                  environmentKind: 'ssh',
                  environmentId: remoteEnvId,
                  quota: s.quota,
                  staleAfterSeconds,
                }).catch(() => {});
              }
            }
          }
        }).catch(() => {});
      }
    } else {
      if (options?.force === true && !isAllowedToProbeQuota()) {
        return this.deps.controller.getRemoteSessionsSnapshot(nowMs);
      }
      sessions = await this.deps.controller.probeRemoteSessions({
        force: options?.force,
        onlyUnobserved: !options?.force && !autoRefreshEnabled,
        includeQuota,
        ...(includeQuota && sshAutoRefreshIntervalMs > 0 ? { cacheTtlMs: sshAutoRefreshIntervalMs } : {}),
        remoteKey: options?.remoteKey,
        environmentId: options?.environmentId,
        matchAccountId,
        getQuotaOverview,
        ...(quotaGuard ? { shouldContinue: quotaGuard } : {}),
      });
      if (includeQuota && (!quotaGuard || quotaGuard())) {
        const staleAfterSeconds = this.deps.accountsManager.getConfiguredQuotaStaleSeconds();
        for (const s of sessions) {
          if (s.state === 'connected' && !s.needsIdentityVerify && s.quota?.models?.length) {
            const remoteEnvId =
              s.environmentId ||
              resolveSessionRemoteEnvironmentId({
                hostLabel: cleanHostLabel(s.hostLabel) || s.hostLabel,
                machineId: s.machineId,
                remoteKey: s.remoteKey,
              });
            let syncedAccount = null;
            if (s.matchedLocalAccountId) {
              syncedAccount = await this.deps.accountsManager.syncRemoteObservedQuota(s.matchedLocalAccountId, s.quota, s.tier, { environmentId: remoteEnvId }).catch(() => null);
            }
            if (!this.deps.isFixture() && !syncedAccount) {
              void this.deps.usageManager.recordQuotaCycleObservation?.({
                accountId: s.matchedLocalAccountId ?? null,
                accountEmail: s.email || null,
                subscriptionTier: s.tier || s.quota.subscription_tier || null,
                environmentKind: 'ssh',
                environmentId: remoteEnvId,
                quota: s.quota,
                staleAfterSeconds,
              }).catch(() => {});
            }
          }
        }
      }
    }
    this.syncRemoteTargetStateAndMaybeTriggerSync();
    for (const s of sessions) {
      if (s.quota?.models?.length) {
        registerObservedModelsFromSource(s.quota.models, {
          sourceKind: s.quota.source === 'live' ? 'live' : 'account_cloud',
          observedAt: s.quota.last_updated ?? Math.floor(nowMs / 1000),
        });
      }
    }
    return sessions;
  }

  async buildRemoteSessionsPayload(options?: {
    force?: boolean;
    remoteKey?: string;
    environmentId?: string;
    nonBlocking?: boolean;
    shouldContinue?: () => boolean;
  }): Promise<Record<string, unknown>[]> {
    const nowMs = Date.now();
    const sessions = await this.refreshRemoteSessionsSnapshot({ ...options, nowMs });
    return this.buildUnifiedEnvironmentSnapshot({ nowMs, remoteSessionsOverride: sessions }).remoteSessions;
  }

  async probeOverdueRemoteSessions(
    overdueRemoteKeys: string[],
    shouldContinue?: () => boolean,
  ): Promise<void> {
    if (overdueRemoteKeys.length === 0 || this.deps.isStopping() || (shouldContinue && !shouldContinue())) return;
    const idx = await this.deps.accountsManager.loadIndex().catch(() => null);
    if (this.deps.isStopping() || (shouldContinue && !shouldContinue())) return;
    const matchAccountId = (email: string): string | null => {
      if (!idx || !email) return null;
      const targetEmail = email.toLowerCase();
      return idx.accounts.find(a => a.email.toLowerCase() === targetEmail)?.id ?? null;
    };
    const getQuotaOverview = (quota: QuotaData, tsMs: number) =>
      this.deps.accountsManager.getAccountQuotaOverview({ quota }, { nowMs: tsMs });
    const overdueKeySet = new Set(overdueRemoteKeys);
    const refreshed = await Promise.all(
      overdueRemoteKeys.map(rk =>
        this.deps.controller.probeRemoteSessions({
          force: true,
          remoteKey: rk,
          matchAccountId,
          getQuotaOverview,
          ...(shouldContinue ? { shouldContinue } : {}),
        }).catch(() => [])
      )
    );
    if (this.deps.isStopping() || (shouldContinue && !shouldContinue())) return;
    // H-72: Deduplicate probed sessions by remoteKey so N overdue remotes trigger N observations instead of N^2.
    const latestSessionByKey = new Map<string, (typeof refreshed)[number][number]>();
    for (const list of refreshed) {
      for (const s of list) {
        if (s.remoteKey && overdueKeySet.has(s.remoteKey)) {
          latestSessionByKey.set(s.remoteKey, s);
        }
      }
    }
    for (const s of latestSessionByKey.values()) {
      if (s.quota?.models?.length) {
        registerObservedModelsFromSource(s.quota.models, {
          sourceKind: s.quota.source === 'live' ? 'live' : 'account_cloud',
          observedAt: s.quota.last_updated ?? Math.floor(Date.now() / 1000),
        });
        if (s.state === 'connected' && !s.needsIdentityVerify && !this.deps.isFixture()) {
          void this.deps.usageManager.recordQuotaCycleObservation?.({
            accountId: s.matchedLocalAccountId ?? null,
            accountEmail: s.email || null,
            subscriptionTier: s.tier || s.quota.subscription_tier || null,
            environmentKind: 'ssh',
            environmentId:
              s.environmentId ||
              resolveSessionRemoteEnvironmentId({
                hostLabel: cleanHostLabel(s.hostLabel) || s.hostLabel,
                machineId: s.machineId,
                remoteKey: s.remoteKey,
              }),
            quota: s.quota,
            staleAfterSeconds: this.deps.accountsManager.getConfiguredQuotaStaleSeconds(),
          }).catch(() => {});
        }
      }
    }
    this.syncRemoteTargetStateAndMaybeTriggerSync();
    if (!this.deps.isStopping()) this.deps.onStatus(this.deps.controller.snapshot());
  }

  startPeriodicSync(): void {
    if (this.periodicRemoteSyncTimer) return;
    const intervalMs = this.deps.periodicSyncIntervalMs ?? 45_000;
    this.periodicRemoteSyncTimer = setInterval(() => {
      if (this.deps.isStopping() || this.deps.isFixture()) return;
      this.syncRemoteTargetStateAndMaybeTriggerSync();
      this.deps.remoteSyncCoordinator.triggerSync();
    }, intervalMs);
    this.periodicRemoteSyncTimer.unref?.();
  }

  stopPeriodicSync(): void {
    if (this.periodicRemoteSyncTimer) {
      clearInterval(this.periodicRemoteSyncTimer);
      this.periodicRemoteSyncTimer = undefined;
    }
  }
}

export type { RemoteUsageSyncReceipt };
