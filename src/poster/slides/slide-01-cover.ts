import {
  formatHumanDateRange,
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
  resolveAnnualSpanTone,
} from '../text-layout.js';
import { renderGlassRect, renderOdometer } from '../primitives.js';

export function renderSlide01Cover(annual: AnnualReport, ctx: AnnualSlideRenderContext): string {
  const { width, padX, innerW, is34, isEn, atm, uid, extraDefs } = ctx;
  const coverSlide = annual.slides.find(s => s.id === 'cover');
  const eyebrowY = is34 ? 116 : 144;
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
    ? (coverSlide?.eyebrow
        || (isEn ? `${annual.period_label.toUpperCase()} OPENING` : `${annual.period_label} 年度序幕`))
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

  const subtitle = coverSlide?.caption
    || (isEn
      ? 'Every question, refactor, and breakthrough left a clear mark'
      : '每一次提问与推演，都留下了清晰的算力回响');

  const header = [
    `<text x="${padX}" y="${eyebrowY}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="20" font-weight="700" letter-spacing="${isEn ? '2.2' : '1.0'}" fill="${atm.accent}">${escapeXml(eyebrow)}</text>`,
    `<text x="${padX}" y="${eyebrowY + (is34 ? 64 : 74)}" font-family="${SANS_FONT}" font-size="${fitFontSize(title, innerW, is34 ? 58 : 66, 40, 900)}" font-weight="900" letter-spacing="-1.2" fill="${atm.textPrimary}">${escapeXml(title)}</text>`,
    `<text x="${padX}" y="${eyebrowY + (is34 ? 114 : 132)}" font-family="${SANS_FONT}" font-size="${fitFontSize(subtitle, innerW, is34 ? 26 : 32, 19, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(subtitle)}</text>`,
  ].join('');

  const odoTop = is34 ? 286 : 350;
  const odoLabel = isEn ? 'TOTAL COMPUTE ODOMETER' : '年度总算力里程表';
  const yoyPill = yoyBadge && yoy
    ? (() => {
        const txt = isEn
          ? `${yoyBadge} vs ${yoy.prev_year}`
          : yoyBadge.endsWith('×')
            ? `较 ${yoy.prev_year} 跃升 ${yoyBadge}`
            : `较 ${yoy.prev_year} ${yoyBadge}`;
        const pw = Math.ceil(estimateTextWidthPx(txt, 17.5, 700, isEn) + 34);
        const bg = atm.isDark ? 'rgba(52,211,153,0.18)' : 'rgba(5,150,105,0.12)';
        const fg = atm.isDark ? '#34D399' : '#047857';
        return `<rect x="${padX + innerW - pw}" y="${odoTop - 18}" width="${pw}" height="36" rx="18" fill="${bg}" /><text x="${(padX + innerW - pw / 2).toFixed(1)}" y="${odoTop}" text-anchor="middle" dominant-baseline="central" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="17.5" font-weight="700" fill="${fg}">${escapeXml(txt)}</text>`;
      })()
    : '';

  const odoH = is34 ? 182 : 212;
  const odoValue = annual.has_data ? formatCompactTokens(annual.totals.total_tokens) : '0';
  const odo = renderOdometer(odoValue, padX, odoTop + (is34 ? 36 : 50), innerW, odoH, atm, uid);
  extraDefs.push(odo.defs);
  const odoSubY = odoTop + (is34 ? 36 : 50) + odoH + (is34 ? 38 : 48);

  const coveredDays = Math.max(1, annual.coverage.covered_days || annual.coverage.active_days || 1);
  const activePct = annual.has_data
    ? Math.min(100, Math.round((annual.coverage.active_days / coveredDays) * 100))
    : 0;
  const humanRange = annual.coverage.start_date && annual.coverage.end_date
    ? formatHumanDateRange(annual.coverage.start_date, annual.coverage.end_date, annual.locale)
    : annual.period_label;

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
  const spanLine = annual.has_data ? `${humanRange}  ·  ${activePhrase}` : activePhrase;

  // Open Frameless 3-Column Hairline Ledger
  const stripY = is34 ? 662 : 842;
  const stripH = is34 ? 214 : 268;
  const stripMid = stripY + Math.round(stripH * 0.50);
  const colW = innerW / 3;
  const colsData: Array<[string, string, string]> = [
    [
      annual.has_data ? String(annual.coverage.active_days) : '—',
      isEn ? 'Active Days' : '活跃开发日',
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
          ? `<line x1="${(padX + colW * i).toFixed(1)}" y1="${stripY + 38}" x2="${(padX + colW * i).toFixed(1)}" y2="${stripY + stripH - 38}" stroke="${atm.border}" stroke-width="1" />`
          : '';
      return [
        sep,
        `<text x="${cx.toFixed(1)}" y="${stripMid - 18}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(v, colW - 28, is34 ? 54 : 66, 34, 900)}" font-weight="900" letter-spacing="-1.6" fill="${c}">${escapeXml(v)}</text>`,
        `<text x="${cx.toFixed(1)}" y="${stripMid + (is34 ? 38 : 46)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="${is34 ? 19 : 21}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(l)}</text>`,
      ].join('');
    })
    .join('');

  const openStrip = [
    `<line x1="${padX}" y1="${stripY}" x2="${padX + innerW}" y2="${stripY}" stroke="${atm.borderStrong}" stroke-width="1.1" />`,
    cols,
    `<line x1="${padX}" y1="${stripY + stripH}" x2="${padX + innerW}" y2="${stripY + stripH}" stroke="${atm.borderStrong}" stroke-width="1.1" />`,
  ].join('');

  // Twin Physical Scale Instruments (honest, grounded, zero inflated book analogies)
  const twinY = is34 ? 928 : 1188;
  const twinH = is34 ? 226 : 272;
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
          : `分布于 ${annual.coverage.active_days} 个活跃开发日`);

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
        renderGlassRect(t.x, twinY, halfW, twinH, 28, atm, uid, { alt: idx === 1 && atm.isDark, strong: true }),
        `<text x="${(t.x + 32).toFixed(1)}" y="${twinY + (is34 ? 46 : 54)}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="17.5" font-weight="700" letter-spacing="${isEn ? '1.4' : '0.8'}" fill="${t.acc}">${escapeXml(t.ey)}</text>`,
        `<text x="${(t.x + 32).toFixed(1)}" y="${twinY + Math.round(twinH * 0.53)}" dominant-baseline="central" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(t.val, halfW - 64, is34 ? 48 : 58, 34, 900)}" font-weight="900" letter-spacing="-1.4" fill="${atm.textPrimary}">${escapeXml(t.val)}</text>`,
        `<text x="${(t.x + 32).toFixed(1)}" y="${twinY + twinH - (is34 ? 30 : 38)}" font-family="${SANS_FONT}" font-size="${fitFontSize(t.sub, halfW - 64, 18.5, 14, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(t.sub)}</text>`,
      ].join(''),
    )
    .join('');

  // Closing Editorial Epigraph
  const epiY = is34 ? 1272 : 1656;
  const epigraph = !annual.has_data
    ? (isEn ? '“Your next breakthrough begins with the very first prompt.”' : '「下一段年度编码轨迹，从下一次提问启程。」')
    : isEn
      ? `“${annual.coverage.active_days} days of turning complex ideas into working code.”`
      : `「${annual.coverage.active_days} 个并肩编码的日夜，把灵感一行行写进现实。」`;

  return [
    header,
    `<text x="${padX}" y="${odoTop}" dominant-baseline="central" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="18.5" font-weight="700" letter-spacing="${isEn ? '1.8' : '0.8'}" fill="${atm.textMuted}">${escapeXml(odoLabel)}</text>`,
    yoyPill,
    odo.body,
    `<text x="${width / 2}" y="${odoSubY}" text-anchor="middle" font-family="${MONO_FONT}" font-size="15.5" font-weight="700" letter-spacing="3.6" fill="${atm.textMuted}">TOTAL TOKENS PROCESSED</text>`,
    `<text x="${width / 2}" y="${odoSubY + (is34 ? 38 : 46)}" text-anchor="middle" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(spanLine, innerW, 19.5, 15, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(spanLine)}</text>`,
    openStrip,
    twins,
    `<text x="${width / 2}" y="${epiY}" text-anchor="middle" font-family="${SERIF_FONT}" font-size="${fitFontSize(epigraph, innerW, is34 ? 22 : 25, 17, 500)}" font-weight="500" fill="${atm.textSecondary}" opacity="0.86">${escapeXml(epigraph)}</text>`,
  ].join('');
}
