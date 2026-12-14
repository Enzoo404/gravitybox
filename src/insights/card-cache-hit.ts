import {
  CACHE_BUCKET_MIN_REQUESTS,
  CACHE_HIT_TARGET_PCT,
  CACHE_MODEL_MIN_REQUESTS,
} from './constants.js';
import {
  allocateClosedCacheBreakdownTenths,
  buildShortModelName,
  downsampleSparkline,
  formatCompactTokens,
  formatUsd,
  round1,
  round2,
} from './helpers-format.js';
import { sanitizePublicModelId } from './helpers-sanitize.js';
import {
  translateInsight,
  type InsightsAccumulatorState,
  type OrderedSessionAnalytics,
} from './accumulator-state.js';
import type {
  CacheHitBucket,
  CacheHitCardData,
  CacheHitModelEntry,
  InsightCard,
  InsightMetricPill,
  InsightTakeaway,
  PromptSizeBucket,
} from './types.js';

export function buildCacheHitCard(
  state: InsightsAccumulatorState,
  sessionAnalytics: OrderedSessionAnalytics,
): InsightCard<CacheHitCardData> {
  const totalPrompt = state.totalInputTokens + state.totalCachedTokens + state.totalCacheWriteTokens;
  const overallHit = totalPrompt > 0 ? round1((state.totalCachedTokens / totalPrompt) * 100) : 0;
  const highHitPct = state.promptRequests > 0 ? round1((state.highCacheHitRequests / state.promptRequests) * 100) : 0;

  const overallClosed = allocateClosedCacheBreakdownTenths(
    state.totalCachedTokens,
    state.totalCacheWriteTokens,
    state.totalInputTokens,
    totalPrompt,
  );
  const cachedSharePct = overallClosed.cachedPct;
  const writeSharePct = overallClosed.writePct;
  const uncachedSharePct = overallClosed.uncachedPct;

  const buckets: CacheHitBucket[] = [...state.cacheBuckets.entries()]
    .filter(([, b]) => b.prompt > 0)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([key, b]) => ({
      key,
      label: b.label,
      hit_rate_pct: round1((b.cached / b.prompt) * 100),
      cached_tokens: b.cached,
      cache_write_tokens: b.cacheWrite,
      uncached_input_tokens: b.uncachedInput,
      prompt_tokens: b.prompt,
      requests: b.requests,
      low_sample: b.promptRequests < CACHE_BUCKET_MIN_REQUESTS,
    }));

  // D17 + D21: Select bestCacheModel across ALL eligible models BEFORE slicing to top 6, then ensure winner stays in list
  const allCacheModels: Array<{ entry: CacheHitModelEntry; rawHitRate: number }> = [...state.modelTotals.entries()]
    .filter(([, s]) => s.prompt > 0)
    .map(([model, s]) => {
      const displayName = state.reportModelLabelResolver(model);
      const closed = allocateClosedCacheBreakdownTenths(s.cached, s.cacheWrite, s.uncachedInput, s.prompt);
      return {
        rawHitRate: s.cached / s.prompt,
        entry: {
          model: sanitizePublicModelId(model),
          display_name: displayName,
          short_name: buildShortModelName(displayName),
          hit_rate_pct: closed.cachedPct,
          write_share_pct: closed.writePct,
          uncached_share_pct: closed.uncachedPct,
          cached_tokens: s.cached,
          cache_write_tokens: s.cacheWrite,
          uncached_input_tokens: s.uncachedInput,
          prompt_tokens: s.prompt,
          requests: s.requests,
          read_to_write_ratio: s.cacheWrite > 0 ? round1(s.cached / s.cacheWrite) : null,
          low_sample: s.promptRequests < CACHE_MODEL_MIN_REQUESTS,
        },
      };
    });

  const eligibleAll = allCacheModels.filter(m => !m.entry.low_sample);
  const eligibleModels = eligibleAll;
  const bestCacheModel = eligibleAll.length > 0
    ? [...eligibleAll].sort((a, b) => b.rawHitRate - a.rawHitRate || b.entry.prompt_tokens - a.entry.prompt_tokens || a.entry.model.localeCompare(b.entry.model))[0]!.entry
    : null;

  const topByPrompt = [...allCacheModels]
    .sort((a, b) => b.entry.prompt_tokens - a.entry.prompt_tokens || b.entry.requests - a.entry.requests || a.entry.model.localeCompare(b.entry.model))
    .slice(0, 6)
    .map(x => x.entry);
  if (bestCacheModel && !topByPrompt.some(m => m.model === bestCacheModel.model)) {
    if (topByPrompt.length >= 6) {
      topByPrompt[topByPrompt.length - 1] = bestCacheModel;
    } else {
      topByPrompt.push(bestCacheModel);
    }
  }
  const byModel: CacheHitModelEntry[] = topByPrompt;

  // Monotonic context leverage (no 100% -> 99x cliff, no 0% -> 1x lie)
  const uncachedPrompt = Math.max(0, totalPrompt - state.totalCachedTokens);
  let contextLeverage: number | null = null;
  if (totalPrompt > 0 && state.totalCachedTokens > 0) {
    contextLeverage = uncachedPrompt <= 0
      ? 50
      : Math.min(50, round1(totalPrompt / uncachedPrompt));
  }
  const cacheWriteReuseRatio = state.totalCacheWriteTokens > 0
    ? round1(state.totalCachedTokens / state.totalCacheWriteTokens)
    : null;

  const promptSizeOrder: PromptSizeBucket['id'][] = ['le_32k', '32k_100k', '100k_200k', 'gt_200k'];
  const promptSizeBuckets: PromptSizeBucket[] = promptSizeOrder.map(id => {
    const row = state.promptSizeCounts[id];
    return {
      id,
      requests: row.requests,
      share_pct: state.promptRequests > 0 ? round1((row.requests / state.promptRequests) * 100) : 0,
      tokens: row.tokens,
      cached_tokens: row.cachedTokens,
      hit_rate_pct: row.tokens > 0 ? round1((row.cachedTokens / row.tokens) * 100) : null,
    };
  });
  const gt200kRequestPct = state.promptRequests > 0
    ? round1((state.promptSizeCounts.gt_200k.requests / state.promptRequests) * 100)
    : 0;
  const promptToOutputRatio = state.totalOutputTokens > 0 && totalPrompt > 0
    ? round1(totalPrompt / state.totalOutputTokens)
    : null;
  const avgPromptTokens = state.promptRequests > 0 ? Math.round(totalPrompt / state.promptRequests) : 0;

  const narrative: string[] = [];
  if (totalPrompt > 0) {
    narrative.push(
      translateInsight(state, 'insights.cache_hit.narrative_overall', {
        rate: overallHit,
        highPct: highHitPct,
        cached: formatCompactTokens(state.totalCachedTokens),
      }),
    );
    if (cacheWriteReuseRatio !== null) {
      narrative.push(
        translateInsight(state, 'insights.cache_hit.narrative_write_roi', {
          ratio: cacheWriteReuseRatio >= 99 ? '99+' : String(cacheWriteReuseRatio),
          written: formatCompactTokens(state.totalCacheWriteTokens),
        }),
      );
    } else if (bestCacheModel && !bestCacheModel.low_sample && eligibleModels.length >= 2) {
      narrative.push(
        translateInsight(state, 'insights.cache_hit.narrative_best_model', {
          model: bestCacheModel.display_name,
          rate: bestCacheModel.hit_rate_pct,
        }),
      );
    }
  } else {
    narrative.push(translateInsight(state, 'insights.common.no_data'));
  }

  const badge = totalPrompt > 0
    ? (overallHit >= CACHE_HIT_TARGET_PCT
        ? translateInsight(state, 'insights.cache_hit.badge_high')
        : overallHit >= 50
          ? translateInsight(state, 'insights.cache_hit.badge_moderate')
          : translateInsight(state, 'insights.cache_hit.badge_cold'))
    : translateInsight(state, 'insights.common.no_data_short');

  const leverageDisplay = contextLeverage === null
    ? '—'
    : contextLeverage >= 50
      ? '50×+'
      : `${contextLeverage}×`;
  const writeRoiDisplay = cacheWriteReuseRatio === null
    ? '—'
    : cacheWriteReuseRatio >= 99
      ? '99×+'
      : `${cacheWriteReuseRatio}×`;

  const metrics: InsightMetricPill[] = [
    {
      id: 'high_reuse_share',
      label: sessionAnalytics.warmHitRatePct !== null
        ? translateInsight(state, 'insights.cache_hit.metric.warm_hit.label')
        : translateInsight(state, 'insights.cache_hit.metric.high_hit.label'),
      value: sessionAnalytics.warmHitRatePct !== null
        ? `${sessionAnalytics.warmHitRatePct}%`
        : (totalPrompt > 0 ? `${highHitPct}%` : '—'),
      detail: sessionAnalytics.warmHitRatePct !== null
        ? translateInsight(state, 'insights.cache_hit.metric.warm_hit.detail', { highPct: highHitPct, coldPct: sessionAnalytics.coldStartRequestPct })
        : translateInsight(state, 'insights.cache_hit.metric.high_hit.detail', { target: CACHE_HIT_TARGET_PCT }),
    },
    cacheWriteReuseRatio !== null
      ? {
          id: 'write_roi',
          label: translateInsight(state, 'insights.cache_hit.metric.write_roi.label'),
          value: writeRoiDisplay,
          detail: state.totalCacheWritePremiumUsd > 0.01
            ? translateInsight(state, 'insights.cache_hit.metric.write_roi.detail_premium', {
                written: formatCompactTokens(state.totalCacheWriteTokens),
                premium: formatUsd(state.totalCacheWritePremiumUsd),
              })
            : translateInsight(state, 'insights.cache_hit.metric.write_roi.detail', {
                written: formatCompactTokens(state.totalCacheWriteTokens),
              }),
        }
      : {
          id: 'context_leverage',
          label: translateInsight(state, 'insights.cache_hit.metric.leverage.label'),
          value: leverageDisplay,
          detail: contextLeverage !== null
            ? translateInsight(state, 'insights.cache_hit.metric.leverage.detail', { leverage: leverageDisplay })
            : translateInsight(state, 'insights.cache_hit.metric.leverage.detail_none'),
        },
    {
      id: 'top_cache_model',
      label: translateInsight(state, 'insights.cache_hit.metric.best_model.label'),
      value: bestCacheModel ? `${bestCacheModel.hit_rate_pct}%` : '—',
      detail: bestCacheModel
        ? `${bestCacheModel.display_name} · ${bestCacheModel.requests}`
        : (byModel.length > 0
            ? translateInsight(state, 'insights.cache_hit.metric.best_model.low_sample_waiting', { min: CACHE_MODEL_MIN_REQUESTS })
            : '—'),
    },
  ];

  const insights: InsightTakeaway[] = [];
  if (narrative[0]) {
    insights.push({
      id: 'key_takeaway',
      kind: 'highlight',
      title: overallHit >= CACHE_HIT_TARGET_PCT
        ? translateInsight(state, 'insights.cache_hit.takeaway.healthy.title')
        : translateInsight(state, 'insights.cache_hit.takeaway.overview.title'),
      detail: narrative[0],
    });
  }
  if (narrative[1]) {
    insights.push({
      id: 'secondary_finding',
      kind: 'benchmark',
      title: cacheWriteReuseRatio !== null
        ? translateInsight(state, 'insights.cache_hit.takeaway.write_roi.title')
        : translateInsight(state, 'insights.cache_hit.takeaway.best_model.title'),
      detail: narrative[1],
    });
  }

  const subTakeaways: Record<string, string> = {};
  if (totalPrompt > 0) {
    if (narrative[0]) subTakeaways.stability_trend = narrative[0];
    if (bestCacheModel && eligibleModels.length >= 2) {
      subTakeaways.model_compare = translateInsight(state, 'insights.cache_hit.sub_takeaway.model_compare', {
        bestModel: bestCacheModel.display_name,
        bestRate: bestCacheModel.hit_rate_pct,
        overallRate: overallHit,
      });
    } else if (bestCacheModel) {
      subTakeaways.model_compare = translateInsight(state, 'insights.cache_hit.sub_takeaway.model_compare_single', {
        bestModel: bestCacheModel.display_name,
        bestRate: bestCacheModel.hit_rate_pct,
      });
    } else if (byModel.length > 0) {
      subTakeaways.model_compare = translateInsight(state, 'insights.cache_hit.sub_takeaway.model_compare_low_sample', {
        min: CACHE_MODEL_MIN_REQUESTS,
      });
    }
    const longBuckets = promptSizeBuckets.filter(b => b.id === '100k_200k' || b.id === 'gt_200k');
    const longReqs = longBuckets.reduce((s, b) => s + b.requests, 0);
    const longToks = longBuckets.reduce((s, b) => s + b.tokens, 0);
    const longCached = longBuckets.reduce((s, b) => s + b.cached_tokens, 0);
    const psTierLabel: Record<PromptSizeBucket['id'], string> = {
      le_32k: '≤32K',
      '32k_100k': '32–100K',
      '100k_200k': '100–200K',
      gt_200k: '>200K',
    };
    if (longReqs > 0 && longToks > 0 && state.promptRequests > 0) {
      subTakeaways.prompt_size = translateInsight(state, 'insights.cache_hit.sub_takeaway.prompt_size_long', {
        longShare: round1((longReqs / state.promptRequests) * 100),
        longRate: round1((longCached / longToks) * 100),
      });
    } else {
      const topBucket = [...promptSizeBuckets]
        .filter(b => b.requests > 0 && b.hit_rate_pct !== null)
        .sort((a, b) => b.requests - a.requests)[0];
      if (topBucket && topBucket.hit_rate_pct !== null) {
        subTakeaways.prompt_size = translateInsight(state, 'insights.cache_hit.sub_takeaway.prompt_size_top', {
          tier: psTierLabel[topBucket.id],
          share: topBucket.share_pct,
          rate: topBucket.hit_rate_pct,
        });
      }
    }
  }

  return {
    id: 'cache_hit',
    title: translateInsight(state, 'insights.card.cache_hit.title'),
    subtitle: translateInsight(state, 'insights.card.cache_hit.subtitle'),
    headline_value: totalPrompt > 0 ? `${overallHit}%` : '—',
    headline_unit: totalPrompt > 0
      ? translateInsight(state, 'insights.cache_hit.cached_unit', { cached: formatCompactTokens(state.totalCachedTokens) })
      : '',
    summary_line: totalPrompt > 0
      ? translateInsight(state, 'insights.cache_hit.summary', { highPct: highHitPct })
      : translateInsight(state, 'insights.common.no_data'),
    badge,
    metrics,
    insights,
    ...(Object.keys(subTakeaways).length > 0 ? { sub_takeaways: subTakeaways } : {}),
    sparkline: downsampleSparkline(buckets.map(b => b.hit_rate_pct)),
    narrative,
    has_data: totalPrompt > 0,
    data: {
      overall_hit_rate_pct: overallHit,
      target_hit_rate_pct: CACHE_HIT_TARGET_PCT,
      high_hit_request_pct: highHitPct,
      warm_hit_rate_pct: sessionAnalytics.warmHitRatePct,
      cold_start_request_pct: sessionAnalytics.coldStartRequestPct,
      ttl_expiry_events: sessionAnalytics.ttlExpiryEvents,
      total_cached_tokens: state.totalCachedTokens,
      total_prompt_tokens: totalPrompt,
      total_cache_write_tokens: state.totalCacheWriteTokens,
      total_uncached_input_tokens: state.totalInputTokens,
      cached_share_pct: cachedSharePct,
      write_share_pct: writeSharePct,
      uncached_share_pct: uncachedSharePct,
      cache_write_reuse_ratio: cacheWriteReuseRatio,
      context_leverage: contextLeverage,
      cache_write_premium_usd: round2(state.totalCacheWritePremiumUsd),
      prompt_to_output_ratio: promptToOutputRatio,
      avg_prompt_tokens: avgPromptTokens,
      gt_200k_request_pct: gt200kRequestPct,
      prompt_size_buckets: promptSizeBuckets,
      buckets,
      by_model: byModel,
    },
  };
}
