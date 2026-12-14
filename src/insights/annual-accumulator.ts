import { getActiveLocale } from '../i18n.js';
import { formatLocalDate } from '../usage-aggregate.js';
import { InsightsAccumulator } from './accumulator.js';
import {
  matchesInsightAccountFilter,
  matchesInsightEnvironmentFilter,
} from './helpers-format.js';
import { sanitizePublicModelDisplayName } from './helpers-sanitize.js';
import {
  annualRound1,
  calendarDayDiff,
  formatAnnualCompactTokens,
  formatAnnualSinceMonth,
  resolveAnnualDisplayModelName,
  resolveAnnualPrevYearBounds,
  resolveAnnualReportBounds,
  translateAnnual,
} from './annual-format.js';
import {
  computeAnnualMilestones,
  computeAnnualWeeklyRhythm,
  computeDailyActivityCells,
  computeLongestSessionCurve,
  computeMonthlyTopModelsAndEra,
} from './annual-metrics.js';
import { buildAnnualReportSlides } from './annual-slides.js';
import type {
  AnnualHighlightsStory,
  AnnualModelBond,
  AnnualPeakDayStory,
  AnnualPrevYearBounds,
  AnnualReport,
  AnnualReportBounds,
  AnnualReportPreloadedMeta,
  AnnualReportPrevYearSummary,
  AnnualReportQueryOptions,
  AnnualYoYComparison,
  MonthlyAccumulatorRow,
} from './annual-types.js';
import type {
  CodingMomentRecord,
  CodingRhythmCardData,
  ComputeValueCardData,
  DevProfileCardData,
  InsightEventSample,
  InsightsLocale,
  ModelMixCardData,
  SessionDepthCardData,
  StreakDateRange,
} from './types.js';

/**
 * 年度报告 8 章个人开发编年史流式累加器（100% 本地核算、严格账号与环境隔离、不含偏工具属性的官方额度模块）。
 */
export class AnnualReportAccumulator {
  private readonly locale: InsightsLocale;
  private readonly nowMs: number;
  private readonly asOfExclusiveSec: number;
  private readonly bounds: AnnualReportBounds;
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
  private readonly prevYearBounds: AnnualPrevYearBounds | null;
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
    const {
      monthlyTopModels,
      modelSwitchCount,
      primaryTransition,
      eraArchetype,
      topMonths,
      peakMonthlyModel,
      latestMonthlyModel,
      bestCacheMonth,
    } = computeMonthlyTopModelsAndEra(monthsSorted);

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
      ? translateAnnual(this.locale, 'annual_report.period.all_time')
      : this.bounds.isRolling365
        ? translateAnnual(this.locale, 'annual_report.period.rolling_365')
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
      ? annualRound1(rhythm.peak_day.tokens / rawDailyAvgTokens)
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

    const eraArchetypeLabel = translateAnnual(this.locale, `annual_report.model_era.${eraArchetype}`);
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
      ? computeAnnualMilestones(this.locale, {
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
    const sinceFormatted = formatAnnualSinceMonth(this.locale, periodSinceDate);
    const endMonthFormatted = formatAnnualSinceMonth(this.locale, actualEnd);

    const passportSerial = `GB-${this.bounds.periodLabel}-${formatAnnualCompactTokens(report.meta.total_tokens)}`;
    const closingNote = hasData
      ? translateAnnual(this.locale, 'annual_report.closing_note', { period: periodTitle })
      : translateAnnual(this.locale, 'annual_report.empty_caption');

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
    const dailyActivity = computeDailyActivityCells(this.dailyActivityMap);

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
              top_model: bestM ? resolveAnnualDisplayModelName(bestM) : null,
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
    const weeklyRhythm = computeAnnualWeeklyRhythm(rhythm, this.byWeekdayRequests);

    // D16: Reconcile unambiguous 1-to-1 email-only sessions & reduce best session curve in O(1) memory
    this.flushSessionCurveGroup();

    // 4) 最长深潜会话的真实步级 Token 累积曲线（最多 16 采样点，严格无序无关且末值等于最长会话总量）
    const longestSessionCurve = computeLongestSessionCurve(
      hasData,
      sessions.longest_session?.turns ?? 0,
      this.bestSessionCurve,
    );

    const slides = buildAnnualReportSlides({
      locale: this.locale,
      bounds: this.bounds,
      hasData,
      meta: report.meta,
      compute,
      models,
      cache,
      rhythm,
      velocity,
      sessions,
      profile,
      monthsSorted,
      monthlyTopModels,
      modelSwitchCount,
      primaryTransition,
      eraArchetype,
      eraArchetypeLabel,
      topMonths,
      peakMonthlyModel,
      latestMonthlyModel,
      bestCacheMonth,
      actualStart,
      actualEnd,
      firstSeenDate,
      expectedStart,
      sinceFormatted,
      endMonthFormatted,
      showInProgressCoverTone,
      isYearEndReviewSeason,
      isPartialCoverage,
      periodTitle,
      dailyAvgTokens,
      dailyAvgOutputTokens,
      peakDayMultiplier,
      cacheCompressionRatio,
      peakDayStory,
      nightMoment,
      earlyBirdMoment,
      longestStreakRange,
      topModel,
      topModelCallsPerTen,
      modelBond,
      milestones,
      hasSsh,
      passportSerial,
      closingNote,
      dailyActivity,
      yoyComparison,
      weeklyRhythm,
      longestSessionCurve,
    });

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
