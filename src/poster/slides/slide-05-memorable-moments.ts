import type { AnnualReport } from '../../annual-report.js';
import type { AnnualSlideRenderContext } from '../types.js';
import { MONO_FONT, NUM_STYLE, SANS_FONT, SERIF_FONT, getChronotypePersonaLabel } from '../tokens.js';
import {
  escapeXml,
  fitFontSize,
  formatCompactTokens,
  formatDurationHuman,
  formatShortDateLabel,
  sanitizePosterPublicModelLabel,
  wrapEditorialLines,
} from '../text-layout.js';
import { layoutFlexColumn, type FlexColumnResult } from '../layout.js';

export interface Slide05CabinetPlan {
  h: number;
  cap: number;
}

export interface Slide05LayoutPlan {
  cabinet: Slide05CabinetPlan;
  stack: FlexColumnResult;
}

export function planSlide05Layout(
  _annual: AnnualReport,
  ctx: Pick<AnnualSlideRenderContext, 'footerY' | 'isEn' | 'hideCost'>,
  _opts?: Record<string, unknown>,
): Slide05LayoutPlan {
  const top = 304;
  const bottom = ctx.footerY - 36;
  const stack = layoutFlexColumn(
    top,
    bottom,
    [
      { h: 316, cap: 24 }, // Frame 01
      { h: 316, cap: 24 }, // Frame 02
      { h: 332, cap: 24 }, // Frame 03 (with streak ember bar)
    ],
    [
      { base: 20, cap: 18 },
      { base: 20, cap: 18 },
    ],
  );
  return { cabinet: { h: 0, cap: 0 }, stack };
}

interface LongestSessionLike {
  turns?: number;
  tokens?: number;
  date?: string | null;
}

interface LongestTaskLike {
  duration_sec?: number;
  turns?: number;
  date?: string | null;
}

export function renderSlide05MemorableMoments(annual: AnnualReport, ctx: AnnualSlideRenderContext): string {
  const { width, padX, innerW, isEn, atm } = ctx;
  const slide05 = annual.slides.find(s => s.id === 'memorable_moments');
  const sData = (slide05?.data ?? {}) as Record<string, unknown>;
  const slide04 = annual.slides.find(s => s.id === 'rhythm_and_depth');
  const s04Data = (slide04?.data ?? {}) as Record<string, unknown>;

  const eyebrow = isEn ? 'KEEPSAKES' : '难忘瞬间';
  const title = isEn ? 'Three frames worth keeping.' : '三帧值得记住的时间切片。';
  const includeYear = annual.is_all_time;

  // Frame 01: Midnight / Early Bird / Balanced First Spark
  const nm = annual.night_moment;
  const eb = annual.early_bird_moment;
  const peakHour = typeof sData.peak_hour === 'number' ? sData.peak_hour : null;
  const peakWindow = typeof sData.peak_hour_window === 'string' && sData.peak_hour_window !== '—'
    ? sData.peak_hour_window
    : (isEn ? 'daylight hours' : '白昼时段');
  const persona = getChronotypePersonaLabel(
    typeof sData.chronotype_id === 'string' ? sData.chronotype_id : undefined,
    peakHour,
    isEn,
  );
  const topModelLabel = sanitizePosterPublicModelLabel(
    annual.model_bond?.top_model_display_name || annual.model_bond?.top_model,
    'AI',
  );

  let f1Tag: string;
  let f1Date: string;
  let f1Hero: string;
  let f1Badge: string;
  let f1Story: string;

  if (nm) {
    const mName = sanitizePosterPublicModelLabel(nm.model, topModelLabel);
    f1Tag = isEn ? 'LATEST LIGHT' : '最晚的一盏灯';
    f1Date = formatShortDateLabel(nm.date, isEn, includeYear);
    f1Hero = nm.time;
    f1Badge = isEn ? mName : `搭档 · ${mName}`;
    f1Story = isEn
      ? `In the quiet dark at ${nm.time}, you were still debugging line by line alongside ${mName}.`
      : `万籁俱寂的凌晨 ${nm.time}，屏幕微光里，你仍和 ${mName} 并肩守着最后一行改动。`;
  } else if (eb) {
    const mName = sanitizePosterPublicModelLabel(eb.model, topModelLabel);
    f1Tag = isEn ? 'FIRST LIGHT' : '最早的一束光';
    f1Date = formatShortDateLabel(eb.date, isEn, includeYear);
    f1Hero = eb.time;
    f1Badge = isEn ? mName : `搭档 · ${mName}`;
    f1Story = isEn
      ? `At ${eb.time}, before the city woke, you kicked off your earliest build alongside ${mName}.`
      : `清晨 ${eb.time}，天色微明，你已和 ${mName} 一起写下这一天最早的代码。`;
  } else {
    const firstDate = annual.coverage.first_seen_date || annual.coverage.start_date;
    f1Tag = isEn ? 'STEADY RHYTHM' : '零透支节拍';
    f1Date = firstDate ? formatShortDateLabel(firstDate, isEn, includeYear) : String(annual.year ?? '');
    f1Hero = peakWindow.replace(/\s*[—–-]\s*/g, '–');
    f1Badge = persona;
    f1Story = isEn
      ? `No 2 AM firefights — your sharpest thinking stayed anchored cleanly inside ${peakWindow}.`
      : `没有一次深夜透支，你把最锋利的思考稳稳安放在 ${peakWindow}。`;
  }

  // Frame 02: Peak Surge Day
  const pd = annual.peak_day_story;
  const f2Tag = isEn ? 'PEAK SURGE' : '最酣畅的一场冲刺';
  let f2Date = '';
  let f2Hero = formatCompactTokens(annual.totals.daily_avg_tokens);
  let f2Badge = '';
  let f2Story = isEn
    ? `Your highest-volume coding surge across ${annual.totals.total_requests.toLocaleString('en-US')} sessions.`
    : `这一段旅程中最酣畅淋漓的一次算力洪峰在此定格。`;

  if (pd) {
    f2Date = formatShortDateLabel(pd.date, isEn, includeYear);
    f2Hero = formatCompactTokens(pd.tokens);
    if (pd.multiplier && pd.multiplier >= 1.5) {
      const mult = `${pd.multiplier}×`;
      f2Badge = isEn ? `${mult} DAILY AVG` : `日常均值的 ${mult}`;
      f2Story = isEn
        ? `A single day surging to ${mult} your usual pace — the loudest creative flood of your period.`
        : `这一天的算力吞吐飙升至日常的 ${mult}，全年最畅快淋漓的灵感洪峰在此定格。`;
    } else {
      f2Badge = isEn ? `${pd.requests} EXCHANGES` : `单日 ${pd.requests} 次协作`;
      f2Story = isEn
        ? `${pd.requests.toLocaleString('en-US')} focused exchanges powered your highest-volume build day.`
        : `当日发起 ${pd.requests.toLocaleString('en-US')} 次专注协作，创下周期内单日最高算力输出。`;
    }
  }

  // Frame 03: Unbroken Streak + Deepest Dive (natural narrative home for the 142-step marathon!)
  const streakRange = annual.longest_streak_range;
  const streakDays = Math.max(0, Number(streakRange?.days ?? sData.longest_streak_days ?? 0));
  const longestSession = (s04Data.longest_session ?? null) as LongestSessionLike | null;
  const longestTask = (s04Data.longest_task ?? annual.longest_task ?? null) as LongestTaskLike | null;
  const deepSteps = Math.max(0, Number(longestSession?.turns ?? 0));
  const deepSec = Math.max(0, Number(longestTask?.duration_sec ?? 0));
  const deepDate = longestTask?.date || longestSession?.date || null;

  const f3Tag = deepSteps >= 5
    ? (isEn ? 'UNBROKEN STREAK & DEEPEST DIVE' : '连续不熄火 · 最深一役')
    : (isEn ? 'UNBROKEN STREAK' : '连续不熄火');
  const f3Date = streakRange?.start && streakRange?.end
    ? (streakRange.start === streakRange.end
        ? formatShortDateLabel(streakRange.start, isEn, includeYear)
        : `${formatShortDateLabel(streakRange.start, isEn, includeYear)} — ${formatShortDateLabel(streakRange.end, isEn, includeYear)}`)
    : '';
  const f3Hero = streakDays > 0
    ? (isEn ? `${streakDays} ${streakDays === 1 ? 'DAY' : 'DAYS'}` : `${streakDays} 天`)
    : (deepSteps > 0 ? (isEn ? `${deepSteps} STEPS` : `${deepSteps} 步`) : '—');
  const f3Badge = deepSteps >= 5
    ? (isEn ? `DEEPEST RUN · ${deepSteps} STEPS` : `单场深潜 · ${deepSteps} 步`)
    : (isEn ? `${annual.coverage.active_days} ACTIVE DAYS` : `累计活跃 ${annual.coverage.active_days} 天`);

  let f3Story: string;
  if (streakDays > 1 && deepSteps >= 5) {
    const durPart = deepSec > 0 ? ` (${formatDurationHuman(deepSec, isEn)})` : '';
    const durPartZh = deepSec > 0 ? `（${formatDurationHuman(deepSec, false)}）` : '';
    const dateZh = deepDate ? `${formatShortDateLabel(deepDate, false)}那场` : '那场';
    const dateEn = deepDate ? ` on ${formatShortDateLabel(deepDate, true)}` : '';
    f3Story = isEn
      ? `${streakDays} straight days unbroken — paired with a ${deepSteps}-step marathon${durPart}${dateEn}.`
      : `连续 ${streakDays} 天未曾停笔，加上 ${dateZh}长达 ${deepSteps} 步${durPartZh}的深度推演。`;
  } else if (streakDays > 1) {
    f3Story = isEn
      ? `${streakDays} consecutive days without putting the keyboard down — consistency written into every commit.`
      : `连续 ${streakDays} 天未曾停笔，把日拱一卒的韧性写进每一次提交。`;
  } else if (deepSteps >= 3) {
    const durPartEn = deepSec > 0 ? ` (${formatDurationHuman(deepSec, true)})` : '';
    const durPartZh = deepSec > 0 ? `（最长单轮 ${formatDurationHuman(deepSec, false)}）` : '';
    f3Story = isEn
      ? `Your deepest continuous session ran an ${deepSteps}-step marathon${durPartEn} without breaking flow.`
      : `单场连续推演达到 ${deepSteps} 步${durPartZh}，在一条长线程里把难题彻底啃穿。`;
  } else {
    f3Story = isEn
      ? `Every active day in your local ledger builds the cadence for the next sprint.`
      : `每一次落笔都在本地账本中留下清晰刻度。`;
  }

  const frames = [
    { num: '01', tag: f1Tag, date: f1Date, hero: f1Hero, badge: f1Badge, story: f1Story, dotsCount: 0 },
    { num: '02', tag: f2Tag, date: f2Date, hero: f2Hero, badge: f2Badge, story: f2Story, dotsCount: 0 },
    { num: '03', tag: f3Tag, date: f3Date, hero: f3Hero, badge: f3Badge, story: f3Story, dotsCount: Math.min(31, Math.max(0, streakDays)) },
  ];

  const plan = planSlide05Layout(annual, ctx);
  const { stack } = plan;

  const framesXml = frames.map((f, idx) => {
    const y = stack.y[idx]!;
    const heroFs = fitFontSize(f.hero, innerW * 0.62, 108, 56, 800, false);
    const badgeFs = fitFontSize(f.badge, innerW * 0.42, isEn ? 18 : 23, 14, 700, isEn);

    let embers = '';
    if (f.dotsCount >= 2) {
      const n = f.dotsCount;
      const gap = 8;
      const dotW = Math.min(36, (innerW - (n - 1) * gap) / n);
      const totalBarW = n * dotW + (n - 1) * gap;
      // Full-bleed when >= 18 days; neatly left-aligned when short streak
      const startX = padX;
      const effectiveDotW = n >= 18 ? (innerW - (n - 1) * gap) / n : dotW;
      void totalBarW;
      embers = Array.from({ length: n }, (_, k) =>
        `<rect x="${(startX + k * (effectiveDotW + gap)).toFixed(1)}" y="${y + 196}" width="${effectiveDotW.toFixed(1)}" height="7" rx="3.5" fill="${atm.accent}" opacity="${(0.32 + (k / Math.max(1, n - 1)) * 0.68).toFixed(2)}" />`,
      ).join('');
    }
    const lines = wrapEditorialLines(f.story, isEn ? 62 : 58, isEn, 2);
    const singleLineNoEmbers = f.dotsCount < 2 && lines.length <= 1;
    const heroY = singleLineNoEmbers ? y + 170 : y + 160;
    const badgeY = singleLineNoEmbers ? y + 160 : y + 150;
    const storyY = f.dotsCount >= 2 ? y + 250 : singleLineNoEmbers ? y + 256 : y + 228;

    return `<g class="gb-anim-rise" style="--i:${idx + 1}">
      <line x1="${padX}" y1="${y}" x2="${width - padX}" y2="${y}" stroke="${atm.borderStrong}" stroke-width="${idx === 0 ? 1.5 : 1}" />
      <text x="${padX}" y="${y + 46}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${isEn ? 18 : 21}" font-weight="700" fill="${atm.accent}" letter-spacing="${isEn ? '2.0' : '1.2'}">${f.num}  ·  ${escapeXml(f.tag)}</text>
      ${f.date ? `<text x="${width - padX}" y="${y + 46}" text-anchor="end" font-family="${isEn ? MONO_FONT : SANS_FONT}" style="${NUM_STYLE}" font-size="${isEn ? 18 : 21}" font-weight="600" fill="${atm.textSecondary}" letter-spacing="0.8">${escapeXml(f.date)}</text>` : ''}
      <text x="${padX}" y="${heroY}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${heroFs}" font-weight="800" fill="${atm.textPrimary}" letter-spacing="-3">${escapeXml(f.hero)}</text>
      ${f.badge ? `<text x="${width - padX}" y="${badgeY}" text-anchor="end" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${badgeFs}" font-weight="700" fill="${atm.accent}" letter-spacing="${isEn ? '1.3' : '0.6'}">${escapeXml(f.badge)}</text>` : ''}
      ${embers}
      ${lines.map((ln, li) =>
        `<text x="${padX}" y="${storyY + li * 42}" font-family="${SERIF_FONT}" font-size="${isEn ? 27 : 30}" fill="${atm.textSecondary}">${escapeXml(ln)}</text>`,
      ).join('')}
    </g>`;
  }).join('');

  return [
    `<g class="gb-anim-rise">`,
    `<text x="${padX}" y="158" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="${isEn ? 19 : 22}" font-weight="700" fill="${atm.accent}" letter-spacing="${isEn ? '2.6' : '2.2'}">${escapeXml(eyebrow)}</text>`,
    `<text x="${padX}" y="254" font-family="${SERIF_FONT}" font-size="${fitFontSize(title, innerW, isEn ? 64 : 74, 44, 700)}" font-weight="700" fill="${atm.textPrimary}" letter-spacing="${isEn ? '-1.5' : '0.8'}">${escapeXml(title)}</text>`,
    `</g>`,
    framesXml,
  ].join('');
}
