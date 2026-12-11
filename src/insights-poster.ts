import { renderQrSvgGroup } from './qr-svg.js';
import {
  formatTaskDurationCompact,
  type CacheHitCardData,
  type CodingRhythmCardData,
  type ComputeValueCardData,
  type DevProfileCardData,
  type InsightCardId,
  type InsightsReport,
  type ModelMixCardData,
  type QuotaValueCardData,
  type SessionDepthCardData,
  type TokenVelocityCardData,
} from './usage-insights.js';
import {
  GRAVITYBOX_REPO_SHORT,
  GRAVITYBOX_REPO_URL,
  GRAVITY_ARCH_INNER_PATH,
  GRAVITY_ARCH_OUTER_PATH,
  type PosterRenderOptions,
  type PosterRenderResult,
} from './poster/types.js';
import {
  escapeXml,
  estimateTextWidthPx,
  formatCompactTokens,
  pt,
  sanitizePosterNickname,
  sanitizePosterPublicLabel,
  sanitizePosterPublicModelLabel,
  truncateVisual,
} from './poster/text-layout.js';

export {
  GRAVITYBOX_REPO_SHORT,
  GRAVITYBOX_REPO_URL,
  type PosterAspect,
  type PosterKind,
  type PosterRenderOptions,
  type PosterRenderResult,
  type PosterTheme,
} from './poster/types.js';
export {
  escapeXml,
  sanitizePosterNickname,
} from './poster/text-layout.js';
export {
  renderAnnualLongPosterSvg,
  renderAnnualPdfPageSvgs,
  renderAnnualSlidePosterSvg,
  renderAnnualSummaryPosterSvg,
} from './poster/annual-render.js';

interface Palette {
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

const SANS_FONT = "-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'PingFang SC', 'Segoe UI', 'Microsoft YaHei', sans-serif";
const MONO_FONT = "'SF Mono', ui-monospace, 'Cascadia Mono', Menlo, Consolas, monospace";


/**
 * 统一海报金额格式化（与 annual-report.ts 完全一致；compact 模式仅用于紧凑坐标轴）。
 */
function formatPosterUsd(usd: number, compact = false): string {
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
function computeNiceAxisMax(rawMax: number, steps = 2): number {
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

// ============================================================================
// GravityBox Brand Visual Signature System (Dual-Arch Mark, Textures, Colophon)
// ============================================================================

function buildGravityArchDefs(uid: string): string {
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
function renderGravityArchMark(options: {
  x: number;
  y: number;
  size: number;
  variant: 'color' | 'mono';
  uid: string;
  monoColor?: string;
  monoOpacity?: number;
  isDarkSurface?: boolean;
}): string {
  const { x, y, size, variant, uid, monoColor = '#FFFFFF', monoOpacity = 0.85, isDarkSurface = true } = options;
  if (variant === 'mono') {
    const scale = size / 100;
    return [
      `<g transform="translate(${x.toFixed(1)}, ${y.toFixed(1)}) scale(${scale.toFixed(4)})" opacity="${monoOpacity}" aria-label="GravityBox Mark">`,
      `<path d="${GRAVITY_ARCH_OUTER_PATH}" fill="${monoColor}" />`,
      `<path d="${GRAVITY_ARCH_INNER_PATH}" fill="${monoColor}" opacity="0.82" />`,
      `</g>`,
    ].join('');
  }

  const r = Math.round(size * 0.24);
  const inset = size * 0.10;
  const innerSize = size - inset * 2;
  const scale = innerSize / 100;
  const strokeCol = isDarkSurface ? 'rgba(255,255,255,0.28)' : 'rgba(15,23,42,0.12)';
  return [
    `<g aria-label="GravityBox Icon">`,
    `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${size}" height="${size}" rx="${r}" fill="url(#gb-squircle-bg-${uid})" stroke="${strokeCol}" stroke-width="1.2" />`,
    `<g transform="translate(${(x + inset).toFixed(1)}, ${(y + inset).toFixed(1)}) scale(${scale.toFixed(4)})">`,
    `<path d="${GRAVITY_ARCH_OUTER_PATH}" fill="url(#gb-arch-outer-${uid})" />`,
    `<path d="${GRAVITY_ARCH_INNER_PATH}" fill="url(#gb-arch-inner-${uid})" />`,
    `</g>`,
    `</g>`,
  ].join('');
}

// ============================================================================
// Card-specific high-craft SVG charts (Single Insight Card Export 1200 x 760)
// ============================================================================

function renderLineChartSvg(options: {
  x: number;
  y: number;
  w: number;
  h: number;
  p: Palette;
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
  if (points.length === 0) {
    return `<text x="${x + w / 2}" y="${y + h / 2}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="16" fill="${p.textMuted}">—</text>`;
  }

  const padL = 66;
  const padR = 20;
  const padT = 18;
  const padB = 34;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const rawMax = Math.max(
    0.01,
    ...points.map(pt => pt.value),
    referenceLine ? referenceLine.value : 0,
  );
  const minVal = minValOverride ?? 0;
  const maxVal = forcePercent ? 100 : computeNiceAxisMax(rawMax, 2);
  const span = Math.max(0.01, maxVal - minVal);

  const zoneSvg = targetZoneMin !== undefined && targetZoneMin < maxVal
    ? (() => {
        const clampedMin = Math.max(minVal, targetZoneMin);
        const zy = y + padT + plotH * (1 - (clampedMin - minVal) / span);
        const zh = Math.max(0, zy - (y + padT));
        return `<rect x="${x + padL}" y="${y + padT}" width="${plotW}" height="${zh.toFixed(1)}" fill="${p.emerald}" fill-opacity="0.075" />`;
      })()
    : '';

  const coords = points.map((pt, idx) => {
    const px = points.length === 1 ? x + padL + plotW / 2 : x + padL + (idx / (points.length - 1)) * plotW;
    const py = y + padT + plotH - (Math.max(0, Math.min(span, pt.value - minVal)) / span) * plotH;
    return { ...pt, px, py };
  });

  const gridLines: string[] = [];
  for (let i = 0; i <= 2; i++) {
    const gy = y + padT + (plotH * i) / 2;
    const gv = maxVal - (span * i) / 2;
    const isBase = i === 2;
    // Avoid overlapping a grey dashed gridline directly on top of the green reference line (e.g. 75% when min=50)
    const collidesRef = !isBase && referenceLine && Math.abs(gv - referenceLine.value) <= span * 0.04;
    if (!collidesRef) {
      gridLines.push(`<line x1="${x + padL}" y1="${gy.toFixed(1)}" x2="${x + padL + plotW}" y2="${gy.toFixed(1)}" stroke="${isBase ? p.borderStrong : p.grid}" stroke-width="${isBase ? 1.2 : 1}"${isBase ? '' : ' stroke-dasharray="4 5"'} />`);
    }
    gridLines.push(`<text x="${x + padL - 12}" y="${(gy + 4.5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${escapeXml(valueFormatter(gv))}</text>`);
  }

  const smoothCurvePath = (pts: Array<{ px: number; py: number }>): string => {
    if (pts.length === 0) return '';
    if (pts.length === 1) return `M${pts[0]!.px.toFixed(1)} ${pts[0]!.py.toFixed(1)}`;
    let d = `M${pts[0]!.px.toFixed(1)} ${pts[0]!.py.toFixed(1)}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[Math.max(0, i - 1)]!;
      const p1 = pts[i]!;
      const p2 = pts[i + 1]!;
      const p3 = pts[Math.min(pts.length - 1, i + 2)]!;
      const cp1x = p1.px + (p2.px - p0.px) / 6;
      const cp1y = Math.max(y + padT, Math.min(y + padT + plotH, p1.py + (p2.py - p0.py) / 6));
      const cp2x = p2.px - (p3.px - p1.px) / 6;
      const cp2y = Math.max(y + padT, Math.min(y + padT + plotH, p2.py - (p3.py - p1.py) / 6));
      d += ` C${cp1x.toFixed(1)} ${cp1y.toFixed(1)} ${cp2x.toFixed(1)} ${cp2y.toFixed(1)} ${p2.px.toFixed(1)} ${p2.py.toFixed(1)}`;
    }
    return d;
  };
  const lineD = smoothCurvePath(coords);
  const areaD = coords.length >= 2 && minVal <= 0
    ? `${lineD} L${coords[coords.length - 1]!.px.toFixed(1)} ${(y + padT + plotH).toFixed(1)} L${coords[0]!.px.toFixed(1)} ${(y + padT + plotH).toFixed(1)} Z`
    : '';

  const refSvg = referenceLine
    ? (() => {
        const clamped = Math.max(minVal, Math.min(maxVal, referenceLine.value));
        const ry = y + padT + plotH - ((clamped - minVal) / span) * plotH;
        return [
          `<line x1="${x + padL}" y1="${ry.toFixed(1)}" x2="${x + padL + plotW}" y2="${ry.toFixed(1)}" stroke="${p.emerald}" stroke-width="1.5" stroke-dasharray="6 5" opacity="0.86" />`,
          `<text x="${x + padL + plotW}" y="${(ry - 7).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" font-weight="600" fill="${p.emerald}">${escapeXml(referenceLine.label)}</text>`,
        ].join('');
      })()
    : '';

  const labelStep = Math.max(1, Math.ceil(coords.length / 6));
  const xLabels = coords
    .filter((_, i) => i === 0 || i === coords.length - 1 || i % labelStep === 0)
    .map(pt => `<text x="${pt.px.toFixed(1)}" y="${(y + h - 8).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${escapeXml(pt.label)}</text>`)
    .join('');

  const dots = coords.length <= 24
    ? coords.map(pt => {
        const isDip = targetZoneMin !== undefined && pt.value < targetZoneMin;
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

interface CardExportSpec {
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

function buildMinimalistCardVisual(
  cardId: InsightCardId,
  report: InsightsReport,
  subMode: number,
  x: number,
  y: number,
  w: number,
  h: number,
  p: Palette,
  isDark: boolean,
  uid: string,
): CardExportSpec {
  const isEn = report.meta.locale === 'en';
  const card = report.cards[cardId];
  const blue = isDark ? '#5AA9FF' : '#256FE0';
  const emerald = isDark ? '#4CD495' : '#218C5B';
  const emeraldBar = isDark ? 'rgba(76,212,149,0.76)' : 'rgba(33,140,91,0.74)';
  const indigo = isDark ? '#8A94FF' : '#525EE0';
  const teal = isDark ? '#4CC9C8' : '#16888A';
  const orange = isDark ? '#F0A94B' : '#C07318';
  const purple = isDark ? '#B983FF' : '#7C3AED';
  const mutedGray = isDark ? 'rgba(156,163,175,0.55)' : 'rgba(100,116,139,0.48)';
  const pillBg = (hex: string) => isDark ? `${hex}26` : `${hex}18`;

  const renderDonutBreakdownSvg = (
    centerValue: string,
    centerLabel: string,
    items: Array<{ label: string; sharePct: number; rightText: string; color: string }>,
    showOtherSlice = false,
  ): string => {
    if (items.length === 0) return '';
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
        parts.push(`<path d="${arcD(curDeg + gapDeg / 2, curDeg + remDeg - gapDeg / 2)}" fill="none" stroke="${mutedGray}" stroke-width="${strokeW.toFixed(1)}" stroke-opacity="0.45" stroke-linecap="butt" />`);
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
  };

  const renderHandoffFlowSvg = (
    items: Array<{ fromName: string; toName: string; fromColor: string; toColor: string; count: number; sharePct: number }>,
  ): string => {
    if (items.length === 0) return '';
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
  };

  const renderHorizontalRows = (
    items: Array<{ label: string; sharePct: number; rightText: string; color: string }>,
    verticalRefPct?: { value: number; label: string },
    footerRail?: { leftLabel: string; rightLabel: string; leftPct: number; leftColor: string; rightColor: string },
  ): string => {
    if (items.length === 0) return '';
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
      parts.push(`<line x1="${rx.toFixed(1)}" y1="${y + 18}" x2="${rx.toFixed(1)}" y2="${bottomY}" stroke="${emerald}" stroke-width="1.4" stroke-dasharray="4 4" stroke-opacity="0.80" />`);
      parts.push(`<text x="${Math.min(x + padX + barW - 4, Math.max(x + padX + 4, rx)).toFixed(1)}" y="${y + 13}" text-anchor="middle" font-family="${MONO_FONT}" font-size="12.5" font-weight="600" fill="${emerald}">${escapeXml(verticalRefPct.label)}</text>`);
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
  };

  if (cardId === 'compute_value') {
    const data: ComputeValueCardData = report.cards.compute_value.data;
    const pricingCoverage = (data as { pricing_coverage?: string }).pricing_coverage;
    if (pricingCoverage === 'unpriced' || pricingCoverage === 'empty') {
      const cx = x + w / 2;
      const cy = y + h / 2;
      const msgTitle = pricingCoverage === 'unpriced'
        ? (isEn ? 'Unpriced Model(s) — Token Volume Only' : '当前模型未配置定价 · 仅统计 Token 吞吐')
        : (isEn ? 'No Compute Cost Records Yet' : '暂无算力消费记录');
      const msgSub = pricingCoverage === 'unpriced'
        ? (isEn ? 'GravityBox never fabricates $0.00 cost when model pricing is unavailable.' : '本地账本绝不伪造 $0.00 账单，待定价表同步后自动重算。')
        : (isEn ? 'Start coding in Antigravity to populate local compute telemetry.' : '开始使用 Antigravity 后将自动在本地记录等效算力消费。');
      return {
        heroValue: card.headline_value || (isEn ? 'Unpriced' : '未计价'),
        heroPill: card.badge || card.headline_unit || '',
        heroTint: orange,
        heroPillBg: pillBg(orange),
        modeTag: isEn ? 'Unpriced' : '未计价',
        legendItems: [],
        fallbackLegendText: isEn ? 'Honest pricing guard · Zero synthetic cost' : '诚实计价保护 · 绝不伪造 $0.00 费用',
        chartSvg: [
          `<rect x="${x + 12}" y="${y + 18}" width="${w - 24}" height="${h - 36}" rx="18" fill="${p.surfaceAlt}" stroke="${p.border}" stroke-dasharray="6 6" />`,
          `<text x="${cx}" y="${cy - 14}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="19" font-weight="700" fill="${p.textPrimary}">${escapeXml(msgTitle)}</text>`,
          `<text x="${cx}" y="${cy + 20}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="14.5" fill="${p.textSecondary}">${escapeXml(msgSub)}</text>`,
        ].join(''),
      };
    }

    const buckets = data.buckets.slice(-18);
    const computeSlicedNote = data.buckets.length > 18 ? (isEn ? ' · Last 18' : ' · 近 18 期') : '';
    const isPartialPricing = pricingCoverage === 'partial';
    const pricedTokenPct = typeof data.priced_token_pct === 'number' && Number.isFinite(data.priced_token_pct)
      ? Math.round(data.priced_token_pct)
      : 0;
    const partialTag = isPartialPricing
      ? (isEn ? `${pricedTokenPct}% priced` : `已计价 ${pricedTokenPct}%`)
      : '';
    const savePct = data.cache_save_pct;
    if (subMode === 2 && data.cost_breakdown?.has_breakdown) {
      const cb = data.cost_breakdown;
      const rows = [
        { label: isEn ? 'Output' : '模型输出', usd: Math.max(0, cb.output_usd), color: indigo },
        { label: isEn ? 'Uncached Input' : '新增输入', usd: Math.max(0, cb.input_usd), color: blue },
        { label: isEn ? 'Cache Write' : '缓存写入', usd: Math.max(0, cb.cache_write_usd), color: orange },
        { label: isEn ? 'Cached Read' : '缓存命中', usd: Math.max(0, cb.cache_read_usd), color: teal },
      ];
      const totalUsd = Math.max(0.0001, rows.reduce((acc, r) => acc + r.usd, 0));
      const basePill = card.headline_unit || '';
      return {
        heroValue: card.headline_value || '—',
        heroPill: partialTag ? (basePill ? `${basePill} · ${partialTag}` : partialTag) : basePill,
        heroTint: emerald,
        heroPillBg: pillBg(emerald),
        modeTag: isEn ? 'Cost Anatomy' : '成本解剖',
        legendItems: [],
        fallbackLegendText: isPartialPricing
          ? (isEn ? `Priced portion only (${pricedTokenPct}% token coverage)` : `仅统计已计价部分（覆盖 ${pricedTokenPct}% Token）`)
          : (isEn ? 'Net spend composition across output, input & prompt cache' : '按净等效花费构成拆解 · 环形呈现四项占比'),
        chartSvg: renderDonutBreakdownSvg(
          formatPosterUsd(totalUsd),
          isEn ? 'Net Spend' : '净花费',
          rows.map(r => {
            const pct = (r.usd / totalUsd) * 100;
            return {
              label: r.label,
              sharePct: pct,
              rightText: `${formatPosterUsd(r.usd)} · ${pct.toFixed(1)}%`,
              color: r.color,
            };
          }),
          false,
        ),
      };
    }

    if (subMode === 1) {
      const pts = buckets
        .filter(b => b.pricing_status !== 'unpriced' && b.pricing_status !== 'empty' && b.save_pct !== null)
        .map(b => {
          const gross = b.gross_usd ?? Math.max(0, b.usd + b.cache_saved_usd);
          const pct = typeof b.save_pct === 'number' ? b.save_pct : (gross > 0 ? (b.cache_saved_usd / gross) * 100 : 0);
          return { label: b.label, value: pct };
        });
      const minPct = pts.length > 0 ? Math.min(0, ...pts.map(pt => pt.value)) : 0;
      const minValOverride = minPct < 0 ? Math.floor(minPct / 20) * 20 : 0;
      const hasSavePct = data.pricing_coverage !== 'unpriced' && data.pricing_coverage !== 'empty' && pts.length > 0;
      const basePill = card.headline_unit || '';
      return {
        heroValue: hasSavePct ? `${savePct.toFixed(1)}%` : '—',
        heroPill: partialTag ? (basePill ? `${basePill} · ${partialTag}` : partialTag) : basePill,
        heroTint: emerald,
        heroPillBg: pillBg(emerald),
        modeTag: `${isEn ? 'Cost-Cut Rate' : '降本率'}${computeSlicedNote}`,
        legendItems: [
          {
            label: isPartialPricing
              ? (isEn ? `Cache Cost-Cut Rate · ${pricedTokenPct}% priced` : `每期缓存降本率 · 已计价 ${pricedTokenPct}%`)
              : (isEn ? 'Cache Cost-Cut Rate (%)' : '每期缓存降本率（%）'),
            color: emerald,
          },
        ],
        chartSvg: renderLineChartSvg({
          x, y, w, h, p,
          points: pts,
          stroke: emerald,
          areaGradId: `gb-area-emerald-${uid}`,
          valueFormatter: v => `${Math.round(v)}%`,
          referenceLine: hasSavePct ? { value: savePct, label: `${isEn ? 'Overall' : '综合'} ${savePct.toFixed(1)}%` } : undefined,
          forcePercent: true,
          minValOverride,
        }),
      };
    }

    const baseHeroPill = savePct > 0 && card.headline_unit
      ? `${card.headline_unit} · ${isEn ? `-${savePct.toFixed(1)}%` : `降本 ${savePct.toFixed(1)}%`}`
      : (card.headline_unit || '');
    const heroPill = partialTag
      ? (baseHeroPill ? `${baseHeroPill} · ${partialTag}` : partialTag)
      : baseHeroPill;
    const padL = 68;
    const padR = 20;
    const padT = 16;
    const padB = 34;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const rawMax = Math.max(
      0.01,
      ...buckets.map(b => b.pricing_status === 'unpriced' ? 0 : Math.max(b.usd, b.gross_usd ?? (b.usd + Math.max(0, b.cache_saved_usd)))),
    );
    const maxVal = computeNiceAxisMax(rawMax, 2);
    const parts: string[] = [];

    for (let i = 0; i <= 2; i++) {
      const gy = y + padT + (plotH * i) / 2;
      const gv = maxVal * (1 - i / 2);
      const isBase = i === 2;
      parts.push(`<line x1="${x + padL}" y1="${gy.toFixed(1)}" x2="${x + padL + plotW}" y2="${gy.toFixed(1)}" stroke="${isBase ? p.borderStrong : p.grid}" stroke-width="${isBase ? 1.2 : 1}"${isBase ? '' : ' stroke-dasharray="4 5"'} />`);
      parts.push(`<text x="${x + padL - 12}" y="${(gy + 4.5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${escapeXml(formatPosterUsd(gv, true))}</text>`);
    }

    let hasUnpricedBucket = false;
    if (buckets.length > 0) {
      const slotW = plotW / buckets.length;
      const barW = Math.max(12, Math.min(64, slotW * 0.56));
      const cr = Math.min(7, barW / 2);
      const step = Math.max(1, Math.ceil(buckets.length / 6));
      const baseBottom = y + padT + plotH;
      buckets.forEach((b, idx) => {
        const bx = x + padL + idx * slotW + (slotW - barW) / 2;
        if (b.pricing_status === 'unpriced') {
          hasUnpricedBucket = true;
          const gapH = Math.max(12, plotH * 0.16);
          parts.push(`<rect x="${bx.toFixed(1)}" y="${(baseBottom - gapH).toFixed(1)}" width="${barW.toFixed(1)}" height="${gapH.toFixed(1)}" rx="${cr.toFixed(1)}" fill="${p.surfaceAlt}" stroke="${p.borderStrong}" stroke-width="1.2" stroke-dasharray="3 3" />`);
        } else {
          const spendH = b.usd > 0 ? Math.max(5, (b.usd / maxVal) * plotH) : 0;
          const savedH = b.cache_saved_usd > 0 ? Math.max(5, (b.cache_saved_usd / maxVal) * plotH) : 0;
          if (spendH > 0) {
            parts.push(`<rect x="${bx.toFixed(1)}" y="${(baseBottom - spendH).toFixed(1)}" width="${barW.toFixed(1)}" height="${spendH.toFixed(1)}" rx="${cr.toFixed(1)}" fill="${blue}" />`);
          }
          if (savedH > 0) {
            const gapY = spendH > 0 ? 3 : 0;
            const topY = Math.max(y + padT, baseBottom - spendH - gapY - savedH);
            const clampedH = Math.max(0, baseBottom - spendH - gapY - topY);
            if (clampedH > 1) {
              parts.push(`<rect x="${bx.toFixed(1)}" y="${topY.toFixed(1)}" width="${barW.toFixed(1)}" height="${clampedH.toFixed(1)}" rx="${cr.toFixed(1)}" fill="${emeraldBar}" />`);
            }
          }
        }
        if (idx === 0 || idx === buckets.length - 1 || idx % step === 0) {
          parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${(y + h - 8).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${escapeXml(b.label)}</text>`);
        }
      });
    }

    const computeLegendItems: Array<{ label: string; color: string; hollow?: boolean }> = [
      {
        label: isPartialPricing
          ? (isEn ? `Actual Cost (${pricedTokenPct}% priced)` : `已计价花费（${pricedTokenPct}%）`)
          : (isEn ? 'Actual Cost' : '实际花费'),
        color: blue,
      },
      { label: isEn ? 'Cache Savings' : '缓存节省', color: emeraldBar },
    ];
    if (hasUnpricedBucket || isPartialPricing) {
      computeLegendItems.push({ label: isEn ? 'Unpriced Gap' : '未计价缺口', color: p.textMuted, hollow: true });
    }

    return {
      heroValue: card.headline_value || '—',
      heroPill,
      heroTint: emerald,
      heroPillBg: pillBg(emerald),
      modeTag: `${isEn ? 'Bill Comparison' : '账单对比'}${computeSlicedNote}`,
      legendItems: computeLegendItems,
      chartSvg: parts.join(''),
    };
  }

  if (cardId === 'model_mix') {
    const data: ModelMixCardData = report.cards.model_mix.data;
    const palette = [indigo, emerald, purple, orange, teal, mutedGray];
    if (subMode === 0 && Array.isArray(data.trend_buckets) && data.trend_buckets.length > 0 && Array.isArray(data.trend_models) && data.trend_models.length > 0) {
      const nonEmptyBuckets = data.trend_buckets.filter(b => !(b as { is_empty?: boolean }).is_empty && (b.total_tokens ?? 0) > 0);
      const sourceBuckets = nonEmptyBuckets.length > 0 ? nonEmptyBuckets : data.trend_buckets;
      const buckets = sourceBuckets.slice(-14);
      const modelMixSlicedNote = sourceBuckets.length > 14 ? (isEn ? ' · Last 14' : ' · 近 14 期') : '';
      const keys = data.trend_models.slice(0, 3);
      const labelMap = data.trend_model_labels ?? {};
      const seriesList: Array<{ name: string; color: string; dashed?: boolean; values: number[] }> = keys.map((k, idx) => ({
        name: sanitizePosterPublicModelLabel(labelMap[k] || k, 'Custom Model'),
        color: palette[idx % palette.length]!,
        values: buckets.map(b => Math.max(0, Math.min(100, Number(b.shares[k] ?? 0)))),
      }));
      const otherValues = buckets.map(b => {
        if ((b.total_tokens ?? 0) <= 0) return 0;
        const sum = keys.reduce((acc, k) => acc + Math.max(0, Number(b.shares[k] ?? 0)), 0);
        return Math.max(0, 100 - sum);
      });
      if (Math.max(...otherValues) > 2.5) {
        seriesList.push({
          name: isEn ? 'Others' : '其他',
          color: mutedGray,
          dashed: true,
          values: otherValues,
        });
      }
      const legendItems = seriesList.map(s => ({ label: s.name, color: s.color }));

      const padL = 58;
      const padR = 20;
      const padT = 16;
      const padB = 34;
      const plotW = w - padL - padR;
      const plotH = h - padT - padB;
      const peakShare = Math.max(10, ...seriesList.flatMap(s => s.values));
      const maxVal = peakShare <= 50 ? 60 : peakShare <= 75 ? 80 : 100;
      const parts: string[] = [];

      for (let i = 0; i <= 2; i++) {
        const gy = y + padT + (plotH * i) / 2;
        const gv = Math.round(maxVal * (1 - i / 2));
        const isBase = i === 2;
        parts.push(`<line x1="${x + padL}" y1="${gy.toFixed(1)}" x2="${x + padL + plotW}" y2="${gy.toFixed(1)}" stroke="${isBase ? p.borderStrong : p.grid}" stroke-width="${isBase ? 1.2 : 1}"${isBase ? '' : ' stroke-dasharray="4 5"'} />`);
        parts.push(`<text x="${x + padL - 12}" y="${(gy + 4.5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${gv}%</text>`);
      }

      const stepX = buckets.length === 1 ? 0 : plotW / (buckets.length - 1);
      const buildSmooth = (pts: Array<{ px: number; py: number }>) => {
        if (pts.length === 0) return '';
        let d = `M${pts[0]!.px.toFixed(1)} ${pts[0]!.py.toFixed(1)}`;
        for (let i = 0; i < pts.length - 1; i++) {
          const p0 = pts[Math.max(0, i - 1)]!;
          const p1 = pts[i]!;
          const p2 = pts[i + 1]!;
          const p3 = pts[Math.min(pts.length - 1, i + 2)]!;
          const cp1x = p1.px + (p2.px - p0.px) / 6;
          const cp1y = Math.max(y + padT, Math.min(y + padT + plotH, p1.py + (p2.py - p0.py) / 6));
          const cp2x = p2.px - (p3.px - p1.px) / 6;
          const cp2y = Math.max(y + padT, Math.min(y + padT + plotH, p2.py - (p3.py - p1.py) / 6));
          d += ` C${cp1x.toFixed(1)} ${cp1y.toFixed(1)} ${cp2x.toFixed(1)} ${cp2y.toFixed(1)} ${p2.px.toFixed(1)} ${p2.py.toFixed(1)}`;
        }
        return d;
      };

      for (const s of [...seriesList].reverse()) {
        const coords = s.values.map((val, idx) => ({
          px: buckets.length === 1 ? x + padL + plotW / 2 : x + padL + idx * stepX,
          py: y + padT + plotH - (Math.min(maxVal, Math.max(0, val)) / maxVal) * plotH,
        }));
        if (coords.length >= 2) {
          parts.push(`<path d="${buildSmooth(coords)}" fill="none" stroke="${s.color}" stroke-width="${s.dashed ? 1.8 : 2.8}" stroke-linecap="round" stroke-linejoin="round"${s.dashed ? ' stroke-dasharray="5 5"' : ''} />`);
        }
        for (const pt of coords) {
          parts.push(`<circle cx="${pt.px.toFixed(1)}" cy="${pt.py.toFixed(1)}" r="${s.dashed ? 3.2 : 4.2}" fill="${s.color}" stroke="${p.surface}" stroke-width="1.6" />`);
        }
      }

      const labelStep = Math.max(1, Math.ceil(buckets.length / 6));
      buckets.forEach((b, idx) => {
        if (idx === 0 || idx === buckets.length - 1 || idx % labelStep === 0) {
          const lx = buckets.length === 1 ? x + padL + plotW / 2 : x + padL + idx * stepX;
          parts.push(`<text x="${lx.toFixed(1)}" y="${(y + h - 8).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${escapeXml(b.label)}</text>`);
        }
      });

      return {
        heroValue: card.headline_value || '—',
        heroPill: card.headline_unit || '',
        heroTint: indigo,
        heroPillBg: pillBg(indigo),
        modeTag: `${isEn ? 'Trend' : '趋势演变'}${modelMixSlicedNote}`,
        legendItems,
        chartSvg: parts.join(''),
      };
    }

    if (subMode === 2 && Array.isArray(data.handoff_pairs) && data.handoff_pairs.length > 0) {
      const colorByModel = new Map<string, string>();
      data.top_models.slice(0, 5).forEach((m, idx) => {
        const c = palette[idx % palette.length]!;
        colorByModel.set(m.model, c);
        colorByModel.set(m.display_name, c);
      });
      const flowRows = data.handoff_pairs.slice(0, 4).filter(h => h.count > 0).map(h => {
        const fName = sanitizePosterPublicModelLabel(h.from_display_name || h.from_model, 'Custom Model');
        const tName = sanitizePosterPublicModelLabel(h.to_display_name || h.to_model, 'Custom Model');
        return {
          fromName: fName,
          toName: tName,
          fromColor: colorByModel.get(h.from_model) ?? colorByModel.get(fName) ?? indigo,
          toColor: colorByModel.get(h.to_model) ?? colorByModel.get(tName) ?? emerald,
          count: h.count,
          sharePct: h.share_pct,
        };
      });
      return {
        heroValue: card.headline_value || '—',
        heroPill: card.headline_unit || '',
        heroTint: indigo,
        heroPillBg: pillBg(indigo),
        modeTag: isEn ? 'Handoffs' : '模型接力',
        legendItems: [],
        fallbackLegendText: isEn ? 'Top In-Session Model Handoffs' : '常见会话内模型接力',
        chartSvg: renderHandoffFlowSvg(flowRows),
      };
    }

    const topRows = data.top_models.slice(0, 5).map((m, idx) => ({
      label: m.display_name,
      sharePct: m.share_pct,
      rightText: isEn ? `${m.share_pct.toFixed(1)}% · ${m.requests} calls` : `${m.share_pct.toFixed(1)}% · ${m.requests} 次`,
      color: palette[idx % palette.length]!,
    }));
    const topShareText = topRows.length > 0 ? `${Math.round(topRows[0]!.sharePct)}%` : '—';
    return {
      heroValue: card.headline_value || '—',
      heroPill: card.headline_unit || '',
      heroTint: indigo,
      heroPillBg: pillBg(indigo),
      modeTag: isEn ? 'Model Share' : '模型占比',
      legendItems: [],
      fallbackLegendText: isEn ? 'Ranked by token share across active models' : '按模型消耗占比排序 · 环形呈现主力分布',
      chartSvg: renderDonutBreakdownSvg(
        topShareText,
        isEn ? 'Top Share' : '主力占比',
        topRows,
        true,
      ),
    };
  }

  if (cardId === 'cache_hit') {
    const data: CacheHitCardData = report.cards.cache_hit.data;
    const freshMint = isDark ? '#36D3BA' : '#12A594';
    const softAmber = isDark ? '#F5B95B' : '#E59A3B';
    if (subMode === 2 && Array.isArray(data.prompt_size_buckets) && data.prompt_size_buckets.length > 0) {
      const psLabels: Record<string, string> = { le_32k: '≤32K', '32k_100k': '32–100K', '100k_200k': '100–200K', gt_200k: '>200K' };
      const psOpacities = [0.60, 0.74, 0.87, 0.98];
      const padL = 54;
      const padR = 20;
      const padT = 26;
      const padB = 46;
      const plotW = w - padL - padR;
      const plotH = h - padT - padB;
      const parts: string[] = [];
      for (let i = 0; i <= 2; i++) {
        const gy = y + padT + (plotH * i) / 2;
        const gv = Math.round(100 * (1 - i / 2));
        const isBase = i === 2;
        parts.push(`<line x1="${x + padL}" y1="${gy.toFixed(1)}" x2="${x + padL + plotW}" y2="${gy.toFixed(1)}" stroke="${isBase ? p.borderStrong : p.grid}" stroke-width="${isBase ? 1.1 : 1}"${isBase ? '' : ' stroke-dasharray="4 5"'} />`);
        parts.push(`<text x="${x + padL - 12}" y="${(gy + 4.5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${gv}%</text>`);
      }
      const slotW = plotW / data.prompt_size_buckets.length;
      const barW = Math.min(82, slotW * 0.42);
      const baseBottom = y + padT + plotH;
      data.prompt_size_buckets.forEach((b, idx) => {
        const bx = x + padL + idx * slotW + (slotW - barW) / 2;
        const hitVal = typeof b.hit_rate_pct === 'number' ? Math.max(0, Math.min(100, b.hit_rate_pct)) : 0;
        const bh = b.requests > 0 && hitVal > 0 ? Math.max(6, (hitVal / 100) * plotH) : 0;
        parts.push(`<rect x="${bx.toFixed(1)}" y="${(y + padT).toFixed(1)}" width="${barW.toFixed(1)}" height="${plotH.toFixed(1)}" rx="10" fill="${p.grid}" fill-opacity="0.55" />`);
        if (bh > 0) {
          parts.push(`<rect x="${bx.toFixed(1)}" y="${(baseBottom - bh).toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="10" fill="${freshMint}" fill-opacity="${psOpacities[idx % psOpacities.length]}" />`);
        }
        const topText = typeof b.hit_rate_pct === 'number' ? `${hitVal.toFixed(1)}%` : '—';
        const subText = b.requests > 0 ? (isEn ? `${Math.round(b.share_pct)}% calls` : `占 ${Math.round(b.share_pct)}%`) : '0%';
        parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${(y + padT - 9).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="13.5" font-weight="600" fill="${p.textPrimary}">${topText}</text>`);
        parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${(baseBottom + 19).toFixed(1)}" text-anchor="middle" font-family="${SANS_FONT}" font-size="13" font-weight="500" fill="${p.textSecondary}">${escapeXml(psLabels[b.id] ?? b.id)}</text>`);
        parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${(baseBottom + 36).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="11.5" fill="${p.textMuted}">${escapeXml(subText)}</text>`);
      });
      return {
        heroValue: card.headline_value || '—',
        heroPill: card.headline_unit || '',
        heroTint: freshMint,
        heroPillBg: pillBg(freshMint),
        modeTag: isEn ? 'Context Size' : '上下文长度',
        legendItems: [{ label: isEn ? 'Cache hit rate by single-request context size' : '按单次上下文输入长度统计缓存命中率', color: freshMint }],
        chartSvg: parts.join(''),
      };
    }

    if (subMode === 1 && Array.isArray(data.by_model) && data.by_model.length > 0) {
      const models = data.by_model.slice(0, 5);
      const hasAnyWrite = models.some(m => (m.write_share_pct ?? 0) >= 0.5);
      const padL = 54;
      const padR = 20;
      const padT = 26;
      const padB = 34;
      const plotW = w - padL - padR;
      const plotH = h - padT - padB;
      const slotW = plotW / models.length;
      const barW = Math.min(68, Math.max(30, slotW * 0.38));
      const baseBottom = y + padT + plotH;
      const mintGradId = `gb-cache-mint-${uid}`;
      const parts: string[] = [
        `<defs><linearGradient id="${mintGradId}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${freshMint}" stop-opacity="0.90" /><stop offset="100%" stop-color="${freshMint}" stop-opacity="0.66" /></linearGradient></defs>`,
      ];

      for (let i = 0; i <= 2; i++) {
        const gy = y + padT + (plotH * i) / 2;
        const gv = Math.round(100 * (1 - i / 2));
        const isBase = i === 2;
        parts.push(`<line x1="${x + padL}" y1="${gy.toFixed(1)}" x2="${x + padL + plotW}" y2="${gy.toFixed(1)}" stroke="${isBase ? p.borderStrong : p.grid}" stroke-width="${isBase ? 1.1 : 1}"${isBase ? '' : ' stroke-dasharray="4 5"'} />`);
        parts.push(`<text x="${x + padL - 12}" y="${(gy + 4.5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${gv}%</text>`);
      }

      models.forEach((m, idx) => {
        const bx = x + padL + idx * slotW + (slotW - barW) / 2;
        const clipId = `gb-cache-col-${uid}-${idx}`;
        const rate = Math.max(0, Math.min(100, m.hit_rate_pct));
        const writePct = Math.max(0, Math.min(100 - rate, m.write_share_pct ?? 0));
        parts.push(`<defs><clipPath id="${clipId}"><rect x="${bx.toFixed(1)}" y="${(y + padT).toFixed(1)}" width="${barW.toFixed(1)}" height="${plotH.toFixed(1)}" rx="10" /></clipPath></defs>`);
        parts.push(`<rect x="${bx.toFixed(1)}" y="${(y + padT).toFixed(1)}" width="${barW.toFixed(1)}" height="${plotH.toFixed(1)}" rx="10" fill="${p.grid}" fill-opacity="0.62" stroke="${p.border}" stroke-width="0.8" />`);
        let curBottom = baseBottom;
        const segParts: string[] = [];
        if (rate > 0.1) {
          const sh = (rate / 100) * plotH;
          const sy = curBottom - sh;
          segParts.push(`<rect x="${bx.toFixed(1)}" y="${sy.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(2, sh).toFixed(1)}" fill="url(#${mintGradId})" />`);
          curBottom = sy;
        }
        if (writePct >= 0.5) {
          const sh = (writePct / 100) * plotH;
          const sy = curBottom - sh;
          segParts.push(`<rect x="${bx.toFixed(1)}" y="${sy.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(2, sh - 2).toFixed(1)}" fill="${softAmber}" fill-opacity="0.86" />`);
        }
        parts.push(`<g clip-path="url(#${clipId})">${segParts.join('')}</g>`);
        parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${(y + padT - 9).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="13.5" font-weight="700" fill="${p.textPrimary}">${rate.toFixed(1)}%</text>`);
        const shortLbl = m.short_name || m.display_name;
        parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${(baseBottom + 22).toFixed(1)}" text-anchor="middle" font-family="${SANS_FONT}" font-size="12.5" font-weight="500" fill="${p.textSecondary}">${escapeXml(truncateVisual(shortLbl, 15))}</text>`);
      });

      const legendItems: Array<{ label: string; color: string }> = [
        { label: isEn ? 'Cached Read' : '缓存命中', color: freshMint },
      ];
      if (hasAnyWrite) {
        legendItems.push({ label: isEn ? 'Cache Write' : '缓存写入', color: softAmber });
      }
      legendItems.push({ label: isEn ? 'Uncached Input' : '未命中输入', color: p.grid });

      return {
        heroValue: card.headline_value || '—',
        heroPill: card.headline_unit || '',
        heroTint: freshMint,
        heroPillBg: pillBg(freshMint),
        modeTag: isEn ? 'By Model' : '模型对比',
        legendItems,
        chartSvg: parts.join(''),
      };
    }
    const minRate = data.buckets.length > 0 ? Math.min(...data.buckets.map(b => b.hit_rate_pct)) : 0;
    const adaptiveMin = minRate >= 50 ? 50 : 0;
    return {
      heroValue: card.headline_value || '—',
      heroPill: card.headline_unit || '',
      heroTint: teal,
      heroPillBg: pillBg(teal),
      modeTag: isEn ? 'Stability Trend' : '稳定性趋势',
      legendItems: [
        { label: isEn ? 'Hit Rate Trend' : '命中率走势', color: teal },
        { label: isEn ? '≥75% Healthy Zone' : '≥75% 高复用区', color: emeraldBar },
      ],
      chartSvg: renderLineChartSvg({
        x, y, w, h, p,
        points: data.buckets.map(b => ({ label: b.label, value: b.hit_rate_pct })),
        stroke: teal,
        areaGradId: `gb-area-emerald-${uid}`,
        valueFormatter: v => `${Math.round(v)}%`,
        referenceLine: { value: 75, label: isEn ? '75% Target' : '75% 基线' },
        targetZoneMin: 75,
        forcePercent: true,
        minValOverride: adaptiveMin,
      }),
    };
  }

  if (cardId === 'coding_rhythm') {
    const data: CodingRhythmCardData = report.cards.coding_rhythm.data;
    const peakHour = data.peak_hour;
    if (subMode === 2 && Array.isArray(data.daily) && data.daily.length > 0) {
      const dayLabels = isEn ? ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] : ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
      const byDate = new Map<string, { requests: number; tokens: number }>();
      const positives: number[] = [];
      const parsed: Date[] = [];
      for (const d of data.daily) {
        if (!d.date) continue;
        byDate.set(d.date, { requests: d.requests, tokens: d.tokens });
        if (d.requests > 0) positives.push(d.requests);
        const dt = new Date(`${d.date}T00:00:00`);
        if (!Number.isNaN(dt.getTime())) parsed.push(dt);
      }
      positives.sort((a, b) => a - b);
      parsed.sort((a, b) => a.getTime() - b.getTime());
      const q = (frac: number) => positives.length > 0 ? positives[Math.min(positives.length - 1, Math.floor((positives.length - 1) * frac))]! : 1;
      const th = [q(0.25), q(0.5), q(0.75)];
      const lvlOp = (v: number) => v <= 0 ? 0 : (v <= th[0]! ? 0.26 : v <= th[1]! ? 0.48 : v <= th[2]! ? 0.72 : 0.96);
      const fmtIso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const parts: string[] = [];
      if (parsed.length > 0) {
        const minDate = parsed[0]!;
        const maxDate = parsed[parsed.length - 1]!;
        const spanDays = Math.max(1, Math.round((maxDate.getTime() - minDate.getTime()) / 86_400_000));
        if (spanDays <= 35) {
          const minDowMon = (minDate.getDay() + 6) % 7;
          const maxDowMon = (maxDate.getDay() + 6) % 7;
          const gStart = new Date(minDate);
          gStart.setDate(minDate.getDate() - minDowMon);
          const gEnd = new Date(maxDate);
          gEnd.setDate(maxDate.getDate() + (6 - maxDowMon));
          const rows = Math.max(1, Math.min(6, Math.ceil((Math.round((gEnd.getTime() - gStart.getTime()) / 86_400_000) + 1) / 7)));
          const gap = 8;
          const headerH = 26;
          const cellW = (w - gap * 6) / 7;
          const cellH = Math.min(44, (h - headerH - gap * (rows - 1)) / rows);
          for (let c = 0; c < 7; c++) {
            const cx = x + c * (cellW + gap) + cellW / 2;
            parts.push(`<text x="${cx.toFixed(1)}" y="${(y + 16).toFixed(1)}" text-anchor="middle" font-family="${SANS_FONT}" font-size="13" font-weight="500" fill="${p.textMuted}">${dayLabels[c]}</text>`);
          }
          let seenFirst = false;
          for (let r = 0; r < rows; r++) {
            const cy = y + headerH + r * (cellH + gap);
            for (let c = 0; c < 7; c++) {
              const dt = new Date(gStart);
              dt.setDate(gStart.getDate() + r * 7 + c);
              if (dt.getTime() < minDate.getTime() || dt.getTime() > maxDate.getTime()) continue;
              const iso = fmtIso(dt);
              const reqs = byDate.get(iso)?.requests ?? 0;
              const op = lvlOp(reqs);
              const cx = x + c * (cellW + gap);
              parts.push(`<rect x="${cx.toFixed(1)}" y="${cy.toFixed(1)}" width="${cellW.toFixed(1)}" height="${cellH.toFixed(1)}" rx="8" fill="${op > 0 ? blue : p.grid}" fill-opacity="${op > 0 ? op.toFixed(2) : '1'}" />`);
              const dn = dt.getDate();
              const lbl = (!seenFirst || dn === 1) ? `${dt.getMonth() + 1}/${dn}` : String(dn);
              seenFirst = true;
              const textFill = op >= 0.7 ? '#FFFFFF' : (reqs > 0 ? p.textPrimary : p.textMuted);
              parts.push(`<text x="${(cx + cellW / 2).toFixed(1)}" y="${(cy + cellH / 2).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${MONO_FONT}" font-size="13.5" font-weight="${reqs > 0 ? '600' : '400'}" fill="${textFill}">${lbl}</text>`);
            }
          }
        } else {
          const minDowMon = (minDate.getDay() + 6) % 7;
          const endDowMon = (maxDate.getDay() + 6) % 7;
          const minMon = new Date(minDate); minMon.setDate(minDate.getDate() - minDowMon);
          const endMon = new Date(maxDate); endMon.setDate(maxDate.getDate() - endDowMon);
          const weeks = Math.max(6, Math.min(26, Math.round((endMon.getTime() - minMon.getTime()) / (7 * 86_400_000)) + 1));
          const gStart = new Date(endMon); gStart.setDate(endMon.getDate() - (weeks - 1) * 7);
          const padL = 50;
          const gap = 5;
          const cellW = (w - padL - gap * (weeks - 1)) / weeks;
          const cellH = Math.min(28, (h - 24 - gap * 6) / 7);
          for (const r of [0, 2, 4, 6]) {
            const cy = y + 6 + r * (cellH + gap);
            parts.push(`<text x="${x + 2}" y="${(cy + cellH * 0.68).toFixed(1)}" font-family="${SANS_FONT}" font-size="12.5" fill="${p.textMuted}">${dayLabels[r]}</text>`);
          }
          for (let wk = 0; wk < weeks; wk++) {
            const cx = x + padL + wk * (cellW + gap);
            for (let r = 0; r < 7; r++) {
              const dt = new Date(gStart); dt.setDate(gStart.getDate() + wk * 7 + r);
              if (dt.getTime() > maxDate.getTime()) continue;
              const reqs = byDate.get(fmtIso(dt))?.requests ?? 0;
              const op = lvlOp(reqs);
              const cy = y + 6 + r * (cellH + gap);
              parts.push(`<rect x="${cx.toFixed(1)}" y="${cy.toFixed(1)}" width="${cellW.toFixed(1)}" height="${cellH.toFixed(1)}" rx="5" fill="${op > 0 ? blue : p.grid}" fill-opacity="${op > 0 ? op.toFixed(2) : '1'}" />`);
            }
          }
        }
      }
      return {
        heroValue: card.headline_value || '—',
        heroPill: card.badge || card.headline_unit || '',
        heroTint: blue,
        heroPillBg: pillBg(blue),
        modeTag: isEn ? 'Calendar' : '活跃日历',
        legendItems: [],
        heatmapScale: { tint: blue, lowLabel: isEn ? 'Less' : '低活跃', highLabel: isEn ? 'More' : '高活跃' },
        chartSvg: parts.join(''),
      };
    }
    if (subMode === 1) {
      const hourly = data.hourly_requests ?? [];
      const padL = 56;
      const padR = 16;
      const padT = 16;
      const padB = 34;
      const plotW = w - padL - padR;
      const plotH = h - padT - padB;
      const maxVal = computeNiceAxisMax(Math.max(1, ...hourly), 2);
      const parts: string[] = [];
      for (let i = 0; i <= 2; i++) {
        const gy = y + padT + (plotH * i) / 2;
        const gv = maxVal * (1 - i / 2);
        const isBase = i === 2;
        parts.push(`<line x1="${x + padL}" y1="${gy.toFixed(1)}" x2="${x + padL + plotW}" y2="${gy.toFixed(1)}" stroke="${isBase ? p.borderStrong : p.grid}" stroke-width="${isBase ? 1.2 : 1}"${isBase ? '' : ' stroke-dasharray="4 5"'} />`);
        parts.push(`<text x="${x + padL - 10}" y="${(gy + 4.5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${Math.round(gv)}</text>`);
      }
      const slotW = plotW / Math.max(1, hourly.length);
      const barW = Math.max(8, Math.min(28, slotW * 0.62));
      const baseBottom = y + padT + plotH;
      const softBlue = isDark ? 'rgba(90,169,255,0.34)' : 'rgba(37,111,224,0.30)';
      hourly.forEach((val, hr) => {
        const bx = x + padL + hr * slotW + (slotW - barW) / 2;
        const bh = val > 0 ? Math.max(4, (val / maxVal) * plotH) : 0;
        const dist = peakHour !== null ? Math.min(Math.abs(hr - peakHour), 24 - Math.abs(hr - peakHour)) : 99;
        const isPeak = val > 0 && dist <= 1;
        if (bh > 0) {
          parts.push(`<rect x="${bx.toFixed(1)}" y="${(baseBottom - bh).toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="5" fill="${isPeak ? blue : softBlue}" />`);
        }
        if (hr === 0 || hr === 23 || hr % 4 === 0) {
          parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${(y + h - 8).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${String(hr).padStart(2, '0')}</text>`);
        }
      });
      return {
        heroValue: card.headline_value || '—',
        heroPill: card.badge || card.headline_unit || '',
        heroTint: blue,
        heroPillBg: pillBg(blue),
        modeTag: isEn ? '24h Spectrum' : '24h 节律',
        legendItems: [
          { label: isEn ? 'Peak Golden Hours' : '黄金高峰时段', color: blue },
          { label: isEn ? 'Regular Hours' : '常规活跃时段', color: softBlue },
        ],
        chartSvg: parts.join(''),
      };
    }

    // Unified Monday -> Sunday row order across macOS, Windows, and Posters
    const dowOrder = [1, 2, 3, 4, 5, 6, 0];
    const dayLabels = isEn ? ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] : ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
    const padL = 52;
    const padR = 8;
    const padT = 8;
    const padB = 28;
    const cellGap = 5;
    const cellW = (w - padL - padR - cellGap * 23) / 24;
    const cellH = Math.min(26, (h - padT - padB - cellGap * 6) / 7);
    let maxCell = 1;
    for (const row of data.heatmap_requests) {
      for (const v of row) if (v > maxCell) maxCell = v;
    }
    const parts: string[] = [];
    for (let rowIdx = 0; rowIdx < 7; rowIdx++) {
      const dow = dowOrder[rowIdx]!;
      const cy = y + padT + rowIdx * (cellH + cellGap);
      parts.push(`<text x="${x + 2}" y="${(cy + cellH * 0.68).toFixed(1)}" font-family="${SANS_FONT}" font-size="13" fill="${p.textMuted}">${dayLabels[rowIdx]}</text>`);
      for (let hr = 0; hr < 24; hr++) {
        const cx = x + padL + hr * (cellW + cellGap);
        const val = data.heatmap_requests[dow]?.[hr] ?? 0;
        const ratio = val > 0 ? Math.min(1, val / maxCell) : 0;
        const fill = ratio === 0 ? p.grid : blue;
        const opacity = ratio === 0 ? 1 : (0.22 + ratio * 0.78);
        parts.push(`<rect x="${cx.toFixed(1)}" y="${cy.toFixed(1)}" width="${cellW.toFixed(1)}" height="${cellH.toFixed(1)}" rx="5" fill="${fill}" fill-opacity="${opacity.toFixed(2)}" />`);
      }
    }
    for (const hr of [0, 4, 8, 12, 16, 20, 23]) {
      const cx = x + padL + hr * (cellW + cellGap) + cellW / 2;
      const ly = y + padT + 7 * (cellH + cellGap) + 16;
      parts.push(`<text x="${cx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${String(hr).padStart(2, '0')}</text>`);
    }
    return {
      heroValue: card.headline_value || '—',
      heroPill: card.badge || card.headline_unit || '',
      heroTint: blue,
      heroPillBg: pillBg(blue),
      modeTag: isEn ? 'Heatmap' : '作息热力',
      legendItems: [],
      heatmapScale: { tint: blue, lowLabel: isEn ? 'Less' : '低活跃', highLabel: isEn ? 'More' : '高活跃' },
      chartSvg: parts.join(''),
    };
  }

  if (cardId === 'token_velocity') {
    const data: TokenVelocityCardData = report.cards.token_velocity.data;
    const isTtft = subMode === 2;
    if (subMode === 0 && Array.isArray(data.by_model) && data.by_model.length > 0) {
      const freshMint = isDark ? '#36D3BA' : '#12A594';
      const rose = isDark ? '#F47B97' : '#D95B7A';
      const scatterPalette = [blue, indigo, emerald, freshMint, orange, purple, rose, mutedGray];
      const scatterPts = data.by_model
        .slice(0, 8)
        .filter(m => m.avg_tps !== null && m.median_ttft_sec !== null && m.avg_tps > 0 && m.median_ttft_sec > 0)
        .map((m, idx) => ({
          label: m.short_name || m.display_name,
          tps: m.avg_tps!,
          ttft: m.median_ttft_sec!,
          samples: Math.max(1, m.sample_count || 1),
          color: scatterPalette[idx % scatterPalette.length]!,
        }));
      if (scatterPts.length >= 2) {
        const padL = 56;
        const padR = 24;
        const padT = 18;
        const padB = 34;
        const plotW = w - padL - padR;
        const plotH = h - padT - padB;
        const maxTtft = computeNiceAxisMax(Math.max(0.6, Math.max(...scatterPts.map(pt => pt.ttft)) * 1.12), 2);
        const maxTps = computeNiceAxisMax(Math.max(10, Math.max(...scatterPts.map(pt => pt.tps)) * 1.10), 2);
        const maxSamples = Math.max(1, ...scatterPts.map(pt => pt.samples));
        const logMax = Math.log10(maxSamples + 9);
        const parts: string[] = [
          `<rect x="${x + padL}" y="${y + padT}" width="${(plotW / 2).toFixed(1)}" height="${(plotH / 2).toFixed(1)}" rx="10" fill="${emerald}" fill-opacity="0.06" />`,
          `<text x="${x + padL + 10}" y="${y + padT + 18}" font-family="${SANS_FONT}" font-size="12" font-weight="600" fill="${emerald}" fill-opacity="0.82">${escapeXml(isEn ? 'Fast & Snappy' : '快响高速')}</text>`,
        ];
        for (let i = 0; i <= 2; i++) {
          const gy = y + padT + (plotH * i) / 2;
          const gv = Math.round(maxTps * (1 - i / 2));
          const isBase = i === 2;
          parts.push(`<line x1="${x + padL}" y1="${gy.toFixed(1)}" x2="${x + padL + plotW}" y2="${gy.toFixed(1)}" stroke="${isBase ? p.borderStrong : p.grid}" stroke-width="${isBase ? 1.1 : 1}"${isBase ? '' : ' stroke-dasharray="4 5"'} />`);
          parts.push(`<text x="${x + padL - 12}" y="${(gy + 4.5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${gv}</text>`);
          const gx = x + padL + (plotW * i) / 2;
          if (i > 0) {
            parts.push(`<line x1="${gx.toFixed(1)}" y1="${y + padT}" x2="${gx.toFixed(1)}" y2="${y + padT + plotH}" stroke="${p.grid}" stroke-width="1" stroke-dasharray="4 5" />`);
          }
          const xLbl = i === 0 ? '0s' : `${(maxTtft * (i / 2)).toFixed(1)}s`;
          parts.push(`<text x="${gx.toFixed(1)}" y="${(y + h - 8).toFixed(1)}" text-anchor="${i === 0 ? 'start' : i === 2 ? 'end' : 'middle'}" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${xLbl}</text>`);
        }
        const bubbles = scatterPts.map((pt, idx) => {
          const px = x + padL + Math.max(0.04, Math.min(0.96, pt.ttft / maxTtft)) * plotW;
          const py = y + padT + plotH - Math.max(0.10, Math.min(0.91, pt.tps / maxTps)) * plotH;
          const norm = logMax > 1 ? Math.max(0, Math.min(1, (Math.log10(pt.samples + 9) - 1) / (logMax - 1))) : 0.5;
          const r = 10 + 13 * norm;
          return { ...pt, idx, px, py, r };
        });
        [...bubbles].sort((a, b) => b.r - a.r).forEach(b => {
          parts.push(`<circle cx="${b.px.toFixed(1)}" cy="${b.py.toFixed(1)}" r="${b.r.toFixed(1)}" fill="${b.color}" fill-opacity="0.20" stroke="${b.color}" stroke-opacity="0.85" stroke-width="1.8" />`);
        });
        const placed: Array<{ x: number; y: number; w: number; h: number }> = [];
        const dirs: Array<[number, number]> = [[1, 0], [-1, 0], [0, -1], [0, 1], [0.85, -0.85], [-0.85, -0.85], [0.85, 0.85], [-0.85, 0.85]];
        [...bubbles].sort((a, b) => b.samples - a.samples).forEach(b => {
          const lbl = truncateVisual(b.label, 16);
          const pillW = Math.ceil(estimateTextWidthPx(lbl, 12.5, 600) + 24);
          const pillH = 22;
          let best: { x: number; y: number; w: number; h: number } | null = null;
          let bestPen = Infinity;
          for (const [ri, dist] of [b.r + 7, b.r + 20, b.r + 34].entries()) {
            for (const [dx, dy] of dirs) {
              const ax = b.px + dx * dist;
              const ay = b.py + dy * dist;
              const rx = dx > 0.2 ? ax : dx < -0.2 ? ax - pillW : ax - pillW / 2;
              const ry = dy > 0.2 ? ay : dy < -0.2 ? ay - pillH : ay - pillH / 2;
              const cx = Math.max(x + padL + 2, Math.min(x + padL + plotW - pillW - 2, rx));
              const cy = Math.max(y + padT + 2, Math.min(y + padT + plotH - pillH - 2, ry));
              let pen = ri * 14;
              for (const prev of placed) {
                const ox = Math.min(cx + pillW, prev.x + prev.w + 3) - Math.max(cx, prev.x - 3);
                const oy = Math.min(cy + pillH, prev.y + prev.h + 3) - Math.max(cy, prev.y - 3);
                if (ox > 0 && oy > 0) pen += 2000 + ox * oy;
              }
              for (const ob of bubbles) {
                const ox = Math.min(cx + pillW, ob.px + ob.r + 2) - Math.max(cx, ob.px - ob.r - 2);
                const oy = Math.min(cy + pillH, ob.py + ob.r + 2) - Math.max(cy, ob.py - ob.r - 2);
                if (ox > 0 && oy > 0) pen += (ob.idx === b.idx ? 900 : 480) + ox * oy;
              }
              if (pen < bestPen) { bestPen = pen; best = { x: cx, y: cy, w: pillW, h: pillH }; if (pen === 0) break; }
            }
            if (bestPen === 0) break;
          }
          if (!best) return;
          placed.push(best);
          const nx = Math.max(best.x, Math.min(best.x + best.w, b.px));
          const ny = Math.max(best.y, Math.min(best.y + best.h, b.py));
          const d = Math.hypot(nx - b.px, ny - b.py);
          if (d - b.r > 5 && d > 0.01) {
            const x1 = b.px + ((nx - b.px) / d) * (b.r + 2);
            const y1 = b.py + ((ny - b.py) / d) * (b.r + 2);
            parts.push(`<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${nx.toFixed(1)}" y2="${ny.toFixed(1)}" stroke="${b.color}" stroke-opacity="0.45" stroke-width="1.1" />`);
          }
          parts.push(`<rect x="${best.x.toFixed(1)}" y="${best.y.toFixed(1)}" width="${best.w}" height="${best.h}" rx="${best.h / 2}" fill="${p.surface}" fill-opacity="0.92" stroke="${p.border}" stroke-width="1" />`);
          parts.push(`<circle cx="${(best.x + 10).toFixed(1)}" cy="${(best.y + best.h / 2).toFixed(1)}" r="3.2" fill="${b.color}" />`);
          parts.push(`<text x="${(best.x + 18).toFixed(1)}" y="${(best.y + best.h / 2).toFixed(1)}" dominant-baseline="central" font-family="${SANS_FONT}" font-size="12.5" font-weight="600" fill="${p.textPrimary}">${escapeXml(lbl)}</text>`);
        });
        return {
          heroValue: card.headline_value || '—',
          heroPill: card.headline_unit || '',
          heroTint: orange,
          heroPillBg: pillBg(orange),
          modeTag: isEn ? 'By Model' : '模型测速',
          legendItems: [],
          fallbackLegendText: isEn ? 'X: Median TTFT (left is faster) · Y: Throughput (higher is faster) · Size: samples' : '横轴：首字延迟（越左越快） · 纵轴：输出速率（越高越快） · 气泡大小：样本量',
          chartSvg: parts.join(''),
        };
      }
      const maxTps = Math.max(1, ...data.by_model.map(m => m.avg_tps ?? 0));
      const orangeAlphas = [1.0, 0.76, 0.58, 0.44, 0.34];
      const items = data.by_model.slice(0, 5).filter(m => m.avg_tps !== null).map((m, idx) => {
        const a = orangeAlphas[idx] ?? 0.34;
        const barColor = isDark ? `rgba(240,169,75,${a})` : `rgba(192,115,24,${a})`;
        return {
          label: m.display_name,
          sharePct: ((m.avg_tps ?? 0) / maxTps) * 100,
          rightText: `${m.avg_tps!.toFixed(1)} tok/s`,
          color: barColor,
        };
      });
      return {
        heroValue: card.headline_value || '—',
        heroPill: card.headline_unit || '',
        heroTint: orange,
        heroPillBg: pillBg(orange),
        modeTag: isEn ? 'By Model' : '模型测速',
        legendItems: [{ label: isEn ? 'Output Throughput (tok/s)' : '输出速率排行（tok/s）', color: orange }],
        chartSvg: renderHorizontalRows(items),
      };
    }
    const pts = data.buckets
      .filter(b => (isTtft ? b.median_ttft_sec !== null : b.avg_tps !== null))
      .map(b => ({ label: b.label, value: (isTtft ? b.median_ttft_sec : b.avg_tps)! }));
    return {
      heroValue: isTtft && data.median_ttft_sec !== null ? `${data.median_ttft_sec.toFixed(2)}s` : (card.headline_value || '—'),
      heroPill: isTtft ? (isEn ? 'Median TTFT' : '中位首字延迟') : (card.headline_unit || ''),
      heroTint: orange,
      heroPillBg: pillBg(orange),
      modeTag: isTtft ? (isEn ? 'TTFT Trend' : '首字延迟') : (isEn ? 'Throughput' : '速率走势'),
      legendItems: [{
        label: isTtft
          ? (isEn ? 'Median TTFT Trend (s · Lower is faster)' : '首字延迟走势（秒 · 越低响应越快）')
          : (isEn ? 'Output Throughput Trend (tok/s)' : '加权输出速率走势（tok/s）'),
        color: isTtft ? orange : blue,
      }],
      chartSvg: renderLineChartSvg({
        x, y, w, h, p,
        points: pts,
        stroke: isTtft ? orange : blue,
        // Fix: TTFT orange curve now uses matching amber area gradient instead of blue
        areaGradId: isTtft ? `gb-area-amber-${uid}` : `gb-area-blue-${uid}`,
        valueFormatter: v => isTtft ? `${v.toFixed(1)}s` : `${Math.round(v)}`,
        referenceLine: isTtft
          ? (data.median_ttft_sec !== null ? { value: data.median_ttft_sec, label: `${isEn ? 'Median' : '中位'} ${data.median_ttft_sec.toFixed(2)}s` } : undefined)
          : (data.avg_tps !== null ? { value: data.avg_tps, label: `${isEn ? 'Avg' : '均值'} ${data.avg_tps.toFixed(1)}` } : undefined),
      }),
    };
  }

  if (cardId === 'session_depth') {
    const data: SessionDepthCardData = report.cards.session_depth.data;
    if (subMode === 2 && Array.isArray(data.top_tasks) && data.top_tasks.length > 0) {
      const tasks = data.top_tasks.slice(0, 5);
      const maxDur = Math.max(1, ...tasks.map(t => t.duration_sec));
      const padL = 256;
      const padR = 196;
      const padT = 16;
      const padB = 22;
      const plotW = w - padL - padR;
      const plotH = h - padT - padB;
      const rowH = Math.min(48, Math.floor(plotH / tasks.length));
      const startY = y + padT + Math.max(0, Math.floor((plotH - rowH * tasks.length) / 2));
      const parts: string[] = [];

      tasks.forEach((task, idx) => {
        const midY = startY + idx * rowH + rowH / 2;
        const barH = 14;
        const barW = Math.max(12, Math.round((Math.max(0, task.duration_sec) / maxDur) * plotW));
        const modelLabel = sanitizePosterPublicModelLabel(task.top_model || '', 'AI');
        const shortDate = task.date && task.date.length >= 10 ? task.date.slice(5) : (task.date || '');
        const leftText = shortDate ? `${shortDate} · ${modelLabel}` : modelLabel;
        const stepsTxt = isEn
          ? `${task.llm_steps} ${task.llm_steps === 1 ? 'step' : 'steps'}`
          : `${task.llm_steps} 步`;
        const rightText = `${formatTaskDurationCompact(task.duration_sec)} · ${stepsTxt}`;
        const op = idx === 0 ? '0.96' : idx === 1 ? '0.78' : '0.58';

        parts.push(`<text x="${x + 6}" y="${(midY + 5).toFixed(1)}" font-family="${SANS_FONT}" font-size="14.5" font-weight="${idx === 0 ? 700 : 600}" fill="${idx === 0 ? p.textPrimary : p.textSecondary}">${escapeXml(truncateVisual(leftText, 28))}</text>`);
        parts.push(`<rect x="${x + padL}" y="${(midY - barH / 2).toFixed(1)}" width="${plotW}" height="${barH}" rx="7" fill="${p.grid}" fill-opacity="0.55" />`);
        parts.push(`<rect x="${x + padL}" y="${(midY - barH / 2).toFixed(1)}" width="${barW}" height="${barH}" rx="7" fill="${purple}" fill-opacity="${op}" />`);
        parts.push(`<text x="${x + w - 6}" y="${(midY + 5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="13.5" font-weight="${idx === 0 ? 800 : 600}" fill="${idx === 0 ? purple : p.textSecondary}">${escapeXml(rightText)}</text>`);
      });

      return {
        heroValue: formatTaskDurationCompact(tasks[0]!.duration_sec),
        heroPill: isEn ? 'Longest Turn' : '单轮最长执行',
        heroTint: purple,
        heroPillBg: pillBg(purple),
        modeTag: isEn ? 'Longest Tasks' : '最长任务',
        legendItems: [
          { label: isEn ? 'Active Turn Duration (Model + Tools)' : '单轮有效执行时长（模型 + 工具）', color: purple },
        ],
        chartSvg: parts.join(''),
      };
    }
    if (subMode === 1 && Array.isArray(data.by_model) && data.by_model.length > 0) {
      const models = data.by_model.slice(0, 5);
      const padL = 220;
      const padR = 148;
      const padT = 12;
      const padB = 30;
      const plotW = w - padL - padR;
      const plotH = h - padT - padB;
      const maxP90 = computeNiceAxisMax(Math.max(1, ...models.map(m => Math.max(m.p90_turns, m.median_turns, m.avg_turns))), 2);
      const rowH = Math.min(46, Math.floor(plotH / models.length));
      const startY = y + padT + Math.max(0, Math.floor((plotH - rowH * models.length) / 2));
      const parts: string[] = [];

      for (let i = 0; i <= 2; i++) {
        const gx = x + padL + (plotW * i) / 2;
        const val = Math.round(maxP90 * (i / 2));
        parts.push(`<line x1="${gx.toFixed(1)}" y1="${y + padT}" x2="${gx.toFixed(1)}" y2="${y + padT + plotH}" stroke="${i === 0 ? p.borderStrong : p.grid}" stroke-width="${i === 0 ? 1.2 : 1}"${i === 0 ? '' : ' stroke-dasharray="4 5"'} />`);
        const suffix = i === 2 && !isEn ? '步' : '';
        parts.push(`<text x="${gx.toFixed(1)}" y="${(y + h - 8).toFixed(1)}" text-anchor="${i === 0 ? 'start' : i === 2 ? 'end' : 'middle'}" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${val}${suffix}</text>`);
      }

      models.forEach((m, idx) => {
        const midY = startY + idx * rowH + rowH / 2;
        const p50 = m.median_turns > 0 ? m.median_turns : m.avg_turns;
        const p90 = Math.max(p50, m.p90_turns);
        const x50 = x + padL + Math.max(0, Math.min(1, p50 / maxP90)) * plotW;
        const x90 = x + padL + Math.max(0, Math.min(1, p90 / maxP90)) * plotW;
        parts.push(`<text x="${x + 6}" y="${(midY + 5).toFixed(1)}" font-family="${SANS_FONT}" font-size="14.5" font-weight="600" fill="${p.textPrimary}">${escapeXml(truncateVisual(m.display_name || m.model, 22))}</text>`);
        parts.push(`<rect x="${x + padL}" y="${(midY - 0.75).toFixed(1)}" width="${plotW}" height="1.5" rx="0.75" fill="${p.grid}" />`);
        if (x90 - x50 > 2) {
          parts.push(`<rect x="${x50.toFixed(1)}" y="${(midY - 4).toFixed(1)}" width="${(x90 - x50).toFixed(1)}" height="8" rx="4" fill="${p.surface}" />`);
          parts.push(`<rect x="${x50.toFixed(1)}" y="${(midY - 4).toFixed(1)}" width="${(x90 - x50).toFixed(1)}" height="8" rx="4" fill="${purple}" fill-opacity="0.36" />`);
          parts.push(`<circle cx="${x90.toFixed(1)}" cy="${midY.toFixed(1)}" r="5.5" fill="${p.surface}" stroke="${purple}" stroke-width="2.4" />`);
        }
        parts.push(`<circle cx="${x50.toFixed(1)}" cy="${midY.toFixed(1)}" r="6" fill="${purple}" stroke="${p.surface}" stroke-width="1.8" />`);
        const rightText = p90 > p50 + 0.4 ? `P50 ${Math.round(p50)} · P90 ${Math.round(p90)}` : `${Math.round(p50)}`;
        parts.push(`<text x="${x + w - 6}" y="${(midY + 5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="13.5" font-weight="600" fill="${p.textSecondary}">${escapeXml(rightText)}</text>`);
      });

      return {
        heroValue: card.headline_value || '—',
        heroPill: card.headline_unit || '',
        heroTint: purple,
        heroPillBg: pillBg(purple),
        modeTag: isEn ? 'By Model' : '按模型深潜',
        legendItems: [
          { label: isEn ? 'Median (P50)' : '中位步数 (P50)', color: purple },
          { label: isEn ? 'Deep Ceiling (P90)' : '深潜上限 (P90)', color: purple, hollow: true },
        ],
        chartSvg: parts.join(''),
      };
    }

    const labels: Record<string, string> = isEn
      ? { short: 'Quick (1–5)', medium: 'Standard (6–20)', long: 'Deep (21–60)', deep: 'Extended (61+)' }
      : { short: '短问 1–5 步', medium: '常规 6–20 步', long: '深谈 21–60 步', deep: '深潜 61+ 步' };
    const purpleRamp = isDark
      ? ['rgba(185,131,255,0.34)', 'rgba(185,131,255,0.56)', 'rgba(185,131,255,0.78)', 'rgba(185,131,255,0.96)']
      : ['rgba(124,58,237,0.28)', 'rgba(124,58,237,0.52)', 'rgba(124,58,237,0.76)', 'rgba(124,58,237,0.95)'];
    const env = data.environment_share;
    const activeSsh = env.has_ssh && env.ssh_share_pct > 0.05;
    const padL = 54;
    const padR = 20;
    const padT = 24;
    const padB = activeSsh ? 72 : 34;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const maxPct = computeNiceAxisMax(Math.max(10, ...data.distribution.map(d => d.share_pct)), 2);
    const parts: string[] = [];

    for (let i = 0; i <= 2; i++) {
      const gy = y + padT + (plotH * i) / 2;
      const gv = Math.round(maxPct * (1 - i / 2));
      const isBase = i === 2;
      parts.push(`<line x1="${x + padL}" y1="${gy.toFixed(1)}" x2="${x + padL + plotW}" y2="${gy.toFixed(1)}" stroke="${isBase ? p.borderStrong : p.grid}" stroke-width="${isBase ? 1.2 : 1}"${isBase ? '' : ' stroke-dasharray="4 5"'} />`);
      parts.push(`<text x="${x + padL - 12}" y="${(gy + 4.5).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="${p.textMuted}">${gv}%</text>`);
    }

    const hasAnyDist = data.distribution.some(d => d.sessions > 0 || d.share_pct > 0);
    if (hasAnyDist) {
      const count = Math.max(1, data.distribution.length);
      const slotW = plotW / count;
      const barW = Math.min(96, slotW * 0.48);
      const baseBottom = y + padT + plotH;
      data.distribution.forEach((d, idx) => {
        const bx = x + padL + idx * slotW + (slotW - barW) / 2;
        const bh = d.share_pct > 0 ? Math.max(6, (d.share_pct / maxPct) * plotH) : 0;
        const fill = purpleRamp[idx % purpleRamp.length]!;
        if (bh > 0) {
          parts.push(`<rect x="${bx.toFixed(1)}" y="${(baseBottom - bh).toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="9" fill="${fill}" />`);
        }
        const valText = `${d.share_pct.toFixed(1)}%`;
        parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${(baseBottom - bh - 9).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="13.5" font-weight="600" fill="${p.textPrimary}">${valText}</text>`);
        parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${(baseBottom + 22).toFixed(1)}" text-anchor="middle" font-family="${SANS_FONT}" font-size="13" font-weight="500" fill="${p.textSecondary}">${escapeXml(labels[d.id] ?? d.id)}</text>`);
      });
    } else {
      parts.push(`<text x="${x + padL + plotW / 2}" y="${y + padT + plotH / 2}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="15" fill="${p.textMuted}">${escapeXml(isEn ? 'No session data yet' : '暂无会话深度记录')}</text>`);
    }

    if (activeSsh) {
      const fy = y + h - 36;
      const barWFull = w - padL - padR;
      const sshPct = Math.round(Math.max(0, Math.min(100, env.ssh_share_pct)) * 10) / 10;
      const localPct = Math.round(Math.max(0, 100 - sshPct) * 10) / 10;
      const lw = barWFull * (localPct / 100);
      parts.push(`<text x="${x + padL}" y="${fy + 10}" font-family="${MONO_FONT}" font-size="12.5" font-weight="600" fill="${p.textSecondary}">${escapeXml(isEn ? `Local ${localPct.toFixed(1)}%` : `本机 Local ${localPct.toFixed(1)}%`)}</text>`);
      parts.push(`<text x="${x + padL + barWFull}" y="${fy + 10}" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" font-weight="600" fill="${purple}">${escapeXml(isEn ? `SSH Remote ${sshPct.toFixed(1)}%` : `SSH 远端 ${sshPct.toFixed(1)}%`)}</text>`);
      parts.push(`<rect x="${x + padL}" y="${fy + 18}" width="${barWFull}" height="9" rx="4.5" fill="${purple}" fill-opacity="0.28" />`);
      if (lw > 0) {
        parts.push(`<rect x="${x + padL}" y="${fy + 18}" width="${lw.toFixed(1)}" height="9" rx="4.5" fill="${blue}" />`);
      }
    }

    return {
      heroValue: card.headline_value || '—',
      heroPill: card.headline_unit || '',
      heroTint: purple,
      heroPillBg: pillBg(purple),
      legendItems: [{ label: isEn ? 'Session Depth Distribution (Shallow → Deep)' : '对话深度分布（从短问到深潜递进）', color: purple }],
      chartSvg: parts.join(''),
    };
  }

  if (cardId === 'quota_value') {
    const data: QuotaValueCardData = report.cards.quota_value.data;
    const targetIdx = Math.min(Math.max(0, subMode), Math.max(0, data.series.length - 1));
    const series = data.series[targetIdx];
    const summary = Array.isArray(data.series_summaries) ? data.series_summaries[targetIdx] : undefined;
    if (data.status === 'ready' && series && series.points.length > 0) {
      // E08: Exclude null and severely partial (<50% priced) USD points; fall back to implied_full_tokens when unpriced
      const usdPts = series.points.filter(
        pt => pt.implied_full_usd !== null && (!pt.is_partial_pricing || pt.priced_token_pct >= 50),
      );
      const useUsdSeries = usdPts.length > 0;
      const tokPts = useUsdSeries ? [] : series.points.filter(pt => pt.implied_full_tokens > 0);
      const activePts = useUsdSeries ? usdPts : tokPts;
      const hasRough = activePts.some(pt => pt.is_rough || (useUsdSeries && pt.is_partial_pricing));
      const legendItems: Array<{ label: string; color: string; hollow?: boolean }> = [
        {
          label: useUsdSeries
            ? (isEn ? 'Implied Full Quota Value (USD)' : '满额等效 API 价值（USD）')
            : (isEn ? 'Implied Full Quota (Tokens)' : '满额等效容量（Tokens）'),
          color: blue,
        },
      ];
      if (hasRough) {
        legendItems.push({ label: isEn ? 'Early Sample Estimate' : '轻样本粗估', color: orange, hollow: true });
      }
      const safePoolName = sanitizePosterPublicLabel(series.pool_display_name, 'Quota Pool');
      const safeTier = series.subscription_tier ? sanitizePosterPublicLabel(series.subscription_tier, 'CUSTOM') : '';
      const modeTier = safeTier ? ` · ${safeTier}` : '';
      const seriesTag = data.series.length > 1 ? `${safePoolName} · ${series.window_kind}${modeTier}` : '';
      const allEnvTag = data.scope_ignores_env_filter
        ? pt(report.meta.locale, 'insights.quota_value.scope_all_env_badge', isEn ? 'All Environments (Account)' : '账号全环境')
        : '';
      const modeTag = [seriesTag, allEnvTag].filter(Boolean).join(' · ') || undefined;
      return {
        heroValue: summary?.headline_value
          || (series.avg_implied_full_usd !== null ? formatPosterUsd(series.avg_implied_full_usd) : (card.headline_value || '—')),
        heroPill: summary?.badge || summary?.headline_unit || card.badge || card.headline_unit || '',
        heroTint: blue,
        heroPillBg: pillBg(blue),
        modeTag,
        legendItems,
        chartSvg: renderLineChartSvg({
          x, y, w, h, p,
          points: useUsdSeries
            ? usdPts.map(pt => ({
                label: pt.date_label,
                value: pt.implied_full_usd!,
                rough: pt.is_rough || pt.is_partial_pricing,
              }))
            : tokPts.map(pt => ({
                label: pt.date_label,
                value: pt.implied_full_tokens,
                rough: pt.is_rough,
              })),
          stroke: blue,
          areaGradId: `gb-area-blue-${uid}`,
          valueFormatter: useUsdSeries ? (v => formatPosterUsd(v, true)) : (v => formatCompactTokens(v)),
          referenceLine: useUsdSeries && series.avg_implied_full_usd !== null
            ? { value: series.avg_implied_full_usd, label: `${isEn ? 'Avg' : '均值'} ${formatPosterUsd(series.avg_implied_full_usd)}` }
            : undefined,
        }),
      };
    }
    const valid = data.valid_cycle_count;
    const cx = x + w / 2;
    const trackW = Math.min(460, w - 120);
    const trackX = cx - trackW / 2;
    const trackY = y + h / 2 - 4;
    const segW = (trackW - 14) / 2;
    const progSvg = [
      `<text x="${cx}" y="${y + 62}" text-anchor="middle" font-family="${SANS_FONT}" font-size="20" font-weight="700" fill="${p.textPrimary}">${escapeXml(isEn ? 'Auto-calibrating quota value' : '自动校准周期价值中')}</text>`,
      ...[0, 1].map(idx => {
        const sx = trackX + idx * (segW + 14);
        const filled = idx < valid;
        return [
          `<rect x="${sx}" y="${trackY}" width="${segW}" height="12" rx="6" fill="${filled ? blue : p.grid}" />`,
          `<text x="${sx + segW / 2}" y="${trackY + 34}" text-anchor="middle" font-family="${MONO_FONT}" font-size="14" font-weight="600" fill="${p.textSecondary}">${escapeXml(isEn ? `Cycle ${idx + 1}` : `周期 ${idx + 1}`)}</text>`,
        ].join('');
      }),
      `<text x="${cx}" y="${y + h - 34}" text-anchor="middle" font-family="${SANS_FONT}" font-size="14" fill="${p.textSecondary}">${escapeXml(isEn ? 'Passively snapshots cycles ≥ 10% usage; unlocks curve at 2 cycles.' : '单周期配额消耗满 10% 时自动静默记录快照；满 2 个有效周期后解锁曲线。')}</text>`,
    ].join('');
    const collectingAllEnvTag = data.scope_ignores_env_filter
      ? pt(report.meta.locale, 'insights.quota_value.scope_all_env_badge', isEn ? 'All Environments (Account)' : '账号全环境')
      : undefined;
    return {
      heroValue: `${valid} / 2`,
      heroPill: isEn ? 'cycles' : '个周期',
      heroTint: blue,
      heroPillBg: pillBg(blue),
      modeTag: collectingAllEnvTag,
      legendItems: [],
      fallbackLegendText: isEn ? 'Passive local calibration · Zero extra requests' : '被动本地校准 · 零额外请求',
      chartSvg: progSvg,
    };
  }

  // dev_profile: 5-axis minimalist pentagon Radar Chart (left) + 5-dimension summary rows (right)
  const profile: DevProfileCardData = report.cards.dev_profile.data;
  const dims = (profile.dimensions ?? []).slice(0, 5);
  const dimColors = [teal, indigo, purple, blue, emerald];
  const parts: string[] = [];
  if (dims.length >= 3) {
    const leftW = w * 0.46;
    const cx = x + leftW * 0.50;
    const cy = y + h * 0.52;
    const radius = Math.min(leftW * 0.29, h * 0.35);
    const n = dims.length;
    const angleFor = (idx: number) => -Math.PI / 2 + (idx * 2 * Math.PI) / n;

    for (const frac of [0.33, 0.66, 1.0]) {
      const pts = Array.from({ length: n }, (_, i) => {
        const a = angleFor(i);
        return `${(cx + Math.cos(a) * radius * frac).toFixed(1)},${(cy + Math.sin(a) * radius * frac).toFixed(1)}`;
      }).join(' ');
      parts.push(`<polygon points="${pts}" fill="none" stroke="${p.grid}" stroke-width="${frac === 1 ? 1.2 : 1}" />`);
    }
    dims.forEach((d, i) => {
      const a = angleFor(i);
      const ex = cx + Math.cos(a) * radius;
      const ey = cy + Math.sin(a) * radius;
      parts.push(`<line x1="${cx.toFixed(1)}" y1="${cy.toFixed(1)}" x2="${ex.toFixed(1)}" y2="${ey.toFixed(1)}" stroke="${p.grid}" stroke-width="1" />`);
      const lx = cx + Math.cos(a) * (radius + 18);
      const ly = cy + Math.sin(a) * (radius + 17) + 4;
      const anchor = Math.abs(Math.cos(a)) < 0.2 ? 'middle' : (Math.cos(a) > 0 ? 'start' : 'end');
      const axisLabel = (d as { axis_short_label?: string }).axis_short_label || d.label;
      parts.push(`<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="${anchor}" font-family="${SANS_FONT}" font-size="12" font-weight="500" fill="${p.textSecondary}">${escapeXml(truncateVisual(axisLabel, 18))}</text>`);
    });
    const dataCoords = dims.map((d, i) => {
      const a = angleFor(i);
      const clampedScore = d.score_pct <= 0 ? 0 : Math.max(4, Math.min(100, d.score_pct));
      const r = radius * (clampedScore / 100);
      return { px: cx + Math.cos(a) * r, py: cy + Math.sin(a) * r, color: dimColors[i % dimColors.length]! };
    });
    const polyPts = dataCoords.map(c => `${c.px.toFixed(1)},${c.py.toFixed(1)}`).join(' ');
    parts.push(`<polygon points="${polyPts}" fill="${emerald}" fill-opacity="${isDark ? '0.20' : '0.16'}" stroke="${emerald}" stroke-width="2.4" stroke-linejoin="round" />`);
    for (const c of dataCoords) {
      parts.push(`<circle cx="${c.px.toFixed(1)}" cy="${c.py.toFixed(1)}" r="4.5" fill="${c.color}" stroke="${p.surface}" stroke-width="1.8" />`);
    }

    const rightX = x + leftW + 22;
    const rightW = w - leftW - 26;
    const rowH = Math.min(52, Math.floor((h - 8) / dims.length));
    const startY = y + Math.max(4, Math.floor((h - rowH * dims.length) / 2));
    dims.forEach((d, idx) => {
      const ry = startY + idx * rowH;
      const col = dimColors[idx % dimColors.length]!;
      if (idx > 0) {
        parts.push(`<line x1="${rightX}" y1="${ry - 2}" x2="${rightX + rightW}" y2="${ry - 2}" stroke="${p.grid}" stroke-width="1" stroke-opacity="0.65" />`);
      }
      parts.push(`<circle cx="${rightX + 5}" cy="${ry + 16}" r="4.2" fill="${col}" />`);
      parts.push(`<text x="${rightX + 18}" y="${ry + 21}" font-family="${SANS_FONT}" font-size="15" font-weight="600" fill="${p.textPrimary}">${escapeXml(truncateVisual(d.label, 22))}</text>`);
      parts.push(`<text x="${rightX + rightW}" y="${ry + 21}" text-anchor="end" font-family="${MONO_FONT}" font-size="15" font-weight="700" fill="${p.textPrimary}">${escapeXml(d.value_label)}</text>`);
      parts.push(`<text x="${rightX + 18}" y="${ry + 40}" font-family="${SANS_FONT}" font-size="12.5" fill="${p.textMuted}">${escapeXml(truncateVisual(d.detail, 44))}</text>`);
    });
  }
  return {
    heroValue: card.headline_value || '—',
    heroPill: card.badge || '',
    heroTint: emerald,
    heroPillBg: pillBg(emerald),
    legendItems: [],
    fallbackLegendText: profile.archetype_tagline || card.summary_line || '',
    chartSvg: parts.join(''),
  };
}

// ============================================================================
// 1. Single Insight Card Export (1200 x 760, Apple-Minimalist Single-Canvas)
// ============================================================================

export function renderInsightCardPosterSvg(
  report: InsightsReport,
  cardId: InsightCardId,
  options: PosterRenderOptions = {},
): PosterRenderResult {
  const width = 1200;
  const height = 760;
  const isDark = options.theme !== 'light';
  const showQrCode = options.showQrCode === true;
  const nickname = sanitizePosterNickname(options.nickname);
  const subMode = typeof options.subMode === 'number' && Number.isFinite(options.subMode)
    ? Math.max(0, Math.trunc(options.subMode))
    : 0;
  const card = report.cards[cardId];
  const isEn = report.meta.locale === 'en';
  const uid = `card-${cardId}-${isDark ? 'd' : 'l'}`;
  const rangeMap: Record<string, string> = isEn
    ? { '30d': '30D', '90d': '90D', '365d': '1Y', all: 'All Time' }
    : { '30d': '30 天', '90d': '90 天', '365d': '1 年', all: '全部' };
  const rangeLabel = rangeMap[report.meta.range] ?? report.meta.range.toUpperCase();

  const canvasBg = isDark ? '#11141B' : '#F4F5F8';
  const cardFill = isDark ? '#191D26' : '#FFFFFF';
  const cardBorder = isDark ? 'rgba(255,255,255,0.09)' : 'rgba(15,23,42,0.08)';
  const hairline = isDark ? 'rgba(255,255,255,0.075)' : 'rgba(15,23,42,0.07)';
  const chipBg = isDark ? 'rgba(255,255,255,0.07)' : 'rgba(15,23,42,0.05)';
  const p: Palette = {
    bgTop: canvasBg,
    bgBottom: canvasBg,
    surface: cardFill,
    surfaceAlt: isDark ? '#212633' : '#F8FAFC',
    border: cardBorder,
    borderStrong: isDark ? 'rgba(255,255,255,0.15)' : 'rgba(15,23,42,0.14)',
    grid: isDark ? 'rgba(255,255,255,0.085)' : 'rgba(15,23,42,0.085)',
    textPrimary: isDark ? '#F3F5F9' : '#16181D',
    textSecondary: isDark ? '#A2A9B8' : '#505664',
    textMuted: isDark ? '#7B8394' : '#6E7484',
    accent: isDark ? '#5AA9FF' : '#256FE0',
    accentSoft: isDark ? 'rgba(90,169,255,0.16)' : 'rgba(37,111,224,0.12)',
    emerald: isDark ? '#4CD495' : '#218C5B',
    emeraldSoft: isDark ? 'rgba(76,212,149,0.16)' : 'rgba(33,140,91,0.12)',
    amber: isDark ? '#F0A94B' : '#C07318',
    amberSoft: isDark ? 'rgba(240,169,75,0.16)' : 'rgba(192,115,24,0.12)',
    violet: isDark ? '#8A94FF' : '#525EE0',
    chipBg,
    qrBg: isDark ? '#FAFAFC' : '#FFFFFF',
    qrFg: '#11141B',
  };

  const padX = 44;
  const cardX = padX;
  const cardY = 100;
  const cardW = width - padX * 2;
  // Balanced card height (524px) gives generous footer clearance for an 80x80 social-compression-proof QR code
  const cardH = 524;
  const innerPadX = 32;
  const innerX = cardX + innerPadX;
  const innerW = cardW - innerPadX * 2;

  // Restore 3-column highlights strip for dev_profile & resolve quota_value series by stable seriesId or subMode index
  const quotaData = report.cards.quota_value?.data;
  const resolvedQuotaIdx = (() => {
    if (cardId !== 'quota_value' || !Array.isArray(quotaData?.series) || quotaData.series.length === 0) return subMode;
    if (typeof options.seriesId === 'string' && options.seriesId.trim().length > 0) {
      const targetSeriesId = options.seriesId.trim();
      const found = quotaData.series.findIndex(s => s.series_id === targetSeriesId);
      if (found < 0) {
        throw new Error(`INVALID_SERIES_ID: quota series "${targetSeriesId}" not found`);
      }
      return found;
    }
    return Math.min(Math.max(0, subMode), quotaData.series.length - 1);
  })();
  const effectiveSubMode = cardId === 'quota_value' ? resolvedQuotaIdx : subMode;
  const quotaSummary = cardId === 'quota_value' && Array.isArray(quotaData?.series_summaries) && quotaData.series_summaries.length > 0
    ? quotaData.series_summaries[Math.min(effectiveSubMode, quotaData.series_summaries.length - 1)]
    : undefined;
  const stripItems: Array<{ label: string; value: string; detail: string }> = cardId === 'dev_profile'
    ? (report.cards.dev_profile.data.highlights ?? []).slice(0, 3).map(hl => ({
        label: hl.label,
        value: hl.value,
        detail: hl.detail,
      }))
    : quotaSummary && Array.isArray(quotaSummary.metrics) && quotaSummary.metrics.length > 0
      ? quotaSummary.metrics.slice(0, 3)
      : (Array.isArray(card.metrics) ? card.metrics.slice(0, 3) : []);
  const hasMetrics = stripItems.length > 0;
  const chartY = 228;
  const chartH = hasMetrics ? 260 : 366;

  const visual = buildMinimalistCardVisual(cardId, report, effectiveSubMode, innerX, chartY, innerW, chartH, p, isDark, uid);

  // Header right tags: optional @nickname + range pill (using precise cross-OS width estimate)
  const headerPills: string[] = [];
  let rightCursor = width - padX;
  const rangePillW = Math.max(66, Math.ceil(estimateTextWidthPx(rangeLabel, 14, 600) + 28));
  rightCursor -= rangePillW;
  headerPills.push(
    `<rect x="${rightCursor.toFixed(1)}" y="42" width="${rangePillW.toFixed(1)}" height="32" rx="16" fill="${chipBg}" stroke="${cardBorder}" stroke-width="1" />`,
    `<text x="${(rightCursor + rangePillW / 2).toFixed(1)}" y="58" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="14" font-weight="600" fill="${p.textSecondary}">${escapeXml(rangeLabel)}</text>`,
  );
  if (nickname) {
    const nickLabel = `@${nickname}`;
    const nickW = Math.min(250, Math.ceil(estimateTextWidthPx(nickLabel, 14, 600, true) + 28));
    rightCursor -= nickW + 10;
    headerPills.push(
      `<rect x="${rightCursor.toFixed(1)}" y="42" width="${nickW.toFixed(1)}" height="32" rx="16" fill="${chipBg}" stroke="${cardBorder}" stroke-width="1" />`,
      `<text x="${(rightCursor + nickW / 2).toFixed(1)}" y="58" text-anchor="middle" dominant-baseline="central" font-family="${MONO_FONT}" font-size="13.5" font-weight="600" fill="${p.textSecondary}">${escapeXml(nickLabel)}</text>`,
    );
  }

  // Hero KPI + pill + optional mode tag (includes en-dash `–` + tabular-nums width so coding_rhythm NEVER overlaps!)
  const heroFontSize = cardId === 'dev_profile' ? 35 : 43;
  const heroValText = truncateVisual(visual.heroValue, 22);
  const heroIsMono = /^[\d$€¥%.,+\-–—~/:×xKMBkmb\s]+$/.test(heroValText);
  const heroValW = estimateTextWidthPx(heroValText, heroFontSize, 700, heroIsMono, true);
  const heroPillText = truncateVisual(visual.heroPill, 34);
  const heroPillX = innerX + Math.ceil(heroValW) + 22;
  const heroPillW = heroPillText ? Math.min(360, Math.ceil(estimateTextWidthPx(heroPillText, 14.5, 600, false, true) + 28)) : 0;
  const modeTagW = visual.modeTag ? Math.max(76, Math.ceil(estimateTextWidthPx(visual.modeTag, 13.5, 600) + 28)) : 0;
  const maxPillRight = innerX + innerW - (modeTagW > 0 ? modeTagW + 16 : 0);
  const clampedHeroPillW = heroPillText ? Math.max(0, Math.min(heroPillW, maxPillRight - heroPillX)) : 0;

  const heroPillSvg = heroPillText && clampedHeroPillW >= 48
    ? [
        `<rect x="${heroPillX.toFixed(1)}" y="142" width="${clampedHeroPillW.toFixed(1)}" height="30" rx="15" fill="${visual.heroPillBg}" />`,
        `<text x="${(heroPillX + clampedHeroPillW / 2).toFixed(1)}" y="157" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="14" font-weight="600" style="font-variant-numeric:tabular-nums" fill="${visual.heroTint}">${escapeXml(heroPillText)}</text>`,
      ].join('')
    : '';
  const modeTagSvg = visual.modeTag
    ? (() => {
        const mx = innerX + innerW - modeTagW;
        return [
          `<rect x="${mx.toFixed(1)}" y="142" width="${modeTagW.toFixed(1)}" height="30" rx="10" fill="${chipBg}" stroke="${cardBorder}" stroke-width="1" />`,
          `<text x="${(mx + modeTagW / 2).toFixed(1)}" y="157" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="13.5" font-weight="600" fill="${p.textPrimary}">${escapeXml(visual.modeTag)}</text>`,
        ].join('');
      })()
    : '';

  // Persistent circular-dot Legend Row (single legend gets generous 76-unit allowance to prevent premature truncation)
  const legendParts: string[] = [];
  if (visual.heatmapScale) {
    const hs = visual.heatmapScale;
    let lx = innerX;
    legendParts.push(`<text x="${lx}" y="206" font-family="${SANS_FONT}" font-size="13.5" font-weight="500" fill="${p.textMuted}">${escapeXml(hs.lowLabel)}</text>`);
    lx += estimateTextWidthPx(hs.lowLabel, 13.5, 500) + 10;
    const opacities = [0, 0.28, 0.50, 0.74, 1.0];
    for (const op of opacities) {
      legendParts.push(`<rect x="${lx.toFixed(1)}" y="194" width="13" height="13" rx="3.5" fill="${op === 0 ? p.grid : hs.tint}" fill-opacity="${op === 0 ? 1 : op}" />`);
      lx += 17;
    }
    legendParts.push(`<text x="${(lx + 4).toFixed(1)}" y="206" font-family="${SANS_FONT}" font-size="13.5" font-weight="500" fill="${p.textMuted}">${escapeXml(hs.highLabel)}</text>`);
  } else if (visual.legendItems.length > 0) {
    let lx = innerX;
    const legendLimit = visual.legendItems.length === 1 ? 76 : 42;
    for (const item of visual.legendItems) {
      const lbl = truncateVisual(item.label, legendLimit);
      if (item.hollow) {
        legendParts.push(`<circle cx="${(lx + 5).toFixed(1)}" cy="201" r="4.5" fill="${p.surface}" stroke="${item.color}" stroke-width="2" />`);
      } else {
        legendParts.push(`<circle cx="${(lx + 5).toFixed(1)}" cy="201" r="5" fill="${item.color}" />`);
      }
      legendParts.push(`<text x="${(lx + 16).toFixed(1)}" y="206" font-family="${SANS_FONT}" font-size="14.5" font-weight="500" fill="${p.textSecondary}">${escapeXml(lbl)}</text>`);
      lx += 16 + estimateTextWidthPx(lbl, 14.5, 500) + 22;
    }
  } else if (visual.fallbackLegendText) {
    legendParts.push(`<text x="${innerX}" y="206" font-family="${SANS_FONT}" font-size="14.5" font-weight="500" fill="${p.textSecondary}">${escapeXml(truncateVisual(visual.fallbackLegendText, 110))}</text>`);
  }

  // Orthogonal 3-column metrics / highlights strip
  let metricsStripSvg = '';
  if (hasMetrics) {
    const stripDivY = 504;
    const colW = innerW / stripItems.length;
    const stripParts: string[] = [
      `<line x1="${innerX}" y1="${stripDivY}" x2="${innerX + innerW}" y2="${stripDivY}" stroke="${hairline}" stroke-width="1" />`,
    ];
    stripItems.forEach((m, idx) => {
      const cx = innerX + idx * colW;
      const textX = idx === 0 ? cx : cx + 22;
      if (idx > 0) {
        stripParts.push(`<line x1="${cx.toFixed(1)}" y1="${stripDivY + 18}" x2="${cx.toFixed(1)}" y2="${stripDivY + 98}" stroke="${hairline}" stroke-width="1" />`);
      }
      stripParts.push(`<text x="${textX.toFixed(1)}" y="${stripDivY + 34}" font-family="${SANS_FONT}" font-size="14.5" font-weight="500" fill="${p.textSecondary}">${escapeXml(truncateVisual(m.label, 24))}</text>`);
      stripParts.push(`<text x="${textX.toFixed(1)}" y="${stripDivY + 68}" font-family="${SANS_FONT}" font-size="${m.value.length > 14 ? 20 : 24}" font-weight="700" style="font-variant-numeric:tabular-nums" fill="${p.textPrimary}">${escapeXml(truncateVisual(m.value, 22))}</text>`);
      stripParts.push(`<text x="${textX.toFixed(1)}" y="${stripDivY + 94}" font-family="${SANS_FONT}" font-size="13.5" fill="${p.textMuted}">${escapeXml(truncateVisual(m.detail, 36))}</text>`);
    });
    metricsStripSvg = stripParts.join('');
  }

  // Upgraded Brand Footer (Dual-Arch Color Mark + 80x80 social-compression-proof QR quiet=3 + i18n trust note)
  const footerLineY = 644;
  const baseFooterNote = pt(
    report.meta.locale,
    'insights.poster.card_trust_line',
    isEn ? 'Computed locally by open-source GravityBox · Zero upload' : '由开源伴侣 GravityBox 纯本地核算 · 零上传',
  );
  const footerNote = report.data_availability === 'historical_only'
    ? `${baseFooterNote} · ${isEn ? 'Persisted history only' : '仅含历史账本'}`
    : baseFooterNote;
  const qrSize = 80;
  const qrX = width - padX - qrSize;
  const qrY = footerLineY + 18;
  const rightMetaX = showQrCode ? qrX - 20 : width - padX;
  const footerMeta = GRAVITYBOX_REPO_SHORT;

  const svg = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<defs>`,
    buildGravityArchDefs(uid),
    `<filter id="gb-card-shadow-${uid}" x="-4%" y="-4%" width="108%" height="114%">`,
    `<feDropShadow dx="0" dy="6" stdDeviation="14" flood-color="#000000" flood-opacity="${isDark ? '0.30' : '0.06'}" />`,
    `</filter>`,
    `<linearGradient id="gb-area-blue-${uid}" x1="0" y1="0" x2="0" y2="1">`,
    `<stop offset="0%" stop-color="${p.accent}" stop-opacity="0.24" />`,
    `<stop offset="100%" stop-color="${p.accent}" stop-opacity="0.01" />`,
    `</linearGradient>`,
    `<linearGradient id="gb-area-emerald-${uid}" x1="0" y1="0" x2="0" y2="1">`,
    `<stop offset="0%" stop-color="${p.emerald}" stop-opacity="0.24" />`,
    `<stop offset="100%" stop-color="${p.emerald}" stop-opacity="0.01" />`,
    `</linearGradient>`,
    `<linearGradient id="gb-area-amber-${uid}" x1="0" y1="0" x2="0" y2="1">`,
    `<stop offset="0%" stop-color="${p.amber}" stop-opacity="0.26" />`,
    `<stop offset="100%" stop-color="${p.amber}" stop-opacity="0.01" />`,
    `</linearGradient>`,
    `</defs>`,
    `<rect x="0" y="0" width="${width}" height="${height}" fill="${canvasBg}" />`,

    // Header
    `<text x="${padX}" y="56" font-family="${SANS_FONT}" font-size="29" font-weight="700" fill="${p.textPrimary}">${escapeXml(card.title)}</text>`,
    `<text x="${padX}" y="83" font-family="${SANS_FONT}" font-size="15.5" font-weight="400" fill="${p.textSecondary}">${escapeXml(truncateVisual(card.subtitle, 66))}</text>`,
    ...headerPills,

    // Single Unified Hero Card
    `<rect x="${cardX}" y="${cardY}" width="${cardW}" height="${cardH}" rx="22" fill="${cardFill}" stroke="${cardBorder}" stroke-width="1.2" filter="url(#gb-card-shadow-${uid})" />`,
    `<text x="${innerX}" y="170" font-family="${heroIsMono ? MONO_FONT : SANS_FONT}" font-size="${heroFontSize}" font-weight="700" style="font-variant-numeric:tabular-nums" fill="${p.textPrimary}">${escapeXml(heroValText)}</text>`,
    heroPillSvg,
    modeTagSvg,
    ...legendParts,
    visual.chartSvg,
    metricsStripSvg,

    // Refined Minimalist Colophon Footer (vertically centered against 80x80 QR)
    `<line x1="${padX}" y1="${footerLineY}" x2="${width - padX}" y2="${footerLineY}" stroke="${hairline}" stroke-width="1" />`,
    renderGravityArchMark({ x: padX, y: footerLineY + 34, size: 46, variant: 'color', uid, isDarkSurface: isDark }),
    `<text x="${padX + 58}" y="${footerLineY + 52}" font-family="${SANS_FONT}" font-size="17" font-weight="700" fill="${p.textPrimary}">GravityBox</text>`,
    `<circle cx="${padX + 62}" cy="${footerLineY + 72}" r="3.5" fill="${p.emerald}" />`,
    `<text x="${padX + 72}" y="${footerLineY + 76}" font-family="${SANS_FONT}" font-size="13.5" font-weight="500" fill="${p.textMuted}">${escapeXml(footerNote)}</text>`,
    `<text x="${rightMetaX}" y="${footerLineY + 62}" text-anchor="end" font-family="${MONO_FONT}" font-size="13" fill="${p.textMuted}">${escapeXml(footerMeta)}</text>`,
    showQrCode
      ? renderQrSvgGroup(GRAVITYBOX_REPO_URL, {
          x: qrX,
          y: qrY,
          boxSize: qrSize,
          bgColor: p.qrBg,
          fgColor: '#141923',
          accentColor: p.accent,
          radius: 13,
          quiet: 3,
          borderColor: isDark ? 'rgba(255,255,255,0.20)' : 'rgba(15,23,42,0.10)',
          isDarkSurface: isDark,
          uid,
        })
      : '',
    `</svg>`,
  ].join('');

  return {
    kind: 'card',
    width,
    height,
    svg,
    suggestedFilename: `gravitybox-insight-${cardId}-${report.meta.range}.png`,
  };
}

