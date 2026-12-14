import { MIN_VELOCITY_MODEL_SAMPLES } from './constants.js';
import {
  buildShortModelName,
  downsampleSparkline,
  round1,
  round2,
} from './helpers-format.js';
import { sanitizePublicModelId } from './helpers-sanitize.js';
import {
  formatWaitDuration,
  translateInsight,
  type InsightsAccumulatorState,
} from './accumulator-state.js';
import type {
  InsightCard,
  InsightMetricPill,
  InsightTakeaway,
  TokenVelocityCardData,
  VelocityBucket,
  VelocityEffortEntry,
  VelocityModelEntry,
  VelocityTimeSlotEntry,
} from './types.js';

export function buildTokenVelocityCard(state: InsightsAccumulatorState): InsightCard<TokenVelocityCardData> {
  const globalSpeed = state.globalSpeedTracker.summary();
  const avgTps = globalSpeed.avg_output_tps;
  const rawP50 = state.globalTtftHist.quantile(0.5);
  const rawP90 = state.globalTtftHist.quantile(0.9);
  const medianTtftSec = rawP50 !== null ? round2(rawP50) : null;
  const p90TtftSec = rawP90 !== null ? round2(rawP90) : null;
  const totalStreamingSeconds = round1(globalSpeed.speed_duration_seconds);
  const totalTtftSeconds = round1(state.globalTtftHist.sum);
  const pairedWaitSampleCount = state.pairedWaitSampleCount;
  const pairedTtftSeconds = round1(state.pairedTtftSeconds);
  const pairedStreamingSeconds = round1(state.pairedStreamingSeconds);
  const totalWaitSeconds = pairedWaitSampleCount > 0 ? round1(state.pairedTtftSeconds + state.pairedStreamingSeconds) : 0;

  const buckets: VelocityBucket[] = [...state.velocityBuckets.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([key, b]) => {
      const sp = b.speedTracker.summary();
      const m50 = b.ttftHist.quantile(0.5);
      const m90 = b.ttftHist.quantile(0.9);
      return {
        key,
        label: b.label,
        avg_tps: sp.avg_output_tps,
        median_ttft_sec: m50 !== null ? round2(m50) : null,
        p90_ttft_sec: m90 !== null ? round2(m90) : null,
        sample_count: sp.speed_sample_count,
        ttft_sample_count: b.ttftHist.count,
      };
    });

  // Gate >= MIN_VELOCITY_MODEL_SAMPLES (3): select top-used reliable models first so high-volume workhorses
  // (e.g. Neon, Hydrogen) are never crowded out by small-sample fast variants, while guaranteeing fastestModel is included.
  const allVelocityModels: VelocityModelEntry[] = [...state.modelTotals.entries()]
    .map(([model, s]) => {
      const sp = s.speedTracker.summary();
      const m50 = s.ttftHist.quantile(0.5);
      const m90 = s.ttftHist.quantile(0.9);
      const displayName = state.reportModelLabelResolver(model);
      return {
        model: sanitizePublicModelId(model),
        display_name: displayName,
        short_name: buildShortModelName(displayName),
        avg_tps: sp.avg_output_tps,
        median_ttft_sec: m50 !== null ? round2(m50) : null,
        p90_ttft_sec: m90 !== null ? round2(m90) : null,
        sample_count: sp.speed_sample_count,
        ttft_sample_count: s.ttftHist.count,
        output_tokens: sp.speed_output_tokens,
        streaming_seconds: round1(sp.speed_duration_seconds),
        ttft_seconds_sum: round1(s.ttftHist.sum),
        is_reliable: sp.speed_sample_count >= MIN_VELOCITY_MODEL_SAMPLES,
      };
    })
    .filter(m => m.sample_count > 0 || m.ttft_sample_count > 0);

  const bySpeedDesc = [...allVelocityModels].sort((a, b) => {
    if (a.is_reliable !== b.is_reliable) return a.is_reliable ? -1 : 1;
    const tpsA = a.avg_tps ?? -1;
    const tpsB = b.avg_tps ?? -1;
    if (tpsB !== tpsA) return tpsB - tpsA;
    return b.sample_count - a.sample_count || a.model.localeCompare(b.model);
  });
  const reliableFastestCandidate = bySpeedDesc.find(m => m.is_reliable && m.avg_tps !== null) ?? null;

  const byUsageDesc = [...allVelocityModels].sort((a, b) => {
    if (a.is_reliable !== b.is_reliable) return a.is_reliable ? -1 : 1;
    if (b.sample_count !== a.sample_count) return b.sample_count - a.sample_count;
    if (b.ttft_sample_count !== a.ttft_sample_count) return b.ttft_sample_count - a.ttft_sample_count;
    return (b.avg_tps ?? -1) - (a.avg_tps ?? -1) || a.model.localeCompare(b.model);
  });
  const selectedModels = byUsageDesc.slice(0, 8);
  if (
    reliableFastestCandidate &&
    !selectedModels.some(m => m.model === reliableFastestCandidate.model)
  ) {
    if (selectedModels.length >= 8) {
      selectedModels[selectedModels.length - 1] = reliableFastestCandidate;
    } else {
      selectedModels.push(reliableFastestCandidate);
    }
  }
  const byModel: VelocityModelEntry[] = selectedModels.sort((a, b) => {
    if (a.is_reliable !== b.is_reliable) return a.is_reliable ? -1 : 1;
    const tpsA = a.avg_tps ?? -1;
    const tpsB = b.avg_tps ?? -1;
    if (tpsB !== tpsA) return tpsB - tpsA;
    return b.sample_count - a.sample_count || a.model.localeCompare(b.model);
  });

  const byEffort: VelocityEffortEntry[] = (['standard', 'deep'] as const)
    .map(group => {
      const row = state.effortSpeed[group];
      const sp = row.speedTracker.summary();
      const m50 = row.ttftHist.quantile(0.5);
      const m90 = row.ttftHist.quantile(0.9);
      return {
        group,
        requests: row.requests,
        avg_tps: sp.avg_output_tps,
        median_ttft_sec: m50 !== null ? round2(m50) : null,
        p90_ttft_sec: m90 !== null ? round2(m90) : null,
        speed_sample_count: sp.speed_sample_count,
        ttft_sample_count: row.ttftHist.count,
        avg_output_tokens: row.requests > 0 ? Math.round(row.outputTokens / row.requests) : 0,
      };
    })
    .filter(e => e.speed_sample_count > 0 || e.ttft_sample_count > 0);

  const stdEntry = byEffort.find(e => e.group === 'standard');
  const deepEntry = byEffort.find(e => e.group === 'deep');
  // D17: Require minimum TTFT sample depth (>= MIN_VELOCITY_MODEL_SAMPLES) in both effort groups before reporting delta
  const highEffortTtftDeltaSec =
    stdEntry &&
    deepEntry &&
    stdEntry.ttft_sample_count >= MIN_VELOCITY_MODEL_SAMPLES &&
    deepEntry.ttft_sample_count >= MIN_VELOCITY_MODEL_SAMPLES &&
    stdEntry.median_ttft_sec != null &&
    deepEntry.median_ttft_sec != null
      ? round2(deepEntry.median_ttft_sec - stdEntry.median_ttft_sec)
      : null;

  const byTimeSlot: VelocityTimeSlotEntry[] = state.timeSlots.map(slot => {
    const sp = slot.speedTracker.summary();
    const m50 = slot.ttftHist.quantile(0.5);
    const m90 = slot.ttftHist.quantile(0.9);
    let domModel: string | null = null;
    let domCount = 0;
    for (const [m, c] of slot.modelCounts.entries()) {
      if (c > domCount || (c === domCount && c > 0 && (domModel === null || m.localeCompare(domModel) < 0))) {
        domCount = c;
        domModel = m;
      }
    }
    return {
      slot_index: slot.slotIndex,
      label: slot.label,
      avg_tps: sp.avg_output_tps,
      median_ttft_sec: m50 !== null ? round2(m50) : null,
      p90_ttft_sec: m90 !== null ? round2(m90) : null,
      speed_sample_count: sp.speed_sample_count,
      ttft_sample_count: slot.ttftHist.count,
      dominant_model: domModel ? state.reportModelLabelResolver(domModel) : null,
    };
  });

  const reliableSlots = byTimeSlot.filter(s => s.speed_sample_count >= MIN_VELOCITY_MODEL_SAMPLES && s.avg_tps !== null);
  const slowestSlotLabel = reliableSlots.length >= 2
    ? [...reliableSlots].sort((a, b) => (a.avg_tps ?? Infinity) - (b.avg_tps ?? Infinity))[0]!.label
    : null;

  const reliableFastest = byModel.find(m => m.is_reliable && m.avg_tps !== null) ?? null;
  const fastestModel = reliableFastest;

  const narrative: string[] = [];
  if (avgTps !== null) {
    narrative.push(
      translateInsight(state, 'insights.token_velocity.narrative_avg', {
        tps: avgTps,
        samples: globalSpeed.speed_sample_count.toLocaleString('en-US'),
        ttft: medianTtftSec !== null ? `${medianTtftSec}s` : '—',
      }),
    );
    if (fastestModel && fastestModel.avg_tps !== null) {
      narrative.push(
        translateInsight(state, 'insights.token_velocity.narrative_fastest', {
          model: fastestModel.display_name,
          tps: fastestModel.avg_tps,
        }),
      );
    }
  } else if (medianTtftSec !== null) {
    narrative.push(
      translateInsight(state, 'insights.token_velocity.narrative_ttft_only', {
        ttft: `${medianTtftSec}s`,
        p90: p90TtftSec !== null ? `${p90TtftSec}s` : '—',
        samples: state.globalTtftHist.count.toLocaleString('en-US'),
      }),
    );
  } else {
    narrative.push(translateInsight(state, 'insights.token_velocity.no_samples'));
  }

  const badge = medianTtftSec !== null
    ? translateInsight(state, 'insights.token_velocity.badge_ttft', { ttft: `${round1(medianTtftSec)}s` })
    : avgTps !== null
      ? translateInsight(state, 'insights.token_velocity.badge_samples', { count: globalSpeed.speed_sample_count })
      : translateInsight(state, 'insights.token_velocity.badge_empty');

  const metrics: InsightMetricPill[] = [
    {
      id: 'ttft_p50_p90',
      label: translateInsight(state, 'insights.token_velocity.metric.ttft.label'),
      value: medianTtftSec !== null
        ? (p90TtftSec !== null ? `${medianTtftSec}s / ${p90TtftSec}s` : `${medianTtftSec}s`)
        : '—',
      detail: highEffortTtftDeltaSec !== null && highEffortTtftDeltaSec > 0.2
        ? translateInsight(state, 'insights.token_velocity.metric.ttft.detail_effort_tax', { delta: highEffortTtftDeltaSec })
        : translateInsight(state, 'insights.token_velocity.metric.ttft.detail'),
    },
    {
      id: 'fastest_model',
      label: translateInsight(state, 'insights.token_velocity.metric.fastest.label'),
      value: fastestModel?.avg_tps != null ? `${fastestModel.avg_tps} tok/s` : '—',
      detail: fastestModel
        ? `${fastestModel.display_name} · ${fastestModel.sample_count}`
        : (byModel.some(m => m.avg_tps !== null)
            ? translateInsight(state, 'insights.token_velocity.metric.fastest.low_sample_waiting', { min: MIN_VELOCITY_MODEL_SAMPLES })
            : '—'),
    },
    {
      id: 'total_wait',
      label: translateInsight(state, 'insights.token_velocity.metric.wait.label'),
      value: pairedWaitSampleCount > 0 && totalWaitSeconds > 0 ? formatWaitDuration(state, totalWaitSeconds) : '—',
      detail: pairedWaitSampleCount > 0 && totalWaitSeconds > 0
        ? translateInsight(state, 'insights.token_velocity.metric.wait.detail', {
            ttft: formatWaitDuration(state, pairedTtftSeconds),
            stream: formatWaitDuration(state, pairedStreamingSeconds),
          })
        : (totalTtftSeconds > 0 || totalStreamingSeconds > 0)
          ? translateInsight(state, 'insights.token_velocity.metric.wait.detail', {
              ttft: totalTtftSeconds > 0 ? formatWaitDuration(state, totalTtftSeconds) : '—',
              stream: totalStreamingSeconds > 0 ? formatWaitDuration(state, totalStreamingSeconds) : '—',
            })
          : translateInsight(state, 'insights.token_velocity.metric.wait.detail_empty'),
    },
  ];

  const insights: InsightTakeaway[] = [];
  if (narrative[0]) {
    insights.push({
      id: 'key_takeaway',
      kind: 'highlight',
      title: avgTps !== null
        ? translateInsight(state, 'insights.token_velocity.takeaway.avg.title', { tps: avgTps })
        : medianTtftSec !== null
          ? translateInsight(state, 'insights.token_velocity.takeaway.ttft_only.title', { ttft: medianTtftSec })
          : translateInsight(state, 'insights.token_velocity.takeaway.empty.title'),
      detail: narrative[0],
    });
  }
  if (narrative[1]) {
    insights.push({
      id: 'fastest_benchmark',
      kind: 'benchmark',
      title: translateInsight(state, 'insights.token_velocity.takeaway.fastest.title'),
      detail: narrative[1],
    });
  }

  const headlineValue = avgTps !== null
    ? `${avgTps}`
    : medianTtftSec !== null
      ? `${medianTtftSec}s`
      : '—';
  const headlineUnit = avgTps !== null
    ? 'tok/s'
    : medianTtftSec !== null
      ? translateInsight(state, 'insights.token_velocity.ttft_unit')
      : '';
  const summaryLine = avgTps !== null
    ? (fastestModel?.avg_tps != null
        ? translateInsight(state, 'insights.token_velocity.summary_fastest', {
            model: fastestModel.display_name,
            tps: fastestModel.avg_tps,
          })
        : translateInsight(state, 'insights.token_velocity.summary', {
            ttft: medianTtftSec !== null ? `${round1(medianTtftSec)}s` : '—',
            samples: globalSpeed.speed_sample_count,
          }))
    : medianTtftSec !== null
      ? translateInsight(state, 'insights.token_velocity.summary_ttft_only', {
          ttft: `${round1(medianTtftSec)}s`,
          samples: state.globalTtftHist.count,
        })
      : translateInsight(state, 'insights.token_velocity.no_samples');

  // Sparkline strictly drops null avg_tps buckets (no 0 cliff!)
  const validTpsBuckets = buckets.filter(b => b.avg_tps !== null).map(b => b.avg_tps!);

  const subTakeaways: Record<string, string> = {};
  if (narrative[0]) {
    subTakeaways.speed_trend = narrative[0];
  }
  const topUsedVelModel = [...byModel]
    .filter(m => m.avg_tps !== null && m.median_ttft_sec !== null)
    .sort((a, b) => b.sample_count - a.sample_count || a.model.localeCompare(b.model))[0] ?? null;
  if (fastestModel && fastestModel.avg_tps !== null && topUsedVelModel && topUsedVelModel.model !== fastestModel.model) {
    subTakeaways.model_speed = translateInsight(state, 'insights.token_velocity.sub_takeaway.model_speed', {
      fastest: fastestModel.display_name,
      fastestTps: fastestModel.avg_tps,
      topModel: topUsedVelModel.display_name,
      topTps: topUsedVelModel.avg_tps!,
      topTtft: `${topUsedVelModel.median_ttft_sec}s`,
    });
  } else if (narrative[1]) {
    subTakeaways.model_speed = narrative[1];
  } else if (narrative[0]) {
    subTakeaways.model_speed = narrative[0];
  }
  if (medianTtftSec !== null) {
    subTakeaways.ttft_trend = translateInsight(state, 'insights.token_velocity.sub_takeaway.ttft', {
      p50: `${medianTtftSec}s`,
      p90: p90TtftSec !== null ? `${p90TtftSec}s` : '—',
      samples: state.globalTtftHist.count.toLocaleString('en-US'),
    });
  }

  return {
    id: 'token_velocity',
    title: translateInsight(state, 'insights.card.token_velocity.title'),
    subtitle: translateInsight(state, 'insights.card.token_velocity.subtitle'),
    headline_value: headlineValue,
    headline_unit: headlineUnit,
    summary_line: summaryLine,
    badge,
    metrics,
    insights,
    ...(Object.keys(subTakeaways).length > 0 ? { sub_takeaways: subTakeaways } : {}),
    sparkline: downsampleSparkline(validTpsBuckets),
    narrative,
    has_data: avgTps !== null || medianTtftSec !== null,
    data: {
      avg_tps: avgTps,
      median_ttft_sec: medianTtftSec,
      p90_ttft_sec: p90TtftSec,
      sample_count: globalSpeed.speed_sample_count,
      ttft_sample_count: state.globalTtftHist.count,
      total_streaming_seconds: totalStreamingSeconds,
      total_ttft_seconds: totalTtftSeconds,
      total_wait_seconds: totalWaitSeconds,
      paired_wait_sample_count: pairedWaitSampleCount,
      high_effort_ttft_delta_sec: highEffortTtftDeltaSec,
      slowest_slot_label: slowestSlotLabel,
      buckets,
      by_model: byModel,
      by_effort: byEffort,
      by_time_slot: byTimeSlot,
    },
  };
}
