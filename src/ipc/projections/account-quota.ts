import {
  computeAccountRevision,
  type AccountsManager,
  type Account,
  type AccountSummary,
  type QuotaOverview,
  projectAccountForIpc,
} from '../../accounts.js';
import { bt } from '../../i18n.js';

/** 套餐枚举统一收口；空值/未知值一律回落到“待确认”，空串不得穿透 IPC。 */
export function normalizeSubscriptionTier(value: unknown): string {
  const pending = bt('quota.tier.pending');
  if (typeof value !== 'string') return pending;
  const raw = value.trim();
  if (!raw) return pending;
  const tokenized = raw.replace(/[_-]+/g, ' ');
  const upper = raw.toUpperCase();
  if (upper === 'FREE') return 'FREE';
  if (upper === 'PRO') return 'PRO';
  if (upper === 'ULTRA') return 'ULTRA';
  if (upper === 'MAX') return 'MAX';
  if (upper === 'ENTERPRISE') return 'ENTERPRISE';
  if (upper === 'TEAM' || upper === 'TEAMS' || upper === 'BUSINESS' || upper === 'WORKSPACE') return 'TEAM';
  if (upper === 'PLUS') return 'PLUS';
  if (/\bULTRA\b/i.test(tokenized)) return 'ULTRA';
  if (/\bMAX\b/i.test(tokenized)) return 'MAX';
  if (/\bENTERPRISE\b/i.test(tokenized)) return 'ENTERPRISE';
  if (/\b(?:TEAM|TEAMS|BUSINESS|WORKSPACE)\b/i.test(tokenized)) return 'TEAM';
  if (/\bPLUS\b/i.test(tokenized)) return 'PLUS';
  if (/\bPRO\b/i.test(tokenized) || /\bAI\s+PREMIUM\b/i.test(tokenized)) return 'PRO';
  if (/\b(?:FREE|STARTER|TRIAL)\b/i.test(tokenized)) return 'FREE';
  return pending;
}

/** Single contract for dashboard, account cards, menu and refresh replies. No credentials. */
export function projectQuotaContract(overview: {
  familyWindows?: unknown;
  familyModelQuota?: unknown;
  argonStatus?: unknown;
  carbonStatus?: unknown;
  standaloneModels?: unknown[];
  projectedQuotaGroups?: unknown[];
  quotaGroups?: unknown[];
  refreshState?: unknown;
  quotaWarnings?: unknown;
  quotaWarningCodes?: unknown;
}): Record<string, unknown> {
  const projectedGroups = Array.isArray(overview.projectedQuotaGroups)
    ? overview.projectedQuotaGroups
    : (Array.isArray(overview.quotaGroups)
      && overview.quotaGroups.every(item => item && typeof item === 'object' && Array.isArray((item as { windows?: unknown }).windows)))
      ? overview.quotaGroups
      : [];
  return {
    familyWindows: overview.familyWindows,
    familyModelQuota: overview.familyModelQuota,
    argonStatus: overview.argonStatus,
    carbonStatus: overview.carbonStatus ?? null,
    standaloneModels: overview.standaloneModels ?? [],
    quotaGroups: projectedGroups,
    refreshState: overview.refreshState,
    quotaWarnings: overview.quotaWarnings,
    quotaWarningCodes: overview.quotaWarningCodes,
  };
}

export interface ProjectAccountIpcOptions {
  overview?: QuotaOverview;
  nowMs?: number;
  isActive?: boolean;
  isRemoteActive?: boolean;
  hasLocalOAuthClient?: boolean;
  includeOverviewFields?: boolean;
  formatResetTime?: (resetTime: number | null | undefined) => string;
  revisionWithReadiness?: boolean;
  persistedQuotaLastUpdated?: number;
  quotaSourceEnvironmentId?: string | null;
  activeRemoteEnvIds?: string[];
}

export function projectAccountForIpcNormalized(
  account: Parameters<typeof projectAccountForIpc>[0],
  accountsManager: Pick<AccountsManager, 'getAccountQuotaOverview'>,
  options?: ProjectAccountIpcOptions,
): Record<string, unknown> | null {
  if (!account) return null;
  const overview = options?.overview ?? accountsManager.getAccountQuotaOverview(
    account,
    options?.nowMs !== undefined ? { nowMs: options.nowMs } : undefined,
  );
  const hasRemoteActive = Boolean(
    options?.isRemoteActive
    || (Array.isArray(options?.activeRemoteEnvIds) && options.activeRemoteEnvIds.length > 0)
    || (typeof options?.quotaSourceEnvironmentId === 'string'
      && options.quotaSourceEnvironmentId.trim().length > 0
      && options.quotaSourceEnvironmentId.trim() !== 'local'),
  );
  const projected = projectAccountForIpc(account, {
    isActive: options?.isActive,
    isRemoteActive: hasRemoteActive,
    hasLocalOAuthClient: options?.hasLocalOAuthClient,
    nowMs: options?.nowMs,
    overview,
  }) as Record<string, unknown> | null;
  if (!projected) return projected;
  const normalizedTier = normalizeSubscriptionTier(
    options?.includeOverviewFields ? overview.subscriptionTier : projected.subscription_tier,
  );
  const contract = projectQuotaContract(overview);
  const normalized: Record<string, unknown> = {
    ...projected,
    subscription_tier: normalizedTier,
    ...contract,
  };
  if (options?.revisionWithReadiness) {
    const revBase = computeAccountRevision(account as Account | AccountSummary);
    const readinessState = (projected.credentialReadiness as { state?: string } | undefined)?.state ?? 'ready';
    const standbyMode = (projected.standbyRefreshStatus as { mode?: string } | undefined)?.mode ?? 'snapshot_cooling';
    normalized.revision = `${revBase}:${readinessState}:${standbyMode}`;
  }
  if (projected.quota && typeof projected.quota === 'object') {
    const quotaObj = projected.quota as Record<string, unknown>;
    normalized.quota = {
      ...quotaObj,
      subscription_tier: normalizeSubscriptionTier(quotaObj.subscription_tier ?? normalizedTier),
      ...contract,
    };
  }
  if (options?.includeOverviewFields) {
    const lastUp = Number(projected.quota_last_updated ?? (projected.quota as { last_updated?: unknown } | null)?.last_updated ?? 0);
    const persistedLastUp =
      typeof options.persistedQuotaLastUpdated === 'number' && Number.isFinite(options.persistedQuotaLastUpdated)
        ? options.persistedQuotaLastUpdated
        : lastUp;
    const resetTimeStr = options.formatResetTime
      ? options.formatResetTime(overview.resetTime)
      : (overview.resetTime !== null && overview.resetTime !== undefined ? String(overview.resetTime) : '');
    Object.assign(normalized, {
      quota_last_updated: lastUp,
      persisted_quota_last_updated: persistedLastUp,
      quotaLastUpdated: lastUp,
      fiveHourRemaining: overview.fiveHourRemaining,
      weeklyRemaining: overview.weeklyRemaining,
      geminiFiveHourRemaining: overview.geminiFiveHourRemaining,
      geminiWeeklyRemaining: overview.geminiWeeklyRemaining,
      geminiFiveHourResetCountdown: overview.geminiFiveHourResetCountdown ?? '',
      geminiWeeklyResetCountdown: overview.geminiWeeklyResetCountdown ?? '',
      geminiResetCountdown: overview.geminiResetCountdown,
      claudeFiveHourRemaining: overview.claudeFiveHourRemaining,
      claudeWeeklyRemaining: overview.claudeWeeklyRemaining,
      claudeFiveHourResetCountdown: overview.claudeFiveHourResetCountdown ?? '',
      claudeWeeklyResetCountdown: overview.claudeWeeklyResetCountdown ?? '',
      claudeResetCountdown: overview.claudeResetCountdown,
      argonWeeklyRemaining: overview.argonWeeklyRemaining,
      argonWeeklyResetCountdown: overview.argonWeeklyResetCountdown ?? '',
      argonResetCountdown: overview.argonResetCountdown,
      carbonWeeklyRemaining: overview.carbonWeeklyRemaining,
      carbonWeeklyResetCountdown: overview.carbonWeeklyResetCountdown ?? '',
      carbonResetCountdown: overview.carbonResetCountdown,
      staleGroups: overview.staleGroups,
      stale_groups: overview.staleGroups,
      resetTime: resetTimeStr,
      resetCountdown: overview.resetCountdown,
      models: overview.models,
    });
    const baseQuota = (normalized.quota && typeof normalized.quota === 'object')
      ? (normalized.quota as Record<string, unknown>)
      : {};
    normalized.quota = {
      ...baseQuota,
      five_hour_remaining: overview.fiveHourRemaining,
      weekly_remaining: overview.weeklyRemaining,
      subscription_tier: normalizedTier,
      reset_time: overview.resetTime ?? null,
      reset_countdown: overview.resetCountdown,
      quota_groups: overview.quotaGroups,
      stale_groups: overview.staleGroups,
      models: overview.models,
      ...contract,
    };
  }
  if (options?.quotaSourceEnvironmentId !== undefined) {
    normalized.quotaSourceEnvironmentId = options.quotaSourceEnvironmentId;
  }
  if (options?.activeRemoteEnvIds !== undefined) {
    normalized.activeRemoteEnvIds = options.activeRemoteEnvIds;
  }
  return normalized;
}
