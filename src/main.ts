import { applicationChannel, savedApplicationChannel, applicationTarget, detectInstalledChannels, type ApplicationChannel, type ApplicationTarget } from './application-target.js';
import { GoogleAccountLogin } from './account-oauth.js';
import { AccountSwitchService } from './account-switch.js';
import { AccountsManager, cleanAndLocalizeRefreshError, getGoogleClientId, getGoogleClientSecret, type Account } from './accounts.js';
import { UsageStatsManager } from './usage.js';
import { getModelMappingEpoch } from './model-catalog.js';
import { closeSqliteReadPool } from './sqlite-read.js';
import {
  buildPricingCatalogPayloadSnapshot,
  readInstalledAppBundleVersion,
  readValidLiveIdeModelsSnapshot,
  registerObservedModelsFromSource,
  sanitizeLiveIdeModelsSnapshot,
  type LiveIdeModelSnapshotEntry,
  type LiveIdeModelsSnapshot,
} from './pricing-catalog-runtime.js';
export {
  readInstalledAppBundleVersion,
  readValidLiveIdeModelsSnapshot,
  sanitizeLiveIdeModelsSnapshot,
  type LiveIdeModelSnapshotEntry,
  type LiveIdeModelsSnapshot,
};
import {
  EnvironmentRegistry,
  mergeLiveQuotaWithSaved,
  normalizeSubscriptionTier,
  projectAccountForIpcNormalized as projectAccountNormalizedWithManager,
  projectQuotaContract,
} from './ipc-projections.js';
import {
  RemoteEnvCoordinator,
  isAutoQuotaRefreshMinutes,
  toRemoteQuotaCandidates,
} from './remote-env-coordinator.js';
import {
  DictionarySyncScheduler,
  PricingSyncScheduler,
  QuotaRefreshScheduler,
} from './background-schedulers.js';
export { isAutoQuotaRefreshMinutes };
export function isManualOnlyQuotaRefreshConfiguredFor(
  accountsManager: Pick<AccountsManager, 'getConfiguredQuotaRefreshMinutes'>
): boolean {
  return !isAutoQuotaRefreshMinutes(accountsManager.getConfiguredQuotaRefreshMinutes());
}
export { mergeLiveQuotaWithSaved, normalizeSubscriptionTier, projectQuotaContract };
import { CacheMaintenance } from './maintenance.js';
import { defaultReleaseUpdateDownloader } from './release-update-downloader.js';
import { mkdir, lstat, chmod, readFile, writeFile } from 'node:fs/promises';
import { realpathSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DictionaryStore, loadDictionary, dictionaryFromEntries, validateEntries, validateTemplateRules, resolveDictionaryForLocale } from './dictionary.js';
import { DictionaryFeedManager } from './dictionary-feed.js';
import { bt, setActiveLocale, resolveInitialRuntimeLanguage, resolveLocale } from './i18n.js';
import { Controller, type AssistantStatus } from './controller.js';
import {
  RemoteUsageSyncCoordinator,
  type RemoteGenerationEvent,
  type RemoteUsageSyncReceipt,
} from './remote-usage-sync.js';
import type { LedgerEvent } from './usage-ledger.js';
import type { SyncReceipt } from './usage-types.js';
import { atomicJson, readOptionalJson, sanitizeError } from './files.js';
import { discover } from './discovery.js';
import { Tasks } from './tasks.js';
import { acquireProcessLease, withProcessLease, type ProcessLease } from './process-lock.js';
import { createHash } from 'node:crypto';
import { IdempotencyStore, canonicalPayload } from './ipc-idempotency.js';
export { canonicalPayload } from './ipc-idempotency.js';
import { loadProxyConfigFromStateDir } from './proxy.js';
import { cliOption, sanitizeErrorMessage } from './ipc/utils.js';
import {
  GITHUB_LATEST_RELEASE_URL,
  GITHUB_RELEASES_PAGE_URL,
  checkLatestGitHubRelease,
  type ReleaseUpdateCheckResult,
} from './release-update-checker.js';
import {
  ReleaseUpdateDownloader,
  parseSha256SidecarText,
  resolveWindowsUpdateCacheDir,
  type ReleaseUpdateDownloadStatus,
} from './release-update-downloader.js';
import { sendIpcRequestToEndpoint, request } from './ipc/client.js';
import {
  resolveUnsavedLiveSubscriptionTier,
  refreshStandbyAccountViaRemoteSsh,
  buildDashboardAggregate,
  type DashboardAggregateDeps,
  type DashboardAggregate,
} from './ipc/dashboard-aggregate.js';
import { detectActivePbConversationWrite } from './ipc/pb-activity.js';
import type { IpcHandlerContext } from './ipc/context.js';
import {
  tryHandleSyncSystemCommand,
  isConcurrentReadCommand,
  dispatchConcurrentReadCommand,
  dispatchSerializedWriteCommand,
} from './ipc/router.js';

export {
  GITHUB_LATEST_RELEASE_URL,
  GITHUB_RELEASES_PAGE_URL,
  checkLatestGitHubRelease,
  ReleaseUpdateDownloader,
  parseSha256SidecarText,
  resolveWindowsUpdateCacheDir,
  sendIpcRequestToEndpoint,
  request,
  resolveUnsavedLiveSubscriptionTier,
  refreshStandbyAccountViaRemoteSsh,
  buildDashboardAggregate,
  detectActivePbConversationWrite,
};
export type {
  ReleaseUpdateCheckResult,
  ReleaseUpdateDownloadStatus,
  DashboardAggregateDeps,
  DashboardAggregate,
};
import {
  cleanupIpcEndpoint,
  cleanupIpcSession,
  defaultAppSupportDir,
  defaultGravityBoxStateDir,
  finalizeIpcEndpointAfterListen,
  isOwnedByCurrentUser,
  isWindows,
  pathsEqual,
  prepareIpcEndpointForListen,
  prepareWindowsIpcForListen,
  resolveIpcEndpoint,
  verifyIpcAuthToken,
  writeIpcSession,
  type WindowsIpcSession,
} from './platform/index.js';

async function run() {
  const projectRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
  if (process.cwd() !== '/' && pathsEqual(resolve(process.cwd()), projectRoot)) {
    const cwdEnvPath = join(projectRoot, '.env');
    const cwdEnvInfo = await lstat(cwdEnvPath).catch(() => null);
    if (cwdEnvInfo && cwdEnvInfo.isFile() && !cwdEnvInfo.isSymbolicLink() && isOwnedByCurrentUser(cwdEnvInfo)) {
      try {
        process.loadEnvFile?.(cwdEnvPath);
      } catch (error: any) {
        if (error?.code !== 'ENOENT') {
          // ignore
        }
      }
    }
  }
  const args = process.argv.slice(2);
  const option = (name: string, fallback?: string) =>
    fallback === undefined ? cliOption(args, name) : cliOption(args, name, fallback);
  const command = option('--command');
  if (command) { console.log(JSON.stringify(await request(command))); return; }
  if (args.includes('--heal')) throw new Error(bt('main.heal_unsupported'));
  const stateDir = resolve(cliOption(args, '--state-dir', defaultGravityBoxStateDir()));
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const stateInfo = await lstat(stateDir);
  if (!stateInfo.isDirectory() || stateInfo.isSymbolicLink() || !isOwnedByCurrentUser(stateInfo)) throw new Error(bt('main.state_dir_mismatch'));
  if (!isWindows()) await chmod(stateDir, 0o700);
  const envPath = join(stateDir, '.env');
  const envInfo = await lstat(envPath).catch(() => null);
  if (envInfo && envInfo.isFile() && !envInfo.isSymbolicLink() && isOwnedByCurrentUser(envInfo)) {
    try {
      process.loadEnvFile?.(envPath);
    } catch (error: any) {
      if (error?.code !== 'ENOENT') {
        // ignore
      }
    }
  }
  let windowsIpcSession: WindowsIpcSession | null = null;
  let socketPath = resolveIpcEndpoint(stateDir);
  let configuredChannel: unknown;
  let configuredHudEnabled: unknown;
  let configuredTranslationEnabled: unknown;
  let configuredAppLanguage: unknown;
  let configuredAutoPricingSync: unknown;
  let configuredAutoDictionarySync: unknown;
  let configuredPrivacyMaskAccounts: unknown;
  try {
    const parsedCfg = JSON.parse(readFileSync(join(stateDir, 'config.json'), 'utf8'));
    configuredChannel = parsedCfg.applicationChannel;
    configuredHudEnabled = parsedCfg.hudEnabled;
    configuredTranslationEnabled = parsedCfg.translationEnabled;
    configuredAppLanguage = parsedCfg.appLanguage;
    configuredAutoPricingSync = parsedCfg.autoPricingSyncEnabled;
    configuredAutoDictionarySync = parsedCfg.autoDictionarySyncEnabled;
    configuredPrivacyMaskAccounts = parsedCfg.privacyMaskAccounts;
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(bt('main.channel_config_unreadable')); }
  loadProxyConfigFromStateDir(stateDir);
  const explicitLocaleArg = option('--locale');
  const explicitSystemLocalesArg = option('--system-locales');
  const initialSystemLocales = explicitSystemLocalesArg
    ? explicitSystemLocalesArg.split(',').map((s) => s.trim()).filter(Boolean)
    : undefined;
  const effectiveInitialSystemLocales = initialSystemLocales?.length ? initialSystemLocales : undefined;
  const explicitChannelArg = option('--channel');
  const explicitAppArg = option('--app');
  const explicitProfileArg = option('--profile');
  const requestedChannel = explicitChannelArg !== undefined ? applicationChannel(explicitChannelArg) : savedApplicationChannel(configuredChannel);
  const hasExplicitAppAndProfile = Boolean(explicitAppArg && explicitProfileArg);
  const explicitInstallState = hasExplicitAppAndProfile
    ? { channels: [requestedChannel] as ApplicationChannel[], bothInstalled: false, effectiveChannel: requestedChannel }
    : null;
  let channel: ApplicationChannel = (explicitChannelArg || explicitAppArg || explicitProfileArg)
    ? requestedChannel
    : detectInstalledChannels(requestedChannel).effectiveChannel;
  let appPath: string;
  let profile: string;
  if (hasExplicitAppAndProfile) {
    appPath = explicitAppArg!;
    profile = explicitProfileArg!;
  } else {
    const selectedTarget = applicationTarget(channel);
    appPath = explicitAppArg ?? selectedTarget.appPath;
    profile = explicitProfileArg ?? selectedTarget.profile;
  }
  let target: ApplicationTarget = applicationTarget(channel, undefined, { appPath, profile });
  let channelStateDir = stateDir;
  if (args.includes('--diagnose')) {
    const endpoint = await discover(appPath, profile);
    console.log(JSON.stringify(endpoint ? { found: true, pid: endpoint.pid, appVersion: endpoint.appVersion, legacyPatch: endpoint.legacyPatch, loopback: true } : { found: false })); return;
  }
  const backendLease: ProcessLease = await acquireProcessLease(join(stateDir, 'backend.lock'), 0);
  const earlySignalExit = () => { backendLease.releaseSync(); process.exit(0); };
  process.once('exit', () => backendLease.releaseSync());
  process.once('SIGTERM', earlySignalExit);
  process.once('SIGINT', earlySignalExit);
  let stopping = false;
  let storeHandle: DictionaryStore | undefined;
  let controllerHandle: Controller | undefined;
  let tasksHandle: Tasks | undefined;
  let serverHandle: ReturnType<typeof createServer> | undefined;
  let cleanupIpcHandle: (() => Promise<void>) | undefined;
  let pricingSyncScheduler: PricingSyncScheduler | undefined;
  let dictionarySyncScheduler: DictionarySyncScheduler | undefined;
  let quotaRefreshScheduler: QuotaRefreshScheduler | undefined;
  let remoteEnvCoordinator: RemoteEnvCoordinator | undefined;
  let remoteSyncCoordinatorHandle: RemoteUsageSyncCoordinator | undefined;
  let accountLoginHandle: GoogleAccountLogin | undefined;
  let usageManagerHandle: UsageStatsManager | undefined;
  let liveSnapshotWriteChain = Promise.resolve();
  let writeChain = Promise.resolve();
  let cacheChain = Promise.resolve();
  try {
  const geminiDir = option('--gemini-dir', process.env.GRAVITYBOX_GEMINI_DIR || process.env.GEMINI_DIR || join(homedir(), '.gemini'))!;
  const cacheMaintenance = new CacheMaintenance(profile, isWindows() ? undefined : join(homedir(), '.Trash'), undefined, { stateDir: channelStateDir, geminiDir, appPath });
  const accountsManager = new AccountsManager(stateDir, { target });
  const liveIdeModelsPath = join(stateDir, 'live-ide-models.json');
  let lastLiveSnapshotDedupKey = '';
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
  const isManualOnlyQuotaRefreshConfigured = () => isManualOnlyQuotaRefreshConfiguredFor(accountsManager);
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
  accountLoginHandle = accountLogin;
  const homeDir = option('--home-dir', process.env.GRAVITYBOX_HOME_DIR || homedir())!;
  const appSupportDir = option('--app-support-dir', process.env.GRAVITYBOX_APP_SUPPORT_DIR || defaultAppSupportDir())!;
  const switchService = new AccountSwitchService(accountsManager, { stateDir, profile, channel, homeDir, geminiDir });
  void switchService.drainPendingRecoveryPurges().catch(() => {});
  void switchService.pruneExpiredRecovery().catch(() => {});
  const usageManager = new UsageStatsManager({ stateDir, geminiDir });
  usageManagerHandle = usageManager;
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
          usageManager.setKnownAccounts(listRes.accounts.map(a => ({
            id: a.id,
            email: a.email,
            name: a.name ?? null,
          })));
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
    })().finally(() => { accountSyncInFlight = null; });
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

  const maybeScheduleAutoPricingSync = (
    reason: 'startup' | 'timer' | 'unpriced' | 'enabled' | 'proxy_updated',
    unpricedKeys?: string[],
  ) => pricingSyncScheduler?.schedule(reason, unpricedKeys);
  const maybeScheduleAutoDictionarySync = (
    reason: 'startup' | 'timer' | 'enabled' | 'proxy_updated',
  ) => dictionarySyncScheduler?.schedule(reason);

  async function syncActiveOfficialModelsToUsageManager(): Promise<void> {
    try {
      const payload = await buildPricingCatalogPayload();
      if (payload.unpricedLiveModels.length > 0) {
        maybeScheduleAutoPricingSync('unpriced', payload.unpricedLiveModels.map((m) => m.key));
      }
    } catch {}
  }
  const pricePrefs = await readOptionalJson<{ enabled?: boolean }>(join(stateDir, 'pricing-preferences.json'), 'pricing-preferences.json');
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
  const PERSISTABLE_IDEMPOTENCY_COMMANDS = new Set<string>([
    'account_upsert',
    'account_rename',
    'account_reorder',
    'account_delete',
    'account_switch',
    'account_switch_rollback',
    'account_recovery_clear',
    'account_import_json',
    'account_import_local_scan',
    'account_import_cockpit',
    'auto_switch_set',
    'language_set',
    'translation_set',
    'proxy_set',
    'privacy_mask_set',
    'maintenance_clear',
    'maintenance_smart_clear',
    'maintenance_restore',
  ]);
  const idempotencyStore = new IdempotencyStore({
    persistPath: join(stateDir, 'ipc-idempotency-cache.json'),
  });

  function projectAccountForIpcNormalized(
    account: Parameters<typeof projectAccountNormalizedWithManager>[0],
    options?: Parameters<typeof projectAccountNormalizedWithManager>[2],
  ): Record<string, unknown> | null {
    return projectAccountNormalizedWithManager(account, accountsManager, options);
  }
  const hasLocalOAuthClientConfigured = () => Boolean(getGoogleClientId() && getGoogleClientSecret());
  type ActiveIpcIdentity = { activeId: string | null; activeEmailLower: string | null };
  const resolveActiveIdentityForIpc = async (): Promise<ActiveIpcIdentity> => {
    const live = await probeLiveCached().catch(() => null);
    const detectedEmail = live?.email ?? await accountsManager.detectCurrentAntigravityEmail({ liveEmailHint: null }).catch(() => null);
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
    account: { id?: string | null; email?: string | null } | null | undefined,
  ): boolean => {
    if (!account) return false;
    if (identity.activeEmailLower && account.email) {
      return account.email.trim().toLowerCase() === identity.activeEmailLower;
    }
    return Boolean(!identity.activeEmailLower && account.id && identity.activeId === account.id);
  };
  // Preserve the original config once before migrating the retired channel.
  if (configuredChannel === 'insiders') {
    const configPath = join(stateDir, 'config.json');
    await withProcessLease(join(stateDir, 'config.json.lock'), async () => {
      const original = await readFile(configPath, 'utf8');
      const document = JSON.parse(original);
      if (document.applicationChannel === 'insiders') {
        await writeFile(join(stateDir, 'config-before-stable-only.json'), original, { mode: 0o600, flag: 'wx' })
          .catch(error => { if (error.code !== 'EEXIST') throw error; });
        await atomicJson(configPath, { ...document, applicationChannel: 'stable' });
      }
    }, { timeoutMs: 5000 });
  }
  if (isWindows()) {
    windowsIpcSession = await prepareWindowsIpcForListen(stateDir);
    socketPath = windowsIpcSession.pipeName;
  } else {
    await prepareIpcEndpointForListen(socketPath);
  }
  const cleanupIpc = async () => {
    if (windowsIpcSession) {
      await cleanupIpcSession(stateDir, process.pid).catch(() => {});
    } else {
      await cleanupIpcEndpoint(socketPath).catch(() => {});
    }
  };
  await mkdir(channelStateDir, { recursive: true, mode: 0o700 });
  const userDir = join(stateDir, '词典'); await mkdir(userDir, { recursive: true, mode: 0o700 });
  const userInfo = await lstat(userDir);
  if (userInfo.isSymbolicLink() || !userInfo.isDirectory() || !isOwnedByCurrentUser(userInfo)) throw new Error(bt('main.dict_dir_mismatch'));
  const personalPath = join(userDir, '个人覆盖.json');
  try { await lstat(personalPath); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') await atomicJson(personalPath, {}); else throw error; }
  const baseDir = fileURLToPath(new URL('../dict/', import.meta.url));
  const runtimePrefs = await readOptionalJson<{ language?: string; translationEnabled?: boolean; hudEnabled?: boolean }>(join(stateDir, 'runtime-preferences.json'), 'runtime-preferences.json');
  const preferredConfiguredLanguage =
    explicitLocaleArg ??
    (typeof configuredAppLanguage === 'string' && configuredAppLanguage.trim()
      ? configuredAppLanguage
      : typeof runtimePrefs?.language === 'string' && runtimePrefs.language.trim()
      ? runtimePrefs.language
      : effectiveInitialSystemLocales || process.env.GRAVITYBOX_SYSTEM_LOCALES
      ? 'system'
      : undefined);
  const initialLang =
    preferredConfiguredLanguage !== undefined || runtimePrefs?.translationEnabled !== undefined
      ? resolveInitialRuntimeLanguage({
          configuredLanguage: preferredConfiguredLanguage,
          legacyTranslationEnabled: runtimePrefs?.translationEnabled,
          systemLocales: effectiveInitialSystemLocales,
        })
      : { configuredLanguage: 'zh-Hans', resolvedLocale: 'zh-Hans' };
  setActiveLocale(initialLang.resolvedLocale);
  const initialDictInfo = await resolveDictionaryForLocale(baseDir, initialLang.resolvedLocale);
  let explicitTranslationDisabled =
    configuredTranslationEnabled === false
    || (configuredTranslationEnabled === undefined && runtimePrefs?.translationEnabled === false && initialLang.resolvedLocale !== 'en');
  let initiallyPaused =
    explicitTranslationDisabled
    || initialLang.resolvedLocale === 'en'
    || !initialDictInfo.hasTargetDictionary;
  const store = new DictionaryStore(initialDictInfo.baseDir, userDir);
  storeHandle = store;
  let applyChain = Promise.resolve();
  let latestRemoteDictEntries: Record<string, string> | null = null;
  const dictionaryFeed = new DictionaryFeedManager({
    stateDir,
    baseDir,
    testBaseUrl: process.env.GRAVITYBOX_DICTIONARY_FEED_TEST_BASE_URL,
    onApplied: async (entries) => {
      await store.setRemoteLayer(store.baseDir === baseDir ? entries : null);
      latestRemoteDictEntries = entries;
      await applyChain;
      await controllerHandle?.refreshBundleVerification();
      await writeChain.catch(() => {});
    },
  });
  let dictionaryFeedHydratePromise: Promise<void> | null = null;
  const ensureDictionaryFeedHydrated = async (): Promise<void> => {
    if (!dictionaryFeedHydratePromise) {
      dictionaryFeedHydratePromise = (async () => {
        const hydratedRemoteDict = await dictionaryFeed.hydrateOnStartup(
          typeof configuredAutoDictionarySync === 'boolean' ? configuredAutoDictionarySync : false
        );
        latestRemoteDictEntries = hydratedRemoteDict.entries;
        if (hydratedRemoteDict.entries && store.baseDir === baseDir) {
          if (store.isLoaded) {
            await store.setRemoteLayer(hydratedRemoteDict.entries);
          } else {
            store.setInitialRemoteLayer(hydratedRemoteDict.entries);
          }
        }
      })().catch((err) => {
        dictionaryFeedHydratePromise = null;
        throw err;
      });
    }
    await dictionaryFeedHydratePromise;
  };
  const loadFallbackDictionary = async () => {
    try {
      const cachedRaw = JSON.parse(await readFile(join(channelStateDir, 'last-valid-dictionary.json'), 'utf8'));
      return dictionaryFromEntries(
        validateEntries(cachedRaw.entries),
        cachedRaw.templateRules ? validateTemplateRules(cachedRaw.templateRules) : undefined
      );
    } catch {
      return await loadDictionary(store.baseDir);
    }
  };
  if (initiallyPaused) {
    // 零词典冷启动：关汉化或英文模式启动不解析 dict/base.json、不建目录 fs.watch、不水合远端词典缓存
    store.startDeferred(loadFallbackDictionary);
  } else {
    await ensureDictionaryFeedHydrated();
    const fallback = await loadFallbackDictionary();
    await store.start(fallback);
  }
  let statusTasks: Tasks | undefined;
  const environmentRegistry = new EnvironmentRegistry();
  const buildUnifiedEnvironmentSnapshot = (options?: Parameters<RemoteEnvCoordinator['buildUnifiedEnvironmentSnapshot']>[0]) =>
    remoteEnvCoordinator?.buildUnifiedEnvironmentSnapshot(options) ?? {
      environments: [],
      environmentsRevision: 0,
      remoteSyncRevision: 0,
      focusedEnvironmentId: 'local',
      remoteSessions: [],
    };
  let pendingStatus: any, writingStatus = false, lastStatusKey = "", lastStatusWrite = 0;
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
    const {updatedAt,rssMB,...meaningful}=snapshot;const key=JSON.stringify(meaningful);
    if(key===lastStatusKey&&Date.now()-lastStatusWrite<30000)return;
    lastStatusKey=key;lastStatusWrite=Date.now();pendingStatus=snapshot;
    if(!writingStatus) {writingStatus=true;writeChain=writeChain.catch(()=>{}).then(async()=>{try {while(pendingStatus){const snapshot=pendingStatus;pendingStatus=undefined;await atomicJson(join(stateDir,'status.json'),snapshot,undefined,{durability:'relaxed'});}}finally{writingStatus=false;}}).catch(()=>{});}
  };
  let fixture: { port: number; origin: string } | undefined;
  if (option('--fixture-port')) {
    const port = Number(option('--fixture-port')), origin = option('--fixture-origin');
    if (!Number.isInteger(port) || !origin || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error(bt('main.fixture_invalid'));
    fixture = { port, origin };
  }
  const shortcutEnabled = !!fixture;
  accountsManager.setOnLiveQuotaObserved(event => {
    if (stopping || fixture) return;
    const matchedId = event.accountId || (event.accountEmail ? matchCachedAccountId(event.accountEmail) : null);
    void usageManager.recordQuotaCycleObservation({
      accountId: matchedId,
      accountEmail: event.accountEmail ?? null,
      subscriptionTier: event.subscriptionTier ?? null,
      environmentKind: event.environmentKind,
      environmentId: event.environmentId ?? (event.environmentKind === 'ssh' ? 'ssh' : 'local'),
      quota: event.quota,
      nowMs: event.nowMs,
      staleAfterSeconds: accountsManager.getConfiguredQuotaStaleSeconds(),
    }).catch(() => {});
  });
  let hudEnabled = typeof configuredHudEnabled === 'boolean' ? configuredHudEnabled : true;
  if (runtimePrefs && typeof configuredHudEnabled !== 'boolean' && typeof runtimePrefs.hudEnabled === 'boolean') {
    hudEnabled = runtimePrefs.hudEnabled;
  }
  const saveRuntimePreferences = async (patch: {
    language?: string;
    translationEnabled?: boolean;
    hudEnabled?: boolean;
    persistTranslationPreference?: boolean;
  }) => {
    const currentPrefs = (await readOptionalJson<Record<string, unknown>>(join(stateDir, 'runtime-preferences.json'), 'runtime-preferences.json')) ?? {};
    const { persistTranslationPreference, ...persistedPatch } = patch;
    const nextPrefs = { ...currentPrefs, translationEnabled: controller.snapshot().translationEnabled !== false, hudEnabled, ...persistedPatch };
    if (typeof patch.hudEnabled === 'boolean' || typeof patch.language === 'string' || (persistTranslationPreference && typeof patch.translationEnabled === 'boolean')) {
      if (typeof patch.hudEnabled === 'boolean') hudEnabled = patch.hudEnabled;
      const configPath = join(stateDir, 'config.json');
      try {
        await withProcessLease(join(stateDir, 'config.json.lock'), async () => {
          let cfg: Record<string, unknown> = { schema: 2 };
          try {
            const parsed = JSON.parse(await readFile(configPath, 'utf8'));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              cfg = parsed as Record<string, unknown>;
            }
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
          }
          if (cfg.schema === undefined || cfg.schema === 2) {
            await atomicJson(configPath, {
              ...cfg,
              ...(typeof patch.hudEnabled === 'boolean' ? { hudEnabled } : {}),
              ...(typeof patch.language === 'string' ? { appLanguage: patch.language } : {}),
              ...(persistTranslationPreference && typeof patch.translationEnabled === 'boolean'
                ? { translationEnabled: patch.translationEnabled }
                : {}),
            });
          }
        }, { timeoutMs: 5000 });
      } catch (err) {
        console.error(`[GravityBox] saveRuntimePreferences(config.json) failed: ${sanitizeError((err as Error)?.message ?? String(err))}`);
      }
    }
    await atomicJson(join(stateDir, 'runtime-preferences.json'), nextPrefs);
  };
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
    selectDictionary:async version=>{const dictionary=await store.selectVersion(version);await applyChain;return dictionary;},
    reloadDictionary: async () => { await store.reload(); await applyChain; if (store.lastError) throw new Error(store.lastError); },
    onStatus,
  });
  controllerHandle = controller;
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
          options?.billingPrices ? { billingPrices: options.billingPrices as Record<string, any> } : undefined
        );
        remoteEnvCoordinator?.recordCommittedReceipts(options?.receipts);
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
        registerObservedModelsFromSource(info.live.quota.models);
        if (!stopping && !fixture) {
          const matchedId = info.live.email ? matchCachedAccountId(info.live.email) : null;
          void usageManager.recordQuotaCycleObservation({
            accountId: matchedId,
            accountEmail: info.live.email ?? null,
            subscriptionTier: info.live.quota.subscription_tier ?? null,
            environmentKind: 'ssh',
            environmentId: info.environmentId,
            quota: info.live.quota,
            nowMs: info.observedAtMs,
            staleAfterSeconds: accountsManager.getConfiguredQuotaStaleSeconds(),
          }).catch(() => {});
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
      if (!stopping) {
        onStatus(controller.snapshot());
      }
    },
    onCommitted: () => {
      remoteEnvCoordinator?.syncRemoteTargetStateAndMaybeTriggerSync();
      if (!stopping) {
        onStatus(controller.snapshot());
      }
    },
  });
  remoteSyncCoordinatorHandle = remoteSyncCoordinator;
  const remoteEnv = new RemoteEnvCoordinator({
    controller,
    accountsManager,
    usageManager,
    environmentRegistry,
    remoteSyncCoordinator,
    isStopping: () => stopping,
    isFixture: () => Boolean(fixture),
    isAutoQuotaRefreshEnabled,
    matchCachedAccountId,
    refreshCachedAccountIds,
    onStatus,
  });
  remoteEnvCoordinator = remoteEnv;
  const tasks = new Tasks(stateDir, () => onStatus(controller.snapshot()));statusTasks=tasks;tasksHandle=tasks; await tasks.start();
  usageManager.setOnPricingUpdated(() => {
    onStatus(controller.snapshot());
    void controller.refreshHudForPricingChange().catch(() => {});
  });
  const cancelRunningDeepScan = () => {
    const deepScan = tasks.list().find(t => t.kind === 'deep-scan' && t.state === 'running');
    if (deepScan) tasks.cancel(deepScan.id);
  };
  const cache = () => {
    if (!store.isLoaded) return;
    const value = store.current;
    cacheChain = cacheChain.catch(() => {}).then(() => atomicJson(join(channelStateDir, 'last-valid-dictionary.json'), value));
    cacheChain.catch(() => {});
  };
  const ensureDictionaryReady = async (): Promise<void> => {
    await ensureDictionaryFeedHydrated();
    const wasLoaded = store.isLoaded;
    const dictionary = await store.ensureLoaded();
    if (!wasLoaded) {
      cache();
      if (store.lastError) controller.dictionaryError(store.lastError);
      else controller.dictionaryError();
      await controller.update(dictionary);
    }
  };
  const applyLocalePreference = async (
    requested: string,
    resolved: ReturnType<typeof resolveLocale>,
    options?: { persistTranslationPreference?: boolean }
  ) => {
    setActiveLocale(resolved);
    usageManager.invalidateCache();
    const nextDictInfo = await resolveDictionaryForLocale(baseDir, resolved);
    const shouldTranslate = !explicitTranslationDisabled && resolved !== 'en' && nextDictInfo.hasTargetDictionary;
    if (shouldTranslate) {
      await ensureDictionaryFeedHydrated();
      await store.setBaseDir(
        nextDictInfo.baseDir,
        nextDictInfo.baseDir === baseDir ? latestRemoteDictEntries : null
      );
      if (!store.isLoaded) {
        await store.ensureLoaded();
        cache();
      }
    } else if (store.isLoaded) {
      await store.setBaseDir(
        nextDictInfo.baseDir,
        nextDictInfo.baseDir === baseDir ? latestRemoteDictEntries : null
      );
    }
    await saveRuntimePreferences({
      language: requested,
      translationEnabled: shouldTranslate,
      ...(options?.persistTranslationPreference ? { persistTranslationPreference: true } : {}),
    });
    if (!shouldTranslate) cancelRunningDeepScan();
    await controller.setLocale(resolved, requested, {
      ...(store.isLoaded && store.current ? { dictionary: store.current } : {}),
      hasTargetDictionary: nextDictInfo.hasTargetDictionary,
      translationEnabled: shouldTranslate,
    });
    return shouldTranslate;
  };
  cache();
  if (store.lastError) controller.dictionaryError(store.lastError);
  store.on('updated', dictionary => { cache(); applyChain = controller.update(dictionary); applyChain.catch(() => controller.dictionaryError(bt('main.dict_partial_update'))); });
  store.on('invalid', message => controller.dictionaryError(String(message)));
  store.on('valid', () => controller.dictionaryError());
  let commandChain = Promise.resolve(); const ipcMetrics = { statusRequests: 0, taskPayloadReplies: 0 };
  const startQuotaRefreshTask = (taskOptions?: { shouldContinue?: () => boolean }) => tasks.begin('quota-refresh', bt('main.task.quota_refresh_title'), async (signal, progress, _commit) => {
    const guard = taskOptions?.shouldContinue;
    if (guard && !guard()) {
      return {
        summary: { message: bt('main.task.quota_refresh_ok', { total: 0, incompletePart: '', stalePart: '' }), updatedCount: 0, failures: [], incomplete: 0, skippedStandby: 0 },
      };
    }
    const remoteProbePromise = controller.getRemoteSessionsSnapshot().some(s => s.state !== 'disconnected')
      ? remoteEnv.buildRemoteSessionsPayload({ force: true, ...(guard ? { shouldContinue: guard } : {}) }).catch(() => [] as Record<string, unknown>[])
      : Promise.resolve([] as Record<string, unknown>[]);
    const localRefreshPromise = (guard && !guard())
      ? Promise.resolve({ accounts: [] as Account[], failures: [] as Array<{ id: string; error: string }>, skippedStandby: 0 })
      : accountsManager.refreshAllQuotas(globalThis.fetch, {
          signal,
          ...(guard ? { shouldContinue: guard } : {}),
          onAccountUpdated: (account, done, total) => {
            if (account?.quota?.models?.length) {
              registerObservedModelsFromSource(account.quota.models);
            }
            progress(done, total);
          },
        });
    const [result] = await Promise.all([
      localRefreshPromise,
      remoteProbePromise,
    ]);
    if (controller.getRemoteSessionsSnapshot().length > 0) {
      onStatus(controller.snapshot());
    }
    const localUpdatedIds = new Set(result.accounts.map(a => a.id));
    const remoteRefreshedIds = new Set<string>();
    for (const s of controller.getRemoteSessionsSnapshot()) {
      if (s.state === 'connected' && s.quota?.models?.length && s.matchedLocalAccountId && !localUpdatedIds.has(s.matchedLocalAccountId)) {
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
    const stalePart = staleAccounts ? bt('main.task.quota_refresh_stale_part', { accounts: staleAccounts, groups: staleGroups }) : '';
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
    return { ok, partial,
      incomplete, updated: updatedCount, failed: result.failures.length, skippedStandby, warnings, staleAccounts, staleGroups,
      remoteRefreshedCount: extraRemoteUpdated,
      message };
  });
  async function recommendationPreview(config: any, cached: boolean) {
    const live = await (cached ? probeLiveCached() : accountsManager.probeLiveLanguageServer()).catch(() => null);
    const detectedEmail = live?.email ?? await accountsManager.detectCurrentAntigravityEmail({ liveEmailHint: null }).catch(() => null);
    const index = await accountsManager.loadIndex();
    const currentId = detectedEmail ? index.accounts.find(a => a.email.toLowerCase() === detectedEmail.toLowerCase())?.id : undefined;
    if (live?.email && !currentId) return null;
    return accountsManager.selectBestAccount(config, { currentId, currentEmail: detectedEmail ?? undefined, currentQuota: live?.quota });
  }
  let shutdownPromise: Promise<void> | null = null;
  const runShutdownCleanup = (options?: { releaseLease?: boolean }) => {
    if (shutdownPromise) return shutdownPromise;
    stopping = true;
    pricingSyncScheduler?.dispose();
    dictionarySyncScheduler?.dispose();
    quotaRefreshScheduler?.dispose();
    remoteEnvCoordinator?.stopPeriodicSync();
    try { serverHandle?.close(); } catch {}
    shutdownPromise = (async () => {
      try {
        defaultReleaseUpdateDownloader.cancelDownload();
        await accountLogin.close().catch(() => {});
        await tasks.stop().catch(() => {});
        try { store.close(); } catch {}
        await controller.stop().catch(() => {});
        await remoteSyncCoordinator.shutdown(2000).catch(() => {});
        await usageManager.shutdown(3000).catch(() => {});
        await closeSqliteReadPool().catch(() => {});
        await liveSnapshotWriteChain.catch(() => {});
        await writeChain.catch(() => {});
        await cacheChain.catch(() => {});
      } finally {
        await cleanupIpc();
        if (options?.releaseLease !== false) {
          await backendLease?.release().catch(() => {});
        }
      }
    })();
    return shutdownPromise;
  };
  const ipcCtx: IpcHandlerContext = {
    stateDir,
    geminiDir,
    homeDir,
    appSupportDir,
    channel,
    target,
    fixture,
    controller,
    accountsManager,
    switchService,
    accountLogin,
    usageManager,
    cacheMaintenance,
    store,
    dictionaryFeed,
    tasks,
    environmentRegistry,
    remoteSyncCoordinator,
    ipcMetrics,
    isStopping: () => stopping,
    getAccountSyncedAt: () => accountSyncedAt,
    setCachedLocalAccountSnapshot: snapshot => { remoteEnv.setCachedLocalAccountSnapshot(snapshot); },
    setCachedLocalUsageSyncedAtSec: sec => { remoteEnv.setCachedLocalUsageSyncedAtSec(sec); },
    getBackendLease: () => backendLease,
    resolveInstalledChannels: () => explicitInstallState ?? detectInstalledChannels(channel),
    probeLiveCached: opts => probeLiveCached(opts),
    hasLocalOAuthClientConfigured: () => hasLocalOAuthClientConfigured(),
    resolveActiveIdentityForIpc: () => resolveActiveIdentityForIpc(),
    isIdentityActiveAccount: (identity, acc) => isIdentityActiveAccount(identity, acc),
    projectAccountForIpcNormalized: (acc, opts) => projectAccountForIpcNormalized(acc, opts),
    toRemoteQuotaCandidates: sessions => toRemoteQuotaCandidates(sessions),
    scheduleExpiredQuotaCorrection: (targetId, quota, nowMs) => quotaRefreshScheduler?.scheduleExpiredQuotaCorrection(targetId, quota, nowMs),
    refreshRemoteSessionsSnapshot: opts => remoteEnv.refreshRemoteSessionsSnapshot(opts),
    buildRemoteSessionsPayload: opts => remoteEnv.buildRemoteSessionsPayload(opts),
    buildUnifiedEnvironmentSnapshot: opts => buildUnifiedEnvironmentSnapshot(opts),
    onStatus: status => onStatus(status),
    syncAutoQuotaRefreshTimers: opts => quotaRefreshScheduler?.syncTimers(opts),
    syncActiveOfficialModelsToUsageManager: () => syncActiveOfficialModelsToUsageManager(),
    syncActiveAccountToUsageManager: forceSync => syncActiveAccountToUsageManager(forceSync),
    syncRemoteTargetStateAndMaybeTriggerSync: () => remoteEnv.syncRemoteTargetStateAndMaybeTriggerSync(),
    runBoundedRemoteSyncForDemand: (maxWaitMs, signal) => remoteEnv.runBoundedRemoteSyncForDemand(maxWaitMs, signal),
    buildPricingCatalogPayload: () => buildPricingCatalogPayload(),
    startQuotaRefreshTask: opts => startQuotaRefreshTask(opts),
    recommendationPreview: (cfg, cached) => recommendationPreview(cfg, cached),
    saveRuntimePreferences: patch => saveRuntimePreferences(patch),
    applyLocalePreference: (requested, resolved, options) => applyLocalePreference(requested, resolved, options),
    ensureDictionaryReady: () => ensureDictionaryReady(),
    ensureDictionaryFeedHydrated: () => ensureDictionaryFeedHydrated(),
    setExplicitTranslationPreference: enabled => { explicitTranslationDisabled = !enabled; },
    cancelRunningDeepScan: () => cancelRunningDeepScan(),
    maybeScheduleAutoPricingSync: (reason, unpricedKeys) => maybeScheduleAutoPricingSync(reason, unpricedKeys),
    maybeScheduleAutoDictionarySync: reason => maybeScheduleAutoDictionarySync(reason),
    awaitWriteAndCacheChains: async () => { await writeChain.catch(() => {}); await cacheChain.catch(() => {}); },
    awaitWriteChain: async () => { await writeChain.catch(() => {}); },
    runShutdownCleanup: opts => runShutdownCleanup(opts),
  };
  const server = createServer(client => {
    const connAbort = new AbortController();
    const abortConnection = () => {
      if (!connAbort.signal.aborted) connAbort.abort();
    };
    // 首行请求接收前采用 10s 短超时；解析出合法指令后再切换至 120s 长操作超时
    client.setTimeout(10_000, () => { abortConnection(); client.destroy(); });
    client.on('close', abortConnection);
    let input = ''; let received = 0; let handled = false; let parsed: any; let idempotencyToken: symbol | undefined;
    const reply = (value: unknown, onFlushed?: () => void) => {
      if (idempotencyToken !== undefined) {
        const token = idempotencyToken;
        idempotencyToken = undefined;
        const key = String(parsed.idempotencyKey);
        if (value && typeof value === 'object' && (value as { ok?: unknown }).ok === false) {
          idempotencyStore.fail(key, value, token);
        } else {
          const allowDiskPersist = typeof parsed?.command === 'string' && PERSISTABLE_IDEMPOTENCY_COMMANDS.has(parsed.command);
          idempotencyStore.complete(key, value, token, { persist: allowDiskPersist });
        }
      }
      if (client.destroyed) {
        onFlushed?.();
        return;
      }
      const withId = (parsed?.id !== undefined && typeof value === 'object' && value !== null)
        ? { id: parsed.id, ...(value as any), ...(parsed.requestId !== undefined ? { requestId: parsed.requestId } : {}) }
        : { ...(value as any), ...(parsed?.requestId !== undefined ? { requestId: parsed.requestId } : {}) };
      client.end(JSON.stringify(withId) + '\n', onFlushed);
    };
    client.on('error', abortConnection);
    const decoder = new StringDecoder('utf8');
    client.on('data', chunk => {
      if (handled) return;
      received += chunk.length;
      if (received > 4_000_000) { handled = true; reply({ ok: false, error: bt('main.request_too_large') }); return; }
      input += decoder.write(chunk);
      if (!input.includes('\n')) return; handled = true;
      client.setTimeout(120_000, () => { abortConnection(); client.destroy(); });
      try { parsed = JSON.parse(input.split('\n')[0]!); } catch { reply({ ok: false, error: bt('main.request_invalid_format') }); return; }
      if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)){reply({ok:false,error:bt('main.request_invalid_format')});return;}
      if (windowsIpcSession && !verifyIpcAuthToken(parsed.authToken, windowsIpcSession.authToken)) {
        reply({ ok: false, error: bt('main.socket_mismatch') });
        return;
      }
      const command = parsed.command;
      if (stopping && command !== 'stop') {
        reply({ ok: false, error: bt('main.assistant_not_running') });
        return;
      }
      if (parsed.idempotencyKey) {
        if(typeof parsed.idempotencyKey!=='string'||parsed.idempotencyKey.length>256){reply({ok:false,error:bt('main.idempotency_invalid')});return;}
        const fingerprint=createHash('sha256').update(JSON.stringify(canonicalPayload(parsed))).digest('hex');
        const reservation=idempotencyStore.reserveWithToken(parsed.idempotencyKey,fingerprint,reply,{ok:false,error:bt('main.request_timeout')});
        if(reservation.state==='waiting')return;
        if(reservation.state!=='owner'){reply({ok:false,error:reservation.state==='conflict'?bt('main.idempotency_conflict'):bt('main.too_many_requests')});return;}
        idempotencyToken=reservation.token;
      }
      if (tryHandleSyncSystemCommand(command, parsed, reply, ipcCtx)) {
        return;
      }
      if (command === 'stop') { tasks.cancel(); }
      else if (['pause', 'restore'].includes(command)) { cancelRunningDeepScan(); }
      // 只读及自管理锁的配额刷新命令直接并发响应，不阻塞在全局写锁 commandChain 队列后
      if (isConcurrentReadCommand(command, parsed)) {
        const readCtx = { ...ipcCtx, signal: connAbort.signal };
        (async () => {
          try {
            const handledRead = await dispatchConcurrentReadCommand(command, parsed, reply, readCtx);
            if (!handledRead) {
              reply({ ok: false, error: bt('main.unknown_command') });
            }
          } catch (error) {
            reply({ ok: false, error: sanitizeErrorMessage(error) });
          } finally {
            if (idempotencyToken !== undefined) {
              reply({ ok: false, error: connAbort.signal.aborted ? 'aborted' : bt('main.request_timeout') });
            }
          }
        })();
        return;
      }
      commandChain = commandChain.catch(() => {}).then(async () => {
        try {
          if (stopping && command !== 'stop') {
            reply({ ok: false, error: bt('main.assistant_not_running') });
            return;
          }
          const outcome = await dispatchSerializedWriteCommand(command, parsed, reply, ipcCtx);
          if (outcome === 'replied') return;
          if (outcome === 'unhandled') throw new Error(bt('main.unknown_command'));
          await writeChain.catch(() => {}); await cacheChain.catch(() => {});
          reply({ ok: true, status: controller.snapshot() });
        } catch (error) {
          reply({ ok: false, error: sanitizeErrorMessage(error) });
        } finally {
          if (idempotencyToken !== undefined) {
            reply({ ok: false, error: connAbort.signal.aborted ? 'aborted' : bt('main.request_timeout') });
          }
        }
      });
    });
  });
  serverHandle = server;
  pricingSyncScheduler = new PricingSyncScheduler({
    usageManager,
    isStopping: () => stopping,
  });
  usageManager.setOnAutoPricingSyncDue(() => maybeScheduleAutoPricingSync('timer'));
  pricingSyncScheduler.start();
  dictionarySyncScheduler = new DictionarySyncScheduler({
    dictionaryFeed,
    isStopping: () => stopping,
    isFixture: () => Boolean(fixture),
    isLocalizationActive: () => {
      const snap = controller.snapshot();
      if (snap.translationEnabled === false) return false;
      if (snap.localizationState === 'native_upstream' || snap.localizationState === 'disabled_by_locale' || snap.localizationState === 'paused') {
        return false;
      }
      return true;
    },
  });
  dictionarySyncScheduler.start();
  quotaRefreshScheduler = new QuotaRefreshScheduler({
    stateDir,
    accountsManager,
    getRemoteSessionsSnapshot: nowMs => controller.getRemoteSessionsSnapshot(nowMs),
    hasRunningTask: () => tasks.list().some(t => t.state === 'running'),
    hasLocalOAuthClientConfigured,
    resolveActiveIdentityForIpc,
    probeOverdueRemoteSessions: (keys, shouldContinue) => remoteEnv.probeOverdueRemoteSessions(keys, shouldContinue),
    startQuotaRefreshTask: opts => startQuotaRefreshTask(opts),
    persistLiveIdeModelsIfPresent,
    isStopping: () => stopping,
    isFixture: () => Boolean(fixture),
  });
  quotaRefreshScheduler.syncTimers({ initialStartup: true });
  quotaRefreshScheduler.startConfigWatch();
  remoteEnv.startPeriodicSync();
  server.maxConnections = 64;
  if (isWindows()) {
    await new Promise<void>((resolveListen, reject) => { server.once('error', reject); server.listen(socketPath, resolveListen); });
  } else {
    const previousUmask = process.umask(0o177);
    try {
      await new Promise<void>((resolveListen, reject) => { server.once('error', reject); server.listen(socketPath, resolveListen); });
    } finally {
      process.umask(previousUmask);
    }
  }
  cleanupIpcHandle = cleanupIpc;
  server.on('error', error => {
    console.error(`[GravityBox] ${sanitizeError(error?.message ?? bt('main.uncaught_exception'))}`);
  });
  if (windowsIpcSession) {
    await writeIpcSession(stateDir, windowsIpcSession);
  } else {
    await finalizeIpcEndpointAfterListen(socketPath);
  }
  const stop = async (code = 0) => {
    if (stopping) {
      await shutdownPromise?.catch(() => {});
      return;
    }
    stopping = true;
    await commandChain.catch(() => {});
    await runShutdownCleanup();
    process.exit(code);
  };
  process.off('SIGTERM', earlySignalExit); process.off('SIGINT', earlySignalExit);
  process.on('SIGTERM', () => void stop()); process.on('SIGINT', () => void stop());
  // A single bad payload must not take the whole localisation helper down; log it and keep serving.
  process.on('uncaughtException', error => { console.error(`[GravityBox] ${sanitizeError(error?.stack ?? error?.message ?? bt('main.uncaught_exception'))}`); if (stopping) { backendLease?.releaseSync(); process.exit(1); } });
  process.on('unhandledRejection', reason => { console.error(`[GravityBox] ${reason instanceof Error ? sanitizeError(reason.message) : bt('main.unhandled_rejection')}`); });
  await Promise.all([
    remoteSyncCoordinator.observationStore.load().catch(() => {}),
    usageManager.getSyncReceipts().then(receipts => {
      remoteEnv.recordCommittedReceipts(Object.values(receipts ?? {}));
    }).catch(() => {}),
    probeLiveCached({ identityOnly: true }).catch(() => null)
      .then(startupLive => accountsManager.listAccounts({ liveEmailHint: startupLive?.email ?? null }))
      .then(listRes => {
      refreshCachedAccountIds(listRes.accounts);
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
    }).catch(() => {}),
  ]);
  onStatus(controller.snapshot());
  void usageManager.getUsageSummary(false).then(summary => {
    if (summary?.available_environments) {
      remoteEnv.setCachedAvailableEnvironments(summary.available_environments);
    }
    if (summary?.generated_at && summary.generated_at > 0) {
      remoteEnv.setCachedLocalUsageSyncedAtSec(summary.generated_at);
    }
    if (!stopping) onStatus(controller.snapshot());
  }).catch(() => {});
  await controller.start();
  void syncActiveAccountToUsageManager(true).catch(() => {});
  } catch (error) {
    stopping = true;
    defaultReleaseUpdateDownloader.cancelDownload();
    pricingSyncScheduler?.dispose();
    dictionarySyncScheduler?.dispose();
    quotaRefreshScheduler?.dispose();
    remoteEnvCoordinator?.stopPeriodicSync();
    try { serverHandle?.close(); } catch {}
    await accountLoginHandle?.close().catch(() => {});
    await tasksHandle?.stop().catch(() => {});
    try { storeHandle?.close(); } catch {}
    await controllerHandle?.stop().catch(() => {});
    await remoteSyncCoordinatorHandle?.shutdown(2000).catch(() => {});
    await usageManagerHandle?.shutdown().catch(() => {});
    await closeSqliteReadPool().catch(() => {});
    await liveSnapshotWriteChain.catch(() => {});
    await writeChain.catch(() => {});
    await cacheChain.catch(() => {});
    if (cleanupIpcHandle) {
      await cleanupIpcHandle().catch(() => {});
    } else if (windowsIpcSession) {
      await cleanupIpcSession(stateDir, process.pid).catch(() => {});
    }
    await backendLease.release().catch(() => {});
    throw error;
  }
}
// 仅作为入口脚本直接运行时启动助手；被测试/工具 import 时只暴露纯函数，避免误启动真实 socket。
// 同路径与 realpath 双判定：经由符号链接路径启动（npm start/打包安装目录）也必须正常运行。
function isDirectEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const modulePath = fileURLToPath(import.meta.url);
  if (pathsEqual(resolve(entry), modulePath)) return true;
  try { return pathsEqual(realpathSync(entry), realpathSync(modulePath)); } catch { return false; }
}
if (process.env.GRAVITYBOX_IMPORT_ONLY !== '1' && isDirectEntry()) {
  run().catch(error => { console.error(`[GravityBox] ${sanitizeError((error as Error)?.message ?? bt('main.startup_failed'))}`); process.exitCode = 1; });
}
