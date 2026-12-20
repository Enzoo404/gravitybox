import { join } from 'node:path';
import {
  cleanAndLocalizeRefreshError,
  getGoogleClientId,
  getGoogleClientSecret,
} from '../accounts.js';
import { detectInstalledChannels } from '../application-target.js';
import { Controller, type AssistantStatus } from '../controller.js';
import { atomicJson } from '../files.js';
import { EnvironmentRegistry, normalizeSubscriptionTier } from '../ipc-projections.js';
import type { ApiPricingEntry } from '../pricing-types.js';
import { registerObservedModelsFromSource } from '../pricing-catalog-runtime.js';
import { RemoteEnvCoordinator } from '../remote-env-coordinator.js';
import {
  RemoteUsageSyncCoordinator,
  type RemoteGenerationEvent,
  type RemoteUsageSyncReceipt,
} from '../remote-usage-sync.js';
import { Tasks } from '../tasks.js';
import type { LedgerEvent } from '../usage-ledger.js';
import type { SyncReceipt } from '../usage-types.js';
import type { BootstrapCliConfig } from './cli-config.js';
import type { CoreDataServices } from './data-services.js';
import type { LocalizationRuntime } from './localization-runtime.js';

export { createCoreDataServices, type CoreDataServices } from './data-services.js';

export interface ControllerAndRemoteRuntime {
  environmentRegistry: EnvironmentRegistry;
  controller: Controller;
  remoteSyncCoordinator: RemoteUsageSyncCoordinator;
  remoteEnv: RemoteEnvCoordinator;
  tasks: Tasks;
  setEnsureDictionaryReady: (fn: () => Promise<void>) => void;
  buildUnifiedEnvironmentSnapshot: (
    options?: Parameters<RemoteEnvCoordinator['buildUnifiedEnvironmentSnapshot']>[0]
  ) => ReturnType<RemoteEnvCoordinator['buildUnifiedEnvironmentSnapshot']>;
  onStatus: (status: AssistantStatus) => void;
  cancelRunningDeepScan: () => void;
  awaitWriteChain: () => Promise<void>;
  hydrateStartupSnapshots: () => Promise<void>;
}

export async function createControllerAndRemoteRuntime(deps: {
  config: BootstrapCliConfig;
  services: CoreDataServices;
  localization: LocalizationRuntime;
  isStopping: () => boolean;
  onControllerCreated?: (controller: Controller) => void;
}): Promise<ControllerAndRemoteRuntime> {
  const { config, services, localization, isStopping, onControllerCreated } = deps;
  const {
    stateDir,
    channelStateDir,
    geminiDir,
    channel,
    appPath,
    profile,
    target,
    explicitInstallState,
    fixture,
    shortcutEnabled,
    configuredPrivacyMaskAccounts,
  } = config;
  const { accountsManager, usageManager, isAutoQuotaRefreshEnabled, matchCachedAccountId, refreshCachedAccountIds, applyAccountSnapshotToUsageManager, probeLiveCached } = services;
  const { store, initialLang, initialDictInfo, initiallyPaused, hudEnabled, getApplyChain } = localization;

  let statusTasks: Tasks | undefined;
  let remoteEnvCoordinator: RemoteEnvCoordinator | undefined;
  let ensureDictionaryReadyRef: (() => Promise<void>) | undefined;
  const environmentRegistry = new EnvironmentRegistry();

  const buildUnifiedEnvironmentSnapshot = (
    options?: Parameters<RemoteEnvCoordinator['buildUnifiedEnvironmentSnapshot']>[0]
  ) =>
    remoteEnvCoordinator?.buildUnifiedEnvironmentSnapshot(options) ?? {
      environments: [],
      environmentsRevision: 0,
      remoteSyncRevision: 0,
      focusedEnvironmentId: 'local',
      remoteSessions: [],
    };

  let pendingStatus: Record<string, unknown> | undefined;
  let writingStatus = false;
  let lastStatusKey = '';
  let lastStatusWrite = 0;
  let writeChain = Promise.resolve();

  const onStatus = (status: AssistantStatus) => {
    remoteEnvCoordinator?.syncRemoteTargetStateAndMaybeTriggerSync();
    const envSnapshot = buildUnifiedEnvironmentSnapshot();
    const installState = explicitInstallState ?? detectInstalledChannels(channel);
    const oauthClientConfigured = Boolean(getGoogleClientId() && getGoogleClientSecret());
    const snapshot = {
      ...status,
      remoteSessions: envSnapshot.remoteSessions,
      environments: envSnapshot.environments,
      environmentsRevision: envSnapshot.environmentsRevision,
      environmentsInstanceId: environmentRegistry.instanceId,
      remoteSyncRevision: envSnapshot.remoteSyncRevision,
      focusedEnvironmentId: envSnapshot.focusedEnvironmentId,
      oauthClientConfigured,
      applicationChannel: channel,
      applicationLabel: target.label,
      accountSwitchSupported: target.supportsAccountSwitch,
      bothApplicationsInstalled: installState.bothInstalled,
      availableChannels: installState.channels,
      pricingRevision: usageManager.getPricingRevision(),
      taskRevision: statusTasks?.revision ?? 0,
      runningTasks: statusTasks?.list().filter(t => t.state === 'running').length ?? 0,
    };
    const { updatedAt: _updatedAt, rssMB: _rssMB, ...meaningful } = snapshot;
    const key = JSON.stringify(meaningful);
    if (key === lastStatusKey && Date.now() - lastStatusWrite < 30000) return;
    lastStatusKey = key;
    lastStatusWrite = Date.now();
    pendingStatus = snapshot;
    if (!writingStatus) {
      writingStatus = true;
      writeChain = writeChain
        .catch(() => {})
        .then(async () => {
          try {
            while (pendingStatus) {
              const current = pendingStatus;
              pendingStatus = undefined;
              await atomicJson(join(stateDir, 'status.json'), current, undefined, { durability: 'relaxed', compact: true });
            }
          } finally {
            writingStatus = false;
          }
        })
        .catch(() => {});
    }
  };

  accountsManager.setOnLiveQuotaObserved(event => {
    if (isStopping() || fixture) return;
    const matchedId = event.accountId || (event.accountEmail ? matchCachedAccountId(event.accountEmail) : null);
    void usageManager
      .recordQuotaCycleObservation({
        accountId: matchedId,
        accountEmail: event.accountEmail ?? null,
        subscriptionTier: event.subscriptionTier ?? null,
        environmentKind: event.environmentKind,
        environmentId: event.environmentId ?? (event.environmentKind === 'ssh' ? 'ssh' : 'local'),
        quota: event.quota,
        nowMs: event.nowMs,
        staleAfterSeconds: accountsManager.getConfiguredQuotaStaleSeconds(),
      })
      .catch(() => {});
  });

  const controller = new Controller({
    initiallyPaused,
    locale: initialLang.resolvedLocale,
    configuredLanguage: initialLang.configuredLanguage,
    hasTargetDictionary: initialDictInfo.hasTargetDictionary,
    shortcutEnabled,
    hudEnabled,
    privacyMaskAccounts: configuredPrivacyMaskAccounts === true,
    appPath,
    profile,
    fixture,
    geminiDir,
    dictionary: store.current!,
    stateDir: channelStateDir,
    selectDictionary: async version => {
      let dictionary = await store.selectVersion(version);
      if (controller.snapshot().translationEnabled === true && !store.isLoaded && ensureDictionaryReadyRef) {
        await ensureDictionaryReadyRef();
        dictionary = store.current ?? dictionary;
      }
      await getApplyChain();
      return dictionary;
    },
    reloadDictionary: async () => {
      if (!store.isLoaded && ensureDictionaryReadyRef) {
        await ensureDictionaryReadyRef();
      } else {
        await store.reload();
      }
      await getApplyChain();
      if (store.lastError) throw new Error(store.lastError);
    },
    onStatus,
  });
  onControllerCreated?.(controller);

  const remoteSyncCoordinator = new RemoteUsageSyncCoordinator({
    stateDir,
    getTargets: () => controller.getConnectedRemoteRpcTargets(),
    ledger: {
      receipts: (opts?: { scopedByEnvironment?: boolean }) => usageManager.getSyncReceipts(opts),
      save: async (
        events: RemoteGenerationEvent[],
        options?: { billingPrices?: Record<string, unknown>; receipts?: RemoteUsageSyncReceipt[] }
      ) => {
        const res = await usageManager.ingestRemoteUsageBatch(
          events as LedgerEvent[],
          (options?.receipts ?? []) as SyncReceipt[],
          options?.billingPrices ? { billingPrices: options.billingPrices as Record<string, ApiPricingEntry> } : undefined
        );
        return res;
      },
    },
    resolveMatchedLocalAccountId: matchCachedAccountId,
    getBillingPrices: () => usageManager.getBillingPricingTable(),
    perTargetBudgetMs: 15_000,
    identityVerifyCooldownMs: 180_000,
    // 远端配额刷新统一交由首次探测、按配置周期的 maybeScheduleAutoQuotaRefresh 及手动刷新负责，
    // 避免每 45 秒一次的用量同步身份复核绕过刷新周期或在「仅手动」模式下后台拉取配额。
    includeQuotaInIdentityProbe: false,
    onIdentityObserved: info => {
      if (info.quotaIncluded !== false && info.live.quota?.models?.length) {
        registerObservedModelsFromSource(info.live.quota.models, {
          sourceKind: 'live',
          observedAt: info.live.quota.last_updated ?? Math.floor(info.observedAtMs / 1000),
        });
        if (!isStopping() && !fixture) {
          const matchedId = info.live.email ? matchCachedAccountId(info.live.email) : null;
          void usageManager
            .recordQuotaCycleObservation({
              accountId: matchedId,
              accountEmail: info.live.email ?? null,
              subscriptionTier: info.live.quota.subscription_tier ?? null,
              environmentKind: 'ssh',
              environmentId: info.environmentId,
              quota: info.live.quota,
              nowMs: info.observedAtMs,
              staleAfterSeconds: accountsManager.getConfiguredQuotaStaleSeconds(),
            })
            .catch(() => {});
        }
      }
      controller.applyObservedRemoteIdentity({
        environmentId: info.environmentId,
        remoteKey: info.remoteKey,
        live: info.live,
        observedAtMs: info.observedAtMs,
        quotaIncluded: info.quotaIncluded,
        matchAccountId: matchCachedAccountId,
        getQuotaOverview: (quota, nowMs) => accountsManager.getAccountQuotaOverview({ quota }, { nowMs }),
      });
      remoteEnvCoordinator?.syncRemoteTargetStateAndMaybeTriggerSync();
      if (!isStopping()) {
        onStatus(controller.snapshot());
      }
    },
    onCommitted: info => {
      if (info.committedReceipts && info.committedReceipts.length > 0) {
        remoteEnvCoordinator?.recordCommittedReceipts(info.committedReceipts);
      }
      remoteEnvCoordinator?.syncRemoteTargetStateAndMaybeTriggerSync();
      if (!isStopping()) {
        onStatus(controller.snapshot());
      }
    },
  });

  const remoteEnv = new RemoteEnvCoordinator({
    controller,
    accountsManager,
    usageManager,
    environmentRegistry,
    remoteSyncCoordinator,
    isStopping,
    isFixture: () => Boolean(fixture),
    isAutoQuotaRefreshEnabled,
    matchCachedAccountId,
    refreshCachedAccountIds,
    onStatus,
  });
  remoteEnvCoordinator = remoteEnv;

  const tasks = new Tasks(stateDir, () => onStatus(controller.snapshot()));
  statusTasks = tasks;
  await tasks.start();

  usageManager.setOnPricingUpdated(() => {
    onStatus(controller.snapshot());
    void controller.refreshHudForPricingChange().catch(() => {});
  });

  const cancelRunningDeepScan = () => {
    const deepScan = tasks.list().find(t => t.kind === 'deep-scan' && t.state === 'running');
    if (deepScan) tasks.cancel(deepScan.id);
  };

  const hydrateStartupSnapshots = async (): Promise<void> => {
    await Promise.all([
      remoteSyncCoordinator.observationStore.load().catch(() => {}),
      usageManager
        .getSyncReceipts()
        .then(receipts => {
          remoteEnv.recordCommittedReceipts(Object.values(receipts ?? {}));
        })
        .catch(() => {}),
      probeLiveCached()
        .catch(() => null)
        .then(async startupLive => {
          const listRes = await accountsManager.listAccounts({ liveEmailHint: startupLive?.email ?? null });
          applyAccountSnapshotToUsageManager(startupLive?.email, listRes.accounts);
          for (const acc of listRes.accounts) {
            if (acc.quota?.models?.length) {
              registerObservedModelsFromSource(acc.quota.models, {
                sourceKind: acc.quota.source === 'live' ? 'account_live' : 'account_cloud',
                observedAt: acc.quota.last_updated ?? null,
              });
            }
          }
          if (listRes.active_account) {
            const q = accountsManager.getAccountQuotaOverview(listRes.active_account);
            remoteEnv.setCachedLocalAccountSnapshot({
              email: listRes.active_account.email,
              name: listRes.active_account.name ?? '',
              tier: normalizeSubscriptionTier(q.subscriptionTier),
              quota: listRes.active_account.quota ?? null,
              observedAtSec: listRes.active_account.quota?.last_updated ?? null,
              lastError: cleanAndLocalizeRefreshError(listRes.active_account.quota_refresh_error) ?? '',
            });
          }
        })
        .catch(() => {}),
    ]);
  };

  return {
    environmentRegistry,
    controller,
    remoteSyncCoordinator,
    remoteEnv,
    tasks,
    setEnsureDictionaryReady: fn => {
      ensureDictionaryReadyRef = fn;
    },
    buildUnifiedEnvironmentSnapshot,
    onStatus,
    cancelRunningDeepScan,
    awaitWriteChain: async () => {
      await writeChain.catch(() => {});
    },
    hydrateStartupSnapshots,
  };
}
