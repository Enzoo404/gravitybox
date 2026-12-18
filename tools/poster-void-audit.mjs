#!/usr/bin/env node
/**
 * Annual poster layout & visual-void audit (local dev gate).
 *
 * Checks three automated gates on rendered SVG posters via headless Chrome:
 *   G1 — Horizontal empty bands (`findEmptyBands`): runs of rows inside the
 *        content column with no visible structure (local-gradient high-pass).
 *   G2 — 2D empty rectangles (`findEmptyRects`): 8px downsampled binary grid +
 *        largest-zero-rectangle monotonic stack (O(W*H)) against --max-rect WxH.
 *   G3 — Text collisions & bounds (`auditSvgTexts`): Chrome --dump-dom getBBox()
 *        checks pairwise text overlaps, overflow past [64, 1016], and overflow
 *        past the enclosing card rect[rx] inside the same <g>.
 *
 * Usage:
 *   npm run build && node tools/poster-void-audit.mjs [options]
 *     --slides cover,dev_profile   Subset of single-page slides
 *     --style orbit|editorial|both Poster engine style (default orbit, matching production IPC)
 *     --long                       Audit 6-act long scroll (default --max-band 140)
 *     --report path/to/annual.json Single AnnualReport or { label: AnnualReport } map
 *     --locales zh,en              Filter fixtures/reports by locale (zh / en)
 *     --hide-cost                  Render with hideEquivalentCost: true
 *     --with-hide-cost             Render both normal and hideEquivalentCost: true
 *     --max-band 96                Max allowed 1D empty band height in px (default 120; 140 for --long)
 *     --max-rect 280x200           Max allowed 2D empty rectangle WxH in px (default 280x200 with per-slide editorial budgets; 0 to disable)
 *     --no-text-audit              Skip G3 text bbox collision/overflow check
 *     --out dir                    Keep rendered PNGs/HTMLs in dir
 *     --keep-png                   Keep temporary output dir
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { inflateSync } from 'node:zlib';
import { findChromeBinary } from './lib/chrome.mjs';

const execFileAsync = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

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
 * G1: Find empty horizontal bands inside the content column.
 * A row "has structure" when >= minHits pixels show a local luma step > gradThr
 * against their 3px neighbours (horizontal or vertical).
 */
export function findEmptyBands(img, opts = {}) {
  const { width, height, luma } = img;
  const scale = width / 1080;
  const logicalH = height / scale;
  const x0 = Math.round((opts.x0 ?? 88) * scale);
  const x1 = Math.round((opts.x1 ?? 992) * scale);
  const y0 = Math.round((opts.y0 ?? 110) * scale);
  const y1 = Math.min(height, Math.round((opts.y1 ?? (logicalH - 84)) * scale));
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

/**
 * G2: Find 2D empty rectangles inside the content column.
 * Downsamples the structure mask into an 8px grid (logical 1080px coordinates)
 * and runs the row-histogram + monotonic-stack largest-zero-rectangle scan in O(W*H).
 *
 * Returns:
 *   largest        - largest-area empty rectangle overall
 *   best2d         - largest-area empty rectangle with both w >= 120 && h >= 120
 *   worstViolation - largest-area empty rectangle exceeding both maxRectW and maxRectH (or null)
 *   violations     - count of distinct maximal rectangles exceeding maxRectW x maxRectH
 */
export function findEmptyRects(img, opts = {}) {
  const { width, height, luma } = img;
  const scale = width / 1080;
  const logicalH = height / scale;
  const lx0 = opts.x0 ?? 88;
  const lx1 = opts.x1 ?? 992;
  const ly0 = opts.y0 ?? 110;
  const ly1 = Math.min(logicalH, opts.y1 ?? (logicalH - 84));
  const cell = Math.max(2, opts.cellSize ?? 8);
  const gradThr = opts.gradThr ?? 14;
  const d = Math.max(1, Math.round(3 * scale));
  const maxRectW = opts.maxRectW ?? 280;
  const maxRectH = opts.maxRectH ?? 200;

  const cols = Math.max(1, Math.floor((lx1 - lx0) / cell));
  const rows = Math.max(1, Math.floor((ly1 - ly0) / cell));
  const grid = new Uint8Array(cols * rows); // 1 = has structure, 0 = empty

  for (let gr = 0; gr < rows; gr++) {
    const py0 = Math.max(d, Math.floor((ly0 + gr * cell) * scale));
    const py1 = Math.min(height, Math.ceil((ly0 + (gr + 1) * cell) * scale));
    for (let gc = 0; gc < cols; gc++) {
      const px0 = Math.max(d, Math.floor((lx0 + gc * cell) * scale));
      const px1 = Math.min(width, Math.ceil((lx0 + (gc + 1) * cell) * scale));
      let hit = 0;
      for (let y = py0; y < py1 && !hit; y++) {
        const row = y * width;
        const prevRow = (y - d) * width;
        for (let x = px0; x < px1; x++) {
          const v = luma[row + x];
          if (Math.abs(v - luma[row + x - d]) > gradThr || Math.abs(v - luma[prevRow + x]) > gradThr) {
            hit = 1;
            break;
          }
        }
      }
      grid[gr * cols + gc] = hit;
    }
  }

  const heights = new Int32Array(cols + 1); // trailing sentinel 0
  let largest = null;
  let best2d = null;
  let worstViolation = null;
  let violations = 0;

  for (let gr = 0; gr < rows; gr++) {
    const rowOff = gr * cols;
    for (let gc = 0; gc < cols; gc++) {
      heights[gc] = grid[rowOff + gc] ? 0 : heights[gc] + 1;
    }
    const stack = [];
    for (let gc = 0; gc <= cols; gc++) {
      const curH = heights[gc];
      let startCol = gc;
      while (stack.length > 0 && stack[stack.length - 1].h > curH) {
        const top = stack.pop();
        startCol = top.c;
        const rw = (gc - top.c) * cell;
        const rh = top.h * cell;
        const area = rw * rh;
        const rect = {
          x: Math.round(lx0 + top.c * cell),
          y: Math.round(ly0 + (gr - top.h + 1) * cell),
          w: rw,
          h: rh,
          area,
        };
        if (!largest || area > largest.area) largest = rect;
        if (rw >= 120 && rh >= 120 && (!best2d || area > best2d.area)) best2d = rect;
        if (maxRectW > 0 && maxRectH > 0 && rw > maxRectW && rh > maxRectH) {
          violations++;
          if (!worstViolation || area > worstViolation.area) worstViolation = rect;
        }
      }
      if (curH > 0 && (stack.length === 0 || stack[stack.length - 1].h < curH)) {
        stack.push({ c: startCol, h: curH });
      }
    }
  }

  return { largest, best2d, worstViolation, violations };
}

export function findChrome() {
  return findChromeBinary({ includeTestBrowser: true });
}

function unescapeHtmlEntities(str) {
  return str
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/**
 * G3: Inspect rendered SVG <text> bounding boxes in headless Chrome via --dump-dom.
 * Checks:
 *   1. Pairwise text overlaps (overlapW > 2px && overlapH > 2px).
 *   2. Overflow outside content column [colLeft, colRight] (default [64, 1016]).
 *   3. Overflow outside the enclosing card rect[rx] inside the same <g>.
 */
export async function auditSvgTexts(chrome, items, workDir, opts = {}) {
  const colLeft = opts.colLeft ?? 64;
  const colRight = opts.colRight ?? 1016;
  const tol = opts.tolerance ?? 1.5;
  const overlapTol = opts.overlapTolerance ?? 2;
  const batchSize = opts.batchSize ?? 24;
  const results = new Map();

  for (let start = 0; start < items.length; start += batchSize) {
    const slice = items.slice(start, start + batchSize);
    const htmlPath = join(workDir, `_text-audit-${start}.html`);
    const profileDir = mkdtempSync(join(tmpdir(), 'gb-chrome-text-'));
    const blocks = slice
      .map(
        (it, i) =>
          `<div class="gb-item" data-name="${it.name.replace(/"/g, '&quot;')}" style="width:${it.width}px;height:${it.height}px">${it.svg}</div>`,
      )
      .join('\n');

    const script = `
(function() {
  const COL_L = ${colLeft};
  const COL_R = ${colRight};
  const TOL = ${tol};
  const OV_TOL = ${overlapTol};

  const measureCanvas = document.createElement('canvas');
  const measureCtx = measureCanvas.getContext('2d');

  function isMultiValueCoord(raw) {
    if (!raw) return false;
    return /[\\s,]/.test(raw.trim());
  }

  function tightTextLocalBox(el, bb) {
    if (!measureCtx || el.tagName.toLowerCase() !== 'text' || el.querySelector('tspan, textPath')) return bb;
    if (el.hasAttribute('rotate') || isMultiValueCoord(el.getAttribute('y')) || isMultiValueCoord(el.getAttribute('dy'))) {
      return bb;
    }
    const cs = getComputedStyle(el);
    const baseline = (el.getAttribute('dominant-baseline') || cs.dominantBaseline || 'auto').toLowerCase();
    if (baseline !== 'auto' && baseline !== 'alphabetic') return bb;
    const txt = (el.textContent || '').trim();
    if (!txt) return bb;
    // 使用 SVG DOM 真实排版后的字符基线，自动包含 dy、非 px 单位与相对偏移；不可用时保守回退 getBBox
    let baselineY = NaN;
    try {
      if (typeof el.getNumberOfChars === 'function' && el.getNumberOfChars() > 0 && typeof el.getStartPositionOfChar === 'function') {
        const firstNonWs = (el.textContent || '').search(/\\S/);
        const idx = firstNonWs >= 0 ? firstNonWs : 0;
        const pos = el.getStartPositionOfChar(idx);
        if (pos && Number.isFinite(pos.y)) baselineY = pos.y;
      }
    } catch {}
    if (!Number.isFinite(baselineY)) return bb;
    measureCtx.font = [cs.fontStyle || 'normal', cs.fontWeight || '400', cs.fontSize || '16px', cs.fontFamily || 'sans-serif'].join(' ');
    const metrics = measureCtx.measureText(txt);
    const ascent = metrics.actualBoundingBoxAscent;
    const descent = metrics.actualBoundingBoxDescent;
    if (!Number.isFinite(ascent) || !Number.isFinite(descent) || ascent + descent <= 0) return bb;
    const tightTop = Math.max(bb.y, baselineY - ascent);
    const tightBottom = Math.min(bb.y + bb.height, baselineY + Math.max(0, descent));
    if (tightBottom <= tightTop) return bb;
    return { x: bb.x, y: tightTop, width: bb.width, height: tightBottom - tightTop };
  }

  function transformBox(svg, el, useTightText) {
    const rawBb = el.getBBox();
    if (!rawBb || rawBb.width <= 0 || rawBb.height <= 0) return null;
    const bb = useTightText ? tightTextLocalBox(el, rawBb) : rawBb;
    const svgCtm = svg.getScreenCTM();
    const elCtm = el.getScreenCTM();
    if (!svgCtm || !elCtm) return { x: bb.x, y: bb.y, w: bb.width, h: bb.height };
    const m = svgCtm.inverse().multiply(elCtm);
    const pts = [
      new DOMPoint(bb.x, bb.y).matrixTransform(m),
      new DOMPoint(bb.x + bb.width, bb.y).matrixTransform(m),
      new DOMPoint(bb.x, bb.y + bb.height).matrixTransform(m),
      new DOMPoint(bb.x + bb.width, bb.y + bb.height).matrixTransform(m),
    ];
    const xs = pts.map(p => p.x);
    const ys = pts.map(p => p.y);
    const x0 = Math.min(...xs);
    const y0 = Math.min(...ys);
    return { x: x0, y: y0, w: Math.max(...xs) - x0, h: Math.max(...ys) - y0 };
  }

  function effectiveOpacity(el, svg) {
    let op = 1;
    let cur = el;
    while (cur && cur !== svg) {
      const cs = getComputedStyle(cur);
      if (cs.display === 'none' || cs.visibility === 'hidden') return 0;
      const o = parseFloat(cs.opacity);
      if (Number.isFinite(o)) op *= o;
      cur = cur.parentElement;
    }
    return op;
  }

  const out = {};
  for (const wrap of document.querySelectorAll('.gb-item')) {
    const name = wrap.getAttribute('data-name');
    const svg = wrap.querySelector('svg');
    if (!svg) continue;
    const texts = [];
    const colOverflows = [];
    const cardOverflows = [];

    for (const el of svg.querySelectorAll('text')) {
      const txt = (el.textContent || '').trim();
      if (!txt) continue;
      const op = effectiveOpacity(el, svg);
      if (op <= 0.01) continue;
      const fs = parseFloat(getComputedStyle(el).fontSize) || 16;
      // Ignore oversized faint decorative watermarks (e.g. Ch.05 opening quote glyph).
      if (fs >= 140 && op <= 0.15) continue;

      const box = transformBox(svg, el, true);
      if (!box) continue;
      const item = {
        text: txt.slice(0, 48),
        x: Math.round(box.x * 10) / 10,
        y: Math.round(box.y * 10) / 10,
        w: Math.round(box.w * 10) / 10,
        h: Math.round(box.h * 10) / 10,
      };
      texts.push(item);

      if (box.x < COL_L - TOL || box.x + box.w > COL_R + TOL) {
        colOverflows.push({
          text: item.text,
          x: item.x,
          x2: Math.round((box.x + box.w) * 10) / 10,
          y: item.y,
        });
      }

      // Check nearest enclosing rect[rx] within the same <g> parent (preceding sibling).
      const parent = el.parentElement;
      if (parent && parent.tagName.toLowerCase() === 'g') {
        const cx = box.x + box.w / 2;
        const cy = box.y + box.h / 2;
        let bestRect = null;
        for (const sib of parent.children) {
          if (sib === el) break;
          if (sib.tagName.toLowerCase() !== 'rect' || !sib.hasAttribute('rx')) continue;
          const rb = transformBox(svg, sib);
          if (!rb || rb.w < 24 || rb.h < 18) continue;
          if (cx >= rb.x - TOL && cx <= rb.x + rb.w + TOL && cy >= rb.y - TOL && cy <= rb.y + rb.h + TOL) {
            const area = rb.w * rb.h;
            if (!bestRect || area < bestRect.area) bestRect = { ...rb, area };
          }
        }
        if (bestRect) {
          const r = bestRect;
          if (
            box.x < r.x - TOL ||
            box.x + box.w > r.x + r.w + TOL ||
            box.y < r.y - TOL ||
            box.y + box.h > r.y + r.h + TOL
          ) {
            cardOverflows.push({
              text: item.text,
              box: [item.x, item.y, Math.round((box.x + box.w) * 10) / 10, Math.round((box.y + box.h) * 10) / 10],
              rect: [Math.round(r.x), Math.round(r.y), Math.round(r.x + r.w), Math.round(r.y + r.h)],
            });
          }
        }
      }
    }

    const overlaps = [];
    for (let i = 0; i < texts.length; i++) {
      const a = texts[i];
      for (let j = i + 1; j < texts.length; j++) {
        const b = texts[j];
        const ovW = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
        const ovH = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
        if (ovW > OV_TOL && ovH > OV_TOL) {
          overlaps.push({
            a: a.text,
            b: b.text,
            ovW: Math.round(ovW * 10) / 10,
            ovH: Math.round(ovH * 10) / 10,
            y: Math.round(Math.max(a.y, b.y)),
          });
        }
      }
    }

    out[name] = { textCount: texts.length, overlaps, colOverflows, cardOverflows };
  }
  const pre = document.createElement('pre');
  pre.id = 'audit';
  pre.textContent = JSON.stringify(out);
  document.body.appendChild(pre);
})();`;

    writeFileSync(
      htmlPath,
      `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:#000}.gb-item{position:relative;overflow:hidden}svg{display:block;width:100%;height:100%}</style></head><body>${blocks}<script>${script}</script></body></html>`,
      'utf8',
    );

    let stdout = '';
    try {
      const runDump = async () =>
        execFileAsync(
          chrome,
          [
            '--headless=new',
            '--disable-gpu',
            '--use-mock-keychain',
            '--password-store=basic',
            '--hide-scrollbars',
            '--no-first-run',
            '--disable-extensions',
            `--user-data-dir=${profileDir}`,
            '--force-device-scale-factor=1',
            '--dump-dom',
            pathToFileURL(htmlPath).href,
          ],
          { timeout: 60_000, maxBuffer: 32 * 1024 * 1024 },
        );
      try {
        ({ stdout } = await runDump());
      } catch (err) {
        if (typeof err?.stdout === 'string' && err.stdout.includes('<pre id="audit">')) {
          stdout = err.stdout;
        } else {
          ({ stdout } = await runDump());
        }
      }
    } finally {
      rmSync(profileDir, { recursive: true, force: true });
    }

    const match = stdout.match(/<pre id="audit">([\s\S]*?)<\/pre>/);
    if (!match) throw new Error(`auditSvgTexts: <pre id="audit"> not found in Chrome --dump-dom output`);
    const parsed = JSON.parse(unescapeHtmlEntities(match[1]));
    for (const [k, v] of Object.entries(parsed)) results.set(k, v);
  }
  return results;
}

function hasValidPng(filePath) {
  if (!existsSync(filePath)) return false;
  const buf = readFileSync(filePath);
  return buf.length > 64 && buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && buf.includes(Buffer.from('IEND'));
}

async function rasterize(chrome, items, workDir, concurrency = 4) {
  let idx = 0;
  const worker = async () => {
    const profileDir = mkdtempSync(join(tmpdir(), 'gb-chrome-shot-'));
    try {
      while (idx < items.length) {
        const it = items[idx++];
        const htmlPath = join(workDir, `${it.name}.html`);
        it.pngPath = join(workDir, `${it.name}.png`);
        writeFileSync(
          htmlPath,
          `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;overflow:hidden;background:#000}svg{display:block;width:${it.width}px;height:${it.height}px}</style></head><body>${it.svg}</body></html>`,
          'utf8',
        );
        const runShot = () =>
          execFileAsync(chrome, [
            '--headless=new',
            '--disable-gpu',
            '--use-mock-keychain',
            '--password-store=basic',
            '--hide-scrollbars',
            '--no-first-run',
            '--disable-extensions',
            `--user-data-dir=${profileDir}`,
            '--force-device-scale-factor=1',
            `--window-size=${it.width},${it.height}`,
            `--screenshot=${it.pngPath}`,
            pathToFileURL(htmlPath).href,
          ], { timeout: 30_000 });
        try {
          await runShot();
        } catch (err) {
          // Headless Chrome on macOS can hit teardown watchdog after writing a complete PNG.
          if (!hasValidPng(it.pngPath)) {
            await runShot();
            if (!hasValidPng(it.pngPath)) throw err;
          }
        }
      }
    } finally {
      rmSync(profileDir, { recursive: true, force: true });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
}

function parseRectSpec(raw) {
  if (!raw || raw === '0' || raw === 'off' || raw === 'none') return { w: 0, h: 0 };
  const m = String(raw).trim().match(/^(\d+)\s*[x×,]\s*(\d+)$/i);
  if (!m) throw new Error(`Invalid --max-rect value "${raw}" (expected WxH, e.g. 280x200, or 0)`);
  return { w: Number(m[1]), h: Number(m[2]) };
}

function parseArgs(argv) {
  const args = {
    slides: null,
    style: 'orbit',
    report: null,
    out: null,
    maxBand: null,
    maxBandExplicit: false,
    // R-10 + T3-14: Default 280x200 applies to compute_alchemy & rhythm_and_depth; cover/long/dev_profile/
    // model_journey/memorable_moments/empty use tighter per-slide editorial budgets unless --max-rect is explicit.
    maxRect: { w: 280, h: 200 },
    maxRectExplicit: false,
    locales: null,
    hideCost: false,
    withHideCost: false,
    long: false,
    textAudit: true,
    keepPng: false,
    requireChrome: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--slides') args.slides = argv[++i].split(',').map(s => s.trim()).filter(Boolean);
    else if (a === '--style') args.style = String(argv[++i] || 'orbit').trim().toLowerCase();
    else if (a === '--report') args.report = argv[++i];
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--max-band') { args.maxBand = Number(argv[++i]); args.maxBandExplicit = true; }
    else if (a === '--max-rect') { args.maxRect = parseRectSpec(argv[++i]); args.maxRectExplicit = true; }
    else if (a === '--locales') args.locales = argv[++i].split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    else if (a === '--hide-cost') args.hideCost = true;
    else if (a === '--with-hide-cost') args.withHideCost = true;
    else if (a === '--long') args.long = true;
    else if (a === '--no-text-audit') args.textAudit = false;
    else if (a === '--keep-png') args.keepPng = true;
    else if (a === '--require-chrome') args.requireChrome = true;
  }
  if (args.maxBand === null) {
    args.maxBand = args.long ? 140 : args.style === 'editorial' ? 96 : 112;
  }
  return args;
}

export function effectiveMaxBandForItem(it, args) {
  if (args.maxBandExplicit) return args.maxBand;
  if (args.long) return 140;
  return it.annualStyle === 'editorial' ? 96 : 112;
}

function matchesLocaleFilter(report, locales) {
  if (!locales || locales.length === 0) return true;
  const repLoc = String(report?.locale ?? '').toLowerCase();
  return locales.some(f => (f === 'zh' ? repLoc.startsWith('zh') : repLoc === f || repLoc.startsWith(`${f}-`)));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const chrome = findChrome();
  if (!chrome) {
    if (args.requireChrome || process.env.CI === 'true') {
      throw new Error('poster-void-audit: no Chrome/Chromium found (install Chrome, run `node tools/setup-test-browser.mjs`, or set GRAVITYBOX_CHROME).');
    }
    console.log('poster-void-audit: no Chrome/Chromium found (set GRAVITYBOX_CHROME); skipped.');
    return;
  }
  const distPoster = join(root, 'dist', 'insights-poster.js');
  if (!existsSync(distPoster)) throw new Error('dist/ missing — run `npm run build` first');
  const { ANNUAL_SLIDE_ORDER } = await import(pathToFileURL(join(root, 'dist', 'annual-report.js')).href);
  const { renderAnnualSlidePosterSvg, renderAnnualLongPosterSvg } = await import(pathToFileURL(distPoster).href);

  let reports;
  if (args.report) {
    const parsed = JSON.parse(readFileSync(args.report, 'utf8'));
    reports = parsed && typeof parsed === 'object' && 'slides' in parsed ? { report: parsed } : parsed;
  } else {
    const { buildPosterAuditFixtures } = await import(pathToFileURL(join(root, 'tools', 'poster-audit-fixtures.mjs')).href);
    reports = buildPosterAuditFixtures();
  }

  const filteredEntries = Object.entries(reports).filter(([, rep]) => matchesLocaleFilter(rep, args.locales));
  const costModes = args.withHideCost ? [false, true] : [args.hideCost];
  const slides = args.slides ?? ANNUAL_SLIDE_ORDER;
  const items = [];

  const styles = args.style === 'both' ? ['orbit', 'editorial'] : [args.style === 'editorial' ? 'editorial' : 'orbit'];

  for (const annualStyle of styles) {
    const stylePrefix = styles.length > 1 ? `${annualStyle}-` : '';
    for (const [label, report] of filteredEntries) {
      const safeLabel = label.replace(/[^a-z0-9_-]+/gi, '_');
      for (const hideEquivalentCost of costModes) {
        const costTag = hideEquivalentCost ? '-hidecost' : '';
        for (const theme of ['dark', 'light']) {
          if (args.long) {
            const poster = renderAnnualLongPosterSvg(report, { annualStyle, theme, nickname: 'Replay', hideEquivalentCost });
            items.push({
              name: `${stylePrefix}${safeLabel}-long-${theme}${costTag}`,
              label,
              annualStyle,
              slideId: 'long',
              hasData: report?.has_data !== false,
              theme,
              hideEquivalentCost,
              svg: poster.svg,
              width: poster.width,
              height: poster.height,
            });
          } else {
            for (const slideId of slides) {
              const poster = renderAnnualSlidePosterSvg(report, slideId, { annualStyle, theme, nickname: 'Replay', hideEquivalentCost });
              items.push({
                name: `${stylePrefix}${safeLabel}-${slideId}-${theme}${costTag}`,
                label,
                annualStyle,
                slideId,
                hasData: report?.has_data !== false,
                theme,
                hideEquivalentCost,
                svg: poster.svg,
                width: poster.width,
                height: poster.height,
              });
            }
          }
        }
      }
    }
  }

  if (items.length === 0) {
    console.log('poster-void-audit: 0 posters matched filter.');
    return;
  }

  const workDir = args.out ? resolve(args.out) : mkdtempSync(join(tmpdir(), 'gb-void-audit-'));
  mkdirSync(workDir, { recursive: true });
  await rasterize(chrome, items, workDir);
  const textAuditMap = args.textAudit
    ? await auditSvgTexts(chrome, items, workDir, args.long ? { colLeft: 60, colRight: 1020 } : {})
    : new Map();

  let failed = 0;
  let g1Fail = 0;
  let g2Fail = 0;
  let g3Fail = 0;
  const rows = [];

  const effectiveMaxRectForItem = (it) => {
    if (args.maxRectExplicit || args.maxRect.w === 0 || args.maxRect.h === 0) {
      return args.maxRect;
    }
    if (!it.hasData) return { w: 380, h: 460 };
    if (it.slideId === 'cover' || it.slideId === 'long') return { w: 380, h: 280 };
    if (it.slideId === 'dev_profile') return { w: 340, h: 380 };
    if (it.slideId === 'model_journey' || it.slideId === 'memorable_moments') return { w: 320, h: 275 };
    return args.maxRect;
  };

  for (const it of items) {
    const img = decodePng(readFileSync(it.pngPath));
    const bands = findEmptyBands(img);
    const worstBand = bands.reduce((m, b) => Math.max(m, b.h), 0);
    const totalBand = bands.reduce((s, b) => s + b.h, 0);
    const itemMaxRect = effectiveMaxRectForItem(it);
    const rectRes = findEmptyRects(img, { maxRectW: itemMaxRect.w, maxRectH: itemMaxRect.h });
    const txt = textAuditMap.get(it.name) ?? { textCount: 0, overlaps: [], colOverflows: [], cardOverflows: [] };

    const itemMaxBand = effectiveMaxBandForItem(it, args);
    const g1Ok = worstBand <= itemMaxBand;
    const g2Ok = itemMaxRect.w === 0 || itemMaxRect.h === 0 || !rectRes.worstViolation;
    const g3Issues = txt.overlaps.length + txt.colOverflows.length + txt.cardOverflows.length;
    const g3Ok = !args.textAudit || g3Issues === 0;
    const ok = g1Ok && g2Ok && g3Ok;
    if (!g1Ok) g1Fail++;
    if (!g2Ok) g2Fail++;
    if (!g3Ok) g3Fail++;
    if (!ok) failed++;

    rows.push({ ok, g1Ok, g2Ok, g3Ok, name: it.name, worstBand, totalBand, bands, rectRes, txt, g3Issues });
  }

  rows.sort((a, b) => (a.ok !== b.ok ? (a.ok ? 1 : -1) : b.worstBand - a.worstBand));
  for (const r of rows) {
    const flags = [!r.g1Ok ? 'G1' : '', !r.g2Ok ? 'G2' : '', !r.g3Ok ? 'G3' : ''].filter(Boolean).join(',') || 'OK';
    const bandDetail = r.bands.filter(b => b.h > 64).map(b => `${b.y}+${b.h}`).join(' ');
    const showRect = r.rectRes.worstViolation ?? r.rectRes.best2d;
    const rectStr = showRect ? `${showRect.x},${showRect.y}+${showRect.w}x${showRect.h}` : 'none';
    const txtStr = args.textAudit
      ? `ov=${r.txt.overlaps.length} col=${r.txt.colOverflows.length} card=${r.txt.cardOverflows.length}`
      : 'skip';
    console.log(
      `${r.ok ? 'PASS' : 'FAIL'} [${flags.padEnd(8)}] band=${String(r.worstBand).padStart(4)}px(tot=${String(r.totalBand).padStart(4)}) rect=${rectStr.padEnd(18)} txt(${txtStr})  ${r.name}${bandDetail ? `  [${bandDetail}]` : ''}`,
    );
    if (!r.g3Ok) {
      for (const o of r.txt.overlaps.slice(0, 3)) {
        console.log(`    G3-OVERLAP y=${o.y} (${o.ovW}x${o.ovH}): "${o.a}" <-> "${o.b}"`);
      }
      for (const c of r.txt.colOverflows.slice(0, 3)) {
        console.log(`    G3-COL     y=${c.y} x=[${c.x},${c.x2}]: "${c.text}"`);
      }
      for (const c of r.txt.cardOverflows.slice(0, 3)) {
        console.log(`    G3-CARD    box=${JSON.stringify(c.box)} rect=${JSON.stringify(c.rect)}: "${c.text}"`);
      }
    }
  }
  const rectSpecStr =
    args.maxRect.w > 0
      ? args.maxRectExplicit
        ? `${args.maxRect.w}x${args.maxRect.h}`
        : `${args.maxRect.w}x${args.maxRect.h}(per-slide)`
      : 'off';
  const bandSpecStr =
    args.maxBandExplicit || args.long || args.style !== 'both'
      ? `${args.maxBand}px`
      : '96px(editorial)/112px(orbit)';
  console.log(
    `\n${items.length - failed}/${items.length} PASS [style=${args.style}] (G1>${bandSpecStr} fail=${g1Fail}, G2>${rectSpecStr} fail=${g2Fail}, G3 fail=${g3Fail}) · PNG: ${workDir}`,
  );
  if (!args.out && !args.keepPng) rmSync(workDir, { recursive: true, force: true });
  if (failed > 0) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(err?.stack || String(err));
    process.exit(2);
  });
}
