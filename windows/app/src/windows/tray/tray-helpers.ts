import type { ResolvedLocale } from '../../lib/i18n';
import { formatQuotaWarningSummary, type QuotaContractView } from '../../lib/quota';
import { toEpochMs, type NormalizedSshEnv } from '../../lib/ssh';
import type { DashboardSummaryReply, FixedUsagePeriodKey, LiveStatus } from '../../lib/types';

export const PERIODS: FixedUsagePeriodKey[] = ['today', '7d', '30d', 'all'];

export interface TrayQuotaAlertItem {
  key: string;
  text: string;
}

export function hasAuthoritativeTrayEnvironments(params: {
  reachable: boolean;
  status: Pick<LiveStatus, 'mode' | 'environments' | 'remoteSessions'> | null | undefined;
  dashboard: Pick<DashboardSummaryReply, 'environments' | 'remoteSessions'> | null | undefined;
}): boolean {
  const { reachable, status, dashboard } = params;
  if (!reachable) return false;
  if (status?.mode === 'starting' && dashboard === null) return false;
  return (
    Array.isArray(status?.environments) ||
    Array.isArray(dashboard?.environments) ||
    Array.isArray(status?.remoteSessions) ||
    Array.isArray(dashboard?.remoteSessions) ||
    dashboard !== null
  );
}

export function shouldResetTrayUsageEnvironment(params: {
  environmentId: string;
  normalizedSshHostIds: ReadonlyArray<string>;
  hasAuthoritativeEnvironments: boolean;
}): boolean {
  const { environmentId, normalizedSshHostIds, hasAuthoritativeEnvironments } = params;
  if (!hasAuthoritativeEnvironments || environmentId === 'all') return false;
  if (normalizedSshHostIds.length === 0) return true;
  if (environmentId === 'local') return false;
  return !normalizedSshHostIds.includes(environmentId);
}

export function shouldResetTrayQuotaEnvironment(params: {
  quotaEnvId: string;
  normalizedSshHostIds: ReadonlyArray<string>;
  hasAuthoritativeEnvironments: boolean;
}): boolean {
  const { quotaEnvId, normalizedSshHostIds, hasAuthoritativeEnvironments } = params;
  if (!hasAuthoritativeEnvironments || quotaEnvId === 'local') return false;
  return !normalizedSshHostIds.includes(quotaEnvId);
}

function extractStaleGroupNames(source: Record<string, unknown> | null | undefined): {
  count: number;
  names: string[];
} {
  if (!source) return { count: 0, names: [] };
  const nestedQuota =
    source.quota && typeof source.quota === 'object' ? (source.quota as Record<string, unknown>) : null;
  const rawList = source.staleGroups ?? source.stale_groups ?? nestedQuota?.stale_groups ?? nestedQuota?.staleGroups;
  if (!Array.isArray(rawList) || rawList.length === 0) return { count: 0, names: [] };
  const names: string[] = [];
  for (const entry of rawList) {
    if (typeof entry === 'string' && entry.trim()) {
      names.push(entry.trim());
    } else if (entry && typeof entry === 'object') {
      const name = String((entry as Record<string, unknown>).name ?? '').trim();
      if (name) names.push(name);
    }
  }
  return { count: rawList.length, names };
}

export function collectTrayQuotaAlerts(params: {
  selectedQuotaSshHost: Pick<NormalizedSshEnv, 'lastError'> | null;
  effectiveActiveAccount: Record<string, unknown> | null | undefined;
  dashboard: DashboardSummaryReply | null | undefined;
  quotaContract: QuotaContractView;
  locale: ResolvedLocale;
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
  maskText: (raw: string | undefined | null) => string;
}): TrayQuotaAlertItem[] {
  const { selectedQuotaSshHost, effectiveActiveAccount, dashboard, quotaContract, locale, t, maskText } = params;
  const alerts: TrayQuotaAlertItem[] = [];

  if (selectedQuotaSshHost) {
    const remoteErr = (selectedQuotaSshHost.lastError ?? '').trim();
    if (remoteErr) {
      alerts.push({ key: 'remote-error', text: maskText(remoteErr) });
    }
    const warningSummary = formatQuotaWarningSummary(quotaContract, locale, remoteErr ? [remoteErr] : []);
    if (warningSummary) {
      alerts.push({ key: 'remote-warnings', text: maskText(warningSummary) });
    }
    return alerts;
  }

  const dashAcc = (dashboard?.accounts ?? null) as Record<string, unknown> | null;
  const primaryAcc = effectiveActiveAccount ?? dashAcc;
  const credReadiness =
    (primaryAcc?.credentialReadiness as Record<string, unknown> | undefined) ??
    (dashAcc?.credentialReadiness as Record<string, unknown> | undefined);
  if (credReadiness?.state === 'needs_authorization') {
    alerts.push({ key: 'reauth', text: t('menu_panel.quota.reauth_needed') });
  }

  const localRefreshError = String(
    (effectiveActiveAccount
      ? (effectiveActiveAccount.quota_refresh_error ?? effectiveActiveAccount.quotaRefreshError)
      : (dashAcc?.quotaRefreshError ?? dashAcc?.quota_refresh_error)) ?? '',
  ).trim();
  if (localRefreshError) {
    alerts.push({ key: 'local-error', text: maskText(localRefreshError) });
  }

  const staleInfo = extractStaleGroupNames(effectiveActiveAccount ?? dashAcc);
  if (staleInfo.count > 0) {
    const staleText =
      staleInfo.names.length > 0
        ? maskText(t('menu_panel.quota.stale_groups', { names: staleInfo.names.join(' / ') }))
        : t('menu_panel.quota.partial_groups');
    alerts.push({ key: 'stale-groups', text: staleText });
  }

  const filteredContract: QuotaContractView =
    staleInfo.count > 0
      ? {
          ...quotaContract,
          quotaWarnings: quotaContract.quotaWarnings.filter((w) => !String(w ?? '').trim().startsWith('CARRIED_GROUPS')),
        }
      : quotaContract;
  const excluding = [localRefreshError, staleInfo.count > 0 ? 'stale-groups' : ''].filter(Boolean);
  const warningSummary = formatQuotaWarningSummary(filteredContract, locale, excluding);
  if (warningSummary) {
    alerts.push({ key: 'local-warnings', text: maskText(warningSummary) });
  }

  return alerts;
}

export function resolveQuotaUpdatedTs(
  source: Record<string, unknown> | null | undefined,
  ...fallbacks: unknown[]
): number {
  const quotaObj =
    source?.quota && typeof source.quota === 'object'
      ? (source.quota as Record<string, unknown>)
      : null;
  const directTs = toEpochMs(
    quotaObj?.last_updated ??
      quotaObj?.lastUpdated ??
      source?.quota_last_updated ??
      source?.quotaLastUpdated ??
      source?.lastQuotaObservedAt ??
      source?.last_quota_observed_at ??
      source?.observedAt ??
      source?.observed_at ??
      quotaObj?.observedAt ??
      quotaObj?.observed_at,
  );
  if (directTs > 0) return directTs;

  let latestObserved = 0;
  const bump = (candidate: unknown) => {
    const ms = toEpochMs(candidate);
    if (ms > latestObserved) latestObserved = ms;
  };

  const groupLists = [
    source?.quotaGroups,
    source?.quota_groups,
    quotaObj?.quotaGroups,
    quotaObj?.quota_groups,
    quotaObj?.groups,
    source?.groups,
  ];
  for (const list of groupLists) {
    if (!Array.isArray(list)) continue;
    for (const group of list) {
      if (!group || typeof group !== 'object') continue;
      const gRec = group as Record<string, unknown>;
      bump(gRec.observedAt ?? gRec.observed_at ?? gRec.last_updated ?? gRec.lastUpdated);
      if (Array.isArray(gRec.windows)) {
        for (const win of gRec.windows) {
          if (!win || typeof win !== 'object') continue;
          const wRec = win as Record<string, unknown>;
          bump(wRec.observedAt ?? wRec.observed_at);
        }
      }
    }
  }

  const modelLists = [
    source?.standaloneModels,
    source?.standalone_models,
    quotaObj?.standaloneModels,
    quotaObj?.standalone_models,
    quotaObj?.models,
    source?.models,
  ];
  for (const list of modelLists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const mRec = item as Record<string, unknown>;
      bump(mRec.observedAt ?? mRec.observed_at ?? mRec.own_observed_at ?? mRec.last_updated);
    }
  }

  if (latestObserved > 0) return latestObserved;
  for (const fb of fallbacks) {
    const ms = toEpochMs(fb);
    if (ms > 0) return ms;
  }
  return 0;
}

export type TrayQuotaOfflineMode = 'none' | 'offline_empty' | 'offline_cached';

export function resolveTrayQuotaOfflineMode(params: {
  reachable: boolean;
  hasAccountView: boolean;
}): TrayQuotaOfflineMode {
  if (params.reachable) return 'none';
  return params.hasAccountView ? 'offline_cached' : 'offline_empty';
}
