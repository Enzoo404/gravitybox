import { readFileSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { warnThrottled } from '../diag-log.js';
import { atomicJson, atomicText } from '../files.js';
import { bt } from '../i18n.js';
import { extractThinkingEffort, normalizeThinkingEffort } from '../model-identity.js';
import {
  calculateEstimatedUsd,
  resolveContextTierPricing,
  type ApiPricing,
} from '../pricing.js';
import { isUnpricedZeroSentinel } from '../usage-aggregate.js';
import {
  hasUnresolvedModelName,
  isFileCacheEntryReusable,
  resolveDatabaseModelFullName,
  type FileCacheEntry,
  type GenerationEvent,
} from '../usage-types.js';
import {
  createAbortError,
  type AccountContextInput,
  type ObservationTimelineEntry,
  type RateLockValue,
  type UsageManagerHost,
} from './manager-types.js';

interface RawRateLockFileEntry {
  usd?: unknown;
  price?: ApiPricing;
  p?: unknown;
}

interface RawRateLocksFile {
  version?: unknown;
  profiles?: unknown;
  entries?: Record<string, RawRateLockFileEntry>;
}

interface RawPersistentFileCache {
  version?: unknown;
  entries?: Record<string, unknown>;
}

interface RawArchivedDbEntry {
  archivedAt?: unknown;
  generationsScanned?: unknown;
  skippedLargeRecords?: unknown;
  events?: unknown;
}

interface RawArchivedEventsFile {
  version?: unknown;
  databases?: Record<string, RawArchivedDbEntry>;
}

interface RawObservationTimelineFile {
  version?: unknown;
  entries?: unknown;
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isValidGenerationEvent(e: unknown): e is GenerationEvent {
  if (!isRecordObject(e)) return false;
  return (
    typeof e.model === 'string' &&
    typeof e.input_tokens === 'number' && Number.isFinite(e.input_tokens) &&
    typeof e.output_tokens === 'number' && Number.isFinite(e.output_tokens) &&
    typeof e.cached_tokens === 'number' && Number.isFinite(e.cached_tokens) &&
    typeof e.total_tokens === 'number' && Number.isFinite(e.total_tokens) &&
    typeof e.timestamp_seconds === 'number' && Number.isFinite(e.timestamp_seconds)
  );
}

function isValidObservationEntry(e: unknown): e is ObservationTimelineEntry {
  return isRecordObject(e) && typeof e.at === 'number' && Number.isFinite(e.at);
}

function isRawFileCacheEntry(v: unknown): v is FileCacheEntry {
  return isRecordObject(v) && typeof v.mtimeMs === 'number' && typeof v.size === 'number' && Array.isArray(v.events);
}

export async function ledgerReview(
  host: UsageManagerHost,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  if (signal?.aborted) throw createAbortError();
  try {
    return await host.ledger.review(signal ? { signal } : undefined);
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') throw error;
    return { readOnly: true, unavailable: true, message: bt('usage.review.unavailable') };
  }
}

export function loadRateLocks(host: UsageManagerHost): Promise<void> {
  if (host.rateLocksLoading) return host.rateLocksLoading;
  if (host.rateLocksLoaded) return Promise.resolve();
  const work = loadRateLocksOnce(host).finally(() => {
    if (host.rateLocksLoading === work) host.rateLocksLoading = undefined;
  });
  host.rateLocksLoading = work;
  return work;
}

async function loadRateLocksOnce(host: UsageManagerHost): Promise<void> {
  if (host.rateLocksLoaded) return;
  if (host.largeLedger || host.ledgerUnavailable || host.archivedUnavailable) {
    host.rateLocksLoaded = true;
    if (host.ledgerUnavailable || host.archivedUnavailable) host.rateLocksUnavailable = true;
    return;
  }

  // Query authoritative SQLite rate_locks FIRST so ledgers > 50,000 locks switch to largeLedger
  // immediately without wasting disk I/O and JSON parsing on a frozen 16MB+ usage-rate-locks.json mirror.
  let indexed: Record<string, { usd: number; price: ApiPricing }> | null = null;
  try {
    indexed = await host.ledger.locks();
  } catch (error) {
    const msg = (error as Error)?.message ?? String(error);
    if (msg.includes('RATE_LOCKS_EXCEED_MEMORY_LIMIT')) {
      // rate_locks 超出 50,000 内存安全上限：自动切入大账本索引聚合模式，绝不截断写回销毁历史锁
      host.largeLedger = true;
      host.largeLedgerBaselinePresent = true;
      host.rateLocks = Object.create(null);
      host.pendingRemovedLockKeys.clear();
      host.dirtyRateLockKeys.clear();
      host.rateLocksFullSyncNeeded = false;
      host.rateLocksDirty = false;
      host.rateLocksUnavailable = false;
      host.rateLocksLoaded = true;
      return;
    }
    // 瞬时超时/工作线程退避失败：保持 rateLocksLoaded = false 允许下轮重试，并暂禁覆盖写盘防止删空历史锁
    host.rateLocksUnavailable = true;
    return;
  }

  let localFileFatal = false;
  try {
    const data = JSON.parse(await readFile(host.rateLocksPath, 'utf8')) as RawRateLocksFile;
    if (data.version !== 1 || !data.entries || typeof data.entries !== 'object') {
      throw Error(bt('usage.err.rate_ledger_invalid_format'));
    }
    const profiles: ApiPricing[] = Array.isArray(data.profiles) ? (data.profiles as ApiPricing[]) : [];
    const cachedProfiles = profiles.map(p => (p ? host.cachedPriceRef(p) : undefined));
    let hasLegacyInlinePrice = false;
    for (const [key, value] of Object.entries<RawRateLockFileEntry>(data.entries)) {
      if (
        !/^[a-f0-9]{64}$/.test(key) ||
        typeof value?.usd !== 'number' ||
        !Number.isFinite(value.usd) ||
        value.usd < 0
      ) {
        throw Error(bt('usage.err.rate_ledger_invalid_entry'));
      }
      let price: ApiPricing | undefined = value.price ? host.cachedPriceRef(value.price) : undefined;
      if (!price && typeof value.p === 'number') {
        price = cachedProfiles[value.p];
      }
      if (!price) throw Error(bt('usage.err.rate_ledger_invalid_entry'));
      if (value.price) hasLegacyInlinePrice = true;
      host.rateLocks[key] = { usd: value.usd, price };
      host.pendingRemovedLockKeys.delete(key);
    }
    if (hasLegacyInlinePrice || !data.profiles) {
      host.rateLocksFullSyncNeeded = true;
      host.rateLocksDirty = true;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      localFileFatal = true;
      host.rateLocksFileFatal = true;
      host.pricingWarnings.push(bt('usage.warn.rate_ledger_unreadable_stop'));
    }
  }

  const dbEntries = Object.entries(indexed);
  const internCache = new Map<ApiPricing, ApiPricing>();
  for (const [key, value] of dbEntries) {
    host.rateLocks[key] = { usd: value.usd, price: internRateLockPrice(host, value.price, internCache) };
    host.pendingRemovedLockKeys.delete(key);
  }
  // If SQLite already holds authoritative locks, a corrupt legacy mirror file must NOT block reads
  // (writes to the mirror remain fenced via rateLocksFileFatal). Only block pricing when DB itself has no locks yet.
  host.rateLocksUnavailable = localFileFatal && dbEntries.length === 0;
  host.rateLocksLoaded = true;
}

export function internRateLockPrice(
  host: UsageManagerHost,
  price: ApiPricing,
  batchCache: Map<ApiPricing, ApiPricing>,
): ApiPricing {
  const cached = batchCache.get(price);
  if (cached) return cached;
  const interned = host.cachedPriceRef(price);
  batchCache.set(price, interned);
  return interned;
}

export async function saveRateLocks(host: UsageManagerHost): Promise<void> {
  if (host.largeLedger) return;
  const profiles: ApiPricing[] = [];
  const profileMap = new Map<string, number>();
  const refToIdx = new Map<ApiPricing, number>();
  const getProfileIndex = (price: ApiPricing): number => {
    const byRef = refToIdx.get(price);
    if (byRef !== undefined) return byRef;
    const { intervals: _intervals, ...compactPrice } = price as ApiPricing & { intervals?: unknown };
    const key = JSON.stringify(compactPrice);
    let idx = profileMap.get(key);
    if (idx === undefined) {
      idx = profiles.length;
      profileMap.set(key, idx);
      profiles.push(compactPrice);
    }
    refToIdx.set(price, idx);
    return idx;
  };
  const slimEntries: Record<string, { usd: number; p: number }> = Object.create(null);
  for (const [key, val] of Object.entries(host.rateLocks)) {
    slimEntries[key] = { usd: val.usd, p: getProfileIndex(val.price) };
  }
  const payload = { version: 1, profiles, entries: slimEntries };
  const removeKeys = [...host.pendingRemovedLockKeys];
  let entriesToSend: Record<string, RateLockValue>;
  const sentDirtyKeys = [...host.dirtyRateLockKeys];
  if (!host.rateLocksFullSyncNeeded && (sentDirtyKeys.length > 0 || removeKeys.length > 0)) {
    entriesToSend = Object.create(null);
    for (const k of sentDirtyKeys) {
      if (host.rateLocks[k]) entriesToSend[k] = host.rateLocks[k]!;
    }
  } else {
    entriesToSend = host.rateLocks;
  }
  await host.ledger.saveLocks(entriesToSend, removeKeys.length > 0 ? { removeKeys } : undefined);
  if (!host.rateLocksFileFatal) {
    await atomicText(host.rateLocksPath, JSON.stringify(payload) + '\n');
  }
  for (const key of removeKeys) {
    host.pendingRemovedLockKeys.delete(key);
  }
  for (const key of sentDirtyKeys) {
    host.dirtyRateLockKeys.delete(key);
  }
  host.rateLocksFullSyncNeeded = false;
  await host.syncLoadedLedgerWatermarks();
}

export function lockedCost(
  host: UsageManagerHost,
  event: GenerationEvent,
  priceOrGetter: ApiPricing | null | (() => ApiPricing | null),
): number | null {
  if (host.rateLocksUnavailable || host.ledgerUnavailable || host.archivedUnavailable || event.timestamp_seconds <= 0) return null;
  const cw = event.cache_write_tokens ?? 0;
  const existing = event.event_key
    ? host.rateLocks[event.event_key] ?? (
        event.legacy_event_key && host.usageLedgerEvents.get(event.legacy_event_key)?.timestamp_seconds === event.timestamp_seconds
          ? host.rateLocks[event.legacy_event_key]
          : undefined
      )
    : undefined;
  if (existing && !host.isUnpricedRateLock(existing)) {
    const effectiveExisting = resolveContextTierPricing(existing.price, event.input_tokens + event.cached_tokens + cw);
    const lockedMissingCw = cw > 0 && (!Number.isFinite(effectiveExisting.cacheWrite) || effectiveExisting.cacheWrite! < 0);
    if (!lockedMissingCw) {
      if (!event.source_id) return existing.usd;
      const usd = calculateEstimatedUsd(event.input_tokens, event.output_tokens, event.cached_tokens, existing.price, cw);
      if (!host.rateLocks[event.event_key!] || host.rateLocks[event.event_key!]!.usd !== usd) {
        host.rateLocks[event.event_key!] = { usd, price: existing.price };
        host.rateLocksRevision++;
        host.pendingRemovedLockKeys.delete(event.event_key!);
        host.dirtyRateLockKeys.add(event.event_key!);
        host.rateLocksDirty = true;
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
  ) {
    return null;
  }
  const usd = calculateEstimatedUsd(event.input_tokens, event.output_tokens, event.cached_tokens, price, cw);
  if (event.event_key) {
    const { intervals: _intervals, ...compactPrice } = price as ApiPricing & { intervals?: unknown };
    host.rateLocks[event.event_key] = { usd, price: host.cachedPriceRef(compactPrice) };
    host.rateLocksRevision++;
    host.pendingRemovedLockKeys.delete(event.event_key);
    host.dirtyRateLockKeys.add(event.event_key);
    host.rateLocksDirty = true;
  }
  return usd;
}

export async function refreshCommittedLocalSourceReceipts(host: UsageManagerHost): Promise<void> {
  const fileIdentity = await host.readCurrentLedgerFileIdentity();
  if (host.ledgerUnavailable) {
    host.committedLocalSourceReceipts.clear();
    return;
  }
  try {
    const state = await host.ledger.ledgerState();
    const identityChanged = Boolean(
      (host.loadedLedgerFileIdentity && fileIdentity !== host.loadedLedgerFileIdentity) ||
      (host.loadedLedgerInstanceId && state.instanceId !== host.loadedLedgerInstanceId),
    );
    const revisionRegressed = Boolean(
      host.usageLedgerLoaded &&
      (state.maxSeq < host.loadedLedgerMaxSeq ||
        state.rateRevision < host.loadedLedgerRateRevision ||
        (!host.largeLedger && state.eventsCount < host.loadedLedgerEventsCount)),
    );
    if (identityChanged || revisionRegressed) {
      host.resetInMemoryLedgerForExternalRestore(fileIdentity);
      await host.ledger.recycleWorker(1000).catch((error) => {
        warnThrottled('usage-ledger', 'worker recycle after external restore failed', error);
      });
    } else {
      host.loadedLedgerFileIdentity = fileIdentity;
      if (state.instanceId) host.loadedLedgerInstanceId = state.instanceId;
      host.loadedLedgerMaxSeq = state.maxSeq;
      host.loadedLedgerRateRevision = state.rateRevision;
      host.loadedLedgerEventsCount = state.eventsCount;
    }
    host.committedLocalSourceReceipts.clear();
    for (const [k, v] of Object.entries(state.localSourceReceipts ?? {})) {
      if (k && v) host.committedLocalSourceReceipts.set(k, v);
    }
  } catch {
    if (host.loadedLedgerFileIdentity && fileIdentity !== host.loadedLedgerFileIdentity) {
      host.resetInMemoryLedgerForExternalRestore(fileIdentity);
    }
    host.committedLocalSourceReceipts.clear();
  }
}

export async function loadPersistentFileCache(host: UsageManagerHost): Promise<void> {
  if (host.persistLoaded || !host.persistCachePath) return;
  host.persistLoaded = true;
  try {
    const raw = JSON.parse(await readFile(host.persistCachePath, 'utf8')) as RawPersistentFileCache;
    if (raw && raw.version === 3 && typeof raw.entries === 'object' && raw.entries !== null) {
      for (const [k, v] of Object.entries(raw.entries)) {
        if (!isRawFileCacheEntry(v) || !isFileCacheEntryReusable(v) || host.fileCache.has(k)) {
          continue;
        }
        const isValidFlushed = Boolean(v.ledgerFlushed === true && typeof v.sourceId === 'string' && v.sourceId.length > 0 && v.events.length === 0);
        const isValidFull = !v.ledgerFlushed && v.events.every((e: GenerationEvent) => typeof e.event_key === 'string' && !hasUnresolvedModelName(e.model));
        if (isValidFlushed || isValidFull) {
          host.setFileCacheEntry(k, {
            ...v,
            skippedLargeRecords: Number.isFinite(v.skippedLargeRecords) ? Number(v.skippedLargeRecords) : 0,
          });
        }
      }
    }
  } catch (error) {
    warnThrottled('usage-cache', 'load file cache failed', error, { ignoreMissing: true });
  }
}

export function savePersistentFileCache(host: UsageManagerHost): Promise<void> {
  if (!host.persistCachePath || !host.fileCacheDirty) return host.persistSaveChain;
  host.fileCacheDirty = false;
  const entries: Record<string, FileCacheEntry> = {};
  for (const [k, v] of host.fileCache.entries()) {
    if (isFileCacheEntryReusable(v) && !v.events.some(e => hasUnresolvedModelName(e.model))) entries[k] = v;
  }
  const targetPath = host.persistCachePath;
  host.persistSaveChain = host.persistSaveChain
    .catch(() => {})
    .then(() => atomicJson(targetPath, { version: 3, entries }, undefined, { durability: 'relaxed', compact: true }))
    .catch((error) => {
      host.fileCacheDirty = true;
      warnThrottled('usage-cache', 'save file cache failed', error);
    });
  return host.persistSaveChain;
}

export async function computeArchivedEventsFileStamp(archivedPath: string): Promise<string | null> {
  try {
    const st = await lstat(archivedPath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
  } catch {
    return null;
  }
}

/**
 * In largeLedger mode, skip re-reading and parsing multi-MB usage-archived-events.json on startup
 * when its file fingerprint matches the stamp already committed into SQLite ledger_meta.
 */
export async function canSkipArchivedEventsParse(host: UsageManagerHost): Promise<boolean> {
  if (!host.largeLedger || host.ledgerUnavailable || !host.largeLedgerBaselinePresent || host.archivedEventsLoaded) {
    return false;
  }
  if (!host.committedArchivedFileStamp) return false;
  const currentStamp = await computeArchivedEventsFileStamp(host.archivedEventsPath);
  return currentStamp !== null && currentStamp === host.committedArchivedFileStamp;
}

export async function persistCommittedArchivedFileStamp(host: UsageManagerHost): Promise<void> {
  if (host.ledgerUnavailable) return;
  const stamp = await computeArchivedEventsFileStamp(host.archivedEventsPath);
  if (!stamp || stamp === host.committedArchivedFileStamp) return;
  try {
    await host.ledger.save([], { archivedFileStamp: stamp });
    host.committedArchivedFileStamp = stamp;
  } catch {
    // Non-fatal: next startup will re-verify archived events safely
  }
}

export function loadArchivedEvents(host: UsageManagerHost): Promise<void> {
  if (host.archivedEventsLoading) return host.archivedEventsLoading;
  if (host.archivedEventsLoaded) return Promise.resolve();
  const work = loadArchivedEventsOnce(host).finally(() => {
    if (host.archivedEventsLoading === work) host.archivedEventsLoading = undefined;
  });
  host.archivedEventsLoading = work;
  return work;
}

async function loadArchivedEventsOnce(host: UsageManagerHost): Promise<void> {
  if (host.archivedEventsLoaded) return;
  host.archivedEventsLoaded = true;
  try {
    const raw = JSON.parse(await readFile(host.archivedEventsPath, 'utf8')) as RawArchivedEventsFile;
    if (!raw || raw.version !== 1 || typeof raw.databases !== 'object' || raw.databases === null) {
      throw Error(bt('usage.err.archive_invalid_format'));
    }
    for (const [key, entry] of Object.entries<RawArchivedDbEntry>(raw.databases)) {
      if (!entry || !Array.isArray(entry.events)) throw Error(bt('usage.err.archive_invalid_events'));
      const validEvents = entry.events.filter(isValidGenerationEvent);
      if (validEvents.length !== entry.events.length) throw Error(bt('usage.err.archive_corrupt_event'));
      for (const e of validEvents) {
        const rawModel = e.model;
        const inferredEffort =
          normalizeThinkingEffort(e.thinking_effort) ??
          (rawModel ? extractThinkingEffort(rawModel) : undefined);
        if (inferredEffort) e.thinking_effort = inferredEffort;
        e.model = resolveDatabaseModelFullName(rawModel, null);
      }
      host.archivedByDb.set(key, {
        archivedAt: typeof entry.archivedAt === 'string' ? entry.archivedAt : new Date(0).toISOString(),
        generationsScanned: Number.isFinite(entry.generationsScanned) ? Number(entry.generationsScanned) : validEvents.length,
        skippedLargeRecords: Number.isFinite(entry.skippedLargeRecords) ? Number(entry.skippedLargeRecords) : 0,
        events: validEvents,
      });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      host.archivedUnavailable = true;
      host.storageWarnings.add(bt('usage.warn.archive_unreadable'));
    }
  }
}

export function ensureObservationTimelineLoaded(host: UsageManagerHost): void {
  if (host.observationsLoaded) return;
  host.observationsLoaded = true;
  try {
    const raw = JSON.parse(readFileSync(host.observationsPath, 'utf8')) as RawObservationTimelineFile;
    if (raw && raw.version === 1 && Array.isArray(raw.entries)) {
      const valid = raw.entries.filter(isValidObservationEntry);
      if (valid.length > 0) {
        host.observationTimeline = valid
          .concat(host.observationTimeline)
          .sort((a, b) => a.at - b.at)
          .slice(-500);
      }
    }
  } catch (error) {
    warnThrottled('usage-cache', 'load observation timeline failed', error, { ignoreMissing: true });
  }
}

export async function loadObservationTimeline(host: UsageManagerHost): Promise<void> {
  host.ensureObservationTimelineLoaded();
}

function saveObservationTimeline(host: UsageManagerHost): void {
  if (host.observationTimeline.length === 0) return;
  const payload = {
    version: 1,
    entries: host.observationTimeline.slice(-500).map((entry) => ({ ...entry })),
  };
  const targetPath = host.observationsPath;
  host.persistSaveChain = host.persistSaveChain
    .catch(() => {})
    .then(() => atomicJson(targetPath, payload, undefined, { durability: 'relaxed', compact: true }))
    .catch((error) => {
      warnThrottled('usage-cache', 'save observation timeline failed', error);
    });
}

export function lookupObservedContext(
  host: UsageManagerHost,
  timestampSec: number,
): { id?: string; email?: string; account_type: 'consumer' | 'enterprise_vertex' | 'unknown' } | null {
  if (timestampSec <= 0) return null;
  host.ensureObservationTimelineLoaded();
  if (host.currentAccountContext && timestampSec >= host.accountContextObservedAtSec) {
    return {
      id: host.currentAccountContext.id,
      email: host.currentAccountContext.email,
      account_type: host.currentAccountContext.account_type ?? 'unknown',
    };
  }
  let matched: ObservationTimelineEntry | null = null;
  for (const entry of host.observationTimeline) {
    if (entry.at <= timestampSec) matched = entry;
    else break;
  }
  if (matched && (matched.id || matched.email)) {
    return { id: matched.id, email: matched.email, account_type: matched.account_type };
  }
  return null;
}

export function setCurrentAccountContext(
  host: UsageManagerHost,
  ctx?: AccountContextInput,
): void {
  host.ensureObservationTimelineLoaded();
  const prevEmail = (host.currentAccountContext?.email || '').trim().toLowerCase();
  const nextEmail = (ctx?.email || '').trim().toLowerCase();
  const prevId = host.currentAccountContext?.id || '';
  const nextId = ctx?.id || '';
  const nextType = ctx?.account_type || 'unknown';
  const sameUser = nextEmail
    ? prevEmail === nextEmail
    : (prevId === nextId && prevEmail === '');
  if (!sameUser) {
    const nowSec = Math.floor(Date.now() / 1000);
    host.accountContextObservedAtSec = nowSec;
    const last = host.observationTimeline[host.observationTimeline.length - 1];
    const nextEntry: ObservationTimelineEntry = ctx
      ? { at: nowSec, id: ctx.id, email: ctx.email, account_type: nextType }
      : { at: nowSec, account_type: 'unknown' };
    const isSameAsLast =
      last &&
      (last.email || '').toLowerCase() === (nextEntry.email || '').toLowerCase() &&
      (last.id || '') === (nextEntry.id || '');
    if (!isSameAsLast) {
      const needsSort = Boolean(last && nowSec < last.at);
      host.observationTimeline.push(nextEntry);
      if (needsSort) {
        host.observationTimeline.sort((a, b) => a.at - b.at);
      }
      if (host.observationTimeline.length > 500) {
        host.observationTimeline = host.observationTimeline.slice(-500);
      }
      saveObservationTimeline(host);
    }
  } else if (ctx) {
    const last = host.observationTimeline[host.observationTimeline.length - 1];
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
        saveObservationTimeline(host);
      }
    }
  }
  host.currentAccountContext = ctx
    ? { id: ctx.id, email: ctx.email, account_type: nextType }
    : undefined;
}

/** Drain in-flight ledger/cache persistence queues and close the SQLite ledger worker on shutdown. */
export async function shutdownManager(host: UsageManagerHost, timeoutMs = 3000): Promise<void> {
  const waitMs = Math.max(0, Math.floor(timeoutMs));
  host.cancelRead();
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      Promise.allSettled([
        host.ledgerSaveQueue.catch(() => {}),
        host.persistSaveChain.catch(() => {}),
        host.pricingMutation ? host.pricingMutation.catch(() => {}) : Promise.resolve(),
      ]),
      new Promise<void>((resolvePromise) => {
        timer = setTimeout(resolvePromise, waitMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  await host.ledger.close(Math.min(2000, waitMs)).catch((error) => {
    warnThrottled('usage-ledger', 'close ledger worker failed', error);
  });
}

/**
 * 在存储维护将非活跃 Subagent / 孤儿会话 .db 移入废纸篓前，
 * 先将其中的 Token 生成事件与锁定费率固化至 GravityBox 本地归档账本，确保历史账单零丢失。
 */
export async function archiveDatabasesBeforeClear(
  host: UsageManagerHost,
  dbPaths: string[],
): Promise<{ archivedCount: number; eventCount: number; archivedPaths: string[] }> {
  if (!Array.isArray(dbPaths) || dbPaths.length === 0) {
    return { archivedCount: 0, eventCount: 0, archivedPaths: [] };
  }
  await host.loadArchivedEvents();
  await host.loadPersistentFileCache();
  await host.loadUsageLedger();
  await host.loadRateLocks();
  if (host.archivedUnavailable || host.ledgerUnavailable || host.rateLocksUnavailable) {
    throw Error(bt('usage.err.clear_aborted_ledger_unreadable'));
  }
  const rawPricing = await host.getBillingPricingTable();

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
    const res = await host.scanDatabaseEvents(dbPath, true);
    host.recordExcludedForkedClones(dbPath, res.excludedForkedGenIndices);
    if (res.hasError || res.usedCached || res.skippedLargeRecords > 0) {
      throw new Error(bt('usage.err.archive_db_failed', { name: basename(dbPath), error: res.error || bt('usage.err.cannot_read') }));
    }
    for (const ev of res.events) {
      const price = host.resolvePricing(rawPricing, ev.model, ev.timestamp_seconds);
      if (!host.largeLedger) host.lockedCost(ev, price);
    }
    const { key } = host.normalizeArchivedDbKey(dbPath);
    host.archivedByDb.set(key, {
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
    if (host.rateLocksDirty) {
      await host.saveRateLocks();
      host.rateLocksDirty = false;
    }
    await host.purgePendingForkedClones();
    await host.saveUsageLedger(rawPricing);
    if (host.largeLedger) {
      await host.ledger.aggregate({
        prices: rawPricing,
        environments: host.onlineRemoteEnvironments,
        remoteSyncRevision: host.remoteSyncRevision,
        accounts: host.knownAccounts,
        now: Math.floor(Date.now() / 1000),
      });
    }
    if (host.ledgerUnavailable) throw Error(bt('usage.err.archive_not_persisted'));
    await host.savePersistentFileCache();
    await atomicJson(host.archivedEventsPath, {
      version: 1,
      updatedAt: new Date().toISOString(),
      databases: Object.fromEntries(host.archivedByDb.entries()),
    }, undefined, { compact: true });
    const persisted = JSON.parse(await readFile(host.archivedEventsPath, 'utf8')) as RawArchivedEventsFile;
    if (JSON.stringify(persisted.databases) !== JSON.stringify(Object.fromEntries(host.archivedByDb))) {
      throw Error(bt('usage.err.archive_verify_failed'));
    }
    await persistCommittedArchivedFileStamp(host);
    host.invalidateCache();
  }
  return { archivedCount, eventCount, archivedPaths };
}
