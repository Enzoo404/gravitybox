import {
  cleanAndLocalizeRefreshError,
  type Account,
  type AccountSummary,
  type LiveLanguageServerStatus,
  type QuotaData,
  type QuotaOverview,
} from '../accounts.js';
import { bt } from '../i18n.js';
import type { RemoteSessionState } from '../controller.js';
import type { AvailableEnvironmentUsageOption, EnvironmentNode, TokenUsageSummary } from '../usage-types.js';
import {
  fuseAccountQuotaAcrossEnvironments,
  mergeLiveQuotaWithSaved,
  normalizeSubscriptionTier,
  projectQuotaContract,
  projectAllUsagePeriodSummaries,
  projectSingleUsagePeriod,
  projectDatabaseDiagnostics,
  type EnvironmentRegistryLocalAccountInput,
  type ProjectAccountIpcOptions,
  type RemoteQuotaCandidate,
} from '../ipc-projections.js';
import { formatResetTime, sanitizeErrorMessage } from './utils.js';

export function resolveUnsavedLiveSubscriptionTier(
  liveLs: { tier?: string | null; accountType?: 'consumer' | 'enterprise_vertex' | 'unknown' | null } | null | undefined,
  quotaOverview: { subscriptionTier?: string | null; models?: unknown[] | null } | null | undefined
): string {
  if (liveLs?.tier && !/starter|free/i.test(liveLs.tier)) {
    return normalizeSubscriptionTier(liveLs.tier);
  }
  if (quotaOverview?.subscriptionTier && quotaOverview.subscriptionTier !== 'FREE') {
    return normalizeSubscriptionTier(quotaOverview.subscriptionTier);
  }
  if (
    liveLs?.accountType !== 'enterprise_vertex' &&
    quotaOverview?.subscriptionTier === 'FREE' &&
    (quotaOverview.models?.length ?? 0) > 0
  ) {
    return 'FREE';
  }
  return normalizeSubscriptionTier(bt('quota.tier.pending'));
}

export type DashboardAccountSource =
  | Account
  | AccountSummary
  | {
      email?: string;
      name?: string;
      quota?: QuotaData | null;
      quota_refresh_error?: string | null;
    };

export type DashboardAggregateDeps = {
  listAccounts: () => Promise<{
    revision: string;
    accounts: AccountSummary[];
    active_account: Account | null;
    active_account_id: string | null;
  }>;
  getAutoSwitchConfig: () => Promise<{ enabled: boolean }>;
  probeLiveLanguageServer: () => Promise<LiveLanguageServerStatus | null>;
  getAccount: (id: string) => Promise<Account | null>;
  getAccountQuotaOverview: (
    account: DashboardAccountSource,
    options?: { nowMs?: number; staleAfterSeconds?: number },
  ) => QuotaOverview;
  getUsageSummary: () => Promise<TokenUsageSummary>;
  getPricingTable: () => Promise<Record<string, unknown>>;
  getRemoteSessions?: () => RemoteQuotaCandidate[];
};

export type DashboardAccountsSummary = Record<string, unknown> & {
  revision: string;
};

export type DashboardUsageSummary = Record<string, unknown> & {
  availableEnvironments: AvailableEnvironmentUsageOption[];
  environments?: EnvironmentNode[];
  environmentsRevision?: number;
  remoteSyncRevision?: number;
  focusedEnvironmentId?: string;
};

export type DashboardAggregate = {
  accounts: DashboardAccountsSummary | null;
  usage: DashboardUsageSummary | null;
  accountsError: string;
  usageError: string;
  localAccountSnapshot: EnvironmentRegistryLocalAccountInput | null;
};

/**
 * 若本机非活跃账号正在任意在线 SSH 会话中登录，优先强制通过该 SSH 只读通道实时探测并回写配额展示快照；
 * 成功时返回完整 IPC 响应对象，失败或无匹配在线会话时返回 null 以回退本地刷新路径。
 */
export async function refreshStandbyAccountViaRemoteSsh(deps: {
  targetAcc: Account | null;
  targetIsLocalActive: boolean;
  hasLocalOAuthClient: boolean;
  nowMs?: number;
  getRemoteSessionsSnapshot: (nowMs?: number) => RemoteSessionState[];
  probeRemoteByEnvironmentId: (environmentId: string) => Promise<unknown>;
  syncRemoteObservedQuota: (accountId: string, quota: QuotaData, tier?: string | null) => Promise<Account | null>;
  getAccount: (accountId: string) => Promise<Account | null>;
  toRemoteCandidates: (sessions: RemoteSessionState[]) => RemoteQuotaCandidate[];
  getAccountQuotaOverview: (account: Account, options: { nowMs: number }) => QuotaOverview;
  projectAccount: (account: Account, opts: ProjectAccountIpcOptions) => Record<string, unknown> | null;
  buildEnvironmentSnapshot: (opts: { nowMs: number }) => {
    remoteSessions: Record<string, unknown>[];
    environments: unknown[];
    environmentsRevision: number;
    remoteSyncRevision: number;
    focusedEnvironmentId: string;
  };
  publishSnapshot: () => void;
  readOkMessage?: string;
}): Promise<Record<string, unknown> | null> {
  const { targetAcc, targetIsLocalActive, hasLocalOAuthClient } = deps;
  if (!targetAcc || targetIsLocalActive) return null;
  const nowMs = deps.nowMs ?? Date.now();
  const targetEmailLower = targetAcc.email.trim().toLowerCase();
  const currentRemotes = deps.getRemoteSessionsSnapshot(nowMs);
  const matchingRemote = currentRemotes.find(
    s =>
      s.state !== 'disconnected' &&
      (s.matchedLocalAccountId === targetAcc.id || (Boolean(s.email) && s.email.trim().toLowerCase() === targetEmailLower))
  );
  if (!matchingRemote) return null;

  let probeFailed = false;
  let probeErrorMessage = '';
  await deps.probeRemoteByEnvironmentId(matchingRemote.environmentId).catch(error => {
    probeFailed = true;
    probeErrorMessage = error instanceof Error ? error.message : String(error ?? '');
    return null;
  });
  const afterNowMs = Date.now();
  const afterRemotes = deps.getRemoteSessionsSnapshot(afterNowMs);
  const freshRemote = afterRemotes.find(
    s =>
      s.environmentId === matchingRemote.environmentId &&
      s.state === 'connected' &&
      Boolean(s.quota?.models?.length) &&
      (!s.email || s.email.trim().toLowerCase() === targetEmailLower)
  );
  if (!freshRemote?.quota) {
    deps.publishSnapshot();
    return null;
  }

  let syncFailed = false;
  const syncedAccFromRemote = await deps
    .syncRemoteObservedQuota(targetAcc.id, freshRemote.quota, freshRemote.tier)
    .catch(() => {
      syncFailed = true;
      return null;
    });
  if (probeFailed && syncFailed) {
    deps.publishSnapshot();
    return null;
  }
  const syncedAcc =
    syncedAccFromRemote ??
    (await deps.getAccount(targetAcc.id).catch(() => null)) ??
    targetAcc;
  const fused = fuseAccountQuotaAcrossEnvironments({
    email: syncedAcc.email,
    savedQuota: syncedAcc.quota,
    liveLocalQuota: null,
    remoteSessions: deps.toRemoteCandidates(afterRemotes),
    nowMs: afterNowMs,
  });
  const fusedAcc: Account = { ...syncedAcc, quota: fused.quota };
  const overview = deps.getAccountQuotaOverview(fusedAcc, { nowMs: afterNowMs });
  const projected = deps.projectAccount(fusedAcc, {
    overview,
    nowMs: afterNowMs,
    isActive: false,
    hasLocalOAuthClient,
    includeOverviewFields: true,
    revisionWithReadiness: true,
    quotaSourceEnvironmentId: fused.quotaSourceEnvironmentId ?? freshRemote.environmentId,
    activeRemoteEnvIds: fused.activeRemoteEnvIds.length > 0 ? fused.activeRemoteEnvIds : [freshRemote.environmentId],
  });
  const envSnapshot = deps.buildEnvironmentSnapshot({ nowMs: afterNowMs });
  deps.publishSnapshot();
  const isPartial = probeFailed || syncFailed;
  const fallbackPartialMsg = probeErrorMessage || bt('accounts.err.refresh_failed_retry');
  return {
    ok: true,
    partial: isPartial,
    ...(isPartial ? { cached: true } : {}),
    message: isPartial ? fallbackPartialMsg : (deps.readOkMessage ?? bt('main.quota.read_ok')),
    quota: projected?.quota ?? null,
    account: projected,
    subscription_tier: normalizeSubscriptionTier(projected?.subscription_tier),
    remoteSessions: envSnapshot.remoteSessions,
    environments: envSnapshot.environments,
    environmentsRevision: envSnapshot.environmentsRevision,
    remoteSyncRevision: envSnapshot.remoteSyncRevision,
    focusedEnvironmentId: envSnapshot.focusedEnvironmentId,
  };
}

/**
 * 总览聚合降级处理：accounts / usage 两段各自独立降级，
 * 失败段返回 null + 脱敏短错误，成功段照常返回可用数据；整体仍由调用方回 ok:true。
 */
export async function buildDashboardAggregate(deps: DashboardAggregateDeps): Promise<DashboardAggregate> {
  let accounts: DashboardAccountsSummary | null = null;
  let usage: DashboardUsageSummary | null = null;
  let accountsError = '';
  let usageError = '';
  let localAccountSnapshot: EnvironmentRegistryLocalAccountInput | null = null;
  await Promise.all([
    (async () => {
      try {
        const [listRes, autoCfg, liveLs] = await Promise.all([
          deps.listAccounts(),
          deps.getAutoSwitchConfig(),
          Promise.resolve()
            .then(() => deps.probeLiveLanguageServer())
            .catch(() => null),
        ]);
        const activeAcc = listRes.active_account;
        const liveAccountEmail = liveLs?.email ?? null;
        let sourceAcc: DashboardAccountSource | null = activeAcc;
        let currentAccountId: string | null = listRes.active_account_id;
        let activeEmail = activeAcc?.email ?? '';
        let activeName = activeAcc?.name ?? '';
        let isLiveVerified = false;
        let quotaRefreshError = cleanAndLocalizeRefreshError(activeAcc?.quota_refresh_error) ?? '';

        // 同一载荷的顶层/模型/分组/英文描述倒计时统一由 reset_time 按同一参考时刻现算。
        const dashboardNowMs = Date.now();
        const remoteCandidates = deps.getRemoteSessions ? deps.getRemoteSessions() : [];
        let savedQuotaForFusion: QuotaData | null | undefined = activeAcc?.quota ?? null;
        let liveQuotaForFusion: QuotaData | null | undefined = null;
        if (liveAccountEmail) {
          const matchedSummary = listRes.accounts.find((a) => a.email.toLowerCase() === liveAccountEmail.toLowerCase());
          const matchedSaved = matchedSummary ? await deps.getAccount(matchedSummary.id) : null;
          if (matchedSaved) {
            savedQuotaForFusion = matchedSaved.quota ?? null;
            liveQuotaForFusion = liveLs?.quota ?? null;
            const mergedQuota = mergeLiveQuotaWithSaved(matchedSaved.quota, liveLs?.quota, dashboardNowMs);
            sourceAcc = { ...matchedSaved, ...(mergedQuota ? { quota: mergedQuota } : {}) };
            currentAccountId = matchedSaved.id;
            activeEmail = matchedSaved.email;
            activeName = matchedSaved.name || liveLs?.name || '';
            isLiveVerified = true;
            quotaRefreshError = cleanAndLocalizeRefreshError(matchedSaved.quota_refresh_error) ?? '';
          } else {
            // 实机运行账号未保存在本地账号库：严禁混入已存 activeAcc 的姓名、等级或配额
            savedQuotaForFusion = null;
            liveQuotaForFusion = liveLs?.quota ?? null;
            sourceAcc = {
              email: liveAccountEmail,
              name: liveLs?.name ?? '',
              quota: liveLs?.quota ?? null,
            };
            currentAccountId = null;
            activeEmail = liveAccountEmail;
            activeName = liveLs?.name ?? '';
            isLiveVerified = false;
            quotaRefreshError = '';
          }
        }

        const fusedDashboardQuota = activeEmail
          ? fuseAccountQuotaAcrossEnvironments({
              email: activeEmail,
              savedQuota: savedQuotaForFusion,
              liveLocalQuota: liveQuotaForFusion,
              remoteSessions: remoteCandidates,
              nowMs: dashboardNowMs,
            })
          : {
              quota: sourceAcc?.quota ?? null,
              quotaSourceEnvironmentId: sourceAcc?.quota ? 'local' : null,
              activeRemoteEnvIds: [],
              freshestObservedAtSec: null,
            };
        if (sourceAcc && fusedDashboardQuota.quota) {
          sourceAcc = { ...sourceAcc, quota: fusedDashboardQuota.quota };
        }

        const quotaOverview = sourceAcc ? deps.getAccountQuotaOverview(sourceAcc, { nowMs: dashboardNowMs }) : null;
        // 套餐缺失或无账号时统一回落到“待确认”，避免瞬态空值误显示为 FREE。
        const activeTier =
          !isLiveVerified && liveAccountEmail && !currentAccountId
            ? resolveUnsavedLiveSubscriptionTier(liveLs, quotaOverview)
            : quotaOverview
              ? normalizeSubscriptionTier(quotaOverview.subscriptionTier)
              : normalizeSubscriptionTier('');

        const localMergedQuota =
          mergeLiveQuotaWithSaved(savedQuotaForFusion, liveQuotaForFusion, dashboardNowMs) ?? null;
        localAccountSnapshot = activeEmail
          ? {
              email: activeEmail,
              name: activeName,
              tier: activeTier,
              quota: localMergedQuota,
              observedAtSec: localMergedQuota?.last_updated ?? null,
              lastError: quotaRefreshError,
            }
          : null;

        const resetTimeStr = formatResetTime(quotaOverview?.resetTime);

        accounts = {
          revision: listRes.revision,
          total: listRes.accounts.length,
          currentAccountId,
          activeEmail,
          configuredEmail: activeAcc?.email ?? '',
          isLiveVerified,
          activeName,
          activeTier,
          currentEmail: activeEmail,
          liveAccountEmail,
          quotaLastUpdated: sourceAcc?.quota?.last_updated ?? null,
          quotaSourceEnvironmentId: fusedDashboardQuota.quotaSourceEnvironmentId,
          activeRemoteEnvIds: fusedDashboardQuota.activeRemoteEnvIds,
          readyCount: listRes.accounts.filter((a) => !a.disabled).length,
          autoSwitchEnabled: autoCfg.enabled,
          fiveHourRemaining: quotaOverview?.fiveHourRemaining ?? null,
          weeklyRemaining: quotaOverview?.weeklyRemaining ?? null,
          geminiFiveHourRemaining: quotaOverview?.geminiFiveHourRemaining ?? null,
          geminiWeeklyRemaining: quotaOverview?.geminiWeeklyRemaining ?? null,
          geminiFiveHourResetCountdown: quotaOverview?.geminiFiveHourResetCountdown ?? '',
          geminiWeeklyResetCountdown: quotaOverview?.geminiWeeklyResetCountdown ?? '',
          geminiResetCountdown: quotaOverview?.geminiResetCountdown ?? '',
          claudeFiveHourRemaining: quotaOverview?.claudeFiveHourRemaining ?? null,
          claudeWeeklyRemaining: quotaOverview?.claudeWeeklyRemaining ?? null,
          claudeFiveHourResetCountdown: quotaOverview?.claudeFiveHourResetCountdown ?? '',
          claudeWeeklyResetCountdown: quotaOverview?.claudeWeeklyResetCountdown ?? '',
          claudeResetCountdown: quotaOverview?.claudeResetCountdown ?? '',
          argonWeeklyRemaining: quotaOverview?.argonWeeklyRemaining ?? null,
          argonWeeklyResetCountdown: quotaOverview?.argonWeeklyResetCountdown ?? '',
          argonResetCountdown: quotaOverview?.argonResetCountdown ?? '',
          carbonWeeklyRemaining: quotaOverview?.carbonWeeklyRemaining ?? null,
          carbonWeeklyResetCountdown: quotaOverview?.carbonWeeklyResetCountdown ?? '',
          carbonResetCountdown: quotaOverview?.carbonResetCountdown ?? '',
          resetTime: resetTimeStr,
          resetCountdown: quotaOverview?.resetCountdown ?? '',
          staleGroups: quotaOverview?.staleGroups ?? [],
          stale_groups: quotaOverview?.staleGroups ?? [],
          models: quotaOverview?.models ?? [],
          lastUpdated: quotaOverview?.lastUpdated ?? null,
          isStale: quotaOverview?.isStale ?? false,
          staleHours: quotaOverview?.staleHours ?? 0,
          quotaRefreshError,
          ...projectQuotaContract(
            quotaOverview ?? {
              familyWindows: null,
              argonStatus: null,
              carbonStatus: null,
              standaloneModels: [],
              projectedQuotaGroups: [],
              refreshState: { complete: false },
              quotaWarnings: [],
              quotaWarningCodes: [],
            }
          ),
        };
      } catch (error) {
        accountsError = sanitizeErrorMessage(error);
      }
    })(),
    (async () => {
      try {
        const [rawSummary, pricing] = await Promise.all([deps.getUsageSummary(), deps.getPricingTable()]);
        const summary = rawSummary as TokenUsageSummary;
        const isUnfilteredEnv = (summary?.selected_environment_id ?? 'all') === 'all';
        const hasTodaySeries = Array.isArray(summary?.today?.by_model) && Array.isArray(summary?.today_hourly);
        const allPeriodsProjected =
          isUnfilteredEnv && hasTodaySeries ? projectAllUsagePeriodSummaries(summary) : undefined;
        const todayProjected =
          allPeriodsProjected?.today ?? (hasTodaySeries ? projectSingleUsagePeriod(summary, 'today') : undefined);
        const envBreakdown = summary.today?.environment_breakdown ?? summary.environment_breakdown ?? null;
        const selectedEnvId = summary?.selected_environment_id ?? 'all';
        usage = {
          todayTokens: summary.today.totals.total_tokens,
          totalTokens: summary.all_time.totals.total_tokens,
          estimatedUsd: summary.today.estimated_usd,
          allTimeEstimatedUsd: summary.all_time.estimated_usd,
          requestCount: summary.today.totals.request_count,
          totalRequestCount: summary.all_time.totals.request_count,
          pricingModels: Object.keys(pricing).length,
          todayPricedModels: summary.today.priced_models ?? 0,
          todayUnpricedModels: summary.today.unpriced_models ?? 0,
          unpricedModels: summary.unpriced_models ?? 0,
          pricedModels: summary.priced_models ?? 0,
          databasesScanned: summary.databases_scanned ?? 0,
          databasesDiscovered: summary.databases_discovered ?? 0,
          scanScopeDescription: summary.scan_scope_description ?? '',
          hasError: summary.has_error ?? false,
          failedDatabasesCount: summary.failed_databases_count ?? 0,
          skippedLargeRecords: summary.skipped_large_records ?? 0,
          availability: summary.availability ?? 'complete',
          unknownTimeRecords: summary.unknown_time_records ?? 0,
          unknownTimeTokens: summary.unknown_time_tokens ?? 0,
          databaseDiagnostics: projectDatabaseDiagnostics(summary.database_diagnostics),
          selectedEnvironmentId: selectedEnvId,
          selected_environment_id: selectedEnvId,
          availableEnvironments: summary.available_environments ?? [],
          ...(envBreakdown ? { environmentBreakdown: envBreakdown, environment_breakdown: envBreakdown } : {}),
          ...(todayProjected
            ? {
                todayHourly: todayProjected.todayHourly,
                todayByModel: todayProjected.byModel,
              }
            : {}),
          ...(allPeriodsProjected ? { periods: allPeriodsProjected } : {}),
        };
      } catch (error) {
        usageError = sanitizeErrorMessage(error);
      }
    })(),
  ]);
  return { accounts, usage, accountsError, usageError, localAccountSnapshot };
}
