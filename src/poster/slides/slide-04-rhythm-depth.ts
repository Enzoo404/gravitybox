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

interface EnvShareData {
  has_ssh?: boolean;
  local_share_pct?: number;
  ssh_share_pct?: number;
  ssh_host_count?: number;
}

export function renderSlide04RhythmDepth(annual: AnnualReport, ctx: AnnualSlideRenderContext): string {
  const { width, padX, innerW, is34, isEn, atm, uid, footerY, extraDefs } = ctx;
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

  const envShare = (sData.environment_share ?? {}) as EnvShareData;
  const hasSsh = Boolean(envShare.has_ssh && (envShare.ssh_share_pct ?? 0) > 0.05);
  const sshPct = Math.round((envShare.ssh_share_pct ?? 0) * 10) / 10;
  const localPct = Math.round((envShare.local_share_pct ?? (100 - sshPct)) * 10) / 10;
  const sshHosts = Math.max(1, Number(envShare.ssh_host_count ?? 1));

  const eyebrowY = is34 ? 114 : 140;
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
          : `黄金心流锁定 ${peakWindow} · 点亮 ${annual.coverage.active_days} 个活跃日`);

  const header = [
    `<text x="${padX}" y="${eyebrowY}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="20" font-weight="700" letter-spacing="${isEn ? '2.0' : '1.0'}" fill="${atm.accent}">${escapeXml(eyebrow)}</text>`,
    `<text x="${padX}" y="${eyebrowY + (is34 ? 60 : 70)}" font-family="${SANS_FONT}" font-size="${fitFontSize(title, innerW, is34 ? 54 : 62, 38, 900)}" font-weight="900" letter-spacing="-1.2" fill="${atm.textPrimary}">${escapeXml(title)}</text>`,
    `<text x="${padX}" y="${eyebrowY + (is34 ? 110 : 128)}" font-family="${SANS_FONT}" font-size="${fitFontSize(sub, innerW, is34 ? 25.5 : 30, 18, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(sub)}</text>`,
  ].join('');

  // Top: Frameless Floating 24h Horology Polar Astrolabe
  const dialR = is34 ? 194 : 264;
  const dialCy = is34 ? 514 : 668;
  const dial = renderPolarAstrolabe(hourly, peakHour, peakWindow, persona, width / 2, dialCy, dialR, atm, uid);
  extraDefs.push(dial.defs);

  const rhythmLineY = dialCy + dialR + (is34 ? 76 : 98);
  const rhythmStats = totalWvw > 0
    ? (isEn
        ? `Weekdays ${wdInt}%  ·  Weekends ${weInt}%${busiest !== '—' ? `  ·  Busiest: ${busiest}` : ''}`
        : `工作日 ${wdInt}%  ·  周末 ${weInt}%${busiest !== '—' ? `  ·  最忙${busiest}` : ''}`)
    : (isEn ? 'No hourly activity recorded yet' : '暂无时段活跃分布记录');

  // Bottom: Deepest Marathon Battle Card (Zero embarrassing "63% Short Q&A" grey bar!)
  const cardY = rhythmLineY + (is34 ? 30 : 42);
  const cardH = footerY - cardY - 26;
  const padIn = 34;
  const curveX = padX + padIn;
  const curveW = innerW - padIn * 2;
  const envDivY = cardY + cardH - (is34 ? 76 : 94);
  const envY = cardY + cardH - (is34 ? 36 : 46);

  const envSvg = !annual.has_data || totalSessions === 0
    ? [
        `<line x1="${curveX}" y1="${envDivY}" x2="${curveX + curveW}" y2="${envDivY}" stroke="${atm.border}" stroke-width="1" />`,
        `<text x="${curveX}" y="${envY + 2}" font-family="${SANS_FONT}" font-size="17" font-weight="600" fill="${atm.textMuted}">${escapeXml(isEn ? 'No session records yet' : '暂无会话深度分布记录')}</text>`,
      ].join('')
    : hasSsh
      ? (() => {
          const locW = Math.round((curveW * Math.max(0, Math.min(100, localPct))) / 100);
          return [
            `<line x1="${curveX}" y1="${envDivY}" x2="${curveX + curveW}" y2="${envDivY}" stroke="${atm.border}" stroke-width="1" />`,
            `<text x="${curveX}" y="${envY - 12}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="16.5" font-weight="700" fill="${atm.textSecondary}">${escapeXml(isEn ? `Local ${localPct}%` : `本机工作区 ${localPct}%`)}</text>`,
            `<text x="${curveX + curveW}" y="${envY - 12}" text-anchor="end" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="16.5" font-weight="700" fill="${atm.alt}">${escapeXml(isEn ? `SSH Remote ${sshPct}% (${sshHosts} ${sshHosts === 1 ? 'host' : 'hosts'})` : `SSH 远端 ${sshPct}%（${sshHosts} 台主机）`)}</text>`,
            `<rect x="${curveX}" y="${envY + 4}" width="${curveW}" height="10" rx="5" fill="${atm.alt}" fill-opacity="0.82" />`,
            `<rect x="${curveX}" y="${envY + 4}" width="${locW}" height="10" rx="5" fill="${atm.accent}" />`,
          ].join('');
        })()
      : [
          `<line x1="${curveX}" y1="${envDivY}" x2="${curveX + curveW}" y2="${envDivY}" stroke="${atm.border}" stroke-width="1" />`,
          `<text x="${curveX}" y="${envY + 2}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(isEn ? `${totalSessions} sessions · Top 10% exceeded ${p90Turns} steps · 100% Local` : `本机专注深潜节奏 · ${totalSessions} 场会话 · 前 10% 深度超 ${p90Turns} 步`, curveW, 17, 13.5, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(isEn ? `${totalSessions} sessions · Top 10% exceeded ${p90Turns} steps · 100% Local` : `本机专注深潜节奏 · ${totalSessions} 场会话 · 前 10% 深度超 ${p90Turns} 步`)}</text>`,
        ].join('');

  let marathonBody: string;
  if (annual.has_data && longestSession && longestSession.turns > 0) {
    const lsModel = sanitizePosterPublicLabel(longestSession.top_model || annual.model_bond?.top_model_display_name || 'AI', 'AI');
    const lsDate = longestSession.date
      ? formatHumanDate(longestSession.date, annual.locale, annual.is_all_time)
      : '';
    const curveBaseY = envDivY - (is34 ? 36 : 44);
    const curveTopLimit = cardY + (hasLongestTask ? (is34 ? 174 : 226) : (is34 ? 148 : 196));
    const curveH = Math.max(72, curveBaseY - curveTopLimit);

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
        `<linearGradient id="ma-${uid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${atm.alt}" stop-opacity="${atm.isDark ? '0.32' : '0.18'}"/><stop offset="100%" stop-color="${atm.accent}" stop-opacity="0.01"/></linearGradient>`,
      );
      const endPt = pts[pts.length - 1]!;
      const startStepLbl = isEn ? 'STEP 01' : '第 1 步';
      const endStepLbl = isEn ? `STEP ${longestSession.turns}` : `第 ${longestSession.turns} 步`;
      curveSvg = [
        `<line x1="${curveX}" y1="${curveBaseY}" x2="${curveX + curveW}" y2="${curveBaseY}" stroke="${atm.border}" stroke-width="1" stroke-dasharray="4 5" />`,
        `<path d="${areaD}" fill="url(#ma-${uid})" />`,
        `<path d="${lineD}" fill="none" stroke="url(#mc-${uid})" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round" />`,
        `<circle cx="${pts[0]![0].toFixed(1)}" cy="${pts[0]![1].toFixed(1)}" r="4.5" fill="${atm.accent}" />`,
        `<circle cx="${endPt[0].toFixed(1)}" cy="${endPt[1].toFixed(1)}" r="15" fill="${atm.alt}" opacity="0.24" />`,
        `<circle cx="${endPt[0].toFixed(1)}" cy="${endPt[1].toFixed(1)}" r="6" fill="#FFFFFF" stroke="${atm.alt}" stroke-width="2.4" />`,
        `<text x="${curveX}" y="${curveBaseY + 22}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="13.5" font-weight="600" fill="${atm.textMuted}">${escapeXml(startStepLbl)}</text>`,
        `<text x="${curveX + curveW}" y="${curveBaseY + 22}" text-anchor="end" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="13.5" font-weight="700" fill="${atm.alt}">${escapeXml(endStepLbl)}</text>`,
      ].join('');
    }

    const detailSuffix = `${isEn ? (longestSession.turns === 1 ? 'step' : 'steps') : '步连续推演'}  ·  ${formatCompactTokens(longestSession.tokens)}  ·  ${lsModel}`;
    const marathonMeta = !is34
      ? `<text x="${curveX}" y="${cardY + (hasLongestTask ? 162 : 172)}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="18" font-weight="600" fill="${atm.textMuted}">${escapeXml(isEn ? `${totalSessions} total sessions · Avg ${avgTurns} steps · P90 ${p90Turns} steps` : `累计 ${totalSessions} 场协作 · 场均 ${avgTurns} 步 · 前 10% 深度达 ${p90Turns}+ 步`)}</text>`
      : '';
    let longestTaskRow = '';
    if (hasLongestTask && longestTask) {
      const taskDur = formatTaskDurationCompact(longestTask.duration_sec);
      const taskDate = longestTask.date
        ? formatHumanDate(longestTask.date, annual.locale, annual.is_all_time)
        : '';
      const pillLabel = isEn ? `Longest Turn ${taskDur}` : `最长单轮任务 ${taskDur}`;
      const pillFs = is34 ? 14.5 : 16;
      const pillW = Math.min(curveW, Math.ceil(estimateTextWidthPx(pillLabel, pillFs, 700) + 28));
      const pillH = is34 ? 28 : 32;
      const pillY = cardY + (is34 ? 132 : 178);
      const pillBg = atm.isDark ? 'rgba(192,132,252,0.16)' : 'rgba(124,58,237,0.11)';
      const taskMetaParts: string[] = [
        isEn
          ? `${longestTask.llm_steps} ${longestTask.llm_steps === 1 ? 'step' : 'steps'}`
          : `${longestTask.llm_steps} 步推理`,
      ];
      if (longestTask.tool_calls > 0) {
        taskMetaParts.push(isEn ? `${longestTask.tool_calls} tools` : `${longestTask.tool_calls} 次工具`);
      }
      if (taskDate) taskMetaParts.push(taskDate);
      const taskMetaTxt = taskMetaParts.join(' · ');
      const metaX = curveX + pillW + 14;
      const metaAvailW = Math.max(80, curveX + curveW - metaX);
      longestTaskRow = [
        `<rect x="${curveX}" y="${pillY}" width="${pillW}" height="${pillH}" rx="${Math.round(pillH / 2)}" fill="${pillBg}" stroke="${atm.alt}" stroke-opacity="0.38" />`,
        `<text x="${(curveX + pillW / 2).toFixed(1)}" y="${(pillY + pillH / 2).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${pillFs}" font-weight="700" fill="${atm.alt}">${escapeXml(pillLabel)}</text>`,
        metaAvailW >= 120
          ? `<text x="${metaX}" y="${(pillY + pillH / 2).toFixed(1)}" dominant-baseline="central" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(taskMetaTxt, metaAvailW, is34 ? 15 : 16.5, 12.5, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(taskMetaTxt)}</text>`
          : '',
      ].join('');
    }

    marathonBody = [
      `<text x="${curveX}" y="${cardY + (is34 ? 38 : 46)}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="17.5" font-weight="700" letter-spacing="${isEn ? '1.6' : '0.8'}" fill="${atm.alt}">${isEn ? 'DEEPEST MARATHON THREAD' : '单场最长深潜战役'}</text>`,
      lsDate
        ? `<text x="${curveX + curveW}" y="${cardY + (is34 ? 38 : 46)}" text-anchor="end" font-family="${SANS_FONT}" font-size="18" font-weight="600" fill="${atm.textMuted}">${escapeXml(lsDate)}</text>`
        : '',
      `<text x="${curveX}" y="${cardY + (is34 ? 102 : 126)}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${is34 ? 64 : 80}" font-weight="900" letter-spacing="-2.4" fill="${atm.textPrimary}">${longestSession.turns}<tspan dx="12" font-size="${fitFontSize(detailSuffix, curveW - 180, is34 ? 21 : 24, 15, 700)}" font-weight="700" letter-spacing="0" fill="${atm.textSecondary}">${escapeXml(detailSuffix)}</tspan></text>`,
      marathonMeta,
      longestTaskRow,
      curveSvg,
      envSvg,
    ].join('');
  } else {
    marathonBody = [
      `<text x="${curveX}" y="${cardY + (is34 ? 38 : 46)}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="17.5" font-weight="700" letter-spacing="${isEn ? '1.6' : '0.8'}" fill="${atm.alt}">${isEn ? 'DEEPEST MARATHON THREAD' : '单场最长深潜战役'}</text>`,
      `<text x="${width / 2}" y="${cardY + Math.round((envDivY - cardY) * 0.56)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="22" font-weight="600" fill="${atm.textMuted}">${escapeXml(isEn ? 'No multi-step marathon session recorded yet' : '尚无多步深潜会话记录')}</text>`,
      envSvg,
    ].join('');
  }

  const marathonCard = renderGlassRect(padX, cardY, innerW, cardH, 32, atm, uid, { strong: true }) + marathonBody;

  return [
    header,
    dial.body,
    `<text x="${width / 2}" y="${rhythmLineY}" text-anchor="middle" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${is34 ? 19 : 21}" font-weight="700" fill="${atm.textSecondary}">${escapeXml(rhythmStats)}</text>`,
    marathonCard,
  ].join('');
}
