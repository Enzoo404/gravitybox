import { lstat } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { USAGE_DATA_DIRECTORY_NAMES, type UsageDataDirectoryName } from '../application-target.js';
import { bt, getActiveLocale } from '../i18n.js';
import { getModelMappingEpoch } from '../model-catalog.js';
import {
  defaultGravityBoxCacheDir,
  defaultGravityBoxStateDir,
  pathsEqual,
} from '../platform/index.js';
import {
  DEFAULT_API_PRICES,
  DEFAULT_PRICING_FEED_URLS,
  PRICING_METADATA,
  canonicalActivePricingKeys as computeCanonicalActivePricingKeys,
  computeActivePricingWindowSignature,
  resolvePricingFromTable,
  type ApiPricing,
  type ApiPricingEntry,
} from '../pricing.js';
import { formatLocalDate, isUnpricedZeroSentinel } from '../usage-aggregate.js';
import { computeUsageEventsDigest } from '../usage-events-query.js';
import { UsageLedger, type LedgerEvent } from '../usage-ledger.js';
import {
  getCachedPricingTableDigest,
  resolvePricingTableFromRaw as resolveRawPricingTable,
  type PricingSyncMutableState,
} from '../usage-pricing.js';
import type { DiscoveredDbStat } from '../usage-scanner.js';
import { formatCustomRangeCacheKey } from '../usage-speed.js';
import {
  hasUnresolvedModelName,
  isFileCacheEntryReusable,
  resolveDatabaseModelFullName,
  type CustomDateRange,
  type FileCacheEntry,
  type GenerationEvent,
  type KnownEnvironmentContext,
  type LocalSourceReceipt,
  type SyncReceipt,
  type TokenUsageSummary,
} from '../usage-types.js';
import {
  MAX_CUSTOM_SUMMARY_CACHE_ENTRIES,
  type AccountContextInput,
  type AnnualReportWithScope,
  type AnnualSnapshotCacheEntry,
  type ArchivedDbEntry,
  type InFlightSummaryEntry,
  type InsightsReportWithScope,
  type InsightsSnapshotCacheEntry,
  type KnownAccountItem,
  type LargeLedgerScanMeta,
  type LocalSourceFingerprint,
  type ObservationTimelineEntry,
  type PricingSyncResult,
  type QuotaSnapshotDedupEntry,
  type RateLockValue,
  type ReportCacheEntry,
  type ReportInFlightEntry,
  type SharedInFlightHandle,
  type SmallScanCacheEntry,
  type SummaryCacheEntry,
  type UsageManagerOptions,
  type UsageSnapshotEntry,
} from './manager-types.js';

export class UsageManagerStateBase {
  public rateLocksPath: string;
  public rateLocks: Record<string, RateLockValue> = Object.create(null);
  public rateLocksLoaded = false;
  public rateLocksLoading?: Promise<void>;
  public rateLocksDirty = false;
  public rateLocksFullSyncNeeded = false;
  public dirtyRateLockKeys = new Set<string>();
  public pendingRemovedLockKeys = new Set<string>();
  public rateLocksUnavailable = false;
  public rateLocksFileFatal = false;
  public priceRefMap = new Map<string, ApiPricing>();
  private frozenPriceRefCache = new WeakMap<ApiPricing, ApiPricing>();
  public geminiDir: string;
  public dataDirectoryNames: readonly UsageDataDirectoryName[];
  public pricingCachePath: string;
  public lastDiscoveredDatabaseCount = 0;
  public inFlightByKey = new Map<string, InFlightSummaryEntry>();
  public pendingForcedByKey = new Map<string, SharedInFlightHandle<TokenUsageSummary>>();
  public scanInFlight?: { promise: Promise<void>; forced: boolean };
  public pricingMutation?: Promise<unknown>;
  public pricingRevalueApplying?: Promise<void>;
  public ledgerSaveQueue: Promise<unknown> = Promise.resolve();
  public quotaSnapshotDedupCache = new Map<string, QuotaSnapshotDedupEntry>();
  /** R2-P2-01: Committed-only baseline for quota snapshot dedup; failure rollback restores from here, never from an uncommitted in-flight entry. */
  public committedQuotaSnapshotCache = new Map<string, QuotaSnapshotDedupEntry>();
  public discoveryErrors: NonNullable<TokenUsageSummary['database_diagnostics']> = [];
  public periodKey = '';
  public pricingWarnings: string[] = [];
  public snapshots = new Map<string, UsageSnapshotEntry>();
  public scanAbort?: AbortController;
  public fileCache = new Map<string, FileCacheEntry>();
  public totalCachedEvents = 0;
  public lastScanMappingEpoch = getModelMappingEpoch();
  public archivedLedgerFlushedStamp = '';
  public committedArchivedFileStamp: string | null = null;
  public rateLocksRevision = 0;

  public persistCachePath?: string;
  public persistLoaded = false;
  public fileCacheDirty = false;
  public persistSaveChain: Promise<void> = Promise.resolve();
  public observationsPath: string;
  public observationsLoaded = false;
  public observationTimeline: ObservationTimelineEntry[] = [];
  public ledger: UsageLedger;
  public usageLedgerLoaded = false;
  public usageLedgerLoading?: Promise<void>;
  public usageLedgerDirty = false;
  public usageLedgerEvents = new Map<string, LedgerEvent>();
  public legacyKeyIndex = new Map<string, Set<string>>();
  public sourceGenIndex = new Map<string, Set<string>>();
  public pendingLedgerEvents = new Map<string, LedgerEvent>();
  public committedLocalSourceReceipts = new Map<string, LocalSourceReceipt>();
  public pendingLocalSourceReceipts = new Map<string, LocalSourceReceipt>();
  public loadedLedgerFileIdentity: string | null = null;
  public loadedLedgerInstanceId: string | null = null;
  public loadedLedgerMaxSeq = 0;
  public loadedLedgerRateRevision = 0;
  public loadedLedgerEventsCount = 0;
  public pendingForkedClonePurges = new Map<string, Set<number>>();
  public largeLedger = false;
  public largeLedgerBaselinePresent = false;
  public ledgerUnavailable = false;
  public ledgerCorrupt = false;
  public archivedUnavailable = false;
  public storageWarnings = new Set<string>();
  public cachedSummariesByAccount = new Map<string, SummaryCacheEntry>();
  public quotaSnapshotRevision = 0;
  public insightsReportCache = new Map<string, ReportCacheEntry<InsightsReportWithScope>>();
  public insightsSnapshotCache = new Map<string, InsightsSnapshotCacheEntry>();
  public insightsInFlight = new Map<string, ReportInFlightEntry<InsightsReportWithScope>>();
  public annualReportCache = new Map<string, ReportCacheEntry<AnnualReportWithScope>>();
  public annualSnapshotCache = new Map<string, AnnualSnapshotCacheEntry>();
  public annualReportInFlight = new Map<string, ReportInFlightEntry<AnnualReportWithScope>>();
  public lastAggregationKeysByAccount = new Map<string, string>();
  public customSummaryKeysOrder: string[] = [];
  public lastLargeLedgerScanAtMs = 0;
  public lastLargeLedgerScanMeta: LargeLedgerScanMeta | null = null;
  public lastSmallScanCache: SmallScanCacheEntry | null = null;
  public readonly memoryCursorKey = randomBytes(32);
  public knownAccounts: KnownAccountItem[] = [];
  public lastReportScanDegraded = false;
  public reportScanDegradedEpoch = 0;
  public lastQuotaSnapshotError: string | null = null;
  public remoteSyncRevision = 0;
  public onlineRemoteEnvironments: KnownEnvironmentContext[] = [];
  public onlineRemoteEnvSig = '[]';
  public syncReceiptsCache?: Record<string, SyncReceipt>;
  public syncReceiptsEpoch = 0;
  public currentAccountContext?: AccountContextInput;
  public accountContextObservedAtSec = Math.floor(Date.now() / 1000);
  public archivedEventsPath: string;
  public archivedEventsLoaded = false;
  public archivedEventsLoading?: Promise<void>;
  public archivedByDb = new Map<string, ArchivedDbEntry>();
  public remotePricingCachePath: string;
  public pricingSyncStatePath: string;
  public remotePricingUrl: string;
  public fallbackPricingUrls: string[];
  public customRemoteUrlConfigured: boolean;
  public autoRemotePricingSync: boolean;
  public lastRemoteSyncAt = 0;
  public lastSyncSuccess = false;
  public lastCheckAt = 0;
  public lastCheckSuccess = false;
  public nextAutoSyncAt = 0;
  public syncStateLoaded = false;
  public syncStatePromise?: Promise<void>;
  public pricingSyncInFlight?: Promise<PricingSyncResult>;
  public lastSyncError: string | null = null;
  public lastSyncedSourceUrl = '';
  public lastSyncedVersion = '';
  public lastSyncedUpdatedAt = '';
  public lastSyncedEtag = '';
  public lastSyncedSha256 = '';
  public pricingRevisionSeq = 0;
  public unchangedHealChecked = false;
  public onPricingUpdatedHook?: (info: { version?: string; healedCount?: number }) => void;
  public onAutoPricingSyncDueHook?: () => void;
  public activeOfficialModels: string[] | null = null;
  public activeUnpricedOfficialModels: string[] | null = null;
  public lastBillingPricingTable: Record<string, ApiPricingEntry> | null = null;
  public discoveredStats = new Map<string, DiscoveredDbStat>();

  constructor(options?: UsageManagerOptions) {
    if (options !== undefined && (typeof options !== 'object' || options === null || Array.isArray(options))) {
      throw new TypeError('UsageStatsManager options must be a plain object (e.g. { stateDir, geminiDir })');
    }
    const defaultGeminiDir = join(homedir(), '.gemini');
    const defaultStateDir = defaultGravityBoxStateDir();
    this.geminiDir = options?.geminiDir ?? defaultGeminiDir;
    if (options?.dataDirectoryName && !USAGE_DATA_DIRECTORY_NAMES.includes(options.dataDirectoryName)) {
      throw new Error(bt('usage.err.official_only'));
    }
    this.dataDirectoryNames = options?.dataDirectoryName ? [options.dataDirectoryName] : USAGE_DATA_DIRECTORY_NAMES;
    const stateDir = options?.stateDir ?? (
      options?.geminiDir && !pathsEqual(options.geminiDir, defaultGeminiDir)
        ? join(options.geminiDir, '.gravitybox_state')
        : defaultStateDir
    );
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

  setAutoRemotePricingSync(enabled: boolean): void {
    this.autoRemotePricingSync = enabled;
  }

  isAutoRemotePricingSyncEnabled(): boolean {
    return this.autoRemotePricingSync;
  }

  resetRemotePricingFailureCooldown(): boolean {
    if (!this.lastCheckSuccess && this.lastCheckAt > this.lastRemoteSyncAt && this.nextAutoSyncAt > 0) {
      this.nextAutoSyncAt = 0;
      return true;
    }
    return false;
  }

  getLastPricingCheckAt(): number {
    return Math.max(this.lastCheckAt, this.lastRemoteSyncAt);
  }

  setOnPricingUpdated(hook: ((info: { version?: string; healedCount?: number }) => void) | undefined): void {
    this.onPricingUpdatedHook = hook;
  }

  setOnAutoPricingSyncDue(hook?: () => void): void {
    this.onAutoPricingSyncDueHook = hook;
  }

  getPricingRevision(nowSec = Math.floor(Date.now() / 1000)): string {
    const windowSig = computeActivePricingWindowSignature(
      this.lastBillingPricingTable ?? DEFAULT_API_PRICES,
      nowSec,
    );
    return `${this.lastSyncedVersion || PRICING_METADATA.version}|${this.lastSyncedUpdatedAt || PRICING_METADATA.updatedAt}|${this.lastSyncedSha256}|${this.pricingRevisionSeq}|${windowSig}`;
  }

  /** 动态更新当前官方 Antigravity 包含模型列表（含可选未计价实时模型列表），用于价格基准展示过滤与状态计数。 */
  setActiveOfficialModels(
    modelIds: Iterable<string> | null,
    unpricedModelIds?: Iterable<string> | null,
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

  cachedPriceRef(price: ApiPricing): ApiPricing {
    const isFrozen = Object.isFrozen(price);
    if (isFrozen) {
      const hit = this.frozenPriceRefCache.get(price);
      if (hit) return hit;
    }
    const key = JSON.stringify(price);
    let ref = this.priceRefMap.get(key);
    if (!ref) {
      ref = Object.freeze(structuredClone(price));
      this.priceRefMap.set(key, ref);
    }
    if (isFrozen) {
      this.frozenPriceRefCache.set(price, ref);
    }
    return ref;
  }

  isUnpricedRateLock(value: { usd: number; price?: ApiPricing } | undefined): boolean {
    if (!value || !value.price) return true;
    return value.usd === 0 && isUnpricedZeroSentinel(value.price);
  }

  getSummaryCacheKey(accountId?: string, environmentId?: string, customRange?: CustomDateRange): string {
    const safePart = (raw: string): string => (raw.includes('|') ? encodeURIComponent(raw) : raw);
    const base = `${safePart(accountId || 'all')}|env:${safePart(environmentId || 'all')}`;
    return customRange ? `${base}|${formatCustomRangeCacheKey(customRange)}` : base;
  }

  buildReportCacheKey(parts: readonly string[]): string {
    return JSON.stringify(parts);
  }

  clearSummaryCache(): void {
    this.cachedSummariesByAccount.clear();
    this.insightsReportCache.clear();
    this.annualReportCache.clear();
    this.lastAggregationKeysByAccount.clear();
    this.customSummaryKeysOrder = [];
  }

  invalidateScanBaselines(options?: { resetArchivedFlush?: boolean }): void {
    this.lastLargeLedgerScanAtMs = 0;
    this.lastLargeLedgerScanMeta = null;
    this.lastSmallScanCache = null;
    if (options?.resetArchivedFlush) {
      this.archivedLedgerFlushedStamp = '';
      this.committedArchivedFileStamp = null;
    }
  }

  setSummaryCacheEntry(
    cacheKey: string,
    data: TokenUsageSummary,
    expiresAt: number,
    customRange?: CustomDateRange,
    meta?: { diskFingerprint?: string; pinnedAtMs?: number },
  ): void {
    this.cachedSummariesByAccount.set(cacheKey, {
      data,
      expiresAt,
      ...(meta?.diskFingerprint ? { diskFingerprint: meta.diskFingerprint } : {}),
      ...(meta?.pinnedAtMs ? { pinnedAtMs: meta.pinnedAtMs } : {}),
    });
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

  touchCustomSummaryCacheOrder(cacheKey: string): void {
    if (!cacheKey.includes('|custom:')) return;
    this.customSummaryKeysOrder = this.customSummaryKeysOrder.filter(k => k !== cacheKey);
    this.customSummaryKeysOrder.push(cacheKey);
  }

  buildLargeLedgerAggregationKey(
    revision: string,
    pricingWindowSig: string,
    rawPricing: Record<string, ApiPricingEntry>,
    accKey: string,
    envKey: string,
    skippedLargeRecords: number,
    customKey: string,
    liveFiles: string[] = [],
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

  setFileCacheEntry(dbPath: string, entry: FileCacheEntry): void {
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
          }),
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

  isLocalSourceFingerprintCommitted(fp: LocalSourceFingerprint): boolean {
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

  async readCurrentLedgerFileIdentity(): Promise<string | null> {
    try {
      const st = await lstat(this.ledger.path);
      return `${st.dev}:${st.ino}`;
    } catch {
      return null;
    }
  }

  resetInMemoryLedgerForExternalRestore(fileIdentity: string | null): void {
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

  /** In largeLedger mode, once events and source receipts are durably persisted to SQLite, compact bulky event arrays into lightweight file fingerprints. */
  compactFileCacheForLargeLedger(): void {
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

  normalizeArchivedDbKey(dbPath: string): { key: string; dirName: string } {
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

  setKnownAccounts(accounts: KnownAccountItem[]): void {
    this.knownAccounts = Array.isArray(accounts) ? accounts.filter(a => a && (a.id || a.email)) : [];
  }

  private sourceGenSlotKey(sourceId: string | undefined, generationIndex: number | undefined): string | null {
    if (!sourceId || typeof generationIndex !== 'number' || !Number.isFinite(generationIndex)) return null;
    return `${sourceId}\0${generationIndex}`;
  }

  setLedgerEventInMap(key: string, event: LedgerEvent): void {
    const prev = this.usageLedgerEvents.get(key);
    if (prev?.legacy_event_key && prev.legacy_event_key !== event.legacy_event_key) {
      const oldSet = this.legacyKeyIndex.get(prev.legacy_event_key);
      if (oldSet) {
        oldSet.delete(key);
        if (oldSet.size === 0) this.legacyKeyIndex.delete(prev.legacy_event_key);
      }
    }
    const prevSlot = prev ? this.sourceGenSlotKey(prev.source_id, prev.generation_index) : null;
    const nextSlot = this.sourceGenSlotKey(event.source_id, event.generation_index);
    if (prevSlot && prevSlot !== nextSlot) {
      const oldSlotSet = this.sourceGenIndex.get(prevSlot);
      if (oldSlotSet) {
        oldSlotSet.delete(key);
        if (oldSlotSet.size === 0) this.sourceGenIndex.delete(prevSlot);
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
    if (nextSlot) {
      let slotSet = this.sourceGenIndex.get(nextSlot);
      if (!slotSet) {
        slotSet = new Set<string>();
        this.sourceGenIndex.set(nextSlot, slotSet);
      }
      slotSet.add(key);
    }
  }

  deleteLedgerEventFromMap(key: string): void {
    const prev = this.usageLedgerEvents.get(key);
    if (prev?.legacy_event_key) {
      const oldSet = this.legacyKeyIndex.get(prev.legacy_event_key);
      if (oldSet) {
        oldSet.delete(key);
        if (oldSet.size === 0) this.legacyKeyIndex.delete(prev.legacy_event_key);
      }
    }
    const prevSlot = prev ? this.sourceGenSlotKey(prev.source_id, prev.generation_index) : null;
    if (prevSlot) {
      const oldSlotSet = this.sourceGenIndex.get(prevSlot);
      if (oldSlotSet) {
        oldSlotSet.delete(key);
        if (oldSlotSet.size === 0) this.sourceGenIndex.delete(prevSlot);
      }
    }
    this.usageLedgerEvents.delete(key);
  }

  clearLedgerEventsMap(): void {
    this.usageLedgerEvents.clear();
    this.legacyKeyIndex.clear();
    this.sourceGenIndex.clear();
  }

  getLedgerEventsBySourceGen(sourceId: string, generationIndex: number): Array<[string, LedgerEvent]> {
    const slot = this.sourceGenSlotKey(sourceId, generationIndex);
    if (!slot) return [];
    const keys = this.sourceGenIndex.get(slot);
    if (!keys || keys.size === 0) return [];
    const result: Array<[string, LedgerEvent]> = [];
    for (const candKey of keys) {
      const candEv = this.usageLedgerEvents.get(candKey);
      if (candEv) result.push([candKey, candEv]);
    }
    return result;
  }

  getRemoteSyncRevision(): number {
    return this.remoteSyncRevision;
  }

  invalidateCache(): void {
    this.clearSummaryCache();
    this.invalidateScanBaselines({ resetArchivedFlush: true });
    this.discoveredStats.clear();
  }

  /**
   * Evict in-memory fileCache entries containing unresolved placeholder/orchestrator models so
   * newly observed IDE or remote model mappings re-resolve historical sessions without restarting.
   */
  invalidateUnresolvedModelCache(): number {
    let invalidated = 0;
    for (const [dbPath, entry] of [...this.fileCache.entries()]) {
      const hasStaleModel = entry.events.some(
        ev => hasUnresolvedModelName(ev.model) || resolveDatabaseModelFullName(ev.model, null) !== ev.model,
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

  resolvePricing(
    pricingTable: Record<string, ApiPricingEntry>,
    modelName: string,
    timestampSeconds: number,
  ): ApiPricing | null {
    return resolvePricingFromTable(pricingTable, modelName, timestampSeconds);
  }

  calendarKey(): string {
    const d = new Date();
    return formatLocalDate(d) + ':' + d.getTimezoneOffset() + ':' + Intl.DateTimeFormat().resolvedOptions().timeZone + ':' + getActiveLocale();
  }

  withStickyPricingWarnings(warnings: string[]): string[] {
    if (!this.rateLocksFileFatal) return warnings;
    const fatalWarn = bt('usage.warn.rate_ledger_unreadable_stop');
    return warnings.includes(fatalWarn) ? warnings : [...warnings, fatalWarn];
  }

  resolvePricingTableFromRaw(
    raw: Record<string, ApiPricingEntry>,
    timestampSeconds = Math.floor(Date.now() / 1000),
    allowedKeys?: Set<string>,
  ): Record<string, ApiPricing> {
    return resolveRawPricingTable(raw, timestampSeconds, allowedKeys);
  }

  canonicalActivePricingKeys(modelIds?: Iterable<string> | null, extraKeys?: Iterable<string>): Set<string> {
    return computeCanonicalActivePricingKeys(modelIds !== undefined && modelIds !== null ? modelIds : this.activeOfficialModels, extraKeys);
  }

  pricingSyncStateSnapshot(): PricingSyncMutableState {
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

  applyPricingSyncState(next: PricingSyncMutableState): void {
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

  isAutoPricingNetworkDisabled(): boolean {
    return process.env.GRAVITYBOX_DISABLE_AUTO_PRICING_NETWORK === '1';
  }

  releaseSnapshot(id: string): void {
    const snapshot = this.snapshots.get(id);
    if (snapshot) {
      snapshot.pins = Math.max(0, snapshot.pins - 1);
      snapshot.expires = Date.now() + 600000;
    }
    this.pruneSnapshots();
  }

  pruneSnapshots(): void {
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

  computeEventsDigest(events: readonly GenerationEvent[]): string {
    return computeUsageEventsDigest(events, this.rateLocks);
  }

  cancelRead(): boolean {
    this.scanAbort?.abort(new Error(bt('usage.err.read_cancelled')));
    return !!this.scanAbort;
  }
}
