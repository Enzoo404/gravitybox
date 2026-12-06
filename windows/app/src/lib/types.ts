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
  runningState?: 'not_running' | 'matched' | 'missing' | 'mismatch' | 'overridden' | 'unknown' | string;
  runningActualUrl?: string | null;
}

export interface ReleaseUpdateCheckReply {
  ok: boolean;
  currentVersion?: string;
  latestVersion?: string | null;
  hasUpdate?: boolean;
  windowsAssetAvailable?: boolean;
  releaseUrl?: string | null;
  publishedAt?: string | null;
  changelog?: string | null;
  error?: string;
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

export interface InsightCardPayload {
  id: InsightCardId | string;
  title: string;
  subtitle?: string;
  headline_value: string;
  headline_unit?: string;
  summary_line?: string;
  narrative?: string[];
  sparkline?: number[];
  has_data?: boolean;
  data?: Record<string, unknown>;
}

export interface InsightsMetaPayload {
  range?: string;
  actual_start_date?: string | null;
  actual_end_date?: string | null;
  covered_days?: number;
  active_days?: number;
  total_requests?: number;
  available_years?: number[];
}

export interface InsightsReportPayload {
  meta?: InsightsMetaPayload;
  filters?: {
    selected_account_id?: string;
    selected_environment_id?: string;
    has_ssh_data?: boolean;
  };
  cards?: Record<string, InsightCardPayload>;
  card_order?: string[];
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
  period_label?: string;
  year?: number | null;
  is_rolling_365?: boolean;
  has_data?: boolean;
  available_years?: number[];
  slides?: AnnualReportSlide[];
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
  pages?: PosterSvgPage[];
  error?: string;
}
