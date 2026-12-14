import type { EnvironmentNode } from './types-core';
import type { AvailableAccountUsageOption } from './types-usage';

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
