import type { QuotaCycleWindowKind } from '../quota-cycle-snapshots.js';

export interface InsightMetricPill {
  id?: string;
  label: string;
  value: string;
  detail: string;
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
