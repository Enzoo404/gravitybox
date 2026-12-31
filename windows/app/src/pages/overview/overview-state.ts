export interface OverviewPrivacyToggleInput {
  rawActiveEmail?: string | null;
  selectedSshHostLabel?: string | null;
  sshHostCount: number;
}

export interface ScopedQuotaRefreshError {
  scope: string;
  message: string;
  quotaUpdatedTsAtError?: number;
}

export function shouldShowOverviewPrivacyToggle(input: OverviewPrivacyToggleInput): boolean {
  if (typeof input.rawActiveEmail === 'string' && input.rawActiveEmail.trim().length > 0) {
    return true;
  }
  if (typeof input.selectedSshHostLabel === 'string' && input.selectedSshHostLabel.trim().length > 0) {
    return true;
  }
  return Number.isFinite(input.sshHostCount) && input.sshHostCount > 0;
}

export function resolveOverviewQuotaScope(selectedEnvId: string, selectedSshHostId?: string | null): string {
  const hostId = typeof selectedSshHostId === 'string' ? selectedSshHostId.trim() : '';
  if (hostId) return hostId;
  return selectedEnvId.trim() || 'all';
}

export function shouldApplyScopedQuotaRefreshError(params: {
  requestSeq: number;
  currentSeq: number;
  targetScope: string;
  currentScope: string;
}): boolean {
  return params.requestSeq === params.currentSeq && params.targetScope === params.currentScope;
}

export function resolveHeroQuotaRefreshError(params: {
  selectedEnvId: string;
  selectedSshHost?: { id: string; lastError: string } | null;
  liveQuotaRefreshError: ScopedQuotaRefreshError | null;
  localBackendError?: string | null;
}): string {
  const activeScope = resolveOverviewQuotaScope(params.selectedEnvId, params.selectedSshHost?.id);
  const scopedLiveError =
    params.liveQuotaRefreshError &&
    params.liveQuotaRefreshError.scope === activeScope &&
    params.liveQuotaRefreshError.message.trim().length > 0
      ? params.liveQuotaRefreshError.message.trim()
      : '';
  if (params.selectedSshHost) {
    return scopedLiveError || params.selectedSshHost.lastError.trim();
  }
  const backendError = typeof params.localBackendError === 'string' ? params.localBackendError.trim() : '';
  return scopedLiveError || backendError;
}

export function shouldClearScopedQuotaRefreshError(params: {
  liveQuotaRefreshError: ScopedQuotaRefreshError | null;
  currentScope: string;
  quotaUpdatedTs: number;
  backendError?: string | null;
}): boolean {
  const currentError = params.liveQuotaRefreshError;
  if (!currentError) return false;
  if (currentError.scope !== params.currentScope) return true;
  const backendError = typeof params.backendError === 'string' ? params.backendError.trim() : '';
  if (backendError.length > 0) return false;
  const baselineTs =
    typeof currentError.quotaUpdatedTsAtError === 'number' && Number.isFinite(currentError.quotaUpdatedTsAtError)
      ? currentError.quotaUpdatedTsAtError
      : 0;
  return Number.isFinite(params.quotaUpdatedTs) && params.quotaUpdatedTs > 0 && params.quotaUpdatedTs > baselineTs;
}

export interface OverviewUsageDisplayInput {
  reachable: boolean;
  selectedEnvId: string;
  hasEffectiveDashboard: boolean;
  hasUsageData: boolean;
  hasTodayReport: boolean;
  usageAvailability?: string | null;
  hasUsageError: boolean;
  scopedLoading: boolean;
  scopedError: boolean;
}

export function resolveOverviewUsageDisplayState(input: OverviewUsageDisplayInput): {
  hideMetrics: boolean;
  loadingMetrics: boolean;
} {
  const isScoped = input.selectedEnvId !== 'all';
  const offlineNoData = !input.reachable && !input.hasUsageData && !input.hasTodayReport;
  const loadingMetrics =
    input.reachable &&
    ((isScoped && !input.hasEffectiveDashboard && input.scopedLoading) ||
      (!isScoped && !input.hasEffectiveDashboard && !input.hasTodayReport));
  const unavailable =
    input.usageAvailability === 'unavailable' ||
    input.hasUsageError ||
    (isScoped && !input.hasEffectiveDashboard && input.scopedError);
  return {
    hideMetrics: offlineNoData || loadingMetrics || unavailable,
    loadingMetrics,
  };
}
