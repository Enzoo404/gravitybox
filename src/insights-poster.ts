import type { AnnualReport, AnnualReportSlide } from './annual-report.js';
import { renderQrSvgGroup } from './qr-svg.js';
import type {
  CacheHitCardData,
  CodingRhythmCardData,
  ComputeValueCardData,
  DevProfileCardData,
  InsightCardId,
  InsightsReport,
  ModelMixCardData,
  QuotaValueCardData,
  SessionDepthCardData,
  TokenVelocityCardData,
} from './usage-insights.js';

export type PosterTheme = 'dark' | 'light';
export type PosterKind = 'card' | 'annual_summary' | 'annual_long' | 'annual_pdf_pages';

export interface PosterRenderOptions {
  theme?: PosterTheme;
  showQrCode?: boolean;
  nickname?: string | null;
}

export interface PosterRenderResult {
  kind: PosterKind;
  width: number;
  height: number;
  svg?: string;
  pages?: string[];
  suggestedFilename: string;
}

export const GRAVITYBOX_REPO_URL = 'https://github.com/Enzoo404/gravitybox';
export const GRAVITYBOX_REPO_SHORT = 'github.com/Enzoo404/gravitybox';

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

const DARK_PALETTE: Palette = {
  bgTop: '#0B0E14',
  bgBottom: '#111622',
  surface: '#151B28',
  surfaceAlt: '#1B2333',
  border: 'rgba(255,255,255,0.08)',
  borderStrong: 'rgba(255,255,255,0.14)',
  grid: 'rgba(255,255,255,0.06)',
  textPrimary: '#F3F6FA',
  textSecondary: '#9AA7BD',
  textMuted: '#68768F',
  accent: '#4C9AFF',
  accentSoft: 'rgba(76,154,255,0.16)',
  emerald: '#2DD4BF',
  emeraldSoft: 'rgba(45,212,191,0.15)',
  amber: '#F59E0B',
  amberSoft: 'rgba(245,158,11,0.16)',
  violet: '#818CF8',
  chipBg: 'rgba(255,255,255,0.06)',
  qrBg: '#FFFFFF',
  qrFg: '#0B0E14',
};

const LIGHT_PALETTE: Palette = {
  bgTop: '#F5F7FA',
  bgBottom: '#EEF2F8',
  surface: '#FFFFFF',
  surfaceAlt: '#F8FAFC',
  border: 'rgba(15,23,42,0.08)',
  borderStrong: 'rgba(15,23,42,0.14)',
  grid: 'rgba(15,23,42,0.07)',
  textPrimary: '#0F172A',
  textSecondary: '#475569',
  textMuted: '#7B8AA3',
  accent: '#0066FF',
  accentSoft: 'rgba(0,102,255,0.10)',
  emerald: '#0D9488',
  emeraldSoft: 'rgba(13,148,136,0.10)',
  amber: '#D97706',
  amberSoft: 'rgba(217,119,6,0.12)',
  violet: '#6366F1',
  chipBg: 'rgba(15,23,42,0.05)',
  qrBg: '#FFFFFF',
  qrFg: '#0F172A',
};

const SANS_FONT = "-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'PingFang SC', 'Segoe UI', 'Microsoft YaHei', sans-serif";
const MONO_FONT = "'SF Mono', ui-monospace, 'Cascadia Mono', Menlo, Consolas, monospace";

export function escapeXml(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * 清洗用户可选手填署名：去除控制字符、限制 24 字符，并拦截形如邮箱的字符串防止无意泄露。
 */
export function sanitizePosterNickname(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\u0000-\u001F\u007F]/g, '').trim();
  if (!cleaned) return '';
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned)) return '';
  return cleaned.slice(0, 24);
}

function charVisualUnits(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  return code > 0x2e80 ? 2 : 1;
}

function truncateVisual(text: string, maxUnits: number): string {
  let units = 0;
  let out = '';
  for (const ch of text) {
    const u = charVisualUnits(ch);
    if (units + u > maxUnits) return `${out.trimEnd()}…`;
    units += u;
    out += ch;
  }
  return out;
}

const NO_LINE_START_PUNCT_RE = /^[。，、；：！？）》】」』.,!?:;)\]]$/;

function tokenizeForWrap(text: string): string[] {
  const tokens: string[] = [];
  let asciiBuf = '';
  const flushAscii = () => {
    if (asciiBuf) {
      tokens.push(asciiBuf);
      asciiBuf = '';
    }
  };
  for (const ch of text) {
    if (charVisualUnits(ch) === 1 && !/\s/.test(ch)) {
      asciiBuf += ch;
    } else {
      flushAscii();
      tokens.push(ch);
    }
  }
  flushAscii();
  return tokens;
}

function visualWidthOf(str: string): number {
  let u = 0;
  for (const ch of str) u += charVisualUnits(ch);
  return u;
}

function wrapVisualLines(text: string, maxUnitsPerLine: number, maxLines = 3): string[] {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const tokens = tokenizeForWrap(clean);
  const lines: string[] = [];
  let cur = '';
  let curUnits = 0;

  for (const tok of tokens) {
    if (tok === ' ') {
      if (cur.length > 0 && curUnits + 1 <= maxUnitsPerLine) {
        cur += ' ';
        curUnits += 1;
      }
      continue;
    }
    const w = visualWidthOf(tok);
    // Avoid orphan closing punctuation at the start of a new line
    if (NO_LINE_START_PUNCT_RE.test(tok) && cur.length > 0) {
      cur += tok;
      curUnits += w;
      continue;
    }
    if (curUnits + w > maxUnitsPerLine && cur.length > 0) {
      lines.push(cur.trimEnd());
      if (lines.length >= maxLines) {
        lines[maxLines - 1] = truncateVisual(lines[maxLines - 1]!, Math.max(4, maxUnitsPerLine - 1));
        return lines;
      }
      cur = tok;
      curUnits = w;
    } else {
      cur += tok;
      curUnits += w;
    }
  }
  if (cur.trim()) lines.push(cur.trim());
  return lines.slice(0, maxLines);
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2)}B`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(Math.round(tokens));
}

function formatUsd(usd: number): string {
  if (usd >= 1000) return `$${usd.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
  if (usd >= 100) return `$${usd.toFixed(1)}`;
  return `$${usd.toFixed(2)}`;
}

function getPalette(theme?: PosterTheme): Palette {
  return theme === 'light' ? LIGHT_PALETTE : DARK_PALETTE;
}

function renderBrandMark(x: number, y: number, size: number, p: Palette): string {
  const r = Math.round(size * 0.24);
  const cx = x + size / 2;
  const cy = y + size / 2;
  const ringR = size * 0.28;
  return [
    `<g>`,
    `<rect x="${x}" y="${y}" width="${size}" height="${size}" rx="${r}" fill="${p.accentSoft}" stroke="${p.accent}" stroke-width="1.5" />`,
    `<circle cx="${cx}" cy="${cy}" r="${ringR.toFixed(1)}" fill="none" stroke="${p.accent}" stroke-width="2.4" />`,
    `<circle cx="${(cx + ringR * 0.72).toFixed(1)}" cy="${(cy - ringR * 0.65).toFixed(1)}" r="${(size * 0.085).toFixed(1)}" fill="${p.emerald}" />`,
    `<circle cx="${cx}" cy="${cy}" r="${(size * 0.09).toFixed(1)}" fill="${p.accent}" />`,
    `</g>`,
  ].join('');
}

function renderFooterWatermark(options: {
  width: number;
  y: number;
  p: Palette;
  locale: string;
  showQrCode: boolean;
  dateCaption: string;
  pageBadge?: string;
}): string {
  const { width, y, p, locale, showQrCode, dateCaption, pageBadge } = options;
  const isEn = locale === 'en';
  const padX = 56;
  const qrSize = 78;
  const qrX = width - padX - qrSize;
  const qrY = y + 20;

  const badgeText = isEn ? '100% LOCAL · ZERO TELEMETRY' : '100% 本地核算 · 零遥测';
  const footerSub = `${GRAVITYBOX_REPO_SHORT}  ·  ${dateCaption}`;

  return [
    `<g aria-label="GravityBox Watermark">`,
    `<line x1="${padX}" y1="${y}" x2="${width - padX}" y2="${y}" stroke="${p.borderStrong}" stroke-width="1" />`,
    renderBrandMark(padX, y + 26, 44, p),
    `<text x="${padX + 58}" y="${y + 46}" font-family="${SANS_FONT}" font-size="20" font-weight="700" fill="${p.textPrimary}">GravityBox</text>`,
    `<rect x="${padX + 178}" y="${y + 28}" width="${isEn ? 210 : 178}" height="24" rx="12" fill="${p.emeraldSoft}" />`,
    `<text x="${padX + 190}" y="${y + 44}" font-family="${MONO_FONT}" font-size="11" font-weight="600" fill="${p.emerald}">${escapeXml(badgeText)}</text>`,
    `<text x="${padX + 58}" y="${y + 72}" font-family="${MONO_FONT}" font-size="13" fill="${p.textSecondary}">${escapeXml(footerSub)}</text>`,
    pageBadge
      ? `<text x="${showQrCode ? qrX - 24 : width - padX}" y="${y + 58}" text-anchor="end" font-family="${MONO_FONT}" font-size="14" font-weight="600" fill="${p.textMuted}">${escapeXml(pageBadge)}</text>`
      : '',
    showQrCode
      ? renderQrSvgGroup(GRAVITYBOX_REPO_URL, { x: qrX, y: qrY, boxSize: qrSize, bgColor: p.qrBg, fgColor: p.qrFg, radius: 10 })
      : '',
    `</g>`,
  ].join('');
}

function renderSvgShell(width: number, height: number, p: Palette, body: string): string {
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<defs>`,
    `<linearGradient id="gb-bg" x1="0" y1="0" x2="0.4" y2="1">`,
    `<stop offset="0%" stop-color="${p.bgTop}" />`,
    `<stop offset="100%" stop-color="${p.bgBottom}" />`,
    `</linearGradient>`,
    `<linearGradient id="gb-area-blue" x1="0" y1="0" x2="0" y2="1">`,
    `<stop offset="0%" stop-color="${p.accent}" stop-opacity="0.30" />`,
    `<stop offset="100%" stop-color="${p.accent}" stop-opacity="0.01" />`,
    `</linearGradient>`,
    `<linearGradient id="gb-area-emerald" x1="0" y1="0" x2="0" y2="1">`,
    `<stop offset="0%" stop-color="${p.emerald}" stop-opacity="0.28" />`,
    `<stop offset="100%" stop-color="${p.emerald}" stop-opacity="0.01" />`,
    `</linearGradient>`,
    `</defs>`,
    `<rect x="0" y="0" width="${width}" height="${height}" fill="url(#gb-bg)" />`,
    body,
    `</svg>`,
  ].join('');
}

// ============================================================================
// Card-specific high-craft SVG charts (968 x 430 chart canvas)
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
}): string {
  const { x, y, w, h, p, points, stroke, areaGradId, valueFormatter, referenceLine } = options;
  if (points.length === 0) {
    return `<text x="${x + w / 2}" y="${y + h / 2}" text-anchor="middle" font-family="${SANS_FONT}" font-size="16" fill="${p.textMuted}">—</text>`;
  }

  const padL = 66;
  const padR = 24;
  const padT = 28;
  const padB = 42;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const maxVal = Math.max(
    1,
    ...points.map(pt => pt.value),
    referenceLine ? referenceLine.value : 0,
  ) * 1.12;

  const coords = points.map((pt, idx) => {
    const px = points.length === 1 ? x + padL + plotW / 2 : x + padL + (idx / (points.length - 1)) * plotW;
    const py = y + padT + plotH - (Math.max(0, pt.value) / maxVal) * plotH;
    return { ...pt, px, py };
  });

  const gridLines: string[] = [];
  for (let i = 0; i <= 3; i++) {
    const gy = y + padT + (plotH * i) / 3;
    const gv = maxVal * (1 - i / 3);
    gridLines.push(`<line x1="${x + padL}" y1="${gy.toFixed(1)}" x2="${x + padL + plotW}" y2="${gy.toFixed(1)}" stroke="${p.grid}" stroke-width="1" />`);
    gridLines.push(`<text x="${x + padL - 10}" y="${(gy + 4).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12" fill="${p.textMuted}">${escapeXml(valueFormatter(gv))}</text>`);
  }

  const lineD = coords.map((pt, i) => `${i === 0 ? 'M' : 'L'}${pt.px.toFixed(1)} ${pt.py.toFixed(1)}`).join(' ');
  const areaD = coords.length >= 2
    ? `${lineD} L${coords[coords.length - 1]!.px.toFixed(1)} ${(y + padT + plotH).toFixed(1)} L${coords[0]!.px.toFixed(1)} ${(y + padT + plotH).toFixed(1)} Z`
    : '';

  const refSvg = referenceLine
    ? (() => {
        const ry = y + padT + plotH - (referenceLine.value / maxVal) * plotH;
        return [
          `<line x1="${x + padL}" y1="${ry.toFixed(1)}" x2="${x + padL + plotW}" y2="${ry.toFixed(1)}" stroke="${p.emerald}" stroke-width="1.2" stroke-dasharray="5 5" opacity="0.85" />`,
          `<text x="${x + padL + plotW}" y="${(ry - 6).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="11.5" fill="${p.emerald}">${escapeXml(referenceLine.label)}</text>`,
        ].join('');
      })()
    : '';

  const labelStep = Math.max(1, Math.ceil(coords.length / 6));
  const xLabels = coords
    .filter((_, i) => i === 0 || i === coords.length - 1 || i % labelStep === 0)
    .map(pt => `<text x="${pt.px.toFixed(1)}" y="${(y + h - 12).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="12" fill="${p.textMuted}">${escapeXml(pt.label)}</text>`)
    .join('');

  const dots = coords.length <= 24
    ? coords.map(pt =>
        pt.rough
          ? `<circle cx="${pt.px.toFixed(1)}" cy="${pt.py.toFixed(1)}" r="5" fill="${p.surface}" stroke="${p.amber}" stroke-width="2.2" />`
          : `<circle cx="${pt.px.toFixed(1)}" cy="${pt.py.toFixed(1)}" r="4.5" fill="${stroke}" stroke="${p.surface}" stroke-width="2" />`
      ).join('')
    : '';

  return [
    ...gridLines,
    refSvg,
    areaD ? `<path d="${areaD}" fill="url(#${areaGradId})" />` : '',
    coords.length >= 2 ? `<path d="${lineD}" fill="none" stroke="${stroke}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" />` : '',
    dots,
    xLabels,
  ].join('');
}

function renderCardVisual(cardId: InsightCardId, report: InsightsReport, x: number, y: number, w: number, h: number, p: Palette): string {
  const isEn = report.meta.locale === 'en';
  if (cardId === 'quota_value') {
    const data: QuotaValueCardData = report.cards.quota_value.data;
    const primary = data.series[0];
    if (!primary || primary.points.length === 0) {
      const msg = isEn ? 'Collecting live quota cycle samples (≥10% usage)' : '正在静默积累实时配额周期样本（需单周期消耗 ≥10%）';
      return `<text x="${x + w / 2}" y="${y + h / 2}" text-anchor="middle" font-family="${SANS_FONT}" font-size="18" fill="${p.textSecondary}">${escapeXml(msg)}</text>`;
    }
    return renderLineChartSvg({
      x, y, w, h, p,
      points: primary.points.map(pt => ({
        label: pt.date_label,
        value: pt.implied_full_usd ?? 0,
        rough: pt.is_rough,
      })),
      stroke: p.accent,
      areaGradId: 'gb-area-blue',
      valueFormatter: v => formatUsd(v),
      referenceLine: primary.avg_implied_full_usd !== null
        ? { value: primary.avg_implied_full_usd, label: `${isEn ? 'Avg' : '均值'} ${formatUsd(primary.avg_implied_full_usd)}` }
        : undefined,
    });
  }

  if (cardId === 'compute_value') {
    const data: ComputeValueCardData = report.cards.compute_value.data;
    const buckets = data.buckets.slice(-18);
    if (buckets.length === 0) return '';
    const padL = 66;
    const padR = 24;
    const padT = 36;
    const padB = 46;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const maxVal = Math.max(1, ...buckets.map(b => b.usd + b.cache_saved_usd)) * 1.12;
    const gap = Math.max(6, Math.floor(plotW / buckets.length * 0.25));
    const barW = Math.max(10, Math.floor((plotW - gap * (buckets.length - 1)) / buckets.length));
    const parts: string[] = [];

    // Legend
    parts.push(`<rect x="${x + padL}" y="${y + 8}" width="12" height="12" rx="3" fill="${p.accent}" />`);
    parts.push(`<text x="${x + padL + 18}" y="${y + 18}" font-family="${SANS_FONT}" font-size="13" fill="${p.textSecondary}">${isEn ? 'Equivalent API Spend' : '等效 API 消费'}</text>`);
    parts.push(`<rect x="${x + padL + 180}" y="${y + 8}" width="12" height="12" rx="3" fill="${p.emerald}" />`);
    parts.push(`<text x="${x + padL + 198}" y="${y + 18}" font-family="${SANS_FONT}" font-size="13" fill="${p.textSecondary}">${isEn ? 'Saved by Cache' : '缓存节省'}</text>`);

    for (let i = 0; i <= 3; i++) {
      const gy = y + padT + (plotH * i) / 3;
      const gv = maxVal * (1 - i / 3);
      parts.push(`<line x1="${x + padL}" y1="${gy.toFixed(1)}" x2="${x + padL + plotW}" y2="${gy.toFixed(1)}" stroke="${p.grid}" stroke-width="1" />`);
      parts.push(`<text x="${x + padL - 10}" y="${(gy + 4).toFixed(1)}" text-anchor="end" font-family="${MONO_FONT}" font-size="12" fill="${p.textMuted}">${escapeXml(formatUsd(gv))}</text>`);
    }

    const step = Math.max(1, Math.ceil(buckets.length / 6));
    buckets.forEach((b, idx) => {
      const bx = x + padL + idx * (barW + gap);
      const spendH = (b.usd / maxVal) * plotH;
      const savedH = (b.cache_saved_usd / maxVal) * plotH;
      const baseBottom = y + padT + plotH;
      if (spendH > 0.5) {
        parts.push(`<rect x="${bx.toFixed(1)}" y="${(baseBottom - spendH).toFixed(1)}" width="${barW}" height="${spendH.toFixed(1)}" rx="4" fill="${p.accent}" />`);
      }
      if (savedH > 0.5) {
        parts.push(`<rect x="${bx.toFixed(1)}" y="${(baseBottom - spendH - savedH - 2).toFixed(1)}" width="${barW}" height="${savedH.toFixed(1)}" rx="4" fill="${p.emerald}" opacity="0.88" />`);
      }
      if (idx === 0 || idx === buckets.length - 1 || idx % step === 0) {
        parts.push(`<text x="${(bx + barW / 2).toFixed(1)}" y="${(y + h - 12).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="11.5" fill="${p.textMuted}">${escapeXml(b.label)}</text>`);
      }
    });
    return parts.join('');
  }

  if (cardId === 'model_mix') {
    const data: ModelMixCardData = report.cards.model_mix.data;
    const rows = data.top_models.slice(0, 6);
    const colors = [p.accent, p.emerald, p.violet, p.amber, '#38BDF8', '#94A3B8'];
    const parts: string[] = [];
    const rowH = 52;
    const startY = y + 18;
    const barX = x + 28;
    const barW = w - 56;
    rows.forEach((m, i) => {
      const ry = startY + i * rowH;
      const fillW = Math.max(6, (m.share_pct / 100) * barW);
      const color = colors[i % colors.length]!;
      parts.push(`<text x="${barX}" y="${ry + 16}" font-family="${SANS_FONT}" font-size="15" font-weight="600" fill="${p.textPrimary}">${escapeXml(truncateVisual(m.display_name, 34))}</text>`);
      parts.push(`<text x="${barX + barW}" y="${ry + 16}" text-anchor="end" font-family="${MONO_FONT}" font-size="14" font-weight="600" fill="${p.textSecondary}">${m.share_pct}%  ·  ${formatCompactTokens(m.tokens)}</text>`);
      parts.push(`<rect x="${barX}" y="${ry + 25}" width="${barW}" height="10" rx="5" fill="${p.grid}" />`);
      parts.push(`<rect x="${barX}" y="${ry + 25}" width="${fillW.toFixed(1)}" height="10" rx="5" fill="${color}" />`);
    });
    // Effort summary pills along bottom
    const efforts = data.effort_breakdown.slice(0, 4);
    let px = barX;
    const py = y + h - 42;
    for (const ef of efforts) {
      const label = `${ef.effort.toUpperCase()} ${ef.share_pct}%`;
      const pillW = label.length * 8.5 + 24;
      if (px + pillW > x + w - 24) break;
      parts.push(`<rect x="${px.toFixed(1)}" y="${py}" width="${pillW.toFixed(1)}" height="28" rx="14" fill="${p.chipBg}" stroke="${p.border}" />`);
      parts.push(`<text x="${(px + pillW / 2).toFixed(1)}" y="${py + 18}" text-anchor="middle" font-family="${MONO_FONT}" font-size="12" font-weight="600" fill="${p.textSecondary}">${escapeXml(label)}</text>`);
      px += pillW + 10;
    }
    return parts.join('');
  }

  if (cardId === 'cache_hit') {
    const data: CacheHitCardData = report.cards.cache_hit.data;
    return renderLineChartSvg({
      x, y, w, h, p,
      points: data.buckets.map(b => ({ label: b.label, value: b.hit_rate_pct })),
      stroke: p.emerald,
      areaGradId: 'gb-area-emerald',
      valueFormatter: v => `${Math.round(v)}%`,
      referenceLine: { value: 75, label: isEn ? '75% High-Reuse Line' : '75% 高复用基线' },
    });
  }

  if (cardId === 'coding_rhythm') {
    const data: CodingRhythmCardData = report.cards.coding_rhythm.data;
    const dayLabels = isEn ? ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] : ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    const padL = 62;
    const padR = 24;
    const padT = 36;
    const cellGap = 6;
    const cellW = Math.floor((w - padL - padR - cellGap * 23) / 24);
    const cellH = Math.min(34, Math.floor((h - padT - 48 - cellGap * 6) / 7));
    let maxCell = 1;
    for (const row of data.heatmap_requests) {
      for (const v of row) if (v > maxCell) maxCell = v;
    }
    const parts: string[] = [];
    parts.push(`<text x="${x + padL}" y="${y + 20}" font-family="${SANS_FONT}" font-size="13" font-weight="600" fill="${p.textSecondary}">${isEn ? '7 × 24 Activity Heatmap (Local Time)' : '7 × 24 编码作息热力图（本地时间）'}</text>`);
    for (let dow = 0; dow < 7; dow++) {
      const cy = y + padT + dow * (cellH + cellGap);
      parts.push(`<text x="${x + padL - 12}" y="${cy + cellH * 0.68}" text-anchor="end" font-family="${SANS_FONT}" font-size="12" fill="${p.textMuted}">${dayLabels[dow]}</text>`);
      for (let hr = 0; hr < 24; hr++) {
        const cx = x + padL + hr * (cellW + cellGap);
        const val = data.heatmap_requests[dow]?.[hr] ?? 0;
        const ratio = val > 0 ? Math.min(1, val / maxCell) : 0;
        const opacity = ratio === 0 ? 0.08 : 0.22 + ratio * 0.78;
        const fill = ratio === 0 ? p.textMuted : p.accent;
        parts.push(`<rect x="${cx}" y="${cy}" width="${cellW}" height="${cellH}" rx="5" fill="${fill}" fill-opacity="${opacity.toFixed(2)}" />`);
      }
    }
    for (const hr of [0, 4, 8, 12, 16, 20, 23]) {
      const cx = x + padL + hr * (cellW + cellGap) + cellW / 2;
      const ly = y + padT + 7 * (cellH + cellGap) + 18;
      parts.push(`<text x="${cx.toFixed(1)}" y="${ly}" text-anchor="middle" font-family="${MONO_FONT}" font-size="12" fill="${p.textMuted}">${String(hr).padStart(2, '0')}:00</text>`);
    }
    return parts.join('');
  }

  if (cardId === 'token_velocity') {
    const data: TokenVelocityCardData = report.cards.token_velocity.data;
    const pts = data.buckets.filter(b => b.avg_tps !== null).map(b => ({ label: b.label, value: b.avg_tps! }));
    return renderLineChartSvg({
      x, y, w, h, p,
      points: pts,
      stroke: p.accent,
      areaGradId: 'gb-area-blue',
      valueFormatter: v => `${Math.round(v)}`,
      referenceLine: data.avg_tps !== null
        ? { value: data.avg_tps, label: `${isEn ? 'Weighted Avg' : '加权均值'} ${data.avg_tps} tok/s` }
        : undefined,
    });
  }

  if (cardId === 'session_depth') {
    const data: SessionDepthCardData = report.cards.session_depth.data;
    const labels: Record<string, string> = isEn
      ? { short: 'Short (1–3 turns)', medium: 'Medium (4–12 turns)', long: 'Long (13–30 turns)', deep: 'Deep (31+ turns)' }
      : { short: '短对话（1–3 轮）', medium: '中对话（4–12 轮）', long: '长对话（13–30 轮）', deep: '深度会话（31+ 轮）' };
    const barX = x + 32;
    const barW = w - 64;
    const parts: string[] = [];
    data.distribution.forEach((b, i) => {
      const ry = y + 26 + i * 68;
      const fillW = Math.max(6, (b.share_pct / 100) * barW);
      const color = i === 3 ? p.emerald : i === 2 ? p.accent : p.violet;
      parts.push(`<text x="${barX}" y="${ry + 16}" font-family="${SANS_FONT}" font-size="15" font-weight="600" fill="${p.textPrimary}">${escapeXml(labels[b.id] ?? b.id)}</text>`);
      parts.push(`<text x="${barX + barW}" y="${ry + 16}" text-anchor="end" font-family="${MONO_FONT}" font-size="14" fill="${p.textSecondary}">${b.sessions} (${b.share_pct}%)</text>`);
      parts.push(`<rect x="${barX}" y="${ry + 26}" width="${barW}" height="14" rx="7" fill="${p.grid}" />`);
      parts.push(`<rect x="${barX}" y="${ry + 26}" width="${fillW.toFixed(1)}" height="14" rx="7" fill="${color}" />`);
    });
    // Local vs SSH bar
    const envY = y + h - 82;
    const env = data.environment_share;
    const localW = Math.max(0, (env.local_share_pct / 100) * barW);
    parts.push(`<text x="${barX}" y="${envY}" font-family="${SANS_FONT}" font-size="14" font-weight="600" fill="${p.textSecondary}">${isEn ? `Local ${env.local_share_pct}%  ·  SSH Remote ${env.ssh_share_pct}%` : `本机 ${env.local_share_pct}%  ·  SSH 远端 ${env.ssh_share_pct}%`}</text>`);
    parts.push(`<rect x="${barX}" y="${envY + 14}" width="${barW}" height="14" rx="7" fill="${p.emerald}" />`);
    if (localW > 0) {
      parts.push(`<rect x="${barX}" y="${envY + 14}" width="${localW.toFixed(1)}" height="14" rx="7" fill="${p.accent}" />`);
    }
    return parts.join('');
  }

  // dev_profile: 2x3 geek highlight cards
  const profile: DevProfileCardData = report.cards.dev_profile.data;
  const cols = 3;
  const gapX = 18;
  const gapY = 18;
  const pad = 20;
  const tileW = Math.floor((w - pad * 2 - gapX * (cols - 1)) / cols);
  const tileH = 152;
  const parts: string[] = [];

  // Traits row
  let tx = x + pad;
  const ty = y + 14;
  for (const trait of profile.traits.slice(0, 4)) {
    const label = truncateVisual(trait, 24);
    const pillW = Math.min(260, label.length * 10 + 30);
    if (tx + pillW > x + w - pad) break;
    parts.push(`<rect x="${tx.toFixed(1)}" y="${ty}" width="${pillW.toFixed(1)}" height="32" rx="16" fill="${p.accentSoft}" />`);
    parts.push(`<text x="${(tx + pillW / 2).toFixed(1)}" y="${ty + 21}" text-anchor="middle" font-family="${SANS_FONT}" font-size="13" font-weight="600" fill="${p.accent}">${escapeXml(label)}</text>`);
    tx += pillW + 10;
  }

  profile.highlights.slice(0, 6).forEach((hl, i) => {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const hx = x + pad + col * (tileW + gapX);
    const hy = y + 66 + row * (tileH + gapY);
    parts.push(`<rect x="${hx}" y="${hy}" width="${tileW}" height="${tileH}" rx="18" fill="${p.surfaceAlt}" stroke="${p.border}" />`);
    parts.push(`<text x="${hx + 22}" y="${hy + 38}" font-family="${SANS_FONT}" font-size="14" font-weight="600" fill="${p.textSecondary}">${escapeXml(hl.label)}</text>`);
    parts.push(`<text x="${hx + 22}" y="${hy + 94}" font-family="${MONO_FONT}" font-size="34" font-weight="700" fill="${p.textPrimary}">${escapeXml(truncateVisual(hl.value, 14))}</text>`);
    parts.push(`<text x="${hx + 22}" y="${hy + 126}" font-family="${SANS_FONT}" font-size="13.5" fill="${p.textMuted}">${escapeXml(truncateVisual(hl.detail, 26))}</text>`);
  });
  return parts.join('');
}

// ============================================================================
// 1. Single Insight Card Poster (1080 x 1350)
// ============================================================================

export function renderInsightCardPosterSvg(
  report: InsightsReport,
  cardId: InsightCardId,
  options: PosterRenderOptions = {},
): PosterRenderResult {
  const width = 1080;
  const height = 1350;
  const p = getPalette(options.theme);
  const showQrCode = options.showQrCode !== false;
  const nickname = sanitizePosterNickname(options.nickname);
  const card = report.cards[cardId];
  const isEn = report.meta.locale === 'en';
  const rangeLabel = report.meta.range === 'all' ? (isEn ? 'ALL TIME' : '全部历史') : report.meta.range.toUpperCase();
  const dateCaption = report.meta.actual_start_date && report.meta.actual_end_date
    ? `${report.meta.actual_start_date} – ${report.meta.actual_end_date}`
    : (report.meta.end_date ?? '');

  const padX = 56;
  const innerW = width - padX * 2;
  const narrativeLines = card.narrative.slice(0, 3);
  const narrativeBlocks: string[] = [];
  let ny = 972;
  for (const item of narrativeLines) {
    const wrapped = wrapVisualLines(item, 86, 2);
    narrativeBlocks.push(`<circle cx="${padX + 26}" cy="${ny - 6}" r="4" fill="${p.accent}" />`);
    wrapped.forEach((line, idx) => {
      narrativeBlocks.push(`<text x="${padX + 44}" y="${ny + idx * 28}" font-family="${SANS_FONT}" font-size="18" fill="${p.textPrimary}">${escapeXml(line)}</text>`);
    });
    ny += wrapped.length * 28 + 18;
  }

  const body = [
    // Top eyebrow + optional nickname
    `<text x="${padX}" y="84" font-family="${MONO_FONT}" font-size="14" font-weight="600" letter-spacing="1.5" fill="${p.accent}">GRAVITYBOX INSIGHTS  ·  ${escapeXml(rangeLabel)}</text>`,
    nickname
      ? `<text x="${width - padX}" y="84" text-anchor="end" font-family="${MONO_FONT}" font-size="15" font-weight="600" fill="${p.textSecondary}">@${escapeXml(nickname)}</text>`
      : '',
    // Title & Subtitle
    `<text x="${padX}" y="152" font-family="${SANS_FONT}" font-size="48" font-weight="700" fill="${p.textPrimary}">${escapeXml(card.title)}</text>`,
    `<text x="${padX}" y="192" font-family="${SANS_FONT}" font-size="20" fill="${p.textSecondary}">${escapeXml(truncateVisual(card.subtitle, 64))}</text>`,

    // KPI hero strip
    `<rect x="${padX}" y="226" width="${innerW}" height="156" rx="24" fill="${p.surface}" stroke="${p.border}" />`,
    `<text x="${padX + 34}" y="308" font-family="${MONO_FONT}" font-size="56" font-weight="700" fill="${p.textPrimary}">${escapeXml(truncateVisual(card.headline_value, 22))}</text>`,
    card.headline_unit
      ? `<text x="${width - padX - 34}" y="294" text-anchor="end" font-family="${MONO_FONT}" font-size="18" font-weight="600" fill="${p.emerald}">${escapeXml(truncateVisual(card.headline_unit, 26))}</text>`
      : '',
    `<text x="${padX + 34}" y="352" font-family="${SANS_FONT}" font-size="18" fill="${p.textSecondary}">${escapeXml(truncateVisual(card.summary_line, 66))}</text>`,

    // Main chart container
    `<rect x="${padX}" y="408" width="${innerW}" height="466" rx="24" fill="${p.surface}" stroke="${p.border}" />`,
    renderCardVisual(cardId, report, padX + 12, 424, innerW - 24, 434, p),

    // Narrative card
    `<rect x="${padX}" y="900" width="${innerW}" height="278" rx="24" fill="${p.surface}" stroke="${p.border}" />`,
    `<text x="${padX + 26}" y="932" font-family="${MONO_FONT}" font-size="12.5" font-weight="600" letter-spacing="1.2" fill="${p.textMuted}">${isEn ? 'LOCAL ANALYSIS' : '本地数据解析'}</text>`,
    ...narrativeBlocks,

    // Watermark footer (non-removable)
    renderFooterWatermark({ width, y: 1212, p, locale: report.meta.locale, showQrCode, dateCaption }),
  ].join('');

  return {
    kind: 'card',
    width,
    height,
    svg: renderSvgShell(width, height, p, body),
    suggestedFilename: `gravitybox-insight-${cardId}-${report.meta.range}.png`,
  };
}

// ============================================================================
// 2. Annual Report Single Summary Poster (1080 x 1440, 3:4)
// ============================================================================

export function renderAnnualSummaryPosterSvg(
  annual: AnnualReport,
  options: PosterRenderOptions = {},
): PosterRenderResult {
  const width = 1080;
  const height = 1440;
  const p = getPalette(options.theme);
  const showQrCode = options.showQrCode !== false;
  const nickname = sanitizePosterNickname(options.nickname);
  const isEn = annual.locale === 'en';
  const padX = 56;
  const innerW = width - padX * 2;
  const dateCaption = annual.coverage.start_date && annual.coverage.end_date
    ? `${annual.coverage.start_date} – ${annual.coverage.end_date} (${annual.coverage.covered_days}${isEn ? 'd' : '天'})`
    : annual.period_label;

  const rhythmSlide = annual.slides.find(s => s.id === 'coding_rhythm');
  const hourly = Array.isArray(rhythmSlide?.data?.hourly_requests)
    ? (rhythmSlide!.data.hourly_requests as number[])
    : new Array<number>(24).fill(0);
  const maxHr = Math.max(1, ...hourly);

  // 24h mini rhythm strip
  const stripX = padX + 32;
  const stripY = 1138;
  const stripW = innerW - 64;
  const stripH = 82;
  const barGap = 8;
  const barW = Math.floor((stripW - barGap * 23) / 24);
  const hourBars = hourly.map((v, hr) => {
    const bh = Math.max(6, Math.round((v / maxHr) * stripH));
    const bx = stripX + hr * (barW + barGap);
    const by = stripY + stripH - bh;
    const isPeak = v === maxHr && v > 0;
    return `<rect x="${bx}" y="${by}" width="${barW}" height="${bh}" rx="4" fill="${isPeak ? p.emerald : p.accent}" opacity="${v > 0 ? (isPeak ? '1' : '0.68') : '0.14'}" />`;
  }).join('');

  // 2x3 highlights grid
  const cols = 3;
  const gap = 18;
  const tileW = Math.floor((innerW - gap * (cols - 1)) / cols);
  const tileH = 166;
  const tiles = annual.profile.highlights.slice(0, 6).map((hl, i) => {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const tx = padX + col * (tileW + gap);
    const ty = 626 + row * (tileH + gap);
    return [
      `<rect x="${tx}" y="${ty}" width="${tileW}" height="${tileH}" rx="22" fill="${p.surface}" stroke="${p.border}" />`,
      `<text x="${tx + 24}" y="${ty + 40}" font-family="${SANS_FONT}" font-size="15" font-weight="600" fill="${p.textSecondary}">${escapeXml(hl.label)}</text>`,
      `<text x="${tx + 24}" y="${ty + 102}" font-family="${MONO_FONT}" font-size="38" font-weight="700" fill="${p.textPrimary}">${escapeXml(truncateVisual(hl.value, 14))}</text>`,
      `<text x="${tx + 24}" y="${ty + 138}" font-family="${SANS_FONT}" font-size="14" fill="${p.textMuted}">${escapeXml(truncateVisual(hl.detail, 26))}</text>`,
    ].join('');
  }).join('');

  // Trait pills
  let pillX = padX + 36;
  const pillY = 516;
  const traitPills = annual.profile.traits.slice(0, 4).map(trait => {
    const label = truncateVisual(trait, 24);
    const pw = Math.min(240, label.length * 9.5 + 32);
    if (pillX + pw > width - padX - 24) return '';
    const svg = [
      `<rect x="${pillX.toFixed(1)}" y="${pillY}" width="${pw.toFixed(1)}" height="34" rx="17" fill="${p.accentSoft}" />`,
      `<text x="${(pillX + pw / 2).toFixed(1)}" y="${pillY + 22}" text-anchor="middle" font-family="${SANS_FONT}" font-size="14" font-weight="600" fill="${p.accent}">${escapeXml(label)}</text>`,
    ].join('');
    pillX += pw + 10;
    return svg;
  }).join('');

  const taglineLines = wrapVisualLines(annual.profile.archetype_tagline, 66, 2);

  const body = [
    `<text x="${padX}" y="86" font-family="${MONO_FONT}" font-size="15" font-weight="600" letter-spacing="1.6" fill="${p.accent}">${escapeXml(annual.period_label)}  ·  ANTIGRAVITY YEAR IN REVIEW</text>`,
    nickname
      ? `<text x="${width - padX}" y="86" text-anchor="end" font-family="${MONO_FONT}" font-size="16" font-weight="600" fill="${p.textSecondary}">@${escapeXml(nickname)}</text>`
      : '',
    `<text x="${padX}" y="154" font-family="${SANS_FONT}" font-size="50" font-weight="700" fill="${p.textPrimary}">${escapeXml(isEn ? `${annual.period_label} Developer Report` : `${annual.period_label} · Antigravity 年度报告`)}</text>`,
    `<text x="${padX}" y="196" font-family="${MONO_FONT}" font-size="16" fill="${p.textSecondary}">${escapeXml(isEn ? `Local Ledger Coverage: ${dateCaption}` : `本地账本覆盖：${dateCaption}`)}</text>`,

    // Archetype hero card
    `<rect x="${padX}" y="238" width="${innerW}" height="352" rx="28" fill="${p.surface}" stroke="${p.borderStrong}" />`,
    `<text x="${padX + 36}" y="290" font-family="${MONO_FONT}" font-size="13" font-weight="600" letter-spacing="1.4" fill="${p.emerald}">${isEn ? 'DEV ARCHETYPE' : '年度开发画像'}</text>`,
    `<text x="${padX + 36}" y="376" font-family="${SANS_FONT}" font-size="60" font-weight="700" fill="${p.textPrimary}">${escapeXml(annual.profile.archetype_title)}</text>`,
    ...taglineLines.map((ln, idx) => `<text x="${padX + 36}" y="${434 + idx * 34}" font-family="${SANS_FONT}" font-size="22" fill="${p.textSecondary}">${escapeXml(ln)}</text>`),
    traitPills,

    // 2x3 Highlights
    tiles,

    // 24h Rhythm footer card
    `<rect x="${padX}" y="1006" width="${innerW}" height="260" rx="24" fill="${p.surface}" stroke="${p.border}" />`,
    `<text x="${padX + 32}" y="1048" font-family="${MONO_FONT}" font-size="13" font-weight="600" letter-spacing="1.2" fill="${p.textMuted}">${isEn ? '24H CODING RHYTHM' : '24 小时编码节律'}</text>`,
    `<text x="${padX + 32}" y="1086" font-family="${SANS_FONT}" font-size="20" font-weight="600" fill="${p.textPrimary}">${escapeXml(rhythmSlide?.headline_value ?? '—')}  ·  ${escapeXml(rhythmSlide?.headline_unit ?? '')}</text>`,
    hourBars,
    `<text x="${stripX}" y="${stripY + stripH + 24}" font-family="${MONO_FONT}" font-size="12" fill="${p.textMuted}">00:00</text>`,
    `<text x="${stripX + stripW / 2}" y="${stripY + stripH + 24}" text-anchor="middle" font-family="${MONO_FONT}" font-size="12" fill="${p.textMuted}">12:00</text>`,
    `<text x="${stripX + stripW}" y="${stripY + stripH + 24}" text-anchor="end" font-family="${MONO_FONT}" font-size="12" fill="${p.textMuted}">23:00</text>`,

    renderFooterWatermark({ width, y: 1300, p, locale: annual.locale, showQrCode, dateCaption }),
  ].join('');

  return {
    kind: 'annual_summary',
    width,
    height,
    svg: renderSvgShell(width, height, p, body),
    suggestedFilename: `gravitybox-annual-${annual.period_label.toLowerCase()}-summary.png`,
  };
}

// ============================================================================
// 3. Annual Report Long Poster (1080 x dynamic height) & 4. 7-Page PDF SVGs
// ============================================================================

function renderSlideSectionBlock(slide: AnnualReportSlide, x: number, y: number, w: number, h: number, p: Palette): string {
  const bullets = slide.bullets.slice(0, 3);
  const bulletParts: string[] = [];
  let by = y + 236;
  for (const b of bullets) {
    const lines = wrapVisualLines(b, 84, 2);
    bulletParts.push(`<circle cx="${x + 36}" cy="${by - 6}" r="4" fill="${p.emerald}" />`);
    lines.forEach((ln, idx) => {
      bulletParts.push(`<text x="${x + 54}" y="${by + idx * 28}" font-family="${SANS_FONT}" font-size="18" fill="${p.textPrimary}">${escapeXml(ln)}</text>`);
    });
    by += lines.length * 28 + 14;
  }

  return [
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="24" fill="${p.surface}" stroke="${p.border}" />`,
    `<text x="${x + 34}" y="${y + 44}" font-family="${MONO_FONT}" font-size="13" font-weight="600" letter-spacing="1.4" fill="${p.accent}">${String(slide.index + 1).padStart(2, '0')}  ·  ${escapeXml(slide.eyebrow)}</text>`,
    `<text x="${x + 34}" y="${y + 90}" font-family="${SANS_FONT}" font-size="30" font-weight="700" fill="${p.textPrimary}">${escapeXml(slide.title)}</text>`,
    `<text x="${x + 34}" y="${y + 160}" font-family="${MONO_FONT}" font-size="48" font-weight="700" fill="${p.textPrimary}">${escapeXml(truncateVisual(slide.headline_value, 22))}</text>`,
    slide.headline_unit
      ? `<text x="${x + w - 34}" y="${y + 150}" text-anchor="end" font-family="${MONO_FONT}" font-size="18" font-weight="600" fill="${p.emerald}">${escapeXml(truncateVisual(slide.headline_unit, 26))}</text>`
      : '',
    `<text x="${x + 34}" y="${y + 196}" font-family="${SANS_FONT}" font-size="18" fill="${p.textSecondary}">${escapeXml(truncateVisual(slide.caption, 66))}</text>`,
    ...bulletParts,
  ].join('');
}

export function renderAnnualLongPosterSvg(
  annual: AnnualReport,
  options: PosterRenderOptions = {},
): PosterRenderResult {
  const width = 1080;
  const padX = 56;
  const innerW = width - padX * 2;
  const p = getPalette(options.theme);
  const showQrCode = options.showQrCode !== false;
  const nickname = sanitizePosterNickname(options.nickname);
  const isEn = annual.locale === 'en';
  const dateCaption = annual.coverage.start_date && annual.coverage.end_date
    ? `${annual.coverage.start_date} – ${annual.coverage.end_date}`
    : annual.period_label;

  const sectionH = 382;
  const gap = 24;
  let curY = 236;
  const sections: string[] = [];
  for (const slide of annual.slides) {
    sections.push(renderSlideSectionBlock(slide, padX, curY, innerW, sectionH, p));
    curY += sectionH + gap;
  }

  const footerY = curY + 12;
  const height = footerY + 144;

  const body = [
    `<text x="${padX}" y="86" font-family="${MONO_FONT}" font-size="15" font-weight="600" letter-spacing="1.6" fill="${p.accent}">${escapeXml(annual.period_label)}  ·  ANTIGRAVITY YEAR IN REVIEW</text>`,
    nickname
      ? `<text x="${width - padX}" y="86" text-anchor="end" font-family="${MONO_FONT}" font-size="16" font-weight="600" fill="${p.textSecondary}">@${escapeXml(nickname)}</text>`
      : '',
    `<text x="${padX}" y="152" font-family="${SANS_FONT}" font-size="48" font-weight="700" fill="${p.textPrimary}">${escapeXml(isEn ? `${annual.period_label} Full Developer Archive` : `${annual.period_label} · Antigravity 年度长图档案`)}</text>`,
    `<text x="${padX}" y="194" font-family="${MONO_FONT}" font-size="16" fill="${p.textSecondary}">${escapeXml(isEn ? `Local Ledger Coverage: ${dateCaption}` : `本地账本覆盖：${dateCaption}`)}</text>`,
    ...sections,
    renderFooterWatermark({ width, y: footerY, p, locale: annual.locale, showQrCode, dateCaption }),
  ].join('');

  return {
    kind: 'annual_long',
    width,
    height,
    svg: renderSvgShell(width, height, p, body),
    suggestedFilename: `gravitybox-annual-${annual.period_label.toLowerCase()}-full.png`,
  };
}

export function renderAnnualPdfPageSvgs(
  annual: AnnualReport,
  options: PosterRenderOptions = {},
): PosterRenderResult {
  const width = 1080;
  const height = 1440;
  const padX = 56;
  const innerW = width - padX * 2;
  const p = getPalette(options.theme);
  const nickname = sanitizePosterNickname(options.nickname);
  const totalPages = annual.slides.length;
  const dateCaption = annual.coverage.start_date && annual.coverage.end_date
    ? `${annual.coverage.start_date} – ${annual.coverage.end_date}`
    : annual.period_label;

  const pages = annual.slides.map((slide, idx) => {
    const isLast = idx === totalPages - 1;
    if (isLast) {
      return renderAnnualSummaryPosterSvg(annual, options).svg!;
    }
    const pageBadge = `${String(idx + 1).padStart(2, '0')} / ${String(totalPages).padStart(2, '0')}`;
    const captionLines = wrapVisualLines(slide.caption, 66, 2);
    const bulletItems: string[] = [];
    let by = 786;
    for (const b of slide.bullets.slice(0, 4)) {
      const wrapped = wrapVisualLines(b, 74, 2);
      bulletItems.push(`<circle cx="${padX + 34}" cy="${by - 8}" r="5" fill="${p.emerald}" />`);
      wrapped.forEach((ln, lIdx) => {
        bulletItems.push(`<text x="${padX + 56}" y="${by + lIdx * 34}" font-family="${SANS_FONT}" font-size="22" fill="${p.textPrimary}">${escapeXml(ln)}</text>`);
      });
      by += wrapped.length * 34 + 26;
    }

    const body = [
      `<text x="${padX}" y="94" font-family="${MONO_FONT}" font-size="15" font-weight="600" letter-spacing="1.8" fill="${p.accent}">${escapeXml(slide.eyebrow)}</text>`,
      nickname
        ? `<text x="${width - padX}" y="94" text-anchor="end" font-family="${MONO_FONT}" font-size="16" font-weight="600" fill="${p.textSecondary}">@${escapeXml(nickname)}</text>`
        : '',
      `<text x="${padX}" y="176" font-family="${SANS_FONT}" font-size="52" font-weight="700" fill="${p.textPrimary}">${escapeXml(slide.title)}</text>`,

      `<rect x="${padX}" y="246" width="${innerW}" height="432" rx="30" fill="${p.surface}" stroke="${p.borderStrong}" />`,
      `<text x="${padX + 44}" y="424" font-family="${MONO_FONT}" font-size="92" font-weight="700" fill="${p.textPrimary}">${escapeXml(truncateVisual(slide.headline_value, 18))}</text>`,
      slide.headline_unit
        ? `<text x="${padX + 44}" y="492" font-family="${MONO_FONT}" font-size="26" font-weight="600" fill="${p.emerald}">${escapeXml(truncateVisual(slide.headline_unit, 32))}</text>`
        : '',
      ...captionLines.map((ln, lIdx) => `<text x="${padX + 44}" y="${568 + lIdx * 34}" font-family="${SANS_FONT}" font-size="23" fill="${p.textSecondary}">${escapeXml(ln)}</text>`),

      `<rect x="${padX}" y="716" width="${innerW}" height="528" rx="28" fill="${p.surface}" stroke="${p.border}" />`,
      ...bulletItems,

      renderFooterWatermark({
        width,
        y: 1296,
        p,
        locale: annual.locale,
        showQrCode: false,
        dateCaption,
        pageBadge,
      }),
    ].join('');
    return renderSvgShell(width, height, p, body);
  });

  return {
    kind: 'annual_pdf_pages',
    width,
    height,
    pages,
    suggestedFilename: `gravitybox-annual-${annual.period_label.toLowerCase()}.pdf`,
  };
}
