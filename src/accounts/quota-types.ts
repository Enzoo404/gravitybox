/**
 * 配额规范化 / 窗口融合公共类型定义（零运行时业务依赖）。
 */

export type WindowKind = '5h' | 'daily' | 'weekly' | 'unspecified';
export type Family = 'gemini' | 'claude' | 'argon' | 'carbon' | 'other';
export type QuotaSource = 'cloud' | 'live' | 'carried';
export type Availability = 'available' | 'disabled' | 'unknown';
export type QuotaState = 'known' | 'not_reported' | 'stale';
export type ArgonPeriod = '5h' | 'daily' | 'weekly' | 'unspecified' | null;
export type StandaloneMode = 'unified' | 'standalone' | 'disabled' | 'unknown';

export interface WindowStatus {
  remaining: number | null;
  known: boolean;
  stale: boolean;
  resetTime: string | null;
  observedAt: number | null;
  source: QuotaSource;
}

export interface GroupWindowEntry {
  id: string;
  period: WindowKind;
  status: WindowStatus;
}

export interface FamilyWindowSet {
  fiveHour: WindowStatus | null;
  daily?: WindowStatus | null;
  weekly: WindowStatus | null;
}

export interface FamilyWindows {
  gemini: FamilyWindowSet;
  claude: FamilyWindowSet;
  argon: FamilyWindowSet;
  carbon: FamilyWindowSet;
}

export interface ArgonStatus {
  availability: Availability;
  quotaState: QuotaState;
  period: ArgonPeriod;
  remaining: number | null;
  resetCountdown: string;
  resetTime?: string | null;
  message: string;
  observedAt: number | null;
  source?: QuotaSource;
  mode?: StandaloneMode;
  pooledInFamily?: 'gemini' | 'claude' | null;
}

export interface StandaloneModelStatus extends ArgonStatus {
  key: string;
  displayName: string;
  description?: string;
  windows?: GroupWindowEntry[];
  fromOfficialGroup?: boolean;
  groupId?: string;
}

export interface NormalizedBucket {
  bucket_id: string;
  window: WindowKind;
  raw_window: string;
  remaining_fraction: number | null;
  remaining_fraction_known: boolean;
  percentage: number | null;
  reset_time: string | null;
  display_name?: string;
  description?: string;
  disabled?: boolean;
  observed_at: number | null;
  stale: boolean;
  source: QuotaSource;
}

export interface NormalizedGroup {
  group_id?: string;
  display_name: string;
  description?: string;
  family: Family;
  observed_at: number | null;
  buckets: NormalizedBucket[];
  stale: boolean;
  source: QuotaSource;
}

export interface NormalizedModel {
  name: string;
  model_id: string;
  display_name: string | null;
  family: Family;
  is_argon: boolean;
  is_carbon?: boolean;
  disabled: boolean | null;
  model_or_alias: string | null;
  /** 上游权威元数据（透传与过滤用） */
  is_internal?: boolean;
  model_provider?: string | null;
  deprecated?: boolean;
  non_chat_specialized?: boolean;
  in_model_selector?: boolean;
  /** 模型自身 quotaInfo（唯一真值，不被 family 窗口覆写）。 */
  own_percentage: number | null;
  own_percentage_known: boolean;
  own_reset_time: string | null;
  own_observed_at: number | null;
  own_stale: boolean;
  /** family 窗口引用（applyFamilyWindows 后填充）。 */
  family_5h: WindowStatus | null;
  family_weekly: WindowStatus | null;
  /** 兼容投影：min(own, family 已知新鲜窗口)；own 与窗口都 unknown 时为 null。 */
  percentage: number;
  percentage_known: boolean;
  effective_percentage: number | null;
  effective_known: boolean;
  reset_time: string;
  quota_bucket_id?: string;
  quota_bucket_name?: string | null;
  reset_countdown?: string;
  quota_source: QuotaSource;
  stale: boolean;
  // 透传元数据（native/详情用）
  supports_images?: boolean;
  supports_thinking?: boolean;
  thinking_budget?: number;
  recommended?: boolean;
  max_tokens?: number;
  max_output_tokens?: number;
  supported_mime_types?: Record<string, boolean>;
}

export interface StaleGroup {
  name: string;
  observed_at: number;
}
