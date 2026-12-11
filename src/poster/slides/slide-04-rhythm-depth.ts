import {
  formatHumanDate,
  type AnnualReport,
  type AnnualWeeklyRhythm,
} from '../../annual-report.js';
import { formatTaskDurationCompact } from '../../usage-insights.js';
import type { AnnualSlideRenderContext } from '../types.js';
import {
  MONO_FONT,
  NUM_STYLE,
  SANS_FONT,
  getChronotypePersonaLabel,
  getWeekdayLabel,
} from '../tokens.js';
import {
  escapeXml,
  estimateTextWidthPx,
  fitAndTruncate,
  fitFontSize,
  formatCompactTokens,
  sanitizePosterPublicModelLabel,
} from '../text-layout.js';
import { renderGlassRect, renderPolarAstrolabe } from '../primitives.js';
import { layoutFlexColumn, type FlexColumnResult } from '../layout.js';

interface LongestSessionData {
  turns: number;
  tokens: number;
  date: string;
  top_model?: string | null;
}

interface LongestTaskData {
  duration_sec: number;
  llm_steps: number;
  tool_calls: number;
  tokens: number;
  date: string;
  top_model?: string | null;
}

// ---- Content-first vertical budget for Ch.04 (see layout.ts) -------------------------------
const CONTENT_TOP = 304;
const DIAL_R = 276;
const DIAL_BLOCK_H = 656; // outer cardinal labels (2.30 * R + 22)
const DIAL_BLOCK_CAP = 16;
const RHYTHM_LINE_H = 34;
const RHYTHM_LINE_CAP = 10;
const CARD_HEAD_H = 214; // header + steps hero + section subheader + peak headroom
const CARD_XAXIS_H = 44; // baseline + step ticks + pad above footer divider
const CARD_FOOT_H = 122; // 3-column comparison strip
const BAR_PLOT_BASE = 236;
const BAR_PLOT_CAP = 180;
const CARD_CHROME_H = CARD_HEAD_H + CARD_XAXIS_H + CARD_FOOT_H;

export interface Slide04LayoutPlan {
  hasMarathon: boolean;
  stack: FlexColumnResult;
}

export function planSlide04Layout(
  annual: AnnualReport,
  ctx: Pick<AnnualSlideRenderContext, 'footerY'>,
  opts?: { hasMarathon?: boolean },
): Slide04LayoutPlan {
  const slide = annual.slides.find(s => s.id === 'rhythm_and_depth');
  const sData = (slide?.data ?? {}) as Record<string, unknown>;
  const longestSession = (sData.longest_session ?? null) as LongestSessionData | null;
  const hasMarathon = opts?.hasMarathon ?? Boolean(annual.has_data && longestSession && longestSession.turns > 0);

  const cardBaseH = hasMarathon ? CARD_CHROME_H + BAR_PLOT_BASE : 460;
  const cardCapH = hasMarathon ? BAR_PLOT_CAP : 180;

  const stack = layoutFlexColumn(
    CONTENT_TOP,
    ctx.footerY - 24,
    [
      { h: DIAL_BLOCK_H, cap: DIAL_BLOCK_CAP },
      { h: RHYTHM_LINE_H, cap: RHYTHM_LINE_CAP },
      { h: cardBaseH, cap: cardCapH },
    ],
    [
      { base: 24, cap: 20 },
      { base: 26, cap: 24 },
    ],
  );
  return { hasMarathon, stack };
}

/** First-order difference of cumulative session token curve into per-stage incremental bursts (3B). */
export function computeSessionStageDeltas(curve: number[], fallbackTotalTokens: number): number[] {
  const clean = curve
    .map(v => (Number.isFinite(v) ? Math.max(0, v) : 0))
    .filter((_, idx) => idx < 16);
  if (clean.length >= 2) {
    const deltas = clean.map((v, i) => Math.max(0, v - (i === 0 ? 0 : clean[i - 1]!)));
    if (deltas.some(d => d > 0)) return deltas;
  }
  if (fallbackTotalTokens > 0) return [fallbackTotalTokens];
  return [];
}

export function renderSlide04RhythmDepth(annual: AnnualReport, ctx: AnnualSlideRenderContext): string {
  const { width, padX, innerW, isEn, atm, uid, extraDefs } = ctx;
  const slide = annual.slides.find(s => s.id === 'rhythm_and_depth');
  const sData = (slide?.data ?? {}) as Record<string, unknown>;

  const hourly = Array.isArray(sData.hourly_requests) ? (sData.hourly_requests as number[]) : new Array(24).fill(0);
  const peakHour = typeof sData.peak_hour === 'number' ? sData.peak_hour : null;
  const peakWindow = typeof sData.peak_hour_window === 'string' && sData.peak_hour_window ? sData.peak_hour_window : '—';
  const chronotypeId = typeof sData.chronotype_id === 'string' ? sData.chronotype_id : undefined;
  const persona = getChronotypePersonaLabel(chronotypeId, peakHour, isEn);

  const weekly = (sData.weekly_rhythm as AnnualWeeklyRhythm | undefined) ?? annual.weekly_rhythm;
  const totalWvw = (weekly?.weekday_requests ?? 0) + (weekly?.weekend_requests ?? 0);
  const wdInt = totalWvw > 0 ? Math.round(weekly.weekday_share_pct) : 0;
  const weInt = totalWvw > 0 ? Math.max(0, 100 - wdInt) : 0;
  const busiest = getWeekdayLabel(weekly?.busiest_weekday, isEn);

  const totalSessions = Number(sData.total_sessions ?? annual.totals.total_sessions ?? 0);
  const avgTurns = Number(sData.avg_turns_per_session ?? 0);
  const p90Turns = Number(sData.p90_turns ?? 0);
  const longestSession = (sData.longest_session ?? null) as LongestSessionData | null;
  const longestTask = (sData.longest_task ?? annual.longest_task ?? null) as LongestTaskData | null;
  const hasLongestTask = Boolean(annual.has_data && longestTask && longestTask.duration_sec > 0);
  const sessionCurve = Array.isArray(sData.longest_session_curve) && sData.longest_session_curve.length >= 2
    ? (sData.longest_session_curve as number[])
    : annual.longest_session_curve;

  const eyebrowY = 136;
  const eyebrow = isEn ? 'CODING RHYTHM & MARATHON' : '编码生物钟与深潜战役';
  const title = isEn ? 'When Flow Runs Deep' : '心流节律与最深一役';
  const sub = !annual.has_data
    ? (isEn ? 'Hourly rhythm and marathon threads will appear here' : '有活跃记录后将呈现 24 小时生物钟与深潜战役')
    : longestSession && longestSession.turns > 0
      ? (isEn
          ? `Peak window ${peakWindow} · Deepest thread ran ${longestSession.turns.toLocaleString('en-US')} straight steps`
          : `黄金心流锁定 ${peakWindow} · 单场最长连续推演 ${longestSession.turns.toLocaleString('en-US')} 步`)
      : (isEn
          ? `Peak window ${peakWindow} · ${annual.coverage.active_days} active coding days`
          : `黄金心流锁定 ${peakWindow} · 点亮 ${annual.coverage.active_days} 个活跃天`);

  const eyebrowRight = !annual.has_data
    ? ''
    : longestSession && longestSession.turns > 0
      ? (isEn ? `${annual.coverage.active_days} ACTIVE DAYS` : `活跃 ${annual.coverage.active_days} 天`)
      : (isEn ? '24H RHYTHM' : '24H 心流节律');

  const header = [
    `<g class="gb-anim-rise">`,
    `<text x="${padX}" y="${eyebrowY}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="20" font-weight="700" letter-spacing="${isEn ? '2.0' : '1.0'}" fill="${atm.accent}">${escapeXml(eyebrow)}</text>`,
    eyebrowRight
      ? `<text x="${padX + innerW}" y="${eyebrowY}" text-anchor="end" font-family="${isEn ? MONO_FONT : SANS_FONT}" style="${NUM_STYLE}" font-size="17.5" font-weight="600" fill="${atm.textMuted}">${escapeXml(eyebrowRight)}</text>`
      : '',
    `<text x="${padX}" y="${eyebrowY + 70}" font-family="${SANS_FONT}" font-size="${fitFontSize(title, innerW, 62, 38, 900)}" font-weight="900" letter-spacing="${isEn ? '-1.2' : '-0.9'}" fill="${atm.textPrimary}">${escapeXml(title)}</text>`,
    `<text x="${padX}" y="${eyebrowY + 126}" font-family="${SANS_FONT}" font-size="${fitFontSize(sub, innerW, 29, 18, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(sub)}</text>`,
    `</g>`,
  ].join('');

  const plan = planSlide04Layout(annual, ctx);
  const { stack } = plan;

  // ---- Block 0: Frameless Floating 24h Horology Polar Astrolabe ----------------------------
  const dialCy = stack.y[0]! + stack.h[0]! / 2;
  const dial = renderPolarAstrolabe(hourly, peakHour, peakWindow, persona, width / 2, dialCy, DIAL_R, atm, uid);
  extraDefs.push(dial.defs);

  // ---- Block 1: Weekday vs Weekend Rhythm Line ---------------------------------------------
  const rhythmLineY = stack.y[1]! + stack.h[1]! / 2;
  const rhythmStats = totalWvw > 0
    ? (isEn
        ? `Weekdays ${wdInt}%  ·  Weekends ${weInt}%${busiest !== '—' ? `  ·  Busiest: ${busiest}` : ''}`
        : `工作日 ${wdInt}%  ·  周末 ${weInt}%${busiest !== '—' ? `  ·  最忙${busiest}` : ''}`)
    : (isEn ? 'No hourly activity recorded yet' : '暂无时段活跃分布记录');

  // ---- Block 2: Deepest Marathon Battle Card (3B Incremental Stage Throughput Bars) --------
  const cardY = stack.y[2]!;
  const cardH = stack.h[2]!;
  const padIn = 34;
  const curveX = padX + padIn;
  const curveW = innerW - padIn * 2;
  const footDivY = Math.round(cardY + cardH - CARD_FOOT_H) + 0.5;

  // Bottom 3-Column Clean Depth Comparison Strip
  const colW = curveW / 3;
  const colY = footDivY + 26;
  const taskDur = hasLongestTask && longestTask ? formatTaskDurationCompact(longestTask.duration_sec) : null;
  const taskSub = hasLongestTask && longestTask
    ? (isEn
        ? `${longestTask.llm_steps} steps${longestTask.tool_calls > 0 ? ` · ${longestTask.tool_calls} tools` : ''}`
        : `${longestTask.llm_steps} 步推理${longestTask.tool_calls > 0 ? ` · ${longestTask.tool_calls} 工具` : ''}`)
    : (isEn ? 'Focused sessions' : '累计专注会话');
  const bottomCols: Array<[string, string, string, string]> = [
    [
      hasLongestTask ? (isEn ? 'LONGEST TURN' : '最长单轮任务') : (isEn ? 'SESSIONS' : '累计专注会话'),
      annual.has_data ? (taskDur ?? String(totalSessions)) : '—',
      annual.has_data ? taskSub : (isEn ? 'Local ledger' : '本地账本统计'),
      atm.alt,
    ],
    [
      isEn ? 'AVG DEPTH' : '场均对话深度',
      annual.has_data && avgTurns > 0 ? (isEn ? `${avgTurns} steps` : `${avgTurns} 步`) : '—',
      annual.has_data ? (isEn ? `${totalSessions.toLocaleString('en-US')} total threads` : `共 ${totalSessions.toLocaleString('en-US')} 场协作`) : '—',
      atm.textPrimary,
    ],
    [
      isEn ? 'TOP 10% (P90)' : '前 10% 深度',
      annual.has_data && p90Turns > 0 ? (isEn ? `${p90Turns}+ steps` : `${p90Turns}+ 步`) : '—',
      isEn ? 'Deep-dive threshold' : '高阶长线程门槛',
      atm.accent,
    ],
  ];

  const bottomStripSvg = [
    `<line x1="${curveX}" y1="${footDivY}" x2="${curveX + curveW}" y2="${footDivY}" stroke="${atm.border}" stroke-width="1" />`,
    ...bottomCols.map(([lbl, val, subTxt, col], i) => {
      const x0 = curveX + i * colW + (i > 0 ? 18 : 0);
      const availW = colW - (i > 0 ? 22 : 12);
      const fittedVal = fitAndTruncate(val, availW, 30, 20, 800);
      const fittedSub = fitAndTruncate(subTxt, availW, 16, 14.5, 500);
      const sep = i > 0
        ? `<line x1="${(curveX + i * colW).toFixed(1)}" y1="${(footDivY + 18).toFixed(1)}" x2="${(curveX + i * colW).toFixed(1)}" y2="${(cardY + cardH - 22).toFixed(1)}" stroke="${atm.border}" stroke-width="1" />`
        : '';
      return [
        sep,
        `<text x="${x0.toFixed(1)}" y="${(colY + 8).toFixed(1)}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="16" font-weight="700" letter-spacing="${isEn ? '1.2' : '0.6'}" fill="${atm.textMuted}">${escapeXml(lbl)}</text>`,
        `<text x="${x0.toFixed(1)}" y="${(colY + 46).toFixed(1)}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fittedVal.fs}" font-weight="800" fill="${col}">${escapeXml(fittedVal.text)}</text>`,
        `<text x="${x0.toFixed(1)}" y="${(colY + 76).toFixed(1)}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fittedSub.fs}" font-weight="500" fill="${atm.textSecondary}">${escapeXml(fittedSub.text)}</text>`,
      ].join('');
    }),
  ].join('');

  let marathonBody: string;
  if (plan.hasMarathon && longestSession) {
    const lsModel = sanitizePosterPublicModelLabel(longestSession.top_model || annual.model_bond?.top_model_display_name || 'AI', 'AI');
    const lsDate = longestSession.date
      ? formatHumanDate(longestSession.date, annual.locale, annual.is_all_time)
      : '';
    const deltas = computeSessionStageDeltas(sessionCurve, longestSession.tokens);

    const stepStr = longestSession.turns.toLocaleString('en-US');
    const stepUnit = isEn ? (longestSession.turns === 1 ? 'step' : 'steps') : '步连续推演';
    const leftHeroW = Math.ceil(estimateTextWidthPx(stepStr, 78, 900) + estimateTextWidthPx(stepUnit, 24, 700) + 22);
    const maxPillW = Math.min(340, Math.max(180, curveW - leftHeroW - 24));
    const pillFitted = fitAndTruncate(lsModel, maxPillW - 28, 16, 13.5, 700);
    const modelPillW = Math.min(maxPillW, Math.ceil(estimateTextWidthPx(pillFitted.text, pillFitted.fs, 700) + 28));

    const plotTop = cardY + CARD_HEAD_H;
    const plotBot = footDivY - CARD_XAXIS_H;
    const plotH = Math.max(120, plotBot - plotTop);

    const stageCaption = isEn ? 'INCREMENTAL BURST PER STAGE' : '分段增量算力吞吐';
    const totalCaption = isEn
      ? `${formatCompactTokens(longestSession.tokens)} total`
      : `累计吞吐 ${formatCompactTokens(longestSession.tokens)}`;

    // Readable 25/50/75/100% dashed reference gridlines + solid baseline
    const refStroke = atm.isDark ? 'rgba(255,255,255,0.12)' : 'rgba(15,23,42,0.14)';
    const gridSvg = [
      ...[0.25, 0.5, 0.75, 1.0].map(ratio => {
        const gy = Math.round(plotBot - ratio * plotH) + 0.5;
        return `<line x1="${curveX}" y1="${gy}" x2="${curveX + curveW}" y2="${gy}" stroke="${refStroke}" stroke-width="1" stroke-dasharray="4 6" />`;
      }),
      `<line x1="${curveX}" y1="${(Math.round(plotBot) + 0.5).toFixed(1)}" x2="${curveX + curveW}" y2="${(Math.round(plotBot) + 0.5).toFixed(1)}" stroke="${atm.borderStrong}" stroke-width="1.2" />`,
    ].join('');

    extraDefs.push(
      `<linearGradient id="mb-${uid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${atm.accent}"/><stop offset="100%" stop-color="${atm.alt}" stop-opacity="0.86"/></linearGradient>`,
      `<linearGradient id="mbp-${uid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${atm.isDark ? '#FDE68A' : atm.accent}"/><stop offset="100%" stop-color="${atm.alt}"/></linearGradient>`,
    );

    let barsSvg = '';
    if (deltas.length > 0) {
      const n = deltas.length;
      const maxDelta = Math.max(1, ...deltas);
      let peakIdx = 0;
      for (let i = 1; i < n; i++) {
        if (deltas[i]! > deltas[peakIdx]!) peakIdx = i;
      }

      const gap = n >= 12 ? 10 : n >= 6 ? 14 : 22;
      const maxBarW = n >= 10 ? 52 : 76;
      const barW = Math.min(maxBarW, Math.max(16, Math.floor((curveW - gap * Math.max(0, n - 1)) / n)));
      const totBarsW = n * barW + Math.max(0, n - 1) * gap;
      const startX = curveX + Math.round((curveW - totBarsW) / 2);

      const peakHighlight = atm.isDark ? '#FEF3C7' : '#92400E';
      const barItems = deltas
        .map((d, i) => {
          const bx = startX + i * (barW + gap);
          const ratio = d / maxDelta;
          const bh = d > 0 ? Math.max(12, Math.round(Math.pow(ratio, 0.72) * plotH)) : 6;
          const by = plotBot - bh;
          const isPeak = i === peakIdx;
          const rx = Math.min(9, Math.max(4, Math.round(barW / 4)));
          const barRect = `<rect class="gb-anim-bar" style="--i:${i}" x="${bx}" y="${by.toFixed(1)}" width="${barW}" height="${bh}" rx="${rx}" fill="url(#${isPeak ? `mbp-${uid}` : `mb-${uid}`})" opacity="${isPeak ? '1' : '0.74'}"${isPeak ? ` stroke="${peakHighlight}" stroke-width="1.6"` : ''} />`;
          if (!isPeak) return barRect;
          const pkTxt = `★ +${formatCompactTokens(d)}`;
          const pkEstW = estimateTextWidthPx(pkTxt, 16, 800);
          const pkX = Math.max(curveX + pkEstW / 2, Math.min(curveX + curveW - pkEstW / 2, bx + barW / 2));
          const pkY = Math.max(cardY + 196, by - 14);
          return `${barRect}<text class="gb-anim-pop" x="${pkX.toFixed(1)}" y="${pkY.toFixed(1)}" text-anchor="middle" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="16" font-weight="800" fill="${atm.isDark ? '#FDE68A' : atm.alt}">${escapeXml(pkTxt)}</text>`;
        })
        .join('');

      const startStepLbl = isEn ? 'STEP 01' : '第 1 步';
      const midStep = Math.round(longestSession.turns / 2);
      const midStepStr = midStep.toLocaleString('en-US');
      const midStepLbl = isEn ? `STEP ${midStepStr}` : `第 ${midStepStr} 步`;
      const endStepLbl = isEn ? `STEP ${longestSession.turns.toLocaleString('en-US')}` : `第 ${longestSession.turns.toLocaleString('en-US')} 步`;
      const showMid = n >= 6 && totBarsW >= 420 && longestSession.turns >= 6;
      const axisY = plotBot + 26;
      const axisSvg = [
        `<text x="${startX}" y="${axisY.toFixed(1)}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="15.5" font-weight="600" fill="${atm.textMuted}">${escapeXml(startStepLbl)}</text>`,
        showMid
          ? `<text x="${(startX + totBarsW / 2).toFixed(1)}" y="${axisY.toFixed(1)}" text-anchor="middle" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="15.5" font-weight="600" fill="${atm.textMuted}">${escapeXml(midStepLbl)}</text>`
          : '',
        `<text x="${startX + totBarsW}" y="${axisY.toFixed(1)}" text-anchor="end" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="15.5" font-weight="700" fill="${atm.alt}">${escapeXml(endStepLbl)}</text>`,
      ].join('');

      barsSvg = barItems + axisSvg;
    }

    marathonBody = [
      `<text x="${curveX}" y="${(cardY + 40).toFixed(1)}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="18" font-weight="700" letter-spacing="${isEn ? '1.6' : '0.8'}" fill="${atm.accent}">${isEn ? 'DEEPEST MARATHON THREAD' : '单场最长深潜战役'}</text>`,
      lsDate
        ? `<text x="${curveX + curveW}" y="${(cardY + 40).toFixed(1)}" text-anchor="end" font-family="${SANS_FONT}" font-size="18" font-weight="600" fill="${atm.textMuted}">${escapeXml(lsDate)}</text>`
        : '',
      `<text x="${curveX}" y="${(cardY + 126).toFixed(1)}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="78" font-weight="900" letter-spacing="-2.2" fill="${atm.textPrimary}">${escapeXml(stepStr)}<tspan dx="12" font-size="24" font-weight="700" letter-spacing="0" fill="${atm.textSecondary}">${escapeXml(stepUnit)}</tspan></text>`,
      `<rect x="${curveX + curveW - modelPillW}" y="${(cardY + 90).toFixed(1)}" width="${modelPillW}" height="34" rx="17" fill="${atm.soft}" stroke="${atm.accent}" stroke-opacity="0.34" />`,
      `<text x="${(curveX + curveW - modelPillW / 2).toFixed(1)}" y="${(cardY + 107).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="${pillFitted.fs}" font-weight="700" fill="${atm.accent}">${escapeXml(pillFitted.text)}</text>`,
      `<text x="${curveX}" y="${(cardY + 158).toFixed(1)}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="15.5" font-weight="700" letter-spacing="${isEn ? '1.2' : '0.5'}" fill="${atm.textMuted}">${escapeXml(stageCaption)}</text>`,
      `<text x="${curveX + curveW}" y="${(cardY + 158).toFixed(1)}" text-anchor="end" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="16.5" font-weight="700" fill="${atm.textSecondary}">${escapeXml(totalCaption)}</text>`,
      gridSvg,
      barsSvg,
      bottomStripSvg,
    ].join('');
  } else {
    marathonBody = [
      `<text x="${curveX}" y="${(cardY + 42).toFixed(1)}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="18" font-weight="700" letter-spacing="${isEn ? '1.6' : '0.8'}" fill="${atm.accent}">${isEn ? 'DEEPEST MARATHON THREAD' : '单场最长深潜战役'}</text>`,
      `<text x="${width / 2}" y="${(cardY + Math.round((footDivY - cardY) * 0.54)).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="22" font-weight="600" fill="${atm.textMuted}">${escapeXml(isEn ? 'No multi-step marathon session recorded yet' : '尚无多步深潜会话记录')}</text>`,
      bottomStripSvg,
    ].join('');
  }

  const marathonCard = renderGlassRect(padX, cardY, innerW, cardH, 32, atm, uid, { strong: true }) + marathonBody;

  const rhythmEstW = estimateTextWidthPx(rhythmStats, 21, 700);
  const lineGap = Math.min(innerW / 2 - 24, rhythmEstW / 2 + 24);
  const lineY = Math.round(rhythmLineY) + 0.5;
  const rhythmRowSvg = [
    `<g class="gb-anim-fade">`,
    lineGap < innerW / 2 - 40
      ? `<line x1="${padX}" y1="${lineY}" x2="${(width / 2 - lineGap).toFixed(1)}" y2="${lineY}" stroke="${atm.borderStrong}" stroke-width="1" opacity="0.72" /><line x1="${(width / 2 + lineGap).toFixed(1)}" y1="${lineY}" x2="${padX + innerW}" y2="${lineY}" stroke="${atm.borderStrong}" stroke-width="1" opacity="0.72" />`
      : '',
    `<text x="${width / 2}" y="${rhythmLineY.toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="21" font-weight="700" fill="${atm.textSecondary}">${escapeXml(rhythmStats)}</text>`,
    `</g>`,
  ].join('');

  return [
    header,
    dial.body,
    rhythmRowSvg,
    marathonCard,
  ].join('');
}
