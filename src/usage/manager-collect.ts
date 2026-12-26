import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { bt } from '../i18n.js';
import { getModelMappingEpoch } from '../model-catalog.js';
import { computeActivePricingWindowSignature } from '../pricing.js';
import { MAX_ACTIVE_SCAN_WORKERS } from '../sqlite-read.js';
import { buildPricingWarningCodes } from '../usage-report.js';
import {
  discoverDatabaseFiles as discoverDatabaseFilesInDir,
  scanDatabaseEvents as scanDatabaseEventsWithContext,
  type UsageScanContext,
} from '../usage-scanner.js';
import { formatCustomRangeCacheKey } from '../usage-speed.js';
import {
  isFileCacheEntryReusable,
  type CustomDateRange,
  type GenerationEvent,
  type TokenUsageSummary,
} from '../usage-types.js';
import type {
  ArchivedDbEntry,
  DatabaseScanResult,
  UsageManagerHost,
} from './manager-types.js';
import {
  canSkipArchivedEventsParse,
  computeArchivedEventsFileStamp,
} from './manager-persistence.js';
import { hydrateLoadedLedgerEvents } from './manager-ledger-sync.js';
import { computeSummaryDiskFingerprint, SUMMARY_DISK_REUSE_WINDOW_MS } from './summary-disk-fingerprint.js';

export interface CollectScanPhaseContext {
  currentMappingEpoch: number;
  accKey: string;
  envKey: string;
  customKey: string;
  cacheKey: string;
  reuseRecentLargeScan: boolean;
  reusedSmallScan: boolean;
  allEvents: GenerationEvent[];
  dbPaths: string[];
  liveFileNames: string[];
  archivedDbCount: number;
  archivedStampParts: string[];
  archivedStamp: string;
  shouldFlushArchivedToLargeLedger: boolean;
  generationsScanned: number;
  skippedLargeRecords: number;
  failedDatabasesCount: number;
  cachedDatabasesCount: number;
  diagnostics: NonNullable<TokenUsageSummary['database_diagnostics']>;
  allCacheHits: boolean;
  clearedMemoryDuringLargeScan: boolean;
  liveEventsCount: number;
  precomputedEventsDigest?: string;
}

export type CollectScanPhaseOutcome =
  | { kind: 'summary'; summary: TokenUsageSummary }
  | { kind: 'continue'; ctx: CollectScanPhaseContext; runLargeLedgerAggregate: () => Promise<TokenUsageSummary | null>; buildReportIngestionSummary: () => TokenUsageSummary };

/**
 * 发现全部会话数据库；修改时间仅决定读取顺序，默认不截断统计范围。
 */
export async function discoverDatabaseFiles(
  host: UsageManagerHost,
  maxFiles = Number.POSITIVE_INFINITY,
): Promise<string[]> {
  const res = await discoverDatabaseFilesInDir(host.geminiDir, host.dataDirectoryNames, host.discoveredStats, maxFiles);
  host.discoveryErrors = res.errors;
  host.lastDiscoveredDatabaseCount = res.discoveredCount;
  return res.paths;
}

export function createScanContext(host: UsageManagerHost): UsageScanContext {
  return {
    discoveredStats: host.discoveredStats,
    fileCache: host.fileCache,
    setFileCacheEntry: (dbPath, entry) => host.setFileCacheEntry(dbPath, entry),
    markFileCacheDirty: () => { host.fileCacheDirty = true; },
    lookupObservedContext: (ts) => host.lookupObservedContext(ts),
    loadUsageLedger: () => host.loadUsageLedger(),
    upsertLedger: (event) => host.upsertLedger(event),
    getLedgerEvent: (eventKey) => host.usageLedgerEvents.get(eventKey),
    allowLedgerFlushedCacheHit: (fp) => Boolean(
      host.largeLedger &&
      !host.ledgerUnavailable &&
      host.largeLedgerBaselinePresent &&
      host.isLocalSourceFingerprintCommitted(fp),
    ),
  };
}

/**
 * 解析单数据库中的 Token 生成事件（按文件 mtimeMs、size 与 WAL 变动增量缓存；遇并发读写或新建初始化库自动退避重试）
 */
export async function scanDatabaseEvents(
  host: UsageManagerHost,
  dbPath: string,
  bypassCache = false,
  signal?: AbortSignal,
): Promise<DatabaseScanResult> {
  const res = await scanDatabaseEventsWithContext(createScanContext(host), dbPath, bypassCache, signal);
  host.recordExcludedForkedClones(dbPath, res.excludedForkedGenIndices);
  return res;
}

function classifyScanErrorCategory(message = ''): string {
  if (/取消|超过预算|整体预算|总账操作超时|bounded read budget|30-second total budget|cancel|timeout|aborted/i.test(message)) {
    return bt('usage.diag.cancelled_or_budget');
  }
  if (/时间|timestamp/i.test(message)) return bt('usage.diag.incomplete_time');
  if (/unable to open|permission|denied|not permitted/i.test(message)) return bt('usage.diag.cannot_open');
  if (/no such table|no such column/i.test(message)) return bt('usage.diag.unsupported_schema');
  if (/locked|busy/i.test(message)) return bt('usage.diag.db_busy');
  if (/maxBuffer|stdout.*length|单批|batch budget|超出/i.test(message)) return bt('usage.diag.batch_budget');
  if (/malformed|not a database/i.test(message)) return bt('usage.diag.corrupt_format');
  return bt('usage.diag.incomplete');
}

export async function runCollectScanPhase(
  host: UsageManagerHost,
  params: {
    forceRefresh: boolean;
    accountId?: string;
    environmentId?: string;
    customRange?: CustomDateRange;
    requestSignal?: AbortSignal;
    reportIngestionOnly: boolean;
  },
): Promise<CollectScanPhaseOutcome> {
  const { forceRefresh, accountId, environmentId, customRange, requestSignal, reportIngestionOnly } = params;
  const currentMappingEpoch = getModelMappingEpoch();
  if (currentMappingEpoch !== host.lastScanMappingEpoch) {
    host.lastScanMappingEpoch = currentMappingEpoch;
    host.invalidateUnresolvedModelCache();
    host.clearSummaryCache();
    host.invalidateScanBaselines();
  }
  const accKey = accountId || 'all';
  const envKey = environmentId || 'all';
  const customKey = customRange ? formatCustomRangeCacheKey(customRange) : '';
  const cacheKey = host.getSummaryCacheKey(accKey, envKey, customRange);
  const nowMs = Date.now();
  const cachedByAcc = host.cachedSummariesByAccount.get(cacheKey);
  if (
    !forceRefresh &&
    cachedByAcc &&
    nowMs < cachedByAcc.expiresAt &&
    host.periodKey === host.calendarKey() &&
    cachedByAcc.data.failed_databases_count === 0 &&
    (cachedByAcc.data.remote_sync_revision ?? 0) === host.remoteSyncRevision
  ) {
    host.touchCustomSummaryCacheOrder(cacheKey);
    return { kind: 'summary', summary: cachedByAcc.data };
  }
  const existingSnapForDiskReuse = cachedByAcc?.data.snapshot_id
    ? host.snapshots.get(cachedByAcc.data.snapshot_id)
    : undefined;
  if (
    !forceRefresh &&
    !reportIngestionOnly &&
    cachedByAcc?.diskFingerprint &&
    cachedByAcc.pinnedAtMs &&
    nowMs - cachedByAcc.pinnedAtMs < SUMMARY_DISK_REUSE_WINDOW_MS &&
    existingSnapForDiskReuse &&
    existingSnapForDiskReuse.expires > nowMs + 60_000 &&
    host.periodKey === host.calendarKey() &&
    cachedByAcc.data.failed_databases_count === 0 &&
    !host.ledgerUnavailable &&
    !host.ledgerCorrupt &&
    !host.usageLedgerDirty &&
    host.pendingLedgerEvents.size === 0 &&
    !host.scanInFlight &&
    (cachedByAcc.data.remote_sync_revision ?? 0) === host.remoteSyncRevision
  ) {
    const probePaths = await discoverDatabaseFiles(host);
    const probeFp = await computeSummaryDiskFingerprint(host, probePaths, currentMappingEpoch);
    if (probeFp === cachedByAcc.diskFingerprint) {
      cachedByAcc.expiresAt = Date.now() + 30_000;
      host.touchCustomSummaryCacheOrder(cacheKey);
      return { kind: 'summary', summary: cachedByAcc.data };
    }
    host.invalidateScanBaselines();
    if (!host.largeLedger && !host.usageLedgerDirty && host.pendingLedgerEvents.size === 0) {
      host.usageLedgerLoaded = false;
    }
  }

  await host.loadPersistentFileCache();
  if (forceRefresh && host.ledgerUnavailable && !host.ledgerCorrupt) {
    host.ledgerUnavailable = false;
    for (const warning of host.storageWarnings) {
      if (/用量总账未能保存|Failed to save usage ledger/i.test(warning)) {
        host.storageWarnings.delete(warning);
      }
    }
  }

  const canReuseLargeScan = (tsMs: number): boolean => Boolean(
    !forceRefresh &&
    host.largeLedger &&
    host.largeLedgerBaselinePresent &&
    !host.ledgerUnavailable &&
    host.lastLargeLedgerScanMeta &&
    host.lastLargeLedgerScanMeta.failedDatabasesCount === 0 &&
    host.lastLargeLedgerScanMeta.skippedLargeRecords === 0 &&
    (tsMs - host.lastLargeLedgerScanAtMs) < 30_000,
  );
  const canReuseSmallScan = (tsMs: number): boolean => Boolean(
    !forceRefresh &&
    !host.largeLedger &&
    !host.ledgerUnavailable &&
    !host.usageLedgerDirty &&
    host.lastSmallScanCache &&
    host.lastSmallScanCache.failedDatabasesCount === 0 &&
    host.lastSmallScanCache.skippedLargeRecords === 0 &&
    host.lastSmallScanCache.remoteSyncRevision === host.remoteSyncRevision &&
    host.lastSmallScanCache.mappingEpoch === currentMappingEpoch &&
    host.periodKey === host.calendarKey() &&
    (tsMs - host.lastSmallScanCache.scannedAtMs) < 30_000,
  );

  // 若已有并发扫盘在进行，且当前并非需要覆盖的非强制强制冲突，等待该单飞扫盘结束再复用结果
  while (host.scanInFlight && (!forceRefresh || host.scanInFlight.forced)) {
    await host.scanInFlight.promise.catch(() => {});
    if (canReuseLargeScan(Date.now()) || canReuseSmallScan(Date.now())) break;
  }
  if (host.scanInFlight && forceRefresh && !host.scanInFlight.forced) {
    await host.scanInFlight.promise.catch(() => {});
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
    const meta = host.lastLargeLedgerScanMeta!;
    liveFileNames = meta.liveFiles;
    archivedDbCount = meta.archivedDbCount;
    generationsScanned = meta.generationsScanned;
    skippedLargeRecords = meta.skippedLargeRecords;
    failedDatabasesCount = meta.failedDatabasesCount;
    diagnostics = meta.diagnostics;
    allCacheHits = true;
  } else if (reuseRecentSmallScan) {
    const snap = host.lastSmallScanCache!;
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
    if (snap.rateLocksRevision === host.rateLocksRevision && snap.pricingRevision === host.getPricingRevision()) {
      precomputedEventsDigest = snap.eventsDigest;
    }
    reusedSmallScan = true;
  } else {
    const abort = new AbortController();
    host.scanAbort = abort;
    const timer = setTimeout(() => abort.abort(new Error(bt('usage.err.read_timeout_budget'))), 30000);
    timer.unref();
    let releaseScan!: () => void;
    const scanGate = new Promise<void>(resolve => { releaseScan = resolve; });
    const scanEntry = { promise: scanGate, forced: forceRefresh };
    host.scanInFlight = scanEntry;
    try {
      const signal = abort.signal;
      if (forceRefresh || host.fileCache.size > 0 || host.largeLedger) {
        await host.refreshCommittedLocalSourceReceipts();
        await host.loadUsageLedger();
      }
      dbPaths = await host.discoverDatabaseFiles();
      liveFileNames = dbPaths.map(p => basename(p));
      failedDatabasesCount = host.discoveryErrors.length;
      diagnostics = [...host.discoveryErrors];

      let nextDatabase = 0;
      allCacheHits = dbPaths.length > 0;
      let flushGate: Promise<void> = Promise.resolve();
      const runBatchFlush = (fn: () => Promise<void>): Promise<void> => {
        const next = flushGate.catch(() => {}).then(fn);
        flushGate = next;
        return next;
      };
      // 派发协程上限设为 MAX_ACTIVE_SCAN_WORKERS * 4（3 活跃 + 最多 9 排队轻量路径占位，不预读 BLOB），
      // 吸收主线程扫后 lstat/protobuf 处理窗口，确保 sqlite-read.ts 的 pendingScanTasks 在多库冷扫期间持续有待接力任务，
      // Worker 完成单库后零销毁接管下一库（实际并发 Worker 仍由 MAX_ACTIVE_SCAN_WORKERS 严格限流）。
      await Promise.all(Array.from({ length: Math.min(dbPaths.length, MAX_ACTIVE_SCAN_WORKERS * 4) }, async () => {
        while (nextDatabase < dbPaths.length) {
          if (signal.aborted) { allCacheHits = false; break; }
          const p = dbPaths[nextDatabase++]!;
          // forceRefresh 绕过内存摘要 TTL 并重新读取目录与全部 .db/.db-wal 物理 stat；
          // 对物理指纹完全一致且无错误的历史静态库直接命中 fileCache，消除全盘冷重扫引发的 30s 超时。
          const cachedEntry = host.fileCache.get(p);
          const bypassFileCache = Boolean(
            cachedEntry && (
              !isFileCacheEntryReusable(cachedEntry) ||
              (forceRefresh && (cachedEntry.skippedLargeRecords ?? 0) > 0)
            ),
          );
          const res = await host.scanDatabaseEvents(p, bypassFileCache, signal);
          host.recordExcludedForkedClones(p, res.excludedForkedGenIndices);
          if (!res.cacheHit) allCacheHits = false;
          const sourceCommitted = Boolean(
            res.sourceReceipt &&
            host.isLocalSourceFingerprintCommitted({
              sourceId: res.sourceReceipt.source_id,
              mtimeMs: res.sourceReceipt.mtime_ms,
              size: res.sourceReceipt.size,
              walMtimeMs: res.sourceReceipt.wal_mtime_ms,
              walSize: res.sourceReceipt.wal_size,
              projectionVersion: res.sourceReceipt.projection_version,
            }),
          );
          if (host.largeLedger && !host.ledgerUnavailable) {
            if (!sourceCommitted) {
              for (const event of res.events) host.upsertLedger(event);
              if (!res.hasError && res.skippedLargeRecords === 0 && res.sourceReceipt) {
                host.pendingLocalSourceReceipts.set(res.sourceReceipt.source_id, res.sourceReceipt);
                host.usageLedgerDirty = true;
              }
            }
            if (host.pendingLedgerEvents.size >= 10_000) {
              await runBatchFlush(async () => {
                if (host.pendingLedgerEvents.size < 10_000 || host.ledgerUnavailable) return;
                await host.saveUsageLedger();
                if (!host.ledgerUnavailable) {
                  host.clearLedgerEventsMap();
                  clearedMemoryDuringLargeScan = true;
                }
              });
            }
          } else {
            for (const ev of res.events) allEvents.push(ev);
            if (!res.hasError && res.skippedLargeRecords === 0 && res.sourceReceipt && !sourceCommitted) {
              host.pendingLocalSourceReceipts.set(res.sourceReceipt.source_id, res.sourceReceipt);
              host.usageLedgerDirty = true;
            }
            if (allEvents.length > 50_000 && !host.ledgerUnavailable) {
              await runBatchFlush(async () => {
                if (allEvents.length <= 50_000 || host.ledgerUnavailable) return;
                await host.loadUsageLedger();
                if (!host.ledgerUnavailable) {
                  host.largeLedger = true;
                  const batch = allEvents.splice(0, allEvents.length);
                  for (const event of batch) host.upsertLedger(event);
                  await host.saveUsageLedger();
                  if (host.ledgerUnavailable) {
                    for (const ev of batch) {
                      if (!ev.event_key || !host.pendingLedgerEvents.has(ev.event_key)) allEvents.push(ev);
                    }
                  } else {
                    host.clearLedgerEventsMap();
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
          const cached = host.fileCache.get(p);
          diagnostics.push({
            id: createHash('sha256').update(p).digest('hex').slice(0, 10),
            state: res.hasError ? (res.events.length ? 'cached_or_partial' : 'failed') : 'read',
            category: res.hasError ? classifyScanErrorCategory(res.error) : bt('usage.diag.read'),
            lastSuccessAt: cached?.lastSuccessAt,
          });
        }
      }));
      await flushGate.catch(() => {});
      if (host.ledgerUnavailable && host.pendingLedgerEvents.size > 0) {
        for (const ev of host.pendingLedgerEvents.values()) allEvents.push(ev);
      }

      for (const path of dbPaths.slice(nextDatabase)) {
        allCacheHits = false;
        const cached = host.fileCache.get(path);
        failedDatabasesCount++;
        if (cached) {
          for (const ev of cached.events) allEvents.push(ev);
          cachedDatabasesCount++;
          generationsScanned += cached.generationsScanned;
          skippedLargeRecords += cached.skippedLargeRecords;
        }
        diagnostics.push({
          id: createHash('sha256').update(path).digest('hex').slice(0, 10),
          state: cached ? 'cached_or_partial' : 'failed',
          category: bt('usage.diag.cancelled_or_budget'),
          lastSuccessAt: cached?.lastSuccessAt,
        });
      }

      await host.loadUsageLedger();
      if (!(await canSkipArchivedEventsParse(host))) {
        await host.loadArchivedEvents();
      }
      await host.purgePendingForkedClones();

      if (host.archivedByDb.size > 0) {
        const allowedDirs = new Set<string>(host.dataDirectoryNames);
        const liveDbKeys = new Set(dbPaths.map(p => host.normalizeArchivedDbKey(p).key));
        const activeArchEntries: Array<[string, ArchivedDbEntry]> = [];
        for (const [archKey, archEntry] of host.archivedByDb.entries()) {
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
          host.largeLedger &&
          !host.ledgerUnavailable &&
          host.largeLedgerBaselinePresent &&
          archivedStamp.length > 0 &&
          archivedStamp === host.archivedLedgerFlushedStamp,
        );
        if (!skipLargeArchivedPush) {
          shouldFlushArchivedToLargeLedger = Boolean(host.largeLedger && !host.ledgerUnavailable && archivedStamp.length > 0);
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
      if (host.largeLedger && !host.ledgerUnavailable) {
        for (const event of allEvents) host.upsertLedger(event);
        const pendingArchivedFileStamp = shouldFlushArchivedToLargeLedger && archivedStamp
          ? (await computeArchivedEventsFileStamp(host.archivedEventsPath)) ?? undefined
          : undefined;
        await host.saveUsageLedger(undefined, pendingArchivedFileStamp);
        if (!host.ledgerUnavailable) {
          host.largeLedgerBaselinePresent = true;
          host.compactFileCacheForLargeLedger();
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
        void host.savePersistentFileCache();
      }
    } finally {
      clearTimeout(timer);
      if (host.scanAbort === abort) host.scanAbort = undefined;
      if (host.scanInFlight === scanEntry) host.scanInFlight = undefined;
      releaseScan();
    }
  }

  if (host.autoRemotePricingSync && !host.isAutoPricingNetworkDisabled() && Date.now() >= host.nextAutoSyncAt) {
    if (host.onAutoPricingSyncDueHook) {
      host.onAutoPricingSyncDueHook();
    } else {
      void host.syncRemotePricing(undefined, false).catch(() => {});
    }
  }

  const buildReportIngestionSummary = (): TokenUsageSummary => {
    const prior = host.cachedSummariesByAccount.get(cacheKey)?.data;
    const effectiveDbCount = reuseRecentLargeScan ? host.lastLargeLedgerScanMeta!.dbPathsCount : dbPaths.length;
    const effectiveDiscoveredBase = reuseRecentLargeScan
      ? host.lastLargeLedgerScanMeta!.lastDiscoveredDatabaseCount
      : (host.lastDiscoveredDatabaseCount || dbPaths.length);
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
  };

  const runLargeLedgerAggregate = async (): Promise<TokenUsageSummary | null> => {
    if (!reuseRecentLargeScan && !host.lastLargeLedgerScanMeta) {
      void host.savePersistentFileCache();
      for (const event of allEvents) host.upsertLedger(event);
      const pendingArchivedFileStamp = shouldFlushArchivedToLargeLedger && archivedStamp
        ? (await computeArchivedEventsFileStamp(host.archivedEventsPath)) ?? undefined
        : undefined;
      await host.saveUsageLedger(undefined, pendingArchivedFileStamp);
      if (host.ledgerUnavailable) {
        const existingKeys = new Set(allEvents.map(ev => ev.event_key).filter(Boolean));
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
      const existingKeys = new Set(allEvents.map(ev => ev.event_key).filter(Boolean));
      for (const ev of host.pendingLedgerEvents.values()) {
        if (!ev.event_key || !existingKeys.has(ev.event_key)) allEvents.push(ev);
      }
      return null;
    }
    const rawPricing = await host.getBillingPricingTable();
    if (host.rateLocksUnavailable && !host.pricingWarnings.some(w => /费率账本|rate ledger/i.test(w))) {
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
      : (host.lastDiscoveredDatabaseCount || dbPaths.length);
    const totalScanned = effectiveDbCount + archivedDbCount;
    const totalDiscovered = effectiveDiscoveredBase + archivedDbCount;
    if (
      prior &&
      existingSnapshot?.ledger &&
      host.lastAggregationKeysByAccount.get(cacheKey) === aggregateKey &&
      await host.ledger.renew(existingSnapshot.ledger)
    ) {
      const reusedWarnings = [...host.pricingWarnings, ...host.storageWarnings];
      const availability = failedDatabasesCount > 0 || skippedLargeRecords > 0 || host.storageWarnings.size > 0 || prior.unknown_time_records || prior.historical_amount_receipts?.unmatchedCount ? 'partial' : 'complete';
      const hasReadError = host.ledgerCorrupt || host.archivedUnavailable || failedDatabasesCount > 0 || skippedLargeRecords > 0 || (prior.unknown_time_records ?? 0) > 0;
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
      const reuseFp = failedDatabasesCount === 0 && host.discoveryErrors.length === 0
        ? await computeSummaryDiskFingerprint(host, activeDbPaths, currentMappingEpoch)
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
    const aggregated = await host.ledger.aggregate({
      prices: rawPricing,
      accountId,
      environmentId: envKey,
      environments: host.onlineRemoteEnvironments,
      remoteSyncRevision: host.remoteSyncRevision,
      accounts: host.knownAccounts,
      liveFiles: liveFileNames,
      now: Math.floor(Date.now() / 1000),
      ...(customRange ? { customRange } : {}),
    }, requestSignal ? { signal: requestSignal } : undefined);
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
    if (aggregated.ledger_review_records) largeStorageWarnings.add(bt('usage.warn.ledger_review_needed'));
    const largeWarnings = [...host.pricingWarnings, ...largeStorageWarnings];
    const availability = failedDatabasesCount > 0 || skippedLargeRecords > 0 || largeStorageWarnings.size > 0 || aggregated.unknown_time_records || aggregated.historical_amount_receipts?.unmatchedCount ? 'partial' : 'complete';
    const hasReadError = host.ledgerCorrupt || host.archivedUnavailable || failedDatabasesCount > 0 || skippedLargeRecords > 0 || (aggregated.unknown_time_records ?? 0) > 0;
    const aggPublic: typeof aggregated & { healed_unpriced_count?: number; legacy_import_pending?: boolean } = { ...aggregated };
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
    const diskFp = failedDatabasesCount === 0 && host.discoveryErrors.length === 0
      ? await computeSummaryDiskFingerprint(host, activeDbPaths, currentMappingEpoch)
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
  };

  if (host.largeLedger && !host.ledgerUnavailable) {
    if (reportIngestionOnly) {
      await host.syncLoadedLedgerWatermarks();
      host.clearLedgerEventsMap();
      return { kind: 'summary', summary: buildReportIngestionSummary() };
    }
    const largeResult = await runLargeLedgerAggregate();
    if (largeResult) return { kind: 'summary', summary: largeResult };
  }

  return {
    kind: 'continue',
    ctx: {
      currentMappingEpoch,
      accKey,
      envKey,
      customKey,
      cacheKey,
      reuseRecentLargeScan,
      reusedSmallScan,
      allEvents,
      dbPaths,
      liveFileNames,
      archivedDbCount,
      archivedStampParts,
      archivedStamp,
      shouldFlushArchivedToLargeLedger,
      generationsScanned,
      skippedLargeRecords,
      failedDatabasesCount,
      cachedDatabasesCount,
      diagnostics,
      allCacheHits,
      clearedMemoryDuringLargeScan,
      liveEventsCount,
      precomputedEventsDigest,
    },
    runLargeLedgerAggregate,
    buildReportIngestionSummary,
  };
}
