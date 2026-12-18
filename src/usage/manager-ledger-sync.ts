import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { warnThrottled } from '../diag-log.js';
import { bt } from '../i18n.js';
import { extractThinkingEffort, normalizeThinkingEffort } from '../model-identity.js';
import type { ApiPricingEntry } from '../pricing.js';
import {
  areSameKeyEventsCompatible,
  buildConflictScopedEventKey,
  resolveConflictScopedEventKey,
  selectCompatibleConflictCandidate,
} from '../remote-observation-store.js';
import { isCompatibleLegacyEventMatch } from '../usage-aggregate.js';
import {
  areAccountIdentitiesCompatible as areSharedAccountIdentitiesCompatible,
  computeEmptyExecutionCandidateKeys as computeSharedEmptyExecutionCandidateKeys,
  confidenceRank as sharedConfidenceRank,
  isCompatibleExecutionBackfillMatch,
  mergeConfirmedAliasEnvironments,
  mergeOlderObservationIntoNewer as mergeSharedOlderObservationIntoNewer,
} from '../usage-event-merge.js';
import type { LedgerEvent } from '../usage-ledger.js';
import { ledgerEventsEqual, resolveDatabaseModelFullName } from '../usage-types.js';
import type { RateLockValue, UsageManagerHost } from './manager-types.js';
import {
  canSkipArchivedEventsParse,
  persistCommittedArchivedFileStamp,
} from './manager-persistence.js';

export async function syncLoadedLedgerWatermarks(host: UsageManagerHost): Promise<void> {
  if (!host.usageLedgerLoaded || !host.loadedLedgerInstanceId) return;
  try {
    const state = await host.ledger.ledgerState({ includeReceipts: false });
    if (!state.exists || state.instanceId !== host.loadedLedgerInstanceId) return;
    if (
      state.maxSeq >= host.loadedLedgerMaxSeq &&
      state.rateRevision >= host.loadedLedgerRateRevision &&
      (host.largeLedger || state.eventsCount >= host.loadedLedgerEventsCount)
    ) {
      host.loadedLedgerMaxSeq = state.maxSeq;
      host.loadedLedgerRateRevision = state.rateRevision;
      host.loadedLedgerEventsCount = state.eventsCount;
      host.committedArchivedFileStamp = state.archivedFileStamp ?? null;
    }
  } catch (error) {
    warnThrottled('usage-ledger', 'watermark sync failed', error);
  }
}

export function runSerializedLedgerSave<T>(
  host: UsageManagerHost,
  fn: () => Promise<T>,
): Promise<T> {
  const run = host.ledgerSaveQueue.catch(() => {}).then(async () => {
    while (host.pricingRevalueApplying) {
      await host.pricingRevalueApplying.catch(() => {});
    }
    return fn();
  });
  host.ledgerSaveQueue = run;
  return run;
}

export function hydrateLoadedLedgerEvents(
  host: UsageManagerHost,
  events: Awaited<ReturnType<UsageManagerHost['ledger']['load']>>,
): void {
  for (const event of events) {
    if (event.db_file === 'recovered_session.db' || event.db_file === 'recovered_enterprise_session.db') {
      host.storageWarnings.add(bt('usage.warn.legacy_synthetic'));
      continue;
    }
    if (event.account_confidence === 'legacy') host.storageWarnings.add(bt('usage.warn.legacy_account_confidence'));
    const rawModel = event.model;
    const inferredEffort =
      normalizeThinkingEffort(event.thinking_effort) ??
      (rawModel ? extractThinkingEffort(rawModel) : undefined);
    if (inferredEffort) event.thinking_effort = inferredEffort;
    event.model = resolveDatabaseModelFullName(rawModel, null);
    if (event.event_key) host.setLedgerEventInMap(event.event_key, event);
  }
}

export function loadUsageLedger(host: UsageManagerHost): Promise<void> {
  if (host.usageLedgerLoading) return host.usageLedgerLoading;
  if (host.usageLedgerLoaded) return Promise.resolve();
  const work = loadUsageLedgerOnce(host).finally(() => {
    if (host.usageLedgerLoading === work) host.usageLedgerLoading = undefined;
  });
  host.usageLedgerLoading = work;
  return work;
}

async function loadUsageLedgerOnce(host: UsageManagerHost): Promise<void> {
  if (host.usageLedgerLoaded) return;
  if (!host.ledgerCorrupt) host.ledgerUnavailable = false;
  await host.loadObservationTimeline();
  try {
    const totalCount = await host.ledger.count();
    if (totalCount > 50_000) host.largeLedger = true;
    host.largeLedgerBaselinePresent = totalCount > 0;
    if (!host.largeLedger) hydrateLoadedLedgerEvents(host, await host.ledger.load());
    host.loadedLedgerFileIdentity = await host.readCurrentLedgerFileIdentity();
    // E02: Sync validated legacy JSON baseline & rate locks into SQLite for small/medium ledgers
    // so read-only Insights & Annual Replay queries see pre-upgrade history without ever reading legacy JSON directly.
    const legacyJsonPath = join(host.ledger.stateDir, 'usage-ledger.json');
    if (existsSync(legacyJsonPath) || existsSync(host.rateLocksPath)) {
      try {
        await host.ledger.importLegacyBaseline();
        host.loadedLedgerFileIdentity = await host.readCurrentLedgerFileIdentity();
      } catch {
        // Non-fatal: keep memory ledger available even if SQLite baseline sync hits transient lock
      }
    }
    try {
      const state = await host.ledger.ledgerState();
      host.loadedLedgerInstanceId = state.instanceId;
      host.loadedLedgerMaxSeq = state.maxSeq;
      host.loadedLedgerRateRevision = state.rateRevision;
      host.loadedLedgerEventsCount = state.eventsCount;
      host.committedArchivedFileStamp = state.archivedFileStamp ?? null;
      host.committedLocalSourceReceipts.clear();
      for (const [k, v] of Object.entries(state.localSourceReceipts ?? {})) {
        if (k && v) host.committedLocalSourceReceipts.set(k, v);
      }
      // Frozen v2 SQLite cannot import legacy JSON during read-only aggregate; fall back to full load so pre-upgrade history is never dropped.
      if (host.largeLedger && existsSync(legacyJsonPath) && state.exists && state.schemaVersion === 2 && state.legacyImportCompleted === false) {
        host.largeLedger = false;
        hydrateLoadedLedgerEvents(host, await host.ledger.load());
      }
    } catch {
      host.committedLocalSourceReceipts.clear();
    }
    host.usageLedgerLoaded = true;
  } catch (error) {
    const msg = (error as Error)?.message ?? String(error);
    const isTransient = /SQLITE_BUSY|timeout|timed out|超时|exited|退出|MIGRATION_DEFERRED|UPDATE_PENDING/i.test(msg);
    host.ledgerUnavailable = true;
    if (isTransient) {
      // 瞬时超时/退出不标记永久损坏，允许下轮自动自愈重试
      host.usageLedgerLoaded = false;
    } else {
      host.loadedLedgerFileIdentity = await host.readCurrentLedgerFileIdentity();
      try {
        const state = await host.ledger.ledgerState();
        host.loadedLedgerInstanceId = state.instanceId;
        host.loadedLedgerMaxSeq = state.maxSeq;
        host.loadedLedgerRateRevision = state.rateRevision;
        host.loadedLedgerEventsCount = state.eventsCount;
        host.committedLocalSourceReceipts.clear();
        for (const [k, v] of Object.entries(state.localSourceReceipts ?? {})) {
          if (k && v) host.committedLocalSourceReceipts.set(k, v);
        }
      } catch {
        host.committedLocalSourceReceipts.clear();
      }
      host.usageLedgerLoaded = true;
      host.ledgerCorrupt = true;
      host.storageWarnings.add(bt('usage.warn.ledger_unreadable'));
    }
  }
  const skipArchivedParse = await canSkipArchivedEventsParse(host);
  if (!skipArchivedParse) {
    await host.loadArchivedEvents();
    for (const [key, archive] of host.archivedByDb) {
      for (const event of archive.events) host.upsertLedger({ ...event, db_file: basename(key) });
    }
    if (host.largeLedger && !host.ledgerUnavailable && !host.archivedUnavailable && host.archivedByDb.size === 0) {
      await persistCommittedArchivedFileStamp(host);
    }
  }
}

export function resolveInMemoryConflictTarget(
  host: UsageManagerHost,
  baseKey: string,
  incoming: LedgerEvent,
): { targetKey: string; prev: LedgerEvent | undefined } {
  const candidates: Array<{ event_key: string; event: LedgerEvent; observed_at: number }> = [];
  const seen = new Set<string>([baseKey]);
  const pushCand = (candKey: string, candEv: LedgerEvent | undefined) => {
    if (!candKey || seen.has(candKey) || !candEv) return;
    seen.add(candKey);
    candidates.push({
      event_key: candKey,
      event: candEv,
      observed_at: candEv.source_observed_at ?? 0,
    });
  };
  if (
    incoming.source_id &&
    typeof incoming.generation_index === 'number' &&
    Number.isSafeInteger(incoming.generation_index)
  ) {
    for (const [candKey, candEv] of host.usageLedgerEvents.entries()) {
      if (candKey === baseKey) continue;
      if (candEv.source_id === incoming.source_id && candEv.generation_index === incoming.generation_index) {
        pushCand(candKey, candEv);
      }
    }
  }
  const stableScopedKey = resolveConflictScopedEventKey(baseKey, incoming);
  pushCand(stableScopedKey, host.usageLedgerEvents.get(stableScopedKey));
  if (incoming.environment_id) {
    const legacyEnvScopedKey = buildConflictScopedEventKey(baseKey, incoming.environment_id);
    pushCand(legacyEnvScopedKey, host.usageLedgerEvents.get(legacyEnvScopedKey));
  }
  const matched = selectCompatibleConflictCandidate(baseKey, incoming, candidates);
  if (matched) {
    return { targetKey: matched.event_key, prev: matched.event };
  }
  return { targetKey: stableScopedKey, prev: host.usageLedgerEvents.get(stableScopedKey) };
}

export function mergeLedgerEventRecord(
  previous: LedgerEvent | undefined,
  incoming: LedgerEvent,
): LedgerEvent {
  const usedIncomingTs = incoming.timestamp_seconds > 0;
  const resolvedTs = usedIncomingTs ? incoming.timestamp_seconds : (previous?.timestamp_seconds || 0);
  const resolvedTsKind = usedIncomingTs
    ? (incoming.timestamp_kind ?? (incoming.timestamp_seconds === previous?.timestamp_seconds ? previous?.timestamp_kind : undefined))
    : previous?.timestamp_kind;
  const next: LedgerEvent = {
    ...previous,
    ...incoming,
    source_observed_at: Math.max(incoming.source_observed_at ?? 0, previous?.source_observed_at ?? 0) || incoming.source_observed_at,
    timestamp_seconds: resolvedTs,
    ...(resolvedTsKind ? { timestamp_kind: resolvedTsKind } : {}),
    ingested_at: previous?.ingested_at ?? incoming.ingested_at ?? new Date().toISOString(),
  };
  if (!resolvedTsKind) delete next.timestamp_kind;
  if (previous) {
    const prevRank = sharedConfidenceRank(previous.account_confidence);
    const nextRank = sharedConfidenceRank(incoming.account_confidence);
    const prevHasIdentity = Boolean(previous.account_id || previous.account_email || previous.account_confidence);
    const nextHasIdentity = Boolean(incoming.account_id || incoming.account_email);
    if (
      (prevRank > nextRank && prevHasIdentity) ||
      (prevRank === nextRank && !nextHasIdentity && prevHasIdentity)
    ) {
      next.account_id = previous.account_id;
      next.account_email = previous.account_email;
      next.account_confidence = previous.account_confidence;
      if (previous.account_type && previous.account_type !== 'unknown' && (!incoming.account_type || incoming.account_type === 'unknown')) {
        next.account_type = previous.account_type;
      }
    } else if (prevRank === nextRank && nextHasIdentity && prevHasIdentity) {
      if (areSharedAccountIdentitiesCompatible(incoming, previous)) {
        if (!next.account_id && previous.account_id) next.account_id = previous.account_id;
        if (!next.account_email && previous.account_email) next.account_email = previous.account_email;
        if (previous.account_type && previous.account_type !== 'unknown' && (!incoming.account_type || incoming.account_type === 'unknown')) {
          next.account_type = previous.account_type;
        }
      } else {
        // Conflicting explicit identity at same confidence: keep incoming's account tuple clean, never inherit previous's fields
        next.account_id = incoming.account_id;
        next.account_email = incoming.account_email;
        next.account_type = incoming.account_type;
      }
    }
    if (previous.environment_kind) {
      next.environment_kind = previous.environment_kind;
      if (previous.environment_id !== undefined) next.environment_id = previous.environment_id;
      if (previous.environment_label !== undefined) next.environment_label = previous.environment_label;
    }
    mergeConfirmedAliasEnvironments(next, [previous, incoming]);
    if (previous.trajectory_id) {
      next.trajectory_id = previous.trajectory_id;
    }
    if (!next.thinking_effort && previous.thinking_effort) {
      next.thinking_effort = previous.thinking_effort;
    } else if (next.thinking_effort === 'thinking' && previous.thinking_effort && previous.thinking_effort !== 'thinking') {
      next.thinking_effort = previous.thinking_effort;
    }
    if (next.streaming_duration_seconds === undefined && previous.streaming_duration_seconds !== undefined) {
      next.streaming_duration_seconds = previous.streaming_duration_seconds;
    }
    if (next.ttft_seconds === undefined && previous.ttft_seconds !== undefined) {
      next.ttft_seconds = previous.ttft_seconds;
    }
    if (next.turn_index === undefined && previous.turn_index !== undefined) {
      next.turn_index = previous.turn_index;
    }
    if (previous.turn_active_seconds !== undefined && (next.turn_active_seconds === undefined || previous.turn_active_seconds > next.turn_active_seconds)) {
      next.turn_active_seconds = previous.turn_active_seconds;
    }
    if (previous.turn_tool_calls !== undefined && (next.turn_tool_calls === undefined || previous.turn_tool_calls > next.turn_tool_calls)) {
      next.turn_tool_calls = previous.turn_tool_calls;
    }
  }
  if (next.thinking_effort === undefined) delete next.thinking_effort;
  if (next.streaming_duration_seconds === undefined) delete next.streaming_duration_seconds;
  if (next.ttft_seconds === undefined) delete next.ttft_seconds;
  if (next.turn_index === undefined) delete next.turn_index;
  if (next.turn_active_seconds === undefined) delete next.turn_active_seconds;
  if (next.turn_tool_calls === undefined) delete next.turn_tool_calls;
  return next;
}

export async function syncInMemoryRateLocks(host: UsageManagerHost): Promise<void> {
  if (!host.rateLocksLoaded || host.rateLocksUnavailable || host.largeLedger) return;
  try {
    const indexed = await host.ledger.locks();
    let changed = false;
    for (const [key, value] of Object.entries(indexed)) {
      if (host.pendingRemovedLockKeys.has(key)) continue;
      if (host.dirtyRateLockKeys.has(key)) continue;
      if (host.rateLocksFullSyncNeeded && host.rateLocks[key]) continue;
      const nextPrice = host.cachedPriceRef(value.price);
      const prev = host.rateLocks[key];
      if (!prev || prev.usd !== value.usd || prev.price !== nextPrice) {
        host.rateLocks[key] = { usd: value.usd, price: nextPrice };
        changed = true;
      }
      host.pendingRemovedLockKeys.delete(key);
    }
    if (changed) host.rateLocksRevision++;
  } catch (error) {
    const msg = (error as Error)?.message ?? String(error);
    if (msg.includes('RATE_LOCKS_EXCEED_MEMORY_LIMIT')) {
      host.largeLedger = true;
      host.largeLedgerBaselinePresent = true;
      host.rateLocks = Object.create(null);
      host.pendingRemovedLockKeys.clear();
      host.dirtyRateLockKeys.clear();
      host.rateLocksFullSyncNeeded = false;
      host.rateLocksDirty = false;
    }
    // ignore transient sync error; next load will refresh
  }
}

export function applyIncrementalWrittenLocks(
  host: UsageManagerHost,
  writtenLocks: Record<string, RateLockValue>,
): void {
  let changed = false;
  for (const [key, value] of Object.entries(writtenLocks)) {
    if (host.pendingRemovedLockKeys.has(key)) continue;
    if (host.dirtyRateLockKeys.has(key)) continue;
    if (host.rateLocksFullSyncNeeded && host.rateLocks[key]) continue;
    const nextPrice = host.cachedPriceRef(value.price);
    const prev = host.rateLocks[key];
    if (!prev || prev.usd !== value.usd || prev.price !== nextPrice) {
      host.rateLocks[key] = { usd: value.usd, price: nextPrice };
      changed = true;
    }
    host.pendingRemovedLockKeys.delete(key);
  }
  if (changed) host.rateLocksRevision++;
}

export function upsertLedger(host: UsageManagerHost, event: LedgerEvent): LedgerEvent | undefined {
  const key = event.event_key;
  if (!key || event.db_file === 'recovered_session.db' || event.db_file === 'recovered_enterprise_session.db') return undefined;
  const sameKeyPrev = host.usageLedgerEvents.get(key);
  let previous = sameKeyPrev;
  const migratedFromKeys: string[] = [];
  if (event.legacy_event_key) {
    const indexedKeys = host.legacyKeyIndex.get(event.legacy_event_key);
    const legacyCandidates: Array<[string, LedgerEvent]> = [];
    if (indexedKeys) {
      for (const oldKey of indexedKeys) {
        if (oldKey === key) continue;
        const candidate = host.usageLedgerEvents.get(oldKey);
        if (
          candidate &&
          candidate.legacy_event_key === event.legacy_event_key &&
          isCompatibleLegacyEventMatch(event, candidate)
        ) {
          legacyCandidates.push([oldKey, candidate]);
        }
      }
    }
    legacyCandidates.sort((a, b) => (a[1].source_observed_at ?? 0) - (b[1].source_observed_at ?? 0));
    for (const [oldKey, candidate] of legacyCandidates) {
      migratedFromKeys.push(oldKey);
      host.deleteLedgerEventFromMap(oldKey);
      host.pendingLedgerEvents.delete(oldKey);
      if (host.rateLocks[oldKey] && !host.rateLocks[key]) {
        host.rateLocks[key] = host.rateLocks[oldKey]!;
        host.pendingRemovedLockKeys.delete(key);
        host.dirtyRateLockKeys.add(key);
        host.rateLocksDirty = true;
      }
      if (!previous) {
        previous = candidate;
      } else {
        if (sharedConfidenceRank(candidate.account_confidence) > sharedConfidenceRank(previous.account_confidence)) {
          previous = {
            ...previous,
            account_id: candidate.account_id,
            account_email: candidate.account_email,
            account_confidence: candidate.account_confidence,
            account_type: candidate.account_type ?? previous.account_type,
          };
        }
        if (!previous.timestamp_seconds && candidate.timestamp_seconds) {
          previous = { ...previous, timestamp_seconds: candidate.timestamp_seconds };
        }
        if (candidate.ingested_at && (!previous.ingested_at || candidate.ingested_at < previous.ingested_at)) {
          previous = { ...previous, ingested_at: candidate.ingested_at };
        }
        if ((candidate.source_observed_at ?? 0) > (previous.source_observed_at ?? 0)) {
          previous = { ...previous, source_observed_at: candidate.source_observed_at };
        }
        if (!previous.thinking_effort && candidate.thinking_effort) {
          previous = { ...previous, thinking_effort: candidate.thinking_effort };
        } else if (previous.thinking_effort === 'thinking' && candidate.thinking_effort && candidate.thinking_effort !== 'thinking') {
          previous = { ...previous, thinking_effort: candidate.thinking_effort };
        }
        if (previous.streaming_duration_seconds === undefined && candidate.streaming_duration_seconds !== undefined) {
          previous = { ...previous, streaming_duration_seconds: candidate.streaming_duration_seconds };
        }
        if (previous.ttft_seconds === undefined && candidate.ttft_seconds !== undefined) {
          previous = { ...previous, ttft_seconds: candidate.ttft_seconds };
        }
      }
    }
  }
  let targetKey = key;
  if (
    sameKeyPrev &&
    sameKeyPrev.environment_id &&
    event.environment_id &&
    sameKeyPrev.environment_id !== event.environment_id &&
    !areSameKeyEventsCompatible(sameKeyPrev, event)
  ) {
    const hasRemoteExecKeyCollision = Boolean(sameKeyPrev.execution || event.execution);
    const isStaleSameSourceReplay = Boolean(
      sameKeyPrev.source_id &&
      event.source_id &&
      sameKeyPrev.source_id === event.source_id &&
      (event.source_observed_at ?? 0) > 0 &&
      (sameKeyPrev.source_observed_at ?? 0) > 0 &&
      (event.source_observed_at ?? 0) < (sameKeyPrev.source_observed_at ?? 0),
    );
    if (hasRemoteExecKeyCollision || !isStaleSameSourceReplay) {
      const resolvedConflict = host.resolveInMemoryConflictTarget(key, event);
      targetKey = resolvedConflict.targetKey;
      previous = resolvedConflict.prev;
    }
  }
  if (event.execution && event.source_id && typeof event.generation_index === 'number') {
    const aliasEnvs = [...(event.alias_environment_ids ?? []), ...(previous?.alias_environment_ids ?? [])];
    for (const emptyKey of computeSharedEmptyExecutionCandidateKeys(event.source_id, event.generation_index, event.environment_id, aliasEnvs)) {
      if (emptyKey === targetKey || migratedFromKeys.includes(emptyKey)) continue;
      const emptyPrev = host.usageLedgerEvents.get(emptyKey);
      if (!emptyPrev || !isCompatibleExecutionBackfillMatch(event, emptyPrev)) continue;
      let hasOtherCompatibleExec = false;
      for (const [candKey, candEv] of host.usageLedgerEvents.entries()) {
        if (candKey === targetKey || candKey === emptyKey) continue;
        if (candEv.source_id !== event.source_id || candEv.generation_index !== event.generation_index) continue;
        if (candEv.execution && candEv.execution !== event.execution && isCompatibleExecutionBackfillMatch(candEv, emptyPrev)) {
          hasOtherCompatibleExec = true;
          break;
        }
      }
      if (hasOtherCompatibleExec) continue;
      migratedFromKeys.push(emptyKey);
      host.deleteLedgerEventFromMap(emptyKey);
      host.pendingLedgerEvents.delete(emptyKey);
      if (host.rateLocks[emptyKey] && !host.rateLocks[targetKey]) {
        host.rateLocks[targetKey] = host.rateLocks[emptyKey]!;
        host.pendingRemovedLockKeys.delete(targetKey);
        host.dirtyRateLockKeys.add(targetKey);
        host.rateLocksDirty = true;
      }
      if (!previous) previous = emptyPrev;
    }
  } else if (!sameKeyPrev && !event.execution && event.source_id && typeof event.generation_index === 'number') {
    // P0-01 reverse arrival in local memory map: match Worker's unambiguous single-canonical merge
    let soleMatch: [string, LedgerEvent] | null = null;
    let ambiguous = false;
    for (const [candKey, candEv] of host.usageLedgerEvents.entries()) {
      if (candKey === key || candEv.source_id !== event.source_id || candEv.generation_index !== event.generation_index) continue;
      if (isCompatibleExecutionBackfillMatch(candEv, event)) {
        if (soleMatch) {
          ambiguous = true;
          break;
        }
        soleMatch = [candKey, candEv];
      }
    }
    if (soleMatch && !ambiguous) {
      targetKey = soleMatch[0];
      previous = soleMatch[1];
    }
  }
  const effectiveSameKeyPrev = targetKey === key ? sameKeyPrev : previous;
  const eventForTarget: LedgerEvent = targetKey === key
    ? event
    : { ...event, event_key: targetKey, execution: previous?.execution ?? event.execution };
  if (effectiveSameKeyPrev && (effectiveSameKeyPrev.source_observed_at ?? 0) > (event.source_observed_at ?? 0) && migratedFromKeys.length === 0) {
    const next = mergeSharedOlderObservationIntoNewer(effectiveSameKeyPrev, eventForTarget, { preserveTargetEnvironment: true });
    if (!next || ledgerEventsEqual(effectiveSameKeyPrev, next)) return effectiveSameKeyPrev;
    host.setLedgerEventInMap(targetKey, next);
    if (host.usageLedgerEvents.size > 50_000) host.largeLedger = true;
    host.pendingLedgerEvents.set(targetKey, next);
    host.usageLedgerDirty = true;
    return next;
  }
  const next = host.mergeLedgerEventRecord(previous, eventForTarget);
  if (effectiveSameKeyPrev && migratedFromKeys.length === 0 && ledgerEventsEqual(effectiveSameKeyPrev, next)) return effectiveSameKeyPrev;
  host.setLedgerEventInMap(targetKey, next);
  if (host.usageLedgerEvents.size > 50_000) host.largeLedger = true;
  host.pendingLedgerEvents.set(targetKey, next);
  host.usageLedgerDirty = true;
  return next;
}

export function recordExcludedForkedClones(
  host: UsageManagerHost,
  dbPath: string,
  excludedGenIndices?: number[],
): void {
  if (!Array.isArray(excludedGenIndices) || excludedGenIndices.length === 0) return;
  const dbFile = basename(dbPath).trim();
  if (!dbFile) return;
  let set = host.pendingForkedClonePurges.get(dbFile);
  if (!set) {
    set = new Set<number>();
    host.pendingForkedClonePurges.set(dbFile, set);
  }
  for (const idx of excludedGenIndices) {
    if (typeof idx === 'number' && Number.isSafeInteger(idx) && idx >= 0) {
      set.add(idx);
    }
  }
  if (set.size === 0) {
    host.pendingForkedClonePurges.delete(dbFile);
  }
}

function removeForkedClonesFromMemory(
  host: UsageManagerHost,
  targets: ReadonlyArray<{ dbFile: string; excludedGenIndices: number[] }>,
): boolean {
  if (targets.length === 0) return false;
  const byDb = new Map<string, Set<number>>();
  for (const t of targets) {
    if (!t.dbFile || t.excludedGenIndices.length === 0) continue;
    let set = byDb.get(t.dbFile);
    if (!set) {
      set = new Set<number>();
      byDb.set(t.dbFile, set);
    }
    for (const idx of t.excludedGenIndices) {
      set.add(idx);
    }
  }
  if (byDb.size === 0) return false;

  let removedAny = false;
  const matchesTarget = (ev: LedgerEvent): boolean => {
    if (!ev.db_file || typeof ev.generation_index !== 'number' || !Number.isSafeInteger(ev.generation_index)) {
      return false;
    }
    const set = byDb.get(ev.db_file);
    return Boolean(set && set.has(ev.generation_index));
  };

  const keysToRemove: Array<{ key: string; legacyKey?: string }> = [];
  for (const [key, ev] of host.usageLedgerEvents.entries()) {
    if (matchesTarget(ev)) {
      keysToRemove.push({ key, legacyKey: ev.legacy_event_key });
    }
  }
  const touchedLegacyKeys = new Set<string>();
  for (const [key, ev] of host.pendingLedgerEvents.entries()) {
    if (matchesTarget(ev)) {
      host.pendingLedgerEvents.delete(key);
      removedAny = true;
      if (ev.legacy_event_key) {
        const oldSet = host.legacyKeyIndex.get(ev.legacy_event_key);
        if (oldSet) {
          oldSet.delete(key);
          if (oldSet.size === 0) host.legacyKeyIndex.delete(ev.legacy_event_key);
        }
        touchedLegacyKeys.add(ev.legacy_event_key);
      }
      delete host.rateLocks[key];
      host.pendingRemovedLockKeys.add(key);
    }
  }
  for (const { key, legacyKey } of keysToRemove) {
    host.deleteLedgerEventFromMap(key);
    host.pendingLedgerEvents.delete(key);
    delete host.rateLocks[key];
    host.pendingRemovedLockKeys.add(key);
    if (legacyKey) {
      touchedLegacyKeys.add(legacyKey);
    }
    removedAny = true;
  }
  // P0-01: Only evict an in-memory legacy rate lock when no remaining event uses that key
  // as its own primary key or legacy_event_key (DB-side purge handles verified alias locks transactionally).
  for (const legacyKey of touchedLegacyKeys) {
    const stillReferenced =
      host.usageLedgerEvents.has(legacyKey) ||
      host.pendingLedgerEvents.has(legacyKey) ||
      (host.legacyKeyIndex.get(legacyKey)?.size ?? 0) > 0;
    if (!stillReferenced) {
      delete host.rateLocks[legacyKey];
    }
  }
  if (removedAny) {
    host.usageLedgerDirty = host.pendingLedgerEvents.size > 0;
  }
  return removedAny;
}

function isDeferredV3MigrationError(error: unknown): boolean {
  const msg = (error as Error)?.message ?? String(error ?? '');
  return /LEDGER_V3_MIGRATION_DEFERRED_UPDATE_PENDING|MIGRATION_DEFERRED|UPDATE_PENDING/i.test(msg);
}

export async function purgePendingForkedClones(host: UsageManagerHost): Promise<void> {
  if (host.pendingForkedClonePurges.size === 0) return;
  if (host.ledgerUnavailable || host.archivedUnavailable || host.ledgerCorrupt) return;
  await host.runSerializedLedgerSave(async () => {
    if (host.pendingForkedClonePurges.size === 0) return;
    if (host.ledgerUnavailable || host.archivedUnavailable || host.ledgerCorrupt) return;
    const targets: Array<{ dbFile: string; excludedGenIndices: number[] }> = [];
    for (const [dbFile, indices] of host.pendingForkedClonePurges.entries()) {
      if (indices.size > 0) {
        targets.push({ dbFile, excludedGenIndices: [...indices] });
      }
    }
    if (targets.length === 0) {
      host.pendingForkedClonePurges.clear();
      return;
    }
    try {
      const removedFromMemory = removeForkedClonesFromMemory(host, targets);
      const res = await host.ledger.purgeForkedClones(targets);
      for (const target of targets) {
        const set = host.pendingForkedClonePurges.get(target.dbFile);
        if (!set) continue;
        for (const idx of target.excludedGenIndices) {
          set.delete(idx);
        }
        if (set.size === 0) {
          host.pendingForkedClonePurges.delete(target.dbFile);
        }
      }
      if (removedFromMemory || res.deleted > 0) {
        host.clearSummaryCache();
        host.invalidateScanBaselines();
        host.snapshots.clear();
      }
      try {
        const st = await host.ledger.ledgerState();
        if (st.instanceId) host.loadedLedgerInstanceId = st.instanceId;
        host.loadedLedgerMaxSeq = st.maxSeq;
        host.loadedLedgerRateRevision = st.rateRevision;
        host.loadedLedgerEventsCount = st.eventsCount;
      } catch (stateError) {
        warnThrottled('usage-ledger', 'post-purge state read failed', stateError);
      }
    } catch (error) {
      if (isDeferredV3MigrationError(error)) {
        // 更新事务待确认期良性推迟：保留 pendingForkedClonePurges 待下轮自动重试，绝不锁死 ledgerUnavailable
        return;
      }
      warnThrottled('usage-ledger', 'purge forked clones failed', error);
      host.storageWarnings.add(bt('usage.warn.ledger_save_failed'));
      host.ledgerUnavailable = true;
    }
  });
}

export async function saveUsageLedger(
  host: UsageManagerHost,
  billingPricesOverride?: Record<string, ApiPricingEntry>,
  archivedFileStamp?: string,
): Promise<void> {
  const hasArchivedStamp = Boolean(archivedFileStamp && archivedFileStamp !== host.committedArchivedFileStamp);
  if (!host.usageLedgerDirty && host.pendingLocalSourceReceipts.size === 0 && !hasArchivedStamp) return;
  if (host.ledgerUnavailable || host.archivedUnavailable) return;
  await host.runSerializedLedgerSave(async () => {
    const commitStamp = Boolean(archivedFileStamp && archivedFileStamp !== host.committedArchivedFileStamp);
    if (!host.usageLedgerDirty && host.pendingLocalSourceReceipts.size === 0 && !commitStamp) return;
    if (host.ledgerUnavailable || host.archivedUnavailable) return;
    const pending = [...host.pendingLedgerEvents.values()];
    const pendingReceipts = [...host.pendingLocalSourceReceipts.values()];
    if (pending.length === 0 && pendingReceipts.length === 0 && !commitStamp) {
      host.usageLedgerDirty = false;
      return;
    }
    try {
      await host.loadRateLocks();
      const billingPrices = billingPricesOverride
        ?? (!host.rateLocksUnavailable ? await host.getBillingPricingTable() : undefined);
      const res = await host.ledger.save(
        pending,
        (billingPrices || pendingReceipts.length > 0 || commitStamp)
          ? {
              ...(billingPrices ? { billingPrices } : {}),
              ...(pendingReceipts.length > 0 ? { localSourceReceipts: pendingReceipts } : {}),
              ...(commitStamp ? { archivedFileStamp } : {}),
            }
          : undefined,
      );
      if (commitStamp && archivedFileStamp) {
        host.committedArchivedFileStamp = archivedFileStamp;
      }
      for (const event of pending) {
        if (host.pendingLedgerEvents.get(event.event_key!) === event) host.pendingLedgerEvents.delete(event.event_key!);
      }
      for (const rec of pendingReceipts) {
        if (host.pendingLocalSourceReceipts.get(rec.source_id) === rec) {
          host.pendingLocalSourceReceipts.delete(rec.source_id);
        }
        host.committedLocalSourceReceipts.set(rec.source_id, rec);
      }
      host.loadedLedgerFileIdentity = await host.readCurrentLedgerFileIdentity();
      if (res.ledgerState) {
        if (res.ledgerState.instanceId) host.loadedLedgerInstanceId = res.ledgerState.instanceId;
        host.loadedLedgerMaxSeq = res.ledgerState.maxSeq;
        host.loadedLedgerRateRevision = res.ledgerState.rateRevision;
        host.loadedLedgerEventsCount = res.ledgerState.eventsCount;
      } else {
        try {
          const st = await host.ledger.ledgerState({ includeReceipts: false });
          if (st.instanceId) host.loadedLedgerInstanceId = st.instanceId;
          host.loadedLedgerMaxSeq = st.maxSeq;
          host.loadedLedgerRateRevision = st.rateRevision;
          host.loadedLedgerEventsCount = st.eventsCount;
        } catch (stateError) {
          warnThrottled('usage-ledger', 'post-save state read failed', stateError);
        }
      }
      host.usageLedgerDirty = host.pendingLedgerEvents.size > 0 || host.pendingLocalSourceReceipts.size > 0;
      if ((res.locksWritten ?? 0) > 0 && host.rateLocksLoaded && !host.rateLocksUnavailable && !host.largeLedger) {
        if (res.writtenLocks) {
          host.applyIncrementalWrittenLocks(res.writtenLocks);
        } else {
          await host.syncInMemoryRateLocks();
        }
      }
    } catch (error) {
      if (isDeferredV3MigrationError(error)) {
        // 更新事务待确认期良性推迟：保持 usageLedgerDirty = true 与待写队列，待更新收据核销后下轮自动落盘
        host.usageLedgerDirty = true;
        return;
      }
      warnThrottled('usage-ledger', 'ledger save failed', error);
      host.storageWarnings.add(bt('usage.warn.ledger_save_failed'));
      host.ledgerUnavailable = true;
    }
  });
}

/**
 * 账号切换前置固化：并发扫描近期活跃会话库并在结束后一次性固化到 UsageLedger。
 */
export async function captureCurrentActiveSessions(
  host: UsageManagerHost,
  accountContext?: { id?: string; email?: string },
): Promise<{ captured: number }> {
  if (accountContext) {
    host.setCurrentAccountContext(accountContext);
  }
  await host.loadPersistentFileCache();
  await host.loadUsageLedger();
  const dbPaths = await host.discoverDatabaseFiles();
  const nowMs = Date.now();
  const activePaths = dbPaths.filter(p => {
    const st = host.discoveredStats.get(p);
    if (!st || !host.fileCache.has(p)) return true;
    return nowMs - Math.max(st.mtimeMs, st.walMtimeMs) <= 30 * 60_000;
  });
  let captured = 0;
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(8, activePaths.length) }, async () => {
    while (cursor < activePaths.length) {
      const p = activePaths[cursor++]!;
      const res = await host.scanDatabaseEvents(p, true).catch(() => null);
      if (res) {
        host.recordExcludedForkedClones(p, res.excludedForkedGenIndices);
        if (res.events.length > 0) {
          captured += res.events.length;
        }
      }
    }
  }));
  await host.purgePendingForkedClones();
  if (host.usageLedgerDirty) {
    await host.saveUsageLedger();
  }
  if (host.largeLedger) {
    host.clearLedgerEventsMap();
  }
  host.invalidateCache();
  return { captured };
}
