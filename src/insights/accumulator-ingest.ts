import { computeEventOutputTps, WeightedSpeedTracker } from '../usage-speed.js';
import {
  CACHE_HIT_TARGET_PCT,
  DEEP_THINKING_EFFORTS,
  EARLY_BIRD_HOURS,
  LATE_NIGHT_HOURS,
  MAX_STORED_EVENTS_PER_SESSION,
  MAX_TOTAL_STORED_SESSION_EVENTS,
  MAX_TOTAL_STORED_SESSION_EVENTS_SOFT_CAP,
  MAX_VALID_TTFT_SECONDS,
  MEDIUM_THINKING_EFFORTS,
} from './constants.js';
import {
  matchesInsightAccountFilter,
  matchesInsightEnvironmentFilter,
  pad2,
  resolveScopedSessionKey,
} from './helpers-format.js';
import { LogTtftHistogram } from './helpers-pricing.js';
import {
  attributeEventToQuotaMatchers,
  observeQuotaIdentityPair,
} from './accumulator-quota.js';
import {
  evictLargestSessionKeysToBudget,
  flushActiveSessions,
} from './accumulator-sessions.js';
import {
  resolveCachedBaseModel,
  resolveCachedSessionGroupKey,
  resolveCachedThinkingEffort,
  type InsightsAccumulatorState,
} from './accumulator-state.js';
import type { InsightEventSample, PromptSizeBucket } from './types.js';

/** E09: Seed pre-window (22:00-23:59) hour bitmask without counting toward in-window metrics. */
export function seedPriorNightHourMask(state: InsightsAccumulatorState, timestampSec: number): void {
  if (!Number.isFinite(timestampSec) || timestampSec <= 0 || timestampSec >= state.asOfExclusiveSec) return;
  const dt = state.resolveDateTime(timestampSec);
  state.dayHourMask.set(dt.dayKey, (state.dayHourMask.get(dt.dayKey) ?? 0) | (1 << dt.hour));
}

export function addEventToState(state: InsightsAccumulatorState, ev: InsightEventSample): void {
  if (!Number.isFinite(ev.timestamp) || ev.timestamp <= 0 || ev.timestamp >= state.asOfExclusiveSec) return;
  const dt = state.resolveDateTime(ev.timestamp);

  if (state.hasIncompleteIdentitySnapshots) {
    observeQuotaIdentityPair(state, ev.account_id, ev.account_email_lower);
  }

  const evReadSaved = ev.cache_read_saved_usd !== undefined ? ev.cache_read_saved_usd : ev.cache_saved_usd;
  const evReadPremium = ev.cache_read_premium_usd !== undefined ? ev.cache_read_premium_usd : 0;
  const evWriteSaved = ev.cache_write_saved_usd !== undefined ? ev.cache_write_saved_usd : 0;
  const evWritePremium = ev.cache_write_premium_usd !== undefined ? ev.cache_write_premium_usd : 0;

  // 1. Feed bucketed quota cycle matchers (cycle_start_sec may precede range start by up to 7d)
  // D15 + E03: Within the same (canonical account, pool_key, window_kind), attribute each event to AT MOST ONE cycle
  // using half-open [cycle_start_sec, cycle_reset_sec) priority before tolerance-band fallback.
  if (
    state.cycleMatchers.length > 0 &&
    ev.timestamp >= state.minCycleStartSec - 60 &&
    ev.timestamp <= state.maxCyclePeakSec + 120
  ) {
    const quotaPayload = {
      timestamp: ev.timestamp,
      ...(ev.timestamp_kind ? { timestamp_kind: ev.timestamp_kind } : {}),
      model: ev.model,
      account_id: ev.account_id,
      account_email_lower: ev.account_email_lower,
      streaming_duration_seconds: ev.streaming_duration_seconds,
      total_tokens: ev.total_tokens,
      input_tokens: ev.input_tokens,
      cached_tokens: ev.cached_tokens,
      cache_write_tokens: ev.cache_write_tokens,
      priced: ev.priced,
      usd: ev.usd,
      readSaved: evReadSaved + evWriteSaved,
      writePremium: evWritePremium + evReadPremium,
    };
    if (state.hasIncompleteIdentitySnapshots) {
      // D23: Only buffer events that could plausibly match an incomplete-identity snapshot (avoid O(N) buffering of unrelated accounts)
      const evId = ev.account_id.trim();
      const evEm = ev.account_email_lower.trim().toLowerCase();
      const mayMatchIncomplete = state.incompleteMatchers.some(m => {
        const snap = m.snapshot;
        if (ev.timestamp < snap.cycle_start_sec - 60 || ev.timestamp > snap.cycle_reset_sec) return false;
        if (m.accountId && evId && m.accountId !== evId) return false;
        if (m.accountEmailLower && evEm && m.accountEmailLower !== evEm) return false;
        return true;
      });
      if (mayMatchIncomplete) {
        state.deferredQuotaEvents.push(quotaPayload);
      } else {
        attributeEventToQuotaMatchers(state, quotaPayload);
      }
    } else {
      attributeEventToQuotaMatchers(state, quotaPayload);
    }
  }

  if (!matchesInsightAccountFilter(ev.account_id, ev.account_email_lower, state.filterAccountId, state.filterAccountEmailLower)) return;
  // E01: Track account-level SSH availability BEFORE environment filter so switching to 'local' never self-locks the env menu
  if (ev.env_kind === 'ssh') {
    state.hasAnySshData = true;
  }
  if (
    !state.hasPreloadedEnvTotals &&
    (state.startSec === null || ev.timestamp >= state.startSec) &&
    ev.timestamp < state.effectiveEndExclusiveSec
  ) {
    const envKind: 'local' | 'ssh' = ev.env_kind === 'ssh' ? 'ssh' : 'local';
    const envId = envKind === 'local' ? 'local' : (ev.env_id || '').trim();
    if (envId) {
      const existing = state.envWindowTotals.get(envId);
      const tok = Math.max(0, Number(ev.total_tokens) || 0);
      if (existing) {
        existing.total_tokens += tok;
        existing.request_count += 1;
      } else {
        state.envWindowTotals.set(envId, { id: envId, kind: envKind, total_tokens: tok, request_count: 1 });
      }
    }
  }
  if (!matchesInsightEnvironmentFilter(ev.env_kind, ev.env_id, state.filterEnvId)) return;
  if (dt.year >= 2020 && dt.year <= 2100) {
    state.availableYears.add(dt.year);
  }

  // Record all active dates for this account/env before window cutoff so current_streak is never truncated by 30d/90d
  state.allFilteredDates.add(dt.dayKey);

  if (state.startSec !== null && ev.timestamp < state.startSec) {
    // E09: Preserve previous-night 22:00-23:59 continuity bitmask for day-1 04:00-04:59 late-night detection
    if (ev.timestamp >= state.startSec - 7200) {
      state.dayHourMask.set(dt.dayKey, (state.dayHourMask.get(dt.dayKey) ?? 0) | (1 << dt.hour));
    }
    // D14: Record pre-window prompt-bearing sessions (within the same account+env filter) so continuation
    // prompts inside the window are counted as warm rather than cold starts.
    const prePromptTokens = ev.input_tokens + ev.cached_tokens + ev.cache_write_tokens;
    if (prePromptTokens > 0) {
      const preSk = resolveScopedSessionKey(ev);
      if (preSk) state.preWindowPromptSessionKeys.add(preSk);
    }
    return;
  }
  if (ev.timestamp >= state.effectiveEndExclusiveSec) return;

  const baseModel = resolveCachedBaseModel(state, ev.model);
  const effort = resolveCachedThinkingEffort(state, ev.thinking_effort, ev.model);
  const isDeepEffort = effort !== null && DEEP_THINKING_EFFORTS.has(effort);

  const finiteNonNeg = (v: unknown): number => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const evTotalTokens = finiteNonNeg(ev.total_tokens);
  const evInputTokens = finiteNonNeg(ev.input_tokens);
  const evOutputTokens = finiteNonNeg(ev.output_tokens);
  const evCachedTokens = finiteNonNeg(ev.cached_tokens);
  const evCacheWriteTokens = finiteNonNeg(ev.cache_write_tokens);
  const evUsd = finiteNonNeg(ev.usd);

  state.totalRequests += 1;
  state.totalTokens += evTotalTokens;
  state.totalInputTokens += evInputTokens;
  state.totalOutputTokens += evOutputTokens;
  state.totalCachedTokens += evCachedTokens;
  state.totalCacheWriteTokens += evCacheWriteTokens;
  if (ev.priced) {
    state.pricedRequests += 1;
    state.pricedTokens += evTotalTokens;
    state.totalUsd += evUsd;
    state.totalCacheReadSavedUsd += finiteNonNeg(evReadSaved);
    state.totalCacheReadPremiumUsd += finiteNonNeg(evReadPremium);
    state.totalCacheWriteSavedUsd += finiteNonNeg(evWriteSaved);
    state.totalCacheWritePremiumUsd += finiteNonNeg(evWritePremium);
    if (
      ev.input_usd !== undefined ||
      ev.output_usd !== undefined ||
      ev.cache_read_usd !== undefined ||
      ev.cache_write_usd !== undefined
    ) {
      state.hasAnyCostBreakdown = true;
      state.totalInputUsd += finiteNonNeg(ev.input_usd);
      state.totalOutputUsd += finiteNonNeg(ev.output_usd);
      state.totalCacheReadUsd += finiteNonNeg(ev.cache_read_usd);
      state.totalCacheWriteUsd += finiteNonNeg(ev.cache_write_usd);
    }
  } else {
    state.unpricedRequests += 1;
    state.unpricedTokens += evTotalTokens;
    state.unpricedModels.add(baseModel);
  }

  if (ev.account_type === 'consumer') {
    state.consumerTokens += evTotalTokens;
    if (ev.priced) state.consumerUsd += evUsd;
  } else if (ev.account_type === 'enterprise_vertex') {
    state.enterpriseVertexTokens += evTotalTokens;
    if (ev.priced) state.enterpriseVertexUsd += evUsd;
  }

  if (ev.timestamp < state.minTs) state.minTs = ev.timestamp;
  if (ev.timestamp > state.maxTs) state.maxTs = ev.timestamp;

  const promptTokens = evInputTokens + evCachedTokens + evCacheWriteTokens;
  if (promptTokens > 0) {
    state.promptRequests += 1;
    if ((ev.cached_tokens / promptTokens) * 100 >= CACHE_HIT_TARGET_PCT) {
      state.highCacheHitRequests += 1;
    }
    const pBucketKey: PromptSizeBucket['id'] =
      promptTokens <= 32_000
        ? 'le_32k'
        : promptTokens <= 100_000
          ? '32k_100k'
          : promptTokens <= 200_000
            ? '100k_200k'
            : 'gt_200k';
    state.promptSizeCounts[pBucketKey].requests += 1;
    state.promptSizeCounts[pBucketKey].tokens += promptTokens;
    state.promptSizeCounts[pBucketKey].cachedTokens += ev.cached_tokens;
  }

  const bucketKey = state.granularity === 'day'
    ? dt.dayKey
    : state.granularity === 'week'
      ? dt.weekKey
      : dt.monthKey;
  const bucketLabel = state.granularity === 'day'
    ? dt.dayLabel
    : state.granularity === 'week'
      ? dt.weekLabel
      : dt.monthKey;

  let cb = state.computeBuckets.get(bucketKey);
  if (!cb) {
    cb = {
      key: bucketKey,
      label: bucketLabel,
      usd: 0,
      cacheReadSavedUsd: 0,
      cacheWritePremiumUsd: 0,
      tokens: 0,
      pricedTokens: 0,
      requests: 0,
      pricedRequests: 0,
    };
    state.computeBuckets.set(bucketKey, cb);
  }
  if (ev.priced) {
    cb.usd += ev.usd;
    cb.cacheReadSavedUsd += evReadSaved + evWriteSaved;
    cb.cacheWritePremiumUsd += evWritePremium + evReadPremium;
    cb.pricedTokens += ev.total_tokens;
    cb.pricedRequests += 1;
  }
  cb.tokens += ev.total_tokens;
  cb.requests += 1;

  let cacheB = state.cacheBuckets.get(bucketKey);
  if (!cacheB) {
    cacheB = { label: bucketLabel, cached: 0, cacheWrite: 0, uncachedInput: 0, prompt: 0, requests: 0, promptRequests: 0 };
    state.cacheBuckets.set(bucketKey, cacheB);
  }
  cacheB.cached += ev.cached_tokens;
  cacheB.cacheWrite += ev.cache_write_tokens;
  cacheB.uncachedInput += ev.input_tokens;
  cacheB.prompt += promptTokens;
  cacheB.requests += 1;
  if (promptTokens > 0) cacheB.promptRequests += 1;

  // Daily rhythm & 7x24 heatmap
  let dayRow = state.dailyMap.get(dt.dayKey);
  if (!dayRow) {
    dayRow = { date: dt.dayKey, requests: 0, tokens: 0, modelTokens: new Map() };
    state.dailyMap.set(dt.dayKey, dayRow);
  }
  dayRow.requests += 1;
  dayRow.tokens += ev.total_tokens;
  dayRow.modelTokens.set(baseModel, (dayRow.modelTokens.get(baseModel) ?? 0) + ev.total_tokens);

  // Monthly evolution
  let moEvo = state.monthlyEvolutionMap.get(dt.monthKey);
  if (!moEvo) {
    moEvo = { month: dt.monthKey, tokens: 0, requests: 0, cached: 0, prompt: 0, deepEffortRequests: 0, modelTokens: new Map() };
    state.monthlyEvolutionMap.set(dt.monthKey, moEvo);
  }
  moEvo.tokens += ev.total_tokens;
  moEvo.requests += 1;
  moEvo.cached += ev.cached_tokens;
  moEvo.prompt += promptTokens;
  if (isDeepEffort) moEvo.deepEffortRequests += 1;
  moEvo.modelTokens.set(baseModel, (moEvo.modelTokens.get(baseModel) ?? 0) + ev.total_tokens);

  const hour = dt.hour;
  const dow = dt.dow;
  const isWeekend = dow === 0 || dow === 6;
  state.hourlyRequests[hour]! += 1;
  state.hourlyTokens[hour]! += ev.total_tokens;
  state.heatmapRequests[dow]![hour]! += 1;
  state.heatmapTokens[dow]![hour]! += ev.total_tokens;

  if (isWeekend) {
    state.weekendDates.add(dt.dayKey);
    state.weekendRequests += 1;
    state.weekendHourlyRequests[hour]! += 1;
    if (isDeepEffort) state.weekendDeepEffortRequests += 1;
    state.weekendModelTokens.set(baseModel, (state.weekendModelTokens.get(baseModel) ?? 0) + ev.total_tokens);
  } else {
    state.weekdayDates.add(dt.dayKey);
    state.weekdayRequests += 1;
    state.weekdayHourlyRequests[hour]! += 1;
    if (isDeepEffort) state.weekdayDeepEffortRequests += 1;
    state.weekdayModelTokens.set(baseModel, (state.weekdayModelTokens.get(baseModel) ?? 0) + ev.total_tokens);
  }

  // Order-independent bitmask for late-night (23:00-04:59) & early-bird (05:00-07:59)
  state.dayHourMask.set(dt.dayKey, (state.dayHourMask.get(dt.dayKey) ?? 0) | (1 << hour));
  if (hour === 23 || (hour >= 0 && hour <= 3)) {
    const offsetMin = ((hour - 5 + 24) % 24) * 60 + dt.minute;
    const prev = state.dayLateDirectCandidates.get(dt.dayKey);
    if (!prev || offsetMin > prev.offsetMin || (offsetMin === prev.offsetMin && baseModel.localeCompare(prev.model) < 0)) {
      state.dayLateDirectCandidates.set(dt.dayKey, { offsetMin, time: `${pad2(hour)}:${pad2(dt.minute)}`, date: dt.dayKey, model: baseModel });
    }
  } else if (hour === 4) {
    const offsetMin = ((hour - 5 + 24) % 24) * 60 + dt.minute;
    const minOfDay = hour * 60 + dt.minute;
    const prev = state.dayHour4Candidates.get(dt.dayKey);
    if (!prev) {
      const entry = { offsetMin, minOfDay, time: `${pad2(hour)}:${pad2(dt.minute)}`, date: dt.dayKey, model: baseModel };
      state.dayHour4Candidates.set(dt.dayKey, { latest: entry, earliest: entry });
    } else {
      const needLatest = offsetMin > prev.latest.offsetMin || (offsetMin === prev.latest.offsetMin && baseModel.localeCompare(prev.latest.model) < 0);
      const needEarliest = minOfDay < prev.earliest.minOfDay || (minOfDay === prev.earliest.minOfDay && baseModel.localeCompare(prev.earliest.model) < 0);
      if (needLatest || needEarliest) {
        const entry = { offsetMin, minOfDay, time: `${pad2(hour)}:${pad2(dt.minute)}`, date: dt.dayKey, model: baseModel };
        if (needLatest) prev.latest = entry;
        if (needEarliest) prev.earliest = entry;
      }
    }
  } else if (EARLY_BIRD_HOURS.has(hour)) {
    const minOfDay = hour * 60 + dt.minute;
    const prev = state.dayEarlyMorningCandidates.get(dt.dayKey);
    if (!prev || minOfDay < prev.minOfDay || (minOfDay === prev.minOfDay && baseModel.localeCompare(prev.model) < 0)) {
      state.dayEarlyMorningCandidates.set(dt.dayKey, { minOfDay, time: `${pad2(hour)}:${pad2(dt.minute)}`, date: dt.dayKey, model: baseModel });
    }
  }

  // Model totals & effort
  let mRow = state.modelTotals.get(baseModel);
  if (!mRow) {
    mRow = {
      tokens: 0,
      pricedTokens: 0,
      pricedRequests: 0,
      outputTokens: 0,
      requests: 0,
      promptRequests: 0,
      usd: 0,
      cached: 0,
      cacheWrite: 0,
      uncachedInput: 0,
      prompt: 0,
      sshTokens: 0,
      nightRequests: 0,
      effortDeep: 0,
      effortMedium: 0,
      effortLight: 0,
      effortUntagged: 0,
      speedTracker: new WeightedSpeedTracker(),
      ttftHist: new LogTtftHistogram(),
    };
    state.modelTotals.set(baseModel, mRow);
  }
  mRow.tokens += ev.total_tokens;
  if (ev.priced) {
    mRow.pricedTokens += ev.total_tokens;
    mRow.pricedRequests += 1;
  }
  mRow.outputTokens += ev.output_tokens;
  mRow.requests += 1;
  if (promptTokens > 0) mRow.promptRequests += 1;
  if (ev.priced) mRow.usd += ev.usd;
  mRow.cached += ev.cached_tokens;
  mRow.cacheWrite += ev.cache_write_tokens;
  mRow.uncachedInput += ev.input_tokens;
  mRow.prompt += promptTokens;
  if (ev.env_kind === 'ssh') mRow.sshTokens += ev.total_tokens;
  if (LATE_NIGHT_HOURS.has(hour)) mRow.nightRequests += 1;

  const trendKey = state.trendGranularity === 'week' ? dt.weekKey : dt.monthKey;
  const trendLabel = state.trendGranularity === 'week' ? dt.weekLabel : dt.monthKey;
  let tBucket = state.modelTrendBuckets.get(trendKey);
  if (!tBucket) {
    tBucket = { label: trendLabel, total: 0, requests: 0, byModel: new Map() };
    state.modelTrendBuckets.set(trendKey, tBucket);
  }
  tBucket.total += ev.total_tokens;
  tBucket.requests += 1;
  tBucket.byModel.set(baseModel, (tBucket.byModel.get(baseModel) ?? 0) + ev.total_tokens);

  const effortKey = effort ?? 'default';
  let eRow = state.effortMap.get(effortKey);
  if (!eRow) {
    eRow = { requests: 0, tokens: 0 };
    state.effortMap.set(effortKey, eRow);
  }
  eRow.requests += 1;
  eRow.tokens += ev.total_tokens;

  if (effort !== null) {
    state.taggedEffortRequests += 1;
    if (DEEP_THINKING_EFFORTS.has(effort)) {
      state.deepEffortRequests += 1;
      mRow.effortDeep += 1;
    } else if (MEDIUM_THINKING_EFFORTS.has(effort)) {
      state.mediumEffortRequests += 1;
      mRow.effortMedium += 1;
    } else {
      state.lightEffortRequests += 1;
      mRow.effortLight += 1;
    }
  } else {
    mRow.effortUntagged += 1;
  }

  // Velocity & TTFT aligned 100% to src/usage-speed.ts
  const speedInput = {
    output_tokens: ev.output_tokens,
    streaming_duration_seconds: ev.streaming_duration_seconds ?? undefined,
  };
  const validSpeed = computeEventOutputTps(speedInput) !== null;
  const validTtft =
    typeof ev.ttft_seconds === 'number' &&
    Number.isFinite(ev.ttft_seconds) &&
    ev.ttft_seconds > 0 &&
    ev.ttft_seconds <= MAX_VALID_TTFT_SECONDS;

  const effortGroup = isDeepEffort ? state.effortSpeed.deep : state.effortSpeed.standard;
  effortGroup.requests += 1;
  effortGroup.outputTokens += ev.output_tokens;

  if (validSpeed || validTtft) {
    let vBucket = state.velocityBuckets.get(bucketKey);
    if (!vBucket) {
      vBucket = { label: bucketLabel, speedTracker: new WeightedSpeedTracker(), ttftHist: new LogTtftHistogram() };
      state.velocityBuckets.set(bucketKey, vBucket);
    }
    const slot = state.timeSlots[Math.floor(hour / 3)]!;
    slot.modelCounts.set(baseModel, (slot.modelCounts.get(baseModel) ?? 0) + 1);
    if (validSpeed) {
      state.globalSpeedTracker.add(speedInput);
      mRow.speedTracker.add(speedInput);
      vBucket.speedTracker.add(speedInput);
      effortGroup.speedTracker.add(speedInput);
      slot.speedTracker.add(speedInput);
    }
    if (validTtft) {
      const ttft = ev.ttft_seconds!;
      state.globalTtftHist.add(ttft);
      mRow.ttftHist.add(ttft);
      vBucket.ttftHist.add(ttft);
      effortGroup.ttftHist.add(ttft);
      slot.ttftHist.add(ttft);
    }
    if (validSpeed && validTtft) {
      state.pairedWaitSampleCount += 1;
      state.pairedTtftSeconds += ev.ttft_seconds!;
      state.pairedStreamingSeconds += ev.streaming_duration_seconds!;
    }
  }

  // Track unambiguous email -> account_id mapping for D16 session identity reconciliation
  const rawEvAccId = typeof ev.account_id === 'string' ? ev.account_id.trim() : '';
  const rawEvEmail = typeof ev.account_email_lower === 'string' ? ev.account_email_lower.trim().toLowerCase() : '';
  if (rawEvAccId && rawEvEmail) {
    let idSet = state.emailToAccountIds.get(rawEvEmail);
    if (!idSet) {
      idSet = new Set();
      state.emailToAccountIds.set(rawEvEmail, idSet);
    }
    idSet.add(rawEvAccId);
  }

  // Session depth & multi-host footprint (strict account+env scoped key, zero cross-account collision)
  const groupKey = resolveCachedSessionGroupKey(state, ev);
  if (groupKey) {
    const nulIdx = groupKey.indexOf('\0');
    const envScope = nulIdx >= 0 ? groupKey.slice(0, nulIdx) : (ev.env_kind === 'ssh' ? `ssh:${(ev.env_id || 'remote').trim()}` : 'local');
    const baseSessionKey = nulIdx >= 0 ? groupKey.slice(nulIdx + 1) : groupKey;
    const accScope = rawEvAccId
      ? `id:${rawEvAccId}`
      : rawEvEmail
        ? `email:${rawEvEmail}`
        : 'anon';
    const sessionKey = `${accScope}\0${groupKey}`;
    if (state.streamOrderedBySessionGroup) {
      if (state.currentSessionGroupKey !== null && groupKey !== state.currentSessionGroupKey) {
        flushActiveSessions(state);
      }
      state.currentSessionGroupKey = groupKey;
    }
    let sess = state.sessions.get(sessionKey);
    if (!sess) {
      const initiallyTruncated =
        !state.streamOrderedBySessionGroup &&
        state.evictedSessionBoundaryKey !== null &&
        sessionKey >= state.evictedSessionBoundaryKey;
      sess = {
        key: sessionKey,
        accountId: rawEvAccId,
        emailLower: rawEvEmail,
        envScope,
        baseKey: baseSessionKey,
        turns: 0,
        tokens: 0,
        usd: 0,
        promptTokens: 0,
        cachedTokens: 0,
        firstTs: ev.timestamp,
        lastTs: ev.timestamp,
        envKind: ev.env_kind,
        isWeekend,
        modelTokens: new Map(),
        events: [],
        eventsTruncated: initiallyTruncated,
      };
      state.sessions.set(sessionKey, sess);
    }
    sess.turns += 1;
    sess.tokens += ev.total_tokens;
    if (ev.priced) sess.usd += ev.usd;
    sess.promptTokens += promptTokens;
    sess.cachedTokens += ev.cached_tokens;
    if (ev.timestamp < sess.firstTs) {
      sess.firstTs = ev.timestamp;
      sess.isWeekend = isWeekend;
    }
    if (ev.timestamp > sess.lastTs) sess.lastTs = ev.timestamp;
    sess.modelTokens.set(baseModel, (sess.modelTokens.get(baseModel) ?? 0) + ev.total_tokens);
    if (typeof ev.turn_index === 'number' && Number.isSafeInteger(ev.turn_index) && ev.turn_index > 0) {
      if (!sess.turnTasks) sess.turnTasks = new Map();
      let tt = sess.turnTasks.get(ev.turn_index);
      if (!tt) {
        tt = {
          turnIndex: ev.turn_index,
          activeSec: 0,
          fallbackModelSec: 0,
          llmSteps: 0,
          toolCalls: 0,
          tokens: 0,
          usd: 0,
          lastTs: ev.timestamp,
          modelTokens: new Map(),
        };
        sess.turnTasks.set(ev.turn_index, tt);
      }
      tt.llmSteps += 1;
      tt.tokens += ev.total_tokens;
      if (ev.priced) tt.usd += ev.usd;
      if (ev.timestamp > tt.lastTs) tt.lastTs = ev.timestamp;
      tt.modelTokens.set(baseModel, (tt.modelTokens.get(baseModel) ?? 0) + ev.total_tokens);
      if (
        typeof ev.turn_active_seconds === 'number' &&
        Number.isFinite(ev.turn_active_seconds) &&
        ev.turn_active_seconds > tt.activeSec &&
        ev.turn_active_seconds <= 86400
      ) {
        tt.activeSec = ev.turn_active_seconds;
      }
      if (
        typeof ev.turn_tool_calls === 'number' &&
        Number.isSafeInteger(ev.turn_tool_calls) &&
        ev.turn_tool_calls > tt.toolCalls
      ) {
        tt.toolCalls = ev.turn_tool_calls;
      }
      const evTtft = typeof ev.ttft_seconds === 'number' && Number.isFinite(ev.ttft_seconds) && ev.ttft_seconds > 0 && ev.ttft_seconds <= MAX_VALID_TTFT_SECONDS ? ev.ttft_seconds : 0;
      const evStream = typeof ev.streaming_duration_seconds === 'number' && Number.isFinite(ev.streaming_duration_seconds) && ev.streaming_duration_seconds > 0 && ev.streaming_duration_seconds <= 86400 ? ev.streaming_duration_seconds : 0;
      if (evTtft + evStream > 0) {
        tt.fallbackModelSec = Math.min(86400, tt.fallbackModelSec + evTtft + evStream);
      }
    }
    if (!sess.eventsTruncated) {
      if (sess.events.length < MAX_STORED_EVENTS_PER_SESSION) {
        // D13: Unify non-negative safe-integer generation_index check with event_index projection
        const hasGen = typeof ev.generation_index === 'number' && Number.isSafeInteger(ev.generation_index) && ev.generation_index >= 0;
        sess.events.push({
          ts: ev.timestamp,
          gen: hasGen ? ev.generation_index! : 0,
          hasGen,
          sourceId: ev.source_id || '',
          model: baseModel,
          effort,
          promptTokens,
          cachedTokens: ev.cached_tokens,
          cacheWriteTokens: ev.cache_write_tokens,
        });
        state.totalStoredSessionEvents += 1;
        // P1-02: In non-grouped mode, retain a generous soft buffer while streaming so an overflowing
        // >8192-turn session cannot prematurely evict valid smaller sessions before it self-truncates.
        // Exact deterministic lexical trimming to MAX_TOTAL_STORED_SESSION_EVENTS runs once at flush.
        if (!state.streamOrderedBySessionGroup && state.totalStoredSessionEvents > MAX_TOTAL_STORED_SESSION_EVENTS_SOFT_CAP) {
          evictLargestSessionKeysToBudget(state, MAX_TOTAL_STORED_SESSION_EVENTS + 32_768);
        }
      } else {
        // D17/D23: Exceeded per-session retention limit; discard partial prefix so sequence stats remain order-independent
        state.totalStoredSessionEvents = Math.max(0, state.totalStoredSessionEvents - sess.events.length);
        sess.eventsTruncated = true;
        sess.events.length = 0;
      }
    }
  } else {
    state.untrackedSessionRequests += 1;
  }

  if (ev.env_kind === 'ssh') {
    state.sshTokens += ev.total_tokens;
    state.sshRequests += 1;
    if (ev.env_id) state.sshHostIds.add(ev.env_id);
    state.sshModelTokens.set(baseModel, (state.sshModelTokens.get(baseModel) ?? 0) + ev.total_tokens);
  } else {
    state.localTokens += ev.total_tokens;
    state.localRequests += 1;
  }
}
