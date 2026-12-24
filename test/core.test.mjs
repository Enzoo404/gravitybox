import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, mkdir, writeFile, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { DictionaryStore, loadDictionary, loadDictionaryLayers, validateEntries } from '../dist/dictionary.js';
import { allowedTarget, parseListeners, verifyPageService } from '../dist/discovery.js';
import { assertLoopback } from '../dist/cdp.js';
import { SUPPORTED_BUNDLES, extractUiStrings, findMissingStrings, createPendingList, computeBundleSha256 } from '../dist/bundle.js';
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

test('词典校验拒绝错误类型、重复规范化键和占位符丢失', () => {
  assert.throws(() => validateEntries([]));
  assert.throws(() => validateEntries({ Settings: 1 }));
  assert.throws(() => validateEntries({ Settings: '设置', ' Settings ': '配置' }));
  assert.throws(() => validateEntries({ 'Worked for {time}': '已工作' }));
  assert.deepEqual({ ...validateEntries({ 'Worked for {time}': '已工作 {time}' }) }, { 'Worked for {time}': '已工作 {time}' });
});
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
  } finally { await new Promise(resolve => server.close(resolve)); }
});
test('原子保存触发热更新；无效 JSON 保留有效词典；删除覆盖恢复基础译文', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gravitybox-dict-'));
  const base = join(dir, 'base'), user = join(dir, 'user');
  await mkdir(base); await mkdir(user);
  await writeFile(join(base, 'base.json'), JSON.stringify({ Settings: '设置' }));
  await writeFile(join(user, 'override.json'), '{}');
  const store = new DictionaryStore(base, user);
  let invalid;
  store.on('invalid', error => { invalid = error; });
  try {
    await store.start();
    const update = new Promise(resolve => store.once('updated', resolve));
    await writeFile(join(user, 'next.tmp'), JSON.stringify({ Settings: '偏好设置' }));
    await rename(join(user, 'next.tmp'), join(user, 'override.json'));
    const result = await Promise.race([update, new Promise((_, reject) => setTimeout(() => reject(new Error('文件热更新超时')), 5000))]);
    assert.equal(result.entries.Settings, '偏好设置');
    const version = store.current.version;
    await writeFile(join(user, 'override.json'), '{invalid'); await store.reload();
    assert.ok(invalid); assert.equal(store.current.version, version);
    const restarted = new DictionaryStore(base, user);
    try { await restarted.start(store.current); assert.equal(restarted.current.version, version); assert.ok(restarted.lastError); }
    finally { restarted.close(); }
    await writeFile(join(user, 'override.json'), '{}'); await store.reload();
    assert.equal(store.current.entries.Settings, '设置');
    await writeFile(join(user, 'override.json'), '{"Settings":"设置一","Settings":"设置二"}');
    await assert.rejects(() => loadDictionary(base, user), /重复 JSON 键/);
    await writeFile(join(user, 'override.json'), '{}');
    /* 跨文件重复键是**分层覆盖**（新版本词典要能覆盖 base），不是错误：
       同层内后加载的文件胜出，用户目录再覆盖同层。旧实现直接抛错，
       导致"新版本词典撞一个键 => 整份词典加载失败、新词一条都不生效"。 */
    await writeFile(join(base, 'duplicate.json'), JSON.stringify({ Settings: '设置2' }));
    const layered = await loadDictionaryLayers(base, user);
    assert.equal(layered.dictionary.entries.Settings, '设置2');
    assert.deepEqual(layered.overrode, [{ key: 'Settings', from: 'base.json', to: 'duplicate.json' }]);
    await writeFile(join(user, 'override.json'), JSON.stringify({ Settings: '用户覆盖' }));
    const userWins = await loadDictionaryLayers(base, user);
    assert.equal(userWins.dictionary.entries.Settings, '用户覆盖');
    assert.ok(userWins.overrode.some(entry => entry.to === 'override.json'));
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
});

test('同层新增版本词典层可以覆盖 base，且不会让整份词典加载失败', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gravitybox-layer-'));
  const base = join(dir, 'base');
  await mkdir(base);
  await writeFile(join(base, 'base.json'), JSON.stringify({ Settings: '设置', History: '历史记录' }));
  await writeFile(join(base, '2.24.0.json'), JSON.stringify({ Settings: '偏好设置', 'New label': '新标签' }));
  try {
    const { dictionary, overrode } = await loadDictionaryLayers(base);
    assert.equal(dictionary.entries.Settings, '偏好设置', '版本层应覆盖 base');
    assert.equal(dictionary.entries.History, '历史记录', 'base 独有词条应保留');
    assert.equal(dictionary.entries['New label'], '新标签', '版本层新增词条应生效');
    assert.deepEqual(overrode, [{ key: 'Settings', from: 'base.json', to: '2.24.0.json' }]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('版本弹性适配模式：版本校验与新词探测逻辑', () => {
  assert.equal(SUPPORTED_BUNDLES.has('2.23.0'), true);
  assert.equal(SUPPORTED_BUNDLES.has('2.24.0'), true);
  assert.equal(SUPPORTED_BUNDLES.has('2.23.1'), true);
  assert.equal(SUPPORTED_BUNDLES.has('2.99.0'), false);

  const fakeBundle = `
    A.createElement("h1", null, "New Feature Heading");
    A.createElement(B, { label: "Existing Label", description: "Brand New Description" });
  `;
  const extracted = extractUiStrings(fakeBundle);
  assert.ok(extracted.some(s => s.text === 'New Feature Heading'));
  assert.ok(extracted.some(s => s.text === 'Existing Label'));
  assert.ok(extracted.some(s => s.text === 'Brand New Description'));

  const dict = { schema: 1, version: 'test', entries: { 'Existing Label': '既有标签' } };
  const missing = findMissingStrings(extracted, dict);
  assert.deepEqual(missing, ['Brand New Description', 'New Feature Heading']);

  const pending = createPendingList('2.24.0', computeBundleSha256(fakeBundle), missing);
  assert.equal(pending.appVersion, '2.24.0');
  assert.equal(pending.missingCount, 2);
  assert.deepEqual(pending.entries.map(e => e.key), ['Brand New Description', 'New Feature Heading']);
});

test('新词抽取净化规则：准确过滤 LaTeX 宏、HTML 残片与语法碎片，确保 100% 真实 UI', () => {
  const dirtyBundle = `
    A.createElement("h1", null, "// Greet a user by name");
    A.createElement(T, { label: "/ 1M tokens" });
    A.createElement("span", null, "\\\\\\\\cdleftarrow");
    A.createElement("span", null, "\\\\\\\\cdlongequal");
    A.createElement("div", null, "</span><span style='");
    A.createElement("div", null, "Invalid delimiter type '");
  `;
  const extracted = extractUiStrings(dirtyBundle);
  const texts = extracted.map(e => e.text);
  assert.ok(texts.includes('// Greet a user by name'), '真实注释/提示必须保留');
  assert.ok(texts.includes('/ 1M tokens'), '计费/用量单位必须保留');
  assert.equal(texts.some(t => t.includes('cdleftarrow')), false, '必须过滤 LaTeX 宏');
  assert.equal(texts.some(t => t.includes('cdlongequal')), false, '必须过滤 LaTeX 宏');
  assert.equal(texts.some(t => t.includes('span style')), false, '必须过滤 HTML 标签残片');
  assert.equal(texts.some(t => t.includes('delimiter')), false, '必须过滤代码语法碎片');
});

test('当前支持明确版本，未来版本必须等待适配', () => {
  assert.equal(SUPPORTED_BUNDLES.has('2.23.1'), true);
  assert.equal(SUPPORTED_BUNDLES.has('2.99.0'), false);
});

test('Controller 弹性模式：后台异步比对界面包指纹，发现新词自动生成待译清单', async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/javascript' });
    res.end('A.createElement("h1", null, "Brand New Unseen Feature"); A.createElement(t, { label: "Unknown Tool Item" });');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const stateDir = await mkdtemp(join(tmpdir(), 'gravitybox-test-state-'));

  try {
    let latestStatus;
    const controller = new Controller({
      appPath: '/nonexistent',
      profile: '/nonexistent',
      dictionary: { schema: 1, version: 'test', entries: { Settings: '设置' } },
      stateDir,
      onStatus: s => { latestStatus = s; }
    });
    controller.status.appVersion = '2.25.0';
    await controller['inspectBundleInBackground'](origin, '2.25.0');

    assert.equal(latestStatus.mode, 'adaptive');
    assert.equal(latestStatus.newStringsCount, 2);
    assert.ok(latestStatus.bundleSha256);
    assert.ok(latestStatus.pendingListPath);

    const pending = JSON.parse(await readFile(latestStatus.pendingListPath, 'utf8'));
    assert.equal(pending.missingCount, 2);
    assert.deepEqual(pending.entries.map(e => e.key), ['Brand New Unseen Feature', 'Unknown Tool Item']);
  } finally {
    server.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('Controller 重启恢复：sync 清理无法恢复的未就绪会话，resume 重置退避计数器', async () => {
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
    dictionary: { schema: 1, version: 'test', entries: { Settings: '设置' } },
    fixture: { port, origin: 'https://127.0.0.1:43210' },
    geminiDir: '/nonexistent',
    hudEnabled: false,
    onStatus: () => {},
  });

  try {
    controller['browser'] = { close() {} };
    controller['endpoint'] = { port, browserURL: `ws://127.0.0.1:${port}/devtools/browser/1`, pid: 1, appVersion: '2.25.0', legacyPatch: false };
    controller['paused'] = false;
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

    targetsPayload = [];
    controller['reconnectionDelay'] = 30000;
    controller['unverifiedLocalRetries'].set('page-1', 12);
    controller['pendingRemoteTargets'].set('ssh-1', { url: 'https://127.0.0.1:44139/', tries: 30, exhausted: true });
    controller['paused'] = true;
    await controller.resume();

    assert.equal(controller['reconnectionDelay'], 1000);
    assert.equal(controller['unverifiedLocalRetries'].size, 0);
    assert.equal(controller['pendingRemoteTargets'].size, 0);
  } finally {
    await controller.stop();
    server.closeAllConnections?.();
    server.close();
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
  await writeFile(join(root, 'dist', 'engine.js'), '// copy-runtime 生成物，必须保留\n');
  await writeFile(join(root, 'dist', 'hud-runtime.js'), '// copy-runtime 生成物，必须保留\n');
  await writeFile(join(root, 'dist', 'notes.txt'), '资源文件不得删除\n');
  return root;
}

test('I06: planDistCleanup 只报告无 src 对应的 js，并保留白名单与资源', async (t) => {
  const root = await makeCleanDistProject(t);
  const plan = await planDistCleanup({ projectRoot: root });
  assert.deepEqual(plan.orphans, ['orphan.js']);
  assert.ok(plan.whitelist.includes('engine.js'));
  assert.ok(plan.whitelist.includes('hud-runtime.js'));
  assert.ok(plan.expected.includes('a.js'));
});

test('I06: cleanDist 只删孤儿，不删对应产物/白名单/资源文件', async (t) => {
  const root = await makeCleanDistProject(t);
  const result = await cleanDist({ projectRoot: root });
  assert.deepEqual(result.removed, ['orphan.js']);
  assert.equal(existsSync(join(root, 'dist', 'orphan.js')), false);
  assert.equal(existsSync(join(root, 'dist', 'a.js')), true);
  assert.equal(existsSync(join(root, 'dist', 'engine.js')), true);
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

test('I06: 真实仓库 dry-run 只把无对应文件的 js 当孤儿（engine.js 白名单不误删）', async () => {
  const repo = fileURLToPath(new URL('../', import.meta.url));
  const plan = await planDistCleanup({ projectRoot: repo });
  assert.ok(plan.expected.includes('main.js'));
  assert.ok(plan.expected.includes('ipc-idempotency.js'));
  assert.ok(!plan.orphans.includes('engine.js'), 'engine.js 是 copy-runtime 产物，不能当孤儿');
  assert.ok(!plan.orphans.includes('hud-runtime.js'), 'hud-runtime.js 是 copy-runtime 产物，不能当孤儿');
  assert.deepEqual(GENERATED_DIST_FILES, ['engine.js', 'hud-runtime.js']);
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
