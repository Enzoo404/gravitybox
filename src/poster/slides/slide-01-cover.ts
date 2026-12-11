import {
  formatHumanDate,
  formatHumanDateRange,
  formatHumanMonth,
  type AnnualReport,
} from '../../annual-report.js';
import type { AnnualSlideRenderContext } from '../types.js';
import {
  MONO_FONT,
  NUM_STYLE,
  SANS_FONT,
  SERIF_FONT,
} from '../tokens.js';
import {
  escapeXml,
  estimateTextWidthPx,
  fitFontSize,
  formatCompactTokens,
  formatDurationHuman,
  formatShortMonthLabel,
  resolveAnnualSpanTone,
  wrapVisualLines,
} from '../text-layout.js';
import { renderGlassRect, renderOdometer } from '../primitives.js';
import { flex, layoutFlexColumn, type FlexColumnResult } from '../layout.js';

// ---- Content-first vertical budget for Ch.01 (see layout.ts) -------------------------------
const CONTENT_TOP = 306;
const ODO_BASE_H = 226;
const ODO_EXTRA_H = 34;
const ODO_CHROME_H = 140; // label center (18) + top gap (40) + sub gap (38) + span gap (34) + descender (10)
const STRIP_BASE_H = 202;
const STRIP_CAP = 44;
const TWIN_BASE_H = 238;
const TWIN_CAP = 44;
const PULSE_BASE_H = 180;
const PULSE_CAP = 36;
const EPI_LINE_H = 39;

export interface Slide01LayoutPlan {
  hasPulse: boolean;
  epiLinesCount: number;
  stack: FlexColumnResult;
}

export function planSlide01Layout(
  annual: AnnualReport,
  ctx: Pick<AnnualSlideRenderContext, 'footerY'>,
  opts: { epiLinesCount: number; monthlyCount?: number },
): Slide01LayoutPlan {
  const monthlyCount = opts.monthlyCount ?? annual.monthly_top_models.length;
  const hasPulse = Boolean(annual.has_data && monthlyCount >= 2);
  const epiH = 36 + Math.max(1, opts.epiLinesCount) * EPI_LINE_H;

  if (hasPulse) {
    const stack = layoutFlexColumn(
      CONTENT_TOP,
      ctx.footerY - 24,
      [
        { h: ODO_BASE_H + ODO_CHROME_H, cap: ODO_EXTRA_H + 10 },
        { h: STRIP_BASE_H, cap: STRIP_CAP },
        { h: TWIN_BASE_H, cap: TWIN_CAP },
        { h: PULSE_BASE_H, cap: PULSE_CAP },
        { h: epiH, cap: 18 },
      ],
      [
        { base: 36, cap: 20 },
        { base: 42, cap: 26 },
        { base: 36, cap: 24 },
        { base: 40, cap: 26 },
      ],
    );
    return { hasPulse, epiLinesCount: opts.epiLinesCount, stack };
  }

  // Single-month / no-data fallback: distribute vertical space smoothly without a hollow pulse card
  const stack = layoutFlexColumn(
    CONTENT_TOP,
    ctx.footerY - 24,
    [
      { h: ODO_BASE_H + ODO_CHROME_H, cap: ODO_EXTRA_H + 36 },
      { h: STRIP_BASE_H + 24, cap: STRIP_CAP + 40 },
      { h: TWIN_BASE_H + 32, cap: TWIN_CAP + 48 },
      { h: epiH + 16, cap: 32 },
    ],
    [
      { base: 48, cap: 36 },
      { base: 48, cap: 36 },
      { base: 48, cap: 36 },
    ],
  );
  return { hasPulse, epiLinesCount: opts.epiLinesCount, stack };
}

export function renderSlide01Cover(annual: AnnualReport, ctx: AnnualSlideRenderContext): string {
  const { width, padX, innerW, isEn, atm, uid, extraDefs } = ctx;
  const coverSlide = annual.slides.find(s => s.id === 'cover');
  const eyebrowY = 136;
  const spanTone = resolveAnnualSpanTone(annual);

  // Dynamic YoY badge (e.g. "4.0×" when >= 1.2x, or "+35%" when positive delta)
  const yoy = annual.yoy_comparison;
  let yoyBadge: string | null = null;
  if (annual.has_data && yoy && yoy.prev_total_tokens > 0 && annual.totals.total_tokens > yoy.prev_total_tokens) {
    const mult = annual.totals.total_tokens / yoy.prev_total_tokens;
    if (mult >= 1.2) {
      yoyBadge = `${mult >= 10 ? Math.round(mult) : mult.toFixed(1)}×`;
    } else if (yoy.tokens_delta_pct !== null && yoy.tokens_delta_pct >= 5) {
      yoyBadge = `+${yoy.tokens_delta_pct}%`;
    }
  }

  const eyebrow = annual.has_data
    ? (annual.is_all_time
        ? (isEn ? 'ALL-TIME CHRONICLE' : '全历史算力档案')
        : (coverSlide?.eyebrow
            || (isEn ? `${annual.period_label.toUpperCase()} OPENING` : `${annual.period_label} 年度序幕`)))
    : (isEn ? `${annual.period_label.toUpperCase()} REPLAY` : `${annual.period_label} 年度序幕`);

  let title: string;
  if (!annual.has_data) {
    title = isEn ? `Your ${annual.period_label} Replay` : `${annual.period_label} 年度回顾`;
  } else if (yoyBadge && yoyBadge.endsWith('×')) {
    title = isEn ? `${yoyBadge} Compute Leap` : `这一年，算力跃升 ${yoyBadge}`;
  } else if (annual.is_all_time) {
    title = isEn ? 'Your Antigravity Chronicle' : '你的 Antigravity 编年史';
  } else if (annual.is_rolling_365) {
    title = isEn ? 'Your Last 365 Days' : '与代码并肩的 365 天';
  } else {
    title = isEn
      ? `${annual.coverage.active_days} Days Built With AI`
      : `与代码共赴的 ${annual.coverage.active_days} 天`;
  }

  // Pure temporal origin subtitle (zero duplication of mid-page ledger numbers)
  let subtitle: string;
  if (!annual.has_data) {
    subtitle = isEn
      ? 'Every question, refactor, and breakthrough will leave a clear mark here'
      : '每一次提问与推演，都将在这里留下清晰的算力回响';
  } else if (annual.is_all_time) {
    const firstMonth = annual.coverage.start_date
      ? formatHumanMonth(annual.coverage.start_date, annual.locale, true)
      : null;
    subtitle = firstMonth
      ? (isEn
          ? `Since ${firstMonth}, tracing every breakthrough across your full coding arc`
          : `自 ${firstMonth} 初次相遇起，记录每一次并肩推演的轨迹`)
      : (isEn
          ? 'Every prompt and breakthrough, traced across your full coding arc'
          : '跨越完整开发轨迹，把灵感一行行写进现实');
  } else if (annual.is_rolling_365) {
    subtitle = isEn
      ? '365 days of focused building alongside your always-on coding partner'
      : '过去 365 天里，你的代码库多了一位全天候搭档';
  } else if (annual.coverage.is_partial_coverage && annual.coverage.start_date) {
    const startMon = formatHumanMonth(annual.coverage.start_date, annual.locale, false);
    subtitle = isEn
      ? `Since ${startMon}, your codebase gained an always-on engineering partner`
      : `从 ${startMon} 起，你的代码库多了一位全天候搭档`;
  } else if (annual.coverage.start_date) {
    const startDay = formatHumanDate(annual.coverage.start_date, annual.locale, false);
    subtitle = isEn
      ? `Since your first exchange on ${startDay}, an always-on partner joined your repo`
      : `从 ${startDay} 第一场对话起，你的代码库多了一位全天候搭档`;
  } else {
    subtitle = isEn
      ? 'Every question, refactor, and breakthrough left a clear mark'
      : '每一次提问与推演，都留下了清晰的算力回响';
  }

  const epigraph = !annual.has_data
    ? (isEn ? '“Your next breakthrough begins with the very first prompt.”' : '「下一段年度编码轨迹，从下一次提问启程。」')
    : annual.is_all_time
      ? (isEn
          ? `“${annual.coverage.active_days} days of turning complex ideas into enduring software.”`
          : `「${annual.coverage.active_days} 天并肩编码的日夜，把灵感一行行沉淀为现实。」`)
      : isEn
        ? `“${annual.coverage.active_days} days of turning complex ideas into working code.”`
        : `「${annual.coverage.active_days} 天并肩编码的日夜，把灵感一行行写进现实。」`;
  const epiLines = wrapVisualLines(epigraph, isEn ? 58 : 54, 2);

  const monthlyList = annual.monthly_top_models.slice(-12);
  const plan = planSlide01Layout(annual, ctx, { epiLinesCount: epiLines.length, monthlyCount: monthlyList.length });
  const { stack } = plan;
  const f = stack.fill;

  const coveredDays = Math.max(1, annual.coverage.covered_days || annual.coverage.active_days || 1);
  const activePct = annual.has_data
    ? Math.min(100, Math.round((annual.coverage.active_days / coveredDays) * 100))
    : 0;
  const humanRange = annual.coverage.start_date && annual.coverage.end_date
    ? formatHumanDateRange(annual.coverage.start_date, annual.coverage.end_date, annual.locale)
    : annual.period_label;

  const header = [
    `<g class="gb-anim-rise">`,
    `<text x="${padX}" y="${eyebrowY}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="20" font-weight="700" letter-spacing="${isEn ? '2.2' : '1.0'}" fill="${atm.accent}">${escapeXml(eyebrow)}</text>`,
    `<text x="${padX}" y="${eyebrowY + 72}" font-family="${SANS_FONT}" font-size="${fitFontSize(title, innerW, 66, 40, 900)}" font-weight="900" letter-spacing="${isEn ? '-1.2' : '-0.9'}" fill="${atm.textPrimary}">${escapeXml(title)}</text>`,
    `<text x="${padX}" y="${eyebrowY + 128}" font-family="${SANS_FONT}" font-size="${fitFontSize(subtitle, innerW, 30, 19, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(subtitle)}</text>`,
    `</g>`,
  ].join('');

  // ---- Block 0: Compute Odometer -----------------------------------------------------------
  const odoBlockY = stack.y[0]!;
  const odoLabelY = odoBlockY + 14;
  const odoLabel = isEn
    ? (annual.is_all_time ? 'ALL-TIME COMPUTE ODOMETER' : 'TOTAL COMPUTE ODOMETER')
    : (annual.is_all_time ? '全历史总算力里程表' : '年度总算力里程表');

  // Right-side odometer metadata: YoY leap badge when available, otherwise quiet borderless date range (zero duplication)
  const hasYoyPill = Boolean(yoyBadge && yoy);
  const odoRightEl = hasYoyPill
    ? (() => {
        const txt = isEn
          ? `${yoyBadge} vs ${yoy!.prev_year}`
          : yoyBadge!.endsWith('×')
            ? `较 ${yoy!.prev_year}年跃升 ${yoyBadge}`
            : `较 ${yoy!.prev_year}年 ${yoyBadge}`;
        const pw = Math.ceil(estimateTextWidthPx(txt, 17, 700, isEn) + 32);
        const bg = atm.isDark ? 'rgba(52,211,153,0.18)' : 'rgba(5,150,105,0.12)';
        const fg = atm.isDark ? '#34D399' : '#047857';
        return `<rect x="${padX + innerW - pw}" y="${(odoLabelY - 18).toFixed(1)}" width="${pw}" height="36" rx="18" fill="${bg}" /><text x="${(padX + innerW - pw / 2).toFixed(1)}" y="${odoLabelY.toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${isEn ? MONO_FONT : SANS_FONT}" style="${NUM_STYLE}" font-size="17" font-weight="700" fill="${fg}">${escapeXml(txt)}</text>`;
      })()
    : annual.has_data
      ? `<text class="gb-anim-fade" x="${padX + innerW}" y="${odoLabelY.toFixed(1)}" text-anchor="end" dominant-baseline="central" font-family="${isEn ? MONO_FONT : SANS_FONT}" style="${NUM_STYLE}" font-size="17.5" font-weight="600" fill="${atm.textMuted}">${escapeXml(humanRange)}</text>`
      : '';

  const odoH = Math.round(flex(ODO_BASE_H, ODO_EXTRA_H, f));
  const odoTopY = odoLabelY + Math.round(flex(40, 4, f));
  const odoValue = annual.has_data ? formatCompactTokens(annual.totals.total_tokens) : '0';
  const odo = renderOdometer(odoValue, padX, odoTopY, innerW, odoH, atm, uid);
  extraDefs.push(odo.defs);
  const odoSubY = odoTopY + odoH + Math.round(flex(38, 4, f));

  let activePhrase: string;
  if (!annual.has_data) {
    activePhrase = isEn ? 'No local records in selected period' : '所选周期暂无本地用量记录';
  } else if (spanTone === 'all_time') {
    activePhrase = isEn ? `${activePct}% of days coded (All Time)` : `全历史 ${activePct}% 的日子在编程`;
  } else if (spanTone === 'rolling_365') {
    activePhrase = isEn ? `${activePct}% of days coded (365d)` : `近 365 天 ${activePct}% 的日子在编程`;
  } else if (spanTone === 'full_year') {
    activePhrase = isEn ? `${activePct}% of days coded` : `全年 ${activePct}% 的日子在编程`;
  } else {
    activePhrase = isEn ? `${activePct}% active in span` : `记录期 ${activePct}% 的日子在编程`;
  }
  // Date range appears below ONLY when YoY occupies the odometer top-right slot (zero duplication)
  const spanLine = annual.has_data && hasYoyPill ? `${humanRange}  ·  ${activePhrase}` : activePhrase;

  // ---- Block 1: Open Frameless 3-Column Hairline Ledger ------------------------------------
  const stripY = stack.y[1]!;
  const stripH = stack.h[1]!;
  const stripTopLineY = Math.round(stripY) + 0.5;
  const stripBotLineY = Math.round(stripY + stripH) + 0.5;
  const stripMid = stripY + stripH * 0.50;
  const colW = innerW / 3;
  const colsData: Array<[string, string, string]> = [
    [
      annual.has_data ? String(annual.coverage.active_days) : '—',
      isEn ? 'Active Days' : '活跃开发天',
      atm.textPrimary,
    ],
    [
      annual.has_data ? annual.totals.total_requests.toLocaleString('en-US') : '—',
      isEn ? 'Exchanges' : '累计深度协作',
      atm.textPrimary,
    ],
    [
      annual.has_data ? formatCompactTokens(annual.totals.total_output_tokens) : '—',
      isEn ? 'Output Tokens' : '累计输出生成',
      atm.accent,
    ],
  ];

  const cols = colsData
    .map(([v, l, c], i) => {
      const cx = padX + colW * (i + 0.5);
      const sep =
        i > 0
          ? `<line x1="${(padX + colW * i).toFixed(1)}" y1="${(stripY + 30).toFixed(1)}" x2="${(padX + colW * i).toFixed(1)}" y2="${(stripY + stripH - 30).toFixed(1)}" stroke="${atm.border}" stroke-width="1" />`
          : '';
      return [
        sep,
        `<text x="${cx.toFixed(1)}" y="${(stripMid - 18).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(v, colW - 28, 66, 36, 900)}" font-weight="900" letter-spacing="-1.6" fill="${c}">${escapeXml(v)}</text>`,
        `<text x="${cx.toFixed(1)}" y="${(stripMid + 44).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="21" font-weight="600" fill="${atm.textSecondary}">${escapeXml(l)}</text>`,
      ].join('');
    })
    .join('');

  const openStrip = [
    `<g class="gb-anim-rise">`,
    `<line x1="${padX}" y1="${stripTopLineY}" x2="${padX + innerW}" y2="${stripTopLineY}" stroke="${atm.borderStrong}" stroke-width="1.1" />`,
    cols,
    `<line x1="${padX}" y1="${stripBotLineY}" x2="${padX + innerW}" y2="${stripBotLineY}" stroke="${atm.borderStrong}" stroke-width="1.1" />`,
    `</g>`,
  ].join('');

  // ---- Block 2: Twin Physical Scale Instruments --------------------------------------------
  const twinY = stack.y[2]!;
  const twinH = stack.h[2]!;
  const tGap = 22;
  const halfW = (innerW - tGap) / 2;
  const streamingSec = annual.totals.total_streaming_seconds || 0;
  const totalSessions =
    annual.totals.total_sessions
    ?? Number(((coverSlide?.data as Record<string, unknown> | undefined)?.total_sessions) ?? 0);
  const films = Math.max(1, Math.round(streamingSec / 7200));
  const streamSub = !annual.has_data
    ? (isEn ? 'Start coding to measure live stream time' : '开始编码后自动累计流式陪伴时长')
    : streamingSec >= 7200
      ? (isEn ? `≈ ${films} feature films of live output` : `相当于连看 ${films} 场长片的实时生成`)
      : (isEn ? 'Live streaming time spent building' : '模型实时流式吐字陪伴时长');

  const dailySub = !annual.has_data
    ? (isEn ? 'Active day average appears here' : '有活跃记录后自动核算日均吞吐')
    : totalSessions > 0
      ? (isEn
          ? `Across ${totalSessions.toLocaleString('en-US')} focused sessions`
          : `沉淀于 ${totalSessions.toLocaleString('en-US')} 场专注会话`)
      : (isEn
          ? `Across ${annual.coverage.active_days} active coding days`
          : `分布于 ${annual.coverage.active_days} 个活跃开发天`);

  const twins = [
    {
      x: padX,
      ey: isEn ? 'STREAMING COMPANIONSHIP' : '累计流式陪伴',
      val: annual.has_data && streamingSec > 0 ? formatDurationHuman(streamingSec, isEn) : '—',
      sub: streamSub,
      acc: atm.accent,
    },
    {
      x: padX + halfW + tGap,
      ey: isEn ? 'ACTIVE DAILY PACE' : '活跃日均吞吐',
      val: annual.has_data ? formatCompactTokens(annual.totals.daily_avg_tokens) : '—',
      sub: dailySub,
      acc: atm.alt,
    },
  ]
    .map((t, idx) =>
      [
        `<g class="gb-anim-rise" style="--i:${idx}">`,
        renderGlassRect(t.x, twinY, halfW, twinH, 28, atm, uid, { alt: idx === 1 && atm.isDark, strong: true }),
        `<text x="${(t.x + 32).toFixed(1)}" y="${(twinY + 48).toFixed(1)}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="18" font-weight="700" letter-spacing="${isEn ? '1.6' : '0.8'}" fill="${t.acc}">${escapeXml(t.ey)}</text>`,
        `<text x="${(t.x + 32).toFixed(1)}" y="${(twinY + twinH * 0.52).toFixed(1)}" dominant-baseline="central" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(t.val, halfW - 64, 58, 34, 900)}" font-weight="900" letter-spacing="-1.4" fill="${atm.textPrimary}">${escapeXml(t.val)}</text>`,
        `<text x="${(t.x + 32).toFixed(1)}" y="${(twinY + twinH - 32).toFixed(1)}" font-family="${SANS_FONT}" font-size="${fitFontSize(t.sub, halfW - 64, 18.5, 16, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(t.sub)}</text>`,
        `</g>`,
      ].join(''),
    )
    .join('');

  // ---- Block 3 (Optional, 4B): Monthly Compute Pulse Strip ---------------------------------
  let pulseSvg = '';
  if (plan.hasPulse) {
    const pY = stack.y[3]!;
    const pH = stack.h[3]!;
    const pInX = padX + 30;
    const pInW = innerW - 60;
    const vals = monthlyList.map(m => Math.max(0, Number(m.month_tokens ?? m.tokens ?? 0)));
    const maxTok = Math.max(1, ...vals);
    const peakIdx = vals.indexOf(maxTok);
    const peakMonth = monthlyList[peakIdx]!;
    const peakLabel = isEn
      ? `Peak ${formatShortMonthLabel(peakMonth.month, true)} · ${formatCompactTokens(maxTok)}`
      : `峰值 ${formatShortMonthLabel(peakMonth.month, false)} · ${formatCompactTokens(maxTok)}`;
    const pulseTitle = isEn
      ? (annual.is_all_time ? 'MONTHLY COMPUTE PULSE (LAST 12M)' : 'MONTHLY COMPUTE PULSE')
      : (annual.is_all_time ? '近 12 个月算力脉搏' : '月度算力脉搏');

    const barMaxH = Math.max(44, pH - 118);
    const barBaseY = pY + pH - 46;
    const barGap = monthlyList.length <= 5 ? 36 : monthlyList.length <= 8 ? 20 : 12;
    const rawBarW = Math.floor((pInW - barGap * (monthlyList.length - 1)) / monthlyList.length);
    const barW = Math.min(54, Math.max(20, rawBarW));
    const gridW = barW * monthlyList.length + barGap * (monthlyList.length - 1);
    const startX = pInX + Math.round((pInW - gridW) / 2);

    const bars = monthlyList
      .map((m, i) => {
        const v = vals[i]!;
        const isPk = i === peakIdx;
        const bh = Math.max(12, Math.round((v / maxTok) * barMaxH));
        const bx = startX + i * (barW + barGap);
        const by = barBaseY - bh;
        const lbl = formatShortMonthLabel(m.month, isEn);
        return [
          `<rect class="gb-anim-bar" style="--i:${i}" x="${bx}" y="${by.toFixed(1)}" width="${barW}" height="${bh}" rx="${Math.min(8, Math.round(barW / 4))}" fill="${isPk ? atm.accent : atm.alt}" fill-opacity="${isPk ? '0.94' : atm.isDark ? '0.56' : '0.36'}" />`,
          `<text x="${(bx + barW / 2).toFixed(1)}" y="${(barBaseY + 26).toFixed(1)}" text-anchor="middle" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="14.5" font-weight="${isPk ? '800' : '600'}" fill="${isPk ? atm.accent : atm.textMuted}">${escapeXml(lbl)}</text>`,
        ].join('');
      })
      .join('');

    pulseSvg = [
      `<g class="gb-anim-rise">`,
      renderGlassRect(padX, pY, innerW, pH, 26, atm, uid, { alt: atm.isDark }),
      `<text x="${pInX}" y="${(pY + 38).toFixed(1)}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="16.5" font-weight="700" letter-spacing="${isEn ? '1.4' : '0.6'}" fill="${atm.textSecondary}">${escapeXml(pulseTitle)}</text>`,
      `<text x="${pInX + pInW}" y="${(pY + 38).toFixed(1)}" text-anchor="end" font-family="${isEn ? MONO_FONT : SANS_FONT}" style="${NUM_STYLE}" font-size="16" font-weight="700" fill="${atm.accent}">${escapeXml(peakLabel)}</text>`,
      `<line x1="${pInX}" y1="${Math.round(barBaseY) + 0.5}" x2="${pInX + pInW}" y2="${Math.round(barBaseY) + 0.5}" stroke="${atm.border}" stroke-width="1" />`,
      bars,
      `</g>`,
    ].join('');
  }

  // ---- Final Block: Editorial Serif Epigraph -----------------------------------------------
  const epiIdx = plan.hasPulse ? 4 : 3;
  const epiBlockY = stack.y[epiIdx]!;
  const epiBlockH = stack.h[epiIdx]!;
  const epiLineY = Math.round(epiBlockY + 6) + 0.5;
  const epiTextStartY = epiBlockY + Math.max(42, Math.round((epiBlockH - (epiLines.length - 1) * EPI_LINE_H) * 0.56));
  const epiColor = atm.isDark ? atm.textSecondary : '#334155';
  const epiSvg = [
    `<g class="gb-anim-fade">`,
    `<line x1="${width / 2 - 44}" y1="${epiLineY}" x2="${width / 2 + 44}" y2="${epiLineY}" stroke="${atm.accent}" stroke-width="2" stroke-opacity="0.45" stroke-linecap="round" />`,
    ...epiLines.map(
      (ln, idx) =>
        `<text x="${width / 2}" y="${(epiTextStartY + idx * EPI_LINE_H).toFixed(1)}" text-anchor="middle" font-family="${SERIF_FONT}" font-size="${fitFontSize(ln, innerW - 24, 27, 20, 500)}" font-weight="500" fill="${epiColor}" opacity="${atm.isDark ? '0.92' : '0.95'}">${escapeXml(ln)}</text>`,
    ),
    `</g>`,
  ].join('');

  return [
    header,
    `<text class="gb-anim-fade" x="${padX}" y="${odoLabelY.toFixed(1)}" dominant-baseline="central" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="18.5" font-weight="700" letter-spacing="${isEn ? '1.8' : '0.8'}" fill="${atm.textMuted}">${escapeXml(odoLabel)}</text>`,
    odoRightEl,
    odo.body,
    `<text class="gb-anim-fade" x="${width / 2}" y="${odoSubY.toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="16" font-weight="700" letter-spacing="3.4" fill="${atm.textMuted}">TOTAL TOKENS PROCESSED</text>`,
    `<text class="gb-anim-fade" x="${width / 2}" y="${(odoSubY + 34).toFixed(1)}" text-anchor="middle" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(spanLine, innerW, 20, 16, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(spanLine)}</text>`,
    openStrip,
    twins,
    pulseSvg,
    epiSvg,
  ].join('');
}
