import { getActiveLocale, translate } from './i18n.js';
import {
  InsightsAccumulator,
  type ComputeValueCardData,
  type CodingRhythmCardData,
  type DevProfileCardData,
  type InsightEventSample,
  type InsightsLocale,
  type ModelMixCardData,
  type SessionDepthCardData,
} from './usage-insights.js';
import { formatLocalDate } from './usage-aggregate.js';

export type AnnualReportPeriod = number | 'rolling_365';

export interface AnnualReportQueryOptions {
  year?: AnnualReportPeriod;
  accountId?: string;
  accountEmail?: string;
  environmentId?: string;
  nowMs?: number;
  locale?: InsightsLocale;
}

export type AnnualSlideId =
  | 'cover'
  | 'compute_value'
  | 'model_mix'
  | 'cache_and_speed'
  | 'coding_rhythm'
  | 'session_depth'
  | 'dev_profile';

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
  has_data: boolean;
  available_years: number[];
  coverage: {
    start_date: string | null;
    end_date: string | null;
    covered_days: number;
    active_days: number;
    is_partial_year: boolean;
  };
  totals: {
    total_tokens: number;
    total_output_tokens: number;
    total_requests: number;
    total_usd: number;
    total_cache_saved_usd: number;
    cache_save_pct: number;
    overall_cache_hit_pct: number;
    avg_tps: number | null;
    total_streaming_seconds: number;
  };
  profile: DevProfileCardData;
  slides: AnnualReportSlide[];
  generated_at: number;
  locale: InsightsLocale;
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

function formatDurationHuman(seconds: number, locale: InsightsLocale): string {
  const sec = Math.max(0, Math.round(seconds));
  const hours = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  if (locale === 'en') {
    if (hours > 0) return `${hours}h ${mins}m`;
    return `${Math.max(1, mins)}m`;
  }
  if (hours > 0) return `${hours} 小时 ${mins} 分`;
  return `${Math.max(1, mins)} 分钟`;
}

export function resolveAnnualReportBounds(
  period: AnnualReportPeriod | undefined,
  nowMs: number,
): {
  year: number | null;
  isRolling365: boolean;
  startSec: number;
  endExclusiveSec: number;
  periodLabel: string;
} {
  const nowDate = new Date(nowMs);
  if (period === 'rolling_365') {
    const endOfToday = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() + 1, 0, 0, 0, 0);
    const startDay = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - 364, 0, 0, 0, 0);
    return {
      year: null,
      isRolling365: true,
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
    startSec: Math.floor(start.getTime() / 1000),
    endExclusiveSec: Math.floor(end.getTime() / 1000),
    periodLabel: String(targetYear),
  };
}

/**
 * 年度报告 7 屏个人开发档案流式累加器（不含偏工具属性的官方额度模块）。
 */
export class AnnualReportAccumulator {
  private readonly locale: InsightsLocale;
  private readonly nowMs: number;
  private readonly bounds: ReturnType<typeof resolveAnnualReportBounds>;
  private readonly inner: InsightsAccumulator;
  private readonly monthlyTokens = new Map<string, { month: string; tokens: number; usd: number; requests: number; cached: number; prompt: number }>();
  private readonly allYears = new Set<number>();

  constructor(options: AnnualReportQueryOptions = {}) {
    this.locale = options.locale ?? getActiveLocale();
    this.nowMs = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) && options.nowMs > 0
      ? options.nowMs
      : Date.now();
    this.bounds = resolveAnnualReportBounds(options.year, this.nowMs);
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
    const d = new Date(ev.timestamp * 1000);
    const y = d.getFullYear();
    if (y >= 2020 && y <= 2100) this.allYears.add(y);
    if (ev.timestamp < this.bounds.startSec || ev.timestamp >= this.bounds.endExclusiveSec) return;

    this.inner.addEvent(ev);

    const monthKey = `${y}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    let row = this.monthlyTokens.get(monthKey);
    if (!row) {
      row = { month: monthKey, tokens: 0, usd: 0, requests: 0, cached: 0, prompt: 0 };
      this.monthlyTokens.set(monthKey, row);
    }
    row.tokens += ev.total_tokens;
    row.usd += ev.usd;
    row.requests += 1;
    row.cached += ev.cached_tokens;
    row.prompt += ev.input_tokens + ev.cached_tokens + ev.cache_write_tokens;
  }

  private t(key: string, params?: Record<string, string | number>, fallback = ''): string {
    return translate(this.locale, key, params, { namespace: 'backend', fallback: fallback || key });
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
    const topMonths = [...monthsSorted].sort((a, b) => b.tokens - a.tokens).slice(0, 3);
    const bestCacheMonth = [...monthsSorted]
      .filter(m => m.prompt > 0 && m.requests >= 5)
      .sort((a, b) => (b.cached / b.prompt) - (a.cached / a.prompt))[0] ?? null;

    const actualStart = report.meta.actual_start_date;
    const actualEnd = report.meta.actual_end_date;
    const expectedStart = formatLocalDate(new Date(this.bounds.startSec * 1000));
    const isPartialYear = Boolean(actualStart && actualStart > expectedStart);

    const periodTitle = this.bounds.isRolling365
      ? this.t('annual_report.period.rolling_365')
      : String(this.bounds.year);

    const slides: AnnualReportSlide[] = [
      // Slide 1: Cover
      {
        id: 'cover',
        index: 0,
        eyebrow: this.t('annual_report.slide.cover.eyebrow', { period: periodTitle }),
        title: this.t('annual_report.slide.cover.title', { period: periodTitle }),
        headline_value: formatCompactTokens(report.meta.total_tokens),
        headline_unit: 'Tokens',
        caption: actualStart && actualEnd
          ? this.t('annual_report.slide.cover.coverage', {
              start: actualStart,
              end: actualEnd,
              days: report.meta.covered_days,
            })
          : this.t('annual_report.empty_caption'),
        bullets: hasData
          ? [
              this.t('annual_report.slide.cover.bullet_requests', {
                requests: report.meta.total_requests.toLocaleString('en-US'),
                activeDays: report.meta.active_days,
              }),
              this.t('annual_report.slide.cover.bullet_output', {
                output: formatCompactTokens(report.meta.total_output_tokens),
              }),
            ]
          : [this.t('annual_report.empty_caption')],
        data: {
          total_tokens: report.meta.total_tokens,
          total_requests: report.meta.total_requests,
          active_days: report.meta.active_days,
          covered_days: report.meta.covered_days,
          start_date: actualStart,
          end_date: actualEnd,
        },
      },

      // Slide 2: Compute Value
      {
        id: 'compute_value',
        index: 1,
        eyebrow: this.t('annual_report.slide.compute_value.eyebrow'),
        title: this.t('annual_report.slide.compute_value.title'),
        headline_value: formatUsd(compute.total_usd),
        headline_unit: 'USD',
        caption: compute.total_cache_saved_usd > 0
          ? this.t('annual_report.slide.compute_value.caption_saved', {
              saved: formatUsd(compute.total_cache_saved_usd),
              pct: compute.cache_save_pct,
            })
          : this.t('annual_report.slide.compute_value.caption_plain'),
        bullets: [
          ...(topMonths[0]
            ? [this.t('annual_report.slide.compute_value.bullet_peak_month', {
                month: topMonths[0].month,
                usd: formatUsd(topMonths[0].usd),
              })]
            : []),
          this.t('annual_report.slide.compute_value.bullet_gross', {
            gross: formatUsd(compute.total_gross_usd),
          }),
        ],
        data: {
          total_usd: compute.total_usd,
          total_cache_saved_usd: compute.total_cache_saved_usd,
          total_gross_usd: compute.total_gross_usd,
          cache_save_pct: compute.cache_save_pct,
          monthly: monthsSorted.map(m => ({ month: m.month, usd: Math.round(m.usd * 100) / 100, tokens: m.tokens })),
        },
      },

      // Slide 3: Model Mix
      {
        id: 'model_mix',
        index: 2,
        eyebrow: this.t('annual_report.slide.model_mix.eyebrow'),
        title: this.t('annual_report.slide.model_mix.title'),
        headline_value: models.top_models[0]?.display_name ?? '—',
        headline_unit: models.top_models[0] ? `${models.top_models[0].share_pct}%` : '',
        caption: models.top_models[0]
          ? this.t('annual_report.slide.model_mix.caption', {
              count: models.top_models.length,
              requests: models.top_models[0].requests.toLocaleString('en-US'),
            })
          : this.t('annual_report.empty_caption'),
        bullets: report.cards.model_mix.narrative,
        data: {
          top_models: models.top_models.slice(0, 5),
          effort_breakdown: models.effort_breakdown,
        },
      },

      // Slide 4: Cache & Speed
      {
        id: 'cache_and_speed',
        index: 3,
        eyebrow: this.t('annual_report.slide.cache_and_speed.eyebrow'),
        title: this.t('annual_report.slide.cache_and_speed.title'),
        headline_value: `${cache.overall_hit_rate_pct}%`,
        headline_unit: velocity.avg_tps !== null ? `${velocity.avg_tps} tok/s` : '',
        caption: velocity.total_streaming_seconds > 0
          ? this.t('annual_report.slide.cache_and_speed.caption_streaming', {
              duration: formatDurationHuman(velocity.total_streaming_seconds, this.locale),
            })
          : this.t('annual_report.slide.cache_and_speed.caption_cache_only', {
              cached: formatCompactTokens(cache.total_cached_tokens),
            }),
        bullets: [
          ...(bestCacheMonth
            ? [this.t('annual_report.slide.cache_and_speed.bullet_best_month', {
                month: bestCacheMonth.month,
                rate: Math.round((bestCacheMonth.cached / bestCacheMonth.prompt) * 1000) / 10,
              })]
            : []),
          ...(velocity.avg_tps !== null
            ? [this.t('annual_report.slide.cache_and_speed.bullet_speed', {
                tps: velocity.avg_tps,
                ttft: velocity.median_ttft_sec !== null ? `${velocity.median_ttft_sec}s` : '—',
              })]
            : []),
        ],
        data: {
          overall_hit_rate_pct: cache.overall_hit_rate_pct,
          total_cached_tokens: cache.total_cached_tokens,
          avg_tps: velocity.avg_tps,
          median_ttft_sec: velocity.median_ttft_sec,
          total_streaming_seconds: velocity.total_streaming_seconds,
          best_cache_month: bestCacheMonth
            ? { month: bestCacheMonth.month, rate_pct: Math.round((bestCacheMonth.cached / bestCacheMonth.prompt) * 1000) / 10 }
            : null,
        },
      },

      // Slide 5: Coding Rhythm
      {
        id: 'coding_rhythm',
        index: 4,
        eyebrow: this.t('annual_report.slide.coding_rhythm.eyebrow'),
        title: this.t('annual_report.slide.coding_rhythm.title'),
        headline_value: rhythm.peak_hour_window,
        headline_unit: this.t('annual_report.slide.coding_rhythm.streak_unit', { days: rhythm.longest_streak_days }),
        caption: rhythm.peak_day
          ? this.t('annual_report.slide.coding_rhythm.caption', {
              date: rhythm.peak_day.date,
              tokens: formatCompactTokens(rhythm.peak_day.tokens),
            })
          : this.t('annual_report.empty_caption'),
        bullets: report.cards.coding_rhythm.narrative,
        data: {
          hourly_requests: rhythm.hourly_requests,
          peak_hour: rhythm.peak_hour,
          peak_hour_window: rhythm.peak_hour_window,
          peak_day: rhythm.peak_day,
          longest_streak_days: rhythm.longest_streak_days,
          latest_night_time: rhythm.latest_night_time,
        },
      },

      // Slide 6: Session Depth & Footprint
      {
        id: 'session_depth',
        index: 5,
        eyebrow: this.t('annual_report.slide.session_depth.eyebrow'),
        title: this.t('annual_report.slide.session_depth.title'),
        headline_value: sessions.longest_session ? `${sessions.longest_session.turns}` : '—',
        headline_unit: this.t('insights.session_depth.turns_unit'),
        caption: sessions.environment_share.has_ssh
          ? this.t('annual_report.slide.session_depth.caption_ssh', {
              sshPct: sessions.environment_share.ssh_share_pct,
              hosts: Math.max(1, sessions.environment_share.ssh_host_count),
            })
          : this.t('annual_report.slide.session_depth.caption_local', {
              sessions: sessions.total_sessions,
              avgTurns: sessions.avg_turns_per_session,
            }),
        bullets: [
          ...report.cards.session_depth.narrative,
          ...(!sessions.environment_share.has_ssh && topMonths.length > 0
            ? [this.t('annual_report.slide.session_depth.bullet_top_months', {
                months: topMonths.map(m => m.month).join(' / '),
              })]
            : []),
        ],
        data: {
          total_sessions: sessions.total_sessions,
          avg_turns_per_session: sessions.avg_turns_per_session,
          longest_session: sessions.longest_session,
          distribution: sessions.distribution,
          environment_share: sessions.environment_share,
          top_months: topMonths.map(m => ({ month: m.month, tokens: m.tokens, requests: m.requests })),
        },
      },

      // Slide 7: Dev Profile Summary Card
      {
        id: 'dev_profile',
        index: 6,
        eyebrow: this.t('annual_report.slide.dev_profile.eyebrow', { period: periodTitle }),
        title: profile.archetype_title,
        headline_value: profile.archetype_title,
        headline_unit: periodTitle,
        caption: profile.archetype_tagline,
        bullets: [
          this.t('insights.dev_profile.narrative_scale', {
            lines: profile.estimated_code_lines.toLocaleString('en-US'),
            days: rhythm.active_days,
          }),
          ...profile.traits.slice(0, 3),
        ],
        data: {
          archetype_id: profile.archetype_id,
          archetype_title: profile.archetype_title,
          archetype_tagline: profile.archetype_tagline,
          traits: profile.traits,
          estimated_code_lines: profile.estimated_code_lines,
          highlights: profile.highlights,
        },
      },
    ];

    return {
      period_label: periodTitle,
      year: this.bounds.year,
      is_rolling_365: this.bounds.isRolling365,
      has_data: hasData,
      available_years: availableYears,
      coverage: {
        start_date: actualStart,
        end_date: actualEnd,
        covered_days: report.meta.covered_days,
        active_days: report.meta.active_days,
        is_partial_year: isPartialYear,
      },
      totals: {
        total_tokens: report.meta.total_tokens,
        total_output_tokens: report.meta.total_output_tokens,
        total_requests: report.meta.total_requests,
        total_usd: compute.total_usd,
        total_cache_saved_usd: compute.total_cache_saved_usd,
        cache_save_pct: compute.cache_save_pct,
        overall_cache_hit_pct: cache.overall_hit_rate_pct,
        avg_tps: velocity.avg_tps,
        total_streaming_seconds: velocity.total_streaming_seconds,
      },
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
