import type { AnnualReport } from '../../annual-report.js';
import type { AnnualSlideRenderContext } from '../types.js';
import { ARCHETYPE_THEMES, MONO_FONT, NUM_STYLE, SANS_FONT, SERIF_FONT, splitBrandAndModel } from '../tokens.js';
import {
  annualHasSshFootprint,
  buildPassportMrzCode,
  escapeXml,
  estimateTextWidthPx,
  fitAndTruncate,
  fitFontSize,
  formatCompactTokens,
  formatUsd,
  sanitizePosterPublicModelLabel,
  wrapEditorialLines,
} from '../text-layout.js';
import { measureAdaptiveHeatmap, renderAdaptiveHeatmap, renderPassportSeal } from '../primitives.js';
import { layoutFlexColumn, type FlexColumnResult } from '../layout.js';

export interface Slide06LayoutPlan {
  heatmap: { blockH: number; cap: number };
  stack: FlexColumnResult;
}

export function planSlide06Layout(
  annual: AnnualReport,
  ctx: Pick<AnnualSlideRenderContext, 'innerW' | 'footerY'>,
  crownBottom = 468,
): Slide06LayoutPlan {
  const hmMeasure = measureAdaptiveHeatmap(annual.daily_activity ?? [], ctx.innerW - 48);
  const hmCardNatural = 68 + hmMeasure.blockH + 20;
  const top = crownBottom;
  const bottom = ctx.footerY - 36;
  const stack = layoutFlexColumn(
    top,
    bottom,
    [
      { h: 318, cap: 16 },              // 2×2 Hairline Ledger
      { h: hmCardNatural, cap: 24 },    // Annual Activity Heatmap well
      { h: 98, cap: 16 },               // Perforated Passport MRZ
    ],
    [
      { base: 28, cap: 18 },
      { base: 26, cap: 18 },
    ],
  );
  return { heatmap: { blockH: hmMeasure.blockH, cap: 24 }, stack };
}

export function renderSlide06Passport(annual: AnnualReport, ctx: AnnualSlideRenderContext): string {
  const { width, padX, innerW, isEn, hideCost, atm, uid, extraDefs } = ctx;

  const archId = annual.profile?.archetype_id || 'steady_craftsman';
  const archSpec = ARCHETYPE_THEMES[archId] ?? ARCHETYPE_THEMES.steady_craftsman!;
  const archTitle = (annual.profile?.archetype_title || '').trim()
    || (isEn ? archSpec.fallbackTitleEn : archSpec.fallbackTitleZh);
  const archDesc = (annual.profile?.archetype_tagline || '').trim()
    || (isEn ? archSpec.fallbackTaglineEn : archSpec.fallbackTaglineZh);

  const periodEyebrow = annual.year
    ? (isEn ? `DEVELOPER PASSPORT  ·  ${annual.year}` : `${annual.year} 开发者算力护照`)
    : annual.is_rolling_365
      ? (isEn ? 'DEVELOPER PASSPORT  ·  365D' : '近 365 天开发者算力护照')
      : (isEn ? 'DEVELOPER PASSPORT  ·  ALL-TIME' : '全历史开发者算力护照');

  const sealEdition = annual.year
    ? `EDITION ${annual.year}`
    : annual.is_rolling_365
      ? 'ROLLING 365D'
      : 'ALL-TIME ARCHIVE';

  // Left crown width leaves generous room for right circular seal (r=94)
  const crownLeftW = innerW - 224;
  const fittedArchTitle = fitAndTruncate(archTitle, crownLeftW, isEn ? 58 : 82, isEn ? 38 : 48, 700, false);
  const descLines = wrapEditorialLines(archDesc, isEn ? 48 : 38, isEn, 2);

  // Up to 2 clean hairline traits
  const traits: string[] = [];
  if (annualHasSshFootprint(annual)) {
    traits.push(isEn ? 'Multi-Host SSH' : 'SSH 远端协同');
  }
  if ((annual.totals.overall_cache_hit_pct ?? 0) >= 65) {
    traits.push(isEn ? 'Deep Context Reuse' : '高缓存复用');
  }
  if (traits.length < 2 && annual.model_bond?.era_archetype_id === 'devoted') {
    traits.push(isEn ? 'Single-Engine Focus' : '专注单引擎');
  }
  if (traits.length === 0) {
    traits.push(isEn ? 'Local-First Craft' : '本地账本精耕');
  }

  let traitX = padX;
  const traitMaxRight = padX + crownLeftW;
  const traitY = descLines.length >= 2 ? 406 : 374;
  const traitsXml = traits.slice(0, 2).map(t => {
    const availW = traitMaxRight - traitX;
    if (availW < 110) return '';
    const fitted = fitAndTruncate(t, Math.max(72, availW - 38), 18.5, 14, 600, false);
    const estW = Math.min(availW, Math.ceil(estimateTextWidthPx(fitted.text, fitted.fs, 600, false)) + 38);
    const out = [
      `<rect x="${traitX.toFixed(1)}" y="${traitY}" width="${estW.toFixed(1)}" height="40" rx="20" fill="none" stroke="${atm.borderStrong}" stroke-width="1.3" />`,
      `<text x="${(traitX + estW / 2).toFixed(1)}" y="${traitY + 27}" text-anchor="middle" font-family="${SANS_FONT}" font-size="${fitted.fs}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(fitted.text)}</text>`,
    ].join('');
    traitX += estW + 14;
    return out;
  }).join('');

  const crownBottom = traitY + 68;
  const seal = renderPassportSeal(width - padX - 96, 294, 94, sealEdition, atm, uid);
  extraDefs.push(seal.defs);

  const plan = planSlide06Layout(annual, ctx, crownBottom);
  const { stack } = plan;

  // ---- Block 0: Tight 2×2 Hairline Ledger directly on paper ----
  const gridY = stack.y[0]!;
  const gridH = stack.h[0]!;
  const rowH = Math.round(gridH / 2);
  const midX = width / 2;

  const topModelRaw = sanitizePosterPublicModelLabel(
    annual.model_bond?.top_model_display_name || annual.model_bond?.top_model,
    'AI',
  );
  const { model: shortModel } = splitBrandAndModel(topModelRaw);
  const slide02 = annual.slides.find(s => s.id === 'model_journey');
  const s02Data = (slide02?.data ?? {}) as Record<string, unknown>;
  const topModels = Array.isArray(s02Data.top_models) ? (s02Data.top_models as Array<{ share_pct?: number }>) : [];
  const topShare = Math.round((topModels[0]?.share_pct ?? 0) * 10) / 10;

  const pricingCoverage = annual.totals.pricing_coverage;
  const isUnpriced = pricingCoverage === 'unpriced' || pricingCoverage === 'empty';
  const showUsd = !hideCost && !isUnpriced && annual.totals.total_cache_saved_usd > 0;
  const hitPct = Math.round((annual.totals.overall_cache_hit_pct ?? 0) * 10) / 10;

  const slide04 = annual.slides.find(s => s.id === 'rhythm_and_depth');
  const s04Data = (slide04?.data ?? {}) as Record<string, unknown>;
  const longestSession = (s04Data.longest_session ?? null) as { turns?: number } | null;
  const deepSteps = Math.max(0, Number(longestSession?.turns ?? 0));
  const streakDays = Math.max(0, Number(annual.longest_streak_range?.days ?? 0));
  const nightTime = annual.night_moment?.time ?? null;

  const peakVal = streakDays > 0 && deepSteps >= 3
    ? (isEn ? `${streakDays}d · ${deepSteps} st` : `${streakDays} 天 · ${deepSteps} 步`)
    : streakDays > 0
      ? (isEn ? `${streakDays} days` : `${streakDays} 天连击`)
      : deepSteps > 0
        ? (isEn ? `${deepSteps} steps` : `${deepSteps} 步深潜`)
        : `${annual.coverage.active_days}d`;

  const peakSub = nightTime
    ? (isEn ? `Streak · deep dive · ${nightTime} night` : `最长连击 · 最深单场 · 守夜 ${nightTime}`)
    : (isEn ? 'Longest streak · deepest session' : '最长连击 · 单场最长深潜');

  const cells = [
    {
      k: isEn ? 'ANNUAL COMPUTE' : (annual.is_all_time ? '全历史总算力' : '年度总算力'),
      v: formatCompactTokens(annual.totals.total_tokens),
      sub: isEn
        ? `${annual.coverage.active_days} active days · ${annual.totals.total_requests} sessions`
        : `${annual.coverage.active_days} 活跃天 · ${annual.totals.total_requests} 次并肩`,
      accent: false,
    },
    {
      k: isEn ? 'PRIMARY ENGINE' : '主力同行引擎',
      v: shortModel || topModelRaw,
      sub: topShare > 0
        ? (isEn ? `${topShare}% share of compute` : `占据周期 ${topShare}% 算力`)
        : (isEn ? 'Primary companion' : '周期核心搭档'),
      accent: false,
    },
    showUsd
      ? {
          k: isEn ? 'CACHE SAVED' : '默契缓存省下',
          v: formatUsd(annual.totals.total_cache_saved_usd),
          sub: isEn ? `${hitPct}% context recalled` : `上下文命中 ${hitPct}%`,
          accent: true,
        }
      : !hideCost && !isUnpriced && annual.totals.total_cache_saved_usd < 0
        ? {
            k: isEn ? 'CACHE NET PREMIUM' : '缓存净溢价',
            v: formatUsd(Math.abs(annual.totals.total_cache_saved_usd)),
            sub: isEn ? `${hitPct}% context recalled` : `上下文命中 ${hitPct}%`,
            accent: true,
          }
        : {
            k: isEn ? 'CONTEXT RESONANCE' : '上下文默契',
            v: `${hitPct}%`,
            sub: isUnpriced && !hideCost
              ? (isEn
                  ? `${formatCompactTokens(annual.totals.total_cached_tokens)} recalled · Unpriced`
                  : `${formatCompactTokens(annual.totals.total_cached_tokens)} 复用 · 未计价`)
              : (isEn
                  ? `${formatCompactTokens(annual.totals.total_cached_tokens)} tokens recalled`
                  : `${formatCompactTokens(annual.totals.total_cached_tokens)} Token 免重算`),
            accent: true,
          },
    {
      k: isEn ? 'PEAK MARKERS' : '极限刻度',
      v: peakVal,
      sub: peakSub,
      accent: false,
    },
  ];

  const colInnerW = innerW / 2 - 44;
  const ledgerXml = [
    `<line x1="${padX}" y1="${gridY}" x2="${width - padX}" y2="${gridY}" stroke="${atm.borderStrong}" stroke-width="1.5" />`,
    `<line x1="${padX}" y1="${gridY + rowH}" x2="${width - padX}" y2="${gridY + rowH}" stroke="${atm.border}" stroke-width="1" />`,
    `<line x1="${padX}" y1="${gridY + gridH}" x2="${width - padX}" y2="${gridY + gridH}" stroke="${atm.borderStrong}" stroke-width="1.5" />`,
    `<line x1="${midX}" y1="${gridY}" x2="${midX}" y2="${gridY + gridH}" stroke="${atm.border}" stroke-width="1" />`,
    ...cells.map((c, idx) => {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      const cx = col === 0 ? padX : midX + 38;
      const cy = gridY + row * rowH;
      const fittedV = fitAndTruncate(c.v, colInnerW, 58, 34, 800, false);
      const fittedSub = fitAndTruncate(c.sub, colInnerW, 20, 14.5, 500, false);
      return [
        `<text x="${cx}" y="${cy + 38}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${isEn ? 16 : 20}" font-weight="600" fill="${atm.textMuted}" letter-spacing="${isEn ? '1.6' : '0.8'}">${escapeXml(c.k)}</text>`,
        `<text x="${cx}" y="${cy + 102}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fittedV.fs}" font-weight="800" fill="${c.accent ? atm.accent : atm.textPrimary}" letter-spacing="-1.6">${escapeXml(fittedV.text)}</text>`,
        `<text x="${cx}" y="${cy + 140}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fittedSub.fs}" font-weight="500" fill="${atm.textSecondary}">${escapeXml(fittedSub.text)}</text>`,
      ].join('');
    }),
  ].join('');

  // ---- Block 1: Annual / All-Time Activity Heatmap in Warm Vellum Well ----
  const hmBoxY = stack.y[1]!;
  const hmBoxH = stack.h[1]!;
  const hmTitle = annual.is_all_time
    ? (isEn ? 'ALL-TIME ACTIVITY HEATMAP' : '全历史编码热力图')
    : annual.is_rolling_365
      ? (isEn ? '365-DAY ACTIVITY HEATMAP' : '近 365 天编码足迹')
      : (isEn ? 'ANNUAL ACTIVITY' : '年度编码足迹');

  const coveredDays = Math.max(1, annual.coverage.covered_days ?? 1);
  const activePct = Math.min(100, Math.round((annual.coverage.active_days / coveredDays) * 100));
  const hmRight = annual.is_all_time
    ? (isEn ? `${annual.coverage.active_days} ACTIVE DAYS` : `${annual.coverage.active_days} 活跃天`)
    : (isEn ? `${annual.coverage.active_days} DAYS · ${activePct}%` : `${annual.coverage.active_days} 活跃天 · ${activePct}%`);

  const hm = renderAdaptiveHeatmap(annual.daily_activity ?? [], padX + 24, hmBoxY + 68, innerW - 48, atm, isEn);

  // ---- Block 2: Perforated Passport Tear Line + Printed MRZ ----
  const mrzY = stack.y[2]!;
  const mrzCode = buildPassportMrzCode(annual, false);
  const mrzFs = fitFontSize(mrzCode, innerW - 24, 18, 12.5, 500, true);

  return [
    `<g class="gb-anim-rise">`,
    `<text x="${padX}" y="158" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${isEn ? 19 : 22}" font-weight="700" fill="${atm.accent}" letter-spacing="${isEn ? '2.6' : '2.2'}">${escapeXml(periodEyebrow)}</text>`,
    `<text x="${padX}" y="264" font-family="${SERIF_FONT}" font-size="${fittedArchTitle.fs}" font-weight="700" fill="${atm.textPrimary}" letter-spacing="${isEn ? '-1.6' : '1.2'}">${escapeXml(fittedArchTitle.text)}</text>`,
    ...descLines.map((ln, i) =>
      `<text x="${padX}" y="${326 + i * 42}" font-family="${SERIF_FONT}" font-size="${isEn ? 26 : 29}" fill="${atm.textSecondary}">${escapeXml(ln)}</text>`,
    ),
    traitsXml,
    seal.svg,
    `</g>`,

    `<g class="gb-anim-rise" style="--i:1">${ledgerXml}</g>`,

    `<g class="gb-anim-rise" style="--i:2">`,
    `<rect x="${padX}" y="${hmBoxY}" width="${innerW}" height="${hmBoxH}" rx="18" fill="${atm.surface}" stroke="${atm.border}" stroke-width="1" />`,
    `<text x="${padX + 26}" y="${hmBoxY + 44}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${isEn ? 17 : 21}" font-weight="700" fill="${atm.textPrimary}" letter-spacing="${isEn ? '1.6' : '0.6'}">${escapeXml(hmTitle)}</text>`,
    `<text x="${width - padX - 26}" y="${hmBoxY + 44}" text-anchor="end" font-family="${isEn ? MONO_FONT : SANS_FONT}" style="${NUM_STYLE}" font-size="${isEn ? 18 : 20}" font-weight="700" fill="${atm.accent}">${escapeXml(hmRight)}</text>`,
    hm.svg,
    `</g>`,

    `<g class="gb-anim-rise" style="--i:3">`,
    `<line x1="${padX}" y1="${mrzY}" x2="${width - padX}" y2="${mrzY}" stroke="${atm.borderStrong}" stroke-width="1.4" stroke-dasharray="6 8" />`,
    `<text x="${width / 2}" y="${mrzY + 42}" text-anchor="middle" font-family="${MONO_FONT}" font-size="14.5" font-weight="600" fill="${atm.textMuted}" letter-spacing="3.0">PASSPORT RECORD  ·  ZERO-PII</text>`,
    `<text x="${width / 2}" y="${mrzY + 82}" text-anchor="middle" font-family="${MONO_FONT}" style="${NUM_STYLE}" font-size="${mrzFs}" font-weight="500" fill="${atm.textSecondary}" letter-spacing="1.2">${escapeXml(mrzCode)}</text>`,
    `</g>`,
  ].join('');
}
