import { createHash } from 'node:crypto';
import { lstat, open } from 'node:fs/promises';
import {
  SUPPORTED_BUNDLES,
  compareSemverString,
  getLatestSupportedBundleVersion,
} from './bundle.js';
import { validateEntries } from './dictionary.js';
import { bt } from './i18n.js';
import { isOwnedByCurrentUser, safeOpenFlagsNoFollow } from './platform/index.js';
import { resolveOutboundFetch } from './proxy.js';
import { APP_VERSION } from './version.js';

export const DICTIONARY_FEED_ALLOWED_HOSTS = new Set([
  'raw.githubusercontent.com',
  'cdn.jsdelivr.net',
  'api.github.com',
]);

export const DEFAULT_DICTIONARY_MANIFEST_URLS = [
  'https://raw.githubusercontent.com/Enzoo404/gravitybox/main/assets/ui-extraction-manifest.json',
  'https://cdn.jsdelivr.net/gh/Enzoo404/gravitybox@main/assets/ui-extraction-manifest.json',
  'https://api.github.com/repos/Enzoo404/gravitybox/contents/assets/ui-extraction-manifest.json?ref=main',
];

export const DEFAULT_DICTIONARY_BASE_URLS = [
  'https://raw.githubusercontent.com/Enzoo404/gravitybox/main/dict/base.json',
  'https://cdn.jsdelivr.net/gh/Enzoo404/gravitybox@main/dict/base.json',
  'https://api.github.com/repos/Enzoo404/gravitybox/contents/dict/base.json?ref=main',
];

export const MAX_MANIFEST_BYTES = 512 * 1024;
export const MAX_DICTIONARY_BYTES = 2 * 1024 * 1024;
export const MAX_CACHE_READ_BYTES = Math.trunc(2.5 * 1024 * 1024);
export const MAX_REMOTE_ENTRIES = 25_000;
export const MAX_MANIFEST_VERSIONS = 256;
export const MAX_REMOTE_BUNDLES = 128;
export const MIN_BUILTIN_RETENTION_RATIO = 0.85;
export const SYNC_COOLDOWN_SUCCESS_MS = 86_400_000;
export const SYNC_COOLDOWN_FAILURE_MS = 300_000;
export const FETCH_TIMEOUT_MS = 6_000;
const MAX_REDIRECTS = 3;

export const VERSION_KEY_RE = /^\d+\.\d+\.\d+$/;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const CTRL_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;
const BIDI_CHAR_RE = /[\u202A-\u202E\u2066-\u2069]/;
const UNSAFE_SCRIPT_RE = /<\s*script\b|javascript\s*:|data\s*:\s*text\/html/i;
const URL_IN_TEXT_RE = /https?:\/\//i;

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '[::1]';
}

function isAllowedOfficialRepoPath(hostname: string, pathname: string): boolean {
  if (hostname === 'raw.githubusercontent.com') {
    return pathname.startsWith('/Enzoo404/gravitybox/main/');
  }
  if (hostname === 'cdn.jsdelivr.net') {
    return pathname.startsWith('/gh/Enzoo404/gravitybox@main/');
  }
  if (hostname === 'api.github.com') {
    return pathname.startsWith('/repos/Enzoo404/gravitybox/contents/');
  }
  return false;
}

export function assertAllowedDictionaryFeedUrl(
  rawUrl: unknown,
  options?: { allowLoopback?: boolean }
): string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error(bt('dictionary_feed.err.url_invalid'));
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(bt('dictionary_feed.err.url_format_invalid'));
  }
  if (parsed.username || parsed.password) {
    throw new Error(bt('dictionary_feed.err.url_credentials_forbidden'));
  }
  const hostname = parsed.hostname.toLowerCase();
  if (options?.allowLoopback && isLoopbackHost(hostname) && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
    return parsed.href;
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(bt('dictionary_feed.err.https_trusted_only'));
  }
  if (!DICTIONARY_FEED_ALLOWED_HOSTS.has(hostname) || !isAllowedOfficialRepoPath(hostname, parsed.pathname)) {
    throw new Error(bt('dictionary_feed.err.https_trusted_only'));
  }
  return parsed.href;
}

export interface FetchedAssetResult {
  notModified: boolean;
  bytes?: Uint8Array;
  etag: string | null;
}

export async function fetchBoundedDictionaryAsset(
  initialUrl: string,
  signal: AbortSignal,
  options: { maxBytes: number; etag?: string | null; force?: boolean; allowLoopback?: boolean }
): Promise<FetchedAssetResult> {
  let currentUrl = assertAllowedDictionaryFeedUrl(initialUrl, { allowLoopback: options.allowLoopback });
  const initialIsHttps = new URL(currentUrl).protocol === 'https:';
  let res: Response | null = null;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const parsedCurrent = new URL(currentUrl);
    const headers: Record<string, string> = {
      'User-Agent': `GravityBox/${APP_VERSION}`,
    };
    if (parsedCurrent.hostname.toLowerCase() === 'api.github.com') {
      headers['Accept'] = 'application/vnd.github.raw+json';
      headers['X-GitHub-Api-Version'] = '2022-11-28';
    } else {
      headers['Accept'] = 'application/json';
    }
    if (options.etag) {
      headers['If-None-Match'] = options.etag;
    }
    if (options.force) {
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
      if (!loc) throw new Error(`HTTP ${res.status}`);
      const nextUrl = assertAllowedDictionaryFeedUrl(new URL(loc, currentUrl).href, {
        allowLoopback: options.allowLoopback,
      });
      if (initialIsHttps && new URL(nextUrl).protocol !== 'https:') {
        throw new Error(bt('dictionary_feed.err.https_trusted_only'));
      }
      currentUrl = nextUrl;
      continue;
    }
    break;
  }
  if (!res) throw new Error(bt('dictionary_feed.err.url_invalid'));
  if (res.status >= 300 && res.status < 400 && res.status !== 304) {
    throw new Error(bt('dictionary_feed.err.too_many_redirects'));
  }
  if (res.url) {
    const verifiedFinal = assertAllowedDictionaryFeedUrl(res.url, { allowLoopback: options.allowLoopback });
    if (initialIsHttps && new URL(verifiedFinal).protocol !== 'https:') {
      throw new Error(bt('dictionary_feed.err.https_trusted_only'));
    }
  }
  const responseEtag = res.headers?.get?.('etag') ?? null;
  if (res.status === 304) {
    return { notModified: true, etag: responseEtag ?? options.etag ?? null };
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const contentLen = Number(res.headers?.get?.('content-length') ?? 0);
  if (Number.isFinite(contentLen) && contentLen > options.maxBytes) {
    throw new Error(bt('dictionary_feed.err.response_too_large'));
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
        if (totalBytes > options.maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(bt('dictionary_feed.err.response_too_large'));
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
  if (rawBuf.byteLength > options.maxBytes) {
    throw new Error(bt('dictionary_feed.err.response_too_large'));
  }
  return { notModified: false, bytes: new Uint8Array(rawBuf), etag: responseEtag };
}

export function parseFetchedJsonAsset(
  rawBytes: Uint8Array,
  maxBytes: number,
  expectKind: 'manifest' | 'dictionary'
): { data: unknown; sha256: string } {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let effectiveBytes = rawBytes;
  let data: unknown = JSON.parse(decoder.decode(effectiveBytes));
  if (
    data &&
    typeof data === 'object' &&
    !Array.isArray(data) &&
    typeof (data as Record<string, unknown>).content === 'string' &&
    (data as Record<string, unknown>).encoding === 'base64' &&
    (expectKind === 'manifest'
      ? !(data as Record<string, unknown>).versions
      : (data as Record<string, unknown>).type === 'file' ||
        typeof (data as Record<string, unknown>).size === 'number')
  ) {
    effectiveBytes = new Uint8Array(Buffer.from((data as Record<string, unknown>).content as string, 'base64'));
    if (effectiveBytes.byteLength > maxBytes) {
      throw new Error(bt('dictionary_feed.err.response_too_large'));
    }
    data = JSON.parse(decoder.decode(effectiveBytes));
  }
  const sha256 = createHash('sha256').update(effectiveBytes).digest('hex');
  return { data, sha256 };
}

export interface SanitizedRemoteManifest {
  latestVersion: string;
  latestVerifiedAt: string;
  totalVersions: number;
  remoteOnlyBundles: Record<string, string>;
  dictionaryBaseSha256?: string;
}

export class ManifestOlderThanBuiltinError extends Error {
  readonly code = 'MANIFEST_OLDER_THAN_BUILTIN';
  constructor(
    readonly remoteVersion: string,
    readonly builtinVersion: string
  ) {
    super(
      bt('dictionary_feed.err.manifest_older', {
        remoteVersion,
        builtinVersion,
      })
    );
  }
}

export function sanitizeRemoteManifest(
  raw: unknown,
  builtinLatestVersion = getLatestSupportedBundleVersion()
): SanitizedRemoteManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(bt('dictionary_feed.err.manifest_invalid'));
  }
  const doc = raw as Record<string, unknown>;
  if (doc.schema !== 1 || !doc.versions || typeof doc.versions !== 'object' || Array.isArray(doc.versions)) {
    throw new Error(bt('dictionary_feed.err.manifest_invalid'));
  }
  let dictionaryBaseSha256: string | undefined;
  if (Object.hasOwn(doc, 'dictionaryBaseSha256') && doc.dictionaryBaseSha256 !== undefined) {
    if (typeof doc.dictionaryBaseSha256 !== 'string' || !SHA256_HEX_RE.test(doc.dictionaryBaseSha256)) {
      throw new Error(bt('dictionary_feed.err.manifest_invalid'));
    }
    dictionaryBaseSha256 = doc.dictionaryBaseSha256;
  }
  const remoteOnlyBundles: Record<string, string> = Object.create(null);
  let latestVersion = '';
  let latestVerifiedMs = 0;
  let latestVerifiedAt = '';
  let totalVersions = 0;
  let remoteCount = 0;

  for (const [ver, meta] of Object.entries(doc.versions as Record<string, unknown>)) {
    if (totalVersions >= MAX_MANIFEST_VERSIONS) break;
    if (!VERSION_KEY_RE.test(ver) || !meta || typeof meta !== 'object' || Array.isArray(meta)) continue;
    const metaObj = meta as Record<string, unknown>;
    const sha = metaObj.bundleSha256;
    if (typeof sha !== 'string' || !SHA256_HEX_RE.test(sha)) continue;
    const isBuiltinVersion = SUPPORTED_BUNDLES.has(ver);
    const verifiedAtRaw = metaObj.byteVerifiedAt;
    const parsedVerifiedMs =
      typeof verifiedAtRaw === 'string' && verifiedAtRaw.trim() ? Date.parse(verifiedAtRaw) : Number.NaN;
    const hasExplicitByteExtraction =
      metaObj.trust === 'explicit-byte-extraction' &&
      metaObj.byteVerifiedThisRun !== false &&
      Number.isFinite(parsedVerifiedMs);

    if (!isBuiltinVersion && !hasExplicitByteExtraction) {
      // 非内置版本必须提供明确字节提取证据与验收时间，禁止未验收快照提升指纹或提前宣告覆盖
      continue;
    }

    totalVersions += 1;
    if (!latestVersion || compareSemverString(ver, latestVersion) > 0) {
      latestVersion = ver;
    }
    if (Number.isFinite(parsedVerifiedMs) && parsedVerifiedMs > latestVerifiedMs) {
      latestVerifiedMs = parsedVerifiedMs;
      latestVerifiedAt = new Date(parsedVerifiedMs).toISOString();
    }
    if (!isBuiltinVersion && remoteCount < MAX_REMOTE_BUNDLES) {
      remoteOnlyBundles[ver] = sha;
      remoteCount += 1;
    }
  }

  if (!latestVersion || totalVersions === 0) {
    throw new Error(bt('dictionary_feed.err.manifest_invalid'));
  }
  if (builtinLatestVersion && compareSemverString(latestVersion, builtinLatestVersion) < 0) {
    throw new ManifestOlderThanBuiltinError(latestVersion, builtinLatestVersion);
  }

  return {
    latestVersion,
    latestVerifiedAt,
    totalVersions,
    remoteOnlyBundles,
    ...(dictionaryBaseSha256 ? { dictionaryBaseSha256 } : {}),
  };
}

export function sanitizeRemoteDictionaryEntries(
  raw: unknown,
  builtinEntryCount: number
): { entries: Record<string, string>; count: number } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(bt('dictionary_feed.err.dict_invalid', { reason: bt('dictionary.err.must_be_object', { file: 'remote-base.json' }) }));
  }
  const obj = raw as Record<string, unknown>;
  if (Object.hasOwn(obj, 'templateRules') && typeof obj.templateRules !== 'string') {
    throw new Error(bt('dictionary_feed.err.template_rules_unsupported'));
  }

  let entries: Record<string, string>;
  try {
    entries = validateEntries(raw, 'remote-base.json');
  } catch (error) {
    throw new Error(bt('dictionary_feed.err.dict_invalid', { reason: (error as Error).message }));
  }

  const count = Object.keys(entries).length;
  if (count === 0 || count > MAX_REMOTE_ENTRIES) {
    throw new Error(bt('dictionary_feed.err.dict_invalid', { reason: `entry count ${count}` }));
  }
  if (builtinEntryCount > 0) {
    const minCount = Math.floor(builtinEntryCount * MIN_BUILTIN_RETENTION_RATIO);
    if (count < minCount) {
      throw new Error(bt('dictionary_feed.err.dict_shrunk', { count, minCount }));
    }
  }

  for (const [key, value] of Object.entries(entries)) {
    if (
      CTRL_CHAR_RE.test(value) ||
      BIDI_CHAR_RE.test(value) ||
      UNSAFE_SCRIPT_RE.test(value) ||
      (URL_IN_TEXT_RE.test(value) && !URL_IN_TEXT_RE.test(key))
    ) {
      throw new Error(bt('dictionary_feed.err.dict_unsafe_content'));
    }
  }

  return { entries, count };
}

export interface BuiltinBaseline {
  sha256: string;
  entryCount: number;
  entries: Record<string, string>;
  latestVersion: string;
}

export interface RemoteDictionaryCacheDoc {
  schema: 1;
  syncedAt: string;
  sourceUrl: string;
  manifestLatestVersion: string;
  manifestLatestVerifiedAt?: string;
  manifestSha256: string;
  manifestDictionaryBaseSha256?: string;
  baseSha256: string;
  cachedForBuiltinSha256: string;
  cachedForBuiltinVersion: string;
  bundles: Record<string, string>;
  entries: Record<string, string>;
}

export interface DictionarySyncStateDoc {
  autoSyncEnabled?: boolean;
  active?: boolean;
  lastSyncAt?: number;
  lastCheckAt?: number;
  lastSyncSuccess?: boolean;
  lastCheckSuccess?: boolean;
  lastSyncError?: string | null;
  lastSyncedSourceUrl?: string;
  lastSyncedManifestVersion?: string;
  lastSyncedManifestSha256?: string;
  lastSyncedManifestEtag?: string;
  lastSyncedBaseSha256?: string;
  lastSyncedBaseEtag?: string;
  lastSyncedBundles?: Record<string, string>;
  lastSyncedEntryCount?: number;
}

export interface DictionarySyncStatus {
  autoSyncEnabled: boolean;
  active: boolean;
  lastSyncAt: number;
  lastCheckAt: number;
  lastSyncSuccess: boolean;
  lastCheckSuccess: boolean;
  lastSyncError: string | null;
  latestAntigravityVersion: string;
  builtinAntigravityVersion: string;
  entryCount: number;
  remoteBundleCount: number;
  sourceUrl: string;
}

export interface DictionarySyncCheckResult {
  synced: boolean;
  unchanged?: boolean;
  upToDateWithBuiltin?: boolean;
  builtinNewerThanRemote?: boolean;
  active: boolean;
  entryCount: number;
  latestAntigravityVersion: string;
  builtinAntigravityVersion: string;
  remoteBundleCount: number;
  sourceUrl?: string;
  error?: string;
}

export function isCdnMirrorUrl(rawUrl: string): boolean {
  try {
    return new URL(rawUrl).hostname.toLowerCase() === 'cdn.jsdelivr.net';
  } catch {
    return false;
  }
}

export async function readSafeCacheText(filePath: string, maxBytes: number): Promise<string | null> {
  let st;
  try {
    st = await lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (st.isSymbolicLink() || !st.isFile() || !isOwnedByCurrentUser(st) || st.size > maxBytes) {
    return null;
  }
  const fh = await open(filePath, safeOpenFlagsNoFollow());
  try {
    const fst = await fh.stat();
    if (!fst.isFile() || fst.dev !== st.dev || fst.ino !== st.ino || !isOwnedByCurrentUser(fst) || fst.size > maxBytes) {
      return null;
    }
    const content = await fh.readFile('utf8');
    if (Buffer.byteLength(content, 'utf8') > maxBytes) return null;
    return content;
  } finally {
    await fh.close();
  }
}

export function sanitizeCachedRemoteBundles(rawBundles: unknown): Record<string, string> {
  if (!rawBundles || typeof rawBundles !== 'object' || Array.isArray(rawBundles)) {
    return Object.create(null);
  }
  const out: Record<string, string> = Object.create(null);
  let count = 0;
  for (const [ver, sha] of Object.entries(rawBundles as Record<string, unknown>)) {
    if (!VERSION_KEY_RE.test(ver) || typeof sha !== 'string' || !SHA256_HEX_RE.test(sha)) continue;
    if (SUPPORTED_BUNDLES.has(ver)) continue;
    out[ver] = sha;
    count += 1;
    if (count >= MAX_REMOTE_BUNDLES) break;
  }
  return out;
}
