import type { AnnualDailyActivityCell, AnnualMonthlyTopModel } from '../annual-report.js';
import type { SlideAtmosphere } from './types.js';
import { GRAVITY_ARCH_INNER_PATH, GRAVITY_ARCH_OUTER_PATH } from './types.js';
import { MONO_FONT, SANS_FONT, buildHeatmapLevels, getModelVisual } from './tokens.js';
import {
  escapeXml,
  fitFontSize,
  formatShortMonthLabel,
  sanitizePosterPublicModelLabel,
} from './text-layout.js';

export function renderArchMark(
  x: number,
  y: number,
  size: number,
  color: string,
  opacity = 1,
): string {
  const s = size / 100;
  return `<g transform="translate(${x.toFixed(1)},${y.toFixed(1)}) scale(${s.toFixed(4)})" opacity="${opacity}">
    <path d="${GRAVITY_ARCH_OUTER_PATH}" fill="${color}" />
    <path d="${GRAVITY_ARCH_INNER_PATH}" fill="${color}" opacity="0.62" />
  </g>`;
}

export function renderAtmosphereShell(
  width: number,
  height: number,
  atm: SlideAtmosphere,
  uid: string,
  bodySvg: string,
  extraDefs = '',
  withArcs = false,
): string {
  const arcs = withArcs
    ? `<g opacity="${atm.isDark ? '0.07' : '0.055'}" fill="none" stroke="${atm.textPrimary}" stroke-width="1">
        <circle cx="${(width * 0.88).toFixed(1)}" cy="${(Math.min(height, 1440) * 0.24).toFixed(1)}" r="360" />
        <circle cx="${(width * 0.88).toFixed(1)}" cy="${(Math.min(height, 1440) * 0.24).toFixed(1)}" r="490" stroke-dasharray="4 8" />
      </g>`
    : '';

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">
    <defs>
      <linearGradient id="${uid}-bg" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${atm.bgTop}" />
        <stop offset="52%" stop-color="${atm.bgMid}" />
        <stop offset="100%" stop-color="${atm.bgBottom}" />
      </linearGradient>
      <radialGradient id="${uid}-g1" cx="${atm.g1Cx}" cy="${atm.g1Cy}" r="58%">
        <stop offset="0%" stop-color="${atm.g1}" stop-opacity="${atm.g1Op}" />
        <stop offset="100%" stop-color="${atm.g1}" stop-opacity="0" />
      </radialGradient>
      <radialGradient id="${uid}-g2" cx="${atm.g2Cx}" cy="${atm.g2Cy}" r="52%">
        <stop offset="0%" stop-color="${atm.g2}" stop-opacity="${atm.g2Op}" />
        <stop offset="100%" stop-color="${atm.g2}" stop-opacity="0" />
      </radialGradient>
      ${extraDefs}
    </defs>
    <rect width="${width}" height="${height}" fill="url(#${uid}-bg)" />
    <rect width="${width}" height="${height}" fill="url(#${uid}-g1)" />
    <rect width="${width}" height="${height}" fill="url(#${uid}-g2)" />
    ${arcs}
    ${bodySvg}
  </svg>`;
}

export function renderEditorialMasthead(
  width: number,
  padX: number,
  y: number,
  tag: string,
  slideIdx: number,
  totalSlides: number,
  nickname: string,
  atm: SlideAtmosphere,
  _uid: string,
  hideProgressDots = false,
  _isAllTime = false,
): string {
  const nickPart = nickname
    ? `<text x="${width - padX - 38}" y="${y + 5}" text-anchor="end" font-family="${MONO_FONT}" font-size="18" font-weight="500" fill="${atm.textMuted}" letter-spacing="0.6">@${escapeXml(nickname)}</text>`
    : '';
  let progress = '';
  if (!hideProgressDots && totalSlides > 1) {
    const segW = 24;
    const gap = 7;
    const totW = totalSlides * segW + (totalSlides - 1) * gap;
    const sx = (width - totW) / 2;
    progress = Array.from({ length: totalSlides }, (_, i) => {
      const active = i === slideIdx;
      return `<rect x="${(sx + i * (segW + gap)).toFixed(1)}" y="${y - 3}" width="${segW}" height="${active ? 3.5 : 2}" rx="1.75" fill="${active ? atm.textPrimary : atm.borderStrong}" />`;
    }).join('');
  }
  const tagFs = fitFontSize(tag, nickname ? 410 : 540, 17, 13.5, 600, true);
  return `<g class="gb-anim-fade">
    <text x="${padX}" y="${y + 5}" font-family="${MONO_FONT}" font-size="${tagFs}" font-weight="600" fill="${atm.textPrimary}" letter-spacing="2.2">${escapeXml(tag)}</text>
    ${progress}
    ${nickPart}
    ${renderArchMark(width - padX - 24, y - 13, 24, atm.textPrimary, 0.8)}
    <line x1="${padX}" y1="${y + 24}" x2="${width - padX}" y2="${y + 24}" stroke="${atm.border}" stroke-width="1" />
  </g>`;
}

export function renderMinimalColophon(
  width: number,
  footerY: number,
  padX: number,
  atm: SlideAtmosphere,
  _uid: string,
  rightStamp: string,
): string {
  return `<g class="gb-anim-fade" aria-label="Minimal Colophon">
    <line x1="${padX}" y1="${footerY - 28}" x2="${width - padX}" y2="${footerY - 28}" stroke="${atm.border}" stroke-width="1" />
    ${renderArchMark(padX, footerY - 14, 22, atm.textPrimary, 0.78)}
    <text x="${padX + 30}" y="${footerY + 4}" font-family="${SANS_FONT}" font-size="18" font-weight="600" fill="${atm.textSecondary}" letter-spacing="0.2">GravityBox</text>
    <text x="${width - padX}" y="${footerY + 4}" text-anchor="end" font-family="${MONO_FONT}" font-size="16" font-weight="500" fill="${atm.textMuted}" letter-spacing="1.6">${escapeXml(rightStamp)}</text>
  </g>`;
}

export const HEATMAP_LEGEND_BLOCK_H = 68;

function parseUtcDayNumber(dateStr: string): { dayNum: number; dow: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr ?? '').trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const ms = Date.UTC(y, mo - 1, d);
  if (!Number.isFinite(ms)) return null;
  const dt = new Date(ms);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== mo || dt.getUTCDate() !== d) return null;
  return { dayNum: Math.floor(ms / 86_400_000), dow: dt.getUTCDay() };
}

function formatUtcDayNumber(dayNum: number): string {
  const dt = new Date(dayNum * 86_400_000);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function groupDailyActivityToWeeks(cells: AnnualDailyActivityCell[]): Array<Array<AnnualDailyActivityCell | null>> {
  if (!cells.length) return [];
  const byDayNum = new Map<number, AnnualDailyActivityCell>();
  let minDayNum = Infinity;
  let maxDayNum = -Infinity;
  for (const c of cells) {
    const parsed = parseUtcDayNumber(c.date);
    if (!parsed) continue;
    const prev = byDayNum.get(parsed.dayNum);
    if (!prev || c.level > prev.level || c.tokens > prev.tokens) {
      byDayNum.set(parsed.dayNum, c);
    }
    if (parsed.dayNum < minDayNum) minDayNum = parsed.dayNum;
    if (parsed.dayNum > maxDayNum) maxDayNum = parsed.dayNum;
  }
  if (!Number.isFinite(minDayNum) || !Number.isFinite(maxDayNum)) {
    // Fallback for malformed test fixtures with non-ISO date strings
    const weeks: Array<Array<AnnualDailyActivityCell | null>> = [];
    for (let i = 0; i < cells.length; i += 7) {
      const wk: Array<AnnualDailyActivityCell | null> = new Array(7).fill(null);
      for (let d = 0; d < 7 && i + d < cells.length; d++) wk[d] = cells[i + d]!;
      weeks.push(wk);
    }
    return weeks.length > 53 ? weeks.slice(weeks.length - 53) : weeks;
  }

  const firstDow = new Date(minDayNum * 86_400_000).getUTCDay();
  const anchorSunday = minDayNum - firstDow;
  const totalWeeks = Math.floor((maxDayNum - anchorSunday) / 7) + 1;
  const startWeekIdx = Math.max(0, totalWeeks - 53);
  const weeks: Array<Array<AnnualDailyActivityCell | null>> = [];

  for (let w = startWeekIdx; w < totalWeeks; w++) {
    const wk: Array<AnnualDailyActivityCell | null> = new Array(7).fill(null);
    const weekStartDay = anchorSunday + w * 7;
    for (let dow = 0; dow < 7; dow++) {
      const dayNum = weekStartDay + dow;
      const existing = byDayNum.get(dayNum);
      if (existing) {
        wk[dow] = existing;
      } else if (dayNum >= minDayNum && dayNum <= maxDayNum) {
        wk[dow] = { date: formatUtcDayNumber(dayNum), tokens: 0, requests: 0, level: 0 };
      }
    }
    weeks.push(wk);
  }
  return weeks;
}

export function renderAdaptiveHeatmap(
  cells: AnnualDailyActivityCell[],
  x: number,
  y: number,
  maxW: number,
  atm: SlideAtmosphere,
  isEn: boolean,
  accentOverride?: string,
  labelsMode: 'standard' | 'mobile' = 'standard',
): { svg: string; height: number } {
  const mobile = labelsMode === 'mobile';
  const weeks = groupDailyActivityToWeeks(cells);
  if (!weeks.length) {
    return {
      svg: `<text x="${(x + maxW / 2).toFixed(1)}" y="${(y + 52).toFixed(1)}" text-anchor="middle" font-family="${SANS_FONT}" font-size="18" fill="${mobile ? atm.textSecondary : atm.textMuted}">${isEn ? 'No daily activity yet' : '暂无每日活跃记录'}</text>`,
      height: 104,
    };
  }

  const levels = buildHeatmapLevels(accentOverride ?? atm.accent, atm.isDark);
  const numCols = weeks.length;
  const rawPitch = maxW / Math.max(numCols, 1);
  const pitch = Math.min(20, Math.max(12.5, rawPitch));
  const cell = Math.min(15, Math.max(9.5, pitch - 4));
  const gridW = numCols * pitch - (pitch - cell);
  const startX = x + Math.max(0, (maxW - gridW) / 2);

  const rects: string[] = [];
  const monthStarts: Array<{ m: number; x: number }> = [];
  let lastMonth = -1;

  weeks.forEach((wk, col) => {
    const first = wk.find(Boolean);
    if (first) {
      const trimmedDate = typeof first.date === 'string' ? first.date.trim() : '';
      const mon = Number(trimmedDate.slice(5, 7));
      if (Number.isFinite(mon) && mon >= 1 && mon <= 12 && mon !== lastMonth) {
        const labelMinRightPad = mobile ? 80 : isEn ? 32 : 30;
        const rawLx = startX + col * pitch;
        const lx = Math.min(rawLx, x + maxW - labelMinRightPad);
        if (monthStarts.length === 0 || lx - monthStarts[monthStarts.length - 1]!.x >= (mobile ? 125 : 52)) {
          monthStarts.push({ m: mon, x: lx });
        }
        lastMonth = mon;
      }
    }
    for (let r = 0; r < 7; r++) {
      const c = wk[r];
      if (!c) continue;
      const rx = startX + col * pitch;
      const ry = y + r * pitch;
      const lv = Math.max(0, Math.min(4, Math.round(c.level))) as 0 | 1 | 2 | 3 | 4;
      rects.push(
        `<rect x="${rx.toFixed(1)}" y="${ry.toFixed(1)}" width="${cell.toFixed(1)}" height="${cell.toFixed(1)}" rx="3" fill="${levels[lv]}" />`,
      );
    }
  });

  const gridH = 7 * pitch;
  const mNamesEn = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const labels = monthStarts.map(ms =>
    `<text x="${ms.x.toFixed(1)}" y="${(y + gridH + (mobile ? 41 : 26)).toFixed(1)}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${mobile ? 34 : 16}" font-weight="500" fill="${atm.textSecondary}">${isEn ? mNamesEn[ms.m - 1]! : `${ms.m}月`}</text>`,
  ).join('');

  // Dedicated legend row below month labels (ZERO overlap with Nov/Dec or swatches!)
  const legY = y + gridH + (mobile ? 90 : 56);
  const legRight = x + maxW;
  const rightWordW = mobile ? (isEn ? 97 : 48) : isEn ? 48 : 26;
  const size = mobile ? 22 : 13;
  const step = mobile ? 30 : 18;
  const swatchesEnd = legRight - rightWordW;
  const swatches = levels.map((col, i) =>
    `<rect x="${(swatchesEnd - size - (4 - i) * step).toFixed(1)}" y="${(legY - size + 1).toFixed(1)}" width="${size}" height="${size}" rx="3" fill="${col}" />`,
  ).join('');

  const svg = `<g class="gb-anim-fade">
    ${rects.join('')}
    ${labels}
    <text x="${(swatchesEnd - size - 4 * step - 10).toFixed(1)}" y="${legY.toFixed(1)}" text-anchor="end" font-family="${SANS_FONT}" font-size="${mobile ? 34 : 16}" fill="${mobile ? atm.textSecondary : atm.textMuted}">${isEn ? 'Less' : '低'}</text>
    ${swatches}
    <text x="${legRight.toFixed(1)}" y="${legY.toFixed(1)}" text-anchor="end" font-family="${SANS_FONT}" font-size="${mobile ? 34 : 16}" fill="${mobile ? atm.textSecondary : atm.textMuted}">${isEn ? 'More' : '高'}</text>
  </g>`;

  return { svg, height: Math.round(gridH + (mobile ? 105 : HEATMAP_LEGEND_BLOCK_H)) };
}

export interface EraSpan {
  startIdx: number;
  endIdx: number;
  startMonth: string;
  endMonth: string;
  model: string;
  color: string;
}

export function buildChronologicalEras(months: AnnualMonthlyTopModel[], isDark: boolean): EraSpan[] {
  const out: EraSpan[] = [];
  months.forEach((m, idx) => {
    const label = sanitizePosterPublicModelLabel(m.display_name || m.model, 'Custom Model');
    const col = getModelVisual(label, isDark, idx).color;
    const prev = out[out.length - 1];
    if (prev && prev.model === label) {
      prev.endIdx = idx;
      prev.endMonth = m.month;
    } else {
      out.push({ startIdx: idx, endIdx: idx, startMonth: m.month, endMonth: m.month, model: label, color: col });
    }
  });
  return out;
}

export function formatEraRangeLabel(startYyyyMm: string, endYyyyMm: string, isEn: boolean): string {
  const s = formatShortMonthLabel(startYyyyMm, isEn, false);
  const e = formatShortMonthLabel(endYyyyMm, isEn, false);
  if (s === e) return s;
  if (!isEn) return `${s.replace(/月$/, '')}–${e}`;
  return `${s}–${e}`;
}
