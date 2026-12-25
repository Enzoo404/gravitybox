import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createRequire } from 'node:module';
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  AccountsManager,
  CloudQuotaAuthorityError,
  MockKeychainAdapter,
  evaluateStandbyCandidate,
} from '../dist/accounts.js';
import { AccountSwitchService } from '../dist/account-switch.js';
import { buildAccountQuotaOverview, subscriptionTierRank } from '../dist/account-quota.js';
import { decodeTopicRow, removeTopicRow, replaceTopicRow } from '../dist/upstream/state-vscdb-schema.js';
import {
  WindowsCredentialManagerAdapter,
  buildMacKeychainAddCommand,
} from '../dist/account-keychain.js';
import { GoogleAccountLogin } from '../dist/account-oauth.js';
import {
  probeLiveLanguageServerOnce,
  resolveProbeSubscriptionTier,
} from '../dist/account-probe.js';
import {
  applyFamilyWindows,
  matchModelToSharedPool,
  mergeGroupSets,
} from '../dist/quota.js';
import {
  SshRemoteRpcClient,
  mapRemoteRpcToHudInput,
} from '../dist/ssh-remote-rpc.js';
import { hasActiveAntigravitySshTunnel } from '../dist/ssh-context.js';
import {
  createProxyFetch,
  normalizeManualProxyUrl,
  parseEnvProxySnapshot,
  redactProxyUrl,
  shouldBypassProxy,
} from '../dist/proxy.js';
import { CacheMaintenance } from '../dist/maintenance.js';
import {
  checkRunningConversation,
  inspectPathTree,
  loadConversationIndex,
} from '../dist/maintenance-discovery.js';
import {
  executeMoves,
  readMaintenanceManifest,
  reconcileMoves,
} from '../dist/maintenance-journal.js';
import { atomicJson } from '../dist/files.js';

const require = createRequire(import.meta.url);

async function makeTempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

// ---------------------------------------------------------------------------
// C1-01: 切号回滚在 Keychain 未变更时跳过 writePassword，不卡死 pending 与滞留明文凭据
// ---------------------------------------------------------------------------
test('C1-01: switchAccount rollback skips writePassword when keychain already matches keychainBefore', async t => {
  const root = await makeTempDir(t, 'gb-c1-01-');
  const stateDir = join(root, 'state');
  const profileDir = join(root, 'profile');
  await mkdir(stateDir, { recursive: true });
  await mkdir(profileDir, { recursive: true });

  const mgr = new AccountsManager(stateDir);
  const accA = await mgr.upsertAccount({
    email: 'a@example.test',
    refreshToken: '1//refresh-a',
    accessToken: 'ya29.a',
    expiresIn: 3600,
  });
  const accB = await mgr.upsertAccount({
    email: 'b@example.test',
    refreshToken: '1//refresh-b',
    accessToken: 'ya29.b',
    expiresIn: 3600,
  });
  await mgr.setCurrentAccount(accA.id);

  let storedPassword = 'go-keyring-base64:initial-secret-a';
  let writeAttempts = 0;
  let failWrites = true;
  const flakyKeychain = {
    payloadEncoding: 'go-keyring-base64',
    async readPassword() {
      return storedPassword;
    },
    async writePassword(_service, _account, value) {
      writeAttempts += 1;
      if (failWrites) {
        throw new Error('synthetic keychain locked');
      }
      storedPassword = value;
    },
    async deletePassword() {
      storedPassword = null;
    },
  };

  const service = new AccountSwitchService(mgr, {
    stateDir,
    profile: profileDir,
    homeDir: join(root, 'home'),
    isRunning: async () => false,
    keychain: flakyKeychain,
  });

  await assert.rejects(
    () => service.switchAccount(accB.id),
    err => {
      assert.match(err.message, /synthetic keychain locked/);
      assert.doesNotMatch(err.message, /restore_blocked|无法恢复|blocked/);
      return true;
    },
  );
  assert.equal(writeAttempts, 1, '回滚阶段不得重复调用 writePassword');

  const journalRaw = await readFile(join(stateDir, 'account-switch-journal-stable.json'), 'utf8');
  const journal = JSON.parse(journalRaw);
  assert.equal(journal.status, 'rolled-back');
  assert.equal(journal.keychainBefore, null);
  assert.ok(!journalRaw.includes('1//refresh-b'), 'rolled-back 日志不得滞留明文凭据');

  // 恢复 Keychain 正常后立即可继续切号
  failWrites = false;
  const res = await service.switchAccount(accB.id);
  assert.equal(res.switchedTo, 'b@example.test');
});

// ---------------------------------------------------------------------------
// C1-02: AccountsManager.init() 删号日志跨平台恢复 + 拒绝越界伪造路径
// ---------------------------------------------------------------------------
test('C1-02: AccountsManager.init recovers deleted account journal via join/pathsEqual and rejects forged traversal paths', async t => {
  const root = await makeTempDir(t, 'gb-c1-02-');
  const stateDir = join(root, 'state');
  const mgr = new AccountsManager(stateDir);
  const acc = await mgr.upsertAccount({
    email: 'victim@example.test',
    refreshToken: '1//refresh-victim',
    accessToken: 'ya29.victim',
    expiresIn: 3600,
  });

  const accPath = join(stateDir, 'accounts', `${acc.id}.json`);
  const indexPath = join(stateDir, 'accounts.json');
  const tombstonesPath = join(stateDir, 'accounts-deleted.json');
  const beforeAcc = await readFile(accPath, 'utf8');
  const beforeIndex = await readFile(indexPath, 'utf8');
  const afterIndex = JSON.stringify({ version: '1.0', accounts: [], current_account_id: null }, null, 2) + '\n';
  const afterTombstones = JSON.stringify([{ id: acc.id, email: acc.email, at: Date.now() }], null, 2) + '\n';

  // 模拟删号在已删除 <id>.json 后、写 accounts.json 之前崩溃
  await unlink(accPath);
  await atomicJson(join(stateDir, 'account-delete-commit.json'), {
    version: 1,
    changes: [
      { path: accPath, before: beforeAcc, after: null },
      { path: indexPath, before: beforeIndex, after: afterIndex },
      { path: tombstonesPath, before: null, after: afterTombstones },
    ],
  });

  const mgr2 = new AccountsManager(stateDir);
  await mgr2.init();
  const idx = await mgr2.loadIndex();
  assert.equal(idx.accounts.length, 0, '崩溃恢复应完成删号前滚');

  // 伪造含 .. 越界路径的 journal 必须被拒绝
  await atomicJson(join(stateDir, 'account-delete-commit.json'), {
    version: 1,
    changes: [
      { path: join(stateDir, 'accounts', '..', 'escaped.json'), before: null, after: '{}' },
    ],
  });
  const mgr3 = new AccountsManager(stateDir);
  await assert.rejects(() => mgr3.init(), /记录无效|日志|journal|invalid/i);
});

// ---------------------------------------------------------------------------
// C1-03 + CE-08: exportAccountsBackup 严防状态目录内任何覆写（realpath / 大小写 / ..backup.json）
// ---------------------------------------------------------------------------
test('C1-03 & CE-08: exportAccountsBackup blocks stateDir writes via realpath, case-variants, symlink ancestors, and ..prefix filenames', async t => {
  const root = await makeTempDir(t, 'gb-c1-03-');
  const stateDir = join(root, 'StateDir');
  const externalDir = join(root, 'external');
  await mkdir(stateDir, { recursive: true });
  await mkdir(externalDir, { recursive: true });

  const mgr = new AccountsManager(stateDir);
  await mgr.upsertAccount({
    email: 'backup@example.test',
    refreshToken: '1//refresh-backup',
    accessToken: 'ya29.backup',
    expiresIn: 3600,
  });

  // 1. 直接指向状态目录内的各种内部文件和任意子目录、以及 CE-08 `..backup.json` 边界文件均被拒绝
  const nestedInState = join(stateDir, 'nested');
  await mkdir(nestedInState, { recursive: true });
  for (const forbidden of [
    join(stateDir, 'accounts.json'),
    join(stateDir, 'accounts-deleted.json'),
    join(stateDir, 'auto_switch.json'),
    join(stateDir, 'custom-inside-state.json'),
    join(stateDir, '..backup.json'),
    join(nestedInState, 'backup.json'),
  ]) {
    await assert.rejects(
      () => mgr.exportAccountsBackup(forbidden, true),
      /有效|路径|path/i,
      `必须拒绝导出到状态目录内: ${forbidden}`,
    );
  }

  // 2. macOS / Windows 大小写变体路径必须被拒绝
  if (process.platform === 'darwin' || process.platform === 'win32') {
    const caseVariantDir = join(root, 'statedir');
    await assert.rejects(
      () => mgr.exportAccountsBackup(join(caseVariantDir, 'Accounts.json'), true),
      /有效|路径|path/i,
    );
  }

  // 3. 祖先符号链接指向 stateDir，其下子目录并非直接 symlink，依赖 realpath / Windows 重解析点拦截
  const linkToState = join(root, 'state-alias');
  await symlink(stateDir, linkToState, process.platform === 'win32' ? 'junction' : undefined);
  await assert.rejects(
    () => mgr.exportAccountsBackup(join(linkToState, 'nested', 'backup.json'), true),
    /有效|路径|父目录|权限|path|parent/i,
  );

  // 4. CE-08: 位于 stateDir 同级外部目录的 `..backup.json` 应正常放行
  const siblingDotDot = join(root, '..backup.json');
  const res1 = await mgr.exportAccountsBackup(siblingDotDot, true);
  assert.equal(res1.count, 1);

  const okOut = join(externalDir, 'accounts-backup.json');
  const res2 = await mgr.exportAccountsBackup(okOut, true);
  assert.equal(res2.count, 1);
  if (process.platform !== 'win32') {
    const st = await lstat(okOut);
    assert.equal(st.mode & 0o777, 0o600);
  }
});

// ---------------------------------------------------------------------------
// C1-04: refreshQuota 异常与 403/Authority 落盘分支遵守 expectedRefresh 围栏
// ---------------------------------------------------------------------------
test('C1-04: refreshQuota failure branches honor expectedRefresh fence and do not clobber re-authorized account', async t => {
  const root = await makeTempDir(t, 'gb-c1-04-');
  const stateDir = join(root, 'state');
  const mgr = new AccountsManager(stateDir, {
    probeLiveOnce: async () => null,
  });

  const acc = await mgr.upsertAccount({
    email: 'fence@example.test',
    refreshToken: '1//rt-old',
    accessToken: 'ya29.old',
    expiresIn: 3600,
  });
  acc.quota = {
    models: [{ name: 'gemini-2.5-pro', percentage: 90, percentage_known: true, reset_time: '' }],
    quota_groups: [],
    last_updated: Math.floor(Date.now() / 1000),
    is_forbidden: false,
    subscription_tier: 'PRO',
    model_forwarding_rules: {},
    source: 'cloud',
  };
  await mgr.saveAccount(acc);

  let releaseProbe;
  let probeStarted = new Promise(resolve => {
    releaseProbe = resolve;
  });
  let triggerFail;
  let hangPromise = new Promise((_, reject) => {
    triggerFail = reject;
  });

  const liveMgr = new AccountsManager(stateDir, {
    probeLiveOnce: async () => {
      releaseProbe();
      return await hangPromise;
    },
  });

  // 场景 A: probeLiveOnce 失败期间并发更新凭据
  const refreshPromise = liveMgr.refreshQuota(acc.id);
  await probeStarted;

  // 在旧刷新挂起期间，用户重新授权写入新 refresh_token
  await liveMgr.upsertAccount({
    email: 'fence@example.test',
    refreshToken: '1//rt-new',
    accessToken: 'ya29.new',
    expiresIn: 3600,
  });

  // 让旧刷新失败
  triggerFail(new Error('invalid_grant stale token'));
  await assert.rejects(() => refreshPromise);

  const afterDisk = await liveMgr.getAccount(acc.id);
  assert.equal(afterDisk.token.refresh_token, '1//rt-new');
  assert.equal(afterDisk.quota_refresh_error, null, '旧刷新失败不得污染新授权账号报错');
  assert.equal(afterDisk.quota.models.length, 1, '旧刷新失败不得清空新授权账号历史配额');

  // 场景 B: CloudQuotaAuthorityError 期间并发更新凭据（验证不会清空新授权账号的 quota.models）
  let releaseAuth;
  const authEntered = new Promise(resolve => { releaseAuth = resolve; });
  let triggerAuthFail;
  const authHang = new Promise((_, reject) => { triggerAuthFail = reject; });
  releaseProbe = releaseAuth;
  hangPromise = authHang;
  liveMgr.invalidateRuntimeCaches();
  const authRefreshPromise = liveMgr.refreshQuota(acc.id);
  await authEntered;
  await liveMgr.upsertAccount({
    email: 'fence@example.test',
    refreshToken: '1//rt-newest',
    accessToken: 'ya29.newest',
    expiresIn: 3600,
  });
  triggerAuthFail(new CloudQuotaAuthorityError('stale authority failure'));
  await assert.rejects(() => authRefreshPromise, /stale authority failure/);
  const afterAuthDisk = await liveMgr.getAccount(acc.id);
  assert.equal(afterAuthDisk.token.refresh_token, '1//rt-newest');
  assert.equal(afterAuthDisk.quota_refresh_error, null);
  assert.equal(afterAuthDisk.quota.models.length, 1, '旧刷新 CloudQuotaAuthorityError 不得清空新授权账号配额');
});

// ---------------------------------------------------------------------------
// C1-05: 活跃桌面账号 live RetrieveUserQuotaSummary 瞬态失败无 OAuth 回退时保留历史快照
// ---------------------------------------------------------------------------
test('C1-05: active desktop account falls back to persistLiveResult when live summary fails and OAuth client is unconfigured', async t => {
  const root = await makeTempDir(t, 'gb-c1-05-');
  const stateDir = join(root, 'state');

  const prevClientId = process.env.GRAVITYBOX_GOOGLE_CLIENT_ID;
  const prevClientSecret = process.env.GRAVITYBOX_GOOGLE_CLIENT_SECRET;
  delete process.env.GRAVITYBOX_GOOGLE_CLIENT_ID;
  delete process.env.GRAVITYBOX_GOOGLE_CLIENT_SECRET;
  t.after(() => {
    if (prevClientId !== undefined) process.env.GRAVITYBOX_GOOGLE_CLIENT_ID = prevClientId;
    if (prevClientSecret !== undefined) process.env.GRAVITYBOX_GOOGLE_CLIENT_SECRET = prevClientSecret;
  });

  const nowSec = Math.floor(Date.now() / 1000);
  const oldSec = nowSec - 600;
  const futureReset = new Date((nowSec + 3600) * 1000).toISOString();

  const partialLiveStatus = {
    email: 'active@example.test',
    name: 'Active User',
    tier: 'PRO',
    quota: {
      models: [{ name: 'gemini-2.5-pro', percentage: 80, percentage_known: true, reset_time: futureReset }],
      quota_groups: [],
      last_updated: nowSec,
      is_forbidden: false,
      subscription_tier: 'PRO',
      model_forwarding_rules: {},
      source: 'live',
      refresh_state: {
        complete: false,
        endpointsAttempted: ['live:GetUserStatus', 'live:RetrieveUserQuotaSummary'],
        endpointsSucceeded: ['live:GetUserStatus'],
        missingFamilies: ['gemini'],
        missingWindows: [],
        carriedGroups: 0,
        refreshedAt: nowSec,
      },
    },
  };

  const mgr = new AccountsManager(stateDir, {
    probeLiveOnce: async () => partialLiveStatus,
  });
  const acc = await mgr.upsertAccount({
    email: 'active@example.test',
    refreshToken: '1//rt-active',
    accessToken: 'ya29.expired',
    expiryTimestamp: nowSec - 3600,
  });
  acc.quota = {
    models: [{ name: 'gemini-2.5-pro', percentage: 60, percentage_known: true, reset_time: futureReset }],
    quota_groups: [
      {
        display_name: 'Gemini',
        observed_at: oldSec,
        buckets: [
          {
            bucket_id: 'gemini-5h',
            window: '5h',
            remaining_fraction: 0.6,
            remaining_fraction_known: true,
            reset_time: futureReset,
            observed_at: oldSec,
          },
        ],
      },
    ],
    last_updated: oldSec,
    is_forbidden: false,
    subscription_tier: 'PRO',
    model_forwarding_rules: {},
    source: 'live',
  };
  await mgr.saveAccount(acc);

  const refreshed = await mgr.refreshQuota(acc.id);
  assert.equal(refreshed.quota.source, 'live');
  assert.equal(refreshed.quota.quota_groups.length, 1, '应通过 carryover 保留上次有效配额分组');
  assert.equal(refreshed.quota.stale_groups.length, 1, '应将沿用分组标记为 stale');
  assert.equal(refreshed.quota.last_updated, oldSec, '含 carryover 分组时 last_updated 应维持最旧分组观测时间');
  assert.equal(refreshed.quota_refresh_error, null);
});

// ---------------------------------------------------------------------------
// C1-06 + CE-09: SshRemoteRpcClient 总预算控制（含首轮 page===0 夹紧）与零孤儿 fetch
// ---------------------------------------------------------------------------
test('C1-06 & CE-09: SshRemoteRpcClient enforces MAX_EVAL_BUDGET_MS across multi-page and page===0 without leaking fetches', async () => {
  // 1) 多页分页在预算内优雅截断返回 complete: false + nextOffset，不再发出额外请求
  let fetchCalls = 0;
  const mockLocalStorage = { getItem: () => 'csrf-tok' };
  const makeMockFetch = (delayMs) => async (_url, init) => {
    fetchCalls += 1;
    const body = JSON.parse(init.body);
    const offset = body.generatorMetadataOffset ?? body.stepOffset ?? 0;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, delayMs);
      init.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
      }, { once: true });
    });
    if (_url.includes('GeneratorMetadata')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          generatorMetadata: [{ executionId: `exec-${offset}`, stepIndices: [offset] }],
          nextOffset: offset + 1,
          hasMore: true,
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        steps: [{ idx: offset, type: 15, status: 3 }],
        nextStepOffset: offset + 1,
        hasMore: true,
      }),
    };
  };

  const evalInMockWorld = (delayMs) => async (expr) => {
    const fn = new Function('localStorage', 'fetch', 'AbortController', `return (${expr});`);
    return await fn(mockLocalStorage, makeMockFetch(delayMs), AbortController);
  };

  const client = new SshRemoteRpcClient({
    cdp: { evaluate: evalInMockWorld(220) },
    getContextId: () => 7,
    timeoutMs: 2500,
    evalBudgetMs: 650,
  });

  const genRes = await client.getGeneratorMetadata('cascade-1', 0);
  const callsAfterReturn = fetchCalls;
  await new Promise(r => setTimeout(r, 300));
  assert.equal(fetchCalls, callsAfterReturn, '返回后不得继续泄漏后台 fetch 循环');
  assert.equal(genRes.ok, true);
  assert.equal(genRes.complete, false);
  assert.equal(genRes.partialReason, 'timeout');
  assert.ok(genRes.data.length >= 1 && genRes.data.length <= 3);
  assert.equal(genRes.nextOffset, genRes.data.length);

  // 2) CE-09: 首轮 page === 0 同样受 evalBudgetMs 夹紧，不会被长 timeoutMs 突破 CDP 6s 上限
  const t0 = Date.now();
  const slowFirstPageClient = new SshRemoteRpcClient({
    cdp: { evaluate: evalInMockWorld(3000) },
    getContextId: () => 7,
    timeoutMs: 5000,
    evalBudgetMs: 400,
  });
  const firstPageRes = await slowFirstPageClient.getTrajectorySteps('cascade-slow-0', 0);
  const elapsed = Date.now() - t0;
  assert.equal(firstPageRes.ok, false);
  assert.equal(firstPageRes.reason, 'timeout');
  assert.ok(elapsed < 1200, `page===0 应在 evalBudgetMs(400ms) 内超时中止，实测 ${elapsed}ms`);

  // 3) evaluateInWorld 识别 CDP 超时为 reason: 'timeout'
  const cdpTimeoutClient = new SshRemoteRpcClient({
    cdp: { evaluate: async () => { throw new Error('CDP request timeout after 6000ms'); } },
    getContextId: () => 7,
  });
  const timeoutRes = await cdpTimeoutClient.getGeneratorMetadata('cascade-2', 0);
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.reason, 'timeout');
});

// ---------------------------------------------------------------------------
// C1-07 + CE-02: proxy.ts 回环 IPv4-mapped IPv6 / 0.0.0.0 / [::] 识别与跨边界 3xx SSRF 防护
// ---------------------------------------------------------------------------
test('C1-07 & CE-02: proxy detects hex IPv4-mapped IPv6 & 0.0.0.0/[::] and blocks only cross-boundary redirects to loopback', async t => {
  // 1. shouldBypassProxy 正确识别十六进制 IPv4-mapped IPv6 与 0.0.0.0/[::]
  assert.equal(shouldBypassProxy('http://[::ffff:127.0.0.1]:9222/json', [], ''), true);
  assert.equal(shouldBypassProxy('http://[::ffff:127.0.0.2]:9222/json', [], ''), true);
  assert.equal(shouldBypassProxy('http://0.0.0.0:9222/json', [], ''), true);
  assert.equal(shouldBypassProxy('http://[::]:9222/json', [], ''), true);

  // 2. 启动本地 mock HTTP 代理，返回 302 指向各类回环地址
  const proxyServer = http.createServer((req, res) => {
    const target = req.url || '';
    if (target.endsWith('/to-127')) {
      res.writeHead(302, { Location: 'http://127.0.0.1:9222/json' });
      res.end();
      return;
    }
    if (target.endsWith('/to-v6-mapped')) {
      res.writeHead(302, { Location: 'http://[::ffff:127.0.0.1]:9222/json' });
      res.end();
      return;
    }
    if (target.endsWith('/to-zero')) {
      res.writeHead(302, { Location: 'http://0.0.0.0:9222/json' });
      res.end();
      return;
    }
    if (target.endsWith('/to-unspec-v6')) {
      res.writeHead(302, { Location: 'http://[::]:9222/json' });
      res.end();
      return;
    }
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise(resolve => proxyServer.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    proxyServer.closeAllConnections?.();
    return new Promise(resolve => proxyServer.close(resolve));
  });
  const proxyPort = proxyServer.address().port;

  let directCalls = 0;
  const proxiedFetch = createProxyFetch({
    directFetch: async (url) => {
      directCalls += 1;
      return new Response(`direct:${url}`, { status: 200 });
    },
    resolveProxy: async () => ({
      mode: 'manual',
      httpUrl: `http://127.0.0.1:${proxyPort}`,
      httpsUrl: `http://127.0.0.1:${proxyPort}`,
      exceptions: [],
    }),
  });

  for (const path of ['/to-127', '/to-v6-mapped', '/to-zero', '/to-unspec-v6']) {
    await assert.rejects(
      () => proxiedFetch(`http://public.example.invalid${path}`),
      TypeError,
      `外网 302 重定向到回环 (${path}) 必须被阻断`,
    );
  }
  assert.equal(directCalls, 0, '阻断 SSRF 重定向后不得向回环地址发起 directFetch');

  // 3. CE-02: 初始即回环请求站内 302 重定向至回环正常放行
  const localServer = http.createServer((req, res) => {
    if (req.url === '/start') {
      res.writeHead(302, { Location: '/final' });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('local-redirect-ok');
  });
  await new Promise(resolve => localServer.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    localServer.closeAllConnections?.();
    return new Promise(resolve => localServer.close(resolve));
  });
  const localPort = localServer.address().port;

  const loopbackFetch = createProxyFetch({
    resolveProxy: async () => ({
      mode: 'manual',
      httpUrl: `http://127.0.0.1:${proxyPort}`,
      httpsUrl: `http://127.0.0.1:${proxyPort}`,
      exceptions: [],
    }),
  });
  const localRes = await loopbackFetch(`http://127.0.0.1:${localPort}/start`);
  assert.equal(localRes.status, 200);
  assert.equal(await localRes.text(), 'local-redirect-ok');
});

// ---------------------------------------------------------------------------
// C1-08 + CE-10: maintenance.ts 仅检查相对路径且大小写无关（User 用户名正常 + 拦截 STATE.VSCDB）
// ---------------------------------------------------------------------------
test('C1-08 & CE-10: maintenance allows profile under User directory while blocking case-variant protected targets', async t => {
  const root = await makeTempDir(t, 'gb-c1-08-');
  const profileDir = join(root, 'User', 'Antigravity');
  const trashDir = join(root, 'trash');
  const cacheDir = join(profileDir, 'Cache');
  await mkdir(cacheDir, { recursive: true });
  await mkdir(trashDir, { recursive: true });
  await writeFile(join(cacheDir, 'entry.bin'), 'cached-bytes');

  const maint = new CacheMaintenance(profileDir, trashDir, async () => 'stopped', {
    browserRunning: async () => 'stopped',
  });

  // 1. 位于 .../User/Antigravity/Cache 必须正常清理与恢复
  const cleared = await maint.smartClear({ scopes: ['runtime_cache'] });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.moved, 1);
  assert.ok(cleared.snapshotId.startsWith('GravityBox-缓存-'));

  const restored = await maint.restore(cleared.snapshotId);
  assert.equal(restored.ok, true);
  assert.equal(await readFile(join(cacheDir, 'entry.bin'), 'utf8'), 'cached-bytes');

  // 2. 伪造 Schema V2 恢复清单以大小写变体指向受保护路径 STATE.VSCDB / COOKIES 必须被拒绝
  for (const evilTarget of [
    join(profileDir, 'user', 'globalStorage', 'STATE.VSCDB'),
    join(profileDir, 'COOKIES'),
  ]) {
    const snapId = `GravityBox-缓存-${Date.now() + Math.floor(Math.random() * 10000)}`;
    const snapDir = join(trashDir, snapId);
    const payload = join(snapDir, 'items', 'Cache', '1-evil');
    await mkdir(dirname(payload), { recursive: true });
    await writeFile(payload, 'evil-data');
    await atomicJson(join(snapDir, '恢复清单.json'), {
      schema: 2,
      at: new Date().toISOString(),
      moved: [{ entryName: 'Cache', from: evilTarget, to: payload }],
      totalBytes: 9,
      fileCount: 1,
      scope: ['Cache'],
    });
    await assert.rejects(
      () => maint.restore(snapId),
      /保护|protected/i,
      `必须拦截大小写变体受保护目标: ${evilTarget}`,
    );
  }
});

// ---------------------------------------------------------------------------
// C1-09: maintenance-journal.ts 模拟 Windows 跨卷 EXDEV 改写 dev:ino 的完整回滚与防篡改
// ---------------------------------------------------------------------------
test('C1-09: maintenance-journal recovers cross-volume EXDEV moves via destIdentity and size+digest while blocking tampering', async t => {
  // 模拟 EXDEV：先复制出新 inode 再删除源文件，确保 move.to 拥有与 move.from 完全不同的 dev:ino
  const crossVolumeMove = async (from, to) => {
    await cp(from, to, { recursive: true });
    await rm(from, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  };

  // Case A: 第 1 项跨卷移动持久化 destIdentity 后，第 2 项失败 -> 自动回滚至 rolled-back
  {
    const dir = await makeTempDir(t, 'gb-c1-09a-');
    const from1 = join(dir, 'src1');
    const to1 = join(dir, 'dst1');
    const from2 = join(dir, 'src2');
    const to2 = join(dir, 'dst2');
    await writeFile(from1, 'payload-one');
    await writeFile(from2, 'payload-two');
    const manifestPath = join(dir, 'manifest.json');

    let guardCalls = 0;
    await assert.rejects(
      () => executeMoves(
        manifestPath,
        {},
        [{ from: from1, to: to1 }, { from: from2, to: to2 }],
        async () => {
          guardCalls += 1;
          if (guardCalls === 4) throw new Error('synthetic antivirus lock on item 2');
        },
        {},
        atomicJson,
        crossVolumeMove,
      ),
      /synthetic antivirus lock/,
    );

    const m = await readMaintenanceManifest(manifestPath);
    assert.equal(m.transaction.phase, 'rolled-back');
    assert.ok(m.transaction.moves[0].destIdentity, '应记录跨卷移动后的新 destIdentity');
    assert.equal(await readFile(from1, 'utf8'), 'payload-one');
    assert.equal(await readFile(from2, 'utf8'), 'payload-two');
  }

  // Case B: 模拟跨卷复制删源后、destIdentity 落盘前崩溃 -> reconcileMoves 通过 size+digest 核验回滚
  {
    const dir = await makeTempDir(t, 'gb-c1-09b-');
    const from1 = join(dir, 'src1');
    const to1 = join(dir, 'dst1');
    await writeFile(from1, 'crash-before-dest-id');
    const manifestPath = join(dir, 'manifest.json');

    let persistCount = 0;
    const crashingPersist = async (p, val) => {
      persistCount += 1;
      if (persistCount === 1) {
        await atomicJson(p, val);
        return;
      }
      throw new Error('crash before destIdentity persist');
    };

    await assert.rejects(
      () => executeMoves(
        manifestPath,
        {},
        [{ from: from1, to: to1 }],
        async () => {},
        {},
        crashingPersist,
        crossVolumeMove,
      ),
      /crash before destIdentity persist/,
    );

    const m = await readMaintenanceManifest(manifestPath);
    assert.equal(m.transaction.phase, 'rolled-back');
    assert.equal(await readFile(from1, 'utf8'), 'crash-before-dest-id');
  }

  // Case C: 目标路径被外部篡改为不同内容 -> 即使无 destIdentity 也必须阻断并进入 recovery-required
  {
    const dir = await makeTempDir(t, 'gb-c1-09c-');
    const from1 = join(dir, 'src1');
    const to1 = join(dir, 'dst1');
    await writeFile(from1, 'original-content');
    const manifestPath = join(dir, 'manifest.json');
    const origStat = await lstat(from1);
    // 先创建 to1 再删除 from1，防止 Linux ext4 复用刚释放的同一 dev:ino 导致误判为同卷原位重命名
    await writeFile(to1, 'tampered-different-content');
    await rm(from1);
    await atomicJson(manifestPath, {
      transaction: {
        phase: 'prepared',
        purpose: 'clear',
        moves: [{
          from: from1,
          to: to1,
          identity: `${origStat.dev}:${origStat.ino}`,
          size: 16,
          digest: '0'.repeat(64),
        }],
      },
    });

    await assert.rejects(
      () => reconcileMoves(manifestPath, JSON.parse(JSON.stringify({
        transaction: {
          phase: 'prepared',
          purpose: 'clear',
          moves: [{
            from: from1,
            to: to1,
            identity: `${origStat.dev}:${origStat.ino}`,
            size: 16,
            digest: '0'.repeat(64),
          }],
        },
      })), async () => {}),
    );
    const m = await readMaintenanceManifest(manifestPath);
    assert.equal(m.transaction.phase, 'recovery-required');
  }
});

// ---------------------------------------------------------------------------
// C1-10: account-state.ts 负长度 varint 不死循环不 OOM
// ---------------------------------------------------------------------------
test('C1-10: account-state rejects negative varint length without infinite loop or OOM', () => {
  // tag = 0x0a (field 1, wireType 2), followed by 10-byte negative varint (-11)
  const evilBase64 = Buffer.from([0x0a, 0xf5, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]).toString('base64');
  const t0 = Date.now();
  assert.equal(decodeTopicRow(evilBase64, 'sentinel'), null);
  assert.throws(() => replaceTopicRow(evilBase64, 'sentinel', Buffer.from('abc')), /不完整|incomplete/i);
  assert.throws(() => removeTopicRow(evilBase64, 'sentinel'), /不完整|incomplete/i);
  assert.ok(Date.now() - t0 < 200, '损坏 protobuf 必须在毫秒内安全退出');
});

// ---------------------------------------------------------------------------
// C1-11 & C1-12: switchAccount 延迟绑定 journal 保护 7 天日志 + 无 CLI 文件时不覆写新登 CLI 账号
// ---------------------------------------------------------------------------
test('C1-11 & C1-12: archive failure preserves previous 7-day journal; rollback does not overwrite newly created CLI credentials', async t => {
  const root = await makeTempDir(t, 'gb-c1-11-12-');
  const stateDir = join(root, 'state');
  const profileDir = join(root, 'profile');
  const homeDir = join(root, 'home');
  await mkdir(stateDir, { recursive: true });
  await mkdir(profileDir, { recursive: true });
  await mkdir(join(homeDir, '.gemini'), { recursive: true });

  const mgr = new AccountsManager(stateDir);
  const accA = await mgr.upsertAccount({ email: 'a@example.test', refreshToken: '1//rt-a', accessToken: 'ya29.a', expiresIn: 3600 });
  const accB = await mgr.upsertAccount({ email: 'b@example.test', refreshToken: '1//rt-b', accessToken: 'ya29.b', expiresIn: 3600 });
  await mgr.setCurrentAccount(accA.id);

  const keychain = new MockKeychainAdapter();
  await keychain.writePassword('gemini', 'antigravity', 'go-keyring-base64:init-a');

  const service = new AccountSwitchService(mgr, {
    stateDir,
    profile: profileDir,
    homeDir,
    isRunning: async () => false,
    keychain,
  });

  // 1) 切号 A -> B（此时不存在任何 CLI 凭据文件）
  await service.switchAccount(accB.id);
  const journalPath = join(stateDir, 'account-switch-journal-stable.json');
  const completeJournalRaw = await readFile(journalPath, 'utf8');
  const completeJournal = JSON.parse(completeJournalRaw);
  assert.equal(completeJournal.status, 'complete');
  assert.deepEqual(completeJournal.cliSnapshots, [], '新版日志应显式落盘空 cliSnapshots 数组');

  // 2) C1-11: 把 account-switch-backups 置为普通文件迫使 archivePreviousJournal 失败
  const backupsBlocker = join(stateDir, 'account-switch-backups');
  await rm(backupsBlocker, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  await writeFile(backupsBlocker, 'not-a-directory');
  await assert.rejects(() => service.switchAccount(accA.id));
  assert.equal(await readFile(journalPath, 'utf8'), completeJournalRaw, '归档失败不得毁坏上一次 complete 7 天日志');
  await unlink(backupsBlocker);

  // 3) C1-12: 切号后用户在 agy CLI 登录了全新第三方账号 C -> 执行 rollback 不得覆写账号 C
  const cliPath = join(homeDir, '.gemini', 'antigravity-oauth-token');
  const cliAccountC = JSON.stringify({
    token: { email: 'c@example.test', refresh_token: '1//rt-c', access_token: 'ya29.c' },
    id_token_email: 'c@example.test',
  });
  await writeFile(cliPath, cliAccountC);
  await service.rollback();
  assert.equal(await readFile(cliPath, 'utf8'), cliAccountC, '切号前无 CLI 凭据文件时回滚不得覆写新登录的 CLI 账号 C');
});

// ---------------------------------------------------------------------------
// C1-13 & C1-14: upsertAccount 防跨邮箱 id 碰撞串写 + importAccountsFromJson 保留较新 token & 先清墓碑
// ---------------------------------------------------------------------------
test('C1-13 & C1-14: upsertAccount prevents cross-email id collision; import preserves fresher token and clears tombstones first', async t => {
  const root = await makeTempDir(t, 'gb-c1-13-14-');
  const stateDir = join(root, 'state');
  const mgr = new AccountsManager(stateDir);

  // C1-13
  const alice = await mgr.upsertAccount({
    id: 'acc-shared-1',
    email: 'alice@example.test',
    refreshToken: '1//rt-alice',
    accessToken: 'ya29.alice-fresh',
    expiresIn: 7200,
  });
  const bob = await mgr.upsertAccount({
    id: 'acc-shared-1',
    email: 'bob@example.test',
    refreshToken: '1//rt-bob',
    accessToken: 'ya29.bob',
    expiresIn: 3600,
  });
  assert.notEqual(bob.id, alice.id, '异邮箱碰撞 id 必须分配独立 UUID');
  const aliceReloaded = await mgr.getAccount(alice.id);
  assert.equal(aliceReloaded.token.refresh_token, '1//rt-alice');
  assert.equal(aliceReloaded.email, 'alice@example.test');

  // C1-14 Part 1: 重导同 refresh_token 但含过期 access_token 的旧备份不得倒退新鲜 access_token
  const staleBackup = join(root, 'stale-alice.json');
  await writeFile(staleBackup, JSON.stringify({
    email: 'alice@example.test',
    refresh_token: '1//rt-alice',
    access_token: 'ya29.alice-old-expired',
    expiry_timestamp: Math.floor(Date.now() / 1000) - 600,
  }));
  await mgr.importAccountsFromJson([staleBackup]);
  const aliceAfterImport = await mgr.getAccount(alice.id);
  assert.equal(aliceAfterImport.token.access_token, 'ya29.alice-fresh');
  assert.equal(aliceAfterImport.token.expiry_timestamp, alice.token.expiry_timestamp);

  // C1-14 Part 2: 先删号生成墓碑，再重导该账号 -> 墓碑在写盘前已清，重启 init 不会误删
  await mgr.deleteAccount(bob.id);
  const tombBefore = JSON.parse(await readFile(join(stateDir, 'accounts-deleted.json'), 'utf8'));
  assert.ok(tombBefore.some(item => item.email === 'bob@example.test'));
  const reimportBob = join(root, 'reimport-bob.json');
  await writeFile(reimportBob, JSON.stringify({
    email: 'bob@example.test',
    refresh_token: '1//rt-bob-new',
    access_token: 'ya29.bob-new',
    expires_in: 3600,
  }));
  await mgr.importAccountsFromJson([reimportBob]);
  const tombAfter = JSON.parse(await readFile(join(stateDir, 'accounts-deleted.json'), 'utf8'));
  assert.ok(!tombAfter.some(item => item.email === 'bob@example.test'));
  const mgrRestarted = new AccountsManager(stateDir);
  await mgrRestarted.init();
  const idxAfterRestart = await mgrRestarted.loadIndex();
  assert.ok(idxAfterRestart.accounts.some(a => a.email === 'bob@example.test'));
});

// ---------------------------------------------------------------------------
// C1-15 & C1-16 & C1-17: harvest 锁内合并防丢更新 + 探针代际守卫 + 远端时间戳与 carryover
// ---------------------------------------------------------------------------
test('C1-15, C1-16 & C1-17: harvest preserves concurrent rename, probe guards stale cache, syncRemoteObservedQuota validates stamp and carryover', async t => {
  const root = await makeTempDir(t, 'gb-c1-15-17-');
  const stateDir = join(root, 'state');
  const nowSec = Math.floor(Date.now() / 1000);

  // C1-15: harvest 慢速读取期间并发 renameAccount，两者均保留
  const mgr = new AccountsManager(stateDir);
  const acc = await mgr.upsertAccount({
    email: 'harvest@example.test',
    name: 'OldName',
    refreshToken: '1//rt-h1',
    accessToken: 'ya29.h-old',
    expiryTimestamp: nowSec + 100,
  });

  let releaseRead;
  const readEntered = new Promise(resolve => { releaseRead = resolve; });
  let resolveKeychain;
  const keychainGate = new Promise(resolve => { resolveKeychain = resolve; });
  const slowKeychain = {
    async readPassword() {
      releaseRead();
      await keychainGate;
      const rawJson = JSON.stringify({
        token: {
          email: 'harvest@example.test',
          refresh_token: '1//rt-h1',
          access_token: 'ya29.h-fresh',
          expiry_timestamp: nowSec + 3600,
        },
        id_token_email: 'harvest@example.test',
      });
      return `go-keyring-base64:${Buffer.from(rawJson, 'utf8').toString('base64')}`;
    },
    async writePassword() {},
    async deletePassword() {},
  };

  const harvestPromise = mgr.harvestTokenForAccountId(acc.id, {
    keychain: slowKeychain,
    homeDir: join(root, 'empty-home'),
    profileDir: join(root, 'empty-profile'),
  });
  await readEntered;
  await mgr.renameAccount(acc.id, 'RenamedDuringHarvest');
  resolveKeychain();
  const harvested = await harvestPromise;
  assert.ok(harvested);
  assert.equal(harvested.name, 'RenamedDuringHarvest', '并发重命名不得被 harvest 覆盖');
  assert.equal(harvested.token.access_token, 'ya29.h-fresh');

  // C1-16: probeLiveLanguageServer 代际守卫 & setTarget 清空 inFlightForceProbe
  let resolveP1, resolveP2;
  let probeCall = 0;
  const probeMgr = new AccountsManager(stateDir, {
    probeLiveOnce: () => {
      probeCall += 1;
      if (probeCall === 1) return new Promise(r => { resolveP1 = r; });
      return new Promise(r => { resolveP2 = r; });
    },
  });
  const p1 = probeMgr.probeLiveLanguageServer(globalThis.fetch, { forceRefresh: false });
  const p2 = probeMgr.probeLiveLanguageServer(globalThis.fetch, { forceRefresh: true });
  resolveP2({ email: 'fresh@example.test', tier: 'PRO', quota: { models: [], quota_groups: [], last_updated: nowSec, is_forbidden: false, model_forwarding_rules: {} } });
  await p2;
  resolveP1({ email: 'stale@example.test', tier: 'FREE', quota: { models: [], quota_groups: [], last_updated: nowSec - 500, is_forbidden: false, model_forwarding_rules: {} } });
  await p1;
  const cached = await probeMgr.probeLiveLanguageServer(globalThis.fetch, { forceRefresh: false });
  assert.equal(cached.email, 'fresh@example.test', '慢返回的旧被动探针不得覆盖强刷缓存');

  // C1-17: remoteStamp <= 0 被拒；部分 carryover 的 last_updated 取最旧分组时间戳
  const futureReset = new Date((nowSec + 3600) * 1000).toISOString();
  const baseAccount = await mgr.getAccount(acc.id);
  baseAccount.quota = {
    models: [{ name: 'gemini-2.5-pro', percentage: 70, percentage_known: true, reset_time: futureReset }],
    quota_groups: [
      { display_name: 'Gemini', observed_at: 1000, buckets: [{ bucket_id: 'gemini-5h', window: '5h', remaining_fraction: 0.7, remaining_fraction_known: true, reset_time: futureReset, observed_at: 1000 }] },
      { display_name: 'Claude/GPT', observed_at: 1000, buckets: [{ bucket_id: 'claude-weekly', window: 'weekly', remaining_fraction: 0.8, remaining_fraction_known: true, reset_time: futureReset, observed_at: 1000 }] },
    ],
    last_updated: 1000,
    is_forbidden: false,
    subscription_tier: 'PRO',
    model_forwarding_rules: {},
    source: 'live',
  };
  await mgr.saveAccount(baseAccount);

  const ignoredZero = await mgr.syncRemoteObservedQuota(acc.id, {
    models: [{ name: 'gemini-2.5-pro', percentage: 10, percentage_known: true, reset_time: futureReset }],
    quota_groups: [],
    last_updated: 0,
    is_forbidden: false,
    model_forwarding_rules: {},
  });
  assert.equal(ignoredZero.quota.last_updated, 1000, 'remoteStamp<=0 不得覆盖有效磁盘配额');

  const partialCarryover = await mgr.syncRemoteObservedQuota(acc.id, {
    models: [{ name: 'gemini-2.5-pro', percentage: 90, percentage_known: true, reset_time: futureReset }],
    quota_groups: [
      { display_name: 'Gemini', observed_at: 2000, buckets: [{ bucket_id: 'gemini-5h', window: '5h', remaining_fraction: 0.9, remaining_fraction_known: true, reset_time: futureReset, observed_at: 2000 }] },
    ],
    last_updated: 2000,
    is_forbidden: false,
    model_forwarding_rules: {},
  });
  assert.equal(partialCarryover.quota.stale_groups.length, 1);
  assert.equal(partialCarryover.quota.last_updated, 1000, '存在 carryover 分组时 last_updated 必须取最旧分组观测时间');
});

// ---------------------------------------------------------------------------
// C1-18, C1-19, 1A-13, C1-20: quota.ts & account-quota.ts & account-probe.ts
// ---------------------------------------------------------------------------
test('C1-18, C1-19, C1-20 & 1A-13: mergeGroupSets window key, limitingReset priority, standby evaluation, and underscore tier matching', () => {
  // C1-18: production vs sandbox 同 5h 窗口不同 bucket_id + other:foo vs other:foo:bar
  const merged = mergeGroupSets([
    [{
      display_name: 'Gemini',
      family: 'gemini',
      observed_at: 2000,
      stale: false,
      source: 'cloud',
      buckets: [{ bucket_id: 'prod_5h', window: '5h', remaining_fraction: 0.8, remaining_fraction_known: true, reset_time: null, disabled: false, observed_at: 2000, stale: false, source: 'cloud' }],
    }, {
      display_name: 'Foo',
      family: 'other',
      observed_at: 2000,
      stale: false,
      source: 'cloud',
      buckets: [{ bucket_id: 'foo_b', window: 'unspecified', remaining_fraction: 0.9, remaining_fraction_known: true, reset_time: null, disabled: false, observed_at: 2000, stale: false, source: 'cloud' }],
    }],
    [{
      display_name: 'Gemini',
      family: 'gemini',
      observed_at: 2000,
      stale: false,
      source: 'cloud',
      buckets: [{ bucket_id: 'sandbox_5h', window: '5h', remaining_fraction: 0.1, remaining_fraction_known: true, reset_time: null, disabled: false, observed_at: 2000, stale: false, source: 'cloud' }],
    }, {
      display_name: 'Foo:Bar',
      family: 'other',
      observed_at: 2000,
      stale: false,
      source: 'cloud',
      buckets: [{ bucket_id: 'foobar_b', window: 'unspecified', remaining_fraction: 0.2, remaining_fraction_known: true, reset_time: null, disabled: false, observed_at: 2000, stale: false, source: 'cloud' }],
    }],
  ]);
  const gemGroup = merged.find(g => g.family === 'gemini');
  assert.equal(gemGroup.buckets.length, 1);
  assert.equal(gemGroup.buckets[0].remaining_fraction, 0.8);
  const fooGroup = merged.find(g => g.display_name === 'Foo');
  assert.equal(fooGroup.buckets.length, 1);
  assert.equal(fooGroup.buckets[0].bucket_id, 'foo_b');

  // C1-19: applyFamilyWindows 等值时 limitingReset 保持 5h 与 quota_bucket_id 一致
  const reset5h = '2026-12-01T12:00:00.000Z';
  const resetWeekly = '2026-12-08T00:00:00.000Z';
  const applied = applyFamilyWindows([{
    name: 'gemini-2.5-pro',
    model_id: 'gemini-2.5-pro',
    display_name: 'Gemini 2.5 Pro',
    family: 'gemini',
    disabled: false,
    own_percentage: null,
    own_percentage_known: false,
    own_reset_time: null,
    own_observed_at: null,
    own_stale: false,
    family_5h: null,
    family_weekly: null,
    effective_percentage: null,
    effective_known: false,
    percentage: 0,
    percentage_known: false,
    reset_time: '',
    quota_source: 'cloud',
    stale: false,
    is_argon: false,
    is_carbon: false,
  }], {
    gemini: {
      fiveHour: { remaining: 1, known: true, stale: false, resetTime: reset5h, observedAt: 1000, source: 'cloud' },
      weekly: { remaining: 1, known: true, stale: false, resetTime: resetWeekly, observedAt: 1000, source: 'cloud' },
    },
    claude: { fiveHour: null, weekly: null },
    argon: { fiveHour: null, weekly: null },
    carbon: { fiveHour: null, weekly: null },
  });
  assert.equal(applied[0].quota_bucket_id, 'gemini-5h');
  assert.equal(applied[0].reset_time, reset5h);

  // 1A-13: 下划线枚举套餐识别
  assert.equal(resolveProbeSubscriptionTier({ userTier: { id: 'g1_pro_tier' } }), 'PRO');
  assert.equal(resolveProbeSubscriptionTier({ userTier: { id: 'SUBSCRIPTION_TIER_PRO' } }), 'PRO');
  assert.equal(resolveProbeSubscriptionTier({ userTier: { id: 'GOOGLE_AI_ULTRA' } }), 'ULTRA');
  assert.equal(resolveProbeSubscriptionTier({ userTier: { id: 'free_tier' } }), 'FREE');
  assert.equal(resolveProbeSubscriptionTier({ userTier: { id: 'workspace_business' } }), 'TEAM');
  assert.equal(subscriptionTierRank({ quota: { subscription_tier: 'g1_pro_tier' } }), 3);
  const overviewFree = buildAccountQuotaOverview({
    quota: { models: [], quota_groups: [], last_updated: 1000, is_forbidden: false, subscription_tier: 'free_tier', model_forwarding_rules: {} },
  });
  assert.equal(overviewFree.subscriptionTier, 'FREE');
  const pooledUltra = matchModelToSharedPool(
    {
      name: 'custom-other-model',
      model_id: 'custom-other-model',
      display_name: 'Custom',
      family: 'other',
      disabled: false,
      own_percentage: 80,
      own_percentage_known: true,
      own_reset_time: null,
      own_observed_at: 1000,
      own_stale: false,
      family_5h: null,
      family_weekly: null,
      effective_percentage: null,
      effective_known: false,
      percentage: 80,
      percentage_known: true,
      reset_time: '',
      quota_source: 'cloud',
      stale: false,
      is_argon: false,
      is_carbon: false,
    },
    {
      gemini: { fiveHour: { remaining: 0.8, known: true, stale: false, resetTime: null, observedAt: 1000, source: 'cloud' }, weekly: null },
      claude: { fiveHour: null, weekly: null },
      argon: { fiveHour: null, weekly: null },
      carbon: { fiveHour: null, weekly: null },
    },
    [],
    'g1_ultra_tier',
  );
  assert.equal(pooledUltra?.family, 'gemini');

  // C1-20: 未知桶 null fraction 不触发 cooldown_elapsed；模型级未过期 0% 拦截推荐；other 模型共享池映射
  const nowMs = Date.now();
  const pastIso = new Date(nowMs - 600_000).toISOString();
  const futureIso = new Date(nowMs + 3600_000).toISOString();
  const baseAcc = (quota) => ({
    id: 'cand-1',
    email: 'cand@example.test',
    name: 'Cand',
    token: { refresh_token: '1//rt', access_token: 'ya29.ok', expires_in: 3600, expiry_timestamp: Math.floor(nowMs / 1000) + 3600 },
    quota,
    disabled: false,
    protected_models: [],
    validation_blocked: false,
    created_at: 1000,
    last_used: 1000,
  });

  // 1) 未知 fraction 的过期旧桶不得误推为 cooldown_elapsed
  const unknownBucketEval = evaluateStandbyCandidate(baseAcc({
    models: [],
    quota_groups: [{
      display_name: 'Gemini',
      buckets: [{ bucket_id: 'gemini-5h', window: '5h', remaining_fraction: null, reset_time: pastIso }],
    }],
    last_updated: Math.floor(nowMs / 1000),
    is_forbidden: false,
    model_forwarding_rules: {},
  }), 'gemini', { nowMs });
  assert.equal(unknownBucketEval, null);

  // 2) Gemini 5h 已过重置但 Claude 模型级 own_percentage=0（未过期）时返回 null
  const halfDepletedEval = evaluateStandbyCandidate(baseAcc({
    models: [
      { name: 'gemini-2.5-pro', family: 'gemini', percentage: 0, percentage_known: true, own_percentage: 0, own_percentage_known: true, own_reset_time: pastIso, reset_time: pastIso },
      { name: 'claude-sonnet-4', family: 'claude', percentage: 0, percentage_known: true, own_percentage: 0, own_percentage_known: true, own_reset_time: futureIso, reset_time: futureIso },
    ],
    quota_groups: [{
      display_name: 'Gemini',
      buckets: [{ bucket_id: 'gemini-5h', window: '5h', remaining_fraction: 0, remaining_fraction_known: true, reset_time: pastIso }],
    }],
    last_updated: Math.floor(nowMs / 1000),
    is_forbidden: false,
    model_forwarding_rules: {},
  }), 'all', { nowMs });
  assert.equal(halfDepletedEval, null);

  // 3) other 模型通过 description 并入 Gemini 共享池时正常评估
  const pooledOtherEval = evaluateStandbyCandidate(baseAcc({
    models: [
      { name: 'mystery-x-1', display_name: 'Mystery X 1', family: 'other', percentage: 85, percentage_known: true, own_percentage: 85, own_percentage_known: true, reset_time: futureIso },
    ],
    quota_groups: [{
      display_name: 'Gemini',
      description: 'Shared with Mystery X 1 and Gemini 2.5 Pro',
      buckets: [{ bucket_id: 'gemini-5h', window: '5h', remaining_fraction: 0.85, remaining_fraction_known: true, reset_time: futureIso }],
    }],
    last_updated: Math.floor(nowMs / 1000),
    is_forbidden: false,
    model_forwarding_rules: {},
  }), 'mystery-x-1', { nowMs });
  assert.equal(pooledOtherEval?.tier, 'fresh');
});

// ---------------------------------------------------------------------------
// C1-21: convertRemoteGenMetadata 透传 createdAt，正确剔除远端 BTW 分叉前未挂步克隆 generation
// ---------------------------------------------------------------------------
test('C1-21: mapRemoteRpcToHudInput filters pre-fork unlinked generations using createdAt', () => {
  const hudInput = mapRemoteRpcToHudInput({
    conversationId: 'btw-child-1',
    summary: {
      cascadeId: 'btw-child-1',
      trajectoryType: 22,
      stepCount: 6,
      forkStepIndex: 4,
      forkParentCascadeId: 'parent-1',
      lastModifiedTime: new Date(2000 * 1000).toISOString(),
    },
    steps: [
      { idx: 4, type: 15, status: 3, metadata: { createdAt: new Date(1050 * 1000).toISOString() } },
      { idx: 5, type: 15, status: 3, metadata: { createdAt: new Date(1800 * 1000).toISOString() } },
    ],
    generatorMetadata: [
      // 分叉前产生的无 stepIndices 重试记录（createdAt = 1020 <= maxPreForkTs 1050）
      {
        stepIndices: [],
        executionId: 'pre-fork-retry',
        createdAt: new Date(1020 * 1000).toISOString(),
        usage: { inputTokens: 9000, outputTokens: 500 },
      },
      // 分叉后产生的无 stepIndices 辅助记录（createdAt = 1900 > maxPreForkTs 1050）
      {
        stepIndices: [],
        executionId: 'post-fork-extra',
        createdAt: new Date(1900 * 1000).toISOString(),
        usage: { inputTokens: 1200, outputTokens: 200 },
      },
    ],
  });

  const extraIds = (hudInput.extraUsageGenerations ?? []).map(x => x.generation.executionId);
  assert.deepEqual(extraIds, ['post-fork-extra']);
});

// ---------------------------------------------------------------------------
// C1-22, C1-23 & C1-29: proxy 脱敏、TLS 隧道保底错误监听、仅密码代理与通配符折叠
// ---------------------------------------------------------------------------
test('C1-22, C1-23 & C1-29: redactProxyUrl masks malformed credentials, password-only proxy works, wildcard collapses, TLS tunnel survives async RST', async t => {
  // C1-22
  for (const [input, secret] of [
    ['http://secret_bearer_token@example.invalid:99999', 'secret_bearer_token'],
    ['http://user:p@ss@example.invalid:99999', 'p@ss'],
    ['http://user:my pass@example.invalid:8080', 'my pass'],
    ['http://:mysecret@example.invalid:99999', 'mysecret'],
  ]) {
    const redacted = redactProxyUrl(input);
    assert.ok(!redacted.includes(secret), `脱敏结果不应泄露明文凭据: ${redacted}`);
    assert.ok(redacted.includes('[REDACTED]'), `脱敏结果应含 [REDACTED]: ${redacted}`);
  }
  assert.equal(redactProxyUrl('http://example.invalid:99999'), 'http://example.invalid:99999');

  // C1-29
  assert.equal(normalizeManualProxyUrl('http://:secret@127.0.0.1:8080'), 'http://:secret@127.0.0.1:8080');
  const envSnap = parseEnvProxySnapshot({ HTTP_PROXY: 'http://:secret@127.0.0.1:8080' });
  assert.equal(envSnap.httpUrl, 'http://:secret@127.0.0.1:8080');

  const t0 = Date.now();
  const bypassResult = shouldBypassProxy(
    'https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaab.example.com',
    ['****************a****************b****************c'],
    '',
  );
  assert.equal(bypassResult, false);
  assert.ok(Date.now() - t0 < 200, '连续通配符 * 折叠后不应发生指数级正则回溯');

  // C1-23: CONNECT 代理在返回 200 后立刻发 TCP RST，验证不会触发未捕获 error 崩进程
  const resetProxy = net.createServer(socket => {
    socket.once('data', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      setTimeout(() => socket.resetAndDestroy(), 10);
    });
  });
  await new Promise(resolve => resetProxy.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => resetProxy.close(resolve)));
  const resetPort = resetProxy.address().port;

  let uncaught = null;
  const onUncaught = err => { uncaught = err; };
  process.once('uncaughtException', onUncaught);
  t.after(() => process.off('uncaughtException', onUncaught));

  const proxiedFetch = createProxyFetch({
    resolveProxy: async () => ({
      mode: 'manual',
      httpUrl: `http://127.0.0.1:${resetPort}`,
      httpsUrl: `http://127.0.0.1:${resetPort}`,
      exceptions: [],
    }),
    timeoutMs: 1500,
  });
  await assert.rejects(() => proxiedFetch('https://example.invalid/test'));
  await new Promise(r => setTimeout(r, 30));
  assert.equal(uncaught, null);
});

// ---------------------------------------------------------------------------
// C1-24: macOS /bin/ps 统一传 maxBuffer: 16MB
// ---------------------------------------------------------------------------
test('C1-24: macOS /bin/ps calls pass 16MB maxBuffer in account-probe and ssh-context', async () => {
  const seenProbeOpts = [];
  await probeLiveLanguageServerOnce(undefined, globalThis.fetch, {
    execFileImpl: async (_file, _args, opts) => {
      seenProbeOpts.push(opts);
      return { stdout: '' };
    },
  });
  if (process.platform !== 'win32') {
    assert.ok(seenProbeOpts.length >= 1);
    assert.equal(seenProbeOpts[0].maxBuffer, 16 * 1024 * 1024);
  }

  const seenSshOpts = [];
  await hasActiveAntigravitySshTunnel(12345, {
    execFile: async (_file, _args, opts) => {
      seenSshOpts.push(opts);
      return { stdout: '' };
    },
  });
  assert.equal(seenSshOpts.length, 1);
  assert.equal(seenSshOpts[0].maxBuffer, 16 * 1024 * 1024);
});

// ---------------------------------------------------------------------------
// C1-25 & C1-26: inspectPathTree 子项 ENOENT 跳过 + runningTreeIds 不误纳已结束断父会话
// ---------------------------------------------------------------------------
test('C1-25 & C1-26: inspectPathTree root ENOENT propagates and loadConversationIndex excludes finished orphan-parent from runningTreeIds', async t => {
  const root = await makeTempDir(t, 'gb-c1-25-26-');

  // C1-25: 根目录不存在仍抛出 ENOENT
  await assert.rejects(
    () => inspectPathTree(join(root, 'does-not-exist'), Date.now() + 5000, { count: 0 }),
    err => err.code === 'ENOENT',
  );

  // C1-26: 构造含已结束断父子会话的 conversation_summaries.db
  const { DatabaseSync } = require('node:sqlite');
  const agentDir = join(root, 'antigravity');
  const convDir = join(agentDir, 'conversations');
  await mkdir(convDir, { recursive: true });
  const childUuid = '11111111-2222-4333-8444-555555555555';
  const missingParentUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const dbPath = join(agentDir, 'conversation_summaries.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      parent_conversation_id TEXT,
      status TEXT
    );
    CREATE TABLE conversations_fts (
      conversation_id TEXT,
      archived INTEGER
    );
  `);
  db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)').run(
    childUuid,
    missingParentUuid,
    'CASCADE_RUN_STATUS_DONE',
  );
  db.close();
  await writeFile(join(convDir, `${childUuid}.db`), 'recent-conversation-data');

  const idx = await loadConversationIndex(agentDir);
  assert.equal(idx.available, true);
  assert.equal(idx.runningTreeIds.has(childUuid), false, '已结束的断父会话不得加入 runningTreeIds');
  assert.equal(idx.archivedTreeIds.has(childUuid), true, '断父会话仍须保留在 archivedTreeIds 受清理保护');
  assert.equal(await checkRunningConversation(agentDir), false, 'maintenance_preflight 不得误报 Agent 正在运行');
});

// ---------------------------------------------------------------------------
// VC-P2-28 & C1-27 (CE-11): Windows PAYLOAD_TOO_LARGE 码识别 + macOS Keychain -X hex / 空密码 -w ""
// ---------------------------------------------------------------------------
test('VC-P2-28 & C1-27 (CE-11): Windows adapter recognizes PAYLOAD_TOO_LARGE and macOS keychain command handles empty & multiline secrets', async t => {
  // VC-P2-28: 通过可执行桩脚本端到端验证 sensitiveOutput: true 下 PAYLOAD_TOO_LARGE 专用码仍被准确识别
  if (process.platform !== 'win32') {
    const dir = await makeTempDir(t, 'gb-vc-p2-28-');
    const stubHelper = join(dir, 'fake-win-helper.sh');
    await writeFile(
      stubHelper,
      '#!/bin/sh\nprintf \'{"ok":false,"code":"PAYLOAD_TOO_LARGE","error":"credential exceeds 2560 bytes"}\\n\'\n',
    );
    await chmod(stubHelper, 0o755);
    const adapter = new WindowsCredentialManagerAdapter({ helperPath: stubHelper });
    await assert.rejects(
      () => adapter.writePassword('gemini', 'antigravity', 'x'.repeat(3000)),
      /2560|过大|exceed|too large|体积|超限/i,
    );
  }

  // C1-27 + CE-11
  const emptyCmd = buildMacKeychainAddCommand('gemini', 'antigravity', '');
  assert.ok(emptyCmd.includes('-w ""\n'), `空密码必须走 -w ""，实际: ${emptyCmd}`);
  assert.ok(!emptyCmd.includes('-X '), '空密码绝不可传裸 -X');

  const multilineSecret = 'line1\nline2\r\n"quote"\\slash';
  const hexCmd = buildMacKeychainAddCommand('gemini', 'antigravity', multilineSecret);
  const hexMatch = hexCmd.match(/-X ([0-9a-f]+)\n$/);
  assert.ok(hexMatch, `含换行密码必须走 -X <hex>，实际: ${hexCmd}`);
  assert.equal(Buffer.from(hexMatch[1], 'hex').toString('utf8'), multilineSecret);
});

// ---------------------------------------------------------------------------
// C1-28: GoogleAccountLogin.begin 先校验 saving 再取消旧会话 + server error 仅在 waiting 生效
// ---------------------------------------------------------------------------
test('C1-28: GoogleAccountLogin checks saving phase before cancelling and ignores late server errors after succeeded', async t => {
  const prevId = process.env.GRAVITYBOX_GOOGLE_CLIENT_ID;
  const prevSecret = process.env.GRAVITYBOX_GOOGLE_CLIENT_SECRET;
  process.env.GRAVITYBOX_GOOGLE_CLIENT_ID = 'test-client-id';
  process.env.GRAVITYBOX_GOOGLE_CLIENT_SECRET = 'test-client-secret';
  t.after(() => {
    if (prevId === undefined) delete process.env.GRAVITYBOX_GOOGLE_CLIENT_ID;
    else process.env.GRAVITYBOX_GOOGLE_CLIENT_ID = prevId;
    if (prevSecret === undefined) delete process.env.GRAVITYBOX_GOOGLE_CLIENT_SECRET;
    else process.env.GRAVITYBOX_GOOGLE_CLIENT_SECRET = prevSecret;
  });

  const login = new GoogleAccountLogin(async () => {}, async () => Response.json({
    access_token: 'ya29.ok',
    refresh_token: '1//rt-ok',
    expires_in: 3600,
  }));
  t.after(() => login.close());

  const first = await login.begin();
  const s1 = login.sessions.get(first.id);
  // 人为插入第二个处于 saving 的会话在后面，确保 begin 先校验 saving 而不取消 s1
  const fakeSavingId = 'saving-session-2';
  login.sessions.set(fakeSavingId, { ...s1, id: fakeSavingId, phase: 'saving' });

  await assert.rejects(() => login.begin(), /保存|saving/i);
  assert.equal(login.status(first.id).phase, 'waiting', '遇到 saving 会话抛错时不得先取消其他会话');

  // 移除假 saving 会话，测试 server error 在 succeeded 后不覆写状态
  login.sessions.delete(fakeSavingId);
  s1.phase = 'succeeded';
  s1.server.emit('error', new Error('late socket error'));
  assert.equal(login.status(first.id).phase, 'succeeded');
  s1.server.closeAllConnections?.();
  s1.server.close();
  s1.server.closeIdleConnections?.();
  clearTimeout(s1.timer);
});

// ---------------------------------------------------------------------------
// C1-30: CacheMaintenance.setTarget 保留 hooks + 同毫秒快照目录不碰撞
// ---------------------------------------------------------------------------
test('C1-30: CacheMaintenance.setTarget preserves hooks and same-millisecond clears allocate distinct snapshot IDs', async t => {
  const root = await makeTempDir(t, 'gb-c1-30-');
  const profileDir = join(root, 'profile');
  const trashDir = join(root, 'trash');
  await mkdir(join(profileDir, 'Cache'), { recursive: true });
  await mkdir(trashDir, { recursive: true });
  await writeFile(join(profileDir, 'Cache', 'a.bin'), 'first');

  let mutatedCalls = 0;
  const maint = new CacheMaintenance(profileDir, trashDir, async () => 'stopped', {
    browserRunning: async () => 'stopped',
  });
  maint.setHooks({
    onMutated: async () => { mutatedCalls += 1; },
    browserRunning: async () => 'stopped',
  });

  const profile2 = join(root, 'profile2');
  await mkdir(join(profile2, 'Cache'), { recursive: true });
  await writeFile(join(profile2, 'Cache', 'b.bin'), 'second');
  maint.setTarget(profile2, { stateDir: join(root, 'state'), processProbe: async () => [] });

  const fixedNow = 1760000000123;
  const origDateNow = Date.now;
  Date.now = () => fixedNow;
  t.after(() => { Date.now = origDateNow; });

  const r1 = await maint.smartClear({ scopes: ['runtime_cache'] });
  assert.equal(r1.ok, true);
  assert.equal(mutatedCalls, 1, 'setTarget 后先前注册的 onMutated hook 必须保留');

  // 重新写入缓存，在完全相同的 Date.now() 下再次清理，不得碰撞覆盖 r1
  await mkdir(join(profile2, 'Cache'), { recursive: true });
  await writeFile(join(profile2, 'Cache', 'c.bin'), 'third');
  const r2 = await maint.smartClear({ scopes: ['runtime_cache'] });
  assert.equal(r2.ok, true);
  assert.equal(mutatedCalls, 2);
  assert.notEqual(r2.snapshotId, r1.snapshotId, '同毫秒连续清理必须分配不同快照目录名');
  assert.match(r1.snapshotId, /^GravityBox-缓存-\d+$/);
  assert.match(r2.snapshotId, /^GravityBox-缓存-\d+$/);
});

// ---------------------------------------------------------------------------
// 活跃桌面 ULTRA 账号经 hasExpiredLiveWindow / liveSummaryFailed 回退云端时的套餐锚点保护
// ---------------------------------------------------------------------------
test('活跃桌面 ULTRA 账号因 5h 过期或 summary 失败回退云端且云端返回 Starter/Free 时，保持 ULTRA 不误降级', async t => {
  const root = await makeTempDir(t, 'gb-ultra-cloud-fallback-');
  const stateDir = join(root, 'state');
  const nowSec = Math.floor(Date.now() / 1000);
  const expired5h = new Date((nowSec - 120) * 1000).toISOString();
  const future5h = new Date((nowSec + 4 * 3600) * 1000).toISOString();
  const future7d = new Date((nowSec + 6 * 86400) * 1000).toISOString();

  let currentLiveMode = 'expired_window';
  const mgr = new AccountsManager(stateDir, {
    probeLiveOnce: async () => {
      if (currentLiveMode === 'expired_window') {
        return {
          email: 'ultra-active@example.test',
          name: 'Ultra User',
          tier: 'ULTRA',
          accountType: 'consumer',
          userTierId: 'g1-ultra-lite-tier',
          userTierName: 'Google AI Ultra',
          quota: {
            models: [
              { name: 'gemini-3.8-flash', percentage: 90, percentage_known: true, reset_time: expired5h },
            ],
            quota_groups: [
              {
                display_name: 'Gemini Models',
                family: 'gemini',
                buckets: [
                  { bucket_id: 'gemini-5h', window: '5h', remaining_fraction: 0.9, remaining_fraction_known: true, reset_time: expired5h, observed_at: nowSec },
                  { bucket_id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.75, remaining_fraction_known: true, reset_time: future7d, observed_at: nowSec },
                ],
              },
            ],
            last_updated: nowSec,
            is_forbidden: false,
            subscription_tier: 'ULTRA',
            model_forwarding_rules: {},
            source: 'live',
            refresh_state: {
              complete: true,
              endpointsAttempted: ['live:GetUserStatus', 'live:RetrieveUserQuotaSummary'],
              endpointsSucceeded: ['live:GetUserStatus', 'live:RetrieveUserQuotaSummary'],
              missingFamilies: [],
              missingWindows: [],
              carriedGroups: 0,
              refreshedAt: nowSec,
            },
          },
        };
      }
      return {
        email: 'ultra-active@example.test',
        name: 'Ultra User',
        tier: 'ULTRA',
        accountType: 'consumer',
        userTierId: 'g1-ultra-lite-tier',
        userTierName: 'Google AI Ultra',
        quota: {
          models: [
            { name: 'gemini-3.8-flash', percentage: 90, percentage_known: true, reset_time: future5h },
          ],
          quota_groups: [],
          last_updated: nowSec,
          is_forbidden: false,
          subscription_tier: 'ULTRA',
          model_forwarding_rules: {},
          source: 'live',
          refresh_state: {
            complete: false,
            endpointsAttempted: ['live:GetUserStatus', 'live:RetrieveUserQuotaSummary'],
            endpointsSucceeded: ['live:GetUserStatus'],
            missingFamilies: ['gemini'],
            missingWindows: [],
            carriedGroups: 0,
            refreshedAt: nowSec,
          },
        },
      };
    },
  });

  const acc = await mgr.upsertAccount({
    email: 'ultra-active@example.test',
    name: 'Ultra User',
    refreshToken: '1//rt-ultra',
    accessToken: 'ya29.ultra-valid',
    expiryTimestamp: nowSec + 3600,
  });
  acc.quota = {
    models: [{ name: 'gemini-3.8-flash', percentage: 90, percentage_known: true, reset_time: future5h }],
    quota_groups: [
      {
        display_name: 'Gemini Models',
        family: 'gemini',
        buckets: [
          { bucket_id: 'gemini-5h', window: '5h', remaining_fraction: 0.9, remaining_fraction_known: true, reset_time: future5h, observed_at: nowSec - 600 },
          { bucket_id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.75, remaining_fraction_known: true, reset_time: future7d, observed_at: nowSec - 600 },
        ],
      },
    ],
    last_updated: nowSec - 600,
    is_forbidden: false,
    subscription_tier: 'ULTRA',
    model_forwarding_rules: {},
    source: 'live',
  };
  await mgr.saveAccount(acc);

  let cloudCalled = false;
  const cloudTransport = async () => {
    cloudCalled = true;
    throw new Error('unexpected cloud fallback');
  };

  // Case A: hasExpiredLiveWindow 不得再触发云端回退，保持 live 来源与 ULTRA 套餐
  currentLiveMode = 'expired_window';
  const afterExpiredFallback = await mgr.refreshQuota(acc.id, cloudTransport);
  assert.equal(cloudCalled, false, '5h 过期不得回退云端接口');
  assert.equal(afterExpiredFallback.quota?.source, 'live');
  assert.equal(afterExpiredFallback.quota?.subscription_tier, 'ULTRA');
  assert.equal(mgr.getAccountQuotaOverview(afterExpiredFallback).subscriptionTier, 'ULTRA');

  // 即使在此前某次意外落盘曾写成 Starter/Free，只要本轮 live 实证 ULTRA，刷新后也应自愈锚定为 ULTRA 且不走云端
  const polluted = await mgr.getAccount(acc.id);
  polluted.quota = { ...polluted.quota, subscription_tier: 'Antigravity Starter Quota' };
  await mgr.saveAccount(polluted);

  // Case B: liveSummaryFailed 不得触发云端回退，保留 carryover 并以本轮 live ULTRA 覆盖残留 Starter
  mgr.invalidateRuntimeCaches();
  currentLiveMode = 'summary_failed';
  const afterSummaryFallback = await mgr.refreshQuota(acc.id, cloudTransport);
  assert.equal(cloudCalled, false, 'live summary 失败不得回退云端接口');
  assert.equal(afterSummaryFallback.quota?.source, 'live');
  assert.equal(afterSummaryFallback.quota?.subscription_tier, 'ULTRA', 'liveSummaryFailed 时必须以本轮 live ULTRA 覆盖残留 Starter');
  assert.equal(mgr.getAccountQuotaOverview(afterSummaryFallback).subscriptionTier, 'ULTRA');
});

