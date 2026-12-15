import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  clearRemoteBundleFingerprints,
  compareSemverString,
  getLatestSupportedBundleVersion,
  setRemoteBundleFingerprints,
} from './bundle.js';
import { validateEntries } from './dictionary.js';
import { atomicJson, sanitizeError } from './files.js';
import { isOwnedByCurrentUser } from './platform/index.js';
import {
  DEFAULT_DICTIONARY_BASE_URLS,
  DEFAULT_DICTIONARY_MANIFEST_URLS,
  DICTIONARY_FEED_ALLOWED_HOSTS,
  MAX_CACHE_READ_BYTES,
  SHA256_HEX_RE,
  SYNC_COOLDOWN_FAILURE_MS,
  SYNC_COOLDOWN_SUCCESS_MS,
  VERSION_KEY_RE,
  assertAllowedDictionaryFeedUrl,
  readSafeCacheText,
  sanitizeCachedRemoteBundles,
  sanitizeRemoteDictionaryEntries,
  sanitizeRemoteManifest,
  type BuiltinBaseline,
  type DictionarySyncCheckResult,
  type DictionarySyncStateDoc,
  type DictionarySyncStatus,
  type RemoteDictionaryCacheDoc,
  type SanitizedRemoteManifest,
} from './dictionary-feed-validate.js';
import {
  clearRemoteCacheForHost,
  executeDictionaryFeedSyncNow,
  type DictionaryFeedMutableState,
  type DictionaryFeedSyncHost,
} from './dictionary-feed-sync.js';

export {
  DICTIONARY_FEED_ALLOWED_HOSTS,
  DEFAULT_DICTIONARY_MANIFEST_URLS,
  DEFAULT_DICTIONARY_BASE_URLS,
  assertAllowedDictionaryFeedUrl,
  sanitizeRemoteManifest,
  sanitizeRemoteDictionaryEntries,
};
export type {
  SanitizedRemoteManifest,
  DictionarySyncStatus,
  DictionarySyncCheckResult,
};

export class DictionaryFeedManager {
  readonly feedDir: string;
  readonly cachePath: string;
  readonly statePath: string;
  readonly prefsPath: string;
  readonly baseDir: string;
  private readonly testBaseUrl?: string;
  private readonly onApplied: (entries: Record<string, string> | null) => Promise<void>;

  private readonly state: DictionaryFeedMutableState = {
    autoSyncEnabled: false,
    active: false,
    lastSyncAt: 0,
    lastCheckAt: 0,
    lastSyncSuccess: false,
    lastCheckSuccess: false,
    nextAutoSyncAt: 0,
    lastSyncError: null,
    lastSyncedSourceUrl: DEFAULT_DICTIONARY_BASE_URLS[0]!,
    lastSyncedManifestVersion: '',
    lastSyncedManifestSha256: '',
    lastSyncedManifestEtag: '',
    lastSyncedBaseSha256: '',
    lastSyncedBaseEtag: '',
    lastSyncedBundles: Object.create(null),
    lastSyncedEntryCount: 0,
    builtinEntryCount: 0,
    builtinLatestVersion: getLatestSupportedBundleVersion(),
  };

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
      this.state.lastSyncedSourceUrl = `${this.testBaseUrl}/dict/base.json`;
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
    this.state.builtinLatestVersion = builtinLatest;
    const basePath = join(this.baseDir, 'base.json');
    try {
      const raw = await readFile(basePath, 'utf8');
      const sha256 = createHash('sha256').update(raw, 'utf8').digest('hex');
      const parsed = validateEntries(JSON.parse(raw), 'base.json');
      const entryCount = Object.keys(parsed).length;
      this.state.builtinEntryCount = entryCount;
      return { sha256, entryCount, entries: parsed, latestVersion: builtinLatest };
    } catch {
      return { sha256: '', entryCount: 0, entries: Object.create(null), latestVersion: builtinLatest };
    }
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

      const bundles = sanitizeCachedRemoteBundles(parsed.bundles);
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
      lastSyncAt: this.state.lastSyncAt,
      lastCheckAt: this.state.lastCheckAt,
      lastSyncSuccess: this.state.lastSyncSuccess,
      lastCheckSuccess: this.state.lastCheckSuccess,
      lastSyncError: this.state.lastSyncError,
      active: this.state.active,
      lastSyncedSourceUrl: this.state.lastSyncedSourceUrl,
      lastSyncedManifestVersion: this.state.lastSyncedManifestVersion,
      lastSyncedManifestSha256: this.state.lastSyncedManifestSha256,
      lastSyncedManifestEtag: this.state.lastSyncedManifestEtag,
      lastSyncedBaseSha256: this.state.lastSyncedBaseSha256,
      lastSyncedBaseEtag: this.state.lastSyncedBaseEtag,
      lastSyncedBundles: this.state.lastSyncedBundles,
      lastSyncedEntryCount: this.state.lastSyncedEntryCount,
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

  private createSyncHost(): DictionaryFeedSyncHost {
    return {
      cachePath: this.cachePath,
      state: this.state,
      onApplied: this.onApplied,
      getCandidatePairs: () => this.getCandidatePairs(),
      readBuiltinBaseline: () => this.readBuiltinBaseline(),
      assertSafeFeedDir: (allowMissing) => this.assertSafeFeedDir(allowMissing),
      loadValidRemoteCache: (baseline) => this.loadValidRemoteCache(baseline),
      ensureFeedDir: () => this.ensureFeedDir(),
      persistSyncState: () => this.persistSyncState(),
      safeUnlinkCachePath: (rejectUnsafeFile) => this.safeUnlinkCachePath(rejectUnsafeFile),
      getStatus: () => this.getStatus(),
    };
  }

  async hydrateOnStartup(configuredDefaultEnabled = false): Promise<{
    entries: Record<string, string> | null;
    bundles: Record<string, string>;
  }> {
    const s = this.state;
    const baseline = await this.readBuiltinBaseline();
    const feedDirSafe = await this.assertSafeFeedDir(true).then(() => true, () => false);
    const prefs = feedDirSafe
      ? await this.readSafeCacheJson<{ enabled?: boolean }>(this.prefsPath)
      : null;
    if (prefs && typeof prefs.enabled === 'boolean') {
      s.autoSyncEnabled = prefs.enabled;
    } else {
      s.autoSyncEnabled = configuredDefaultEnabled === true;
    }

    const savedState = feedDirSafe
      ? await this.readSafeCacheJson<DictionarySyncStateDoc>(this.statePath)
      : null;
    if (savedState && typeof savedState === 'object') {
      if (typeof savedState.lastSyncAt === 'number' && Number.isFinite(savedState.lastSyncAt)) {
        s.lastSyncAt = savedState.lastSyncAt;
      }
      if (typeof savedState.lastCheckAt === 'number' && Number.isFinite(savedState.lastCheckAt)) {
        s.lastCheckAt = savedState.lastCheckAt;
      }
      if (typeof savedState.lastSyncSuccess === 'boolean') s.lastSyncSuccess = savedState.lastSyncSuccess;
      if (typeof savedState.lastCheckSuccess === 'boolean') s.lastCheckSuccess = savedState.lastCheckSuccess;
      if (typeof savedState.lastSyncError === 'string') {
        s.lastSyncError = sanitizeError(savedState.lastSyncError);
      } else if (savedState.lastSyncError === null) {
        s.lastSyncError = null;
      }
      if (typeof savedState.lastSyncedSourceUrl === 'string' && savedState.lastSyncedSourceUrl) {
        s.lastSyncedSourceUrl = savedState.lastSyncedSourceUrl;
      }
      if (typeof savedState.lastSyncedManifestVersion === 'string') {
        s.lastSyncedManifestVersion = savedState.lastSyncedManifestVersion;
      }
      if (typeof savedState.lastSyncedManifestSha256 === 'string') {
        s.lastSyncedManifestSha256 = savedState.lastSyncedManifestSha256;
      }
      if (typeof savedState.lastSyncedManifestEtag === 'string') {
        s.lastSyncedManifestEtag = savedState.lastSyncedManifestEtag;
      }
      if (typeof savedState.lastSyncedBaseSha256 === 'string') {
        s.lastSyncedBaseSha256 = savedState.lastSyncedBaseSha256;
      }
      if (typeof savedState.lastSyncedBaseEtag === 'string') {
        s.lastSyncedBaseEtag = savedState.lastSyncedBaseEtag;
      }
      s.lastSyncedBundles = sanitizeCachedRemoteBundles(savedState.lastSyncedBundles);
      if (typeof savedState.lastSyncedEntryCount === 'number' && Number.isFinite(savedState.lastSyncedEntryCount)) {
        s.lastSyncedEntryCount = savedState.lastSyncedEntryCount;
      }
    }

    const validCache = await this.loadValidRemoteCache(baseline);
    if (validCache) {
      setRemoteBundleFingerprints(validCache.bundles);
      s.active = true;
      s.lastSyncedManifestVersion = validCache.manifestLatestVersion;
      s.lastSyncedManifestSha256 = validCache.manifestSha256;
      s.lastSyncedBaseSha256 = validCache.baseSha256;
      s.lastSyncedBundles = validCache.bundles;
      s.lastSyncedEntryCount = Object.keys(validCache.entries).length;
      if (validCache.sourceUrl) s.lastSyncedSourceUrl = validCache.sourceUrl;
    } else {
      clearRemoteBundleFingerprints();
      const hadActiveState = savedState?.active === true;
      let removedStaleCache = false;
      try {
        removedStaleCache = await this.safeUnlinkCachePath(false);
      } catch {
        // Best-effort cleanup of stale remote cache on startup
      }
      s.active = false;
      s.lastSyncedBundles = Object.create(null);
      const builtinSuperseded = Boolean(
        s.lastSyncedManifestVersion &&
          baseline.latestVersion &&
          compareSemverString(s.lastSyncedManifestVersion, baseline.latestVersion) <= 0
      );
      if (feedDirSafe && (builtinSuperseded || hadActiveState || removedStaleCache)) {
        s.lastSyncedManifestVersion = baseline.latestVersion;
        s.lastSyncedManifestSha256 = '';
        s.lastSyncedManifestEtag = '';
        s.lastSyncedBaseSha256 = baseline.sha256;
        s.lastSyncedBaseEtag = '';
        s.lastSyncedEntryCount = baseline.entryCount;
        await this.persistSyncState();
      }
    }

    const lastAttemptAt = Math.max(s.lastCheckAt, s.lastSyncAt);
    if (lastAttemptAt > 0) {
      const cooldown =
        s.lastCheckAt > s.lastSyncAt && !s.lastCheckSuccess
          ? SYNC_COOLDOWN_FAILURE_MS
          : SYNC_COOLDOWN_SUCCESS_MS;
      s.nextAutoSyncAt = lastAttemptAt + cooldown;
    }

    return {
      entries: validCache ? validCache.entries : null,
      bundles: validCache ? validCache.bundles : Object.create(null),
    };
  }

  isAutoSyncEnabled(): boolean {
    return this.state.autoSyncEnabled;
  }

  async setAutoSyncEnabled(enabled: boolean): Promise<void> {
    const nextEnabled = enabled === true;
    await this.ensureFeedDir();
    await atomicJson(this.prefsPath, { enabled: nextEnabled });
    this.state.autoSyncEnabled = nextEnabled;
  }

  isAutoSyncDue(now = Date.now()): boolean {
    if (!this.state.autoSyncEnabled) return false;
    return this.state.nextAutoSyncAt === 0 || now >= this.state.nextAutoSyncAt;
  }

  /** Resets failure cooldown (e.g. after proxy settings change) without triggering any network request by itself. */
  resetFailureCooldown(): boolean {
    if (this.state.lastCheckAt > 0 && !this.state.lastCheckSuccess && this.state.nextAutoSyncAt > 0) {
      this.state.nextAutoSyncAt = 0;
      return true;
    }
    return false;
  }

  getStatus(): DictionarySyncStatus {
    const s = this.state;
    const effectiveVersion =
      s.lastSyncedManifestVersion &&
      (!s.builtinLatestVersion ||
        compareSemverString(s.lastSyncedManifestVersion, s.builtinLatestVersion) >= 0)
        ? s.lastSyncedManifestVersion
        : s.builtinLatestVersion;
    const effectiveEntryCount = s.active
      ? s.lastSyncedEntryCount
      : s.builtinEntryCount;
    return {
      autoSyncEnabled: s.autoSyncEnabled,
      active: s.active,
      lastSyncAt: s.lastSyncAt,
      lastCheckAt: Math.max(s.lastCheckAt, s.lastSyncAt),
      lastSyncSuccess: s.lastSyncSuccess,
      lastCheckSuccess: s.lastCheckAt ? s.lastCheckSuccess : s.lastSyncSuccess,
      lastSyncError: s.lastSyncError,
      latestAntigravityVersion: effectiveVersion,
      builtinAntigravityVersion: s.builtinLatestVersion,
      entryCount: effectiveEntryCount,
      remoteBundleCount: s.active ? Object.keys(s.lastSyncedBundles).length : 0,
      sourceUrl: s.lastSyncedSourceUrl,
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
    const run = this.enqueueOperation(() =>
      executeDictionaryFeedSyncNow(this.createSyncHost(), options)
    ).finally(() => {
      if (this.syncInFlight === run) {
        this.syncInFlight = null;
      }
    });
    this.syncInFlight = run;
    return run;
  }

  async clearRemoteCache(): Promise<DictionarySyncStatus> {
    return this.enqueueOperation(() => clearRemoteCacheForHost(this.createSyncHost()));
  }
}
