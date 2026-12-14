import type {
  CodingMomentRecord,
  ComputeCostBreakdown,
  ComputeValueCardData,
  DevProfileCardData,
  InsightsLocale,
  LedgerScopeRollup,
  ReportDataAvailability,
  SessionDepthTopTask,
  StreakDateRange,
} from './types.js';

export type AnnualReportPeriod = number | 'rolling_365' | 'all_time';

export interface AnnualReportQueryOptions {
  year?: AnnualReportPeriod;
  accountId?: string;
  accountEmail?: string;
  environmentId?: string;
  nowMs?: number;
  locale?: InsightsLocale;
  /** Internal flag for UsageStatsManager to hydrate available_accounts/available_environments on large ledgers without running ledger.aggregate(). */
  includeScopeRollup?: boolean;
}

export interface AnnualReportPrevYearSummary {
  year: number;
  total_tokens: number;
  total_requests: number;
  active_days: number;
  top_model: string | null;
}

export interface AnnualReportPreloadedMeta {
  availableYears?: Iterable<number>;
  firstEverTimestampSec?: number | null;
  prevYearSummary?: AnnualReportPrevYearSummary | null;
  accountIdentityPairs?: Iterable<readonly [string, string]>;
  accountIdentityPairsComplete?: boolean;
  streamOrderedBySessionGroup?: boolean;
}

export type AnnualSlideId =
  | 'cover'
  | 'model_journey'
  | 'compute_alchemy'
  | 'rhythm_and_depth'
  | 'memorable_moments'
  | 'dev_profile';

export const ANNUAL_SLIDE_ORDER: readonly AnnualSlideId[] = [
  'cover',
  'model_journey',
  'compute_alchemy',
  'rhythm_and_depth',
  'memorable_moments',
  'dev_profile',
];

const LEGACY_ANNUAL_SLIDE_ALIASES: Readonly<Record<string, AnnualSlideId>> = {
  cover: 'cover',
  model_journey: 'model_journey',
  model_mix: 'model_journey',
  monthly_models: 'model_journey',
  compute_alchemy: 'compute_alchemy',
  compute_value: 'compute_alchemy',
  rhythm_and_depth: 'rhythm_and_depth',
  coding_rhythm: 'rhythm_and_depth',
  session_depth: 'rhythm_and_depth',
  memorable_moments: 'memorable_moments',
  milestones: 'dev_profile',
  dev_profile: 'dev_profile',
};

export function resolveAnnualSlideId(raw: string): AnnualSlideId | null {
  return LEGACY_ANNUAL_SLIDE_ALIASES[raw] ?? null;
}

export interface AnnualMonthlyTopModel {
  month: string; // YYYY-MM
  model: string;
  display_name: string;
  tokens: number;
  month_tokens: number;
  share_pct: number;
  requests: number;
  intensity_pct: number; // relative to peak month tokens (0..100)
}

export interface AnnualMilestone {
  id: string;
  category: 'tokens' | 'active_days' | 'cache_saved' | 'streak' | 'session_depth' | 'ssh';
  medal_style: 'dial' | 'rings' | 'star';
  badge_value: string;
  badge_sub: string;
  label: string;
  threshold: number;
  next_threshold?: number | null;
  next_badge_value?: string | null;
  next_gap_label?: string | null;
}

export interface AnnualDailyActivityCell {
  date: string; // YYYY-MM-DD
  tokens: number;
  requests: number;
  level: 0 | 1 | 2 | 3 | 4;
}

export interface AnnualYoYComparison {
  prev_year: number;
  prev_total_tokens: number;
  prev_total_requests: number;
  prev_active_days: number;
  prev_top_model: string | null;
  tokens_delta_pct: number | null;
  requests_delta_pct: number | null;
  active_days_delta: number;
}

export interface AnnualWeeklyRhythm {
  weekday_share_pct: number;
  weekend_share_pct: number;
  weekday_requests: number;
  weekend_requests: number;
  weekday_peak_hour: number | null;
  weekend_peak_hour: number | null;
  /** 0 = Mon ... 6 = Sun */
  by_weekday_requests: number[];
  /** 0 = Mon ... 6 = Sun */
  busiest_weekday: number | null;
}

export interface AnnualPeakDayStory {
  date: string;
  tokens: number;
  requests: number;
  top_model: string | null;
  top_model_id: string | null;
  top_model_display_name: string | null;
  multiplier: number | null;
}

export type AnnualModelEraArchetype = 'devoted' | 'evolved' | 'explorer' | 'emerging';

export interface AnnualModelTransitionMoment {
  month: string;
  from_model: string;
  from_model_id: string;
  from_display_name: string;
  to_model: string;
  to_model_id: string;
  to_display_name: string;
}

export interface AnnualModelBond {
  top_model: string | null;
  top_model_id: string | null;
  top_model_display_name: string | null;
  calls_per_ten: number;
  era_archetype_id: AnnualModelEraArchetype;
  era_archetype: string;
  transition_moment: AnnualModelTransitionMoment | null;
}

export interface AnnualHighlightsStory {
  peak_day_top_model: string | null;
  longest_streak_start: string | null;
  longest_streak_end: string | null;
  late_night_moment: CodingMomentRecord | null;
  early_bird_moment: CodingMomentRecord | null;
  model_era_style: AnnualModelEraArchetype;
  primary_transition: {
    month: string;
    from_model: string;
    to_model: string;
  } | null;
  top_model_calls_per_ten: number;
  passport_serial: string;
  closing_note: string;
}

export interface AnnualReportSlide<TData = Record<string, unknown>> {
  id: AnnualSlideId;
  index: number;
  eyebrow: string;
  title: string;
  headline_value: string;
  headline_unit: string;
  caption: string;
  bullets: string[];
  data: TData;
}

export interface AnnualReport {
  snapshot_id?: string;
  data_availability?: ReportDataAvailability;
  period_label: string;
  year: number | null;
  is_rolling_365: boolean;
  is_all_time: boolean;
  has_data: boolean;
  available_years: number[];
  coverage: {
    start_date: string | null;
    end_date: string | null;
    period_start_date: string | null;
    first_seen_date: string | null;
    covered_days: number;
    active_days: number;
    is_partial_year: boolean;
    is_year_in_progress: boolean;
    is_year_end_review_season: boolean;
    is_partial_coverage: boolean;
  };
  totals: {
    total_tokens: number;
    total_output_tokens: number;
    total_cached_tokens: number;
    total_sessions: number;
    daily_avg_tokens: number;
    total_requests: number;
    total_usd: number;
    total_gross_usd: number;
    total_cache_saved_usd: number;
    cache_save_pct: number;
    cache_compression_ratio: number | null;
    overall_cache_hit_pct: number;
    priced_token_pct: number;
    pricing_coverage: ComputeValueCardData['pricing_coverage'];
    cost_breakdown: ComputeCostBreakdown;
    avg_tps: number | null;
    median_ttft_sec: number | null;
    p90_ttft_sec: number | null;
    total_streaming_seconds: number;
    total_ttft_seconds: number;
    total_wait_seconds: number;
  };
  peak_day_story: AnnualPeakDayStory | null;
  night_moment: CodingMomentRecord | null;
  early_bird_moment: CodingMomentRecord | null;
  longest_streak_range: StreakDateRange | null;
  model_bond: AnnualModelBond;
  highlights_story: AnnualHighlightsStory;
  monthly_top_models: AnnualMonthlyTopModel[];
  daily_activity: AnnualDailyActivityCell[];
  yoy_comparison: AnnualYoYComparison | null;
  weekly_rhythm: AnnualWeeklyRhythm;
  longest_session_curve: number[];
  longest_task?: SessionDepthTopTask | null;
  milestones: AnnualMilestone[];
  profile: DevProfileCardData;
  slides: AnnualReportSlide[];
  generated_at: number;
  locale: InsightsLocale;
  /** Internal rollup attached by worker when includeScopeRollup=true; stripped by UsageStatsManager before public return. */
  _scope_rollup?: LedgerScopeRollup;
}

export interface MonthlyAccumulatorRow {
  month: string;
  tokens: number;
  usd: number;
  cacheReadSavedUsd: number;
  cacheWritePremiumUsd: number;
  requests: number;
  promptRequests: number;
  pricedRequests: number;
  cached: number;
  prompt: number;
  modelTokens: Map<string, number>;
  modelRequests: Map<string, number>;
}

export interface AnnualReportBounds {
  year: number | null;
  isRolling365: boolean;
  isAllTime: boolean;
  startSec: number;
  endExclusiveSec: number;
  periodLabel: string;
}

export interface AnnualPrevYearBounds {
  year: number;
  startSec: number;
  endExclusiveSec: number;
}
