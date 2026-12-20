import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { warnThrottled } from '../diag-log.js';
import { bt } from '../i18n.js';
import { extractThinkingEffort, normalizeThinkingEffort } from '../model-identity.js';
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
import type { UsageManagerHost } from './manager-types.js';
import {
  canSkipArchivedEventsParse,
  persistCommittedArchivedFileStamp,
} from './manager-persistence.js';
export {
  applyIncrementalWrittenLocks,
  captureCurrentActiveSessions,
  purgePendingForkedClones,
  recordExcludedForkedClones,
  runSerializedLedgerSave,
  saveUsageLedger,
  syncInMemoryRateLocks,
} from './manager-ledger-persistence.js';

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
    for (const [candKey, candEv] of host.getLedgerEventsBySourceGen(incoming.source_id, incoming.generation_index)) {
      if (candKey === baseKey) continue;
      pushCand(candKey, candEv);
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
      for (const [candKey, candEv] of host.getLedgerEventsBySourceGen(event.source_id, event.generation_index)) {
        if (candKey === targetKey || candKey === emptyKey) continue;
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
    for (const [candKey, candEv] of host.getLedgerEventsBySourceGen(event.source_id, event.generation_index)) {
      if (candKey === key) continue;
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
