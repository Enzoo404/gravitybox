import { createServer } from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConnection } from 'node:net';
import { existsSync, rmSync } from 'node:fs';
import { TEST_CHROME_PATH } from '../../tools/setup-test-browser.mjs';
import { CDP } from '../../dist/cdp.js';
import { resolveClientIpcTarget } from '../../dist/platform/ipc.js';

export const execute = promisify(execFile);
export const root = fileURLToPath(new URL('../../', import.meta.url));
const fixtureBuffer = await readFile(new URL('../fixture.html', import.meta.url));

// 浏览器回归会拉起后端与无头 Chrome；父进程被中断（Ctrl-C/工具取消/终端关闭）时 finally 不会执行，
// 必须在进程级信号与 exit 钩子里强制回收，否则后端会成为 ppid=1 的孤儿长期驻留。
const liveChildren = new Set();
const liveTempDirs = new Set();
let childCleanupInstalled = false;

function killTrackedChildren() {
  for (const child of liveChildren) {
    try {
      child.kill('SIGKILL');
    } catch {}
  }
  liveChildren.clear();
  for (const dir of liveTempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {}
  }
  liveTempDirs.clear();
}

function trackChild(child) {
  liveChildren.add(child);
  child.once('exit', () => liveChildren.delete(child));
  if (!childCleanupInstalled) {
    childCleanupInstalled = true;
    process.once('exit', killTrackedChildren);
    for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
      process.once(signal, () => {
        killTrackedChildren();
        process.exit(code);
      });
    }
  }
  return child;
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once('exit', onExit);
  });
}

/** 回收历史中断运行遗留的孤儿后端：仅匹配 ppid=1 且 state 位于本机临时目录 gravitybox-browser-* 的 dist/main.js。 */
export async function sweepOrphanedBrowserBackends() {
  if (process.platform === 'win32') return [];
  let listing = '';
  try {
    listing = (await execute('/bin/ps', ['-axo', 'pid=,ppid=,command='], { maxBuffer: 16 * 1024 * 1024 })).stdout;
  } catch {
    return [];
  }
  const marker = `--state-dir ${join(tmpdir(), 'gravitybox-browser-')}`;
  const swept = [];
  for (const line of listing.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!match || match[2] !== '1') continue;
    const command = match[3];
    if (!command.includes(join('dist', 'main.js')) || !command.includes(marker)) continue;
    try {
      process.kill(Number(match[1]), 'SIGKILL');
      swept.push(Number(match[1]));
    } catch {}
  }
  return swept;
}

export function resolveBrowserChromeBin() {
  const candidates = [
    process.env.CHROME_BIN,
    process.env.CHROME_PATH,
    process.env.PUPPETEER_EXECUTABLE_PATH,
    TEST_CHROME_PATH,
    ...(process.platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
      : process.platform === 'win32'
        ? [
            process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
            process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
            process.env['PROGRAMFILES(X86)'] &&
              join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
            process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
            process.env['PROGRAMFILES(X86)'] &&
              join(process.env['PROGRAMFILES(X86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
          ]
        : process.platform === 'linux'
          ? ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
          : []),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  const primary = candidates[0] || TEST_CHROME_PATH || 'chrome';
  throw new Error(
    `未找到可用的测试浏览器：${primary}\n` +
    '请先运行 `node tools/setup-test-browser.mjs` 下载固定版本无头测试浏览器，' +
    '或安装 Google Chrome（/Applications/Google Chrome.app），也可通过 CHROME_BIN 指定兼容浏览器路径。',
  );
}

export async function runBrowserWorkerSession({
  suiteName,
  chromeBin,
  filter = '',
  runSuite,
}) {
  const temp = await mkdtemp(join(tmpdir(), `gravitybox-browser-${suiteName}-`));
  liveTempDirs.add(temp);
  const profile = join(temp, 'chrome');
  const state = join(temp, 'state');
  const server = createServer((req, res) => {
    if (req.url === '/fixture') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(fixtureBuffer);
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<title>External page</title><button>Settings</button>');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let chrome;
  let backend;
  let browserEndpoint;
  let port;
  let main;
  let second;
  let backendErrors = '';
  let chromeErrors = '';
  let updateDuration;
  let backendResources;
  let finalStatus;
  let finalHeap;
  const checks = [];

  async function until(fn, timeout = 8000, label = '') {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) {
      try {
        const result = await fn();
        if (result) return result;
      } catch (error) {
        last = error;
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    const hint = label ? ` [${label}]` : '';
    throw new Error(`等待条件超时${hint}${last ? `: ${last.message}` : ''}`);
  }

  async function command(cmd) {
    const target = await resolveClientIpcTarget(state);
    if (!target) throw new Error('IPC 目标未就绪');
    const basePayload = typeof cmd === 'object' ? cmd : { command: cmd };
    const payload = target.authToken ? { ...basePayload, authToken: target.authToken } : basePayload;
    return new Promise((resolve, reject) => {
      const socket = createConnection(target.endpoint);
      let buffer = '';
      let settled = false;
      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        if (err) reject(err);
        else resolve(value);
      };
      const timer = setTimeout(() => finish(new Error('命令超时')), 10000);
      timer.unref?.();
      socket.on('connect', () => {
        if (!socket.destroyed && !settled) socket.write(`${JSON.stringify(payload)}\n`);
      });
      socket.on('error', (err) => finish(err));
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        if (buffer.includes('\n')) {
          try {
            finish(null, JSON.parse(buffer.split('\n')[0]));
          } catch (err) {
            finish(err);
          }
        }
      });
      socket.on('end', () => {
        if (settled) return;
        if (buffer.includes('\n')) {
          try {
            finish(null, JSON.parse(buffer.split('\n')[0]));
          } catch (err) {
            finish(err);
          }
        } else {
          finish(new Error('IPC 连接在返回响应前提前关闭'));
        }
      });
      socket.on('close', () => {
        if (!settled) finish(new Error('IPC 连接在返回响应前提前关闭'));
      });
    });
  }

  async function text(cdp, selector) {
    return cdp.evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent`);
  }

  async function status() {
    return JSON.parse(await readFile(join(state, 'status.json'), 'utf8'));
  }

  async function check(name, fn) {
    if (filter && !name.toLowerCase().includes(filter)) {
      return;
    }
    try {
      await fn();
      checks.push({ name, passed: true });
      console.log('PASS', name);
    } catch (error) {
      const diagParts = [`FAIL [${suiteName}] ${name}: ${error?.message || error}`];
      if (backendErrors.trim()) diagParts.push(`backendErrors(tail): ${backendErrors.trim().slice(-600)}`);
      if (chromeErrors.trim()) diagParts.push(`chromeErrors(tail): ${chromeErrors.trim().slice(-600)}`);
      console.error(diagParts.join('\n'));
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
        suiteDiagnostics: {
          suiteName,
          checks,
          backendErrors,
          chromeErrors,
          browserEndpoint,
          chromeExit: { code: chrome?.exitCode, signal: chrome?.signalCode },
        },
      });
    }
  }

  async function documentReady(cdp) {
    await until(
      async () =>
        cdp
          .evaluate(
            `document.readyState === 'complete' && !!document.body && location.origin === ${JSON.stringify(origin)}`,
          )
          .catch(() => false),
      8000,
      'documentReady',
    );
  }

  async function normalizePage(cdp, { width = 1280, height = 800 } = {}) {
    await cdp.send('Page.enable').catch(() => {});
    await cdp
      .send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
      .catch(() => {});
    await cdp.send('Page.bringToFront').catch(() => {});
    await cdp
      .send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
      })
      .catch(() => {});
  }

  async function browserCommand(method, params) {
    const control = new CDP(browserEndpoint);
    try {
      await control.connect();
      return await control.send(method, params);
    } finally {
      control.close();
    }
  }

  async function openIsolatedPage(path = '/', viewport = {}) {
    const target = await browserCommand('Target.createTarget', { url: origin + path });
    const page = await until(
      async () =>
        (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(
          (t) => t.id === target.targetId,
        ),
      8000,
      `target ${path}`,
    );
    const cdp = new CDP(page.webSocketDebuggerUrl);
    await cdp.connect();
    await normalizePage(cdp, viewport);
    await documentReady(cdp);
    return { target, cdp };
  }

  function spawnBackend() {
    const child = spawn(
      process.execPath,
      [
        '--max-old-space-size=48',
        '--max-semi-space-size=2',
        join(root, 'dist/main.js'),
        '--state-dir',
        state,
        '--fixture-port',
        String(port),
        '--fixture-origin',
        origin,
        '--home-dir',
        temp,
        '--app-support-dir',
        temp,
        '--gemini-dir',
        join(temp, 'gemini'),
      ],
      {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...process.env, GRAVITYBOX_PROBE_LS: 'false' },
      },
    );
    trackChild(child);
    child.stderr.on('data', (chunk) => {
      backendErrors += chunk.toString();
    });
    return child;
  }

  try {
    await mkdir(profile);
    const chromeArgs = [
      '--headless=new',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--use-mock-keychain',
      '--password-store=basic',
      `--user-data-dir=${profile}`,
      '--remote-debugging-port=0',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-extensions',
      ...(process.platform === 'linux' && process.env.CI ? ['--no-sandbox'] : []),
      `${origin}/fixture`,
    ];
    chrome = trackChild(spawn(chromeBin, chromeArgs, { stdio: ['ignore', 'ignore', 'pipe'] }));
    chrome.stderr.on('data', (chunk) => {
      chromeErrors = (chromeErrors + chunk.toString()).slice(-16000);
    });
    port = await until(async () => {
      if (chrome.exitCode !== null) {
        throw new Error(`测试浏览器提前退出 (${chrome.exitCode}): ${chromeErrors.slice(-600)}`);
      }
      return Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
    }, 20000);
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    browserEndpoint = version.webSocketDebuggerUrl;
    const page = await until(async () =>
      (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(
        (target) => target.url === `${origin}/fixture`,
      ),
    );
    main = new CDP(page.webSocketDebuggerUrl);
    await main.connect();
    await normalizePage(main);
    await documentReady(main);
    const initialHeap = await main.send('Runtime.getHeapUsage');
    backend = spawnBackend();
    await until(async () => (await status()).mode === 'connected');

    const ctx = {
      root,
      temp,
      state,
      origin,
      port,
      chrome,
      page,
      get main() {
        return main;
      },
      set main(val) {
        main = val;
      },
      initialHeap,
      checks,
      check,
      until,
      command,
      text,
      status,
      documentReady,
      normalizePage,
      openIsolatedPage,
      browserCommand,
      execute,
      spawnBackend,
      get backend() {
        return backend;
      },
      set backend(val) {
        backend = val;
      },
      get second() {
        return second;
      },
      set second(val) {
        second = val;
      },
      get backendErrors() {
        return backendErrors;
      },
      appendBackendErrors(textChunk) {
        backendErrors += textChunk;
      },
      setUpdateDuration(ms) {
        updateDuration = ms;
      },
      async captureMetrics() {
        backendResources =
          process.platform === 'win32'
            ? ''
            : (await execute('/bin/ps', ['-p', String(backend.pid), '-o', 'rss=,%cpu=,time='])).stdout.trim();
        finalStatus = await status();
        finalHeap = await main.send('Runtime.getHeapUsage');
        return { backendResources, finalStatus, finalHeap };
      },
    };

    await runSuite(ctx);

    return {
      suiteName,
      browser: version.Browser,
      checks,
      updateDurationMs: updateDuration,
      backendResources,
      finalStatus,
      initialHeap,
      finalHeap,
      warnings: backendErrors,
    };
  } finally {
    if (backend?.exitCode === null) {
      try {
        await command('stop');
      } catch {
        backend.kill('SIGTERM');
      }
      // stop 仅代表命令已受理；必须等到进程真正退出，超时则强杀，避免删除临时目录后仍有后端驻留。
      if (!(await waitForExit(backend, 5000))) {
        backend.kill('SIGKILL');
        await waitForExit(backend, 2000);
      }
    }
    main?.close();
    second?.close();
    chrome?.kill('SIGTERM');
    if (chrome && !(await waitForExit(chrome, 3000))) chrome.kill('SIGKILL');
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => setTimeout(resolve, 150));
    await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    liveTempDirs.delete(temp);
  }
}
