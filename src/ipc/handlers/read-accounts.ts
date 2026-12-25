import { join } from 'node:path';
import { sampleAntigravityProcesses, type DetachedDaemonKind } from '../../antigravity-processes.js';
import { accountErrorCode, cleanAndLocalizeRefreshError, type Account } from '../../accounts.js';
import { bt } from '../../i18n.js';
import { registerObservedModelsFromSource } from '../../pricing-catalog-runtime.js';
import { fuseAccountQuotaAcrossEnvironments, normalizeSubscriptionTier } from '../../ipc-projections.js';
import {
  appProcesses,
  classifyWindowsProcesses,
  defaultAntigravityInstallDirs,
  isWindows,
} from '../../platform/index.js';
import { refreshStandbyAccountViaRemoteSsh } from '../dashboard-aggregate.js';
import { detectActivePbConversationWrite } from '../pb-activity.js';
import { formatResetTime, sanitizeErrorMessage } from '../utils.js';
import type { IpcHandlerContext, IpcReplyFn } from '../context.js';
import { optString, optTrimmedString, type IpcCommandPayload } from '../protocol.js';

export async function handleAccountsReadCommand(
  command: string,
  parsed: IpcCommandPayload,
  reply: IpcReplyFn,
  ctx: IpcHandlerContext
): Promise<boolean> {
  if (command === 'account_list') {
    const index = await ctx.accountsManager.loadIndex();
    const listNowMs = Date.now();
    const live = await ctx.probeLiveCached().catch(() => null);
    const detectedEmail =
      live?.email ?? (await ctx.accountsManager.detectCurrentAntigravityEmail({ liveEmailHint: null }).catch(() => null));
    const remoteCandidates = ctx.toRemoteQuotaCandidates(ctx.controller.getRemoteSessionsSnapshot(listNowMs));
    let effectiveActiveId = index.current_account_id;
    if (detectedEmail) {
      const matched = index.accounts.find(a => a.email.toLowerCase() === detectedEmail.toLowerCase());
      effectiveActiveId = matched?.id ?? null;
    }
    const accountsWithQuota = await Promise.all(
      index.accounts.map(async (summary): Promise<Record<string, unknown> & { id: string }> => {
        let saved;
        try {
          saved = await ctx.accountsManager.getAccount(summary.id);
        } catch {
          return {
            id: summary.id,
            email: summary.email,
            name: summary.name,
            disabled: true,
            validation_blocked: true,
            quota: null,
            quota_refresh_error: bt('main.account_unreadable'),
            credentialReadiness: { state: 'needs_authorization', message: bt('main.account_check_files') },
          };
        }
        if (!saved) {
          return {
            id: summary.id,
            email: summary.email,
            name: summary.name,
            disabled: true,
            quota: null,
            quota_refresh_error: bt('main.account_missing'),
            credentialReadiness: { state: 'needs_authorization', message: bt('main.account_check_files') },
          };
        }
        const isLiveMatched = live?.email?.toLowerCase() === summary.email.toLowerCase() && live.quota;
        if (isLiveMatched) {
          ctx.scheduleExpiredQuotaCorrection(summary.id, live.quota, listNowMs);
        }
        const fused = fuseAccountQuotaAcrossEnvironments({
          email: saved.email,
          savedQuota: saved.quota,
          liveLocalQuota: isLiveMatched ? live.quota : null,
          remoteSessions: remoteCandidates,
          nowMs: listNowMs,
        });
        const acc: Account = { ...saved, quota: fused.quota };
        const projected = ctx.projectAccountForIpcNormalized(acc, {
          nowMs: listNowMs,
          isActive: acc.id === effectiveActiveId,
          hasLocalOAuthClient: ctx.hasLocalOAuthClientConfigured(),
          includeOverviewFields: true,
          formatResetTime,
          revisionWithReadiness: true,
          persistedQuotaLastUpdated: saved.quota?.last_updated ?? 0,
          quotaSourceEnvironmentId: fused.quotaSourceEnvironmentId,
          activeRemoteEnvIds: fused.activeRemoteEnvIds,
        });
        return { id: acc.id, ...(projected ?? {}) };
      })
    );
    accountsWithQuota.sort((a, b) => {
      const aActive = a.id === effectiveActiveId ? 1 : 0;
      const bActive = b.id === effectiveActiveId ? 1 : 0;
      return bActive - aActive;
    });
    const recovery = await ctx
      .getSwitchService()
      .then(svc => svc.recoveryInfo())
      .catch(() => ({ available: true, pending: true, status: 'unreadable' }));
    const pendingSwitch = 'pending' in recovery && recovery.pending === true;
    reply({
      ok: true,
      activeId: effectiveActiveId,
      currentAccountId: effectiveActiveId,
      identityState: live?.email ? 'verified' : 'configured',
      accounts: accountsWithQuota,
      targetIde: index.current_target_ide,
      pendingSwitch,
      recovery,
    });
    return true;
  }

  if (command === 'account_get') {
    const getNowMs = Date.now();
    const acc = await ctx.accountsManager.getAccount(optString(parsed.id) ?? '');
    const identity = await ctx.resolveActiveIdentityForIpc();
    const remoteCandidates = ctx.toRemoteQuotaCandidates(ctx.controller.getRemoteSessionsSnapshot(getNowMs));
    const isActive = ctx.isIdentityActiveAccount(identity, acc);
    const fused = acc
      ? fuseAccountQuotaAcrossEnvironments({
          email: acc.email,
          savedQuota: acc.quota,
          liveLocalQuota: null,
          remoteSessions: remoteCandidates,
          nowMs: getNowMs,
        })
      : null;
    const fusedAcc = acc && fused ? { ...acc, quota: fused.quota } : acc;
    reply({
      ok: !!acc,
      account: ctx.projectAccountForIpcNormalized(fusedAcc, {
        nowMs: getNowMs,
        isActive,
        hasLocalOAuthClient: ctx.hasLocalOAuthClientConfigured(),
        ...(fused
          ? { quotaSourceEnvironmentId: fused.quotaSourceEnvironmentId, activeRemoteEnvIds: fused.activeRemoteEnvIds }
          : {}),
      }),
    });
    return true;
  }

  if (command === 'account_switch_preflight') {
    try {
      let uiRunning = false;
      let insidersRunning = false;
      let detachedDaemons: Array<{ pid: number; kind: DetachedDaemonKind }> = [];
      let detachedDaemonKinds: DetachedDaemonKind[] = [];
      let hasRunningTask = false;
      let taskReason = '';
      let maxLsCpu = 0;
      if (isWindows()) {
        const stableRoots = new Set<string>([ctx.target.appPath]);
        const insidersRoots = new Set<string>();
        for (const dir of defaultAntigravityInstallDirs()) {
          stableRoots.add(join(dir, 'Antigravity'));
          insidersRoots.add(join(dir, 'Antigravity - Insiders'));
          insidersRoots.add(join(dir, 'Antigravity Insiders'));
          insidersRoots.add(join(dir, 'Antigravity-Insiders'));
        }
        const procs = await appProcesses([...stableRoots, ...insidersRoots]);
        const classified = classifyWindowsProcesses(procs, ctx.target.appPath);
        uiRunning = classified.uiRunning;
        insidersRunning = classified.insidersRunning;
        detachedDaemons = classified.detachedDaemons.map(d => ({ pid: d.pid, kind: d.kind }));
        detachedDaemonKinds = classified.detachedDaemonKinds;
      } else {
        const classified = await sampleAntigravityProcesses({
          appPath: ctx.target.appPath,
          checkInsiders: true,
          insidersPrefix: '/Applications/Antigravity - Insiders.app/Contents/',
        });
        uiRunning = classified.uiRunning;
        insidersRunning = classified.insidersRunning;
        detachedDaemons = classified.detachedDaemons.map(d => ({ pid: d.pid, kind: d.kind }));
        detachedDaemonKinds = classified.detachedDaemonKinds;
        maxLsCpu = classified.maxLsCpu;
      }
      const stableRunning = uiRunning;
      const appRunning = uiRunning || insidersRunning;
      const detachedDaemonCount = detachedDaemons.length;
      const detachedDaemonPids = detachedDaemons.map(d => d.pid);
      let cdpChecked = false;
      if (uiRunning) {
        const cdpState = await ctx.controller.hasRunningAgentTask().catch(() => ({ busy: false, checked: false, reason: '' }));
        cdpChecked = cdpState.checked === true;
        if (cdpState.busy) {
          hasRunningTask = true;
          taskReason = cdpState.reason || bt('main.task.active_inference');
        }
      }
      if ((uiRunning || detachedDaemonKinds.includes('language_server')) && !cdpChecked && !hasRunningTask) {
        if (await detectActivePbConversationWrite(ctx.geminiDir, { lsAlive: true, maxLsCpu })) {
          hasRunningTask = true;
          taskReason = bt('main.task.active_session');
        }
      }
      const sshSummary = ctx.controller.getActiveSshWindowsSummary();
      const targetId = optTrimmedString(parsed.id) ?? '';
      const preflightRecord = targetId
        ? await ctx
            .getSwitchService()
            .then(svc => svc.issuePreflightToken(targetId))
            .catch(() => null)
        : null;
      reply({
        ok: true,
        appRunning,
        stableRunning,
        uiRunning,
        insidersRunning,
        detachedDaemonCount,
        detachedDaemonKinds,
        detachedDaemonPids,
        safe: !hasRunningTask,
        state: hasRunningTask ? 'busy' : 'safe',
        hasRunningTask,
        taskReason,
        activeSshWindowsCount: sshSummary.count,
        activeSshHosts: sshSummary.hosts,
        ...(preflightRecord ? { preflightToken: preflightRecord.token, targetRevision: preflightRecord.targetRevision } : {}),
      });
    } catch (error) {
      reply({ ok: false, state: 'unknown', safe: false, error: sanitizeErrorMessage(error) });
    }
    return true;
  }

  if (command === 'remote_quota_refresh') {
    const remoteKey = optTrimmedString(parsed.remoteKey);
    const environmentId = optTrimmedString(parsed.environmentId);
    await ctx.buildRemoteSessionsPayload({ force: true, remoteKey, environmentId });
    if (!ctx.fixture && ctx.controller.getConnectedRemoteRpcTargets().length > 0) {
      ctx.remoteSyncCoordinator.triggerSync();
    }
    const envSnapshot = ctx.buildUnifiedEnvironmentSnapshot();
    const snap = ctx.controller.snapshot();
    ctx.onStatus(snap);
    reply({
      ok: true,
      remoteSessions: envSnapshot.remoteSessions,
      environments: envSnapshot.environments,
      environmentsRevision: envSnapshot.environmentsRevision,
      remoteSyncRevision: envSnapshot.remoteSyncRevision,
      focusedEnvironmentId: envSnapshot.focusedEnvironmentId,
      remoteObservedVersion: snap.remoteObservedVersion ?? 0,
      focusedContextKey: snap.focusedContextKey ?? 'local',
    });
    return true;
  }

  if (command === 'quota_refresh_start') {
    const taskId = ctx.startQuotaRefreshTask();
    reply({ ok: true, taskId });
    return true;
  }

  if (command === 'quota_refresh') {
    const refreshNowMs = Date.now();
    const hasLocalOAuthClient = ctx.hasLocalOAuthClientConfigured();
    const identity = await ctx.resolveActiveIdentityForIpc();
    const index = await ctx.accountsManager.loadIndex().catch(() => null);
    const requestedId = optString(parsed.id);
    const targetId = requestedId ? requestedId : (index?.current_account_id ?? null);
    const targetAcc = targetId ? await ctx.accountsManager.getAccount(targetId).catch(() => null) : null;
    const targetIsLocalActive = ctx.isIdentityActiveAccount(identity, targetAcc);
    const remoteRefreshReply = await refreshStandbyAccountViaRemoteSsh({
      targetAcc,
      targetIsLocalActive,
      hasLocalOAuthClient,
      nowMs: refreshNowMs,
      getRemoteSessionsSnapshot: ms => ctx.controller.getRemoteSessionsSnapshot(ms),
      probeRemoteByEnvironmentId: environmentId => ctx.buildRemoteSessionsPayload({ force: true, environmentId }),
      syncRemoteObservedQuota: (accountId, quota, tier) => ctx.accountsManager.syncRemoteObservedQuota(accountId, quota, tier),
      getAccount: accountId => ctx.accountsManager.getAccount(accountId),
      toRemoteCandidates: ctx.toRemoteQuotaCandidates,
      getAccountQuotaOverview: (acc, opts) => ctx.accountsManager.getAccountQuotaOverview(acc, opts),
      projectAccount: (acc, opts) => ctx.projectAccountForIpcNormalized(acc, { ...opts, formatResetTime }),
      buildEnvironmentSnapshot: opts => ctx.buildUnifiedEnvironmentSnapshot(opts),
      publishSnapshot: () => ctx.onStatus(ctx.controller.snapshot()),
      readOkMessage: bt('main.quota.read_ok'),
    });
    if (remoteRefreshReply) {
      reply(remoteRefreshReply);
      return true;
    }
    try {
      const acc = await ctx.accountsManager.refreshQuota(requestedId);
      if (acc.quota?.models?.length) {
        registerObservedModelsFromSource(acc.quota.models, {
          sourceKind: acc.quota.source === 'live' ? 'account_live' : 'account_cloud',
          observedAt: acc.quota.last_updated ?? null,
        });
      }
      const overview = ctx.accountsManager.getAccountQuotaOverview(acc, { nowMs: refreshNowMs });
      const isActiveRefreshed = ctx.isIdentityActiveAccount(identity, acc);
      if (isActiveRefreshed) {
        ctx.setCachedLocalAccountSnapshot?.({
          email: acc.email,
          name: acc.name ?? '',
          tier: normalizeSubscriptionTier(overview.subscriptionTier),
          quota: acc.quota ?? null,
          observedAtSec: acc.quota?.last_updated ?? null,
          lastError: cleanAndLocalizeRefreshError(acc.quota_refresh_error) ?? '',
        });
      }
      const projected = ctx.projectAccountForIpcNormalized(acc, {
        overview,
        nowMs: refreshNowMs,
        isActive: isActiveRefreshed,
        hasLocalOAuthClient,
        includeOverviewFields: true,
        formatResetTime,
        revisionWithReadiness: true,
      });
      const partial = acc.quota?.refresh_state?.complete === false || !!projected?.quota_refresh_error;
      reply({
        ok: true,
        partial,
        message: partial ? bt('main.quota.read_partial') : bt('main.quota.read_ok'),
        quota: acc.quota ? (projected?.quota ?? null) : acc.quota,
        account: projected,
        subscription_tier: normalizeSubscriptionTier(projected?.subscription_tier),
      });
      return true;
    } catch (err) {
      if (
        accountErrorCode(err) === 'missing_oauth_client' &&
        err instanceof Error &&
        err.message !== bt('account_cloud.err.missing_oauth_client_active_live')
      ) {
        const acc = targetId ? await ctx.accountsManager.getAccount(targetId).catch(() => null) : null;
        const overview = acc ? ctx.accountsManager.getAccountQuotaOverview(acc, { nowMs: refreshNowMs }) : undefined;
        const projected = acc
          ? ctx.projectAccountForIpcNormalized(acc, {
              overview,
              nowMs: refreshNowMs,
              isActive: false,
              hasLocalOAuthClient,
              includeOverviewFields: true,
              formatResetTime,
              revisionWithReadiness: true,
            })
          : null;
        reply({
          ok: true,
          partial: false,
          standbyDeferred: true,
          notice: err.message,
          message: err.message,
          quota: acc?.quota ? (projected?.quota ?? null) : (acc?.quota ?? null),
          account: projected,
          subscription_tier: normalizeSubscriptionTier(projected?.subscription_tier),
        });
        return true;
      }
      throw err;
    }
  }

  if (command === 'account_recovery_info') {
    const switchService = await ctx.getSwitchService();
    reply({ ok: true, ...(await switchService.recoveryInfo()) });
    return true;
  }

  if (command === 'auto_switch_get') {
    reply({ ok: true, config: await ctx.accountsManager.getAutoSwitchConfig() });
    return true;
  }

  if (command === 'auto_switch_best' && parsed.execute !== true) {
    const best = await ctx.recommendationPreview(parsed.config, true);
    if (!best) {
      reply({
        ok: true,
        currentAccount: null,
        bestCandidate: null,
        account: null,
        shouldSwitch: false,
        executed: false,
        preview: true,
        reason: bt('main.auto_switch.save_current_first'),
      });
      return true;
    }
    const hasLocalOAuthClient = ctx.hasLocalOAuthClientConfigured();
    const previewNowMs = Date.now();
    const projected = {
      currentAccount: ctx.projectAccountForIpcNormalized(best.currentAccount, {
        isActive: true,
        hasLocalOAuthClient,
        nowMs: previewNowMs,
      }),
      bestCandidate: ctx.projectAccountForIpcNormalized(best.bestCandidate, {
        isActive: false,
        hasLocalOAuthClient,
        nowMs: previewNowMs,
      }),
      shouldSwitch: best.shouldSwitch,
      reason: best.reason,
    };
    reply({
      ok: true,
      ...projected,
      account: projected.bestCandidate,
      executed: false,
      preview: true,
      message: best.reason,
    });
    return true;
  }

  return false;
}
