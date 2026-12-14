import { homedir } from 'node:os';
import { join } from 'node:path';
import { GoogleAccountLogin } from '../account-oauth.js';
import { validateAccountPolicy } from '../account-policy.js';
import { AccountSwitchService } from '../account-switch.js';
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
import { CacheMaintenance } from '../maintenance.js';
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
  cacheMaintenance: CacheMaintenance;
  accountsManager: AccountsManager;
  accountLogin: GoogleAccountLogin;
  switchService: AccountSwitchService;
  usageManager: UsageStatsManager;
  liveIdeModelsPath: string;
  isAutoQuotaRefreshEnabled: () => boolean;
  persistLiveIdeModelsIfPresent: (live: Parameters<typeof sanitizeLiveIdeModelsSnapshot>[0]) => Promise<void>;
  probeLiveCached: (options?: { identityOnly?: boolean }) => Promise<Awaited<ReturnType<AccountsManager['probeLiveLanguageServer']>>>;
  getAccountSyncedAt: () => number;
  refreshCachedAccountIds: (accounts: ReadonlyArray<{ id?: string; email?: string }>) => void;
  matchCachedAccountId: (email: string) => string | null;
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

  const cacheMaintenance = new CacheMaintenance(
    profile,
    isWindows() ? undefined : join(homedir(), '.Trash'),
    undefined,
    { stateDir: channelStateDir, geminiDir, appPath }
  );
  const accountsManager = new AccountsManager(stateDir, { target });
  const liveIdeModelsPath = join(stateDir, 'live-ide-models.json');
  let liveSnapshotWriteChain = Promise.resolve();
  let lastLiveSnapshotDedupKey = '';

  const usageManager = new UsageStatsManager({ stateDir, geminiDir });

  async function persistLiveIdeModelsIfPresent(live: Parameters<typeof sanitizeLiveIdeModelsSnapshot>[0]): Promise<void> {
    if (!live?.quota?.models?.length) return;
    const epochBefore = getModelMappingEpoch();
    registerObservedModelsFromSource(live.quota.models);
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
      .then(() => atomicJson(liveIdeModelsPath, snapshot))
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

  const accountLogin = new GoogleAccountLogin((token, signal, beforeCommit) =>
    accountsManager.addAccountFromOAuth(token, signal, globalThis.fetch, { beforeCommit })
  );
  const switchService = new AccountSwitchService(accountsManager, { stateDir, profile, channel, homeDir, geminiDir });
  void switchService.drainPendingRecoveryPurges().catch(() => {});
  void switchService.pruneExpiredRecovery().catch(() => {});

  cacheMaintenance.setHooks({
    archiveDatabases: dbPaths => usageManager.archiveDatabasesBeforeClear(dbPaths),
    onMutated: () => usageManager.invalidateCache(),
  });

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

  async function syncActiveAccountToUsageManager(forceSync = false): Promise<void> {
    const now = Date.now();
    if (!forceSync && now - accountSyncedAt < 4500) return;
    if (accountSyncInFlight) return accountSyncInFlight;
    accountSyncInFlight = (async () => {
      try {
        const live = await probeLiveCached().catch(() => null);
        const listRes = await accountsManager.listAccounts({ liveEmailHint: live?.email ?? null }).catch(() => null);
        if (listRes?.accounts) {
          refreshCachedAccountIds(listRes.accounts);
          usageManager.setKnownAccounts(
            listRes.accounts.map(a => ({
              id: a.id,
              email: a.email,
              name: a.name ?? null,
            }))
          );
        }
        const observedEmail = typeof live?.email === 'string' && /^[^\s@]+@[^\s@]+$/.test(live.email) ? live.email : null;
        if (observedEmail) {
          const matched = listRes?.accounts.find(account => account.email.toLowerCase() === observedEmail.toLowerCase());
          usageManager.setCurrentAccountContext({
            id: matched?.id ?? observedEmail,
            email: observedEmail,
          });
        } else {
          usageManager.setCurrentAccountContext(undefined);
        }
        accountSyncedAt = Date.now();
      } catch {}
    })().finally(() => {
      accountSyncInFlight = null;
    });
    return accountSyncInFlight;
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
    await usageManager.hydratePricingCatalog().catch(() => {});
    await (async () => {
      const startupLive = await probeLiveCached({ identityOnly: true }).catch(() => null);
      const listRes = await accountsManager.listAccounts({ liveEmailHint: startupLive?.email ?? null }).catch(() => null);
      for (const acc of listRes?.accounts ?? []) {
        if (acc.quota?.models?.length) {
          registerObservedModelsFromSource(acc.quota.models);
        }
      }
      const installedVer = await readInstalledAppBundleVersion(target.appPath).catch(() => '');
      const snap = installedVer ? await readValidLiveIdeModelsSnapshot(liveIdeModelsPath, installedVer).catch(() => null) : null;
      if (snap?.models?.length) {
        registerObservedModelsFromSource(snap.models);
      }
    })().catch(() => {});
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
    cacheMaintenance,
    accountsManager,
    accountLogin,
    switchService,
    usageManager,
    liveIdeModelsPath,
    isAutoQuotaRefreshEnabled,
    persistLiveIdeModelsIfPresent,
    probeLiveCached,
    getAccountSyncedAt: () => accountSyncedAt,
    refreshCachedAccountIds,
    matchCachedAccountId,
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
