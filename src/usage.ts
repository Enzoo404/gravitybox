import { USAGE_DATA_DIRECTORY_NAMES, type UsageDataDirectoryName } from './application-target.js';
import { lstat, readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { basename, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { atomicJson, atomicText } from './files.js';
import { bt, getActiveLocale } from './i18n.js';
import {
  defaultGravityBoxCacheDir,
  defaultGravityBoxStateDir,
  pathsEqual,
} from './platform/index.js';
import { buildAvailableEnvironments, collectConflictingEmailsFromEvents, formatLocalDate, isCompatibleLegacyEventMatch, isUnpricedZeroSentinel, matchesUsageAccountFilter, type EnvAggregateCounters, type LedgerSnapshot } from './usage-aggregate.js';
import { UsageLedger, type LedgerEvent } from './usage-ledger.js';
import {
  areAccountIdentitiesCompatible as areSharedAccountIdentitiesCompatible,
  computeEmptyExecutionCandidateKeys as computeSharedEmptyExecutionCandidateKeys,
  confidenceRank as sharedConfidenceRank,
  isCompatibleExecutionBackfillMatch,
  mergeOlderObservationIntoNewer as mergeSharedOlderObservationIntoNewer,
} from './usage-event-merge.js';
import {
  areSameKeyEventsCompatible,
  buildConflictScopedEventKey,
  resolveConflictScopedEventKey,
  selectCompatibleConflictCandidate,
} from './remote-observation-store.js';
import { extractThinkingEffort, normalizeThinkingEffort } from './model-identity.js';
import { formatCustomRangeCacheKey } from './usage-speed.js';
import {
  DEFAULT_API_PRICES,
  DEFAULT_PRICING_FEED_URLS,
  PRICING_METADATA,
  calculateEstimatedUsd,
  canonicalActivePricingKeys,
  computeActivePricingWindowSignature,
  resolveContextTierPricing,
  resolvePricingFromTable,
  type ApiPricing,
  type ApiPricingEntry,
  type ApiPricingInterval,
} from './pricing.js';
import { getModelMappingEpoch } from './model-catalog.js';
import {
  hasUnresolvedModelName,
  isFileCacheEntryReusable,
  ledgerEventsEqual,
  normalizeEventEnvironment,
  resolveDatabaseModelFullName,
  type AvailableAccountUsageOption,
  type AvailableEnvironmentUsageOption,
  type CustomDateRange,
  type DailyTokenUsage,
  type EnvironmentShareBreakdown,
  type FileCacheEntry,
  type GenerationEvent,
  type HourlyTokenUsage,
  type KnownEnvironmentContext,
  type LocalSourceReceipt,
  type ModelTokenUsage,
  type SyncReceipt,
  type TokenUsagePeriod,
  type TokenUsageSummary,
  type TokenUsageTotals,
} from './usage-types.js';
import {
  buildPricingSyncStatus,
  executeRemotePricingSync,
  getCachedPricingTableDigest,
  loadPricingSyncState,
  loadRawPricingTable,
  resolvePricingTableFromRaw,
  saveCustomPricingCache,
  selectRemotePricingCandidateUrls,
  type PricingSyncMutableState,
} from './usage-pricing.js';
import {
  discoverDatabaseFiles as discoverDatabaseFilesInDir,
  scanDatabaseEvents as scanDatabaseEventsWithContext,
  type DiscoveredDbStat,
  type UsageScanContext,
} from './usage-scanner.js';
import { buildPricingWarningCodes, buildUsageSummaryReport } from './usage-report.js';
import { computeUsageEventsDigest, queryInMemoryUsageEventsPage } from './usage-events-query.js';
import {
  extractQuotaCycleSnapshots,
  type QuotaCycleObservationInput,
  type QuotaCycleSnapshotInput,
  type QuotaCycleSnapshotQueryOptions,
  type QuotaCycleSnapshotRow,
} from './quota-cycle-snapshots.js';
import type { InsightsQueryOptions, InsightsReport, LedgerScopeRollup } from './usage-insights.js';
import type { AnnualReport, AnnualReportQueryOptions } from './annual-report.js';

export {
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

export const MAX_CUSTOM_SUMMARY_CACHE_ENTRIES = 8;

export class UsageStatsManager {
  private rateLocksPath: string;
  private rateLocks: Record<string, { usd: number; price: ApiPricing }> = Object.create(null);
  private rateLocksLoaded = false;
  private rateLocksLoading?: Promise<void>;
  private rateLocksDirty = false;
  private rateLocksFullSyncNeeded = false;
  private dirtyRateLockKeys = new Set<string>();
  private pendingRemovedLockKeys = new Set<string>();
  private rateLocksUnavailable = false;
  private rateLocksFileFatal = false;
  private priceRefMap = new Map<string, ApiPricing>();
  private geminiDir: string;
  private dataDirectoryNames: readonly UsageDataDirectoryName[];
  private pricingCachePath: string;
  public lastDiscoveredDatabaseCount = 0;
  private inFlightByKey = new Map<string, { promise: Promise<TokenUsageSummary>; forced: boolean; controller: AbortController; waiters: number }>();
  private pendingForcedByKey = new Map<string, { promise: Promise<TokenUsageSummary>; controller: AbortController; waiters: number }>();
  private scanInFlight?: { promise: Promise<void>; forced: boolean };
  private pricingMutation?: Promise<unknown>;
  private pricingRevalueApplying?: Promise<void>;
  private ledgerSaveQueue: Promise<unknown> = Promise.resolve();
  private quotaSnapshotDedupCache = new Map<string, {
    minRemainingPct: number;
    latestRemainingPct: number;
    subscriptionTier: string;
    accountId: string;
    lastPersistedAtMs: number;
  }>();
  /** R2-P2-01: Committed-only baseline for quota snapshot dedup; failure rollback restores from here, never from an uncommitted in-flight entry. */
  private committedQuotaSnapshotCache = new Map<string, {
    minRemainingPct: number;
    latestRemainingPct: number;
    subscriptionTier: string;
    accountId: string;
    lastPersistedAtMs: number;
  }>();
  private discoveryErrors: NonNullable<TokenUsageSummary['database_diagnostics']> = [];
  private periodKey = '';
  private pricingWarnings:string[]=[];
  private snapshots = new Map<string,{events:GenerationEvent[];prices:Record<string,ApiPricing>;rawPricing:Record<string,ApiPricingEntry>;summary:TokenUsageSummary;expires:number; pins:number; ledger?:LedgerSnapshot}>();
  private scanAbort?: AbortController;
  private fileCache = new Map<string, FileCacheEntry>();
  private totalCachedEvents = 0;
  private lastScanMappingEpoch = getModelMappingEpoch();
  private archivedLedgerFlushedStamp = '';
  private rateLocksRevision = 0;

  private persistCachePath?: string;
  private persistLoaded = false;
  private fileCacheDirty = false;
  private persistSaveChain: Promise<void> = Promise.resolve();
  private observationsPath: string;
  private observationsLoaded = false;
  private observationTimeline: Array<{ at: number; id?: string; email?: string; account_type: 'consumer' | 'enterprise_vertex' | 'unknown' }> = [];
  private ledger: UsageLedger;
  private usageLedgerLoaded = false;
  private usageLedgerLoading?: Promise<void>;
  private usageLedgerDirty = false;
  private usageLedgerEvents = new Map<string, LedgerEvent>();
  private legacyKeyIndex = new Map<string, Set<string>>();
  private pendingLedgerEvents = new Map<string, LedgerEvent>();
  private committedLocalSourceReceipts = new Map<string, LocalSourceReceipt>();
  private pendingLocalSourceReceipts = new Map<string, LocalSourceReceipt>();
  private loadedLedgerFileIdentity: string | null = null;
  private loadedLedgerInstanceId: string | null = null;
  private loadedLedgerMaxSeq = 0;
  private loadedLedgerRateRevision = 0;
  private loadedLedgerEventsCount = 0;
  private pendingForkedClonePurges = new Map<string, Set<number>>();
  private largeLedger = false;
  private largeLedgerBaselinePresent = false;
  private ledgerUnavailable = false;
  private ledgerCorrupt = false;
  private archivedUnavailable = false;
  private storageWarnings = new Set<string>();
  private cachedSummariesByAccount = new Map<string, { data: TokenUsageSummary; expiresAt: number }>();
  private quotaSnapshotRevision = 0;
  private insightsReportCache = new Map<string, {
    data: InsightsReport & {
      available_accounts?: AvailableAccountUsageOption[];
      available_environments?: AvailableEnvironmentUsageOption[];
    };
    expiresAt: number;
    monoExpiresAt: number;
    cachedWallMs: number;
  }>();
  private insightsSnapshotCache = new Map<string, {
    report: InsightsReport & {
      available_accounts?: AvailableAccountUsageOption[];
      available_environments?: AvailableEnvironmentUsageOption[];
    };
    range: string;
    accountId: string;
    environmentId: string;
    locale: string;
    expiresAt: number;
  }>();
  private insightsInFlight = new Map<string, {
    promise: Promise<InsightsReport & {
      available_accounts?: AvailableAccountUsageOption[];
      available_environments?: AvailableEnvironmentUsageOption[];
    }>;
    startedWallMs: number;
    controller: AbortController;
    waiters: number;
  }>();
  private annualReportCache = new Map<string, {
    data: AnnualReport & {
      available_accounts?: AvailableAccountUsageOption[];
      available_environments?: AvailableEnvironmentUsageOption[];
    };
    expiresAt: number;
    monoExpiresAt: number;
    cachedWallMs: number;
  }>();
  private annualSnapshotCache = new Map<string, {
    report: AnnualReport & {
      available_accounts?: AvailableAccountUsageOption[];
      available_environments?: AvailableEnvironmentUsageOption[];
    };
    requestedYearKey: string;
    resolvedYearKey: string;
    accountId: string;
    environmentId: string;
    locale: string;
    expiresAt: number;
  }>();
  private annualReportInFlight = new Map<string, {
    promise: Promise<AnnualReport & {
      available_accounts?: AvailableAccountUsageOption[];
      available_environments?: AvailableEnvironmentUsageOption[];
    }>;
    startedWallMs: number;
    controller: AbortController;
    waiters: number;
  }>();
  private lastAggregationKeysByAccount = new Map<string, string>();
  private customSummaryKeysOrder: string[] = [];
  private lastLargeLedgerScanAtMs = 0;
  private lastLargeLedgerScanMeta: {
    dbPathsCount: number;
    archivedDbCount: number;
    generationsScanned: number;
    skippedLargeRecords: number;
    failedDatabasesCount: number;
    diagnostics: NonNullable<TokenUsageSummary['database_diagnostics']>;
    liveFiles: string[];
    lastDiscoveredDatabaseCount: number;
  } | null = null;
  private lastSmallScanCache: {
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
  } | null = null;
  private readonly memoryCursorKey = randomBytes(32);
  private knownAccounts: Array<{ id: string; email: string; name?: string | null }> = [];
  private lastReportScanDegraded = false;
  private reportScanDegradedEpoch = 0;
  private lastQuotaSnapshotError: string | null = null;
  private remoteSyncRevision = 0;
  private onlineRemoteEnvironments: KnownEnvironmentContext[] = [];
  private onlineRemoteEnvSig = '[]';
  private syncReceiptsCache?: Record<string, SyncReceipt>;
  private syncReceiptsEpoch = 0;
  private currentAccountContext?: { id?: string; email?: string; account_type?: 'consumer' | 'enterprise_vertex' | 'unknown' };
  private accountContextObservedAtSec = Math.floor(Date.now() / 1000);
  private archivedEventsPath: string;
  private archivedEventsLoaded = false;
  private archivedEventsLoading?: Promise<void>;
  private archivedByDb = new Map<
    string,
    {
      archivedAt: string;
      generationsScanned: number;
      skippedLargeRecords: number;
      events: GenerationEvent[];
    }
  >();
  private remotePricingCachePath: string;
  private pricingSyncStatePath: string;
  private remotePricingUrl: string;
  private fallbackPricingUrls: string[];
  private customRemoteUrlConfigured: boolean;
  private autoRemotePricingSync: boolean;
  private lastRemoteSyncAt = 0;
  private lastSyncSuccess = false;
  private lastCheckAt = 0;
  private lastCheckSuccess = false;
  private nextAutoSyncAt = 0;
  private syncStateLoaded = false;
  private syncStatePromise?: Promise<void>;
  private pricingSyncInFlight?: Promise<{ synced: boolean; unchanged?: boolean; error?: string; count?: number; sourceUrl?: string; version?: string; updatedAt?: string; healedCount?: number }>;
  private lastSyncError: string | null = null;
  private lastSyncedSourceUrl = '';
  private lastSyncedVersion = '';
  private lastSyncedUpdatedAt = '';
  private lastSyncedEtag = '';
  private lastSyncedSha256 = '';
  private pricingRevisionSeq = 0;
  private unchangedHealChecked = false;
  private onPricingUpdatedHook?: (info: { version?: string; healedCount?: number }) => void;
  private onAutoPricingSyncDueHook?: () => void;
  private activeOfficialModels: string[] | null = null;
  private activeUnpricedOfficialModels: string[] | null = null;

  constructor(options?: { geminiDir?: string; stateDir?: string; remotePricingUrl?: string; fallbackPricingUrls?: string[]; dataDirectoryName?: UsageDataDirectoryName }) {
    if (options !== undefined && (typeof options !== 'object' || options === null || Array.isArray(options))) {
      throw new TypeError('UsageStatsManager options must be a plain object (e.g. { stateDir, geminiDir })');
    }
    const defaultGeminiDir = join(homedir(), '.gemini');
    const defaultStateDir = defaultGravityBoxStateDir();
    this.geminiDir = options?.geminiDir ?? defaultGeminiDir;
    if (options?.dataDirectoryName && !USAGE_DATA_DIRECTORY_NAMES.includes(options.dataDirectoryName)) throw new Error(bt('usage.err.official_only'));
    this.dataDirectoryNames = options?.dataDirectoryName ? [options.dataDirectoryName] : USAGE_DATA_DIRECTORY_NAMES;
    const stateDir = options?.stateDir ?? (options?.geminiDir && !pathsEqual(options.geminiDir, defaultGeminiDir) ? join(options.geminiDir, '.gravitybox_state') : defaultStateDir);
    if (process.env.GRAVITYBOX_TEST_ISOLATION === '1' && pathsEqual(stateDir, defaultStateDir)) {
      throw new Error('Test isolation violation: UsageStatsManager resolved to live user stateDir; pass isolated { stateDir, geminiDir }');
    }
    this.observationsPath = join(stateDir, 'usage-account-observations.json');
    this.ledger = new UsageLedger(stateDir);
    this.rateLocksPath = join(stateDir, 'usage-rate-locks.json');
    this.archivedEventsPath = join(stateDir, 'usage-archived-events.json');
    this.pricingCachePath = join(stateDir, 'api_pricing.json');
    this.remotePricingCachePath = join(stateDir, 'remote_pricing.json');
    this.pricingSyncStatePath = join(stateDir, 'pricing-sync-status.json');
    const envRemotePricingUrl = process.env.GRAVITYBOX_PRICING_FEED_URL?.trim() || undefined;
    this.remotePricingUrl = options?.remotePricingUrl ?? envRemotePricingUrl ?? 'https://raw.githubusercontent.com/Enzoo404/gravitybox/main/assets/pricing-feed.json';
    this.customRemoteUrlConfigured = Boolean(options?.remotePricingUrl || envRemotePricingUrl);
    this.fallbackPricingUrls = options?.fallbackPricingUrls ?? DEFAULT_PRICING_FEED_URLS;
    this.autoRemotePricingSync = false;
    if (pathsEqual(this.geminiDir, defaultGeminiDir) && pathsEqual(stateDir, defaultStateDir)) {
      const cacheTag = options?.dataDirectoryName ?? 'antigravity';
      this.persistCachePath = join(defaultGravityBoxCacheDir(), `usage-db-cache-${cacheTag}-v3.json`);
    }
  }

  private static createAbortError(): Error {
    const err = new Error('Operation cancelled');
    err.name = 'AbortError';
    return err;
  }

  private static awaitSharedInFlight<T>(
    entry: { promise: Promise<T>; controller: AbortController; waiters: number },
    callerSignal?: AbortSignal
  ): Promise<T> {
    if (callerSignal?.aborted) {
      return Promise.reject(UsageStatsManager.createAbortError());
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
        reject(UsageStatsManager.createAbortError());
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
        }
      );
    });
  }

  async ledgerReview(signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (signal?.aborted) throw UsageStatsManager.createAbortError();
    try { return await this.ledger.review(signal ? { signal } : undefined); }
    catch (error) {
      if ((error as Error)?.name === 'AbortError') throw error;
      return { readOnly: true, unavailable: true, message: bt('usage.review.unavailable') };
    }
  }

  setAutoRemotePricingSync(enabled: boolean) { this.autoRemotePricingSync = enabled; }
  isAutoRemotePricingSyncEnabled(): boolean { return this.autoRemotePricingSync; }
  async isAutoPricingSyncDue(now = Date.now()): Promise<boolean> {
    await this.ensureSyncStateLoaded();
    return now >= this.nextAutoSyncAt;
  }
  resetRemotePricingFailureCooldown(): boolean {
    if (!this.lastCheckSuccess && this.lastCheckAt > this.lastRemoteSyncAt && this.nextAutoSyncAt > 0) {
      this.nextAutoSyncAt = 0;
      return true;
    }
    return false;
  }
  getLastPricingCheckAt(): number { return Math.max(this.lastCheckAt, this.lastRemoteSyncAt); }
  setOnPricingUpdated(hook: ((info: { version?: string; healedCount?: number }) => void) | undefined) {
    this.onPricingUpdatedHook = hook;
  }
  private lastBillingPricingTable: Record<string, ApiPricingEntry> | null = null;

  getPricingRevision(nowSec = Math.floor(Date.now() / 1000)): string {
    const windowSig = computeActivePricingWindowSignature(
      this.lastBillingPricingTable ?? DEFAULT_API_PRICES,
      nowSec
    );
    return `${this.lastSyncedVersion || PRICING_METADATA.version}|${this.lastSyncedUpdatedAt || PRICING_METADATA.updatedAt}|${this.lastSyncedSha256}|${this.pricingRevisionSeq}|${windowSig}`;
  }
  async hydratePricingCatalog(): Promise<void> {
    await this.ensureSyncStateLoaded();
    await this.getRawPricingCatalog();
  }

  /** 动态更新当前官方 Antigravity 包含模型列表（含可选未计价实时模型列表），用于价格基准展示过滤与状态计数。 */
  setActiveOfficialModels(
    modelIds: Iterable<string> | null,
    unpricedModelIds?: Iterable<string> | null
  ): void {
    if (!modelIds) {
      this.activeOfficialModels = null;
      this.activeUnpricedOfficialModels = unpricedModelIds
        ? Array.from(new Set(Array.from(unpricedModelIds).map(id => String(id).trim()).filter(Boolean)))
        : null;
      return;
    }
    const list = Array.from(modelIds).map(id => String(id).trim()).filter(Boolean);
    const unpricedList = unpricedModelIds
      ? Array.from(new Set(Array.from(unpricedModelIds).map(id => String(id).trim()).filter(Boolean)))
      : null;
    if (list.length === 0 && (!unpricedList || unpricedList.length === 0)) {
      this.activeOfficialModels = null;
      this.activeUnpricedOfficialModels = null;
      return;
    }
    this.activeOfficialModels = list;
    this.activeUnpricedOfficialModels = unpricedList;
  }

  private cachedPriceRef(price: ApiPricing): ApiPricing {
    const key = JSON.stringify(price);
    let ref = this.priceRefMap.get(key);
    if (!ref) {
      ref = Object.freeze(structuredClone(price));
      this.priceRefMap.set(key, ref);
    }
    return ref;
  }

  private isUnpricedRateLock(value: { usd: number; price?: ApiPricing } | undefined): boolean {
    if (!value || !value.price) return true;
    return value.usd === 0 && isUnpricedZeroSentinel(value.price);
  }

  async previewRevalueHistory(mode: 'force_all' | 'unpriced_only' = 'force_all') {
    if (mode !== 'force_all' && mode !== 'unpriced_only') {
      throw Error(`Unsupported revalue mode: ${String(mode)}`);
    }
    await this.getUsageSummary(true);
    const liveFiles = (await this.discoverDatabaseFiles()).map(path => basename(path));
    return this.ledger.revalue({ action: 'preview', mode, prices: await this.getBillingPricingTable(), accounts: [], liveFiles, now: Math.floor(Date.now() / 1000) });
  }

  private getSummaryCacheKey(accountId?: string, environmentId?: string, customRange?: CustomDateRange): string {
    const safePart = (raw: string): string => (raw.includes('|') ? encodeURIComponent(raw) : raw);
    const base = `${safePart(accountId || 'all')}|env:${safePart(environmentId || 'all')}`;
    return customRange ? `${base}|${formatCustomRangeCacheKey(customRange)}` : base;
  }

  private buildReportCacheKey(parts: readonly string[]): string {
    return JSON.stringify(parts);
  }

  private clearSummaryCache(): void {
    this.cachedSummariesByAccount.clear();
    this.insightsReportCache.clear();
    this.annualReportCache.clear();
    this.lastAggregationKeysByAccount.clear();
    this.customSummaryKeysOrder = [];
  }

  private invalidateScanBaselines(options?: { resetArchivedFlush?: boolean }): void {
    this.lastLargeLedgerScanAtMs = 0;
    this.lastLargeLedgerScanMeta = null;
    this.lastSmallScanCache = null;
    if (options?.resetArchivedFlush) {
      this.archivedLedgerFlushedStamp = '';
    }
  }

  private setSummaryCacheEntry(
    cacheKey: string,
    data: TokenUsageSummary,
    expiresAt: number,
    customRange?: CustomDateRange
  ): void {
    this.cachedSummariesByAccount.set(cacheKey, { data, expiresAt });
    if (customRange || cacheKey.includes('|custom:')) {
      this.customSummaryKeysOrder = this.customSummaryKeysOrder.filter(k => k !== cacheKey);
      this.customSummaryKeysOrder.push(cacheKey);
      while (this.customSummaryKeysOrder.length > MAX_CUSTOM_SUMMARY_CACHE_ENTRIES) {
        const evictedKey = this.customSummaryKeysOrder.shift();
        if (!evictedKey) break;
        const evicted = this.cachedSummariesByAccount.get(evictedKey);
        this.cachedSummariesByAccount.delete(evictedKey);
        this.lastAggregationKeysByAccount.delete(evictedKey);
        const snapId = evicted?.data.snapshot_id;
        if (snapId) {
          const snap = this.snapshots.get(snapId);
          if (snap && snap.pins === 0) {
            this.snapshots.delete(snapId);
          }
        }
      }
    }
  }

  private touchCustomSummaryCacheOrder(cacheKey: string): void {
    if (!cacheKey.includes('|custom:')) return;
    this.customSummaryKeysOrder = this.customSummaryKeysOrder.filter(k => k !== cacheKey);
    this.customSummaryKeysOrder.push(cacheKey);
  }

  private buildLargeLedgerAggregationKey(
    revision: string,
    pricingWindowSig: string,
    rawPricing: Record<string, ApiPricingEntry>,
    accKey: string,
    envKey: string,
    skippedLargeRecords: number,
    customKey: string,
    liveFiles: string[] = []
  ): string {
    const sortedLiveFiles = [...new Set(liveFiles.filter(f => typeof f === 'string' && f.trim().length > 0))].sort();
    return JSON.stringify([
      revision,
      this.calendarKey(),
      pricingWindowSig,
      getCachedPricingTableDigest(rawPricing),
      accKey,
      envKey,
      this.knownAccounts,
      this.remoteSyncRevision,
      this.onlineRemoteEnvSig,
      skippedLargeRecords,
      customKey,
      sortedLiveFiles,
    ]);
  }

  private async syncLoadedLedgerWatermarks(): Promise<void> {
    if (!this.usageLedgerLoaded || !this.loadedLedgerInstanceId) return;
    try {
      const state = await this.ledger.ledgerState({ includeReceipts: false });
      if (!state.exists || state.instanceId !== this.loadedLedgerInstanceId) return;
      if (
        state.maxSeq >= this.loadedLedgerMaxSeq &&
        state.rateRevision >= this.loadedLedgerRateRevision &&
        (this.largeLedger || state.eventsCount >= this.loadedLedgerEventsCount)
      ) {
        this.loadedLedgerMaxSeq = state.maxSeq;
        this.loadedLedgerRateRevision = state.rateRevision;
        this.loadedLedgerEventsCount = state.eventsCount;
      }
    } catch {
      // ignore transient watermark refresh failures
    }
  }

  private runSerializedLedgerSave<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.ledgerSaveQueue.catch(() => {}).then(async () => {
      while (this.pricingRevalueApplying) {
        await this.pricingRevalueApplying.catch(() => {});
      }
      return fn();
    });
    this.ledgerSaveQueue = run;
    return run;
  }

  private async mutateHistoricalPricing<T>(operation: () => Promise<T>): Promise<T> {
    while (this.pricingMutation) await this.pricingMutation.catch(() => {});
    const pendingReads = [
      ...Array.from(this.inFlightByKey.values(), entry => entry.promise),
      ...(this.scanInFlight ? [this.scanInFlight.promise] : []),
    ];
    const pendingLocks = this.rateLocksLoading;
    const work = (async () => {
      if (pendingReads.length > 0) await Promise.allSettled(pendingReads);
      if (pendingLocks) await pendingLocks.catch(() => {});
      const prevSave = this.ledgerSaveQueue;
      let releaseApply!: () => void;
      const applyGate = new Promise<void>(resolve => { releaseApply = resolve; });
      this.ledgerSaveQueue = prevSave.catch(() => {}).then(() => applyGate);
      await prevSave.catch(() => {});
      try {
        this.pricingRevalueApplying = applyGate;
        return await operation();
      } finally {
        this.pricingRevalueApplying = undefined;
        releaseApply();
      }
    })();
    this.pricingMutation = work;
    try { return await work; }
    finally { if (this.pricingMutation === work) this.pricingMutation = undefined; }
  }

  async revalueHistory(confirmed = false, options?: { mode?: 'force_all' | 'unpriced_only'; previewId?: string }): Promise<{ before: number; after: number; message: string }> {
    if (options?.mode !== undefined && options.mode !== 'force_all' && options.mode !== 'unpriced_only') {
      throw Error(`Unsupported revalue mode: ${String(options.mode)}`);
    }
    if (!confirmed) throw Error(bt('usage.err.revalue_confirm'));
    if (!options?.previewId) throw Error(bt('usage.err.revalue_preview_required'));
    return this.mutateHistoricalPricing(async () => {
      const result = await this.ledger.revalue({ action: 'apply', confirmed, mode: options.mode, previewId: options.previewId,
        prices: await this.getBillingPricingTable(), accounts: [], now: Math.floor(Date.now() / 1000) });
      this.rateLocksLoaded = false;
      this.rateLocksFileFatal = false;
      this.rateLocksDirty = false;
      this.rateLocksFullSyncNeeded = false;
      this.dirtyRateLockKeys.clear();
      this.rateLocks = Object.create(null);
      this.rateLocksRevision++;
      this.pricingRevisionSeq++;
      this.pendingRemovedLockKeys.clear();
      this.clearSummaryCache(); this.invalidateScanBaselines(); this.snapshots.clear();
      this.loadedLedgerRateRevision = (await this.ledger.ledgerState().catch(() => null))?.rateRevision ?? this.loadedLedgerRateRevision;
      this.onPricingUpdatedHook?.({ version: this.lastSyncedVersion || PRICING_METADATA.version });
      return result;
    });
  }

  async restoreRevalueHistory(previewId: string, confirmed = false) {
    return this.mutateHistoricalPricing(async () => {
      const result = await this.ledger.revalue({ action: 'restore', previewId, confirmed, prices: await this.getBillingPricingTable(), accounts: [], now: Math.floor(Date.now() / 1000) });
      this.rateLocksLoaded = false; this.rateLocksFileFatal = false; this.rateLocksDirty = false; this.rateLocksFullSyncNeeded = false; this.dirtyRateLockKeys.clear(); this.rateLocks = Object.create(null); this.rateLocksRevision++; this.pricingRevisionSeq++; this.pendingRemovedLockKeys.clear();
      this.clearSummaryCache(); this.invalidateScanBaselines(); this.snapshots.clear();
      this.loadedLedgerRateRevision = (await this.ledger.ledgerState({ includeReceipts: false }).catch(() => null))?.rateRevision ?? this.loadedLedgerRateRevision;
      this.onPricingUpdatedHook?.({ version: this.lastSyncedVersion || PRICING_METADATA.version });
      return result;
    });
  }

  private loadRateLocks(): Promise<void> {
    if (this.rateLocksLoading) return this.rateLocksLoading;
    if (this.rateLocksLoaded) return Promise.resolve();
    const work = this.loadRateLocksOnce().finally(() => { if (this.rateLocksLoading === work) this.rateLocksLoading = undefined; });
    this.rateLocksLoading = work;
    return work;
  }

  private async loadRateLocksOnce(): Promise<void> {
    if (this.rateLocksLoaded) return;
    if (this.largeLedger || this.ledgerUnavailable || this.archivedUnavailable) {
      this.rateLocksLoaded = true;
      if (this.ledgerUnavailable || this.archivedUnavailable) this.rateLocksUnavailable = true;
      return;
    }
    let localFileFatal = false;
    try {
      const data = JSON.parse(await readFile(this.rateLocksPath, 'utf8'));
      if (data.version !== 1 || !data.entries || typeof data.entries !== 'object') throw Error(bt('usage.err.rate_ledger_invalid_format'));
      const profiles: ApiPricing[] = Array.isArray(data.profiles) ? data.profiles : [];
      const cachedProfiles = profiles.map(p => (p ? this.cachedPriceRef(p) : undefined));
      let hasLegacyInlinePrice = false;
      for (const [key, value] of Object.entries<any>(data.entries)) {
        if (!/^[a-f0-9]{64}$/.test(key) || !Number.isFinite(value?.usd) || value.usd < 0) throw Error(bt('usage.err.rate_ledger_invalid_entry'));
        let price: ApiPricing | undefined = value.price ? this.cachedPriceRef(value.price) : undefined;
        if (!price && typeof value.p === 'number') {
          price = cachedProfiles[value.p];
        }
        if (!price) throw Error(bt('usage.err.rate_ledger_invalid_entry'));
        if (value.price) hasLegacyInlinePrice = true;
        this.rateLocks[key] = { usd: value.usd, price };
        this.pendingRemovedLockKeys.delete(key);
      }
      if (hasLegacyInlinePrice || !data.profiles) {
        this.rateLocksFullSyncNeeded = true;
        this.rateLocksDirty = true;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        localFileFatal = true;
        this.rateLocksLoaded = true;
        this.rateLocksUnavailable = true;
        this.rateLocksFileFatal = true;
        this.pricingWarnings.push(bt('usage.warn.rate_ledger_unreadable_stop'));
      }
    }

    if (!localFileFatal) {
      try {
        const indexed = await this.ledger.locks();
        for (const [key, value] of Object.entries(indexed)) {
          this.rateLocks[key] = { usd: value.usd, price: this.cachedPriceRef(value.price) };
          this.pendingRemovedLockKeys.delete(key);
        }
        this.rateLocksUnavailable = false;
        this.rateLocksLoaded = true;
      } catch (error) {
        const msg = (error as Error)?.message ?? String(error);
        if (msg.includes('RATE_LOCKS_EXCEED_MEMORY_LIMIT')) {
          // rate_locks 超出 50,000 内存安全上限：自动切入大账本索引聚合模式，绝不截断写回销毁历史锁
          this.largeLedger = true;
          this.largeLedgerBaselinePresent = true;
          this.rateLocks = Object.create(null);
          this.pendingRemovedLockKeys.clear();
          this.dirtyRateLockKeys.clear();
          this.rateLocksFullSyncNeeded = false;
          this.rateLocksDirty = false;
          this.rateLocksUnavailable = false;
          this.rateLocksLoaded = true;
        } else {
          // 瞬时超时/工作线程退避失败：保持 rateLocksLoaded = false 允许下轮重试，并暂禁覆盖写盘防止删空历史锁
          this.rateLocksUnavailable = true;
        }
      }
    }
  }

  private async saveRateLocks(): Promise<void> {
    if (this.largeLedger) return;
    const profiles: ApiPricing[] = [];
    const profileMap = new Map<string, number>();
    const getProfileIndex = (price: ApiPricing): number => {
      const { intervals: _intervals, ...compactPrice } = price as ApiPricing & { intervals?: unknown };
      const key = JSON.stringify(compactPrice);
      let idx = profileMap.get(key);
      if (idx === undefined) {
        idx = profiles.length;
        profileMap.set(key, idx);
        profiles.push(compactPrice);
      }
      return idx;
    };
    const slimEntries: Record<string, { usd: number; p: number }> = Object.create(null);
    for (const [key, val] of Object.entries(this.rateLocks)) {
      slimEntries[key] = { usd: val.usd, p: getProfileIndex(val.price) };
    }
    const payload = { version: 1, profiles, entries: slimEntries };
    const removeKeys = [...this.pendingRemovedLockKeys];
    let entriesToSend: Record<string, { usd: number; price: ApiPricing }>;
    const sentDirtyKeys = [...this.dirtyRateLockKeys];
    if (!this.rateLocksFullSyncNeeded && (sentDirtyKeys.length > 0 || removeKeys.length > 0)) {
      entriesToSend = Object.create(null);
      for (const k of sentDirtyKeys) {
        if (this.rateLocks[k]) entriesToSend[k] = this.rateLocks[k]!;
      }
    } else {
      entriesToSend = this.rateLocks;
    }
    await this.ledger.saveLocks(entriesToSend, removeKeys.length > 0 ? { removeKeys } : undefined);
    await atomicText(this.rateLocksPath, JSON.stringify(payload) + '\n');
    for (const key of removeKeys) {
      this.pendingRemovedLockKeys.delete(key);
    }
    for (const key of sentDirtyKeys) {
      this.dirtyRateLockKeys.delete(key);
    }
    this.rateLocksFullSyncNeeded = false;
    await this.syncLoadedLedgerWatermarks();
  }

  private lockedCost(
    event: GenerationEvent,
    priceOrGetter: ApiPricing | null | (() => ApiPricing | null)
  ): number | null {
    if (this.rateLocksUnavailable || this.ledgerUnavailable || this.archivedUnavailable || event.timestamp_seconds <= 0) return null;
    const cw = event.cache_write_tokens ?? 0;
    const existing = event.event_key ? this.rateLocks[event.event_key] ?? (event.legacy_event_key && this.usageLedgerEvents.get(event.legacy_event_key)?.timestamp_seconds === event.timestamp_seconds ? this.rateLocks[event.legacy_event_key] : undefined) : undefined;
    if (existing && !this.isUnpricedRateLock(existing)) {
      const effectiveExisting = resolveContextTierPricing(existing.price, event.input_tokens + event.cached_tokens + cw);
      const lockedMissingCw = cw > 0 && (!Number.isFinite(effectiveExisting.cacheWrite) || effectiveExisting.cacheWrite! < 0);
      if (!lockedMissingCw) {
        if (!event.source_id) return existing.usd;
        const usd = calculateEstimatedUsd(event.input_tokens, event.output_tokens, event.cached_tokens, existing.price, cw);
        if (!this.rateLocks[event.event_key!] || this.rateLocks[event.event_key!]!.usd !== usd) {
          this.rateLocks[event.event_key!] = { usd, price: existing.price };
          this.rateLocksRevision++;
          this.pendingRemovedLockKeys.delete(event.event_key!);
          this.dirtyRateLockKeys.add(event.event_key!);
          this.rateLocksDirty = true;
        }
        return usd;
      }
    }
    const price = typeof priceOrGetter === 'function' ? priceOrGetter() : priceOrGetter;
    const effectivePrice = price ? resolveContextTierPricing(price, event.input_tokens + event.cached_tokens + cw) : null;
    if (
      !price ||
      isUnpricedZeroSentinel(price) ||
      !effectivePrice ||
      (cw > 0 && (!Number.isFinite(effectivePrice.cacheWrite) || effectivePrice.cacheWrite! < 0))
    ) return null;
    const usd = calculateEstimatedUsd(event.input_tokens, event.output_tokens, event.cached_tokens, price, cw);
    if (event.event_key) {
      const { intervals: _intervals, ...compactPrice } = price as ApiPricing & { intervals?: unknown };
      this.rateLocks[event.event_key] = { usd, price: this.cachedPriceRef(compactPrice) };
      this.rateLocksRevision++;
      this.pendingRemovedLockKeys.delete(event.event_key);
      this.dirtyRateLockKeys.add(event.event_key);
      this.rateLocksDirty = true;
    }
    return usd;
  }

  setDataDirectoryName(name?: UsageDataDirectoryName): void {
    if (name && !USAGE_DATA_DIRECTORY_NAMES.includes(name)) throw new Error(bt('usage.err.official_only'));
    const nextNames = name ? [name] : USAGE_DATA_DIRECTORY_NAMES;
    if (this.dataDirectoryNames.join(',') === nextNames.join(',')) return;
    this.cancelRead();
    this.dataDirectoryNames = nextNames;
    this.clearSummaryCache();
    this.invalidateScanBaselines({ resetArchivedFlush: true });
    this.discoveredStats.clear();
    const defaultGeminiDir = join(homedir(), '.gemini');
    const defaultStateDir = defaultGravityBoxStateDir();
    if (pathsEqual(this.geminiDir, defaultGeminiDir) && pathsEqual(this.pricingCachePath, join(defaultStateDir, 'api_pricing.json'))) {
      const cacheTag = name ?? 'antigravity';
      this.persistCachePath = join(defaultGravityBoxCacheDir(), `usage-db-cache-${cacheTag}-v3.json`);
      this.persistLoaded = false;
    }
  }

  private setFileCacheEntry(dbPath: string, entry: FileCacheEntry): void {
    const existing = this.fileCache.get(dbPath);
    if (existing) {
      this.totalCachedEvents -= existing.events.length;
    } else if (this.fileCache.size >= 2000) {
      const oldestKey = this.fileCache.keys().next().value;
      if (oldestKey) {
        const evicted = this.fileCache.get(oldestKey);
        if (evicted) this.totalCachedEvents -= evicted.events.length;
        this.fileCache.delete(oldestKey);
      }
    }
    if (this.totalCachedEvents > 50_000) {
      const canCompactToFingerprint = Boolean(this.largeLedger && !this.ledgerUnavailable && this.largeLedgerBaselinePresent);
      for (const [key, value] of this.fileCache) {
        if (this.totalCachedEvents <= 50_000) break;
        if (key === dbPath || value.events.length === 0) continue;
        const resolvedSourceId = value.sourceId || value.events[0]?.source_id;
        const isCommitted = Boolean(
          resolvedSourceId &&
          this.isLocalSourceFingerprintCommitted({
            sourceId: resolvedSourceId,
            mtimeMs: value.mtimeMs,
            size: value.size,
            walMtimeMs: value.walMtimeMs,
            walSize: value.walSize,
            projectionVersion: value.projectionVersion ?? 0,
          })
        );
        if (canCompactToFingerprint && resolvedSourceId && isCommitted && (value.skippedLargeRecords ?? 0) === 0 && isFileCacheEntryReusable(value)) {
          this.totalCachedEvents -= value.events.length;
          this.fileCache.set(key, {
            ...value,
            events: [],
            sourceId: resolvedSourceId,
            ledgerFlushed: true,
          });
          this.fileCacheDirty = true;
        } else {
          this.fileCache.delete(key);
          this.totalCachedEvents -= value.events.length;
        }
      }
    }
    this.fileCache.set(dbPath, entry);
    this.totalCachedEvents += entry.events.length;
  }

  private isLocalSourceFingerprintCommitted(fp: {
    sourceId: string;
    mtimeMs: number;
    size: number;
    walMtimeMs: number;
    walSize: number;
    projectionVersion: number;
  }): boolean {
    if (!fp.sourceId || this.ledgerUnavailable) return false;
    const rec = this.committedLocalSourceReceipts.get(fp.sourceId);
    if (!rec) return false;
    return (
      rec.mtime_ms === fp.mtimeMs &&
      rec.size === fp.size &&
      rec.wal_mtime_ms === fp.walMtimeMs &&
      rec.wal_size === fp.walSize &&
      rec.projection_version === fp.projectionVersion
    );
  }

  private async readCurrentLedgerFileIdentity(): Promise<string | null> {
    try {
      const st = await lstat(this.ledger.path);
      return `${st.dev}:${st.ino}`;
    } catch {
      return null;
    }
  }

  private resetInMemoryLedgerForExternalRestore(fileIdentity: string | null): void {
    this.usageLedgerLoaded = false;
    this.largeLedger = false;
    this.largeLedgerBaselinePresent = false;
    this.clearLedgerEventsMap();
    this.pendingLedgerEvents.clear();
    this.pendingLocalSourceReceipts.clear();
    this.usageLedgerDirty = false;
    this.rateLocksLoaded = false;
    this.rateLocks = Object.create(null);
    this.pendingRemovedLockKeys.clear();
    this.dirtyRateLockKeys.clear();
    this.rateLocksFullSyncNeeded = false;
    this.rateLocksDirty = false;
    this.syncReceiptsCache = undefined;
    this.syncReceiptsEpoch++;
    this.snapshots.clear();
    this.clearSummaryCache();
    this.invalidateScanBaselines({ resetArchivedFlush: true });
    this.committedLocalSourceReceipts.clear();
    this.lastLargeLedgerScanMeta = null;
    this.lastSmallScanCache = null;
    this.loadedLedgerFileIdentity = fileIdentity;
    this.loadedLedgerInstanceId = null;
    this.loadedLedgerMaxSeq = 0;
    this.loadedLedgerRateRevision = 0;
    this.loadedLedgerEventsCount = 0;
  }

  private async refreshCommittedLocalSourceReceipts(): Promise<void> {
    const fileIdentity = await this.readCurrentLedgerFileIdentity();
    if (this.ledgerUnavailable) {
      this.committedLocalSourceReceipts.clear();
      return;
    }
    try {
      const state = await this.ledger.ledgerState();
      const identityChanged = Boolean(
        (this.loadedLedgerFileIdentity && fileIdentity !== this.loadedLedgerFileIdentity) ||
        (this.loadedLedgerInstanceId && state.instanceId !== this.loadedLedgerInstanceId)
      );
      const revisionRegressed = Boolean(
        this.usageLedgerLoaded &&
        (state.maxSeq < this.loadedLedgerMaxSeq ||
          state.rateRevision < this.loadedLedgerRateRevision ||
          (!this.largeLedger && state.eventsCount < this.loadedLedgerEventsCount))
      );
      if (identityChanged || revisionRegressed) {
        this.resetInMemoryLedgerForExternalRestore(fileIdentity);
        await this.ledger.recycleWorker(1000).catch(() => {});
      } else {
        this.loadedLedgerFileIdentity = fileIdentity;
        if (state.instanceId) this.loadedLedgerInstanceId = state.instanceId;
        this.loadedLedgerMaxSeq = state.maxSeq;
        this.loadedLedgerRateRevision = state.rateRevision;
        this.loadedLedgerEventsCount = state.eventsCount;
      }
      this.committedLocalSourceReceipts.clear();
      for (const [k, v] of Object.entries(state.localSourceReceipts ?? {})) {
        if (k && v) this.committedLocalSourceReceipts.set(k, v);
      }
    } catch {
      if (this.loadedLedgerFileIdentity && fileIdentity !== this.loadedLedgerFileIdentity) {
        this.resetInMemoryLedgerForExternalRestore(fileIdentity);
      }
      this.committedLocalSourceReceipts.clear();
    }
  }

  /** In largeLedger mode, once events and source receipts are durably persisted to SQLite, compact bulky event arrays into lightweight file fingerprints. */
  private compactFileCacheForLargeLedger(): void {
    if (!this.largeLedger || this.ledgerUnavailable || !this.largeLedgerBaselinePresent) return;
    let compacted = false;
    for (const [key, value] of this.fileCache.entries()) {
      if (value.ledgerFlushed || value.events.length === 0) continue;
      if ((value.skippedLargeRecords ?? 0) > 0 || !isFileCacheEntryReusable(value)) continue;
      const resolvedSourceId = value.sourceId || value.events[0]?.source_id;
      if (!resolvedSourceId) continue;
      if (!this.isLocalSourceFingerprintCommitted({
        sourceId: resolvedSourceId,
        mtimeMs: value.mtimeMs,
        size: value.size,
        walMtimeMs: value.walMtimeMs,
        walSize: value.walSize,
        projectionVersion: value.projectionVersion ?? 0,
      })) {
        continue;
      }
      this.totalCachedEvents = Math.max(0, this.totalCachedEvents - value.events.length);
      this.fileCache.set(key, {
        ...value,
        events: [],
        sourceId: resolvedSourceId,
        ledgerFlushed: true,
      });
      compacted = true;
    }
    if (compacted) {
      this.fileCacheDirty = true;
    }
  }

  private async loadPersistentFileCache(): Promise<void> {
    if (this.persistLoaded || !this.persistCachePath) return;
    this.persistLoaded = true;
    try {
      const raw = JSON.parse(await readFile(this.persistCachePath, 'utf8'));
      if (raw && raw.version === 3 && typeof raw.entries === 'object' && raw.entries !== null) {
        for (const [k, v] of Object.entries(raw.entries as Record<string, any>)) {
          if (!v || typeof v.mtimeMs !== 'number' || typeof v.size !== 'number' || !Array.isArray(v.events) || !isFileCacheEntryReusable(v) || this.fileCache.has(k)) {
            continue;
          }
          const isValidFlushed = Boolean(v.ledgerFlushed === true && typeof v.sourceId === 'string' && v.sourceId.length > 0 && v.events.length === 0);
          const isValidFull = !v.ledgerFlushed && v.events.every((e: GenerationEvent) => typeof e.event_key === 'string' && !hasUnresolvedModelName(e.model));
          if (isValidFlushed || isValidFull) {
            this.setFileCacheEntry(k, {
              ...v,
              skippedLargeRecords: Number.isFinite(v.skippedLargeRecords) ? Number(v.skippedLargeRecords) : 0,
            });
          }
        }
      }
    } catch {}
  }

  private savePersistentFileCache(): Promise<void> {
    if (!this.persistCachePath || !this.fileCacheDirty) return this.persistSaveChain;
    this.fileCacheDirty = false;
    const entries: Record<string, any> = {};
    for (const [k, v] of this.fileCache.entries()) {
      if (isFileCacheEntryReusable(v) && !v.events.some(e => hasUnresolvedModelName(e.model))) entries[k] = v;
    }
    const targetPath = this.persistCachePath;
    this.persistSaveChain = this.persistSaveChain
      .catch(() => {})
      .then(() => atomicJson(targetPath, { version: 3, entries }, undefined, { durability: 'relaxed' }))
      .catch(() => {
        this.fileCacheDirty = true;
      });
    return this.persistSaveChain;
  }

  private normalizeArchivedDbKey(dbPath: string): { key: string; dirName: string } {
    const normalized = dbPath.replace(/\\/g, '/');
    const parts = normalized.split('/').filter(Boolean);
    const base = basename(normalized);
    // 选取路径中最靠近文件名的合法目录段，避免外层目录偶然同名导致误归类
    let matchedDir: UsageDataDirectoryName | null = null;
    let matchedIdx = -1;
    for (const allowed of USAGE_DATA_DIRECTORY_NAMES) {
      const idx = parts.lastIndexOf(allowed);
      if (idx > matchedIdx) {
        matchedIdx = idx;
        matchedDir = allowed;
      }
    }
    if (matchedDir) {
      return { key: `${matchedDir}/${base}`, dirName: matchedDir };
    }
    return { key: `antigravity/${base}`, dirName: 'antigravity' };
  }

  private loadArchivedEvents(): Promise<void> {
    if (this.archivedEventsLoading) return this.archivedEventsLoading;
    if (this.archivedEventsLoaded) return Promise.resolve();
    const work = this.loadArchivedEventsOnce().finally(() => { if (this.archivedEventsLoading === work) this.archivedEventsLoading = undefined; });
    this.archivedEventsLoading = work;
    return work;
  }

  private async loadArchivedEventsOnce(): Promise<void> {
    if (this.archivedEventsLoaded) return;
    this.archivedEventsLoaded = true;
    try {
      const raw = JSON.parse(await readFile(this.archivedEventsPath, 'utf8'));
      if (!raw || raw.version !== 1 || typeof raw.databases !== 'object' || raw.databases === null) throw Error(bt('usage.err.archive_invalid_format'));
      for (const [key, entry] of Object.entries<any>(raw.databases)) {
        if (!entry || !Array.isArray(entry.events)) throw Error(bt('usage.err.archive_invalid_events'));
        const validEvents = entry.events.filter((e: any): e is GenerationEvent =>
          Boolean(
            e &&
            typeof e.model === 'string' &&
            Number.isFinite(e.input_tokens) &&
            Number.isFinite(e.output_tokens) &&
            Number.isFinite(e.cached_tokens) &&
            Number.isFinite(e.total_tokens) &&
            Number.isFinite(e.timestamp_seconds)
          )
        );
        if (validEvents.length !== entry.events.length) throw Error(bt('usage.err.archive_corrupt_event'));
        for (const e of validEvents) {
          const rawModel = e.model;
          const inferredEffort =
            normalizeThinkingEffort(e.thinking_effort) ??
            (rawModel ? extractThinkingEffort(rawModel) : undefined);
          if (inferredEffort) e.thinking_effort = inferredEffort;
          e.model = resolveDatabaseModelFullName(rawModel, null);
        }
        this.archivedByDb.set(key, {
          archivedAt: typeof entry.archivedAt === 'string' ? entry.archivedAt : new Date(0).toISOString(),
          generationsScanned: Number.isFinite(entry.generationsScanned) ? Number(entry.generationsScanned) : validEvents.length,
          skippedLargeRecords: Number.isFinite(entry.skippedLargeRecords) ? Number(entry.skippedLargeRecords) : 0,
          events: validEvents,
        });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.archivedUnavailable = true;
        this.storageWarnings.add(bt('usage.warn.archive_unreadable'));
      }
    }
  }

  setKnownAccounts(accounts: Array<{ id: string; email: string; name?: string | null }>): void {
    this.knownAccounts = Array.isArray(accounts) ? accounts.filter(a => a && (a.id || a.email)) : [];
  }

  private ensureObservationTimelineLoaded(): void {
    if (this.observationsLoaded) return;
    this.observationsLoaded = true;
    try {
      const raw = JSON.parse(readFileSync(this.observationsPath, 'utf8'));
      if (raw && raw.version === 1 && Array.isArray(raw.entries)) {
        const valid = raw.entries.filter((e: any) => e && typeof e.at === 'number' && Number.isFinite(e.at));
        if (valid.length > 0) {
          this.observationTimeline = valid
            .concat(this.observationTimeline)
            .sort((a: any, b: any) => a.at - b.at)
            .slice(-500);
        }
      }
    } catch {}
  }

  private async loadObservationTimeline(): Promise<void> {
    this.ensureObservationTimelineLoaded();
  }

  private saveObservationTimeline(): void {
    if (this.observationTimeline.length === 0) return;
    const payload = { version: 1, entries: this.observationTimeline.slice(-500) };
    void atomicJson(this.observationsPath, payload, undefined, { durability: 'relaxed' }).catch(() => {});
  }

  private lookupObservedContext(timestampSec: number): { id?: string; email?: string; account_type: 'consumer' | 'enterprise_vertex' | 'unknown' } | null {
    if (timestampSec <= 0) return null;
    this.ensureObservationTimelineLoaded();
    if (this.currentAccountContext && timestampSec >= this.accountContextObservedAtSec) {
      return {
        id: this.currentAccountContext.id,
        email: this.currentAccountContext.email,
        account_type: this.currentAccountContext.account_type ?? 'unknown',
      };
    }
    let matched: { at: number; id?: string; email?: string; account_type: 'consumer' | 'enterprise_vertex' | 'unknown' } | null = null;
    for (const entry of this.observationTimeline) {
      if (entry.at <= timestampSec) matched = entry;
      else break;
    }
    if (matched && (matched.id || matched.email)) {
      return { id: matched.id, email: matched.email, account_type: matched.account_type };
    }
    return null;
  }

  setCurrentAccountContext(ctx?: { id?: string; email?: string; account_type?: 'consumer' | 'enterprise_vertex' | 'unknown' }): void {
    this.ensureObservationTimelineLoaded();
    const prevEmail = (this.currentAccountContext?.email || '').trim().toLowerCase();
    const nextEmail = (ctx?.email || '').trim().toLowerCase();
    const prevId = this.currentAccountContext?.id || '';
    const nextId = ctx?.id || '';
    const nextType = ctx?.account_type || 'unknown';
    const sameUser = nextEmail
      ? prevEmail === nextEmail
      : (prevId === nextId && prevEmail === '');
    if (!sameUser) {
      const nowSec = Math.floor(Date.now() / 1000);
      this.accountContextObservedAtSec = nowSec;
      const last = this.observationTimeline[this.observationTimeline.length - 1];
      const nextEntry = ctx
        ? { at: nowSec, id: ctx.id, email: ctx.email, account_type: nextType }
        : { at: nowSec, account_type: 'unknown' as const };
      const isSameAsLast =
        last &&
        (last.email || '').toLowerCase() === (nextEntry.email || '').toLowerCase() &&
        (last.id || '') === (nextEntry.id || '');
      if (!isSameAsLast) {
        const needsSort = Boolean(last && nowSec < last.at);
        this.observationTimeline.push(nextEntry);
        if (needsSort) {
          this.observationTimeline.sort((a, b) => a.at - b.at);
        }
        if (this.observationTimeline.length > 500) {
          this.observationTimeline = this.observationTimeline.slice(-500);
        }
        this.saveObservationTimeline();
      }
    } else if (ctx) {
      const last = this.observationTimeline[this.observationTimeline.length - 1];
      if (
        last &&
        ((nextEmail && (last.email || '').trim().toLowerCase() === nextEmail) ||
          (!nextEmail && nextId && (last.id || '') === nextId))
      ) {
        let enriched = false;
        if (!last.id && nextId) {
          last.id = nextId;
          enriched = true;
        }
        if (!last.email && ctx.email) {
          last.email = ctx.email;
          enriched = true;
        }
        if (nextType !== 'unknown' && (!last.account_type || last.account_type === 'unknown')) {
          last.account_type = nextType;
          enriched = true;
        }
        if (enriched) {
          this.saveObservationTimeline();
        }
      }
    }
    this.currentAccountContext = ctx
      ? { id: ctx.id, email: ctx.email, account_type: nextType }
      : undefined;
  }

  private loadUsageLedger(): Promise<void> {
    if (this.usageLedgerLoading) return this.usageLedgerLoading;
    if (this.usageLedgerLoaded) return Promise.resolve();
    const work = this.loadUsageLedgerOnce().finally(() => { if (this.usageLedgerLoading === work) this.usageLedgerLoading = undefined; });
    this.usageLedgerLoading = work;
    return work;
  }

  private async loadUsageLedgerOnce(): Promise<void> {
    if (this.usageLedgerLoaded) return;
    if (!this.ledgerCorrupt) this.ledgerUnavailable = false;
    await this.loadObservationTimeline();
    try {
      const totalCount = await this.ledger.count();
      if (totalCount > 50_000) this.largeLedger = true;
      this.largeLedgerBaselinePresent = totalCount > 0;
      for (const event of this.largeLedger ? [] : await this.ledger.load()) {
        if (event.db_file === 'recovered_session.db' || event.db_file === 'recovered_enterprise_session.db') {
          this.storageWarnings.add(bt('usage.warn.legacy_synthetic'));
          continue;
        }
        if (event.account_confidence === 'legacy') this.storageWarnings.add(bt('usage.warn.legacy_account_confidence'));
        const rawModel = event.model;
        const inferredEffort =
          normalizeThinkingEffort(event.thinking_effort) ??
          (rawModel ? extractThinkingEffort(rawModel) : undefined);
        if (inferredEffort) event.thinking_effort = inferredEffort;
        event.model = resolveDatabaseModelFullName(rawModel, null);
        this.setLedgerEventInMap(event.event_key!, event);
      }
      this.loadedLedgerFileIdentity = await this.readCurrentLedgerFileIdentity();
      // E02: Sync validated legacy JSON baseline & rate locks into SQLite for small/medium ledgers
      // so read-only Insights & Annual Replay queries see pre-upgrade history without ever reading legacy JSON directly.
      const legacyJsonPath = join(this.ledger.stateDir, 'usage-ledger.json');
      if (existsSync(legacyJsonPath) || existsSync(this.rateLocksPath)) {
        try {
          await this.ledger.importLegacyBaseline();
          this.loadedLedgerFileIdentity = await this.readCurrentLedgerFileIdentity();
        } catch {
          // Non-fatal: keep memory ledger available even if SQLite baseline sync hits transient lock
        }
      }
      try {
        const state = await this.ledger.ledgerState();
        this.loadedLedgerInstanceId = state.instanceId;
        this.loadedLedgerMaxSeq = state.maxSeq;
        this.loadedLedgerRateRevision = state.rateRevision;
        this.loadedLedgerEventsCount = state.eventsCount;
        this.committedLocalSourceReceipts.clear();
        for (const [k, v] of Object.entries(state.localSourceReceipts ?? {})) {
          if (k && v) this.committedLocalSourceReceipts.set(k, v);
        }
      } catch {
        this.committedLocalSourceReceipts.clear();
      }
      this.usageLedgerLoaded = true;
    } catch (error) {
      const msg = (error as Error)?.message ?? String(error);
      const isTransient = /SQLITE_BUSY|timeout|timed out|超时|exited|退出/i.test(msg);
      this.ledgerUnavailable = true;
      if (isTransient) {
        // 瞬时超时/退出不标记永久损坏，允许下轮自动自愈重试
        this.usageLedgerLoaded = false;
      } else {
        this.loadedLedgerFileIdentity = await this.readCurrentLedgerFileIdentity();
        try {
          const state = await this.ledger.ledgerState();
        this.loadedLedgerInstanceId = state.instanceId;
        this.loadedLedgerMaxSeq = state.maxSeq;
        this.loadedLedgerRateRevision = state.rateRevision;
        this.loadedLedgerEventsCount = state.eventsCount;
        this.committedLocalSourceReceipts.clear();
        for (const [k, v] of Object.entries(state.localSourceReceipts ?? {})) {
          if (k && v) this.committedLocalSourceReceipts.set(k, v);
        }
      } catch {
        this.committedLocalSourceReceipts.clear();
      }
      this.usageLedgerLoaded = true;
        this.ledgerCorrupt = true;
        this.storageWarnings.add(bt('usage.warn.ledger_unreadable'));
      }
    }
    await this.loadArchivedEvents();
    for (const [key, archive] of this.archivedByDb) {
      for (const event of archive.events) this.upsertLedger({ ...event, db_file: basename(key) });
    }
  }

  private setLedgerEventInMap(key: string, event: LedgerEvent): void {
    const prev = this.usageLedgerEvents.get(key);
    if (prev?.legacy_event_key && prev.legacy_event_key !== event.legacy_event_key) {
      const oldSet = this.legacyKeyIndex.get(prev.legacy_event_key);
      if (oldSet) {
        oldSet.delete(key);
        if (oldSet.size === 0) this.legacyKeyIndex.delete(prev.legacy_event_key);
      }
    }
    this.usageLedgerEvents.set(key, event);
    if (event.legacy_event_key) {
      let nextSet = this.legacyKeyIndex.get(event.legacy_event_key);
      if (!nextSet) {
        nextSet = new Set<string>();
        this.legacyKeyIndex.set(event.legacy_event_key, nextSet);
      }
      nextSet.add(key);
    }
  }

  private deleteLedgerEventFromMap(key: string): void {
    const prev = this.usageLedgerEvents.get(key);
    if (prev?.legacy_event_key) {
      const oldSet = this.legacyKeyIndex.get(prev.legacy_event_key);
      if (oldSet) {
        oldSet.delete(key);
        if (oldSet.size === 0) this.legacyKeyIndex.delete(prev.legacy_event_key);
      }
    }
    this.usageLedgerEvents.delete(key);
  }

  private clearLedgerEventsMap(): void {
    this.usageLedgerEvents.clear();
    this.legacyKeyIndex.clear();
  }

  private confidenceRank(confidence?: GenerationEvent['account_confidence']): number {
    return sharedConfidenceRank(confidence);
  }

  private static areAccountIdentitiesCompatible(
    a: Pick<LedgerEvent, 'account_id' | 'account_email'>,
    b: Pick<LedgerEvent, 'account_id' | 'account_email'>,
  ): boolean {
    return areSharedAccountIdentitiesCompatible(a, b);
  }

  private mergeOlderObservationIntoNewer(newer: LedgerEvent, older: LedgerEvent): LedgerEvent | null {
    return mergeSharedOlderObservationIntoNewer(newer, older, { preserveTargetEnvironment: true });
  }

  private static shouldReplaceSyncReceipt(
    existing: SyncReceipt | undefined,
    incoming: SyncReceipt
  ): boolean {
    if (!existing) return true;
    if (incoming.committed_at > existing.committed_at) return true;
    if (incoming.committed_at < existing.committed_at) return false;
    if (incoming.cursor_offset > existing.cursor_offset) return true;
    if (incoming.cursor_offset < existing.cursor_offset) return false;
    return Number(Boolean(incoming.incomplete)) < Number(Boolean(existing.incomplete));
  }

  private static computeEmptyExecutionCandidateKeys(sourceId: string, genIdx: number, environmentId?: string): string[] {
    return computeSharedEmptyExecutionCandidateKeys(sourceId, genIdx, environmentId);
  }

  private static isCompatibleExecutionUpgrade(withExec: LedgerEvent, withoutExec: LedgerEvent): boolean {
    return isCompatibleExecutionBackfillMatch(withExec, withoutExec);
  }

  private resolveInMemoryConflictTarget(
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
      for (const [candKey, candEv] of this.usageLedgerEvents.entries()) {
        if (candKey === baseKey) continue;
        if (candEv.source_id === incoming.source_id && candEv.generation_index === incoming.generation_index) {
          pushCand(candKey, candEv);
        }
      }
    }
    const stableScopedKey = resolveConflictScopedEventKey(baseKey, incoming);
    pushCand(stableScopedKey, this.usageLedgerEvents.get(stableScopedKey));
    if (incoming.environment_id) {
      const legacyEnvScopedKey = buildConflictScopedEventKey(baseKey, incoming.environment_id);
      pushCand(legacyEnvScopedKey, this.usageLedgerEvents.get(legacyEnvScopedKey));
    }
    const matched = selectCompatibleConflictCandidate(baseKey, incoming, candidates);
    if (matched) {
      return { targetKey: matched.event_key, prev: matched.event };
    }
    return { targetKey: stableScopedKey, prev: this.usageLedgerEvents.get(stableScopedKey) };
  }

  private mergeLedgerEventRecord(previous: LedgerEvent | undefined, incoming: LedgerEvent): LedgerEvent {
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
      const prevRank = this.confidenceRank(previous.account_confidence);
      const nextRank = this.confidenceRank(incoming.account_confidence);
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
        if (UsageStatsManager.areAccountIdentitiesCompatible(incoming, previous)) {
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

  private async syncInMemoryRateLocks(): Promise<void> {
    if (!this.rateLocksLoaded || this.rateLocksUnavailable || this.largeLedger) return;
    try {
      const indexed = await this.ledger.locks();
      let changed = false;
      for (const [key, value] of Object.entries(indexed)) {
        if (this.pendingRemovedLockKeys.has(key)) continue;
        if (this.dirtyRateLockKeys.has(key)) continue;
        if (this.rateLocksFullSyncNeeded && this.rateLocks[key]) continue;
        const nextPrice = this.cachedPriceRef(value.price);
        const prev = this.rateLocks[key];
        if (!prev || prev.usd !== value.usd || prev.price !== nextPrice) {
          this.rateLocks[key] = { usd: value.usd, price: nextPrice };
          changed = true;
        }
        this.pendingRemovedLockKeys.delete(key);
      }
      if (changed) this.rateLocksRevision++;
    } catch (error) {
      const msg = (error as Error)?.message ?? String(error);
      if (msg.includes('RATE_LOCKS_EXCEED_MEMORY_LIMIT')) {
        this.largeLedger = true;
        this.largeLedgerBaselinePresent = true;
        this.rateLocks = Object.create(null);
        this.pendingRemovedLockKeys.clear();
        this.dirtyRateLockKeys.clear();
        this.rateLocksFullSyncNeeded = false;
        this.rateLocksDirty = false;
      }
      // ignore transient sync error; next load will refresh
    }
  }

  getRemoteSyncRevision(): number {
    return this.remoteSyncRevision;
  }

  setOnlineRemoteEnvironments(
    envs: ReadonlyArray<
      KnownEnvironmentContext | {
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
    >
  ): void {
    const dedup = new Map<string, KnownEnvironmentContext>();
    if (Array.isArray(envs)) {
      for (const item of envs) {
        if (!item) continue;
        const id = String((item as KnownEnvironmentContext).id ?? (item as { environmentId?: string }).environmentId ?? '').trim();
        if (!id) continue;
        const kind: 'local' | 'ssh' = item.kind === 'local' || id === 'local' ? 'local' : 'ssh';
        const hostLabel = String(
          item.host_label ?? (item as { hostLabel?: string }).hostLabel ?? item.label ?? id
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
    this.onlineRemoteEnvironments = nextList;
    if (nextSig !== this.onlineRemoteEnvSig) {
      this.onlineRemoteEnvSig = nextSig;
      this.clearSummaryCache();
    }
  }

  private applyIncrementalWrittenLocks(writtenLocks: Record<string, { usd: number; price: ApiPricing }>): void {
    let changed = false;
    for (const [key, value] of Object.entries(writtenLocks)) {
      if (this.pendingRemovedLockKeys.has(key)) continue;
      if (this.dirtyRateLockKeys.has(key)) continue;
      if (this.rateLocksFullSyncNeeded && this.rateLocks[key]) continue;
      const nextPrice = this.cachedPriceRef(value.price);
      const prev = this.rateLocks[key];
      if (!prev || prev.usd !== value.usd || prev.price !== nextPrice) {
        this.rateLocks[key] = { usd: value.usd, price: nextPrice };
        changed = true;
      }
      this.pendingRemovedLockKeys.delete(key);
    }
    if (changed) this.rateLocksRevision++;
  }

  async getSyncReceipts(options?: { force?: boolean; scopedByEnvironment?: boolean }): Promise<Record<string, SyncReceipt>> {
    const projectReceipts = (all: Record<string, SyncReceipt>): Record<string, SyncReceipt> => {
      if (options?.scopedByEnvironment) return { ...all };
      const out: Record<string, SyncReceipt> = {};
      for (const [k, v] of Object.entries(all)) {
        if (!k.includes('::')) out[k] = v;
      }
      return out;
    };
    if (!options?.force && this.syncReceiptsCache) {
      return projectReceipts(this.syncReceiptsCache);
    }
    const startEpoch = this.syncReceiptsEpoch;
    try {
      const receipts = await this.ledger.receipts({ scopedByEnvironment: true });
      if (this.syncReceiptsEpoch === startEpoch) {
        this.syncReceiptsCache = receipts;
      }
      return projectReceipts(receipts);
    } catch {
      return this.syncReceiptsCache ? projectReceipts(this.syncReceiptsCache) : {};
    }
  }

  async ingestRemoteUsageBatch(
    events: LedgerEvent[],
    receipts: SyncReceipt[] = [],
    options?: { billingPrices?: Record<string, ApiPricingEntry> }
  ): Promise<{ saved: number; locksWritten?: number; receiptsWritten?: number; revision: number }> {
    const incomingEvents = Array.isArray(events) ? events : [];
    const incomingReceipts = Array.isArray(receipts) ? receipts : [];
    if (incomingEvents.length === 0 && incomingReceipts.length === 0) {
      return { saved: 0, locksWritten: 0, receiptsWritten: 0, revision: this.remoteSyncRevision };
    }
    return this.runSerializedLedgerSave(async () => {
      await this.loadUsageLedger();
      if (this.ledgerCorrupt) {
        throw new Error(bt('usage.warn.ledger_unreadable'));
      }
      await this.loadRateLocks();
      const billingPrices = options?.billingPrices
        ?? (!this.rateLocksUnavailable ? await this.getBillingPricingTable() : undefined);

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

      const res = await this.ledger.save(normalizedEvents, {
        ...(billingPrices ? { billingPrices } : {}),
        ...(incomingReceipts.length > 0 ? { receipts: incomingReceipts } : {}),
      });
      if (!this.ledgerCorrupt) {
        this.ledgerUnavailable = false;
      }

      if (!this.largeLedger) {
        for (const ev of normalizedEvents) {
          const key = ev.event_key;
          if (!key) continue;
          let targetKey = key;
          let prev = this.usageLedgerEvents.get(key);
          if (
            prev &&
            prev.environment_id &&
            ev.environment_id &&
            prev.environment_id !== ev.environment_id &&
            !areSameKeyEventsCompatible(prev, ev)
          ) {
            const hasRemoteExecKeyCollision = Boolean(prev.execution || ev.execution);
            const isStaleSameSourceReplay = Boolean(
              prev.source_id &&
              ev.source_id &&
              prev.source_id === ev.source_id &&
              (ev.source_observed_at ?? 0) > 0 &&
              (prev.source_observed_at ?? 0) > 0 &&
              (ev.source_observed_at ?? 0) < (prev.source_observed_at ?? 0)
            );
            if (hasRemoteExecKeyCollision || !isStaleSameSourceReplay) {
              const resolvedConflict = this.resolveInMemoryConflictTarget(key, ev);
              targetKey = resolvedConflict.targetKey;
              prev = resolvedConflict.prev;
            }
          }
          // P0-01/P0-02 forward arrival in memory map: collapse matching empty-execution record into new execution key
          if (ev.execution && ev.source_id && typeof ev.generation_index === 'number') {
            for (const emptyKey of UsageStatsManager.computeEmptyExecutionCandidateKeys(ev.source_id, ev.generation_index, ev.environment_id)) {
              if (emptyKey === targetKey) continue;
              const emptyPrev = this.usageLedgerEvents.get(emptyKey);
              if (emptyPrev && UsageStatsManager.isCompatibleExecutionUpgrade(ev, emptyPrev)) {
                this.deleteLedgerEventFromMap(emptyKey);
                this.pendingLedgerEvents.delete(emptyKey);
                if (this.rateLocks[emptyKey] && !this.rateLocks[targetKey]) {
                  this.rateLocks[targetKey] = this.rateLocks[emptyKey]!;
                }
                if (!prev) prev = emptyPrev;
              }
            }
          } else if (!prev && !ev.execution && ev.source_id && typeof ev.generation_index === 'number') {
            // P0-01 reverse arrival in memory map: merge into sole compatible canonical record with execution
            let soleMatch: [string, LedgerEvent] | null = null;
            let ambiguous = false;
            for (const [candKey, candEv] of this.usageLedgerEvents.entries()) {
              if (candKey === key || candEv.source_id !== ev.source_id || candEv.generation_index !== ev.generation_index) continue;
              if (UsageStatsManager.isCompatibleExecutionUpgrade(candEv, ev)) {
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
          if (prev && (prev.source_observed_at ?? 0) > (ev.source_observed_at ?? 0)) {
            const enriched = this.mergeOlderObservationIntoNewer(prev, ev);
            if (!enriched) continue;
            const preserved: LedgerEvent = {
              ...enriched,
              event_key: targetKey,
              ...(ev.execution && !enriched.execution ? { execution: ev.execution } : {}),
            };
            this.setLedgerEventInMap(targetKey, preserved);
            this.pendingLedgerEvents.delete(targetKey);
            continue;
          }
          const incomingForTarget: LedgerEvent = targetKey === key
            ? ev
            : { ...ev, event_key: targetKey, execution: prev?.execution ?? ev.execution };
          const merged = this.mergeLedgerEventRecord(prev, incomingForTarget);
          this.setLedgerEventInMap(targetKey, merged);
          this.pendingLedgerEvents.delete(targetKey);
        }
        this.usageLedgerDirty = this.pendingLedgerEvents.size > 0;
        if (this.usageLedgerEvents.size > 50_000) {
          this.largeLedger = true;
          this.largeLedgerBaselinePresent = true;
          this.clearLedgerEventsMap();
        }
      }

      if (incomingReceipts.length > 0) {
        this.syncReceiptsEpoch++;
        if (this.syncReceiptsCache) {
          const nextReceipts = { ...this.syncReceiptsCache };
          for (const rec of incomingReceipts) {
            if (!rec?.source_id) continue;
            if (rec.environment_id) {
              const scopedKey = `${rec.environment_id}::${rec.source_id}`;
              if (UsageStatsManager.shouldReplaceSyncReceipt(nextReceipts[scopedKey], rec)) {
                nextReceipts[scopedKey] = rec;
              }
            }
            if (UsageStatsManager.shouldReplaceSyncReceipt(nextReceipts[rec.source_id], rec)) {
              nextReceipts[rec.source_id] = rec;
            }
          }
          this.syncReceiptsCache = nextReceipts;
        }
      }

      if ((res.locksWritten ?? 0) > 0 && this.rateLocksLoaded && !this.rateLocksUnavailable && !this.largeLedger) {
        if (res.writtenLocks) {
          this.applyIncrementalWrittenLocks(res.writtenLocks);
        } else {
          await this.syncInMemoryRateLocks();
        }
      }

      if ((res.saved ?? 0) > 0 || incomingEvents.length > 0) {
        this.remoteSyncRevision++;
        this.clearSummaryCache();
        this.lastSmallScanCache = null;
      }
      if (res.ledgerState && this.usageLedgerLoaded && this.loadedLedgerInstanceId && res.ledgerState.instanceId === this.loadedLedgerInstanceId) {
        if (
          res.ledgerState.maxSeq >= this.loadedLedgerMaxSeq &&
          res.ledgerState.rateRevision >= this.loadedLedgerRateRevision &&
          (this.largeLedger || res.ledgerState.eventsCount >= this.loadedLedgerEventsCount)
        ) {
          this.loadedLedgerMaxSeq = res.ledgerState.maxSeq;
          this.loadedLedgerRateRevision = res.ledgerState.rateRevision;
          this.loadedLedgerEventsCount = res.ledgerState.eventsCount;
        }
      } else {
        await this.syncLoadedLedgerWatermarks();
      }
      return { ...res, revision: this.remoteSyncRevision };
    });
  }

  private upsertLedger(event: LedgerEvent): LedgerEvent | undefined {
    const key = event.event_key;
    if (!key || event.db_file === 'recovered_session.db' || event.db_file === 'recovered_enterprise_session.db') return undefined;
    const sameKeyPrev = this.usageLedgerEvents.get(key);
    let previous = sameKeyPrev;
    const migratedFromKeys: string[] = [];
    if (event.legacy_event_key) {
      const indexedKeys = this.legacyKeyIndex.get(event.legacy_event_key);
      const legacyCandidates: Array<[string, LedgerEvent]> = [];
      if (indexedKeys) {
        for (const oldKey of indexedKeys) {
          if (oldKey === key) continue;
          const candidate = this.usageLedgerEvents.get(oldKey);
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
        this.deleteLedgerEventFromMap(oldKey);
        this.pendingLedgerEvents.delete(oldKey);
        if (this.rateLocks[oldKey] && !this.rateLocks[key]) {
          this.rateLocks[key] = this.rateLocks[oldKey]!;
          this.pendingRemovedLockKeys.delete(key);
          this.dirtyRateLockKeys.add(key);
          this.rateLocksDirty = true;
        }
        if (!previous) {
          previous = candidate;
        } else {
          if (this.confidenceRank(candidate.account_confidence) > this.confidenceRank(previous.account_confidence)) {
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
        (event.source_observed_at ?? 0) < (sameKeyPrev.source_observed_at ?? 0)
      );
      if (hasRemoteExecKeyCollision || !isStaleSameSourceReplay) {
        const resolvedConflict = this.resolveInMemoryConflictTarget(key, event);
        targetKey = resolvedConflict.targetKey;
        previous = resolvedConflict.prev;
      }
    }
    if (event.execution && event.source_id && typeof event.generation_index === 'number') {
      for (const emptyKey of UsageStatsManager.computeEmptyExecutionCandidateKeys(event.source_id, event.generation_index, event.environment_id)) {
        if (emptyKey === targetKey || migratedFromKeys.includes(emptyKey)) continue;
        const emptyPrev = this.usageLedgerEvents.get(emptyKey);
        if (emptyPrev && UsageStatsManager.isCompatibleExecutionUpgrade(event, emptyPrev)) {
          migratedFromKeys.push(emptyKey);
          this.deleteLedgerEventFromMap(emptyKey);
          this.pendingLedgerEvents.delete(emptyKey);
          if (this.rateLocks[emptyKey] && !this.rateLocks[targetKey]) {
            this.rateLocks[targetKey] = this.rateLocks[emptyKey]!;
            this.pendingRemovedLockKeys.delete(targetKey);
            this.dirtyRateLockKeys.add(targetKey);
            this.rateLocksDirty = true;
          }
          if (!previous) previous = emptyPrev;
        }
      }
    } else if (!sameKeyPrev && !event.execution && event.source_id && typeof event.generation_index === 'number') {
      // P0-01 reverse arrival in local memory map: match Worker's unambiguous single-canonical merge
      let soleMatch: [string, LedgerEvent] | null = null;
      let ambiguous = false;
      for (const [candKey, candEv] of this.usageLedgerEvents.entries()) {
        if (candKey === key || candEv.source_id !== event.source_id || candEv.generation_index !== event.generation_index) continue;
        if (UsageStatsManager.isCompatibleExecutionUpgrade(candEv, event)) {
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
      const next = this.mergeOlderObservationIntoNewer(effectiveSameKeyPrev, eventForTarget);
      if (!next || ledgerEventsEqual(effectiveSameKeyPrev, next)) return effectiveSameKeyPrev;
      this.setLedgerEventInMap(targetKey, next);
      if (this.usageLedgerEvents.size > 50_000) this.largeLedger = true;
      this.pendingLedgerEvents.set(targetKey, next);
      this.usageLedgerDirty = true;
      return next;
    }
    const next = this.mergeLedgerEventRecord(previous, eventForTarget);
    if (effectiveSameKeyPrev && migratedFromKeys.length === 0 && ledgerEventsEqual(effectiveSameKeyPrev, next)) return effectiveSameKeyPrev;
    this.setLedgerEventInMap(targetKey, next);
    if (this.usageLedgerEvents.size > 50_000) this.largeLedger = true;
    this.pendingLedgerEvents.set(targetKey, next);
    this.usageLedgerDirty = true;
    return next;
  }

  private recordExcludedForkedClones(dbPath: string, excludedGenIndices?: number[]): void {
    if (!Array.isArray(excludedGenIndices) || excludedGenIndices.length === 0) return;
    const dbFile = basename(dbPath).trim();
    if (!dbFile) return;
    let set = this.pendingForkedClonePurges.get(dbFile);
    if (!set) {
      set = new Set<number>();
      this.pendingForkedClonePurges.set(dbFile, set);
    }
    for (const idx of excludedGenIndices) {
      if (typeof idx === 'number' && Number.isSafeInteger(idx) && idx >= 0) {
        set.add(idx);
      }
    }
    if (set.size === 0) {
      this.pendingForkedClonePurges.delete(dbFile);
    }
  }

  private removeForkedClonesFromMemory(targets: ReadonlyArray<{ dbFile: string; excludedGenIndices: number[] }>): boolean {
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
    for (const [key, ev] of this.usageLedgerEvents.entries()) {
      if (matchesTarget(ev)) {
        keysToRemove.push({ key, legacyKey: ev.legacy_event_key });
      }
    }
    const touchedLegacyKeys = new Set<string>();
    for (const [key, ev] of this.pendingLedgerEvents.entries()) {
      if (matchesTarget(ev)) {
        this.pendingLedgerEvents.delete(key);
        removedAny = true;
        if (ev.legacy_event_key) {
          const oldSet = this.legacyKeyIndex.get(ev.legacy_event_key);
          if (oldSet) {
            oldSet.delete(key);
            if (oldSet.size === 0) this.legacyKeyIndex.delete(ev.legacy_event_key);
          }
          touchedLegacyKeys.add(ev.legacy_event_key);
        }
        delete this.rateLocks[key];
        this.pendingRemovedLockKeys.add(key);
      }
    }
    for (const { key, legacyKey } of keysToRemove) {
      this.deleteLedgerEventFromMap(key);
      this.pendingLedgerEvents.delete(key);
      delete this.rateLocks[key];
      this.pendingRemovedLockKeys.add(key);
      if (legacyKey) {
        touchedLegacyKeys.add(legacyKey);
      }
      removedAny = true;
    }
    // P0-01: Only evict an in-memory legacy rate lock when no remaining event uses that key
    // as its own primary key or legacy_event_key (DB-side purge handles verified alias locks transactionally).
    for (const legacyKey of touchedLegacyKeys) {
      const stillReferenced =
        this.usageLedgerEvents.has(legacyKey) ||
        this.pendingLedgerEvents.has(legacyKey) ||
        (this.legacyKeyIndex.get(legacyKey)?.size ?? 0) > 0;
      if (!stillReferenced) {
        delete this.rateLocks[legacyKey];
      }
    }
    if (removedAny) {
      this.usageLedgerDirty = this.pendingLedgerEvents.size > 0;
    }
    return removedAny;
  }

  private async purgePendingForkedClones(): Promise<void> {
    if (this.pendingForkedClonePurges.size === 0) return;
    if (this.ledgerUnavailable || this.archivedUnavailable || this.ledgerCorrupt) return;
    await this.runSerializedLedgerSave(async () => {
      if (this.pendingForkedClonePurges.size === 0) return;
      if (this.ledgerUnavailable || this.archivedUnavailable || this.ledgerCorrupt) return;
      const targets: Array<{ dbFile: string; excludedGenIndices: number[] }> = [];
      for (const [dbFile, indices] of this.pendingForkedClonePurges.entries()) {
        if (indices.size > 0) {
          targets.push({ dbFile, excludedGenIndices: [...indices] });
        }
      }
      if (targets.length === 0) {
        this.pendingForkedClonePurges.clear();
        return;
      }
      try {
        const removedFromMemory = this.removeForkedClonesFromMemory(targets);
        const res = await this.ledger.purgeForkedClones(targets);
        for (const target of targets) {
          const set = this.pendingForkedClonePurges.get(target.dbFile);
          if (!set) continue;
          for (const idx of target.excludedGenIndices) {
            set.delete(idx);
          }
          if (set.size === 0) {
            this.pendingForkedClonePurges.delete(target.dbFile);
          }
        }
        if (removedFromMemory || res.deleted > 0) {
          this.clearSummaryCache();
          this.invalidateScanBaselines();
          this.snapshots.clear();
        }
        try {
          const st = await this.ledger.ledgerState();
          if (st.instanceId) this.loadedLedgerInstanceId = st.instanceId;
          this.loadedLedgerMaxSeq = st.maxSeq;
          this.loadedLedgerRateRevision = st.rateRevision;
          this.loadedLedgerEventsCount = st.eventsCount;
        } catch {}
      } catch {
        this.storageWarnings.add(bt('usage.warn.ledger_save_failed'));
        this.ledgerUnavailable = true;
      }
    });
  }

  private async saveUsageLedger(billingPricesOverride?: Record<string, ApiPricingEntry>): Promise<void> {
    if (!this.usageLedgerDirty && this.pendingLocalSourceReceipts.size === 0) return;
    if (this.ledgerUnavailable || this.archivedUnavailable) return;
    await this.runSerializedLedgerSave(async () => {
      if (!this.usageLedgerDirty && this.pendingLocalSourceReceipts.size === 0) return;
      if (this.ledgerUnavailable || this.archivedUnavailable) return;
      const pending = [...this.pendingLedgerEvents.values()];
      const pendingReceipts = [...this.pendingLocalSourceReceipts.values()];
      if (pending.length === 0 && pendingReceipts.length === 0) {
        this.usageLedgerDirty = false;
        return;
      }
      try {
        await this.loadRateLocks();
        const billingPrices = billingPricesOverride
          ?? (!this.rateLocksUnavailable ? await this.getBillingPricingTable() : undefined);
        const res = await this.ledger.save(
          pending,
          (billingPrices || pendingReceipts.length > 0)
            ? {
                ...(billingPrices ? { billingPrices } : {}),
                ...(pendingReceipts.length > 0 ? { localSourceReceipts: pendingReceipts } : {}),
              }
            : undefined
        );
        for (const event of pending) {
          if (this.pendingLedgerEvents.get(event.event_key!) === event) this.pendingLedgerEvents.delete(event.event_key!);
        }
        for (const rec of pendingReceipts) {
          if (this.pendingLocalSourceReceipts.get(rec.source_id) === rec) {
            this.pendingLocalSourceReceipts.delete(rec.source_id);
          }
          this.committedLocalSourceReceipts.set(rec.source_id, rec);
        }
        this.loadedLedgerFileIdentity = await this.readCurrentLedgerFileIdentity();
        if (res.ledgerState) {
          if (res.ledgerState.instanceId) this.loadedLedgerInstanceId = res.ledgerState.instanceId;
          this.loadedLedgerMaxSeq = res.ledgerState.maxSeq;
          this.loadedLedgerRateRevision = res.ledgerState.rateRevision;
          this.loadedLedgerEventsCount = res.ledgerState.eventsCount;
        } else {
          try {
            const st = await this.ledger.ledgerState({ includeReceipts: false });
            if (st.instanceId) this.loadedLedgerInstanceId = st.instanceId;
            this.loadedLedgerMaxSeq = st.maxSeq;
            this.loadedLedgerRateRevision = st.rateRevision;
            this.loadedLedgerEventsCount = st.eventsCount;
          } catch {}
        }
        this.usageLedgerDirty = this.pendingLedgerEvents.size > 0 || this.pendingLocalSourceReceipts.size > 0;
        if ((res.locksWritten ?? 0) > 0 && this.rateLocksLoaded && !this.rateLocksUnavailable && !this.largeLedger) {
          if (res.writtenLocks) {
            this.applyIncrementalWrittenLocks(res.writtenLocks);
          } else {
            await this.syncInMemoryRateLocks();
          }
        }
      } catch {
        this.storageWarnings.add(bt('usage.warn.ledger_save_failed'));
        this.ledgerUnavailable = true;
      }
    });
  }

  /**
   * 账号切换前置固化：并发扫描近期活跃会话库并在结束后一次性固化到 UsageLedger。
   */
  async captureCurrentActiveSessions(accountContext?: { id?: string; email?: string }): Promise<{ captured: number }> {
    if (accountContext) {
      this.setCurrentAccountContext(accountContext);
    }
    await this.loadPersistentFileCache();
    await this.loadUsageLedger();
    const dbPaths = await this.discoverDatabaseFiles();
    const nowMs = Date.now();
    const activePaths = dbPaths.filter(p => {
      const st = this.discoveredStats.get(p);
      if (!st || !this.fileCache.has(p)) return true;
      return nowMs - Math.max(st.mtimeMs, st.walMtimeMs) <= 30 * 60_000;
    });
    let captured = 0;
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(8, activePaths.length) }, async () => {
      while (cursor < activePaths.length) {
        const p = activePaths[cursor++]!;
        const res = await this.scanDatabaseEvents(p, true).catch(() => null);
        if (res) {
          this.recordExcludedForkedClones(p, res.excludedForkedGenIndices);
          if (res.events.length > 0) {
            captured += res.events.length;
          }
        }
      }
    }));
    await this.purgePendingForkedClones();
    if (this.usageLedgerDirty) {
      await this.saveUsageLedger();
    }
    if (this.largeLedger) {
      this.clearLedgerEventsMap();
    }
    this.invalidateCache();
    return { captured };
  }

  public invalidateCache(): void {
    this.clearSummaryCache();
    this.invalidateScanBaselines({ resetArchivedFlush: true });
    this.discoveredStats.clear();
  }

  /**
   * Evict in-memory fileCache entries containing unresolved placeholder/orchestrator models so
   * newly observed IDE or remote model mappings re-resolve historical sessions without restarting.
   */
  public invalidateUnresolvedModelCache(): number {
    let invalidated = 0;
    for (const [dbPath, entry] of [...this.fileCache.entries()]) {
      const hasStaleModel = entry.events.some(
        (ev) => hasUnresolvedModelName(ev.model) || resolveDatabaseModelFullName(ev.model, null) !== ev.model
      );
      if (!hasStaleModel) continue;
      this.fileCache.delete(dbPath);
      this.totalCachedEvents = Math.max(0, this.totalCachedEvents - entry.events.length);
      invalidated++;
    }
    if (invalidated > 0) {
      this.fileCacheDirty = true;
      this.clearSummaryCache();
      this.invalidateScanBaselines();
    }
    return invalidated;
  }

  /** Drain in-flight ledger/cache persistence queues and close the SQLite ledger worker on shutdown. */
  async shutdown(timeoutMs = 3000): Promise<void> {
    const waitMs = Math.max(0, Math.floor(timeoutMs));
    this.cancelRead();
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.allSettled([
          this.ledgerSaveQueue.catch(() => {}),
          this.persistSaveChain.catch(() => {}),
          this.pricingMutation ? this.pricingMutation.catch(() => {}) : Promise.resolve(),
        ]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, waitMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    await this.ledger.close(Math.min(2000, waitMs)).catch(() => {});
  }

  /**
   * 在存储维护将非活跃 Subagent / 孤儿会话 .db 移入废纸篓前，
   * 先将其中的 Token 生成事件与锁定费率固化至 GravityBox 本地归档账本，确保历史账单零丢失。
   */
  public async archiveDatabasesBeforeClear(dbPaths: string[]): Promise<{ archivedCount: number; eventCount: number; archivedPaths: string[] }> {
    if (!Array.isArray(dbPaths) || dbPaths.length === 0) {
      return { archivedCount: 0, eventCount: 0, archivedPaths: [] };
    }
    await this.loadArchivedEvents();
    await this.loadPersistentFileCache();
    await this.loadUsageLedger();
    await this.loadRateLocks();
    if (this.archivedUnavailable || this.ledgerUnavailable || this.rateLocksUnavailable) throw Error(bt('usage.err.clear_aborted_ledger_unreadable'));
    const rawPricing = await this.getBillingPricingTable();

    let archivedCount = 0;
    let eventCount = 0;
    const archivedPaths: string[] = [];
    for (const dbPath of dbPaths) {
      if (typeof dbPath !== 'string' || !dbPath.endsWith('.db')) {
        throw new Error(bt('usage.err.archive_db_failed', { name: basename(String(dbPath ?? '')), error: bt('usage.err.cannot_read') }));
      }
      let st;
      try {
        st = await lstat(dbPath);
      } catch (error) {
        const msg = error instanceof Error ? error.message : bt('usage.err.cannot_read');
        throw new Error(bt('usage.err.archive_db_failed', { name: basename(dbPath), error: msg }));
      }
      if (!st.isFile() || st.isSymbolicLink()) {
        throw new Error(bt('usage.err.archive_db_failed', { name: basename(dbPath), error: bt('usage.err.cannot_read') }));
      }
      const res = await this.scanDatabaseEvents(dbPath, true);
      this.recordExcludedForkedClones(dbPath, res.excludedForkedGenIndices);
      if (res.hasError || res.usedCached || res.skippedLargeRecords > 0) {
        throw new Error(bt('usage.err.archive_db_failed', { name: basename(dbPath), error: res.error || bt('usage.err.cannot_read') }));
      }
      for (const ev of res.events) {
        const price = this.resolvePricing(rawPricing, ev.model, ev.timestamp_seconds);
        if (!this.largeLedger) this.lockedCost(ev, price);
      }
      const { key } = this.normalizeArchivedDbKey(dbPath);
      this.archivedByDb.set(key, {
        archivedAt: new Date().toISOString(),
        generationsScanned: res.generationsScanned,
        skippedLargeRecords: res.skippedLargeRecords,
        events: res.events,
      });
      archivedCount++;
      eventCount += res.events.length;
      archivedPaths.push(resolve(dbPath));
    }

    if (archivedCount > 0) {
      if (this.rateLocksDirty) {
        await this.saveRateLocks();
        this.rateLocksDirty = false;
      }
      await this.purgePendingForkedClones();
      await this.saveUsageLedger(rawPricing);
      if (this.largeLedger) await this.ledger.aggregate({ prices: rawPricing, environments: this.onlineRemoteEnvironments, remoteSyncRevision: this.remoteSyncRevision, accounts: this.knownAccounts, now: Math.floor(Date.now() / 1000) });
      if (this.ledgerUnavailable) throw Error(bt('usage.err.archive_not_persisted'));
      await this.savePersistentFileCache();
      await atomicJson(this.archivedEventsPath, {
        version: 1,
        updatedAt: new Date().toISOString(),
        databases: Object.fromEntries(this.archivedByDb.entries()),
      });
      const persisted = JSON.parse(await readFile(this.archivedEventsPath, 'utf8'));
      if (JSON.stringify(persisted.databases) !== JSON.stringify(Object.fromEntries(this.archivedByDb))) throw Error(bt('usage.err.archive_verify_failed'));
      this.invalidateCache();
    }
    return { archivedCount, eventCount, archivedPaths };
  }

  public resolvePricing(
    pricingTable: Record<string, ApiPricingEntry>,
    modelName: string,
    timestampSeconds: number
  ): ApiPricing | null {
    return resolvePricingFromTable(pricingTable, modelName, timestampSeconds);
  }

  private calendarKey() { const d=new Date();return formatLocalDate(d)+':'+d.getTimezoneOffset()+':'+Intl.DateTimeFormat().resolvedOptions().timeZone+':'+getActiveLocale(); }

  private withStickyPricingWarnings(warnings: string[]): string[] {
    if (!this.rateLocksFileFatal) return warnings;
    const fatalWarn = bt('usage.warn.rate_ledger_unreadable_stop');
    return warnings.includes(fatalWarn) ? warnings : [...warnings, fatalWarn];
  }

  async getRawPricingCatalog(): Promise<{ raw: Record<string, ApiPricingEntry>; publicKeys: Set<string> }> {
    const { merged, billingPrices, warnings, publicKeys } = await loadRawPricingTable(this.remotePricingCachePath, this.pricingCachePath);
    this.lastBillingPricingTable = billingPrices;
    this.pricingWarnings = this.withStickyPricingWarnings(warnings);
    return { raw: merged, publicKeys };
  }

  async getRawPricingTable(): Promise<Record<string, ApiPricingEntry>> {
    const { raw } = await this.getRawPricingCatalog();
    return raw;
  }

  async getBillingPricingTable(): Promise<Record<string, ApiPricingEntry>> {
    const { billingPrices, warnings } = await loadRawPricingTable(this.remotePricingCachePath, this.pricingCachePath);
    this.lastBillingPricingTable = billingPrices;
    this.pricingWarnings = this.withStickyPricingWarnings(warnings);
    return billingPrices;
  }

  private resolvePricingTableFromRaw(
    raw: Record<string, ApiPricingEntry>,
    timestampSeconds = Math.floor(Date.now() / 1000),
    allowedKeys?: Set<string>
  ): Record<string, ApiPricing> {
    return resolvePricingTableFromRaw(raw, timestampSeconds, allowedKeys);
  }

  async getPricingTable(timestampSeconds = Math.floor(Date.now() / 1000)): Promise<Record<string, ApiPricing>> {
    const raw = await this.getRawPricingTable();
    return this.resolvePricingTableFromRaw(raw, timestampSeconds);
  }

  private canonicalActivePricingKeys(modelIds?: Iterable<string> | null, extraKeys?: Iterable<string>): Set<string> {
    return canonicalActivePricingKeys(modelIds !== undefined && modelIds !== null ? modelIds : this.activeOfficialModels, extraKeys);
  }

  /**
   * 仅返回当前 Antigravity 官方包含模型对应的生效价格基准，不包含已下线历史模型；
   * 历史事件计价仍通过 getRawPricingTable() / rateLocks 独立保留，互不影响。
   */
  async getActivePricingTable(
    timestampSeconds = Math.floor(Date.now() / 1000),
    activeModelIds?: Iterable<string> | null
  ): Promise<Record<string, ApiPricing>> {
    const raw = await this.getRawPricingTable();
    if (
      activeModelIds === undefined &&
      this.activeOfficialModels !== null &&
      this.activeOfficialModels.length === 0 &&
      (this.activeUnpricedOfficialModels?.length ?? 0) > 0
    ) {
      return Object.create(null);
    }
    return this.resolvePricingTableFromRaw(raw, timestampSeconds, this.canonicalActivePricingKeys(activeModelIds, Object.keys(raw)));
  }

  private pricingSyncStateSnapshot(): PricingSyncMutableState {
    return {
      lastRemoteSyncAt: this.lastRemoteSyncAt,
      lastSyncSuccess: this.lastSyncSuccess,
      lastCheckAt: this.lastCheckAt,
      lastCheckSuccess: this.lastCheckSuccess,
      nextAutoSyncAt: this.nextAutoSyncAt,
      lastSyncError: this.lastSyncError,
      lastSyncedSourceUrl: this.lastSyncedSourceUrl,
      lastSyncedVersion: this.lastSyncedVersion,
      lastSyncedUpdatedAt: this.lastSyncedUpdatedAt,
      lastSyncedEtag: this.lastSyncedEtag,
      lastSyncedSha256: this.lastSyncedSha256,
    };
  }

  private applyPricingSyncState(next: PricingSyncMutableState): void {
    this.lastRemoteSyncAt = next.lastRemoteSyncAt;
    this.lastSyncSuccess = next.lastSyncSuccess;
    this.lastCheckAt = next.lastCheckAt;
    this.lastCheckSuccess = next.lastCheckSuccess;
    this.nextAutoSyncAt = next.nextAutoSyncAt;
    this.lastSyncError = next.lastSyncError;
    this.lastSyncedSourceUrl = next.lastSyncedSourceUrl;
    this.lastSyncedVersion = next.lastSyncedVersion;
    this.lastSyncedUpdatedAt = next.lastSyncedUpdatedAt ?? '';
    this.lastSyncedEtag = next.lastSyncedEtag ?? '';
    this.lastSyncedSha256 = next.lastSyncedSha256 ?? '';
  }

  private async ensureSyncStateLoaded(): Promise<void> {
    if (this.syncStateLoaded) return;
    if (!this.syncStatePromise) {
      this.syncStatePromise = (async () => {
        const snapshot = this.pricingSyncStateSnapshot();
        await loadPricingSyncState(this.remotePricingCachePath, this.pricingSyncStatePath, snapshot);
        this.applyPricingSyncState(snapshot);
        this.syncStateLoaded = true;
      })().finally(() => {
        this.syncStatePromise = undefined;
      });
    }
    await this.syncStatePromise;
  }

  private isAutoPricingNetworkDisabled(): boolean {
    return process.env.GRAVITYBOX_DISABLE_AUTO_PRICING_NETWORK === '1';
  }

  setOnAutoPricingSyncDue(hook?: () => void): void {
    this.onAutoPricingSyncDueHook = hook;
  }

  async syncRemotePricing(feedUrl?: string, force = false): Promise<{ synced: boolean; unchanged?: boolean; error?: string; count?: number; sourceUrl?: string; version?: string; updatedAt?: string; healedCount?: number }> {
    if (!force && this.isAutoPricingNetworkDisabled()) {
      return { synced: false, error: 'auto pricing network disabled' };
    }
    if (this.pricingSyncInFlight) {
      if (!force && !feedUrl) {
        return this.pricingSyncInFlight;
      }
      await this.pricingSyncInFlight.catch(() => {});
    }
    const run = (async () => {
      await this.ensureSyncStateLoaded();
      const candidateUrls = selectRemotePricingCandidateUrls({
        feedUrl,
        customRemoteUrlConfigured: this.customRemoteUrlConfigured,
        remotePricingUrl: this.remotePricingUrl,
        fallbackPricingUrls: this.fallbackPricingUrls,
      });
      const now = Date.now();
      if (!force && now < this.nextAutoSyncAt) {
        return { synced: false, error: bt('usage.err.sync_rate_limited') };
      }
      const snapshot = this.pricingSyncStateSnapshot();
      const result = await executeRemotePricingSync({
        candidateUrls,
        remotePricingCachePath: this.remotePricingCachePath,
        pricingSyncStatePath: this.pricingSyncStatePath,
        state: snapshot,
        now,
        force,
        allowLoopback: this.customRemoteUrlConfigured,
      });
      this.applyPricingSyncState(snapshot);
      this.syncStateLoaded = true;
      if (!result.synced) {
        return result;
      }
      if (result.unchanged) {
        let healedCount = 0;
        if (force || !this.unchangedHealChecked) {
          this.unchangedHealChecked = true;
          try {
            healedCount = await this.autoHealUnpricedHistory();
          } catch {}
          if (healedCount > 0) {
            this.clearSummaryCache();
            this.snapshots.clear();
            this.pricingRevisionSeq += 1;
            try {
              this.onPricingUpdatedHook?.({ version: result.version, healedCount });
            } catch {}
          }
        }
        return { ...result, healedCount };
      }
      this.unchangedHealChecked = true;
      this.clearSummaryCache();
      this.snapshots.clear();
      let healedCount = 0;
      try {
        healedCount = await this.autoHealUnpricedHistory();
      } catch {}
      this.pricingRevisionSeq += 1;
      try {
        this.onPricingUpdatedHook?.({ version: result.version, healedCount });
      } catch {}
      return { ...result, healedCount };
    })();
    this.pricingSyncInFlight = run;
    try {
      return await run;
    } finally {
      if (this.pricingSyncInFlight === run) {
        this.pricingSyncInFlight = undefined;
      }
    }
  }

  async getPricingSyncStatus(): Promise<{
    autoSyncEnabled: boolean;
    lastSyncAt: number;
    lastCheckAt: number;
    lastSyncSuccess: boolean;
    lastCheckSuccess: boolean;
    lastSyncError: string | null;
    feedVersion: string;
    sourceUrl: string;
    modelCount: number;
  }> {
    await this.ensureSyncStateLoaded();
    const raw = await this.getRawPricingTable();
    const hasOnlyUnpriced =
      this.activeOfficialModels !== null &&
      this.activeOfficialModels.length === 0 &&
      (this.activeUnpricedOfficialModels?.length ?? 0) > 0;
    const activeKeys = hasOnlyUnpriced
      ? new Set<string>()
      : this.canonicalActivePricingKeys(this.activeOfficialModels, Object.keys(raw));
    const activeTable = hasOnlyUnpriced
      ? Object.create(null)
      : this.resolvePricingTableFromRaw(raw, Math.floor(Date.now() / 1000), activeKeys);
    const unpricedCount = this.activeUnpricedOfficialModels !== null
      ? this.activeUnpricedOfficialModels.filter((k) => !Object.hasOwn(activeTable, k)).length
      : (this.activeOfficialModels !== null
          ? [...activeKeys].filter((k) => !Object.hasOwn(raw, k)).length
          : 0);
    return buildPricingSyncStatus({
      autoSyncEnabled: this.autoRemotePricingSync,
      state: this.pricingSyncStateSnapshot(),
      remotePricingUrl: this.remotePricingUrl,
      modelCount: Object.keys(activeTable).length + unpricedCount,
    });
  }

  async savePricingTable(table: Record<string, ApiPricing | ApiPricingInterval[]>): Promise<void> {
    await saveCustomPricingCache(this.pricingCachePath, table);
    this.clearSummaryCache();
    this.snapshots.clear();
    this.pricingRevisionSeq += 1;
    try {
      this.onPricingUpdatedHook?.({});
    } catch {}
  }

  /**
   * 自动智能补齐未计价历史记录（零按钮、用户无感）：
   * 仅针对历史账本中由于此前模型未定价而记录为 $0.00 或尚未落锁的条目，
   * 在获取到官方最新定价后，按真实发生物理时间戳匹配当时费率，
   * 自动补齐并锁定；已锁定且有正常费率的记录绝对不动。
   */
  async autoHealUnpricedHistory(): Promise<number> {
    await this.loadUsageLedger();
    if (this.largeLedger) {
      if (this.ledgerUnavailable || this.archivedUnavailable || this.rateLocksUnavailable) return 0;
      if (this.usageLedgerDirty) await this.saveUsageLedger();
      const rawPricing = await this.getBillingPricingTable();
      const dbPaths = await this.discoverDatabaseFiles();
      const aggregated = await this.ledger.aggregate({
        prices: rawPricing,
        accountId: 'all',
        environmentId: 'all',
        environments: this.onlineRemoteEnvironments,
        remoteSyncRevision: this.remoteSyncRevision,
        accounts: this.knownAccounts,
        liveFiles: dbPaths.map(path => basename(path)),
        now: Math.floor(Date.now() / 1000),
      });
      const healed = (aggregated as typeof aggregated & { healed_unpriced_count?: number }).healed_unpriced_count ?? 0;
      this.clearSummaryCache();
      this.snapshots.clear();
      if (healed > 0) {
        await this.getUsageSummary(true);
      }
      return healed;
    }

    await this.loadRateLocks();
    if (this.rateLocksUnavailable) return 0;
    if (this.largeLedger) {
      if (this.ledgerUnavailable || this.archivedUnavailable) return 0;
      const dbPaths = await this.discoverDatabaseFiles();
      const aggregated = await this.ledger.aggregate({
        prices: await this.getBillingPricingTable(),
        accountId: 'all',
        environmentId: 'all',
        environments: this.onlineRemoteEnvironments,
        remoteSyncRevision: this.remoteSyncRevision,
        accounts: this.knownAccounts,
        liveFiles: dbPaths.map(path => basename(path)),
        now: Math.floor(Date.now() / 1000),
      });
      const healed = (aggregated as typeof aggregated & { healed_unpriced_count?: number }).healed_unpriced_count ?? 0;
      this.clearSummaryCache();
      this.snapshots.clear();
      if (healed > 0) {
        await this.getUsageSummary(true);
      }
      return healed;
    }
    const unpricedKeys: string[] = [];
    const beforeValidLockedKeys = new Set<string>();
    for (const [key, value] of Object.entries(this.rateLocks)) {
      const ledgerEv = this.usageLedgerEvents.get(key);
      const cw = ledgerEv?.cache_write_tokens ?? 0;
      const lockedMissingCw = Boolean(
        cw > 0 &&
        value?.price &&
        (() => {
          const eff = resolveContextTierPricing(value.price, (ledgerEv?.input_tokens ?? 0) + (ledgerEv?.cached_tokens ?? 0) + cw);
          return !Number.isFinite(eff.cacheWrite) || eff.cacheWrite! < 0;
        })()
      );
      if (this.isUnpricedRateLock(value) || lockedMissingCw) {
        unpricedKeys.push(key);
      } else {
        beforeValidLockedKeys.add(key);
      }
    }
    for (const key of unpricedKeys) {
      delete this.rateLocks[key];
      this.pendingRemovedLockKeys.add(key);
    }
    if (unpricedKeys.length > 0) {
      this.rateLocksDirty = true;
    }
    this.clearSummaryCache();
    this.snapshots.clear();

    await this.getUsageSummary(true);
    let healedCount = 0;
    for (const [key, value] of Object.entries(this.rateLocks)) {
      if (!beforeValidLockedKeys.has(key) && !this.isUnpricedRateLock(value)) {
        healedCount++;
      }
    }
    return healedCount;
  }

  private discoveredStats = new Map<string, DiscoveredDbStat>();

  /**
   * 发现全部会话数据库；修改时间仅决定读取顺序，默认不截断统计范围。
   */
  async discoverDatabaseFiles(maxFiles = Number.POSITIVE_INFINITY): Promise<string[]> {
    const res = await discoverDatabaseFilesInDir(this.geminiDir, this.dataDirectoryNames, this.discoveredStats, maxFiles);
    this.discoveryErrors = res.errors;
    this.lastDiscoveredDatabaseCount = res.discoveredCount;
    return res.paths;
  }

  private scanContext(): UsageScanContext {
    return {
      discoveredStats: this.discoveredStats,
      fileCache: this.fileCache,
      setFileCacheEntry: (dbPath, entry) => this.setFileCacheEntry(dbPath, entry),
      markFileCacheDirty: () => { this.fileCacheDirty = true; },
      lookupObservedContext: (ts) => this.lookupObservedContext(ts),
      loadUsageLedger: () => this.loadUsageLedger(),
      upsertLedger: (event) => this.upsertLedger(event),
      getLedgerEvent: (eventKey) => this.usageLedgerEvents.get(eventKey),
      allowLedgerFlushedCacheHit: (fp) => Boolean(
        this.largeLedger &&
        !this.ledgerUnavailable &&
        this.largeLedgerBaselinePresent &&
        this.isLocalSourceFingerprintCommitted(fp)
      ),
    };
  }

  /**
   * 解析单数据库中的 Token 生成事件（按文件 mtimeMs、size 与 WAL 变动增量缓存；遇并发读写或新建初始化库自动退避重试）
   */
  async scanDatabaseEvents(dbPath: string, bypassCache = false, signal?: AbortSignal): Promise<{
    events: GenerationEvent[];
    generationsScanned: number;
    skippedLargeRecords: number;
    excludedForkedGenIndices?: number[];
    sourceReceipt?: LocalSourceReceipt;
    hasError?: boolean;
    error?: string;
    usedCached?: boolean;
    cacheHit?: boolean;
  }> {
    const res = await scanDatabaseEventsWithContext(this.scanContext(), dbPath, bypassCache, signal);
    this.recordExcludedForkedClones(dbPath, res.excludedForkedGenIndices);
    return res;
  }

  /** Privacy-preserving request rows: metrics only, no database paths or conversation content. */
  async getUsageEvents(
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
    signal?: AbortSignal
  ) {
    if (signal?.aborted) throw UsageStatsManager.createAbortError();
    if (period === 'custom' && !snapshotId && !customRange) {
      throw Error(bt('usage.err.custom_range_required', undefined, 'Custom date range is required'));
    }
    const inheritedCustomRange = period === 'custom' && !customRange && snapshotId
      ? (this.snapshots.get(snapshotId)?.ledger?.customRange ?? this.snapshots.get(snapshotId)?.summary.custom_range)
      : undefined;
    const resolvedCustomRange = period === 'custom' ? (customRange ?? inheritedCustomRange) : undefined;
    if (period === 'custom' && force && !resolvedCustomRange) {
      throw Error(bt('usage.err.custom_range_required', undefined, 'Custom date range is required'));
    }
    const accKey = accountId || 'all';
    const envKey = environmentId || 'all';
    const cacheKey = this.getSummaryCacheKey(accKey, envKey, resolvedCustomRange);
    if (!snapshotId || force) await this.getUsageSummary(force, accountId, environmentId, resolvedCustomRange, signal);
    let snapshot = (!force && snapshotId)
      ? this.snapshots.get(snapshotId)
      : this.snapshots.get(this.cachedSummariesByAccount.get(cacheKey)?.data.snapshot_id ?? '');
    if (!snapshotId && (!snapshot || snapshot.expires < Date.now())) {
      const refreshed = await this.getUsageSummary(true, accountId, environmentId, resolvedCustomRange, signal);
      snapshot = this.snapshots.get(refreshed.snapshot_id ?? '');
    }
    if (!snapshot || snapshot.expires<Date.now()) throw Error(bt('usage.err.snapshot_expired'));
    if (pin) snapshot.pins++;
    if (snapshot.pins > 0) snapshot.expires = Date.now()+600000;
    const effectiveCustomRange = period === 'custom'
      ? (resolvedCustomRange ?? snapshot.ledger?.customRange ?? snapshot.summary.custom_range)
      : undefined;
    if (period === 'custom' && !effectiveCustomRange) {
      throw Error(bt('usage.err.custom_range_required', undefined, 'Custom date range is required'));
    }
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
      const effectiveEnvironmentId = environmentId || snapshotEnvId;
      const targetEmail = snapshot.ledger.pinnedKnownAccounts !== undefined
        ? snapshot.ledger.pinnedKnownAccounts.find(account => account.id === effectiveAccountId)?.email
        : this.knownAccounts.find(account => account.id === effectiveAccountId)?.email;
      const effectiveSnapshot = (effectiveAccountId === snapshotAccountId && effectiveEnvironmentId === snapshotEnvId)
        ? snapshot.ledger
        : {
            ...snapshot.ledger,
            ...(effectiveAccountId !== snapshotAccountId ? { resolvedAccountEmail: undefined } : {}),
            accountId: effectiveAccountId,
            environmentId: effectiveEnvironmentId,
          };
      const cleanCursor = typeof cursor === 'string' && cursor.trim().length > 0 ? cursor.trim() : undefined;
      const page = await this.ledger.events({
        snapshot: effectiveSnapshot,
        period,
        query: query.slice(0, 200),
        offset: Math.max(0, Math.floor(offset) || 0),
        limit: Math.min(500, Math.max(1, Math.floor(limit) || 200)),
        ...(cleanCursor ? { cursor: cleanCursor } : {}),
        targetEmail,
        environmentId: effectiveEnvironmentId,
        ...(effectiveCustomRange ? { customRange: effectiveCustomRange } : {}),
      }, signal ? { signal } : undefined);
      return { ...page, generated_at: snapshot.summary.generated_at, snapshot_id: snapshot.summary.snapshot_id, availability: snapshot.summary.availability, scope: snapshot.summary.scan_scope_description };
    }
    const page = queryInMemoryUsageEventsPage({
      snapshot: snapshot as any,
      period,
      query,
      offset,
      limit,
      accountId,
      environmentId,
      customRange: effectiveCustomRange,
      cursor,
      knownAccounts: this.knownAccounts,
      memoryCursorKey: this.memoryCursorKey,
      resolvePricing: (pricingSource, model, timestampSeconds) =>
        this.resolvePricing(pricingSource, model, timestampSeconds),
      resolveCost: (event, price) => this.lockedCost(event, price),
    });
    if (this.rateLocksDirty) {
      this.rateLocksDirty = false;
      await this.saveRateLocks().catch(() => {});
    }
    return page;
  }

  releaseSnapshot(id: string) {
    const snapshot = this.snapshots.get(id);
    if (snapshot) { snapshot.pins = Math.max(0, snapshot.pins - 1); snapshot.expires = Date.now()+600000; }
    this.pruneSnapshots();
  }
  private pruneSnapshots() {
    const now = Date.now();
    const activeSummarySnapshotIds = new Set<string>();
    for (const entry of this.cachedSummariesByAccount.values()) {
      if (entry.expiresAt > now && entry.data.snapshot_id) {
        activeSummarySnapshotIds.add(entry.data.snapshot_id);
      }
    }
    const maxUnpinned = Math.max(16, MAX_CUSTOM_SUMMARY_CACHE_ENTRIES + 8);
    for (const [id, snapshot] of this.snapshots) {
      if (snapshot.expires < now) {
        this.snapshots.delete(id);
      } else if (snapshot.pins === 0 && !activeSummarySnapshotIds.has(id) && this.snapshots.size > maxUnpinned) {
        this.snapshots.delete(id);
      }
    }
  }

  private computeEventsDigest(events: readonly GenerationEvent[]): string {
    return computeUsageEventsDigest(events, this.rateLocks);
  }

  /**
   * 收集并聚合全量 Token 统计与 API 账单报告（带 30 秒内存 TTL 缓存与扫描基线解耦复用）
   */
  cancelRead() { this.scanAbort?.abort(new Error(bt('usage.err.read_cancelled'))); return !!this.scanAbort; }
  async getUsageSummary(forceRefresh = false, accountId?: string, environmentId?: string, customRange?: CustomDateRange, signal?: AbortSignal): Promise<TokenUsageSummary> {
    if (signal?.aborted) throw UsageStatsManager.createAbortError();
    while (this.pricingMutation) {
      await this.pricingMutation.catch(() => {});
      if (signal?.aborted) throw UsageStatsManager.createAbortError();
    }
    const accKey = accountId || 'all';
    const envKey = environmentId || 'all';
    const cacheKey = this.getSummaryCacheKey(accKey, envKey, customRange);
    const existing = this.inFlightByKey.get(cacheKey);
    if (existing) {
      if (!forceRefresh || existing.forced) {
        return UsageStatsManager.awaitSharedInFlight(existing, signal);
      }
      let pending = this.pendingForcedByKey.get(cacheKey);
      if (!pending) {
        const deferredController = new AbortController();
        const deferredPromise = existing.promise
          .catch(() => {})
          .then(() => {
            if (deferredController.signal.aborted) {
              throw UsageStatsManager.createAbortError();
            }
            return this.getUsageSummary(true, accountId, environmentId, customRange, deferredController.signal);
          })
          .finally(() => {
            if (this.pendingForcedByKey.get(cacheKey) === pending) {
              this.pendingForcedByKey.delete(cacheKey);
            }
          });
        void deferredPromise.catch(() => {});
        pending = { promise: deferredPromise, controller: deferredController, waiters: 0 };
        this.pendingForcedByKey.set(cacheKey, pending);
      }
      return UsageStatsManager.awaitSharedInFlight(pending, signal);
    }
    const controller = new AbortController();
    const work = this.collectUsage(forceRefresh, accountId, environmentId, customRange, controller.signal);
    const entry = { promise: work, forced: forceRefresh, controller, waiters: 0 };
    this.inFlightByKey.set(cacheKey, entry);
    void work.finally(() => {
      if (this.inFlightByKey.get(cacheKey) === entry) {
        this.inFlightByKey.delete(cacheKey);
      }
    }).catch(() => {});
    return UsageStatsManager.awaitSharedInFlight(entry, signal);
  }
  private async collectUsage(forceRefresh: boolean, accountId?: string, environmentId?: string, customRange?: CustomDateRange, requestSignal?: AbortSignal, reportIngestionOnly = false): Promise<TokenUsageSummary> {
    const currentMappingEpoch = getModelMappingEpoch();
    if (currentMappingEpoch !== this.lastScanMappingEpoch) {
      this.lastScanMappingEpoch = currentMappingEpoch;
      this.invalidateUnresolvedModelCache();
      this.clearSummaryCache();
      this.invalidateScanBaselines();
    }
    const accKey = accountId || 'all';
    const envKey = environmentId || 'all';
    const customKey = customRange ? formatCustomRangeCacheKey(customRange) : '';
    const cacheKey = this.getSummaryCacheKey(accKey, envKey, customRange);
    const nowMs = Date.now();
    const cachedByAcc = this.cachedSummariesByAccount.get(cacheKey);
    if (
      !forceRefresh &&
      cachedByAcc &&
      nowMs < cachedByAcc.expiresAt &&
      this.periodKey === this.calendarKey() &&
      cachedByAcc.data.failed_databases_count === 0 &&
      (cachedByAcc.data.remote_sync_revision ?? 0) === this.remoteSyncRevision
    ) {
      this.touchCustomSummaryCacheOrder(cacheKey);
      return cachedByAcc.data;
    }

    await this.loadPersistentFileCache();
    if (forceRefresh && this.ledgerUnavailable && !this.ledgerCorrupt) {
      this.ledgerUnavailable = false;
      for (const warning of this.storageWarnings) {
        if (/用量总账未能保存|Failed to save usage ledger/i.test(warning)) {
          this.storageWarnings.delete(warning);
        }
      }
    }

    const canReuseLargeScan = (tsMs: number): boolean => Boolean(
      !forceRefresh &&
      this.largeLedger &&
      this.largeLedgerBaselinePresent &&
      !this.ledgerUnavailable &&
      this.lastLargeLedgerScanMeta &&
      this.lastLargeLedgerScanMeta.failedDatabasesCount === 0 &&
      this.lastLargeLedgerScanMeta.skippedLargeRecords === 0 &&
      (tsMs - this.lastLargeLedgerScanAtMs) < 30_000
    );
    const canReuseSmallScan = (tsMs: number): boolean => Boolean(
      !forceRefresh &&
      !this.largeLedger &&
      !this.ledgerUnavailable &&
      !this.usageLedgerDirty &&
      this.lastSmallScanCache &&
      this.lastSmallScanCache.failedDatabasesCount === 0 &&
      this.lastSmallScanCache.skippedLargeRecords === 0 &&
      this.lastSmallScanCache.remoteSyncRevision === this.remoteSyncRevision &&
      this.lastSmallScanCache.mappingEpoch === currentMappingEpoch &&
      this.periodKey === this.calendarKey() &&
      (tsMs - this.lastSmallScanCache.scannedAtMs) < 30_000
    );

    // 若已有并发扫盘在进行，且当前并非需要覆盖的非强制强制冲突，等待该单飞扫盘结束再复用结果
    while (this.scanInFlight && (!forceRefresh || this.scanInFlight.forced)) {
      await this.scanInFlight.promise.catch(() => {});
      if (canReuseLargeScan(Date.now()) || canReuseSmallScan(Date.now())) break;
    }
    if (this.scanInFlight && forceRefresh && !this.scanInFlight.forced) {
      await this.scanInFlight.promise.catch(() => {});
    }

    const postWaitNowMs = Date.now();
    const reuseRecentLargeScan = canReuseLargeScan(postWaitNowMs);
    const reuseRecentSmallScan = !reuseRecentLargeScan && canReuseSmallScan(postWaitNowMs);

    let allEvents: GenerationEvent[] = [];
    let dbPaths: string[] = [];
    let liveFileNames: string[] = [];
    let archivedDbCount = 0;
    let archivedStampParts: string[] = [];
    let archivedStamp = '';
    let shouldFlushArchivedToLargeLedger = false;
    let generationsScanned = 0;
    let skippedLargeRecords = 0;
    let failedDatabasesCount = 0;
    let cachedDatabasesCount = 0;
    let diagnostics: NonNullable<TokenUsageSummary['database_diagnostics']> = [];
    let allCacheHits = false;
    let clearedMemoryDuringLargeScan = false;
    let reusedSmallScan = false;
    let liveEventsCount = 0;
    let precomputedEventsDigest: string | undefined;

    if (reuseRecentLargeScan) {
      const meta = this.lastLargeLedgerScanMeta!;
      liveFileNames = meta.liveFiles;
      archivedDbCount = meta.archivedDbCount;
      generationsScanned = meta.generationsScanned;
      skippedLargeRecords = meta.skippedLargeRecords;
      failedDatabasesCount = meta.failedDatabasesCount;
      diagnostics = meta.diagnostics;
      allCacheHits = true;
    } else if (reuseRecentSmallScan) {
      const snap = this.lastSmallScanCache!;
      allEvents = snap.allEvents;
      liveEventsCount = snap.liveEventsCount;
      dbPaths = snap.dbPaths;
      liveFileNames = snap.dbPaths.map(p => basename(p));
      archivedDbCount = snap.archivedDbCount;
      cachedDatabasesCount = snap.cachedDatabasesCount;
      generationsScanned = snap.generationsScanned;
      skippedLargeRecords = snap.skippedLargeRecords;
      failedDatabasesCount = snap.failedDatabasesCount;
      diagnostics = snap.diagnostics;
      allCacheHits = snap.allCacheHits;
      archivedStampParts = snap.archivedStampParts;
      if (snap.rateLocksRevision === this.rateLocksRevision && snap.pricingRevision === this.getPricingRevision()) {
        precomputedEventsDigest = snap.eventsDigest;
      }
      reusedSmallScan = true;
    } else {
      const abort = new AbortController();
      this.scanAbort = abort;
      const timer = setTimeout(() => abort.abort(new Error(bt('usage.err.read_timeout_budget'))), 30000);
      timer.unref();
      let releaseScan!: () => void;
      const scanGate = new Promise<void>(resolve => { releaseScan = resolve; });
      const scanEntry = { promise: scanGate, forced: forceRefresh };
      this.scanInFlight = scanEntry;
      try {
      const signal = abort.signal;
      if (forceRefresh || this.fileCache.size > 0 || this.largeLedger) {
        await this.refreshCommittedLocalSourceReceipts();
        await this.loadUsageLedger();
      }
      dbPaths = await this.discoverDatabaseFiles();
      liveFileNames = dbPaths.map(p => basename(p));
      failedDatabasesCount = this.discoveryErrors.length;
      diagnostics = [...this.discoveryErrors];
      const category = (message = '') => /取消|超过预算|整体预算|总账操作超时|bounded read budget|30-second total budget|cancel|timeout|aborted/i.test(message) ? bt('usage.diag.cancelled_or_budget') : /时间|timestamp/i.test(message) ? bt('usage.diag.incomplete_time') : /unable to open|permission|denied|not permitted/i.test(message) ? bt('usage.diag.cannot_open') : /no such table|no such column/i.test(message) ? bt('usage.diag.unsupported_schema') : /locked|busy/i.test(message) ? bt('usage.diag.db_busy') : /maxBuffer|stdout.*length|单批|batch budget|超出/i.test(message) ? bt('usage.diag.batch_budget') : /malformed|not a database/i.test(message) ? bt('usage.diag.corrupt_format') : bt('usage.diag.incomplete');

      let nextDatabase=0;
      allCacheHits = dbPaths.length > 0;
      let flushGate: Promise<void> = Promise.resolve();
      const runBatchFlush = (fn: () => Promise<void>): Promise<void> => {
        const next = flushGate.catch(() => {}).then(fn);
        flushGate = next;
        return next;
      };
      await Promise.all(Array.from({length:Math.min(8,dbPaths.length)},async()=>{
      while(nextDatabase<dbPaths.length) {
        if(signal.aborted){allCacheHits=false;break;}
        const p=dbPaths[nextDatabase++]!;
        // forceRefresh 绕过内存摘要 TTL 并重新读取目录与全部 .db/.db-wal 物理 stat；
        // 对物理指纹完全一致且无错误的历史静态库直接命中 fileCache，消除全盘冷重扫引发的 30s 超时。
        const cachedEntry = this.fileCache.get(p);
        const bypassFileCache = Boolean(
          cachedEntry && (
            !isFileCacheEntryReusable(cachedEntry) ||
            (forceRefresh && (cachedEntry.skippedLargeRecords ?? 0) > 0)
          )
        );
        const res = await this.scanDatabaseEvents(p, bypassFileCache, signal);
        this.recordExcludedForkedClones(p, res.excludedForkedGenIndices);
        if (!res.cacheHit) allCacheHits = false;
        const sourceCommitted = Boolean(
          res.sourceReceipt &&
          this.isLocalSourceFingerprintCommitted({
            sourceId: res.sourceReceipt.source_id,
            mtimeMs: res.sourceReceipt.mtime_ms,
            size: res.sourceReceipt.size,
            walMtimeMs: res.sourceReceipt.wal_mtime_ms,
            walSize: res.sourceReceipt.wal_size,
            projectionVersion: res.sourceReceipt.projection_version,
          })
        );
        if (this.largeLedger && !this.ledgerUnavailable) {
          if (!sourceCommitted) {
            for (const event of res.events) this.upsertLedger(event);
            if (!res.hasError && res.skippedLargeRecords === 0 && res.sourceReceipt) {
              this.pendingLocalSourceReceipts.set(res.sourceReceipt.source_id, res.sourceReceipt);
              this.usageLedgerDirty = true;
            }
          }
          if (this.pendingLedgerEvents.size >= 10_000) {
            await runBatchFlush(async () => {
              if (this.pendingLedgerEvents.size < 10_000 || this.ledgerUnavailable) return;
              await this.saveUsageLedger();
              if (!this.ledgerUnavailable) {
                this.clearLedgerEventsMap();
                clearedMemoryDuringLargeScan = true;
              }
            });
          }
        } else {
          for (const ev of res.events) allEvents.push(ev);
          if (!res.hasError && res.skippedLargeRecords === 0 && res.sourceReceipt && !sourceCommitted) {
            this.pendingLocalSourceReceipts.set(res.sourceReceipt.source_id, res.sourceReceipt);
            this.usageLedgerDirty = true;
          }
          if (allEvents.length > 50_000 && !this.ledgerUnavailable) {
            await runBatchFlush(async () => {
              if (allEvents.length <= 50_000 || this.ledgerUnavailable) return;
              await this.loadUsageLedger();
              if (!this.ledgerUnavailable) {
                this.largeLedger = true;
                const batch = allEvents.splice(0, allEvents.length);
                for (const event of batch) this.upsertLedger(event);
                await this.saveUsageLedger();
                if (this.ledgerUnavailable) {
                  for (const ev of batch) {
                    if (!ev.event_key || !this.pendingLedgerEvents.has(ev.event_key)) allEvents.push(ev);
                  }
                } else {
                  this.clearLedgerEventsMap();
                  clearedMemoryDuringLargeScan = true;
                }
              }
            });
          }
        }
        generationsScanned += res.generationsScanned;
        skippedLargeRecords += res.skippedLargeRecords;
        if (res.hasError) failedDatabasesCount++;
        if (res.usedCached) cachedDatabasesCount++;
        const cached = this.fileCache.get(p);
        diagnostics.push({ id: createHash('sha256').update(p).digest('hex').slice(0,10),
          state: res.hasError ? (res.events.length ? 'cached_or_partial' : 'failed') : 'read',
          category: res.hasError ? category(res.error) : bt('usage.diag.read'), lastSuccessAt: cached?.lastSuccessAt });
      }
      }));
      await flushGate.catch(() => {});
      if (this.ledgerUnavailable && this.pendingLedgerEvents.size > 0) {
        for (const ev of this.pendingLedgerEvents.values()) allEvents.push(ev);
      }

      for(const path of dbPaths.slice(nextDatabase)) {
        allCacheHits = false;
        const cached=this.fileCache.get(path);failedDatabasesCount++;
        if(cached){for (const ev of cached.events) allEvents.push(ev);cachedDatabasesCount++;generationsScanned+=cached.generationsScanned;skippedLargeRecords+=cached.skippedLargeRecords;}
        diagnostics.push({id:createHash('sha256').update(path).digest('hex').slice(0,10),state:cached?'cached_or_partial':'failed',category:bt('usage.diag.cancelled_or_budget'),lastSuccessAt:cached?.lastSuccessAt});
      }

      await this.loadArchivedEvents();
      await this.loadUsageLedger();
      await this.purgePendingForkedClones();

      if (this.archivedByDb.size > 0) {
        const allowedDirs = new Set<string>(this.dataDirectoryNames);
        const liveDbKeys = new Set(dbPaths.map(p => this.normalizeArchivedDbKey(p).key));
        const activeArchEntries: Array<[string, { archivedAt: string; generationsScanned: number; skippedLargeRecords: number; events: GenerationEvent[] }]> = [];
        for (const [archKey, archEntry] of this.archivedByDb.entries()) {
          const slashIdx = archKey.indexOf('/');
          const dirName = slashIdx > 0 ? archKey.slice(0, slashIdx) : 'antigravity';
          if (!allowedDirs.has(dirName) || liveDbKeys.has(archKey)) continue;
          archivedDbCount++;
          generationsScanned += archEntry.generationsScanned;
          skippedLargeRecords += archEntry.skippedLargeRecords;
          archivedStampParts.push(`${archKey}:${archEntry.events.length}:${archEntry.archivedAt}`);
          activeArchEntries.push([archKey, archEntry]);
        }
        archivedStamp = archivedStampParts.join(';');
        const skipLargeArchivedPush = Boolean(
          this.largeLedger &&
          !this.ledgerUnavailable &&
          this.largeLedgerBaselinePresent &&
          archivedStamp.length > 0 &&
          archivedStamp === this.archivedLedgerFlushedStamp
        );
        if (!skipLargeArchivedPush) {
          shouldFlushArchivedToLargeLedger = Boolean(this.largeLedger && !this.ledgerUnavailable && archivedStamp.length > 0);
          const seenEventKeys = new Set<string>();
          for (const ev of allEvents) {
            if (ev.event_key) seenEventKeys.add(ev.event_key);
          }
          for (const [, archEntry] of activeArchEntries) {
            for (const ev of archEntry.events) {
              if (ev.event_key) {
                if (seenEventKeys.has(ev.event_key)) continue;
                seenEventKeys.add(ev.event_key);
              }
              allEvents.push(ev);
            }
          }
        }
        if (dbPaths.length === 0 && archivedDbCount > 0 && failedDatabasesCount === 0) {
          allCacheHits = true;
        }
      }

      // 大账本模式下在释放 scanInFlight 前完成增量入库与基线快照更新，使并发筛选请求立刻复用本次扫描结果
      if (this.largeLedger && !this.ledgerUnavailable) {
        for (const event of allEvents) this.upsertLedger(event);
        await this.saveUsageLedger();
        if (!this.ledgerUnavailable) {
          this.largeLedgerBaselinePresent = true;
          this.compactFileCacheForLargeLedger();
          if (shouldFlushArchivedToLargeLedger && archivedStamp) {
            this.archivedLedgerFlushedStamp = archivedStamp;
          }
          this.lastLargeLedgerScanAtMs = Date.now();
          this.lastLargeLedgerScanMeta = {
            dbPathsCount: dbPaths.length,
            archivedDbCount,
            generationsScanned,
            skippedLargeRecords,
            failedDatabasesCount,
            diagnostics,
            liveFiles: liveFileNames,
            lastDiscoveredDatabaseCount: this.lastDiscoveredDatabaseCount || dbPaths.length,
          };
        }
        void this.savePersistentFileCache();
      }
      } finally {
        clearTimeout(timer);
        if (this.scanAbort === abort) this.scanAbort = undefined;
        if (this.scanInFlight === scanEntry) this.scanInFlight = undefined;
        releaseScan();
      }
    }
    if (this.autoRemotePricingSync && !this.isAutoPricingNetworkDisabled() && Date.now() >= this.nextAutoSyncAt) {
      if (this.onAutoPricingSyncDueHook) {
        this.onAutoPricingSyncDueHook();
      } else {
        void this.syncRemotePricing(undefined, false).catch(() => {});
      }
    }
    const runLargeLedgerAggregate = async (): Promise<TokenUsageSummary | null> => {
      if (!reuseRecentLargeScan && !this.lastLargeLedgerScanMeta) {
        void this.savePersistentFileCache();
        for (const event of allEvents) this.upsertLedger(event);
        await this.saveUsageLedger();
        if (this.ledgerUnavailable) {
          const existingKeys = new Set(allEvents.map(ev => ev.event_key).filter(Boolean));
          for (const ev of this.pendingLedgerEvents.values()) {
            if (!ev.event_key || !existingKeys.has(ev.event_key)) allEvents.push(ev);
          }
          return null;
        }
        if (shouldFlushArchivedToLargeLedger && archivedStamp) {
          this.archivedLedgerFlushedStamp = archivedStamp;
        }
        this.lastLargeLedgerScanAtMs = Date.now();
        this.lastLargeLedgerScanMeta = {
          dbPathsCount: dbPaths.length,
          archivedDbCount,
          generationsScanned,
          skippedLargeRecords,
          failedDatabasesCount,
          diagnostics,
          liveFiles: liveFileNames,
          lastDiscoveredDatabaseCount: this.lastDiscoveredDatabaseCount || dbPaths.length,
        };
      }
      if (this.ledgerUnavailable) {
        const existingKeys = new Set(allEvents.map(ev => ev.event_key).filter(Boolean));
        for (const ev of this.pendingLedgerEvents.values()) {
          if (!ev.event_key || !existingKeys.has(ev.event_key)) allEvents.push(ev);
        }
        return null;
      }
      const rawPricing = await this.getBillingPricingTable();
      if (this.rateLocksUnavailable && !this.pricingWarnings.some(w => /费率账本|rate ledger/i.test(w))) this.pricingWarnings.push(bt('usage.warn.rate_ledger_unreadable_no_reprice'));
      const revision = await this.ledger.version();
      const nowSecForLarge = Math.floor(Date.now() / 1000);
      const pricingWindowSig = computeActivePricingWindowSignature(rawPricing, nowSecForLarge);
      const aggregateKey = this.buildLargeLedgerAggregationKey(
        revision,
        pricingWindowSig,
        rawPricing,
        accKey,
        envKey,
        skippedLargeRecords,
        customKey,
        liveFileNames
      );
      const prior = this.cachedSummariesByAccount.get(cacheKey)?.data;
      const existingSnapshot = prior?.snapshot_id ? this.snapshots.get(prior.snapshot_id) : undefined;
      const effectiveDbCount = reuseRecentLargeScan ? this.lastLargeLedgerScanMeta!.dbPathsCount : dbPaths.length;
      const effectiveDiscoveredBase = reuseRecentLargeScan ? this.lastLargeLedgerScanMeta!.lastDiscoveredDatabaseCount : (this.lastDiscoveredDatabaseCount || dbPaths.length);
      const totalScanned = effectiveDbCount + archivedDbCount;
      const totalDiscovered = effectiveDiscoveredBase + archivedDbCount;
      if (prior && existingSnapshot?.ledger && this.lastAggregationKeysByAccount.get(cacheKey) === aggregateKey && await this.ledger.renew(existingSnapshot.ledger)) {
        const reusedWarnings = [...this.pricingWarnings, ...this.storageWarnings];
        const availability = failedDatabasesCount > 0 || skippedLargeRecords > 0 || this.storageWarnings.size > 0 || prior.unknown_time_records || prior.historical_amount_receipts?.unmatchedCount ? 'partial' : 'complete';
        const hasReadError = this.ledgerCorrupt || this.archivedUnavailable || failedDatabasesCount > 0 || skippedLargeRecords > 0 || (prior.unknown_time_records ?? 0) > 0;
        const reused: TokenUsageSummary = { ...prior, availability, has_error: hasReadError, hasError: hasReadError,
          databases_scanned: totalScanned, databases_discovered: totalDiscovered,
          generations_scanned: generationsScanned, skipped_large_records: skippedLargeRecords,
          failed_databases_count: failedDatabasesCount, database_diagnostics: diagnostics, last_attempt_at: Math.floor(Date.now() / 1000),
          pricing_warnings: reusedWarnings, pricing_warning_codes: buildPricingWarningCodes(reusedWarnings) };
        existingSnapshot.expires = Date.now() + 600000;
        existingSnapshot.summary = reused;
        this.setSummaryCacheEntry(cacheKey, reused, Date.now() + (failedDatabasesCount > 0 ? 2000 : 30000), customRange);
        return reused;
      }
      const aggregated = await this.ledger.aggregate({
        prices: rawPricing,
        accountId,
        environmentId: envKey,
        environments: this.onlineRemoteEnvironments,
        remoteSyncRevision: this.remoteSyncRevision,
        accounts: this.knownAccounts,
        liveFiles: liveFileNames,
        now: Math.floor(Date.now() / 1000),
        ...(customRange ? { customRange } : {}),
      }, requestSignal ? { signal: requestSignal } : undefined);
      const largeStorageWarnings = new Set(this.storageWarnings);
      if (aggregated.ledger_review_records) largeStorageWarnings.add(bt('usage.warn.ledger_review_needed'));
      const largeWarnings = [...this.pricingWarnings, ...largeStorageWarnings];
      const availability = failedDatabasesCount > 0 || skippedLargeRecords > 0 || largeStorageWarnings.size > 0 || aggregated.unknown_time_records || aggregated.historical_amount_receipts?.unmatchedCount ? 'partial' : 'complete';
      const hasReadError = this.ledgerCorrupt || this.archivedUnavailable || failedDatabasesCount > 0 || skippedLargeRecords > 0 || (aggregated.unknown_time_records ?? 0) > 0;
      const aggPublic: typeof aggregated & { healed_unpriced_count?: number } = { ...aggregated };
      delete aggPublic.healed_unpriced_count;
      const result: TokenUsageSummary = { ...aggPublic, availability, has_error: hasReadError, hasError: hasReadError,
        priced_models: aggregated.all_time.priced_models, unpriced_models: aggregated.all_time.unpriced_models,
        databases_scanned: totalScanned, databases_discovered: totalDiscovered,
        generations_scanned: generationsScanned, skipped_large_records: skippedLargeRecords, failed_databases_count: failedDatabasesCount,
        database_diagnostics: diagnostics, scan_scope_description: bt('usage.scope.indexed_ledger'),
        pricing_warnings: largeWarnings, pricing_warning_codes: buildPricingWarningCodes(largeWarnings) };
      const id = result.snapshot_id!;
      const previous = this.snapshots.get(id);
      if (previous) result.generated_at = previous.summary.generated_at;
      const effectiveLedgerSnapshot = previous?.ledger ?? aggregated.ledger_snapshot;
      this.snapshots.set(id, { summary: result, ledger: effectiveLedgerSnapshot, events: [], prices: {}, rawPricing,
        expires: Date.now() + 600000, pins: previous?.pins ?? 0 });
      const ledgerVersion = JSON.stringify([effectiveLedgerSnapshot.revision, effectiveLedgerSnapshot.rateRevision]);
      const postPricingWindowSig = computeActivePricingWindowSignature(rawPricing, Math.floor(Date.now() / 1000));
      this.lastAggregationKeysByAccount.set(
        cacheKey,
        this.buildLargeLedgerAggregationKey(
          ledgerVersion,
          postPricingWindowSig,
          rawPricing,
          accKey,
          envKey,
          skippedLargeRecords,
          customKey,
          liveFileNames
        )
      );
      await this.syncLoadedLedgerWatermarks();
      this.setSummaryCacheEntry(cacheKey, result, Date.now() + (failedDatabasesCount > 0 ? 2000 : 30000), customRange);
      this.periodKey = this.calendarKey();
      this.clearLedgerEventsMap();
      this.pruneSnapshots();
      return result;
    };
    if (this.largeLedger && !this.ledgerUnavailable) {
      if (reportIngestionOnly) {
        await this.syncLoadedLedgerWatermarks();
        this.clearLedgerEventsMap();
        const prior = this.cachedSummariesByAccount.get(cacheKey)?.data;
        const effectiveDbCount = reuseRecentLargeScan ? this.lastLargeLedgerScanMeta!.dbPathsCount : dbPaths.length;
        const effectiveDiscoveredBase = reuseRecentLargeScan
          ? this.lastLargeLedgerScanMeta!.lastDiscoveredDatabaseCount
          : (this.lastDiscoveredDatabaseCount || dbPaths.length);
        const totalScanned = effectiveDbCount + archivedDbCount;
        const totalDiscovered = effectiveDiscoveredBase + archivedDbCount;
        const allWarnings = [...this.pricingWarnings, ...this.storageWarnings];
        const isDegraded =
          failedDatabasesCount > 0 ||
          skippedLargeRecords > 0 ||
          totalDiscovered > totalScanned ||
          this.ledgerUnavailable ||
          this.ledgerCorrupt ||
          this.archivedUnavailable ||
          this.storageWarnings.size > 0;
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
      const largeResult = await runLargeLedgerAggregate();
      if (largeResult) return largeResult;
    }

    if (!reusedSmallScan) {
      liveEventsCount = allEvents.length;

      for (const event of allEvents) this.upsertLedger(event);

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
      for (const ledgerEv of this.usageLedgerEvents.values()) addCurrentLegacyRef(ledgerEv);
      const liveSourceFiles = new Set(dbPaths.map(path => basename(path)));
      const representedFiles = new Set([...dbPaths.map(path => basename(path)), ...[...this.archivedByDb.keys()].map(path => basename(path))]);
      const mergedLedgerDbs = new Set<string>();
      for (const [evKey, ledgerEv] of this.usageLedgerEvents.entries()) {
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
          this.storageWarnings.add(bt('usage.warn.ledger_missing_source_id'));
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

    const existingAccCache = this.cachedSummariesByAccount.get(cacheKey);
    const calNowKey = this.calendarKey();
    const incompleteLargeFallback = clearedMemoryDuringLargeScan && this.ledgerUnavailable;
    if ((incompleteLargeFallback || ((allEvents.length === 0 || (dbPaths.length > 0 && cachedDatabasesCount === dbPaths.length)) && failedDatabasesCount > 0)) && existingAccCache?.data && this.periodKey === calNowKey) {
      if (existingAccCache.data.snapshot_id && this.snapshots.has(existingAccCache.data.snapshot_id)) {
        this.snapshots.get(existingAccCache.data.snapshot_id)!.expires = Date.now() + 600000;
      }
      const fallbackWarnings = [...new Set([...(existingAccCache.data.pricing_warnings ?? []), ...this.pricingWarnings, ...this.storageWarnings])];
      return {
        ...existingAccCache.data,
        failed_databases_count: failedDatabasesCount,
        has_error: true,
        hasError: true, availability: 'cached', database_diagnostics: diagnostics, last_attempt_at: Math.floor(Date.now()/1000),
        pricing_warnings: fallbackWarnings,
        pricing_warning_codes: buildPricingWarningCodes(fallbackWarnings),
      };
    }

    if (!reusedSmallScan) {
      void this.savePersistentFileCache();
      if (this.usageLedgerDirty) {
        await this.saveUsageLedger();
      }
    }
    const rawPricing = await this.getBillingPricingTable();
    await this.loadRateLocks();
    if (this.largeLedger && !this.ledgerUnavailable) {
      if (reportIngestionOnly) {
        await this.syncLoadedLedgerWatermarks();
        this.clearLedgerEventsMap();
        const prior = this.cachedSummariesByAccount.get(cacheKey)?.data;
        const effectiveDbCount = reuseRecentLargeScan ? this.lastLargeLedgerScanMeta!.dbPathsCount : dbPaths.length;
        const effectiveDiscoveredBase = reuseRecentLargeScan
          ? this.lastLargeLedgerScanMeta!.lastDiscoveredDatabaseCount
          : (this.lastDiscoveredDatabaseCount || dbPaths.length);
        const totalScanned = effectiveDbCount + archivedDbCount;
        const totalDiscovered = effectiveDiscoveredBase + archivedDbCount;
        const allWarnings = [...this.pricingWarnings, ...this.storageWarnings];
        const isDegraded =
          failedDatabasesCount > 0 ||
          skippedLargeRecords > 0 ||
          totalDiscovered > totalScanned ||
          this.ledgerUnavailable ||
          this.ledgerCorrupt ||
          this.archivedUnavailable ||
          this.storageWarnings.size > 0;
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
      const largeResult = await runLargeLedgerAggregate();
      if (largeResult) return largeResult;
    }
    if (this.rateLocksUnavailable && !this.pricingWarnings.some(w => /费率账本|rate ledger/i.test(w))) this.pricingWarnings.push(bt('usage.warn.rate_ledger_unreadable_no_reprice'));
    if (!this.syncReceiptsCache && !this.ledgerUnavailable) {
      await this.getSyncReceipts();
    }
    const receiptSyncTimes = new Map<string, number>();
    if (this.syncReceiptsCache) {
      for (const rec of Object.values(this.syncReceiptsCache)) {
        if (rec?.environment_id && Number(rec.committed_at) > 0) {
          const prevTs = receiptSyncTimes.get(rec.environment_id) ?? 0;
          if (rec.committed_at > prevTs) receiptSyncTimes.set(rec.environment_id, rec.committed_at);
        }
      }
    }
    const now = Math.floor(Date.now() / 1000);
    const pricing = this.resolvePricingTableFromRaw(rawPricing, now);
    const pricingWindowSig = computeActivePricingWindowSignature(rawPricing, now);
    const calKey = this.calendarKey();
    const knownAccountsSig = this.knownAccounts.map(a => `${a.id}:${a.email || ''}:${a.name || ''}`).join(',');
    const aggKey = allCacheHits && failedDatabasesCount === 0
      ? `${cacheKey}|rev:${this.remoteSyncRevision}|envs:${this.onlineRemoteEnvSig}|accs:${knownAccountsSig}|${calKey}|pw:${pricingWindowSig}|${this.lastDiscoveredDatabaseCount}|${dbPaths.map(p => { const c = this.fileCache.get(p); return c ? `${p}:${c.mtimeMs}:${c.size}:${c.walMtimeMs}:${c.walSize}:${c.hasError ? 1 : 0}:${c.skippedLargeRecords}:${c.projectionVersion ?? 0}` : p; }).join(';')}|arch:${archivedStampParts.join(';')}|${JSON.stringify(rawPricing)}|${this.pricingWarnings.join(',')}`
      : '';
    const cachedByAccEntry = this.cachedSummariesByAccount.get(cacheKey);
    if (
      aggKey &&
      aggKey === this.lastAggregationKeysByAccount.get(cacheKey) &&
      cachedByAccEntry?.data &&
      !this.isSummaryLiveScanDegraded(cachedByAccEntry.data) &&
      this.periodKey === calKey
    ) {
      const reusedWarnings = [...this.pricingWarnings, ...this.storageWarnings];
      const reused: TokenUsageSummary = {
        ...cachedByAccEntry.data,
        database_diagnostics: diagnostics,
        last_attempt_at: now,
        pricing_warnings: reusedWarnings,
        pricing_warning_codes: buildPricingWarningCodes(reusedWarnings),
      };
      this.setSummaryCacheEntry(cacheKey, reused, Date.now() + 30_000, customRange);
      if (reused.snapshot_id && this.snapshots.has(reused.snapshot_id)) {
        this.snapshots.get(reused.snapshot_id)!.expires = Date.now() + 600000;
      }
      this.pruneSnapshots();
      return reused;
    }

    // 汇总可用的账号列表 (available_accounts)
    // 规则：首项恒为“全部账号”，后续依次排列所有真实登录/保存过的具体账号（以邮箱呈现），杜绝“个人账号”或“企业 Vertex AI”等虚构分类
    const accountMap = new Map<string, AvailableAccountUsageOption>();
    accountMap.set('all', { id: 'all', label: bt('usage.all_accounts'), type: 'all', total_tokens: 0, request_count: 0 });

    // 1. 先用 knownAccounts 预填充真实账号（保持用户在账号面板中看到的一致顺序）
    for (const acc of this.knownAccounts) {
      const key = acc.id || acc.email;
      if (!key) continue;
      if (!accountMap.has(key)) {
        accountMap.set(key, {
          id: key,
          label: acc.email || acc.name || key,
          email: acc.email,
          name: acc.name,
          type: 'account',
          total_tokens: 0,
          request_count: 0,
        });
      }
    }

    // 2. 若当前上下文账号不在 map 中，也追加
    if (this.currentAccountContext?.id || this.currentAccountContext?.email) {
      const curId = this.currentAccountContext.id || this.currentAccountContext.email!;
      const curEmail = this.currentAccountContext.email;
      let alreadyExists = false;
      for (const [k, opt] of accountMap.entries()) {
        if (k === 'all') continue;
        if (k === curId || (curEmail && opt.email && opt.email.toLowerCase() === curEmail.toLowerCase())) {
          alreadyExists = true;
          break;
        }
      }
      if (!alreadyExists) {
        accountMap.set(curId, {
          id: curId,
          label: curEmail || curId,
          email: curEmail,
          type: 'account',
          total_tokens: 0,
          request_count: 0,
        });
      }
    }

    // 3. 单遍统计各账号与全部账号的 token / request / 未归属量与凭据键集合
    // P0-A: 与 SQLite D02 严格对齐：显式非空 account_id 优先，仅当 account_id 为空且邮箱不跨多 ID 冲突时才按邮箱归户。
    const conflictingEmails = collectConflictingEmailsFromEvents(allEvents, this.knownAccounts);
    const emailToAccountKey = new Map<string, string>();
    for (const [k, opt] of accountMap.entries()) {
      if (k !== 'all' && opt.email) {
        const em = opt.email.toLowerCase();
        if (!conflictingEmails.has(em) && !emailToAccountKey.has(em)) {
          emailToAccountKey.set(em, k);
        }
      }
    }
    let unattributedRequests = 0;
    let unattributedTokens = 0;
    const knownReceiptKeys = new Set<string>();
    const allOpt = accountMap.get('all')!;
    for (const ev of allEvents) {
      if (ev.event_key) knownReceiptKeys.add(ev.event_key);
      if (ev.legacy_event_key) knownReceiptKeys.add(ev.legacy_event_key);
      allOpt.total_tokens = (allOpt.total_tokens ?? 0) + ev.total_tokens;
      allOpt.request_count = (allOpt.request_count ?? 0) + 1;

      if (!ev.account_id && !ev.account_email) {
        unattributedRequests++;
        unattributedTokens += ev.total_tokens;
        continue;
      }

      const evAccId = typeof ev.account_id === 'string' ? ev.account_id.trim() : '';
      const evEmailLower = typeof ev.account_email === 'string' ? ev.account_email.trim().toLowerCase() : '';
      let targetKey: string | null = null;
      if (evAccId) {
        targetKey = accountMap.has(evAccId) ? evAccId : null;
      } else if (evEmailLower && !conflictingEmails.has(evEmailLower)) {
        targetKey = emailToAccountKey.get(evEmailLower) ?? null;
      }

      if (!targetKey) {
        // 未在保存列表中的历史有效账号，追加在末尾
        const newKey = evAccId || ev.account_email!;
        const label = ev.account_email || evAccId;
        if (!accountMap.has(newKey)) {
          accountMap.set(newKey, {
            id: newKey,
            label,
            email: ev.account_email,
            type: 'account',
            total_tokens: 0,
            request_count: 0,
          });
        }
        if (evEmailLower && !conflictingEmails.has(evEmailLower) && !emailToAccountKey.has(evEmailLower)) {
          emailToAccountKey.set(evEmailLower, newKey);
        }
        targetKey = newKey;
      }

      const item = accountMap.get(targetKey)!;
      item.total_tokens = (item.total_tokens ?? 0) + ev.total_tokens;
      item.request_count = (item.request_count ?? 0) + 1;
    }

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
      const targetOpt = accountMap.get(accountId) || this.knownAccounts.find(a => a.id === accountId || (isEmailForm && a.email && a.email.toLowerCase() === accountId.toLowerCase()));
      const rawEmail = targetOpt?.email?.toLowerCase() || (isEmailForm ? accountId.toLowerCase() : '');
      const effectiveTargetEmail = !isEmailForm && rawEmail && conflictingEmails.has(rawEmail) ? '' : rawEmail;
      effectiveEvents = allEvents.filter(ev =>
        matchesUsageAccountFilter(
          ev.account_id,
          typeof ev.account_email === 'string' ? ev.account_email.trim().toLowerCase() : '',
          accountId,
          effectiveTargetEmail,
        )
      );
    }

    const rateLocksRevBeforeReport = this.rateLocksRevision;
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
      environments: this.onlineRemoteEnvironments,
      remoteSyncRevision: this.remoteSyncRevision,
      receiptSyncTimes,
      now,
      rawPricing,
      pricing,
      calKey,
      rateLocks: this.rateLocks,
      resolvePricing: (table, modelName, ts) => this.resolvePricing(table, modelName, ts),
      lockedCost: (ev, price) => this.lockedCost(ev, price),
      dbPathsCount: dbPaths.length,
      archivedDbCount,
      lastDiscoveredDatabaseCount: reusedSmallScan
        ? (this.lastSmallScanCache?.lastDiscoveredDatabaseCount ?? this.lastDiscoveredDatabaseCount)
        : this.lastDiscoveredDatabaseCount,
      cachedDatabasesCount,
      liveEventsCount,
      generationsScanned,
      skippedLargeRecords,
      failedDatabasesCount,
      diagnostics,
      ledgerCorrupt: this.ledgerCorrupt,
      archivedUnavailable: this.archivedUnavailable,
      storageWarnings: this.storageWarnings,
      pricingWarnings: this.pricingWarnings,
      ...(customRange ? { customRange } : {}),
      ...(precomputedEventsDigest && this.rateLocksRevision === rateLocksRevBeforeReport ? { precomputedEventsDigest } : {}),
    });


    if (incompleteLargeFallback) {
      summary.availability = 'unavailable';
      summary.has_error = true;
      summary.hasError = true;
    }

    if (this.rateLocksDirty && !incompleteLargeFallback) {
      // Commit before exposing a new summary: never report an unlocked historical amount.
      await this.saveRateLocks();
      this.rateLocksDirty = false;
    }
    this.periodKey=calKey;
    if (
      !incompleteLargeFallback &&
      !this.largeLedger &&
      !this.ledgerUnavailable &&
      failedDatabasesCount === 0 &&
      skippedLargeRecords === 0
    ) {
      if (
        !reusedSmallScan ||
        !this.lastSmallScanCache ||
        this.lastSmallScanCache.rateLocksRevision !== this.rateLocksRevision ||
        this.lastSmallScanCache.pricingRevision !== this.getPricingRevision()
      ) {
        const freshDigest = this.computeEventsDigest(allEvents);
        this.lastSmallScanCache = {
          scannedAtMs: reusedSmallScan && this.lastSmallScanCache ? this.lastSmallScanCache.scannedAtMs : Date.now(),
          allEvents,
          liveEventsCount,
          dbPaths,
          archivedDbCount,
          lastDiscoveredDatabaseCount: reusedSmallScan && this.lastSmallScanCache
            ? this.lastSmallScanCache.lastDiscoveredDatabaseCount
            : (this.lastDiscoveredDatabaseCount || dbPaths.length),
          cachedDatabasesCount,
          generationsScanned,
          skippedLargeRecords,
          failedDatabasesCount,
          diagnostics,
          allCacheHits,
          archivedStampParts,
          remoteSyncRevision: this.remoteSyncRevision,
          mappingEpoch: currentMappingEpoch,
          eventsDigest: freshDigest,
          rateLocksRevision: this.rateLocksRevision,
          pricingRevision: this.getPricingRevision(),
        };
      }
    }
    if (aggKey && !incompleteLargeFallback && !this.isSummaryLiveScanDegraded(summary)) {
      this.lastAggregationKeysByAccount.set(cacheKey, aggKey);
    } else {
      this.lastAggregationKeysByAccount.delete(cacheKey);
    }
    this.setSummaryCacheEntry(cacheKey, summary, Date.now() + ((failedDatabasesCount > 0 || incompleteLargeFallback) ? 2000 : 30000), customRange);
    if (!this.snapshots.has(summary.snapshot_id!)) {
      this.snapshots.set(summary.snapshot_id!, { events: allEvents, prices: pricing, rawPricing, summary, expires: Date.now()+600000, pins: 0 });
    } else {
      const existing = this.snapshots.get(summary.snapshot_id!)!;
      summary.generated_at = existing.summary.generated_at;
      existing.summary = summary;
      existing.events = allEvents;
      existing.prices = pricing;
      existing.rawPricing = rawPricing;
      existing.expires = Date.now()+600000;
    }
    this.pruneSnapshots();
    return summary;
  }

  /**
   * 静默记录单次实时配额周期快照至本地 SQLite (`quota_cycle_snapshots`)。
   * 仅被动消费已有新鲜 live 配额观测，带内存去重节流且异常静默隔离，绝不影响主流程。
   */
  async recordQuotaCycleObservation(
    input: QuotaCycleObservationInput,
  ): Promise<{ recorded: number; skipped: number }> {
    if (this.ledgerCorrupt) return { recorded: 0, skipped: 0 };
    let candidates: QuotaCycleSnapshotInput[];
    try {
      candidates = extractQuotaCycleSnapshots(input);
    } catch {
      return { recorded: 0, skipped: 0 };
    }
    if (candidates.length === 0) return { recorded: 0, skipped: 0 };

    const nowMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) && input.nowMs > 0
      ? input.nowMs
      : Date.now();
    const HEARTBEAT_MS = 10 * 60_000;
    const toPersist: QuotaCycleSnapshotInput[] = [];
    type DedupEntry = {
      minRemainingPct: number;
      latestRemainingPct: number;
      subscriptionTier: string;
      accountId: string;
      lastPersistedAtMs: number;
    };
    const appliedEntries: Array<[string, DedupEntry, number]> = [];

    for (const item of candidates) {
      const prev = this.quotaSnapshotDedupCache.get(item.snapshot_key);
      const shouldPersist = !prev
        || item.remaining_pct < prev.minRemainingPct - 0.005
        || Math.abs(item.remaining_pct - prev.latestRemainingPct) >= 0.01
        || (item.subscription_tier !== '' && item.subscription_tier !== prev.subscriptionTier)
        || (item.account_id !== '' && item.account_id !== prev.accountId)
        || (nowMs - prev.lastPersistedAtMs >= HEARTBEAT_MS);
      if (!shouldPersist) continue;

      const nextEntry: DedupEntry = {
        minRemainingPct: prev ? Math.min(prev.minRemainingPct, item.remaining_pct) : item.remaining_pct,
        latestRemainingPct: item.remaining_pct,
        subscriptionTier: item.subscription_tier || prev?.subscriptionTier || '',
        accountId: item.account_id || prev?.accountId || '',
        lastPersistedAtMs: nowMs,
      };
      appliedEntries.push([item.snapshot_key, nextEntry, item.remaining_pct]);
      this.quotaSnapshotDedupCache.set(item.snapshot_key, nextEntry);
      toPersist.push(item);
    }

    if (this.quotaSnapshotDedupCache.size > 2000) {
      let toDelete = this.quotaSnapshotDedupCache.size - 1000;
      for (const key of this.quotaSnapshotDedupCache.keys()) {
        this.quotaSnapshotDedupCache.delete(key);
        if (--toDelete <= 0) break;
      }
    }

    const skipped = candidates.length - toPersist.length;
    if (toPersist.length === 0) return { recorded: 0, skipped };

    const runWrite = async () => {
      const res = await this.ledger.recordQuotaCycleSnapshots(toPersist);
      return res.recorded;
    };
    const queued = this.ledgerSaveQueue.catch(() => {}).then(runWrite);
    this.ledgerSaveQueue = queued.catch(() => {});
    try {
      const recorded = await queued;
      if (recorded > 0) {
        this.quotaSnapshotRevision += 1;
        this.insightsReportCache.clear();
      }
      for (const [key, entry, rawRemainingPct] of appliedEntries) {
        const committedPrev = this.committedQuotaSnapshotCache.get(key);
        // R3-P2-01: Derive committed minRemainingPct strictly from committedPrev and this batch's
        // raw observation so an earlier failed optimistic write can never pollute the committed cache.
        const committedNext: DedupEntry = {
          minRemainingPct: committedPrev ? Math.min(committedPrev.minRemainingPct, rawRemainingPct) : rawRemainingPct,
          latestRemainingPct: rawRemainingPct,
          subscriptionTier: entry.subscriptionTier || committedPrev?.subscriptionTier || '',
          accountId: entry.accountId || committedPrev?.accountId || '',
          lastPersistedAtMs: entry.lastPersistedAtMs,
        };
        this.committedQuotaSnapshotCache.set(key, committedNext);
        if (this.quotaSnapshotDedupCache.get(key) === entry) {
          this.quotaSnapshotDedupCache.set(key, committedNext);
        }
      }
      if (this.committedQuotaSnapshotCache.size > 2000) {
        let toDelete = this.committedQuotaSnapshotCache.size - 1000;
        for (const key of this.committedQuotaSnapshotCache.keys()) {
          this.committedQuotaSnapshotCache.delete(key);
          if (--toDelete <= 0) break;
        }
      }
      return { recorded, skipped };
    } catch (error) {
      this.lastQuotaSnapshotError = error instanceof Error ? error.message : String(error);
      for (const [key, nextEntry] of appliedEntries) {
        if (this.quotaSnapshotDedupCache.get(key) !== nextEntry) continue;
        const committed = this.committedQuotaSnapshotCache.get(key);
        if (committed) this.quotaSnapshotDedupCache.set(key, committed);
        else this.quotaSnapshotDedupCache.delete(key);
      }
      return { recorded: 0, skipped };
    }
  }

  getReportHealthDiagnostics(): { lastReportScanDegraded: boolean; lastQuotaSnapshotError: string | null } {
    return {
      lastReportScanDegraded: this.lastReportScanDegraded,
      lastQuotaSnapshotError: this.lastQuotaSnapshotError,
    };
  }

  async getQuotaCycleSnapshots(options?: QuotaCycleSnapshotQueryOptions): Promise<QuotaCycleSnapshotRow[]> {
    try {
      return await this.ledger.loadQuotaCycleSnapshots(options);
    } catch (error) {
      this.lastQuotaSnapshotError = error instanceof Error ? error.message : String(error);
      return [];
    }
  }

  private isKnownAccountEmailConflicting(emailLower: string): boolean {
    const cleanEmail = emailLower.trim().toLowerCase();
    if (!cleanEmail) return false;
    const distinctIds = new Set<string>();
    for (const acc of this.knownAccounts) {
      const aid = typeof acc.id === 'string' ? acc.id.trim() : '';
      const em = typeof acc.email === 'string' ? acc.email.trim().toLowerCase() : '';
      if (aid && !aid.includes('@') && em === cleanEmail) {
        distinctIds.add(aid);
        if (distinctIds.size > 1) return true;
      }
    }
    return false;
  }

  private resolveAccountEmailForFilter(accountId?: string, explicitEmail?: string): string | undefined {
    const raw = typeof accountId === 'string' ? accountId.trim() : '';
    if (!raw || raw === 'all' || raw === 'unattributed') return undefined;
    if (raw.includes('@')) return raw.toLowerCase();
    const candidate = (typeof explicitEmail === 'string' && explicitEmail.trim())
      ? explicitEmail.trim().toLowerCase()
      : (() => {
          for (const acc of this.knownAccounts) {
            if (acc.id === raw && acc.email) return acc.email.trim().toLowerCase();
          }
          return undefined;
        })();
    if (!candidate) return undefined;
    // R3-P0-1: If configured knownAccounts already bind multiple distinct explicit IDs to the same email
    // (or bind another explicit ID different from `raw` to `candidate`), do not allow email-only backfill.
    const distinctIds = new Set<string>([raw]);
    for (const acc of this.knownAccounts) {
      const aid = typeof acc.id === 'string' ? acc.id.trim() : '';
      const em = typeof acc.email === 'string' ? acc.email.trim().toLowerCase() : '';
      if (aid && !aid.includes('@') && em === candidate) {
        distinctIds.add(aid);
        if (distinctIds.size > 1) return undefined;
      }
    }
    if (this.isKnownAccountEmailConflicting(candidate)) return undefined;
    return candidate;
  }

  private buildInsightsCacheContextKey(options?: { includeQuotaRevision?: boolean }): string {
    const nowDate = new Date();
    const todayDate = formatLocalDate(nowDate);
    const tzOffset = nowDate.getTimezoneOffset();
    const tzName = (() => {
      try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
      } catch {
        return '';
      }
    })();
    const pricingRev = this.getPricingRevision(Math.floor(nowDate.getTime() / 1000));
    const catalogEpoch = getModelMappingEpoch();
    const inst = this.loadedLedgerInstanceId || '';
    const includeQuota = options?.includeQuotaRevision !== false;
    return `${todayDate}|tz:${tzOffset}|tzName:${tzName}|inst:${inst}|seq:${this.loadedLedgerMaxSeq}|rr:${this.loadedLedgerRateRevision}${includeQuota ? `|qr:${this.quotaSnapshotRevision}` : ''}|deg:${this.reportScanDegradedEpoch}|ep:${catalogEpoch}|pr:${pricingRev}`;
  }

  private invalidateReportCachesForScanDegradation(clearSummaryCache = false): void {
    this.reportScanDegradedEpoch++;
    this.insightsReportCache.clear();
    this.annualReportCache.clear();
    if (clearSummaryCache) {
      this.cachedSummariesByAccount.clear();
    }
  }

  private registerInsightsSnapshot(
    report: InsightsReport & {
      available_accounts?: AvailableAccountUsageOption[];
      available_environments?: AvailableEnvironmentUsageOption[];
    },
    scope: { range: string; accountId: string; environmentId: string; locale: string },
  ): InsightsReport & {
    available_accounts?: AvailableAccountUsageOption[];
    available_environments?: AvailableEnvironmentUsageOption[];
  } {
    const now = Date.now();
    const ttlMs = 15 * 60_000;
    const existingId = typeof report.snapshot_id === 'string' && report.snapshot_id ? report.snapshot_id : '';
    if (existingId) {
      const existing = this.insightsSnapshotCache.get(existingId);
      if (existing && existing.expiresAt > now) {
        existing.expiresAt = now + ttlMs;
        return existing.report;
      }
    }
    const snapshotId = `ins_${randomBytes(12).toString('hex')}`;
    const stamped = { ...report, snapshot_id: snapshotId };
    for (const [k, v] of this.insightsSnapshotCache.entries()) {
      if (v.expiresAt <= now) this.insightsSnapshotCache.delete(k);
    }
    while (this.insightsSnapshotCache.size >= 16) {
      const oldest = this.insightsSnapshotCache.keys().next().value;
      if (oldest === undefined) break;
      this.insightsSnapshotCache.delete(oldest);
    }
    this.insightsSnapshotCache.set(snapshotId, {
      report: stamped,
      range: scope.range,
      accountId: scope.accountId,
      environmentId: scope.environmentId,
      locale: scope.locale,
      expiresAt: now + ttlMs,
    });
    return stamped;
  }

  private registerAnnualSnapshot(
    report: AnnualReport & {
      available_accounts?: AvailableAccountUsageOption[];
      available_environments?: AvailableEnvironmentUsageOption[];
    },
    scope: { requestedYearKey: string; accountId: string; environmentId: string; locale: string },
  ): AnnualReport & {
    available_accounts?: AvailableAccountUsageOption[];
    available_environments?: AvailableEnvironmentUsageOption[];
  } {
    const now = Date.now();
    const ttlMs = 15 * 60_000;
    const existingId = typeof report.snapshot_id === 'string' && report.snapshot_id ? report.snapshot_id : '';
    if (existingId) {
      const existing = this.annualSnapshotCache.get(existingId);
      if (existing && existing.expiresAt > now) {
        existing.expiresAt = now + ttlMs;
        return existing.report;
      }
    }
    const snapshotId = `ann_${randomBytes(12).toString('hex')}`;
    const stamped = { ...report, snapshot_id: snapshotId };
    const resolvedYearKey = stamped.is_all_time
      ? 'all_time'
      : stamped.is_rolling_365
        ? 'rolling_365'
        : String(stamped.year ?? '');
    for (const [k, v] of this.annualSnapshotCache.entries()) {
      if (v.expiresAt <= now) this.annualSnapshotCache.delete(k);
    }
    while (this.annualSnapshotCache.size >= 16) {
      const oldest = this.annualSnapshotCache.keys().next().value;
      if (oldest === undefined) break;
      this.annualSnapshotCache.delete(oldest);
    }
    this.annualSnapshotCache.set(snapshotId, {
      report: stamped,
      requestedYearKey: scope.requestedYearKey,
      resolvedYearKey,
      accountId: scope.accountId,
      environmentId: scope.environmentId,
      locale: scope.locale,
      expiresAt: now + ttlMs,
    });
    return stamped;
  }

  resolveInsightsSnapshot(
    snapshotId: string,
    scope: { range: string; accountId: string; environmentId: string; locale?: string },
  ): (InsightsReport & {
    available_accounts?: AvailableAccountUsageOption[];
    available_environments?: AvailableEnvironmentUsageOption[];
  }) | null {
    const entry = this.insightsSnapshotCache.get(snapshotId);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.insightsSnapshotCache.delete(snapshotId);
      return null;
    }
    if (
      entry.range !== scope.range ||
      entry.accountId !== scope.accountId ||
      entry.environmentId !== scope.environmentId ||
      (scope.locale !== undefined && entry.locale !== scope.locale)
    ) {
      return null;
    }
    return entry.report;
  }

  resolveAnnualSnapshot(
    snapshotId: string,
    scope: { year?: AnnualReportQueryOptions['year']; accountId: string; environmentId: string; locale?: string },
  ): (AnnualReport & {
    available_accounts?: AvailableAccountUsageOption[];
    available_environments?: AvailableEnvironmentUsageOption[];
  }) | null {
    const entry = this.annualSnapshotCache.get(snapshotId);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.annualSnapshotCache.delete(snapshotId);
      return null;
    }
    const yearMatches = scope.year === undefined
      ? (entry.requestedYearKey === '' || entry.resolvedYearKey === String(new Date().getFullYear()))
      : (String(scope.year) === entry.resolvedYearKey || String(scope.year) === entry.requestedYearKey);
    if (
      !yearMatches ||
      entry.accountId !== scope.accountId ||
      entry.environmentId !== scope.environmentId ||
      (scope.locale !== undefined && entry.locale !== scope.locale)
    ) {
      return null;
    }
    return entry.report;
  }

  private isSummaryLiveScanDegraded(summary: TokenUsageSummary): boolean {
    if (summary.availability === 'unavailable' || summary.availability === 'cached') {
      return true;
    }
    if ((summary.failed_databases_count ?? 0) > 0 || (summary.skipped_large_records ?? 0) > 0) {
      return true;
    }
    if (
      summary.databases_discovered !== undefined &&
      summary.databases_scanned !== undefined &&
      summary.databases_discovered > summary.databases_scanned
    ) {
      return true;
    }
    if (this.ledgerUnavailable || this.ledgerCorrupt || this.archivedUnavailable) {
      return true;
    }
    const warningCodes = summary.pricing_warning_codes ?? [];
    if (warningCodes.some((code) => code === 'ledger_save_failed' || code === 'ledger_unreadable' || code === 'archive_unreadable')) {
      return true;
    }
    const hasErrorFlag = summary.has_error === true || summary.hasError === true;
    if (hasErrorFlag && (summary.unknown_time_records ?? 0) === 0) {
      return true;
    }
    return false;
  }

  private buildScopeOptionsFromRollup(rollup: LedgerScopeRollup): {
    availableAccounts: AvailableAccountUsageOption[];
    availableEnvironments: AvailableEnvironmentUsageOption[];
  } {
    const accountMap = new Map<string, AvailableAccountUsageOption>();
    accountMap.set('all', { id: 'all', label: bt('usage.all_accounts'), type: 'all', total_tokens: 0, request_count: 0 });
    for (const acc of this.knownAccounts) {
      const key = acc.id || acc.email;
      if (!key || accountMap.has(key)) continue;
      accountMap.set(key, {
        id: key,
        label: acc.email || acc.name || key,
        email: acc.email,
        name: acc.name,
        type: 'account',
        total_tokens: 0,
        request_count: 0,
      });
    }
    if (this.currentAccountContext?.id || this.currentAccountContext?.email) {
      const curId = this.currentAccountContext.id || this.currentAccountContext.email!;
      const curEmail = this.currentAccountContext.email;
      let alreadyExists = false;
      for (const [k, opt] of accountMap.entries()) {
        if (k === 'all') continue;
        if (k === curId || (curEmail && opt.email && opt.email.toLowerCase() === curEmail.toLowerCase())) {
          alreadyExists = true;
          break;
        }
      }
      if (!alreadyExists) {
        accountMap.set(curId, {
          id: curId,
          label: curEmail || curId,
          email: curEmail,
          type: 'account',
          total_tokens: 0,
          request_count: 0,
        });
      }
    }

    const emailIds = new Map<string, Set<string>>();
    const noteEmailId = (aid: string, em: string) => {
      if (!aid || !em) return;
      let set = emailIds.get(em);
      if (!set) {
        set = new Set();
        emailIds.set(em, set);
      }
      set.add(aid);
    };
    for (const acc of this.knownAccounts) {
      const aid = typeof acc.id === 'string' ? acc.id.trim() : '';
      const em = typeof acc.email === 'string' ? acc.email.trim().toLowerCase() : '';
      if (aid && !aid.includes('@') && em) noteEmailId(aid, em);
    }
    for (const row of rollup.accounts) {
      if (row.account_id && !row.account_id.includes('@') && row.account_email_lower) {
        noteEmailId(row.account_id, row.account_email_lower);
      }
    }
    const conflictingEmails = new Set<string>();
    for (const [em, ids] of emailIds.entries()) {
      if (ids.size > 1) conflictingEmails.add(em);
    }
    const emailToAccountKey = new Map<string, string>();
    for (const [k, opt] of accountMap.entries()) {
      if (k !== 'all' && opt.email) {
        const em = opt.email.toLowerCase();
        if (!conflictingEmails.has(em) && !emailToAccountKey.has(em)) {
          emailToAccountKey.set(em, k);
        }
      }
    }

    const allOpt = accountMap.get('all')!;
    for (const row of rollup.accounts) {
      allOpt.total_tokens = (allOpt.total_tokens ?? 0) + row.total_tokens;
      allOpt.request_count = (allOpt.request_count ?? 0) + row.request_count;
      if (!row.account_id && !row.account_email_lower) {
        continue;
      }
      let targetKey: string | null = null;
      if (row.account_id) {
        targetKey = accountMap.has(row.account_id) ? row.account_id : null;
      } else if (row.account_email_lower && !conflictingEmails.has(row.account_email_lower)) {
        targetKey = emailToAccountKey.get(row.account_email_lower) ?? null;
      }
      if (!targetKey) {
        const newKey = row.account_id || row.account_email_lower;
        const label = row.account_email_lower || row.account_id;
        if (!accountMap.has(newKey)) {
          accountMap.set(newKey, {
            id: newKey,
            label,
            email: row.account_email_lower || undefined,
            type: 'account',
            total_tokens: 0,
            request_count: 0,
          });
        }
        if (row.account_email_lower && !conflictingEmails.has(row.account_email_lower) && !emailToAccountKey.has(row.account_email_lower)) {
          emailToAccountKey.set(row.account_email_lower, newKey);
        }
        targetKey = newKey;
      }
      const target = accountMap.get(targetKey)!;
      target.total_tokens = (target.total_tokens ?? 0) + row.total_tokens;
      target.request_count = (target.request_count ?? 0) + row.request_count;
    }

    const envStats = new Map<string, EnvAggregateCounters>();
    const allSshEnvsSeen = new Map<string, string>();
    for (const row of rollup.environments) {
      const key = row.env_kind === 'ssh' ? row.env_id : 'local';
      if (!key) continue;
      if (row.env_kind === 'ssh') {
        if (!allSshEnvsSeen.has(key) || (row.env_label && allSshEnvsSeen.get(key) === key)) {
          allSshEnvsSeen.set(key, row.env_label || key);
        }
      }
      const existing = envStats.get(key);
      if (existing) {
        existing.totalTokens += row.total_tokens;
        existing.requestCount += row.request_count;
        if (!existing.hostLabel && row.env_label) existing.hostLabel = row.env_label;
      } else {
        envStats.set(key, {
          kind: row.env_kind,
          hostLabel: row.env_label || (row.env_kind === 'ssh' ? key : ''),
          totalTokens: row.total_tokens,
          requestCount: row.request_count,
          estimatedUsd: 0,
        });
      }
    }
    const { availableEnvironments } = buildAvailableEnvironments(
      envStats,
      allSshEnvsSeen,
      this.onlineRemoteEnvironments,
    );
    return {
      availableAccounts: [...accountMap.values()],
      availableEnvironments,
    };
  }

  private hasFreshLocalIngestionWindow(nowMs: number): boolean {
    const freshSummary = this.cachedSummariesByAccount.get(this.getSummaryCacheKey('all', 'all'));
    if (freshSummary && freshSummary.expiresAt > nowMs && !this.isSummaryLiveScanDegraded(freshSummary.data)) {
      return true;
    }
    return Boolean(
      this.largeLedger &&
      this.largeLedgerBaselinePresent &&
      !this.ledgerUnavailable &&
      this.lastLargeLedgerScanMeta &&
      this.lastLargeLedgerScanMeta.failedDatabasesCount === 0 &&
      this.lastLargeLedgerScanMeta.skippedLargeRecords === 0 &&
      (nowMs - this.lastLargeLedgerScanAtMs) < 30_000
    );
  }

  private async ensureFreshLedgerForReport(
    force: boolean,
    effectiveSignal?: AbortSignal,
  ): Promise<{
    availableAccounts?: AvailableAccountUsageOption[];
    availableEnvironments?: AvailableEnvironmentUsageOption[];
    liveScanDegraded: boolean;
  }> {
    const allSummaryKey = this.getSummaryCacheKey('all', 'all');
    const freshSummary = !force ? this.cachedSummariesByAccount.get(allSummaryKey) : undefined;
    if (freshSummary && freshSummary.expiresAt > Date.now()) {
      return {
        availableAccounts: freshSummary.data.available_accounts,
        availableEnvironments: freshSummary.data.available_environments,
        liveScanDegraded: this.isSummaryLiveScanDegraded(freshSummary.data),
      };
    }
    try {
      while (this.pricingMutation) {
        await this.pricingMutation.catch(() => {});
        if (effectiveSignal?.aborted) throw UsageStatsManager.createAbortError();
      }
      if (!this.usageLedgerLoaded && this.ledger?.path && existsSync(this.ledger.path)) {
        await this.loadUsageLedger().catch(() => {});
        if (effectiveSignal?.aborted) throw UsageStatsManager.createAbortError();
      }
      const existingSummaryInFlight = this.inFlightByKey.get(allSummaryKey);
      const summary = existingSummaryInFlight && (!force || existingSummaryInFlight.forced)
        ? await UsageStatsManager.awaitSharedInFlight(existingSummaryInFlight, effectiveSignal)
        : (this.largeLedger && !this.ledgerUnavailable)
          ? await this.collectUsage(force, undefined, undefined, undefined, effectiveSignal, true)
          : await this.getUsageSummary(force, undefined, undefined, undefined, effectiveSignal);
      const liveScanDegraded = this.isSummaryLiveScanDegraded(summary);
      if (liveScanDegraded) {
        this.invalidateReportCachesForScanDegradation(false);
      }
      return {
        availableAccounts: summary.available_accounts,
        availableEnvironments: summary.available_environments,
        liveScanDegraded,
      };
    } catch (err) {
      if ((err as Error)?.name === 'AbortError' || effectiveSignal?.aborted) throw err;
      // 即使本机实时扫描暂不可用，仍允许基于已持久化 SQLite 账本只读出报告；但不写入成功缓存并立即失效旧成功缓存
      this.invalidateReportCachesForScanDegradation(true);
      return {
        availableAccounts: undefined,
        availableEnvironments: undefined,
        liveScanDegraded: true,
      };
    }
  }

  async getInsightsSummary(
    options: InsightsQueryOptions & { force?: boolean; signal?: AbortSignal } = {},
  ): Promise<InsightsReport & {
    available_accounts?: AvailableAccountUsageOption[];
    available_environments?: AvailableEnvironmentUsageOption[];
  }> {
    if (options.signal?.aborted) throw UsageStatsManager.createAbortError();
    const resolvedRange = options.range ?? '90d';
    const resolvedAccountId = options.accountId ?? 'all';
    const resolvedEnvId = options.environmentId ?? 'all';
    const resolvedLocale = options.locale ?? getActiveLocale();
    const resolvedEmail = this.resolveAccountEmailForFilter(resolvedAccountId, options.accountEmail);
    const preferredQuotaAccountId = resolvedAccountId === 'all'
      ? (options.preferredQuotaAccountId ?? this.currentAccountContext?.id ?? '').trim() || undefined
      : undefined;
    const preferredQuotaAccountEmail = resolvedAccountId === 'all'
      ? (options.preferredQuotaAccountEmail ?? this.currentAccountContext?.email ?? '').trim().toLowerCase() || undefined
      : undefined;
    const cacheable = options.force !== true && options.nowMs === undefined;
    const nowWallMs = Date.now();
    const nowMonoMs = performance.now();
    const contextKey = this.buildInsightsCacheContextKey();
    const cacheKey = this.buildReportCacheKey([
      resolvedRange,
      resolvedAccountId,
      resolvedEmail ?? '',
      preferredQuotaAccountId ?? '',
      preferredQuotaAccountEmail ?? '',
      resolvedEnvId,
      resolvedLocale,
      contextKey,
    ]);
    if (cacheable) {
      const hit = this.insightsReportCache.get(cacheKey);
      if (hit) {
        if (hit.expiresAt > nowWallMs && hit.monoExpiresAt > nowMonoMs && nowWallMs >= hit.cachedWallMs) {
          if (nowWallMs - hit.cachedWallMs < 30_000 || this.hasFreshLocalIngestionWindow(nowWallMs)) {
            return this.registerInsightsSnapshot(hit.data, {
              range: resolvedRange,
              accountId: resolvedAccountId,
              environmentId: resolvedEnvId,
              locale: resolvedLocale,
            });
          }
        } else {
          this.insightsReportCache.delete(cacheKey);
        }
      }
      const inFlight = this.insightsInFlight.get(cacheKey);
      if (inFlight && nowWallMs >= inFlight.startedWallMs) {
        return UsageStatsManager.awaitSharedInFlight(inFlight, options.signal);
      }
    }

    const run = async (effectiveSignal?: AbortSignal) => {
      if (effectiveSignal?.aborted) throw UsageStatsManager.createAbortError();
      const freshness = await this.ensureFreshLedgerForReport(options.force === true, effectiveSignal);
      let availableAccounts = freshness.availableAccounts;
      let availableEnvironments = freshness.availableEnvironments;
      const liveScanDegraded = freshness.liveScanDegraded;
      if (effectiveSignal?.aborted) throw UsageStatsManager.createAbortError();
      if (liveScanDegraded && (this.insightsReportCache.size > 0 || this.annualReportCache.size > 0)) {
        this.invalidateReportCachesForScanDegradation(false);
      }
      this.lastReportScanDegraded = liveScanDegraded;
      await this.ledgerSaveQueue.catch(() => {});
      if (effectiveSignal?.aborted) throw UsageStatsManager.createAbortError();
      // D04/D20: Lock context & wall clock AFTER save queue drains and BEFORE dispatching worker query
      const queryWallStartMs = Date.now();
      const queryMonoStartMs = performance.now();
      const preQueryContextKey = this.buildInsightsCacheContextKey();
      const postScanEmail = this.resolveAccountEmailForFilter(resolvedAccountId, options.accountEmail);
      const postScanPrefId = resolvedAccountId === 'all'
        ? (options.preferredQuotaAccountId ?? this.currentAccountContext?.id ?? '').trim() || undefined
        : undefined;
      const postScanPrefEmail = resolvedAccountId === 'all'
        ? (options.preferredQuotaAccountEmail ?? this.currentAccountContext?.email ?? '').trim().toLowerCase() || undefined
        : undefined;
      const preQueryKey = this.buildReportCacheKey([
        resolvedRange,
        resolvedAccountId,
        postScanEmail ?? '',
        postScanPrefId ?? '',
        postScanPrefEmail ?? '',
        resolvedEnvId,
        resolvedLocale,
        preQueryContextKey,
      ]);
      // P2: If incremental local ingestion confirmed zero ledger/watermark changes, reuse the 5-minute watermarked cache immediately.
      if (cacheable && !liveScanDegraded) {
        const postScanHit = this.insightsReportCache.get(preQueryKey);
        if (postScanHit) {
          if (postScanHit.expiresAt > queryWallStartMs && postScanHit.monoExpiresAt > queryMonoStartMs && queryWallStartMs >= postScanHit.cachedWallMs) {
            return this.registerInsightsSnapshot(postScanHit.data, {
              range: resolvedRange,
              accountId: resolvedAccountId,
              environmentId: resolvedEnvId,
              locale: resolvedLocale,
            });
          }
          this.insightsReportCache.delete(preQueryKey);
        }
      }
      const rawReport = await this.ledger.queryInsights({
        range: resolvedRange,
        accountId: resolvedAccountId,
        ...(postScanEmail ? { accountEmail: postScanEmail } : {}),
        ...(postScanPrefId ? { preferredQuotaAccountId: postScanPrefId } : {}),
        ...(postScanPrefEmail ? { preferredQuotaAccountEmail: postScanPrefEmail } : {}),
        environmentId: resolvedEnvId,
        nowMs: options.nowMs ?? queryWallStartMs,
        locale: resolvedLocale,
        includeEnvironmentTotals: true,
        includeScopeRollup: true,
      }, effectiveSignal ? { signal: effectiveSignal } : undefined);
      const { _scope_rollup: scopeRollup, ...report } = rawReport;
      if (scopeRollup) {
        const built = this.buildScopeOptionsFromRollup(scopeRollup);
        availableAccounts = built.availableAccounts;
        availableEnvironments = built.availableEnvironments;
      }
      const breakdown = report.environment_breakdown;
      const scopedEnvironments: AvailableEnvironmentUsageOption[] | undefined = (() => {
        if (!availableEnvironments && !breakdown?.by_environment?.length) return availableEnvironments;
        const envMetrics = new Map<string, { total_tokens: number; request_count: number; kind: 'local' | 'ssh' }>();
        for (const item of breakdown?.by_environment ?? []) {
          envMetrics.set(item.id, {
            total_tokens: item.total_tokens,
            request_count: item.request_count,
            kind: item.kind,
          });
        }
        const totalWindowTokens = (breakdown?.local_tokens ?? 0) + (breakdown?.ssh_tokens ?? 0);
        const totalWindowReqs = (breakdown?.by_environment ?? []).reduce((sum, item) => sum + item.request_count, 0);
        const mapped: AvailableEnvironmentUsageOption[] = [];
        const seen = new Set<string>();
        for (const env of availableEnvironments ?? []) {
          const id = String(env.id ?? '').trim();
          if (!id || seen.has(id)) continue;
          seen.add(id);
          if (id === 'all' || env.kind === 'all') {
            mapped.push({
              ...env,
              ...(breakdown ? { total_tokens: totalWindowTokens, request_count: totalWindowReqs } : {}),
            });
          } else if (breakdown) {
            const metric = envMetrics.get(id);
            mapped.push({
              ...env,
              total_tokens: metric?.total_tokens ?? 0,
              request_count: metric?.request_count ?? 0,
            });
          } else {
            mapped.push({ ...env });
          }
        }
        for (const [id, metric] of envMetrics.entries()) {
          if (seen.has(id)) continue;
          seen.add(id);
          mapped.push({
            id,
            kind: metric.kind,
            label: metric.kind === 'local' ? bt('usage.env.local') : id,
            online: metric.kind === 'local',
            total_tokens: metric.total_tokens,
            request_count: metric.request_count,
          });
        }
        return mapped;
      })();
      const publicBreakdown = breakdown
        ? {
            local_tokens: breakdown.local_tokens,
            ssh_tokens: breakdown.ssh_tokens,
            local_usd: breakdown.local_usd,
            ssh_usd: breakdown.ssh_usd,
            local_share_pct: breakdown.local_share_pct,
            ssh_share_pct: breakdown.ssh_share_pct,
            has_ssh_data: breakdown.has_ssh_data,
            offline_ssh_hosts: breakdown.offline_ssh_hosts,
          }
        : undefined;
      const result = this.registerInsightsSnapshot(
        {
          ...report,
          data_availability: !liveScanDegraded
            ? 'complete'
            : report.meta.total_requests > 0
              ? 'historical_only'
              : 'unavailable',
          ...(publicBreakdown ? { environment_breakdown: publicBreakdown } : {}),
          ...(availableAccounts ? { available_accounts: availableAccounts } : {}),
          ...(scopedEnvironments ? { available_environments: scopedEnvironments } : {}),
        },
        {
          range: resolvedRange,
          accountId: resolvedAccountId,
          environmentId: resolvedEnvId,
          locale: resolvedLocale,
        },
      );
      const finishedWallMs = Date.now();
      if (
        cacheable &&
        !liveScanDegraded &&
        finishedWallMs >= queryWallStartMs &&
        this.buildInsightsCacheContextKey() === preQueryContextKey
      ) {
        if (this.insightsReportCache.size > 24) this.insightsReportCache.clear();
        this.insightsReportCache.set(preQueryKey, {
          data: result,
          expiresAt: finishedWallMs + 300_000,
          monoExpiresAt: performance.now() + 300_000,
          cachedWallMs: Math.max(queryWallStartMs, finishedWallMs),
        });
      }
      return result;
    };

    if (!cacheable) {
      return run(options.signal);
    }
    const controller = new AbortController();
    const entry = {
      startedWallMs: nowWallMs,
      controller,
      waiters: 0,
      promise: null as unknown as Promise<InsightsReport & {
        available_accounts?: AvailableAccountUsageOption[];
        available_environments?: AvailableEnvironmentUsageOption[];
      }>,
    };
    entry.promise = run(controller.signal).finally(() => {
      if (this.insightsInFlight.get(cacheKey) === entry) {
        this.insightsInFlight.delete(cacheKey);
      }
    });
    void entry.promise.catch(() => {});
    this.insightsInFlight.set(cacheKey, entry);
    return UsageStatsManager.awaitSharedInFlight(entry, options.signal);
  }

  async getAnnualReport(
    options: AnnualReportQueryOptions & { force?: boolean; signal?: AbortSignal } = {},
  ): Promise<AnnualReport & {
    available_accounts?: AvailableAccountUsageOption[];
    available_environments?: AvailableEnvironmentUsageOption[];
  }> {
    if (options.signal?.aborted) throw UsageStatsManager.createAbortError();
    const resolvedAccountId = options.accountId ?? 'all';
    const resolvedEnvId = options.environmentId ?? 'all';
    const resolvedLocale = options.locale ?? getActiveLocale();
    const resolvedEmail = this.resolveAccountEmailForFilter(resolvedAccountId, options.accountEmail);
    const cacheable = options.force !== true && options.nowMs === undefined;
    const nowWallMs = Date.now();
    const nowMonoMs = performance.now();
    // P1-13: Annual report never consumes quota_cycle_snapshots; exclude quotaSnapshotRevision from its cache key
    const contextKey = this.buildInsightsCacheContextKey({ includeQuotaRevision: false });
    const requestedYearKey = String(options.year ?? '');
    const cacheKey = this.buildReportCacheKey([requestedYearKey, resolvedAccountId, resolvedEmail ?? '', resolvedEnvId, resolvedLocale, contextKey]);
    if (cacheable) {
      const hit = this.annualReportCache.get(cacheKey);
      if (hit) {
        if (hit.expiresAt > nowWallMs && hit.monoExpiresAt > nowMonoMs && nowWallMs >= hit.cachedWallMs) {
          if (nowWallMs - hit.cachedWallMs < 30_000 || this.hasFreshLocalIngestionWindow(nowWallMs)) {
            return this.registerAnnualSnapshot(hit.data, {
              requestedYearKey,
              accountId: resolvedAccountId,
              environmentId: resolvedEnvId,
              locale: resolvedLocale,
            });
          }
        } else {
          this.annualReportCache.delete(cacheKey);
        }
      }
      const inFlight = this.annualReportInFlight.get(cacheKey);
      if (inFlight && nowWallMs >= inFlight.startedWallMs) {
        return UsageStatsManager.awaitSharedInFlight(inFlight, options.signal);
      }
    }

    const run = async (effectiveSignal?: AbortSignal) => {
      if (effectiveSignal?.aborted) throw UsageStatsManager.createAbortError();
      const freshness = await this.ensureFreshLedgerForReport(options.force === true, effectiveSignal);
      let availableAccounts = freshness.availableAccounts;
      let availableEnvironments = freshness.availableEnvironments;
      const liveScanDegraded = freshness.liveScanDegraded;
      if (effectiveSignal?.aborted) throw UsageStatsManager.createAbortError();
      if (liveScanDegraded && (this.insightsReportCache.size > 0 || this.annualReportCache.size > 0)) {
        this.invalidateReportCachesForScanDegradation(false);
      }
      this.lastReportScanDegraded = liveScanDegraded;
      await this.ledgerSaveQueue.catch(() => {});
      if (effectiveSignal?.aborted) throw UsageStatsManager.createAbortError();
      const queryWallStartMs = Date.now();
      const queryMonoStartMs = performance.now();
      const preQueryContextKey = this.buildInsightsCacheContextKey({ includeQuotaRevision: false });
      const postScanEmail = this.resolveAccountEmailForFilter(resolvedAccountId, options.accountEmail);
      const preQueryKey = this.buildReportCacheKey([requestedYearKey, resolvedAccountId, postScanEmail ?? '', resolvedEnvId, resolvedLocale, preQueryContextKey]);
      // P2: If incremental local ingestion confirmed zero ledger/watermark changes, reuse the 5-minute watermarked cache immediately.
      if (cacheable && !liveScanDegraded) {
        const postScanHit = this.annualReportCache.get(preQueryKey);
        if (postScanHit) {
          if (postScanHit.expiresAt > queryWallStartMs && postScanHit.monoExpiresAt > queryMonoStartMs && queryWallStartMs >= postScanHit.cachedWallMs) {
            return this.registerAnnualSnapshot(postScanHit.data, {
              requestedYearKey,
              accountId: resolvedAccountId,
              environmentId: resolvedEnvId,
              locale: resolvedLocale,
            });
          }
          this.annualReportCache.delete(preQueryKey);
        }
      }
      const rawReport = await this.ledger.queryAnnualReport({
        year: options.year,
        accountId: resolvedAccountId,
        ...(postScanEmail ? { accountEmail: postScanEmail } : {}),
        environmentId: resolvedEnvId,
        nowMs: options.nowMs ?? queryWallStartMs,
        locale: resolvedLocale,
        includeScopeRollup: true,
      }, effectiveSignal ? { signal: effectiveSignal } : undefined);
      const { _scope_rollup: scopeRollup, ...report } = rawReport;
      if (scopeRollup) {
        const built = this.buildScopeOptionsFromRollup(scopeRollup);
        availableAccounts = built.availableAccounts;
        availableEnvironments = built.availableEnvironments;
      }
      const result = this.registerAnnualSnapshot(
        {
          ...report,
          data_availability: !liveScanDegraded
            ? 'complete'
            : report.has_data
              ? 'historical_only'
              : 'unavailable',
          ...(availableAccounts ? { available_accounts: availableAccounts } : {}),
          ...(availableEnvironments ? { available_environments: availableEnvironments } : {}),
        },
        {
          requestedYearKey,
          accountId: resolvedAccountId,
          environmentId: resolvedEnvId,
          locale: resolvedLocale,
        },
      );
      const finishedWallMs = Date.now();
      if (
        cacheable &&
        !liveScanDegraded &&
        finishedWallMs >= queryWallStartMs &&
        this.buildInsightsCacheContextKey({ includeQuotaRevision: false }) === preQueryContextKey
      ) {
        if (this.annualReportCache.size > 16) this.annualReportCache.clear();
        this.annualReportCache.set(preQueryKey, {
          data: result,
          expiresAt: finishedWallMs + 300_000,
          monoExpiresAt: performance.now() + 300_000,
          cachedWallMs: Math.max(queryWallStartMs, finishedWallMs),
        });
      }
      return result;
    };

    if (!cacheable) {
      return run(options.signal);
    }
    const controller = new AbortController();
    const entry = {
      startedWallMs: nowWallMs,
      controller,
      waiters: 0,
      promise: null as unknown as Promise<AnnualReport & {
        available_accounts?: AvailableAccountUsageOption[];
        available_environments?: AvailableEnvironmentUsageOption[];
      }>,
    };
    entry.promise = run(controller.signal).finally(() => {
      if (this.annualReportInFlight.get(cacheKey) === entry) {
        this.annualReportInFlight.delete(cacheKey);
      }
    });
    void entry.promise.catch(() => {});
    this.annualReportInFlight.set(cacheKey, entry);
    return UsageStatsManager.awaitSharedInFlight(entry, options.signal);
  }
}
