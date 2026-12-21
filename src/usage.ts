import type { AnnualReportQueryOptions } from './annual-report.js';
import type { ApiPricing, ApiPricingEntry, ApiPricingInterval } from './pricing.js';
import type {
  QuotaCycleObservationInput,
  QuotaCycleSnapshotQueryOptions,
  QuotaCycleSnapshotRow,
} from './quota-cycle-snapshots.js';
import type { InsightsQueryOptions, LedgerScopeRollup } from './usage-insights.js';
import type { LedgerEvent } from './usage-ledger.js';
import {
  normalizeEventEnvironment,
  resolveDatabaseModelFullName,
  type AvailableAccountUsageOption,
  type AvailableEnvironmentUsageOption,
  type CustomDateRange,
  type DailyTokenUsage,
  type EnvironmentShareBreakdown,
  type GenerationEvent,
  type HourlyTokenUsage,
  type KnownEnvironmentContext,
  type ModelTokenUsage,
  type SyncReceipt,
  type TokenUsagePeriod,
  type TokenUsageSummary,
  type TokenUsageTotals,
} from './usage-types.js';
import * as collect from './usage/manager-collect.js';
import * as collectSummary from './usage/manager-collect-summary.js';
import * as ledgerSync from './usage/manager-ledger-sync.js';
import * as persistence from './usage/manager-persistence.js';
import * as pricing from './usage/manager-pricing.js';
import * as quotaScope from './usage/manager-quota-scope.js';
import * as remoteIngest from './usage/manager-remote-ingest.js';
import * as reports from './usage/manager-reports.js';
import { UsageManagerStateBase } from './usage/manager-state.js';
import {
  MAX_CUSTOM_SUMMARY_CACHE_ENTRIES,
  type AccountContextInput,
  type AnnualReportWithScope,
  type DatabaseScanResult,
  type InsightsReportWithScope,
  type OnlineRemoteEnvInput,
  type PricingSyncResult,
  type PricingSyncStatus,
  type RateLockValue,
  type ReportFreshnessResult,
  type UsageManagerHost,
  type UsageManagerOptions,
} from './usage/manager-types.js';

export {
  MAX_CUSTOM_SUMMARY_CACHE_ENTRIES,
  normalizeEventEnvironment,
  resolveDatabaseModelFullName,
  type AvailableAccountUsageOption,
  type AvailableEnvironmentUsageOption,
  type CustomDateRange,
  type DailyTokenUsage,
  type EnvironmentShareBreakdown,
  type GenerationEvent,
  type HourlyTokenUsage,
  type KnownEnvironmentContext,
  type ModelTokenUsage,
  type SyncReceipt,
  type TokenUsagePeriod,
  type TokenUsageSummary,
  type TokenUsageTotals,
};

export class UsageStatsManager extends UsageManagerStateBase implements UsageManagerHost {
  constructor(options?: UsageManagerOptions) {
    super(options);
  }

  ledgerReview(signal?: AbortSignal): Promise<Record<string, unknown>> {
    return persistence.ledgerReview(this, signal);
  }

  isAutoPricingSyncDue(now = Date.now()): Promise<boolean> {
    return pricing.isAutoPricingSyncDue(this, now);
  }

  hydratePricingCatalog(): Promise<void> {
    return pricing.hydratePricingCatalog(this);
  }

  previewRevalueHistory(mode: 'force_all' | 'unpriced_only' = 'force_all') {
    return pricing.previewRevalueHistory(this, mode);
  }

  revalueHistory(
    confirmed = false,
    options?: { mode?: 'force_all' | 'unpriced_only'; previewId?: string },
  ): Promise<{ before: number; after: number; message: string }> {
    return pricing.revalueHistory(this, confirmed, options);
  }

  restoreRevalueHistory(previewId: string, confirmed = false) {
    return pricing.restoreRevalueHistory(this, previewId, confirmed);
  }

  loadRateLocks(): Promise<void> {
    return persistence.loadRateLocks(this);
  }

  saveRateLocks(): Promise<void> {
    return persistence.saveRateLocks(this);
  }

  lockedCost(
    event: GenerationEvent,
    priceOrGetter: ApiPricing | null | (() => ApiPricing | null),
  ): number | null {
    return persistence.lockedCost(this, event, priceOrGetter);
  }

  refreshCommittedLocalSourceReceipts(): Promise<void> {
    return persistence.refreshCommittedLocalSourceReceipts(this);
  }

  loadPersistentFileCache(): Promise<void> {
    return persistence.loadPersistentFileCache(this);
  }

  savePersistentFileCache(): Promise<void> {
    return persistence.savePersistentFileCache(this);
  }

  loadArchivedEvents(): Promise<void> {
    return persistence.loadArchivedEvents(this);
  }

  ensureObservationTimelineLoaded(): void {
    persistence.ensureObservationTimelineLoaded(this);
  }

  loadObservationTimeline(): Promise<void> {
    return persistence.loadObservationTimeline(this);
  }

  lookupObservedContext(timestampSec: number) {
    return persistence.lookupObservedContext(this, timestampSec);
  }

  setCurrentAccountContext(ctx?: AccountContextInput): void {
    persistence.setCurrentAccountContext(this, ctx);
  }

  syncLoadedLedgerWatermarks(): Promise<void> {
    return ledgerSync.syncLoadedLedgerWatermarks(this);
  }

  runSerializedLedgerSave<T>(fn: () => Promise<T>): Promise<T> {
    return ledgerSync.runSerializedLedgerSave(this, fn);
  }

  loadUsageLedger(): Promise<void> {
    return ledgerSync.loadUsageLedger(this);
  }

  resolveInMemoryConflictTarget(baseKey: string, incoming: LedgerEvent) {
    return ledgerSync.resolveInMemoryConflictTarget(this, baseKey, incoming);
  }

  mergeLedgerEventRecord(previous: LedgerEvent | undefined, incoming: LedgerEvent): LedgerEvent {
    return ledgerSync.mergeLedgerEventRecord(previous, incoming);
  }

  syncInMemoryRateLocks(): Promise<void> {
    return ledgerSync.syncInMemoryRateLocks(this);
  }

  applyIncrementalWrittenLocks(writtenLocks: Record<string, RateLockValue>): void {
    ledgerSync.applyIncrementalWrittenLocks(this, writtenLocks);
  }

  upsertLedger(event: LedgerEvent): LedgerEvent | undefined {
    return ledgerSync.upsertLedger(this, event);
  }

  recordExcludedForkedClones(dbPath: string, excludedGenIndices?: number[]): void {
    ledgerSync.recordExcludedForkedClones(this, dbPath, excludedGenIndices);
  }

  purgePendingForkedClones(): Promise<void> {
    return ledgerSync.purgePendingForkedClones(this);
  }

  saveUsageLedger(billingPricesOverride?: Record<string, ApiPricingEntry>, archivedFileStamp?: string): Promise<void> {
    return ledgerSync.saveUsageLedger(this, billingPricesOverride, archivedFileStamp);
  }

  captureCurrentActiveSessions(accountContext?: { id?: string; email?: string }): Promise<{ captured: number }> {
    return ledgerSync.captureCurrentActiveSessions(this, accountContext);
  }

  setOnlineRemoteEnvironments(envs: ReadonlyArray<KnownEnvironmentContext | OnlineRemoteEnvInput>): void {
    remoteIngest.setOnlineRemoteEnvironments(this, envs);
  }

  getSyncReceipts(options?: { force?: boolean; scopedByEnvironment?: boolean }): Promise<Record<string, SyncReceipt>> {
    return remoteIngest.getSyncReceipts(this, options);
  }

  ingestRemoteUsageBatch(
    events: LedgerEvent[],
    receipts: SyncReceipt[] = [],
    options?: { billingPrices?: Record<string, ApiPricingEntry> },
  ): Promise<{ saved: number; locksWritten?: number; receiptsWritten?: number; revision: number }> {
    return remoteIngest.ingestRemoteUsageBatch(this, events, receipts, options);
  }

  shutdown(timeoutMs = 3000): Promise<void> {
    return persistence.shutdownManager(this, timeoutMs);
  }

  archiveDatabasesBeforeClear(dbPaths: string[]): Promise<{ archivedCount: number; eventCount: number; archivedPaths: string[] }> {
    return persistence.archiveDatabasesBeforeClear(this, dbPaths);
  }

  ensureSyncStateLoaded(): Promise<void> {
    return pricing.ensureSyncStateLoaded(this);
  }

  getRawPricingCatalog(): Promise<{ raw: Record<string, ApiPricingEntry>; publicKeys: Set<string> }> {
    return pricing.getRawPricingCatalog(this);
  }

  getRawPricingTable(): Promise<Record<string, ApiPricingEntry>> {
    return pricing.getRawPricingTable(this);
  }

  getBillingPricingTable(): Promise<Record<string, ApiPricingEntry>> {
    return pricing.getBillingPricingTable(this);
  }

  getPricingTable(timestampSeconds = Math.floor(Date.now() / 1000)): Promise<Record<string, ApiPricing>> {
    return pricing.getPricingTable(this, timestampSeconds);
  }

  getActivePricingTable(
    timestampSeconds = Math.floor(Date.now() / 1000),
    activeModelIds?: Iterable<string> | null,
  ): Promise<Record<string, ApiPricing>> {
    return pricing.getActivePricingTable(this, timestampSeconds, activeModelIds);
  }

  syncRemotePricing(feedUrl?: string, force = false): Promise<PricingSyncResult> {
    return pricing.syncRemotePricing(this, feedUrl, force);
  }

  getPricingSyncStatus(): Promise<PricingSyncStatus> {
    return pricing.getPricingSyncStatus(this);
  }

  savePricingTable(table: Record<string, ApiPricing | ApiPricingInterval[]>): Promise<void> {
    return pricing.savePricingTable(this, table);
  }

  autoHealUnpricedHistory(): Promise<number> {
    return pricing.autoHealUnpricedHistory(this);
  }

  discoverDatabaseFiles(maxFiles = Number.POSITIVE_INFINITY): Promise<string[]> {
    return collect.discoverDatabaseFiles(this, maxFiles);
  }

  scanDatabaseEvents(dbPath: string, bypassCache = false, signal?: AbortSignal): Promise<DatabaseScanResult> {
    return collect.scanDatabaseEvents(this, dbPath, bypassCache, signal);
  }

  getUsageEvents(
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
    return collectSummary.getUsageEvents(this, period, query, offset, limit, snapshotId, pin, force, accountId, environmentId, customRange, cursor, signal, conversationId);
  }

  getUsageConversations(
    period: string,
    query = '',
    sortBy: 'cost' | 'tokens' | 'requests' | 'recent' = 'cost',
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
    return collectSummary.getUsageConversations(this, period, query, sortBy, offset, limit, snapshotId, pin, force, accountId, environmentId, customRange, signal);
  }

  getUsageSummary(
    forceRefresh = false,
    accountId?: string,
    environmentId?: string,
    customRange?: CustomDateRange,
    signal?: AbortSignal,
  ): Promise<TokenUsageSummary> {
    return collectSummary.getUsageSummary(this, forceRefresh, accountId, environmentId, customRange, signal);
  }

  collectUsage(
    forceRefresh: boolean,
    accountId?: string,
    environmentId?: string,
    customRange?: CustomDateRange,
    requestSignal?: AbortSignal,
    reportIngestionOnly = false,
  ): Promise<TokenUsageSummary> {
    return collectSummary.collectUsage(this, forceRefresh, accountId, environmentId, customRange, requestSignal, reportIngestionOnly);
  }

  recordQuotaCycleObservation(input: QuotaCycleObservationInput): Promise<{ recorded: number; skipped: number }> {
    return quotaScope.recordQuotaCycleObservation(this, input);
  }

  getReportHealthDiagnostics(): { lastReportScanDegraded: boolean; lastQuotaSnapshotError: string | null } {
    return quotaScope.getReportHealthDiagnostics(this);
  }

  getQuotaCycleSnapshots(options?: QuotaCycleSnapshotQueryOptions): Promise<QuotaCycleSnapshotRow[]> {
    return quotaScope.getQuotaCycleSnapshots(this, options);
  }

  resolveAccountEmailForFilter(accountId?: string, explicitEmail?: string): string | undefined {
    return quotaScope.resolveAccountEmailForFilter(this, accountId, explicitEmail);
  }

  buildInsightsCacheContextKey(options?: { includeQuotaRevision?: boolean }): string {
    return quotaScope.buildInsightsCacheContextKey(this, options);
  }

  invalidateReportCachesForScanDegradation(clearSummaryCache = false): void {
    quotaScope.invalidateReportCachesForScanDegradation(this, clearSummaryCache);
  }

  isSummaryLiveScanDegraded(summary: TokenUsageSummary): boolean {
    return quotaScope.isSummaryLiveScanDegraded(this, summary);
  }

  buildScopeOptionsFromRollup(rollup: LedgerScopeRollup) {
    return quotaScope.buildScopeOptionsFromRollup(this, rollup);
  }

  hasFreshLocalIngestionWindow(nowMs: number): boolean {
    return quotaScope.hasFreshLocalIngestionWindow(this, nowMs);
  }

  ensureFreshLedgerForReport(force: boolean, effectiveSignal?: AbortSignal): Promise<ReportFreshnessResult> {
    return quotaScope.ensureFreshLedgerForReport(this, force, effectiveSignal);
  }

  resolveInsightsSnapshot(
    snapshotId: string,
    scope: { range: string; accountId: string; environmentId: string; locale?: string },
  ): InsightsReportWithScope | null {
    return reports.resolveInsightsSnapshot(this, snapshotId, scope);
  }

  resolveAnnualSnapshot(
    snapshotId: string,
    scope: { year?: AnnualReportQueryOptions['year']; accountId: string; environmentId: string; locale?: string },
  ): AnnualReportWithScope | null {
    return reports.resolveAnnualSnapshot(this, snapshotId, scope);
  }

  getInsightsSummary(
    options: InsightsQueryOptions & { force?: boolean; signal?: AbortSignal } = {},
  ): Promise<InsightsReportWithScope> {
    return reports.getInsightsSummary(this, options);
  }

  getAnnualReport(
    options: AnnualReportQueryOptions & { force?: boolean; signal?: AbortSignal } = {},
  ): Promise<AnnualReportWithScope> {
    return reports.getAnnualReport(this, options);
  }
}
