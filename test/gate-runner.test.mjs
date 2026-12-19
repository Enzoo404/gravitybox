import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile, mkdtemp, mkdir, copyFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { createServer } from 'node:net';
import { promisify } from 'node:util';
import { buildSanitizedTestEnv, parseRunTestArgs, selectTestFiles } from '../tools/run-tests.mjs';
import { findChromeBinary, resolveChromeBinaryOrThrow } from '../tools/lib/chrome.mjs';
import { isDirectEntry, readCliOption, SHA256_HEX_RE } from '../tools/lib/common.mjs';
import { watchRuntimeSources } from '../tools/lib/runtime-watch.mjs';
import { cliFlagValue, createStageRunner, sendNdjsonRequest } from '../tools/lib/smoke-helpers.mjs';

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
  assert.deepEqual(parseRunTestArgs(['test/a.test.mjs', 'test/b.test.mjs']), {
    mode: 'explicit',
    files: ['test/a.test.mjs', 'test/b.test.mjs'],
  });
  assert.throws(() => parseRunTestArgs(['--typo']), /用法/);
  assert.throws(() => parseRunTestArgs(['--fast', '--native']), /用法/);
  assert.throws(() => parseRunTestArgs(['--fast', 'test/a.test.mjs']), /用法/);
});

test('tools/lib: readCliOption、cliFlagValue 与 createStageRunner 行为与错误文案保持一致', async () => {
  // readCliOption: 仅空格分隔，缺省返回 fallback（默认 undefined）
  assert.equal(readCliOption(['--out', 'a.json'], '--out'), 'a.json');
  assert.equal(readCliOption(['--other', '1'], '--out'), undefined);
  assert.equal(readCliOption(['--other', '1'], '--out', 'default.json'), 'default.json');
  assert.throws(() => readCliOption(['--out'], '--out'), /参数 --out 缺少有效值/);
  assert.throws(() => readCliOption(['--out', ''], '--out'), /参数 --out 缺少有效值/);
  assert.throws(() => readCliOption(['--out', '--gate'], '--out'), /参数 --out 缺少有效值/);

  // cliFlagValue: 支持 --flag value 与 --flag=value，缺省返回 null
  assert.equal(cliFlagValue(['--app', '/tmp/a.app'], '--app'), '/tmp/a.app');
  assert.equal(cliFlagValue(['--app=/tmp/b.app'], '--app'), '/tmp/b.app');
  assert.equal(cliFlagValue(['--other', '1'], '--app'), null);
  assert.throws(() => cliFlagValue(['--app'], '--app'), /--app 缺少有效值/);
  assert.throws(() => cliFlagValue(['--app', '--dmg'], '--app'), /--app 缺少有效值/);
  assert.throws(() => cliFlagValue(['--app='], '--app'), /--app 缺少有效值/);

  // createStageRunner: 记录成功/失败阶段并按前缀输出日志
  const steps = [];
  const logs = [];
  const runStage = createStageRunner({
    prefix: 'smoke-test',
    steps,
    stdout: { write: (chunk) => logs.push(chunk) },
  });
  await runStage('布局检查', async () => 'files=11');
  await runStage('默认详情检查', async () => {});
  await assert.rejects(
    runStage('失败阶段', async () => {
      throw new Error('boom');
    }),
    /boom/,
  );
  assert.equal(steps.length, 3);
  assert.equal(steps[0].ok, true);
  assert.equal(steps[0].detail, 'files=11');
  assert.equal(steps[1].ok, true);
  assert.equal(steps[1].detail, '通过');
  assert.equal(steps[2].ok, false);
  assert.equal(steps[2].detail, 'boom');
  assert.ok(logs.some((line) => line.includes('[smoke-test] 开始：布局检查')));
  assert.ok(logs.some((line) => line.includes('[smoke-test] 通过：布局检查') && line.includes('files=11')));
});

test('tools/lib: sendNdjsonRequest 支持本地服务器收发并保留传输标签错误文案', async (t) => {
  const server = createServer((socket) => {
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const req = JSON.parse(buf.slice(0, nl));
      if (req.command === 'ping') {
        socket.write(`${JSON.stringify({ ok: true, echo: req.command })}\n`);
      } else if (req.command === 'bad_json') {
        socket.write('not-json\n');
      } else if (req.command === 'early_close') {
        socket.end();
      }
      // command === 'hang' intentionally never replies
    });
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  t.after(() => new Promise((resolveClose) => server.close(() => resolveClose())));
  const address = server.address();
  const endpoint = { host: '127.0.0.1', port: address.port };

  const okReply = await sendNdjsonRequest(endpoint, { command: 'ping' }, { label: 'Unix Socket', timeoutMs: 2000 });
  assert.deepEqual(okReply, { ok: true, echo: 'ping' });

  await assert.rejects(
    sendNdjsonRequest(endpoint, { command: 'bad_json' }, { label: 'Named Pipe', timeoutMs: 2000 }),
    /Named Pipe 返回非 JSON 响应/,
  );

  await assert.rejects(
    sendNdjsonRequest(endpoint, { command: 'early_close' }, { label: 'Unix Socket', timeoutMs: 2000 }),
    /Unix Socket 连接提前关闭 \(early_close\)/,
  );

  await assert.rejects(
    sendNdjsonRequest(endpoint, { command: 'hang' }, { label: 'Named Pipe', timeoutMs: 80 }),
    /Named Pipe 请求超时 \(80ms\): hang/,
  );
});

test('tools/lib: watchRuntimeSources 容忍缺失目录、触发重建回调并可干净清理', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gb-runtime-watch-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // 缺失目录时不得抛出异常
  const stopMissing = watchRuntimeSources({
    root: join(root, 'nonexistent'),
    copyRuntime: async () => {},
  });
  stopMissing();

  // 创建 runtime/ 目录验证触发与清理
  await mkdir(join(root, 'runtime'), { recursive: true });
  let rebuildCount = 0;
  let errorCount = 0;
  let shouldFail = false;
  let resolveRebuild;
  const firstRebuild = new Promise((r) => { resolveRebuild = r; });

  const stop = watchRuntimeSources({
    root,
    copyRuntime: async () => {
      if (shouldFail) throw new Error('copy failed');
    },
    onRebuild: () => {
      rebuildCount += 1;
      resolveRebuild?.();
    },
    onError: () => {
      errorCount += 1;
    },
  });
  t.after(() => stop());

  await writeFile(join(root, 'runtime', 'probe.js'), 'export const x = 1;\n', 'utf8');
  await Promise.race([
    firstRebuild,
    new Promise((_, reject) => setTimeout(() => reject(new Error('watchRuntimeSources 未在预期时间内触发重建')), 3000)),
  ]);
  assert.ok(rebuildCount >= 1);

  // 调用清理函数后，后续修改不得再触发 copyRuntime
  const countBeforeStop = rebuildCount;
  shouldFail = true;
  stop();
  await writeFile(join(root, 'runtime', 'probe.js'), 'export const x = 2;\n', 'utf8');
  await new Promise((r) => setTimeout(r, 350));
  assert.equal(rebuildCount, countBeforeStop);
  assert.equal(errorCount, 0);
});
