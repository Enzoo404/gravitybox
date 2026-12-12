import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { AccountsManager } from '../dist/accounts.js';
import { commitAccountAndIndex } from '../dist/files.js';

function makeAccount(id, email, label = null) {
  const now = Math.floor(Date.now() / 1000);
  return {
    id,
    email,
    name: '测试用户',
    token: {
      access_token: `access-${id}`,
      refresh_token: `refresh-${id}`,
      expires_in: 3600,
      expiry_timestamp: now + 3600,
      token_type: 'Bearer',
      email,
      project_id: null,
      is_gcp_tos: false,
      id_token: null,
    },
    device_profile: { machine_id: 'mach', mac_address: '11:22:33:44:55:66' },
    quota: null,
    disabled: false,
    protected_models: [],
    validation_blocked: false,
    created_at: now,
    last_used: now,
    custom_label: label,
  };
}

test('S2 并发事务: upsertAccount 在并发刷新间隙不覆盖更新后的云端配额 (H2 防退回)', async () => {
  const sandbox = await mkdtemp(join(tmpdir(), 'gb-race-upsert-'));
  try {
    const mgr = new AccountsManager(sandbox);
    const initial = await mgr.upsertAccount({
      email: 'race-quota@test.com',
      refreshToken: 'tok-init',
      customLabel: '原始备注',
    });

    const refreshedQuota = {
      models: [{ name: 'gemini-2.5-pro', percentage: 95, reset_time: '2026-10-18T00:00:00Z' }],
      quota_groups: [],
      is_forbidden: false,
      subscription_tier: 'ULTRA',
      last_updated: Math.floor(Date.now() / 1000),
      model_forwarding_rules: {},
    };

    // 并发触发：一方面后台配额刷新完成，另一方面用户并发修改备注
    const refreshPromise = mgr.saveRefreshedAccount({
      ...initial,
      quota: refreshedQuota,
    });

    const editPromise = mgr.upsertAccount({
      id: initial.id,
      email: initial.email,
      customLabel: '并发修改的新备注',
    });

    await Promise.all([refreshPromise, editPromise]);

    const finalAccount = await mgr.getAccount(initial.id);
    assert.ok(finalAccount);
    assert.equal(finalAccount.custom_label, '并发修改的新备注', '用户修改的备注必须保留');
    assert.equal(finalAccount.quota?.subscription_tier, 'ULTRA', '后台刷新的配额绝不能被 upsert 回退为 null');
    assert.equal(finalAccount.quota?.models[0]?.percentage, 95);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test('S2 并发事务: updateAccount 原子读-改-写支持高频并发累加不丢更新', async () => {
  const sandbox = await mkdtemp(join(tmpdir(), 'gb-race-update-'));
  try {
    const mgr = new AccountsManager(sandbox);
    const acc = await mgr.upsertAccount({
      email: 'atomic-update@test.com',
      refreshToken: 'tok-atomic',
      customLabel: '0',
    });

    // 5 路并发通过 updateAccount 累加计数
    const updates = Array.from({ length: 5 }, (_, i) =>
      mgr.updateAccount(acc.id, current => {
        const count = parseInt(current.custom_label || '0', 10);
        current.custom_label = String(count + 1);
        return i;
      })
    );

    const results = await Promise.all(updates);
    assert.equal(results.length, 5);

    const finalAcc = await mgr.getAccount(acc.id);
    assert.equal(finalAcc?.custom_label, '5', '5 次并发原子更新后结果必须为 5，无 Lost Update');
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test('S2 并发事务: setCurrentAccount 并发切换保证索引原子性与一致性 (H3)', async () => {
  const sandbox = await mkdtemp(join(tmpdir(), 'gb-race-setcurrent-'));
  try {
    const mgr = new AccountsManager(sandbox);
    const a1 = await mgr.upsertAccount({ email: 'target1@test.com', refreshToken: 'tok-1' });
    const a2 = await mgr.upsertAccount({ email: 'target2@test.com', refreshToken: 'tok-2' });
    const a3 = await mgr.upsertAccount({ email: 'target3@test.com', refreshToken: 'tok-3' });

    // 三路并发切号
    await Promise.all([
      mgr.setCurrentAccount(a1.id, 'app'),
      mgr.setCurrentAccount(a2.id, 'all'),
      mgr.setCurrentAccount(a3.id, 'app'),
    ]);

    const index = await mgr.loadIndex();
    assert.ok(index.current_account_id);
    assert.ok([a1.id, a2.id, a3.id].includes(index.current_account_id), '当前账号必须是合法候选之一');
    assert.equal(index.accounts.length, 3, '索引账号列表不应在并发切换时损坏或丢失');
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test('S2 并发优化: refreshQuota 并发调用由 Single-Flight 合并 (H8)', async () => {
  const sandbox = await mkdtemp(join(tmpdir(), 'gb-race-refresh-'));
  try {
    const mgr = new AccountsManager(sandbox);
    const acc = await mgr.upsertAccount({
      email: 'refresh-singleflight@test.com',
      refreshToken: 'tok-singleflight',
      accessToken: 'access-singleflight',
      expiresIn: 3600,
    });
    let quotaCalls = 0;
    const liveQuota = mgr.fuseQuota(
      { models: { 'gemini-test': { displayName: 'Gemini Test', quotaInfo: { remainingFraction: 0.7 } } } },
      { groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.7 }] }] },
    );
    mgr.probeLiveLanguageServer = async () => {
      quotaCalls++;
      await new Promise(r => setTimeout(r, 20));
      return { email: acc.email, name: 'SF', tier: 'PRO', quota: liveQuota };
    };
    const fetchImpl = async () => {
      throw new Error('unexpected cloud call');
    };

    const [r1, r2, r3] = await Promise.all([
      mgr.refreshQuota(acc.id, fetchImpl),
      mgr.refreshQuota(acc.id, fetchImpl),
      mgr.refreshQuota(acc.id, fetchImpl),
    ]);

    assert.equal(quotaCalls, 1, '同账号并发 refreshQuota 应只发起一次上游配额探针');
    assert.equal(r1.quota?.models[0]?.percentage, 70);
    assert.equal(r2.quota?.models[0]?.percentage, 70);
    assert.equal(r3.quota?.models[0]?.percentage, 70);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test('S2 原子持久化: commitAccountAndIndex 成对写入并 fsync (M2/H10)', async () => {
  const sandbox = await mkdtemp(join(tmpdir(), 'gb-commit-pair-'));
  try {
    const accPath = join(sandbox, 'accounts', 'test-pair.json');
    const idxPath = join(sandbox, 'accounts.json');

    const accData = { id: 'test-pair', email: 'pair@test.com' };
    const idxData = { version: '2.0', accounts: [{ id: 'test-pair', email: 'pair@test.com' }], current_account_id: 'test-pair' };

    await commitAccountAndIndex(accPath, accData, idxPath, idxData);

    const readAcc = JSON.parse(await readFile(accPath, 'utf8'));
    const readIdx = JSON.parse(await readFile(idxPath, 'utf8'));

    assert.equal(readAcc.email, 'pair@test.com');
    assert.equal(readIdx.current_account_id, 'test-pair');
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test('Core-P2-2: Tasks.cancel 与非 AbortError 外部取消并发复用时，未取消请求自动剔除 inFlight 并重试成功', async () => {
  const { Tasks } = await import('../dist/tasks.js');
  const sandbox = await mkdtemp(join(tmpdir(), 'gb-race-cancel-reuse-'));
  try {
    const mgr = new AccountsManager(sandbox);
    const acc = await mgr.upsertAccount({
      email: 'cancel-reuse@test.com',
      refreshToken: 'tok-cancel-reuse',
      accessToken: 'access-cancel-reuse',
      expiresIn: 3600,
    });
    const liveQuota = mgr.fuseQuota(
      { models: { 'gemini-test': { displayName: 'Gemini Test', quotaInfo: { remainingFraction: 0.85 } } } },
      { groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.85 }] }] },
    );

    // H-46: Replace fragile loadIndex call-count & fixed 10ms delay with deterministic Map.get observation
    // that resolves the exact turn when the second caller subscribes to the active inFlightRefreshes entry.
    const waitForInFlightSubscription = (targetId) => {
      const map = mgr.inFlightRefreshes;
      const origGet = map.get.bind(map);
      let resolveSub;
      const ready = new Promise(r => { resolveSub = r; });
      map.get = (key) => {
        const entry = origGet(key);
        if (key === targetId && entry) {
          map.get = origGet;
          queueMicrotask(() => resolveSub());
        }
        return entry;
      };
      return ready;
    };

    // 场景 A: Tasks.begin + Tasks.cancel 取消首路刷新（模拟底层探针未监听 signal 而抛出普通 Error），
    //         并发未取消 refreshQuota 仍能识别共享探测已取消，立即剔除 inFlight 并重探成功且不产生 UnhandledPromiseRejection
    let probeAttempt = 0;
    let firstProbeStarted;
    let releaseFirstProbe;
    const firstProbeReady = new Promise(r => { firstProbeStarted = r; });
    const firstProbeGate = new Promise(r => { releaseFirstProbe = r; });
    mgr.probeLiveLanguageServer = async () => {
      probeAttempt += 1;
      if (probeAttempt === 1) {
        firstProbeStarted();
        await firstProbeGate;
        throw new Error('should have been cancelled');
      }
      return { email: acc.email, name: 'CancelReuse', tier: 'PRO', quota: liveQuota };
    };
    const tasks = new Tasks(sandbox, () => {});
    const taskId = tasks.begin('quota-refresh', 'Test Quota', async (signal) => {
      return await mgr.refreshQuota(acc.id, async () => { throw new Error('unexpected cloud'); }, { signal });
    });
    await firstProbeReady;
    const secondCallerEnteredInFlight = waitForInFlightSubscription(acc.id);
    const concurrentCall = mgr.refreshQuota(acc.id, async () => { throw new Error('unexpected cloud'); });
    const [refreshedBySecondCaller] = await Promise.all([
      concurrentCall,
      (async () => {
        await secondCallerEnteredInFlight;
        assert.equal(tasks.cancel(taskId), true);
        releaseFirstProbe();
        await tasks.stop();
      })(),
    ]);
    assert.equal(tasks.list()[0].state, 'cancelled');
    assert.equal(refreshedBySecondCaller.quota?.models[0]?.percentage, 85);
    assert.equal(probeAttempt, 2, 'Tasks.cancel 后并发非取消请求必须剔除 inFlight 并重新探针');

    // 场景 B: 底层探针显式响应 signal 并以非 AbortError 的自定义 reason 拒绝，取消方保留真实 reason，并发非取消方重试成功
    probeAttempt = 0;
    let secondStarted;
    const secondReady = new Promise(r => { secondStarted = r; });
    const controller = new AbortController();
    mgr.probeLiveLanguageServer = async () => {
      probeAttempt += 1;
      if (probeAttempt === 1) {
        secondStarted();
        await new Promise((_, reject) => {
          controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
        });
      }
      return { email: acc.email, name: 'CancelReuse', tier: 'PRO', quota: liveQuota };
    };
    const abortedCaller = mgr.refreshQuota(acc.id, async () => { throw new Error('unexpected cloud'); }, {
      signal: controller.signal,
    });
    await secondReady;
    const secondUncancelledEnteredInFlight = waitForInFlightSubscription(acc.id);
    const uncancelledCaller = mgr.refreshQuota(acc.id, async () => { throw new Error('unexpected cloud'); });
    const [abortedSettled, uncancelledSettled] = await Promise.allSettled([
      abortedCaller,
      uncancelledCaller,
      (async () => {
        await secondUncancelledEnteredInFlight;
        controller.abort(new Error('plain custom abort error'));
      })(),
    ]);
    assert.equal(abortedSettled.status, 'rejected');
    assert.match(String(abortedSettled.reason?.message ?? abortedSettled.reason), /plain custom abort error/);
    assert.equal(uncancelledSettled.status, 'fulfilled');
    assert.equal(uncancelledSettled.value.quota?.models[0]?.percentage, 85);
    assert.equal(probeAttempt, 2);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});
