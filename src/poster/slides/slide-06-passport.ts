import type { AnnualReport } from '../../annual-report.js';
import type { AnnualSlideRenderContext } from '../types.js';
import {
  ARCHETYPE_THEMES,
  MONO_FONT,
  NUM_STYLE,
  SANS_FONT,
  getModelVisual,
  splitBrandAndModel,
} from '../tokens.js';
import {
  buildPassportMrzCode,
  buildYearStamp,
  escapeXml,
  estimateTextWidthPx,
  fitAndTruncate,
  fitFontSize,
  formatCompactTokens,
  formatUsd,
  pt,
  resolveAnnualSpanTone,
  sanitizePosterPublicModelLabel,
  wrapVisualLines,
} from '../text-layout.js';
import {
  measureAdaptiveHeatmap,
  renderAdaptiveHeatmap,
  renderGlassRect,
  renderModelGlyph,
} from '../primitives.js';
import { renderArchetypeTotem } from '../totems.js';
import { flex, layoutFlexColumn, type FlexColumnResult } from '../layout.js';

// Content-first vertical budget for Ch.06 (see layout.ts). Natural heights hug content;
// spare height is shared by tiles / heatmap cells / gaps up to their caps.
const TILE_H = 276;
const TILE_CAP = 84;
const TILE_GAP = 24;
const HM_HEAD = 84;
const HM_FOOT = 30;
const HM_FOOT_CAP = 36;
const MRZ_H = 92;

export interface Slide06LayoutPlan {
  crownBottom: number;
  stack: FlexColumnResult;
  heatmap: ReturnType<typeof measureAdaptiveHeatmap>;
}

export function planSlide06Layout(
  annual: AnnualReport,
  ctx: Pick<AnnualSlideRenderContext, 'innerW' | 'footerY'>,
  crownBottom: number,
): Slide06LayoutPlan {
  const heatmap = measureAdaptiveHeatmap(annual, ctx.innerW - 44);
  const stack = layoutFlexColumn(
    crownBottom,
    ctx.footerY - 26,
    [
      // Zero-height anchor so the crown→grid spacing participates as a regular elastic gap.
      { h: 0 },
      { h: TILE_H * 2 + TILE_GAP, cap: TILE_CAP * 2 },
      { h: HM_HEAD + heatmap.blockH + HM_FOOT, cap: heatmap.cap + HM_FOOT_CAP },
      { h: MRZ_H },
    ],
    [
      { base: 20, cap: 12 },
      { base: 26, cap: 24 },
      { base: 26, cap: 18 },
    ],
  );
  return { crownBottom, stack, heatmap };
}

export function renderSlide06Passport(annual: AnnualReport, ctx: AnnualSlideRenderContext): string {
  const { width, padX, innerW, isEn, hideCost, atm, uid, extraDefs } = ctx;
  const profile = annual.profile;
  const archId = annual.has_data ? (profile.archetype_id || 'steady_craftsman') : 'uncalibrated';
  const spec = ARCHETYPE_THEMES[archId] ?? ARCHETYPE_THEMES.steady_craftsman!;
  const archTitle = annual.has_data
    ? (profile.archetype_title || (isEn ? spec.fallbackTitleEn : spec.fallbackTitleZh))
    : (isEn ? 'Awaiting Records' : '待记录样本');
  const archTagline = annual.has_data
    ? (profile.archetype_tagline || (isEn ? spec.fallbackTaglineEn : spec.fallbackTaglineZh))
    : (isEn ? 'Start coding in Antigravity to unlock your annual passport.' : '开始在 Antigravity 中编码后将自动生成你的年度开发者档案。');

  const seedMetrics = Array.isArray(profile.dimensions) && profile.dimensions.length >= 5
    ? profile.dimensions.slice(0, 5).map(d => Math.max(0, Math.min(1, Number(d.score_pct ?? 50) / 100)))
    : [0.75, 0.70, 0.80, 0.65, 0.72];

  // Layer 1: Elevated Identity Crown (r=122 Generative 5D Totem + Safe Modifier Pills)
  const eyebrowY = 136;
  const totemR = 122;
  const totemCx = padX + innerW - totemR - 4;
  const totemCy = eyebrowY + 126;
  const totem = renderArchetypeTotem(archId, totemCx, totemCy, totemR, atm, uid, seedMetrics);
  extraDefs.push(totem.defs);

  const leftMaxW = innerW - totemR * 2 - 44;
  const tagFs = 25;
  const tagLH = 37;
  const tagLines = wrapVisualLines(archTagline, isEn ? 46 : 42, 2);

  // Build up to 3 smart-fit pills with strict whitelist on secondary_archetype_id (zero raw snake_case leak)
  const rawPills: string[] = [];
  if (annual.has_data && Array.isArray(profile.modifiers)) {
    for (const mod of profile.modifiers.slice(0, 2)) {
      if (mod?.label) rawPills.push(`✦ ${mod.label}`);
    }
  }
  if (annual.has_data && profile.secondary_archetype_id) {
    const secId = String(profile.secondary_archetype_id).trim();
    const secSpec = Object.prototype.hasOwnProperty.call(ARCHETYPE_THEMES, secId)
      ? ARCHETYPE_THEMES[secId]
      : undefined;
    const translated = pt(annual.locale, `insights.archetype.${secId}.title`, '');
    const resolvedTitle = translated || (secSpec ? (isEn ? secSpec.fallbackTitleEn : secSpec.fallbackTitleZh) : '');
    if (resolvedTitle && resolvedTitle !== secId && !/^[a-z0-9]+_[a-z0-9_]+$/.test(resolvedTitle)) {
      rawPills.push(isEn ? `Also · ${resolvedTitle}` : `兼修 · ${resolvedTitle}`);
    }
  }

  let pillFs = 17;
  let pillPad = 28;
  const pillGap = 10;
  const measureTotal = (fs: number, pad: number): number =>
    rawPills.reduce((sum, txt, i) => sum + Math.ceil(estimateTextWidthPx(txt, fs, 700) + pad) + (i > 0 ? pillGap : 0), 0);
  if (rawPills.length > 0 && measureTotal(pillFs, pillPad) > leftMaxW + 14) {
    pillFs = 15.5;
    pillPad = 22;
  }
  if (rawPills.length > 0 && measureTotal(pillFs, pillPad) > leftMaxW + 14) {
    pillFs = 14.5;
    pillPad = 18;
  }

  const tagStartY = eyebrowY + 128;
  const tagEndY = tagStartY + Math.max(0, tagLines.length - 1) * tagLH;
  const pillY = Math.max(eyebrowY + 190, tagEndY + 28);
  const pillH = 38;
  let px = padX;
  const modPills = rawPills
    .map(txt => {
      const pw = Math.ceil(estimateTextWidthPx(txt, pillFs, 700) + pillPad);
      if (px + pw > padX + leftMaxW + 24 && px > padX) return '';
      const s = `<rect x="${px}" y="${pillY}" width="${pw}" height="${pillH}" rx="${Math.round(pillH / 2)}" fill="${atm.soft}" stroke="${atm.accent}" stroke-opacity="0.40" /><text x="${(px + pw / 2).toFixed(1)}" y="${(pillY + pillH / 2).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="${pillFs}" font-weight="700" fill="${atm.accent}">${escapeXml(txt)}</text>`;
      px += pw + pillGap;
      return s;
    })
    .join('');

  const passportEyebrow = annual.is_all_time
    ? (isEn ? 'ALL-TIME DEVELOPER PASSPORT' : '全历史开发者算力护照')
    : (isEn ? `${annual.period_label.toUpperCase()} DEVELOPER PASSPORT` : `${annual.period_label} 开发者算力护照`);

  const crown = [
    `<g class="gb-anim-rise">`,
    totem.body,
    `<text x="${totemCx}" y="${totemCy + totemR + 28}" text-anchor="middle" font-family="${MONO_FONT}" font-size="16.5" font-weight="800" letter-spacing="2.2" fill="${atm.textMuted}">${escapeXml(buildYearStamp(annual))}</text>`,
    `<text x="${padX}" y="${eyebrowY}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="19.5" font-weight="700" letter-spacing="${isEn ? '2.0' : '1.0'}" fill="${atm.accent}">${escapeXml(passportEyebrow)}</text>`,
    `<text x="${padX}" y="${eyebrowY + 76}" font-family="${SANS_FONT}" font-size="${fitFontSize(archTitle, leftMaxW, 64, 36, 900)}" font-weight="900" letter-spacing="${isEn ? '-1.4' : '-1.0'}" fill="${atm.textPrimary}">${escapeXml(archTitle)}</text>`,
    ...tagLines.map(
      (ln, i) =>
        `<text x="${padX}" y="${tagStartY + i * tagLH}" font-family="${SANS_FONT}" font-size="${fitFontSize(ln, leftMaxW, tagFs, 17, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(ln)}</text>`,
    ),
    modPills,
    `</g>`,
  ].join('');

  // Layer 2: Golden 2x2 Core Stats Grid (content-first height, value centered in its band)
  const crownBottom = Math.max(totemCy + totemR + 28, pillY + pillH + 12);
  const plan = planSlide06Layout(annual, ctx, crownBottom);
  const { stack } = plan;
  const gridY = stack.y[1]!;
  const gGap = TILE_GAP;
  const tileW = (innerW - gGap) / 2;
  const tileH = (stack.h[1]! - gGap) / 2;
  const emerald = atm.isDark ? '#34D399' : '#047857';
  const warnAmber = atm.isDark ? '#FBBF24' : '#B45309';

  const topModelName = sanitizePosterPublicModelLabel(
    annual.model_bond?.top_model_display_name || annual.model_bond?.top_model || '',
    '',
  );
  const { brand: t1Brand, model: t1Short } = splitBrandAndModel(topModelName || '—');
  const t1Vis = getModelVisual(topModelName, atm.isDark);
  const profileData = (annual.slides.find(s => s.id === 'dev_profile')?.data ?? {}) as Record<string, unknown>;
  const topModelShare = typeof profileData.top_model_share_pct === 'number' ? profileData.top_model_share_pct : null;

  const yoy = annual.yoy_comparison;
  let yoyTag: string | null = null;
  if (annual.has_data && yoy && yoy.prev_total_tokens > 0 && annual.totals.total_tokens > yoy.prev_total_tokens) {
    const mult = annual.totals.total_tokens / yoy.prev_total_tokens;
    if (mult >= 1.2) yoyTag = `${mult >= 10 ? Math.round(mult) : mult.toFixed(1)}×`;
    else if (yoy.tokens_delta_pct !== null && yoy.tokens_delta_pct >= 5) yoyTag = `+${yoy.tokens_delta_pct}%`;
  }

  const savedUsd = annual.totals.total_cache_saved_usd;
  const netUsd = annual.totals.total_usd;
  const hitPct = annual.totals.overall_cache_hit_pct;
  const savePct = annual.totals.cache_save_pct;
  const compRatio = annual.totals.cache_compression_ratio;
  const cachedTokens = annual.totals.total_cached_tokens ?? 0;
  const isUnpriced = annual.totals.pricing_coverage === 'unpriced';

  interface GridTileSpec {
    lbl: string;
    val: string;
    unit?: string;
    sub: string;
    pill?: string | null;
    pillCol?: string;
    glyph?: string;
    glyphCol?: string;
    valCol?: string;
  }

  let cacheTile: GridTileSpec;
  if (!annual.has_data) {
    cacheTile = {
      lbl: hideCost ? (isEn ? 'Cache Hit Rate' : '上下文缓存命中') : (isEn ? 'Saved by Cache' : '缓存累计省下'),
      val: '—',
      sub: isEn ? 'Local ledger telemetry' : '本地账本自动核算',
      valCol: emerald,
    };
  } else if (hideCost) {
    cacheTile = {
      lbl: isEn ? 'Cache Hit Rate' : '上下文缓存命中',
      val: `${hitPct}%`,
      sub: isEn ? `${formatCompactTokens(cachedTokens)} tokens reused` : `累计免重算复用 ${formatCompactTokens(cachedTokens)}`,
      pill: compRatio && compRatio >= 1.1 ? `${compRatio}×` : null,
      pillCol: emerald,
      valCol: emerald,
    };
  } else if (isUnpriced) {
    cacheTile = {
      lbl: isEn ? 'Pricing Status' : '算力计价状态',
      val: isEn ? 'Unpriced' : '未计价',
      sub: isEn ? `${hitPct}% cache hit · ${formatCompactTokens(cachedTokens)} reused` : `缓存命中 ${hitPct}% · 复用 ${formatCompactTokens(cachedTokens)}`,
      valCol: atm.textPrimary,
    };
  } else if (savedUsd < 0) {
    cacheTile = {
      lbl: isEn ? 'Cache Net Cost' : '缓存净溢价',
      val: `+${formatUsd(Math.abs(savedUsd))}`,
      sub: isEn ? `API-equiv. ${formatUsd(netUsd)} · ${hitPct}% hit` : `缓存后等效 ${formatUsd(netUsd)} · 命中率 ${hitPct}%`,
      pill: `${savePct.toFixed(1)}%`,
      pillCol: warnAmber,
      valCol: warnAmber,
    };
  } else if (savedUsd === 0) {
    cacheTile = {
      lbl: isEn ? 'API-Equiv. Spend' : '等效算力价值',
      val: formatUsd(netUsd),
      sub: isEn ? `${hitPct}% prompt cache hit` : `上下文缓存命中率 ${hitPct}%`,
      valCol: atm.accent,
    };
  } else {
    cacheTile = {
      lbl: isEn ? 'Saved by Cache' : '缓存累计省下',
      val: formatUsd(savedUsd),
      sub: isEn
        ? `${hitPct}% cache hit · Net ${formatUsd(netUsd)}`
        : `命中率 ${hitPct}% · 缓存后 ${formatUsd(netUsd)}`,
      pill: savePct >= 1 ? `-${Math.round(savePct)}%` : null,
      pillCol: emerald,
      valCol: emerald,
    };
  }

  const streakDays = annual.longest_streak_range?.days ?? Number(profileData.longest_streak_days ?? 0);
  const longestTurns = Number(profileData.longest_session_turns ?? 0);
  const nightTime = annual.night_moment?.time ?? null;

  const tilesData: GridTileSpec[] = [
    {
      lbl: annual.is_all_time ? (isEn ? 'All-Time Compute' : '全历史总算力') : (isEn ? 'Total Compute' : '年度总算力'),
      val: annual.has_data ? formatCompactTokens(annual.totals.total_tokens) : '—',
      unit: annual.has_data ? 'Tokens' : undefined,
      sub: !annual.has_data
        ? (isEn ? '0 active days' : '0 活跃天')
        : yoyTag && yoy
          ? (isEn ? `${annual.coverage.active_days} active days · ${yoyTag} vs ${yoy.prev_year}` : `${annual.coverage.active_days} 活跃天 · 较 ${yoy.prev_year}年 ${yoyTag}`)
          : (isEn ? `${annual.coverage.active_days} active days · ${annual.totals.total_requests.toLocaleString('en-US')} calls` : `${annual.coverage.active_days} 活跃天 · ${annual.totals.total_requests.toLocaleString('en-US')} 次协作`),
      pill: yoyTag,
      pillCol: emerald,
    },
    {
      lbl: isEn ? 'Primary Engine' : '年度本命引擎',
      val: annual.has_data && topModelName ? t1Short : '—',
      sub: annual.has_data && topModelName
        ? `${t1Brand ? `${t1Brand} · ` : ''}${topModelShare !== null ? (isEn ? `${topModelShare}% Share` : `份额 ${topModelShare}%`) : ''}`
        : (isEn ? 'No primary model yet' : '暂无主力模型记录'),
      glyph: annual.has_data && topModelName ? topModelName : undefined,
      glyphCol: t1Vis.color,
      valCol: atm.textPrimary,
    },
    cacheTile,
    {
      lbl: isEn ? 'Peak Records' : '年度极限印记',
      val: annual.has_data
        ? (longestTurns > 0
            ? (isEn ? `${streakDays}d · ${longestTurns.toLocaleString('en-US')} steps` : `${streakDays} 天 · ${longestTurns.toLocaleString('en-US')} 步`)
            : (isEn ? `${streakDays}d streak` : `连击 ${streakDays} 天`))
        : '—',
      sub: !annual.has_data
        ? (isEn ? 'Streak · Marathon' : '最长连击 · 单场深潜')
        : nightTime
          ? (isEn ? `Streak · Marathon · Late ${nightTime}` : `最长连击 · 单场深潜 · 守夜 ${nightTime}`)
          : (isEn ? 'Max streak · Deepest marathon thread' : '最长连续编码 · 单场最长深潜'),
    },
  ];

  const gridSvg = tilesData
    .map((t, i) => {
      const col = i % 2;
      const row = Math.floor(i / 2);
      const tx = padX + col * (tileW + gGap);
      const ty = gridY + row * (tileH + gGap);
      const pillSvg = t.pill
        ? (() => {
            const pw = Math.max(66, Math.ceil(estimateTextWidthPx(t.pill, 15, 800, true) + 24));
            const pBg = t.pillCol === warnAmber
              ? (atm.isDark ? 'rgba(251,191,36,0.16)' : 'rgba(180,83,9,0.10)')
              : (atm.isDark ? 'rgba(52,211,153,0.16)' : 'rgba(4,120,87,0.11)');
            return `<rect x="${(tx + tileW - 28 - pw).toFixed(1)}" y="${ty + 28}" width="${pw}" height="30" rx="15" fill="${pBg}" /><text x="${(tx + tileW - 28 - pw / 2).toFixed(1)}" y="${ty + 43}" text-anchor="middle" dominant-baseline="central" font-family="${MONO_FONT}" font-size="15" font-weight="800" fill="${t.pillCol ?? emerald}">${escapeXml(t.pill)}</text>`;
          })()
        : '';
      const glyphSvg = t.glyph
        ? renderModelGlyph(t.glyph, tx + tileW - 44, ty + 46, 21, t.glyphCol ?? atm.accent, atm.isDark)
        : '';
      const valMaxW = t.unit ? tileW - 146 : tileW - 60;
      const valFitted = fitAndTruncate(t.val, valMaxW, 58, 26, 900);
      const subFitted = fitAndTruncate(t.sub, tileW - 60, 18.5, 14.5, 600);
      const valBaseline = Math.round(ty + (50 + (tileH - 68)) / 2 + valFitted.fs * 0.36);
      return [
        `<g class="gb-anim-rise" style="--i:${i}">`,
        renderGlassRect(tx, ty, tileW, tileH, 28, atm, uid, { strong: i < 2 }),
        `<text x="${(tx + 30).toFixed(1)}" y="${ty + 50}" font-family="${SANS_FONT}" font-size="19.5" font-weight="700" fill="${atm.textSecondary}">${escapeXml(t.lbl)}</text>`,
        pillSvg,
        glyphSvg,
        `<text x="${(tx + 30).toFixed(1)}" y="${valBaseline}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${valFitted.fs}" font-weight="900" letter-spacing="${valFitted.fs >= 40 ? '-1.2' : '-0.4'}" fill="${t.valCol ?? atm.textPrimary}">${escapeXml(valFitted.text)}${t.unit ? `<tspan dx="10" font-size="22" font-weight="700" letter-spacing="0" fill="${atm.textMuted}">${escapeXml(t.unit)}</tspan>` : ''}</text>`,
        `<line x1="${(tx + 30).toFixed(1)}" y1="${ty + tileH - 68}" x2="${(tx + tileW - 30).toFixed(1)}" y2="${ty + tileH - 68}" stroke="${atm.border}" stroke-width="1" />`,
        `<text x="${(tx + 30).toFixed(1)}" y="${ty + tileH - 32}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${subFitted.fs}" font-weight="600" fill="${atm.textMuted}">${escapeXml(subFitted.text)}</text>`,
        `</g>`,
      ].join('');
    })
    .join('');

  // Layer 3: Sole 365-Day Activity Heatmap — card hugs the grid (no centered void)
  const hmY = stack.y[2]!;
  const hmH = stack.h[2]!;
  const mrzBoxH = MRZ_H;
  const mrzBoxY = stack.y[3]!;
  const hmCellH = flex(plan.heatmap.cellH, plan.heatmap.cellHMax - plan.heatmap.cellH, stack.fill);
  const hmRowGap = flex(plan.heatmap.rowGap, plan.heatmap.rowGapMax - plan.heatmap.rowGap, stack.fill);
  const spanTone = resolveAnnualSpanTone(annual);
  const hmTitle = spanTone === 'all_time'
    ? (isEn ? 'ALL-TIME ACTIVITY HEATMAP' : '全历史编码热力图')
    : spanTone === 'rolling_365'
      ? (isEn ? '365-DAY ACTIVITY HEATMAP' : '近 365 天编码热力图')
      : (isEn ? '365-DAY ACTIVITY HEATMAP' : '年度编码热力图');
  const coveredDays = Math.max(1, annual.coverage.covered_days || annual.coverage.active_days || 1);
  const activePct = annual.has_data ? Math.min(100, Math.round((annual.coverage.active_days / coveredDays) * 100)) : 0;
  const hmBadge = annual.has_data
    ? (isEn ? `${annual.coverage.active_days} DAYS · ${activePct}%` : `${annual.coverage.active_days} 活跃天 · ${activePct}%`)
    : '—';

  const hmRowGapRounded = Math.round(hmRowGap);
  const actualBlockH = 7 * hmCellH + 6 * hmRowGapRounded + 62;
  const hmSlotH = hmH - HM_HEAD - HM_FOOT;
  const hmExtraTop = Math.max(0, Math.round((hmSlotH - actualBlockH) / 2));

  const hmCard = [
    `<g class="gb-anim-rise">`,
    renderGlassRect(padX, hmY, innerW, hmH, 30, atm, uid, { strong: true }),
    `<text x="${padX + 26}" y="${hmY + 46}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="18" font-weight="700" letter-spacing="${isEn ? '1.6' : '0.8'}" fill="${atm.textMuted}">${escapeXml(hmTitle)}</text>`,
    `<text x="${padX + innerW - 26}" y="${hmY + 46}" text-anchor="end" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="18.5" font-weight="700" fill="${atm.accent}">${escapeXml(hmBadge)}</text>`,
    renderAdaptiveHeatmap(annual, padX + 22, hmY + HM_HEAD + hmExtraTop, innerW - 44, hmSlotH - hmExtraTop, atm, isEn, {
      tall: true,
      fixedCellH: hmCellH,
      fixedRowGap: hmRowGapRounded,
    }),
    `</g>`,
  ].join('');

  // Layer 4: Zero-PII Geek Passport MRZ Security Band
  const mrz = buildPassportMrzCode(annual);
  const mrzSvg = [
    `<g class="gb-anim-fade">`,
    renderGlassRect(padX, mrzBoxY, innerW, mrzBoxH, 20, atm, uid, { alt: atm.isDark, shadow: false }),
    `<text x="${width / 2}" y="${mrzBoxY + 32}" text-anchor="middle" font-family="${MONO_FONT}" font-size="13.5" font-weight="700" letter-spacing="2.6" fill="${atm.accent}" opacity="0.82">${isEn ? 'LOCAL VERIFIED PASSPORT MRZ' : 'ZERO-PII PASSPORT MRZ'}</text>`,
    `<text x="${width / 2}" y="${mrzBoxY + 64}" text-anchor="middle" font-family="${MONO_FONT}" font-size="${fitFontSize(mrz, innerW - 48, 16, 13, 700, true)}" font-weight="700" letter-spacing="1.6" fill="${atm.textMuted}" opacity="0.92">${escapeXml(mrz)}</text>`,
    `</g>`,
  ].join('');

  return crown + gridSvg + hmCard + mrzSvg;
}
