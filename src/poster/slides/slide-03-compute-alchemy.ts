import type { AnnualReport } from '../../annual-report.js';
import type { AnnualSlideRenderContext } from '../types.js';
import { MONO_FONT, NUM_STYLE, SANS_FONT, SERIF_FONT } from '../tokens.js';
import {
  escapeXml,
  fitFontSize,
  formatCompactTokens,
  formatShortMonthLabel,
  formatUsd,
  wrapEditorialLines,
} from '../text-layout.js';
import { renderResonanceDotMatrix } from '../primitives.js';
import { layoutFlexColumn, type FlexColumnResult } from '../layout.js';

export interface Slide03LayoutPlan {
  hasSeries: boolean;
  stack: FlexColumnResult;
}

export function planSlide03Layout(
  _annual: AnnualReport,
  ctx: Pick<AnnualSlideRenderContext, 'footerY'>,
  _opts?: { hasSeries?: boolean },
): Slide03LayoutPlan {
  const top = 330;
  const bottom = ctx.footerY - 40;
  const stack = layoutFlexColumn(
    top,
    bottom,
    [
      { h: 540, cap: 24 }, // 10×10 dot matrix (left) + Giant hit rate & passage (right)
      { h: 242, cap: 22 }, // 3-column bottom ledger
      { h: 72, cap: 18 },  // Footnote disclaimer
    ],
    [
      { base: 34, cap: 18 },
      { base: 24, cap: 16 },
    ],
  );
  return { hasSeries: true, stack };
}

export function renderSlide03ComputeAlchemy(annual: AnnualReport, ctx: AnnualSlideRenderContext): string {
  const { width, padX, innerW, isEn, hideCost, atm } = ctx;
  const slide = annual.slides.find(s => s.id === 'compute_alchemy');
  const sData = (slide?.data ?? {}) as Record<string, unknown>;

  const pricingCoverage = annual.totals.pricing_coverage;
  const isUnpriced = pricingCoverage === 'unpriced' || pricingCoverage === 'empty';
  const isPartial = pricingCoverage === 'partial';
  const pricedPct = Math.max(0, Math.min(100, Math.round(Number(annual.totals.priced_token_pct ?? 0))));
  const isNegativeCache = !hideCost && !isUnpriced && annual.totals.total_cache_saved_usd < 0;
  const showUsd = !hideCost && !isUnpriced && annual.totals.total_cache_saved_usd >= 0;

  const hitPct = Math.max(0, Math.min(100, Number(annual.totals.overall_cache_hit_pct ?? 0)));
  const hitRounded = Math.round(hitPct);
  const savePct = Math.max(0, Math.round(Number(annual.totals.cache_save_pct ?? 0)));
  const cachedTokens = Number(annual.totals.total_cached_tokens ?? sData.total_cached_tokens ?? 0);
  const compRatio = annual.totals.cache_compression_ratio;
  const leverageStr = compRatio && compRatio >= 1.1 ? `${compRatio.toFixed(1)}×` : `${Math.max(1, 100 / Math.max(1, 100 - hitPct)).toFixed(1)}×`;

  const bestCacheMonth = (sData.best_cache_month ?? null) as { month: string; rate_pct: number } | null;
  const bestMonthStr = bestCacheMonth?.month
    ? (isEn
        ? ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][
            Math.max(0, Math.min(11, Number(bestCacheMonth.month.slice(5, 7)) - 1))
          ]!
        : formatShortMonthLabel(bestCacheMonth.month, false).replace('月', ' 月'))
    : '—';

  const eyebrow = isEn ? 'RESONANCE' : '隐形默契';
  const title = isEn ? 'Understood, without repeating.' : '无需重说的上下文默契。';

  const ratioOutOfTen = Math.max(1, Math.min(9, Math.round(hitPct / 10)));
  const storyText = hitPct >= 10
    ? (isEn
        ? `Nearly ${ratioOutOfTen} in 10 tokens were recalled straight from memory — never explained twice.`
        : `每递出 10 份上下文，有近 ${ratioOutOfTen} 份它一眼记得，不必再从头说起。`)
    : (isEn
        ? `${hitPct}% of prompt context reused directly across ${annual.totals.total_requests.toLocaleString('en-US')} sessions.`
        : `累计 ${annual.totals.total_requests.toLocaleString('en-US')} 次协作中，上下文缓存命中率达 ${hitPct}%。`);
  const storyLines = wrapEditorialLines(storyText, isEn ? 23 : 20, isEn, 4);

  const plan = planSlide03Layout(annual, ctx);
  const { stack } = plan;
  const matrixTop = stack.y[0]!;
  const ledgerTop = stack.y[1]!;
  const ledgerH = stack.h[1]!;
  const footTop = stack.y[2]!;

  // 10×10 Resonance Dot Matrix on left
  const dotR = 16;
  const step = 48;
  const matrixXml = renderResonanceDotMatrix({
    x: padX,
    y: matrixTop + 14,
    rows: 10,
    cols: 10,
    dotR,
    stepX: step,
    stepY: step,
    hitPct,
    accent: atm.accent,
    atm,
  });

  const legY = matrixTop + 14 + dotR + 9 * step + 56;
  const rightX = 588;
  const rightW = width - padX - rightX;

  const valueBig = showUsd
    ? formatUsd(annual.totals.total_cache_saved_usd)
    : isNegativeCache
      ? formatUsd(Math.abs(annual.totals.total_cache_saved_usd))
      : formatCompactTokens(cachedTokens);
  const valueLabel = showUsd
    ? (isEn ? `API SAVED · −${savePct}%` : `省下 API 等效价 · 降本 ${savePct}%`)
    : isNegativeCache
      ? (isEn ? 'CACHE NET PREMIUM' : '缓存净溢价（写入高于读取）')
      : isUnpriced && !hideCost
        ? (isEn ? 'TOKENS RECALLED · UNPRICED' : '免重算记忆 · 未计价')
        : (isEn ? 'TOKENS RECALLED' : '免重算上下文记忆');

  const foot1 = showUsd
    ? { v: formatCompactTokens(cachedTokens), k: isEn ? 'RECALLED TOKENS' : '累计命中复用 Token' }
    : { v: leverageStr, k: isEn ? 'REUSE LEVERAGE' : '上下文复用倍数' };
  const foot2 = {
    v: bestMonthStr,
    k: isEn ? 'PEAK MONTH' : '默契度最高月份',
  };

  const colW = innerW / 3;
  const colsData = [
    { v: valueBig, k: valueLabel, isAccent: true },
    { v: foot1.v, k: foot1.k, isAccent: false },
    { v: foot2.v, k: foot2.k, isAccent: false },
  ];

  const ledgerMidY = ledgerTop + Math.round(ledgerH * 0.48);
  const colsXml = colsData.map((c, i) => {
    const cx = padX + colW * i;
    const div = i > 0
      ? `<line x1="${cx.toFixed(1)}" y1="${ledgerTop + 36}" x2="${cx.toFixed(1)}" y2="${ledgerTop + ledgerH - 36}" stroke="${atm.border}" stroke-width="1" />`
      : '';
    const tx = i === 0 ? cx : cx + 30;
    const valFs = fitFontSize(c.v, colW - 42, c.v.length >= 7 ? 56 : 68, 36, 800, false);
    const lblFs = fitFontSize(c.k, colW - 36, isEn ? 16 : 21, 13, 500, isEn);
    return `${div}
      <text x="${tx.toFixed(1)}" y="${ledgerMidY}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${valFs}" font-weight="800" fill="${c.isAccent ? atm.accent : atm.textPrimary}" letter-spacing="-1.6">${escapeXml(c.v)}</text>
      <text x="${tx.toFixed(1)}" y="${ledgerMidY + 50}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${lblFs}" font-weight="500" fill="${atm.textSecondary}" letter-spacing="${isEn ? '1.1' : '0.4'}">${escapeXml(c.k)}</text>`;
  }).join('');

  const noteText = isUnpriced && !hideCost
    ? (isEn ? 'Unpriced model coverage — showing pure local token cache recall.' : '当前模型暂未计价，仅展示本地 Token 缓存复用统计。')
    : !showUsd && !isNegativeCache
      ? (isEn ? 'Computed purely from local token cache counters — zero cloud upload.' : '完全基于本地 Token 缓存计数统计，零云端上传。')
      : isPartial && pricedPct > 0
        ? (isEn
            ? `* Estimated from public API list rates (${pricedPct}% priced subset only), not an actual bill.`
            : `* 按各模型公开 API 费率折算的等效价（仅统计已计价的 ${pricedPct}% Token），非实际账单。`)
        : (isEn ? '* Estimated from public API list rates for reference only, not an actual bill.' : '* 按各模型公开 API 费率折算的等效价，仅供参考，非实际账单。');
  const noteFs = fitFontSize(noteText, innerW, 21, 15, 400, false);

  const hitFs = fitFontSize(`${hitPct}%`, rightW, 144, 96, 800, false);

  return [
    `<g class="gb-anim-rise">`,
    `<text x="${padX}" y="158" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${isEn ? 19 : 22}" font-weight="700" fill="${atm.accent}" letter-spacing="${isEn ? '2.6' : '2.2'}">${escapeXml(eyebrow)}</text>`,
    `<text x="${padX}" y="254" font-family="${SERIF_FONT}" font-size="${fitFontSize(title, innerW, isEn ? 62 : 74, 42, 700)}" font-weight="700" fill="${atm.textPrimary}" letter-spacing="${isEn ? '-1.5' : '0.8'}">${escapeXml(title)}</text>`,
    `</g>`,

    `<g class="gb-anim-rise" style="--i:1">`,
    matrixXml,
    `<g transform="translate(${padX}, ${legY})">`,
    `<circle cx="8" cy="-6" r="7" fill="${atm.accent}" />`,
    `<text x="24" y="0" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="21" font-weight="600" fill="${atm.textSecondary}">${isEn ? `Recalled ${hitRounded}%` : `命中记忆 ${hitRounded}%`}</text>`,
    `<circle cx="226" cy="-6" r="7" fill="none" stroke="${atm.borderStrong}" stroke-width="2" />`,
    `<text x="242" y="0" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="21" font-weight="500" fill="${atm.textMuted}">${isEn ? `Fresh ${100 - hitRounded}%` : `新语境 ${100 - hitRounded}%`}</text>`,
    `</g>`,

    `<text x="${rightX}" y="${matrixTop + 146}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${hitFs}" font-weight="800" fill="${atm.accent}" letter-spacing="-5">${hitPct}<tspan font-size="${Math.round(hitFs * 0.42)}" font-weight="600" dx="2">%</tspan></text>`,
    `<text x="${rightX + 4}" y="${matrixTop + 198}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${isEn ? 17 : 22}" font-weight="600" fill="${atm.textSecondary}" letter-spacing="${isEn ? '2.0' : '0.8'}">${isEn ? 'CONTEXT HIT RATE' : '上下文缓存命中率'}</text>`,
    `<line x1="${rightX}" y1="${matrixTop + 242}" x2="${width - padX}" y2="${matrixTop + 242}" stroke="${atm.borderStrong}" stroke-width="1" />`,
    ...storyLines.map((ln, idx) =>
      `<text x="${rightX}" y="${matrixTop + 312 + idx * 54}" font-family="${SERIF_FONT}" font-size="${isEn ? 30 : 35}" fill="${atm.textPrimary}">${escapeXml(ln)}</text>`,
    ),
    `</g>`,

    `<g class="gb-anim-rise" style="--i:2">`,
    `<line x1="${padX}" y1="${ledgerTop}" x2="${width - padX}" y2="${ledgerTop}" stroke="${atm.borderStrong}" stroke-width="1.2" />`,
    colsXml,
    `<line x1="${padX}" y1="${ledgerTop + ledgerH}" x2="${width - padX}" y2="${ledgerTop + ledgerH}" stroke="${atm.border}" stroke-width="1" />`,
    `<text x="${padX}" y="${footTop + 38}" font-family="${SANS_FONT}" font-size="${noteFs}" fill="${atm.textMuted}">${escapeXml(noteText)}</text>`,
    `</g>`,
  ].join('');
}
