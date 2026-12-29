import type { ReleaseUpdateDownloadStatus } from '../lib/types';
import type { UpdateCheckState } from './app-context-types';

export interface ReduceDownloadSnapshotOptions {
  demotedVersion: string | null;
  startInFlight: boolean;
  fallbackError: string;
}

export interface ReduceDownloadSnapshotResult {
  next: UpdateCheckState;
  nextDemotedVersion: string | null;
  /** `undefined` keeps the existing SHA ref unchanged; `null` clears it; string updates it. */
  nextReadyExpectedSha: string | null | undefined;
}

export function reduceCancelledDownloadState(prev: UpdateCheckState): UpdateCheckState {
  return {
    ...prev,
    status: prev.latestVersion ? 'available' : 'idle',
    downloadProgressPercent: null,
    downloadedBytes: 0,
    totalBytes: null,
    downloadSilent: false,
    error: undefined,
    errorCode: undefined,
  };
}

export function reduceDownloadStatusSnapshot(
  prev: UpdateCheckState,
  dl: ReleaseUpdateDownloadStatus,
  opts: ReduceDownloadSnapshotOptions,
): ReduceDownloadSnapshotResult {
  if (prev.status === 'installing') {
    return { next: prev, nextDemotedVersion: opts.demotedVersion, nextReadyExpectedSha: undefined };
  }

  const dlVersion = (dl.version ?? prev.latestVersion ?? '').trim().replace(/^v/i, '');
  const isLocallyDemoted = Boolean(opts.demotedVersion) && Boolean(dlVersion) && opts.demotedVersion === dlVersion;

  if (dl.phase === 'downloading' || dl.phase === 'verifying') {
    return {
      next: {
        ...prev,
        status: dl.phase,
        latestVersion: dl.version ?? prev.latestVersion ?? null,
        tagName: dl.tagName ?? prev.tagName ?? null,
        downloadedBytes: dl.downloadedBytes,
        totalBytes: dl.totalBytes,
        downloadProgressPercent: dl.percent,
        downloadSilent: Boolean(dl.silent) || isLocallyDemoted,
        error: undefined,
        errorCode: undefined,
      },
      nextDemotedVersion: opts.demotedVersion,
      nextReadyExpectedSha: null,
    };
  }

  if (dl.phase === 'ready') {
    const sha =
      typeof dl.expectedSha256 === 'string' && /^[0-9a-f]{64}$/i.test(dl.expectedSha256.trim())
        ? dl.expectedSha256.trim().toLowerCase()
        : null;
    return {
      next: {
        ...prev,
        status: 'readyToInstall',
        latestVersion: dl.version ?? prev.latestVersion ?? null,
        tagName: dl.tagName ?? prev.tagName ?? null,
        downloadedBytes: dl.downloadedBytes,
        totalBytes: dl.totalBytes,
        downloadProgressPercent: 100,
        downloadSilent: false,
        error: undefined,
        errorCode: undefined,
      },
      nextDemotedVersion: null,
      nextReadyExpectedSha: sha,
    };
  }

  if (dl.phase === 'cancelled') {
    return {
      next: reduceCancelledDownloadState(prev),
      nextDemotedVersion: null,
      nextReadyExpectedSha: null,
    };
  }

  if (dl.phase === 'failed') {
    if (prev.downloadSilent || isLocallyDemoted) {
      return {
        next: {
          ...prev,
          status: prev.latestVersion ? 'available' : 'idle',
          downloadProgressPercent: null,
          downloadedBytes: 0,
          totalBytes: null,
          downloadSilent: false,
        },
        nextDemotedVersion: null,
        nextReadyExpectedSha: null,
      };
    }
    return {
      next: {
        ...prev,
        status: 'failed',
        downloadProgressPercent: null,
        downloadSilent: false,
        error: dl.error || opts.fallbackError,
        errorCode: dl.errorCode ?? undefined,
      },
      nextDemotedVersion: null,
      nextReadyExpectedSha: null,
    };
  }

  if (dl.phase === 'idle') {
    // Ignore transient idle snapshots while release_update_download_start is still in flight.
    if (opts.startInFlight) {
      return { next: prev, nextDemotedVersion: opts.demotedVersion, nextReadyExpectedSha: undefined };
    }
    if (prev.status === 'downloading' || prev.status === 'verifying') {
      if (prev.downloadSilent || isLocallyDemoted) {
        return {
          next: reduceCancelledDownloadState(prev),
          nextDemotedVersion: null,
          nextReadyExpectedSha: null,
        };
      }
      return {
        next: {
          ...prev,
          status: 'failed',
          downloadProgressPercent: null,
          downloadedBytes: 0,
          totalBytes: null,
          downloadSilent: false,
          error: opts.fallbackError,
          errorCode: 'backend_reset',
        },
        nextDemotedVersion: null,
        nextReadyExpectedSha: null,
      };
    }
  }

  return { next: prev, nextDemotedVersion: opts.demotedVersion, nextReadyExpectedSha: undefined };
}
