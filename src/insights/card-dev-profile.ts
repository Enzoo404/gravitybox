import {
  CACHE_HIT_TARGET_PCT,
  DEV_PROFILE_MIN_ACTIVE_DAYS,
  DEV_PROFILE_MIN_REQUESTS,
} from './constants.js';
import {
  formatCompactTokens,
  formatTaskDurationCompact,
  formatUsd,
  ramp,
  round1,
} from './helpers-format.js';
import {
  translateInsight,
  type InsightsAccumulatorState,
} from './accumulator-state.js';
import type {
  CacheHitCardData,
  CodingRhythmCardData,
  ComputeValueCardData,
  DevProfileArchetypeId,
  DevProfileCardData,
  DevProfileDimension,
  DevProfileHighlight,
  DevProfileModifier,
  DevProfileStatus,
  InsightCard,
  InsightMetricPill,
  InsightTakeaway,
  ModelMixCardData,
  SessionDepthCardData,
  TokenVelocityCardData,
} from './types.js';

export function buildDevProfileCard(
  state: InsightsAccumulatorState,
  ctx: {
    compute: ComputeValueCardData;
    models: ModelMixCardData;
    cache: CacheHitCardData;
    rhythm: CodingRhythmCardData;
    velocity: TokenVelocityCardData;
    sessions: SessionDepthCardData;
    coveredDays: number;
  },
): InsightCard<DevProfileCardData> {
  const nightReq = state.hourlyRequests.slice(0, 5).reduce((a, b) => a + b, 0) + state.hourlyRequests[23]!;
  const nightSharePct = state.totalRequests > 0 ? round1((nightReq / state.totalRequests) * 100) : 0;
  const hasEffortSignal = ctx.models.tagged_effort_request_pct > 0;
  const highThinkingPct = ctx.models.deep_thinking_share_pct ?? 0;

  const longBucket = ctx.sessions.distribution.find(d => d.id === 'long');
  const deepBucket = ctx.sessions.distribution.find(d => d.id === 'deep');
  const shortBucket = ctx.sessions.distribution.find(d => d.id === 'short');
  const medBucket = ctx.sessions.distribution.find(d => d.id === 'medium');
  const totalSessionsCount = ctx.sessions.total_sessions;
  const deepThreadPct = totalSessionsCount > 0
    ? round1((((longBucket?.sessions ?? 0) + (deepBucket?.sessions ?? 0)) / totalSessionsCount) * 100)
    : 0;
  const quickMedSessionPct = totalSessionsCount > 0
    ? round1((((shortBucket?.sessions ?? 0) + (medBucket?.sessions ?? 0)) / totalSessionsCount) * 100)
    : 0;

  const avgDailyReq = ctx.rhythm.active_days > 0 ? state.totalRequests / ctx.rhythm.active_days : 0;
  const avgOutputPerReq = state.totalRequests > 0 ? state.totalOutputTokens / state.totalRequests : 0;

  // Calendar-day coveredDays with >= 7 day floor so 1-day user doesn't score 100% stability
  const calendarCovered = Math.max(ctx.coveredDays, ctx.rhythm.active_days);
  const stabilityDenom = Math.max(7, calendarCovered);
  const activeStabilityPct = state.totalRequests > 0
    ? Math.min(100, round1((ctx.rhythm.active_days / stabilityDenom) * 100))
    : 0;

  // D22: Model agility uses ALL active models and exact unrounded shares (top_models stays capped at 8)
  const positiveTokenModels = [...state.modelTotals.values()].filter(s => s.tokens > 0);
  const activeModels = positiveTokenModels.length > 0 ? positiveTokenModels.length : state.modelTotals.size;
  let entropy = 0;
  if (state.totalTokens > 0) {
    for (const s of positiveTokenModels) {
      const p = s.tokens / state.totalTokens;
      if (p > 0) entropy -= p * Math.log(p);
    }
  }
  const modelAgilityPct = activeModels <= 1
    ? 0
    : Math.min(100, round1((entropy / Math.log(Math.max(3, activeModels))) * 100));
  const modelEntropyNorm = activeModels <= 1 ? 0 : Math.min(1, entropy / Math.log(activeModels));

  const status: DevProfileStatus =
    state.totalRequests === 0
      ? 'empty'
      : (state.totalRequests < DEV_PROFILE_MIN_REQUESTS || ctx.rhythm.active_days < DEV_PROFILE_MIN_ACTIVE_DAYS)
        ? 'calibrating'
        : 'ready';

  const top1SharePct = ctx.models.top_models[0]?.share_pct ?? 0;
  const sshSharePct = ctx.sessions.environment_share.ssh_share_pct;
  const sshHostCount = ctx.sessions.environment_share.ssh_host_count;

  let archetypeId: DevProfileArchetypeId = 'steady_craftsman';
  let archetypeScore = 0;
  let secondaryArchetypeId: DevProfileArchetypeId | null = null;
  let driverAxisId = '';
  const matchReasons: string[] = [];

  if (status === 'empty') {
    archetypeId = 'uncalibrated';
  } else if (status === 'calibrating') {
    archetypeId = 'calibrating';
    matchReasons.push(
      translateInsight(state, 'insights.dev_profile.reason.calibrating', {
        requests: state.totalRequests,
        minRequests: DEV_PROFILE_MIN_REQUESTS,
        days: ctx.rhythm.active_days,
        minDays: DEV_PROFILE_MIN_ACTIVE_DAYS,
      }),
    );
  } else {
    // Normalized competitive scoring across 7 distinct archetypes (no cache_architect black hole!)
    const candidates: Array<{ id: DevProfileArchetypeId; score: number; driver: string }> = [
      {
        id: 'deep_reasoner',
        score: hasEffortSignal
          ? 0.75 * ramp(highThinkingPct, 25, 70) + 0.25 * ramp(avgOutputPerReq, 1200, 4500)
          : 0,
        driver: 'deep_thinking',
      },
      {
        id: 'marathon_debugger',
        score:
          0.55 * ramp(deepThreadPct, 20, 60) +
          0.30 * ramp(ctx.sessions.avg_turns_per_session, 8, 28) +
          0.15 * ramp(ctx.cache.overall_hit_rate_pct, 70, 92),
        driver: 'session_depth',
      },
      {
        id: 'polyglot_orchestrator',
        score:
          (activeModels >= 3 ? 1 : 0) *
          (0.65 * ramp(modelEntropyNorm, 0.55, 0.90) + 0.35 * ramp(100 - top1SharePct, 40, 70)),
        driver: 'model_agility',
      },
      {
        id: 'loyal_craftsman',
        score:
          0.60 * ramp(top1SharePct, 75, 96) +
          0.25 * ramp(ctx.cache.overall_hit_rate_pct, 75, 93) +
          0.15 * ramp(activeStabilityPct, 35, 80),
        driver: 'cache_reuse',
      },
      {
        id: 'high_velocity_shipper',
        score:
          0.60 * ramp(avgDailyReq, 25, 90) +
          0.25 * ramp(quickMedSessionPct, 55, 90) +
          0.15 * ramp(ctx.velocity.avg_tps ?? 60, 50, 120),
        driver: 'cadence_stability',
      },
      {
        id: 'night_builder',
        score: (nightReq >= 15 ? 1 : 0) * ramp(nightSharePct, 20, 55),
        driver: 'cadence_stability',
      },
      {
        id: 'multi_host_engineer',
        score:
          (state.sshRequests >= 5 && sshSharePct >= 20 ? 1 : 0) *
          (0.70 * ramp(sshSharePct, 20, 65) + 0.30 * ramp(Math.max(1, sshHostCount), 1, 4)),
        driver: 'session_depth',
      },
    ];

    candidates.sort((a, b) => b.score - a.score);
    const top = candidates[0]!;
    const runnerUp = candidates[1]!;

    if (top.score >= 55) {
      archetypeId = top.id;
      archetypeScore = Math.round(top.score);
      driverAxisId = top.driver;
      if (runnerUp.score >= 55 && top.score - runnerUp.score <= 18) {
        secondaryArchetypeId = runnerUp.id;
      }
    } else {
      archetypeId = 'steady_craftsman';
      archetypeScore = Math.round(Math.max(50, activeStabilityPct));
      driverAxisId = 'cadence_stability';
    }

    // Quantified match reasons explaining why this archetype won
    if (archetypeId === 'deep_reasoner') {
      matchReasons.push(translateInsight(state, 'insights.dev_profile.reason.deep_reasoner', { pct: highThinkingPct }));
    } else if (archetypeId === 'marathon_debugger') {
      matchReasons.push(translateInsight(state, 'insights.dev_profile.reason.marathon_debugger', { pct: deepThreadPct, avg: ctx.sessions.avg_turns_per_session }));
    } else if (archetypeId === 'polyglot_orchestrator') {
      matchReasons.push(translateInsight(state, 'insights.dev_profile.reason.polyglot', { count: activeModels, topShare: top1SharePct }));
    } else if (archetypeId === 'loyal_craftsman') {
      matchReasons.push(translateInsight(state, 'insights.dev_profile.reason.loyal', { model: ctx.models.top_models[0]?.display_name ?? '—', share: top1SharePct }));
    } else if (archetypeId === 'high_velocity_shipper') {
      matchReasons.push(translateInsight(state, 'insights.dev_profile.reason.velocity', { daily: Math.round(avgDailyReq) }));
    } else if (archetypeId === 'night_builder') {
      matchReasons.push(translateInsight(state, 'insights.dev_profile.reason.night', { pct: nightSharePct }));
    } else if (archetypeId === 'multi_host_engineer') {
      matchReasons.push(translateInsight(state, 'insights.dev_profile.reason.multi_host', { pct: sshSharePct, hosts: Math.max(1, sshHostCount) }));
    } else {
      matchReasons.push(translateInsight(state, 'insights.dev_profile.reason.steady', { days: ctx.rhythm.active_days, hit: ctx.cache.overall_hit_rate_pct }));
    }
    if (ctx.cache.overall_hit_rate_pct >= CACHE_HIT_TARGET_PCT && archetypeId !== 'steady_craftsman') {
      matchReasons.push(translateInsight(state, 'insights.dev_profile.reason.cache_bonus', { rate: ctx.cache.overall_hit_rate_pct }));
    }
  }

  // Composable contextual modifiers (max 2)
  const modifiers: DevProfileModifier[] = [];
  if (status === 'ready') {
    if (nightSharePct >= 25 && nightReq >= 10 && archetypeId !== 'night_builder') {
      modifiers.push({
        id: 'night_owl',
        label: translateInsight(state, 'insights.dev_profile.modifier.night_owl.label'),
        detail: translateInsight(state, 'insights.dev_profile.modifier.night_owl.detail', { pct: Math.round(nightSharePct) }),
      });
    }
    if (sshSharePct >= 15 && state.sshRequests >= 5 && archetypeId !== 'multi_host_engineer') {
      modifiers.push({
        id: 'ssh_remote',
        label: translateInsight(state, 'insights.dev_profile.modifier.ssh_remote.label'),
        detail: translateInsight(state, 'insights.dev_profile.modifier.ssh_remote.detail', { pct: Math.round(sshSharePct) }),
      });
    }
    if (ctx.cache.overall_hit_rate_pct >= 85 && ctx.cache.total_prompt_tokens > 0 && modifiers.length < 2) {
      modifiers.push({
        id: 'high_cache',
        label: translateInsight(state, 'insights.dev_profile.modifier.high_cache.label'),
        detail: translateInsight(state, 'insights.dev_profile.modifier.high_cache.detail', { rate: ctx.cache.overall_hit_rate_pct }),
      });
    }
    if (ctx.rhythm.longest_streak_days >= 14 && modifiers.length < 2) {
      modifiers.push({
        id: 'long_streak',
        label: translateInsight(state, 'insights.dev_profile.modifier.long_streak.label'),
        detail: translateInsight(state, 'insights.dev_profile.modifier.long_streak.detail', { days: ctx.rhythm.longest_streak_days }),
      });
    }
    if (highThinkingPct >= 40 && archetypeId !== 'deep_reasoner' && modifiers.length < 2) {
      modifiers.push({
        id: 'deep_focus',
        label: translateInsight(state, 'insights.dev_profile.modifier.deep_focus.label'),
        detail: translateInsight(state, 'insights.dev_profile.modifier.deep_focus.detail', { pct: Math.round(highThinkingPct) }),
      });
    }
  }

  const title = translateInsight(state, `insights.archetype.${archetypeId}.title`);
  const tagline = translateInsight(state, `insights.archetype.${archetypeId}.tagline`);

  const traits: string[] = [];
  if (ctx.models.top_models[0]) {
    traits.push(translateInsight(state, 'insights.dev_profile.trait_model', { model: ctx.models.top_models[0].short_name }));
  }
  if (ctx.cache.overall_hit_rate_pct > 0) {
    traits.push(translateInsight(state, 'insights.dev_profile.trait_cache', { rate: ctx.cache.overall_hit_rate_pct }));
  }
  if (ctx.rhythm.peak_hour !== null) {
    traits.push(translateInsight(state, 'insights.dev_profile.trait_peak_hour', { window: ctx.rhythm.peak_hour_window }));
  }
  if (ctx.sessions.environment_share.has_ssh && sshSharePct > 0.05) {
    traits.push(translateInsight(state, 'insights.dev_profile.trait_ssh', { pct: sshSharePct }));
  }

  // Engineering scale anchor: ~12 output tokens ≈ 1 line of code; ~1.5 output tokens ≈ 1 word equivalent
  const estimatedCodeLines = Math.round(state.totalOutputTokens / 12);
  const estimatedDocWords = Math.round(state.totalOutputTokens / 1.5);

  const highlights: DevProfileHighlight[] = [
    {
      id: 'total_tokens',
      label: translateInsight(state, 'insights.highlight.total_tokens'),
      value: formatCompactTokens(state.totalTokens),
      detail: translateInsight(state, 'insights.highlight.requests_detail', { count: state.totalRequests }),
    },
    {
      id: 'compute_usd',
      label: translateInsight(state, 'insights.highlight.compute_usd'),
      value: ctx.compute.pricing_coverage === 'unpriced' ? translateInsight(state, 'insights.compute_value.unpriced') : formatUsd(ctx.compute.total_usd),
      detail: ctx.compute.total_cache_saved_usd > 0
        ? translateInsight(state, 'insights.highlight.saved_detail', { saved: formatUsd(ctx.compute.total_cache_saved_usd) })
        : translateInsight(state, 'insights.highlight.active_days_detail', { days: ctx.rhythm.active_days }),
    },
    {
      id: 'longest_streak',
      label: translateInsight(state, 'insights.highlight.longest_streak'),
      value: `${ctx.rhythm.longest_streak_days}`,
      detail: translateInsight(state, 'insights.highlight.days_unit'),
    },
    {
      id: 'peak_day',
      label: translateInsight(state, 'insights.highlight.peak_day'),
      value: ctx.rhythm.peak_day ? formatCompactTokens(ctx.rhythm.peak_day.tokens) : '—',
      detail: ctx.rhythm.peak_day?.date ?? '—',
    },
    {
      id: 'longest_session',
      label: translateInsight(state, 'insights.highlight.longest_session'),
      value: ctx.sessions.longest_session ? `${ctx.sessions.longest_session.turns}` : '—',
      detail: ctx.sessions.longest_session
        ? (ctx.sessions.longest_task
            ? translateInsight(state, 'insights.highlight.longest_session_with_task', {
                tokens: formatCompactTokens(ctx.sessions.longest_session.tokens),
                taskDuration: formatTaskDurationCompact(ctx.sessions.longest_task.duration_sec),
              })
            : formatCompactTokens(ctx.sessions.longest_session.tokens))
        : '—',
    },
    {
      id: 'code_scale',
      label: translateInsight(state, 'insights.highlight.output_tokens'),
      value: formatCompactTokens(state.totalOutputTokens),
      detail: translateInsight(state, 'insights.highlight.output_tokens_unit'),
    },
  ];

  const narrative: string[] = [];
  if (status === 'ready') {
    narrative.push(tagline);
    narrative.push(
      translateInsight(
        state,
        ctx.rhythm.active_days === 1
          ? 'insights.dev_profile.narrative_output_scale_one'
          : 'insights.dev_profile.narrative_output_scale',
        {
          tokens: formatCompactTokens(state.totalOutputTokens),
          days: ctx.rhythm.active_days,
        },
      ),
    );
  } else if (status === 'calibrating') {
    narrative.push(matchReasons[0] ?? tagline);
  } else {
    narrative.push(translateInsight(state, 'insights.common.no_data'));
  }

  const badge = status === 'ready'
    ? translateInsight(state, 'insights.dev_profile.badge_active', { days: ctx.rhythm.active_days })
    : status === 'calibrating'
      ? translateInsight(state, 'insights.dev_profile.badge_calibrating', { count: state.totalRequests, min: DEV_PROFILE_MIN_REQUESTS })
      : translateInsight(state, 'insights.common.no_data_short');

  const metrics: InsightMetricPill[] = [
    {
      id: 'code_scale',
      label: translateInsight(state, 'insights.dev_profile.metric.output_tokens.label'),
      value: formatCompactTokens(state.totalOutputTokens),
      detail: translateInsight(state, 'insights.dev_profile.metric.output_tokens.detail'),
    },
    {
      id: 'active_days',
      label: translateInsight(state, 'insights.dev_profile.metric.active_days.label'),
      value: `${ctx.rhythm.active_days}`,
      detail: translateInsight(state, 'insights.dev_profile.metric.active_days.detail', { streak: ctx.rhythm.longest_streak_days }),
    },
    {
      id: 'cache_efficiency',
      label: translateInsight(state, 'insights.dev_profile.metric.cache.label'),
      value: `${ctx.cache.overall_hit_rate_pct}%`,
      detail: ctx.compute.total_cache_saved_usd > 0
        ? translateInsight(state, 'insights.dev_profile.metric.cache.detail_saved', { saved: formatUsd(ctx.compute.total_cache_saved_usd) })
        : translateInsight(state, 'insights.dev_profile.metric.cache.detail'),
    },
  ];

  const insights: InsightTakeaway[] = [];
  if (status === 'ready') {
    insights.push({
      id: 'key_takeaway',
      kind: 'highlight',
      title: translateInsight(state, 'insights.dev_profile.takeaway.archetype.title', { title }),
      detail: matchReasons[0] ?? tagline,
    });
    if (narrative[1]) {
      insights.push({
        id: 'output_scale',
        kind: 'benchmark',
        title: translateInsight(state, 'insights.dev_profile.takeaway.scale.title'),
        detail: narrative[1],
      });
    }
  } else if (status === 'calibrating') {
    insights.push({
      id: 'key_takeaway',
      kind: 'highlight',
      title,
      detail: matchReasons[0] ?? tagline,
    });
  }

  // All-ratio orthogonal 5-axis radar with short labels (<=5 CJK / <=11 EN chars)
  const dimensions: DevProfileDimension[] = [
    {
      id: 'cache_reuse',
      label: translateInsight(state, 'insights.dev_profile.dim.cache_reuse.label'),
      axis_short_label: translateInsight(state, 'insights.dev_profile.dim.cache_reuse.label'),
      score_pct: Math.min(100, Math.max(0, ctx.cache.overall_hit_rate_pct)),
      value_label: `${ctx.cache.overall_hit_rate_pct}%`,
      detail: ctx.cache.overall_hit_rate_pct >= CACHE_HIT_TARGET_PCT
        ? translateInsight(state, 'insights.dev_profile.dim.cache_reuse.detail_high')
        : translateInsight(state, 'insights.dev_profile.dim.cache_reuse.detail_mid'),
      is_archetype_driver: driverAxisId === 'cache_reuse',
      has_signal: ctx.cache.total_prompt_tokens > 0,
    },
    {
      id: 'deep_thinking',
      label: translateInsight(state, 'insights.dev_profile.dim.deep_thinking.label'),
      axis_short_label: translateInsight(state, 'insights.dev_profile.dim.deep_thinking.label'),
      score_pct: hasEffortSignal ? Math.min(100, Math.max(0, highThinkingPct)) : 0,
      value_label: hasEffortSignal ? `${highThinkingPct}%` : '—',
      detail: hasEffortSignal
        ? translateInsight(state, 'insights.dev_profile.dim.deep_thinking.detail')
        : translateInsight(state, 'insights.dev_profile.dim.deep_thinking.detail_none'),
      is_archetype_driver: driverAxisId === 'deep_thinking',
      has_signal: hasEffortSignal,
    },
    {
      id: 'session_depth',
      label: translateInsight(state, 'insights.dev_profile.dim.session_depth.label'),
      axis_short_label: translateInsight(state, 'insights.dev_profile.dim.session_depth.label'),
      score_pct: Math.min(100, Math.max(0, deepThreadPct)),
      value_label: `${deepThreadPct}%`,
      detail: translateInsight(state, 'insights.dev_profile.dim.session_depth.detail'),
      is_archetype_driver: driverAxisId === 'session_depth',
      has_signal: ctx.sessions.total_sessions > 0,
    },
    {
      id: 'model_agility',
      label: translateInsight(state, 'insights.dev_profile.dim.model_agility.label'),
      axis_short_label: translateInsight(state, 'insights.dev_profile.dim.model_agility.label'),
      score_pct: modelAgilityPct,
      value_label: activeModels > 0
        ? translateInsight(state, 'insights.dev_profile.dim.model_agility.value', { count: activeModels, pct: Math.round(modelAgilityPct) })
        : '—',
      detail: activeModels <= 1
        ? translateInsight(state, 'insights.dev_profile.dim.model_agility.detail_single')
        : translateInsight(state, 'insights.dev_profile.dim.model_agility.detail_multi', { count: activeModels }),
      is_archetype_driver: driverAxisId === 'model_agility',
      has_signal: activeModels > 0,
    },
    {
      id: 'cadence_stability',
      label: translateInsight(state, 'insights.dev_profile.dim.cadence_stability.label'),
      axis_short_label: translateInsight(state, 'insights.dev_profile.dim.cadence_stability.label'),
      score_pct: activeStabilityPct,
      value_label: `${Math.round(activeStabilityPct)}%`,
      detail: translateInsight(state, 'insights.dev_profile.dim.cadence_stability.detail', {
        active: ctx.rhythm.active_days,
        covered: stabilityDenom,
      }),
      is_archetype_driver: driverAxisId === 'cadence_stability',
      has_signal: state.totalRequests > 0,
    },
  ];

  return {
    id: 'dev_profile',
    title: translateInsight(state, 'insights.card.dev_profile.title'),
    subtitle: translateInsight(state, 'insights.card.dev_profile.subtitle'),
    headline_value: status !== 'empty' ? title : '—',
    headline_unit: '',
    summary_line: status === 'ready'
      ? tagline
      : status === 'calibrating'
        ? (matchReasons[0] ?? tagline)
        : translateInsight(state, 'insights.common.no_data'),
    badge,
    metrics,
    insights,
    sparkline: dimensions.map(d => d.score_pct),
    narrative,
    has_data: state.totalRequests > 0,
    data: {
      status,
      sample_progress: {
        requests: state.totalRequests,
        min_requests: DEV_PROFILE_MIN_REQUESTS,
        active_days: ctx.rhythm.active_days,
        min_active_days: DEV_PROFILE_MIN_ACTIVE_DAYS,
      },
      archetype_id: archetypeId,
      archetype_title: title,
      archetype_tagline: tagline,
      archetype_score: archetypeScore,
      secondary_archetype_id: secondaryArchetypeId,
      match_reasons: matchReasons,
      modifiers,
      traits,
      estimated_code_lines: estimatedCodeLines,
      estimated_doc_words: estimatedDocWords,
      total_output_tokens: state.totalOutputTokens,
      highlights,
      dimensions,
    },
  };
}
