import { applicationChannel, savedApplicationChannel, applicationTarget, detectInstalledChannels, type ApplicationChannel, type ApplicationTarget } from './application-target.js';
import { GoogleAccountLogin } from './account-oauth.js';
import { AccountSwitchService } from './account-switch.js';
import { AccountsManager, accountCredentialReadiness, cleanAndLocalizeRefreshError, computeStandbyRefreshStatus, getGoogleClientId, getGoogleClientSecret, hasExpiredQuotaWindow, type Account, type QuotaData } from './accounts.js';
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
  type EnvironmentRegistryLocalAccountInput,
  type RemoteQuotaCandidate,
} from './ipc-projections.js';
export function isAutoQuotaRefreshMinutes(minutes: number): boolean {
  return [5, 10, 15, 30, 60].includes(minutes);
}
export function isManualOnlyQuotaRefreshConfiguredFor(
  accountsManager: Pick<AccountsManager, 'getConfiguredQuotaRefreshMinutes'>
): boolean {
  return !isAutoQuotaRefreshMinutes(accountsManager.getConfiguredQuotaRefreshMinutes());
}
export { mergeLiveQuotaWithSaved, normalizeSubscriptionTier, projectQuotaContract };
import { CacheMaintenance } from './maintenance.js';
import { mkdir, lstat, chmod, readFile, writeFile } from 'node:fs/promises';
import { realpathSync, readFileSync, watch, type FSWatcher } from 'node:fs';
import { createServer } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DictionaryStore, loadDictionary, dictionaryFromEntries, validateEntries, validateTemplateRules, resolveDictionaryForLocale } from './dictionary.js';
import { DictionaryFeedManager } from './dictionary-feed.js';
import { bt, setActiveLocale, resolveInitialRuntimeLanguage, resolveLocale } from './i18n.js';
import { Controller, type AssistantStatus, type RemoteSessionState } from './controller.js';
import {
  RemoteUsageSyncCoordinator,
  buildRemoteEnvironmentId,
  type RemoteGenerationEvent,
  type RemoteUsageSyncReceipt,
} from './remote-usage-sync.js';
import { cleanHostLabel } from './ssh-context.js';
import type { LedgerEvent } from './usage-ledger.js';
import type { AvailableEnvironmentUsageOption, EnvironmentLifecycleState, KnownEnvironmentContext, SyncReceipt } from './usage-types.js';
import { atomicJson, readOptionalJson, sanitizeError } from './files.js';
import { discover } from './discovery.js';
import { Tasks } from './tasks.js';
import { acquireProcessLease, type ProcessLease } from './process-lock.js';
import { createHash } from 'node:crypto';
import { IdempotencyStore, canonicalPayload } from './ipc-idempotency.js';
export { canonicalPayload } from './ipc-idempotency.js';
import { loadProxyConfigFromStateDir } from './proxy.js';
import { cliOption, sanitizeErrorMessage, formatResetTime } from './ipc/utils.js';
import {
  GITHUB_LATEST_RELEASE_URL,
  GITHUB_RELEASES_PAGE_URL,
  checkLatestGitHubRelease,
  type ReleaseUpdateCheckResult,
} from './release-update-checker.js';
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
  sendIpcRequestToEndpoint,
  request,
  resolveUnsavedLiveSubscriptionTier,
  refreshStandbyAccountViaRemoteSsh,
  buildDashboardAggregate,
  detectActivePbConversationWrite,
};
export type { ReleaseUpdateCheckResult, DashboardAggregateDeps, DashboardAggregate };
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
  const option = (name: string, fallback?: string) => cliOption(args, name, fallback);
  const command = option('--command');
  if (command) { console.log(JSON.stringify(await request(command))); return; }
  if (args.includes('--heal')) throw new Error(bt('main.heal_unsupported'));
  const stateDir = resolve(option('--state-dir', defaultGravityBoxStateDir())!);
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
  let configuredAppLanguage: unknown;
  let configuredAutoPricingSync: unknown;
  let configuredAutoDictionarySync: unknown;
  try {
    const parsedCfg = JSON.parse(readFileSync(join(stateDir, 'config.json'), 'utf8'));
    configuredChannel = parsedCfg.applicationChannel;
    configuredHudEnabled = parsedCfg.hudEnabled;
    configuredAppLanguage = parsedCfg.appLanguage;
    configuredAutoPricingSync = parsedCfg.autoPricingSyncEnabled;
    configuredAutoDictionarySync = parsedCfg.autoDictionarySyncEnabled;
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
  const initialInstallInfo = detectInstalledChannels(requestedChannel);
  let channel: ApplicationChannel = (explicitChannelArg || explicitAppArg || explicitProfileArg)
    ? requestedChannel
    : initialInstallInfo.effectiveChannel;
  let selectedTarget = applicationTarget(channel);
  let appPath = explicitAppArg ?? selectedTarget.appPath;
  let profile = explicitProfileArg ?? selectedTarget.profile;
  let target: ApplicationTarget = applicationTarget(channel, undefined, { appPath, profile });
  let channelStateDir = stateDir;
  if (args.includes('--diagnose')) {
    const endpoint = await discover(appPath, profile);
    console.log(JSON.stringify(endpoint ? { found: true, pid: endpoint.pid, appVersion: endpoint.appVersion, legacyPatch: endpoint.legacyPatch, loopback: true } : { found: false })); return;
  }
  const geminiDir = option('--gemini-dir', process.env.GRAVITYBOX_GEMINI_DIR || process.env.GEMINI_DIR || join(homedir(), '.gemini'))!;
  const cacheMaintenance = new CacheMaintenance(profile, isWindows() ? undefined : join(homedir(), '.Trash'), undefined, { stateDir: channelStateDir, geminiDir, appPath });
  const accountsManager = new AccountsManager(stateDir, { target });
  const liveIdeModelsPath = join(stateDir, 'live-ide-models.json');
  let liveSnapshotWriteChain = Promise.resolve();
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
  const accountLogin = new GoogleAccountLogin((token, signal) => accountsManager.addAccountFromOAuth(token, signal));
  const homeDir = option('--home-dir', process.env.GRAVITYBOX_HOME_DIR || homedir())!;
  const appSupportDir = option('--app-support-dir', process.env.GRAVITYBOX_APP_SUPPORT_DIR || defaultAppSupportDir())!;
  const switchService = new AccountSwitchService(accountsManager, { stateDir, profile, channel, homeDir, geminiDir });
  const usageManager = new UsageStatsManager({ stateDir, geminiDir });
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

  let lastAutoSyncUnpricedSignature = '';
  let maybeScheduleAutoPricingSync: (reason: 'startup' | 'timer' | 'unpriced' | 'enabled' | 'proxy_updated', unpricedKeys?: string[]) => void = () => {};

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
  const idempotencyStore = new IdempotencyStore();
  let backendLease: ProcessLease | undefined;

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
  backendLease = await acquireProcessLease(join(stateDir, 'backend.lock'), 0);
  const earlySignalExit = () => { backendLease?.releaseSync(); process.exit(0); };
  process.once('exit', () => backendLease?.releaseSync());
  process.once('SIGTERM', earlySignalExit);
  process.once('SIGINT', earlySignalExit);
  let stopping = false;
  let storeHandle: DictionaryStore | undefined;
  let controllerHandle: Controller | undefined;
  let tasksHandle: Tasks | undefined;
  let serverHandle: ReturnType<typeof createServer> | undefined;
  let cleanupIpcHandle: (() => Promise<void>) | undefined;
  let startupPricingSyncTimer: ReturnType<typeof setTimeout> | undefined;
  let periodicPricingSyncTimer: ReturnType<typeof setInterval> | undefined;
  let startupDictionarySyncTimer: ReturnType<typeof setTimeout> | undefined;
  let periodicDictionarySyncTimer: ReturnType<typeof setInterval> | undefined;
  let startupQuotaRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  let periodicQuotaRefreshTimer: ReturnType<typeof setInterval> | undefined;
  let configFileWatcher: FSWatcher | undefined;
  let periodicRemoteSyncTimer: ReturnType<typeof setInterval> | undefined;
  try {
  // Preserve the original config once before migrating the retired channel.
  if (configuredChannel === 'insiders') {
    const configPath = join(stateDir, 'config.json');
    const original = await readFile(configPath, 'utf8');
    const document = JSON.parse(original);
    if (document.applicationChannel === 'insiders') {
      await writeFile(join(stateDir, 'config-before-stable-only.json'), original, { mode: 0o600, flag: 'wx' })
        .catch(error => { if (error.code !== 'EEXIST') throw error; });
      await atomicJson(configPath, { ...document, applicationChannel: 'stable' });
    }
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
  const store = new DictionaryStore(initialDictInfo.baseDir, userDir);
  storeHandle = store;
  let applyChain = Promise.resolve();
  let writeChain = Promise.resolve();
  let cacheChain = Promise.resolve();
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
  const hydratedRemoteDict = await dictionaryFeed.hydrateOnStartup(
    typeof configuredAutoDictionarySync === 'boolean' ? configuredAutoDictionarySync : false
  );
  latestRemoteDictEntries = hydratedRemoteDict.entries;
  if (hydratedRemoteDict.entries && initialDictInfo.baseDir === baseDir) {
    store.setInitialRemoteLayer(hydratedRemoteDict.entries);
  }
  let fallback;
  try {
    const cachedRaw = JSON.parse(await readFile(join(channelStateDir, 'last-valid-dictionary.json'), 'utf8'));
    fallback = dictionaryFromEntries(
      validateEntries(cachedRaw.entries),
      cachedRaw.templateRules ? validateTemplateRules(cachedRaw.templateRules) : undefined
    );
  }
  catch { fallback = await loadDictionary(initialDictInfo.baseDir); }
  await store.start(fallback);
  let statusTasks:Tasks|undefined;
  let syncRemoteTargetStateAndMaybeTriggerSync: () => void = () => {};
  const environmentRegistry = new EnvironmentRegistry();
  let cachedLocalAccountSnapshot: EnvironmentRegistryLocalAccountInput | null = null;
  let cachedAvailableEnvironments: AvailableEnvironmentUsageOption[] = [];
  let cachedLocalUsageSyncedAtSec: number | null = null;
  let buildUnifiedEnvironmentSnapshot: (options?: {
    availableEnvironments?: AvailableEnvironmentUsageOption[];
    nowMs?: number;
    remoteSessionsOverride?: RemoteSessionState[];
  }) => ReturnType<EnvironmentRegistry['buildSnapshot']> = () => ({
    environments: [],
    environmentsRevision: 0,
    remoteSyncRevision: 0,
    focusedEnvironmentId: 'local',
    remoteSessions: [],
  });
  let pendingStatus: any, writingStatus=false, lastStatusKey="", lastStatusWrite=0;
  const onStatus = (status: AssistantStatus) => {
    syncRemoteTargetStateAndMaybeTriggerSync();
    const envSnapshot = buildUnifiedEnvironmentSnapshot();
    const installState = detectInstalledChannels(channel);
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
  let autoQuotaRefreshEpoch = 0;
  const expiredWindowRefreshAt = new Map<string, number>();
  function scheduleExpiredQuotaCorrection(targetId: string | null, quota: QuotaData | null | undefined, nowMs: number = Date.now()): void {
    if (stopping || fixture || !isAutoQuotaRefreshEnabled()) return;
    if (!hasExpiredQuotaWindow(quota, nowMs)) return;
    const key = targetId || '__live_unsaved__';
    const lastAttempt = expiredWindowRefreshAt.get(key) ?? 0;
    if (nowMs - lastAttempt < 60_000) return;
    expiredWindowRefreshAt.set(key, nowMs);
    const scheduledEpoch = autoQuotaRefreshEpoch;
    const shouldContinue = () => !stopping && isAutoQuotaRefreshEnabled() && autoQuotaRefreshEpoch === scheduledEpoch;
    if (targetId) {
      void accountsManager.refreshQuota(targetId, globalThis.fetch, { shouldContinue }).catch(() => {});
    } else {
      void accountsManager.probeLiveLanguageServer(globalThis.fetch, { forceRefresh: true })
        .then(res => {
          if (!shouldContinue()) return;
          return persistLiveIdeModelsIfPresent(res);
        })
        .catch(() => {});
    }
  }
  const shortcutEnabled = !!fixture;
  let initiallyPaused = initialLang.resolvedLocale === 'en' || !initialDictInfo.hasTargetDictionary;
  let hudEnabled = typeof configuredHudEnabled === 'boolean' ? configuredHudEnabled : true;
  if (runtimePrefs && typeof configuredHudEnabled !== 'boolean' && typeof runtimePrefs.hudEnabled === 'boolean') {
    hudEnabled = runtimePrefs.hudEnabled;
  }
  const saveRuntimePreferences = async (patch: { language?: string; translationEnabled?: boolean; hudEnabled?: boolean }) => {
    const currentPrefs = (await readOptionalJson<Record<string, unknown>>(join(stateDir, 'runtime-preferences.json'), 'runtime-preferences.json')) ?? {};
    const nextPrefs = { ...currentPrefs, translationEnabled: controller.snapshot().translationEnabled !== false, hudEnabled, ...patch };
    if (typeof patch.hudEnabled === 'boolean' || typeof patch.language === 'string') {
      if (typeof patch.hudEnabled === 'boolean') hudEnabled = patch.hudEnabled;
      const configPath = join(stateDir, 'config.json');
      try {
        const cfg = JSON.parse(await readFile(configPath, 'utf8'));
        if (cfg && typeof cfg === 'object' && !Array.isArray(cfg) && (cfg.schema === undefined || cfg.schema === 2)) {
          await atomicJson(configPath, {
            ...cfg,
            ...(typeof patch.hudEnabled === 'boolean' ? { hudEnabled } : {}),
            ...(typeof patch.language === 'string' ? { appLanguage: patch.language } : {}),
          });
        }
      } catch {}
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
  let lastConnectedRemoteEnvs = new Map<string, { hostLabel: string; state: string; email: string }>();
  const lastRemoteHeartbeatAtMs = new Map<string, number>();
  const remoteLastSyncedAtSec = new Map<string, number>();
  const remoteSyncCoordinator = new RemoteUsageSyncCoordinator({
    stateDir,
    getTargets: () => controller.getConnectedRemoteRpcTargets(),
    ledger: {
      receipts: () => usageManager.getSyncReceipts(),
      save: async (
        events: RemoteGenerationEvent[],
        options?: { billingPrices?: Record<string, unknown>; receipts?: RemoteUsageSyncReceipt[] }
      ) => {
        const res = await usageManager.ingestRemoteUsageBatch(
          events as LedgerEvent[],
          (options?.receipts ?? []) as SyncReceipt[],
          options?.billingPrices ? { billingPrices: options.billingPrices as Record<string, any> } : undefined
        );
        if (options?.receipts) {
          for (const rec of options.receipts) {
            if (rec?.environment_id && rec.committed_at > 0) {
              const prev = remoteLastSyncedAtSec.get(rec.environment_id) ?? 0;
              if (rec.committed_at > prev) remoteLastSyncedAtSec.set(rec.environment_id, rec.committed_at);
            }
          }
        }
        return res;
      },
    },
    resolveMatchedLocalAccountId: matchCachedAccountId,
    getBillingPrices: () => usageManager.getBillingPricingTable(),
    // 远端配额刷新统一交由首次探测、按配置周期的 maybeScheduleAutoQuotaRefresh 及手动刷新负责，
    // 避免每 45 秒一次的用量同步身份复核绕过刷新周期或在「仅手动」模式下后台拉取配额。
    includeQuotaInIdentityProbe: false,
    onIdentityObserved: info => {
      if (info.quotaIncluded !== false && info.live.quota?.models?.length) {
        registerObservedModelsFromSource(info.live.quota.models);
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
      syncRemoteTargetStateAndMaybeTriggerSync();
      if (!stopping) {
        onStatus(controller.snapshot());
      }
    },
    onCommitted: () => {
      syncRemoteTargetStateAndMaybeTriggerSync();
      if (!stopping) {
        onStatus(controller.snapshot());
      }
    },
  });
  const toRemoteQuotaCandidates = (sessions: RemoteSessionState[]): RemoteQuotaCandidate[] =>
    sessions.map(s => {
      const host = cleanHostLabel(s.hostLabel) || s.hostLabel || 'ssh-host';
      const envId = s.environmentId || buildRemoteEnvironmentId(host);
      const lifecycleState: EnvironmentLifecycleState =
        s.state === 'disconnected'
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
      };
    });
  buildUnifiedEnvironmentSnapshot = (options) => {
    const nowMs = options?.nowMs ?? Date.now();
    const sessions = options?.remoteSessionsOverride ?? controller.getRemoteSessionsSnapshot(nowMs);
    const windowCounts = controller.getEnvironmentWindowCounts();
    const availEnvs = options?.availableEnvironments ?? cachedAvailableEnvironments;
    if (options?.availableEnvironments) {
      cachedAvailableEnvironments = options.availableEnvironments;
    }
    const histMap = new Map<string, { environmentId: string; hostLabel?: string; lastSyncedAtSec?: number | null }>();
    for (const envOpt of availEnvs) {
      if (envOpt?.kind !== 'ssh' || !envOpt.id || envOpt.id === 'local') continue;
      if (envOpt.last_synced_at && envOpt.last_synced_at > 0) {
        const prev = remoteLastSyncedAtSec.get(envOpt.id) ?? 0;
        if (envOpt.last_synced_at > prev) remoteLastSyncedAtSec.set(envOpt.id, envOpt.last_synced_at);
      }
      histMap.set(envOpt.id, {
        environmentId: envOpt.id,
        hostLabel: envOpt.host_label || envOpt.label || envOpt.id,
        lastSyncedAtSec: envOpt.last_synced_at ?? remoteLastSyncedAtSec.get(envOpt.id) ?? null,
      });
    }
    for (const obsEnv of remoteSyncCoordinator.observationStore.listEnvironments()) {
      if (!obsEnv.environmentId || obsEnv.environmentId === 'local') continue;
      if (obsEnv.lastSyncedAt && obsEnv.lastSyncedAt > 0) {
        const prev = remoteLastSyncedAtSec.get(obsEnv.environmentId) ?? 0;
        if (obsEnv.lastSyncedAt > prev) remoteLastSyncedAtSec.set(obsEnv.environmentId, obsEnv.lastSyncedAt);
      }
      if (!histMap.has(obsEnv.environmentId)) {
        histMap.set(obsEnv.environmentId, {
          environmentId: obsEnv.environmentId,
          hostLabel: obsEnv.hostLabel,
          lastSyncedAtSec: obsEnv.lastSyncedAt ?? remoteLastSyncedAtSec.get(obsEnv.environmentId) ?? null,
        });
      }
    }
    for (const [envId, syncedSec] of remoteLastSyncedAtSec.entries()) {
      if (envId === 'local' || histMap.has(envId)) continue;
      histMap.set(envId, {
        environmentId: envId,
        hostLabel: envId,
        lastSyncedAtSec: syncedSec,
      });
    }

    const localSnapshot: EnvironmentRegistryLocalAccountInput | null = cachedLocalAccountSnapshot
      ? {
          ...cachedLocalAccountSnapshot,
          ...(cachedLocalUsageSyncedAtSec ? { lastSyncedAtSec: cachedLocalUsageSyncedAtSec } : {}),
        }
      : (cachedLocalUsageSyncedAtSec ? { lastSyncedAtSec: cachedLocalUsageSyncedAtSec } : null);

    return environmentRegistry.buildSnapshot({
      nowMs,
      localWindowCount: controller.getLocalWindowsCount(),
      localFocusedAt: controller.getLocalFocusedAt(),
      focusedEnvironmentId: controller.getFocusedEnvironmentId(),
      localAccount: localSnapshot,
      remoteSessions: sessions,
      windowCountsByEnvId: windowCounts,
      historicalEnvironments: [...histMap.values()],
      receiptSyncTimes: remoteLastSyncedAtSec,
      remoteSyncRevision: usageManager.getRemoteSyncRevision(),
      staleAfterSeconds: accountsManager.getConfiguredQuotaStaleSeconds(),
      matchAccountId: matchCachedAccountId,
      getQuotaOverview: (quota, tsMs) => accountsManager.getAccountQuotaOverview({ quota }, { nowMs: tsMs }),
      formatResetTime,
      resolveUnsavedTier: (live, overview) => resolveUnsavedLiveSubscriptionTier(live, overview),
    });
  };
  syncRemoteTargetStateAndMaybeTriggerSync = () => {
    if (stopping) return;
    const targets = controller.getConnectedRemoteRpcTargets();
    const sessions = controller.getRemoteSessionsSnapshot();
    const windowCounts = controller.getEnvironmentWindowCounts();
    const envMap = new Map<string, KnownEnvironmentContext>();
    const currentConnected = new Map<string, { hostLabel: string; state: string; email: string }>();
    let shouldTriggerSync = false;

    for (const t of targets) {
      const lastSynced = remoteLastSyncedAtSec.get(t.environmentId);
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
        const prev = lastConnectedRemoteEnvs.get(t.environmentId);
        const nowMs = Date.now();
        const heartbeatDue = nowMs - (lastRemoteHeartbeatAtMs.get(t.environmentId) ?? 0) >= 30_000;
        if (!prev || prev.state !== t.state || prev.email !== t.email) {
          shouldTriggerSync = true;
        }
        if (t.email && (!prev || prev.state !== t.state || prev.email !== t.email || heartbeatDue)) {
          lastRemoteHeartbeatAtMs.set(t.environmentId, nowMs);
          remoteSyncCoordinator.recordObservation({
            hostLabel: t.hostLabel,
            environmentId: t.environmentId,
            email: t.email,
            matchedLocalAccountId: t.matchedLocalAccountId ?? cachedAccountIdsByEmail.get(t.email.toLowerCase()) ?? null,
            accountType: t.accountType,
          });
        }
      }
    }

    for (const s of sessions) {
      const envId = s.environmentId || buildRemoteEnvironmentId(s.hostLabel);
      if (envMap.has(envId)) continue;
      const lastSynced = remoteLastSyncedAtSec.get(envId);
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

    for (const prevEnvId of lastConnectedRemoteEnvs.keys()) {
      if (!currentConnected.has(prevEnvId)) {
        lastRemoteHeartbeatAtMs.delete(prevEnvId);
        remoteSyncCoordinator.markEnvironmentDisconnected(prevEnvId);
      }
    }
    lastConnectedRemoteEnvs = currentConnected;
    usageManager.setOnlineRemoteEnvironments([...envMap.values()]);

    if (shouldTriggerSync && !fixture) {
      remoteSyncCoordinator.triggerSync();
    }
  };
  const runBoundedRemoteSyncForDemand = async (maxWaitMs = 6_000): Promise<void> => {
    syncRemoteTargetStateAndMaybeTriggerSync();
    if (stopping || fixture) return;
    if (controller.getConnectedRemoteRpcTargets().length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const syncAc = new AbortController();
    try {
      await Promise.race([
        remoteSyncCoordinator.syncNow({ force: true, signal: syncAc.signal }).catch(() => {}),
        new Promise<void>(resolve => {
          timer = setTimeout(() => {
            syncAc.abort();
            resolve();
          }, maxWaitMs);
          timer.unref();
        }),
      ]);
    } catch {
      // 远端同步超时或失败绝不阻塞本机用量查询返回
    } finally {
      if (timer) clearTimeout(timer);
      syncRemoteTargetStateAndMaybeTriggerSync();
    }
  };
  async function refreshRemoteSessionsSnapshot(options?: {
    force?: boolean;
    remoteKey?: string;
    environmentId?: string;
    nonBlocking?: boolean;
    nowMs?: number;
    shouldContinue?: () => boolean;
  }): Promise<RemoteSessionState[]> {
    const isExplicitManualForce = options?.force === true && !options?.shouldContinue;
    const isAllowedToProbeQuota = () => {
      if (stopping) return false;
      if (options?.shouldContinue && !options.shouldContinue()) return false;
      if (!isExplicitManualForce && !isAutoQuotaRefreshEnabled()) return false;
      return true;
    };
    const index = await accountsManager.loadIndex().catch(() => null);
    if (index?.accounts) {
      refreshCachedAccountIds(index.accounts);
    }
    const matchAccountId = (email: string): string | null => {
      if (!index || !email) return null;
      const targetEmail = email.toLowerCase();
      const found = index.accounts.find(a => a.email.toLowerCase() === targetEmail);
      return found?.id ?? null;
    };
    const getQuotaOverview = (quota: QuotaData, nowMs: number) =>
      accountsManager.getAccountQuotaOverview({ quota }, { nowMs });

    const nowMs = options?.nowMs ?? Date.now();
    if (options?.shouldContinue && !options.shouldContinue()) {
      return controller.getRemoteSessionsSnapshot(nowMs);
    }
    const resolveSshAutoRefreshIntervalMs = (): number => {
      const minutes = accountsManager.getConfiguredQuotaRefreshMinutes();
      if (!isAutoQuotaRefreshMinutes(minutes)) return 0;
      const cooldownMs = minutes * 60_000;
      const staleMs = accountsManager.getConfiguredQuotaStaleSeconds() * 1000;
      return Math.max(30_000, Math.min(cooldownMs, staleMs));
    };
    const autoRefreshEnabled = isAutoQuotaRefreshEnabled();
    const sshAutoRefreshIntervalMs = autoRefreshEnabled ? resolveSshAutoRefreshIntervalMs() : 0;
    const includeQuota = options?.force === true ? isAllowedToProbeQuota() : autoRefreshEnabled;
    const quotaGuard = includeQuota && !isExplicitManualForce ? isAllowedToProbeQuota : options?.shouldContinue;
    let sessions: RemoteSessionState[];
    if (options?.nonBlocking) {
      sessions = controller.getRemoteSessionsSnapshot(nowMs);
      const needsBgProbe = sessions.some(
        s => s.state === 'connected' && (autoRefreshEnabled
          ? (!s.observedAt || nowMs - s.observedAt >= sshAutoRefreshIntervalMs)
          : !s.observedAt && !s.initialProbeAttempted)
      );
      if (needsBgProbe) {
        void controller.probeRemoteSessions({
          onlyUnobserved: !autoRefreshEnabled,
          includeQuota: autoRefreshEnabled,
          ...(autoRefreshEnabled ? { cacheTtlMs: sshAutoRefreshIntervalMs } : {}),
          matchAccountId,
          getQuotaOverview,
          ...(quotaGuard ? { shouldContinue: quotaGuard } : {}),
        }).then(probed => {
          if (!autoRefreshEnabled || (quotaGuard && !quotaGuard())) return;
          for (const s of probed) {
            if (s.state === 'connected' && s.quota?.models?.length && s.matchedLocalAccountId) {
              void accountsManager.syncRemoteObservedQuota(s.matchedLocalAccountId, s.quota, s.tier).catch(() => null);
            }
          }
        }).catch(() => {});
      }
    } else {
      if (options?.force === true && !isAllowedToProbeQuota()) {
        return controller.getRemoteSessionsSnapshot(nowMs);
      }
      sessions = await controller.probeRemoteSessions({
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
        for (const s of sessions) {
          if (s.state === 'connected' && s.quota?.models?.length && s.matchedLocalAccountId) {
            await accountsManager.syncRemoteObservedQuota(s.matchedLocalAccountId, s.quota, s.tier).catch(() => null);
          }
        }
      }
    }
    syncRemoteTargetStateAndMaybeTriggerSync();
    for (const s of sessions) {
      if (s.quota?.models?.length) {
        registerObservedModelsFromSource(s.quota.models);
      }
    }
    return sessions;
  }
  async function buildRemoteSessionsPayload(options?: {
    force?: boolean;
    remoteKey?: string;
    environmentId?: string;
    nonBlocking?: boolean;
    shouldContinue?: () => boolean;
  }): Promise<Record<string, unknown>[]> {
    const nowMs = Date.now();
    const sessions = await refreshRemoteSessionsSnapshot({ ...options, nowMs });
    return buildUnifiedEnvironmentSnapshot({ nowMs, remoteSessionsOverride: sessions }).remoteSessions;
  }
  const tasks = new Tasks(stateDir, () => onStatus(controller.snapshot()));statusTasks=tasks;tasksHandle=tasks; await tasks.start();
  usageManager.setOnPricingUpdated(() => {
    onStatus(controller.snapshot());
    void controller.refreshHudForPricingChange().catch(() => {});
  });
  const cancelRunningDeepScan = () => {
    const deepScan = tasks.list().find(t => t.kind === 'deep-scan' && t.state === 'running');
    if (deepScan) tasks.cancel(deepScan.id);
  };
  const applyLocalePreference = async (requested: string, resolved: ReturnType<typeof resolveLocale>) => {
    setActiveLocale(resolved);
    usageManager.invalidateCache();
    const nextDictInfo = await resolveDictionaryForLocale(baseDir, resolved);
    await store.setBaseDir(
      nextDictInfo.baseDir,
      nextDictInfo.baseDir === baseDir ? latestRemoteDictEntries : null
    );
    const shouldTranslate = resolved !== 'en' && nextDictInfo.hasTargetDictionary;
    await saveRuntimePreferences({ language: requested, translationEnabled: shouldTranslate });
    if (!shouldTranslate) cancelRunningDeepScan();
    await controller.setLocale(resolved, requested, {
      dictionary: store.current,
      hasTargetDictionary: nextDictInfo.hasTargetDictionary,
    });
    return shouldTranslate;
  };
  const cache = () => { const value = store.current; cacheChain = cacheChain.catch(() => {}).then(() => atomicJson(join(channelStateDir, 'last-valid-dictionary.json'), value)); cacheChain.catch(() => {}); };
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
      ? buildRemoteSessionsPayload({ force: true, ...(guard ? { shouldContinue: guard } : {}) }).catch(() => [] as Record<string, unknown>[])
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
    if (startupPricingSyncTimer) clearTimeout(startupPricingSyncTimer);
    if (periodicPricingSyncTimer) clearInterval(periodicPricingSyncTimer);
    if (startupDictionarySyncTimer) clearTimeout(startupDictionarySyncTimer);
    if (periodicDictionarySyncTimer) clearInterval(periodicDictionarySyncTimer);
    if (startupQuotaRefreshTimer) { clearTimeout(startupQuotaRefreshTimer); startupQuotaRefreshTimer = undefined; }
    if (periodicQuotaRefreshTimer) { clearInterval(periodicQuotaRefreshTimer); periodicQuotaRefreshTimer = undefined; }
    if (configFileWatcher) { try { configFileWatcher.close(); } catch {} configFileWatcher = undefined; }
    if (periodicRemoteSyncTimer) clearInterval(periodicRemoteSyncTimer);
    try { serverHandle?.close(); } catch {}
    shutdownPromise = (async () => {
      try {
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
    setCachedLocalAccountSnapshot: snapshot => { cachedLocalAccountSnapshot = snapshot; },
    setCachedLocalUsageSyncedAtSec: sec => { cachedLocalUsageSyncedAtSec = sec; },
    getBackendLease: () => backendLease,
    probeLiveCached: opts => probeLiveCached(opts),
    hasLocalOAuthClientConfigured: () => hasLocalOAuthClientConfigured(),
    resolveActiveIdentityForIpc: () => resolveActiveIdentityForIpc(),
    isIdentityActiveAccount: (identity, acc) => isIdentityActiveAccount(identity, acc),
    projectAccountForIpcNormalized: (acc, opts) => projectAccountForIpcNormalized(acc, opts),
    toRemoteQuotaCandidates: sessions => toRemoteQuotaCandidates(sessions),
    scheduleExpiredQuotaCorrection: (targetId, quota, nowMs) => scheduleExpiredQuotaCorrection(targetId, quota, nowMs),
    refreshRemoteSessionsSnapshot: opts => refreshRemoteSessionsSnapshot(opts),
    buildRemoteSessionsPayload: opts => buildRemoteSessionsPayload(opts),
    buildUnifiedEnvironmentSnapshot: opts => buildUnifiedEnvironmentSnapshot(opts),
    onStatus: status => onStatus(status),
    syncAutoQuotaRefreshTimers: opts => syncAutoQuotaRefreshTimers(opts),
    syncActiveOfficialModelsToUsageManager: () => syncActiveOfficialModelsToUsageManager(),
    syncActiveAccountToUsageManager: forceSync => syncActiveAccountToUsageManager(forceSync),
    syncRemoteTargetStateAndMaybeTriggerSync: () => syncRemoteTargetStateAndMaybeTriggerSync(),
    runBoundedRemoteSyncForDemand: maxWaitMs => runBoundedRemoteSyncForDemand(maxWaitMs),
    buildPricingCatalogPayload: () => buildPricingCatalogPayload(),
    startQuotaRefreshTask: opts => startQuotaRefreshTask(opts),
    recommendationPreview: (cfg, cached) => recommendationPreview(cfg, cached),
    saveRuntimePreferences: patch => saveRuntimePreferences(patch),
    applyLocalePreference: (requested, resolved) => applyLocalePreference(requested, resolved),
    cancelRunningDeepScan: () => cancelRunningDeepScan(),
    maybeScheduleAutoPricingSync: (reason, unpricedKeys) => maybeScheduleAutoPricingSync(reason, unpricedKeys),
    maybeScheduleAutoDictionarySync: reason => maybeScheduleAutoDictionarySync(reason),
    awaitWriteAndCacheChains: async () => { await writeChain.catch(() => {}); await cacheChain.catch(() => {}); },
    awaitWriteChain: async () => { await writeChain.catch(() => {}); },
    runShutdownCleanup: opts => runShutdownCleanup(opts),
  };
  const server = createServer(client => {
    // 首行请求接收前采用 10s 短超时；解析出合法指令后再切换至 120s 长操作超时
    client.setTimeout(10_000, () => client.destroy());
    let input = ''; let received = 0; let handled = false; let parsed: any; let idempotencyToken: symbol | undefined;
    const reply = (value: unknown, onFlushed?: () => void) => {
      if (idempotencyToken !== undefined) {
        const token = idempotencyToken;
        idempotencyToken = undefined;
        const key = String(parsed.idempotencyKey);
        if (value && typeof value === 'object' && (value as { ok?: unknown }).ok === false) {
          idempotencyStore.fail(key, value, token);
        } else {
          idempotencyStore.complete(key, value, token);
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
    client.on('error', () => {});
    const decoder = new StringDecoder('utf8');
    client.on('data', chunk => {
      if (handled) return;
      received += chunk.length;
      if (received > 4_000_000) { handled = true; reply({ ok: false, error: bt('main.request_too_large') }); return; }
      input += decoder.write(chunk);
      if (!input.includes('\n')) return; handled = true;
      client.setTimeout(120_000, () => client.destroy());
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
        (async () => {
          await dispatchConcurrentReadCommand(command, parsed, reply, ipcCtx);
        })().catch(error => reply({ ok: false, error: sanitizeErrorMessage(error) }));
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
        } catch (error) { reply({ ok: false, error: sanitizeErrorMessage(error) }); }
      });
    });
  });
  serverHandle = server;
  let autoPricingSyncInFlight: Promise<void> | null = null;
  maybeScheduleAutoPricingSync = (reason, unpricedKeys) => {
    if (stopping || !usageManager.isAutoRemotePricingSyncEnabled()) return;
    if (process.env.GRAVITYBOX_DISABLE_AUTO_PRICING_NETWORK === '1') return;
    if (autoPricingSyncInFlight) return;
    autoPricingSyncInFlight = (async () => {
      try {
        let forceForNewUnpriced = false;
        if (reason === 'unpriced' && Array.isArray(unpricedKeys) && unpricedKeys.length > 0) {
          const sig = [...new Set(unpricedKeys)].sort().join(',');
          const elapsedSinceCheck = Date.now() - usageManager.getLastPricingCheckAt();
          if (sig !== lastAutoSyncUnpricedSignature && elapsedSinceCheck >= 300_000) {
            lastAutoSyncUnpricedSignature = sig;
            forceForNewUnpriced = true;
          }
        }
        if (!forceForNewUnpriced && !(await usageManager.isAutoPricingSyncDue())) {
          return;
        }
        await usageManager.syncRemotePricing(undefined, forceForNewUnpriced);
      } catch {}
    })().finally(() => {
      autoPricingSyncInFlight = null;
    });
  };
  startupPricingSyncTimer = setTimeout(() => maybeScheduleAutoPricingSync('startup'), 3_000);
  startupPricingSyncTimer.unref();
  periodicPricingSyncTimer = setInterval(() => maybeScheduleAutoPricingSync('timer'), 3_600_000);
  periodicPricingSyncTimer.unref();
  let autoDictionarySyncInFlight: Promise<void> | null = null;
  let maybeScheduleAutoDictionarySync: (reason: 'startup' | 'timer' | 'enabled' | 'proxy_updated') => void = () => {};
  maybeScheduleAutoDictionarySync = () => {
    if (stopping || fixture || !dictionaryFeed.isAutoSyncEnabled()) return;
    if (process.env.GRAVITYBOX_DISABLE_AUTO_DICTIONARY_NETWORK === '1') return;
    if (!dictionaryFeed.isAutoSyncDue()) return;
    if (autoDictionarySyncInFlight) return;
    autoDictionarySyncInFlight = (async () => {
      try {
        await dictionaryFeed.syncNow({ force: false });
      } catch {}
    })().finally(() => {
      autoDictionarySyncInFlight = null;
    });
  };
  startupDictionarySyncTimer = setTimeout(() => maybeScheduleAutoDictionarySync('startup'), 4_000);
  startupDictionarySyncTimer.unref();
  periodicDictionarySyncTimer = setInterval(() => maybeScheduleAutoDictionarySync('timer'), 3_600_000);
  periodicDictionarySyncTimer.unref();
  const probeOverdueRemoteSessions = async (
    overdueRemoteKeys: string[],
    shouldContinue?: () => boolean,
  ): Promise<void> => {
    if (overdueRemoteKeys.length === 0 || stopping || (shouldContinue && !shouldContinue())) return;
    const idx = await accountsManager.loadIndex().catch(() => null);
    if (stopping || (shouldContinue && !shouldContinue())) return;
    const matchAccountId = (email: string): string | null => {
      if (!idx || !email) return null;
      const targetEmail = email.toLowerCase();
      return idx.accounts.find(a => a.email.toLowerCase() === targetEmail)?.id ?? null;
    };
    const getQuotaOverview = (quota: QuotaData, tsMs: number) =>
      accountsManager.getAccountQuotaOverview({ quota }, { nowMs: tsMs });
    const refreshed = await Promise.all(
      overdueRemoteKeys.map(rk =>
        controller.probeRemoteSessions({
          force: true,
          remoteKey: rk,
          matchAccountId,
          getQuotaOverview,
          ...(shouldContinue ? { shouldContinue } : {}),
        }).catch(() => [])
      )
    );
    if (stopping || (shouldContinue && !shouldContinue())) return;
    for (const list of refreshed) {
      for (const s of list) {
        if (s.quota?.models?.length) registerObservedModelsFromSource(s.quota.models);
      }
    }
    syncRemoteTargetStateAndMaybeTriggerSync();
    if (!stopping) onStatus(controller.snapshot());
  };
  let autoQuotaRefreshCheckInFlight = false;
  let lastAutoQuotaRefreshStartAt = 0;
  let lastAutoQuotaRefreshIntervalMinutes = 0;
  let lastObservedAutoQuotaRefreshMinutes = accountsManager.getConfiguredQuotaRefreshMinutes();
  const clearAutoQuotaRefreshTimers = () => {
    if (startupQuotaRefreshTimer) {
      clearTimeout(startupQuotaRefreshTimer);
      startupQuotaRefreshTimer = undefined;
    }
    if (periodicQuotaRefreshTimer) {
      clearInterval(periodicQuotaRefreshTimer);
      periodicQuotaRefreshTimer = undefined;
    }
  };
  const maybeScheduleAutoQuotaRefresh = () => {
    if (stopping || fixture || process.env.GRAVITYBOX_DISABLE_AUTO_QUOTA_REFRESH === '1') return;
    if (autoQuotaRefreshCheckInFlight) return;
    const minutes = accountsManager.getConfiguredQuotaRefreshMinutes();
    const validInterval = isAutoQuotaRefreshMinutes(minutes);
    if (!validInterval) {
      if (periodicQuotaRefreshTimer || startupQuotaRefreshTimer) {
        autoQuotaRefreshEpoch += 1;
        clearAutoQuotaRefreshTimers();
      }
      return;
    }
    const epoch = autoQuotaRefreshEpoch;
    const isAutoRefreshStillValid = () =>
      !stopping
      && epoch === autoQuotaRefreshEpoch
      && accountsManager.getConfiguredQuotaRefreshMinutes() === minutes
      && isAutoQuotaRefreshMinutes(minutes);
    const hasLocalOAuthClient = hasLocalOAuthClientConfigured();
    const cooldownMs = minutes * 60_000;
    const autoIntervalDue = !(lastAutoQuotaRefreshIntervalMinutes === minutes && Date.now() - lastAutoQuotaRefreshStartAt < cooldownMs);
    const onlineSshSessions = controller.getRemoteSessionsSnapshot().filter(s => s.state === 'connected');
    if (!autoIntervalDue && onlineSshSessions.length === 0) return;
    autoQuotaRefreshCheckInFlight = true;
    void (async () => {
      try {
        if (!isAutoRefreshStillValid()) return;
        const nowMs = Date.now();
        const nowSec = nowMs / 1000;
        const staleMs = accountsManager.getConfiguredQuotaStaleSeconds() * 1000;
        const sshRefreshIntervalMs = Math.max(30_000, Math.min(cooldownMs, staleMs));

        // 1. 在线 SSH 主机纳入定时静默配额刷新
        const overdueRemoteKeys = onlineSshSessions
          .filter(s => !s.observedAt || nowMs - s.observedAt >= sshRefreshIntervalMs)
          .map(s => s.remoteKey);
        if (overdueRemoteKeys.length > 0 && isAutoRefreshStillValid()) {
          await probeOverdueRemoteSessions(overdueRemoteKeys, isAutoRefreshStillValid);
        }
        if (!isAutoRefreshStillValid()) return;

        if (!autoIntervalDue || tasks.list().some(t => t.state === 'running')) return;
        const index = await accountsManager.loadIndex();
        if (!isAutoRefreshStillValid()) return;
        const enabledSummaries = index.accounts.filter(acc => !acc.disabled);
        if (enabledSummaries.length === 0) return;
        const intervalSec = minutes * 60;
        const identity = await resolveActiveIdentityForIpc();
        if (!isAutoRefreshStillValid()) return;
        const activeRemoteEmails = new Set(
          controller
            .getRemoteSessionsSnapshot(nowMs)
            .filter(s => s.state === 'connected' && typeof s.email === 'string' && s.email.trim().length > 0)
            .map(s => s.email!.trim().toLowerCase()),
        );
        let hasOverdueAccount = false;
        for (const summary of enabledSummaries) {
          if (!isAutoRefreshStillValid()) return;
          const saved = await accountsManager.getAccount(summary.id).catch(() => null);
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
            }
          }
        }
        if (!hasOverdueAccount || !isAutoRefreshStillValid()) return;
        if (tasks.list().some(t => t.state === 'running')) return;
        lastAutoQuotaRefreshStartAt = Date.now();
        lastAutoQuotaRefreshIntervalMinutes = minutes;
        startQuotaRefreshTask({ shouldContinue: isAutoRefreshStillValid });
      } catch {}
    })().finally(() => {
      autoQuotaRefreshCheckInFlight = false;
    });
  };
  const syncAutoQuotaRefreshTimers = (options?: { initialStartup?: boolean }) => {
    if (stopping || fixture || process.env.GRAVITYBOX_DISABLE_AUTO_QUOTA_REFRESH === '1') {
      autoQuotaRefreshEpoch += 1;
      clearAutoQuotaRefreshTimers();
      return;
    }
    const minutes = accountsManager.getConfiguredQuotaRefreshMinutes();
    if (minutes !== lastObservedAutoQuotaRefreshMinutes) {
      lastObservedAutoQuotaRefreshMinutes = minutes;
      autoQuotaRefreshEpoch += 1;
    }
    if (!isAutoQuotaRefreshMinutes(minutes)) {
      clearAutoQuotaRefreshTimers();
      return;
    }
    if (!periodicQuotaRefreshTimer) {
      periodicQuotaRefreshTimer = setInterval(() => maybeScheduleAutoQuotaRefresh(), 30_000);
      periodicQuotaRefreshTimer.unref();
      if (options?.initialStartup) {
        startupQuotaRefreshTimer = setTimeout(() => {
          startupQuotaRefreshTimer = undefined;
          maybeScheduleAutoQuotaRefresh();
        }, 5_000);
        startupQuotaRefreshTimer.unref();
      }
    }
  };
  syncAutoQuotaRefreshTimers({ initialStartup: true });
  if (!fixture && process.env.GRAVITYBOX_DISABLE_AUTO_QUOTA_REFRESH !== '1') {
    try {
      configFileWatcher = watch(stateDir, (_eventType, filename) => {
        if (!filename || filename === 'config.json') {
          syncAutoQuotaRefreshTimers();
        }
      });
      configFileWatcher.on('error', () => {
        try {
          configFileWatcher?.close();
        } catch {}
        configFileWatcher = undefined;
      });
      configFileWatcher.unref?.();
    } catch {
      configFileWatcher = undefined;
    }
  }
  periodicRemoteSyncTimer = setInterval(() => {
    if (stopping || fixture) return;
    syncRemoteTargetStateAndMaybeTriggerSync();
    remoteSyncCoordinator.triggerSync();
  }, 45_000);
  periodicRemoteSyncTimer.unref();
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
      for (const rec of Object.values(receipts ?? {})) {
        if (rec?.environment_id && rec.committed_at > 0) {
          const prev = remoteLastSyncedAtSec.get(rec.environment_id) ?? 0;
          if (rec.committed_at > prev) remoteLastSyncedAtSec.set(rec.environment_id, rec.committed_at);
        }
      }
    }).catch(() => {}),
    probeLiveCached({ identityOnly: true }).catch(() => null)
      .then(startupLive => accountsManager.listAccounts({ liveEmailHint: startupLive?.email ?? null }))
      .then(listRes => {
      refreshCachedAccountIds(listRes.accounts);
      if (listRes.active_account) {
        const q = accountsManager.getAccountQuotaOverview(listRes.active_account);
        cachedLocalAccountSnapshot = {
          email: listRes.active_account.email,
          name: listRes.active_account.name ?? '',
          tier: normalizeSubscriptionTier(q.subscriptionTier),
          quota: listRes.active_account.quota ?? null,
          observedAtSec: listRes.active_account.quota?.last_updated ?? null,
          lastError: cleanAndLocalizeRefreshError(listRes.active_account.quota_refresh_error) ?? '',
        };
      }
    }).catch(() => {}),
  ]);
  onStatus(controller.snapshot());
  void usageManager.getUsageSummary(false).then(summary => {
    if (summary?.available_environments) {
      cachedAvailableEnvironments = summary.available_environments;
    }
    if (summary?.generated_at && summary.generated_at > 0) {
      cachedLocalUsageSyncedAtSec = summary.generated_at;
    }
    if (!stopping) onStatus(controller.snapshot());
  }).catch(() => {});
  await controller.start();
  void syncActiveAccountToUsageManager(true).catch(() => {});
  } catch (error) {
    stopping = true;
    if (startupPricingSyncTimer) clearTimeout(startupPricingSyncTimer);
    if (periodicPricingSyncTimer) clearInterval(periodicPricingSyncTimer);
    if (startupDictionarySyncTimer) clearTimeout(startupDictionarySyncTimer);
    if (periodicDictionarySyncTimer) clearInterval(periodicDictionarySyncTimer);
    if (startupQuotaRefreshTimer) { clearTimeout(startupQuotaRefreshTimer); startupQuotaRefreshTimer = undefined; }
    if (periodicQuotaRefreshTimer) { clearInterval(periodicQuotaRefreshTimer); periodicQuotaRefreshTimer = undefined; }
    if (configFileWatcher) { try { configFileWatcher.close(); } catch {} configFileWatcher = undefined; }
    if (periodicRemoteSyncTimer) clearInterval(periodicRemoteSyncTimer);
    try { serverHandle?.close(); } catch {}
    await accountLogin.close().catch(() => {});
    await tasksHandle?.stop().catch(() => {});
    try { storeHandle?.close(); } catch {}
    await controllerHandle?.stop().catch(() => {});
    await usageManager.shutdown().catch(() => {});
    await closeSqliteReadPool().catch(() => {});
    await liveSnapshotWriteChain.catch(() => {});
    if (cleanupIpcHandle) {
      await cleanupIpcHandle().catch(() => {});
    } else if (windowsIpcSession) {
      await cleanupIpcSession(stateDir, process.pid).catch(() => {});
    }
    await backendLease?.release().catch(() => {});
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
