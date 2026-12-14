export type PageKey = 'overview' | 'accounts' | 'usage' | 'insights' | 'settings' | 'about';
export type FixedUsagePeriodKey = 'today' | '7d' | '30d' | 'all';
export type UsagePeriodKey = FixedUsagePeriodKey | 'custom';
export type ThemeMode = 'system' | 'light' | 'dark';
export type LanguageSetting = 'system' | 'zh-Hans' | 'en';
export type ProxyMode = 'off' | 'system' | 'manual';

export type EffectiveProxySource =
  | 'off'
  | 'manual'
  | 'system'
  | 'system_unconfigured'
  | 'system_pac_unsupported'
  | 'system_socks_unsupported'
  | 'invalid_manual'
  | string;

export interface ProxyInfo {
  mode: ProxyMode;
  manualUrl: string;
  effectiveUrl: string | null;
  source: EffectiveProxySource;
  hasCredentials?: boolean;
  runningState?: 'not_running' | 'matched' | 'missing' | 'mismatch' | 'overridden' | 'unknown' | string;
  runningActualUrl?: string | null;
}

export interface ReleaseUpdateCheckReply {
  ok: boolean;
  currentVersion?: string;
  latestVersion?: string | null;
  tagName?: string | null;
  hasUpdate?: boolean;
  windowsAssetAvailable?: boolean;
  windowsInstallerAvailable?: boolean;
  windowsInstallerUrl?: string | null;
  windowsInstallerSha256Url?: string | null;
  releaseUrl?: string | null;
  publishedAt?: string | null;
  changelog?: string | null;
  /** 'web' = REST API 受限时由网页跳转得到的版本号（无更新说明与资产清单）；缺省 = REST API 全量结果。 */
  source?: 'web';
  errorCode?: 'rate_limited' | 'access_denied' | 'http' | 'network' | 'invalid' | string;
  /** GitHub 限流解除时间（Unix 毫秒），未知为 null。 */
  retryAt?: number | null;
  error?: string | null;
}

export type ReleaseUpdateDownloadPhase =
  | 'idle'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'failed'
  | 'cancelled';

export interface ReleaseUpdateDownloadStatus {
  phase: ReleaseUpdateDownloadPhase;
  version: string | null;
  tagName: string | null;
  downloadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
  silent: boolean;
  cached: boolean;
  expectedSha256?: string | null;
  error: string | null;
  errorCode: string | null;
}

export interface ReleaseUpdateDownloadReply {
  ok: boolean;
  state?: ReleaseUpdateDownloadStatus;
  error?: string;
}

export type WindowsInstallMode = 'nsis' | 'scoop' | 'portable';

export interface PostUpdateNotice {
  status: 'succeeded' | 'rolled_back' | 'locked' | 'rollback_failed' | string;
  version: string;
}

export interface SafeRelaunchResult {
  ok: boolean;
  debugPortReady: boolean;
  needsBackgroundExitConfirmation: boolean;
  reason: string;
  message: string;
}

export interface GracefulCloseOutcome {
  closed: boolean;
  reason: string;
}

export interface SwitchPreflightReply {
  ok?: boolean;
  state?: 'safe' | 'running' | 'busy' | 'unknown' | string;
  running?: boolean;
  appRunning?: boolean;
  uiRunning?: boolean;
  stableRunning?: boolean;
  insidersRunning?: boolean;
  detachedDaemonCount?: number;
  detachedDaemonKinds?: string[];
  detachedDaemonPids?: number[];
  activeSshWindowsCount?: number;
  activeSshHosts?: string[];
  hasRunningTask?: boolean;
  safe?: boolean;
  taskReason?: string;
  preflightToken?: string;
  targetRevision?: string;
  error?: string;
}

export interface EnvironmentNode {
  environmentId?: string;
  id?: string;
  kind?: 'local' | 'ssh' | string;
  hostLabel?: string;
  host_label?: string;
  label?: string;
  lifecycleState?: 'online' | 'auth_expired' | 'offline_recent' | 'historical_only' | string;
  lifecycle_state?: 'online' | 'auth_expired' | 'offline_recent' | 'historical_only' | string;
  state?: string;
  online?: boolean;
  windowCount?: number;
  window_count?: number;
  accountEmail?: string;
  account_email?: string;
  email?: string;
  accountName?: string;
  account_name?: string;
  name?: string;
  tier?: string;
  subscriptionTier?: string;
  subscription_tier?: string;
  activeTier?: string;
  matchedLocalAccountId?: string | null;
  primaryRemoteKey?: string;
  remoteKey?: string;
  lastError?: string;
  last_error?: string;
  lastQuotaObservedAt?: number | string | null;
  last_quota_observed_at?: number | string | null;
  quotaLastUpdated?: number | string | null;
  observedAt?: number | string | null;
  lastFocusedAt?: number;
  lastUsageSyncedAt?: number | string | null;
  last_synced_at?: number | string | null;
  lastSyncedAt?: number | string | null;
  focused?: boolean;
  probing?: boolean;
  quotaFreshness?: string;
  sharePct?: number;
  usageSharePct?: number;
  quota?: Record<string, unknown> | null;
  [key: string]: unknown;
}

export interface UiConfig {
  schema: number;
  lastPage: number;
  lastPageKey?: PageKey | null;
  navigationVersion?: number;
  quotaRefreshMinutes: number;
  hudEnabled: boolean;
  translationEnabled?: boolean;
  autoPricingSyncEnabled: boolean;
  autoDictionarySyncEnabled: boolean;
  launchAntigravityOnStart: boolean;
  syncAntigravityLifecycle: boolean;
  autoUpdateEnabled: boolean;
  accountsCollapsed: boolean;
  menuSelectedTab: number;
  menuUsagePeriod: number;
  menuUsageEnvironmentId: string;
  menuTrendMetric: 'tokens' | 'requests';
  applicationChannel: string;
  appLanguage: string | null;
  themeMode: ThemeMode;
  antigravityProxyMode: ProxyMode;
  antigravityProxyManualUrl: string;
  privacyMaskAccounts: boolean;
}

export interface AntigravityInfo {
  installDir: string;
  exePath: string;
  installed: boolean;
  version: string;
  running: boolean;
  debugPortReady: boolean;
}

export interface AppInfo {
  version: string;
  stateDir: string;
  pipeName: string;
  osLabel: string;
  installMode?: WindowsInstallMode;
  installDir?: string | null;
  antigravity: AntigravityInfo;
}

export interface LiveStatus {
  mode: string;
  connectionState?: 'starting' | 'waiting_app' | 'debug_port_missing' | 'waiting_window' | 'connected' | 'error' | 'stopped' | string;
  localizationState?: 'active' | 'adaptive' | 'paused' | 'disabled_by_locale' | 'native_upstream' | 'unsupported' | 'legacy_blocked' | string;
  hudState?: 'active' | 'idle' | 'disabled' | string;
  upstreamLocale?: string | null;
  message?: string;
  detail?: string;
  appVersion?: string;
  locale?: string;
  configuredLanguage?: string;
  translationEnabled?: boolean;
  hudEnabled?: boolean;
  oauthClientConfigured?: boolean;
  applicationChannel?: string;
  applicationLabel?: string;
  activeAccountEmail?: string;
  activeFiveHourQuota?: number | null;
  activeSubscriptionTier?: string;
  liveAccountEmail?: string | null;
  accountsRevision?: string;
  pricingRevision?: string | number;
  runningTasks?: number;
  windows?: number;
  connectionError?: string;
  dictionaryVersion?: string;
  dictionaryBaseVersion?: string;
  dictionaryError?: string;
  partial?: boolean;
  remoteSessions?: EnvironmentNode[];
  environments?: EnvironmentNode[];
  environmentsInstanceId?: string;
  environmentsRevision?: string | number;
  remoteSyncRevision?: string | number;
  focusedEnvironmentId?: string;
  focusedContextKey?: string;
  sshWindowsCount?: number;
  activeSshHosts?: string[];
  remoteObservedVersion?: number;
  updatedAt?: string;
  rssMB?: number;
}

export interface TaskRow {
  id: string;
  kind: string;
  title: string;
  state: 'running' | 'completed' | 'failed' | 'cancelled' | string;
  done?: number;
  total?: number;
  message?: string;
  error?: string;
}


export interface MaintenanceEntry {
  id?: string;
  name?: string;
  title?: string;
  subtitle?: string;
  category?: 'safe' | 'stateful' | string;
  bytes: number;
  fileCount?: number;
  clearable?: boolean;
  path?: string;
  description?: string;
  reason?: string;
}

export interface MaintenanceSnapshot {
  id: string;
  timestamp: number;
  totalBytes: number;
  fileCount?: number;
  restorable?: boolean;
  restoredAt?: number;
  snapshotPath?: string;
  items?: Array<string | { name: string; bytes?: number; fileCount?: number }>;
  itemTitles?: string[];
}

export interface MaintenanceScanReply {
  ok?: boolean;
  token?: string;
  running?: boolean;
  browserBusy?: boolean;
  retentionDays?: number;
  scannedAt?: number;
  trashDir?: string;
  usingFallbackTrash?: boolean;
  safeBytes?: number;
  statefulBytes?: number;
  protectedBytes?: number;
  buckets?: {
    runtimeCache?: { clearableBytes?: number; fileCount?: number };
    historyLogs?: { clearableBytes?: number; fileCount?: number; subagentCount?: number };
  };
  entries?: MaintenanceEntry[];
  protectedEntries?: MaintenanceEntry[];
  snapshots?: MaintenanceSnapshot[];
  latestRestorableSnapshot?: MaintenanceSnapshot | null;
}

export interface PricingContextTier {
  thresholdTokens: number;
  inclusive?: boolean;
  input: number;
  output: number;
  cached: number;
  cacheWrite?: number;
}

export interface PricingRateEntry {
  input?: number;
  output?: number;
  cached?: number;
  cacheWrite?: number;
  contextTiers?: PricingContextTier[];
  state?: string;
  displayName?: string;
  provenance?: {
    verification?: string;
    checkedAt?: string;
    validUntil?: string;
    sourceUrl?: string;
    state?: string;
  };
}

export interface PricingCatalogMetaEntry {
  displayName?: string;
  availability?: string;
  availableInTiers?: string[];
  activeTier?: string;
  tiers?: string[];
  hostOrder?: number;
  state?: string;
}

export interface PricingPayload {
  ok?: boolean;
  synced?: boolean;
  version?: string;
  error?: string;
  healedCount?: number;
  healedRecords?: number;
  prices?: Record<string, PricingRateEntry>;
  retiredPrices?: Record<string, PricingRateEntry>;
  pricingStatus?: Record<string, string>;
  modelCatalogState?: Record<string, PricingCatalogMetaEntry>;
  catalogState?: Record<string, PricingCatalogMetaEntry>;
  unpricedLiveModels?: Array<{
    key: string;
    displayName?: string;
    disabled?: boolean;
    variants?: string[];
    hostOrder?: number;
  }>;
  status?: {
    version?: string;
    feedVersion?: string;
    modelCount?: number;
    lastSyncedAt?: number;
    lastSyncAt?: number;
    lastCheckedAt?: number;
    lastCheckAt?: number;
    lastSyncSuccess?: boolean;
    lastCheckSuccess?: boolean;
    source?: string;
    sourceUrl?: string;
    enabled?: boolean;
    autoSyncEnabled?: boolean;
  };
}

export interface DictionarySyncStatus {
  autoSyncEnabled: boolean;
  active: boolean;
  lastSyncAt: number;
  lastCheckAt: number;
  lastSyncSuccess: boolean | null;
  lastCheckSuccess: boolean | null;
  lastSyncError?: string;
  latestAntigravityVersion?: string;
  builtinAntigravityVersion: string;
  entryCount: number;
  remoteBundleCount: number;
  sourceUrl: string;
}

export interface DictionarySyncReply {
  ok: boolean;
  synced?: boolean;
  unchanged?: boolean;
  upToDateWithBuiltin?: boolean;
  builtinNewerThanRemote?: boolean;
  active?: boolean;
  latestAntigravityVersion?: string;
  builtinAntigravityVersion?: string;
  entryCount?: number;
  remoteBundleCount?: number;
  sourceUrl?: string;
  error?: string;
  status?: DictionarySyncStatus;
}
