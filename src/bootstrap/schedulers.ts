import type { Account, AccountsManager } from '../accounts.js';
import {
  DictionarySyncScheduler,
  PricingSyncScheduler,
  QuotaRefreshScheduler,
  type ActiveIpcIdentity,
} from '../background-schedulers.js';
import type { AssistantStatus, Controller } from '../controller.js';
import type { DictionaryFeedManager } from '../dictionary-feed.js';
import { bt } from '../i18n.js';
import { registerObservedModelsFromSource, type sanitizeLiveIdeModelsSnapshot } from '../pricing-catalog-runtime.js';
import type { RemoteEnvCoordinator } from '../remote-env-coordinator.js';
import type { Tasks } from '../tasks.js';
import type { UsageStatsManager } from '../usage.js';

export interface StartQuotaRefreshTaskDeps {
  tasks: Tasks;
  controller: Controller;
  accountsManager: AccountsManager;
  remoteEnv: RemoteEnvCoordinator;
  onStatus: (status: AssistantStatus) => void;
}

export function createStartQuotaRefreshTask(deps: StartQuotaRefreshTaskDeps) {
  const { tasks, controller, accountsManager, remoteEnv, onStatus } = deps;
  return (taskOptions?: { shouldContinue?: () => boolean }) =>
    tasks.begin('quota-refresh', bt('main.task.quota_refresh_title'), async (signal, progress, _commit) => {
      const guard = taskOptions?.shouldContinue;
      if (guard && !guard()) {
        return {
          summary: {
            message: bt('main.task.quota_refresh_ok', { total: 0, incompletePart: '', stalePart: '' }),
            updatedCount: 0,
            failures: [],
            incomplete: 0,
            skippedStandby: 0,
          },
        };
      }
      const remoteProbePromise = controller.getRemoteSessionsSnapshot().some(s => s.state !== 'disconnected')
        ? remoteEnv
            .buildRemoteSessionsPayload({ force: true, ...(guard ? { shouldContinue: guard } : {}) })
            .catch(() => [] as Record<string, unknown>[])
        : Promise.resolve([] as Record<string, unknown>[]);
      const localRefreshPromise =
        guard && !guard()
          ? Promise.resolve({
              accounts: [] as Account[],
              failures: [] as Array<{ id: string; error: string }>,
              skippedStandby: 0,
            })
          : accountsManager.refreshAllQuotas(globalThis.fetch, {
              signal,
              ...(guard ? { shouldContinue: guard } : {}),
              onAccountUpdated: (account, done, total) => {
                if (account?.quota?.models?.length) {
                  registerObservedModelsFromSource(account.quota.models, {
                    sourceKind: account.quota.source === 'live' ? 'account_live' : 'account_cloud',
                    observedAt: account.quota.last_updated ?? null,
                  });
                }
                progress(done, total);
              },
            });
      const [result] = await Promise.all([localRefreshPromise, remoteProbePromise]);
      if (controller.getRemoteSessionsSnapshot().length > 0) {
        onStatus(controller.snapshot());
      }
      const localUpdatedIds = new Set(result.accounts.map(a => a.id));
      const remoteRefreshedIds = new Set<string>();
      for (const s of controller.getRemoteSessionsSnapshot()) {
        if (
          s.state === 'connected' &&
          s.quota?.models?.length &&
          s.matchedLocalAccountId &&
          !localUpdatedIds.has(s.matchedLocalAccountId)
        ) {
          remoteRefreshedIds.add(s.matchedLocalAccountId);
        }
      }
      const extraRemoteUpdated = remoteRefreshedIds.size;
      const rawSkippedStandby = (result as { skippedStandby?: number }).skippedStandby ?? 0;
      const skippedStandby = Math.max(0, rawSkippedStandby - extraRemoteUpdated);
      const updatedCount = result.accounts.length + extraRemoteUpdated;
      const incomplete = result.accounts.filter(a => a.quota?.refresh_state?.complete === false).length;
      const warnings = result.accounts.filter(a => a.quota_refresh_error || a.quota?.refresh_state?.complete === false).length;
      const staleAccounts = result.accounts.filter(a => (a.quota?.stale_groups?.length ?? 0) > 0).length;
      const staleGroups = result.accounts.reduce((total, a) => total + (a.quota?.stale_groups?.length ?? 0), 0);
      const incompletePart = incomplete ? bt('main.task.quota_refresh_incomplete_part', { count: incomplete }) : '';
      const stalePart = staleAccounts
        ? bt('main.task.quota_refresh_stale_part', { accounts: staleAccounts, groups: staleGroups })
        : '';
      const hasFailures = result.failures.length > 0;
      const message = hasFailures
        ? bt('main.task.quota_refresh_failures', { total: updatedCount, failed: result.failures.length })
        : updatedCount === 0 && skippedStandby > 0
          ? bt('main.task.quota_refresh_standby_only', { skipped: skippedStandby })
          : skippedStandby > 0
            ? bt('main.task.quota_refresh_ok_with_standby', { updated: updatedCount, skipped: skippedStandby })
            : bt('main.task.quota_refresh_ok', { total: updatedCount, incompletePart, stalePart });
      const ok = !hasFailures && incomplete === 0;
      const partial = (hasFailures || incomplete > 0) && updatedCount > 0;
      return {
        ok,
        partial,
        incomplete,
        updated: updatedCount,
        failed: result.failures.length,
        skippedStandby,
        warnings,
        staleAccounts,
        staleGroups,
        remoteRefreshedCount: extraRemoteUpdated,
        message,
      };
    });
}

export interface BackgroundSchedulersHandle {
  pricingSyncScheduler: PricingSyncScheduler;
  dictionarySyncScheduler: DictionarySyncScheduler;
  quotaRefreshScheduler: QuotaRefreshScheduler;
  disposeAll: () => void;
}

export function startBackgroundSchedulers(deps: {
  stateDir: string;
  usageManager: UsageStatsManager;
  dictionaryFeed: DictionaryFeedManager;
  controller: Controller;
  accountsManager: AccountsManager;
  tasks: Tasks;
  remoteEnv: RemoteEnvCoordinator;
  hasLocalOAuthClientConfigured: () => boolean;
  resolveActiveIdentityForIpc: () => Promise<ActiveIpcIdentity>;
  startQuotaRefreshTask: (opts?: { shouldContinue?: () => boolean }) => string;
  persistLiveIdeModelsIfPresent: (live: Parameters<typeof sanitizeLiveIdeModelsSnapshot>[0]) => Promise<void>;
  isStopping: () => boolean;
  isFixture: () => boolean;
}): BackgroundSchedulersHandle {
  const {
    stateDir,
    usageManager,
    dictionaryFeed,
    controller,
    accountsManager,
    tasks,
    remoteEnv,
    hasLocalOAuthClientConfigured,
    resolveActiveIdentityForIpc,
    startQuotaRefreshTask,
    persistLiveIdeModelsIfPresent,
    isStopping,
    isFixture,
  } = deps;

  const pricingSyncScheduler = new PricingSyncScheduler({
    usageManager,
    isStopping,
  });
  usageManager.setOnAutoPricingSyncDue(() => pricingSyncScheduler.schedule('timer'));
  pricingSyncScheduler.start();

  const dictionarySyncScheduler = new DictionarySyncScheduler({
    dictionaryFeed,
    isStopping,
    isFixture,
    isLocalizationActive: () => {
      const snap = controller.snapshot();
      if (snap.translationEnabled === false) return false;
      if (
        snap.localizationState === 'native_upstream' ||
        snap.localizationState === 'disabled_by_locale' ||
        snap.localizationState === 'paused'
      ) {
        return false;
      }
      return true;
    },
  });
  dictionarySyncScheduler.start();

  const quotaRefreshScheduler = new QuotaRefreshScheduler({
    stateDir,
    accountsManager,
    getRemoteSessionsSnapshot: nowMs => controller.getRemoteSessionsSnapshot(nowMs),
    hasRunningTask: () => tasks.list().some(t => t.state === 'running'),
    hasLocalOAuthClientConfigured,
    resolveActiveIdentityForIpc,
    probeOverdueRemoteSessions: (keys, shouldContinue) => remoteEnv.probeOverdueRemoteSessions(keys, shouldContinue),
    startQuotaRefreshTask: opts => startQuotaRefreshTask(opts),
    persistLiveIdeModelsIfPresent,
    isStopping,
    isFixture,
  });
  quotaRefreshScheduler.syncTimers({ initialStartup: true });
  quotaRefreshScheduler.startConfigWatch();
  remoteEnv.startPeriodicSync();

  return {
    pricingSyncScheduler,
    dictionarySyncScheduler,
    quotaRefreshScheduler,
    disposeAll: () => {
      pricingSyncScheduler.dispose();
      dictionarySyncScheduler.dispose();
      quotaRefreshScheduler.dispose();
      remoteEnv.stopPeriodicSync();
    },
  };
}
