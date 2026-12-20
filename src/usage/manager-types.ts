import type { UsageDataDirectoryName } from '../application-target.js';
import type { AnnualReport, AnnualReportQueryOptions } from '../annual-report.js';
import type { ApiPricing, ApiPricingEntry, ApiPricingInterval } from '../pricing.js';
import type {
  QuotaCycleObservationInput,
  QuotaCycleSnapshotQueryOptions,
  QuotaCycleSnapshotRow,
} from '../quota-cycle-snapshots.js';
import type { LedgerSnapshot } from '../usage-aggregate.js';
import type { InsightsQueryOptions, InsightsReport, LedgerScopeRollup } from '../usage-insights.js';
import type { LedgerEvent, UsageLedger } from '../usage-ledger.js';
import type { PricingSyncMutableState } from '../usage-pricing.js';
import type { DiscoveredDbStat } from '../usage-scanner.js';
import type {
  AvailableAccountUsageOption,
  AvailableEnvironmentUsageOption,
  CustomDateRange,
  FileCacheEntry,
  GenerationEvent,
  KnownEnvironmentContext,
  LocalSourceReceipt,
  SyncReceipt,
  TokenUsageSummary,
} from '../usage-types.js';

export const MAX_CUSTOM_SUMMARY_CACHE_ENTRIES = 8;

export interface UsageManagerOptions {
  geminiDir?: string;
  stateDir?: string;
  remotePricingUrl?: string;
  fallbackPricingUrls?: string[];
  dataDirectoryName?: UsageDataDirectoryName;
}

export interface RateLockValue {
  usd: number;
  price: ApiPricing;
}

export interface SharedInFlightHandle<T> {
  promise: Promise<T>;
  controller: AbortController;
  waiters: number;
}

export interface InFlightSummaryEntry extends SharedInFlightHandle<TokenUsageSummary> {
  forced: boolean;
}

export interface QuotaSnapshotDedupEntry {
  minRemainingPct: number;
  latestRemainingPct: number;
  subscriptionTier: string;
  accountId: string;
  lastPersistedAtMs: number;
}

export interface UsageSnapshotEntry {
  events: GenerationEvent[];
  prices: Record<string, ApiPricing>;
  rawPricing: Record<string, ApiPricingEntry>;
  summary: TokenUsageSummary;
  expires: number;
  pins: number;
  ledger?: LedgerSnapshot;
}

export interface ObservationTimelineEntry {
  at: number;
  id?: string;
  email?: string;
  account_type: 'consumer' | 'enterprise_vertex' | 'unknown';
}

export interface AccountContextInput {
  id?: string;
  email?: string;
  account_type?: 'consumer' | 'enterprise_vertex' | 'unknown';
}

export interface KnownAccountItem {
  id: string;
  email: string;
  name?: string | null;
}

export type InsightsReportWithScope = InsightsReport & {
  available_accounts?: AvailableAccountUsageOption[];
  available_environments?: AvailableEnvironmentUsageOption[];
};

export type AnnualReportWithScope = AnnualReport & {
  available_accounts?: AvailableAccountUsageOption[];
  available_environments?: AvailableEnvironmentUsageOption[];
};

export interface ReportCacheEntry<T> {
  data: T;
  expiresAt: number;
  monoExpiresAt: number;
  cachedWallMs: number;
}

export interface InsightsSnapshotCacheEntry {
  report: InsightsReportWithScope;
  range: string;
  accountId: string;
  environmentId: string;
  locale: string;
  expiresAt: number;
}

export interface AnnualSnapshotCacheEntry {
  report: AnnualReportWithScope;
  requestedYearKey: string;
  resolvedYearKey: string;
  accountId: string;
  environmentId: string;
  locale: string;
  expiresAt: number;
}

export interface ReportInFlightEntry<T> extends SharedInFlightHandle<T> {
  startedWallMs: number;
}

export interface LargeLedgerScanMeta {
  dbPathsCount: number;
  dbPaths?: string[];
  archivedDbCount: number;
  generationsScanned: number;
  skippedLargeRecords: number;
  failedDatabasesCount: number;
  diagnostics: NonNullable<TokenUsageSummary['database_diagnostics']>;
  liveFiles: string[];
  lastDiscoveredDatabaseCount: number;
}

export interface SummaryCacheEntry {
  data: TokenUsageSummary;
  expiresAt: number;
  diskFingerprint?: string;
  pinnedAtMs?: number;
}

export interface SmallScanCacheEntry {
  scannedAtMs: number;
  allEvents: GenerationEvent[];
  liveEventsCount: number;
  dbPaths: string[];
  archivedDbCount: number;
  lastDiscoveredDatabaseCount: number;
  cachedDatabasesCount: number;
  generationsScanned: number;
  skippedLargeRecords: number;
  failedDatabasesCount: number;
  diagnostics: NonNullable<TokenUsageSummary['database_diagnostics']>;
  allCacheHits: boolean;
  archivedStampParts: string[];
  remoteSyncRevision: number;
  mappingEpoch: number;
  eventsDigest: string;
  rateLocksRevision: number;
  pricingRevision: string;
}

export interface ArchivedDbEntry {
  archivedAt: string;
  generationsScanned: number;
  skippedLargeRecords: number;
  events: GenerationEvent[];
}

export interface PricingSyncResult {
  synced: boolean;
  unchanged?: boolean;
  error?: string;
  count?: number;
  sourceUrl?: string;
  version?: string;
  updatedAt?: string;
  healedCount?: number;
}

export interface PricingSyncStatus {
  autoSyncEnabled: boolean;
  lastSyncAt: number;
  lastCheckAt: number;
  lastSyncSuccess: boolean;
  lastCheckSuccess: boolean;
  lastSyncError: string | null;
  feedVersion: string;
  sourceUrl: string;
  modelCount: number;
}

export interface DatabaseScanResult {
  events: GenerationEvent[];
  generationsScanned: number;
  skippedLargeRecords: number;
  excludedForkedGenIndices?: number[];
  sourceReceipt?: LocalSourceReceipt;
  hasError?: boolean;
  error?: string;
  usedCached?: boolean;
  cacheHit?: boolean;
}

export interface ReportFreshnessResult {
  availableAccounts?: AvailableAccountUsageOption[];
  availableEnvironments?: AvailableEnvironmentUsageOption[];
  liveScanDegraded: boolean;
}

export interface LocalSourceFingerprint {
  sourceId: string;
  mtimeMs: number;
  size: number;
  walMtimeMs: number;
  walSize: number;
  projectionVersion: number;
}

export interface OnlineRemoteEnvInput {
  environmentId?: string;
  id?: string;
  hostLabel?: string;
  host_label?: string;
  label?: string;
  kind?: 'local' | 'ssh';
  online?: boolean;
  lastSyncedAt?: number;
  last_synced_at?: number;
}

export interface UsageManagerHost {
  rateLocksPath: string;
  rateLocks: Record<string, RateLockValue>;
  rateLocksLoaded: boolean;
  rateLocksLoading?: Promise<void>;
  rateLocksDirty: boolean;
  rateLocksFullSyncNeeded: boolean;
  dirtyRateLockKeys: Set<string>;
  pendingRemovedLockKeys: Set<string>;
  rateLocksUnavailable: boolean;
  rateLocksFileFatal: boolean;
  priceRefMap: Map<string, ApiPricing>;
  geminiDir: string;
  dataDirectoryNames: readonly UsageDataDirectoryName[];
  pricingCachePath: string;
  lastDiscoveredDatabaseCount: number;
  inFlightByKey: Map<string, InFlightSummaryEntry>;
  pendingForcedByKey: Map<string, SharedInFlightHandle<TokenUsageSummary>>;
  scanInFlight?: { promise: Promise<void>; forced: boolean };
  pricingMutation?: Promise<unknown>;
  pricingRevalueApplying?: Promise<void>;
  ledgerSaveQueue: Promise<unknown>;
  quotaSnapshotDedupCache: Map<string, QuotaSnapshotDedupEntry>;
  committedQuotaSnapshotCache: Map<string, QuotaSnapshotDedupEntry>;
  discoveryErrors: NonNullable<TokenUsageSummary['database_diagnostics']>;
  periodKey: string;
  pricingWarnings: string[];
  snapshots: Map<string, UsageSnapshotEntry>;
  scanAbort?: AbortController;
  fileCache: Map<string, FileCacheEntry>;
  totalCachedEvents: number;
  lastScanMappingEpoch: number;
  archivedLedgerFlushedStamp: string;
  committedArchivedFileStamp: string | null;
  rateLocksRevision: number;
  persistCachePath?: string;
  persistLoaded: boolean;
  fileCacheDirty: boolean;
  persistSaveChain: Promise<void>;
  observationsPath: string;
  observationsLoaded: boolean;
  observationTimeline: ObservationTimelineEntry[];
  ledger: UsageLedger;
  usageLedgerLoaded: boolean;
  usageLedgerLoading?: Promise<void>;
  usageLedgerDirty: boolean;
  usageLedgerEvents: Map<string, LedgerEvent>;
  legacyKeyIndex: Map<string, Set<string>>;
  sourceGenIndex: Map<string, Set<string>>;
  pendingLedgerEvents: Map<string, LedgerEvent>;
  committedLocalSourceReceipts: Map<string, LocalSourceReceipt>;
  pendingLocalSourceReceipts: Map<string, LocalSourceReceipt>;
  loadedLedgerFileIdentity: string | null;
  loadedLedgerInstanceId: string | null;
  loadedLedgerMaxSeq: number;
  loadedLedgerRateRevision: number;
  loadedLedgerEventsCount: number;
  pendingForkedClonePurges: Map<string, Set<number>>;
  largeLedger: boolean;
  largeLedgerBaselinePresent: boolean;
  ledgerUnavailable: boolean;
  ledgerCorrupt: boolean;
  archivedUnavailable: boolean;
  storageWarnings: Set<string>;
  cachedSummariesByAccount: Map<string, SummaryCacheEntry>;
  quotaSnapshotRevision: number;
  insightsReportCache: Map<string, ReportCacheEntry<InsightsReportWithScope>>;
  insightsSnapshotCache: Map<string, InsightsSnapshotCacheEntry>;
  insightsInFlight: Map<string, ReportInFlightEntry<InsightsReportWithScope>>;
  annualReportCache: Map<string, ReportCacheEntry<AnnualReportWithScope>>;
  annualSnapshotCache: Map<string, AnnualSnapshotCacheEntry>;
  annualReportInFlight: Map<string, ReportInFlightEntry<AnnualReportWithScope>>;
  lastAggregationKeysByAccount: Map<string, string>;
  customSummaryKeysOrder: string[];
  lastLargeLedgerScanAtMs: number;
  lastLargeLedgerScanMeta: LargeLedgerScanMeta | null;
  lastSmallScanCache: SmallScanCacheEntry | null;
  readonly memoryCursorKey: Buffer;
  knownAccounts: KnownAccountItem[];
  lastReportScanDegraded: boolean;
  reportScanDegradedEpoch: number;
  lastQuotaSnapshotError: string | null;
  remoteSyncRevision: number;
  onlineRemoteEnvironments: KnownEnvironmentContext[];
  onlineRemoteEnvSig: string;
  syncReceiptsCache?: Record<string, SyncReceipt>;
  syncReceiptsEpoch: number;
  currentAccountContext?: AccountContextInput;
  accountContextObservedAtSec: number;
  archivedEventsPath: string;
  archivedEventsLoaded: boolean;
  archivedEventsLoading?: Promise<void>;
  archivedByDb: Map<string, ArchivedDbEntry>;
  remotePricingCachePath: string;
  pricingSyncStatePath: string;
  remotePricingUrl: string;
  fallbackPricingUrls: string[];
  customRemoteUrlConfigured: boolean;
  autoRemotePricingSync: boolean;
  lastRemoteSyncAt: number;
  lastSyncSuccess: boolean;
  lastCheckAt: number;
  lastCheckSuccess: boolean;
  nextAutoSyncAt: number;
  syncStateLoaded: boolean;
  syncStatePromise?: Promise<void>;
  pricingSyncInFlight?: Promise<PricingSyncResult>;
  lastSyncError: string | null;
  lastSyncedSourceUrl: string;
  lastSyncedVersion: string;
  lastSyncedUpdatedAt: string;
  lastSyncedEtag: string;
  lastSyncedSha256: string;
  pricingRevisionSeq: number;
  unchangedHealChecked: boolean;
  onPricingUpdatedHook?: (info: { version?: string; healedCount?: number }) => void;
  onAutoPricingSyncDueHook?: () => void;
  activeOfficialModels: string[] | null;
  activeUnpricedOfficialModels: string[] | null;
  lastBillingPricingTable: Record<string, ApiPricingEntry> | null;
  discoveredStats: Map<string, DiscoveredDbStat>;

  // State/utility methods on UsageManagerStateBase
  cachedPriceRef(price: ApiPricing): ApiPricing;
  isUnpricedRateLock(value: { usd: number; price?: ApiPricing } | undefined): boolean;
  getSummaryCacheKey(accountId?: string, environmentId?: string, customRange?: CustomDateRange): string;
  buildReportCacheKey(parts: readonly string[]): string;
  clearSummaryCache(): void;
  invalidateScanBaselines(options?: { resetArchivedFlush?: boolean }): void;
  setSummaryCacheEntry(
    cacheKey: string,
    data: TokenUsageSummary,
    expiresAt: number,
    customRange?: CustomDateRange,
    meta?: { diskFingerprint?: string; pinnedAtMs?: number },
  ): void;
  touchCustomSummaryCacheOrder(cacheKey: string): void;
  buildLargeLedgerAggregationKey(
    revision: string,
    pricingWindowSig: string,
    rawPricing: Record<string, ApiPricingEntry>,
    accKey: string,
    envKey: string,
    skippedLargeRecords: number,
    customKey: string,
    liveFiles?: string[],
  ): string;
  setFileCacheEntry(dbPath: string, entry: FileCacheEntry): void;
  isLocalSourceFingerprintCommitted(fp: LocalSourceFingerprint): boolean;
  readCurrentLedgerFileIdentity(): Promise<string | null>;
  resetInMemoryLedgerForExternalRestore(fileIdentity: string | null): void;
  compactFileCacheForLargeLedger(): void;
  normalizeArchivedDbKey(dbPath: string): { key: string; dirName: string };
  setLedgerEventInMap(key: string, event: LedgerEvent): void;
  deleteLedgerEventFromMap(key: string): void;
  clearLedgerEventsMap(): void;
  getLedgerEventsBySourceGen(sourceId: string, generationIndex: number): Array<[string, LedgerEvent]>;
  calendarKey(): string;
  withStickyPricingWarnings(warnings: string[]): string[];
  pricingSyncStateSnapshot(): PricingSyncMutableState;
  applyPricingSyncState(next: PricingSyncMutableState): void;
  isAutoPricingNetworkDisabled(): boolean;
  resolvePricing(pricingTable: Record<string, ApiPricingEntry>, modelName: string, timestampSeconds: number): ApiPricing | null;
  resolvePricingTableFromRaw(raw: Record<string, ApiPricingEntry>, timestampSeconds?: number, allowedKeys?: Set<string>): Record<string, ApiPricing>;
  canonicalActivePricingKeys(modelIds?: Iterable<string> | null, extraKeys?: Iterable<string>): Set<string>;
  getPricingRevision(nowSec?: number): string;
  cancelRead(): boolean;
  invalidateCache(): void;
  invalidateUnresolvedModelCache(): number;
  pruneSnapshots(): void;
  computeEventsDigest(events: readonly GenerationEvent[]): string;

  // Cross-module methods delegated through UsageStatsManager
  loadRateLocks(): Promise<void>;
  saveRateLocks(): Promise<void>;
  lockedCost(event: GenerationEvent, priceOrGetter: ApiPricing | null | (() => ApiPricing | null)): number | null;
  refreshCommittedLocalSourceReceipts(): Promise<void>;
  loadPersistentFileCache(): Promise<void>;
  savePersistentFileCache(): Promise<void>;
  loadArchivedEvents(): Promise<void>;
  ensureObservationTimelineLoaded(): void;
  loadObservationTimeline(): Promise<void>;
  lookupObservedContext(timestampSec: number): { id?: string; email?: string; account_type: 'consumer' | 'enterprise_vertex' | 'unknown' } | null;
  setCurrentAccountContext(ctx?: AccountContextInput): void;
  syncLoadedLedgerWatermarks(): Promise<void>;
  runSerializedLedgerSave<T>(fn: () => Promise<T>): Promise<T>;
  loadUsageLedger(): Promise<void>;
  resolveInMemoryConflictTarget(baseKey: string, incoming: LedgerEvent): { targetKey: string; prev: LedgerEvent | undefined };
  mergeLedgerEventRecord(previous: LedgerEvent | undefined, incoming: LedgerEvent): LedgerEvent;
  syncInMemoryRateLocks(): Promise<void>;
  applyIncrementalWrittenLocks(writtenLocks: Record<string, RateLockValue>): void;
  upsertLedger(event: LedgerEvent): LedgerEvent | undefined;
  recordExcludedForkedClones(dbPath: string, excludedGenIndices?: number[]): void;
  purgePendingForkedClones(): Promise<void>;
  saveUsageLedger(billingPricesOverride?: Record<string, ApiPricingEntry>, archivedFileStamp?: string): Promise<void>;
  getSyncReceipts(options?: { force?: boolean; scopedByEnvironment?: boolean }): Promise<Record<string, SyncReceipt>>;
  ensureSyncStateLoaded(): Promise<void>;
  getRawPricingCatalog(): Promise<{ raw: Record<string, ApiPricingEntry>; publicKeys: Set<string> }>;
  getRawPricingTable(): Promise<Record<string, ApiPricingEntry>>;
  getBillingPricingTable(): Promise<Record<string, ApiPricingEntry>>;
  syncRemotePricing(feedUrl?: string, force?: boolean): Promise<PricingSyncResult>;
  savePricingTable(table: Record<string, ApiPricing | ApiPricingInterval[]>): Promise<void>;
  autoHealUnpricedHistory(): Promise<number>;
  discoverDatabaseFiles(maxFiles?: number): Promise<string[]>;
  scanDatabaseEvents(dbPath: string, bypassCache?: boolean, signal?: AbortSignal): Promise<DatabaseScanResult>;
  getUsageSummary(
    forceRefresh?: boolean,
    accountId?: string,
    environmentId?: string,
    customRange?: CustomDateRange,
    signal?: AbortSignal,
  ): Promise<TokenUsageSummary>;
  collectUsage(
    forceRefresh: boolean,
    accountId?: string,
    environmentId?: string,
    customRange?: CustomDateRange,
    requestSignal?: AbortSignal,
    reportIngestionOnly?: boolean,
  ): Promise<TokenUsageSummary>;
  recordQuotaCycleObservation(input: QuotaCycleObservationInput): Promise<{ recorded: number; skipped: number }>;
  getQuotaCycleSnapshots(options?: QuotaCycleSnapshotQueryOptions): Promise<QuotaCycleSnapshotRow[]>;
  resolveAccountEmailForFilter(accountId?: string, explicitEmail?: string): string | undefined;
  buildInsightsCacheContextKey(options?: { includeQuotaRevision?: boolean }): string;
  invalidateReportCachesForScanDegradation(clearSummaryCache?: boolean): void;
  isSummaryLiveScanDegraded(summary: TokenUsageSummary): boolean;
  buildScopeOptionsFromRollup(rollup: LedgerScopeRollup): {
    availableAccounts: AvailableAccountUsageOption[];
    availableEnvironments: AvailableEnvironmentUsageOption[];
  };
  hasFreshLocalIngestionWindow(nowMs: number): boolean;
  ensureFreshLedgerForReport(force: boolean, effectiveSignal?: AbortSignal): Promise<ReportFreshnessResult>;
  getInsightsSummary(options?: InsightsQueryOptions & { force?: boolean; signal?: AbortSignal }): Promise<InsightsReportWithScope>;
  getAnnualReport(options?: AnnualReportQueryOptions & { force?: boolean; signal?: AbortSignal }): Promise<AnnualReportWithScope>;
}

export function createAbortError(): Error {
  const err = new Error('Operation cancelled');
  err.name = 'AbortError';
  return err;
}

export function awaitSharedInFlight<T>(
  entry: SharedInFlightHandle<T>,
  callerSignal?: AbortSignal,
): Promise<T> {
  if (callerSignal?.aborted) {
    return Promise.reject(createAbortError());
  }
  entry.waiters += 1;
  let released = false;
  const releaseWaiter = (abortedByCaller: boolean) => {
    if (released) return;
    released = true;
    entry.waiters = Math.max(0, entry.waiters - 1);
    if (abortedByCaller && entry.waiters === 0 && !entry.controller.signal.aborted) {
      entry.controller.abort();
    }
  };
  if (!callerSignal) {
    return entry.promise.finally(() => releaseWaiter(false));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      releaseWaiter(true);
      reject(createAbortError());
    };
    callerSignal.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      val => {
        if (settled) return;
        settled = true;
        callerSignal.removeEventListener('abort', onAbort);
        releaseWaiter(false);
        resolve(val);
      },
      err => {
        if (settled) return;
        settled = true;
        callerSignal.removeEventListener('abort', onAbort);
        releaseWaiter(false);
        reject(err);
      },
    );
  });
}

export function shouldReplaceSyncReceipt(
  existing: SyncReceipt | undefined,
  incoming: SyncReceipt,
): boolean {
  if (!existing) return true;
  if (incoming.committed_at > existing.committed_at) return true;
  if (incoming.committed_at < existing.committed_at) return false;
  if (incoming.cursor_offset > existing.cursor_offset) return true;
  if (incoming.cursor_offset < existing.cursor_offset) return false;
  return Number(Boolean(incoming.incomplete)) < Number(Boolean(existing.incomplete));
}
