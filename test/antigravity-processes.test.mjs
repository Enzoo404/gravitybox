import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import {
  classifyAntigravityProcesses,
  parsePsPidPpidCpuArgs,
} from '../dist/antigravity-processes.js';
import { AccountSwitchService } from '../dist/account-switch.js';
import { AccountsManager, MockKeychainAdapter } from '../dist/accounts.js';
import { hasAntigravityCommand } from '../dist/maintenance.js';

test('antigravity-processes: 精确区分主 UI、Chromium 子进程、脱管 sidecar_sdk / language_server、crashpad 与 Insiders', () => {
  const samplePs = [
    '84608     1  0.4 /Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper --import=file:///Users/test/.gemini/antigravity/lib/node_modules/sidecar_sdk/register_loader.js main.mjs',
    '84612 84608  0.1 /Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper --custom-worker',
    '64189     1  3.2 /Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone --enable_sidecars',
    '64195 64189  0.0 /Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper --worker',
    '64200     1  0.0 /Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/chrome_crashpad_handler --monitor-self',
    '90001     1  0.0 /bin/zsh -c ls /Applications/Antigravity.app/Contents/Resources',
    '90002     1  0.0 /bin/zsh -c ls /Applications/Antigravity.app/Contents/Resources/bin/language_server',
  ].join('\n');

  const entries = parsePsPidPpidCpuArgs(samplePs);
  assert.equal(entries.length, 7);

  const detachedOnly = classifyAntigravityProcesses(entries);
  assert.equal(detachedOnly.uiRunning, false);
  assert.deepEqual(detachedOnly.uiRoles, []);
  assert.equal(detachedOnly.insidersRunning, false);
  assert.deepEqual(detachedOnly.detachedDaemonKinds, ['language_server', 'sidecar']);
  assert.deepEqual(
    detachedOnly.detachedDaemons.map(d => [d.pid, d.kind]),
    [
      [84608, 'sidecar'],
      [84612, 'sidecar'],
      [64189, 'language_server'],
      [64195, 'sidecar'],
    ],
  );
  assert.equal(detachedOnly.maxLsCpu, 3.2);

  // 主进程与 Chromium helper 必须判定为 uiRunning
  const withUi = classifyAntigravityProcesses([
    ...entries,
    {
      pid: 70001,
      ppid: 1,
      cpu: 5.0,
      args: '/Applications/Antigravity.app/Contents/MacOS/Antigravity --remote-debugging-port=0',
    },
    {
      pid: 70002,
      ppid: 70001,
      cpu: 1.0,
      args: '/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper (Renderer).app/Contents/MacOS/Antigravity Helper (Renderer) --type=renderer',
    },
  ]);
  assert.equal(withUi.uiRunning, true);
  assert.deepEqual(withUi.uiRoles, ['main', 'renderer']);
  assert.equal(withUi.detachedDaemons.length, 4);

  // 常规 Electron GPU Helper（无 sidecar_sdk 特征）必须算入 UI 而非 detachedDaemons
  const withGpuHelper = classifyAntigravityProcesses([
    {
      pid: 71001,
      ppid: 1,
      cpu: 0.5,
      args: '/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper (GPU).app/Contents/MacOS/Antigravity Helper (GPU)',
    },
  ]);
  assert.equal(withGpuHelper.uiRunning, true);
  assert.deepEqual(withGpuHelper.detachedDaemons, []);

  // Insiders 只触发 insidersRunning，绝不并入 detachedDaemons
  const withInsiders = classifyAntigravityProcesses([
    {
      pid: 72001,
      ppid: 1,
      cpu: 0.2,
      args: '/Applications/Antigravity - Insiders.app/Contents/Resources/bin/language_server --standalone',
    },
  ]);
  assert.equal(withInsiders.insidersRunning, true);
  assert.equal(withInsiders.uiRunning, false);
  assert.deepEqual(withInsiders.detachedDaemons, []);
});

test('AccountSwitchService.guardStopped 区分 UI 运行、仅残留守护进程与无害 crashpad', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gb-proc-guard-'));
  const stateDir = join(root, 'state');
  const profile = join(root, 'profile');
  try {
    await mkdir(join(profile, 'User', 'globalStorage'), { recursive: true });
    const db = new DatabaseSync(join(profile, 'User', 'globalStorage', 'state.vscdb'));
    db.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT);');
    db.close();
    const manager = new AccountsManager(stateDir);
    await manager.init();
    const acc = await manager.upsertAccount({
      id: 'acc-guard',
      email: 'guard@example.test',
      name: 'Guard Test',
      refreshToken: '1//refresh-guard',
      accessToken: 'access-guard',
      expiresIn: 3600,
      projectId: null,
      isGcpTos: true,
    });
    const keychain = new MockKeychainAdapter();

    // 1. 仅存在脱管 sidecar_sdk：不得误报「保存工作并退出应用」，应抛出专属残留守护进程错误
    const detachedSvc = new AccountSwitchService(manager, {
      stateDir,
      profile,
      keychain,
      inspectProcesses: async () =>
        classifyAntigravityProcesses([
          {
            pid: 84608,
            ppid: 1,
            cpu: 0.1,
            args: '/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper --import=file:///Users/test/.gemini/antigravity/lib/node_modules/sidecar_sdk/register_loader.js main.mjs',
          },
        ]),
    });
    await assert.rejects(() => detachedSvc.switchAccount(acc.id), err => {
      assert.match(err.message, /84608/);
      assert.match(err.message, /sidecar|辅助服务|后台服务|background helper|守护进程|daemon/i);
      assert.equal(/保存工作并手动退出/.test(err.message), false);
      return true;
    });

    // 2. 主 UI 运行中：继续报 stop_app_first
    const uiSvc = new AccountSwitchService(manager, {
      stateDir,
      profile,
      keychain,
      inspectProcesses: async () =>
        classifyAntigravityProcesses([
          {
            pid: 70001,
            ppid: 1,
            cpu: 1.0,
            args: '/Applications/Antigravity.app/Contents/MacOS/Antigravity',
          },
        ]),
    });
    await assert.rejects(() => uiSvc.switchAccount(acc.id), /Antigravity/);

    // 3. 仅剩 chrome_crashpad_handler：视为已退出，切号必须成功放行
    const crashpadOnlySvc = new AccountSwitchService(manager, {
      stateDir,
      profile,
      keychain,
      inspectProcesses: async () =>
        classifyAntigravityProcesses([
          {
            pid: 64200,
            ppid: 1,
            cpu: 0.0,
            args: '/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/chrome_crashpad_handler --monitor-self',
          },
        ]),
    });
    const okRes = await crashpadOnlySvc.switchAccount(acc.id);
    assert.equal(okRes.switchedTo, 'guard@example.test');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('hasAntigravityCommand 排除 chrome_crashpad_handler 同时保留 Helper (GPU) 与 language_server 保护', () => {
  const macAppPath = '/Applications/Antigravity.app';
  assert.equal(
    hasAntigravityCommand([
      '/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/chrome_crashpad_handler --monitor-self',
    ], macAppPath),
    false,
  );
  assert.equal(
    hasAntigravityCommand([
      '/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper (GPU).app/Contents/MacOS/Antigravity Helper (GPU)',
    ], macAppPath),
    true,
  );
  assert.equal(
    hasAntigravityCommand([
      '/Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone',
    ], macAppPath),
    true,
  );
  assert.equal(
    hasAntigravityCommand([
      '/bin/zsh -c ls /Applications/Antigravity.app/Contents/Resources/bin/language_server',
    ], macAppPath),
    false,
  );

  const winAppPath = 'C:\\Users\\user\\AppData\\Local\\Programs\\Antigravity';
  assert.equal(
    hasAntigravityCommand([
      'C:\\Users\\user\\AppData\\Local\\Programs\\Antigravity\\chrome_crashpad_handler.exe --monitor-self',
    ], winAppPath),
    false,
  );
  assert.equal(
    hasAntigravityCommand([
      '"C:\\Users\\user\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe" --remote-debugging-port=0',
    ], winAppPath),
    true,
  );
  assert.equal(
    hasAntigravityCommand([
      '"C:\\Users\\user\\AppData\\Local\\Programs\\Antigravity\\resources\\bin\\language_server.exe" --standalone',
    ], winAppPath),
    true,
  );
  assert.equal(
    hasAntigravityCommand([
      'C:\\Windows\\System32\\cmd.exe /c echo Antigravity',
    ], winAppPath),
    false,
  );
});

test('parsePsPidPpidCpuArgs 兼容逗号小数区域设置，避免非英文 LC_NUMERIC 漏判', () => {
  const commaPs = [
    '70001     1  0,0 /Applications/Antigravity.app/Contents/MacOS/Antigravity',
    '64189     1 14,8 /Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone',
    '72001     1  1,2 /Applications/Antigravity - Insiders.app/Contents/MacOS/Antigravity - Insiders',
  ].join('\n');

  const entries = parsePsPidPpidCpuArgs(commaPs);
  assert.equal(entries.length, 3);
  const classified = classifyAntigravityProcesses(entries);
  assert.equal(classified.uiRunning, true);
  assert.equal(classified.insidersRunning, true);
  assert.equal(classified.detachedDaemons.length, 1);
  assert.equal(classified.maxLsCpu, 14.8);
});

test('H-06: 普通应用进程命令行携带包含 chrome_crashpad_handler 的路径参数不被误判为 Crashpad', async () => {
  const { isCrashpadHandlerArgs } = await import('../dist/antigravity-processes.js');
  const macMainWithArg =
    '/Applications/Antigravity.app/Contents/MacOS/Electron /Users/demo/project/chrome_crashpad_handler.ts';
  const macHelperWithArg =
    '/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper (GPU).app/Contents/MacOS/Antigravity Helper (GPU) --log-file=/tmp/chrome_crashpad_handler.log';
  const macRealCrashpad =
    '/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/chrome_crashpad_handler --monitor-self';
  const winMainWithArg =
    '"C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe" C:\\proj\\chrome_crashpad_handler.exe';
  const winRealCrashpad =
    '"C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity\\chrome_crashpad_handler.exe" --monitor-self';

  assert.equal(isCrashpadHandlerArgs(macMainWithArg), false);
  assert.equal(isCrashpadHandlerArgs(macHelperWithArg), false);
  assert.equal(isCrashpadHandlerArgs(macRealCrashpad), true);
  assert.equal(isCrashpadHandlerArgs(winMainWithArg), false);
  assert.equal(isCrashpadHandlerArgs(winRealCrashpad), true);

  assert.equal(hasAntigravityCommand([macMainWithArg], '/Applications/Antigravity.app'), true);
  assert.equal(
    hasAntigravityCommand([winMainWithArg], 'C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity'),
    true,
  );
  const classified = classifyAntigravityProcesses([
    { pid: 1001, ppid: 1, cpu: 1.0, args: macMainWithArg },
  ]);
  assert.equal(classified.uiRunning, true);
});

test('antigravity-processes: 跨平台覆盖 ps 异常行、可执行文件提取、sidecar 判定与守护进程树边界分支', async () => {
  const { isCrashpadHandlerArgs, isSidecarHostArgs, sampleAntigravityProcesses } = await import(
    '../dist/antigravity-processes.js'
  );

  // parsePsPidPpidCpuArgs 覆盖空行、表头、非法 PID/空参数、非数值 CPU 与正常行
  const parsed = parsePsPidPpidCpuArgs([
    '',
    '   ',
    'PID PPID %CPU ARGS',
    '0 1 0.0 /Applications/Antigravity.app/Contents/MacOS/Antigravity',
    '123 1 0.0   ',
    '200 1 ... /usr/bin/node worker.js',
    '201 1 2,5 /Applications/Antigravity.app/Contents/MacOS/Antigravity',
  ].join('\n'));
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].cpu, 0);
  assert.equal(parsed[1].cpu, 2.5);

  // extractExecutableBasenameLower / isCrashpadHandlerArgs 全路径（空串、未闭合引号、引号无斜杠、裸 exe、无斜杠 POSIX、带斜杠 POSIX）
  assert.equal(isCrashpadHandlerArgs(''), false);
  assert.equal(isCrashpadHandlerArgs('   '), false);
  assert.equal(isCrashpadHandlerArgs('"chrome_crashpad_handler.exe'), true);
  assert.equal(isCrashpadHandlerArgs('"chrome_crashpad_handler.exe" --flag'), true);
  assert.equal(isCrashpadHandlerArgs('chrome_crashpad_handler.exe --monitor-self'), true);
  assert.equal(isCrashpadHandlerArgs('zsh -c echo'), false);
  assert.equal(isCrashpadHandlerArgs('/usr/bin/chrome_crashpad_handler --flag'), true);

  // isSidecarHostArgs 全路径（非 Frameworks、Chromium helper、crashpad、仅含 sidecar_sdk、普通 Frameworks）
  const app = '/Applications/Antigravity.app';
  assert.equal(isSidecarHostArgs('/usr/bin/node sidecar_sdk', app), false);
  assert.equal(
    isSidecarHostArgs(`${app}/Contents/Frameworks/Helper --type=renderer sidecar_sdk`, app),
    false,
  );
  assert.equal(
    isSidecarHostArgs(`${app}/Contents/Frameworks/chrome_crashpad_handler sidecar_sdk`, app),
    false,
  );
  assert.equal(
    isSidecarHostArgs(`${app}/Contents/Frameworks/CustomHost --module=sidecar_sdk`, app),
    true,
  );
  assert.equal(
    isSidecarHostArgs(`${app}/Contents/Frameworks/CustomHost --plain`, app),
    false,
  );

  // classifyAntigravityProcesses 覆盖 appPaths、checkInsiders:false、custom insidersPrefix、
  // UI 角色（gpu-process/utility/helper/去重）、重复 daemon PID、BFS 各类过滤及继承 language_server 子进程
  const customApp = '/Custom/Antigravity.app';
  const result = classifyAntigravityProcesses(
    [
      // 主 UI + GPU + Utility + 两个 generic helper（验证 seenUiRoles 去重）
      { pid: 10, ppid: 1, cpu: 1.0, args: `${customApp}/Contents/MacOS/Antigravity` },
      { pid: 11, ppid: 10, cpu: 0.5, args: `${customApp}/Contents/Frameworks/Helper --type=gpu-process` },
      { pid: 12, ppid: 10, cpu: 0.3, args: `${customApp}/Contents/Frameworks/Helper --type=utility` },
      { pid: 13, ppid: 10, cpu: 0.1, args: `${customApp}/Contents/Frameworks/Helper --other-a` },
      { pid: 14, ppid: 10, cpu: 0.1, args: `${customApp}/Contents/Frameworks/Helper --other-b` },
      // 重复 PID language_server 与 sidecar
      { pid: 20, ppid: 1, cpu: 4.5, args: `${customApp}/Contents/Resources/bin/language_server --standalone` },
      { pid: 20, ppid: 1, cpu: 1.0, args: `${customApp}/Contents/Resources/bin/language_server --dup` },
      { pid: 30, ppid: 1, cpu: 0.2, args: `${customApp}/Contents/Frameworks/Worker --sidecar_sdk` },
      { pid: 30, ppid: 1, cpu: 0.2, args: `${customApp}/Contents/Frameworks/Worker --sidecar_sdk` },
      // language_server 下挂各类子进程：已存在 PID、外部进程、主 UI、Chromium helper、crashpad、普通 Resources 子进程（继承 language_server）
      { pid: 20, ppid: 20, cpu: 0.0, args: `${customApp}/Contents/Resources/bin/self-loop` },
      { pid: 21, ppid: 20, cpu: 0.0, args: '/usr/bin/sleep 10' },
      { pid: 22, ppid: 20, cpu: 0.0, args: `${customApp}/Contents/MacOS/Antigravity --child` },
      { pid: 23, ppid: 20, cpu: 0.0, args: `${customApp}/Contents/Frameworks/Helper --type=renderer` },
      { pid: 24, ppid: 20, cpu: 0.0, args: `${customApp}/Contents/Frameworks/chrome_crashpad_handler` },
      { pid: 25, ppid: 20, cpu: 0.1, args: `${customApp}/Contents/Resources/bin/sub_worker` },
      // Insiders crashpad 不得误标 insidersRunning
      { pid: 40, ppid: 1, cpu: 0.0, args: '/Alt/Insiders.app/Contents/MacOS/chrome_crashpad_handler' },
    ],
    {
      appPaths: [customApp],
      insidersPrefix: '/Alt/Insiders.app/Contents/',
      checkInsiders: true,
    },
  );
  assert.equal(result.uiRunning, true);
  assert.deepEqual(result.uiRoles, ['main', 'gpu-process', 'utility', 'helper', 'renderer']);
  assert.equal(result.insidersRunning, false);
  assert.equal(result.maxLsCpu, 4.5);
  assert.ok(result.detachedDaemons.some((d) => d.pid === 25 && d.kind === 'language_server'));

  // checkInsiders: false 时即便出现 Insiders 主进程也不置位 insidersRunning
  const disabledInsiders = classifyAntigravityProcesses(
    [{ pid: 50, ppid: 1, cpu: 0.5, args: '/Applications/Antigravity - Insiders.app/Contents/MacOS/Antigravity' }],
    { appPath: customApp, checkInsiders: false },
  );
  assert.equal(disabledInsiders.insidersRunning, false);
  assert.equal(disabledInsiders.uiRunning, false);

  // sampleAntigravityProcesses 跨平台覆盖：Windows 明确拒绝，POSIX 返回结构化分类结果
  if (process.platform === 'win32') {
    await assert.rejects(() => sampleAntigravityProcesses(), /POSIX/);
  } else {
    const live = await sampleAntigravityProcesses({ checkInsiders: false });
    assert.equal(typeof live.uiRunning, 'boolean');
    assert.ok(Array.isArray(live.detachedDaemons));
  }
});
