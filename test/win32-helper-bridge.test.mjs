import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  Win32HelperError,
  appGracefulClose,
  appProcesses,
  checkFileOwner,
  credDelete,
  credRead,
  credWrite,
  lsInspect,
  peVersion,
  portOwner,
  processTree,
  readSafeFile,
  resolveWin32HelperCandidates,
  resolveWin32HelperPath,
  sendAuthenticatedPipeRequest,
  trashMove,
  verifyPipeServer,
} from '../dist/platform/win32-helper.js';

const IS_WINDOWS = process.platform === 'win32';

async function createStubHelper(t, bodySource) {
  const dir = await mkdtemp(join(tmpdir(), 'gb-win32-helper-bridge-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const helperPath = join(dir, 'stub-helper.mjs');
  const script = `#!/usr/bin/env node\n(() => {\n${bodySource}\n})();\n`;
  await writeFile(helperPath, script, 'utf8');
  if (!IS_WINDOWS) {
    await chmod(helperPath, 0o755);
  }
  return helperPath;
}

function stubHelperOpts(stubPath, extra = {}) {
  if (!IS_WINDOWS) return { helperPath: stubPath, ...extra };
  return {
    helperPath: stubPath,
    spawnFn: (_cmd, args, opts) => spawn(process.execPath, [stubPath, ...args], opts),
    ...extra,
  };
}

test('resolveWin32HelperCandidates / resolveWin32HelperPath: 去重、剥离 verbatim 前缀与缺失报错', async () => {
  const prevEnv = process.env.GRAVITYBOX_WIN_HELPER_PATH;
  try {
    process.env.GRAVITYBOX_WIN_HELPER_PATH = '\\\\?\\UNC\\server\\share\\gravitybox-win-helper.exe';
    const candidates = resolveWin32HelperCandidates('\\\\?\\C:\\Tools\\gravitybox-win-helper.exe');
    assert.equal(candidates[0], 'C:\\Tools\\gravitybox-win-helper.exe');
    assert.equal(candidates[1], '\\\\server\\share\\gravitybox-win-helper.exe');

    // 大小写不敏感去重
    const dupCandidates = resolveWin32HelperCandidates('\\\\server\\SHARE\\gravitybox-win-helper.exe');
    const matching = dupCandidates.filter((c) => c.toLowerCase().includes('server\\share'));
    assert.equal(matching.length, 1);

    const found = resolveWin32HelperPath('C:\\Custom\\helper.exe', (p) => p === 'C:\\Custom\\helper.exe');
    assert.equal(found, 'C:\\Custom\\helper.exe');

    const missing = resolveWin32HelperPath('C:\\Custom\\missing.exe', () => false);
    assert.equal(missing, null);

    // 未找到任何 helper 时抛 HELPER_NOT_FOUND；若仓库已编译真实 helper（如 Windows CI），则回退调用真实 helper 并返回非 HELPER_NOT_FOUND 的 Win32HelperError
    delete process.env.GRAVITYBOX_WIN_HELPER_PATH;
    const hasCompiledFallback = resolveWin32HelperPath('/nonexistent/path/gravitybox-win-helper.exe') !== null;
    await assert.rejects(
      () => peVersion('C:\\fake.exe', { helperPath: '/nonexistent/path/gravitybox-win-helper.exe' }),
      (err) =>
        err instanceof Win32HelperError &&
        (hasCompiledFallback ? err.code !== 'HELPER_NOT_FOUND' : err.code === 'HELPER_NOT_FOUND'),
    );
  } finally {
    if (prevEnv === undefined) delete process.env.GRAVITYBOX_WIN_HELPER_PATH;
    else process.env.GRAVITYBOX_WIN_HELPER_PATH = prevEnv;
  }
});

test('invokeWin32Helper: 正常 JSON、多行末行兜底、非法 JSON、错误码与 sensitiveOutput 脱敏', async (t) => {
  const stub = await createStubHelper(
    t,
    `
const args = process.argv.slice(2);
const cmd = args[0];
const pathIdx = args.indexOf('--path');
const mode = pathIdx >= 0 ? args[pathIdx + 1] : '';
if (cmd === 'pe-version') {
  if (mode === 'multiline') {
    process.stdout.write('debug banner line\\n\\n' + JSON.stringify({ ok: true, fileVersion: '2.42.0', productName: 'Antigravity' }) + '\\n');
    process.exit(0);
  }
  if (mode === 'invalid-json') {
    process.stderr.write('raw stderr detail\\nsecond line');
    process.stdout.write('not-valid-json');
    process.exit(2);
  }
  if (mode === 'structured-error') {
    process.stdout.write(JSON.stringify({ ok: false, code: 'ACCESS_DENIED', error: 'cannot read\\nfile header' }));
    process.exit(1);
  }
  if (mode === 'default-error-code') {
    process.stdout.write(JSON.stringify({ ok: false, code: '   ', error: '' }));
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ ok: true, fileVersion: '1.4.4', productVersion: '1.4.4', productName: 'GB', companyName: 'Test' }));
  process.exit(0);
}
if (cmd === 'cred-read') {
  const acct = args[args.indexOf('--account') + 1];
  if (acct === 'leak-structured') {
    process.stdout.write(JSON.stringify({ ok: false, code: 'CRED_BROKEN', error: 'SUPER_SECRET_TOKEN_XYZ' }));
    process.exit(1);
  }
  if (acct === 'leak-invalid-json') {
    process.stderr.write('STDERR_SECRET_TOKEN_ABC');
    process.stdout.write('RAW_SECRET_STDOUT');
    process.exit(7);
  }
}
`,
  );

  // 正常 JSON（同时在 POSIX 上额外实测一次 spawnFn 注入路径，验证与 Windows 行为一致）
  const okRes = await peVersion('normal', stubHelperOpts(stub));
  assert.deepEqual(okRes, {
    fileVersion: '1.4.4',
    productVersion: '1.4.4',
    productName: 'GB',
    companyName: 'Test',
  });
  if (!IS_WINDOWS) {
    const viaSpawnFn = await peVersion('normal', {
      helperPath: stub,
      spawnFn: (_cmd, args, opts) => spawn(process.execPath, [stub, ...args], opts),
    });
    assert.deepEqual(viaSpawnFn, okRes);
  }

  // 多行 stdout 末行兜底解析
  const multiRes = await peVersion('multiline', stubHelperOpts(stub));
  assert.equal(multiRes.fileVersion, '2.42.0');
  assert.equal(multiRes.productName, 'Antigravity');

  // 非法 JSON + stderr（非敏感命令包含清洗后的 stderr）
  await assert.rejects(
    () => peVersion('invalid-json', stubHelperOpts(stub)),
    (err) =>
      err instanceof Win32HelperError &&
      err.code === 'HELPER_INVALID_RESPONSE' &&
      err.message.includes('raw stderr detail second line'),
  );

  // 结构化错误码 + 清洗后的 error 文案
  await assert.rejects(
    () => peVersion('structured-error', stubHelperOpts(stub)),
    (err) =>
      err instanceof Win32HelperError && err.code === 'ACCESS_DENIED' && err.message === 'cannot read file header',
  );

  // 空白 code 回退 HELPER_ERROR
  await assert.rejects(
    () => peVersion('default-error-code', stubHelperOpts(stub)),
    (err) => err instanceof Win32HelperError && err.code === 'HELPER_ERROR' && err.message.includes('HELPER_ERROR'),
  );

  // sensitiveOutput=true（credRead）时严禁泄露 error / stderr / stdout 中的秘钥
  await assert.rejects(
    () => credRead('gemini', 'leak-structured', stubHelperOpts(stub)),
    (err) =>
      err instanceof Win32HelperError && err.code === 'CRED_BROKEN' && !err.message.includes('SUPER_SECRET_TOKEN_XYZ'),
  );

  await assert.rejects(
    () => credRead('gemini', 'leak-invalid-json', stubHelperOpts(stub)),
    (err) =>
      err instanceof Win32HelperError &&
      err.code === 'HELPER_INVALID_RESPONSE' &&
      err.message.includes('exit=7') &&
      !err.message.includes('STDERR_SECRET_TOKEN_ABC') &&
      !err.message.includes('RAW_SECRET_STDOUT'),
  );
});

test('invokeWin32Helper: 预取消 AbortSignal、运行中 abort、超时与输出超限', async (t) => {
  const stub = await createStubHelper(
    t,
    `
const args = process.argv.slice(2);
const mode = args[args.indexOf('--path') + 1] || '';
if (mode === 'hang') {
  setTimeout(() => {}, 30000);
} else if (mode === 'flood') {
  const chunk = Buffer.alloc(512 * 1024, 65);
  for (let i = 0; i < 12; i += 1) {
    process.stdout.write(chunk);
  }
}
`,
  );

  // 1) 预取消 signal 直接在 spawn 前抛出 AbortError
  const preAborted = new AbortController();
  preAborted.abort(new Error('already cancelled'));
  await assert.rejects(
    () => peVersion('hang', stubHelperOpts(stub, { signal: preAborted.signal })),
    /already cancelled/,
  );

  // 2) 运行中 abort 抛 HELPER_ABORTED
  const liveAbort = new AbortController();
  const abortTimer = setTimeout(() => liveAbort.abort(), 80);
  try {
    await assert.rejects(
      () => peVersion('hang', stubHelperOpts(stub, { signal: liveAbort.signal, timeoutMs: 5000 })),
      (err) => err instanceof Win32HelperError && err.code === 'HELPER_ABORTED',
    );
  } finally {
    clearTimeout(abortTimer);
  }

  // 3) 超时强杀抛 HELPER_TIMEOUT（timeoutMs 下限为 500ms）
  await assert.rejects(
    () => peVersion('hang', stubHelperOpts(stub, { timeoutMs: 500 })),
    (err) => err instanceof Win32HelperError && err.code === 'HELPER_TIMEOUT',
  );

  // 4) stdout 超出 4 MiB 限制抛 HELPER_OUTPUT_TOO_LARGE
  await assert.rejects(
    () => peVersion('flood', stubHelperOpts(stub, { timeoutMs: 5000 })),
    (err) => err instanceof Win32HelperError && err.code === 'HELPER_OUTPUT_TOO_LARGE',
  );
});

test('credRead / credWrite / credDelete: 正常读写删、未找到与超限错误码', async (t) => {
  const stub = await createStubHelper(
    t,
    `
const args = process.argv.slice(2);
const cmd = args[0];
if (cmd === 'cred-read') {
  const acct = args[args.indexOf('--account') + 1];
  if (acct === 'present') {
    process.stdout.write(JSON.stringify({ ok: true, found: true, value: 'oauth-json-blob' }));
  } else if (acct === 'missing') {
    process.stdout.write(JSON.stringify({ ok: true, found: false }));
  } else if (acct === 'null-val') {
    process.stdout.write(JSON.stringify({ ok: true, found: true, value: null }));
  }
  process.exit(0);
}
if (cmd === 'cred-write') {
  // 秘钥严禁出现在 argv 中
  if (args.some(a => a.includes('secret-payload'))) {
    process.stdout.write(JSON.stringify({ ok: false, code: 'ARGV_LEAK', error: 'secret appeared in argv' }));
    process.exit(1);
  }
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { raw += chunk; });
  process.stdin.on('end', () => {
    const body = JSON.parse(raw);
    if (body.value.length > 2560) {
      process.stdout.write(JSON.stringify({ ok: false, code: 'PAYLOAD_TOO_LARGE', error: body.value }));
      process.exit(1);
    }
    process.stdout.write(JSON.stringify({ ok: true, service: body.service, account: body.account }));
    process.exit(0);
  });
  return;
}
if (cmd === 'cred-delete') {
  const acct = args[args.indexOf('--account') + 1];
  if (acct === 'exists') {
    process.stdout.write(JSON.stringify({ ok: true, deleted: true }));
  } else if (acct === 'absent') {
    process.stdout.write(JSON.stringify({ ok: true }));
  } else {
    process.stdout.write(JSON.stringify({ ok: false, code: 'CRED_DELETE_FAILED', error: 'locked' }));
    process.exit(1);
  }
  process.exit(0);
}
`,
  );

  assert.equal(await credRead('gemini', 'present', stubHelperOpts(stub)), 'oauth-json-blob');
  assert.equal(await credRead('gemini', 'missing', stubHelperOpts(stub)), null);
  assert.equal(await credRead('gemini', 'null-val', stubHelperOpts(stub)), null);

  await credWrite('gemini', 'antigravity', 'secret-payload-123', stubHelperOpts(stub));
  const oversized = 'X'.repeat(2600);
  await assert.rejects(
    () => credWrite('gemini', 'antigravity', oversized, stubHelperOpts(stub)),
    (err) => err instanceof Win32HelperError && err.code === 'PAYLOAD_TOO_LARGE' && !err.message.includes('XXXX'),
  );

  assert.deepEqual(await credDelete('gemini', 'exists', stubHelperOpts(stub)), { deleted: true });
  assert.deepEqual(await credDelete('gemini', 'absent', stubHelperOpts(stub)), { deleted: false });
  await assert.rejects(
    () => credDelete('gemini', 'broken', stubHelperOpts(stub)),
    (err) => err instanceof Win32HelperError && err.code === 'CRED_DELETE_FAILED',
  );
});

test('verifyPipeServer 与 sendAuthenticatedPipeRequest: 参数校验、正常交换、空响应/超限与取消', async (t) => {
  // 跨平台纯参数校验
  await assert.rejects(
    () => verifyPipeServer('   '),
    (err) => err instanceof Win32HelperError && err.code === 'INVALID_ARGS',
  );
  await assert.rejects(
    () => verifyPipeServer('\\\\.\\pipe\\gravitybox-test', { expectedPid: 0 }),
    (err) => err instanceof Win32HelperError && err.code === 'INVALID_ARGS',
  );
  await assert.rejects(
    () => verifyPipeServer('\\\\.\\pipe\\gravitybox-test', { expectedExe: '  ' }),
    (err) => err instanceof Win32HelperError && err.code === 'INVALID_ARGS',
  );
  await assert.rejects(
    () =>
      sendAuthenticatedPipeRequest({
        pipeName: '',
        expectedPid: 100,
        requestPayload: { command: 'ping' },
      }),
    (err) => err instanceof Win32HelperError && err.code === 'INVALID_ARGS',
  );
  await assert.rejects(
    () =>
      sendAuthenticatedPipeRequest({
        pipeName: '\\\\.\\pipe\\gravitybox-test',
        expectedPid: -5,
        requestPayload: { command: 'ping' },
      }),
    (err) => err instanceof Win32HelperError && err.code === 'INVALID_ARGS',
  );

  const stub = await createStubHelper(
    t,
    `
const args = process.argv.slice(2);
const cmd = args[0];
if (cmd === 'verify-pipe-server') {
  const pipe = args[args.indexOf('--pipe') + 1];
  const pidIdx = args.indexOf('--expected-pid');
  const exeIdx = args.indexOf('--expected-exe');
  if (pipe.includes('mismatch')) {
    process.stdout.write(JSON.stringify({
      ok: true,
      verified: false,
      serverPid: -1,
      sameUserSid: false,
      exePath: '',
      reason: '  sid_mismatch  ',
    }));
  } else {
    process.stdout.write(JSON.stringify({
      ok: true,
      verified: true,
      pipeName: pipe,
      serverPid: pidIdx >= 0 ? Number(args[pidIdx + 1]) : 4321,
      sameUserSid: true,
      exePath: exeIdx >= 0 ? args[exeIdx + 1] : 'node.exe',
      reason: '',
    }));
  }
  process.exit(0);
}
if (cmd === 'pipe-request') {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { raw += chunk; });
  process.stdin.on('end', () => {
    const req = JSON.parse(raw);
    const inner = JSON.parse(req.requestLine);
    if (inner.mode === 'empty') {
      process.stdout.write(JSON.stringify({ ok: true, responseLine: '   ' }));
      process.exit(0);
    }
    if (inner.mode === 'too-large') {
      process.stdout.write(JSON.stringify({ ok: true, responseLine: 'A'.repeat(4_000_005) }), () => {
        process.exit(0);
      });
      return;
    }
    if (inner.mode === 'pipe-err') {
      process.stdout.write(JSON.stringify({ ok: false, code: 'PIPE_IDENTITY_MISMATCH', error: 'secret authToken=xyz' }));
      process.exit(1);
    }
    if (inner.mode === 'hang') {
      setTimeout(() => {}, 30000);
      return;
    }
    process.stdout.write(JSON.stringify({
      ok: true,
      responseLine: JSON.stringify({
        ok: true,
        echoedPipe: req.pipeName,
        echoedPid: req.expectedPid,
        echoedExe: req.expectedExe ?? null,
        echoedTimeout: req.timeoutMs,
      }),
    }));
    process.exit(0);
  });
}
`,
  );

  const verified = await verifyPipeServer(
    '\\\\.\\pipe\\gravitybox-1234',
    stubHelperOpts(stub, { expectedPid: 9001, expectedExe: 'node.exe' }),
  );
  assert.deepEqual(verified, {
    verified: true,
    pipeName: '\\\\.\\pipe\\gravitybox-1234',
    serverPid: 9001,
    sameUserSid: true,
    exePath: 'node.exe',
    reason: null,
  });

  const failedVerify = await verifyPipeServer('\\\\.\\pipe\\gravitybox-mismatch', stubHelperOpts(stub));
  assert.deepEqual(failedVerify, {
    verified: false,
    pipeName: '\\\\.\\pipe\\gravitybox-mismatch',
    serverPid: null,
    sameUserSid: false,
    exePath: '',
    reason: 'sid_mismatch',
  });

  // 正常 pipe-request
  const replyRaw = await sendAuthenticatedPipeRequest(
    stubHelperOpts(stub, {
      pipeName: '\\\\.\\pipe\\gravitybox-1234',
      expectedPid: 9001,
      expectedExe: 'node.exe',
      requestPayload: { command: 'status' },
      timeoutMs: 100, // 自动 clamp 到 500
    }),
  );
  assert.deepEqual(JSON.parse(replyRaw), {
    ok: true,
    echoedPipe: '\\\\.\\pipe\\gravitybox-1234',
    echoedPid: 9001,
    echoedExe: 'node.exe',
    echoedTimeout: 500,
  });

  // 空响应
  await assert.rejects(
    () =>
      sendAuthenticatedPipeRequest(
        stubHelperOpts(stub, {
          pipeName: '\\\\.\\pipe\\gravitybox-1234',
          expectedPid: 9001,
          requestPayload: { mode: 'empty' },
        }),
      ),
    (err) => err instanceof Win32HelperError && err.code === 'PIPE_EMPTY_RESPONSE',
  );

  // 超过 4,000,000 字节响应
  await assert.rejects(
    () =>
      sendAuthenticatedPipeRequest(
        stubHelperOpts(stub, {
          pipeName: '\\\\.\\pipe\\gravitybox-1234',
          expectedPid: 9001,
          requestPayload: { mode: 'too-large' },
        }),
      ),
    (err) => err instanceof Win32HelperError && err.code === 'RESPONSE_TOO_LARGE',
  );

  // 结构化错误且脱敏
  await assert.rejects(
    () =>
      sendAuthenticatedPipeRequest(
        stubHelperOpts(stub, {
          pipeName: '\\\\.\\pipe\\gravitybox-1234',
          expectedPid: 9001,
          requestPayload: { mode: 'pipe-err' },
        }),
      ),
    (err) =>
      err instanceof Win32HelperError &&
      err.code === 'PIPE_IDENTITY_MISMATCH' &&
      !err.message.includes('authToken=xyz'),
  );

  // 取消信号
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 80);
  try {
    await assert.rejects(
      () =>
        sendAuthenticatedPipeRequest(
          stubHelperOpts(stub, {
            pipeName: '\\\\.\\pipe\\gravitybox-1234',
            expectedPid: 9001,
            requestPayload: { mode: 'hang' },
            signal: ac.signal,
          }),
        ),
      (err) => err instanceof Win32HelperError && err.code === 'HELPER_ABORTED',
    );
  } finally {
    clearTimeout(timer);
  }
});

test('readSafeFile 与 checkFileOwner: 正常读取、超限、缺失字段、路径拒绝与属主校验', async (t) => {
  await assert.rejects(
    () => readSafeFile('   ', 1024),
    (err) => err instanceof Win32HelperError && err.code === 'INVALID_ARGS',
  );
  await assert.rejects(
    () => checkFileOwner(''),
    (err) => err instanceof Win32HelperError && err.code === 'INVALID_ARGS',
  );

  const stub = await createStubHelper(
    t,
    `
const args = process.argv.slice(2);
const cmd = args[0];
const filePath = args[args.indexOf('--path') + 1];
if (cmd === 'read-safe-file') {
  if (filePath.includes('missing-b64')) {
    process.stdout.write(JSON.stringify({ ok: true }));
  } else if (filePath.includes('oversize')) {
    process.stdout.write(JSON.stringify({ ok: true, contentBase64: Buffer.from('0123456789abcdef').toString('base64') }));
  } else if (filePath.includes('reparse')) {
    process.stdout.write(JSON.stringify({ ok: false, code: 'REPARSE_POINT_DENIED', error: 'secret path leaked' }));
    process.exit(1);
  } else {
    process.stdout.write(JSON.stringify({ ok: true, contentBase64: Buffer.from('hello-safe').toString('base64') }));
  }
  process.exit(0);
}
if (cmd === 'check-file-owner') {
  if (filePath.includes('denied')) {
    process.stdout.write(JSON.stringify({
      ok: true,
      ownedByCurrentUser: false,
      isReparsePoint: true,
      reason: '  reparse_point  ',
    }));
  } else {
    process.stdout.write(JSON.stringify({
      ok: true,
      ownedByCurrentUser: true,
      isReparsePoint: false,
      reason: '',
    }));
  }
  process.exit(0);
}
`,
  );

  const buf = await readSafeFile('C:\\Users\\demo\\config.json', 1024, stubHelperOpts(stub));
  assert.equal(buf.toString('utf8'), 'hello-safe');

  await assert.rejects(
    () => readSafeFile('C:\\Users\\demo\\missing-b64.json', 1024, stubHelperOpts(stub)),
    (err) => err instanceof Win32HelperError && err.code === 'HELPER_INVALID_RESPONSE',
  );

  await assert.rejects(
    () => readSafeFile('C:\\Users\\demo\\oversize.json', 8, stubHelperOpts(stub)),
    (err) => err instanceof Win32HelperError && err.code === 'FILE_TOO_LARGE',
  );

  await assert.rejects(
    () => readSafeFile('C:\\Users\\demo\\reparse.json', 1024, stubHelperOpts(stub)),
    (err) =>
      err instanceof Win32HelperError &&
      err.code === 'REPARSE_POINT_DENIED' &&
      !err.message.includes('secret path leaked'),
  );

  assert.deepEqual(await checkFileOwner('C:\\Users\\demo\\ok.json', stubHelperOpts(stub)), {
    ownedByCurrentUser: true,
    isReparsePoint: false,
    reason: null,
  });
  assert.deepEqual(await checkFileOwner('C:\\Users\\demo\\denied.json', stubHelperOpts(stub)), {
    ownedByCurrentUser: false,
    isReparsePoint: true,
    reason: 'reparse_point',
  });
});

test('lsInspect / portOwner / appProcesses / processTree / appGracefulClose / trashMove: 辅助命令桥接校验', async (t) => {
  await assert.rejects(
    () => portOwner(0),
    (err) => err instanceof Win32HelperError && err.code === 'INVALID_PORT',
  );
  await assert.rejects(
    () => portOwner(70000),
    (err) => err instanceof Win32HelperError && err.code === 'INVALID_PORT',
  );
  // trashMove 空路径直接短路返回，无需 helper
  assert.deepEqual(await trashMove(['', '   ']), { moved: [] });

  const stub = await createStubHelper(
    t,
    `
const args = process.argv.slice(2);
const cmd = args[0];
if (cmd === 'ls-inspect') {
  process.stdout.write(JSON.stringify({
    ok: true,
    processes: [
      { pid: 101, exePath: 'C:\\\\ls.exe', cmdLine: '--port 1', ports: [1234, -1, 99999], csrfToken: 'tok-1' },
      { pid: 0, exePath: 'bad' },
    ],
  }));
} else if (cmd === 'port-owner') {
  process.stdout.write(JSON.stringify({
    ok: true,
    owners: [{ pid: 202, exePath: 'C:\\\\node.exe', localAddress: '127.0.0.1', port: 9222, sameUserSid: true }],
  }));
} else if (cmd === 'app-processes') {
  process.stdout.write(JSON.stringify({
    ok: true,
    processes: [{ pid: 303, ppid: 1, exePath: 'C:\\\\app.exe', cmdLine: '', role: 'ui' }],
  }));
} else if (cmd === 'process-tree') {
  process.stdout.write(JSON.stringify({
    ok: true,
    processes: [{ pid: 404, ppid: 1, exeName: 'app.exe', exePath: 'C:\\\\app.exe', cmdLine: '' }],
  }));
} else if (cmd === 'app-graceful-close') {
  const hasConfirm = args.includes('--confirm-background-exit');
  const hasDetached = args.includes('--include-detached-daemons');
  process.stdout.write(JSON.stringify({
    ok: true,
    closed: hasConfirm && hasDetached,
    remainingPids: hasConfirm ? [] : [505, -2],
    reason: hasConfirm ? 'background_terminated' : 'background_resident',
  }));
} else if (cmd === 'trash-move') {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', c => { raw += c; });
  process.stdin.on('end', () => {
    const body = JSON.parse(raw);
    process.stdout.write(JSON.stringify({ ok: true, moved: body.paths }));
  });
  return;
}
`,
  );

  const ls = await lsInspect(stubHelperOpts(stub, { exeFilter: 'language_server' }));
  assert.deepEqual(ls, [{ pid: 101, exePath: 'C:\\ls.exe', cmdLine: '--port 1', ports: [1234], csrfToken: 'tok-1' }]);

  const owners = await portOwner(9222, stubHelperOpts(stub));
  assert.deepEqual(owners, [
    { pid: 202, exePath: 'C:\\node.exe', localAddress: '127.0.0.1', port: 9222, sameUserSid: true },
  ]);

  const procs = await appProcesses(['C:\\App', '  '], stubHelperOpts(stub));
  assert.deepEqual(procs, [{ pid: 303, ppid: 1, exePath: 'C:\\app.exe', cmdLine: '', role: 'ui' }]);

  const tree = await processTree(stubHelperOpts(stub));
  assert.deepEqual(tree, [{ pid: 404, ppid: 1, exeName: 'app.exe', exePath: 'C:\\app.exe', cmdLine: '' }]);

  const closeDefault = await appGracefulClose('C:\\App', stubHelperOpts(stub, { closeTimeoutMs: 500, graceMs: 200 }));
  assert.deepEqual(closeDefault, { closed: false, remainingPids: [505], reason: 'background_resident' });

  const closeConfirm = await appGracefulClose(
    'C:\\App',
    stubHelperOpts(stub, {
      closeTimeoutMs: 500,
      confirmBackgroundExit: true,
      includeDetachedDaemons: true,
    }),
  );
  assert.deepEqual(closeConfirm, { closed: true, remainingPids: [], reason: 'background_terminated' });

  const moved = await trashMove(['C:\\Users\\demo\\a.tmp'], stubHelperOpts(stub));
  assert.deepEqual(moved, { moved: ['C:\\Users\\demo\\a.tmp'] });
});
