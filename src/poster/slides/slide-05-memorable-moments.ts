import {
  formatHumanDate,
  formatHumanDateRange,
  type AnnualReport,
} from '../../annual-report.js';
import type { AnnualSlideRenderContext } from '../types.js';
import {
  MONO_FONT,
  NUM_STYLE,
  SANS_FONT,
  SERIF_FONT,
  getChronotypePersonaLabel,
} from '../tokens.js';
import {
  escapeXml,
  estimateTextWidthPx,
  fitFontSize,
  formatCompactTokens,
  sanitizePosterPublicLabel,
  wrapVisualLines,
} from '../text-layout.js';

export function renderSlide05MemorableMoments(annual: AnnualReport, ctx: AnnualSlideRenderContext): string {
  const { padX, innerW, is34, isEn, atm, uid, footerY, extraDefs } = ctx;
  const slide = annual.slides.find(s => s.id === 'memorable_moments');
  const sData = (slide?.data ?? {}) as Record<string, unknown>;

  const eyebrowY = is34 ? 114 : 142;
  const eyebrow = isEn ? 'MEMORABLE MOMENTS' : '年度高光时刻';
  const title = isEn ? 'Timestamps Worth Keeping' : '值得铭记的时间坐标';
  const sub = annual.has_data
    ? (isEn ? 'Three real moments that defined your year behind the keyboard' : '从整年日志里打捞出的三帧真实瞬间')
    : (isEn ? 'Key timestamps from your local ledger will appear here' : '有活跃编码记录后将自动收录年度高光时刻');

  const header = [
    `<text x="${padX}" y="${eyebrowY}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="20" font-weight="700" letter-spacing="${isEn ? '2.2' : '1.0'}" fill="${atm.accent}">${escapeXml(eyebrow)}</text>`,
    `<text x="${padX}" y="${eyebrowY + (is34 ? 62 : 72)}" font-family="${SANS_FONT}" font-size="${fitFontSize(title, innerW, is34 ? 54 : 62, 38, 900)}" font-weight="900" letter-spacing="-1.2" fill="${atm.textPrimary}">${escapeXml(title)}</text>`,
    `<text x="${padX}" y="${eyebrowY + (is34 ? 112 : 130)}" font-family="${SANS_FONT}" font-size="${fitFontSize(sub, innerW, is34 ? 26 : 31, 19, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(sub)}</text>`,
  ].join('');

  // Continuous luminous vertical Golden Timeline Filament (<rect width="2"> so gradient renders in CoreSVG/PDF!)
  const railX = padX + 14;
  const contentX = padX + 56;
  const contentW = innerW - 56;
  const startY = is34 ? 284 : 334;
  const availH = footerY - startY - 30;
  const blockH = Math.floor(availH / 3);
  extraDefs.push(
    `<linearGradient id="fil-${uid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${atm.accent}" stop-opacity="0"/><stop offset="10%" stop-color="${atm.accent}" stop-opacity="0.72"/><stop offset="90%" stop-color="${atm.alt}" stop-opacity="0.72"/><stop offset="100%" stop-color="${atm.alt}" stop-opacity="0"/></linearGradient>`,
  );
  const filament = `<rect x="${railX - 1}" y="${startY}" width="2" height="${availH}" rx="1" fill="url(#fil-${uid})" />`;

  const includeYear = annual.is_all_time;
  const peakWindow = typeof sData.peak_hour_window === 'string' && sData.peak_hour_window !== '—'
    ? sData.peak_hour_window
    : (isEn ? 'daylight hours' : '常规时段');
  const peakHour = typeof sData.peak_hour === 'number' ? sData.peak_hour : null;
  const chronotypeId = typeof sData.chronotype_id === 'string' ? sData.chronotype_id : undefined;
  const persona = getChronotypePersonaLabel(chronotypeId, peakHour, isEn);

  // Moment 1: Midnight / First Light / Balanced Craft
  const m1Y = startY + (is34 ? 28 : 42);
  const nm = annual.night_moment;
  const eb = annual.early_bird_moment;
  let m1Tag: string;
  let m1Hero: string;
  let m1Quote: string;
  let m1Sub: string;

  if (!annual.has_data) {
    m1Tag = isEn ? '01 · FIRST MEMORY' : '01 · 序幕时刻';
    m1Hero = '—';
    m1Quote = isEn ? '“Waiting for your first recorded session in this period.”' : '「等待你的第一场编码对话点亮时间轴。」';
    m1Sub = isEn ? 'Local ledger · zero upload' : '纯本地账本核算 · 零上传';
  } else if (nm) {
    const mName = sanitizePosterPublicLabel(nm.model, 'AI');
    const dateHuman = formatHumanDate(nm.date, annual.locale, includeYear);
    m1Tag = isEn ? '01 · MIDNIGHT MEMORY' : '01 · 深夜守夜';
    m1Hero = `${dateHuman} · ${nm.time}`;
    m1Quote = isEn
      ? `“At ${nm.time}, with the world asleep, you were still debugging side-by-side with ${mName}.”`
      : `「万籁俱寂的凌晨 ${nm.time}，你仍和 ${mName} 并肩调试。」`;
    m1Sub = isEn ? `Latest night session · ${mName}` : `最晚的一次并肩调试 · ${mName}`;
  } else if (eb) {
    const mName = sanitizePosterPublicLabel(eb.model, 'AI');
    const dateHuman = formatHumanDate(eb.date, annual.locale, includeYear);
    m1Tag = isEn ? '01 · FIRST LIGHT' : '01 · 晨光开篇';
    m1Hero = `${dateHuman} · ${eb.time}`;
    m1Quote = isEn
      ? `“At ${eb.time}, before the day began, you opened your earliest build with ${mName}.”`
      : `「清晨 ${eb.time}，天色微明，你用 ${mName} 敲下这一天最早的代码。」`;
    m1Sub = isEn ? `Earliest kickoff · ${mName}` : `最早的一次晨光编码 · ${mName}`;
  } else {
    m1Tag = isEn ? '01 · BALANCED CRAFT' : '01 · 稳健作息典范';
    m1Hero = isEn ? 'Zero Midnight Burnout' : '全年零深夜透支';
    m1Quote = isEn
      ? `“No 2 AM firefights—your sharpest thinking stayed anchored in ${peakWindow}.”`
      : `「没有一次凌晨透支，你把最锋利的思考稳稳安放在 ${peakWindow}。」`;
    m1Sub = isEn ? `Healthy rhythm · ${persona}` : `克制而高效的开发节拍 · ${persona}`;
  }
  const m1Lines = wrapVisualLines(m1Quote, isEn ? 62 : 64, 2);

  // Moment 2: Peak Surge Day
  const m2Y = startY + blockH + (is34 ? 26 : 38);
  const pd = annual.peak_day_story;
  const m2Tag = isEn ? '02 · PEAK SURGE DAY' : '02 · 年度巅峰之日';
  let m2Hero = '—';
  let m2Pill: string | null = null;
  let m2Quote = isEn ? '“Your heaviest coding surge will be anchored here.”' : '「等待你的单日算力巅峰定格于此。」';
  let m2Sub = '';
  if (annual.has_data && pd) {
    const pdDate = formatHumanDate(pd.date, annual.locale, includeYear);
    const pdModel = sanitizePosterPublicLabel(pd.top_model_display_name || pd.top_model || annual.model_bond?.top_model_display_name || 'AI', 'AI');
    m2Hero = `${pdDate} · ${formatCompactTokens(pd.tokens)}`;
    if (pd.multiplier && pd.multiplier >= 1.5) {
      m2Pill = isEn ? `${pd.multiplier}× DAILY AVG` : `日常 ${pd.multiplier}×`;
      m2Quote = isEn
        ? `“Output surged to ${pd.multiplier}× your daily average—your most intense sprint of the year.”`
        : `「这一天的算力吞吐飙至日常的 ${pd.multiplier} 倍，是全年最酣畅的一场冲刺。」`;
    } else {
      m2Quote = isEn
        ? `“${pd.requests.toLocaleString('en-US')} focused exchanges powered your highest-volume build day.”`
        : `「当日发起 ${pd.requests.toLocaleString('en-US')} 次协作，创下周期内单日最高算力输出。」`;
    }
    m2Sub = `${isEn ? 'Led by' : '当日主力'} ${pdModel}  ·  ${isEn ? 'Daily avg' : '活跃日均'} ${formatCompactTokens(annual.totals.daily_avg_tokens)}`;
  }
  const m2PillW = m2Pill ? Math.ceil(estimateTextWidthPx(m2Pill, 15.5, 800, isEn) + 28) : 0;
  const m2Lines = wrapVisualLines(m2Quote, isEn ? 62 : 64, 2);

  // Moment 3: Unbroken Streak + Illuminated Ember Chain
  const m3Y = startY + blockH * 2 + (is34 ? 26 : 38);
  const sk = annual.longest_streak_range;
  const streakDays = sk?.days ?? (annual.has_data ? Math.max(1, Number(sData.longest_streak_days ?? 1)) : 0);
  const m3Tag = isEn ? '03 · UNBROKEN STREAK' : '03 · 连续不熄火';
  const m3Hero = !annual.has_data
    ? '—'
    : isEn
      ? `${streakDays} Consecutive ${streakDays === 1 ? 'Day' : 'Days'}`
      : `${streakDays} 天连续编码`;
  const m3Range = sk && sk.start && sk.end
    ? formatHumanDateRange(sk.start, sk.end, annual.locale)
    : annual.has_data && annual.coverage.start_date
      ? formatHumanDate(annual.coverage.start_date, annual.locale, includeYear)
      : '';
  const m3Quote = !annual.has_data
    ? (isEn ? '“Steady daily rhythm builds compounding craft.”' : '「日拱一卒的编码韧性，会在这里连成星火。」')
    : streakDays >= 2
      ? (isEn
          ? `“${streakDays} straight days without breaking stride—turning steady momentum into shipped work.”`
          : `「连续 ${streakDays} 天未曾停笔，把日拱一卒的韧性写进每一行提交。」`)
      : (isEn
          ? `“${annual.coverage.active_days} active ${annual.coverage.active_days === 1 ? 'day' : 'days'} logged so far—every focused session counts.”`
          : `「已点亮 ${annual.coverage.active_days} 个活跃开发日，每一次专注投入都在积累势能。」`);
  const m3Lines = wrapVisualLines(m3Quote, isEn ? 62 : 64, 2);

  const beadCount = Math.min(28, Math.max(1, streakDays || 1));
  const beadY = m3Y + (is34 ? 116 : 142);
  const beadGap = 8;
  const beadW = Math.min(22, Math.max(10, Math.floor((contentW - beadGap * Math.max(0, beadCount - 1)) / beadCount)));
  const beadsSvg = annual.has_data
    ? Array.from({ length: beadCount }, (_, i) => {
        const bx = contentX + i * (beadW + beadGap);
        const op = (0.46 + (i / Math.max(1, beadCount - 1)) * 0.54).toFixed(2);
        return `<rect x="${bx}" y="${beadY}" width="${beadW}" height="10" rx="5" fill="${i === beadCount - 1 ? atm.accent : atm.alt}" opacity="${op}" />`;
      }).join('')
    : '';

  const drawNode = (ny: number, col: string) =>
    `<circle cx="${railX}" cy="${ny}" r="12" fill="${col}" opacity="0.22" /><circle cx="${railX}" cy="${ny}" r="5.2" fill="${col}" stroke="${atm.isDark ? '#0B0814' : '#FAF9F6'}" stroke-width="2" />`;

  return [
    header,
    filament,
    `<text x="${padX + innerW}" y="${m1Y + 130}" text-anchor="end" font-family="${SERIF_FONT}" font-size="${is34 ? 170 : 220}" font-weight="700" fill="${atm.accent}" opacity="${atm.isDark ? '0.08' : '0.07'}">“</text>`,

    // Moment 1
    drawNode(m1Y + 6, atm.accent),
    `<text x="${contentX}" y="${m1Y + 12}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="17.5" font-weight="700" letter-spacing="${isEn ? '1.8' : '1.0'}" fill="${atm.accent}">${escapeXml(m1Tag)}</text>`,
    `<text x="${contentX}" y="${m1Y + (is34 ? 72 : 90)}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(m1Hero, contentW, is34 ? 50 : 62, 34, 900)}" font-weight="900" letter-spacing="-1.6" fill="${atm.textPrimary}">${escapeXml(m1Hero)}</text>`,
    ...m1Lines.map(
      (ln, i) =>
        `<text x="${contentX}" y="${m1Y + (is34 ? 126 : 158) + i * (is34 ? 34 : 40)}" font-family="${SANS_FONT}" font-size="${is34 ? 22 : 26}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(ln)}</text>`,
    ),
    `<text x="${contentX}" y="${m1Y + (is34 ? 204 : 254)}" font-family="${MONO_FONT}" font-size="16" font-weight="600" fill="${atm.textMuted}">${escapeXml(m1Sub)}</text>`,

    `<line x1="${contentX}" y1="${startY + blockH - 6}" x2="${padX + innerW}" y2="${startY + blockH - 6}" stroke="${atm.border}" stroke-width="1" />`,

    // Moment 2
    drawNode(m2Y + 6, atm.alt),
    `<text x="${contentX}" y="${m2Y + 12}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="17.5" font-weight="700" letter-spacing="${isEn ? '1.8' : '1.0'}" fill="${atm.alt}">${escapeXml(m2Tag)}</text>`,
    m2Pill
      ? `<rect x="${padX + innerW - m2PillW}" y="${m2Y - 10}" width="${m2PillW}" height="32" rx="16" fill="${atm.soft}" /><text x="${(padX + innerW - m2PillW / 2).toFixed(1)}" y="${m2Y + 6}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="15.5" font-weight="800" fill="${atm.accent}">${escapeXml(m2Pill)}</text>`
      : '',
    `<text x="${contentX}" y="${m2Y + (is34 ? 70 : 88)}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(m2Hero, contentW, is34 ? 46 : 56, 32, 900)}" font-weight="900" letter-spacing="-1.4" fill="${atm.textPrimary}">${escapeXml(m2Hero)}</text>`,
    ...m2Lines.map(
      (ln, i) =>
        `<text x="${contentX}" y="${m2Y + (is34 ? 122 : 154) + i * (is34 ? 34 : 40)}" font-family="${SANS_FONT}" font-size="${is34 ? 21.5 : 25}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(ln)}</text>`,
    ),
    m2Sub
      ? `<text x="${contentX}" y="${m2Y + (is34 ? 198 : 246)}" font-family="${MONO_FONT}" font-size="16" font-weight="600" fill="${atm.textMuted}">${escapeXml(m2Sub)}</text>`
      : '',

    `<line x1="${contentX}" y1="${startY + blockH * 2 - 6}" x2="${padX + innerW}" y2="${startY + blockH * 2 - 6}" stroke="${atm.border}" stroke-width="1" />`,

    // Moment 3
    drawNode(m3Y + 6, atm.accent),
    `<text x="${contentX}" y="${m3Y + 12}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="17.5" font-weight="700" letter-spacing="${isEn ? '1.8' : '1.0'}" fill="${atm.accent}">${escapeXml(m3Tag)}</text>`,
    m3Range
      ? `<text x="${padX + innerW}" y="${m3Y + 12}" text-anchor="end" font-family="${SANS_FONT}" font-size="17.5" font-weight="600" fill="${atm.textMuted}">${escapeXml(m3Range)}</text>`
      : '',
    `<text x="${contentX}" y="${m3Y + (is34 ? 70 : 88)}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(m3Hero, contentW, is34 ? 46 : 56, 32, 900)}" font-weight="900" letter-spacing="-1.4" fill="${atm.textPrimary}">${escapeXml(m3Hero)}</text>`,
    beadsSvg,
    ...m3Lines.map(
      (ln, i) =>
        `<text x="${contentX}" y="${beadY + (is34 ? 46 : 54) + i * (is34 ? 32 : 38)}" font-family="${SANS_FONT}" font-size="${is34 ? 21 : 24.5}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(ln)}</text>`,
    ),
  ].join('');
}
