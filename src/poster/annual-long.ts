import { ORBIT_LONG_HEIGHT, renderOrbit } from './orbit.js';
import type { AnnualMonthlyTopModel, AnnualReport, AnnualWeeklyRhythm } from '../annual-report.js';
import type { AnnualSlideRenderContext, PosterRenderOptions, PosterRenderResult } from './types.js';
import {
  ARCHETYPE_THEMES,
  MONO_FONT,
  NUM_STYLE,
  SANS_FONT,
  SERIF_FONT,
  getChapterAtmosphere,
  getChronotypePersonaLabel,
  getLongScrollAtmosphere,
  getModelVisual,
} from './tokens.js';
import {
  buildPassportMrzCode,
  buildReplayTag,
  escapeXml,
  fitAndTruncate,
  fitFontSize,
  formatCompactTokens,
  formatCompactTokensParts,
  formatDotDateRange,
  formatDurationHuman,
  formatShortDateLabel,
  formatShortMonthLabel,
  formatUsd,
  normalizeSvgRgbaAttributes,
  sanitizePosterNickname,
  sanitizePosterPublicModelLabel,
  wrapEditorialLines,
} from './text-layout.js';
import {
  renderAdaptiveHeatmap,
  renderAtmosphereShell,
  renderEditorialMasthead,
  renderMinimalColophon,
  renderPassportSeal,
  renderPolarAstrolabe,
  renderResonanceDotMatrix,
} from './primitives.js';
import { renderEmptyGuideBody } from './slides/slide-empty-guide.js';

interface EraSpan {
  startIdx: number;
  endIdx: number;
  startMonth: string;
  endMonth: string;
  model: string;
  color: string;
}

function buildChronologicalEras(months: AnnualMonthlyTopModel[], isDark: boolean): EraSpan[] {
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

function formatEraRangeLabel(startYyyyMm: string, endYyyyMm: string, isEn: boolean): string {
  const s = formatShortMonthLabel(startYyyyMm, isEn, false);
  const e = formatShortMonthLabel(endYyyyMm, isEn, false);
  if (s === e) return s;
  if (!isEn) return `${s.replace(/月$/, '')}–${e}`;
  return `${s}–${e}`;
}

/**
 * Render the Editorial Annual Chronicle Long Scroll (1080 × content-measured height).
 * Unified single-paper tone keyed to the primary engine, symmetrical mid-section spread, zero duplicate KPI noise.
 */
export function renderAnnualLongPosterSvg(
  annual: AnnualReport,
  options: PosterRenderOptions = {},
): PosterRenderResult {
  const theme = options.theme ?? 'dark';
  const isEn = annual.locale === 'en';
  const hideCost = Boolean(options.hideEquivalentCost);
  const forPdf = Boolean(options.forPdf);
  const nickname = sanitizePosterNickname(options.nickname);
  const width = 1080;
  const padX = 68;
  const innerW = width - padX * 2;
  const mastY = 62;
  const tag = buildReplayTag(annual, isEn);
  const periodSlug = annual.year ? String(annual.year) : annual.is_rolling_365 ? '365d' : 'all-time';

  // Empty reports gracefully render the 3:4 Editorial empty onboarding page
  if (!annual.has_data) {
    const height = 1440;
    const footerY = height - 46;
    const emptyAtm = getChapterAtmosphere('cover', annual, theme);
    const emptyUid = `r6-long-empty-${emptyAtm.isDark ? 'd' : 'l'}`;
    const extraDefs: string[] = [];
    const emptyCtx: AnnualSlideRenderContext = {
      width,
      height,
      padX,
      innerW,
      isEn,
      hideCost,
      atm: emptyAtm,
      uid: emptyUid,
      footerY,
      extraDefs,
    };
    const emptyStamp = annual.data_availability === 'unavailable'
      ? (isEn ? 'SCAN UNAVAILABLE' : '扫描暂不可用')
      : (isEn ? 'READY TO RECORD' : '等待首次记录');
    const body = [
      renderEditorialMasthead(width, padX, mastY, tag, 0, 1, nickname, emptyAtm, emptyUid, true, annual.is_all_time),
      renderEmptyGuideBody(annual, emptyCtx),
      renderMinimalColophon(width, footerY, padX, emptyAtm, emptyUid, emptyStamp),
    ].join('');
    const svg = normalizeSvgRgbaAttributes(
      renderAtmosphereShell(width, height, emptyAtm, emptyUid, body, extraDefs.join(''), true, forPdf),
    );
    return {
      kind: 'annual_long',
      width,
      height,
      svg,
      suggestedFilename: `gravitybox-replay-${periodSlug}-start.png`,
    };
  }

  const atm = getLongScrollAtmosphere(annual, theme);
  const uid = `r6-long-${atm.isDark ? 'd' : 'l'}`;
  if (options.annualStyle === 'orbit') {
    const svg = renderOrbit(annual, 'chronicle', { isEn, atm, uid, hideCost }, nickname, true);
    return {
      kind: 'annual_long',
      width,
      height: ORBIT_LONG_HEIGHT,
      svg: normalizeSvgRgbaAttributes(svg),
      suggestedFilename: `gravitybox-replay-${periodSlug}-chronicle.png`,
    };
  }
  const mainColor = atm.accent;
  const extraDefs: string[] = [];

  // ---- Opener: Giant Token Sculpture + Single Narrative Summary Line ----
  const chronicleLabel = annual.year
    ? (isEn ? `${annual.year} ANNUAL CHRONICLE` : `${annual.year} 年度编码长卷`)
    : annual.is_rolling_365
      ? (isEn ? '365-DAY CHRONICLE' : '近 365 天编码长卷')
      : (isEn ? 'ALL-TIME CHRONICLE' : '全历史编码长卷');

  const dateRange = formatDotDateRange(annual.coverage.start_date, annual.coverage.end_date, isEn);
  const tokParts = formatCompactTokensParts(annual.totals.total_tokens);
  const heroSize = fitFontSize(
    `${tokParts.value}${tokParts.unit}`,
    innerW - 24,
    176,
    118,
    800,
    false,
  );
  const unitSize = Math.round(heroSize * 0.49);

  const coveredDays = Math.max(1, annual.coverage.covered_days ?? 1);
  const activeDays = Math.max(0, annual.coverage.active_days ?? 0);
  const activePct = Math.min(100, Math.round((activeDays / coveredDays) * 100));
  const outStr = formatCompactTokens(annual.totals.total_output_tokens);
  const summaryLine = annual.is_all_time
    ? (isEn
        ? `${activeDays} active days logged · ${annual.totals.total_requests} sessions · ${outStr} generated.`
        : `累计 ${activeDays} 个活跃编码日 · ${annual.totals.total_requests} 次对话 · ${outStr} 输出。`)
    : (isEn
        ? `${activeDays} active days (${activePct}%) · ${annual.totals.total_requests} sessions · ${outStr} generated.`
        : `跨越 ${activeDays} 个活跃编码日（占记录期 ${activePct}%）· ${annual.totals.total_requests} 次对话 · ${outStr} 输出。`);
  const summaryFs = fitFontSize(summaryLine, innerW, isEn ? 28 : 31, 19, 400, false);

  const openerXml = [
    renderEditorialMasthead(width, padX, mastY, tag, 0, 1, nickname, atm, uid, true, annual.is_all_time),
    `<text x="${padX}" y="160" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${isEn ? 19 : 22}" font-weight="700" fill="${mainColor}" letter-spacing="${isEn ? '2.4' : '1.8'}">${escapeXml(chronicleLabel)}</text>`,
    dateRange
      ? `<text x="${width - padX}" y="160" text-anchor="end" font-family="${MONO_FONT}" style="${NUM_STYLE}" font-size="18" font-weight="600" fill="${atm.textSecondary}" letter-spacing="1.0">${escapeXml(dateRange)}</text>`
      : '',
    `<text x="${padX - 2}" y="346" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${heroSize}" font-weight="800" fill="${atm.textPrimary}" letter-spacing="-6.5">${escapeXml(tokParts.value)}${tokParts.unit ? `<tspan font-size="${unitSize}" font-weight="700" fill="${mainColor}" dx="12">${escapeXml(tokParts.unit)}</tspan>` : ''}</text>`,
    `<text x="${padX}" y="416" font-family="${SERIF_FONT}" font-size="${summaryFs}" fill="${atm.textSecondary}">${escapeXml(summaryLine)}</text>`,
  ].join('');

  let curY = 466;

  // ---- Section: Primary Companion & Monthly Cadence ----
  const slide02 = annual.slides.find(s => s.id === 'model_journey');
  const s02Data = (slide02?.data ?? {}) as Record<string, unknown>;
  const topModels = Array.isArray(s02Data.top_models) ? (s02Data.top_models as Array<{ display_name?: string; model?: string; share_pct?: number }>) : [];
  const topModelName = sanitizePosterPublicModelLabel(
    topModels[0]?.display_name || topModels[0]?.model || annual.model_bond?.top_model_display_name || annual.model_bond?.top_model,
    'AI',
  );
  const topShare = Math.round((topModels[0]?.share_pct ?? 0) * 10) / 10;

  const allMonthly = annual.monthly_top_models ?? [];
  const months = allMonthly.length > 12 ? allMonthly.slice(allMonthly.length - 12) : allMonthly;

  const act2Y = curY;
  const chartY = act2Y + 188;
  const chartH = 240;
  const barCount = months.length;
  const maxTok = Math.max(...months.map(m => m.month_tokens || m.tokens || 0), 1);
  let peakIdx = -1;
  let peakVal = -1;
  months.forEach((m, i) => {
    const v = m.month_tokens || m.tokens || 0;
    if (v > peakVal) {
      peakVal = v;
      peakIdx = i;
    }
  });

  const slotW = barCount > 0 ? (barCount <= 6 ? Math.min(124, innerW / barCount) : innerW / barCount) : innerW;
  const totalChartW = slotW * Math.max(1, barCount);
  const chartStartX = padX + (innerW - totalChartW) / 2;
  const barW = Math.min(50, Math.max(24, Math.round(slotW * 0.58)));

  const barsXml = months.map((m, i) => {
    const val = m.month_tokens || m.tokens || 0;
    const bh = Math.max(18, Math.round(Math.pow(val / maxTok, 0.72) * (chartH - 42)));
    const bx = chartStartX + i * slotW + (slotW - barW) / 2;
    const by = chartY + chartH - bh;
    const mName = sanitizePosterPublicModelLabel(m.display_name || m.model, 'Custom Model');
    const col = getModelVisual(mName, atm.isDark, i).color;
    const isPeak = i === peakIdx;
    const mLabel = formatShortMonthLabel(m.month, isEn, isEn && barCount > 8);
    const px = Math.max(padX + 40, Math.min(width - padX - 40, bx + barW / 2));
    return [
      `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${barW}" height="${bh}" rx="6" fill="${col}" opacity="${isPeak ? 1 : 0.82}" />`,
      isPeak && val > 0
        ? `<text x="${px.toFixed(1)}" y="${(by - 14).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" style="${NUM_STYLE}" font-size="20" font-weight="700" fill="${col}">${escapeXml(formatCompactTokens(val))}</text>`
        : '',
      `<text x="${(bx + barW / 2).toFixed(1)}" y="${chartY + chartH + 34}" text-anchor="middle" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="17" font-weight="${isPeak ? 700 : 500}" fill="${isPeak ? col : atm.textSecondary}">${escapeXml(mLabel)}</text>`,
    ].join('');
  }).join('');

  const ribbonY = chartY + chartH + 54;
  const eras = buildChronologicalEras(months, atm.isDark);
  const erasXml = eras.map(era => {
    const x1 = chartStartX + era.startIdx * slotW + 4;
    const x2 = chartStartX + (era.endIdx + 1) * slotW - 4;
    const segW = Math.max(24, x2 - x1);
    const lbl = `${formatEraRangeLabel(era.startMonth, era.endMonth, isEn)} · ${era.model}`;
    const fitted = fitAndTruncate(lbl, Math.max(90, segW + 24), 19, 13.5, 600, false);
    const showLabel = eras.length <= 3 || (era.endIdx - era.startIdx + 1) >= 2;
    const mid = Math.max(padX + 80, Math.min(width - padX - 80, (x1 + x2) / 2));
    return [
      `<rect x="${x1.toFixed(1)}" y="${ribbonY}" width="${segW.toFixed(1)}" height="9" rx="4.5" fill="${era.color}" opacity="0.90" />`,
      showLabel
        ? `<text x="${mid.toFixed(1)}" y="${ribbonY + 34}" text-anchor="middle" font-family="${SANS_FONT}" font-size="${fitted.fs}" font-weight="600" fill="${atm.textPrimary}">${escapeXml(fitted.text)}</text>`
        : '',
    ].join('');
  }).join('');

  const fittedModelTitle = fitAndTruncate(topModelName, innerW - 210, 58, 34, 700, false);
  const act2Xml = [
    `<line x1="${padX}" y1="${act2Y}" x2="${width - padX}" y2="${act2Y}" stroke="${atm.borderStrong}" stroke-width="1.2" />`,
    `<text x="${padX}" y="${act2Y + 48}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${isEn ? 17 : 20}" font-weight="700" fill="${mainColor}" letter-spacing="${isEn ? '2.2' : '1.4'}">${isEn ? 'PRIMARY COMPANION & ERAS' : '同行引擎与逐月流变'}</text>`,
    `<text x="${padX}" y="${act2Y + 122}" font-family="${SERIF_FONT}" font-size="${fittedModelTitle.fs}" font-weight="700" fill="${atm.textPrimary}">${escapeXml(fittedModelTitle.text)}</text>`,
    topShare > 0
      ? `<text x="${width - padX}" y="${act2Y + 122}" text-anchor="end" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="58" font-weight="800" fill="${mainColor}">${topShare}%</text>`
      : '',
    `<line x1="${padX}" y1="${chartY + chartH}" x2="${width - padX}" y2="${chartY + chartH}" stroke="${atm.border}" stroke-width="1.2" />`,
    barsXml,
    erasXml,
  ].join('');
  curY = ribbonY + 80;

  // ---- Symmetrical Dual-Column Spread: Left = Context Resonance (5×10 Matrix), Right = 24H Coding Clock ----
  const splitY = curY;
  const splitH = 468;
  const midX = width / 2;

  const hitPct = Math.max(0, Math.min(100, Number(annual.totals.overall_cache_hit_pct ?? 0)));
  const pricingCoverage = annual.totals.pricing_coverage;
  const isUnpriced = pricingCoverage === 'unpriced' || pricingCoverage === 'empty';
  const isPartial = pricingCoverage === 'partial';
  const pricedPct = Math.max(0, Math.min(100, Math.round(Number(annual.totals.priced_token_pct ?? 0))));
  const isNegativeCache = !hideCost && !isUnpriced && annual.totals.total_cache_saved_usd < 0;
  const showUsd = !hideCost && !isUnpriced && annual.totals.total_cache_saved_usd > 0;
  const savePct = Math.max(0, Math.round(Number(annual.totals.cache_save_pct ?? 0)));
  const compRatio = annual.totals.cache_compression_ratio;
  const leverageStr = compRatio && compRatio >= 1.1 ? `${compRatio.toFixed(1)}×` : `${Math.max(1, 100 / Math.max(1, 100 - hitPct)).toFixed(1)}×`;

  const partialTagEn = isPartial && pricedPct > 0 ? ` (${pricedPct}% priced)` : '';
  const partialTagZh = isPartial && pricedPct > 0 ? `（已计价 ${pricedPct}%）` : '';

  const cacheFoot = showUsd
    ? (isEn
        ? `Est. ${formatUsd(annual.totals.total_cache_saved_usd)} saved${partialTagEn} · −${savePct}%`
        : `省下 ${formatUsd(annual.totals.total_cache_saved_usd)} API 等效价${partialTagZh} · 降本 ${savePct}%`)
    : isNegativeCache
      ? (isEn
          ? `Cache net premium ${formatUsd(Math.abs(annual.totals.total_cache_saved_usd))}${partialTagEn}`
          : `缓存净溢价 ${formatUsd(Math.abs(annual.totals.total_cache_saved_usd))}${partialTagZh}`)
      : isUnpriced && !hideCost
        ? (isEn
            ? `${formatCompactTokens(annual.totals.total_cached_tokens)} recalled · Unpriced`
            : `${formatCompactTokens(annual.totals.total_cached_tokens)} 免重算 · 未计价`)
        : (isEn
            ? `${formatCompactTokens(annual.totals.total_cached_tokens)} recalled · ${leverageStr}${!hideCost ? partialTagEn : ''}`
            : `${formatCompactTokens(annual.totals.total_cached_tokens)} 免重算 · 复用 ${leverageStr}${!hideCost ? partialTagZh : ''}`);
  const cacheFootFs = fitFontSize(cacheFoot, midX - padX - 24, 22, 15, 600, false);

  const miniMatrix = renderResonanceDotMatrix({
    x: padX + 2,
    y: splitY + 98,
    rows: 5,
    cols: 10,
    dotR: 9.5,
    stepX: 42,
    stepY: 34,
    hitPct,
    accent: mainColor,
    atm,
  });

  const slide04 = annual.slides.find(s => s.id === 'rhythm_and_depth');
  const s04Data = (slide04?.data ?? {}) as Record<string, unknown>;
  const hourly = Array.isArray(s04Data.hourly_requests) ? (s04Data.hourly_requests as number[]) : new Array(24).fill(0);
  const peakHour = typeof s04Data.peak_hour === 'number' ? s04Data.peak_hour : null;
  const peakWindow = typeof s04Data.peak_hour_window === 'string' && s04Data.peak_hour_window ? s04Data.peak_hour_window : '—';
  const persona = getChronotypePersonaLabel(
    typeof s04Data.chronotype_id === 'string' ? s04Data.chronotype_id : undefined,
    peakHour,
    isEn,
  );
  const weekly = (s04Data.weekly_rhythm as AnnualWeeklyRhythm | undefined) ?? annual.weekly_rhythm;
  const totalWvw = (weekly?.weekday_requests ?? 0) + (weekly?.weekend_requests ?? 0);
  const wdInt = totalWvw > 0 ? Math.round(weekly.weekday_share_pct) : 0;
  const weInt = totalWvw > 0 ? Math.max(0, 100 - wdInt) : 0;

  const rightCenterX = midX + 40 + (width - padX - midX - 40) / 2;
  const clock = renderPolarAstrolabe(hourly, peakHour, peakWindow, persona, rightCenterX, splitY + 236, 138, atm, uid, {
    innerR: 86,
    compact: true,
    accent: mainColor,
  });
  extraDefs.push(clock.defs);

  const splitXml = [
    `<line x1="${padX}" y1="${splitY}" x2="${width - padX}" y2="${splitY}" stroke="${atm.borderStrong}" stroke-width="1.2" />`,
    `<line x1="${midX}" y1="${splitY + 26}" x2="${midX}" y2="${splitY + splitH - 24}" stroke="${atm.border}" stroke-width="1" />`,
    `<text x="${padX}" y="${splitY + 48}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${isEn ? 17 : 20}" font-weight="700" fill="${mainColor}" letter-spacing="${isEn ? '2.2' : '1.4'}">${isEn ? 'CONTEXT RESONANCE' : '上下文默契'}</text>`,
    miniMatrix,
    `<text x="${padX}" y="${splitY + 362}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="88" font-weight="800" fill="${atm.textPrimary}" letter-spacing="-2.5">${hitPct}<tspan font-size="42" fill="${mainColor}">%</tspan></text>`,
    `<text x="${padX}" y="${splitY + 414}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${cacheFootFs}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(cacheFoot)}</text>`,

    `<text x="${midX + 40}" y="${splitY + 48}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${isEn ? 17 : 20}" font-weight="700" fill="${mainColor}" letter-spacing="${isEn ? '2.2' : '1.4'}">${isEn ? 'CODING CLOCK' : '24H 编码节律'}</text>`,
    clock.svg,
    totalWvw > 0
      ? `<text x="${rightCenterX.toFixed(1)}" y="${splitY + 432}" text-anchor="middle" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="20" font-weight="600" fill="${atm.textSecondary}">${isEn ? `Weekdays ${wdInt}%  ·  Weekends ${weInt}%` : `工作日 ${wdInt}%  ·  周末 ${weInt}%`}</text>`
      : '',
  ].join('');
  curY = splitY + splitH;

  // ---- Section: Three Memorable Frames (3-Column Horizontal Film Strip) ----
  const memY = curY;
  const memH = 278;
  const colW = innerW / 3;
  const nm = annual.night_moment;
  const eb = annual.early_bird_moment;
  const pd = annual.peak_day_story;
  const streakDays = Math.max(0, Number(annual.longest_streak_range?.days ?? 0));
  const longestSession = (s04Data.longest_session ?? null) as { turns?: number } | null;
  const longestTask = (s04Data.longest_task ?? annual.longest_task ?? null) as { duration_sec?: number } | null;
  const deepSteps = Math.max(0, Number(longestSession?.turns ?? 0));
  const deepSec = Math.max(0, Number(longestTask?.duration_sec ?? 0));
  const includeYear = annual.is_all_time;

  const firstSlice = nm
    ? {
        k: isEn ? 'LATEST LIGHT' : '最晚守夜',
        v: nm.time,
        sub: formatShortDateLabel(nm.date, isEn, includeYear),
      }
    : eb
      ? {
          k: isEn ? 'FIRST LIGHT' : '清晨早起',
          v: eb.time,
          sub: formatShortDateLabel(eb.date, isEn, includeYear),
        }
      : {
          k: isEn ? 'FIRST DAY' : '故事起点',
          v: formatShortDateLabel(annual.coverage.first_seen_date || annual.coverage.start_date, isEn, false),
          sub: String(annual.year ?? (isEn ? 'Local Ledger' : '本地账本')),
        };

  const secondSlice = pd
    ? {
        k: isEn ? 'PEAK DAY' : '单日洪峰',
        v: formatCompactTokens(pd.tokens),
        sub: pd.multiplier && pd.multiplier >= 1.5
          ? `${formatShortDateLabel(pd.date, isEn, includeYear)} · ${pd.multiplier}×`
          : formatShortDateLabel(pd.date, isEn, includeYear),
      }
    : {
        k: isEn ? 'DAILY AVG' : '活跃日均',
        v: formatCompactTokens(annual.totals.daily_avg_tokens),
        sub: isEn ? `${annual.totals.total_requests} sessions` : `${annual.totals.total_requests} 次协作`,
      };

  const thirdSlice = {
    k: isEn ? 'STREAK & DEEP DIVE' : '连击与深潜',
    v: streakDays > 0 && deepSteps >= 3
      ? (isEn ? `${streakDays}d · ${deepSteps}` : `${streakDays}天 · ${deepSteps}步`)
      : streakDays > 0
        ? (isEn ? `${streakDays} days` : `${streakDays} 天`)
        : `${deepSteps} ${isEn ? 'steps' : '步'}`,
    sub: deepSec > 0
      ? (isEn ? `Longest run ${formatDurationHuman(deepSec, true)}` : `最长单轮 ${formatDurationHuman(deepSec, false)}`)
      : (isEn ? `${activeDays} active days` : `累计活跃 ${activeDays} 天`),
  };

  const slices = [firstSlice, secondSlice, thirdSlice];
  const memXml = [
    `<line x1="${padX}" y1="${memY}" x2="${width - padX}" y2="${memY}" stroke="${atm.borderStrong}" stroke-width="1.2" />`,
    `<text x="${padX}" y="${memY + 48}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${isEn ? 17 : 20}" font-weight="700" fill="${mainColor}" letter-spacing="${isEn ? '2.2' : '1.4'}">${isEn ? 'MEMORABLE FRAMES' : '难忘时间切片'}</text>`,
    ...slices.map((s, i) => {
      const sx = padX + i * colW;
      const div = i > 0 ? `<line x1="${sx.toFixed(1)}" y1="${memY + 86}" x2="${sx.toFixed(1)}" y2="${memY + 232}" stroke="${atm.border}" stroke-width="1" />` : '';
      const tx = i === 0 ? sx : sx + 28;
      const maxColW = colW - 36;
      const fittedV = fitAndTruncate(s.v, maxColW, 56, 34, 800, false);
      const fittedSub = fitAndTruncate(s.sub, maxColW, 20, 14, 500, false);
      return `${div}
        <text x="${tx.toFixed(1)}" y="${memY + 112}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${isEn ? 15 : 19}" font-weight="600" fill="${atm.textMuted}" letter-spacing="${isEn ? '1.4' : '0.6'}">${escapeXml(s.k)}</text>
        <text x="${tx.toFixed(1)}" y="${memY + 182}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fittedV.fs}" font-weight="800" fill="${atm.textPrimary}" letter-spacing="-1.4">${escapeXml(fittedV.text)}</text>
        <text x="${tx.toFixed(1)}" y="${memY + 226}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fittedSub.fs}" font-weight="500" fill="${atm.textSecondary}">${escapeXml(fittedSub.text)}</text>`;
    }),
  ].join('');
  curY = memY + memH;

  // ---- Finale: Developer Passport + Embossed Seal + Color-Matched Heatmap + MRZ ----
  const finY = curY;
  const archId = annual.profile?.archetype_id || 'steady_craftsman';
  const archSpec = ARCHETYPE_THEMES[archId] ?? ARCHETYPE_THEMES.steady_craftsman!;
  const archTitle = (annual.profile?.archetype_title || '').trim()
    || (isEn ? archSpec.fallbackTitleEn : archSpec.fallbackTitleZh);
  const archDesc = (annual.profile?.archetype_tagline || '').trim()
    || (isEn ? archSpec.fallbackTaglineEn : archSpec.fallbackTaglineZh);

  const fittedArch = fitAndTruncate(archTitle, innerW - 200, isEn ? 60 : 76, 38, 700, false);
  const archDescLines = wrapEditorialLines(archDesc, isEn ? 50 : 42, isEn, 2);

  const sealEdition = annual.year
    ? `EDITION ${annual.year}`
    : annual.is_rolling_365
      ? 'ROLLING 365D'
      : 'ALL-TIME ARCHIVE';
  const seal = renderPassportSeal(width - padX - 84, finY + 144, 82, sealEdition, atm, uid, mainColor);
  extraDefs.push(seal.defs);

  const hmY = finY + 266;
  const hm = renderAdaptiveHeatmap(annual.daily_activity ?? [], padX + 20, hmY + 62, innerW - 40, atm, isEn, mainColor);
  const hmBoxH = hm.height + 84;
  const mrzY = hmY + hmBoxH + 34;
  const totalH = mrzY + 126;

  const hmTitle = annual.is_all_time
    ? (isEn ? 'ALL-TIME ACTIVITY' : '全历史编码足迹')
    : annual.is_rolling_365
      ? (isEn ? '365-DAY ACTIVITY' : '近 365 天编码足迹')
      : (isEn ? 'ANNUAL ACTIVITY' : '年度编码足迹');
  const hmRight = annual.is_all_time
    ? (isEn ? `${activeDays} ACTIVE DAYS` : `${activeDays} 活跃天`)
    : (isEn ? `${activeDays} DAYS · ${activePct}%` : `${activeDays} 活跃天 · ${activePct}%`);

  const mrzCode = buildPassportMrzCode(annual, false);
  const mrzFs = fitFontSize(mrzCode, innerW - 20, 17.5, 12.5, 500, true);
  const colophonStamp = annual.data_availability === 'historical_only'
    ? (isEn ? 'CHRONICLE · PERSISTED HISTORY ONLY' : '年度典藏长卷 · 仅含历史账本')
    : (isEn ? 'CHRONICLE EDITION' : '年度典藏长卷');

  const finaleXml = [
    `<line x1="${padX}" y1="${finY}" x2="${width - padX}" y2="${finY}" stroke="${atm.borderStrong}" stroke-width="1.2" />`,
    `<text x="${padX}" y="${finY + 48}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${isEn ? 17 : 20}" font-weight="700" fill="${mainColor}" letter-spacing="${isEn ? '2.2' : '1.4'}">${isEn ? 'DEVELOPER PASSPORT' : '年度开发者档案'}</text>`,
    `<text x="${padX}" y="${finY + 138}" font-family="${SERIF_FONT}" font-size="${fittedArch.fs}" font-weight="700" fill="${atm.textPrimary}">${escapeXml(fittedArch.text)}</text>`,
    ...archDescLines.map((ln, i) =>
      `<text x="${padX}" y="${finY + 196 + i * 38}" font-family="${SERIF_FONT}" font-size="${isEn ? 25 : 27}" fill="${atm.textSecondary}">${escapeXml(ln)}</text>`,
    ),
    seal.svg,

    `<rect x="${padX}" y="${hmY}" width="${innerW}" height="${hmBoxH}" rx="18" fill="${atm.surface}" stroke="${atm.border}" stroke-width="1" />`,
    `<text x="${padX + 24}" y="${hmY + 40}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${isEn ? 16 : 20}" font-weight="700" fill="${atm.textPrimary}" letter-spacing="${isEn ? '1.6' : '0.6'}">${escapeXml(hmTitle)}</text>`,
    `<text x="${width - padX - 24}" y="${hmY + 40}" text-anchor="end" font-family="${isEn ? MONO_FONT : SANS_FONT}" style="${NUM_STYLE}" font-size="${isEn ? 17 : 19}" font-weight="700" fill="${mainColor}">${escapeXml(hmRight)}</text>`,
    hm.svg,

    `<text x="${width / 2}" y="${mrzY + 18}" text-anchor="middle" font-family="${MONO_FONT}" style="${NUM_STYLE}" font-size="${mrzFs}" fill="${atm.textSecondary}" letter-spacing="1.2">${escapeXml(mrzCode)}</text>`,
    renderMinimalColophon(width, totalH - 46, padX, atm, uid, colophonStamp),
  ].join('');

  const svg = normalizeSvgRgbaAttributes(
    renderAtmosphereShell(width, totalH, atm, uid, openerXml + act2Xml + splitXml + memXml + finaleXml, extraDefs.join(''), false, forPdf),
  );

  return {
    kind: 'annual_long',
    width,
    height: totalH,
    svg,
    suggestedFilename: `gravitybox-replay-${periodSlug}-chronicle.png`,
  };
}
