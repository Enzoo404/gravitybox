import { bt } from '../i18n.js';
import { extractThinkingEffort, normalizeThinkingEffort } from '../model-identity.js';
import type { ApiPricingEntry } from '../pricing.js';
import { areSameKeyEventsCompatible } from '../remote-observation-store.js';
import {
  computeEmptyExecutionCandidateKeys as computeSharedEmptyExecutionCandidateKeys,
  computeEmptyExecutionEventKey as computeSharedEmptyExecutionEventKey,
  isCompatibleExecutionBackfillMatch,
  mergeOlderObservationIntoNewer as mergeSharedOlderObservationIntoNewer,
  shouldIncomingEventReplaceValues,
} from '../usage-event-merge.js';
import type { LedgerEvent } from '../usage-ledger.js';
import {
  normalizeEventEnvironment,
  resolveDatabaseModelFullName,
  type KnownEnvironmentContext,
  type SyncReceipt,
} from '../usage-types.js';
import {
  shouldReplaceSyncReceipt,
  type OnlineRemoteEnvInput,
  type UsageManagerHost,
} from './manager-types.js';

export function setOnlineRemoteEnvironments(
  host: UsageManagerHost,
  envs: ReadonlyArray<KnownEnvironmentContext | OnlineRemoteEnvInput>,
): void {
  const dedup = new Map<string, KnownEnvironmentContext>();
  if (Array.isArray(envs)) {
    for (const item of envs) {
      if (!item) continue;
      const id = String((item as KnownEnvironmentContext).id ?? (item as { environmentId?: string }).environmentId ?? '').trim();
      if (!id) continue;
      const kind: 'local' | 'ssh' = item.kind === 'local' || id === 'local' ? 'local' : 'ssh';
      const hostLabel = String(
        item.host_label ?? (item as { hostLabel?: string }).hostLabel ?? item.label ?? id,
      ).trim();
      const label = String(item.label ?? hostLabel ?? id).trim();
      const rawSynced = item.last_synced_at ?? (item as { lastSyncedAt?: number }).lastSyncedAt;
      const lastSyncedAt = typeof rawSynced === 'number' && Number.isFinite(rawSynced) && rawSynced > 0
        ? rawSynced
        : undefined;
      dedup.set(id, {
        id,
        kind,
        ...(hostLabel ? { host_label: hostLabel } : {}),
        ...(label ? { label } : {}),
        online: item.online !== false,
        ...(lastSyncedAt !== undefined ? { last_synced_at: lastSyncedAt } : {}),
      });
    }
  }
  const nextList = [...dedup.values()].sort((a, b) => a.id.localeCompare(b.id));
  const nextSig = JSON.stringify(nextList);
  host.onlineRemoteEnvironments = nextList;
  if (nextSig !== host.onlineRemoteEnvSig) {
    host.onlineRemoteEnvSig = nextSig;
    host.clearSummaryCache();
  }
}

export async function getSyncReceipts(
  host: UsageManagerHost,
  options?: { force?: boolean; scopedByEnvironment?: boolean },
): Promise<Record<string, SyncReceipt>> {
  const projectReceipts = (all: Record<string, SyncReceipt>): Record<string, SyncReceipt> => {
    if (options?.scopedByEnvironment) return { ...all };
    const out: Record<string, SyncReceipt> = {};
    for (const [k, v] of Object.entries(all)) {
      if (!k.includes('::')) out[k] = v;
    }
    return out;
  };
  if (!options?.force && host.syncReceiptsCache) {
    return projectReceipts(host.syncReceiptsCache);
  }
  const startEpoch = host.syncReceiptsEpoch;
  try {
    const receipts = await host.ledger.receipts({ scopedByEnvironment: true });
    if (host.syncReceiptsEpoch === startEpoch) {
      host.syncReceiptsCache = receipts;
    }
    return projectReceipts(receipts);
  } catch {
    return host.syncReceiptsCache ? projectReceipts(host.syncReceiptsCache) : {};
  }
}

export async function ingestRemoteUsageBatch(
  host: UsageManagerHost,
  events: LedgerEvent[],
  receipts: SyncReceipt[] = [],
  options?: { billingPrices?: Record<string, ApiPricingEntry> },
): Promise<{ saved: number; locksWritten?: number; receiptsWritten?: number; revision: number }> {
  const incomingEvents = Array.isArray(events) ? events : [];
  const incomingReceipts = Array.isArray(receipts) ? receipts : [];
  if (incomingEvents.length === 0 && incomingReceipts.length === 0) {
    return { saved: 0, locksWritten: 0, receiptsWritten: 0, revision: host.remoteSyncRevision };
  }
  return host.runSerializedLedgerSave(async () => {
    await host.loadUsageLedger();
    if (host.ledgerCorrupt) {
      throw new Error(bt('usage.warn.ledger_unreadable'));
    }
    await host.loadRateLocks();
    const billingPrices = options?.billingPrices
      ?? (!host.rateLocksUnavailable ? await host.getBillingPricingTable() : undefined);

    const normalizedEvents: LedgerEvent[] = incomingEvents.map(raw => {
      const env = normalizeEventEnvironment({
        environment_kind: raw.environment_kind ?? 'ssh',
        environment_id: raw.environment_id,
        environment_label: raw.environment_label,
      });
      const rawModel = raw.model;
      const resolvedEffort =
        normalizeThinkingEffort(raw.thinking_effort) ??
        (typeof rawModel === 'string' && rawModel ? extractThinkingEffort(rawModel) : undefined);
      return {
        ...raw,
        model: resolveDatabaseModelFullName(rawModel, null, undefined, { canonicalUnknown: true }),
        ...(resolvedEffort ? { thinking_effort: resolvedEffort } : {}),
        environment_kind: raw.environment_kind ?? env.kind,
        environment_id: raw.environment_id ?? env.id,
        environment_label: raw.environment_label ?? env.label,
      };
    });

    const res = await host.ledger.save(normalizedEvents, {
      ...(billingPrices ? { billingPrices } : {}),
      ...(incomingReceipts.length > 0 ? { receipts: incomingReceipts } : {}),
    });
    if (!host.ledgerCorrupt) {
      host.ledgerUnavailable = false;
    }

    if (!host.largeLedger) {
      for (const ev of normalizedEvents) {
        const key = ev.event_key;
        if (!key) continue;
        let targetKey = key;
        let prev = host.usageLedgerEvents.get(key);
        if (
          prev &&
          prev.environment_id &&
          ev.environment_id &&
          prev.environment_id !== ev.environment_id &&
          !areSameKeyEventsCompatible(prev, ev)
        ) {
          const hasRemoteExecKeyCollision = Boolean(prev.execution || ev.execution);
          const isLegacySharedEmptyExecKeyCollision = Boolean(
            !prev.execution &&
            !ev.execution &&
            ev.source_id &&
            typeof ev.generation_index === 'number' &&
            Number.isSafeInteger(ev.generation_index) &&
            key === computeSharedEmptyExecutionEventKey(ev.source_id, ev.generation_index),
          );
          const isStaleSameSourceReplay = Boolean(
            prev.source_id &&
            ev.source_id &&
            prev.source_id === ev.source_id &&
            (ev.source_observed_at ?? 0) > 0 &&
            (prev.source_observed_at ?? 0) > 0 &&
            (ev.source_observed_at ?? 0) < (prev.source_observed_at ?? 0),
          );
          if (hasRemoteExecKeyCollision || isLegacySharedEmptyExecKeyCollision || !isStaleSameSourceReplay) {
            const resolvedConflict = host.resolveInMemoryConflictTarget(key, ev);
            targetKey = resolvedConflict.targetKey;
            prev = resolvedConflict.prev;
          }
        }
        // P0-01/P0-02/F10/F11 forward arrival in memory map: collapse matching empty-execution record
        // into new execution key only when no other distinct compatible execution exists at the same slot.
        if (ev.execution && ev.source_id && typeof ev.generation_index === 'number') {
          const aliasEnvs = [...(ev.alias_environment_ids ?? []), ...(prev?.alias_environment_ids ?? [])];
          for (const emptyKey of computeSharedEmptyExecutionCandidateKeys(ev.source_id, ev.generation_index, ev.environment_id, aliasEnvs)) {
            if (emptyKey === targetKey) continue;
            const emptyPrev = host.usageLedgerEvents.get(emptyKey);
            if (!emptyPrev || !isCompatibleExecutionBackfillMatch(ev, emptyPrev)) continue;
            let hasOtherCompatibleExec = false;
            for (const [candKey, candEv] of host.usageLedgerEvents.entries()) {
              if (candKey === targetKey || candKey === emptyKey) continue;
              if (candEv.source_id !== ev.source_id || candEv.generation_index !== ev.generation_index) continue;
              if (candEv.execution && candEv.execution !== ev.execution && isCompatibleExecutionBackfillMatch(candEv, emptyPrev)) {
                hasOtherCompatibleExec = true;
                break;
              }
            }
            if (hasOtherCompatibleExec) continue;
            host.deleteLedgerEventFromMap(emptyKey);
            host.pendingLedgerEvents.delete(emptyKey);
            if (host.rateLocks[emptyKey] && !host.rateLocks[targetKey]) {
              host.rateLocks[targetKey] = host.rateLocks[emptyKey]!;
            }
            if (!prev) prev = emptyPrev;
          }
        } else if (!prev && !ev.execution && ev.source_id && typeof ev.generation_index === 'number') {
          // P0-01 reverse arrival in memory map: merge into sole compatible canonical record with execution
          let soleMatch: [string, LedgerEvent] | null = null;
          let ambiguous = false;
          for (const [candKey, candEv] of host.usageLedgerEvents.entries()) {
            if (candKey === key || candEv.source_id !== ev.source_id || candEv.generation_index !== ev.generation_index) continue;
            if (isCompatibleExecutionBackfillMatch(candEv, ev)) {
              if (soleMatch) {
                ambiguous = true;
                break;
              }
              soleMatch = [candKey, candEv];
            }
          }
          if (soleMatch && !ambiguous) {
            targetKey = soleMatch[0];
            prev = soleMatch[1];
          }
        }
        if (prev && !shouldIncomingEventReplaceValues(prev, ev)) {
          const enriched = mergeSharedOlderObservationIntoNewer(prev, ev, { preserveTargetEnvironment: true });
          if (!enriched) continue;
          const preserved: LedgerEvent = {
            ...enriched,
            event_key: targetKey,
            ...(ev.execution && !enriched.execution ? { execution: ev.execution } : {}),
          };
          host.setLedgerEventInMap(targetKey, preserved);
          host.pendingLedgerEvents.delete(targetKey);
          continue;
        }
        const incomingForTarget: LedgerEvent = targetKey === key
          ? ev
          : { ...ev, event_key: targetKey, execution: prev?.execution ?? ev.execution };
        const merged = host.mergeLedgerEventRecord(prev, incomingForTarget);
        host.setLedgerEventInMap(targetKey, merged);
        host.pendingLedgerEvents.delete(targetKey);
      }
      host.usageLedgerDirty = host.pendingLedgerEvents.size > 0;
      if (host.usageLedgerEvents.size > 50_000) {
        host.largeLedger = true;
        host.largeLedgerBaselinePresent = true;
        host.clearLedgerEventsMap();
      }
    }

    if (incomingReceipts.length > 0) {
      host.syncReceiptsEpoch++;
      if (host.syncReceiptsCache) {
        const nextReceipts = { ...host.syncReceiptsCache };
        for (const rec of incomingReceipts) {
          if (!rec?.source_id) continue;
          if (rec.environment_id) {
            const scopedKey = `${rec.environment_id}::${rec.source_id}`;
            if (shouldReplaceSyncReceipt(nextReceipts[scopedKey], rec)) {
              nextReceipts[scopedKey] = rec;
            }
          }
          if (shouldReplaceSyncReceipt(nextReceipts[rec.source_id], rec)) {
            nextReceipts[rec.source_id] = rec;
          }
        }
        host.syncReceiptsCache = nextReceipts;
      }
    }

    if ((res.locksWritten ?? 0) > 0 && host.rateLocksLoaded && !host.rateLocksUnavailable && !host.largeLedger) {
      if (res.writtenLocks) {
        host.applyIncrementalWrittenLocks(res.writtenLocks);
      } else {
        await host.syncInMemoryRateLocks();
      }
    }

    if ((res.saved ?? 0) > 0 || incomingEvents.length > 0) {
      host.remoteSyncRevision++;
      host.clearSummaryCache();
      host.lastSmallScanCache = null;
    }
    if (res.ledgerState && host.usageLedgerLoaded && host.loadedLedgerInstanceId && res.ledgerState.instanceId === host.loadedLedgerInstanceId) {
      if (
        res.ledgerState.maxSeq >= host.loadedLedgerMaxSeq &&
        res.ledgerState.rateRevision >= host.loadedLedgerRateRevision &&
        (host.largeLedger || res.ledgerState.eventsCount >= host.loadedLedgerEventsCount)
      ) {
        host.loadedLedgerMaxSeq = res.ledgerState.maxSeq;
        host.loadedLedgerRateRevision = res.ledgerState.rateRevision;
        host.loadedLedgerEventsCount = res.ledgerState.eventsCount;
      }
    } else {
      await host.syncLoadedLedgerWatermarks();
    }
    return { ...res, revision: host.remoteSyncRevision };
  });
}
