import { basename } from 'node:path';
import { warnThrottled } from '../diag-log.js';
import { bt } from '../i18n.js';
import type { ApiPricing, ApiPricingEntry } from '../pricing.js';
import type { LedgerEvent } from '../usage-ledger.js';
import type { RateLockValue, UsageManagerHost } from './manager-types.js';
import { internRateLockPrice } from './manager-persistence.js';

export function runSerializedLedgerSave<T>(host: UsageManagerHost, fn: () => Promise<T>): Promise<T> {
  const run = host.ledgerSaveQueue
    .catch(() => {})
    .then(async () => {
      while (host.pricingRevalueApplying) {
        await host.pricingRevalueApplying.catch(() => {});
      }
      return fn();
    });
  host.ledgerSaveQueue = run;
  return run;
}

export async function syncInMemoryRateLocks(host: UsageManagerHost): Promise<void> {
  if (!host.rateLocksLoaded || host.rateLocksUnavailable || host.largeLedger) return;
  try {
    const indexed = await host.ledger.locks();
    const internCache = new Map<ApiPricing, ApiPricing>();
    let changed = false;
    for (const [key, value] of Object.entries(indexed)) {
      if (host.pendingRemovedLockKeys.has(key)) continue;
      if (host.dirtyRateLockKeys.has(key)) continue;
      if (host.rateLocksFullSyncNeeded && host.rateLocks[key]) continue;
      const nextPrice = internRateLockPrice(host, value.price, internCache);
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
  const internCache = new Map<ApiPricing, ApiPricing>();
  let changed = false;
  for (const [key, value] of Object.entries(writtenLocks)) {
    if (host.pendingRemovedLockKeys.has(key)) continue;
    if (host.dirtyRateLockKeys.has(key)) continue;
    if (host.rateLocksFullSyncNeeded && host.rateLocks[key]) continue;
    const nextPrice = internRateLockPrice(host, value.price, internCache);
    const prev = host.rateLocks[key];
    if (!prev || prev.usd !== value.usd || prev.price !== nextPrice) {
      host.rateLocks[key] = { usd: value.usd, price: nextPrice };
      changed = true;
    }
    host.pendingRemovedLockKeys.delete(key);
  }
  if (changed) host.rateLocksRevision++;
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
      const billingPrices =
        billingPricesOverride ?? (!host.rateLocksUnavailable ? await host.getBillingPricingTable() : undefined);
      const res = await host.ledger.save(
        pending,
        billingPrices || pendingReceipts.length > 0 || commitStamp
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
  const activePaths = dbPaths.filter((p) => {
    const st = host.discoveredStats.get(p);
    if (!st || !host.fileCache.has(p)) return true;
    return nowMs - Math.max(st.mtimeMs, st.walMtimeMs) <= 30 * 60_000;
  });
  let captured = 0;
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(8, activePaths.length) }, async () => {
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
    }),
  );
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
