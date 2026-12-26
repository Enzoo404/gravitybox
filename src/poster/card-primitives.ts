import {
  GRAVITY_ARCH_INNER_PATH,
  GRAVITY_ARCH_OUTER_PATH,
} from './types.js';
import {
  escapeXml,
  truncateVisual,
} from './text-layout.js';
import { GRAVITYBOX_APP_ICON_DATA_URI } from './brand-icon-data.js';

export interface CardPosterPalette {
  bgTop: string;
  bgBottom: string;
  surface: string;
  surfaceAlt: string;
  border: string;
  borderStrong: string;
  grid: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  accent: string;
  accentSoft: string;
  emerald: string;
  emeraldSoft: string;
  amber: string;
  amberSoft: string;
  violet: string;
  chipBg: string;
  qrBg: string;
  qrFg: string;
}

export interface CardExportSpec {
  heroValue: string;
  heroPill: string;
  heroTint: string;
  heroPillBg: string;
  modeTag?: string;
  legendItems: Array<{ label: string; color: string; hollow?: boolean }>;
  heatmapScale?: { tint: string; lowLabel: string; highLabel: string };
  fallbackLegendText?: string;
  chartSvg: string;
}

export interface CardVisualColors {
  blue: string;
  emerald: string;
  emeraldBar: string;
  indigo: string;
  teal: string;
  orange: string;
  purple: string;
  mutedGray: string;
  pillBg: (hex: string) => string;
}

export interface CardVisualLayout {
  x: number;
  y: number;
  w: number;
  h: number;
  p: CardPosterPalette;
  isDark: boolean;
  isEn: boolean;
  uid: string;
  colors: CardVisualColors;
}

export const SANS_FONT = "-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'PingFang SC', 'Segoe UI', 'Microsoft YaHei', sans-serif";
export const MONO_FONT = "'SF Mono', ui-monospace, 'Cascadia Mono', Menlo, Consolas, monospace";

export function createCardVisualColors(isDark: boolean): CardVisualColors {
  return {
    blue: isDark ? '#5AA9FF' : '#256FE0',
    emerald: isDark ? '#4CD495' : '#218C5B',
    emeraldBar: isDark ? 'rgba(76,212,149,0.76)' : 'rgba(33,140,91,0.74)',
    indigo: isDark ? '#8A94FF' : '#525EE0',
    teal: isDark ? '#4CC9C8' : '#16888A',
    orange: isDark ? '#F0A94B' : '#C07318',
    purple: isDark ? '#B983FF' : '#7C3AED',
    mutedGray: isDark ? 'rgba(156,163,175,0.55)' : 'rgba(100,116,139,0.48)',
    pillBg: (hex: string) => (isDark ? `${hex}26` : `${hex}18`),
  };
}

/**
 * 统一海报金额格式化（与 annual-report.ts 完全一致；compact 模式仅用于紧凑坐标轴）。
 */
export function formatPosterUsd(usd: number, compact = false): string {
  if (!Number.isFinite(usd) || usd === 0) return compact ? '$0' : '$0.00';
  const sign = usd < 0 ? '-' : '';
  const abs = Math.abs(usd);
  if (compact && abs >= 1000) {
    const k = abs / 1000;
    return Math.abs(k - Math.round(k)) < 0.05 ? `${sign}$${Math.round(k)}K` : `${sign}$${k.toFixed(1)}K`;
  }
  if (abs >= 1000) {
    return `${sign}$${Math.round(abs).toLocaleString('en-US')}`;
  }
  if (abs >= 100) {
    return `${sign}$${Math.round(abs)}`;
  }
  return `${sign}$${abs.toFixed(2)}`;
}

/**
 * Compute an Apple Health / Stocks style "nice" Y-axis ceiling that divides cleanly by `steps`.
 */
export function computeNiceAxisMax(rawMax: number, steps = 2): number {
  if (!Number.isFinite(rawMax) || rawMax <= 0) return steps;
  const padded = rawMax * 1.06;
  const stepRough = padded / steps;
  const mag = Math.pow(10, Math.floor(Math.log10(stepRough)));
  const norm = stepRough / mag;
  let niceNorm = 1;
  if (norm <= 1) niceNorm = 1;
  else if (norm <= 1.5) niceNorm = 1.5;
  else if (norm <= 2) niceNorm = 2;
  else if (norm <= 2.5) niceNorm = 2.5;
  else if (norm <= 3) niceNorm = 3;
  else if (norm <= 4) niceNorm = 4;
  else if (norm <= 5) niceNorm = 5;
  else if (norm <= 6) niceNorm = 6;
  else if (norm <= 7.5) niceNorm = 7.5;
  else if (norm <= 8) niceNorm = 8;
  else niceNorm = 10;
  return niceNorm * mag * steps;
}

export function buildGravityArchDefs(uid: string): string {
  return [
    `<linearGradient id="gb-arch-outer-${uid}" x1="0.10" y1="0.72" x2="0.88" y2="0.14">`,
    `<stop offset="0%" stop-color="#3588FD" />`,
    `<stop offset="28%" stop-color="#38BDF8" />`,
    `<stop offset="48%" stop-color="#4ECB71" />`,
    `<stop offset="66%" stop-color="#F59E0B" />`,
    `<stop offset="84%" stop-color="#FF5252" />`,
    `<stop offset="100%" stop-color="#7B61FF" />`,
    `</linearGradient>`,
    `<linearGradient id="gb-arch-inner-${uid}" x1="0.5" y1="0" x2="0.5" y2="1">`,
    `<stop offset="0%" stop-color="#8B72C8" />`,
    `<stop offset="42%" stop-color="#458EF5" />`,
    `<stop offset="100%" stop-color="#3B82F6" />`,
    `</linearGradient>`,
    `<linearGradient id="gb-squircle-bg-${uid}" x1="0" y1="0" x2="0" y2="1">`,
    `<stop offset="0%" stop-color="#FFFFFF" />`,
    `<stop offset="82%" stop-color="#FFFFFF" />`,
    `<stop offset="100%" stop-color="#F1F4F9" />`,
    `</linearGradient>`,
  ].join('');
}

/**
 * 渲染 GravityBox 官方双拱门矢量标志（彩色瓷白底托版 / 极简单色剪影版）。
 */
export function renderGravityArchMark(options: {
  x: number;
  y: number;
  size: number;
  variant: 'color' | 'mono';
  uid: string;
  monoColor?: string;
  monoOpacity?: number;
  isDarkSurface?: boolean;
}): string {
  const { x, y, size, variant, monoColor = '#FFFFFF', monoOpacity = 0.85 } = options;
  if (variant === 'mono') {
    const scale = size / 100;
    return [
      `<g transform="translate(${x.toFixed(1)}, ${y.toFixed(1)}) scale(${scale.toFixed(4)})" opacity="${monoOpacity}" aria-label="GravityBox Mark">`,
      `<path d="${GRAVITY_ARCH_OUTER_PATH}" fill="${monoColor}" />`,
      `<path d="${GRAVITY_ARCH_INNER_PATH}" fill="${monoColor}" opacity="0.82" />`,
      `</g>`,
    ].join('');
  }

  // Compensate subtle ~1.5% outer drop-shadow padding baked into the cropped official app icon so visual bounds match `size`.
  const bleed = size * 0.03;
  const imgX = x - bleed;
  const imgY = y - bleed;
  const imgSize = size + bleed * 2;
  return [
    `<g aria-label="GravityBox Icon">`,
    `<image x="${imgX.toFixed(1)}" y="${imgY.toFixed(1)}" width="${imgSize.toFixed(1)}" height="${imgSize.toFixed(1)}" href="${GRAVITYBOX_APP_ICON_DATA_URI}" preserveAspectRatio="xMidYMid meet" />`,
    `</g>`,
  ].join('');
}

export function buildSmoothCurvePath(
  pts: ReadonlyArray<{ px: number; py: number }>,
  minY: number,
  maxY: number,
): string {
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M${pts[0]!.px.toFixed(1)} ${pts[0]!.py.toFixed(1)}`;
  let d = `M${pts[0]!.px.toFixed(1)} ${pts[0]!.py.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)]!;
    const p1 = pts[i]!;
    const p2 = pts[i + 1]!;
    const p3 = pts[Math.min(pts.length - 1, i + 2)]!;
    const cp1x = p1.px + (p2.px - p0.px) / 6;
    const cp1y = Math.max(minY, Math.min(maxY, p1.py + (p2.py - p0.py) / 6));
    const cp2x = p2.px - (p3.px - p1.px) / 6;
    const cp2y = Math.max(minY, Math.min(maxY, p2.py - (p3.py - p1.py) / 6));
    d += ` C${cp1x.toFixed(1)} ${cp1y.toFixed(1)} ${cp2x.toFixed(1)} ${cp2y.toFixed(1)} ${p2.px.toFixed(1)} ${p2.py.toFixed(1)}`;
  }
  return d;
}

export function renderLineChartSvg(options: {
  x: number;
  y: number;
  w: number;
  h: number;
  p: CardPosterPalette;
  points: Array<{ label: string; value: number; rough?: boolean; secondaryLabel?: string }>;
  stroke: string;
  areaGradId: string;
  valueFormatter: (v: number) => string;
  referenceLine?: { value: number; label: string };
  targetZoneMin?: number;
  forcePercent?: boolean;
  minValOverride?: number;
}): string {
  const { x, y, w, h, p, points, stroke, areaGradId, valueFormatter, referenceLine, targetZoneMin, forcePercent, minValOverride } = options;
  const validPoints = points.filter(pt => Number.isFinite(pt.value));
  if (validPoints.length === 0) {
    return `<text x="${x + w / 2}" y="${y + h / 2}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="16" fill="${p.textMuted}">—</text>`;
  }

  const validRefLine = referenceLine && Number.isFinite(referenceLine.value) ? referenceLine : undefined;
  const validTargetZoneMin = targetZoneMin !== undefined && Number.isFinite(targetZoneMin) ? targetZoneMin : undefined;
  const padL = 66;
  const padR = 20;
  const padT = 18;
  const padB = 34;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const rawMax = Math.max(
    0.01,
    ...validPoints.map(pt => pt.value),
    validRefLine ? validRefLine.value : 0,
  );
  const minVal = minValOverride !== undefined && Number.isFinite(minValOverride) ? minValOverride : 0;
  const maxVal = forcePercent ? 100 : computeNiceAxisMax(rawMax, 2);
  const span = Math.max(0.01, maxVal - minVal);

  const zoneSvg = validTargetZoneMin !== undefined && validTargetZoneMin < maxVal
    ? (() => {
        const clampedMin = Math.max(minVal, validTargetZoneMin);
        const zy = y + padT + plotH * (1 - (clampedMin - minVal) / span);
        const zh = Math.max(0, zy - (y + padT));
        return `<rect x="${x + padL}" y="${y + padT}" width="${plotW}" height="${zh.toFixed(1)}" fill="${p.emerald}" fill-opacity="0.075" />`;
      })()
    : '';

  const coords = validPoints.map((pt, idx) => {
    const px = validPoints.length === 1 ? x + padL + plotW / 2 : x + padL + (idx / (validPoints.length - 1)) * plotW;
    const py = y + padT + plotH - (Math.max(0, Math.min(span, pt.value - minVal)) / span) * plotH;
    return { ...pt, px, py };
  });

  const gridLines: string[] = [];
  for (let i = 0; i <= 2; i++) {
    const gy = y + padT + (plotH * i) / 2;
    const gv = maxVal - (span * i) / 2;
    const isBase = i === 2;
    // Avoid overlapping a grey dashed gridline directly on top of the green reference line (e.g. 75% when min=50)
    const collidesRef = !isBase && validRefLine && Math.abs(gv - validRefLine.value) <= span * 0.04;
    if (!collidesRef) {
      gridLines.push(`<line x1="${x + padL}" y1="${gy.toFixed(1)}" x2="${x + padL + plotW}" y2="${gy.toFixed(1)}" stroke="${isBase ? p.borderStrong : p.grid}" stroke-width="${isBase ? 1.2 : 1}"${isBase ? '' : ' stroke-dasharray="4 5"'} />`);
    }
    gridLines.push(`<text x="${x + padL - 12}" y="${(gy + 4.5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${escapeXml(valueFormatter(gv))}</text>`);
  }

  const lineD = buildSmoothCurvePath(coords, y + padT, y + padT + plotH);
  const areaD = coords.length >= 2 && minVal <= 0
    ? `${lineD} L${coords[coords.length - 1]!.px.toFixed(1)} ${(y + padT + plotH).toFixed(1)} L${coords[0]!.px.toFixed(1)} ${(y + padT + plotH).toFixed(1)} Z`
    : '';

  const refSvg = validRefLine
    ? (() => {
        const clamped = Math.max(minVal, Math.min(maxVal, validRefLine.value));
        const ry = y + padT + plotH - ((clamped - minVal) / span) * plotH;
        return [
          `<line x1="${x + padL}" y1="${ry.toFixed(1)}" x2="${x + padL + plotW}" y2="${ry.toFixed(1)}" stroke="${p.emerald}" stroke-width="1.5" stroke-dasharray="6 5" opacity="0.86" />`,
          `<text x="${x + padL + plotW}" y="${(ry - 7).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" font-weight="600" fill="${p.emerald}">${escapeXml(validRefLine.label)}</text>`,
        ].join('');
      })()
    : '';

  const labelStep = Math.max(1, Math.ceil(coords.length / 6));
  const estLabelWidth = (s: string | undefined) => Math.max(24, String(s ?? '').length * 7.6);
  const lastCoord = coords[coords.length - 1];
  const lastW = lastCoord ? estLabelWidth(lastCoord.label) : 0;
  const lastLeftX = lastCoord
    ? Math.max(x + padL, Math.min(x + padL + plotW - lastW, lastCoord.px - lastW / 2))
    : x + padL + plotW;
  let prevRightX = -Infinity;
  const xLabelParts: string[] = [];
  coords.forEach((pt, i) => {
    const isFirst = i === 0;
    const isLast = i === coords.length - 1;
    if (!isFirst && !isLast && i % labelStep !== 0) return;
    const lw = estLabelWidth(pt.label);
    const lx = Math.max(x + padL, Math.min(x + padL + plotW - lw, pt.px - lw / 2));
    if (!isFirst && !isLast) {
      if (lx < prevRightX + 12 || lx + lw + 12 > lastLeftX) return;
    } else if (isLast && !isFirst && lx < prevRightX + 8) {
      return;
    }
    prevRightX = lx + lw;
    const anchor = isFirst ? 'start' : isLast ? 'end' : 'middle';
    const tx = isFirst ? x + padL : isLast ? x + padL + plotW : pt.px;
    xLabelParts.push(`<text x="${tx.toFixed(1)}" y="${(y + h - 8).toFixed(1)}" text-anchor="${anchor}" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${escapeXml(pt.label)}</text>`);
  });
  const xLabels = xLabelParts.join('');

  const dots = coords.length <= 24
    ? coords.map(pt => {
        const isDip = validTargetZoneMin !== undefined && pt.value < validTargetZoneMin;
        return pt.rough || isDip
          ? `<circle cx="${pt.px.toFixed(1)}" cy="${pt.py.toFixed(1)}" r="5" fill="${p.surface}" stroke="${p.amber}" stroke-width="2.2" />`
          : `<circle cx="${pt.px.toFixed(1)}" cy="${pt.py.toFixed(1)}" r="4.5" fill="${stroke}" stroke="${p.surface}" stroke-width="1.8" />`;
      }).join('')
    : '';

  return [
    zoneSvg,
    ...gridLines,
    refSvg,
    areaD ? `<path d="${areaD}" fill="url(#${areaGradId})" />` : '',
    coords.length >= 2 ? `<path d="${lineD}" fill="none" stroke="${stroke}" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round" />` : '',
    dots,
    xLabels,
  ].join('');
}

export function renderDonutBreakdownSvg(
  layout: CardVisualLayout,
  centerValue: string,
  centerLabel: string,
  items: Array<{ label: string; sharePct: number; rightText: string; color: string }>,
  showOtherSlice = false,
): string {
  if (items.length === 0) return '';
  const { x, y, w, h, p, colors } = layout;
  const leftW = Math.min(340, w * 0.36);
  const cx = x + leftW * 0.48;
  const cy = y + h * 0.50;
  const midR = Math.min(leftW * 0.36, h * 0.39);
  const strokeW = Math.max(18, Math.min(26, midR * 0.30));
  const sumPct = items.reduce((acc, it) => acc + Math.max(0, it.sharePct), 0);
  const denom = showOtherSlice ? Math.max(100, sumPct) : Math.max(0.001, sumPct);
  const visibleCount = items.filter(it => it.sharePct > 0.2).length + (showOtherSlice && sumPct < 99.4 ? 1 : 0);
  const gapDeg = visibleCount > 1 ? 2.0 : 0;
  const polar = (deg: number) => {
    const rad = ((deg - 90) * Math.PI) / 180;
    return { px: cx + Math.cos(rad) * midR, py: cy + Math.sin(rad) * midR };
  };
  const arcD = (sDeg: number, eDeg: number) => {
    const span = Math.max(0.5, Math.min(359.4, eDeg - sDeg));
    const p1 = polar(sDeg);
    const p2 = polar(sDeg + span);
    return `M ${p1.px.toFixed(1)} ${p1.py.toFixed(1)} A ${midR.toFixed(1)} ${midR.toFixed(1)} 0 ${span > 180 ? 1 : 0} 1 ${p2.px.toFixed(1)} ${p2.py.toFixed(1)}`;
  };

  const parts: string[] = [
    `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${midR.toFixed(1)}" fill="none" stroke="${p.grid}" stroke-width="${strokeW.toFixed(1)}" />`,
  ];
  let curDeg = 0;
  for (const it of items) {
    const rawDeg = (Math.max(0, it.sharePct) / denom) * 360;
    if (rawDeg <= 0.4) continue;
    const sDeg = curDeg + gapDeg / 2;
    const eDeg = sDeg + Math.max(0.8, rawDeg - gapDeg);
    curDeg += rawDeg;
    parts.push(`<path d="${arcD(sDeg, eDeg)}" fill="none" stroke="${it.color}" stroke-width="${strokeW.toFixed(1)}" stroke-linecap="butt" />`);
  }
  if (showOtherSlice && sumPct < 99.4) {
    const remDeg = ((100 - sumPct) / denom) * 360;
    if (remDeg > 1.2) {
      parts.push(`<path d="${arcD(curDeg + gapDeg / 2, curDeg + remDeg - gapDeg / 2)}" fill="none" stroke="${colors.mutedGray}" stroke-width="${strokeW.toFixed(1)}" stroke-opacity="0.45" stroke-linecap="butt" />`);
    }
  }
  parts.push(`<text x="${cx.toFixed(1)}" y="${(cy - 3).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="${centerValue.length > 7 ? 20 : 25}" font-weight="700" fill="${p.textPrimary}">${escapeXml(centerValue)}</text>`);
  parts.push(`<text x="${cx.toFixed(1)}" y="${(cy + 20).toFixed(1)}" text-anchor="middle" font-family="${SANS_FONT}" font-size="13" font-weight="500" fill="${p.textSecondary}">${escapeXml(centerLabel)}</text>`);

  const rightX = x + leftW + 24;
  const rightW = w - leftW - 28;
  const rowH = Math.min(50, Math.floor((h - 8) / Math.max(1, items.length)));
  const startY = y + Math.max(4, Math.floor((h - rowH * items.length) / 2));
  items.forEach((it, idx) => {
    const ry = startY + idx * rowH;
    const midY = ry + rowH / 2;
    if (idx > 0) {
      parts.push(`<line x1="${rightX}" y1="${ry}" x2="${rightX + rightW}" y2="${ry}" stroke="${p.grid}" stroke-width="1" stroke-opacity="0.65" />`);
    }
    parts.push(`<circle cx="${rightX + 5}" cy="${midY.toFixed(1)}" r="4.8" fill="${it.color}" />`);
    parts.push(`<text x="${rightX + 18}" y="${(midY + 5).toFixed(1)}" font-family="${SANS_FONT}" font-size="15.5" font-weight="600" fill="${p.textPrimary}">${escapeXml(truncateVisual(it.label, 28))}</text>`);
    parts.push(`<text x="${rightX + rightW}" y="${(midY + 5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="14.5" font-weight="600" fill="${p.textSecondary}">${escapeXml(it.rightText)}</text>`);
  });
  return parts.join('');
}

export function renderHandoffFlowSvg(
  layout: CardVisualLayout,
  items: Array<{ fromName: string; toName: string; fromColor: string; toColor: string; count: number; sharePct: number }>,
): string {
  if (items.length === 0) return '';
  const { x, y, w, h, p, uid } = layout;
  const padX = 8;
  const usableW = w - padX * 2;
  const maxCount = Math.max(1, ...items.map(it => it.count));
  const rowH = Math.min(58, Math.floor((h - 8) / items.length));
  const startY = y + Math.max(4, Math.floor((h - rowH * items.length) / 2));
  const statW = 104;
  const nodeW = Math.min(280, Math.floor((usableW - statW - 44) * 0.36));
  const flowW = Math.max(80, usableW - nodeW * 2 - statW - 36);
  const pillH = 34;
  const parts: string[] = [];

  items.forEach((it, idx) => {
    const midY = startY + idx * rowH + rowH / 2;
    const leftX = x + padX;
    const flowX = leftX + nodeW + 12;
    const flowEndX = flowX + flowW;
    const rightX = flowEndX + 12;
    const gradId = `gb-flow-${uid}-${idx}`;

    parts.push(`<defs><linearGradient id="${gradId}" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="${it.fromColor}" stop-opacity="0.78" /><stop offset="100%" stop-color="${it.toColor}" stop-opacity="0.96" /></linearGradient></defs>`);
    parts.push(`<rect x="${leftX}" y="${(midY - pillH / 2).toFixed(1)}" width="${nodeW}" height="${pillH}" rx="10" fill="${p.surfaceAlt}" stroke="${p.border}" stroke-width="1" />`);
    parts.push(`<circle cx="${leftX + 14}" cy="${midY.toFixed(1)}" r="4.5" fill="${it.fromColor}" />`);
    parts.push(`<text x="${leftX + 26}" y="${(midY + 5).toFixed(1)}" font-family="${SANS_FONT}" font-size="14" font-weight="600" fill="${p.textPrimary}">${escapeXml(truncateVisual(it.fromName, 20))}</text>`);

    const trackW = flowW - 12;
    const fillW = Math.max(18, trackW * Math.max(0.16, it.count / maxCount));
    parts.push(`<rect x="${flowX}" y="${(midY - 3.5).toFixed(1)}" width="${trackW}" height="7" rx="3.5" fill="${p.grid}" />`);
    parts.push(`<rect x="${flowX}" y="${(midY - 4).toFixed(1)}" width="${fillW.toFixed(1)}" height="8" rx="4" fill="url(#${gradId})" />`);
    parts.push(`<path d="M${(flowEndX - 9).toFixed(1)} ${(midY - 5.5).toFixed(1)} L${flowEndX.toFixed(1)} ${midY.toFixed(1)} L${(flowEndX - 9).toFixed(1)} ${(midY + 5.5).toFixed(1)} Z" fill="${it.toColor}" />`);

    parts.push(`<rect x="${rightX}" y="${(midY - pillH / 2).toFixed(1)}" width="${nodeW}" height="${pillH}" rx="10" fill="${p.surfaceAlt}" stroke="${p.border}" stroke-width="1" />`);
    parts.push(`<circle cx="${rightX + 14}" cy="${midY.toFixed(1)}" r="4.5" fill="${it.toColor}" />`);
    parts.push(`<text x="${rightX + 26}" y="${(midY + 5).toFixed(1)}" font-family="${SANS_FONT}" font-size="14" font-weight="600" fill="${p.textPrimary}">${escapeXml(truncateVisual(it.toName, 20))}</text>`);

    const rightEdge = x + w - padX;
    parts.push(`<text x="${rightEdge}" y="${(it.sharePct > 0.5 ? midY - 1 : midY + 5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="15.5" font-weight="700" fill="${p.textPrimary}">${it.count}×</text>`);
    if (it.sharePct > 0.5) {
      parts.push(`<text x="${rightEdge}" y="${(midY + 16).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${Math.round(it.sharePct)}%</text>`);
    }
  });
  return parts.join('');
}

export function renderHorizontalRows(
  layout: CardVisualLayout,
  items: Array<{ label: string; sharePct: number; rightText: string; color: string }>,
  verticalRefPct?: { value: number; label: string },
  footerRail?: { leftLabel: string; rightLabel: string; leftPct: number; leftColor: string; rightColor: string },
): string {
  if (items.length === 0) return '';
  const { x, y, w, h, p, colors } = layout;
  const padX = 8;
  const barW = w - padX * 2;
  const topReserve = verticalRefPct ? 22 : 4;
  const footerReserve = footerRail ? 52 : 6;
  const rowH = Math.min(52, Math.floor((h - topReserve - footerReserve) / Math.max(1, items.length)));
  const parts: string[] = [];

  items.forEach((item, idx) => {
    const ry = y + topReserve + idx * rowH;
    parts.push(`<circle cx="${x + padX + 5}" cy="${ry + 12}" r="4.5" fill="${item.color}" />`);
    parts.push(`<text x="${x + padX + 18}" y="${ry + 17}" font-family="${SANS_FONT}" font-size="15.5" font-weight="600" fill="${p.textPrimary}">${escapeXml(truncateVisual(item.label, 38))}</text>`);
    parts.push(`<text x="${x + padX + barW}" y="${ry + 17}" text-anchor="end" font-family="${MONO_FONT}" font-size="14" font-weight="600" fill="${p.textSecondary}">${escapeXml(item.rightText)}</text>`);
    const trackY = ry + 26;
    const fillW = item.sharePct > 0 ? Math.max(6, barW * (Math.max(0, Math.min(100, item.sharePct)) / 100)) : 0;
    parts.push(`<rect x="${x + padX}" y="${trackY}" width="${barW}" height="9" rx="4.5" fill="${p.grid}" />`);
    if (fillW > 0) {
      parts.push(`<rect x="${x + padX}" y="${trackY}" width="${fillW.toFixed(1)}" height="9" rx="4.5" fill="${item.color}" />`);
    }
  });

  if (verticalRefPct && verticalRefPct.value > 0 && verticalRefPct.value < 100) {
    const rx = x + padX + barW * (verticalRefPct.value / 100);
    const bottomY = y + topReserve + items.length * rowH - 8;
    parts.push(`<line x1="${rx.toFixed(1)}" y1="${y + 18}" x2="${rx.toFixed(1)}" y2="${bottomY}" stroke="${colors.emerald}" stroke-width="1.4" stroke-dasharray="4 4" stroke-opacity="0.80" />`);
    parts.push(`<text x="${Math.min(x + padX + barW - 4, Math.max(x + padX + 4, rx)).toFixed(1)}" y="${y + 13}" text-anchor="middle" font-family="${MONO_FONT}" font-size="12.5" font-weight="600" fill="${colors.emerald}">${escapeXml(verticalRefPct.label)}</text>`);
  }

  if (footerRail) {
    const fy = y + h - 40;
    const lw = barW * (Math.max(0, Math.min(100, footerRail.leftPct)) / 100);
    parts.push(`<text x="${x + padX}" y="${fy + 12}" font-family="${MONO_FONT}" font-size="13" font-weight="600" fill="${p.textSecondary}">${escapeXml(footerRail.leftLabel)}</text>`);
    parts.push(`<text x="${x + padX + barW}" y="${fy + 12}" text-anchor="end" font-family="${MONO_FONT}" font-size="13" font-weight="600" fill="${footerRail.rightColor}">${escapeXml(footerRail.rightLabel)}</text>`);
    parts.push(`<rect x="${x + padX}" y="${fy + 22}" width="${barW}" height="9.5" rx="4.75" fill="${footerRail.rightColor}" fill-opacity="0.24" />`);
    if (lw > 0) {
      parts.push(`<rect x="${x + padX}" y="${fy + 22}" width="${lw.toFixed(1)}" height="9.5" rx="4.75" fill="${footerRail.leftColor}" />`);
    }
  }
  return parts.join('');
}
