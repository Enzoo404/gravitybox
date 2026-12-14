import {
  allocateClosedCents,
  buildShortModelName,
  downsampleSparkline,
  formatCompactTokens,
  formatUsd,
  round1,
  round2,
} from './helpers-format.js';
import { sanitizePublicModelId } from './helpers-sanitize.js';
import {
  translateAppInsight,
  translateInsight,
  type InsightsAccumulatorState,
} from './accumulator-state.js';
import type {
  ComputeCostBreakdown,
  ComputeModelCostEntry,
  ComputeValueBucket,
  ComputeValueCardData,
  InsightCard,
  InsightMetricPill,
  InsightTakeaway,
} from './types.js';

export function buildComputeValueCard(state: InsightsAccumulatorState): InsightCard<ComputeValueCardData> {
  const pricingCoverage: ComputeValueCardData['pricing_coverage'] =
    state.totalRequests === 0
      ? 'empty'
      : state.pricedRequests === 0
        ? 'unpriced'
        : state.unpricedRequests > 0
          ? 'partial'
          : 'full';

  // A03.1 & A03.2 & D10: 统一使用普通输入同价基线（usd + readSaved - writePremium）、有符号净影响及整数分最大余数闭合，
  // 严格保证每桶与总计满足 net + saved === gross 且分桶之和 === 总计；全未计价桶标 pricing_status='unpriced'、save_pct=null。
  const sortedComputeRows = [...state.computeBuckets.values()].sort((a, b) => a.key.localeCompare(b.key));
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

  const totalPositiveSavedRaw = state.totalCacheReadSavedUsd + state.totalCacheWriteSavedUsd;
  const totalNegativePremRaw = state.totalCacheReadPremiumUsd + state.totalCacheWritePremiumUsd;
  const totalNetSavedRaw = totalPositiveSavedRaw - totalNegativePremRaw;
  const totalGrossRaw = Math.max(0, state.totalUsd + totalNetSavedRaw);
  const totalNetCents = Math.round(state.totalUsd * 100);
  const totalReadSavedCents = Math.max(0, Math.round(totalPositiveSavedRaw * 100));
  const totalReadSavedOnlyCents = Math.max(0, Math.round(state.totalCacheReadSavedUsd * 100));
  const totalReadPremiumCents = Math.max(0, Math.round(state.totalCacheReadPremiumUsd * 100));
  const totalWriteSavedCents = Math.max(0, Math.round(state.totalCacheWriteSavedUsd * 100));
  const strictWritePremCents = Math.max(0, Math.round(state.totalCacheWritePremiumUsd * 100));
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
    state.totalUsd > 0 && totalNetSavedRaw > 0
      ? Math.min(99, round1(totalGrossRaw / state.totalUsd))
      : null;

  const totalUsd = fromCents(totalNetCents);
  const totalSaved = fromCents(totalSavedCents);
  const totalGross = fromCents(totalGrossCents);
  const pricedTokenPct = state.totalTokens > 0 ? round1((state.pricedTokens / state.totalTokens) * 100) : 0;
  const effectiveUsdPer1M = state.pricedTokens > 0 && state.pricedRequests > 0
    ? round2(state.totalUsd / (state.pricedTokens / 1_000_000))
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
  const rawBreakdownSum = state.totalOutputUsd + state.totalInputUsd + state.totalCacheWriteUsd + state.totalCacheReadUsd;
  const targetPartCents = Math.abs(rawBreakdownSum - state.totalUsd) < 1e-6
    ? totalNetCents
    : Math.max(0, Math.round(rawBreakdownSum * 100));
  const partCents = allocateClosedCents(
    [
      { key: '1_output', rawUsd: state.totalOutputUsd },
      { key: '2_input', rawUsd: state.totalInputUsd },
      { key: '3_cache_write', rawUsd: state.totalCacheWriteUsd },
      { key: '4_cache_read', rawUsd: state.totalCacheReadUsd },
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
    has_breakdown: state.hasAnyCostBreakdown,
  };

  const byModelCost: ComputeModelCostEntry[] = [...state.modelTotals.entries()]
    .filter(([, s]) => s.usd > 0 || s.pricedTokens > 0)
    .map(([model, s]) => {
      const displayName = state.reportModelLabelResolver(model);
      return {
        model: sanitizePublicModelId(model),
        display_name: displayName,
        short_name: buildShortModelName(displayName),
        usd: s.usd > 0 && s.usd < 0.005 ? Math.round(s.usd * 10000) / 10000 : round2(s.usd),
        usd_share_pct: state.totalUsd > 0 ? round1((s.usd / state.totalUsd) * 100) : 0,
        token_share_pct: state.totalTokens > 0 ? round1((s.tokens / state.totalTokens) * 100) : 0,
        effective_usd_per_1m: s.pricedTokens > 0 ? round2(s.usd / (s.pricedTokens / 1_000_000)) : null,
        cache_hit_pct: s.prompt > 0 ? round1((s.cached / s.prompt) * 100) : 0,
      };
    })
    .sort((a, b) => b.usd - a.usd || b.token_share_pct - a.token_share_pct || a.model.localeCompare(b.model))
    .slice(0, 5);

  const accountTypeShare =
    state.consumerTokens > 0 && state.enterpriseVertexTokens > 0
      ? {
          consumer_tokens: state.consumerTokens,
          enterprise_vertex_tokens: state.enterpriseVertexTokens,
          consumer_usd: round2(state.consumerUsd),
          enterprise_vertex_usd: round2(state.enterpriseVertexUsd),
        }
      : undefined;

  const narrative: string[] = [];
  if (pricingCoverage === 'unpriced') {
    narrative.push(
      translateInsight(state, 'insights.compute_value.narrative_unpriced', {
        requests: state.totalRequests.toLocaleString('en-US'),
        tokens: formatCompactTokens(state.totalTokens),
      }),
    );
  } else if (state.totalRequests > 0) {
    // E07: Distinguish positive savings, net write premium (<0), and flat (=0) to avoid double-negative copy
    if (totalSaved > 0) {
      narrative.push(
        translateInsight(state, 'insights.compute_value.narrative_total', {
          usd: formatUsd(totalUsd),
          saved: formatUsd(totalSaved),
          savePct: cacheSavePct,
        }),
      );
    } else if (totalSaved < 0) {
      const writeDrivenPremium = state.totalCacheWriteTokens > 0 && strictWritePremCents >= totalReadPremiumCents && strictWritePremCents > 0;
      narrative.push(
        translateInsight(
          state,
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
        translateInsight(state, 'insights.compute_value.narrative_total_plain', {
          usd: formatUsd(totalUsd),
          tokens: formatCompactTokens(state.totalTokens),
        }),
      );
    }
    if (peak && peak.usd > 0) {
      narrative.push(
        translateInsight(state, 'insights.compute_value.narrative_peak', {
          label: peak.label,
          usd: formatUsd(peak.usd),
          tokens: formatCompactTokens(peak.tokens),
        }),
      );
    }
  } else {
    narrative.push(translateInsight(state, 'insights.common.no_data'));
  }

  const badge = pricingCoverage === 'unpriced'
    ? translateInsight(state, 'insights.compute_value.unpriced')
    : totalSaved > 0
      ? translateInsight(state, 'insights.compute_value.badge_saved', { pct: cacheSavePct })
      : state.totalRequests > 0
        ? formatCompactTokens(state.totalTokens)
        : translateInsight(state, 'insights.common.no_data_short');

  const metrics: InsightMetricPill[] = pricingCoverage === 'unpriced'
    ? [
        {
          id: 'unpriced_tokens',
          label: translateInsight(state, 'insights.compute_value.metric.unpriced_tokens.label'),
          value: formatCompactTokens(state.unpricedTokens),
          detail: translateInsight(state, 'insights.compute_value.metric.unpriced_tokens.detail', { count: state.unpricedModels.size }),
        },
        {
          id: 'effective_rate',
          label: translateInsight(state, 'insights.compute_value.metric.effective_rate.label'),
          value: '—',
          detail: translateInsight(state, 'insights.compute_value.unpriced'),
        },
        {
          id: 'total_calls',
          label: translateInsight(state, 'insights.compute_value.metric.calls.label'),
          value: state.totalRequests.toLocaleString('en-US'),
          detail: translateInsight(state, 'insights.compute_value.metric.calls.detail'),
        },
      ]
    : [
        {
          id: 'pre_cache_cost',
          label: translateInsight(state, 'insights.compute_value.metric.pre_cache.label'),
          value: totalGross > 0 ? formatUsd(totalGross) : '—',
          detail: state.totalRequests > 0
            ? (pricingCoverage === 'partial'
                ? translateInsight(state, 'insights.compute_value.metric.pre_cache.detail_partial', { pct: pricedTokenPct })
                : translateInsight(state, 'insights.compute_value.metric.pre_cache.detail', { tokens: formatCompactTokens(state.totalTokens) }))
            : '—',
        },
        {
          id: 'cache_cut',
          label: translateInsight(state, 'insights.compute_value.metric.cache_cut.label'),
          value: totalSaved > 0 ? `${cacheSavePct}%` : '—',
          detail: compressionRatio && compressionRatio >= 1.2
            ? translateInsight(state, 'insights.compute_value.metric.cache_cut.detail_ratio', { ratio: compressionRatio })
            : translateInsight(state, 'insights.compute_value.metric.cache_cut.detail'),
        },
        {
          id: 'peak_period',
          label: translateInsight(state, 'insights.compute_value.metric.peak.label'),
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
        ? translateInsight(state, 'insights.compute_value.takeaway.unpriced.title')
        : totalSaved > 0
          ? translateInsight(state, 'insights.compute_value.takeaway.saved.title', { pct: cacheSavePct })
          : translateInsight(state, 'insights.compute_value.takeaway.spend.title'),
      detail: narrative[0],
    });
  }
  if (narrative[1]) {
    insights.push({
      id: 'peak_window',
      kind: 'benchmark',
      title: translateInsight(state, 'insights.compute_value.takeaway.peak.title'),
      detail: narrative[1],
    });
  }

  const headlineValue = pricingCoverage === 'empty'
    ? '—'
    : pricingCoverage === 'unpriced'
      ? translateInsight(state, 'insights.compute_value.unpriced')
      : formatUsd(totalUsd);
  const headlineUnit = pricingCoverage !== 'unpriced' && totalSaved > 0
    ? translateInsight(state, 'insights.compute_value.saved_unit', { saved: formatUsd(totalSaved) })
    : '';
  const summaryLine = pricingCoverage === 'empty'
    ? translateInsight(state, 'insights.common.no_data')
    : pricingCoverage === 'unpriced'
      ? translateInsight(state, 'insights.compute_value.summary_unpriced', { count: state.unpricedModels.size })
      : totalSaved > 0
        ? (compressionRatio && compressionRatio >= 1.2
            ? translateInsight(state, 'insights.compute_value.summary_ratio', { gross: formatUsd(totalGross), ratio: compressionRatio })
            : translateInsight(state, 'insights.compute_value.summary_saved', { saved: formatUsd(totalSaved), pct: cacheSavePct }))
        : translateInsight(state, 'insights.compute_value.summary_plain', { tokens: formatCompactTokens(state.totalTokens) });

  const subTakeaways: Record<string, string> = {};
  if (narrative[0]) {
    subTakeaways.bill_compare = narrative[0];
  }
  if (pricingCoverage !== 'unpriced' && pricingCoverage !== 'empty' && totalGross > 0) {
    if (totalSaved > 0) {
      subTakeaways.save_rate = translateInsight(state, 'insights.compute_value.sub_takeaway.save_rate', {
        gross: formatUsd(totalGross),
        net: formatUsd(totalUsd),
        savePct: cacheSavePct,
      });
    } else if (totalSaved < 0) {
      subTakeaways.save_rate = translateInsight(state, 'insights.compute_value.sub_takeaway.save_rate_premium', {
        gross: formatUsd(totalGross),
        net: formatUsd(totalUsd),
        premiumPct: Math.abs(cacheSavePct),
      });
    } else {
      subTakeaways.save_rate = translateInsight(state, 'insights.compute_value.sub_takeaway.save_rate_flat', {
        gross: formatUsd(totalGross),
        net: formatUsd(totalUsd),
      });
    }
  }
  if (costBreakdown.has_breakdown) {
    const parts = [
      { label: translateAppInsight(state, 'insights.ui.micro.output_tokens'), usd: costBreakdown.output_usd },
      { label: translateAppInsight(state, 'insights.ui.micro.uncached_input'), usd: costBreakdown.input_usd },
      { label: translateAppInsight(state, 'insights.ui.micro.cache_write'), usd: costBreakdown.cache_write_usd },
      { label: translateAppInsight(state, 'insights.ui.micro.cached_read'), usd: costBreakdown.cache_read_usd },
    ];
    const sumPartUsd = parts.reduce((s, x) => s + Math.max(0, x.usd), 0);
    const topPart = [...parts].sort((a, b) => b.usd - a.usd)[0];
    if (topPart && sumPartUsd > 0 && topPart.usd > 0) {
      subTakeaways.cost_breakdown = translateInsight(state, 'insights.compute_value.sub_takeaway.cost_breakdown', {
        topPart: topPart.label,
        topPct: round1((topPart.usd / sumPartUsd) * 100),
        topUsd: formatUsd(topPart.usd),
      });
    }
  }

  return {
    id: 'compute_value',
    title: translateInsight(state, 'insights.card.compute_value.title'),
    subtitle: translateInsight(state, 'insights.card.compute_value.subtitle'),
    headline_value: headlineValue,
    headline_unit: headlineUnit,
    summary_line: summaryLine,
    badge,
    metrics,
    insights,
    ...(Object.keys(subTakeaways).length > 0 ? { sub_takeaways: subTakeaways } : {}),
    sparkline: pricingCoverage === 'unpriced' ? [] : downsampleSparkline(buckets.map(b => b.usd)),
    narrative,
    has_data: state.totalRequests > 0,
    data: {
      granularity: state.granularity,
      total_usd: totalUsd,
      total_cache_saved_usd: totalSaved,
      total_gross_usd: totalGross,
      cache_save_pct: cacheSavePct,
      compression_ratio: compressionRatio,
      effective_usd_per_1m: effectiveUsdPer1M,
      priced_token_pct: pricedTokenPct,
      unpriced_tokens: state.unpricedTokens,
      priced_requests: state.pricedRequests,
      unpriced_requests: state.unpricedRequests,
      unpriced_model_count: state.unpricedModels.size,
      pricing_coverage: pricingCoverage,
      cost_breakdown: costBreakdown,
      ...(accountTypeShare ? { account_type_share: accountTypeShare } : {}),
      by_model_cost: byModelCost,
      peak_bucket: peak,
      buckets,
    },
  };
}
