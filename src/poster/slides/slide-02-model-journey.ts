import {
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
  sanitizePosterPublicLabel,
  truncateVisual,
} from '../text-layout.js';
import { renderGlassRect, renderModelGlyph } from '../primitives.js';

interface TopModelEntry {
  model: string;
  display_name: string;
  tokens: number;
  requests: number;
  share_pct: number;
}

export function renderSlide02ModelJourney(annual: AnnualReport, ctx: AnnualSlideRenderContext): string {
  const { padX, innerW, isEn, atm, uid, footerY } = ctx;
  const slide = annual.slides.find(s => s.id === 'model_journey');
  const sData = (slide?.data ?? {}) as Record<string, unknown>;

  const rawTopModels = Array.isArray(sData.top_models) ? (sData.top_models as TopModelEntry[]) : [];
  const topModels = rawTopModels.map(m => ({
    name: sanitizePosterPublicLabel(m.display_name || m.model, 'Custom Model'),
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
    name: sanitizePosterPublicLabel(m.display_name || m.model, 'Custom Model'),
    tokens: Math.max(0, Number(m.month_tokens ?? m.tokens ?? 0)),
    share: Number(m.share_pct ?? 0),
  }));
  const isTruncatedTo12 = annual.monthly_top_models.length > 12;
  const switchCount = typeof sData.switch_count === 'number' ? sData.switch_count : 0;

  const eyebrowY = 140;
  const eyebrow = isEn ? 'PRIMARY ENGINE & EVOLUTION' : '本命引擎与时代演进';

  if (!annual.has_data || topModels.length === 0) {
    const emptyTitle = isEn ? 'Your Core Engine & Stack' : '最默契的主力与演进';
    const emptySub = isEn ? 'No model history recorded in this period yet' : '当前周期暂无模型调用记录';
    const boxY = 400;
    const boxH = footerY - boxY - 40;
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
  const sub = !isSolo && callsPerTen >= 2
    ? (isEn
        ? `${callsPerTen} of every 10 exchanges went to ${top1.name}`
        : `每 10 次协作，有 ${callsPerTen} 次交给 ${top1.name}`)
    : (isEn
        ? `${top1.share}% of your compute ran on ${top1.name}`
        : `${zhSpanPrefix} ${top1.share}% 的算力吞吐，都交给了 ${top1.name}`);

  const header = [
    `<g class="gb-anim-rise">`,
    `<text x="${padX}" y="${eyebrowY}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="20" font-weight="700" letter-spacing="${isEn ? '2.0' : '1.0'}" fill="${atm.accent}">${escapeXml(eyebrow)}</text>`,
    `<text x="${padX}" y="${eyebrowY + 70}" font-family="${SANS_FONT}" font-size="${fitFontSize(title, innerW, 62, 38, 900)}" font-weight="900" letter-spacing="${isEn ? '-1.2' : '-0.9'}" fill="${atm.textPrimary}">${escapeXml(title)}</text>`,
    `<text x="${padX}" y="${eyebrowY + 128}" font-family="${SANS_FONT}" font-size="${fitFontSize(sub, innerW, 30, 19, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(sub)}</text>`,
    `</g>`,
  ].join('');

  // Top Frameless Spotlight + Single Unambiguous % Arc + Elevated Bond/Archetype Narrative
  const heroY = 314;
  const heroH = 426;
  const { brand, model: shortModel } = splitBrandAndModel(top1.name);
  const ringR = 104;
  const ringCx = padX + innerW - ringR - 14;
  const ringCy = heroY + 168;
  const circ = 2 * Math.PI * ringR;
  const dash = Math.max(24, (circ * Math.min(100, top1.share)) / 100);
  const leftMaxW = innerW - ringR * 2 - 72;
  const heroNameFs = fitFontSize(shortModel, leftMaxW, 86, 40, 900);

  const pillTxt = isEn ? '★ #01 PRIMARY ENGINE' : '★ #01 年度本命引擎';
  const pillW = Math.ceil(estimateTextWidthPx(pillTxt, 16.5, 800, isEn) + 34);
  const showEraBadge = Boolean(eraArchetype) && estimateTextWidthPx(eraArchetype, 16, 700, isEn) + pillW + 46 <= leftMaxW + 24;
  const eraBadgeW = showEraBadge ? Math.ceil(estimateTextWidthPx(eraArchetype, 16, 700, isEn) + 28) : 0;
  const top1Sub = `${formatCompactTokens(top1.tokens)} Tokens  ·  ${top1.requests.toLocaleString('en-US')} ${isEn ? 'exchanges' : '次深度协作'}`;
  const bondSub = callsPerTen >= 2
    ? (isEn
        ? `${top1.share}% share · ${eraArchetype || 'Primary Partner'}`
        : `算力份额 ${top1.share}%${eraArchetype ? `  ·  ${eraArchetype}` : ''}`)
    : '';

  const spotlight = [
    `<g class="gb-anim-rise">`,
    `<g opacity="${atm.isDark ? '0.08' : '0.06'}">${renderModelGlyph(top1.name, ringCx, ringCy, ringR * 1.48, atm.accent, atm.isDark)}</g>`,
    `<circle cx="${ringCx}" cy="${ringCy}" r="${ringR}" fill="none" stroke="${atm.track}" stroke-width="15" />`,
    `<circle cx="${ringCx}" cy="${ringCy}" r="${ringR}" fill="none" stroke="${atm.accent}" stroke-width="28" stroke-linecap="round" stroke-dasharray="${dash.toFixed(1)} ${circ.toFixed(1)}" transform="rotate(-90 ${ringCx} ${ringCy})" opacity="0.16" />`,
    `<circle cx="${ringCx}" cy="${ringCy}" r="${ringR}" fill="none" stroke="${atm.accent}" stroke-width="15" stroke-linecap="round" stroke-dasharray="${dash.toFixed(1)} ${circ.toFixed(1)}" transform="rotate(-90 ${ringCx} ${ringCy})" />`,
    `<text x="${ringCx}" y="${ringCy - 8}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="48" font-weight="900" letter-spacing="-1.4" fill="${atm.textPrimary}">${top1.share}%</text>`,
    `<text x="${ringCx}" y="${ringCy + 34}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="16.5" font-weight="600" fill="${atm.textMuted}">${isEn ? 'COMPUTE SHARE' : '算力份额'}</text>`,
    `<rect x="${padX}" y="${heroY + 18}" width="${pillW}" height="34" rx="17" fill="${atm.soft}" />`,
    `<text x="${(padX + pillW / 2).toFixed(1)}" y="${heroY + 35}" text-anchor="middle" dominant-baseline="central" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="16" font-weight="800" fill="${atm.accent}">${escapeXml(pillTxt)}</text>`,
    showEraBadge
      ? `<rect x="${padX + pillW + 10}" y="${heroY + 18}" width="${eraBadgeW}" height="34" rx="17" fill="${atm.isDark ? 'rgba(255,255,255,0.07)' : 'rgba(15,23,42,0.06)'}" stroke="${atm.border}" stroke-width="1" /><text x="${(padX + pillW + 10 + eraBadgeW / 2).toFixed(1)}" y="${heroY + 35}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="16" font-weight="700" fill="${atm.textSecondary}">${escapeXml(eraArchetype)}</text>`
      : '',
    brand ? `<text x="${padX}" y="${heroY + 102}" font-family="${MONO_FONT}" font-size="16.5" font-weight="700" letter-spacing="1.8" fill="${atm.textMuted}">${escapeXml(brand)}</text>` : '',
    `<text x="${padX}" y="${heroY + 188}" font-family="${SANS_FONT}" font-size="${heroNameFs}" font-weight="900" letter-spacing="-2" fill="${atm.textPrimary}">${escapeXml(shortModel)}</text>`,
    `<text x="${padX}" y="${heroY + 248}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(top1Sub, leftMaxW + 10, 24, 16.5, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(top1Sub)}</text>`,
    bondSub && !showEraBadge
      ? `<text x="${padX}" y="${heroY + 290}" font-family="${SANS_FONT}" font-size="${fitFontSize(bondSub, leftMaxW + 10, 19.5, 16, 600)}" font-weight="600" fill="${atm.accent}">${escapeXml(bondSub)}</text>`
      : '',
    `<line x1="${padX}" y1="${heroY + heroH - 24}" x2="${padX + innerW}" y2="${heroY + heroH - 24}" stroke="${atm.borderStrong}" stroke-width="1.1" />`,
    `</g>`,
  ].join('');

  // Middle: Frameless Hairline Runner-Up Ladder OR Solo Engine 3-Column Strip
  const listY = heroY + heroH;
  const listH = isSolo ? 320 : 412;
  const hasThinkPill = deepThinkingPct !== null && deepThinkingPct > 0;
  const thinkPillTxt = hasThinkPill
    ? (isEn ? `${deepThinkingPct}% Deep Reasoning` : `${deepThinkingPct}% 深度推理档`)
    : '';
  const thinkPillW = hasThinkPill ? Math.ceil(estimateTextWidthPx(thinkPillTxt, 16.5, 700) + 32) : 0;

  let middleSvg = '';
  if (isSolo) {
    const soloNote = isEn
      ? `Exclusive partner across all ${months.length || 1} active ${months.length === 1 ? 'month' : 'months'}`
      : `横跨全部 ${months.length || 1} 个活跃月，始终如一的唯一主力`;
    const sColW = innerW / 3;
    const sMidY = listY + 196;
    const soloStats: Array<[string, string, string]> = [
      [formatCompactTokens(top1.tokens), isEn ? 'Total Volume' : '累计吞吐', atm.textPrimary],
      [top1.requests.toLocaleString('en-US'), isEn ? 'Exchanges' : '累计深度协作', atm.textPrimary],
      hasThinkPill
        ? [`${deepThinkingPct}%`, isEn ? 'Deep Reasoning' : '深度推理占比', atm.accent]
        : [String(annual.coverage.active_days), isEn ? 'Active Days' : '活跃开发天', atm.accent],
    ];
    const soloStatsSvg = soloStats
      .map(([v, l, c], i) => {
        const cx = padX + sColW * (i + 0.5);
        const sep =
          i > 0
            ? `<line x1="${(padX + sColW * i).toFixed(1)}" y1="${sMidY - 36}" x2="${(padX + sColW * i).toFixed(1)}" y2="${sMidY + 42}" stroke="${atm.border}" stroke-width="1" />`
            : '';
        return `${sep}<text x="${cx.toFixed(1)}" y="${sMidY - 12}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(v, sColW - 24, 52, 30, 900)}" font-weight="900" letter-spacing="-1.2" fill="${c}">${escapeXml(v)}</text><text x="${cx.toFixed(1)}" y="${sMidY + 34}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="18.5" font-weight="600" fill="${atm.textSecondary}">${escapeXml(l)}</text>`;
      })
      .join('');
    middleSvg = [
      `<g class="gb-anim-rise">`,
      `<text x="${padX}" y="${listY + 46}" font-family="${SANS_FONT}" font-size="${fitFontSize(soloNote, innerW - thinkPillW - 20, 23, 16.5, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(soloNote)}</text>`,
      hasThinkPill
        ? `<rect x="${padX + innerW - thinkPillW}" y="${listY + 22}" width="${thinkPillW}" height="34" rx="17" fill="${atm.soft}" /><text x="${(padX + innerW - thinkPillW / 2).toFixed(1)}" y="${listY + 39}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="16" font-weight="700" fill="${atm.accent}">${escapeXml(thinkPillTxt)}</text>`
        : '',
      soloStatsSvg,
      `</g>`,
    ].join('');
  } else {
    const maxRunner = Math.max(1, ...rest.map(r => r.share));
    const rowH = 108;
    const rows = rest
      .map((m, i) => {
        const ry = listY + 62 + i * rowH;
        const mv = getModelVisual(m.name, atm.isDark, i + 1);
        const barX = padX + 58;
        const barW = innerW - 58;
        const fillW = Math.max(24, Math.round(barW * Math.pow(Math.max(0.01, m.share) / maxRunner, 0.72) * 0.72));
        const sep =
          i > 0
            ? `<line x1="${padX}" y1="${ry - 14}" x2="${padX + innerW}" y2="${ry - 14}" stroke="${atm.border}" stroke-width="1" />`
            : '';
        return [
          sep,
          renderModelGlyph(m.name, padX + 20, ry + 34, 18, mv.color, atm.isDark),
          `<text x="${barX}" y="${ry + 24}" dominant-baseline="central" font-family="${MONO_FONT}" font-size="17" font-weight="700" fill="${atm.textMuted}">0${i + 2}</text>`,
          `<text x="${barX + 34}" y="${ry + 24}" dominant-baseline="central" font-family="${SANS_FONT}" font-size="26" font-weight="700" fill="${atm.textPrimary}">${escapeXml(truncateVisual(m.name, 26))}</text>`,
          `<text x="${padX + innerW}" y="${ry + 24}" text-anchor="end" dominant-baseline="central" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="27" font-weight="800" fill="${atm.textPrimary}">${m.share.toFixed(1)}%<tspan dx="12" font-size="19" font-weight="600" fill="${atm.textMuted}">${escapeXml(formatCompactTokens(m.tokens))}</tspan></text>`,
          `<rect x="${barX}" y="${ry + 54}" width="${barW}" height="8" rx="4" fill="${atm.track}" />`,
          `<rect class="gb-anim-rise" style="--i:${i}" x="${barX}" y="${ry + 54}" width="${fillW}" height="8" rx="4" fill="${mv.color}" />`,
        ].join('');
      })
      .join('');
    const extraModels = Math.max(0, modelCount - 1 - rest.length);
    const stackHeading = `${isEn ? 'COLLABORATION STACK' : '协作主力梯队'}${extraModels > 0 ? (isEn ? `  ·  +${extraModels} more` : `  ·  另有 ${extraModels} 款`) : ''}`;
    middleSvg = [
      `<g class="gb-anim-rise">`,
      `<text x="${padX}" y="${listY + 20}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="18" font-weight="700" letter-spacing="${isEn ? '1.6' : '0.8'}" fill="${atm.textMuted}">${escapeXml(stackHeading)}</text>`,
      hasThinkPill
        ? `<rect x="${padX + innerW - thinkPillW}" y="${listY - 4}" width="${thinkPillW}" height="34" rx="17" fill="${atm.soft}" /><text x="${(padX + innerW - thinkPillW / 2).toFixed(1)}" y="${listY + 13}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="16" font-weight="700" fill="${atm.accent}">${escapeXml(thinkPillTxt)}</text>`
        : '',
      rows,
      `</g>`,
    ].join('');
  }

  // Bottom: Tightened 12-Month Era Wave & Ribbon Card with Collision-Free Transition Anchor
  const eraY = listY + listH + 26;
  const maxEraH = footerY - eraY - 26;
  const padIn = 34;
  const chartX = padX + padIn;
  const chartW = innerW - padIn * 2;
  const gold = atm.isDark ? '#FCD34D' : '#D97706';

  if (months.length === 0) {
    return header + spotlight + middleSvg + renderGlassRect(padX, eraY, innerW, maxEraH, 30, atm, uid, { strong: true });
  }

  const peakM = [...months].sort((a, b) => b.tokens - a.tokens)[0]!;
  const maxTok = Math.max(1, ...months.map(r => r.tokens));
  const waveTop = eraY + 114;
  const waveH = Math.min(208, Math.max(150, maxEraH - 294));
  const colGap = months.length > 6 ? 12 : 24;
  const barW = Math.min(72, Math.max(24, Math.floor((chartW - colGap * Math.max(0, months.length - 1)) / months.length)));
  const totBarsW = months.length * barW + Math.max(0, months.length - 1) * colGap;
  const startBX = chartX + Math.round((chartW - totBarsW) / 2);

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
        `<rect class="gb-anim-bar" style="--i:${i}" x="${bx}" y="${by}" width="${barW}" height="${bh}" rx="${Math.min(12, Math.round(barW / 2.6))}" fill="${mv.color}" opacity="${isPeak ? '1' : '0.84'}"${isPeak ? ` stroke="${gold}" stroke-width="2.2"` : ''} />`,
        isPeak
          ? `<text x="${pkTextX.toFixed(1)}" y="${by - 14}" text-anchor="middle" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="16" font-weight="800" fill="${gold}">${escapeXml(pkDisplay)}</text>`
          : '',
        `<text x="${(bx + barW / 2).toFixed(1)}" y="${waveTop + waveH + 26}" text-anchor="middle" font-family="${MONO_FONT}" font-size="16.5" font-weight="${isPeak ? 800 : 600}" fill="${isPeak ? gold : atm.textMuted}">${escapeXml(mLbl)}</text>`,
      ].join('');
    })
    .join('');

  // Consecutive-month Era Ribbon
  interface EraSpan {
    model: string;
    startMonth: string;
    endMonth: string;
    count: number;
    color: string;
    startX: number;
  }
  const eras: EraSpan[] = [];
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
        startX: chartX,
      });
    }
  }
  const ribY = waveTop + waveH + 54;
  const ribH = 38;
  let rx = chartX;
  const ribSegs = eras
    .map((e, idx) => {
      e.startX = rx;
      const isLast = idx === eras.length - 1;
      const avail = chartW - 6 * Math.max(0, eras.length - 1);
      const sw = isLast
        ? Math.max(36, chartX + chartW - rx)
        : Math.max(36, Math.round((avail * e.count) / months.length));
      const m1 = Number(e.startMonth.slice(5, 7));
      const m2 = Number(e.endMonth.slice(5, 7));
      const span = e.startMonth === e.endMonth
        ? (isEn ? formatShortMonthLabel(e.startMonth, true) : `${m1}月`)
        : (isEn ? `${m1}–${m2}` : `${m1}–${m2}月`);
      const out = `<rect x="${rx}" y="${ribY}" width="${sw}" height="${ribH}" rx="10" fill="${e.color}" opacity="0.92" />${sw >= 54 ? `<text x="${(rx + sw / 2).toFixed(1)}" y="${(ribY + ribH / 2).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="15.5" font-weight="800" fill="#FFFFFF">${escapeXml(span)}</text>` : ''}`;
      rx += sw + 6;
      return out;
    })
    .join('');

  // Collision-free transition pointer (anchors above bar unless overlapping peak month, in which case anchors on ribbon seam)
  let transMarkerSvg = '';
  if (trans && transIdx >= 0 && barCoords[transIdx]) {
    const tc = barCoords[transIdx]!;
    const transM = formatHumanMonth(trans.month, annual.locale, incYear);
    const toRaw = sanitizePosterPublicLabel(trans.to_display_name || trans.to_model, top1.name);
    const toShort = truncateVisual(splitBrandAndModel(toRaw).model, 16);
    const markerTxt = isEn ? `↳ ${transM} · ${toShort}` : `↳ ${transM}切至 ${toShort}`;
    const mw = Math.ceil(estimateTextWidthPx(markerTxt, 15.5, 700, false) + 24);
    const mh = 28;
    const isPeakCollision = tc.month === peakM.month;
    if (!isPeakCollision) {
      const anchorX = tc.bx + barW / 2;
      const pillX = Math.max(chartX, Math.min(chartX + chartW - mw, Math.round(anchorX - mw / 2)));
      const pillY = Math.max(eraY + 64, Math.min(tc.by - mh - 14, waveTop - 10));
      const lineTop = pillY + mh + 2;
      const lineBot = Math.max(lineTop + 4, tc.by - 5);
      transMarkerSvg = [
        `<g class="gb-anim-fade">`,
        `<line x1="${anchorX.toFixed(1)}" y1="${lineTop.toFixed(1)}" x2="${anchorX.toFixed(1)}" y2="${lineBot.toFixed(1)}" stroke="${atm.accent}" stroke-width="1.4" stroke-dasharray="3 3" opacity="0.85" />`,
        `<circle cx="${anchorX.toFixed(1)}" cy="${(tc.by - 2).toFixed(1)}" r="3.5" fill="${atm.accent}" />`,
        `<rect x="${pillX}" y="${pillY}" width="${mw}" height="${mh}" rx="14" fill="${atm.isDark ? 'rgba(15,23,42,0.82)' : '#FFFFFF'}" stroke="${atm.accent}" stroke-opacity="0.55" stroke-width="1.2" />`,
        `<text x="${(pillX + mw / 2).toFixed(1)}" y="${(pillY + mh / 2).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="15.5" font-weight="700" fill="${atm.accent}">${escapeXml(markerTxt)}</text>`,
        `</g>`,
      ].join('');
    } else {
      // Peak month == Transition month: dock pill cleanly to the left or right of peak bar in open headroom
      const anchorX = tc.bx + barW / 2;
      const preferLeft = anchorX > chartX + chartW * 0.42;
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
        `<rect x="${pillX}" y="${pillY}" width="${mw}" height="${mh}" rx="14" fill="${atm.isDark ? 'rgba(15,23,42,0.88)' : '#FFFFFF'}" stroke="${atm.accent}" stroke-opacity="0.60" stroke-width="1.2" />`,
        `<text x="${(pillX + mw / 2).toFixed(1)}" y="${(pillY + mh / 2).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="15.5" font-weight="700" fill="${atm.accent}">${escapeXml(markerTxt)}</text>`,
        `</g>`,
      ].join('');
    }
  }

  // Compact unique model legend
  const monthCounts = new Map<string, number>();
  for (const r of months) monthCounts.set(r.name, (monthCounts.get(r.name) ?? 0) + 1);
  const uniq: Array<{ model: string; count: number; color: string }> = [];
  for (const r of months) {
    if (!uniq.some(u => u.model === r.name)) {
      uniq.push({
        model: r.name,
        count: monthCounts.get(r.name) ?? 1,
        color: getModelVisual(r.name, atm.isDark).color,
      });
    }
  }
  let lx = chartX;
  const legY = ribY + ribH + 34;
  const legSvg = uniq
    .slice(0, 4)
    .map(u => {
      const lbl = `${truncateVisual(u.model, 20)} (${isEn ? `${u.count}m` : `${u.count} 个月`})`;
      const itemW = Math.ceil(estimateTextWidthPx(lbl, 16, 700) + 34);
      if (lx + itemW > chartX + chartW + 8 && lx > chartX) return '';
      const item = `<circle cx="${lx + 6}" cy="${legY - 5}" r="5.5" fill="${u.color}" /><text x="${lx + 18}" y="${legY}" font-family="${SANS_FONT}" font-size="16" font-weight="700" fill="${atm.textSecondary}">${escapeXml(lbl)}</text>`;
      lx += itemW + 8;
      return item;
    })
    .join('');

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
    const toName = sanitizePosterPublicLabel(trans.to_display_name || trans.to_model, top1.name);
    storyTxt = isEn
      ? `Shifted to ${toName} in ${transM}, peaking at ${formatCompactTokens(peakM.tokens)} in ${peakMonthHuman}.`
      : `${transM}主力切换至 ${toName}，并在 ${peakMonthHuman}冲上峰值 ${formatCompactTokens(peakM.tokens)}。`;
  } else if (switchCount === 0) {
    storyTxt = isEn
      ? `Stayed devoted to ${top1.name} across ${months.length} active ${months.length === 1 ? 'month' : 'months'}, peaking at ${formatCompactTokens(peakM.tokens)} in ${peakMonthHuman}.`
      : `横跨 ${months.length} 个活跃月始终笃定 ${top1.name}，${peakMonthHuman}达峰值 ${formatCompactTokens(peakM.tokens)}。`;
  } else {
    storyTxt = isEn
      ? `Across ${months.length} active months, ${peakMonthHuman} surged to ${formatCompactTokens(peakM.tokens)} with ${peakM.name}.`
      : `${months.length} 个活跃月中，${peakMonthHuman}在 ${peakM.name} 领衔下冲上峰值 ${formatCompactTokens(peakM.tokens)}。`;
  }

  // Tightened card height eliminates bottom void between legend and closing sentence
  const storyY = legY + 38;
  const eraH = Math.min(maxEraH, storyY - eraY + 32);

  const eraCard = [
    renderGlassRect(padX, eraY, innerW, eraH, 30, atm, uid, { strong: true }),
    `<text x="${chartX}" y="${eraY + 42}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="18" font-weight="700" letter-spacing="${isEn ? '1.6' : '0.8'}" fill="${atm.textMuted}">${escapeXml(eraHeading)}</text>`,
    `<rect x="${padX + innerW - padIn - swW}" y="${eraY + 20}" width="${swW}" height="32" rx="16" fill="${atm.soft}" />`,
    `<text x="${(padX + innerW - padIn - swW / 2).toFixed(1)}" y="${eraY + 36}" text-anchor="middle" dominant-baseline="central" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="15.5" font-weight="700" fill="${atm.accent}">${escapeXml(switchLabel)}</text>`,
    waveBars,
    ribSegs,
    transMarkerSvg,
    legSvg,
    `<text x="${chartX}" y="${storyY}" font-family="${SANS_FONT}" font-size="${fitFontSize(storyTxt, chartW, 20, 16, 600)}" font-weight="600" fill="${atm.textPrimary}">${escapeXml(storyTxt)}</text>`,
  ].join('');

  return header + spotlight + middleSvg + eraCard;
}
