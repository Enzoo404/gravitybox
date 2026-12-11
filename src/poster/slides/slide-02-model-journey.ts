import {
  formatHumanDate,
  formatHumanMonth,
  type AnnualMonthlyTopModel,
  type AnnualReport,
} from '../../annual-report.js';
import type { AnnualSlideRenderContext } from '../types.js';
import {
  MONO_FONT,
  NUM_STYLE,
  SANS_FONT,
  getModelVisual,
  splitBrandAndModel,
} from '../tokens.js';
import {
  escapeXml,
  estimateTextWidthPx,
  fitFontSize,
  formatCompactTokens,
  formatShortMonthLabel,
  resolveAnnualSpanTone,
  sanitizePosterPublicModelLabel,
  truncateVisual,
} from '../text-layout.js';
import { renderGlassRect, renderModelGlyph } from '../primitives.js';
import { flex, layoutFlexColumn, type FlexColumnResult } from '../layout.js';

interface TopModelEntry {
  model: string;
  display_name: string;
  tokens: number;
  requests: number;
  share_pct: number;
}

// ---- Content-first vertical budget for Ch.02 (see layout.ts) -------------------------------
const CONTENT_TOP = 304;
const SPOTLIGHT_MULTI_H = 248;
const SPOTLIGHT_MULTI_CAP = 10;
const SPOTLIGHT_SOLO_H = 348;
const SPOTLIGHT_SOLO_CAP = 12;
const SOLO_MIDDLE_H = 150;
const SOLO_MIDDLE_CAP = 22;
const ERA_CHROME_H = 306; // header (64) + headroom (46) + xAxis (42) + ribbon (38) + legend (42) + story (46) + padBot (28)
const ERA_WAVE_BASE = 260;
const ERA_WAVE_CAP_MULTI = 196;
const ERA_WAVE_CAP_SOLO = 240;

export interface Slide02LayoutPlan {
  isSolo: boolean;
  restCount: number;
  hasMonths: boolean;
  stack: FlexColumnResult;
}

export function planSlide02Layout(
  annual: AnnualReport,
  ctx: Pick<AnnualSlideRenderContext, 'footerY'>,
  opts?: { restCount?: number; hasMonths?: boolean },
): Slide02LayoutPlan {
  const slide = annual.slides.find(s => s.id === 'model_journey');
  const sData = (slide?.data ?? {}) as Record<string, unknown>;
  const rawTop = Array.isArray(sData.top_models) ? (sData.top_models as TopModelEntry[]) : [];
  const restCount = opts?.restCount ?? Math.min(3, Math.max(0, rawTop.length - 1));
  const isSolo = restCount === 0;
  const monthsLen = Array.isArray(sData.months) && sData.months.length > 0
    ? sData.months.length
    : annual.monthly_top_models.length;
  const hasMonths = opts?.hasMonths ?? monthsLen > 0;

  const spotH = isSolo ? SPOTLIGHT_SOLO_H : SPOTLIGHT_MULTI_H;
  const spotCap = isSolo ? SPOTLIGHT_SOLO_CAP : SPOTLIGHT_MULTI_CAP;
  // Tight content-hugging height for runner-up ladder: head (46) + N rows (66 each) + (N-1) inner gaps (26)
  const midH = isSolo ? SOLO_MIDDLE_H : 46 + restCount * 66 + Math.max(0, restCount - 1) * 26;
  const midCap = isSolo ? SOLO_MIDDLE_CAP : Math.max(0, restCount - 1) * 24 + (3 - restCount) * 20;
  const eraWaveBase = isSolo ? ERA_WAVE_BASE + 36 : ERA_WAVE_BASE + (3 - restCount) * 38;
  const eraCap = hasMonths ? (isSolo ? ERA_WAVE_CAP_SOLO : ERA_WAVE_CAP_MULTI + (3 - restCount) * 40) : 40;
  const eraH = hasMonths ? ERA_CHROME_H + eraWaveBase : 340;

  const stack = layoutFlexColumn(
    CONTENT_TOP,
    ctx.footerY - 24,
    [
      { h: spotH, cap: spotCap },
      { h: midH, cap: midCap },
      { h: eraH, cap: eraCap },
    ],
    [
      { base: 34, cap: 24 },
      { base: 34, cap: 24 },
    ],
  );
  return { isSolo, restCount, hasMonths, stack };
}

/** Fit font size down to minFs, and if still wider than maxW, truncate cleanly to guarantee zero G3 collision. */
function fitAndTruncate(
  text: string,
  maxW: number,
  maxFs: number,
  minFs: number,
  weight: number,
  isMono = false,
): { text: string; fs: number } {
  const fs = fitFontSize(text, maxW, maxFs, minFs, weight, isMono);
  if (estimateTextWidthPx(text, fs, weight, isMono) <= maxW) {
    return { text, fs };
  }
  // Shrink visual budget conservatively so wide uppercase/Latin glyphs never cross maxW
  let budget = Math.max(8, Math.floor((maxW / (fs * 0.62)) * 2));
  let out = truncateVisual(text, budget);
  while (budget > 8 && estimateTextWidthPx(out, fs, weight, isMono) > maxW) {
    budget -= 2;
    out = truncateVisual(text, budget);
  }
  return { text: out, fs };
}

export function renderSlide02ModelJourney(annual: AnnualReport, ctx: AnnualSlideRenderContext): string {
  const { padX, innerW, isEn, atm, uid } = ctx;
  const slide = annual.slides.find(s => s.id === 'model_journey');
  const sData = (slide?.data ?? {}) as Record<string, unknown>;

  const rawTopModels = Array.isArray(sData.top_models) ? (sData.top_models as TopModelEntry[]) : [];
  const topModels = rawTopModels.map(m => ({
    name: sanitizePosterPublicModelLabel(m.display_name || m.model, 'Custom Model'),
    share: Number.isFinite(m.share_pct) ? m.share_pct : 0,
    tokens: Number.isFinite(m.tokens) ? m.tokens : 0,
    requests: Number.isFinite(m.requests) ? m.requests : 0,
  }));
  const modelCount = Math.max(topModels.length, Number(sData.model_count ?? topModels.length));
  const deepThinkingPct = typeof sData.deep_thinking_share_pct === 'number'
    ? Math.round(sData.deep_thinking_share_pct)
    : null;

  const rawMonths = Array.isArray(sData.months) && sData.months.length > 0
    ? (sData.months as AnnualMonthlyTopModel[])
    : annual.monthly_top_models.slice(-12);
  const months = rawMonths.slice(-12).map(m => ({
    month: m.month,
    name: sanitizePosterPublicModelLabel(m.display_name || m.model, 'Custom Model'),
    tokens: Math.max(0, Number(m.month_tokens ?? m.tokens ?? 0)),
    share: Number(m.share_pct ?? 0),
  }));
  const isTruncatedTo12 = annual.monthly_top_models.length > 12;
  const switchCount = typeof sData.switch_count === 'number' ? sData.switch_count : 0;

  const eyebrowY = 136;
  const eyebrow = isEn ? 'PRIMARY ENGINE & EVOLUTION' : '本命引擎与时代演进';

  if (!annual.has_data || topModels.length === 0) {
    const emptyTitle = isEn ? 'Your Core Engine & Stack' : '最默契的主力与演进';
    const emptySub = isEn ? 'No model history recorded in this period yet' : '当前周期暂无模型调用记录';
    const boxY = 440;
    const boxH = 440;
    return [
      `<text x="${padX}" y="${eyebrowY}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="20" font-weight="700" letter-spacing="${isEn ? '2.0' : '1.0'}" fill="${atm.accent}">${escapeXml(eyebrow)}</text>`,
      `<text x="${padX}" y="${eyebrowY + 70}" font-family="${SANS_FONT}" font-size="62" font-weight="900" letter-spacing="${isEn ? '-1.2' : '-0.9'}" fill="${atm.textPrimary}">${escapeXml(emptyTitle)}</text>`,
      `<text x="${padX}" y="${eyebrowY + 128}" font-family="${SANS_FONT}" font-size="30" font-weight="600" fill="${atm.textSecondary}">${escapeXml(emptySub)}</text>`,
      renderGlassRect(padX, boxY, innerW, boxH, 32, atm, uid, { strong: true }),
      `<text x="${padX + innerW / 2}" y="${boxY + boxH / 2}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="24" font-weight="600" fill="${atm.textMuted}">${escapeXml(emptySub)}</text>`,
    ].join('');
  }

  const top1 = topModels[0]!;
  const rest = topModels.slice(1, 4);
  const isSolo = rest.length === 0;
  const callsPerTen = annual.model_bond?.calls_per_ten ?? 0;
  const eraArchetype = String(annual.model_bond?.era_archetype ?? '').trim();

  const plan = planSlide02Layout(annual, ctx, { restCount: rest.length, hasMonths: months.length > 0 });
  const { stack } = plan;
  const f = stack.fill;

  const title = isSolo
    ? (isEn ? 'One Steadfast Partner' : '始终如一的唯一搭档')
    : (isEn ? 'Your Core Engine & Stack' : '最默契的主力与演进');
  const spanTone = resolveAnnualSpanTone(annual);
  const zhSpanPrefix = spanTone === 'all_time'
    ? '全历史'
    : spanTone === 'rolling_365'
      ? '近 365 天'
      : spanTone === 'full_year'
        ? '全年'
        : '今年';
  const top1SubName = truncateVisual(top1.name, 30);
  const sub = !isSolo && callsPerTen >= 2
    ? (isEn
        ? `${callsPerTen} of every 10 exchanges went to ${top1SubName}`
        : `每 10 次协作，有 ${callsPerTen} 次交给 ${top1SubName}`)
    : (isEn
        ? `${top1.share}% of your compute ran on ${top1SubName}`
        : `${zhSpanPrefix} ${top1.share}% 的算力吞吐，都交给了 ${top1SubName}`);

  // Quiet right-aligned model-count metadata on eyebrow balances short CJK titles (zero duplication)
  const eyebrowRight = isSolo
    ? (isEn ? '1 EXCLUSIVE MODEL' : '单一主力模型')
    : (isEn ? `${modelCount} MODELS ACTIVE` : `共协作 ${modelCount} 款模型`);

  const header = [
    `<g class="gb-anim-rise">`,
    `<text x="${padX}" y="${eyebrowY}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="20" font-weight="700" letter-spacing="${isEn ? '2.0' : '1.0'}" fill="${atm.accent}">${escapeXml(eyebrow)}</text>`,
    `<text x="${padX + innerW}" y="${eyebrowY}" text-anchor="end" font-family="${isEn ? MONO_FONT : SANS_FONT}" style="${NUM_STYLE}" font-size="17.5" font-weight="600" fill="${atm.textMuted}">${escapeXml(eyebrowRight)}</text>`,
    `<text x="${padX}" y="${eyebrowY + 70}" font-family="${SANS_FONT}" font-size="${fitFontSize(title, innerW, 62, 38, 900)}" font-weight="900" letter-spacing="${isEn ? '-1.2' : '-0.9'}" fill="${atm.textPrimary}">${escapeXml(title)}</text>`,
    `<text x="${padX}" y="${eyebrowY + 126}" font-family="${SANS_FONT}" font-size="${fitFontSize(sub, innerW, 29, 18, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(sub)}</text>`,
    `</g>`,
  ].join('');

  // ---- Block 0: Spotlight + Share Ring (+ 4B Solo Loyalty Strip when isSolo) ---------------
  const heroY = stack.y[0]!;
  const heroH = stack.h[0]!;
  const { brand, model: shortModelRaw } = splitBrandAndModel(top1.name);
  const ringR = 108;
  const ringCx = padX + innerW - ringR - 54;
  const ringCy = heroY + 112;
  const circ = 2 * Math.PI * ringR;
  const dash = Math.max(24, (circ * Math.min(100, top1.share)) / 100);
  const leftMaxW = ringCx - ringR - 36 - padX;
  const heroFitted = fitAndTruncate(shortModelRaw, leftMaxW, 80, 28, 900);

  const pillTxt = isEn ? '★ #01 PRIMARY ENGINE' : '★ #01 年度本命引擎';
  const pillW = Math.ceil(estimateTextWidthPx(pillTxt, 16, 800, isEn) + 30);
  const showEraBadge = Boolean(eraArchetype) && estimateTextWidthPx(eraArchetype, 15.5, 700, isEn) + pillW + 44 <= leftMaxW + 12;
  const eraBadgeW = showEraBadge ? Math.ceil(estimateTextWidthPx(eraArchetype, 15.5, 700, isEn) + 26) : 0;
  const top1Sub = `${formatCompactTokens(top1.tokens)} Tokens  ·  ${top1.requests.toLocaleString('en-US')} ${isEn ? 'exchanges' : '次深度协作'}`;
  const bondSub = callsPerTen >= 2
    ? (isEn
        ? `${top1.share}% share · ${eraArchetype || 'Primary Partner'}`
        : `算力份额 ${top1.share}%${eraArchetype ? `  ·  ${eraArchetype}` : ''}`)
    : '';

  // 4B: Solo model loyalty strip tucked neatly below the ring & spotlight metrics
  const heroNameY = heroY + 95 + Math.round(heroFitted.fs * 0.84);
  const top1SubY = heroNameY + 44;
  const bondSubY = top1SubY + 30;
  let soloStripSvg = '';
  if (isSolo) {
    const stripY = heroY + 248;
    const stripH = 82;
    const firstDate = annual.coverage.start_date
      ? formatHumanDate(annual.coverage.start_date, annual.locale, true)
      : annual.period_label;
    const streakDays = annual.longest_streak_range?.days ?? 0;
    const loyaltyLabel = isEn ? 'STEADFAST COMPANIONSHIP' : '全程陪伴印记';
    const loyaltyText = isEn
      ? `First paired ${firstDate}  ·  ${streakDays > 0 ? `${streakDays}d max streak  ·  ` : ''}${months.length || 1} active ${months.length === 1 ? 'month' : 'months'}, zero shifts`
      : `首次相遇 ${firstDate}  ·  ${streakDays > 0 ? `最长连击 ${streakDays} 天  ·  ` : ''}${months.length || 1} 个活跃月零换挡`;
    const loyaltyFitted = fitAndTruncate(loyaltyText, innerW - 56, 19.5, 15.5, 700);
    soloStripSvg = [
      renderGlassRect(padX, stripY, innerW, stripH, 22, atm, uid, { alt: atm.isDark }),
      `<text x="${padX + 28}" y="${(stripY + 30).toFixed(1)}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="14.5" font-weight="700" letter-spacing="${isEn ? '1.4' : '0.6'}" fill="${atm.accent}">${escapeXml(loyaltyLabel)}</text>`,
      `<text x="${padX + 28}" y="${(stripY + 62).toFixed(1)}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${loyaltyFitted.fs}" font-weight="700" fill="${atm.textPrimary}">${escapeXml(loyaltyFitted.text)}</text>`,
    ].join('');
  }

  const spotDivY = Math.round(heroY + heroH - 1) + 0.5;
  const spotlight = [
    `<g class="gb-anim-rise">`,
    `<g opacity="${atm.isDark ? '0.08' : '0.06'}">${renderModelGlyph(top1.name, ringCx, ringCy, ringR * 1.38, atm.accent, atm.isDark)}</g>`,
    `<circle cx="${ringCx}" cy="${ringCy.toFixed(1)}" r="${ringR}" fill="none" stroke="${atm.track}" stroke-width="15" />`,
    `<circle cx="${ringCx}" cy="${ringCy.toFixed(1)}" r="${ringR}" fill="none" stroke="${atm.accent}" stroke-width="28" stroke-linecap="round" stroke-dasharray="${dash.toFixed(1)} ${circ.toFixed(1)}" transform="rotate(-90 ${ringCx} ${ringCy.toFixed(1)})" opacity="0.16" />`,
    `<circle cx="${ringCx}" cy="${ringCy.toFixed(1)}" r="${ringR}" fill="none" stroke="${atm.accent}" stroke-width="15" stroke-linecap="round" stroke-dasharray="${dash.toFixed(1)} ${circ.toFixed(1)}" transform="rotate(-90 ${ringCx} ${ringCy.toFixed(1)})" />`,
    `<text x="${ringCx}" y="${(ringCy - 10).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="48" font-weight="900" letter-spacing="-1.4" fill="${atm.textPrimary}">${top1.share}%</text>`,
    `<text x="${ringCx}" y="${(ringCy + 34).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="16" font-weight="600" fill="${atm.textMuted}">${isEn ? 'COMPUTE SHARE' : '算力份额'}</text>`,
    `<rect x="${padX}" y="${(heroY + 16).toFixed(1)}" width="${pillW}" height="34" rx="17" fill="${atm.soft}" />`,
    `<text x="${(padX + pillW / 2).toFixed(1)}" y="${(heroY + 33).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="16" font-weight="800" fill="${atm.accent}">${escapeXml(pillTxt)}</text>`,
    showEraBadge
      ? `<rect x="${padX + pillW + 10}" y="${(heroY + 16).toFixed(1)}" width="${eraBadgeW}" height="34" rx="17" fill="${atm.isDark ? 'rgba(255,255,255,0.07)' : 'rgba(15,23,42,0.06)'}" stroke="${atm.border}" stroke-width="1" /><text x="${(padX + pillW + 10 + eraBadgeW / 2).toFixed(1)}" y="${(heroY + 33).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="15.5" font-weight="700" fill="${atm.textSecondary}">${escapeXml(eraArchetype)}</text>`
      : '',
    brand ? `<text x="${padX}" y="${(heroY + 75).toFixed(1)}" font-family="${MONO_FONT}" font-size="16" font-weight="700" letter-spacing="1.8" fill="${atm.textMuted}">${escapeXml(brand)}</text>` : '',
    `<text x="${padX}" y="${heroNameY.toFixed(1)}" font-family="${SANS_FONT}" font-size="${heroFitted.fs}" font-weight="900" letter-spacing="${heroFitted.fs >= 52 ? '-1.8' : '-0.8'}" fill="${atm.textPrimary}">${escapeXml(heroFitted.text)}</text>`,
    `<text x="${padX}" y="${top1SubY.toFixed(1)}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(top1Sub, leftMaxW + 8, 23, 16, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(top1Sub)}</text>`,
    bondSub && !showEraBadge
      ? `<text x="${padX}" y="${bondSubY.toFixed(1)}" font-family="${SANS_FONT}" font-size="${fitFontSize(bondSub, leftMaxW + 8, 18.5, 15.5, 600)}" font-weight="600" fill="${atm.accent}">${escapeXml(bondSub)}</text>`
      : '',
    soloStripSvg,
    `<line x1="${padX}" y1="${spotDivY}" x2="${padX + innerW}" y2="${spotDivY}" stroke="${atm.borderStrong}" stroke-width="1.1" />`,
    `</g>`,
  ].join('');

  // ---- Block 1: Runner-Up Ladder OR Solo Engine 3-Column Strip -----------------------------
  const listY = stack.y[1]!;
  const listH = stack.h[1]!;
  const hasThinkPill = deepThinkingPct !== null && deepThinkingPct > 0;
  const thinkPillTxt = hasThinkPill
    ? (isEn ? `${deepThinkingPct}% Deep Reasoning` : `${deepThinkingPct}% 深度推理档`)
    : '';
  const thinkPillW = hasThinkPill ? Math.ceil(estimateTextWidthPx(thinkPillTxt, 16, 700) + 30) : 0;

  let middleSvg = '';
  if (isSolo) {
    const soloHeading = isEn ? 'EXCLUSIVE PARTNER PROFILE' : '单主力深度协作画像';
    const sColW = innerW / 3;
    const sMidY = listY + 52 + (listH - 52) * 0.50;
    const avgTokPerReq = Math.round(top1.tokens / Math.max(1, top1.requests));
    const totalSessions = Number(annual.totals.total_sessions ?? 0);
    const peakSoloTokens = months.length > 0 ? Math.max(...months.map(m => m.tokens)) : top1.tokens;
    const soloStats: Array<[string, string, string]> = [
      [formatCompactTokens(avgTokPerReq), isEn ? 'Avg / Exchange' : '单次均耗', atm.textPrimary],
      totalSessions > 0
        ? [totalSessions.toLocaleString('en-US'), isEn ? 'Focused Threads' : '专注会话数', atm.textPrimary]
        : [String(annual.coverage.active_days), isEn ? 'Active Days' : '活跃编码天', atm.textPrimary],
      hasThinkPill
        ? [`${deepThinkingPct}%`, isEn ? 'Deep Reasoning' : '深度推理占比', atm.accent]
        : [formatCompactTokens(peakSoloTokens), isEn ? 'Peak Month' : '巅峰月吞吐', atm.accent],
    ];
    const soloStatsSvg = soloStats
      .map(([v, l, c], i) => {
        const cx = padX + sColW * (i + 0.5);
        const sep =
          i > 0
            ? `<line x1="${(padX + sColW * i).toFixed(1)}" y1="${(sMidY - 36).toFixed(1)}" x2="${(padX + sColW * i).toFixed(1)}" y2="${(sMidY + 42).toFixed(1)}" stroke="${atm.border}" stroke-width="1" />`
            : '';
        return `${sep}<text x="${cx.toFixed(1)}" y="${(sMidY - 12).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(v, sColW - 24, 52, 30, 900)}" font-weight="900" letter-spacing="-1.2" fill="${c}">${escapeXml(v)}</text><text x="${cx.toFixed(1)}" y="${(sMidY + 34).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="18.5" font-weight="600" fill="${atm.textSecondary}">${escapeXml(l)}</text>`;
      })
      .join('');
    middleSvg = [
      `<g class="gb-anim-rise">`,
      `<text x="${padX}" y="${(listY + 22).toFixed(1)}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="18" font-weight="700" letter-spacing="${isEn ? '1.6' : '0.8'}" fill="${atm.textMuted}">${escapeXml(soloHeading)}</text>`,
      soloStatsSvg,
      `</g>`,
    ].join('');
  } else {
    const maxRunner = Math.max(1, ...rest.map(r => r.share));
    const headSpace = 46;
    const itemH = 66;
    const rowGap = rest.length > 1
      ? Math.max(18, (listH - headSpace - rest.length * itemH) / (rest.length - 1))
      : 0;
    const rows = rest
      .map((m, i) => {
        const ry = listY + headSpace + i * (itemH + rowGap);
        const mv = getModelVisual(m.name, atm.isDark, i + 1);
        const barX = padX + 58;
        const barW = innerW - 58;
        const fillW = Math.max(24, Math.round(barW * Math.pow(Math.max(0.01, m.share) / maxRunner, 0.72) * 0.72));
        const rightStatStr = `${m.share.toFixed(1)}%  ${formatCompactTokens(m.tokens)}`;
        const rightStatW = Math.ceil(estimateTextWidthPx(rightStatStr, 27, 800) + 28);
        const nameMaxW = Math.max(180, innerW - 92 - rightStatW);
        const nameFitted = fitAndTruncate(m.name, nameMaxW, 25, 17, 700);
        const sepY = Math.round(ry - rowGap / 2) + 0.5;
        const sep =
          i > 0
            ? `<line x1="${padX}" y1="${sepY}" x2="${padX + innerW}" y2="${sepY}" stroke="${atm.border}" stroke-width="1" />`
            : '';
        return [
          sep,
          renderModelGlyph(m.name, padX + 20, ry + 34, 18, mv.color, atm.isDark),
          `<text x="${barX}" y="${(ry + 24).toFixed(1)}" dominant-baseline="central" font-family="${MONO_FONT}" font-size="17" font-weight="700" fill="${atm.textMuted}">0${i + 2}</text>`,
          `<text x="${barX + 34}" y="${(ry + 24).toFixed(1)}" dominant-baseline="central" font-family="${SANS_FONT}" font-size="${nameFitted.fs}" font-weight="700" fill="${atm.textPrimary}">${escapeXml(nameFitted.text)}</text>`,
          `<text x="${padX + innerW}" y="${(ry + 24).toFixed(1)}" text-anchor="end" dominant-baseline="central" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="26" font-weight="800" fill="${atm.textPrimary}">${m.share.toFixed(1)}%<tspan dx="12" font-size="19" font-weight="600" fill="${atm.textMuted}">${escapeXml(formatCompactTokens(m.tokens))}</tspan></text>`,
          `<rect x="${barX}" y="${(ry + 54).toFixed(1)}" width="${barW}" height="8" rx="4" fill="${atm.track}" />`,
          `<rect class="gb-anim-rise" style="--i:${i}" x="${barX}" y="${(ry + 54).toFixed(1)}" width="${fillW}" height="8" rx="4" fill="${mv.color}" />`,
        ].join('');
      })
      .join('');
    const extraModels = Math.max(0, modelCount - 1 - rest.length);
    const stackHeading = `${isEn ? 'COLLABORATION STACK' : '协作主力梯队'}${extraModels > 0 ? (isEn ? `  ·  +${extraModels} more` : `  ·  另有 ${extraModels} 款`) : ''}`;
    middleSvg = [
      `<g class="gb-anim-rise">`,
      `<text x="${padX}" y="${(listY + 20).toFixed(1)}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="18" font-weight="700" letter-spacing="${isEn ? '1.6' : '0.8'}" fill="${atm.textMuted}">${escapeXml(stackHeading)}</text>`,
      hasThinkPill
        ? `<rect x="${padX + innerW - thinkPillW}" y="${(listY - 4).toFixed(1)}" width="${thinkPillW}" height="34" rx="17" fill="${atm.soft}" /><text x="${(padX + innerW - thinkPillW / 2).toFixed(1)}" y="${(listY + 13).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="16" font-weight="700" fill="${atm.accent}">${escapeXml(thinkPillTxt)}</text>`
        : '',
      rows,
      `</g>`,
    ].join('');
  }

  // ---- Block 2: Content-First Monthly Era Wave & Ribbon Card -------------------------------
  const eraY = stack.y[2]!;
  const eraH = stack.h[2]!;
  const padIn = 34;
  const chartX = padX + padIn;
  const chartW = innerW - padIn * 2;
  const gold = atm.isDark ? '#FCD34D' : '#D97706';

  if (months.length === 0) {
    return header + spotlight + middleSvg + renderGlassRect(padX, eraY, innerW, eraH, 30, atm, uid, { strong: true });
  }

  const peakM = [...months].sort((a, b) => b.tokens - a.tokens)[0]!;
  const maxTok = Math.max(1, ...months.map(r => r.tokens));
  const waveTop = eraY + 112;
  const waveH = Math.max(150, Math.round(eraH - ERA_CHROME_H));
  const colGap = months.length > 8 ? 12 : months.length > 5 ? 16 : 24;
  const maxBarW = months.length > 8 ? 64 : months.length >= 5 ? 92 : 84;
  const barW = Math.min(maxBarW, Math.max(24, Math.floor((chartW - colGap * Math.max(0, months.length - 1)) / months.length)));
  const totBarsW = months.length * barW + Math.max(0, months.length - 1) * colGap;
  const startBX = chartX + Math.round((chartW - totBarsW) / 2);

  // Subtle horizontal reference gridlines (25/50/75/100%) aid peak comparison and eliminate hollow voids
  const refGridStroke = atm.isDark ? 'rgba(255,255,255,0.12)' : 'rgba(15,23,42,0.14)';
  const refGrid = [0.25, 0.5, 0.75, 1.0]
    .map(ratio => {
      const gy = Math.round(waveTop + waveH * (1 - ratio)) + 0.5;
      return `<line x1="${chartX}" y1="${gy}" x2="${chartX + chartW}" y2="${gy}" stroke="${refGridStroke}" stroke-width="1" stroke-dasharray="4 6" />`;
    })
    .join('');

  const trans = annual.model_bond?.transition_moment ?? null;
  const incYear = annual.is_all_time || annual.is_rolling_365;
  const transIdx = trans && !isTruncatedTo12 ? months.findIndex(m => m.month === trans.month) : -1;

  const barCoords: Array<{ bx: number; by: number; bh: number; month: string }> = [];
  const waveBars = months
    .map((row, i) => {
      const mv = getModelVisual(row.name, atm.isDark, i);
      const bx = startBX + i * (barW + colGap);
      const bh = Math.max(18, Math.round(Math.pow(row.tokens / maxTok, 0.58) * waveH));
      const by = waveTop + waveH - bh;
      barCoords.push({ bx, by, bh, month: row.month });
      const isPeak = row.month === peakM.month;
      const mLbl = formatShortMonthLabel(row.month, isEn, months.length >= 9);
      const pkBadge = isEn ? `★ ${formatCompactTokens(row.tokens)}` : `★ 巅峰 ${formatCompactTokens(row.tokens)}`;
      const compactPk = `★ ${formatCompactTokens(row.tokens)}`;
      const pkDisplay = months.length > 8 ? compactPk : pkBadge;
      const pkTextX = Math.max(chartX + 58, Math.min(chartX + chartW - 58, bx + barW / 2));
      return [
        `<rect class="gb-anim-bar" style="--i:${i}" x="${bx}" y="${by.toFixed(1)}" width="${barW}" height="${bh}" rx="${Math.min(12, Math.round(barW / 2.6))}" fill="${mv.color}" opacity="${isPeak ? '1' : '0.84'}"${isPeak ? ` stroke="${gold}" stroke-width="2.2"` : ''} />`,
        isPeak
          ? `<text x="${pkTextX.toFixed(1)}" y="${(by - 14).toFixed(1)}" text-anchor="middle" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="16" font-weight="800" fill="${gold}">${escapeXml(pkDisplay)}</text>`
          : '',
        `<text x="${(bx + barW / 2).toFixed(1)}" y="${(waveTop + waveH + 26).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="16.5" font-weight="${isPeak ? 800 : 600}" fill="${isPeak ? gold : atm.textMuted}">${escapeXml(mLbl)}</text>`,
      ].join('');
    })
    .join('');

  // Consecutive-month Era Ribbon strictly aligned pixel-for-pixel to the bar columns above
  interface EraSpan {
    model: string;
    startIdx: number;
    endIdx: number;
    startMonth: string;
    endMonth: string;
    count: number;
    color: string;
  }
  const eras: EraSpan[] = [];
  months.forEach((row, idx) => {
    const prev = eras[eras.length - 1];
    if (prev && prev.model === row.name) {
      prev.endIdx = idx;
      prev.endMonth = row.month;
      prev.count++;
    } else {
      eras.push({
        model: row.name,
        startIdx: idx,
        endIdx: idx,
        startMonth: row.month,
        endMonth: row.month,
        count: 1,
        color: getModelVisual(row.name, atm.isDark).color,
      });
    }
  });
  const ribY = waveTop + waveH + 46;
  const ribH = 38;
  const ribSegs = eras
    .map((e) => {
      const firstBar = barCoords[e.startIdx]!;
      const lastBar = barCoords[e.endIdx]!;
      const segX = firstBar.bx;
      const sw = Math.max(24, lastBar.bx + barW - firstBar.bx);
      const m1 = Number(e.startMonth.slice(5, 7));
      const m2 = Number(e.endMonth.slice(5, 7));
      let span: string;
      if (e.startMonth === e.endMonth) {
        span = isEn ? formatShortMonthLabel(e.startMonth, true) : `${m1}月`;
      } else if (isEn) {
        const fullEn = `${formatShortMonthLabel(e.startMonth, true)}–${formatShortMonthLabel(e.endMonth, true)}`;
        span = estimateTextWidthPx(fullEn, 15.5, 800) + 14 <= sw ? fullEn : `${m1}–${m2}`;
      } else {
        span = `${m1}–${m2}月`;
      }
      const spanFs = fitFontSize(span, Math.max(20, sw - 12), 15.5, 13, 800);
      return `<rect x="${segX}" y="${ribY.toFixed(1)}" width="${sw}" height="${ribH}" rx="10" fill="${e.color}" opacity="0.92" />${sw >= 40 ? `<text x="${(segX + sw / 2).toFixed(1)}" y="${(ribY + ribH / 2).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="${spanFs}" font-weight="800" fill="#FFFFFF">${escapeXml(span)}</text>` : ''}`;
    })
    .join('');

  // Collision-free transition pointer (dynamically sized to available horizontal room)
  let transMarkerSvg = '';
  if (trans && transIdx >= 0 && barCoords[transIdx]) {
    const tc = barCoords[transIdx]!;
    const transM = formatHumanMonth(trans.month, annual.locale, incYear);
    const toRaw = sanitizePosterPublicModelLabel(trans.to_display_name || trans.to_model, top1.name);
    const isPeakCollision = tc.month === peakM.month;
    const anchorX = tc.bx + barW / 2;
    const preferLeft = anchorX > chartX + chartW * 0.42;
    const maxPillAvail = isPeakCollision
      ? Math.max(180, (preferLeft ? tc.bx - 22 - chartX : chartX + chartW - (tc.bx + barW + 22)))
      : Math.min(chartW - 20, 420);
    const prefix = isEn ? `↳ ${transM} · ` : `↳ ${transM}切至 `;
    const modelRawShort = splitBrandAndModel(toRaw).model;
    const fullCandidate = `${prefix}${modelRawShort}`;
    const fittedMarker = fitAndTruncate(fullCandidate, maxPillAvail - 24, 15.5, 14, 700);
    const markerTxt = fittedMarker.text;
    const mw = Math.min(maxPillAvail, Math.ceil(estimateTextWidthPx(markerTxt, fittedMarker.fs, 700, false) + 24));
    const mh = 28;
    if (!isPeakCollision) {
      const pillX = Math.max(chartX, Math.min(chartX + chartW - mw, Math.round(anchorX - mw / 2)));
      const pillY = Math.max(eraY + 64, Math.min(tc.by - mh - 14, waveTop - 10));
      const lineTop = pillY + mh + 2;
      const lineBot = Math.max(lineTop + 4, tc.by - 5);
      transMarkerSvg = [
        `<g class="gb-anim-fade">`,
        `<line x1="${anchorX.toFixed(1)}" y1="${lineTop.toFixed(1)}" x2="${anchorX.toFixed(1)}" y2="${lineBot.toFixed(1)}" stroke="${atm.accent}" stroke-width="1.4" stroke-dasharray="3 3" opacity="0.85" />`,
        `<circle cx="${anchorX.toFixed(1)}" cy="${(tc.by - 2).toFixed(1)}" r="3.5" fill="${atm.accent}" />`,
        `<rect x="${pillX}" y="${pillY.toFixed(1)}" width="${mw}" height="${mh}" rx="14" fill="${atm.isDark ? 'rgba(15,23,42,0.82)' : '#FFFFFF'}" stroke="${atm.accent}" stroke-opacity="0.55" stroke-width="1.2" />`,
        `<text x="${(pillX + mw / 2).toFixed(1)}" y="${(pillY + mh / 2).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="${fittedMarker.fs}" font-weight="700" fill="${atm.accent}">${escapeXml(markerTxt)}</text>`,
        `</g>`,
      ].join('');
    } else {
      const pillX = preferLeft
        ? Math.max(chartX, Math.round(tc.bx - mw - 22))
        : Math.min(chartX + chartW - mw, Math.round(tc.bx + barW + 22));
      const pillY = Math.max(eraY + 68, Math.round(tc.by + 6));
      const lineStartX = preferLeft ? pillX + mw : pillX;
      const lineEndX = preferLeft ? tc.bx - 3 : tc.bx + barW + 3;
      const lineY = pillY + mh / 2;
      transMarkerSvg = [
        `<g class="gb-anim-fade">`,
        `<line x1="${lineStartX.toFixed(1)}" y1="${lineY.toFixed(1)}" x2="${lineEndX.toFixed(1)}" y2="${lineY.toFixed(1)}" stroke="${atm.accent}" stroke-width="1.5" stroke-dasharray="3 3" opacity="0.88" />`,
        `<circle cx="${lineEndX.toFixed(1)}" cy="${lineY.toFixed(1)}" r="3.5" fill="${atm.accent}" />`,
        `<rect x="${pillX}" y="${pillY.toFixed(1)}" width="${mw}" height="${mh}" rx="14" fill="${atm.isDark ? 'rgba(15,23,42,0.88)' : '#FFFFFF'}" stroke="${atm.accent}" stroke-opacity="0.60" stroke-width="1.2" />`,
        `<text x="${(pillX + mw / 2).toFixed(1)}" y="${(pillY + mh / 2).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="${fittedMarker.fs}" font-weight="700" fill="${atm.accent}">${escapeXml(markerTxt)}</text>`,
        `</g>`,
      ].join('');
    }
  }

  // Unique model legend prioritized by compute contribution (primary & peak engines always lead)
  const modelAgg = new Map<string, { model: string; count: number; tokens: number; color: string; priority: number }>();
  for (const r of months) {
    const existing = modelAgg.get(r.name);
    if (existing) {
      existing.count += 1;
      existing.tokens += r.tokens;
    } else {
      const prio = (r.name === top1.name ? 2 : 0) + (r.name === peakM.name ? 1 : 0);
      modelAgg.set(r.name, {
        model: r.name,
        count: 1,
        tokens: r.tokens,
        color: getModelVisual(r.name, atm.isDark).color,
        priority: prio,
      });
    }
  }
  const uniq = [...modelAgg.values()].sort(
    (a, b) => b.priority - a.priority || b.tokens - a.tokens || b.count - a.count,
  );
  let lx = chartX;
  const legY = ribY + ribH + 34;
  const shownModels: Array<{ model: string; count: number; color: string }> = [];
  const legParts: string[] = [];
  const maxItemBudget = uniq.length <= 2 ? 32 : uniq.length === 3 ? 26 : 22;
  const moreReserveW = uniq.length > 3 ? 86 : 0;
  for (let idx = 0; idx < uniq.length; idx++) {
    const u = uniq[idx]!;
    const suffix = isEn ? ` (${u.count}m)` : ` (${u.count} 个月)`;
    const lbl = `${truncateVisual(u.model, maxItemBudget)}${suffix}`;
    const itemW = Math.ceil(estimateTextWidthPx(lbl, 16, 700) + 32);
    const hasMoreAfter = idx < uniq.length - 1;
    const limitRight = chartX + chartW - (hasMoreAfter ? moreReserveW : 0);
    if (lx + itemW > limitRight && shownModels.length > 0) break;
    shownModels.push(u);
    legParts.push(
      `<circle cx="${lx + 6}" cy="${(legY - 5).toFixed(1)}" r="5.5" fill="${u.color}" /><text x="${lx + 18}" y="${legY.toFixed(1)}" font-family="${SANS_FONT}" font-size="16" font-weight="700" fill="${atm.textSecondary}">${escapeXml(lbl)}</text>`,
    );
    lx += itemW + 10;
  }
  const hiddenCount = uniq.length - shownModels.length;
  if (hiddenCount > 0) {
    const moreTxt = isEn ? `+${hiddenCount} more` : `+${hiddenCount} 款`;
    legParts.push(
      `<text x="${lx + 4}" y="${legY.toFixed(1)}" font-family="${SANS_FONT}" font-size="15.5" font-weight="600" fill="${atm.textMuted}">${escapeXml(moreTxt)}</text>`,
    );
  }
  const legSvg = legParts.join('');

  const switchLabel = switchCount > 0
    ? (isEn ? `${switchCount} ERA ${switchCount === 1 ? 'SHIFT' : 'SHIFTS'}` : `${switchCount} 次主力换挡`)
    : (isEn ? 'ONE STEADY LEADER' : '全程一以贯之');
  const swW = Math.ceil(estimateTextWidthPx(switchLabel, 15.5, 700, isEn) + 28);

  const eraHeading = isTruncatedTo12
    ? (isEn ? 'LAST 12 ACTIVE MONTHS' : '近 12 个活跃月算力波峰与时代色带')
    : (isEn ? 'MONTHLY ERA WAVEFORM' : '逐月算力波峰与时代色带');

  const peakMonthHuman = formatHumanMonth(peakM.month, annual.locale, incYear);
  let storyTxt: string;
  if (trans && !isTruncatedTo12) {
    const transM = formatHumanMonth(trans.month, annual.locale, incYear);
    const toName = truncateVisual(sanitizePosterPublicModelLabel(trans.to_display_name || trans.to_model, top1.name), 28);
    storyTxt = isEn
      ? `Shifted to ${toName} in ${transM}, peaking at ${formatCompactTokens(peakM.tokens)} in ${peakMonthHuman}.`
      : `${transM}主力切换至 ${toName}，并在 ${peakMonthHuman}冲上峰值 ${formatCompactTokens(peakM.tokens)}。`;
  } else if (switchCount === 0) {
    storyTxt = isEn
      ? `Stayed devoted to ${top1SubName} across ${months.length} active ${months.length === 1 ? 'month' : 'months'}, peaking at ${formatCompactTokens(peakM.tokens)} in ${peakMonthHuman}.`
      : `横跨 ${months.length} 个活跃月始终笃定 ${top1SubName}，${peakMonthHuman}达峰值 ${formatCompactTokens(peakM.tokens)}。`;
  } else {
    storyTxt = isEn
      ? `Across ${months.length} active months, ${peakMonthHuman} surged to ${formatCompactTokens(peakM.tokens)} with ${truncateVisual(peakM.name, 26)}.`
      : `${months.length} 个活跃月中，${peakMonthHuman}在 ${truncateVisual(peakM.name, 26)} 领衔下冲上峰值 ${formatCompactTokens(peakM.tokens)}。`;
  }

  const storyFitted = fitAndTruncate(storyTxt, chartW, 19.5, 15.5, 600);
  const storyY = legY + Math.round(flex(36, 4, f));

  const eraCard = [
    `<g class="gb-anim-rise">`,
    renderGlassRect(padX, eraY, innerW, eraH, 30, atm, uid, { strong: true }),
    `<text x="${chartX}" y="${(eraY + 42).toFixed(1)}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="18" font-weight="700" letter-spacing="${isEn ? '1.6' : '0.8'}" fill="${atm.textMuted}">${escapeXml(eraHeading)}</text>`,
    `<rect x="${padX + innerW - padIn - swW}" y="${(eraY + 20).toFixed(1)}" width="${swW}" height="32" rx="16" fill="${atm.soft}" />`,
    `<text x="${(padX + innerW - padIn - swW / 2).toFixed(1)}" y="${(eraY + 36).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="15.5" font-weight="700" fill="${atm.accent}">${escapeXml(switchLabel)}</text>`,
    refGrid,
    waveBars,
    ribSegs,
    transMarkerSvg,
    legSvg,
    `<text x="${chartX}" y="${storyY.toFixed(1)}" font-family="${SANS_FONT}" font-size="${storyFitted.fs}" font-weight="600" fill="${atm.textPrimary}">${escapeXml(storyFitted.text)}</text>`,
    `</g>`,
  ].join('');

  return header + spotlight + middleSvg + eraCard;
}
