/**
 * 账号与配额域共享接口定义（零运行时业务依赖）。
 */

import type {
  ArgonStatus,
  Availability,
  Family,
  QuotaSource,
  QuotaState,
  StandaloneModelStatus,
  WindowKind,
  WindowStatus,
} from './quota-types.js';

export interface DeviceProfile {
  machine_id: string;
  mac_machine_id: string;
  dev_device_id: string;
  sqm_id: string;
}

export interface TokenData {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  expiry_timestamp: number;
  token_type: string;
  email?: string | null;
  project_id?: string | null;
  oauth_client_key?: string | null;
  session_id?: string | null;
  is_gcp_tos: boolean;
  id_token?: string | null;
  unified?: boolean;
}

export interface QuotaBucket {
  bucket_id: string;
  /** 规范窗口：5h | daily | weekly | unspecified（旧数据可能是任意原始字符串） */
  window: string;
  remaining_fraction: number;
  remaining_fraction_known?: boolean;
  percentage?: number | null;
  reset_time: string;
  reset_countdown?: string;
  display_name?: string;
  description?: string;
  disabled?: boolean;
  observed_at?: number;
  last_updated?: number;
  observedAt?: number;
  family?: Family;
  stale?: boolean;
  source?: QuotaSource;
}

export interface QuotaGroup {
  group_id?: string;
  display_name: string;
  description?: string;
  buckets: QuotaBucket[];
  observed_at?: number;
  last_updated?: number;
  observedAt?: number;
  family?: Family;
  stale?: boolean;
  source?: QuotaSource;
}

export interface ModelQuota {
  /** 兼容字段：模型 ID（实际 API id） */
  name: string;
  /** 兼容投影 = effective = min(own, 相关 family 已知新鲜窗口)；不覆盖 own 真值 */
  percentage: number;
  percentage_known?: boolean;
  quota_bucket_id?: string;
  reset_time: string;
  reset_countdown?: string;
  display_name?: string;
  supports_images?: boolean;
  supports_thinking?: boolean;
  thinking_budget?: number;
  recommended?: boolean;
  max_tokens?: number;
  max_output_tokens?: number;
  supported_mime_types?: Record<string, boolean>;
  // 扩展配额与模型状态字段（均可选，旧数据容错）
  model_id?: string;
  model_or_alias?: string | null;
  quota_bucket_name?: string | null;
  is_internal?: boolean;
  model_provider?: string | null;
  deprecated?: boolean;
  non_chat_specialized?: boolean;
  in_model_selector?: boolean;
  family?: Family;
  is_argon?: boolean;
  is_carbon?: boolean;
  disabled?: boolean | null;
  quota_source?: QuotaSource;
  stale?: boolean;
  own_percentage?: number | null;
  own_percentage_known?: boolean;
  own_reset_time?: string | null;
  own_observed_at?: number | null;
  own_stale?: boolean;
  family_5h?: WindowStatus | null;
  family_weekly?: WindowStatus | null;
  effective_percentage?: number | null;
  effective_known?: boolean;
}

export interface QuotaRefreshState {
  projectContextRecovered?: boolean;
  complete: boolean;
  endpointsAttempted: string[];
  endpointsSucceeded: string[];
  missingFamilies: Family[];
  missingWindows: { family: Family; window: WindowKind }[];
  carriedGroups: number;
  carriedModels?: number;
  refreshedAt: number;
  /** 本轮是否使用了非生产端点（daily/sandbox）作为数据来源 */
  usedFallbackEndpoint?: boolean;
  error?: string;
  projectId?: string;
}

export interface QuotaData {
  models: ModelQuota[];
  last_updated: number;
  is_forbidden: boolean;
  forbidden_reason?: string | null;
  subscription_tier?: string | null;
  model_forwarding_rules: Record<string, string>;
  quota_groups?: QuotaGroup[];
  source?: 'live' | 'cloud';
  /**
   * 本轮刷新未返回、沿用上次记录的分组：名称 + 该分组最后一次真实采样时间。
   * 存在该字段时顶层 last_updated 不再被刷新时刻覆盖，而是取最旧分组的观察时间。
   */
  stale_groups?: { name: string; observed_at: number }[];
  /** 本轮刷新完整性 / 端点来源 / 缺失 family 与窗口。 */
  refresh_state?: QuotaRefreshState;
  /** 机器可读告警码（前缀 CODE:）。 */
  quota_warnings?: string[];
}

export interface LiveLanguageServerStatus {
  email: string;
  name?: string | null;
  tier: string;
  accountType?: 'consumer' | 'enterprise_vertex' | 'unknown';
  userTierId?: string | null;
  userTierName?: string | null;
  quota: QuotaData;
}

export type AccountErrorCode =
  | 'oauth_incomplete'
  | 'oauth_no_credentials'
  | 'oauth_verify_failed'
  | 'oauth_unverified_email'
  | 'oauth_network'
  | 'oauth_rate_limited'
  | 'oauth_server_error'
  | 'oauth_client_error'
  | 'missing_refresh_token'
  | 'missing_oauth_client'
  | 'refresh_failed'
  | 'no_access_token'
  | 'token_invalid'
  | 'token_no_access'
  | 'token_network'
  | 'invalid_id'
  | 'corrupt_file'
  | 'conflict_modified'
  | 'credentials_updated'
  | 'deleted_stop_refresh'
  | 'removed_stop_refresh'
  | 'not_found'
  | 'invalid_refresh_token'
  | 'missing_email'
  | 'name_too_long'
  | 'identity_verify_failed'
  | 'email_unverified'
  | 'session_identity_conflict'
  | 'http_3501'
  | 'network';

export interface AccountCredentialReadiness {
  state: 'ready' | 'needs_refresh' | 'needs_authorization';
  message: string;
}

export interface AccountSummary {
  id: string;
  email: string;
  name?: string | null;
  disabled: boolean;
  disabled_reason?: string | null;
  disabled_at?: number | null;
  protected_models: string[];
  created_at: number;
  last_used: number;
  custom_label?: string | null;
  quota?: QuotaData | null;
  quota_refresh_error?: string | null;
  quota_refresh_error_code?: AccountErrorCode | null;
  revision?: string;
  quota_last_updated?: number;
  credentialReadiness?: AccountCredentialReadiness;
}

export interface Account {
  id: string;
  email: string;
  name?: string | null;
  token: TokenData;
  device_profile?: DeviceProfile | null;
  quota?: QuotaData | null;
  quota_refresh_error?: string | null;
  quota_refresh_error_code?: AccountErrorCode | null;
  insiders_quota?: QuotaData | null;
  insiders_quota_refresh_error?: string | null;
  disabled: boolean;
  disabled_reason?: string | null;
  disabled_at?: number | null;
  protected_models: string[];
  validation_blocked: boolean;
  validation_blocked_until?: number | null;
  validation_blocked_reason?: string | null;
  validation_url?: string | null;
  created_at: number;
  last_used: number;
  custom_label?: string | null;
}

export interface UpsertAccountInput {
  id?: string | null;
  email?: string;
  id_token_email?: string;
  name?: string | null;
  custom_label?: string | null;
  customLabel?: string | null;
  token?: Partial<TokenData> & {
    accessToken?: string;
    refreshToken?: string;
    expiresIn?: number;
    expiryTimestamp?: number;
    expiry?: string | number;
    tokenType?: string;
    projectId?: string | null;
    oauthClientKey?: string | null;
    isGcpTos?: boolean;
    idToken?: string | null;
    unified?: boolean;
  };
  access_token?: string;
  accessToken?: string;
  refresh_token?: string;
  refreshToken?: string;
  expires_in?: number;
  expiresIn?: number;
  expiry_timestamp?: number;
  expiryTimestamp?: number;
  expiry?: string | number;
  expiry_date?: string | number;
  token_type?: string;
  tokenType?: string;
  project_id?: string | null;
  projectId?: string | null;
  oauth_client_key?: string | null;
  oauthClientKey?: string | null;
  session_id?: string | null;
  is_gcp_tos?: boolean;
  isGcpTos?: boolean;
  id_token?: string | null;
  idToken?: string | null;
  unified?: boolean;
  device_profile?: DeviceProfile | null;
  quota?: QuotaData | null;
  quota_refresh_error?: string | null;
  quota_refresh_error_code?: AccountErrorCode | null;
  insiders_quota?: QuotaData | null;
  insiders_quota_refresh_error?: string | null;
  disabled?: boolean;
  disabled_reason?: string | null;
  disabled_at?: number | null;
  protected_models?: string[];
  validation_blocked?: boolean;
  validation_blocked_until?: number | null;
  validation_blocked_reason?: string | null;
  validation_url?: string | null;
  created_at?: number;
  last_used?: number;
}

export interface AccountIndex {
  version: string;
  accounts: AccountSummary[];
  current_account_id: string | null;
  current_target_ide?: string | null;
  current_ide_account_id?: string | null;
  current_vscode_account_id?: string | null;
}

export type AutoSwitchStrategy = 'priority' | 'round_robin';

export interface AutoSwitchConfig {
  enabled: boolean;
  strategy: AutoSwitchStrategy;
  reserve_percentage: number;       // 触发切号的低额度红线，默认 10%
  reservePercentage?: number;
  candidate_min_percentage: number; // 准入最低额度，默认 30%
  candidateMinPercentage?: number;
  monitored_model: string;          // 默认 "all" 或具体模型
  candidate_account_ids: string[];  // 允许作为轮换目标的账号池
  last_switched_id?: string;        // 游标状态持久化：最近一次轮换选择的账号 ID
}

export interface QuotaOverviewWindowStatus extends WindowStatus {
  resetCountdown: string;
}

export interface ProjectedGroupWindow {
  id: string;
  period: string;
  label: string;
  known: boolean;
  remaining: number | null;
  stale: boolean;
  resetCountdown: string;
  resetTime?: string | null;
  observedAt: number | null;
  source: string | null;
}

export interface ProjectedQuotaGroup {
  key: string;
  displayName: string;
  description?: string;
  summaryLabel: string;
  brands: string[];
  isStandalone: boolean;
  availability: Availability;
  quotaState: QuotaState;
  windows: ProjectedGroupWindow[];
  message: string;
}

export interface QuotaOverview {
  // legacy 兼容字段
  fiveHourRemaining: number | null;
  weeklyRemaining: number | null;
  geminiFiveHourRemaining: number | null;
  geminiWeeklyRemaining: number | null;
  geminiFiveHourResetCountdown: string;
  geminiWeeklyResetCountdown: string;
  geminiResetCountdown: string;
  claudeFiveHourRemaining: number | null;
  claudeWeeklyRemaining: number | null;
  claudeFiveHourResetCountdown: string;
  claudeWeeklyResetCountdown: string;
  claudeResetCountdown: string;
  argonWeeklyRemaining: number | null;
  argonWeeklyResetCountdown: string;
  argonResetCountdown: string;
  carbonWeeklyRemaining: number | null;
  carbonWeeklyResetCountdown: string;
  carbonResetCountdown: string;
  /** 5h 优先（任一家族最早）；无 5h 才 weekly；绝不跨周期混取最小。 */
  resetTime: number | null;
  resetCountdown: string;
  subscriptionTier: string;
  quotaGroups: QuotaGroup[];
  staleGroups: { name: string; observed_at: number }[];
  unknownBuckets: { group: string; bucket: string }[];
  models: ModelQuota[];
  lastUpdated: number | null;
  isStale: boolean;
  staleHours: number;
  // 规范化配额详情字段
  argonStatus: ArgonStatus;
  carbonStatus: ArgonStatus;
  standaloneModels: StandaloneModelStatus[];
  projectedQuotaGroups?: ProjectedQuotaGroup[];
  familyWindows: {
    gemini: { fiveHour: QuotaOverviewWindowStatus | null; daily?: QuotaOverviewWindowStatus | null; weekly: QuotaOverviewWindowStatus | null };
    claude: { fiveHour: QuotaOverviewWindowStatus | null; daily?: QuotaOverviewWindowStatus | null; weekly: QuotaOverviewWindowStatus | null };
    argon: { fiveHour: QuotaOverviewWindowStatus | null; daily?: QuotaOverviewWindowStatus | null; weekly: QuotaOverviewWindowStatus | null };
    carbon: { fiveHour: QuotaOverviewWindowStatus | null; daily?: QuotaOverviewWindowStatus | null; weekly: QuotaOverviewWindowStatus | null };
  };
  familyModelQuota: Record<'gemini' | 'claude', QuotaOverviewWindowStatus | null>;
  nextResets: {
    fiveHour: { family: Family; resetTime: string; resetCountdown: string } | null;
    weekly: { family: Family; resetTime: string; resetCountdown: string } | null;
  };
  refreshState: QuotaRefreshState;
  quotaWarnings: string[];
  quotaWarningCodes: string[];
}

export type StandbyRefreshMode =
  | 'live_active'
  | 'cloud_auto'
  | 'snapshot_cooling'
  | 'snapshot_cooldown_elapsed';

export interface StandbyRefreshStatus {
  mode: StandbyRefreshMode;
  hasLocalOAuthClient: boolean;
  canBackgroundRefresh: boolean;
  lastSampledAt: number | null;
  nextResetAt: string | null;
  cooldownElapsedFamilies: Family[];
}

export interface StandbyCandidateEvaluation {
  tier: 'fresh' | 'snapshot' | 'cooldown_elapsed';
  remaining: number | null;
  earliestResetMs: number | null;
}

export type ProjectedAccountForIpc = {
  id: string;
  email: string;
  name: string | null;
  custom_label: string | null;
  disabled: boolean;
  disabled_reason: string | null;
  disabled_at: number | null;
  protected_models: string[];
  validation_blocked: boolean;
  created_at: number | null;
  last_used: number | null;
  quota: QuotaData | null;
  credentialReadiness: AccountCredentialReadiness;
  standbyRefreshStatus: StandbyRefreshStatus;
  quota_refresh_error: string | null;
  quota_last_updated: number;
  subscription_tier: string | null;
  revision: string;
};

export interface MergeLiveQuotaSnapshotParams {
  fresh: QuotaData;
  previous?: QuotaData | null;
  subscriptionTier?: string | null;
  baseRefreshState: QuotaRefreshState;
  staleSeconds: number;
  nowMs?: number;
  source?: QuotaData['source'];
  requireNonEmptyGroupsForComplete?: boolean;
}

export interface MergedLiveQuotaSnapshotResult {
  quota: QuotaData;
  complete: boolean;
  carriedGroups: number;
  carriedModels: number;
}
