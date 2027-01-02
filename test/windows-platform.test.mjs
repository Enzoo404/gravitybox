import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { access, copyFile, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { clearLiveEndpointCache, probeLiveLanguageServerOnce } from '../dist/account-probe.js';
import { groupToQuotaGroup, modelQuotaFromNormalized } from '../dist/account-quota.js';
import { AccountSwitchService, DatabaseTransaction } from '../dist/account-switch.js';
import {
  AccountsManager,
  decodeKeychainOauthPayload,
  encodeKeychainOauthPayload,
  MockKeychainAdapter,
} from '../dist/accounts.js';
import { syncAccountToKeychain } from './helpers/keychain.mjs';
import {
  matchingTargetForLanguageServerCommand,
  resolveBundleLayout,
  targetForApp,
} from '../dist/application-target.js';
import { inspectBundle, normalizePeVersionString } from '../dist/discovery.js';
import { atomicText } from '../dist/files.js';
import { detectSystemLocales, normalizeLocale, resolveLocale } from '../dist/i18n.js';
import {
  CacheMaintenance,
  hasAntigravityCommand,
  hasBrowserProfileCommand,
  isStrictSubpath,
} from '../dist/maintenance.js';
import {
  antigravityLayout,
  appGracefulClose,
  atomicRenameWithRetry,
  classifyWindowsProcesses,
  cleanupIpcEndpoint,
  cleanupIpcSession,
  computeWindowsStateHash16,
  createWindowsIpcSession,
  defaultAntigravityAppPath,
  defaultAntigravityInstallDirs,
  defaultAntigravityProfileDir,
  defaultAppSupportDir,
  defaultGravityBoxCacheDir,
  defaultGravityBoxStateDir,
  defaultTrashDir,
  finalizeIpcEndpointAfterListen,
  IPC_SESSION_FILENAME,
  ipcSessionPath,
  isNamedPipe,
  isOwnedByCurrentUser,
  isPathUnder,
  isRandomWindowsPipeName,
  isValidIpcAuthToken,
  normalizePathForCompare,
  pathsEqual,
  prepareIpcEndpointForListen,
  prepareWindowsIpcForListen,
  readIpcSession,
  resolveClientIpcTarget,
  resolveIpcEndpoint,
  resolveWin32HelperPath,
  safeOpenFlagsNoFollow,
  trashMove,
  unlinkWithRetry,
  validateIpcEndpointForClient,
  verifyIpcAuthToken,
  verifyPipeServer,
  Win32HelperError,
  writeIpcSession,
} from '../dist/platform/index.js';
import { readInstalledAppBundleVersion } from '../dist/pricing-catalog-runtime.js';
import { acquireProcessLease } from '../dist/process-lock.js';
import {
  parseEnvProxySnapshot,
  parseWindowsInternetSettingsOutput,
  readSystemProxySnapshot,
  resolveWindowsRegExePath,
  shouldBypassProxy,
} from '../dist/proxy.js';
import {
  hasActiveAntigravitySshTunnel,
  matchMainLogRemotePort,
  parseSshTunnelProcesses,
  resolveWindowsPowerShellPath,
} from '../dist/ssh-context.js';
import { WIN_PACKAGED_CORE_FILES } from '../tools/package-win.mjs';
import {
  includeSourceDigestPath,
  includeWindowsSourceDigestPath,
  sourceDigest,
  windowsSourceDigest,
} from '../tools/release-integrity.mjs';
import {
  buildNsisSilentInstallArgs,
  buildNsisSilentUninstallArgs,
  detectFatalBackendLogLines,
  parseHelperJsonLine,
  REQUIRED_WIN_PORTABLE_FILES,
  renderWinSmokeSummaryMarkdown,
  resolveWinPortableAppDir,
  validateWinBuildInfo,
  validateWinPortableLayout,
  validateWinSmokeIpcReplies,
} from '../tools/smoke-test-win-package.mjs';
import {
  DEFAULT_SCOOP_TEMPLATE_REL,
  renderScoopManifest,
  updateScoopManifest,
} from '../tools/update-scoop-manifest.mjs';
import {
  buildTauriMockInitScript,
  detectUnresolvedI18nKeys,
  resolveSmokeBrowserBin,
} from '../windows/app/scripts/smoke-ui.mjs';
import { createHash as zWinCreateHash } from 'node:crypto';
import { resolve as zWinResolve } from 'node:path';
import { stat as v131WinStat } from 'node:fs/promises';

function buildMinimalAsar(filesObj, payloadBuffers) {
  const headerBuf = Buffer.from(JSON.stringify({ files: filesObj }), 'utf8');
  const alignedHeaderSize = Math.ceil((headerBuf.length + 4) / 4) * 4;
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(alignedHeaderSize + 4, 4);
  prefix.writeUInt32LE(alignedHeaderSize, 8);
  prefix.writeUInt32LE(headerBuf.length, 12);
  const paddedHeader = Buffer.alloc(alignedHeaderSize - 4);
  headerBuf.copy(paddedHeader, 0);
  return Buffer.concat([prefix, paddedHeader, ...payloadBuffers]);
}

function sendNdjsonOverPipe(pipePath, payload, timeoutMs = 8000) {
  return new Promise((resolveReply, rejectReply) => {
    const sock = createConnection(pipePath);
    let buf = '';
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) rejectReply(err);
      else resolveReply(val);
    };
    const timer = setTimeout(() => finish(new Error('IPC timeout')), timeoutMs);
    timer.unref?.();
    sock.on('error', (err) => finish(err));
    sock.on('connect', () => {
      if (!sock.destroyed && !settled) sock.write(`${JSON.stringify(payload)}\n`);
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (buf.includes('\n')) {
        try {
          finish(null, JSON.parse(buf.split('\n')[0]));
        } catch (err) {
          finish(err);
        }
      }
    });
    sock.on('end', () => {
      if (settled) return;
      if (buf.includes('\n')) {
        try {
          finish(null, JSON.parse(buf.split('\n')[0]));
        } catch (err) {
          finish(err);
        }
      } else {
        finish(new Error('IPC connection closed before response newline'));
      }
    });
    sock.on('close', () => {
      if (!settled) finish(new Error('IPC connection closed before response newline'));
    });
  });
}

test('platform/paths: Windows 与 macOS 路径解析、布局及比较零回归', () => {
  const winEnv = {
    APPDATA: 'C:\\Users\\demo\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local',
    ProgramFiles: 'C:\\Program Files',
  };
  assert.equal(defaultAppSupportDir('C:\\Users\\demo', winEnv, 'win32'), 'C:\\Users\\demo\\AppData\\Roaming');
  assert.equal(
    defaultGravityBoxStateDir('C:\\Users\\demo', winEnv, 'win32'),
    'C:\\Users\\demo\\AppData\\Roaming\\GravityBox',
  );
  assert.equal(
    defaultGravityBoxCacheDir('C:\\Users\\demo', winEnv, 'win32'),
    'C:\\Users\\demo\\AppData\\Local\\GravityBox\\Cache',
  );
  assert.equal(
    defaultAntigravityProfileDir('C:\\Users\\demo', winEnv, 'win32'),
    'C:\\Users\\demo\\AppData\\Roaming\\Antigravity',
  );
  assert.equal(
    defaultTrashDir('C:\\Users\\demo', winEnv, 'win32'),
    'C:\\Users\\demo\\AppData\\Local\\GravityBox\\Cache\\maintenance-trash',
  );
  assert.deepEqual(defaultAntigravityInstallDirs('C:\\Users\\demo', winEnv, 'win32'), [
    'C:\\Users\\demo\\AppData\\Local\\Programs',
    'C:\\Program Files',
  ]);

  const pfApp = defaultAntigravityAppPath(
    'C:\\Users\\demo',
    winEnv,
    'win32',
    (p) => p.toLowerCase() === 'c:\\program files\\antigravity\\antigravity.exe',
  );
  assert.equal(pfApp, 'C:\\Program Files\\Antigravity');

  // macOS 路径语义完全保持不变
  assert.equal(defaultAppSupportDir('/Users/demo', {}, 'darwin'), '/Users/demo/Library/Application Support');
  assert.equal(
    defaultGravityBoxStateDir('/Users/demo', {}, 'darwin'),
    '/Users/demo/Library/Application Support/GravityBox',
  );
  assert.equal(defaultGravityBoxCacheDir('/Users/demo', {}, 'darwin'), '/Users/demo/Library/Caches/GravityBox');
  assert.equal(defaultTrashDir('/Users/demo', {}, 'darwin'), '/Users/demo/.Trash');
  assert.equal(defaultAntigravityAppPath('/Users/demo', {}, 'darwin'), '/Applications/Antigravity.app');

  // 布局解析
  const winLayout = antigravityLayout('C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity', 'win32');
  assert.equal(winLayout.executableName, 'Antigravity.exe');
  assert.equal(winLayout.executablePath, 'C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe');
  assert.equal(winLayout.asarPath, 'C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity\\resources\\app.asar');
  assert.equal(
    winLayout.languageServerPath,
    'C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity\\resources\\bin\\language_server.exe',
  );
  assert.equal(winLayout.infoPlistPath, null);

  const macLayout = resolveBundleLayout('/Applications/Antigravity.app');
  assert.equal(macLayout.executableName, 'Antigravity');
  assert.equal(macLayout.asarPath, '/Applications/Antigravity.app/Contents/Resources/app.asar');
  assert.equal(macLayout.languageServerPath, '/Applications/Antigravity.app/Contents/Resources/bin/language_server');

  // Windows 路径归一化与子路径边界防碰撞
  assert.equal(normalizePathForCompare('\\\\?\\C:\\Users\\Demo\\App\\', 'win32'), 'c:/users/demo/app');
  assert.equal(
    pathsEqual('C:\\Users\\demo\\Programs\\Antigravity', 'c:/users/demo/programs/antigravity/', 'win32'),
    true,
  );
  assert.equal(isPathUnder('C:\\Users\\demo\\App\\sub\\file.txt', 'c:/users/demo/app', 'win32'), true);
  assert.equal(isPathUnder('C:\\Users\\demo\\App2\\file.txt', 'C:\\Users\\demo\\App', 'win32'), false);
  if (process.platform === 'win32') {
    assert.equal(isStrictSubpath('C:\\Users\\demo\\App', 'D:\\Users\\demo\\App\\file.txt'), false);
  }
  // isStrictSubpath 必须先 resolve() 相对路径，保持与原版语义一致
  assert.equal(isStrictSubpath('foo', 'foo/bar'), true);
  assert.equal(isStrictSubpath('foo', 'foo/bar/baz.txt'), true);
  assert.equal(isStrictSubpath('foo', 'foo'), false);
  assert.equal(isStrictSubpath('foo', 'foo/../bar'), false);
  assert.equal(isStrictSubpath('foo', 'foobar/baz'), false);
});

test('application-target & account-probe: Windows 引号路径、大小写混合命令行与 .exe 后缀匹配', () => {
  const appPath = 'C:\\Program Files\\Antigravity';
  const target = targetForApp(appPath, 'C:\\Users\\alice');
  assert.equal(target.executable, 'Antigravity.exe');

  const quotedCmd =
    '"C:\\Program Files\\antigravity\\resources\\bin\\language_server.exe" --app_data_dir antigravity --subclient_type hub --override_ide_version 2.34.0';
  const unquotedCmd =
    'c:\\program files\\antigravity\\resources\\bin\\language_server.exe --app_data_dir antigravity --subclient_type=hub';

  assert.equal(matchingTargetForLanguageServerCommand(quotedCmd, target)?.appPath, appPath);
  assert.equal(matchingTargetForLanguageServerCommand(unquotedCmd, target)?.appPath, appPath);

  // Insiders 必须被拒绝
  const insidersCmd =
    '"C:\\Program Files\\Antigravity - Insiders\\resources\\bin\\language_server.exe" --app_data_dir antigravity-insiders';
  assert.equal(matchingTargetForLanguageServerCommand(insidersCmd, target), null);
  assert.throws(() => targetForApp('C:\\Users\\alice\\AppData\\Local\\Programs\\Antigravity - Insiders'), /仅支持/);
});

test('platform/ipc: Windows 随机管道名、ipc-session.json 防抢注、timingSafeEqual 鉴权与 macOS 零回归', async (t) => {
  const dirA = 'C:\\Users\\demo\\AppData\\Roaming\\GravityBox';
  const dirB = 'c:\\users\\demo\\appdata\\roaming\\gravitybox\\';
  const pipeA = resolveIpcEndpoint(dirA, 'win32');
  const pipeB = resolveIpcEndpoint(dirB, 'win32');
  assert.equal(isNamedPipe(pipeA), true);
  assert.match(pipeA, /^\\\\\.\\pipe\\gravitybox-[0-9a-f]{24}$/);
  assert.equal(pipeA, pipeB, 'Windows Named Pipe 哈希必须大小写与尾斜杠无关');
  assert.equal(computeWindowsStateHash16(dirA), computeWindowsStateHash16(dirB));
  assert.equal(
    resolveIpcEndpoint('/Users/demo/Library/Application Support/GravityBox', 'darwin'),
    '/Users/demo/Library/Application Support/GravityBox/control.sock',
  );
  assert.equal(isNamedPipe('/Users/demo/Library/Application Support/GravityBox/control.sock'), false);

  // macOS resolveClientIpcTarget 保持 control.sock + authToken: null
  const macTarget = await resolveClientIpcTarget('/Users/demo/Library/Application Support/GravityBox', {
    platform: 'darwin',
  });
  assert.deepEqual(macTarget, {
    endpoint: '/Users/demo/Library/Application Support/GravityBox/control.sock',
    authToken: null,
    session: null,
  });

  // 随机防抢注会话生成与恒定时间 token 校验（双端纯逻辑均可验证）
  const stateDir = await mkdtemp(join(tmpdir(), 'gb-ipc-session-'));
  let srv = null;
  t.after(async () => {
    if (srv) await new Promise((res) => srv.close(() => res()));
    await rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const sess1 = createWindowsIpcSession(stateDir, process.pid);
  const sess2 = createWindowsIpcSession(stateDir, process.pid);
  assert.equal(isRandomWindowsPipeName(sess1.pipeName), true);
  assert.equal(isValidIpcAuthToken(sess1.authToken), true);
  assert.notEqual(sess1.pipeName, sess2.pipeName);
  assert.notEqual(sess1.authToken, sess2.authToken);
  assert.equal(verifyIpcAuthToken(sess1.authToken, sess1.authToken), true);
  assert.equal(verifyIpcAuthToken(sess2.authToken, sess1.authToken), false);
  assert.equal(verifyIpcAuthToken('', sess1.authToken), false);
  assert.equal(verifyIpcAuthToken(null, sess1.authToken), false);

  // 原子写入、读取、身份校验回调与按 PID 精确清理
  const writtenPath = await writeIpcSession(stateDir, sess1);
  assert.equal(writtenPath, ipcSessionPath(stateDir));
  assert.ok(writtenPath.endsWith(IPC_SESSION_FILENAME));
  const readBack = await readIpcSession(stateDir);
  assert.deepEqual(readBack, sess1);

  const clientOk = await resolveClientIpcTarget(stateDir, {
    platform: 'win32',
    verifyServerIdentity: async (s) => ({ pipeName: s.pipeName, serverPid: s.pid, sameUserSid: true }),
  });
  assert.equal(clientOk?.endpoint, sess1.pipeName);
  assert.equal(clientOk?.authToken, sess1.authToken);

  await assert.rejects(() =>
    resolveClientIpcTarget(stateDir, {
      platform: 'win32',
      verifyServerIdentity: async (s) => ({ pipeName: s.pipeName, serverPid: s.pid, sameUserSid: false }),
    }),
  );

  // 不匹配 PID 时不得误删会话文件
  await cleanupIpcSession(stateDir, process.pid + 99999);
  assert.ok(await readIpcSession(stateDir));
  await cleanupIpcSession(stateDir, process.pid);
  assert.equal(await readIpcSession(stateDir), null);

  if (process.platform !== 'win32') {
    t.skip('仅在 Windows 平台执行 Named Pipe 原生监听测试');
    return;
  }

  // Windows 真机 Named Pipe 监听 + 重复实例拒绝 + 清理
  const liveSession = await prepareWindowsIpcForListen(stateDir);
  srv = createServer((sock) => sock.end());
  await new Promise((res, rej) => {
    srv.once('error', rej);
    srv.listen(liveSession.pipeName, res);
  });
  await finalizeIpcEndpointAfterListen(liveSession.pipeName);
  await writeIpcSession(stateDir, liveSession);
  await validateIpcEndpointForClient(liveSession.pipeName);
  await assert.rejects(() => prepareWindowsIpcForListen(stateDir), /运行|running/i);
  await assert.rejects(() => prepareIpcEndpointForListen(liveSession.pipeName), /运行|running/i);
  await cleanupIpcEndpoint(liveSession.pipeName);
  await cleanupIpcSession(stateDir, process.pid);
});

test('main.ts IPC: Windows 随机 Named Pipe 强制校验 authToken、CLI 自动鉴权与退出清理', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('仅在 Windows 平台执行 Named Pipe 原生集成测试');
    return;
  }
  const stateDir = await mkdtemp(join(tmpdir(), 'gb-win-main-ipc-'));
  let child = null;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 3000);
        timer.unref?.();
        child.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          child.kill();
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }
    await rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  child = spawn(
    process.execPath,
    [
      'dist/main.js',
      '--state-dir',
      stateDir,
      '--app',
      '/nonexistent',
      '--profile',
      join(stateDir, 'profile'),
      '--home-dir',
      join(stateDir, 'home'),
      '--app-support-dir',
      join(stateDir, 'app-support'),
      '--gemini-dir',
      join(stateDir, 'gemini'),
    ],
    {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, GRAVITYBOX_PROBE_LS: 'false' },
    },
  );
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });

  // 等待 ipc-session.json 原子落盘
  let session = null;
  for (let i = 0; i < 80; i++) {
    session = await readIpcSession(stateDir).catch(() => null);
    if (session) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(session, 'Windows 后端启动后必须写出 ipc-session.json');
  assert.equal(isRandomWindowsPipeName(session.pipeName), true);
  assert.equal(isValidIpcAuthToken(session.authToken), true);

  // 1. 缺失 authToken 的未授权请求必须被拒绝
  const unauthRes = await sendNdjsonOverPipe(session.pipeName, { command: 'ping' });
  assert.equal(unauthRes.ok, false);

  // 2. 错误 authToken 必须被拒绝
  const wrongToken = session.authToken.startsWith('0')
    ? '1' + session.authToken.slice(1)
    : '0' + session.authToken.slice(1);
  const forgedRes = await sendNdjsonOverPipe(session.pipeName, { command: 'ping', authToken: wrongToken });
  assert.equal(forgedRes.ok, false);

  // 3. 正确 authToken 请求成功
  const okPing = await sendNdjsonOverPipe(session.pipeName, { command: 'ping', authToken: session.authToken });
  assert.equal(okPing.ok, true);
  assert.equal(okPing.pid, session.pid);

  // 4. CLI --command 自动读取 ipc-session.json 鉴权且不泄漏 authToken
  const cliOut = execFileSync(process.execPath, ['dist/main.js', '--state-dir', stateDir, '--command', 'ping'], {
    encoding: 'utf8',
    timeout: 8000,
  });
  assert.equal(cliOut.includes(session.authToken), false, 'CLI 输出不得泄漏 authToken');
  const cliJson = JSON.parse(cliOut.trim());
  assert.equal(cliJson.ok, true);

  // 5. 合法 stop 优雅退出、stderr 为空且清理 ipc-session.json
  const stopRes = await sendNdjsonOverPipe(session.pipeName, { command: 'stop', authToken: session.authToken });
  assert.equal(stopRes.ok, true);
  const exitCode = await new Promise((res) => {
    if (child.exitCode !== null || child.signalCode !== null) return res(child.exitCode);
    child.once('exit', (code) => res(code));
  });
  assert.equal(exitCode, 0);
  assert.equal(stderr.trim(), '');
  assert.equal(stderr.includes(session.authToken), false);
  await assert.rejects(() => access(ipcSessionPath(stateDir)));
});

test('platform/fs & process-lock: 跨平台所有权校验、退避重试重命名与无 lsof 陈旧锁回收', async (t) => {
  assert.equal(isOwnedByCurrentUser({ uid: 0 }, 'win32', undefined), true);
  assert.equal(isOwnedByCurrentUser({ uid: 501 }, 'darwin', 501), true);
  assert.equal(isOwnedByCurrentUser({ uid: 0 }, 'darwin', 501), false);
  assert.equal(safeOpenFlagsNoFollow('win32'), 0);

  // atomicRenameWithRetry 在模拟 Windows EBUSY/EPERM 后成功
  let attempts = 0;
  await atomicRenameWithRetry('src.tmp', 'dst.json', {
    platform: 'win32',
    baseDelayMs: 5,
    maxRetries: 4,
    renameFn: () => {
      attempts += 1;
      if (attempts < 3) {
        const err = new Error('locked');
        err.code = attempts === 1 ? 'EBUSY' : 'EPERM';
        throw err;
      }
    },
  });
  assert.equal(attempts, 3);

  // atomicText 与 atomicRenameWithRetry 均须严格遵循已中止的 AbortSignal
  const abortDir = await mkdtemp(join(tmpdir(), 'gb-win-abort-'));
  t.after(() => rm(abortDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const abortedTarget = join(abortDir, 'should-not-exist.txt');
  const preAborted = new AbortController();
  preAborted.abort(new Error('cancelled-before-write'));
  await assert.rejects(() => atomicText(abortedTarget, 'must-not-write', preAborted.signal), /cancelled-before-write/);
  await assert.rejects(() => access(abortedTarget));

  let renameCallsAfterAbort = 0;
  await assert.rejects(
    () =>
      atomicRenameWithRetry('src.tmp', 'dst.json', {
        platform: 'win32',
        signal: preAborted.signal,
        renameFn: () => {
          renameCallsAfterAbort += 1;
        },
      }),
    /cancelled-before-write/,
  );
  assert.equal(renameCallsAfterAbort, 0);

  // 进程锁：死 PID 与陈旧半残损锁自动回收
  const dir = await mkdtemp(join(tmpdir(), 'gb-win-lock-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const lockPath = join(dir, 'test.lock');

  await writeFile(lockPath, JSON.stringify({ pid: 99999999, nonce: 'dead-owner' }));
  const lease1 = await acquireProcessLease(lockPath, 3000);
  await lease1.release();

  // 仅在 Windows 上测试无 lsof 残损孤儿锁回收（macOS 仍走 lsof 路径）
  if (process.platform === 'win32') {
    await writeFile(lockPath, 'not-valid-json');
    const oldDate = new Date(Date.now() - 60_000);
    await utimes(lockPath, oldDate, oldDate);
    const lease2 = await acquireProcessLease(lockPath, 3000);
    await lease2.release();
  }
});

test('account-keychain & account-switch: Windows raw UTF-8 JSON 编码、node:sqlite 事务及切号回滚', async (t) => {
  const sampleAcc = {
    email: 'alice@example.invalid',
    token: {
      access_token: 'synthetic-access',
      refresh_token: '1//synthetic-refresh',
      expiry_timestamp: Math.floor(Date.now() / 1000) + 3600,
    },
  };
  const winPayload = encodeKeychainOauthPayload(sampleAcc, 'raw');
  const macPayload = encodeKeychainOauthPayload(sampleAcc, 'go-keyring-base64');
  assert.ok(winPayload.startsWith('{'));
  assert.ok(macPayload.startsWith('go-keyring-base64:'));
  assert.equal(JSON.parse(decodeKeychainOauthPayload(winPayload)).token.email, 'alice@example.invalid');
  assert.equal(JSON.parse(decodeKeychainOauthPayload(macPayload)).token.email, 'alice@example.invalid');

  const winKeychain = new MockKeychainAdapter({ payloadEncoding: 'raw' });
  await syncAccountToKeychain(sampleAcc, winKeychain);
  const storedRaw = await winKeychain.readPassword('gemini', 'antigravity');
  assert.ok(storedRaw && storedRaw.startsWith('{'));
  assert.equal(JSON.parse(storedRaw).id_token_email, 'alice@example.invalid');

  const root = await mkdtemp(join(tmpdir(), 'gb-win-switch-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const stateDir = join(root, 'state');
  const profileDir = join(root, 'profile');
  await mkdir(join(profileDir, 'User', 'globalStorage'), { recursive: true });
  const dbPath = join(profileDir, 'User', 'globalStorage', 'state.vscdb');
  const initDb = new DatabaseSync(dbPath);
  try {
    initDb.exec(
      "CREATE TABLE ItemTable(key TEXT PRIMARY KEY, value TEXT); INSERT INTO ItemTable VALUES('unrelated', 'keep');",
    );
  } finally {
    initDb.close();
  }

  const tx = new DatabaseTransaction(dbPath);
  await tx.begin();
  await tx.replace({ antigravityOnboarding: 'true' });
  await tx.finish(false);
  await tx.close();

  const checkConn = new DatabaseSync(dbPath);
  try {
    const checkRows = checkConn
      .prepare('SELECT key, value FROM ItemTable')
      .all()
      .map((r) => ({ ...r }));
    assert.deepEqual(checkRows, [{ key: 'unrelated', value: 'keep' }]);
  } finally {
    checkConn.close();
  }

  const mgr = new AccountsManager(stateDir);
  const acc = await mgr.upsertAccount({
    email: 'switch-win@example.invalid',
    name: 'Win Switch',
    refreshToken: '1//win-refresh-01',
    accessToken: 'synthetic-win-access',
    expiresIn: 3600,
  });
  const initialRawCred = JSON.stringify({
    token: {
      access_token: 'prev',
      refresh_token: '1//prev-win',
      email: 'prev@example.invalid',
      expiry_timestamp: 1900000000,
    },
    id_token_email: 'prev@example.invalid',
  });
  await winKeychain.writePassword('gemini', 'antigravity', initialRawCred);

  const service = new AccountSwitchService(mgr, {
    stateDir,
    profile: profileDir,
    keychain: winKeychain,
    isRunning: async () => false,
  });
  const res = await service.switchAccount(acc.id);
  assert.equal(res.switchedTo, 'switch-win@example.invalid');
  const afterSwitchCred = await winKeychain.readPassword('gemini', 'antigravity');
  assert.ok(afterSwitchCred?.startsWith('{'));
  assert.equal(JSON.parse(afterSwitchCred).id_token_email, 'switch-win@example.invalid');

  const readbackMgr = new AccountsManager(join(root, 'readback'));
  const savedCurrent = await readbackMgr.saveCurrentAccount({
    keychain: winKeychain,
    homeDir: join(root, 'empty-home'),
    appSupportDir: join(root, 'empty-appdata'),
  });
  assert.equal(savedCurrent.email, 'switch-win@example.invalid');

  await service.rollback();
  assert.equal(await winKeychain.readPassword('gemini', 'antigravity'), initialRawCred);

  // 无 state.vscdb（Antigravity 2.x 场景）同样支持切号与回滚
  const noDbProfile = join(root, 'profile-nodb');
  await mkdir(noDbProfile, { recursive: true });
  const noDbState = join(root, 'state-nodb');
  const noDbMgr = new AccountsManager(noDbState);
  const noDbAcc = await noDbMgr.upsertAccount({
    email: 'nodb-win@example.invalid',
    name: 'NoDb Win',
    refreshToken: '1//nodb-refresh',
    accessToken: 'synthetic-nodb-access',
    expiresIn: 3600,
  });
  const noDbKeychain = new MockKeychainAdapter({ payloadEncoding: 'raw' });
  await noDbKeychain.writePassword('gemini', 'antigravity', initialRawCred);
  const noDbService = new AccountSwitchService(noDbMgr, {
    stateDir: noDbState,
    profile: noDbProfile,
    keychain: noDbKeychain,
    isRunning: async () => false,
  });
  await noDbService.switchAccount(noDbAcc.id);
  assert.equal(
    JSON.parse(await noDbKeychain.readPassword('gemini', 'antigravity')).id_token_email,
    'nodb-win@example.invalid',
  );
  await noDbService.rollback();
  assert.equal(await noDbKeychain.readPassword('gemini', 'antigravity'), initialRawCred);
});

test('account-probe: Windows lsInspect 路径多端口探测并严格脱敏 csrfToken', async () => {
  clearLiveEndpointCache();
  const winAppPath = 'C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity';
  const target = targetForApp(winAppPath, 'C:\\Users\\demo');
  const csrf = 'synthetic-win-peb-csrf-token-36-chars';

  const lsInspectImpl = async () => [
    {
      pid: 1001,
      exePath: 'C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity - Insiders\\resources\\bin\\language_server.exe',
      cmdLine:
        '"C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity - Insiders\\resources\\bin\\language_server.exe" --app_data_dir antigravity-insiders',
      ports: [51001],
      csrfToken: 'insiders-should-ignore',
    },
    {
      pid: 2002,
      exePath: 'C:\\Users\\demo\\AppData\\Local\\Programs\\antigravity\\resources\\bin\\language_server.exe',
      cmdLine:
        '"C:\\Users\\demo\\AppData\\Local\\Programs\\antigravity\\resources\\bin\\language_server.exe" --app_data_dir antigravity --subclient_type hub',
      ports: [52001, 52002],
      csrfToken: csrf,
    },
  ];

  const fetchImpl = async (url, init) => {
    const parsed = new URL(url);
    const port = Number(parsed.port);
    const token = init?.headers?.['x-codeium-csrf-token'];
    if (port !== 52002 || token !== csrf) return new Response('nope', { status: 403 });
    if (parsed.pathname.endsWith('/GetUserStatus')) {
      return Response.json({
        userStatus: {
          email: 'win-live@example.invalid',
          name: 'Win User',
          userTier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
          cascadeModelConfigData: {
            clientModelConfigs: [
              {
                label: 'Gemini 3.1 Pro (High)',
                modelOrAlias: { model: 'MODEL_PLACEHOLDER_M37' },
                quotaInfo: { remainingFraction: 0.8, resetTime: new Date(Date.now() + 3600_000).toISOString() },
              },
            ],
          },
        },
      });
    }
    return new Response('{}', { status: 404 });
  };

  const status = await probeLiveLanguageServerOnce(
    target,
    fetchImpl,
    { lsInspectImpl },
    { modelQuotaFromNormalized, groupToQuotaGroup },
  );
  assert.ok(status);
  assert.equal(status.email, 'win-live@example.invalid');
  assert.equal(status.tier, 'PRO');
  assert.equal(JSON.stringify(status).includes(csrf), false, '探测结果不得暴露 csrfToken');
  clearLiveEndpointCache();
});

test('discovery & pricing-catalog-runtime: Windows 安装包无签名正常探测且不误读 Electron version 文件', async (t) => {
  assert.equal(normalizePeVersionString('2.34.0.0'), '2.34.0');
  assert.equal(normalizePeVersionString('2.34.0'), '2.34.0');
  if (process.platform !== 'win32') {
    t.skip('仅在 Windows 平台执行无签名安装包探测测试');
    return;
  }

  const dir = await mkdtemp(join(tmpdir(), 'gb-win-bundle-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const appDir = join(dir, 'Antigravity');
  await mkdir(join(appDir, 'resources'), { recursive: true });
  await writeFile(join(appDir, 'version'), '44.9.1\n');
  await writeFile(join(appDir, 'Antigravity.exe'), Buffer.from('MZ-synthetic-unsigned-placeholder'));
  const pkgBuf = Buffer.from(
    JSON.stringify({ name: 'antigravity', version: '2.34.0', productName: 'Antigravity' }),
    'utf8',
  );
  const asarBuf = buildMinimalAsar({ 'package.json': { size: pkgBuf.length, offset: '0' } }, [pkgBuf]);
  await writeFile(join(appDir, 'resources', 'app.asar'), asarBuf);

  const inspected = await inspectBundle(appDir);
  assert.equal(inspected.version, '2.34.0');

  const installedVer = await readInstalledAppBundleVersion(appDir);
  assert.equal(installedVer, '2.34.0');
});

test('maintenance: Windows 回收站清理成功路径与不可用时自动平滑降级到 fallbackTrashDir 可撤回恢复', async (t) => {
  assert.equal(
    hasAntigravityCommand(
      ['"C:\\Users\\demo\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe" --type=renderer'],
      'C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity',
    ),
    true,
  );
  assert.equal(
    hasBrowserProfileCommand(
      ['"C:\\Program Files\\Chrome\\chrome.exe" --user-data-dir=c:/users/demo/.gemini/antigravity/browser_profile'],
      'C:\\Users\\demo\\.gemini\\antigravity\\browser_profile',
    ),
    true,
  );
  if (process.platform !== 'win32') {
    t.skip('仅在 Windows 平台执行回收站与降级清理测试');
    return;
  }

  const rootA = await mkdtemp(join(tmpdir(), 'gb-win-trash-ok-'));
  t.after(() => rm(rootA, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const profileA = join(rootA, 'profile');
  const stateA = join(rootA, 'state');
  await mkdir(join(profileA, 'Cache'), { recursive: true });
  await mkdir(stateA, { recursive: true });
  await writeFile(join(profileA, 'Cache', 'blob.bin'), Buffer.alloc(1024, 5));

  const trashedPaths = [];
  const maintA = new CacheMaintenance(profileA, undefined, async () => false, {
    stateDir: stateA,
    browserRunning: async () => false,
    moveToSystemTrash: async (paths) => {
      trashedPaths.push(...paths);
      for (const p of paths) await rm(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      return { moved: [...paths] };
    },
  });
  const scanA = await maintA.scan();
  const clearA = await maintA.clear(scanA.token, ['Cache']);
  assert.equal(clearA.ok, true);
  assert.equal(clearA.moved, 1);
  assert.equal(clearA.movedToSystemTrash, true);
  assert.equal(clearA.usingFallbackTrash, false);
  assert.equal(clearA.restorableInApp, false);
  assert.equal(clearA.trashDir, 'Recycle Bin');
  assert.equal(trashedPaths.length, 1);

  const rootB = await mkdtemp(join(tmpdir(), 'gb-win-trash-fb-'));
  t.after(() => rm(rootB, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const profileB = join(rootB, 'profile');
  const stateB = join(rootB, 'state');
  await mkdir(join(profileB, 'Cache'), { recursive: true });
  await mkdir(stateB, { recursive: true });
  await writeFile(join(profileB, 'Cache', 'restore-me.txt'), 'original-cache-data');

  const maintB = new CacheMaintenance(profileB, undefined, async () => false, {
    stateDir: stateB,
    browserRunning: async () => false,
    moveToSystemTrash: async () => {
      throw new Error('Recycle Bin unavailable');
    },
  });
  const scanB = await maintB.scan();
  const clearB = await maintB.clear(scanB.token, ['Cache']);
  assert.equal(clearB.ok, true);
  assert.equal(clearB.movedToSystemTrash, false);
  assert.equal(clearB.usingFallbackTrash, true);
  assert.equal(clearB.restorableInApp, true);
  assert.ok(clearB.restorePath.includes('maintenance-trash'));

  const restored = await maintB.restore(clearB.snapshotId);
  assert.equal(restored.ok, true);
  assert.equal(await readFile(join(profileB, 'Cache', 'restore-me.txt'), 'utf8'), 'original-cache-data');
});

test('proxy: Windows 注册表系统代理、分协议映射、环境变量回退与 <local> 旁路', async () => {
  const globalReg = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:10808
    ProxyOverride    REG_SZ    <local>;localhost;127.*;10.*;*.corp.invalid
`;
  const snapGlobal = parseWindowsInternetSettingsOutput(globalReg);
  assert.equal(snapGlobal.httpEnabled, true);
  assert.equal(snapGlobal.httpUrl, 'http://127.0.0.1:10808');
  assert.equal(snapGlobal.httpsEnabled, true);
  assert.equal(snapGlobal.httpsUrl, 'http://127.0.0.1:10808');
  assert.deepEqual(snapGlobal.exceptions, ['<local>', 'localhost', '127.*', '10.*', '*.corp.invalid']);

  // <local> 应仅旁路单段内网主机名，不旁路公网域名
  assert.equal(shouldBypassProxy('https://intranet/api', snapGlobal.exceptions, ''), true);
  assert.equal(shouldBypassProxy('https://cloudcode-pa.googleapis.com/v1', snapGlobal.exceptions, ''), false);
  assert.equal(shouldBypassProxy('https://api.corp.invalid/v1', snapGlobal.exceptions, ''), true);

  // 分协议 ProxyServer
  const perProtoReg = `
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892
`;
  const snapPerProto = parseWindowsInternetSettingsOutput(perProtoReg);
  assert.equal(snapPerProto.httpUrl, 'http://127.0.0.1:7890');
  assert.equal(snapPerProto.httpsUrl, 'http://127.0.0.1:7891');
  assert.equal(snapPerProto.socksUrl, 'socks5://127.0.0.1:7892');

  // ProxyEnable=0x0 时忽略 ProxyServer，但保留 PAC AutoConfigURL
  const pacReg = `
    ProxyEnable    REG_DWORD    0x0
    ProxyServer    REG_SZ    127.0.0.1:7890
    AutoConfigURL    REG_SZ    http://127.0.0.1:7890/proxy.pac
`;
  const snapPac = parseWindowsInternetSettingsOutput(pacReg);
  assert.equal(snapPac.httpEnabled, false);
  assert.equal(snapPac.pacEnabled, true);
  assert.equal(snapPac.pacUrl, 'http://127.0.0.1:7890/proxy.pac');

  // 环境变量回退解析
  const envSnap = parseEnvProxySnapshot({
    HTTPS_PROXY: 'http://127.0.0.1:8080',
    NO_PROXY: 'localhost,*.internal.invalid',
  });
  assert.equal(envSnap.httpsEnabled, true);
  assert.equal(envSnap.httpsUrl, 'http://127.0.0.1:8080');
  assert.deepEqual(envSnap.exceptions, ['localhost', '*.internal.invalid']);

  // readSystemProxySnapshot 在注册表未启用时自动回退到环境变量
  const fallbackSnap = await readSystemProxySnapshot({
    execWinReg: async () => '    ProxyEnable    REG_DWORD    0x0\n    ProxyOverride    REG_SZ    <local>\n',
    env: { HTTPS_PROXY: 'http://127.0.0.1:9090' },
  });
  assert.equal(fallbackSnap.httpsEnabled, true);
  assert.equal(fallbackSnap.httpsUrl, 'http://127.0.0.1:9090');
  assert.ok(fallbackSnap.exceptions.includes('<local>'));
});

test('ssh-context & proxy: Windows 系统绝对路径防劫持、OpenSSH 孙进程后代链匹配与 CRLF main.log', async (t) => {
  // SystemRoot -> WINDIR -> C:\Windows 绝对路径解析，彻底防 PATH/CWD 劫持
  assert.equal(resolveWindowsRegExePath({ SystemRoot: 'D:\\WinOS' }), 'D:\\WinOS\\System32\\reg.exe');
  assert.equal(resolveWindowsRegExePath({ WINDIR: 'E:\\Windows' }), 'E:\\Windows\\System32\\reg.exe');
  assert.equal(resolveWindowsRegExePath({}), 'C:\\Windows\\System32\\reg.exe');
  assert.equal(
    resolveWindowsPowerShellPath({ SystemRoot: 'D:\\WinOS' }),
    'D:\\WinOS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  );
  assert.equal(
    resolveWindowsPowerShellPath({ WINDIR: 'E:\\Windows' }),
    'E:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  );
  assert.equal(resolveWindowsPowerShellPath({}), 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');

  // 直接子进程 + 渲染/扩展宿主拉起的孙进程后代链（含空命令行中间节点与环路保护）
  const winPs = [
    '0 0 ',
    '3000 100 "C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe"',
    '3050 3000 ',
    '3051 3050 "C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe" --type=extensionHost',
    '4201 3000 "C:\\Windows\\System32\\OpenSSH\\ssh.exe" -N -D 127.0.0.1:10888 dev@example.invalid',
    '4203 3051 "C:\\Windows\\System32\\OpenSSH\\ssh.exe" -N -D 127.0.0.1:10889 grandchild@example.invalid',
    '4202 9999 "C:\\Windows\\System32\\OpenSSH\\ssh.exe" -N -D 10999 other@example.invalid',
    '8001 8002 cycle-a',
    '8002 8001 cycle-b',
  ].join('\r\n');
  assert.deepEqual(parseSshTunnelProcesses(winPs, 3000), [{ pid: 4201, socksPort: 10888 }]);
  assert.deepEqual(parseSshTunnelProcesses(winPs, 3000, { includeDescendants: true }), [
    { pid: 4201, socksPort: 10888 },
    { pid: 4203, socksPort: 10889 },
  ]);

  const dir = await mkdtemp(join(tmpdir(), 'gb-win-sshlog-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const logPath = join(dir, 'main.log');
  await writeFile(
    logPath,
    '2026-11-23 20:00:00.123 [info] [SSH] Connected to dev-box at https://127.0.0.1:54321/\r\n',
    'utf8',
  );
  assert.equal(await matchMainLogRemotePort('54321', 'dev-box', { logPath }), true);
  assert.equal(await matchMainLogRemotePort('54322', 'dev-box', { logPath }), false);
});

test('i18n: Windows 系统语言检测走 Intl 且无需 macOS defaults', () => {
  const detected = detectSystemLocales();
  assert.ok(Array.isArray(detected) && detected.length > 0);
  assert.equal(normalizeLocale('zh-CN'), 'zh-Hans');
  assert.equal(normalizeLocale('zh-Hans-CN'), 'zh-Hans');
  assert.equal(resolveLocale('system', ['zh-CN']), 'zh-Hans');
  assert.equal(resolveLocale('system', ['en-US']), 'en');
});

test('release-integrity: macOS/core sourceDigest 严格排除 windows/，windowsSourceDigest 独立感知变更并忽略 target/', async (t) => {
  assert.equal(includeSourceDigestPath('windows/win-helper/src/main.rs'), false);
  assert.equal(includeSourceDigestPath('windows\\app\\src\\App.tsx'), false);
  assert.equal(includeSourceDigestPath('tools/package-win.mjs'), false);
  assert.equal(includeSourceDigestPath('tools/smoke-test-win-package.mjs'), false);
  assert.equal(includeSourceDigestPath('tools/gravitybox-win.nsi'), false);
  assert.equal(includeSourceDigestPath('tools/dev-win.mjs'), false);
  assert.equal(includeSourceDigestPath('test/windows-platform.test.mjs'), false);
  assert.equal(includeSourceDigestPath('.github/workflows/ci-windows.yml'), false);
  assert.equal(includeSourceDigestPath('.github/workflows/package-windows.yml'), false);
  assert.equal(includeSourceDigestPath('src/main.ts'), true);
  assert.equal(includeWindowsSourceDigestPath('windows/win-helper/src/main.rs'), true);
  assert.equal(includeWindowsSourceDigestPath('windows/win-helper/target/release/gravitybox-win-helper.exe'), false);
  assert.equal(includeWindowsSourceDigestPath('windows/app/node_modules/pkg/index.js'), false);
  assert.equal(includeWindowsSourceDigestPath('src/main.ts'), false);

  const fakeRoot = await mkdtemp(join(tmpdir(), 'gb-release-digest-decouple-'));
  t.after(() => rm(fakeRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  for (const dir of ['src', 'runtime', 'native', 'tools', 'test', 'dict', 'ui-strings', 'assets', 'licenses']) {
    await mkdir(join(fakeRoot, dir), { recursive: true });
    await writeFile(join(fakeRoot, dir, 'placeholder.txt'), `${dir}\n`);
  }
  for (const rootFile of [
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    'README.md',
    'THIRD_PARTY_NOTICES.md',
  ]) {
    await writeFile(join(fakeRoot, rootFile), `${rootFile}\n`);
  }
  await mkdir(join(fakeRoot, 'windows', 'win-helper', 'src'), { recursive: true });
  await mkdir(join(fakeRoot, 'windows', 'win-helper', 'target', 'release'), { recursive: true });
  const winSrcPath = join(fakeRoot, 'windows', 'win-helper', 'src', 'main.rs');
  const winTargetPath = join(fakeRoot, 'windows', 'win-helper', 'target', 'release', 'gravitybox-win-helper.exe');
  await writeFile(winSrcPath, 'fn main() {}\n');
  await writeFile(winTargetPath, 'artifact-v1\n');

  const coreDigest1 = await sourceDigest(fakeRoot);
  const winDigest1 = await windowsSourceDigest(fakeRoot);

  // 修改 windows/**/target/ 构建产物：双端指纹均不得变化
  await writeFile(winTargetPath, 'artifact-v2-changed\n');
  assert.equal(await sourceDigest(fakeRoot), coreDigest1);
  assert.equal(await windowsSourceDigest(fakeRoot), winDigest1);

  // 修改 windows/ 源码：macOS/core sourceDigest 绝对不变，windowsSourceDigest 必须变化
  await writeFile(winSrcPath, 'fn main() { println!("v2"); }\n');
  assert.equal(await sourceDigest(fakeRoot), coreDigest1);
  assert.notEqual(await windowsSourceDigest(fakeRoot), winDigest1);
});

test('win32-helper: verifyPipeServer 原生 SID/PID 鉴权与 resolveClientIpcTarget 自动防抢注', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('仅在 Windows 平台执行 win32-helper 原生鉴权测试');
    return;
  }
  const helperPath = resolveWin32HelperPath();
  if (!helperPath) {
    if (process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true') {
      assert.fail('Windows CI 门禁要求必须构建 gravitybox-win-helper.exe，禁止跳过原生 SID/PID 鉴权测试');
    }
    t.skip('gravitybox-win-helper.exe 尚未构建');
    return;
  }

  const stateDir = await mkdtemp(join(tmpdir(), 'gb-win-pipe-verify-'));
  let srv = null;
  t.after(async () => {
    if (srv) await new Promise((res) => srv.close(() => res()));
    await rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const session = await prepareWindowsIpcForListen(stateDir);
  srv = createServer((sock) => sock.end());
  await new Promise((res, rej) => {
    srv.once('error', rej);
    srv.listen(session.pipeName, res);
  });
  await writeIpcSession(stateDir, session);

  // 1. 真实 Node Named Pipe 服务端：同用户 SID + PID + 精确文件名 / 精确完整路径匹配通过
  const okRes = await verifyPipeServer(session.pipeName, {
    expectedPid: process.pid,
    expectedExe: 'node.exe',
    helperPath,
  });
  assert.equal(okRes.verified, true);
  assert.equal(okRes.sameUserSid, true);
  assert.equal(okRes.serverPid, process.pid);
  assert.equal(okRes.pipeName, session.pipeName);
  assert.equal(okRes.reason, null);
  assert.match(okRes.exePath.toLowerCase(), /node\.exe$/);

  const okFullPathRes = await verifyPipeServer(session.pipeName, {
    expectedPid: process.pid,
    expectedExe: process.execPath,
    helperPath,
  });
  assert.equal(okFullPathRes.verified, true);
  assert.equal(okFullPathRes.reason, null);

  // 1b. 子串匹配（非精确文件名）必须被拒绝，防止目录名/部分名称伪造
  const substrExeRes = await verifyPipeServer(session.pipeName, {
    expectedPid: process.pid,
    expectedExe: 'node',
    helperPath,
  });
  assert.equal(substrExeRes.verified, false);
  assert.equal(substrExeRes.sameUserSid, true);
  assert.equal(substrExeRes.reason, 'exe_mismatch');

  // 2. 错 expectedPid 必须返回 pid_mismatch
  const wrongPidRes = await verifyPipeServer(session.pipeName, {
    expectedPid: process.pid + 1,
    helperPath,
  });
  assert.equal(wrongPidRes.verified, false);
  assert.equal(wrongPidRes.sameUserSid, true);
  assert.equal(wrongPidRes.serverPid, process.pid);
  assert.equal(wrongPidRes.reason, 'pid_mismatch');

  // 3. 错 expectedExe 必须返回 exe_mismatch
  const wrongExeRes = await verifyPipeServer(session.pipeName, {
    expectedPid: process.pid,
    expectedExe: 'definitely-not-this-binary.exe',
    helperPath,
  });
  assert.equal(wrongExeRes.verified, false);
  assert.equal(wrongExeRes.sameUserSid, true);
  assert.equal(wrongExeRes.reason, 'exe_mismatch');

  // 4. 不存在的管道返回 pipe_not_found
  const missingPipe = `\\\\.\\pipe\\gravitybox-${computeWindowsStateHash16(stateDir)}-0000000000000000`;
  const missingRes = await verifyPipeServer(missingPipe, { helperPath });
  assert.equal(missingRes.verified, false);
  assert.equal(missingRes.sameUserSid, false);
  assert.equal(missingRes.serverPid, null);
  assert.equal(missingRes.reason, 'pipe_not_found');

  // 5. 非法管道前缀与路径穿越必须抛出 INVALID_ARGS
  await assert.rejects(
    () => verifyPipeServer('\\\\.\\pipe\\other-unrelated-pipe', { helperPath }),
    (err) => err instanceof Win32HelperError && err.code === 'INVALID_ARGS',
  );

  // 6. resolveClientIpcTarget 默认自动调用 verifyPipeServer：合法会话通过
  const targetOk = await resolveClientIpcTarget(stateDir, { helperPath });
  assert.equal(targetOk?.endpoint, session.pipeName);
  assert.equal(targetOk?.authToken, session.authToken);

  // 7. 模拟抢注/PID 不匹配：ipc-session.json 中 PID 与实际管道服务端不符必须拒绝
  await writeIpcSession(stateDir, { ...session, pid: process.pid + 1 });
  await assert.rejects(() => resolveClientIpcTarget(stateDir, { helperPath }));

  // 8. 过期 session 指向不存在管道时返回 null（交由上层提示服务未运行）
  await writeIpcSession(stateDir, { ...session, pipeName: missingPipe });
  assert.equal(await resolveClientIpcTarget(stateDir, { helperPath }), null);
});

test('win32-helper: appGracefulClose 默认零 TerminateProcess 返回 background_resident，显式 confirmBackgroundExit 才终止隔离无窗口进程', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('仅在 Windows 平台执行 win32-helper 进程关闭测试');
    return;
  }
  const helperPath = resolveWin32HelperPath();
  if (!helperPath) {
    if (process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true') {
      assert.fail('Windows CI 门禁要求必须构建 gravitybox-win-helper.exe，禁止跳过原生关闭行为测试');
    }
    t.skip('gravitybox-win-helper.exe 尚未构建');
    return;
  }

  const dummyDir = await mkdtemp(join(tmpdir(), 'gb-win-close-boundary-'));
  const dummyExe = join(dummyDir, 'Antigravity_headless.exe');
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  await copyFile(join(systemRoot, 'System32', 'PING.EXE'), dummyExe);

  const child = spawn(dummyExe, ['127.0.0.1', '-n', '30'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill();
      } catch {}
      await new Promise((res) => child.once('exit', () => res())).catch(() => {});
    }
    await rm(dummyDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {});
  });

  assert.ok(child.pid && child.pid > 0, '隔离无窗口哑进程必须成功启动');

  // 0. 危险 --prefix（盘符根 / SystemRoot / 相对路径 / 路径穿越 / UNC）及危险 trashMove 路径必须直接拒绝
  for (const badPrefix of [
    'C:\\',
    'C:\\Windows',
    'C:\\Windows\\System32',
    'relative\\app',
    'C:\\Users\\demo\\..\\Windows',
    '\\\\?\\uNc\\server\\share\\app',
  ]) {
    await assert.rejects(
      () => appGracefulClose(badPrefix, { closeTimeoutMs: 500, helperPath }),
      (err) => err instanceof Win32HelperError && err.code === 'INVALID_ARGS',
      `危险 --prefix 必须被拒绝: ${badPrefix}`,
    );
  }
  for (const badTrash of [
    'relative\\file.txt',
    'C:\\Users\\demo\\..\\evil.txt',
    '\\\\?\\uNc\\server\\share\\file.txt',
  ]) {
    await assert.rejects(
      () => trashMove([badTrash], { helperPath }),
      (err) => err instanceof Win32HelperError && err.code === 'INVALID_INPUT',
      `危险 trashMove 输入必须被拒绝: ${badTrash}`,
    );
  }

  // 1. 默认模式严禁强杀：必须返回 closed: false, reason: background_resident，且进程仍存活
  const defaultRes = await appGracefulClose(dummyDir, {
    closeTimeoutMs: 1200,
    graceMs: 200,
    helperPath,
  });
  assert.equal(defaultRes.closed, false);
  assert.equal(defaultRes.reason, 'background_resident');
  assert.ok(defaultRes.remainingPids.includes(child.pid));
  assert.equal(child.exitCode, null, '默认模式下无窗口后台进程绝不可被静默强杀');

  // 2. 显式传入 confirmBackgroundExit: true 后才安全终止隔离哑进程
  const confirmedRes = await appGracefulClose(dummyDir, {
    closeTimeoutMs: 1200,
    graceMs: 200,
    confirmBackgroundExit: true,
    helperPath,
  });
  assert.equal(confirmedRes.closed, true);
  assert.equal(confirmedRes.reason, 'background_terminated');
  assert.deepEqual(confirmedRes.remainingPids, []);
  await new Promise((res) => {
    if (child.exitCode !== null || child.signalCode !== null) return res();
    child.once('exit', () => res());
  });
  assert.ok(child.exitCode !== null || child.signalCode !== null);
});

test('Stage 2 Windows 后端修复回归: 凭据容量裁剪、IPC 缺助手阻断、EXDEV/unlink 重试与进程分类收敛', async (t) => {
  // 1. Windows Credential Manager 2560B 分级裁剪
  const baseToken = {
    access_token: 'short-access-token',
    refresh_token: '1//valid-refresh-token',
    expiry_timestamp: 1900000000,
    expires_in: 3600,
  };
  const largeIdAccount = {
    email: 'trim@example.invalid',
    token: { ...baseToken, id_token: 'i'.repeat(2400) },
  };
  const trimmedIdPayload = encodeKeychainOauthPayload(largeIdAccount, 'raw');
  assert.ok(Buffer.byteLength(trimmedIdPayload, 'utf8') <= 2560);
  const parsedIdTrim = JSON.parse(trimmedIdPayload);
  assert.equal(parsedIdTrim.token.id_token, undefined);
  assert.equal(parsedIdTrim.token.access_token, 'short-access-token');
  assert.equal(parsedIdTrim.token.refresh_token, '1//valid-refresh-token');

  const largeAccessAccount = {
    email: 'trim-access@example.invalid',
    token: { ...baseToken, access_token: 'a'.repeat(2500), id_token: 'i'.repeat(600) },
  };
  const trimmedAccessPayload = encodeKeychainOauthPayload(largeAccessAccount, 'raw');
  assert.ok(Buffer.byteLength(trimmedAccessPayload, 'utf8') <= 2560);
  const parsedAccessTrim = JSON.parse(trimmedAccessPayload);
  assert.equal(parsedAccessTrim.token.access_token, '');
  assert.equal(parsedAccessTrim.token.expiry_timestamp, 0);
  assert.equal(parsedAccessTrim.token.refresh_token, '1//valid-refresh-token');

  const oversizedRefreshAccount = {
    email: 'too-big@example.invalid',
    token: { ...baseToken, refresh_token: 'r'.repeat(2600) },
  };
  assert.throws(() => encodeKeychainOauthPayload(oversizedRefreshAccount, 'raw'), /2560|容量|limit/i);

  // 2. resolveClientIpcTarget 在缺少 win-helper 时必须 fail-closed，验证时透传 expectedExe='node.exe'
  const ipcDir = await mkdtemp(join(tmpdir(), 'gb-win-ipc-failclosed-'));
  t.after(() => rm(ipcDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const sess = await createWindowsIpcSession(ipcDir, process.pid);
  await writeIpcSession(ipcDir, sess);
  await assert.rejects(
    () => resolveClientIpcTarget(ipcDir, { platform: 'win32', resolveHelperPathImpl: () => null }),
    /不匹配|mismatch/i,
  );
  let capturedVerifyOpts = null;
  const okTarget = await resolveClientIpcTarget(ipcDir, {
    platform: 'win32',
    resolveHelperPathImpl: () => 'C:\\GravityBox\\resources\\bin\\gravitybox-win-helper.exe',
    verifyPipeServerImpl: async (pipeName, opts) => {
      capturedVerifyOpts = opts;
      return {
        verified: true,
        pipeName,
        serverPid: sess.pid,
        sameUserSid: true,
        exePath: 'C:\\GravityBox\\resources\\node\\node.exe',
        reason: null,
      };
    },
  });
  assert.equal(okTarget?.endpoint, sess.pipeName);
  assert.equal(capturedVerifyOpts?.expectedPid, sess.pid);
  assert.equal(capturedVerifyOpts?.expectedExe, 'node.exe');

  // 3. atomicRenameWithRetry allowCrossDevice EXDEV 回退与 unlinkWithRetry 重试
  const fsDir = await mkdtemp(join(tmpdir(), 'gb-win-fs-retry-'));
  t.after(() => rm(fsDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const srcFolder = join(fsDir, 'src-folder');
  const dstFolder = join(fsDir, 'dst-folder');
  await mkdir(srcFolder, { recursive: true });
  await writeFile(join(srcFolder, 'data.txt'), 'cross-vol-ok', 'utf8');
  await atomicRenameWithRetry(srcFolder, dstFolder, {
    platform: 'win32',
    allowCrossDevice: true,
    renameFn: () => {
      const err = new Error('cross-device link');
      err.code = 'EXDEV';
      throw err;
    },
  });
  assert.equal(await readFile(join(dstFolder, 'data.txt'), 'utf8'), 'cross-vol-ok');
  await assert.rejects(() => access(srcFolder));

  let unlinkAttempts = 0;
  await unlinkWithRetry('virtual-file.tmp', {
    platform: 'win32',
    baseDelayMs: 5,
    maxRetries: 4,
    unlinkFn: async () => {
      unlinkAttempts += 1;
      if (unlinkAttempts === 1) {
        const err = new Error('busy');
        err.code = 'EBUSY';
        throw err;
      }
      if (unlinkAttempts === 2) {
        const err = new Error('vanished after first try');
        err.code = 'ENOENT';
        throw err;
      }
    },
  });
  assert.equal(unlinkAttempts, 2);

  // 4. hasAntigravityCommand 与 classifyWindowsProcesses：排除 crashpad 与参数误报，区分 detached daemon
  const winApp = 'C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity';
  assert.equal(
    hasAntigravityCommand(
      [
        `"${winApp}\\chrome_crashpad_handler.exe" --type=crashpad-handler`,
        `"C:\\Windows\\System32\\cmd.exe" /c echo "${winApp}\\Antigravity.exe"`,
      ],
      winApp,
    ),
    false,
  );
  assert.equal(hasAntigravityCommand([`${winApp}\\Antigravity.exe --type=gpu-process`], winApp), true);

  const classifiedDetachedOnly = classifyWindowsProcesses(
    [
      {
        pid: 100,
        ppid: 1,
        exePath: `${winApp}\\chrome_crashpad_handler.exe`,
        cmdLine: '--type=crashpad-handler',
      },
      {
        pid: 200,
        ppid: 99999,
        exePath: `${winApp}\\resources\\bin\\language_server.exe`,
        cmdLine: 'language_server.exe --app_data_dir antigravity',
      },
    ],
    winApp,
    ['C:\\Users\\demo\\AppData\\Local\\Programs'],
  );
  assert.equal(classifiedDetachedOnly.uiRunning, false);
  assert.equal(classifiedDetachedOnly.insidersRunning, false);
  assert.deepEqual(classifiedDetachedOnly.detachedDaemonKinds, ['language_server']);
  assert.equal(classifiedDetachedOnly.detachedDaemons.length, 1);
  assert.equal(classifiedDetachedOnly.detachedDaemons[0].pid, 200);

  const classifiedWithUiAndInsiders = classifyWindowsProcesses(
    [
      {
        pid: 300,
        ppid: 1,
        exePath: `${winApp}\\Antigravity.exe`,
        cmdLine: `"${winApp}\\Antigravity.exe"`,
        role: 'ui',
      },
      {
        pid: 301,
        ppid: 300,
        exePath: `${winApp}\\resources\\bin\\language_server.exe`,
        cmdLine: `"${winApp}\\resources\\bin\\language_server.exe"`,
      },
      {
        pid: 400,
        ppid: 1,
        exePath: 'C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity - Insiders\\Antigravity.exe',
        cmdLine: '"C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity - Insiders\\Antigravity.exe"',
      },
    ],
    winApp,
    ['C:\\Users\\demo\\AppData\\Local\\Programs'],
  );
  assert.equal(classifiedWithUiAndInsiders.uiRunning, true);
  assert.equal(classifiedWithUiAndInsiders.insidersRunning, true);
  assert.equal(classifiedWithUiAndInsiders.detachedDaemons.length, 0);

  // 5. hasActiveAntigravitySshTunnel 支持 win-helper processTree 直走（免拉起 PowerShell）
  const sshRes = await hasActiveAntigravitySshTunnel(500, {
    processTreeImpl: async () => [
      {
        pid: 500,
        ppid: 1,
        exeName: 'Antigravity.exe',
        exePath: `${winApp}\\Antigravity.exe`,
        cmdLine: `"${winApp}\\Antigravity.exe"`,
      },
      {
        pid: 501,
        ppid: 500,
        exeName: 'cmd.exe',
        exePath: 'C:\\Windows\\System32\\cmd.exe',
        cmdLine: 'cmd.exe /c remote',
      },
      {
        pid: 502,
        ppid: 501,
        exeName: 'ssh.exe',
        exePath: 'C:\\Windows\\System32\\OpenSSH\\ssh.exe',
        cmdLine: 'ssh.exe -N -D 10808 user@remote-host',
      },
    ],
  });
  assert.equal(sshRes.found, true);
  assert.deepEqual(sshRes.tunnels, [{ pid: 502, socksPort: 10808 }]);

  // 6. NSIS 安装脚本、package-win 元数据、外链白名单与托盘事件契约静态回归门禁
  const [nsiText, pkgWinText, tauriTsText, commandsRsText, trayRsText] = await Promise.all([
    readFile(new URL('../tools/gravitybox-win.nsi', import.meta.url), 'utf8'),
    readFile(new URL('../tools/package-win.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../windows/app/src/lib/tauri.ts', import.meta.url), 'utf8'),
    readFile(new URL('../windows/app/src-tauri/src/commands.rs', import.meta.url), 'utf8'),
    readFile(new URL('../windows/app/src-tauri/src/tray.rs', import.meta.url), 'utf8'),
  ]);

  assert.match(nsiText, /FileOpen \$0 "\$INSTDIR\\\$\{APP_EXE\}" a/, 'NSIS 必须检查主程序文件占用锁');
  assert.match(
    nsiText,
    /FileExists\} "\$INSTDIR\\resources\\core\\dist\\main\.js"/,
    'NSIS 递归删除 resources 前必须核验双哨兵文件',
  );
  assert.match(pkgWinText, /signing:\s*'unsigned'/, 'package-win build-info 必须显式标记 signing 为 unsigned');
  assert.equal(trayRsText.includes('ui-config-changed'), false, 'tray.rs 严禁以动作包覆盖 UiConfig ui-config-changed');

  for (const host of [
    'github.com',
    'gravitybox.zanenx.com',
    'raw.githubusercontent.com',
    'cdn.jsdelivr.net',
    'accounts.google.com',
    'cloud.google.com',
    'platform.claude.com',
    'developers.openai.com',
  ]) {
    assert.ok(tauriTsText.includes(`'${host}'`), `lib/tauri.ts ALLOWED_EXTERNAL_HOSTS 缺少 ${host}`);
    assert.ok(commandsRsText.includes(`"${host}"`), `commands.rs ALLOWED_EXTERNAL_HOSTS 缺少 ${host}`);
  }
});

test('v1.2.2 Windows 细节修复回归: EXDEV rmSync 重试参数、detachedOnly 透传及 user_cancelled/UIPI 分支', async (t) => {
  // 1. Windows 跨盘 EXDEV 回退清理源目录必须携带 maxRetries 与 retryDelay，macOS 不附加该参数
  const winRmCalls = [];
  const exdevDir = await mkdtemp(join(tmpdir(), 'gb-exdev-rm-'));
  t.after(() => rm(exdevDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const winSrc = join(exdevDir, 'win-src');
  const winDst = join(exdevDir, 'win-dst');
  await mkdir(winSrc, { recursive: true });
  await writeFile(join(winSrc, 'a.txt'), 'ok', 'utf8');
  await atomicRenameWithRetry(winSrc, winDst, {
    platform: 'win32',
    allowCrossDevice: true,
    maxRetries: 5,
    baseDelayMs: 30,
    renameFn: () => {
      const err = new Error('cross-device');
      err.code = 'EXDEV';
      throw err;
    },
    rmFn: (targetPath, opts) => {
      winRmCalls.push({ targetPath, opts });
      rmSync(targetPath, opts);
    },
  });
  assert.equal(winRmCalls.length, 1);
  assert.equal(winRmCalls[0].targetPath, winSrc);
  assert.equal(winRmCalls[0].opts.recursive, true);
  assert.equal(winRmCalls[0].opts.force, true);
  assert.ok((winRmCalls[0].opts.maxRetries ?? 0) >= 1, 'win32 EXDEV rmFn 必须设置 maxRetries');
  assert.ok((winRmCalls[0].opts.retryDelay ?? 0) >= 20, 'win32 EXDEV rmFn 必须设置 retryDelay');

  const macRmCalls = [];
  const macSrc = join(exdevDir, 'mac-src');
  const macDst = join(exdevDir, 'mac-dst');
  await mkdir(macSrc, { recursive: true });
  await writeFile(join(macSrc, 'b.txt'), 'ok', 'utf8');
  await atomicRenameWithRetry(macSrc, macDst, {
    platform: 'darwin',
    allowCrossDevice: true,
    renameFn: () => {
      const err = new Error('cross-device');
      err.code = 'EXDEV';
      throw err;
    },
    rmFn: (targetPath, opts) => {
      macRmCalls.push({ targetPath, opts });
      rmSync(targetPath, opts);
    },
  });
  assert.equal(macRmCalls.length, 1);
  assert.equal(macRmCalls[0].opts.maxRetries, undefined);
  assert.equal(macRmCalls[0].opts.retryDelay, undefined);

  // 2. 前端 closeAntigravitySafely 透传 detachedOnly，并通过共享 process-preflight 补全 user_cancelled 与 uipi_access_denied 分支
  const [appCtxText, actionsHookText, accountsPageText, maintModalText, preflightText] = await Promise.all([
    readFile(new URL('../windows/app/src/context/AppContext.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../windows/app/src/context/useAccountAndSystemActions.ts', import.meta.url), 'utf8'),
    readFile(new URL('../windows/app/src/pages/AccountsPage.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../windows/app/src/sheets/MaintenanceModal.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../windows/app/src/lib/process-preflight.ts', import.meta.url), 'utf8'),
  ]);
  const appCtxAll = appCtxText + '\n' + actionsHookText;
  assert.match(
    appCtxAll,
    /preConfirmedBackgroundExit\s*=\s*false/,
    'AppContext closeAntigravitySafely 必须支持 preConfirmedBackgroundExit',
  );
  assert.match(
    appCtxAll,
    /closeAntigravitySafely\(18_000,\s*'switch',\s*detachedOnly\)/,
    'AppContext 切号必须透传 detachedOnly',
  );
  assert.match(
    actionsHookText,
    /classifyCloseAntigravityFailure\([\s\S]{0,160}context:\s*'switch'/,
    'useAccountAndSystemActions 切号必须走 classifyCloseAntigravityFailure',
  );
  assert.match(
    accountsPageText,
    /closeAntigravitySafely\(18_000,\s*'switch',\s*detachedOnly\)/,
    'AccountsPage 撤销必须透传 detachedOnly',
  );
  assert.match(
    accountsPageText,
    /classifyCloseAntigravityFailure\([\s\S]{0,160}context:\s*'rollback'/,
    'AccountsPage 撤销必须走 classifyCloseAntigravityFailure',
  );
  assert.equal(
    (maintModalText.match(/closeAntigravitySafely\(15_000,\s*'maintenance',\s*detachedOnly\)/g) ?? []).length,
    2,
    'MaintenanceModal 清理与还原均必须透传 detachedOnly',
  );
  assert.match(
    maintModalText,
    /classifyCloseAntigravityFailure\([\s\S]{0,160}context:\s*'clean'/,
    'MaintenanceModal 清理必须走 classifyCloseAntigravityFailure',
  );
  assert.match(
    maintModalText,
    /classifyCloseAntigravityFailure\([\s\S]{0,160}context:\s*'restore'/,
    'MaintenanceModal 还原必须走 classifyCloseAntigravityFailure',
  );
  assert.match(preflightText, /reason\s*===\s*'user_cancelled'/, 'process-preflight 必须处理 user_cancelled');
  assert.match(preflightText, /reason\s*===\s*'uipi_access_denied'/, 'process-preflight 必须处理 uipi_access_denied');
  assert.doesNotMatch(
    preflightText,
    /await\s+getAntigravityRunning\(\)\s*(?!\.catch)/,
    'process-preflight 调用 getAntigravityRunning 必须兜底 catch 防止未捕获拒绝',
  );

  // 3. AddAccountModal 内联错误与状态文案必须经过 maskEmailsInText 脱敏
  const addModalText =
    (await readFile(new URL('../windows/app/src/sheets/AddAccountModal.tsx', import.meta.url), 'utf8')) +
    '\n' +
    (await readFile(
      new URL('../windows/app/src/sheets/add-account/AddAccountOAuthAndExport.tsx', import.meta.url),
      'utf8',
    ));
  assert.match(
    addModalText,
    /maskEmailsInText\(\s*errorMsg\s*\|\|\s*statusMsg|maskText\(\s*errorMsg\s*\|\|\s*statusMsg\s*\)/,
    'AddAccountModal 内联报错与状态栏必须脱敏',
  );
  if (/maskText\(\s*errorMsg\s*\|\|\s*statusMsg\s*\)/.test(addModalText)) {
    // 1.3.0：统一走 AppContext.maskText，其必须委托 maskEmailsInText 并随隐私开关实时生效
    assert.match(addModalText, /\bmaskText\b[^}]*\}\s*=\s*useApp\(\)/, 'AddAccountModal maskText 必须来自 useApp()');
    assert.match(
      appCtxText,
      /const maskText = useCallback\([\s\S]{0,200}?maskEmailsInText\([\s\S]{0,120}?config\.privacyMaskAccounts/,
      'AppContext.maskText 必须委托 maskEmailsInText 并绑定 privacyMaskAccounts',
    );
  }
});

test('B-03: detectActivePbConversationWrite 在低 CPU 与 Windows 场景下通过 .pb 活跃窗口与体积增长识别流式写入', async (t) => {
  const { detectActivePbConversationWrite } = await import('../dist/main.js');
  const dir = await mkdtemp(join(tmpdir(), 'gb-pb-probe-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const convDir = join(dir, 'antigravity', 'conversations');
  await mkdir(convDir, { recursive: true });
  const stalePb = join(convDir, 'stale.pb');
  await writeFile(stalePb, 'old-data');
  const tenSecAgo = new Date(Date.now() - 10_000);
  await utimes(stalePb, tenSecAgo, tenSecAgo);
  assert.equal(await detectActivePbConversationWrite(dir, { lsAlive: true, maxLsCpu: 0, sampleDelayMs: 25 }), false);

  const growthPb = join(convDir, 'growing.pb');
  await writeFile(growthPb, 'seed');
  const twoSecAgo = new Date(Date.now() - 2_200);
  await utimes(growthPb, twoSecAgo, twoSecAgo);
  assert.equal(await detectActivePbConversationWrite(dir, { lsAlive: true, maxLsCpu: 0, sampleDelayMs: 30 }), false);

  // 重置为 2.2s 前并在 200ms 复测窗口内追加写入：应触发体积增长命中
  await utimes(growthPb, twoSecAgo, twoSecAgo);
  const [detectedGrowth] = await Promise.all([
    detectActivePbConversationWrite(dir, { lsAlive: true, maxLsCpu: 0, sampleDelayMs: 200 }),
    new Promise((r) => setTimeout(r, 40)).then(() => writeFile(growthPb, 'seed-appended-delta')),
  ]);
  assert.equal(detectedGrowth, true);
  assert.equal(await detectActivePbConversationWrite(dir, { lsAlive: false, maxLsCpu: 90, sampleDelayMs: 25 }), false);
});

test('B-05: atomicRenameWithRetry EXDEV 跨盘兜底支持源清理重试与 destCommitted 标记', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-exdev-retry-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const src1 = join(dir, 'src-1.txt');
  const dest1 = join(dir, 'dest-1.txt');
  await writeFile(src1, 'payload-1');
  let rmCalls1 = 0;
  await atomicRenameWithRetry(src1, dest1, {
    allowCrossDevice: true,
    platform: 'win32',
    baseDelayMs: 5,
    maxRetries: 3,
    renameFn: (from, to) => {
      if (from === src1 && to === dest1) {
        const err = new Error('cross-device link');
        err.code = 'EXDEV';
        throw err;
      }
      rmSync(from, { force: true }); // unused branch
    },
    rmFn: (target, opts) => {
      if (target === src1 && rmCalls1++ === 0) {
        const err = new Error('resource busy');
        err.code = 'EBUSY';
        throw err;
      }
      rmSync(target, opts);
    },
  });
  assert.equal(rmCalls1, 2);
  assert.equal(await readFile(dest1, 'utf8'), 'payload-1');
  await assert.rejects(access(src1));

  // 使用真实同盘 Staging 测一次完整 EXDEV -> rm(src) 持久化失败带 destCommitted 标记
  const src2 = join(dir, 'src-2.txt');
  const dest2 = join(dir, 'dest-2.txt');
  await writeFile(src2, 'payload-2');
  const { renameSync } = await import('node:fs');
  await assert.rejects(
    () =>
      atomicRenameWithRetry(src2, dest2, {
        allowCrossDevice: true,
        platform: 'win32',
        baseDelayMs: 5,
        maxRetries: 1,
        renameFn: (from, to) => {
          if (from === src2 && to === dest2) {
            const err = new Error('cross-device link');
            err.code = 'EXDEV';
            throw err;
          }
          renameSync(from, to);
        },
        rmFn: (target, opts) => {
          if (target === src2) {
            const err = new Error('source locked');
            err.code = 'EPERM';
            throw err;
          }
          rmSync(target, opts);
        },
      }),
    (err) => err?.code === 'EPERM' && err?.destCommitted === true,
  );
  assert.equal(await readFile(dest2, 'utf8'), 'payload-2');
});

test('Windows 批次修复回归 (W-01..W-05前半 & B-10前半): 会话隔离、词典自动同步、托盘防误隐藏、外链白名单与 ARM64 NSIS', async () => {
  const [
    processRs,
    networkRs,
    configRs,
    trayRs,
    commandsRs,
    _typesTs,
    tauriTs,
    uiConfigDefaultsTs,
    appCtxTsx,
    trayWindowTsx,
    settingsTsx,
    nsiScript,
    catalogJson,
    pricingJson,
  ] = await Promise.all([
    readFile(new URL('../windows/win-helper/src/process/inspect.rs', import.meta.url), 'utf8'),
    readFile(new URL('../windows/win-helper/src/network.rs', import.meta.url), 'utf8'),
    readFile(new URL('../windows/app/src-tauri/src/config.rs', import.meta.url), 'utf8'),
    readFile(new URL('../windows/app/src-tauri/src/tray.rs', import.meta.url), 'utf8'),
    readFile(new URL('../windows/app/src-tauri/src/commands.rs', import.meta.url), 'utf8'),
    readFile(new URL('../windows/app/src/lib/types-core.ts', import.meta.url), 'utf8'),
    readFile(new URL('../windows/app/src/lib/tauri.ts', import.meta.url), 'utf8'),
    readFile(new URL('../windows/app/src/lib/ui-config-defaults.ts', import.meta.url), 'utf8'),
    readFile(new URL('../windows/app/src/context/AppContext.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../windows/app/src/windows/TrayWindow.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../windows/app/src/pages/SettingsPage.tsx', import.meta.url), 'utf8').then(
      async (a) =>
        a +
        '\n' +
        (await readFile(
          new URL('../windows/app/src/pages/settings/SettingsEnhancementsAndSync.tsx', import.meta.url),
          'utf8',
        )),
    ),
    readFile(new URL('../tools/gravitybox-win.nsi', import.meta.url), 'utf8'),
    readFile(new URL('../assets/model-catalog.json', import.meta.url), 'utf8'),
    readFile(new URL('../assets/pricing-feed.json', import.meta.url), 'utf8'),
  ]);

  // W-01: 多用户会话识别与跨会话 ERROR_ACCESS_DENIED 跳过、同会话/未知会话 fail-closed
  assert.match(processRs, /NtQuerySystemInformation/);
  assert.match(processRs, /SYSTEM_PROCESS_INFORMATION/);
  assert.match(processRs, /fn snapshot_process_sessions\(/);
  assert.match(processRs, /fn is_other_session\(/);
  assert.match(processRs, /fn should_fail_on_access_denied_for_session\(/);
  assert.match(processRs, /if other_session \{\s*continue;\s*\}/);
  assert.match(processRs, /process_has_same_user_sid\(handle\.as_raw\(\), sid_ptr\)/);

  // W-02: 已彻底下线第三方汉化与词典热同步，确认共享 UiConfig 默认值防漂移且旧字段已移除
  assert.doesNotMatch(configRs, /pub auto_dictionary_sync_enabled/);
  assert.doesNotMatch(commandsRs, /dictionary_sync_set|dictionary_sync_check|dictionary_sync_clear/);
  assert.match(uiConfigDefaultsTs, /navigationVersion: NAVIGATION_VERSION,/);
  assert.match(tauriTs, /createDefaultUiConfig\(/);
  assert.match(appCtxTsx, /createDefaultUiConfig\(/);
  for (const retired of [
    'dictionary_sync_status',
    'dictionary_sync_set',
    'dictionary_sync_check',
    'dictionary_sync_clear',
    'settings.dictionary_sync.title',
  ]) {
    assert.equal(settingsTsx.includes(retired), false, `SettingsPage.tsx 不应再保留已下线的词典同步引用: ${retired}`);
  }

  // W-03: Tray 交互确认弹窗与切换期间禁止失焦自动隐藏，debug-port-missing 启动不再先隐藏托盘
  assert.match(trayRs, /pub fn ensure_tray_visible_and_focused\(/);
  assert.match(commandsRs, /ensure_visible:\s*Option<bool>/);
  assert.match(commandsRs, /ensure_tray_visible_and_focused\(&app\)/);
  assert.match(tauriTs, /setTrayAutohideSuppressed\(\s*suppressed: boolean,\s*ensureVisible = false/);
  assert.match(appCtxTsx, /if \(windowRole === 'tray'\) \{\s*await setTrayAutohideSuppressed\(true, true\)/);
  assert.match(trayWindowTsx, /confirmDialog \|\| switchingAccount \|\| relaunching/);
  assert.match(
    trayWindowTsx,
    /if \(status\.mode !== 'debug-port-missing' && !needsProxyRelaunch\) \{\s*void hideTrayWindow\(\);/,
  );

  // W-04: 模型目录与远端定价表中的所有 https:// sourceUrl 主机名必须双端白名单放行
  const hosts = new Set(['aistudio.google.com']);
  for (const raw of [catalogJson, pricingJson]) {
    for (const match of raw.matchAll(/"sourceUrl"\s*:\s*"(https:\/\/[^"]+)"/g)) {
      hosts.add(new URL(match[1]).hostname.toLowerCase());
    }
  }
  const commandsWhitelistBlock = commandsRs.match(/const ALLOWED_EXTERNAL_HOSTS:[^=]*=\s*&\[([\s\S]*?)\];/)?.[1] ?? '';
  const tauriWhitelistBlock = tauriTs.match(/const ALLOWED_EXTERNAL_HOSTS = new Set\(\[([\s\S]*?)\]\);/)?.[1] ?? '';
  for (const host of hosts) {
    assert.ok(commandsWhitelistBlock.includes(`"${host}"`), `commands.rs 白名单缺少主机: ${host}`);
    assert.ok(tauriWhitelistBlock.includes(`'${host}'`), `tauri.ts 白名单缺少主机: ${host}`);
  }

  // W-05 (前半): ls_inspect 默认过滤兼容 language_server.exe 与 language_server_windows_<arch>.exe
  assert.match(networkRs, /fn is_default_language_server_exe_name\(/);
  assert.match(networkRs, /language_server_windows_/);
  assert.match(networkRs, /!is_default_language_server_exe_name\(&entry\.exe_name\)/);
  assert.match(networkRs, /None => is_default_language_server_exe_name\(&path_file_name_lower\(&exe_path\)\)/);

  // B-10 (前半): NSIS 安装包 .onInit 兼容 Windows 11 ARM64
  assert.match(
    nsiScript,
    /Function \.onInit[\s\S]*?\$\{RunningX64\}[\s\S]*?!ifdef IsNativeARM64[\s\S]*?\$\{IsNativeARM64\}[\s\S]*?FunctionEnd/,
  );

  // SID-05 / WIN-04: 中文安装组件描述与英文对齐，不含已退役「词典资产」
  assert.match(nsiScript, /LangString DESC_SecCore \$\{LANG_SIMPCHINESE\} "[^"]*"/);
  assert.doesNotMatch(nsiScript, /LangString DESC_SecCore \$\{LANG_SIMPCHINESE\} "[^"]*词典/);

  // WIN-03: 静默升级 3 处早期失败分支（暂存解压/核心校验、清旧备份、首次重命名 resources）均写回执并拉回旧版
  const stageToRenameSection = nsiScript.slice(
    nsiScript.indexOf('CreateDirectory "$GB_STAGE_DIR"'),
    nsiScript.indexOf('Rename "$INSTDIR\\${APP_EXE}" "$INSTDIR\\.gb-upgrade-backup\\${APP_EXE}"'),
  );
  assert.ok(stageToRenameSection.length > 0, '未能定位 NSIS 暂存与首次重命名区段');
  const abortBlocks = stageToRenameSection.split(/\bAbort\b/).slice(0, -1);
  assert.equal(abortBlocks.length, 4, '应覆盖暂存解压、核心校验、清旧备份、首次重命名 resources 共 4 处 Abort 分支');
  for (const [idx, block] of abortBlocks.entries()) {
    assert.match(
      block,
      /!insertmacro WriteSilentUpdateResult "(?:rolled_back|locked)"/,
      `NSIS 早期失败分支 #${idx + 1} 缺少 WriteSilentUpdateResult`,
    );
    assert.match(
      block,
      /!insertmacro RelaunchAppIfAutoLaunch/,
      `NSIS 早期失败分支 #${idx + 1} 缺少 RelaunchAppIfAutoLaunch`,
    );
  }
});

test('smoke-test-win-package: 便携包布局、build-info 校验、Helper 解析、NSIS 参数防引号/空格及日志检出', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-win-smoke-unit-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  // XPLAT-03: 严禁用 REQUIRED_WIN_PORTABLE_FILES 自身造桩造成同义反复；从真实 package-win.mjs 打包复制清单独立推导
  const packageWinSrc = await readFile(new URL('../tools/package-win.mjs', import.meta.url), 'utf8');
  assert.equal(
    REQUIRED_WIN_PORTABLE_FILES.some((rel) => /(?:^|\/)(?:dict|ui-strings)\//.test(rel)),
    false,
    'REQUIRED_WIN_PORTABLE_FILES 不得包含已退役的 dict/ 或 ui-strings/ 路径',
  );
  assert.deepEqual([...REQUIRED_WIN_PORTABLE_FILES], [...WIN_PACKAGED_CORE_FILES]);

  const derivedPackagedFiles = [];
  if (/copyFile\(\s*winDesktopBin,\s*join\(appDir,\s*'GravityBox\.exe'\)\s*\)/.test(packageWinSrc)) {
    derivedPackagedFiles.push('GravityBox.exe');
  }
  if (/copyFile\(\s*join\(root,\s*'LICENSE'\),\s*join\(appDir,\s*'LICENSE'\)\s*\)/.test(packageWinSrc)) {
    derivedPackagedFiles.push('LICENSE');
  }
  if (
    /copyFile\(\s*join\(root,\s*'THIRD_PARTY_NOTICES\.md'\),\s*join\(appDir,\s*'THIRD_PARTY_NOTICES\.md'\)\s*\)/.test(
      packageWinSrc,
    )
  ) {
    derivedPackagedFiles.push('THIRD_PARTY_NOTICES.md');
  }
  if (/copyFile\(\s*winHelperBin,\s*join\(resourcesDir,\s*'gravitybox-win-helper\.exe'\)\s*\)/.test(packageWinSrc)) {
    derivedPackagedFiles.push('resources/gravitybox-win-helper.exe');
  }
  if (/copyFile\(\s*process\.execPath,\s*join\(resourcesDir,\s*'runtime',\s*'node\.exe'\)\s*\)/.test(packageWinSrc)) {
    derivedPackagedFiles.push('resources/runtime/node.exe');
  }
  if (
    /copyFile\(\s*join\(root,\s*'licenses',\s*'NODE-LICENSE'\),\s*join\(resourcesDir,\s*'runtime',\s*'LICENSE'\)\s*\)/.test(
      packageWinSrc,
    )
  ) {
    derivedPackagedFiles.push('resources/runtime/LICENSE');
  }
  if (/for\s*\(const name of await listCompiledScripts\(root\)\)/.test(packageWinSrc)) {
    derivedPackagedFiles.push('resources/core/dist/main.js');
  }
  if (/writeFile\(\s*join\(resourcesDir,\s*'core',\s*'package\.json'\)/.test(packageWinSrc)) {
    derivedPackagedFiles.push('resources/core/package.json');
  }
  if (
    /copyFile\(\s*join\(root,\s*'assets',\s*'model-catalog\.json'\),\s*join\(resourcesDir,\s*'model-catalog\.json'\)\s*\)/.test(
      packageWinSrc,
    )
  ) {
    derivedPackagedFiles.push('resources/model-catalog.json');
  }
  if (/cp\(\s*join\(root,\s*'assets',\s*'i18n'\),\s*join\(resourcesDir,\s*'i18n'\)/.test(packageWinSrc)) {
    derivedPackagedFiles.push('resources/i18n/zh-Hans.json', 'resources/i18n/en.json');
  }
  if (/writeFile\(\s*join\(resourcesDir,\s*'build-info\.json'\)/.test(packageWinSrc)) {
    derivedPackagedFiles.push('resources/build-info.json');
  }
  assert.deepEqual(
    [...derivedPackagedFiles].sort(),
    [...REQUIRED_WIN_PORTABLE_FILES].sort(),
    'REQUIRED_WIN_PORTABLE_FILES 必须与 package-win.mjs 实际复制/写入的核心文件集合完全一致',
  );

  const missingLayout = validateWinPortableLayout(dir);
  assert.equal(missingLayout.ok, false);
  assert.equal(missingLayout.missing.length, REQUIRED_WIN_PORTABLE_FILES.length);

  for (const rel of derivedPackagedFiles) {
    const target = join(dir, ...rel.split('/'));
    await mkdir(join(target, '..'), { recursive: true });
    await writeFile(target, 'fixture\n', 'utf8');
  }
  assert.deepEqual(validateWinPortableLayout(dir), { ok: true, missing: [] });

  const digestA = 'a'.repeat(64);
  const digestB = 'b'.repeat(64);
  const hashDesktop = '1'.repeat(64);
  const hashHelper = '2'.repeat(64);
  const hashNode = '3'.repeat(64);
  const validInfo = {
    version: '1.3.0',
    platform: 'win32',
    arch: 'x64',
    verified: true,
    sourceDigest: digestA,
    windowsSourceDigest: digestB,
    desktopBinarySha256: hashDesktop,
    winHelperSha256: hashHelper,
    nodeSha256: hashNode,
  };
  assert.deepEqual(
    validateWinBuildInfo(validInfo, {
      expectedVersion: '1.3.0',
      actualHashes: {
        desktopBinarySha256: hashDesktop,
        winHelperSha256: hashHelper,
        nodeSha256: hashNode,
      },
    }),
    { ok: true, errors: [] },
  );
  const staleCheck = validateWinBuildInfo(
    { ...validInfo, verified: false, desktopBinarySha256: '4'.repeat(64) },
    {
      expectedVersion: '1.3.1',
      actualHashes: { desktopBinarySha256: hashDesktop, winHelperSha256: hashHelper, nodeSha256: hashNode },
    },
  );
  assert.equal(staleCheck.ok, false);
  assert.ok(staleCheck.errors.length >= 3);

  assert.deepEqual(parseHelperJsonLine('\n{"ok":true,"processes":[1,2]}\nignored\n'), { ok: true, processes: [1, 2] });
  assert.throws(() => parseHelperJsonLine('   '), /未返回/);
  assert.throws(() => parseHelperJsonLine('not-json'), /解析失败/);

  assert.deepEqual(buildNsisSilentInstallArgs('C:\\Temp\\gb-smoke\\inst'), ['/S', '/D=C:\\Temp\\gb-smoke\\inst']);
  assert.deepEqual(buildNsisSilentUninstallArgs('C:\\Temp\\gb-smoke\\inst'), ['/S', '_?=C:\\Temp\\gb-smoke\\inst']);
  for (const badPath of ['', 'relative\\dir', 'C:\\Program Files\\GravityBox', 'C:\\Temp\\bad path\\inst']) {
    assert.throws(() => buildNsisSilentInstallArgs(badPath), /不含空白字符/);
    assert.throws(() => buildNsisSilentUninstallArgs(badPath), /不含空白字符/);
  }

  const hits = detectFatalBackendLogLines(
    'info: boot ok\nError [ERR_MODULE_NOT_FOUND]: missing x\nSyntaxError: bad\ninfo: done\n',
  );
  assert.deepEqual(hits, ['Error [ERR_MODULE_NOT_FOUND]: missing x', 'SyntaxError: bad']);

  const md = renderWinSmokeSummaryMarkdown({
    ok: true,
    version: '1.3.0',
    includeInstaller: true,
    steps: [{ name: 'Named Pipe | IPC', ok: true, durationMs: 421, detail: 'ok | verified' }],
  });
  assert.match(md, /Windows 打包产物实运行冒烟测试 \(v1\.3\.0\)/);
  assert.match(md, /Named Pipe \\\| IPC/);

  const goodIpc = validateWinSmokeIpcReplies({
    accountList: { ok: true, accounts: [] },
    usageToday: { ok: true, summary: { totalTokens: 0 } },
    usageCustom: { ok: true, customRange: { startDate: '2026-11-01', endDate: '2026-11-07', dayCount: 7 } },
    proxyGet: { ok: true, proxy: { mode: 'off' } },
    maintenanceScan: { ok: true, entries: [], buckets: {} },
    apiPricingGet: { ok: true, prices: { 'gemini-3.1-pro': { input: 1.25 } } },
  });
  assert.deepEqual(goodIpc, { ok: true, errors: [] });

  const dynamicIpc = validateWinSmokeIpcReplies(
    {
      accountList: { ok: true, accounts: [] },
      usageToday: { ok: true, summary: { totalTokens: 0 } },
      usageCustom: { ok: true, customRange: { startDate: '2026-11-24', endDate: '2026-11-30', dayCount: 7 } },
      proxyGet: { ok: true, proxy: { mode: 'off' } },
      maintenanceScan: { ok: true, entries: [], buckets: {} },
      apiPricingGet: { ok: true, prices: { 'gemini-3.1-pro': { input: 1.25 } } },
    },
    { expectedCustomRange: { startDate: '2026-11-24', endDate: '2026-11-30', dayCount: 7 } },
  );
  assert.deepEqual(dynamicIpc, { ok: true, errors: [] });

  const badIpc = validateWinSmokeIpcReplies({
    accountList: { ok: false },
    usageToday: { ok: true },
    usageCustom: { ok: true, customRange: { startDate: '2026-11-01', endDate: '2026-11-02', dayCount: 2 } },
    proxyGet: { ok: true },
    maintenanceScan: { ok: true },
    apiPricingGet: { ok: true, prices: {} },
  });
  assert.equal(badIpc.ok, false);
  assert.equal(badIpc.errors.length, 6);

  const winSmokeSrc = await readFile(new URL('../tools/smoke-test-win-package.mjs', import.meta.url), 'utf8');
  assert.equal(
    winSmokeSrc.includes("child.once('close'"),
    true,
    'runHelperWithStdin 必须监听 close 事件确保 stdout/stderr 刷新完毕',
  );
  assert.equal(winSmokeSrc.includes("child.stdin?.on('error'"), true, 'runHelperWithStdin 必须忽略 stdin EPIPE 错误');
  assert.equal(
    winSmokeSrc.includes('formatLocalIsoDayOffset(-6)'),
    true,
    'usage_summary 自定义区间必须动态计算最近 7 天',
  );
  assert.equal(
    winSmokeSrc.includes('resolveWinPortableAppDir(portableDir)'),
    true,
    'ZIP 解压后必须解析顶层 GravityBox/ 目录',
  );
  assert.equal(winSmokeSrc.includes('state-stop-check'), true, 'stop 清理验证必须独立于 Tauri Watchdog 避免复活竞态');

  // 验证真实 ZIP 顶层 GravityBox/ 子目录结构（tools/package-win.mjs includeBaseDirectory = true）
  const nestedExtractDir = await mkdtemp(join(tmpdir(), 'gb-win-smoke-nested-'));
  t.after(() => rm(nestedExtractDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  assert.throws(() => resolveWinPortableAppDir(nestedExtractDir), /GravityBox\.exe/);
  for (const rel of derivedPackagedFiles) {
    const target = join(nestedExtractDir, 'GravityBox', ...rel.split('/'));
    await mkdir(join(target, '..'), { recursive: true });
    await writeFile(target, 'fixture\n', 'utf8');
  }
  const resolvedNested = resolveWinPortableAppDir(nestedExtractDir);
  assert.equal(resolvedNested, join(nestedExtractDir, 'GravityBox'));
  assert.deepEqual(validateWinPortableLayout(nestedExtractDir), { ok: true, missing: [] });
  assert.deepEqual(validateWinPortableLayout(resolvedNested), { ok: true, missing: [] });

  // 验证 Rust 回收站父目录重解析点/ADS 守卫与 Windows 6 档配额刷新白名单
  const trashRs = await readFile(new URL('../windows/win-helper/src/trash.rs', import.meta.url), 'utf8');
  assert.match(trashRs, /norm\[2\.\.\]\.contains\(':'\)/, 'trash.rs 必须拦截盘符后 NTFS ADS 冒号');
  assert.match(trashRs, /ancestor_cursor\.rfind\('\\\\'\)/, 'trash.rs 必须逐级校验中间父目录重解析点');
  const configRs = await readFile(new URL('../windows/app/src-tauri/src/config.rs', import.meta.url), 'utf8');
  assert.match(
    configRs,
    /!matches!\(cfg\.quota_refresh_minutes,\s*0\s*\|\s*5\s*\|\s*10\s*\|\s*15\s*\|\s*30\s*\|\s*60\)/,
    'config.rs 必须对 quota_refresh_minutes 实施 6 档白名单归一',
  );
  const appContextTsx =
    (await readFile(new URL('../windows/app/src/context/AppContext.tsx', import.meta.url), 'utf8')) +
    '\n' +
    (await readFile(new URL('../windows/app/src/context/useAppLifecycle.ts', import.meta.url), 'utf8'));
  assert.match(
    appContextTsx,
    /allowedIntervals\s*=\s*\[5,\s*10,\s*15,\s*30,\s*60\]/,
    'AppContext 定时刷新必须校验 6 档白名单',
  );
});

test('windows/app smoke-ui: i18n 漏译检出、跨平台浏览器解析、Mock 桥接、设置页分组及资源清理回归', async () => {
  assert.deepEqual(detectUnresolvedI18nKeys('总览 已连接 81.2 tok/s'), []);
  assert.deepEqual(
    detectUnresolvedI18nKeys('页面出现未解析键 usage.model_view.by_effort 与 settings.dict_sync.title'),
    ['usage.model_view.by_effort', 'settings.dict_sync.title'],
  );

  assert.equal(
    resolveSmokeBrowserBin({
      env: { CHROME_BIN: 'C:\\Custom\\chrome.exe' },
      platform: 'win32',
      exists: (p) => p === 'C:\\Custom\\chrome.exe',
    }),
    'C:\\Custom\\chrome.exe',
  );
  assert.equal(
    resolveSmokeBrowserBin({
      env: { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
      platform: 'win32',
      exists: (p) => p.endsWith('msedge.exe') && p.includes('Program Files (x86)'),
    }),
    join('C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  );

  const mockScript = buildTauriMockInitScript({ version: '1.3.0' });
  assert.match(mockScript, /window.__TAURI_INTERNALS__/);
  assert.match(mockScript, /alice@example.test/);
  assert.match(mockScript, /scaleUsageEntries/);

  const pricingModalSrc = await readFile(
    new URL('../windows/app/src/sheets/PricingSyncModal.tsx', import.meta.url),
    'utf8',
  );
  assert.equal(
    pricingModalSrc.includes("toFixed(4).replace(/\\.?0+$/, '')"),
    true,
    'fmtRate 必须去除小数点与尾零，避免整数费率渲染成 $10.',
  );

  const settingsPageSrc =
    (await readFile(new URL('../windows/app/src/pages/SettingsPage.tsx', import.meta.url), 'utf8')) +
    '\n' +
    (await readFile(
      new URL('../windows/app/src/pages/settings/SettingsEnhancementsAndSync.tsx', import.meta.url),
      'utf8',
    ));
  assert.equal(
    settingsPageSrc.includes("t('settings.section.general')"),
    true,
    'Windows 设置页第一分组标题必须与 macOS 同步为 settings.section.general',
  );
  assert.equal(
    settingsPageSrc.includes("t('settings.section.system_storage')"),
    false,
    'Windows 设置页不应再使用旧的 settings.section.system_storage 标题',
  );
  assert.equal(
    settingsPageSrc.includes("t('settings.section.refresh_sync')"),
    true,
    'Windows 设置页第三分组标题必须与 macOS 同步为 settings.section.refresh_sync',
  );
  assert.equal(
    settingsPageSrc.includes("t('settings.section.quota_pricing')"),
    false,
    'Windows 设置页不应再使用旧的 settings.section.quota_pricing 标题',
  );
  const generalSecIdx = settingsPageSrc.indexOf("t('settings.section.general')");
  const enhanceSecIdx = settingsPageSrc.indexOf("t('settings.section.enhance')");
  const refreshSecIdx = settingsPageSrc.indexOf("t('settings.section.refresh_sync')");
  const langIdx = settingsPageSrc.indexOf("t('settings.language.title')");
  const storageIdx = settingsPageSrc.indexOf("t('settings.storage.title')");
  const hudIdx = settingsPageSrc.indexOf("t('settings.hud.title')");
  assert.ok(
    generalSecIdx > 0 && enhanceSecIdx > generalSecIdx && refreshSecIdx > enhanceSecIdx,
    'Windows 设置页必须按 通用 -> Antigravity 增强 -> 刷新与同步 排序',
  );
  assert.ok(
    langIdx > generalSecIdx && storageIdx > langIdx && storageIdx < enhanceSecIdx,
    '显示语言与存储与维护必须位于「通用」分组内且存储与维护在末尾',
  );
  assert.ok(hudIdx > enhanceSecIdx && hudIdx < refreshSecIdx, '对话状态栏必须位于「Antigravity 增强」分组内');
  const pricingSyncIdx = settingsPageSrc.indexOf("t('settings.pricing_sync.title')");
  const sshIdx = settingsPageSrc.indexOf('SSH Remote Environments & Sync');
  assert.ok(
    pricingSyncIdx > refreshSecIdx && sshIdx > pricingSyncIdx,
    '自动更新价格基准必须位于「刷新与同步」分组内且在 SSH 同步之前',
  );

  const smokeUiSrc = await readFile(new URL('../windows/app/scripts/smoke-ui.mjs', import.meta.url), 'utf8');
  assert.equal(
    smokeUiSrc.includes("browserCdp.send('Browser.close')"),
    true,
    'smoke-ui 清理阶段必须先发 CDP Browser.close',
  );
  assert.equal(
    smokeUiSrc.includes("'taskkill.exe'"),
    true,
    'smoke-ui 清理阶段必须在 Windows 下以 taskkill.exe /T /F 兜底终止子进程树',
  );
});

test('Windows 便捷安装脚本与 Scoop manifest 契约及 macOS sourceDigest 隔离', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-win-install-scoop-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  // 1. 隔离红线：新增 Windows 安装/Scoop 工具不得计入 macOS sourceDigest
  for (const rel of [
    'tools/install-win.ps1',
    'tools/scoop/gravitybox.json.tmpl',
    'tools/scoop/README.md',
    'tools/update-scoop-manifest.mjs',
    '.github/workflows/sync-scoop-bucket.yml',
  ]) {
    assert.equal(includeSourceDigestPath(rel), false, `${rel} 必须排除在 macOS sourceDigest 之外`);
  }

  // 2. PowerShell 安全安装脚本必须强制 TLS 1.2、官方来源校验、SHA-256 校验、失败删包与 SmartScreen 提醒
  const ps1 = await readFile(new URL('../tools/install-win.ps1', import.meta.url), 'utf8');
  assert.match(ps1, /SecurityProtocolType\]::Tls12/);
  assert.match(ps1, /https:\/\/github\.com\/\$repo\/releases\/download\//);
  assert.match(ps1, /Get-FileHash\s+-Path\s+\$exePath\s+-Algorithm\s+SHA256/);
  assert.match(ps1, /Remove-Item\s+-Path\s+\$exePath\s+-Force/);
  assert.match(ps1, /SmartScreen/);

  // 2b. Scoop 自动同步正式工作流与 Windows CSV 模块契约校验
  const scoopSyncWorkflow = await readFile(
    new URL('../.github/workflows/sync-scoop-bucket.yml', import.meta.url),
    'utf8',
  );
  assert.match(scoopSyncWorkflow, /SCOOP_BUCKET_TOKEN/);
  assert.match(scoopSyncWorkflow, /update-scoop-manifest\.mjs/);
  const winCsvSrc = await readFile(new URL('../windows/app/src/lib/csv.ts', import.meta.url), 'utf8');
  assert.match(winCsvSrc, /UTF8_BOM = '\\uFEFF'/);
  assert.match(winCsvSrc, /FORMULA_PREFIX_RE/);

  // 3. Scoop manifest 渲染与 sidecar 校验
  const repoRoot = fileURLToPath(new URL('../', import.meta.url));
  const templatePath = join(repoRoot, DEFAULT_SCOOP_TEMPLATE_REL);
  const template = await readFile(templatePath, 'utf8');
  const zipHash = 'c'.repeat(64);
  const rendered = renderScoopManifest({ template, version: '1.3.0', sha256: zipHash });
  const parsed = JSON.parse(rendered);
  assert.equal(parsed.version, '1.3.0');
  assert.equal(parsed.extract_dir, 'GravityBox');
  assert.equal(parsed.architecture['64bit'].hash, zipHash);
  assert.equal(
    parsed.architecture['64bit'].url,
    'https://github.com/Enzoo404/gravitybox/releases/download/v1.3.0/GravityBox-1.3.0-win-x64.zip',
  );

  await writeFile(join(dir, 'package.json'), JSON.stringify({ version: '1.3.0' }));
  await mkdir(join(dir, '成品'), { recursive: true });
  const sidecarPath = join(dir, '成品', 'GravityBox-1.3.0-win-x64.zip.sha256');
  const outPath = join(dir, 'out', 'gravitybox.json');
  await writeFile(sidecarPath, `${zipHash}  GravityBox-1.3.0-win-x64.zip\n`);

  const written = await updateScoopManifest({ projectRoot: dir, templatePath, outPath, sidecarPath });
  assert.equal(written.changed, true);
  assert.equal(written.sha256, zipHash);
  const verified = await updateScoopManifest({ projectRoot: dir, templatePath, outPath, sidecarPath, check: true });
  assert.equal(verified.changed, false);
});

test('10-01: NSIS 升级脚本保留残留备份、严格核验三处回滚错误并搬运顶层许可文件', async () => {
  const nsiText = await readFile(new URL('../tools/gravitybox-win.nsi', import.meta.url), 'utf8');

  // 1. 安装入口段（SecCore 到展开 stage 前）只清理当次 PID 暂存目录 $GB_STAGE_DIR，严禁无条件删除 .gb-upgrade-backup
  const entrySlice =
    nsiText.match(/Section "\$\(SEC_CoreTitle\)" SecCore([\s\S]*?)File \/r "\$\{STAGE_DIR\}\\\*"/)?.[1] ?? '';
  assert.ok(entrySlice.length > 0, '必须匹配到 SecCore 安装入口段');
  assert.equal(entrySlice.includes('RMDir /r "$GB_STAGE_DIR"'), true, '入口段必须清理当次 PID 临时 $GB_STAGE_DIR 目录');
  assert.equal(
    entrySlice.includes('RMDir /r "$INSTDIR\\.gb-upgrade-backup"'),
    false,
    '入口段严禁无条件删除上次中断遗留的 .gb-upgrade-backup 备份',
  );
  // 存在残留备份而目标残缺时保留旧备份（OldBackupPreserved / $R3）
  assert.match(
    nsiText,
    /\$\{If\} \$\{FileExists\} "\$INSTDIR\\\.gb-upgrade-backup\\\$\{APP_EXE\}"[\s\S]*?\$\{OrIf\} \$\{FileExists\} "\$INSTDIR\\\.gb-upgrade-backup\\resources\\\*\.?\*"[\s\S]*?StrCpy \$R3 "1"/,
    '目标目录残缺且存在残留备份时必须保留 .gb-upgrade-backup 并标记 $R3',
  );

  // 2. 失败恢复标记宏与双语告警文案必须明确写入 recovery-required.txt 且提示保留 .gb-upgrade-backup
  assert.match(
    nsiText,
    /!macro WriteBackupRecoveryMarker[\s\S]*?FileOpen \$0 "\$INSTDIR\\\.gb-upgrade-backup\\recovery-required\.txt" w[\s\S]*?!macroend/,
    '必须定义 WriteBackupRecoveryMarker 宏写入 recovery-required.txt',
  );
  assert.match(nsiText, /LangString ERR_UpgradeRollbackFailed \$\{LANG_ENGLISH\} "[^"]*\.gb-upgrade-backup[^"]*"/);
  assert.match(nsiText, /LangString ERR_UpgradeRollbackFailed \$\{LANG_SIMPCHINESE\} "[^"]*\.gb-upgrade-backup[^"]*"/);

  // 3. 三处回滚分支均须检查 ClearErrors + ${If} ${Errors}，仅 0 错误且旧主程序就位时删除备份，失败路径保留备份并写 recovery-required
  const rollbackBlocks = [
    nsiText.match(/; Rollback branch 1:[\s\S]*?StrCpy \$R2 "1"/)?.[0] ?? '',
    nsiText.match(/; Rollback branch 2:[\s\S]*?Rename "\$GB_STAGE_DIR\\\$\{APP_EXE\}"/)?.[0] ?? '',
    nsiText.match(/; Rollback branch 3:[\s\S]*?; Move top-level license files/)?.[0] ?? '',
  ];
  rollbackBlocks.forEach((block, idx) => {
    const label = `Rollback branch ${idx + 1}`;
    assert.ok(block.length > 0, `缺少 ${label}`);
    assert.match(
      block,
      /ClearErrors[\s\S]*?Rename "\$INSTDIR\\\.gb-upgrade-backup\\[\s\S]*?\$\{If\} \$\{Errors\}/,
      `${label} 必须在回滚 Rename 前后使用 ClearErrors 与 \${If} \${Errors} 核验`,
    );
    assert.match(
      block,
      /\$\{If\} \$R4 == "0"[\s\S]*?\$\{AndIf\} \$\{FileExists\} "\$INSTDIR\\\$\{APP_EXE\}"[\s\S]*?RMDir \/r "\$INSTDIR\\\.gb-upgrade-backup"[\s\S]*?\$\{Else\}[\s\S]*?!insertmacro WriteBackupRecoveryMarker[\s\S]*?Abort "\$\(ERR_UpgradeRollbackFailed\)"/,
      `${label} 仅可在 0 错误且旧主程序已恢复时清理备份，失败路径必须保留 .gb-upgrade-backup 并写 recovery-required`,
    );
    const elseBranch =
      block.match(
        /Abort "\$\(ERR_UpgradeRolledBack\)"[\s\S]*?\$\{Else\}([\s\S]*?)Abort "\$\(ERR_UpgradeRollbackFailed\)"/,
      )?.[1] ?? '';
    assert.ok(
      elseBranch.includes('!insertmacro WriteBackupRecoveryMarker'),
      `${label} 失败分支必须调用 WriteBackupRecoveryMarker`,
    );
    assert.equal(
      elseBranch.includes('RMDir /r "$INSTDIR\\.gb-upgrade-backup"'),
      false,
      `${label} 失败分支严禁删除 .gb-upgrade-backup`,
    );
  });

  // 切入新版 ${APP_EXE} 失败分支（branch 3）在 RMDir /r "$INSTDIR\resources" 后必须先检查残留目录再决定是否回滚 Rename
  assert.match(
    rollbackBlocks[2],
    /RMDir \/r "\$INSTDIR\\resources"[\s\S]*?\$\{If\} \$\{FileExists\} "\$INSTDIR\\resources\\\*\.?\*"[\s\S]*?StrCpy \$R4 "1"/,
    'Rollback branch 3 清理新 resources 后必须校验目录是否仍残留再执行回滚',
  );

  // 4. 新版提交成功段必须覆盖搬运 LICENSE 与 THIRD_PARTY_NOTICES.md（与卸载段和 package-win.mjs 闭环）
  const commitSlice = nsiText.match(/; Move top-level license files([\s\S]*?)WriteUninstaller/)?.[1] ?? '';
  assert.ok(commitSlice.length > 0, '缺少新版提交后顶层许可文件搬运段');
  assert.match(
    commitSlice,
    /\$\{If\} \$\{FileExists\} "\$GB_STAGE_DIR\\LICENSE"[\s\S]*?Delete "\$INSTDIR\\LICENSE"[\s\S]*?Rename "\$GB_STAGE_DIR\\LICENSE" "\$INSTDIR\\LICENSE"/,
    '新版提交段必须覆盖搬运 LICENSE',
  );
  assert.match(
    commitSlice,
    /\$\{If\} \$\{FileExists\} "\$GB_STAGE_DIR\\THIRD_PARTY_NOTICES\.md"[\s\S]*?Delete "\$INSTDIR\\THIRD_PARTY_NOTICES\.md"[\s\S]*?Rename "\$GB_STAGE_DIR\\THIRD_PARTY_NOTICES\.md" "\$INSTDIR\\THIRD_PARTY_NOTICES\.md"/,
    '新版提交段必须覆盖搬运 THIRD_PARTY_NOTICES.md',
  );
  const licenseIdx = commitSlice.indexOf('Rename "$GB_STAGE_DIR\\LICENSE"');
  const noticesIdx = commitSlice.indexOf('Rename "$GB_STAGE_DIR\\THIRD_PARTY_NOTICES.md"');
  const stageCleanIdx = commitSlice.indexOf('RMDir /r "$GB_STAGE_DIR"');
  const afterUninstallerSlice = nsiText.slice(nsiText.indexOf('WriteUninstaller "$INSTDIR\\Uninstall.exe"'));
  const backupDeferredIdx = afterUninstallerSlice.indexOf('pending-commit.json');
  assert.ok(
    licenseIdx > 0 && noticesIdx > licenseIdx && stageCleanIdx > noticesIdx && backupDeferredIdx > 0,
    '顶层许可文件必须在清理 $GB_STAGE_DIR 之前搬运完成，且静默更新备份清理延后到新版本启动握手后执行',
  );
});

test('Win-P2 静态契约：tauri.conf.json minWidth 为 880、NSIS 首次备份失败弹出 ERR_AppRunning、stale 倒计时前缀置顶', async () => {
  const tauriConf = JSON.parse(
    await readFile(new URL('../windows/app/src-tauri/tauri.conf.json', import.meta.url), 'utf8'),
  );
  const mainWin = tauriConf.app?.windows?.find((w) => w.label === 'main');
  assert.equal(mainWin?.minWidth, 880);
  assert.equal(mainWin?.minHeight, 580);

  const nsiText = await readFile(new URL('../tools/gravitybox-win.nsi', import.meta.url), 'utf8');
  assert.match(
    nsiText,
    /Rename "\$INSTDIR\\resources" "\$INSTDIR\\\.gb-upgrade-backup\\resources"[\s\S]*?MessageBox MB_OK\|MB_ICONSTOP "\$\(ERR_AppRunning\)" \/SD IDOK\s+Abort/,
  );

  const quotaSrc =
    (await readFile(new URL('../windows/app/src/lib/quota.ts', import.meta.url), 'utf8')) +
    '\n' +
    (await readFile(new URL('../windows/app/src/lib/quota-contract.ts', import.meta.url), 'utf8'));
  assert.match(quotaSrc, /return countdown \? `\$\{staleWord\} · \$\{countdown\}` : staleWord;/);
});

test('H-05/H-06/H-07/H-15: Helper 非法列表抛 HELPER_INVALID_RESPONSE、Windows 进程参数防误伤、IPC 读故障不误删及 cliOption 缺值报错', async (t) => {
  const { cliOption } = await import('../dist/ipc/utils.js');
  const { chmod } = await import('node:fs/promises');

  // H-15: cliOption 缺值或紧跟下一个 flag 必须报错，不再静默返回 undefined
  assert.equal(cliOption(['--state-dir', '/tmp/gb'], '--state-dir'), '/tmp/gb');
  assert.equal(cliOption(['--other', '1'], '--state-dir', '/fallback'), '/fallback');
  assert.throws(
    () => cliOption(['--state-dir'], '--state-dir', '/fallback'),
    /Missing value for CLI option --state-dir/,
  );
  assert.throws(() => cliOption(['--command'], '--command'), /Missing value for CLI option --command/);
  assert.throws(
    () => cliOption(['--command', '--state-dir', '/tmp/gb'], '--command'),
    /Missing value for CLI option --command/,
  );

  // H-06: Windows classifyWindowsProcesses 普通主进程命令行含 chrome_crashpad_handler 不被误判
  const winApp = 'C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity';
  const winClassified = classifyWindowsProcesses(
    [
      {
        pid: 901,
        ppid: 1,
        exePath: `${winApp}\\Antigravity.exe`,
        cmdLine: `"${winApp}\\Antigravity.exe" C:\\workspace\\chrome_crashpad_handler.rs`,
      },
    ],
    winApp,
    ['C:\\Users\\demo\\AppData\\Local\\Programs'],
  );
  assert.equal(winClassified.uiRunning, true);

  // H-05: 模拟 helper 返回 { ok: true } 但缺少 processes/owners 数组，必须抛出 HELPER_INVALID_RESPONSE
  if (process.platform !== 'win32') {
    const fakeDir = await mkdtemp(join(tmpdir(), 'gb-fake-helper-'));
    t.after(() => rm(fakeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const fakeHelper = join(fakeDir, 'fake-helper.sh');
    await writeFile(fakeHelper, '#!/bin/sh\necho \'{"ok":true}\'\n', 'utf8');
    await chmod(fakeHelper, 0o755);

    const { appProcesses, lsInspect, portOwner, processTree } = await import('../dist/platform/win32-helper.js');
    await assert.rejects(
      () => appProcesses([], { helperPath: fakeHelper }),
      (err) => err instanceof Win32HelperError && err.code === 'HELPER_INVALID_RESPONSE',
    );
    await assert.rejects(
      () => processTree({ helperPath: fakeHelper }),
      (err) => err instanceof Win32HelperError && err.code === 'HELPER_INVALID_RESPONSE',
    );
    await assert.rejects(
      () => lsInspect({ helperPath: fakeHelper }),
      (err) => err instanceof Win32HelperError && err.code === 'HELPER_INVALID_RESPONSE',
    );
    await assert.rejects(
      () => portOwner(8080, { helperPath: fakeHelper }),
      (err) => err instanceof Win32HelperError && err.code === 'HELPER_INVALID_RESPONSE',
    );
  }

  // H-07: readIpcSession 遇到非 ENOENT 读取失败必须抛错，cleanupIpcSession(expectedPid) 遇到读故障不得删除会话文件
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
    const ipcDir = await mkdtemp(join(tmpdir(), 'gb-ipc-h07-'));
    t.after(async () => {
      await chmod(ipcSessionPath(ipcDir), 0o600).catch(() => {});
      await rm(ipcDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });
    const sess = createWindowsIpcSession(ipcDir, process.pid + 100);
    await writeIpcSession(ipcDir, sess);
    const sessPath = ipcSessionPath(ipcDir);
    await chmod(sessPath, 0o000);
    await assert.rejects(
      () => readIpcSession(ipcDir),
      (err) => err && (err.code === 'EACCES' || err.code === 'EPERM'),
    );
    await cleanupIpcSession(ipcDir, process.pid);
    await chmod(sessPath, 0o600);
    const stillPresent = await readIpcSession(ipcDir);
    assert.equal(stillPresent?.pid, process.pid + 100, '读取失败时 cleanupIpcSession 不得误删其他实例的会话文件');
  }
});

test('B06-01: Windows backendRequest 将 ok:false 转为 BackendRequestError，且写操作不误报成功', async () => {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const tauriSrc = await readFile(join(repoRoot, 'windows/app/src/lib/tauri.ts'), 'utf8');
  const backendResponseSrc = await readFile(join(repoRoot, 'windows/app/src/lib/backend-response.ts'), 'utf8');
  assert.match(tauriSrc, /export\s*\{[^}]*\bBackendRequestError\b[^}]*\}/);
  assert.match(tauriSrc, /export async function backendRequestRaw/);
  assert.match(tauriSrc, /return unwrapBackendResponse<T>\(res\)/);
  assert.match(backendResponseSrc, /export class BackendRequestError extends Error/);
  assert.match(backendResponseSrc, /if \(!res \|\| typeof res !== 'object' \|\| Array\.isArray\(res\)\)/);
  assert.match(backendResponseSrc, /if \(rec\.ok !== true\)/);
  assert.match(
    backendResponseSrc,
    /throw new BackendRequestError\(message,\s*\{[\s\S]*?\berrorCode\b[\s\S]*?\bpayload:\s*rec\b[\s\S]*?\}\)/,
  );

  const addModalSrc = await readFile(join(repoRoot, 'windows/app/src/sheets/AddAccountModal.tsx'), 'utf8');
  assert.match(addModalSrc, /await backendRequest\(\{\s*command:\s*'account_save_current'\s*\}\)/);
  assert.match(addModalSrc, /command:\s*'account_export_backup'/);
  assert.match(addModalSrc, /if \(res\.ok === false \|\| \(typeof res\.count === 'number' && res\.count <= 0\)\)/);

  const appCtxSrc = (
    await Promise.all([
      readFile(join(repoRoot, 'windows/app/src/context/AppContext.tsx'), 'utf8'),
      readFile(join(repoRoot, 'windows/app/src/context/useReleaseUpdater.ts'), 'utf8'),
      readFile(join(repoRoot, 'windows/app/src/context/useAccountAndSystemActions.ts'), 'utf8'),
    ])
  ).join('\n');
  assert.match(appCtxSrc, /await backendRequestRaw<ReleaseUpdateCheckReply>\(\{\s*command:\s*'release_update_check'/);
  assert.match(appCtxSrc, /await backendRequest<\{\s*message\?: string\s*\}>\(\{\s*command:\s*'account_switch'/);
});

test('B06-03: Windows 共用异步任务轮询器严格区分 succeeded / partial / interrupted / missing', async () => {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const source = await readFile(join(repoRoot, 'windows/app/src/lib/task-polling.ts'), 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = await import(`data:text/javascript;base64,${Buffer.from(transpiled, 'utf8').toString('base64')}`);
  const { pollBackendTaskUntilDone } = mod;
  const messages = {
    incomplete: 'incomplete',
    partialFallback: 'partial',
    interruptedFallback: 'interrupted',
    missing: 'missing',
    timeout: 'timeout',
  };
  const noopSleep = async () => {};

  const interrupted = await pollBackendTaskUntilDone({
    taskId: 't-int',
    fetchTaskList: async () => ({ tasks: [{ id: 't-int', state: 'interrupted', message: 'restarted' }] }),
    isActive: () => true,
    timeoutMs: 5000,
    messages,
    sleep: noopSleep,
  });
  assert.equal(interrupted.status, 'failed');
  assert.equal(interrupted.state, 'interrupted');

  const partial = await pollBackendTaskUntilDone({
    taskId: 't-part',
    fetchTaskList: async () => ({ tasks: [{ id: 't-part', state: 'partial', message: '1 failed' }] }),
    isActive: () => true,
    timeoutMs: 5000,
    messages,
    sleep: noopSleep,
  });
  assert.equal(partial.status, 'partial');
  assert.equal(partial.message, '1 failed');

  let missingPolls = 0;
  const missing = await pollBackendTaskUntilDone({
    taskId: 't-miss',
    fetchTaskList: async () => {
      missingPolls += 1;
      return { tasks: [] };
    },
    isActive: () => true,
    timeoutMs: 5000,
    maxMissingPolls: 3,
    messages,
    sleep: noopSleep,
  });
  assert.equal(missing.status, 'missing');
  assert.equal(missingPolls, 3);

  let delayedPolls = 0;
  const delayedSuccess = await pollBackendTaskUntilDone({
    taskId: 't-ok',
    fetchTaskList: async () => {
      delayedPolls += 1;
      if (delayedPolls < 2) return { tasks: [] };
      return { tasks: [{ id: 't-ok', state: 'succeeded', message: 'done' }] };
    },
    isActive: () => true,
    timeoutMs: 5000,
    maxMissingPolls: 3,
    messages,
    sleep: noopSleep,
  });
  assert.equal(delayedSuccess.status, 'succeeded');
  assert.equal(delayedSuccess.message, 'done');
});

test('B06-04: Windows AddAccountModal OAuth 轮询按代次与 sessionId 隔离，旧请求无法终止新会话', async () => {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const src = await readFile(join(repoRoot, 'windows/app/src/sheets/AddAccountModal.tsx'), 'utf8');
  assert.match(src, /const oauthGenerationRef = useRef\(0\)/);
  assert.match(src, /const activeOauthSessionIdRef = useRef<string \| null>\(null\)/);
  assert.match(src, /const stopPolling = \(expectedTimerId\?: number\)/);
  assert.match(src, /const gen = \+\+oauthGenerationRef\.current/);
  assert.match(src, /oauthGenerationRef\.current === gen &&\s*activeOauthSessionIdRef\.current === id/);
  assert.match(src, /stopPolling\(timerId\)/);
});

test('B06-05: 双端隐私开关写盘失败时开启立即保护并告警、关闭不撤销现有保护', async () => {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const swiftSrc = await readFile(join(repoRoot, 'native/Assistant.swift'), 'utf8');
  assert.match(swiftSrc, /try configuration\.save\(\)/);
  assert.match(swiftSrc, /accounts\.privacy\.save_failed_disable/);
  assert.match(swiftSrc, /accounts\.privacy\.save_failed_enabled/);
  assert.match(swiftSrc, /"command": "privacy_mask_set"/);

  const winCtxSrc =
    (await readFile(join(repoRoot, 'windows/app/src/context/AppContext.tsx'), 'utf8')) +
    '\n' +
    (await readFile(join(repoRoot, 'windows/app/src/context/useAppLifecycle.ts'), 'utf8'));
  assert.match(winCtxSrc, /accounts\.privacy\.save_failed_disable/);
  assert.match(winCtxSrc, /accounts\.privacy\.save_failed_enabled/);
  assert.match(winCtxSrc, /broadcastPrivacyMask\(true\)/);
  assert.match(winCtxSrc, /ui-privacy-mask-session/);

  const rustCmdSrc = await readFile(join(repoRoot, 'windows/app/src-tauri/src/commands.rs'), 'utf8');
  assert.match(rustCmdSrc, /pub fn broadcast_privacy_mask\(/);
});

test('A5-01: Windows 导航 5→6 迁移覆盖 1.3.2 首次升级、二次启动与 1.4.0 预览版配置', async () => {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const navSrc = await readFile(join(repoRoot, 'windows/app/src/lib/navigation.ts'), 'utf8');
  const stripped = navSrc
    .replace(/import type[^;]+;\n?/g, '')
    .replace(/export interface[\s\S]*?\n\}\n/g, '')
    .replace(/: readonly PageKey\[\]/g, '')
    .replace(/as readonly string\[\]/g, '')
    .replace(/: PageKey\b/g, '')
    .replace(/: unknown\b/g, '')
    .replace(/: number\b/g, '')
    .replace(/: Record<number, number>/g, '')
    .replace(/: MigratedNavigationState/g, '')
    .replace(/value is PageKey/g, 'boolean')
    .replace(/:\s*boolean/g, '')
    .replace(/cfg:\s*Pick<UiConfig,[^>]+>/g, 'cfg')
    .replace(/\[rawLastPage\]!/g, '[rawLastPage]')
    .replace(/legacyMap\[rawLastPage\]!/g, 'legacyMap[rawLastPage]')
    .replace(/export const /g, 'const ')
    .replace(/export function /g, 'function ');
  const mod = runInNewContext(`${stripped}\n({ resolveMigratedNavigation, NAVIGATION_VERSION });`, {});

  const runNav = (cfg) => ({ ...mod.resolveMigratedNavigation(cfg) });

  assert.deepEqual(runNav({ lastPage: 0 }), {
    page: 'overview',
    lastPage: 0,
    lastPageKey: 'overview',
    navigationVersion: 6,
    migrated: true,
  });
  assert.deepEqual(runNav({ lastPage: 2 }), {
    page: 'usage',
    lastPage: 2,
    lastPageKey: 'usage',
    navigationVersion: 6,
    migrated: true,
  });
  assert.deepEqual(runNav({ lastPage: 3 }), {
    page: 'settings',
    lastPage: 4,
    lastPageKey: 'settings',
    navigationVersion: 6,
    migrated: true,
  });
  assert.deepEqual(runNav({ lastPage: 4 }), {
    page: 'about',
    lastPage: 5,
    lastPageKey: 'about',
    navigationVersion: 6,
    migrated: true,
  });

  assert.deepEqual(runNav({ lastPage: 3, lastPageKey: 'insights', navigationVersion: 6 }), {
    page: 'insights',
    lastPage: 3,
    lastPageKey: 'insights',
    navigationVersion: 6,
    migrated: false,
  });
  assert.deepEqual(runNav({ lastPage: 4, lastPageKey: 'settings', navigationVersion: 6 }), {
    page: 'settings',
    lastPage: 4,
    lastPageKey: 'settings',
    navigationVersion: 6,
    migrated: false,
  });

  assert.deepEqual(runNav({ lastPage: 5 }), {
    page: 'about',
    lastPage: 5,
    lastPageKey: 'about',
    navigationVersion: 6,
    migrated: true,
  });

  const configRs =
    (await readFile(join(repoRoot, 'windows/app/src-tauri/src/config.rs'), 'utf8')) +
    '\n' +
    (await readFile(join(repoRoot, 'windows/app/src-tauri/src/config/tests.rs'), 'utf8'));
  assert.match(configRs, /const CURRENT_NAVIGATION_VERSION: u32 = 6;/);
  assert.match(configRs, /fn migrate_navigation\(cfg: &mut UiConfig\)/);
  assert.match(configRs, /fn migrates_legacy_five_page_navigation_to_six_pages_once\(/);
});

test('U1: Windows Tauri Rust 生产源码零未本地化硬编码中文且接入 i18n 模块', async () => {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const rustRoot = join(repoRoot, 'windows/app/src-tauri/src');
  const walk = async (dir) => {
    const entries = await readdir(dir, { withFileTypes: true });
    const out = [];
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(...(await walk(full)));
      } else if (entry.name.endsWith('.rs') && entry.name !== 'tests.rs' && entry.name !== 'i18n.rs') {
        out.push(full);
      }
    }
    return out;
  };

  const files = await walk(rustRoot);
  assert.ok(files.length >= 14, '应扫描到全部 Windows Tauri Rust 生产模块');
  const leaks = [];
  for (const file of files) {
    const raw = await readFile(file, 'utf8');
    const prod = raw.split('#[cfg(test)]')[0];
    const lines = prod.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const code = lines[i].replace(/\/\/.*$/, '');
      if (!/[\u4e00-\u9fff]/.test(code)) continue;
      const ctx = lines.slice(Math.max(0, i - 4), Math.min(lines.length, i + 4)).join(' ');
      if (!/(crate::i18n::|is_english)/.test(ctx)) {
        leaks.push(`${file.slice(repoRoot.length + 1)}:${i + 1}: ${code.trim()}`);
      }
    }
  }
  assert.deepEqual(leaks, [], `发现未本地化的 Rust 中文文案:\n${leaks.join('\n')}`);
});

{
  const createHash = zWinCreateHash, resolve = zWinResolve;
test('P0-03: smoke-test-win-package.mjs 的 validateIpcSessionRecord 可正常校验会话并无 ReferenceError', async () => {
  const { validateIpcSessionRecord } = await import('../tools/smoke-test-win-package.mjs');
  const stateDir = resolve(tmpdir(), 'gb-win-smoke-state');
  const hash16 = createHash('sha256').update(stateDir.toLowerCase(), 'utf8').digest('hex').slice(0, 16);
  const valid = validateIpcSessionRecord(
    {
      schema: 1,
      pipeName: `\\\\.\\pipe\\gravitybox-${hash16}-0123456789abcdef`,
      authToken: 'a'.repeat(64),
      pid: 4242,
    },
    stateDir,
  );
  assert.ok(valid);
  assert.equal(valid.pid, 4242);
  assert.equal(
    validateIpcSessionRecord(
      {
        schema: 1,
        pipeName: `\\\\.\\pipe\\gravitybox-${hash16}-0123456789abcdef`,
        authToken: 'not-a-hex-token',
        pid: 4242,
      },
      stateDir,
    ),
    null,
  );
});
}

{
  const stat = v131WinStat;
async function loadWindowsContract(name, dependency) {
  const ts = (await import('typescript')).default;
  const src = await readFile(new URL('../windows/app/src/lib/' + name + '.ts', import.meta.url), 'utf8');
  const js = ts.transpileModule(dependency ? src.replace("'./csv'", JSON.stringify(dependency)) : src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');
}

test('P1-2 & P2-2: Windows 流式导出（100,001 条/短页/空页/总数变化/取消/写入失败）与缓存乱序防覆盖', async () => {
  // 通过 TypeScript 转译验证真实 Windows 模块逻辑
  const winExportModPath = join(process.cwd(), 'windows/app/src/lib/usage-log-export.ts');
  const winCacheModPath = join(process.cwd(), 'windows/app/src/lib/usage-cache-state.ts');
  const st1 = await stat(winExportModPath);
  const st2 = await stat(winCacheModPath);
  assert.ok(st1.isFile() && st2.isFile());

  // 使用仓库内自带的 typescript (tsc transpileModule) 在内存中加载真实 TS 模块运行断言
  const ts = (await import('typescript')).default;
  const loadTsModule = async (absPath, replacements = {}) => {
    let src = await readFile(absPath, 'utf8');
    for (const [from, to] of Object.entries(replacements)) {
      src = src.replaceAll(from, to);
    }
    const out = ts.transpileModule(src, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText;
    return import(`data:text/javascript;base64,${Buffer.from(out, 'utf8').toString('base64')}`);
  };

  const csvSrc = await readFile(join(process.cwd(), 'windows/app/src/lib/csv.ts'), 'utf8');
  const csvJs = ts.transpileModule(csvSrc, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const csvDataUrl = `data:text/javascript;base64,${Buffer.from(csvJs, 'utf8').toString('base64')}`;
  const { exportUsageEventsStream } = await loadTsModule(winExportModPath, {
    "'./csv'": `'${csvDataUrl}'`,
  });
  const { UsageCacheCoordinator } = await loadTsModule(winCacheModPath);

  const makeMockStream = ({ failOnWriteAt = -1 } = {}) => {
    const chunks = [];
    let writeCalls = 0;
    let committed = false;
    let aborted = false;
    return {
      sink: {
        open: async () => 'sid-1',
        write: async (_sid, chunk) => {
          writeCalls++;
          if (failOnWriteAt > 0 && writeCalls === failOnWriteAt) {
            throw new Error('disk full');
          }
          chunks.push(chunk);
        },
        commit: async () => { committed = true; },
        abort: async () => { aborted = true; },
      },
      state: () => ({ committed, aborted, text: chunks.join('') }),
    };
  };

  const messages = {
    snapshotChanged: 'SNAPSHOT_CHANGED',
    incomplete: (loaded, total) => `INCOMPLETE:${loaded}/${total}`,
    cancelled: 'CANCELLED',
  };

  // 1) 100,001 条 CSV 与 JSON 均完整导出，不再在 100,000 静默截断
  for (const format of ['csv', 'json']) {
    const total = 100_001;
    const mock = makeMockStream();
    const res = await exportUsageEventsStream({
      format,
      targetPath: `/tmp/out.${format}`,
      period: 'all',
      environmentId: 'all',
      accountId: 'all',
      query: '',
      initialSnapshotId: 'snap-100k',
      defaultScope: 'All',
      fetchPage: async (payload) => {
        const offset = Number(payload.offset ?? 0);
        const limit = Number(payload.limit ?? 500);
        const count = Math.max(0, Math.min(limit, total - offset));
        const rows = Array.from({ length: count }, (_, i) => ({
          timestamp_seconds: 1750000000 - (offset + i),
          model: 'gemini-4-neon',
          input_tokens: 10,
          output_tokens: 5,
          cached_tokens: 0,
          total_tokens: 15,
          estimated_usd: 0.0001,
          priced: true,
        }));
        const nextOffset = offset + count;
        return {
          snapshot_id: 'snap-100k',
          generated_at: 1750000000,
          period: 'all',
          scope: 'All',
          total,
          rows,
          next_cursor: nextOffset < total ? `cur-${nextOffset}` : null,
          has_more: nextOffset < total,
        };
      },
      stream: mock.sink,
      messages,
    });
    const st = mock.state();
    assert.equal(res.count, total, `${format} 必须完整导出 100,001 条`);
    assert.equal(st.committed, true);
    assert.equal(st.aborted, false);
    if (format === 'csv') {
      const lineCount = st.text.trimEnd().split('\r\n').length - 1;
      assert.equal(lineCount, total);
    } else {
      const parsed = JSON.parse(st.text);
      assert.equal(parsed.total, total);
      assert.equal(parsed.rows.length, total);
    }
  }

  // 2) 中途短页必须中止并 abort，绝不 commit 残缺文件
  {
    const mock = makeMockStream();
    await assert.rejects(
      () => exportUsageEventsStream({
        format: 'csv',
        targetPath: '/tmp/short.csv',
        period: 'all',
        environmentId: 'all',
        accountId: 'all',
        query: '',
        initialSnapshotId: 'snap-s',
        defaultScope: 'All',
        fetchPage: async (payload) => ({
          snapshot_id: 'snap-s',
          generated_at: 1750000000,
          total: 1200,
          rows: Number(payload.offset) === 0
            ? Array.from({ length: 500 }, () => ({ model: 'm', total_tokens: 1 }))
            : Array.from({ length: 100 }, () => ({ model: 'm', total_tokens: 1 })), // 短页！
        }),
        stream: mock.sink,
        messages,
      }),
      /INCOMPLETE:600\/1200/
    );
    assert.equal(mock.state().committed, false);
    assert.equal(mock.state().aborted, true);
  }

  // 3) 提前空页、总数变化、取消、写入失败均必须中止并清理临时文件
  {
    const mockEmpty = makeMockStream();
    await assert.rejects(
      () => exportUsageEventsStream({
        format: 'json',
        targetPath: '/tmp/empty.json',
        period: 'all',
        environmentId: 'all',
        accountId: 'all',
        query: '',
        initialSnapshotId: 'snap-e',
        defaultScope: 'All',
        fetchPage: async (payload) => ({
          snapshot_id: 'snap-e',
          generated_at: 1750000000,
          total: 1000,
          rows: Number(payload.offset) === 0 ? Array.from({ length: 500 }, () => ({ model: 'm', total_tokens: 1 })) : [],
        }),
        stream: mockEmpty.sink,
        messages,
      }),
      /INCOMPLETE:500\/1000/
    );
    assert.equal(mockEmpty.state().aborted, true);

    const mockDrift = makeMockStream();
    await assert.rejects(
      () => exportUsageEventsStream({
        format: 'csv',
        targetPath: '/tmp/drift.csv',
        period: 'all',
        environmentId: 'all',
        accountId: 'all',
        query: '',
        initialSnapshotId: 'snap-d',
        defaultScope: 'All',
        fetchPage: async (payload) => ({
          snapshot_id: 'snap-d',
          generated_at: 1750000000,
          total: Number(payload.offset) === 0 ? 1000 : 1005,
          rows: Array.from({ length: 500 }, () => ({ model: 'm', total_tokens: 1 })),
        }),
        stream: mockDrift.sink,
        messages,
      }),
      /SNAPSHOT_CHANGED/
    );
    assert.equal(mockDrift.state().aborted, true);

    const ac = new AbortController();
    const mockCancel = makeMockStream();
    await assert.rejects(
      () => exportUsageEventsStream({
        format: 'csv',
        targetPath: '/tmp/cancel.csv',
        period: 'all',
        environmentId: 'all',
        accountId: 'all',
        query: '',
        initialSnapshotId: 'snap-c',
        defaultScope: 'All',
        signal: ac.signal,
        fetchPage: async () => {
          ac.abort();
          return {
            snapshot_id: 'snap-c',
            generated_at: 1750000000,
            total: 1000,
            rows: Array.from({ length: 500 }, () => ({ model: 'm', total_tokens: 1 })),
          };
        },
        stream: mockCancel.sink,
        messages,
      }),
      /CANCELLED/
    );
    assert.equal(mockCancel.state().aborted, true);

    const mockWriteFail = makeMockStream({ failOnWriteAt: 2 });
    await assert.rejects(
      () => exportUsageEventsStream({
        format: 'csv',
        targetPath: '/tmp/writefail.csv',
        period: 'all',
        environmentId: 'all',
        accountId: 'all',
        query: '',
        initialSnapshotId: 'snap-w',
        defaultScope: 'All',
        fetchPage: async () => ({
          snapshot_id: 'snap-w',
          generated_at: 1750000000,
          total: 500,
          rows: Array.from({ length: 500 }, () => ({ model: 'm', total_tokens: 1 })),
        }),
        stream: mockWriteFail.sink,
        messages,
      }),
      /disk full/
    );
    assert.equal(mockWriteFail.state().committed, false);
    assert.equal(mockWriteFail.state().aborted, true);
  }

  // 4) UsageCacheCoordinator: 强刷先返回后，较早发起的普通请求绝不可覆盖缓存与 UI，且容量严格 <= 24
  {
    const coord = new UsageCacheCoordinator({ maxEntries: 24, ttlMs: 15_000 });
    const oldToken = coord.beginRequest('today', 'today', false);
    const forceToken = coord.beginRequest('today', 'today', true);

    const freshSnap = { snapshotId: 'new', summary: { totalTokens: 9999, failedDatabasesCount: 0 } };
    const staleSnap = { snapshotId: 'old', summary: { totalTokens: 1111, failedDatabasesCount: 0 } };

    const rForce = coord.commitSuccess(forceToken, freshSnap, {
      isAllEnv: true,
      isAllAcc: true,
      remoteSyncRevision: 2,
      fetchedAt: 10_000,
    });
    assert.equal(rForce.accepted, true);

    // 较早普通请求晚返回
    const rOld = coord.commitSuccess(oldToken, staleSnap, {
      isAllEnv: true,
      isAllAcc: true,
      remoteSyncRevision: 1,
      fetchedAt: 10_500,
    });
    assert.equal(rOld.accepted, false, '乱序旧请求不得被接受');
    assert.equal(coord.getFreshCache('today', 2, 11_000)?.snapshotId, 'new', '15s 缓存必须保留新快照');

    // 在途计数管理：先结束一个请求后，另一个同 period 请求仍在途时 loading 保持 true
    const p1 = Promise.resolve(null);
    const p2 = Promise.resolve(null);
    assert.equal(coord.finishRequest(oldToken, p1), true, '仍有同 period 请求在途时 loading 应保持 true');
    assert.equal(coord.finishRequest(forceToken, p2), false, '全部结束时 loading 才置 false');

    // 批量写入固定周期后容量严格封顶 24
    for (let i = 0; i < 24; i++) {
      const tk = coord.beginRequest(`custom:2026-01-${String(i + 1).padStart(2, '0')}..2026-01-${String(i + 1).padStart(2, '0')}`, 'custom', false);
      coord.commitSuccess(tk, { snapshotId: `c-${i}`, summary: { failedDatabasesCount: 0 } }, {
        isAllEnv: true,
        isAllAcc: true,
        remoteSyncRevision: 2,
      });
    }
    const batchTk = coord.beginRequest('today', 'today', false);
    coord.commitSuccess(
      batchTk,
      {
        snapshotId: 'batch-all',
        summary: { failedDatabasesCount: 0 },
        periods: {
          today: { snapshotId: 'p-today', summary: { failedDatabasesCount: 0 } },
          '7d': { snapshotId: 'p-7d', summary: { failedDatabasesCount: 0 } },
          '30d': { snapshotId: 'p-30d', summary: { failedDatabasesCount: 0 } },
          all: { snapshotId: 'p-all', summary: { failedDatabasesCount: 0 } },
        },
      },
      { isAllEnv: true, isAllAcc: true, remoteSyncRevision: 2 }
    );
    assert.ok(coord.cache.size <= 24, `批量写入后缓存容量必须 <= 24，实测 ${coord.cache.size}`);
  }
});

test('R2-7: Windows UsageCacheCoordinator 跨周期乱序拒绝覆盖，且 latestSeqByKey 随淘汰保持有界', async () => {
  const { UsageCacheCoordinator } = await import('../windows/app/src/lib/usage-cache-state.ts');
  const coord = new UsageCacheCoordinator({ maxEntries: 24, ttlMs: 15_000 });

  const tkToday = coord.beginRequest('today', 'today', false);
  const tk7d = coord.beginRequest('7d', '7d', false);

  // 7d 新强刷先到达并提交
  const newer7d = { snapshotId: 'snap-7d-new', summary: { totalTokens: 7777, failedDatabasesCount: 0 } };
  const r7d = coord.commitSuccess(tk7d, newer7d, { isAllEnv: true, isAllAcc: true, remoteSyncRevision: 2, fetchedAt: 20_000 });
  assert.equal(r7d.accepted, true);

  // 较早发出的 today 请求后返回，且其附带 periods['7d'] 旧数据
  const olderTodayWithPeriods = {
    snapshotId: 'snap-today-old',
    summary: { totalTokens: 111, failedDatabasesCount: 0 },
    periods: {
      today: { snapshotId: 'snap-today-old', summary: { totalTokens: 111, failedDatabasesCount: 0 } },
      '7d': { snapshotId: 'snap-7d-stale', summary: { totalTokens: 1, failedDatabasesCount: 0 } },
    },
  };
  const rToday = coord.commitSuccess(tkToday, olderTodayWithPeriods, { isAllEnv: true, isAllAcc: true, remoteSyncRevision: 2, fetchedAt: 20_100 });
  assert.equal(rToday.accepted, true);
  assert.ok('today' in rToday.acceptedPeriods, '自身周期 today 应被接受');
  assert.equal('7d' in rToday.acceptedPeriods, false, '较旧请求的附带 periods[7d] 绝不得覆盖较新 7d');
  assert.equal(coord.getFreshCache('7d', 2, 21_000)?.snapshotId, 'snap-7d-new');

  // 连续写入 1,000 条不同自定义查询后验证缓存与代次表均有上界
  for (let i = 0; i < 1000; i++) {
    const key = `custom:2024-01-01..2024-01-${String((i % 28) + 1).padStart(2, '0')}#${i}`;
    const tk = coord.beginRequest(key, 'custom', false);
    const pr = Promise.resolve(null);
    coord.commitSuccess(tk, { snapshotId: `s-${i}`, summary: { failedDatabasesCount: 0 } }, { isAllEnv: true, isAllAcc: true, remoteSyncRevision: 2 });
    coord.finishRequest(tk, pr);
  }
  assert.ok(coord.cache.size <= 24, `cache.size 应封顶 24，实测 ${coord.cache.size}`);
  assert.ok(coord.latestSeqByKey.size <= 72, `latestSeqByKey 应随缓存淘汰保持 <= 72，实测 ${coord.latestSeqByKey.size}`);
});

test('Windows aborts a pending commit and rejects missing first/subsequent snapshot metadata', async () => {
  const { exportUsageEventsStream } = await import(await loadWindowsContract('usage-log-export', await loadWindowsContract('csv')));
  const email = 'private-fixture@example.invalid';
  const response = { total: 1, snapshot_id: 'fixture', generated_at: 1750000000, rows: [{ account_email: email, nested: { ownerEmail: email }, total_tokens: 1 }] };
  const options = {
    targetPath: 'fixture.json', format: 'json', period: 'all', query: '', defaultScope: 'All',
    environmentId: 'all', accountId: 'all', initialSnapshotId: 'fixture', pageSize: 1,
    messages: { snapshotChanged: 'snapshot changed', incomplete: () => 'incomplete', cancelled: 'cancelled' },
  };
  let start, finish, cancelled;
  const started = new Promise(resolve => { start = resolve; });
  const finished = new Promise(resolve => { finish = resolve; });
  const abortCalled = new Promise(resolve => { cancelled = resolve; });
  const ac = new AbortController();
  let aborts = 0;
  const run = exportUsageEventsStream({
    ...options, signal: ac.signal, fetchPage: async () => response,
    stream: { open: async () => 'id', write: async () => {}, commit: async () => { start(); await finished; },
      abort: async () => { aborts++; cancelled(); } },
  });
  await started;
  ac.abort();
  await abortCalled;
  finish();
  await assert.rejects(run, /cancelled/);
  assert.equal(aborts, 1);

  for (const key of ['snapshot_id', 'generated_at']) {
    for (const missingPage of [0, 1]) {
      let page = 0, abort = 0;
      await assert.rejects(exportUsageEventsStream({
        ...options,
        fetchPage: async () => ({ ...response, total: 2, ...(page++ === missingPage ? { [key]: undefined } : {}) }),
        stream: { open: async () => 'id', write: async () => {}, commit: async () => assert.fail('committed missing metadata'),
          abort: async () => { abort++; } },
      }), /snapshot changed/);
      assert.equal(abort, 1);
    }
  }

  for (const masked of [true, false]) {
    let text = '';
    const out = await exportUsageEventsStream({
      ...options, fetchPage: async () => response,
      maskAccountText: masked ? value => value.replaceAll(email, 'masked') : undefined,
      stream: { open: async () => 'id', write: async (_, chunk) => { text += chunk; }, commit: async () => {},
        abort: async () => assert.fail('aborted valid stream') },
    });
    assert.equal(out.count, 1);
    const row = JSON.parse(text).rows[0];
    assert.equal(row.account_email, masked ? '•••' : email);
    assert.equal(row.nested.ownerEmail, masked ? '•••' : email);
    assert.equal(row.total_tokens, 1);
  }
  assert.match(await readFile(new URL('../windows/app/src/sheets/UsageLogModal.tsx', import.meta.url), 'utf8'),
    /listenEvent\('main-window-hidden',[\s\S]{0,140}exportAbortRef\.current\?\.abort/);
});

test('Windows rejects stale force and Dashboard period replies, including after fixed-period eviction', async () => {
  const { UsageCacheCoordinator } = await import(await loadWindowsContract('usage-cache-state'));
  const coord = new UsageCacheCoordinator({ maxEntries: 4 });
  const scopes = { isAllEnv: true, isAllAcc: true };
  const force = coord.beginRequest('today', 'today', true);
  const dashboard = coord.beginDashboardRequest();
  const week = coord.beginRequest('7d', '7d', false);
  const weekRow = { summary: { requestCount: 7 } };
  const oldRow = { summary: { requestCount: 1 } };
  coord.commitSuccess(week, weekRow, { ...scopes, remoteSyncRevision: 2 });
  const custom = coord.beginRequest('custom:fixture', 'custom', false);
  coord.commitSuccess(custom, weekRow, { ...scopes, remoteSyncRevision: 2 });
  const forced = coord.commitSuccess(force, { ...oldRow, periods: { '7d': oldRow } }, { ...scopes, remoteSyncRevision: 1 });
  assert.equal(forced.acceptedPeriods['7d'], undefined);
  assert.equal(coord.cache.get('7d').data, weekRow);
  assert.equal(coord.cache.get('custom:fixture').data, weekRow);
  for (let index = 0; index < 5; index++) {
    const token = coord.beginRequest('custom:' + index, 'custom', false);
    coord.commitSuccess(token, oldRow, { ...scopes, remoteSyncRevision: 2 });
  }
  assert.equal(coord.cache.has('7d'), false);
  assert.deepEqual(coord.commitDashboardPeriods(dashboard, { '7d': oldRow }, 1), {});
  const freshDashboard = coord.beginDashboardRequest();
  assert.equal(coord.commitDashboardPeriods(freshDashboard, { '7d': weekRow }, 3)['7d'], weekRow);
  assert.match(
    (await readFile(new URL('../windows/app/src/context/AppContext.tsx', import.meta.url), 'utf8')) +
      '\n' +
      (await readFile(new URL('../windows/app/src/context/useBackendQueries.ts', import.meta.url), 'utf8')),
    /commitDashboardPeriods\(usageToken,/,
  );
});
}

test('[02] Windows 汇总和流式明细 JSON/CSV 最终文件隐去完整账号身份', async t => {
  const { mkdtemp, writeFile, appendFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const ts = (await import('typescript')).default;
  const directory = await mkdtemp(join(tmpdir(), 'gb-usage-export-privacy-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const moduleUrl = source => `data:text/javascript;base64,${Buffer.from(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText).toString('base64')}`;
  const csvUrl = moduleUrl(await readFile(new URL('../windows/app/src/lib/csv.ts', import.meta.url), 'utf8'));
  const csv = await import(csvUrl);
  const streamSource = await readFile(new URL('../windows/app/src/lib/usage-log-export.ts', import.meta.url), 'utf8');
  const { exportUsageEventsStream } = await import(moduleUrl(streamSource.replace("'./csv'", `'${csvUrl}'`)));
  const account = { email: 'private-fixture@example.invalid', name: 'Fixture Private Nickname', id: 'fixture-account-id' };
  const maskAccountText = csv.createUsageExportMask([account], account.id);
  const report = { availableAccounts: [account], selected_account_id: account.id, available_accounts: [account],
    summary: { totalTokens: 12, scanScopeDescription: account.email + ' ' + account.name },
    models: [{ model: account.name + ' ' + account.email, total_tokens: 12 }],
    offlineSshHosts: [account.name + ' ' + account.email] };
  const summaryJSON = join(directory, 'summary.json'), summaryCSV = join(directory, 'summary.csv');
  await writeFile(summaryJSON, JSON.stringify(csv.redactUsageExport(report, maskAccountText)));
  await writeFile(summaryCSV, csv.buildUsageSummaryCsv({ report, period: 'all', startDate: '', endDate: '',
    environmentId: account.name, accountId: account.id, effortSplit: false, maskAccountText }));
  const files = [summaryJSON, summaryCSV];
  for (const format of ['json', 'csv']) {
    const path = join(directory, `detail.${format}`);
    await exportUsageEventsStream({
      format, targetPath: path, period: 'all', environmentId: account.name, accountId: account.id, query: account.email + account.name,
      initialSnapshotId: 'fixture', defaultScope: account.email, maskAccountText,
      fetchPage: async () => ({ total: 1, generated_at: 1, snapshot_id: 'fixture', rows: [{
        account_email: account.email, accountName: account.name, environment_label: account.name + account.email, model: account.name + account.email,
      }] }),
      stream: { open: async target => { await writeFile(target, ''); return target; }, write: appendFile,
        commit: async () => {}, abort: async () => {} },
      messages: { snapshotChanged: 'changed', incomplete: () => 'incomplete' },
    });
    files.push(path);
  }
  for (const file of files) {
    const contents = await readFile(file, 'utf8');
    for (const raw of Object.values(account)) assert.ok(!contents.includes(raw), file);
  }
  const shortAccount = { id: '1', email: 'pro-user@example.invalid', name: 'Pro', label: '张三' };
  const shortMask = csv.createUsageExportMask([shortAccount], shortAccount.id);
  const shortRedacted = JSON.stringify(csv.redactUsageExport({
    availableAccounts: [shortAccount],
    selected_account_id: shortAccount.id,
    timestamp: '2026-12-01T12:00:00Z',
    byModel: [{ model: 'gemini-3-pro', total_tokens: 5 }],
    summary: { scanScopeDescription: 'User 张三 (Pro)' },
  }, shortMask));
  assert.ok(shortRedacted.includes('gemini-3-pro'));
  assert.ok(shortRedacted.includes('2026-12-01T12:00:00Z'));
  assert.ok(!shortRedacted.includes(shortAccount.email));
  assert.ok(!shortRedacted.includes('张三'));
  assert.ok(!shortRedacted.includes('"Pro"'));
  assert.ok(!shortRedacted.includes('"1"'));
  assert.equal(csv.redactUsageExport(report), report);
});

test('[08] 隐私导出兜底脱敏无 email 历史账号、保留全部账号哨兵，并拦截换行与特殊空白公式注入', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const ts = (await import('typescript')).default;
  const dir = await mkdtemp(join(tmpdir(), 'gb-csv-closure-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const moduleUrl = source => `data:text/javascript;base64,${Buffer.from(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText).toString('base64')}`;
  const csv = await import(moduleUrl(await readFile(new URL('../windows/app/src/lib/csv.ts', import.meta.url), 'utf8')));

  const allSentinel = { id: 'all', label: '全部账号', type: 'all' };
  const legacyNoEmail = { id: '9', label: 'XY', type: 'account' };
  const mask = csv.createUsageExportMask([allSentinel, legacyNoEmail], 'all');
  const redacted = csv.redactUsageExport({
    availableAccounts: [allSentinel, legacyNoEmail],
    note: '全部账号概览',
  }, mask);
  assert.equal(redacted.note, '全部账号概览');
  assert.equal(redacted.availableAccounts[0].label, '全部账号');
  assert.equal(redacted.availableAccounts[1].id, '•••');
  assert.equal(redacted.availableAccounts[1].label, '•••');

  assert.equal(csv.escapeCsvCell('\n=1+1'), '"\'\n=1+1"');
  assert.ok(csv.escapeCsvCell('\n=1+1').startsWith('"\''));
  assert.ok(csv.escapeCsvCell('\u00A0=CMD()').startsWith('\''));
  assert.equal(csv.escapeCsvCell(-42.5, true), '-42.5');
});

test('[09] Windows 用量缓存剥离嵌套 periods 并支持失效，Scoop 清单交叉校验 manifest，且 Rust 敏感结构体安全红线就绪', async t => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const ts = (await import('typescript')).default;
  const cacheSrc = await readFile(new URL('../windows/app/src/lib/usage-cache-state.ts', import.meta.url), 'utf8');
  const cacheModUrl = `data:text/javascript;base64,${Buffer.from(ts.transpileModule(cacheSrc, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText).toString('base64')}`;
  const { UsageCacheCoordinator } = await import(cacheModUrl);
  const coord = new UsageCacheCoordinator({ maxEntries: 8, ttlMs: 15_000 });
  const tok = coord.beginRequest('today', 'today', false);
  const reply = { summary: { totalTokens: 10 }, periods: { today: { summary: { totalTokens: 10 } }, '7d': { summary: { totalTokens: 20 } } } };
  const committed = coord.commitSuccess(tok, reply, { isAllEnv: true, isAllAcc: true, remoteSyncRevision: 1 });
  assert.equal(committed.accepted, true);
  assert.equal('periods' in committed.latestCached, false);
  assert.equal('periods' in committed.acceptedPeriods['7d'], false);
  coord.invalidate();
  assert.equal(coord.getFreshCache('today', 1), null);

  const dir = await mkdtemp(join(tmpdir(), 'gb-scoop-manifest-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const { updateScoopManifest } = await import('../tools/update-scoop-manifest.mjs');
  const pkgVersion = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;
  const hash = 'a'.repeat(64);
  const manifestPath = join(dir, 'release-manifest-win.json');
  const sidecarPath = join(dir, `GravityBox-${pkgVersion}-win-x64.zip.sha256`);
  const outPath = join(dir, 'gravitybox.json');
  await writeFile(manifestPath, JSON.stringify({
    schema: 1, version: pkgVersion, commit: 'b'.repeat(40), windowsDigest: 'c'.repeat(64),
    assets: { zip: { name: `GravityBox-${pkgVersion}-win-x64.zip`, sha256: hash } },
  }));
  await writeFile(sidecarPath, `${hash} *GravityBox-${pkgVersion}-win-x64.zip\n`);
  const res = await updateScoopManifest({ version: pkgVersion, manifestPath, sidecarPath, outPath });
  assert.equal(res.sha256, hash);
  assert.ok(res.sources.includes('release-manifest-win.json'));
  await writeFile(manifestPath, JSON.stringify({
    schema: 1, version: pkgVersion, commit: 'b'.repeat(40), windowsDigest: 'c'.repeat(64),
    assets: { zip: { name: `GravityBox-${pkgVersion}-win-x64.zip`, sha256: 'd'.repeat(64) } },
  }));
  await assert.rejects(updateScoopManifest({ version: pkgVersion, manifestPath, sidecarPath, outPath }), /交叉校验不一致/);

  const ps1 = await readFile(new URL('../tools/install-win.ps1', import.meta.url), 'utf8');
  assert.match(ps1, /\$release\.draft\s*-or\s*\$release\.prerelease/);

  const netRs = await readFile(new URL('../windows/win-helper/src/network.rs', import.meta.url), 'utf8');
  const procRs = await readFile(new URL('../windows/win-helper/src/process/env_scan.rs', import.meta.url), 'utf8');
  assert.doesNotMatch(netRs, /#\[derive\([^\]]*Debug[^\]]*\)\]\s*(?:#\[[^\]]*\]\s*)*pub struct (?:LanguageServerProcess|LsInspectResponse)/);
  assert.doesNotMatch(procRs, /#\[derive\([^\]]*Debug[^\]]*\)\]\s*pub struct EnvCsrfScan/);
  assert.match(procRs, /impl Drop for EnvCsrfScan/);
});

{
  const repoRoot = fileURLToPath(new URL('../', import.meta.url));
test('P0-01: NSIS 安装器必须拦截根目录/重解析点/非空陌生目录并禁止无哨兵递归删除 resources', async () => {
  const nsi = await readFile(join(repoRoot, 'tools/gravitybox-win.nsi'), 'utf8');
  assert.match(nsi, /!define MUI_PAGE_CUSTOMFUNCTION_LEAVE VerifyInstallDirOnLeave/);
  assert.match(nsi, /Function IsSafeGravityBoxInstallDir/);
  assert.match(nsi, /Function VerifyInstallDirOnLeave/);
  assert.match(nsi, /!macro EnsureSafeInstallDir/);
  assert.match(nsi, /Call IsSafeGravityBoxInstallDir/);
  assert.match(nsi, /GetFileAttributesW/);
  assert.match(nsi, /IntOp \$1 \$0 & 0x400/);
  assert.match(nsi, /StrLen \$0 "\$INSTDIR"/);
  // 禁止仅凭 .gb-install-manifest.txt 放行整个非空目录或删除未知 resources（排除 ; 注释行）
  const fnStart = nsi.indexOf('Function IsSafeGravityBoxInstallDir');
  const fnEnd = nsi.indexOf('FunctionEnd', fnStart);
  const fnCodeLines = nsi
    .slice(fnStart, fnEnd)
    .split(/\r?\n/)
    .filter(line => !line.trim().startsWith(';'))
    .join('\n');
  assert.equal(fnCodeLines.includes('.gb-install-manifest.txt'), false, 'IsSafeGravityBoxInstallDir 不得仅凭单一文本标记放行混合目录');
  assert.equal(fnCodeLines.includes('recovery-required.txt'), false, 'IsSafeGravityBoxInstallDir 不得仅凭恢复提示文本放行混合目录');
  // 确认 SecCore 开头即校验目录并释放互斥锁，静默 /S /D=... 同样受保护
  const secCoreIdx = nsi.indexOf('Section "$(SEC_CoreTitle)" SecCore');
  const guardIdx = nsi.indexOf('Call IsSafeGravityBoxInstallDir', secCoreIdx);
  const stageIdx = nsi.indexOf('File /r "${STAGE_DIR}\\*"', secCoreIdx);
  assert.ok(secCoreIdx > 0 && guardIdx > secCoreIdx && guardIdx < stageIdx, 'IsSafeGravityBoxInstallDir 必须在 SecCore 写暂存区前执行');
});

test('P1-05: win-helper app_processes / process_tree / ls_inspect 必须脱敏命令行并清零原缓冲', async () => {
  const processRs = [
    await readFile(join(repoRoot, 'windows/win-helper/src/process/redact.rs'), 'utf8'),
    await readFile(join(repoRoot, 'windows/win-helper/src/process/peb.rs'), 'utf8'),
    await readFile(join(repoRoot, 'windows/win-helper/src/process/inspect.rs'), 'utf8'),
  ].join('\n');
  const networkRs = await readFile(join(repoRoot, 'windows/win-helper/src/network.rs'), 'utf8');
  const fsOwnerRs = await readFile(join(repoRoot, 'windows/win-helper/src/fs_owner.rs'), 'utf8');
  const winHelperTs = await readFile(join(repoRoot, 'src/platform/win32-helper.ts'), 'utf8');
  assert.match(processRs, /pub fn redact_sensitive_cmd_line\(/);
  assert.match(processRs, /rest_bytes\s*\.get\(\.\.proxy_flag\.len\(\)\)/);
  assert.match(processRs, /pub struct ZeroizingString/);
  assert.ok((processRs.match(/redact_sensitive_cmd_line\(raw_cmd_line\.as_str\(\)\)/g) ?? []).length >= 2, 'app_processes 与 process_tree 均需调用 redact_sensitive_cmd_line');
  assert.match(networkRs, /redact_sensitive_cmd_line\(raw_cmd_line\.as_str\(\)\)/);
  assert.match(fsOwnerRs, /pub fn read_safe_file\(/);
  assert.match(fsOwnerRs, /verify_ancestors_no_reparse_point/);
  assert.match(winHelperTs, /maxOutputBytes:\s*8 \* 1024 \* 1024 \+ 4_096/);
});

test('P0-01 (三审收口): NSIS 原子 ?e 捕获 GetLastError 且入口强制校验本地盘符绝对路径', async () => {
  const nsi = await readFile(join(process.cwd(), 'tools', 'gravitybox-win.nsi'), 'utf8');
  assert.match(nsi, /StrCpy \$0 "\$INSTDIR"\r?\n\s*System::Call 'kernel32::GetFileAttributesW\(w r0\) i \.r0 \?e'/, '应通过寄存器安全传参并使用 ?e 同次捕获 GetLastError');
  assert.doesNotMatch(nsi, /GetFileAttributesW\(w "\$INSTDIR"\)/, '不得将 $INSTDIR 直接拼入 System::Call 字符串');
  assert.match(nsi, /StrCpy \$0 "\$INSTDIR" 2 1/, '应校验本地盘符绝对路径前缀 X:\\');
});
}
