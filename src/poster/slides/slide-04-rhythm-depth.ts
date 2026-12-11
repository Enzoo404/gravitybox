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
  fitFontSize,
  formatCompactTokens,
  sanitizePosterPublicLabel,
} from '../text-layout.js';
import { renderGlassRect, renderPolarAstrolabe } from '../primitives.js';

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

export function renderSlide04RhythmDepth(annual: AnnualReport, ctx: AnnualSlideRenderContext): string {
  const { width, padX, innerW, isEn, atm, uid, footerY, extraDefs } = ctx;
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

  const eyebrowY = 140;
  const eyebrow = isEn ? 'CODING RHYTHM & MARATHON' : '编码生物钟与深潜战役';
  const title = isEn ? 'When Flow Runs Deep' : '心流节律与最深一役';
  const sub = !annual.has_data
    ? (isEn ? 'Hourly rhythm and marathon threads will appear here' : '有活跃记录后将呈现 24 小时生物钟与深潜战役')
    : longestSession && longestSession.turns > 0
      ? (isEn
          ? `Peak window ${peakWindow} · Deepest thread ran ${longestSession.turns.toLocaleString('en-US')} straight steps`
          : `黄金心流锁定 ${peakWindow} · 单场最长深潜 ${longestSession.turns.toLocaleString('en-US')} 步`)
      : (isEn
          ? `Peak window ${peakWindow} · ${annual.coverage.active_days} active coding days`
          : `黄金心流锁定 ${peakWindow} · 点亮 ${annual.coverage.active_days} 个活跃天`);

  const header = [
    `<g class="gb-anim-rise">`,
    `<text x="${padX}" y="${eyebrowY}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="20" font-weight="700" letter-spacing="${isEn ? '2.0' : '1.0'}" fill="${atm.accent}">${escapeXml(eyebrow)}</text>`,
    `<text x="${padX}" y="${eyebrowY + 70}" font-family="${SANS_FONT}" font-size="${fitFontSize(title, innerW, 62, 38, 900)}" font-weight="900" letter-spacing="${isEn ? '-1.2' : '-0.9'}" fill="${atm.textPrimary}">${escapeXml(title)}</text>`,
    `<text x="${padX}" y="${eyebrowY + 128}" font-family="${SANS_FONT}" font-size="${fitFontSize(sub, innerW, 30, 18, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(sub)}</text>`,
    `</g>`,
  ].join('');

  // Top: Frameless Floating 24h Horology Polar Astrolabe
  const dialR = 264;
  const dialCy = 662;
  const dial = renderPolarAstrolabe(hourly, peakHour, peakWindow, persona, width / 2, dialCy, dialR, atm, uid);
  extraDefs.push(dial.defs);

  const rhythmLineY = dialCy + dialR + 96;
  const rhythmStats = totalWvw > 0
    ? (isEn
        ? `Weekdays ${wdInt}%  ·  Weekends ${weInt}%${busiest !== '—' ? `  ·  Busiest: ${busiest}` : ''}`
        : `工作日 ${wdInt}%  ·  周末 ${weInt}%${busiest !== '—' ? `  ·  最忙${busiest}` : ''}`)
    : (isEn ? 'No hourly activity recorded yet' : '暂无时段活跃分布记录');

  // Bottom: Pure Deepest Marathon Battle Card (Unified Warm Gold -> Warm Copper, zero SSH rail)
  const cardY = rhythmLineY + 42;
  const cardH = footerY - cardY - 26;
  const padIn = 34;
  const curveX = padX + padIn;
  const curveW = innerW - padIn * 2;
  const footDivY = cardY + cardH - 122;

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
      const sep = i > 0
        ? `<line x1="${(curveX + i * colW).toFixed(1)}" y1="${footDivY + 18}" x2="${(curveX + i * colW).toFixed(1)}" y2="${cardY + cardH - 22}" stroke="${atm.border}" stroke-width="1" />`
        : '';
      return [
        sep,
        `<text x="${x0.toFixed(1)}" y="${colY + 8}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="16" font-weight="700" letter-spacing="${isEn ? '1.2' : '0.6'}" fill="${atm.textMuted}">${escapeXml(lbl)}</text>`,
        `<text x="${x0.toFixed(1)}" y="${colY + 46}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(val, availW, 30, 20, 800)}" font-weight="800" fill="${col}">${escapeXml(val)}</text>`,
        `<text x="${x0.toFixed(1)}" y="${colY + 76}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(subTxt, availW, 16, 15, 500)}" font-weight="500" fill="${atm.textSecondary}">${escapeXml(subTxt)}</text>`,
      ].join('');
    }),
  ].join('');

  let marathonBody: string;
  if (annual.has_data && longestSession && longestSession.turns > 0) {
    const lsModel = sanitizePosterPublicLabel(longestSession.top_model || annual.model_bond?.top_model_display_name || 'AI', 'AI');
    const lsDate = longestSession.date
      ? formatHumanDate(longestSession.date, annual.locale, annual.is_all_time)
      : '';
    const curveBaseY = footDivY - 46;
    const curveTopLimit = cardY + 196;
    const curveH = Math.max(96, curveBaseY - curveTopLimit);

    let curveSvg = '';
    if (sessionCurve.length >= 2) {
      const maxCv = Math.max(1, sessionCurve[sessionCurve.length - 1] ?? 1);
      const pts = sessionCurve.map((v, i) => [
        curveX + (curveW * i) / (sessionCurve.length - 1),
        curveBaseY - (Math.max(0, v) / maxCv) * curveH,
      ] as [number, number]);
      const lineD = pts.map(([px, py], i) => `${i === 0 ? 'M' : 'L'}${px.toFixed(1)} ${py.toFixed(1)}`).join(' ');
      const areaD = `${lineD} L${pts[pts.length - 1]![0].toFixed(1)} ${curveBaseY} L${pts[0]![0].toFixed(1)} ${curveBaseY} Z`;
      extraDefs.push(
        `<linearGradient id="mc-${uid}" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="${atm.accent}"/><stop offset="100%" stop-color="${atm.alt}"/></linearGradient>`,
        `<linearGradient id="ma-${uid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${atm.alt}" stop-opacity="${atm.isDark ? '0.34' : '0.18'}"/><stop offset="100%" stop-color="${atm.accent}" stop-opacity="0.01"/></linearGradient>`,
      );
      const endPt = pts[pts.length - 1]!;
      const startStepLbl = isEn ? 'STEP 01' : '第 1 步';
      const endStepLbl = isEn ? `STEP ${longestSession.turns}` : `第 ${longestSession.turns} 步`;
      const endTokLbl = formatCompactTokens(longestSession.tokens);
      const badgeW = Math.max(88, Math.ceil(estimateTextWidthPx(endTokLbl, 17.5, 800, false) + 26));
      const badgeH = 34;
      const badgeX = Math.max(curveX, endPt[0] - badgeW - 6);
      const badgeY = Math.max(cardY + 148, endPt[1] - badgeH - 18);
      curveSvg = [
        `<line x1="${curveX}" y1="${curveBaseY}" x2="${curveX + curveW}" y2="${curveBaseY}" stroke="${atm.border}" stroke-width="1" stroke-dasharray="4 5" />`,
        `<path class="gb-anim-fade" d="${areaD}" fill="url(#ma-${uid})" />`,
        `<path class="gb-anim-draw" pathLength="1" d="${lineD}" fill="none" stroke="url(#mc-${uid})" stroke-width="4.0" stroke-linecap="round" stroke-linejoin="round" />`,
        `<circle cx="${pts[0]![0].toFixed(1)}" cy="${pts[0]![1].toFixed(1)}" r="4.5" fill="${atm.accent}" />`,
        `<circle class="gb-anim-pop" cx="${endPt[0].toFixed(1)}" cy="${endPt[1].toFixed(1)}" r="16" fill="${atm.alt}" opacity="0.26" />`,
        `<circle class="gb-anim-pop" cx="${endPt[0].toFixed(1)}" cy="${endPt[1].toFixed(1)}" r="6.5" fill="#FFFFFF" stroke="${atm.alt}" stroke-width="2.6" />`,
        `<g class="gb-anim-pop">`,
        `<rect x="${badgeX.toFixed(1)}" y="${badgeY.toFixed(1)}" width="${badgeW}" height="${badgeH}" rx="17" fill="${atm.alt}" />`,
        `<text x="${(badgeX + badgeW / 2).toFixed(1)}" y="${(badgeY + badgeH / 2).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="17.5" font-weight="800" fill="${atm.isDark ? '#1A0D05' : '#FFFFFF'}">${escapeXml(endTokLbl)}</text>`,
        `</g>`,
        `<text x="${curveX}" y="${curveBaseY + 26}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="16" font-weight="600" fill="${atm.textMuted}">${escapeXml(startStepLbl)}</text>`,
        `<text x="${curveX + curveW}" y="${curveBaseY + 26}" text-anchor="end" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="16" font-weight="700" fill="${atm.alt}">${escapeXml(endStepLbl)}</text>`,
      ].join('');
    }

    const stepUnit = isEn ? (longestSession.turns === 1 ? 'step' : 'steps') : '步连续推演';
    const modelPillW = Math.min(280, Math.ceil(estimateTextWidthPx(lsModel, 16, 700) + 28));
    marathonBody = [
      `<text x="${curveX}" y="${cardY + 44}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="18" font-weight="700" letter-spacing="${isEn ? '1.6' : '0.8'}" fill="${atm.accent}">${isEn ? 'DEEPEST MARATHON THREAD' : '单场最长深潜战役'}</text>`,
      lsDate
        ? `<text x="${curveX + curveW}" y="${cardY + 44}" text-anchor="end" font-family="${SANS_FONT}" font-size="18.5" font-weight="600" fill="${atm.textMuted}">${escapeXml(lsDate)}</text>`
        : '',
      `<text x="${curveX}" y="${cardY + 126}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="82" font-weight="900" letter-spacing="-2.4" fill="${atm.textPrimary}">${longestSession.turns}<tspan dx="12" font-size="25" font-weight="700" letter-spacing="0" fill="${atm.textSecondary}">${escapeXml(stepUnit)}</tspan></text>`,
      `<rect x="${curveX + curveW - modelPillW}" y="${cardY + 90}" width="${modelPillW}" height="34" rx="17" fill="${atm.soft}" stroke="${atm.accent}" stroke-opacity="0.34" />`,
      `<text x="${(curveX + curveW - modelPillW / 2).toFixed(1)}" y="${cardY + 107}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="${fitFontSize(lsModel, modelPillW - 20, 16, 14, 700)}" font-weight="700" fill="${atm.accent}">${escapeXml(lsModel)}</text>`,
      curveSvg,
      bottomStripSvg,
    ].join('');
  } else {
    marathonBody = [
      `<text x="${curveX}" y="${cardY + 44}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="18" font-weight="700" letter-spacing="${isEn ? '1.6' : '0.8'}" fill="${atm.accent}">${isEn ? 'DEEPEST MARATHON THREAD' : '单场最长深潜战役'}</text>`,
      `<text x="${width / 2}" y="${cardY + Math.round((footDivY - cardY) * 0.56)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="22" font-weight="600" fill="${atm.textMuted}">${escapeXml(isEn ? 'No multi-step marathon session recorded yet' : '尚无多步深潜会话记录')}</text>`,
      bottomStripSvg,
    ].join('');
  }

  const marathonCard = renderGlassRect(padX, cardY, innerW, cardH, 32, atm, uid, { strong: true }) + marathonBody;

  return [
    header,
    dial.body,
    `<text class="gb-anim-fade" x="${width / 2}" y="${rhythmLineY}" text-anchor="middle" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="21" font-weight="700" fill="${atm.textSecondary}">${escapeXml(rhythmStats)}</text>`,
    marathonCard,
  ].join('');
}
