import { CANONICAL_UNKNOWN_MODEL } from '../usage-types.js';
import { LATE_NIGHT_HOURS } from './constants.js';
import {
  allocateClosedSharesTenths,
  computeStreaks,
  downsampleSparkline,
  formatCompactTokens,
  formatFlowWindow,
  formatHourWindow,
  prevIsoDate,
  round1,
  round2,
} from './helpers-format.js';
import { sanitizePublicModelId } from './helpers-sanitize.js';
import {
  translateInsight,
  type InsightsAccumulatorState,
  type InternalDailyRow,
} from './accumulator-state.js';
import type {
  CodingChronotypeId,
  CodingMomentRecord,
  CodingRhythmCardData,
  CodingRhythmDayBucket,
  InsightCard,
  InsightMetricPill,
  InsightTakeaway,
} from './types.js';

export function buildCodingRhythmCard(
  state: InsightsAccumulatorState,
  sortedDays: string[],
): InsightCard<CodingRhythmCardData> {
  const daily: CodingRhythmDayBucket[] = sortedDays.map(d => {
    const row = state.dailyMap.get(d)!;
    return { date: row.date, requests: row.requests, tokens: row.tokens };
  });
  const streaks = computeStreaks(sortedDays, state.endDate, [...state.allFilteredDates]);

  let peakDayRow: InternalDailyRow | null = null;
  for (const d of sortedDays) {
    const row = state.dailyMap.get(d)!;
    if (!peakDayRow || row.tokens > peakDayRow.tokens) peakDayRow = row;
  }
  const peakDay = peakDayRow
    ? { date: peakDayRow.date, requests: peakDayRow.requests, tokens: peakDayRow.tokens }
    : null;
  let peakDayTopModel: string | null = null;
  if (peakDayRow) {
    let topT = -1;
    for (const [m, tok] of peakDayRow.modelTokens.entries()) {
      if (tok > topT || (tok === topT && (peakDayTopModel === null || m.localeCompare(peakDayTopModel) < 0))) {
        topT = tok;
        peakDayTopModel = m;
      }
    }
  }
  const peakDayTopModelDisplay = peakDayTopModel ? state.reportModelLabelResolver(peakDayTopModel) : null;

  let peakHour: number | null = null;
  let peakHourReq = 0;
  let peakTokenHour: number | null = null;
  let peakHourTok = 0;
  for (let h = 0; h < 24; h++) {
    if (state.hourlyRequests[h]! > peakHourReq) {
      peakHourReq = state.hourlyRequests[h]!;
      peakHour = h;
    }
    if (state.hourlyTokens[h]! > peakHourTok) {
      peakHourTok = state.hourlyTokens[h]!;
      peakTokenHour = h;
    }
  }
  const peakHourWindow = peakHour !== null ? formatHourWindow(peakHour) : '—';

  // 3-hour circular golden flow window (tie-break toward windows centered on peakHour)
  let bestFlowStart = 0;
  let bestFlowReq = 0;
  let bestFlowCenterDist = Infinity;
  for (let h = 0; h < 24; h++) {
    const sum3 = state.hourlyRequests[h]! + state.hourlyRequests[(h + 1) % 24]! + state.hourlyRequests[(h + 2) % 24]!;
    if (sum3 <= 0) continue;
    const center = (h + 1) % 24;
    const rawDist = peakHour !== null ? Math.abs(center - peakHour) : 24;
    const centerDist = Math.min(rawDist, 24 - rawDist);
    if (sum3 > bestFlowReq || (sum3 === bestFlowReq && centerDist < bestFlowCenterDist)) {
      bestFlowReq = sum3;
      bestFlowStart = h;
      bestFlowCenterDist = centerDist;
    }
  }
  const hasReliableFlowWindow = sortedDays.length >= 3 && state.totalRequests >= 10;
  // D16: Apply reliability threshold (>=3 active days & >=10 requests) to emitted golden flow window fields
  const peakFlowWindow = hasReliableFlowWindow && bestFlowReq > 0 ? formatFlowWindow(bestFlowStart) : '—';
  const peakFlowSharePct = hasReliableFlowWindow && state.totalRequests > 0 ? round1((bestFlowReq / state.totalRequests) * 100) : 0;

  // Resolve order-independent late-night (23:00-04:59) & early-bird (05:00-07:59) moments
  let bestLate: { offsetMin: number; time: string; date: string; model: string } | null = null;
  let bestEarly: { minOfDay: number; time: string; date: string; model: string } | null = null;
  const lateNightDates = new Set<string>();

  for (const [dayKey, cand] of state.dayLateDirectCandidates.entries()) {
    lateNightDates.add(dayKey);
    if (!bestLate || cand.offsetMin > bestLate.offsetMin || (cand.offsetMin === bestLate.offsetMin && cand.date > bestLate.date)) {
      bestLate = cand;
    }
  }
  for (const [dayKey, pair] of state.dayHour4Candidates.entries()) {
    const sameDayMask = state.dayHourMask.get(dayKey) ?? 0;
    const prevDayMask = state.dayHourMask.get(prevIsoDate(dayKey)) ?? 0;
    const hasLateContinuity = (sameDayMask & 0b00001111) !== 0 || (prevDayMask & ((1 << 22) | (1 << 23))) !== 0;
    if (hasLateContinuity) {
      const cand = pair.latest;
      lateNightDates.add(dayKey);
      if (!bestLate || cand.offsetMin > bestLate.offsetMin || (cand.offsetMin === bestLate.offsetMin && cand.date > bestLate.date)) {
        bestLate = cand;
      }
    } else {
      // D18: Without late-night continuity, select the earliest 04:xx call as the early-bird record
      const cand = pair.earliest;
      if (!bestEarly || cand.minOfDay < bestEarly.minOfDay || (cand.minOfDay === bestEarly.minOfDay && cand.date > bestEarly.date)) {
        bestEarly = cand;
      }
    }
  }
  for (const [, cand] of state.dayEarlyMorningCandidates.entries()) {
    if (!bestEarly || cand.minOfDay < bestEarly.minOfDay || (cand.minOfDay === bestEarly.minOfDay && cand.date > bestEarly.date)) {
      bestEarly = cand;
    }
  }

  const latestNightMoment: CodingMomentRecord | null = bestLate
    ? { date: bestLate.date, time: bestLate.time, model: state.reportModelLabelResolver(bestLate.model) }
    : null;
  const earlyBirdMoment: CodingMomentRecord | null = bestEarly
    ? { date: bestEarly.date, time: bestEarly.time, model: state.reportModelLabelResolver(bestEarly.model) }
    : null;

  // 4 physiological period shares
  let morningReq = 0;   // 05-08
  let daytimeReq = 0;   // 09-17
  let eveningReq = 0;   // 18-22
  let lateNightReq = 0; // 23-04
  for (let h = 0; h < 24; h++) {
    const c = state.hourlyRequests[h]!;
    if (h >= 5 && h <= 8) morningReq += c;
    else if (h >= 9 && h <= 17) daytimeReq += c;
    else if (h >= 18 && h <= 22) eveningReq += c;
    else lateNightReq += c;
  }
  const periodShares = state.totalRequests > 0
    ? (() => {
        const closed = allocateClosedSharesTenths([
          { key: 'morning', value: morningReq },
          { key: 'daytime', value: daytimeReq },
          { key: 'evening', value: eveningReq },
          { key: 'late_night', value: lateNightReq },
        ]);
        return {
          morning_pct: closed.morning ?? 0,
          daytime_pct: closed.daytime ?? 0,
          evening_pct: closed.evening ?? 0,
          late_night_pct: closed.late_night ?? 0,
        };
      })()
    : { morning_pct: 0, daytime_pct: 0, evening_pct: 0, late_night_pct: 0 };

  // Chronotype classification
  let dayPeakH = -1, dayPeakV = 0, nightPeakH = -1, nightPeakV = 0;
  for (let h = 9; h <= 17; h++) {
    if (state.hourlyRequests[h]! > dayPeakV) { dayPeakV = state.hourlyRequests[h]!; dayPeakH = h; }
  }
  for (const h of [18, 19, 20, 21, 22, 23, 0, 1, 2, 3, 4]) {
    if (state.hourlyRequests[h]! > nightPeakV) { nightPeakV = state.hourlyRequests[h]!; nightPeakH = h; }
  }
  let chronotypeId: CodingChronotypeId = 'daylight_cadence';
  // E09: Require at least 5 requests before assigning specialized chronotype labels
  if (state.totalRequests >= 5) {
    if (periodShares.late_night_pct >= 20 || (peakHour !== null && LATE_NIGHT_HOURS.has(peakHour))) {
      chronotypeId = 'midnight_owl';
    } else if (periodShares.morning_pct >= 18 || (peakHour !== null && peakHour >= 5 && peakHour <= 8)) {
      chronotypeId = 'early_riser';
    } else if (
      dayPeakH >= 0 && nightPeakH >= 0 &&
      Math.min(Math.abs(nightPeakH - dayPeakH), 24 - Math.abs(nightPeakH - dayPeakH)) >= 5 &&
      Math.min(dayPeakV, nightPeakV) >= Math.max(dayPeakV, nightPeakV) * 0.6
    ) {
      chronotypeId = 'split_shift';
    } else if (periodShares.evening_pct >= 35 || (peakHour !== null && peakHour >= 18 && peakHour <= 22)) {
      chronotypeId = 'evening_flow';
    }
  }

  // Weekday vs weekend contrast
  const totalHeatmapCalls = state.weekdayRequests + state.weekendRequests;
  const weekdaySharePct = totalHeatmapCalls > 0 ? round1((state.weekdayRequests / totalHeatmapCalls) * 100) : 0;
  const weekendSharePct = totalHeatmapCalls > 0 ? round1(100 - weekdaySharePct) : 0;
  const topFromMap = (m: Map<string, number>): string | null => {
    let best: string | null = null;
    let bestV = -1;
    for (const [k, v] of m.entries()) {
      if (v > bestV || (v === bestV && (best === null || k.localeCompare(best) < 0))) {
        bestV = v;
        best = k;
      }
    }
    return best;
  };
  const wdAvgTurns = state.wdSessionCount > 0 ? round1(state.wdSessionTurnsSum / state.wdSessionCount) : 0;
  const weAvgTurns = state.weSessionCount > 0 ? round1(state.weSessionTurnsSum / state.weSessionCount) : 0;
  const wdTopModel = topFromMap(state.weekdayModelTokens);
  const weTopModel = topFromMap(state.weekendModelTokens);
  const wdAvgDaily = state.weekdayDates.size > 0 ? round1(state.weekdayRequests / state.weekdayDates.size) : 0;
  const weAvgDaily = state.weekendDates.size > 0 ? round1(state.weekendRequests / state.weekendDates.size) : 0;
  const weekendIntensityRatio = wdAvgDaily > 0 && weAvgDaily > 0 ? round2(weAvgDaily / wdAvgDaily) : null;
  const peakFromArr = (arr: number[]): number | null => {
    let bestH: number | null = null;
    let bestV = 0;
    for (let h = 0; h < 24; h++) {
      if (arr[h]! > bestV) { bestV = arr[h]!; bestH = h; }
    }
    return bestH;
  };
  const weekdayPeakHour = peakFromArr(state.weekdayHourlyRequests);
  const weekendPeakHour = peakFromArr(state.weekendHourlyRequests);

  const monthlyEvolution = [...state.monthlyEvolutionMap.values()]
    .sort((a, b) => a.month.localeCompare(b.month))
    .map(m => {
      const topM = topFromMap(m.modelTokens) ?? CANONICAL_UNKNOWN_MODEL;
      return {
        month: m.month,
        tokens: m.tokens,
        requests: m.requests,
        cache_hit_pct: m.prompt > 0 ? round1((m.cached / m.prompt) * 100) : 0,
        deep_effort_pct: m.requests > 0 ? round1((m.deepEffortRequests / m.requests) * 100) : 0,
        top_model: sanitizePublicModelId(topM),
        top_model_display_name: state.reportModelLabelResolver(topM),
      };
    });

  const narrative: string[] = [];
  if (state.totalRequests > 0) {
    const avgDailyCalls = sortedDays.length > 0 ? Math.round(state.totalRequests / sortedDays.length) : state.totalRequests;
    if (peakHour !== null) {
      narrative.push(
        translateInsight(
          state,
          state.totalRequests === 1
            ? 'insights.coding_rhythm.narrative_storyline_one'
            : 'insights.coding_rhythm.narrative_storyline',
          {
            requests: state.totalRequests.toLocaleString('en-US'),
            avgDaily: avgDailyCalls.toLocaleString('en-US'),
            window: peakHourWindow,
          },
        ),
      );
      narrative.push(
        translateInsight(state, 'insights.coding_rhythm.narrative_peak_hour', {
          window: peakHourWindow,
          peakDate: peakDay?.date ?? '—',
          peakTokens: formatCompactTokens(peakDay?.tokens ?? 0),
        }),
      );
    } else {
      narrative.push(
        translateInsight(state, 'insights.coding_rhythm.narrative_activity', {
          requests: state.totalRequests.toLocaleString('en-US'),
          days: sortedDays.length,
          streak: streaks.longest,
        }),
      );
    }
    if (latestNightMoment) {
      narrative.push(
        translateInsight(state, 'insights.coding_rhythm.narrative_late_night', {
          time: latestNightMoment.time,
        }),
      );
    } else if (earlyBirdMoment) {
      narrative.push(
        translateInsight(state, 'insights.coding_rhythm.narrative_early_bird', {
          time: earlyBirdMoment.time,
          date: earlyBirdMoment.date.slice(5),
        }),
      );
    }
  } else {
    narrative.push(translateInsight(state, 'insights.common.no_data'));
  }

  const avgDailyTok = sortedDays.length > 0 ? state.totalTokens / sortedDays.length : 0;
  const peakMult = peakDay && avgDailyTok > 0 ? round1(peakDay.tokens / avgDailyTok) : null;
  const badge = state.totalRequests > 0
    ? translateInsight(state, 'insights.coding_rhythm.badge_longest_streak', { days: streaks.longest })
    : translateInsight(state, 'insights.common.no_data_short');

  const metrics: InsightMetricPill[] = [
    {
      id: 'active_days',
      label: translateInsight(state, 'insights.coding_rhythm.metric.active_days.label'),
      value: translateInsight(state, 'insights.common.days_count', { days: sortedDays.length }),
      detail: streaks.current > 0
        ? translateInsight(state, 'insights.coding_rhythm.metric.active_days.detail_current', { days: streaks.current })
        : translateInsight(state, 'insights.coding_rhythm.metric.active_days.detail_longest', { days: streaks.longest }),
    },
    {
      id: 'weekday_weekend',
      label: translateInsight(state, 'insights.coding_rhythm.metric.split.label'),
      value: totalHeatmapCalls > 0
        ? (() => {
            const wdPct = Math.round(weekdaySharePct);
            return `${wdPct}% / ${Math.max(0, 100 - wdPct)}%`;
          })()
        : '—',
      detail: latestNightMoment
        ? translateInsight(state, 'insights.coding_rhythm.metric.split.detail_night', { time: latestNightMoment.time })
        : earlyBirdMoment
          ? translateInsight(state, 'insights.coding_rhythm.metric.split.detail_early', { time: earlyBirdMoment.time })
          : translateInsight(state, 'insights.coding_rhythm.metric.split.detail_tz'),
    },
    {
      id: 'peak_day',
      label: translateInsight(state, 'insights.coding_rhythm.metric.peak_day.label'),
      value: peakDay ? formatCompactTokens(peakDay.tokens) : '—',
      detail: peakDay
        ? `${peakDay.date.slice(5)}${peakMult && peakMult >= 1.4 ? ` · ${peakMult}×` : ''}`
        : '—',
    },
  ];

  const insights: InsightTakeaway[] = [];
  if (narrative[0]) {
    insights.push({
      id: 'key_takeaway',
      kind: 'highlight',
      title: translateInsight(state, 'insights.coding_rhythm.takeaway.cadence.title'),
      detail: narrative[0],
    });
  }
  if (narrative[1]) {
    insights.push({
      id: 'peak_window',
      kind: 'benchmark',
      title: translateInsight(state, 'insights.coding_rhythm.takeaway.peak.title'),
      detail: narrative[1],
    });
  }

  const subTakeaways: Record<string, string> = {};
  if (state.totalRequests > 0) {
    if (narrative[0]) subTakeaways.heatmap = narrative[0];
    if (bestFlowReq > 0) {
      subTakeaways.hourly = hasReliableFlowWindow
        ? translateInsight(state, 'insights.coding_rhythm.sub_takeaway.hourly', {
            flowWindow: peakFlowWindow,
            flowPct: peakFlowSharePct,
          })
        : translateInsight(state, 'insights.coding_rhythm.sub_takeaway.hourly_low_sample', {
            requests: state.totalRequests.toLocaleString('en-US'),
            days: sortedDays.length,
          });
    }
    if (peakDay) {
      subTakeaways.activity_calendar = translateInsight(
        state,
        sortedDays.length === 1
          ? 'insights.coding_rhythm.sub_takeaway.activity_calendar_one'
          : 'insights.coding_rhythm.sub_takeaway.activity_calendar',
        {
          days: sortedDays.length,
          streak: streaks.longest,
          peakDate: peakDay.date.slice(5),
          peakTokens: formatCompactTokens(peakDay.tokens),
        },
      );
    }
  }

  return {
    id: 'coding_rhythm',
    title: translateInsight(state, 'insights.card.coding_rhythm.title'),
    subtitle: translateInsight(state, 'insights.card.coding_rhythm.subtitle'),
    headline_value: peakHour !== null ? peakHourWindow : '—',
    headline_unit: '',
    summary_line: state.totalRequests > 0
      ? translateInsight(
          state,
          sortedDays.length === 1
            ? 'insights.coding_rhythm.summary_weekday_one'
            : 'insights.coding_rhythm.summary_weekday',
          {
            days: sortedDays.length,
            weekdayPct: Math.round(weekdaySharePct),
          },
        )
      : translateInsight(state, 'insights.common.no_data'),
    badge,
    metrics,
    insights,
    ...(Object.keys(subTakeaways).length > 0 ? { sub_takeaways: subTakeaways } : {}),
    sparkline: downsampleSparkline(daily.map(d => d.requests)),
    narrative,
    has_data: state.totalRequests > 0,
    data: {
      total_requests: state.totalRequests,
      active_days: sortedDays.length,
      longest_streak_days: streaks.longest,
      current_streak_days: streaks.current,
      longest_streak_range: streaks.longestRange,
      weekday_share_pct: weekdaySharePct,
      weekend_share_pct: weekendSharePct,
      weekday_vs_weekend: {
        weekday: {
          active_days: state.weekdayDates.size,
          requests: state.weekdayRequests,
          avg_daily_requests: wdAvgDaily,
          top_model: wdTopModel ? sanitizePublicModelId(wdTopModel) : null,
          top_model_display_name: wdTopModel ? state.reportModelLabelResolver(wdTopModel) : null,
          deep_effort_pct: state.weekdayRequests > 0 ? round1((state.weekdayDeepEffortRequests / state.weekdayRequests) * 100) : 0,
          avg_turns_per_session: wdAvgTurns,
        },
        weekend: {
          active_days: state.weekendDates.size,
          requests: state.weekendRequests,
          avg_daily_requests: weAvgDaily,
          top_model: weTopModel ? sanitizePublicModelId(weTopModel) : null,
          top_model_display_name: weTopModel ? state.reportModelLabelResolver(weTopModel) : null,
          deep_effort_pct: state.weekendRequests > 0 ? round1((state.weekendDeepEffortRequests / state.weekendRequests) * 100) : 0,
          avg_turns_per_session: weAvgTurns,
        },
        weekend_intensity_ratio: weekendIntensityRatio,
        weekday_peak_hour: weekdayPeakHour,
        weekend_peak_hour: weekendPeakHour,
      },
      peak_day: peakDay,
      peak_day_top_model: peakDayTopModel ? sanitizePublicModelId(peakDayTopModel) : null,
      peak_day_top_model_display_name: peakDayTopModelDisplay,
      peak_hour: peakHour,
      peak_hour_window: peakHourWindow,
      peak_flow_window: peakFlowWindow,
      peak_flow_share_pct: peakFlowSharePct,
      peak_token_hour: peakTokenHour,
      chronotype_id: chronotypeId,
      latest_night_time: latestNightMoment?.time ?? null,
      latest_night_date: latestNightMoment?.date ?? null,
      latest_night_moment: latestNightMoment,
      earliest_morning_time: earlyBirdMoment?.time ?? null,
      earliest_morning_date: earlyBirdMoment?.date ?? null,
      early_bird_moment: earlyBirdMoment,
      late_night_share_pct: periodShares.late_night_pct,
      late_night_days: lateNightDates.size,
      period_shares: periodShares,
      hourly_requests: [...state.hourlyRequests],
      hourly_tokens: [...state.hourlyTokens],
      weekday_hourly_requests: [...state.weekdayHourlyRequests],
      weekend_hourly_requests: [...state.weekendHourlyRequests],
      heatmap_requests: state.heatmapRequests.map(row => [...row]),
      heatmap_tokens: state.heatmapTokens.map(row => [...row]),
      monthly_evolution: monthlyEvolution,
      daily,
    },
  };
}
