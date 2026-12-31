import { basename, join } from 'node:path';
import { bt } from '../i18n.js';
import { computeActivePricingWindowSignature } from '../pricing.js';
import {
  isCompatibleLegacyEventMatch,
  matchesUsageAccountFilter,
  normalizeConversationSortBy,
  queryInMemoryUsageConversationsPage,
  type UsageConversationSortBy,
} from '../usage-aggregate.js';
import { queryInMemoryUsageEventsPage } from '../usage-events-query.js';
import { buildPricingWarningCodes, buildUsageSummaryReport } from '../usage-report.js';
import type {
  CustomDateRange,
  GenerationEvent,
  TokenUsageSummary,
} from '../usage-types.js';
import { runCollectScanPhase } from './manager-collect.js';
import { accumulateAccountScopeOptions } from './manager-quota-scope.js';
import { computeSummaryDiskFingerprint } from './summary-disk-fingerprint.js';
import {
  awaitSharedInFlight,
  createAbortError,
  type UsageManagerHost,
} from './manager-types.js';

/** Privacy-preserving request rows: metrics only, no database paths or conversation content. */
export async function getUsageEvents(
  host: UsageManagerHost,
  period: string,
  query = '',
  offset = 0,
  limit = 200,
  snapshotId?: string,
  pin = false,
  force = false,
  accountId?: string,
  environmentId?: string,
  customRange?: CustomDateRange,
  cursor?: string,
  signal?: AbortSignal,
  conversationId?: string,
) {
  if (signal?.aborted) throw createAbortError();
  if (period === 'custom' && !snapshotId && !customRange) {
    throw Error(bt('usage.err.custom_range_required', undefined, 'Custom date range is required'));
  }
  const inheritedCustomRange = period === 'custom' && !customRange && snapshotId
    ? (host.snapshots.get(snapshotId)?.ledger?.customRange ?? host.snapshots.get(snapshotId)?.summary.custom_range)
    : undefined;
  const resolvedCustomRange = period === 'custom' ? (customRange ?? inheritedCustomRange) : undefined;
  if (period === 'custom' && force && !resolvedCustomRange) {
    throw Error(bt('usage.err.custom_range_required', undefined, 'Custom date range is required'));
  }
  const accKey = accountId || 'all';
  const envKey = environmentId || 'all';
  const cacheKey = host.getSummaryCacheKey(accKey, envKey, resolvedCustomRange);
  if (!snapshotId || force) await host.getUsageSummary(force, accountId, environmentId, resolvedCustomRange, signal);
  let snapshot = (!force && snapshotId)
    ? host.snapshots.get(snapshotId)
    : host.snapshots.get(host.cachedSummariesByAccount.get(cacheKey)?.data.snapshot_id ?? '');
  if (!snapshotId && (!snapshot || snapshot.expires < Date.now())) {
    const refreshed = await host.getUsageSummary(true, accountId, environmentId, resolvedCustomRange, signal);
    snapshot = host.snapshots.get(refreshed.snapshot_id ?? '');
  }
  if (!snapshot || snapshot.expires < Date.now()) throw Error(bt('usage.err.snapshot_expired'));
  const effectiveCustomRange = period === 'custom'
    ? (resolvedCustomRange ?? snapshot.ledger?.customRange ?? snapshot.summary.custom_range)
    : undefined;
  if (period === 'custom' && !effectiveCustomRange) {
    throw Error(bt('usage.err.custom_range_required', undefined, 'Custom date range is required'));
  }
  let ledgerEffectiveSnapshot = snapshot.ledger;
  let ledgerEffectiveEnvironmentId = environmentId || 'all';
  let ledgerTargetEmail: string | undefined;
  if (snapshot.ledger) {
    const snapshotAccountId = snapshot.ledger.accountId ?? 'all';
    if (accountId && snapshotAccountId !== 'all' && accountId !== snapshotAccountId) {
      throw Error(bt('usage.err.snapshot_account_mismatch'));
    }
    const snapshotEnvId = snapshot.ledger.environmentId ?? 'all';
    if (environmentId && snapshotEnvId !== 'all' && environmentId !== snapshotEnvId) {
      throw Error(bt('usage.err.snapshot_account_mismatch'));
    }
    const effectiveAccountId = accountId || snapshotAccountId;
    ledgerEffectiveEnvironmentId = environmentId || snapshotEnvId;
    ledgerTargetEmail = snapshot.ledger.pinnedKnownAccounts !== undefined
      ? snapshot.ledger.pinnedKnownAccounts.find(account => account.id === effectiveAccountId)?.email
      : host.knownAccounts.find(account => account.id === effectiveAccountId)?.email;
    ledgerEffectiveSnapshot = (effectiveAccountId === snapshotAccountId && ledgerEffectiveEnvironmentId === snapshotEnvId)
      ? snapshot.ledger
      : {
          ...snapshot.ledger,
          ...(effectiveAccountId !== snapshotAccountId ? { resolvedAccountEmail: undefined } : {}),
          accountId: effectiveAccountId,
          environmentId: ledgerEffectiveEnvironmentId,
        };
  }
  const prevExpires = snapshot.expires;
  const pinnedHere = Boolean(pin);
  if (pinnedHere) {
    snapshot.pins++;
  }
  const rollbackTempPin = () => {
    if (!pinnedHere) return;
    snapshot.pins = Math.max(0, snapshot.pins - 1);
    if (snapshot.pins === 0) {
      snapshot.expires = prevExpires;
    }
  };
  if (ledgerEffectiveSnapshot) {
    const cleanCursor = typeof cursor === 'string' && cursor.trim().length > 0 ? cursor.trim() : undefined;
    let page;
    try {
      const summariesDbPath =
        typeof host.geminiDir === 'string' && host.geminiDir.trim()
          ? join(host.geminiDir, 'antigravity', 'conversation_summaries.db')
          : undefined;
      page = await host.ledger.events({
        snapshot: ledgerEffectiveSnapshot,
        period,
        query: query.slice(0, 200),
        offset: Math.max(0, Math.floor(offset) || 0),
        limit: Math.min(500, Math.max(1, Math.floor(limit) || 200)),
        ...(cleanCursor ? { cursor: cleanCursor } : {}),
        targetEmail: ledgerTargetEmail,
        environmentId: ledgerEffectiveEnvironmentId,
        ...(effectiveCustomRange ? { customRange: effectiveCustomRange } : {}),
        ...(conversationId ? { conversationId, ...(summariesDbPath ? { summariesDbPath } : {}) } : {}),
      }, signal ? { signal } : undefined);
    } catch (err) {
      rollbackTempPin();
      throw err;
    }
    if (snapshot.pins > 0) snapshot.expires = Date.now() + 600000;
    return {
      ...page,
      generated_at: snapshot.summary.generated_at,
      snapshot_id: snapshot.summary.snapshot_id,
      availability: snapshot.summary.availability,
      scope: snapshot.summary.scan_scope_description,
    };
  }
  const memSummariesDbPath =
    conversationId && typeof host.geminiDir === 'string' && host.geminiDir.trim()
      ? join(host.geminiDir, 'antigravity', 'conversation_summaries.db')
      : undefined;
  let page;
  try {
    page = queryInMemoryUsageEventsPage({
      snapshot,
      period,
      query,
      offset,
      limit,
      accountId,
      environmentId,
      customRange: effectiveCustomRange,
      cursor,
      conversationId,
      ...(memSummariesDbPath ? { summariesDbPath: memSummariesDbPath } : {}),
      knownAccounts: host.knownAccounts,
      memoryCursorKey: host.memoryCursorKey,
      resolvePricing: (pricingSource, model, timestampSeconds) =>
        host.resolvePricing(pricingSource, model, timestampSeconds),
      resolveCost: (event, price) => host.lockedCost(event, price),
    });
  } catch (err) {
    rollbackTempPin();
    throw err;
  }
  if (snapshot.pins > 0) snapshot.expires = Date.now() + 600000;
  if (host.rateLocksDirty) {
    host.rateLocksDirty = false;
    await host.saveRateLocks().catch(() => {});
  }
  return page;
}

/** Privacy-preserving conversation aggregates (Top cost / tokens / requests / recent). */
export async function getUsageConversations(
  host: UsageManagerHost,
  period: string,
  query = '',
  sortBy: UsageConversationSortBy = 'cost',
  offset = 0,
  limit = 100,
  snapshotId?: string,
  pin = false,
  force = false,
  accountId?: string,
  environmentId?: string,
  customRange?: CustomDateRange,
  signal?: AbortSignal,
) {
  if (signal?.aborted) throw createAbortError();
  if (period === 'custom' && !snapshotId && !customRange) {
    throw Error(bt('usage.err.custom_range_required', undefined, 'Custom date range is required'));
  }
  const inheritedCustomRange = period === 'custom' && !customRange && snapshotId
    ? (host.snapshots.get(snapshotId)?.ledger?.customRange ?? host.snapshots.get(snapshotId)?.summary.custom_range)
    : undefined;
  const resolvedCustomRange = period === 'custom' ? (customRange ?? inheritedCustomRange) : undefined;
  if (period === 'custom' && force && !resolvedCustomRange) {
    throw Error(bt('usage.err.custom_range_required', undefined, 'Custom date range is required'));
  }
  const accKey = accountId || 'all';
  const envKey = environmentId || 'all';
  const cacheKey = host.getSummaryCacheKey(accKey, envKey, resolvedCustomRange);
  if (!snapshotId || force) await host.getUsageSummary(force, accountId, environmentId, resolvedCustomRange, signal);
  let snapshot = (!force && snapshotId)
    ? host.snapshots.get(snapshotId)
    : host.snapshots.get(host.cachedSummariesByAccount.get(cacheKey)?.data.snapshot_id ?? '');
  if (!snapshotId && (!snapshot || snapshot.expires < Date.now())) {
    const refreshed = await host.getUsageSummary(true, accountId, environmentId, resolvedCustomRange, signal);
    snapshot = host.snapshots.get(refreshed.snapshot_id ?? '');
  }
  if (!snapshot || snapshot.expires < Date.now()) throw Error(bt('usage.err.snapshot_expired'));
  const effectiveCustomRange = period === 'custom'
    ? (resolvedCustomRange ?? snapshot.ledger?.customRange ?? snapshot.summary.custom_range)
    : undefined;
  if (period === 'custom' && !effectiveCustomRange) {
    throw Error(bt('usage.err.custom_range_required', undefined, 'Custom date range is required'));
  }
  const normalizedSort = normalizeConversationSortBy(sortBy);
  let ledgerEffectiveSnapshot = snapshot.ledger;
  let ledgerEffectiveEnvironmentId = environmentId || 'all';
  let ledgerTargetEmail: string | undefined;
  if (snapshot.ledger) {
    const snapshotAccountId = snapshot.ledger.accountId ?? 'all';
    if (accountId && snapshotAccountId !== 'all' && accountId !== snapshotAccountId) {
      throw Error(bt('usage.err.snapshot_account_mismatch'));
    }
    const snapshotEnvId = snapshot.ledger.environmentId ?? 'all';
    if (environmentId && snapshotEnvId !== 'all' && environmentId !== snapshotEnvId) {
      throw Error(bt('usage.err.snapshot_account_mismatch'));
    }
    const effectiveAccountId = accountId || snapshotAccountId;
    ledgerEffectiveEnvironmentId = environmentId || snapshotEnvId;
    ledgerTargetEmail = snapshot.ledger.pinnedKnownAccounts !== undefined
      ? snapshot.ledger.pinnedKnownAccounts.find(account => account.id === effectiveAccountId)?.email
      : host.knownAccounts.find(account => account.id === effectiveAccountId)?.email;
    ledgerEffectiveSnapshot = (effectiveAccountId === snapshotAccountId && ledgerEffectiveEnvironmentId === snapshotEnvId)
      ? snapshot.ledger
      : {
          ...snapshot.ledger,
          ...(effectiveAccountId !== snapshotAccountId ? { resolvedAccountEmail: undefined } : {}),
          accountId: effectiveAccountId,
          environmentId: ledgerEffectiveEnvironmentId,
        };
  }
  const prevExpires = snapshot.expires;
  const pinnedHere = Boolean(pin);
  if (pinnedHere) snapshot.pins++;
  const rollbackTempPin = () => {
    if (!pinnedHere) return;
    snapshot.pins = Math.max(0, snapshot.pins - 1);
    if (snapshot.pins === 0) snapshot.expires = prevExpires;
  };
  const summariesDbPath =
    typeof host.geminiDir === 'string' && host.geminiDir.trim()
      ? join(host.geminiDir, 'antigravity', 'conversation_summaries.db')
      : undefined;
  if (ledgerEffectiveSnapshot) {
    let page;
    try {
      page = await host.ledger.conversations({
        snapshot: ledgerEffectiveSnapshot,
        period,
        query: query.slice(0, 200),
        sortBy: normalizedSort,
        offset: Math.max(0, Math.floor(offset) || 0),
        limit: Math.min(500, Math.max(1, Math.floor(limit) || 100)),
        targetEmail: ledgerTargetEmail,
        environmentId: ledgerEffectiveEnvironmentId,
        ...(effectiveCustomRange ? { customRange: effectiveCustomRange } : {}),
        ...(summariesDbPath ? { summariesDbPath } : {}),
      }, signal ? { signal } : undefined);
    } catch (err) {
      rollbackTempPin();
      throw err;
    }
    if (snapshot.pins > 0) snapshot.expires = Date.now() + 600000;
    return {
      ...page,
      period,
      selected_account_id: ledgerEffectiveSnapshot.accountId ?? 'all',
      selected_environment_id: ledgerEffectiveEnvironmentId,
      available_accounts: snapshot.summary.available_accounts,
      available_environments: snapshot.summary.available_environments,
      generated_at: snapshot.summary.generated_at,
      snapshot_id: snapshot.summary.snapshot_id,
      availability: snapshot.summary.availability,
      scope: snapshot.summary.scan_scope_description,
    };
  }
  let page;
  try {
    page = queryInMemoryUsageConversationsPage({
      snapshot,
      period,
      query,
      sortBy: normalizedSort,
      offset,
      limit,
      accountId,
      environmentId,
      customRange: effectiveCustomRange,
      ...(summariesDbPath ? { summariesDbPath } : {}),
      knownAccounts: host.knownAccounts,
      resolvePricing: (pricingSource, model, timestampSeconds) =>
        host.resolvePricing(pricingSource, model, timestampSeconds),
      resolveCost: (event, price) => host.lockedCost(event, price),
    });
  } catch (err) {
    rollbackTempPin();
    throw err;
  }
  if (snapshot.pins > 0) snapshot.expires = Date.now() + 600000;
  if (host.rateLocksDirty) {
    host.rateLocksDirty = false;
    await host.saveRateLocks().catch(() => {});
  }
  return {
    ...page,
    period,
    selected_account_id: accountId ?? snapshot.summary.selected_account_id ?? 'all',
    selected_environment_id: environmentId ?? snapshot.summary.selected_environment_id ?? 'all',
    available_accounts: snapshot.summary.available_accounts,
    available_environments: snapshot.summary.available_environments,
  };
}

/**
 * 收集并聚合全量 Token 统计与 API 账单报告（带 30 秒内存 TTL 缓存与扫描基线解耦复用）
 */
export async function getUsageSummary(
  host: UsageManagerHost,
  forceRefresh = false,
  accountId?: string,
  environmentId?: string,
  customRange?: CustomDateRange,
  signal?: AbortSignal,
): Promise<TokenUsageSummary> {
  if (signal?.aborted) throw createAbortError();
  const accKey = accountId || 'all';
  const envKey = environmentId || 'all';
  const cacheKey = host.getSummaryCacheKey(accKey, envKey, customRange);
  const existing = host.inFlightByKey.get(cacheKey);
  if (existing) {
    if (!forceRefresh || existing.forced) {
      return awaitSharedInFlight(existing, signal);
    }
    let pending = host.pendingForcedByKey.get(cacheKey);
    if (!pending) {
      const deferredController = new AbortController();
      const deferredPromise = existing.promise
        .catch(() => {})
        .then(() => {
          if (deferredController.signal.aborted) {
            throw createAbortError();
          }
          return host.getUsageSummary(true, accountId, environmentId, customRange, deferredController.signal);
        })
        .finally(() => {
          if (host.pendingForcedByKey.get(cacheKey) === pending) {
            host.pendingForcedByKey.delete(cacheKey);
          }
        });
      void deferredPromise.catch(() => {});
      pending = { promise: deferredPromise, controller: deferredController, waiters: 0 };
      host.pendingForcedByKey.set(cacheKey, pending);
    }
    return awaitSharedInFlight(pending, signal);
  }
  const controller = new AbortController();
  const work = host.collectUsage(forceRefresh, accountId, environmentId, customRange, controller.signal);
  const entry = { promise: work, forced: forceRefresh, controller, waiters: 0 };
  host.inFlightByKey.set(cacheKey, entry);
  void work.finally(() => {
    if (host.inFlightByKey.get(cacheKey) === entry) {
      host.inFlightByKey.delete(cacheKey);
    }
  }).catch(() => {});
  return awaitSharedInFlight(entry, signal);
}

export async function collectUsage(
  host: UsageManagerHost,
  forceRefresh: boolean,
  accountId?: string,
  environmentId?: string,
  customRange?: CustomDateRange,
  requestSignal?: AbortSignal,
  reportIngestionOnly = false,
): Promise<TokenUsageSummary> {
  const phase = await runCollectScanPhase(host, {
    forceRefresh,
    accountId,
    environmentId,
    customRange,
    requestSignal,
    reportIngestionOnly,
  });
  if (phase.kind === 'summary') {
    return phase.summary;
  }

  const { ctx, runLargeLedgerAggregate, buildReportIngestionSummary } = phase;
  const {
    currentMappingEpoch,
    accKey,
    envKey,
    cacheKey,
    reusedSmallScan,
    allEvents,
    dbPaths,
    archivedStampParts,
    generationsScanned,
    skippedLargeRecords,
    failedDatabasesCount,
    cachedDatabasesCount,
    diagnostics,
    allCacheHits,
    clearedMemoryDuringLargeScan,
    precomputedEventsDigest,
    probeSampledDbTags,
  } = ctx;
  let { archivedDbCount, liveEventsCount } = ctx;

  if (!reusedSmallScan) {
    liveEventsCount = allEvents.length;

    for (const event of allEvents) host.upsertLedger(event);

    // 从追加型永久总账（UsageLedger）合并已离线/已归档或被官方清理的会话事件
    const seenEventKeys = new Set<string>();
    const seenByLegacyKey = new Map<string, GenerationEvent[]>();
    const hasCompatibleSeenLegacy = (ev: GenerationEvent): boolean => {
      if (!ev.legacy_event_key) return false;
      const list = seenByLegacyKey.get(ev.legacy_event_key);
      if (!list) return false;
      return list.some(prev => isCompatibleLegacyEventMatch(ev, prev));
    };
    const recordSeenLegacy = (ev: GenerationEvent): void => {
      if (!ev.legacy_event_key) return;
      const list = seenByLegacyKey.get(ev.legacy_event_key) ?? [];
      list.push(ev);
      seenByLegacyKey.set(ev.legacy_event_key, list);
    };
    const uniqueLiveEvents: GenerationEvent[] = [];
    for (const ev of allEvents) {
      if (ev.event_key) {
        if (seenEventKeys.has(ev.event_key)) continue;
        seenEventKeys.add(ev.event_key);
      }
      if (hasCompatibleSeenLegacy(ev)) continue;
      recordSeenLegacy(ev);
      uniqueLiveEvents.push(ev);
    }
    if (uniqueLiveEvents.length !== allEvents.length) {
      allEvents.splice(0, allEvents.length, ...uniqueLiveEvents);
    }
    const currentLegacyEventsByKey = new Map<string, GenerationEvent[]>();
    const addCurrentLegacyRef = (ev: GenerationEvent) => {
      if (!ev.legacy_event_key) return;
      const list = currentLegacyEventsByKey.get(ev.legacy_event_key) ?? [];
      list.push(ev);
      currentLegacyEventsByKey.set(ev.legacy_event_key, list);
    };
    for (const ev of allEvents) addCurrentLegacyRef(ev);
    for (const ledgerEv of host.usageLedgerEvents.values()) addCurrentLegacyRef(ledgerEv);
    const liveSourceFiles = new Set(dbPaths.map(path => basename(path)));
    const representedFiles = new Set([...dbPaths.map(path => basename(path)), ...[...host.archivedByDb.keys()].map(path => basename(path))]);
    const mergedLedgerDbs = new Set<string>();
    for (const [evKey, ledgerEv] of host.usageLedgerEvents.entries()) {
      const mappedByLegacy = currentLegacyEventsByKey.get(evKey);
      if (
        !ledgerEv.source_id &&
        mappedByLegacy &&
        mappedByLegacy.some(other => other.event_key !== evKey && isCompatibleLegacyEventMatch(ledgerEv, other))
      ) {
        continue;
      }
      if (hasCompatibleSeenLegacy(ledgerEv)) continue;
      if (!ledgerEv.source_id && ledgerEv.db_file && liveSourceFiles.has(ledgerEv.db_file)) {
        host.storageWarnings.add(bt('usage.warn.ledger_missing_source_id'));
        continue;
      }
      if (!seenEventKeys.has(evKey)) {
        seenEventKeys.add(evKey);
        recordSeenLegacy(ledgerEv);
        allEvents.push(ledgerEv);
        if (ledgerEv.db_file && !representedFiles.has(ledgerEv.db_file)) mergedLedgerDbs.add(ledgerEv.db_file);
      }
    }
    archivedDbCount += mergedLedgerDbs.size;
  }

  const existingAccCache = host.cachedSummariesByAccount.get(cacheKey);
  const calNowKey = host.calendarKey();
  const incompleteLargeFallback = clearedMemoryDuringLargeScan && host.ledgerUnavailable;
  if (
    (incompleteLargeFallback || ((allEvents.length === 0 || (dbPaths.length > 0 && cachedDatabasesCount === dbPaths.length)) && failedDatabasesCount > 0)) &&
    existingAccCache?.data &&
    host.periodKey === calNowKey
  ) {
    if (existingAccCache.data.snapshot_id && host.snapshots.has(existingAccCache.data.snapshot_id)) {
      host.snapshots.get(existingAccCache.data.snapshot_id)!.expires = Date.now() + 600000;
    }
    const fallbackWarnings = [...new Set([...(existingAccCache.data.pricing_warnings ?? []), ...host.pricingWarnings, ...host.storageWarnings])];
    return {
      ...existingAccCache.data,
      failed_databases_count: failedDatabasesCount,
      has_error: true,
      hasError: true,
      availability: 'cached',
      database_diagnostics: diagnostics,
      last_attempt_at: Math.floor(Date.now() / 1000),
      pricing_warnings: fallbackWarnings,
      pricing_warning_codes: buildPricingWarningCodes(fallbackWarnings),
    };
  }

  if (!reusedSmallScan) {
    void host.savePersistentFileCache();
    if (host.usageLedgerDirty) {
      await host.saveUsageLedger();
    }
  }
  const rawPricing = await host.getBillingPricingTable();
  await host.loadRateLocks();
  if (host.largeLedger && !host.ledgerUnavailable) {
    if (reportIngestionOnly) {
      await host.syncLoadedLedgerWatermarks();
      host.clearLedgerEventsMap();
      return buildReportIngestionSummary();
    }
    const largeResult = await runLargeLedgerAggregate();
    if (largeResult) return largeResult;
  }
  if (host.rateLocksUnavailable && !host.pricingWarnings.some(w => /费率账本|rate ledger/i.test(w))) {
    host.pricingWarnings.push(bt('usage.warn.rate_ledger_unreadable_no_reprice'));
  }
  if (!host.syncReceiptsCache && !host.ledgerUnavailable) {
    await host.getSyncReceipts();
  }
  const receiptSyncTimes = new Map<string, number>();
  if (host.syncReceiptsCache) {
    for (const rec of Object.values(host.syncReceiptsCache)) {
      if (rec?.environment_id && Number(rec.committed_at) > 0) {
        const prevTs = receiptSyncTimes.get(rec.environment_id) ?? 0;
        if (rec.committed_at > prevTs) receiptSyncTimes.set(rec.environment_id, rec.committed_at);
      }
    }
  }
  const now = Math.floor(Date.now() / 1000);
  const pricing = host.resolvePricingTableFromRaw(rawPricing, now);
  const pricingWindowSig = computeActivePricingWindowSignature(rawPricing, now);
  const calKey = host.calendarKey();
  const knownAccountsSig = host.knownAccounts.map(a => `${a.id}:${a.email || ''}:${a.name || ''}`).join(',');
  const aggKey = allCacheHits && failedDatabasesCount === 0
    ? `${cacheKey}|rev:${host.remoteSyncRevision}|envs:${host.onlineRemoteEnvSig}|accs:${knownAccountsSig}|${calKey}|pw:${pricingWindowSig}|${host.lastDiscoveredDatabaseCount}|${dbPaths.map(p => { const c = host.fileCache.get(p); return c ? `${p}:${c.mtimeMs}:${c.size}:${c.walMtimeMs}:${c.walSize}:${c.hasError ? 1 : 0}:${c.skippedLargeRecords}:${c.projectionVersion ?? 0}` : p; }).join(';')}|arch:${archivedStampParts.join(';')}|${JSON.stringify(rawPricing)}|${host.pricingWarnings.join(',')}`
    : '';
  const cachedByAccEntry = host.cachedSummariesByAccount.get(cacheKey);
  if (
    aggKey &&
    aggKey === host.lastAggregationKeysByAccount.get(cacheKey) &&
    cachedByAccEntry?.data &&
    !host.isSummaryLiveScanDegraded(cachedByAccEntry.data) &&
    host.periodKey === calKey
  ) {
    const reusedWarnings = [...host.pricingWarnings, ...host.storageWarnings];
    const reused: TokenUsageSummary = {
      ...cachedByAccEntry.data,
      database_diagnostics: diagnostics,
      last_attempt_at: now,
      pricing_warnings: reusedWarnings,
      pricing_warning_codes: buildPricingWarningCodes(reusedWarnings),
    };
    host.setSummaryCacheEntry(cacheKey, reused, Date.now() + 30_000, customRange);
    if (reused.snapshot_id && host.snapshots.has(reused.snapshot_id)) {
      host.snapshots.get(reused.snapshot_id)!.expires = Date.now() + 600000;
    }
    host.pruneSnapshots();
    return reused;
  }

  // 汇总可用的账号列表 (available_accounts)
  // 规则：首项恒为“全部账号”，后续依次排列所有真实登录/保存过的具体账号（以邮箱呈现），杜绝“个人账号”或“企业 Vertex AI”等虚构分类
  // P0-A: 与 SQLite D02 严格对齐：显式非空 account_id 优先，仅当 account_id 为空且邮箱不跨多 ID 冲突时才按邮箱归户。
  const knownReceiptKeys = new Set<string>();
  const {
    accountMap,
    conflictingEmails,
    unattributedRequests,
    unattributedTokens,
  } = accumulateAccountScopeOptions(host, allEvents, ev => {
    if (ev.event_key) knownReceiptKeys.add(ev.event_key);
    if (ev.legacy_event_key) knownReceiptKeys.add(ev.legacy_event_key);
  });

  if (!reusedSmallScan) {
    allEvents.sort((a, b) => {
      const diff = a.timestamp_seconds - b.timestamp_seconds;
      if (diff !== 0) return diff;
      const ak = a.event_key ?? '';
      const bk = b.event_key ?? '';
      return ak < bk ? -1 : ak > bk ? 1 : 0;
    });
  }

  // 账号下钻过滤（与 SQLite D02 统一：显式 ID 优先，冲突邮箱不回填无 ID 历史行）
  let effectiveEvents = allEvents;
  if (accountId === 'unattributed') {
    effectiveEvents = allEvents.filter(ev => !ev.account_id && !ev.account_email);
  } else if (accountId && accountId !== 'all') {
    const isEmailForm = accountId.includes('@');
    const targetOpt = accountMap.get(accountId) || host.knownAccounts.find(a => a.id === accountId || (isEmailForm && a.email && a.email.toLowerCase() === accountId.toLowerCase()));
    const rawEmail = targetOpt?.email?.toLowerCase() || (isEmailForm ? accountId.toLowerCase() : '');
    const effectiveTargetEmail = !isEmailForm && rawEmail && conflictingEmails.has(rawEmail) ? '' : rawEmail;
    effectiveEvents = allEvents.filter(ev =>
      matchesUsageAccountFilter(
        ev.account_id,
        typeof ev.account_email === 'string' ? ev.account_email.trim().toLowerCase() : '',
        accountId,
        effectiveTargetEmail,
      ),
    );
  }

  const rateLocksRevBeforeReport = host.rateLocksRevision;
  let computedEventsDigest: string | undefined;
  const summary = buildUsageSummaryReport({
    allEvents,
    effectiveEvents,
    knownReceiptKeys,
    unattributedRequests,
    unattributedTokens,
    accountMap,
    accountId,
    accKey,
    environmentId: envKey,
    environments: host.onlineRemoteEnvironments,
    remoteSyncRevision: host.remoteSyncRevision,
    receiptSyncTimes,
    now,
    rawPricing,
    pricing,
    calKey,
    rateLocks: host.rateLocks,
    resolvePricing: (table, modelName, ts) => host.resolvePricing(table, modelName, ts),
    lockedCost: (ev, price) => host.lockedCost(ev, price),
    dbPathsCount: dbPaths.length,
    archivedDbCount,
    lastDiscoveredDatabaseCount: reusedSmallScan
      ? (host.lastSmallScanCache?.lastDiscoveredDatabaseCount ?? host.lastDiscoveredDatabaseCount)
      : host.lastDiscoveredDatabaseCount,
    cachedDatabasesCount,
    liveEventsCount,
    generationsScanned,
    skippedLargeRecords,
    failedDatabasesCount,
    diagnostics,
    ledgerCorrupt: host.ledgerCorrupt,
    archivedUnavailable: host.archivedUnavailable,
    storageWarnings: host.storageWarnings,
    pricingWarnings: host.pricingWarnings,
    ...(customRange ? { customRange } : {}),
    ...(precomputedEventsDigest ? { precomputedEventsDigest } : {}),
    canReusePrecomputedDigest: () => host.rateLocksRevision === rateLocksRevBeforeReport,
    onEventsDigest: (digest) => {
      computedEventsDigest = digest;
    },
  });

  if (incompleteLargeFallback) {
    summary.availability = 'unavailable';
    summary.has_error = true;
    summary.hasError = true;
  }

  if (host.rateLocksDirty && !incompleteLargeFallback) {
    // Commit before exposing a new summary: never report an unlocked historical amount.
    await host.saveRateLocks();
    host.rateLocksDirty = false;
  }
  host.periodKey = calKey;
  if (
    !incompleteLargeFallback &&
    !host.largeLedger &&
    !host.ledgerUnavailable &&
    failedDatabasesCount === 0 &&
    skippedLargeRecords === 0
  ) {
    if (
      !reusedSmallScan ||
      !host.lastSmallScanCache ||
      host.lastSmallScanCache.rateLocksRevision !== host.rateLocksRevision ||
      host.lastSmallScanCache.pricingRevision !== host.getPricingRevision()
    ) {
      const freshDigest = computedEventsDigest ?? host.computeEventsDigest(allEvents);
      host.lastSmallScanCache = {
        scannedAtMs: reusedSmallScan && host.lastSmallScanCache ? host.lastSmallScanCache.scannedAtMs : Date.now(),
        allEvents,
        liveEventsCount,
        dbPaths,
        archivedDbCount,
        lastDiscoveredDatabaseCount: reusedSmallScan && host.lastSmallScanCache
          ? host.lastSmallScanCache.lastDiscoveredDatabaseCount
          : (host.lastDiscoveredDatabaseCount || dbPaths.length),
        cachedDatabasesCount,
        generationsScanned,
        skippedLargeRecords,
        failedDatabasesCount,
        diagnostics,
        allCacheHits,
        archivedStampParts,
        remoteSyncRevision: host.remoteSyncRevision,
        mappingEpoch: currentMappingEpoch,
        eventsDigest: freshDigest,
        rateLocksRevision: host.rateLocksRevision,
        pricingRevision: host.getPricingRevision(),
      };
    }
  }
  if (aggKey && !incompleteLargeFallback && !host.isSummaryLiveScanDegraded(summary)) {
    host.lastAggregationKeysByAccount.set(cacheKey, aggKey);
  } else {
    host.lastAggregationKeysByAccount.delete(cacheKey);
  }
  const smallDiskFp = !incompleteLargeFallback && failedDatabasesCount === 0 && host.discoveryErrors.length === 0
    ? await computeSummaryDiskFingerprint(
        host,
        dbPaths,
        currentMappingEpoch,
        undefined,
        probeSampledDbTags ? { sampledDbTags: probeSampledDbTags } : undefined,
      )
    : undefined;
  host.setSummaryCacheEntry(
    cacheKey,
    summary,
    Date.now() + ((failedDatabasesCount > 0 || incompleteLargeFallback) ? 2000 : 30000),
    customRange,
    smallDiskFp ? { diskFingerprint: smallDiskFp, pinnedAtMs: Date.now() } : undefined,
  );
  if (!host.snapshots.has(summary.snapshot_id!)) {
    host.snapshots.set(summary.snapshot_id!, {
      events: allEvents,
      prices: pricing,
      rawPricing,
      summary,
      expires: Date.now() + 600000,
      pins: 0,
    });
  } else {
    const existing = host.snapshots.get(summary.snapshot_id!)!;
    summary.generated_at = existing.summary.generated_at;
    existing.summary = summary;
    existing.events = allEvents;
    existing.prices = pricing;
    existing.rawPricing = rawPricing;
    existing.expires = Date.now() + 600000;
  }
  host.pruneSnapshots();
  return summary;
}
