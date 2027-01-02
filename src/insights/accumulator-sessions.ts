import { formatLocalDate } from '../usage-aggregate.js';
import {
  CACHE_TTL_GAP_SECONDS,
  DEEP_THINKING_EFFORTS,
  MAX_STORED_EVENTS_PER_SESSION,
  MAX_TOTAL_STORED_SESSION_EVENTS,
} from './constants.js';
import { round1, round2 } from './helpers-format.js';
import { resolveDisplayModelName, sanitizePublicModelId } from './helpers-sanitize.js';
import type {
  InsightsAccumulatorState,
  InternalSession,
  OrderedSessionAnalytics,
} from './accumulator-state.js';
import type { ModelHandoffPair, SessionDepthBucket } from './types.js';

/**
 * D16: Merge email-only historical sessions into their canonical `id:...` session ONLY when
 * a strict unambiguous 1-to-1 email -> account_id mapping exists.
 */
export function reconcileEmailOnlySessions(state: InsightsAccumulatorState): void {
  const toMerge: Array<{ fromKey: string; targetKey: string; soleId: string; fromSess: InternalSession }> = [];
  for (const [key, sess] of state.sessions.entries()) {
    if (sess.accountId || !sess.emailLower) continue;
    const mappedIds = state.emailToAccountIds.get(sess.emailLower);
    if (!mappedIds || mappedIds.size !== 1) continue;
    const soleId = [...mappedIds][0]!;
    const targetKey = `id:${soleId}\0${sess.envScope}\0${sess.baseKey}`;
    if (targetKey !== key) {
      toMerge.push({ fromKey: key, targetKey, soleId, fromSess: sess });
    }
  }
  for (const { fromKey, targetKey, soleId, fromSess } of toMerge) {
    if (state.preWindowPromptSessionKeys.has(fromKey)) {
      state.preWindowPromptSessionKeys.add(targetKey);
    }
    state.sessions.delete(fromKey);
    const existing = state.sessions.get(targetKey);
    if (!existing) {
      fromSess.key = targetKey;
      fromSess.accountId = soleId;
      state.sessions.set(targetKey, fromSess);
      continue;
    }
    existing.turns += fromSess.turns;
    existing.tokens += fromSess.tokens;
    existing.usd += fromSess.usd;
    existing.promptTokens += fromSess.promptTokens;
    existing.cachedTokens += fromSess.cachedTokens;
    if (fromSess.firstTs < existing.firstTs) {
      existing.firstTs = fromSess.firstTs;
      existing.isWeekend = fromSess.isWeekend;
    }
    if (fromSess.lastTs > existing.lastTs) {
      existing.lastTs = fromSess.lastTs;
    }
    for (const [m, tok] of fromSess.modelTokens.entries()) {
      existing.modelTokens.set(m, (existing.modelTokens.get(m) ?? 0) + tok);
    }
    if (fromSess.turnTasks && fromSess.turnTasks.size > 0) {
      if (!existing.turnTasks) existing.turnTasks = new Map();
      for (const [turnIdx, srcTask] of fromSess.turnTasks.entries()) {
        const dstTask = existing.turnTasks.get(turnIdx);
        if (!dstTask) {
          existing.turnTasks.set(turnIdx, {
            ...srcTask,
            modelTokens: new Map(srcTask.modelTokens),
          });
        } else {
          dstTask.activeSec = Math.max(dstTask.activeSec, srcTask.activeSec);
          dstTask.fallbackModelSec += srcTask.fallbackModelSec;
          dstTask.llmSteps += srcTask.llmSteps;
          dstTask.toolCalls = Math.max(dstTask.toolCalls, srcTask.toolCalls);
          dstTask.tokens += srcTask.tokens;
          dstTask.usd += srcTask.usd;
          dstTask.lastTs = Math.max(dstTask.lastTs, srcTask.lastTs);
          for (const [m, tok] of srcTask.modelTokens.entries()) {
            dstTask.modelTokens.set(m, (dstTask.modelTokens.get(m) ?? 0) + tok);
          }
        }
      }
    }
    if (existing.eventsTruncated || fromSess.eventsTruncated || existing.events.length + fromSess.events.length > MAX_STORED_EVENTS_PER_SESSION) {
      existing.eventsTruncated = true;
      existing.events.length = 0;
    } else {
      existing.events.push(...fromSess.events);
    }
  }
}

/**
 * P1-02: Batch-evict lexically largest sessions down to `targetBudget` in O(S log S) instead of O(N*S),
 * tightening `evictedSessionBoundaryKey` only when the soft buffer actually overflows.
 */
export function evictLargestSessionKeysToBudget(state: InsightsAccumulatorState, targetBudget: number): void {
  const candidates: InternalSession[] = [];
  for (const s of state.sessions.values()) {
    if (!s.eventsTruncated && s.events.length > 0) {
      candidates.push(s);
    }
  }
  candidates.sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0));
  for (const victim of candidates) {
    if (state.totalStoredSessionEvents <= targetBudget) break;
    state.totalStoredSessionEvents = Math.max(0, state.totalStoredSessionEvents - victim.events.length);
    victim.eventsTruncated = true;
    victim.events.length = 0;
    if (state.evictedSessionBoundaryKey === null || victim.key < state.evictedSessionBoundaryKey) {
      state.evictedSessionBoundaryKey = victim.key;
    }
  }
}

export function consumeCompletedSession(state: InsightsAccumulatorState, sess: InternalSession): void {
  state.trackedSessionsCount += 1;
  state.trackedRequestsCount += sess.turns;
  state.trackedTokensCount += sess.tokens;
  if (sess.isWeekend) {
    state.weSessionCount += 1;
    state.weSessionTurnsSum += sess.turns;
  } else {
    state.wdSessionCount += 1;
    state.wdSessionTurnsSum += sess.turns;
  }

  state.allTurnsHist.set(sess.turns, (state.allTurnsHist.get(sess.turns) ?? 0) + 1);
  if (sess.envKind === 'ssh') {
    state.sshSessionsCount += 1;
    state.sshSessionsTurnsSum += sess.turns;
    state.sshTurnsHist.set(sess.turns, (state.sshTurnsHist.get(sess.turns) ?? 0) + 1);
  } else {
    state.localSessionsCount += 1;
    state.localSessionsTurnsSum += sess.turns;
    state.localTurnsHist.set(sess.turns, (state.localTurnsHist.get(sess.turns) ?? 0) + 1);
  }

  const bKey: SessionDepthBucket['id'] =
    sess.turns <= 5 ? 'short' : sess.turns <= 20 ? 'medium' : sess.turns <= 60 ? 'long' : 'deep';
  state.sessionBucketAgg[bKey].sessions += 1;
  state.sessionBucketAgg[bKey].tokens += sess.tokens;
  state.sessionBucketAgg[bKey].prompt += sess.promptTokens;
  state.sessionBucketAgg[bKey].cached += sess.cachedTokens;

  // Primary model of session (D20 deterministic tie-breaker)
  let primaryModel = '';
  let primaryTok = -1;
  for (const [m, tok] of sess.modelTokens.entries()) {
    if (tok > primaryTok || (tok === primaryTok && (primaryModel === '' || m.localeCompare(primaryModel) < 0))) {
      primaryTok = tok;
      primaryModel = m;
    }
  }
  if (primaryModel) {
    let mStats = state.modelSessionStats.get(primaryModel);
    if (!mStats) {
      mStats = { sessions: 0, turnsSum: 0, tokensSum: 0, deepSessions: 0, turnsHist: new Map() };
      state.modelSessionStats.set(primaryModel, mStats);
    }
    mStats.sessions += 1;
    mStats.turnsSum += sess.turns;
    mStats.tokensSum += sess.tokens;
    if (sess.turns >= 21) mStats.deepSessions += 1;
    mStats.turnsHist.set(sess.turns, (mStats.turnsHist.get(sess.turns) ?? 0) + 1);
  }

  // Maintain Top-3 deepest sessions in O(1) memory without allocating candidate objects for every session
  const shouldConsiderTop =
    state.topSessionCandidates.length < 3 ||
    (() => {
      const worst = state.topSessionCandidates[state.topSessionCandidates.length - 1]!;
      return (
        sess.turns > worst.turns ||
        (sess.turns === worst.turns && sess.tokens > worst.tokens) ||
        (sess.turns === worst.turns && sess.tokens === worst.tokens && sess.key.localeCompare(worst._sortKey) < 0)
      );
    })();
  if (shouldConsiderTop) {
    state.topSessionCandidates.push({
      _sortKey: sess.key,
      turns: sess.turns,
      tokens: sess.tokens,
      usd: round2(sess.usd),
      date: formatLocalDate(new Date(sess.lastTs * 1000)),
      duration_sec: Math.max(0, sess.lastTs - sess.firstTs),
      cache_hit_rate_pct: sess.promptTokens > 0 ? round1((sess.cachedTokens / sess.promptTokens) * 100) : 0,
      top_model: primaryModel ? resolveDisplayModelName(primaryModel) : '',
      env_kind: sess.envKind,
    });
    state.topSessionCandidates.sort(
      (a, b) => b.turns - a.turns || b.tokens - a.tokens || a._sortKey.localeCompare(b._sortKey)
    );
    if (state.topSessionCandidates.length > 3) {
      state.topSessionCandidates.length = 3;
    }
  }

  // Reduce single-turn tasks into O(1) Top-5 candidates (sorted by HUD-parity active duration)
  if (sess.turnTasks && sess.turnTasks.size > 0) {
    for (const tt of sess.turnTasks.values()) {
      const effectiveSec = round1(tt.activeSec > 0 ? tt.activeSec : tt.fallbackModelSec);
      if (!Number.isFinite(effectiveSec) || effectiveSec <= 0) continue;
      state.trackedTasksCount += 1;
      const sortKey = `${sess.key}#t${tt.turnIndex}`;
      const shouldConsiderTask =
        state.topTaskCandidates.length < 5 ||
        (() => {
          const worst = state.topTaskCandidates[state.topTaskCandidates.length - 1]!;
          return (
            effectiveSec > worst.duration_sec ||
            (effectiveSec === worst.duration_sec && tt.tokens > worst.tokens) ||
            (effectiveSec === worst.duration_sec && tt.tokens === worst.tokens && tt.llmSteps > worst.llm_steps) ||
            (effectiveSec === worst.duration_sec && tt.tokens === worst.tokens && tt.llmSteps === worst.llm_steps && sortKey.localeCompare(worst._sortKey) < 0)
          );
        })();
      if (shouldConsiderTask) {
        let taskModel = '';
        let taskModelTok = -1;
        for (const [m, tok] of tt.modelTokens.entries()) {
          if (tok > taskModelTok || (tok === taskModelTok && (taskModel === '' || m.localeCompare(taskModel) < 0))) {
            taskModelTok = tok;
            taskModel = m;
          }
        }
        state.topTaskCandidates.push({
          _sortKey: sortKey,
          duration_sec: effectiveSec,
          llm_steps: tt.llmSteps,
          tool_calls: tt.toolCalls,
          tokens: tt.tokens,
          usd: round2(tt.usd),
          date: formatLocalDate(new Date(tt.lastTs * 1000)),
          top_model: taskModel ? resolveDisplayModelName(taskModel) : '',
          env_kind: sess.envKind,
        });
        state.topTaskCandidates.sort(
          (a, b) =>
            b.duration_sec - a.duration_sec ||
            b.tokens - a.tokens ||
            b.llm_steps - a.llm_steps ||
            a._sortKey.localeCompare(b._sortKey)
        );
        if (state.topTaskCandidates.length > 5) {
          state.topTaskCandidates.length = 5;
        }
      }
    }
    sess.turnTasks.clear();
  }

  if (sess.modelTokens.size >= 2) {
    state.multiModelSessionsCount += 1;
  }

  if (state.skipSessionEvents) {
    return;
  }

  // D17: Skip order-dependent sequential stats when a session exceeded retention limit
  if (sess.eventsTruncated) {
    state.truncatedLongSessionsCount += 1;
    return;
  }

  // D13: Strict weak ordering comparator (transitive across same-second cross-source events)
  const ordered = sess.events.length > 1
    ? [...sess.events].sort((a, b) =>
        a.ts - b.ts ||
        a.sourceId.localeCompare(b.sourceId) ||
        (Number(a.hasGen) - Number(b.hasGen)) ||
        (a.hasGen && b.hasGen ? a.gen - b.gen : 0) ||
        a.model.localeCompare(b.model) ||
        a.promptTokens - b.promptTokens ||
        a.cachedTokens - b.cachedTokens,
      )
    : sess.events;

  // D14: If this session already had a prompt-bearing request before the report window started,
  // treat the first in-window prompt as a warm continuation rather than a cold start.
  let seenPromptRequest = state.preWindowPromptSessionKeys.has(sess.key);
  // D13: If earliest timestamp contains multiple prompt-bearing events whose relative order cannot be established
  // (cross-source same-second or missing generation_index), exclude that ambiguous initial tie group from cold/warm tally.
  let ambiguousInitialPromptTs: number | null = null;
  if (!seenPromptRequest && ordered.length > 1) {
    const firstPromptEv = ordered.find(e => e.promptTokens > 0);
    if (firstPromptEv) {
      const sameTsPrompts = ordered.filter(e => e.ts === firstPromptEv.ts && e.promptTokens > 0);
      if (sameTsPrompts.length > 1) {
        const firstSrc = sameTsPrompts[0]!.sourceId;
        const strictlySortable = sameTsPrompts.every((e, idx) =>
          e.sourceId === firstSrc && e.hasGen && (idx === 0 || e.gen > sameTsPrompts[idx - 1]!.gen),
        );
        if (!strictlySortable) {
          ambiguousInitialPromptTs = firstPromptEv.ts;
        }
      }
    }
  }
  for (let i = 0; i < ordered.length; i++) {
    const cur = ordered[i]!;
    // D19/D13/D14: Cold start is the FIRST strictly ordered request in the session that has promptTokens > 0
    if (cur.promptTokens > 0) {
      if (ambiguousInitialPromptTs !== null && cur.ts === ambiguousInitialPromptTs) {
        seenPromptRequest = true;
      } else {
        state.orderedPromptRequestsCount += 1;
        if (!seenPromptRequest) {
          seenPromptRequest = true;
          state.coldStartRequestsCount += 1;
        } else {
          state.warmPromptSum += cur.promptTokens;
          state.warmCachedSum += cur.cachedTokens;
        }
      }
    }
    if (i > 0) {
      const prev = ordered[i - 1]!;
      // D20: Only emit directed transitions when temporal order is supported by ts or same-source generation_index
      const strictlyOrdered =
        cur.ts > prev.ts ||
        (cur.ts === prev.ts && prev.hasGen && cur.hasGen && prev.sourceId === cur.sourceId && cur.gen > prev.gen);
      if (strictlyOrdered) {
        if (cur.model !== prev.model) {
          state.totalHandoffsCount += 1;
          const pairKey = `${prev.model}=>${cur.model}`;
          const existing = state.handoffCounts.get(pairKey);
          if (existing) existing.count += 1;
          else state.handoffCounts.set(pairKey, { from: prev.model, to: cur.model, count: 1 });
        }
        const prevDeep = prev.effort !== null && DEEP_THINKING_EFFORTS.has(prev.effort);
        const curDeep = cur.effort !== null && DEEP_THINKING_EFFORTS.has(cur.effort);
        if (!prevDeep && curDeep) {
          state.effortEscalationsCount += 1;
        }
        const gapSec = cur.ts - prev.ts;
        if (gapSec > CACHE_TTL_GAP_SECONDS && cur.promptTokens > 0) {
          const hitRatio = cur.cachedTokens / cur.promptTokens;
          if (hitRatio < 0.25 || cur.cacheWriteTokens > cur.cachedTokens) {
            state.ttlExpiryEventsCount += 1;
          }
        }
      }
    }
  }
}

export function flushActiveSessions(state: InsightsAccumulatorState): void {
  if (state.sessions.size === 0) return;
  reconcileEmailOnlySessions(state);
  if (!state.streamOrderedBySessionGroup && state.totalStoredSessionEvents > MAX_TOTAL_STORED_SESSION_EVENTS) {
    // Exact deterministic lexical prefix retention after all >8192-turn sessions have self-truncated.
    const eligible: InternalSession[] = [];
    for (const s of state.sessions.values()) {
      if (!s.eventsTruncated && s.events.length > 0) eligible.push(s);
    }
    eligible.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    let kept = 0;
    let overBudget = false;
    for (const s of eligible) {
      if (!overBudget && kept + s.events.length <= MAX_TOTAL_STORED_SESSION_EVENTS) {
        kept += s.events.length;
      } else {
        overBudget = true;
        s.eventsTruncated = true;
        s.events.length = 0;
      }
    }
    state.totalStoredSessionEvents = kept;
  }
  for (const sess of state.sessions.values()) {
    consumeCompletedSession(state, sess);
  }
  state.sessions.clear();
  state.totalStoredSessionEvents = 0;
}

/** Finalize ordered per-session analytics from incrementally reduced session state. */
export function analyzeOrderedSessions(state: InsightsAccumulatorState): OrderedSessionAnalytics {
  flushActiveSessions(state);

  const handoffPairs: ModelHandoffPair[] = [...state.handoffCounts.values()]
    .sort((a, b) => b.count - a.count || a.from.localeCompare(b.from) || a.to.localeCompare(b.to))
    .slice(0, 5)
    .map(p => ({
      from_model: sanitizePublicModelId(p.from),
      from_display_name: state.reportModelLabelResolver(p.from),
      to_model: sanitizePublicModelId(p.to),
      to_display_name: state.reportModelLabelResolver(p.to),
      count: p.count,
      share_pct: state.totalHandoffsCount > 0 ? round1((p.count / state.totalHandoffsCount) * 100) : 0,
    }));

  return {
    trackedSessions: state.trackedSessionsCount,
    truncatedLongSessions: state.truncatedLongSessionsCount,
    multiModelSessions: state.multiModelSessionsCount,
    multiModelSessionPct: state.trackedSessionsCount > 0 ? round1((state.multiModelSessionsCount / state.trackedSessionsCount) * 100) : 0,
    effortEscalations: state.effortEscalationsCount,
    handoffPairs,
    warmHitRatePct: state.warmPromptSum > 0 ? round1((state.warmCachedSum / state.warmPromptSum) * 100) : null,
    coldStartRequestPct: state.orderedPromptRequestsCount > 0 ? round1((state.coldStartRequestsCount / state.orderedPromptRequestsCount) * 100) : 0,
    ttlExpiryEvents: state.ttlExpiryEventsCount,
    modelSessionStats: state.modelSessionStats,
  };
}
