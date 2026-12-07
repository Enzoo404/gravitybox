import { applicationChannel, detectInstalledChannels } from '../../application-target.js';
import { cleanAndLocalizeRefreshError, getGoogleClientId, getGoogleClientSecret } from '../../accounts.js';
import { bt } from '../../i18n.js';
import { coverageMetricSnapshot } from '../../coverage.js';
import {
  fuseAccountQuotaAcrossEnvironments,
  mergeLiveQuotaWithSaved,
  normalizeSubscriptionTier,
} from '../../ipc-projections.js';
import { redactProxyUrl, resolveEffectiveProxy } from '../../proxy.js';
import { checkLatestGitHubRelease } from '../../release-update-checker.js';
import type { AvailableEnvironmentUsageOption } from '../../usage-types.js';
import { buildDashboardAggregate, resolveUnsavedLiveSubscriptionTier } from '../dashboard-aggregate.js';
import { sanitizeErrorMessage } from '../utils.js';
import type { IpcHandlerContext, IpcReplyFn } from '../context.js';

export function tryHandleSyncSystemCommand(
  command: string,
  parsed: any,
  reply: IpcReplyFn,
  ctx: IpcHandlerContext
): boolean {
  if (command === 'set_application_channel') {
    try {
      applicationChannel(parsed.channel);
      reply({
        ok: true,
        applicationChannel: 'stable',
        applicationLabel: ctx.target.label,
        accountSwitchSupported: ctx.target.supportsAccountSwitch,
        bothApplicationsInstalled: false,
        availableChannels: detectInstalledChannels().channels,
      });
    } catch (error) {
      reply({ ok: false, error: sanitizeErrorMessage(error) });
    }
    return true;
  }
  if (command === 'usage_cancel') {
    reply({ ok: true, cancelled: ctx.usageManager.cancelRead() });
    return true;
  }
  if (command === 'ping') {
    reply({ ok: true, pid: process.pid });
    return true;
  }
  if (command === 'task_list') {
    ctx.ipcMetrics.taskPayloadReplies++;
    reply({ ok: true, tasks: ctx.tasks.list() });
    return true;
  }
  if (command === 'task_cancel') {
    const cancelled = ctx.tasks.cancel(parsed.id);
    reply(cancelled ? { ok: true } : { ok: false, error: bt('main.task_not_cancellable') });
    return true;
  }
  return false;
}

export async function handleSystemReadCommand(
  command: string,
  parsed: any,
  reply: IpcReplyFn,
  ctx: IpcHandlerContext
): Promise<boolean> {
  if (command === 'status') {
    ctx.ipcMetrics.statusRequests++;
    ctx.syncAutoQuotaRefreshTimers();
    let activeAccountEmail = '';
    let activeFiveHourQuota: number | null = null;
    let activeSubscriptionTier = normalizeSubscriptionTier('');
    let liveAccountEmail: string | null = null;
    let accountsRevision = '';
    const statusNowMs = Date.now();
    const remoteCandidatesForStatus = ctx.toRemoteQuotaCandidates(ctx.controller.getRemoteSessionsSnapshot(statusNowMs));
    if (parsed.includeAccounts !== false) {
      try {
        const liveLs = await ctx.probeLiveCached({ identityOnly: parsed.skipLiveQuotaProbe === true }).catch(() => null);
        const listRes = await ctx.accountsManager.listAccounts({ liveEmailHint: liveLs?.email ?? null });
        accountsRevision = listRes.revision;
        ctx.usageManager.setKnownAccounts(listRes.accounts.map(a => ({ id: a.id, email: a.email, name: a.name ?? null })));
        const detectedEmail =
          liveLs?.email ?? (await ctx.accountsManager.detectCurrentAntigravityEmail({ liveEmailHint: null }).catch(() => null));
        if (detectedEmail) {
          liveAccountEmail = liveLs?.email ?? null;
          const matchedSummary = listRes.accounts.find(a => a.email.toLowerCase() === detectedEmail.toLowerCase());
          if (liveLs?.email) {
            ctx.usageManager.setCurrentAccountContext({
              id: matchedSummary?.id ?? liveLs.email,
              email: liveLs.email,
            });
          }
          const matchedSaved = matchedSummary ? await ctx.accountsManager.getAccount(matchedSummary.id) : null;
          if (matchedSaved) {
            activeAccountEmail = matchedSaved.email;
            const liveQuotaForMatched = liveLs?.email?.toLowerCase() === detectedEmail.toLowerCase() ? liveLs.quota : null;
            ctx.scheduleExpiredQuotaCorrection(matchedSaved.id, liveQuotaForMatched, statusNowMs);
            const localMerged = mergeLiveQuotaWithSaved(matchedSaved.quota, liveQuotaForMatched, statusNowMs) ?? null;
            const fused = fuseAccountQuotaAcrossEnvironments({
              email: matchedSaved.email,
              savedQuota: matchedSaved.quota,
              liveLocalQuota: liveQuotaForMatched,
              remoteSessions: remoteCandidatesForStatus,
              nowMs: statusNowMs,
            });
            const q = ctx.accountsManager.getAccountQuotaOverview({ ...matchedSaved, quota: fused.quota }, { nowMs: statusNowMs });
            activeFiveHourQuota = q.fiveHourRemaining;
            activeSubscriptionTier = normalizeSubscriptionTier(q.subscriptionTier);
            ctx.setCachedLocalAccountSnapshot({
              email: matchedSaved.email,
              name: matchedSaved.name || liveLs?.name || '',
              tier: activeSubscriptionTier,
              quota: localMerged,
              observedAtSec: localMerged?.last_updated ?? null,
              lastError: cleanAndLocalizeRefreshError(matchedSaved.quota_refresh_error) ?? '',
            });
          } else if (liveLs?.email) {
            activeAccountEmail = liveLs.email;
            ctx.scheduleExpiredQuotaCorrection(null, liveLs.quota);
            const fused = fuseAccountQuotaAcrossEnvironments({
              email: liveLs.email,
              savedQuota: null,
              liveLocalQuota: liveLs.quota,
              remoteSessions: remoteCandidatesForStatus,
              nowMs: statusNowMs,
            });
            const q = ctx.accountsManager.getAccountQuotaOverview({ quota: fused.quota ?? liveLs.quota }, { nowMs: statusNowMs });
            activeFiveHourQuota = q.fiveHourRemaining;
            activeSubscriptionTier = resolveUnsavedLiveSubscriptionTier(liveLs, q);
            ctx.setCachedLocalAccountSnapshot({
              email: liveLs.email,
              name: liveLs.name ?? '',
              tier: activeSubscriptionTier,
              quota: liveLs.quota ?? null,
              observedAtSec: liveLs.quota?.last_updated ?? null,
              lastError: '',
            });
          }
        } else if (listRes.active_account) {
          ctx.usageManager.setCurrentAccountContext(undefined);
          activeAccountEmail = listRes.active_account.email;
          const fused = fuseAccountQuotaAcrossEnvironments({
            email: listRes.active_account.email,
            savedQuota: listRes.active_account.quota,
            liveLocalQuota: null,
            remoteSessions: remoteCandidatesForStatus,
            nowMs: statusNowMs,
          });
          const q = ctx.accountsManager.getAccountQuotaOverview(
            { ...listRes.active_account, quota: fused.quota },
            { nowMs: statusNowMs }
          );
          activeFiveHourQuota = q.fiveHourRemaining;
          activeSubscriptionTier = normalizeSubscriptionTier(q.subscriptionTier);
          ctx.setCachedLocalAccountSnapshot({
            email: listRes.active_account.email,
            name: listRes.active_account.name ?? '',
            tier: activeSubscriptionTier,
            quota: listRes.active_account.quota ?? null,
            observedAtSec: listRes.active_account.quota?.last_updated ?? null,
            lastError: cleanAndLocalizeRefreshError(listRes.active_account.quota_refresh_error) ?? '',
          });
        } else {
          ctx.setCachedLocalAccountSnapshot(null);
        }
      } catch {}
    }
    const all = ctx.tasks.list();
    const revision = ctx.tasks.revision;
    const installState = detectInstalledChannels(ctx.channel);
    const remoteSessions = await ctx.refreshRemoteSessionsSnapshot({ nonBlocking: true, nowMs: statusNowMs }).catch(() => undefined);
    const envSnapshot = ctx.buildUnifiedEnvironmentSnapshot({
      nowMs: statusNowMs,
      ...(remoteSessions ? { remoteSessionsOverride: remoteSessions } : {}),
    });
    const snap = ctx.controller.snapshot();
    const omitEnvironments = ctx.environmentRegistry.matchesStatusRevision(
      parsed.environmentsSince,
      parsed.environmentsInstanceIdSince
    );
    if (parsed.includeTasks !== false && parsed.tasksSince !== revision) ctx.ipcMetrics.taskPayloadReplies++;
    reply({
      ok: true,
      status: {
        ...snap,
        ...(omitEnvironments
          ? {}
          : {
              remoteSessions: envSnapshot.remoteSessions,
              environments: envSnapshot.environments,
            }),
        environmentsRevision: envSnapshot.environmentsRevision,
        environmentsInstanceId: ctx.environmentRegistry.instanceId,
        remoteSyncRevision: envSnapshot.remoteSyncRevision,
        focusedEnvironmentId: envSnapshot.focusedEnvironmentId,
        oauthClientConfigured: Boolean(getGoogleClientId() && getGoogleClientSecret()),
        applicationChannel: ctx.channel,
        applicationLabel: ctx.target.label,
        accountSwitchSupported: ctx.target.supportsAccountSwitch,
        bothApplicationsInstalled: installState.bothInstalled,
        availableChannels: installState.channels,
        pricingRevision: ctx.usageManager.getPricingRevision(),
        workspacePrefs: ctx.controller.getWorkspacePrefs(),
        ...(parsed.includeAccounts === false
          ? {}
          : { activeAccountEmail, activeFiveHourQuota, activeSubscriptionTier, liveAccountEmail, accountsRevision }),
      },
      ipc: { ...ctx.ipcMetrics },
      taskRevision: revision,
      runningTasks: all.filter(t => t.state === 'running').length,
      ...(parsed.includeTasks === false || parsed.tasksSince === revision ? {} : { tasks: all }),
    });
    return true;
  }

  if (command === 'dashboard_summary') {
    const targetEnvironmentId =
      typeof parsed.environmentId === 'string' && parsed.environmentId.trim() ? parsed.environmentId.trim() : undefined;
    const counts = ctx.store.layerCounts;
    const dictTotal = (counts?.builtin ?? 0) + (counts?.incremental ?? 0) + (counts?.personal ?? 0);
    const livePromise = ctx.probeLiveCached({ identityOnly: parsed.skipLiveQuotaProbe === true }).catch(() => null);
    const pricingSyncPromise = Promise.all([
      ctx.syncActiveOfficialModelsToUsageManager(),
      ctx.syncActiveAccountToUsageManager().catch(() => {}),
    ]);
    const [report, aggregate] = await Promise.all([
      ctx.controller.coverageReport(),
      buildDashboardAggregate({
        listAccounts: async () => {
          const liveForDashboard = await livePromise;
          return ctx.accountsManager.listAccounts({ liveEmailHint: liveForDashboard?.email ?? null });
        },
        getAutoSwitchConfig: () => ctx.accountsManager.getAutoSwitchConfig(),
        probeLiveLanguageServer: () => livePromise,
        getAccount: (id: string) => ctx.accountsManager.getAccount(id),
        getAccountQuotaOverview: (account: any, options?: any) => ctx.accountsManager.getAccountQuotaOverview(account, options),
        getUsageSummary: () => {
          ctx.syncRemoteTargetStateAndMaybeTriggerSync();
          return ctx.usageManager.getUsageSummary(false, undefined, targetEnvironmentId);
        },
        getPricingTable: async () => {
          await pricingSyncPromise;
          return ctx.usageManager.getActivePricingTable();
        },
        getRemoteSessions: () => ctx.toRemoteQuotaCandidates(ctx.controller.getRemoteSessionsSnapshot()),
      }),
    ]);
    const dashAvailEnvs = Array.isArray(aggregate.usage?.availableEnvironments)
      ? (aggregate.usage.availableEnvironments as AvailableEnvironmentUsageOption[])
      : undefined;
    const envSnapshot = ctx.buildUnifiedEnvironmentSnapshot({ availableEnvironments: dashAvailEnvs });
    const snap = ctx.controller.snapshot();
    if (aggregate.usage && typeof aggregate.usage === 'object') {
      aggregate.usage.environments = envSnapshot.environments;
      aggregate.usage.environmentsRevision = envSnapshot.environmentsRevision;
      aggregate.usage.remoteSyncRevision = envSnapshot.remoteSyncRevision;
      aggregate.usage.focusedEnvironmentId = envSnapshot.focusedEnvironmentId;
    }
    const coverageMetrics = coverageMetricSnapshot(report);
    reply({
      ok: true,
      dictionary: {
        ...counts,
        total: coverageMetrics.translated,
        dictionaryTotal: dictTotal,
        covered: coverageMetrics.covered,
        translated: coverageMetrics.translated,
        verified: coverageMetrics.verified,
        extracted: coverageMetrics.extracted,
        missing: coverageMetrics.missing,
        review: coverageMetrics.review,
        dynamic: coverageMetrics.dynamic,
        nativeCount: coverageMetrics.native,
        coverageAvailable: coverageMetrics.available,
      },
      coverage: report ? coverageMetrics : null,
      accounts: aggregate.accounts,
      usage: aggregate.usage,
      remoteSessions: envSnapshot.remoteSessions,
      environments: envSnapshot.environments,
      environmentsRevision: envSnapshot.environmentsRevision,
      remoteSyncRevision: envSnapshot.remoteSyncRevision,
      focusedEnvironmentId: envSnapshot.focusedEnvironmentId,
      focusedContextKey: snap.focusedContextKey ?? 'local',
      remoteObservedVersion: snap.remoteObservedVersion ?? 0,
      sshWindowsCount: snap.sshWindowsCount ?? 0,
      activeSshHosts: snap.activeSshHosts ?? [],
      accountsError: aggregate.accountsError,
      usageError: aggregate.usageError,
      revision: aggregate.accounts?.revision ?? '',
      generatedAt: new Date().toISOString(),
    });
    return true;
  }

  if (command === 'release_update_check') {
    const result = await checkLatestGitHubRelease();
    reply(result);
    return true;
  }

  if (command === 'proxy_get') {
    const resolved = await resolveEffectiveProxy({ forceRefreshSystem: parsed.force === true });
    reply({
      ok: true,
      proxy: {
        mode: resolved.mode,
        manualUrl: redactProxyUrl(resolved.manualUrl) ?? '',
        effectiveUrl: redactProxyUrl(resolved.effectiveUrl),
        source: resolved.source,
      },
    });
    return true;
  }

  if (command === 'maintenance_scan') {
    reply(await ctx.cacheMaintenance.scan({ retentionDays: parsed.retentionDays }));
    return true;
  }

  if (command === 'maintenance_history') {
    reply({ ok: true, snapshots: await ctx.cacheMaintenance.history() });
    return true;
  }

  if (command === 'workspace_prefs_get') {
    reply({ ok: true, prefs: ctx.controller.getWorkspacePrefs() });
    return true;
  }

  if (command === 'workspace_projects_list') {
    const prefs = ctx.controller.getWorkspacePrefs();
    const projects = await ctx.controller.getWorkspaceService().listProjects(prefs.projectSortOrder);
    reply({ ok: true, projects });
    return true;
  }

  if (command === 'workspace_conversations_page') {
    const projectIds = Array.isArray(parsed.projectIds)
      ? parsed.projectIds.filter((x: unknown): x is string => typeof x === 'string' && x.trim().length > 0)
      : undefined;
    const page = await ctx.controller.getWorkspaceService().listConversationsPage({
      projectId: typeof parsed.projectId === 'string' ? parsed.projectId : '',
      projectIds,
      pageSize: typeof parsed.pageSize === 'number' ? parsed.pageSize : undefined,
      pageToken: typeof parsed.pageToken === 'string' ? parsed.pageToken : undefined,
      includeArchived: parsed.includeArchived === true,
      onlyArchived: parsed.onlyArchived === true,
    });
    reply({ ok: true, ...page });
    return true;
  }

  return false;
}
