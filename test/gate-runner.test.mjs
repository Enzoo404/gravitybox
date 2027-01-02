import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile, mkdtemp, mkdir, copyFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildSanitizedTestEnv, DARWIN_UNIT_TESTS, parseRunTestArgs, selectTestFiles } from '../tools/run-tests.mjs';
import { findChromeBinary, resolveChromeBinaryOrThrow } from '../tools/lib/chrome.mjs';
import { isDirectEntry, SHA256_HEX_RE } from '../tools/lib/common.mjs';

const run = promisify(execFile);

test('默认测试范围完整分区：保留原生行为，浏览器与完整原生 UI 夹具独立执行', async () => {
  const entries = await readdir(new URL('./', import.meta.url));
  const all = selectTestFiles(entries);
  const fast = selectTestFiles(entries, 'fast');
  const native = selectTestFiles(entries, 'native');
  assert.ok(fast.length > 0 && native.length > 0);
  assert.equal(new Set([...fast, ...native]).size, fast.length + native.length);
  assert.deepEqual([...fast, ...native].sort(), all);
  assert.deepEqual(all, entries.filter(name => name.endsWith('.test.mjs')).sort().map(name => join('test', name)));
  assert.ok(!all.includes(join('test', 'browser.mjs')));
  assert.ok(entries.includes('native-ui.mjs'));
  assert.ok(!all.includes(join('test', 'native-ui.mjs')));
  assert.ok(native.includes(join('test', 'native-quota.test.mjs')) && native.includes(join('test', 'native-repair.test.mjs')) && native.includes(join('test', 'native-update.test.mjs')));
  assert.throws(() => selectTestFiles(entries, 'typo'), /未知测试范围/);
});

test('测试执行器失败关闭：空范围、参数冲突与子测试失败均返回非零', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gb-gate-runner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'tools'));
  await mkdir(join(root, 'test'));
  const runner = join(root, 'tools/run-tests.mjs');
  await copyFile(new URL('../tools/run-tests.mjs', import.meta.url), runner);
  // The fixture starts an independent test runner, outside this test worker.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const cli = args => run(process.execPath, args, { env });
  for (const args of [[], ['--typo'], ['--fast', '--native']]) {
    await assert.rejects(cli([runner, ...args]), error => error.code === 1);
  }
  await writeFile(join(root, 'test/failure.test.mjs'), "import test from 'node:test'; test('fixture failure', () => { throw Error('expected failure'); });");
  await assert.rejects(cli([runner]), error => error.code === 1 && error.stdout.includes('expected failure'));
  // Optional UI failure must not run through the default glob, but must fail when explicitly selected.
  await writeFile(join(root, 'test/failure.test.mjs'), "import test from 'node:test'; test('core fixture', () => {});");
  const ui = join(root, 'test/native-ui.mjs');
  await writeFile(ui, "import test from 'node:test'; test('optional UI fixture', () => { throw Error('UI selected explicitly'); });");
  const defaults = await cli([runner]);
  assert.ok(defaults.stdout.includes('core fixture') && !defaults.stdout.includes('optional UI fixture'));
  await assert.rejects(cli(['--test', ui]), error => error.code === 1 && error.stdout.includes('UI selected explicitly'));
  const isolated = await cli(['--input-type=module', '-e', `await import(${JSON.stringify(new URL('../tools/run-tests.mjs', import.meta.url).href)})`]);
  assert.equal(isolated.stdout, '');
});

test('测试执行器与 pre-push 钩子隔离仓库级 Git 环境变量，防止 worktree 推送污染主仓库 .git/config', async t => {
  const sanitized = buildSanitizedTestEnv({
    PATH: '/usr/bin',
    GIT_DIR: '/tmp/fake-repo/.git/worktrees/wt',
    GIT_WORK_TREE: '/tmp/fake-wt',
    GIT_INDEX_FILE: '/tmp/fake-repo/.git/index',
    GIT_COMMON_DIR: '/tmp/fake-repo/.git',
    CUSTOM_KEEP: 'ok',
  });
  assert.equal(sanitized.GIT_DIR, undefined);
  assert.equal(sanitized.GIT_WORK_TREE, undefined);
  assert.equal(sanitized.GIT_INDEX_FILE, undefined);
  assert.equal(sanitized.GIT_COMMON_DIR, undefined);
  assert.equal(sanitized.CUSTOM_KEEP, 'ok');

  const prePush = await readFile(new URL('../.githooks/pre-push', import.meta.url), 'utf8');
  assert.match(prePush, /--local-env-vars/);
  assert.match(prePush, /unset\s+"\$git_var"/);

  const root = await mkdtemp(join(tmpdir(), 'gb-gate-git-env-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'tools'));
  await mkdir(join(root, 'test'));
  const runner = join(root, 'tools/run-tests.mjs');
  await copyFile(new URL('../tools/run-tests.mjs', import.meta.url), runner);
  await writeFile(
    join(root, 'test/check-env.test.mjs'),
    "import test from 'node:test'; import assert from 'node:assert/strict'; test('no leaked GIT_DIR', () => { assert.equal(process.env.GIT_DIR, undefined); assert.equal(process.env.GIT_COMMON_DIR, undefined); });\n",
  );
  const env = {
    ...process.env,
    GIT_DIR: '/tmp/must-not-leak/.git',
    GIT_COMMON_DIR: '/tmp/must-not-leak/.git',
  };
  delete env.NODE_TEST_CONTEXT;
  const res = await run(process.execPath, [runner], { env });
  assert.match(res.stdout, /no leaked GIT_DIR/);
});

test('tools/lib 与 run-tests: 共享 Chrome 探测、SHA256 正则、isDirectEntry 与单文件参数解析', () => {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  assert.equal(SHA256_HEX_RE.test('a'.repeat(64)), true);
  assert.equal(SHA256_HEX_RE.test('A'.repeat(64)), false);
  assert.equal(SHA256_HEX_RE.test('a'.repeat(63)), false);

  const selfFilePath = fileURLToPath(import.meta.url);
  const selfFileUrl = pathToFileURL(selfFilePath).href;
  const otherFilePath = join(repoRoot, 'tools', 'run-tests.mjs');
  assert.equal(isDirectEntry(selfFileUrl, selfFilePath), true);
  assert.equal(isDirectEntry(selfFileUrl, otherFilePath), false);
  assert.equal(isDirectEntry(selfFileUrl, ''), false);

  const picked = findChromeBinary({
    env: { CHROME_BIN: '/fake/chrome-bin' },
    existsFn: (p) => p === '/fake/chrome-bin',
    includeTestBrowser: false,
  });
  assert.equal(picked, '/fake/chrome-bin');
  assert.throws(
    () => resolveChromeBinaryOrThrow({ env: {}, existsFn: () => false, includeTestBrowser: false }),
    /未找到可用的 Chrome/,
  );

  assert.deepEqual(parseRunTestArgs([]), { mode: 'all', files: [] });
  assert.deepEqual(parseRunTestArgs(['--fast']), { mode: 'fast', files: [] });
  assert.deepEqual(parseRunTestArgs(['--native']), { mode: 'native', files: [] });
  assert.deepEqual(parseRunTestArgs(['--darwin']), { mode: 'darwin', files: [] });
  assert.deepEqual(parseRunTestArgs(['test/a.test.mjs', 'test/b.test.mjs']), {
    mode: 'explicit',
    files: ['test/a.test.mjs', 'test/b.test.mjs'],
  });
  assert.throws(() => parseRunTestArgs(['--typo']), /用法/);
  assert.throws(() => parseRunTestArgs(['--fast', '--native']), /用法/);
  assert.throws(() => parseRunTestArgs(['--fast', '--darwin']), /用法/);
  assert.throws(() => parseRunTestArgs(['--fast', 'test/a.test.mjs']), /用法/);
});

test('Darwin 专属单测清单与 ci.yml 保持同步且无漂移漏测', async () => {
  const testDir = new URL('./', import.meta.url);
  const entries = (await readdir(testDir)).filter((name) => name.endsWith('.test.mjs')).sort();
  const darwinSelected = selectTestFiles(entries, 'darwin');
  assert.deepEqual(
    darwinSelected,
    [...DARWIN_UNIT_TESTS].sort().map((name) => join('test', name)),
    'DARWIN_UNIT_TESTS 中的所有套件必须存在且全部被 --darwin 选中',
  );

  // 防止未来新增非 native-* 的 process.platform ===/!== 'darwin' 分支测试漏挂 macOS CI
  const darwinPattern = /process\.platform\s*(?:===|!==)\s*['"]darwin['"]/;
  const exemptNonBranching = new Set([
    'gate-meta.test.mjs',
    'gate-runner.test.mjs',
  ]);
  const missingFromManifest = [];
  for (const name of entries) {
    if (name.startsWith('native-') || exemptNonBranching.has(name)) continue;
    const src = await readFile(new URL(name, testDir), 'utf8');
    if (darwinPattern.test(src) && !DARWIN_UNIT_TESTS.includes(name)) {
      missingFromManifest.push(name);
    }
  }
  assert.deepEqual(
    missingFromManifest,
    [],
    `新增含 Darwin 专属分支的单测必须加入 tools/run-tests.mjs 的 DARWIN_UNIT_TESTS：${missingFromManifest.join(', ')}`,
  );

  const ciYml = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  assert.match(ciYml, /node tools\/run-tests\.mjs --darwin/, 'ci.yml 应使用单一真源 --darwin 模式');
});
