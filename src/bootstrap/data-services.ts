import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { GoogleAccountLogin } from '../account-oauth.js';
import { validateAccountPolicy } from '../account-policy.js';
import type { AccountSwitchService } from '../account-switch.js';
import {
  AccountsManager,
  getGoogleClientId,
  getGoogleClientSecret,
  type AutoSwitchConfig,
} from '../accounts.js';
import type { ActiveIpcIdentity } from '../background-schedulers.js';
import { atomicJson, readOptionalJson } from '../files.js';
import type { RecommendationPreviewResult } from '../ipc/context.js';
import { projectAccountForIpcNormalized as projectAccountNormalizedWithManager } from '../ipc-projections.js';
import type { CacheMaintenance } from '../maintenance.js';
import { getModelMappingEpoch } from '../model-catalog.js';
import { isWindows } from '../platform/index.js';
import {
  buildPricingCatalogPayloadSnapshot,
  readInstalledAppBundleVersion,
  readValidLiveIdeModelsSnapshot,
  registerObservedModelsFromSource,
  sanitizeLiveIdeModelsSnapshot,
} from '../pricing-catalog-runtime.js';
import { isAutoQuotaRefreshMinutes } from '../remote-env-coordinator.js';
import { UsageStatsManager } from '../usage.js';
import type { BootstrapCliConfig } from './cli-config.js';

export interface CoreDataServices {
  getCacheMaintenance: () => Promise<CacheMaintenance>;
  accountsManager: AccountsManager;
  getAccountLogin: () => Promise<GoogleAccountLogin>;
  closeAccountLoginIfLoaded: () => Promise<void>;
  getSwitchService: () => Promise<AccountSwitchService>;
  drainSwitchRecoveryIfPresent: () => void;
  usageManager: UsageStatsManager;
  liveIdeModelsPath: string;
  isAutoQuotaRefreshEnabled: () => boolean;
  persistLiveIdeModelsIfPresent: (live: Parameters<typeof sanitizeLiveIdeModelsSnapshot>[0]) => Promise<void>;
  probeLiveCached: (options?: { identityOnly?: boolean }) => Promise<Awaited<ReturnType<AccountsManager['probeLiveLanguageServer']>>>;
  getAccountSyncedAt: () => number;
  refreshCachedAccountIds: (accounts: ReadonlyArray<{ id?: string; email?: string }>) => void;
  matchCachedAccountId: (email: string) => string | null;
  applyAccountSnapshotToUsageManager: (
    liveEmail: string | null | undefined,
    accounts: ReadonlyArray<{ id: string; email: string; name?: string | null }>
  ) => void;
  syncActiveAccountToUsageManager: (forceSync?: boolean) => Promise<void>;
  buildPricingCatalogPayload: () => ReturnType<typeof buildPricingCatalogPayloadSnapshot>;
  syncActiveOfficialModelsToUsageManager: () => Promise<void>;
  projectAccountForIpcNormalized: (
    account: Parameters<typeof projectAccountNormalizedWithManager>[0],
    options?: Parameters<typeof projectAccountNormalizedWithManager>[2]
  ) => Record<string, unknown> | null;
  hasLocalOAuthClientConfigured: () => boolean;
  resolveActiveIdentityForIpc: () => Promise<ActiveIpcIdentity>;
  isIdentityActiveAccount: (
    identity: ActiveIpcIdentity,
    account: { id?: string | null; email?: string | null } | null | undefined
  ) => boolean;
  recommendationPreview: (config: unknown, cached: boolean) => Promise<RecommendationPreviewResult | null>;
  hydratePricingAndObservedModels: () => Promise<void>;
  awaitLiveSnapshotWriteChain: () => Promise<void>;
}

export function createCoreDataServices(deps: {
  config: BootstrapCliConfig;
  maybeScheduleAutoPricingSync: (reason: 'startup' | 'timer' | 'unpriced' | 'enabled' | 'proxy_updated', unpricedKeys?: string[]) => void;
}): CoreDataServices {
  const { config, maybeScheduleAutoPricingSync } = deps;
  const { stateDir, channelStateDir, geminiDir, homeDir, profile, channel, appPath, target, configuredAutoPricingSync } = config;

  let cacheMaintenancePromise: Promise<CacheMaintenance> | null = null;
  const getCacheMaintenance = (): Promise<CacheMaintenance> => {
    if (!cacheMaintenancePromise) {
      cacheMaintenancePromise = import('../maintenance.js')
        .then(({ CacheMaintenance }) => {
          const instance = new CacheMaintenance(
            profile,
            isWindows() ? undefined : join(homedir(), '.Trash'),
            undefined,
            { stateDir: channelStateDir, geminiDir, appPath }
          );
          instance.setHooks({
            archiveDatabases: dbPaths => usageManager.archiveDatabasesBeforeClear(dbPaths),
            onMutated: () => usageManager.invalidateCache(),
          });
          return instance;
        })
        .catch(err => {
          cacheMaintenancePromise = null;
          throw err;
        });
    }
    return cacheMaintenancePromise;
  };
  const accountsManager = new AccountsManager(stateDir, { target });
  const liveIdeModelsPath = join(stateDir, 'live-ide-models.json');
  let liveSnapshotWriteChain = Promise.resolve();
  let lastLiveSnapshotDedupKey = '';

  const usageManager = new UsageStatsManager({ stateDir, geminiDir });

  async function persistLiveIdeModelsIfPresent(live: Parameters<typeof sanitizeLiveIdeModelsSnapshot>[0]): Promise<void> {
    if (!live?.quota?.models?.length) return;
    const epochBefore = getModelMappingEpoch();
    registerObservedModelsFromSource(live.quota.models, {
      sourceKind: 'live',
      observedAt: live.quota.last_updated ?? Math.floor(Date.now() / 1000),
    });
    if (getModelMappingEpoch() !== epochBefore) {
      usageManager.invalidateUnresolvedModelCache();
    }
    const appVersion = await readInstalledAppBundleVersion(target.appPath);
    const snapshot = sanitizeLiveIdeModelsSnapshot(live, appVersion);
    if (!snapshot) return;
    const dedupKey = JSON.stringify({
      appVersion: snapshot.appVersion,
      tier: snapshot.tier,
      models: snapshot.models,
    });
    if (dedupKey === lastLiveSnapshotDedupKey) return;
    lastLiveSnapshotDedupKey = dedupKey;
    liveSnapshotWriteChain = liveSnapshotWriteChain
      .catch(() => {})
      .then(() => atomicJson(liveIdeModelsPath, snapshot, undefined, { compact: true }))
      .catch(() => {});
    await liveSnapshotWriteChain;
  }

  const isAutoQuotaRefreshEnabled = () => isAutoQuotaRefreshMinutes(accountsManager.getConfiguredQuotaRefreshMinutes());
  const isManualOnlyQuotaRefreshConfigured = () => !isAutoQuotaRefreshEnabled();

  async function probeLiveCached(options?: { identityOnly?: boolean }) {
    const identityOnly = options?.identityOnly === true || isManualOnlyQuotaRefreshConfigured();
    const live = await accountsManager.probeLiveLanguageServer(globalThis.fetch, identityOnly ? { identityOnly: true } : {});
    if (!identityOnly) {
      await persistLiveIdeModelsIfPresent(live);
    }
    return live;
  }

  let accountLoginPromise: Promise<GoogleAccountLogin> | null = null;
  const getAccountLogin = (): Promise<GoogleAccountLogin> => {
    if (!accountLoginPromise) {
      accountLoginPromise = import('../account-oauth.js')
        .then(({ GoogleAccountLogin }) =>
          new GoogleAccountLogin((token, signal, beforeCommit) =>
            accountsManager.addAccountFromOAuth(token, signal, globalThis.fetch, { beforeCommit })
          )
        )
        .catch(err => {
          accountLoginPromise = null;
          throw err;
        });
    }
    return accountLoginPromise;
  };
  const closeAccountLoginIfLoaded = async (): Promise<void> => {
    if (!accountLoginPromise) return;
    const instance = await accountLoginPromise.catch(() => null);
    await instance?.close().catch(() => {});
  };

  let switchServicePromise: Promise<AccountSwitchService> | null = null;
  const getSwitchService = (): Promise<AccountSwitchService> => {
    if (!switchServicePromise) {
      switchServicePromise = import('../account-switch.js')
        .then(({ AccountSwitchService }) =>
          new AccountSwitchService(accountsManager, { stateDir, profile, channel, homeDir, geminiDir })
        )
        .catch(err => {
          switchServicePromise = null;
          throw err;
        });
    }
    return switchServicePromise;
  };
  const drainSwitchRecoveryIfPresent = (): void => {
    const journalPath = join(stateDir, 'account-switch-journal-stable.json');
    const hasPendingFiles =
      existsSync(join(stateDir, 'pending-recovery-purges.json')) ||
      existsSync(journalPath) ||
      existsSync(`${journalPath}.rollback.json`);
    if (!hasPendingFiles) return;
    void getSwitchService()
      .then(svc => {
        void svc.drainPendingRecoveryPurges().catch(() => {});
        void svc.pruneExpiredRecovery().catch(() => {});
      })
      .catch(() => {});
  };

  let accountSyncInFlight: Promise<void> | null = null;
  let accountSyncedAt = 0;
  const cachedAccountIdsByEmail = new Map<string, string>();
  const refreshCachedAccountIds = (accounts: ReadonlyArray<{ id?: string; email?: string }>): void => {
    cachedAccountIdsByEmail.clear();
    for (const a of accounts) {
      if (a.email && a.id) cachedAccountIdsByEmail.set(a.email.trim().toLowerCase(), a.id);
    }
  };
  const matchCachedAccountId = (email: string): string | null =>
    cachedAccountIdsByEmail.get(email.trim().toLowerCase()) ?? null;

  function applyAccountSnapshotToUsageManager(
    liveEmail: string | null | undefined,
    accounts: ReadonlyArray<{ id: string; email: string; name?: string | null }>
  ): void {
    refreshCachedAccountIds(accounts);
    usageManager.setKnownAccounts(
      accounts.map(a => ({
        id: a.id,
        email: a.email,
        name: a.name ?? null,
      }))
    );
    const observedEmail = typeof liveEmail === 'string' && /^[^\s@]+@[^\s@]+$/.test(liveEmail) ? liveEmail : null;
    if (observedEmail) {
      const matched = accounts.find(account => account.email.toLowerCase() === observedEmail.toLowerCase());
      usageManager.setCurrentAccountContext({
        id: matched?.id ?? observedEmail,
        email: observedEmail,
      });
    } else {
      usageManager.setCurrentAccountContext(undefined);
    }
    accountSyncedAt = Date.now();
  }

  async function syncActiveAccountToUsageManager(forceSync = false): Promise<void> {
    const now = Date.now();
    if (!forceSync && now - accountSyncedAt < 4500) return;
    if (accountSyncInFlight) {
      if (!forceSync) return accountSyncInFlight;
      // Wait for any stale in-flight sync(s) to settle before running a fresh forced pass
      // so account switch/rollback/import never returns with pre-mutation identity state.
      while (accountSyncInFlight) {
        await accountSyncInFlight.catch(() => {});
      }
    }
    const run = (async () => {
      try {
        const live = await probeLiveCached().catch(() => null);
        const listRes = await accountsManager.listAccounts({ liveEmailHint: live?.email ?? null }).catch(() => null);
        applyAccountSnapshotToUsageManager(live?.email, listRes?.accounts ?? []);
      } catch {}
    })().finally(() => {
      if (accountSyncInFlight === run) {
        accountSyncInFlight = null;
      }
    });
    accountSyncInFlight = run;
    return run;
  }

  const buildPricingCatalogPayload = () =>
    buildPricingCatalogPayloadSnapshot({
      appPath: target.appPath,
      liveIdeModelsPath,
      probeLiveCached,
      usageManager,
      accountsManager,
    });

  async function syncActiveOfficialModelsToUsageManager(): Promise<void> {
    try {
      const payload = await buildPricingCatalogPayload();
      if (payload.unpricedLiveModels.length > 0) {
        maybeScheduleAutoPricingSync('unpriced', payload.unpricedLiveModels.map((m) => m.key));
      }
    } catch {}
  }

  const hydratePricingAndObservedModels = async (): Promise<void> => {
    const pricePrefs = await readOptionalJson<{ enabled?: boolean }>(
      join(stateDir, 'pricing-preferences.json'),
      'pricing-preferences.json'
    );
    if (pricePrefs) usageManager.setAutoRemotePricingSync(pricePrefs.enabled === true);
    else if (typeof configuredAutoPricingSync === 'boolean') usageManager.setAutoRemotePricingSync(configuredAutoPricingSync);
    await Promise.all([
      usageManager.hydratePricingCatalog().catch(() => {}),
      (async () => {
        const installedVer = await readInstalledAppBundleVersion(target.appPath).catch(() => '');
        const snap = installedVer ? await readValidLiveIdeModelsSnapshot(liveIdeModelsPath, installedVer).catch(() => null) : null;
        if (snap?.models?.length) {
          registerObservedModelsFromSource(snap.models, {
            sourceKind: 'snapshot',
            observedAt: snap.observedAt,
          });
        }
      })().catch(() => {}),
    ]);
  };

  function projectAccountForIpcNormalized(
    account: Parameters<typeof projectAccountNormalizedWithManager>[0],
    options?: Parameters<typeof projectAccountNormalizedWithManager>[2]
  ): Record<string, unknown> | null {
    return projectAccountNormalizedWithManager(account, accountsManager, options);
  }

  const hasLocalOAuthClientConfigured = () => Boolean(getGoogleClientId() && getGoogleClientSecret());

  const resolveActiveIdentityForIpc = async (): Promise<ActiveIpcIdentity> => {
    const live = await probeLiveCached().catch(() => null);
    const detectedEmail = live?.email ?? (await accountsManager.detectCurrentAntigravityEmail({ liveEmailHint: null }).catch(() => null));
    const index = await accountsManager.loadIndex().catch(() => null);
    const activeEmailLower = detectedEmail?.trim().toLowerCase() ?? null;
    let activeId = index?.current_account_id ?? null;
    if (activeEmailLower && index) {
      activeId = index.accounts.find(a => a.email.trim().toLowerCase() === activeEmailLower)?.id ?? null;
    }
    return { activeId, activeEmailLower };
  };

  const isIdentityActiveAccount = (
    identity: ActiveIpcIdentity,
    account: { id?: string | null; email?: string | null } | null | undefined
  ): boolean => {
    if (!account) return false;
    if (identity.activeEmailLower && account.email) {
      return account.email.trim().toLowerCase() === identity.activeEmailLower;
    }
    return Boolean(!identity.activeEmailLower && account.id && identity.activeId === account.id);
  };

  async function recommendationPreview(configInput: unknown, cached: boolean): Promise<RecommendationPreviewResult | null> {
    if (configInput !== undefined) validateAccountPolicy(configInput);
    const live = await (cached ? probeLiveCached() : accountsManager.probeLiveLanguageServer()).catch(() => null);
    const detectedEmail = live?.email ?? (await accountsManager.detectCurrentAntigravityEmail({ liveEmailHint: null }).catch(() => null));
    const index = await accountsManager.loadIndex();
    const currentId = detectedEmail ? index.accounts.find(a => a.email.toLowerCase() === detectedEmail.toLowerCase())?.id : undefined;
    if (live?.email && !currentId) return null;
    return accountsManager.selectBestAccount(
      configInput as (Partial<AutoSwitchConfig> & Record<string, unknown>) | undefined,
      { currentId, currentEmail: detectedEmail ?? undefined, currentQuota: live?.quota }
    );
  }

  return {
    getCacheMaintenance,
    accountsManager,
    getAccountLogin,
    closeAccountLoginIfLoaded,
    getSwitchService,
    drainSwitchRecoveryIfPresent,
    usageManager,
    liveIdeModelsPath,
    isAutoQuotaRefreshEnabled,
    persistLiveIdeModelsIfPresent,
    probeLiveCached,
    getAccountSyncedAt: () => accountSyncedAt,
    refreshCachedAccountIds,
    matchCachedAccountId,
    applyAccountSnapshotToUsageManager,
    syncActiveAccountToUsageManager,
    buildPricingCatalogPayload,
    syncActiveOfficialModelsToUsageManager,
    projectAccountForIpcNormalized,
    hasLocalOAuthClientConfigured,
    resolveActiveIdentityForIpc,
    isIdentityActiveAccount,
    recommendationPreview,
    hydratePricingAndObservedModels,
    awaitLiveSnapshotWriteChain: async () => {
      await liveSnapshotWriteChain.catch(() => {});
    },
  };
}
