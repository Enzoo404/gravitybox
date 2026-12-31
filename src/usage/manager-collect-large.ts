/**
 * 大账本聚合执行、扫描诊断错误分类与仅采集模式摘要构建。
 */

import { bt } from '../i18n.js';
import { computeActivePricingWindowSignature } from '../pricing.js';
import { buildPricingWarningCodes } from '../usage-report.js';
import type { CustomDateRange, GenerationEvent, TokenUsageSummary } from '../usage-types.js';
import { hydrateLoadedLedgerEvents } from './manager-ledger-sync.js';
import { computeArchivedEventsFileStamp } from './manager-persistence.js';
import type { UsageManagerHost } from './manager-types.js';
import {
  computeSummaryDiskFingerprint,
  type SummaryFingerprintSampledDbTag,
} from './summary-disk-fingerprint.js';

export interface LargeLedgerCollectContext {
  host: UsageManagerHost;
  accountId?: string;
  customRange?: CustomDateRange;
  requestSignal?: AbortSignal;
  currentMappingEpoch: number;
  accKey: string;
  envKey: string;
  customKey: string;
  cacheKey: string;
  reuseRecentLargeScan: boolean;
  allEvents: GenerationEvent[];
  dbPaths: string[];
  liveFileNames: string[];
  archivedDbCount: number;
  archivedStamp: string;
  shouldFlushArchivedToLargeLedger: boolean;
  generationsScanned: number;
  skippedLargeRecords: number;
  failedDatabasesCount: number;
  diagnostics: NonNullable<TokenUsageSummary['database_diagnostics']>;
  probeSampledDbTags?: Map<string, SummaryFingerprintSampledDbTag>;
}

export function classifyScanErrorCategory(message = ''): string {
  if (
    /取消|超过预算|整体预算|总账操作超时|bounded read budget|30-second total budget|cancel|timeout|aborted/i.test(
      message,
    )
  ) {
    return bt('usage.diag.cancelled_or_budget');
  }
  if (/时间|timestamp/i.test(message)) return bt('usage.diag.incomplete_time');
  if (/unable to open|permission|denied|not permitted/i.test(message)) {
    return bt('usage.diag.cannot_open');
  }
  if (/no such table|no such column/i.test(message)) return bt('usage.diag.unsupported_schema');
  if (/locked|busy/i.test(message)) return bt('usage.diag.db_busy');
  if (/maxBuffer|stdout.*length|单批|batch budget|超出/i.test(message)) {
    return bt('usage.diag.batch_budget');
  }
  if (/malformed|not a database/i.test(message)) return bt('usage.diag.corrupt_format');
  return bt('usage.diag.incomplete');
}

export function buildReportIngestionSummary(ctx: LargeLedgerCollectContext): TokenUsageSummary {
  const {
    host,
    cacheKey,
    reuseRecentLargeScan,
    dbPaths,
    archivedDbCount,
    generationsScanned,
    skippedLargeRecords,
    failedDatabasesCount,
    diagnostics,
  } = ctx;
  const prior = host.cachedSummariesByAccount.get(cacheKey)?.data;
  const effectiveDbCount = reuseRecentLargeScan ? host.lastLargeLedgerScanMeta!.dbPathsCount : dbPaths.length;
  const effectiveDiscoveredBase = reuseRecentLargeScan
    ? host.lastLargeLedgerScanMeta!.lastDiscoveredDatabaseCount
    : host.lastDiscoveredDatabaseCount || dbPaths.length;
  const totalScanned = effectiveDbCount + archivedDbCount;
  const totalDiscovered = effectiveDiscoveredBase + archivedDbCount;
  const allWarnings = [...host.pricingWarnings, ...host.storageWarnings];
  const isDegraded =
    failedDatabasesCount > 0 ||
    skippedLargeRecords > 0 ||
    totalDiscovered > totalScanned ||
    host.ledgerUnavailable ||
    host.ledgerCorrupt ||
    host.archivedUnavailable ||
    host.storageWarnings.size > 0;
  return {
    ...(prior ?? ({} as TokenUsageSummary)),
    availability: isDegraded ? 'partial' : 'complete',
    has_error: isDegraded,
    hasError: isDegraded,
    databases_scanned: totalScanned,
    databases_discovered: totalDiscovered,
    generations_scanned: generationsScanned,
    skipped_large_records: skippedLargeRecords,
    failed_databases_count: failedDatabasesCount,
    database_diagnostics: diagnostics,
    pricing_warnings: allWarnings,
    pricing_warning_codes: buildPricingWarningCodes(allWarnings),
  };
}

export async function runLargeLedgerAggregate(ctx: LargeLedgerCollectContext): Promise<TokenUsageSummary | null> {
  const {
    host,
    accountId,
    customRange,
    requestSignal,
    currentMappingEpoch,
    accKey,
    envKey,
    customKey,
    cacheKey,
    reuseRecentLargeScan,
    allEvents,
    dbPaths,
    liveFileNames,
    archivedDbCount,
    archivedStamp,
    shouldFlushArchivedToLargeLedger,
    generationsScanned,
    skippedLargeRecords,
    failedDatabasesCount,
    diagnostics,
  } = ctx;
  if (!reuseRecentLargeScan && !host.lastLargeLedgerScanMeta) {
    void host.savePersistentFileCache();
    for (const event of allEvents) host.upsertLedger(event);
    const pendingArchivedFileStamp =
      shouldFlushArchivedToLargeLedger && archivedStamp
        ? ((await computeArchivedEventsFileStamp(host.archivedEventsPath)) ?? undefined)
        : undefined;
    await host.saveUsageLedger(undefined, pendingArchivedFileStamp);
    if (host.ledgerUnavailable) {
      const existingKeys = new Set(allEvents.map((ev) => ev.event_key).filter(Boolean));
      for (const ev of host.pendingLedgerEvents.values()) {
        if (!ev.event_key || !existingKeys.has(ev.event_key)) allEvents.push(ev);
      }
      return null;
    }
    if (shouldFlushArchivedToLargeLedger && archivedStamp) {
      host.archivedLedgerFlushedStamp = archivedStamp;
    }
    host.lastLargeLedgerScanAtMs = Date.now();
    host.lastLargeLedgerScanMeta = {
      dbPathsCount: dbPaths.length,
      dbPaths,
      archivedDbCount,
      generationsScanned,
      skippedLargeRecords,
      failedDatabasesCount,
      diagnostics,
      liveFiles: liveFileNames,
      lastDiscoveredDatabaseCount: host.lastDiscoveredDatabaseCount || dbPaths.length,
    };
  }
  if (host.ledgerUnavailable) {
    const existingKeys = new Set(allEvents.map((ev) => ev.event_key).filter(Boolean));
    for (const ev of host.pendingLedgerEvents.values()) {
      if (!ev.event_key || !existingKeys.has(ev.event_key)) allEvents.push(ev);
    }
    return null;
  }
  const rawPricing = await host.getBillingPricingTable();
  if (host.rateLocksUnavailable && !host.pricingWarnings.some((w) => /费率账本|rate ledger/i.test(w))) {
    host.pricingWarnings.push(bt('usage.warn.rate_ledger_unreadable_no_reprice'));
  }
  const revision = await host.ledger.version();
  const nowSecForLarge = Math.floor(Date.now() / 1000);
  const pricingWindowSig = computeActivePricingWindowSignature(rawPricing, nowSecForLarge);
  const aggregateKey = host.buildLargeLedgerAggregationKey(
    revision,
    pricingWindowSig,
    rawPricing,
    accKey,
    envKey,
    skippedLargeRecords,
    customKey,
    liveFileNames,
  );
  const prior = host.cachedSummariesByAccount.get(cacheKey)?.data;
  const existingSnapshot = prior?.snapshot_id ? host.snapshots.get(prior.snapshot_id) : undefined;
  const effectiveDbCount = reuseRecentLargeScan ? host.lastLargeLedgerScanMeta!.dbPathsCount : dbPaths.length;
  const effectiveDiscoveredBase = reuseRecentLargeScan
    ? host.lastLargeLedgerScanMeta!.lastDiscoveredDatabaseCount
    : host.lastDiscoveredDatabaseCount || dbPaths.length;
  const totalScanned = effectiveDbCount + archivedDbCount;
  const totalDiscovered = effectiveDiscoveredBase + archivedDbCount;
  if (
    prior &&
    existingSnapshot?.ledger &&
    host.lastAggregationKeysByAccount.get(cacheKey) === aggregateKey &&
    (await host.ledger.renew(existingSnapshot.ledger))
  ) {
    const reusedWarnings = [...host.pricingWarnings, ...host.storageWarnings];
    const availability =
      failedDatabasesCount > 0 ||
      skippedLargeRecords > 0 ||
      host.storageWarnings.size > 0 ||
      prior.unknown_time_records ||
      prior.historical_amount_receipts?.unmatchedCount
        ? 'partial'
        : 'complete';
    const hasReadError =
      host.ledgerCorrupt ||
      host.archivedUnavailable ||
      failedDatabasesCount > 0 ||
      skippedLargeRecords > 0 ||
      (prior.unknown_time_records ?? 0) > 0;
    const reused: TokenUsageSummary = {
      ...prior,
      availability,
      has_error: hasReadError,
      hasError: hasReadError,
      databases_scanned: totalScanned,
      databases_discovered: totalDiscovered,
      generations_scanned: generationsScanned,
      skipped_large_records: skippedLargeRecords,
      failed_databases_count: failedDatabasesCount,
      database_diagnostics: diagnostics,
      last_attempt_at: Math.floor(Date.now() / 1000),
      pricing_warnings: reusedWarnings,
      pricing_warning_codes: buildPricingWarningCodes(reusedWarnings),
    };
    existingSnapshot.expires = Date.now() + 600000;
    existingSnapshot.summary = reused;
    const activeDbPaths = reuseRecentLargeScan ? (host.lastLargeLedgerScanMeta?.dbPaths ?? dbPaths) : dbPaths;
    const reuseFp =
      failedDatabasesCount === 0 && host.discoveryErrors.length === 0
        ? await computeSummaryDiskFingerprint(
            host,
            activeDbPaths,
            currentMappingEpoch,
            undefined,
            ctx.probeSampledDbTags ? { sampledDbTags: ctx.probeSampledDbTags } : undefined,
          )
        : undefined;
    host.setSummaryCacheEntry(
      cacheKey,
      reused,
      Date.now() + (failedDatabasesCount > 0 ? 2000 : 30000),
      customRange,
      reuseFp ? { diskFingerprint: reuseFp, pinnedAtMs: Date.now() } : undefined,
    );
    return reused;
  }
  const aggregated = await host.ledger.aggregate(
    {
      prices: rawPricing,
      accountId,
      environmentId: envKey,
      environments: host.onlineRemoteEnvironments,
      remoteSyncRevision: host.remoteSyncRevision,
      accounts: host.knownAccounts,
      liveFiles: liveFileNames,
      now: Math.floor(Date.now() / 1000),
      ...(customRange ? { customRange } : {}),
    },
    requestSignal ? { signal: requestSignal } : undefined,
  );
  if (aggregated.legacy_import_pending) {
    host.largeLedger = false;
    if (host.usageLedgerEvents.size === 0) {
      try {
        hydrateLoadedLedgerEvents(host, await host.ledger.load(requestSignal ? { signal: requestSignal } : undefined));
      } catch {
        // Non-fatal: continue to in-memory fallback path
      }
    }
    return null;
  }
  const largeStorageWarnings = new Set(host.storageWarnings);
  if (aggregated.ledger_review_records) {
    largeStorageWarnings.add(bt('usage.warn.ledger_review_needed'));
  }
  const largeWarnings = [...host.pricingWarnings, ...largeStorageWarnings];
  const availability =
    failedDatabasesCount > 0 ||
    skippedLargeRecords > 0 ||
    largeStorageWarnings.size > 0 ||
    aggregated.unknown_time_records ||
    aggregated.historical_amount_receipts?.unmatchedCount
      ? 'partial'
      : 'complete';
  const hasReadError =
    host.ledgerCorrupt ||
    host.archivedUnavailable ||
    failedDatabasesCount > 0 ||
    skippedLargeRecords > 0 ||
    (aggregated.unknown_time_records ?? 0) > 0;
  const aggPublic: typeof aggregated & {
    healed_unpriced_count?: number;
    legacy_import_pending?: boolean;
  } = { ...aggregated };
  delete aggPublic.healed_unpriced_count;
  delete aggPublic.legacy_import_pending;
  const result: TokenUsageSummary = {
    ...aggPublic,
    availability,
    has_error: hasReadError,
    hasError: hasReadError,
    priced_models: aggregated.all_time.priced_models,
    unpriced_models: aggregated.all_time.unpriced_models,
    databases_scanned: totalScanned,
    databases_discovered: totalDiscovered,
    generations_scanned: generationsScanned,
    skipped_large_records: skippedLargeRecords,
    failed_databases_count: failedDatabasesCount,
    database_diagnostics: diagnostics,
    scan_scope_description: bt('usage.scope.indexed_ledger'),
    pricing_warnings: largeWarnings,
    pricing_warning_codes: buildPricingWarningCodes(largeWarnings),
  };
  const id = result.snapshot_id!;
  const previous = host.snapshots.get(id);
  if (previous) result.generated_at = previous.summary.generated_at;
  const effectiveLedgerSnapshot = previous?.ledger ?? aggregated.ledger_snapshot;
  host.snapshots.set(id, {
    summary: result,
    ledger: effectiveLedgerSnapshot,
    events: [],
    prices: {},
    rawPricing,
    expires: Date.now() + 600000,
    pins: previous?.pins ?? 0,
  });
  const ledgerVersion = JSON.stringify([effectiveLedgerSnapshot.revision, effectiveLedgerSnapshot.rateRevision]);
  const postPricingWindowSig = computeActivePricingWindowSignature(rawPricing, Math.floor(Date.now() / 1000));
  host.lastAggregationKeysByAccount.set(
    cacheKey,
    host.buildLargeLedgerAggregationKey(
      ledgerVersion,
      postPricingWindowSig,
      rawPricing,
      accKey,
      envKey,
      skippedLargeRecords,
      customKey,
      liveFileNames,
    ),
  );
  await host.syncLoadedLedgerWatermarks();
  const activeDbPaths = reuseRecentLargeScan ? (host.lastLargeLedgerScanMeta?.dbPaths ?? dbPaths) : dbPaths;
  const diskFp =
    failedDatabasesCount === 0 && host.discoveryErrors.length === 0
      ? await computeSummaryDiskFingerprint(
          host,
          activeDbPaths,
          currentMappingEpoch,
          undefined,
          ctx.probeSampledDbTags ? { sampledDbTags: ctx.probeSampledDbTags } : undefined,
        )
      : undefined;
  host.setSummaryCacheEntry(
    cacheKey,
    result,
    Date.now() + (failedDatabasesCount > 0 ? 2000 : 30000),
    customRange,
    diskFp ? { diskFingerprint: diskFp, pinnedAtMs: Date.now() } : undefined,
  );
  host.periodKey = host.calendarKey();
  host.clearLedgerEventsMap();
  host.pruneSnapshots();
  return result;
}
