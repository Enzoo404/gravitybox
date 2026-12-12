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

export interface HourlyPointRaw {
  hour?: number | string;
  label?: string;
  total_tokens?: number;
  totalTokens?: number;
  request_count?: number;
  requestCount?: number;
  estimated_usd?: number;
  estimatedUsd?: number;
}

export interface DailyTrendRaw {
  date: string;
  total_tokens?: number;
  totalTokens?: number;
  request_count?: number;
  requestCount?: number;
  estimated_usd?: number;
  estimatedUsd?: number;
}

export interface ModelUsageRaw {
  model: string;
  modelId?: string;
  model_id?: string;
  thinkingEffort?: string | null;
  thinking_effort?: string | null;
  promptTokens?: number;
  inputTokens?: number;
  input_tokens?: number;
  candidatesTokens?: number;
  output_tokens?: number;
  cachedTokens?: number;
  cached_tokens?: number;
  cacheReadTokens?: number;
  cache_read_tokens?: number;
  cacheWriteTokens?: number;
  cache_write_tokens?: number;
  totalTokens?: number;
  total_tokens?: number;
  requestCount?: number;
  request_count?: number;
  estimatedUsd?: number;
  estimated_usd?: number;
  priced?: boolean;
  partiallyPriced?: boolean;
  partially_priced?: boolean;
  unpricedTokens?: number;
  unpriced_tokens?: number;
  pricingKey?: string;
  pricingStatus?: string;
  pricing_status?: string;
  pricingProvenance?: Record<string, unknown> | null;
  avgOutputTps?: number | null;
  avg_output_tps?: number | null;
  medianOutputTps?: number | null;
  median_output_tps?: number | null;
  speedSampleCount?: number;
  speed_sample_count?: number;
  speedOutputTokens?: number;
  speed_output_tokens?: number;
  speedDurationSeconds?: number;
  speed_duration_seconds?: number;
}

export interface UsagePeriodSummaryData {
  totalTokens?: number;
  promptTokens?: number;
  candidatesTokens?: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  requestCount?: number;
  estimatedUsd?: number;
  cacheHitRate?: number;
  avgOutputTps?: number | null;
  avg_output_tps?: number | null;
  medianOutputTps?: number | null;
  median_output_tps?: number | null;
  speedSampleCount?: number;
  speed_sample_count?: number;
  speedOutputTokens?: number;
  speed_output_tokens?: number;
  speedDurationSeconds?: number;
  speed_duration_seconds?: number;
  hasThinkingEffortVariants?: boolean;
  has_thinking_effort_variants?: boolean;
  databasesScanned?: number;
  databasesDiscovered?: number;
  scanScopeDescription?: string;
  pricedModels?: number;
  unpricedModels?: number;
  failedDatabasesCount?: number;
  skippedLargeRecords?: number;
  lastScannedAt?: number;
  hasError?: boolean;
  availability?: string;
  unknownTimeRecords?: number;
  unknownTimeTokens?: number;
  pricing_warnings?: string[];
  pricing_warning_codes?: string[];
}

export interface AvailableAccountUsageOption {
  id: string;
  label: string;
  email?: string;
  name?: string | null;
  type?: 'all' | 'account' | string;
  total_tokens?: number;
  request_count?: number;
}

export interface EnvironmentShareBreakdown {
  localSharePct?: number;
  sshSharePct?: number;
  local_share_pct?: number;
  ssh_share_pct?: number;
  localTokens?: number;
  sshTokens?: number;
  local_tokens?: number;
  ssh_tokens?: number;
  localRequests?: number;
  sshRequests?: number;
  local_requests?: number;
  ssh_requests?: number;
  localUsd?: number;
  sshUsd?: number;
  local_usd?: number;
  ssh_usd?: number;
  hasSshData?: boolean;
  has_ssh_data?: boolean;
  offlineSshHosts?: string[];
  offline_ssh_hosts?: string[];
  byEnvironment?: Array<{
    environmentId?: string;
    environment_id?: string;
    sharePct?: number;
    totalTokens?: number;
    total_tokens?: number;
  }>;
  [key: string]: unknown;
}

export interface UsageSummaryReply {
  ok?: boolean;
  period: UsagePeriodKey;
  snapshotId?: string;
  snapshot_id?: string;
  selectedEnvironmentId?: string;
  selected_environment_id?: string;
  selectedAccountId?: string;
  selected_account_id?: string;
  availableAccounts?: AvailableAccountUsageOption[];
  available_accounts?: AvailableAccountUsageOption[];
  availableEnvironments?: EnvironmentNode[];
  available_environments?: EnvironmentNode[];
  environments?: EnvironmentNode[];
  unattributedRequests?: number;
  unattributed_requests?: number;
  unattributedTokens?: number;
  unattributed_tokens?: number;
  environmentBreakdown?: EnvironmentShareBreakdown;
  environment_breakdown?: EnvironmentShareBreakdown;
  environmentShareBreakdown?: EnvironmentShareBreakdown;
  remoteSyncRevision?: string | number;
  remote_sync_revision?: string | number;
  summary: UsagePeriodSummaryData & {
    priced_models?: number;
    unpriced_models?: number;
    failed_databases_count?: number;
    skipped_large_records?: number;
    databases_scanned?: number;
    databases_discovered?: number;
    selectedAccountId?: string;
    selected_account_id?: string;
    availableAccounts?: AvailableAccountUsageOption[];
    available_accounts?: AvailableAccountUsageOption[];
    selectedEnvironmentId?: string;
    selected_environment_id?: string;
    availableEnvironments?: EnvironmentNode[];
    available_environments?: EnvironmentNode[];
    environmentBreakdown?: EnvironmentShareBreakdown;
    environment_breakdown?: EnvironmentShareBreakdown;
    environmentShareBreakdown?: EnvironmentShareBreakdown;
  };
  byModel?: ModelUsageRaw[];
  models?: ModelUsageRaw[];
  byModelEffort?: ModelUsageRaw[];
  by_model_effort?: ModelUsageRaw[];
  hasThinkingEffortVariants?: boolean;
  has_thinking_effort_variants?: boolean;
  avgOutputTps?: number | null;
  avg_output_tps?: number | null;
  medianOutputTps?: number | null;
  median_output_tps?: number | null;
  speedSampleCount?: number;
  speed_sample_count?: number;
  speedOutputTokens?: number;
  speed_output_tokens?: number;
  speedDurationSeconds?: number;
  speed_duration_seconds?: number;
  customRange?: {
    startDate: string;
    endDate: string;
    startSec?: number;
    endExclusiveSec?: number;
    dayCount: number;
    days?: number;
    isSingleDay: boolean;
    isExactTimestamp?: boolean;
    useHourly?: boolean;
    cycleWindow?: '5h' | 'weekly';
    cycleFamily?: string;
    cycleResetTime?: string;
  };
  custom_range?: {
    startDate?: string;
    start_date?: string;
    endDate?: string;
    end_date?: string;
    startSec?: number;
    start_sec?: number;
    endExclusiveSec?: number;
    end_exclusive_sec?: number;
    dayCount?: number;
    day_count?: number;
    days?: number;
    isSingleDay?: boolean;
    is_single_day?: boolean;
    isExactTimestamp?: boolean;
    is_exact_timestamp?: boolean;
    useHourly?: boolean;
    use_hourly?: boolean;
  };
  dailyTrends?: DailyTrendRaw[];
  todayHourly?: HourlyPointRaw[];
  periods?: Partial<Record<FixedUsagePeriodKey, UsageSummaryReply>>;
}

export interface AccountRecord {
  id: string;
  email: string;
  name?: string;
  subscription_tier?: string;
  disabled?: boolean;
  validation_blocked?: boolean;
  revision?: string;
  quota_last_updated?: number;
  quotaLastUpdated?: number;
  persisted_quota_last_updated?: number;
  quotaSourceEnvironmentId?: string | null;
  activeRemoteEnvIds?: string[];
  quota_refresh_error?: string;
  credentialReadiness?: {
    state?: string;
    message?: string;
  };
  standbyRefreshStatus?: {
    mode?: string;
    message?: string;
  };
  quota?: Record<string, unknown> | null;
  quotaGroups?: Array<Record<string, unknown>>;
  familyWindows?: Record<string, unknown>;
  familyModelQuota?: Record<string, unknown>;
  argonStatus?: Record<string, unknown> | null;
  carbonStatus?: Record<string, unknown> | null;
  standaloneModels?: Array<Record<string, unknown>>;
  refreshState?: Record<string, unknown>;
  quotaWarnings?: string[];
  quotaWarningCodes?: string[];
  staleGroups?: Array<Record<string, unknown>>;
  stale_groups?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface AccountsListReply {
  ok?: boolean;
  activeId?: string | null;
  currentAccountId?: string | null;
  identityState?: string;
  accounts: AccountRecord[];
  pendingSwitch?: boolean | { isPending?: boolean };
  recovery?: Record<string, unknown>;
}

export interface AutoSwitchConfig {
  enabled: boolean;
  strategy: 'priority' | 'round_robin' | string;
  monitored_model: string;
  reserve_percentage: number;
  candidate_min_percentage: number;
}

export interface AutoSwitchPreview {
  ok?: boolean;
  currentAccount?: AccountRecord | null;
  bestCandidate?: AccountRecord | null;
  account?: AccountRecord | null;
  shouldSwitch: boolean;
  reason?: string;
}

export interface DashboardSummaryReply {
  ok?: boolean;
  accounts?: (AccountRecord & {
    total?: number;
    currentAccountId?: string | null;
    activeEmail?: string;
    configuredEmail?: string;
    isLiveVerified?: boolean;
    activeName?: string;
    activeTier?: string;
    liveAccountEmail?: string | null;
    quotaRefreshError?: string;
    readyCount?: number;
    autoSwitchEnabled?: boolean;
  }) | null;
  usage?: {
    todayTokens?: number;
    totalTokens?: number;
    estimatedUsd?: number;
    allTimeEstimatedUsd?: number;
    requestCount?: number;
    totalRequestCount?: number;
    pricingModels?: number;
    todayPricedModels?: number;
    todayUnpricedModels?: number;
    unpricedModels?: number;
    pricedModels?: number;
    databasesScanned?: number;
    databasesDiscovered?: number;
    failedDatabasesCount?: number;
    skippedLargeRecords?: number;
    availability?: string;
    unknownTimeRecords?: number;
    todayHourly?: HourlyPointRaw[];
    todayByModel?: ModelUsageRaw[];
    periods?: Partial<Record<FixedUsagePeriodKey, UsageSummaryReply>>;
    environments?: EnvironmentNode[];
    availableEnvironments?: EnvironmentNode[];
    environmentsInstanceId?: string;
    environmentsRevision?: string | number;
    remoteSyncRevision?: string | number;
    focusedEnvironmentId?: string;
  } | null;
  remoteSessions?: EnvironmentNode[];
  environments?: EnvironmentNode[];
  environmentsInstanceId?: string;
  environmentsRevision?: string | number;
  remoteSyncRevision?: string | number;
  focusedEnvironmentId?: string;
  focusedContextKey?: string;
  remoteObservedVersion?: number;
  sshWindowsCount?: number;
  activeSshHosts?: string[];
  accountsError?: string;
  usageError?: string;
  revision?: string;
  generatedAt?: string;
}

export interface UsageEventRow {
  id?: string;
  timestamp?: number | string;
  timestamp_seconds?: number;
  model?: string;
  modelId?: string;
  thinkingEffort?: string | null;
  thinking_effort?: string | null;
  input_tokens?: number;
  inputTokens?: number;
  output_tokens?: number;
  outputTokens?: number;
  cached_tokens?: number;
  cachedTokens?: number;
  cache_write_tokens?: number;
  cacheWriteTokens?: number;
  total_tokens?: number;
  totalTokens?: number;
  estimated_usd?: number;
  estimatedUsd?: number;
  outputTps?: number | null;
  output_tps?: number | null;
  outputDurationMs?: number | null;
  output_duration_ms?: number | null;
  priced?: boolean;
  source?: string;
  environment_id?: string;
  environmentId?: string;
  environment_kind?: string;
  environmentKind?: string;
  environment_label?: string;
  environmentLabel?: string;
  host_label?: string;
  hostLabel?: string;
  account_id?: string;
  accountId?: string;
  account_email?: string | null;
  accountEmail?: string | null;
  account_confidence?: string;
  accountConfidence?: string;
}

export interface TrendBarPoint {
  label: string;
  tooltipLabel: string;
  value: number;
  isFuture?: boolean;
}

export interface UsageEventsReply {
  ok?: boolean;
  snapshot_id?: string;
  generated_at?: number;
  period?: string;
  selectedEnvironmentId?: string;
  selected_environment_id?: string;
  selectedAccountId?: string;
  selected_account_id?: string;
  scope?: string;
  total: number;
  rows: UsageEventRow[];
  next_cursor?: string | null;
  has_more?: boolean;
  availability?: string;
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

export type InsightsRangeId = '30d' | '90d' | '365d' | 'all';

export type InsightCardId =
  | 'quota_value'
  | 'compute_value'
  | 'model_mix'
  | 'cache_hit'
  | 'coding_rhythm'
  | 'token_velocity'
  | 'session_depth'
  | 'dev_profile';

export type InsightCardGroupId = 'spotlight' | 'efficiency_value' | 'rhythm_experience';

export interface InsightCardGroupItem {
  id: InsightCardId | string;
  weight: 'hero' | 'wide' | 'standard';
}

export interface InsightCardGroup {
  id: InsightCardGroupId | string;
  title: string;
  cards: InsightCardGroupItem[];
}

export interface InsightMetricPill {
  id?: string;
  label: string;
  value: string;
  detail: string;
}

export interface InsightTakeaway {
  id?: string;
  kind: 'highlight' | 'benchmark' | 'tip';
  title: string;
  detail: string;
}

export interface QuotaValuePoint {
  snapshot_key: string;
  cycle_id?: string;
  pool_key: string;
  pool_display_name: string;
  window_kind: string;
  subscription_tier?: string;
  cycle_start_sec?: number;
  cycle_reset_sec?: number;
  peak_observed_at?: number;
  max_used_pct?: number;
  min_remaining_pct?: number;
  pool_usd?: number;
  pool_cache_saved_usd?: number;
  pool_tokens?: number;
  priced_token_pct?: number;
  cache_rate_pct?: number | null;
  implied_full_usd?: number | null;
  implied_full_gross_usd?: number | null;
  implied_full_tokens?: number;
  est_error_pct?: number;
  is_rough?: boolean;
  is_partial_pricing?: boolean;
  excluded_from_avg?: boolean;
  is_ongoing?: boolean;
  time_to_peak_minutes?: number | null;
  hit_limit?: boolean;
  date_label?: string;
}

export interface QuotaValueSeriesSummary {
  series_id?: string;
  pool_key?: string;
  pool_display_name?: string;
  window_kind?: string;
  subscription_tier?: string;
  headline_value?: string;
  headline_unit?: string;
  badge?: string;
  summary_line?: string;
  avg_implied_full_usd?: number | null;
  weighted_avg_implied_full_usd?: number | null;
  avg_implied_full_gross_usd?: number | null;
  latest_implied_full_usd?: number | null;
  min_implied_full_usd?: number | null;
  max_implied_full_usd?: number | null;
  delta_pct?: number | null;
  delta_reliable?: boolean;
  avg_cache_rate_pct?: number | null;
  avg_used_pct?: number;
  priced_complete_count?: number;
  has_partial_pricing?: boolean;
  high_cache_dip_note?: string;
  takeaway?: string;
  metrics?: InsightMetricPill[];
}

export interface ComputeCostBreakdown {
  output_usd: number;
  input_usd: number;
  cache_write_usd: number;
  cache_read_usd: number;
  cache_read_gross_saved_usd: number;
  cache_write_premium_usd: number;
  net_cache_saved_usd: number;
  has_breakdown: boolean;
}

export interface ModelHandoffPair {
  from_model: string;
  from_display_name: string;
  to_model: string;
  to_display_name: string;
  count: number;
  share_pct?: number;
}

export interface ModelPrimaryShift {
  from_model: string;
  from_display_name: string;
  to_model: string;
  to_display_name: string;
  pivot_bucket_key?: string;
  pivot_bucket_label?: string;
  bucket_label?: string;
  delta_pp?: number;
  share_delta_pct?: number;
}

export interface PromptSizeBucket {
  id: 'le_32k' | '32k_100k' | '100k_200k' | 'gt_200k' | string;
  requests: number;
  share_pct: number;
  tokens?: number;
  hit_rate_pct?: number;
}

export interface CodingMomentRecord {
  date: string;
  time: string;
  model: string;
}

export interface StreakDateRange {
  start: string;
  end: string;
  days: number;
}

export interface VelocityEffortEntry {
  group: 'standard' | 'deep' | string;
  requests: number;
  avg_tps: number | null;
  median_ttft_sec: number | null;
  p90_ttft_sec: number | null;
  speed_sample_count: number;
  ttft_sample_count: number;
  avg_output_tokens: number;
}

export interface SessionDepthModelEntry {
  model: string;
  display_name: string;
  short_name?: string;
  sessions: number;
  avg_turns: number;
  median_turns: number;
  p90_turns: number;
  deep_share_pct: number;
  avg_tokens_per_session: number;
}

export interface DevProfileModifier {
  id: 'night_owl' | 'ssh_remote' | 'high_cache' | 'long_streak' | 'deep_focus' | string;
  label: string;
  detail: string;
}

export interface DevProfileHighlight {
  id?: string;
  label: string;
  value: string;
  detail: string;
}

export interface DevProfileDimension {
  id: string;
  label: string;
  axis_short_label?: string;
  score_pct: number;
  value_label: string;
  detail: string;
  is_archetype_driver?: boolean;
  has_signal?: boolean;
}

export interface InsightCardPayload {
  id: InsightCardId | string;
  title: string;
  subtitle?: string;
  headline_value: string;
  headline_unit?: string;
  summary_line?: string;
  badge?: string;
  metrics?: InsightMetricPill[];
  insights?: InsightTakeaway[];
  sub_takeaways?: Record<string, string>;
  narrative?: string[];
  sparkline?: number[];
  has_data?: boolean;
  data?: Record<string, unknown>;
}

export interface InsightsMetaPayload {
  range?: string;
  start_date?: string | null;
  end_date?: string | null;
  actual_start_date?: string | null;
  actual_end_date?: string | null;
  covered_days?: number;
  active_days?: number;
  total_requests?: number;
  total_tokens?: number;
  total_output_tokens?: number;
  total_usd?: number;
  total_cache_saved_usd?: number;
  priced_token_pct?: number;
  unpriced_tokens?: number;
  has_enterprise_vertex?: boolean;
  has_consumer_account?: boolean;
  timezone_offset_min?: number;
  available_years?: number[];
  generated_at?: number;
  locale?: string;
}

export interface InsightsReportPayload {
  schema_version?: number;
  snapshot_id?: string;
  data_availability?: 'complete' | 'historical_only' | 'unavailable';
  meta?: InsightsMetaPayload;
  filters?: {
    selected_account_id?: string;
    selected_environment_id?: string;
    has_ssh_data?: boolean;
  };
  cards?: Record<string, InsightCardPayload>;
  card_order?: string[];
  card_groups?: InsightCardGroup[];
  available_accounts?: AvailableAccountUsageOption[];
  available_environments?: EnvironmentNode[];
  environment_breakdown?: {
    local_tokens?: number;
    ssh_tokens?: number;
    local_usd?: number;
    ssh_usd?: number;
    local_share_pct?: number;
    ssh_share_pct?: number;
    has_ssh_data?: boolean;
    offline_ssh_hosts?: string[];
  };
}

export interface InsightsSummaryReply {
  ok: boolean;
  report?: InsightsReportPayload;
  error?: string;
}

export interface AnnualReportSlide {
  id: string;
  index?: number;
  eyebrow: string;
  title: string;
  headline_value: string;
  headline_unit?: string;
  caption?: string;
  bullets?: string[];
  data?: Record<string, unknown>;
}

export interface AnnualReportPayload {
  snapshot_id?: string;
  period_label?: string;
  year?: number | null;
  is_rolling_365?: boolean;
  is_all_time?: boolean;
  has_data?: boolean;
  data_availability?: 'complete' | 'historical_only' | 'unavailable';
  available_years?: number[];
  coverage?: {
    start_date?: string | null;
    end_date?: string | null;
    period_start_date?: string | null;
    first_seen_date?: string | null;
    covered_days?: number;
    active_days?: number;
    is_partial_year?: boolean;
    is_year_in_progress?: boolean;
    is_year_end_review_season?: boolean;
    is_partial_coverage?: boolean;
  };
  totals?: {
    total_tokens?: number;
    total_output_tokens?: number;
    total_cached_tokens?: number;
    total_sessions?: number;
    daily_avg_tokens?: number;
    total_requests?: number;
    total_usd?: number;
    total_gross_usd?: number;
    total_cache_saved_usd?: number;
    cache_save_pct?: number;
    cache_compression_ratio?: number | null;
    overall_cache_hit_pct?: number;
    priced_token_pct?: number;
    pricing_coverage?: string;
    avg_tps?: number | null;
    median_ttft_sec?: number | null;
    p90_ttft_sec?: number | null;
    total_streaming_seconds?: number;
    total_ttft_seconds?: number;
    total_wait_seconds?: number;
  };
  peak_day_story?: {
    date: string;
    tokens: number;
    requests: number;
    top_model?: string | null;
    top_model_id?: string | null;
    top_model_display_name?: string | null;
    multiplier?: number | null;
  } | null;
  night_moment?: CodingMomentRecord | null;
  early_bird_moment?: CodingMomentRecord | null;
  longest_streak_range?: StreakDateRange | null;
  model_bond?: {
    top_model?: string | null;
    top_model_id?: string | null;
    top_model_display_name?: string | null;
    calls_per_ten?: number;
    era_archetype_id?: string;
    era_archetype?: string;
    transition_moment?: {
      month: string;
      from_model: string;
      from_display_name?: string;
      to_model: string;
      to_display_name?: string;
    } | null;
  };
  highlights_story?: {
    peak_day_top_model?: string | null;
    longest_streak_start?: string | null;
    longest_streak_end?: string | null;
    late_night_moment?: CodingMomentRecord | null;
    early_bird_moment?: CodingMomentRecord | null;
    model_era_style?: string;
    primary_transition?: {
      month: string;
      from_model: string;
      to_model: string;
    } | null;
    top_model_calls_per_ten?: number;
    passport_serial?: string;
    closing_note?: string;
  };
  slides?: AnnualReportSlide[];
  available_accounts?: AvailableAccountUsageOption[];
  available_environments?: EnvironmentNode[];
  environment_breakdown?: {
    local_tokens?: number;
    ssh_tokens?: number;
    local_usd?: number;
    ssh_usd?: number;
    local_share_pct?: number;
    ssh_share_pct?: number;
    has_ssh_data?: boolean;
    offline_ssh_hosts?: string[];
  };
}

export interface AnnualReportReply {
  ok: boolean;
  report?: AnnualReportPayload;
  error?: string;
}

export interface PosterSvgPage {
  width: number;
  height: number;
  svg: string;
}

export interface PosterSvgReply {
  ok: boolean;
  width?: number;
  height?: number;
  svg?: string;
  pages?: Array<string | PosterSvgPage>;
  suggestedFilename?: string;
  error?: string;
  errorCode?: string;
}
