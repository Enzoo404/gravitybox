import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { atomicJson, readOptionalJson, sanitizeError } from '../files.js';
import {
  FEED_MODEL_KEYS,
  resetAndRegisterRemoteModelMetadata,
  sanitizeRemoteModelMetadata,
} from '../model-catalog.js';
import {
  DEFAULT_API_PRICES,
  PRICING_METADATA,
  isInternalNonChatModelId,
  mergePricingEntries,
  resolvePricingFromTable,
  validateRawPrices,
  type ApiPricing,
  type ApiPricingEntry,
  type ApiPricingInterval,
} from '../pricing.js';
import { bt, getActiveLocale } from '../i18n.js';

export interface PricingSyncMutableState {
  lastRemoteSyncAt: number;
  lastSyncSuccess: boolean;
  lastCheckAt: number;
  lastCheckSuccess: boolean;
  nextAutoSyncAt: number;
  lastSyncError: string | null;
  lastSyncedSourceUrl: string;
  lastSyncedVersion: string;
  lastSyncedUpdatedAt?: string;
  lastSyncedEtag?: string;
  lastSyncedSha256?: string;
}

export function compareDatedFeedVersion(left: string, right: string): number | null {
  const pattern = /^(\d{4}-\d{2}-\d{2})(?:[.-]r?(\d+))?$/i;
  const leftMatch = left.trim().match(pattern);
  const rightMatch = right.trim().match(pattern);
  if (!leftMatch || !rightMatch) return null;
  const dateDiff = leftMatch[1]!.localeCompare(rightMatch[1]!);
  if (dateDiff !== 0) return dateDiff;
  const leftRev = leftMatch[2] ? Number.parseInt(leftMatch[2], 10) : 0;
  const rightRev = rightMatch[2] ? Number.parseInt(rightMatch[2], 10) : 0;
  return leftRev - rightRev;
}

export function compareFeedFreshness(
  incoming: { version?: string | null; updatedAt?: string | null },
  baseline: { version?: string | null; updatedAt?: string | null }
): number | null {
  const verDiff = compareDatedFeedVersion(String(incoming.version ?? ''), String(baseline.version ?? ''));
  if (verDiff === null) return null;
  if (verDiff !== 0) return verDiff;
  const inUpdated = typeof incoming.updatedAt === 'string' ? incoming.updatedAt.trim() : '';
  const baseUpdated = typeof baseline.updatedAt === 'string' ? baseline.updatedAt.trim() : '';
  if (inUpdated && baseUpdated) {
    const inMs = Date.parse(inUpdated);
    const baseMs = Date.parse(baseUpdated);
    if (Number.isFinite(inMs) && Number.isFinite(baseMs) && inMs !== baseMs) {
      return inMs > baseMs ? 1 : -1;
    }
  }
  return 0;
}

export function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '[::1]';
}

export function isLoopbackPricingUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) return false;
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

const ENCODED_TRAVERSAL_OR_SEP_RE = /%(?:2f|5c|2e|00)/i;

function hasUnsafePricingPath(rawUrl: string, pathname: string): boolean {
  // Check raw path slice before WHATWG URL dot-segment normalization collapses `..`
  const schemeEnd = rawUrl.indexOf('://');
  const afterScheme = schemeEnd >= 0 ? rawUrl.slice(schemeEnd + 3) : rawUrl;
  const pathStart = afterScheme.indexOf('/');
  const rawTail = pathStart >= 0 ? afterScheme.slice(pathStart) : '';
  const rawPath = rawTail.split(/[?#]/, 1)[0] ?? '';
  if (
    rawPath.includes('..') ||
    rawPath.includes('\\') ||
    ENCODED_TRAVERSAL_OR_SEP_RE.test(rawPath) ||
    pathname.includes('..') ||
    pathname.includes('\\') ||
    ENCODED_TRAVERSAL_OR_SEP_RE.test(pathname) ||
    /[\u0000-\u001F\u007F]/.test(pathname)
  ) {
    return true;
  }
  try {
    const decoded = decodeURIComponent(pathname);
    if (
      decoded.includes('..') ||
      decoded.includes('\\') ||
      decoded.includes('//') ||
      /[\u0000-\u001F\u007F]/.test(decoded)
    ) {
      return true;
    }
  } catch {
    return true;
  }
  return false;
}

export function isOfficialPricingFeedUrl(rawUrl: string): boolean {
  try {
    const trimmed = rawUrl.trim();
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
    if (parsed.port && parsed.port !== '443') return false;
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname;
    if (hasUnsafePricingPath(trimmed, pathname)) return false;
    const decodedPath = decodeURIComponent(pathname);
    if (host === 'raw.githubusercontent.com') {
      return pathname.startsWith('/Enzoo404/gravitybox/main/') && decodedPath.startsWith('/Enzoo404/gravitybox/main/');
    }
    if (host === 'cdn.jsdelivr.net') {
      return pathname.startsWith('/gh/Enzoo404/gravitybox@main/') && decodedPath.startsWith('/gh/Enzoo404/gravitybox@main/');
    }
    if (host === 'api.github.com') {
      if (
        !pathname.startsWith('/repos/Enzoo404/gravitybox/contents/') ||
        !decodedPath.startsWith('/repos/Enzoo404/gravitybox/contents/')
      ) {
        return false;
      }
      const queryEntries = [...parsed.searchParams.entries()];
      if (queryEntries.length > 0 && !(queryEntries.length === 1 && queryEntries[0]![0] === 'ref' && queryEntries[0]![1] === 'main')) {
        return false;
      }
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function assertAllowedPricingFeedUrl(
  rawUrl: unknown,
  options?: { allowLoopback?: boolean }
): string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) throw new Error(bt('pricing.err.url_invalid'));
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(bt('pricing.err.url_format_invalid'));
  }
  if (parsed.username || parsed.password) throw new Error(bt('pricing.err.url_credentials_forbidden'));
  if (isOfficialPricingFeedUrl(parsed.href)) return parsed.href;
  const allowLoopback = options?.allowLoopback !== false;
  if (allowLoopback && (parsed.protocol === 'http:' || parsed.protocol === 'https:') && isLoopbackHost(parsed.hostname)) {
    return parsed.href;
  }
  throw new Error(bt('pricing.err.https_trusted_only'));
}

interface CachedRawPricingTable {
  statKey: string;
  locale: string;
  remoteParsedForCatalog: unknown | null;
  remoteIsOlderDated: boolean;
  merged: Record<string, ApiPricingEntry>;
  billingPrices: Record<string, ApiPricingEntry>;
  warnings: string[];
  publicKeys: Set<string>;
  pricingDigest: string;
}

const rawPricingTableCache = new Map<string, CachedRawPricingTable>();
const rawPricingDigestByTable = new WeakMap<Record<string, ApiPricingEntry>, string>();
const MAX_RAW_PRICING_CACHE_ENTRIES = 8;

export function getCachedPricingTableDigest(table: Record<string, ApiPricingEntry>): string {
  const cached = rawPricingDigestByTable.get(table);
  if (cached) return cached;
  const digest = createHash('sha256').update(JSON.stringify(table)).digest('hex');
  rawPricingDigestByTable.set(table, digest);
  return digest;
}

export function invalidateRawPricingTableCache(): void {
  rawPricingTableCache.clear();
}

export async function loadRawPricingTable(
  remotePricingCachePath: string,
  pricingCachePath: string
): Promise<{
  merged: Record<string, ApiPricingEntry>;
  billingPrices: Record<string, ApiPricingEntry>;
  warnings: string[];
  publicKeys: Set<string>;
  pricingDigest: string;
}> {
  const locale = getActiveLocale();
  const [remoteStat, customStat] = await Promise.all([
    lstat(remotePricingCachePath).catch(() => null),
    lstat(pricingCachePath).catch(() => null),
  ]);
  const statKey = `${remoteStat ? `${remoteStat.dev}:${remoteStat.ino}:${remoteStat.size}:${remoteStat.mtimeMs}` : 'none'}|${customStat ? `${customStat.dev}:${customStat.ino}:${customStat.size}:${customStat.mtimeMs}` : 'none'}`;
  const pathKey = `${remotePricingCachePath}\0${pricingCachePath}`;
  const cached = rawPricingTableCache.get(pathKey);
  if (cached && cached.statKey === statKey && cached.locale === locale) {
    // 保持多 stateDir 交替调用时全局远端模型目录一致（同内容时内部返回 changed=false，不递增 modelMappingEpoch）
    if (cached.remoteParsedForCatalog !== null) {
      resetAndRegisterRemoteModelMetadata(cached.remoteParsedForCatalog, {
        onlyNewEntries: cached.remoteIsOlderDated,
        authoritativeSnapshot: !cached.remoteIsOlderDated,
      });
    } else {
      resetAndRegisterRemoteModelMetadata({});
    }
    const mergedCopy: Record<string, ApiPricingEntry> = Object.assign(Object.create(null), cached.merged);
    const billingCopy: Record<string, ApiPricingEntry> = Object.assign(Object.create(null), cached.billingPrices);
    rawPricingDigestByTable.set(mergedCopy, cached.pricingDigest);
    rawPricingDigestByTable.set(billingCopy, cached.pricingDigest);
    return {
      merged: mergedCopy,
      billingPrices: billingCopy,
      warnings: [...cached.warnings],
      publicKeys: new Set(cached.publicKeys),
      pricingDigest: cached.pricingDigest,
    };
  }

  const warnings: string[] = [];
  const merged: Record<string, ApiPricingEntry> = Object.assign(Object.create(null), DEFAULT_API_PRICES);
  const publicKeys = new Set<string>(FEED_MODEL_KEYS);
  let remoteParsedForCatalog: unknown | null = null;
  let remoteIsOlderDated = false;

  // 1. 尝试合并本地远程缓存（禁止缺失合法日期或早于内置目录日期的旧远端缓存降级覆盖较新的官方目录）
  // 仅在缺失或不可读分支清空全局远端元数据，杜绝“先清空再重注册”导致每次查价双倍递增 modelMappingEpoch 击穿缓存。
  try {
    const rawRemote = await readFile(remotePricingCachePath, 'utf8');
    const parsedRemote = JSON.parse(rawRemote) as Record<string, unknown> | null;
    const remotePrices = parsedRemote && typeof parsedRemote === 'object' && parsedRemote.prices ? parsedRemote.prices : parsedRemote;
    const remoteVer = typeof parsedRemote?.feedVersion === 'string' ? parsedRemote.feedVersion.trim() : '';
    const remoteUpdatedAt = typeof parsedRemote?.feedUpdatedAt === 'string'
      ? parsedRemote.feedUpdatedAt.trim()
      : (typeof parsedRemote?.updatedAt === 'string' ? parsedRemote.updatedAt.trim() : '');
    const cmpToBuiltin = compareFeedFreshness(
      { version: remoteVer, updatedAt: remoteUpdatedAt },
      { version: PRICING_METADATA.version, updatedAt: PRICING_METADATA.updatedAt }
    );
    const isOlderDatedFeed = cmpToBuiltin === null || cmpToBuiltin < 0;
    remoteParsedForCatalog = parsedRemote;
    remoteIsOlderDated = isOlderDatedFeed;
    resetAndRegisterRemoteModelMetadata(parsedRemote, {
      onlyNewEntries: isOlderDatedFeed,
      authoritativeSnapshot: !isOlderDatedFeed,
    });
    const remoteMeta = sanitizeRemoteModelMetadata(parsedRemote);
    const remotePriceObj = remotePrices && typeof remotePrices === 'object' && !Array.isArray(remotePrices)
      ? remotePrices as Record<string, unknown>
      : null;
    if (!isOlderDatedFeed && Array.isArray(remoteMeta.feedModels) && remoteMeta.feedModels.length > 0) {
      const remoteFeedSet = new Set(remoteMeta.feedModels);
      for (const builtinPublicKey of FEED_MODEL_KEYS) {
        if (!remoteFeedSet.has(builtinPublicKey) && (!remotePriceObj || !Object.hasOwn(remotePriceObj, builtinPublicKey))) {
          delete merged[builtinPublicKey];
        }
      }
      publicKeys.clear();
      for (const k of remoteMeta.feedModels) {
        if (!isInternalNonChatModelId(k)) publicKeys.add(k);
      }
    }
    if (remotePriceObj) {
      const filteredRemote = isOlderDatedFeed
        ? Object.fromEntries(Object.entries(remotePriceObj).filter(([k]) => !Object.hasOwn(merged, k)))
        : remotePriceObj;
      const remoteAccepted = new Set<string>();
      mergePricingEntries(merged, filteredRemote, bt('pricing.warn.remote_entry_prefix'), warnings, remoteAccepted);
      for (const k of remoteAccepted) {
        if (!isInternalNonChatModelId(k)) publicKeys.add(k);
      }
    }
  } catch (error) {
    resetAndRegisterRemoteModelMetadata({});
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      warnings.push(bt('pricing.warn.remote_cache_unreadable'));
    }
  }

  // 2. 尝试合并用户自定义价格缓存（最高优先级）
  try {
    const rawCustom = await readFile(pricingCachePath, 'utf8');
    const cachedCustom = JSON.parse(rawCustom) as unknown;
    if (cachedCustom && typeof cachedCustom === 'object' && !Array.isArray(cachedCustom)) {
      const customAccepted = new Set<string>();
      mergePricingEntries(merged, cachedCustom as Record<string, unknown>, bt('pricing.warn.custom_entry_prefix'), warnings, customAccepted);
      for (const k of customAccepted) {
        if (!isInternalNonChatModelId(k)) publicKeys.add(k);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      warnings.push(bt('pricing.warn.custom_unreadable'));
    }
  }

  const billingPrices: Record<string, ApiPricingEntry> = Object.assign(
    Object.create(null),
    DEFAULT_API_PRICES,
    merged
  );
  const pricingDigest = createHash('sha256').update(JSON.stringify(billingPrices)).digest('hex');

  if (rawPricingTableCache.has(pathKey)) {
    rawPricingTableCache.delete(pathKey);
  } else if (rawPricingTableCache.size >= MAX_RAW_PRICING_CACHE_ENTRIES) {
    const oldest = rawPricingTableCache.keys().next().value;
    if (oldest !== undefined) rawPricingTableCache.delete(oldest);
  }
  rawPricingTableCache.set(pathKey, {
    statKey,
    locale,
    remoteParsedForCatalog,
    remoteIsOlderDated,
    merged: Object.assign(Object.create(null), merged),
    billingPrices: Object.assign(Object.create(null), billingPrices),
    warnings: [...warnings],
    publicKeys: new Set(publicKeys),
    pricingDigest,
  });
  rawPricingDigestByTable.set(merged, pricingDigest);
  rawPricingDigestByTable.set(billingPrices, pricingDigest);

  return { merged, billingPrices, warnings, publicKeys, pricingDigest };
}

export function resolvePricingTableFromRaw(
  raw: Record<string, ApiPricingEntry>,
  timestampSeconds = Math.floor(Date.now() / 1000),
  allowedKeys?: Set<string>
): Record<string, ApiPricing> {
  const resolved: Record<string, ApiPricing> = Object.create(null);
  for (const key of Object.keys(raw)) {
    if (allowedKeys && !allowedKeys.has(key)) continue;
    const p = resolvePricingFromTable(raw, key, timestampSeconds);
    if (p) resolved[key] = p;
  }
  return resolved;
}

export async function loadPricingSyncState(
  remotePricingCachePath: string,
  pricingSyncStatePath: string,
  state: PricingSyncMutableState
): Promise<void> {
  if (!state.lastRemoteSyncAt) {
    const data = await readOptionalJson<{
      syncedAt?: string;
      sourceUrl?: string;
      feedVersion?: string;
      feedUpdatedAt?: string;
      updatedAt?: string;
      sha256?: string;
    }>(
      remotePricingCachePath,
      'remote-pricing-cache.json'
    );
    if (data?.syncedAt) {
      const sourceUrl = typeof data.sourceUrl === 'string' ? data.sourceUrl.trim() : '';
      const trustedCacheSource = !sourceUrl || isOfficialPricingFeedUrl(sourceUrl) || isLoopbackPricingUrl(sourceUrl);
      state.lastRemoteSyncAt = Date.parse(data.syncedAt) || 0;
      state.lastSyncSuccess = true;
      state.lastSyncedSourceUrl = trustedCacheSource ? sourceUrl : '';
      state.lastSyncedVersion = trustedCacheSource ? (data.feedVersion ?? '') : '';
      state.lastSyncedUpdatedAt = trustedCacheSource ? (data.feedUpdatedAt ?? data.updatedAt ?? '') : '';
      state.lastSyncedSha256 = trustedCacheSource && typeof data.sha256 === 'string' ? data.sha256 : '';
    }
  }
  const checkData = await readOptionalJson<{
    lastCheckAt?: number;
    lastCheckSuccess?: boolean;
    lastSyncError?: string | null;
    lastSyncedVersion?: string;
    lastSyncedUpdatedAt?: string;
    lastSyncedSourceUrl?: string;
    lastSyncedEtag?: string;
    lastSyncedSha256?: string;
  }>(
    pricingSyncStatePath,
    'pricing-sync-state.json'
  );
  if (checkData && typeof checkData === 'object') {
    const checkSourceUrl = typeof checkData.lastSyncedSourceUrl === 'string' ? checkData.lastSyncedSourceUrl.trim() : '';
    const trustedCheckSource = !checkSourceUrl || isOfficialPricingFeedUrl(checkSourceUrl) || isLoopbackPricingUrl(checkSourceUrl);
    if (typeof checkData.lastCheckAt === 'number' && Number.isFinite(checkData.lastCheckAt)) {
      state.lastCheckAt = checkData.lastCheckAt;
    }
    if (typeof checkData.lastCheckSuccess === 'boolean') {
      state.lastCheckSuccess = checkData.lastCheckSuccess;
    }
    if (typeof checkData.lastSyncError === 'string') {
      state.lastSyncError = sanitizeError(checkData.lastSyncError);
    } else if (checkData.lastSyncError === null) {
      state.lastSyncError = null;
    }
    if (trustedCheckSource) {
      if (!state.lastSyncedVersion && typeof checkData.lastSyncedVersion === 'string') {
        state.lastSyncedVersion = checkData.lastSyncedVersion;
      }
      if (!state.lastSyncedUpdatedAt && typeof checkData.lastSyncedUpdatedAt === 'string') {
        state.lastSyncedUpdatedAt = checkData.lastSyncedUpdatedAt;
      }
      if (!state.lastSyncedSourceUrl && checkSourceUrl) {
        state.lastSyncedSourceUrl = checkSourceUrl;
      }
      if (typeof checkData.lastSyncedEtag === 'string') {
        state.lastSyncedEtag = checkData.lastSyncedEtag;
      }
      if (!state.lastSyncedSha256 && typeof checkData.lastSyncedSha256 === 'string') {
        state.lastSyncedSha256 = checkData.lastSyncedSha256;
      }
    }
  }
  if (!state.nextAutoSyncAt) {
    const lastAttemptAt = Math.max(state.lastCheckAt, state.lastRemoteSyncAt);
    if (lastAttemptAt > 0) {
      const cooldown = state.lastCheckAt > state.lastRemoteSyncAt && !state.lastCheckSuccess ? 300_000 : 86_400_000;
      state.nextAutoSyncAt = lastAttemptAt + cooldown;
    }
  }
}

export async function saveCustomPricingCache(
  pricingCachePath: string,
  table: Record<string, ApiPricing | ApiPricingInterval[]>
): Promise<void> {
  const validated = validateRawPrices(table);
  const stamped: Record<string, ApiPricingEntry> = Object.create(null);
  for (const [key, entry] of Object.entries(validated)) {
    if (Array.isArray(entry)) {
      stamped[key] = entry.map((iv) => ({
        ...iv,
        provenance: {
          ...(iv.provenance ?? {}),
          verification: iv.provenance?.verification ?? 'user',
        },
      }));
    } else {
      stamped[key] = {
        ...entry,
        provenance: {
          ...(entry.provenance ?? {}),
          verification: entry.provenance?.verification ?? 'user',
        },
        ...(Array.isArray(entry.intervals)
          ? {
              intervals: entry.intervals.map((iv) => ({
                ...iv,
                provenance: {
                  ...(iv.provenance ?? {}),
                  verification: iv.provenance?.verification ?? 'user',
                },
              })),
            }
          : {}),
      };
    }
  }
  await atomicJson(pricingCachePath, stamped);
}
