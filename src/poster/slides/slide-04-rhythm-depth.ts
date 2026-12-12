import type { AnnualReport, AnnualWeeklyRhythm } from '../../annual-report.js';
import type { AnnualSlideRenderContext } from '../types.js';
import { MONO_FONT, NUM_STYLE, SANS_FONT, SERIF_FONT, getChronotypePersonaLabel } from '../tokens.js';
import { escapeXml, fitFontSize } from '../text-layout.js';
import { renderPolarAstrolabe } from '../primitives.js';
import { layoutFlexColumn, type FlexColumnResult } from '../layout.js';

export interface Slide04LayoutPlan {
  hasMarathon: boolean;
  stack: FlexColumnResult;
}

export function planSlide04Layout(
  _annual: AnnualReport,
  ctx: Pick<AnnualSlideRenderContext, 'footerY'>,
): Slide04LayoutPlan {
  const top = 310;
  const bottom = ctx.footerY - 40;
  const stack = layoutFlexColumn(
    top,
    bottom,
    [
      { h: 590, cap: 24 }, // Giant 24H Astronomical Clock
      { h: 54, cap: 18 },  // Centered Editorial Story Sentence
      { h: 282, cap: 24 }, // Weekly 7-Day Cadence Pulse
    ],
    [
      { base: 28, cap: 18 },
      { base: 34, cap: 20 },
    ],
  );
  return { hasMarathon: false, stack };
}

/**
 * Retained helper export for compatibility with legacy unit tests.
 */
export function computeSessionStageDeltas(curve: number[], fallbackTotalTokens: number): number[] {
  if (curve.length >= 2) {
    const out: number[] = [];
    let prev = 0;
    for (const v of curve) {
      const cur = Math.max(prev, Number.isFinite(v) ? v : prev);
      out.push(Math.max(0, cur - prev));
      prev = cur;
    }
    return out;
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
  const byWeekday = Array.isArray(weekly?.by_weekday_requests) && weekly.by_weekday_requests.length === 7
    ? weekly.by_weekday_requests
    : [0, 0, 0, 0, 0, 0, 0];
  const busiestIdx = typeof weekly?.busiest_weekday === 'number' ? weekly.busiest_weekday : -1;

  const isNight = peakHour !== null && (peakHour >= 20 || peakHour < 5);
  const isEarly = peakHour !== null && peakHour >= 5 && peakHour <= 8;
  const eyebrow = isEn ? 'CADENCE' : '心流节律';
  const title = isNight
    ? (isEn ? 'Your quietest, brightest hours.' : '当城市熄灯，灵感刚刚起飞。')
    : isEarly
      ? (isEn ? 'First light, clearest mind.' : '清晨微明，思路最先苏醒。')
      : (isEn ? 'Your steadiest focus window.' : '在白昼最亮时，稳步推进。');

  const story = isNight
    ? (isEn ? 'While most windows go dark, your sharpest engineering enters cruise.' : '当大多数窗口陆续熄灯，你的思路恰好进入最专注的巡航频段。')
    : isEarly
      ? (isEn ? 'Before the world wakes up, your cleanest commits are already underway.' : '在整座城市苏醒前，你已把最清晰的构想写成第一批提交。')
      : (isEn ? 'Steady and unhurried — your best work flows in clear daylight.' : '不疾不徐的专注节拍，把清晰的构想稳稳落成代码。');

  const plan = planSlide04Layout(annual, ctx);
  const { stack } = plan;
  const dialCy = stack.y[0]! + Math.round(stack.h[0]! / 2);
  const storyY = stack.y[1]! + 34;
  const weekTop = stack.y[2]!;

  const dial = renderPolarAstrolabe(hourly, peakHour, peakWindow, persona, width / 2, dialCy, 248, atm, uid, {
    innerR: 144,
    compact: false,
  });
  extraDefs.push(dial.defs);

  const days = isEn ? ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'] : ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
  const maxDay = Math.max(...byWeekday, 1);
  const barY = weekTop + 108;
  const barMaxH = 104;
  const slotW = innerW / 7;
  const weekXml = days.map((lbl, i) => {
    const v = (byWeekday[i] ?? 0) / maxDay;
    const h = Math.max(16, Math.round(v * barMaxH));
    const bx = padX + i * slotW + (slotW - 48) / 2;
    const isBusiest = i === busiestIdx && (byWeekday[i] ?? 0) > 0;
    return [
      `<rect x="${bx.toFixed(1)}" y="${(barY + barMaxH - h).toFixed(1)}" width="48" height="${h}" rx="7" fill="${isBusiest ? atm.accent : atm.textPrimary}" opacity="${isBusiest ? 0.94 : 0.17}" />`,
      `<text x="${(bx + 24).toFixed(1)}" y="${barY + barMaxH + 38}" text-anchor="middle" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="21" font-weight="${isBusiest ? 700 : 500}" fill="${isBusiest ? atm.accent : atm.textSecondary}">${lbl}</text>`,
    ].join('');
  }).join('');

  const weekSummary = totalWvw > 0
    ? (isEn ? `Weekdays ${wdInt}%  ·  Weekends ${weInt}%` : `工作日 ${wdInt}%  ·  周末 ${weInt}%`)
    : (isEn ? 'No weekly split recorded yet' : '暂无周内节拍分布');

  return [
    `<g class="gb-anim-rise">`,
    `<text x="${padX}" y="158" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${isEn ? 19 : 22}" font-weight="700" fill="${atm.accent}" letter-spacing="${isEn ? '2.6' : '2.2'}">${escapeXml(eyebrow)}</text>`,
    `<text x="${padX}" y="254" font-family="${SERIF_FONT}" font-size="${fitFontSize(title, innerW, isEn ? 62 : 74, 42, 700)}" font-weight="700" fill="${atm.textPrimary}" letter-spacing="${isEn ? '-1.5' : '0.8'}">${escapeXml(title)}</text>`,
    `</g>`,

    `<g class="gb-anim-rise" style="--i:1">${dial.svg}</g>`,

    `<g class="gb-anim-rise" style="--i:2">`,
    `<text x="${width / 2}" y="${storyY}" text-anchor="middle" font-family="${SERIF_FONT}" font-size="${fitFontSize(story, innerW, isEn ? 28 : 32, 20, 400)}" fill="${atm.textPrimary}">${escapeXml(story)}</text>`,
    `</g>`,

    `<g class="gb-anim-rise" style="--i:3">`,
    `<line x1="${padX}" y1="${weekTop}" x2="${width - padX}" y2="${weekTop}" stroke="${atm.borderStrong}" stroke-width="1.2" />`,
    `<text x="${padX}" y="${weekTop + 58}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${isEn ? 18 : 22}" font-weight="700" fill="${atm.textPrimary}" letter-spacing="${isEn ? '1.8' : '0.8'}">${isEn ? 'WEEKLY PULSE' : '一周七日节拍'}</text>`,
    `<text x="${width - padX}" y="${weekTop + 58}" text-anchor="end" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="22" font-weight="600" fill="${atm.textSecondary}">${escapeXml(weekSummary)}</text>`,
    weekXml,
    `</g>`,
  ].join('');
}
