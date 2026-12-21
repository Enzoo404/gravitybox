import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = fileURLToPath(new URL('./', import.meta.url));
const appRoot = resolve(scriptDir, '..');
const repoRoot = resolve(appRoot, '..', '..');
const distDir = join(appRoot, 'dist');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

export const UNRESOLVED_I18N_KEY_RE =
  /\b(?:nav|overview|accounts|usage|usage_log|insights|annual_report|settings|about|menu_panel|quota|ssh|common|status|sidebar|maintenance|pricing_sheet|assistant_account|oauth)\.[a-z][a-z0-9_.-]+\b/g;

/** Scan windows/app/src for any var(--*) CSS custom property not declared in styles/tokens.css. */
export async function findUndefinedCssVariables(srcRoot = join(appRoot, 'src')) {
  const tokensText = await readFile(join(srcRoot, 'styles', 'tokens.css'), 'utf8');
  const defined = new Set();
  for (const m of tokensText.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)) {
    defined.add(m[1]);
  }
  const missing = [];
  const walk = async (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (/\.(?:ts|tsx|css)$/.test(entry.name)) {
        const text = await readFile(full, 'utf8');
        const lines = text.split(/\r?\n/);
        lines.forEach((line, idx) => {
          for (const m of line.matchAll(/var\(\s*(--[a-zA-Z0-9-]+)\s*(?:,|\))/g)) {
            if (!defined.has(m[1])) {
              missing.push(`${m[1]} @ ${full.slice(srcRoot.length + 1)}:${idx + 1}`);
            }
          }
        });
      }
    }
  };
  await walk(srcRoot);
  return missing;
}

/** Browser-side helper snippet for exact alpha-composited WCAG 2.1 contrast & background alpha checks. */
const BROWSER_WCAG_HELPER = `
  const parseColor = (str) => {
    const m = String(str || '').match(/rgba?\\(\\s*([\\d.]+)[,\\s]+([\\d.]+)[,\\s]+([\\d.]+)(?:[,/\\s]+([\\d.]+))?\\s*\\)/i);
    if (!m) return { r: 0, g: 0, b: 0, a: 0 };
    return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
  };
  const blendOver = (fg, bg) => {
    const a = fg.a;
    return {
      r: fg.r * a + bg.r * (1 - a),
      g: fg.g * a + bg.g * (1 - a),
      b: fg.b * a + bg.b * (1 - a),
      a: 1,
    };
  };
  const effectiveBg = (el) => {
    const chain = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const c = parseColor(getComputedStyle(cur).backgroundColor);
      if (c.a > 0) chain.push(c);
      if (c.a >= 0.999) break;
      cur = cur.parentElement;
    }
    let acc = document.documentElement.dataset.theme === 'dark'
      ? { r: 28, g: 28, b: 30, a: 1 }
      : { r: 245, g: 246, b: 249, a: 1 };
    for (let i = chain.length - 1; i >= 0; i--) acc = blendOver(chain[i], acc);
    return acc;
  };
  const relLum = ({ r, g, b }) => {
    const ch = (v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
  };
  const contrastRatio = (fgEl, bgEl = fgEl) => {
    const bg = effectiveBg(bgEl);
    const rawFg = parseColor(getComputedStyle(fgEl).color);
    const fg = rawFg.a < 1 ? blendOver(rawFg, bg) : rawFg;
    const l1 = relLum(fg), l2 = relLum(bg);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
`;

/** Detect any unresolved GravityBox i18n keys in visible page text. */
export function detectUnresolvedI18nKeys(visibleText) {
  const found = new Set();
  for (const match of String(visibleText ?? '').matchAll(UNRESOLVED_I18N_KEY_RE)) {
    found.add(match[0]);
  }
  return [...found];
}

/** Locate a Chromium/Edge binary suitable for headless CDP smoke runs on macOS, Windows, or Linux. */
export function resolveSmokeBrowserBin({ env = process.env, platform = process.platform, projectRoot = repoRoot, exists = existsSync } = {}) {
  for (const key of ['CHROME_BIN', 'CHROME_PATH', 'PUPPETEER_EXECUTABLE_PATH', 'EDGE_BIN']) {
    const val = env?.[key]?.trim();
    if (val && exists(val)) return val;
  }
  const candidates = [];
  if (platform === 'darwin') {
    const cacheDir = join(projectRoot, '.cache');
    if (exists(cacheDir)) {
      try {
        const entries = readdirSync(cacheDir).filter(name => name.startsWith('test-chrome-')).sort().reverse();
        for (const name of entries) {
          candidates.push(join(cacheDir, name, 'chrome-headless-shell'));
        }
      } catch {}
    }
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  } else if (platform === 'win32') {
    const pf = env?.ProgramFiles || 'C:\\Program Files';
    const pf86 = env?.['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localAppData = env?.LOCALAPPDATA || '';
    candidates.push(
      join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    );
    if (localAppData) {
      candidates.push(
        join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      );
    }
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
    );
  }
  for (const candidate of candidates) {
    if (candidate && exists(candidate)) return candidate;
  }
  return null;
}

import { buildTauriMockInitScript } from './lib/mock-ipc.mjs';
import { MinimalCDP } from './lib/cdp-client.mjs';
export { buildTauriMockInitScript, MinimalCDP };

async function waitUntil(fn, timeoutMs = 10000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise(r => setTimeout(r, 60));
  }
  throw new Error(`等待超时 [${label}]${lastErr ? ': ' + lastErr.message : ''}`);
}

export function startDistServer({ preview = false, version = '1.4.4' } = {}) {
  const mockScript = preview ? buildTauriMockInitScript({ version }) : null;
  return new Promise((resolveSrv, rejectSrv) => {
    const server = createServer(async (req, res) => {
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        if (preview && url.pathname === '/__smoke_tauri_mock.js') {
          res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(mockScript);
          return;
        }
        if (url.pathname === '/favicon.ico' && !existsSync(join(distDir, 'favicon.ico'))) {
          res.writeHead(204, { 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
        const relPath = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
        const fullPath = resolve(distDir, relPath);
        if (!fullPath.startsWith(distDir + (process.platform === 'win32' ? '\\' : '/')) && fullPath !== join(distDir, 'index.html')) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }
        let data = await readFile(fullPath);
        const ext = extname(fullPath).toLowerCase();
        if (preview && ext === '.html') {
          const html = data.toString('utf8').replace('<head>', '<head><script src="/__smoke_tauri_mock.js"></script>');
          data = Buffer.from(html, 'utf8');
        }
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
        res.end(data);
      } catch {
        res.writeHead(404);
        res.end('Not Found');
      }
    });
    server.once('error', rejectSrv);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolveSrv({ server, origin: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function cliFlagValue(args, flag) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === flag) return args[i + 1] ?? null;
    if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  return null;
}

async function captureShot(cdp, screenshotDir, filename) {
  if (!screenshotDir) return;
  await new Promise(r => setTimeout(r, 150));
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
  await writeFile(join(screenshotDir, filename), Buffer.from(data, 'base64'));
}

async function assertViewHealthy(cdp, label, errors) {
  await new Promise(r => setTimeout(r, 120));
  assert.equal(errors.length, 0, `${label} 出现页面/控制台错误:\n${errors.join('\n')}`);
  const metrics = await cdp.evaluate(`(() => {
    const text = document.body?.innerText || '';
    const docEl = document.documentElement;
    const overflow = Math.max(0, (docEl.scrollWidth || 0) - (docEl.clientWidth || 0));
    return { textLen: text.trim().length, text, overflow, theme: docEl.dataset.theme || '' };
  })()`);
  assert.ok(metrics.textLen > 30, `${label} 页面文本为空或疑似白屏 (len=${metrics.textLen})`);
  assert.ok(metrics.overflow <= 4, `${label} 存在横向溢出 (${metrics.overflow}px)`);
  const unresolved = detectUnresolvedI18nKeys(metrics.text);
  assert.deepEqual(unresolved, [], `${label} 存在未解析的 i18n Key: ${unresolved.join(', ')}`);
  return metrics;
}

async function runSmoke({ screenshotDir = null } = {}) {
  const pkg = JSON.parse(await readFile(join(appRoot, 'package.json'), 'utf8'));
  const version = pkg.version || '1.4.4';
  if (!existsSync(join(distDir, 'index.html'))) {
    throw new Error(`未找到生产前端构建产物：${join(distDir, 'index.html')}，请先运行 npm --prefix windows/app run build`);
  }
  const browserBin = resolveSmokeBrowserBin();
  if (!browserBin) {
    throw new Error('未找到可用 Chromium/Edge 测试浏览器，请通过 CHROME_BIN 指定路径');
  }
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
  }

  const { server, origin } = await startDistServer({ preview: false, version });
  const profileDir = await mkdtemp(join(tmpdir(), 'gb-win-ui-smoke-'));
  let browser = null;
  let browserCdp = null;
  let browserStderr = '';
  const openClients = [];
  const checks = [];

  const runCheck = async (name, fn) => {
    const started = performance.now();
    await fn();
    const ms = Math.round(performance.now() - started);
    checks.push({ name, ok: true, ms });
    process.stdout.write(`[smoke-win-ui] PASS ${name} (${ms}ms)\n`);
  };

  try {
    browser = spawn(
      browserBin,
      [
        '--headless=new',
        '--disable-gpu',
        '--use-mock-keychain',
        '--password-store=basic',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--disable-extensions',
        `--user-data-dir=${profileDir}`,
        '--remote-debugging-port=0',
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
    );
    browser.stderr?.on('data', chunk => { browserStderr = (browserStderr + chunk.toString('utf8')).slice(-8000); });

    const port = await waitUntil(async () => {
      if (browser.exitCode !== null) {
        throw new Error(`测试浏览器提前退出 (code=${browser.exitCode}): ${browserStderr.slice(-400)}`);
      }
      const raw = await readFile(join(profileDir, 'DevToolsActivePort'), 'utf8');
      const num = Number(raw.split(/\r?\n/)[0]);
      return Number.isInteger(num) && num > 0 ? num : null;
    }, 20000, 'DevToolsActivePort');

    const versionInfo = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    browserCdp = new MinimalCDP(versionInfo.webSocketDebuggerUrl);
    await browserCdp.connect();
    openClients.push(browserCdp);

    const openMockedPage = async ({ hash, width, height, initialTheme = 'light', initialLanguage = 'zh-Hans', fixtureProfile = 'default' }) => {
      const { targetId } = await browserCdp.send('Target.createTarget', { url: 'about:blank' });
      const pageTarget = await waitUntil(async () => {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        return list.find(t => t.id === targetId) || null;
      }, 8000, `target ${hash}`);
      const cdp = new MinimalCDP(pageTarget.webSocketDebuggerUrl);
      await cdp.connect();
      openClients.push(cdp);

      const errors = [];
      await cdp.send('Page.enable');
      await cdp.send('Runtime.enable');
      await cdp.send('Log.enable').catch(() => {});
      cdp.on('Runtime.exceptionThrown', (params) => {
        const desc = params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || 'Uncaught exception';
        errors.push(`[exception] ${desc}`);
      });
      cdp.on('Runtime.consoleAPICalled', (params) => {
        if (params.type === 'error') {
          const msg = (params.args || []).map(a => a.value ?? a.description ?? a.type).join(' ');
          errors.push(`[console.error] ${msg}`);
        }
      });
      cdp.on('Log.entryAdded', (params) => {
        if (params.entry?.level === 'error') {
          const urlSuffix = params.entry.url ? ` (${params.entry.url})` : '';
          errors.push(`[log.error] ${params.entry.text || ''}${urlSuffix}`);
        }
      });

      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false });
      await cdp.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: initialTheme }],
      });
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: buildTauriMockInitScript({ version, initialTheme, initialLanguage, fixtureProfile }),
      });
      await cdp.send('Page.navigate', { url: `${origin}/index.html${hash}` });
      const readyExpr = hash.includes('#annual')
        ? `document.readyState === 'complete' && Boolean(document.querySelector('[data-testid="annual-report-modal"]'))`
        : `document.readyState === 'complete' && (document.body?.innerText?.trim()?.length || 0) > 40`;
      await waitUntil(async () => cdp.evaluate(readyExpr), 10000, `render ${hash}`);
      return { cdp, errors, targetId };
    };

    const { cdp: main, errors: mainErrors } = await openMockedPage({ hash: '#main', width: 1000, height: 700, initialTheme: 'light', initialLanguage: 'zh-Hans' });

    await runCheck('静态门禁-全仓 CSS 变量存在性校验 (tokens.css)', async () => {
      const undefinedVars = await findUndefinedCssVariables();
      assert.deepEqual(undefinedVars, [], `发现未在 tokens.css 中定义的 CSS 变量:\n${undefinedVars.join('\n')}`);
    });

    await runCheck('主窗口-总览页与缓存清理弹窗 (1000x700 浅色)', async () => {
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('alice@example.test') && document.body.innerText.includes('82%')`), 8000, 'overview data + quota');
      await assertViewHealthy(main, '总览页', mainErrors);
      await captureShot(main, screenshotDir, '01-overview-light.png');

      // Open and close Maintenance modal from header quick chip
      const openedMaint = await main.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('button')).find(b => /可释放|Reclaimable/i.test(b.textContent || ''));
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(openedMaint, true, '总览页未找到缓存清理入口按钮');
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('.gb-modal-overlay'))`), 5000, 'maintenance modal open');
      await assertViewHealthy(main, '缓存清理弹窗', mainErrors);
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('.gb-modal-overlay')`), 5000, 'maintenance modal close');
    });

    await runCheck('主窗口-账号页、1.3.0 隐私遮挡与添加账号弹窗', async () => {
      await main.evaluate(`document.querySelectorAll('.gb-nav-item')[1]?.click()`);
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('alice@example.test') && document.body.innerText.includes('bob@example.test')`), 8000, 'accounts list');
      await assertViewHealthy(main, '账号页', mainErrors);
      // Verify friendly monitored model display name & .gb-pill-truncate structural ellipsis
      const accountsCheck = await main.evaluate(`(() => {
        const text = document.body.innerText || '';
        const pills = Array.from(document.querySelectorAll('.gb-pill-truncate'));
        const missingEllipsis = pills.filter((p) => !p.querySelector('.gb-ellipsis-text')).length;
        return {
          hasFriendlyModel: text.includes('Gemini 3 Pro') && !text.includes('gemini-3-pro-high'),
          pillCount: pills.length,
          missingEllipsis,
        };
      })()`);
      assert.equal(accountsCheck.hasFriendlyModel, true, '账号页备用推荐应展示友好模型名（Gemini 3 Pro），不应暴露原始 slug');
      assert.ok(accountsCheck.pillCount > 0, '账号页应存在 .gb-pill-truncate 胶囊以验证省略结构');
      assert.equal(accountsCheck.missingEllipsis, 0, `存在 ${accountsCheck.missingEllipsis} 个 .gb-pill-truncate 缺少 .gb-ellipsis-text 子节点`);
      await captureShot(main, screenshotDir, '02-accounts-light.png');

      // Toggle 1.3.0 privacy mask
      await main.evaluate(`document.querySelector('.gb-privacy-eye-btn')?.click()`);
      await waitUntil(async () => main.evaluate(`document.querySelector('.gb-privacy-eye-btn')?.getAttribute('aria-pressed') === 'true' && !document.body.innerText.includes('alice@example.test')`), 5000, 'privacy mask on');
      await assertViewHealthy(main, '账号页-隐私遮挡', mainErrors);
      await captureShot(main, screenshotDir, '03-accounts-masked.png');

      // Restore privacy mask off
      await main.evaluate(`document.querySelector('.gb-privacy-eye-btn')?.click()`);
      await waitUntil(async () => main.evaluate(`document.querySelector('.gb-privacy-eye-btn')?.getAttribute('aria-pressed') === 'false' && document.body.innerText.includes('alice@example.test')`), 5000, 'privacy mask off');

      // Open AddAccountModal and verify B07-01 negative business-error paths (save & backup)
      const openedAddAccount = await main.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('.gb-page-header button')).find(b => /管理账号|添加账号|Manage Accounts|Add Account/i.test(b.textContent || ''));
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(openedAddAccount, true, '账号页未找到管理/添加账号按钮');
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('.gb-modal-overlay'))`), 5000, 'add account modal open');
      await assertViewHealthy(main, '添加账号弹窗', mainErrors);

      // B07-01 (1): account_save_current returns transport OK + { ok: false, error } -> modal stays open, no success toast, error visible
      await main.evaluate(`(() => {
        window.__GB_SMOKE_STATE__.backendOverrides = {
          account_save_current: { ok: false, error: '当前未检测到有效登录凭据（负向测试）' },
        };
        const btn = Array.from(document.querySelectorAll('.gb-modal-overlay button')).find(b => /保存当前账号|Save Current/i.test(b.textContent || ''));
        if (!btn) throw new Error('missing save current button');
        btn.click();
      })()`);
      await waitUntil(
        async () => main.evaluate(`document.querySelector('.gb-modal-overlay')?.innerText.includes('当前未检测到有效登录凭据（负向测试）')`),
        5000,
        'save current business error rendered in modal',
      );
      const saveErrState = await main.evaluate(`({
        modalOpen: Boolean(document.querySelector('.gb-modal-overlay')),
        bodyText: document.body.innerText,
      })`);
      assert.equal(saveErrState.modalOpen, true, 'B07-01: 保存账号业务失败时弹窗不得自动关闭');
      assert.ok(!/账号已保存|Account saved/i.test(saveErrState.bodyText), 'B07-01: 保存账号业务失败不得出现成功提示');

      // B07-01 (2): account_export_backup returns { ok: false, error } -> modal stays open, no export success toast, error visible
      await main.evaluate(`(() => {
        window.__GB_SMOKE_STATE__.nextSaveDialogPath = 'C:\\\\Users\\\\demo\\\\Desktop\\\\gb-negative-backup.json';
        window.__GB_SMOKE_STATE__.backendOverrides = {
          account_export_backup: { ok: false, error: '备份目录不可写（负向测试）' },
        };
        const btn = Array.from(document.querySelectorAll('.gb-modal-overlay button')).find(b => /导出备份|Export Backup|导出/i.test(b.textContent || ''));
        if (!btn) throw new Error('missing export button');
        btn.click();
      })()`);
      await waitUntil(
        async () => main.evaluate(`Array.from(document.querySelectorAll('.gb-modal-overlay button')).some(b => /继续导出|Continue Export/i.test(b.textContent || ''))`),
        5000,
        'export picker modal open',
      );
      await main.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('.gb-modal-overlay button')).find(b => /继续导出|Continue Export/i.test(b.textContent || ''));
        if (!btn) throw new Error('missing confirm export button');
        btn.click();
      })()`);
      await waitUntil(
        async () => main.evaluate(`document.querySelector('.gb-modal-overlay')?.innerText.includes('备份目录不可写（负向测试）')`),
        5000,
        'export backup business error rendered in modal',
      );
      const exportErrState = await main.evaluate(`({
        modalOpen: Boolean(document.querySelector('.gb-modal-overlay')),
        bodyText: document.body.innerText,
      })`);
      assert.equal(exportErrState.modalOpen, true, 'B07-01: 导出备份业务失败时弹窗不得自动关闭');
      assert.ok(!/已导出 .* 个账号|Exported .* account/i.test(exportErrState.bodyText), 'B07-01: 导出备份业务失败不得出现成功提示');

      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('.gb-modal-overlay')`), 5000, 'add account modal close');

      // B07-01 (3): account_switch returns { ok: false, error } -> error toast shown, never "switched to"
      await main.evaluate(`(() => {
        window.__GB_SMOKE_STATE__.backendOverrides = {
          account_switch_preflight: { ok: true, uiRunning: false, insidersRunning: false, detachedDaemonCount: 0, detachedDaemonKinds: [], detachedDaemonPids: [] },
          account_switch: { ok: false, error: '目标账号凭据校验拒绝（负向测试）' },
        };
        const btn = Array.from(document.querySelectorAll('button')).find(b => /^切换账号$|^Switch$/i.test((b.textContent || '').trim()));
        if (!btn) throw new Error('missing switch button');
        btn.click();
      })()`);
      await waitUntil(
        async () => main.evaluate(`Boolean(document.querySelector('.gb-modal-overlay')) || document.body.innerText.includes('目标账号凭据校验拒绝（负向测试）')`),
        5000,
        'switch confirm or error visible',
      );
      const hasConfirmModal = await main.evaluate(`Boolean(document.querySelector('.gb-modal-overlay'))`);
      if (hasConfirmModal) {
        await main.evaluate(`(() => {
          const btn = Array.from(document.querySelectorAll('.gb-modal-overlay button.gb-btn-primary, .gb-modal-overlay button.gb-btn-danger'))[0];
          if (btn) btn.click();
        })()`);
      }
      await waitUntil(
        async () => main.evaluate(`document.body.innerText.includes('目标账号凭据校验拒绝（负向测试）')`),
        5000,
        'account switch business error toast visible',
      );
      const switchErrText = await main.evaluate(`document.body.innerText`);
      assert.ok(!/已切换至|Switched to/i.test(switchErrText), 'B07-01: 切号业务失败不得提示已切换成功');
    });

    await runCheck('主窗口-用量页、1.3.0 按思考档切换、自定义日历与明细/定价弹窗', async () => {
      await main.evaluate(`document.querySelectorAll('.gb-nav-item')[2]?.click()`);
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('81.2') && document.body.innerText.includes('Claude Sonnet 4.6')`), 8000, 'usage loaded');
      await assertViewHealthy(main, '用量页-按模型', mainErrors);
      await captureShot(main, screenshotDir, '04-usage-model.png');

      // Verify v1.3.1 single-row UsagePage header (no legacy second context-bar row) & merged scope menu
      const headerLayoutCheck = await main.evaluate(`(() => {
        const row = document.querySelector('[data-testid="win-usage-header-row"]');
        const legacyBar = document.querySelector('.gb-usage-context-bar');
        const title = row?.querySelector('.gb-page-title');
        const scopeBtn = document.querySelector('[data-testid="win-usage-scope-trigger"]');
        const periodSeg = document.querySelector('[data-testid="win-usage-period-segment"]');
        const moreBtn = document.querySelector('[data-testid="win-usage-custom-trigger"]');
        const refreshBtn = document.querySelector('[data-testid="win-usage-refresh-btn"]');
        const exportBtn = document.querySelector('[data-testid="win-usage-export-btn"]');
        if (!row || !title || !moreBtn || !refreshBtn || !exportBtn) return null;
        const rowRect = row.getBoundingClientRect();
        const rects = [title, scopeBtn, periodSeg, moreBtn, refreshBtn, exportBtn]
          .filter(Boolean)
          .map((el) => el.getBoundingClientRect());
        const singleRow = rects.every((r) => Math.abs((r.top + r.bottom) / 2 - (rowRect.top + rowRect.bottom) / 2) <= 6);
        const noOverflow = rects.every((r) => r.right <= rowRect.right + 1.5);
        let noOverlap = true;
        for (let i = 1; i < rects.length; i += 1) {
          if (rects[i - 1].right > rects[i].left + 1) noOverlap = false;
        }
        return {
          hasLegacyBar: Boolean(legacyBar),
          singleRow,
          noOverflow,
          noOverlap,
          scopeVisible: Boolean(scopeBtn),
          scopeText: scopeBtn?.textContent?.trim() || '',
          moreText: moreBtn.textContent?.trim() || '',
          periodVisible: Boolean(periodSeg),
        };
      })()`);
      assert.ok(headerLayoutCheck && !headerLayoutCheck.hasLegacyBar, '用量页不应再渲染旧的第二行 .gb-usage-context-bar');
      assert.ok(headerLayoutCheck.singleRow && headerLayoutCheck.noOverflow && headerLayoutCheck.noOverlap, `用量页单行顶栏对齐/防重叠检查失败: ${JSON.stringify(headerLayoutCheck)}`);
      assert.ok(headerLayoutCheck.scopeVisible && headerLayoutCheck.periodVisible, `默认宽度下应同时显示作用域胶囊与 4 段常用周期: ${JSON.stringify(headerLayoutCheck)}`);
      assert.match(headerLayoutCheck.moreText, /更多|More/, `时间胶囊未选中自定义时应显示「更多/More」(实际: ${headerLayoutCheck.moreText})`);

      // Open merged scope menu and verify grouped Environment/Account items + abbreviated label on selection
      await main.evaluate(`document.querySelector('[data-testid="win-usage-scope-trigger"]')?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-scope-menu"]'))`), 5000, 'usage scope menu');
      const scopeMenuInfo = await main.evaluate(`(() => {
        ${BROWSER_WCAG_HELPER}
        const m = document.querySelector('[data-testid="win-usage-scope-menu"]');
        if (!m) return null;
        return {
          alpha: parseColor(getComputedStyle(m).backgroundColor).a,
          text: m.innerText || '',
          itemCount: m.querySelectorAll('.gb-usage-scope-item').length,
        };
      })()`);
      assert.ok(scopeMenuInfo && scopeMenuInfo.alpha >= 0.85 && scopeMenuInfo.itemCount >= 2, `作用域菜单检查失败: ${JSON.stringify(scopeMenuInfo)}`);
      const pickedAcc = await main.evaluate(`(() => {
        const items = Array.from(document.querySelectorAll('[data-testid^="win-usage-scope-acc-"]'))
          .filter((el) => el.getAttribute('data-testid') !== 'win-usage-scope-acc-all');
        if (!items.length) return false;
        items[0].click();
        return true;
      })()`);
      assert.equal(pickedAcc, true, '作用域菜单中未找到具体账号选项');
      await waitUntil(async () => main.evaluate(`!document.querySelector('[data-testid="win-usage-scope-menu"]')`), 5000, 'scope menu close after pick');
      const activeScopeCheck = await main.evaluate(`(() => {
        const btn = document.querySelector('[data-testid="win-usage-scope-trigger"]');
        return { active: Boolean(btn?.classList.contains('is-active')), text: btn?.textContent?.trim() || '' };
      })()`);
      assert.ok(activeScopeCheck.active && activeScopeCheck.text.length > 0 && !activeScopeCheck.text.includes('@'), `选中账号后作用域胶囊应激活并显示简称（不含 @）: ${JSON.stringify(activeScopeCheck)}`);
      // Reset account back to all
      await main.evaluate(`document.querySelector('[data-testid="win-usage-scope-trigger"]')?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-scope-acc-all"]'))`), 5000, 'scope menu reopen');
      await main.evaluate(`document.querySelector('[data-testid="win-usage-scope-acc-all"]')?.click()`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('[data-testid="win-usage-scope-menu"]')`), 5000, 'scope menu close reset');

      // Switch to 1.3.0 thinking effort split (now anchored in Model Breakdown card header)
      const switchedEffort = await main.evaluate(`(() => {
        const seg = document.querySelector('[data-testid="win-usage-breakdown-header"] [data-testid="win-usage-effort-segment"]');
        if (!seg) return false;
        const btns = Array.from(seg.querySelectorAll('.gb-segmented-btn'));
        const target = btns.find(b => /思考档|Thinking|Effort/i.test(b.textContent || ''));
        if (!target) return false;
        target.click();
        return true;
      })()`);
      assert.equal(switchedEffort, true, '未在模型用量卡片标题栏找到「按思考档」切换按钮');
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('High') && document.body.innerText.includes('Low')`), 5000, 'thinking effort badges');
      await assertViewHealthy(main, '用量页-按思考档', mainErrors);
      await captureShot(main, screenshotDir, '05-usage-thinking.png');

      // Switch to hybrid custom date range popover (official cycles + embedded calendar)
      const switchedCustom = await main.evaluate(`(() => {
        const trigger = document.querySelector('[data-testid="win-usage-custom-trigger"]');
        if (!trigger) return false;
        trigger.click();
        return true;
      })()`);
      assert.equal(switchedCustom, true, '未找到「更多」日期区间按钮');
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-custom-popover"], [role="dialog"]'))`), 5000, 'custom range popover');
      await assertViewHealthy(main, '用量页-自定义日历', mainErrors);
      const customPopoverCheck = await main.evaluate(`(() => {
        ${BROWSER_WCAG_HELPER}
        const pop = document.querySelector('[data-testid="win-usage-custom-popover"]');
        if (!pop) return null;
        const bg = parseColor(getComputedStyle(pop).backgroundColor);
        const rect = pop.getBoundingClientRect();
        const selectedDays = Array.from(pop.querySelectorAll('.gb-calendar-day.is-selected'));
        const dayContrasts = selectedDays.map((d) => {
          const circle = d.querySelector('.gb-calendar-day-circle') || d;
          return contrastRatio(d, circle);
        });
        const hintEl = pop.querySelector('[data-testid="win-custom-calendar-hint"]');
        const calBoxEl = pop.querySelector('.gb-custom-range-calendar-box');
        const hintRect = hintEl ? hintEl.getBoundingClientRect() : null;
        const calBoxRect = calBoxEl ? calBoxEl.getBoundingClientRect() : null;
        return {
          alpha: bg.a,
          left: rect.left,
          right: rect.right,
          height: rect.height,
          innerWidth: window.innerWidth,
          selectedCount: selectedDays.length,
          minDayContrast: dayContrasts.length ? Math.min(...dayContrasts) : 0,
          hintText: (hintEl?.textContent || '').trim(),
          hintInsetOffset: hintRect && calBoxRect ? hintRect.left - calBoxRect.left : -1,
        };
      })()`);
      assert.ok(customPopoverCheck && customPopoverCheck.alpha >= 0.85, `UsageCustomRangePopover 背景不透明度不足 (alpha=${customPopoverCheck?.alpha})`);
      assert.ok(customPopoverCheck.left >= 0 && customPopoverCheck.right <= customPopoverCheck.innerWidth, `UsageCustomRangePopover 越界 (${customPopoverCheck.left}..${customPopoverCheck.right} / ${customPopoverCheck.innerWidth})`);
      assert.ok(customPopoverCheck.selectedCount > 0 && customPopoverCheck.minDayContrast >= 4.5, `自定义日历选中日期对比度不足 (${customPopoverCheck.minDayContrast.toFixed(2)})`);
      assert.equal(customPopoverCheck.hintText, '点击日历选择起止日期', `日历底栏提示文案应为「点击日历选择起止日期」，实际: ${customPopoverCheck.hintText}`);
      assert.ok(customPopoverCheck.hintInsetOffset >= 8 && customPopoverCheck.hintInsetOffset <= 14, `日历底栏提示应与日历卡片 10px 内边距齐平，实际偏移 ${customPopoverCheck.hintInsetOffset}`);

      // Verify in-place days <-> months <-> years drill-down, zero height jump, and Escape layer return
      await main.evaluate(`document.querySelector('[data-testid="win-calendar-title-btn"]')?.click()`);
      await waitUntil(async () => main.evaluate(`document.querySelectorAll('[data-testid="win-calendar-months-grid"] .gb-calendar-picker-cell').length === 12`), 5000, 'calendar months grid');
      const monthsHeight = await main.evaluate(`document.querySelector('[data-testid="win-usage-custom-popover"]')?.getBoundingClientRect().height || 0`);
      assert.ok(Math.abs(monthsHeight - customPopoverCheck.height) <= 2, `切至月份网格时浮层高度不应跳动 (${monthsHeight} vs ${customPopoverCheck.height})`);

      await main.evaluate(`document.querySelector('[data-testid="win-calendar-title-btn"]')?.click()`);
      await waitUntil(async () => main.evaluate(`document.querySelectorAll('[data-testid="win-calendar-years-grid"] .gb-calendar-picker-cell').length === 12`), 5000, 'calendar years grid');
      const yearsHeight = await main.evaluate(`document.querySelector('[data-testid="win-usage-custom-popover"]')?.getBoundingClientRect().height || 0`);
      assert.ok(Math.abs(yearsHeight - customPopoverCheck.height) <= 2, `切至年份网格时浮层高度不应跳动 (${yearsHeight} vs ${customPopoverCheck.height})`);

      await main.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-calendar-months-grid"]')) && Boolean(document.querySelector('[data-testid="win-usage-custom-popover"]'))`), 5000, 'Escape from years returns to months without closing popover');

      await main.evaluate(`document.querySelector('[data-testid="win-calendar-title-btn"]')?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-calendar-year-2024"]'))`), 5000, 're-enter years grid');
      await main.evaluate(`document.querySelector('[data-testid="win-calendar-year-2024"]')?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-calendar-months-grid"]')) && (document.querySelector('[data-testid="win-calendar-title-btn"]')?.textContent || '').includes('2024')`), 5000, 'select year 2024 transitions to months');
      await main.evaluate(`document.querySelector('[data-testid="win-calendar-month-5"]')?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('.gb-calendar-grid')) && (document.querySelector('[data-testid="win-calendar-title-btn"]')?.textContent || '').includes('2024年5月')`), 5000, 'select month 5 transitions back to 2024-05 days grid');

      await captureShot(main, screenshotDir, '06-usage-custom-datepicker.png');
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('[data-testid="win-usage-custom-popover"]')`), 5000, 'custom range popover close');

      // Open UsagePage export menu and assert opaque surface
      const openedUsageExport = await main.evaluate(`(() => {
        const btn = document.querySelector('[data-testid="win-usage-export-btn"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(openedUsageExport, true, '用量页未找到导出下拉按钮');
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-export-menu"]'))`), 5000, 'usage export menu');
      const usageExportAlpha = await main.evaluate(`(() => {
        ${BROWSER_WCAG_HELPER}
        const m = document.querySelector('[data-testid="win-usage-export-menu"]');
        return m ? parseColor(getComputedStyle(m).backgroundColor).a : 0;
      })()`);
      assert.ok(usageExportAlpha >= 0.85, `UsagePage 导出菜单背景不透明度不足 (alpha=${usageExportAlpha})`);
      await main.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('[data-testid="win-usage-export-menu"]')`), 5000, 'usage export menu close');

      // Open and close UsageLogModal and verify its export menu opacity
      const openedLog = await main.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('button')).find(b => /请求明细|Request Log/i.test(b.textContent || ''));
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(openedLog, true, '用量页未找到请求明细按钮');
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('.gb-modal-overlay')) && document.body.innerText.includes('Gemini 3.1 Pro') && Boolean(document.querySelector('.gb-modal-overlay [title="gemini-3.1-pro-high"]'))`), 5000, 'usage log modal');
      await assertViewHealthy(main, '请求明细弹窗', mainErrors);
      const openedLogExport = await main.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('.gb-modal-overlay button')).find(b => b.getAttribute('aria-haspopup') === 'menu');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(openedLogExport, true, '请求明细弹窗未找到导出下拉按钮');
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-log-export-menu"]'))`), 5000, 'usage log export menu');
      const logExportAlpha = await main.evaluate(`(() => {
        ${BROWSER_WCAG_HELPER}
        const m = document.querySelector('[data-testid="win-usage-log-export-menu"]');
        return m ? parseColor(getComputedStyle(m).backgroundColor).a : 0;
      })()`);
      assert.ok(logExportAlpha >= 0.85, `UsageLogModal 导出菜单背景不透明度不足 (alpha=${logExportAlpha})`);
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('.gb-modal-overlay')`), 5000, 'usage log modal close');

      const openedPricing = await main.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('button')).find(b => /价格基准|Pricing/i.test(b.textContent || ''));
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(openedPricing, true, '用量页未找到价格基准按钮');
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('.gb-modal-overlay')) && document.body.innerText.includes('$10.00')`), 5000, 'pricing modal');
      await assertViewHealthy(main, '价格基准弹窗', mainErrors);
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('.gb-modal-overlay')`), 5000, 'pricing modal close');

      // Verify inline Quota Equivalence, Pricing & Request Log disclosure pills (unified capsule style, no trailing ellipsis, AA contrast) & 2x2 comparison modal
      const pillMetrics = await main.evaluate(`(() => {
        ${BROWSER_WCAG_HELPER}
        const pill = document.querySelector('[data-testid="win-usage-quota-est-btn"]');
        const reqPill = document.querySelector('[data-testid="win-usage-request-details-btn"]');
        const pricingPill = document.querySelector('[data-testid="win-usage-pricing-btn"]');
        const heading = document.querySelector('[data-testid="win-usage-trend-heading"]');
        if (!pill || !reqPill || !pricingPill) return null;
        const pRect = pill.getBoundingClientRect();
        const rRect = reqPill.getBoundingClientRect();
        const prRect = pricingPill.getBoundingClientRect();
        const hRect = heading ? heading.getBoundingClientRect() : null;
        const overlap = hRect
          ? pRect.left < hRect.right + 1 &&
            pRect.right > hRect.left - 1 &&
            pRect.top < hRect.bottom + 1 &&
            pRect.bottom > hRect.top - 1
          : false;
        return {
          visible: pRect.width > 20 && Math.abs(pRect.height - 24) <= 1,
          reqVisible: rRect.width > 20 && Math.abs(rRect.height - pRect.height) <= 1,
          pricingVisible: prRect.width > 20 && Math.abs(prRect.height - pRect.height) <= 1,
          allUnifiedClass:
            pill.classList.contains('gb-disclosure-pill') &&
            reqPill.classList.contains('gb-disclosure-pill') &&
            pricingPill.classList.contains('gb-disclosure-pill') &&
            !pill.classList.contains('gb-usage-inline-pill-accent'),
          reqHasPillClass: reqPill.classList.contains('gb-usage-inline-pill'),
          reqHasChevron: Boolean(reqPill.querySelector('.gb-usage-inline-pill-chevron')),
          pricingHasChevron: Boolean(pricingPill.querySelector('.gb-disclosure-pill-chevron')),
          reqText: (reqPill.textContent || '').trim(),
          reqContrast: contrastRatio(reqPill),
          pricingContrast: contrastRatio(pricingPill),
          overlap,
          contrast: contrastRatio(pill),
          quotaCmdsBefore: window.__GB_SMOKE_STATE__.backendCommands.filter((c) => /^quota_refresh/.test(c)).length,
        };
      })()`);
      assert.ok(pillMetrics && pillMetrics.visible, '用量页未渲染 Token 用量标题右侧 24px 胶囊入口');
      assert.ok(pillMetrics.allUnifiedClass && pillMetrics.pricingVisible && pillMetrics.pricingHasChevron, `用量页三个弹卡入口必须共享 gb-disclosure-pill 全胶囊样式与右箭头 (${JSON.stringify(pillMetrics)})`);
      assert.ok(pillMetrics.reqVisible && pillMetrics.reqHasPillClass && pillMetrics.reqHasChevron, `请求明细按钮应共用 gb-usage-inline-pill 胶囊样式与右箭头 (${JSON.stringify(pillMetrics)})`);
      assert.equal(pillMetrics.reqText, '请求明细', `请求明细按钮应去掉省略号，实际: ${pillMetrics.reqText}`);
      assert.ok(pillMetrics.reqContrast >= 4.5, `「请求明细」微胶囊文字对比度不足 (${pillMetrics.reqContrast.toFixed(2)})`);
      assert.ok(pillMetrics.pricingContrast >= 4.5, `「价格基准」微胶囊文字对比度不足 (${pillMetrics.pricingContrast.toFixed(2)})`);
      assert.equal(pillMetrics.overlap, false, '「≈ 额度估算」微胶囊与右上角趋势标题发生矩形碰撞');
      assert.ok(pillMetrics.contrast >= 4.5, `「≈ 额度估算」微胶囊文字对比度不足 (${pillMetrics.contrast.toFixed(2)})`);

      await main.evaluate(`document.querySelector('[data-testid="win-usage-quota-est-btn"]')?.click()`);
      await waitUntil(
        async () =>
          main.evaluate(
            `Boolean(document.querySelector('[data-testid="win-quota-est-modal"]')) && document.querySelectorAll('.gb-quota-est-card').length === 4 && (document.querySelector('[data-testid="win-quota-est-modal"]')?.innerText || '').includes('$')`,
          ),
        5000,
        'quota equivalence 2x2 modal loaded',
      );
      await assertViewHealthy(main, '官方额度估算弹窗', mainErrors);
      const modalCheck = await main.evaluate(`(() => {
        ${BROWSER_WCAG_HELPER}
        const panel = document.querySelector('.gb-modal-panel');
        const cards = Array.from(document.querySelectorAll('.gb-quota-est-card'));
        const cardTitles = cards.map((c) => (c.querySelector('.gb-quota-est-card-title')?.textContent || '').trim());
        const cardMetrics = cards.map((c) => {
          const r = c.getBoundingClientRect();
          const bg = parseColor(getComputedStyle(c).backgroundColor);
          const hero = c.querySelector('.gb-quota-est-hero:not(.is-dash)');
          return {
            w: r.width,
            h: r.height,
            isReady: c.classList.contains('is-ready'),
            bgAlpha: bg.a,
            textLen: (c.innerText || '').trim().length,
            heroContrast: hero ? contrastRatio(hero, c) : null,
          };
        });
        const readyContrasts = cardMetrics.map((m) => m.heroContrast).filter((v) => typeof v === 'number');
        const quotaCmdsAfter = window.__GB_SMOKE_STATE__.backendCommands.filter((c) => /^quota_refresh/.test(c)).length;
        return {
          panelAlpha: panel ? parseColor(getComputedStyle(panel).backgroundColor).a : 0,
          cardCount: cards.length,
          cardTitles,
          allVisible: cardMetrics.every((m) => m.w > 180 && m.h > 80 && m.textLen > 12 && (!m.isReady || m.bgAlpha >= 0.65)),
          minHeroContrast: readyContrasts.length ? Math.min(...readyContrasts) : 0,
          quotaCmdsAfter,
        };
      })()`);
      assert.ok(modalCheck.panelAlpha >= 0.65, `官方额度估算弹窗面板背景过透 (alpha=${modalCheck.panelAlpha})`);
      assert.equal(modalCheck.cardCount, 4, `官方额度估算弹窗应展示 4 张 2x2 卡片，实际 ${modalCheck.cardCount}`);
      assert.ok(
        modalCheck.cardTitles.some((s) => s.includes('5 小时')) && modalCheck.cardTitles.some((s) => s.includes('每周')),
        `官方额度估算卡片标题应包含「5 小时」与「每周」，实际 ${JSON.stringify(modalCheck.cardTitles)}`,
      );
      assert.equal(modalCheck.allVisible, true, '官方额度估算弹窗存在不可见或透明卡片');
      assert.ok(modalCheck.minHeroContrast >= 4.5, `官方额度估算卡片主值对比度不足 (${modalCheck.minHeroContrast.toFixed(2)})`);
      assert.equal(
        modalCheck.quotaCmdsAfter,
        pillMetrics.quotaCmdsBefore,
        '打开官方额度估算弹窗时严禁触发任何后台配额刷新 RPC',
      );

      // Verify rules popover opens from info button, keeps tier pct labels unclipped, uses $20/10%/$200 example, keeps footer footnote, and first Escape dismisses only the popover
      await main.evaluate(`document.querySelector('[data-testid="win-quota-est-info-btn"]')?.click()`);
      await waitUntil(
        async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-quota-est-rules-popover"]'))`),
        3000,
        'quota est rules popover opened',
      );
      const rulesCheck = await main.evaluate(`(() => {
        const pctEls = Array.from(document.querySelectorAll('[data-testid="win-quota-est-rules-popover"] .gb-quota-est-popover-pct'));
        const detailEls = Array.from(document.querySelectorAll('[data-testid="win-quota-est-rules-popover"] .gb-quota-est-popover-tier-detail'));
        const pctTexts = pctEls.map((el) => (el.textContent || '').trim());
        const detailLefts = detailEls.map((el) => el.getBoundingClientRect().left);
        const allPctUnclipped = pctEls.length === 3 && pctEls.every((el) => el.scrollWidth <= el.clientWidth + 1);
        const allDetailsAligned = detailLefts.length === 3 && detailLefts.every((x) => Math.abs(x - detailLefts[0]) <= 0.5);
        const footText = (document.querySelector('.gb-quota-est-footnote')?.textContent || '').trim();
        const popoverText = (document.querySelector('[data-testid="win-quota-est-rules-popover"]')?.innerText || '').trim();
        return { pctTexts, allPctUnclipped, allDetailsAligned, footText, popoverText };
      })()`);
      assert.equal(rulesCheck.allPctUnclipped, true, `估算说明左列阈值发生挤压裁切: ${JSON.stringify(rulesCheck)}`);
      assert.equal(rulesCheck.allDetailsAligned, true, `估算说明右侧解释列未严格左对齐: ${JSON.stringify(rulesCheck)}`);
      assert.ok(rulesCheck.pctTexts.includes('≥ 5%') && !rulesCheck.pctTexts.includes('5%–14%'), `估算说明应为 3 档（含 ≥ 5%、不含 5%–14%），实际: ${JSON.stringify(rulesCheck.pctTexts)}`);
      assert.ok(rulesCheck.footText.includes('「已花费用 ÷ 已用比例」'), `底部注脚应保留「已花费用 ÷ 已用比例」，实际: ${rulesCheck.footText}`);
      assert.ok(rulesCheck.popoverText.includes('$20') && rulesCheck.popoverText.includes('10%') && rulesCheck.popoverText.includes('$200'), `估算说明公式示例应为 $20 / 10% / $200`);
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(
        async () => main.evaluate(`!document.querySelector('[data-testid="win-quota-est-rules-popover"]') && Boolean(document.querySelector('[data-testid="win-quota-est-modal"]'))`),
        3000,
        'first Escape closed rules popover without closing modal',
      );

      // Verify ≈ prefix on full USD & Tokens subline, plus inline quota refresh failure banner display
      const estFormatOk = await main.evaluate(`(() => {
        const heroes = Array.from(document.querySelectorAll('.gb-quota-est-hero:not(.is-dash)'));
        const subs = Array.from(document.querySelectorAll('.gb-quota-est-card.is-ready .gb-quota-est-subline'));
        return heroes.length > 0 && heroes.every((el) => /^[≈≥]\\s*\\$/.test((el.textContent || '').trim()))
          && subs.length > 0 && subs.every((el) => /^≈\\s+\\S+\\s+tokens/.test((el.textContent || '').trim()));
      })()`);
      assert.equal(estFormatOk, true, '官方额度估算卡片主值与满额 Token 必须展示 ≈ 前缀');
      await main.evaluate(`window.__GB_SMOKE_STATE__.failNextQuotaRefresh = 'Simulated quota refresh failure'; document.querySelector('[data-testid="win-quota-est-refresh-btn"]')?.click();`);
      await waitUntil(
        async () => main.evaluate(`(document.querySelector('[data-testid="win-quota-est-error-banner"]')?.innerText || '').includes('Simulated quota refresh failure')`),
        5000,
        'quota est inline refresh error banner',
      );

      // Verify no redundant standalone privacy toggle inside modal, and live sync with global Ctrl+Shift+M shortcut
      const hasStandaloneMaskBtn = await main.evaluate(`Boolean(document.querySelector('[data-testid="win-quota-est-mask-btn"]'))`);
      assert.equal(hasStandaloneMaskBtn, false, '官方额度估算弹窗不应再渲染冗余的独立遮挡开关');
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'M', ctrlKey: true, shiftKey: true, bubbles: true }))`);
      await waitUntil(
        async () =>
          main.evaluate(
            `!(document.querySelector('[data-testid="win-quota-est-modal"]')?.innerText || '').includes('alice@example.test')`,
          ),
        5000,
        'quota est modal global privacy mask on',
      );
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'M', ctrlKey: true, shiftKey: true, bubbles: true }))`);
      await waitUntil(
        async () =>
          main.evaluate(
            `(document.querySelector('[data-testid="win-quota-est-modal"]')?.innerText || '').includes('alice@example.test')`,
          ),
        5000,
        'quota est modal global privacy mask off',
      );

      // Click Inspect Cycle inside modal and verify modal closes and UsagePage switches to official cycle
      const clickedInspect = await main.evaluate(`(() => {
        const btn = document.querySelector('[data-testid^="win-quota-est-inspect-"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(clickedInspect, true, '官方额度估算弹窗中未找到「查看该时段」按钮');
      await waitUntil(async () => main.evaluate(`!document.querySelector('[data-testid="win-quota-est-modal"]')`), 5000, 'quota est modal closed after inspect');
      await waitUntil(
        async () =>
          main.evaluate(
            `(() => { const t = document.querySelector('[data-testid="win-usage-custom-trigger"]')?.textContent || ''; return /5h|5\\s*小时|Weekly|每周/i.test(t); })()`,
          ),
        5000,
        'usage page switched to official quota cycle',
      );
      const postInspectCollision = await main.evaluate(`(() => {
        const pill = document.querySelector('[data-testid="win-usage-quota-est-btn"]');
        const heading = document.querySelector('[data-testid="win-usage-trend-heading"]');
        if (!pill || !heading) return true;
        const pRect = pill.getBoundingClientRect();
        const hRect = heading.getBoundingClientRect();
        return (
          pRect.left < hRect.right + 1 &&
          pRect.right > hRect.left - 1 &&
          pRect.top < hRect.bottom + 1 &&
          pRect.bottom > hRect.top - 1
        );
      })()`);
      assert.equal(postInspectCollision, false, '切换至官方配额周期后，「≈ 额度估算」微胶囊与右上角趋势标题发生碰撞');
      await assertViewHealthy(main, '用量页-官方周期联动', mainErrors);

      // Verify UsageLogModal retains exact startSec/endExclusiveSec across refresh while on official quota cycle
      await main.evaluate(`window.__GB_SMOKE_STATE__.usageEventsPayloads.length = 0;`);
      await main.evaluate(`Array.from(document.querySelectorAll('button')).find(b => /请求明细|Request Log/i.test(b.textContent || ''))?.click();`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('.gb-modal-overlay')) && window.__GB_SMOKE_STATE__.usageEventsPayloads.length >= 1`), 5000, 'usage log modal opened on exact cycle');
      await main.evaluate(`Array.from(document.querySelectorAll('.gb-modal-overlay button')).find(b => /刷新|Refresh/i.test(b.textContent || ''))?.click();`);
      await waitUntil(async () => main.evaluate(`window.__GB_SMOKE_STATE__.usageEventsPayloads.length >= 2`), 5000, 'usage log modal refreshed on exact cycle');
      const exactPayloads = await main.evaluate(`window.__GB_SMOKE_STATE__.usageEventsPayloads.slice(-2)`);
      assert.ok(
        exactPayloads.every((p) => p.period === 'custom' && typeof p.startSec === 'number' && typeof p.endExclusiveSec === 'number' && p.endExclusiveSec > p.startSec),
        `官方周期下打开或刷新 UsageLogModal 必须持续携带 startSec/endExclusiveSec: ${JSON.stringify(exactPayloads)}`,
      );
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('.gb-modal-overlay')`), 5000, 'usage log modal exact cycle close');

      // Switch to local environment, inspect cycle again -> verify automatic reset to all
      await main.evaluate(`document.querySelector('[data-testid="win-usage-scope-trigger"]')?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-scope-env-local"]'))`), 5000, 'scope menu env local');
      await main.evaluate(`document.querySelector('[data-testid="win-usage-scope-env-local"]')?.click()`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('[data-testid="win-usage-scope-menu"]') && /本机|Local/.test(document.querySelector('[data-testid="win-usage-scope-trigger"]')?.textContent || '')`), 5000, 'env set to local');
      await main.evaluate(`document.querySelector('[data-testid="win-usage-quota-est-btn"]')?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid^="win-quota-est-inspect-"]'))`), 5000, 'quota est modal reopen for env reset check');
      await main.evaluate(`document.querySelector('[data-testid^="win-quota-est-inspect-"]')?.click()`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('[data-testid="win-quota-est-modal"]') && /全部|All/.test(document.querySelector('[data-testid="win-usage-scope-trigger"]')?.textContent || '')`), 5000, 'inspect cycle auto resets env from local to all');

      // Reset to Today (handle both expanded period segment & folded common popover), verifying exit restores local env
      const hasExpandedPeriodSeg = await main.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-period-segment"] .gb-segmented-btn'))`);
      if (hasExpandedPeriodSeg) {
        await main.evaluate(`document.querySelector('[data-testid="win-usage-period-segment"] .gb-segmented-btn')?.click()`);
      } else {
        await main.evaluate(`document.querySelector('[data-testid="win-usage-custom-trigger"]')?.click()`);
        await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-common-today"]'))`), 5000, 'folded common today button');
        await main.evaluate(`document.querySelector('[data-testid="win-usage-common-today"]')?.click()`);
      }
      await waitUntil(async () => main.evaluate(`/本机|Local/.test(document.querySelector('[data-testid="win-usage-scope-trigger"]')?.textContent || '')`), 5000, 'exiting cycle restores local env');
      await main.evaluate(`window.__GB_SMOKE_STATE__.failNextScopedUsage = 'Simulated scoped read error'; document.querySelector('[data-testid="win-usage-scope-trigger"]')?.click();`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-scope-env-all"]'))`), 5000, 'scope menu open before scoped error');
      await main.evaluate(`(() => { const acc = Array.from(document.querySelectorAll('[data-testid^="win-usage-scope-acc-"]')).find((el) => el.getAttribute('data-testid') !== 'win-usage-scope-acc-all'); acc?.click(); })()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-read-error-banner"]'))`), 5000, 'scoped read error banner visible');
      const uncachedErrText = await main.evaluate(`document.querySelector('[data-testid="win-usage-read-error-banner"]')?.innerText || ''`);
      assert.ok(/读取失败|Read failed/.test(uncachedErrText) && uncachedErrText.includes('Simulated scoped read error'), `无缓存 scoped 报错应显示 read_failed: ${uncachedErrText}`);
      assert.equal(/保留上次结果|showing previous|showing snapshot/i.test(uncachedErrText), false, `无缓存 scoped 报错不得误报「保留上次结果」: ${uncachedErrText}`);
      await main.evaluate(`document.querySelector('[data-testid="win-usage-read-error-retry-btn"]')?.click()`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('[data-testid="win-usage-read-error-banner"]') && document.body.innerText.includes('Claude Sonnet 4.6')`), 5000, 'scoped read error recovered on retry');
      await main.evaluate(`window.__GB_SMOKE_STATE__.failNextScopedUsage = 'Second scoped failure'; document.querySelector('[data-testid="win-usage-refresh-btn"]')?.click();`);
      await waitUntil(async () => main.evaluate(`(document.querySelector('[data-testid="win-usage-read-error-banner"]')?.innerText || '').includes('Second scoped failure')`), 5000, 'cached scoped refresh error banner');
      const cachedErrText = await main.evaluate(`document.querySelector('[data-testid="win-usage-read-error-banner"]')?.innerText || ''`);
      assert.ok(/保留上次结果|showing (previous|snapshot)/i.test(cachedErrText), `已有该查询缓存后二次刷新失败应提示保留上次结果: ${cachedErrText}`);
      await main.evaluate(`document.querySelector('[data-testid="win-usage-read-error-retry-btn"]')?.click()`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('[data-testid="win-usage-read-error-banner"]') && document.body.innerText.includes('Claude Sonnet 4.6')`), 5000, 'second scoped read error recovered');
      // Restore account & environment cleanly back to all
      await main.evaluate(`document.querySelector('[data-testid="win-usage-scope-trigger"]')?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-scope-env-all"]'))`), 5000, 'restore env all');
      await main.evaluate(`document.querySelector('[data-testid="win-usage-scope-env-all"]')?.click()`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('[data-testid="win-usage-scope-menu"]')`), 5000, 'scope menu closed after env all');
      await main.evaluate(`document.querySelector('[data-testid="win-usage-scope-trigger"]')?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-scope-acc-all"]'))`), 5000, 'restore acc all');
      await main.evaluate(`document.querySelector('[data-testid="win-usage-scope-acc-all"]')?.click()`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('[data-testid="win-usage-scope-menu"]')`), 5000, 'scope restored to all');
    });

    await runCheck('主窗口-洞察页三层 Bento、核心洞见条详情弹窗与年度回顾 6 章 + 长卷剧场翻页', async () => {
      await main.evaluate(`document.querySelectorAll('.gb-nav-item')[3]?.click()`);
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('额度价值') && document.body.innerText.includes('开发画像')`), 8000, 'insights loaded');
      await assertViewHealthy(main, '洞察页-中文', mainErrors);
      const bentoCheck = await main.evaluate(`(() => {
        const spotlight = Boolean(document.querySelector('[data-testid="insights-group-spotlight"]'));
        const pairedGrid = Boolean(document.querySelector('[data-testid="insights-bento-paired-grid"]'));
        const interactiveCount = document.querySelectorAll('button.gb-card.gb-insight-tile').length;
        const hasGroupHeadings = document.body.innerText.includes('效率、价值与配额') || document.body.innerText.includes('节律、深潜与体感');
        const hasFooterInfo = Boolean(document.querySelector('[data-testid="insights-view-usage-link"]')) || document.body.innerText.includes('本地账本覆盖') || document.body.innerText.includes('查看用量明细');
        const scopeBtn = document.querySelector('[data-testid="insights-scope-trigger"]');
        const periodSeg = document.querySelector('.gb-usage-period-seg');
        const scopeBeforePeriod = Boolean(scopeBtn && periodSeg && (scopeBtn.compareDocumentPosition(periodSeg) & Node.DOCUMENT_POSITION_FOLLOWING));
        return { spotlight, pairedGrid, interactiveCount, hasGroupHeadings, hasFooterInfo, scopeBeforePeriod };
      })()`);
      assert.equal(bentoCheck.spotlight, true, '洞察页缺少 Spotlight 首屏焦点行');
      assert.equal(bentoCheck.pairedGrid, true, '洞察页缺少 2 列配对网格');
      assert.equal(bentoCheck.hasGroupHeadings, false, '洞察页不应渲染分组标题');
      assert.equal(bentoCheck.hasFooterInfo, false, '洞察页底部不应保留账本覆盖信息或用量明细链接');
      assert.equal(bentoCheck.scopeBeforePeriod, true, '洞察页合并作用域胶囊应位于时间分段左侧（与用量页一致）');
      assert.equal(bentoCheck.interactiveCount, 8, `洞察页 8 张卡片应全部具备 .gb-insight-tile（实际 ${bentoCheck.interactiveCount}）`);
      await captureShot(main, screenshotDir, '06b-insights-zh.png');

      // Open detail modal on dev_profile and verify takeaway + 3-col highlights + layered Escape
      const openedProfile = await main.evaluate(`(() => {
        const btn = document.querySelector('[data-testid="insight-card-dev_profile"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(openedProfile, true, '洞察页未找到「开发画像」卡片');
      await waitUntil(async () => main.evaluate(`Boolean(document.getElementById('gb-insight-detail-title')) && Boolean(document.querySelector('[data-testid="insight-detail-takeaway"]')) && Boolean(document.querySelector('[data-testid="dev-profile-highlights"]'))`), 5000, 'dev_profile detail takeaway & highlights');
      const hasLegacyHighlightsHeading = await main.evaluate(`document.body.innerText.includes('本地高光战绩')`);
      assert.equal(hasLegacyHighlightsHeading, false, '开发画像展开卡片不应再显示多余的「本地高光战绩」标题行');
      // Verify unified single Share menu on InsightDetailModal (Copy Image / Save Image, zero PDF)
      await main.evaluate(`document.querySelector('[data-testid="insight-detail-share-btn"]')?.click()`);
      await waitUntil(async () => main.evaluate(`document.querySelectorAll('[role="menuitem"]').length === 2 && Boolean(document.querySelector('[data-testid="insight-detail-copy-image"]')) && Boolean(document.querySelector('[data-testid="insight-detail-save-png"]'))`), 5000, 'insight detail share menu has 2 PNG items without PDF');
      await main.evaluate(`document.querySelector('[data-testid="insight-detail-share-btn"]')?.click()`);
      await assertViewHealthy(main, '洞察详情弹窗-开发画像', mainErrors);
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`!document.getElementById('gb-insight-detail-title')`), 5000, 'dev_profile detail closed');

      // Open session_depth detail modal and verify step buckets + takeaway
      const openedDepth = await main.evaluate(`(() => {
        const btn = document.querySelector('[data-testid="insight-card-session_depth"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(openedDepth, true, '洞察页未找到「会话深度」卡片');
      await waitUntil(async () => main.evaluate(`Boolean(document.getElementById('gb-insight-detail-title')) && Boolean(document.querySelector('[data-testid="insight-detail-takeaway"]'))`), 5000, 'session_depth detail opened');
      await assertViewHealthy(main, '洞察详情弹窗-会话深度', mainErrors);
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`!document.getElementById('gb-insight-detail-title')`), 5000, 'session_depth detail closed');

      // Open annual report theater modal, check 01 / 08 -> 02 / 08, style popover + layered Esc
      const hadYearEndBannerBefore = await main.evaluate(`Boolean(document.querySelector('[data-testid="insights-year-end-card"]'))`);
      const openedAnnual = await main.evaluate(`(() => {
        const btn = document.querySelector('[data-testid="insights-annual-report-btn"]');
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(openedAnnual, true, '洞察页未找到年度回顾入口按钮');
      await waitUntil(async () => main.evaluate(`Boolean(document.getElementById('gb-annual-report-title')) && document.querySelector('[data-testid="annual-poster-stage"]')?.getAttribute('data-slide-index') === '0' && Boolean(document.querySelector('[data-testid="annual-next-btn"]')) && Boolean(document.querySelector('[data-testid="annual-poster-stage"] svg'))`), 5000, 'annual report modal opened slide 0');
      const noRedundantChrome = await main.evaluate(`!document.body.innerText.includes('← 上一页') && !document.body.innerText.includes('下一页 →') && !document.querySelector('[data-testid="annual-slide-counter"]') && !document.querySelector('[data-testid="annual-finale-bar"]')`);
      assert.equal(noRedundantChrome, true, '年度回顾精简顶栏不应包含文字箭头、页码计数器或遮挡底栏的末页悬浮条');
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`document.querySelector('[data-testid="annual-poster-stage"]')?.getAttribute('data-slide-index') === '1'`), 5000, 'annual report stepped to slide 1');
      // Open Edit popover (Theme + Language + Apply Nickname, pure 3:4 stage + 7th long-scroll slide) & layered Esc
      await main.evaluate(`document.querySelector('[data-testid="annual-style-btn"]')?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="annual-style-popover"]'))`), 5000, 'annual style popover opened');
      const hasV60Controls = await main.evaluate(`!document.querySelector('[data-testid="annual-aspect-3-4"]') && !document.querySelector('[data-testid="annual-poster-aspect-segment"]') && !document.querySelector('[data-testid="annual-hide-cost-switch"]') && Boolean(document.querySelector('[data-testid="annual-nickname-apply"]')) && document.querySelector('[data-testid="annual-poster-stage"]')?.getAttribute('data-poster-aspect') === '3:4'`);
      assert.equal(hasV60Controls, true, '编辑弹窗应锁定 3:4 画幅，移除隐藏等效金额开关并保留署名应用按钮');
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('[data-testid="annual-style-popover"]') && Boolean(document.getElementById('gb-annual-report-title'))`), 5000, 'layered Escape closed popover only');
      // Step directly to 7th page (Annual Long Scroll) via key '7'
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: '7', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`document.querySelector('[data-testid="annual-poster-stage"]')?.getAttribute('data-slide-index') === '6'`), 5000, 'annual report stepped to 7th slide (annual_long)');
      // Verify unified Share menu (Current Page: Copy / Save Image; Full Replay: Save All 6 / Save Full Scroll; no PDF)
      await main.evaluate(`document.querySelector('[data-testid="annual-export-btn"]')?.click()`);
      await waitUntil(async () => main.evaluate(`document.querySelectorAll('[role="menuitem"]').length === 4 && Boolean(document.querySelector('[data-testid="annual-export-all-pngs"]')) && Boolean(document.querySelector('[data-testid="annual-copy-image-item"]')) && !document.querySelector('[data-testid="annual-export-pdf"]') && !document.querySelector('[data-testid="annual-copy-share-caption"]')`), 5000, 'annual share menu has 4 grouped items without PDF or share caption');
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await assertViewHealthy(main, '年度回顾纵向画廊', mainErrors);
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`!document.getElementById('gb-annual-report-title')`), 5000, 'annual report modal closed');
      if (hadYearEndBannerBefore) {
        const stillVisibleAfterOpen = await main.evaluate(`Boolean(document.querySelector('[data-testid="insights-year-end-card"]'))`);
        assert.equal(stillVisibleAfterOpen, true, '打开年度回顾不应静默隐藏顶部年度回顾横幅卡片（仅显式关闭按钮才隐藏）');
      }
    });

    await runCheck('主窗口-设置页、词典热同步交互与中英实时切换', async () => {
      await main.evaluate(`document.querySelectorAll('.gb-nav-item')[4]?.click()`);
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('刷新与同步') && document.body.innerText.includes('2.42.0')`), 8000, 'settings loaded');
      await assertViewHealthy(main, '设置页-中文', mainErrors);
      await captureShot(main, screenshotDir, '07-settings-zh.png');

      // Trigger 1.3.0 dictionary hot-sync check and auto-sync toggle
      const clickedDictCheck = await main.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('button')).find(b => /词典|dictionary/i.test(b.getAttribute('aria-label') || '') && /立即检查|Check Now/i.test(b.textContent || ''));
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      assert.equal(clickedDictCheck, true, '设置页未找到词典热同步「立即检查」按钮');
      await waitUntil(async () => main.evaluate(`window.__GB_SMOKE_STATE__.backendCommands.includes('dictionary_sync_check')`), 5000, 'dictionary_sync_check invoked');

      const toggledDictOn = await main.evaluate(`(() => {
        const sw = Array.from(document.querySelectorAll('button[role="switch"]')).find(b => /词典|Dictionary/i.test(b.getAttribute('aria-label') || ''));
        if (!sw) return false;
        sw.click();
        return true;
      })()`);
      assert.equal(toggledDictOn, true, '设置页未找到「自动同步汉化词典」开关');
      await waitUntil(async () => main.evaluate(`window.__GB_SMOKE_STATE__.backendCommands.includes('dictionary_sync_set') && Array.from(document.querySelectorAll('button[role="switch"]')).some(b => /词典|Dictionary/i.test(b.getAttribute('aria-label') || '') && b.getAttribute('aria-checked') === 'true')`), 5000, 'dictionary_sync_set on');
      // Restore toggle off
      await main.evaluate(`(() => {
        const sw = Array.from(document.querySelectorAll('button[role="switch"]')).find(b => /词典|Dictionary/i.test(b.getAttribute('aria-label') || ''));
        sw?.click();
      })()`);
      await waitUntil(async () => main.evaluate(`Array.from(document.querySelectorAll('button[role="switch"]')).some(b => /词典|Dictionary/i.test(b.getAttribute('aria-label') || '') && b.getAttribute('aria-checked') === 'false')`), 5000, 'dictionary_sync_set off');
      await assertViewHealthy(main, '设置页-词典热同步交互', mainErrors);

      // Verify Windows proxy runningState rendering (matched hides relaunch; mismatch shows actualUrl + relaunch)
      const proxySelectReady = await main.evaluate(`(() => {
        const sel = Array.from(document.querySelectorAll('select')).find(s => /代理转发|Proxy Forwarding/i.test(s.getAttribute('aria-label') || ''));
        if (!sel) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
        setter.call(sel, 'manual');
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`);
      assert.equal(proxySelectReady, true, '设置页未找到代理模式选择器');
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('input[aria-label="手动代理地址"]'))`), 5000, 'manual proxy input visible');

      await main.evaluate(`(() => {
        const input = document.querySelector('input[aria-label="手动代理地址"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(input, 'http://127.0.0.1:7890');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await main.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('button')).find(b => (b.textContent || '').trim() === '应用');
        btn?.click();
      })()`);
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('当前生效：http://127.0.0.1:7890') && !Array.from(document.querySelectorAll('button')).some(b => /安全重启生效/.test(b.textContent || ''))`), 5000, 'proxy matched hides relaunch');

      await main.evaluate(`(() => {
        const input = document.querySelector('input[aria-label="手动代理地址"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(input, 'http://127.0.0.1:10808');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await main.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('button')).find(b => (b.textContent || '').trim() === '应用');
        btn?.click();
      })()`);
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('代理已变更为 http://127.0.0.1:10808（当前进程：http://127.0.0.1:7890）') && Array.from(document.querySelectorAll('button')).some(b => /安全重启生效/.test(b.textContent || ''))`), 5000, 'proxy mismatch shows actualUrl and relaunch');

      // Restore proxy mode back to off
      await main.evaluate(`(() => {
        const sel = Array.from(document.querySelectorAll('select')).find(s => /代理转发|Proxy Forwarding/i.test(s.getAttribute('aria-label') || ''));
        if (!sel) return;
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
        setter.call(sel, 'off');
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('input[aria-label="手动代理地址"]')`), 5000, 'proxy restored to off');
      await assertViewHealthy(main, '设置页-代理状态分流', mainErrors);

      // Switch language to English and verify live i18n update
      const switchedEn = await main.evaluate(`(() => {
        const btns = Array.from(document.querySelectorAll('.gb-segmented-btn, option'));
        const enBtn = btns.find(el => el.tagName === 'BUTTON' && /^English$/i.test((el.textContent || '').trim()));
        if (enBtn) { enBtn.click(); return true; }
        const sel = Array.from(document.querySelectorAll('select')).find(s => Array.from(s.options).some(o => o.value === 'en'));
        if (sel) { sel.value = 'en'; sel.dispatchEvent(new Event('change', { bubbles: true })); return true; }
        return false;
      })()`);
      assert.equal(switchedEn, true, '未找到 English 语言切换控件');
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('Overview') && document.body.innerText.includes('Refresh & Sync')`), 5000, 'english locale');
      await assertViewHealthy(main, '设置页-英文', mainErrors);

      // Switch back to zh-Hans
      await main.evaluate(`(() => {
        const zhBtn = Array.from(document.querySelectorAll('.gb-segmented-btn')).find(el => /简体中文/.test(el.textContent || ''));
        if (zhBtn) { zhBtn.click(); return; }
        const sel = Array.from(document.querySelectorAll('select')).find(s => Array.from(s.options).some(o => o.value === 'zh-Hans'));
        if (sel) { sel.value = 'zh-Hans'; sel.dispatchEvent(new Event('change', { bubbles: true })); }
      })()`);
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('总览')`), 5000, 'zh locale restored');
    });

    await runCheck('主窗口-关于页与受控更新检查', async () => {
      await main.evaluate(`document.querySelectorAll('.gb-nav-item')[5]?.click()`);
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('v${version}') && document.body.innerText.includes('Antigravity 2.42.0')`), 8000, 'about loaded');
      await main.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll('button')).find(b => /检查更新|Check for Updates/i.test(b.textContent || ''));
        btn?.click();
      })()`);
      await waitUntil(async () => main.evaluate(`window.__GB_SMOKE_STATE__.backendCommands.includes('release_update_check')`), 5000, 'update check invoked');
      await assertViewHealthy(main, '关于页', mainErrors);
      await captureShot(main, screenshotDir, '08-about-light.png');

      // GitHub 限流：短文案 + 「前往下载页」替代「可重试」，不再裸露 HTTP 403
      await main.evaluate(`(() => {
        window.__GB_SMOKE_STATE__.releaseUpdateReply = {
          ok: false, currentVersion: '${version}', latestVersion: null, hasUpdate: false,
          releaseUrl: 'https://github.com/Enzoo404/gravitybox/releases', publishedAt: null,
          errorCode: 'rate_limited', retryAt: Date.now() + 25 * 60 * 1000, error: 'HTTP 403',
        };
        const btn = Array.from(document.querySelectorAll('button')).find(b => /检查更新|Check Updates/i.test(b.textContent || ''));
        btn?.click();
      })()`);
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('GitHub 访问受限') && document.body.innerText.includes('前往下载页')`), 5000, 'rate limited copy');
      const rateLimitedRow = await main.evaluate(`(() => {
        const text = document.body.innerText;
        return { hasRaw403: text.includes('HTTP 403'), hasRetry: Array.from(document.querySelectorAll('button')).some(b => (b.textContent || '').trim() === '可重试') };
      })()`);
      assert.equal(rateLimitedRow.hasRaw403, false, '限流时不得裸露 HTTP 403');
      assert.equal(rateLimitedRow.hasRetry, false, '限流解除前不显示「可重试」');
      await assertViewHealthy(main, '关于页-GitHub限流', mainErrors);
      await captureShot(main, screenshotDir, '08b-about-rate-limited-light.png');

      // 普通 403：提示检查网络或代理，保留「可重试」
      await main.evaluate(`(() => {
        window.__GB_SMOKE_STATE__.releaseUpdateReply = {
          ok: false, currentVersion: '${version}', latestVersion: null, hasUpdate: false,
          releaseUrl: 'https://github.com/Enzoo404/gravitybox/releases', publishedAt: null,
          errorCode: 'access_denied', retryAt: null, error: 'HTTP 403',
        };
        const btn = Array.from(document.querySelectorAll('button')).find(b => /检查更新|Check Updates/i.test(b.textContent || ''));
        btn?.click();
      })()`);
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('GitHub 拒绝访问') && Array.from(document.querySelectorAll('button')).some(b => (b.textContent || '').trim() === '可重试')`), 5000, 'access denied copy');
      await captureShot(main, screenshotDir, '08c-about-access-denied-light.png');

      // 恢复默认「已是最新」，避免影响后续用例
      await main.evaluate(`(() => {
        window.__GB_SMOKE_STATE__.releaseUpdateReply = null;
        localStorage.removeItem('gb.updateCheckRetryAt');
        const btn = Array.from(document.querySelectorAll('button')).find(b => /检查更新|Check Updates/i.test(b.textContent || ''));
        btn?.click();
      })()`);
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('已是最新版本')`), 5000, 'up to date restored');

      // 1.4.0 Windows NSIS 全自动应用内更新：静默预下载不顶走要点 -> 就绪 -> 重启并安装锁定关闭
      await main.evaluate(`(() => {
        window.__GB_SMOKE_STATE__.installMode = 'nsis';
        window.__GB_SMOKE_STATE__.releaseUpdateReply = {
          ok: true,
          currentVersion: '${version}',
          latestVersion: '9.9.9',
          tagName: 'v9.9.9',
          hasUpdate: true,
          windowsAssetAvailable: true,
          windowsInstallerAvailable: true,
          windowsInstallerUrl: 'https://github.com/Enzoo404/gravitybox/releases/download/v9.9.9/GravityBox-9.9.9-win-x64-setup.exe',
          windowsInstallerSha256Url: 'https://github.com/Enzoo404/gravitybox/releases/download/v9.9.9/GravityBox-9.9.9-win-x64-setup.exe.sha256',
          releaseUrl: 'https://github.com/Enzoo404/gravitybox/releases/tag/v9.9.9',
          publishedAt: '2026-12-08T00:00:00Z',
          changelog: 'English fallback header\\n\\n<!-- app-update-zh\\n- Windows 新增应用内全自动静默升级与 SHA-256 校验\\n- 优化 GitHub 限流时的网页优先更新检查\\n-->',
        };
        const btn = Array.from(document.querySelectorAll('button')).find(b => /检查更新|Check Updates/i.test(b.textContent || ''));
        btn?.click();
      })()`);
      await waitUntil(
        async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-update-sheet"][data-view-mode="notes"]'))`),
        5000,
        'update sheet opens in notes view during silent pre-download',
      );
      await waitUntil(
        async () => main.evaluate(`document.body.innerText.includes('后台正在预下载安装包') && document.body.innerText.includes('Windows 新增应用内全自动静默升级')`),
        5000,
        'silent pre-download does not displace release notes',
      );
      const updatePreloadCheck = await main.evaluate(`(() => {
        const primary = document.querySelector('[data-testid="win-update-sheet"] [data-update-primary="true"]');
        const toast = document.querySelector('[role="status"]');
        return {
          primaryText: primary?.textContent?.trim() || '',
          toastInBody: toast ? toast.parentElement === document.body : null,
        };
      })()`);
      assert.equal(updatePreloadCheck.primaryText, '查看进度', `UX-18: 静默预下载期间更新弹窗主按钮应为「查看进度」，实际 ${updatePreloadCheck.primaryText}`);
      if (updatePreloadCheck.toastInBody !== null) {
        assert.equal(updatePreloadCheck.toastInBody, true, 'P1-1: 弹窗打开期间 ToastBanner 必须通过 Portal 挂在 document.body，避免被 #root.inert 锁死');
      }
      await captureShot(main, screenshotDir, '08d-update-sheet-preloading-light.png');

      // 推进后台下载完成进入 readyToInstall：标题变为「更新已就绪」，主按钮变为「重启并安装」
      await main.evaluate(`(() => {
        window.__GB_SMOKE_STATE__.updateDownloadState = {
          phase: 'ready',
          version: '9.9.9',
          tagName: 'v9.9.9',
          downloadedBytes: 25 * 1024 * 1024,
          totalBytes: 25 * 1024 * 1024,
          percent: 100,
          silent: false,
          cached: false,
          error: null,
          errorCode: null,
        };
      })()`);
      await waitUntil(
        async () => main.evaluate(`document.body.innerText.includes('更新已就绪') && document.body.innerText.includes('重启并安装')`),
        5000,
        'update sheet transitions to readyToInstall',
      );
      await captureShot(main, screenshotDir, '08e-update-sheet-ready-light.png');

      // 点击「重启并安装」进入 installing 锁定关闭态（Escape 不可关闭）
      await main.evaluate(`(() => {
        window.__GB_SMOKE_STATE__.holdInstallPending = true;
        const btn = document.querySelector('[data-update-primary="true"]');
        btn?.click();
      })()`);
      await waitUntil(
        async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-update-sheet"][data-update-status="installing"]'))`),
        5000,
        'update sheet enters installing lock state',
      );
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      const stillOpen = await main.evaluate(`Boolean(document.querySelector('[data-testid="win-update-sheet"][data-update-status="installing"]'))`);
      assert.equal(stillOpen, true, 'installing 期间必须锁定 Escape 关闭');
      await captureShot(main, screenshotDir, '08f-update-sheet-installing-light.png');

      // 模拟安装失败退出锁定态（验证回退要点视图与「重试更新」主按钮），再关闭并恢复干净态
      await main.evaluate(`(() => {
        window.__GB_SMOKE_STATE__.holdInstallPending = false;
        window.__GB_SMOKE_STATE__.rejectPendingInstall?.(new Error('模拟文件占用导致安装中止'));
      })()`);
      await waitUntil(
        async () => main.evaluate(`document.body.innerText.includes('重试更新') && document.body.innerText.includes('模拟文件占用')`),
        5000,
        'failed install unlocks sheet with retry button',
      );
      await main.evaluate(`(() => {
        const later = Array.from(document.querySelectorAll('button')).find(b => /稍后再说|Later/i.test(b.textContent || ''));
        later?.click();
      })()`);
      await waitUntil(async () => main.evaluate(`!document.querySelector('[data-testid="win-update-sheet"]')`), 5000, 'update sheet closed');
      await main.evaluate(`(() => {
        window.__GB_SMOKE_STATE__.releaseUpdateReply = null;
        window.__GB_SMOKE_STATE__.updateDownloadState = { phase: 'idle', version: null, tagName: null, downloadedBytes: 0, totalBytes: null, percent: null, silent: false, cached: false, error: null, errorCode: null };
        const btn = Array.from(document.querySelectorAll('button')).find(b => /检查更新|Check Updates/i.test(b.textContent || ''));
        btn?.click();
      })()`);
      await waitUntil(async () => main.evaluate(`document.body.innerText.includes('已是最新版本')`), 5000, 'up to date restored after auto-update smoke');
    });

    await runCheck('主窗口-深色主题与最小窗口尺寸 (880x580) 防碰撞/吸顶/英文浮层边界/对比度门禁', async () => {
      await main.evaluate(`document.querySelector('.gb-sidebar-footer button.gb-icon-btn')?.click()`);
      await waitUntil(async () => main.evaluate(`document.documentElement.dataset.theme === 'dark'`), 5000, 'dark theme');
      await main.send('Emulation.setDeviceMetricsOverride', { width: 880, height: 580, deviceScaleFactor: 2, mobile: false });
      await main.evaluate(`document.querySelectorAll('.gb-nav-item')[0]?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="win-overview-ssh-strip"]'))`), 5000, 'overview ssh strip');
      await assertViewHealthy(main, '总览页-深色880x580', mainErrors);
      const overviewMetrics = await main.evaluate(`(() => {
        ${BROWSER_WCAG_HELPER}
        const strip = document.querySelector('[data-testid="win-overview-ssh-strip"]');
        let siblingOverlap = false;
        if (strip && strip.children.length >= 2) {
          const leftRect = strip.children[0].getBoundingClientRect();
          const rightRect = strip.children[1].getBoundingClientRect();
          siblingOverlap = leftRect.right > rightRect.left + 0.5 && leftRect.top < rightRect.bottom && rightRect.top < leftRect.bottom;
        }
        const proPill = Array.from(document.querySelectorAll('.gb-pill-blue')).find((el) => /PRO/i.test(el.textContent || ''));
        const proContrast = proPill ? contrastRatio(proPill) : 0;
        const suffixes = Array.from(document.querySelectorAll('.gb-quota-period-suffix'));
        const overflowingSuffixes = suffixes.filter((el) => el.scrollWidth > el.clientWidth + 0.5).length;
        return { siblingOverlap, proContrast, suffixCount: suffixes.length, overflowingSuffixes };
      })()`);
      assert.equal(overviewMetrics.siblingOverlap, false, '880x580 多 SSH 总览页顶条发生兄弟控件碰撞重叠');
      assert.ok(overviewMetrics.proContrast >= 4.5, `深色总览页 PRO 徽章对比度不足 (${overviewMetrics.proContrast.toFixed(2)})`);
      assert.ok(overviewMetrics.suffixCount > 0 && overviewMetrics.overflowingSuffixes === 0, `QuotaBar 周期后缀发生截断溢出 (${overviewMetrics.overflowingSuffixes}/${overviewMetrics.suffixCount})`);
      await captureShot(main, screenshotDir, '09-overview-dark-880x580.png');

      await main.evaluate(`document.querySelectorAll('.gb-nav-item')[2]?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('.gb-usage-sticky-header'))`), 5000, 'usage sticky header');
      await assertViewHealthy(main, '用量页-深色880x580', mainErrors);
      const stickyHeight = await main.evaluate(`document.querySelector('.gb-usage-sticky-header')?.getBoundingClientRect().height || 0`);
      assert.ok(stickyHeight > 0 && stickyHeight <= 68, `880x580 多 SSH 用量页单行吸顶头过高 (${Math.round(stickyHeight)}px > 68px)`);
      await captureShot(main, screenshotDir, '10-usage-dark-880x580.png');

      // Verify Insights page, InsightDetailModal & AnnualReportModal fit cleanly at 880x580 with zero bottom clipping
      await main.evaluate(`document.querySelectorAll('.gb-nav-item')[3]?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="insight-card-dev_profile"]'))`), 6000, 'insights dark 880x580');
      await assertViewHealthy(main, '洞察页-深色880x580', mainErrors);
      await main.evaluate(`document.querySelector('[data-testid="insight-card-session_depth"]')?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.getElementById('gb-insight-detail-title'))`), 5000, 'detail modal 880x580');
      await new Promise((r) => setTimeout(r, 260));
      await captureShot(main, screenshotDir, '10a-detail-dark-880x580.png');
      const detailFit = await main.evaluate(`(() => {
        const panel = document.querySelector('.gb-modal-panel');
        const doneBtn = Array.from(panel?.querySelectorAll('button') || []).find((b) => /完成|Done/.test(b.textContent || ''));
        if (!panel || !doneBtn) return { ok: false, reason: 'missing' };
        const pr = panel.getBoundingClientRect();
        const dr = doneBtn.getBoundingClientRect();
        const outer = panel.firstElementChild?.getBoundingClientRect();
        const kids = Array.from(panel.firstElementChild?.children || []).map((c) => {
          const r = c.getBoundingClientRect();
          return { h: Math.round(r.height), top: Math.round(r.top), bot: Math.round(r.bottom), sh: c.scrollHeight };
        });
        return {
          ok:
            pr.left >= -0.5 &&
            pr.right <= window.innerWidth + 0.5 &&
            dr.bottom <= window.innerHeight + 0.5 &&
            dr.bottom <= pr.bottom + 0.5 &&
            dr.height >= 20,
          panelLeft: Math.round(pr.left),
          panelRight: Math.round(pr.right),
          panelTop: Math.round(pr.top),
          panelH: Math.round(pr.height),
          outerH: outer ? Math.round(outer.height) : 0,
          doneBottom: Math.round(dr.bottom),
          winW: window.innerWidth,
          winH: window.innerHeight,
          kids,
        };
      })()`);
      assert.equal(detailFit.ok, true, `880x580 下洞察详情弹窗底部「完成」按钮被裁切: ${JSON.stringify(detailFit)}`);
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`!document.getElementById('gb-insight-detail-title')`), 5000, 'detail modal closed 880x580');

      await main.evaluate(`document.querySelector('[data-testid="insights-annual-report-btn"]')?.click()`);
      await waitUntil(async () => main.evaluate(`Boolean(document.querySelector('[data-testid="annual-poster-stage"]')) && Boolean(document.querySelector('[data-testid="annual-close-btn"]'))`), 5000, 'annual vertical gallery 880x580');
      await new Promise((r) => setTimeout(r, 260));
      const annualFit = await main.evaluate(`(() => {
        const panel = document.querySelector('.gb-modal-panel');
        const closeBtn = document.querySelector('[data-testid="annual-close-btn"]');
        const stage = document.querySelector('[data-testid="annual-poster-stage"]');
        if (!panel || !closeBtn || !stage) return { ok: false, reason: 'missing' };
        const pr = panel.getBoundingClientRect();
        const sr = stage.getBoundingClientRect();
        return {
          ok:
            pr.left >= -0.5 &&
            pr.right <= window.innerWidth + 0.5 &&
            pr.bottom <= window.innerHeight + 0.5 &&
            pr.height > pr.width &&
            sr.height >= 400,
          panelW: Math.round(pr.width),
          panelH: Math.round(pr.height),
          stageW: Math.round(sr.width),
          stageH: Math.round(sr.height),
          winW: window.innerWidth,
          winH: window.innerHeight,
        };
      })()`);
      assert.equal(annualFit.ok, true, `880x580 下年度回顾纵向画廊被裁切或未呈纵向展开: ${JSON.stringify(annualFit)}`);
      await captureShot(main, screenshotDir, '10b-annual-dark-880x580.png');
      await main.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => main.evaluate(`!document.getElementById('gb-annual-report-title')`), 5000, 'annual theater closed 880x580');

      // R-01 + R-12 + T3-03 + T3-04: Standalone #annual window regression test (theme switch, refocus, same-year switch, real mask/unmask)
      const { cdp: annualStandalone, errors: annualStandaloneErrors, targetId: annualStandaloneTargetId } = await openMockedPage({
        hash: '?year=2026&years=2026,2025&accountId=acc-1&environmentId=ssh:dev-box.example.test&scope=Alice%20Demo%20%C2%B7%20dev-box.example.test#annual',
        width: 440,
        height: 640,
        initialTheme: 'dark',
        initialLanguage: 'zh-Hans',
      });
      await waitUntil(
        async () => annualStandalone.evaluate(`Boolean(document.querySelector('[data-testid="annual-poster-stage"] svg')) && Boolean(document.querySelector('[data-testid="annual-close-btn"]')) && document.body.innerText.includes('Alice Demo') && document.body.innerText.includes('dev-box.example.test')`),
        8000,
        'standalone #annual initial render with visible unmasked scopeLabel'
      );
      // 1) Toggle theme dark -> light via ui-config-changed (previously wiped reportReadyKey -> permanent blank stage)
      const firedTheme = await annualStandalone.evaluate(`window.__GB_SMOKE_EMIT__('ui-config-changed', { themeMode: 'light' })`);
      assert.ok(firedTheme >= 1, 'standalone #annual 应注册 ui-config-changed 监听器');
      await waitUntil(
        async () => annualStandalone.evaluate(`document.documentElement.dataset.theme === 'light' && Boolean(document.querySelector('[data-testid="annual-poster-stage"] svg'))`),
        5000,
        'standalone #annual stays rendered after theme toggle'
      );
      // 2) Refocus with fresh availableYears array reference via gb:annual-report-params
      const firedRefocus = await annualStandalone.evaluate(`window.__GB_SMOKE_EMIT__('gb:annual-report-params', { year: 2026, availableYears: [2026, 2025], accountId: 'acc-1', environmentId: 'ssh:dev-box.example.test', scopeLabel: 'Alice Demo · dev-box.example.test' })`);
      assert.ok(firedRefocus >= 1, 'standalone #annual 应注册 gb:annual-report-params 监听器');
      await new Promise((r) => setTimeout(r, 200));
      const stillHasSvgAfterRefocus = await annualStandalone.evaluate(`Boolean(document.querySelector('[data-testid="annual-poster-stage"] svg'))`);
      assert.equal(stillHasSvgAfterRefocus, true, 'R-01: 独立 #annual 窗口二次聚焦后不得白屏卡死');
      // 3) T3-03: User selects 2025 inside #annual, then main window refocuses with year: 2025 -> must stay rendered
      await annualStandalone.evaluate(`(() => {
        const sel = document.querySelector('select');
        if (!sel) return;
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
        setter.call(sel, '2025');
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await waitUntil(
        async () => annualStandalone.evaluate(`document.querySelector('select')?.value === '2025' && Boolean(document.querySelector('[data-testid="annual-poster-stage"] svg'))`),
        5000,
        'standalone #annual switched to 2025'
      );
      await annualStandalone.evaluate(`window.__GB_SMOKE_EMIT__('gb:annual-report-params', { year: 2025, availableYears: [2026, 2025], accountId: 'acc-1', environmentId: 'ssh:dev-box.example.test', scopeLabel: 'Alice Demo · dev-box.example.test' })`);
      await new Promise((r) => setTimeout(r, 200));
      const stillHasSvgAfterSameYear = await annualStandalone.evaluate(`Boolean(document.querySelector('[data-testid="annual-poster-stage"] svg'))`);
      assert.equal(stillHasSvgAfterSameYear, true, 'T3-03: 独立 #annual 窗口切至 2025 后收到同年份聚焦事件不得白屏');
      // 4) T3-04: Privacy mask toggle masks AND cleanly unmasks SSH host & nickname segments in standalone scopeLabel
      await annualStandalone.evaluate(`window.__GB_SMOKE_EMIT__('ui-privacy-mask-session', { privacyMaskAccounts: true })`);
      await waitUntil(
        async () => annualStandalone.evaluate(`!document.body.innerText.includes('dev-box.example.test') && !document.body.innerText.includes('Alice Demo')`),
        4000,
        'standalone #annual privacy masks host and nickname'
      );
      await annualStandalone.evaluate(`window.__GB_SMOKE_EMIT__('ui-privacy-mask-session', { privacyMaskAccounts: false })`);
      await waitUntil(
        async () => annualStandalone.evaluate(`document.body.innerText.includes('dev-box.example.test') && document.body.innerText.includes('Alice Demo')`),
        4000,
        'standalone #annual privacy unmasks host and nickname'
      );
      assert.deepEqual(annualStandaloneErrors, [], `独立 #annual 窗口运行出现前端错误: ${annualStandaloneErrors.join('; ')}`);
      try { annualStandalone.close(); } catch {}
      await browserCdp.send('Target.closeTarget', { targetId: annualStandaloneTargetId }).catch(() => {});

      // Open English 880x580 UsageCustomRangePopover and verify zero left/right clipping & single-row header
      const { cdp: mainEn, errors: mainEnErrors } = await openMockedPage({ hash: '#main', width: 880, height: 580, initialTheme: 'light', initialLanguage: 'en' });
      await mainEn.evaluate(`document.querySelectorAll('.gb-nav-item')[2]?.click()`);
      await waitUntil(async () => mainEn.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-custom-trigger"]'))`), 8000, 'en usage custom trigger');
      await mainEn.evaluate(`document.querySelector('[data-testid="win-usage-custom-trigger"]')?.click()`);
      await waitUntil(async () => mainEn.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-custom-popover"]'))`), 5000, 'en custom popover');
      const enPopBounds = await mainEn.evaluate(`(() => {
        ${BROWSER_WCAG_HELPER}
        const pop = document.querySelector('[data-testid="win-usage-custom-popover"]');
        const r = pop.getBoundingClientRect();
        const cardH = document.querySelector('[data-testid="win-usage-summary-card"]')?.getBoundingClientRect().height || 0;
        const stickyH = document.querySelector('.gb-usage-sticky-header')?.getBoundingClientRect().height || 0;
        return {
          left: r.left,
          right: r.right,
          width: r.width,
          height: r.height,
          cardH,
          innerWidth: window.innerWidth,
          alpha: parseColor(getComputedStyle(pop).backgroundColor).a,
          stickyH,
        };
      })()`);
      assert.equal(mainEnErrors.length, 0, `英文 880x580 用量页出现错误:\n${mainEnErrors.join('\n')}`);
      assert.ok(enPopBounds.alpha >= 0.85, `英文 880x580 Popover 背景透明 (alpha=${enPopBounds.alpha})`);
      assert.ok(enPopBounds.left >= 0 && enPopBounds.right <= enPopBounds.innerWidth, `英文 880x580 Popover 越界裁切 (${enPopBounds.left}..${enPopBounds.right} / ${enPopBounds.innerWidth})`);
      assert.ok(enPopBounds.cardH >= 40 && enPopBounds.cardH <= 68, `英文 880x580 Popover 摘要卡异常拉伸或缺失 (${Math.round(enPopBounds.cardH)}px)`);
      assert.ok(enPopBounds.stickyH <= 68, `英文 880x580 用量页单行吸顶头过高 (${Math.round(enPopBounds.stickyH)}px > 68px)`);

      // Verify narrow-width adaptive fold: period segment folds into More trigger and popover shows Common section
      await mainEn.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => mainEn.evaluate(`!document.querySelector('[data-testid="win-usage-custom-popover"]')`), 5000, 'en popover close before fold check');
      await mainEn.send('Emulation.setDeviceMetricsOverride', { width: 680, height: 580, deviceScaleFactor: 2, mobile: false });
      await waitUntil(async () => mainEn.evaluate(`!document.querySelector('[data-testid="win-usage-period-segment"]')`), 5000, 'en narrow adaptive fold');
      await mainEn.evaluate(`document.querySelector('[data-testid="win-usage-custom-trigger"]')?.click()`);
      await waitUntil(async () => mainEn.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-common-section"]'))`), 5000, 'folded popover common section');
      await mainEn.evaluate(`document.querySelector('[data-testid="win-usage-common-7d"]')?.click()`);
      await waitUntil(
        async () => mainEn.evaluate(`!document.querySelector('[data-testid="win-usage-custom-popover"]') && /7 Days|近 7 天/.test(document.querySelector('[data-testid="win-usage-custom-trigger"]')?.textContent || '')`),
        5000,
        'folded common period select 7d',
      );
      await mainEn.send('Emulation.setDeviceMetricsOverride', { width: 880, height: 580, deviceScaleFactor: 2, mobile: false });
      await mainEn.evaluate(`document.querySelectorAll('.gb-nav-item')[1]?.click()`);
      await waitUntil(async () => mainEn.evaluate(`document.querySelectorAll('.gb-quota-period-suffix').length > 0`), 6000, 'en accounts quota suffixes');
      const enSuffixOverflow = await mainEn.evaluate(`Array.from(document.querySelectorAll('.gb-quota-period-suffix')).filter(el => el.scrollWidth > el.clientWidth + 0.5).length`);
      assert.equal(enSuffixOverflow, 0, `英文 880x580 账号页存在 ${enSuffixOverflow} 处 QuotaBar 周期后缀截断`);
    });

    await runCheck('系统托盘窗口 (#tray 424x535 浅色/深色与用量/配额/账号三标签 + WCAG 对比度)', async () => {
      const { cdp: tray, errors: trayErrors } = await openMockedPage({ hash: '#tray', width: 424, height: 535, initialTheme: 'light', initialLanguage: 'zh-Hans' });
      await waitUntil(async () => tray.evaluate(`document.body.innerText.includes('1.35M') && document.body.innerText.includes('40.2%')`), 8000, 'tray usage loaded');
      await assertViewHealthy(tray, '托盘窗口-用量', trayErrors);
      const trayLightWcag = await tray.evaluate(`(() => {
        ${BROWSER_WCAG_HELPER}
        const activePeriod = document.querySelector('.gb-tray-period-chips .gb-tray-period-chip.active, .gb-segmented-full .gb-segmented-btn.active');
        const activeMetric = Array.from(document.querySelectorAll('.gb-tray-card .gb-tray-metric-chip, .gb-tray-card .gb-segmented-btn')).find((b) => parseColor(getComputedStyle(b).backgroundColor).a > 0.01);
        return {
          periodContrast: activePeriod ? contrastRatio(activePeriod) : 0,
          metricContrast: activeMetric ? contrastRatio(activeMetric) : 0,
        };
      })()`);
      assert.ok(trayLightWcag.periodContrast >= 4.5, `浅色托盘选中期段对比度不足 (${trayLightWcag.periodContrast.toFixed(2)})`);
      assert.ok(trayLightWcag.metricContrast >= 4.5, `浅色托盘选中维度对比度不足 (${trayLightWcag.metricContrast.toFixed(2)})`);
      await captureShot(tray, screenshotDir, '11-tray-usage-light.png');

      // Switch to Quota tab inside TrayWindow
      const switchedQuotaTab = await tray.evaluate(`(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        const target = btns.find(b => /^(配额|Quota)$/i.test((b.textContent || '').trim()));
        if (!target) return false;
        target.click();
        return true;
      })()`);
      assert.equal(switchedQuotaTab, true, '托盘窗口未找到配额标签按钮');
      await waitUntil(async () => tray.evaluate(`document.body.innerText.includes('82%') && document.body.innerText.includes('Gemini 3.1 Pro')`), 5000, 'tray quota tab');
      await assertViewHealthy(tray, '托盘窗口-配额', trayErrors);
      const trayLightPro = await tray.evaluate(`(() => {
        ${BROWSER_WCAG_HELPER}
        const pro = Array.from(document.querySelectorAll('.gb-pill-blue')).find((el) => /PRO/i.test(el.textContent || ''));
        return pro ? contrastRatio(pro) : 0;
      })()`);
      assert.ok(trayLightPro >= 4.5, `浅色托盘 PRO 徽章对比度不足 (${trayLightPro.toFixed(2)})`);
      await captureShot(tray, screenshotDir, '12-tray-quota-light.png');

      // Switch to Accounts tab inside TrayWindow
      const switchedAccountsTab = await tray.evaluate(`(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        const target = btns.find(b => /^(账号|Accounts)$/i.test((b.textContent || '').trim()));
        if (!target) return false;
        target.click();
        return true;
      })()`);
      assert.equal(switchedAccountsTab, true, '托盘窗口未找到账号标签按钮');
      await waitUntil(async () => tray.evaluate(`document.body.innerText.includes('alice@example.test') && document.body.innerText.includes('bob@example.test')`), 5000, 'tray accounts tab');
      await assertViewHealthy(tray, '托盘窗口-账号', trayErrors);
      await captureShot(tray, screenshotDir, '13-tray-accounts-light.png');

      // Also verify dark theme on #tray (Usage + Quota WCAG >= 4.5)
      const { cdp: trayDark, errors: trayDarkErrors } = await openMockedPage({ hash: '#tray', width: 424, height: 535, initialTheme: 'dark', initialLanguage: 'zh-Hans' });
      await waitUntil(async () => trayDark.evaluate(`document.documentElement.dataset.theme === 'dark' && document.body.innerText.includes('1.35M') && document.body.innerText.includes('40.2%')`), 8000, 'tray dark usage loaded');
      await assertViewHealthy(trayDark, '托盘窗口-深色', trayDarkErrors);
      const trayDarkWcag = await trayDark.evaluate(`(() => {
        ${BROWSER_WCAG_HELPER}
        const activePeriod = document.querySelector('.gb-tray-period-chips .gb-tray-period-chip.active, .gb-segmented-full .gb-segmented-btn.active');
        const activeMetric = Array.from(document.querySelectorAll('.gb-tray-card .gb-tray-metric-chip, .gb-tray-card .gb-segmented-btn')).find((b) => parseColor(getComputedStyle(b).backgroundColor).a > 0.01);
        return {
          periodContrast: activePeriod ? contrastRatio(activePeriod) : 0,
          metricContrast: activeMetric ? contrastRatio(activeMetric) : 0,
        };
      })()`);
      assert.ok(trayDarkWcag.periodContrast >= 4.5, `深色托盘选中期段对比度不足 (${trayDarkWcag.periodContrast.toFixed(2)})`);
      assert.ok(trayDarkWcag.metricContrast >= 4.5, `深色托盘选中维度对比度不足 (${trayDarkWcag.metricContrast.toFixed(2)})`);
      await captureShot(trayDark, screenshotDir, '14-tray-usage-dark.png');

      await trayDark.evaluate(`(() => {
        const target = Array.from(document.querySelectorAll('button')).find(b => /^(配额|Quota)$/i.test((b.textContent || '').trim()));
        target?.click();
      })()`);
      await waitUntil(async () => trayDark.evaluate(`document.body.innerText.includes('82%') && document.body.innerText.includes('PRO')`), 5000, 'tray dark quota tab');
      const trayDarkPro = await trayDark.evaluate(`(() => {
        ${BROWSER_WCAG_HELPER}
        const pro = Array.from(document.querySelectorAll('.gb-pill-blue')).find((el) => /PRO/i.test(el.textContent || ''));
        return pro ? contrastRatio(pro) : 0;
      })()`);
      assert.ok(trayDarkPro >= 4.5, `深色托盘 PRO 徽章对比度不足 (${trayDarkPro.toFixed(2)})`);
    });

    await runCheck('回归门禁-D3-1 未保存 SSH/本机实时账号周期下钻保持 + Win-P2-5 托盘 observedAt 与未知采样时间兜底', async () => {
      // 1. D3-1: unsaved SSH account cycle drilldown must not be cleared by useEffect
      const { cdp: sshUnsaved, errors: sshUnsavedErrs } = await openMockedPage({
        hash: '#main',
        width: 1000,
        height: 700,
        initialTheme: 'light',
        initialLanguage: 'zh-Hans',
        fixtureProfile: 'd3_1_unsaved',
      });
      await sshUnsaved.evaluate(`document.querySelectorAll('.gb-nav-item')[2]?.click()`);
      await waitUntil(async () => sshUnsaved.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-scope-trigger"]'))`), 8000, 'unsaved ssh usage loaded');
      await sshUnsaved.evaluate(`document.querySelector('[data-testid="win-usage-scope-trigger"]')?.click()`);
      await waitUntil(async () => sshUnsaved.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-scope-env-ssh:unsaved-box.example.test"]'))`), 5000, 'unsaved ssh host in scope menu');
      await sshUnsaved.evaluate(`document.querySelector('[data-testid="win-usage-scope-env-ssh:unsaved-box.example.test"]')?.click()`);
      await waitUntil(
        async () =>
          sshUnsaved.evaluate(
            `!document.querySelector('[data-testid="win-usage-scope-menu"]') && /unsaved-box/i.test(document.querySelector('[data-testid="win-usage-scope-trigger"]')?.textContent || '')`,
          ),
        5000,
        'unsaved ssh scope selected',
      );
      await waitUntil(async () => sshUnsaved.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-quota-est-btn"]'))`), 5000, 'unsaved ssh quota est btn');
      await sshUnsaved.evaluate(`document.querySelector('[data-testid="win-usage-quota-est-btn"]')?.click()`);
      await waitUntil(async () => sshUnsaved.evaluate(`Boolean(document.querySelector('[data-testid^="win-quota-est-inspect-"]'))`), 5000, 'unsaved ssh inspect cycle btn');
      await sshUnsaved.evaluate(`document.querySelector('[data-testid^="win-quota-est-inspect-"]')?.click()`);
      await waitUntil(
        async () =>
          sshUnsaved.evaluate(
            `!document.querySelector('[data-testid="win-quota-est-modal"]') && /5h|5\\s*小时/i.test(document.querySelector('[data-testid="win-usage-custom-trigger"]')?.textContent || '')`,
          ),
        5000,
        'unsaved ssh cycle drilldown selected',
      );
      await new Promise((r) => setTimeout(r, 250));
      const sshCycleStillActive = await sshUnsaved.evaluate(
        `/5h|5\\s*小时/i.test(document.querySelector('[data-testid="win-usage-custom-trigger"]')?.textContent || '') && window.__GB_SMOKE_STATE__.usageSummaryPayloads.some((p) => p.accountId === 'unsaved-ssh@example.test' && p.environmentId === 'all')`,
      );
      assert.equal(sshCycleStillActive, true, 'D3-1: 未保存 SSH 账号下钻周期后被错误清空或未传递 accountId');
      await assertViewHealthy(sshUnsaved, 'D3-1-未保存SSH周期', sshUnsavedErrs);

      // 2. D3-1: unsaved local live account (liveAccountEmail) cycle drilldown
      const { cdp: localUnsaved, errors: localUnsavedErrs } = await openMockedPage({
        hash: '#main',
        width: 1000,
        height: 700,
        initialTheme: 'light',
        initialLanguage: 'zh-Hans',
        fixtureProfile: 'd3_1_local_unsaved',
      });
      await localUnsaved.evaluate(`document.querySelectorAll('.gb-nav-item')[2]?.click()`);
      await waitUntil(async () => localUnsaved.evaluate(`Boolean(document.querySelector('[data-testid="win-usage-quota-est-btn"]'))`), 8000, 'unsaved local usage loaded');
      await localUnsaved.evaluate(`document.querySelector('[data-testid="win-usage-quota-est-btn"]')?.click()`);
      await waitUntil(async () => localUnsaved.evaluate(`Boolean(document.querySelector('[data-testid^="win-quota-est-inspect-"]'))`), 5000, 'unsaved local inspect cycle btn');
      await localUnsaved.evaluate(`document.querySelector('[data-testid^="win-quota-est-inspect-"]')?.click()`);
      await waitUntil(
        async () =>
          localUnsaved.evaluate(
            `!document.querySelector('[data-testid="win-quota-est-modal"]') && /5h|5\\s*小时/i.test(document.querySelector('[data-testid="win-usage-custom-trigger"]')?.textContent || '')`,
          ),
        5000,
        'unsaved local cycle drilldown selected',
      );
      await new Promise((r) => setTimeout(r, 250));
      const localCycleStillActive = await localUnsaved.evaluate(
        `/5h|5\\s*小时/i.test(document.querySelector('[data-testid="win-usage-custom-trigger"]')?.textContent || '') && window.__GB_SMOKE_STATE__.usageSummaryPayloads.some((p) => p.accountId === 'local-live@example.test')`,
      );
      assert.equal(localCycleStillActive, true, 'D3-1: 未保存本机实时账号下钻周期后被错误清空');
      await assertViewHealthy(localUnsaved, 'D3-1-未保存本机周期', localUnsavedErrs);

      // 3. Win-P2-5: TrayWindow window-level observedAt recovery & menu_panel.quota.unknown_time fallback
      const { cdp: trayObs, errors: trayObsErrs } = await openMockedPage({
        hash: '#tray',
        width: 424,
        height: 535,
        initialTheme: 'light',
        initialLanguage: 'zh-Hans',
        fixtureProfile: 'tray_observed_fallback',
      });
      await trayObs.evaluate(`(() => { const b = Array.from(document.querySelectorAll('button')).find((el) => /^(配额|Quota)$/i.test((el.textContent || '').trim())); b?.click(); })()`);
      await waitUntil(async () => trayObs.evaluate(`document.body.innerText.includes('88%')`), 5000, 'tray obs quota tab');
      const obsQuotaText = await trayObs.evaluate(`document.body.innerText`);
      assert.ok(obsQuotaText.includes('更新于') && !obsQuotaText.includes('采样时间未知'), `窗口级 observedAt 应回退展示更新时间而非未知: ${obsQuotaText}`);
      await trayObs.evaluate(`(() => { const b = Array.from(document.querySelectorAll('button')).find((el) => /^(账号|Accounts)$/i.test((el.textContent || '').trim())); b?.click(); })()`);
      await waitUntil(async () => trayObs.evaluate(`document.body.innerText.includes('unknown-time@example.test')`), 5000, 'tray obs accounts tab');
      await trayObs.evaluate(`(() => {
        const cards = Array.from(document.querySelectorAll('.gb-tray-card'));
        const target = cards.find((c) => (c.innerText || '').includes('unknown-time@example.test'));
        target?.firstElementChild?.click();
      })()`);
      await waitUntil(async () => trayObs.evaluate(`document.body.innerText.includes('采样时间未知')`), 5000, 'tray unknown_time fallback visible');
      await assertViewHealthy(trayObs, 'Win-P2-5-托盘采样时间兜底', trayObsErrs);

      // 4. UX Audit Regressions (UX-02 Portal/inert, UX-04 Strict Int + UX-08 Live Clear, UX-05 Scroll Isolation, UX-12 EN Calendar Year, UX-13 Trend Chart Keyboard)
      const { cdp: uxMain, errors: uxMainErrs } = await openMockedPage({
        hash: '#main',
        width: 880,
        height: 580,
        initialTheme: 'dark',
        initialLanguage: 'en',
      });
      await waitUntil(async () => uxMain.evaluate(`Boolean(document.querySelector('.gb-page-scroll'))`), 5000, 'ux main ready');
      // UX-05: Scroll on Settings must survive switching to short About page and back, and must not bleed into Usage
      await uxMain.evaluate(`(() => { Array.from(document.querySelectorAll('.gb-nav-item')).find((b) => /Settings/i.test(b.textContent || ''))?.click(); })()`);
      await waitUntil(async () => uxMain.evaluate(`document.querySelector('.gb-page-title')?.textContent?.includes('Settings')`), 5000, 'ux settings page');
      await uxMain.evaluate(`(() => { const el = document.querySelector('.gb-page-scroll'); if (el) { el.scrollTop = 120; el.dispatchEvent(new Event('scroll')); } })()`);
      await uxMain.evaluate(`(() => { Array.from(document.querySelectorAll('.gb-nav-item')).find((b) => /About/i.test(b.textContent || ''))?.click(); })()`);
      await waitUntil(async () => uxMain.evaluate(`document.querySelector('.gb-page-title')?.textContent?.includes('About')`), 5000, 'ux about page');
      const aboutArrivalScroll = await uxMain.evaluate(`document.querySelector('.gb-page-scroll')?.scrollTop ?? -1`);
      assert.equal(aboutArrivalScroll, 0, `UX-05: 切至关于页不应继承设置页滚动位置，实际 scrollTop=${aboutArrivalScroll}`);
      await uxMain.evaluate(`(() => { Array.from(document.querySelectorAll('.gb-nav-item')).find((b) => /Settings/i.test(b.textContent || ''))?.click(); })()`);
      await waitUntil(async () => uxMain.evaluate(`document.querySelector('.gb-page-title')?.textContent?.includes('Settings')`), 5000, 'ux settings page return');
      const settingsReturnScroll = await uxMain.evaluate(`document.querySelector('.gb-page-scroll')?.scrollTop ?? -1`);
      assert.ok(settingsReturnScroll >= 100, `UX-05: 从短页返回设置页后应恢复原滚动位置 (>=100)，实际 scrollTop=${settingsReturnScroll}`);
      await uxMain.evaluate(`(() => { Array.from(document.querySelectorAll('.gb-nav-item')).find((b) => /Usage/i.test(b.textContent || ''))?.click(); })()`);
      await waitUntil(async () => uxMain.evaluate(`document.querySelector('.gb-page-title')?.textContent?.includes('Usage')`), 5000, 'ux usage page');
      const usageArrivalScroll = await uxMain.evaluate(`document.querySelector('.gb-page-scroll')?.scrollTop ?? -1`);
      assert.equal(usageArrivalScroll, 0, `UX-05: 切至用量页不应继承设置页滚动位置，实际 scrollTop=${usageArrivalScroll}`);

      // UX-02: Scroll Usage, open Request Log -> modal overlay is portaled to document.body, covers full 880px width, and #root is inert
      await uxMain.evaluate(`(() => { const el = document.querySelector('.gb-page-scroll'); if (el) { el.scrollTop = 64; el.dispatchEvent(new Event('scroll')); } })()`);
      await uxMain.evaluate(`document.querySelector('[data-testid="win-usage-request-details-btn"]')?.click()`);
      await waitUntil(async () => uxMain.evaluate(`Boolean(document.querySelector('.gb-modal-overlay'))`), 5000, 'ux request log modal');
      const modalLayout = await uxMain.evaluate(`(() => {
        const ov = document.querySelector('.gb-modal-overlay');
        const root = document.getElementById('root');
        const r = ov ? ov.getBoundingClientRect() : null;
        return {
          inBody: ov ? ov.parentElement === document.body : false,
          left: r ? Math.round(r.left) : -1,
          width: r ? Math.round(r.width) : 0,
          rootInert: Boolean(root && root.inert),
        };
      })()`);
      assert.equal(modalLayout.inBody, true, 'UX-02: Modal overlay 必须通过 Portal 挂载到 document.body');
      assert.equal(modalLayout.left, 0, `UX-02: Modal overlay 左边界必须为 0，实际 ${modalLayout.left}`);
      assert.ok(modalLayout.width >= 878, `UX-02: Modal overlay 应覆盖整个窗口宽度，实际 ${modalLayout.width}`);
      assert.equal(modalLayout.rootInert, true, 'UX-02: 打开弹窗时 #root 必须设为 inert 防穿透');
      await uxMain.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitUntil(async () => uxMain.evaluate(`!document.querySelector('.gb-modal-overlay')`), 5000, 'ux request log closed');

      // UX-12: English calendar header must not truncate year in 224px grid
      await uxMain.evaluate(`document.querySelector('[data-testid="win-usage-custom-trigger"]')?.click()`);
      await waitUntil(async () => uxMain.evaluate(`Boolean(document.querySelector('[data-testid="win-calendar-title-btn"]'))`), 5000, 'ux calendar open');
      const calTitleCheck = await uxMain.evaluate(`(() => {
        const txt = document.querySelector('.gb-calendar-title-text');
        return {
          text: txt?.textContent || '',
          truncated: txt ? txt.scrollWidth > txt.clientWidth + 1 : true,
        };
      })()`);
      assert.equal(calTitleCheck.truncated, false, `UX-12: 英文日历标题不应截断年份: ${JSON.stringify(calTitleCheck)}`);
      assert.match(calTitleCheck.text, /\b20\d{2}\b/, `UX-12: 英文日历标题应包含完整年份: ${calTitleCheck.text}`);
      await uxMain.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);

      // UX-04 + UX-08: Policy modal must reject "10.9" and "1e1" without sending auto_switch_set, and clear error on valid edit
      await uxMain.evaluate(`(() => { Array.from(document.querySelectorAll('.gb-nav-item')).find((b) => /Accounts/i.test(b.textContent || ''))?.click(); })()`);
      await waitUntil(async () => uxMain.evaluate(`document.querySelector('.gb-page-title')?.textContent?.includes('Accounts')`), 5000, 'ux accounts page');
      await uxMain.evaluate(`(() => { const b = Array.from(document.querySelectorAll('button')).find((el) => /Configure/i.test(el.textContent || '')); b?.click(); })()`);
      await waitUntil(async () => uxMain.evaluate(`Boolean(document.getElementById('gb-policy-modal-title'))`), 5000, 'ux policy modal');
      const policyCheck = await uxMain.evaluate(`(async () => {
        const beforeCount = window.__GB_SMOKE_STATE__.backendCommands.filter((c) => c === 'auto_switch_set').length;
        const inputs = Array.from(document.querySelectorAll('.gb-modal-panel input'));
        const saveBtn = Array.from(document.querySelectorAll('.gb-modal-panel button')).find((b) => /Save/i.test(b.textContent || ''));
        const setInput = (el, val) => {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
          setter?.call(el, val);
          el.dispatchEvent(new Event('input', { bubbles: true }));
        };
        setInput(inputs[0], '10.9');
        setInput(inputs[1], '50');
        saveBtn?.click();
        await new Promise((r) => setTimeout(r, 60));
        const errAfterDecimal = document.querySelector('.gb-modal-panel')?.textContent?.includes('1–98') || document.querySelector('.gb-modal-panel [aria-invalid="true"]') !== null;
        setInput(inputs[0], '1e1');
        saveBtn?.click();
        await new Promise((r) => setTimeout(r, 60));
        const errAfterExp = document.querySelector('.gb-modal-panel [aria-invalid="true"]') !== null;
        const afterInvalidCount = window.__GB_SMOKE_STATE__.backendCommands.filter((c) => c === 'auto_switch_set').length;
        // UX-08: Fix value to valid 20 -> error must clear immediately without pressing Save
        setInput(inputs[0], '20');
        await new Promise((r) => setTimeout(r, 60));
        const invalidAfterFix = document.querySelector('.gb-modal-panel [aria-invalid="true"]') !== null;
        return { beforeCount, afterInvalidCount, errAfterDecimal, errAfterExp, invalidAfterFix };
      })()`);
      assert.equal(policyCheck.errAfterDecimal, true, 'UX-04: 输入 10.9 必须拦截并标记错误');
      assert.equal(policyCheck.errAfterExp, true, 'UX-04: 输入 1e1 必须拦截并标记错误');
      assert.equal(policyCheck.afterInvalidCount, policyCheck.beforeCount, 'UX-04: 非法阈值输入不得触发 auto_switch_set 请求');
      assert.equal(policyCheck.invalidAfterFix, false, 'UX-08: 修正为合法阈值后错误态应实时清除');
      await uxMain.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);

      // C04 + C09 + R05: Overview KPI cards & active model rows are native <button>, model row has no inline background blocking :hover,
      // and clicking KPI card to navigate to Usage lands focus on the new page heading instead of BODY
      await uxMain.evaluate(`(() => { Array.from(document.querySelectorAll('.gb-nav-item')).find((b) => /Overview/i.test(b.textContent || ''))?.click(); })()`);
      await waitUntil(async () => uxMain.evaluate(`document.querySelector('.gb-page-title')?.textContent?.includes('Overview')`), 5000, 'c04 overview page');
      const overviewA11y = await uxMain.evaluate(`(() => {
        const kpiBtns = Array.from(document.querySelectorAll('.gb-overview-kpi-grid > button'));
        const modelRowBtn = document.querySelector('button.gb-bento-row-hover');
        const scrollEl = document.querySelector('.gb-page-scroll');
        const gutter = scrollEl ? getComputedStyle(scrollEl).scrollbarGutter : '';
        return {
          kpiBtnCount: kpiBtns.length,
          gutter,
          hasModelRowBtn: Boolean(modelRowBtn),
          modelRowInlineBg: modelRowBtn ? modelRowBtn.style.background : '',
        };
      })()`);
      assert.equal(overviewA11y.kpiBtnCount, 3, `C04: 总览三张 KPI 卡必须为原生 button，实际 ${overviewA11y.kpiBtnCount}`);
      assert.ok(overviewA11y.gutter.includes('stable'), `C09: .gb-page-scroll 必须设置 scrollbar-gutter: stable，实际 ${overviewA11y.gutter}`);
      if (overviewA11y.hasModelRowBtn) {
        assert.equal(overviewA11y.modelRowInlineBg, '', `R05: 总览模型行按钮不得设置内联 background 覆盖 :hover 悬停底色，实际 ${overviewA11y.modelRowInlineBg}`);
      }
      // C04 focus check: focus & click KPI button -> Usage page heading receives focus (not BODY)
      const c04FocusCheck = await uxMain.evaluate(`(async () => {
        const kpi = document.querySelector('.gb-overview-kpi-grid > button');
        if (!kpi) return { ok: false, reason: 'no-kpi' };
        kpi.focus();
        kpi.click();
        for (let i = 0; i < 20; i++) {
          await new Promise((r) => setTimeout(r, 40));
          const title = document.querySelector('.gb-page-title');
          if (title && /Usage/i.test(title.textContent || '') && document.activeElement === title) {
            return { ok: true, activeTag: document.activeElement?.tagName, activeClass: document.activeElement?.className };
          }
        }
        return { ok: false, activeTag: document.activeElement?.tagName, title: document.querySelector('.gb-page-title')?.textContent };
      })()`);
      assert.equal(c04FocusCheck.ok, true, `C04: 总览 KPI 跳转用量页后焦点应落在新页标题而非 BODY: ${JSON.stringify(c04FocusCheck)}`);

      // R06 + C11: Usage TrendChart requests mode a11y label must not say Token Usage; Usage & Insights header h1 top aligned within 1px
      const usageR06AndHeader = await uxMain.evaluate(`(async () => {
        const reqBtn = Array.from(document.querySelectorAll('.gb-segmented-btn')).find((b) => /Requests|请求/i.test(b.textContent || ''));
        reqBtn?.click();
        await new Promise((r) => setTimeout(r, 60));
        const chartGroup = document.querySelector('[role="group"][tabindex="0"]');
        const h1 = document.querySelector('.gb-page-title');
        return {
          chartAriaLabel: chartGroup?.getAttribute('aria-label') || '',
          usageH1Top: h1 ? Math.round(h1.getBoundingClientRect().top) : -1,
        };
      })()`);
      if (usageR06AndHeader.chartAriaLabel) {
        assert.equal(/Token Usage|Token 用量/i.test(usageR06AndHeader.chartAriaLabel), false, `R06: 请求数模式下趋势图 aria-label 不得仍强调 Token: ${usageR06AndHeader.chartAriaLabel}`);
      }
      // UX-13: TrendChart keyboard traversal (focus -> ArrowRight -> End -> Escape) updates aria-label and polite live region
      const ux13ChartKbd = await uxMain.evaluate(`(async () => {
        const chartGroup = document.querySelector('[role="group"][tabindex="0"]');
        if (!chartGroup) return { skipped: true };
        chartGroup.focus();
        await new Promise((r) => setTimeout(r, 40));
        const liveEl = chartGroup.querySelector('[aria-live="polite"]');
        const afterFocus = liveEl?.textContent?.trim() || '';
        chartGroup.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
        await new Promise((r) => setTimeout(r, 40));
        const afterEnd = liveEl?.textContent?.trim() || '';
        chartGroup.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
        await new Promise((r) => setTimeout(r, 40));
        const afterHome = liveEl?.textContent?.trim() || '';
        chartGroup.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await new Promise((r) => setTimeout(r, 40));
        const afterEsc = liveEl?.textContent?.trim() || '';
        return { skipped: false, afterFocus, afterEnd, afterHome, afterEsc };
      })()`);
      if (!ux13ChartKbd.skipped) {
        assert.ok(ux13ChartKbd.afterFocus.length > 0, `UX-13: 聚焦趋势图后应选中首个非零柱并写入 aria-live: ${JSON.stringify(ux13ChartKbd)}`);
        assert.notEqual(ux13ChartKbd.afterEnd, ux13ChartKbd.afterHome, `UX-13: End 与 Home 键应切换不同时间槽: ${JSON.stringify(ux13ChartKbd)}`);
        assert.equal(ux13ChartKbd.afterEsc, '', `UX-13: Escape 应清除当前键盘高亮并清空播报: ${JSON.stringify(ux13ChartKbd)}`);
      }

      // C02 + C06 + C11 + R04: Insights range tablist supports ArrowRight; header top matches Usage within 1px;
      // Year-End card outer edge hit-tests main button and dismiss does not open modal
      await uxMain.evaluate(`(() => { Array.from(document.querySelectorAll('.gb-nav-item')).find((b) => /Insights/i.test(b.textContent || ''))?.click(); })()`);
      await waitUntil(async () => uxMain.evaluate(`document.querySelector('.gb-page-title')?.textContent?.includes('Insights')`), 5000, 'c02 insights page');
      await uxMain.evaluate(`new Promise((r) => setTimeout(r, 220))`);
      const insightsH1Top = await uxMain.evaluate(`Math.round(document.querySelector('.gb-page-title')?.getBoundingClientRect().top ?? -1)`);
      assert.ok(Math.abs(usageR06AndHeader.usageH1Top - insightsH1Top) <= 1, `C11: 用量页与洞察页主标题顶对齐偏差须 <= 1px (usage=${usageR06AndHeader.usageH1Top}, insights=${insightsH1Top})`);
      const c06RangeCheck = await uxMain.evaluate(`(async () => {
        const tabs = Array.from(document.querySelectorAll('[role="tablist"] [role="tab"]'));
        if (tabs.length < 2) return { ok: false, count: tabs.length };
        const beforeSelected = tabs.findIndex((t) => t.getAttribute('aria-selected') === 'true');
        tabs[beforeSelected]?.focus();
        tabs[beforeSelected]?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        await new Promise((r) => setTimeout(r, 60));
        const afterTabs = Array.from(document.querySelectorAll('[role="tablist"] [role="tab"]'));
        const afterSelected = afterTabs.findIndex((t) => t.getAttribute('aria-selected') === 'true');
        return { ok: beforeSelected >= 0 && afterSelected !== beforeSelected, beforeSelected, afterSelected };
      })()`);
      assert.equal(c06RangeCheck.ok, true, `C06: 洞察时间分段控件必须支持 ArrowRight 键盘切换: ${JSON.stringify(c06RangeCheck)}`);
      const r04AndC02Check = await uxMain.evaluate(`(() => {
        const card = document.querySelector('[data-testid="insights-year-end-card"]');
        const openBtn = document.querySelector('[data-testid="insights-year-end-open-btn"]');
        const dismissBtn = document.querySelector('[data-testid="insights-year-end-dismiss-btn"]');
        if (!card || !openBtn || !dismissBtn) return { skipped: true };
        const outerIsButtonRole = card.getAttribute('role') === 'button';
        const cardRect = card.getBoundingClientRect();
        const edgeHit = document.elementFromPoint(cardRect.left + 6, cardRect.top + 6);
        const edgeHitsOpenBtn = Boolean(edgeHit && (edgeHit === openBtn || openBtn.contains(edgeHit)));
        dismissBtn.focus();
        dismissBtn.click();
        const modalOpened = Boolean(document.querySelector('[data-testid="win-annual-report-modal"]'));
        return { skipped: false, outerIsButtonRole, edgeHitsOpenBtn, modalOpened };
      })()`);
      if (!r04AndC02Check.skipped) {
        assert.equal(r04AndC02Check.outerIsButtonRole, false, 'C02: 年度邀请卡外层不得保留 role=button 嵌套按钮');
        assert.equal(r04AndC02Check.edgeHitsOpenBtn, true, 'R04: 年度邀请卡左上边缘 6px 处必须直接命中主打开按钮，无点击死区');
        assert.equal(r04AndC02Check.modalOpened, false, 'C02: 触发暂不提示不得反向打开年度回顾');
      }
      await assertViewHealthy(uxMain, 'UX-Audit-Regressions', uxMainErrs);
    });

    const invokedSummary = await main.evaluate(`({
      tauriCount: window.__GB_SMOKE_STATE__.tauriCalls.length,
      backendUnique: [...new Set(window.__GB_SMOKE_STATE__.backendCommands)].sort(),
    })`);
    assert.ok(invokedSummary.backendUnique.includes('dashboard_summary'), '未触发 dashboard_summary');
    assert.ok(invokedSummary.backendUnique.includes('account_list'), '未触发 account_list');
    assert.ok(invokedSummary.backendUnique.includes('usage_summary'), '未触发 usage_summary');
    assert.ok(invokedSummary.backendUnique.includes('dictionary_sync_status'), '未触发 dictionary_sync_status');
    assert.ok(invokedSummary.backendUnique.includes('dictionary_sync_check'), '未触发 dictionary_sync_check');
    assert.ok(invokedSummary.backendUnique.includes('dictionary_sync_set'), '未触发 dictionary_sync_set');
    assert.ok(invokedSummary.backendUnique.includes('proxy_get'), '未触发 proxy_get');
    assert.ok(invokedSummary.backendUnique.includes('maintenance_scan'), '未触发 maintenance_scan');
    process.stdout.write(`[smoke-win-ui] 全部 ${checks.length} 项前端冒烟通过；覆盖后端 IPC 命令 ${invokedSummary.backendUnique.length} 个 (${invokedSummary.backendUnique.join(', ')})\n`);
    if (screenshotDir) {
      process.stdout.write(`[smoke-win-ui] 截图已输出至：${screenshotDir}\n`);
    }
  } finally {
    if (browserCdp) {
      await browserCdp.send('Browser.close').catch(() => {});
    }
    for (const client of openClients) client.close();
    if (browser && browser.exitCode === null) {
      const waitExit = (ms) => new Promise((resolveWait) => {
        if (!browser || browser.exitCode !== null) return resolveWait();
        const done = () => { clearTimeout(t); resolveWait(); };
        const t = setTimeout(() => { browser.off('exit', done); resolveWait(); }, ms);
        browser.once('exit', done);
      });
      await waitExit(600);
      if (browser.exitCode === null) {
        if (process.platform === 'win32' && browser.pid) {
          await new Promise((resolveKill) => {
            execFile('taskkill.exe', ['/T', '/F', '/PID', String(browser.pid)], { windowsHide: true }, () => resolveKill());
          });
        } else {
          try { browser.kill('SIGTERM'); } catch {}
          await waitExit(400);
          if (browser.exitCode === null) {
            try { browser.kill('SIGKILL'); } catch {}
          }
        }
      }
    }
    await new Promise(r => server.close(() => r()));
    await rm(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
  }
}

async function runPreview() {
  const pkg = JSON.parse(await readFile(join(appRoot, 'package.json'), 'utf8'));
  const version = pkg.version || '1.4.4';
  if (!existsSync(join(distDir, 'index.html'))) {
    throw new Error(`未找到生产前端构建产物：${join(distDir, 'index.html')}，请先运行 npm --prefix windows/app run build`);
  }
  const { origin } = await startDistServer({ preview: true, version });
  process.stdout.write(`[preview-win-ui] Windows 前端本地 Mock 预览已就绪（按 Ctrl+C 退出）：\n`);
  process.stdout.write(`  主窗口 (1000x700): ${origin}/index.html#main\n`);
  process.stdout.write(`  托盘窗 (424x535):  ${origin}/index.html#tray\n`);
}

const isMain = typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (isMain) {
  const argv = process.argv.slice(2);
  if (argv.includes('--preview')) {
    runPreview().catch(err => {
      console.error(`[preview-win-ui] ${err?.message ?? err}`);
      process.exitCode = 1;
    });
  } else {
    const shotArg = cliFlagValue(argv, '--screenshots');
    const screenshotDir = shotArg ? resolve(shotArg) : null;
    runSmoke({ screenshotDir }).catch(err => {
      console.error(`[smoke-win-ui] ${err?.message ?? err}`);
      process.exitCode = 1;
    });
  }
}
