import type { QuotaCycleSnapshotRow } from '../quota-cycle-snapshots.js';
import { QUOTA_VALUE_MIN_USED_PCT } from './constants.js';
import { matchesInsightAccountFilter } from './helpers-format.js';
import { modelMatchesInsightQuotaPool } from './helpers-pricing.js';
import type {
  ActiveCycleMatcher,
  DeferredQuotaEvent,
  IndexedMatcherBucket,
  InsightsAccumulatorState,
} from './accumulator-state.js';
import type { InsightsPreloadedMeta } from './types.js';

export function observeQuotaIdentityPair(state: InsightsAccumulatorState, rawAccId: string, rawAccEmail: string): void {
  const accId = (rawAccId || '').trim();
  const accEmail = (rawAccEmail || '').trim().toLowerCase();
  if (!accId || !accEmail) return;
  let ids = state.quotaEmailToIds.get(accEmail);
  if (!ids) {
    ids = new Set<string>();
    state.quotaEmailToIds.set(accEmail, ids);
  }
  ids.add(accId);
  if (ids.size > 1) state.quotaIdentityConflictEmails.add(accEmail);

  let emails = state.quotaIdToEmails.get(accId);
  if (!emails) {
    emails = new Set<string>();
    state.quotaIdToEmails.set(accId, emails);
  }
  emails.add(accEmail);
  if (emails.size > 1) state.quotaIdentityConflictIds.add(accId);
}

export function resolveCanonicalQuotaAccount(
  state: InsightsAccumulatorState,
  rawAccId: string,
  rawAccEmail: string,
): {
  canonicalId: string;
  canonicalEmail: string;
  scopeKey: string;
} {
  let canonicalId = (rawAccId || '').trim();
  let canonicalEmail = (rawAccEmail || '').trim().toLowerCase();
  if (!canonicalId && canonicalEmail && !state.quotaIdentityConflictEmails.has(canonicalEmail)) {
    const ids = state.quotaEmailToIds.get(canonicalEmail);
    if (ids && ids.size === 1) {
      const [onlyId] = ids;
      if (onlyId && !state.quotaIdentityConflictIds.has(onlyId)) {
        canonicalId = onlyId;
      }
    }
  }
  if (canonicalId && !canonicalEmail && !state.quotaIdentityConflictIds.has(canonicalId)) {
    const emails = state.quotaIdToEmails.get(canonicalId);
    if (emails && emails.size === 1) {
      const [onlyEmail] = emails;
      if (onlyEmail && !state.quotaIdentityConflictEmails.has(onlyEmail)) {
        canonicalEmail = onlyEmail;
      }
    }
  }
  // E03: Match resolveScopedSessionKey priority (account_id first, then email) so ID-only and ID+email rows unify
  const scopeKey = canonicalId ? `id:${canonicalId}` : canonicalEmail ? `email:${canonicalEmail}` : 'anon';
  return { canonicalId, canonicalEmail, scopeKey };
}

export function rebuildQuotaMatcherIndexes(state: InsightsAccumulatorState): void {
  state.matchersByEmail.clear();
  state.matchersByAccountId.clear();
  const rawByEmail = new Map<string, ActiveCycleMatcher[]>();
  const rawById = new Map<string, ActiveCycleMatcher[]>();
  for (const matcher of state.cycleMatchers) {
    // D02: Do not index matchers by a conflicting email (shared across multiple distinct non-empty account IDs)
    if (matcher.accountEmailLower && !state.quotaIdentityConflictEmails.has(matcher.accountEmailLower)) {
      const list = rawByEmail.get(matcher.accountEmailLower) ?? [];
      list.push(matcher);
      rawByEmail.set(matcher.accountEmailLower, list);
    }
    if (matcher.accountId) {
      const list = rawById.get(matcher.accountId) ?? [];
      list.push(matcher);
      rawById.set(matcher.accountId, list);
    }
  }
  // D23: Sort per-account matchers by cycle_start_sec ASC and build prefixMaxPeak for O(log S) lookup + early break
  const buildBucket = (list: ActiveCycleMatcher[]): IndexedMatcherBucket => {
    list.sort((a, b) => a.snapshot.cycle_start_sec - b.snapshot.cycle_start_sec || a.snapshot.cycle_reset_sec - b.snapshot.cycle_reset_sec);
    const prefixMaxPeak = new Array<number>(list.length);
    let runningMax = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < list.length; i++) {
      const p = list[i]!.snapshot.peak_observed_at;
      if (p > runningMax) runningMax = p;
      prefixMaxPeak[i] = runningMax;
    }
    return { matchers: list, prefixMaxPeak };
  };
  for (const [k, list] of rawByEmail.entries()) {
    state.matchersByEmail.set(k, buildBucket(list));
  }
  for (const [k, list] of rawById.entries()) {
    state.matchersByAccountId.set(k, buildBucket(list));
  }
}

export function mergeAdjacentFragmentSnapshots(
  state: InsightsAccumulatorState,
  snaps: QuotaCycleSnapshotRow[],
): QuotaCycleSnapshotRow[] {
  if (snaps.length <= 1) return snaps;
  const sorted = [...snaps].sort((a, b) => a.cycle_reset_sec - b.cycle_reset_sec);
  const out: QuotaCycleSnapshotRow[] = [];
  for (const snap of sorted) {
    const gapThreshold = snap.window_kind === '5h' ? 600 : 1800;
    const scopeA = resolveCanonicalQuotaAccount(state, snap.account_id, snap.account_email_lower).scopeKey;
    let merged = false;
    for (let i = out.length - 1; i >= 0; i--) {
      const prev = out[i]!;
      if (snap.cycle_reset_sec - prev.cycle_reset_sec > gapThreshold) break;
      const scopeB = resolveCanonicalQuotaAccount(state, prev.account_id, prev.account_email_lower).scopeKey;
      if (
        scopeA === scopeB &&
        prev.pool_key === snap.pool_key &&
        prev.window_kind === snap.window_kind &&
        snap.cycle_start_sec < prev.cycle_reset_sec &&
        Math.abs(snap.cycle_start_sec - prev.cycle_start_sec) <= gapThreshold * 2
      ) {
        const preferNewPeak = snap.max_used_pct > prev.max_used_pct ||
          (snap.max_used_pct === prev.max_used_pct && snap.last_observed_at >= prev.last_observed_at);
        // D08: Keep lifecycle window (cycle_reset_sec / latest_remaining_pct) from the latest credible observation,
        // independent of which fragment recorded the peak consumption.
        const useNewLifecycle = snap.last_observed_at > prev.last_observed_at ||
          (snap.last_observed_at === prev.last_observed_at && snap.cycle_reset_sec >= prev.cycle_reset_sec);
        const lifecycle = useNewLifecycle ? snap : prev;
        out[i] = {
          ...(preferNewPeak ? snap : prev),
          account_id: (preferNewPeak ? snap.account_id : prev.account_id) || prev.account_id || snap.account_id,
          account_email: (preferNewPeak ? snap.account_email : prev.account_email) || prev.account_email || snap.account_email,
          account_email_lower: (preferNewPeak ? snap.account_email_lower : prev.account_email_lower) || prev.account_email_lower || snap.account_email_lower,
          cycle_start_sec: Math.min(prev.cycle_start_sec, snap.cycle_start_sec),
          cycle_reset_sec: Math.max(lifecycle.cycle_reset_sec, Math.min(prev.cycle_reset_sec, snap.cycle_reset_sec)),
          latest_remaining_pct: lifecycle.latest_remaining_pct,
          first_observed_at: Math.min(prev.first_observed_at, snap.first_observed_at),
          last_observed_at: Math.max(prev.last_observed_at, snap.last_observed_at),
          peak_observed_at: snap.min_remaining_pct < prev.min_remaining_pct
            ? snap.peak_observed_at
            : prev.min_remaining_pct < snap.min_remaining_pct
              ? prev.peak_observed_at
              : Math.max(prev.peak_observed_at, snap.peak_observed_at),
          min_remaining_pct: Math.min(prev.min_remaining_pct, snap.min_remaining_pct),
          max_used_pct: Math.max(prev.max_used_pct, snap.max_used_pct),
          observation_count: prev.observation_count + snap.observation_count,
        };
        merged = true;
        break;
      }
    }
    if (!merged) out.push(snap);
  }
  return out;
}

export function initQuotaMatchers(
  state: InsightsAccumulatorState,
  snapshots: readonly QuotaCycleSnapshotRow[],
  preloadedMeta?: InsightsPreloadedMeta,
): void {
  if (preloadedMeta?.accountIdentityPairs) {
    for (const [aid, aem] of preloadedMeta.accountIdentityPairs) {
      observeQuotaIdentityPair(state, aid, aem);
    }
  }
  if (
    state.filterAccountId !== 'all' &&
    state.filterAccountId !== 'unattributed' &&
    !state.filterAccountId.includes('@') &&
    state.filterAccountEmailLower
  ) {
    observeQuotaIdentityPair(state, state.filterAccountId, state.filterAccountEmailLower);
  }
  if (preloadedMeta?.quotaSnapshotCounts) {
    state.hasPreloadedQuotaCounts = true;
    state.totalSnapshotCount = Math.max(0, preloadedMeta.quotaSnapshotCounts.totalSnapshotCount);
    state.filteredLowSampleCount = Math.max(0, preloadedMeta.quotaSnapshotCounts.filteredLowSampleCount);
  }

  // Deduplicate adjacent bucket-boundary fragment snapshots (same account + pool + window within 600s/1800s)
  const filteredSnaps: QuotaCycleSnapshotRow[] = [];
  for (const snap of snapshots) {
    if (!matchesInsightAccountFilter(snap.account_id, snap.account_email_lower, state.filterAccountId, state.filterAccountEmailLower)) {
      continue;
    }
    // Note: official quota pools are account-global across local + SSH; never drop snapshots by env filter
    if (snap.cycle_reset_sec <= snap.cycle_start_sec) continue;
    if (
      !Number.isFinite(snap.min_remaining_pct) || snap.min_remaining_pct < 0 || snap.min_remaining_pct > 100 ||
      !Number.isFinite(snap.max_used_pct) || snap.max_used_pct < 0 || snap.max_used_pct > 100 ||
      Math.abs((snap.min_remaining_pct + snap.max_used_pct) - 100) > 0.15
    ) {
      continue;
    }
    if (snap.peak_observed_at > snap.cycle_reset_sec + 60 || snap.peak_observed_at < snap.cycle_start_sec - 180) {
      continue;
    }
    // D06: Exclude snapshots whose observed peak or first observation occurred at or after the report as-of cutoff
    if (snap.first_observed_at >= state.effectiveEndExclusiveSec || snap.peak_observed_at >= state.effectiveEndExclusiveSec) {
      continue;
    }
    // D08: Half-open window [startSec, effectiveEndExclusiveSec) excludes cycles that already reset exactly at startSec
    if (state.startSec !== null && snap.cycle_reset_sec <= state.startSec) continue;
    if (snap.cycle_start_sec >= state.effectiveEndExclusiveSec) continue;
    observeQuotaIdentityPair(state, snap.account_id, snap.account_email_lower);
    filteredSnaps.push(snap);
  }

  const dedupedSnaps = mergeAdjacentFragmentSnapshots(state, filteredSnaps);
  let incompleteIdentity = false;
  for (const snap of dedupedSnaps) {
    if (!state.hasPreloadedQuotaCounts) {
      state.totalSnapshotCount += 1;
    }
    if (snap.max_used_pct < QUOTA_VALUE_MIN_USED_PCT) {
      if (!state.hasPreloadedQuotaCounts) {
        state.filteredLowSampleCount += 1;
      }
      continue;
    }
    const resolved = resolveCanonicalQuotaAccount(state, snap.account_id, snap.account_email_lower);
    const matcher: ActiveCycleMatcher = {
      snapshot: snap,
      accountId: resolved.canonicalId,
      accountEmailLower: resolved.canonicalEmail,
      accountScopeKey: resolved.scopeKey,
      poolUsd: 0,
      poolCacheReadSavedUsd: 0,
      poolCacheWritePremiumUsd: 0,
      poolTokens: 0,
      poolPricedTokens: 0,
      poolInputTokens: 0,
      poolCacheReadTokens: 0,
      poolCacheWriteTokens: 0,
      hasUnpriced: false,
      hasPriced: false,
    };
    if (!resolved.canonicalId || !resolved.canonicalEmail) {
      // D23: When event_index already preloaded complete identity pairs up to asOfExclusiveSec,
      // streaming events cannot uncover new 1:1 mappings, so avoid buffering into deferredQuotaEvents.
      if (!preloadedMeta?.accountIdentityPairsComplete) {
        incompleteIdentity = true;
        state.incompleteMatchers.push(matcher);
      }
    }
    state.cycleMatchers.push(matcher);
    if (snap.cycle_start_sec < state.minCycleStartSec) state.minCycleStartSec = snap.cycle_start_sec;
    if (snap.peak_observed_at > state.maxCyclePeakSec) state.maxCyclePeakSec = snap.peak_observed_at;
  }
  state.hasIncompleteIdentitySnapshots = incompleteIdentity;
  rebuildQuotaMatcherIndexes(state);
}

export function attributeEventToQuotaMatchers(state: InsightsAccumulatorState, ev: DeferredQuotaEvent): void {
  const resolved = resolveCanonicalQuotaAccount(state, ev.account_id, ev.account_email_lower);
  const emailCandidates = resolved.canonicalEmail ? state.matchersByEmail.get(resolved.canonicalEmail) : undefined;
  const idCandidates = resolved.canonicalId ? state.matchersByAccountId.get(resolved.canonicalId) : undefined;
  const seenMatchers = emailCandidates && idCandidates ? new Set<ActiveCycleMatcher>() : null;
  // P0-08: Both local scanner (`ChatStartMetadata.started_at`) and SSH (`chatStartMetadata.createdAt/startTime`)
  // record request START timestamps by default. Only subtract streaming duration when the timestamp is proven
  // to come from an end-time fallback (`timestamp_kind === 'end'`).
  const reqStartSec =
    ev.timestamp_kind === 'end' &&
    typeof ev.streaming_duration_seconds === 'number' &&
    Number.isFinite(ev.streaming_duration_seconds) &&
    ev.streaming_duration_seconds > 0
      ? ev.timestamp - Math.min(ev.streaming_duration_seconds, 120)
      : ev.timestamp;
  type CandidateChoice = {
    matcher: ActiveCycleMatcher;
    strictInWindow: boolean;
    distToWindow: number;
  };
  const bestByPoolWindow = new Map<string, CandidateChoice>();

  const inspectList = (bucket: IndexedMatcherBucket | undefined) => {
    if (!bucket || bucket.matchers.length === 0) return;
    const { matchers, prefixMaxPeak } = bucket;
    // D23: Binary search rightmost matcher where cycle_start_sec - 60 <= ev.timestamp, then scan backward until prefixMaxPeak < reqStartSec
    let lo = 0;
    let hi = matchers.length - 1;
    let right = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (matchers[mid]!.snapshot.cycle_start_sec - 60 <= ev.timestamp) {
        right = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    for (let i = right; i >= 0; i--) {
      if (prefixMaxPeak[i]! < reqStartSec) break;
      const matcher = matchers[i]!;
      if (seenMatchers) {
        if (seenMatchers.has(matcher)) continue;
        seenMatchers.add(matcher);
      }
      // D02: Never cross-attribute events when explicit account IDs conflict or email identity is ambiguous
      if (matcher.accountId && resolved.canonicalId) {
        if (matcher.accountId !== resolved.canonicalId) continue;
      } else if (matcher.accountScopeKey !== resolved.scopeKey) {
        if (
          !matcher.accountEmailLower ||
          !resolved.canonicalEmail ||
          matcher.accountEmailLower !== resolved.canonicalEmail ||
          state.quotaIdentityConflictEmails.has(resolved.canonicalEmail)
        ) {
          continue;
        }
      }
      const snap = matcher.snapshot;
      if (ev.timestamp < snap.cycle_start_sec - 60 || reqStartSec > snap.peak_observed_at) continue;
      // Exclude events strictly past cycle_reset_sec (half-open boundary belongs to next cycle)
      if (ev.timestamp > snap.cycle_reset_sec) continue;
      if (
        !modelMatchesInsightQuotaPool(snap.pool_key, ev.model, {
          includedSubfamilies: snap.included_subfamilies,
          excludedSubfamilies: snap.excluded_subfamilies,
        })
      ) {
        continue;
      }
      const strictInWindow = ev.timestamp >= snap.cycle_start_sec && ev.timestamp < snap.cycle_reset_sec;
      // If an event lands exactly on cycle_reset_sec with no streaming duration, it does not strictly belong to the ended cycle
      const distToWindow = strictInWindow
        ? 0
        : ev.timestamp < snap.cycle_start_sec
          ? (snap.cycle_start_sec - ev.timestamp)
          : (ev.timestamp - snap.cycle_reset_sec) + 1;
      // Reject exact reset-boundary events when there is no streaming overlap before reset
      if (!strictInWindow && ev.timestamp >= snap.cycle_reset_sec && reqStartSec >= snap.cycle_reset_sec) {
        continue;
      }
      const groupKey = `${matcher.accountScopeKey}\0${snap.pool_key}\0${snap.window_kind}`;
      const prev = bestByPoolWindow.get(groupKey);
      const candidate: CandidateChoice = { matcher, strictInWindow, distToWindow };
      if (!prev) {
        bestByPoolWindow.set(groupKey, candidate);
      } else {
        const better =
          (candidate.strictInWindow && !prev.strictInWindow) ||
          (candidate.strictInWindow === prev.strictInWindow && (
            candidate.distToWindow < prev.distToWindow ||
            (candidate.distToWindow === prev.distToWindow && (
              snap.cycle_start_sec > prev.matcher.snapshot.cycle_start_sec ||
              (snap.cycle_start_sec === prev.matcher.snapshot.cycle_start_sec &&
                snap.snapshot_key.localeCompare(prev.matcher.snapshot.snapshot_key) < 0)
            ))
          ));
        if (better) {
          bestByPoolWindow.set(groupKey, candidate);
        }
      }
    }
  };
  inspectList(emailCandidates);
  inspectList(idCandidates);

  for (const { matcher } of bestByPoolWindow.values()) {
    matcher.poolTokens += ev.total_tokens;
    matcher.poolInputTokens += ev.input_tokens;
    matcher.poolCacheReadTokens += ev.cached_tokens;
    matcher.poolCacheWriteTokens += ev.cache_write_tokens;
    if (ev.priced) {
      matcher.poolUsd += ev.usd;
      matcher.poolPricedTokens += ev.total_tokens;
      matcher.poolCacheReadSavedUsd += ev.readSaved;
      matcher.poolCacheWritePremiumUsd += ev.writePremium;
      matcher.hasPriced = true;
    } else {
      matcher.hasUnpriced = true;
    }
  }
}

export function finalizeDeferredQuotaAttribution(state: InsightsAccumulatorState): void {
  if (!state.hasIncompleteIdentitySnapshots || state.cycleMatchers.length === 0) return;
  const previousMatchers = state.cycleMatchers;
  // Re-merge fragment snapshots using full 1:1 identity pairs learned across the event stream
  const reMergedSnaps = mergeAdjacentFragmentSnapshots(state, previousMatchers.map(m => m.snapshot));
  const mergedDropCount = previousMatchers.length - reMergedSnaps.length;
  if (!state.hasPreloadedQuotaCounts && mergedDropCount > 0) {
    state.totalSnapshotCount = Math.max(0, state.totalSnapshotCount - mergedDropCount);
  }
  const rebuiltMatchers: ActiveCycleMatcher[] = reMergedSnaps.map(snap => {
    const resolved = resolveCanonicalQuotaAccount(state, snap.account_id, snap.account_email_lower);
    return {
      snapshot: snap,
      accountId: resolved.canonicalId,
      accountEmailLower: resolved.canonicalEmail,
      accountScopeKey: resolved.scopeKey,
      poolUsd: 0,
      poolCacheReadSavedUsd: 0,
      poolCacheWritePremiumUsd: 0,
      poolTokens: 0,
      poolPricedTokens: 0,
      poolInputTokens: 0,
      poolCacheReadTokens: 0,
      poolCacheWriteTokens: 0,
      hasUnpriced: false,
      hasPriced: false,
    };
  });
  // Preserve already-attributed stats from events that bypassed deferredQuotaEvents (strictly disjoint from deferred).
  for (const prev of previousMatchers) {
    if (prev.poolTokens <= 0 && !prev.hasPriced && !prev.hasUnpriced) continue;
    const prevResolved = resolveCanonicalQuotaAccount(state, prev.snapshot.account_id, prev.snapshot.account_email_lower);
    const target = rebuiltMatchers.find(next =>
      next.accountScopeKey === prevResolved.scopeKey &&
      next.snapshot.pool_key === prev.snapshot.pool_key &&
      next.snapshot.window_kind === prev.snapshot.window_kind &&
      next.snapshot.cycle_start_sec <= prev.snapshot.cycle_start_sec &&
      next.snapshot.cycle_reset_sec >= prev.snapshot.cycle_reset_sec,
    );
    if (!target) continue;
    target.poolUsd += prev.poolUsd;
    target.poolCacheReadSavedUsd += prev.poolCacheReadSavedUsd;
    target.poolCacheWritePremiumUsd += prev.poolCacheWritePremiumUsd;
    target.poolTokens += prev.poolTokens;
    target.poolPricedTokens += prev.poolPricedTokens;
    target.poolInputTokens += prev.poolInputTokens;
    target.poolCacheReadTokens += prev.poolCacheReadTokens;
    target.poolCacheWriteTokens += prev.poolCacheWriteTokens;
    target.hasUnpriced = target.hasUnpriced || prev.hasUnpriced;
    target.hasPriced = target.hasPriced || prev.hasPriced;
  }
  state.cycleMatchers = rebuiltMatchers;
  rebuildQuotaMatcherIndexes(state);
  for (const deferred of state.deferredQuotaEvents) {
    attributeEventToQuotaMatchers(state, deferred);
  }
  state.deferredQuotaEvents.length = 0;
}
