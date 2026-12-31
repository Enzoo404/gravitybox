export type UsageOfflineBannerKind = 'offline_no_data' | 'offline_cached' | null;

export interface UsageOfflineStateInput {
  reachable: boolean;
  hasReport: boolean;
  hasReadError: boolean;
  loading: boolean;
  availability?: string | null;
}

export interface UsageOfflineStateResult {
  isInitialLoading: boolean;
  isOfflineNoData: boolean;
  isOfflineWithCache: boolean;
  isDbUnavailable: boolean;
  isUnavailable: boolean;
  offlineBannerKind: UsageOfflineBannerKind;
}

export function resolveUsageOfflineState(input: UsageOfflineStateInput): UsageOfflineStateResult {
  const isInitialLoading = input.reachable && !input.hasReport && !input.hasReadError && input.loading;
  const isOfflineNoData = !input.reachable && !input.hasReport;
  const isOfflineWithCache = !input.reachable && input.hasReport;
  const isDbUnavailable = input.availability === 'unavailable';
  const isUnavailable = isDbUnavailable || (!input.hasReport && input.hasReadError) || isOfflineNoData;
  const offlineBannerKind: UsageOfflineBannerKind = isOfflineNoData
    ? 'offline_no_data'
    : isOfflineWithCache
      ? 'offline_cached'
      : null;

  return {
    isInitialLoading,
    isOfflineNoData,
    isOfflineWithCache,
    isDbUnavailable,
    isUnavailable,
    offlineBannerKind,
  };
}
