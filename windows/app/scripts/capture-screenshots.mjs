/**
 * GravityBox Windows x64 (Tauri 2 / React 19) 高清 2x Retina 截图与 Hero 画廊生成器
 * 输出 44 张 PNG 至 assets/screenshots/windows/（与 macos/ 44 张 1:1 对称）：
 * - 主窗口 6 页 × (zh/en × light/dark) = 24 张 (2200x1520, 带 Windows 11 窗口标题栏与圆角描边)
 * - 托盘 3 标签 (tray / tray-quota / tray-accounts) × 4 = 12 张 (848x1080)
 * - 维护弹窗 (maintenance) × 4 = 4 张 (居中裁切模态弹窗)
 * - 全景 Hero 合成 (hero / hero-dark / en-hero / en-hero-dark) = 4 张 (2560x1440)
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MinimalCDP,
  buildTauriMockInitScript,
  detectUnresolvedI18nKeys,
  resolveSmokeBrowserBin,
  startDistServer,
} from './smoke-ui.mjs';

const scriptDir = fileURLToPath(new URL('./', import.meta.url));
const appRoot = resolve(scriptDir, '..');
const repoRoot = resolve(appRoot, '..', '..');
const distDir = join(appRoot, 'dist');
const outDir = join(repoRoot, 'assets', 'screenshots', 'windows');

const MAIN_W = 1100;
const MAIN_H = 760;
const TITLEBAR_H = 32;
const MAIN_VIEW_H = MAIN_H - TITLEBAR_H;
const TRAY_W = 424;
const TRAY_H = 540;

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
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error(`等待超时 (${label}): ${lastErr?.message ?? 'condition remained false'}`);
}

function filePrefix({ locale, theme }) {
  const langPrefix = locale === 'en' ? 'en-' : '';
  const themePrefix = theme === 'dark' ? 'dark-' : '';
  return `${langPrefix}${themePrefix}`;
}

function heroFilename({ locale, theme }) {
  const langPrefix = locale === 'en' ? 'en-' : '';
  const themeSuffix = theme === 'dark' ? '-dark' : '';
  return `${langPrefix}hero${themeSuffix}.png`;
}

async function capturePngBase64(cdp, clip = null) {
  await new Promise(r => setTimeout(r, 180));
  const params = { format: 'png' };
  if (clip) params.clip = clip;
  const { data } = await cdp.send('Page.captureScreenshot', params);
  return data;
}

async function checkPageClean(cdp, label) {
  const text = await cdp.evaluate(`document.body?.innerText || ''`);
  const unresolved = detectUnresolvedI18nKeys(text);
  if (unresolved.length > 0) {
    throw new Error(`${label} 存在未解析的 i18n Key: ${unresolved.join(', ')}`);
  }
}

/**
 * 在无头 Chromium 离屏 Canvas 中为 Windows 主窗口叠加精致的 Windows 11 标题栏、圆角与细边框 (2200x1520)，
 * 为托盘面板与维护弹窗添加透明圆角与细边框，并合成 2560x1440 Studio Hero 全景图。
 */
async function createCompositor(browserCdp, port, brandIconDataUrl) {
  const { targetId } = await browserCdp.send('Target.createTarget', { url: 'about:blank' });
  const pageTarget = await waitUntil(async () => {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    return list.find(t => t.id === targetId) || null;
  }, 8000, 'compositor target');
  const cdp = new MinimalCDP(pageTarget.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');

  const html = `<!doctype html><html><body style="margin:0;background:transparent;"><script>
    const BRAND_ICON = ${JSON.stringify(brandIconDataUrl)};
    function loadImage(dataUrl) {
      return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = reject;
        img.src = dataUrl;
      });
    }
    function roundedRectPath(ctx, x, y, w, h, r) {
      ctx.beginPath();
      ctx.moveTo(x + r, y);
      ctx.arcTo(x + w, y, x + w, y + h, r);
      ctx.arcTo(x + w, y + h, x, y + h, r);
      ctx.arcTo(x, y + h, x, y, r);
      ctx.arcTo(x, y, x + w, y, r);
      ctx.closePath();
    }
    window.frameMainWindow = async (contentB64, isDark) => {
      const scale = 2;
      const W = ${MAIN_W} * scale;
      const H = ${MAIN_H} * scale;
      const TB = ${TITLEBAR_H} * scale;
      const R = 10 * scale;
      const canvas = document.createElement('canvas');
      canvas.width = W;
      canvas.height = H;
      const ctx = canvas.getContext('2d');
      ctx.save();
      roundedRectPath(ctx, 0, 0, W, H, R);
      ctx.clip();

      // Windows 11 title bar
      ctx.fillStyle = isDark ? '#202124' : '#f3f4f7';
      ctx.fillRect(0, 0, W, TB);
      // subtle titlebar bottom separator
      ctx.fillStyle = isDark ? 'rgba(255,255,255,0.06)' : 'rgba(15,23,42,0.06)';
      ctx.fillRect(0, TB - 1, W, 1);

      // Left app icon + title
      if (BRAND_ICON) {
        const icon = await loadImage(BRAND_ICON);
        ctx.drawImage(icon, 14 * scale, 8 * scale, 16 * scale, 16 * scale);
      }
      ctx.fillStyle = isDark ? 'rgba(255,255,255,0.86)' : 'rgba(15,23,42,0.82)';
      ctx.font = '500 ' + (12 * scale) + 'px "Segoe UI", -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.textBaseline = 'middle';
      ctx.fillText('GravityBox', 38 * scale, (TB / 2) + 0.5);

      // Right Windows 11 caption glyphs (minimize, maximize, close)
      const strokeColor = isDark ? 'rgba(255,255,255,0.72)' : 'rgba(15,23,42,0.68)';
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = 1.25 * scale;
      const cy = TB / 2;
      // Minimize (—)
      const minX = W - 118 * scale;
      ctx.beginPath();
      ctx.moveTo(minX, cy);
      ctx.lineTo(minX + 10 * scale, cy);
      ctx.stroke();
      // Maximize (□)
      const maxX = W - 74 * scale;
      ctx.strokeRect(maxX + 0.5, cy - 5 * scale + 0.5, 9.5 * scale, 9.5 * scale);
      // Close (×)
      const clsX = W - 30 * scale;
      ctx.beginPath();
      ctx.moveTo(clsX, cy - 4.8 * scale);
      ctx.lineTo(clsX + 9.6 * scale, cy + 4.8 * scale);
      ctx.moveTo(clsX + 9.6 * scale, cy - 4.8 * scale);
      ctx.lineTo(clsX, cy + 4.8 * scale);
      ctx.stroke();

      // Main webview content
      const contentImg = await loadImage('data:image/png;base64,' + contentB64);
      ctx.drawImage(contentImg, 0, TB, W, H - TB);
      ctx.restore();

      // Crisp 1px outer border
      ctx.strokeStyle = isDark ? 'rgba(255,255,255,0.14)' : 'rgba(15,23,42,0.12)';
      ctx.lineWidth = 1 * scale;
      roundedRectPath(ctx, 1, 1, W - 2, H - 2, R);
      ctx.stroke();

      const out = canvas.toDataURL('image/png').split(',')[1];
      canvas.width = 0;
      canvas.height = 0;
      return out;
    };

    window.frameRoundedCard = async (contentB64, isDark, radius = 10) => {
      const contentImg = await loadImage('data:image/png;base64,' + contentB64);
      const W = contentImg.width;
      const H = contentImg.height;
      const R = radius * 2;
      const canvas = document.createElement('canvas');
      canvas.width = W;
      canvas.height = H;
      const ctx = canvas.getContext('2d');
      ctx.save();
      roundedRectPath(ctx, 0, 0, W, H, R);
      ctx.clip();
      ctx.drawImage(contentImg, 0, 0, W, H);
      ctx.restore();
      ctx.strokeStyle = isDark ? 'rgba(255,255,255,0.14)' : 'rgba(15,23,42,0.12)';
      ctx.lineWidth = 2;
      roundedRectPath(ctx, 1, 1, W - 2, H - 2, R);
      ctx.stroke();
      const out = canvas.toDataURL('image/png').split(',')[1];
      canvas.width = 0;
      canvas.height = 0;
      return { b64: out, width: W, height: H };
    };

    window.composeHero = async (mainB64, trayB64, isDark) => {
      const W = 2560;
      const H = 1440;
      const canvas = document.createElement('canvas');
      canvas.width = W;
      canvas.height = H;
      const ctx = canvas.getContext('2d');

      // Studio backdrop gradient matching macOS hero
      const grad = ctx.createLinearGradient(0, 0, W, H);
      if (isDark) {
        grad.addColorStop(0, 'rgb(23, 26, 33)');
        grad.addColorStop(1, 'rgb(13, 15, 20)');
      } else {
        grad.addColorStop(0, 'rgb(240, 245, 250)');
        grad.addColorStop(1, 'rgb(224, 232, 240)');
      }
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, W, H);

      const mainImg = await loadImage('data:image/png;base64,' + mainB64);
      const trayImg = await loadImage('data:image/png;base64,' + trayB64);

      const mainScale = 0.80;
      const mainW = mainImg.width * mainScale;
      const mainH = mainImg.height * mainScale;
      const mainX = 100;
      const mainY = (H - mainH) / 2 + 30;
      const mainR = 20 * mainScale;

      ctx.save();
      ctx.shadowColor = isDark ? 'rgba(0,0,0,0.62)' : 'rgba(15,23,42,0.20)';
      ctx.shadowBlur = 72;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 36;
      ctx.fillStyle = isDark ? '#1e2026' : '#f7f9fc';
      roundedRectPath(ctx, mainX, mainY, mainW, mainH, mainR);
      ctx.fill();
      ctx.restore();

      ctx.save();
      roundedRectPath(ctx, mainX, mainY, mainW, mainH, mainR);
      ctx.clip();
      ctx.drawImage(mainImg, mainX, mainY, mainW, mainH);
      ctx.restore();

      const trayScale = 0.88;
      const trayW = trayImg.width * trayScale;
      const trayH = trayImg.height * trayScale;
      const trayX = W - trayW - 120;
      const trayY = H - trayH - 120;
      const trayR = 20 * trayScale;

      ctx.save();
      ctx.shadowColor = isDark ? 'rgba(0,0,0,0.74)' : 'rgba(15,23,42,0.28)';
      ctx.shadowBlur = 84;
      ctx.shadowOffsetX = -12;
      ctx.shadowOffsetY = 40;
      ctx.fillStyle = isDark ? '#27292e' : '#f2f4f7';
      roundedRectPath(ctx, trayX, trayY, trayW, trayH, trayR);
      ctx.fill();
      ctx.restore();

      ctx.save();
      roundedRectPath(ctx, trayX, trayY, trayW, trayH, trayR);
      ctx.clip();
      ctx.drawImage(trayImg, trayX, trayY, trayW, trayH);
      ctx.restore();

      const out = canvas.toDataURL('image/png').split(',')[1];
      canvas.width = 0;
      canvas.height = 0;
      return out;
    };
  </script></body></html>`;

  await cdp.send('Page.navigate', { url: 'data:text/html;charset=utf-8,' + encodeURIComponent(html) });
  await waitUntil(async () => cdp.evaluate(`typeof window.composeHero === 'function'`), 6000, 'compositor ready');
  return cdp;
}

async function run() {
  const pkg = JSON.parse(await readFile(join(appRoot, 'package.json'), 'utf8'));
  const version = pkg.version || '1.4.5';
  if (!existsSync(join(distDir, 'index.html'))) {
    throw new Error(`未找到 Windows 前端构建产物：${join(distDir, 'index.html')}，请先运行 npm --prefix windows/app run build`);
  }
  const browserBin = resolveSmokeBrowserBin();
  if (!browserBin) {
    throw new Error('未找到可用 Chromium/Edge 测试浏览器，请通过 CHROME_BIN 指定路径');
  }
  await mkdir(outDir, { recursive: true });

  const brandIconPath = join(repoRoot, 'assets', 'master-1024.png');
  const brandIconDataUrl = existsSync(brandIconPath)
    ? `data:image/png;base64,${(await readFile(brandIconPath)).toString('base64')}`
    : '';

  const { server, origin } = await startDistServer({ preview: false, version });
  console.log(`== 开始生成 Windows x64 超高清 2x Retina 截图与 Hero 画廊 (v${version}) ==`);

  const combos = [
    { locale: 'zh-Hans', theme: 'light' },
    { locale: 'zh-Hans', theme: 'dark' },
    { locale: 'en', theme: 'light' },
    { locale: 'en', theme: 'dark' },
  ];

  const captureCombo = async (combo) => {
    const profileDir = await mkdtemp(join(tmpdir(), 'gb-win-shots-'));
    let browser = null;
    const openClients = [];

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
        { stdio: 'ignore', windowsHide: true },
      );

      const port = await waitUntil(async () => {
        const raw = await readFile(join(profileDir, 'DevToolsActivePort'), 'utf8');
        const num = Number(raw.split(/\r?\n/)[0]);
        return Number.isInteger(num) && num > 0 ? num : null;
      }, 20000, 'DevToolsActivePort');

      const versionInfo = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
      const browserCdp = new MinimalCDP(versionInfo.webSocketDebuggerUrl);
      await browserCdp.connect();
      openClients.push(browserCdp);

      const compositor = await createCompositor(browserCdp, port, brandIconDataUrl);
      openClients.push(compositor);

      const openWindow = async ({ hash, width, height, theme, locale }) => {
        const { targetId } = await browserCdp.send('Target.createTarget', { url: 'about:blank' });
        const pageTarget = await waitUntil(async () => {
          const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
          return list.find(t => t.id === targetId) || null;
        }, 8000, `target ${hash}`);
        const cdp = new MinimalCDP(pageTarget.webSocketDebuggerUrl);
        await cdp.connect();
        openClients.push(cdp);
        await cdp.send('Page.enable');
        await cdp.send('Runtime.enable');
        await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false });
        await cdp.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-color-scheme', value: theme }],
        });
        await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
          source: buildTauriMockInitScript({ version, initialTheme: theme, initialLanguage: locale }),
        });
        await cdp.send('Page.navigate', { url: `${origin}/index.html${hash}` });
        await waitUntil(async () => cdp.evaluate(`document.readyState === 'complete' && (document.body?.innerText?.trim()?.length || 0) > 40`), 10000, `render ${hash}`);
        return { cdp, targetId };
      };

      const closeWindow = async ({ cdp, targetId }) => {
        try { cdp.close(); } catch {}
        await browserCdp.send('Target.closeTarget', { targetId }).catch(() => {});
      };

      const { locale, theme } = combo;
      const isDark = theme === 'dark';
      const prefix = filePrefix(combo);
      const tag = `[WIN ${locale === 'en' ? 'EN ' : ''}${isDark ? 'Dark' : 'Light'}]`;

      // 1. Main Window (6 pages + Maintenance modal)
      const mainWin = await openWindow({ hash: '#main', width: MAIN_W, height: MAIN_VIEW_H, theme, locale });
      await waitUntil(async () => mainWin.cdp.evaluate(`document.body.innerText.includes('82%') && document.body.innerText.includes('alice@example.test')`), 8000, 'overview ready');
      await checkPageClean(mainWin.cdp, `${tag} overview`);

      const pages = [
        { idx: 0, name: 'overview', ready: `document.body.innerText.includes('82%')` },
        { idx: 1, name: 'accounts', ready: `document.body.innerText.includes('bob@example.test')` },
        { idx: 2, name: 'usage', ready: `document.body.innerText.includes('1.35M')` },
        { idx: 3, name: 'insights', ready: `Boolean(document.querySelector('[data-testid="insight-card-dev_profile"]')) && Boolean(document.querySelector('[data-testid="insights-bento-paired-grid"]'))` },
        { idx: 4, name: 'settings', ready: `document.body.innerText.includes('http://127.0.0.1:7890') || document.querySelectorAll('.gb-switch').length >= 3` },
        { idx: 5, name: 'about', ready: `document.body.innerText.includes('${version}')` },
      ];

      let overviewFramedB64 = null;
      for (const page of pages) {
        if (page.idx > 0) {
          await mainWin.cdp.evaluate(`document.querySelectorAll('.gb-nav-item')[${page.idx}]?.click()`);
          await waitUntil(async () => mainWin.cdp.evaluate(page.ready), 8000, `${page.name} ready`);
          await mainWin.cdp.evaluate(`document.querySelector('.gb-page-scroll, .gb-main-scroll, .gb-content')?.scrollTo?.(0, 0)`);
        }
        await checkPageClean(mainWin.cdp, `${tag} ${page.name}`);
        const rawB64 = await capturePngBase64(mainWin.cdp);
        const framedB64 = await compositor.evaluate(`window.frameMainWindow(${JSON.stringify(rawB64)}, ${isDark})`);
        const outName = `${prefix}${page.name}.png`;
        await writeFile(join(outDir, outName), Buffer.from(framedB64, 'base64'));
        if (page.name === 'overview') overviewFramedB64 = framedB64;
        console.log(`✓ 已生成 ${tag} ${outName} (${MAIN_W * 2}x${MAIN_H * 2})`);
      }

      // Open Maintenance modal from Settings page (click Manage Storage)
      await mainWin.cdp.evaluate(`document.querySelectorAll('.gb-nav-item')[4]?.click()`);
      await waitUntil(async () => mainWin.cdp.evaluate(`Array.from(document.querySelectorAll('button')).some(b => /管理存储|Manage Storage/i.test(b.textContent || ''))`), 6000, 'settings maint btn');
      await mainWin.cdp.evaluate(`Array.from(document.querySelectorAll('button')).find(b => /管理存储|Manage Storage/i.test(b.textContent || ''))?.click()`);
      await waitUntil(async () => mainWin.cdp.evaluate(`(() => {
        const panel = document.querySelector('.gb-modal-panel, .gb-modal-overlay > div');
        return Boolean(panel && panel.getBoundingClientRect().height > 200 && (panel.innerText || '').trim().length > 40);
      })()`), 6000, 'maintenance modal');
      await new Promise(r => setTimeout(r, 220));
      await mainWin.cdp.evaluate(`document.activeElement?.blur?.()`);
      await checkPageClean(mainWin.cdp, `${tag} maintenance`);
      const modalRect = await mainWin.cdp.evaluate(`(() => {
        const el = document.querySelector('.gb-modal-panel, .gb-modal-overlay > div');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: Math.max(0, r.left), y: Math.max(0, r.top), width: r.width, height: r.height, scale: 1 };
      })()`);
      const rawMaintB64 = await capturePngBase64(mainWin.cdp, modalRect);
      const framedMaint = await compositor.evaluate(`window.frameRoundedCard(${JSON.stringify(rawMaintB64)}, ${isDark}, 12)`);
      const maintName = `${prefix}maintenance.png`;
      await writeFile(join(outDir, maintName), Buffer.from(framedMaint.b64, 'base64'));
      console.log(`✓ 已生成 ${tag} ${maintName} (${framedMaint.width}x${framedMaint.height})`);

      await closeWindow(mainWin);

      // 2. Tray Window (3 tabs: usage -> tray, quota -> tray-quota, accounts -> tray-accounts)
      const trayWin = await openWindow({ hash: '#tray', width: TRAY_W, height: TRAY_H, theme, locale });
      await waitUntil(async () => trayWin.cdp.evaluate(`document.body.innerText.includes('1.35M') && document.body.innerText.includes('40.2%')`), 8000, 'tray usage ready');
      await checkPageClean(trayWin.cdp, `${tag} tray`);
      const rawTrayUsage = await capturePngBase64(trayWin.cdp);
      const framedTrayUsage = await compositor.evaluate(`window.frameRoundedCard(${JSON.stringify(rawTrayUsage)}, ${isDark}, 10)`);
      await writeFile(join(outDir, `${prefix}tray.png`), Buffer.from(framedTrayUsage.b64, 'base64'));
      console.log(`✓ 已生成 ${tag} ${prefix}tray.png (${framedTrayUsage.width}x${framedTrayUsage.height})`);

      // Tray -> Quota
      await trayWin.cdp.evaluate(`Array.from(document.querySelectorAll('button')).find(b => /^(配额|Quota)$/i.test((b.textContent || '').trim()))?.click()`);
      await waitUntil(async () => trayWin.cdp.evaluate(`document.body.innerText.includes('82%')`), 5000, 'tray quota ready');
      await checkPageClean(trayWin.cdp, `${tag} tray-quota`);
      const rawTrayQuota = await capturePngBase64(trayWin.cdp);
      const framedTrayQuota = await compositor.evaluate(`window.frameRoundedCard(${JSON.stringify(rawTrayQuota)}, ${isDark}, 10)`);
      await writeFile(join(outDir, `${prefix}tray-quota.png`), Buffer.from(framedTrayQuota.b64, 'base64'));
      console.log(`✓ 已生成 ${tag} ${prefix}tray-quota.png (${framedTrayQuota.width}x${framedTrayQuota.height})`);

      // Tray -> Accounts
      await trayWin.cdp.evaluate(`Array.from(document.querySelectorAll('button')).find(b => /^(账号|Accounts)$/i.test((b.textContent || '').trim()))?.click()`);
      await waitUntil(async () => trayWin.cdp.evaluate(`document.body.innerText.includes('bob@example.test')`), 5000, 'tray accounts ready');
      await checkPageClean(trayWin.cdp, `${tag} tray-accounts`);
      const rawTrayAcc = await capturePngBase64(trayWin.cdp);
      const framedTrayAcc = await compositor.evaluate(`window.frameRoundedCard(${JSON.stringify(rawTrayAcc)}, ${isDark}, 10)`);
      await writeFile(join(outDir, `${prefix}tray-accounts.png`), Buffer.from(framedTrayAcc.b64, 'base64'));
      console.log(`✓ 已生成 ${tag} ${prefix}tray-accounts.png (${framedTrayAcc.width}x${framedTrayAcc.height})`);

      await closeWindow(trayWin);

      // 3. Compose 2560x1440 Windows Hero
      const heroB64 = await compositor.evaluate(`window.composeHero(${JSON.stringify(overviewFramedB64)}, ${JSON.stringify(framedTrayUsage.b64)}, ${isDark})`);
      const heroName = heroFilename(combo);
      await writeFile(join(outDir, heroName), Buffer.from(heroB64, 'base64'));
      console.log(`✓ 已合成 ${tag} ${heroName} (2560x1440)`);
    } finally {
      for (const c of openClients) {
        try { c.close(); } catch {}
      }
      if (browser && browser.exitCode === null) {
        try { browser.kill('SIGTERM'); } catch {}
        await new Promise(r => setTimeout(r, 300));
        if (browser.exitCode === null) {
          if (process.platform === 'win32' && browser.pid) {
            await new Promise(res => execFile('taskkill.exe', ['/T', '/F', '/PID', String(browser.pid)], { windowsHide: true }, () => res()));
          } else {
            try { browser.kill('SIGKILL'); } catch {}
          }
        }
      }
      await rm(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
    }
  };

  try {
    for (const combo of combos) {
      await captureCombo(combo);
    }
    console.log('== Windows x64 全部 44 张超高清截图与 Hero 画廊生成完成 ==');
  } finally {
    await new Promise(r => server.close(() => r()));
  }
}

run().catch((err) => {
  console.error(`[capture-win-screenshots] ${err?.stack ?? err}`);
  process.exitCode = 1;
});
