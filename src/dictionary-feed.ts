import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  SUPPORTED_BUNDLES,
  clearRemoteBundleFingerprints,
  compareSemverString,
  getLatestSupportedBundleVersion,
  setRemoteBundleFingerprints,
} from './bundle.js';
import { validateEntries } from './dictionary.js';
import { atomicJson, sanitizeError } from './files.js';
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

const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_DICTIONARY_BYTES = 2 * 1024 * 1024;
const MAX_CACHE_READ_BYTES = Math.trunc(2.5 * 1024 * 1024);
const MAX_REMOTE_ENTRIES = 25_000;
const MAX_MANIFEST_VERSIONS = 256;
const MAX_REMOTE_BUNDLES = 128;
const MIN_BUILTIN_RETENTION_RATIO = 0.85;
const SYNC_COOLDOWN_SUCCESS_MS = 86_400_000;
const SYNC_COOLDOWN_FAILURE_MS = 300_000;
const FETCH_TIMEOUT_MS = 6_000;
const MAX_REDIRECTS = 3;

const VERSION_KEY_RE = /^\d+\.\d+\.\d+$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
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

interface FetchedAssetResult {
  notModified: boolean;
  bytes?: Uint8Array;
  etag: string | null;
}

async function fetchBoundedDictionaryAsset(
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

function parseFetchedJsonAsset(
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

class ManifestOlderThanBuiltinError extends Error {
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

interface BuiltinBaseline {
  sha256: string;
  entryCount: number;
  entries: Record<string, string>;
  latestVersion: string;
}

interface RemoteDictionaryCacheDoc {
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

interface DictionarySyncStateDoc {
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

function isCdnMirrorUrl(rawUrl: string): boolean {
  try {
    return new URL(rawUrl).hostname.toLowerCase() === 'cdn.jsdelivr.net';
  } catch {
    return false;
  }
}

async function readSafeCacheText(filePath: string, maxBytes: number): Promise<string | null> {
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

export class DictionaryFeedManager {
  readonly feedDir: string;
  readonly cachePath: string;
  readonly statePath: string;
  readonly prefsPath: string;
  readonly baseDir: string;
  private readonly testBaseUrl?: string;
  private readonly onApplied: (entries: Record<string, string> | null) => Promise<void>;

  private autoSyncEnabled = false;
  private active = false;
  private lastSyncAt = 0;
  private lastCheckAt = 0;
  private lastSyncSuccess = false;
  private lastCheckSuccess = false;
  private nextAutoSyncAt = 0;
  private lastSyncError: string | null = null;
  private lastSyncedSourceUrl = DEFAULT_DICTIONARY_BASE_URLS[0]!;
  private lastSyncedManifestVersion = '';
  private lastSyncedManifestSha256 = '';
  private lastSyncedManifestEtag = '';
  private lastSyncedBaseSha256 = '';
  private lastSyncedBaseEtag = '';
  private lastSyncedBundles: Record<string, string> = Object.create(null);
  private lastSyncedEntryCount = 0;
  private builtinEntryCount = 0;
  private builtinLatestVersion = getLatestSupportedBundleVersion();
  private syncInFlight: Promise<DictionarySyncCheckResult> | null = null;
  private opChain: Promise<void> = Promise.resolve();

  constructor(options: {
    stateDir: string;
    baseDir: string;
    onApplied: (entries: Record<string, string> | null) => Promise<void>;
    testBaseUrl?: string;
  }) {
    this.feedDir = join(options.stateDir, 'remote-feed');
    this.cachePath = join(this.feedDir, 'dictionary-cache.json');
    this.statePath = join(this.feedDir, 'dictionary-sync-state.json');
    this.prefsPath = join(this.feedDir, 'dictionary-preferences.json');
    this.baseDir = options.baseDir;
    this.onApplied = options.onApplied;
    this.testBaseUrl = options.testBaseUrl?.trim() ? options.testBaseUrl.trim().replace(/\/+$/, '') : undefined;
    if (this.testBaseUrl) {
      this.lastSyncedSourceUrl = `${this.testBaseUrl}/dict/base.json`;
    }
  }

  private getCandidatePairs(): Array<{ manifestUrl: string; baseUrl: string; allowLoopback: boolean }> {
    if (this.testBaseUrl) {
      return [
        {
          manifestUrl: `${this.testBaseUrl}/assets/ui-extraction-manifest.json`,
          baseUrl: `${this.testBaseUrl}/dict/base.json`,
          allowLoopback: true,
        },
      ];
    }
    return DEFAULT_DICTIONARY_MANIFEST_URLS.map((manifestUrl, idx) => ({
      manifestUrl,
      baseUrl: DEFAULT_DICTIONARY_BASE_URLS[idx]!,
      allowLoopback: false,
    }));
  }

  private async readBuiltinBaseline(): Promise<BuiltinBaseline> {
    const builtinLatest = getLatestSupportedBundleVersion();
    this.builtinLatestVersion = builtinLatest;
    const basePath = join(this.baseDir, 'base.json');
    try {
      const raw = await readFile(basePath, 'utf8');
      const sha256 = createHash('sha256').update(raw, 'utf8').digest('hex');
      const parsed = validateEntries(JSON.parse(raw), 'base.json');
      const entryCount = Object.keys(parsed).length;
      this.builtinEntryCount = entryCount;
      return { sha256, entryCount, entries: parsed, latestVersion: builtinLatest };
    } catch {
      return { sha256: '', entryCount: 0, entries: Object.create(null), latestVersion: builtinLatest };
    }
  }

  private sanitizeCachedRemoteBundles(rawBundles: unknown): Record<string, string> {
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

  private async assertSafeFeedDir(allowMissing: boolean): Promise<boolean> {
    let st;
    try {
      st = await lstat(this.feedDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && allowMissing) {
        return false;
      }
      throw error;
    }
    if (st.isSymbolicLink() || !st.isDirectory() || !isOwnedByCurrentUser(st)) {
      throw new Error('Unsafe remote-feed directory (symlink or unexpected ownership)');
    }
    return true;
  }

  private async loadValidRemoteCache(baseline: BuiltinBaseline): Promise<RemoteDictionaryCacheDoc | null> {
    try {
      const dirExists = await this.assertSafeFeedDir(true);
      if (!dirExists) return null;
      const raw = await readSafeCacheText(this.cachePath, MAX_CACHE_READ_BYTES);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<RemoteDictionaryCacheDoc>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.schema !== 1) {
        return null;
      }
      const manifestVer = typeof parsed.manifestLatestVersion === 'string' ? parsed.manifestLatestVersion.trim() : '';
      if (!VERSION_KEY_RE.test(manifestVer)) return null;
      if (baseline.latestVersion && compareSemverString(manifestVer, baseline.latestVersion) < 0) {
        return null;
      }
      if (
        baseline.latestVersion &&
        compareSemverString(manifestVer, baseline.latestVersion) === 0 &&
        baseline.sha256 &&
        parsed.cachedForBuiltinSha256 !== baseline.sha256
      ) {
        return null;
      }

      const bundles = this.sanitizeCachedRemoteBundles(parsed.bundles);
      const { entries } = sanitizeRemoteDictionaryEntries(parsed.entries, baseline.entryCount);
      const baseSha256 = typeof parsed.baseSha256 === 'string' ? parsed.baseSha256 : '';
      if (baseline.sha256 && baseSha256 === baseline.sha256 && Object.keys(bundles).length === 0) {
        return null;
      }

      return {
        schema: 1,
        syncedAt: typeof parsed.syncedAt === 'string' ? parsed.syncedAt : '',
        sourceUrl: typeof parsed.sourceUrl === 'string' ? parsed.sourceUrl : '',
        manifestLatestVersion: manifestVer,
        ...(typeof parsed.manifestLatestVerifiedAt === 'string'
          ? { manifestLatestVerifiedAt: parsed.manifestLatestVerifiedAt }
          : {}),
        manifestSha256: typeof parsed.manifestSha256 === 'string' ? parsed.manifestSha256 : '',
        ...(typeof parsed.manifestDictionaryBaseSha256 === 'string' && SHA256_HEX_RE.test(parsed.manifestDictionaryBaseSha256)
          ? { manifestDictionaryBaseSha256: parsed.manifestDictionaryBaseSha256 }
          : {}),
        baseSha256,
        cachedForBuiltinSha256: typeof parsed.cachedForBuiltinSha256 === 'string' ? parsed.cachedForBuiltinSha256 : '',
        cachedForBuiltinVersion: typeof parsed.cachedForBuiltinVersion === 'string' ? parsed.cachedForBuiltinVersion : '',
        bundles,
        entries,
      };
    } catch {
      return null;
    }
  }

  private async ensureFeedDir(): Promise<void> {
    const exists = await this.assertSafeFeedDir(true);
    if (!exists) {
      await mkdir(this.feedDir, { recursive: true, mode: 0o700 });
      await this.assertSafeFeedDir(false);
    }
  }

  private async persistSyncState(): Promise<void> {
    await this.ensureFeedDir();
    await atomicJson(this.statePath, {
      lastSyncAt: this.lastSyncAt,
      lastCheckAt: this.lastCheckAt,
      lastSyncSuccess: this.lastSyncSuccess,
      lastCheckSuccess: this.lastCheckSuccess,
      lastSyncError: this.lastSyncError,
      active: this.active,
      lastSyncedSourceUrl: this.lastSyncedSourceUrl,
      lastSyncedManifestVersion: this.lastSyncedManifestVersion,
      lastSyncedManifestSha256: this.lastSyncedManifestSha256,
      lastSyncedManifestEtag: this.lastSyncedManifestEtag,
      lastSyncedBaseSha256: this.lastSyncedBaseSha256,
      lastSyncedBaseEtag: this.lastSyncedBaseEtag,
      lastSyncedBundles: this.lastSyncedBundles,
      lastSyncedEntryCount: this.lastSyncedEntryCount,
    }).catch(() => {});
  }

  private async readSafeCacheJson<T extends object>(filePath: string): Promise<T | null> {
    try {
      const raw = await readSafeCacheText(filePath, 256 * 1024);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      return parsed as T;
    } catch {
      return null;
    }
  }

  private async safeUnlinkCachePath(rejectUnsafeFile: boolean): Promise<boolean> {
    const dirExists = await this.assertSafeFeedDir(true);
    if (!dirExists) return false;
    let st;
    try {
      st = await lstat(this.cachePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
    if (st.isSymbolicLink() || !st.isFile() || !isOwnedByCurrentUser(st)) {
      if (rejectUnsafeFile) {
        throw new Error('Unsafe remote-feed cache file (symlink or unexpected ownership)');
      }
      return false;
    }
    try {
      await unlink(this.cachePath);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
  }

  async hydrateOnStartup(configuredDefaultEnabled = false): Promise<{
    entries: Record<string, string> | null;
    bundles: Record<string, string>;
  }> {
    const baseline = await this.readBuiltinBaseline();
    const feedDirSafe = await this.assertSafeFeedDir(true).then(() => true, () => false);
    const prefs = feedDirSafe
      ? await this.readSafeCacheJson<{ enabled?: boolean }>(this.prefsPath)
      : null;
    if (prefs && typeof prefs.enabled === 'boolean') {
      this.autoSyncEnabled = prefs.enabled;
    } else {
      this.autoSyncEnabled = configuredDefaultEnabled === true;
    }

    const savedState = feedDirSafe
      ? await this.readSafeCacheJson<DictionarySyncStateDoc>(this.statePath)
      : null;
    if (savedState && typeof savedState === 'object') {
      if (typeof savedState.lastSyncAt === 'number' && Number.isFinite(savedState.lastSyncAt)) {
        this.lastSyncAt = savedState.lastSyncAt;
      }
      if (typeof savedState.lastCheckAt === 'number' && Number.isFinite(savedState.lastCheckAt)) {
        this.lastCheckAt = savedState.lastCheckAt;
      }
      if (typeof savedState.lastSyncSuccess === 'boolean') this.lastSyncSuccess = savedState.lastSyncSuccess;
      if (typeof savedState.lastCheckSuccess === 'boolean') this.lastCheckSuccess = savedState.lastCheckSuccess;
      if (typeof savedState.lastSyncError === 'string' || savedState.lastSyncError === null) {
        this.lastSyncError = savedState.lastSyncError;
      }
      if (typeof savedState.lastSyncedSourceUrl === 'string' && savedState.lastSyncedSourceUrl) {
        this.lastSyncedSourceUrl = savedState.lastSyncedSourceUrl;
      }
      if (typeof savedState.lastSyncedManifestVersion === 'string') {
        this.lastSyncedManifestVersion = savedState.lastSyncedManifestVersion;
      }
      if (typeof savedState.lastSyncedManifestSha256 === 'string') {
        this.lastSyncedManifestSha256 = savedState.lastSyncedManifestSha256;
      }
      if (typeof savedState.lastSyncedManifestEtag === 'string') {
        this.lastSyncedManifestEtag = savedState.lastSyncedManifestEtag;
      }
      if (typeof savedState.lastSyncedBaseSha256 === 'string') {
        this.lastSyncedBaseSha256 = savedState.lastSyncedBaseSha256;
      }
      if (typeof savedState.lastSyncedBaseEtag === 'string') {
        this.lastSyncedBaseEtag = savedState.lastSyncedBaseEtag;
      }
      this.lastSyncedBundles = this.sanitizeCachedRemoteBundles(savedState.lastSyncedBundles);
      if (typeof savedState.lastSyncedEntryCount === 'number' && Number.isFinite(savedState.lastSyncedEntryCount)) {
        this.lastSyncedEntryCount = savedState.lastSyncedEntryCount;
      }
    }

    const validCache = await this.loadValidRemoteCache(baseline);
    if (validCache) {
      setRemoteBundleFingerprints(validCache.bundles);
      this.active = true;
      this.lastSyncedManifestVersion = validCache.manifestLatestVersion;
      this.lastSyncedManifestSha256 = validCache.manifestSha256;
      this.lastSyncedBaseSha256 = validCache.baseSha256;
      this.lastSyncedBundles = validCache.bundles;
      this.lastSyncedEntryCount = Object.keys(validCache.entries).length;
      if (validCache.sourceUrl) this.lastSyncedSourceUrl = validCache.sourceUrl;
    } else {
      clearRemoteBundleFingerprints();
      const hadActiveState = savedState?.active === true;
      let removedStaleCache = false;
      try {
        removedStaleCache = await this.safeUnlinkCachePath(false);
      } catch {
        // Best-effort cleanup of stale remote cache on startup
      }
      this.active = false;
      this.lastSyncedBundles = Object.create(null);
      const builtinSuperseded = Boolean(
        this.lastSyncedManifestVersion &&
          baseline.latestVersion &&
          compareSemverString(this.lastSyncedManifestVersion, baseline.latestVersion) <= 0
      );
      if (feedDirSafe && (builtinSuperseded || hadActiveState || removedStaleCache)) {
        this.lastSyncedManifestVersion = baseline.latestVersion;
        this.lastSyncedManifestSha256 = '';
        this.lastSyncedManifestEtag = '';
        this.lastSyncedBaseSha256 = baseline.sha256;
        this.lastSyncedBaseEtag = '';
        this.lastSyncedEntryCount = baseline.entryCount;
        await this.persistSyncState();
      }
    }

    const lastAttemptAt = Math.max(this.lastCheckAt, this.lastSyncAt);
    if (lastAttemptAt > 0) {
      const cooldown =
        this.lastCheckAt > this.lastSyncAt && !this.lastCheckSuccess
          ? SYNC_COOLDOWN_FAILURE_MS
          : SYNC_COOLDOWN_SUCCESS_MS;
      this.nextAutoSyncAt = lastAttemptAt + cooldown;
    }

    return {
      entries: validCache ? validCache.entries : null,
      bundles: validCache ? validCache.bundles : Object.create(null),
    };
  }

  isAutoSyncEnabled(): boolean {
    return this.autoSyncEnabled;
  }

  async setAutoSyncEnabled(enabled: boolean): Promise<void> {
    const nextEnabled = enabled === true;
    await this.ensureFeedDir();
    await atomicJson(this.prefsPath, { enabled: nextEnabled });
    this.autoSyncEnabled = nextEnabled;
  }

  isAutoSyncDue(now = Date.now()): boolean {
    if (!this.autoSyncEnabled) return false;
    return this.nextAutoSyncAt === 0 || now >= this.nextAutoSyncAt;
  }

  /** Resets failure cooldown (e.g. after proxy settings change) without triggering any network request by itself. */
  resetFailureCooldown(): boolean {
    if (this.lastCheckAt > 0 && !this.lastCheckSuccess && this.nextAutoSyncAt > 0) {
      this.nextAutoSyncAt = 0;
      return true;
    }
    return false;
  }

  getStatus(): DictionarySyncStatus {
    const effectiveVersion =
      this.lastSyncedManifestVersion &&
      (!this.builtinLatestVersion ||
        compareSemverString(this.lastSyncedManifestVersion, this.builtinLatestVersion) >= 0)
        ? this.lastSyncedManifestVersion
        : this.builtinLatestVersion;
    const effectiveEntryCount = this.active
      ? this.lastSyncedEntryCount
      : this.builtinEntryCount;
    return {
      autoSyncEnabled: this.autoSyncEnabled,
      active: this.active,
      lastSyncAt: this.lastSyncAt,
      lastCheckAt: Math.max(this.lastCheckAt, this.lastSyncAt),
      lastSyncSuccess: this.lastSyncSuccess,
      lastCheckSuccess: this.lastCheckAt ? this.lastCheckSuccess : this.lastSyncSuccess,
      lastSyncError: this.lastSyncError,
      latestAntigravityVersion: effectiveVersion,
      builtinAntigravityVersion: this.builtinLatestVersion,
      entryCount: effectiveEntryCount,
      remoteBundleCount: this.active ? Object.keys(this.lastSyncedBundles).length : 0,
      sourceUrl: this.lastSyncedSourceUrl,
    };
  }

  private enqueueOperation<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opChain.catch(() => {}).then(fn);
    this.opChain = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  async syncNow(options: { force?: boolean } = {}): Promise<DictionarySyncCheckResult> {
    if (this.syncInFlight) return this.syncInFlight;
    const run = this.enqueueOperation(() => this.executeSyncNow(options)).finally(() => {
      if (this.syncInFlight === run) {
        this.syncInFlight = null;
      }
    });
    this.syncInFlight = run;
    return run;
  }

  private async executeSyncNow(options: { force?: boolean }): Promise<DictionarySyncCheckResult> {
    const now = Date.now();
    const force = options.force === true;
    const baseline = await this.readBuiltinBaseline();
    const existingCache = await this.loadValidRemoteCache(baseline);
    const hasManifestBaseline = Boolean(
      existingCache ||
        (!this.active &&
          this.lastSyncedManifestVersion &&
          (!baseline.latestVersion ||
            compareSemverString(this.lastSyncedManifestVersion, baseline.latestVersion) >= 0))
    );
    const hasBaseBaseline = Boolean(
      existingCache || (baseline.sha256 && this.lastSyncedBaseSha256 === baseline.sha256)
    );

    const pairs = this.getCandidatePairs();
    let lastError: unknown = null;
    let deferredCdnResult: (() => Promise<DictionarySyncCheckResult>) | null = null;
    let olderThanBuiltinCandidate: { remoteVersion: string; sourceUrl: string } | null = null;

    for (let idx = 0; idx < pairs.length; idx += 1) {
      const pair = pairs[idx]!;
      const shouldProbeNextOnUnchanged = idx + 1 < pairs.length && isCdnMirrorUrl(pair.baseUrl);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      try {
        const sameSource = !this.lastSyncedSourceUrl || pair.baseUrl === this.lastSyncedSourceUrl;
        const manifestEtag =
          hasManifestBaseline && sameSource && this.lastSyncedManifestEtag
            ? this.lastSyncedManifestEtag
            : null;
        const baseEtag =
          hasBaseBaseline && sameSource && this.lastSyncedBaseEtag
            ? this.lastSyncedBaseEtag
            : null;

        const [manifestFetch, baseFetch] = await Promise.all([
          fetchBoundedDictionaryAsset(pair.manifestUrl, controller.signal, {
            maxBytes: MAX_MANIFEST_BYTES,
            etag: manifestEtag,
            force,
            allowLoopback: pair.allowLoopback,
          }),
          fetchBoundedDictionaryAsset(pair.baseUrl, controller.signal, {
            maxBytes: MAX_DICTIONARY_BYTES,
            etag: baseEtag,
            force,
            allowLoopback: pair.allowLoopback,
          }),
        ]);

        if (
          manifestFetch.notModified &&
          baseFetch.notModified &&
          manifestEtag !== null &&
          baseEtag !== null &&
          hasManifestBaseline &&
          hasBaseBaseline
        ) {
          const finalizeNotModified = async (): Promise<DictionarySyncCheckResult> => {
            this.lastSyncAt = now;
            this.lastCheckAt = now;
            this.nextAutoSyncAt = now + SYNC_COOLDOWN_SUCCESS_MS;
            this.lastSyncSuccess = true;
            this.lastCheckSuccess = true;
            this.lastSyncError = null;
            this.lastSyncedSourceUrl = pair.baseUrl;
            if (manifestFetch.etag) this.lastSyncedManifestEtag = manifestFetch.etag;
            if (baseFetch.etag) this.lastSyncedBaseEtag = baseFetch.etag;
            await this.persistSyncState();
            const status = this.getStatus();
            return {
              synced: true,
              unchanged: true,
              upToDateWithBuiltin: !this.active,
              active: this.active,
              entryCount: status.entryCount,
              latestAntigravityVersion: status.latestAntigravityVersion,
              builtinAntigravityVersion: status.builtinAntigravityVersion,
              remoteBundleCount: status.remoteBundleCount,
              sourceUrl: pair.baseUrl,
            };
          };
          if (shouldProbeNextOnUnchanged) {
            deferredCdnResult = finalizeNotModified;
            continue;
          }
          return await finalizeNotModified();
        }

        let manifestMeta: SanitizedRemoteManifest;
        let manifestSha256: string;
        if (manifestFetch.notModified && manifestEtag !== null && hasManifestBaseline) {
          manifestMeta = {
            latestVersion: existingCache?.manifestLatestVersion ?? this.lastSyncedManifestVersion ?? baseline.latestVersion,
            latestVerifiedAt: existingCache?.manifestLatestVerifiedAt ?? '',
            totalVersions: 1,
            remoteOnlyBundles: existingCache?.bundles ?? this.lastSyncedBundles,
            ...(existingCache?.manifestDictionaryBaseSha256
              ? { dictionaryBaseSha256: existingCache.manifestDictionaryBaseSha256 }
              : {}),
          };
          manifestSha256 = existingCache?.manifestSha256 ?? this.lastSyncedManifestSha256;
        } else {
          if (manifestFetch.notModified || !manifestFetch.bytes) {
            throw new Error(bt('dictionary_feed.err.manifest_invalid'));
          }
          const parsedManifest = parseFetchedJsonAsset(manifestFetch.bytes, MAX_MANIFEST_BYTES, 'manifest');
          manifestMeta = sanitizeRemoteManifest(parsedManifest.data, baseline.latestVersion);
          manifestSha256 = parsedManifest.sha256;
        }

        if (
          this.lastSyncedManifestVersion &&
          compareSemverString(manifestMeta.latestVersion, this.lastSyncedManifestVersion) < 0
        ) {
          throw new Error(
            bt('dictionary_feed.err.manifest_older', {
              remoteVersion: manifestMeta.latestVersion,
              builtinVersion: this.lastSyncedManifestVersion,
            })
          );
        }

        let entries: Record<string, string>;
        let entryCount: number;
        let baseSha256: string;
        if (baseFetch.notModified && baseEtag !== null && hasBaseBaseline) {
          const fallbackEntries = existingCache?.entries ?? baseline.entries;
          const sanitized = sanitizeRemoteDictionaryEntries(fallbackEntries, baseline.entryCount);
          entries = sanitized.entries;
          entryCount = sanitized.count;
          baseSha256 = existingCache?.baseSha256 ?? baseline.sha256;
        } else {
          if (baseFetch.notModified || !baseFetch.bytes) {
            throw new Error(bt('dictionary_feed.err.dict_invalid', { reason: 'empty response' }));
          }
          const parsedDict = parseFetchedJsonAsset(baseFetch.bytes, MAX_DICTIONARY_BYTES, 'dictionary');
          const sanitized = sanitizeRemoteDictionaryEntries(parsedDict.data, baseline.entryCount);
          entries = sanitized.entries;
          entryCount = sanitized.count;
          baseSha256 = parsedDict.sha256;
        }

        const remoteBundleCount = Object.keys(manifestMeta.remoteOnlyBundles).length;
        if (manifestMeta.dictionaryBaseSha256 && manifestMeta.dictionaryBaseSha256 !== baseSha256) {
          throw new Error(bt('dictionary_feed.err.manifest_invalid'));
        }
        if (remoteBundleCount > 0 && !manifestMeta.dictionaryBaseSha256) {
          throw new Error(bt('dictionary_feed.err.manifest_invalid'));
        }
        const matchesBuiltinExactly =
          Boolean(baseline.sha256 && baseSha256 === baseline.sha256) && remoteBundleCount === 0;

        const prevBundles = this.sanitizeCachedRemoteBundles(this.lastSyncedBundles);
        const shaAndVersionUnchanged = Boolean(
          (matchesBuiltinExactly && !this.active) ||
            (existingCache &&
              baseSha256 === existingCache.baseSha256 &&
              manifestSha256 === existingCache.manifestSha256 &&
              JSON.stringify(manifestMeta.remoteOnlyBundles) === JSON.stringify(prevBundles))
        );

        const finalizeCommit = async (): Promise<DictionarySyncCheckResult> => {
          if (matchesBuiltinExactly) {
            const wasActive = this.active;
            const prevRemoteBundles = this.sanitizeCachedRemoteBundles(
              existingCache?.bundles ?? (this.active ? this.lastSyncedBundles : null),
            );
            const restorePreviousFingerprints = () => {
              if (Object.keys(prevRemoteBundles).length > 0) {
                setRemoteBundleFingerprints(prevRemoteBundles);
              } else {
                clearRemoteBundleFingerprints();
              }
            };
            clearRemoteBundleFingerprints();
            if (wasActive) {
              try {
                await this.onApplied(null);
              } catch (error) {
                restorePreviousFingerprints();
                throw error;
              }
            }
            try {
              await this.safeUnlinkCachePath(true);
            } catch (error) {
              if (wasActive && existingCache?.entries) {
                restorePreviousFingerprints();
                await this.onApplied(existingCache.entries).catch(() => {});
              } else {
                this.active = false;
                this.lastSyncedBundles = Object.create(null);
              }
              throw error;
            }
            this.active = false;
            this.lastSyncedBundles = Object.create(null);
            this.lastSyncedEntryCount = baseline.entryCount || entryCount;
          } else {
            if (!(shaAndVersionUnchanged && this.active && existingCache)) {
              await this.ensureFeedDir();
              const cacheDoc: RemoteDictionaryCacheDoc = {
                schema: 1,
                syncedAt: new Date(now).toISOString(),
                sourceUrl: pair.baseUrl,
                manifestLatestVersion: manifestMeta.latestVersion,
                ...(manifestMeta.latestVerifiedAt ? { manifestLatestVerifiedAt: manifestMeta.latestVerifiedAt } : {}),
                manifestSha256,
                ...(manifestMeta.dictionaryBaseSha256
                  ? { manifestDictionaryBaseSha256: manifestMeta.dictionaryBaseSha256 }
                  : {}),
                baseSha256,
                cachedForBuiltinSha256: baseline.sha256,
                cachedForBuiltinVersion: baseline.latestVersion,
                bundles: manifestMeta.remoteOnlyBundles,
                entries,
              };
              const prevRemoteBundles = this.sanitizeCachedRemoteBundles(
                existingCache?.bundles ?? (this.active ? this.lastSyncedBundles : null),
              );
              // 6-02: 先原子落盘新缓存，成功后再切换指纹与运行时词典；任一步失败均回滚至上一有效状态。
              await atomicJson(this.cachePath, cacheDoc);
              setRemoteBundleFingerprints(manifestMeta.remoteOnlyBundles);
              try {
                await this.onApplied(entries);
              } catch (error) {
                if (Object.keys(prevRemoteBundles).length > 0) {
                  setRemoteBundleFingerprints(prevRemoteBundles);
                } else {
                  clearRemoteBundleFingerprints();
                }
                if (existingCache) {
                  await atomicJson(this.cachePath, existingCache).catch(() => {});
                } else {
                  await this.safeUnlinkCachePath(false).catch(() => {});
                }
                throw error;
              }
            }
            this.active = true;
            this.lastSyncedBundles = manifestMeta.remoteOnlyBundles;
            this.lastSyncedEntryCount = entryCount;
          }

          this.lastSyncAt = now;
          this.lastCheckAt = now;
          this.nextAutoSyncAt = now + SYNC_COOLDOWN_SUCCESS_MS;
          this.lastSyncSuccess = true;
          this.lastCheckSuccess = true;
          this.lastSyncError = null;
          this.lastSyncedSourceUrl = pair.baseUrl;
          this.lastSyncedManifestVersion = manifestMeta.latestVersion;
          this.lastSyncedManifestSha256 = manifestSha256;
          if (manifestFetch.etag) this.lastSyncedManifestEtag = manifestFetch.etag;
          this.lastSyncedBaseSha256 = baseSha256;
          if (baseFetch.etag) this.lastSyncedBaseEtag = baseFetch.etag;
          await this.persistSyncState();

          return {
            synced: true,
            unchanged: shaAndVersionUnchanged,
            upToDateWithBuiltin: matchesBuiltinExactly,
            active: this.active,
            entryCount: this.active ? this.lastSyncedEntryCount : baseline.entryCount || entryCount,
            latestAntigravityVersion: manifestMeta.latestVersion,
            builtinAntigravityVersion: baseline.latestVersion,
            remoteBundleCount: this.active ? remoteBundleCount : 0,
            sourceUrl: pair.baseUrl,
          };
        };

        if (shaAndVersionUnchanged && shouldProbeNextOnUnchanged) {
          deferredCdnResult = finalizeCommit;
          continue;
        }
        return await finalizeCommit();
      } catch (error) {
        if (error instanceof ManifestOlderThanBuiltinError) {
          if (
            !olderThanBuiltinCandidate ||
            compareSemverString(error.remoteVersion, olderThanBuiltinCandidate.remoteVersion) > 0
          ) {
            olderThanBuiltinCandidate = {
              remoteVersion: error.remoteVersion,
              sourceUrl: pair.baseUrl,
            };
          }
        }
        lastError = error;
        continue;
      } finally {
        clearTimeout(timer);
      }
    }

    if (deferredCdnResult) {
      return await deferredCdnResult();
    }

    if (!this.active && olderThanBuiltinCandidate) {
      this.nextAutoSyncAt = now + SYNC_COOLDOWN_SUCCESS_MS;
      this.lastSyncAt = now;
      this.lastCheckAt = now;
      this.lastSyncSuccess = true;
      this.lastCheckSuccess = true;
      this.lastSyncError = null;
      this.lastSyncedSourceUrl = olderThanBuiltinCandidate.sourceUrl;
      if (
        !this.lastSyncedManifestVersion ||
        compareSemverString(this.lastSyncedManifestVersion, baseline.latestVersion) < 0
      ) {
        this.lastSyncedManifestVersion = baseline.latestVersion;
      }
      this.lastSyncedEntryCount = baseline.entryCount;
      await this.persistSyncState();

      const status = this.getStatus();
      return {
        synced: true,
        unchanged: true,
        upToDateWithBuiltin: true,
        builtinNewerThanRemote: true,
        active: false,
        entryCount: status.entryCount,
        latestAntigravityVersion: status.latestAntigravityVersion,
        builtinAntigravityVersion: status.builtinAntigravityVersion,
        remoteBundleCount: 0,
        sourceUrl: olderThanBuiltinCandidate.sourceUrl,
      };
    }

    this.nextAutoSyncAt = now + SYNC_COOLDOWN_FAILURE_MS;
    this.lastCheckAt = now;
    this.lastSyncSuccess = false;
    this.lastCheckSuccess = false;
    this.lastSyncError = sanitizeError((lastError as Error)?.message ?? String(lastError));
    await this.persistSyncState();

    const status = this.getStatus();
    return {
      synced: false,
      active: this.active,
      entryCount: status.entryCount,
      latestAntigravityVersion: status.latestAntigravityVersion,
      builtinAntigravityVersion: status.builtinAntigravityVersion,
      remoteBundleCount: status.remoteBundleCount,
      error: this.lastSyncError ?? undefined,
    };
  }

  async clearRemoteCache(): Promise<DictionarySyncStatus> {
    return this.enqueueOperation(async () => {
      const baseline = await this.readBuiltinBaseline();
      const feedDirExists = await this.assertSafeFeedDir(true);
      const prevCache = feedDirExists ? await this.loadValidRemoteCache(baseline) : null;
      const prevRemoteBundles = this.sanitizeCachedRemoteBundles(
        prevCache?.bundles ?? (this.active ? this.lastSyncedBundles : null),
      );
      const wasActive = this.active;
      const restorePreviousFingerprints = () => {
        if (Object.keys(prevRemoteBundles).length > 0) {
          setRemoteBundleFingerprints(prevRemoteBundles);
        } else {
          clearRemoteBundleFingerprints();
        }
      };
      clearRemoteBundleFingerprints();
      try {
        await this.onApplied(null);
      } catch (error) {
        restorePreviousFingerprints();
        throw error;
      }
      if (feedDirExists) {
        try {
          await this.safeUnlinkCachePath(true);
        } catch (error) {
          if (wasActive && prevCache?.entries) {
            restorePreviousFingerprints();
            await this.onApplied(prevCache.entries).catch(() => {});
          } else {
            this.active = false;
            this.lastSyncedBundles = Object.create(null);
          }
          throw error;
        }
      }
      this.active = false;
      this.lastSyncedBundles = Object.create(null);
      this.lastSyncedManifestVersion = baseline.latestVersion;
      this.lastSyncedManifestSha256 = '';
      this.lastSyncedManifestEtag = '';
      this.lastSyncedBaseSha256 = baseline.sha256;
      this.lastSyncedBaseEtag = '';
      this.lastSyncedEntryCount = baseline.entryCount;
      this.lastSyncError = null;
      await this.persistSyncState();
      return this.getStatus();
    });
  }
}
