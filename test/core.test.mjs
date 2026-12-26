import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { APP_VERSION } from '../dist/version.js';
import { AccountsManager, accountErrorCode } from '../dist/accounts.js';
import { buildLiveProbeResultFromRpc } from '../dist/account-probe.js';
import { allowedTarget, parseListeners, verifyPageService } from '../dist/discovery.js';
import { assertLoopback } from '../dist/cdp.js';
import { Controller } from '../dist/controller.js';
import { acquireProcessLease } from '../dist/process-lock.js';
import { sanitizeError } from '../dist/files.js';
import { isLanguageServerCommandForTarget } from '../dist/application-target.js';
import { compareAppVersions, parseAppVersionRank } from '../dist/semver.js';
import { sanitizeErrorMessage as sanitizeErrorFromErrors } from '../dist/errors.js';
import { sanitizeErrorMessage as sanitizeErrorFromIpcUtils } from '../dist/ipc/utils.js';
import { supportsSshRemoteBridge } from '../dist/ssh-context.js';
import { planDistCleanup, cleanDist } from '../tools/clean-dist.mjs';
import { GENERATED_DIST_FILES } from '../tools/copy-runtime.mjs';
import { createSandbox } from './helpers/sandbox.mjs';

const execFileAsync = promisify(execFile);

test('仅本机且无凭据的调试接口、同一个监听进程', () => {
  assertLoopback('ws://127.0.0.1:1234/devtools/browser/id');
  assert.throws(() => assertLoopback('ws://localhost:1234/'));
  assert.throws(() => assertLoopback('ws://127.0.0.1.example.com:1234/'));
  assert.throws(() => assertLoopback('ws://user:password@127.0.0.1:1234/'));
  assert.deepEqual(parseListeners('p100\nf30\nn127.0.0.1:1234\n', 1234), [{ pid: 100, names: ['127.0.0.1:1234'] }]);
  assert.throws(() => parseListeners('p100\nn*:1234', 1234));
});
test('未知网页、OAuth 页面与非应用标签不允许注入', () => {
  assert.equal(allowedTarget({ type: 'page', url: 'https://127.0.0.1:4321/' }), true);
  assert.equal(allowedTarget({ type: 'page', url: 'http://127.0.0.1:4321/' }), true);
  assert.equal(allowedTarget({ type: 'page', url: 'http://127.0.0.1:4321/c/00000000-0000-0000-0000-000000000000?project=abc' }), true);
  for (const path of ['/feeds','/feeds/123','/history','/sidecars','/sidecars/123','/customizations','/customizations/installed','/c/00000000-0000-0000-0000-000000000000','/customizations/plugins/gdrive','/customizations/marketplaces/official/plugins/gdocs']) assert.equal(allowedTarget({ type: 'page', url: 'https://127.0.0.1:4321'+path }), true);
  for (const url of ['https://accounts.google.com/', 'https://evil.example/', 'http://evil.example:4321/', 'https://127.0.0.1.evil:4321/', 'http://127.0.0.1:4321/login', 'https://127.0.0.1:4321/login', 'https://127.0.0.1/', 'http://127.0.0.1/', 'file:///tmp/index.html']) assert.equal(allowedTarget({ type: 'page', url }), false);
  assert.equal(allowedTarget({ type: 'iframe', url: 'https://127.0.0.1:4321/' }), false);
  assert.equal(allowedTarget({ type: 'iframe', url: 'http://127.0.0.1:4321/' }), false);
  for (const path of ['/c/not-a-conversation','/api/stream','/browser','/preview','/oauth/callback']) assert.equal(allowedTarget({ type: 'page', url: 'https://127.0.0.1:4321'+path }), false);
});
test('其他本机服务不能冒充 Antigravity 页面服务', async () => {
  const server = createServer((_req, res) => res.end('test'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    assert.equal(await verifyPageService(`https://127.0.0.1:${port}/`, '/Applications/Antigravity.app'), false);
    assert.equal(await verifyPageService(`http://127.0.0.1:${port}/`, '/Applications/Antigravity.app'), false);
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
});

test('Controller 重启恢复：sync 清理无法恢复的未就绪会话', async () => {
  const targetUrl = 'https://127.0.0.1:43210/';
  let detachClosed = false;
  let targetsPayload = [{
    id: 'page-1',
    type: 'page',
    url: targetUrl,
    webSocketDebuggerUrl: 'ws://127.0.0.1:43210/devtools/page/page-1',
  }];
  const server = createServer((req, res) => {
    res.setHeader('Connection', 'close');
    if (req.url === '/json/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(targetsPayload));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const controller = new Controller({
    appPath: '/Applications/Antigravity.app',
    profile: '/nonexistent',
    fixture: { port, origin: 'https://127.0.0.1:43210' },
    geminiDir: '/nonexistent',
    hudEnabled: false,
    onStatus: () => {},
  });

  try {
    controller['browser'] = { close() {} };
    controller['endpoint'] = { port, browserURL: `ws://127.0.0.1:${port}/devtools/browser/1`, pid: 1, appVersion: '2.25.0' };
    controller['pages'].set('page-1', {
      targetId: 'page-1',
      url: targetUrl,
      contextId: undefined,
      detaching: false,
      updateChain: Promise.resolve(),
      cdp: {
        send: async (method) => {
          if (method === 'Page.getFrameTree') throw new Error('stale-session');
          return {};
        },
        evaluate: async () => undefined,
        close() { detachClosed = true; },
      },
    });

    await controller.sync();

    assert.equal(detachClosed, true);
    assert.equal(controller['pages'].size, 0);
  } finally {
    await controller.stop();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
});

test('Core-P2-3: acquireProcessLease 在 remainingMs > 0 路径同样受 MAX_RECLAIM_RECURSION_DEPTH=2 限制', async (t) => {
  const { dir } = await createSandbox(t, 'gb-reclaim-depth-');

  const lockPath = join(dir, 'target.lock');
  const deadPid = 999_999_999;

  // 1) 三层死 .reclaim 链在 timeoutMs > 0 下必须于 depth=2 被拦截，绝不继续生成第 3 层 .reclaim
  await writeFile(lockPath, JSON.stringify({ pid: deadPid, nonce: 'dead-0' }));
  await writeFile(`${lockPath}.reclaim`, JSON.stringify({ pid: deadPid, nonce: 'dead-1' }));
  await writeFile(`${lockPath}.reclaim.reclaim`, JSON.stringify({ pid: deadPid, nonce: 'dead-2' }));
  await writeFile(`${lockPath}.reclaim.reclaim.reclaim`, JSON.stringify({ pid: deadPid, nonce: 'dead-3' }));

  const startedAt = Date.now();
  await assert.rejects(
    () => acquireProcessLease(lockPath, 1500, 'LOCK_DEPTH_BUSY'),
    /LOCK_DEPTH_BUSY/
  );
  assert.ok(Date.now() - startedAt < 1000, '命中递归深度上限时应立即报错中止，而非退避耗尽整个 timeoutMs');
  assert.equal(
    existsSync(`${lockPath}.reclaim.reclaim.reclaim.reclaim`),
    false,
    '绝不能突破 MAX_RECLAIM_RECURSION_DEPTH 创建更深层 .reclaim 文件'
  );

  // 2) 允许深度（主锁 + 1 层死 .reclaim）在 timeoutMs > 0 下仍可正常回收并获取租约
  const cleanLockPath = join(dir, 'recoverable.lock');
  await writeFile(cleanLockPath, JSON.stringify({ pid: deadPid, nonce: 'dead-a' }));
  await writeFile(`${cleanLockPath}.reclaim`, JSON.stringify({ pid: deadPid, nonce: 'dead-b' }));
  const lease = await acquireProcessLease(cleanLockPath, 1000, 'LOCK_BUSY');
  await lease.release();
});

async function makeCleanDistProject(t) {
  const { dir: root } = await createSandbox(t, 'gb-clean-dist-');
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(join(root, 'dist'), { recursive: true });
  await writeFile(join(root, 'src', 'a.ts'), 'export const a = 1;\n');
  await writeFile(join(root, 'dist', 'a.js'), 'export const a = 1;\n');
  await writeFile(join(root, 'dist', 'orphan.js'), '// 无 src 对应\n');
  await writeFile(join(root, 'dist', 'hud-runtime.js'), '// copy-runtime 生成物，必须保留\n');
  await writeFile(join(root, 'dist', 'notes.txt'), '资源文件不得删除\n');
  return root;
}

test('I06: planDistCleanup 只报告无 src 对应的 js，并保留白名单与资源', async (t) => {
  const root = await makeCleanDistProject(t);
  const plan = await planDistCleanup({ projectRoot: root });
  assert.deepEqual(plan.orphans, ['orphan.js']);
  assert.ok(plan.whitelist.includes('hud-runtime.js'));
  assert.ok(plan.expected.includes('a.js'));
});

test('I06: cleanDist 只删孤儿，不删对应产物/白名单/资源文件', async (t) => {
  const root = await makeCleanDistProject(t);
  const result = await cleanDist({ projectRoot: root });
  assert.deepEqual(result.removed, ['orphan.js']);
  assert.equal(existsSync(join(root, 'dist', 'orphan.js')), false);
  assert.equal(existsSync(join(root, 'dist', 'a.js')), true);
  assert.equal(existsSync(join(root, 'dist', 'hud-runtime.js')), true);
  assert.equal(existsSync(join(root, 'dist', 'notes.txt')), true);
  assert.equal(await readFile(join(root, 'dist', 'notes.txt'), 'utf8'), '资源文件不得删除\n');
});

test('I06: cleanDist 一并清理无 src 对应的 .d.ts / .js.map / .d.ts.map 编译残留，并保留有效产物', async (t) => {
  const root = await makeCleanDistProject(t);
  await writeFile(join(root, 'dist', 'a.d.ts'), 'export declare const a: number;\n');
  await writeFile(join(root, 'dist', 'a.js.map'), '{}\n');
  await writeFile(join(root, 'dist', 'a.d.ts.map'), '{}\n');
  await writeFile(join(root, 'dist', 'orphan.d.ts'), 'export declare const o: number;\n');
  await writeFile(join(root, 'dist', 'orphan.js.map'), '{}\n');
  await writeFile(join(root, 'dist', 'orphan.d.ts.map'), '{}\n');
  const result = await cleanDist({ projectRoot: root });
  assert.deepEqual(result.removed, ['orphan.d.ts', 'orphan.d.ts.map', 'orphan.js', 'orphan.js.map']);
  assert.equal(existsSync(join(root, 'dist', 'a.d.ts')), true);
  assert.equal(existsSync(join(root, 'dist', 'a.js.map')), true);
  assert.equal(existsSync(join(root, 'dist', 'a.d.ts.map')), true);
  assert.equal(existsSync(join(root, 'dist', 'notes.txt')), true);
});

test('I06: 缺失 dist 目录时不报错（全新克隆可 build）', async (t) => {
  const { dir: root } = await createSandbox(t, 'gb-clean-dist-empty-');
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'a.ts'), 'export const a = 1;\n');
  const plan = await planDistCleanup({ projectRoot: root });
  assert.deepEqual(plan.orphans, []);
});

test('I06: 真实仓库 dry-run 只把无对应文件的 js 当孤儿（hud-runtime.js 白名单不误删）', async () => {
  const repo = fileURLToPath(new URL('../', import.meta.url));
  const plan = await planDistCleanup({ projectRoot: repo });
  assert.ok(plan.expected.includes('main.js'));
  assert.ok(plan.expected.includes('ipc-idempotency.js'));
  assert.ok(!plan.orphans.includes('hud-runtime.js'), 'hud-runtime.js 是 copy-runtime 产物，不能当孤儿');
  assert.deepEqual(GENERATED_DIST_FILES, ['hud-runtime.js']);
  if (existsSync(join(repo, 'dist', 'client-sync.js'))) assert.deepEqual(plan.orphans, ['client-sync.js']);
  else assert.deepEqual(plan.orphans, []);
});

test('1-01: 陈旧锁无法删除时必须遵守 deadline 超时返回，不得无限循环绕过期限', async (t) => {
  const sandbox = await createSandbox(t, 'gb-101-');
  const dir = sandbox.dir;
  const lockedDir = join(dir, 'ro-lock-dir');
  await mkdir(lockedDir, { recursive: true });
  const lockPath = join(lockedDir, 'backend.lock');
  await writeFile(lockPath, JSON.stringify({ pid: 99999999, nonce: 'stale-nonce' }));
  if (process.platform === 'win32') {
    await execFileAsync('icacls', [lockedDir, '/deny', '*S-1-1-0:(WD,AD,DC)']);
    await execFileAsync('icacls', [lockPath, '/deny', '*S-1-1-0:(D)']);
  } else {
    await chmod(lockedDir, 0o555);
  }
  sandbox.register(async () => {
    if (process.platform === 'win32') {
      await execFileAsync('icacls', [lockPath, '/remove:d', '*S-1-1-0']).catch(() => {});
      await execFileAsync('icacls', [lockedDir, '/remove:d', '*S-1-1-0']).catch(() => {});
    } else {
      await chmod(lockedDir, 0o755).catch(() => {});
    }
  });

  const start = Date.now();
  await assert.rejects(
    () => acquireProcessLease(lockPath, 120, 'lock timeout'),
    /lock timeout|EACCES|EPERM/i,
  );
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 1000, `陈旧锁删除失败应在 deadline 附近结束，实际耗时 ${elapsed}ms`);
});

test('R-08: sanitizeError 对含 @ 用户名与密码的代理 URL 绝不泄漏明文凭据', () => {
  const mailUser = sanitizeError('connect failed via http://alice@example.test:SuperSecret@127.0.0.1:8080/path');
  assert.ok(!mailUser.includes('SuperSecret'), `must redact password: ${mailUser}`);
  assert.ok(!mailUser.includes('alice@example.test'), `must redact email username: ${mailUser}`);
  assert.ok(mailUser.includes('@127.0.0.1:8080/path'), `must keep host/path: ${mailUser}`);

  const atPass = sanitizeError('proxy error http://user:p@ssword@127.0.0.1:8080');
  assert.ok(!atPass.includes('ssword'), `must redact password containing @: ${atPass}`);
  assert.ok(!atPass.includes('p@ssword'), `must redact full password: ${atPass}`);
  assert.ok(atPass.includes('user:[REDACTED_API_KEY]@127.0.0.1:8080'), `unexpected format: ${atPass}`);
});

test('T3-02: sanitizeError 在紧凑 JSON 与逗号分隔多 URL 中完整脱敏所有代理密码', () => {
  const compactJson = sanitizeError('{"url":"https://api.github.com","proxy":"http://alice:SuperSecret@127.0.0.1:8080"}');
  assert.ok(!compactJson.includes('SuperSecret'), `must redact JSON proxy password: ${compactJson}`);
  assert.ok(compactJson.includes('http://alice:[REDACTED_API_KEY]@127.0.0.1:8080'), compactJson);

  const multiUrl = sanitizeError('http://u1:PASS1@127.0.0.1:8080,http://u2:PASS2@127.0.0.1:8081');
  assert.ok(!multiUrl.includes('PASS1') && !multiUrl.includes('PASS2'), `must redact both passwords: ${multiUrl}`);
  assert.ok(multiUrl.includes('http://u1:[REDACTED_API_KEY]@127.0.0.1:8080,http://u2:[REDACTED_API_KEY]@127.0.0.1:8081'), multiUrl);

  // Portless URLs with unencoded `/`, `?`, `#`, numeric password prefix, IPv4/IPv6/domain must never leak
  for (const [raw, secret, expectedHost] of [
    ['connect https://user:p/ss@example.invalid/pac', 'p/ss', '@example.invalid/pac'],
    ['connect http://user:a/b@127.0.0.1/status', 'a/b', '@127.0.0.1/status'],
    ['connect https://user:p/ss@[::1]/pac', 'p/ss', '@[::1]/pac'],
    ['connect http://user:1234/secret@example.invalid', '1234/secret', '@example.invalid'],
    ['connect http://tok/secret@example.invalid', 'tok/secret', '@example.invalid'],
    ['connect https://alice@example.test:p/ss@example.invalid/p', 'p/ss', '@example.invalid/p'],
    ['connect http://user:a/b?c#d@127.0.0.1', 'a/b?c#d', '@127.0.0.1'],
  ]) {
    const out = sanitizeError(raw);
    assert.ok(!out.includes(secret), `must redact secret in portless URL: ${out}`);
    assert.ok(out.includes('[REDACTED_API_KEY]'), `must emit redaction marker: ${out}`);
    assert.ok(out.includes(expectedHost), `must preserve host/path (${expectedHost}): ${out}`);
  }
  // Credential-free URLs with @ in path/query must not be corrupted into proxy redactions
  const pathEmail = sanitizeError('GET https://api.github.com/users/alice@example.test/profile');
  assert.equal(pathEmail, 'GET https://api.github.com/users/alice@example.test/profile');
  const queryEmail = sanitizeError('GET http://127.0.0.1:7890/path?email=a@example.test');
  assert.equal(queryEmail, 'GET http://127.0.0.1:7890/path?email=a@example.test');
});

test('P2-02: isLanguageServerCommandForTarget 拒绝无引号跨参数 .exe 伪造', () => {
  const target = {
    appPath: 'C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity',
    dataDirectoryName: 'antigravity',
    channel: 'stable',
  };
  const valid = 'C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity\\resources\\app\\extensions\\antigravity\\bin\\language_server_windows_x64.exe --app_data_dir antigravity';
  const spoofed = 'C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity\\resources\\app\\other-tool --flag language_server_windows_x64.exe --app_data_dir antigravity';
  assert.equal(isLanguageServerCommandForTarget(valid, target), true);
  assert.equal(isLanguageServerCommandForTarget(spoofed, target), false);
});

test('semver: parseAppVersionRank 与 compareAppVersions 保持日期戳与 semver 排序语义', () => {
  assert.deepEqual(parseAppVersionRank('2.33.0'), [2, 33, 0]);
  assert.deepEqual(parseAppVersionRank('1.0.20261103010115'), [9999, 1, 0, 20261103010115]);
  assert.equal(parseAppVersionRank('fixture'), null);

  assert.ok(compareAppVersions('2.33.0', '2.32.9') > 0);
  assert.ok(compareAppVersions('2.40.0', '1.0.20261103010115') < 0);
  assert.equal(compareAppVersions('2.33.0', '2.33.0'), 0);
  assert.equal(supportsSshRemoteBridge('2.32.9-rc.1'), false);
  assert.equal(supportsSshRemoteBridge('2.33.0-rc.1'), true);
  assert.equal(supportsSshRemoteBridge('1.0.20261103010115'), true);
});

test('errors: sanitizeErrorMessage 迁出独立模块并在 ipc/utils 兼容再导出', () => {
  assert.equal(sanitizeErrorFromErrors, sanitizeErrorFromIpcUtils);
  const raw = new Error('proxy failed http://alice:SuperSecret@127.0.0.1:8080 for user@example.test');
  const out = sanitizeErrorFromErrors(raw);
  assert.ok(!out.includes('SuperSecret'), '必须擦除代理密码');
  assert.ok(!out.includes('user@example.test'), '必须擦除裸邮箱');
});

test('usage-summary-builder: 统一趋势分桶始终初始化 cache_write_tokens 并守卫非正时间戳', async () => {
  const {
    addDailyTrendEvent,
    addHourlyTrendEvent,
    createLocalDatePartsResolver,
  } = await import('../dist/usage-summary-builder.js');
  const resolveParts = createLocalDatePartsResolver();
  assert.deepEqual(resolveParts(0), { dateStr: '', hourStr: '', hourStartSec: 0, offsetSuffix: '' });
  assert.deepEqual(resolveParts(-120), { dateStr: '', hourStr: '', hourStartSec: 0, offsetSuffix: '' });

  const parts = resolveParts(1_760_000_000);
  assert.ok(parts.dateStr.length === 10 && parts.hourStr.length > 0);

  const daily = new Map();
  const hourly = new Map();
  addDailyTrendEvent(daily, parts.dateStr, {
    input_tokens: 10,
    output_tokens: 5,
    cached_tokens: 2,
    total_tokens: 17,
  });
  addHourlyTrendEvent(hourly, parts, {
    input_tokens: 10,
    output_tokens: 5,
    cached_tokens: 2,
    total_tokens: 17,
  });
  assert.equal(daily.get(parts.dateStr)?.cache_write_tokens, 0);
  assert.equal(hourly.get(parts.hourStartSec)?.bucket.cache_write_tokens, 0);
});

test('活跃本地探测取得 Argon 独立周桶，不借 Gemini 额度；离线备用号不直连云端', async (t) => {
  const d = await mkdtemp(join(tmpdir(), 'gb-argon-'));
  t.after(() => rm(d, { recursive: true, force: true }));
  const manager = new AccountsManager(d);
  const a = await manager.upsertAccount({
    email: 'synthetic@example.invalid',
    accessToken: 'synthetic-access',
    refreshToken: 'synthetic-refresh',
    expiresIn: 3600,
  });
  a.quota = {
    models: [],
    quota_groups: [
      {
        display_name: 'Gemini 4 Argon',
        buckets: [{ bucket_id: 'old-argon-week', window: 'weekly', remaining_fraction: 1, remaining_fraction_known: true }],
      },
    ],
    last_updated: Math.floor(Date.now() / 1000),
  };
  await manager.saveAccount(a);
  const standby = await manager.upsertAccount({
    email: 'standby-argon@example.invalid',
    accessToken: 'synthetic-access-2',
    refreshToken: 'synthetic-refresh-2',
    expiresIn: 3600,
  });
  manager.probeLiveLanguageServer = async () =>
    buildLiveProbeResultFromRpc(
      {
        email: a.email,
        paidTier: { id: 'g1-pro-tier' },
        cascadeModelConfigData: {
          clientModelConfigs: [
            {
              modelOrAlias: { model: 'gemini-4-argon-high' },
              label: 'Gemini 4 Argon (High)',
              quotaInfo: { remainingFraction: 0.00803, resetTime: '2030-10-24T15:07:45Z' },
            },
            { modelOrAlias: { model: 'gemini-3.8-flash' }, quotaInfo: { remainingFraction: 1 } },
          ],
        },
      },
      {
        groups: [
          { displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.36 }] },
          {
            displayName: 'Gemini 4 Argon',
            buckets: [{ bucketId: 'gemini-argon-wtu-weekly', window: 'weekly', remainingFraction: 0.00803, resetTime: '2030-10-24T15:07:45Z' }],
          },
        ],
      },
    );
  let cloudCalls = 0;
  const fresh = await manager.refreshQuota(a.id, async () => {
    cloudCalls++;
    throw new Error('unexpected cloud call');
  });
  const overview = manager.getAccountQuotaOverview(fresh);
  assert.equal(cloudCalls, 0);
  assert.equal(overview.argonStatus.availability, 'available');
  assert.equal(overview.argonStatus.period, 'weekly');
  assert.equal(overview.argonStatus.remaining, 0.00803);
  assert.equal(overview.geminiWeeklyRemaining, 36);
  assert.equal(overview.argonWeeklyRemaining, 1);
  assert.equal(fresh.quota.refresh_state.carriedGroups, 0);
  await assert.rejects(
    manager.refreshQuota(standby.id, async () => {
      cloudCalls++;
      throw new Error('unexpected cloud call');
    }),
    (err) => accountErrorCode(err) === 'missing_oauth_client',
  );
  assert.equal(cloudCalls, 0);
});

test('Carbon 自身真实额度足以构成独立配额证据，不要求伪造分组桶', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'gb-carbon-own-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manager = new AccountsManager(directory);
  const account = await manager.upsertAccount({
    email: 'carbon@example.invalid',
    accessToken: 'synthetic-access',
    refreshToken: 'synthetic-refresh',
    expiresIn: 3600,
  });
  manager.probeLiveLanguageServer = async () =>
    buildLiveProbeResultFromRpc(
      {
        email: account.email,
        paidTier: { id: 'ultra' },
        cascadeModelConfigData: {
          clientModelConfigs: [
            {
              modelOrAlias: { model: 'gemini-4-carbon' },
              disabled: false,
              quotaInfo: { remainingFraction: 0.6, resetTime: '2030-10-24T15:07:45Z' },
            },
          ],
        },
      },
      { groups: [], buckets: [] },
    );
  const refreshed = await manager.refreshQuota(account.id, async () => {
    throw new Error('unexpected cloud call');
  });
  assert.equal(refreshed.quota_refresh_error, null);
  assert.deepEqual(refreshed.quota.quota_groups, []);
  assert.deepEqual(refreshed.quota.refresh_state.missingFamilies, []);
  const state = manager.getAccountQuotaOverview(refreshed).carbonStatus;
  assert.equal(state.availability, 'available');
  assert.equal(state.remaining, 0.6);
  assert.equal(state.period, 'unspecified');
});

test('开发运行时版本与项目元数据一致', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(APP_VERSION, pkg.version);
});

test('打包后的 core/dist 从相邻 core/package.json 读取真实版本，缺失版本时拒绝伪报', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'gravitybox-packaged-version-'));
  try {
    for (const version of ['1.0.1', '1.1.0', null]) {
      const core = join(temp, version ?? 'missing', 'core');
      await mkdir(join(core, 'dist'), { recursive: true });
      await writeFile(join(core, 'package.json'), JSON.stringify({ type: 'module', ...(version ? { version } : {}) }));
      await copyFile(new URL('../dist/version.js', import.meta.url), join(core, 'dist/version.js'));
      const result = import(pathToFileURL(join(core, 'dist/version.js')).href);
      if (version) assert.equal((await result).APP_VERSION, version);
      else await assert.rejects(result, /缺少有效的构建版本/);
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
