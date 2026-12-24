import type { ApiPricing } from './pricing-types.js';
import type { ThinkingEffortLevel } from './model-identity.js';
export type { ThinkingEffortLevel };
export {
  CANONICAL_UNKNOWN_MODEL,
  hasUnresolvedModelName,
  isFileCacheEntryReusable,
  isUnknownModelName,
  ledgerEventsEqual,
  normalizeEventEnvironment,
  resolveDatabaseModelFullName,
  resolveDynamicOrchestratorModel,
} from './usage/model-normalization.js';

export interface CustomDateRange {
  startDate: string;
  endDate: string;
  startSec: number;
  endExclusiveSec: number;
  isSingleDay: boolean;
  dayCount: number;
  isExactTimestamp?: boolean;
  useHourly?: boolean;
  cycleWindow?: '5h' | 'weekly';
  cycleFamily?: string;
  cycleResetTime?: string;
}

export interface TokenUsageTotals {
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  cache_write_tokens?: number;
  total_tokens: number;
  request_count: number;
  avg_output_tps?: number | null;
  median_output_tps?: number | null;
  speed_sample_count?: number;
  speed_output_tokens?: number;
  speed_duration_seconds?: number;
}

export interface ModelTokenUsage {
  model: string;
  thinking_effort?: ThinkingEffortLevel | null;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  cache_write_tokens?: number;
  total_tokens: number;
  request_count: number;
  estimated_usd: number;
  priced?: boolean;
  partiallyPriced?: boolean;
  unpriced_tokens?: number;
  pricingKey?: string; pricingStatus?: string; pricingProvenance?: ApiPricing["provenance"] | null;
  avg_output_tps?: number | null;
  median_output_tps?: number | null;
  speed_sample_count?: number;
  speed_output_tokens?: number;
  speed_duration_seconds?: number;
}

export interface DailyTokenUsage {
  date: string; // YYYY-MM-DD
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  cache_write_tokens?: number;
  total_tokens: number;
  request_count: number;
}

export interface HourlyTokenUsage {
  hour: string; // YYYY-MM-DD HH:00
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  cache_write_tokens?: number;
  total_tokens: number;
  request_count: number;
}

export interface SyncReceipt {
  source_id: string;
  environment_id: string;
  cursor_offset: number;
  step_offset: number;
  last_modified_sec: number;
  step_count: number;
  committed_at: number;
  incomplete?: boolean;
  unresolved_ts_offset?: number;
}

export interface LocalSourceReceipt {
  source_id: string;
  mtime_ms: number;
  size: number;
  wal_mtime_ms: number;
  wal_size: number;
  projection_version: number;
  committed_at: number;
}

export type EnvironmentKind = 'local' | 'ssh';
export type EnvironmentLifecycleState =
  | 'online'
  | 'auth_expired'
  | 'offline_recent'
  | 'historical_only';
export type EnvironmentQuotaFreshness =
  | 'fresh'
  | 'stale'
  | 'error_fallback'
  | 'auth_expired'
  | 'offline_snapshot';

export interface EnvironmentNode {
  environmentId: string;
  machineId?: string;
  kind: EnvironmentKind;
  hostLabel: string;
  lifecycleState: EnvironmentLifecycleState;
  windowCount: number;
  focused: boolean;
  probing: boolean;
  accountEmail: string;
  accountName: string;
  tier: string;
  quota: Record<string, unknown> | null;
  quotaFreshness: EnvironmentQuotaFreshness;
  lastFocusedAt: number;
  lastQuotaObservedAt: number | null;
  lastUsageSyncedAt: number | null;
  lastError: string;
}

export interface AvailableEnvironmentUsageOption {
  id: string;
  kind: 'all' | 'local' | 'ssh';
  label: string;
  host_label?: string;
  total_tokens?: number;
  request_count?: number;
  estimated_usd?: number;
  online?: boolean;
  last_synced_at?: number;
  lifecycle_state?: EnvironmentLifecycleState;
  window_count?: number;
}

export interface KnownEnvironmentContext {
  id: string;
  kind: 'local' | 'ssh';
  host_label?: string;
  label?: string;
  online?: boolean;
  last_synced_at?: number;
  lifecycle_state?: EnvironmentLifecycleState;
  window_count?: number;
}

export interface EnvironmentShareBreakdown {
  local_tokens: number;
  ssh_tokens: number;
  local_requests: number;
  ssh_requests: number;
  local_usd: number;
  ssh_usd: number;
  local_share_pct: number;
  ssh_share_pct: number;
  has_ssh_data: boolean;
  offline_ssh_hosts: string[];
}

export interface TokenUsagePeriod {
  totals: TokenUsageTotals;
  estimated_usd: number;
  avg_output_tps?: number | null;
  median_output_tps?: number | null;
  speed_sample_count?: number;
  speed_output_tokens?: number;
  speed_duration_seconds?: number;
  by_model: ModelTokenUsage[];
  by_model_effort?: ModelTokenUsage[];
  priced_models?: number;
  unpriced_models?: number;
  environment_breakdown?: EnvironmentShareBreakdown;
}

export interface TokenUsageSummary {
  today: TokenUsagePeriod;
  last_7_days: TokenUsagePeriod;
  last_30_days: TokenUsagePeriod;
  all_time: TokenUsagePeriod;
  custom?: TokenUsagePeriod;
  custom_range?: CustomDateRange;
  custom_daily_trends?: DailyTokenUsage[];
  custom_hourly?: HourlyTokenUsage[];
  daily_trends: DailyTokenUsage[];
  today_hourly: HourlyTokenUsage[];
  databases_scanned: number;
  databases_discovered?: number;
  scan_scope_description?: string;
  generations_scanned: number;
  skipped_large_records: number;
  generated_at: number;
  priced_models?: number;
  unpriced_models?: number;
  failed_databases_count?: number;
  has_error?: boolean;
  hasError?: boolean;
  availability?: 'complete' | 'partial' | 'cached' | 'unavailable';
  unknown_time_records?: number;
  unknown_time_tokens?: number;
  database_diagnostics?: { id: string; state: string; category: string; lastSuccessAt?: number }[];
  snapshot_id?: string;
  last_attempt_at?: number;
  pricing_warnings?: string[];
  pricing_warning_codes?: string[];
  unattributed_requests?: number;
  unattributed_tokens?: number;
  ledger_review_records?: number;
  historical_amount_receipts?: { unmatchedCount: number; unmatchedUsd: number };
  available_accounts?: AvailableAccountUsageOption[];
  selected_account_id?: string;
  available_environments?: AvailableEnvironmentUsageOption[];
  selected_environment_id?: string;
  environment_breakdown?: EnvironmentShareBreakdown;
  remote_sync_revision?: number;
  environments?: EnvironmentNode[];
  environments_revision?: number;
  focused_environment_id?: string;
}

export interface AvailableAccountUsageOption {
  id: string; // 'all' | accountId | email
  label: string; // '全部账号' | 'account-one@example.invalid' | 'account-two@example.invalid'
  email?: string;
  name?: string | null;
  type?: 'all' | 'account';
  total_tokens?: number;
  request_count?: number;
}

export interface GenerationEvent {
  event_key?: string;
  source_id?: string;
  source_observed_at?: number;
  generation_index?: number;
  legacy_event_key?: string;
  account_confidence?: 'observed' | 'inferred' | 'unknown' | 'legacy';
  environment_kind?: 'local' | 'ssh';
  environment_id?: string;
  environment_label?: string;
  /** 仅限内部持久化：已通过相同非空显式 execution 证实共用主记录的同机别名环境 ID（对外 IPC 剥离）。 */
  alias_environment_ids?: string[];
  trajectory_id?: string;
  execution?: string;
  model: string;
  thinking_effort?: ThinkingEffortLevel;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  cache_write_tokens?: number;
  total_tokens: number;
  timestamp_seconds: number;
  /** Distinguishes verified start timestamps (default) from end-time fallbacks (e.g., finishedGeneratingAt/completedAt). */
  timestamp_kind?: 'start' | 'end';
  streaming_duration_seconds?: number;
  ttft_seconds?: number;
  /** 1-based step idx of the owning USER_INPUT (step_type = 14) boundary within this conversation. */
  turn_index?: number;
  /** HUD-parity merged active execution duration (seconds) of the owning single-turn task. */
  turn_active_seconds?: number;
  /** Count of non-waiting tool calls executed within the owning single-turn task. */
  turn_tool_calls?: number;
  account_id?: string;
  account_email?: string;
  account_type?: 'consumer' | 'enterprise_vertex' | 'unknown';
  project_id?: string;
}

export type LedgerEvent = GenerationEvent & {
  db_file?: string;
  ingested_at?: string;
};

export interface FileCacheEntry {
  mtimeMs: number;
  size: number;
  walMtimeMs: number;
  walSize: number;
  events: GenerationEvent[];
  generationsScanned: number;
  skippedLargeRecords: number;
  projectionVersion?: number;
  hasError?: boolean;
  error?: string;
  lastSuccessAt?: number;
  /** File source identity hash; enables metadata-only fingerprint hits after flushing into SQLite ledger. */
  sourceId?: string;
  /** True when events were already persisted to SQLite ledger and evicted from fileCache to avoid 50k thrashing. */
  ledgerFlushed?: boolean;
}
