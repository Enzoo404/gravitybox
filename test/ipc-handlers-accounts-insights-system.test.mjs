import assert from 'node:assert/strict';
import test from 'node:test';
import { computeAnnualReport } from '../dist/annual-report.js';
import { handleAccountsReadCommand } from '../dist/ipc/handlers/read-accounts.js';
import { handleInsightsReadCommand } from '../dist/ipc/handlers/read-insights.js';
import {
  cancelReleaseUpdateDownloadIfLoaded,
  handleSystemReadCommand,
  tryHandleSyncSystemCommand,
} from '../dist/ipc/handlers/read-system.js';
import { handleAccountsWriteCommand } from '../dist/ipc/handlers/write-accounts.js';
import { setRuntimeProxyConfig } from '../dist/proxy.js';
import { computeInsightsReport } from '../dist/usage-insights.js';

function makeAccount(id, email, overrides = {}) {
  return {
    id,
    email,
    name: `User ${id}`,
    disabled: false,
    validation_blocked: false,
    token: {
      access_token: 'tok-valid',
      refresh_token: 'ref-valid',
      expiry_timestamp: Math.floor(Date.now() / 1000) + 3600,
    },
    quota: {
      source: 'live',
      last_updated: Math.floor(Date.now() / 1000) - 30,
      models: [{ name: 'claude-sonnet-4-6', percentage: 80, reset_time: '' }],
      subscription_tier: 'PRO',
    },
    ...overrides,
  };
}

function makeInsightsReport() {
  const report = computeInsightsReport([], [], { nowMs: 1_780_000_000_000, locale: 'en', range: '90d' });
  report.cards.quota_value = {
    ...(report.cards.quota_value ?? {
      id: 'quota_value',
      available: true,
      headline: 'Quota',
      subtitle: 'Value',
      metrics: [],
    }),
    available: true,
    data: {
      ...(report.cards.quota_value?.data ?? {}),
      series: [{ series_id: 'ser-1', label: 'Pro Pool', points: [] }],
    },
  };
  return report;
}

function makeAnnualReport() {
  return computeAnnualReport([], { year: 2026, nowMs: 1_780_000_000_000, locale: 'en' });
}

function createFullMockCtx(overrides = {}) {
  const {
    switchService: switchOverrides,
    accountLogin: loginOverrides,
    accountsManager: accOverrides,
    controller: ctrlOverrides,
    usageManager: usageOverrides,
    tasks: tasksOverrides,
    ...restOverrides
  } = overrides;
  const calls = [];
  const acc1 = makeAccount('acc-1', 'alice@example.invalid');
  const acc2 = makeAccount('acc-2', 'bob@example.invalid');
  const accountsById = new Map([
    ['acc-1', acc1],
    ['acc-2', acc2],
  ]);

  const switchService = {
    recoveryInfo: async () => ({ available: false, pending: false, status: 'none' }),
    issuePreflightToken: async (targetId) => ({ token: `pf-${targetId}`, targetRevision: 'rev-1' }),
    guardAccountDeletion: async (id) => {
      calls.push(['guardAccountDeletion', id]);
    },
    preparePendingRecoveryPurge: async (info) => {
      calls.push(['preparePendingRecoveryPurge', info]);
    },
    purgeRecoveryForDeletedAccount: async () => ({ cleared: true, pending: false, reason: 'cleared' }),
    consumeAndVerifyPreflightToken: async (token, id) => {
      calls.push(['consumeAndVerifyPreflightToken', token, id]);
    },
    switchAccount: async (id, target) => {
      calls.push(['switchAccount', id, target]);
      return { switchedTo: id, message: 'switched' };
    },
    clearRecovery: async (digest) => ({ cleared: true, digest }),
    rollback: async () => ({ rolledBack: true }),
    ...(switchOverrides ?? {}),
  };

  const accountLogin = {
    begin: async () => ({ id: 'oauth-1', url: 'https://example.invalid/auth' }),
    status: (id) => ({ id, state: 'pending' }),
    cancel: (id) => ({ id, cancelled: true }),
    ...(loginOverrides ?? {}),
  };

  const accountsManager = {
    loadIndex: async () => ({
      current_account_id: 'acc-1',
      current_target_ide: 'antigravity',
      accounts: [
        { id: 'acc-1', email: acc1.email, name: acc1.name },
        { id: 'acc-2', email: acc2.email, name: acc2.name },
      ],
    }),
    listAccounts: async () => ({
      revision: 'acc-rev-1',
      active_account: acc1,
      accounts: [
        { id: 'acc-1', email: acc1.email, name: acc1.name },
        { id: 'acc-2', email: acc2.email, name: acc2.name },
      ],
    }),
    getAccount: async (id) => accountsById.get(id) ?? null,
    detectCurrentAntigravityEmail: async () => acc1.email,
    getAccountQuotaOverview: (acc) => ({
      fiveHourRemaining: 80,
      subscriptionTier: acc?.quota?.subscription_tier ?? 'PRO',
    }),
    refreshQuota: async (id) => accountsById.get(id || 'acc-1') ?? acc1,
    refreshAllQuotas: async () => ({
      accounts: [acc1, acc2],
      failures: [],
      skippedStandby: 1,
    }),
    syncRemoteObservedQuota: async () => {},
    getAutoSwitchConfig: async () => ({ enabled: false, thresholdPct: 20 }),
    setAutoSwitchConfig: async (cfg) => cfg,
    saveCurrentAccount: async () => acc1,
    importAccountsFromJson: async () => ({ imported: 1, updated: 0, skipped: 0, expiredWithoutRefreshConfig: 0 }),
    importAccountsFromLocalScan: async () => ({
      found: 1,
      displayPaths: ['/Users/demo/accounts.json'],
      scanToken: 'scan-tok-1',
      imported: 1,
      updated: 0,
      skipped: 0,
      expiredWithoutRefreshConfig: 0,
    }),
    exportAccountsBackup: async (p, _confirmed, ids) => ({ path: p, count: ids?.length ?? 2 }),
    upsertAccount: async (payload) => ({ ...acc1, ...payload }),
    renameAccount: async (id, name) => ({ ...(accountsById.get(id) ?? acc1), name }),
    deleteAccount: async (id) => {
      calls.push(['deleteAccount', id]);
    },
    reorderAccounts: async (ids) => ({
      accounts: ids.map((id) => ({ id, email: `${id}@example.invalid`, name: id })),
    }),
    addAccountWithRefreshToken: async () => acc2,
    ...(accOverrides ?? {}),
  };

  const controller = {
    snapshot: () => ({
      running: true,
      translationEnabled: false,
      focusedContextKey: 'local',
      remoteObservedVersion: 2,
      sshWindowsCount: 0,
      activeSshHosts: [],
    }),
    getRemoteSessionsSnapshot: () => [],
    getActiveSshWindowsSummary: () => ({ count: 0, hosts: [] }),
    getConnectedRemoteRpcTargets: () => [],
    hasRunningAgentTask: async () => ({ busy: false, checked: true, reason: '' }),
    coverageReport: async () => null,
    ...(ctrlOverrides ?? {}),
  };

  const usageManager = {
    cancelRead: () => true,
    setKnownAccounts: () => {},
    setCurrentAccountContext: () => {},
    getPricingRevision: () => 5,
    getUsageSummary: async () => ({
      generated_at: 1_780_000_000,
      available_environments: [{ id: 'local', kind: 'local' }],
      today: { totals: { request_count: 1, total_tokens: 100, estimated_usd: 0.01 }, by_model: [] },
    }),
    getActivePricingTable: () => ({}),
    getInsightsSummary: async () => makeInsightsReport(),
    getAnnualReport: async () => makeAnnualReport(),
    resolveInsightsSnapshot: (id) => (id === 'ins-snap-1' ? makeInsightsReport() : null),
    resolveAnnualSnapshot: (id) => (id === 'ann-snap-1' ? makeAnnualReport() : null),
    captureCurrentActiveSessions: async () => {},
    invalidateCache: () => {
      calls.push(['invalidateCache']);
    },
    ...(usageOverrides ?? {}),
  };

  const taskRunnerCalls = [];
  const tasks = {
    revision: 3,
    list: () => [{ id: 't1', state: 'completed' }],
    cancel: (id) => id === 't1',
    begin: (kind, title, fn) => {
      taskRunnerCalls.push({ kind, title, fn });
      return 'task-new-1';
    },
    ...(tasksOverrides ?? {}),
  };

  const ctx = {
    channel: 'stable',
    fixture: false,
    homeDir: '/Users/demo',
    appSupportDir: '/Users/demo/AppSupport',
    geminiDir: '/Users/demo/.gemini',
    target: { appPath: '/Applications/Antigravity.app', label: 'Antigravity', supportsAccountSwitch: true },
    ipcMetrics: { statusRequests: 0, taskPayloadReplies: 0 },
    store: { isLoaded: true, layerCounts: { builtin: 10, incremental: 2, personal: 1 } },
    environmentRegistry: {
      instanceId: 'env-inst-1',
      matchesStatusRevision: (since, inst) => since === 7 && inst === 'env-inst-1',
    },
    remoteSyncCoordinator: {
      triggerSync: () => {
        calls.push(['triggerSync']);
      },
    },
    accountsManager,
    controller,
    usageManager,
    tasks,
    getSwitchService: async () => switchService,
    getAccountLogin: async () => accountLogin,
    getCacheMaintenance: async () => ({
      scan: async (opts) => ({ ok: true, retentionDays: opts.retentionDays }),
      history: async () => [{ id: 'snap-1' }],
    }),
    probeLiveCached: async () => ({ email: acc1.email, name: acc1.name, quota: acc1.quota }),
    toRemoteQuotaCandidates: (sessions) => sessions,
    scheduleExpiredQuotaCorrection: () => {},
    projectAccountForIpcNormalized: (acc, opts) =>
      acc
        ? {
            id: acc.id,
            email: acc.email,
            subscription_tier: acc.quota?.subscription_tier ?? 'PRO',
            quota: acc.quota ?? null,
            quota_refresh_error: acc.quota_refresh_error ?? null,
            refreshState: acc.quota?.refresh_state ?? { complete: true },
            isActive: opts?.isActive ?? false,
          }
        : null,
    hasLocalOAuthClientConfigured: () => false,
    resolveActiveIdentityForIpc: async () => ({ email: acc1.email, id: acc1.id }),
    isIdentityActiveAccount: (identity, acc) => Boolean(identity?.email && acc?.email === identity.email),
    buildRemoteSessionsPayload: async () => [],
    buildUnifiedEnvironmentSnapshot: () => ({
      remoteSessions: [],
      environments: [{ id: 'local', kind: 'local' }],
      environmentsRevision: 7,
      remoteSyncRevision: 1,
      focusedEnvironmentId: 'local',
    }),
    onStatus: () => {
      calls.push(['onStatus']);
    },
    startQuotaRefreshTask: () => 'qtask-1',
    recommendationPreview: async () => ({
      currentAccount: acc1,
      bestCandidate: acc2,
      shouldSwitch: true,
      reason: 'Better quota available',
    }),
    syncAutoQuotaRefreshTimers: () => {},
    setCachedLocalAccountSnapshot: (snap) => {
      calls.push(['setCachedLocalAccountSnapshot', snap?.email ?? null]);
    },
    resolveInstalledChannels: () => ({ bothInstalled: false, channels: ['stable'] }),
    refreshRemoteSessionsSnapshot: async () => [],
    syncActiveOfficialModelsToUsageManager: async () => {},
    syncActiveAccountToUsageManager: async () => {
      calls.push(['syncActiveAccountToUsageManager']);
    },
    getAccountSyncedAt: () => 0,
    runBoundedRemoteSyncForDemand: async () => {
      calls.push(['runBoundedRemoteSyncForDemand']);
    },
    syncRemoteTargetStateAndMaybeTriggerSync: () => {
      calls.push(['syncRemoteTargetStateAndMaybeTriggerSync']);
    },
    ...restOverrides,
  };

  return { ctx, calls, taskRunnerCalls, acc1, acc2, accountsById };
}

async function runHandler(handler, command, parsed, ctx) {
  let replyPayload;
  const result = await handler(
    command,
    parsed,
    (payload) => {
      replyPayload = payload;
    },
    ctx,
  );
  return { result, replyPayload };
}

test('read-accounts handler covers account_list errors, preflight, remote refresh, quota_refresh standby/partial, and preview', async () => {
  const { ctx, calls, acc1 } = createFullMockCtx({
    accountsManager: {
      loadIndex: async () => ({
        current_account_id: 'acc-1',
        current_target_ide: 'antigravity',
        accounts: [
          { id: 'acc-1', email: 'alice@example.invalid', name: 'Alice' },
          { id: 'acc-bad', email: 'bad@example.invalid', name: 'Bad' },
          { id: 'acc-miss', email: 'miss@example.invalid', name: 'Miss' },
        ],
      }),
      getAccount: async (id) => {
        if (id === 'acc-bad') throw new Error('corrupt file');
        if (id === 'acc-miss') return null;
        return makeAccount('acc-1', 'alice@example.invalid');
      },
    },
    controller: {
      getConnectedRemoteRpcTargets: () => [{ environmentId: 'ssh:box' }],
      getRemoteSessionsSnapshot: () => [],
      getActiveSshWindowsSummary: () => ({ count: 1, hosts: ['prod'] }),
      hasRunningAgentTask: async () => ({ busy: true, checked: true, reason: 'generating' }),
      snapshot: () => ({ remoteObservedVersion: 4, focusedContextKey: 'local' }),
    },
    switchService: {
      recoveryInfo: async () => {
        throw new Error('corrupt journal');
      },
    },
  });

  // account_list: unreadable + missing + live match + recoveryInfo catch fallback
  const listRes = await runHandler(handleAccountsReadCommand, 'account_list', {}, ctx);
  assert.equal(listRes.result, true);
  assert.equal(listRes.replyPayload.ok, true);
  assert.equal(listRes.replyPayload.pendingSwitch, true);
  assert.equal(listRes.replyPayload.accounts.length, 3);
  assert.equal(listRes.replyPayload.accounts[0].id, 'acc-1');

  // account_get: found & not found
  const getOk = await runHandler(handleAccountsReadCommand, 'account_get', { id: 'acc-1' }, ctx);
  assert.equal(getOk.replyPayload.ok, true);
  const getMiss = await runHandler(handleAccountsReadCommand, 'account_get', { id: 'acc-miss' }, ctx);
  assert.equal(getMiss.replyPayload.ok, false);

  // account_switch_preflight (with targetId + error branch)
  const pf = await runHandler(handleAccountsReadCommand, 'account_switch_preflight', { id: 'acc-1' }, ctx);
  assert.equal(pf.replyPayload.ok, true);
  assert.equal(pf.replyPayload.preflightToken, 'pf-acc-1');
  const pfErr = await runHandler(
    handleAccountsReadCommand,
    'account_switch_preflight',
    {},
    {
      ...ctx,
      controller: {
        ...ctx.controller,
        getActiveSshWindowsSummary: () => {
          throw new Error('preflight boom');
        },
      },
    },
  );
  assert.equal(pfErr.replyPayload.ok, false);
  assert.equal(pfErr.replyPayload.state, 'unknown');

  // remote_quota_refresh & quota_refresh_start
  const rqr = await runHandler(handleAccountsReadCommand, 'remote_quota_refresh', { environmentId: 'ssh:box' }, ctx);
  assert.equal(rqr.replyPayload.ok, true);
  assert.ok(calls.some((c) => c[0] === 'triggerSync'));
  const qrs = await runHandler(handleAccountsReadCommand, 'quota_refresh_start', {}, ctx);
  assert.equal(qrs.replyPayload.taskId, 'qtask-1');

  // quota_refresh: remote SSH standby short-circuit (OS-independent callback coverage)
  const { ctx: sshStandbyCtx, acc2: standbyAcc } = createFullMockCtx({
    accountsManager: {
      syncRemoteObservedQuota: async (_id, quota) => ({ ...makeAccount('acc-2', 'bob@example.invalid'), quota }),
    },
    controller: {
      getRemoteSessionsSnapshot: () => [
        {
          environmentId: 'ssh:gpu-1',
          state: 'connected',
          email: 'bob@example.invalid',
          tier: 'PRO',
          quota: makeAccount('acc-2', 'bob@example.invalid').quota,
        },
      ],
    },
  });
  const qrRemoteStandby = await runHandler(
    handleAccountsReadCommand,
    'quota_refresh',
    { id: standbyAcc.id },
    sshStandbyCtx,
  );
  assert.equal(qrRemoteStandby.replyPayload.ok, true);

  // quota_refresh: partial success, standbyDeferred missing_oauth_client, and rethrown error
  const qrPartial = await runHandler(
    handleAccountsReadCommand,
    'quota_refresh',
    { id: 'acc-1' },
    {
      ...ctx,
      accountsManager: {
        ...ctx.accountsManager,
        refreshQuota: async () => ({ ...acc1, quota: { ...acc1.quota, refresh_state: { complete: false } } }),
      },
    },
  );
  assert.equal(qrPartial.replyPayload.ok, true);
  assert.equal(qrPartial.replyPayload.partial, true);

  const qrDeferred = await runHandler(
    handleAccountsReadCommand,
    'quota_refresh',
    { id: 'acc-1' },
    {
      ...ctx,
      accountsManager: {
        ...ctx.accountsManager,
        refreshQuota: async () => {
          throw Object.assign(new Error('standby oauth required'), { code: 'missing_oauth_client' });
        },
      },
    },
  );
  assert.equal(qrDeferred.replyPayload.standbyDeferred, true);

  await assert.rejects(() =>
    runHandler(
      handleAccountsReadCommand,
      'quota_refresh',
      { id: 'acc-1' },
      {
        ...ctx,
        accountsManager: {
          ...ctx.accountsManager,
          refreshQuota: async () => {
            throw new Error('hard failure');
          },
        },
      },
    ),
  );

  // account_recovery_info, auto_switch_get, auto_switch_best (preview + null + ignored execute:true)
  const { ctx: cleanCtx } = createFullMockCtx();
  assert.equal(
    (await runHandler(handleAccountsReadCommand, 'account_recovery_info', {}, cleanCtx)).replyPayload.ok,
    true,
  );
  assert.equal((await runHandler(handleAccountsReadCommand, 'auto_switch_get', {}, cleanCtx)).replyPayload.ok, true);
  const preview = await runHandler(handleAccountsReadCommand, 'auto_switch_best', {}, cleanCtx);
  assert.equal(preview.replyPayload.preview, true);
  assert.equal(preview.replyPayload.shouldSwitch, true);
  const nullPreview = await runHandler(
    handleAccountsReadCommand,
    'auto_switch_best',
    {},
    {
      ...cleanCtx,
      recommendationPreview: async () => null,
    },
  );
  assert.equal(nullPreview.replyPayload.bestCandidate, null);
  assert.equal(
    (await runHandler(handleAccountsReadCommand, 'auto_switch_best', { execute: true }, cleanCtx)).result,
    false,
  );
  assert.equal((await runHandler(handleAccountsReadCommand, 'unknown_cmd', {}, cleanCtx)).result, false);
});

test('read-insights handler covers parameter validation, abort guards, snapshots, and card/annual poster variants', async () => {
  const { ctx } = createFullMockCtx();

  // insights_summary validation errors + normal + force + aborted
  assert.match(
    (await runHandler(handleInsightsReadCommand, 'insights_summary', { force: 'yes' }, ctx)).replyPayload.error,
    /INVALID_FORCE_FLAG/,
  );
  assert.match(
    (await runHandler(handleInsightsReadCommand, 'insights_summary', { range: '7d' }, ctx)).replyPayload.error,
    /INVALID_INSIGHTS_RANGE/,
  );
  assert.match(
    (await runHandler(handleInsightsReadCommand, 'insights_summary', { range: 90 }, ctx)).replyPayload.error,
    /INVALID_INSIGHTS_RANGE/,
  );
  assert.match(
    (await runHandler(handleInsightsReadCommand, 'insights_summary', { accountId: ' ' }, ctx)).replyPayload.error,
    /INVALID_ACCOUNTID/,
  );
  assert.match(
    (await runHandler(handleInsightsReadCommand, 'insights_summary', { environmentId: 123 }, ctx)).replyPayload.error,
    /INVALID_ENVIRONMENTID/,
  );

  const insNormal = await runHandler(
    handleInsightsReadCommand,
    'insights_summary',
    { range: '30d', locale: 'en' },
    {
      ...ctx,
      getAccountSyncedAt: () => 123,
    },
  );
  assert.equal(insNormal.replyPayload.ok, true);

  const ac = new AbortController();
  ac.abort();
  const insAbort = await runHandler(
    handleInsightsReadCommand,
    'insights_summary',
    { force: true },
    { ...ctx, signal: ac.signal },
  );
  assert.equal(insAbort.replyPayload.error, 'aborted');

  // annual_report validation + rolling_365 / all_time / string year / number year + force abort
  assert.match(
    (await runHandler(handleInsightsReadCommand, 'annual_report', { force: 1 }, ctx)).replyPayload.error,
    /INVALID_FORCE_FLAG/,
  );
  assert.match(
    (await runHandler(handleInsightsReadCommand, 'annual_report', { year: 1999 }, ctx)).replyPayload.error,
    /INVALID_ANNUAL_PERIOD/,
  );
  assert.match(
    (await runHandler(handleInsightsReadCommand, 'annual_report', { year: 'abc' }, ctx)).replyPayload.error,
    /INVALID_ANNUAL_PERIOD/,
  );
  assert.match(
    (await runHandler(handleInsightsReadCommand, 'annual_report', { accountId: 'a\u0000b' }, ctx)).replyPayload.error,
    /INVALID_ACCOUNTID/,
  );
  assert.equal(
    (await runHandler(handleInsightsReadCommand, 'annual_report', { year: 'rolling_365' }, ctx)).replyPayload.ok,
    true,
  );
  assert.equal(
    (await runHandler(handleInsightsReadCommand, 'annual_report', { year: 'all_time' }, ctx)).replyPayload.ok,
    true,
  );
  assert.equal(
    (await runHandler(handleInsightsReadCommand, 'annual_report', { year: '2026' }, ctx)).replyPayload.ok,
    true,
  );
  assert.equal(
    (
      await runHandler(
        handleInsightsReadCommand,
        'annual_report',
        { year: 2026 },
        { ...ctx, getAccountSyncedAt: () => 10 },
      )
    ).replyPayload.ok,
    true,
  );
  assert.equal(
    (await runHandler(handleInsightsReadCommand, 'annual_report', { force: true }, { ...ctx, signal: ac.signal }))
      .replyPayload.error,
    'aborted',
  );

  // insights_poster_svg validation & rendering branches
  assert.match(
    (await runHandler(handleInsightsReadCommand, 'insights_poster_svg', { snapshotId: 12 }, ctx)).replyPayload.error,
    /INVALID_SNAPSHOT_ID/,
  );
  assert.match(
    (await runHandler(handleInsightsReadCommand, 'insights_poster_svg', { snapshotId: ' ' }, ctx)).replyPayload.error,
    /INVALID_SNAPSHOT_ID/,
  );
  assert.match(
    (await runHandler(handleInsightsReadCommand, 'insights_poster_svg', { kind: 'bad' }, ctx)).replyPayload.error,
    /INVALID_POSTER_KIND/,
  );
  assert.match(
    (await runHandler(handleInsightsReadCommand, 'insights_poster_svg', { hideEquivalentCost: 'no' }, ctx)).replyPayload
      .error,
    /INVALID_HIDE_EQUIVALENT_COST/,
  );
  assert.match(
    (await runHandler(handleInsightsReadCommand, 'insights_poster_svg', { nickname: 123 }, ctx)).replyPayload.error,
    /INVALID_NICKNAME/,
  );
  assert.match(
    (await runHandler(handleInsightsReadCommand, 'insights_poster_svg', { nickname: 'x'.repeat(129) }, ctx)).replyPayload
      .error,
    /INVALID_NICKNAME/,
  );
  // Pre-aborted and mid-flight aborted poster generation (card & annual)
  assert.equal(
    (await runHandler(handleInsightsReadCommand, 'insights_poster_svg', { kind: 'card' }, { ...ctx, signal: ac.signal }))
      .replyPayload.error,
    'aborted',
  );
  {
    const midAc = new AbortController();
    const midCtx = {
      ...ctx,
      signal: midAc.signal,
      usageManager: {
        ...ctx.usageManager,
        getInsightsSummary: async (opts) => {
          midAc.abort();
          return ctx.usageManager.getInsightsSummary(opts);
        },
      },
    };
    assert.equal(
      (await runHandler(handleInsightsReadCommand, 'insights_poster_svg', { kind: 'card' }, midCtx)).replyPayload.error,
      'aborted',
    );
  }
  assert.equal(
    (
      await runHandler(
        handleInsightsReadCommand,
        'insights_poster_svg',
        { kind: 'annual_slide', year: 2026 },
        { ...ctx, signal: ac.signal },
      )
    ).replyPayload.error,
    'aborted',
  );
  {
    const midAc = new AbortController();
    const midCtx = {
      ...ctx,
      signal: midAc.signal,
      usageManager: {
        ...ctx.usageManager,
        getAnnualReport: async (opts) => {
          midAc.abort();
          return ctx.usageManager.getAnnualReport(opts);
        },
      },
    };
    assert.equal(
      (
        await runHandler(
          handleInsightsReadCommand,
          'insights_poster_svg',
          { kind: 'annual_slide', year: 2026 },
          midCtx,
        )
      ).replyPayload.error,
      'aborted',
    );
  }
  assert.match(
    (await runHandler(handleInsightsReadCommand, 'insights_poster_svg', { kind: 'card', cardId: 'bad' }, ctx))
      .replyPayload.error,
    /INVALID_CARD_ID/,
  );
  assert.match(
    (await runHandler(handleInsightsReadCommand, 'insights_poster_svg', { kind: 'card', seriesId: 1 }, ctx))
      .replyPayload.error,
    /INVALID_SERIES_ID/,
  );
  assert.match(
    (await runHandler(handleInsightsReadCommand, 'insights_poster_svg', { kind: 'card', seriesId: ' ' }, ctx))
      .replyPayload.error,
    /INVALID_SERIES_ID/,
  );
  assert.match(
    (await runHandler(handleInsightsReadCommand, 'insights_poster_svg', { kind: 'card', subMode: -1 }, ctx))
      .replyPayload.error,
    /INVALID_SUB_MODE/,
  );

  // Card snapshot expired + quota_value series/subMode validation + valid card render
  const cardExpired = await runHandler(
    handleInsightsReadCommand,
    'insights_poster_svg',
    { kind: 'card', snapshotId: 'missing' },
    ctx,
  );
  assert.equal(cardExpired.replyPayload.errorCode, 'snapshot_expired');
  const badSeries = await runHandler(
    handleInsightsReadCommand,
    'insights_poster_svg',
    { kind: 'card', cardId: 'quota_value', snapshotId: 'ins-snap-1', seriesId: 'nonexistent' },
    ctx,
  );
  assert.match(badSeries.replyPayload.error, /INVALID_SERIES_ID/);
  const badSub = await runHandler(
    handleInsightsReadCommand,
    'insights_poster_svg',
    { kind: 'card', cardId: 'quota_value', snapshotId: 'ins-snap-1', subMode: 5 },
    ctx,
  );
  assert.match(badSub.replyPayload.error, /INVALID_SUB_MODE/);
  const cardOk = await runHandler(
    handleInsightsReadCommand,
    'insights_poster_svg',
    { kind: 'card', cardId: 'dev_profile', theme: 'light', showQrCode: false, nickname: 'demo' },
    ctx,
  );
  assert.equal(cardOk.replyPayload.ok, true);
  assert.ok(String(cardOk.replyPayload.svg).includes('<svg'));

  // Annual posters: expired snapshot, invalid slideId, annual_slide, annual_summary, annual_long, annual_pages
  const annExpired = await runHandler(
    handleInsightsReadCommand,
    'insights_poster_svg',
    { kind: 'annual_slide', snapshotId: 'missing' },
    ctx,
  );
  assert.equal(annExpired.replyPayload.errorCode, 'snapshot_expired');
  const badSlide = await runHandler(
    handleInsightsReadCommand,
    'insights_poster_svg',
    { kind: 'annual_slide', snapshotId: 'ann-snap-1', slideId: 'bad' },
    ctx,
  );
  assert.match(badSlide.replyPayload.error, /INVALID_SLIDE_ID/);

  for (const [kind, aspect] of [
    ['annual_slide', '3:4'],
    ['annual_summary', '4:5'],
    ['annual_long', '9:16'],
    ['annual_pages', undefined],
  ]) {
    const res = await runHandler(
      handleInsightsReadCommand,
      'insights_poster_svg',
      {
        kind,
        snapshotId: kind === 'annual_slide' ? 'ann-snap-1' : undefined,
        year: 2026,
        aspect,
        hideProgressDots: true,
        hideEquivalentCost: true,
      },
      ctx,
    );
    assert.equal(res.replyPayload.ok, true, `kind=${kind} should succeed`);
  }

  assert.equal((await runHandler(handleInsightsReadCommand, 'unknown', {}, ctx)).result, false);
});

test('read-system handler covers sync commands, status branches/304 ETag, dashboard_summary, downloader, proxy_get, and maintenance', async (t) => {
  t.after(() => setRuntimeProxyConfig({ mode: 'off', manualUrl: '' }));
  const { ctx, acc1 } = createFullMockCtx();

  // Sync commands
  const syncChannelOk = await runHandler(
    tryHandleSyncSystemCommand,
    'set_application_channel',
    { channel: 'stable' },
    ctx,
  );
  assert.equal(syncChannelOk.replyPayload.ok, true);
  const syncChannelErr = await runHandler(
    tryHandleSyncSystemCommand,
    'set_application_channel',
    { channel: 'insiders' },
    ctx,
  );
  assert.equal(syncChannelErr.replyPayload.ok, false);
  assert.equal((await runHandler(tryHandleSyncSystemCommand, 'usage_cancel', {}, ctx)).replyPayload.cancelled, true);
  assert.equal((await runHandler(tryHandleSyncSystemCommand, 'ping', {}, ctx)).replyPayload.pid, process.pid);
  assert.equal((await runHandler(tryHandleSyncSystemCommand, 'task_list', {}, ctx)).replyPayload.tasks.length, 1);
  assert.equal((await runHandler(tryHandleSyncSystemCommand, 'task_cancel', { id: 't1' }, ctx)).replyPayload.ok, true);
  assert.equal(
    (await runHandler(tryHandleSyncSystemCommand, 'task_cancel', { id: 'none' }, ctx)).replyPayload.ok,
    false,
  );
  assert.equal((await runHandler(tryHandleSyncSystemCommand, 'other', {}, ctx)).result, false);

  // status: matched saved account -> then 304 notModified via ETag + omitEnvironments
  const st1 = await runHandler(
    handleSystemReadCommand,
    'status',
    { includeTasks: false, environmentsSince: 7, environmentsInstanceIdSince: 'env-inst-1' },
    ctx,
  );
  assert.equal(st1.replyPayload.ok, true);
  assert.equal(st1.replyPayload.status.activeAccountEmail, acc1.email);
  assert.equal(st1.replyPayload.status.environments, undefined);
  const st304 = await runHandler(
    handleSystemReadCommand,
    'status',
    {
      statusEtagSince: st1.replyPayload.statusEtag,
      tasksSince: 3,
      environmentsSince: 7,
      environmentsInstanceIdSince: 'env-inst-1',
    },
    ctx,
  );
  assert.equal(st304.replyPayload.notModified, true);

  // status: unsaved live account
  const stUnsaved = await runHandler(
    handleSystemReadCommand,
    'status',
    {},
    {
      ...ctx,
      probeLiveCached: async () => ({ email: 'unsaved@example.invalid', name: 'Unsaved', quota: acc1.quota }),
    },
  );
  assert.equal(stUnsaved.replyPayload.status.activeAccountEmail, 'unsaved@example.invalid');

  // status: no live detected -> fallback to listRes.active_account, then null active_account
  const stFallback = await runHandler(
    handleSystemReadCommand,
    'status',
    {},
    {
      ...ctx,
      probeLiveCached: async () => null,
      accountsManager: { ...ctx.accountsManager, detectCurrentAntigravityEmail: async () => null },
    },
  );
  assert.equal(stFallback.replyPayload.status.activeAccountEmail, acc1.email);

  const stEmpty = await runHandler(
    handleSystemReadCommand,
    'status',
    {},
    {
      ...ctx,
      probeLiveCached: async () => null,
      accountsManager: {
        ...ctx.accountsManager,
        detectCurrentAntigravityEmail: async () => null,
        listAccounts: async () => ({ revision: 'r0', active_account: null, accounts: [] }),
      },
    },
  );
  assert.equal(stEmpty.replyPayload.status.activeAccountEmail, '');

  // status: includeAccounts === false
  const stNoAcc = await runHandler(handleSystemReadCommand, 'status', { includeAccounts: false }, ctx);
  assert.equal(stNoAcc.replyPayload.status.activeAccountEmail, undefined);

  // dashboard_summary
  const dash = await runHandler(
    handleSystemReadCommand,
    'dashboard_summary',
    {},
    {
      ...ctx,
      controller: { ...ctx.controller, snapshot: () => ({ hudEnabled: true, focusedContextKey: 'local' }) },
    },
  );
  assert.equal(dash.replyPayload.ok, true);
  assert.equal(dash.replyPayload.dictionary, undefined);

  // downloader status/cancel + cancelReleaseUpdateDownloadIfLoaded
  assert.equal(
    (await runHandler(handleSystemReadCommand, 'release_update_download_status', {}, ctx)).replyPayload.ok,
    true,
  );
  assert.equal(
    typeof (await runHandler(handleSystemReadCommand, 'release_update_download_cancel', {}, ctx)).replyPayload.ok,
    'boolean',
  );
  await cancelReleaseUpdateDownloadIfLoaded();

  // proxy_get with embedded credentials redacted
  setRuntimeProxyConfig({ mode: 'manual', manualUrl: 'http://alice:secret@example.invalid:8080' });
  const pg = await runHandler(handleSystemReadCommand, 'proxy_get', {}, ctx);
  assert.equal(pg.replyPayload.proxy.manualUrl, 'http://alice:[REDACTED]@example.invalid:8080');
  assert.equal(pg.replyPayload.proxy.hasCredentials, true);

  // maintenance_scan & maintenance_history & unknown
  assert.equal(
    (await runHandler(handleSystemReadCommand, 'maintenance_scan', { retentionDays: 7 }, ctx)).replyPayload
      .retentionDays,
    7,
  );
  assert.equal(
    (await runHandler(handleSystemReadCommand, 'maintenance_history', {}, ctx)).replyPayload.snapshots.length,
    1,
  );
  assert.equal((await runHandler(handleSystemReadCommand, 'unknown', {}, ctx)).result, false);
});

test('write-accounts handler covers CRUD, delete purge states, reorder, switch, rollback, oauth, auto_switch, and quota_refresh_all', async () => {
  const { ctx, calls, taskRunnerCalls, acc1, acc2 } = createFullMockCtx();

  assert.equal((await runHandler(handleAccountsWriteCommand, 'account_save_current', {}, ctx)).replyPayload.ok, true);
  assert.equal(
    (await runHandler(handleAccountsWriteCommand, 'account_import_json', { paths: ['/Users/demo/a.json'] }, ctx))
      .replyPayload.imported,
    1,
  );
  assert.equal(
    (await runHandler(handleAccountsWriteCommand, 'account_import_local_scan', { dryRun: true }, ctx)).replyPayload
      .scanToken,
    'scan-tok-1',
  );
  assert.equal(
    (
      await runHandler(
        handleAccountsWriteCommand,
        'account_import_local_scan',
        { dryRun: false, scanToken: 'scan-tok-1' },
        ctx,
      )
    ).replyPayload.imported,
    1,
  );

  await assert.rejects(() =>
    runHandler(handleAccountsWriteCommand, 'account_export_backup', { accountIds: [123] }, ctx),
  );
  assert.equal(
    (
      await runHandler(
        handleAccountsWriteCommand,
        'account_export_backup',
        { path: '/Users/demo/out.json', confirmed: true, accountIds: ['acc-1'] },
        ctx,
      )
    ).replyPayload.count,
    1,
  );

  assert.equal(
    (await runHandler(handleAccountsWriteCommand, 'account_upsert', { data: { email: 'alice@example.invalid' } }, ctx))
      .replyPayload.ok,
    true,
  );
  assert.equal(
    (
      await runHandler(
        handleAccountsWriteCommand,
        'account_upsert',
        { email: 'alice@example.invalid', name: 'Flat' },
        ctx,
      )
    ).replyPayload.ok,
    true,
  );

  await assert.rejects(() => runHandler(handleAccountsWriteCommand, 'account_rename', { id: 'acc-1', name: 123 }, ctx));
  assert.equal(
    (await runHandler(handleAccountsWriteCommand, 'account_rename', { id: 'acc-1', name: 'Alice2' }, ctx)).replyPayload
      .ok,
    true,
  );

  // account_delete: invalid id, cleared, not_needed, pending (via catch fallback)
  await assert.rejects(() => runHandler(handleAccountsWriteCommand, 'account_delete', { id: 123 }, ctx));
  await assert.rejects(() => runHandler(handleAccountsWriteCommand, 'account_delete', { id: '  ' }, ctx));
  const delCleared = await runHandler(handleAccountsWriteCommand, 'account_delete', { id: 'acc-1' }, ctx);
  assert.equal(delCleared.replyPayload.recoveryPurge.status, 'cleared');

  const delPending = await runHandler(
    handleAccountsWriteCommand,
    'account_delete',
    { id: 'acc-2' },
    {
      ...ctx,
      accountsManager: { ...ctx.accountsManager, getAccount: async () => null },
      getSwitchService: async () => ({
        ...(await ctx.getSwitchService()),
        purgeRecoveryForDeletedAccount: async () => {
          throw new Error('disk full');
        },
      }),
    },
  );
  assert.equal(delPending.replyPayload.recoveryPurge.status, 'pending');

  const delNotNeeded = await runHandler(
    handleAccountsWriteCommand,
    'account_delete',
    { id: 'acc-1' },
    {
      ...ctx,
      getSwitchService: async () => ({
        ...(await ctx.getSwitchService()),
        purgeRecoveryForDeletedAccount: async () => ({ cleared: false, pending: false, reason: 'none' }),
      }),
    },
  );
  assert.equal(delNotNeeded.replyPayload.recoveryPurge.status, 'not_needed');

  // account_reorder
  await assert.rejects(() => runHandler(handleAccountsWriteCommand, 'account_reorder', { ids: 'bad' }, ctx));
  assert.equal(
    (await runHandler(handleAccountsWriteCommand, 'account_reorder', { ids: ['acc-2', 'acc-1'] }, ctx)).replyPayload
      .accounts.length,
    2,
  );

  // account_switch with preflightToken + autoRefreshToken on expiring token
  const expiringAcc = makeAccount('acc-2', 'bob@example.invalid', {
    token: { access_token: 'pending_refresh', refresh_token: 'ref-2', expiry_timestamp: 1 },
  });
  const swRes = await runHandler(
    handleAccountsWriteCommand,
    'account_switch',
    { id: 'acc-2', preflightToken: 'pf-1', autoRefreshToken: true, target: 'all' },
    { ...ctx, accountsManager: { ...ctx.accountsManager, getAccount: async () => expiringAcc } },
  );
  assert.equal(swRes.replyPayload.switchedTo, 'acc-2');
  assert.ok(calls.some((c) => c[0] === 'consumeAndVerifyPreflightToken'));

  // account_switch with consumePreflightTokenForSwitch passes expectedIdentityPin into switchAccount
  const pinnedCalls = [];
  const baseSwitchService = await ctx.getSwitchService();
  const swPinnedRes = await runHandler(
    handleAccountsWriteCommand,
    'account_switch',
    { id: 'acc-2', preflightToken: 'pf-pin', target: 'all' },
    {
      ...ctx,
      getSwitchService: async () => ({
        ...baseSwitchService,
        consumePreflightTokenForSwitch: async (token, id) => {
          pinnedCalls.push(['consumePreflightTokenForSwitch', token, id]);
          return { identityPin: 'pin-abc' };
        },
        switchAccount: async (id, target, opts) => {
          pinnedCalls.push(['switchAccount', id, target, opts]);
          return { switchedTo: id, target };
        },
      }),
    },
  );
  assert.equal(swPinnedRes.replyPayload.switchedTo, 'acc-2');
  assert.deepEqual(pinnedCalls, [
    ['consumePreflightTokenForSwitch', 'pf-pin', 'acc-2'],
    ['switchAccount', 'acc-2', 'all', { expectedIdentityPin: 'pin-abc' }],
  ]);

  // recovery clear & rollback
  await assert.rejects(() => runHandler(handleAccountsWriteCommand, 'account_recovery_clear', { digest: 'd1' }, ctx));
  assert.equal(
    (await runHandler(handleAccountsWriteCommand, 'account_recovery_clear', { confirm: true, digest: 'd1' }, ctx))
      .replyPayload.cleared,
    true,
  );
  assert.equal(
    (await runHandler(handleAccountsWriteCommand, 'account_switch_rollback', {}, ctx)).replyPayload.rolledBack,
    true,
  );

  // OAuth begin/status/cancel + account_add_token_start
  assert.equal(
    (await runHandler(handleAccountsWriteCommand, 'account_oauth_begin', {}, ctx)).replyPayload.id,
    'oauth-1',
  );
  assert.equal(
    (await runHandler(handleAccountsWriteCommand, 'account_oauth_status', { id: 'oauth-1' }, ctx)).replyPayload.state,
    'pending',
  );
  assert.equal(
    (await runHandler(handleAccountsWriteCommand, 'account_oauth_cancel', { id: 'oauth-1' }, ctx)).replyPayload
      .cancelled,
    true,
  );
  const addStart = await runHandler(
    handleAccountsWriteCommand,
    'account_add_token_start',
    { refreshToken: 'ref-xyz' },
    ctx,
  );
  assert.equal(addStart.replyPayload.taskId, 'task-new-1');
  const taskOut = await taskRunnerCalls[0].fn(
    new AbortController().signal,
    () => {},
    () => {},
  );
  assert.equal(taskOut.ok, true);

  // auto_switch_set + auto_switch_execute / auto_switch_best
  assert.equal(
    (await runHandler(handleAccountsWriteCommand, 'auto_switch_set', { config: { enabled: false } }, ctx)).replyPayload
      .ok,
    true,
  );
  await assert.rejects(() => runHandler(handleAccountsWriteCommand, 'auto_switch_execute', { confirmed: false }, ctx));
  assert.equal(
    (
      await runHandler(
        handleAccountsWriteCommand,
        'auto_switch_execute',
        { confirmed: true },
        { ...ctx, recommendationPreview: async () => null },
      )
    ).replyPayload.bestCandidate,
    null,
  );
  const execOk = await runHandler(handleAccountsWriteCommand, 'auto_switch_execute', { confirmed: true }, ctx);
  assert.equal(execOk.replyPayload.executed, true);
  const execNoNeed = await runHandler(
    handleAccountsWriteCommand,
    'auto_switch_execute',
    { confirmed: true },
    {
      ...ctx,
      recommendationPreview: async () => ({
        currentAccount: acc1,
        bestCandidate: null,
        shouldSwitch: false,
        reason: 'already best',
      }),
    },
  );
  assert.equal(execNoNeed.replyPayload.executed, false);
  assert.ok(execNoNeed.replyPayload.skipReason);

  // quota_refresh_all (partial + stale_groups)
  const qra = await runHandler(
    handleAccountsWriteCommand,
    'quota_refresh_all',
    {},
    {
      ...ctx,
      accountsManager: {
        ...ctx.accountsManager,
        refreshAllQuotas: async () => ({
          accounts: [
            { ...acc1, quota: { ...acc1.quota, stale_groups: ['claude'] } },
            { ...acc2, quota: { ...acc2.quota, source: 'cloud', refresh_state: { complete: false } } },
          ],
          failures: [{ id: 'acc-3', error: 'timeout' }],
          skippedStandby: 1,
        }),
      },
    },
  );
  assert.equal(qra.replyPayload.ok, false);
  assert.equal(qra.replyPayload.partial, true);
  assert.equal(qra.replyPayload.staleAccounts, 1);

  assert.equal((await runHandler(handleAccountsWriteCommand, 'unknown', {}, ctx)).result, 'unhandled');
});
