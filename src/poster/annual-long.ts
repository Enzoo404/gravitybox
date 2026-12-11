import {
  formatHumanDate,
  formatHumanDateRange,
  type AnnualMonthlyTopModel,
  type AnnualReport,
  type AnnualWeeklyRhythm,
} from '../annual-report.js';
import { formatTaskDurationCompact } from '../usage-insights.js';
import type { PosterRenderOptions, PosterRenderResult } from './types.js';
import {
  ARCHETYPE_THEMES,
  MONO_FONT,
  NUM_STYLE,
  SANS_FONT,
  getChapterAtmosphere,
  getChronotypePersonaLabel,
  getModelVisual,
  getWeekdayLabel,
} from './tokens.js';
import {
  buildPassportMrzCode,
  buildReplayTag,
  escapeXml,
  estimateTextWidthPx,
  fitFontSize,
  formatCompactTokens,
  formatShortMonthLabel,
  formatUsd,
  normalizeSvgRgbaAttributes,
  resolveAnnualSpanTone,
  sanitizePosterNickname,
  sanitizePosterPublicLabel,
  truncateVisual,
  wrapVisualLines,
} from './text-layout.js';
import {
  renderAdaptiveHeatmap,
  renderAtmosphereShell,
  renderEditorialMasthead,
  renderGlassRect,
  renderMicroMedal,
  renderMinimalColophon,
  renderModelGlyph,
  renderOdometer,
  renderPolarAstrolabe,
} from './primitives.js';
import { renderArchetypeTotem } from './totems.js';

interface TopModelEntry {
  model: string;
  display_name: string;
  tokens: number;
  requests: number;
  share_pct: number;
}

/**
 * Gravity Replay 5.0 — 6-Act Compact Editorial Magazine Long Scroll (~2860px).
 * Zero QR code, zero repo URL, strict reading order (ACT I -> II -> III/IV/V -> VI),
 * full support for hideEquivalentCost, unpriced/partial pricing, negative cache savings, and empty ledger.
 */
export function renderAnnualLongPosterSvg(
  annual: AnnualReport,
  options: PosterRenderOptions = {},
): PosterRenderResult {
  const theme = options.theme ?? 'dark';
  const isEn = annual.locale === 'en';
  const hideCost = Boolean(options.hideEquivalentCost);
  const nickname = sanitizePosterNickname(options.nickname);
  const width = 1080;
  const padX = 60;
  const innerW = width - padX * 2;
  const atm = getChapterAtmosphere('dev_profile', annual, theme);
  const uid = `r5-long-${atm.isDark ? 'd' : 'l'}`;
  const extraDefs: string[] = [];
  const parts: string[] = [];
  let curY = 66;

  parts.push(
    renderEditorialMasthead(width, padX, curY, buildReplayTag(annual, isEn), 0, 1, nickname, atm, uid, true, annual.is_all_time),
  );
  curY += 68;

  // --------------------------------------------------------------------------
  // ACT I: Monumental Cover + 4 Clean KPIs
  // --------------------------------------------------------------------------
  const act1Heading = isEn
    ? `${annual.period_label} Antigravity Chronicle`
    : `${annual.period_label} · Antigravity 年度长卷`;
  parts.push(
    `<text x="${padX}" y="${curY}" font-family="${MONO_FONT}" font-size="17" font-weight="700" letter-spacing="2" fill="${atm.accent}">ACT I  ·  ${isEn ? 'ANNUAL OVERVIEW' : '年度算力序幕'}</text>`,
    `<text x="${padX}" y="${curY + 62}" font-family="${SANS_FONT}" font-size="${fitFontSize(act1Heading, innerW, 56, 38, 900)}" font-weight="900" letter-spacing="-1.2" fill="${atm.textPrimary}">${escapeXml(act1Heading)}</text>`,
  );
  curY += 104;

  const odo = renderOdometer(
    annual.has_data ? formatCompactTokens(annual.totals.total_tokens) : '0',
    padX,
    curY,
    innerW,
    178,
    atm,
    `${uid}-o`,
  );
  extraDefs.push(odo.defs);
  parts.push(
    odo.body,
    `<text x="${width / 2}" y="${curY + 210}" text-anchor="middle" font-family="${MONO_FONT}" font-size="14.5" font-weight="700" letter-spacing="3.2" fill="${atm.textMuted}">TOTAL TOKENS PROCESSED</text>`,
  );
  curY += 238;

  const kGap = 16;
  const kw = (innerW - kGap * 3) / 4;
  const emerald = atm.isDark ? '#34D399' : '#047857';
  const warnAmber = atm.isDark ? '#FBBF24' : '#B45309';

  const isUnpriced = annual.totals.pricing_coverage === 'unpriced';
  const isPartialPricing = annual.totals.pricing_coverage === 'partial';
  const pricedPct = Math.round(annual.totals.priced_token_pct ?? 0);
  const savedUsd = annual.totals.total_cache_saved_usd;
  const netUsd = annual.totals.total_usd;
  const hitPct = annual.totals.overall_cache_hit_pct;
  const savePct = annual.totals.cache_save_pct;
  const compRatio = annual.totals.cache_compression_ratio;
  const cachedTokens = annual.totals.total_cached_tokens ?? 0;
  const isNegSave = !hideCost && !isUnpriced && savedUsd < 0;

  let kpi4: [string, string, string];
  if (!annual.has_data) {
    kpi4 = ['—', hideCost ? (isEn ? 'Cache Hit' : '缓存命中') : (isEn ? 'Cache Saved' : '缓存省下'), emerald];
  } else if (hideCost) {
    kpi4 = [`${hitPct}%`, isEn ? 'Cache Hit' : '缓存命中', emerald];
  } else if (isUnpriced) {
    kpi4 = [isEn ? 'Unpriced' : '未计价', isEn ? 'Pricing' : '计价状态', atm.textSecondary];
  } else if (isNegSave) {
    kpi4 = [`+${formatUsd(Math.abs(savedUsd))}`, isEn ? 'Cache Net Cost' : '缓存净溢价', warnAmber];
  } else if (savedUsd === 0) {
    kpi4 = [formatUsd(netUsd), isEn ? 'API-Equiv.' : '等效算力', atm.accent];
  } else {
    kpi4 = [formatUsd(savedUsd), isEn ? 'Cache Saved' : '缓存省下', emerald];
  }

  const kpis: Array<[string, string, string]> = [
    [annual.has_data ? String(annual.coverage.active_days) : '—', isEn ? 'Active Days' : '活跃开发天', atm.textPrimary],
    [annual.has_data ? annual.totals.total_requests.toLocaleString('en-US') : '—', isEn ? 'Exchanges' : '累计协作', atm.textPrimary],
    [annual.has_data ? formatCompactTokens(annual.totals.total_output_tokens) : '—', isEn ? 'Output' : '输出生成', atm.accent],
    kpi4,
  ];
  kpis.forEach(([v, l, c], i) => {
    const kx = padX + i * (kw + kGap);
    parts.push(
      renderGlassRect(kx, curY, kw, 118, 22, atm, uid, { flatShadow: true }),
      `<text x="${(kx + kw / 2).toFixed(1)}" y="${curY + 48}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(v, kw - 24, 38, 22, 900)}" font-weight="900" letter-spacing="-0.8" fill="${c}">${escapeXml(v)}</text>`,
      `<text x="${(kx + kw / 2).toFixed(1)}" y="${curY + 90}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="16.5" font-weight="600" fill="${atm.textMuted}">${escapeXml(l)}</text>`,
    );
  });
  curY += 148;

  // --------------------------------------------------------------------------
  // ACT II: Unified Model Matrix & 12-Month Era Wave
  // --------------------------------------------------------------------------
  const mjSlide = annual.slides.find(s => s.id === 'model_journey');
  const mjData = (mjSlide?.data ?? {}) as Record<string, unknown>;
  const rawModels = Array.isArray(mjData.top_models) ? (mjData.top_models as TopModelEntry[]) : [];
  const topModels = rawModels.map(m => ({
    name: sanitizePosterPublicLabel(m.display_name || m.model, 'Custom Model'),
    share: Number(m.share_pct ?? 0),
    tokens: Number(m.tokens ?? 0),
  }));
  const rawMonths = Array.isArray(mjData.months) && mjData.months.length > 0
    ? (mjData.months as AnnualMonthlyTopModel[])
    : annual.monthly_top_models.slice(-12);
  const months = rawMonths.slice(-12).map(m => ({
    month: m.month,
    name: sanitizePosterPublicLabel(m.display_name || m.model, 'Custom Model'),
    tokens: Math.max(0, Number(m.month_tokens ?? m.tokens ?? 0)),
  }));

  const act2H = 612;
  parts.push(
    renderGlassRect(padX, curY, innerW, act2H, 30, atm, uid, { strong: true, flatShadow: true }),
    `<text x="${padX + 34}" y="${curY + 44}" font-family="${MONO_FONT}" font-size="16.5" font-weight="700" letter-spacing="1.6" fill="${atm.accent}">ACT II  ·  ${isEn ? 'PRIMARY ENGINE & ERAS' : '本命引擎与逐月演进'}</text>`,
  );

  if (annual.has_data && topModels.length > 0) {
    const top1 = topModels[0]!;
    parts.push(
      `<text x="${padX + 34}" y="${curY + 94}" font-family="${SANS_FONT}" font-size="${fitFontSize(top1.name, innerW - 220, 38, 26, 900)}" font-weight="900" fill="${atm.textPrimary}">${escapeXml(top1.name)}</text>`,
      `<text x="${padX + innerW - 34}" y="${curY + 94}" text-anchor="end" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="38" font-weight="900" fill="${atm.accent}">${top1.share}%</text>`,
    );
    topModels.slice(0, 3).forEach((m, i) => {
      const ry = curY + 126 + i * 58;
      const mv = getModelVisual(m.name, atm.isDark, i);
      const bw = innerW - 112;
      const fw = Math.max(18, Math.round((bw * Math.min(100, m.share)) / 100));
      parts.push(
        renderModelGlyph(m.name, padX + 50, ry + 20, 15, mv.color, atm.isDark),
        `<text x="${padX + 78}" y="${ry + 20}" dominant-baseline="central" font-family="${SANS_FONT}" font-size="20.5" font-weight="700" fill="${atm.textPrimary}">${escapeXml(truncateVisual(m.name, 26))}</text>`,
        `<text x="${padX + innerW - 34}" y="${ry + 20}" text-anchor="end" dominant-baseline="central" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="19.5" font-weight="700" fill="${atm.textSecondary}">${m.share}% · ${escapeXml(formatCompactTokens(m.tokens))}</text>`,
        `<rect x="${padX + 78}" y="${ry + 36}" width="${bw}" height="9" rx="4.5" fill="${atm.track}" />`,
        `<rect x="${padX + 78}" y="${ry + 36}" width="${fw}" height="9" rx="4.5" fill="${mv.color}" />`,
      );
    });
  } else {
    parts.push(
      `<text x="${width / 2}" y="${curY + 190}" text-anchor="middle" font-family="${SANS_FONT}" font-size="22" font-weight="600" fill="${atm.textMuted}">${escapeXml(isEn ? 'No model history recorded in this period' : '当前周期暂无模型调用记录')}</text>`,
    );
  }

  const mWaveY = curY + 332;
  const mWaveH = 120;
  const mPlotX = padX + 34;
  const mPlotW = innerW - 68;
  parts.push(`<line x1="${mPlotX}" y1="${mWaveY - 22}" x2="${mPlotX + mPlotW}" y2="${mWaveY - 22}" stroke="${atm.border}" stroke-width="1" />`);

  if (months.length > 0) {
    const maxM = Math.max(1, ...months.map(r => r.tokens));
    const peakM = [...months].sort((a, b) => b.tokens - a.tokens)[0]!;
    const mGap = 10;
    const mbw = Math.min(60, Math.max(20, Math.floor((mPlotW - mGap * Math.max(0, months.length - 1)) / months.length)));
    const mtotW = months.length * mbw + Math.max(0, months.length - 1) * mGap;
    const msx = mPlotX + Math.round((mPlotW - mtotW) / 2);
    const gold = atm.isDark ? '#FCD34D' : '#D97706';
    months.forEach((row, i) => {
      const mv = getModelVisual(row.name, atm.isDark, i);
      const bx = msx + i * (mbw + mGap);
      const bh = Math.max(16, Math.round(Math.pow(row.tokens / maxM, 0.58) * mWaveH));
      const isPk = row.month === peakM.month;
      const mLbl = formatShortMonthLabel(row.month, isEn, months.length >= 9);
      const pkX = Math.max(mPlotX + 48, Math.min(mPlotX + mPlotW - 48, bx + mbw / 2));
      parts.push(
        `<rect x="${bx}" y="${mWaveY + mWaveH - bh}" width="${mbw}" height="${bh}" rx="8" fill="${mv.color}" opacity="${isPk ? '1' : '0.84'}"${isPk ? ` stroke="${gold}" stroke-width="2"` : ''} />`,
        isPk
          ? `<text x="${pkX.toFixed(1)}" y="${mWaveY + mWaveH - bh - 10}" text-anchor="middle" font-family="${SANS_FONT}" font-size="14.5" font-weight="800" fill="${gold}">★ ${escapeXml(isEn ? formatCompactTokens(row.tokens) : `巅峰 ${formatCompactTokens(row.tokens)}`)}</text>`
          : '',
        `<text x="${(bx + mbw / 2).toFixed(1)}" y="${mWaveY + mWaveH + 22}" text-anchor="middle" font-family="${MONO_FONT}" font-size="15.5" font-weight="${isPk ? 800 : 600}" fill="${isPk ? gold : atm.textMuted}">${escapeXml(mLbl)}</text>`,
      );
    });

    // Consecutive-month Era Ribbon under ACT II monthly wave (synced with Ch.02)
    const eras: Array<{ model: string; startMonth: string; endMonth: string; count: number; color: string }> = [];
    for (const row of months) {
      const prev = eras[eras.length - 1];
      if (prev && prev.model === row.name) {
        prev.endMonth = row.month;
        prev.count++;
      } else {
        eras.push({
          model: row.name,
          startMonth: row.month,
          endMonth: row.month,
          count: 1,
          color: getModelVisual(row.name, atm.isDark).color,
        });
      }
    }
    const ribY = mWaveY + mWaveH + 40;
    const ribH = 30;
    let ribX = mPlotX;
    const ribAvail = mPlotW - 5 * Math.max(0, eras.length - 1);
    eras.forEach((e, idx) => {
      const isLast = idx === eras.length - 1;
      const sw = isLast
        ? Math.max(32, mPlotX + mPlotW - ribX)
        : Math.max(32, Math.round((ribAvail * e.count) / months.length));
      const m1 = Number(e.startMonth.slice(5, 7));
      const m2 = Number(e.endMonth.slice(5, 7));
      const span = e.startMonth === e.endMonth
        ? (isEn ? formatShortMonthLabel(e.startMonth, true) : `${m1}月`)
        : (isEn ? `${m1}–${m2}` : `${m1}–${m2}月`);
      parts.push(
        `<rect x="${ribX}" y="${ribY}" width="${sw}" height="${ribH}" rx="8" fill="${e.color}" opacity="0.92" />`,
        sw >= 48
          ? `<text x="${(ribX + sw / 2).toFixed(1)}" y="${(ribY + ribH / 2).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="14" font-weight="800" fill="#FFFFFF">${escapeXml(span)}</text>`
          : '',
      );
      ribX += sw + 5;
    });

    const mCounts = new Map<string, number>();
    for (const r of months) mCounts.set(r.name, (mCounts.get(r.name) ?? 0) + 1);
    const uniqM: Array<{ name: string; count: number; color: string }> = [];
    for (const r of months) {
      if (!uniqM.some(u => u.name === r.name)) {
        uniqM.push({ name: r.name, count: mCounts.get(r.name) ?? 1, color: getModelVisual(r.name, atm.isDark).color });
      }
    }
    let ulx = mPlotX;
    uniqM.slice(0, 4).forEach(u => {
      const lbl = `${truncateVisual(u.name, 18)} (${isEn ? `${u.count}m` : `${u.count} 个月`})`;
      const itemW = Math.ceil(estimateTextWidthPx(lbl, 15.5, 700) + 34);
      if (ulx + itemW > mPlotX + mPlotW + 8 && ulx > mPlotX) return;
      parts.push(
        `<circle cx="${ulx + 6}" cy="${curY + act2H - 34}" r="5.5" fill="${u.color}" /><text x="${ulx + 18}" y="${curY + act2H - 29}" font-family="${SANS_FONT}" font-size="15.5" font-weight="700" fill="${atm.textSecondary}">${escapeXml(lbl)}</text>`,
      );
      ulx += itemW + 6;
    });
  }
  curY += act2H + 26;

  // --------------------------------------------------------------------------
  // ACT III & V (Left) | ACT IV 24h Clock (Right) — Strict Reading Order!
  // --------------------------------------------------------------------------
  const splitH = 496;
  const cGap = 22;
  const halfW = (innerW - cGap) / 2;
  const rx = padX + halfW + cGap;

  const rdSlide = annual.slides.find(s => s.id === 'rhythm_and_depth');
  const rdData = (rdSlide?.data ?? {}) as Record<string, unknown>;
  const hourly = Array.isArray(rdData.hourly_requests) ? (rdData.hourly_requests as number[]) : new Array(24).fill(0);
  const peakHour = typeof rdData.peak_hour === 'number' ? rdData.peak_hour : null;
  const peakWindow = typeof rdData.peak_hour_window === 'string' ? rdData.peak_hour_window : '—';
  const chronotypeId = typeof rdData.chronotype_id === 'string' ? rdData.chronotype_id : undefined;
  const persona = getChronotypePersonaLabel(chronotypeId, peakHour, isEn);
  const weekly = (rdData.weekly_rhythm as AnnualWeeklyRhythm | undefined) ?? annual.weekly_rhythm;
  const totalWvw = (weekly?.weekday_requests ?? 0) + (weekly?.weekend_requests ?? 0);
  const wdInt = totalWvw > 0 ? Math.round(weekly.weekday_share_pct) : 0;
  const weInt = totalWvw > 0 ? Math.max(0, 100 - wdInt) : 0;
  const busiest = getWeekdayLabel(weekly?.busiest_weekday, isEn);

  const rAtm = getChapterAtmosphere('rhythm_and_depth', annual, theme);
  const dial = renderPolarAstrolabe(
    hourly,
    peakHour,
    peakWindow,
    persona,
    rx + halfW / 2,
    curY + 258,
    152,
    { ...atm, accent: rAtm.accent, alt: rAtm.alt },
    `${uid}-p`,
  );
  extraDefs.push(dial.defs);

  // ACT III text (Cache Alchemy — honoring hideCost, unpriced, partial, negative savings!)
  let act3Hero: string;
  let act3Line1: string;
  let act3Line2: string;
  let act3Color = emerald;
  if (!annual.has_data) {
    act3Hero = '—';
    act3Line1 = isEn ? 'No cache telemetry yet' : '暂无缓存复用记录';
    act3Line2 = isEn ? 'Local ledger · zero upload' : '纯本地账本核算 · 零上传';
  } else if (hideCost) {
    act3Hero = `${hitPct}%`;
    act3Line1 = isEn ? `${formatCompactTokens(cachedTokens)} tokens reused` : `免重算复用 ${formatCompactTokens(cachedTokens)}`;
    act3Line2 = compRatio && compRatio >= 1.1
      ? (isEn ? `≈ ${compRatio}× prompt reuse leverage` : `上下文复用杠杆 ${compRatio}×`)
      : (isEn ? 'Dollar estimates hidden' : '已隐藏等效金额');
  } else if (isUnpriced) {
    act3Hero = isEn ? 'Unpriced' : '未计价';
    act3Color = atm.textPrimary;
    act3Line1 = isEn ? `${hitPct}% cache hit · ${formatCompactTokens(cachedTokens)} reused` : `缓存命中 ${hitPct}% · 复用 ${formatCompactTokens(cachedTokens)}`;
    act3Line2 = isEn ? 'Public API pricing unavailable' : '当前模型未配置公开 API 定价';
  } else if (isNegSave) {
    act3Hero = `+${formatUsd(Math.abs(savedUsd))}`;
    act3Color = warnAmber;
    act3Line1 = isEn ? `Cache Net Cost · API-equiv. ${formatUsd(netUsd)}` : `缓存净溢价 · 缓存后等效 ${formatUsd(netUsd)}`;
    act3Line2 = isPartialPricing
      ? (isEn ? `${pricedPct}% priced coverage · ${hitPct}% cache hit` : `已计价覆盖 ${pricedPct}% · 命中率 ${hitPct}%`)
      : (isEn ? `${hitPct}% hit rate · write-heavy cache` : `缓存命中 ${hitPct}% · 写入开销高于读取减免`);
  } else if (savedUsd === 0) {
    act3Hero = formatUsd(netUsd);
    act3Color = atm.accent;
    act3Line1 = isEn ? `${hitPct}% prompt cache hit` : `综合缓存命中率 ${hitPct}%`;
    act3Line2 = isPartialPricing
      ? (isEn ? `${pricedPct}% priced coverage · API list rates` : `已计价覆盖 ${pricedPct}% · 公开 API 费率估算`)
      : (isEn ? 'Estimated at public API list rates' : '按公开 API 费率折算的等效价');
  } else {
    act3Hero = formatUsd(savedUsd);
    act3Line1 = isEn ? `${hitPct}% hit · -${Math.round(savePct)}% cost` : `命中率 ${hitPct}% · 综合降本 ${Math.round(savePct)}%`;
    act3Line2 = isPartialPricing
      ? (isEn ? `${pricedPct}% priced coverage · ${compRatio ?? 1}× leverage` : `已计价覆盖 ${pricedPct}% · 复用杠杆 ${compRatio ?? 1}×`)
      : (compRatio && compRatio >= 1.2
          ? (isEn ? `≈ ${compRatio}× prompt reuse leverage` : `上下文复用杠杆 ${compRatio}×`)
          : (isEn ? `After cache ${formatUsd(netUsd)} (API-equiv.)` : `缓存后等效 ${formatUsd(netUsd)}`));
  }

  // ACT V Highlights
  const longestSession = (rdData.longest_session ?? null) as { turns?: number } | null;
  const maxTurns = Number(longestSession?.turns ?? 0);
  const longestTask = (rdData.longest_task ?? annual.longest_task ?? null) as {
    duration_sec?: number;
    llm_steps?: number;
    tool_calls?: number;
    date?: string;
  } | null;
  const hasLongestTask = Boolean(annual.has_data && longestTask && Number(longestTask.duration_sec ?? 0) > 0);
  const nm = annual.night_moment;
  const pd = annual.peak_day_story;
  const skDays = annual.longest_streak_range?.days ?? Number(rdData.longest_streak_days ?? 0);
  const incYr = annual.is_all_time;

  const act5TaskLine = hasLongestTask && longestTask
    ? (() => {
        const dur = formatTaskDurationCompact(Number(longestTask.duration_sec));
        const st = Number(longestTask.llm_steps ?? 0);
        const dt = longestTask.date ? formatHumanDate(longestTask.date, isEn ? 'en' : 'zh-Hans', incYr) : '';
        return isEn
          ? `Longest Turn: ${dur}${st > 0 ? ` · ${st} steps` : ''}${dt ? ` (${dt})` : ''}`
          : `最长单轮任务：${dur}${st > 0 ? ` · ${st} 步` : ''}${dt ? `（${dt}）` : ''}`;
      })()
    : null;
  const act5Line1 = !annual.has_data
    ? (isEn ? 'Waiting for your coding milestones' : '等待记录你的高光瞬间')
    : nm
      ? (isEn ? `Midnight: ${formatHumanDate(nm.date, 'en', incYr)} at ${nm.time}` : `深夜守夜：${formatHumanDate(nm.date, 'zh-Hans', incYr)} ${nm.time}`)
      : (isEn ? `Streak: ${skDays} consecutive ${skDays === 1 ? 'day' : 'days'}` : `最长连击：${skDays} 天不熄火`);
  const act5Line2 = !annual.has_data || !pd
    ? (isEn ? 'Peak day surge will appear here' : '单日算力巅峰将记录于此')
    : isEn
      ? `Peak Day: ${formatHumanDate(pd.date, 'en', incYr)} · ${formatCompactTokens(pd.tokens)}${pd.multiplier && pd.multiplier >= 1.5 ? ` (${pd.multiplier}×)` : ''}`
      : `单日巅峰：${formatHumanDate(pd.date, 'zh-Hans', incYr)} · ${formatCompactTokens(pd.tokens)}${pd.multiplier && pd.multiplier >= 1.5 ? `（${pd.multiplier}×）` : ''}`;

  const clockFoot = totalWvw > 0
    ? (isEn ? `Weekdays ${wdInt}% · Weekends ${weInt}%` : `工作日 ${wdInt}% · 周末 ${weInt}%${busiest !== '—' ? ` · 最忙${busiest}` : ''}`)
    : (isEn ? 'No hourly records yet' : '暂无时段分布记录');

  parts.push(
    // Left Top: ACT III Cache Alchemy
    renderGlassRect(padX, curY, halfW, 236, 30, atm, uid, { strong: true, flatShadow: true }),
    `<text x="${padX + 28}" y="${curY + 42}" font-family="${MONO_FONT}" font-size="16" font-weight="700" letter-spacing="1.4" fill="${act3Color}">ACT III  ·  ${isEn ? 'CACHE ALCHEMY' : '缓存炼金'}</text>`,
    `<text x="${padX + 28}" y="${curY + 124}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(act3Hero, halfW - 56, 60, 34, 900)}" font-weight="900" letter-spacing="-2" fill="${act3Color}">${escapeXml(act3Hero)}</text>`,
    `<text x="${padX + 28}" y="${curY + 168}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(act3Line1, halfW - 56, 18.5, 13.5, 700)}" font-weight="700" fill="${atm.textPrimary}">${escapeXml(act3Line1)}</text>`,
    `<text x="${padX + 28}" y="${curY + 206}" font-family="${SANS_FONT}" font-size="${fitFontSize(act3Line2, halfW - 56, 15.5, 12.5, 500)}" fill="${atm.textMuted}">${escapeXml(act3Line2)}</text>`,

    // Left Bottom: ACT V Highlights (warm gold/copper accent synced with Ch.04)
    renderGlassRect(padX, curY + 258, halfW, 238, 30, atm, uid, { strong: true, flatShadow: true }),
    `<text x="${padX + 28}" y="${curY + 298}" font-family="${MONO_FONT}" font-size="16" font-weight="700" letter-spacing="1.4" fill="${rAtm.alt}">ACT V  ·  ${isEn ? 'HIGHLIGHTS' : '深潜与高光'}</text>`,
    `<text x="${padX + 28}" y="${curY + (act5TaskLine ? 356 : 366)}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${act5TaskLine ? 44 : 48}" font-weight="900" letter-spacing="-1.4" fill="${atm.textPrimary}">${annual.has_data && maxTurns > 0 ? maxTurns : '—'}<tspan dx="8" font-size="19" font-weight="700" letter-spacing="0" fill="${atm.textSecondary}">${annual.has_data && maxTurns > 0 ? (isEn ? 'steps max' : '步最长深潜') : ''}</tspan></text>`,
    act5TaskLine
      ? `<text x="${padX + 28}" y="${curY + 402}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(act5TaskLine, halfW - 56, 17, 13, 700)}" font-weight="700" fill="${rAtm.alt}">${escapeXml(act5TaskLine)}</text>`
      : '',
    `<text x="${padX + 28}" y="${curY + (act5TaskLine ? 436 : 416)}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(act5Line1, halfW - 56, 16.5, 13, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(act5Line1)}</text>`,
    `<text x="${padX + 28}" y="${curY + (act5TaskLine ? 470 : 458)}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(act5Line2, halfW - 56, 16.5, 13, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(act5Line2)}</text>`,

    // Right: ACT IV 24h Coding Clock
    renderGlassRect(rx, curY, halfW, splitH, 30, atm, uid, { strong: true, flatShadow: true }),
    `<text x="${rx + 28}" y="${curY + 42}" font-family="${MONO_FONT}" font-size="16" font-weight="700" letter-spacing="1.4" fill="${rAtm.accent}">ACT IV  ·  ${isEn ? 'CODING CLOCK' : '24H 编码生物钟'}</text>`,
    dial.body,
    `<text x="${(rx + halfW / 2).toFixed(1)}" y="${curY + splitH - 28}" text-anchor="middle" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(clockFoot, halfW - 40, 16.5, 13.5, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(clockFoot)}</text>`,
  );
  curY += splitH + 26;

  // --------------------------------------------------------------------------
  // ACT VI: Finale Archetype Totem + Micro-Medals + SOLE Activity Heatmap + MRZ
  // --------------------------------------------------------------------------
  const profile = annual.profile;
  const archId = annual.has_data ? (profile.archetype_id || 'steady_craftsman') : 'uncalibrated';
  const archSpec = ARCHETYPE_THEMES[archId] ?? ARCHETYPE_THEMES.steady_craftsman!;
  const archTitle = annual.has_data
    ? (profile.archetype_title || (isEn ? archSpec.fallbackTitleEn : archSpec.fallbackTitleZh))
    : (isEn ? 'Awaiting Records' : '待记录样本');
  const archTagline = annual.has_data
    ? (profile.archetype_tagline || (isEn ? archSpec.fallbackTaglineEn : archSpec.fallbackTaglineZh))
    : (isEn ? 'Start coding in Antigravity to unlock your profile.' : '开始编码后自动解锁专属年度工程原型。');
  const seedMetrics = Array.isArray(profile.dimensions) && profile.dimensions.length >= 5
    ? profile.dimensions.slice(0, 5).map(d => Math.max(0, Math.min(1, Number(d.score_pct ?? 50) / 100)))
    : [0.75, 0.70, 0.80, 0.65, 0.72];

  const act6H = 736;
  const lTotem = renderArchetypeTotem(archId, padX + innerW - 122, curY + 132, 86, atm, `${uid}-t`, seedMetrics);
  extraDefs.push(lTotem.defs);

  const medals = annual.milestones.slice(0, 6);
  let lMedals = '';
  if (medals.length > 0) {
    const msW = (innerW - 68) / medals.length;
    lMedals = medals
      .map((m, i) => {
        const mcx = padX + 34 + msW * (i + 0.5);
        const mcy = curY + 296;
        const mm = renderMicroMedal(m.category, mcx, mcy, 25, `${uid}-lm${i}`, atm.isDark);
        extraDefs.push(mm.defs);
        let val = m.badge_value;
        if (m.category === 'cache_saved' && hideCost) val = `${hitPct}%`;
        else if (!isEn && (m.category === 'streak' || m.category === 'active_days')) val = val.replace(/d$/i, ' 天');
        else if (!isEn && m.category === 'session_depth') val = `${val} 步`;
        return `${mm.body}<text x="${mcx.toFixed(1)}" y="${mcy + 46}" text-anchor="middle" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(val, Math.max(84, msW - 10), 17, 13, 800)}" font-weight="800" fill="${atm.textPrimary}">${escapeXml(val)}</text>`;
      })
      .join('');
  } else {
    lMedals = `<text x="${width / 2}" y="${curY + 308}" text-anchor="middle" font-family="${SANS_FONT}" font-size="18" font-weight="600" fill="${atm.textMuted}">${escapeXml(isEn ? 'Verified local milestones will unlock here' : '本地里程碑勋章将在达标后点亮')}</text>`;
  }

  const spanTone = resolveAnnualSpanTone(annual);
  const hmTitle = spanTone === 'all_time'
    ? (isEn ? 'ALL-TIME ACTIVITY HEATMAP' : '全历史编码热力图')
    : spanTone === 'rolling_365'
      ? (isEn ? '365-DAY ACTIVITY HEATMAP' : '近 365 天编码热力图')
      : (isEn ? 'ANNUAL ACTIVITY HEATMAP' : '年度编码热力图');
  const coveredDays = Math.max(1, annual.coverage.covered_days || annual.coverage.active_days || 1);
  const activePct = annual.has_data ? Math.min(100, Math.round((annual.coverage.active_days / coveredDays) * 100)) : 0;
  const hmBadge = annual.has_data
    ? (isEn ? `${annual.coverage.active_days} DAYS · ${activePct}%` : `${annual.coverage.active_days} 活跃天 · ${activePct}%`)
    : '—';
  const mrz = buildPassportMrzCode(annual);

  parts.push(
    renderGlassRect(padX, curY, innerW, act6H, 32, atm, uid, { alt: atm.isDark, strong: true, flatShadow: true }),
    lTotem.body,
    `<text x="${padX + 34}" y="${curY + 46}" font-family="${MONO_FONT}" font-size="16.5" font-weight="700" letter-spacing="1.6" fill="${atm.accent}">ACT VI  ·  ${isEn ? 'DEVELOPER PASSPORT' : '年度开发者档案'}</text>`,
    `<text x="${padX + 34}" y="${curY + 118}" font-family="${SANS_FONT}" font-size="${fitFontSize(archTitle, innerW - 260, 56, 36, 900)}" font-weight="900" letter-spacing="-1.4" fill="${atm.textPrimary}">${escapeXml(archTitle)}</text>`,
    ...wrapVisualLines(archTagline, isEn ? 52 : 48, 2).map(
      (ln, i) => `<text x="${padX + 34}" y="${curY + 166 + i * 32}" font-family="${SANS_FONT}" font-size="${fitFontSize(ln, innerW - 260, 22, 16, 500)}" font-weight="500" fill="${atm.textSecondary}">${escapeXml(ln)}</text>`,
    ),
    `<line x1="${padX + 34}" y1="${curY + 244}" x2="${padX + innerW - 34}" y2="${curY + 244}" stroke="${atm.border}" stroke-width="1" />`,
    lMedals,
    `<line x1="${padX + 34}" y1="${curY + 372}" x2="${padX + innerW - 34}" y2="${curY + 372}" stroke="${atm.border}" stroke-width="1" />`,
    `<text x="${padX + 34}" y="${curY + 408}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="16.5" font-weight="700" letter-spacing="1.4" fill="${atm.textMuted}">${escapeXml(hmTitle)}</text>`,
    `<text x="${padX + innerW - 34}" y="${curY + 408}" text-anchor="end" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="17" font-weight="700" fill="${atm.accent}">${escapeXml(hmBadge)}</text>`,
    renderAdaptiveHeatmap(annual, padX + 34, curY + 432, innerW - 68, 224, atm, isEn),
    `<text x="${width / 2}" y="${curY + act6H - 28}" text-anchor="middle" font-family="${MONO_FONT}" font-size="${fitFontSize(mrz, innerW - 48, 14.5, 11.5, 700, true)}" font-weight="700" letter-spacing="1.4" fill="${atm.textMuted}" opacity="0.82">${escapeXml(mrz)}</text>`,
  );
  curY += act6H + 34;

  const footerY = curY;
  const height = footerY + 66;
  const rightStamp = annual.coverage.start_date && annual.coverage.end_date
    ? formatHumanDateRange(annual.coverage.start_date, annual.coverage.end_date, annual.locale)
    : annual.period_label;
  parts.push(renderMinimalColophon(width, footerY, padX, atm, uid, rightStamp));

  const svg = normalizeSvgRgbaAttributes(
    renderAtmosphereShell(width, height, atm, uid, parts.join(''), extraDefs.join(''), true, Boolean(options.forPdf)),
  );
  const periodSlug = annual.year ? String(annual.year) : annual.is_rolling_365 ? '365d' : 'all-time';
  return {
    kind: 'annual_long',
    width,
    height,
    svg,
    suggestedFilename: `gravitybox-replay-${periodSlug}-long.png`,
  };
}
