import { createHash } from 'node:crypto';
import { applicationChannel, detectInstalledChannels } from '../../application-target.js';
import { cleanAndLocalizeRefreshError, getGoogleClientId, getGoogleClientSecret } from '../../accounts.js';
import { bt } from '../../i18n.js';
import {
  fuseAccountQuotaAcrossEnvironments,
  mergeLiveQuotaWithSaved,
  normalizeSubscriptionTier,
} from '../../ipc-projections.js';
import { proxyUrlHasCredentials, redactProxyUrl, resolveEffectiveProxy } from '../../proxy.js';
import type { AvailableEnvironmentUsageOption } from '../../usage-types.js';
import { sanitizeErrorMessage } from '../utils.js';
import type { IpcHandlerContext, IpcReplyFn } from '../context.js';
import { optString, optTrimmedString, type IpcCommandPayload } from '../protocol.js';

let releaseUpdateDownloaderMod: Promise<typeof import('../../release-update-downloader.js')> | null = null;
function loadReleaseUpdateDownloader(): Promise<typeof import('../../release-update-downloader.js')> {
  if (!releaseUpdateDownloaderMod) {
    releaseUpdateDownloaderMod = import('../../release-update-downloader.js').catch(err => {
      releaseUpdateDownloaderMod = null;
      throw err;
    });
  }
  return releaseUpdateDownloaderMod;
}

export async function cancelReleaseUpdateDownloadIfLoaded(): Promise<void> {
  if (!releaseUpdateDownloaderMod) return;
  const mod = await releaseUpdateDownloaderMod.catch(() => null);
  mod?.defaultReleaseUpdateDownloader.cancelDownload();
}

export function tryHandleSyncSystemCommand(
  command: string,
  parsed: IpcCommandPayload,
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
        availableChannels: (ctx.resolveInstalledChannels
          ? ctx.resolveInstalledChannels()
          : detectInstalledChannels(ctx.channel)).channels,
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
    const taskId = parsed.id === undefined ? undefined : String(parsed.id);
    const cancelled = ctx.tasks.cancel(taskId);
    reply(cancelled ? { ok: true } : { ok: false, error: bt('main.task_not_cancellable') });
    return true;
  }
  return false;
}

export async function handleSystemReadCommand(
  command: string,
  parsed: IpcCommandPayload,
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
            const { resolveUnsavedLiveSubscriptionTier } = await import('../dashboard-aggregate.js');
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
    const installState = ctx.resolveInstalledChannels
      ? ctx.resolveInstalledChannels()
      : detectInstalledChannels(ctx.channel);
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
    const includeAccounts = parsed.includeAccounts !== false;
    const includeTasks = parsed.includeTasks !== false && parsed.tasksSince !== revision;
    const runningTasks = all.filter(t => t.state === 'running').length;
    const fullStatusPayload = {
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
      ...(includeAccounts
        ? { activeAccountEmail, activeFiveHourQuota, activeSubscriptionTier, liveAccountEmail, accountsRevision }
        : {}),
    };
    const { updatedAt: _u, rssMB: _r, environments: _envs, remoteSessions: _remotes, ...meaningfulForEtag } = fullStatusPayload;
    const statusEtag = createHash('sha1')
      .update(
        JSON.stringify({
          includeAccounts,
          taskRevision: revision,
          runningTasks,
          ...meaningfulForEtag,
        })
      )
      .digest('hex')
      .slice(0, 16);
    const requestedEtag = optTrimmedString(parsed.statusEtagSince);
    if (requestedEtag && requestedEtag === statusEtag && !includeTasks) {
      reply({
        ok: true,
        notModified: true,
        statusEtag,
        ipc: { ...ctx.ipcMetrics },
        taskRevision: revision,
        runningTasks,
      });
      return true;
    }
    if (includeTasks) ctx.ipcMetrics.taskPayloadReplies++;
    reply({
      ok: true,
      statusEtag,
      status: fullStatusPayload,
      ipc: { ...ctx.ipcMetrics },
      taskRevision: revision,
      runningTasks,
      ...(includeTasks ? { tasks: all } : {}),
    });
    return true;
  }

  if (command === 'dashboard_summary') {
    const targetEnvironmentId = optTrimmedString(parsed.environmentId);
    if (ctx.controller.snapshot().translationEnabled === true && !ctx.store.isLoaded) {
      await ctx.ensureDictionaryReady().catch(() => {});
    }
    const counts = ctx.store.layerCounts;
    const dictTotal = (counts?.builtin ?? 0) + (counts?.incremental ?? 0) + (counts?.personal ?? 0);
    const livePromise = ctx.probeLiveCached({ identityOnly: parsed.skipLiveQuotaProbe === true }).catch(() => null);
    const pricingSyncPromise = Promise.all([
      ctx.syncActiveOfficialModelsToUsageManager(),
      ctx.syncActiveAccountToUsageManager().catch(() => {}),
    ]);
    const [{ buildDashboardAggregate }, { coverageMetricSnapshot }] = await Promise.all([
      import('../dashboard-aggregate.js'),
      import('../../coverage.js'),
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
        getAccountQuotaOverview: (account, options) => ctx.accountsManager.getAccountQuotaOverview(account, options),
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
    const { checkLatestGitHubRelease } = await import('../../release-update-checker.js');
    const result = await checkLatestGitHubRelease();
    reply(result);
    return true;
  }

  if (command === 'release_update_download_start') {
    const { defaultReleaseUpdateDownloader } = await loadReleaseUpdateDownloader();
    const result = defaultReleaseUpdateDownloader.startDownload({
      version: optString(parsed.version) ?? '',
      tagName: optString(parsed.tagName) ?? null,
      installerUrl: optString(parsed.installerUrl) ?? null,
      sha256Url: optString(parsed.sha256Url) ?? null,
      silent: parsed.silent === true,
    });
    reply(result);
    return true;
  }

  if (command === 'release_update_download_status') {
    const { defaultReleaseUpdateDownloader } = await loadReleaseUpdateDownloader();
    reply({ ok: true, state: defaultReleaseUpdateDownloader.getStatus() });
    return true;
  }

  if (command === 'release_update_download_cancel') {
    const { defaultReleaseUpdateDownloader } = await loadReleaseUpdateDownloader();
    reply(defaultReleaseUpdateDownloader.cancelDownload());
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
        hasCredentials: proxyUrlHasCredentials(resolved.manualUrl),
      },
    });
    return true;
  }

  if (command === 'maintenance_scan') {
    const cacheMaintenance = await ctx.getCacheMaintenance();
    reply(await cacheMaintenance.scan({ retentionDays: parsed.retentionDays }));
    return true;
  }

  if (command === 'maintenance_history') {
    const cacheMaintenance = await ctx.getCacheMaintenance();
    reply({ ok: true, snapshots: await cacheMaintenance.history() });
    return true;
  }

  return false;
}
