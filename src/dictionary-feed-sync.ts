import {
  clearRemoteBundleFingerprints,
  compareSemverString,
  setRemoteBundleFingerprints,
} from './bundle.js';
import { atomicJson, sanitizeError } from './files.js';
import { bt } from './i18n.js';
import {
  FETCH_TIMEOUT_MS,
  MAX_DICTIONARY_BYTES,
  MAX_MANIFEST_BYTES,
  ManifestOlderThanBuiltinError,
  SYNC_COOLDOWN_FAILURE_MS,
  SYNC_COOLDOWN_SUCCESS_MS,
  fetchBoundedDictionaryAsset,
  isCdnMirrorUrl,
  parseFetchedJsonAsset,
  sanitizeCachedRemoteBundles,
  sanitizeRemoteDictionaryEntries,
  sanitizeRemoteManifest,
  type BuiltinBaseline,
  type DictionarySyncCheckResult,
  type DictionarySyncStatus,
  type RemoteDictionaryCacheDoc,
  type SanitizedRemoteManifest,
} from './dictionary-feed-validate.js';

export interface DictionaryFeedMutableState {
  autoSyncEnabled: boolean;
  active: boolean;
  lastSyncAt: number;
  lastCheckAt: number;
  lastSyncSuccess: boolean;
  lastCheckSuccess: boolean;
  nextAutoSyncAt: number;
  lastSyncError: string | null;
  lastSyncedSourceUrl: string;
  lastSyncedManifestVersion: string;
  lastSyncedManifestSha256: string;
  lastSyncedManifestEtag: string;
  lastSyncedBaseSha256: string;
  lastSyncedBaseEtag: string;
  lastSyncedBundles: Record<string, string>;
  lastSyncedEntryCount: number;
  builtinEntryCount: number;
  builtinLatestVersion: string;
}

export interface DictionaryFeedSyncHost {
  readonly cachePath: string;
  readonly state: DictionaryFeedMutableState;
  readonly onApplied: (entries: Record<string, string> | null) => Promise<void>;
  getCandidatePairs(): Array<{ manifestUrl: string; baseUrl: string; allowLoopback: boolean }>;
  readBuiltinBaseline(): Promise<BuiltinBaseline>;
  assertSafeFeedDir(allowMissing: boolean): Promise<boolean>;
  loadValidRemoteCache(baseline: BuiltinBaseline): Promise<RemoteDictionaryCacheDoc | null>;
  ensureFeedDir(): Promise<void>;
  persistSyncState(): Promise<void>;
  safeUnlinkCachePath(rejectUnsafeFile: boolean): Promise<boolean>;
  getStatus(): DictionarySyncStatus;
}

export async function executeDictionaryFeedSyncNow(
  host: DictionaryFeedSyncHost,
  options: { force?: boolean }
): Promise<DictionarySyncCheckResult> {
  const s = host.state;
  const now = Date.now();
  const force = options.force === true;
  const baseline = await host.readBuiltinBaseline();
  const existingCache = await host.loadValidRemoteCache(baseline);
  const hasManifestBaseline = Boolean(
    existingCache ||
      (!s.active &&
        s.lastSyncedManifestVersion &&
        (!baseline.latestVersion ||
          compareSemverString(s.lastSyncedManifestVersion, baseline.latestVersion) >= 0))
  );
  const hasBaseBaseline = Boolean(
    existingCache || (baseline.sha256 && s.lastSyncedBaseSha256 === baseline.sha256)
  );

  const pairs = host.getCandidatePairs();
  let lastError: unknown = null;
  let deferredCdnResult: (() => Promise<DictionarySyncCheckResult>) | null = null;
  let olderThanBuiltinCandidate: { remoteVersion: string; sourceUrl: string } | null = null;

  for (let idx = 0; idx < pairs.length; idx += 1) {
    const pair = pairs[idx]!;
    const shouldProbeNextOnUnchanged = idx + 1 < pairs.length && isCdnMirrorUrl(pair.baseUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const sameSource = !s.lastSyncedSourceUrl || pair.baseUrl === s.lastSyncedSourceUrl;
      const manifestEtag =
        hasManifestBaseline && sameSource && s.lastSyncedManifestEtag
          ? s.lastSyncedManifestEtag
          : null;
      const baseEtag =
        hasBaseBaseline && sameSource && s.lastSyncedBaseEtag
          ? s.lastSyncedBaseEtag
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
          s.lastSyncAt = now;
          s.lastCheckAt = now;
          s.nextAutoSyncAt = now + SYNC_COOLDOWN_SUCCESS_MS;
          s.lastSyncSuccess = true;
          s.lastCheckSuccess = true;
          s.lastSyncError = null;
          s.lastSyncedSourceUrl = pair.baseUrl;
          if (manifestFetch.etag) s.lastSyncedManifestEtag = manifestFetch.etag;
          if (baseFetch.etag) s.lastSyncedBaseEtag = baseFetch.etag;
          await host.persistSyncState();
          const status = host.getStatus();
          return {
            synced: true,
            unchanged: true,
            upToDateWithBuiltin: !s.active,
            active: s.active,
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
          latestVersion: existingCache?.manifestLatestVersion ?? s.lastSyncedManifestVersion ?? baseline.latestVersion,
          latestVerifiedAt: existingCache?.manifestLatestVerifiedAt ?? '',
          totalVersions: 1,
          remoteOnlyBundles: existingCache?.bundles ?? s.lastSyncedBundles,
          ...(existingCache?.manifestDictionaryBaseSha256
            ? { dictionaryBaseSha256: existingCache.manifestDictionaryBaseSha256 }
            : {}),
        };
        manifestSha256 = existingCache?.manifestSha256 ?? s.lastSyncedManifestSha256;
      } else {
        if (manifestFetch.notModified || !manifestFetch.bytes) {
          throw new Error(bt('dictionary_feed.err.manifest_invalid'));
        }
        const parsedManifest = parseFetchedJsonAsset(manifestFetch.bytes, MAX_MANIFEST_BYTES, 'manifest');
        manifestMeta = sanitizeRemoteManifest(parsedManifest.data, baseline.latestVersion);
        manifestSha256 = parsedManifest.sha256;
      }

      if (
        s.lastSyncedManifestVersion &&
        compareSemverString(manifestMeta.latestVersion, s.lastSyncedManifestVersion) < 0
      ) {
        throw new Error(
          bt('dictionary_feed.err.manifest_older', {
            remoteVersion: manifestMeta.latestVersion,
            builtinVersion: s.lastSyncedManifestVersion,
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

      const prevBundles = sanitizeCachedRemoteBundles(s.lastSyncedBundles);
      const shaAndVersionUnchanged = Boolean(
        (matchesBuiltinExactly && !s.active) ||
          (existingCache &&
            baseSha256 === existingCache.baseSha256 &&
            manifestSha256 === existingCache.manifestSha256 &&
            JSON.stringify(manifestMeta.remoteOnlyBundles) === JSON.stringify(prevBundles))
      );

      const finalizeCommit = async (): Promise<DictionarySyncCheckResult> => {
        if (matchesBuiltinExactly) {
          const wasActive = s.active;
          const prevRemoteBundles = sanitizeCachedRemoteBundles(
            existingCache?.bundles ?? (s.active ? s.lastSyncedBundles : null),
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
              await host.onApplied(null);
            } catch (error) {
              restorePreviousFingerprints();
              throw error;
            }
          }
          try {
            await host.safeUnlinkCachePath(true);
          } catch (error) {
            if (wasActive && existingCache?.entries) {
              restorePreviousFingerprints();
              await host.onApplied(existingCache.entries).catch(() => {});
            } else {
              s.active = false;
              s.lastSyncedBundles = Object.create(null);
            }
            throw error;
          }
          s.active = false;
          s.lastSyncedBundles = Object.create(null);
          s.lastSyncedEntryCount = baseline.entryCount || entryCount;
        } else {
          if (!(shaAndVersionUnchanged && s.active && existingCache)) {
            await host.ensureFeedDir();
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
            const prevRemoteBundles = sanitizeCachedRemoteBundles(
              existingCache?.bundles ?? (s.active ? s.lastSyncedBundles : null),
            );
            // 6-02: 先原子落盘新缓存，成功后再切换指纹与运行时词典；任一步失败均回滚至上一有效状态。
            await atomicJson(host.cachePath, cacheDoc);
            setRemoteBundleFingerprints(manifestMeta.remoteOnlyBundles);
            try {
              await host.onApplied(entries);
            } catch (error) {
              if (Object.keys(prevRemoteBundles).length > 0) {
                setRemoteBundleFingerprints(prevRemoteBundles);
              } else {
                clearRemoteBundleFingerprints();
              }
              if (existingCache) {
                await atomicJson(host.cachePath, existingCache).catch(() => {});
              } else {
                await host.safeUnlinkCachePath(false).catch(() => {});
              }
              throw error;
            }
          }
          s.active = true;
          s.lastSyncedBundles = manifestMeta.remoteOnlyBundles;
          s.lastSyncedEntryCount = entryCount;
        }

        s.lastSyncAt = now;
        s.lastCheckAt = now;
        s.nextAutoSyncAt = now + SYNC_COOLDOWN_SUCCESS_MS;
        s.lastSyncSuccess = true;
        s.lastCheckSuccess = true;
        s.lastSyncError = null;
        s.lastSyncedSourceUrl = pair.baseUrl;
        s.lastSyncedManifestVersion = manifestMeta.latestVersion;
        s.lastSyncedManifestSha256 = manifestSha256;
        if (manifestFetch.etag) s.lastSyncedManifestEtag = manifestFetch.etag;
        s.lastSyncedBaseSha256 = baseSha256;
        if (baseFetch.etag) s.lastSyncedBaseEtag = baseFetch.etag;
        await host.persistSyncState();

        return {
          synced: true,
          unchanged: shaAndVersionUnchanged,
          upToDateWithBuiltin: matchesBuiltinExactly,
          active: s.active,
          entryCount: s.active ? s.lastSyncedEntryCount : baseline.entryCount || entryCount,
          latestAntigravityVersion: manifestMeta.latestVersion,
          builtinAntigravityVersion: baseline.latestVersion,
          remoteBundleCount: s.active ? remoteBundleCount : 0,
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

  if (!s.active && olderThanBuiltinCandidate) {
    s.nextAutoSyncAt = now + SYNC_COOLDOWN_SUCCESS_MS;
    s.lastSyncAt = now;
    s.lastCheckAt = now;
    s.lastSyncSuccess = true;
    s.lastCheckSuccess = true;
    s.lastSyncError = null;
    s.lastSyncedSourceUrl = olderThanBuiltinCandidate.sourceUrl;
    if (
      !s.lastSyncedManifestVersion ||
      compareSemverString(s.lastSyncedManifestVersion, baseline.latestVersion) < 0
    ) {
      s.lastSyncedManifestVersion = baseline.latestVersion;
    }
    s.lastSyncedEntryCount = baseline.entryCount;
    await host.persistSyncState();

    const status = host.getStatus();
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

  s.nextAutoSyncAt = now + SYNC_COOLDOWN_FAILURE_MS;
  s.lastCheckAt = now;
  s.lastSyncSuccess = false;
  s.lastCheckSuccess = false;
  s.lastSyncError = sanitizeError((lastError as Error)?.message ?? String(lastError));
  await host.persistSyncState();

  const status = host.getStatus();
  return {
    synced: false,
    active: s.active,
    entryCount: status.entryCount,
    latestAntigravityVersion: status.latestAntigravityVersion,
    builtinAntigravityVersion: status.builtinAntigravityVersion,
    remoteBundleCount: status.remoteBundleCount,
    error: s.lastSyncError ?? undefined,
  };
}

export async function clearRemoteCacheForHost(
  host: DictionaryFeedSyncHost
): Promise<DictionarySyncStatus> {
  const s = host.state;
  const baseline = await host.readBuiltinBaseline();
  const feedDirExists = await host.assertSafeFeedDir(true);
  const prevCache = feedDirExists ? await host.loadValidRemoteCache(baseline) : null;
  const prevRemoteBundles = sanitizeCachedRemoteBundles(
    prevCache?.bundles ?? (s.active ? s.lastSyncedBundles : null),
  );
  const wasActive = s.active;
  const restorePreviousFingerprints = () => {
    if (Object.keys(prevRemoteBundles).length > 0) {
      setRemoteBundleFingerprints(prevRemoteBundles);
    } else {
      clearRemoteBundleFingerprints();
    }
  };
  clearRemoteBundleFingerprints();
  try {
    await host.onApplied(null);
  } catch (error) {
    restorePreviousFingerprints();
    throw error;
  }
  if (feedDirExists) {
    try {
      await host.safeUnlinkCachePath(true);
    } catch (error) {
      if (wasActive && prevCache?.entries) {
        restorePreviousFingerprints();
        await host.onApplied(prevCache.entries).catch(() => {});
      } else {
        s.active = false;
        s.lastSyncedBundles = Object.create(null);
      }
      throw error;
    }
  }
  s.active = false;
  s.lastSyncedBundles = Object.create(null);
  s.lastSyncedManifestVersion = baseline.latestVersion;
  s.lastSyncedManifestSha256 = '';
  s.lastSyncedManifestEtag = '';
  s.lastSyncedBaseSha256 = baseline.sha256;
  s.lastSyncedBaseEtag = '';
  s.lastSyncedEntryCount = baseline.entryCount;
  s.lastSyncError = null;
  await host.persistSyncState();
  return host.getStatus();
}
