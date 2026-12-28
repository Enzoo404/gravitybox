import { cleanAndLocalizeRefreshError, type Account } from '../../accounts.js';
import { validateAccountPolicy } from '../../account-policy.js';
import { bt } from '../../i18n.js';
import { registerObservedModelsFromSource } from '../../pricing-catalog-runtime.js';
import { fuseAccountQuotaAcrossEnvironments, normalizeSubscriptionTier } from '../../ipc-projections.js';
import type { IpcHandlerContext, IpcReplyFn, WriteCommandOutcome } from '../context.js';
import { optRecord, optString, optStringArray, type IpcCommandPayload } from '../protocol.js';
export type { WriteCommandOutcome };

function syncLocalAccountSnapshotForActiveAccount(
  ctx: IpcHandlerContext,
  account: Account | null | undefined,
  nowMs = Date.now(),
): void {
  if (!account) {
    ctx.setCachedLocalAccountSnapshot?.(null);
    return;
  }
  const overview = ctx.accountsManager.getAccountQuotaOverview(account, { nowMs });
  ctx.setCachedLocalAccountSnapshot?.({
    email: account.email,
    name: account.name ?? '',
    tier: normalizeSubscriptionTier(overview.subscriptionTier),
    quota: account.quota ?? null,
    observedAtSec: account.quota?.last_updated ?? null,
    lastError: cleanAndLocalizeRefreshError(account.quota_refresh_error) ?? '',
  });
}

export async function handleAccountsWriteCommand(
  command: string,
  parsed: IpcCommandPayload,
  reply: IpcReplyFn,
  ctx: IpcHandlerContext
): Promise<WriteCommandOutcome> {
  if (command === 'account_save_current') {
    const acc = await ctx.accountsManager.saveCurrentAccount({
      homeDir: ctx.homeDir,
      appSupportDir: ctx.appSupportDir,
    });
    syncLocalAccountSnapshotForActiveAccount(ctx, acc);
    reply({
      ok: true,
      account: ctx.projectAccountForIpcNormalized(acc, {
        isActive: true,
        hasLocalOAuthClient: ctx.hasLocalOAuthClientConfigured(),
      }),
    });
    return 'replied';
  }

  if (command === 'account_import_json') {
    const res = await ctx.accountsManager.importAccountsFromJson(parsed.paths ?? parsed.files);
    ctx.setCachedLocalAccountSnapshot?.(null);
    await ctx.syncActiveAccountToUsageManager(true).catch(() => {});
    reply({
      ok: true,
      imported: res.imported,
      updated: res.updated,
      skipped: res.skipped,
      expiredWithoutRefreshConfig: res.expiredWithoutRefreshConfig,
    });
    return 'replied';
  }

  if (command === 'account_import_local_scan') {
    const dryRun = parsed.dryRun === true;
    const customPaths = parsed.paths !== undefined ? parsed.paths : parsed.files;
    const scanToken = parsed.scanToken !== undefined ? String(parsed.scanToken ?? '') : undefined;
    const res = await ctx.accountsManager.importAccountsFromLocalScan(ctx.homeDir, {
      customPaths,
      dryRun,
      ...(scanToken !== undefined ? { scanToken } : {}),
    });
    if (!dryRun && res.imported + res.updated > 0) {
      ctx.setCachedLocalAccountSnapshot?.(null);
      await ctx.syncActiveAccountToUsageManager(true).catch(() => {});
    }
    reply({
      ok: true,
      found: res.found,
      displayPaths: res.displayPaths,
      ...(res.scanToken ? { scanToken: res.scanToken } : {}),
      imported: res.imported,
      updated: res.updated,
      skipped: res.skipped,
      expiredWithoutRefreshConfig: res.expiredWithoutRefreshConfig,
    });
    return 'replied';
  }

  if (command === 'account_export_backup') {
    let accountIds: string[] | undefined;
    if (parsed.accountIds !== undefined) {
      const parsedIds = optStringArray(parsed.accountIds);
      if (!parsedIds) {
        throw new Error(bt('accounts.export.err.no_accounts'));
      }
      accountIds = parsedIds;
    }
    const res = await ctx.accountsManager.exportAccountsBackup(
      String(parsed.path ?? ''),
      parsed.confirmed === true,
      accountIds
    );
    reply({ ok: true, path: res.path, count: res.count });
    return 'replied';
  }

  if (command === 'account_upsert') {
    let payload: unknown = parsed.data ?? parsed.account;
    if (payload === undefined) {
      const { command: _cmd, id: _rpcId, requestId: _reqId, idempotencyKey: _ik, authToken: _at, ...rest } = parsed;
      payload = rest;
    }
    const acc = await ctx.accountsManager.upsertAccount(payload);
    const identity = await ctx.resolveActiveIdentityForIpc();
    const isActive = ctx.isIdentityActiveAccount(identity, acc);
    if (isActive) {
      syncLocalAccountSnapshotForActiveAccount(ctx, acc);
    }
    reply({
      ok: true,
      account: ctx.projectAccountForIpcNormalized(acc, {
        isActive,
        hasLocalOAuthClient: ctx.hasLocalOAuthClientConfigured(),
      }),
    });
    return 'replied';
  }

  if (command === 'account_rename') {
    if (typeof parsed.name !== 'string') {
      throw new Error(bt('accounts.err.name_too_long'));
    }
    const acc = await ctx.accountsManager.renameAccount(String(parsed.id ?? ''), parsed.name);
    const identity = await ctx.resolveActiveIdentityForIpc();
    const isActive = ctx.isIdentityActiveAccount(identity, acc);
    if (isActive) {
      syncLocalAccountSnapshotForActiveAccount(ctx, acc);
    }
    reply({
      ok: true,
      account: ctx.projectAccountForIpcNormalized(acc, {
        isActive,
        hasLocalOAuthClient: ctx.hasLocalOAuthClientConfigured(),
      }),
    });
    return 'replied';
  }

  if (command === 'account_delete') {
    if (typeof parsed.id !== 'string') {
      throw new Error(bt('accounts.err.invalid_id'));
    }
    const deleteId = parsed.id.trim();
    if (!deleteId) {
      throw new Error(bt('accounts.err.invalid_id'));
    }
    const switchService = await ctx.getSwitchService();
    let deletedEmail: string | null = null;
    const runExclusiveDelete = async () => {
      // H-34 & BD-08: Guard pending rollback, resolve email, persist recovery-purge intent, and delete account
      // inside one shared exclusive lock scope to close cross-process TOCTOU windows.
      const existingAccount = await ctx.accountsManager.getAccount(deleteId).catch(() => null);
      const indexSummary = !existingAccount
        ? (await ctx.accountsManager.loadIndex().catch(() => null))?.accounts.find(item => item.id === deleteId)
        : undefined;
      deletedEmail = existingAccount?.email ?? indexSummary?.email ?? null;
      await switchService.guardAccountDeletion(deleteId);
      await switchService.preparePendingRecoveryPurge({ id: deleteId, email: deletedEmail });
      await ctx.accountsManager.deleteAccount(deleteId);
    };
    if (typeof switchService.runAccountDeletionExclusive === 'function') {
      await switchService.runAccountDeletionExclusive(runExclusiveDelete);
    } else {
      await runExclusiveDelete();
    }
    ctx.setCachedLocalAccountSnapshot?.(null);
    const purgeResult = await switchService
      .purgeRecoveryForDeletedAccount({ id: deleteId, email: deletedEmail })
      .catch(() => ({ cleared: false, pending: true, reason: 'write_failed' as const }));
    const purgeStatus = purgeResult.pending
      ? 'pending'
      : purgeResult.cleared
        ? 'cleared'
        : 'not_needed';
    reply({
      ok: true,
      accountDeleted: true,
      recoveryPurge: {
        status: purgeStatus,
        cleared: purgeResult.cleared,
        pending: purgeResult.pending,
        reason: purgeResult.reason,
        ...(purgeResult.pending ? { message: bt('accounts.delete.recovery_purge_pending') } : {}),
      },
    });
    return 'replied';
  }

  if (command === 'account_reorder') {
    const ids = optStringArray(parsed.ids);
    if (!ids) {
      throw new Error(bt('main.request_invalid_format'));
    }
    const index = await ctx.accountsManager.reorderAccounts(ids);
    const identity = await ctx.resolveActiveIdentityForIpc();
    const hasLocalOAuthClient = ctx.hasLocalOAuthClientConfigured();
    const reordered = await Promise.all(
      index.accounts.map(async summary => {
        const saved = await ctx.accountsManager.getAccount(summary.id).catch(() => null);
        const targetAcc = saved ?? summary;
        const isActive = ctx.isIdentityActiveAccount(identity, targetAcc);
        return ctx.projectAccountForIpcNormalized(targetAcc, { isActive, hasLocalOAuthClient });
      })
    );
    reply({ ok: true, accounts: reordered });
    return 'replied';
  }

  if (command === 'account_switch') {
    const switchService = await ctx.getSwitchService();
    const targetId = String(parsed.id || '');
    let expectedIdentityPin: string | undefined;
    if (parsed.preflightToken !== undefined) {
      const token = String(parsed.preflightToken ?? '');
      if (typeof switchService.consumePreflightTokenForSwitch === 'function') {
        const verified = await switchService.consumePreflightTokenForSwitch(token, targetId);
        expectedIdentityPin = verified.identityPin;
      } else {
        await switchService.consumeAndVerifyPreflightToken(token, targetId);
      }
    }
    if (parsed.autoRefreshToken === true && targetId) {
      const existing = await ctx.accountsManager.getAccount(targetId);
      if (existing && !existing.disabled && !existing.validation_blocked && existing.token?.refresh_token) {
        const nowSec = Date.now() / 1000;
        if (
          !existing.token.access_token ||
          existing.token.access_token === 'pending_refresh' ||
          existing.token.expiry_timestamp <= nowSec + 60
        ) {
          await ctx.accountsManager.refreshQuota(targetId).catch(() => {});
        }
      }
    }
    await ctx.usageManager.captureCurrentActiveSessions().catch(() => {});
    const switchTarget = optString(parsed.target) || 'all';
    const result = expectedIdentityPin
      ? await switchService.switchAccount(targetId, switchTarget, { expectedIdentityPin })
      : await switchService.switchAccount(targetId, switchTarget);
    ctx.setCachedLocalAccountSnapshot?.(null);
    await ctx.syncActiveAccountToUsageManager(true).catch(() => {});
    ctx.usageManager.invalidateCache();
    reply({ ok: true, ...result });
    return 'replied';
  }

  if (command === 'account_recovery_clear') {
    if (parsed.confirm !== true) throw new Error(bt('main.recovery_clear_confirm'));
    const switchService = await ctx.getSwitchService();
    reply({ ok: true, ...(await switchService.clearRecovery(String(parsed.digest))) });
    return 'replied';
  }

  if (command === 'account_switch_rollback') {
    const switchService = await ctx.getSwitchService();
    const result = await switchService.rollback();
    ctx.setCachedLocalAccountSnapshot?.(null);
    await ctx.syncActiveAccountToUsageManager(true).catch(() => {});
    ctx.usageManager.invalidateCache();
    reply({ ok: true, ...result });
    return 'replied';
  }

  if (command === 'account_oauth_begin') {
    const accountLogin = await ctx.getAccountLogin();
    reply({ ok: true, ...(await accountLogin.begin()) });
    return 'replied';
  }

  if (command === 'account_oauth_status') {
    const accountLogin = await ctx.getAccountLogin();
    reply({ ok: true, ...accountLogin.status(String(parsed.id || '')) });
    return 'replied';
  }

  if (command === 'account_oauth_cancel') {
    const accountLogin = await ctx.getAccountLogin();
    reply({ ok: true, ...accountLogin.cancel(String(parsed.id || '')) });
    return 'replied';
  }

  if (command === 'account_add_token_start') {
    const refreshToken = String(parsed.refreshToken || '');
    const taskId = ctx.tasks.begin('account-add', bt('main.task.account_add_title'), async (signal, _progress, commit) => {
      signal.throwIfAborted();
      const acc = await ctx.accountsManager.addAccountWithRefreshToken(refreshToken, undefined, {
        signal,
        beforeCommit: commit,
      });
      return { ok: true, message: bt('main.task.account_add_done', { email: acc.email }) };
    });
    reply({ ok: true, taskId });
    return 'replied';
  }

  if (command === 'auto_switch_set') {
    const rawConfig = parsed.config ?? {};
    validateAccountPolicy(rawConfig);
    reply({
      ok: true,
      config: await ctx.accountsManager.setAutoSwitchConfig(rawConfig as Record<string, unknown>),
    });
    return 'replied';
  }

  if (command === 'auto_switch_best' || command === 'auto_switch_execute') {
    const wantsExecute = command === 'auto_switch_execute' || parsed.execute === true;
    const confirmed = parsed.confirmed === true;
    if (wantsExecute && !confirmed) throw new Error(bt('main.auto_switch.confirm_required'));
    const best = await ctx.recommendationPreview(parsed.config, false);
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
      return 'replied';
    }
    const hasLocalOAuthClient = ctx.hasLocalOAuthClientConfigured();
    const autoNowMs = Date.now();
    const projected = {
      currentAccount: ctx.projectAccountForIpcNormalized(best.currentAccount, {
        isActive: true,
        hasLocalOAuthClient,
        nowMs: autoNowMs,
      }),
      bestCandidate: ctx.projectAccountForIpcNormalized(best.bestCandidate, {
        isActive: false,
        hasLocalOAuthClient,
        nowMs: autoNowMs,
      }),
      shouldSwitch: best.shouldSwitch,
      reason: best.reason,
    };
    if (wantsExecute && best.shouldSwitch && best.bestCandidate) {
      const switchService = await ctx.getSwitchService();
      await ctx.usageManager.captureCurrentActiveSessions().catch(() => {});
      const result = await switchService.switchAccount(best.bestCandidate.id, 'all');
      ctx.setCachedLocalAccountSnapshot?.(null);
      await ctx.syncActiveAccountToUsageManager(true).catch(() => {});
      ctx.usageManager.invalidateCache();
      reply({
        ok: true,
        ...projected,
        account: projected.bestCandidate,
        executed: true,
        preview: false,
        switchResult: { switchedTo: result.switchedTo, message: result.message },
        message: best.reason,
      });
      return 'replied';
    }
    reply({
      ok: true,
      ...projected,
      account: projected.bestCandidate,
      executed: false,
      preview: true,
      message: best.reason,
      ...(wantsExecute ? { skipReason: bt('main.auto_switch.no_need') } : {}),
    });
    return 'replied';
  }

  if (command === 'quota_refresh_all') {
    const result = await ctx.accountsManager.refreshAllQuotas();
    for (const refreshed of result.accounts) {
      if (refreshed.quota?.models?.length) {
        registerObservedModelsFromSource(refreshed.quota.models, {
          sourceKind: refreshed.quota.source === 'live' ? 'account_live' : 'account_cloud',
          observedAt: refreshed.quota.last_updated ?? null,
        });
      }
    }
    const identity = await ctx.resolveActiveIdentityForIpc();
    const hasLocalOAuthClient = ctx.hasLocalOAuthClientConfigured();
    const allNowMs = Date.now();
    const remoteCandidates = ctx.toRemoteQuotaCandidates(ctx.controller.getRemoteSessionsSnapshot(allNowMs));
    let activeRefreshedAccount: Account | null = null;
    const accounts = result.accounts.map(account => {
      const isActive = ctx.isIdentityActiveAccount(identity, account);
      if (isActive) activeRefreshedAccount = account;
      const fused = fuseAccountQuotaAcrossEnvironments({
        email: account.email,
        savedQuota: account.quota,
        liveLocalQuota: isActive ? account.quota : null,
        remoteSessions: remoteCandidates,
        nowMs: allNowMs,
      });
      const fusedAccount: Account = { ...account, quota: fused.quota };
      return ctx.projectAccountForIpcNormalized(fusedAccount, {
        isActive,
        hasLocalOAuthClient,
        nowMs: allNowMs,
        quotaSourceEnvironmentId: fused.quotaSourceEnvironmentId,
        activeRemoteEnvIds: fused.activeRemoteEnvIds,
      });
    });
    syncLocalAccountSnapshotForActiveAccount(ctx, activeRefreshedAccount, allNowMs);
    reply({
      ok: result.failures.length === 0,
      accounts,
      failures: result.failures,
      skippedStandby: (result as { skippedStandby?: number }).skippedStandby ?? 0,
      partial:
        (result.failures.length > 0 || accounts.some((account) => optRecord(account?.refreshState)?.complete === false)) &&
        accounts.length > 0,
      staleAccounts: accounts.filter((account) => {
        const quota = optRecord(account?.quota);
        return Array.isArray(quota?.stale_groups) && quota.stale_groups.length > 0;
      }).length,
    });
    return 'replied';
  }

  return 'unhandled';
}
