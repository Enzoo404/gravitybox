import type { AnnualReport } from '../../annual-report.js';
import type { AnnualSlideRenderContext } from '../types.js';
import { MONO_FONT, NUM_STYLE, SANS_FONT, SERIF_FONT } from '../tokens.js';
import {
  escapeXml,
  fitFontSize,
  formatCompactTokens,
  formatCompactTokensParts,
  formatDotDateRange,
  formatShortDateLabel,
  resolveAnnualSpanTone,
  wrapEditorialLines,
} from '../text-layout.js';
import { layoutFlexColumn, type FlexColumnResult } from '../layout.js';

export interface Slide01LayoutPlan {
  hasPulse: boolean;
  stack: FlexColumnResult;
}

export function planSlide01Layout(
  _annual: AnnualReport,
  ctx: Pick<AnnualSlideRenderContext, 'footerY'>,
  opts?: { quoteLinesCount?: number },
): Slide01LayoutPlan {
  const quoteLines = opts?.quoteLinesCount ?? 3;
  const top = 336;
  const bottom = ctx.footerY - 40;
  const stack = layoutFlexColumn(
    top,
    bottom,
    [
      { h: 332, cap: 24 }, // Hero sculpture + period subtitle
      { h: 162, cap: 20 }, // 3 naked metrics between hairlines
      { h: 120 + quoteLines * 56, cap: 28 }, // Opening passage + local ledger note
    ],
    [
      { base: 34, cap: 20 },
      { base: 34, cap: 20 },
    ],
  );
  return { hasPulse: false, stack };
}

export function renderSlide01Cover(annual: AnnualReport, ctx: AnnualSlideRenderContext): string {
  const { width, padX, innerW, isEn, atm } = ctx;
  const spanTone = resolveAnnualSpanTone(annual);

  const eyebrow = isEn ? 'OPENING' : '序幕';
  let title: string;
  if (spanTone === 'all_time') {
    title = isEn ? 'Every line in motion.' : '一路走来，写下的刻度。';
  } else if (spanTone === 'rolling_365') {
    title = isEn ? '365 days in motion.' : '近 365 天，写下的刻度。';
  } else {
    title = isEn ? 'Your year in motion.' : '这一年，你写下的刻度。';
  }

  const parts = formatCompactTokensParts(annual.totals.total_tokens);
  const heroSize = fitFontSize(
    `${parts.value}${parts.unit}`,
    innerW - 24,
    parts.value.length >= 6 ? 182 : 188,
    120,
    800,
    false,
  );
  const unitSize = Math.round(heroSize * 0.49);

  const coveredDays = Math.max(1, annual.coverage.covered_days ?? 1);
  const activeDays = Math.max(0, annual.coverage.active_days ?? 0);
  const activePct = Math.min(100, Math.round((activeDays / coveredDays) * 100));
  const dateRange = formatDotDateRange(annual.coverage.start_date, annual.coverage.end_date, isEn);

  let periodSub: string;
  if (spanTone === 'all_time') {
    periodSub = dateRange
      ? (isEn ? `${dateRange}  ·  ${activeDays} ACTIVE DAYS` : `${dateRange}  ·  累计活跃 ${activeDays} 天`)
      : (isEn ? `${activeDays} ACTIVE DAYS LOGGED` : `累计点亮 ${activeDays} 个活跃编码日`);
  } else if (spanTone === 'rolling_365') {
    periodSub = dateRange
      ? (isEn ? `${dateRange}  ·  ${activePct}% ACTIVE` : `${dateRange}  ·  近 365 天 ${activePct}% 在编码`)
      : (isEn ? `ROLLING 365D  ·  ${activePct}% ACTIVE` : `近 365 天 ${activePct}% 的日子在编码`);
  } else {
    periodSub = dateRange
      ? (isEn ? `${dateRange}  ·  ${activePct}% ACTIVE` : `${dateRange}  ·  记录期 ${activePct}% 的日子在编码`)
      : (isEn ? `${activePct}% OF PERIOD ACTIVE` : `记录期 ${activePct}% 的日子在编码`);
  }

  const firstDateRaw = annual.coverage.first_seen_date || annual.coverage.start_date;
  const firstDateLabel = formatShortDateLabel(firstDateRaw, isEn, spanTone === 'all_time');
  const passageText = spanTone === 'all_time'
    ? (isEn
        ? `Since your very first session on ${firstDateLabel}, you returned across ${activeDays} days — with a quiet partner always in your editor.`
        : `从 ${firstDateLabel} 第一场对话起，跨越 ${activeDays} 个编码日夜，你的编辑器里始终有一位在线的并肩搭档。`)
    : (isEn
        ? `Since your first session on ${firstDateLabel}, you showed up on ${activePct}% of the days — with a quiet partner always in your editor.`
        : `从 ${firstDateLabel} 第一场对话起，在这一段 ${activePct}% 的日子里，你的编辑器里多了一位始终在线的并肩搭档。`);

  const quoteLines = wrapEditorialLines(passageText, isEn ? 44 : 40, isEn, 3);
  const plan = planSlide01Layout(annual, ctx, { quoteLinesCount: quoteLines.length });
  const { stack } = plan;

  const heroY = stack.y[0]!;
  const metricTopY = stack.y[1]!;
  const metricH = stack.h[1]!;
  const quoteTopY = stack.y[2]!;

  const colW = innerW / 3;
  const metrics = [
    {
      val: activeDays.toLocaleString('en-US'),
      label: isEn ? 'ACTIVE DAYS' : '活跃编码天',
      accent: false,
    },
    {
      val: annual.totals.total_requests.toLocaleString('en-US'),
      label: isEn ? 'EXCHANGES' : '并肩对话',
      accent: false,
    },
    {
      val: formatCompactTokens(annual.totals.total_output_tokens),
      label: isEn ? 'OUTPUT TOKENS' : '字级输出生成',
      accent: true,
    },
  ];

  const metricMidY = metricTopY + Math.round(metricH * 0.50);
  const metricsXml = metrics.map((m, i) => {
    const cx = padX + colW * i;
    const div = i > 0
      ? `<line x1="${cx.toFixed(1)}" y1="${(metricTopY + 26).toFixed(1)}" x2="${cx.toFixed(1)}" y2="${(metricTopY + metricH - 26).toFixed(1)}" stroke="${atm.border}" stroke-width="1" />`
      : '';
    const tx = i === 0 ? cx : cx + 32;
    const valFs = fitFontSize(m.val, colW - 44, 68, 42, 800, false);
    return `${div}
      <text x="${tx.toFixed(1)}" y="${metricMidY}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${valFs}" font-weight="800" fill="${m.accent ? atm.accent : atm.textPrimary}" letter-spacing="-1.6">${escapeXml(m.val)}</text>
      <text x="${tx.toFixed(1)}" y="${metricMidY + 44}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${isEn ? 17 : 22}" font-weight="500" fill="${atm.textSecondary}" letter-spacing="${isEn ? '1.4' : '0.6'}">${escapeXml(m.label)}</text>`;
  }).join('');

  const periodSubFs = fitFontSize(periodSub, innerW, isEn ? 22 : 25, 16, 600, isEn);

  return [
    `<g class="gb-anim-rise">`,
    `<text x="${padX}" y="158" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${isEn ? 19 : 22}" font-weight="700" fill="${atm.accent}" letter-spacing="${isEn ? '2.6' : '2.2'}">${escapeXml(eyebrow)}</text>`,
    `<text x="${padX}" y="256" font-family="${SERIF_FONT}" font-size="${fitFontSize(title, innerW, isEn ? 74 : 78, 46, 700)}" font-weight="700" fill="${atm.textPrimary}" letter-spacing="${isEn ? '-1.6' : '0.8'}">${escapeXml(title)}</text>`,
    `</g>`,

    `<g class="gb-anim-rise" style="--i:1">`,
    `<line x1="${padX}" y1="${heroY + 12}" x2="${padX + 64}" y2="${heroY + 12}" stroke="${atm.accent}" stroke-width="3.5" />`,
    `<text x="${padX}" y="${heroY + 56}" font-family="${MONO_FONT}" font-size="19" font-weight="600" fill="${atm.textSecondary}" letter-spacing="2.4">TOTAL TOKENS PROCESSED</text>`,
    `<text x="${padX - 2}" y="${heroY + 258}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${heroSize}" font-weight="800" fill="${atm.textPrimary}" letter-spacing="-7">${escapeXml(parts.value)}${parts.unit ? `<tspan font-size="${unitSize}" font-weight="700" fill="${atm.accent}" dx="14" letter-spacing="-1">${escapeXml(parts.unit)}</tspan>` : ''}</text>`,
    `<text x="${padX}" y="${heroY + 328}" font-family="${isEn ? MONO_FONT : SANS_FONT}" style="${NUM_STYLE}" font-size="${periodSubFs}" font-weight="600" fill="${atm.textSecondary}" letter-spacing="${isEn ? '1.2' : '0.6'}">${escapeXml(periodSub)}</text>`,
    `</g>`,

    `<g class="gb-anim-rise" style="--i:2">`,
    `<line x1="${padX}" y1="${metricTopY}" x2="${width - padX}" y2="${metricTopY}" stroke="${atm.borderStrong}" stroke-width="1.2" />`,
    metricsXml,
    `<line x1="${padX}" y1="${metricTopY + metricH}" x2="${width - padX}" y2="${metricTopY + metricH}" stroke="${atm.border}" stroke-width="1" />`,
    `</g>`,

    `<g class="gb-anim-rise" style="--i:3">`,
    `<text x="${padX}" y="${quoteTopY + 36}" font-family="${SERIF_FONT}" font-size="68" fill="${atm.accent}" opacity="0.34">“</text>`,
    ...quoteLines.map((ln, idx) =>
      `<text x="${padX}" y="${quoteTopY + 94 + idx * 56}" font-family="${SERIF_FONT}" font-size="${isEn ? 33 : 36}" font-weight="400" fill="${atm.textPrimary}" letter-spacing="${isEn ? '-0.2' : '0.6'}">${escapeXml(ln)}</text>`,
    ),
    `<text x="${padX}" y="${ctx.footerY - 68}" font-family="${MONO_FONT}" font-size="16" font-weight="500" fill="${atm.textMuted}" letter-spacing="2.0">${isEn ? 'PURE LOCAL LEDGER  ·  ZERO UPLOAD' : '纯本地账本核算  ·  零云端上传'}</text>`,
    `</g>`,
  ].join('');
}
