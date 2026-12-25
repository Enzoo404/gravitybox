import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { atomicJson, sanitizeError } from '../files.js';
import { APP_VERSION } from '../version.js';
import {
  resetAndRegisterRemoteModelMetadata,
  sanitizeRemoteModelMetadata,
} from '../model-catalog.js';
import {
  DEFAULT_API_PRICES,
  DEFAULT_PRICING_FEED_URLS,
  PRICING_METADATA,
  validateRawPrices,
} from '../pricing.js';
import { bt } from '../i18n.js';
import { resolveOutboundFetch } from '../proxy.js';
import {
  assertAllowedPricingFeedUrl,
  compareDatedFeedVersion,
  compareFeedFreshness,
  isLoopbackPricingUrl,
  isOfficialPricingFeedUrl,
  type PricingSyncMutableState,
} from './pricing-local.js';

export function selectRemotePricingCandidateUrls(options: {
  feedUrl?: string;
  customRemoteUrlConfigured: boolean;
  remotePricingUrl: string;
  fallbackPricingUrls: string[];
}): string[] {
  const { feedUrl, customRemoteUrlConfigured, remotePricingUrl, fallbackPricingUrls } = options;
  if (feedUrl) return [feedUrl];
  if (customRemoteUrlConfigured && fallbackPricingUrls === DEFAULT_PRICING_FEED_URLS) return [remotePricingUrl];
  if (remotePricingUrl && !fallbackPricingUrls.includes(remotePricingUrl)) return [remotePricingUrl, ...fallbackPricingUrls];
  return fallbackPricingUrls;
}

const MAX_PRICING_FEED_BYTES = 2 * 1024 * 1024;
const MAX_PRICING_FEED_REDIRECTS = 3;

interface FetchedFeedResult {
  notModified: boolean;
  bytes?: Uint8Array;
  etag: string | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

async function fetchBoundedPricingFeed(
  initialUrl: string,
  signal: AbortSignal,
  options?: { etag?: string | null; force?: boolean; restrictToOfficialRedirect?: boolean; allowLoopback?: boolean }
): Promise<FetchedFeedResult> {
  const allowLoopback = options?.allowLoopback !== false;
  let currentUrl = assertAllowedPricingFeedUrl(initialUrl, { allowLoopback });
  const initialIsHttps = new URL(currentUrl).protocol === 'https:';
  const restrictOfficial = options?.restrictToOfficialRedirect ?? (!allowLoopback || isOfficialPricingFeedUrl(currentUrl));
  let res: Response | null = null;
  for (let hop = 0; hop <= MAX_PRICING_FEED_REDIRECTS; hop += 1) {
    const parsedCurrent = new URL(currentUrl);
    const headers: Record<string, string> = {
      'User-Agent': `GravityBox/${APP_VERSION}`,
    };
    if (parsedCurrent.hostname === 'api.github.com') {
      headers['Accept'] = 'application/vnd.github.raw+json';
      headers['X-GitHub-Api-Version'] = '2022-11-28';
    } else {
      headers['Accept'] = 'application/json';
    }
    if (options?.etag) {
      headers['If-None-Match'] = options.etag;
    }
    if (options?.force) {
      headers['Cache-Control'] = 'no-cache';
    }
    const outboundFetch = resolveOutboundFetch(globalThis.fetch);
    res = await outboundFetch(currentUrl, {
      signal,
      redirect: 'manual',
      headers,
    });
    if (res.status >= 300 && res.status < 400 && res.status !== 304) {
      const loc = res.headers?.get?.('location');
      await res.body?.cancel?.().catch(() => {});
      if (!loc) throw new Error(`HTTP ${res.status}`);
      const nextUrl = assertAllowedPricingFeedUrl(new URL(loc, currentUrl).href, { allowLoopback });
      const parsedNext = new URL(nextUrl);
      if (initialIsHttps && parsedNext.protocol !== 'https:') {
        throw new Error(bt('pricing.err.https_trusted_only'));
      }
      if (restrictOfficial && !isOfficialPricingFeedUrl(nextUrl)) {
        throw new Error(bt('pricing.err.https_trusted_only'));
      }
      currentUrl = nextUrl;
      continue;
    }
    break;
  }
  if (!res) throw new Error(bt('pricing.err.url_invalid'));
  if (res.status >= 300 && res.status < 400 && res.status !== 304) {
    void res.body?.cancel?.().catch(() => {});
    throw new Error(bt('pricing.err.too_many_redirects'));
  }
  if (res.url) {
    const verifiedFinal = assertAllowedPricingFeedUrl(res.url, { allowLoopback });
    if (initialIsHttps && new URL(verifiedFinal).protocol !== 'https:') {
      void res.body?.cancel?.().catch(() => {});
      throw new Error(bt('pricing.err.https_trusted_only'));
    }
    if (restrictOfficial && !isOfficialPricingFeedUrl(verifiedFinal)) {
      void res.body?.cancel?.().catch(() => {});
      throw new Error(bt('pricing.err.https_trusted_only'));
    }
  }
  const responseEtag = res.headers?.get?.('etag') ?? null;
  if (res.status === 304) {
    void res.body?.cancel?.().catch(() => {});
    return { notModified: true, etag: responseEtag ?? options?.etag ?? null };
  }
  if (!res.ok) {
    void res.body?.cancel?.().catch(() => {});
    throw new Error(`HTTP ${res.status}`);
  }
  const contentLen = Number(res.headers.get('content-length') ?? 0);
  if (Number.isFinite(contentLen) && contentLen > MAX_PRICING_FEED_BYTES) {
    void res.body?.cancel?.().catch(() => {});
    throw new Error(bt('pricing.err.response_too_large'));
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_PRICING_FEED_BYTES) {
          await reader.cancel().catch(() => {});
          throw new Error(bt('pricing.err.response_too_large'));
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { notModified: false, bytes: merged, etag: responseEtag };
  }
  const rawBuf = await res.arrayBuffer();
  if (rawBuf.byteLength > MAX_PRICING_FEED_BYTES) {
    throw new Error(bt('pricing.err.response_too_large'));
  }
  return { notModified: false, bytes: new Uint8Array(rawBuf), etag: responseEtag };
}

function parseFetchedFeedBytes(rawBytes: Uint8Array): { data: unknown; sha256: string } {
  let effectiveBytes = rawBytes;
  let data: unknown = JSON.parse(new TextDecoder('utf-8').decode(effectiveBytes));
  if (
    isPlainRecord(data) &&
    !data.prices &&
    typeof data.content === 'string' &&
    data.encoding === 'base64'
  ) {
    effectiveBytes = new Uint8Array(Buffer.from(data.content, 'base64'));
    if (effectiveBytes.byteLength > MAX_PRICING_FEED_BYTES) {
      throw new Error(bt('pricing.err.response_too_large'));
    }
    data = JSON.parse(new TextDecoder('utf-8').decode(effectiveBytes));
  }
  const sha256 = createHash('sha256').update(effectiveBytes).digest('hex');
  return { data, sha256 };
}

function persistPricingSyncStatus(
  pricingSyncStatePath: string,
  state: PricingSyncMutableState
): Promise<void> {
  return atomicJson(pricingSyncStatePath, {
    lastCheckAt: state.lastCheckAt,
    lastCheckSuccess: state.lastCheckSuccess,
    lastSyncError: state.lastSyncError,
    lastSyncedVersion: state.lastSyncedVersion,
    lastSyncedUpdatedAt: state.lastSyncedUpdatedAt ?? '',
    lastSyncedSourceUrl: state.lastSyncedSourceUrl,
    lastSyncedEtag: state.lastSyncedEtag ?? '',
    lastSyncedSha256: state.lastSyncedSha256 ?? '',
  }).catch(() => {});
}

async function isRemotePricingCacheValid(cachePath: string): Promise<boolean> {
  try {
    const raw = await readFile(cachePath, 'utf8');
    if (!raw.trim()) return false;
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) return false;
    const prices = parsed.prices;
    if (!isPlainRecord(prices)) return false;
    validateRawPrices(prices);
    return true;
  } catch {
    return false;
  }
}

function isCdnMirrorUrl(rawUrl: string): boolean {
  try {
    return new URL(rawUrl).hostname.toLowerCase() === 'cdn.jsdelivr.net';
  } catch {
    return false;
  }
}

export async function executeRemotePricingSync(options: {
  candidateUrls: string[];
  remotePricingCachePath: string;
  pricingSyncStatePath: string;
  state: PricingSyncMutableState;
  now: number;
  force?: boolean;
  allowLoopback?: boolean;
}): Promise<{ synced: boolean; unchanged?: boolean; error?: string; count?: number; sourceUrl?: string; version?: string; updatedAt?: string }> {
  const { candidateUrls, remotePricingCachePath, pricingSyncStatePath, state, now, force } = options;
  const allowLoopback = options.allowLoopback ?? true;
  const cacheValid = await isRemotePricingCacheValid(remotePricingCachePath);
  let lastError: unknown = null;
  let deferredCdnUnchanged:
    | (() => Promise<{ synced: boolean; unchanged?: boolean; count?: number; sourceUrl?: string; version?: string; updatedAt?: string }>)
    | null = null;
  for (let idx = 0; idx < candidateUrls.length; idx++) {
    const targetUrl = candidateUrls[idx]!;
    const canAdvanceBaseline = isOfficialPricingFeedUrl(targetUrl) || (allowLoopback && isLoopbackPricingUrl(targetUrl));
    const shouldProbeNextOnUnchanged = idx + 1 < candidateUrls.length && isCdnMirrorUrl(targetUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      if (!canAdvanceBaseline) {
        throw new Error(bt('pricing.err.https_trusted_only'));
      }
      const canUseEtag = Boolean(
        cacheValid &&
        !force &&
        state.lastSyncedEtag &&
        (!state.lastSyncedSourceUrl || targetUrl === state.lastSyncedSourceUrl)
      );
      const fetched = await fetchBoundedPricingFeed(targetUrl, controller.signal, {
        etag: canUseEtag ? state.lastSyncedEtag : null,
        force,
        allowLoopback,
      });
      if (fetched.notModified) {
        if (!canUseEtag) {
          throw new Error(bt('pricing.err.table_invalid'));
        }
        const finalizeNotModified = async () => {
          state.lastRemoteSyncAt = now;
          state.lastCheckAt = now;
          state.nextAutoSyncAt = now + 86_400_000;
          state.lastSyncSuccess = true;
          state.lastCheckSuccess = true;
          state.lastSyncError = null;
          state.lastSyncedSourceUrl = targetUrl;
          if (fetched.etag) state.lastSyncedEtag = fetched.etag;
          await persistPricingSyncStatus(pricingSyncStatePath, state);
          return {
            synced: true,
            unchanged: true,
            sourceUrl: targetUrl,
            version: state.lastSyncedVersion || PRICING_METADATA.version,
            updatedAt: state.lastSyncedUpdatedAt || PRICING_METADATA.updatedAt,
          };
        };
        if (shouldProbeNextOnUnchanged) {
          deferredCdnUnchanged = finalizeNotModified;
          continue;
        }
        return await finalizeNotModified();
      }
      const { data, sha256 } = parseFetchedFeedBytes(fetched.bytes!);
      const dataRecord = isPlainRecord(data) ? data : null;
      if (dataRecord && dataRecord.schema !== undefined && dataRecord.schema !== 1) {
        throw new Error(bt('pricing.err.table_invalid'));
      }
      const prices = dataRecord && dataRecord.prices ? dataRecord.prices : data;
      const validated = validateRawPrices(prices);
      const remoteMeta = sanitizeRemoteModelMetadata(data);
      const feedVersion = dataRecord && typeof dataRecord.version === 'string' ? dataRecord.version.trim() : '';
      const feedUpdatedAt = dataRecord && typeof dataRecord.updatedAt === 'string' ? dataRecord.updatedAt.trim() : '';
      const hasDatedVersion = compareDatedFeedVersion(feedVersion, PRICING_METADATA.version) !== null;
      const syncedHasDatedVersion = Boolean(
        state.lastSyncedVersion && compareDatedFeedVersion(state.lastSyncedVersion, PRICING_METADATA.version) !== null
      );
      if (!hasDatedVersion && (isOfficialPricingFeedUrl(targetUrl) || syncedHasDatedVersion)) {
        throw new Error(bt('pricing.err.table_invalid'));
      }
      const cmpToSynced = compareFeedFreshness(
        { version: feedVersion, updatedAt: feedUpdatedAt },
        { version: state.lastSyncedVersion, updatedAt: state.lastSyncedUpdatedAt }
      );
      if (cmpToSynced !== null && cmpToSynced < 0) {
        throw new Error(bt('pricing.err.feed_version_older', { feedVersion, syncedVersion: state.lastSyncedVersion }));
      }
      const cmpToBuiltin = compareFeedFreshness(
        { version: feedVersion, updatedAt: feedUpdatedAt },
        { version: PRICING_METADATA.version, updatedAt: PRICING_METADATA.updatedAt }
      );
      const isOlderDatedFeed = (cmpToBuiltin !== null && cmpToBuiltin < 0) || !hasDatedVersion;
      const shaUnchanged = Boolean(
        cacheValid &&
        state.lastSyncedSha256 &&
        sha256 === state.lastSyncedSha256 &&
        (cmpToSynced === null || cmpToSynced === 0)
      );
      if (shaUnchanged && !force) {
        const finalizeShaUnchanged = async () => {
          resetAndRegisterRemoteModelMetadata(remoteMeta, {
            onlyNewEntries: isOlderDatedFeed,
            authoritativeSnapshot: !isOlderDatedFeed,
            ...(feedUpdatedAt ? { updatedAt: feedUpdatedAt } : {}),
          });
          state.lastRemoteSyncAt = now;
          state.lastCheckAt = now;
          state.nextAutoSyncAt = now + 86_400_000;
          state.lastSyncSuccess = true;
          state.lastCheckSuccess = true;
          state.lastSyncError = null;
          state.lastSyncedSourceUrl = targetUrl;
          if (fetched.etag) state.lastSyncedEtag = fetched.etag;
          await persistPricingSyncStatus(pricingSyncStatePath, state);
          return {
            synced: true,
            unchanged: true,
            count: Object.keys(validated).length,
            sourceUrl: targetUrl,
            version: feedVersion,
            updatedAt: feedUpdatedAt,
          };
        };
        if (shouldProbeNextOnUnchanged) {
          deferredCdnUnchanged = finalizeShaUnchanged;
          continue;
        }
        return await finalizeShaUnchanged();
      }

      const persistedPrices = isOlderDatedFeed
        ? Object.fromEntries(Object.entries(validated).filter(([k]) => !Object.hasOwn(DEFAULT_API_PRICES, k)))
        : validated;
      const finalizeWrite = async () => {
        await atomicJson(remotePricingCachePath, {
          version: 1,
          syncedAt: new Date(now).toISOString(),
          sourceUrl: targetUrl,
          feedVersion,
          ...(feedUpdatedAt ? { feedUpdatedAt } : {}),
          sha256,
          ...(remoteMeta.aliases !== undefined ? { aliases: remoteMeta.aliases } : {}),
          ...(remoteMeta.activeModels ? { activeModels: remoteMeta.activeModels } : {}),
          ...(remoteMeta.feedModels ? { feedModels: remoteMeta.feedModels } : {}),
          ...(remoteMeta.models ? { models: remoteMeta.models } : {}),
          prices: persistedPrices,
        });
        resetAndRegisterRemoteModelMetadata(remoteMeta, {
          onlyNewEntries: isOlderDatedFeed,
          authoritativeSnapshot: !isOlderDatedFeed,
          ...(feedUpdatedAt ? { updatedAt: feedUpdatedAt } : {}),
        });
        state.lastRemoteSyncAt = now;
        state.lastCheckAt = now;
        state.nextAutoSyncAt = now + 86_400_000;
        state.lastSyncSuccess = true;
        state.lastCheckSuccess = true;
        state.lastSyncError = null;
        state.lastSyncedSourceUrl = targetUrl;
        if (canAdvanceBaseline) {
          state.lastSyncedVersion = feedVersion;
          state.lastSyncedUpdatedAt = feedUpdatedAt;
        }
        state.lastSyncedEtag = fetched.etag ?? '';
        state.lastSyncedSha256 = sha256;
        await persistPricingSyncStatus(pricingSyncStatePath, state);
        return {
          synced: true,
          unchanged: shaUnchanged,
          count: Object.keys(validated).length,
          sourceUrl: targetUrl,
          version: feedVersion,
          updatedAt: feedUpdatedAt,
        };
      };
      if (shaUnchanged && shouldProbeNextOnUnchanged) {
        deferredCdnUnchanged = finalizeWrite;
        continue;
      }
      return await finalizeWrite();
    } catch (err: unknown) {
      lastError = err;
    } finally {
      clearTimeout(timer);
    }
  }
  if (deferredCdnUnchanged) {
    return await deferredCdnUnchanged();
  }

  // 所有候选源均尝试失败：保留上次成功同步时间，仅推进检查时间戳与 5 分钟重试冷却
  state.nextAutoSyncAt = now + 300_000;
  state.lastCheckAt = now;
  state.lastSyncSuccess = false;
  state.lastCheckSuccess = false;
  state.lastSyncError = sanitizeError(lastError instanceof Error ? lastError.message : String(lastError));
  await persistPricingSyncStatus(pricingSyncStatePath, state);
  return { synced: false, error: state.lastSyncError ?? undefined };
}

export function buildPricingSyncStatus(options: {
  autoSyncEnabled: boolean;
  state: PricingSyncMutableState;
  remotePricingUrl: string;
  modelCount: number;
}) {
  const { autoSyncEnabled, state, remotePricingUrl, modelCount } = options;
  const rawVersion = state.lastSyncedVersion || PRICING_METADATA.version;
  const cmpRawToBuiltin = compareDatedFeedVersion(rawVersion, PRICING_METADATA.version);
  const effectiveVersion = cmpRawToBuiltin !== null && cmpRawToBuiltin < 0
    ? PRICING_METADATA.version
    : rawVersion;
  const effectiveCheckAt = Math.max(state.lastCheckAt, state.lastRemoteSyncAt);
  return {
    autoSyncEnabled,
    lastSyncAt: state.lastRemoteSyncAt,
    lastCheckAt: effectiveCheckAt,
    lastSyncSuccess: state.lastSyncSuccess,
    lastCheckSuccess: state.lastCheckAt ? state.lastCheckSuccess : state.lastSyncSuccess,
    lastSyncError: state.lastSyncError,
    feedVersion: effectiveVersion,
    sourceUrl: state.lastSyncedSourceUrl || remotePricingUrl,
    modelCount,
  };
}
