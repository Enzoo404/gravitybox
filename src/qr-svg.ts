/**
 * 零外部依赖标准 QR Code (ISO/IEC 18004) Byte 模式编码器（纠错级别 M，Version 2–6）。
 * 用于在纯矢量 SVG 海报页脚绘制真实可扫码的 GravityBox 仓库二维码。
 */

interface QrVersionSpec {
  version: number;
  size: number;
  dataCodewords: number;
  ecCodewordsPerBlock: number;
  blocks: number;
  alignmentCenters: number[];
}

// ISO/IEC 18004 Level M (15% error correction) specs for Versions 2..6 (up to 106 bytes)
const QR_LEVEL_M_SPECS: readonly QrVersionSpec[] = [
  { version: 2, size: 25, dataCodewords: 28, ecCodewordsPerBlock: 16, blocks: 1, alignmentCenters: [6, 18] },
  { version: 3, size: 29, dataCodewords: 44, ecCodewordsPerBlock: 26, blocks: 1, alignmentCenters: [6, 22] },
  { version: 4, size: 33, dataCodewords: 64, ecCodewordsPerBlock: 18, blocks: 2, alignmentCenters: [6, 26] },
  { version: 5, size: 37, dataCodewords: 86, ecCodewordsPerBlock: 24, blocks: 2, alignmentCenters: [6, 30] },
  { version: 6, size: 41, dataCodewords: 108, ecCodewordsPerBlock: 16, blocks: 4, alignmentCenters: [6, 34] },
];

// GF(256) with primitive polynomial 0x11D
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j++) {
      next[j] = (next[j] ?? 0) ^ poly[j]!;
      next[j + 1] = (next[j + 1] ?? 0) ^ gfMul(poly[j]!, factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i]! ^ rem[0]!;
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] = (rem[j] ?? 0) ^ gfMul(gen[j + 1]!, factor);
      }
    }
  }
  return rem;
}

export function computeFormatBits(maskPattern: number): number {
  // Level M = 00 (binary) -> 5-bit data = (0b00 << 3) | maskPattern
  const data = (0b00 << 3) | (maskPattern & 0x7);
  let rem = data << 10;
  const poly = 0x537;
  for (let i = 14; i >= 10; i--) {
    if ((rem >> i) & 1) rem ^= poly << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

export interface QrMatrix {
  version: number;
  size: number;
  mask: number;
  modules: boolean[][];
}

export interface QrSvgRenderOptions {
  x: number;
  y: number;
  boxSize: number;
  fgColor?: string;
  bgColor?: string;
  accentColor?: string;
  radius?: number;
  quiet?: number;
  borderColor?: string;
  borderWidth?: number;
  isDarkSurface?: boolean;
  uid?: string;
  /** 'rounded' (default): refined rounded-dot card badge; 'square': legacy raw square matrix */
  style?: 'rounded' | 'square';
}

export function encodeQrMatrix(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  // Byte mode overhead: 4-bit mode (0100) + 8-bit length + 4-bit terminator = 2 bytes overhead
  const spec = QR_LEVEL_M_SPECS.find(s => bytes.length + 2 <= s.dataCodewords);
  if (!spec) {
    throw new Error(`QR payload too long (${bytes.length} bytes, max 106)`);
  }

  // Build bit buffer
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);

  const capacityBits = spec.dataCodewords * 8;
  const terminatorLen = Math.min(4, capacityBits - bits.length);
  pushBits(0, terminatorLen);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataBytes = new Uint8Array(spec.dataCodewords);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j]!;
    dataBytes[byteIdx++] = v;
  }
  const padBytes = [0xec, 0x11];
  let padToggle = 0;
  while (byteIdx < spec.dataCodewords) {
    dataBytes[byteIdx++] = padBytes[padToggle]! ;
    padToggle ^= 1;
  }

  // Split into equal blocks (for V2..V6 Level M, all blocks are equal length)
  const blockDataLen = Math.floor(spec.dataCodewords / spec.blocks);
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  for (let b = 0; b < spec.blocks; b++) {
    const slice = dataBytes.subarray(b * blockDataLen, (b + 1) * blockDataLen);
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeRemainder(slice, spec.ecCodewordsPerBlock));
  }

  // Interleave data then EC codewords
  const allCodewords: number[] = [];
  for (let i = 0; i < blockDataLen; i++) {
    for (let b = 0; b < spec.blocks; b++) allCodewords.push(dataBlocks[b]![i]!);
  }
  for (let i = 0; i < spec.ecCodewordsPerBlock; i++) {
    for (let b = 0; b < spec.blocks; b++) allCodewords.push(ecBlocks[b]![i]!);
  }

  const size = spec.size;
  const modules: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const isFunction: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));

  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    modules[r]![c] = dark;
    isFunction[r]![c] = true;
  };

  // Finder patterns + separators
  const drawFinder = (topR: number, leftC: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = topR + dr;
        const c = leftC + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark = inOuter && (
          dr === 0 || dr === 6 || dc === 0 || dc === 6 ||
          (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
        );
        setFunc(r, c, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const centers = spec.alignmentCenters;
  for (const cr of centers) {
    for (const cc of centers) {
      if ((cr === 6 && cc === 6) || (cr === 6 && cc === size - 7) || (cr === size - 7 && cc === 6)) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(cr + dr, cc + dc, dist !== 1);
        }
      }
    }
  }

  // Reserve format info areas + dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = size - 8; i < size; i++) {
    setFunc(8, i, false);
    setFunc(i, 8, false);
  }
  setFunc(size - 8, 8, true); // Dark module

  // Place data bits in upward/downward zigzag
  let bitIndex = 0;
  const totalBits = allCodewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const upward = ((right + 1) & 2) === 0;
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (isFunction[r]![c]) continue;
        let dark = false;
        if (bitIndex < totalBits) {
          const cw = allCodewords[bitIndex >> 3]!;
          dark = ((cw >> (7 - (bitIndex & 7))) & 1) === 1;
          bitIndex++;
        }
        modules[r]![c] = dark;
      }
    }
  }

  // Evaluate 8 mask patterns and select lowest penalty
  const maskPredicate = (mask: number, r: number, c: number): boolean => {
    switch (mask) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    }
  };

  // ISO/IEC 18004 §7.9 Figure 25: 15-bit format info (MSB = bit 14, LSB = bit 0)
  const applyFormat = (grid: boolean[][], mask: number) => {
    const bits15 = computeFormatBits(mask);
    // Copy 1 (around top-left finder): (8,0..5) = bits 14..9, (8,7)=8, (8,8)=7, (7,8)=6, (5..0,8) = bits 5..0
    for (let i = 0; i <= 5; i++) grid[8]![i] = ((bits15 >> (14 - i)) & 1) === 1;
    grid[8]![7] = ((bits15 >> 8) & 1) === 1;
    grid[8]![8] = ((bits15 >> 7) & 1) === 1;
    grid[7]![8] = ((bits15 >> 6) & 1) === 1;
    for (let i = 0; i <= 5; i++) grid[5 - i]![8] = ((bits15 >> (5 - i)) & 1) === 1;

    // Copy 2: bottom-left 7 vertical modules (size-1..size-7, 8) = bits 14..8, fixed dark module (size-8, 8),
    // and top-right 8 horizontal modules (8, size-8..size-1) = bits 7..0
    for (let i = 0; i < 7; i++) grid[size - 1 - i]![8] = ((bits15 >> (14 - i)) & 1) === 1;
    grid[size - 8]![8] = true;
    for (let i = 0; i < 8; i++) grid[8]![size - 8 + i] = ((bits15 >> (7 - i)) & 1) === 1;
  };

  const penaltyScore = (grid: boolean[][]): number => {
    let score = 0;
    // Rule 1: adjacent same-color runs >= 5
    for (let r = 0; r < size; r++) {
      let runLen = 1;
      for (let c = 1; c < size; c++) {
        if (grid[r]![c] === grid[r]![c - 1]) {
          runLen++;
        } else {
          if (runLen >= 5) score += 3 + (runLen - 5);
          runLen = 1;
        }
      }
      if (runLen >= 5) score += 3 + (runLen - 5);
    }
    for (let c = 0; c < size; c++) {
      let runLen = 1;
      for (let r = 1; r < size; r++) {
        if (grid[r]![c] === grid[r - 1]![c]) {
          runLen++;
        } else {
          if (runLen >= 5) score += 3 + (runLen - 5);
          runLen = 1;
        }
      }
      if (runLen >= 5) score += 3 + (runLen - 5);
    }
    // Rule 2: 2x2 blocks
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = grid[r]![c];
        if (v === grid[r]![c + 1] && v === grid[r + 1]![c] && v === grid[r + 1]![c + 1]) {
          score += 3;
        }
      }
    }
    // Rule 4: balance
    let darkCount = 0;
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (grid[r]![c]) darkCount++;
      }
    }
    const pct = (darkCount * 100) / (size * size);
    score += Math.floor(Math.abs(pct - 50) / 5) * 10;
    return score;
  };

  let bestGrid = modules;
  let bestMask = 0;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = modules.map((row, r) =>
      row.map((val, c) => (isFunction[r]![c] ? val : (maskPredicate(mask, r, c) ? !val : val)))
    );
    applyFormat(candidate, mask);
    const sc = penaltyScore(candidate);
    if (sc < bestScore) {
      bestScore = sc;
      bestMask = mask;
      bestGrid = candidate;
    }
  }

  return { version: spec.version, size, mask: bestMask, modules: bestGrid };
}

/**
 * 将 QR 矩阵渲染为紧凑的 SVG <g> 元素。
 * 默认采用「精致圆点卡片风」纯方柔边徽章（圆润点阵 + 品牌双色圆角定位眼 + 柔边白底托盘，严格符合 ISO/IEC 18004 可扫性）。
 */
export function renderQrSvgGroup(
  text: string,
  options: QrSvgRenderOptions,
): string {
  const qr = encodeQrMatrix(text);
  const quiet = typeof options.quiet === 'number' && Number.isFinite(options.quiet)
    ? Math.max(2, Math.min(8, Math.round(options.quiet)))
    : 3;
  const totalCells = qr.size + quiet * 2;
  const cell = options.boxSize / totalCells;
  const fg = options.fgColor ?? '#141923';
  const bg = options.bgColor ?? '#FFFFFF';
  const radius = options.radius ?? 14;
  const borderAttr = options.borderColor
    ? ` stroke="${options.borderColor}" stroke-width="${options.borderWidth ?? 1}"`
    : '';

  if (options.style === 'square') {
    const bleed = Math.min(0.06, cell * 0.03);
    const dParts: string[] = [];
    for (let r = 0; r < qr.size; r++) {
      let c = 0;
      while (c < qr.size) {
        if (!qr.modules[r]![c]) {
          c++;
          continue;
        }
        const startC = c;
        while (c < qr.size && qr.modules[r]![c]) c++;
        const rx = (options.x + (startC + quiet) * cell).toFixed(2);
        const ry = (options.y + (r + quiet) * cell).toFixed(2);
        const rw = ((c - startC) * cell + bleed).toFixed(2);
        const rh = (cell + bleed).toFixed(2);
        dParts.push(`M${rx} ${ry}h${rw}v${rh}h-${rw}z`);
      }
    }
    return [
      `<g aria-label="QR Code">`,
      `<rect x="${options.x}" y="${options.y}" width="${options.boxSize}" height="${options.boxSize}" rx="${radius}" fill="${bg}"${borderAttr} />`,
      `<path d="${dParts.join('')}" fill="${fg}" />`,
      `</g>`,
    ].join('');
  }

  // Refined Rounded-Dot Card Tray style (high-contrast ink + dual-tone rounded finder eyes)
  const isFinderZone = (r: number, c: number): boolean =>
    (r < 7 && c < 7) ||
    (r < 7 && c >= qr.size - 7) ||
    (r >= qr.size - 7 && c < 7);

  const eyeCoreColor = options.accentColor ?? '#2563EB';
  const finderOrigins: Array<[number, number]> = [
    [0, 0],
    [0, qr.size - 7],
    [qr.size - 7, 0],
  ];
  const finderParts = finderOrigins.map(([fr, fc]) => {
    const fx = options.x + (fc + quiet) * cell;
    const fy = options.y + (fr + quiet) * cell;
    const outerS = 7 * cell;
    const midS = 5 * cell;
    const innerS = 3 * cell;
    return [
      `<rect x="${fx.toFixed(2)}" y="${fy.toFixed(2)}" width="${outerS.toFixed(2)}" height="${outerS.toFixed(2)}" rx="${(cell * 1.85).toFixed(2)}" fill="${fg}" />`,
      `<rect x="${(fx + cell).toFixed(2)}" y="${(fy + cell).toFixed(2)}" width="${midS.toFixed(2)}" height="${midS.toFixed(2)}" rx="${(cell * 1.15).toFixed(2)}" fill="${bg}" />`,
      `<rect x="${(fx + 2 * cell).toFixed(2)}" y="${(fy + 2 * cell).toFixed(2)}" width="${innerS.toFixed(2)}" height="${innerS.toFixed(2)}" rx="${(cell * 0.85).toFixed(2)}" fill="${eyeCoreColor}" />`,
    ].join('');
  });

  // Render non-finder dark modules via compact rounded-rect SVG path (single <path> keeps SVG lightweight & crisp)
  const inset = cell * 0.08;
  const dotS = Math.max(0.4, cell - inset * 2);
  const dotR = Math.min(dotS / 2, cell * 0.36);
  const dotPathParts: string[] = [];
  for (let r = 0; r < qr.size; r++) {
    for (let c = 0; c < qr.size; c++) {
      if (!qr.modules[r]![c] || isFinderZone(r, c)) continue;
      const dx = options.x + (c + quiet) * cell + inset;
      const dy = options.y + (r + quiet) * cell + inset;
      const x1 = (dx + dotR).toFixed(2);
      const y0 = dy.toFixed(2);
      const hSeg = (dotS - 2 * dotR).toFixed(2);
      const rStr = dotR.toFixed(2);
      dotPathParts.push(
        `M${x1} ${y0}h${hSeg}a${rStr} ${rStr} 0 0 1 ${rStr} ${rStr}v${hSeg}a${rStr} ${rStr} 0 0 1 -${rStr} ${rStr}h-${hSeg}a${rStr} ${rStr} 0 0 1 -${rStr} -${rStr}v-${hSeg}a${rStr} ${rStr} 0 0 1 ${rStr} -${rStr}z`
      );
    }
  }

  const filterUid = options.uid ? `qr-tray-${options.uid}` : '';
  const filterDef = filterUid
    ? `<defs><filter id="${filterUid}" x="-18%" y="-18%" width="136%" height="136%"><feDropShadow dx="0" dy="5" stdDeviation="7" flood-color="${options.isDarkSurface ? '#000000' : '#0F172A'}" flood-opacity="${options.isDarkSurface ? '0.32' : '0.09'}" /></filter></defs>`
    : '';
  const filterAttr = filterUid ? ` filter="url(#${filterUid})"` : '';

  return [
    filterDef,
    `<g aria-label="QR Code"${filterAttr}>`,
    `<rect x="${options.x}" y="${options.y}" width="${options.boxSize}" height="${options.boxSize}" rx="${radius}" fill="${bg}"${borderAttr} />`,
    `<path d="${dotPathParts.join('')}" fill="${fg}" />`,
    finderParts.join(''),
    `</g>`,
  ].join('');
}
