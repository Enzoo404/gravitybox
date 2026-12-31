import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, stat, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AccountsManager, MockKeychainAdapter, accountErrorCode } from '../dist/accounts.js';
import { buildLiveProbeResultFromRpc } from '../dist/account-probe.js';
import { AccountSwitchService, replaceTopicRow } from '../dist/account-switch.js';
import { ProtobufReader as Reader, ProtobufWriter as Writer } from '../dist/protobuf.js';
const execSql = (dbPath, sql) => { const d = new DatabaseSync(dbPath); try { d.exec(sql); } finally { d.close(); } };
const now = () => Math.floor(Date.now() / 1000);
const quota = pct => ({ models: [{ name: 'gemini-test', percentage: pct, percentage_known: true, reset_time: '' }], quota_groups: [{ display_name: 'Gemini', buckets: [{ bucket_id: 'gemini-5h', window: '5h', remaining_fraction: pct / 100, remaining_fraction_known: true, reset_time: '' }] }], last_updated: now(), is_forbidden: false, model_forwarding_rules: {} });
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'gb-lifecycle-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const stateDir = join(root, 'state'), profile = join(root, 'profile');
  await mkdir(join(profile, 'User', 'globalStorage'), { recursive: true });
  const db = join(profile, 'User', 'globalStorage', 'state.vscdb');
  execSql(db, "CREATE TABLE ItemTable(key TEXT PRIMARY KEY,value TEXT); INSERT INTO ItemTable VALUES('unrelated','keep'),('jetskiStateSync.agentManagerInitState','old-state');");
  const manager = new AccountsManager(stateDir);
  manager.probeLiveLanguageServer = async () => null;
  const a = await manager.upsertAccount({ email: 'a@example.test', refreshToken: 'synthetic-a', accessToken: 'synthetic-access-a', expiresIn: 3600 });
  const b = await manager.upsertAccount({ email: 'b@example.test', refreshToken: 'synthetic-b', accessToken: 'synthetic-access-b', expiresIn: 3600 });
  const keychain = new MockKeychainAdapter(); await keychain.writePassword('gemini', 'antigravity', 'old-keychain');
  return { root, stateDir, profile, db, manager, a, b, keychain };
}
const rows = async f => { const d = new DatabaseSync(f.db); try { return d.prepare('SELECT key,value FROM ItemTable ORDER BY key;').all(); } finally { d.close(); } };

test('活跃账号仅通过本机实时进程刷新，离线备用账号保留旧快照且不发起云端网络请求', async t => {
  const f = await fixture(t), before = quota(62);
  f.a.quota = before; await f.manager.saveAccount(f.a);
  f.b.quota = before; f.b.token.access_token = 'pending_refresh'; await f.manager.saveAccount(f.b);
  await f.manager.setCurrentAccount(f.a.id);

  let fetchCalls = 0;
  const noCloud = async () => { fetchCalls++; throw new Error('unexpected cloud call'); };
  f.manager.probeLiveLanguageServer = async () => buildLiveProbeResultFromRpc(
    {
      email: f.a.email,
      paidTier: { id: 'PRO' },
      cascadeModelConfigData: { clientModelConfigs: [{ modelId: 'gemini-test', label: 'Gemini Test', quotaInfo: { remainingFraction: 0.24 } }] },
    },
    { groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.24 }] }] },
  );

  const fresh = await f.manager.refreshQuota(f.a.id, noCloud);
  assert.equal(fetchCalls, 0);
  assert.equal(fresh.quota.models[0].percentage, 24);
  assert.equal(fresh.quota.source, 'live');
  assert.equal((await f.manager.loadIndex()).current_account_id, f.a.id);

  const oldQuota = JSON.parse(JSON.stringify(fresh.quota));
  f.manager.probeLiveLanguageServer = async () => null;
  f.manager.detectCurrentAntigravityEmail = async () => null;
  await assert.rejects(f.manager.refreshQuota(f.a.id, noCloud), err => accountErrorCode(err) === 'missing_oauth_client');
  assert.deepEqual((await f.manager.getAccount(f.a.id)).quota, oldQuota);

  await assert.rejects(f.manager.refreshQuota(f.b.id, noCloud), err => accountErrorCode(err) === 'missing_oauth_client');
  assert.deepEqual((await f.manager.getAccount(f.b.id)).quota, before);

  f.manager.probeLiveLanguageServer = async () => buildLiveProbeResultFromRpc(
    {
      email: f.a.email,
      paidTier: { id: 'PRO' },
      cascadeModelConfigData: { clientModelConfigs: [{ modelId: 'gemini-test', label: 'Gemini Test', quotaInfo: { remainingFraction: 0.55 } }] },
    },
    { groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.55 }] }] },
  );
  const result = await f.manager.refreshAllQuotas(noCloud);
  assert.equal(fetchCalls, 0);
  assert.equal(result.failures.length, 0);
  assert.equal(result.accounts.length, 1);
  assert.equal(result.skippedStandby, 1);
  assert.equal((await f.manager.getAccount(f.a.id)).quota.models[0].percentage, 55);
  assert.deepEqual((await f.manager.getAccount(f.b.id)).quota, before);
});

test('未知配额不会变成100%，Argon不覆盖Gemini，未知或过期配额不参与切换', async t => {
  const f = await fixture(t); assert.equal(f.manager.getAccountQuotaOverview(f.a).geminiFiveHourRemaining, null);
  const fused = f.manager.fuseQuota({ models: { 'gemini-flash': { quotaInfo: { remainingFraction: 1 } }, 'gemini-4-argon': { quotaInfo: { remainingFraction: 1 } } } }, { groups: [
    { displayName: 'Gemini 4 Argon', buckets: [{ bucketId: 'argon-week', window: 'weekly', remainingFraction: .8 }] },
    { displayName: 'Gemini', buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: .2 }] },
  ] });
  assert.equal(fused.models[0].percentage, 20); assert.equal(fused.models[1].percentage, 80);
  f.a.quota = quota(100); f.a.quota.models[0].percentage_known = false; f.a.quota.quota_groups = []; assert.equal(f.manager.getAccountRemaining(f.a), null);
  f.a.quota = quota(100); f.a.quota.last_updated = now() - 1000; assert.equal(f.manager.getAccountRemaining(f.a), null);
  f.a.quota = { ...quota(10), quota_groups: [] }; assert.equal(f.manager.getAccountQuotaOverview(f.a).geminiWeeklyRemaining, null);
});

test('添加凭据必须核实Google邮箱；未核实不落盘，失败不会泄漏响应内容', async t => {
  const f = await fixture(t);
  await assert.rejects(f.manager.addAccountWithRefreshToken('bad', async () => new Response('secret-error', { status: 400 })), e => !e.message.includes('secret-error'));
  assert.equal((await f.manager.loadIndex()).accounts.length, 2);
  const acc = await f.manager.addAccountWithRefreshToken('synthetic-refresh', async url => Response.json(url.includes('/token') ? { access_token: 'verified-access', expires_in: 3600 } : { email: 'new@example.test', verified_email: true, name: 'New' }));
  assert.equal(acc.email, 'new@example.test'); assert.equal((await f.manager.loadIndex()).current_account_id, f.a.id);
});

test('切号事务同步SQLite、钥匙串与本机索引，保留其他数据并可撤销', async t => {
  const f = await fixture(t), before = await rows(f);
  const original = { index: await readFile(join(f.stateDir, 'accounts.json'), 'utf8') };
  const unrelatedTopic = replaceTopicRow(undefined, 'other-sentinel', Writer.encodeString(1, 'keep-row'));
  execSql(f.db, `INSERT INTO ItemTable VALUES('antigravityUnifiedStateSync.oauthToken','${unrelatedTopic}');`);
  const service = new AccountSwitchService(f.manager, { ...f, isRunning: async () => false });
  await service.switchAccount(f.b.id);
  const written = Object.fromEntries((await rows(f)).map(r => [r.key, r.value]));
  assert.equal(written.unrelated, 'keep'); assert.equal(written['jetskiStateSync.agentManagerInitState'], undefined);
  const topic = Buffer.from(written['antigravityUnifiedStateSync.oauthToken'], 'base64');
  assert.ok(topic.includes(Buffer.from('other-sentinel'))); assert.ok(topic.includes(Buffer.from('oauthTokenInfoSentinelKey')));
  const us = Reader.findField(Buffer.from(written['antigravityUnifiedStateSync.userStatus'], 'base64'), 1);
  const payload = Buffer.from(Reader.findString(Reader.findField(us, 2), 1), 'base64'); assert.equal(Reader.findString(payload, 7), f.b.email);
  assert.equal((await f.manager.loadIndex()).current_account_id, f.b.id);
  const appSupportDir = join(f.root, 'ApplicationSupport'), currentDb = join(appSupportDir, 'Antigravity', 'User', 'globalStorage', 'state.vscdb');
  await mkdir(join(appSupportDir, 'Antigravity', 'User', 'globalStorage'), { recursive: true }); await copyFile(f.db, currentDb);
  const readback = new AccountsManager(join(f.root, 'readback'));
  const saved = await readback.saveCurrentAccount({ homeDir: f.root, appSupportDir, keychain: new MockKeychainAdapter() });
  assert.equal(saved.email, f.b.email); assert.equal(saved.token.refresh_token, f.b.token.refresh_token);
  const journal = join(f.stateDir, 'account-switch-journal-stable.json');
  if (process.platform !== 'win32') assert.equal((await stat(journal)).mode & 0o777, 0o600);
  await service.rollback();
  assert.equal(await f.keychain.readPassword('gemini', 'antigravity'), 'old-keychain'); assert.equal(await readFile(join(f.stateDir, 'accounts.json'), 'utf8'), original.index);
  assert.deepEqual((await rows(f)).filter(r => r.key !== 'antigravityUnifiedStateSync.oauthToken'), before);
});

test('Antigravity运行时切号零写入；钥匙串失败与写入期间重开会完整回滚', async t => {
  const f = await fixture(t), before = await rows(f), index = await readFile(join(f.stateDir, 'accounts.json'), 'utf8');
  const blocked = new AccountSwitchService(f.manager, { ...f, isRunning: async () => true });
  await assert.rejects(blocked.switchAccount(f.b.id), /手动退出/); assert.deepEqual(await rows(f), before);
  const write = f.keychain.writePassword.bind(f.keychain); let fail = true;
  f.keychain.writePassword = async (...args) => { if (fail) { fail = false; throw new Error('fixture failure'); } return write(...args); };
  const service = new AccountSwitchService(f.manager, { ...f, isRunning: async () => false });
  await assert.rejects(service.switchAccount(f.b.id), /fixture failure/);
  assert.deepEqual(await rows(f), before); assert.equal(await readFile(join(f.stateDir, 'accounts.json'), 'utf8'), index);
  let guards = 0;
  const reopened = new AccountSwitchService(f.manager, { ...f, isRunning: async () => ++guards === 3 });
  await assert.rejects(reopened.switchAccount(f.b.id), /手动退出/);
  assert.deepEqual(await rows(f), before); assert.equal(await readFile(join(f.stateDir, 'accounts.json'), 'utf8'), index); assert.equal(await f.keychain.readPassword('gemini', 'antigravity'), 'old-keychain');
});

test('外部修改索引文件时停止回滚并保留恢复记录', async t => {
  const f = await fixture(t), before = await rows(f);
  const indexPath = join(f.stateDir, 'accounts.json');
  const service = new AccountSwitchService(f.manager, { ...f, isRunning: async () => false });
  const write = f.keychain.writePassword.bind(f.keychain);
  f.keychain.writePassword = async (...args) => { await writeFile(indexPath, '{"changed":"externally"}'); await write(...args); };
  await assert.rejects(service.switchAccount(f.b.id), /恢复被外部变化阻止/);
  assert.equal(await readFile(indexPath, 'utf8'), '{"changed":"externally"}'); assert.deepEqual(await rows(f), before);
});

test('备用账号绝不串号继承Live Language Server配额，仅严格对齐邮箱才复用', async t => {
  const f = await fixture(t);
  f.manager.probeLiveLanguageServer = async () => ({
    email: 'current-live@example.test',
    name: 'Live User',
    tier: 'PRO',
    quota: quota(95),
  });

  // 1. 无邮箱账号绝不能继承 live 配额
  const noEmail = await f.manager.upsertAccount({ email: 'c@example.test', refreshToken: 'tok-c', accessToken: 'acc-c', expiresIn: 3600 });
  const noEmailAcc = await f.manager.getAccount(noEmail.id);
  noEmailAcc.email = '';
  await f.manager.saveAccount(noEmailAcc);

  let cloudCalled = false;
  const mockCloud = async () => {
    cloudCalled = true;
    throw new Error('unexpected cloud call');
  };

  await assert.rejects(
    f.manager.refreshQuota(noEmail.id, mockCloud),
    err => accountErrorCode(err) === 'missing_oauth_client'
  );
  assert.equal(cloudCalled, false, '无邮箱账号不得继承 Live 配额也不得直连云端');

  // 2. 邮箱不同账号（如 f.b: b@example.test）也不得继承 Live 配额
  cloudCalled = false;
  await assert.rejects(
    f.manager.refreshQuota(f.b.id, mockCloud),
    err => accountErrorCode(err) === 'missing_oauth_client'
  );
  assert.equal(cloudCalled, false);

  // 3. 邮箱严格匹配的账号才允许读取 Live 配额
  const liveMatch = await f.manager.upsertAccount({ email: 'current-live@example.test', refreshToken: 'tok-live', accessToken: 'acc-live', expiresIn: 3600 });
  cloudCalled = false;
  const refreshedLive = await f.manager.refreshQuota(liveMatch.id, mockCloud);
  assert.equal(cloudCalled, false, '邮箱严格匹配应命中 1ms Live 探查，无需调用 Cloud API');
  assert.equal(refreshedLive.quota.source, 'live');
  assert.equal(refreshedLive.quota.models[0].percentage, 95);
});

test('离线备用账号直接刷新不发 HTTP 请求并保留 current_account_id', async t => {
  const f = await fixture(t);
  let httpCalls = 0;
  await assert.rejects(
    f.manager.refreshQuota(f.b.id, async () => { httpCalls++; return new Response('Not found', { status: 404 }); }),
    err => accountErrorCode(err) === 'missing_oauth_client'
  );
  assert.equal(httpCalls, 0);
  assert.equal((await f.manager.loadIndex()).current_account_id, f.a.id);
});

test('并发刷新单飞防重（Single Flight）、并发修改备注防丢更新与凭据轮转围栏', async t => {
  const f = await fixture(t);
  f.b.custom_label = '初始备注';
  await f.manager.saveAccount(f.b);

  let probeCalls = 0;
  let delayedResolve;
  const livePromise = new Promise(res => { delayedResolve = res; });

  f.manager.probeLiveLanguageServer = async () => {
    probeCalls++;
    await livePromise;
    return buildLiveProbeResultFromRpc(
      {
        email: f.b.email,
        paidTier: { id: 'PRO' },
        cascadeModelConfigData: { clientModelConfigs: [{ modelId: 'gemini-test', label: 'Gemini Test', quotaInfo: { remainingFraction: 1 } }] },
      },
      { groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.88 }] }] },
    );
  };
  const fetchImpl = async () => { throw new Error('unexpected cloud call'); };

  // 1. 同时发起 3 个并发刷新调用
  const p1 = f.manager.refreshQuota(f.b.id, fetchImpl);
  const p2 = f.manager.refreshQuota(f.b.id, fetchImpl);
  const p3 = f.manager.refreshQuota(f.b.id, fetchImpl);

  // 2. 在探测挂起期间，用户并发修改了备注
  const mid = await f.manager.getAccount(f.b.id);
  mid.custom_label = '并发保存的新备注';
  await f.manager.saveAccount(mid);

  // 3. 释放探测调用
  delayedResolve();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

  // 验证 Single Flight 合并防重
  assert.equal(probeCalls, 1, '并发刷新必须共享单飞探测');
  assert.equal(r1.id, r2.id);
  assert.equal(r2.id, r3.id);

  // 验证并发备注保留：刷新结果保存时绝不覆盖期间用户新增的备注
  const finalAcc = await f.manager.getAccount(f.b.id);
  assert.equal(finalAcc.custom_label, '并发保存的新备注');
  assert.equal(finalAcc.quota.models[0].percentage, 88);

  // 4. 验证凭据轮转抢占保护：若刷新期间账号凭据被其他流程重置，拒绝覆盖以防数据污染
  const staleAccount = JSON.parse(JSON.stringify(finalAcc));
  finalAcc.token.refresh_token = 'brand-new-external-token';
  await f.manager.saveAccount(finalAcc);

  await assert.rejects(
    f.manager.saveRefreshedAccount(staleAccount, 'stale-token'),
    /账号凭据已更新，停止覆盖新的登录记录/
  );
});

test('saveRefreshedAccount 读写间隙若发生并发备注编辑，不能丢失更新覆盖为 old', async t => {
  const f = await fixture(t);
  const acc = await f.manager.upsertAccount({
    email: 'gap-label@example.test',
    refreshToken: 'tok-gap-label',
    customLabel: 'old',
  });

  const refreshedSnapshot = {
    ...acc,
    quota: quota(66),
    token: { ...acc.token, access_token: 'new-cloud-tok' },
  };

  let pauseGateResolve;
  const pauseGate = new Promise(r => { pauseGateResolve = r; });
  let gapReachedResolve;
  const gapReached = new Promise(r => { gapReachedResolve = r; });

  const originalSaveAccount = f.manager.saveAccount.bind(f.manager);
  let intercepted = false;
  f.manager.saveAccount = async (target) => {
    if (!intercepted && target.id === acc.id) {
      intercepted = true;
      // 已在 saveRefreshedAccount 中读出 latest，拦截在此间隙
      gapReachedResolve();
      await pauseGate;
    }
    return originalSaveAccount(target);
  };

  const refreshPromise = f.manager.saveRefreshedAccount(refreshedSnapshot, acc.token.refresh_token);
  await gapReached;

  // 在读写间隙中，用户并发通过 upsertAccount 将 custom_label 修改为 new
  await f.manager.upsertAccount({
    id: acc.id,
    email: acc.email,
    customLabel: 'new',
  });

  // 释放挂起的写入
  pauseGateResolve();
  await refreshPromise;

  const finalAcc = await f.manager.getAccount(acc.id);
  assert.equal(finalAcc.custom_label, 'new', '读写间隙中修改的备注 new 绝不能被覆盖为 old');
});

test('saveRefreshedAccount 读写间隙若发生凭据轮转/重新认证，不能覆盖较新凭据', async t => {
  const f = await fixture(t);
  const acc = await f.manager.upsertAccount({
    email: 'gap-reauth@example.test',
    refreshToken: 'tok-initial',
  });

  const refreshedSnapshot = {
    ...acc,
    quota: quota(77),
    token: { ...acc.token, access_token: 'tok-initial-access' },
  };

  let pauseGateResolve;
  const pauseGate = new Promise(r => { pauseGateResolve = r; });
  let gapReachedResolve;
  const gapReached = new Promise(r => { gapReachedResolve = r; });

  const originalSaveAccount = f.manager.saveAccount.bind(f.manager);
  let intercepted = false;
  f.manager.saveAccount = async (target) => {
    if (!intercepted && target.id === acc.id) {
      intercepted = true;
      gapReachedResolve();
      await pauseGate;
    }
    return originalSaveAccount(target);
  };

  const refreshPromise = f.manager.saveRefreshedAccount(refreshedSnapshot, 'tok-initial');
  await gapReached;

  // 在间隙中，该账号重新认证换成了较新的 refresh_token
  const latestBeforeReauth = await f.manager.getAccount(acc.id);
  latestBeforeReauth.token.refresh_token = 'tok-brand-new-rotated';
  await originalSaveAccount(latestBeforeReauth);

  pauseGateResolve();
  // 必须抛出冲突异常，拒绝写入旧快照覆盖较新凭据
  await assert.rejects(
    refreshPromise,
    /账号凭据已更新，停止覆盖新的登录记录/
  );

  const finalAcc = await f.manager.getAccount(acc.id);
  assert.equal(finalAcc.token.refresh_token, 'tok-brand-new-rotated');
});

test('并发账号保存不丢失 index summaries', async t => {
  const f = await fixture(t);
  const acc1 = await f.manager.upsertAccount({ email: 'c1@example.test', refreshToken: 'tok-1', customLabel: 'label-1' });
  const acc2 = await f.manager.upsertAccount({ email: 'c2@example.test', refreshToken: 'tok-2', customLabel: 'label-2' });

  // 并发修改两个账号的 custom_label
  const p1 = f.manager.saveAccount({ ...acc1, custom_label: 'updated-label-1' });
  const p2 = f.manager.saveAccount({ ...acc2, custom_label: 'updated-label-2' });
  await Promise.all([p1, p2]);

  const index = await f.manager.loadIndex();
  const summary1 = index.accounts.find(a => a.id === acc1.id);
  const summary2 = index.accounts.find(a => a.id === acc2.id);

  assert.equal(summary1?.custom_label, 'updated-label-1');
  assert.equal(summary2?.custom_label, 'updated-label-2');
});




test('仅有 Gemini 每周配额时保留真实每周值，五小时保持未知且不伪造窗口，Starter订阅映射为FREE', async t => {
  const f = await fixture(t);
  f.manager.probeLiveLanguageServer = async () => buildLiveProbeResultFromRpc(
    {
      email: f.a.email,
      userTier: { name: 'Antigravity Starter Quota' },
      cascadeModelConfigData: { clientModelConfigs: [{ modelId: 'gemini-test', quotaInfo: { remainingFraction: 1 } }] },
    },
    { groups: [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.73 }] }] },
  );
  const fresh = await f.manager.refreshQuota(f.a.id, async () => { throw new Error('unexpected cloud call'); });
  const q = f.manager.getAccountQuotaOverview(fresh);
  assert.equal(q.geminiWeeklyRemaining, 73);
  assert.equal(q.geminiFiveHourRemaining, null);
  assert.equal(fresh.quota_refresh_error, null);
  assert.equal(q.subscriptionTier, 'FREE');
});
