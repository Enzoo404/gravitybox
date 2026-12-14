import { MODEL_MIX_TREND_SERIES_LIMIT } from './constants.js';
import {
  allocateClosedSharesTenths,
  buildShortModelName,
  downsampleSparkline,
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
  EffortShareEntry,
  InsightCard,
  InsightMetricPill,
  InsightTakeaway,
  ModelAffinityArchetype,
  ModelEffortProfile,
  ModelEffortShareRow,
  ModelMixCardData,
  ModelMixEntry,
  ModelMixTrendBucket,
  ModelPrimaryShift,
  ModelRoleId,
} from './types.js';

export function buildModelMixCard(
  state: InsightsAccumulatorState,
  sessionAnalytics: OrderedSessionAnalytics,
): InsightCard<ModelMixCardData> {
  const rawEntries = [...state.modelTotals.entries()]
    .sort((a, b) => b[1].tokens - a[1].tokens || b[1].requests - a[1].requests || a[0].localeCompare(b[0]));

  const avgGlobalTurns = sessionAnalytics.trackedSessions > 0
    ? state.trackedRequestsCount / sessionAnalytics.trackedSessions
    : 0;

  const entries: ModelMixEntry[] = rawEntries.map(([model, stats], idx) => {
    const displayName = state.reportModelLabelResolver(model);
    const shortName = buildShortModelName(displayName);
    const sharePct = state.totalTokens > 0 ? round1((stats.tokens / state.totalTokens) * 100) : 0;
    const reqSharePct = state.totalRequests > 0 ? (stats.requests / state.totalRequests) * 100 : 0;
    const tagged = stats.effortDeep + stats.effortMedium + stats.effortLight;
    const deepThinkingSharePct = tagged > 0 && stats.requests > 0
      ? round1((stats.effortDeep / stats.requests) * 100)
      : null;
    const effortProfile: ModelEffortProfile = stats.requests > 0
      ? (() => {
          const closed = allocateClosedSharesTenths([
            { key: 'deep', value: stats.effortDeep },
            { key: 'medium', value: stats.effortMedium },
            { key: 'light', value: stats.effortLight },
            { key: 'untagged', value: stats.effortUntagged },
          ]);
          return {
            deep_pct: closed.deep ?? 0,
            medium_pct: closed.medium ?? 0,
            light_pct: closed.light ?? 0,
            untagged_pct: closed.untagged ?? 0,
          };
        })()
      : { deep_pct: 0, medium_pct: 0, light_pct: 0, untagged_pct: 0 };

    const modelStat = sessionAnalytics.modelSessionStats.get(model);
    const modelSessionCount = modelStat?.sessions ?? 0;
    const avgSessionTurns = modelSessionCount > 0
      ? round1(modelStat!.turnsSum / modelSessionCount)
      : 0;

    let roleId: ModelRoleId = 'balanced';
    if (state.sshTokens > 0 && stats.tokens > 0 && stats.sshTokens / stats.tokens >= 0.5) {
      roleId = 'remote_specialist';
    } else if (deepThinkingSharePct !== null && tagged / Math.max(1, stats.requests) >= 0.3 && deepThinkingSharePct >= 50) {
      roleId = 'deep_reasoner';
    } else if (avgSessionTurns >= 12 || (avgGlobalTurns > 0 && avgSessionTurns >= avgGlobalTurns * 1.35 && avgSessionTurns >= 8)) {
      roleId = 'long_thread_partner';
    } else if (reqSharePct - sharePct >= 10 || (modelSessionCount >= 3 && avgSessionTurns <= 4)) {
      roleId = 'quick_responder';
    } else if (idx === 0) {
      roleId = 'primary_workhorse';
    }

    const modelPricingStatus: 'full' | 'partial' | 'unpriced' =
      stats.pricedRequests === 0
        ? 'unpriced'
        : stats.pricedRequests < stats.requests
          ? 'partial'
          : 'full';
    const modelPricedTokenPct = stats.tokens > 0 ? round1((stats.pricedTokens / stats.tokens) * 100) : 0;

    return {
      model: sanitizePublicModelId(model),
      display_name: displayName,
      short_name: shortName,
      tokens: stats.tokens,
      requests: stats.requests,
      usd: round2(stats.usd),
      pricing_status: modelPricingStatus,
      priced_token_pct: modelPricedTokenPct,
      share_pct: sharePct,
      role_id: roleId,
      role_label: translateInsight(state, `insights.model_mix.role.${roleId}`),
      avg_tokens_per_call: stats.requests > 0 ? Math.round(stats.tokens / stats.requests) : 0,
      avg_output_tokens: stats.requests > 0 ? Math.round(stats.outputTokens / stats.requests) : 0,
      avg_session_turns: avgSessionTurns,
      deep_thinking_share_pct: deepThinkingSharePct,
      effort_profile: effortProfile,
    };
  });

  const topModels = entries.slice(0, 8);
  const trendRawModels = rawEntries.slice(0, MODEL_MIX_TREND_SERIES_LIMIT).map(([m]) => m);
  const trendModels = trendRawModels.map(m => sanitizePublicModelId(m));
  const trendRawToPublic = new Map<string, string>(trendRawModels.map((m, i) => [m, trendModels[i]!]));
  const trendSet = new Set(trendRawModels);
  let hasOtherTrendSeries = false;

  const trendBuckets: ModelMixTrendBucket[] = [...state.modelTrendBuckets.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([key, bucket]) => {
      if (bucket.total <= 0) {
        return { key, label: bucket.label, total_tokens: 0, requests: bucket.requests, is_empty: true, shares: {} };
      }
      const items: Array<{ key: string; value: number }> = [];
      let otherTokens = 0;
      for (const [m, tok] of bucket.byModel.entries()) {
        if (trendSet.has(m)) {
          items.push({ key: trendRawToPublic.get(m) ?? sanitizePublicModelId(m), value: tok });
        } else {
          otherTokens += tok;
        }
      }
      if (otherTokens > 0) {
        items.push({ key: '__other__', value: otherTokens });
      }
      const shares = allocateClosedSharesTenths(items);
      if ((shares.__other__ ?? 0) > 0) {
        hasOtherTrendSeries = true;
      }
      return { key, label: bucket.label, total_tokens: bucket.total, requests: bucket.requests, shares };
    });

  // D18: Primary model migration pivot detection based on full-model strict bucket ranking
  const findStrictLeader = (byModel: Map<string, number>): { topModel: string | null; topTokens: number; isTie: boolean } => {
    let topModel: string | null = null;
    let topTokens = 0;
    let isTie = false;
    for (const [m, tok] of byModel.entries()) {
      if (tok <= 0) continue;
      if (tok > topTokens) {
        topTokens = tok;
        topModel = m;
        isTie = false;
      } else if (tok === topTokens) {
        isTie = true;
      }
    }
    if (topTokens <= 0 || isTie) {
      return { topModel: null, topTokens, isTie };
    }
    return { topModel, topTokens, isTie: false };
  };

  let primaryShift: ModelPrimaryShift | null = null;
  let unconfirmedShift: { early: string; late: string } | null = null;
  const nonEmptyTrend = trendBuckets.filter(b => b.total_tokens > 0);
  const bucketLeaders = nonEmptyTrend.map(b => {
    const rawB = state.modelTrendBuckets.get(b.key);
    return rawB ? findStrictLeader(rawB.byModel).topModel : null;
  });
  if (nonEmptyTrend.length >= 3 && entries.length >= 2) {
    const segLen = Math.max(1, Math.floor(nonEmptyTrend.length / 3));
    const sumWindow = (slice: ModelMixTrendBucket[]) => {
      const totals = new Map<string, number>();
      let sumTok = 0;
      for (const b of slice) {
        sumTok += b.total_tokens;
        const rawB = state.modelTrendBuckets.get(b.key);
        if (!rawB) continue;
        for (const [m, tok] of rawB.byModel.entries()) {
          totals.set(m, (totals.get(m) ?? 0) + tok);
        }
      }
      const leader = findStrictLeader(totals);
      return { topModel: leader.topModel ?? '', isTie: leader.isTie, totals, sumTok };
    };
    const earlySlice = nonEmptyTrend.slice(0, segLen);
    const lateSlice = nonEmptyTrend.slice(-segLen);
    const early = sumWindow(earlySlice);
    const late = sumWindow(lateSlice);
    if (early.topModel && late.topModel && early.topModel !== late.topModel && early.sumTok > 0 && late.sumTok > 0) {
      const earlyNewShare = ((early.totals.get(late.topModel) ?? 0) / early.sumTok) * 100;
      const lateNewShare = ((late.totals.get(late.topModel) ?? 0) / late.sumTok) * 100;
      const deltaPp = round1(lateNewShare - earlyNewShare);
      const earlySliceReqs = earlySlice.reduce((s, b) => s + b.requests, 0);
      const lateSliceReqs = lateSlice.reduce((s, b) => s + b.requests, 0);
      const earlyLeadCount = bucketLeaders.slice(0, segLen).filter(m => m === early.topModel).length;
      const lateLeadCount = bucketLeaders.slice(-segLen).filter(m => m === late.topModel).length;
      // D16: Require minimum call depth (>=2 calls in both early & late phases) so 1-call sparse weeks never trigger primary_shift
      const hasSustainedMajority =
        earlySliceReqs >= 2 &&
        lateSliceReqs >= 2 &&
        earlyLeadCount * 2 > earlySlice.length &&
        lateLeadCount * 2 > lateSlice.length;
      if (deltaPp >= 10 && hasSustainedMajority) {
        // Find the start of the final contiguous run where late.topModel is the strict overall bucket leader
        let lastLeadIdx = -1;
        for (let idx = nonEmptyTrend.length - 1; idx >= 0; idx--) {
          if (bucketLeaders[idx] === late.topModel) {
            lastLeadIdx = idx;
            break;
          }
        }
        if (lastLeadIdx >= 0) {
          let pivotIdx = lastLeadIdx;
          while (pivotIdx > 0 && bucketLeaders[pivotIdx - 1] === late.topModel) {
            pivotIdx -= 1;
          }
          const pivot = nonEmptyTrend[pivotIdx]!;
          primaryShift = {
            from_model: sanitizePublicModelId(early.topModel),
            from_display_name: state.reportModelLabelResolver(early.topModel),
            to_model: sanitizePublicModelId(late.topModel),
            to_display_name: state.reportModelLabelResolver(late.topModel),
            pivot_bucket_key: pivot.key,
            pivot_bucket_label: pivot.label,
            delta_pp: deltaPp,
          };
        }
      } else if (deltaPp >= 10) {
        unconfirmedShift = {
          early: state.reportModelLabelResolver(early.topModel),
          late: state.reportModelLabelResolver(late.topModel),
        };
      }
    }
  }

  const effortBreakdown: EffortShareEntry[] = [...state.effortMap.entries()]
    .map(([effort, stats]) => ({
      effort,
      requests: stats.requests,
      tokens: stats.tokens,
      share_pct: state.totalRequests > 0 ? round1((stats.requests / state.totalRequests) * 100) : 0,
    }))
    .sort((a, b) => b.requests - a.requests || b.tokens - a.tokens || a.effort.localeCompare(b.effort));

  const taggedEffortRequestPct = state.totalRequests > 0
    ? round1((state.taggedEffortRequests / state.totalRequests) * 100)
    : 0;
  const deepThinkingSharePct = state.taggedEffortRequests > 0 && state.totalRequests > 0
    ? round1((state.deepEffortRequests / state.totalRequests) * 100)
    : null;
  const effortSummary: ModelEffortProfile = state.totalRequests > 0
    ? (() => {
        const closed = allocateClosedSharesTenths([
          { key: 'deep', value: state.deepEffortRequests },
          { key: 'medium', value: state.mediumEffortRequests },
          { key: 'light', value: state.lightEffortRequests },
          { key: 'untagged', value: Math.max(0, state.totalRequests - state.taggedEffortRequests) },
        ]);
        return {
          deep_pct: closed.deep ?? 0,
          medium_pct: closed.medium ?? 0,
          light_pct: closed.light ?? 0,
          untagged_pct: closed.untagged ?? 0,
        };
      })()
    : { deep_pct: 0, medium_pct: 0, light_pct: 0, untagged_pct: 0 };

  const modelEffortShares: ModelEffortShareRow[] = topModels.slice(0, 6).map(m => ({
    model: m.model,
    display_name: m.display_name,
    short_name: m.short_name,
    requests: m.requests,
    deep_pct: m.effort_profile.deep_pct,
    medium_pct: m.effort_profile.medium_pct,
    light_pct: m.effort_profile.light_pct,
    untagged_pct: m.effort_profile.untagged_pct,
    deep_thinking_share_pct: m.deep_thinking_share_pct,
  }));

  // Effective model count N_eff = 1 / sum(p_i^2)
  let hhi = 0;
  for (const e of entries) {
    if (state.totalTokens > 0) {
      const p = e.tokens / state.totalTokens;
      hhi += p * p;
    }
  }
  const effectiveModelCount = hhi > 0 ? round1(1 / hhi) : 0;
  const top1Share = topModels[0]?.share_pct ?? 0;
  const top2Share = round1(top1Share + (topModels[1]?.share_pct ?? 0));

  let affinityArchetype: ModelAffinityArchetype = 'primary_plus';
  if (entries.length <= 1 || top1Share >= 75) {
    affinityArchetype = primaryShift ? 'transitioning' : 'single_focus';
  } else if (primaryShift) {
    affinityArchetype = 'transitioning';
  } else if (top2Share >= 80 && (topModels[1]?.share_pct ?? 0) >= 15) {
    affinityArchetype = 'dual_core';
  } else if (effectiveModelCount >= 2.6 && top1Share < 55) {
    affinityArchetype = 'multi_router';
  }
  const affinityLabel = translateInsight(state, `insights.model_mix.affinity.${affinityArchetype}`);

  const primary = topModels[0] ?? null;
  const narrative: string[] = [];
  if (primary) {
    narrative.push(
      translateInsight(state, 'insights.model_mix.narrative_primary', {
        model: primary.display_name,
        share: primary.share_pct,
        requests: primary.requests.toLocaleString('en-US'),
      }),
    );
    if (primaryShift) {
      narrative.push(
        translateInsight(state, 'insights.model_mix.narrative_shift', {
          bucket: primaryShift.pivot_bucket_label,
          from: primaryShift.from_display_name,
          to: primaryShift.to_display_name,
          delta: primaryShift.delta_pp,
        }),
      );
    } else if (deepThinkingSharePct !== null && deepThinkingSharePct >= 15) {
      narrative.push(
        translateInsight(state, 'insights.model_mix.narrative_thinking', {
          share: deepThinkingSharePct,
        }),
      );
    } else if (sessionAnalytics.handoffPairs.length > 0 && sessionAnalytics.multiModelSessionPct >= 10) {
      const topPair = sessionAnalytics.handoffPairs[0]!;
      narrative.push(
        translateInsight(state, 'insights.model_mix.narrative_handoff', {
          pct: sessionAnalytics.multiModelSessionPct,
          from: topPair.from_display_name,
          to: topPair.to_display_name,
          count: topPair.count.toLocaleString('en-US'),
        }),
      );
    } else if (topModels.length >= 2) {
      narrative.push(
        translateInsight(state, 'insights.model_mix.narrative_runner_up', {
          count: entries.length,
          second: topModels[1]!.display_name,
          share: topModels[1]!.share_pct,
        }),
      );
    }
  } else {
    narrative.push(translateInsight(state, 'insights.common.no_data'));
  }

  const sparkline = primary
    ? downsampleSparkline(nonEmptyTrend.map(b => b.shares[primary.model] ?? 0))
    : [];

  const badge = entries.length > 0
    ? affinityLabel
    : translateInsight(state, 'insights.common.no_data_short');

  const topHandoff = sessionAnalytics.handoffPairs[0] ?? null;
  const metrics: InsightMetricPill[] = [
    {
      id: 'active_models',
      label: translateInsight(state, 'insights.model_mix.metric.models.label'),
      value: entries.length > 0 ? `${entries.length}` : '—',
      detail: state.totalRequests > 0
        ? translateInsight(state, 'insights.model_mix.metric.models.detail', {
            calls: state.totalRequests.toLocaleString('en-US'),
            eff: effectiveModelCount,
          })
        : '—',
    },
    {
      id: 'deep_thinking',
      label: translateInsight(state, 'insights.model_mix.metric.thinking.label'),
      value: deepThinkingSharePct !== null ? `${deepThinkingSharePct}%` : '—',
      detail: deepThinkingSharePct !== null
        ? translateInsight(state, 'insights.model_mix.metric.thinking.detail')
        : translateInsight(state, 'insights.model_mix.metric.thinking.detail_untagged'),
    },
    topHandoff && sessionAnalytics.multiModelSessionPct >= 10
      ? {
          id: 'handoff',
          label: translateInsight(state, 'insights.model_mix.metric.handoff.label'),
          value: `${sessionAnalytics.multiModelSessionPct}%`,
          detail: `${buildShortModelName(topHandoff.from_display_name)} → ${buildShortModelName(topHandoff.to_display_name)}`,
        }
      : {
          id: 'runner_up',
          label: translateInsight(state, 'insights.model_mix.metric.runner_up.label'),
          value: topModels[1] ? topModels[1].display_name : '—',
          detail: topModels[1]
            ? (topModels[1].pricing_status === 'unpriced'
                ? `${topModels[1].share_pct}% · ${translateInsight(state, 'insights.compute_value.unpriced')}`
                : topModels[1].pricing_status === 'partial'
                  ? `${topModels[1].share_pct}% · ~${formatUsd(topModels[1].usd)} (${topModels[1].priced_token_pct ?? 0}%)`
                  : `${topModels[1].share_pct}% · ${formatUsd(topModels[1].usd)}`)
            : translateInsight(state, 'insights.model_mix.metric.runner_up.single'),
        },
  ];

  const insights: InsightTakeaway[] = [];
  if (narrative[0]) {
    insights.push({
      id: 'key_takeaway',
      kind: 'highlight',
      title: primary
        ? translateInsight(state, 'insights.model_mix.takeaway.primary.title', { model: primary.display_name })
        : translateInsight(state, 'insights.card.model_mix.title'),
      detail: narrative[0],
    });
  }
  if (narrative[1]) {
    insights.push({
      id: 'secondary_finding',
      kind: 'benchmark',
      title: primaryShift
        ? translateInsight(state, 'insights.model_mix.takeaway.shift.title')
        : deepThinkingSharePct !== null && deepThinkingSharePct >= 15
          ? translateInsight(state, 'insights.model_mix.takeaway.thinking.title')
          : translateInsight(state, 'insights.model_mix.takeaway.collab.title'),
      detail: narrative[1],
    });
  }

  const defaultSubMode: 0 | 1 = topModels.length <= 1 || nonEmptyTrend.length < 2 ? 1 : 0;

  if (!primaryShift && !unconfirmedShift && nonEmptyTrend.length === 2) {
    const firstTop = bucketLeaders[0] ?? null;
    const secondTop = bucketLeaders[1] ?? null;
    if (firstTop && secondTop && firstTop !== secondTop) {
      unconfirmedShift = {
        early: state.reportModelLabelResolver(firstTop),
        late: state.reportModelLabelResolver(secondTop),
      };
    }
  }

  const subTakeaways: Record<string, string> = {};
  if (primary) {
    subTakeaways.model_share = narrative[0] ?? '';
    subTakeaways.evolution = primaryShift
      ? translateInsight(state, 'insights.model_mix.sub_takeaway.evolution', {
          bucket: primaryShift.pivot_bucket_label,
          from: primaryShift.from_display_name,
          to: primaryShift.to_display_name,
          delta: primaryShift.delta_pp,
        })
      : unconfirmedShift
        ? translateInsight(state, 'insights.model_mix.sub_takeaway.evolution_unconfirmed', {
            early: unconfirmedShift.early,
            late: unconfirmedShift.late,
          })
        : nonEmptyTrend.length < 2
          ? translateInsight(state, 'insights.model_mix.sub_takeaway.evolution_single_period')
          : translateInsight(state, 'insights.model_mix.sub_takeaway.evolution_steady', {
              model: primary.display_name,
              share: primary.share_pct,
            });
    if (topHandoff) {
      subTakeaways.model_handoff = translateInsight(state, 'insights.model_mix.sub_takeaway.handoff', {
        pct: sessionAnalytics.multiModelSessionPct,
        from: topHandoff.from_display_name,
        to: topHandoff.to_display_name,
        count: topHandoff.count.toLocaleString('en-US'),
      });
    }
  }

  return {
    id: 'model_mix',
    title: translateInsight(state, 'insights.card.model_mix.title'),
    subtitle: translateInsight(state, 'insights.card.model_mix.subtitle'),
    headline_value: primary ? primary.display_name : '—',
    headline_unit: primary ? `${primary.share_pct}%` : '',
    summary_line: primary
      ? (primaryShift
          ? translateInsight(state, 'insights.model_mix.summary_shift', {
              to: buildShortModelName(primaryShift.to_display_name),
              delta: primaryShift.delta_pp,
            })
          : topModels[1]
            ? translateInsight(state, 'insights.model_mix.summary_runner_up', {
                count: entries.length,
                second: topModels[1].short_name || topModels[1].display_name,
                share: Math.round(topModels[1].share_pct),
              })
            : translateInsight(state, 'insights.model_mix.summary', { count: entries.length, share: primary.share_pct }))
      : translateInsight(state, 'insights.common.no_data'),
    badge,
    metrics,
    insights,
    ...(Object.keys(subTakeaways).length > 0 ? { sub_takeaways: subTakeaways } : {}),
    sparkline,
    narrative,
    has_data: topModels.length > 0,
    data: {
      top_models: topModels,
      trend_granularity: state.trendGranularity,
      trend_models: trendModels,
      trend_model_labels: Object.fromEntries(trendRawModels.map((raw, i) => [trendModels[i]!, state.reportModelLabelResolver(raw)])),
      trend_model_short_labels: Object.fromEntries(trendRawModels.map((raw, i) => [trendModels[i]!, buildShortModelName(state.reportModelLabelResolver(raw))])),
      has_other_trend_series: hasOtherTrendSeries,
      trend_buckets: trendBuckets,
      effort_breakdown: effortBreakdown,
      effort_summary: effortSummary,
      deep_thinking_share_pct: deepThinkingSharePct,
      tagged_effort_request_pct: taggedEffortRequestPct,
      affinity_archetype: affinityArchetype,
      affinity_label: affinityLabel,
      effective_model_count: effectiveModelCount,
      tracked_sessions: sessionAnalytics.trackedSessions,
      multi_model_sessions: sessionAnalytics.multiModelSessions,
      multi_model_session_pct: sessionAnalytics.multiModelSessionPct,
      effort_escalation_count: sessionAnalytics.effortEscalations,
      ...(sessionAnalytics.truncatedLongSessions > 0 ? { truncated_long_sessions: sessionAnalytics.truncatedLongSessions } : {}),
      handoff_pairs: sessionAnalytics.handoffPairs,
      primary_shift: primaryShift,
      model_effort_shares: modelEffortShares,
      default_sub_mode: defaultSubMode,
    },
  };
}
