import { allocateClosedCents } from './helpers-format.js';
import {
  createReportPublicModelLabelResolver,
  sanitizePublicModelId,
} from './helpers-sanitize.js';
import {
  annualRound1,
  formatAnnualCompactTokens,
  formatAnnualUsd,
  formatBadgeTokens,
  formatBadgeUsd,
  translateAnnual,
} from './annual-format.js';
import type {
  AnnualDailyActivityCell,
  AnnualMilestone,
  AnnualModelEraArchetype,
  AnnualModelTransitionMoment,
  AnnualMonthlyTopModel,
  AnnualWeeklyRhythm,
  MonthlyAccumulatorRow,
} from './annual-types.js';
import type { CodingRhythmCardData, ComputeValueCardData, InsightsLocale } from './types.js';

export function computeAnnualMilestones(
  locale: InsightsLocale,
  ctx: {
    totalTokens: number;
    activeDays: number;
    cacheSavedUsd: number;
    rawCacheSavedUsd: number;
    longestStreak: number;
    longestSessionTurns: number;
    sshHostCount: number;
  },
): AnnualMilestone[] {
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
        label: translateAnnual(locale, 'annual_report.milestone.tokens', { value: formatAnnualCompactTokens(ctx.totalTokens) }),
        threshold,
        next_threshold: nextTier ? nextTier[0] : null,
        next_badge_value: nextTier ? nextTier[1] : null,
        next_gap_label: nextTier
          ? translateAnnual(locale, 'annual_report.milestone.next_tokens', { gap: formatBadgeTokens(gapTok), target: nextTier[1] })
          : translateAnnual(locale, 'annual_report.milestone.max_tier'),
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
        label: translateAnnual(locale, 'annual_report.milestone.streak', { value: String(ctx.longestStreak) }),
        threshold,
        next_threshold: nextTier ? nextTier[0] : null,
        next_badge_value: nextTier ? nextTier[1] : null,
        next_gap_label: nextTier
          ? translateAnnual(locale, 'annual_report.milestone.next_days', { gap: gapDays, target: nextTier[0] })
          : translateAnnual(locale, 'annual_report.milestone.max_tier'),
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
        label: translateAnnual(locale, 'annual_report.milestone.cache_saved', { value: formatAnnualUsd(ctx.cacheSavedUsd) }),
        threshold,
        next_threshold: nextTier ? nextTier[0] : null,
        next_badge_value: nextTier ? nextTier[1] : null,
        next_gap_label: nextTier
          ? translateAnnual(locale, 'annual_report.milestone.next_saved', { gap: formatAnnualUsd(gapUsd), target: nextTier[1] })
          : translateAnnual(locale, 'annual_report.milestone.max_tier'),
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
        label: translateAnnual(locale, 'annual_report.milestone.active_days', { value: String(ctx.activeDays) }),
        threshold,
        next_threshold: nextTier ? nextTier[0] : null,
        next_badge_value: nextTier ? nextTier[1] : null,
        next_gap_label: nextTier
          ? translateAnnual(locale, 'annual_report.milestone.next_days', { gap: gapDays, target: nextTier[0] })
          : translateAnnual(locale, 'annual_report.milestone.max_tier'),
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
        label: translateAnnual(locale, 'annual_report.milestone.session_depth', { value: ctx.longestSessionTurns.toLocaleString('en-US') }),
        threshold,
        next_threshold: nextTier ? nextTier[0] : null,
        next_badge_value: nextTier ? nextTier[1] : null,
        next_gap_label: nextTier
          ? translateAnnual(locale, 'annual_report.milestone.next_steps', { gap: gapSteps, target: nextTier[0] })
          : translateAnnual(locale, 'annual_report.milestone.max_tier'),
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
      label: translateAnnual(locale, 'annual_report.milestone.ssh', { hosts: ctx.sshHostCount }),
      threshold: ctx.sshHostCount,
    });
  }

  return out;
}

export function computeMonthlyTopModelsAndEra(monthsSorted: MonthlyAccumulatorRow[]): {
  monthlyTopModels: AnnualMonthlyTopModel[];
  modelSwitchCount: number;
  primaryTransition: AnnualModelTransitionMoment | null;
  eraArchetype: AnnualModelEraArchetype;
  topMonths: MonthlyAccumulatorRow[];
  peakMonthlyModel: AnnualMonthlyTopModel | null;
  latestMonthlyModel: AnnualMonthlyTopModel | null;
  bestCacheMonth: MonthlyAccumulatorRow | null;
} {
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
      share_pct: m.tokens > 0 ? annualRound1((Math.max(0, bestTok) / m.tokens) * 100) : 0,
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

  return {
    monthlyTopModels,
    modelSwitchCount,
    primaryTransition,
    eraArchetype,
    topMonths,
    peakMonthlyModel,
    latestMonthlyModel,
    bestCacheMonth,
  };
}

export function computeDailyActivityCells(
  dailyActivityMap: Map<string, { tokens: number; requests: number }>,
): AnnualDailyActivityCell[] {
  const dailyRows = [...dailyActivityMap.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const positiveTokens = dailyRows.map(([, v]) => v.tokens).filter(t => t > 0).sort((a, b) => a - b);
  const quantile = (q: number): number => {
    if (positiveTokens.length === 0) return 0;
    const idx = Math.min(positiveTokens.length - 1, Math.max(0, Math.floor((positiveTokens.length - 1) * q)));
    return positiveTokens[idx]!;
  };
  const q25 = quantile(0.25);
  const q50 = quantile(0.50);
  const q75 = quantile(0.75);
  return dailyRows.map(([date, v]) => {
    let level: 0 | 1 | 2 | 3 | 4 = 0;
    if (v.tokens > 0) {
      if (v.tokens >= q75 && q75 > 0) level = 4;
      else if (v.tokens >= q50 && q50 > 0) level = 3;
      else if (v.tokens >= q25 && q25 > 0) level = 2;
      else level = 1;
    }
    return { date, tokens: v.tokens, requests: v.requests, level };
  });
}

export function computeAnnualWeeklyRhythm(
  rhythm: CodingRhythmCardData,
  byWeekdayRequests: number[],
): AnnualWeeklyRhythm {
  const wvw = rhythm.weekday_vs_weekend;
  const wdReqs = wvw?.weekday?.requests ?? 0;
  const weReqs = wvw?.weekend?.requests ?? 0;
  const totalWvw = wdReqs + weReqs;
  const weekdaySharePct = totalWvw > 0 ? annualRound1((wdReqs / totalWvw) * 100) : 0;
  const weekendSharePct = totalWvw > 0 ? annualRound1(Math.max(0, 100 - weekdaySharePct)) : 0;
  let busiestWeekday: number | null = null;
  let busiestWeekdayReqs = 0;
  for (let wd = 0; wd < 7; wd++) {
    if (byWeekdayRequests[wd]! > busiestWeekdayReqs) {
      busiestWeekdayReqs = byWeekdayRequests[wd]!;
      busiestWeekday = wd;
    }
  }
  return {
    weekday_share_pct: weekdaySharePct,
    weekend_share_pct: weekendSharePct,
    weekday_requests: wdReqs,
    weekend_requests: weReqs,
    weekday_peak_hour: wvw?.weekday_peak_hour ?? null,
    weekend_peak_hour: wvw?.weekend_peak_hour ?? null,
    by_weekday_requests: [...byWeekdayRequests],
    busiest_weekday: busiestWeekday,
  };
}

export function computeLongestSessionCurve(
  hasData: boolean,
  longestSessionTurns: number,
  bestSession: { buckets: Map<number, number> } | null,
): number[] {
  if (!hasData || longestSessionTurns < 2 || !bestSession || bestSession.buckets.size < 2) {
    return [];
  }
  const sortedBuckets = [...bestSession.buckets.entries()].sort((a, b) => a[0] - b[0]);
  let running = 0;
  const cum: number[] = sortedBuckets.map(([, tok]) => {
    running += Math.max(0, tok);
    return running;
  });
  const maxPoints = 16;
  if (cum.length <= maxPoints) {
    return cum;
  }
  return Array.from({ length: maxPoints }, (_, idx) => {
    const pos = idx === maxPoints - 1
      ? cum.length - 1
      : Math.round((idx / (maxPoints - 1)) * (cum.length - 1));
    return cum[pos]!;
  });
}

export interface AnnualMonthlyComputeRow {
  month: string;
  usd: number;
  cache_saved_usd: number;
  gross_usd: number;
  tokens: number;
  cached_tokens: number;
  prompt_tokens: number;
  pricing_status: 'full' | 'partial' | 'unpriced' | 'empty';
}

export function computeAnnualMonthlyComputeSeries(
  monthsSorted: MonthlyAccumulatorRow[],
  compute: ComputeValueCardData,
): {
  computeMonthly: AnnualMonthlyComputeRow[];
  peakComputeMonth: { month: string; usd: number } | null;
} {
  // E06/D11: Build closed monthly compute series from fundamental components (net, readSaved, writePremium)
  const slice = monthsSorted.slice(-12);
  const sliceMeta = slice.map(m => {
    const pricingStatus: AnnualMonthlyComputeRow['pricing_status'] =
      m.requests === 0 ? 'empty' : m.pricedRequests === 0 ? 'unpriced' : m.pricedRequests < m.requests ? 'partial' : 'full';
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
  const computeMonthly: AnnualMonthlyComputeRow[] = sliceMeta.map(({ m, pricingStatus }) => {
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
  return { computeMonthly, peakComputeMonth };
}
