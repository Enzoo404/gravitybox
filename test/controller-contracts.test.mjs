import test from "node:test";
import { describe as describeContractGroup } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Controller } from "../dist/controller.js";
import { isApplicationRunning } from "../dist/discovery.js";
import { execFile } from "node:child_process";
import { EventEmitter, } from "node:events";
import { createHash } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { promisify } from "node:util";
import { CDP } from "../dist/cdp.js";
import { CdpSessionManager } from "../dist/controller/cdp-session-manager.js";
import { resolveSessionRemoteEnvironmentId } from "../dist/remote-usage-sync.js";
import { resolveHudBootContext } from "../runtime/hud-bootstrap.js";
import { resolveOpensslBin } from "./test-ipc.mjs";
import { enforceRemoteBundleCorroboration } from '../dist/controller/cdp-remote-verify.js';
import { matchMainLogRemotePort, verifyRemotePageWindow } from '../dist/ssh-context.js';

const execFileAsync = promisify(execFile);

// Fixture state and hooks are scoped to this group; child cases run serially.
describeContractGroup("连接与控制 · optimization-20261022", { concurrency: false }, async () => {
test('P0-01/P1-31：Controller 状态与错误不含未解析 backend 前缀，切语种清空旧错误并串行收敛', async () => {
  const published = [];
  const c = new Controller({
    appPath: '/tmp/gravitybox-nonexistent-app.app',
    profile: '/tmp/gravitybox-nonexistent-profile',
    hudEnabled: false,
    locale: 'zh-Hans',
    configuredLanguage: 'zh-Hans',
    onStatus: (s) => published.push(structuredClone(s)),
  });
  try {
    assert.equal(c.status.message.includes('backend.status.'), false);
    assert.notEqual(c.status.message, 'status.starting');
    assert.equal(c.status.locale, 'zh-Hans');

    c.status.errors = ['残留的旧语种错误'];
    await c.setLocale('en', 'en');
    assert.equal(c.status.locale, 'en');
    assert.deepEqual(c.status.errors, []);
    assert.equal(c.status.message.includes('backend.status.'), false);
    assert.equal(/[\u3400-\u9fff]/.test(c.status.message), false);

    await Promise.all([
      c.configureHud(false),
      c.setLocale('zh-Hans', 'zh-Hans'),
      c.setLocale('en', 'en'),
    ]);
    assert.equal(c.status.locale, 'en');
    assert.ok(published.length > 0, 'status snapshots must be published');
    assert.equal(published.every((s) => !s.message.includes('backend.status.')), true);
  } finally {
    await c.stop();
  }
});
});

function encodeWsTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function createMockCdpBrowserServer(pageUrl) {
  const receivedMethods = [];
  const sockets = new Set();
  const bootedPages = new Set();
  const server = createHttpServer((req, res) => {
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    if (req.url === '/json/version') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/mock` }));
      return;
    }
    if (req.url === '/json/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([
        {
          id: 'page-1',
          type: 'page',
          url: pageUrl,
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/page-1`,
        },
      ]));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) { socket.destroy(); return; }
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    sockets.add(socket);
    socket.on('error', () => {});
    const targetUrl = req.url || '';
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) break;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) break;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskOffset = offset;
        if (masked) offset += 4;
        if (buf.length < offset + len) break;
        const payload = Buffer.from(buf.subarray(offset, offset + len));
        if (masked) {
          const mask = buf.subarray(maskOffset, maskOffset + 4);
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
        }
        buf = buf.subarray(offset + len);
        if (opcode === 0x8) { socket.end(); break; }
        if (opcode === 0x1) {
          const msg = JSON.parse(payload.toString('utf8'));
          if (msg?.method) receivedMethods.push(msg.method);
          if (typeof msg?.id === 'number') {
            let result = {};
            if (msg.method === 'Page.getFrameTree') {
              result = { frameTree: { frame: { id: 'f1', url: pageUrl } } };
            } else if (msg.method === 'Page.createIsolatedWorld') {
              result = { executionContextId: 1 };
            } else if (msg.method === 'Page.addScriptToEvaluateOnNewDocument') {
              result = { identifier: 'reg-1' };
            } else if (msg.method === 'Runtime.evaluate') {
              const expr = String(msg.params?.expression || '');
              if (expr.includes('__GRAVITYBOX_HUD_BOOT__')) {
                bootedPages.add(targetUrl);
                result = { result: { type: 'undefined' } };
              } else if (expr.includes('document.querySelector')) {
                result = { result: { type: 'boolean', value: true } };
              } else if (expr.includes('__GRAVITYBOX_HUD_V1__')) {
                result = bootedPages.has(targetUrl)
                  ? { result: { type: 'object', value: { active: true, runtimeId: 'mock' } } }
                  : { result: { type: 'undefined' } };
              } else {
                result = { result: { type: 'undefined' } };
              }
            }
            socket.write(encodeWsTextFrame(JSON.stringify({ id: msg.id, result })));
          }
        }
      }
    });
    socket.on('close', () => sockets.delete(socket));
  });
  return {
    server,
    receivedMethods,
    async close() {
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

describeContractGroup("连接与控制 · debug-port-missing", { concurrency: false }, async () => {
  test('isApplicationRunning 拒绝对 Insiders 与无效路径返回 true', async () => {
    assert.equal(await isApplicationRunning(''), false);
    assert.equal(await isApplicationRunning('/Applications/Antigravity - Insiders.app'), false);
    assert.equal(await isApplicationRunning('/tmp/gravitybox-nonexistent-antigravity.app'), false);
  });

  test('未运行时保持 waiting；已运行但无 DevToolsActivePort 时切到 debug-port-missing 并支持中英文与恢复连接', async () => {
    const profileDir = await mkdtemp(join(tmpdir(), 'gb-debug-port-'));
    const fakeAppDir = join(profileDir, 'Antigravity.app');
    await mkdir(join(fakeAppDir, 'Contents/Resources'), { recursive: true });
    await writeFile(join(fakeAppDir, 'Contents/Resources/app.asar'), 'mock-asar');
    const keyPath = join(profileDir, 'mock-key.pem');
    const certPath = join(profileDir, 'mock-cert.pem');
    await execFileAsync(resolveOpensslBin(), [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath, '-out', certPath, '-days', '1', '-subj', '/CN=127.0.0.1',
    ]);
    const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)]);
    const httpsServer = createHttpsServer({ key, cert }, (req, res) => {
      if (req.url === '/main.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        res.end('console.log("Settings");');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><html><body></body></html>');
    });
    await new Promise((resolve) => httpsServer.listen(0, '127.0.0.1', resolve));
    const httpsPort = httpsServer.address().port;
    const pageUrl = `https://127.0.0.1:${httpsPort}/`;

    const mockServer = createMockCdpBrowserServer(pageUrl);
    await new Promise((resolve) => mockServer.server.listen(0, '127.0.0.1', resolve));
    const port = mockServer.server.address().port;

    let appRunning = false;
    let endpoint = undefined;
    let ctrl;
    try {
      ctrl = new Controller({
        appPath: fakeAppDir,
        profile: profileDir,
        hudEnabled: true,
        locale: 'zh-Hans',
        configuredLanguage: 'zh-Hans',
        isAppRunning: async () => appRunning,
        discoverEndpoint: async () => endpoint,
        inspectAppBundle: async () => ({ version: '2.33.0' }),
        verifyPage: async () => true,
        onStatus: () => {},
      });

      // 1) 未运行时保持 waiting
      await ctrl.start();
      assert.equal(ctrl.status.mode, 'waiting');
      assert.equal(ctrl.status.message, '等待 Antigravity 打开');

      // 2) 已运行但无 DevToolsActivePort 时进入 debug-port-missing（中文）
      appRunning = true;
      await ctrl.sessions.tryConnect();
      assert.equal(ctrl.status.mode, 'debug-port-missing');
      assert.equal(ctrl.status.appVersion, '2.33.0');
      assert.match(ctrl.status.message, /未开启调试端口/);

      // 3) 切换英文时维持 debug-port-missing 并切换英文提示
      await ctrl.setLocale('en', 'en');
      assert.equal(ctrl.status.mode, 'debug-port-missing');
      assert.match(ctrl.status.message, /without a debug port/i);

      // 4) 切换回中文
      await ctrl.setLocale('zh-Hans', 'zh-Hans');
      assert.equal(ctrl.status.mode, 'debug-port-missing');
      assert.match(ctrl.status.message, /未开启调试端口/);

      // 5) 模拟安全重启后写入 DevToolsActivePort 并提供真实 CDP 端点，验证自动恢复连接
      endpoint = {
        port,
        pid: process.pid,
        browserURL: `ws://127.0.0.1:${port}/devtools/browser/mock`,
        appVersion: '2.33.0',
      };
      await writeFile(join(profileDir, 'DevToolsActivePort'), `${port}\n/devtools/browser/mock\n`);
      for (let i = 0; i < 200; i++) {
        if (
          mockServer.receivedMethods.includes('Target.setDiscoverTargets') &&
          ctrl.status.windows === 1 &&
          ctrl.status.mode === 'connected'
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(mockServer.receivedMethods.includes('Target.setDiscoverTargets'), true);
      assert.equal(ctrl.status.windows, 1);
      assert.equal(ctrl.status.mode, 'connected');
    } finally {
      await ctrl?.stop();
      await mockServer.close();
      httpsServer.closeAllConnections?.();
      await new Promise((resolve) => httpsServer.close(() => resolve()));
      await rm(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  test('hasRunningAgentTask 返回 checked 标记，仅认准真实生成/流式信号并排除弹窗 Cancel、后台行 Stop 与残留 codicon-loading', async () => {
    const ctrl = new Controller({
      appPath: '/Applications/Antigravity.app',
      profile: '/tmp/unused',
      hudEnabled: false,
      onStatus: () => {},
    });
    // 无已连接页面时返回 { busy: false, checked: false }
    const noPageRes = await ctrl.hasRunningAgentTask();
    assert.deepEqual(noPageRes, { busy: false, checked: false });

    let evaluatedExpr = '';
    ctrl.pages.set('mock-page', {
      targetId: 'mock-page',
      contextId: 1,
      cdp: {
        evaluate: async (expr) => {
          evaluatedExpr = expr;
          return { busy: false, checked: true };
        },
      },
    });
    const idleRes = await ctrl.hasRunningAgentTask();
    assert.deepEqual(idleRes, { busy: false, checked: true });
    assert.equal(evaluatedExpr.includes('.codicon-loading'), false, '不得再将历史残留 .codicon-loading 判为运行中');
    assert.equal(evaluatedExpr.includes('input-cancel-button'), true, '必须认准输入框取消按钮 input-cancel-button');
    assert.equal(evaluatedExpr.includes('running-row'), true, '必须排除后台任务行 running-row 中的普通 Stop 按钮');
  });

  test('P1-47: probeRemoteSessions 遇到 RPC 异常时复位 probing 不中断批次；maintenancePreflight 容错已关页', async () => {
    const mockEndpoint = { port: 19222, pid: process.pid, browserURL: 'ws://127.0.0.1:19222', appVersion: '2.34.0' };
    const ctrl = new Controller({
      appPath: '/Applications/Antigravity.app',
      profile: '/tmp/gb-p1-47-profile',
      discoverEndpoint: async () => mockEndpoint,
      onStatus: () => {},
    });

    let maintenanceEvalCalls = 0;
    const throwingSession = {
      targetId: 'ssh-page-1',
      url: 'https://127.0.0.1:19001/c/_new',
      contextId: 11,
      sourceKind: 'remote',
      remoteKey: 'remote-err-1',
      environmentId: 'ssh:err-host',
      hostLabel: 'err-host',
      detaching: false,
      lastFocusedAt: Date.now(),
      rpcClient: {
        probeUserAndQuota: async () => {
          throw new Error('synthetic rpc transport crash');
        },
      },
      cdp: {
        evaluate: async (expr) => {
          if (String(expr).includes('role="dialog"')) {
            maintenanceEvalCalls += 1;
            throw new Error('target closed');
          }
          return { busy: false, checked: true };
        },
      },
    };
    ctrl.pages.set('ssh-page-1', throwingSession);

    const snapshots = await ctrl.probeRemoteSessions({ force: true });
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0].probing, false, 'RPC 抛错后 probing 必须复位为 false');
    assert.equal(snapshots[0].lastError, 'rpc_error');

    // maintenancePreflight: 真正进入逐页 maintenanceState 校验并容错已关闭页面抛错
    ctrl.endpoint = mockEndpoint;
    const preflight = await ctrl.maintenancePreflight();
    assert.equal(preflight.ok, true);
    assert.equal(preflight.pid, process.pid);
    assert.equal(maintenanceEvalCalls, 1, '必须实际调用 maintenanceState 并容错抛错');
  });

  test('D5-2: probeRemoteSessions 在并发升级探测时循环重检 existingInFlight，不产生重复 RPC', async () => {
    const ctrl = new Controller({
      appPath: '/tmp/gb-d5-2-nonexistent.app',
      profile: '/tmp/gb-d5-2-profile',
      discoverEndpoint: async () => undefined,
      isAppRunning: async () => false,
      onStatus: () => {},
    });
    const probeCalls = [];
    let resolveFirstProbe;
    let resolveSecondProbe;
    let callIdx = 0;
    const remoteSession = {
      targetId: 'ssh-race-1',
      url: 'https://127.0.0.1:19003/c/_new',
      contextId: 21,
      sourceKind: 'remote',
      remoteKey: 'remote-race-key',
      environmentId: 'ssh:race-host',
      hostLabel: 'race-host',
      detaching: false,
      lastFocusedAt: Date.now(),
      rpcClient: {
        probeUserAndQuota: ({ includeQuota }) => {
          callIdx += 1;
          probeCalls.push({ callIdx, includeQuota });
          if (callIdx === 1) {
            return new Promise((resolve) => {
              resolveFirstProbe = () => resolve({
                ok: true,
                data: { email: 'user@example.invalid', name: 'Tester', tier: 'pro', accountType: 'standard' },
              });
            });
          }
          return new Promise((resolve) => {
            resolveSecondProbe = () => resolve({
              ok: true,
              data: {
                email: 'user@example.invalid',
                name: 'Tester',
                tier: 'pro',
                accountType: 'standard',
                quota: { models: [], last_updated: Date.now() },
              },
            });
          });
        },
      },
      cdp: { evaluate: async () => undefined, close: () => {} },
    };
    ctrl.pages.set('ssh-race-1', remoteSession);

    const waitForProbeCalls = async (expectedCount, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (probeCalls.length < expectedCount) {
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for probeCalls >= ${expectedCount} (actual=${probeCalls.length})`);
        }
        await new Promise((r) => setTimeout(r, 5));
      }
    };

    try {
      const p1 = ctrl.probeRemoteSessions({ includeQuota: false, force: true });
      await waitForProbeCalls(1);

      const p2 = ctrl.probeRemoteSessions({ includeQuota: true });
      const p3 = ctrl.probeRemoteSessions({ includeQuota: true });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(probeCalls.length, 1, '首轮探测进行中时并发调用必须等待 existingInFlight');

      resolveFirstProbe();
      await p1;
      await waitForProbeCalls(2);
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(probeCalls.length, 2, '多个等待 includeQuota:true 的并发调用必须复用同一轮升级探测，禁止重复 RPC');
      assert.equal(probeCalls[1].includeQuota, true);

      resolveSecondProbe();
      await Promise.all([p2, p3]);
    } finally {
      await ctrl.stop();
    }
  });

  test('D5-3: fetchRemoteBundleHashViaCdp 拒绝 0 与负数等非正整数 contextId', async () => {
    const { fetchRemoteBundleHashViaCdp } = await import('../dist/controller/remote-bundle-verify.js');
    let evalCalls = 0;
    for (const badCtxId of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(() =>
        fetchRemoteBundleHashViaCdp(
          {
            evaluate: async () => {
              evalCalls += 1;
              return { hash: '0'.repeat(64), bytes: 1 };
            },
          },
          badCtxId
        )
      );
    }
    assert.equal(evalCalls, 0);
  });

  test('D6-1: 纯 HUD 独立注入与按需热开关（observeOnly <-> hud）', async () => {
    const ctrl = new Controller({
      appPath: '/tmp/gb-d6-1-nonexistent.app',
      profile: '/tmp/gb-d6-1-profile',
      hudEnabled: true,
      fixture: { port: 19999, origin: 'http://127.0.0.1:19999' },
      discoverEndpoint: async () => undefined,
      isAppRunning: async () => false,
      onStatus: () => {},
    });
    ctrl.hudRuntime = '/*__HUD_RUNTIME_MARKER__*/';
    ctrl.hudRuntimeId = 'hud-v1';

    const evaluated = [];
    const registeredScripts = [];
    let hudMounted = false;
    const session = {
      targetId: 'page-d6-1',
      url: 'http://127.0.0.1:19999/fixture',
      contextId: 33,
      navigationGeneration: 0,
      sourceKind: 'local',
      detaching: false,
      updateChain: Promise.resolve(),
      cdp: {
        send: async (method, params) => {
          if (method === 'Page.getFrameTree') {
            return { frameTree: { frame: { id: 'main', url: 'http://127.0.0.1:19999/fixture' } } };
          }
          if (method === 'Page.createIsolatedWorld') {
            return { executionContextId: 33 };
          }
          if (method === 'Page.addScriptToEvaluateOnNewDocument') {
            registeredScripts.push(params.source);
            return { identifier: `reg-${registeredScripts.length}` };
          }
          return {};
        },
        evaluate: async (expr) => {
          evaluated.push(expr);
          if (expr.includes('/*__HUD_RUNTIME_MARKER__*/')) hudMounted = true;
          if (expr.includes('__GRAVITYBOX_HUD_V1__?.dispose')) hudMounted = false;
          if (expr.includes('globalThis.__GRAVITYBOX_HUD_V1__ ? { active:')) {
            return hudMounted ? { active: true, runtimeId: 'hud-v1' } : null;
          }
          return true;
        },
        close: () => {},
      },
    };
    ctrl.pages.set('page-d6-1', session);

    try {
      // 1. 纯 HUD 挂载：仅注入 hud-runtime
      await ctrl.queueBootstrap(session, false);
      assert.equal(hudMounted, true, '开启 HUD 必须挂载独立 hud-runtime');
      assert.equal(
        evaluated.some((e) => e.includes('/*__HUD_RUNTIME_MARKER__*/') && e.includes('__GRAVITYBOX_HUD_BOOT__')),
        true,
        '必须通过 __GRAVITYBOX_HUD_BOOT__ 注入独立 hud-runtime'
      );

      // 2. configureHud(false)：卸载 HUD，且新文档注册不再带 hud-runtime
      evaluated.length = 0;
      registeredScripts.length = 0;
      await ctrl.configureHud(false);
      assert.equal(hudMounted, false, '关闭 HUD 后必须卸载 HUD 实例');

      // 3. configureHud(true)：按需补注 hud-runtime
      evaluated.length = 0;
      registeredScripts.length = 0;
      await ctrl.configureHud(true);
      assert.equal(hudMounted, true, '重新开启 HUD 必须按需补注 hud-runtime');
      assert.equal(
        evaluated.some((e) => e.includes('/*__HUD_RUNTIME_MARKER__*/')),
        true,
        '开启 HUD 必须注入 hud-runtime.js'
      );
    } finally {
      ctrl.pages.clear();
      await ctrl.stop();
    }
  });

  test('D6-2: PreflightProbe 在无汉化引擎时仍拦截未发送草稿，且底座/HUD/预检与汉化模块零耦合', async () => {
    const { MAINTENANCE_PREFLIGHT_PROBE_SCRIPT } = await import('../dist/controller/preflight-probe.js');
    const vm = await import('node:vm');

    // 1. 构造无 __GRAVITYBOX_ENGINE_V1__ 的 DOM 沙箱，验证存在未发送草稿时返回 busy=true
    const makeDomSandbox = ({ draftValue }) => {
      const textarea = {
        type: 'textarea',
        readOnly: false,
        disabled: false,
        value: draftValue,
        textContent: '',
        getClientRects: () => [{ width: 200, height: 40 }],
        getAttribute: () => '',
        closest: () => null,
      };
      const sandbox = {
        document: {
          querySelectorAll: (sel) => (sel.includes('textarea') ? [textarea] : []),
        },
        getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
      };
      sandbox.globalThis = sandbox;
      return sandbox;
    };

    const busyState = vm.runInNewContext(MAINTENANCE_PREFLIGHT_PROBE_SCRIPT, makeDomSandbox({ draftValue: 'unsent draft' }));
    assert.equal(busyState.busy, true, '无 __GRAVITYBOX_ENGINE_V1__ 时必须识别未发送草稿');
    assert.equal(busyState.draft, true);

    const idleState = vm.runInNewContext(MAINTENANCE_PREFLIGHT_PROBE_SCRIPT, makeDomSandbox({ draftValue: '   ' }));
    assert.equal(idleState.busy, false, '空白草稿且无弹窗/流式时应放行维护预检');

    // 2. 验证核心模块单向隔离：CDP 底座、HUD、SSH 注册表、预检探针均不得 import 汉化领域模块
    for (const rel of [
      'src/controller/cdp-session-manager.ts',
      'src/controller/hud-coordinator.ts',
      'src/controller/preflight-probe.ts',
      'src/controller/remote-session-registry.ts',
    ]) {
      const src = await readFile(join(process.cwd(), rel), 'utf8');
      assert.doesNotMatch(
        src,
        /from ['"]\.\.?\/(?:localization-coordinator|bundle-cache|bundle|coverage|deep-scan|dictionary|candidates|plugin-catalog)\.js['"]/,
        `${rel} 不得依赖汉化/词典/扫包模块`
      );
    }
  });

  test('D6-7: PreflightProbe 官方 DOM 选择器清单与 hud-dom-selectors.js 关键信号同步防漂移', async () => {
    const { PREFLIGHT_ANTIGRAVITY_DOM_SELECTORS } = await import('../dist/controller/preflight-probe.js');
    const { ANTIGRAVITY_DOM_SELECTORS } = await import('../runtime/hud-dom-selectors.js');

    assert.equal(
      PREFLIGHT_ANTIGRAVITY_DOM_SELECTORS.idleStatusText,
      ANTIGRAVITY_DOM_SELECTORS.subagent.idleStatusText,
      'idle-status-text 选择器必须与 hud-dom-selectors.js 保持一致'
    );
    for (const token of [
      '[data-testid="input-cancel-button"]',
      '[data-testid="agent-loading"]',
      '[data-state="streaming"]',
      '[data-streaming="true"]',
    ]) {
      assert.ok(
        PREFLIGHT_ANTIGRAVITY_DOM_SELECTORS.foregroundTurnSignals.includes(token),
        `PreflightProbe 缺失前台流式信号 ${token}`
      );
      assert.ok(
        ANTIGRAVITY_DOM_SELECTORS.activity.foregroundTurnSignals.includes(token),
        `hud-dom-selectors.js 缺失前台流式信号 ${token}`
      );
    }
    for (const marker of [
      '[data-testid="running-subagent-steps-toggle"]',
      '[data-testid="running-subagent-browser-steps"]',
      '[data-testid="browser-subagent-thinking"]',
    ]) {
      assert.ok(
        PREFLIGHT_ANTIGRAVITY_DOM_SELECTORS.foregroundTurnSignals.includes(marker),
        `PreflightProbe 缺失子智能体运行信号 ${marker}`
      );
      assert.ok(
        ANTIGRAVITY_DOM_SELECTORS.subagent.activeMarkers.includes(marker),
        `hud-dom-selectors.js 缺失子智能体运行信号 ${marker}`
      );
    }
    assert.ok(PREFLIGHT_ANTIGRAVITY_DOM_SELECTORS.composerBoundary.includes(ANTIGRAVITY_DOM_SELECTORS.composer.inputBox));
    assert.ok(PREFLIGHT_ANTIGRAVITY_DOM_SELECTORS.composerBoundary.includes(ANTIGRAVITY_DOM_SELECTORS.composer.surfaceComposer));
    assert.ok(ANTIGRAVITY_DOM_SELECTORS.composer.attachmentChipBoundary.includes('[data-testid*="attachment"]'));
    assert.ok(PREFLIGHT_ANTIGRAVITY_DOM_SELECTORS.attachmentChipBoundary.includes('[data-testid*="attachment"]'));
  });

  test('D6-9: 连通态与 HUD 态正交状态派生契约', async () => {
    const { deriveOrthogonalStatusStates } = await import('../dist/controller.js');

    // 1. 已连接 + HUD 开启
    const connectedHud = deriveOrthogonalStatusStates({
      mode: 'connected',
      windows: 1,
      hudEnabled: true,
    });
    assert.deepEqual(connectedHud, {
      connectionState: 'connected',
      hudState: 'active',
    });

    // 2. 等待应用 + HUD 关闭
    const waitingIdle = deriveOrthogonalStatusStates({
      mode: 'waiting',
      windows: 0,
      hudEnabled: false,
    });
    assert.deepEqual(waitingIdle, {
      connectionState: 'waiting_app',
      hudState: 'disabled',
    });

    // 3. debug-port-missing 优先级高于窗口计数
    const debugMissing = deriveOrthogonalStatusStates({
      mode: 'debug-port-missing',
      windows: 0,
      hudEnabled: true,
    });
    assert.deepEqual(debugMissing, {
      connectionState: 'debug_port_missing',
      hudState: 'idle',
    });
  });
});

describeContractGroup("连接与控制 · cdp-isolated-world & remote-origin", { concurrency: false }, () => {
  test('6-01: CDP 拒绝双参 undefined/非法 contextId，且导航清上下文后启动脚本绝不落入 Main World', async () => {
    const cdp = new CDP('ws://127.0.0.1:9222/devtools/page/1');
    let sentCalls = [];
    cdp.send = async (method, params) => {
      sentCalls.push({ method, params });
      return { result: { value: true } };
    };

    await assert.rejects(
      () => cdp.evaluate('globalThis.__TEST__ = 1', undefined),
      /连接|closed|disconnect/i,
      '显式双参传入 undefined contextId 必须被拒绝',
    );
    await assert.rejects(
      () => cdp.evaluateIsolated('globalThis.__TEST__ = 1', 0),
      /连接|closed|disconnect/i,
      'evaluateIsolated 必须拒绝非正整数 contextId',
    );
    assert.equal(sentCalls.length, 0, '被拒绝的调用不得发出任何 Runtime.evaluate');

    const mockCdp = new EventEmitter();
    const evalCalls = [];
    mockCdp.send = async (method, params = {}) => {
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main-frame', url: 'http://127.0.0.1:43123/chat' } } };
      }
      if (method === 'Page.createIsolatedWorld') {
        return { executionContextId: 42 };
      }
      if (method === 'Runtime.evaluate') {
        evalCalls.push(params);
        if (String(params.expression).includes('__GRAVITYBOX_HUD_V1__')) {
          mockCdp.emit('Runtime.executionContextsCleared', {});
          return { result: { value: null } };
        }
        return { result: { value: { active: false } } };
      }
      if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        return { identifier: 'reg-1' };
      }
      return {};
    };
    mockCdp.evaluateIsolated = async (expression, contextId) => {
      if (typeof contextId !== 'number' || !Number.isSafeInteger(contextId) || contextId <= 0) {
        throw new Error('invalid contextId');
      }
      const res = await mockCdp.send('Runtime.evaluate', { expression, contextId, returnByValue: true, awaitPromise: true });
      return res.result?.value;
    };
    mockCdp.evaluate = mockCdp.evaluateIsolated;
    mockCdp.close = () => {};

    const controller = new Controller({
      appPath: '/Applications/Antigravity.app',
      profile: '/tmp/unused-profile',
      stateDir: '/tmp/unused-state',
      hudEnabled: true,
      fixture: { origin: 'http://127.0.0.1:43123' },
      onStatus: () => {},
    });
    const session = {
      cdp: mockCdp,
      targetId: 'page-1',
      navigationGeneration: 0,
      url: 'http://127.0.0.1:43123/chat',
      updateChain: Promise.resolve(),
    };
    controller.pages.set('page-1', session);
    mockCdp.on('Runtime.executionContextsCleared', () => {
      session.navigationGeneration = (session.navigationGeneration ?? 0) + 1;
      session.contextId = undefined;
    });

    await controller.queueBootstrap(session, false);
    for (const params of evalCalls) {
      assert.equal(typeof params.contextId, 'number', 'Runtime.evaluate 不得省略 contextId');
      assert.ok(Number.isSafeInteger(params.contextId) && params.contextId > 0);
    }
    assert.equal(evalCalls.some(p => String(p.expression).includes('__GRAVITYBOX_HUD_BOOT__')), false);
  });

  test('B02-03: hud-bootstrap.js 必须在子 frame 拒绝挂载', () => {
    const prevWindow = globalThis.window;
    const prevLocation = globalThis.location;
    try {
      globalThis.window = { self: { id: 'sub' }, top: { id: 'top' } };
      globalThis.location = { origin: 'http://127.0.0.1:9222', pathname: '/' };
      const hudRes = resolveHudBootContext();
      assert.equal(hudRes.allowed, false, 'hud-bootstrap.js 必须在子 frame 拒绝挂载');
    } finally {
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
      if (prevLocation === undefined) delete globalThis.location;
      else globalThis.location = prevLocation;
    }
  });

  test('B02-04: SSH 窗口在同一 targetId 下换源时必须失效旧身份并重新验证生成新 remoteKey/hostLabel/environmentId', async () => {
    let verifyCalls = 0;
    const originChangedCalls = [];
    const contextClearedCalls = [];
    const queuedBootstraps = [];
    let currentVerifyHost = 'alpha.example.internal';

    const mgr = new CdpSessionManager({
      appPath: '/Applications/Antigravity.app',
      profile: '/tmp/profile',
      verifyRemoteWindow: async ({ url }) => {
        verifyCalls += 1;
        const origin = new URL(url).origin;
        return {
          status: 'verified',
          identity: {
            kind: 'remote',
            remoteKey: `ssh:${currentVerifyHost}@${origin}`,
            hostLabel: currentVerifyHost,
            origin,
            verifiedBy: 'process',
          },
        };
      },
      getStatus: () => ({
        schema: 1,
        mode: 'connected',
        message: '',
        windows: 1,
        errors: [],
        rssMB: 0,
        updatedAt: '',
        pid: 1,
      }),
      isObserveOnly: () => false,
      isDormant: () => false,
      isHudEnabled: () => false,
      getBootScript: () => '/*boot*/',
      onEndpointConnected: async () => {},
      onTargetAttached: async () => {},
      onTargetDetached: () => {},
      onTargetContextCleared: id => contextClearedCalls.push(id),
      onTargetOriginChanged: (id, origin) => originChangedCalls.push({ id, origin }),
      onHudBridgeBinding: () => {},
      onQueueBootstrap: async s => {
        queuedBootstraps.push({ url: s.url, remoteKey: s.remoteKey, hostLabel: s.hostLabel, environmentId: s.environmentId });
      },
      onSyncCompleted: () => {},
      publish: () => {},
      t: k => k,
    });

    mgr.endpoint = {
      port: 9222,
      pid: 12345,
      appVersion: '2.38.0',
      appPath: '/Applications/Antigravity.app',
      browserURL: 'ws://127.0.0.1:9222/devtools/browser/mock',
    };

    const listeners = new Map();
    const fakeCdp = {
      send: async method => {
        if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'reg-new' };
        return {};
      },
      on: (evt, fn) => listeners.set(evt, fn),
      close: () => {},
    };

    const session = {
      cdp: fakeCdp,
      targetId: 'target-ssh-1',
      contextId: 101,
      navigationGeneration: 0,
      url: 'https://127.0.0.1:41001/',
      updateChain: Promise.resolve(),
      sourceKind: 'remote',
      verifiedOrigin: 'https://127.0.0.1:41001',
      remoteKey: 'ssh:alpha.example.internal@https://127.0.0.1:41001',
      environmentId: 'ssh:alpha.example.internal',
      hostLabel: 'alpha.example.internal',
      lastFocusedAt: Date.now(),
    };
    mgr.pages.set('target-ssh-1', session);
    mgr.remoteRegistry.upsertConnectedRemoteSession(session);

    currentVerifyHost = 'beta.example.internal';
    const reverified = await mgr.reverifyRemoteOriginChange(session, 'https://127.0.0.1:42002/');
    assert.equal(reverified, true);
    assert.equal(verifyCalls, 1);
    assert.equal(session.verifiedOrigin, 'https://127.0.0.1:42002');
    assert.equal(session.hostLabel, 'beta.example.internal');
    assert.equal(session.remoteKey, 'ssh:beta.example.internal@https://127.0.0.1:42002');
    assert.equal(
      session.environmentId,
      resolveSessionRemoteEnvironmentId({
        hostLabel: 'beta.example.internal',
        remoteKey: 'ssh:beta.example.internal@https://127.0.0.1:42002',
      })
    );
    assert.notEqual(
      session.environmentId,
      resolveSessionRemoteEnvironmentId({
        hostLabel: 'alpha.example.internal',
        remoteKey: 'ssh:alpha.example.internal@https://127.0.0.1:41001',
      })
    );
    assert.equal(
      mgr.remoteRegistry.remoteSessions.get('ssh:alpha.example.internal@https://127.0.0.1:41001')?.state,
      'disconnected',
      '旧主机身份必须立即标记为 disconnected'
    );
    assert.equal(
      mgr.remoteRegistry.remoteSessions.get('ssh:beta.example.internal@https://127.0.0.1:42002')?.state,
      'connected',
      '新主机身份必须建立并处于 connected 状态'
    );
    assert.ok(originChangedCalls.some(c => c.origin === 'https://127.0.0.1:42002'));
    assert.ok(contextClearedCalls.includes('target-ssh-1'));

    mgr.deps.verifyRemoteWindow = async () => ({ status: 'rejected', reason: 'not_ssh_kind' });
    const rejected = await mgr.reverifyRemoteOriginChange(session, 'https://127.0.0.1:43003/');
    assert.equal(rejected, false);
    assert.equal(mgr.pages.has('target-ssh-1'), false);
    assert.equal(session.detaching, true);
  });

  test('P0-5: CDP -32000 context error propagation recognition', async () => {
    const { isStaleCdpContextError } = await import('../dist/cdp.js');
    const err = Object.assign(new Error('调试请求失败 (-32000)'), {
      cdpCode: -32000,
      cdpMessage: 'Cannot find context with specified id',
    });
    assert.equal(isStaleCdpContextError(err), true);
    assert.equal(isStaleCdpContextError(new Error('调试请求失败 (-32000)')), false);
  });
});

test('生产控制器不探测或挂载主进程 Inspector', async () => {
  let requests = 0;
  const server = createHttpServer((_request, response) => {
    requests++;
    response.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const controller = new Controller({
    appPath: '/nonexistent',
    profile: '/tmp/nonexistent-gravitybox-profile',
    inspectPort: server.address().port,
    onStatus: () => {},
  });
  try {
    await controller.start();
    assert.equal(requests, 0);
  } finally {
    await controller.stop();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('BIH-01: forbids SSH Host fallback log upgrade, degrades without mainLogSinceMs, and always enforces /main.js check', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-bih01-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const fakeLogPath = join(dir, 'main.log');
  await writeFile(
    fakeLogPath,
    '2026-12-25 06:00:00.000 [info] [SSH] Connected to prod-db-server at http://127.0.0.1:45678/\n',
    'utf8',
  );

  // Generic 'SSH Host' fallback must NEVER match main.log even with fresh sinceMs
  assert.equal(
    await matchMainLogRemotePort('45678', 'SSH Host', {
      logPath: fakeLogPath,
      sinceMs: Date.parse('2026-12-25T05:00:00'),
    }),
    false,
  );
  // Invalid/non-positive sinceMs must be rejected
  assert.equal(await matchMainLogRemotePort('45678', 'prod-db-server', { logPath: fakeLogPath, sinceMs: 0 }), false);

  const spoofedCdp = {
    async evaluate() {
      return { ready: true, kind: 'ssh', currentHost: '' };
    },
    async send(method) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame-1' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 42 };
      return {};
    },
  };
  const mockExecFile = async () => ({
    stdout: '1001 1000 /usr/bin/ssh -D 127.0.0.1:59999 -N other-legit-host\n',
    stderr: '',
  });

  const vSpoof = await verifyRemotePageWindow({
    appVersion: '2.43.1',
    antigravityPid: 1000,
    url: 'http://127.0.0.1:45678/',
    cdp: spoofedCdp,
    browserContextId: 'ctx-isolated-spoof',
    localBrowserContextIds: new Set(['ctx-local-main']),
    deps: { execFile: mockExecFile, logPath: fakeLogPath, mainLogSinceMs: Date.parse('2026-12-25T05:00:00') },
  });
  assert.equal(vSpoof.status, 'verified');
  assert.equal(vSpoof.identity.verifiedBy, 'process', 'empty currentHost fallback must stay process');

  let bundleCalls = 0;
  const host = {
    verifyRemoteBundle: async () => {
      bundleCalls += 1;
      return false;
    },
  };
  const enforced = await enforceRemoteBundleCorroboration(host, vSpoof, spoofedCdp, '2.43.1');
  assert.deepEqual(enforced, { status: 'pending', reason: 'bridge_not_ready' });
  assert.equal(bundleCalls, 1);

  // Even an authentic 'process+log' identity must still undergo /main.js SHA-256 verification
  const vLogMatched = await verifyRemotePageWindow({
    appVersion: '2.43.1',
    antigravityPid: 1000,
    url: 'http://127.0.0.1:45678/',
    cdp: { ...spoofedCdp, evaluate: async () => ({ ready: true, kind: 'ssh', currentHost: 'prod-db-server' }) },
    browserContextId: 'ctx-isolated-real',
    localBrowserContextIds: new Set(['ctx-local-main']),
    deps: { execFile: mockExecFile, logPath: fakeLogPath, mainLogSinceMs: Date.parse('2026-12-25T05:00:00') },
  });
  assert.equal(vLogMatched.status, 'verified');
  assert.equal(vLogMatched.identity.verifiedBy, 'process+log');

  let bundleCalls2 = 0;
  const enforced2 = await enforceRemoteBundleCorroboration(
    {
      verifyRemoteBundle: async () => {
        bundleCalls2 += 1;
        return false;
      },
    },
    vLogMatched,
    spoofedCdp,
    '2.43.1',
  );
  assert.deepEqual(enforced2, { status: 'pending', reason: 'bridge_not_ready' });
  assert.equal(bundleCalls2, 1, 'process+log must still verify /main.js SHA-256');
});

test('P1-17: RemoteBundleVerifier 严格比对本机 /main.js SHA-256 并拒绝未命中远端哈希', async () => {
  const { RemoteBundleVerifier } = await import('../dist/controller/remote-bundle-verify.js');
  const localHash = 'a'.repeat(64);
  const foreignHash = 'b'.repeat(64);
  let cachedSha;
  const verifier = new RemoteBundleVerifier({
    getLocalOrigins: () => ['http://127.0.0.1:19999'],
    getCachedLocalBundleSha: () => cachedSha,
    setCachedLocalBundleSha: (sha) => { cachedSha = sha; },
    fetchLocalSha: async () => localHash,
    fetchRemoteHash: async (_cdp, ctxId) => ({ hash: ctxId === 1 ? localHash : foreignHash, bytes: 1024 }),
  });
  const fakeCdp = { evaluate: async () => ({}) };
  assert.equal(await verifier.verifyRemoteBundleHash(fakeCdp, 1), true);
  assert.equal(cachedSha, localHash);
  assert.equal(await verifier.verifyRemoteBundleHash(fakeCdp, 2), false);
  verifier.clear();
});
