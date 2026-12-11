#!/usr/bin/env node
/**
 * Annual poster void audit (pixel-level, local dev tool).
 *
 * Rasterizes annual slide SVGs with headless Chrome and measures "empty bands":
 * runs of rows inside the content column that contain no visible structure
 * (text, shapes, card edges). Smooth glows, gradients and film grain are ignored
 * by a local-gradient high-pass, so only real layout voids are reported.
 *
 * Usage:
 *   npm run build && node tools/poster-void-audit.mjs [--slides cover,dev_profile]
 *     [--report path/to/annual.json] [--out dir] [--max-band 120] [--keep-png]
 *
 * --report accepts either one AnnualReport JSON or an object map of
 * { "<label>": AnnualReport } (e.g. a local, never-committed real-data dump).
 * Without --report, deterministic synthetic fixtures (rich / sparse / zero-medal) are used.
 * Exit code 1 when any band exceeds --max-band (default 120px at 1080×1920).
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { inflateSync } from 'node:zlib';

const execFileAsync = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const CHROME_CANDIDATES = [
  process.env.GRAVITYBOX_CHROME,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);

// ---------- PNG decode (8-bit RGB/RGBA, non-interlaced; what Chrome emits) ----------
export function decodePng(buf) {
  let off = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('Unsupported PNG (need 8-bit, non-interlaced)');
      colorType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (!bpp) throw new Error(`Unsupported PNG color type ${colorType}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const out = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? out[dst + i - bpp] : 0;
      const b = y > 0 ? out[dst - stride + i] : 0;
      const c = i >= bpp && y > 0 ? out[dst - stride + i - bpp] : 0;
      let v = raw[src + i];
      if (ft === 1) v += a;
      else if (ft === 2) v += b;
      else if (ft === 3) v += (a + b) >> 1;
      else if (ft === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[dst + i] = v & 0xff;
    }
  }
  // Luma plane
  const luma = new Float32Array(width * height);
  for (let p = 0, q = 0; p < luma.length; p++, q += bpp) {
    luma[p] = 0.299 * out[q] + 0.587 * out[q + 1] + 0.114 * out[q + 2];
  }
  return { width, height, luma };
}

/**
 * Find empty horizontal bands inside the content column.
 * A row "has structure" when ≥ minHits pixels show a local luma step > gradThr
 * against their 3px neighbours (horizontal or vertical).
 */
export function findEmptyBands(img, opts = {}) {
  const { width, height, luma } = img;
  const scale = width / 1080;
  const x0 = Math.round((opts.x0 ?? 88) * scale);
  const x1 = Math.round((opts.x1 ?? 992) * scale);
  const y0 = Math.round((opts.y0 ?? 110) * scale);
  const y1 = Math.round((opts.y1 ?? 1836) * scale);
  const gradThr = opts.gradThr ?? 14;
  const minHits = opts.minHits ?? 2;
  const d = Math.max(1, Math.round(3 * scale));
  const minBand = (opts.minBand ?? 64) * scale;
  const bands = [];
  let start = -1;
  for (let y = y0; y < y1; y++) {
    let hits = 0;
    const row = y * width;
    for (let x = x0; x < x1 && hits < minHits; x++) {
      const v = luma[row + x];
      if (Math.abs(v - luma[row + x - d]) > gradThr || Math.abs(v - luma[row - d * width + x]) > gradThr) hits++;
    }
    const empty = hits < minHits;
    if (empty && start < 0) start = y;
    if ((!empty || y === y1 - 1) && start >= 0) {
      const end = empty ? y + 1 : y;
      if (end - start >= minBand) bands.push({ y: Math.round(start / scale), h: Math.round((end - start) / scale) });
      start = -1;
    }
  }
  return bands;
}

function findChrome() {
  return CHROME_CANDIDATES.find(p => existsSync(p)) ?? null;
}

async function rasterize(chrome, items, workDir, concurrency = 4) {
  let idx = 0;
  const worker = async () => {
    while (idx < items.length) {
      const it = items[idx++];
      const htmlPath = join(workDir, `${it.name}.html`);
      it.pngPath = join(workDir, `${it.name}.png`);
      writeFileSync(
        htmlPath,
        `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;overflow:hidden;background:#000}svg{display:block;width:${it.width}px;height:${it.height}px}</style></head><body>${it.svg}</body></html>`,
        'utf8',
      );
      await execFileAsync(chrome, [
        '--headless=new',
        '--disable-gpu',
        '--hide-scrollbars',
        '--force-device-scale-factor=1',
        `--window-size=${it.width},${it.height}`,
        `--screenshot=${it.pngPath}`,
        pathToFileURL(htmlPath).href,
      ], { timeout: 30_000 });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
}

function parseArgs(argv) {
  const args = { slides: null, report: null, out: null, maxBand: 120, keepPng: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--slides') args.slides = argv[++i].split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--report') args.report = argv[++i];
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--max-band') args.maxBand = Number(argv[++i]);
    else if (a === '--keep-png') args.keepPng = true;
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const chrome = findChrome();
  if (!chrome) {
    console.log('poster-void-audit: no Chrome/Chromium found (set GRAVITYBOX_CHROME); skipped.');
    return;
  }
  const distPoster = join(root, 'dist', 'insights-poster.js');
  if (!existsSync(distPoster)) throw new Error('dist/ missing — run `npm run build` first');
  const { ANNUAL_SLIDE_ORDER } = await import(pathToFileURL(join(root, 'dist', 'annual-report.js')).href);
  const { renderAnnualSlidePosterSvg } = await import(pathToFileURL(distPoster).href);

  let reports;
  if (args.report) {
    const parsed = JSON.parse(readFileSync(args.report, 'utf8'));
    reports = parsed && typeof parsed === 'object' && 'slides' in parsed ? { report: parsed } : parsed;
  } else {
    const { buildPosterAuditFixtures } = await import(pathToFileURL(join(root, 'tools', 'poster-audit-fixtures.mjs')).href);
    reports = buildPosterAuditFixtures();
  }

  const slides = args.slides ?? ANNUAL_SLIDE_ORDER;
  const items = [];
  for (const [label, report] of Object.entries(reports)) {
    for (const slideId of slides) {
      for (const theme of ['dark', 'light']) {
        const poster = renderAnnualSlidePosterSvg(report, slideId, { theme, nickname: 'Replay' });
        items.push({
          name: `${label.replace(/[^a-z0-9_-]+/gi, '_')}-${slideId}-${theme}`,
          label,
          slideId,
          theme,
          svg: poster.svg,
          width: poster.width,
          height: poster.height,
        });
      }
    }
  }

  const workDir = args.out ? resolve(args.out) : mkdtempSync(join(tmpdir(), 'gb-void-audit-'));
  mkdirSync(workDir, { recursive: true });
  await rasterize(chrome, items, workDir);

  let failed = 0;
  const rows = [];
  for (const it of items) {
    const bands = findEmptyBands(decodePng(readFileSync(it.pngPath)));
    const worst = bands.reduce((m, b) => Math.max(m, b.h), 0);
    const total = bands.reduce((s, b) => s + b.h, 0);
    const ok = worst <= args.maxBand;
    if (!ok) failed++;
    rows.push({ ok, name: it.name, worst, total, bands });
  }
  rows.sort((a, b) => b.worst - a.worst);
  for (const r of rows) {
    const detail = r.bands.filter(b => b.h > 64).map(b => `${b.y}+${b.h}`).join(' ');
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  worst=${String(r.worst).padStart(4)}px  total=${String(r.total).padStart(4)}px  ${r.name}${detail ? `  [${detail}]` : ''}`);
  }
  console.log(`\n${items.length - failed}/${items.length} within max empty band ${args.maxBand}px · PNG: ${workDir}`);
  if (!args.out && !args.keepPng) rmSync(workDir, { recursive: true, force: true });
  if (failed > 0) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(err?.stack || String(err));
    process.exit(2);
  });
}
