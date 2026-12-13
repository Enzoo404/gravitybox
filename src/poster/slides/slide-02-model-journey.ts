import type { AnnualMonthlyTopModel, AnnualReport } from '../../annual-report.js';
import type { AnnualSlideRenderContext } from '../types.js';
import { MONO_FONT, NUM_STYLE, SANS_FONT, SERIF_FONT, getModelVisual } from '../tokens.js';
import {
  escapeXml,
  estimateTextWidthPx,
  fitAndTruncate,
  fitFontSize,
  formatCompactTokens,
  formatShortMonthLabel,
  sanitizePosterPublicModelLabel,
} from '../text-layout.js';
import { layoutFlexColumn, type FlexColumnResult } from '../layout.js';

interface TopModelEntry {
  model: string;
  display_name?: string;
  tokens: number;
  requests: number;
  share_pct: number;
}

export interface Slide02LayoutPlan {
  isSolo: boolean;
  restCount: number;
  stack: FlexColumnResult;
}

export function planSlide02Layout(
  annual: AnnualReport,
  ctx: Pick<AnnualSlideRenderContext, 'footerY'>,
): Slide02LayoutPlan {
  const slide = annual.slides.find(s => s.id === 'model_journey');
  const sData = (slide?.data ?? {}) as Record<string, unknown>;
  const rawTop = Array.isArray(sData.top_models) ? (sData.top_models as TopModelEntry[]) : [];
  const restCount = Math.max(0, Math.min(2, rawTop.length - 1));
  const isSolo = rawTop.length <= 1;

  const top = 158;
  const bottom = ctx.footerY - 46;
  const stack = layoutFlexColumn(
    top,
    bottom,
    [
      { h: 332, cap: 18 }, // Eyebrow + Model Title + Share + Bond line
      { h: 668, cap: 40 }, // Monthly Cadence & Era Ribbon
      { h: 68, cap: 16 },  // Quiet supporting cast footnote
    ],
    [
      { base: 24, cap: 16 },
      { base: 24, cap: 16 },
    ],
  );
  return { isSolo, restCount, stack };
}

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
  if (!isEn) {
    const sNum = s.replace(/月$/, '');
    return `${sNum}–${e}`;
  }
  return `${s}–${e}`;
}

export function renderSlide02ModelJourney(annual: AnnualReport, ctx: AnnualSlideRenderContext): string {
  const { width, padX, innerW, isEn, atm } = ctx;
  const slide = annual.slides.find(s => s.id === 'model_journey');
  const sData = (slide?.data ?? {}) as Record<string, unknown>;

  const rawTopModels = Array.isArray(sData.top_models) ? (sData.top_models as TopModelEntry[]) : [];
  const topModels = rawTopModels.map(m => ({
    name: sanitizePosterPublicModelLabel(m.display_name || m.model, 'Custom Model'),
    share: Number.isFinite(m.share_pct) ? Math.round(m.share_pct * 10) / 10 : 0,
    tokens: Number.isFinite(m.tokens) ? m.tokens : 0,
  }));

  const primaryName = topModels[0]?.name
    || sanitizePosterPublicModelLabel(annual.model_bond?.top_model_display_name || annual.model_bond?.top_model, 'AI');
  const primaryShare = topModels[0]?.share ?? 0;
  const primaryVis = getModelVisual(primaryName, atm.isDark, 0);
  const mainColor = primaryVis.color;

  const callsPerTen = Math.max(1, Math.min(10, Math.round(annual.model_bond?.calls_per_ten ?? Math.round(primaryShare / 10))));
  const eyebrow = isEn ? 'COMPANION' : '同行引擎';
  const bondLine = primaryShare >= 95
    ? (isEn ? `Every session in this span stayed with ${primaryName}.` : `这段旅程的每一次对话，你都坚定地交给了 ${primaryName}。`)
    : (isEn ? `Out of every 10 sessions, ${callsPerTen} went to ${primaryName}.` : `每 10 次并肩协作，有 ${callsPerTen} 次你都交给了它。`);

  // Trailing 12 months window for multi-year all_time spans
  const allMonthly = annual.monthly_top_models ?? [];
  const isTruncatedWindow = allMonthly.length > 12;
  const months = isTruncatedWindow ? allMonthly.slice(allMonthly.length - 12) : allMonthly;

  const plan = planSlide02Layout(annual, ctx);
  const { stack } = plan;
  const heroTop = stack.y[0]!;
  const chartBlockY = stack.y[1]!;
  const chartBlockH = stack.h[1]!;
  const footTop = stack.y[2]!;

  // Primary model title fitted safely within innerW
  const fittedHero = fitAndTruncate(primaryName, innerW, 84, 42, 700, false);
  const bondFs = fitFontSize(bondLine, innerW, isEn ? 30 : 34, 20, 400, false);

  // Monthly bars directly on warm paper
  const chartHeaderY = chartBlockY + 46;
  const chartY = chartBlockY + 108;
  const chartH = Math.max(280, chartBlockH - 238);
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

  const barCount = months.length;
  const slotW = barCount > 0 ? (barCount <= 6 ? Math.min(126, innerW / barCount) : innerW / barCount) : innerW;
  const totalChartW = slotW * Math.max(1, barCount);
  const chartStartX = padX + (innerW - totalChartW) / 2;
  const barW = Math.min(54, Math.max(24, Math.round(slotW * 0.58)));

  const gridLines = [0.33, 0.66, 1.0].map(f => {
    const gy = chartY + chartH - Math.round(f * (chartH - 42));
    return `<line x1="${padX}" y1="${gy}" x2="${width - padX}" y2="${gy}" stroke="${atm.border}" stroke-width="1" stroke-dasharray="3 6" />`;
  }).join('');

  const eras = buildChronologicalEras(months, atm.isDark);
  // Find primary transition month index inside visible window
  const transitionMonthKey = annual.model_bond?.transition_moment?.month ?? null;
  const transitionIdx = transitionMonthKey ? months.findIndex(m => m.month === transitionMonthKey) : -1;

  let transitionMarker = '';
  const barsXml = months.map((m, i) => {
    const val = m.month_tokens || m.tokens || 0;
    const bh = Math.max(22, Math.round(Math.pow(val / maxTok, 0.72) * (chartH - 54)));
    const bx = chartStartX + i * slotW + (slotW - barW) / 2;
    const by = chartY + chartH - bh;
    const mName = sanitizePosterPublicModelLabel(m.display_name || m.model, 'Custom Model');
    const col = getModelVisual(mName, atm.isDark, i).color;
    const isPeak = i === peakIdx;
    const mLabel = formatShortMonthLabel(m.month, isEn, isEn && barCount > 8);

    let peakTag = '';
    if (isPeak && val > 0) {
      const peakStr = formatCompactTokens(val);
      const px = Math.max(padX + 44, Math.min(width - padX - 44, bx + barW / 2));
      peakTag = [
        `<text x="${px.toFixed(1)}" y="${(by - 20).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" style="${NUM_STYLE}" font-size="21" font-weight="700" fill="${col}">★ ${escapeXml(peakStr)}</text>`,
        `<circle cx="${(bx + barW / 2).toFixed(1)}" cy="${(by - 8).toFixed(1)}" r="3.5" fill="${col}" />`,
      ].join('');
    }
    if (i === transitionIdx && i > 0 && i !== peakIdx) {
      const tx = bx + barW / 2;
      const transitionToName = sanitizePosterPublicModelLabel(
        annual.model_bond?.transition_moment?.to_display_name
          || annual.model_bond?.transition_moment?.to_model
          || mName,
        mName,
      );
      const toFit = fitAndTruncate(transitionToName.replace(/^Claude\s+/i, ''), 200, 21, 16, 700);
      const trLabelRaw = isEn ? `Switched to ${toFit.text}` : `${formatShortMonthLabel(m.month, false)} · 切换至 ${toFit.text}`;
      const trFit = fitAndTruncate(trLabelRaw, Math.max(240, width - padX * 2 - 40), toFit.fs, 15, 700);
      const halfLabelW = Math.ceil(estimateTextWidthPx(trFit.text, trFit.fs, 700, false) / 2) + 8;
      const labelX = Math.max(padX + halfLabelW, Math.min(width - padX - halfLabelW, tx));
      transitionMarker = [
        `<line x1="${tx.toFixed(1)}" y1="${chartY + 26}" x2="${tx.toFixed(1)}" y2="${(by - 10).toFixed(1)}" stroke="${col}" stroke-width="1.5" stroke-dasharray="3 4" opacity="0.8" />`,
        `<circle cx="${tx.toFixed(1)}" cy="${(by - 6).toFixed(1)}" r="4.5" fill="${col}" />`,
        `<text x="${labelX.toFixed(1)}" y="${chartY + 12}" text-anchor="middle" font-family="${SANS_FONT}" font-size="${trFit.fs}" font-weight="700" fill="${col}">${escapeXml(trFit.text)}</text>`,
      ].join('');
    }

    return [
      `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${barW}" height="${bh}" rx="7" fill="${col}" opacity="${isPeak ? 1 : 0.84}" />`,
      peakTag,
      `<text x="${(bx + barW / 2).toFixed(1)}" y="${chartY + chartH + 36}" text-anchor="middle" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${isPeak ? 20 : 18}" font-weight="${isPeak ? 700 : 500}" fill="${isPeak ? col : atm.textSecondary}">${escapeXml(mLabel)}</text>`,
    ].join('');
  }).join('');

  // Chronological Era Ribbon (strictly left-to-right matching bars above!)
  const ribbonY = chartY + chartH + 60;
  const erasXml = eras.map(era => {
    const x1 = chartStartX + era.startIdx * slotW + 5;
    const x2 = chartStartX + (era.endIdx + 1) * slotW - 5;
    const segW = Math.max(24, x2 - x1);
    const rangeLbl = formatEraRangeLabel(era.startMonth, era.endMonth, isEn);
    const fullLbl = `${rangeLbl} · ${era.model}`;
    const fitted = fitAndTruncate(fullLbl, Math.max(90, segW + 24), 20, 14, 600, false);
    // Avoid overlapping labels if era is ultra-narrow (1 month amidst many eras)
    const showLabel = eras.length <= 3 || (era.endIdx - era.startIdx + 1) >= 2;
    const mid = Math.max(padX + 80, Math.min(width - padX - 80, (x1 + x2) / 2));
    return [
      `<rect x="${x1.toFixed(1)}" y="${ribbonY}" width="${segW.toFixed(1)}" height="10" rx="5" fill="${era.color}" opacity="0.90" />`,
      showLabel
        ? `<text x="${mid.toFixed(1)}" y="${ribbonY + 38}" text-anchor="middle" font-family="${SANS_FONT}" font-size="${fitted.fs}" font-weight="600" fill="${atm.textPrimary}">${escapeXml(fitted.text)}</text>`
        : '',
    ].join('');
  }).join('');

  // If >3 tiny eras, append a neat unified left-to-right legend below ribbon
  const fallbackLegend = eras.length > 3
    ? (() => {
        const seen = new Map<string, string>();
        for (const e of eras) if (!seen.has(e.model)) seen.set(e.model, e.color);
        const items = [...seen.entries()].slice(0, 3);
        const textLine = items.map(([m]) => m).join('  ·  ');
        return `<text x="${padX}" y="${ribbonY + 38}" font-family="${SANS_FONT}" font-size="18" font-weight="600" fill="${atm.textSecondary}">${escapeXml(fitAndTruncate(textLine, innerW, 18, 14, 600).text)}</text>`;
      })()
    : '';

  const monthCountLabel = isTruncatedWindow
    ? (isEn ? 'LAST 12 ACTIVE MONTHS' : '近 12 个活跃月')
    : (isEn ? `${barCount} ACTIVE ${barCount === 1 ? 'MONTH' : 'MONTHS'}` : `${barCount} 个活跃月`);

  const others = topModels.slice(1, 3);
  const othersRaw = others.length > 0
    ? (isEn
        ? `Also alongside:  ${others.map(o => `${o.name} (${o.share}%)`).join('  ·  ')}`
        : `此外，${others.map(o => `${o.name}（${o.share}%）`).join('、')} 也曾与你短程同行。`)
    : (isEn
        ? `Single-engine focus across ${Math.max(1, barCount)} active ${barCount === 1 ? 'month' : 'months'}.`
        : `连续 ${Math.max(1, barCount)} 个活跃月，始终由同一主力引擎陪伴。`);
  const othersFitted = fitAndTruncate(othersRaw, innerW, 24, 17, 500, false);

  return [
    `<g class="gb-anim-rise">`,
    `<text x="${padX}" y="${heroTop}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${isEn ? 19 : 22}" font-weight="700" fill="${mainColor}" letter-spacing="${isEn ? '2.6' : '2.2'}">${escapeXml(eyebrow)}</text>`,
    `<text x="${padX}" y="${heroTop + 98}" font-family="${SERIF_FONT}" font-size="${fittedHero.fs}" font-weight="700" fill="${atm.textPrimary}" letter-spacing="-1.6">${escapeXml(fittedHero.text)}</text>`,
    `<text x="${padX}" y="${heroTop + 242}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="122" font-weight="800" fill="${mainColor}" letter-spacing="-4">${primaryShare}<tspan font-size="54" font-weight="600" dx="4">%</tspan><tspan font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${isEn ? 19 : 23}" font-weight="600" fill="${atm.textMuted}" dx="26" letter-spacing="${isEn ? '1.6' : '1.0'}">${isEn ? 'OF ANNUAL COMPUTE' : '全年算力占比'}</tspan></text>`,
    `<text x="${padX}" y="${heroTop + 314}" font-family="${SERIF_FONT}" font-size="${bondFs}" fill="${atm.textSecondary}">${escapeXml(bondLine)}</text>`,
    `</g>`,

    `<g class="gb-anim-rise" style="--i:1">`,
    `<line x1="${padX}" y1="${chartBlockY}" x2="${width - padX}" y2="${chartBlockY}" stroke="${atm.borderStrong}" stroke-width="1.2" />`,
    `<text x="${padX}" y="${chartHeaderY}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${isEn ? 18 : 22}" font-weight="700" fill="${atm.textPrimary}" letter-spacing="${isEn ? '1.8' : '0.8'}">${isEn ? 'MONTHLY CADENCE & MODEL ERAS' : '逐月算力脉搏与主力换挡'}</text>`,
    `<text x="${width - padX}" y="${chartHeaderY}" text-anchor="end" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${isEn ? 18 : 21}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(monthCountLabel)}</text>`,
    barCount > 0
      ? [
          gridLines,
          `<line x1="${padX}" y1="${chartY + chartH}" x2="${width - padX}" y2="${chartY + chartH}" stroke="${atm.borderStrong}" stroke-width="1.4" />`,
          transitionMarker,
          barsXml,
          erasXml,
          fallbackLegend,
        ].join('')
      : `<text x="${width / 2}" y="${chartY + Math.round(chartH / 2)}" text-anchor="middle" font-family="${SANS_FONT}" font-size="22" fill="${atm.textMuted}">${isEn ? 'No monthly cadence recorded yet' : '暂无逐月算力记录'}</text>`,
    `</g>`,

    `<g class="gb-anim-rise" style="--i:2">`,
    `<line x1="${padX}" y1="${footTop}" x2="${width - padX}" y2="${footTop}" stroke="${atm.border}" stroke-width="1" />`,
    `<text x="${padX}" y="${footTop + 56}" font-family="${SANS_FONT}" font-size="${othersFitted.fs}" font-weight="500" fill="${atm.textSecondary}">${escapeXml(othersFitted.text)}</text>`,
    `</g>`,
  ].join('');
}
