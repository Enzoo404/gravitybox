import type { AnnualMilestone, AnnualReport } from '../../annual-report.js';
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
  fitFontSize,
  formatCompactTokens,
  formatUsd,
  pt,
  resolveAnnualSpanTone,
  sanitizePosterPublicLabel,
  wrapVisualLines,
} from '../text-layout.js';
import {
  renderAdaptiveHeatmap,
  renderGlassRect,
  renderMicroMedal,
  renderModelGlyph,
} from '../primitives.js';
import { renderArchetypeTotem } from '../totems.js';

function formatMedalDisplay(
  m: AnnualMilestone,
  annual: AnnualReport,
  isEn: boolean,
  hideCost: boolean,
): { val: string; lbl: string } {
  if (m.category === 'cache_saved') {
    if (hideCost) {
      return {
        val: `${annual.totals.overall_cache_hit_pct}%`,
        lbl: isEn ? 'Cache Hit' : '缓存命中',
      };
    }
    return {
      val: m.badge_value,
      lbl: isEn ? 'Saved' : '缓存省下',
    };
  }
  const zhVal = m.category === 'streak'
    ? m.badge_value.replace(/d$/i, ' 天')
    : m.category === 'active_days'
      ? m.badge_value.replace(/d$/i, ' 日')
      : m.category === 'session_depth'
        ? `${m.badge_value} 步`
        : m.badge_value;
  const val = isEn ? m.badge_value : zhVal;
  const lblMap: Record<AnnualMilestone['category'], [string, string]> = {
    tokens: ['算力吞吐', 'Compute'],
    streak: ['最长连击', 'Streak'],
    cache_saved: ['缓存省下', 'Saved'],
    active_days: ['活跃开发', 'Active'],
    session_depth: ['单场深潜', 'Marathon'],
    ssh: ['多端远征', 'Multi-Host'],
  };
  const pair = lblMap[m.category] ?? ['里程碑', 'Medal'];
  return { val, lbl: isEn ? pair[1] : pair[0] };
}

export function renderSlide06Passport(annual: AnnualReport, ctx: AnnualSlideRenderContext): string {
  const { width, padX, innerW, is34, isEn, hideCost, atm, uid, footerY, extraDefs } = ctx;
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

  // Top Crown: Archetype Title + Tagline + Smart-Fit Modifier Pills + Deterministic Generative SVG Totem
  const eyebrowY = is34 ? 114 : 140;
  const totemR = is34 ? 76 : 98;
  const totemCx = padX + innerW - totemR - 8;
  const totemCy = eyebrowY + (is34 ? 86 : 114);
  const totem = renderArchetypeTotem(archId, totemCx, totemCy, totemR, atm, uid, seedMetrics);
  extraDefs.push(totem.defs);

  const leftMaxW = innerW - totemR * 2 - 42;
  const tagFs = is34 ? 22.5 : 25;
  const tagLines = wrapVisualLines(archTagline, is34 ? (isEn ? 56 : 52) : (isEn ? 50 : 48), 2);

  // Build up to 3 smart-fit pills (modifiers + optional secondary archetype) that fit cleanly left of totem
  const rawPills: string[] = [];
  if (annual.has_data && Array.isArray(profile.modifiers)) {
    for (const mod of profile.modifiers.slice(0, 2)) {
      if (mod?.label) rawPills.push(`✦ ${mod.label}`);
    }
  }
  if (annual.has_data && profile.secondary_archetype_id) {
    const secId = profile.secondary_archetype_id;
    const secSpec = ARCHETYPE_THEMES[secId];
    const secTitle = pt(
      annual.locale,
      `insights.archetype.${secId}.title`,
      isEn ? (secSpec?.fallbackTitleEn ?? secId) : (secSpec?.fallbackTitleZh ?? secId),
    );
    rawPills.push(isEn ? `Also · ${secTitle}` : `兼修 · ${secTitle}`);
  }

  let pillFs = is34 ? 15.5 : 17;
  let pillPad = 30;
  const pillGap = 10;
  const measureTotal = (fs: number, pad: number): number =>
    rawPills.reduce((sum, txt, i) => sum + Math.ceil(estimateTextWidthPx(txt, fs, 700) + pad) + (i > 0 ? pillGap : 0), 0);
  if (rawPills.length > 0 && measureTotal(pillFs, pillPad) > leftMaxW + 18) {
    pillFs = is34 ? 13.5 : 14.5;
    pillPad = 22;
  }
  if (rawPills.length > 0 && measureTotal(pillFs, pillPad) > leftMaxW + 18) {
    pillFs = is34 ? 12.2 : 13.2;
    pillPad = 18;
  }

  let px = padX;
  const pillY = eyebrowY + (is34 ? 174 : 216);
  const pillH = is34 ? 32 : 36;
  const modPills = rawPills
    .map(txt => {
      const pw = Math.ceil(estimateTextWidthPx(txt, pillFs, 700) + pillPad);
      const s = `<rect x="${px}" y="${pillY}" width="${pw}" height="${pillH}" rx="${Math.round(pillH / 2)}" fill="${atm.soft}" stroke="${atm.accent}" stroke-opacity="0.40" /><text x="${(px + pw / 2).toFixed(1)}" y="${(pillY + pillH / 2).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="${pillFs}" font-weight="700" fill="${atm.accent}">${escapeXml(txt)}</text>`;
      px += pw + pillGap;
      return s;
    })
    .join('');

  const crown = [
    totem.body,
    `<text x="${totemCx}" y="${totemCy + totemR + (is34 ? 22 : 26)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="16" font-weight="800" letter-spacing="2" fill="${atm.textMuted}">${escapeXml(buildYearStamp(annual))}</text>`,
    `<text x="${padX}" y="${eyebrowY}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="19" font-weight="700" letter-spacing="${isEn ? '2.0' : '1.0'}" fill="${atm.accent}">${escapeXml(isEn ? `${annual.period_label.toUpperCase()} DEVELOPER PASSPORT` : `${annual.period_label} 开发者档案`)}</text>`,
    `<text x="${padX}" y="${eyebrowY + (is34 ? 62 : 74)}" font-family="${SANS_FONT}" font-size="${fitFontSize(archTitle, leftMaxW, is34 ? 52 : 62, 34, 900)}" font-weight="900" letter-spacing="-1.4" fill="${atm.textPrimary}">${escapeXml(archTitle)}</text>`,
    ...tagLines.map(
      (ln, i) =>
        `<text x="${padX}" y="${eyebrowY + (is34 ? 110 : 128) + i * (is34 ? 32 : 38)}" font-family="${SANS_FONT}" font-size="${fitFontSize(ln, leftMaxW, tagFs, 16, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(ln)}</text>`,
    ),
    modPills,
  ].join('');

  // Layer 2: Golden 2x2 Grid (Strict equal column width, zero 3:4 collision)
  const gridY = is34 ? 344 : 454;
  const gGap = is34 ? 18 : 24;
  const tileW = (innerW - gGap) / 2;
  const tileH = is34 ? 156 : 246;
  const emerald = atm.isDark ? '#34D399' : '#047857';
  const warnAmber = atm.isDark ? '#FBBF24' : '#B45309';

  const topModelName = sanitizePosterPublicLabel(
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
      lbl: isEn ? 'Total Compute' : '年度总算力',
      val: annual.has_data ? formatCompactTokens(annual.totals.total_tokens) : '—',
      unit: annual.has_data ? 'Tokens' : undefined,
      sub: !annual.has_data
        ? (isEn ? '0 active days' : '0 活跃日')
        : yoyTag && yoy
          ? (isEn ? `${annual.coverage.active_days} active days · ${yoyTag} vs ${yoy.prev_year}` : `${annual.coverage.active_days} 活跃日 · 较 ${yoy.prev_year} ${yoyTag}`)
          : (isEn ? `${annual.coverage.active_days} active days · ${annual.totals.total_requests.toLocaleString('en-US')} calls` : `${annual.coverage.active_days} 活跃日 · ${annual.totals.total_requests.toLocaleString('en-US')} 次协作`),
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
            ? (isEn ? `${streakDays}d · ${longestTurns} steps` : `${streakDays}天 · ${longestTurns}步`)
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
            const pw = Math.max(66, Math.ceil(estimateTextWidthPx(t.pill, 14.5, 800, true) + 22));
            const pBg = t.pillCol === warnAmber
              ? (atm.isDark ? 'rgba(251,191,36,0.16)' : 'rgba(180,83,9,0.10)')
              : (atm.isDark ? 'rgba(52,211,153,0.16)' : 'rgba(4,120,87,0.11)');
            return `<rect x="${(tx + tileW - 26 - pw).toFixed(1)}" y="${ty + (is34 ? 18 : 24)}" width="${pw}" height="28" rx="14" fill="${pBg}" /><text x="${(tx + tileW - 26 - pw / 2).toFixed(1)}" y="${ty + (is34 ? 32 : 38)}" text-anchor="middle" dominant-baseline="central" font-family="${MONO_FONT}" font-size="14.5" font-weight="800" fill="${t.pillCol ?? emerald}">${escapeXml(t.pill)}</text>`;
          })()
        : '';
      const glyphSvg = t.glyph
        ? renderModelGlyph(t.glyph, tx + tileW - 42, ty + (is34 ? 36 : 44), is34 ? 17 : 20, t.glyphCol ?? atm.accent, atm.isDark)
        : '';
      const valFs = fitFontSize(t.val + (t.unit ? '  ' : ''), tileW - 56, is34 ? 42 : 52, 26, 900);
      return [
        renderGlassRect(tx, ty, tileW, tileH, 26, atm, uid, { strong: i < 2 }),
        `<text x="${(tx + 28).toFixed(1)}" y="${ty + (is34 ? 36 : 46)}" font-family="${SANS_FONT}" font-size="${is34 ? 17.5 : 19}" font-weight="700" fill="${atm.textSecondary}">${escapeXml(t.lbl)}</text>`,
        pillSvg,
        glyphSvg,
        `<text x="${(tx + 28).toFixed(1)}" y="${ty + (is34 ? 90 : 118)}" dominant-baseline="central" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${valFs}" font-weight="900" letter-spacing="-1.2" fill="${t.valCol ?? atm.textPrimary}">${escapeXml(t.val)}${t.unit ? `<tspan dx="8" font-size="${is34 ? 18 : 22}" font-weight="700" letter-spacing="0" fill="${atm.textMuted}">${escapeXml(t.unit)}</tspan>` : ''}</text>`,
        `<text x="${(tx + 28).toFixed(1)}" y="${ty + tileH - (is34 ? 22 : 28)}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(t.sub, tileW - 56, is34 ? 16 : 18, 12.5, 600)}" font-weight="600" fill="${atm.textMuted}">${escapeXml(t.sub)}</text>`,
      ].join('');
    })
    .join('');

  // Layer 3: Sculpted Micro-Medal Collector's Tray (Real Achieved Honors!)
  const medalY = gridY + tileH * 2 + gGap + (is34 ? 18 : 28);
  const medalH = is34 ? 166 : 274;
  const medals = annual.milestones.slice(0, 6);
  const mRad = is34 ? 24 : 36;

  let medalItems = '';
  if (medals.length > 0) {
    const mSlotW = (innerW - 48) / medals.length;
    medalItems = medals
      .map((m, i) => {
        const mcx = padX + 24 + mSlotW * (i + 0.5);
        const mcy = medalY + (is34 ? 82 : 128);
        const mm = renderMicroMedal(m.category, mcx, mcy, mRad, `${uid}-mm${i}`, atm.isDark);
        extraDefs.push(mm.defs);
        const { val, lbl } = formatMedalDisplay(m, annual, isEn, hideCost);
        return [
          mm.body,
          `<text x="${mcx.toFixed(1)}" y="${mcy + mRad + (is34 ? 24 : 32)}" text-anchor="middle" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(val, Math.max(88, mSlotW - 10), is34 ? 18 : 21, 13, 800)}" font-weight="800" fill="${atm.textPrimary}">${escapeXml(val)}</text>`,
          `<text x="${mcx.toFixed(1)}" y="${mcy + mRad + (is34 ? 45 : 58)}" text-anchor="middle" font-family="${SANS_FONT}" font-size="${is34 ? 13.5 : 15}" font-weight="600" fill="${atm.textMuted}">${escapeXml(lbl)}</text>`,
        ].join('');
      })
      .join('');
  } else {
    medalItems = `<text x="${width / 2}" y="${medalY + Math.round(medalH * 0.62)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="18.5" font-weight="600" fill="${atm.textMuted}">${escapeXml(isEn ? 'Keep building in Antigravity to unlock verified local medals' : '继续在 Antigravity 中编码，即可自动点亮年度荣誉勋章')}</text>`;
  }

  const unlockedBadge = medals.length === 1
    ? (isEn ? '1 MEDAL' : '点亮 1 枚')
    : (isEn ? `${medals.length} Unlocked` : `点亮 ${medals.length} 枚`);

  const medalTray = [
    renderGlassRect(padX, medalY, innerW, medalH, 26, atm, uid, { alt: atm.isDark }),
    `<text x="${padX + 28}" y="${medalY + (is34 ? 34 : 42)}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="16.5" font-weight="700" letter-spacing="${isEn ? '1.6' : '0.8'}" fill="${atm.accent}">${isEn ? 'VERIFIED MILESTONES' : '年度荣耀勋章'}</text>`,
    `<text x="${padX + innerW - 28}" y="${medalY + (is34 ? 34 : 42)}" text-anchor="end" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="16.5" font-weight="700" fill="${atm.textSecondary}">${escapeXml(unlockedBadge)}</text>`,
    medalItems,
  ].join('');

  // Layer 4: SOLE Annual Activity Heatmap
  const hmY = medalY + medalH + (is34 ? 18 : 28);
  const mrzY = footerY - (is34 ? 22 : 28);
  const hmH = Math.max(150, mrzY - 28 - hmY);
  const spanTone = resolveAnnualSpanTone(annual);
  const hmTitle = spanTone === 'all_time'
    ? (isEn ? 'ALL-TIME ACTIVITY HEATMAP' : '全历史编码热力图')
    : spanTone === 'rolling_365'
      ? (isEn ? '365-DAY ACTIVITY HEATMAP' : '近 365 天编码热力图')
      : (isEn ? 'ANNUAL ACTIVITY HEATMAP' : '年度编码热力图');
  const coveredDays = Math.max(1, annual.coverage.covered_days || annual.coverage.active_days || 1);
  const activePct = annual.has_data ? Math.min(100, Math.round((annual.coverage.active_days / coveredDays) * 100)) : 0;
  const hmBadge = annual.has_data
    ? (isEn ? `${annual.coverage.active_days} DAYS · ${activePct}%` : `${annual.coverage.active_days} 活跃日 · ${activePct}%`)
    : '—';

  const hmCard = [
    renderGlassRect(padX, hmY, innerW, hmH, 28, atm, uid, { strong: true }),
    `<text x="${padX + 28}" y="${hmY + (is34 ? 38 : 44)}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="17" font-weight="700" letter-spacing="${isEn ? '1.6' : '0.8'}" fill="${atm.textMuted}">${escapeXml(hmTitle)}</text>`,
    `<text x="${padX + innerW - 28}" y="${hmY + (is34 ? 38 : 44)}" text-anchor="end" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="17.5" font-weight="700" fill="${atm.accent}">${escapeXml(hmBadge)}</text>`,
    renderAdaptiveHeatmap(annual, padX + 28, hmY + (is34 ? 52 : 66), innerW - 56, hmH - (is34 ? 66 : 84), atm, isEn),
  ].join('');

  // Layer 5: Zero-PII Geek Passport MRZ
  const mrz = buildPassportMrzCode(annual);
  const mrzSvg = `<text x="${width / 2}" y="${mrzY}" text-anchor="middle" font-family="${MONO_FONT}" font-size="${fitFontSize(mrz, innerW, 14.5, 11.5, 700, true)}" font-weight="700" letter-spacing="1.4" fill="${atm.textMuted}" opacity="0.82">${escapeXml(mrz)}</text>`;

  return crown + gridSvg + medalTray + hmCard + mrzSvg;
}
