import { renderQrSvgGroup } from '../qr-svg.js';
import type { InsightCardId, InsightsReport } from '../usage-insights.js';
import {
  GRAVITYBOX_REPO_SHORT,
  GRAVITYBOX_REPO_URL,
  type PosterRenderOptions,
  type PosterRenderResult,
} from './types.js';
import {
  escapeXml,
  estimateTextWidthPx,
  normalizeSvgRgbaAttributes,
  sanitizePosterNickname,
  truncateVisual,
} from './text-layout.js';
import {
  buildGravityArchDefs,
  createCardVisualColors,
  MONO_FONT,
  renderGravityArchMark,
  SANS_FONT,
  type CardExportSpec,
  type CardPosterPalette,
  type CardVisualLayout,
} from './card-primitives.js';
import {
  buildCacheHitVisual,
  buildComputeValueVisual,
  buildModelMixVisual,
  buildQuotaValueVisual,
} from './card-visual-value.js';
import {
  buildCodingRhythmVisual,
  buildDevProfileVisual,
  buildSessionDepthVisual,
  buildTokenVelocityVisual,
} from './card-visual-behavior.js';

function buildMinimalistCardVisual(
  cardId: InsightCardId,
  report: InsightsReport,
  subMode: number,
  x: number,
  y: number,
  w: number,
  h: number,
  p: CardPosterPalette,
  isDark: boolean,
  uid: string,
): CardExportSpec {
  const layout: CardVisualLayout = {
    x,
    y,
    w,
    h,
    p,
    isDark,
    isEn: report.meta.locale === 'en',
    uid,
    colors: createCardVisualColors(isDark),
  };

  if (cardId === 'compute_value') return buildComputeValueVisual(report, subMode, layout);
  if (cardId === 'model_mix') return buildModelMixVisual(report, subMode, layout);
  if (cardId === 'cache_hit') return buildCacheHitVisual(report, subMode, layout);
  if (cardId === 'coding_rhythm') return buildCodingRhythmVisual(report, subMode, layout);
  if (cardId === 'token_velocity') return buildTokenVelocityVisual(report, subMode, layout);
  if (cardId === 'session_depth') return buildSessionDepthVisual(report, subMode, layout);
  if (cardId === 'quota_value') return buildQuotaValueVisual(report, subMode, layout);
  return buildDevProfileVisual(report, layout);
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
  const p: CardPosterPalette = {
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
  // Expanded card height (550px) gives the chart extra breathing room while keeping a clean 110px centered footer band.
  const cardH = 550;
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
  const chartH = hasMetrics ? 286 : 392;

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
    const stripDivY = 530;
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

  // Clean Centered Brand Footer (official icon + GravityBox title + GitHub repo directly underneath)
  const footerTopY = cardY + cardH;
  const footerCenterY = Math.round(footerTopY + (height - footerTopY) / 2);
  const qrSize = 80;
  const qrX = width - padX - qrSize;
  const qrY = footerCenterY - Math.round(qrSize / 2);
  const footerMeta = report.data_availability === 'historical_only'
    ? `${GRAVITYBOX_REPO_SHORT} · ${isEn ? 'Persisted history only' : '仅含历史账本'}`
    : GRAVITYBOX_REPO_SHORT;
  const repoIconSize = 13.5;
  const repoIconGap = 6;
  const githubMarkPath = 'M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8z';
  const repoIconScale = repoIconSize / 16;
  const footerTextX = padX + 56;
  const repoBaselineY = footerCenterY + 18.5;
  const repoIconY = repoBaselineY - 11.2;
  const repoTextX = footerTextX + repoIconSize + repoIconGap;
  const repoMetaSvg = [
    `<g aria-label="GravityBox Repository">`,
    `<g transform="translate(${footerTextX.toFixed(1)}, ${repoIconY.toFixed(1)}) scale(${repoIconScale.toFixed(4)})"><path d="${githubMarkPath}" fill="${p.textMuted}" /></g>`,
    `<text x="${repoTextX.toFixed(1)}" y="${repoBaselineY.toFixed(1)}" font-family="${SANS_FONT}" font-size="13" font-weight="500" letter-spacing="-0.1" fill="${p.textMuted}">${escapeXml(footerMeta)}</text>`,
    `</g>`,
  ].join('');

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

    // Clean Centered Colophon Footer (vertically centered in the 110px band below the hero card)
    renderGravityArchMark({ x: padX, y: footerCenterY - 22, size: 44, variant: 'color', uid, isDarkSurface: isDark }),
    `<text x="${footerTextX}" y="${footerCenterY - 3}" font-family="${SANS_FONT}" font-size="16.5" font-weight="700" letter-spacing="-0.2" fill="${p.textPrimary}">GravityBox</text>`,
    repoMetaSvg,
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
    svg: normalizeSvgRgbaAttributes(svg),
    suggestedFilename: `gravitybox-insight-${cardId}-${report.meta.range}.png`,
  };
}
