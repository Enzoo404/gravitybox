import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { AccountsManager } from '../dist/accounts.js';
import { Controller } from '../dist/controller.js';
import { CdpHudBridge } from '../dist/hud/hud-bridge.js';
import { EnvironmentRegistry } from '../dist/ipc-projections.js';
import { isManualOnlyQuotaRefreshConfiguredFor } from '../dist/main.js';
import { isStrictSubagentSummary, SshRemoteRpcClient } from '../dist/ssh-remote-rpc.js';
import { UsageStatsManager } from '../dist/usage.js';
import { aggregateLedger, ledgerEventPage } from '../dist/usage-aggregate.js';
import { UsageLedger } from '../dist/usage-ledger.js';
import { parseCssColor } from '../runtime/hud-instance.js';

const execFileAsync = promisify(execFile);

const LIFO_AFTER_STACKS = new WeakMap();

function ensureLifoAfter(t) {
  let stack = LIFO_AFTER_STACKS.get(t);
  if (stack) return stack;
  stack = [];
  LIFO_AFTER_STACKS.set(t, stack);
  const origAfter = t.after.bind(t);
  origAfter(async () => {
    let firstErr;
    while (stack.length > 0) {
      const fn = stack.pop();
      try {
        await fn();
      } catch (err) {
        if (!firstErr) firstErr = err;
      }
    }
    if (firstErr) throw firstErr;
  });
  t.after = (fn, options) => {
    if (typeof fn === 'function' && options === undefined) {
      stack.push(fn);
      return;
    }
    return origAfter(fn, options);
  };
  return stack;
}

async function createSandbox(t, prefix = 'gb-ssh-hud-iso-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const stack = ensureLifoAfter(t);
  stack.push(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  });
  return dir;
}

test('P1-5: 慢 SSH 远端绝不拖慢本机 HUD 独立轮询节奏，且分栏卸载后零唤醒、重附着恢复', async () => {
  const bridge = new CdpHudBridge({ pollIntervalMs: 80 });
  const localPolls = [];
  const remotePolls = [];
  const origRefresh = bridge.refreshPaneMetrics.bind(bridge);
  bridge.refreshPaneMetrics = async (paneKey) => {
    if (paneKey.startsWith('local-win::')) {
      localPolls.push(Date.now());
      await new Promise((r) => setTimeout(r, 5));
      return;
    }
    if (paneKey.startsWith('remote-win::')) {
      remotePolls.push(Date.now());
      await new Promise((r) => setTimeout(r, 950));
      return;
    }
    return origRefresh(paneKey, false);
  };

  try {
    const mockCdp = { send: async () => ({}), evaluate: async () => true };
    await bridge.attachToTarget('local-win', mockCdp, () => 1, 'GRAVITYBOX-hud-v1', { sourceKind: 'local' });
    await bridge.attachToTarget('remote-win', mockCdp, () => 1, 'GRAVITYBOX-hud-v1', {
      sourceKind: 'remote',
      remoteKey: 'rk-slow',
      hostLabel: 'slow-ssh',
    });

    bridge.handleRawBindingPayload(
      'local-win',
      JSON.stringify({
        type: 'SESSION_ATTACHED',
        cascadeId: 'c-local',
        paneSlotId: 's-local',
        conversationId: 'conv-local',
        sessionRevision: 1,
        isStreaming: true,
      }),
    );
    bridge.handleRawBindingPayload(
      'remote-win',
      JSON.stringify({
        type: 'SESSION_ATTACHED',
        cascadeId: 'c-remote',
        paneSlotId: 's-remote',
        conversationId: 'conv-remote',
        sessionRevision: 1,
        isStreaming: true,
      }),
    );

    // 主动先触发一次远端进入慢 in-flight（耗时 950ms）
    const slowSeed = bridge.pollActiveSessions(true);
    const beforeLocal = localPolls.length;
    const beforeRemote = remotePolls.length;
    await new Promise((r) => setTimeout(r, 520));
    const localCountDuringSlowRemote = localPolls.length - beforeLocal;
    const remoteDeltaDuringSlowRemote = remotePolls.length - beforeRemote;

    assert.ok(
      localCountDuringSlowRemote >= 3,
      `慢远端耗时 950ms 期间，本机活跃轮询应持续独立推进（实测仅 ${localCountDuringSlowRemote} 次）`,
    );
    assert.equal(remoteDeltaDuringSlowRemote, 0, '慢远端在途期间只应限制自身不重入');

    // 卸载全部分栏后必须停表
    bridge.handleRawBindingPayload(
      'local-win',
      JSON.stringify({
        type: 'SESSION_DETACHED',
        cascadeId: 'c-local',
        paneSlotId: 's-local',
        conversationId: 'conv-local',
        sessionRevision: 1,
      }),
    );
    bridge.handleRawBindingPayload(
      'remote-win',
      JSON.stringify({
        type: 'SESSION_DETACHED',
        cascadeId: 'c-remote',
        paneSlotId: 's-remote',
        conversationId: 'conv-remote',
        sessionRevision: 1,
      }),
    );
    await slowSeed;
    assert.equal(bridge.isPollTimerScheduled(), false, '分栏全部卸载后定时器必须彻底停止');

    // 重新附着后恢复按需调度
    bridge.handleRawBindingPayload(
      'local-win',
      JSON.stringify({
        type: 'SESSION_ATTACHED',
        cascadeId: 'c-local',
        paneSlotId: 's-local',
        conversationId: 'conv-local-2',
        sessionRevision: 2,
        isStreaming: true,
      }),
    );
    assert.equal(bridge.isPollTimerScheduled(), true, '重新附着后应恢复按需轮询');
  } finally {
    bridge.dispose();
  }
});

test('P2-1: EnvironmentRegistry 签名覆盖独立配额池与模型余量变化，且忽略易变倒计时文本', () => {
  const registry = new EnvironmentRegistry();
  const baseInput = (poolRemaining, modelPct, countdownText) => ({
    nowMs: 1_750_000_000_000,
    localWindowCount: 1,
    localFocusedAt: 1_750_000_000_000,
    focusedEnvironmentId: 'local',
    remoteSessions: [],
    remoteSyncRevision: 1,
    localAccount: {
      email: 'user@example.invalid',
      name: 'User',
      tier: 'PRO',
      observedAtSec: 1_750_000_000,
      quota: {
        last_updated: 1_750_000_000,
        models: [
          {
            id: 'argon-pool-model',
            name: 'Argon Model',
            percentage: modelPct,
            reset_time: '2026-12-01T12:00:00Z',
            reset_countdown: countdownText,
          },
        ],
      },
    },
    getQuotaOverview: () => ({
      subscriptionTier: 'PRO',
      lastUpdated: 1_750_000_000,
      fiveHourRemaining: 80,
      weeklyRemaining: 75,
      resetTime: 1_750_018_000,
      resetCountdown: countdownText,
      staleGroups: [],
      isStale: false,
      models: [
        {
          id: 'argon-pool-model',
          name: 'Argon Model',
          percentage: modelPct,
          reset_time: '2026-12-01T12:00:00Z',
          reset_countdown: countdownText,
        },
      ],
      familyWindows: null,
      argonStatus: {
        enabled: true,
        remaining: poolRemaining,
        resetTime: '2026-12-01T12:00:00Z',
        resetCountdown: countdownText,
      },
      carbonStatus: null,
      standaloneModels: [
        {
          id: 'argon-pool-model',
          remaining: poolRemaining,
          resetTime: '2026-12-01T12:00:00Z',
          resetCountdown: countdownText,
        },
      ],
      projectedQuotaGroups: [],
      refreshState: { complete: true },
      quotaWarnings: [],
      quotaWarningCodes: [],
    }),
  });

  const snap1 = registry.buildSnapshot(baseInput(30, 30, '4h 59m'));
  assert.equal(snap1.environmentsRevision, 1);

  // 仅易变倒计时文本变化时，environmentsRevision 必须保持不变
  const snapCountdownOnly = registry.buildSnapshot(baseInput(30, 30, '4h 58m'));
  assert.equal(snapCountdownOnly.environmentsRevision, 1, '仅倒计时文本跳动不应无谓递增 environmentsRevision');

  // 独立配额池和模型余量从 30 变到 20（fiveHour/weekly/last_updated 均不变）
  const snapChanged = registry.buildSnapshot(baseInput(20, 20, '4h 58m'));
  assert.equal(snapChanged.environmentsRevision, 2, '独立配额池与模型余量变化必须递增 environmentsRevision');
});

test('status environment deltas reject a previous process instance with an identical revision', () => {
  const old = new EnvironmentRegistry(),
    restarted = new EnvironmentRegistry();
  const rev = old.getRevision();
  assert.equal(restarted.getRevision(), rev);
  assert.notEqual(old.instanceId, restarted.instanceId);
  assert.equal(old.matchesStatusRevision(rev, old.instanceId), true);
  assert.equal(restarted.matchesStatusRevision(rev, old.instanceId), false);
  assert.equal(restarted.matchesStatusRevision(rev, restarted.instanceId), true);
  assert.equal(restarted.matchesStatusRevision(rev, undefined), true, 'legacy numeric handshake');
  assert.equal(restarted.matchesStatusRevision(rev + 1, restarted.instanceId), false);
});

test('[07] 仅手动 SSH 初次失败只探测一次，明确刷新可恢复', async (t) => {
  const dir = await createSandbox(t);
  const controller = new Controller({
    appPath: join(dir, 'fixture.app'),
    profile: join(dir, 'profile'),
    hudEnabled: false,
    onStatus: () => {},
  });
  const targetId = 'fixture-remote';
  let calls = 0;
  let reply = { ok: false, reason: 'rpc_error' };
  controller.pages.set(targetId, {
    targetId,
    sourceKind: 'remote',
    remoteKey: targetId,
    environmentId: 'ssh:fixture',
    hostLabel: 'fixture',
    url: 'https://127.0.0.1:44139/',
    rpcClient: {
      probeUserAndQuota: async () => {
        calls++;
        return reply;
      },
    },
  });
  for (let n = 0; n < 3; n++) {
    const [remote] = await controller.probeRemoteSessions({ onlyUnobserved: true });
    assert.equal(remote.observedAt, null);
    assert.equal(remote.initialProbeAttempted, true);
  }
  assert.equal(calls, 1);
  reply = { ok: true, data: { email: 'fixture@example.invalid', quota: null } };
  const [remote] = await controller.probeRemoteSessions({ onlyUnobserved: true, force: true });
  assert.equal(calls, 2);
  assert.ok(remote.observedAt);
  controller.pages.get(targetId).url = 'https://127.0.0.1:44140/';
  await controller.probeRemoteSessions({ onlyUnobserved: true });
  assert.equal(calls, 3);
});

test('[3-01] 仅手动模式口径统一（缺配置默认手动、5->0 零滞后）且新 SSH 首次被动探测零 RetrieveUserQuotaSummary', async (t) => {
  const vm = await import('node:vm');
  const dir = await createSandbox(t, 'gb-closure-301-');
  const accountsManager = new AccountsManager(dir);

  // ① 无 config.json 与缺失 quotaRefreshMinutes 字段时均默认返回 true（仅手动）
  assert.equal(isManualOnlyQuotaRefreshConfiguredFor(accountsManager), true, '无 config.json 时必须默认仅手动');
  const cfgPath = join(dir, 'config.json');
  await writeFile(cfgPath, JSON.stringify({ hudEnabled: true }));
  assert.equal(
    isManualOnlyQuotaRefreshConfiguredFor(accountsManager),
    true,
    '缺少 quotaRefreshMinutes 字段时必须默认仅手动',
  );

  // ② 5 -> 0 切换立即生效（无 2000ms 时间缓存滞后）
  await writeFile(cfgPath, JSON.stringify({ quotaRefreshMinutes: 5 }));
  assert.equal(isManualOnlyQuotaRefreshConfiguredFor(accountsManager), false, 'quotaRefreshMinutes=5 时应启用自动刷新');
  await writeFile(cfgPath, JSON.stringify({ quotaRefreshMinutes: 0 }));
  assert.equal(
    isManualOnlyQuotaRefreshConfiguredFor(accountsManager),
    true,
    '5 -> 0 切换必须立即生效，不得有 2s 缓存滞后',
  );

  // ③ 0 模式下新 SSH 首次被动探测仅发 GetUserStatus、RetrieveUserQuotaSummary=0，且显式手动刷新可正常拉配额
  const invokedMethods = [];
  const fakeWindow = {
    localStorage: { getItem: () => 'csrf-301' },
    fetch: async (url) => {
      const urlStr = String(url);
      if (urlStr.includes('GetUserStatus')) {
        invokedMethods.push('GetUserStatus');
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              userStatus: {
                email: 'ssh-301@example.invalid',
                name: 'SSH 301',
                userTier: { name: 'Google AI Pro' },
                cascadeModelConfigData: {
                  clientModelConfigs: [
                    {
                      modelOrAlias: { model: 'gemini-4-neon' },
                      label: 'Gemini 4 Neon',
                      quotaInfo: { remainingFraction: 0.75, resetTime: '2026-12-03T12:00:00Z' },
                    },
                  ],
                },
              },
            };
          },
        };
      }
      if (urlStr.includes('RetrieveUserQuotaSummary')) {
        invokedMethods.push('RetrieveUserQuotaSummary');
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              groups: [
                {
                  displayName: 'Gemini Models',
                  buckets: [{ window: 'WINDOW_5_HOUR', remainingFraction: 0.75, resetTime: '2026-12-03T12:00:00Z' }],
                },
              ],
            };
          },
        };
      }
      return {
        ok: false,
        status: 404,
        async json() {
          return {};
        },
      };
    },
    AbortController,
    Date,
    Object,
    Array,
    Number,
    String,
    Boolean,
    JSON,
    Math,
    setTimeout,
    clearTimeout,
  };
  const rpcClient = new SshRemoteRpcClient({
    cdp: { evaluate: async (expr) => vm.runInNewContext(expr, fakeWindow) },
    getContextId: () => 1,
  });

  const controller = new Controller({
    appPath: join(dir, 'fixture.app'),
    profile: join(dir, 'profile'),
    hudEnabled: false,
    onStatus: () => {},
  });
  const targetId = 'ssh-301-target';
  controller.pages.set(targetId, {
    targetId,
    sourceKind: 'remote',
    remoteKey: targetId,
    environmentId: 'ssh:box301',
    hostLabel: 'box301',
    url: 'https://127.0.0.1:44301/',
    contextId: 1,
    rpcClient,
  });

  // 首次被动探测（仅身份）：只发 GetUserStatus，绝不发 RetrieveUserQuotaSummary，不伪造 observedAt/quota
  const [first] = await controller.probeRemoteSessions({ onlyUnobserved: true, includeQuota: false });
  assert.equal(first.email, 'ssh-301@example.invalid');
  assert.equal(first.initialProbeAttempted, true);
  assert.equal(first.observedAt, null, '仅身份探测不得伪造配额 observedAt');
  assert.equal(first.quota, null);
  assert.deepEqual(invokedMethods, ['GetUserStatus']);

  // 重复被动探测（仅手动模式后续轮询）：不再发任何 RPC
  await controller.probeRemoteSessions({ onlyUnobserved: true, includeQuota: false });
  assert.deepEqual(invokedMethods, ['GetUserStatus']);

  // 显式手动刷新（force: true, includeQuota: true）：正常发 GetUserStatus + RetrieveUserQuotaSummary 并更新配额
  const [manual] = await controller.probeRemoteSessions({ force: true, includeQuota: true });
  assert.ok(manual.observedAt, '显式手动刷新后应记录 observedAt');
  assert.ok(manual.quota?.models?.length > 0, '显式手动刷新后应填充远端配额模型');
  assert.equal(invokedMethods.filter((m) => m === 'RetrieveUserQuotaSummary').length, 1);

  // 重连（origin 变化）后在仅手动模式下做仅身份探测：不得清空既有配额快照，且 RetrieveUserQuotaSummary 仍为 1
  const savedQuotaCount = manual.quota.models.length;
  controller.pages.get(targetId).url = 'https://127.0.0.1:44302/';
  const [reconnected] = await controller.probeRemoteSessions({ onlyUnobserved: true, includeQuota: false });
  assert.equal(reconnected.email, 'ssh-301@example.invalid');
  assert.equal(reconnected.quota?.models?.length, savedQuotaCount, '重连仅身份探测绝不得清空既有配额快照');
  assert.equal(invokedMethods.filter((m) => m === 'RetrieveUserQuotaSummary').length, 1);
});

test('[09] 收口回归：大账本缓存键复用 ledger.renew，配额签名感知 quotaGroups/familyModelQuota，HUD 对比度 fail-closed 拦截透明色并支持 hsl()', async (t) => {
  const dir = await createSandbox(t, 'gb-closure-misc-');
  const ledger = new UsageLedger(dir);
  const now = Math.floor(Date.now() / 1000);
  const batch = [];
  for (let i = 0; i < 50_001; i++) {
    batch.push({
      event_key: (i + 1).toString(16).padStart(64, '0'),
      source_id: 'large-renew',
      model: 'gemini-4-neon',
      input_tokens: 10,
      output_tokens: 5,
      cached_tokens: 0,
      total_tokens: 15,
      timestamp_seconds: now - 30,
    });
    if (batch.length === 5000 || i === 50_000) {
      await ledger.save(batch.splice(0));
    }
  }
  await ledger.close();

  const mgr = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'gemini') });
  t.after(() => mgr.shutdown());
  const first = await mgr.getUsageSummary(true);
  let renewCalls = 0;
  const origRenew = mgr.ledger.renew.bind(mgr.ledger);
  mgr.ledger.renew = async (snap) => {
    renewCalls++;
    return origRenew(snap);
  };
  const second = await mgr.getUsageSummary(true);
  assert.equal(renewCalls, 1, '无变化大账本强刷必须命中 ledger.renew 快速复用通道');
  assert.equal(second.snapshot_id, first.snapshot_id);

  // EnvironmentRegistry quotaGroups / familyModelQuota sensitivity vs countdown invariance
  const reg = new EnvironmentRegistry();
  let currentGroupRemaining = 80;
  let currentModelRemaining = 80;
  let currentCountdown = '4h';
  const makeSnapshotInput = () => ({
    nowMs: 1_750_000_000_000,
    localAccount: {
      email: 'env-test@example.invalid',
      tier: 'PRO',
      observedAtSec: 1_750_000_000,
      quota: {
        last_updated: 1_750_000_000,
        subscription_tier: 'PRO',
        models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', percentage: 80, reset_time: '2026-12-01T12:00:00Z' }],
      },
    },
    localWindowCount: 1,
    remoteSessions: [],
    historicalEnvironments: [],
    getQuotaOverview: () => ({
      subscriptionTier: 'PRO',
      lastUpdated: 1_750_000_000,
      fiveHourRemaining: 80,
      weeklyRemaining: 90,
      resetTime: 1_750_018_000,
      resetCountdown: currentCountdown,
      models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', percentage: 80 }],
      projectedQuotaGroups: [
        {
          id: 'g1',
          remaining: currentGroupRemaining,
          resetCountdown: currentCountdown,
          windows: [{ window: '5h', remaining: currentGroupRemaining, resetCountdown: currentCountdown }],
        },
      ],
      familyModelQuota: { 'gemini-4-neon': currentModelRemaining },
    }),
  });
  const snap1 = reg.buildSnapshot(makeSnapshotInput());
  currentCountdown = '3h 59m';
  const snapCountdown = reg.buildSnapshot(makeSnapshotInput());
  assert.equal(snapCountdown.environmentsRevision, snap1.environmentsRevision);
  currentGroupRemaining = 40;
  const snapGroupChanged = reg.buildSnapshot(makeSnapshotInput());
  assert.ok(snapGroupChanged.environmentsRevision > snap1.environmentsRevision);
  currentModelRemaining = 60;
  const snapModelChanged = reg.buildSnapshot(makeSnapshotInput());
  assert.ok(snapModelChanged.environmentsRevision > snapGroupChanged.environmentsRevision);

  // HUD parseCssColor hsl() & evaluateNativeThemeSync fail-closed for transparent secondary/muted foreground
  const { parseCssColor, HudInstance } = await import('../runtime/hud-instance.js');
  const hslParsed = parseCssColor('hsl(210 100% 50% / 0.5)');
  assert.ok(
    hslParsed &&
      hslParsed.r === 0 &&
      Math.abs(hslParsed.g - 127.5) < 0.01 &&
      hslParsed.b === 255 &&
      hslParsed.a === 0.5,
  );

  const makeMockHud = (vars) => {
    const merged = { '--background': '#1e1e1e', '--card': '#1e1e1e', '--foreground': '#f4f4f6', ...vars };
    const fakeInstance = Object.create(HudInstance.prototype);
    fakeInstance.shadow = { querySelector: () => null, getElementById: () => null };
    fakeInstance.readThemeProbeStyles = () => null;
    fakeInstance.readRootCssVar = (name) => merged[name] ?? '';
    return fakeInstance;
  };
  assert.equal(makeMockHud({ '--secondary-foreground': 'transparent' }).evaluateNativeThemeSync(true), false);
  assert.equal(makeMockHud({ '--muted-foreground': 'rgba(255,255,255,0)' }).evaluateNativeThemeSync(true), false);
  assert.equal(
    makeMockHud({
      '--secondary-foreground': 'hsl(0 0% 80%)',
      '--muted-foreground': 'hsl(0 0% 70%)',
    }).evaluateNativeThemeSync(true),
    true,
  );
});

test('v1.3.1 final audit regressions: cursor fallback trim, revalue journal protection, HUD estimated stepCacheRatio, NSIS rescue, and Windows cache invalidation', async (t) => {
  // P1-4: idx cursor fallback to event_revisions must trim legacy account_email / account_id consistently
  const dir1 = await createSandbox(t, 'gb-v131-final-cursor-');
  const ledger1 = new UsageLedger(dir1);
  t.after(() => ledger1.close());
  const nowSec = Math.floor(Date.now() / 1000) - 600;
  const prices = { 'gemini-3.8-flash': { input: 0.001, output: 0.002, cached: 0.0002 } };
  await ledger1.save(
    [
      {
        event_key: 'trim-ev-2',
        model: 'gemini-3.8-flash',
        input_tokens: 100,
        output_tokens: 50,
        cached_tokens: 0,
        total_tokens: 150,
        timestamp_seconds: nowSec - 10,
        account_id: 'acc-trim',
        account_email: 'user@example.invalid',
      },
      {
        event_key: 'trim-ev-1',
        model: 'gemini-3.8-flash',
        input_tokens: 100,
        output_tokens: 50,
        cached_tokens: 0,
        total_tokens: 150,
        timestamp_seconds: nowSec - 20,
        account_id: '\u00a0\u000b',
        account_email: '\u00a0ÄLICE@EXAMPLE.INVALID\u000c',
      },
      {
        event_key: 'trim-ev-unattr',
        model: 'gemini-3.8-flash',
        input_tokens: 60,
        output_tokens: 20,
        cached_tokens: 0,
        total_tokens: 80,
        timestamp_seconds: nowSec - 30,
        account_id: 12345,
        account_email: '\u00a0\u000b',
      },
    ],
    { billingPrices: prices },
  );
  const db1 = new DatabaseSync(ledger1.path);
  try {
    const agg1 = aggregateLedger(db1, {
      prices,
      accountId: 'acc-trim',
      accounts: [{ id: 'acc-trim', email: 'älice@example.invalid' }],
      now: nowSec + 60,
      cacheKey: 'trim-snap',
    });
    const page1 = ledgerEventPage(db1, {
      snapshot: agg1.ledger_snapshot,
      period: 'all',
      query: 'gemini-3.8-flash',
      accountId: 'acc-trim',
      targetEmail: 'älice@example.invalid',
      limit: 1,
      offset: 0,
    });
    assert.equal(page1.total, 2);
    assert.equal(page1.rows.length, 1);
    assert.ok(page1.next_cursor, 'first page should emit idx keyset cursor');
    // Append an unrelated event so snapshot revision falls behind current revision and triggers event_revisions fallback
    await ledger1.save(
      [
        {
          event_key: 'unrelated-ev-3',
          model: 'claude-sonnet-4-6',
          input_tokens: 50,
          output_tokens: 10,
          cached_tokens: 0,
          total_tokens: 60,
          timestamp_seconds: nowSec,
          account_id: 'acc-someone-else',
          account_email: 'other@example.invalid',
        },
      ],
      { billingPrices: prices },
    );
    const page2 = ledgerEventPage(db1, {
      snapshot: agg1.ledger_snapshot,
      period: 'all',
      query: 'gemini-3.8-flash',
      accountId: 'acc-trim',
      targetEmail: 'älice@example.invalid',
      limit: 1,
      offset: 1,
      cursor: page1.next_cursor,
    });
    assert.equal(
      page2.rows.length,
      1,
      'fallback event_revisions query must match NBSP/VT/FF and non-ASCII uppercase email',
    );
    assert.equal(page2.rows[0].timestamp_seconds, nowSec - 20);
    assert.equal(page2.has_more, false);

    // Also verify unattributed fallback with NBSP/VT whitespace & numeric account_id
    const aggUnattr = aggregateLedger(db1, {
      prices,
      accountId: 'unattributed',
      accounts: [],
      now: nowSec + 60,
      cacheKey: 'unattr-snap',
    });
    // Append another event so aggUnattr snapshot falls behind and forces event_revisions fallback
    await ledger1.save(
      [
        {
          event_key: 'unrelated-ev-4',
          model: 'claude-sonnet-4-6',
          input_tokens: 40,
          output_tokens: 10,
          cached_tokens: 0,
          total_tokens: 50,
          timestamp_seconds: nowSec + 5,
          account_id: 'acc-someone-else',
          account_email: 'other@example.invalid',
        },
      ],
      { billingPrices: prices },
    );
    const unattrPage = ledgerEventPage(db1, {
      snapshot: aggUnattr.ledger_snapshot,
      period: 'all',
      query: 'gemini-3.8-flash',
      accountId: 'unattributed',
      limit: 10,
      offset: 0,
    });
    assert.equal(unattrPage.total, 1);
    assert.equal(unattrPage.rows.length, 1);
    assert.equal(unattrPage.rows[0].timestamp_seconds, nowSec - 30);
  } finally {
    db1.close();
  }

  // P2-2: HUD metrics builder must emit stepCacheRatio=null when latest step only has estimatedTokensUsed (no real usage)
  const { buildConversationHudMetrics } = await import('../dist/hud/metrics-builder.js');
  const estMetrics = buildConversationHudMetrics({
    conversationId: 'conv-p2-2-est',
    observedAt: Date.now(),
    isStreaming: false,
    activityPhase: 'idle',
    isSubagentRunning: false,
    steps: [
      {
        step_type: 15,
        status: 3,
        hasUsage: false,
        generation: { model: 'gemini-3.8-flash', estimatedTokensUsed: 12000 },
      },
    ],
  });
  assert.equal(estMetrics.context.usedTokens, 12000);
  assert.equal(estMetrics.context.stepCacheRatio, null);
  assert.equal(estMetrics.context.stepCacheRatioFormatted, '');

  // P0-1: NSIS partial upgrade recovery branch must guard recovery-required.txt, restore resources before APP_EXE, and rescue missing old files
  const nsiText = await readFile(join(process.cwd(), 'tools/gravitybox-win.nsi'), 'utf8');
  assert.match(nsiText, /\$\{AndIfNot\} \$\{FileExists\} "\$INSTDIR\\\.gb-upgrade-backup\\recovery-required\.txt"/);
  assert.match(
    nsiText,
    /\$\{If\} \$R2 == "0"[\s\S]*?Rename "\$INSTDIR\\\$\{APP_EXE\}" "\$INSTDIR\\\.gb-upgrade-backup\\\$\{APP_EXE\}"/,
  );
  assert.match(
    nsiText,
    /Rollback branch 3: restore resources first[\s\S]*?Rename "\$INSTDIR\\\.gb-upgrade-backup\\resources" "\$INSTDIR\\resources"[\s\S]*?\$\{If\} \$R4 == "0"\s*\$\{AndIf\} \$R2 == "1"/,
  );

  // P1-6: Windows UsageCacheCoordinator.invalidate must advance forceEpoch and clear inFlight
  const cacheStateSrc = await readFile(join(process.cwd(), 'windows/app/src/lib/usage-cache-state.ts'), 'utf8');
  assert.match(
    cacheStateSrc,
    /invalidate\(\): void \{\s*this\.forceEpoch \+= 1;\s*this\.cache\.clear\(\);\s*this\.inFlight\.clear\(\);\s*\}/,
  );

  // P1-8: Windows proxy redaction must strip query/path/fragment suffixes and Rust helper must match known protocol prefixes only
  const winSshSrc = await readFile(join(process.cwd(), 'windows/app/src/lib/ssh.ts'), 'utf8');
  assert.doesNotMatch(winSshSrc, /const suffix = slashIdx/);
  const rustProcSrc = await readFile(join(process.cwd(), 'windows/win-helper/src/process/redact.rs'), 'utf8');
  assert.match(rustProcSrc, /fn is_chromium_proxy_rule_scheme\(/);
  assert.match(rustProcSrc, /non_empty_segments\.iter\(\)\.all\(/);
  assert.match(rustProcSrc, /\.trim_end_matches\('\/'\)\s*\.contains\(\['\/',\s*'\?',\s*'#'\]\)/);
  assert.match(rustProcSrc, /if has_ambiguous_suffix && idx \+ 1 < total_segments \{\s*return None;\s*\}/);
  assert.doesNotMatch(rustProcSrc, /if trimmed\.contains\('='\)/);

  // P1-7: background refresh & auto quota task must propagate shouldContinue guard into local refreshAllQuotas too
  const bootstrapSchedulersSrc = await readFile(join(process.cwd(), 'src/bootstrap/schedulers.ts'), 'utf8');
  const remoteEnvSrc = await readFile(join(process.cwd(), 'src/remote-env-coordinator.ts'), 'utf8');
  const schedulersSrc = await readFile(join(process.cwd(), 'src/background-schedulers.ts'), 'utf8');
  assert.match(remoteEnvSrc, /const isAllowedToProbeQuota = \(\) =>/);
  assert.match(schedulersSrc, /startQuotaRefreshTask\(\{ shouldContinue: isAutoRefreshStillValid \}\)/);
  assert.match(
    bootstrapSchedulersSrc,
    /refreshAllQuotas\(globalThis\.fetch,\s*\{\s*signal,\s*\.\.\.\(guard \? \{ shouldContinue: guard \} : \{\}\),/s,
  );

  // P1-7 behavioral test: switching to manual-only during outer loadIndex OR nested refreshQuota loadIndex must trigger 0 probes
  const dirRace = await createSandbox(t, 'gb-v131-local-race-');
  const raceMgr = new AccountsManager(dirRace);
  let allowContinue = true;
  let liveProbeCalls = 0;
  let refreshQuotaCalls = 0;
  raceMgr.loadIndex = async () => {
    allowContinue = false; // Simulate switching refresh interval 5 -> 0 during outer loadIndex()
    return {
      schema: 1,
      current_account_id: 'acc-race',
      accounts: [{ id: 'acc-race', email: 'race@example.invalid', disabled: false }],
    };
  };
  raceMgr.probeLiveLanguageServer = async () => {
    liveProbeCalls += 1;
    return null;
  };
  raceMgr.refreshQuota = async () => {
    refreshQuotaCalls += 1;
    throw new Error('must not call refreshQuota after shouldContinue turns false');
  };
  const raceRes = await raceMgr.refreshAllQuotas(globalThis.fetch, { shouldContinue: () => allowContinue });
  assert.equal(
    liveProbeCalls,
    0,
    'refreshAllQuotas must not probe live LS after shouldContinue flips false during loadIndex',
  );
  assert.equal(refreshQuotaCalls, 0, 'refreshAllQuotas must not refresh any account after shouldContinue flips false');
  assert.equal(raceRes.accounts.length, 0);

  // Nested race: flip shouldContinue=false inside single-account refreshQuota()'s own loadIndex()
  const nestedMgr = new AccountsManager(dirRace);
  let nestedAllow = true;
  let nestedLoadCalls = 0;
  let nestedLiveProbes = 0;
  nestedMgr.loadIndex = async () => {
    nestedLoadCalls += 1;
    if (nestedLoadCalls >= 2) {
      nestedAllow = false; // Flip 5 -> 0 when nested refreshQuota() calls loadIndex()
    }
    return {
      schema: 1,
      current_account_id: 'acc-nested',
      accounts: [{ id: 'acc-nested', email: 'nested@example.invalid', disabled: false }],
    };
  };
  nestedMgr.getAccount = async () => ({
    id: 'acc-nested',
    email: 'nested@example.invalid',
    token: { access_token: 'a', refresh_token: 'r', expiry_timestamp: 0 },
    disabled: false,
  });
  nestedMgr.probeLiveLanguageServer = async () => {
    nestedLiveProbes += 1;
    return {
      email: 'nested@example.invalid',
      quota: { models: [], quota_groups: [], last_updated: 0, is_forbidden: false, model_forwarding_rules: {} },
    };
  };
  const nestedRes = await nestedMgr.refreshAllQuotas(globalThis.fetch, { shouldContinue: () => nestedAllow });
  assert.equal(
    nestedLiveProbes,
    1,
    'only outer pre-check probe before flip should run; nested refreshQuota must abort before second probe',
  );
  assert.equal(nestedRes.accounts.length, 0);
  assert.equal(nestedRes.failures.length, 0, 'auto_refresh_cancelled must not be recorded as a refresh failure');

  // P2-3 (updated): Star CTA has been completely removed from MainWindow update modal (kept only in About page)
  const mainWinSrc = await readFile(join(process.cwd(), 'windows/app/src/windows/MainWindow.tsx'), 'utf8');
  assert.equal(mainWinSrc.includes('recordUpdateModalStarShown'), false);
  assert.equal(mainWinSrc.includes('update.sheet.star_cta'), false);
});

test('v1.3.1 全量审计收口回归：并发刷新取消隔离、Controller 去重与模式切换、半小时时区精确补桶、Ledger 终态与 HUD/NSIS 契约', async (t) => {
  // 1) AccountsManager.refreshQuota: cancelled auto-refresh must not fail concurrent manual refresh, and detectCurrentAntigravityEmail uses identityOnly
  const accDir = await createSandbox(t, 'gb-v131-acc-isolation-');
  const mgr = new AccountsManager(accDir);
  await mgr.init();
  const sampleAcc = {
    id: 'acc-iso-1',
    email: 'iso1@example.invalid',
    name: 'Iso User',
    token: { access_token: 'a1', refresh_token: 'r1', expiry_timestamp: 0 },
    disabled: false,
  };
  await mkdir(join(accDir, 'accounts'), { recursive: true });
  await mgr.saveIndex({
    schema: 1,
    current_account_id: 'acc-iso-1',
    accounts: [{ id: 'acc-iso-1', email: 'iso1@example.invalid', disabled: false }],
  });
  await writeFile(join(accDir, 'accounts', 'acc-iso-1.json'), JSON.stringify(sampleAcc));

  const probeCalls = [];
  let releaseFirstProbe;
  const firstProbeGate = new Promise((r) => {
    releaseFirstProbe = r;
  });
  let markFirstProbeEntered;
  const firstProbeEntered = new Promise((r) => {
    markFirstProbeEntered = r;
  });
  mgr.probeLiveOnceOverride = async (_target, _fetchImpl, opts) => {
    probeCalls.push({ identityOnly: Boolean(opts?.identityOnly), forceRefresh: Boolean(opts?.forceRefresh) });
    if (probeCalls.length === 1) {
      markFirstProbeEntered();
      await firstProbeGate;
    }
    return {
      email: 'iso1@example.invalid',
      name: 'Iso User',
      tier: 'PRO',
      models: [{ name: 'gemini-3-pro-high', percentage: 90, reset_time: '' }],
      groups: [],
      quota: {
        models: [{ name: 'gemini-3-pro-high', percentage: 90, reset_time: '' }],
        quota_groups: [],
        last_updated: Math.floor(Date.now() / 1000),
        is_forbidden: false,
        model_forwarding_rules: {},
      },
      observedAt: Date.now(),
    };
  };

  let autoAllow = true;
  const autoPromise = mgr.refreshQuota('acc-iso-1', globalThis.fetch, { shouldContinue: () => autoAllow });
  const autoSettled = autoPromise.then(
    (acc) => ({ ok: true, acc }),
    (err) => ({ ok: false, err }),
  );
  await firstProbeEntered;
  // Concurrent manual refresh joins inFlightRefreshes without external cancellation
  const manualPromise = mgr.refreshQuota('acc-iso-1', globalThis.fetch);
  autoAllow = false;
  releaseFirstProbe();

  const [autoOut, manualAcc] = await Promise.all([autoSettled, manualPromise]);
  assert.equal(autoOut.ok, false, 'cancelled auto-refresh must reject');
  assert.match(
    String(autoOut.err?.message || autoOut.err?.name || autoOut.err),
    /cancelled|AutoRefreshCancelledError|已取消|手动/i,
  );
  assert.equal(
    manualAcc.id,
    'acc-iso-1',
    'manual refresh must retry independently and succeed when cancelled auto-refresh drops',
  );
  assert.equal(
    probeCalls.length,
    2,
    'manual refresh must re-probe live LS after cancelled auto-refresh cleared inFlightRefreshes',
  );

  probeCalls.length = 0;
  mgr.liveProbeCache = null;
  mgr.identityProbeCache = null;
  const detected = await mgr.detectCurrentAntigravityEmail();
  assert.equal(detected, 'iso1@example.invalid');
  assert.equal(probeCalls.length, 1);
  assert.equal(
    probeCalls[0].identityOnly,
    true,
    'detectCurrentAntigravityEmail must invoke probeLiveLanguageServer with identityOnly: true',
  );

  const schedulersAuditSrc = await readFile(join(process.cwd(), 'src/background-schedulers.ts'), 'utf8');
  const remoteEnvAuditSrc = await readFile(join(process.cwd(), 'src/remote-env-coordinator.ts'), 'utf8');
  assert.match(
    schedulersAuditSrc,
    /const scheduledEpoch = this\.autoQuotaRefreshEpoch;\s*const shouldContinue = \(\) =>\s*!this\.deps\.isStopping\(\) && !this\.isDisabledByEnv\(\) && this\.isAutoQuotaRefreshEnabled\(\) && this\.autoQuotaRefreshEpoch === scheduledEpoch;/,
  );
  assert.match(
    remoteEnvAuditSrc,
    /const sshAutoRefreshIntervalMs = autoRefreshEnabled \? resolveSshAutoRefreshIntervalMs\(\) : 0/,
  );
  assert.match(schedulersAuditSrc, /watcher\.on\('error'/);

  // 2) Controller.probeRemoteSessions: custom cacheTtlMs + incomplete remoteProbeInFlight must not swallow concurrent force=true
  const ctrlDir = await createSandbox(t, 'gb-v131-ctrl-probe-');
  const controller = new Controller({
    appPath: join(ctrlDir, 'fixture.app'),
    profile: join(ctrlDir, 'profile'),
    hudEnabled: false,
    onStatus: () => {},
  });
  let finishCtxUnavail;
  const ctxUnavailGate = new Promise((r) => {
    finishCtxUnavail = r;
  });
  let rpcCallSeq = 0;
  controller.pages.set('remote-1', {
    targetId: 'remote-1',
    sourceKind: 'remote',
    remoteKey: 'ssh:host-1',
    environmentId: 'ssh:host-1',
    hostLabel: 'host-1',
    origin: 'https://127.0.0.1:44199/',
    url: 'https://127.0.0.1:44199/',
    rpcClient: {
      probeUserAndQuota: async ({ includeQuota }) => {
        rpcCallSeq += 1;
        if (rpcCallSeq === 1) {
          await ctxUnavailGate;
          return { ok: false, reason: 'context_unavailable' };
        }
        return {
          ok: true,
          data: {
            email: 'ssh@example.invalid',
            quota: includeQuota ? { quota_groups: [], last_updated: Math.floor(Date.now() / 1000) } : null,
          },
        };
      },
    },
  });
  const firstProbe = controller.probeRemoteSessions({ includeQuota: false, force: false });
  await new Promise((r) => setTimeout(r, 20));
  const forcedProbe = controller.probeRemoteSessions({ includeQuota: true, force: true });
  finishCtxUnavail();
  await Promise.all([firstProbe, forcedProbe]);
  assert.equal(
    rpcCallSeq,
    2,
    'incomplete or non-forced remoteProbeInFlight must not suppress a subsequent force+includeQuota probe',
  );
  const cachedRemote = controller.remoteSessions.get('ssh:host-1');
  assert.ok(cachedRemote && cachedRemote.observedAt !== null);
  cachedRemote.observedAt = Date.now() - 10_000;
  await controller.probeRemoteSessions({ includeQuota: true, cacheTtlMs: 5_000 });
  assert.equal(rpcCallSeq, 3, 'cacheTtlMs=5000 must treat 10s-old remote quota observation as expired');

  // 3) Pure HUD path in queueBootstrap & observeOnly guard
  const ctrlSrc = await readFile(join(process.cwd(), 'src/controller.ts'), 'utf8');
  assert.match(ctrlSrc, /private get observeOnly\(\)/);
  assert.match(ctrlSrc, /await this\.hud\.bootstrapHudOnlySession\(session/);

  // 4) Half-hour timezone exact-timestamp 900s hourly gap fill (TZ=Asia/Kolkata)
  const tzSubDir = await createSandbox(t, 'gb-v131-halfhr-fill-');
  const tzScript = join(tzSubDir, 'halfhr-fill.mjs');
  await writeFile(
    tzScript,
    `
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { UsageLedger } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'dist/usage-ledger.js')).href)};
import { aggregateLedger } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'dist/usage-aggregate.js')).href)};
import { parseLocalDateRange } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'dist/usage-speed.js')).href)};

const dir = process.argv[2];
const ledger = new UsageLedger(dir);
const startSec = Math.floor(Date.UTC(2026, 10, 10, 10, 30, 0) / 1000);
const endExclusiveSec = startSec + 3 * 3600;
await ledger.save([
  {
    event_key: 'halfhr-ev-1',
    model: 'gemini-3.8-flash',
    input_tokens: 100,
    output_tokens: 20,
    cached_tokens: 0,
    total_tokens: 120,
    timestamp_seconds: startSec + 1800,
  },
], { billingPrices: { 'gemini-3.8-flash': { input: 0.001, output: 0.002, cached: 0.0002 } } });
await ledger.close(5000);
const db = new DatabaseSync(join(dir, 'usage-ledger-v2.sqlite'));
try {
  const baseRange = parseLocalDateRange('2026-11-10', '2026-11-10');
  const res = aggregateLedger(db, {
    prices: { 'gemini-3.8-flash': { input: 0.001, output: 0.002, cached: 0.0002 } },
    accountId: 'all',
    accounts: [],
    now: endExclusiveSec,
    cacheKey: 'halfhr-fill-test',
    customRange: {
      ...baseRange,
      startSec,
      endExclusiveSec,
      isExactTimestamp: true,
      useHourly: true,
    },
  });
  const hours = (res.custom_hourly || []).map(h => h.hour);
  // Asia/Kolkata is UTC+05:30 -> 10:30 UTC is 16:00 IST, 13:30 UTC (exclusive) ends at 18:59 IST
  assert.ok(hours.some(h => h.endsWith('16:00')), 'must include start half-hour slot 16:00 IST: ' + JSON.stringify(hours));
  assert.ok(hours.some(h => h.endsWith('17:00')), 'must include middle hour slot 17:00 IST: ' + JSON.stringify(hours));
  assert.ok(hours.some(h => h.endsWith('18:00')), 'must include final hour slot 18:00 IST: ' + JSON.stringify(hours));
} finally {
  db.close();
}
`,
  );
  await execFileAsync(process.execPath, [tzScript, tzSubDir], {
    env: { ...process.env, TZ: 'Asia/Kolkata' },
  });

  // 5) UsageLedger.close() rejects subsequent requests instead of reviving worker
  const closeDir = await createSandbox(t, 'gb-v131-ledger-close-');
  const closeLedger = new UsageLedger(closeDir);
  await closeLedger.save([
    {
      event_key: 'close-ev-1',
      model: 'gemini-3.8-flash',
      input_tokens: 10,
      output_tokens: 5,
      cached_tokens: 0,
      total_tokens: 15,
      timestamp_seconds: Math.floor(Date.now() / 1000) - 60,
    },
  ]);
  await closeLedger.close(5000);
  await assert.rejects(() => closeLedger.count(), /UsageLedger is closed/);

  // 7) isStrictSubagentSummary excludes Fork trajectories
  assert.equal(
    isStrictSubagentSummary('fork-conv', { parentConversationId: 'parent-conv', forkStepIndex: 3 }),
    false,
    'trajectory with forkStepIndex must be excluded from strict subagent status',
  );
  assert.equal(
    isStrictSubagentSummary('fork-conv', {
      parentConversationId: 'parent-conv',
      forkParentCascadeId: 'other-cascade',
      trajectoryId: 'fork-conv',
    }),
    false,
    'trajectory with external forkParentCascadeId must be excluded from strict subagent status',
  );
  assert.equal(
    isStrictSubagentSummary('fork-conv', {
      rootConversationId: 'parent-conv',
      parentReferences: [{ forkStepIndex: 2 }],
    }),
    false,
    'trajectory with parentReferences[].forkStepIndex must be excluded from strict subagent status',
  );
  assert.equal(
    isStrictSubagentSummary('sub-conv', { parentConversationId: 'root-conv', rootConversationId: 'root-conv' }),
    true,
  );

  // 8) HUD light probe CSS has no #FFFFFF fallback & parseCssColor supports unitless hsl() and none keyword
  const hudStylesSrc = await readFile(join(process.cwd(), 'runtime/hud-styles.js'), 'utf8');
  const lightProbeMatch = hudStylesSrc.match(/:host\(\[data-theme="light"\]\) \.hud-theme-probe \{[^}]+\}/);
  assert.ok(lightProbeMatch, 'hud-theme-probe light rule must exist');
  assert.ok(!/#ffffff/i.test(lightProbeMatch[0]), 'light .hud-theme-probe must not hardcode #FFFFFF fallback');

  const hslUnitless = parseCssColor('hsl(210 50 40)');
  assert.ok(
    hslUnitless && hslUnitless.a === 1 && hslUnitless.b > hslUnitless.r,
    `unitless hsl(210 50 40) must parse: ${JSON.stringify(hslUnitless)}`,
  );
  const hslNone = parseCssColor('hsl(none 50% 40% / none)');
  assert.ok(
    hslNone && hslNone.r > hslNone.g && hslNone.a === 0,
    `hsl(none 50% 40% / none) must parse: ${JSON.stringify(hslNone)}`,
  );
  const oklchNone = parseCssColor('oklch(0.6 0.1 none)');
  assert.ok(oklchNone && oklchNone.a === 1, `oklch(0.6 0.1 none) must parse: ${JSON.stringify(oklchNone)}`);

  const hudFormatSrc = await readFile(join(process.cwd(), 'runtime/hud-format.js'), 'utf8');
  assert.match(hudFormatSrc, /stepCacheRatio:\s*null/);
  assert.match(hudFormatSrc, /stepCacheRatioFormatted:\s*''/);

  // 9) NSIS SetOutPath "$INSTDIR" after STAGE_DIR & rollback MessageBox & Scoop single concurrency
  const nsisSrc = await readFile(join(process.cwd(), 'tools/gravitybox-win.nsi'), 'utf8');
  const stageCopyIdx = nsisSrc.indexOf('File /r "${STAGE_DIR}\\*"');
  const setOutIdx = nsisSrc.indexOf('SetOutPath "$INSTDIR"', stageCopyIdx);
  assert.ok(
    stageCopyIdx > 0 && setOutIdx > stageCopyIdx && setOutIdx - stageCopyIdx < 200,
    'NSIS must restore SetOutPath "$INSTDIR" right after staging files',
  );
  const noBackupAborts =
    nsisSrc.match(
      /\$\{Else\}\s+RMDir \/r "\$GB_STAGE_DIR"\s+Call ReleaseInstallDirLock\s+MessageBox MB_OK\|MB_ICONSTOP "\$\(ERR_AppRunning\)" \/SD IDOK\s+Abort\s+\$\{EndIf\}/g,
    ) || [];
  assert.ok(
    noBackupAborts.length >= 2,
    `NSIS outer no-backup rollback paths must display MessageBox before Abort (found ${noBackupAborts.length})`,
  );

  const scoopWfSrc = await readFile(join(process.cwd(), '.github/workflows/sync-scoop-bucket.yml'), 'utf8');
  assert.match(scoopWfSrc, /group:\s*sync-scoop-bucket\b/);
  assert.doesNotMatch(scoopWfSrc, /group:\s*sync-scoop-bucket-\$\{\{/);
});
