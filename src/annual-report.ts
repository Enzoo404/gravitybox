import { getActiveLocale, translate } from './i18n.js';
import {
  InsightsAccumulator,
  allocateClosedCents,
  createReportPublicModelLabelResolver,
  matchesInsightAccountFilter,
  matchesInsightEnvironmentFilter,
  sanitizePublicModelDisplayName,
  sanitizePublicModelId,
  type CodingMomentRecord,
  type CodingRhythmCardData,
  type ComputeCostBreakdown,
  type ComputeValueCardData,
  type DevProfileCardData,
  type InsightEventSample,
  type InsightsLocale,
  type LedgerScopeRollup,
  type ModelMixCardData,
  type ReportDataAvailability,
  type SessionDepthCardData,
  type SessionDepthTopTask,
  type StreakDateRange,
} from './usage-insights.js';
import { formatLocalDate } from './usage-aggregate.js';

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

function round1(v: number): number {
  const r = Math.round(v * 10) / 10;
  return Object.is(r, -0) ? 0 : r;
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2)}B`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(Math.round(tokens));
}

/** 勋章徽面专用：最多 3 位有效数字，保证徽章内不溢出（594M / 1.2B / 834K）。 */
function formatBadgeTokens(tokens: number): string {
  const fmt = (v: number, unit: string, keepDecimalUnder100 = false): string => {
    // 向下取整，徽面绝不高于封面真实总量（594.51M → 594M，11.55B → 11.5B）
    const scale = v >= (keepDecimalUnder100 ? 100 : 10) ? 1 : 10;
    return `${Math.floor(v * scale) / scale}${unit}`;
  };
  if (tokens >= 1_000_000_000) return fmt(tokens / 1_000_000_000, 'B', true);
  if (tokens >= 1_000_000) return fmt(tokens / 1_000_000, 'M');
  if (tokens >= 1_000) return fmt(tokens / 1_000, 'K');
  return String(Math.round(tokens));
}

/** 勋章徽面专用金额：$50 / $618 / $1.4K / $12K。 */
function formatBadgeUsd(usd: number): string {
  if (usd >= 10_000) return `$${Math.round(usd / 1000)}K`;
  if (usd >= 1_000) return `$${Number((usd / 1000).toFixed(1))}K`;
  return `$${Math.round(usd)}`;
}

function formatUsd(usd: number): string {
  if (usd >= 1000) return `$${usd.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
  if (usd >= 100) return `$${Math.round(usd)}`;
  return `$${usd.toFixed(2)}`;
}

function resolveDisplayModelName(baseModel: string): string {
  return sanitizePublicModelDisplayName(baseModel);
}

const EN_MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

export function formatHumanMonth(ym: string | null | undefined, locale: InsightsLocale, includeYear = false): string {
  if (!ym) return '—';
  const m = ym.match(/^(\d{4})-(\d{2})/);
  if (!m) return ym;
  const year = m[1]!;
  const monthNum = Number(m[2]);
  if (!Number.isInteger(monthNum) || monthNum < 1 || monthNum > 12) return ym;
  if (locale === 'en') {
    const mon = EN_MONTH_SHORT[monthNum - 1]!;
    return includeYear ? `${mon} ${year}` : mon;
  }
  return includeYear ? `${year}年${monthNum}月` : `${monthNum}月`;
}

export function formatHumanDate(iso: string | null | undefined, locale: InsightsLocale, includeYear = false): string {
  if (!iso) return '—';
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return iso;
  const year = m[1]!;
  const monthNum = Number(m[2]);
  const dayNum = Number(m[3]);
  if (monthNum < 1 || monthNum > 12 || dayNum < 1 || dayNum > 31) return iso;
  if (locale === 'en') {
    const mon = EN_MONTH_SHORT[monthNum - 1]!;
    return includeYear ? `${mon} ${dayNum}, ${year}` : `${mon} ${dayNum}`;
  }
  return includeYear ? `${year}年${monthNum}月${dayNum}日` : `${monthNum}月${dayNum}日`;
}

export function formatHumanDateRange(start: string | null | undefined, end: string | null | undefined, locale: InsightsLocale): string {
  if (!start && !end) return '—';
  if (!end || start === end) return formatHumanDate(start, locale);
  if (!start) return formatHumanDate(end, locale);
  const s = start.match(/^(\d{4})-(\d{2})-(\d{2})/);
  const e = end.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!s || !e) return `${start} – ${end}`;
  const sy = s[1]!; const sm = Number(s[2]); const sd = Number(s[3]);
  const ey = e[1]!; const em = Number(e[2]); const ed = Number(e[3]);
  if (locale === 'en') {
    if (sy === ey && sm === em) return `${EN_MONTH_SHORT[sm - 1]!} ${sd}–${ed}`;
    if (sy === ey) return `${EN_MONTH_SHORT[sm - 1]!} ${sd} – ${EN_MONTH_SHORT[em - 1]!} ${ed}`;
    return `${EN_MONTH_SHORT[sm - 1]!} ${sd}, ${sy} – ${EN_MONTH_SHORT[em - 1]!} ${ed}, ${ey}`;
  }
  if (sy === ey && sm === em) return `${sm}月${sd}日–${ed}日`;
  if (sy === ey) return `${sm}月${sd}日–${em}月${ed}日`;
  return `${sy}年${sm}月${sd}日–${ey}年${em}月${ed}日`;
}

function calendarDayDiff(startIso: string, endIso: string): number {
  const s = Date.parse(startIso);
  const e = Date.parse(endIso);
  if (!Number.isFinite(s) || !Number.isFinite(e)) return 0;
  return Math.round((e - s) / 86_400_000);
}

export function resolveAnnualReportBounds(
  period: AnnualReportPeriod | undefined,
  nowMs: number,
): {
  year: number | null;
  isRolling365: boolean;
  isAllTime: boolean;
  startSec: number;
  endExclusiveSec: number;
  periodLabel: string;
} {
  const nowDate = new Date(nowMs);
  if (period === 'all_time') {
    const endOfToday = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() + 1, 0, 0, 0, 0);
    return {
      year: null,
      isRolling365: false,
      isAllTime: true,
      startSec: 0,
      endExclusiveSec: Math.floor(endOfToday.getTime() / 1000),
      periodLabel: 'ALL',
    };
  }
  if (period === 'rolling_365') {
    const endOfToday = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() + 1, 0, 0, 0, 0);
    const startDay = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - 364, 0, 0, 0, 0);
    return {
      year: null,
      isRolling365: true,
      isAllTime: false,
      startSec: Math.floor(startDay.getTime() / 1000),
      endExclusiveSec: Math.floor(endOfToday.getTime() / 1000),
      periodLabel: '365D',
    };
  }
  const targetYear = typeof period === 'number' && Number.isInteger(period) && period >= 2020 && period <= 2100
    ? period
    : nowDate.getFullYear();
  const start = new Date(targetYear, 0, 1, 0, 0, 0, 0);
  const end = new Date(targetYear + 1, 0, 1, 0, 0, 0, 0);
  return {
    year: targetYear,
    isRolling365: false,
    isAllTime: false,
    startSec: Math.floor(start.getTime() / 1000),
    endExclusiveSec: Math.floor(end.getTime() / 1000),
    periodLabel: String(targetYear),
  };
}

/**
 * D07: 同口径去年同比区间解析。
 * - 已结束的历史自然年：与去年整年比较 `[prevYear-01-01, year-01-01)`。
 * - 进行中的当前自然年：按本地日历分量映射到去年同一时刻（含闰日 2/29 → 2/28 收口），避免 YTD 与去年整年直接相除。
 * - 滚动 365 天与全历史返回 null。
 */
export function resolveAnnualPrevYearBounds(
  bounds: ReturnType<typeof resolveAnnualReportBounds>,
  nowMs: number,
): { year: number; startSec: number; endExclusiveSec: number } | null {
  if (bounds.isAllTime || bounds.isRolling365 || bounds.year === null) return null;
  const prevYear = bounds.year - 1;
  const prevStartSec = Math.floor(new Date(prevYear, 0, 1, 0, 0, 0, 0).getTime() / 1000);
  const asOfSec = Math.floor(nowMs / 1000);
  const asOfExclusiveSec = asOfSec + 1;

  // Completed past calendar year (now is at or past the target year's exclusive end)
  if (asOfExclusiveSec >= bounds.endExclusiveSec) {
    return {
      year: prevYear,
      startSec: prevStartSec,
      endExclusiveSec: bounds.startSec,
    };
  }
  // Future year (target year hasn't started yet)
  if (asOfExclusiveSec <= bounds.startSec) {
    return null;
  }

  // In-progress calendar year: map local calendar components of asOfSec into prevYear
  const nowSecDate = new Date(asOfSec * 1000);
  const month = nowSecDate.getMonth();
  const day = nowSecDate.getDate();
  const maxDayInPrevMonth = new Date(prevYear, month + 1, 0).getDate();
  const clampedDay = Math.min(day, maxDayInPrevMonth);
  const targetHour = nowSecDate.getHours();
  const targetMinute = nowSecDate.getMinutes();
  const targetSecond = nowSecDate.getSeconds();
  const mappedDate = new Date(
    prevYear,
    month,
    clampedDay,
    targetHour,
    targetMinute,
    targetSecond,
    0,
  );
  // D18 + B04-05: Detect spring-forward DST gap (including 30/60/120m jumps such as Antarctica/Troll 01:00->03:00)
  // and binary-search the exact first valid local instant after the gap so no valid post-gap requests are over-counted.
  const hitSpringDstGap =
    mappedDate.getFullYear() !== prevYear ||
    mappedDate.getMonth() !== month ||
    mappedDate.getDate() !== clampedDay ||
    mappedDate.getHours() !== targetHour ||
    mappedDate.getMinutes() !== targetMinute;
  const rawPrevEndExclusiveSec = hitSpringDstGap
    ? (() => {
        const jumpedSec = Math.floor(mappedDate.getTime() / 1000);
        const postGapOffset = mappedDate.getTimezoneOffset();
        let lo = jumpedSec - 4 * 3600;
        let hi = jumpedSec;
        while (lo < hi) {
          const mid = lo + Math.floor((hi - lo) / 2);
          if (new Date(mid * 1000).getTimezoneOffset() === postGapOffset) {
            hi = mid;
          } else {
            lo = mid + 1;
          }
        }
        return hi;
      })()
    : Math.floor(mappedDate.getTime() / 1000) + 1;
  const prevEndExclusiveSec = Math.min(bounds.startSec, rawPrevEndExclusiveSec);
  if (prevEndExclusiveSec <= prevStartSec) return null;
  return {
    year: prevYear,
    startSec: prevStartSec,
    endExclusiveSec: prevEndExclusiveSec,
  };
}

interface MonthlyAccumulatorRow {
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

/**
 * 年度报告 8 章个人开发编年史流式累加器（100% 本地核算、严格账号与环境隔离、不含偏工具属性的官方额度模块）。
 */
export class AnnualReportAccumulator {
  private readonly locale: InsightsLocale;
  private readonly nowMs: number;
  private readonly asOfExclusiveSec: number;
  private readonly bounds: ReturnType<typeof resolveAnnualReportBounds>;
  private readonly effectiveEndExclusiveSec: number;
  private readonly filterAccountId: string;
  private readonly filterAccountEmailLower: string;
  private readonly filterEnvId: string;
  private readonly inner: InsightsAccumulator;
  private readonly monthlyTokens = new Map<string, MonthlyAccumulatorRow>();
  private readonly dailyActivityMap = new Map<string, { tokens: number; requests: number }>();
  private readonly byWeekdayRequests = new Array<number>(7).fill(0);
  private readonly sessionCurves = new Map<string, {
    key: string;
    accountId: string;
    emailLower: string;
    envScope: string;
    baseKey: string;
    turns: number;
    tokens: number;
    bucketSec: number;
    buckets: Map<number, number>;
  }>();
  private readonly streamOrderedBySessionGroup: boolean = false;
  private currentCurveGroupKey: string | null = null;
  private bestSessionCurve: {
    key: string;
    turns: number;
    tokens: number;
    buckets: Map<number, number>;
  } | null = null;
  private readonly emailToAccountIds = new Map<string, Set<string>>();
  private readonly prevYearBounds: { year: number; startSec: number; endExclusiveSec: number } | null;
  private preloadedPrevYear: AnnualReportPrevYearSummary | null = null;
  private prevYearTokens = 0;
  private prevYearRequests = 0;
  private readonly prevYearActiveDays = new Set<string>();
  private readonly prevYearModelTokens = new Map<string, number>();
  private readonly allYears = new Set<number>();
  private firstEverTimestampSec: number | null = null;

  constructor(options: AnnualReportQueryOptions = {}, preloadedMeta?: AnnualReportPreloadedMeta) {
    this.locale = options.locale ?? getActiveLocale();
    this.nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) && options.nowMs > 0
      ? options.nowMs
      : Date.now();
    this.asOfExclusiveSec = Math.floor(this.nowMs / 1000) + 1;
    this.bounds = resolveAnnualReportBounds(options.year, this.nowMs);
    this.filterAccountId = (options.accountId ?? 'all').trim() || 'all';
    this.filterAccountEmailLower = (options.accountEmail ?? '').trim().toLowerCase();
    this.filterEnvId = (options.environmentId ?? 'all').trim() || 'all';
    this.prevYearBounds = resolveAnnualPrevYearBounds(this.bounds, this.nowMs);

    if (preloadedMeta?.availableYears) {
      for (const y of preloadedMeta.availableYears) {
        if (Number.isInteger(y) && y >= 2020 && y <= 2100) this.allYears.add(y);
      }
    }
    if (typeof preloadedMeta?.firstEverTimestampSec === 'number' && preloadedMeta.firstEverTimestampSec > 0) {
      this.firstEverTimestampSec = preloadedMeta.firstEverTimestampSec;
    }
    if (preloadedMeta?.prevYearSummary) {
      this.preloadedPrevYear = preloadedMeta.prevYearSummary;
    }

    if (preloadedMeta?.accountIdentityPairs) {
      for (const [aid, aem] of preloadedMeta.accountIdentityPairs) {
        const cleanId = typeof aid === 'string' ? aid.trim() : '';
        const cleanEm = typeof aem === 'string' ? aem.trim().toLowerCase() : '';
        if (cleanId && cleanEm) {
          let ids = this.emailToAccountIds.get(cleanEm);
          if (!ids) {
            ids = new Set();
            this.emailToAccountIds.set(cleanEm, ids);
          }
          ids.add(cleanId);
        }
      }
    }
    this.streamOrderedBySessionGroup = preloadedMeta?.streamOrderedBySessionGroup === true;

    const innerNowMs = Math.min(this.nowMs, this.bounds.endExclusiveSec * 1000 - 1);
    this.effectiveEndExclusiveSec = Math.min(this.bounds.endExclusiveSec, this.asOfExclusiveSec);

    this.inner = new InsightsAccumulator(
      {
        range: 'all',
        accountId: options.accountId,
        accountEmail: options.accountEmail,
        environmentId: options.environmentId,
        nowMs: innerNowMs,
        locale: this.locale,
      },
      [],
      preloadedMeta
        ? {
            ...(preloadedMeta.accountIdentityPairs ? { accountIdentityPairs: preloadedMeta.accountIdentityPairs } : {}),
            ...(preloadedMeta.accountIdentityPairsComplete ? { accountIdentityPairsComplete: true } : {}),
            ...(preloadedMeta.streamOrderedBySessionGroup ? { streamOrderedBySessionGroup: true } : {}),
          }
        : undefined,
    );
  }

  public addEvent(ev: InsightEventSample): void {
    if (!Number.isFinite(ev.timestamp) || ev.timestamp <= 0 || ev.timestamp >= this.asOfExclusiveSec) return;

    // P0 Fix: Apply account & environment filters BEFORE collecting allYears, firstEverTimestampSec, or monthlyTokens!
    if (!matchesInsightAccountFilter(ev.account_id, ev.account_email_lower, this.filterAccountId, this.filterAccountEmailLower)) {
      return;
    }
    if (!matchesInsightEnvironmentFilter(ev.env_kind, ev.env_id, this.filterEnvId)) {
      return;
    }

    const dt = this.inner.resolveDateTimeParts(ev.timestamp);
    const y = dt.year;
    if (y >= 2020 && y <= 2100) this.allYears.add(y);
    if (this.firstEverTimestampSec === null || ev.timestamp < this.firstEverTimestampSec) {
      this.firstEverTimestampSec = ev.timestamp;
    }
    // 顺手收集去年同比轻量统计（仅非预加载路径且在账号/环境隔离之后）
    if (
      this.prevYearBounds &&
      !this.preloadedPrevYear &&
      ev.timestamp >= this.prevYearBounds.startSec &&
      ev.timestamp < this.prevYearBounds.endExclusiveSec
    ) {
      this.prevYearTokens += ev.total_tokens;
      this.prevYearRequests += 1;
      this.prevYearActiveDays.add(dt.dayKey);
      const pm = this.inner.resolveCachedBaseModel(ev.model);
      this.prevYearModelTokens.set(pm, (this.prevYearModelTokens.get(pm) ?? 0) + ev.total_tokens);
    }
    if (ev.timestamp < this.bounds.startSec) {
      // E09: Seed Dec 31 22:00-23:59 hour bitmask for Jan 1 04:00-04:59 late-night continuity
      if (this.bounds.startSec > 0 && ev.timestamp >= this.bounds.startSec - 7200) {
        this.inner.seedPriorNightHourMask(ev.timestamp);
      }
      return;
    }
    if (ev.timestamp >= this.effectiveEndExclusiveSec) return;

    this.inner.addEvent(ev);

    // 每日活跃热力图与星期分布
    const dayKey = dt.dayKey;
    const prevDay = this.dailyActivityMap.get(dayKey);
    if (prevDay) {
      prevDay.tokens += ev.total_tokens;
      prevDay.requests += 1;
    } else {
      this.dailyActivityMap.set(dayKey, { tokens: ev.total_tokens, requests: 1 });
    }
    const weekdayMon0 = (dt.dow + 6) % 7;
    this.byWeekdayRequests[weekdayMon0]! += 1;

    // D16+D17: Scoped session curve with permutation-invariant power-of-2 timestamp bucketing (<= 2048 buckets)
    const evAccId = (ev.account_id || '').trim();
    const evEmailLower = (ev.account_email_lower || '').trim().toLowerCase();
    if (evAccId && evEmailLower) {
      let ids = this.emailToAccountIds.get(evEmailLower);
      if (!ids) {
        ids = new Set();
        this.emailToAccountIds.set(evEmailLower, ids);
      }
      ids.add(evAccId);
    }
    const curveGroupKey = this.inner.resolveCachedSessionGroupKey(ev);
    if (curveGroupKey) {
      const nulIdx = curveGroupKey.indexOf('\0');
      const envScope = nulIdx >= 0 ? curveGroupKey.slice(0, nulIdx) : 'local';
      const baseKey = nulIdx >= 0 ? curveGroupKey.slice(nulIdx + 1) : curveGroupKey;
      const accScope = evAccId
        ? `id:${evAccId}`
        : evEmailLower
          ? `email:${evEmailLower}`
          : 'anon';
      const sKey = `${accScope}\0${curveGroupKey}`;
      if (this.streamOrderedBySessionGroup) {
        if (this.currentCurveGroupKey !== null && curveGroupKey !== this.currentCurveGroupKey) {
          this.flushSessionCurveGroup();
        }
        this.currentCurveGroupKey = curveGroupKey;
      }
      let sEntry = this.sessionCurves.get(sKey);
      if (!sEntry) {
        sEntry = {
          key: sKey,
          accountId: evAccId,
          emailLower: evEmailLower,
          envScope,
          baseKey,
          turns: 0,
          tokens: 0,
          bucketSec: 1,
          buckets: new Map(),
        };
        this.sessionCurves.set(sKey, sEntry);
      }
      sEntry.turns += 1;
      sEntry.tokens += ev.total_tokens;
      const bKey = Math.floor(ev.timestamp / sEntry.bucketSec) * sEntry.bucketSec;
      sEntry.buckets.set(bKey, (sEntry.buckets.get(bKey) ?? 0) + Math.max(0, ev.total_tokens));
      // D23: Cap per-session curve buckets at 128 (down from 2048) since final curve resamples to 16 points
      while (sEntry.buckets.size > 128) {
        sEntry.bucketSec *= 2;
        const nextBuckets = new Map<number, number>();
        for (const [k, v] of sEntry.buckets.entries()) {
          const nk = Math.floor(k / sEntry.bucketSec) * sEntry.bucketSec;
          nextBuckets.set(nk, (nextBuckets.get(nk) ?? 0) + v);
        }
        sEntry.buckets = nextBuckets;
      }
    }

    const monthKey = dt.monthKey;
    let row = this.monthlyTokens.get(monthKey);
    if (!row) {
      row = {
        month: monthKey,
        tokens: 0,
        usd: 0,
        cacheReadSavedUsd: 0,
        cacheWritePremiumUsd: 0,
        requests: 0,
        promptRequests: 0,
        pricedRequests: 0,
        cached: 0,
        prompt: 0,
        modelTokens: new Map(),
        modelRequests: new Map(),
      };
      this.monthlyTokens.set(monthKey, row);
    }
    const evReadSaved = ev.cache_read_saved_usd !== undefined ? ev.cache_read_saved_usd : ev.cache_saved_usd;
    const evReadPrem = ev.cache_read_premium_usd !== undefined ? ev.cache_read_premium_usd : 0;
    const evWriteSaved = ev.cache_write_saved_usd !== undefined ? ev.cache_write_saved_usd : 0;
    const evWritePrem = ev.cache_write_premium_usd !== undefined ? ev.cache_write_premium_usd : 0;

    row.tokens += ev.total_tokens;
    if (ev.priced) {
      row.usd += ev.usd;
      row.cacheReadSavedUsd += evReadSaved + evWriteSaved;
      row.cacheWritePremiumUsd += evReadPrem + evWritePrem;
      row.pricedRequests += 1;
    }
    row.requests += 1;
    const evPromptTokens = ev.input_tokens + ev.cached_tokens + ev.cache_write_tokens;
    if (evPromptTokens > 0) row.promptRequests += 1;
    row.cached += ev.cached_tokens;
    row.prompt += evPromptTokens;

    const baseModel = this.inner.resolveCachedBaseModel(ev.model);
    row.modelTokens.set(baseModel, (row.modelTokens.get(baseModel) ?? 0) + ev.total_tokens);
    row.modelRequests.set(baseModel, (row.modelRequests.get(baseModel) ?? 0) + 1);
  }

  private t(key: string, params?: Record<string, string | number>, fallback = ''): string {
    return translate(this.locale, key, params, { namespace: 'backend', fallback: fallback || key });
  }

  private formatDurationHuman(seconds: number): string {
    const sec = Math.max(0, Math.round(seconds));
    const hours = Math.floor(sec / 3600);
    const mins = Math.floor((sec % 3600) / 60);
    if (hours > 0) {
      return this.t('annual_report.format.duration_hm', { hours, mins });
    }
    return this.t('annual_report.format.duration_m', { mins: Math.max(1, mins) });
  }

  private formatSinceMonth(isoDate: string | null): string {
    if (!isoDate) return '—';
    const parts = isoDate.split('-');
    const y = Number(parts[0]);
    const m = Number(parts[1]);
    if (!Number.isFinite(y) || !Number.isFinite(m) || m < 1 || m > 12) return isoDate;
    const monthName = this.t(`annual_report.month.${m}`, undefined, String(m));
    return this.t('annual_report.format.since_month', { year: y, month: monthName });
  }

  private computeMilestones(ctx: {
    totalTokens: number;
    activeDays: number;
    cacheSavedUsd: number;
    rawCacheSavedUsd: number;
    longestStreak: number;
    longestSessionTurns: number;
    sshHostCount: number;
  }): AnnualMilestone[] {
    const out: AnnualMilestone[] = [];

    const tokenTiers: Array<[number, string]> = [
      [1_000_000_000, '1B'],
      [500_000_000, '500M'],
      [250_000_000, '250M'],
      [100_000_000, '100M'],
      [50_000_000, '50M'],
      [10_000_000, '10M'],
      [1_000_000, '1M'],
      [100_000, '100K'],
    ];
    // 勋章文案与徽面一律展示真实成绩；档位阈值只决定是否解锁与 id，同时计算距下一档进度。
    for (let i = 0; i < tokenTiers.length; i++) {
      const [threshold, val] = tokenTiers[i]!;
      if (ctx.totalTokens >= threshold) {
        const actual = formatBadgeTokens(ctx.totalTokens);
        const nextTier = i > 0 ? tokenTiers[i - 1]! : null;
        const gapTok = nextTier ? Math.max(1, nextTier[0] - ctx.totalTokens) : 0;
        out.push({
          id: `tokens_${val.toLowerCase()}`,
          category: 'tokens',
          medal_style: 'dial',
          badge_value: actual,
          badge_sub: 'TOKENS',
          label: this.t('annual_report.milestone.tokens', { value: formatCompactTokens(ctx.totalTokens) }),
          threshold,
          next_threshold: nextTier ? nextTier[0] : null,
          next_badge_value: nextTier ? nextTier[1] : null,
          next_gap_label: nextTier
            ? this.t('annual_report.milestone.next_tokens', { gap: formatBadgeTokens(gapTok), target: nextTier[1] })
            : this.t('annual_report.milestone.max_tier'),
        });
        break;
      }
    }

    const streakTiers: Array<[number, string]> = [
      [90, '90d'],
      [60, '60d'],
      [30, '30d'],
      [14, '14d'],
      [7, '7d'],
      [3, '3d'],
    ];
    for (let i = 0; i < streakTiers.length; i++) {
      const [threshold] = streakTiers[i]!;
      if (ctx.longestStreak >= threshold) {
        const nextTier = i > 0 ? streakTiers[i - 1]! : null;
        const gapDays = nextTier ? Math.max(1, nextTier[0] - ctx.longestStreak) : 0;
        out.push({
          id: `streak_${threshold}`,
          category: 'streak',
          medal_style: 'rings',
          badge_value: `${ctx.longestStreak}d`,
          badge_sub: 'STREAK',
          label: this.t('annual_report.milestone.streak', { value: String(ctx.longestStreak) }),
          threshold,
          next_threshold: nextTier ? nextTier[0] : null,
          next_badge_value: nextTier ? nextTier[1] : null,
          next_gap_label: nextTier
            ? this.t('annual_report.milestone.next_days', { gap: gapDays, target: nextTier[0] })
            : this.t('annual_report.milestone.max_tier'),
        });
        break;
      }
    }

    const savedTiers: Array<[number, string]> = [
      [5_000, '$5K'],
      [2_000, '$2K'],
      [1_000, '$1K'],
      [500, '$500'],
      [200, '$200'],
      [100, '$100'],
      [50, '$50'],
      [10, '$10'],
    ];
    for (let i = 0; i < savedTiers.length; i++) {
      const [threshold] = savedTiers[i]!;
      // D11: Evaluate milestone unlocks against unrounded raw net savings so $9.996 never unlocks saved_10 early
      if (ctx.rawCacheSavedUsd >= threshold) {
        const nextTier = i > 0 ? savedTiers[i - 1]! : null;
        const gapUsd = nextTier ? Math.max(0.01, nextTier[0] - ctx.rawCacheSavedUsd) : 0;
        out.push({
          id: `saved_${threshold}`,
          category: 'cache_saved',
          medal_style: 'star',
          badge_value: formatBadgeUsd(ctx.cacheSavedUsd),
          badge_sub: 'SAVED',
          label: this.t('annual_report.milestone.cache_saved', { value: formatUsd(ctx.cacheSavedUsd) }),
          threshold,
          next_threshold: nextTier ? nextTier[0] : null,
          next_badge_value: nextTier ? nextTier[1] : null,
          next_gap_label: nextTier
            ? this.t('annual_report.milestone.next_saved', { gap: formatUsd(gapUsd), target: nextTier[1] })
            : this.t('annual_report.milestone.max_tier'),
        });
        break;
      }
    }

    const activeDayTiers: Array<[number, string]> = [
      [365, '365d'],
      [250, '250d'],
      [180, '180d'],
      [100, '100d'],
      [60, '60d'],
      [30, '30d'],
      [7, '7d'],
    ];
    for (let i = 0; i < activeDayTiers.length; i++) {
      const [threshold] = activeDayTiers[i]!;
      if (ctx.activeDays >= threshold) {
        const nextTier = i > 0 ? activeDayTiers[i - 1]! : null;
        const gapDays = nextTier ? Math.max(1, nextTier[0] - ctx.activeDays) : 0;
        out.push({
          id: `active_${threshold}`,
          category: 'active_days',
          medal_style: 'rings',
          badge_value: `${ctx.activeDays}d`,
          badge_sub: 'ACTIVE',
          label: this.t('annual_report.milestone.active_days', { value: String(ctx.activeDays) }),
          threshold,
          next_threshold: nextTier ? nextTier[0] : null,
          next_badge_value: nextTier ? nextTier[1] : null,
          next_gap_label: nextTier
            ? this.t('annual_report.milestone.next_days', { gap: gapDays, target: nextTier[0] })
            : this.t('annual_report.milestone.max_tier'),
        });
        break;
      }
    }

    const depthTiers: Array<[number, string]> = [
      [100, '100s'],
      [80, '80s'],
      [50, '50s'],
      [30, '30s'],
      [15, '15s'],
    ];
    for (let i = 0; i < depthTiers.length; i++) {
      const [threshold] = depthTiers[i]!;
      if (ctx.longestSessionTurns >= threshold) {
        const nextTier = i > 0 ? depthTiers[i - 1]! : null;
        const gapSteps = nextTier ? Math.max(1, nextTier[0] - ctx.longestSessionTurns) : 0;
        out.push({
          id: `depth_${threshold}`,
          category: 'session_depth',
          medal_style: 'dial',
          badge_value: String(ctx.longestSessionTurns),
          badge_sub: 'STEPS',
          label: this.t('annual_report.milestone.session_depth', { value: ctx.longestSessionTurns.toLocaleString('en-US') }),
          threshold,
          next_threshold: nextTier ? nextTier[0] : null,
          next_badge_value: nextTier ? nextTier[1] : null,
          next_gap_label: nextTier
            ? this.t('annual_report.milestone.next_steps', { gap: gapSteps, target: nextTier[0] })
            : this.t('annual_report.milestone.max_tier'),
        });
        break;
      }
    }

    if (ctx.sshHostCount >= 1) {
      const badgeVal = ctx.sshHostCount >= 5 ? '5×SSH' : ctx.sshHostCount >= 3 ? '3×SSH' : `${ctx.sshHostCount}×SSH`;
      out.push({
        id: `ssh_${ctx.sshHostCount}`,
        category: 'ssh',
        medal_style: 'star',
        badge_value: badgeVal,
        badge_sub: 'REMOTE',
        label: this.t('annual_report.milestone.ssh', { hosts: ctx.sshHostCount }),
        threshold: ctx.sshHostCount,
      });
    }

    return out;
  }

  private flushSessionCurveGroup(): void {
    if (this.sessionCurves.size === 0) return;
    const curvesToMerge: Array<{ fromKey: string; targetKey: string; soleId: string }> = [];
    for (const [k, entry] of this.sessionCurves.entries()) {
      if (entry.accountId || !entry.emailLower) continue;
      const mappedIds = this.emailToAccountIds.get(entry.emailLower);
      if (!mappedIds || mappedIds.size !== 1) continue;
      const soleId = [...mappedIds][0]!;
      const targetKey = `id:${soleId}\0${entry.envScope}\0${entry.baseKey}`;
      if (targetKey !== k) {
        curvesToMerge.push({ fromKey: k, targetKey, soleId });
      }
    }
    for (const { fromKey, targetKey, soleId } of curvesToMerge) {
      const fromEntry = this.sessionCurves.get(fromKey);
      if (!fromEntry) continue;
      this.sessionCurves.delete(fromKey);
      const existing = this.sessionCurves.get(targetKey);
      if (!existing) {
        fromEntry.key = targetKey;
        fromEntry.accountId = soleId;
        this.sessionCurves.set(targetKey, fromEntry);
        continue;
      }
      existing.turns += fromEntry.turns;
      existing.tokens += fromEntry.tokens;
      const targetBucketSec = Math.max(existing.bucketSec, fromEntry.bucketSec);
      const merged = new Map<number, number>();
      for (const [k, v] of existing.buckets.entries()) {
        const nk = Math.floor(k / targetBucketSec) * targetBucketSec;
        merged.set(nk, (merged.get(nk) ?? 0) + v);
      }
      for (const [k, v] of fromEntry.buckets.entries()) {
        const nk = Math.floor(k / targetBucketSec) * targetBucketSec;
        merged.set(nk, (merged.get(nk) ?? 0) + v);
      }
      existing.bucketSec = targetBucketSec;
      existing.buckets = merged;
      while (existing.buckets.size > 128) {
        existing.bucketSec *= 2;
        const nextBuckets = new Map<number, number>();
        for (const [k, v] of existing.buckets.entries()) {
          const nk = Math.floor(k / existing.bucketSec) * existing.bucketSec;
          nextBuckets.set(nk, (nextBuckets.get(nk) ?? 0) + v);
        }
        existing.buckets = nextBuckets;
      }
    }
    for (const s of this.sessionCurves.values()) {
      if (
        !this.bestSessionCurve ||
        s.turns > this.bestSessionCurve.turns ||
        (s.turns === this.bestSessionCurve.turns && s.tokens > this.bestSessionCurve.tokens) ||
        (s.turns === this.bestSessionCurve.turns && s.tokens === this.bestSessionCurve.tokens && s.key.localeCompare(this.bestSessionCurve.key) < 0)
      ) {
        this.bestSessionCurve = {
          key: s.key,
          turns: s.turns,
          tokens: s.tokens,
          buckets: s.buckets,
        };
      }
    }
    this.sessionCurves.clear();
  }

  public finalize(): AnnualReport {
    const report = this.inner.finalize();
    const hasData = report.meta.total_requests > 0;
    const availableYears = [...this.allYears].sort((a, b) => b - a);
    const compute: ComputeValueCardData = report.cards.compute_value.data;
    const models: ModelMixCardData = report.cards.model_mix.data;
    const cache = report.cards.cache_hit.data;
    const rhythm: CodingRhythmCardData = report.cards.coding_rhythm.data;
    const velocity = report.cards.token_velocity.data;
    const sessions: SessionDepthCardData = report.cards.session_depth.data;
    const profile: DevProfileCardData = report.cards.dev_profile.data;

    const monthsSorted = [...this.monthlyTokens.values()].sort((a, b) => a.month.localeCompare(b.month));
    const allAnnualModelKeys = new Set<string>();
    for (const m of monthsSorted) {
      for (const k of m.modelTokens.keys()) allAnnualModelKeys.add(k);
    }
    const resolveAnnualModelLabel = createReportPublicModelLabelResolver(allAnnualModelKeys);
    const peakMonthTokens = Math.max(1, ...monthsSorted.map(m => m.tokens));
    const monthlyTopModels: AnnualMonthlyTopModel[] = monthsSorted.map(m => {
      let bestModel = 'unknown';
      let bestTok = -1;
      for (const [mod, tok] of m.modelTokens.entries()) {
        if (tok > bestTok || (tok === bestTok && (bestModel === 'unknown' || mod.localeCompare(bestModel) < 0))) {
          bestTok = tok;
          bestModel = mod;
        }
      }
      const bestReqs = m.modelRequests.get(bestModel) ?? 0;
      return {
        month: m.month,
        model: sanitizePublicModelId(bestModel),
        display_name: resolveAnnualModelLabel(bestModel),
        tokens: Math.max(0, bestTok),
        month_tokens: m.tokens,
        share_pct: m.tokens > 0 ? round1((Math.max(0, bestTok) / m.tokens) * 100) : 0,
        requests: bestReqs,
        intensity_pct: Math.max(8, Math.round((m.tokens / peakMonthTokens) * 100)),
      };
    });

    // D16: Require at least 3 active months and sustained new-leader volume (>=2 calls or >=2 consecutive months)
    // before declaring an annual transition_moment so 2-month sparse samples (e.g. Jan 1 call A, Dec 1 call B) stay null.
    let modelSwitchCount = 0;
    let primaryTransition: AnnualModelTransitionMoment | null = null;
    let bestTransitionScore = -1;
    for (let i = 1; i < monthlyTopModels.length; i++) {
      const prev = monthlyTopModels[i - 1]!;
      const cur = monthlyTopModels[i]!;
      if (cur.model !== prev.model) {
        modelSwitchCount += 1;
        if (monthlyTopModels.length < 3) continue;
        let score = 0;
        let runMonths = 0;
        let runRequests = 0;
        for (let j = i; j < monthlyTopModels.length && monthlyTopModels[j]!.model === cur.model; j++) {
          score += monthlyTopModels[j]!.tokens;
          runMonths += 1;
          runRequests += monthlyTopModels[j]!.requests;
        }
        if (runRequests < 2 && runMonths < 2) continue;
        if (score < bestTransitionScore) continue;
        bestTransitionScore = score;
        primaryTransition = {
          month: cur.month,
          from_model: prev.display_name,
          from_model_id: prev.model,
          from_display_name: prev.display_name,
          to_model: cur.display_name,
          to_model_id: cur.model,
          to_display_name: cur.display_name,
        };
      }
    }

    const eraArchetype: AnnualModelEraArchetype =
      monthlyTopModels.length <= 2
        ? 'emerging'
        : modelSwitchCount === 0
          ? 'devoted'
          : modelSwitchCount <= 2
            ? 'evolved'
            : 'explorer';

    const topMonths = [...monthsSorted].sort((a, b) => b.tokens - a.tokens || a.month.localeCompare(b.month)).slice(0, 3);
    const peakMonthlyModel = monthlyTopModels.length > 0
      ? [...monthlyTopModels].sort((a, b) => b.month_tokens - a.month_tokens || a.month.localeCompare(b.month))[0]!
      : null;
    const latestMonthlyModel = monthlyTopModels.length > 0
      ? monthlyTopModels[monthlyTopModels.length - 1]!
      : null;

    // D17: Gate bestCacheMonth on prompt-bearing requests (>=5), matching usage-insights CACHE_MODEL_MIN_REQUESTS
    const bestCacheMonth = [...monthsSorted]
      .filter(m => m.prompt > 0 && m.promptRequests >= 5)
      .sort((a, b) => (b.cached / b.prompt) - (a.cached / a.prompt) || b.prompt - a.prompt || a.month.localeCompare(b.month))[0] ?? null;

    const nowDate = new Date(this.nowMs);
    const currentCalendarYear = nowDate.getFullYear();

    const actualStart = report.meta.actual_start_date;
    const actualEnd = report.meta.actual_end_date;
    const firstSeenDate = this.firstEverTimestampSec !== null
      ? formatLocalDate(new Date(this.firstEverTimestampSec * 1000))
      : actualStart;
    const expectedStart = this.bounds.isAllTime
      ? actualStart
      : formatLocalDate(new Date(this.bounds.startSec * 1000));

    const isYearInProgress =
      !this.bounds.isAllTime &&
      !this.bounds.isRolling365 &&
      this.bounds.year === currentCalendarYear &&
      this.nowMs < this.bounds.endExclusiveSec * 1000;

    // Preserve statistical YTD semantics on isYearInProgress (for YoY), while treating late December
    // (Dec 20+) as year-end review tone in cover presentation so Dec 31 doesn't feel stuck "in progress".
    const isYearEndReviewSeason =
      isYearInProgress &&
      nowDate.getMonth() === 11 &&
      nowDate.getDate() >= 20;
    const showInProgressCoverTone = isYearInProgress && !isYearEndReviewSeason;

    const lateStartDays = actualStart && expectedStart ? calendarDayDiff(expectedStart, actualStart) : 0;
    const isPartialCoverage =
      !this.bounds.isAllTime &&
      hasData &&
      (lateStartDays > 30 || report.meta.covered_days < 60);

    // Keep is_partial_year accurate and backward-compatible
    const isPartialYear = !this.bounds.isAllTime && (isPartialCoverage || isYearInProgress);

    const periodTitle = this.bounds.isAllTime
      ? this.t('annual_report.period.all_time')
      : this.bounds.isRolling365
        ? this.t('annual_report.period.rolling_365')
        : String(this.bounds.year);

    const rawDailyAvgTokens = report.meta.active_days > 0
      ? report.meta.total_tokens / report.meta.active_days
      : 0;
    const dailyAvgTokens = Math.round(rawDailyAvgTokens);
    const dailyAvgOutputTokens = report.meta.active_days > 0
      ? Math.round(report.meta.total_output_tokens / report.meta.active_days)
      : 0;
    // D22: Compute peak_day_story.multiplier from unrounded daily average (matching usage-insights)
    const peakDayMultiplier = rhythm.peak_day && rawDailyAvgTokens > 0
      ? round1(rhythm.peak_day.tokens / rawDailyAvgTokens)
      : null;
    const cacheCompressionRatio = compute.compression_ratio;

    const peakDayStory: AnnualPeakDayStory | null = rhythm.peak_day
      ? {
          date: rhythm.peak_day.date,
          tokens: rhythm.peak_day.tokens,
          requests: rhythm.peak_day.requests,
          top_model: rhythm.peak_day_top_model_display_name,
          top_model_id: rhythm.peak_day_top_model,
          top_model_display_name: rhythm.peak_day_top_model_display_name,
          multiplier: peakDayMultiplier,
        }
      : null;

    const nightMoment: CodingMomentRecord | null = rhythm.latest_night_moment;
    const earlyBirdMoment: CodingMomentRecord | null = rhythm.early_bird_moment;
    const longestStreakRange: StreakDateRange | null = rhythm.longest_streak_range;

    const topModel = models.top_models[0] ?? null;
    const topModelCallsPerTen = topModel && report.meta.total_requests > 0
      ? Math.max(1, Math.min(10, Math.round((topModel.requests / report.meta.total_requests) * 10)))
      : 0;

    const eraArchetypeLabel = this.t(`annual_report.model_era.${eraArchetype}`);
    const modelBond: AnnualModelBond = {
      top_model: topModel?.display_name ?? null,
      top_model_id: topModel?.model ?? null,
      top_model_display_name: topModel?.display_name ?? null,
      calls_per_ten: topModelCallsPerTen,
      era_archetype_id: eraArchetype,
      era_archetype: eraArchetypeLabel,
      transition_moment: primaryTransition,
    };

    const rawTotalCacheSavedUsd = monthsSorted.reduce(
      (sum, m) => sum + (m.pricedRequests > 0 ? (m.cacheReadSavedUsd - m.cacheWritePremiumUsd) : 0),
      0,
    );
    const milestones = hasData
      ? this.computeMilestones({
          totalTokens: report.meta.total_tokens,
          activeDays: report.meta.active_days,
          cacheSavedUsd: compute.total_cache_saved_usd,
          rawCacheSavedUsd: rawTotalCacheSavedUsd,
          longestStreak: rhythm.longest_streak_days,
          longestSessionTurns: sessions.longest_session?.turns ?? 0,
          sshHostCount: sessions.environment_share.has_ssh && sessions.environment_share.ssh_share_pct > 0.05
            ? Math.max(1, sessions.environment_share.ssh_host_count)
            : 0,
        })
      : [];

    const hasSsh = sessions.environment_share.has_ssh && sessions.environment_share.ssh_share_pct > 0.05;
    const periodSinceDate = this.bounds.isAllTime ? firstSeenDate : actualStart;
    const sinceFormatted = this.formatSinceMonth(periodSinceDate);
    const endMonthFormatted = this.formatSinceMonth(actualEnd);

    const passportSerial = `GB-${this.bounds.periodLabel}-${formatCompactTokens(report.meta.total_tokens)}`;
    const closingNote = hasData
      ? this.t('annual_report.closing_note', { period: periodTitle })
      : this.t('annual_report.empty_caption');

    const highlightsStory: AnnualHighlightsStory = {
      peak_day_top_model: peakDayStory?.top_model_display_name ?? null,
      longest_streak_start: longestStreakRange?.start ?? null,
      longest_streak_end: longestStreakRange?.end ?? null,
      late_night_moment: nightMoment,
      early_bird_moment: earlyBirdMoment,
      model_era_style: eraArchetype,
      primary_transition: primaryTransition
        ? {
            month: primaryTransition.month,
            from_model: primaryTransition.from_display_name,
            to_model: primaryTransition.to_display_name,
          }
        : null,
      top_model_calls_per_ten: topModelCallsPerTen,
      passport_serial: passportSerial,
      closing_note: closingNote,
    };

    // 1) 每日活跃热力图（按非零活跃日分位数分 4 档）
    const dailyRows = [...this.dailyActivityMap.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]));
    const positiveTokens = dailyRows.map(([, v]) => v.tokens).filter(t => t > 0).sort((a, b) => a - b);
    const quantile = (q: number): number => {
      if (positiveTokens.length === 0) return 0;
      const idx = Math.min(positiveTokens.length - 1, Math.max(0, Math.floor((positiveTokens.length - 1) * q)));
      return positiveTokens[idx]!;
    };
    const q25 = quantile(0.25);
    const q50 = quantile(0.50);
    const q75 = quantile(0.75);
    const dailyActivity: AnnualDailyActivityCell[] = dailyRows.map(([date, v]) => {
      let level: 0 | 1 | 2 | 3 | 4 = 0;
      if (v.tokens > 0) {
        if (v.tokens >= q75 && q75 > 0) level = 4;
        else if (v.tokens >= q50 && q50 > 0) level = 3;
        else if (v.tokens >= q25 && q25 > 0) level = 2;
        else level = 1;
      }
      return { date, tokens: v.tokens, requests: v.requests, level };
    });

    // 2) 去年同比（仅自然年、且去年具备 >= 5 次真实请求时输出）
    let yoyComparison: AnnualYoYComparison | null = null;
    if (hasData && this.prevYearBounds) {
      const prev = this.preloadedPrevYear ?? (this.prevYearRequests > 0
        ? (() => {
            let bestM: string | null = null;
            let bestT = -1;
            for (const [m, t] of this.prevYearModelTokens.entries()) {
              if (t > bestT || (t === bestT && (bestM === null || m.localeCompare(bestM) < 0))) { bestT = t; bestM = m; }
            }
            return {
              year: this.prevYearBounds.year,
              total_tokens: this.prevYearTokens,
              total_requests: this.prevYearRequests,
              active_days: this.prevYearActiveDays.size,
              top_model: bestM ? resolveDisplayModelName(bestM) : null,
            };
          })()
        : null);
      if (prev && prev.total_requests >= 5 && prev.total_tokens > 0) {
        yoyComparison = {
          prev_year: prev.year,
          prev_total_tokens: prev.total_tokens,
          prev_total_requests: prev.total_requests,
          prev_active_days: prev.active_days,
          prev_top_model: prev.top_model ? sanitizePublicModelDisplayName(prev.top_model) : null,
          tokens_delta_pct: Math.round(((report.meta.total_tokens - prev.total_tokens) / prev.total_tokens) * 100),
          requests_delta_pct: Math.round(((report.meta.total_requests - prev.total_requests) / prev.total_requests) * 100),
          active_days_delta: report.meta.active_days - prev.active_days,
        };
      }
    }

    // 3) 工作日 vs 周末节律 & 最忙星期几
    const wvw = rhythm.weekday_vs_weekend;
    const wdReqs = wvw?.weekday?.requests ?? 0;
    const weReqs = wvw?.weekend?.requests ?? 0;
    const totalWvw = wdReqs + weReqs;
    const weekdaySharePct = totalWvw > 0 ? round1((wdReqs / totalWvw) * 100) : 0;
    const weekendSharePct = totalWvw > 0 ? round1(Math.max(0, 100 - weekdaySharePct)) : 0;
    let busiestWeekday: number | null = null;
    let busiestWeekdayReqs = 0;
    for (let wd = 0; wd < 7; wd++) {
      if (this.byWeekdayRequests[wd]! > busiestWeekdayReqs) {
        busiestWeekdayReqs = this.byWeekdayRequests[wd]!;
        busiestWeekday = wd;
      }
    }
    const weeklyRhythm: AnnualWeeklyRhythm = {
      weekday_share_pct: weekdaySharePct,
      weekend_share_pct: weekendSharePct,
      weekday_requests: wdReqs,
      weekend_requests: weReqs,
      weekday_peak_hour: wvw?.weekday_peak_hour ?? null,
      weekend_peak_hour: wvw?.weekend_peak_hour ?? null,
      by_weekday_requests: [...this.byWeekdayRequests],
      busiest_weekday: busiestWeekday,
    };

    // D16: Reconcile unambiguous 1-to-1 email-only sessions & reduce best session curve in O(1) memory
    this.flushSessionCurveGroup();

    // 4) 最长深潜会话的真实步级 Token 累积曲线（最多 16 采样点，严格无序无关且末值等于最长会话总量）
    let longestSessionCurve: number[] = [];
    if (hasData && sessions.longest_session && sessions.longest_session.turns >= 2) {
      const bestSession = this.bestSessionCurve;
      if (bestSession && bestSession.buckets.size >= 2) {
        const sortedBuckets = [...bestSession.buckets.entries()].sort((a, b) => a[0] - b[0]);
        let running = 0;
        const cum: number[] = sortedBuckets.map(([, tok]) => {
          running += Math.max(0, tok);
          return running;
        });
        const maxPoints = 16;
        if (cum.length <= maxPoints) {
          longestSessionCurve = cum;
        } else {
          longestSessionCurve = Array.from({ length: maxPoints }, (_, idx) => {
            const pos = idx === maxPoints - 1
              ? cum.length - 1
              : Math.round((idx / (maxPoints - 1)) * (cum.length - 1));
            return cum[pos]!;
          });
        }
      }
    }

    // Slide 1 Cover caption & dynamic punchy title (clean origin narrative; zero duplicate ledger counts)
    const startMonthHuman = formatHumanMonth(actualStart, this.locale);
    const coverCaption = !hasData
      ? this.t('annual_report.empty_caption')
      : this.bounds.isAllTime
        ? this.t('annual_report.slide.cover.narrative_all_time')
        : this.bounds.isRolling365
          ? this.t('annual_report.slide.cover.narrative_rolling_365')
          : isPartialCoverage && actualStart
            ? this.t('annual_report.slide.cover.narrative_partial_start', {
                startMonth: startMonthHuman,
              })
            : showInProgressCoverTone
              ? this.t('annual_report.slide.cover.narrative_in_progress', {
                  endMonth: endMonthFormatted,
                })
              : this.t('annual_report.slide.cover.narrative_full');

    const coverEyebrow = showInProgressCoverTone
      ? this.t('annual_report.slide.cover.eyebrow_in_progress', { period: periodTitle })
      : this.t('annual_report.slide.cover.eyebrow', { period: periodTitle });

    const coverTitle = hasData
      ? this.t('annual_report.slide.cover.title_tokens', { tokens: formatCompactTokens(report.meta.total_tokens) })
      : (this.bounds.isAllTime
          ? this.t('annual_report.slide.cover.title_all_time')
          : this.bounds.isRolling365
            ? this.t('annual_report.slide.cover.title_rolling_365')
            : this.t('annual_report.slide.cover.title', { period: periodTitle }));

    // Slide 2 Model Mix bullets (dedicated annual copy, zero "本区间" leak)
    const modelBullets: string[] = [];
    if (topModel) {
      modelBullets.push(
        this.t('annual_report.slide.model_mix.bullet_bond', {
          perTen: topModelCallsPerTen,
          model: topModel.display_name,
          share: topModel.share_pct,
        }),
      );
      if (models.deep_thinking_share_pct !== null && models.deep_thinking_share_pct >= 15) {
        modelBullets.push(
          this.t('annual_report.slide.model_mix.bullet_thinking', {
            share: models.deep_thinking_share_pct,
          }),
        );
      } else if (models.top_models.length >= 2) {
        modelBullets.push(
          this.t('annual_report.slide.model_mix.bullet_runner_up', {
            count: models.top_models.length,
            second: models.top_models[1]!.display_name,
            share: models.top_models[1]!.share_pct,
          }),
        );
      }
    }

    // Slide 3 Monthly Models dynamic headline & crisp 1-line caption (P1-08: aligned with rendered last-12 active months)
    const includeYearInMonth = this.bounds.isAllTime || this.bounds.isRolling365;
    const displayedMonthlyTopModels = monthlyTopModels.slice(-12);
    const isMonthlyWindowTruncated = monthlyTopModels.length > displayedMonthlyTopModels.length;
    const slidePeakMonthlyModel = isMonthlyWindowTruncated
      ? ([...displayedMonthlyTopModels].sort((a, b) => (b.month_tokens - a.month_tokens) || a.month.localeCompare(b.month))[0] ?? null)
      : peakMonthlyModel;
    let slideSwitchCount = modelSwitchCount;
    let slideTransition = primaryTransition;
    if (isMonthlyWindowTruncated) {
      slideSwitchCount = 0;
      const displayedSet = new Set(displayedMonthlyTopModels.map(m => m.month));
      let bestShift: { month: string; from_model: string; to_model: string; from_display_name: string; to_display_name: string; tokens: number } | null = null;
      for (let i = 1; i < displayedMonthlyTopModels.length; i++) {
        const prevM = displayedMonthlyTopModels[i - 1]!;
        const currM = displayedMonthlyTopModels[i]!;
        if (prevM.model !== currM.model) {
          slideSwitchCount += 1;
          if (!bestShift || currM.month_tokens > bestShift.tokens) {
            bestShift = {
              month: currM.month,
              from_model: prevM.model,
              to_model: currM.model,
              from_display_name: prevM.display_name,
              to_display_name: currM.display_name,
              tokens: currM.month_tokens,
            };
          }
        }
      }
      const origInWindow = Boolean(
        primaryTransition &&
        displayedSet.has(primaryTransition.month) &&
        (() => {
          const idx = displayedMonthlyTopModels.findIndex(m => m.month === primaryTransition.month);
          return idx > 0 && displayedMonthlyTopModels[idx - 1]!.model !== displayedMonthlyTopModels[idx]!.model;
        })()
      );
      slideTransition = origInWindow
        ? primaryTransition
        : (bestShift
            ? {
                month: bestShift.month,
                from_model: bestShift.from_model,
                to_model: bestShift.to_model,
                from_model_id: bestShift.from_model,
                to_model_id: bestShift.to_model,
                from_display_name: bestShift.from_display_name,
                to_display_name: bestShift.to_display_name,
              }
            : null);
    }
    const peakMonthLabel = slidePeakMonthlyModel ? formatHumanMonth(slidePeakMonthlyModel.month, this.locale, includeYearInMonth) : '—';
    const peakMonthTokensLabel = slidePeakMonthlyModel ? formatCompactTokens(slidePeakMonthlyModel.month_tokens) : '—';
    const transitionMonthHuman = slideTransition ? formatHumanMonth(slideTransition.month, this.locale, includeYearInMonth) : '—';
    const monthlyTitle = displayedMonthlyTopModels.length === 0
      ? this.t('annual_report.slide.monthly_models.title')
      : slideTransition
        ? this.t('annual_report.slide.monthly_models.title_shift', {
            month: transitionMonthHuman,
            to: slideTransition.to_display_name,
          })
        : slideSwitchCount === 0 && displayedMonthlyTopModels.length >= 2
          ? this.t('annual_report.slide.monthly_models.title_devoted', {
              months: displayedMonthlyTopModels.length,
            })
          : this.t('annual_report.slide.monthly_models.title');

    const monthlyCaption = displayedMonthlyTopModels.length === 0
      ? this.t('annual_report.empty_caption')
      : slideTransition
        ? this.t('annual_report.slide.monthly_models.caption_transition', {
            month: transitionMonthHuman,
            from: slideTransition.from_display_name,
            to: slideTransition.to_display_name,
            peakMonth: peakMonthLabel,
            peakTokens: peakMonthTokensLabel,
          })
        : slideSwitchCount === 0 && latestMonthlyModel
          ? this.t('annual_report.slide.monthly_models.caption_devoted', {
              months: displayedMonthlyTopModels.length,
              peakMonth: peakMonthLabel,
              peakTokens: peakMonthTokensLabel,
            })
          : this.t('annual_report.slide.monthly_models.caption', {
              months: displayedMonthlyTopModels.length,
              peakMonth: peakMonthLabel,
              peakTokens: peakMonthTokensLabel,
            });

    // Slide 4 Compute Value dynamic headline & crisp 1-line caption
    const computeTitle = !hasData || compute.pricing_coverage === 'unpriced'
      ? this.t('annual_report.slide.compute_value.title')
      : compute.total_cache_saved_usd > 0
        ? this.t('annual_report.slide.compute_value.title_saved', { saved: formatUsd(compute.total_cache_saved_usd) })
        : this.t('annual_report.slide.compute_value.title_net', { usd: formatUsd(compute.total_usd) });

    const computeCaption = !hasData
      ? this.t('annual_report.empty_caption')
      : compute.pricing_coverage === 'unpriced'
        ? this.t('insights.compute_value.summary_unpriced', { count: compute.unpriced_model_count })
        : compute.total_cache_saved_usd > 0
          ? (cacheCompressionRatio && cacheCompressionRatio >= 1.2
              ? this.t('annual_report.slide.compute_value.caption_saved_ratio', {
                  hitRate: cache.overall_hit_rate_pct,
                  gross: formatUsd(compute.total_gross_usd),
                  net: formatUsd(compute.total_usd),
                  ratio: cacheCompressionRatio,
                })
              : this.t('annual_report.slide.compute_value.caption_saved', {
                  hitRate: cache.overall_hit_rate_pct,
                  gross: formatUsd(compute.total_gross_usd),
                  net: formatUsd(compute.total_usd),
                  pct: Math.round(compute.cache_save_pct),
                }))
          : this.t('annual_report.slide.compute_value.caption_plain', {
              hitRate: cache.overall_hit_rate_pct,
            });

    // E06/D11: Build closed monthly compute series from fundamental components (net, readSaved, writePremium)
    const computeMonthly = (() => {
      const slice = monthsSorted.slice(-12);
      const sliceMeta = slice.map(m => {
        const pricingStatus = m.requests === 0 ? 'empty' : m.pricedRequests === 0 ? 'unpriced' : m.pricedRequests < m.requests ? 'partial' : 'full';
        const netRaw = pricingStatus === 'unpriced' || pricingStatus === 'empty' ? 0 : m.usd;
        const readRaw = pricingStatus === 'unpriced' || pricingStatus === 'empty' ? 0 : m.cacheReadSavedUsd;
        const writeRaw = pricingStatus === 'unpriced' || pricingStatus === 'empty' ? 0 : m.cacheWritePremiumUsd;
        return { m, pricingStatus, netRaw, readRaw, writeRaw };
      });
      const isFullSpan = slice.length === monthsSorted.length;
      const targetNetCents = isFullSpan ? Math.round(compute.total_usd * 100) : undefined;
      const totalReadSavedAll = (compute.cost_breakdown.cache_read_gross_saved_usd ?? 0) + (compute.cost_breakdown.cache_write_saved_usd ?? 0);
      const totalWritePremAll = (compute.cost_breakdown.cache_read_premium_usd ?? 0) + (compute.cost_breakdown.cache_write_premium_usd ?? 0);
      const targetReadCents = isFullSpan ? Math.round(totalReadSavedAll * 100) : undefined;
      const targetWriteCents = isFullSpan ? Math.round(totalWritePremAll * 100) : undefined;
      const netCents = allocateClosedCents(sliceMeta.map(x => ({ key: x.m.month, rawUsd: x.netRaw })), targetNetCents);
      const readCents = allocateClosedCents(sliceMeta.map(x => ({ key: x.m.month, rawUsd: x.readRaw })), targetReadCents);
      const writeCents = allocateClosedCents(sliceMeta.map(x => ({ key: x.m.month, rawUsd: x.writeRaw })), targetWriteCents);
      const fromCents = (c: number) => {
        const v = c / 100;
        return Object.is(v, -0) ? 0 : v;
      };
      return sliceMeta.map(({ m, pricingStatus }) => {
        const uC = netCents.get(m.month) ?? 0;
        const rC = readCents.get(m.month) ?? 0;
        const wC = writeCents.get(m.month) ?? 0;
        const sC = rC - wC;
        const gC = Math.max(0, uC + sC);
        return {
          month: m.month,
          usd: fromCents(uC),
          cache_saved_usd: fromCents(sC),
          gross_usd: fromCents(gC),
          tokens: m.tokens,
          cached_tokens: m.cached,
          prompt_tokens: m.prompt,
          pricing_status: pricingStatus,
        };
      });
    })();

    // D22 + E06: For <=12 active months, keep chart & bullet peak strictly synced on closed computeMonthly;
    // for >12 active months (e.g. all_time), rank full-span months by raw USD so early peak months are never hidden.
    const pricedComputeMonths = computeMonthly.filter(
      m => m.pricing_status !== 'unpriced' && m.pricing_status !== 'empty' && (m.usd > 0 || m.gross_usd > 0),
    );
    const fullSpanPeakMonth = monthsSorted.length > 12
      ? (() => {
          const candidates = monthsSorted
            .filter(m => m.pricedRequests > 0 && (m.usd > 0 || Math.max(0, m.usd + m.cacheReadSavedUsd - m.cacheWritePremiumUsd) > 0))
            .map(m => {
              const rawGross = Math.max(0, m.usd + m.cacheReadSavedUsd - m.cacheWritePremiumUsd);
              return { month: m.month, rawUsd: m.usd, rawPeak: Math.max(m.usd, rawGross) };
            })
            .sort((a, b) => b.rawPeak - a.rawPeak || b.rawUsd - a.rawUsd || a.month.localeCompare(b.month));
          const top = candidates[0];
          return top ? { month: top.month, usd: Math.round(top.rawUsd * 100) / 100 } : null;
        })()
      : null;
    const peakComputeMonth = fullSpanPeakMonth ?? (
      [...pricedComputeMonths].sort(
        (a, b) => Math.max(b.usd, b.gross_usd) - Math.max(a.usd, a.gross_usd) || b.usd - a.usd || a.month.localeCompare(b.month),
      )[0] ?? null
    );

    const computeBullets: string[] = [];
    if (hasData && peakComputeMonth && compute.pricing_coverage !== 'unpriced') {
      computeBullets.push(this.t('annual_report.slide.compute_value.bullet_peak_month', {
        month: peakComputeMonth.month,
        usd: formatUsd(peakComputeMonth.usd),
        gross: formatUsd(compute.total_gross_usd),
      }));
    }
    if (velocity.avg_tps !== null) {
      computeBullets.push(this.t('annual_report.slide.compute_value.bullet_speed', {
        tps: velocity.avg_tps,
        ttft: velocity.median_ttft_sec !== null ? `${velocity.median_ttft_sec}s` : '—',
        duration: this.formatDurationHuman(velocity.total_streaming_seconds),
      }));
    }
    if (bestCacheMonth) {
      computeBullets.push(this.t('annual_report.slide.compute_value.bullet_best_cache', {
        month: bestCacheMonth.month,
        rate: round1((bestCacheMonth.cached / bestCacheMonth.prompt) * 100),
      }));
    }

    // Slide 5 Coding Rhythm bullets (dedicated annual memory copy — zero "本区间" leak!)
    const rhythmBullets: string[] = [];
    if (hasData) {
      if (longestStreakRange && longestStreakRange.days >= 2) {
        rhythmBullets.push(
          this.t('annual_report.slide.coding_rhythm.bullet_streak_range', {
            start: longestStreakRange.start,
            end: longestStreakRange.end,
            days: longestStreakRange.days,
          }),
        );
      } else {
        rhythmBullets.push(
          this.t('annual_report.slide.coding_rhythm.bullet_activity', {
            requests: report.meta.total_requests,
            days: rhythm.active_days,
            streak: rhythm.longest_streak_days,
          }),
        );
      }
      if (nightMoment) {
        rhythmBullets.push(
          this.t('annual_report.slide.coding_rhythm.bullet_night_moment', {
            date: nightMoment.date,
            time: nightMoment.time,
            model: nightMoment.model,
          }),
        );
      } else if (earlyBirdMoment) {
        rhythmBullets.push(
          this.t('annual_report.slide.coding_rhythm.bullet_early_bird', {
            date: earlyBirdMoment.date,
            time: earlyBirdMoment.time,
            model: earlyBirdMoment.model,
          }),
        );
      } else {
        rhythmBullets.push(this.t('annual_report.slide.coding_rhythm.bullet_balanced'));
      }
    }

    const rhythmTitle = hasData && rhythm.peak_hour_window && rhythm.peak_hour_window !== '—'
      ? this.t('annual_report.slide.coding_rhythm.title_peak', { window: rhythm.peak_hour_window })
      : this.t('annual_report.slide.coding_rhythm.title');

    const rhythmCaption = !hasData || !peakDayStory
      ? this.t('annual_report.empty_caption')
      : peakDayStory.multiplier && peakDayStory.multiplier >= 1.5
        ? this.t('annual_report.slide.coding_rhythm.caption_mult', {
            streak: rhythm.longest_streak_days,
            peakTokens: formatCompactTokens(peakDayStory.tokens),
            mult: peakDayStory.multiplier,
          })
        : this.t('annual_report.slide.coding_rhythm.caption', {
            streak: rhythm.longest_streak_days,
            peakDate: peakDayStory.date.slice(5),
            peakTokens: formatCompactTokens(peakDayStory.tokens),
          });

    // Slide 6 Session Depth bullets (dedicated annual copy, clean local vs SSH)
    const sessionBullets: string[] = [];
    if (hasData && sessions.longest_session) {
      sessionBullets.push(
        this.t('annual_report.slide.session_depth.bullet_marathon', {
          date: sessions.longest_session.date,
          model: sessions.longest_session.top_model || (topModel?.display_name ?? 'AI'),
          turns: sessions.longest_session.turns,
          tokens: formatCompactTokens(sessions.longest_session.tokens),
        }),
      );
      if (hasSsh) {
        sessionBullets.push(
          this.t('insights.session_depth.narrative_ssh', {
            sshPct: sessions.environment_share.ssh_share_pct,
            hosts: Math.max(1, sessions.environment_share.ssh_host_count),
          }),
        );
      } else if (topMonths.length > 0) {
        sessionBullets.push(
          this.t('annual_report.slide.session_depth.bullet_top_months', {
            months: topMonths.map(m => m.month).join(' / '),
          }),
        );
      }
    }

    const slides: AnnualReportSlide[] = [
      // Slide 01: Opening Monograph (Cover)
      {
        id: 'cover',
        index: 0,
        eyebrow: coverEyebrow,
        title: coverTitle,
        headline_value: hasData ? formatCompactTokens(report.meta.total_tokens) : '—',
        headline_unit: hasData ? 'Tokens' : '',
        caption: coverCaption,
        bullets: hasData
          ? [
              ...(actualStart && actualEnd
                ? [this.t('annual_report.slide.cover.coverage', {
                    start: actualStart,
                    end: actualEnd,
                    days: report.meta.covered_days,
                  })]
                : []),
              this.t('annual_report.slide.cover.bullet_requests', {
                requests: report.meta.total_requests.toLocaleString('en-US'),
                activeDays: report.meta.active_days,
              }),
              this.t(
                hasSsh ? 'annual_report.slide.cover.bullet_output' : 'annual_report.slide.cover.bullet_output_local',
                {
                  output: formatCompactTokens(report.meta.total_output_tokens),
                  daily: formatCompactTokens(dailyAvgOutputTokens),
                },
              ),
            ]
          : [],
        data: {
          total_tokens: report.meta.total_tokens,
          total_output_tokens: report.meta.total_output_tokens,
          total_streaming_seconds: velocity.total_streaming_seconds,
          total_sessions: sessions.total_sessions,
          estimated_code_lines: profile.estimated_code_lines,
          daily_avg_tokens: dailyAvgTokens,
          total_requests: report.meta.total_requests,
          active_days: report.meta.active_days,
          covered_days: report.meta.covered_days,
          start_date: actualStart,
          end_date: actualEnd,
          first_seen_date: firstSeenDate,
          period_start_date: expectedStart,
          since_label: sinceFormatted,
          is_all_time: this.bounds.isAllTime,
          is_year_in_progress: showInProgressCoverTone,
          is_year_end_review_season: isYearEndReviewSeason,
          is_partial_coverage: isPartialCoverage,
          daily_activity: dailyActivity,
          yoy_comparison: yoyComparison,
        },
      },

      // Slide 02: Primary Engine & Era Evolution (Merged Model Mix + Monthly Evolution)
      {
        id: 'model_journey',
        index: 1,
        eyebrow: this.t('annual_report.slide.model_journey.eyebrow'),
        title: hasData && models.top_models.length === 1
          ? this.t('annual_report.slide.model_journey.title_solo')
          : this.t('annual_report.slide.model_journey.title'),
        headline_value: hasData && topModel ? topModel.display_name : '—',
        headline_unit: hasData && topModel ? `${topModel.share_pct}%` : '',
        caption: hasData && topModel
          ? (models.top_models.length === 1
              ? this.t('annual_report.slide.model_journey.caption_single')
              : this.t('annual_report.slide.model_journey.caption', {
                  share: topModel.share_pct,
                  model: topModel.display_name,
                }))
          : this.t('annual_report.empty_caption'),
        bullets: [
          ...modelBullets,
          ...(peakMonthlyModel
            ? [this.t('annual_report.slide.monthly_models.bullet_peak', {
                month: peakMonthlyModel.month,
                tokens: formatCompactTokens(peakMonthlyModel.month_tokens),
                model: peakMonthlyModel.display_name,
              })]
            : []),
        ].slice(0, 3),
        data: {
          top_models: models.top_models.slice(0, 5),
          model_count: models.top_models.length,
          top_model_avg_tps: topModel
            ? (velocity.by_model.find(v => v.model === topModel.model)?.avg_tps ?? null)
            : null,
          top_model_request_share_pct: topModel && report.meta.total_requests > 0
            ? round1((topModel.requests / report.meta.total_requests) * 100)
            : null,
          effort_breakdown: models.effort_breakdown,
          effort_summary: models.effort_summary,
          deep_thinking_share_pct: models.deep_thinking_share_pct,
          tagged_effort_request_pct: models.tagged_effort_request_pct,
          model_bond: modelBond,
          months: monthlyTopModels.slice(-12),
          switch_count: modelSwitchCount,
          era_archetype_id: eraArchetype,
          era_archetype: eraArchetypeLabel,
          transition_moment: primaryTransition,
          peak_month: peakMonthlyModel,
          latest_month: latestMonthlyModel,
          monthly_caption: monthlyCaption,
          monthly_title: monthlyTitle,
          months_unit: hasData && monthlyTopModels.length > 0
            ? this.t('annual_report.slide.monthly_models.months_unit', { months: monthlyTopModels.length })
            : '',
        },
      },

      // Slide 03: Compute Alchemy (Cache Compound Power + Anti-Distortion Monthly Skyline)
      {
        id: 'compute_alchemy',
        index: 2,
        eyebrow: this.t('annual_report.slide.compute_alchemy.eyebrow'),
        title: computeTitle,
        headline_value: !hasData
          ? '—'
          : compute.pricing_coverage === 'unpriced'
            ? this.t('insights.compute_value.unpriced')
            : formatUsd(compute.total_cache_saved_usd > 0 ? compute.total_cache_saved_usd : compute.total_usd),
        headline_unit: hasData ? `${cache.overall_hit_rate_pct}%` : '',
        caption: computeCaption,
        bullets: computeBullets,
        data: {
          total_usd: compute.total_usd,
          total_cache_saved_usd: compute.total_cache_saved_usd,
          total_gross_usd: compute.total_gross_usd,
          cache_save_pct: compute.cache_save_pct,
          cache_compression_ratio: cacheCompressionRatio,
          overall_hit_rate_pct: cache.overall_hit_rate_pct,
          total_cached_tokens: cache.total_cached_tokens,
          priced_token_pct: compute.priced_token_pct,
          pricing_coverage: compute.pricing_coverage,
          cost_breakdown: compute.cost_breakdown,
          avg_tps: velocity.avg_tps,
          median_ttft_sec: velocity.median_ttft_sec,
          p90_ttft_sec: velocity.p90_ttft_sec,
          total_streaming_seconds: velocity.total_streaming_seconds,
          total_ttft_seconds: velocity.total_ttft_seconds,
          total_wait_seconds: velocity.total_wait_seconds,
          best_cache_month: bestCacheMonth
            ? { month: bestCacheMonth.month, rate_pct: round1((bestCacheMonth.cached / bestCacheMonth.prompt) * 100) }
            : null,
          monthly: computeMonthly,
        },
      },

      // Slide 04: 24h Coding Clock & Deepest Marathon Thread (Merged Rhythm + Session Depth)
      {
        id: 'rhythm_and_depth',
        index: 3,
        eyebrow: this.t('annual_report.slide.rhythm_and_depth.eyebrow'),
        title: this.t('annual_report.slide.rhythm_and_depth.title'),
        headline_value: hasData ? rhythm.peak_hour_window : '—',
        headline_unit: hasData && sessions.longest_session && sessions.longest_session.turns > 0
          ? `${sessions.longest_session.turns} ${this.t('insights.session_depth.turns_unit')}`
          : (hasData ? this.t('annual_report.slide.coding_rhythm.streak_unit', { days: rhythm.longest_streak_days }) : ''),
        caption: !hasData
          ? this.t('annual_report.empty_caption')
          : sessions.longest_session && sessions.longest_session.turns > 0
            ? this.t('annual_report.slide.rhythm_and_depth.caption', {
                window: rhythm.peak_hour_window,
                turns: sessions.longest_session.turns.toLocaleString('en-US'),
              })
            : this.t('annual_report.slide.rhythm_and_depth.caption_basic', {
                window: rhythm.peak_hour_window,
                streak: rhythm.longest_streak_days,
              }),
        bullets: [...rhythmBullets.slice(0, 1), ...sessionBullets.slice(0, 2)],
        data: {
          hourly_requests: rhythm.hourly_requests,
          peak_hour: rhythm.peak_hour,
          peak_hour_window: rhythm.peak_hour_window,
          peak_flow_window: rhythm.peak_flow_window,
          peak_day: rhythm.peak_day,
          peak_day_multiplier: peakDayMultiplier,
          peak_day_story: peakDayStory,
          longest_streak_days: rhythm.longest_streak_days,
          longest_streak_range: longestStreakRange,
          latest_night_time: rhythm.latest_night_time,
          night_moment: nightMoment,
          early_bird_moment: earlyBirdMoment,
          chronotype_id: rhythm.chronotype_id,
          weekly_rhythm: weeklyRhythm,
          total_sessions: sessions.total_sessions,
          avg_turns_per_session: sessions.avg_turns_per_session,
          median_turns: sessions.median_turns,
          p90_turns: sessions.p90_turns,
          longest_session: sessions.longest_session,
          longest_session_curve: longestSessionCurve,
          longest_task: sessions.longest_task ?? null,
          top_tasks: sessions.top_tasks ?? [],
          distribution: sessions.distribution,
          environment_share: sessions.environment_share,
          top_months: topMonths.map(m => ({ month: m.month, tokens: m.tokens, requests: m.requests })),
          rhythm_title: rhythmTitle,
          rhythm_caption: rhythmCaption,
        },
      },

      // Slide 05: Memorable Moments (Dedicated Cinematic Emotional Climax Chapter)
      {
        id: 'memorable_moments',
        index: 4,
        eyebrow: this.t('annual_report.slide.memorable_moments.eyebrow'),
        title: this.t('annual_report.slide.memorable_moments.title'),
        headline_value: hasData && peakDayStory ? peakDayStory.date : '—',
        headline_unit: hasData && peakDayStory ? formatCompactTokens(peakDayStory.tokens) : '',
        caption: hasData ? this.t('annual_report.slide.memorable_moments.caption') : this.t('annual_report.empty_caption'),
        bullets: rhythmBullets,
        data: {
          night_moment: nightMoment,
          early_bird_moment: earlyBirdMoment,
          peak_day_story: peakDayStory,
          longest_streak_days: rhythm.longest_streak_days,
          longest_streak_range: longestStreakRange,
          daily_avg_tokens: dailyAvgTokens,
          peak_hour_window: rhythm.peak_hour_window,
          peak_hour: rhythm.peak_hour,
          chronotype_id: rhythm.chronotype_id,
        },
      },

      // Slide 06: Finale Developer Passport (Generative Totem + 2x2 + Sculpted Micro-Medals + Sole Heatmap)
      {
        id: 'dev_profile',
        index: 5,
        eyebrow: this.t('annual_report.slide.dev_profile.eyebrow', { period: periodTitle }),
        title: this.t('annual_report.slide.dev_profile.title'),
        headline_value: hasData ? profile.archetype_title : '—',
        headline_unit: hasData ? periodTitle : '',
        caption: hasData ? profile.archetype_tagline : this.t('annual_report.empty_caption'),
        bullets: hasData
          ? [
              this.t('annual_report.slide.dev_profile.narrative_output', {
                output: formatCompactTokens(report.meta.total_output_tokens),
                days: rhythm.active_days,
              }),
              ...profile.traits.slice(0, 3),
            ]
          : [],
        data: {
          status: profile.status,
          archetype_id: profile.archetype_id,
          archetype_title: profile.archetype_title,
          archetype_tagline: profile.archetype_tagline,
          secondary_archetype_id: profile.secondary_archetype_id,
          modifiers: profile.modifiers,
          match_reasons: profile.match_reasons,
          traits: profile.traits,
          dimensions: profile.dimensions,
          estimated_code_lines: profile.estimated_code_lines,
          highlights: profile.highlights,
          milestones_count: milestones.length,
          milestones,
          featured_milestones: milestones.slice(0, 6),
          top_model_name: topModel?.display_name ?? null,
          top_model_share_pct: topModel?.share_pct ?? null,
          overall_hit_rate_pct: cache.overall_hit_rate_pct,
          avg_tps: velocity.avg_tps,
          peak_hour: rhythm.peak_hour,
          peak_hour_window: rhythm.peak_hour_window,
          hourly_requests: rhythm.hourly_requests,
          longest_streak_days: rhythm.longest_streak_days,
          longest_session_turns: sessions.longest_session?.turns ?? 0,
          longest_task_duration_sec: sessions.longest_task?.duration_sec ?? 0,
          night_moment: nightMoment,
          environment_share: sessions.environment_share,
          yoy_comparison: yoyComparison,
          daily_activity: dailyActivity,
          passport_serial: passportSerial,
          closing_note: closingNote,
        },
      },
    ];

    return {
      period_label: periodTitle,
      year: this.bounds.year,
      is_rolling_365: this.bounds.isRolling365,
      is_all_time: this.bounds.isAllTime,
      has_data: hasData,
      available_years: availableYears,
      coverage: {
        start_date: actualStart,
        end_date: actualEnd,
        period_start_date: expectedStart,
        first_seen_date: firstSeenDate,
        covered_days: report.meta.covered_days,
        active_days: report.meta.active_days,
        is_partial_year: isPartialYear,
        is_year_in_progress: isYearInProgress,
        is_year_end_review_season: isYearEndReviewSeason,
        is_partial_coverage: isPartialCoverage,
      },
      totals: {
        total_tokens: report.meta.total_tokens,
        total_output_tokens: report.meta.total_output_tokens,
        total_cached_tokens: cache.total_cached_tokens,
        total_sessions: sessions.total_sessions,
        daily_avg_tokens: dailyAvgTokens,
        total_requests: report.meta.total_requests,
        total_usd: compute.total_usd,
        total_gross_usd: compute.total_gross_usd,
        total_cache_saved_usd: compute.total_cache_saved_usd,
        cache_save_pct: compute.cache_save_pct,
        cache_compression_ratio: cacheCompressionRatio,
        overall_cache_hit_pct: cache.overall_hit_rate_pct,
        priced_token_pct: compute.priced_token_pct,
        pricing_coverage: compute.pricing_coverage,
        cost_breakdown: compute.cost_breakdown,
        avg_tps: velocity.avg_tps,
        median_ttft_sec: velocity.median_ttft_sec,
        p90_ttft_sec: velocity.p90_ttft_sec,
        total_streaming_seconds: velocity.total_streaming_seconds,
        total_ttft_seconds: velocity.total_ttft_seconds,
        total_wait_seconds: velocity.total_wait_seconds,
      },
      peak_day_story: peakDayStory,
      night_moment: nightMoment,
      early_bird_moment: earlyBirdMoment,
      longest_streak_range: longestStreakRange,
      model_bond: modelBond,
      highlights_story: highlightsStory,
      monthly_top_models: monthlyTopModels,
      daily_activity: dailyActivity,
      yoy_comparison: yoyComparison,
      weekly_rhythm: weeklyRhythm,
      longest_session_curve: longestSessionCurve,
      longest_task: sessions.longest_task ?? null,
      milestones,
      profile,
      slides,
      generated_at: Math.floor(this.nowMs / 1000),
      locale: this.locale,
    };
  }
}

export function computeAnnualReport(
  events: Iterable<InsightEventSample>,
  options: AnnualReportQueryOptions = {},
): AnnualReport {
  const acc = new AnnualReportAccumulator(options);
  for (const ev of events) {
    acc.addEvent(ev);
  }
  return acc.finalize();
}
