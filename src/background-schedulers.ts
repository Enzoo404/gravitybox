import { watch, type FSWatcher } from 'node:fs';
import { warnThrottled } from './diag-log.js';
import {
  accountCredentialReadiness,
  computeStandbyRefreshStatus,
  hasExpiredQuotaWindow,
  type AccountsManager,
  type QuotaData,
} from './accounts.js';
import type { RemoteSessionState } from './controller.js';
import type { DictionaryFeedManager } from './dictionary-feed.js';
import { isAutoQuotaRefreshMinutes } from './remote-env-coordinator.js';
import type { UsageStatsManager } from './usage.js';

export interface ActiveIpcIdentity {
  activeId: string | null;
  activeEmailLower: string | null;
}

export type PricingSyncTriggerReason = 'startup' | 'timer' | 'unpriced' | 'enabled' | 'proxy_updated';
export type DictionarySyncTriggerReason = 'startup' | 'timer' | 'enabled' | 'proxy_updated';

export interface PricingSyncSchedulerDeps {
  usageManager: Pick<
    UsageStatsManager,
    'isAutoRemotePricingSyncEnabled' | 'getLastPricingCheckAt' | 'isAutoPricingSyncDue' | 'syncRemotePricing'
  >;
  isStopping: () => boolean;
  isNetworkDisabled?: () => boolean;
  startupDelayMs?: number;
  periodicIntervalMs?: number;
}

/**
 * 远端模型定价表自动同步调度器（零汉化模块依赖）。
 */
export class PricingSyncScheduler {
  private inFlight: Promise<void> | null = null;
  private lastUnpricedSignature = '';
  private startupTimer: ReturnType<typeof setTimeout> | undefined;
  private periodicTimer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly deps: PricingSyncSchedulerDeps) {}

  schedule(reason: PricingSyncTriggerReason, unpricedKeys?: string[]): void {
    if (this.deps.isStopping() || !this.deps.usageManager.isAutoRemotePricingSyncEnabled()) return;
    if (this.deps.isNetworkDisabled?.() ?? process.env.GRAVITYBOX_DISABLE_AUTO_PRICING_NETWORK === '1') return;
    if (this.inFlight) return;
    this.inFlight = (async () => {
      try {
        let forceForNewUnpriced = false;
        if (reason === 'unpriced' && Array.isArray(unpricedKeys) && unpricedKeys.length > 0) {
          const sig = [...new Set(unpricedKeys)].sort().join(',');
          const elapsedSinceCheck = Date.now() - this.deps.usageManager.getLastPricingCheckAt();
          if (sig !== this.lastUnpricedSignature && elapsedSinceCheck >= 300_000) {
            this.lastUnpricedSignature = sig;
            forceForNewUnpriced = true;
          }
        }
        if (!forceForNewUnpriced && !(await this.deps.usageManager.isAutoPricingSyncDue())) {
          return;
        }
        await this.deps.usageManager.syncRemotePricing(undefined, forceForNewUnpriced);
      } catch (error) {
        warnThrottled('scheduler', 'auto remote pricing sync failed', error);
      }
    })().finally(() => {
      this.inFlight = null;
    });
  }

  start(): void {
    if (!this.startupTimer) {
      this.startupTimer = setTimeout(() => {
        this.startupTimer = undefined;
        this.schedule('startup');
      }, this.deps.startupDelayMs ?? 3_000);
      this.startupTimer.unref?.();
    }
    if (!this.periodicTimer) {
      this.periodicTimer = setInterval(
        () => this.schedule('timer'),
        this.deps.periodicIntervalMs ?? 3_600_000,
      );
      this.periodicTimer.unref?.();
    }
  }

  dispose(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = undefined;
    }
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = undefined;
    }
  }
}

export interface DictionarySyncSchedulerDeps {
  dictionaryFeed: Pick<DictionaryFeedManager, 'isAutoSyncEnabled' | 'isAutoSyncDue' | 'syncNow'>;
  isStopping: () => boolean;
  isFixture: () => boolean;
  isLocalizationActive?: () => boolean;
  isNetworkDisabled?: () => boolean;
  startupDelayMs?: number;
  periodicIntervalMs?: number;
}

/**
 * 独立词典热同步调度器：与配额、定价及 SSH 调度完全隔离，便于官中成熟后独立关闭或卸载。
 */
export class DictionarySyncScheduler {
  private inFlight: Promise<void> | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | undefined;
  private periodicTimer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly deps: DictionarySyncSchedulerDeps) {}

  schedule(_reason: DictionarySyncTriggerReason): void {
    if (this.deps.isStopping() || this.deps.isFixture() || !this.deps.dictionaryFeed.isAutoSyncEnabled()) return;
    if (this.deps.isLocalizationActive && !this.deps.isLocalizationActive()) return;
    if (this.deps.isNetworkDisabled?.() ?? process.env.GRAVITYBOX_DISABLE_AUTO_DICTIONARY_NETWORK === '1') return;
    if (!this.deps.dictionaryFeed.isAutoSyncDue()) return;
    if (this.inFlight) return;
    this.inFlight = (async () => {
      try {
        await this.deps.dictionaryFeed.syncNow({ force: false });
      } catch (error) {
        warnThrottled('scheduler', 'auto dictionary feed sync failed', error);
      }
    })().finally(() => {
      this.inFlight = null;
    });
  }

  start(): void {
    if (!this.startupTimer) {
      this.startupTimer = setTimeout(() => {
        this.startupTimer = undefined;
        this.schedule('startup');
      }, this.deps.startupDelayMs ?? 4_000);
      this.startupTimer.unref?.();
    }
    if (!this.periodicTimer) {
      this.periodicTimer = setInterval(
        () => this.schedule('timer'),
        this.deps.periodicIntervalMs ?? 3_600_000,
      );
      this.periodicTimer.unref?.();
    }
  }

  dispose(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = undefined;
    }
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = undefined;
    }
  }
}

export interface QuotaRefreshSchedulerDeps {
  stateDir: string;
  accountsManager: Pick<
    AccountsManager,
    | 'getConfiguredQuotaRefreshMinutes'
    | 'getConfiguredQuotaStaleSeconds'
    | 'loadIndex'
    | 'getAccount'
    | 'refreshQuota'
    | 'probeLiveLanguageServer'
  >;
  getRemoteSessionsSnapshot: (nowMs?: number) => RemoteSessionState[];
  hasRunningTask: () => boolean;
  hasLocalOAuthClientConfigured: () => boolean;
  resolveActiveIdentityForIpc: () => Promise<ActiveIpcIdentity>;
  probeOverdueRemoteSessions: (overdueRemoteKeys: string[], shouldContinue?: () => boolean) => Promise<void>;
  startQuotaRefreshTask: (opts?: { shouldContinue?: () => boolean }) => unknown;
  persistLiveIdeModelsIfPresent: (live: Awaited<ReturnType<AccountsManager['probeLiveLanguageServer']>>) => Promise<void>;
  isStopping: () => boolean;
  isFixture: () => boolean;
  isAutoQuotaRefreshDisabled?: () => boolean;
  startupDelayMs?: number;
  pollTickMs?: number;
  watchDir?: typeof watch;
}

/**
 * 账号与在线 SSH 配额自动刷新及过期窗口修正调度器。
 * 严格守住「0（仅手动）零后台定时器」与 `autoQuotaRefreshEpoch` 瞬时取消守卫。
 */
export class QuotaRefreshScheduler {
  private autoQuotaRefreshEpoch = 0;
  private readonly expiredWindowRefreshAt = new Map<string, number>();
  private autoQuotaRefreshCheckInFlight = false;
  private lastAutoQuotaRefreshStartAt = 0;
  private lastAutoQuotaRefreshIntervalMinutes = 0;
  private nextLocalAccountCheckAtMs = 0;
  private lastObservedAutoQuotaRefreshMinutes: number;
  private startupQuotaRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  private periodicQuotaRefreshTimer: ReturnType<typeof setInterval> | undefined;
  private configFileWatcher: FSWatcher | undefined;

  constructor(private readonly deps: QuotaRefreshSchedulerDeps) {
    this.lastObservedAutoQuotaRefreshMinutes = deps.accountsManager.getConfiguredQuotaRefreshMinutes();
  }

  private isDisabledByEnv(): boolean {
    return this.deps.isAutoQuotaRefreshDisabled?.() ?? process.env.GRAVITYBOX_DISABLE_AUTO_QUOTA_REFRESH === '1';
  }

  isAutoQuotaRefreshEnabled(): boolean {
    return isAutoQuotaRefreshMinutes(this.deps.accountsManager.getConfiguredQuotaRefreshMinutes());
  }

  hasActiveTimers(): boolean {
    return Boolean(this.startupQuotaRefreshTimer || this.periodicQuotaRefreshTimer);
  }

  getEpoch(): number {
    return this.autoQuotaRefreshEpoch;
  }

  scheduleExpiredQuotaCorrection(
    targetId: string | null,
    quota: QuotaData | null | undefined,
    nowMs: number = Date.now(),
  ): void {
    // H-71: Respect GRAVITYBOX_DISABLE_AUTO_QUOTA_REFRESH / isDisabledByEnv() uniformly across all automatic refresh paths.
    if (this.deps.isStopping() || this.deps.isFixture() || this.isDisabledByEnv() || !this.isAutoQuotaRefreshEnabled()) return;
    if (!hasExpiredQuotaWindow(quota, nowMs)) return;
    const key = targetId || '__live_unsaved__';
    const lastAttempt = this.expiredWindowRefreshAt.get(key) ?? 0;
    if (nowMs - lastAttempt < 60_000) return;
    this.expiredWindowRefreshAt.set(key, nowMs);
    const scheduledEpoch = this.autoQuotaRefreshEpoch;
    const shouldContinue = () =>
      !this.deps.isStopping() && !this.isDisabledByEnv() && this.isAutoQuotaRefreshEnabled() && this.autoQuotaRefreshEpoch === scheduledEpoch;
    if (targetId) {
      void this.deps.accountsManager.refreshQuota(targetId, globalThis.fetch, { shouldContinue }).catch(() => {});
    } else {
      void this.deps.accountsManager
        .probeLiveLanguageServer(globalThis.fetch, { forceRefresh: true })
        .then(res => {
          if (!shouldContinue()) return;
          return this.deps.persistLiveIdeModelsIfPresent(res);
        })
        .catch(() => {});
    }
  }

  clearTimers(): void {
    if (this.startupQuotaRefreshTimer) {
      clearTimeout(this.startupQuotaRefreshTimer);
      this.startupQuotaRefreshTimer = undefined;
    }
    if (this.periodicQuotaRefreshTimer) {
      clearInterval(this.periodicQuotaRefreshTimer);
      this.periodicQuotaRefreshTimer = undefined;
    }
  }

  maybeScheduleAutoQuotaRefresh(): void {
    if (this.deps.isStopping() || this.deps.isFixture() || this.isDisabledByEnv()) return;
    if (this.autoQuotaRefreshCheckInFlight) return;
    const minutes = this.deps.accountsManager.getConfiguredQuotaRefreshMinutes();
    const validInterval = isAutoQuotaRefreshMinutes(minutes);
    if (!validInterval) {
      if (this.periodicQuotaRefreshTimer || this.startupQuotaRefreshTimer) {
        this.autoQuotaRefreshEpoch += 1;
        this.clearTimers();
      }
      return;
    }
    const epoch = this.autoQuotaRefreshEpoch;
    const isAutoRefreshStillValid = () =>
      !this.deps.isStopping()
      && epoch === this.autoQuotaRefreshEpoch
      && this.deps.accountsManager.getConfiguredQuotaRefreshMinutes() === minutes
      && isAutoQuotaRefreshMinutes(minutes);
    const hasLocalOAuthClient = this.deps.hasLocalOAuthClientConfigured();
    const cooldownMs = minutes * 60_000;
    const autoIntervalDue = !(
      this.lastAutoQuotaRefreshIntervalMinutes === minutes
      && Date.now() - this.lastAutoQuotaRefreshStartAt < cooldownMs
    );
    const onlineSshSessions = this.deps.getRemoteSessionsSnapshot().filter(s => s.state === 'connected');
    if (!autoIntervalDue && onlineSshSessions.length === 0) return;
    this.autoQuotaRefreshCheckInFlight = true;
    void (async () => {
      try {
        if (!isAutoRefreshStillValid()) return;
        const nowMs = Date.now();
        const nowSec = nowMs / 1000;
        const staleMs = this.deps.accountsManager.getConfiguredQuotaStaleSeconds() * 1000;
        const sshRefreshIntervalMs = Math.max(30_000, Math.min(cooldownMs, staleMs));

        // 1. 在线 SSH 主机纳入定时静默配额刷新
        const overdueRemoteKeys = onlineSshSessions
          .filter(s => !s.observedAt || nowMs - s.observedAt >= sshRefreshIntervalMs)
          .map(s => s.remoteKey);
        if (overdueRemoteKeys.length > 0 && isAutoRefreshStillValid()) {
          await this.deps.probeOverdueRemoteSessions(overdueRemoteKeys, isAutoRefreshStillValid);
        }
        if (!isAutoRefreshStillValid()) return;

        if (!autoIntervalDue || this.deps.hasRunningTask()) return;
        if (nowMs < this.nextLocalAccountCheckAtMs) return;
        const index = await this.deps.accountsManager.loadIndex();
        if (!isAutoRefreshStillValid()) return;
        const enabledSummaries = index.accounts.filter(acc => !acc.disabled);
        if (enabledSummaries.length === 0) {
          this.nextLocalAccountCheckAtMs = nowMs + 60_000;
          return;
        }
        const intervalSec = minutes * 60;
        const identity = await this.deps.resolveActiveIdentityForIpc();
        if (!isAutoRefreshStillValid()) return;
        const activeRemoteEmails = new Set(
          this.deps
            .getRemoteSessionsSnapshot(nowMs)
            .filter(s => s.state === 'connected' && typeof s.email === 'string' && s.email.trim().length > 0)
            .map(s => s.email!.trim().toLowerCase()),
        );
        let hasOverdueAccount = false;
        let earliestNextDueMs = Number.POSITIVE_INFINITY;
        for (const summary of enabledSummaries) {
          if (!isAutoRefreshStillValid()) return;
          const saved = await this.deps.accountsManager.getAccount(summary.id).catch(() => null);
          if (!saved || saved.disabled || saved.validation_blocked) continue;
          if (accountCredentialReadiness(saved, nowSec).state === 'needs_authorization') continue;
          const isActive = identity.activeEmailLower
            ? saved.email.trim().toLowerCase() === identity.activeEmailLower
            : saved.id === index.current_account_id;
          const isRemoteActive = activeRemoteEmails.has(saved.email.trim().toLowerCase());
          const standbyStatus = computeStandbyRefreshStatus(saved, {
            isActive,
            isRemoteActive,
            hasLocalOAuthClient,
            nowMs,
          });
          const lastUpdated = saved.quota?.last_updated ?? 0;

          if (standbyStatus.canBackgroundRefresh) {
            if (!lastUpdated || nowSec - lastUpdated >= intervalSec) {
              hasOverdueAccount = true;
            } else {
              earliestNextDueMs = Math.min(earliestNextDueMs, (lastUpdated + intervalSec) * 1000);
            }
          }
        }
        if (!hasOverdueAccount || !isAutoRefreshStillValid()) {
          // 无到期账号时按最早到期时间或 60s 节流，避免每 30s 空转重读全盘账号文件
          if (isAutoRefreshStillValid()) {
            this.nextLocalAccountCheckAtMs = Number.isFinite(earliestNextDueMs)
              ? Math.max(nowMs + 30_000, Math.min(earliestNextDueMs, nowMs + cooldownMs))
              : nowMs + Math.min(cooldownMs, 60_000);
          }
          return;
        }
        if (this.deps.hasRunningTask()) return;
        this.nextLocalAccountCheckAtMs = 0;
        this.lastAutoQuotaRefreshStartAt = Date.now();
        this.lastAutoQuotaRefreshIntervalMinutes = minutes;
        this.deps.startQuotaRefreshTask({ shouldContinue: isAutoRefreshStillValid });
      } catch {}
    })().finally(() => {
      this.autoQuotaRefreshCheckInFlight = false;
    });
  }

  syncTimers(options?: { initialStartup?: boolean }): void {
    if (this.deps.isStopping() || this.deps.isFixture() || this.isDisabledByEnv()) {
      this.autoQuotaRefreshEpoch += 1;
      this.clearTimers();
      return;
    }
    const minutes = this.deps.accountsManager.getConfiguredQuotaRefreshMinutes();
    if (minutes !== this.lastObservedAutoQuotaRefreshMinutes) {
      this.nextLocalAccountCheckAtMs = 0;
      this.lastObservedAutoQuotaRefreshMinutes = minutes;
      this.autoQuotaRefreshEpoch += 1;
    }
    if (!isAutoQuotaRefreshMinutes(minutes)) {
      this.clearTimers();
      return;
    }
    if (!this.periodicQuotaRefreshTimer) {
      this.periodicQuotaRefreshTimer = setInterval(
        () => this.maybeScheduleAutoQuotaRefresh(),
        this.deps.pollTickMs ?? 30_000,
      );
      this.periodicQuotaRefreshTimer.unref?.();
      if (options?.initialStartup) {
        this.startupQuotaRefreshTimer = setTimeout(() => {
          this.startupQuotaRefreshTimer = undefined;
          this.maybeScheduleAutoQuotaRefresh();
        }, this.deps.startupDelayMs ?? 5_000);
        this.startupQuotaRefreshTimer.unref?.();
      }
    }
  }

  startConfigWatch(): void {
    if (this.configFileWatcher || this.deps.isFixture() || this.isDisabledByEnv()) return;
    const watchFn = this.deps.watchDir ?? watch;
    try {
      const watcher = watchFn(this.deps.stateDir, (_eventType, filename) => {
        if (!filename || filename === 'config.json') {
          this.syncTimers();
        }
      });
      watcher.on('error', () => {
        try {
          watcher.close();
        } catch {}
        if (this.configFileWatcher === watcher) {
          this.configFileWatcher = undefined;
        }
      });
      watcher.unref?.();
      this.configFileWatcher = watcher;
    } catch {
      this.configFileWatcher = undefined;
    }
  }

  dispose(): void {
    this.autoQuotaRefreshEpoch += 1;
    this.clearTimers();
    if (this.configFileWatcher) {
      try {
        this.configFileWatcher.close();
      } catch {}
      this.configFileWatcher = undefined;
    }
  }
}
