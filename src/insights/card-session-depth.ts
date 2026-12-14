import {
  allocateClosedSharesTenths,
  buildShortModelName,
  formatCompactTokens,
  formatTaskDurationCompact,
  quantileFromHistogram,
  round1,
} from './helpers-format.js';
import { sanitizePublicModelId } from './helpers-sanitize.js';
import {
  translateInsight,
  type InsightsAccumulatorState,
  type OrderedSessionAnalytics,
} from './accumulator-state.js';
import type {
  InsightCard,
  InsightMetricPill,
  InsightTakeaway,
  SessionDepthBucket,
  SessionDepthCardData,
  SessionDepthModelEntry,
  SessionDepthTopSession,
  SessionDepthTopTask,
} from './types.js';

export function buildSessionDepthCard(
  state: InsightsAccumulatorState,
  sessionAnalytics: OrderedSessionAnalytics,
): InsightCard<SessionDepthCardData> {
  const totalSessions = state.trackedSessionsCount;
  const bucketAgg = state.sessionBucketAgg;
  const trackedRequests = state.trackedRequestsCount;
  const trackedTokens = state.trackedTokensCount;

  const topSessions: SessionDepthTopSession[] = state.topSessionCandidates.map(({ _sortKey: _k, ...rest }) => rest);
  const longest = topSessions[0] ?? null;
  const topTasks: SessionDepthTopTask[] = state.topTaskCandidates.map(({ _sortKey: _k, ...rest }) => rest);
  const longestTask = topTasks[0] ?? null;

  const avgTurns = totalSessions > 0 ? round1(trackedRequests / totalSessions) : 0;
  const medianTurns = totalSessions > 0 ? round1(quantileFromHistogram(state.allTurnsHist, 0.5) ?? 0) : 0;
  const p90Turns = totalSessions > 0 ? round1(quantileFromHistogram(state.allTurnsHist, 0.9) ?? 0) : 0;
  const avgTokens = totalSessions > 0 ? Math.round(trackedTokens / totalSessions) : 0;
  const sessionIdCoveragePct = state.totalRequests > 0 ? round1((trackedRequests / state.totalRequests) * 100) : 0;

  // D22: Largest Remainder Method closure so distribution shares sum to exactly 100.0%
  const sessionShares = totalSessions > 0
    ? allocateClosedSharesTenths([
        { key: 'short', value: bucketAgg.short.sessions },
        { key: 'medium', value: bucketAgg.medium.sessions },
        { key: 'long', value: bucketAgg.long.sessions },
        { key: 'deep', value: bucketAgg.deep.sessions },
      ])
    : {};
  const tokenShares = trackedTokens > 0
    ? allocateClosedSharesTenths([
        { key: 'short', value: bucketAgg.short.tokens },
        { key: 'medium', value: bucketAgg.medium.tokens },
        { key: 'long', value: bucketAgg.long.tokens },
        { key: 'deep', value: bucketAgg.deep.tokens },
      ])
    : {};

  // Empty state returns [] (NEVER 4 fake 0% bars!)
  const distribution: SessionDepthBucket[] = totalSessions > 0
    ? [
        {
          id: 'short',
          min_turns: 1,
          max_turns: 5,
          label: translateInsight(state, 'insights.session_depth.bucket.short.label'),
          range_label: translateInsight(state, 'insights.session_depth.bucket.short.range'),
          sessions: bucketAgg.short.sessions,
          share_pct: sessionShares.short ?? 0,
          tokens: bucketAgg.short.tokens,
          token_share_pct: tokenShares.short ?? 0,
          cache_hit_rate_pct: bucketAgg.short.prompt > 0 ? round1((bucketAgg.short.cached / bucketAgg.short.prompt) * 100) : 0,
        },
        {
          id: 'medium',
          min_turns: 6,
          max_turns: 20,
          label: translateInsight(state, 'insights.session_depth.bucket.medium.label'),
          range_label: translateInsight(state, 'insights.session_depth.bucket.medium.range'),
          sessions: bucketAgg.medium.sessions,
          share_pct: sessionShares.medium ?? 0,
          tokens: bucketAgg.medium.tokens,
          token_share_pct: tokenShares.medium ?? 0,
          cache_hit_rate_pct: bucketAgg.medium.prompt > 0 ? round1((bucketAgg.medium.cached / bucketAgg.medium.prompt) * 100) : 0,
        },
        {
          id: 'long',
          min_turns: 21,
          max_turns: 60,
          label: translateInsight(state, 'insights.session_depth.bucket.long.label'),
          range_label: translateInsight(state, 'insights.session_depth.bucket.long.range'),
          sessions: bucketAgg.long.sessions,
          share_pct: sessionShares.long ?? 0,
          tokens: bucketAgg.long.tokens,
          token_share_pct: tokenShares.long ?? 0,
          cache_hit_rate_pct: bucketAgg.long.prompt > 0 ? round1((bucketAgg.long.cached / bucketAgg.long.prompt) * 100) : 0,
        },
        {
          id: 'deep',
          min_turns: 61,
          max_turns: null,
          label: translateInsight(state, 'insights.session_depth.bucket.deep.label'),
          range_label: translateInsight(state, 'insights.session_depth.bucket.deep.range'),
          sessions: bucketAgg.deep.sessions,
          share_pct: sessionShares.deep ?? 0,
          tokens: bucketAgg.deep.tokens,
          token_share_pct: tokenShares.deep ?? 0,
          cache_hit_rate_pct: bucketAgg.deep.prompt > 0 ? round1((bucketAgg.deep.cached / bucketAgg.deep.prompt) * 100) : 0,
        },
      ]
    : [];

  const byModel: SessionDepthModelEntry[] = [...sessionAnalytics.modelSessionStats.entries()]
    .map(([model, mStat]) => {
      const displayName = state.reportModelLabelResolver(model);
      return {
        model: sanitizePublicModelId(model),
        display_name: displayName,
        short_name: buildShortModelName(displayName),
        sessions: mStat.sessions,
        avg_turns: round1(mStat.turnsSum / mStat.sessions),
        median_turns: round1(quantileFromHistogram(mStat.turnsHist, 0.5) ?? 0),
        p90_turns: round1(quantileFromHistogram(mStat.turnsHist, 0.9) ?? 0),
        deep_share_pct: round1((mStat.deepSessions / mStat.sessions) * 100),
        avg_tokens_per_session: mStat.sessions > 0 ? Math.round(mStat.tokensSum / mStat.sessions) : 0,
      };
    })
    .sort((a, b) => b.sessions - a.sessions || b.median_turns - a.median_turns || a.model.localeCompare(b.model))
    .slice(0, 5);

  const envTotalTok = state.localTokens + state.sshTokens;
  const sshSharePct = envTotalTok > 0 ? round1((state.sshTokens / envTotalTok) * 100) : 0;
  const localSharePct = envTotalTok > 0 ? round1(100 - sshSharePct) : 0;
  const hasSsh = state.sshRequests > 0;
  const showSsh = hasSsh && sshSharePct > 0.05;

  const localAvgTurns = state.localSessionsCount > 0 ? round1(state.localSessionsTurnsSum / state.localSessionsCount) : 0;
  const sshAvgTurns = state.sshSessionsCount > 0 ? round1(state.sshSessionsTurnsSum / state.sshSessionsCount) : 0;
  const localMedianTurns = state.localSessionsCount > 0 ? round1(quantileFromHistogram(state.localTurnsHist, 0.5) ?? 0) : 0;
  const sshMedianTurns = state.sshSessionsCount > 0 ? round1(quantileFromHistogram(state.sshTurnsHist, 0.5) ?? 0) : 0;
  let sshTopModelKey: string | null = null;
  if (showSsh) {
    let bestT = -1;
    for (const [m, tok] of state.sshModelTokens.entries()) {
      if (tok > bestT || (tok === bestT && (sshTopModelKey === null || m.localeCompare(sshTopModelKey) < 0))) {
        bestT = tok;
        sshTopModelKey = m;
      }
    }
  }
  const sshTopModel = sshTopModelKey ? state.reportModelLabelResolver(sshTopModelKey) : null;

  // D22: Compute combined deep+long ratio from raw sums (not rounded bucket percentages)
  const deepPlusLongPct = totalSessions > 0
    ? round1(((bucketAgg.long.sessions + bucketAgg.deep.sessions) / totalSessions) * 100)
    : 0;
  const deepPlusLongTokPct = trackedTokens > 0
    ? round1(((bucketAgg.long.tokens + bucketAgg.deep.tokens) / trackedTokens) * 100)
    : 0;

  const narrative: string[] = [];
  if (totalSessions > 0 && longest) {
    narrative.push(
      translateInsight(state, 'insights.session_depth.narrative_overview', {
        sessions: totalSessions.toLocaleString('en-US'),
        avgTurns,
        maxTurns: longest.turns,
        maxTokens: formatCompactTokens(longest.tokens),
      }),
    );
    if (showSsh) {
      narrative.push(
        translateInsight(state, 'insights.session_depth.narrative_ssh', {
          sshPct: sshSharePct,
          hosts: Math.max(1, state.sshHostIds.size),
        }),
      );
    } else {
      narrative.push(
        translateInsight(state, 'insights.session_depth.narrative_deep_ratio', {
          deepPct: deepPlusLongPct,
        }),
      );
    }
  } else {
    narrative.push(translateInsight(state, 'insights.common.no_data'));
  }

  const badge = showSsh
    ? `SSH ${sshSharePct}%`
    : totalSessions > 0
      ? translateInsight(state, 'insights.session_depth.badge_median', { median: medianTurns })
      : translateInsight(state, 'insights.common.no_data_short');

  const metrics: InsightMetricPill[] = longestTask
    ? [
        {
          id: 'longest_task',
          label: translateInsight(state, 'insights.session_depth.metric.longest_task.label'),
          value: formatTaskDurationCompact(longestTask.duration_sec),
          detail: `${longestTask.date.slice(5)} · ${translateInsight(state, 'insights.session_depth.steps_short', { count: longestTask.llm_steps })}${longestTask.top_model ? ` · ${buildShortModelName(longestTask.top_model)}` : ''}`,
        },
        {
          id: 'longest_session',
          label: translateInsight(state, 'insights.session_depth.metric.longest.label'),
          value: longest ? translateInsight(state, 'insights.session_depth.steps_short', { count: longest.turns }) : '—',
          detail: longest
            ? `${longest.date.slice(5)} · ${formatCompactTokens(longest.tokens)}${longest.top_model ? ` · ${buildShortModelName(longest.top_model)}` : ''}`
            : '—',
        },
        showSsh
          ? {
              id: 'env_split',
              label: translateInsight(state, 'insights.session_depth.metric.env.label'),
              value: `${sshSharePct}%`,
              detail: translateInsight(state, 'insights.session_depth.metric.env.detail', { hosts: Math.max(1, state.sshHostIds.size) }),
            }
          : {
              id: 'deep_threads',
              label: translateInsight(state, 'insights.session_depth.metric.deep.label'),
              value: totalSessions > 0 ? `${deepPlusLongPct}%` : '—',
              detail: totalSessions > 0
                ? translateInsight(state, 'insights.session_depth.metric.deep.detail', { tokPct: deepPlusLongTokPct })
                : '—',
            },
      ]
    : [
        {
          id: 'longest_session',
          label: translateInsight(state, 'insights.session_depth.metric.longest.label'),
          value: longest ? translateInsight(state, 'insights.session_depth.steps_short', { count: longest.turns }) : '—',
          detail: longest
            ? `${longest.date.slice(5)} · ${formatCompactTokens(longest.tokens)}${longest.top_model ? ` · ${buildShortModelName(longest.top_model)}` : ''}`
            : '—',
        },
        {
          id: 'deep_threads',
          label: translateInsight(state, 'insights.session_depth.metric.deep.label'),
          value: totalSessions > 0 ? `${deepPlusLongPct}%` : '—',
          detail: totalSessions > 0
            ? translateInsight(state, 'insights.session_depth.metric.deep.detail', { tokPct: deepPlusLongTokPct })
            : '—',
        },
        showSsh
          ? {
              id: 'env_split',
              label: translateInsight(state, 'insights.session_depth.metric.env.label'),
              value: `${sshSharePct}%`,
              detail: translateInsight(state, 'insights.session_depth.metric.env.detail', { hosts: Math.max(1, state.sshHostIds.size) }),
            }
          : {
              id: 'total_sessions',
              label: translateInsight(state, 'insights.session_depth.metric.total.label'),
              value: totalSessions > 0 ? totalSessions.toLocaleString('en-US') : '—',
              detail: totalSessions > 0
                ? translateInsight(state, 'insights.session_depth.metric.total.detail', { tokens: formatCompactTokens(avgTokens) })
                : '—',
            },
      ];

  const insights: InsightTakeaway[] = [];
  if (narrative[0]) {
    insights.push({
      id: 'key_takeaway',
      kind: 'highlight',
      title: translateInsight(state, 'insights.session_depth.takeaway.overview.title'),
      detail: narrative[0],
    });
  }
  if (narrative[1]) {
    insights.push({
      id: 'secondary_finding',
      kind: 'benchmark',
      title: showSsh
        ? translateInsight(state, 'insights.session_depth.takeaway.ssh.title')
        : translateInsight(state, 'insights.session_depth.takeaway.deep.title'),
      detail: narrative[1],
    });
  }

  const subTakeaways: Record<string, string> = {};
  if (narrative[0]) {
    subTakeaways.depth_distribution = narrative[0];
  }
  // D22: Require at least 2 models with >= 3 sessions each before claiming a "deepest" model
  const comparableDepthModels = byModel.filter(m => m.sessions >= 3);
  const deepestModel = comparableDepthModels.length >= 2
    ? [...comparableDepthModels].sort((a, b) => b.p90_turns - a.p90_turns || b.median_turns - a.median_turns || b.sessions - a.sessions || a.model.localeCompare(b.model))[0]!
    : null;
  if (deepestModel) {
    subTakeaways.depth_by_model = translateInsight(state, 'insights.session_depth.sub_takeaway.by_model', {
      model: deepestModel.display_name,
      p50: Math.round(deepestModel.median_turns),
      p90: Math.round(deepestModel.p90_turns),
    });
  }
  if (longestTask) {
    subTakeaways.longest_tasks = longestTask.tool_calls > 0
      ? translateInsight(state, 'insights.session_depth.sub_takeaway.longest_tasks', {
          duration: formatTaskDurationCompact(longestTask.duration_sec),
          steps: longestTask.llm_steps,
          tools: longestTask.tool_calls,
          tokens: formatCompactTokens(longestTask.tokens),
        })
      : translateInsight(state, 'insights.session_depth.sub_takeaway.longest_tasks_no_tools', {
          duration: formatTaskDurationCompact(longestTask.duration_sec),
          steps: longestTask.llm_steps,
          tokens: formatCompactTokens(longestTask.tokens),
        });
  }

  return {
    id: 'session_depth',
    title: translateInsight(state, 'insights.card.session_depth.title'),
    subtitle: showSsh
      ? translateInsight(state, 'insights.card.session_depth.subtitle')
      : translateInsight(state, 'insights.card.session_depth.subtitle_local'),
    headline_value: totalSessions > 0 ? `${avgTurns}` : '—',
    headline_unit: totalSessions > 0 ? translateInsight(state, 'insights.session_depth.steps_per_session_unit') : '',
    summary_line: totalSessions > 0 && longest
      ? (showSsh
          ? translateInsight(state, 'insights.session_depth.summary_peak', {
              sessions: totalSessions,
              median: medianTurns,
              maxSteps: longest.turns,
            })
          : translateInsight(state, 'insights.session_depth.summary_deep_peak', {
              sessions: totalSessions,
              deepPct: Math.round(deepPlusLongPct),
              maxSteps: longest.turns,
            }))
      : translateInsight(state, 'insights.common.no_data'),
    badge,
    metrics,
    insights,
    ...(Object.keys(subTakeaways).length > 0 ? { sub_takeaways: subTakeaways } : {}),
    sparkline: distribution.map(b => b.share_pct),
    narrative,
    has_data: totalSessions > 0,
    data: {
      total_sessions: totalSessions,
      avg_turns_per_session: avgTurns,
      median_turns: medianTurns,
      p90_turns: p90Turns,
      avg_tokens_per_session: avgTokens,
      untracked_requests: state.untrackedSessionRequests,
      attributed_request_pct: state.totalRequests > 0
        ? round1(((state.totalRequests - state.untrackedSessionRequests) / state.totalRequests) * 100)
        : 0,
      session_id_coverage_pct: sessionIdCoveragePct,
      longest_session: longest,
      top_sessions: topSessions,
      longest_task: longestTask,
      top_tasks: topTasks,
      tracked_task_count: state.trackedTasksCount,
      distribution,
      by_model: byModel,
      environment_share: {
        has_ssh: hasSsh,
        local_tokens: state.localTokens,
        ssh_tokens: state.sshTokens,
        local_requests: state.localRequests,
        ssh_requests: state.sshRequests,
        local_share_pct: localSharePct,
        ssh_share_pct: sshSharePct,
        ssh_host_count: state.sshHostIds.size,
        local_sessions: state.localSessionsCount,
        ssh_sessions: state.sshSessionsCount,
        local_avg_turns: localAvgTurns,
        ssh_avg_turns: sshAvgTurns,
        local_median_turns: localMedianTurns,
        ssh_median_turns: sshMedianTurns,
        ssh_top_model: sshTopModel,
      },
    },
  };
}
