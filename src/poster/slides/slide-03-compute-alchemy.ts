import {
  formatHumanMonth,
  type AnnualReport,
} from '../../annual-report.js';
import type { AnnualSlideRenderContext } from '../types.js';
import {
  MONO_FONT,
  NUM_STYLE,
  SANS_FONT,
} from '../tokens.js';
import {
  escapeXml,
  estimateTextWidthPx,
  fitAndTruncate,
  fitFontSize,
  formatCompactTokens,
  formatShortMonthLabel,
  formatUsd,
} from '../text-layout.js';
import { renderGlassRect } from '../primitives.js';
import { layoutFlexColumn, type FlexColumnResult } from '../layout.js';

interface ComputeMonthEntry {
  month: string;
  usd: number;
  cache_saved_usd: number;
  gross_usd: number;
  tokens: number;
  cached_tokens?: number;
  prompt_tokens?: number;
  pricing_status?: 'full' | 'partial' | 'unpriced' | 'empty';
}

// ---- Content-first vertical budget for Ch.03 (see layout.ts) -------------------------------
const CONTENT_TOP = 300;
const HERO_H = 268;
const HERO_CAP = 14;
const CHART_TOP_CHROME = 112; // card title + legend + peak pill headroom
const CHART_BOT_CHROME = 86; // month labels + footnote + pad
const CHART_PLOT_BASE = 528;
const CHART_PLOT_CAP = 260;
const FOOT_H = 224;
const FOOT_CAP = 18;

export interface Slide03LayoutPlan {
  hasSeries: boolean;
  stack: FlexColumnResult;
}

export function planSlide03Layout(
  annual: AnnualReport,
  ctx: Pick<AnnualSlideRenderContext, 'footerY'>,
  opts?: { hasSeries?: boolean },
): Slide03LayoutPlan {
  const slide = annual.slides.find(s => s.id === 'compute_alchemy');
  const sData = (slide?.data ?? {}) as Record<string, unknown>;
  const monthly = Array.isArray(sData.monthly) ? (sData.monthly as ComputeMonthEntry[]) : [];
  const hasSeries = opts?.hasSeries ?? (annual.has_data && monthly.length > 0);

  const chartBase = hasSeries ? CHART_TOP_CHROME + CHART_PLOT_BASE + CHART_BOT_CHROME : 440;
  const chartCap = hasSeries ? CHART_PLOT_CAP : 200;

  const stack = layoutFlexColumn(
    CONTENT_TOP,
    ctx.footerY - 24,
    [
      { h: HERO_H, cap: HERO_CAP },
      { h: chartBase, cap: chartCap },
      { h: FOOT_H, cap: FOOT_CAP },
    ],
    [
      { base: 28, cap: 22 },
      { base: 26, cap: 20 },
    ],
  );
  return { hasSeries, stack };
}

export function renderSlide03ComputeAlchemy(annual: AnnualReport, ctx: AnnualSlideRenderContext): string {
  const { width, padX, innerW, isEn, hideCost, atm, uid, extraDefs } = ctx;
  const slide = annual.slides.find(s => s.id === 'compute_alchemy');
  const sData = (slide?.data ?? {}) as Record<string, unknown>;

  const pricingCoverage = annual.totals.pricing_coverage;
  const isUnpriced = pricingCoverage === 'unpriced';
  const isPartialPricing = pricingCoverage === 'partial';
  const pricedTokenPct = Math.round(annual.totals.priced_token_pct ?? 0);
  const netUsd = annual.totals.total_usd;
  const savedUsd = annual.totals.total_cache_saved_usd;
  const grossUsd = annual.totals.total_gross_usd;
  const isNegativeSave = !hideCost && !isUnpriced && savedUsd < 0;
  const isPositiveSave = !hideCost && !isUnpriced && savedUsd > 0;
  const useTokenChart = hideCost || isUnpriced;

  const hitPct = Number(annual.totals.overall_cache_hit_pct ?? 0);
  const savePct = Number(annual.totals.cache_save_pct ?? 0);
  const compRatio = annual.totals.cache_compression_ratio;
  const cachedTokens = Number(annual.totals.total_cached_tokens ?? sData.total_cached_tokens ?? 0);
  const freshTokens = Math.max(0, Number(annual.totals.total_tokens ?? 0) - cachedTokens);
  const bestCacheMonth = (sData.best_cache_month ?? null) as { month: string; rate_pct: number } | null;
  const monthly = Array.isArray(sData.monthly) ? (sData.monthly as ComputeMonthEntry[]) : [];

  const eyebrowY = 136;
  const eyebrow = isEn ? 'CACHE ALCHEMY' : '缓存炼金奇迹';
  const title = hideCost
    ? (isEn ? 'The Compound Power of Reuse' : '上下文复用的算力复利')
    : isUnpriced
      ? (isEn ? 'Your Context Reuse Ledger' : '上下文复用的算力账本')
      : isPositiveSave
        ? (isEn ? 'The Compound Power of Cache' : '上下文复用的复利奇迹')
        : (isEn ? 'Your Compute Value Ledger' : '上下文复用的算力账本');

  const hitOfTen = Math.min(9, Math.max(1, Math.round(hitPct / 10)));
  const physicalLever = !annual.has_data
    ? (isEn ? 'Prompt cache reuse telemetry will appear once coding begins' : '开始编码后自动核算上下文缓存复用复利')
    : hitPct >= 10
      ? (isEn
          ? `${hitOfTen} of every 10 context tokens hit cache directly — zero recomputation`
          : `每输入 10 份上下文，约 ${hitOfTen} 份直接命中缓存免重算`)
      : (isEn
          ? `${hitPct}% prompt cache hit rate across ${annual.totals.total_requests.toLocaleString('en-US')} exchanges`
          : `综合上下文缓存命中率 ${hitPct}%，记录每一次长上下文演进`);

  const eyebrowRight = !annual.has_data
    ? ''
    : monthly.length > 0
      ? (isEn ? `${monthly.length} ACTIVE ${monthly.length === 1 ? 'MONTH' : 'MONTHS'}` : `${monthly.length} 个活跃月轨迹`)
      : (isEn ? `${hitPct}% CACHE HIT` : `缓存命中 ${hitPct}%`);

  const header = [
    `<g class="gb-anim-rise">`,
    `<text x="${padX}" y="${eyebrowY}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="20" font-weight="700" letter-spacing="${isEn ? '2.0' : '1.0'}" fill="${atm.accent}">${escapeXml(eyebrow)}</text>`,
    eyebrowRight
      ? `<text x="${padX + innerW}" y="${eyebrowY}" text-anchor="end" font-family="${isEn ? MONO_FONT : SANS_FONT}" style="${NUM_STYLE}" font-size="17.5" font-weight="600" fill="${atm.textMuted}">${escapeXml(eyebrowRight)}</text>`
      : '',
    `<text x="${padX}" y="${eyebrowY + 70}" font-family="${SANS_FONT}" font-size="${fitFontSize(title, innerW, 62, 38, 900)}" font-weight="900" letter-spacing="${isEn ? '-1.2' : '-0.9'}" fill="${atm.textPrimary}">${escapeXml(title)}</text>`,
    `<text x="${padX}" y="${eyebrowY + 126}" font-family="${SANS_FONT}" font-size="${fitFontSize(physicalLever, innerW, 29, 18, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(physicalLever)}</text>`,
    `</g>`,
  ].join('');

  const netBlue = atm.isDark ? '#60A5FA' : '#2563EB';
  const warnAmber = atm.isDark ? '#FBBF24' : '#B45309';

  const plan = planSlide03Layout(annual, ctx, { hasSeries: annual.has_data && monthly.length > 0 });
  const { stack } = plan;

  // ---- Block 0: Top Open Editorial Hero Number ---------------------------------------------
  const heroY = stack.y[0]!;

  let mainVal: string;
  let mainLabel: string;
  let mainColor = atm.accent;
  let pillTxt: string | null = null;
  let rightTopLbl: string;
  let rightTopVal: string;
  let barLeftMeta: string;
  let barRightMeta: string;
  let netFrac: number;

  if (!annual.has_data) {
    mainVal = '—';
    mainLabel = hideCost
      ? (isEn ? 'PROMPT CACHE HIT RATE' : '综合上下文缓存命中率')
      : (isEn ? 'COMPUTE & CACHE VALUE' : '算力与缓存价值');
    rightTopLbl = isEn ? 'Fresh Input' : '新输入上下文';
    rightTopVal = '0';
    netFrac = 0.5;
    barLeftMeta = isEn ? 'No data yet' : '暂无记录';
    barRightMeta = '—';
  } else if (hideCost) {
    mainVal = `${hitPct}%`;
    mainLabel = isEn ? 'PROMPT CACHE HIT RATE' : '综合上下文缓存命中率';
    pillTxt = compRatio && compRatio >= 1.1
      ? (isEn ? `${compRatio}× Reuse Leverage` : `算力复用杠杆 ${compRatio}×`)
      : null;
    rightTopLbl = isEn ? 'Fresh Input' : '新输入上下文';
    rightTopVal = formatCompactTokens(freshTokens);
    netFrac = Math.max(0.06, Math.min(0.94, 1 - hitPct / 100));
    barLeftMeta = isEn ? `FRESH INPUT ${Math.round(netFrac * 100)}%` : `新输入上下文 ${Math.round(netFrac * 100)}%`;
    barRightMeta = isEn ? `CACHED REUSE ${Math.round(hitPct)}%` : `缓存命中复用 ${Math.round(hitPct)}%`;
  } else if (isUnpriced) {
    mainVal = isEn ? 'Unpriced' : '未计价';
    mainLabel = isEn ? 'API LIST PRICING STATUS' : '公开费率计价状态';
    mainColor = atm.textPrimary;
    pillTxt = isEn ? `${hitPct}% Cache Hit` : `缓存命中率 ${hitPct}%`;
    rightTopLbl = isEn ? 'Fresh Input' : '新输入上下文';
    rightTopVal = formatCompactTokens(freshTokens);
    netFrac = Math.max(0.06, Math.min(0.94, 1 - hitPct / 100));
    barLeftMeta = isEn ? `FRESH INPUT ${Math.round(netFrac * 100)}%` : `新输入上下文 ${Math.round(netFrac * 100)}%`;
    barRightMeta = isEn ? `CACHED REUSE ${Math.round(hitPct)}%` : `缓存命中复用 ${Math.round(hitPct)}%`;
  } else if (isNegativeSave) {
    mainVal = formatUsd(netUsd);
    mainLabel = isEn ? 'API-EQUIV. COMPUTE' : '缓存后等效算力（API 等效价）';
    mainColor = netBlue;
    pillTxt = isEn
      ? `Cache Write Net Cost +${formatUsd(Math.abs(savedUsd))}`
      : `缓存净溢价 +${formatUsd(Math.abs(savedUsd))}`;
    rightTopLbl = isEn ? 'Cache Net Cost' : '缓存净溢价';
    rightTopVal = `+${formatUsd(Math.abs(savedUsd))}`;
    netFrac = 0.85;
    barLeftMeta = isEn
      ? `Before Cache ${formatUsd(grossUsd)}`
      : `缓存前原价 ${formatUsd(grossUsd)}`;
    barRightMeta = isEn
      ? `Cache Write Net Cost (${savePct.toFixed(1)}%)`
      : `缓存净溢价（${savePct.toFixed(1)}%）`;
  } else if (isPositiveSave) {
    mainVal = formatUsd(savedUsd);
    mainLabel = isEn ? 'SAVED BY PROMPT CACHE (API-EQUIV.)' : '缓存累计省下（API 等效价）';
    pillTxt = compRatio && compRatio >= 1.2
      ? (isEn ? `≈ 1/${compRatio} of list price · ${compRatio}× leverage` : `压缩至原价 1/${compRatio} · ${compRatio}× 杠杆`)
      : (isEn ? `COST REDUCED -${Math.round(savePct)}%` : `综合降本 -${Math.round(savePct)}%`);
    rightTopLbl = isEn ? 'After Cache' : '缓存后等效';
    rightTopVal = formatUsd(netUsd);
    netFrac = grossUsd > 0 ? Math.max(0.06, Math.min(0.94, netUsd / grossUsd)) : 0.2;
    barLeftMeta = isEn
      ? `Before Cache ${formatUsd(grossUsd)} · Net ${Math.round(netFrac * 100)}%`
      : `缓存前原价 ${formatUsd(grossUsd)} · 缓存后仅占 ${Math.round(netFrac * 100)}%`;
    barRightMeta = isEn ? `COST REDUCED -${Math.round(savePct)}%` : `综合降本 -${Math.round(savePct)}%`;
  } else {
    mainVal = formatUsd(netUsd);
    mainLabel = isEn ? 'API-EQUIV. COMPUTE' : '等效算力价值（API 等效价）';
    pillTxt = isEn ? `${hitPct}% Cache Hit` : `缓存命中率 ${hitPct}%`;
    rightTopLbl = isEn ? 'Fresh Input' : '新输入上下文';
    rightTopVal = formatCompactTokens(freshTokens);
    netFrac = Math.max(0.06, Math.min(0.94, 1 - hitPct / 100));
    barLeftMeta = isEn ? `Before Cache ${formatUsd(grossUsd)}` : `缓存前原价 ${formatUsd(grossUsd)}`;
    barRightMeta = isEn ? `CACHE HIT ${hitPct}%` : `缓存命中 ${hitPct}%`;
  }

  const pillColor = isNegativeSave ? warnAmber : atm.accent;
  const pillBg = isNegativeSave
    ? (atm.isDark ? 'rgba(251,191,36,0.16)' : 'rgba(180,83,9,0.10)')
    : atm.soft;
  const labelEstW = Math.ceil(estimateTextWidthPx(mainLabel, 18.5, 700, isEn));
  const maxPillW = Math.max(180, innerW - labelEstW - 24);
  const pillFitted = pillTxt ? fitAndTruncate(pillTxt, maxPillW - 30, 17, 14.5, 700) : null;
  const pillW = pillFitted ? Math.min(maxPillW, Math.ceil(estimateTextWidthPx(pillFitted.text, pillFitted.fs, 700) + 32)) : 0;
  const rightTopFs = fitFontSize(rightTopVal, 260, 50, 28, 800);
  const rightTopEstW = Math.max(180, Math.ceil(estimateTextWidthPx(rightTopVal, rightTopFs, 800)));
  const mainFs = fitFontSize(mainVal, innerW - rightTopEstW - 32, 110, 52, 900);
  const barY = heroY + 190;
  const netBarW = Math.round(innerW * netFrac);
  const heroTopLineY = Math.round(heroY) + 0.5;

  const heroZone = [
    `<g class="gb-anim-rise">`,
    `<line x1="${padX}" y1="${heroTopLineY}" x2="${padX + innerW}" y2="${heroTopLineY}" stroke="${atm.borderStrong}" stroke-width="1" opacity="0.72" />`,
    `<text x="${padX}" y="${(heroY + 38).toFixed(1)}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="18.5" font-weight="700" letter-spacing="${isEn ? '1.6' : '0.8'}" fill="${isNegativeSave ? warnAmber : atm.accent}">${escapeXml(mainLabel)}</text>`,
    pillFitted
      ? `<rect x="${padX + innerW - pillW}" y="${(heroY + 16).toFixed(1)}" width="${pillW}" height="34" rx="17" fill="${pillBg}" /><text x="${(padX + innerW - pillW / 2).toFixed(1)}" y="${(heroY + 33).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="${pillFitted.fs}" font-weight="700" fill="${pillColor}">${escapeXml(pillFitted.text)}</text>`
      : '',
    `<text x="${padX}" y="${(heroY + 150).toFixed(1)}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${mainFs}" font-weight="900" letter-spacing="-2.8" fill="${mainColor}">${escapeXml(mainVal)}</text>`,
    `<text x="${padX + innerW}" y="${(heroY + 102).toFixed(1)}" text-anchor="end" font-family="${SANS_FONT}" font-size="18.5" font-weight="600" fill="${atm.textMuted}">${escapeXml(rightTopLbl)}</text>`,
    `<text x="${padX + innerW}" y="${(heroY + 152).toFixed(1)}" text-anchor="end" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${rightTopFs}" font-weight="800" letter-spacing="-1.2" fill="${isNegativeSave ? warnAmber : netBlue}">${escapeXml(rightTopVal)}</text>`,
    `<rect x="${padX}" y="${barY.toFixed(1)}" width="${innerW}" height="18" rx="9" fill="${atm.track}" />`,
    `<rect x="${padX}" y="${barY.toFixed(1)}" width="${innerW}" height="18" rx="9" fill="${isNegativeSave ? warnAmber : atm.accent}" fill-opacity="0.34" />`,
    `<rect x="${padX}" y="${barY.toFixed(1)}" width="${netBarW}" height="18" rx="9" fill="${netBlue}" />`,
    `<text x="${padX}" y="${(barY + 42).toFixed(1)}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="18.5" font-weight="600" fill="${atm.textSecondary}">${escapeXml(barLeftMeta)}</text>`,
    `<text x="${padX + innerW}" y="${(barY + 42).toFixed(1)}" text-anchor="end" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="19" font-weight="700" fill="${isNegativeSave ? warnAmber : atm.accent}">${escapeXml(barRightMeta)}</text>`,
    `</g>`,
  ].join('');

  // ---- Block 1: Anti-Distortion Dual-Layer Mountain Skyline (Content-First) ----------------
  const chartY = stack.y[1]!;
  const chartH = stack.h[1]!;
  const plotL = padX + 36;
  const plotR = padX + innerW - 36;
  const plotW = plotR - plotL;
  const plotT = chartY + CHART_TOP_CHROME;
  const plotB = chartY + chartH - CHART_BOT_CHROME;
  const plotH = Math.max(120, plotB - plotT);

  const metricOf = (m: ComputeMonthEntry): number => {
    if (useTokenChart) return Math.max(0, m.tokens || 0);
    if (m.pricing_status === 'unpriced' || m.pricing_status === 'empty') return 0;
    return Math.max(0, m.usd + Math.max(0, m.cache_saved_usd));
  };
  const baseOf = (m: ComputeMonthEntry): number => {
    if (useTokenChart) {
      const cached = Math.max(0, m.cached_tokens ?? Math.round((m.tokens || 0) * (hitPct / 100)));
      return Math.max(0, (m.tokens || 0) - cached);
    }
    if (m.pricing_status === 'unpriced' || m.pricing_status === 'empty') return 0;
    return Math.max(0, m.usd);
  };

  let peakIdx = -1;
  let peakVal = 0;
  monthly.forEach((m, i) => {
    const v = metricOf(m);
    if (v > peakVal) {
      peakVal = v;
      peakIdx = i;
    }
  });
  const safePeak = Math.max(1e-6, peakVal);
  const mapY = (v: number): number => plotB - Math.pow(Math.max(0, v) / safePeak, 0.62) * (plotH * 0.92);

  // Readable 25/50/75/100% dashed reference gridlines + solid baseline (eliminates hollow sky voids)
  const refGridStroke = atm.isDark ? 'rgba(255,255,255,0.12)' : 'rgba(15,23,42,0.14)';
  const guides = [0, 0.25, 0.5, 0.75, 1]
    .map(ratio => {
      const gy = Math.round(plotB - ratio * (plotH * 0.92)) + 0.5;
      return `<line x1="${plotL}" y1="${gy}" x2="${plotR}" y2="${gy}" stroke="${ratio === 0 ? atm.borderStrong : refGridStroke}" stroke-width="${ratio === 0 ? 1.3 : 1}"${ratio === 0 ? '' : ' stroke-dasharray="4 6"'} />`;
    })
    .join('');

  let chartInterior = '';
  if (monthly.length > 0 && peakVal > 0) {
    const colGap = monthly.length > 8 ? 14 : monthly.length >= 5 ? 18 : 26;
    const maxColW = monthly.length > 8 ? 60 : monthly.length >= 5 ? 86 : 78;
    const colW = Math.min(maxColW, Math.max(22, Math.floor((plotW - colGap * Math.max(0, monthly.length - 1)) / monthly.length)));
    const totW = monthly.length * colW + Math.max(0, monthly.length - 1) * colGap;
    const sx = plotL + Math.round((plotW - totW) / 2);

    const topPts = monthly.map((m, i) => [sx + i * (colW + colGap) + colW / 2, mapY(metricOf(m))] as [number, number]);
    let areaPath = '';
    if (topPts.length >= 2) {
      let d = `M${topPts[0]![0].toFixed(1)} ${topPts[0]![1].toFixed(1)}`;
      for (let i = 0; i < topPts.length - 1; i++) {
        const [x1, y1] = topPts[i]!;
        const [x2, y2] = topPts[i + 1]!;
        const mx = (x1 + x2) / 2;
        d += ` C${mx.toFixed(1)} ${y1.toFixed(1)} ${mx.toFixed(1)} ${y2.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      }
      extraDefs.push(
        `<linearGradient id="mtn-${uid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${atm.accent}" stop-opacity="${atm.isDark ? '0.22' : '0.14'}"/><stop offset="100%" stop-color="${atm.accent}" stop-opacity="0.01"/></linearGradient>`,
      );
      areaPath = `<path class="gb-anim-fade" d="${d} L${topPts[topPts.length - 1]![0].toFixed(1)} ${plotB} L${topPts[0]![0].toFixed(1)} ${plotB} Z" fill="url(#mtn-${uid})" />`;
    }

    const bars = monthly
      .map((m, i) => {
        const bx = sx + i * (colW + colGap);
        const mv = metricOf(m);
        const isUnpricedMonth = !useTokenChart && (m.pricing_status === 'unpriced' || m.pricing_status === 'empty');
        const monthLbl = m.month
          ? formatShortMonthLabel(m.month, isEn, monthly.length >= 9)
          : String(i + 1).padStart(2, '0');
        if (isUnpricedMonth || mv <= 0) {
          return [
            `<rect x="${bx}" y="${(plotB - 14).toFixed(1)}" width="${colW}" height="14" rx="5" fill="none" stroke="${atm.textMuted}" stroke-opacity="0.45" stroke-width="1.2" stroke-dasharray="3 3" />`,
            `<text x="${(bx + colW / 2).toFixed(1)}" y="${(plotB + 28).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="16.5" font-weight="600" fill="${atm.textMuted}">${escapeXml(monthLbl)}</text>`,
          ].join('');
        }
        const topY = mapY(mv);
        const totalH = Math.max(12, plotB - topY);
        const baseRatio = Math.min(1, Math.max(0, baseOf(m) / Math.max(1e-6, mv)));
        const netH = Math.max(6, Math.round(totalH * baseRatio));
        const savH = Math.max(0, totalH - netH - 2);
        const isPk = i === peakIdx;
        const pkTxt = useTokenChart ? formatCompactTokens(m.tokens) : formatUsd(mv);
        const pkW = Math.max(88, Math.ceil(estimateTextWidthPx(pkTxt, 17, 800) + 28));
        const pkX = Math.max(plotL + pkW / 2, Math.min(plotR - pkW / 2, bx + colW / 2));
        const pkY = Math.max(chartY + 72, topY - 40);
        return [
          `<g class="gb-anim-bar" style="--i:${i}">`,
          `<rect x="${bx}" y="${(plotB - netH).toFixed(1)}" width="${colW}" height="${netH}" rx="7" fill="${netBlue}" />`,
          savH >= 4
            ? `<rect x="${bx}" y="${topY.toFixed(1)}" width="${colW}" height="${savH}" rx="7" fill="${atm.accent}" opacity="${isPk ? '1' : '0.84'}" />`
            : '',
          `</g>`,
          isPk
            ? `<rect class="gb-anim-pop" x="${(pkX - pkW / 2).toFixed(1)}" y="${pkY.toFixed(1)}" width="${pkW}" height="32" rx="16" fill="${atm.accent}" /><text class="gb-anim-pop" x="${pkX.toFixed(1)}" y="${(pkY + 16).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="16.5" font-weight="800" fill="${atm.isDark ? '#041414' : '#FFFFFF'}">${escapeXml(pkTxt)}</text>`
            : '',
          `<text x="${(bx + colW / 2).toFixed(1)}" y="${(plotB + 28).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="16.5" font-weight="${isPk ? 800 : 600}" fill="${isPk ? atm.textPrimary : atm.textMuted}">${escapeXml(monthLbl)}</text>`,
        ].join('');
      })
      .join('');

    chartInterior = guides + areaPath + bars;
  } else {
    chartInterior = `${guides}<text x="${width / 2}" y="${((plotT + plotB) / 2).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="20" font-weight="600" fill="${atm.textMuted}">${escapeXml(isEn ? 'No monthly compute series yet' : '暂无月度算力曲线数据')}</text>`;
  }

  let footnote: string;
  if (hideCost) {
    footnote = isEn
      ? 'Pure local prompt-cache reuse telemetry · dollar estimates hidden'
      : '仅展示本地真实上下文复用与吞吐规模 · 已隐藏等效金额';
  } else if (isUnpriced) {
    footnote = isEn
      ? 'Unpriced model(s) · showing local context volume instead of API list estimates'
      : '当前模型未配置公开 API 费率，已切换为本地上下文复用吞吐视图';
  } else if (isPartialPricing) {
    footnote = isEn
      ? `${pricedTokenPct}% priced coverage · estimated at public API list rates · not an actual bill`
      : `已计价覆盖 ${pricedTokenPct}% · 按各模型公开 API 费率折算的等效价，非实际账单`;
  } else {
    footnote = isEn
      ? 'Estimated at public API list rates · not an actual bill'
      : '按各模型公开 API 费率折算的等效价，仅供参考，非实际账单';
  }

  const chartTitle = useTokenChart
    ? (isEn ? 'Monthly Context Reuse & Volume' : '月度算力与缓存复用轨迹')
    : (isEn ? 'Monthly Compute & Cache Savings' : '月度算力与缓存省下');

  // Dynamic right-aligned legend avoids hardcoded coordinate collisions across zh/en
  const leg1Lbl = useTokenChart ? (isEn ? 'Fresh' : '新输入') : (isEn ? 'After' : '缓存后');
  const leg2Lbl = useTokenChart ? (isEn ? 'Reused' : '复用') : (isEn ? 'Saved' : '省下');
  const leg2W = Math.ceil(estimateTextWidthPx(leg2Lbl, 17, 600));
  const leg1W = Math.ceil(estimateTextWidthPx(leg1Lbl, 17, 600));
  const leg2TextX = plotR - leg2W;
  const leg2DotX = leg2TextX - 12;
  const leg1TextX = leg2DotX - 24 - leg1W;
  const leg1DotX = leg1TextX - 12;
  const titleMaxW = Math.max(240, leg1DotX - 20 - plotL);
  const titleFitted = fitAndTruncate(chartTitle, titleMaxW, 20.5, 16.5, 700);

  const chartCard = [
    renderGlassRect(padX, chartY, innerW, chartH, 30, atm, uid, { strong: true }),
    `<text x="${plotL}" y="${(chartY + 46).toFixed(1)}" font-family="${SANS_FONT}" font-size="${titleFitted.fs}" font-weight="700" fill="${atm.textPrimary}">${escapeXml(titleFitted.text)}</text>`,
    `<circle cx="${leg1DotX.toFixed(1)}" cy="${(chartY + 40).toFixed(1)}" r="6" fill="${netBlue}" /><text x="${leg1TextX.toFixed(1)}" y="${(chartY + 46).toFixed(1)}" font-family="${SANS_FONT}" font-size="17" font-weight="600" fill="${atm.textSecondary}">${escapeXml(leg1Lbl)}</text>`,
    `<circle cx="${leg2DotX.toFixed(1)}" cy="${(chartY + 40).toFixed(1)}" r="6" fill="${atm.accent}" /><text x="${leg2TextX.toFixed(1)}" y="${(chartY + 46).toFixed(1)}" font-family="${SANS_FONT}" font-size="17" font-weight="600" fill="${atm.textSecondary}">${escapeXml(leg2Lbl)}</text>`,
    chartInterior,
    `<text x="${width / 2}" y="${(chartY + chartH - 22).toFixed(1)}" text-anchor="middle" font-family="${SANS_FONT}" font-size="${fitFontSize(footnote, innerW - 60, 15.5, 14.5, 500)}" fill="${atm.textMuted}" opacity="0.90">${escapeXml(footnote)}</text>`,
  ].join('');

  // ---- Block 2: Bottom Open Twin Hairline Highlights ---------------------------------------
  const footY = stack.y[2]!;
  const footH = stack.h[2]!;
  const halfW = innerW / 2;
  const bestMonthLabel = bestCacheMonth
    ? formatHumanMonth(bestCacheMonth.month, annual.locale, annual.is_all_time || annual.is_rolling_365 || true)
    : `${hitPct}%`;
  const bestMonthTitle = bestCacheMonth
    ? (isEn ? 'PEAK CACHE MONTH' : '最佳缓存效率月')
    : (isEn ? 'OVERALL CACHE HIT' : '综合缓存命中率');
  const bestMonthSub = bestCacheMonth
    ? (isEn ? `${bestCacheMonth.rate_pct}% monthly cache hit rate` : `当月综合命中率高达 ${bestCacheMonth.rate_pct}%`)
    : (isEn ? 'Across all prompt-bearing requests' : '覆盖周期内全部提示词请求');

  const footTopLineY = Math.round(footY) + 0.5;
  const bottomStrip = [
    `<g class="gb-anim-rise">`,
    `<line x1="${padX}" y1="${footTopLineY}" x2="${padX + innerW}" y2="${footTopLineY}" stroke="${atm.borderStrong}" stroke-width="1" />`,
    `<line x1="${padX + halfW}" y1="${(footY + 26).toFixed(1)}" x2="${padX + halfW}" y2="${(footY + footH - 20).toFixed(1)}" stroke="${atm.border}" stroke-width="1" />`,
    `<text x="${padX}" y="${(footY + 50).toFixed(1)}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="17.5" font-weight="700" letter-spacing="${isEn ? '1.4' : '0.8'}" fill="${atm.accent}">${isEn ? 'REUSED CONTEXT' : '累计命中复用'}</text>`,
    `<text x="${padX}" y="${(footY + 126).toFixed(1)}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(formatCompactTokens(cachedTokens), halfW - 30, 62, 34, 900)}" font-weight="900" letter-spacing="-1.6" fill="${atm.textPrimary}">${escapeXml(annual.has_data ? formatCompactTokens(cachedTokens) : '—')}</text>`,
    `<text x="${padX}" y="${(footY + 176).toFixed(1)}" font-family="${SANS_FONT}" font-size="${fitFontSize(isEn ? 'Prompt tokens served straight from cache' : '免除重复计算的上下文 Token', halfW - 24, 18, 15.5, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(isEn ? 'Prompt tokens served straight from cache' : '免除重复计算的上下文 Token')}</text>`,
    `<text x="${padX + halfW + 34}" y="${(footY + 50).toFixed(1)}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="17.5" font-weight="700" letter-spacing="${isEn ? '1.4' : '0.8'}" fill="${netBlue}">${escapeXml(bestMonthTitle)}</text>`,
    `<text x="${padX + halfW + 34}" y="${(footY + 126).toFixed(1)}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(bestMonthLabel, halfW - 44, 58, 34, 900)}" font-weight="900" letter-spacing="-1.4" fill="${atm.textPrimary}">${escapeXml(annual.has_data ? bestMonthLabel : '—')}</text>`,
    `<text x="${padX + halfW + 34}" y="${(footY + 176).toFixed(1)}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(bestMonthSub, halfW - 40, 18, 15.5, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(bestMonthSub)}</text>`,
    `</g>`,
  ].join('');

  return header + heroZone + chartCard + bottomStrip;
}
