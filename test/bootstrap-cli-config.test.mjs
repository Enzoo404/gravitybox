import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadBootstrapCliConfig, migrateLegacyInsidersConfig } from '../dist/bootstrap/cli-config.js';
import { createRuntimePreferences } from '../dist/bootstrap/runtime-preferences.js';
import { readJsonStrictOrMissing } from '../dist/files.js';
import { bt } from '../dist/i18n.js';
import {
  cleanupIpcEndpoint,
  cleanupIpcSession,
  createWindowsIpcSession,
  prepareIpcEndpointForListen,
  resolveIpcEndpoint,
  resolveWin32HelperPath,
  writeIpcSession,
} from '../dist/platform/index.js';

const IS_WINDOWS = process.platform === 'win32';

async function makeTempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return dir;
}

function captureConsoleLog() {
  const original = console.log;
  const lines = [];
  console.log = (...args) => {
    lines.push(args.map((a) => String(a)).join(' '));
  };
  return {
    lines,
    restore() {
      console.log = original;
    },
  };
}

test('loadBootstrapCliConfig: 合法参数解析、config.json 读取、fixture 环回校验与环境变量回退', async (t) => {
  const root = await makeTempDir(t, 'gb-bootstrap-valid-');
  const stateDir = join(root, 'state');
  const projectRoot = join(root, 'project');
  await mkdir(stateDir, { recursive: true });
  await mkdir(projectRoot, { recursive: true });

  await writeFile(
    join(stateDir, 'config.json'),
    JSON.stringify({
      applicationChannel: 'stable',
      hudEnabled: true,
      translationEnabled: false,
      appLanguage: 'en',
      autoPricingSyncEnabled: true,
      autoDictionarySyncEnabled: false,
      privacyMaskAccounts: true,
    }),
    'utf8',
  );

  const appPath = '/Users/demo/Applications/Antigravity.app';
  const profileDir = join(root, 'profile');
  const geminiDir = join(root, 'gemini');
  const homeDir = join(root, 'home');
  const appSupportDir = join(root, 'app-support');

  const res = await loadBootstrapCliConfig(
    [
      '--state-dir',
      stateDir,
      '--channel',
      'stable',
      '--app',
      appPath,
      '--profile',
      profileDir,
      '--gemini-dir',
      geminiDir,
      '--home-dir',
      homeDir,
      '--app-support-dir',
      appSupportDir,
      '--locale',
      'zh-CN',
      '--system-locales',
      'zh-Hans-CN, en-US , ',
      '--fixture-port',
      '45678',
      '--fixture-origin',
      'http://127.0.0.1:45678',
    ],
    projectRoot,
  );

  assert.equal(res.action, 'run');
  assert.equal(res.config.stateDir, stateDir);
  assert.equal(res.config.channelStateDir, stateDir);
  assert.equal(res.config.channel, 'stable');
  assert.equal(res.config.appPath, appPath);
  assert.equal(res.config.profile, profileDir);
  assert.equal(res.config.geminiDir, geminiDir);
  assert.equal(res.config.homeDir, homeDir);
  assert.equal(res.config.appSupportDir, appSupportDir);
  assert.deepEqual(res.config.explicitInstallState, {
    channels: ['stable'],
    bothInstalled: false,
    effectiveChannel: 'stable',
  });
  assert.deepEqual(res.config.fixture, { port: 45678, origin: 'http://127.0.0.1:45678' });
  assert.equal(res.config.explicitLocaleArg, 'zh-CN');
  assert.deepEqual(res.config.effectiveInitialSystemLocales, ['zh-Hans-CN', 'en-US']);
  assert.equal(res.config.configuredChannel, 'stable');
  assert.equal(res.config.configuredHudEnabled, true);
  assert.equal(res.config.configuredAppLanguage, 'en');
  assert.equal(res.config.configuredAutoPricingSync, true);
  assert.equal(res.config.configuredPrivacyMaskAccounts, true);

  // 未传 --app/--profile 且 --system-locales 全空时，explicitInstallState 与 effectiveInitialSystemLocales 为空，走 env 回退
  const envKeys = ['GRAVITYBOX_GEMINI_DIR', 'GRAVITYBOX_HOME_DIR', 'GRAVITYBOX_APP_SUPPORT_DIR'];
  const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  try {
    process.env.GRAVITYBOX_GEMINI_DIR = '/Users/demo/env-gemini';
    process.env.GRAVITYBOX_HOME_DIR = '/Users/demo/env-home';
    process.env.GRAVITYBOX_APP_SUPPORT_DIR = '/Users/demo/env-support';
    const emptyStateDir = join(root, 'empty-state');
    const fallbackRes = await loadBootstrapCliConfig(
      ['--state-dir', emptyStateDir, '--channel', 'stable', '--system-locales', ' , '],
      projectRoot,
    );
    assert.equal(fallbackRes.action, 'run');
    assert.equal(fallbackRes.config.explicitInstallState, null);
    assert.equal(fallbackRes.config.effectiveInitialSystemLocales, undefined);
    assert.equal(fallbackRes.config.fixture, undefined);
    assert.equal(fallbackRes.config.geminiDir, '/Users/demo/env-gemini');
    assert.equal(fallbackRes.config.homeDir, '/Users/demo/env-home');
    assert.equal(fallbackRes.config.appSupportDir, '/Users/demo/env-support');
    assert.equal(fallbackRes.config.configuredChannel, undefined);

    // 未传 --channel/--app/--profile 且 projectRoot === process.cwd() 时走默认通道探测与工作目录 .env 探针
    const autoChannelRes = await loadBootstrapCliConfig(['--state-dir', emptyStateDir], process.cwd());
    assert.equal(autoChannelRes.action, 'run');
    assert.equal(autoChannelRes.config.channel, 'stable');
    assert.equal(autoChannelRes.config.explicitInstallState, null);
  } finally {
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  }
});

test('loadBootstrapCliConfig: --heal 拒绝、损坏 config.json 拒绝与非环回 fixture 参数拒绝', async (t) => {
  const root = await makeTempDir(t, 'gb-bootstrap-reject-');
  const stateDir = join(root, 'state');
  const projectRoot = join(root, 'project');
  await mkdir(stateDir, { recursive: true });
  await mkdir(projectRoot, { recursive: true });

  // 1) --heal 拒绝
  await assert.rejects(
    () => loadBootstrapCliConfig(['--state-dir', stateDir, '--heal'], projectRoot),
    (err) => err?.message === bt('main.heal_unsupported'),
  );

  // 2) 损坏 config.json 拒绝
  await writeFile(join(stateDir, 'config.json'), '{not-valid-json', 'utf8');
  await assert.rejects(
    () => loadBootstrapCliConfig(['--state-dir', stateDir, '--channel', 'stable'], projectRoot),
    (err) => err?.message === bt('main.channel_config_unreadable'),
  );

  // 清理损坏 config.json 后测试 fixture 校验
  await rm(join(stateDir, 'config.json'), { force: true });
  const badFixtureCases = [
    ['--fixture-port', 'not-a-number', '--fixture-origin', 'http://127.0.0.1:9999'],
    ['--fixture-port', '8080.5', '--fixture-origin', 'http://127.0.0.1:8080'],
    ['--fixture-port', '8080'],
    ['--fixture-port', '8080', '--fixture-origin', 'http://localhost:8080'],
    ['--fixture-port', '8080', '--fixture-origin', 'http://0.0.0.0:8080'],
    ['--fixture-port', '8080', '--fixture-origin', 'https://127.0.0.1:8080'],
    ['--fixture-port', '8080', '--fixture-origin', 'http://127.0.0.1:8080/path'],
    ['--fixture-port', '8080', '--fixture-origin', 'http://192.168.1.10:8080'],
  ];

  for (const badArgs of badFixtureCases) {
    await assert.rejects(
      () => loadBootstrapCliConfig(['--state-dir', stateDir, '--channel', 'stable', ...badArgs], projectRoot),
      (err) => err?.message === bt('main.fixture_invalid'),
    );
  }
});

test('loadBootstrapCliConfig: stateDir 符号链接拒绝与 .env 常规文件加载/符号链接保护', async (t) => {
  const root = await makeTempDir(t, 'gb-bootstrap-symlink-');
  const projectRoot = join(root, 'project');
  const realStateDir = join(root, 'real-state');
  const linkStateDir = join(root, 'link-state');
  await mkdir(projectRoot, { recursive: true });
  await mkdir(realStateDir, { recursive: true });
  // Windows 目录联接（junction）无需管理员权限且 lstat().isSymbolicLink() 为 true
  await symlink(realStateDir, linkStateDir, IS_WINDOWS ? 'junction' : 'dir');

  // 1) stateDir 为符号链接/目录联接时拒绝
  await assert.rejects(
    () => loadBootstrapCliConfig(['--state-dir', linkStateDir, '--channel', 'stable'], projectRoot),
    (err) => err?.message === bt('main.state_dir_mismatch'),
  );

  // 2) 非常规文件（目录或 POSIX 符号链接）.env 不得加载
  const dirEnvState = join(root, 'dir-env-state');
  await mkdir(join(dirEnvState, '.env'), { recursive: true });
  await loadBootstrapCliConfig(['--state-dir', dirEnvState, '--channel', 'stable'], projectRoot);

  const envVarSymlink = 'GB_TEST_SYMLINK_ENV';
  const envVarRegular = 'GB_TEST_REGULAR_ENV';
  const prevSymlink = process.env[envVarSymlink];
  const prevRegular = process.env[envVarRegular];
  delete process.env[envVarSymlink];
  delete process.env[envVarRegular];

  try {
    if (!IS_WINDOWS) {
      const externalEnv = join(root, 'outside.env');
      await writeFile(externalEnv, 'GB_TEST_SYMLINK_ENV=should_never_load\n', 'utf8');
      await symlink(externalEnv, join(realStateDir, '.env'));
      await loadBootstrapCliConfig(['--state-dir', realStateDir, '--channel', 'stable'], projectRoot);
      assert.equal(process.env[envVarSymlink], undefined);
    }

    // 3) 常规自有 .env 正常加载（全平台）
    const regularStateDir = join(root, 'regular-state');
    await mkdir(regularStateDir, { recursive: true });
    await writeFile(join(regularStateDir, '.env'), `${envVarRegular}=loaded_from_state_env\n`, 'utf8');
    await loadBootstrapCliConfig(['--state-dir', regularStateDir, '--channel', 'stable'], projectRoot);
    if (typeof process.loadEnvFile === 'function') {
      assert.equal(process.env[envVarRegular], 'loaded_from_state_env');

      // 4) loadEnvFile 抛出非 ENOENT 异常时应静默忽略而不中断启动
      const origLoadEnvFile = process.loadEnvFile;
      process.loadEnvFile = () => {
        const err = new Error('simulated eacces');
        err.code = 'EACCES';
        throw err;
      };
      try {
        const ignoredErrRes = await loadBootstrapCliConfig(['--state-dir', regularStateDir, '--channel', 'stable'], projectRoot);
        assert.equal(ignoredErrRes.action, 'run');
      } finally {
        process.loadEnvFile = origLoadEnvFile;
      }
    }
  } finally {
    if (prevSymlink === undefined) delete process.env[envVarSymlink];
    else process.env[envVarSymlink] = prevSymlink;
    if (prevRegular === undefined) delete process.env[envVarRegular];
    else process.env[envVarRegular] = prevRegular;
  }
});

test('loadBootstrapCliConfig: --diagnose 与 --command 分支', async (t) => {
  const root = await makeTempDir(t, 'gb-bootstrap-cmd-');
  const stateDir = join(root, 'state');
  const projectRoot = join(root, 'project');
  const fakeProfile = join(root, 'fake-profile');
  await mkdir(stateDir, { recursive: true });
  await mkdir(projectRoot, { recursive: true });
  await mkdir(fakeProfile, { recursive: true });

  // 1) --diagnose 输出 JSON 并返回 exit
  const diagLog = captureConsoleLog();
  let diagRes;
  try {
    diagRes = await loadBootstrapCliConfig(
      ['--state-dir', stateDir, '--app', '/Users/demo/Nonexistent.app', '--profile', fakeProfile, '--diagnose'],
      projectRoot,
    );
  } finally {
    diagLog.restore();
  }
  assert.deepEqual(diagRes, { action: 'exit' });
  assert.equal(diagLog.lines.length, 1);
  const parsedDiag = JSON.parse(diagLog.lines[0]);
  assert.equal(typeof parsedDiag.found, 'boolean');

  // 2) --command 对接临时 IPC 服务器（POSIX UDS / Windows Named Pipe + win-helper）
  if (!IS_WINDOWS || resolveWin32HelperPath() !== null) {
    const ipcStateDir = await mkdtemp(join(tmpdir(), 'gb-ipc-'));
    const winSession = IS_WINDOWS ? createWindowsIpcSession(ipcStateDir, process.pid) : null;
    const endpoint = winSession ? winSession.pipeName : resolveIpcEndpoint(ipcStateDir);
    if (!winSession) {
      await prepareIpcEndpointForListen(endpoint, ipcStateDir);
    }
    const sockets = new Set();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      socket.once('data', (buf) => {
        const req = JSON.parse(buf.toString('utf8').trim());
        socket.end(`${JSON.stringify({ ok: true, cmd: req.command })}\n`);
      });
    });
    await new Promise((resolveListen) => server.listen(endpoint, resolveListen));
    if (winSession) {
      await writeIpcSession(ipcStateDir, winSession);
    }
    // FIFO 清理：先关闭 socket 与 server，再清理会话与临时目录
    t.after(async () => {
      for (const s of sockets) s.destroy();
      await new Promise((resolveClose) => server.close(resolveClose));
      if (winSession) {
        await cleanupIpcSession(ipcStateDir, process.pid);
      } else {
        await cleanupIpcEndpoint(endpoint);
      }
      await rm(ipcStateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });

    const savedArgv = [...process.argv];
    const cmdLog = captureConsoleLog();
    try {
      process.argv = [savedArgv[0], savedArgv[1], '--state-dir', ipcStateDir];
      const cmdRes = await loadBootstrapCliConfig(['--command', 'ping'], projectRoot);
      assert.deepEqual(cmdRes, { action: 'exit' });
      assert.equal(cmdLog.lines.length, 1);
      assert.deepEqual(JSON.parse(cmdLog.lines[0]), { ok: true, cmd: 'ping' });
    } finally {
      cmdLog.restore();
      process.argv = savedArgv;
    }
  }

  // 未运行的 stateDir 调用 --command 抛 assistant_not_running（全平台）
  const idleStateDir = await makeTempDir(t, 'gb-ipc-idle-');
  const savedArgv2 = [...process.argv];
  try {
    process.argv = [savedArgv2[0], savedArgv2[1], '--state-dir', idleStateDir];
    await assert.rejects(
      () => loadBootstrapCliConfig(['--command', 'ping'], projectRoot),
      (err) => err?.message === bt('main.assistant_not_running'),
    );
  } finally {
    process.argv = savedArgv2;
  }
});

test('migrateLegacyInsidersConfig: 非 insiders 早退、正常迁移与 EEXIST 幂等保护', async (t) => {
  const root = await makeTempDir(t, 'gb-bootstrap-migrate-');
  const configPath = join(root, 'config.json');
  const backupPath = join(root, 'config-before-stable-only.json');

  // 1) 非 insiders 通道不触发任何磁盘读写
  await migrateLegacyInsidersConfig(root, 'stable');
  await migrateLegacyInsidersConfig(root, undefined);
  await assert.rejects(() => readFile(backupPath, 'utf8'), { code: 'ENOENT' });

  // 2) 正常迁移：保留原始备份并将 applicationChannel 改写为 stable
  const originalRaw = JSON.stringify({ applicationChannel: 'insiders', hudEnabled: true, customKey: 7 }, null, 2);
  await writeFile(configPath, originalRaw, 'utf8');
  await migrateLegacyInsidersConfig(root, 'insiders');

  assert.equal(await readFile(backupPath, 'utf8'), originalRaw);
  const migratedDoc = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(migratedDoc.applicationChannel, 'stable');
  assert.equal(migratedDoc.hudEnabled, true);
  assert.equal(migratedDoc.customKey, 7);

  // 3) 幂等 EEXIST 分支：备份已存在时不被覆盖，且再次将 insiders 改写为 stable
  const sentinelBackup = '{"sentinel":"keep-original-backup"}';
  await writeFile(backupPath, sentinelBackup, 'utf8');
  await writeFile(configPath, JSON.stringify({ applicationChannel: 'insiders', hudEnabled: false }), 'utf8');
  await migrateLegacyInsidersConfig(root, 'insiders');

  assert.equal(await readFile(backupPath, 'utf8'), sentinelBackup);
  const migratedAgain = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(migratedAgain.applicationChannel, 'stable');
  assert.equal(migratedAgain.hudEnabled, false);

  // 4) 磁盘上已是 stable 时不再改动
  await rm(backupPath, { force: true });
  await migrateLegacyInsidersConfig(root, 'insiders');
  await assert.rejects(() => readFile(backupPath, 'utf8'), { code: 'ENOENT' });
});

test('saveRuntimePreferences: 损坏 config.json 时拒绝覆写清空用户配置，且 readJsonStrictOrMissing 仅放行 ENOENT', async (t) => {
  const root = await makeTempDir(t, 'gb-bootstrap-prefs-');
  const missing = await readJsonStrictOrMissing(join(root, 'nonexistent.json'));
  assert.equal(missing, null);

  const corruptConfigPath = join(root, 'config.json');
  const corruptRaw = '{"schema":2,"antigravityProxyMode":"manual",';
  await writeFile(corruptConfigPath, corruptRaw, 'utf8');
  await assert.rejects(() => readJsonStrictOrMissing(corruptConfigPath));

  const prefs = await createRuntimePreferences({
    stateDir: root,
    channelStateDir: root,
    explicitLocaleArg: undefined,
    effectiveInitialSystemLocales: 'zh-Hans',
    configuredAppLanguage: 'zh-Hans',
    configuredHudEnabled: true,
  });

  // config.json 损坏时，saveRuntimePreferences 不得将其静默覆写为空对象或仅含 hudEnabled 的配置
  await prefs.saveRuntimePreferences({ hudEnabled: false });
  assert.equal(await readFile(corruptConfigPath, 'utf8'), corruptRaw);
  const savedRuntimePrefs = JSON.parse(await readFile(join(root, 'runtime-preferences.json'), 'utf8'));
  assert.equal(savedRuntimePrefs.hudEnabled, false);
});
