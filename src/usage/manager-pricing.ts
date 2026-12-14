import { basename } from 'node:path';
import { bt } from '../i18n.js';
import {
  PRICING_METADATA,
  resolveContextTierPricing,
  type ApiPricing,
  type ApiPricingEntry,
  type ApiPricingInterval,
} from '../pricing.js';
import {
  buildPricingSyncStatus,
  executeRemotePricingSync,
  loadPricingSyncState,
  loadRawPricingTable,
  saveCustomPricingCache,
  selectRemotePricingCandidateUrls,
} from '../usage-pricing.js';
import type {
  PricingSyncResult,
  PricingSyncStatus,
  UsageManagerHost,
} from './manager-types.js';

export async function ensureSyncStateLoaded(host: UsageManagerHost): Promise<void> {
  if (host.syncStateLoaded) return;
  if (!host.syncStatePromise) {
    host.syncStatePromise = (async () => {
      const snapshot = host.pricingSyncStateSnapshot();
      await loadPricingSyncState(host.remotePricingCachePath, host.pricingSyncStatePath, snapshot);
      host.applyPricingSyncState(snapshot);
      host.syncStateLoaded = true;
    })().finally(() => {
      host.syncStatePromise = undefined;
    });
  }
  await host.syncStatePromise;
}

export async function isAutoPricingSyncDue(host: UsageManagerHost, now = Date.now()): Promise<boolean> {
  await host.ensureSyncStateLoaded();
  return now >= host.nextAutoSyncAt;
}

export async function hydratePricingCatalog(host: UsageManagerHost): Promise<void> {
  await host.ensureSyncStateLoaded();
  await host.getRawPricingCatalog();
}

export async function previewRevalueHistory(
  host: UsageManagerHost,
  mode: 'force_all' | 'unpriced_only' = 'force_all',
) {
  if (mode !== 'force_all' && mode !== 'unpriced_only') {
    throw Error(`Unsupported revalue mode: ${String(mode)}`);
  }
  await host.getUsageSummary(true);
  const liveFiles = (await host.discoverDatabaseFiles()).map(path => basename(path));
  return host.ledger.revalue({
    action: 'preview',
    mode,
    prices: await host.getBillingPricingTable(),
    accounts: [],
    liveFiles,
    now: Math.floor(Date.now() / 1000),
  });
}

async function mutateHistoricalPricing<T>(
  host: UsageManagerHost,
  operation: () => Promise<T>,
): Promise<T> {
  while (host.pricingMutation) await host.pricingMutation.catch(() => {});
  const pendingReads = [
    ...Array.from(host.inFlightByKey.values(), entry => entry.promise),
    ...(host.scanInFlight ? [host.scanInFlight.promise] : []),
  ];
  const pendingLocks = host.rateLocksLoading;
  const work = (async () => {
    if (pendingReads.length > 0) await Promise.allSettled(pendingReads);
    if (pendingLocks) await pendingLocks.catch(() => {});
    const prevSave = host.ledgerSaveQueue;
    let releaseApply!: () => void;
    const applyGate = new Promise<void>(resolve => { releaseApply = resolve; });
    host.ledgerSaveQueue = prevSave.catch(() => {}).then(() => applyGate);
    await prevSave.catch(() => {});
    try {
      host.pricingRevalueApplying = applyGate;
      return await operation();
    } finally {
      host.pricingRevalueApplying = undefined;
      releaseApply();
    }
  })();
  host.pricingMutation = work;
  try {
    return await work;
  } finally {
    if (host.pricingMutation === work) host.pricingMutation = undefined;
  }
}

export async function revalueHistory(
  host: UsageManagerHost,
  confirmed = false,
  options?: { mode?: 'force_all' | 'unpriced_only'; previewId?: string },
): Promise<{ before: number; after: number; message: string }> {
  if (options?.mode !== undefined && options.mode !== 'force_all' && options.mode !== 'unpriced_only') {
    throw Error(`Unsupported revalue mode: ${String(options.mode)}`);
  }
  if (!confirmed) throw Error(bt('usage.err.revalue_confirm'));
  if (!options?.previewId) throw Error(bt('usage.err.revalue_preview_required'));
  return mutateHistoricalPricing(host, async () => {
    const result = await host.ledger.revalue({
      action: 'apply',
      confirmed,
      mode: options.mode,
      previewId: options.previewId,
      prices: await host.getBillingPricingTable(),
      accounts: [],
      now: Math.floor(Date.now() / 1000),
    });
    host.rateLocksLoaded = false;
    host.rateLocksFileFatal = false;
    host.rateLocksDirty = false;
    host.rateLocksFullSyncNeeded = false;
    host.dirtyRateLockKeys.clear();
    host.rateLocks = Object.create(null);
    host.rateLocksRevision++;
    host.pricingRevisionSeq++;
    host.pendingRemovedLockKeys.clear();
    host.clearSummaryCache();
    host.invalidateScanBaselines();
    host.snapshots.clear();
    host.loadedLedgerRateRevision = (await host.ledger.ledgerState().catch(() => null))?.rateRevision ?? host.loadedLedgerRateRevision;
    host.onPricingUpdatedHook?.({ version: host.lastSyncedVersion || PRICING_METADATA.version });
    return result;
  });
}

export async function restoreRevalueHistory(
  host: UsageManagerHost,
  previewId: string,
  confirmed = false,
) {
  return mutateHistoricalPricing(host, async () => {
    const result = await host.ledger.revalue({
      action: 'restore',
      previewId,
      confirmed,
      prices: await host.getBillingPricingTable(),
      accounts: [],
      now: Math.floor(Date.now() / 1000),
    });
    host.rateLocksLoaded = false;
    host.rateLocksFileFatal = false;
    host.rateLocksDirty = false;
    host.rateLocksFullSyncNeeded = false;
    host.dirtyRateLockKeys.clear();
    host.rateLocks = Object.create(null);
    host.rateLocksRevision++;
    host.pricingRevisionSeq++;
    host.pendingRemovedLockKeys.clear();
    host.clearSummaryCache();
    host.invalidateScanBaselines();
    host.snapshots.clear();
    host.loadedLedgerRateRevision = (await host.ledger.ledgerState({ includeReceipts: false }).catch(() => null))?.rateRevision ?? host.loadedLedgerRateRevision;
    host.onPricingUpdatedHook?.({ version: host.lastSyncedVersion || PRICING_METADATA.version });
    return result;
  });
}

export async function getRawPricingCatalog(
  host: UsageManagerHost,
): Promise<{ raw: Record<string, ApiPricingEntry>; publicKeys: Set<string> }> {
  const { merged, billingPrices, warnings, publicKeys } = await loadRawPricingTable(
    host.remotePricingCachePath,
    host.pricingCachePath,
  );
  host.lastBillingPricingTable = billingPrices;
  host.pricingWarnings = host.withStickyPricingWarnings(warnings);
  return { raw: merged, publicKeys };
}

export async function getRawPricingTable(
  host: UsageManagerHost,
): Promise<Record<string, ApiPricingEntry>> {
  const { raw } = await host.getRawPricingCatalog();
  return raw;
}

export async function getBillingPricingTable(
  host: UsageManagerHost,
): Promise<Record<string, ApiPricingEntry>> {
  const { billingPrices, warnings } = await loadRawPricingTable(
    host.remotePricingCachePath,
    host.pricingCachePath,
  );
  host.lastBillingPricingTable = billingPrices;
  host.pricingWarnings = host.withStickyPricingWarnings(warnings);
  return billingPrices;
}

export async function getPricingTable(
  host: UsageManagerHost,
  timestampSeconds = Math.floor(Date.now() / 1000),
): Promise<Record<string, ApiPricing>> {
  const raw = await host.getRawPricingTable();
  return host.resolvePricingTableFromRaw(raw, timestampSeconds);
}

/**
 * 仅返回当前 Antigravity 官方包含模型对应的生效价格基准，不包含已下线历史模型；
 * 历史事件计价仍通过 getRawPricingTable() / rateLocks 独立保留，互不影响。
 */
export async function getActivePricingTable(
  host: UsageManagerHost,
  timestampSeconds = Math.floor(Date.now() / 1000),
  activeModelIds?: Iterable<string> | null,
): Promise<Record<string, ApiPricing>> {
  const raw = await host.getRawPricingTable();
  if (
    activeModelIds === undefined &&
    host.activeOfficialModels !== null &&
    host.activeOfficialModels.length === 0 &&
    (host.activeUnpricedOfficialModels?.length ?? 0) > 0
  ) {
    return Object.create(null);
  }
  return host.resolvePricingTableFromRaw(raw, timestampSeconds, host.canonicalActivePricingKeys(activeModelIds, Object.keys(raw)));
}

export async function syncRemotePricing(
  host: UsageManagerHost,
  feedUrl?: string,
  force = false,
): Promise<PricingSyncResult> {
  if (!force && host.isAutoPricingNetworkDisabled()) {
    return { synced: false, error: 'auto pricing network disabled' };
  }
  if (host.pricingSyncInFlight) {
    if (!force && !feedUrl) {
      return host.pricingSyncInFlight;
    }
    await host.pricingSyncInFlight.catch(() => {});
  }
  const run = (async (): Promise<PricingSyncResult> => {
    await host.ensureSyncStateLoaded();
    const candidateUrls = selectRemotePricingCandidateUrls({
      feedUrl,
      customRemoteUrlConfigured: host.customRemoteUrlConfigured,
      remotePricingUrl: host.remotePricingUrl,
      fallbackPricingUrls: host.fallbackPricingUrls,
    });
    const now = Date.now();
    if (!force && now < host.nextAutoSyncAt) {
      return { synced: false, error: bt('usage.err.sync_rate_limited') };
    }
    const snapshot = host.pricingSyncStateSnapshot();
    const result = await executeRemotePricingSync({
      candidateUrls,
      remotePricingCachePath: host.remotePricingCachePath,
      pricingSyncStatePath: host.pricingSyncStatePath,
      state: snapshot,
      now,
      force,
      allowLoopback: host.customRemoteUrlConfigured,
    });
    host.applyPricingSyncState(snapshot);
    host.syncStateLoaded = true;
    if (!result.synced) {
      return result;
    }
    if (result.unchanged) {
      let healedCount = 0;
      if (force || !host.unchangedHealChecked) {
        host.unchangedHealChecked = true;
        try {
          healedCount = await host.autoHealUnpricedHistory();
        } catch {}
        if (healedCount > 0) {
          host.clearSummaryCache();
          host.snapshots.clear();
          host.pricingRevisionSeq += 1;
          try {
            host.onPricingUpdatedHook?.({ version: result.version, healedCount });
          } catch {}
        }
      }
      return { ...result, healedCount };
    }
    host.unchangedHealChecked = true;
    host.clearSummaryCache();
    host.snapshots.clear();
    let healedCount = 0;
    try {
      healedCount = await host.autoHealUnpricedHistory();
    } catch {}
    host.pricingRevisionSeq += 1;
    try {
      host.onPricingUpdatedHook?.({ version: result.version, healedCount });
    } catch {}
    return { ...result, healedCount };
  })();
  host.pricingSyncInFlight = run;
  try {
    return await run;
  } finally {
    if (host.pricingSyncInFlight === run) {
      host.pricingSyncInFlight = undefined;
    }
  }
}

export async function getPricingSyncStatus(host: UsageManagerHost): Promise<PricingSyncStatus> {
  await host.ensureSyncStateLoaded();
  const raw = await host.getRawPricingTable();
  const hasOnlyUnpriced =
    host.activeOfficialModels !== null &&
    host.activeOfficialModels.length === 0 &&
    (host.activeUnpricedOfficialModels?.length ?? 0) > 0;
  const activeKeys = hasOnlyUnpriced
    ? new Set<string>()
    : host.canonicalActivePricingKeys(host.activeOfficialModels, Object.keys(raw));
  const activeTable = hasOnlyUnpriced
    ? Object.create(null)
    : host.resolvePricingTableFromRaw(raw, Math.floor(Date.now() / 1000), activeKeys);
  const unpricedCount = host.activeUnpricedOfficialModels !== null
    ? host.activeUnpricedOfficialModels.filter((k) => !Object.hasOwn(activeTable, k)).length
    : (host.activeOfficialModels !== null
        ? [...activeKeys].filter((k) => !Object.hasOwn(raw, k)).length
        : 0);
  return buildPricingSyncStatus({
    autoSyncEnabled: host.autoRemotePricingSync,
    state: host.pricingSyncStateSnapshot(),
    remotePricingUrl: host.remotePricingUrl,
    modelCount: Object.keys(activeTable).length + unpricedCount,
  });
}

export async function savePricingTable(
  host: UsageManagerHost,
  table: Record<string, ApiPricing | ApiPricingInterval[]>,
): Promise<void> {
  await saveCustomPricingCache(host.pricingCachePath, table);
  host.clearSummaryCache();
  host.snapshots.clear();
  host.pricingRevisionSeq += 1;
  try {
    host.onPricingUpdatedHook?.({});
  } catch {}
}

/**
 * 自动智能补齐未计价历史记录（零按钮、用户无感）：
 * 仅针对历史账本中由于此前模型未定价而记录为 $0.00 或尚未落锁的条目，
 * 在获取到官方最新定价后，按真实发生物理时间戳匹配当时费率，
 * 自动补齐并锁定；已锁定且有正常费率的记录绝对不动。
 */
export async function autoHealUnpricedHistory(host: UsageManagerHost): Promise<number> {
  await host.loadUsageLedger();
  if (host.largeLedger) {
    if (host.ledgerUnavailable || host.archivedUnavailable || host.rateLocksUnavailable) return 0;
    if (host.usageLedgerDirty) await host.saveUsageLedger();
    const rawPricing = await host.getBillingPricingTable();
    const dbPaths = await host.discoverDatabaseFiles();
    const aggregated = await host.ledger.aggregate({
      prices: rawPricing,
      accountId: 'all',
      environmentId: 'all',
      environments: host.onlineRemoteEnvironments,
      remoteSyncRevision: host.remoteSyncRevision,
      accounts: host.knownAccounts,
      liveFiles: dbPaths.map(path => basename(path)),
      now: Math.floor(Date.now() / 1000),
    });
    const healed = (aggregated as typeof aggregated & { healed_unpriced_count?: number }).healed_unpriced_count ?? 0;
    host.clearSummaryCache();
    host.snapshots.clear();
    if (healed > 0) {
      await host.getUsageSummary(true);
    }
    return healed;
  }

  await host.loadRateLocks();
  if (host.rateLocksUnavailable) return 0;
  if (host.largeLedger) {
    if (host.ledgerUnavailable || host.archivedUnavailable) return 0;
    const dbPaths = await host.discoverDatabaseFiles();
    const aggregated = await host.ledger.aggregate({
      prices: await host.getBillingPricingTable(),
      accountId: 'all',
      environmentId: 'all',
      environments: host.onlineRemoteEnvironments,
      remoteSyncRevision: host.remoteSyncRevision,
      accounts: host.knownAccounts,
      liveFiles: dbPaths.map(path => basename(path)),
      now: Math.floor(Date.now() / 1000),
    });
    const healed = (aggregated as typeof aggregated & { healed_unpriced_count?: number }).healed_unpriced_count ?? 0;
    host.clearSummaryCache();
    host.snapshots.clear();
    if (healed > 0) {
      await host.getUsageSummary(true);
    }
    return healed;
  }
  const unpricedKeys: string[] = [];
  const beforeValidLockedKeys = new Set<string>();
  for (const [key, value] of Object.entries(host.rateLocks)) {
    const ledgerEv = host.usageLedgerEvents.get(key);
    const cw = ledgerEv?.cache_write_tokens ?? 0;
    const lockedMissingCw = Boolean(
      cw > 0 &&
      value?.price &&
      (() => {
        const eff = resolveContextTierPricing(value.price, (ledgerEv?.input_tokens ?? 0) + (ledgerEv?.cached_tokens ?? 0) + cw);
        return !Number.isFinite(eff.cacheWrite) || eff.cacheWrite! < 0;
      })(),
    );
    if (host.isUnpricedRateLock(value) || lockedMissingCw) {
      unpricedKeys.push(key);
    } else {
      beforeValidLockedKeys.add(key);
    }
  }
  for (const key of unpricedKeys) {
    delete host.rateLocks[key];
    host.pendingRemovedLockKeys.add(key);
  }
  if (unpricedKeys.length > 0) {
    host.rateLocksDirty = true;
  }
  host.clearSummaryCache();
  host.snapshots.clear();

  await host.getUsageSummary(true);
  let healedCount = 0;
  for (const [key, value] of Object.entries(host.rateLocks)) {
    if (!beforeValidLockedKeys.has(key) && !host.isUnpricedRateLock(value)) {
      healedCount++;
    }
  }
  return healedCount;
}
