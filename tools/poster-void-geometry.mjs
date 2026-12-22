import { inflateSync } from 'node:zlib';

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
  const y1 = Math.min(height, Math.round((opts.y1 ?? logicalH - 84) * scale));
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
  const ly1 = Math.min(logicalH, opts.y1 ?? logicalH - 84);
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
