import { createHash } from 'node:crypto';
import { getActiveLocale, translate } from './i18n.js';
import { getCanonicalTrustedPublicDisplayValue, getTrustedPublicModelDisplayName } from './model-catalog.js';
import {
  extractThinkingEffort,
  normalizeThinkingEffort,
  THINKING_EFFORT_SUFFIX_RE,
  type ThinkingEffortLevel,
} from './model-identity.js';
import { resolveContextTierPricing, type ApiPricing } from './pricing.js';
import type { QuotaCycleSnapshotRow, QuotaCycleWindowKind } from './quota-cycle-snapshots.js';
import { formatLocalDate, resolveCanonicalScopedSessionKey, resolveCanonicalSessionBaseKey, resolveCanonicalSessionGroupKey } from './usage-aggregate.js';
import { computeEventOutputTps, WeightedSpeedTracker } from './usage-speed.js';
import { CANONICAL_UNKNOWN_MODEL, resolveDatabaseModelFullName } from './usage-types.js';

export type InsightsLocale = 'zh-Hans' | 'en' | string;

export type InsightsRangePreset = '30d' | '90d' | '365d' | 'all';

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

export interface InsightCardGroup {
  id: InsightCardGroupId;
  title: string;
  cards: Array<{
    id: InsightCardId;
    weight: 'hero' | 'wide' | 'standard';
  }>;
}

export interface LedgerScopeRollupAccount {
  account_id: string;
  account_email_lower: string;
  total_tokens: number;
  request_count: number;
}

export interface LedgerScopeRollupEnvironment {
  env_kind: 'local' | 'ssh';
  env_id: string;
  env_label: string;
  total_tokens: number;
  request_count: number;
}

export interface LedgerScopeRollup {
  accounts: LedgerScopeRollupAccount[];
  environments: LedgerScopeRollupEnvironment[];
}

export interface InsightsQueryOptions {
  range?: InsightsRangePreset;
  accountId?: string;
  accountEmail?: string;
  /** Under 'all' account scope, quota_value prefers isolating to the currently signed-in account before falling back to the most active single account. */
  preferredQuotaAccountId?: string;
  preferredQuotaAccountEmail?: string;
  environmentId?: string;
  nowMs?: number;
  locale?: InsightsLocale;
  /** Internal flag for UsageStatsManager to hydrate per-environment totals into available_environments before stripping from public breakdown. */
  includeEnvironmentTotals?: boolean;
  /** Internal flag for UsageStatsManager to hydrate available_accounts/available_environments on large ledgers without running ledger.aggregate(). */
  includeScopeRollup?: boolean;
}

export interface InsightsEnvironmentTotal {
  id: string;
  kind: 'local' | 'ssh';
  total_tokens: number;
  request_count: number;
}

export interface InsightsEnvironmentBreakdown {
  local_tokens: number;
  ssh_tokens: number;
  local_usd: number;
  ssh_usd: number;
  local_share_pct: number;
  ssh_share_pct: number;
  has_ssh_data: boolean;
  offline_ssh_hosts: string[];
  by_environment?: InsightsEnvironmentTotal[];
}

export interface InsightsPreloadedMeta {
  availableYears?: Iterable<number>;
  hasAnySshData?: boolean;
  environmentTotals?: readonly InsightsEnvironmentTotal[];
  priorActiveDates?: Iterable<string>;
  preWindowPromptSessionKeys?: Iterable<string>;
  /** When true and preWindowPromptSessionKeys is a Set, InsightsAccumulator takes ownership without cloning. */
  takePreWindowSessionKeysOwnership?: boolean;
  accountIdentityPairs?: Iterable<readonly [string, string]>;
  accountIdentityPairsComplete?: boolean;
  quotaSnapshotCounts?: {
    totalSnapshotCount: number;
    filteredLowSampleCount: number;
  };
  /** When true, input events are streamed grouped by (env_kind, env_id, baseSessionKey) so completed sessions can be reduced and freed immediately (O(1) memory). */
  streamOrderedBySessionGroup?: boolean;
}

export interface InsightEventSample {
  timestamp: number;
  timestamp_kind?: 'start' | 'end';
  account_id: string;
  account_email_lower: string;
  env_kind: 'local' | 'ssh';
  env_id: string;
  model: string;
  thinking_effort: string;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  cache_write_tokens: number;
  total_tokens: number;
  streaming_duration_seconds: number | null;
  ttft_seconds: number | null;
  turn_index?: number | null;
  turn_active_seconds?: number | null;
  turn_tool_calls?: number | null;
  source_id: string;
  db_file: string;
  usd: number;
  priced: boolean;
  cache_saved_usd: number;
  // v2 optional enriched fields (populated by usage-ledger-worker & scanner)
  trajectory_id?: string;
  generation_index?: number | null;
  execution?: string;
  account_type?: 'consumer' | 'enterprise_vertex' | 'unknown';
  cache_read_saved_usd?: number;
  cache_read_premium_usd?: number;
  cache_write_saved_usd?: number;
  cache_write_premium_usd?: number;
  input_usd?: number;
  output_usd?: number;
  cache_read_usd?: number;
  cache_write_usd?: number;
}

export interface QuotaValuePoint {
  snapshot_key: string; // Zero-PII anonymized 16-hex digest (never contains email)
  cycle_id: string;     // Alias of anonymized snapshot_key
  pool_key: string;
  pool_display_name: string;
  window_kind: QuotaCycleWindowKind;
  subscription_tier: string;
  cycle_start_sec: number;
  cycle_reset_sec: number;
  peak_observed_at: number;
  max_used_pct: number;
  min_remaining_pct: number;
  pool_usd: number;
  pool_cache_saved_usd: number;
  pool_tokens: number;
  priced_token_pct: number;
  cache_rate_pct: number | null;
  implied_full_usd: number | null;
  implied_full_gross_usd: number | null;
  implied_full_tokens: number;
  est_error_pct: number;
  is_rough: boolean;
  is_partial_pricing: boolean;
  excluded_from_avg: boolean;
  is_ongoing: boolean;
  time_to_peak_minutes: number | null;
  hit_limit: boolean;
  date_label: string;
}

export interface QuotaValueSeriesSummary {
  series_id: string;
  pool_key: string;
  pool_display_name: string;
  window_kind: QuotaCycleWindowKind;
  subscription_tier: string;
  headline_value: string;
  headline_unit: string;
  badge: string;
  summary_line: string;
  avg_implied_full_usd: number | null;
  weighted_avg_implied_full_usd: number | null;
  avg_implied_full_gross_usd: number | null;
  latest_implied_full_usd: number | null;
  min_implied_full_usd: number | null;
  max_implied_full_usd: number | null;
  delta_pct: number | null;
  delta_reliable: boolean;
  avg_cache_rate_pct: number | null;
  avg_used_pct: number;
  priced_complete_count: number;
  closed_priced_count?: number;
  ongoing_count?: number;
  observed_count?: number;
  ongoing_implied_full_usd?: number | null;
  has_partial_pricing: boolean;
  high_cache_dip_note?: string;
  takeaway?: string;
  metrics: InsightMetricPill[];
}

export interface QuotaValueSeries extends QuotaValueSeriesSummary {
  points: QuotaValuePoint[];
}

export interface QuotaValueCardData {
  status: 'ready' | 'collecting' | 'empty';
  valid_cycle_count: number;
  primary_valid_cycle_count: number;
  total_valid_cycle_count: number;
  total_snapshot_count: number;
  filtered_low_sample_count: number;
  min_used_pct_threshold: number;
  scope_mode: 'account_global';
  scope_ignores_env_filter: boolean;
  multi_account_isolated: boolean;
  observed_account_count: number;
  preview_point: QuotaValuePoint | null;
  series: QuotaValueSeries[];
  series_summaries: QuotaValueSeriesSummary[];
}

export interface ComputeValueBucket {
  key: string;
  label: string;
  usd: number;
  cache_saved_usd: number;
  gross_usd: number;
  save_pct: number | null;
  tokens: number;
  requests: number;
  priced_requests?: number;
  priced_tokens?: number;
  pricing_status?: 'full' | 'partial' | 'unpriced' | 'empty';
  cache_read_saved_usd?: number;
  cache_write_premium_usd?: number;
}

export interface ComputeCostBreakdown {
  output_usd: number;
  input_usd: number;
  cache_write_usd: number;
  cache_read_usd: number;
  cache_read_gross_saved_usd: number;
  cache_read_premium_usd?: number;
  cache_write_saved_usd?: number;
  cache_write_premium_usd: number;
  net_cache_saved_usd: number;
  has_breakdown: boolean;
}

export interface ComputeModelCostEntry {
  model: string;
  display_name: string;
  short_name: string;
  usd: number;
  usd_share_pct: number;
  token_share_pct: number;
  effective_usd_per_1m: number | null;
  cache_hit_pct: number;
}

export interface ComputeValueCardData {
  granularity: 'day' | 'week' | 'month';
  total_usd: number;
  total_cache_saved_usd: number;
  total_gross_usd: number;
  cache_save_pct: number;
  compression_ratio: number | null;
  effective_usd_per_1m: number | null;
  priced_token_pct: number;
  unpriced_tokens: number;
  priced_requests: number;
  unpriced_requests: number;
  unpriced_model_count: number;
  pricing_coverage: 'full' | 'partial' | 'unpriced' | 'empty';
  cost_breakdown: ComputeCostBreakdown;
  account_type_share?: {
    consumer_tokens: number;
    enterprise_vertex_tokens: number;
    consumer_usd: number;
    enterprise_vertex_usd: number;
  };
  by_model_cost: ComputeModelCostEntry[];
  peak_bucket: ComputeValueBucket | null;
  buckets: ComputeValueBucket[];
}

export type ModelRoleId =
  | 'primary_workhorse'
  | 'deep_reasoner'
  | 'long_thread_partner'
  | 'quick_responder'
  | 'remote_specialist'
  | 'balanced';

export type ModelAffinityArchetype =
  | 'single_focus'
  | 'dual_core'
  | 'multi_router'
  | 'transitioning'
  | 'primary_plus';

export interface ModelEffortProfile {
  deep_pct: number;
  medium_pct: number;
  light_pct: number;
  untagged_pct: number;
}

export interface ModelMixEntry {
  model: string;
  display_name: string;
  short_name: string;
  tokens: number;
  requests: number;
  usd: number;
  pricing_status?: 'full' | 'partial' | 'unpriced';
  priced_token_pct?: number;
  share_pct: number;
  role_id: ModelRoleId;
  role_label: string;
  avg_tokens_per_call: number;
  avg_output_tokens: number;
  avg_session_turns: number;
  deep_thinking_share_pct: number | null;
  effort_profile: ModelEffortProfile;
}

export interface ModelMixTrendBucket {
  key: string;
  label: string;
  total_tokens: number;
  requests: number;
  is_empty?: boolean;
  shares: Record<string, number>;
}

export interface EffortShareEntry {
  effort: string;
  requests: number;
  tokens: number;
  share_pct: number;
}

export interface ModelHandoffPair {
  from_model: string;
  from_display_name: string;
  to_model: string;
  to_display_name: string;
  count: number;
  share_pct: number;
}

export interface ModelPrimaryShift {
  from_model: string;
  from_display_name: string;
  to_model: string;
  to_display_name: string;
  pivot_bucket_key: string;
  pivot_bucket_label: string;
  delta_pp: number;
}

export interface ModelEffortShareRow {
  model: string;
  display_name: string;
  short_name: string;
  requests: number;
  deep_pct: number;
  medium_pct: number;
  light_pct: number;
  untagged_pct: number;
  deep_thinking_share_pct: number | null;
}

export interface ModelMixCardData {
  top_models: ModelMixEntry[];
  trend_granularity: 'week' | 'month';
  trend_models: string[];
  trend_model_labels: Record<string, string>;
  trend_model_short_labels: Record<string, string>;
  has_other_trend_series: boolean;
  trend_buckets: ModelMixTrendBucket[];
  effort_breakdown: EffortShareEntry[];
  effort_summary: ModelEffortProfile;
  deep_thinking_share_pct: number | null;
  tagged_effort_request_pct: number;
  affinity_archetype: ModelAffinityArchetype;
  affinity_label: string;
  effective_model_count: number;
  tracked_sessions: number;
  multi_model_sessions: number;
  multi_model_session_pct: number;
  effort_escalation_count: number;
  truncated_long_sessions?: number;
  handoff_pairs: ModelHandoffPair[];
  primary_shift: ModelPrimaryShift | null;
  model_effort_shares: ModelEffortShareRow[];
  default_sub_mode: 0 | 1;
}

export interface CacheHitBucket {
  key: string;
  label: string;
  hit_rate_pct: number;
  cached_tokens: number;
  cache_write_tokens: number;
  uncached_input_tokens: number;
  prompt_tokens: number;
  requests: number;
  low_sample: boolean;
}

export interface CacheHitModelEntry {
  model: string;
  display_name: string;
  short_name: string;
  hit_rate_pct: number;
  write_share_pct: number;
  uncached_share_pct: number;
  cached_tokens: number;
  cache_write_tokens: number;
  uncached_input_tokens: number;
  prompt_tokens: number;
  requests: number;
  read_to_write_ratio: number | null;
  low_sample: boolean;
}

export interface PromptSizeBucket {
  id: 'le_32k' | '32k_100k' | '100k_200k' | 'gt_200k';
  requests: number;
  share_pct: number;
  tokens: number;
  cached_tokens: number;
  hit_rate_pct: number | null;
}

export interface CacheHitCardData {
  overall_hit_rate_pct: number;
  target_hit_rate_pct: number;
  high_hit_request_pct: number;
  warm_hit_rate_pct: number | null;
  cold_start_request_pct: number;
  ttl_expiry_events: number;
  total_cached_tokens: number;
  total_prompt_tokens: number;
  total_cache_write_tokens: number;
  total_uncached_input_tokens: number;
  cached_share_pct: number;
  write_share_pct: number;
  uncached_share_pct: number;
  cache_write_reuse_ratio: number | null;
  context_leverage: number | null;
  cache_write_premium_usd: number;
  prompt_to_output_ratio: number | null;
  avg_prompt_tokens: number;
  gt_200k_request_pct: number;
  prompt_size_buckets: PromptSizeBucket[];
  buckets: CacheHitBucket[];
  by_model: CacheHitModelEntry[];
}

export interface CodingRhythmDayBucket {
  date: string;
  requests: number;
  tokens: number;
}

export type CodingChronotypeId =
  | 'early_riser'
  | 'daylight_cadence'
  | 'evening_flow'
  | 'midnight_owl'
  | 'split_shift';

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

export interface RhythmSplitSummary {
  active_days: number;
  requests: number;
  avg_daily_requests: number;
  top_model: string | null;
  top_model_display_name: string | null;
  deep_effort_pct: number;
  avg_turns_per_session: number;
}

export interface CodingRhythmCardData {
  total_requests: number;
  active_days: number;
  longest_streak_days: number;
  current_streak_days: number;
  longest_streak_range: StreakDateRange | null;
  weekday_share_pct: number;
  weekend_share_pct: number;
  weekday_vs_weekend: {
    weekday: RhythmSplitSummary;
    weekend: RhythmSplitSummary;
    weekend_intensity_ratio: number | null;
    weekday_peak_hour: number | null;
    weekend_peak_hour: number | null;
  };
  peak_day: { date: string; requests: number; tokens: number } | null;
  peak_day_top_model: string | null;
  peak_day_top_model_display_name: string | null;
  peak_hour: number | null;
  peak_hour_window: string;
  peak_flow_window: string;
  peak_flow_share_pct: number;
  peak_token_hour: number | null;
  chronotype_id: CodingChronotypeId;
  latest_night_time: string | null;
  latest_night_date: string | null;
  latest_night_moment: CodingMomentRecord | null;
  earliest_morning_time: string | null;
  earliest_morning_date: string | null;
  early_bird_moment: CodingMomentRecord | null;
  late_night_share_pct: number;
  late_night_days: number;
  period_shares: {
    morning_pct: number;
    daytime_pct: number;
    evening_pct: number;
    late_night_pct: number;
  };
  hourly_requests: number[];   // length 24
  hourly_tokens: number[];     // length 24
  weekday_hourly_requests: number[];
  weekend_hourly_requests: number[];
  heatmap_requests: number[][]; // 7 (Sun=0..Sat=6) x 24
  heatmap_tokens: number[][];   // 7 (Sun=0..Sat=6) x 24
  monthly_evolution: Array<{
    month: string;
    tokens: number;
    requests: number;
    cache_hit_pct: number;
    deep_effort_pct: number;
    top_model: string;
    top_model_display_name: string;
  }>;
  daily: CodingRhythmDayBucket[];
}

export interface VelocityBucket {
  key: string;
  label: string;
  avg_tps: number | null;
  median_ttft_sec: number | null;
  p90_ttft_sec: number | null;
  sample_count: number;
  ttft_sample_count: number;
}

export interface VelocityModelEntry {
  model: string;
  display_name: string;
  short_name: string;
  avg_tps: number | null;
  median_ttft_sec: number | null;
  p90_ttft_sec: number | null;
  sample_count: number;
  ttft_sample_count: number;
  output_tokens: number;
  streaming_seconds: number;
  ttft_seconds_sum: number;
  is_reliable: boolean;
}

export interface VelocityEffortEntry {
  group: 'standard' | 'deep';
  requests: number;
  avg_tps: number | null;
  median_ttft_sec: number | null;
  p90_ttft_sec: number | null;
  speed_sample_count: number;
  ttft_sample_count: number;
  avg_output_tokens: number;
}

export interface VelocityTimeSlotEntry {
  slot_index: number;
  label: string;
  avg_tps: number | null;
  median_ttft_sec: number | null;
  p90_ttft_sec: number | null;
  speed_sample_count: number;
  ttft_sample_count: number;
  dominant_model: string | null;
}

export interface TokenVelocityCardData {
  avg_tps: number | null;
  median_ttft_sec: number | null;
  p90_ttft_sec: number | null;
  sample_count: number;
  ttft_sample_count: number;
  total_streaming_seconds: number;
  total_ttft_seconds: number;
  total_wait_seconds: number;
  paired_wait_sample_count?: number;
  high_effort_ttft_delta_sec: number | null;
  slowest_slot_label: string | null;
  buckets: VelocityBucket[];
  by_model: VelocityModelEntry[];
  by_effort: VelocityEffortEntry[];
  by_time_slot: VelocityTimeSlotEntry[];
}

export interface SessionDepthBucket {
  id: 'short' | 'medium' | 'long' | 'deep';
  min_turns: number;
  max_turns: number | null;
  label: string;
  range_label: string;
  sessions: number;
  share_pct: number;
  tokens: number;
  token_share_pct: number;
  cache_hit_rate_pct: number;
}

export interface SessionDepthModelEntry {
  model: string;
  display_name: string;
  short_name: string;
  sessions: number;
  avg_turns: number;
  median_turns: number;
  p90_turns: number;
  deep_share_pct: number;
  avg_tokens_per_session: number;
}

export interface SessionDepthTopSession {
  turns: number;
  tokens: number;
  usd: number;
  date: string;
  duration_sec: number;
  cache_hit_rate_pct: number;
  top_model: string;
  env_kind: 'local' | 'ssh';
}

export interface SessionDepthTopTask {
  duration_sec: number;
  llm_steps: number;
  tool_calls: number;
  tokens: number;
  usd: number;
  date: string;
  top_model: string;
  env_kind: 'local' | 'ssh';
}

export interface SessionDepthCardData {
  total_sessions: number;
  avg_turns_per_session: number;
  median_turns: number;
  p90_turns: number;
  avg_tokens_per_session: number;
  untracked_requests: number;
  attributed_request_pct?: number;
  session_id_coverage_pct: number;
  longest_session: SessionDepthTopSession | null;
  top_sessions: SessionDepthTopSession[];
  longest_task?: SessionDepthTopTask | null;
  top_tasks?: SessionDepthTopTask[];
  tracked_task_count?: number;
  distribution: SessionDepthBucket[];
  by_model: SessionDepthModelEntry[];
  environment_share: {
    has_ssh: boolean;
    local_tokens: number;
    ssh_tokens: number;
    local_requests: number;
    ssh_requests: number;
    local_share_pct: number;
    ssh_share_pct: number;
    ssh_host_count: number;
    local_sessions: number;
    ssh_sessions: number;
    local_avg_turns: number;
    ssh_avg_turns: number;
    local_median_turns: number;
    ssh_median_turns: number;
    ssh_top_model: string | null;
  };
}

export type DevProfileStatus = 'ready' | 'calibrating' | 'empty';

export type DevProfileArchetypeId =
  | 'uncalibrated'
  | 'calibrating'
  | 'night_builder'
  | 'loyal_craftsman'
  | 'cache_architect'
  | 'deep_reasoner'
  | 'marathon_debugger'
  | 'multi_host_engineer'
  | 'high_velocity_shipper'
  | 'polyglot_orchestrator'
  | 'steady_craftsman';

export interface DevProfileModifier {
  id: 'night_owl' | 'ssh_remote' | 'high_cache' | 'long_streak' | 'deep_focus';
  label: string;
  detail: string;
}

export interface DevProfileHighlight {
  id: string;
  label: string;
  value: string;
  detail: string;
}

export interface DevProfileDimension {
  id: string;
  label: string;
  axis_short_label: string;
  score_pct: number;
  value_label: string;
  detail: string;
  is_archetype_driver?: boolean;
  has_signal?: boolean;
}

export interface DevProfileCardData {
  status: DevProfileStatus;
  sample_progress: {
    requests: number;
    min_requests: number;
    active_days: number;
    min_active_days: number;
  };
  archetype_id: DevProfileArchetypeId;
  archetype_title: string;
  archetype_tagline: string;
  archetype_score: number;
  secondary_archetype_id: DevProfileArchetypeId | null;
  match_reasons: string[];
  modifiers: DevProfileModifier[];
  traits: string[];
  estimated_code_lines: number;
  estimated_doc_words: number;
  total_output_tokens?: number;
  highlights: DevProfileHighlight[];
  dimensions: DevProfileDimension[];
}

export interface InsightMetricPill {
  id?: string;
  label: string;
  value: string;
  detail: string;
}

export type InsightTakeawayKind = 'highlight' | 'benchmark' | 'tip';

export interface InsightTakeaway {
  id?: string;
  kind: InsightTakeawayKind;
  title: string;
  detail: string;
}

export interface InsightCard<TData = unknown> {
  id: InsightCardId;
  title: string;
  subtitle: string;
  headline_value: string;
  headline_unit: string;
  summary_line: string;
  badge?: string;
  metrics?: InsightMetricPill[];
  insights?: InsightTakeaway[];
  sub_takeaways?: Record<string, string>;
  sparkline: number[];
  narrative: string[];
  has_data: boolean;
  data: TData;
}

export interface InsightsReportMeta {
  range: InsightsRangePreset;
  start_date: string | null;
  end_date: string | null;
  actual_start_date: string | null;
  actual_end_date: string | null;
  covered_days: number;
  active_days: number;
  total_requests: number;
  total_tokens: number;
  total_output_tokens: number;
  total_usd: number;
  total_cache_saved_usd: number;
  priced_token_pct: number;
  unpriced_tokens: number;
  has_enterprise_vertex: boolean;
  has_consumer_account: boolean;
  timezone_offset_min: number;
  available_years: number[];
  generated_at: number;
  locale: InsightsLocale;
}

export type ReportDataAvailability = 'complete' | 'historical_only' | 'unavailable';

export interface InsightsReport {
  schema_version: 2;
  snapshot_id?: string;
  data_availability?: ReportDataAvailability;
  meta: InsightsReportMeta;
  filters: {
    selected_account_id: string;
    selected_environment_id: string;
    has_ssh_data: boolean;
  };
  environment_breakdown?: InsightsEnvironmentBreakdown;
  cards: {
    quota_value: InsightCard<QuotaValueCardData>;
    compute_value: InsightCard<ComputeValueCardData>;
    model_mix: InsightCard<ModelMixCardData>;
    cache_hit: InsightCard<CacheHitCardData>;
    coding_rhythm: InsightCard<CodingRhythmCardData>;
    token_velocity: InsightCard<TokenVelocityCardData>;
    session_depth: InsightCard<SessionDepthCardData>;
    dev_profile: InsightCard<DevProfileCardData>;
  };
  card_order: InsightCardId[];
  card_groups: InsightCardGroup[];
  /** Internal rollup attached by worker when includeScopeRollup=true; stripped by UsageStatsManager before public return. */
  _scope_rollup?: LedgerScopeRollup;
}

export const INSIGHT_CARD_ORDER: InsightCardId[] = [
  'quota_value',
  'compute_value',
  'model_mix',
  'cache_hit',
  'coding_rhythm',
  'token_velocity',
  'session_depth',
  'dev_profile',
];

export const QUOTA_VALUE_MIN_USED_PCT = 10;
export const QUOTA_VALUE_ROUGH_MAX_USED_PCT = 20;
export const CACHE_HIT_TARGET_PCT = 75;
export const CACHE_MODEL_MIN_REQUESTS = 5;
export const CACHE_BUCKET_MIN_REQUESTS = 3;
export const CACHE_TTL_GAP_SECONDS = 300;
export const MIN_VELOCITY_MODEL_SAMPLES = 3;
export const MAX_VALID_TTFT_SECONDS = 600;
export const DEV_PROFILE_MIN_REQUESTS = 15;
export const DEV_PROFILE_MIN_ACTIVE_DAYS = 3;
export const MODEL_MIX_TREND_SERIES_LIMIT = 4;

export const DEEP_THINKING_EFFORTS = new Set<ThinkingEffortLevel>(['high', 'xhigh', 'max']);
export const MEDIUM_THINKING_EFFORTS = new Set<ThinkingEffortLevel>(['medium', 'thinking']);
export const LIGHT_THINKING_EFFORTS = new Set<ThinkingEffortLevel>(['minimal', 'extra_low', 'low']);
export const LATE_NIGHT_HOURS = new Set<number>([23, 0, 1, 2, 3, 4]);
export const EARLY_BIRD_HOURS = new Set<number>([5, 6, 7]);

const CLAUDE_POOL_OPENAI_O_SERIES_RE = /(?:^|[^a-z0-9])o[134](?:$|[^a-z0-9])/;
const ORCHESTRATOR_META_RE = /(?:^|[^a-z0-9])(orchestrator|coordinator)(?:$|[^a-z0-9])/;
const GEMINI_VERSIONED_CODENAME_RE = /^gemini[-_\s]*[0-9]+(?:\.[0-9]+)?[-_\s]+([a-z0-9][a-z0-9-]*)$/;
const GENERIC_GEMINI_TIER_TOKENS = new Set([
  'pro', 'flash', 'ultra', 'nano', 'lite', 'default', 'exp', 'preview', 'trial',
  'high', 'low', 'medium', 'minimal', 'max', 'thinking',
]);

const wordTokenRegexCache = new Map<string, RegExp>();
const poolMatchMemoCache = new Map<string, boolean>();

function matchesWordBoundedToken(token: string, haystack: string): boolean {
  let re = wordTokenRegexCache.get(token);
  if (!re) {
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    re = new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`);
    if (wordTokenRegexCache.size >= 1024) {
      wordTokenRegexCache.clear();
    }
    wordTokenRegexCache.set(token, re);
  }
  return re.test(haystack);
}

function matchesStandalonePoolToken(poolKey: string, haystack: string, compactHaystack: string): boolean {
  const fk = poolKey.trim().toLowerCase();
  if (!fk) return false;
  if (matchesWordBoundedToken(fk, haystack)) return true;
  const spacedFk = fk.replace(/[-_]+/g, ' ');
  if (spacedFk !== fk && matchesWordBoundedToken(spacedFk, haystack)) return true;
  const match = fk.match(GEMINI_VERSIONED_CODENAME_RE);
  if (match?.[1]) {
    const codename = match[1].trim();
    const codenameTokens = codename.split(/[-\s]+/).filter(Boolean);
    if (
      codename.length >= 3 &&
      codenameTokens.length > 0 &&
      !codenameTokens.every(tok => GENERIC_GEMINI_TIER_TOKENS.has(tok))
    ) {
      if (matchesWordBoundedToken(codename, haystack)) return true;
      const spacedCode = codename.replace(/-/g, ' ');
      if (spacedCode !== codename && matchesWordBoundedToken(spacedCode, haystack)) return true;
    }
  }
  const compactFk = fk.replace(/[^a-z0-9]+/g, '');
  if (compactFk.length >= 3 && compactHaystack === compactFk) return true;
  return false;
}

/**
 * 与前端 QuotaEquivalenceCalculator / usage-cycles.ts 1:1 对齐的模型-配额池匹配器（带正则与结果缓存）。
 */
export function modelMatchesInsightQuotaPool(
  poolKey: string,
  modelName: string,
  hints?: { includedSubfamilies?: readonly string[]; excludedSubfamilies?: readonly string[] },
): boolean {
  const haystack = (modelName ?? '').toLowerCase();
  if (!haystack.trim()) return false;
  const fk = poolKey.trim().toLowerCase();
  const incKey = hints?.includedSubfamilies?.length ? hints.includedSubfamilies.join(',') : '';
  const excKey = hints?.excludedSubfamilies?.length ? hints.excludedSubfamilies.join(',') : '';
  const memoKey = `${fk}|${incKey}|${excKey}|${haystack}`;
  const cached = poolMatchMemoCache.get(memoKey);
  if (cached !== undefined) return cached;

  let matched: boolean;
  if (ORCHESTRATOR_META_RE.test(haystack)) {
    matched = false;
  } else if (!fk || fk === 'all') {
    matched = true;
  } else {
    const compactHaystack = haystack.replace(/[^a-z0-9]+/g, '');
    let decided: boolean | undefined;
    for (const sub of hints?.excludedSubfamilies ?? []) {
      if (matchesStandalonePoolToken(sub, haystack, compactHaystack)) {
        decided = false;
        break;
      }
    }
    if (decided === undefined) {
      for (const sub of hints?.includedSubfamilies ?? []) {
        if (matchesStandalonePoolToken(sub, haystack, compactHaystack)) {
          decided = true;
          break;
        }
      }
    }
    if (decided !== undefined) {
      matched = decided;
    } else if (fk === 'gemini') {
      matched =
        haystack.includes('gemini') &&
        !haystack.includes('argon') &&
        !haystack.includes('carbon') &&
        !haystack.includes('claude') &&
        !haystack.includes('gpt') &&
        !haystack.includes('openai');
    } else if (fk === 'claude') {
      matched =
        haystack.includes('claude') ||
        haystack.includes('sonnet') ||
        haystack.includes('opus') ||
        haystack.includes('haiku') ||
        haystack.includes('gpt') ||
        haystack.includes('openai') ||
        CLAUDE_POOL_OPENAI_O_SERIES_RE.test(haystack);
    } else {
      matched = matchesStandalonePoolToken(fk, haystack, compactHaystack);
    }
  }

  if (poolMatchMemoCache.size >= 4096) {
    poolMatchMemoCache.clear();
  }
  poolMatchMemoCache.set(memoKey, matched);
  return matched;
}

export interface EventCacheAndCostMetrics {
  cache_read_saved_usd: number;
  cache_read_premium_usd: number;
  cache_write_saved_usd: number;
  cache_write_premium_usd: number;
  cache_saved_usd: number;
  signed_cache_saved_usd?: number;
  input_usd: number;
  output_usd: number;
  cache_read_usd: number;
  cache_write_usd: number;
}

function resolveEffectivePriceForEvent(
  unitPrice: { input?: unknown; output?: unknown; cached?: unknown; cacheWrite?: unknown; contextTiers?: unknown } | null | undefined,
  promptTokens?: number,
): { inputRate: number; outputRate: number; cachedRate: number; writeRate: number } | null {
  if (!unitPrice || typeof unitPrice !== 'object') return null;
  let effective: any = unitPrice;
  if (Array.isArray(unitPrice.contextTiers) && unitPrice.contextTiers.length > 0 && typeof promptTokens === 'number' && promptTokens > 0) {
    effective = resolveContextTierPricing(unitPrice as ApiPricing, promptTokens);
  }
  const inputRate = typeof effective.input === 'number' && Number.isFinite(effective.input) ? effective.input : NaN;
  const outputRate = typeof effective.output === 'number' && Number.isFinite(effective.output) ? effective.output : 0;
  const cachedRate = typeof effective.cached === 'number' && Number.isFinite(effective.cached) ? effective.cached : NaN;
  const writeRate = typeof effective.cacheWrite === 'number' && Number.isFinite(effective.cacheWrite) ? effective.cacheWrite : inputRate;
  return { inputRate, outputRate, cachedRate, writeRate };
}

/**
 * 计算单条事件的四项美元成本解剖与缓存读取毛省/写入溢价（自动适配 >200K 长上下文阶梯价）。
 */
export function computeEventCacheMetrics(
  inputTokens: number,
  outputTokens: number,
  cachedTokens: number,
  cacheWriteTokens: number,
  unitPrice: { input?: unknown; output?: unknown; cached?: unknown; cacheWrite?: unknown; contextTiers?: unknown } | null | undefined,
  lockedUsd?: number | null,
): EventCacheAndCostMetrics {
  const promptTokens = Math.max(0, inputTokens) + Math.max(0, cachedTokens) + Math.max(0, cacheWriteTokens);
  const rates = resolveEffectivePriceForEvent(unitPrice, promptTokens);
  if (!rates || !Number.isFinite(rates.inputRate)) {
    return {
      cache_read_saved_usd: 0,
      cache_read_premium_usd: 0,
      cache_write_saved_usd: 0,
      cache_write_premium_usd: 0,
      cache_saved_usd: 0,
      input_usd: 0,
      output_usd: 0,
      cache_read_usd: 0,
      cache_write_usd: 0,
    };
  }
  const { inputRate, outputRate, cachedRate, writeRate } = rates;
  // D10 + B04-07: Separate signed cache read vs write differentials so read overhead never masquerades as write premium
  const signedReadSaved =
    Number.isFinite(cachedRate) && cachedTokens > 0
      ? (cachedTokens * (inputRate - cachedRate)) / 1_000_000
      : 0;
  const signedWriteSaved =
    cacheWriteTokens > 0 && Number.isFinite(writeRate)
      ? (cacheWriteTokens * (inputRate - writeRate)) / 1_000_000
      : 0;
  const rawInputUsd = Math.max(0, inputTokens) * Math.max(0, inputRate) / 1_000_000;
  const rawOutputUsd = Math.max(0, outputTokens) * Math.max(0, outputRate) / 1_000_000;
  const rawCacheReadUsd = Number.isFinite(cachedRate) ? Math.max(0, cachedTokens) * Math.max(0, cachedRate) / 1_000_000 : 0;
  const rawCacheWriteUsd = Number.isFinite(writeRate) ? Math.max(0, cacheWriteTokens) * Math.max(0, writeRate) / 1_000_000 : 0;
  const rawSum = rawInputUsd + rawOutputUsd + rawCacheReadUsd + rawCacheWriteUsd;
  const scale = typeof lockedUsd === 'number' && Number.isFinite(lockedUsd) && lockedUsd >= 0 && rawSum > 1e-12
    ? lockedUsd / rawSum
    : 1;
  const scaledReadSaved = Math.max(0, signedReadSaved) * scale;
  const scaledReadPremium = Math.max(0, -signedReadSaved) * scale;
  const scaledWriteSaved = Math.max(0, signedWriteSaved) * scale;
  const scaledWritePremium = Math.max(0, -signedWriteSaved) * scale;
  const signedNetSaved = (signedReadSaved + signedWriteSaved) * scale;
  return {
    cache_read_saved_usd: scaledReadSaved,
    cache_read_premium_usd: scaledReadPremium,
    cache_write_saved_usd: scaledWriteSaved,
    cache_write_premium_usd: scaledWritePremium,
    cache_saved_usd: Math.max(0, signedNetSaved),
    signed_cache_saved_usd: signedNetSaved,
    input_usd: rawInputUsd * scale,
    output_usd: rawOutputUsd * scale,
    cache_read_usd: rawCacheReadUsd * scale,
    cache_write_usd: rawCacheWriteUsd * scale,
  };
}

/**
 * 从锁定单价计算单条事件的保守缓存节省美元金额（扣除缓存写入溢价，下限为 0；支持长上下文阶梯价）。
 */
export function computeEventCacheSavedUsd(
  cachedTokens: number,
  cacheWriteTokens: number,
  unitPrice: { input?: unknown; cached?: unknown; cacheWrite?: unknown; contextTiers?: unknown } | null | undefined,
  promptTokens?: number,
): number {
  const effPrompt = promptTokens ?? Math.max(0, cachedTokens) + Math.max(0, cacheWriteTokens);
  const rates = resolveEffectivePriceForEvent(unitPrice, effPrompt);
  if (!rates || !Number.isFinite(rates.inputRate) || !Number.isFinite(rates.cachedRate) || cachedTokens <= 0) return 0;
  if (rates.inputRate <= rates.cachedRate) return 0;
  const grossSaved = (cachedTokens * (rates.inputRate - rates.cachedRate)) / 1_000_000;
  const writePremium =
    cacheWriteTokens > 0 && Number.isFinite(rates.writeRate) && rates.writeRate > rates.inputRate
      ? (cacheWriteTokens * (rates.writeRate - rates.inputRate)) / 1_000_000
      : 0;
  return Math.max(0, grossSaved - writePremium);
}

/**
 * 固定内存对数分段 TTFT 直方图：小样本 (<512) 保持精确数组，大样本自动无缝转入 238 桶 Uint32Array，零时间截断偏差。
 */
export class LogTtftHistogram {
  private static readonly EXACT_THRESHOLD = 512;
  // Segments: [0..2s @ 0.05s = 40], [2..10s @ 0.2s = 40], [10..60s @ 1s = 50], [60..600s @ 5s = 108] -> 238 buckets
  private static readonly BUCKET_COUNT = 238;

  private exact: number[] | null = [];
  private buckets: Uint32Array | null = null;
  private bucketMin: Float64Array | null = null;
  private bucketMax: Float64Array | null = null;
  private _count = 0;
  private _sum = 0;

  private static bucketIndexFor(sec: number): number {
    const clamped = Math.max(0, Math.min(MAX_VALID_TTFT_SECONDS, sec));
    if (clamped < 2) return Math.min(39, Math.floor(clamped / 0.05));
    if (clamped < 10) return 40 + Math.min(39, Math.floor((clamped - 2) / 0.2));
    if (clamped < 60) return 80 + Math.min(49, Math.floor((clamped - 10) / 1));
    return 130 + Math.min(107, Math.floor((clamped - 60) / 5));
  }

  private static bucketBounds(idx: number): [number, number] {
    if (idx < 40) return [idx * 0.05, (idx + 1) * 0.05];
    if (idx < 80) {
      const k = idx - 40;
      return [2 + k * 0.2, 2 + (k + 1) * 0.2];
    }
    if (idx < 130) {
      const k = idx - 80;
      return [10 + k, 10 + k + 1];
    }
    const k = idx - 130;
    return [60 + k * 5, Math.min(MAX_VALID_TTFT_SECONDS, 60 + (k + 1) * 5)];
  }

  public get count(): number {
    return this._count;
  }

  public get sum(): number {
    return this._sum;
  }

  public add(sec: number): void {
    if (!Number.isFinite(sec) || sec <= 0 || sec > MAX_VALID_TTFT_SECONDS) return;
    this._count += 1;
    this._sum += sec;
    if (this.exact !== null) {
      if (this.exact.length < LogTtftHistogram.EXACT_THRESHOLD) {
        this.exact.push(sec);
        return;
      }
      const arr = new Uint32Array(LogTtftHistogram.BUCKET_COUNT);
      const mins = new Float64Array(LogTtftHistogram.BUCKET_COUNT);
      const maxs = new Float64Array(LogTtftHistogram.BUCKET_COUNT);
      mins.fill(Number.POSITIVE_INFINITY);
      maxs.fill(Number.NEGATIVE_INFINITY);
      for (const v of this.exact) {
        const bi = LogTtftHistogram.bucketIndexFor(v);
        arr[bi]! += 1;
        if (v < mins[bi]!) mins[bi] = v;
        if (v > maxs[bi]!) maxs[bi] = v;
      }
      this.exact = null;
      this.buckets = arr;
      this.bucketMin = mins;
      this.bucketMax = maxs;
    }
    const bi = LogTtftHistogram.bucketIndexFor(sec);
    this.buckets![bi]! += 1;
    if (sec < this.bucketMin![bi]!) this.bucketMin![bi] = sec;
    if (sec > this.bucketMax![bi]!) this.bucketMax![bi] = sec;
  }

  public quantile(q: number): number | null {
    if (this._count === 0 || !Number.isFinite(q)) return null;
    const clampedQ = Math.max(0, Math.min(1, q));
    if (this.exact !== null) {
      const sorted = [...this.exact].sort((a, b) => a - b);
      if (sorted.length === 1) return sorted[0]!;
      const pos = clampedQ * (sorted.length - 1);
      const lo = Math.floor(pos);
      const hi = Math.ceil(pos);
      if (lo === hi) return sorted[lo]!;
      return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
    }
    // D15: Align histogram quantile rank definition with exact R-7 linear interpolation (pos = q * (N - 1))
    // and interpolate across inter-bucket gaps using observed adjacent bucket endpoints.
    const pos1 = 1 + clampedQ * (this._count - 1);
    let cum = 0;
    let prevMax: number | null = null;
    for (let i = 0; i < LogTtftHistogram.BUCKET_COUNT; i++) {
      const c = this.buckets![i]!;
      if (c === 0) continue;
      const bMin = this.bucketMin![i]!;
      const bMax = this.bucketMax![i]!;
      const [fallbackLo, fallbackHi] = LogTtftHistogram.bucketBounds(i);
      const lo = Number.isFinite(bMin) ? bMin : fallbackLo;
      const hi = Number.isFinite(bMax) ? bMax : fallbackHi;
      if (cum + c >= pos1) {
        if (pos1 < cum + 1 && prevMax !== null) {
          return prevMax + (lo - prevMax) * (pos1 - cum);
        }
        if (c <= 1 || lo >= hi) return lo;
        const frac = Math.max(0, Math.min(1, (pos1 - (cum + 1)) / (c - 1)));
        return lo + (hi - lo) * frac;
      }
      cum += c;
      prevMax = hi;
    }
    return prevMax ?? MAX_VALID_TTFT_SECONDS;
  }
}

export function resolveInsightsWindowBounds(
  range: InsightsRangePreset,
  nowMs: number,
): { startSec: number | null; endExclusiveSec: number; startDate: string | null; endDate: string } {
  const nowDate = new Date(nowMs);
  const endOfToday = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() + 1, 0, 0, 0, 0);
  const endExclusiveSec = Math.floor(endOfToday.getTime() / 1000);
  const endDate = formatLocalDate(new Date(nowMs));
  if (range === 'all') {
    return { startSec: null, endExclusiveSec, startDate: null, endDate };
  }
  const days = range === '30d' ? 30 : range === '90d' ? 90 : 365;
  const startDay = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - (days - 1), 0, 0, 0, 0);
  const startSec = Math.floor(startDay.getTime() / 1000);
  return { startSec, endExclusiveSec, startDate: formatLocalDate(startDay), endDate };
}

export function matchesInsightAccountFilter(
  accountId: string,
  accountEmailLower: string,
  filterAccountId: string,
  filterAccountEmailLower: string,
): boolean {
  if (filterAccountId === 'all' && !filterAccountEmailLower) return true;
  if (filterAccountId === 'unattributed') {
    return !accountId && !accountEmailLower;
  }
  const isEmailFormFilter = Boolean(filterAccountId && filterAccountId !== 'all' && filterAccountId.includes('@'));
  if (filterAccountId && filterAccountId !== 'all') {
    if (accountId && accountId === filterAccountId) {
      return true;
    }
    // D02: Explicit non-empty conflicting account_id must never be merged across accounts via shared email
    if (accountId && !isEmailFormFilter) {
      return false;
    }
  }
  const targetEmail = filterAccountEmailLower || (isEmailFormFilter ? filterAccountId.toLowerCase() : '');
  if (targetEmail && accountEmailLower && accountEmailLower === targetEmail) {
    return true;
  }
  return false;
}

export function matchesInsightEnvironmentFilter(
  envKind: 'local' | 'ssh',
  envId: string,
  filterEnvId: string,
): boolean {
  if (filterEnvId === 'all') return true;
  if (filterEnvId === 'local') return envKind === 'local';
  if (filterEnvId === 'ssh') return envKind === 'ssh';
  return envId === filterEnvId;
}

export function normalizeInsightBaseModel(rawModel: string): string {
  const raw = String(rawModel ?? '').trim();
  if (!raw) return CANONICAL_UNKNOWN_MODEL;
  const hydrated = resolveDatabaseModelFullName(raw, null);
  const stripped = hydrated.replace(THINKING_EFFORT_SUFFIX_RE, '').trim();
  return stripped || hydrated || raw;
}

export function resolveInsightThinkingEffort(
  rawEffort: string | undefined,
  rawModel: string,
): ThinkingEffortLevel | null {
  return normalizeThinkingEffort(rawEffort) ?? (rawModel ? extractThinkingEffort(rawModel) ?? null : null);
}

export function resolveSessionKey(
  ev: Pick<InsightEventSample, 'trajectory_id' | 'db_file' | 'source_id'>,
): string | null {
  return resolveCanonicalSessionBaseKey(ev);
}

/**
 * A04.1 + D16: 带账号与环境作用域的稳定会话键（结构化 null-byte 元组，优先稳定 account_id 且保原大小写，
 * 避免同账号历史 ID-only 与 ID+邮箱 事件分裂或分隔符碰撞）。
 */
export function resolveScopedSessionKey(
  ev: Pick<InsightEventSample, 'trajectory_id' | 'db_file' | 'source_id' | 'account_id' | 'account_email_lower' | 'env_kind' | 'env_id'>,
): string | null {
  const key = resolveCanonicalScopedSessionKey(ev);
  return key || null;
}

export function buildShortModelName(displayName: string): string {
  const clean = (displayName || '').trim();
  if (!clean) return '—';
  // Explicit collision-free rules for popular model families
  const claudeMatch = clean.match(/^Claude\s+((?:Sonnet|Opus|Haiku)\s+[0-9]+(?:\.[0-9]+)?(?:\s+[A-Za-z0-9-]+)?)/i);
  if (claudeMatch?.[1]) return claudeMatch[1].trim();
  const claudeVerFirst = clean.match(/^Claude\s+([0-9]+(?:\.[0-9]+)?\s+(?:Sonnet|Opus|Haiku))/i);
  if (claudeVerFirst?.[1]) return claudeVerFirst[1].trim();
  const geminiMatch = clean.match(/^Gemini[\s-]+([0-9]+(?:\.[0-9]+)?)[\s-]+([A-Za-z][A-Za-z0-9-]*)/i);
  if (geminiMatch?.[1] && geminiMatch?.[2]) {
    const version = geminiMatch[1];
    const variant = geminiMatch[2];
    const variantTokens = variant.toLowerCase().split(/[-_\s]+/).filter(Boolean);
    const isGenericTier = variantTokens.length > 0 && variantTokens.every(tok => GENERIC_GEMINI_TIER_TOKENS.has(tok));
    if (!isGenericTier) {
      return variant.charAt(0).toUpperCase() + variant.slice(1);
    }
    return `${version} ${variant}`;
  }
  const gptMatch = clean.match(/^(GPT-[0-9A-Za-z.]+)(?:\s+(Mini|Nano|Turbo|Pro|Codex))?/i);
  if (gptMatch?.[1]) {
    if (gptMatch[2] && gptMatch[2].toLowerCase() !== 'codex') {
      return `${gptMatch[1]} ${gptMatch[2]}`;
    }
    return gptMatch[1];
  }
  if (clean.length <= 14) return clean;
  const withoutVendor = clean.replace(/^(?:Claude|Gemini|Google|OpenAI|Anthropic)\s+/i, '').trim();
  if (withoutVendor && withoutVendor.length <= 14) return withoutVendor;
  const base = withoutVendor || clean;
  return base.length <= 14 ? base : `${base.slice(0, 13)}…`;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

interface LocalDateTimeParts {
  year: number;
  month: number;
  day: number;
  dow: number; // 0=Sun..6=Sat
  hour: number;
  dayKey: string;
  dayLabel: string;
  weekKey: string;
  weekLabel: string;
  monthKey: string;
  bucketStartMinute: number;
}

function createQuarterDateTimeResolver() {
    const cache = new Map<number, LocalDateTimeParts>();
    let lastMinuteBucket = -1;
    let lastMinuteResult: (LocalDateTimeParts & { minute: number }) | null = null;
    return (sec: number): LocalDateTimeParts & { minute: number } => {
      const mBucket = Math.floor(sec / 60);
      if (mBucket === lastMinuteBucket && lastMinuteResult !== null) {
        return lastMinuteResult;
      }
      const q = Math.floor(sec / 900);
      let base = cache.get(q);
      if (!base) {
        const qSec = q * 900;
        const d = new Date(qSec * 1000);
        const year = d.getFullYear();
        const month = d.getMonth() + 1;
        const day = d.getDate();
        const dow = d.getDay();
        const hour = d.getHours();
        const dayKey = `${year}-${pad2(month)}-${pad2(day)}`;
        const dayLabel = `${pad2(month)}-${pad2(day)}`;
        const diffToMon = (dow + 6) % 7;
        const monday = new Date(year, month - 1, day - diffToMon);
        const weekKey = `${monday.getFullYear()}-${pad2(monday.getMonth() + 1)}-${pad2(monday.getDate())}`;
        const weekLabel = `${pad2(monday.getMonth() + 1)}-${pad2(monday.getDate())}`;
        const monthKey = `${year}-${pad2(month)}`;
        base = {
          year,
          month,
          day,
          dow,
          hour,
          dayKey,
          dayLabel,
          weekKey,
          weekLabel,
          monthKey,
          bucketStartMinute: d.getMinutes(),
        };
        if (cache.size >= 32_768) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
        cache.set(q, base);
      }
      const offsetMin = Math.max(0, Math.min(14, Math.floor((sec - q * 900) / 60)));
      const res = { ...base, minute: (base.bucketStartMinute + offsetMin) % 60 };
      lastMinuteBucket = mBucket;
      lastMinuteResult = res;
      return res;
    };
}

function dayKeyFromSec(sec: number): { key: string; label: string } {
  const d = new Date(sec * 1000);
  const key = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  return { key, label: `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` };
}

function round2(n: number): number {
  const r = Math.round(n * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
}

function round1(n: number): number {
  const r = Math.round(n * 10) / 10;
  return Object.is(r, -0) ? 0 : r;
}

/**
 * Exact quantile from an integer frequency histogram (bit-for-bit identical to sorted linear interpolation, O(distinct_values) memory).
 */
function quantileFromHistogram(hist: Map<number, number>, q: number): number | null {
  let total = 0;
  for (const c of hist.values()) total += c;
  if (total === 0) return null;
  const entries = [...hist.entries()].sort((a, b) => a[0] - b[0]);
  if (total === 1) return entries[0]![0];
  const pos = Math.max(0, Math.min(1, q)) * (total - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  let acc = 0;
  let valLo = entries[entries.length - 1]![0];
  let valHi = valLo;
  let foundLo = false;
  for (const [val, cnt] of entries) {
    const nextAcc = acc + cnt;
    if (!foundLo && lo < nextAcc) {
      valLo = val;
      foundLo = true;
    }
    if (hi < nextAcc) {
      valHi = val;
      break;
    }
    acc = nextAcc;
  }
  if (lo === hi) return valLo;
  return valLo + (valHi - valLo) * (pos - lo);
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2)}B`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(Math.round(tokens));
}

export function formatTaskDurationCompact(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '—';
  if (seconds < 1) return '<1s';
  const rounded = Math.round(seconds);
  if (rounded < 60) return `${rounded}s`;
  const hours = Math.floor(rounded / 3600);
  const mins = Math.floor((rounded % 3600) / 60);
  const secs = rounded % 60;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function formatUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd === 0) return '$0.00';
  const sign = usd < 0 ? '-' : '';
  const abs = Math.abs(usd);
  if (abs < 0.01) return `${sign}< $0.01`;
  if (abs >= 1000) return `${sign}$${abs.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
  if (abs >= 100) return `${sign}$${abs.toFixed(1)}`;
  return `${sign}$${abs.toFixed(2)}`;
}

/**
 * D10: 确定性整数分最大余数闭合分配（仅向原始正值项分配余数分，不污染零值或未计价桶）。
 * 保证 sum(allocatedCents) === targetTotalCents，且配合 savedCents = grossCents - netCents
 * 同时实现横向守恒（net + saved === gross）与纵向可加（分桶之和 === 总额）。
 */
export function allocateClosedCents(
  entries: Array<{ key: string; rawUsd: number }>,
  targetTotalCents?: number,
): Map<string, number> {
  const positive = entries.filter(e => Number.isFinite(e.rawUsd) && e.rawUsd > 0);
  const out = new Map<string, number>();
  for (const e of entries) out.set(e.key, 0);
  if (positive.length === 0) return out;
  const rawSum = positive.reduce((s, e) => s + e.rawUsd, 0);
  const totalCents = targetTotalCents !== undefined ? Math.max(0, Math.round(targetTotalCents)) : Math.round(rawSum * 100);
  if (totalCents <= 0) return out;

  const items = positive.map(e => {
    const exact = e.rawUsd * 100;
    const floor = Math.floor(exact);
    return { key: e.key, floor, rem: exact - floor };
  });
  let diff = totalCents - items.reduce((s, it) => s + it.floor, 0);
  if (diff > 0) {
    const byRemDesc = [...items].sort((a, b) => b.rem - a.rem || a.key.localeCompare(b.key));
    let idx = 0;
    while (diff > 0 && byRemDesc.length > 0) {
      byRemDesc[idx % byRemDesc.length]!.floor += 1;
      diff -= 1;
      idx += 1;
    }
  } else if (diff < 0) {
    const byRemAsc = [...items].sort((a, b) => a.rem - b.rem || b.key.localeCompare(a.key));
    while (diff < 0) {
      const active = byRemAsc.filter(it => it.floor > 0);
      if (active.length === 0) break;
      const minFloor = active.reduce((m, it) => Math.min(m, it.floor), Infinity);
      const bulkStep = Math.min(minFloor, Math.floor(-diff / active.length));
      if (bulkStep > 0) {
        for (const it of active) {
          it.floor -= bulkStep;
        }
        diff += bulkStep * active.length;
      } else {
        for (const it of active) {
          if (diff >= 0) break;
          it.floor -= 1;
          diff += 1;
        }
      }
    }
  }
  for (const it of items) {
    out.set(it.key, it.floor);
  }
  return out;
}

const PUBLIC_CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const PUBLIC_EMAIL_LIKE_RE = /[^\s@]+@[^\s@]+/;
const PUBLIC_PATH_LIKE_RE = /\\|^[/~]|(?:^|[\s:("'])(?:\/(?:Users|home|root|var|tmp|etc|opt|Volumes|private|Applications)\b|~\/|file:\/\/|[A-Za-z]:[\\/])|(?:^|[\s:("'])[^\s/\\]+\/[^\s/\\]+/i;
const PUBLIC_PRIVATE_HOST_RE = /\bssh:[^\s]+|\.(?:local|internal|corp|lan|home|test|invalid|localhost)\b/i;
const PUBLIC_IPV4_RE = /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\d.])/;
const PUBLIC_IPV6_RE = /(?:^|[\s[\](:,@"'=])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,7}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?|:(?::[0-9a-f]{1,4}){1,7}|::)(?:$|[\s\]),"'/%])/i;

export function containsUnsafePublicPii(raw: string): boolean {
  if (!raw) return false;
  return (
    PUBLIC_CONTROL_CHAR_RE.test(raw) ||
    PUBLIC_EMAIL_LIKE_RE.test(raw) ||
    PUBLIC_PATH_LIKE_RE.test(raw) ||
    PUBLIC_PRIVATE_HOST_RE.test(raw) ||
    PUBLIC_IPV4_RE.test(raw) ||
    PUBLIC_IPV6_RE.test(raw)
  );
}

const RESERVED_MODEL_KEYS = new Set(['__other__', '__proto__', 'constructor', 'prototype']);

export function sanitizePublicModelId(baseModel: string): string {
  const clean = String(baseModel ?? '').trim();
  if (!clean || clean === CANONICAL_UNKNOWN_MODEL) return CANONICAL_UNKNOWN_MODEL;
  // D21 + B04-01: Escape reserved prototype keys and non-catalog / private model IDs so internal identifiers never leak publicly
  if (!containsUnsafePublicPii(clean) && !RESERVED_MODEL_KEYS.has(clean) && getTrustedPublicModelDisplayName(clean) !== null) {
    return clean;
  }
  return `redacted:${createHash('sha256').update(clean).digest('hex').slice(0, 12)}`;
}

export function sanitizePublicModelDisplayName(baseModel: string): string {
  const clean = String(baseModel ?? '').trim();
  if (!clean) return 'Custom Model';
  if (/^Custom Model(?:\s+\d+)?$/.test(clean)) return clean;
  const trusted = getTrustedPublicModelDisplayName(clean);
  if (trusted && !containsUnsafePublicPii(trusted)) return trusted;
  const canonicalDisplay = getCanonicalTrustedPublicDisplayValue(clean);
  if (canonicalDisplay && !containsUnsafePublicPii(canonicalDisplay)) return canonicalDisplay;
  return 'Custom Model';
}

export function createReportPublicModelLabelResolver(rawModels: Iterable<string>): (baseModel: string) => string {
  const customKeys = new Set<string>();
  for (const raw of rawModels) {
    const clean = String(raw ?? '').trim();
    if (!clean) continue;
    const trusted = getTrustedPublicModelDisplayName(clean);
    if (!trusted || containsUnsafePublicPii(trusted)) {
      customKeys.add(clean);
    }
  }
  const sortedCustom = [...customKeys].sort((a, b) => a.localeCompare(b));
  const customMap = new Map<string, string>();
  if (sortedCustom.length === 1) {
    customMap.set(sortedCustom[0]!, 'Custom Model');
  } else {
    sortedCustom.forEach((k, idx) => {
      customMap.set(k, `Custom Model ${idx + 1}`);
    });
  }
  return (baseModel: string): string => {
    const clean = String(baseModel ?? '').trim();
    if (!clean) return 'Custom Model';
    const trusted = getTrustedPublicModelDisplayName(clean);
    if (trusted && !containsUnsafePublicPii(trusted)) return trusted;
    return customMap.get(clean) ?? 'Custom Model';
  };
}

export function sanitizePublicPoolKey(raw: string): string {
  const clean = String(raw ?? '').trim();
  if (!clean) return 'unknown';
  if (!containsUnsafePublicPii(clean)) return clean;
  return `pool:${createHash('sha256').update(clean).digest('hex').slice(0, 12)}`;
}

export function sanitizePublicPoolDisplayName(raw: string, fallbackKey?: string): string {
  const clean = String(raw ?? '').trim();
  if (clean && !containsUnsafePublicPii(clean)) return clean;
  const fb = String(fallbackKey ?? '').trim();
  if (fb && !containsUnsafePublicPii(fb)) return fb;
  return 'Quota Pool';
}

export function sanitizePublicFilterAccountId(raw: string): string {
  const clean = String(raw ?? '').trim();
  if (!clean || clean === 'all' || clean === 'unattributed') return clean || 'all';
  if (!containsUnsafePublicPii(clean)) return clean;
  return `acct:${createHash('sha256').update(clean.toLowerCase()).digest('hex').slice(0, 12)}`;
}

export function sanitizePublicFilterEnvironmentId(raw: string): string {
  const clean = String(raw ?? '').trim();
  if (!clean || clean === 'all' || clean === 'local' || clean === 'ssh') return clean || 'all';
  // D03: Always hash concrete environment identifiers (e.g. ssh:<host>) in public report payloads
  return `env:${createHash('sha256').update(clean.toLowerCase()).digest('hex').slice(0, 12)}`;
}

function resolveDisplayModelName(baseModel: string): string {
  return sanitizePublicModelDisplayName(baseModel);
}

function isoDateToDayNum(iso: string): number {
  const parts = iso.split('-').map(Number);
  if (parts.length !== 3 || !parts.every(Number.isFinite)) return Number.NaN;
  return Math.floor(Date.UTC(parts[0]!, parts[1]! - 1, parts[2]!) / 86_400_000);
}

function prevIsoDate(iso: string): string {
  const parts = iso.split('-').map(Number);
  if (parts.length !== 3 || !parts.every(Number.isFinite)) return '';
  const d = new Date(Date.UTC(parts[0]!, parts[1]! - 1, parts[2]! - 1));
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function computeStreaks(
  dates: readonly string[],
  todayDate: string,
  allDatesForCurrent?: readonly string[],
): { longest: number; current: number; longestRange: StreakDateRange | null } {
  const normalizeSorted = (raw: readonly string[]): Array<{ date: string; num: number }> => {
    const seen = new Map<number, string>();
    for (const d of raw) {
      const n = isoDateToDayNum(d);
      if (Number.isFinite(n) && !seen.has(n)) seen.set(n, d);
    }
    return [...seen.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([num, date]) => ({ date, num }));
  };

  const inRange = normalizeSorted(dates);
  let longest = 0;
  let longestRange: StreakDateRange | null = null;
  if (inRange.length > 0) {
    longest = 1;
    let run = 1;
    let runStartIdx = 0;
    longestRange = { start: inRange[0]!.date, end: inRange[0]!.date, days: 1 };
    for (let i = 1; i < inRange.length; i++) {
      if (inRange[i]!.num === inRange[i - 1]!.num + 1) {
        run += 1;
        if (run >= longest) {
          longest = run;
          longestRange = { start: inRange[runStartIdx]!.date, end: inRange[i]!.date, days: run };
        }
      } else {
        run = 1;
        runStartIdx = i;
      }
    }
  }

  const todayNum = isoDateToDayNum(todayDate);
  const currentSource = allDatesForCurrent && allDatesForCurrent.length > 0
    ? normalizeSorted(allDatesForCurrent)
    : inRange;
  // Exclude future dates > todayNum to prevent clock-skew pollution
  const eligible = Number.isFinite(todayNum)
    ? currentSource.filter(item => item.num <= todayNum)
    : currentSource;

  let current = 0;
  if (eligible.length > 0 && Number.isFinite(todayNum)) {
    const lastNum = eligible[eligible.length - 1]!.num;
    const gap = todayNum - lastNum;
    if (gap >= 0 && gap <= 1) {
      current = 1;
      for (let i = eligible.length - 2; i >= 0; i--) {
        if (eligible[i]!.num === eligible[i + 1]!.num - 1) current += 1;
        else break;
      }
    }
  }
  return { longest, current, longestRange };
}

function downsampleSparkline(values: number[], maxPoints = 20): number[] {
  if (values.length <= maxPoints) return values.map(v => round2(v));
  const out: number[] = [];
  const step = values.length / maxPoints;
  for (let i = 0; i < maxPoints; i++) {
    const start = Math.floor(i * step);
    const end = Math.max(start + 1, Math.floor((i + 1) * step));
    let sum = 0;
    for (let j = start; j < end && j < values.length; j++) sum += values[j]!;
    out.push(round2(sum / Math.max(1, end - start)));
  }
  return out;
}

function formatHourWindow(hour: number): string {
  const next = (hour + 1) % 24;
  return `${pad2(hour)}:00–${pad2(next)}:00`;
}

function formatFlowWindow(startHour: number): string {
  const endHour = (startHour + 3) % 24;
  const endStr = endHour === 0 ? '24:00' : `${pad2(endHour)}:00`;
  return `${pad2(startHour)}:00–${endStr}`;
}

function normalizeSubscriptionTierLabel(raw: string): string {
  const clean = (raw || '').trim();
  if (!clean) return 'UNKNOWN';
  const upper = clean.toUpperCase();
  if (upper.includes('ULTRA')) return 'ULTRA';
  if (upper.includes('ENTERPRISE')) return 'ENTERPRISE';
  if (upper.includes('PRO') || upper.includes('PREMIUM')) return 'PRO';
  if (upper.includes('FREE') || upper.includes('STARTER') || upper.includes('TRIAL')) return 'FREE';
  if (containsUnsafePublicPii(clean)) return 'CUSTOM';
  return upper;
}

function anonymizeSnapshotKey(rawKey: string): string {
  return createHash('sha256').update(rawKey).digest('hex').slice(0, 16);
}

function windowPriority(w: QuotaCycleWindowKind): number {
  if (w === '5h') return 0;
  if (w === 'daily') return 1;
  return 2;
}

/** Largest Remainder Method closure so shares of a non-empty bucket sum to exactly 100.0% at 0.1% precision. */
function allocateClosedSharesTenths(entries: Array<{ key: string; value: number }>): Record<string, number> {
  // D21: Aggregate duplicate keys via Map and build null-prototype output so keys like __proto__ never drop or collide
  const merged = new Map<string, number>();
  let total = 0;
  for (const e of entries) {
    const v = Math.max(0, e.value);
    if (v <= 0) continue;
    merged.set(e.key, (merged.get(e.key) ?? 0) + v);
    total += v;
  }
  if (total <= 0) return Object.create(null) as Record<string, number>;
  const scaled = [...merged.entries()].map(([key, value]) => {
    const exact = (value / total) * 1000;
    const floor = Math.floor(exact);
    return { key, floor, rem: exact - floor };
  });
  let remainder = 1000 - scaled.reduce((acc, item) => acc + item.floor, 0);
  const byRem = [...scaled].sort((a, b) => b.rem - a.rem || a.key.localeCompare(b.key));
  for (let i = 0; i < byRem.length && remainder > 0; i++) {
    byRem[i]!.floor += 1;
    remainder -= 1;
  }
  const out = Object.create(null) as Record<string, number>;
  for (const item of scaled) {
    out[item.key] = item.floor / 10;
  }
  return out;
}

/** D21: Lock cached_share_pct to exact rounded hit_rate_pct while closing write + uncached to exactly 100.0%. */
function allocateClosedCacheBreakdownTenths(
  cached: number,
  cacheWrite: number,
  uncachedInput: number,
  prompt: number,
): { cachedPct: number; writePct: number; uncachedPct: number } {
  if (prompt <= 0) return { cachedPct: 0, writePct: 0, uncachedPct: 0 };
  const hitTenths = Math.max(0, Math.min(1000, Math.round((cached / prompt) * 1000)));
  const remTenths = Math.max(0, 1000 - hitTenths);
  const wVal = Math.max(0, cacheWrite);
  const uVal = Math.max(0, uncachedInput);
  const remTotal = wVal + uVal;
  if (remTenths === 0 || remTotal <= 0) {
    return { cachedPct: hitTenths / 10, writePct: 0, uncachedPct: remTenths / 10 };
  }
  const exactW = (wVal / remTotal) * remTenths;
  const exactU = (uVal / remTotal) * remTenths;
  let floorW = Math.floor(exactW);
  let floorU = Math.floor(exactU);
  let left = remTenths - floorW - floorU;
  const remW = exactW - floorW;
  const remU = exactU - floorU;
  while (left > 0) {
    if (remW >= remU) {
      floorW += 1;
    } else {
      floorU += 1;
    }
    left -= 1;
  }
  return {
    cachedPct: hitTenths / 10,
    writePct: floorW / 10,
    uncachedPct: floorU / 10,
  };
}

function ramp(val: number, low: number, high: number): number {
  return Math.max(0, Math.min(100, ((val - low) / Math.max(1e-6, high - low)) * 100));
}

interface ActiveCycleMatcher {
  snapshot: QuotaCycleSnapshotRow;
  accountId: string;
  accountEmailLower: string;
  accountScopeKey: string;
  poolUsd: number;
  poolCacheReadSavedUsd: number;
  poolCacheWritePremiumUsd: number;
  poolTokens: number;
  poolPricedTokens: number;
  poolInputTokens: number;
  poolCacheReadTokens: number;
  poolCacheWriteTokens: number;
  hasUnpriced: boolean;
  hasPriced: boolean;
}

interface InternalComputeBucket {
  key: string;
  label: string;
  usd: number;
  cacheReadSavedUsd: number;
  cacheWritePremiumUsd: number;
  tokens: number;
  pricedTokens: number;
  requests: number;
  pricedRequests: number;
}

interface InternalModelTotals {
  tokens: number;
  pricedTokens: number;
  pricedRequests: number;
  outputTokens: number;
  requests: number;
  promptRequests: number;
  usd: number;
  cached: number;
  cacheWrite: number;
  uncachedInput: number;
  prompt: number;
  sshTokens: number;
  nightRequests: number;
  effortDeep: number;
  effortMedium: number;
  effortLight: number;
  effortUntagged: number;
  speedTracker: WeightedSpeedTracker;
  ttftHist: LogTtftHistogram;
}

interface InternalSessionEvent {
  ts: number;
  gen: number;
  hasGen: boolean;
  sourceId: string;
  model: string;
  effort: ThinkingEffortLevel | null;
  promptTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
}

interface InternalTurnTask {
  turnIndex: number;
  activeSec: number;
  fallbackModelSec: number;
  llmSteps: number;
  toolCalls: number;
  tokens: number;
  usd: number;
  lastTs: number;
  modelTokens: Map<string, number>;
}

interface InternalSession {
  key: string;
  accountId: string;
  emailLower: string;
  envScope: string;
  baseKey: string;
  turns: number;
  tokens: number;
  usd: number;
  promptTokens: number;
  cachedTokens: number;
  firstTs: number;
  lastTs: number;
  envKind: 'local' | 'ssh';
  isWeekend: boolean;
  modelTokens: Map<string, number>;
  turnTasks?: Map<number, InternalTurnTask>;
  events: InternalSessionEvent[];
  eventsTruncated: boolean;
}

interface InternalDailyRow {
  date: string;
  requests: number;
  tokens: number;
  modelTokens: Map<string, number>;
}

interface InternalMonthlyEvo {
  month: string;
  tokens: number;
  requests: number;
  cached: number;
  prompt: number;
  deepEffortRequests: number;
  modelTokens: Map<string, number>;
}

const MAX_STORED_EVENTS_PER_SESSION = 8192;
const MAX_TOTAL_STORED_SESSION_EVENTS = 100_000;
const MAX_TOTAL_STORED_SESSION_EVENTS_SOFT_CAP = MAX_TOTAL_STORED_SESSION_EVENTS + 65_536;

interface IndexedMatcherBucket {
  matchers: ActiveCycleMatcher[];
  prefixMaxPeak: number[];
}

/**
 * 单趟流式洞察聚合器：可在 Worker 线程内以 O(buckets + sessions) 低内存完成超大账本聚合。
 */
export class InsightsAccumulator {
  private readonly range: InsightsRangePreset;
  private readonly nowMs: number;
  private readonly nowSec: number;
  private readonly asOfExclusiveSec: number;
  private readonly locale: InsightsLocale;
  private readonly startSec: number | null;
  private readonly endExclusiveSec: number;
  private readonly effectiveEndExclusiveSec: number;
  private readonly startDate: string | null;
  private readonly endDate: string;
  private readonly filterAccountId: string;
  private readonly filterAccountEmailLower: string;
  private readonly preferredQuotaAccountId: string;
  private readonly preferredQuotaAccountEmailLower: string;
  private readonly filterEnvId: string;
  private readonly granularity: 'day' | 'week' | 'month';
  private readonly trendGranularity: 'week' | 'month';
  private readonly resolveDateTime = createQuarterDateTimeResolver();
  private readonly baseModelCache = new Map<string, string>();
  private readonly thinkingEffortCache = new Map<string, ThinkingEffortLevel | null>();
  private readonly sessionGroupKeyCache = new Map<string, string>();
  private reportModelLabelResolver: (baseModel: string) => string = sanitizePublicModelDisplayName;

  /** Public wrapper exposing the 15-minute bucketed local date/time cache to AnnualReportAccumulator. */
  public resolveDateTimeParts(timestampSec: number): LocalDateTimeParts & { minute: number } {
    return this.resolveDateTime(timestampSec);
  }

  /** Instance-memoized session group key resolution (bounded to avoid O(N) memory on 1M-session ledgers). */
  public resolveCachedSessionGroupKey(ev: InsightEventSample): string {
    const rawCacheKey = `${ev.env_kind}\0${ev.env_id}\0${ev.trajectory_id ?? ''}\0${ev.source_id}\0${ev.db_file}`;
    const cached = this.sessionGroupKeyCache.get(rawCacheKey);
    if (cached !== undefined) return cached;
    const resolved = resolveCanonicalSessionGroupKey(ev);
    if (this.sessionGroupKeyCache.size < 4096) {
      this.sessionGroupKeyCache.set(rawCacheKey, resolved);
    }
    return resolved;
  }

  /** Instance-memoized base model normalization (typically <=30 distinct models per ledger). */
  public resolveCachedBaseModel(rawModel: string): string {
    const cached = this.baseModelCache.get(rawModel);
    if (cached !== undefined) return cached;
    const normalized = normalizeInsightBaseModel(rawModel);
    if (this.baseModelCache.size < 512) {
      this.baseModelCache.set(rawModel, normalized);
    }
    return normalized;
  }

  private resolveCachedThinkingEffort(rawEffort: string | undefined, rawModel: string): ThinkingEffortLevel | null {
    const key = rawEffort ? `${rawEffort}\0${rawModel}` : rawModel;
    const cached = this.thinkingEffortCache.get(key);
    if (cached !== undefined) return cached;
    const resolved = resolveInsightThinkingEffort(rawEffort, rawModel);
    if (this.thinkingEffortCache.size < 512) {
      this.thinkingEffortCache.set(key, resolved);
    }
    return resolved;
  }

  private readonly availableYears = new Set<number>();
  private hasAnySshData = false;
  private readonly allFilteredDates = new Set<string>();

  private totalRequests = 0;
  private promptRequests = 0;
  private totalTokens = 0;
  private totalInputTokens = 0;
  private totalOutputTokens = 0;
  private totalCachedTokens = 0;
  private totalCacheWriteTokens = 0;
  private totalUsd = 0;
  private totalCacheReadSavedUsd = 0;
  private totalCacheReadPremiumUsd = 0;
  private totalCacheWriteSavedUsd = 0;
  private totalCacheWritePremiumUsd = 0;
  private totalInputUsd = 0;
  private totalOutputUsd = 0;
  private totalCacheReadUsd = 0;
  private totalCacheWriteUsd = 0;
  private hasAnyCostBreakdown = false;

  private pricedRequests = 0;
  private unpricedRequests = 0;
  private pricedTokens = 0;
  private unpricedTokens = 0;
  private readonly unpricedModels = new Set<string>();

  private consumerTokens = 0;
  private enterpriseVertexTokens = 0;
  private consumerUsd = 0;
  private enterpriseVertexUsd = 0;

  private highCacheHitRequests = 0;
  private minTs = Infinity;
  private maxTs = 0;

  private readonly promptSizeCounts: Record<PromptSizeBucket['id'], { requests: number; tokens: number; cachedTokens: number }> = {
    le_32k: { requests: 0, tokens: 0, cachedTokens: 0 },
    '32k_100k': { requests: 0, tokens: 0, cachedTokens: 0 },
    '100k_200k': { requests: 0, tokens: 0, cachedTokens: 0 },
    gt_200k: { requests: 0, tokens: 0, cachedTokens: 0 },
  };

  private readonly computeBuckets = new Map<string, InternalComputeBucket>();
  private readonly dailyMap = new Map<string, InternalDailyRow>();
  private readonly monthlyEvolutionMap = new Map<string, InternalMonthlyEvo>();
  private readonly modelTotals = new Map<string, InternalModelTotals>();
  private readonly modelTrendBuckets = new Map<string, { label: string; total: number; requests: number; byModel: Map<string, number> }>();
  private readonly effortMap = new Map<string, { requests: number; tokens: number }>();
  private taggedEffortRequests = 0;
  private deepEffortRequests = 0;
  private mediumEffortRequests = 0;
  private lightEffortRequests = 0;
  private readonly cacheBuckets = new Map<string, { label: string; cached: number; cacheWrite: number; uncachedInput: number; prompt: number; requests: number; promptRequests: number }>();
  private readonly velocityBuckets = new Map<string, { label: string; speedTracker: WeightedSpeedTracker; ttftHist: LogTtftHistogram }>();

  private readonly hourlyRequests = new Array<number>(24).fill(0);
  private readonly hourlyTokens = new Array<number>(24).fill(0);
  private readonly weekdayHourlyRequests = new Array<number>(24).fill(0);
  private readonly weekendHourlyRequests = new Array<number>(24).fill(0);
  private readonly heatmapRequests: number[][] = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  private readonly heatmapTokens: number[][] = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));

  // Weekday vs weekend rich stats
  private readonly weekdayDates = new Set<string>();
  private readonly weekendDates = new Set<string>();
  private weekdayRequests = 0;
  private weekendRequests = 0;
  private weekdayDeepEffortRequests = 0;
  private weekendDeepEffortRequests = 0;
  private readonly weekdayModelTokens = new Map<string, number>();
  private readonly weekendModelTokens = new Map<string, number>();

  // Order-independent late-night (23:00-04:59) & early-bird (05:00-07:59) tracking
  private readonly dayHourMask = new Map<string, number>();
  private readonly dayLateDirectCandidates = new Map<string, { offsetMin: number; time: string; date: string; model: string }>();
  // D18: Retain both earliest (for early-bird) and latest (for late-night continuity) candidates in the 04:00 hour
  private readonly dayHour4Candidates = new Map<string, {
    latest: { offsetMin: number; minOfDay: number; time: string; date: string; model: string };
    earliest: { offsetMin: number; minOfDay: number; time: string; date: string; model: string };
  }>();
  private readonly dayEarlyMorningCandidates = new Map<string, { minOfDay: number; time: string; date: string; model: string }>();

  // Global velocity & TTFT
  private readonly globalSpeedTracker = new WeightedSpeedTracker();
  private readonly globalTtftHist = new LogTtftHistogram();
  private pairedWaitSampleCount = 0;
  private pairedTtftSeconds = 0;
  private pairedStreamingSeconds = 0;
  private readonly effortSpeed = {
    standard: { requests: 0, outputTokens: 0, speedTracker: new WeightedSpeedTracker(), ttftHist: new LogTtftHistogram() },
    deep: { requests: 0, outputTokens: 0, speedTracker: new WeightedSpeedTracker(), ttftHist: new LogTtftHistogram() },
  };
  private readonly timeSlots = Array.from({ length: 8 }, (_, idx) => ({
    slotIndex: idx,
    label: `${pad2(idx * 3)}–${pad2((idx + 1) * 3)}`,
    speedTracker: new WeightedSpeedTracker(),
    ttftHist: new LogTtftHistogram(),
    modelCounts: new Map<string, number>(),
  }));

  // Sessions & multi-host footprint
  private readonly sessions = new Map<string, InternalSession>();
  private readonly preWindowPromptSessionKeys: Set<string>;
  private totalStoredSessionEvents = 0;
  private readonly streamOrderedBySessionGroup: boolean = false;
  private currentSessionGroupKey: string | null = null;
  // P1-02: Deterministic lexical eviction watermark for non-grouped streaming mode
  private evictedSessionBoundaryKey: string | null = null;
  // P0-05: Streaming reduced session aggregates (O(1) memory even for 1M+ distinct sessions)
  private trackedSessionsCount = 0;
  private trackedRequestsCount = 0;
  private trackedTokensCount = 0;
  private wdSessionCount = 0;
  private wdSessionTurnsSum = 0;
  private weSessionCount = 0;
  private weSessionTurnsSum = 0;
  private multiModelSessionsCount = 0;
  private truncatedLongSessionsCount = 0;
  private effortEscalationsCount = 0;
  private totalHandoffsCount = 0;
  private readonly handoffCounts = new Map<string, { from: string; to: string; count: number }>();
  private warmPromptSum = 0;
  private warmCachedSum = 0;
  private coldStartRequestsCount = 0;
  private orderedPromptRequestsCount = 0;
  private ttlExpiryEventsCount = 0;
  private readonly sessionBucketAgg = {
    short: { sessions: 0, tokens: 0, prompt: 0, cached: 0 },
    medium: { sessions: 0, tokens: 0, prompt: 0, cached: 0 },
    long: { sessions: 0, tokens: 0, prompt: 0, cached: 0 },
    deep: { sessions: 0, tokens: 0, prompt: 0, cached: 0 },
  };
  private readonly allTurnsHist = new Map<number, number>();
  private readonly localTurnsHist = new Map<number, number>();
  private readonly sshTurnsHist = new Map<number, number>();
  private localSessionsCount = 0;
  private localSessionsTurnsSum = 0;
  private sshSessionsCount = 0;
  private sshSessionsTurnsSum = 0;
  private readonly modelSessionStats = new Map<string, {
    sessions: number;
    turnsSum: number;
    tokensSum: number;
    deepSessions: number;
    turnsHist: Map<number, number>;
  }>();
  private readonly topSessionCandidates: Array<SessionDepthTopSession & { _sortKey: string }> = [];
  private readonly topTaskCandidates: Array<SessionDepthTopTask & { _sortKey: string }> = [];
  private trackedTasksCount = 0;
  private readonly emailToAccountIds = new Map<string, Set<string>>();
  private untrackedSessionRequests = 0;
  private localTokens = 0;
  private sshTokens = 0;
  private localRequests = 0;
  private sshRequests = 0;
  private readonly sshHostIds = new Set<string>();
  private readonly sshModelTokens = new Map<string, number>();
  private readonly hasPreloadedEnvTotals: boolean = false;
  private readonly includeEnvironmentTotals: boolean = false;
  private readonly envWindowTotals = new Map<string, InsightsEnvironmentTotal>();

  // Quota cycle matchers (bucketed by account + sorted by cycle_start_sec with prefix-max peak for O(E log S))
  private readonly quotaEmailToIds = new Map<string, Set<string>>();
  private readonly quotaIdToEmails = new Map<string, Set<string>>();
  private readonly quotaIdentityConflictEmails = new Set<string>();
  private readonly quotaIdentityConflictIds = new Set<string>();
  private cycleMatchers: ActiveCycleMatcher[] = [];
  private readonly matchersByEmail = new Map<string, IndexedMatcherBucket>();
  private readonly matchersByAccountId = new Map<string, IndexedMatcherBucket>();
  private readonly hasIncompleteIdentitySnapshots: boolean = false;
  private readonly incompleteMatchers: ActiveCycleMatcher[] = [];
  private readonly deferredQuotaEvents: Array<{
    timestamp: number;
    timestamp_kind?: 'start' | 'end';
    model: string;
    account_id: string;
    account_email_lower: string;
    streaming_duration_seconds: number | null;
    total_tokens: number;
    input_tokens: number;
    cached_tokens: number;
    cache_write_tokens: number;
    priced: boolean;
    usd: number;
    readSaved: number;
    writePremium: number;
  }> = [];
  private minCycleStartSec = Infinity;
  private maxCyclePeakSec = 0;
  private totalSnapshotCount = 0;
  private filteredLowSampleCount = 0;
  private readonly hasPreloadedQuotaCounts: boolean = false;

  constructor(
    options: InsightsQueryOptions = {},
    snapshots: readonly QuotaCycleSnapshotRow[] = [],
    preloadedMeta?: InsightsPreloadedMeta,
  ) {
    this.range = options.range ?? '90d';
    this.nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) && options.nowMs > 0
      ? options.nowMs
      : Date.now();
    this.nowSec = Math.floor(this.nowMs / 1000);
    this.asOfExclusiveSec = this.nowSec + 1;
    this.locale = options.locale ?? getActiveLocale();
    const bounds = resolveInsightsWindowBounds(this.range, this.nowMs);
    this.startSec = bounds.startSec;
    this.endExclusiveSec = bounds.endExclusiveSec;
    this.effectiveEndExclusiveSec = Math.min(this.endExclusiveSec, this.asOfExclusiveSec);
    this.startDate = bounds.startDate;
    this.endDate = bounds.endDate;
    this.filterAccountId = (options.accountId ?? 'all').trim() || 'all';
    this.filterAccountEmailLower = (options.accountEmail ?? '').trim().toLowerCase();
    this.preferredQuotaAccountId = (options.preferredQuotaAccountId ?? '').trim();
    this.preferredQuotaAccountEmailLower = (options.preferredQuotaAccountEmail ?? '').trim().toLowerCase();
    this.filterEnvId = (options.environmentId ?? 'all').trim() || 'all';
    this.includeEnvironmentTotals = options.includeEnvironmentTotals === true;
    this.granularity = this.range === '30d' ? 'day' : this.range === '90d' ? 'week' : 'month';
    this.trendGranularity = this.range === '30d' || this.range === '90d' ? 'week' : 'month';

    if (preloadedMeta?.availableYears) {
      for (const y of preloadedMeta.availableYears) {
        if (Number.isInteger(y) && y >= 2020 && y <= 2100) this.availableYears.add(y);
      }
    }
    if (preloadedMeta?.hasAnySshData) {
      this.hasAnySshData = true;
    }
    if (preloadedMeta?.environmentTotals) {
      this.hasPreloadedEnvTotals = true;
      for (const row of preloadedMeta.environmentTotals) {
        const kind: 'local' | 'ssh' = row.kind === 'ssh' ? 'ssh' : 'local';
        const rawId = typeof row.id === 'string' ? row.id.trim() : '';
        const id = kind === 'local' ? 'local' : rawId;
        if (!id) continue;
        const tokens = Math.max(0, Number(row.total_tokens) || 0);
        const reqs = Math.max(0, Number(row.request_count) || 0);
        const existing = this.envWindowTotals.get(id);
        if (existing) {
          existing.total_tokens += tokens;
          existing.request_count += reqs;
        } else {
          this.envWindowTotals.set(id, { id, kind, total_tokens: tokens, request_count: reqs });
        }
        if (kind === 'ssh') this.hasAnySshData = true;
      }
    }
    if (preloadedMeta?.priorActiveDates) {
      for (const d of preloadedMeta.priorActiveDates) {
        if (d) this.allFilteredDates.add(d);
      }
    }
    if (
      preloadedMeta?.takePreWindowSessionKeysOwnership &&
      preloadedMeta.preWindowPromptSessionKeys instanceof Set
    ) {
      this.preWindowPromptSessionKeys = preloadedMeta.preWindowPromptSessionKeys;
    } else {
      this.preWindowPromptSessionKeys = new Set<string>();
      if (preloadedMeta?.preWindowPromptSessionKeys) {
        for (const sk of preloadedMeta.preWindowPromptSessionKeys) {
          if (sk) this.preWindowPromptSessionKeys.add(sk);
        }
      }
    }
    if (preloadedMeta?.accountIdentityPairs) {
      for (const [aid, aem] of preloadedMeta.accountIdentityPairs) {
        this.observeQuotaIdentityPair(aid, aem);
        const cleanId = typeof aid === 'string' ? aid.trim() : '';
        const cleanEm = typeof aem === 'string' ? aem.trim().toLowerCase() : '';
        if (cleanId && cleanEm) {
          let set = this.emailToAccountIds.get(cleanEm);
          if (!set) {
            set = new Set();
            this.emailToAccountIds.set(cleanEm, set);
          }
          set.add(cleanId);
        }
      }
    }
    this.streamOrderedBySessionGroup = preloadedMeta?.streamOrderedBySessionGroup === true;
    if (
      this.filterAccountId !== 'all' &&
      this.filterAccountId !== 'unattributed' &&
      !this.filterAccountId.includes('@') &&
      this.filterAccountEmailLower
    ) {
      this.observeQuotaIdentityPair(this.filterAccountId, this.filterAccountEmailLower);
    }
    if (preloadedMeta?.quotaSnapshotCounts) {
      this.hasPreloadedQuotaCounts = true;
      this.totalSnapshotCount = Math.max(0, preloadedMeta.quotaSnapshotCounts.totalSnapshotCount);
      this.filteredLowSampleCount = Math.max(0, preloadedMeta.quotaSnapshotCounts.filteredLowSampleCount);
    }

    // Deduplicate adjacent bucket-boundary fragment snapshots (same account + pool + window within 600s/1800s)
    const filteredSnaps: QuotaCycleSnapshotRow[] = [];
    for (const snap of snapshots) {
      if (!matchesInsightAccountFilter(snap.account_id, snap.account_email_lower, this.filterAccountId, this.filterAccountEmailLower)) {
        continue;
      }
      // Note: official quota pools are account-global across local + SSH; never drop snapshots by env filter
      if (snap.cycle_reset_sec <= snap.cycle_start_sec) continue;
      if (
        !Number.isFinite(snap.min_remaining_pct) || snap.min_remaining_pct < 0 || snap.min_remaining_pct > 100 ||
        !Number.isFinite(snap.max_used_pct) || snap.max_used_pct < 0 || snap.max_used_pct > 100 ||
        Math.abs((snap.min_remaining_pct + snap.max_used_pct) - 100) > 0.15
      ) {
        continue;
      }
      if (snap.peak_observed_at > snap.cycle_reset_sec + 60 || snap.peak_observed_at < snap.cycle_start_sec - 180) {
        continue;
      }
      // D06: Exclude snapshots whose observed peak or first observation occurred at or after the report as-of cutoff
      if (snap.first_observed_at >= this.effectiveEndExclusiveSec || snap.peak_observed_at >= this.effectiveEndExclusiveSec) {
        continue;
      }
      // D08: Half-open window [startSec, effectiveEndExclusiveSec) excludes cycles that already reset exactly at startSec
      if (this.startSec !== null && snap.cycle_reset_sec <= this.startSec) continue;
      if (snap.cycle_start_sec >= this.effectiveEndExclusiveSec) continue;
      this.observeQuotaIdentityPair(snap.account_id, snap.account_email_lower);
      filteredSnaps.push(snap);
    }

    const dedupedSnaps = this.mergeAdjacentFragmentSnapshots(filteredSnaps);
    let incompleteIdentity = false;
    for (const snap of dedupedSnaps) {
      if (!this.hasPreloadedQuotaCounts) {
        this.totalSnapshotCount += 1;
      }
      if (snap.max_used_pct < QUOTA_VALUE_MIN_USED_PCT) {
        if (!this.hasPreloadedQuotaCounts) {
          this.filteredLowSampleCount += 1;
        }
        continue;
      }
      const resolved = this.resolveCanonicalQuotaAccount(snap.account_id, snap.account_email_lower);
      const matcher: ActiveCycleMatcher = {
        snapshot: snap,
        accountId: resolved.canonicalId,
        accountEmailLower: resolved.canonicalEmail,
        accountScopeKey: resolved.scopeKey,
        poolUsd: 0,
        poolCacheReadSavedUsd: 0,
        poolCacheWritePremiumUsd: 0,
        poolTokens: 0,
        poolPricedTokens: 0,
        poolInputTokens: 0,
        poolCacheReadTokens: 0,
        poolCacheWriteTokens: 0,
        hasUnpriced: false,
        hasPriced: false,
      };
      if (!resolved.canonicalId || !resolved.canonicalEmail) {
        // D23: When event_index already preloaded complete identity pairs up to asOfExclusiveSec,
        // streaming events cannot uncover new 1:1 mappings, so avoid buffering into deferredQuotaEvents.
        if (!preloadedMeta?.accountIdentityPairsComplete) {
          incompleteIdentity = true;
          this.incompleteMatchers.push(matcher);
        }
      }
      this.cycleMatchers.push(matcher);
      if (snap.cycle_start_sec < this.minCycleStartSec) this.minCycleStartSec = snap.cycle_start_sec;
      if (snap.peak_observed_at > this.maxCyclePeakSec) this.maxCyclePeakSec = snap.peak_observed_at;
    }
    this.hasIncompleteIdentitySnapshots = incompleteIdentity;
    this.rebuildQuotaMatcherIndexes();
  }

  private observeQuotaIdentityPair(rawAccId: string, rawAccEmail: string): void {
    const accId = (rawAccId || '').trim();
    const accEmail = (rawAccEmail || '').trim().toLowerCase();
    if (!accId || !accEmail) return;
    let ids = this.quotaEmailToIds.get(accEmail);
    if (!ids) {
      ids = new Set<string>();
      this.quotaEmailToIds.set(accEmail, ids);
    }
    ids.add(accId);
    if (ids.size > 1) this.quotaIdentityConflictEmails.add(accEmail);

    let emails = this.quotaIdToEmails.get(accId);
    if (!emails) {
      emails = new Set<string>();
      this.quotaIdToEmails.set(accId, emails);
    }
    emails.add(accEmail);
    if (emails.size > 1) this.quotaIdentityConflictIds.add(accId);
  }

  private resolveCanonicalQuotaAccount(rawAccId: string, rawAccEmail: string): {
    canonicalId: string;
    canonicalEmail: string;
    scopeKey: string;
  } {
    let canonicalId = (rawAccId || '').trim();
    let canonicalEmail = (rawAccEmail || '').trim().toLowerCase();
    if (!canonicalId && canonicalEmail && !this.quotaIdentityConflictEmails.has(canonicalEmail)) {
      const ids = this.quotaEmailToIds.get(canonicalEmail);
      if (ids && ids.size === 1) {
        const [onlyId] = ids;
        if (onlyId && !this.quotaIdentityConflictIds.has(onlyId)) {
          canonicalId = onlyId;
        }
      }
    }
    if (canonicalId && !canonicalEmail && !this.quotaIdentityConflictIds.has(canonicalId)) {
      const emails = this.quotaIdToEmails.get(canonicalId);
      if (emails && emails.size === 1) {
        const [onlyEmail] = emails;
        if (onlyEmail && !this.quotaIdentityConflictEmails.has(onlyEmail)) {
          canonicalEmail = onlyEmail;
        }
      }
    }
    // E03: Match resolveScopedSessionKey priority (account_id first, then email) so ID-only and ID+email rows unify
    const scopeKey = canonicalId ? `id:${canonicalId}` : canonicalEmail ? `email:${canonicalEmail}` : 'anon';
    return { canonicalId, canonicalEmail, scopeKey };
  }

  private rebuildQuotaMatcherIndexes(): void {
    this.matchersByEmail.clear();
    this.matchersByAccountId.clear();
    const rawByEmail = new Map<string, ActiveCycleMatcher[]>();
    const rawById = new Map<string, ActiveCycleMatcher[]>();
    for (const matcher of this.cycleMatchers) {
      // D02: Do not index matchers by a conflicting email (shared across multiple distinct non-empty account IDs)
      if (matcher.accountEmailLower && !this.quotaIdentityConflictEmails.has(matcher.accountEmailLower)) {
        const list = rawByEmail.get(matcher.accountEmailLower) ?? [];
        list.push(matcher);
        rawByEmail.set(matcher.accountEmailLower, list);
      }
      if (matcher.accountId) {
        const list = rawById.get(matcher.accountId) ?? [];
        list.push(matcher);
        rawById.set(matcher.accountId, list);
      }
    }
    // D23: Sort per-account matchers by cycle_start_sec ASC and build prefixMaxPeak for O(log S) lookup + early break
    const buildBucket = (list: ActiveCycleMatcher[]): IndexedMatcherBucket => {
      list.sort((a, b) => a.snapshot.cycle_start_sec - b.snapshot.cycle_start_sec || a.snapshot.cycle_reset_sec - b.snapshot.cycle_reset_sec);
      const prefixMaxPeak = new Array<number>(list.length);
      let runningMax = Number.NEGATIVE_INFINITY;
      for (let i = 0; i < list.length; i++) {
        const p = list[i]!.snapshot.peak_observed_at;
        if (p > runningMax) runningMax = p;
        prefixMaxPeak[i] = runningMax;
      }
      return { matchers: list, prefixMaxPeak };
    };
    for (const [k, list] of rawByEmail.entries()) {
      this.matchersByEmail.set(k, buildBucket(list));
    }
    for (const [k, list] of rawById.entries()) {
      this.matchersByAccountId.set(k, buildBucket(list));
    }
  }

  private mergeAdjacentFragmentSnapshots(snaps: QuotaCycleSnapshotRow[]): QuotaCycleSnapshotRow[] {
    if (snaps.length <= 1) return snaps;
    const sorted = [...snaps].sort((a, b) => a.cycle_reset_sec - b.cycle_reset_sec);
    const out: QuotaCycleSnapshotRow[] = [];
    for (const snap of sorted) {
      const gapThreshold = snap.window_kind === '5h' ? 600 : 1800;
      const scopeA = this.resolveCanonicalQuotaAccount(snap.account_id, snap.account_email_lower).scopeKey;
      let merged = false;
      for (let i = out.length - 1; i >= 0; i--) {
        const prev = out[i]!;
        if (snap.cycle_reset_sec - prev.cycle_reset_sec > gapThreshold) break;
        const scopeB = this.resolveCanonicalQuotaAccount(prev.account_id, prev.account_email_lower).scopeKey;
        if (
          scopeA === scopeB &&
          prev.pool_key === snap.pool_key &&
          prev.window_kind === snap.window_kind &&
          snap.cycle_start_sec < prev.cycle_reset_sec &&
          Math.abs(snap.cycle_start_sec - prev.cycle_start_sec) <= gapThreshold * 2
        ) {
          const preferNewPeak = snap.max_used_pct > prev.max_used_pct ||
            (snap.max_used_pct === prev.max_used_pct && snap.last_observed_at >= prev.last_observed_at);
          // D08: Keep lifecycle window (cycle_reset_sec / latest_remaining_pct) from the latest credible observation,
          // independent of which fragment recorded the peak consumption.
          const useNewLifecycle = snap.last_observed_at > prev.last_observed_at ||
            (snap.last_observed_at === prev.last_observed_at && snap.cycle_reset_sec >= prev.cycle_reset_sec);
          const lifecycle = useNewLifecycle ? snap : prev;
          out[i] = {
            ...(preferNewPeak ? snap : prev),
            account_id: (preferNewPeak ? snap.account_id : prev.account_id) || prev.account_id || snap.account_id,
            account_email: (preferNewPeak ? snap.account_email : prev.account_email) || prev.account_email || snap.account_email,
            account_email_lower: (preferNewPeak ? snap.account_email_lower : prev.account_email_lower) || prev.account_email_lower || snap.account_email_lower,
            cycle_start_sec: Math.min(prev.cycle_start_sec, snap.cycle_start_sec),
            cycle_reset_sec: Math.max(lifecycle.cycle_reset_sec, Math.min(prev.cycle_reset_sec, snap.cycle_reset_sec)),
            latest_remaining_pct: lifecycle.latest_remaining_pct,
            first_observed_at: Math.min(prev.first_observed_at, snap.first_observed_at),
            last_observed_at: Math.max(prev.last_observed_at, snap.last_observed_at),
            peak_observed_at: snap.min_remaining_pct < prev.min_remaining_pct
              ? snap.peak_observed_at
              : prev.min_remaining_pct < snap.min_remaining_pct
                ? prev.peak_observed_at
                : Math.max(prev.peak_observed_at, snap.peak_observed_at),
            min_remaining_pct: Math.min(prev.min_remaining_pct, snap.min_remaining_pct),
            max_used_pct: Math.max(prev.max_used_pct, snap.max_used_pct),
            observation_count: prev.observation_count + snap.observation_count,
          };
          merged = true;
          break;
        }
      }
      if (!merged) out.push(snap);
    }
    return out;
  }

  private attributeEventToQuotaMatchers(ev: {
    timestamp: number;
    timestamp_kind?: 'start' | 'end';
    model: string;
    account_id: string;
    account_email_lower: string;
    streaming_duration_seconds: number | null;
    total_tokens: number;
    input_tokens: number;
    cached_tokens: number;
    cache_write_tokens: number;
    priced: boolean;
    usd: number;
    readSaved: number;
    writePremium: number;
  }): void {
    const resolved = this.resolveCanonicalQuotaAccount(ev.account_id, ev.account_email_lower);
    const emailCandidates = resolved.canonicalEmail ? this.matchersByEmail.get(resolved.canonicalEmail) : undefined;
    const idCandidates = resolved.canonicalId ? this.matchersByAccountId.get(resolved.canonicalId) : undefined;
    const seenMatchers = emailCandidates && idCandidates ? new Set<ActiveCycleMatcher>() : null;
    // P0-08: Both local scanner (`ChatStartMetadata.started_at`) and SSH (`chatStartMetadata.createdAt/startTime`)
    // record request START timestamps by default. Only subtract streaming duration when the timestamp is proven
    // to come from an end-time fallback (`timestamp_kind === 'end'`).
    const reqStartSec =
      ev.timestamp_kind === 'end' &&
      typeof ev.streaming_duration_seconds === 'number' &&
      Number.isFinite(ev.streaming_duration_seconds) &&
      ev.streaming_duration_seconds > 0
        ? ev.timestamp - Math.min(ev.streaming_duration_seconds, 120)
        : ev.timestamp;
    type CandidateChoice = {
      matcher: ActiveCycleMatcher;
      strictInWindow: boolean;
      distToWindow: number;
    };
    const bestByPoolWindow = new Map<string, CandidateChoice>();

    const inspectList = (bucket: IndexedMatcherBucket | undefined) => {
      if (!bucket || bucket.matchers.length === 0) return;
      const { matchers, prefixMaxPeak } = bucket;
      // D23: Binary search rightmost matcher where cycle_start_sec - 60 <= ev.timestamp, then scan backward until prefixMaxPeak < reqStartSec
      let lo = 0;
      let hi = matchers.length - 1;
      let right = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (matchers[mid]!.snapshot.cycle_start_sec - 60 <= ev.timestamp) {
          right = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      for (let i = right; i >= 0; i--) {
        if (prefixMaxPeak[i]! < reqStartSec) break;
        const matcher = matchers[i]!;
        if (seenMatchers) {
          if (seenMatchers.has(matcher)) continue;
          seenMatchers.add(matcher);
        }
        // D02: Never cross-attribute events when explicit account IDs conflict or email identity is ambiguous
        if (matcher.accountId && resolved.canonicalId) {
          if (matcher.accountId !== resolved.canonicalId) continue;
        } else if (matcher.accountScopeKey !== resolved.scopeKey) {
          if (
            !matcher.accountEmailLower ||
            !resolved.canonicalEmail ||
            matcher.accountEmailLower !== resolved.canonicalEmail ||
            this.quotaIdentityConflictEmails.has(resolved.canonicalEmail)
          ) {
            continue;
          }
        }
        const snap = matcher.snapshot;
        if (ev.timestamp < snap.cycle_start_sec - 60 || reqStartSec > snap.peak_observed_at) continue;
        // Exclude events strictly past cycle_reset_sec (half-open boundary belongs to next cycle)
        if (ev.timestamp > snap.cycle_reset_sec) continue;
        if (
          !modelMatchesInsightQuotaPool(snap.pool_key, ev.model, {
            includedSubfamilies: snap.included_subfamilies,
            excludedSubfamilies: snap.excluded_subfamilies,
          })
        ) {
          continue;
        }
        const strictInWindow = ev.timestamp >= snap.cycle_start_sec && ev.timestamp < snap.cycle_reset_sec;
        // If an event lands exactly on cycle_reset_sec with no streaming duration, it does not strictly belong to the ended cycle
        const distToWindow = strictInWindow
          ? 0
          : ev.timestamp < snap.cycle_start_sec
            ? (snap.cycle_start_sec - ev.timestamp)
            : (ev.timestamp - snap.cycle_reset_sec) + 1;
        // Reject exact reset-boundary events when there is no streaming overlap before reset
        if (!strictInWindow && ev.timestamp >= snap.cycle_reset_sec && reqStartSec >= snap.cycle_reset_sec) {
          continue;
        }
        const groupKey = `${matcher.accountScopeKey}\0${snap.pool_key}\0${snap.window_kind}`;
        const prev = bestByPoolWindow.get(groupKey);
        const candidate: CandidateChoice = { matcher, strictInWindow, distToWindow };
        if (!prev) {
          bestByPoolWindow.set(groupKey, candidate);
        } else {
          const better =
            (candidate.strictInWindow && !prev.strictInWindow) ||
            (candidate.strictInWindow === prev.strictInWindow && (
              candidate.distToWindow < prev.distToWindow ||
              (candidate.distToWindow === prev.distToWindow && (
                snap.cycle_start_sec > prev.matcher.snapshot.cycle_start_sec ||
                (snap.cycle_start_sec === prev.matcher.snapshot.cycle_start_sec &&
                  snap.snapshot_key.localeCompare(prev.matcher.snapshot.snapshot_key) < 0)
              ))
            ));
          if (better) {
            bestByPoolWindow.set(groupKey, candidate);
          }
        }
      }
    };
    inspectList(emailCandidates);
    inspectList(idCandidates);

    for (const { matcher } of bestByPoolWindow.values()) {
      matcher.poolTokens += ev.total_tokens;
      matcher.poolInputTokens += ev.input_tokens;
      matcher.poolCacheReadTokens += ev.cached_tokens;
      matcher.poolCacheWriteTokens += ev.cache_write_tokens;
      if (ev.priced) {
        matcher.poolUsd += ev.usd;
        matcher.poolPricedTokens += ev.total_tokens;
        matcher.poolCacheReadSavedUsd += ev.readSaved;
        matcher.poolCacheWritePremiumUsd += ev.writePremium;
        matcher.hasPriced = true;
      } else {
        matcher.hasUnpriced = true;
      }
    }
  }

  private finalizeDeferredQuotaAttribution(): void {
    if (!this.hasIncompleteIdentitySnapshots || this.cycleMatchers.length === 0) return;
    // Re-merge fragment snapshots using full 1:1 identity pairs learned across the event stream
    const reMergedSnaps = this.mergeAdjacentFragmentSnapshots(this.cycleMatchers.map(m => m.snapshot));
    const mergedDropCount = this.cycleMatchers.length - reMergedSnaps.length;
    if (!this.hasPreloadedQuotaCounts && mergedDropCount > 0) {
      this.totalSnapshotCount = Math.max(0, this.totalSnapshotCount - mergedDropCount);
    }
    this.cycleMatchers = reMergedSnaps.map(snap => {
      const resolved = this.resolveCanonicalQuotaAccount(snap.account_id, snap.account_email_lower);
      return {
        snapshot: snap,
        accountId: resolved.canonicalId,
        accountEmailLower: resolved.canonicalEmail,
        accountScopeKey: resolved.scopeKey,
        poolUsd: 0,
        poolCacheReadSavedUsd: 0,
        poolCacheWritePremiumUsd: 0,
        poolTokens: 0,
        poolPricedTokens: 0,
        poolInputTokens: 0,
        poolCacheReadTokens: 0,
        poolCacheWriteTokens: 0,
        hasUnpriced: false,
        hasPriced: false,
      };
    });
    this.rebuildQuotaMatcherIndexes();
    for (const deferred of this.deferredQuotaEvents) {
      this.attributeEventToQuotaMatchers(deferred);
    }
    this.deferredQuotaEvents.length = 0;
  }

  public getMinCycleStartSec(): number | null {
    return Number.isFinite(this.minCycleStartSec) ? this.minCycleStartSec : null;
  }

  public hasActiveCycleMatchers(): boolean {
    return this.cycleMatchers.length > 0;
  }

  /** E09: Seed pre-window (22:00-23:59) hour bitmask without counting toward in-window metrics. */
  public seedPriorNightHourMask(timestampSec: number): void {
    if (!Number.isFinite(timestampSec) || timestampSec <= 0 || timestampSec >= this.asOfExclusiveSec) return;
    const dt = this.resolveDateTime(timestampSec);
    this.dayHourMask.set(dt.dayKey, (this.dayHourMask.get(dt.dayKey) ?? 0) | (1 << dt.hour));
  }

  public addEvent(ev: InsightEventSample): void {
    if (!Number.isFinite(ev.timestamp) || ev.timestamp <= 0 || ev.timestamp >= this.asOfExclusiveSec) return;
    const dt = this.resolveDateTime(ev.timestamp);

    if (this.hasIncompleteIdentitySnapshots) {
      this.observeQuotaIdentityPair(ev.account_id, ev.account_email_lower);
    }

    const evReadSaved = ev.cache_read_saved_usd !== undefined ? ev.cache_read_saved_usd : ev.cache_saved_usd;
    const evReadPremium = ev.cache_read_premium_usd !== undefined ? ev.cache_read_premium_usd : 0;
    const evWriteSaved = ev.cache_write_saved_usd !== undefined ? ev.cache_write_saved_usd : 0;
    const evWritePremium = ev.cache_write_premium_usd !== undefined ? ev.cache_write_premium_usd : 0;

    // 1. Feed bucketed quota cycle matchers (cycle_start_sec may precede range start by up to 7d)
    // D15 + E03: Within the same (canonical account, pool_key, window_kind), attribute each event to AT MOST ONE cycle
    // using half-open [cycle_start_sec, cycle_reset_sec) priority before tolerance-band fallback.
    if (
      this.cycleMatchers.length > 0 &&
      ev.timestamp >= this.minCycleStartSec - 60 &&
      ev.timestamp <= this.maxCyclePeakSec + 120
    ) {
      const quotaPayload = {
        timestamp: ev.timestamp,
        ...(ev.timestamp_kind ? { timestamp_kind: ev.timestamp_kind } : {}),
        model: ev.model,
        account_id: ev.account_id,
        account_email_lower: ev.account_email_lower,
        streaming_duration_seconds: ev.streaming_duration_seconds,
        total_tokens: ev.total_tokens,
        input_tokens: ev.input_tokens,
        cached_tokens: ev.cached_tokens,
        cache_write_tokens: ev.cache_write_tokens,
        priced: ev.priced,
        usd: ev.usd,
        readSaved: evReadSaved,
        writePremium: evWritePremium,
      };
      if (this.hasIncompleteIdentitySnapshots) {
        // D23: Only buffer events that could plausibly match an incomplete-identity snapshot (avoid O(N) buffering of unrelated accounts)
        const evId = ev.account_id.trim();
        const evEm = ev.account_email_lower.trim().toLowerCase();
        const mayMatchIncomplete = this.incompleteMatchers.some(m => {
          const snap = m.snapshot;
          if (ev.timestamp < snap.cycle_start_sec - 60 || ev.timestamp > snap.cycle_reset_sec) return false;
          if (m.accountId && evId && m.accountId !== evId) return false;
          if (m.accountEmailLower && evEm && m.accountEmailLower !== evEm) return false;
          return true;
        });
        if (mayMatchIncomplete) {
          this.deferredQuotaEvents.push(quotaPayload);
        } else {
          this.attributeEventToQuotaMatchers(quotaPayload);
        }
      } else {
        this.attributeEventToQuotaMatchers(quotaPayload);
      }
    }

    if (!matchesInsightAccountFilter(ev.account_id, ev.account_email_lower, this.filterAccountId, this.filterAccountEmailLower)) return;
    // E01: Track account-level SSH availability BEFORE environment filter so switching to 'local' never self-locks the env menu
    if (ev.env_kind === 'ssh') {
      this.hasAnySshData = true;
    }
    if (
      !this.hasPreloadedEnvTotals &&
      (this.startSec === null || ev.timestamp >= this.startSec) &&
      ev.timestamp < this.effectiveEndExclusiveSec
    ) {
      const envKind: 'local' | 'ssh' = ev.env_kind === 'ssh' ? 'ssh' : 'local';
      const envId = envKind === 'local' ? 'local' : (ev.env_id || '').trim();
      if (envId) {
        const existing = this.envWindowTotals.get(envId);
        const tok = Math.max(0, Number(ev.total_tokens) || 0);
        if (existing) {
          existing.total_tokens += tok;
          existing.request_count += 1;
        } else {
          this.envWindowTotals.set(envId, { id: envId, kind: envKind, total_tokens: tok, request_count: 1 });
        }
      }
    }
    if (!matchesInsightEnvironmentFilter(ev.env_kind, ev.env_id, this.filterEnvId)) return;
    if (dt.year >= 2020 && dt.year <= 2100) {
      this.availableYears.add(dt.year);
    }

    // Record all active dates for this account/env before window cutoff so current_streak is never truncated by 30d/90d
    this.allFilteredDates.add(dt.dayKey);

    if (this.startSec !== null && ev.timestamp < this.startSec) {
      // E09: Preserve previous-night 22:00-23:59 continuity bitmask for day-1 04:00-04:59 late-night detection
      if (ev.timestamp >= this.startSec - 7200) {
        this.dayHourMask.set(dt.dayKey, (this.dayHourMask.get(dt.dayKey) ?? 0) | (1 << dt.hour));
      }
      // D14: Record pre-window prompt-bearing sessions (within the same account+env filter) so continuation
      // prompts inside the window are counted as warm rather than cold starts.
      const prePromptTokens = ev.input_tokens + ev.cached_tokens + ev.cache_write_tokens;
      if (prePromptTokens > 0) {
        const preSk = resolveScopedSessionKey(ev);
        if (preSk) this.preWindowPromptSessionKeys.add(preSk);
      }
      return;
    }
    if (ev.timestamp >= this.effectiveEndExclusiveSec) return;

    const baseModel = this.resolveCachedBaseModel(ev.model);
    const effort = this.resolveCachedThinkingEffort(ev.thinking_effort, ev.model);
    const isDeepEffort = effort !== null && DEEP_THINKING_EFFORTS.has(effort);

    this.totalRequests += 1;
    this.totalTokens += ev.total_tokens;
    this.totalInputTokens += ev.input_tokens;
    this.totalOutputTokens += ev.output_tokens;
    this.totalCachedTokens += ev.cached_tokens;
    this.totalCacheWriteTokens += ev.cache_write_tokens;
    if (ev.priced) {
      this.pricedRequests += 1;
      this.pricedTokens += ev.total_tokens;
      this.totalUsd += ev.usd;
      this.totalCacheReadSavedUsd += evReadSaved;
      this.totalCacheReadPremiumUsd += evReadPremium;
      this.totalCacheWriteSavedUsd += evWriteSaved;
      this.totalCacheWritePremiumUsd += evWritePremium;
      if (
        ev.input_usd !== undefined ||
        ev.output_usd !== undefined ||
        ev.cache_read_usd !== undefined ||
        ev.cache_write_usd !== undefined
      ) {
        this.hasAnyCostBreakdown = true;
        this.totalInputUsd += ev.input_usd ?? 0;
        this.totalOutputUsd += ev.output_usd ?? 0;
        this.totalCacheReadUsd += ev.cache_read_usd ?? 0;
        this.totalCacheWriteUsd += ev.cache_write_usd ?? 0;
      }
    } else {
      this.unpricedRequests += 1;
      this.unpricedTokens += ev.total_tokens;
      this.unpricedModels.add(baseModel);
    }

    if (ev.account_type === 'consumer') {
      this.consumerTokens += ev.total_tokens;
      if (ev.priced) this.consumerUsd += ev.usd;
    } else if (ev.account_type === 'enterprise_vertex') {
      this.enterpriseVertexTokens += ev.total_tokens;
      if (ev.priced) this.enterpriseVertexUsd += ev.usd;
    }

    if (ev.timestamp < this.minTs) this.minTs = ev.timestamp;
    if (ev.timestamp > this.maxTs) this.maxTs = ev.timestamp;

    const promptTokens = ev.input_tokens + ev.cached_tokens + ev.cache_write_tokens;
    if (promptTokens > 0) {
      this.promptRequests += 1;
      if ((ev.cached_tokens / promptTokens) * 100 >= CACHE_HIT_TARGET_PCT) {
        this.highCacheHitRequests += 1;
      }
      const pBucketKey: PromptSizeBucket['id'] =
        promptTokens <= 32_000
          ? 'le_32k'
          : promptTokens <= 100_000
            ? '32k_100k'
            : promptTokens <= 200_000
              ? '100k_200k'
              : 'gt_200k';
      this.promptSizeCounts[pBucketKey].requests += 1;
      this.promptSizeCounts[pBucketKey].tokens += promptTokens;
      this.promptSizeCounts[pBucketKey].cachedTokens += ev.cached_tokens;
    }

    const bucketKey = this.granularity === 'day'
      ? dt.dayKey
      : this.granularity === 'week'
        ? dt.weekKey
        : dt.monthKey;
    const bucketLabel = this.granularity === 'day'
      ? dt.dayLabel
      : this.granularity === 'week'
        ? dt.weekLabel
        : dt.monthKey;

    let cb = this.computeBuckets.get(bucketKey);
    if (!cb) {
      cb = {
        key: bucketKey,
        label: bucketLabel,
        usd: 0,
        cacheReadSavedUsd: 0,
        cacheWritePremiumUsd: 0,
        tokens: 0,
        pricedTokens: 0,
        requests: 0,
        pricedRequests: 0,
      };
      this.computeBuckets.set(bucketKey, cb);
    }
    if (ev.priced) {
      cb.usd += ev.usd;
      cb.cacheReadSavedUsd += evReadSaved;
      cb.cacheWritePremiumUsd += evWritePremium;
      cb.pricedTokens += ev.total_tokens;
      cb.pricedRequests += 1;
    }
    cb.tokens += ev.total_tokens;
    cb.requests += 1;

    let cacheB = this.cacheBuckets.get(bucketKey);
    if (!cacheB) {
      cacheB = { label: bucketLabel, cached: 0, cacheWrite: 0, uncachedInput: 0, prompt: 0, requests: 0, promptRequests: 0 };
      this.cacheBuckets.set(bucketKey, cacheB);
    }
    cacheB.cached += ev.cached_tokens;
    cacheB.cacheWrite += ev.cache_write_tokens;
    cacheB.uncachedInput += ev.input_tokens;
    cacheB.prompt += promptTokens;
    cacheB.requests += 1;
    if (promptTokens > 0) cacheB.promptRequests += 1;

    // Daily rhythm & 7x24 heatmap
    let dayRow = this.dailyMap.get(dt.dayKey);
    if (!dayRow) {
      dayRow = { date: dt.dayKey, requests: 0, tokens: 0, modelTokens: new Map() };
      this.dailyMap.set(dt.dayKey, dayRow);
    }
    dayRow.requests += 1;
    dayRow.tokens += ev.total_tokens;
    dayRow.modelTokens.set(baseModel, (dayRow.modelTokens.get(baseModel) ?? 0) + ev.total_tokens);

    // Monthly evolution
    let moEvo = this.monthlyEvolutionMap.get(dt.monthKey);
    if (!moEvo) {
      moEvo = { month: dt.monthKey, tokens: 0, requests: 0, cached: 0, prompt: 0, deepEffortRequests: 0, modelTokens: new Map() };
      this.monthlyEvolutionMap.set(dt.monthKey, moEvo);
    }
    moEvo.tokens += ev.total_tokens;
    moEvo.requests += 1;
    moEvo.cached += ev.cached_tokens;
    moEvo.prompt += promptTokens;
    if (isDeepEffort) moEvo.deepEffortRequests += 1;
    moEvo.modelTokens.set(baseModel, (moEvo.modelTokens.get(baseModel) ?? 0) + ev.total_tokens);

    const hour = dt.hour;
    const dow = dt.dow;
    const isWeekend = dow === 0 || dow === 6;
    this.hourlyRequests[hour]! += 1;
    this.hourlyTokens[hour]! += ev.total_tokens;
    this.heatmapRequests[dow]![hour]! += 1;
    this.heatmapTokens[dow]![hour]! += ev.total_tokens;

    if (isWeekend) {
      this.weekendDates.add(dt.dayKey);
      this.weekendRequests += 1;
      this.weekendHourlyRequests[hour]! += 1;
      if (isDeepEffort) this.weekendDeepEffortRequests += 1;
      this.weekendModelTokens.set(baseModel, (this.weekendModelTokens.get(baseModel) ?? 0) + ev.total_tokens);
    } else {
      this.weekdayDates.add(dt.dayKey);
      this.weekdayRequests += 1;
      this.weekdayHourlyRequests[hour]! += 1;
      if (isDeepEffort) this.weekdayDeepEffortRequests += 1;
      this.weekdayModelTokens.set(baseModel, (this.weekdayModelTokens.get(baseModel) ?? 0) + ev.total_tokens);
    }

    // Order-independent bitmask for late-night (23:00-04:59) & early-bird (05:00-07:59)
    this.dayHourMask.set(dt.dayKey, (this.dayHourMask.get(dt.dayKey) ?? 0) | (1 << hour));
    if (hour === 23 || (hour >= 0 && hour <= 3)) {
      const offsetMin = ((hour - 5 + 24) % 24) * 60 + dt.minute;
      const prev = this.dayLateDirectCandidates.get(dt.dayKey);
      if (!prev || offsetMin > prev.offsetMin || (offsetMin === prev.offsetMin && baseModel.localeCompare(prev.model) < 0)) {
        this.dayLateDirectCandidates.set(dt.dayKey, { offsetMin, time: `${pad2(hour)}:${pad2(dt.minute)}`, date: dt.dayKey, model: baseModel });
      }
    } else if (hour === 4) {
      const offsetMin = ((hour - 5 + 24) % 24) * 60 + dt.minute;
      const minOfDay = hour * 60 + dt.minute;
      const prev = this.dayHour4Candidates.get(dt.dayKey);
      if (!prev) {
        const entry = { offsetMin, minOfDay, time: `${pad2(hour)}:${pad2(dt.minute)}`, date: dt.dayKey, model: baseModel };
        this.dayHour4Candidates.set(dt.dayKey, { latest: entry, earliest: entry });
      } else {
        const needLatest = offsetMin > prev.latest.offsetMin || (offsetMin === prev.latest.offsetMin && baseModel.localeCompare(prev.latest.model) < 0);
        const needEarliest = minOfDay < prev.earliest.minOfDay || (minOfDay === prev.earliest.minOfDay && baseModel.localeCompare(prev.earliest.model) < 0);
        if (needLatest || needEarliest) {
          const entry = { offsetMin, minOfDay, time: `${pad2(hour)}:${pad2(dt.minute)}`, date: dt.dayKey, model: baseModel };
          if (needLatest) prev.latest = entry;
          if (needEarliest) prev.earliest = entry;
        }
      }
    } else if (EARLY_BIRD_HOURS.has(hour)) {
      const minOfDay = hour * 60 + dt.minute;
      const prev = this.dayEarlyMorningCandidates.get(dt.dayKey);
      if (!prev || minOfDay < prev.minOfDay || (minOfDay === prev.minOfDay && baseModel.localeCompare(prev.model) < 0)) {
        this.dayEarlyMorningCandidates.set(dt.dayKey, { minOfDay, time: `${pad2(hour)}:${pad2(dt.minute)}`, date: dt.dayKey, model: baseModel });
      }
    }

    // Model totals & effort
    let mRow = this.modelTotals.get(baseModel);
    if (!mRow) {
      mRow = {
        tokens: 0,
        pricedTokens: 0,
        pricedRequests: 0,
        outputTokens: 0,
        requests: 0,
        promptRequests: 0,
        usd: 0,
        cached: 0,
        cacheWrite: 0,
        uncachedInput: 0,
        prompt: 0,
        sshTokens: 0,
        nightRequests: 0,
        effortDeep: 0,
        effortMedium: 0,
        effortLight: 0,
        effortUntagged: 0,
        speedTracker: new WeightedSpeedTracker(),
        ttftHist: new LogTtftHistogram(),
      };
      this.modelTotals.set(baseModel, mRow);
    }
    mRow.tokens += ev.total_tokens;
    if (ev.priced) {
      mRow.pricedTokens += ev.total_tokens;
      mRow.pricedRequests += 1;
    }
    mRow.outputTokens += ev.output_tokens;
    mRow.requests += 1;
    if (promptTokens > 0) mRow.promptRequests += 1;
    if (ev.priced) mRow.usd += ev.usd;
    mRow.cached += ev.cached_tokens;
    mRow.cacheWrite += ev.cache_write_tokens;
    mRow.uncachedInput += ev.input_tokens;
    mRow.prompt += promptTokens;
    if (ev.env_kind === 'ssh') mRow.sshTokens += ev.total_tokens;
    if (LATE_NIGHT_HOURS.has(hour)) mRow.nightRequests += 1;

    const trendKey = this.trendGranularity === 'week' ? dt.weekKey : dt.monthKey;
    const trendLabel = this.trendGranularity === 'week' ? dt.weekLabel : dt.monthKey;
    let tBucket = this.modelTrendBuckets.get(trendKey);
    if (!tBucket) {
      tBucket = { label: trendLabel, total: 0, requests: 0, byModel: new Map() };
      this.modelTrendBuckets.set(trendKey, tBucket);
    }
    tBucket.total += ev.total_tokens;
    tBucket.requests += 1;
    tBucket.byModel.set(baseModel, (tBucket.byModel.get(baseModel) ?? 0) + ev.total_tokens);

    const effortKey = effort ?? 'default';
    let eRow = this.effortMap.get(effortKey);
    if (!eRow) {
      eRow = { requests: 0, tokens: 0 };
      this.effortMap.set(effortKey, eRow);
    }
    eRow.requests += 1;
    eRow.tokens += ev.total_tokens;

    if (effort !== null) {
      this.taggedEffortRequests += 1;
      if (DEEP_THINKING_EFFORTS.has(effort)) {
        this.deepEffortRequests += 1;
        mRow.effortDeep += 1;
      } else if (MEDIUM_THINKING_EFFORTS.has(effort)) {
        this.mediumEffortRequests += 1;
        mRow.effortMedium += 1;
      } else {
        this.lightEffortRequests += 1;
        mRow.effortLight += 1;
      }
    } else {
      mRow.effortUntagged += 1;
    }

    // Velocity & TTFT aligned 100% to src/usage-speed.ts
    const speedInput = {
      output_tokens: ev.output_tokens,
      streaming_duration_seconds: ev.streaming_duration_seconds ?? undefined,
    };
    const validSpeed = computeEventOutputTps(speedInput) !== null;
    const validTtft =
      typeof ev.ttft_seconds === 'number' &&
      Number.isFinite(ev.ttft_seconds) &&
      ev.ttft_seconds > 0 &&
      ev.ttft_seconds <= MAX_VALID_TTFT_SECONDS;

    const effortGroup = isDeepEffort ? this.effortSpeed.deep : this.effortSpeed.standard;
    effortGroup.requests += 1;
    effortGroup.outputTokens += ev.output_tokens;

    if (validSpeed || validTtft) {
      let vBucket = this.velocityBuckets.get(bucketKey);
      if (!vBucket) {
        vBucket = { label: bucketLabel, speedTracker: new WeightedSpeedTracker(), ttftHist: new LogTtftHistogram() };
        this.velocityBuckets.set(bucketKey, vBucket);
      }
      const slot = this.timeSlots[Math.floor(hour / 3)]!;
      slot.modelCounts.set(baseModel, (slot.modelCounts.get(baseModel) ?? 0) + 1);
      if (validSpeed) {
        this.globalSpeedTracker.add(speedInput);
        mRow.speedTracker.add(speedInput);
        vBucket.speedTracker.add(speedInput);
        effortGroup.speedTracker.add(speedInput);
        slot.speedTracker.add(speedInput);
      }
      if (validTtft) {
        const ttft = ev.ttft_seconds!;
        this.globalTtftHist.add(ttft);
        mRow.ttftHist.add(ttft);
        vBucket.ttftHist.add(ttft);
        effortGroup.ttftHist.add(ttft);
        slot.ttftHist.add(ttft);
      }
      if (validSpeed && validTtft) {
        this.pairedWaitSampleCount += 1;
        this.pairedTtftSeconds += ev.ttft_seconds!;
        this.pairedStreamingSeconds += ev.streaming_duration_seconds!;
      }
    }

    // Track unambiguous email -> account_id mapping for D16 session identity reconciliation
    const rawEvAccId = typeof ev.account_id === 'string' ? ev.account_id.trim() : '';
    const rawEvEmail = typeof ev.account_email_lower === 'string' ? ev.account_email_lower.trim().toLowerCase() : '';
    if (rawEvAccId && rawEvEmail) {
      let idSet = this.emailToAccountIds.get(rawEvEmail);
      if (!idSet) {
        idSet = new Set();
        this.emailToAccountIds.set(rawEvEmail, idSet);
      }
      idSet.add(rawEvAccId);
    }

    // Session depth & multi-host footprint (strict account+env scoped key, zero cross-account collision)
    const groupKey = this.resolveCachedSessionGroupKey(ev);
    if (groupKey) {
      const nulIdx = groupKey.indexOf('\0');
      const envScope = nulIdx >= 0 ? groupKey.slice(0, nulIdx) : (ev.env_kind === 'ssh' ? `ssh:${(ev.env_id || 'remote').trim()}` : 'local');
      const baseSessionKey = nulIdx >= 0 ? groupKey.slice(nulIdx + 1) : groupKey;
      const accScope = rawEvAccId
        ? `id:${rawEvAccId}`
        : rawEvEmail
          ? `email:${rawEvEmail}`
          : 'anon';
      const sessionKey = `${accScope}\0${groupKey}`;
      if (this.streamOrderedBySessionGroup) {
        if (this.currentSessionGroupKey !== null && groupKey !== this.currentSessionGroupKey) {
          this.flushActiveSessions();
        }
        this.currentSessionGroupKey = groupKey;
      }
      let sess = this.sessions.get(sessionKey);
      if (!sess) {
        const initiallyTruncated =
          !this.streamOrderedBySessionGroup &&
          this.evictedSessionBoundaryKey !== null &&
          sessionKey >= this.evictedSessionBoundaryKey;
        sess = {
          key: sessionKey,
          accountId: rawEvAccId,
          emailLower: rawEvEmail,
          envScope,
          baseKey: baseSessionKey,
          turns: 0,
          tokens: 0,
          usd: 0,
          promptTokens: 0,
          cachedTokens: 0,
          firstTs: ev.timestamp,
          lastTs: ev.timestamp,
          envKind: ev.env_kind,
          isWeekend,
          modelTokens: new Map(),
          events: [],
          eventsTruncated: initiallyTruncated,
        };
        this.sessions.set(sessionKey, sess);
      }
      sess.turns += 1;
      sess.tokens += ev.total_tokens;
      if (ev.priced) sess.usd += ev.usd;
      sess.promptTokens += promptTokens;
      sess.cachedTokens += ev.cached_tokens;
      if (ev.timestamp < sess.firstTs) {
        sess.firstTs = ev.timestamp;
        sess.isWeekend = isWeekend;
      }
      if (ev.timestamp > sess.lastTs) sess.lastTs = ev.timestamp;
      sess.modelTokens.set(baseModel, (sess.modelTokens.get(baseModel) ?? 0) + ev.total_tokens);
      if (typeof ev.turn_index === 'number' && Number.isSafeInteger(ev.turn_index) && ev.turn_index > 0) {
        if (!sess.turnTasks) sess.turnTasks = new Map();
        let tt = sess.turnTasks.get(ev.turn_index);
        if (!tt) {
          tt = {
            turnIndex: ev.turn_index,
            activeSec: 0,
            fallbackModelSec: 0,
            llmSteps: 0,
            toolCalls: 0,
            tokens: 0,
            usd: 0,
            lastTs: ev.timestamp,
            modelTokens: new Map(),
          };
          sess.turnTasks.set(ev.turn_index, tt);
        }
        tt.llmSteps += 1;
        tt.tokens += ev.total_tokens;
        if (ev.priced) tt.usd += ev.usd;
        if (ev.timestamp > tt.lastTs) tt.lastTs = ev.timestamp;
        tt.modelTokens.set(baseModel, (tt.modelTokens.get(baseModel) ?? 0) + ev.total_tokens);
        if (
          typeof ev.turn_active_seconds === 'number' &&
          Number.isFinite(ev.turn_active_seconds) &&
          ev.turn_active_seconds > tt.activeSec &&
          ev.turn_active_seconds <= 86400
        ) {
          tt.activeSec = ev.turn_active_seconds;
        }
        if (
          typeof ev.turn_tool_calls === 'number' &&
          Number.isSafeInteger(ev.turn_tool_calls) &&
          ev.turn_tool_calls > tt.toolCalls
        ) {
          tt.toolCalls = ev.turn_tool_calls;
        }
        const evTtft = typeof ev.ttft_seconds === 'number' && Number.isFinite(ev.ttft_seconds) && ev.ttft_seconds > 0 && ev.ttft_seconds <= MAX_VALID_TTFT_SECONDS ? ev.ttft_seconds : 0;
        const evStream = typeof ev.streaming_duration_seconds === 'number' && Number.isFinite(ev.streaming_duration_seconds) && ev.streaming_duration_seconds > 0 && ev.streaming_duration_seconds <= 86400 ? ev.streaming_duration_seconds : 0;
        if (evTtft + evStream > 0) {
          tt.fallbackModelSec = Math.min(86400, tt.fallbackModelSec + evTtft + evStream);
        }
      }
      if (!sess.eventsTruncated) {
        if (sess.events.length < MAX_STORED_EVENTS_PER_SESSION) {
          // D13: Unify non-negative safe-integer generation_index check with event_index projection
          const hasGen = typeof ev.generation_index === 'number' && Number.isSafeInteger(ev.generation_index) && ev.generation_index >= 0;
          sess.events.push({
            ts: ev.timestamp,
            gen: hasGen ? ev.generation_index! : 0,
            hasGen,
            sourceId: ev.source_id || '',
            model: baseModel,
            effort,
            promptTokens,
            cachedTokens: ev.cached_tokens,
            cacheWriteTokens: ev.cache_write_tokens,
          });
          this.totalStoredSessionEvents += 1;
          // P1-02: In non-grouped mode, retain a generous soft buffer while streaming so an overflowing
          // >8192-turn session cannot prematurely evict valid smaller sessions before it self-truncates.
          // Exact deterministic lexical trimming to MAX_TOTAL_STORED_SESSION_EVENTS runs once at flush.
          if (!this.streamOrderedBySessionGroup && this.totalStoredSessionEvents > MAX_TOTAL_STORED_SESSION_EVENTS_SOFT_CAP) {
            this.evictLargestSessionKeysToBudget(MAX_TOTAL_STORED_SESSION_EVENTS + 32_768);
          }
        } else {
          // D17/D23: Exceeded per-session retention limit; discard partial prefix so sequence stats remain order-independent
          this.totalStoredSessionEvents = Math.max(0, this.totalStoredSessionEvents - sess.events.length);
          sess.eventsTruncated = true;
          sess.events.length = 0;
        }
      }
    } else {
      this.untrackedSessionRequests += 1;
    }

    if (ev.env_kind === 'ssh') {
      this.sshTokens += ev.total_tokens;
      this.sshRequests += 1;
      if (ev.env_id) this.sshHostIds.add(ev.env_id);
      this.sshModelTokens.set(baseModel, (this.sshModelTokens.get(baseModel) ?? 0) + ev.total_tokens);
    } else {
      this.localTokens += ev.total_tokens;
      this.localRequests += 1;
    }
  }

  private t(key: string, params?: Record<string, string | number>, fallback = ''): string {
    return translate(this.locale, key, params, { namespace: 'backend', fallback: fallback || key });
  }

  private tApp(key: string, params?: Record<string, string | number>, fallback = ''): string {
    return translate(this.locale, key, params, { namespace: 'app', fallback: fallback || key });
  }

  private formatWindowKind(windowKind: QuotaCycleWindowKind): string {
    return this.t(`insights.quota_value.window.${windowKind}`, undefined, windowKind);
  }

  private formatWaitDuration(seconds: number): string {
    const sec = Math.max(0, Math.round(seconds));
    if (sec >= 3600) {
      const hrs = round1(sec / 3600);
      return this.t('insights.common.duration_h', { value: hrs }, `${hrs}h`);
    }
    if (sec >= 60) {
      const mins = Math.max(1, Math.round(sec / 60));
      return this.t('insights.common.duration_m', { value: mins }, `${mins}m`);
    }
    return this.t('insights.common.duration_s', { value: sec }, `${sec}s`);
  }

  /**
   * D16: Merge email-only historical sessions into their canonical `id:...` session ONLY when
   * a strict unambiguous 1-to-1 email -> account_id mapping exists.
   */
  private reconcileEmailOnlySessions(): void {
    const toMerge: Array<{ fromKey: string; targetKey: string; soleId: string; fromSess: InternalSession }> = [];
    for (const [key, sess] of this.sessions.entries()) {
      if (sess.accountId || !sess.emailLower) continue;
      const mappedIds = this.emailToAccountIds.get(sess.emailLower);
      if (!mappedIds || mappedIds.size !== 1) continue;
      const soleId = [...mappedIds][0]!;
      const targetKey = `id:${soleId}\0${sess.envScope}\0${sess.baseKey}`;
      if (targetKey !== key) {
        toMerge.push({ fromKey: key, targetKey, soleId, fromSess: sess });
      }
    }
    for (const { fromKey, targetKey, soleId, fromSess } of toMerge) {
      if (this.preWindowPromptSessionKeys.has(fromKey)) {
        this.preWindowPromptSessionKeys.add(targetKey);
      }
      this.sessions.delete(fromKey);
      const existing = this.sessions.get(targetKey);
      if (!existing) {
        fromSess.key = targetKey;
        fromSess.accountId = soleId;
        this.sessions.set(targetKey, fromSess);
        continue;
      }
      existing.turns += fromSess.turns;
      existing.tokens += fromSess.tokens;
      existing.usd += fromSess.usd;
      existing.promptTokens += fromSess.promptTokens;
      existing.cachedTokens += fromSess.cachedTokens;
      if (fromSess.firstTs < existing.firstTs) {
        existing.firstTs = fromSess.firstTs;
        existing.isWeekend = fromSess.isWeekend;
      }
      if (fromSess.lastTs > existing.lastTs) {
        existing.lastTs = fromSess.lastTs;
      }
      for (const [m, tok] of fromSess.modelTokens.entries()) {
        existing.modelTokens.set(m, (existing.modelTokens.get(m) ?? 0) + tok);
      }
      if (existing.eventsTruncated || fromSess.eventsTruncated || existing.events.length + fromSess.events.length > MAX_STORED_EVENTS_PER_SESSION) {
        existing.eventsTruncated = true;
        existing.events.length = 0;
      } else {
        existing.events.push(...fromSess.events);
      }
    }
  }

  /**
   * P1-02: Batch-evict lexically largest sessions down to `targetBudget` in O(S log S) instead of O(N*S),
   * tightening `evictedSessionBoundaryKey` only when the soft buffer actually overflows.
   */
  private evictLargestSessionKeysToBudget(targetBudget: number): void {
    const candidates: InternalSession[] = [];
    for (const s of this.sessions.values()) {
      if (!s.eventsTruncated && s.events.length > 0) {
        candidates.push(s);
      }
    }
    candidates.sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0));
    for (const victim of candidates) {
      if (this.totalStoredSessionEvents <= targetBudget) break;
      this.totalStoredSessionEvents = Math.max(0, this.totalStoredSessionEvents - victim.events.length);
      victim.eventsTruncated = true;
      victim.events.length = 0;
      if (this.evictedSessionBoundaryKey === null || victim.key < this.evictedSessionBoundaryKey) {
        this.evictedSessionBoundaryKey = victim.key;
      }
    }
  }

  private consumeCompletedSession(sess: InternalSession): void {
    this.trackedSessionsCount += 1;
    this.trackedRequestsCount += sess.turns;
    this.trackedTokensCount += sess.tokens;
    if (sess.isWeekend) {
      this.weSessionCount += 1;
      this.weSessionTurnsSum += sess.turns;
    } else {
      this.wdSessionCount += 1;
      this.wdSessionTurnsSum += sess.turns;
    }

    this.allTurnsHist.set(sess.turns, (this.allTurnsHist.get(sess.turns) ?? 0) + 1);
    if (sess.envKind === 'ssh') {
      this.sshSessionsCount += 1;
      this.sshSessionsTurnsSum += sess.turns;
      this.sshTurnsHist.set(sess.turns, (this.sshTurnsHist.get(sess.turns) ?? 0) + 1);
    } else {
      this.localSessionsCount += 1;
      this.localSessionsTurnsSum += sess.turns;
      this.localTurnsHist.set(sess.turns, (this.localTurnsHist.get(sess.turns) ?? 0) + 1);
    }

    const bKey: SessionDepthBucket['id'] =
      sess.turns <= 5 ? 'short' : sess.turns <= 20 ? 'medium' : sess.turns <= 60 ? 'long' : 'deep';
    this.sessionBucketAgg[bKey].sessions += 1;
    this.sessionBucketAgg[bKey].tokens += sess.tokens;
    this.sessionBucketAgg[bKey].prompt += sess.promptTokens;
    this.sessionBucketAgg[bKey].cached += sess.cachedTokens;

    // Primary model of session (D20 deterministic tie-breaker)
    let primaryModel = '';
    let primaryTok = -1;
    for (const [m, tok] of sess.modelTokens.entries()) {
      if (tok > primaryTok || (tok === primaryTok && (primaryModel === '' || m.localeCompare(primaryModel) < 0))) {
        primaryTok = tok;
        primaryModel = m;
      }
    }
    if (primaryModel) {
      let mStats = this.modelSessionStats.get(primaryModel);
      if (!mStats) {
        mStats = { sessions: 0, turnsSum: 0, tokensSum: 0, deepSessions: 0, turnsHist: new Map() };
        this.modelSessionStats.set(primaryModel, mStats);
      }
      mStats.sessions += 1;
      mStats.turnsSum += sess.turns;
      mStats.tokensSum += sess.tokens;
      if (sess.turns >= 21) mStats.deepSessions += 1;
      mStats.turnsHist.set(sess.turns, (mStats.turnsHist.get(sess.turns) ?? 0) + 1);
    }

    // Maintain Top-3 deepest sessions in O(1) memory without allocating candidate objects for every session
    const shouldConsiderTop =
      this.topSessionCandidates.length < 3 ||
      (() => {
        const worst = this.topSessionCandidates[this.topSessionCandidates.length - 1]!;
        return (
          sess.turns > worst.turns ||
          (sess.turns === worst.turns && sess.tokens > worst.tokens) ||
          (sess.turns === worst.turns && sess.tokens === worst.tokens && sess.key.localeCompare(worst._sortKey) < 0)
        );
      })();
    if (shouldConsiderTop) {
      this.topSessionCandidates.push({
        _sortKey: sess.key,
        turns: sess.turns,
        tokens: sess.tokens,
        usd: round2(sess.usd),
        date: formatLocalDate(new Date(sess.lastTs * 1000)),
        duration_sec: Math.max(0, sess.lastTs - sess.firstTs),
        cache_hit_rate_pct: sess.promptTokens > 0 ? round1((sess.cachedTokens / sess.promptTokens) * 100) : 0,
        top_model: primaryModel ? resolveDisplayModelName(primaryModel) : '',
        env_kind: sess.envKind,
      });
      this.topSessionCandidates.sort(
        (a, b) => b.turns - a.turns || b.tokens - a.tokens || a._sortKey.localeCompare(b._sortKey)
      );
      if (this.topSessionCandidates.length > 3) {
        this.topSessionCandidates.length = 3;
      }
    }

    // Reduce single-turn tasks into O(1) Top-5 candidates (sorted by HUD-parity active duration)
    if (sess.turnTasks && sess.turnTasks.size > 0) {
      for (const tt of sess.turnTasks.values()) {
        const effectiveSec = round1(tt.activeSec > 0 ? tt.activeSec : tt.fallbackModelSec);
        if (!Number.isFinite(effectiveSec) || effectiveSec <= 0) continue;
        this.trackedTasksCount += 1;
        const sortKey = `${sess.key}#t${tt.turnIndex}`;
        const shouldConsiderTask =
          this.topTaskCandidates.length < 5 ||
          (() => {
            const worst = this.topTaskCandidates[this.topTaskCandidates.length - 1]!;
            return (
              effectiveSec > worst.duration_sec ||
              (effectiveSec === worst.duration_sec && tt.tokens > worst.tokens) ||
              (effectiveSec === worst.duration_sec && tt.tokens === worst.tokens && tt.llmSteps > worst.llm_steps) ||
              (effectiveSec === worst.duration_sec && tt.tokens === worst.tokens && tt.llmSteps === worst.llm_steps && sortKey.localeCompare(worst._sortKey) < 0)
            );
          })();
        if (shouldConsiderTask) {
          let taskModel = '';
          let taskModelTok = -1;
          for (const [m, tok] of tt.modelTokens.entries()) {
            if (tok > taskModelTok || (tok === taskModelTok && (taskModel === '' || m.localeCompare(taskModel) < 0))) {
              taskModelTok = tok;
              taskModel = m;
            }
          }
          this.topTaskCandidates.push({
            _sortKey: sortKey,
            duration_sec: effectiveSec,
            llm_steps: tt.llmSteps,
            tool_calls: tt.toolCalls,
            tokens: tt.tokens,
            usd: round2(tt.usd),
            date: formatLocalDate(new Date(tt.lastTs * 1000)),
            top_model: taskModel ? resolveDisplayModelName(taskModel) : '',
            env_kind: sess.envKind,
          });
          this.topTaskCandidates.sort(
            (a, b) =>
              b.duration_sec - a.duration_sec ||
              b.tokens - a.tokens ||
              b.llm_steps - a.llm_steps ||
              a._sortKey.localeCompare(b._sortKey)
          );
          if (this.topTaskCandidates.length > 5) {
            this.topTaskCandidates.length = 5;
          }
        }
      }
      sess.turnTasks.clear();
    }

    if (sess.modelTokens.size >= 2) {
      this.multiModelSessionsCount += 1;
    }

    // D17: Skip order-dependent sequential stats when a session exceeded retention limit
    if (sess.eventsTruncated) {
      this.truncatedLongSessionsCount += 1;
      return;
    }

    // D13: Strict weak ordering comparator (transitive across same-second cross-source events)
    const ordered = sess.events.length > 1
      ? [...sess.events].sort((a, b) =>
          a.ts - b.ts ||
          a.sourceId.localeCompare(b.sourceId) ||
          (Number(a.hasGen) - Number(b.hasGen)) ||
          (a.hasGen && b.hasGen ? a.gen - b.gen : 0) ||
          a.model.localeCompare(b.model) ||
          a.promptTokens - b.promptTokens ||
          a.cachedTokens - b.cachedTokens,
        )
      : sess.events;

    // D14: If this session already had a prompt-bearing request before the report window started,
    // treat the first in-window prompt as a warm continuation rather than a cold start.
    let seenPromptRequest = this.preWindowPromptSessionKeys.has(sess.key);
    // D13: If earliest timestamp contains multiple prompt-bearing events whose relative order cannot be established
    // (cross-source same-second or missing generation_index), exclude that ambiguous initial tie group from cold/warm tally.
    let ambiguousInitialPromptTs: number | null = null;
    if (!seenPromptRequest && ordered.length > 1) {
      const firstPromptEv = ordered.find(e => e.promptTokens > 0);
      if (firstPromptEv) {
        const sameTsPrompts = ordered.filter(e => e.ts === firstPromptEv.ts && e.promptTokens > 0);
        if (sameTsPrompts.length > 1) {
          const firstSrc = sameTsPrompts[0]!.sourceId;
          const strictlySortable = sameTsPrompts.every((e, idx) =>
            e.sourceId === firstSrc && e.hasGen && (idx === 0 || e.gen > sameTsPrompts[idx - 1]!.gen),
          );
          if (!strictlySortable) {
            ambiguousInitialPromptTs = firstPromptEv.ts;
          }
        }
      }
    }
    for (let i = 0; i < ordered.length; i++) {
      const cur = ordered[i]!;
      // D19/D13/D14: Cold start is the FIRST strictly ordered request in the session that has promptTokens > 0
      if (cur.promptTokens > 0) {
        if (ambiguousInitialPromptTs !== null && cur.ts === ambiguousInitialPromptTs) {
          seenPromptRequest = true;
        } else {
          this.orderedPromptRequestsCount += 1;
          if (!seenPromptRequest) {
            seenPromptRequest = true;
            this.coldStartRequestsCount += 1;
          } else {
            this.warmPromptSum += cur.promptTokens;
            this.warmCachedSum += cur.cachedTokens;
          }
        }
      }
      if (i > 0) {
        const prev = ordered[i - 1]!;
        // D20: Only emit directed transitions when temporal order is supported by ts or same-source generation_index
        const strictlyOrdered =
          cur.ts > prev.ts ||
          (cur.ts === prev.ts && prev.hasGen && cur.hasGen && prev.sourceId === cur.sourceId && cur.gen > prev.gen);
        if (strictlyOrdered) {
          if (cur.model !== prev.model) {
            this.totalHandoffsCount += 1;
            const pairKey = `${prev.model}=>${cur.model}`;
            const existing = this.handoffCounts.get(pairKey);
            if (existing) existing.count += 1;
            else this.handoffCounts.set(pairKey, { from: prev.model, to: cur.model, count: 1 });
          }
          const prevDeep = prev.effort !== null && DEEP_THINKING_EFFORTS.has(prev.effort);
          const curDeep = cur.effort !== null && DEEP_THINKING_EFFORTS.has(cur.effort);
          if (!prevDeep && curDeep) {
            this.effortEscalationsCount += 1;
          }
          const gapSec = cur.ts - prev.ts;
          if (gapSec > CACHE_TTL_GAP_SECONDS && cur.promptTokens > 0) {
            const hitRatio = cur.cachedTokens / cur.promptTokens;
            if (hitRatio < 0.25 || cur.cacheWriteTokens > cur.cachedTokens) {
              this.ttlExpiryEventsCount += 1;
            }
          }
        }
      }
    }
  }

  private flushActiveSessions(): void {
    if (this.sessions.size === 0) return;
    this.reconcileEmailOnlySessions();
    if (!this.streamOrderedBySessionGroup && this.totalStoredSessionEvents > MAX_TOTAL_STORED_SESSION_EVENTS) {
      // Exact deterministic lexical prefix retention after all >8192-turn sessions have self-truncated.
      const eligible: InternalSession[] = [];
      for (const s of this.sessions.values()) {
        if (!s.eventsTruncated && s.events.length > 0) eligible.push(s);
      }
      eligible.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      let kept = 0;
      let overBudget = false;
      for (const s of eligible) {
        if (!overBudget && kept + s.events.length <= MAX_TOTAL_STORED_SESSION_EVENTS) {
          kept += s.events.length;
        } else {
          overBudget = true;
          s.eventsTruncated = true;
          s.events.length = 0;
        }
      }
      this.totalStoredSessionEvents = kept;
    }
    for (const sess of this.sessions.values()) {
      this.consumeCompletedSession(sess);
    }
    this.sessions.clear();
    this.totalStoredSessionEvents = 0;
  }

  /** Finalize ordered per-session analytics from incrementally reduced session state. */
  private analyzeOrderedSessions() {
    this.flushActiveSessions();

    const handoffPairs: ModelHandoffPair[] = [...this.handoffCounts.values()]
      .sort((a, b) => b.count - a.count || a.from.localeCompare(b.from) || a.to.localeCompare(b.to))
      .slice(0, 5)
      .map(p => ({
        from_model: sanitizePublicModelId(p.from),
        from_display_name: this.reportModelLabelResolver(p.from),
        to_model: sanitizePublicModelId(p.to),
        to_display_name: this.reportModelLabelResolver(p.to),
        count: p.count,
        share_pct: this.totalHandoffsCount > 0 ? round1((p.count / this.totalHandoffsCount) * 100) : 0,
      }));

    return {
      trackedSessions: this.trackedSessionsCount,
      truncatedLongSessions: this.truncatedLongSessionsCount,
      multiModelSessions: this.multiModelSessionsCount,
      multiModelSessionPct: this.trackedSessionsCount > 0 ? round1((this.multiModelSessionsCount / this.trackedSessionsCount) * 100) : 0,
      effortEscalations: this.effortEscalationsCount,
      handoffPairs,
      warmHitRatePct: this.warmPromptSum > 0 ? round1((this.warmCachedSum / this.warmPromptSum) * 100) : null,
      coldStartRequestPct: this.orderedPromptRequestsCount > 0 ? round1((this.coldStartRequestsCount / this.orderedPromptRequestsCount) * 100) : 0,
      ttlExpiryEvents: this.ttlExpiryEventsCount,
      modelSessionStats: this.modelSessionStats,
    };
  }

  public finalize(): InsightsReport {
    this.reportModelLabelResolver = createReportPublicModelLabelResolver(this.modelTotals.keys());
    const sortedDays = [...this.dailyMap.keys()].sort();
    const actualStartDate = Number.isFinite(this.minTs) ? formatLocalDate(new Date(this.minTs * 1000)) : null;
    const actualEndDate = this.maxTs > 0 ? formatLocalDate(new Date(this.maxTs * 1000)) : null;
    const coveredDays = actualStartDate && actualEndDate
      ? Math.max(1, Math.floor((Date.parse(actualEndDate) - Date.parse(actualStartDate)) / 86_400_000) + 1)
      : 0;

    const sessionAnalytics = this.analyzeOrderedSessions();

    const quotaCard = this.buildQuotaValueCard();
    const computeCard = this.buildComputeValueCard();
    const modelCard = this.buildModelMixCard(sessionAnalytics);
    const cacheCard = this.buildCacheHitCard(sessionAnalytics);
    const rhythmCard = this.buildCodingRhythmCard(sortedDays);
    const velocityCard = this.buildTokenVelocityCard();
    const sessionCard = this.buildSessionDepthCard(sessionAnalytics);
    const profileCard = this.buildDevProfileCard({
      compute: computeCard.data,
      models: modelCard.data,
      cache: cacheCard.data,
      rhythm: rhythmCard.data,
      velocity: velocityCard.data,
      sessions: sessionCard.data,
      coveredDays,
    });

    const pricedTokenPct = this.totalTokens > 0 ? round1((this.pricedTokens / this.totalTokens) * 100) : 0;
    const availableYears = [...this.availableYears].sort((a, b) => b - a);
    const cardGroups: InsightCardGroup[] = [
      {
        id: 'spotlight',
        title: this.t('insights.group.spotlight'),
        cards: [
          { id: 'dev_profile', weight: 'hero' },
          { id: 'model_mix', weight: 'wide' },
        ],
      },
      {
        id: 'efficiency_value',
        title: this.t('insights.group.efficiency_value'),
        cards: [
          { id: 'compute_value', weight: 'standard' },
          { id: 'cache_hit', weight: 'standard' },
        ],
      },
      {
        id: 'rhythm_experience',
        title: this.t('insights.group.rhythm_experience'),
        cards: [
          { id: 'coding_rhythm', weight: 'standard' },
          { id: 'session_depth', weight: 'standard' },
          { id: 'token_velocity', weight: 'standard' },
          { id: 'quota_value', weight: 'standard' },
        ],
      },
    ];

    return {
      schema_version: 2,
      meta: {
        range: this.range,
        start_date: this.startDate,
        end_date: this.endDate,
        actual_start_date: actualStartDate,
        actual_end_date: actualEndDate,
        covered_days: coveredDays,
        active_days: sortedDays.length,
        total_requests: this.totalRequests,
        total_tokens: this.totalTokens,
        total_output_tokens: this.totalOutputTokens,
        total_usd: computeCard.data.total_usd,
        total_cache_saved_usd: computeCard.data.total_cache_saved_usd,
        priced_token_pct: pricedTokenPct,
        unpriced_tokens: this.unpricedTokens,
        has_enterprise_vertex: this.enterpriseVertexTokens > 0,
        has_consumer_account: this.consumerTokens > 0,
        timezone_offset_min: new Date(this.nowMs).getTimezoneOffset(),
        available_years: availableYears,
        generated_at: this.nowSec,
        locale: this.locale,
      },
      filters: {
        selected_account_id: sanitizePublicFilterAccountId(this.filterAccountId),
        selected_environment_id: sanitizePublicFilterEnvironmentId(this.filterEnvId),
        has_ssh_data: this.hasAnySshData,
      },
      environment_breakdown: this.buildEnvironmentBreakdown(),
      cards: {
        quota_value: quotaCard,
        compute_value: computeCard,
        model_mix: modelCard,
        cache_hit: cacheCard,
        coding_rhythm: rhythmCard,
        token_velocity: velocityCard,
        session_depth: sessionCard,
        dev_profile: profileCard,
      },
      card_order: [...INSIGHT_CARD_ORDER],
      card_groups: cardGroups,
    };
  }

  private buildEnvironmentBreakdown(): InsightsEnvironmentBreakdown {
    let localTokens = 0;
    let sshTokens = 0;
    const byEnvironment: InsightsEnvironmentTotal[] = [];
    for (const row of this.envWindowTotals.values()) {
      if (row.kind === 'ssh') {
        sshTokens += row.total_tokens;
      } else {
        localTokens += row.total_tokens;
      }
      byEnvironment.push({
        id: row.id,
        kind: row.kind,
        total_tokens: row.total_tokens,
        request_count: row.request_count,
      });
    }
    const total = localTokens + sshTokens;
    const localSharePct = total > 0 ? Math.round((localTokens / total) * 1000) / 10 : 0;
    const sshSharePct = total > 0 ? Math.round((sshTokens / total) * 1000) / 10 : 0;
    return {
      local_tokens: localTokens,
      ssh_tokens: sshTokens,
      local_usd: 0,
      ssh_usd: 0,
      local_share_pct: localSharePct,
      ssh_share_pct: sshSharePct,
      has_ssh_data: this.hasAnySshData || sshTokens > 0,
      offline_ssh_hosts: [],
      ...(this.includeEnvironmentTotals ? { by_environment: byEnvironment } : {}),
    };
  }

  private buildQuotaValueCard(): InsightCard<QuotaValueCardData> {
    this.finalizeDeferredQuotaAttribution();
    interface ScopedPoint {
      accountScopeKey: string;
      point: QuotaValuePoint;
      rawPoolUsd: number;
      rawPoolNetSavedUsd: number;
      rawImpliedFullUsd: number | null;
      rawMaxUsedPct: number;
    }

    const allScopedPoints: ScopedPoint[] = [];
    const observedAccounts = new Set<string>();
    const accountActivity = new Map<string, { count: number; latestPeak: number }>();

    for (const m of this.cycleMatchers) {
      if (m.poolTokens <= 0) continue;
      const usedFrac = m.snapshot.max_used_pct / 100;
      if (!Number.isFinite(usedFrac) || usedFrac <= 0) continue;
      const prompt = m.poolInputTokens + m.poolCacheReadTokens + m.poolCacheWriteTokens;
      const cacheRatePct = prompt > 0 ? round1((m.poolCacheReadTokens / prompt) * 100) : null;
      const pricedTokenPct = m.poolTokens > 0 ? round1((m.poolPricedTokens / m.poolTokens) * 100) : 0;
      const isPartialPricing = m.hasPriced && (m.hasUnpriced || pricedTokenPct < 90);
      const impliedFullTokens = Math.round(m.poolTokens / usedFrac);
      // A02.2: 保留原始未舍入 USD 用于后续加权平均与极值计算，仅在对外字段/格式化时做精度收口
      const rawImpliedFullUsd = m.hasPriced ? (m.poolUsd / usedFrac) : null;
      const impliedFullUsd = rawImpliedFullUsd !== null
        ? (rawImpliedFullUsd > 0 && rawImpliedFullUsd < 0.05 ? Math.round(rawImpliedFullUsd * 10000) / 10000 : round2(rawImpliedFullUsd))
        : null;
      const poolNetSaved = m.poolCacheReadSavedUsd - m.poolCacheWritePremiumUsd;
      const impliedFullGrossUsd = m.hasPriced ? round2(Math.max(0, m.poolUsd + poolNetSaved) / usedFrac) : null;
      const tier = normalizeSubscriptionTierLabel(m.snapshot.subscription_tier);
      const anonKey = anonymizeSnapshotKey(m.snapshot.snapshot_key);
      const isOngoing = m.snapshot.cycle_reset_sec > this.nowSec;
      const displayDateSec = m.snapshot.peak_observed_at > 0
        ? Math.min(m.snapshot.peak_observed_at, m.snapshot.cycle_reset_sec, this.nowSec)
        : Math.min(m.snapshot.cycle_reset_sec, this.nowSec);
      const estErrorPct = Math.max(2, Math.min(45, Math.round(1.5 / usedFrac)));
      const timeToPeakMin =
        m.snapshot.peak_observed_at > m.snapshot.cycle_start_sec
          ? Math.round((m.snapshot.peak_observed_at - m.snapshot.cycle_start_sec) / 60)
          : null;

      const pt: QuotaValuePoint = {
        snapshot_key: anonKey,
        cycle_id: anonKey,
        pool_key: sanitizePublicPoolKey(m.snapshot.pool_key),
        pool_display_name: sanitizePublicPoolDisplayName(m.snapshot.pool_display_name, m.snapshot.pool_key),
        window_kind: m.snapshot.window_kind,
        subscription_tier: tier,
        cycle_start_sec: m.snapshot.cycle_start_sec,
        cycle_reset_sec: m.snapshot.cycle_reset_sec,
        peak_observed_at: m.snapshot.peak_observed_at,
        max_used_pct: round1(m.snapshot.max_used_pct),
        min_remaining_pct: round1(m.snapshot.min_remaining_pct),
        pool_usd: m.poolUsd > 0 && m.poolUsd < 0.05 ? Math.round(m.poolUsd * 10000) / 10000 : round2(m.poolUsd),
        pool_cache_saved_usd: round2(poolNetSaved),
        pool_tokens: m.poolTokens,
        priced_token_pct: pricedTokenPct,
        cache_rate_pct: cacheRatePct,
        implied_full_usd: impliedFullUsd,
        implied_full_gross_usd: impliedFullGrossUsd,
        implied_full_tokens: impliedFullTokens,
        est_error_pct: estErrorPct,
        is_rough: m.snapshot.max_used_pct < QUOTA_VALUE_ROUGH_MAX_USED_PCT,
        is_partial_pricing: isPartialPricing,
        // A02.1: 进行中周期不得混入历史加权均值与区间极值
        excluded_from_avg: isOngoing || isPartialPricing || rawImpliedFullUsd === null,
        is_ongoing: isOngoing,
        time_to_peak_minutes: timeToPeakMin,
        hit_limit: m.snapshot.min_remaining_pct <= 1,
        date_label: dayKeyFromSec(displayDateSec).label,
      };
      allScopedPoints.push({
        accountScopeKey: m.accountScopeKey,
        point: pt,
        rawPoolUsd: m.poolUsd,
        rawPoolNetSavedUsd: poolNetSaved,
        rawImpliedFullUsd,
        rawMaxUsedPct: m.snapshot.max_used_pct,
      });
      observedAccounts.add(m.accountScopeKey);
      const stat = accountActivity.get(m.accountScopeKey) ?? { count: 0, latestPeak: 0 };
      stat.count += 1;
      if (pt.peak_observed_at > stat.latestPeak) stat.latestPeak = pt.peak_observed_at;
      accountActivity.set(m.accountScopeKey, stat);
    }

    // Isolate to a single account under 'all' when multiple accounts have snapshots to prevent cross-account trend contamination.
    // Prefer the currently signed-in account when it has samples in window; otherwise fall back to the most active single account.
    let multiAccountIsolated = false;
    let activeScopedPoints = allScopedPoints;
    if (this.filterAccountId === 'all' && !this.filterAccountEmailLower && observedAccounts.size > 1) {
      let bestScope = '';
      if (this.preferredQuotaAccountId || this.preferredQuotaAccountEmailLower) {
        const resolvedPref = this.resolveCanonicalQuotaAccount(
          this.preferredQuotaAccountId,
          this.preferredQuotaAccountEmailLower,
        );
        const prefCandidates = [
          resolvedPref.scopeKey,
          this.preferredQuotaAccountId ? `id:${this.preferredQuotaAccountId}` : '',
          this.preferredQuotaAccountEmailLower ? `email:${this.preferredQuotaAccountEmailLower}` : '',
        ].filter(Boolean);
        for (const candidate of prefCandidates) {
          if (accountActivity.has(candidate)) {
            bestScope = candidate;
            break;
          }
        }
      }
      if (!bestScope) {
        let bestCount = -1;
        let bestPeak = -1;
        for (const [scope, st] of accountActivity.entries()) {
          if (st.count > bestCount || (st.count === bestCount && st.latestPeak > bestPeak)) {
            bestScope = scope;
            bestCount = st.count;
            bestPeak = st.latestPeak;
          }
        }
      }
      activeScopedPoints = allScopedPoints.filter(sp => sp.accountScopeKey === bestScope);
      multiAccountIsolated = true;
    }

    const grouped = new Map<string, ScopedPoint[]>();
    for (const sp of activeScopedPoints) {
      const pt = sp.point;
      const key = `${pt.pool_key}|${pt.window_kind}|${pt.subscription_tier}`;
      const arr = grouped.get(key) ?? [];
      arr.push(sp);
      grouped.set(key, arr);
    }

    const roundUsdStat = (v: number): number =>
      v > 0 && v < 0.05 ? Math.round(v * 10000) / 10000 : round2(v);

    const rawSeriesList: Array<{
      seriesId: string;
      first: QuotaValuePoint;
      pts: QuotaValuePoint[];
      weightedAvgUsd: number | null;
      avgGrossUsd: number | null;
      latestUsd: number | null;
      minUsd: number | null;
      maxUsd: number | null;
      deltaPct: number | null;
      deltaReliable: boolean;
      avgCacheRatePct: number | null;
      avgUsedPct: number;
      pricedCompleteCount: number;
      ongoingCount: number;
      ongoingImpliedFullUsd: number | null;
      hasPartialPricing: boolean;
      highCacheDipNote?: string;
    }> = [];

    for (const [seriesId, scopedPts] of grouped.entries()) {
      scopedPts.sort((a, b) => a.point.cycle_reset_sec - b.point.cycle_reset_sec || a.point.cycle_id.localeCompare(b.point.cycle_id));
      const pts = scopedPts.map(sp => sp.point);
      // A02.1 + D14: 仅已结束且完整计价的周期进入历史加权均值/区间/趋势（保留合法真实 $0 周期）；进行中周期单列
      const closedPriced = scopedPts.filter(
        sp => !sp.point.excluded_from_avg && sp.rawImpliedFullUsd !== null && sp.rawImpliedFullUsd >= 0,
      );
      const ongoingScoped = scopedPts.filter(sp => sp.point.is_ongoing);
      const latestOngoing = ongoingScoped.length > 0 ? ongoingScoped[ongoingScoped.length - 1]! : null;
      const ongoingImpliedFullUsd = latestOngoing && !latestOngoing.point.is_partial_pricing && latestOngoing.rawImpliedFullUsd !== null
        ? roundUsdStat(latestOngoing.rawImpliedFullUsd)
        : null;
      const hasPartialPricing = pts.some(p => p.is_partial_pricing);

      let weightedAvgUsd: number | null = null;
      let avgGrossUsd: number | null = null;
      if (closedPriced.length > 0) {
        const sumPoolUsd = closedPriced.reduce((s, sp) => s + sp.rawPoolUsd, 0);
        const sumUsedFrac = closedPriced.reduce((s, sp) => s + sp.rawMaxUsedPct / 100, 0);
        if (sumUsedFrac > 0) {
          weightedAvgUsd = roundUsdStat(sumPoolUsd / sumUsedFrac);
          const sumGrossPoolUsd = closedPriced.reduce((s, sp) => s + Math.max(0, sp.rawPoolUsd + sp.rawPoolNetSavedUsd), 0);
          avgGrossUsd = roundUsdStat(sumGrossPoolUsd / sumUsedFrac);
        }
      }
      const latestUsd = closedPriced.length > 0 ? roundUsdStat(closedPriced[closedPriced.length - 1]!.rawImpliedFullUsd!) : null;
      const pricedUsdValues = closedPriced.map(sp => sp.rawImpliedFullUsd!);
      const minUsd = pricedUsdValues.length > 0 ? roundUsdStat(Math.min(...pricedUsdValues)) : null;
      const maxUsd = pricedUsdValues.length > 0 ? roundUsdStat(Math.max(...pricedUsdValues)) : null;

      let deltaPct: number | null = null;
      let deltaReliable = false;
      if (closedPriced.length >= 2) {
        const half = Math.max(1, Math.floor(closedPriced.length / 2));
        const earlySlice = closedPriced.slice(0, half);
        const recentSlice = closedPriced.slice(-half);
        const earlyUsedSum = earlySlice.reduce((s, sp) => s + sp.rawMaxUsedPct, 0);
        const recentUsedSum = recentSlice.reduce((s, sp) => s + sp.rawMaxUsedPct, 0);
        const earlyRatio = earlyUsedSum > 0
          ? earlySlice.reduce((s, sp) => s + sp.rawPoolUsd, 0) / (earlyUsedSum / 100)
          : 0;
        const recentRatio = recentUsedSum > 0
          ? recentSlice.reduce((s, sp) => s + sp.rawPoolUsd, 0) / (recentUsedSum / 100)
          : 0;
        if (earlyRatio > 0.0001) {
          deltaPct = round1(((recentRatio - earlyRatio) / earlyRatio) * 100);
        }
        deltaReliable = closedPriced.length >= 4 && earlyUsedSum >= 40 && recentUsedSum >= 40;
      }

      const cachePts = pts.filter(p => p.cache_rate_pct !== null);
      const avgCacheRatePct = cachePts.length > 0
        ? round1(cachePts.reduce((s, p) => s + p.cache_rate_pct!, 0) / cachePts.length)
        : null;
      const avgUsedPct = round1(pts.reduce((s, p) => s + p.max_used_pct, 0) / pts.length);

      let highCacheDipNote: string | undefined;
      const highCacheLowUsd = pts.find(
        p => !p.excluded_from_avg &&
          (p.cache_rate_pct ?? 0) >= 80 &&
          weightedAvgUsd !== null &&
          (p.implied_full_usd ?? Infinity) < weightedAvgUsd * 0.85,
      );
      if (highCacheLowUsd) {
        highCacheDipNote = this.t('insights.quota_value.narrative_high_cache_note', {
          date: highCacheLowUsd.date_label,
          rate: highCacheLowUsd.cache_rate_pct ?? 80,
        });
      }

      rawSeriesList.push({
        seriesId,
        first: pts[0]!,
        pts,
        weightedAvgUsd,
        avgGrossUsd,
        latestUsd,
        minUsd,
        maxUsd,
        deltaPct,
        deltaReliable,
        avgCacheRatePct,
        avgUsedPct,
        pricedCompleteCount: closedPriced.length,
        ongoingCount: ongoingScoped.length,
        ongoingImpliedFullUsd,
        hasPartialPricing,
        highCacheDipNote,
      });
    }

    // Strict weak ordering comparator
    rawSeriesList.sort((a, b) =>
      b.pts.length - a.pts.length ||
      windowPriority(a.first.window_kind) - windowPriority(b.first.window_kind) ||
      a.first.pool_key.localeCompare(b.first.pool_key) ||
      a.first.subscription_tier.localeCompare(b.first.subscription_tier),
    );

    const series: QuotaValueSeries[] = rawSeriesList.map(item => {
      const winLabel = this.formatWindowKind(item.first.window_kind);
      const avgSampleCount = item.pricedCompleteCount > 0 ? item.pricedCompleteCount : item.pts.length;
      const hv = item.weightedAvgUsd !== null
        ? formatUsd(item.weightedAvgUsd)
        : item.ongoingImpliedFullUsd !== null
          ? `~${formatUsd(item.ongoingImpliedFullUsd)}`
          : formatCompactTokens(item.pts[item.pts.length - 1]!.implied_full_tokens);
      const hu = `${item.first.pool_display_name} · ${winLabel}`;
      let sSummary: string;
      if (item.pricedCompleteCount === 0 && item.ongoingCount > 0) {
        sSummary = this.t('insights.quota_value.preview_summary', {
          pool: item.first.pool_display_name,
          usedPct: item.pts[item.pts.length - 1]!.max_used_pct,
        });
      } else if (item.pts.length < 2) {
        sSummary = this.t('insights.quota_value.preview_summary', {
          pool: item.first.pool_display_name,
          usedPct: item.pts[0]!.max_used_pct,
        });
      } else if (item.deltaPct !== null && ((item.deltaReliable && Math.abs(item.deltaPct) >= 10) || (!item.deltaReliable && Math.abs(item.deltaPct) >= 15))) {
        sSummary = item.deltaPct > 0
          ? this.t('insights.quota_value.summary_up', { delta: Math.abs(item.deltaPct) })
          : this.t('insights.quota_value.summary_down', { delta: Math.abs(item.deltaPct) });
      } else {
        sSummary = this.t('insights.quota_value.summary_stable', { count: avgSampleCount });
      }
      const sBadge = item.pts.length >= 2
        ? (item.deltaPct !== null && Math.abs(item.deltaPct) >= 3
            ? `${item.deltaPct > 0 ? '+' : ''}${item.deltaPct}%`
            : this.t('insights.quota_value.badge_cycles', { count: avgSampleCount }))
        : this.t('insights.quota_value.badge_calibrating', { count: item.pts.length });

      const completedPts = item.pts.filter(p => !p.is_ongoing);
      const hasCompleted = completedPts.length > 0;
      const utilPts = hasCompleted ? completedPts : item.pts;
      const utilAvgPct = Math.round(utilPts.reduce((s, p) => s + p.max_used_pct, 0) / Math.max(1, utilPts.length));
      const utilPeakPct = Math.round(Math.max(...utilPts.map(p => p.max_used_pct)));
      const hitLimitCount = utilPts.filter(p => p.hit_limit).length;
      const utilValue = hasCompleted
        ? `${utilAvgPct}%`
        : this.t('insights.quota_value.metric.utilization.value_live', { pct: utilAvgPct });
      const utilDetail = !hasCompleted
        ? this.t('insights.quota_value.metric.utilization.detail_live')
        : hitLimitCount > 0
          ? this.t('insights.quota_value.metric.utilization.detail_hit', { peak: utilPeakPct, hits: hitLimitCount })
          : this.t('insights.quota_value.metric.utilization.detail_settled', { peak: utilPeakPct, settled: completedPts.length });

      let rangeValue = '—';
      let rangeDetail = this.t('insights.quota_value.metric.range.detail_single', { cycles: avgSampleCount });
      if (item.minUsd !== null && item.maxUsd !== null && item.latestUsd !== null) {
        const hasSpread = item.pricedCompleteCount >= 2 && Math.abs(item.maxUsd - item.minUsd) >= 0.005;
        rangeValue = hasSpread
          ? `${formatUsd(item.minUsd)} – ${formatUsd(item.maxUsd)}`
          : formatUsd(item.latestUsd);
        rangeDetail = this.t('insights.quota_value.metric.range.detail', {
          latest: formatUsd(item.latestUsd),
          cycles: item.pricedCompleteCount,
        });
      } else {
        const tokVals = item.pts.map(p => p.implied_full_tokens).filter(v => v > 0);
        if (tokVals.length > 0) {
          const minTok = Math.min(...tokVals);
          const maxTok = Math.max(...tokVals);
          const latestTok = tokVals[tokVals.length - 1]!;
          rangeValue = tokVals.length >= 2 && maxTok > minTok * 1.02
            ? `${formatCompactTokens(minTok)} – ${formatCompactTokens(maxTok)}`
            : formatCompactTokens(latestTok);
          rangeDetail = this.t('insights.quota_value.metric.range.detail', {
            latest: formatCompactTokens(latestTok),
            cycles: item.pts.length,
          });
        }
      }
      const sTakeaway = item.pricedCompleteCount >= 2
        ? this.t('insights.quota_value.narrative_avg', {
            pool: item.first.pool_display_name,
            window: winLabel,
            tier: item.first.subscription_tier,
            count: item.pricedCompleteCount,
            avg: hv,
          })
        : sSummary;
      const sMetrics: InsightMetricPill[] = [
        {
          id: 'cycle_utilization',
          label: this.t('insights.quota_value.metric.utilization.label'),
          value: utilValue,
          detail: utilDetail,
        },
        {
          id: 'recent_delta',
          label: this.t('insights.quota_value.metric.delta.label'),
          value: item.deltaPct !== null ? `${item.deltaPct > 0 ? '+' : ''}${item.deltaPct}%` : '—',
          detail: item.deltaReliable
            ? this.t('insights.quota_value.metric.delta.detail')
            : this.t('insights.quota_value.metric.delta.detail_collecting'),
        },
        {
          id: 'value_range',
          label: this.t('insights.quota_value.metric.range.label'),
          value: rangeValue,
          detail: rangeDetail,
        },
      ];

      return {
        series_id: item.seriesId,
        pool_key: item.first.pool_key,
        pool_display_name: item.first.pool_display_name,
        window_kind: item.first.window_kind,
        subscription_tier: item.first.subscription_tier,
        points: item.pts,
        headline_value: hv,
        headline_unit: hu,
        badge: sBadge,
        summary_line: sSummary,
        avg_implied_full_usd: item.weightedAvgUsd,
        weighted_avg_implied_full_usd: item.weightedAvgUsd,
        avg_implied_full_gross_usd: item.avgGrossUsd,
        latest_implied_full_usd: item.latestUsd,
        min_implied_full_usd: item.minUsd,
        max_implied_full_usd: item.maxUsd,
        delta_pct: item.deltaPct,
        delta_reliable: item.deltaReliable,
        avg_cache_rate_pct: item.avgCacheRatePct,
        avg_used_pct: item.avgUsedPct,
        priced_complete_count: item.pricedCompleteCount,
        closed_priced_count: item.pricedCompleteCount,
        ongoing_count: item.ongoingCount,
        observed_count: item.pts.length,
        ongoing_implied_full_usd: item.ongoingImpliedFullUsd,
        has_partial_pricing: item.hasPartialPricing,
        ...(item.highCacheDipNote ? { high_cache_dip_note: item.highCacheDipNote } : {}),
        takeaway: sTakeaway,
        metrics: sMetrics,
      };
    });

    const seriesSummaries: QuotaValueSeriesSummary[] = series.map(({ points: _pts, ...rest }) => rest);
    const primary = series[0] ?? null;
    const primaryValidCycleCount = primary?.points.length ?? 0;
    const totalValidCycleCount = activeScopedPoints.length;

    const status: QuotaValueCardData['status'] =
      primaryValidCycleCount >= 2
        ? 'ready'
        : primaryValidCycleCount > 0 || this.totalSnapshotCount > 0
          ? 'collecting'
          : 'empty';

    const previewPoint = status === 'collecting' && primary && primary.points.length === 1 ? primary.points[0]! : null;

    const narrative: string[] = [];
    let headlineValue = '—';
    let headlineUnit = '';
    let summaryLine = this.t('insights.quota_value.empty_summary');
    let badge = '';
    let metrics: InsightMetricPill[];

    if (status === 'ready' && primary) {
      headlineValue = primary.headline_value;
      headlineUnit = primary.headline_unit;
      summaryLine = primary.summary_line;
      badge = primary.badge;
      metrics = primary.metrics;
      // D08: Only emit historical "averaged across N valid cycles" narrative when >=2 settled priced cycles exist
      if (primary.priced_complete_count >= 2 && primary.weighted_avg_implied_full_usd !== null) {
        narrative.push(
          this.t('insights.quota_value.narrative_avg', {
            pool: primary.pool_display_name,
            window: this.formatWindowKind(primary.window_kind),
            tier: primary.subscription_tier,
            count: primary.priced_complete_count,
            avg: headlineValue,
          }),
        );
      } else {
        narrative.push(primary.takeaway || primary.summary_line);
      }
      if (primary.high_cache_dip_note) {
        narrative.push(primary.high_cache_dip_note);
      }
      if (multiAccountIsolated) {
        narrative.push(this.t('insights.quota_value.narrative_multi_account', { accounts: observedAccounts.size }));
      }
      if (this.filterEnvId !== 'all') {
        narrative.push(this.t('insights.quota_value.narrative_global_env_scope'));
      }
    } else if (status === 'collecting') {
      if (previewPoint) {
        headlineValue = !previewPoint.is_partial_pricing && previewPoint.implied_full_usd !== null
          ? `~${formatUsd(previewPoint.implied_full_usd)}`
          : formatCompactTokens(previewPoint.implied_full_tokens);
        headlineUnit = `${previewPoint.pool_display_name} · ${this.formatWindowKind(previewPoint.window_kind)}`;
        summaryLine = this.t('insights.quota_value.preview_summary', {
          pool: previewPoint.pool_display_name,
          usedPct: previewPoint.max_used_pct,
        });
      } else {
        headlineValue = `${primaryValidCycleCount} / 2`;
        headlineUnit = this.t('insights.quota_value.cycles_unit');
        summaryLine = this.filteredLowSampleCount > 0
          ? this.t('insights.quota_value.collecting_filtered_summary', {
              filtered: this.filteredLowSampleCount,
              minPct: QUOTA_VALUE_MIN_USED_PCT,
            })
          : this.t('insights.quota_value.collecting_summary', { count: primaryValidCycleCount });
      }
      badge = this.t('insights.quota_value.badge_calibrating', { count: primaryValidCycleCount });
      narrative.push(this.t('insights.quota_value.collecting_detail', { minPct: QUOTA_VALUE_MIN_USED_PCT }));
      metrics = [
        {
          id: 'sampling_progress',
          label: this.t('insights.quota_value.metric.progress.label'),
          value: `${primaryValidCycleCount} / 2`,
          detail: this.t('insights.quota_value.metric.progress.detail'),
        },
        {
          id: 'threshold',
          label: this.t('insights.quota_value.metric.threshold.label'),
          value: `≥${QUOTA_VALUE_MIN_USED_PCT}%`,
          detail: this.filteredLowSampleCount > 0
            ? this.t('insights.quota_value.metric.threshold.detail_filtered', { filtered: this.filteredLowSampleCount })
            : this.t('insights.quota_value.metric.threshold.detail'),
        },
        {
          id: 'observed_pools',
          label: this.t('insights.quota_value.metric.observed_pools.label'),
          value: `${series.length}`,
          detail: this.t('insights.quota_value.metric.observed_pools.detail'),
        },
      ];
    } else {
      headlineValue = '0 / 2';
      headlineUnit = this.t('insights.quota_value.cycles_unit');
      narrative.push(this.t('insights.quota_value.empty_detail', { minPct: QUOTA_VALUE_MIN_USED_PCT }));
      metrics = [
        {
          id: 'sampling_progress',
          label: this.t('insights.quota_value.metric.progress.label'),
          value: '0 / 2',
          detail: this.t('insights.quota_value.metric.progress.detail'),
        },
        {
          id: 'threshold',
          label: this.t('insights.quota_value.metric.threshold.label'),
          value: `≥${QUOTA_VALUE_MIN_USED_PCT}%`,
          detail: this.t('insights.quota_value.metric.threshold.detail'),
        },
        {
          id: 'observed_pools',
          label: this.t('insights.quota_value.metric.observed_pools.label'),
          value: '0',
          detail: this.t('insights.quota_value.metric.observed_pools.detail'),
        },
      ];
    }

    const sparkline = primary
      ? (primary.avg_implied_full_usd !== null
          ? downsampleSparkline(primary.points.filter(p => !p.is_partial_pricing && p.implied_full_usd !== null).map(p => p.implied_full_usd!))
          : downsampleSparkline(primary.points.map(p => p.implied_full_tokens)))
      : [];

    const insights: InsightTakeaway[] = [];
    if (narrative[0]) {
      insights.push({
        id: 'key_takeaway',
        kind: 'highlight',
        title: status === 'ready'
          ? this.t('insights.quota_value.takeaway.avg.title')
          : this.t('insights.quota_value.takeaway.collecting.title'),
        detail: narrative[0],
      });
    }
    if (narrative[1]) {
      insights.push({
        id: 'secondary_note',
        kind: 'benchmark',
        title: primary?.high_cache_dip_note
          ? this.t('insights.quota_value.takeaway.high_cache.title')
          : this.t('insights.quota_value.takeaway.multi_account.title'),
        detail: narrative[1],
      });
    }

    return {
      id: 'quota_value',
      title: this.t('insights.card.quota_value.title'),
      subtitle: this.t('insights.card.quota_value.subtitle'),
      headline_value: headlineValue,
      headline_unit: headlineUnit,
      summary_line: summaryLine,
      badge,
      metrics,
      insights,
      sparkline,
      narrative,
      has_data: status === 'ready',
      data: {
        status,
        valid_cycle_count: primaryValidCycleCount,
        primary_valid_cycle_count: primaryValidCycleCount,
        total_valid_cycle_count: totalValidCycleCount,
        total_snapshot_count: this.totalSnapshotCount,
        filtered_low_sample_count: this.filteredLowSampleCount,
        min_used_pct_threshold: QUOTA_VALUE_MIN_USED_PCT,
        scope_mode: 'account_global',
        scope_ignores_env_filter: this.filterEnvId !== 'all',
        multi_account_isolated: multiAccountIsolated,
        observed_account_count: observedAccounts.size,
        preview_point: previewPoint,
        series,
        series_summaries: seriesSummaries,
      },
    };
  }

  private buildComputeValueCard(): InsightCard<ComputeValueCardData> {
    const pricingCoverage: ComputeValueCardData['pricing_coverage'] =
      this.totalRequests === 0
        ? 'empty'
        : this.pricedRequests === 0
          ? 'unpriced'
          : this.unpricedRequests > 0
            ? 'partial'
            : 'full';

    // A03.1 & A03.2 & D10: 统一使用普通输入同价基线（usd + readSaved - writePremium）、有符号净影响及整数分最大余数闭合，
    // 严格保证每桶与总计满足 net + saved === gross 且分桶之和 === 总计；全未计价桶标 pricing_status='unpriced'、save_pct=null。
    const sortedComputeRows = [...this.computeBuckets.values()].sort((a, b) => a.key.localeCompare(b.key));
    const bucketComputedMeta = sortedComputeRows.map(b => {
      const pricingStatus: ComputeValueBucket['pricing_status'] =
        b.requests === 0
          ? 'empty'
          : b.pricedRequests === 0
            ? 'unpriced'
            : b.pricedRequests < b.requests
              ? 'partial'
              : 'full';
      const signedNetSavedRaw = pricingStatus === 'unpriced' || pricingStatus === 'empty'
        ? 0
        : (b.cacheReadSavedUsd - b.cacheWritePremiumUsd);
      const netRaw = pricingStatus === 'unpriced' || pricingStatus === 'empty' ? 0 : b.usd;
      const grossRaw = pricingStatus === 'unpriced' || pricingStatus === 'empty'
        ? 0
        : Math.max(0, netRaw + signedNetSavedRaw);
      const savePct = pricingStatus === 'unpriced' || pricingStatus === 'empty'
        ? null
        : (grossRaw > 0 ? round1((signedNetSavedRaw / grossRaw) * 100) : 0);
      return { b, pricingStatus, netRaw, signedNetSavedRaw, grossRaw, savePct };
    });

    const totalPositiveSavedRaw = this.totalCacheReadSavedUsd + this.totalCacheWriteSavedUsd;
    const totalNegativePremRaw = this.totalCacheReadPremiumUsd + this.totalCacheWritePremiumUsd;
    const totalNetSavedRaw = totalPositiveSavedRaw - totalNegativePremRaw;
    const totalGrossRaw = Math.max(0, this.totalUsd + totalNetSavedRaw);
    const totalNetCents = Math.round(this.totalUsd * 100);
    const totalReadSavedCents = Math.max(0, Math.round(totalPositiveSavedRaw * 100));
    const totalReadSavedOnlyCents = Math.max(0, Math.round(this.totalCacheReadSavedUsd * 100));
    const totalReadPremiumCents = Math.max(0, Math.round(this.totalCacheReadPremiumUsd * 100));
    const totalWriteSavedCents = Math.max(0, Math.round(this.totalCacheWriteSavedUsd * 100));
    const strictWritePremCents = Math.max(0, Math.round(this.totalCacheWritePremiumUsd * 100));
    let totalWritePremCents = Math.max(0, Math.round(totalNegativePremRaw * 100));
    if (totalNetCents + totalReadSavedCents - totalWritePremCents < 0) {
      totalWritePremCents = totalNetCents + totalReadSavedCents;
    }
    const totalSavedCents = totalReadSavedCents - totalWritePremCents;
    const totalGrossCents = totalNetCents + totalSavedCents;

    const netCentsByBucket = allocateClosedCents(
      bucketComputedMeta.map(x => ({ key: x.b.key, rawUsd: x.netRaw })),
      totalNetCents,
    );
    const readSavedCentsByBucket = allocateClosedCents(
      bucketComputedMeta.map(x => ({
        key: x.b.key,
        rawUsd: x.pricingStatus === 'unpriced' || x.pricingStatus === 'empty' ? 0 : x.b.cacheReadSavedUsd,
      })),
      totalReadSavedCents,
    );
    const writePremCentsByBucket = allocateClosedCents(
      bucketComputedMeta.map(x => ({
        key: x.b.key,
        rawUsd: x.pricingStatus === 'unpriced' || x.pricingStatus === 'empty' ? 0 : x.b.cacheWritePremiumUsd,
      })),
      totalWritePremCents,
    );
    // Guard against isolated -1¢ bucket gross under rounding edge cases by shifting writePrem cent to a surplus bucket
    for (const x of bucketComputedMeta) {
      const k = x.b.key;
      const uC = netCentsByBucket.get(k) ?? 0;
      const rC = readSavedCentsByBucket.get(k) ?? 0;
      let wC = writePremCentsByBucket.get(k) ?? 0;
      while (uC + rC - wC < 0 && wC > 0) {
        const donor = bucketComputedMeta.find(other => {
          if (other.b.key === k || other.pricingStatus === 'unpriced' || other.pricingStatus === 'empty') return false;
          if (other.b.cacheWritePremiumUsd <= 0) return false;
          const ou = netCentsByBucket.get(other.b.key) ?? 0;
          const or = readSavedCentsByBucket.get(other.b.key) ?? 0;
          const ow = writePremCentsByBucket.get(other.b.key) ?? 0;
          return ou + or - (ow + 1) >= 0;
        });
        if (!donor) break;
        wC -= 1;
        writePremCentsByBucket.set(k, wC);
        writePremCentsByBucket.set(donor.b.key, (writePremCentsByBucket.get(donor.b.key) ?? 0) + 1);
      }
    }
    const fromCents = (c: number) => {
      const v = c / 100;
      return Object.is(v, -0) ? 0 : v;
    };

    const buckets: ComputeValueBucket[] = bucketComputedMeta.map(({ b, pricingStatus, savePct }) => {
      const usdCents = netCentsByBucket.get(b.key) ?? 0;
      const readCents = readSavedCentsByBucket.get(b.key) ?? 0;
      const writeCents = writePremCentsByBucket.get(b.key) ?? 0;
      const savedCents = readCents - writeCents;
      const grossCents = usdCents + savedCents;
      return {
        key: b.key,
        label: b.label,
        usd: fromCents(usdCents),
        cache_saved_usd: fromCents(savedCents),
        gross_usd: fromCents(grossCents),
        save_pct: savePct,
        tokens: b.tokens,
        requests: b.requests,
        priced_requests: b.pricedRequests,
        priced_tokens: b.pricedTokens,
        pricing_status: pricingStatus,
        cache_read_saved_usd: fromCents(readCents),
        cache_write_premium_usd: fromCents(writeCents),
      };
    });

    const cacheSavePct = totalGrossRaw > 0 ? round1((totalNetSavedRaw / totalGrossRaw) * 100) : 0;
    const compressionRatio =
      this.totalUsd > 0 && totalNetSavedRaw > 0
        ? Math.min(99, round1(totalGrossRaw / this.totalUsd))
        : null;

    const totalUsd = fromCents(totalNetCents);
    const totalSaved = fromCents(totalSavedCents);
    const totalGross = fromCents(totalGrossCents);
    const pricedTokenPct = this.totalTokens > 0 ? round1((this.pricedTokens / this.totalTokens) * 100) : 0;
    const effectiveUsdPer1M = this.pricedTokens > 0 && this.pricedRequests > 0
      ? round2(this.totalUsd / (this.pricedTokens / 1_000_000))
      : null;

    // D11: Select peak bucket using unrounded raw USD so micro-amount ordering follows true spend
    let peak: ComputeValueBucket | null = null;
    let peakRawUsd = 0;
    if (pricingCoverage !== 'unpriced') {
      for (let i = 0; i < buckets.length; i++) {
        const b = buckets[i]!;
        const rawUsd = bucketComputedMeta[i]!.netRaw;
        if (rawUsd > 0 && (!peak || rawUsd > peakRawUsd)) {
          peak = b;
          peakRawUsd = rawUsd;
        }
      }
    }

    // E05/D11: Close 4-part cost breakdown cents strictly to total_usd and tie read/write cents to bucket totals
    const rawBreakdownSum = this.totalOutputUsd + this.totalInputUsd + this.totalCacheWriteUsd + this.totalCacheReadUsd;
    const targetPartCents = Math.abs(rawBreakdownSum - this.totalUsd) < 1e-6
      ? totalNetCents
      : Math.max(0, Math.round(rawBreakdownSum * 100));
    const partCents = allocateClosedCents(
      [
        { key: '1_output', rawUsd: this.totalOutputUsd },
        { key: '2_input', rawUsd: this.totalInputUsd },
        { key: '3_cache_write', rawUsd: this.totalCacheWriteUsd },
        { key: '4_cache_read', rawUsd: this.totalCacheReadUsd },
      ],
      targetPartCents,
    );
    const costBreakdown: ComputeCostBreakdown = {
      output_usd: fromCents(partCents.get('1_output') ?? 0),
      input_usd: fromCents(partCents.get('2_input') ?? 0),
      cache_write_usd: fromCents(partCents.get('3_cache_write') ?? 0),
      cache_read_usd: fromCents(partCents.get('4_cache_read') ?? 0),
      cache_read_gross_saved_usd: fromCents(totalReadSavedOnlyCents),
      cache_read_premium_usd: fromCents(totalReadPremiumCents),
      cache_write_saved_usd: fromCents(totalWriteSavedCents),
      cache_write_premium_usd: fromCents(strictWritePremCents),
      net_cache_saved_usd: totalSaved,
      has_breakdown: this.hasAnyCostBreakdown,
    };

    const byModelCost: ComputeModelCostEntry[] = [...this.modelTotals.entries()]
      .filter(([, s]) => s.usd > 0 || s.pricedTokens > 0)
      .map(([model, s]) => {
        const displayName = this.reportModelLabelResolver(model);
        return {
          model: sanitizePublicModelId(model),
          display_name: displayName,
          short_name: buildShortModelName(displayName),
          usd: s.usd > 0 && s.usd < 0.005 ? Math.round(s.usd * 10000) / 10000 : round2(s.usd),
          usd_share_pct: this.totalUsd > 0 ? round1((s.usd / this.totalUsd) * 100) : 0,
          token_share_pct: this.totalTokens > 0 ? round1((s.tokens / this.totalTokens) * 100) : 0,
          effective_usd_per_1m: s.pricedTokens > 0 ? round2(s.usd / (s.pricedTokens / 1_000_000)) : null,
          cache_hit_pct: s.prompt > 0 ? round1((s.cached / s.prompt) * 100) : 0,
        };
      })
      .sort((a, b) => b.usd - a.usd || b.token_share_pct - a.token_share_pct || a.model.localeCompare(b.model))
      .slice(0, 5);

    const accountTypeShare =
      this.consumerTokens > 0 && this.enterpriseVertexTokens > 0
        ? {
            consumer_tokens: this.consumerTokens,
            enterprise_vertex_tokens: this.enterpriseVertexTokens,
            consumer_usd: round2(this.consumerUsd),
            enterprise_vertex_usd: round2(this.enterpriseVertexUsd),
          }
        : undefined;

    const narrative: string[] = [];
    if (pricingCoverage === 'unpriced') {
      narrative.push(
        this.t('insights.compute_value.narrative_unpriced', {
          requests: this.totalRequests.toLocaleString('en-US'),
          tokens: formatCompactTokens(this.totalTokens),
        }),
      );
    } else if (this.totalRequests > 0) {
      // E07: Distinguish positive savings, net write premium (<0), and flat (=0) to avoid double-negative copy
      if (totalSaved > 0) {
        narrative.push(
          this.t('insights.compute_value.narrative_total', {
            usd: formatUsd(totalUsd),
            saved: formatUsd(totalSaved),
            savePct: cacheSavePct,
          }),
        );
      } else if (totalSaved < 0) {
        const writeDrivenPremium = this.totalCacheWriteTokens > 0 && strictWritePremCents >= totalReadPremiumCents && strictWritePremCents > 0;
        narrative.push(
          this.t(
            writeDrivenPremium
              ? 'insights.compute_value.narrative_total_premium'
              : 'insights.compute_value.narrative_total_net_cost',
            {
              usd: formatUsd(totalUsd),
              premium: formatUsd(Math.abs(totalSaved)),
              premiumPct: Math.abs(cacheSavePct),
            },
          ),
        );
      } else {
        narrative.push(
          this.t('insights.compute_value.narrative_total_plain', {
            usd: formatUsd(totalUsd),
            tokens: formatCompactTokens(this.totalTokens),
          }),
        );
      }
      if (peak && peak.usd > 0) {
        narrative.push(
          this.t('insights.compute_value.narrative_peak', {
            label: peak.label,
            usd: formatUsd(peak.usd),
            tokens: formatCompactTokens(peak.tokens),
          }),
        );
      }
    } else {
      narrative.push(this.t('insights.common.no_data'));
    }

    const badge = pricingCoverage === 'unpriced'
      ? this.t('insights.compute_value.unpriced')
      : totalSaved > 0
        ? this.t('insights.compute_value.badge_saved', { pct: cacheSavePct })
        : this.totalRequests > 0
          ? formatCompactTokens(this.totalTokens)
          : this.t('insights.common.no_data_short');

    const metrics: InsightMetricPill[] = pricingCoverage === 'unpriced'
      ? [
          {
            id: 'unpriced_tokens',
            label: this.t('insights.compute_value.metric.unpriced_tokens.label'),
            value: formatCompactTokens(this.unpricedTokens),
            detail: this.t('insights.compute_value.metric.unpriced_tokens.detail', { count: this.unpricedModels.size }),
          },
          {
            id: 'effective_rate',
            label: this.t('insights.compute_value.metric.effective_rate.label'),
            value: '—',
            detail: this.t('insights.compute_value.unpriced'),
          },
          {
            id: 'total_calls',
            label: this.t('insights.compute_value.metric.calls.label'),
            value: this.totalRequests.toLocaleString('en-US'),
            detail: this.t('insights.compute_value.metric.calls.detail'),
          },
        ]
      : [
          {
            id: 'pre_cache_cost',
            label: this.t('insights.compute_value.metric.pre_cache.label'),
            value: totalGross > 0 ? formatUsd(totalGross) : '—',
            detail: this.totalRequests > 0
              ? (pricingCoverage === 'partial'
                  ? this.t('insights.compute_value.metric.pre_cache.detail_partial', { pct: pricedTokenPct })
                  : this.t('insights.compute_value.metric.pre_cache.detail', { tokens: formatCompactTokens(this.totalTokens) }))
              : '—',
          },
          {
            id: 'cache_cut',
            label: this.t('insights.compute_value.metric.cache_cut.label'),
            value: totalSaved > 0 ? `${cacheSavePct}%` : '—',
            detail: compressionRatio && compressionRatio >= 1.2
              ? this.t('insights.compute_value.metric.cache_cut.detail_ratio', { ratio: compressionRatio })
              : this.t('insights.compute_value.metric.cache_cut.detail'),
          },
          {
            id: 'peak_period',
            label: this.t('insights.compute_value.metric.peak.label'),
            value: peak ? formatUsd(peak.usd) : '—',
            detail: peak ? `${peak.label} · ${formatCompactTokens(peak.tokens)}` : '—',
          },
        ];

    const insights: InsightTakeaway[] = [];
    if (narrative[0]) {
      insights.push({
        id: 'key_takeaway',
        kind: 'highlight',
        title: pricingCoverage === 'unpriced'
          ? this.t('insights.compute_value.takeaway.unpriced.title')
          : totalSaved > 0
            ? this.t('insights.compute_value.takeaway.saved.title', { pct: cacheSavePct })
            : this.t('insights.compute_value.takeaway.spend.title'),
        detail: narrative[0],
      });
    }
    if (narrative[1]) {
      insights.push({
        id: 'peak_window',
        kind: 'benchmark',
        title: this.t('insights.compute_value.takeaway.peak.title'),
        detail: narrative[1],
      });
    }

    const headlineValue = pricingCoverage === 'empty'
      ? '—'
      : pricingCoverage === 'unpriced'
        ? this.t('insights.compute_value.unpriced')
        : formatUsd(totalUsd);
    const headlineUnit = pricingCoverage !== 'unpriced' && totalSaved > 0
      ? this.t('insights.compute_value.saved_unit', { saved: formatUsd(totalSaved) })
      : '';
    const summaryLine = pricingCoverage === 'empty'
      ? this.t('insights.common.no_data')
      : pricingCoverage === 'unpriced'
        ? this.t('insights.compute_value.summary_unpriced', { count: this.unpricedModels.size })
        : totalSaved > 0
          ? (compressionRatio && compressionRatio >= 1.2
              ? this.t('insights.compute_value.summary_ratio', { gross: formatUsd(totalGross), ratio: compressionRatio })
              : this.t('insights.compute_value.summary_saved', { saved: formatUsd(totalSaved), pct: cacheSavePct }))
          : this.t('insights.compute_value.summary_plain', { tokens: formatCompactTokens(this.totalTokens) });

    const subTakeaways: Record<string, string> = {};
    if (narrative[0]) {
      subTakeaways.bill_compare = narrative[0];
    }
    if (pricingCoverage !== 'unpriced' && pricingCoverage !== 'empty' && totalGross > 0) {
      if (totalSaved > 0) {
        subTakeaways.save_rate = this.t('insights.compute_value.sub_takeaway.save_rate', {
          gross: formatUsd(totalGross),
          net: formatUsd(totalUsd),
          savePct: cacheSavePct,
        });
      } else if (totalSaved < 0) {
        subTakeaways.save_rate = this.t('insights.compute_value.sub_takeaway.save_rate_premium', {
          gross: formatUsd(totalGross),
          net: formatUsd(totalUsd),
          premiumPct: Math.abs(cacheSavePct),
        });
      } else {
        subTakeaways.save_rate = this.t('insights.compute_value.sub_takeaway.save_rate_flat', {
          gross: formatUsd(totalGross),
          net: formatUsd(totalUsd),
        });
      }
    }
    if (costBreakdown.has_breakdown) {
      const parts = [
        { label: this.tApp('insights.ui.micro.output_tokens'), usd: costBreakdown.output_usd },
        { label: this.tApp('insights.ui.micro.uncached_input'), usd: costBreakdown.input_usd },
        { label: this.tApp('insights.ui.micro.cache_write'), usd: costBreakdown.cache_write_usd },
        { label: this.tApp('insights.ui.micro.cached_read'), usd: costBreakdown.cache_read_usd },
      ];
      const sumPartUsd = parts.reduce((s, x) => s + Math.max(0, x.usd), 0);
      const topPart = [...parts].sort((a, b) => b.usd - a.usd)[0];
      if (topPart && sumPartUsd > 0 && topPart.usd > 0) {
        subTakeaways.cost_breakdown = this.t('insights.compute_value.sub_takeaway.cost_breakdown', {
          topPart: topPart.label,
          topPct: round1((topPart.usd / sumPartUsd) * 100),
          topUsd: formatUsd(topPart.usd),
        });
      }
    }

    return {
      id: 'compute_value',
      title: this.t('insights.card.compute_value.title'),
      subtitle: this.t('insights.card.compute_value.subtitle'),
      headline_value: headlineValue,
      headline_unit: headlineUnit,
      summary_line: summaryLine,
      badge,
      metrics,
      insights,
      ...(Object.keys(subTakeaways).length > 0 ? { sub_takeaways: subTakeaways } : {}),
      sparkline: pricingCoverage === 'unpriced' ? [] : downsampleSparkline(buckets.map(b => b.usd)),
      narrative,
      has_data: this.totalRequests > 0,
      data: {
        granularity: this.granularity,
        total_usd: totalUsd,
        total_cache_saved_usd: totalSaved,
        total_gross_usd: totalGross,
        cache_save_pct: cacheSavePct,
        compression_ratio: compressionRatio,
        effective_usd_per_1m: effectiveUsdPer1M,
        priced_token_pct: pricedTokenPct,
        unpriced_tokens: this.unpricedTokens,
        priced_requests: this.pricedRequests,
        unpriced_requests: this.unpricedRequests,
        unpriced_model_count: this.unpricedModels.size,
        pricing_coverage: pricingCoverage,
        cost_breakdown: costBreakdown,
        ...(accountTypeShare ? { account_type_share: accountTypeShare } : {}),
        by_model_cost: byModelCost,
        peak_bucket: peak,
        buckets,
      },
    };
  }

  private buildModelMixCard(sessionAnalytics: ReturnType<InsightsAccumulator['analyzeOrderedSessions']>): InsightCard<ModelMixCardData> {
    const rawEntries = [...this.modelTotals.entries()]
      .sort((a, b) => b[1].tokens - a[1].tokens || b[1].requests - a[1].requests || a[0].localeCompare(b[0]));

    const avgGlobalTurns = sessionAnalytics.trackedSessions > 0
      ? this.trackedRequestsCount / sessionAnalytics.trackedSessions
      : 0;

    const entries: ModelMixEntry[] = rawEntries.map(([model, stats], idx) => {
      const displayName = this.reportModelLabelResolver(model);
      const shortName = buildShortModelName(displayName);
      const sharePct = this.totalTokens > 0 ? round1((stats.tokens / this.totalTokens) * 100) : 0;
      const reqSharePct = this.totalRequests > 0 ? (stats.requests / this.totalRequests) * 100 : 0;
      const tagged = stats.effortDeep + stats.effortMedium + stats.effortLight;
      const deepThinkingSharePct = tagged > 0 && stats.requests > 0
        ? round1((stats.effortDeep / stats.requests) * 100)
        : null;
      const effortProfile: ModelEffortProfile = stats.requests > 0
        ? (() => {
            const closed = allocateClosedSharesTenths([
              { key: 'deep', value: stats.effortDeep },
              { key: 'medium', value: stats.effortMedium },
              { key: 'light', value: stats.effortLight },
              { key: 'untagged', value: stats.effortUntagged },
            ]);
            return {
              deep_pct: closed.deep ?? 0,
              medium_pct: closed.medium ?? 0,
              light_pct: closed.light ?? 0,
              untagged_pct: closed.untagged ?? 0,
            };
          })()
        : { deep_pct: 0, medium_pct: 0, light_pct: 0, untagged_pct: 0 };

      const modelStat = sessionAnalytics.modelSessionStats.get(model);
      const modelSessionCount = modelStat?.sessions ?? 0;
      const avgSessionTurns = modelSessionCount > 0
        ? round1(modelStat!.turnsSum / modelSessionCount)
        : 0;

      let roleId: ModelRoleId = 'balanced';
      if (this.sshTokens > 0 && stats.tokens > 0 && stats.sshTokens / stats.tokens >= 0.5) {
        roleId = 'remote_specialist';
      } else if (deepThinkingSharePct !== null && tagged / Math.max(1, stats.requests) >= 0.3 && deepThinkingSharePct >= 50) {
        roleId = 'deep_reasoner';
      } else if (avgSessionTurns >= 12 || (avgGlobalTurns > 0 && avgSessionTurns >= avgGlobalTurns * 1.35 && avgSessionTurns >= 8)) {
        roleId = 'long_thread_partner';
      } else if (reqSharePct - sharePct >= 10 || (modelSessionCount >= 3 && avgSessionTurns <= 4)) {
        roleId = 'quick_responder';
      } else if (idx === 0) {
        roleId = 'primary_workhorse';
      }

      const modelPricingStatus: 'full' | 'partial' | 'unpriced' =
        stats.pricedRequests === 0
          ? 'unpriced'
          : stats.pricedRequests < stats.requests
            ? 'partial'
            : 'full';
      const modelPricedTokenPct = stats.tokens > 0 ? round1((stats.pricedTokens / stats.tokens) * 100) : 0;

      return {
        model: sanitizePublicModelId(model),
        display_name: displayName,
        short_name: shortName,
        tokens: stats.tokens,
        requests: stats.requests,
        usd: round2(stats.usd),
        pricing_status: modelPricingStatus,
        priced_token_pct: modelPricedTokenPct,
        share_pct: sharePct,
        role_id: roleId,
        role_label: this.t(`insights.model_mix.role.${roleId}`),
        avg_tokens_per_call: stats.requests > 0 ? Math.round(stats.tokens / stats.requests) : 0,
        avg_output_tokens: stats.requests > 0 ? Math.round(stats.outputTokens / stats.requests) : 0,
        avg_session_turns: avgSessionTurns,
        deep_thinking_share_pct: deepThinkingSharePct,
        effort_profile: effortProfile,
      };
    });

    const topModels = entries.slice(0, 8);
    const trendRawModels = rawEntries.slice(0, MODEL_MIX_TREND_SERIES_LIMIT).map(([m]) => m);
    const trendModels = trendRawModels.map(m => sanitizePublicModelId(m));
    const trendRawToPublic = new Map<string, string>(trendRawModels.map((m, i) => [m, trendModels[i]!]));
    const trendSet = new Set(trendRawModels);
    let hasOtherTrendSeries = false;

    const trendBuckets: ModelMixTrendBucket[] = [...this.modelTrendBuckets.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([key, bucket]) => {
        if (bucket.total <= 0) {
          return { key, label: bucket.label, total_tokens: 0, requests: bucket.requests, is_empty: true, shares: {} };
        }
        const items: Array<{ key: string; value: number }> = [];
        let otherTokens = 0;
        for (const [m, tok] of bucket.byModel.entries()) {
          if (trendSet.has(m)) {
            items.push({ key: trendRawToPublic.get(m) ?? sanitizePublicModelId(m), value: tok });
          } else {
            otherTokens += tok;
          }
        }
        if (otherTokens > 0) {
          items.push({ key: '__other__', value: otherTokens });
        }
        const shares = allocateClosedSharesTenths(items);
        if ((shares.__other__ ?? 0) > 0) {
          hasOtherTrendSeries = true;
        }
        return { key, label: bucket.label, total_tokens: bucket.total, requests: bucket.requests, shares };
      });

    // D18: Primary model migration pivot detection based on full-model strict bucket ranking
    const findStrictLeader = (byModel: Map<string, number>): { topModel: string | null; topTokens: number; isTie: boolean } => {
      let topModel: string | null = null;
      let topTokens = 0;
      let isTie = false;
      for (const [m, tok] of byModel.entries()) {
        if (tok <= 0) continue;
        if (tok > topTokens) {
          topTokens = tok;
          topModel = m;
          isTie = false;
        } else if (tok === topTokens) {
          isTie = true;
        }
      }
      if (topTokens <= 0 || isTie) {
        return { topModel: null, topTokens, isTie };
      }
      return { topModel, topTokens, isTie: false };
    };

    let primaryShift: ModelPrimaryShift | null = null;
    let unconfirmedShift: { early: string; late: string } | null = null;
    const nonEmptyTrend = trendBuckets.filter(b => b.total_tokens > 0);
    const bucketLeaders = nonEmptyTrend.map(b => {
      const rawB = this.modelTrendBuckets.get(b.key);
      return rawB ? findStrictLeader(rawB.byModel).topModel : null;
    });
    if (nonEmptyTrend.length >= 3 && entries.length >= 2) {
      const segLen = Math.max(1, Math.floor(nonEmptyTrend.length / 3));
      const sumWindow = (slice: ModelMixTrendBucket[]) => {
        const totals = new Map<string, number>();
        let sumTok = 0;
        for (const b of slice) {
          sumTok += b.total_tokens;
          const rawB = this.modelTrendBuckets.get(b.key);
          if (!rawB) continue;
          for (const [m, tok] of rawB.byModel.entries()) {
            totals.set(m, (totals.get(m) ?? 0) + tok);
          }
        }
        const leader = findStrictLeader(totals);
        return { topModel: leader.topModel ?? '', isTie: leader.isTie, totals, sumTok };
      };
      const earlySlice = nonEmptyTrend.slice(0, segLen);
      const lateSlice = nonEmptyTrend.slice(-segLen);
      const early = sumWindow(earlySlice);
      const late = sumWindow(lateSlice);
      if (early.topModel && late.topModel && early.topModel !== late.topModel && early.sumTok > 0 && late.sumTok > 0) {
        const earlyNewShare = ((early.totals.get(late.topModel) ?? 0) / early.sumTok) * 100;
        const lateNewShare = ((late.totals.get(late.topModel) ?? 0) / late.sumTok) * 100;
        const deltaPp = round1(lateNewShare - earlyNewShare);
        const earlySliceReqs = earlySlice.reduce((s, b) => s + b.requests, 0);
        const lateSliceReqs = lateSlice.reduce((s, b) => s + b.requests, 0);
        const earlyLeadCount = bucketLeaders.slice(0, segLen).filter(m => m === early.topModel).length;
        const lateLeadCount = bucketLeaders.slice(-segLen).filter(m => m === late.topModel).length;
        // D16: Require minimum call depth (>=2 calls in both early & late phases) so 1-call sparse weeks never trigger primary_shift
        const hasSustainedMajority =
          earlySliceReqs >= 2 &&
          lateSliceReqs >= 2 &&
          earlyLeadCount * 2 > earlySlice.length &&
          lateLeadCount * 2 > lateSlice.length;
        if (deltaPp >= 10 && hasSustainedMajority) {
          // Find the start of the final contiguous run where late.topModel is the strict overall bucket leader
          let lastLeadIdx = -1;
          for (let idx = nonEmptyTrend.length - 1; idx >= 0; idx--) {
            if (bucketLeaders[idx] === late.topModel) {
              lastLeadIdx = idx;
              break;
            }
          }
          if (lastLeadIdx >= 0) {
            let pivotIdx = lastLeadIdx;
            while (pivotIdx > 0 && bucketLeaders[pivotIdx - 1] === late.topModel) {
              pivotIdx -= 1;
            }
            const pivot = nonEmptyTrend[pivotIdx]!;
            primaryShift = {
              from_model: sanitizePublicModelId(early.topModel),
              from_display_name: this.reportModelLabelResolver(early.topModel),
              to_model: sanitizePublicModelId(late.topModel),
              to_display_name: this.reportModelLabelResolver(late.topModel),
              pivot_bucket_key: pivot.key,
              pivot_bucket_label: pivot.label,
              delta_pp: deltaPp,
            };
          }
        } else if (deltaPp >= 10) {
          unconfirmedShift = {
            early: this.reportModelLabelResolver(early.topModel),
            late: this.reportModelLabelResolver(late.topModel),
          };
        }
      }
    }

    const effortBreakdown: EffortShareEntry[] = [...this.effortMap.entries()]
      .map(([effort, stats]) => ({
        effort,
        requests: stats.requests,
        tokens: stats.tokens,
        share_pct: this.totalRequests > 0 ? round1((stats.requests / this.totalRequests) * 100) : 0,
      }))
      .sort((a, b) => b.requests - a.requests || b.tokens - a.tokens || a.effort.localeCompare(b.effort));

    const taggedEffortRequestPct = this.totalRequests > 0
      ? round1((this.taggedEffortRequests / this.totalRequests) * 100)
      : 0;
    const deepThinkingSharePct = this.taggedEffortRequests > 0 && this.totalRequests > 0
      ? round1((this.deepEffortRequests / this.totalRequests) * 100)
      : null;
    const effortSummary: ModelEffortProfile = this.totalRequests > 0
      ? (() => {
          const closed = allocateClosedSharesTenths([
            { key: 'deep', value: this.deepEffortRequests },
            { key: 'medium', value: this.mediumEffortRequests },
            { key: 'light', value: this.lightEffortRequests },
            { key: 'untagged', value: Math.max(0, this.totalRequests - this.taggedEffortRequests) },
          ]);
          return {
            deep_pct: closed.deep ?? 0,
            medium_pct: closed.medium ?? 0,
            light_pct: closed.light ?? 0,
            untagged_pct: closed.untagged ?? 0,
          };
        })()
      : { deep_pct: 0, medium_pct: 0, light_pct: 0, untagged_pct: 0 };

    const modelEffortShares: ModelEffortShareRow[] = topModels.slice(0, 6).map(m => ({
      model: m.model,
      display_name: m.display_name,
      short_name: m.short_name,
      requests: m.requests,
      deep_pct: m.effort_profile.deep_pct,
      medium_pct: m.effort_profile.medium_pct,
      light_pct: m.effort_profile.light_pct,
      untagged_pct: m.effort_profile.untagged_pct,
      deep_thinking_share_pct: m.deep_thinking_share_pct,
    }));

    // Effective model count N_eff = 1 / sum(p_i^2)
    let hhi = 0;
    for (const e of entries) {
      if (this.totalTokens > 0) {
        const p = e.tokens / this.totalTokens;
        hhi += p * p;
      }
    }
    const effectiveModelCount = hhi > 0 ? round1(1 / hhi) : 0;
    const top1Share = topModels[0]?.share_pct ?? 0;
    const top2Share = round1(top1Share + (topModels[1]?.share_pct ?? 0));

    let affinityArchetype: ModelAffinityArchetype = 'primary_plus';
    if (entries.length <= 1 || top1Share >= 75) {
      affinityArchetype = primaryShift ? 'transitioning' : 'single_focus';
    } else if (primaryShift) {
      affinityArchetype = 'transitioning';
    } else if (top2Share >= 80 && (topModels[1]?.share_pct ?? 0) >= 15) {
      affinityArchetype = 'dual_core';
    } else if (effectiveModelCount >= 2.6 && top1Share < 55) {
      affinityArchetype = 'multi_router';
    }
    const affinityLabel = this.t(`insights.model_mix.affinity.${affinityArchetype}`);

    const primary = topModels[0] ?? null;
    const narrative: string[] = [];
    if (primary) {
      narrative.push(
        this.t('insights.model_mix.narrative_primary', {
          model: primary.display_name,
          share: primary.share_pct,
          requests: primary.requests.toLocaleString('en-US'),
        }),
      );
      if (primaryShift) {
        narrative.push(
          this.t('insights.model_mix.narrative_shift', {
            bucket: primaryShift.pivot_bucket_label,
            from: primaryShift.from_display_name,
            to: primaryShift.to_display_name,
            delta: primaryShift.delta_pp,
          }),
        );
      } else if (deepThinkingSharePct !== null && deepThinkingSharePct >= 15) {
        narrative.push(
          this.t('insights.model_mix.narrative_thinking', {
            share: deepThinkingSharePct,
          }),
        );
      } else if (sessionAnalytics.handoffPairs.length > 0 && sessionAnalytics.multiModelSessionPct >= 10) {
        const topPair = sessionAnalytics.handoffPairs[0]!;
        narrative.push(
          this.t('insights.model_mix.narrative_handoff', {
            pct: sessionAnalytics.multiModelSessionPct,
            from: topPair.from_display_name,
            to: topPair.to_display_name,
            count: topPair.count.toLocaleString('en-US'),
          }),
        );
      } else if (topModels.length >= 2) {
        narrative.push(
          this.t('insights.model_mix.narrative_runner_up', {
            count: entries.length,
            second: topModels[1]!.display_name,
            share: topModels[1]!.share_pct,
          }),
        );
      }
    } else {
      narrative.push(this.t('insights.common.no_data'));
    }

    const sparkline = primary
      ? downsampleSparkline(nonEmptyTrend.map(b => b.shares[primary.model] ?? 0))
      : [];

    const badge = entries.length > 0
      ? affinityLabel
      : this.t('insights.common.no_data_short');

    const topHandoff = sessionAnalytics.handoffPairs[0] ?? null;
    const metrics: InsightMetricPill[] = [
      {
        id: 'active_models',
        label: this.t('insights.model_mix.metric.models.label'),
        value: entries.length > 0 ? `${entries.length}` : '—',
        detail: this.totalRequests > 0
          ? this.t('insights.model_mix.metric.models.detail', {
              calls: this.totalRequests.toLocaleString('en-US'),
              eff: effectiveModelCount,
            })
          : '—',
      },
      {
        id: 'deep_thinking',
        label: this.t('insights.model_mix.metric.thinking.label'),
        value: deepThinkingSharePct !== null ? `${deepThinkingSharePct}%` : '—',
        detail: deepThinkingSharePct !== null
          ? this.t('insights.model_mix.metric.thinking.detail')
          : this.t('insights.model_mix.metric.thinking.detail_untagged'),
      },
      topHandoff && sessionAnalytics.multiModelSessionPct >= 10
        ? {
            id: 'handoff',
            label: this.t('insights.model_mix.metric.handoff.label'),
            value: `${sessionAnalytics.multiModelSessionPct}%`,
            detail: `${buildShortModelName(topHandoff.from_display_name)} → ${buildShortModelName(topHandoff.to_display_name)}`,
          }
        : {
            id: 'runner_up',
            label: this.t('insights.model_mix.metric.runner_up.label'),
            value: topModels[1] ? topModels[1].display_name : '—',
            detail: topModels[1]
              ? (topModels[1].pricing_status === 'unpriced'
                  ? `${topModels[1].share_pct}% · ${this.t('insights.compute_value.unpriced')}`
                  : topModels[1].pricing_status === 'partial'
                    ? `${topModels[1].share_pct}% · ~${formatUsd(topModels[1].usd)} (${topModels[1].priced_token_pct ?? 0}%)`
                    : `${topModels[1].share_pct}% · ${formatUsd(topModels[1].usd)}`)
              : this.t('insights.model_mix.metric.runner_up.single'),
          },
    ];

    const insights: InsightTakeaway[] = [];
    if (narrative[0]) {
      insights.push({
        id: 'key_takeaway',
        kind: 'highlight',
        title: primary
          ? this.t('insights.model_mix.takeaway.primary.title', { model: primary.display_name })
          : this.t('insights.card.model_mix.title'),
        detail: narrative[0],
      });
    }
    if (narrative[1]) {
      insights.push({
        id: 'secondary_finding',
        kind: 'benchmark',
        title: primaryShift
          ? this.t('insights.model_mix.takeaway.shift.title')
          : deepThinkingSharePct !== null && deepThinkingSharePct >= 15
            ? this.t('insights.model_mix.takeaway.thinking.title')
            : this.t('insights.model_mix.takeaway.collab.title'),
        detail: narrative[1],
      });
    }

    const defaultSubMode: 0 | 1 = topModels.length <= 1 || nonEmptyTrend.length < 2 ? 1 : 0;

    if (!primaryShift && !unconfirmedShift && nonEmptyTrend.length === 2) {
      const firstTop = bucketLeaders[0] ?? null;
      const secondTop = bucketLeaders[1] ?? null;
      if (firstTop && secondTop && firstTop !== secondTop) {
        unconfirmedShift = {
          early: this.reportModelLabelResolver(firstTop),
          late: this.reportModelLabelResolver(secondTop),
        };
      }
    }

    const subTakeaways: Record<string, string> = {};
    if (primary) {
      subTakeaways.model_share = narrative[0] ?? '';
      subTakeaways.evolution = primaryShift
        ? this.t('insights.model_mix.sub_takeaway.evolution', {
            bucket: primaryShift.pivot_bucket_label,
            from: primaryShift.from_display_name,
            to: primaryShift.to_display_name,
            delta: primaryShift.delta_pp,
          })
        : unconfirmedShift
          ? this.t('insights.model_mix.sub_takeaway.evolution_unconfirmed', {
              early: unconfirmedShift.early,
              late: unconfirmedShift.late,
            })
          : nonEmptyTrend.length < 2
            ? this.t('insights.model_mix.sub_takeaway.evolution_single_period')
            : this.t('insights.model_mix.sub_takeaway.evolution_steady', {
                model: primary.display_name,
                share: primary.share_pct,
              });
      if (topHandoff) {
        subTakeaways.model_handoff = this.t('insights.model_mix.sub_takeaway.handoff', {
          pct: sessionAnalytics.multiModelSessionPct,
          from: topHandoff.from_display_name,
          to: topHandoff.to_display_name,
          count: topHandoff.count.toLocaleString('en-US'),
        });
      }
    }

    return {
      id: 'model_mix',
      title: this.t('insights.card.model_mix.title'),
      subtitle: this.t('insights.card.model_mix.subtitle'),
      headline_value: primary ? primary.display_name : '—',
      headline_unit: primary ? `${primary.share_pct}%` : '',
      summary_line: primary
        ? (primaryShift
            ? this.t('insights.model_mix.summary_shift', {
                to: buildShortModelName(primaryShift.to_display_name),
                delta: primaryShift.delta_pp,
              })
            : topModels[1]
              ? this.t('insights.model_mix.summary_runner_up', {
                  count: entries.length,
                  second: topModels[1].short_name || topModels[1].display_name,
                  share: Math.round(topModels[1].share_pct),
                })
              : this.t('insights.model_mix.summary', { count: entries.length, share: primary.share_pct }))
        : this.t('insights.common.no_data'),
      badge,
      metrics,
      insights,
      ...(Object.keys(subTakeaways).length > 0 ? { sub_takeaways: subTakeaways } : {}),
      sparkline,
      narrative,
      has_data: topModels.length > 0,
      data: {
        top_models: topModels,
        trend_granularity: this.trendGranularity,
        trend_models: trendModels,
        trend_model_labels: Object.fromEntries(trendRawModels.map((raw, i) => [trendModels[i]!, this.reportModelLabelResolver(raw)])),
        trend_model_short_labels: Object.fromEntries(trendRawModels.map((raw, i) => [trendModels[i]!, buildShortModelName(this.reportModelLabelResolver(raw))])),
        has_other_trend_series: hasOtherTrendSeries,
        trend_buckets: trendBuckets,
        effort_breakdown: effortBreakdown,
        effort_summary: effortSummary,
        deep_thinking_share_pct: deepThinkingSharePct,
        tagged_effort_request_pct: taggedEffortRequestPct,
        affinity_archetype: affinityArchetype,
        affinity_label: affinityLabel,
        effective_model_count: effectiveModelCount,
        tracked_sessions: sessionAnalytics.trackedSessions,
        multi_model_sessions: sessionAnalytics.multiModelSessions,
        multi_model_session_pct: sessionAnalytics.multiModelSessionPct,
        effort_escalation_count: sessionAnalytics.effortEscalations,
        ...(sessionAnalytics.truncatedLongSessions > 0 ? { truncated_long_sessions: sessionAnalytics.truncatedLongSessions } : {}),
        handoff_pairs: sessionAnalytics.handoffPairs,
        primary_shift: primaryShift,
        model_effort_shares: modelEffortShares,
        default_sub_mode: defaultSubMode,
      },
    };
  }

  private buildCacheHitCard(sessionAnalytics: ReturnType<InsightsAccumulator['analyzeOrderedSessions']>): InsightCard<CacheHitCardData> {
    const totalPrompt = this.totalInputTokens + this.totalCachedTokens + this.totalCacheWriteTokens;
    const overallHit = totalPrompt > 0 ? round1((this.totalCachedTokens / totalPrompt) * 100) : 0;
    const highHitPct = this.promptRequests > 0 ? round1((this.highCacheHitRequests / this.promptRequests) * 100) : 0;

    const overallClosed = allocateClosedCacheBreakdownTenths(
      this.totalCachedTokens,
      this.totalCacheWriteTokens,
      this.totalInputTokens,
      totalPrompt,
    );
    const cachedSharePct = overallClosed.cachedPct;
    const writeSharePct = overallClosed.writePct;
    const uncachedSharePct = overallClosed.uncachedPct;

    const buckets: CacheHitBucket[] = [...this.cacheBuckets.entries()]
      .filter(([, b]) => b.prompt > 0)
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([key, b]) => ({
        key,
        label: b.label,
        hit_rate_pct: round1((b.cached / b.prompt) * 100),
        cached_tokens: b.cached,
        cache_write_tokens: b.cacheWrite,
        uncached_input_tokens: b.uncachedInput,
        prompt_tokens: b.prompt,
        requests: b.requests,
        low_sample: b.promptRequests < CACHE_BUCKET_MIN_REQUESTS,
      }));

    // D17 + D21: Select bestCacheModel across ALL eligible models BEFORE slicing to top 6, then ensure winner stays in list
    const allCacheModels: Array<{ entry: CacheHitModelEntry; rawHitRate: number }> = [...this.modelTotals.entries()]
      .filter(([, s]) => s.prompt > 0)
      .map(([model, s]) => {
        const displayName = this.reportModelLabelResolver(model);
        const closed = allocateClosedCacheBreakdownTenths(s.cached, s.cacheWrite, s.uncachedInput, s.prompt);
        return {
          rawHitRate: s.cached / s.prompt,
          entry: {
            model: sanitizePublicModelId(model),
            display_name: displayName,
            short_name: buildShortModelName(displayName),
            hit_rate_pct: closed.cachedPct,
            write_share_pct: closed.writePct,
            uncached_share_pct: closed.uncachedPct,
            cached_tokens: s.cached,
            cache_write_tokens: s.cacheWrite,
            uncached_input_tokens: s.uncachedInput,
            prompt_tokens: s.prompt,
            requests: s.requests,
            read_to_write_ratio: s.cacheWrite > 0 ? round1(s.cached / s.cacheWrite) : null,
            low_sample: s.promptRequests < CACHE_MODEL_MIN_REQUESTS,
          },
        };
      });

    const eligibleAll = allCacheModels.filter(m => !m.entry.low_sample);
    const eligibleModels = eligibleAll;
    const bestCacheModel = eligibleAll.length > 0
      ? [...eligibleAll].sort((a, b) => b.rawHitRate - a.rawHitRate || b.entry.prompt_tokens - a.entry.prompt_tokens || a.entry.model.localeCompare(b.entry.model))[0]!.entry
      : null;

    const topByPrompt = [...allCacheModels]
      .sort((a, b) => b.entry.prompt_tokens - a.entry.prompt_tokens || b.entry.requests - a.entry.requests || a.entry.model.localeCompare(b.entry.model))
      .slice(0, 6)
      .map(x => x.entry);
    if (bestCacheModel && !topByPrompt.some(m => m.model === bestCacheModel.model)) {
      if (topByPrompt.length >= 6) {
        topByPrompt[topByPrompt.length - 1] = bestCacheModel;
      } else {
        topByPrompt.push(bestCacheModel);
      }
    }
    const byModel: CacheHitModelEntry[] = topByPrompt;

    // Monotonic context leverage (no 100% -> 99x cliff, no 0% -> 1x lie)
    const uncachedPrompt = Math.max(0, totalPrompt - this.totalCachedTokens);
    let contextLeverage: number | null = null;
    if (totalPrompt > 0 && this.totalCachedTokens > 0) {
      contextLeverage = uncachedPrompt <= 0
        ? 50
        : Math.min(50, round1(totalPrompt / uncachedPrompt));
    }
    const cacheWriteReuseRatio = this.totalCacheWriteTokens > 0
      ? round1(this.totalCachedTokens / this.totalCacheWriteTokens)
      : null;

    const promptSizeOrder: PromptSizeBucket['id'][] = ['le_32k', '32k_100k', '100k_200k', 'gt_200k'];
    const promptSizeBuckets: PromptSizeBucket[] = promptSizeOrder.map(id => {
      const row = this.promptSizeCounts[id];
      return {
        id,
        requests: row.requests,
        share_pct: this.promptRequests > 0 ? round1((row.requests / this.promptRequests) * 100) : 0,
        tokens: row.tokens,
        cached_tokens: row.cachedTokens,
        hit_rate_pct: row.tokens > 0 ? round1((row.cachedTokens / row.tokens) * 100) : null,
      };
    });
    const gt200kRequestPct = this.promptRequests > 0
      ? round1((this.promptSizeCounts.gt_200k.requests / this.promptRequests) * 100)
      : 0;
    const promptToOutputRatio = this.totalOutputTokens > 0 && totalPrompt > 0
      ? round1(totalPrompt / this.totalOutputTokens)
      : null;
    const avgPromptTokens = this.promptRequests > 0 ? Math.round(totalPrompt / this.promptRequests) : 0;

    const narrative: string[] = [];
    if (totalPrompt > 0) {
      narrative.push(
        this.t('insights.cache_hit.narrative_overall', {
          rate: overallHit,
          highPct: highHitPct,
          cached: formatCompactTokens(this.totalCachedTokens),
        }),
      );
      if (cacheWriteReuseRatio !== null) {
        narrative.push(
          this.t('insights.cache_hit.narrative_write_roi', {
            ratio: cacheWriteReuseRatio >= 99 ? '99+' : String(cacheWriteReuseRatio),
            written: formatCompactTokens(this.totalCacheWriteTokens),
          }),
        );
      } else if (bestCacheModel && !bestCacheModel.low_sample && eligibleModels.length >= 2) {
        narrative.push(
          this.t('insights.cache_hit.narrative_best_model', {
            model: bestCacheModel.display_name,
            rate: bestCacheModel.hit_rate_pct,
          }),
        );
      }
    } else {
      narrative.push(this.t('insights.common.no_data'));
    }

    const badge = totalPrompt > 0
      ? (overallHit >= CACHE_HIT_TARGET_PCT
          ? this.t('insights.cache_hit.badge_high')
          : overallHit >= 50
            ? this.t('insights.cache_hit.badge_moderate')
            : this.t('insights.cache_hit.badge_cold'))
      : this.t('insights.common.no_data_short');

    const leverageDisplay = contextLeverage === null
      ? '—'
      : contextLeverage >= 50
        ? '50×+'
        : `${contextLeverage}×`;
    const writeRoiDisplay = cacheWriteReuseRatio === null
      ? '—'
      : cacheWriteReuseRatio >= 99
        ? '99×+'
        : `${cacheWriteReuseRatio}×`;

    const metrics: InsightMetricPill[] = [
      {
        id: 'high_reuse_share',
        label: sessionAnalytics.warmHitRatePct !== null
          ? this.t('insights.cache_hit.metric.warm_hit.label')
          : this.t('insights.cache_hit.metric.high_hit.label'),
        value: sessionAnalytics.warmHitRatePct !== null
          ? `${sessionAnalytics.warmHitRatePct}%`
          : (totalPrompt > 0 ? `${highHitPct}%` : '—'),
        detail: sessionAnalytics.warmHitRatePct !== null
          ? this.t('insights.cache_hit.metric.warm_hit.detail', { highPct: highHitPct, coldPct: sessionAnalytics.coldStartRequestPct })
          : this.t('insights.cache_hit.metric.high_hit.detail', { target: CACHE_HIT_TARGET_PCT }),
      },
      cacheWriteReuseRatio !== null
        ? {
            id: 'write_roi',
            label: this.t('insights.cache_hit.metric.write_roi.label'),
            value: writeRoiDisplay,
            detail: this.totalCacheWritePremiumUsd > 0.01
              ? this.t('insights.cache_hit.metric.write_roi.detail_premium', {
                  written: formatCompactTokens(this.totalCacheWriteTokens),
                  premium: formatUsd(this.totalCacheWritePremiumUsd),
                })
              : this.t('insights.cache_hit.metric.write_roi.detail', {
                  written: formatCompactTokens(this.totalCacheWriteTokens),
                }),
          }
        : {
            id: 'context_leverage',
            label: this.t('insights.cache_hit.metric.leverage.label'),
            value: leverageDisplay,
            detail: contextLeverage !== null
              ? this.t('insights.cache_hit.metric.leverage.detail', { leverage: leverageDisplay })
              : this.t('insights.cache_hit.metric.leverage.detail_none'),
          },
      {
        id: 'top_cache_model',
        label: this.t('insights.cache_hit.metric.best_model.label'),
        value: bestCacheModel ? `${bestCacheModel.hit_rate_pct}%` : '—',
        detail: bestCacheModel
          ? `${bestCacheModel.display_name} · ${bestCacheModel.requests}`
          : (byModel.length > 0
              ? this.t('insights.cache_hit.metric.best_model.low_sample_waiting', { min: CACHE_MODEL_MIN_REQUESTS })
              : '—'),
      },
    ];

    const insights: InsightTakeaway[] = [];
    if (narrative[0]) {
      insights.push({
        id: 'key_takeaway',
        kind: 'highlight',
        title: overallHit >= CACHE_HIT_TARGET_PCT
          ? this.t('insights.cache_hit.takeaway.healthy.title')
          : this.t('insights.cache_hit.takeaway.overview.title'),
        detail: narrative[0],
      });
    }
    if (narrative[1]) {
      insights.push({
        id: 'secondary_finding',
        kind: 'benchmark',
        title: cacheWriteReuseRatio !== null
          ? this.t('insights.cache_hit.takeaway.write_roi.title')
          : this.t('insights.cache_hit.takeaway.best_model.title'),
        detail: narrative[1],
      });
    }

    const subTakeaways: Record<string, string> = {};
    if (totalPrompt > 0) {
      if (narrative[0]) subTakeaways.stability_trend = narrative[0];
      if (bestCacheModel && eligibleModels.length >= 2) {
        subTakeaways.model_compare = this.t('insights.cache_hit.sub_takeaway.model_compare', {
          bestModel: bestCacheModel.display_name,
          bestRate: bestCacheModel.hit_rate_pct,
          overallRate: overallHit,
        });
      } else if (bestCacheModel) {
        subTakeaways.model_compare = this.t('insights.cache_hit.sub_takeaway.model_compare_single', {
          bestModel: bestCacheModel.display_name,
          bestRate: bestCacheModel.hit_rate_pct,
        });
      } else if (byModel.length > 0) {
        subTakeaways.model_compare = this.t('insights.cache_hit.sub_takeaway.model_compare_low_sample', {
          min: CACHE_MODEL_MIN_REQUESTS,
        });
      }
      const longBuckets = promptSizeBuckets.filter(b => b.id === '100k_200k' || b.id === 'gt_200k');
      const longReqs = longBuckets.reduce((s, b) => s + b.requests, 0);
      const longToks = longBuckets.reduce((s, b) => s + b.tokens, 0);
      const longCached = longBuckets.reduce((s, b) => s + b.cached_tokens, 0);
      const psTierLabel: Record<PromptSizeBucket['id'], string> = {
        le_32k: '≤32K',
        '32k_100k': '32–100K',
        '100k_200k': '100–200K',
        gt_200k: '>200K',
      };
      if (longReqs > 0 && longToks > 0 && this.promptRequests > 0) {
        subTakeaways.prompt_size = this.t('insights.cache_hit.sub_takeaway.prompt_size_long', {
          longShare: round1((longReqs / this.promptRequests) * 100),
          longRate: round1((longCached / longToks) * 100),
        });
      } else {
        const topBucket = [...promptSizeBuckets]
          .filter(b => b.requests > 0 && b.hit_rate_pct !== null)
          .sort((a, b) => b.requests - a.requests)[0];
        if (topBucket && topBucket.hit_rate_pct !== null) {
          subTakeaways.prompt_size = this.t('insights.cache_hit.sub_takeaway.prompt_size_top', {
            tier: psTierLabel[topBucket.id],
            share: topBucket.share_pct,
            rate: topBucket.hit_rate_pct,
          });
        }
      }
    }

    return {
      id: 'cache_hit',
      title: this.t('insights.card.cache_hit.title'),
      subtitle: this.t('insights.card.cache_hit.subtitle'),
      headline_value: totalPrompt > 0 ? `${overallHit}%` : '—',
      headline_unit: totalPrompt > 0
        ? this.t('insights.cache_hit.cached_unit', { cached: formatCompactTokens(this.totalCachedTokens) })
        : '',
      summary_line: totalPrompt > 0
        ? this.t('insights.cache_hit.summary', { highPct: highHitPct })
        : this.t('insights.common.no_data'),
      badge,
      metrics,
      insights,
      ...(Object.keys(subTakeaways).length > 0 ? { sub_takeaways: subTakeaways } : {}),
      sparkline: downsampleSparkline(buckets.map(b => b.hit_rate_pct)),
      narrative,
      has_data: totalPrompt > 0,
      data: {
        overall_hit_rate_pct: overallHit,
        target_hit_rate_pct: CACHE_HIT_TARGET_PCT,
        high_hit_request_pct: highHitPct,
        warm_hit_rate_pct: sessionAnalytics.warmHitRatePct,
        cold_start_request_pct: sessionAnalytics.coldStartRequestPct,
        ttl_expiry_events: sessionAnalytics.ttlExpiryEvents,
        total_cached_tokens: this.totalCachedTokens,
        total_prompt_tokens: totalPrompt,
        total_cache_write_tokens: this.totalCacheWriteTokens,
        total_uncached_input_tokens: this.totalInputTokens,
        cached_share_pct: cachedSharePct,
        write_share_pct: writeSharePct,
        uncached_share_pct: uncachedSharePct,
        cache_write_reuse_ratio: cacheWriteReuseRatio,
        context_leverage: contextLeverage,
        cache_write_premium_usd: round2(this.totalCacheWritePremiumUsd),
        prompt_to_output_ratio: promptToOutputRatio,
        avg_prompt_tokens: avgPromptTokens,
        gt_200k_request_pct: gt200kRequestPct,
        prompt_size_buckets: promptSizeBuckets,
        buckets,
        by_model: byModel,
      },
    };
  }

  private buildCodingRhythmCard(sortedDays: string[]): InsightCard<CodingRhythmCardData> {
    const daily: CodingRhythmDayBucket[] = sortedDays.map(d => {
      const row = this.dailyMap.get(d)!;
      return { date: row.date, requests: row.requests, tokens: row.tokens };
    });
    const streaks = computeStreaks(sortedDays, this.endDate, [...this.allFilteredDates]);

    let peakDayRow: InternalDailyRow | null = null;
    for (const d of sortedDays) {
      const row = this.dailyMap.get(d)!;
      if (!peakDayRow || row.tokens > peakDayRow.tokens) peakDayRow = row;
    }
    const peakDay = peakDayRow
      ? { date: peakDayRow.date, requests: peakDayRow.requests, tokens: peakDayRow.tokens }
      : null;
    let peakDayTopModel: string | null = null;
    if (peakDayRow) {
      let topT = -1;
      for (const [m, tok] of peakDayRow.modelTokens.entries()) {
        if (tok > topT || (tok === topT && (peakDayTopModel === null || m.localeCompare(peakDayTopModel) < 0))) {
          topT = tok;
          peakDayTopModel = m;
        }
      }
    }
    const peakDayTopModelDisplay = peakDayTopModel ? this.reportModelLabelResolver(peakDayTopModel) : null;

    let peakHour: number | null = null;
    let peakHourReq = 0;
    let peakTokenHour: number | null = null;
    let peakHourTok = 0;
    for (let h = 0; h < 24; h++) {
      if (this.hourlyRequests[h]! > peakHourReq) {
        peakHourReq = this.hourlyRequests[h]!;
        peakHour = h;
      }
      if (this.hourlyTokens[h]! > peakHourTok) {
        peakHourTok = this.hourlyTokens[h]!;
        peakTokenHour = h;
      }
    }
    const peakHourWindow = peakHour !== null ? formatHourWindow(peakHour) : '—';

    // 3-hour circular golden flow window (tie-break toward windows centered on peakHour)
    let bestFlowStart = 0;
    let bestFlowReq = 0;
    let bestFlowCenterDist = Infinity;
    for (let h = 0; h < 24; h++) {
      const sum3 = this.hourlyRequests[h]! + this.hourlyRequests[(h + 1) % 24]! + this.hourlyRequests[(h + 2) % 24]!;
      if (sum3 <= 0) continue;
      const center = (h + 1) % 24;
      const rawDist = peakHour !== null ? Math.abs(center - peakHour) : 24;
      const centerDist = Math.min(rawDist, 24 - rawDist);
      if (sum3 > bestFlowReq || (sum3 === bestFlowReq && centerDist < bestFlowCenterDist)) {
        bestFlowReq = sum3;
        bestFlowStart = h;
        bestFlowCenterDist = centerDist;
      }
    }
    const hasReliableFlowWindow = sortedDays.length >= 3 && this.totalRequests >= 10;
    // D16: Apply reliability threshold (>=3 active days & >=10 requests) to emitted golden flow window fields
    const peakFlowWindow = hasReliableFlowWindow && bestFlowReq > 0 ? formatFlowWindow(bestFlowStart) : '—';
    const peakFlowSharePct = hasReliableFlowWindow && this.totalRequests > 0 ? round1((bestFlowReq / this.totalRequests) * 100) : 0;

    // Resolve order-independent late-night (23:00-04:59) & early-bird (05:00-07:59) moments
    let bestLate: { offsetMin: number; time: string; date: string; model: string } | null = null;
    let bestEarly: { minOfDay: number; time: string; date: string; model: string } | null = null;
    const lateNightDates = new Set<string>();

    for (const [dayKey, cand] of this.dayLateDirectCandidates.entries()) {
      lateNightDates.add(dayKey);
      if (!bestLate || cand.offsetMin > bestLate.offsetMin || (cand.offsetMin === bestLate.offsetMin && cand.date > bestLate.date)) {
        bestLate = cand;
      }
    }
    for (const [dayKey, pair] of this.dayHour4Candidates.entries()) {
      const sameDayMask = this.dayHourMask.get(dayKey) ?? 0;
      const prevDayMask = this.dayHourMask.get(prevIsoDate(dayKey)) ?? 0;
      const hasLateContinuity = (sameDayMask & 0b00001111) !== 0 || (prevDayMask & ((1 << 22) | (1 << 23))) !== 0;
      if (hasLateContinuity) {
        const cand = pair.latest;
        lateNightDates.add(dayKey);
        if (!bestLate || cand.offsetMin > bestLate.offsetMin || (cand.offsetMin === bestLate.offsetMin && cand.date > bestLate.date)) {
          bestLate = cand;
        }
      } else {
        // D18: Without late-night continuity, select the earliest 04:xx call as the early-bird record
        const cand = pair.earliest;
        if (!bestEarly || cand.minOfDay < bestEarly.minOfDay || (cand.minOfDay === bestEarly.minOfDay && cand.date > bestEarly.date)) {
          bestEarly = cand;
        }
      }
    }
    for (const [, cand] of this.dayEarlyMorningCandidates.entries()) {
      if (!bestEarly || cand.minOfDay < bestEarly.minOfDay || (cand.minOfDay === bestEarly.minOfDay && cand.date > bestEarly.date)) {
        bestEarly = cand;
      }
    }

    const latestNightMoment: CodingMomentRecord | null = bestLate
      ? { date: bestLate.date, time: bestLate.time, model: this.reportModelLabelResolver(bestLate.model) }
      : null;
    const earlyBirdMoment: CodingMomentRecord | null = bestEarly
      ? { date: bestEarly.date, time: bestEarly.time, model: this.reportModelLabelResolver(bestEarly.model) }
      : null;

    // 4 physiological period shares
    let morningReq = 0;   // 05-08
    let daytimeReq = 0;   // 09-17
    let eveningReq = 0;   // 18-22
    let lateNightReq = 0; // 23-04
    for (let h = 0; h < 24; h++) {
      const c = this.hourlyRequests[h]!;
      if (h >= 5 && h <= 8) morningReq += c;
      else if (h >= 9 && h <= 17) daytimeReq += c;
      else if (h >= 18 && h <= 22) eveningReq += c;
      else lateNightReq += c;
    }
    const periodShares = this.totalRequests > 0
      ? (() => {
          const closed = allocateClosedSharesTenths([
            { key: 'morning', value: morningReq },
            { key: 'daytime', value: daytimeReq },
            { key: 'evening', value: eveningReq },
            { key: 'late_night', value: lateNightReq },
          ]);
          return {
            morning_pct: closed.morning ?? 0,
            daytime_pct: closed.daytime ?? 0,
            evening_pct: closed.evening ?? 0,
            late_night_pct: closed.late_night ?? 0,
          };
        })()
      : { morning_pct: 0, daytime_pct: 0, evening_pct: 0, late_night_pct: 0 };

    // Chronotype classification
    let dayPeakH = -1, dayPeakV = 0, nightPeakH = -1, nightPeakV = 0;
    for (let h = 9; h <= 17; h++) {
      if (this.hourlyRequests[h]! > dayPeakV) { dayPeakV = this.hourlyRequests[h]!; dayPeakH = h; }
    }
    for (const h of [18, 19, 20, 21, 22, 23, 0, 1, 2, 3, 4]) {
      if (this.hourlyRequests[h]! > nightPeakV) { nightPeakV = this.hourlyRequests[h]!; nightPeakH = h; }
    }
    let chronotypeId: CodingChronotypeId = 'daylight_cadence';
    // E09: Require at least 5 requests before assigning specialized chronotype labels
    if (this.totalRequests >= 5) {
      if (periodShares.late_night_pct >= 20 || (peakHour !== null && LATE_NIGHT_HOURS.has(peakHour))) {
        chronotypeId = 'midnight_owl';
      } else if (periodShares.morning_pct >= 18 || (peakHour !== null && peakHour >= 5 && peakHour <= 8)) {
        chronotypeId = 'early_riser';
      } else if (
        dayPeakH >= 0 && nightPeakH >= 0 &&
        Math.min(Math.abs(nightPeakH - dayPeakH), 24 - Math.abs(nightPeakH - dayPeakH)) >= 5 &&
        Math.min(dayPeakV, nightPeakV) >= Math.max(dayPeakV, nightPeakV) * 0.6
      ) {
        chronotypeId = 'split_shift';
      } else if (periodShares.evening_pct >= 35 || (peakHour !== null && peakHour >= 18 && peakHour <= 22)) {
        chronotypeId = 'evening_flow';
      }
    }

    // Weekday vs weekend contrast
    const totalHeatmapCalls = this.weekdayRequests + this.weekendRequests;
    const weekdaySharePct = totalHeatmapCalls > 0 ? round1((this.weekdayRequests / totalHeatmapCalls) * 100) : 0;
    const weekendSharePct = totalHeatmapCalls > 0 ? round1(100 - weekdaySharePct) : 0;
    const topFromMap = (m: Map<string, number>): string | null => {
      let best: string | null = null;
      let bestV = -1;
      for (const [k, v] of m.entries()) {
        if (v > bestV || (v === bestV && (best === null || k.localeCompare(best) < 0))) {
          bestV = v;
          best = k;
        }
      }
      return best;
    };
    const wdAvgTurns = this.wdSessionCount > 0 ? round1(this.wdSessionTurnsSum / this.wdSessionCount) : 0;
    const weAvgTurns = this.weSessionCount > 0 ? round1(this.weSessionTurnsSum / this.weSessionCount) : 0;
    const wdTopModel = topFromMap(this.weekdayModelTokens);
    const weTopModel = topFromMap(this.weekendModelTokens);
    const wdAvgDaily = this.weekdayDates.size > 0 ? round1(this.weekdayRequests / this.weekdayDates.size) : 0;
    const weAvgDaily = this.weekendDates.size > 0 ? round1(this.weekendRequests / this.weekendDates.size) : 0;
    const weekendIntensityRatio = wdAvgDaily > 0 && weAvgDaily > 0 ? round2(weAvgDaily / wdAvgDaily) : null;
    const peakFromArr = (arr: number[]): number | null => {
      let bestH: number | null = null;
      let bestV = 0;
      for (let h = 0; h < 24; h++) {
        if (arr[h]! > bestV) { bestV = arr[h]!; bestH = h; }
      }
      return bestH;
    };
    const weekdayPeakHour = peakFromArr(this.weekdayHourlyRequests);
    const weekendPeakHour = peakFromArr(this.weekendHourlyRequests);

    const monthlyEvolution = [...this.monthlyEvolutionMap.values()]
      .sort((a, b) => a.month.localeCompare(b.month))
      .map(m => {
        const topM = topFromMap(m.modelTokens) ?? CANONICAL_UNKNOWN_MODEL;
        return {
          month: m.month,
          tokens: m.tokens,
          requests: m.requests,
          cache_hit_pct: m.prompt > 0 ? round1((m.cached / m.prompt) * 100) : 0,
          deep_effort_pct: m.requests > 0 ? round1((m.deepEffortRequests / m.requests) * 100) : 0,
          top_model: sanitizePublicModelId(topM),
          top_model_display_name: this.reportModelLabelResolver(topM),
        };
      });

    const narrative: string[] = [];
    if (this.totalRequests > 0) {
      const avgDailyCalls = sortedDays.length > 0 ? Math.round(this.totalRequests / sortedDays.length) : this.totalRequests;
      if (peakHour !== null) {
        narrative.push(
          this.t(
            this.totalRequests === 1
              ? 'insights.coding_rhythm.narrative_storyline_one'
              : 'insights.coding_rhythm.narrative_storyline',
            {
              requests: this.totalRequests.toLocaleString('en-US'),
              avgDaily: avgDailyCalls.toLocaleString('en-US'),
              window: peakHourWindow,
            },
          ),
        );
        narrative.push(
          this.t('insights.coding_rhythm.narrative_peak_hour', {
            window: peakHourWindow,
            peakDate: peakDay?.date ?? '—',
            peakTokens: formatCompactTokens(peakDay?.tokens ?? 0),
          }),
        );
      } else {
        narrative.push(
          this.t('insights.coding_rhythm.narrative_activity', {
            requests: this.totalRequests.toLocaleString('en-US'),
            days: sortedDays.length,
            streak: streaks.longest,
          }),
        );
      }
      if (latestNightMoment) {
        narrative.push(
          this.t('insights.coding_rhythm.narrative_late_night', {
            time: latestNightMoment.time,
          }),
        );
      } else if (earlyBirdMoment) {
        narrative.push(
          this.t('insights.coding_rhythm.narrative_early_bird', {
            time: earlyBirdMoment.time,
            date: earlyBirdMoment.date.slice(5),
          }),
        );
      }
    } else {
      narrative.push(this.t('insights.common.no_data'));
    }

    const avgDailyTok = sortedDays.length > 0 ? this.totalTokens / sortedDays.length : 0;
    const peakMult = peakDay && avgDailyTok > 0 ? round1(peakDay.tokens / avgDailyTok) : null;
    const badge = this.totalRequests > 0
      ? this.t('insights.coding_rhythm.badge_longest_streak', { days: streaks.longest })
      : this.t('insights.common.no_data_short');

    const metrics: InsightMetricPill[] = [
      {
        id: 'active_days',
        label: this.t('insights.coding_rhythm.metric.active_days.label'),
        value: this.t('insights.common.days_count', { days: sortedDays.length }),
        detail: streaks.current > 0
          ? this.t('insights.coding_rhythm.metric.active_days.detail_current', { days: streaks.current })
          : this.t('insights.coding_rhythm.metric.active_days.detail_longest', { days: streaks.longest }),
      },
      {
        id: 'weekday_weekend',
        label: this.t('insights.coding_rhythm.metric.split.label'),
        value: totalHeatmapCalls > 0
          ? (() => {
              const wdPct = Math.round(weekdaySharePct);
              return `${wdPct}% / ${Math.max(0, 100 - wdPct)}%`;
            })()
          : '—',
        detail: latestNightMoment
          ? this.t('insights.coding_rhythm.metric.split.detail_night', { time: latestNightMoment.time })
          : earlyBirdMoment
            ? this.t('insights.coding_rhythm.metric.split.detail_early', { time: earlyBirdMoment.time })
            : this.t('insights.coding_rhythm.metric.split.detail_tz'),
      },
      {
        id: 'peak_day',
        label: this.t('insights.coding_rhythm.metric.peak_day.label'),
        value: peakDay ? formatCompactTokens(peakDay.tokens) : '—',
        detail: peakDay
          ? `${peakDay.date.slice(5)}${peakMult && peakMult >= 1.4 ? ` · ${peakMult}×` : ''}`
          : '—',
      },
    ];

    const insights: InsightTakeaway[] = [];
    if (narrative[0]) {
      insights.push({
        id: 'key_takeaway',
        kind: 'highlight',
        title: this.t('insights.coding_rhythm.takeaway.cadence.title'),
        detail: narrative[0],
      });
    }
    if (narrative[1]) {
      insights.push({
        id: 'peak_window',
        kind: 'benchmark',
        title: this.t('insights.coding_rhythm.takeaway.peak.title'),
        detail: narrative[1],
      });
    }

    const subTakeaways: Record<string, string> = {};
    if (this.totalRequests > 0) {
      if (narrative[0]) subTakeaways.heatmap = narrative[0];
      if (bestFlowReq > 0) {
        subTakeaways.hourly = hasReliableFlowWindow
          ? this.t('insights.coding_rhythm.sub_takeaway.hourly', {
              flowWindow: peakFlowWindow,
              flowPct: peakFlowSharePct,
            })
          : this.t('insights.coding_rhythm.sub_takeaway.hourly_low_sample', {
              requests: this.totalRequests.toLocaleString('en-US'),
              days: sortedDays.length,
            });
      }
      if (peakDay) {
        subTakeaways.activity_calendar = this.t(
          sortedDays.length === 1
            ? 'insights.coding_rhythm.sub_takeaway.activity_calendar_one'
            : 'insights.coding_rhythm.sub_takeaway.activity_calendar',
          {
            days: sortedDays.length,
            streak: streaks.longest,
            peakDate: peakDay.date.slice(5),
            peakTokens: formatCompactTokens(peakDay.tokens),
          },
        );
      }
    }

    return {
      id: 'coding_rhythm',
      title: this.t('insights.card.coding_rhythm.title'),
      subtitle: this.t('insights.card.coding_rhythm.subtitle'),
      headline_value: peakHour !== null ? peakHourWindow : '—',
      headline_unit: '',
      summary_line: this.totalRequests > 0
        ? this.t(
            sortedDays.length === 1
              ? 'insights.coding_rhythm.summary_weekday_one'
              : 'insights.coding_rhythm.summary_weekday',
            {
              days: sortedDays.length,
              weekdayPct: Math.round(weekdaySharePct),
            },
          )
        : this.t('insights.common.no_data'),
      badge,
      metrics,
      insights,
      ...(Object.keys(subTakeaways).length > 0 ? { sub_takeaways: subTakeaways } : {}),
      sparkline: downsampleSparkline(daily.map(d => d.requests)),
      narrative,
      has_data: this.totalRequests > 0,
      data: {
        total_requests: this.totalRequests,
        active_days: sortedDays.length,
        longest_streak_days: streaks.longest,
        current_streak_days: streaks.current,
        longest_streak_range: streaks.longestRange,
        weekday_share_pct: weekdaySharePct,
        weekend_share_pct: weekendSharePct,
        weekday_vs_weekend: {
          weekday: {
            active_days: this.weekdayDates.size,
            requests: this.weekdayRequests,
            avg_daily_requests: wdAvgDaily,
            top_model: wdTopModel ? sanitizePublicModelId(wdTopModel) : null,
            top_model_display_name: wdTopModel ? this.reportModelLabelResolver(wdTopModel) : null,
            deep_effort_pct: this.weekdayRequests > 0 ? round1((this.weekdayDeepEffortRequests / this.weekdayRequests) * 100) : 0,
            avg_turns_per_session: wdAvgTurns,
          },
          weekend: {
            active_days: this.weekendDates.size,
            requests: this.weekendRequests,
            avg_daily_requests: weAvgDaily,
            top_model: weTopModel ? sanitizePublicModelId(weTopModel) : null,
            top_model_display_name: weTopModel ? this.reportModelLabelResolver(weTopModel) : null,
            deep_effort_pct: this.weekendRequests > 0 ? round1((this.weekendDeepEffortRequests / this.weekendRequests) * 100) : 0,
            avg_turns_per_session: weAvgTurns,
          },
          weekend_intensity_ratio: weekendIntensityRatio,
          weekday_peak_hour: weekdayPeakHour,
          weekend_peak_hour: weekendPeakHour,
        },
        peak_day: peakDay,
        peak_day_top_model: peakDayTopModel ? sanitizePublicModelId(peakDayTopModel) : null,
        peak_day_top_model_display_name: peakDayTopModelDisplay,
        peak_hour: peakHour,
        peak_hour_window: peakHourWindow,
        peak_flow_window: peakFlowWindow,
        peak_flow_share_pct: peakFlowSharePct,
        peak_token_hour: peakTokenHour,
        chronotype_id: chronotypeId,
        latest_night_time: latestNightMoment?.time ?? null,
        latest_night_date: latestNightMoment?.date ?? null,
        latest_night_moment: latestNightMoment,
        earliest_morning_time: earlyBirdMoment?.time ?? null,
        earliest_morning_date: earlyBirdMoment?.date ?? null,
        early_bird_moment: earlyBirdMoment,
        late_night_share_pct: periodShares.late_night_pct,
        late_night_days: lateNightDates.size,
        period_shares: periodShares,
        hourly_requests: [...this.hourlyRequests],
        hourly_tokens: [...this.hourlyTokens],
        weekday_hourly_requests: [...this.weekdayHourlyRequests],
        weekend_hourly_requests: [...this.weekendHourlyRequests],
        heatmap_requests: this.heatmapRequests.map(row => [...row]),
        heatmap_tokens: this.heatmapTokens.map(row => [...row]),
        monthly_evolution: monthlyEvolution,
        daily,
      },
    };
  }

  private buildTokenVelocityCard(): InsightCard<TokenVelocityCardData> {
    const globalSpeed = this.globalSpeedTracker.summary();
    const avgTps = globalSpeed.avg_output_tps;
    const rawP50 = this.globalTtftHist.quantile(0.5);
    const rawP90 = this.globalTtftHist.quantile(0.9);
    const medianTtftSec = rawP50 !== null ? round2(rawP50) : null;
    const p90TtftSec = rawP90 !== null ? round2(rawP90) : null;
    const totalStreamingSeconds = round1(globalSpeed.speed_duration_seconds);
    const totalTtftSeconds = round1(this.globalTtftHist.sum);
    const pairedWaitSampleCount = this.pairedWaitSampleCount;
    const pairedTtftSeconds = round1(this.pairedTtftSeconds);
    const pairedStreamingSeconds = round1(this.pairedStreamingSeconds);
    const totalWaitSeconds = pairedWaitSampleCount > 0 ? round1(this.pairedTtftSeconds + this.pairedStreamingSeconds) : 0;

    const buckets: VelocityBucket[] = [...this.velocityBuckets.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([key, b]) => {
        const sp = b.speedTracker.summary();
        const m50 = b.ttftHist.quantile(0.5);
        const m90 = b.ttftHist.quantile(0.9);
        return {
          key,
          label: b.label,
          avg_tps: sp.avg_output_tps,
          median_ttft_sec: m50 !== null ? round2(m50) : null,
          p90_ttft_sec: m90 !== null ? round2(m90) : null,
          sample_count: sp.speed_sample_count,
          ttft_sample_count: b.ttftHist.count,
        };
      });

    // Gate >= MIN_VELOCITY_MODEL_SAMPLES (3): select top-used reliable models first so high-volume workhorses
    // (e.g. Neon, Hydrogen) are never crowded out by small-sample fast variants, while guaranteeing fastestModel is included.
    const allVelocityModels: VelocityModelEntry[] = [...this.modelTotals.entries()]
      .map(([model, s]) => {
        const sp = s.speedTracker.summary();
        const m50 = s.ttftHist.quantile(0.5);
        const m90 = s.ttftHist.quantile(0.9);
        const displayName = this.reportModelLabelResolver(model);
        return {
          model: sanitizePublicModelId(model),
          display_name: displayName,
          short_name: buildShortModelName(displayName),
          avg_tps: sp.avg_output_tps,
          median_ttft_sec: m50 !== null ? round2(m50) : null,
          p90_ttft_sec: m90 !== null ? round2(m90) : null,
          sample_count: sp.speed_sample_count,
          ttft_sample_count: s.ttftHist.count,
          output_tokens: sp.speed_output_tokens,
          streaming_seconds: round1(sp.speed_duration_seconds),
          ttft_seconds_sum: round1(s.ttftHist.sum),
          is_reliable: sp.speed_sample_count >= MIN_VELOCITY_MODEL_SAMPLES,
        };
      })
      .filter(m => m.sample_count > 0 || m.ttft_sample_count > 0);

    const bySpeedDesc = [...allVelocityModels].sort((a, b) => {
      if (a.is_reliable !== b.is_reliable) return a.is_reliable ? -1 : 1;
      const tpsA = a.avg_tps ?? -1;
      const tpsB = b.avg_tps ?? -1;
      if (tpsB !== tpsA) return tpsB - tpsA;
      return b.sample_count - a.sample_count || a.model.localeCompare(b.model);
    });
    const reliableFastestCandidate = bySpeedDesc.find(m => m.is_reliable && m.avg_tps !== null) ?? null;

    const byUsageDesc = [...allVelocityModels].sort((a, b) => {
      if (a.is_reliable !== b.is_reliable) return a.is_reliable ? -1 : 1;
      if (b.sample_count !== a.sample_count) return b.sample_count - a.sample_count;
      if (b.ttft_sample_count !== a.ttft_sample_count) return b.ttft_sample_count - a.ttft_sample_count;
      return (b.avg_tps ?? -1) - (a.avg_tps ?? -1) || a.model.localeCompare(b.model);
    });
    const selectedModels = byUsageDesc.slice(0, 8);
    if (
      reliableFastestCandidate &&
      !selectedModels.some(m => m.model === reliableFastestCandidate.model)
    ) {
      if (selectedModels.length >= 8) {
        selectedModels[selectedModels.length - 1] = reliableFastestCandidate;
      } else {
        selectedModels.push(reliableFastestCandidate);
      }
    }
    const byModel: VelocityModelEntry[] = selectedModels.sort((a, b) => {
      if (a.is_reliable !== b.is_reliable) return a.is_reliable ? -1 : 1;
      const tpsA = a.avg_tps ?? -1;
      const tpsB = b.avg_tps ?? -1;
      if (tpsB !== tpsA) return tpsB - tpsA;
      return b.sample_count - a.sample_count || a.model.localeCompare(b.model);
    });

    const byEffort: VelocityEffortEntry[] = (['standard', 'deep'] as const)
      .map(group => {
        const row = this.effortSpeed[group];
        const sp = row.speedTracker.summary();
        const m50 = row.ttftHist.quantile(0.5);
        const m90 = row.ttftHist.quantile(0.9);
        return {
          group,
          requests: row.requests,
          avg_tps: sp.avg_output_tps,
          median_ttft_sec: m50 !== null ? round2(m50) : null,
          p90_ttft_sec: m90 !== null ? round2(m90) : null,
          speed_sample_count: sp.speed_sample_count,
          ttft_sample_count: row.ttftHist.count,
          avg_output_tokens: row.requests > 0 ? Math.round(row.outputTokens / row.requests) : 0,
        };
      })
      .filter(e => e.speed_sample_count > 0 || e.ttft_sample_count > 0);

    const stdEntry = byEffort.find(e => e.group === 'standard');
    const deepEntry = byEffort.find(e => e.group === 'deep');
    // D17: Require minimum TTFT sample depth (>= MIN_VELOCITY_MODEL_SAMPLES) in both effort groups before reporting delta
    const highEffortTtftDeltaSec =
      stdEntry &&
      deepEntry &&
      stdEntry.ttft_sample_count >= MIN_VELOCITY_MODEL_SAMPLES &&
      deepEntry.ttft_sample_count >= MIN_VELOCITY_MODEL_SAMPLES &&
      stdEntry.median_ttft_sec != null &&
      deepEntry.median_ttft_sec != null
        ? round2(deepEntry.median_ttft_sec - stdEntry.median_ttft_sec)
        : null;

    const byTimeSlot: VelocityTimeSlotEntry[] = this.timeSlots.map(slot => {
      const sp = slot.speedTracker.summary();
      const m50 = slot.ttftHist.quantile(0.5);
      const m90 = slot.ttftHist.quantile(0.9);
      let domModel: string | null = null;
      let domCount = 0;
      for (const [m, c] of slot.modelCounts.entries()) {
        if (c > domCount || (c === domCount && c > 0 && (domModel === null || m.localeCompare(domModel) < 0))) {
          domCount = c;
          domModel = m;
        }
      }
      return {
        slot_index: slot.slotIndex,
        label: slot.label,
        avg_tps: sp.avg_output_tps,
        median_ttft_sec: m50 !== null ? round2(m50) : null,
        p90_ttft_sec: m90 !== null ? round2(m90) : null,
        speed_sample_count: sp.speed_sample_count,
        ttft_sample_count: slot.ttftHist.count,
        dominant_model: domModel ? this.reportModelLabelResolver(domModel) : null,
      };
    });

    const reliableSlots = byTimeSlot.filter(s => s.speed_sample_count >= MIN_VELOCITY_MODEL_SAMPLES && s.avg_tps !== null);
    const slowestSlotLabel = reliableSlots.length >= 2
      ? [...reliableSlots].sort((a, b) => (a.avg_tps ?? Infinity) - (b.avg_tps ?? Infinity))[0]!.label
      : null;

    const reliableFastest = byModel.find(m => m.is_reliable && m.avg_tps !== null) ?? null;
    const fastestModel = reliableFastest;

    const narrative: string[] = [];
    if (avgTps !== null) {
      narrative.push(
        this.t('insights.token_velocity.narrative_avg', {
          tps: avgTps,
          samples: globalSpeed.speed_sample_count.toLocaleString('en-US'),
          ttft: medianTtftSec !== null ? `${medianTtftSec}s` : '—',
        }),
      );
      if (fastestModel && fastestModel.avg_tps !== null) {
        narrative.push(
          this.t('insights.token_velocity.narrative_fastest', {
            model: fastestModel.display_name,
            tps: fastestModel.avg_tps,
          }),
        );
      }
    } else if (medianTtftSec !== null) {
      narrative.push(
        this.t('insights.token_velocity.narrative_ttft_only', {
          ttft: `${medianTtftSec}s`,
          p90: p90TtftSec !== null ? `${p90TtftSec}s` : '—',
          samples: this.globalTtftHist.count.toLocaleString('en-US'),
        }),
      );
    } else {
      narrative.push(this.t('insights.token_velocity.no_samples'));
    }

    const badge = medianTtftSec !== null
      ? this.t('insights.token_velocity.badge_ttft', { ttft: `${round1(medianTtftSec)}s` })
      : avgTps !== null
        ? this.t('insights.token_velocity.badge_samples', { count: globalSpeed.speed_sample_count })
        : this.t('insights.token_velocity.badge_empty');

    const metrics: InsightMetricPill[] = [
      {
        id: 'ttft_p50_p90',
        label: this.t('insights.token_velocity.metric.ttft.label'),
        value: medianTtftSec !== null
          ? (p90TtftSec !== null ? `${medianTtftSec}s / ${p90TtftSec}s` : `${medianTtftSec}s`)
          : '—',
        detail: highEffortTtftDeltaSec !== null && highEffortTtftDeltaSec > 0.2
          ? this.t('insights.token_velocity.metric.ttft.detail_effort_tax', { delta: highEffortTtftDeltaSec })
          : this.t('insights.token_velocity.metric.ttft.detail'),
      },
      {
        id: 'fastest_model',
        label: this.t('insights.token_velocity.metric.fastest.label'),
        value: fastestModel?.avg_tps != null ? `${fastestModel.avg_tps} tok/s` : '—',
        detail: fastestModel
          ? `${fastestModel.display_name} · ${fastestModel.sample_count}`
          : (byModel.some(m => m.avg_tps !== null)
              ? this.t('insights.token_velocity.metric.fastest.low_sample_waiting', { min: MIN_VELOCITY_MODEL_SAMPLES })
              : '—'),
      },
      {
        id: 'total_wait',
        label: this.t('insights.token_velocity.metric.wait.label'),
        value: pairedWaitSampleCount > 0 && totalWaitSeconds > 0 ? this.formatWaitDuration(totalWaitSeconds) : '—',
        detail: pairedWaitSampleCount > 0 && totalWaitSeconds > 0
          ? this.t('insights.token_velocity.metric.wait.detail', {
              ttft: this.formatWaitDuration(pairedTtftSeconds),
              stream: this.formatWaitDuration(pairedStreamingSeconds),
            })
          : (totalTtftSeconds > 0 || totalStreamingSeconds > 0)
            ? this.t('insights.token_velocity.metric.wait.detail', {
                ttft: totalTtftSeconds > 0 ? this.formatWaitDuration(totalTtftSeconds) : '—',
                stream: totalStreamingSeconds > 0 ? this.formatWaitDuration(totalStreamingSeconds) : '—',
              })
            : this.t('insights.token_velocity.metric.wait.detail_empty'),
      },
    ];

    const insights: InsightTakeaway[] = [];
    if (narrative[0]) {
      insights.push({
        id: 'key_takeaway',
        kind: 'highlight',
        title: avgTps !== null
          ? this.t('insights.token_velocity.takeaway.avg.title', { tps: avgTps })
          : medianTtftSec !== null
            ? this.t('insights.token_velocity.takeaway.ttft_only.title', { ttft: medianTtftSec })
            : this.t('insights.token_velocity.takeaway.empty.title'),
        detail: narrative[0],
      });
    }
    if (narrative[1]) {
      insights.push({
        id: 'fastest_benchmark',
        kind: 'benchmark',
        title: this.t('insights.token_velocity.takeaway.fastest.title'),
        detail: narrative[1],
      });
    }

    const headlineValue = avgTps !== null
      ? `${avgTps}`
      : medianTtftSec !== null
        ? `${medianTtftSec}s`
        : '—';
    const headlineUnit = avgTps !== null
      ? 'tok/s'
      : medianTtftSec !== null
        ? this.t('insights.token_velocity.ttft_unit')
        : '';
    const summaryLine = avgTps !== null
      ? (fastestModel?.avg_tps != null
          ? this.t('insights.token_velocity.summary_fastest', {
              model: fastestModel.display_name,
              tps: fastestModel.avg_tps,
            })
          : this.t('insights.token_velocity.summary', {
              ttft: medianTtftSec !== null ? `${round1(medianTtftSec)}s` : '—',
              samples: globalSpeed.speed_sample_count,
            }))
      : medianTtftSec !== null
        ? this.t('insights.token_velocity.summary_ttft_only', {
            ttft: `${round1(medianTtftSec)}s`,
            samples: this.globalTtftHist.count,
          })
        : this.t('insights.token_velocity.no_samples');

    // Sparkline strictly drops null avg_tps buckets (no 0 cliff!)
    const validTpsBuckets = buckets.filter(b => b.avg_tps !== null).map(b => b.avg_tps!);

    const subTakeaways: Record<string, string> = {};
    if (narrative[0]) {
      subTakeaways.speed_trend = narrative[0];
    }
    const topUsedVelModel = [...byModel]
      .filter(m => m.avg_tps !== null && m.median_ttft_sec !== null)
      .sort((a, b) => b.sample_count - a.sample_count || a.model.localeCompare(b.model))[0] ?? null;
    if (fastestModel && fastestModel.avg_tps !== null && topUsedVelModel && topUsedVelModel.model !== fastestModel.model) {
      subTakeaways.model_speed = this.t('insights.token_velocity.sub_takeaway.model_speed', {
        fastest: fastestModel.display_name,
        fastestTps: fastestModel.avg_tps,
        topModel: topUsedVelModel.display_name,
        topTps: topUsedVelModel.avg_tps!,
        topTtft: `${topUsedVelModel.median_ttft_sec}s`,
      });
    } else if (narrative[1]) {
      subTakeaways.model_speed = narrative[1];
    } else if (narrative[0]) {
      subTakeaways.model_speed = narrative[0];
    }
    if (medianTtftSec !== null) {
      subTakeaways.ttft_trend = this.t('insights.token_velocity.sub_takeaway.ttft', {
        p50: `${medianTtftSec}s`,
        p90: p90TtftSec !== null ? `${p90TtftSec}s` : '—',
        samples: this.globalTtftHist.count.toLocaleString('en-US'),
      });
    }

    return {
      id: 'token_velocity',
      title: this.t('insights.card.token_velocity.title'),
      subtitle: this.t('insights.card.token_velocity.subtitle'),
      headline_value: headlineValue,
      headline_unit: headlineUnit,
      summary_line: summaryLine,
      badge,
      metrics,
      insights,
      ...(Object.keys(subTakeaways).length > 0 ? { sub_takeaways: subTakeaways } : {}),
      sparkline: downsampleSparkline(validTpsBuckets),
      narrative,
      has_data: avgTps !== null || medianTtftSec !== null,
      data: {
        avg_tps: avgTps,
        median_ttft_sec: medianTtftSec,
        p90_ttft_sec: p90TtftSec,
        sample_count: globalSpeed.speed_sample_count,
        ttft_sample_count: this.globalTtftHist.count,
        total_streaming_seconds: totalStreamingSeconds,
        total_ttft_seconds: totalTtftSeconds,
        total_wait_seconds: totalWaitSeconds,
        paired_wait_sample_count: pairedWaitSampleCount,
        high_effort_ttft_delta_sec: highEffortTtftDeltaSec,
        slowest_slot_label: slowestSlotLabel,
        buckets,
        by_model: byModel,
        by_effort: byEffort,
        by_time_slot: byTimeSlot,
      },
    };
  }

  private buildSessionDepthCard(sessionAnalytics: ReturnType<InsightsAccumulator['analyzeOrderedSessions']>): InsightCard<SessionDepthCardData> {
    const totalSessions = this.trackedSessionsCount;
    const bucketAgg = this.sessionBucketAgg;
    const trackedRequests = this.trackedRequestsCount;
    const trackedTokens = this.trackedTokensCount;

    const topSessions: SessionDepthTopSession[] = this.topSessionCandidates.map(({ _sortKey: _k, ...rest }) => rest);
    const longest = topSessions[0] ?? null;
    const topTasks: SessionDepthTopTask[] = this.topTaskCandidates.map(({ _sortKey: _k, ...rest }) => rest);
    const longestTask = topTasks[0] ?? null;

    const avgTurns = totalSessions > 0 ? round1(trackedRequests / totalSessions) : 0;
    const medianTurns = totalSessions > 0 ? round1(quantileFromHistogram(this.allTurnsHist, 0.5) ?? 0) : 0;
    const p90Turns = totalSessions > 0 ? round1(quantileFromHistogram(this.allTurnsHist, 0.9) ?? 0) : 0;
    const avgTokens = totalSessions > 0 ? Math.round(trackedTokens / totalSessions) : 0;
    const sessionIdCoveragePct = this.totalRequests > 0 ? round1((trackedRequests / this.totalRequests) * 100) : 0;

    // D22: Largest Remainder Method closure so distribution shares sum to exactly 100.0%
    const sessionShares = totalSessions > 0
      ? allocateClosedSharesTenths([
          { key: 'short', value: bucketAgg.short.sessions },
          { key: 'medium', value: bucketAgg.medium.sessions },
          { key: 'long', value: bucketAgg.long.sessions },
          { key: 'deep', value: bucketAgg.deep.sessions },
        ])
      : {};
    const tokenShares = trackedTokens > 0
      ? allocateClosedSharesTenths([
          { key: 'short', value: bucketAgg.short.tokens },
          { key: 'medium', value: bucketAgg.medium.tokens },
          { key: 'long', value: bucketAgg.long.tokens },
          { key: 'deep', value: bucketAgg.deep.tokens },
        ])
      : {};

    // Empty state returns [] (NEVER 4 fake 0% bars!)
    const distribution: SessionDepthBucket[] = totalSessions > 0
      ? [
          {
            id: 'short',
            min_turns: 1,
            max_turns: 5,
            label: this.t('insights.session_depth.bucket.short.label'),
            range_label: this.t('insights.session_depth.bucket.short.range'),
            sessions: bucketAgg.short.sessions,
            share_pct: sessionShares.short ?? 0,
            tokens: bucketAgg.short.tokens,
            token_share_pct: tokenShares.short ?? 0,
            cache_hit_rate_pct: bucketAgg.short.prompt > 0 ? round1((bucketAgg.short.cached / bucketAgg.short.prompt) * 100) : 0,
          },
          {
            id: 'medium',
            min_turns: 6,
            max_turns: 20,
            label: this.t('insights.session_depth.bucket.medium.label'),
            range_label: this.t('insights.session_depth.bucket.medium.range'),
            sessions: bucketAgg.medium.sessions,
            share_pct: sessionShares.medium ?? 0,
            tokens: bucketAgg.medium.tokens,
            token_share_pct: tokenShares.medium ?? 0,
            cache_hit_rate_pct: bucketAgg.medium.prompt > 0 ? round1((bucketAgg.medium.cached / bucketAgg.medium.prompt) * 100) : 0,
          },
          {
            id: 'long',
            min_turns: 21,
            max_turns: 60,
            label: this.t('insights.session_depth.bucket.long.label'),
            range_label: this.t('insights.session_depth.bucket.long.range'),
            sessions: bucketAgg.long.sessions,
            share_pct: sessionShares.long ?? 0,
            tokens: bucketAgg.long.tokens,
            token_share_pct: tokenShares.long ?? 0,
            cache_hit_rate_pct: bucketAgg.long.prompt > 0 ? round1((bucketAgg.long.cached / bucketAgg.long.prompt) * 100) : 0,
          },
          {
            id: 'deep',
            min_turns: 61,
            max_turns: null,
            label: this.t('insights.session_depth.bucket.deep.label'),
            range_label: this.t('insights.session_depth.bucket.deep.range'),
            sessions: bucketAgg.deep.sessions,
            share_pct: sessionShares.deep ?? 0,
            tokens: bucketAgg.deep.tokens,
            token_share_pct: tokenShares.deep ?? 0,
            cache_hit_rate_pct: bucketAgg.deep.prompt > 0 ? round1((bucketAgg.deep.cached / bucketAgg.deep.prompt) * 100) : 0,
          },
        ]
      : [];

    const byModel: SessionDepthModelEntry[] = [...sessionAnalytics.modelSessionStats.entries()]
      .map(([model, mStat]) => {
        const displayName = this.reportModelLabelResolver(model);
        return {
          model: sanitizePublicModelId(model),
          display_name: displayName,
          short_name: buildShortModelName(displayName),
          sessions: mStat.sessions,
          avg_turns: round1(mStat.turnsSum / mStat.sessions),
          median_turns: round1(quantileFromHistogram(mStat.turnsHist, 0.5) ?? 0),
          p90_turns: round1(quantileFromHistogram(mStat.turnsHist, 0.9) ?? 0),
          deep_share_pct: round1((mStat.deepSessions / mStat.sessions) * 100),
          avg_tokens_per_session: mStat.sessions > 0 ? Math.round(mStat.tokensSum / mStat.sessions) : 0,
        };
      })
      .sort((a, b) => b.sessions - a.sessions || b.median_turns - a.median_turns || a.model.localeCompare(b.model))
      .slice(0, 5);

    const envTotalTok = this.localTokens + this.sshTokens;
    const sshSharePct = envTotalTok > 0 ? round1((this.sshTokens / envTotalTok) * 100) : 0;
    const localSharePct = envTotalTok > 0 ? round1(100 - sshSharePct) : 0;
    const hasSsh = this.sshRequests > 0;
    const showSsh = hasSsh && sshSharePct > 0.05;

    const localAvgTurns = this.localSessionsCount > 0 ? round1(this.localSessionsTurnsSum / this.localSessionsCount) : 0;
    const sshAvgTurns = this.sshSessionsCount > 0 ? round1(this.sshSessionsTurnsSum / this.sshSessionsCount) : 0;
    const localMedianTurns = this.localSessionsCount > 0 ? round1(quantileFromHistogram(this.localTurnsHist, 0.5) ?? 0) : 0;
    const sshMedianTurns = this.sshSessionsCount > 0 ? round1(quantileFromHistogram(this.sshTurnsHist, 0.5) ?? 0) : 0;
    let sshTopModelKey: string | null = null;
    if (showSsh) {
      let bestT = -1;
      for (const [m, tok] of this.sshModelTokens.entries()) {
        if (tok > bestT || (tok === bestT && (sshTopModelKey === null || m.localeCompare(sshTopModelKey) < 0))) {
          bestT = tok;
          sshTopModelKey = m;
        }
      }
    }
    const sshTopModel = sshTopModelKey ? this.reportModelLabelResolver(sshTopModelKey) : null;

    // D22: Compute combined deep+long ratio from raw sums (not rounded bucket percentages)
    const deepPlusLongPct = totalSessions > 0
      ? round1(((bucketAgg.long.sessions + bucketAgg.deep.sessions) / totalSessions) * 100)
      : 0;
    const deepPlusLongTokPct = trackedTokens > 0
      ? round1(((bucketAgg.long.tokens + bucketAgg.deep.tokens) / trackedTokens) * 100)
      : 0;

    const narrative: string[] = [];
    if (totalSessions > 0 && longest) {
      narrative.push(
        this.t('insights.session_depth.narrative_overview', {
          sessions: totalSessions.toLocaleString('en-US'),
          avgTurns,
          maxTurns: longest.turns,
          maxTokens: formatCompactTokens(longest.tokens),
        }),
      );
      if (showSsh) {
        narrative.push(
          this.t('insights.session_depth.narrative_ssh', {
            sshPct: sshSharePct,
            hosts: Math.max(1, this.sshHostIds.size),
          }),
        );
      } else {
        narrative.push(
          this.t('insights.session_depth.narrative_deep_ratio', {
            deepPct: deepPlusLongPct,
          }),
        );
      }
    } else {
      narrative.push(this.t('insights.common.no_data'));
    }

    const badge = showSsh
      ? `SSH ${sshSharePct}%`
      : totalSessions > 0
        ? this.t('insights.session_depth.badge_median', { median: medianTurns })
        : this.t('insights.common.no_data_short');

    const metrics: InsightMetricPill[] = longestTask
      ? [
          {
            id: 'longest_task',
            label: this.t('insights.session_depth.metric.longest_task.label'),
            value: formatTaskDurationCompact(longestTask.duration_sec),
            detail: `${longestTask.date.slice(5)} · ${this.t('insights.session_depth.steps_short', { count: longestTask.llm_steps })}${longestTask.top_model ? ` · ${buildShortModelName(longestTask.top_model)}` : ''}`,
          },
          {
            id: 'longest_session',
            label: this.t('insights.session_depth.metric.longest.label'),
            value: longest ? this.t('insights.session_depth.steps_short', { count: longest.turns }) : '—',
            detail: longest
              ? `${longest.date.slice(5)} · ${formatCompactTokens(longest.tokens)}${longest.top_model ? ` · ${buildShortModelName(longest.top_model)}` : ''}`
              : '—',
          },
          showSsh
            ? {
                id: 'env_split',
                label: this.t('insights.session_depth.metric.env.label'),
                value: `${sshSharePct}%`,
                detail: this.t('insights.session_depth.metric.env.detail', { hosts: Math.max(1, this.sshHostIds.size) }),
              }
            : {
                id: 'deep_threads',
                label: this.t('insights.session_depth.metric.deep.label'),
                value: totalSessions > 0 ? `${deepPlusLongPct}%` : '—',
                detail: totalSessions > 0
                  ? this.t('insights.session_depth.metric.deep.detail', { tokPct: deepPlusLongTokPct })
                  : '—',
              },
        ]
      : [
          {
            id: 'longest_session',
            label: this.t('insights.session_depth.metric.longest.label'),
            value: longest ? this.t('insights.session_depth.steps_short', { count: longest.turns }) : '—',
            detail: longest
              ? `${longest.date.slice(5)} · ${formatCompactTokens(longest.tokens)}${longest.top_model ? ` · ${buildShortModelName(longest.top_model)}` : ''}`
              : '—',
          },
          {
            id: 'deep_threads',
            label: this.t('insights.session_depth.metric.deep.label'),
            value: totalSessions > 0 ? `${deepPlusLongPct}%` : '—',
            detail: totalSessions > 0
              ? this.t('insights.session_depth.metric.deep.detail', { tokPct: deepPlusLongTokPct })
              : '—',
          },
          showSsh
            ? {
                id: 'env_split',
                label: this.t('insights.session_depth.metric.env.label'),
                value: `${sshSharePct}%`,
                detail: this.t('insights.session_depth.metric.env.detail', { hosts: Math.max(1, this.sshHostIds.size) }),
              }
            : {
                id: 'total_sessions',
                label: this.t('insights.session_depth.metric.total.label'),
                value: totalSessions > 0 ? totalSessions.toLocaleString('en-US') : '—',
                detail: totalSessions > 0
                  ? this.t('insights.session_depth.metric.total.detail', { tokens: formatCompactTokens(avgTokens) })
                  : '—',
              },
        ];

    const insights: InsightTakeaway[] = [];
    if (narrative[0]) {
      insights.push({
        id: 'key_takeaway',
        kind: 'highlight',
        title: this.t('insights.session_depth.takeaway.overview.title'),
        detail: narrative[0],
      });
    }
    if (narrative[1]) {
      insights.push({
        id: 'secondary_finding',
        kind: 'benchmark',
        title: showSsh
          ? this.t('insights.session_depth.takeaway.ssh.title')
          : this.t('insights.session_depth.takeaway.deep.title'),
        detail: narrative[1],
      });
    }

    const subTakeaways: Record<string, string> = {};
    if (narrative[0]) {
      subTakeaways.depth_distribution = narrative[0];
    }
    // D22: Require at least 2 models with >= 3 sessions each before claiming a "deepest" model
    const comparableDepthModels = byModel.filter(m => m.sessions >= 3);
    const deepestModel = comparableDepthModels.length >= 2
      ? [...comparableDepthModels].sort((a, b) => b.p90_turns - a.p90_turns || b.median_turns - a.median_turns || b.sessions - a.sessions || a.model.localeCompare(b.model))[0]!
      : null;
    if (deepestModel) {
      subTakeaways.depth_by_model = this.t('insights.session_depth.sub_takeaway.by_model', {
        model: deepestModel.display_name,
        p50: Math.round(deepestModel.median_turns),
        p90: Math.round(deepestModel.p90_turns),
      });
    }
    if (longestTask) {
      subTakeaways.longest_tasks = longestTask.tool_calls > 0
        ? this.t('insights.session_depth.sub_takeaway.longest_tasks', {
            duration: formatTaskDurationCompact(longestTask.duration_sec),
            steps: longestTask.llm_steps,
            tools: longestTask.tool_calls,
            tokens: formatCompactTokens(longestTask.tokens),
          })
        : this.t('insights.session_depth.sub_takeaway.longest_tasks_no_tools', {
            duration: formatTaskDurationCompact(longestTask.duration_sec),
            steps: longestTask.llm_steps,
            tokens: formatCompactTokens(longestTask.tokens),
          });
    }

    return {
      id: 'session_depth',
      title: this.t('insights.card.session_depth.title'),
      subtitle: showSsh
        ? this.t('insights.card.session_depth.subtitle')
        : this.t('insights.card.session_depth.subtitle_local'),
      headline_value: totalSessions > 0 ? `${avgTurns}` : '—',
      headline_unit: totalSessions > 0 ? this.t('insights.session_depth.steps_per_session_unit') : '',
      summary_line: totalSessions > 0 && longest
        ? (showSsh
            ? this.t('insights.session_depth.summary_peak', {
                sessions: totalSessions,
                median: medianTurns,
                maxSteps: longest.turns,
              })
            : this.t('insights.session_depth.summary_deep_peak', {
                sessions: totalSessions,
                deepPct: Math.round(deepPlusLongPct),
                maxSteps: longest.turns,
              }))
        : this.t('insights.common.no_data'),
      badge,
      metrics,
      insights,
      ...(Object.keys(subTakeaways).length > 0 ? { sub_takeaways: subTakeaways } : {}),
      sparkline: distribution.map(b => b.share_pct),
      narrative,
      has_data: totalSessions > 0,
      data: {
        total_sessions: totalSessions,
        avg_turns_per_session: avgTurns,
        median_turns: medianTurns,
        p90_turns: p90Turns,
        avg_tokens_per_session: avgTokens,
        untracked_requests: this.untrackedSessionRequests,
        attributed_request_pct: this.totalRequests > 0
          ? round1(((this.totalRequests - this.untrackedSessionRequests) / this.totalRequests) * 100)
          : 0,
        session_id_coverage_pct: sessionIdCoveragePct,
        longest_session: longest,
        top_sessions: topSessions,
        longest_task: longestTask,
        top_tasks: topTasks,
        tracked_task_count: this.trackedTasksCount,
        distribution,
        by_model: byModel,
        environment_share: {
          has_ssh: hasSsh,
          local_tokens: this.localTokens,
          ssh_tokens: this.sshTokens,
          local_requests: this.localRequests,
          ssh_requests: this.sshRequests,
          local_share_pct: localSharePct,
          ssh_share_pct: sshSharePct,
          ssh_host_count: this.sshHostIds.size,
          local_sessions: this.localSessionsCount,
          ssh_sessions: this.sshSessionsCount,
          local_avg_turns: localAvgTurns,
          ssh_avg_turns: sshAvgTurns,
          local_median_turns: localMedianTurns,
          ssh_median_turns: sshMedianTurns,
          ssh_top_model: sshTopModel,
        },
      },
    };
  }

  private buildDevProfileCard(ctx: {
    compute: ComputeValueCardData;
    models: ModelMixCardData;
    cache: CacheHitCardData;
    rhythm: CodingRhythmCardData;
    velocity: TokenVelocityCardData;
    sessions: SessionDepthCardData;
    coveredDays: number;
  }): InsightCard<DevProfileCardData> {
    const nightReq = this.hourlyRequests.slice(0, 5).reduce((a, b) => a + b, 0) + this.hourlyRequests[23]!;
    const nightSharePct = this.totalRequests > 0 ? round1((nightReq / this.totalRequests) * 100) : 0;
    const hasEffortSignal = ctx.models.tagged_effort_request_pct > 0;
    const highThinkingPct = ctx.models.deep_thinking_share_pct ?? 0;

    const longBucket = ctx.sessions.distribution.find(d => d.id === 'long');
    const deepBucket = ctx.sessions.distribution.find(d => d.id === 'deep');
    const shortBucket = ctx.sessions.distribution.find(d => d.id === 'short');
    const medBucket = ctx.sessions.distribution.find(d => d.id === 'medium');
    const totalSessionsCount = ctx.sessions.total_sessions;
    const deepThreadPct = totalSessionsCount > 0
      ? round1((((longBucket?.sessions ?? 0) + (deepBucket?.sessions ?? 0)) / totalSessionsCount) * 100)
      : 0;
    const quickMedSessionPct = totalSessionsCount > 0
      ? round1((((shortBucket?.sessions ?? 0) + (medBucket?.sessions ?? 0)) / totalSessionsCount) * 100)
      : 0;

    const avgDailyReq = ctx.rhythm.active_days > 0 ? this.totalRequests / ctx.rhythm.active_days : 0;
    const avgOutputPerReq = this.totalRequests > 0 ? this.totalOutputTokens / this.totalRequests : 0;

    // Calendar-day coveredDays with >= 7 day floor so 1-day user doesn't score 100% stability
    const calendarCovered = Math.max(ctx.coveredDays, ctx.rhythm.active_days);
    const stabilityDenom = Math.max(7, calendarCovered);
    const activeStabilityPct = this.totalRequests > 0
      ? Math.min(100, round1((ctx.rhythm.active_days / stabilityDenom) * 100))
      : 0;

    // D22: Model agility uses ALL active models and exact unrounded shares (top_models stays capped at 8)
    const positiveTokenModels = [...this.modelTotals.values()].filter(s => s.tokens > 0);
    const activeModels = positiveTokenModels.length > 0 ? positiveTokenModels.length : this.modelTotals.size;
    let entropy = 0;
    if (this.totalTokens > 0) {
      for (const s of positiveTokenModels) {
        const p = s.tokens / this.totalTokens;
        if (p > 0) entropy -= p * Math.log(p);
      }
    }
    const modelAgilityPct = activeModels <= 1
      ? 0
      : Math.min(100, round1((entropy / Math.log(Math.max(3, activeModels))) * 100));
    const modelEntropyNorm = activeModels <= 1 ? 0 : Math.min(1, entropy / Math.log(activeModels));

    const status: DevProfileStatus =
      this.totalRequests === 0
        ? 'empty'
        : (this.totalRequests < DEV_PROFILE_MIN_REQUESTS || ctx.rhythm.active_days < DEV_PROFILE_MIN_ACTIVE_DAYS)
          ? 'calibrating'
          : 'ready';

    const top1SharePct = ctx.models.top_models[0]?.share_pct ?? 0;
    const sshSharePct = ctx.sessions.environment_share.ssh_share_pct;
    const sshHostCount = ctx.sessions.environment_share.ssh_host_count;

    let archetypeId: DevProfileArchetypeId = 'steady_craftsman';
    let archetypeScore = 0;
    let secondaryArchetypeId: DevProfileArchetypeId | null = null;
    let driverAxisId = '';
    const matchReasons: string[] = [];

    if (status === 'empty') {
      archetypeId = 'uncalibrated';
    } else if (status === 'calibrating') {
      archetypeId = 'calibrating';
      matchReasons.push(
        this.t('insights.dev_profile.reason.calibrating', {
          requests: this.totalRequests,
          minRequests: DEV_PROFILE_MIN_REQUESTS,
          days: ctx.rhythm.active_days,
          minDays: DEV_PROFILE_MIN_ACTIVE_DAYS,
        }),
      );
    } else {
      // Normalized competitive scoring across 7 distinct archetypes (no cache_architect black hole!)
      const candidates: Array<{ id: DevProfileArchetypeId; score: number; driver: string }> = [
        {
          id: 'deep_reasoner',
          score: hasEffortSignal
            ? 0.75 * ramp(highThinkingPct, 25, 70) + 0.25 * ramp(avgOutputPerReq, 1200, 4500)
            : 0,
          driver: 'deep_thinking',
        },
        {
          id: 'marathon_debugger',
          score:
            0.55 * ramp(deepThreadPct, 20, 60) +
            0.30 * ramp(ctx.sessions.avg_turns_per_session, 8, 28) +
            0.15 * ramp(ctx.cache.overall_hit_rate_pct, 70, 92),
          driver: 'session_depth',
        },
        {
          id: 'polyglot_orchestrator',
          score:
            (activeModels >= 3 ? 1 : 0) *
            (0.65 * ramp(modelEntropyNorm, 0.55, 0.90) + 0.35 * ramp(100 - top1SharePct, 40, 70)),
          driver: 'model_agility',
        },
        {
          id: 'loyal_craftsman',
          score:
            0.60 * ramp(top1SharePct, 75, 96) +
            0.25 * ramp(ctx.cache.overall_hit_rate_pct, 75, 93) +
            0.15 * ramp(activeStabilityPct, 35, 80),
          driver: 'cache_reuse',
        },
        {
          id: 'high_velocity_shipper',
          score:
            0.60 * ramp(avgDailyReq, 25, 90) +
            0.25 * ramp(quickMedSessionPct, 55, 90) +
            0.15 * ramp(ctx.velocity.avg_tps ?? 60, 50, 120),
          driver: 'cadence_stability',
        },
        {
          id: 'night_builder',
          score: (nightReq >= 15 ? 1 : 0) * ramp(nightSharePct, 20, 55),
          driver: 'cadence_stability',
        },
        {
          id: 'multi_host_engineer',
          score:
            (this.sshRequests >= 5 && sshSharePct >= 20 ? 1 : 0) *
            (0.70 * ramp(sshSharePct, 20, 65) + 0.30 * ramp(Math.max(1, sshHostCount), 1, 4)),
          driver: 'session_depth',
        },
      ];

      candidates.sort((a, b) => b.score - a.score);
      const top = candidates[0]!;
      const runnerUp = candidates[1]!;

      if (top.score >= 55) {
        archetypeId = top.id;
        archetypeScore = Math.round(top.score);
        driverAxisId = top.driver;
        if (runnerUp.score >= 55 && top.score - runnerUp.score <= 18) {
          secondaryArchetypeId = runnerUp.id;
        }
      } else {
        archetypeId = 'steady_craftsman';
        archetypeScore = Math.round(Math.max(50, activeStabilityPct));
        driverAxisId = 'cadence_stability';
      }

      // Quantified match reasons explaining why this archetype won
      if (archetypeId === 'deep_reasoner') {
        matchReasons.push(this.t('insights.dev_profile.reason.deep_reasoner', { pct: highThinkingPct }));
      } else if (archetypeId === 'marathon_debugger') {
        matchReasons.push(this.t('insights.dev_profile.reason.marathon_debugger', { pct: deepThreadPct, avg: ctx.sessions.avg_turns_per_session }));
      } else if (archetypeId === 'polyglot_orchestrator') {
        matchReasons.push(this.t('insights.dev_profile.reason.polyglot', { count: activeModels, topShare: top1SharePct }));
      } else if (archetypeId === 'loyal_craftsman') {
        matchReasons.push(this.t('insights.dev_profile.reason.loyal', { model: ctx.models.top_models[0]?.display_name ?? '—', share: top1SharePct }));
      } else if (archetypeId === 'high_velocity_shipper') {
        matchReasons.push(this.t('insights.dev_profile.reason.velocity', { daily: Math.round(avgDailyReq) }));
      } else if (archetypeId === 'night_builder') {
        matchReasons.push(this.t('insights.dev_profile.reason.night', { pct: nightSharePct }));
      } else if (archetypeId === 'multi_host_engineer') {
        matchReasons.push(this.t('insights.dev_profile.reason.multi_host', { pct: sshSharePct, hosts: Math.max(1, sshHostCount) }));
      } else {
        matchReasons.push(this.t('insights.dev_profile.reason.steady', { days: ctx.rhythm.active_days, hit: ctx.cache.overall_hit_rate_pct }));
      }
      if (ctx.cache.overall_hit_rate_pct >= CACHE_HIT_TARGET_PCT && archetypeId !== 'steady_craftsman') {
        matchReasons.push(this.t('insights.dev_profile.reason.cache_bonus', { rate: ctx.cache.overall_hit_rate_pct }));
      }
    }

    // Composable contextual modifiers (max 2)
    const modifiers: DevProfileModifier[] = [];
    if (status === 'ready') {
      if (nightSharePct >= 25 && nightReq >= 10 && archetypeId !== 'night_builder') {
        modifiers.push({
          id: 'night_owl',
          label: this.t('insights.dev_profile.modifier.night_owl.label'),
          detail: this.t('insights.dev_profile.modifier.night_owl.detail', { pct: Math.round(nightSharePct) }),
        });
      }
      if (sshSharePct >= 15 && this.sshRequests >= 5 && archetypeId !== 'multi_host_engineer') {
        modifiers.push({
          id: 'ssh_remote',
          label: this.t('insights.dev_profile.modifier.ssh_remote.label'),
          detail: this.t('insights.dev_profile.modifier.ssh_remote.detail', { pct: Math.round(sshSharePct) }),
        });
      }
      if (ctx.cache.overall_hit_rate_pct >= 85 && ctx.cache.total_prompt_tokens > 0 && modifiers.length < 2) {
        modifiers.push({
          id: 'high_cache',
          label: this.t('insights.dev_profile.modifier.high_cache.label'),
          detail: this.t('insights.dev_profile.modifier.high_cache.detail', { rate: ctx.cache.overall_hit_rate_pct }),
        });
      }
      if (ctx.rhythm.longest_streak_days >= 14 && modifiers.length < 2) {
        modifiers.push({
          id: 'long_streak',
          label: this.t('insights.dev_profile.modifier.long_streak.label'),
          detail: this.t('insights.dev_profile.modifier.long_streak.detail', { days: ctx.rhythm.longest_streak_days }),
        });
      }
      if (highThinkingPct >= 40 && archetypeId !== 'deep_reasoner' && modifiers.length < 2) {
        modifiers.push({
          id: 'deep_focus',
          label: this.t('insights.dev_profile.modifier.deep_focus.label'),
          detail: this.t('insights.dev_profile.modifier.deep_focus.detail', { pct: Math.round(highThinkingPct) }),
        });
      }
    }

    const title = this.t(`insights.archetype.${archetypeId}.title`);
    const tagline = this.t(`insights.archetype.${archetypeId}.tagline`);

    const traits: string[] = [];
    if (ctx.models.top_models[0]) {
      traits.push(this.t('insights.dev_profile.trait_model', { model: ctx.models.top_models[0].short_name }));
    }
    if (ctx.cache.overall_hit_rate_pct > 0) {
      traits.push(this.t('insights.dev_profile.trait_cache', { rate: ctx.cache.overall_hit_rate_pct }));
    }
    if (ctx.rhythm.peak_hour !== null) {
      traits.push(this.t('insights.dev_profile.trait_peak_hour', { window: ctx.rhythm.peak_hour_window }));
    }
    if (ctx.sessions.environment_share.has_ssh && sshSharePct > 0.05) {
      traits.push(this.t('insights.dev_profile.trait_ssh', { pct: sshSharePct }));
    }

    // Engineering scale anchor: ~12 output tokens ≈ 1 line of code; ~1.5 output tokens ≈ 1 word equivalent
    const estimatedCodeLines = Math.round(this.totalOutputTokens / 12);
    const estimatedDocWords = Math.round(this.totalOutputTokens / 1.5);

    const highlights: DevProfileHighlight[] = [
      {
        id: 'total_tokens',
        label: this.t('insights.highlight.total_tokens'),
        value: formatCompactTokens(this.totalTokens),
        detail: this.t('insights.highlight.requests_detail', { count: this.totalRequests }),
      },
      {
        id: 'compute_usd',
        label: this.t('insights.highlight.compute_usd'),
        value: ctx.compute.pricing_coverage === 'unpriced' ? this.t('insights.compute_value.unpriced') : formatUsd(ctx.compute.total_usd),
        detail: ctx.compute.total_cache_saved_usd > 0
          ? this.t('insights.highlight.saved_detail', { saved: formatUsd(ctx.compute.total_cache_saved_usd) })
          : this.t('insights.highlight.active_days_detail', { days: ctx.rhythm.active_days }),
      },
      {
        id: 'longest_streak',
        label: this.t('insights.highlight.longest_streak'),
        value: `${ctx.rhythm.longest_streak_days}`,
        detail: this.t('insights.highlight.days_unit'),
      },
      {
        id: 'peak_day',
        label: this.t('insights.highlight.peak_day'),
        value: ctx.rhythm.peak_day ? formatCompactTokens(ctx.rhythm.peak_day.tokens) : '—',
        detail: ctx.rhythm.peak_day?.date ?? '—',
      },
      {
        id: 'longest_session',
        label: this.t('insights.highlight.longest_session'),
        value: ctx.sessions.longest_session ? `${ctx.sessions.longest_session.turns}` : '—',
        detail: ctx.sessions.longest_session
          ? (ctx.sessions.longest_task
              ? this.t('insights.highlight.longest_session_with_task', {
                  tokens: formatCompactTokens(ctx.sessions.longest_session.tokens),
                  taskDuration: formatTaskDurationCompact(ctx.sessions.longest_task.duration_sec),
                })
              : formatCompactTokens(ctx.sessions.longest_session.tokens))
          : '—',
      },
      {
        id: 'code_scale',
        label: this.t('insights.highlight.output_tokens'),
        value: formatCompactTokens(this.totalOutputTokens),
        detail: this.t('insights.highlight.output_tokens_unit'),
      },
    ];

    const narrative: string[] = [];
    if (status === 'ready') {
      narrative.push(tagline);
      narrative.push(
        this.t(
          ctx.rhythm.active_days === 1
            ? 'insights.dev_profile.narrative_output_scale_one'
            : 'insights.dev_profile.narrative_output_scale',
          {
            tokens: formatCompactTokens(this.totalOutputTokens),
            days: ctx.rhythm.active_days,
          },
        ),
      );
    } else if (status === 'calibrating') {
      narrative.push(matchReasons[0] ?? tagline);
    } else {
      narrative.push(this.t('insights.common.no_data'));
    }

    const badge = status === 'ready'
      ? this.t('insights.dev_profile.badge_active', { days: ctx.rhythm.active_days })
      : status === 'calibrating'
        ? this.t('insights.dev_profile.badge_calibrating', { count: this.totalRequests, min: DEV_PROFILE_MIN_REQUESTS })
        : this.t('insights.common.no_data_short');

    const metrics: InsightMetricPill[] = [
      {
        id: 'code_scale',
        label: this.t('insights.dev_profile.metric.output_tokens.label'),
        value: formatCompactTokens(this.totalOutputTokens),
        detail: this.t('insights.dev_profile.metric.output_tokens.detail'),
      },
      {
        id: 'active_days',
        label: this.t('insights.dev_profile.metric.active_days.label'),
        value: `${ctx.rhythm.active_days}`,
        detail: this.t('insights.dev_profile.metric.active_days.detail', { streak: ctx.rhythm.longest_streak_days }),
      },
      {
        id: 'cache_efficiency',
        label: this.t('insights.dev_profile.metric.cache.label'),
        value: `${ctx.cache.overall_hit_rate_pct}%`,
        detail: ctx.compute.total_cache_saved_usd > 0
          ? this.t('insights.dev_profile.metric.cache.detail_saved', { saved: formatUsd(ctx.compute.total_cache_saved_usd) })
          : this.t('insights.dev_profile.metric.cache.detail'),
      },
    ];

    const insights: InsightTakeaway[] = [];
    if (status === 'ready') {
      insights.push({
        id: 'key_takeaway',
        kind: 'highlight',
        title: this.t('insights.dev_profile.takeaway.archetype.title', { title }),
        detail: matchReasons[0] ?? tagline,
      });
      if (narrative[1]) {
        insights.push({
          id: 'output_scale',
          kind: 'benchmark',
          title: this.t('insights.dev_profile.takeaway.scale.title'),
          detail: narrative[1],
        });
      }
    } else if (status === 'calibrating') {
      insights.push({
        id: 'key_takeaway',
        kind: 'highlight',
        title,
        detail: matchReasons[0] ?? tagline,
      });
    }

    // All-ratio orthogonal 5-axis radar with short labels (<=5 CJK / <=11 EN chars)
    const dimensions: DevProfileDimension[] = [
      {
        id: 'cache_reuse',
        label: this.t('insights.dev_profile.dim.cache_reuse.label'),
        axis_short_label: this.t('insights.dev_profile.dim.cache_reuse.label'),
        score_pct: Math.min(100, Math.max(0, ctx.cache.overall_hit_rate_pct)),
        value_label: `${ctx.cache.overall_hit_rate_pct}%`,
        detail: ctx.cache.overall_hit_rate_pct >= CACHE_HIT_TARGET_PCT
          ? this.t('insights.dev_profile.dim.cache_reuse.detail_high')
          : this.t('insights.dev_profile.dim.cache_reuse.detail_mid'),
        is_archetype_driver: driverAxisId === 'cache_reuse',
        has_signal: ctx.cache.total_prompt_tokens > 0,
      },
      {
        id: 'deep_thinking',
        label: this.t('insights.dev_profile.dim.deep_thinking.label'),
        axis_short_label: this.t('insights.dev_profile.dim.deep_thinking.label'),
        score_pct: hasEffortSignal ? Math.min(100, Math.max(0, highThinkingPct)) : 0,
        value_label: hasEffortSignal ? `${highThinkingPct}%` : '—',
        detail: hasEffortSignal
          ? this.t('insights.dev_profile.dim.deep_thinking.detail')
          : this.t('insights.dev_profile.dim.deep_thinking.detail_none'),
        is_archetype_driver: driverAxisId === 'deep_thinking',
        has_signal: hasEffortSignal,
      },
      {
        id: 'session_depth',
        label: this.t('insights.dev_profile.dim.session_depth.label'),
        axis_short_label: this.t('insights.dev_profile.dim.session_depth.label'),
        score_pct: Math.min(100, Math.max(0, deepThreadPct)),
        value_label: `${deepThreadPct}%`,
        detail: this.t('insights.dev_profile.dim.session_depth.detail'),
        is_archetype_driver: driverAxisId === 'session_depth',
        has_signal: ctx.sessions.total_sessions > 0,
      },
      {
        id: 'model_agility',
        label: this.t('insights.dev_profile.dim.model_agility.label'),
        axis_short_label: this.t('insights.dev_profile.dim.model_agility.label'),
        score_pct: modelAgilityPct,
        value_label: activeModels > 0
          ? this.t('insights.dev_profile.dim.model_agility.value', { count: activeModels, pct: Math.round(modelAgilityPct) })
          : '—',
        detail: activeModels <= 1
          ? this.t('insights.dev_profile.dim.model_agility.detail_single')
          : this.t('insights.dev_profile.dim.model_agility.detail_multi', { count: activeModels }),
        is_archetype_driver: driverAxisId === 'model_agility',
        has_signal: activeModels > 0,
      },
      {
        id: 'cadence_stability',
        label: this.t('insights.dev_profile.dim.cadence_stability.label'),
        axis_short_label: this.t('insights.dev_profile.dim.cadence_stability.label'),
        score_pct: activeStabilityPct,
        value_label: `${Math.round(activeStabilityPct)}%`,
        detail: this.t('insights.dev_profile.dim.cadence_stability.detail', {
          active: ctx.rhythm.active_days,
          covered: stabilityDenom,
        }),
        is_archetype_driver: driverAxisId === 'cadence_stability',
        has_signal: this.totalRequests > 0,
      },
    ];

    return {
      id: 'dev_profile',
      title: this.t('insights.card.dev_profile.title'),
      subtitle: this.t('insights.card.dev_profile.subtitle'),
      headline_value: status !== 'empty' ? title : '—',
      headline_unit: '',
      summary_line: status === 'ready'
        ? tagline
        : status === 'calibrating'
          ? (matchReasons[0] ?? tagline)
          : this.t('insights.common.no_data'),
      badge,
      metrics,
      insights,
      sparkline: dimensions.map(d => d.score_pct),
      narrative,
      has_data: this.totalRequests > 0,
      data: {
        status,
        sample_progress: {
          requests: this.totalRequests,
          min_requests: DEV_PROFILE_MIN_REQUESTS,
          active_days: ctx.rhythm.active_days,
          min_active_days: DEV_PROFILE_MIN_ACTIVE_DAYS,
        },
        archetype_id: archetypeId,
        archetype_title: title,
        archetype_tagline: tagline,
        archetype_score: archetypeScore,
        secondary_archetype_id: secondaryArchetypeId,
        match_reasons: matchReasons,
        modifiers,
        traits,
        estimated_code_lines: estimatedCodeLines,
        estimated_doc_words: estimatedDocWords,
        total_output_tokens: this.totalOutputTokens,
        highlights,
        dimensions,
      },
    };
  }
}

export function computeInsightsReport(
  events: Iterable<InsightEventSample>,
  snapshots: readonly QuotaCycleSnapshotRow[],
  options: InsightsQueryOptions = {},
): InsightsReport {
  const acc = new InsightsAccumulator(options, snapshots);
  for (const ev of events) {
    acc.addEvent(ev);
  }
  return acc.finalize();
}
