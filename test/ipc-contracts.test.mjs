import test, { after, before } from "node:test";
import { describe as describeContractGroup } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { createConnection, createServer as createNetServer } from "node:net";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { AccountsManager } from "../dist/accounts.js";
import { canonicalPayload, IdempotencyStore } from "../dist/ipc-idempotency.js";
import { promisify } from "node:util";
import { ProtobufWriter } from "../dist/protobuf.js";
import {
  cleanupIpcSession,
  createWindowsIpcSession,
  isWindows,
  resolveClientIpcTarget,
  writeIpcSession,
} from "../dist/platform/index.js";
import { sendBackendRpc, sqliteExec, stopBackendChild } from "./helpers/ipc.mjs";
import { rmRetry } from "./helpers/sandbox.mjs";

// Fixture state and hooks are scoped to this group; child cases run serially.
describeContractGroup("IPC 契约 · audit-p1-backend", { concurrency: false }, async () => {

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const BUCKET_RESET_MS = 4 * 60 * 60 * 1000 + 19 * 60 * 1000; // 4h19m

function seededQuota(nowMs, { percentage = 80, gemini = true, claude = false } = {}) {
  const reset = new Date(nowMs + BUCKET_RESET_MS).toISOString();
  const groups = [];
  const bucket = (id, window) => ({ bucket_id: id, window, remaining_fraction: percentage / 100, remaining_fraction_known: true, reset_time: reset });
  if (gemini) groups.push({ display_name: 'Gemini', buckets: [bucket('gemini-5h', '5h'), bucket('gemini-week', 'week')] });
  if (claude) groups.push({ display_name: 'Claude/GPT', buckets: [bucket('claude-week', 'week')] });
  return {
    models: [
      { name: 'gemini-3.8-flash', percentage, percentage_known: true, reset_time: reset },
      ...(claude ? [{ name: 'claude-opus-4-6', percentage, percentage_known: true, reset_time: reset }] : []),
    ],
    quota_groups: groups,
    last_updated: Math.floor(nowMs / 1000),
    is_forbidden: false,
    model_forwarding_rules: {},
    subscription_tier: 'PRO',
    source: 'live',
  };
}

async function makeManager() {
  const dir = await mkdtemp(join(tmpdir(), 'gb-audit-p1-'));
  return { dir, mgr: new AccountsManager(dir) };
}

// ---------- C01/C02：IPC 只读推荐不切号，且返回体不含 token ----------

async function exchange(directory, request, { timeout = 10000 } = {}) {
  const target = await resolveClientIpcTarget(directory);
  if (!target) throw new Error('IPC target unavailable');
  const payload = target.authToken ? { ...request, authToken: target.authToken } : request;
  return new Promise((resolve, reject) => {
    const socket = createConnection(target.endpoint);
    let value = '';
    let settled = false;
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      error ? reject(error) : resolve(value);
    };
    const timer = setTimeout(() => { finish(new Error('IPC 超时')); }, timeout);
    timer.unref?.();
    socket.on('connect', () => socket.write(JSON.stringify(payload) + '\n'));
    socket.on('data', chunk => { value += chunk; if (value.includes('\n')) finish(); });
    socket.on('error', finish);
    const onClose = () => {
      if (settled) return;
      if (value.includes('\n')) finish();
      else finish(new Error('IPC 连接在完整换行响应前关闭'));
    };
    socket.on('end', onClose);
    socket.on('close', onClose);
  });
}

async function startBackend(directory) {
  const child = spawn(process.execPath, [
    fileURLToPath(new URL('../dist/main.js', import.meta.url)),
    '--state-dir', directory,
    '--app', '/nonexistent',
    '--profile', join(directory, 'profile'),
    '--home-dir', join(directory, 'home'),
    '--app-support-dir', join(directory, 'appsupport'),
    '--gemini-dir', join(directory, 'gemini'),
  ], { stdio: ['ignore', 'ignore', 'pipe'], env:{...process.env,GRAVITYBOX_PROBE_LS:'false'} });
  let stderr = '';
  child.stderr.on('data', bytes => { stderr += String(bytes); });
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const reply = JSON.parse((await exchange(directory, { command: 'status', includeTasks: false })).split('\n')[0]);
      if (reply.ok) return { child, stderr: () => stderr };
    } catch {}
    await sleep(80);
  }
  child.kill();
  throw new Error(`后台未在时限内启动: ${stderr.slice(0, 400)}`);
}

test('C01/C02: auto_switch_best 默认只读、execute 需确认，IPC 响应不含任何 token', async () => {
  const { dir, mgr } = await makeManager();
  const nowMs = Date.now();
  const secretAccess = 'SECRET_ACCESS_TOKEN_DO_NOT_LEAK_AAA';
  const secretRefresh = 'SECRET_REFRESH_TOKEN_DO_NOT_LEAK_BBB';
  const secretId = 'SECRET_ID_TOKEN_DO_NOT_LEAK_CCC';
  try {
    const current = await mgr.upsertAccount({
      email: 'active@example.test', refreshToken: secretRefresh, accessToken: secretAccess,
      idToken: secretId, expiresIn: 3600,
    });
    current.quota = seededQuota(nowMs, { percentage: 5 });
    await mgr.saveAccount(current);
    const candidate = await mgr.upsertAccount({
      email: 'candidate@example.test', refreshToken: 'SECRET_REFRESH_CANDIDATE_DDD',
      accessToken: 'SECRET_ACCESS_CANDIDATE_EEE', expiresIn: 3600,
    });
    candidate.quota = seededQuota(nowMs, { percentage: 90 });
    await mgr.saveAccount(candidate);
    await mgr.setCurrentAccount(current.id, 'app');
    await mgr.setAutoSwitchConfig({ enabled: true, reserve_percentage: 10, candidate_min_percentage: 30 });

    const backend = await startBackend(dir);
    try {
      // 1) 默认（无 execute）只读：不得切号、不得返回 token。
      const rawDefault = (await exchange(dir, { command: 'auto_switch_best' })).split('\n')[0];
      for (const secret of [secretAccess, secretRefresh, secretId, 'SECRET_REFRESH_CANDIDATE_DDD', 'SECRET_ACCESS_CANDIDATE_EEE']) {
        assert.equal(rawDefault.includes(secret), false, `默认推荐响应不得包含凭据 ${secret.slice(0, 18)}…`);
      }
      for (const key of ['access_token', 'refresh_token', 'id_token']) {
        assert.equal(rawDefault.includes(key), false, `默认推荐响应不得出现字段 ${key}`);
      }
      const replyDefault = JSON.parse(rawDefault);
      assert.equal(replyDefault.ok, true);
      assert.equal(replyDefault.preview, true);
      assert.equal(replyDefault.executed, false);
      assert.equal(replyDefault.currentAccount.token, undefined);
      assert.equal(replyDefault.bestCandidate.token, undefined);
      assert.ok(replyDefault.currentAccount.email, '投影必须保留 native 需要的 email');
      assert.ok(replyDefault.currentAccount.quota, '投影必须保留 native 需要的 quota');

      // 2) 老调用方式 preview:true 仍然兼容且只读。
      const replyPreview = JSON.parse((await exchange(dir, { command: 'auto_switch_best', preview: true })).split('\n')[0]);
      assert.equal(replyPreview.ok, true);
      assert.equal(replyPreview.preview, true);
      assert.equal(replyPreview.executed, false);

      // 3) execute:true 缺少 confirmed:true：必须拒绝且不产生切号记录。
      const replyExecute = JSON.parse((await exchange(dir, { command: 'auto_switch_best', execute: true })).split('\n')[0]);
      assert.equal(replyExecute.ok, false);
      assert.match(replyExecute.error, /确认/);

      // 4) 只读命令的副作用为 0：没有切号 journal，索引仍指向原账号。
      await assert.rejects(readFile(join(dir, 'account-switch-journal-stable.json'), 'utf8'), /ENOENT/);
      const index = JSON.parse(await readFile(join(dir, 'accounts.json'), 'utf8'));
      assert.equal(index.current_account_id, current.id, '只读推荐不得修改当前账号');

      // 5) account_get 同样必须投影去 token。
      const rawGet = (await exchange(dir, { command: 'account_get', id: current.id })).split('\n')[0];
      assert.equal(rawGet.includes(secretAccess), false);
      assert.equal(rawGet.includes(secretRefresh), false);
      assert.equal(rawGet.includes(secretId), false);
      const replyGet = JSON.parse(rawGet);
      assert.equal(replyGet.ok, true);
      assert.equal(replyGet.account.token, undefined);
      assert.equal(replyGet.account.email, 'active@example.test');
    } finally {
      await stopBackendChild(backend.child);
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {});
  }
});

test('v1.3.0 IPC 契约: usage_summary custom 区间/速度/思考档 与 account_delete 防泄露校验', async () => {
  const { dir, mgr } = await makeManager();
  const nowMs = Date.now();
  const s1Acc = 'SECRET_V130_ACCESS_AAA';
  const s1Ref = 'SECRET_V130_REFRESH_BBB';
  const s2Acc = 'SECRET_V130_ACCESS_CCC';
  const s2Ref = 'SECRET_V130_REFRESH_DDD';
  try {
    const acc1 = await mgr.upsertAccount({
      email: 'primary-contract@example.test',
      name: 'Primary',
      refreshToken: s1Ref,
      accessToken: s1Acc,
      idToken: 'SECRET_V130_ID_1',
      expiresIn: 3600,
    });
    acc1.quota = seededQuota(nowMs, { percentage: 75, gemini: true, claude: true });
    await mgr.saveAccount(acc1);
    const acc2 = await mgr.upsertAccount({
      email: 'standby-contract@example.test',
      name: 'Standby',
      refreshToken: s2Ref,
      accessToken: s2Acc,
      idToken: 'SECRET_V130_ID_2',
      expiresIn: 3600,
    });
    acc2.quota = seededQuota(nowMs, { percentage: 60, gemini: true, claude: false });
    await mgr.saveAccount(acc2);
    await mgr.setCurrentAccount(acc1.id, 'app');

    const backend = await startBackend(dir);
    try {
      const customValidRaw = (await exchange(dir, {
        command: 'usage_summary',
        period: 'custom',
        startDate: '2026-11-20',
        endDate: '2026-11-26',
      })).split('\n')[0];
      const customValid = JSON.parse(customValidRaw);
      assert.equal(customValid.ok, true);
      assert.equal(customValid.period, 'custom');
      assert.equal(customValid.customRange?.startDate, '2026-11-20');
      assert.equal(customValid.customRange?.endDate, '2026-11-26');
      assert.equal(Array.isArray(customValid.byModelEffort), true);
      assert.equal(typeof customValid.hasThinkingEffortVariants, 'boolean');
      assert.equal('avgOutputTps' in customValid.summary, true);
      assert.equal('medianOutputTps' in customValid.summary, true);
      assert.equal('speedSampleCount' in customValid.summary, true);
      assert.equal('speedOutputTokens' in customValid.summary, true);
      assert.equal('speedDurationSeconds' in customValid.summary, true);

      const customInvalidRaw = (await exchange(dir, {
        command: 'usage_summary',
        period: 'custom',
        startDate: '2026-11-26',
        endDate: '2026-11-20',
      })).split('\n')[0];
      const customInvalid = JSON.parse(customInvalidRaw);
      assert.equal(customInvalid.ok, false);
      assert.ok(typeof customInvalid.error === 'string' && customInvalid.error.length > 0);

      const dashRaw = (await exchange(dir, { command: 'dashboard_summary' })).split('\n')[0];
      for (const secret of [s1Acc, s1Ref, s2Acc, s2Ref, 'access_token', 'refresh_token', 'id_token']) {
        assert.equal(dashRaw.includes(secret), false, `dashboard_summary 不得泄露 ${secret}`);
      }
      const dashRes = JSON.parse(dashRaw);
      assert.equal(dashRes.ok, true);

      const listRaw = (await exchange(dir, { command: 'account_list' })).split('\n')[0];
      for (const secret of [s1Acc, s1Ref, s2Acc, s2Ref, 'access_token', 'refresh_token', 'id_token']) {
        assert.equal(listRaw.includes(secret), false, `account_list 不得泄露 ${secret}`);
      }
      const listRes = JSON.parse(listRaw);
      assert.equal(listRes.ok, true);
      assert.equal(Array.isArray(listRes.accounts), true);

      const delRes = JSON.parse((await exchange(dir, { command: 'account_delete', id: acc2.id })).split('\n')[0]);
      assert.equal(delRes.ok, true);
      const afterDelList = JSON.parse((await exchange(dir, { command: 'account_list' })).split('\n')[0]);
      assert.equal(afterDelList.ok, true);
      assert.equal(
        afterDelList.accounts.some(a => a.email === 'standby-contract@example.test'),
        false,
        '删除 acc2 后 account_list 不得返回已删邮箱',
      );
    } finally {
      await stopBackendChild(backend.child);
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {});
  }
});
});

// Fixture state and hooks are scoped to this group; child cases run serially.
describeContractGroup("IPC 契约 · optimization-20261023", { concurrency: false }, async () => {

test('幂等性保留所有业务id，传输requestId可变，异目标必须冲突', () => {
  assert.deepEqual(canonicalPayload({requestId:'one',idempotencyKey:'k',id:'a',data:{id:'nested'}}),canonicalPayload({requestId:'two',idempotencyKey:'k',id:'a',data:{id:'nested'}}));
  assert.notDeepEqual(canonicalPayload({id:'a'}),canonicalPayload({id:'b'}));
  assert.notDeepEqual(canonicalPayload({data:{id:'a'}}),canonicalPayload({data:{id:'b'}}));
  const store=new IdempotencyStore();assert.equal(store.reserve('k','account-a',()=>{}),'owner');assert.equal(store.reserve('k','account-b',()=>{}),'conflict');
});

test('P1-45: IdempotencyStore 超时淘汰未完成条目时同步唤醒 waiters 返回超时错误，避免永久挂起', () => {
  const store = new IdempotencyStore();
  const realNow = Date.now;
  let clock = 1_000_000;
  Date.now = () => clock;
  try {
    assert.equal(store.reserve('slow-key', 'fp-1', () => {}), 'owner');
    const waiterReplies = [];
    assert.equal(store.reserve('slow-key', 'fp-1', r => waiterReplies.push(r)), 'waiting');
    assert.equal(waiterReplies.length, 0);

    // 推进超过 125s 的未完成淘汰窗口，再触发一次 reserve 清理过期项
    clock += 126_000;
    const timeoutPayload = { ok: false, error: '请求超时' };
    assert.equal(store.reserve('other-key', 'fp-2', () => {}, timeoutPayload), 'owner');
    assert.equal(waiterReplies.length, 1, '超时淘汰时必须立即回调挂起的 waiter');
    assert.deepEqual(waiterReplies[0], timeoutPayload);
  } finally {
    Date.now = realNow;
  }
});
});

// Fixture state and hooks are scoped to this group; child cases run serially.
describeContractGroup("IPC 契约 · v090-engines", { concurrency: false }, async () => {
const _execFileAsync = promisify(execFile);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function until(fn, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await sleep(30);
  }
  throw new Error('等待超时');
}

function rpc(directory, payload) {
  return sendBackendRpc(directory, payload, { timeoutMs: 10000 });
}

// -------------------------------------------------------------
// 4. IPC 指令全面集成测试 (通过启动子进程验证新 IPC Action)
// -------------------------------------------------------------
test('Main IPC 集成测试: 0.9.0 账号管理、额度策略、Token 用量与四端检测接口', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gb-ipc-090-'));

  const mockGeminiDir = join(directory, 'gemini');
  const mockHomeDir = join(directory, 'home');
  const mockAppSupportDir = join(directory, 'app-support');
  await mkdir(mockGeminiDir, { recursive: true });
  await mkdir(mockHomeDir, { recursive: true });
  await mkdir(mockAppSupportDir, { recursive: true });

  // 1. 注入沙箱真实会话数据库，产生真实 Token 用量
  const mockConvDir = join(mockGeminiDir, 'antigravity', 'conversations');
  await mkdir(mockConvDir, { recursive: true });
  const mockDbPath = join(mockConvDir, 'ipc-metrics.db');
  const nowSec = Math.floor(Date.now() / 1000);
  const f19 = ProtobufWriter.encodeString(19, 'gemini-3.8-flash');
  const uMsg = Buffer.concat([
    ProtobufWriter.encodeVarintField(1, 1318),
    ProtobufWriter.encodeVarintField(2, 600),
    ProtobufWriter.encodeVarintField(3, 800),
    ProtobufWriter.encodeVarintField(5, 1200),
  ]);
  const f4 = ProtobufWriter.encodeLengthDelimited(4, uMsg);
  const tInner = ProtobufWriter.encodeLengthDelimited(4, ProtobufWriter.encodeVarintField(1, nowSec));
  const f9 = ProtobufWriter.encodeLengthDelimited(9, tInner);
  const genBlob = ProtobufWriter.encodeLengthDelimited(1, Buffer.concat([f19, f4, f9]));

  sqliteExec(
    mockDbPath,
    `CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB, status INTEGER, step_payload BLOB);
     CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
     INSERT INTO gen_metadata (idx, data) VALUES (1, X'${genBlob.toString('hex')}');`
  );

  // 2. 注入沙箱独立凭据，供 account_save_current 提取
  const standaloneDir = join(mockHomeDir, '.gemini');
  await mkdir(standaloneDir, { recursive: true });
  await writeFile(
    join(standaloneDir, 'jetski-standalone-oauth-token'),
    JSON.stringify({
      token: {
        access_token: 'ipc-current-acc-token',
        refresh_token: '1//ipc-current-ref-token',
        expires_in: 3600,
        expiry_timestamp: nowSec + 3600,
        email: 'ipc-current@antigravity.test',
      },
    })
  );

  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL('../dist/main.js', import.meta.url)),
      '--state-dir',
      directory,
      '--app',
      '/nonexistent',
      '--profile',
      join(directory, 'profile'),
      '--gemini-dir',
      mockGeminiDir,
      '--home-dir',
      mockHomeDir,
      '--app-support-dir',
      mockAppSupportDir,
    ],
    {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: {
        ...process.env,
        GRAVITYBOX_PROBE_LS: 'false',
        GRAVITYBOX_PRICING_FEED_URL: 'http://127.0.0.1:1/unreachable-pricing-feed.json',
      },
    }
  );

  let errors = '';
  child.stderr.on('data', b => {
    errors += b;
  });

  try {
    await until(async () => {
      try {
        return (await rpc(directory, { command: 'status' })).ok;
      } catch {
        return false;
      }
    });

    // 1. 测试扩展后的 dashboard_summary
    const summary = await rpc(directory, { command: 'dashboard_summary' });
    assert.equal(summary.ok, true);
    assert.equal(summary.dictionary, undefined);
    assert.ok(summary.accounts);
    assert.equal(typeof summary.accounts.total, 'number');
    assert.equal(typeof summary.accounts.activeEmail, 'string');
    assert.equal(typeof summary.accounts.activeTier, 'string');
    assert.equal(typeof summary.accounts.resetTime, 'string');
    assert.equal(summary.accounts.geminiFiveHourRemaining, null);
    assert.equal(summary.accounts.geminiWeeklyRemaining, null);
    assert.equal(summary.accounts.claudeFiveHourRemaining, null);
    assert.equal(summary.accounts.claudeWeeklyRemaining, null);
    assert.equal(summary.accounts.argonWeeklyRemaining, null);
    assert.ok(summary.usage);
    assert.equal(summary.sync, undefined);
    // 门禁整改验证：验证非零 Token 与 5 桶配额数组
    assert.ok(summary.usage.todayTokens > 0);
    assert.ok(summary.usage.totalTokens > 0);
    assert.ok(Array.isArray(summary.accounts.quotaGroups));
    assert.ok(Array.isArray(summary.accounts.models));

    // 1.1 测试 account_save_current (从沙箱注入的 jetski-standalone-oauth-token 自动提取并保存)
    const saveCurrRes = await rpc(directory, { command: 'account_save_current' });
    assert.equal(saveCurrRes.ok, true);
    assert.equal(saveCurrRes.account.email, 'ipc-current@antigravity.test');

    // 2. 测试 account_upsert 与 account_list
    const addRes = await rpc(directory, {
      command: 'account_upsert',
      data: {
        email: 'ipc-user@gravity.test',
        refreshToken: '1//ipc-refresh',
        name: 'IPC User',
        customLabel: '测试号',
      },
    });
    assert.equal(addRes.ok, true);
    assert.equal(addRes.account.email, 'ipc-user@gravity.test');

    const listRes = await rpc(directory, { command: 'account_list' });
    assert.equal(listRes.ok, true);
    assert.equal(listRes.accounts.length, 2);
    assert.equal(typeof listRes.activeId, 'string');
    assert.ok(listRes.accounts.some(a => a.email === 'ipc-user@gravity.test'));
    assert.ok(listRes.accounts.some(a => a.email === 'ipc-current@antigravity.test'));
    assert.equal(listRes.accounts[0].fiveHourRemaining, null);
    assert.equal(listRes.accounts[0].weeklyRemaining, null);
    assert.equal(typeof listRes.accounts[0].subscription_tier, 'string');
    assert.equal(typeof listRes.accounts[0].resetTime, 'string');
    assert.equal(listRes.accounts[0].quota.five_hour_remaining, null);

    // 3. 测试 auto_switch_get 与 auto_switch_set
    const setCfgRes = await rpc(directory, {
      command: 'auto_switch_set',
      config: {
        enabled: true,
        strategy: 'round_robin',
        reserve_percentage: 15,
        candidate_min_percentage: 40,
      },
    });
    assert.equal(setCfgRes.ok, true);
    assert.equal(setCfgRes.config.reserve_percentage, 15);
    assert.equal(setCfgRes.config.strategy, 'round_robin');

    const getCfgRes = await rpc(directory, { command: 'auto_switch_get' });
    assert.equal(getCfgRes.ok, true);
    assert.equal(getCfgRes.config.reserve_percentage, 15);

    // 3.1 测试 auto_switch_best（含局部 config 安全合并与非法门槛拒绝）
    const bestRes = await rpc(directory, { command: 'auto_switch_best' });
    assert.equal(bestRes.ok, true);
    assert.ok('account' in bestRes);
    assert.ok('message' in bestRes);
    const partialBestRes = await rpc(directory, { command: 'auto_switch_best', config: { enabled: true } });
    assert.equal(partialBestRes.ok, true);
    const invalidBestRes = await rpc(directory, {
      command: 'auto_switch_best',
      config: { reserve_percentage: 80, candidate_min_percentage: 30 },
    });
    assert.equal(invalidBestRes.ok, false);

    // 4. 测试 usage_summary 与 api_pricing_get
    const usageRes = await rpc(directory, { command: 'usage_summary', period: 'today' });
    assert.equal(usageRes.ok, true);
    assert.equal(usageRes.period, 'today');
    assert.equal(usageRes.summary.today, undefined, '导出不能夹带其他周期的汇总');
    assert.equal(typeof usageRes.snapshotId, 'string');
    assert.equal(typeof usageRes.summary.totalTokens, 'number');
    assert.equal(typeof usageRes.summary.promptTokens, 'number');
    assert.ok(Array.isArray(usageRes.byModel));

    const pricingRes = await rpc(directory, { command: 'api_pricing_get' });
    assert.equal(pricingRes.ok, true);
    assert.ok(pricingRes.prices['gemini-4-hydrogen']);
    assert.ok(pricingRes.retiredPrices['gemini-3.8-flash']);
    const offlineSyncCheck = await rpc(directory, {
      command: 'pricing_sync_check',
    });
    assert.equal(offlineSyncCheck.ok, true, '远端价格不可达时 IPC 仍须返回 ok:true 以呈现内置价格基准降级态');
    assert.equal(offlineSyncCheck.synced, false);
    assert.ok(offlineSyncCheck.prices['gemini-4-hydrogen']);
    assert.ok(offlineSyncCheck.retiredPrices['gemini-3.8-flash']);
    assert.ok(offlineSyncCheck.status);

    const rejectedFeedCheck = await rpc(directory, {
      command: 'pricing_sync_check',
      feedUrl: 'https://evil.example/pricing.json',
    });
    assert.equal(rejectedFeedCheck.ok, false, 'IPC pricing_sync_check 必须拒绝外部 feedUrl');
    const rejectedUrlCheck = await rpc(directory, {
      command: 'pricing_sync_check',
      url: 'https://evil.example/pricing.json',
    });
    assert.equal(rejectedUrlCheck.ok, false, 'IPC pricing_sync_check 必须拒绝外部 url');

    for (const invalidDeletePayload of [
      { command: 'account_delete' },
      { command: 'account_delete', id: null },
      { command: 'account_delete', id: '   ' },
      { command: 'account_delete', id: 123 },
    ]) {
      const invalidDeleteRes = await rpc(directory, invalidDeletePayload);
      assert.equal(invalidDeleteRes.ok, false, `account_delete 必须拒绝非法 id: ${JSON.stringify(invalidDeletePayload)}`);
    }

    // 5. 验证 dashboard_summary 返回 5 桶配额与 13 模型明细，且不含 sync 字段
    const dashRes = await rpc(directory, { command: 'dashboard_summary' });
    assert.equal(dashRes.ok, true);
    assert.equal(dashRes.sync, undefined);
    assert.ok(dashRes.accounts);
    assert.equal(dashRes.accounts.geminiFiveHourRemaining, null);
    assert.equal(dashRes.accounts.geminiWeeklyRemaining, null);
    assert.equal(dashRes.accounts.claudeFiveHourRemaining, null);
    assert.equal(dashRes.accounts.claudeWeeklyRemaining, null);
    assert.equal(dashRes.accounts.argonWeeklyRemaining, null);
    assert.ok(Array.isArray(dashRes.accounts.quotaGroups));
    assert.ok(Array.isArray(dashRes.accounts.models));

    // 6. 验证 stderr 保持为空 (零告警)
    assert.equal(errors, '');

    await rpc(directory, { command: 'stop' });
    await until(async () => child.exitCode === 0);
    await sleep(50);
  } finally {
    await stopBackendChild(child);
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('P0-02/P1-15/P1-17/P1-19/P1-20: 维护目录动态双语、语言切换与退役命令拒绝、统一投影与守护契约', async t => {
  const { getCacheMetadata } = await import('../dist/maintenance-catalog.js');
  const { setActiveLocale, getActiveLocale } = await import('../dist/i18n.js');
  const { projectAccountForIpcNormalized } = await import('../dist/ipc-projections.js');
  const { Tasks } = await import('../dist/tasks.js');
  const prevLocale = getActiveLocale();
  t.after(() => setActiveLocale(prevLocale));

  setActiveLocale('zh-Hans');
  const zhTitle = getCacheMetadata('Cache')?.title;
  assert.ok(zhTitle);
  setActiveLocale('en');
  const enTitle = getCacheMetadata('Cache')?.title;
  assert.ok(enTitle);
  assert.notEqual(zhTitle, enTitle, 'getCacheMetadata 必须随运行态语言动态变化');
  setActiveLocale('zh-Hans');

  const dir = await mkdtemp(join(tmpdir(), 'gb-ipc-p002-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  await mkdir(join(dir, 'profile'), { recursive: true });
  await mkdir(join(dir, 'home'), { recursive: true });
  await mkdir(join(dir, 'appsupport'), { recursive: true });
  await mkdir(join(dir, 'gemini'), { recursive: true });
  await writeFile(join(dir, 'config.json'), JSON.stringify({ schema: 2, appLanguage: 'en', applicationChannel: 'stable' }));

  const mgr = new AccountsManager(dir);
  const acc1 = await mgr.upsertAccount({
    email: 'one@example.invalid', refreshToken: 'SECRET_R1', accessToken: 'SECRET_A1', expiresIn: 3600,
  });
  const acc2 = await mgr.upsertAccount({
    email: 'two@example.invalid', refreshToken: 'SECRET_R2', accessToken: 'SECRET_A2', expiresIn: 3600,
  });

  const projectedOverview = projectAccountForIpcNormalized(acc1, mgr, {
    includeOverviewFields: true,
    revisionWithReadiness: true,
  });
  assert.equal(projectedOverview.token, undefined);
  assert.equal(projectedOverview.quota.five_hour_remaining, null);
  assert.ok(projectedOverview.revision.endsWith(':' + projectedOverview.credentialReadiness.state + ':' + projectedOverview.standbyRefreshStatus.mode));

  const tasks = new Tasks(dir, () => {});
  await tasks.start();
  let quotaCancelled = false;
  const quotaTaskId = tasks.begin('quota-refresh', 'refresh', signal => new Promise(resolve => {
    signal.addEventListener('abort', () => { quotaCancelled = true; resolve({ ok: false }); }, { once: true });
    setTimeout(() => resolve({ ok: true }), 80);
  }));
  assert.equal(tasks.cancel('non-existent'), false);
  await tasks.stop();
  assert.equal(quotaCancelled, true);
  assert.equal(typeof quotaTaskId, 'string');

  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL('../dist/main.js', import.meta.url)),
      '--state-dir', dir,
      '--app', '/nonexistent',
      '--profile', join(dir, 'profile'),
      '--gemini-dir', join(dir, 'gemini'),
      '--home-dir', join(dir, 'home'),
      '--app-support-dir', join(dir, 'appsupport'),
    ],
    {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, GRAVITYBOX_PROBE_LS: 'false' },
    }
  );
  let stderr = '';
  child.stderr.on('data', bytes => { stderr += bytes; });
  try {
    await until(async () => {
      try {
        return (await rpc(dir, { command: 'status' })).ok;
      } catch {
        return false;
      }
    }, 15000);

    const initialStatus = await rpc(dir, { command: 'status' });
    assert.equal(initialStatus.ok, true);
    assert.equal(initialStatus.status.locale, 'en');

    const retiredResume = await rpc(dir, { command: 'resume' });
    assert.equal(retiredResume.ok, false);

    const switchedToZh = await rpc(dir, { command: 'language_set', language: 'zh-Hans' });
    assert.equal(switchedToZh.ok, true);
    assert.equal(switchedToZh.status.locale, 'zh-Hans');
    assert.equal(switchedToZh.status.configuredLanguage, 'zh-Hans');

    const persistedConfig = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'));
    assert.equal(persistedConfig.appLanguage, 'zh-Hans');
    const persistedPrefs = JSON.parse(await readFile(join(dir, 'runtime-preferences.json'), 'utf8'));
    assert.equal(persistedPrefs.language, 'zh-Hans');

    const reorderRes = await rpc(dir, { command: 'account_reorder', ids: [acc2.id, acc1.id] });
    assert.equal(reorderRes.ok, true);
    assert.equal(reorderRes.accounts[0].id, acc2.id);
    assert.ok(reorderRes.accounts[0].credentialReadiness);
    assert.equal(reorderRes.accounts[0].token, undefined);

    const preflightRes = await rpc(dir, { command: 'account_switch_preflight' });
    assert.equal(preflightRes.ok, true);
    assert.equal(typeof preflightRes.insidersRunning, 'boolean');
    assert.equal(typeof preflightRes.uiRunning, 'boolean');
    assert.equal(typeof preflightRes.detachedDaemonCount, 'number');
    assert.equal(Array.isArray(preflightRes.detachedDaemonKinds), true);
    assert.equal(Array.isArray(preflightRes.detachedDaemonPids), true);

    // v1.1.3: 验证 account_import_json 与 account_export_backup IPC 契约及 C02 零 Token 透传
    const importFixturePath = join(dir, 'ipc-import-fixture.json');
    await writeFile(importFixturePath, JSON.stringify({
      email: 'ipc-imported@example.test',
      name: 'IPC Imported',
      token: {
        access_token: 'SECRET_IPC_ACCESS_TOKEN',
        refresh_token: 'SECRET_IPC_REFRESH_TOKEN',
        id_token: 'SECRET_IPC_ID_TOKEN',
        expiry_timestamp: 1700000123,
        project_id: 'ipc-proj-1',
      },
    }));
    const importIpcRes = await rpc(dir, { command: 'account_import_json', paths: [importFixturePath] });
    assert.equal(importIpcRes.ok, true);
    assert.equal(importIpcRes.imported, 1);
    assert.equal(importIpcRes.updated, 0);
    const importIpcRaw = JSON.stringify(importIpcRes);
    for (const secret of ['SECRET_IPC_ACCESS_TOKEN', 'SECRET_IPC_REFRESH_TOKEN', 'SECRET_IPC_ID_TOKEN', 'access_token', 'refresh_token', 'id_token']) {
      assert.equal(importIpcRaw.includes(secret), false, `account_import_json 响应不得泄露 ${secret}`);
    }

    const blockedInStateExport = await rpc(dir, { command: 'account_export_backup', path: join(dir, 'ipc-exported-backup.json'), confirmed: true });
    assert.equal(blockedInStateExport.ok, false, 'C1-03: 导出到状态目录内必须被拒绝');

    const exportOutDir = await mkdtemp(join(tmpdir(), 'gb-ipc-export-'));
    try {
      const exportTargetPath = join(exportOutDir, 'ipc-exported-backup.json');
      const unconfirmedExport = await rpc(dir, { command: 'account_export_backup', path: exportTargetPath, confirmed: false });
      assert.equal(unconfirmedExport.ok, false, '未显式 confirmed: true 的导出请求必须被拒绝');

      const confirmedExport = await rpc(dir, { command: 'account_export_backup', path: exportTargetPath, confirmed: true });
      assert.equal(confirmedExport.ok, true);
      assert.equal(confirmedExport.path, exportTargetPath);
      assert.equal(confirmedExport.count, 3);
      const exportIpcRaw = JSON.stringify(confirmedExport);
      for (const secret of ['SECRET_IPC_ACCESS_TOKEN', 'SECRET_IPC_REFRESH_TOKEN', 'SECRET_IPC_ID_TOKEN', 'access_token', 'refresh_token', 'id_token']) {
        assert.equal(exportIpcRaw.includes(secret), false, `account_export_backup 响应不得泄露 ${secret}`);
      }

      const accountsSnap = await rpc(dir, { command: 'account_list' });
      const firstId = accountsSnap.accounts?.[0]?.id;
      assert.ok(typeof firstId === 'string' && firstId.length > 0);
      const subsetTargetPath = join(exportOutDir, 'ipc-exported-subset.json');
      const emptySelectedExport = await rpc(dir, { command: 'account_export_backup', path: subsetTargetPath, confirmed: true, accountIds: [] });
      assert.equal(emptySelectedExport.ok, false, '显式传入空 accountIds 必须拒绝导出');
      const nullSelectedExport = await rpc(dir, { command: 'account_export_backup', path: subsetTargetPath, confirmed: true, accountIds: null });
      assert.equal(nullSelectedExport.ok, false, '显式传入 null accountIds 必须拒绝导出');
      const nonStringSelectedExport = await rpc(dir, { command: 'account_export_backup', path: subsetTargetPath, confirmed: true, accountIds: [123] });
      assert.equal(nonStringSelectedExport.ok, false, '显式传入非字符串 accountIds 必须拒绝导出');
      const missingSelectedExport = await rpc(dir, { command: 'account_export_backup', path: subsetTargetPath, confirmed: true, accountIds: ['missing-account-id'] });
      assert.equal(missingSelectedExport.ok, false, '传入不存在的 accountIds 必须拒绝导出');
      const subsetExport = await rpc(dir, { command: 'account_export_backup', path: subsetTargetPath, confirmed: true, accountIds: [firstId] });
      assert.equal(subsetExport.ok, true);
      assert.equal(subsetExport.count, 1);
      const subsetExportRaw = JSON.stringify(subsetExport);
      for (const secret of ['SECRET_IPC_ACCESS_TOKEN', 'SECRET_IPC_REFRESH_TOKEN', 'SECRET_IPC_ID_TOKEN', 'access_token', 'refresh_token', 'id_token']) {
        assert.equal(subsetExportRaw.includes(secret), false, `选择性 account_export_backup 响应不得泄露 ${secret}`);
      }
    } finally {
      await rm(exportOutDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }

    const invalidReorderStr = await rpc(dir, { command: 'account_reorder', ids: 'not-an-array' });
    assert.equal(invalidReorderStr.ok, false, 'account_reorder 传入非数组 ids 必须拒绝');
    const invalidReorderElem = await rpc(dir, { command: 'account_reorder', ids: [123] });
    assert.equal(invalidReorderElem.ok, false, 'account_reorder 传入非字符串元素 ids 必须拒绝');

    const mainSource = await readFile(fileURLToPath(new URL('../src/main.ts', import.meta.url)), 'utf8');
    const readAccountsSource = await readFile(fileURLToPath(new URL('../src/ipc/handlers/read-accounts.ts', import.meta.url)), 'utf8');
    assert.ok(!/if\s*\(\s*\['pause',\s*'restore',\s*'stop'\]/.test(mainSource), 'pause/restore 不得无差别取消所有任务');
    assert.ok(readAccountsSource.includes("'/Applications/Antigravity - Insiders.app/Contents/'"), 'preflight 必须按 Insiders 目录前缀检测');
    assert.equal(stderr, '');
    await rpc(dir, { command: 'stop' });
    await until(async () => child.exitCode === 0, 10000);
    await sleep(50);
  } finally {
    await stopBackendChild(child);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('B-02: stop 命令先排空账本与读池并先回包后释放 backend.lock，立即同目录重启无锁竞争', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-ipc-stop-drain-'));
  await mkdir(join(dir, 'profile'), { recursive: true });
  await mkdir(join(dir, 'home'), { recursive: true });
  await mkdir(join(dir, 'appsupport'), { recursive: true });
  await mkdir(join(dir, 'gemini'), { recursive: true });
  const { existsSync } = await import('node:fs');
  const spawnStopFixture = async () => {
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL('../dist/main.js', import.meta.url)),
        '--state-dir', dir,
        '--app', '/nonexistent',
        '--profile', join(dir, 'profile'),
        '--gemini-dir', join(dir, 'gemini'),
        '--home-dir', join(dir, 'home'),
        '--app-support-dir', join(dir, 'appsupport'),
      ],
      { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, GRAVITYBOX_PROBE_LS: 'false' } }
    );
    let stderr = '';
    child.stderr.on('data', (bytes) => { stderr += String(bytes); });
    await until(async () => {
      try {
        return (await rpc(dir, { command: 'status', includeTasks: false })).ok;
      } catch {
        return false;
      }
    }, 15000);
    return { child, stderr: () => stderr };
  };
  let first = null;
  let second = null;
  try {
    first = await spawnStopFixture();
    const usageRes = await rpc(dir, { command: 'usage_summary', period: 'today' });
    assert.equal(usageRes.ok, true);
    const stopRes = await rpc(dir, { command: 'stop' });
    assert.equal(stopRes.ok, true);
    await until(async () => first.child.exitCode !== null, 10000);
    assert.equal(first.child.exitCode, 0);
    assert.equal(first.stderr(), '');
    assert.equal(existsSync(join(dir, 'usage-ledger-v2.sqlite.lock')), false);

    second = await spawnStopFixture();
    const statusRes = await rpc(dir, { command: 'status', includeTasks: false });
    assert.equal(statusRes.ok, true);
    assert.equal(second.stderr(), '');
    await rpc(dir, { command: 'stop' });
    await until(async () => second.child.exitCode === 0, 10000);
  } finally {
    if (first?.child) await stopBackendChild(first.child);
    if (second?.child) await stopBackendChild(second.child);
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('D6-3: IPC 读写并发路由、未知命令兜底及子模块零反向依赖 main 契约', async () => {
  const {
    CONCURRENT_ASYNC_READ_COMMANDS,
    isConcurrentReadCommand,
    dispatchConcurrentReadCommand,
    dispatchSerializedWriteCommand,
  } = await import(new URL('../dist/ipc/router.js', import.meta.url).href);

  assert.equal(CONCURRENT_ASYNC_READ_COMMANDS.size, 27, '并发只读命令集合大小须与协议一致');
  for (const cmd of [
    'status',
    'dashboard_summary',
    'account_list',
    'usage_summary',
    'usage_conversations',
    'insights_summary',
    'annual_report',
    'insights_poster_svg',
    'quota_refresh',
    'release_update_check',
    'release_update_download_start',
    'release_update_download_status',
    'release_update_download_cancel',
  ]) {
    assert.equal(isConcurrentReadCommand(cmd, { command: cmd }), true, `${cmd} 必须命中并发只读通道`);
  }
  assert.equal(isConcurrentReadCommand('auto_switch_best', { command: 'auto_switch_best' }), true, 'auto_switch_best 预估模式须走并发读');
  assert.equal(isConcurrentReadCommand('auto_switch_best', { command: 'auto_switch_best', execute: false }), true, 'auto_switch_best execute=false 须走并发读');
  assert.equal(isConcurrentReadCommand('auto_switch_best', { command: 'auto_switch_best', execute: true }), false, 'auto_switch_best execute=true 须入串行写队列');
  for (const cmd of ['pause', 'restore', 'resume', 'stop', 'account_switch', 'account_delete', 'proxy_set', 'dictionary_sync_now', 'set_locale']) {
    assert.equal(isConcurrentReadCommand(cmd, { command: cmd }), false, `${cmd} 不得误入并发读通道`);
  }

  const replies = [];
  const dummyCtx = {};
  const readHandled = await dispatchConcurrentReadCommand('__unknown_cmd__', { command: '__unknown_cmd__' }, (r) => replies.push(r), dummyCtx);
  assert.equal(readHandled, false, '未知只读命令应返回 false');
  const writeOutcome = await dispatchSerializedWriteCommand('__unknown_cmd__', { command: '__unknown_cmd__' }, (r) => replies.push(r), dummyCtx);
  assert.equal(writeOutcome, 'unhandled', '未知写命令应返回 unhandled');
  assert.equal(replies.length, 0, '未知命令不得提前写回响应');

  const extractedFiles = [
    '../src/release-update-checker.ts',
    '../src/release-update-downloader.ts',
    '../src/ipc/utils.ts',
    '../src/ipc/client.ts',
    '../src/ipc/dashboard-aggregate.ts',
    '../src/ipc/pb-activity.ts',
    '../src/ipc/context.ts',
    '../src/ipc/router.ts',
    '../src/ipc/handlers/read-system.ts',
    '../src/ipc/handlers/read-accounts.ts',
    '../src/ipc/handlers/read-usage.ts',
    '../src/ipc/handlers/read-insights.ts',
    '../src/ipc/handlers/write-accounts.ts',
    '../src/ipc/handlers/write-usage.ts',
    '../src/ipc/handlers/write-system.ts',
  ];
  for (const rel of extractedFiles) {
    const src = await readFile(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
    assert.equal(
      /from\s+['"][^'"]*\/main\.(?:js|ts)['"]/.test(src),
      false,
      `${rel} 不得反向导入 main.ts 以防止循环依赖`
    );
  }

  for (const rel of [
    '../src/ipc/handlers/read-accounts.ts',
    '../src/ipc/handlers/read-usage.ts',
    '../src/ipc/handlers/read-insights.ts',
    '../src/ipc/handlers/write-accounts.ts',
    '../src/ipc/handlers/write-usage.ts',
  ]) {
    const src = await readFile(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
    assert.equal(
      /from\s+['"][^'"]*(?:dictionary|dictionary-feed|localization-coordinator)\.(?:js|ts)['"]/.test(src),
      false,
      `${rel} 应与汉化/词典模块保持零导入隔离`
    );
  }
});

test('D6-8: 后台调度器与远端环境协调器单向隔离及 0 仅手动零定时器 / epoch 取消行为契约', async () => {
  const {
    PricingSyncScheduler,
    QuotaRefreshScheduler,
  } = await import(new URL('../dist/background-schedulers.js', import.meta.url).href);
  const { toRemoteQuotaCandidates } = await import(new URL('../dist/remote-env-coordinator.js', import.meta.url).href);

  // 1. 单向依赖与领域隔离：零反向依赖 main.ts；remote-env-coordinator 零依赖汉化模块
  const schedulersSrc = await readFile(fileURLToPath(new URL('../src/background-schedulers.ts', import.meta.url)), 'utf8');
  const remoteEnvSrc = await readFile(fileURLToPath(new URL('../src/remote-env-coordinator.ts', import.meta.url)), 'utf8');
  assert.equal(/from\s+['"][^'"]*\/main\.(?:js|ts)['"]/.test(schedulersSrc), false, 'background-schedulers 不得反向导入 main.ts');
  assert.equal(/from\s+['"][^'"]*\/main\.(?:js|ts)['"]/.test(remoteEnvSrc), false, 'remote-env-coordinator 不得反向导入 main.ts');
  assert.equal(
    /from\s+['"][^'"]*(?:dictionary|dictionary-feed|localization-coordinator)\.(?:js|ts)['"]/.test(remoteEnvSrc),
    false,
    'remote-env-coordinator 必须与汉化/词典模块零耦合'
  );

  // 2. QuotaRefreshScheduler：0（仅手动）绝不建立定时器；5 -> 0 立即清理定时器并递增 epoch 使在途守卫失效
  let configuredMinutes = 0;
  let capturedShouldContinue = null;
  const scheduler = new QuotaRefreshScheduler({
    stateDir: tmpdir(),
    accountsManager: {
      getConfiguredQuotaRefreshMinutes: () => configuredMinutes,
      getConfiguredQuotaStaleSeconds: () => 300,
      loadIndex: async () => ({ schema: 1, current_account_id: 'acc-1', accounts: [{ id: 'acc-1', email: 'a@example.invalid', disabled: false }] }),
      getAccount: async () => null,
      refreshQuota: async (_id, _fetch, opts) => { capturedShouldContinue = opts?.shouldContinue ?? null; return null; },
      probeLiveLanguageServer: async () => null,
    },
    getRemoteSessionsSnapshot: () => [],
    hasRunningTask: () => false,
    hasLocalOAuthClientConfigured: () => false,
    resolveActiveIdentityForIpc: async () => ({ activeId: 'acc-1', activeEmailLower: 'a@example.invalid' }),
    probeOverdueRemoteSessions: async () => {},
    startQuotaRefreshTask: () => {},
    persistLiveIdeModelsIfPresent: async () => {},
    isStopping: () => false,
    isFixture: () => false,
    isAutoQuotaRefreshDisabled: () => false,
    startupDelayMs: 60_000,
    pollTickMs: 60_000,
  });
  try {
    scheduler.syncTimers({ initialStartup: true });
    assert.equal(scheduler.hasActiveTimers(), false, '刷新间隔为 0（仅手动）时严禁创建任何后台定时器');

    configuredMinutes = 5;
    scheduler.syncTimers({ initialStartup: true });
    assert.equal(scheduler.hasActiveTimers(), true, '切换至 5 分钟自动刷新后应建立定时器');
    const epochAt5 = scheduler.getEpoch();

    // 过期窗口修正刷新生成的 shouldContinue 在切回 0 后必须立刻返回 false
    scheduler.scheduleExpiredQuotaCorrection('acc-1', {
      models: [{ name: 'gemini-3-pro', percentage: 10, reset_time: new Date(Date.now() - 60_000).toISOString() }],
      quota_groups: [{
        display_name: 'Gemini Models',
        buckets: [{ bucket_id: 'gemini-5h', remaining_fraction: 0.1, window: '5h', reset_time: new Date(Date.now() - 60_000).toISOString() }],
      }],
      last_updated: Math.floor(Date.now() / 1000) - 120,
      is_forbidden: false,
      model_forwarding_rules: {},
    });
    assert.equal(typeof capturedShouldContinue, 'function');
    assert.equal(capturedShouldContinue(), true);

    configuredMinutes = 0;
    scheduler.syncTimers();
    assert.equal(scheduler.hasActiveTimers(), false, '切回 0（仅手动）后必须立刻销毁定时器');
    assert.ok(scheduler.getEpoch() > epochAt5, '间隔变更必须递增 epoch');
    assert.equal(capturedShouldContinue(), false, '在途刷新守卫在切回仅手动后必须立即失效');
  } finally {
    scheduler.dispose();
  }

  // 3. PricingSyncScheduler 独立防重与禁用守卫
  let pricingCalls = 0;
  const pricingScheduler = new PricingSyncScheduler({
    usageManager: {
      isAutoRemotePricingSyncEnabled: () => false,
      getLastPricingCheckAt: () => 0,
      isAutoPricingSyncDue: async () => true,
      syncRemotePricing: async () => { pricingCalls += 1; return {}; },
    },
    isStopping: () => false,
    isNetworkDisabled: () => false,
  });
  pricingScheduler.schedule('startup');
  assert.equal(pricingCalls, 0, '关闭定价自动同步时不得触发外联');
  pricingScheduler.dispose();

  // 4. toRemoteQuotaCandidates 状态映射
  const candidates = toRemoteQuotaCandidates([
    { remoteKey: 'r1', environmentId: 'ssh:dev', hostLabel: 'dev', state: 'connected', email: 'u@example.invalid', quota: null, observedAt: 100 },
    { remoteKey: 'r2', environmentId: 'ssh:old', hostLabel: 'old', state: 'disconnected', email: 'u@example.invalid', quota: null, observedAt: 50 },
  ]);
  assert.equal(candidates[0].lifecycleState, 'online');
  assert.equal(candidates[1].lifecycleState, 'offline_recent');
});
});

describeContractGroup("IPC 契约 · status-and-cli-utf8", { concurrency: false }, () => {
  const exec = promisify(execFile);
  const root = fileURLToPath(new URL('../', import.meta.url));
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  async function until(fn, timeout = 15000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const value = await fn();
      if (value) return value;
      await sleep(30);
    }
    throw new Error('测试等待超时');
  }

  function rpc(directory, payload) {
    return sendBackendRpc(directory, payload, { timeoutMs: 10000 });
  }

  test('I04: CLI --command 在多字节 chunk 边界不产生 U+FFFD', { timeout: 60000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'gb-p2-cli-'));
    const payload = {
      ok: true,
      report: {
        generatedAt: new Date().toISOString(),
        rows: [{ key: '导出用量', value: '设置 · 模型用量', context: '按钮 · 设置页' }],
        message: '界面覆盖清单：模型与设置已完成；未发送任何对话内容。',
      },
    };
    const bytes = Buffer.from(JSON.stringify(payload) + '\n', 'utf8');
    const firstChinese = bytes.indexOf(Buffer.from('导', 'utf8'));
    assert.ok(firstChinese > 0, '测试载荷必须包含多字节中文');
    const splits = [firstChinese + 1, firstChinese + 2];
    try {
      for (const split of splits) {
        const winSession = isWindows() ? createWindowsIpcSession(directory, process.pid) : null;
        const socketPath = winSession ? winSession.pipeName : join(directory, 'control.sock');
        const sockets = new Set();
        const server = createNetServer(socket => {
          sockets.add(socket);
          socket.once('close', () => sockets.delete(socket));
          socket.on('error', () => {});
          socket.resume();
          socket.write(bytes.subarray(0, split));
          const writeTimer = setTimeout(() => {
            if (!socket.destroyed) {
              socket.write(bytes.subarray(split));
              socket.end();
            }
          }, 30);
          writeTimer.unref?.();
          socket.once('close', () => clearTimeout(writeTimer));
        });
        await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
        if (winSession) await writeIpcSession(directory, winSession);
        try {
          const { stdout } = await exec(process.execPath, [join(root, 'dist/main.js'), '--state-dir', directory, '--command', 'coverage_report'], { timeout: 20000, maxBuffer: 4_000_000 });
          assert.equal(stdout.includes('\uFFFD'), false, `切分点 ${split}：CLI 输出不得包含替换符`);
          assert.deepEqual(JSON.parse(stdout.trim()), payload);
        } finally {
          for (const socket of sockets) socket.destroy();
          await new Promise(resolve => server.close(resolve));
          if (winSession) await cleanupIpcSession(directory, process.pid);
        }
      }
    } finally {
      await rmRetry(directory);
    }
  });

  test('B07/B09/N12: 真实后台 status.json 与 socket status 契约、usage_summary 明细', { timeout: 60000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'gb-p2-contract-'));
    const child = spawn(process.execPath, [
      join(root, 'dist/main.js'),
      '--state-dir', directory,
      '--app', '/nonexistent',
      '--profile', join(directory, 'nonexistent-profile'),
      '--gemini-dir', join(directory, 'gemini'),
      '--home-dir', directory,
      '--app-support-dir', directory,
    ], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, GRAVITYBOX_PROBE_LS: 'false' } });
    let errors = '';
    child.stderr.on('data', bytes => { errors += bytes; });
    const closed = new Promise(resolve => child.once('close', resolve));
    try {
      await until(async () => { try { return (await rpc(directory, { command: 'status' })).ok; } catch { return false; } });
      const status = await rpc(directory, { command: 'status' });
      assert.equal(status.ok, true);
      assert.ok(Object.hasOwn(status.status, 'activeAccountEmail'), 'socket status 必须提供账号字段');
      assert.ok(Object.hasOwn(status.status, 'accountsRevision'), 'socket status 必须提供 accountsRevision');
      assert.equal(typeof status.taskRevision, 'number');
      assert.equal(typeof status.runningTasks, 'number');

      const persisted = await until(async () => {
        try { const value = JSON.parse(await readFile(join(directory, 'status.json'), 'utf8')); return value.pid ? value : false; } catch { return false; }
      });
      assert.equal(typeof persisted.pid, 'number');
      assert.equal(typeof persisted.taskRevision, 'number');
      assert.equal(typeof persisted.runningTasks, 'number');
      assert.equal(Object.hasOwn(persisted, 'activeAccountEmail'), false, 'status.json 不承载账号字段，需由原生合并保留');

      const usage = await rpc(directory, { command: 'usage_summary', period: 'today' });
      assert.equal(usage.ok, true);
      assert.equal(usage.summary.failedDatabasesCount, 0);
      assert.equal(usage.summary.skippedLargeRecords, 0);
      assert.equal(typeof usage.summary.lastScannedAt, 'number');
      assert.ok(usage.summary.lastScannedAt > 0, '必须返回最后扫描时间');
      assert.equal(usage.summary.hasError, false);

      assert.equal((await rpc(directory, { command: 'stop' })).ok, true);
      await closed;
    } finally {
      await stopBackendChild(child);
      await closed;
      await rmRetry(directory);
    }
    assert.doesNotMatch(errors, /\[GravityBox\]/, '后台进程不得输出异常日志');
  });
});

describeContractGroup("IPC 契约 · dashboard-errors-and-tier", { concurrency: false }, () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const TIERS = ['FREE', 'PLUS', 'PRO', 'TEAM', 'ULTRA', 'ENTERPRISE', '待确认'];
  let importState;
  let buildDashboardAggregate;
  let normalizeSubscriptionTier;

  before(async () => {
    importState = await mkdtemp(join(tmpdir(), 'gb-p4-import-'));
    const savedArgv = process.argv.slice();
    process.argv.push(
      '--state-dir', importState,
      '--app', '/nonexistent',
      '--profile', join(importState, 'profile'),
      '--gemini-dir', join(importState, 'gemini'),
      '--home-dir', importState,
      '--app-support-dir', importState,
    );
    process.env.GRAVITYBOX_IMPORT_ONLY = '1';
    try {
      const mod = await import('../dist/main.js');
      buildDashboardAggregate = mod.buildDashboardAggregate;
      normalizeSubscriptionTier = mod.normalizeSubscriptionTier;
    } finally {
      process.argv.length = 0;
      process.argv.push(...savedArgv);
      delete process.env.GRAVITYBOX_IMPORT_ONLY;
    }
  });

  after(async () => {
    if (importState) await rmRetry(importState);
  });

  function healthyDeps(overrides = {}) {
    const account = { id: 'acc-1', email: 'user@example.test', name: '用户', quota: { subscription_tier: 'PRO', last_updated: 1 } };
    return {
      listAccounts: async () => ({ active_account_id: 'acc-1', active_account: account, accounts: [account], revision: 'rev-1' }),
      getAutoSwitchConfig: async () => ({ enabled: false }),
      probeLiveLanguageServer: async () => null,
      getAccount: async () => account,
      getAccountQuotaOverview: () => ({
        subscriptionTier: 'PRO', fiveHourRemaining: 66, weeklyRemaining: 80, geminiFiveHourRemaining: 66,
        geminiWeeklyRemaining: 80, geminiFiveHourResetCountdown: '', geminiWeeklyResetCountdown: '', geminiResetCountdown: '',
        claudeFiveHourRemaining: null, claudeWeeklyRemaining: null, claudeFiveHourResetCountdown: '',
        claudeWeeklyResetCountdown: '', claudeResetCountdown: '', argonWeeklyRemaining: null,
        argonWeeklyResetCountdown: '', argonResetCountdown: '', resetTime: null, resetCountdown: '',
        quotaGroups: [], staleGroups: [], models: [], lastUpdated: 1, isStale: false, staleHours: 0,
      }),
      getUsageSummary: async () => ({
        today: { totals: { total_tokens: 1234, input_tokens: 1000, output_tokens: 234, cached_tokens: 0, request_count: 5 }, estimated_usd: 0.5 },
        all_time: { totals: { total_tokens: 9999, input_tokens: 8000, output_tokens: 1999, cached_tokens: 0, request_count: 40 }, estimated_usd: 3.2 },
        unpriced_models: 1, priced_models: 2, databases_scanned: 3, databases_discovered: 5,
        scan_scope_description: '最近活跃 3 个会话库', has_error: false, failed_databases_count: 0,
      }),
      getPricingTable: async () => ({ a: {}, b: {} }),
      ...overrides,
    };
  }

  test('B12: accounts 聚合失败返回脱敏 accountsError，usage 数据保留', async () => {
    const leakedPath = '/Users/alice/Library/Application Support/GravityBox/accounts.json';
    const leakedToken = 'sk-live-abcdefghijklmnop';
    const deps = healthyDeps({
      listAccounts: async () => { throw new Error(`读取账号索引失败 ${leakedPath} Authorization: Bearer ${leakedToken}`); },
    });
    const result = await buildDashboardAggregate(deps);
    assert.equal(result.accounts, null);
    assert.ok(result.accountsError.length > 0, 'accounts 失败必须有明确错误');
    assert.equal(result.accountsError.includes('/Users/'), false, '错误不得泄漏绝对路径');
    assert.equal(result.accountsError.includes('alice'), false, '错误不得泄漏用户名/路径');
    assert.equal(result.accountsError.includes('sk-live'), false, '错误不得泄漏密钥');
    assert.equal(result.accountsError.includes('Bearer sk-live'), false, '错误不得泄漏认证头');
    assert.ok(result.usage, 'usage 成功时仍须返回可用部分数据');
    assert.equal(result.usageError, '');
    assert.equal(result.usage.todayTokens, 1234);
    assert.equal(result.usage.totalTokens, 9999);
  });

  test('B12: usage 聚合失败返回脱敏 usageError，accounts 数据保留', async () => {
    const deps = healthyDeps({
      getUsageSummary: async () => { throw new Error('读取用量库失败 /private/var/folders/x/usage.sqlite token=ya29.abcdefghijklmnop'); },
    });
    const result = await buildDashboardAggregate(deps);
    assert.equal(result.usage, null);
    assert.ok(result.usageError.length > 0);
    assert.equal(result.usageError.includes('/private/'), false, '错误不得泄漏绝对路径');
    assert.equal(result.usageError.includes('ya29.'), false, '错误不得泄漏凭据');
    assert.ok(result.accounts, 'accounts 成功时仍须返回可用部分数据');
    assert.equal(result.accountsError, '');
    assert.equal(result.accounts.activeEmail, 'user@example.test');
    assert.equal(result.accounts.activeTier, 'PRO');
  });

  test('B12: accounts 与 usage 同时失败时两段错误分别返回且不抛出', async () => {
    const deps = healthyDeps({
      listAccounts: async () => { throw new Error('账号索引损坏'); },
      getUsageSummary: async () => { throw new Error('用量缓存损坏'); },
    });
    const result = await buildDashboardAggregate(deps);
    assert.equal(result.accounts, null);
    assert.equal(result.usage, null);
    assert.match(result.accountsError, /账号索引损坏/);
    assert.match(result.usageError, /用量缓存损坏/);
  });

  test('B13: subscriptionTier 空值/未知值统一为 待确认，合法值收敛为标准套餐枚举', async () => {
    const cases = [
      ['FREE', 'FREE'], ['free', 'FREE'], ['Free', 'FREE'], ['starter', 'FREE'],
      ['PLUS', 'PLUS'], ['Google One AI Plus', 'PLUS'],
      ['PRO', 'PRO'], ['pro', 'PRO'], ['Google AI Pro', 'PRO'],
      ['TEAM', 'TEAM'], ['Workspace Team', 'TEAM'],
      ['ULTRA', 'ULTRA'], ['Ultra', 'ULTRA'], ['Gemini Ultra', 'ULTRA'],
      ['ENTERPRISE', 'ENTERPRISE'], ['Cloud Enterprise Standard', 'ENTERPRISE'],
      ['', '待确认'], ['   ', '待确认'], [null, '待确认'], [undefined, '待确认'], ['mystery-tier', '待确认'], [123, '待确认'],
    ];
    for (const [input, expected] of cases) {
      assert.equal(normalizeSubscriptionTier(input), expected, `tier ${JSON.stringify(input)} 应归一为 ${expected}`);
      assert.ok(TIERS.includes(normalizeSubscriptionTier(input)));
    }
  });

  test('B13: 聚合 accounts.activeTier 对空串/未知值回落 待确认', async () => {
    for (const [raw, expected] of [['', '待确认'], [null, '待确认'], ['mystery', '待确认'], ['PRO', 'PRO'], ['ULTRA', 'ULTRA']]) {
      const deps = healthyDeps();
      deps.getAccountQuotaOverview = () => ({
        subscriptionTier: raw, fiveHourRemaining: null, weeklyRemaining: null, geminiFiveHourRemaining: null,
        geminiWeeklyRemaining: null, geminiFiveHourResetCountdown: '', geminiWeeklyResetCountdown: '', geminiResetCountdown: '',
        claudeFiveHourRemaining: null, claudeWeeklyRemaining: null, claudeFiveHourResetCountdown: '',
        claudeWeeklyResetCountdown: '', claudeResetCountdown: '', argonWeeklyRemaining: null,
        argonWeeklyResetCountdown: '', argonResetCountdown: '', resetTime: null, resetCountdown: '',
        quotaGroups: [], staleGroups: [], models: [], lastUpdated: null, isStale: false, staleHours: 0,
      });
      const result = await buildDashboardAggregate(deps);
      assert.equal(result.accounts.activeTier, expected);
      assert.ok(TIERS.includes(result.accounts.activeTier));
    }
  });

  function rpc(directory, payload) {
    return sendBackendRpc(directory, payload, { timeoutMs: 8000 });
  }
  async function until(fn, timeout = 15000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) { const value = await fn(); if (value) return value; await sleep(30); }
    throw new Error('测试等待超时');
  }

  test('B12/B13: 真实后台 dashboard_summary 返回可读错误字段与枚举套餐', { timeout: 60000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'gb-p4-contract-'));
    const manager = new AccountsManager(directory);
    const fixture = await manager.upsertAccount({ email: 'quota-contract@example.test', refreshToken: 'synthetic-contract-refresh' });
    fixture.quota = manager.fuseQuota({
      models: {
        'gemini-pro': { quotaInfo: { remainingFraction: .85 } },
        'gemini-4-argon': { disabled: false, quotaInfo: { remainingFraction: .45 } },
      },
    }, {
      groups: [{ displayName: 'Gemini', buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: .7 }] }],
    });
    await manager.saveAccount(fixture);
    await manager.setCurrentAccount(fixture.id);
    const child = spawn(process.execPath, [
      join(root, 'dist/main.js'),
      '--state-dir', directory,
      '--app', '/nonexistent',
      '--profile', join(directory, 'nonexistent-profile'),
      '--gemini-dir', join(directory, 'gemini'),
      '--home-dir', directory,
      '--app-support-dir', directory,
    ], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, GRAVITYBOX_PROBE_LS: 'false' } });
    let errors = '';
    child.stderr.on('data', bytes => { errors += bytes; });
    const closed = new Promise(resolve => child.once('close', resolve));
    try {
      await until(async () => { try { return (await rpc(directory, { command: 'status' })).ok; } catch { return false; } });
      const status = await rpc(directory, { command: 'status' });
      assert.ok(TIERS.includes(status.status.activeSubscriptionTier), `status 套餐必须是枚举值，实际 ${status.status.activeSubscriptionTier}`);

      const dashboard = await rpc(directory, { command: 'dashboard_summary' });
      assert.equal(dashboard.ok, true);
      assert.equal(typeof dashboard.accountsError, 'string');
      assert.equal(typeof dashboard.usageError, 'string');
      assert.equal(dashboard.accountsError, '');
      assert.equal(dashboard.usageError, '');
      assert.ok(dashboard.accounts && typeof dashboard.accounts === 'object');
      assert.ok(dashboard.usage && typeof dashboard.usage === 'object');
      assert.ok(TIERS.includes(dashboard.accounts.activeTier), `activeTier 必须是枚举值，实际 ${dashboard.accounts.activeTier}`);

      const accounts = await rpc(directory, { command: 'account_list' });
      assert.equal(accounts.ok, true);
      assert.equal(accounts.accounts.length, 1);
      const contractAccount = accounts.accounts[0];
      assert.equal(contractAccount.familyWindows.gemini.weekly.remaining, .7);
      assert.equal(contractAccount.familyWindows.gemini.fiveHour, null);
      assert.equal(contractAccount.argonStatus.period, 'unspecified');
      assert.equal(contractAccount.argonStatus.remaining, .45);
      assert.deepEqual(contractAccount.quota.argonStatus, contractAccount.argonStatus);
      assert.deepEqual(dashboard.accounts.familyWindows, contractAccount.familyWindows);
      assert.deepEqual(dashboard.accounts.argonStatus, contractAccount.argonStatus);
      assert.equal(JSON.stringify(accounts).includes('synthetic-contract-refresh'), false);
      for (const account of accounts.accounts) {
        assert.ok(TIERS.includes(account.subscription_tier), `账号套餐必须是枚举值，实际 ${account.subscription_tier}`);
        if (account.quota) assert.ok(TIERS.includes(account.quota.subscription_tier));
      }

      assert.equal((await rpc(directory, { command: 'stop' })).ok, true);
      await closed;
    } finally {
      await stopBackendChild(child);
      await closed;
      await rmRetry(directory);
    }
    assert.doesNotMatch(errors, /\[GravityBox\]/, '后台进程不得输出异常日志');
  });
});

test('真实后台正常响应 dashboard_summary 并拒绝已退役的词典与汉化入口且不触碰历史用户目录', async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const until = async (fn) => {
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      const value = await fn();
      if (value) return value;
      await sleep(30);
    }
    throw new Error('测试等待超时');
  };
  const rpc = (directory, payload) => sendBackendRpc(directory, payload, { timeoutMs: 8000 });

  const directory = await mkdtemp(join(tmpdir(), 'gb-ipc-current-'));
  await mkdir(join(directory, '词典'));
  await writeFile(join(directory, '词典/个人覆盖.json'), JSON.stringify({ 'Synthetic preserved control': '个人覆盖' }));
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL('../dist/main.js', import.meta.url)),
      '--state-dir', directory,
      '--app', '/nonexistent',
      '--profile', join(directory, 'no-profile'),
      '--home-dir', directory,
      '--app-support-dir', directory,
      '--gemini-dir', join(directory, 'gemini'),
    ],
    { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, GRAVITYBOX_PROBE_LS: 'false' } },
  );
  const closed = new Promise((resolve) => child.once('close', resolve));
  let errors = '';
  child.stderr.on('data', (bytes) => { errors += bytes; });
  try {
    await until(async () => {
      try {
        return (await rpc(directory, { command: 'status' })).ok;
      } catch {
        return false;
      }
    });
    const summary = await rpc(directory, { command: 'dashboard_summary' });
    assert.equal(summary.ok, true);
    assert.equal(summary.dictionary, undefined);
    for (const command of [
      'dictionary_set',
      'dictionary_sync_status',
      'dictionary_sync_set',
      'translation_set',
      'pause',
      'resume',
      'task_start',
      'preview_translation',
      'dictionary_list',
      'shortcut_set',
    ]) {
      assert.equal((await rpc(directory, { command })).ok, false, `${command} must stay unavailable`);
    }
    assert.equal(
      JSON.parse(await readFile(join(directory, '词典/个人覆盖.json'), 'utf8'))['Synthetic preserved control'],
      '个人覆盖',
    );
    assert.equal(errors, '');
    await rpc(directory, { command: 'stop' });
    await until(() => child.exitCode === 0);
  } finally {
    await stopBackendChild(child);
    await closed;
    await rmRetry(directory);
  }
});
