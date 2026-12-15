import { QUOTA_VALUE_MIN_USED_PCT, QUOTA_VALUE_ROUGH_MAX_USED_PCT } from './constants.js';
import {
  dayKeyFromSec,
  downsampleSparkline,
  formatCompactTokens,
  formatUsd,
  normalizeSubscriptionTierLabel,
  round1,
  round2,
  windowPriority,
} from './helpers-format.js';
import {
  anonymizeSnapshotKey,
  sanitizePublicPoolDisplayName,
  sanitizePublicPoolKey,
} from './helpers-sanitize.js';
import {
  finalizeDeferredQuotaAttribution,
  resolveCanonicalQuotaAccount,
} from './accumulator-quota.js';
import {
  formatWindowKind,
  translateInsight,
  type InsightsAccumulatorState,
} from './accumulator-state.js';
import type {
  InsightCard,
  InsightMetricPill,
  InsightTakeaway,
  QuotaValueCardData,
  QuotaValuePoint,
  QuotaValueSeries,
  QuotaValueSeriesSummary,
} from './types.js';

export function buildQuotaValueCard(state: InsightsAccumulatorState): InsightCard<QuotaValueCardData> {
  finalizeDeferredQuotaAttribution(state);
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

  for (const m of state.cycleMatchers) {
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
    const isOngoing = m.snapshot.cycle_reset_sec > state.nowSec;
    const displayDateSec = m.snapshot.peak_observed_at > 0
      ? Math.min(m.snapshot.peak_observed_at, m.snapshot.cycle_reset_sec, state.nowSec)
      : Math.min(m.snapshot.cycle_reset_sec, state.nowSec);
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
  if (state.filterAccountId === 'all' && !state.filterAccountEmailLower && observedAccounts.size > 1) {
    let bestScope = '';
    if (state.preferredQuotaAccountId || state.preferredQuotaAccountEmailLower) {
      const resolvedPref = resolveCanonicalQuotaAccount(
        state,
        state.preferredQuotaAccountId,
        state.preferredQuotaAccountEmailLower,
      );
      const prefCandidates = [
        resolvedPref.scopeKey,
        state.preferredQuotaAccountId ? `id:${state.preferredQuotaAccountId}` : '',
        state.preferredQuotaAccountEmailLower ? `email:${state.preferredQuotaAccountEmailLower}` : '',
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
      highCacheDipNote = translateInsight(state, 'insights.quota_value.narrative_high_cache_note', {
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

  // Group sibling windows of the same model pool together (e.g. Gemini 5h -> Gemini Weekly -> Claude 5h -> Claude Weekly),
  // ordering pools by total observed samples descending so the primary pool leads cleanly.
  const poolTotals = new Map<string, { totalPts: number; maxPts: number }>();
  for (const item of rawSeriesList) {
    const pk = `${item.first.pool_key}::${item.first.subscription_tier}`;
    const prev = poolTotals.get(pk) ?? { totalPts: 0, maxPts: 0 };
    prev.totalPts += item.pts.length;
    if (item.pts.length > prev.maxPts) prev.maxPts = item.pts.length;
    poolTotals.set(pk, prev);
  }
  const poolStats = (item: (typeof rawSeriesList)[number]) =>
    poolTotals.get(`${item.first.pool_key}::${item.first.subscription_tier}`) ?? { totalPts: 0, maxPts: 0 };

  // Strict weak ordering comparator
  rawSeriesList.sort((a, b) =>
    poolStats(b).totalPts - poolStats(a).totalPts ||
    poolStats(b).maxPts - poolStats(a).maxPts ||
    a.first.pool_key.localeCompare(b.first.pool_key) ||
    a.first.subscription_tier.localeCompare(b.first.subscription_tier) ||
    windowPriority(a.first.window_kind) - windowPriority(b.first.window_kind) ||
    b.pts.length - a.pts.length,
  );

  const series: QuotaValueSeries[] = rawSeriesList.map(item => {
    const winLabel = formatWindowKind(state, item.first.window_kind);
    const avgSampleCount = item.pricedCompleteCount > 0 ? item.pricedCompleteCount : item.pts.length;
    const hv = item.weightedAvgUsd !== null
      ? formatUsd(item.weightedAvgUsd)
      : item.ongoingImpliedFullUsd !== null
        ? `~${formatUsd(item.ongoingImpliedFullUsd)}`
        : formatCompactTokens(item.pts[item.pts.length - 1]!.implied_full_tokens);
    const hu = `${item.first.pool_display_name} · ${winLabel}`;
    let sSummary: string;
    if (item.pricedCompleteCount === 0 && item.ongoingCount > 0) {
      sSummary = translateInsight(state, 'insights.quota_value.preview_summary', {
        pool: item.first.pool_display_name,
        usedPct: item.pts[item.pts.length - 1]!.max_used_pct,
      });
    } else if (item.pts.length < 2) {
      sSummary = translateInsight(state, 'insights.quota_value.preview_summary', {
        pool: item.first.pool_display_name,
        usedPct: item.pts[0]!.max_used_pct,
      });
    } else if (item.deltaPct !== null && ((item.deltaReliable && Math.abs(item.deltaPct) >= 10) || (!item.deltaReliable && Math.abs(item.deltaPct) >= 15))) {
      sSummary = item.deltaPct > 0
        ? translateInsight(state, 'insights.quota_value.summary_up', { delta: Math.abs(item.deltaPct) })
        : translateInsight(state, 'insights.quota_value.summary_down', { delta: Math.abs(item.deltaPct) });
    } else {
      sSummary = translateInsight(state, 'insights.quota_value.summary_stable', { count: avgSampleCount });
    }
    const sBadge = item.pts.length >= 2
      ? (item.deltaPct !== null && Math.abs(item.deltaPct) >= 3
          ? `${item.deltaPct > 0 ? '+' : ''}${item.deltaPct}%`
          : translateInsight(state, 'insights.quota_value.badge_cycles', { count: avgSampleCount }))
      : translateInsight(state, 'insights.quota_value.badge_calibrating', { count: item.pts.length });

    const completedPts = item.pts.filter(p => !p.is_ongoing);
    const hasCompleted = completedPts.length > 0;
    const utilPts = hasCompleted ? completedPts : item.pts;
    const utilAvgPct = Math.round(utilPts.reduce((s, p) => s + p.max_used_pct, 0) / Math.max(1, utilPts.length));
    const utilPeakPct = Math.round(Math.max(...utilPts.map(p => p.max_used_pct)));
    const hitLimitCount = utilPts.filter(p => p.hit_limit).length;
    const utilValue = hasCompleted
      ? `${utilAvgPct}%`
      : translateInsight(state, 'insights.quota_value.metric.utilization.value_live', { pct: utilAvgPct });
    const utilDetail = !hasCompleted
      ? translateInsight(state, 'insights.quota_value.metric.utilization.detail_live')
      : hitLimitCount > 0
        ? translateInsight(state, 'insights.quota_value.metric.utilization.detail_hit', { peak: utilPeakPct, hits: hitLimitCount })
        : translateInsight(state, 'insights.quota_value.metric.utilization.detail_settled', { peak: utilPeakPct, settled: completedPts.length });

    let rangeValue = '—';
    let rangeDetail = translateInsight(state, 'insights.quota_value.metric.range.detail_single', { cycles: avgSampleCount });
    if (item.minUsd !== null && item.maxUsd !== null && item.latestUsd !== null) {
      const hasSpread = item.pricedCompleteCount >= 2 && Math.abs(item.maxUsd - item.minUsd) >= 0.005;
      rangeValue = hasSpread
        ? `${formatUsd(item.minUsd)} – ${formatUsd(item.maxUsd)}`
        : formatUsd(item.latestUsd);
      rangeDetail = translateInsight(state, 'insights.quota_value.metric.range.detail', {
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
        rangeDetail = translateInsight(state, 'insights.quota_value.metric.range.detail', {
          latest: formatCompactTokens(latestTok),
          cycles: item.pts.length,
        });
      }
    }
    const sTakeaway = item.pricedCompleteCount >= 2
      ? translateInsight(state, 'insights.quota_value.narrative_avg', {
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
        label: translateInsight(state, 'insights.quota_value.metric.utilization.label'),
        value: utilValue,
        detail: utilDetail,
      },
      {
        id: 'recent_delta',
        label: translateInsight(state, 'insights.quota_value.metric.delta.label'),
        value: item.deltaPct !== null ? `${item.deltaPct > 0 ? '+' : ''}${item.deltaPct}%` : '—',
        detail: item.deltaReliable
          ? translateInsight(state, 'insights.quota_value.metric.delta.detail')
          : translateInsight(state, 'insights.quota_value.metric.delta.detail_collecting'),
      },
      {
        id: 'value_range',
        label: translateInsight(state, 'insights.quota_value.metric.range.label'),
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
      : primaryValidCycleCount > 0 || state.totalSnapshotCount > 0
        ? 'collecting'
        : 'empty';

  const previewPoint = status === 'collecting' && primary && primary.points.length === 1 ? primary.points[0]! : null;

  const narrative: string[] = [];
  let headlineValue = '—';
  let headlineUnit = '';
  let summaryLine = translateInsight(state, 'insights.quota_value.empty_summary');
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
        translateInsight(state, 'insights.quota_value.narrative_avg', {
          pool: primary.pool_display_name,
          window: formatWindowKind(state, primary.window_kind),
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
      narrative.push(translateInsight(state, 'insights.quota_value.narrative_multi_account', { accounts: observedAccounts.size }));
    }
    if (state.filterEnvId !== 'all') {
      narrative.push(translateInsight(state, 'insights.quota_value.narrative_global_env_scope'));
    }
  } else if (status === 'collecting') {
    if (previewPoint) {
      headlineValue = !previewPoint.is_partial_pricing && previewPoint.implied_full_usd !== null
        ? `~${formatUsd(previewPoint.implied_full_usd)}`
        : formatCompactTokens(previewPoint.implied_full_tokens);
      headlineUnit = `${previewPoint.pool_display_name} · ${formatWindowKind(state, previewPoint.window_kind)}`;
      summaryLine = translateInsight(state, 'insights.quota_value.preview_summary', {
        pool: previewPoint.pool_display_name,
        usedPct: previewPoint.max_used_pct,
      });
    } else {
      headlineValue = `${primaryValidCycleCount} / 2`;
      headlineUnit = translateInsight(state, 'insights.quota_value.cycles_unit');
      summaryLine = state.filteredLowSampleCount > 0
        ? translateInsight(state, 'insights.quota_value.collecting_filtered_summary', {
            filtered: state.filteredLowSampleCount,
            minPct: QUOTA_VALUE_MIN_USED_PCT,
          })
        : translateInsight(state, 'insights.quota_value.collecting_summary', { count: primaryValidCycleCount });
    }
    badge = translateInsight(state, 'insights.quota_value.badge_calibrating', { count: primaryValidCycleCount });
    narrative.push(translateInsight(state, 'insights.quota_value.collecting_detail', { minPct: QUOTA_VALUE_MIN_USED_PCT }));
    metrics = [
      {
        id: 'sampling_progress',
        label: translateInsight(state, 'insights.quota_value.metric.progress.label'),
        value: `${primaryValidCycleCount} / 2`,
        detail: translateInsight(state, 'insights.quota_value.metric.progress.detail'),
      },
      {
        id: 'threshold',
        label: translateInsight(state, 'insights.quota_value.metric.threshold.label'),
        value: `≥${QUOTA_VALUE_MIN_USED_PCT}%`,
        detail: state.filteredLowSampleCount > 0
          ? translateInsight(state, 'insights.quota_value.metric.threshold.detail_filtered', { filtered: state.filteredLowSampleCount })
          : translateInsight(state, 'insights.quota_value.metric.threshold.detail'),
      },
      {
        id: 'observed_pools',
        label: translateInsight(state, 'insights.quota_value.metric.observed_pools.label'),
        value: `${series.length}`,
        detail: translateInsight(state, 'insights.quota_value.metric.observed_pools.detail'),
      },
    ];
  } else {
    headlineValue = '0 / 2';
    headlineUnit = translateInsight(state, 'insights.quota_value.cycles_unit');
    narrative.push(translateInsight(state, 'insights.quota_value.empty_detail', { minPct: QUOTA_VALUE_MIN_USED_PCT }));
    metrics = [
      {
        id: 'sampling_progress',
        label: translateInsight(state, 'insights.quota_value.metric.progress.label'),
        value: '0 / 2',
        detail: translateInsight(state, 'insights.quota_value.metric.progress.detail'),
      },
      {
        id: 'threshold',
        label: translateInsight(state, 'insights.quota_value.metric.threshold.label'),
        value: `≥${QUOTA_VALUE_MIN_USED_PCT}%`,
        detail: translateInsight(state, 'insights.quota_value.metric.threshold.detail'),
      },
      {
        id: 'observed_pools',
        label: translateInsight(state, 'insights.quota_value.metric.observed_pools.label'),
        value: '0',
        detail: translateInsight(state, 'insights.quota_value.metric.observed_pools.detail'),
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
        ? translateInsight(state, 'insights.quota_value.takeaway.avg.title')
        : translateInsight(state, 'insights.quota_value.takeaway.collecting.title'),
      detail: narrative[0],
    });
  }
  if (narrative[1]) {
    insights.push({
      id: 'secondary_note',
      kind: 'benchmark',
      title: primary?.high_cache_dip_note
        ? translateInsight(state, 'insights.quota_value.takeaway.high_cache.title')
        : translateInsight(state, 'insights.quota_value.takeaway.multi_account.title'),
      detail: narrative[1],
    });
  }

  return {
    id: 'quota_value',
    title: translateInsight(state, 'insights.card.quota_value.title'),
    subtitle: translateInsight(state, 'insights.card.quota_value.subtitle'),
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
      total_snapshot_count: state.totalSnapshotCount,
      filtered_low_sample_count: state.filteredLowSampleCount,
      min_used_pct_threshold: QUOTA_VALUE_MIN_USED_PCT,
      scope_mode: 'account_global',
      scope_ignores_env_filter: state.filterEnvId !== 'all',
      multi_account_isolated: multiAccountIsolated,
      observed_account_count: observedAccounts.size,
      preview_point: previewPoint,
      series,
      series_summaries: seriesSummaries,
    },
  };
}
