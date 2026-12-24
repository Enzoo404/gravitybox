import test from "node:test";
import { describe as describeContractGroup } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BundleCache } from "../dist/bundle-cache.js";
import { Controller } from "../dist/controller.js";
import { dictionaryFromEntries } from "../dist/dictionary.js";
import { isApplicationRunning } from "../dist/discovery.js";
import { execFile, spawn } from "node:child_process";
import { EventEmitter, } from "node:events";
import { createHash } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import vm from "node:vm";
import { CDP } from "../dist/cdp.js";
import { LocalizationCoordinator } from "../dist/controller/localization-coordinator.js";
import { CdpSessionManager } from "../dist/controller/cdp-session-manager.js";
import { resolveSessionRemoteEnvironmentId } from "../dist/remote-usage-sync.js";
import { resolveHudBootContext } from "../runtime/hud-bootstrap.js";
import { resolveOpensslBin, sendBackendRpc, stopBackendChild, waitForBackendReady } from "./test-ipc.mjs";

const execFileAsync = promisify(execFile);

// Fixture state and hooks are scoped to this group; child cases run serially.
describeContractGroup("连接与控制 · evolution", { concurrency: false }, async () => {
test('连接缓存不保留源字符串，同实例复用；文件、进程、版本或来源变化重新计算',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'gravity-cache-'));try{
    const appDir=join(dir,'Antigravity.app');
    await mkdir(join(appDir,'Contents/Resources'),{recursive:true});await writeFile(join(appDir,'Contents/Resources/app.asar'),'first');
    let reads=0;const fetcher=async()=>{await new Promise(r=>setTimeout(r,10));return {hash:`hash-${++reads}`,source:'example',bytes:7};};const cache=new BundleCache();
    const first=await Promise.all([cache.read(appDir,1,'2.23.1','http://127.0.0.1:1',fetcher),cache.read(appDir,1,'2.23.1','http://127.0.0.1:1',fetcher)]);assert.equal(first.filter(r=>!r.cacheHit).length,1);assert.equal(reads,1);
    const hit=await cache.read(appDir,1,'2.23.1','http://127.0.0.1:1',fetcher);assert.equal(hit.source,undefined);assert.equal(reads,1);
    await cache.read(appDir,2,'2.23.1','http://127.0.0.1:1',fetcher);assert.equal(reads,2);
    await cache.read(appDir,2,'2.24.0','http://127.0.0.1:1',fetcher);assert.equal(reads,3);
    await cache.read(appDir,2,'2.24.0','http://127.0.0.1:2',fetcher);assert.equal(reads,4);
    await writeFile(join(appDir,'Contents/Resources/app.asar'),'changed size');await cache.read(appDir,2,'2.24.0','http://127.0.0.1:2',fetcher);assert.equal(reads,5);
  }finally{await rm(dir,{recursive:true,force:true});}
});
test('未知指纹仅使用保守页面策略，受验证版本保留完整规则',()=>{
  const c=new Controller({appPath:'/Applications/Antigravity.app',profile:'/tmp/unused',dictionary:dictionaryFromEntries({Settings:'设置'}),onStatus:()=>{}});
  c.status.appVersion='2.23.2';c.status.bundleSha256='new';
  const bootSrc=c.boot('http://127.0.0.1:1234/');
  const bootMatch=bootSrc.match(/globalThis\.__GRAVITYBOX_BOOT__=(\{[^\n]*\});/);
  assert.ok(bootMatch,'boot 脚本应包含 __GRAVITYBOX_BOOT__ 载荷');
  assert.equal(JSON.parse(bootMatch[1]).conservative,true);
  assert.match(bootSrc,/^if\(typeof window==='undefined'\|\|window\.self===window\.top\)\{/,'boot 脚本应在子 iframe 中短路跳过词典驻留');
  c.status.appVersion='2.23.1';c.status.bundleSha256='ad12ecf66061edab6a3835d1360e1bad50787bc7b2f2c9d86568281360864696';assert.match(c.boot('http://127.0.0.1:1234/'),/"conservative":false/);
});
});

// Fixture state and hooks are scoped to this group; child cases run serially.
describeContractGroup("连接与控制 · optimization-20261022", { concurrency: false }, async () => {
const pause=ms=>new Promise(r=>setTimeout(r,ms));
const fixture=async fn=>{const dir=await mkdtemp(join(tmpdir(),'gb-opt-'));try{return await fn(dir);}finally{await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:50});}};

const stop=(child)=>stopBackendChild(child);
const rpc=(dir,p)=>sendBackendRpc(dir,p);
const ready=(dir)=>waitForBackendReady(dir);

test('已暂停的汉化在重新启动时保持暂停，不为更新自动注入目标应用',()=>fixture(async dir=>{
 await writeFile(join(dir,'runtime-preferences.json'),JSON.stringify({translationEnabled:false,hudEnabled:false}));
 const child=spawn(process.execPath,['dist/main.js','--state-dir',dir,'--app','/nonexistent','--profile',dir,'--home-dir',dir,'--app-support-dir',dir,'--gemini-dir',dir],{stdio:'ignore',env:{...process.env,GRAVITYBOX_PROBE_LS:'false'}});
 try{await ready(dir);let status;for(let i=0;i<100;i++){status=await rpc(dir,{command:'status',includeTasks:false});if(status.status.mode==='paused')break;await pause(20);}assert.equal(status.status.mode,'paused');assert.equal(status.status.windows,0);assert.equal(JSON.parse(await readFile(join(dir,'runtime-preferences.json'),'utf8')).translationEnabled,false);}finally{await stop(child);}
}));

test('P0-01/P1-31：Controller 状态与错误不含未解析 backend 前缀，切语种清空旧错误并串行收敛', async () => {
  const published = [];
  const c = new Controller({
    appPath: '/tmp/gravitybox-nonexistent-app.app',
    profile: '/tmp/gravitybox-nonexistent-profile',
    dictionary: dictionaryFromEntries({ Settings: '设置' }),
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
    await c.setLocale('en', 'en', { hasTargetDictionary: false });
    assert.equal(c.status.locale, 'en');
    assert.equal(c.status.mode, 'paused');
    assert.deepEqual(c.status.errors, []);
    assert.equal(c.status.message.includes('backend.status.'), false);
    assert.notEqual(c.status.message, 'status.paused');
    assert.equal(/[\u3400-\u9fff]/.test(c.status.message), false);

    await Promise.all([
      c.configureShortcut(false),
      c.pause(),
      c.configureHud(false),
      c.setLocale('zh-Hans', 'zh-Hans', { hasTargetDictionary: false }),
      c.setLocale('en', 'en', { hasTargetDictionary: false }),
    ]);
    assert.equal(c.status.locale, 'en');
    assert.equal(c.status.mode, 'paused');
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

function createMockCdpBrowserServer(pageUrl, dictVersion) {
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
              if (expr.includes('globalThis.__GRAVITYBOX_BOOT__=')) {
                bootedPages.add(targetUrl);
                result = { result: { type: 'undefined' } };
              } else if (expr.includes('document.querySelector')) {
                result = { result: { type: 'boolean', value: true } };
              } else if (expr === 'globalThis.__GRAVITYBOX_ENGINE_V1__?.state()') {
                result = bootedPages.has(targetUrl)
                  ? { result: { type: 'object', value: { active: true, version: dictVersion, languageMode: 'zh', runtimeId: 'mock' } } }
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

    const dictionary = dictionaryFromEntries({ Settings: '设置' });
    const mockServer = createMockCdpBrowserServer(pageUrl, dictionary.version);
    await new Promise((resolve) => mockServer.server.listen(0, '127.0.0.1', resolve));
    const port = mockServer.server.address().port;

    let appRunning = false;
    let endpoint = undefined;
    let ctrl;
    try {
      ctrl = new Controller({
        appPath: fakeAppDir,
        profile: profileDir,
        dictionary,
        hudEnabled: true,
        locale: 'zh-Hans',
        configuredLanguage: 'zh-Hans',
        isAppRunning: async () => appRunning,
        discoverEndpoint: async () => endpoint,
        inspectAppBundle: async () => ({ version: '2.33.0', legacyPatch: false }),
        verifyPage: async () => true,
        onStatus: () => {},
      });

      // 1) 未运行时保持 waiting
      await ctrl.start();
      assert.equal(ctrl.status.mode, 'waiting');
      assert.equal(ctrl.status.message, '等待 Antigravity 打开');

      // 2) 已运行但无 DevToolsActivePort 时进入 debug-port-missing（中文）
      appRunning = true;
      await ctrl.resume();
      assert.equal(ctrl.status.mode, 'debug-port-missing');
      assert.equal(ctrl.status.appVersion, '2.33.0');
      assert.equal(
        ctrl.status.message,
        '检测到 Antigravity 已在运行但未开启调试端口（2.33.0 起默认关闭），请安全重启以恢复汉化与 HUD'
      );

      // 3) 切换英文/暂停汉化（保留 HUD）时维持 debug-port-missing 并切换英文提示
      await ctrl.setLocale('en', 'en', { hasTargetDictionary: false });
      assert.equal(ctrl.status.mode, 'debug-port-missing');
      assert.equal(
        ctrl.status.message,
        'Antigravity is running without a debug port (opt-in since 2.33.0). Safe-relaunch via GravityBox to restore localization & HUD'
      );

      // 4) 切换回中文并验证 pause() 不覆盖 debug-port-missing
      await ctrl.setLocale('zh-Hans', 'zh-Hans', { hasTargetDictionary: true });
      assert.equal(ctrl.status.mode, 'debug-port-missing');
      assert.match(ctrl.status.message, /未开启调试端口/);
      await ctrl.pause();
      assert.equal(ctrl.status.mode, 'debug-port-missing');
      await ctrl.resume();
      assert.equal(ctrl.status.mode, 'debug-port-missing');

      // 5) 模拟安全重启后写入 DevToolsActivePort 并提供真实 CDP 端点，验证自动恢复连接
      endpoint = {
        port,
        pid: process.pid,
        browserURL: `ws://127.0.0.1:${port}/devtools/browser/mock`,
        appVersion: '2.33.0',
        legacyPatch: false,
      };
      await writeFile(join(profileDir, 'DevToolsActivePort'), `${port}\n/devtools/browser/mock\n`);
      for (let i = 0; i < 200; i++) {
        if (
          mockServer.receivedMethods.includes('Target.setDiscoverTargets') &&
          ctrl.status.windows === 1 &&
          ['connected', 'adaptive'].includes(ctrl.status.mode)
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(mockServer.receivedMethods.includes('Target.setDiscoverTargets'), true);
      assert.equal(ctrl.status.windows, 1);
      assert.equal(['connected', 'adaptive'].includes(ctrl.status.mode), true);
    } finally {
      await ctrl?.stop();
      await mockServer.close();
      await new Promise((resolve) => httpsServer.close(() => resolve()));
      await rm(profileDir, { recursive: true, force: true });
    }
  });

  test('hasRunningAgentTask 返回 checked 标记，仅认准真实生成/流式信号并排除弹窗 Cancel、后台行 Stop 与残留 codicon-loading', async () => {
    const ctrl = new Controller({
      appPath: '/Applications/Antigravity.app',
      profile: '/tmp/unused',
      dictionary: dictionaryFromEntries({ Settings: '设置' }),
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

  test('自适应全量翻译在词典 reload(update) 变更版本号后仍保持全量翻译而不降级为保守模式', async () => {
    const entries = {};
    for (let i = 1; i <= 15; i += 1) entries[`Label ${i}`] = `标签 ${i}`;
    const bundleSource = Array.from({ length: 15 }, (_, i) => `React.createElement("button", null, "Label ${i + 1}")`).join(';\n');

    const ctrl = new Controller({
      appPath: '/Applications/Antigravity.app',
      profile: '/tmp/unused',
      dictionary: { version: 'dict-v1', entries },
      hudEnabled: false,
      onStatus: () => {},
    });
    ctrl.verifiedBundle = () => false;
    ctrl.refreshRegistration = async () => {};
    let dictVersion = 'dict-v1';
    let lastBootSource = '';
    let updateCalls = 0;
    const mockSession = {
      targetId: 'page-1',
      url: 'https://127.0.0.1:9000/c/_new',
      contextId: 42,
      domContractPassed: true,
      bootedConservative: false,
      bundleSha256: 'adaptive-sha-1',
      updateChain: Promise.resolve(),
      cdp: {
        evaluate: async (expr) => {
          if (typeof expr === 'string') {
            if (expr.includes('document.querySelector')) return true;
            if (expr.includes('__GRAVITYBOX_ENGINE_V1__?.state()')) {
              return { active: true, runtimeId: ctrl.runtimeId, version: dictVersion, languageMode: 'zh' };
            }
            if (expr.includes('__GRAVITYBOX_ENGINE_V1__.update(')) {
              updateCalls += 1;
              dictVersion = 'dict-v2';
            }
            if (expr.includes('__GRAVITYBOX_BOOT__')) {
              lastBootSource = expr;
            }
          }
          return undefined;
        },
        send: async (method, params) => {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1', url: 'https://127.0.0.1:9000/c/_new' } } };
          if (method === 'Page.createIsolatedWorld') return { executionContextId: 42 };
          if (method === 'Runtime.evaluate' && typeof params?.expression === 'string') {
            const expr = params.expression;
            if (expr.includes('__GRAVITYBOX_ENGINE_V1__?.state()')) {
              return { result: { value: { active: true, runtimeId: ctrl.runtimeId, version: dictVersion, languageMode: 'zh' } } };
            }
            if (expr.includes('__GRAVITYBOX_ENGINE_V1__.update(')) {
              updateCalls += 1;
              dictVersion = 'dict-v2';
            }
            if (expr.includes('__GRAVITYBOX_BOOT__')) {
              lastBootSource = expr;
            }
          }
          return { result: { value: undefined } };
        },
      },
    };
    ctrl.pages.set('page-1', mockSession);

    await ctrl.inspectBundleInBackground('https://127.0.0.1:9000', '2.34.0', bundleSource);
    const actualSha = ctrl.status.bundleSha256;
    mockSession.bundleSha256 = actualSha;
    assert.equal(ctrl.shouldUseFullTranslation(mockSession), true, '首次自适应分析应开启全量翻译');

    await ctrl.update({ version: 'dict-v2', entries: { ...entries, 'Label Extra': '额外标签' } });
    assert.equal(ctrl.shouldUseFullTranslation(mockSession), true, '词典重载升级版本号后必须继续保持全量翻译');
    assert.equal(mockSession.bootedConservative, false, '重载后不得降级为 conservative 模式');
    assert.equal(updateCalls, 1, '保持全量翻译时应热更新词典而非销毁重建为保守模式');
    assert.equal(lastBootSource, '', '未切换保守模式时不应触发重引导降级');
  });

  test('P1-47: probeRemoteSessions 遇到 RPC 异常时复位 probing 不中断批次；maintenancePreflight 容错已关页', async () => {
    const mockEndpoint = { port: 19222, pid: process.pid, browserURL: 'ws://127.0.0.1:19222', appVersion: '2.34.0', legacyPatch: false };
    const ctrl = new Controller({
      appPath: '/Applications/Antigravity.app',
      profile: '/tmp/gb-p1-47-profile',
      dictionary: dictionaryFromEntries({ Settings: '设置' }),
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
          if (String(expr).includes('maintenanceState')) {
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

  test('D5-1: transitionActiveSessionsToHudOnly 遇到不允许 URL 时不在 updateChain 内自等 detach 死锁', async () => {
    const ctrl = new Controller({
      appPath: '/tmp/gb-d5-1-nonexistent.app',
      profile: '/tmp/gb-d5-1-profile',
      dictionary: dictionaryFromEntries({ Settings: '设置' }),
      hudEnabled: true,
      discoverEndpoint: async () => undefined,
      isAppRunning: async () => false,
      onStatus: () => {},
    });
    let closed = false;
    let evalCalls = 0;
    const mockSession = {
      targetId: 'disallowed-page-1',
      url: 'https://127.0.0.1:19002/c/_new',
      contextId: 17,
      navigationGeneration: 0,
      sourceKind: 'local',
      detaching: false,
      updateChain: Promise.resolve(),
      cdp: {
        evaluate: async () => {
          evalCalls += 1;
          return undefined;
        },
        send: async (method) => {
          if (method === 'Page.getFrameTree') {
            return { frameTree: { frame: { id: 'main', url: 'https://external.example.com/blocked' } } };
          }
          return {};
        },
        close: () => {
          closed = true;
        },
      },
    };
    ctrl.pages.set('disallowed-page-1', mockSession);

    try {
      let timedOut = false;
      await Promise.race([
        ctrl.pause(),
        new Promise((_, reject) => setTimeout(() => {
          timedOut = true;
          reject(new Error('transitionActiveSessionsToHudOnly deadlocked on detach'));
        }, 1500)),
      ]);
      assert.equal(timedOut, false, 'pause/transitionActiveSessionsToHudOnly 不得死锁');
      assert.equal(ctrl.pages.has('disallowed-page-1'), false, '非允许目标页面应被剥离并删除');
      assert.equal(closed, true, '非允许目标页面的 CDP 连接应关闭');
      assert.equal(evalCalls >= 1, true, 'detach 应执行清理评估');
    } finally {
      await ctrl.stop();
    }
  });

  test('D5-2: probeRemoteSessions 在并发升级探测时循环重检 existingInFlight，不产生重复 RPC', async () => {
    const ctrl = new Controller({
      appPath: '/tmp/gb-d5-2-nonexistent.app',
      profile: '/tmp/gb-d5-2-profile',
      dictionary: dictionaryFromEntries({ Settings: '设置' }),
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

    try {
      const p1 = ctrl.probeRemoteSessions({ includeQuota: false, force: true });
      while (probeCalls.length < 1) await new Promise((r) => setTimeout(r, 5));

      const p2 = ctrl.probeRemoteSessions({ includeQuota: true });
      const p3 = ctrl.probeRemoteSessions({ includeQuota: true });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(probeCalls.length, 1, '首轮探测进行中时并发调用必须等待 existingInFlight');

      resolveFirstProbe();
      await p1;
      while (probeCalls.length < 2) await new Promise((r) => setTimeout(r, 5));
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
    const { fetchRemoteBundleHashViaCdp } = await import('../dist/bundle.js');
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

  test('D6-1: 四态按需注入与零词典纯 HUD 通道（hudOnly / translationOnly / full 热切换）', async () => {
    const dict = dictionaryFromEntries({ Settings: '设置', __SENTINEL_DICT_ENTRY__: '哨兵译文' });
    let bundleReads = 0;
    const ctrl = new Controller({
      appPath: '/tmp/gb-d6-1-nonexistent.app',
      profile: '/tmp/gb-d6-1-profile',
      dictionary: dict,
      initiallyPaused: true,
      hudEnabled: true,
      fixture: { port: 19999, origin: 'http://127.0.0.1:19999' },
      discoverEndpoint: async () => undefined,
      isAppRunning: async () => false,
      onStatus: () => {},
    });
    ctrl.engine = '/*__ENGINE_MARKER__*/';
    ctrl.runtimeId = 'eng-v1';
    ctrl.hudRuntime = '/*__HUD_RUNTIME_MARKER__*/';
    ctrl.hudRuntimeId = 'hud-v1';
    ctrl.bundleCache = {
      read: async () => {
        bundleReads += 1;
        return { hash: '0'.repeat(64), cacheHit: true };
      },
    };

    const evaluated = [];
    const registeredScripts = [];
    let hudMounted = false;
    let engineMounted = false;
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
          if (expr.includes('/*__ENGINE_MARKER__*/')) engineMounted = true;
          if (expr.includes('__GRAVITYBOX_ENGINE_V1__?.dispose')) engineMounted = false;
          if (expr.includes('__GRAVITYBOX_HUD_V1__?.dispose')) hudMounted = false;
          if (expr.includes('globalThis.__GRAVITYBOX_HUD_V1__ ? { active:')) {
            return hudMounted ? { active: true, runtimeId: 'hud-v1' } : null;
          }
          if (expr === 'globalThis.__GRAVITYBOX_ENGINE_V1__?.state()') {
            return engineMounted
              ? { active: true, version: dict.version, runtimeId: 'eng-v1', languageMode: 'zh' }
              : undefined;
          }
          return true;
        },
        close: () => {},
      },
    };
    ctrl.pages.set('page-d6-1', session);

    try {
      // 1. hudOnly 通道：只注 hud-runtime，不注 engine、不序列化词典、不读 bundleCache
      await ctrl.queueBootstrap(session, false);
      assert.equal(bundleReads, 0, 'hudOnly 模式不得触发 bundleCache.read');
      assert.equal(hudMounted, true, 'hudOnly 模式必须挂载 HUD');
      assert.equal(engineMounted, false, 'hudOnly 模式不得注入翻译引擎');
      assert.equal(
        evaluated.some((e) => e.includes('/*__HUD_RUNTIME_MARKER__*/') && e.includes('__GRAVITYBOX_HUD_BOOT__')),
        true,
        'hudOnly 模式必须通过 __GRAVITYBOX_HUD_BOOT__ 注入独立 hud-runtime'
      );
      assert.equal(
        evaluated.some((e) => e.includes('/*__ENGINE_MARKER__*/') || e.includes('__SENTINEL_DICT_ENTRY__')),
        false,
        'hudOnly 模式注入载荷严禁携带 engine.js 或词典数据'
      );

      // 2. hudOnly -> full (resume)：补注 engine.js，复用已活跃同版本 HUD（不重复注入 hud-runtime）
      evaluated.length = 0;
      registeredScripts.length = 0;
      await ctrl.resume();
      assert.equal(engineMounted, true, 'resume 后必须启动翻译引擎');
      assert.equal(hudMounted, true, 'resume 后活跃 HUD 必须持续在线');
      assert.equal(
        evaluated.some((e) => e.includes('/*__ENGINE_MARKER__*/') && e.includes('__SENTINEL_DICT_ENTRY__')),
        true,
        'full 模式必须注入 engine.js 与词典'
      );
      assert.equal(
        evaluated.some((e) => e.includes('/*__HUD_RUNTIME_MARKER__*/')),
        false,
        '同版本 HUD 已活跃时，hudOnly -> full 不应重复注入 hud-runtime.js'
      );
      assert.equal(
        evaluated.some((e) => e.includes('setStandalone?.(false)')),
        true,
        '切入 full 模式时必须交回独立路由守卫'
      );

      // 3. full -> translationOnly (configureHud(false))：卸载 HUD，且新文档注册不再带 hud-runtime
      evaluated.length = 0;
      registeredScripts.length = 0;
      await ctrl.configureHud(false);
      assert.equal(hudMounted, false, '关闭 HUD 后必须卸载 HUD 实例');
      assert.equal(engineMounted, true, '关闭 HUD 不得影响翻译引擎');
      assert.equal(
        registeredScripts.at(-1)?.includes('/*__HUD_RUNTIME_MARKER__*/'),
        false,
        'translationOnly 模式的文档注册不得携带 hud-runtime.js'
      );
      assert.equal(
        registeredScripts.at(-1)?.includes('/*__ENGINE_MARKER__*/'),
        true,
        'translationOnly 模式的文档注册必须保留 engine.js'
      );

      // 4. translationOnly -> full (configureHud(true))：按需补注 hud-runtime，不重注 engine.js
      evaluated.length = 0;
      registeredScripts.length = 0;
      await ctrl.configureHud(true);
      assert.equal(hudMounted, true, '开启 HUD 必须按需补注 hud-runtime');
      assert.equal(
        evaluated.some((e) => e.includes('/*__HUD_RUNTIME_MARKER__*/')),
        true,
        '从 translationOnly 切回 full 必须补注 hud-runtime.js'
      );
      assert.equal(
        evaluated.some((e) => e.includes('/*__ENGINE_MARKER__*/')),
        false,
        '按需开启 HUD 不得重复注入 engine.js'
      );

      // 5. full -> hudOnly (pause)：卸载翻译引擎并原地复用 HUD，切入 standalone 守卫
      evaluated.length = 0;
      registeredScripts.length = 0;
      await ctrl.pause();
      assert.equal(engineMounted, false, 'pause 后必须卸载翻译引擎');
      assert.equal(hudMounted, true, 'pause 切入 hudOnly 后 HUD 必须保留');
      assert.equal(
        evaluated.some((e) => e.includes('setStandalone?.(true)')),
        true,
        '切入 hudOnly 时必须原地接管独立路由与焦点守卫'
      );
      assert.equal(
        evaluated.some((e) => e.includes('/*__HUD_RUNTIME_MARKER__*/')),
        false,
        '同版本 HUD 已活跃时，full -> hudOnly 应原地交接，不重注 hud-runtime.js'
      );
      assert.equal(
        registeredScripts.at(-1)?.includes('/*__ENGINE_MARKER__*/') ||
          registeredScripts.at(-1)?.includes('__SENTINEL_DICT_ENTRY__'),
        false,
        'hudOnly 模式的文档注册严禁包含 engine.js 或词典'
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

  test('D6-9: 连通态/汉化态/HUD态正交状态派生与 upstreamLocale 只读探测契约', async () => {
    const { deriveOrthogonalStatusStates, normalizeUpstreamLocaleTag } = await import('../dist/controller.js');

    // 1. 纯 HUD 模式（中文关闭汉化 + 开启 HUD + 存在窗口）：保持 mode=paused 兼容，但正交状态明确为 connected + paused + active
    const hudOnly = deriveOrthogonalStatusStates({
      mode: 'paused',
      windows: 1,
      paused: true,
      hudEnabled: true,
      locale: 'zh-Hans',
      hasTargetDictionary: true,
      isVerified: true,
    });
    assert.deepEqual(hudOnly, {
      connectionState: 'connected',
      localizationState: 'paused',
      hudState: 'active',
    });

    // 2. 英文模式 + 关闭 HUD + 0 窗口
    const enIdle = deriveOrthogonalStatusStates({
      mode: 'paused',
      windows: 0,
      paused: true,
      hudEnabled: false,
      locale: 'en',
      hasTargetDictionary: false,
      isVerified: false,
    });
    assert.deepEqual(enIdle, {
      connectionState: 'waiting_app',
      localizationState: 'disabled_by_locale',
      hudState: 'disabled',
    });

    // 3. debug-port-missing 优先级高于窗口计数
    const debugMissing = deriveOrthogonalStatusStates({
      mode: 'debug-port-missing',
      windows: 0,
      paused: false,
      hudEnabled: true,
      locale: 'zh-Hans',
      hasTargetDictionary: true,
      isVerified: true,
    });
    assert.deepEqual(debugMissing, {
      connectionState: 'debug_port_missing',
      localizationState: 'active',
      hudState: 'idle',
    });

    // 4. upstreamLocale 标签白名单归一化与注入防护
    assert.equal(normalizeUpstreamLocaleTag('zh_CN'), 'zh-CN');
    assert.equal(normalizeUpstreamLocaleTag('  zh-Hans '), 'zh-Hans');
    assert.equal(normalizeUpstreamLocaleTag('en-US'), 'en-US');
    assert.equal(normalizeUpstreamLocaleTag(''), null);
    assert.equal(normalizeUpstreamLocaleTag('zh;drop table'), null);
    assert.equal(normalizeUpstreamLocaleTag('<script>'), null);

    // 5. Controller 实测 probeSessionUpstreamLocale 与 snapshot() 正交字段（优先本地窗口）
    const ctrl = new Controller({
      appPath: '/tmp/gb-d6-9-nonexistent.app',
      profile: '/tmp/gb-d6-9-profile',
      dictionary: dictionaryFromEntries({ Settings: '设置' }),
      locale: 'zh-Hans',
      hasTargetDictionary: true,
      initiallyPaused: true,
      hudEnabled: true,
      fixture: { port: 19999, origin: 'http://127.0.0.1:19999' },
      discoverEndpoint: async () => undefined,
      isAppRunning: async () => false,
      onStatus: () => {},
    });
    ctrl.hudRuntime = '/*__HUD_RUNTIME_MARKER__*/';
    ctrl.hudRuntimeId = 'hud-v1';
    const makeMockCdp = (url, langValue) => ({
      send: async (method) => {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url } } };
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 42 };
        return {};
      },
      evaluate: async (expr) => {
        if (expr.includes("getAttribute?.('lang')")) return langValue;
        return undefined;
      },
      on: () => {},
      close: () => {},
    });
    try {
      const remoteSession = {
        targetId: 'remote-1',
        url: 'http://127.0.0.1:19999/fixture',
        contextId: 42,
        navigationGeneration: 0,
        sourceKind: 'remote',
        updateChain: Promise.resolve(),
        cdp: makeMockCdp('http://127.0.0.1:19999/fixture', 'en-US'),
      };
      const localSession = {
        targetId: 'local-1',
        url: 'http://127.0.0.1:19999/fixture',
        contextId: 42,
        navigationGeneration: 0,
        sourceKind: 'local',
        updateChain: Promise.resolve(),
        cdp: makeMockCdp('http://127.0.0.1:19999/fixture', 'zh_CN'),
      };
      ctrl.pages.set('remote-1', remoteSession);
      ctrl.pages.set('local-1', localSession);
      await ctrl.queueBootstrap(remoteSession, false);
      await ctrl.queueBootstrap(localSession, false);
      ctrl.publish('paused', 'paused');
      const snap = ctrl.snapshot();
      assert.equal(snap.mode, 'paused', 'mode 字段必须保持向后兼容');
      assert.equal(snap.connectionState, 'connected');
      assert.equal(snap.localizationState, 'paused');
      assert.equal(snap.hudState, 'active');
      assert.equal(snap.upstreamLocale, 'zh-CN', '存在本地窗口时 upstreamLocale 必须归一化并优先本地窗口');
    } finally {
      ctrl.pages.clear();
      await ctrl.stop();
    }
  });

  test('D10-1 & D10-2 & O3: 汉化故障硬隔离保 HUD、官中自动避让与切回英文恢复、SPA 路径共享启动脚本缓存', async () => {
    const { isUpstreamNativeChinese } = await import('../dist/controller.js');
    assert.equal(isUpstreamNativeChinese('zh-CN'), true);
    assert.equal(isUpstreamNativeChinese('zh_Hans'), true);
    assert.equal(isUpstreamNativeChinese('zh'), true);
    assert.equal(isUpstreamNativeChinese('en-US'), false);
    assert.equal(isUpstreamNativeChinese(null), false);

    const ctrl = new Controller({
      appPath: '/tmp/gb-d10-nonexistent.app',
      profile: '/tmp/gb-d10-profile',
      dictionary: dictionaryFromEntries({ Settings: '设置' }),
      locale: 'zh-Hans',
      hasTargetDictionary: true,
      initiallyPaused: false,
      hudEnabled: true,
      fixture: { port: 19998, origin: 'http://127.0.0.1:19998' },
      discoverEndpoint: async () => undefined,
      isAppRunning: async () => false,
      onStatus: () => {},
    });
    ctrl.engine = '/*__ENGINE_MARKER__*/';
    ctrl.runtimeId = 'eng-d10';
    ctrl.hudRuntime = '/*__HUD_RUNTIME_MARKER__*/';
    ctrl.hudRuntimeId = 'hud-d10';

    // 1. O3: 非 /fixture 生产 SPA 对话路径切换复用同一份 bootEngine 脚本缓存（避免重传 150KB+ 词典）
    const bootA = ctrl.localization.bootEngine('https://antigravity.local/c/11111111-2222-3333-4444-555555555555');
    const bootB = ctrl.localization.bootEngine('https://antigravity.local/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    assert.equal(bootA, bootB, '同 origin 的 SPA 对话路径切换必须复用完全一致的 bootEngine 缓存脚本');

    // 2. D10-2: 探测到宿主 <html lang="zh-CN"> 时自动退让为纯 HUD 零词典模式（跳过汉化引擎引导）
    let langVal = 'zh-CN';
    let hudOnlyBootCount = 0;
    let locBootCount = 0;
    let locShouldThrow = false;
    ctrl.hud.bootstrapHudOnlySession = async (session) => {
      hudOnlyBootCount++;
      session.contextId = 42;
    };
    ctrl.hud.attachBridge = async () => {};
    ctrl.hud.ensureMounted = async () => {};
    ctrl.localization.bootstrapSession = async (session) => {
      locBootCount++;
      if (locShouldThrow) throw new Error('upstream /main.js 404');
      session.contextId = 42;
      return { contextId: 42, navGeneration: 0 };
    };
    const mockSession = {
      targetId: 't-d10',
      url: 'http://127.0.0.1:19998/fixture',
      contextId: 42,
      navigationGeneration: 0,
      sourceKind: 'local',
      updateChain: Promise.resolve(),
      cdp: {
        send: async (method) => {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: 'http://127.0.0.1:19998/fixture' } } };
          if (method === 'Page.createIsolatedWorld') return { executionContextId: 42 };
          return {};
        },
        evaluate: async (expr) => {
          if (expr.includes("getAttribute?.('lang')")) return langVal;
          return undefined;
        },
        on: () => {},
        close: () => {},
      },
    };
    try {
      ctrl.pages.set('t-d10', mockSession);
      await ctrl.queueBootstrap(mockSession, false);
      assert.equal(mockSession.upstreamNativeLocalized, true, '官中宿主必须标记 upstreamNativeLocalized');
      assert.equal(locBootCount, 0, '官中宿主必须跳过汉化引擎引导');
      assert.equal(hudOnlyBootCount, 1, '官中宿主必须自动退让至纯 HUD 独立通道');
      ctrl.publish('connected', 'ok');
      assert.equal(ctrl.snapshot().localizationState, 'native_upstream');
      assert.equal(ctrl.snapshot().hudState, 'active');

      // 宿主切回英文 -> 自动恢复汉化引导
      langVal = 'en';
      await ctrl.queueBootstrap(mockSession, false);
      assert.equal(mockSession.upstreamNativeLocalized, false, '宿主切回英文后必须解除官中避让');
      assert.equal(locBootCount, 1, '切回英文后应自动恢复汉化引擎引导');

      // 3. D10-1: 汉化引导抛错时硬隔离故障，仍自动降级挂载纯 HUD 独立通道且不重抛拆毁会话
      locShouldThrow = true;
      const beforeHudFallback = hudOnlyBootCount;
      await ctrl.queueBootstrap(mockSession, false);
      assert.equal(hudOnlyBootCount, beforeHudFallback + 1, '汉化引导失败时必须自动降级独立挂载 HUD');
      assert.ok(ctrl.status.errors.length > 0, '独立 HUD 降级保留时仍应向状态面板去重上报汉化降级错误');
    } finally {
      ctrl.pages.clear();
      await ctrl.stop();
    }
  });

  test('v1.3.2-S1: DictionaryStore 惰性零词典启动与 DictionarySyncScheduler 官中/无汉化休眠守卫', async () => {
    const { DictionaryStore } = await import('../dist/dictionary.js');
    const { DictionarySyncScheduler } = await import('../dist/background-schedulers.js');
    const dir = await mkdtemp(join(tmpdir(), 'gb-s1-deferred-'));
    try {
      const store = new DictionaryStore(join(process.cwd(), 'dict'), dir);
      const placeholder = store.startDeferred();
      assert.equal(store.isLoaded, false, 'startDeferred 后应保持未加载态');
      assert.equal(Object.keys(placeholder.entries).length, 0, '惰性占位词典必须为 0 条目');

      const loaded = await store.ensureLoaded();
      assert.equal(store.isLoaded, true, 'ensureLoaded 后应完成真实词典加载');
      assert.ok(Object.keys(loaded.entries).length > 1000, '真实词典加载后应包含全部词条');
      store.close();

      let syncCalls = 0;
      let localizationActive = false;
      const scheduler = new DictionarySyncScheduler({
        dictionaryFeed: {
          isAutoSyncEnabled: () => true,
          isAutoSyncDue: () => true,
          syncNow: async () => { syncCalls += 1; return { updated: false }; },
        },
        isStopping: () => false,
        isFixture: () => false,
        isLocalizationActive: () => localizationActive,
        isNetworkDisabled: () => false,
      });
      scheduler.schedule('startup');
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(syncCalls, 0, '官中避让或无汉化态下词典自动同步必须静默休眠');

      localizationActive = true;
      scheduler.schedule('enabled');
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(syncCalls, 1, '恢复汉化后词典自动同步应正常触发');
      scheduler.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('v1.3.2-S1: 真实后端关闭汉化持久化跨重启零词典冷启动，resume 后按需热加载词典', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gb-s1-backend-'));
    await writeFile(
      join(dir, 'config.json'),
      JSON.stringify({ schema: 2, appLanguage: 'zh-Hans', translationEnabled: false, hudEnabled: true })
    );
    const child = spawn(
      process.execPath,
      [join(process.cwd(), 'dist/main.js'), '--state-dir', dir, '--app', join(dir, 'Missing.app'), '--profile', join(dir, 'profile')],
      { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GRAVITYBOX_SYSTEM_LOCALES: 'zh-Hans-CN' } }
    );
    try {
      await waitForBackendReady(dir);
      let st1;
      for (let i = 0; i < 100; i++) {
        st1 = await sendBackendRpc(dir, { command: 'status', includeTasks: false });
        if (st1.status.mode !== 'starting') break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(st1.status.localizationState, 'paused', 'config.json translationEnabled=false 重启后必须保持 localizationState=paused');
      assert.equal(st1.status.translationEnabled, false);
      assert.equal(st1.status.entries, 0, '关闭汉化冷启动必须零词典加载 (entries === 0)');

      const resumed = await sendBackendRpc(dir, { command: 'resume' });
      assert.equal(resumed.status.translationEnabled, true);
      assert.ok(resumed.status.entries > 1000, 'resume 后必须按需热加载完整词典');
      const savedCfg = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'));
      assert.equal(savedCfg.translationEnabled, true, 'resume 后必须同步持久化 translationEnabled=true 到 config.json');

      const paused = await sendBackendRpc(dir, { command: 'pause' });
      assert.equal(paused.status.translationEnabled, false);
      const savedCfg2 = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'));
      assert.equal(savedCfg2.translationEnabled, false, 'pause 后必须持久化 translationEnabled=false 到 config.json');
    } finally {
      await stopBackendChild(child);
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describeContractGroup("连接与控制 · cdp-isolated-world & remote-origin", { concurrency: false }, () => {
  const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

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
        if (String(params.expression).includes('document.querySelector')) {
          mockCdp.emit('Runtime.executionContextsCleared', {});
          return { result: { value: true } };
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
      dictionary: { version: 'test-1', entries: {}, raw: {} },
      fixture: { origin: 'http://127.0.0.1:43123' },
    });
    const session = {
      cdp: mockCdp,
      targetId: 'page-1',
      navigationGeneration: 0,
      url: 'http://127.0.0.1:43123/chat',
      updateChain: Promise.resolve(),
      verifiedBundle: false,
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
    assert.equal(evalCalls.some(p => String(p.expression).includes('__GRAVITYBOX_BOOT__')), false);
  });

  test('B02-03: 预注册 bootEngine 默认 shellValidated=false，runtime/engine.js 与 hud-bootstrap.js 拒绝子 frame 且守卫非直注新文档', async () => {
    const engineCode = await readFile(join(REPO_ROOT, 'runtime', 'engine.js'), 'utf8');

    const coord = new LocalizationCoordinator({
      getDictionary: () => ({ version: '1.0.0', entries: { Settings: '设置' } }),
      getEffectiveHudLocale: () => 'zh-Hans',
      getLocale: () => 'zh-Hans',
      isPaused: () => false,
      isHudEnabled: () => false,
      isShortcutEnabled: () => false,
      getEndpoint: () => undefined,
      getStatus: () => ({ schema: 1, mode: 'connected', message: '', windows: 0, dictionaryVersion: '1.0.0', entries: 1, errors: [], rssMB: 0, updatedAt: '', pid: 1 }),
      getFixture: () => undefined,
      getPages: () => new Map(),
      activeAppPath: () => '/Applications/Antigravity.app',
      getStateDir: () => undefined,
      isStopped: () => false,
      isDormant: () => false,
      checkPageService: async () => true,
      ensureIsolatedContext: async () => undefined,
      evaluateInIsolatedWorld: async () => undefined,
      applyDocumentRegistration: async () => {},
      publish: () => {},
      t: k => k,
    });

    const preRegScript = coord.bootEngine('http://127.0.0.1:9222/');
    assert.match(preRegScript, /"shellValidated":false/);

    const directScript = coord.bootEngine('http://127.0.0.1:9222/', undefined, { shellValidated: true });
    assert.match(directScript, /"shellValidated":true/);

    const subFrameSandbox = {
      globalThis: {},
      URL,
      CSS: { escape: s => s },
      window: { self: { id: 'sub' }, top: { id: 'top' }, addEventListener() {} },
      location: { origin: 'http://127.0.0.1:9222', pathname: '/', href: 'http://127.0.0.1:9222/' },
      document: { body: { tagName: 'BODY' }, querySelector: () => null, querySelectorAll: () => [] },
      MutationObserver: class { observe() {} disconnect() {} },
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    };
    subFrameSandbox.globalThis = subFrameSandbox;
    vm.runInNewContext(
      `globalThis.__GRAVITYBOX_BOOT__=${JSON.stringify({
        origin: 'http://127.0.0.1:9222',
        path: '/',
        dictionary: { version: '1.0.0', entries: { Settings: '设置' } },
        conservative: false,
        runtimeId: 'r1',
        shortcutEnabled: false,
        hudEnabled: false,
        translationEnabled: true,
        languageMode: 'zh',
        locale: 'zh-Hans',
        shellValidated: true,
      })};\n${engineCode}`,
      subFrameSandbox
    );
    assert.equal(subFrameSandbox.__GRAVITYBOX_ENGINE_V1__, undefined, '子 frame 不得激活翻译引擎');

    const unvalidatedSandbox = {
      globalThis: {},
      URL,
      CSS: { escape: s => s },
      window: null,
      location: { origin: 'http://127.0.0.1:9222', pathname: '/', href: 'http://127.0.0.1:9222/' },
      document: { body: { tagName: 'BODY' }, querySelector: () => null, querySelectorAll: () => [] },
      MutationObserver: class { observe() {} disconnect() {} },
      setTimeout: () => 1,
      clearTimeout: () => {},
      setInterval: () => 1,
      clearInterval: () => {},
    };
    unvalidatedSandbox.window = unvalidatedSandbox;
    unvalidatedSandbox.self = unvalidatedSandbox;
    unvalidatedSandbox.top = unvalidatedSandbox;
    unvalidatedSandbox.globalThis = unvalidatedSandbox;
    vm.runInNewContext(
      `globalThis.__GRAVITYBOX_BOOT__=${JSON.stringify({
        origin: 'http://127.0.0.1:9222',
        path: '/',
        dictionary: { version: '1.0.0', entries: { Settings: '设置' } },
        conservative: false,
        runtimeId: 'r1',
        shortcutEnabled: false,
        hudEnabled: false,
        translationEnabled: true,
        languageMode: 'zh',
        locale: 'zh-Hans',
        shellValidated: false,
      })};\n${engineCode}`,
      unvalidatedSandbox
    );
    assert.equal(unvalidatedSandbox.__GRAVITYBOX_ENGINE_V1__, undefined, '未通过结构检查的预注册新文档不得安装引擎');
    assert.ok(unvalidatedSandbox.__GRAVITYBOX_PENDING_BOOT__, '应进入 DOM 结构等待观察器');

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
        dictionaryVersion: '1.0.0',
        entries: 0,
        errors: [],
        rssMB: 0,
        updatedAt: '',
        pid: 1,
      }),
      isObserveOnly: () => false,
      isDormant: () => false,
      isHudEnabled: () => false,
      getBootScript: () => '/*boot*/',
      getRegistrationMeta: () => ({ verifiedBundle: true, fullTranslation: true }),
      onEndpointConnected: async () => {},
      onTargetAttached: async () => {},
      onTargetDetached: () => {},
      onTargetContextCleared: id => contextClearedCalls.push(id),
      onTargetOriginChanged: (id, origin) => originChangedCalls.push({ id, origin }),
      onLanguageChanged: () => {},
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

  test('2.41.1 官中探测：主世界 chrome.i18n.getUILanguage() 优先于 <html lang="en">，切回英文后自动恢复', async () => {
    const ctrl = new Controller({
      appPath: '/tmp/gb-2411-nonexistent.app',
      profile: '/tmp/gb-2411-profile',
      dictionary: dictionaryFromEntries({ Settings: '设置' }),
      locale: 'zh-Hans',
      hasTargetDictionary: true,
      initiallyPaused: false,
      hudEnabled: true,
      fixture: { port: 19997, origin: 'http://127.0.0.1:19997' },
      discoverEndpoint: async () => undefined,
      isAppRunning: async () => false,
      onStatus: () => {},
    });
    ctrl.engine = '/*__ENGINE_MARKER__*/';
    ctrl.runtimeId = 'eng-2411';
    ctrl.hudRuntime = '/*__HUD_RUNTIME_MARKER__*/';
    ctrl.hudRuntimeId = 'hud-2411';

    let mainWorldUiLang = 'zh-CN';
    let htmlLangAttr = 'en';
    let hudOnlyBootCount = 0;
    let locBootCount = 0;
    ctrl.hud.bootstrapHudOnlySession = async (session) => {
      hudOnlyBootCount += 1;
      session.contextId = 77;
    };
    ctrl.hud.attachBridge = async () => {};
    ctrl.hud.ensureMounted = async () => {};
    ctrl.localization.bootstrapSession = async (session) => {
      locBootCount += 1;
      session.contextId = 77;
      return { contextId: 77, navGeneration: 0 };
    };

    const session = {
      targetId: 't-2411',
      url: 'http://127.0.0.1:19997/fixture',
      contextId: 77,
      navigationGeneration: 0,
      sourceKind: 'local',
      updateChain: Promise.resolve(),
      cdp: {
        send: async (method) => {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: 'http://127.0.0.1:19997/fixture' } } };
          if (method === 'Page.createIsolatedWorld') return { executionContextId: 77 };
          return {};
        },
        evaluate: async (expr, contextId) => {
          if (contextId === undefined && expr.includes('getUILanguage')) return mainWorldUiLang;
          if (expr.includes("getAttribute?.('lang')")) return htmlLangAttr;
          return undefined;
        },
        on: () => {},
        close: () => {},
      },
    };
    try {
      ctrl.pages.set('t-2411', session);
      // 1) Antigravity 2.41.1：html lang 仍为 en，但主世界 chrome.i18n.getUILanguage() 返回 zh-CN -> 必须触发官中避让
      await ctrl.queueBootstrap(session, false);
      assert.equal(session.upstreamLocale, 'zh-CN');
      assert.equal(session.upstreamNativeLocalized, true);
      assert.equal(locBootCount, 0);
      assert.equal(hudOnlyBootCount, 1);
      ctrl.publish('connected', 'ok');
      assert.equal(ctrl.snapshot().localizationState, 'native_upstream');

      // 2) 主世界切回 en -> 解除避让并恢复汉化引导
      mainWorldUiLang = 'en';
      await ctrl.queueBootstrap(session, false);
      assert.equal(session.upstreamLocale, 'en');
      assert.equal(session.upstreamNativeLocalized, false);
      assert.equal(locBootCount, 1);

      // 3) 旧版本无 chrome.i18n（主世界返回 null）时回退读取 <html lang>
      mainWorldUiLang = null;
      htmlLangAttr = 'zh-Hans';
      await ctrl.queueBootstrap(session, false);
      assert.equal(session.upstreamLocale, 'zh-Hans');
      assert.equal(session.upstreamNativeLocalized, true);
    } finally {
      ctrl.pages.clear();
      await ctrl.stop();
    }
  });

  test('2.41.1 后台扫描：遇到 chrome.i18n bundle 自动抓取同源 /i18n/en.json 并合并待译词条', async () => {
    let i18nRequested = 0;
    const server = createHttpServer((req, res) => {
      if (req.url === '/i18n/en.json') {
        i18nRequested += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          '1001': { message: 'Known Setting' },
          '1002': { message: 'Brand New Catalog Button' },
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
      const status = {
        schema: 1,
        mode: 'connected',
        message: '',
        windows: 1,
        dictionaryVersion: 'test-v1',
        entries: 1,
        errors: [],
        rssMB: 0,
        updatedAt: '',
        pid: 1,
      };
      const coordinator = new LocalizationCoordinator({
        getAppPath: () => '/Applications/Antigravity.app',
        activeAppPath: () => '/Applications/Antigravity.app',
        getProfile: () => '/tmp/unused',
        getStateDir: () => undefined,
        getFixture: () => undefined,
        getEndpoint: () => undefined,
        getStatus: () => status,
        getDictionary: () => dictionaryFromEntries({ 'Known Setting': '已知设置' }),
        getLocale: () => 'zh-Hans',
        getConfiguredLanguage: () => 'zh-Hans',
        hasTargetDictionary: () => true,
        isStopped: () => false,
        isPaused: () => false,
        isObserveOnly: () => false,
        isHudEnabled: () => false,
        getPages: () => new Map(),
        clearSharedBootCache: () => {},
        publish: () => {},
        ensureIsolatedContext: async () => undefined,
        evaluateInIsolatedWorld: async () => undefined,
        onAdaptiveTrustUpgrade: async () => {},
        t: k => k,
      });

      const bundleSource = 'const a = chrome.i18n.getMessage("1001"); const b = chrome.i18n.getMessage("1002");';
      await coordinator.inspectBundleInBackground(`http://127.0.0.1:${port}`, '2.42.0-future', bundleSource);
      assert.ok(i18nRequested >= 1, '检测到 chrome.i18n.getMessage 时必须拉取同源 /i18n/en.json');
      assert.equal(status.newStringsCount, 1, '应识别出目录中未译的新词条 Brand New Catalog Button');
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  test('方案 B1 运行时直读官方语言包：2.40.0 零请求不变；2.41.1+ 官方优先且自研兜底；异常静默降级', async () => {
    const { UpstreamI18nOverlayStore } = await import('../dist/controller/upstream-i18n-overlay.js');
    let enHits = 0;
    let zhHits = 0;
    let failZh = false;
    const server = createHttpServer((req, res) => {
      if (req.url === '/i18n/en.json') {
        enHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          '1': { message: 'Settings' },
          '2': { message: 'Official Only Feature' },
          '3': { message: 'Fallback Only Label' },
        }));
        return;
      }
      if (req.url === '/i18n/zh-CN.json') {
        zhHits += 1;
        if (failZh) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          '1': { message: '官方设置' },
          '2': { message: '官方新功能' },
          '3': { message: 'Fallback Only Label' },
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const origin = `http://127.0.0.1:${port}`;
    try {
      const store = new UpstreamI18nOverlayStore();
      const baseDict = dictionaryFromEntries(
        { Settings: '自研设置', 'Fallback Only Label': '自研兜底标签' },
        [{ key: 'Resets in ${duration}', pattern: '^Resets in (.+)$', replacement: '$1 后重置' }]
      );

      // 1) 未升级至 2.41.1（例如 2.40.0）：绝不发起任何 /i18n 请求，原样返回 baseDict
      const legacyUpdated = await store.ensureForOrigin(origin, 'sha-legacy-240', {
        bundleSource: 'const x = { label: "Settings" };',
        appVersion: '2.40.0',
      });
      assert.equal(legacyUpdated, false);
      assert.equal(enHits, 0);
      assert.equal(zhHits, 0);
      assert.equal(store.resolveEffectiveDictionary(baseDict, 'sha-legacy-240', true), baseDict);

      // 2) 2.41.1+：并行直读 /i18n/en.json + /i18n/zh-CN.json，官方优先且保留自研兜底与模板规则
      const modernSource = 'const a = chrome.i18n.getMessage("1");';
      const modernUpdated = await store.ensureForOrigin(origin, 'sha-2411', {
        bundleSource: modernSource,
        appVersion: '2.41.1',
      });
      assert.equal(modernUpdated, true);
      assert.equal(enHits, 1);
      assert.equal(zhHits, 1);

      const merged = store.resolveEffectiveDictionary(baseDict, 'sha-2411', true);
      assert.notEqual(merged.version, baseDict.version);
      assert.equal(merged.entries.Settings, '官方设置', '官方译文应优先覆盖同键');
      assert.equal(merged.entries['Official Only Feature'], '官方新功能', '官方新增词条应动态生效');
      assert.equal(merged.entries['Fallback Only Label'], '自研兜底标签', '官方未译词条必须保留自研兜底');
      assert.equal(merged.templateRules?.length, 1, '既有模板规则必须完整保留');

      // 同 sha 二次调用命中缓存，不重复请求；禁用（非中文/暂停）时返回原 baseDict
      assert.equal(await store.ensureForOrigin(origin, 'sha-2411', { bundleSource: modernSource, appVersion: '2.41.1' }), false);
      assert.equal(enHits, 1);
      assert.equal(store.resolveEffectiveDictionary(baseDict, 'sha-2411', false), baseDict);

      // 3) 若 /i18n/zh-CN.json 不可读（404），静默降级回 baseDict
      failZh = true;
      const degraded = await store.ensureForOrigin(origin, 'sha-degraded', {
        bundleSource: modernSource,
        appVersion: '2.41.1',
      });
      assert.equal(degraded, false);
      assert.equal(store.resolveEffectiveDictionary(baseDict, 'sha-degraded', true), baseDict);

      // 4) LocalizationCoordinator 后台扫描同步认领官方本机包覆盖，不把官方已译词条误报为待译新词
      failZh = false;
      const status = {
        schema: 1,
        mode: 'connected',
        message: '',
        windows: 1,
        dictionaryVersion: baseDict.version,
        entries: Object.keys(baseDict.entries).length,
        errors: [],
        rssMB: 0,
        updatedAt: '',
        pid: 1,
      };
      const coordinator = new LocalizationCoordinator({
        getAppPath: () => '/Applications/Antigravity.app',
        activeAppPath: () => '/Applications/Antigravity.app',
        getProfile: () => '/tmp/unused',
        getStateDir: () => undefined,
        getFixture: () => undefined,
        getEndpoint: () => undefined,
        getStatus: () => status,
        getDictionary: () => baseDict,
        getLocale: () => 'zh-Hans',
        getEffectiveHudLocale: () => 'zh-Hans',
        isPaused: () => false,
        isStopped: () => false,
        isDormant: () => false,
        isHudEnabled: () => false,
        isShortcutEnabled: () => true,
        setShortcutEnabled: () => {},
        setDictionary: () => {},
        getPages: () => new Map(),
        checkPageService: async () => true,
        ensureIsolatedContext: async () => undefined,
        evaluateInIsolatedWorld: async () => undefined,
        applyDocumentRegistration: async () => {},
        refreshRegistration: async () => {},
        queueBootstrap: async () => {},
        clearSharedBootCache: () => {},
        publish: () => {},
        t: k => k,
      });
      await coordinator.inspectBundleInBackground(origin, '2.41.1', modernSource);
      assert.equal(status.newStringsCount, 0, '官方本机语言包已翻译项 + 自研兜底项合计应实现 0 待译');
      const eff = coordinator.effectiveDictionary(undefined, status.bundleSha256);
      assert.equal(eff.entries['Official Only Feature'], '官方新功能');
      assert.equal(eff.entries['Fallback Only Label'], '自研兜底标签');
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  test('P0-5 & P1-10 regressions: CDP -32000 context error propagation, user personal overlay priority, and D10-1 HUD survival in syncBrowserTargets', async () => {
    const { isStaleCdpContextError } = await import('../dist/cdp.js');
    const { UpstreamI18nOverlayStore } = await import('../dist/controller/upstream-i18n-overlay.js');

    // 1) P0-5: CDP protocol error diagnostic metadata recognized as stale context error
    const err = Object.assign(new Error('调试请求失败 (-32000)'), {
      cdpCode: -32000,
      cdpMessage: 'Cannot find context with specified id',
    });
    assert.equal(isStaleCdpContextError(err), true);
    assert.equal(isStaleCdpContextError(new Error('调试请求失败 (-32000)')), false);

    // 2) P1-10: Official zh-CN overlay MUST NOT override user personal/incremental dictionary entries
    const store = new UpstreamI18nOverlayStore();
    await store.ensureForOrigin('http://127.0.0.1:1', 'sha-test-p110', {
      appVersion: '2.42.0',
      fetcher: async () => ({
        Settings: '官方设置译文',
        'Official Only': '仅官方译文',
      }),
    });
    const baseDict = dictionaryFromEntries({ Settings: '用户自定义设置', 'Base Only': '内置译文' });
    baseDict.userOverrideEntries = { Settings: '用户自定义设置' };
    const effective = store.resolveEffectiveDictionary(baseDict, 'sha-test-p110', true);
    assert.equal(effective.entries.Settings, '用户自定义设置', '个人覆盖必须高于官方实时 zh-CN 叠层');
    assert.equal(effective.entries['Official Only'], '仅官方译文', '官方叠层仍应补充内置未译项');
    assert.equal(effective.entries['Base Only'], '内置译文', '内置词典兜底应保留');
  });
});

