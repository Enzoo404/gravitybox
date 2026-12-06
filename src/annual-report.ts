import { getActiveLocale, translate } from './i18n.js';
import { getEffectiveModelDisplayName } from './model-catalog.js';
import {
  InsightsAccumulator,
  matchesInsightAccountFilter,
  matchesInsightEnvironmentFilter,
  normalizeInsightBaseModel,
  type CodingMomentRecord,
  type CodingRhythmCardData,
  type ComputeCostBreakdown,
  type ComputeValueCardData,
  type DevProfileCardData,
  type InsightEventSample,
  type InsightsLocale,
  type ModelMixCardData,
  type SessionDepthCardData,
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
}

export interface AnnualReportPreloadedMeta {
  availableYears?: Iterable<number>;
  firstEverTimestampSec?: number | null;
}

export type AnnualSlideId =
  | 'cover'
  | 'model_mix'
  | 'monthly_models'
  | 'compute_value'
  | 'coding_rhythm'
  | 'session_depth'
  | 'milestones'
  | 'dev_profile';

export const ANNUAL_SLIDE_ORDER: readonly AnnualSlideId[] = [
  'cover',
  'model_mix',
  'monthly_models',
  'compute_value',
  'coding_rhythm',
  'session_depth',
  'milestones',
  'dev_profile',
];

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
    is_partial_coverage: boolean;
  };
  totals: {
    total_tokens: number;
    total_output_tokens: number;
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
  milestones: AnnualMilestone[];
  profile: DevProfileCardData;
  slides: AnnualReportSlide[];
  generated_at: number;
  locale: InsightsLocale;
}

function round1(v: number): number {
  const r = Math.round(v * 10) / 10;
  return Object.is(r, -0) ? 0 : r;
}

function round2(v: number): number {
  const r = Math.round(v * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2)}B`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(Math.round(tokens));
}

function formatUsd(usd: number): string {
  if (usd >= 1000) return `$${usd.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
  if (usd >= 100) return `$${usd.toFixed(1)}`;
  return `$${usd.toFixed(2)}`;
}

function resolveDisplayModelName(baseModel: string): string {
  return getEffectiveModelDisplayName(baseModel) || baseModel;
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

interface MonthlyAccumulatorRow {
  month: string;
  tokens: number;
  usd: number;
  cacheReadSavedUsd: number;
  cacheWritePremiumUsd: number;
  requests: number;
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
  private readonly bounds: ReturnType<typeof resolveAnnualReportBounds>;
  private readonly filterAccountId: string;
  private readonly filterAccountEmailLower: string;
  private readonly filterEnvId: string;
  private readonly inner: InsightsAccumulator;
  private readonly monthlyTokens = new Map<string, MonthlyAccumulatorRow>();
  private readonly allYears = new Set<number>();
  private firstEverTimestampSec: number | null = null;

  constructor(options: AnnualReportQueryOptions = {}, preloadedMeta?: AnnualReportPreloadedMeta) {
    this.locale = options.locale ?? getActiveLocale();
    this.nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) && options.nowMs > 0
      ? options.nowMs
      : Date.now();
    this.bounds = resolveAnnualReportBounds(options.year, this.nowMs);
    this.filterAccountId = (options.accountId ?? 'all').trim() || 'all';
    this.filterAccountEmailLower = (options.accountEmail ?? '').trim().toLowerCase();
    this.filterEnvId = (options.environmentId ?? 'all').trim() || 'all';

    if (preloadedMeta?.availableYears) {
      for (const y of preloadedMeta.availableYears) {
        if (Number.isInteger(y) && y >= 2020 && y <= 2100) this.allYears.add(y);
      }
    }
    if (typeof preloadedMeta?.firstEverTimestampSec === 'number' && preloadedMeta.firstEverTimestampSec > 0) {
      this.firstEverTimestampSec = preloadedMeta.firstEverTimestampSec;
    }

    this.inner = new InsightsAccumulator(
      {
        range: 'all',
        accountId: options.accountId,
        accountEmail: options.accountEmail,
        environmentId: options.environmentId,
        nowMs: Math.min(this.nowMs, this.bounds.endExclusiveSec * 1000 - 1),
        locale: this.locale,
      },
      [],
    );
  }

  public addEvent(ev: InsightEventSample): void {
    if (!Number.isFinite(ev.timestamp) || ev.timestamp <= 0) return;

    // P0 Fix: Apply account & environment filters BEFORE collecting allYears, firstEverTimestampSec, or monthlyTokens!
    if (!matchesInsightAccountFilter(ev.account_id, ev.account_email_lower, this.filterAccountId, this.filterAccountEmailLower)) {
      return;
    }
    if (!matchesInsightEnvironmentFilter(ev.env_kind, ev.env_id, this.filterEnvId)) {
      return;
    }

    const d = new Date(ev.timestamp * 1000);
    const y = d.getFullYear();
    if (y >= 2020 && y <= 2100) this.allYears.add(y);
    if (this.firstEverTimestampSec === null || ev.timestamp < this.firstEverTimestampSec) {
      this.firstEverTimestampSec = ev.timestamp;
    }
    if (ev.timestamp < this.bounds.startSec || ev.timestamp >= this.bounds.endExclusiveSec) return;

    this.inner.addEvent(ev);

    const monthKey = `${y}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    let row = this.monthlyTokens.get(monthKey);
    if (!row) {
      row = {
        month: monthKey,
        tokens: 0,
        usd: 0,
        cacheReadSavedUsd: 0,
        cacheWritePremiumUsd: 0,
        requests: 0,
        cached: 0,
        prompt: 0,
        modelTokens: new Map(),
        modelRequests: new Map(),
      };
      this.monthlyTokens.set(monthKey, row);
    }
    const evReadSaved = ev.cache_read_saved_usd !== undefined ? ev.cache_read_saved_usd : ev.cache_saved_usd;
    const evWritePrem = ev.cache_write_premium_usd !== undefined ? ev.cache_write_premium_usd : 0;

    row.tokens += ev.total_tokens;
    if (ev.priced) {
      row.usd += ev.usd;
      row.cacheReadSavedUsd += evReadSaved;
      row.cacheWritePremiumUsd += evWritePrem;
    }
    row.requests += 1;
    row.cached += ev.cached_tokens;
    row.prompt += ev.input_tokens + ev.cached_tokens + ev.cache_write_tokens;

    const baseModel = normalizeInsightBaseModel(ev.model);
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
    for (const [threshold, val] of tokenTiers) {
      if (ctx.totalTokens >= threshold) {
        out.push({
          id: `tokens_${val.toLowerCase()}`,
          category: 'tokens',
          medal_style: 'dial',
          badge_value: val,
          badge_sub: 'TOKENS',
          label: this.t('annual_report.milestone.tokens', { value: val }),
          threshold,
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
    for (const [threshold, val] of streakTiers) {
      if (ctx.longestStreak >= threshold) {
        out.push({
          id: `streak_${threshold}`,
          category: 'streak',
          medal_style: 'rings',
          badge_value: val,
          badge_sub: 'STREAK',
          label: this.t('annual_report.milestone.streak', { value: String(threshold) }),
          threshold,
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
    for (const [threshold, val] of savedTiers) {
      if (ctx.cacheSavedUsd >= threshold) {
        out.push({
          id: `saved_${threshold}`,
          category: 'cache_saved',
          medal_style: 'star',
          badge_value: val,
          badge_sub: 'SAVED',
          label: this.t('annual_report.milestone.cache_saved', { value: val }),
          threshold,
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
    for (const [threshold, val] of activeDayTiers) {
      if (ctx.activeDays >= threshold) {
        out.push({
          id: `active_${threshold}`,
          category: 'active_days',
          medal_style: 'rings',
          badge_value: val,
          badge_sub: 'ACTIVE',
          label: this.t('annual_report.milestone.active_days', { value: String(threshold) }),
          threshold,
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
    for (const [threshold, val] of depthTiers) {
      if (ctx.longestSessionTurns >= threshold) {
        out.push({
          id: `depth_${threshold}`,
          category: 'session_depth',
          medal_style: 'dial',
          badge_value: val,
          badge_sub: 'STEPS',
          label: this.t('annual_report.milestone.session_depth', { value: String(threshold) }),
          threshold,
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
    const peakMonthTokens = Math.max(1, ...monthsSorted.map(m => m.tokens));
    const monthlyTopModels: AnnualMonthlyTopModel[] = monthsSorted.map(m => {
      let bestModel = 'unknown';
      let bestTok = -1;
      for (const [mod, tok] of m.modelTokens.entries()) {
        if (tok > bestTok) {
          bestTok = tok;
          bestModel = mod;
        }
      }
      const bestReqs = m.modelRequests.get(bestModel) ?? 0;
      return {
        month: m.month,
        model: bestModel,
        display_name: resolveDisplayModelName(bestModel),
        tokens: Math.max(0, bestTok),
        month_tokens: m.tokens,
        share_pct: m.tokens > 0 ? round1((Math.max(0, bestTok) / m.tokens) * 100) : 0,
        requests: bestReqs,
        intensity_pct: Math.max(8, Math.round((m.tokens / peakMonthTokens) * 100)),
      };
    });

    let modelSwitchCount = 0;
    let primaryTransition: AnnualModelTransitionMoment | null = null;
    for (let i = 1; i < monthlyTopModels.length; i++) {
      const prev = monthlyTopModels[i - 1]!;
      const cur = monthlyTopModels[i]!;
      if (cur.model !== prev.model) {
        modelSwitchCount += 1;
        // Record the latest/most salient transition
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

    const topMonths = [...monthsSorted].sort((a, b) => b.tokens - a.tokens).slice(0, 3);
    const peakMonthlyModel = monthlyTopModels.length > 0
      ? [...monthlyTopModels].sort((a, b) => b.month_tokens - a.month_tokens)[0]!
      : null;
    const latestMonthlyModel = monthlyTopModels.length > 0
      ? monthlyTopModels[monthlyTopModels.length - 1]!
      : null;

    const bestCacheMonth = [...monthsSorted]
      .filter(m => m.prompt > 0 && m.requests >= 5)
      .sort((a, b) => (b.cached / b.prompt) - (a.cached / a.prompt))[0] ?? null;

    const nowDate = new Date(this.nowMs);
    const currentCalendarYear = nowDate.getFullYear();
    const currentCalendarMonth = nowDate.getMonth() + 1;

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
      currentCalendarMonth < 12;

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

    const dailyAvgTokens = report.meta.active_days > 0
      ? Math.round(report.meta.total_tokens / report.meta.active_days)
      : 0;
    const peakDayMultiplier = rhythm.peak_day && dailyAvgTokens > 0
      ? round1(rhythm.peak_day.tokens / dailyAvgTokens)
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

    const milestones = hasData
      ? this.computeMilestones({
          totalTokens: report.meta.total_tokens,
          activeDays: report.meta.active_days,
          cacheSavedUsd: compute.total_cache_saved_usd,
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

    const listSep = this.t('insights.common.list_sep', undefined, '、');

    // Slide 1 Cover caption & bullets (accurate period semantics, zero "local & remote" for pure local!)
    const coverCaption = !hasData
      ? this.t('annual_report.empty_caption')
      : this.bounds.isAllTime
        ? this.t('annual_report.slide.cover.narrative_all_time', {
            tokens: formatCompactTokens(report.meta.total_tokens),
            daily: formatCompactTokens(dailyAvgTokens),
            activeDays: report.meta.active_days,
            since: sinceFormatted,
          })
        : this.bounds.isRolling365
          ? this.t('annual_report.slide.cover.narrative_rolling_365', {
              tokens: formatCompactTokens(report.meta.total_tokens),
              daily: formatCompactTokens(dailyAvgTokens),
              activeDays: report.meta.active_days,
              since: sinceFormatted,
            })
          : isYearInProgress
            ? this.t('annual_report.slide.cover.narrative_in_progress', {
                year: String(this.bounds.year),
                endMonth: endMonthFormatted,
                activeDays: report.meta.active_days,
                tokens: formatCompactTokens(report.meta.total_tokens),
              })
            : this.t('annual_report.slide.cover.narrative_full', {
                tokens: formatCompactTokens(report.meta.total_tokens),
                daily: formatCompactTokens(dailyAvgTokens),
                activeDays: report.meta.active_days,
                since: sinceFormatted,
              });

    const coverEyebrow = isYearInProgress
      ? this.t('annual_report.slide.cover.eyebrow_in_progress', { period: periodTitle })
      : this.t('annual_report.slide.cover.eyebrow', { period: periodTitle });

    const coverTitle = this.bounds.isAllTime
      ? this.t('annual_report.slide.cover.title_all_time')
      : this.bounds.isRolling365
        ? this.t('annual_report.slide.cover.title_rolling_365')
        : this.t('annual_report.slide.cover.title', { period: periodTitle });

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

    // Slide 3 Monthly Models caption (honest era narrative)
    const monthlyCaption = monthlyTopModels.length === 0
      ? this.t('annual_report.empty_caption')
      : primaryTransition
        ? this.t('annual_report.slide.monthly_models.caption_transition', {
            month: primaryTransition.month,
            from: primaryTransition.from_display_name,
            to: primaryTransition.to_display_name,
            months: monthlyTopModels.length,
          })
        : modelSwitchCount === 0 && latestMonthlyModel
          ? this.t('annual_report.slide.monthly_models.caption_devoted', {
              months: monthlyTopModels.length,
              model: latestMonthlyModel.display_name,
            })
          : this.t('annual_report.slide.monthly_models.caption', {
              months: monthlyTopModels.length,
              switches: modelSwitchCount,
            });

    // Slide 4 Compute Value caption & bullets
    const computeCaption = !hasData
      ? this.t('annual_report.empty_caption')
      : compute.pricing_coverage === 'unpriced'
        ? this.t('insights.compute_value.summary_unpriced', { count: compute.unpriced_model_count })
        : compute.total_cache_saved_usd > 0
          ? (cacheCompressionRatio && cacheCompressionRatio >= 1.2
              ? this.t('annual_report.slide.compute_value.caption_saved_ratio', {
                  hitRate: cache.overall_hit_rate_pct,
                  ratio: cacheCompressionRatio,
                  saved: formatUsd(compute.total_cache_saved_usd),
                })
              : this.t('annual_report.slide.compute_value.caption_saved', {
                  hitRate: cache.overall_hit_rate_pct,
                  saved: formatUsd(compute.total_cache_saved_usd),
                  pct: compute.cache_save_pct,
                }))
          : this.t('annual_report.slide.compute_value.caption_plain', {
              hitRate: cache.overall_hit_rate_pct,
            });

    const computeBullets: string[] = [];
    if (hasData && topMonths[0] && compute.pricing_coverage !== 'unpriced') {
      computeBullets.push(this.t('annual_report.slide.compute_value.bullet_peak_month', {
        month: topMonths[0].month,
        usd: formatUsd(topMonths[0].usd),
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

    const rhythmCaption = !hasData || !peakDayStory
      ? this.t('annual_report.empty_caption')
      : peakDayStory.top_model_display_name && peakDayStory.multiplier && peakDayStory.multiplier >= 1.5
        ? this.t('annual_report.slide.coding_rhythm.caption_story', {
            date: peakDayStory.date,
            model: peakDayStory.top_model_display_name,
            tokens: formatCompactTokens(peakDayStory.tokens),
            mult: peakDayStory.multiplier,
          })
        : peakDayStory.multiplier && peakDayStory.multiplier >= 1.5
          ? this.t('annual_report.slide.coding_rhythm.caption_mult', {
              date: peakDayStory.date,
              tokens: formatCompactTokens(peakDayStory.tokens),
              mult: peakDayStory.multiplier,
            })
          : this.t('annual_report.slide.coding_rhythm.caption', {
              date: peakDayStory.date,
              tokens: formatCompactTokens(peakDayStory.tokens),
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
      // Slide 1: Cover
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
                  daily: formatCompactTokens(dailyAvgTokens),
                },
              ),
            ]
          : [],
        data: {
          total_tokens: report.meta.total_tokens,
          total_output_tokens: report.meta.total_output_tokens,
          estimated_code_lines: profile.estimated_code_lines,
          daily_avg_tokens: dailyAvgTokens,
          total_requests: report.meta.total_requests,
          active_days: report.meta.active_days,
          covered_days: report.meta.covered_days,
          start_date: actualStart,
          end_date: actualEnd,
          first_seen_date: firstSeenDate,
          period_start_date: actualStart,
          since_label: sinceFormatted,
          is_all_time: this.bounds.isAllTime,
          is_year_in_progress: isYearInProgress,
          is_partial_coverage: isPartialCoverage,
        },
      },

      // Slide 2: Model Stack
      {
        id: 'model_mix',
        index: 1,
        eyebrow: this.t('annual_report.slide.model_mix.eyebrow'),
        title: this.t('annual_report.slide.model_mix.title'),
        headline_value: hasData && topModel ? topModel.display_name : '—',
        headline_unit: hasData && topModel ? `${topModel.share_pct}%` : '',
        caption: hasData && topModel
          ? (models.top_models.length === 1
              ? this.t('annual_report.slide.model_mix.caption_single', {
                  model: topModel.display_name,
                  requests: topModel.requests.toLocaleString('en-US'),
                })
              : this.t('annual_report.slide.model_mix.caption', {
                  model: topModel.display_name,
                  count: models.top_models.length,
                  share: topModel.share_pct,
                  requests: topModel.requests.toLocaleString('en-US'),
                }))
          : this.t('annual_report.empty_caption'),
        bullets: modelBullets,
        data: {
          top_models: models.top_models.slice(0, 5),
          model_count: models.top_models.length,
          effort_breakdown: models.effort_breakdown,
          effort_summary: models.effort_summary,
          deep_thinking_share_pct: models.deep_thinking_share_pct,
          tagged_effort_request_pct: models.tagged_effort_request_pct,
          model_bond: modelBond,
        },
      },

      // Slide 3: Monthly Top Models Timeline
      {
        id: 'monthly_models',
        index: 2,
        eyebrow: this.t('annual_report.slide.monthly_models.eyebrow'),
        title: this.t('annual_report.slide.monthly_models.title'),
        headline_value: hasData && latestMonthlyModel ? latestMonthlyModel.display_name : '—',
        headline_unit: hasData && monthlyTopModels.length > 0 ? `${monthlyTopModels.length}M` : '',
        caption: monthlyCaption,
        bullets: hasData
          ? [
              ...(peakMonthlyModel
                ? [this.t('annual_report.slide.monthly_models.bullet_peak', {
                    month: peakMonthlyModel.month,
                    tokens: formatCompactTokens(peakMonthlyModel.month_tokens),
                    model: peakMonthlyModel.display_name,
                  })]
                : []),
              ...(latestMonthlyModel
                ? [this.t('annual_report.slide.monthly_models.bullet_latest', {
                    model: latestMonthlyModel.display_name,
                    share: latestMonthlyModel.share_pct,
                  })]
                : []),
            ]
          : [],
        data: {
          months: monthlyTopModels.slice(-12),
          switch_count: modelSwitchCount,
          era_archetype_id: eraArchetype,
          era_archetype: eraArchetypeLabel,
          transition_moment: primaryTransition,
          peak_month: peakMonthlyModel,
          latest_month: latestMonthlyModel,
        },
      },

      // Slide 4: Compute Value, Cache Alchemy & Velocity
      {
        id: 'compute_value',
        index: 3,
        eyebrow: this.t('annual_report.slide.compute_value.eyebrow'),
        title: this.t('annual_report.slide.compute_value.title'),
        headline_value: !hasData
          ? '—'
          : compute.pricing_coverage === 'unpriced'
            ? this.t('insights.compute_value.unpriced')
            : formatUsd(compute.total_usd),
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
          monthly: monthsSorted.slice(-12).map(m => {
            const netSaved = Math.max(0, m.cacheReadSavedUsd - m.cacheWritePremiumUsd);
            return {
              month: m.month,
              usd: round2(m.usd),
              cache_saved_usd: round2(netSaved),
              tokens: m.tokens,
            };
          }),
        },
      },

      // Slide 5: Coding Rhythm & Peak Moments
      {
        id: 'coding_rhythm',
        index: 4,
        eyebrow: this.t('annual_report.slide.coding_rhythm.eyebrow'),
        title: this.t('annual_report.slide.coding_rhythm.title'),
        headline_value: hasData ? rhythm.peak_hour_window : '—',
        headline_unit: hasData ? this.t('annual_report.slide.coding_rhythm.streak_unit', { days: rhythm.longest_streak_days }) : '',
        caption: rhythmCaption,
        bullets: rhythmBullets,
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
        },
      },

      // Slide 6: Session Depth & Multi-Host Footprint
      {
        id: 'session_depth',
        index: 5,
        eyebrow: this.t('annual_report.slide.session_depth.eyebrow'),
        title: hasSsh
          ? this.t('annual_report.slide.session_depth.title')
          : this.t('annual_report.slide.session_depth.title_local'),
        headline_value: hasData && sessions.longest_session ? `${sessions.longest_session.turns}` : '—',
        headline_unit: hasData && sessions.longest_session ? this.t('insights.session_depth.turns_unit') : '',
        caption: !hasData
          ? this.t('annual_report.empty_caption')
          : hasSsh
            ? this.t('annual_report.slide.session_depth.caption_ssh', {
                sessions: sessions.total_sessions,
                sshPct: sessions.environment_share.ssh_share_pct,
                hosts: Math.max(1, sessions.environment_share.ssh_host_count),
              })
            : this.t('annual_report.slide.session_depth.caption_local', {
                sessions: sessions.total_sessions,
                avgTurns: sessions.avg_turns_per_session,
              }),
        bullets: sessionBullets,
        data: {
          total_sessions: sessions.total_sessions,
          avg_turns_per_session: sessions.avg_turns_per_session,
          median_turns: sessions.median_turns,
          p90_turns: sessions.p90_turns,
          longest_session: sessions.longest_session,
          distribution: sessions.distribution,
          environment_share: sessions.environment_share,
          top_months: topMonths.map(m => ({ month: m.month, tokens: m.tokens, requests: m.requests })),
        },
      },

      // Slide 7: Optical Glass Milestones
      {
        id: 'milestones',
        index: 6,
        eyebrow: this.t('annual_report.slide.milestones.eyebrow'),
        title: this.t('annual_report.slide.milestones.title'),
        headline_value: hasData ? String(milestones.length) : '0',
        headline_unit: hasData ? this.t('annual_report.slide.milestones.unit') : '',
        caption: milestones.length > 0
          ? this.t('annual_report.slide.milestones.caption', {
              count: milestones.length,
              highlights: milestones.slice(0, 3).map(m => m.label).join(listSep),
            })
          : this.t('annual_report.slide.milestones.empty'),
        bullets: milestones.slice(0, 4).map(m => m.label),
        data: {
          count: milestones.length,
          milestones,
          featured: milestones.slice(0, 3),
          extras: milestones.slice(3),
        },
      },

      // Slide 8: Developer Passport Summary Card (Fixed: never duplicate title===headline_value; never award fake archetype on empty!)
      {
        id: 'dev_profile',
        index: 7,
        eyebrow: this.t('annual_report.slide.dev_profile.eyebrow', { period: periodTitle }),
        title: this.t('annual_report.slide.dev_profile.title'),
        headline_value: hasData ? profile.archetype_title : '—',
        headline_unit: hasData ? periodTitle : '',
        caption: hasData ? profile.archetype_tagline : this.t('annual_report.empty_caption'),
        bullets: hasData
          ? [
              this.t('insights.dev_profile.narrative_scale', {
                lines: profile.estimated_code_lines.toLocaleString('en-US'),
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
          modifiers: profile.modifiers,
          match_reasons: profile.match_reasons,
          traits: profile.traits,
          dimensions: profile.dimensions,
          estimated_code_lines: profile.estimated_code_lines,
          highlights: profile.highlights,
          milestones_count: milestones.length,
          featured_milestones: milestones.slice(0, 3),
          top_model_name: topModel?.display_name ?? null,
          top_model_share_pct: topModel?.share_pct ?? null,
          overall_hit_rate_pct: cache.overall_hit_rate_pct,
          avg_tps: velocity.avg_tps,
          peak_hour_window: rhythm.peak_hour_window,
          hourly_requests: rhythm.hourly_requests,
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
        period_start_date: actualStart,
        first_seen_date: firstSeenDate,
        covered_days: report.meta.covered_days,
        active_days: report.meta.active_days,
        is_partial_year: isPartialYear,
        is_year_in_progress: isYearInProgress,
        is_partial_coverage: isPartialCoverage,
      },
      totals: {
        total_tokens: report.meta.total_tokens,
        total_output_tokens: report.meta.total_output_tokens,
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
      milestones,
      profile,
      slides,
      generated_at: report.meta.generated_at,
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
