import { basename } from 'node:path';
import { USAGE_DATA_DIRECTORY_NAMES, type UsageDataDirectoryName } from '../application-target.js';
import type { ApiPricingEntry } from '../pricing.js';
import { getCachedPricingTableDigest } from '../usage-pricing.js';
import {
  hasUnresolvedModelName,
  isFileCacheEntryReusable,
  type CustomDateRange,
  type FileCacheEntry,
  type TokenUsageSummary,
} from '../usage-types.js';
import { resolveHydratedModelInfo } from './model-hydration-cache.js';
import {
  MAX_CUSTOM_SUMMARY_CACHE_ENTRIES,
  type KnownAccountItem,
  type LocalSourceFingerprint,
  type SummaryCacheEntry,
  type UsageSnapshotEntry,
} from './manager-types.js';

export interface UsageManagerCacheState {
  cachedSummariesByAccount: Map<string, SummaryCacheEntry>;
  lastAggregationKeysByAccount: Map<string, string>;
  customSummaryKeysOrder: string[];
  snapshots: Map<string, UsageSnapshotEntry>;
  fileCache: Map<string, FileCacheEntry>;
  totalCachedEvents: number;
  fileCacheDirty: boolean;
  largeLedger: boolean;
  ledgerUnavailable: boolean;
  largeLedgerBaselinePresent: boolean;
  knownAccounts: KnownAccountItem[];
  remoteSyncRevision: number;
  onlineRemoteEnvSig: string;
  calendarKey(): string;
  clearSummaryCache(): void;
  invalidateScanBaselines(options?: { resetArchivedFlush?: boolean }): void;
  isLocalSourceFingerprintCommitted(fp: LocalSourceFingerprint): boolean;
}

export function setSummaryCacheEntryOnState(
  state: UsageManagerCacheState,
  cacheKey: string,
  data: TokenUsageSummary,
  expiresAt: number,
  customRange?: CustomDateRange,
  meta?: { diskFingerprint?: string; pinnedAtMs?: number },
): void {
  state.cachedSummariesByAccount.set(cacheKey, {
    data,
    expiresAt,
    ...(meta?.diskFingerprint ? { diskFingerprint: meta.diskFingerprint } : {}),
    ...(meta?.pinnedAtMs ? { pinnedAtMs: meta.pinnedAtMs } : {}),
  });
  if (customRange || cacheKey.includes('|custom:')) {
    state.customSummaryKeysOrder = state.customSummaryKeysOrder.filter((k) => k !== cacheKey);
    state.customSummaryKeysOrder.push(cacheKey);
    while (state.customSummaryKeysOrder.length > MAX_CUSTOM_SUMMARY_CACHE_ENTRIES) {
      const evictedKey = state.customSummaryKeysOrder.shift();
      if (!evictedKey) break;
      const evicted = state.cachedSummariesByAccount.get(evictedKey);
      state.cachedSummariesByAccount.delete(evictedKey);
      state.lastAggregationKeysByAccount.delete(evictedKey);
      const snapId = evicted?.data.snapshot_id;
      if (snapId) {
        const snap = state.snapshots.get(snapId);
        if (snap && snap.pins === 0) {
          state.snapshots.delete(snapId);
        }
      }
    }
  }
}

export function touchCustomSummaryCacheOrderOnState(
  state: Pick<UsageManagerCacheState, 'customSummaryKeysOrder'>,
  cacheKey: string,
): void {
  if (!cacheKey.includes('|custom:')) return;
  state.customSummaryKeysOrder = state.customSummaryKeysOrder.filter((k) => k !== cacheKey);
  state.customSummaryKeysOrder.push(cacheKey);
}

export function buildLargeLedgerAggregationKeyForState(
  state: Pick<UsageManagerCacheState, 'calendarKey' | 'knownAccounts' | 'remoteSyncRevision' | 'onlineRemoteEnvSig'>,
  revision: string,
  pricingWindowSig: string,
  rawPricing: Record<string, ApiPricingEntry>,
  accKey: string,
  envKey: string,
  skippedLargeRecords: number,
  customKey: string,
  liveFiles: string[] = [],
): string {
  const sortedLiveFiles = [...new Set(liveFiles.filter((f) => typeof f === 'string' && f.trim().length > 0))].sort();
  return JSON.stringify([
    revision,
    state.calendarKey(),
    pricingWindowSig,
    getCachedPricingTableDigest(rawPricing),
    accKey,
    envKey,
    state.knownAccounts,
    state.remoteSyncRevision,
    state.onlineRemoteEnvSig,
    skippedLargeRecords,
    customKey,
    sortedLiveFiles,
  ]);
}

export function setFileCacheEntryOnState(state: UsageManagerCacheState, dbPath: string, entry: FileCacheEntry): void {
  const existing = state.fileCache.get(dbPath);
  if (existing) {
    state.totalCachedEvents -= existing.events.length;
  } else if (state.fileCache.size >= 2000) {
    const oldestKey = state.fileCache.keys().next().value;
    if (oldestKey) {
      const evicted = state.fileCache.get(oldestKey);
      if (evicted) state.totalCachedEvents -= evicted.events.length;
      state.fileCache.delete(oldestKey);
    }
  }
  if (state.totalCachedEvents > 50_000) {
    const canCompactToFingerprint = Boolean(
      state.largeLedger && !state.ledgerUnavailable && state.largeLedgerBaselinePresent,
    );
    for (const [key, value] of state.fileCache) {
      if (state.totalCachedEvents <= 50_000) break;
      if (key === dbPath || value.events.length === 0) continue;
      const resolvedSourceId = value.sourceId || value.events[0]?.source_id;
      const isCommitted = Boolean(
        resolvedSourceId &&
          state.isLocalSourceFingerprintCommitted({
            sourceId: resolvedSourceId,
            mtimeMs: value.mtimeMs,
            size: value.size,
            walMtimeMs: value.walMtimeMs,
            walSize: value.walSize,
            projectionVersion: value.projectionVersion ?? 0,
          }),
      );
      if (
        canCompactToFingerprint &&
        resolvedSourceId &&
        isCommitted &&
        (value.skippedLargeRecords ?? 0) === 0 &&
        isFileCacheEntryReusable(value)
      ) {
        state.totalCachedEvents -= value.events.length;
        state.fileCache.set(key, {
          ...value,
          events: [],
          sourceId: resolvedSourceId,
          ledgerFlushed: true,
        });
        state.fileCacheDirty = true;
      } else {
        state.fileCache.delete(key);
        state.totalCachedEvents -= value.events.length;
      }
    }
  }
  state.fileCache.set(dbPath, entry);
  state.totalCachedEvents += entry.events.length;
}

export function compactFileCacheForLargeLedgerOnState(state: UsageManagerCacheState): void {
  if (!state.largeLedger || state.ledgerUnavailable || !state.largeLedgerBaselinePresent) return;
  let compacted = false;
  for (const [key, value] of state.fileCache.entries()) {
    if (value.ledgerFlushed || value.events.length === 0) continue;
    if ((value.skippedLargeRecords ?? 0) > 0 || !isFileCacheEntryReusable(value)) continue;
    const resolvedSourceId = value.sourceId || value.events[0]?.source_id;
    if (!resolvedSourceId) continue;
    if (
      !state.isLocalSourceFingerprintCommitted({
        sourceId: resolvedSourceId,
        mtimeMs: value.mtimeMs,
        size: value.size,
        walMtimeMs: value.walMtimeMs,
        walSize: value.walSize,
        projectionVersion: value.projectionVersion ?? 0,
      })
    ) {
      continue;
    }
    state.totalCachedEvents = Math.max(0, state.totalCachedEvents - value.events.length);
    state.fileCache.set(key, {
      ...value,
      events: [],
      sourceId: resolvedSourceId,
      ledgerFlushed: true,
    });
    compacted = true;
  }
  if (compacted) {
    state.fileCacheDirty = true;
  }
}

export function normalizeArchivedDbKeyPath(dbPath: string): { key: string; dirName: string } {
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

export function invalidateUnresolvedModelCacheOnState(state: UsageManagerCacheState): number {
  let invalidated = 0;
  for (const [dbPath, entry] of [...state.fileCache.entries()]) {
    const hasStaleModel = entry.events.some(
      (ev) => hasUnresolvedModelName(ev.model) || resolveHydratedModelInfo(ev.model).resolved !== ev.model,
    );
    if (!hasStaleModel) continue;
    state.fileCache.delete(dbPath);
    state.totalCachedEvents = Math.max(0, state.totalCachedEvents - entry.events.length);
    invalidated++;
  }
  if (invalidated > 0) {
    state.fileCacheDirty = true;
    state.clearSummaryCache();
    state.invalidateScanBaselines();
  }
  return invalidated;
}

export function pruneSnapshotsOnState(
  state: Pick<UsageManagerCacheState, 'snapshots' | 'cachedSummariesByAccount'>,
): void {
  const now = Date.now();
  const activeSummarySnapshotIds = new Set<string>();
  for (const entry of state.cachedSummariesByAccount.values()) {
    if (entry.expiresAt > now && entry.data.snapshot_id) {
      activeSummarySnapshotIds.add(entry.data.snapshot_id);
    }
  }
  const maxUnpinned = Math.max(16, MAX_CUSTOM_SUMMARY_CACHE_ENTRIES + 8);
  for (const [id, snapshot] of state.snapshots) {
    if (snapshot.expires < now) {
      state.snapshots.delete(id);
    } else if (snapshot.pins === 0 && !activeSummarySnapshotIds.has(id) && state.snapshots.size > maxUnpinned) {
      state.snapshots.delete(id);
    }
  }
}

export function releaseSnapshotOnState(
  state: Pick<UsageManagerCacheState, 'snapshots' | 'cachedSummariesByAccount'>,
  id: string,
): void {
  const snapshot = state.snapshots.get(id);
  if (snapshot) {
    snapshot.pins = Math.max(0, snapshot.pins - 1);
    snapshot.expires = Date.now() + 600000;
  }
  pruneSnapshotsOnState(state);
}
