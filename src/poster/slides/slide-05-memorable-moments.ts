import {
  formatHumanDate,
  formatHumanDateRange,
  type AnnualMilestone,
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
  truncateVisual,
  wrapVisualLines,
} from '../text-layout.js';
import { renderGlassRect, renderMicroMedal } from '../primitives.js';

function formatMedalDisplay(
  m: AnnualMilestone,
  annual: AnnualReport,
  isEn: boolean,
  hideCost: boolean,
): { val: string; lbl: string; nextGap: string | null } {
  const safeNextGap =
    hideCost && m.category === 'cache_saved'
      ? null
      : (typeof m.next_gap_label === 'string' && m.next_gap_label.trim() ? m.next_gap_label.trim() : null);

  if (m.category === 'cache_saved') {
    if (hideCost) {
      return {
        val: `${annual.totals.overall_cache_hit_pct}%`,
        lbl: isEn ? 'Cache Hit' : '缓存命中',
        nextGap: null,
      };
    }
    return {
      val: m.badge_value,
      lbl: isEn ? 'Saved' : '缓存省下',
      nextGap: safeNextGap,
    };
  }
  const zhVal = m.category === 'streak' || m.category === 'active_days'
    ? m.badge_value.replace(/d$/i, ' 天')
    : m.category === 'session_depth'
      ? `${m.badge_value} 步`
      : m.badge_value;
  const val = isEn ? m.badge_value : zhVal;
  const lblMap: Record<AnnualMilestone['category'], [string, string]> = {
    tokens: ['算力吞吐', 'Compute'],
    streak: ['最长连击', 'Streak'],
    cache_saved: ['缓存省下', 'Saved'],
    active_days: ['活跃开发', 'Active'],
    session_depth: ['单场深潜', 'Marathon'],
    ssh: ['多端远征', 'Multi-Host'],
  };
  const pair = lblMap[m.category] ?? ['里程碑', 'Medal'];
  return { val, lbl: isEn ? pair[1] : pair[0], nextGap: safeNextGap };
}

export function renderSlide05MemorableMoments(annual: AnnualReport, ctx: AnnualSlideRenderContext): string {
  const { width, padX, innerW, isEn, hideCost, atm, uid, footerY, extraDefs } = ctx;
  const slide = annual.slides.find(s => s.id === 'memorable_moments');
  const sData = (slide?.data ?? {}) as Record<string, unknown>;

  const eyebrowY = 140;
  const eyebrow = isEn ? 'MEMORABLE MOMENTS & HONORS' : '高光记忆与荣耀勋章';
  const title = isEn ? 'Timestamps & Milestones' : '铭记的时间坐标与勋章';
  const sub = annual.has_data
    ? (isEn ? 'Three real timestamps and the verified milestones they forged' : '三帧真实日志坐标，与它们共同铸就的年度勋章')
    : (isEn ? 'Key timestamps and milestones from your local ledger appear here' : '有活跃编码记录后将自动收录高光时刻与年度勋章');

  const header = [
    `<g class="gb-anim-rise">`,
    `<text x="${padX}" y="${eyebrowY}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="20" font-weight="700" letter-spacing="${isEn ? '2.0' : '1.0'}" fill="${atm.accent}">${escapeXml(eyebrow)}</text>`,
    `<text x="${padX}" y="${eyebrowY + 70}" font-family="${SANS_FONT}" font-size="${fitFontSize(title, innerW, 60, 38, 900)}" font-weight="900" letter-spacing="${isEn ? '-1.2' : '-0.9'}" fill="${atm.textPrimary}">${escapeXml(title)}</text>`,
    `<text x="${padX}" y="${eyebrowY + 126}" font-family="${SANS_FONT}" font-size="${fitFontSize(sub, innerW, 29, 18, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(sub)}</text>`,
    `</g>`,
  ].join('');

  const railX = padX + 14;
  const contentX = padX + 54;
  const contentW = innerW - 54;
  const startY = 316;
  const quoteColor = atm.isDark ? atm.textSecondary : '#334155';
  const quoteFs = 25;
  const quoteLH = 36;

  const includeYear = annual.is_all_time;
  const peakWindow = typeof sData.peak_hour_window === 'string' && sData.peak_hour_window !== '—'
    ? sData.peak_hour_window
    : (isEn ? 'daylight hours' : '常规时段');
  const peakHour = typeof sData.peak_hour === 'number' ? sData.peak_hour : null;
  const chronotypeId = typeof sData.chronotype_id === 'string' ? sData.chronotype_id : undefined;
  const persona = getChronotypePersonaLabel(chronotypeId, peakHour, isEn);

  // Moment 1: Midnight / First Light / Balanced Craft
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
  const m1Lines = wrapVisualLines(m1Quote, isEn ? 64 : 68, 2);

  // Moment 2: Peak Surge Day
  const pd = annual.peak_day_story;
  const m2Tag = isEn ? '02 · PEAK SURGE DAY' : '02 · 年度巅峰爆发日';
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
  const m2PillW = m2Pill ? Math.ceil(estimateTextWidthPx(m2Pill, 16, 800, isEn) + 28) : 0;
  const m2Lines = wrapVisualLines(m2Quote, isEn ? 64 : 68, 2);

  // Moment 3: Unbroken Streak + Illuminated Ember Chain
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
          : `「已点亮 ${annual.coverage.active_days} 个活跃开发天，每一次专注投入都在积累势能。」`);
  const m3Lines = wrapVisualLines(m3Quote, isEn ? 64 : 68, 2);

  // Dynamic cumulative Y layout for all 3 moments (balanced breathing across 1-line & 2-line quotes)
  const m1Y = startY + 22;
  const m1HeroY = m1Y + 74;
  const m1QuoteY = m1HeroY + 52;
  const m1SubY = m1QuoteY + Math.max(0, m1Lines.length - 1) * quoteLH + 38;
  const div1Y = m1SubY + 34;

  const m2Y = div1Y + 34;
  const m2HeroY = m2Y + 72;
  const m2QuoteY = m2HeroY + 52;
  const m2SubY = m2QuoteY + Math.max(0, m2Lines.length - 1) * quoteLH + 38;
  const div2Y = (m2Sub ? m2SubY : m2QuoteY + Math.max(0, m2Lines.length - 1) * quoteLH + 14) + 34;

  const m3Y = div2Y + 34;
  const m3HeroY = m3Y + 72;
  const beadY = m3HeroY + 28;
  const m3QuoteY = (annual.has_data ? beadY + 50 : m3HeroY + 52);
  const m3EndY = m3QuoteY + Math.max(0, m3Lines.length - 1) * quoteLH + 30;

  const filamentH = Math.max(320, m3EndY - startY);
  extraDefs.push(
    `<linearGradient id="fil-${uid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${atm.accent}" stop-opacity="0"/><stop offset="8%" stop-color="${atm.accent}" stop-opacity="0.78"/><stop offset="92%" stop-color="${atm.alt}" stop-opacity="0.78"/><stop offset="100%" stop-color="${atm.alt}" stop-opacity="0"/></linearGradient>`,
  );
  const filament = `<rect x="${railX - 1}" y="${startY}" width="2" height="${filamentH}" rx="1" fill="url(#fil-${uid})" />`;

  const beadCount = Math.min(28, Math.max(1, streakDays || 1));
  const beadGap = 8;
  const beadW = Math.min(22, Math.max(10, Math.floor((contentW - beadGap * Math.max(0, beadCount - 1)) / beadCount)));
  const beadsSvg = annual.has_data
    ? Array.from({ length: beadCount }, (_, i) => {
        const bx = contentX + i * (beadW + beadGap);
        const op = (0.46 + (i / Math.max(1, beadCount - 1)) * 0.54).toFixed(2);
        return `<rect class="gb-anim-pop" style="--i:${i}" x="${bx}" y="${beadY}" width="${beadW}" height="10" rx="5" fill="${i === beadCount - 1 ? atm.accent : atm.alt}" opacity="${op}" />`;
      }).join('')
    : '';

  const drawNode = (ny: number, col: string) =>
    `<circle cx="${railX}" cy="${ny}" r="16" fill="${col}" opacity="0.14" /><circle cx="${railX}" cy="${ny}" r="10.5" fill="${col}" opacity="0.28" /><circle cx="${railX}" cy="${ny}" r="5.2" fill="${col}" stroke="${atm.isDark ? '#0C0815' : '#FAF3F5'}" stroke-width="2" />`;

  // Lower Zone (~38% height): Migrated Verified Honor Medal Cabinet (Adaptive 1-row or 2-row Grid)
  const medalY = Math.max(1076, Math.min(1210, m3EndY + 36));
  const medalH = Math.max(460, footerY - 26 - medalY);
  const medals = annual.milestones.slice(0, 6);

  let medalItemsSvg = '';
  if (medals.length === 0) {
    const emptyTitle = isEn ? 'Your Medal Cabinet Awaits' : '年度荣耀勋章柜已就位';
    const emptyDesc = isEn
      ? 'Keep building in Antigravity — every streak, deep thread, and cache milestone will light up here.'
      : '继续在 Antigravity 中专注编码，每一次连击、深潜与缓存复利都会在这里点亮专属金属勋章。';
    const descLines = wrapVisualLines(emptyDesc, isEn ? 64 : 58, 2);
    const cy = medalY + Math.round(medalH * 0.54);
    medalItemsSvg = [
      `<circle cx="${width / 2}" cy="${cy - 68}" r="40" fill="${atm.soft}" stroke="${atm.accent}" stroke-opacity="0.38" stroke-width="1.4" stroke-dasharray="4 5" />`,
      `<text x="${width / 2}" y="${cy - 68}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="30" font-weight="700" fill="${atm.accent}">✦</text>`,
      `<text x="${width / 2}" y="${cy + 6}" text-anchor="middle" font-family="${SANS_FONT}" font-size="24" font-weight="800" fill="${atm.textPrimary}">${escapeXml(emptyTitle)}</text>`,
      ...descLines.map(
        (ln, i) =>
          `<text x="${width / 2}" y="${cy + 48 + i * 32}" text-anchor="middle" font-family="${SANS_FONT}" font-size="18" font-weight="500" fill="${atm.textSecondary}">${escapeXml(ln)}</text>`,
      ),
    ].join('');
  } else if (medals.length <= 3) {
    // 1–3 medals: Single lush gallery row with large r=46 relief medals
    const mRad = 46;
    const innerLeft = padX + 32;
    const slotW = (innerW - 64) / medals.length;
    const mcy = medalY + Math.round(medalH * 0.44);
    medalItemsSvg = medals
      .map((m, i) => {
        const mcx = innerLeft + slotW * (i + 0.5);
        const mm = renderMicroMedal(m.category, mcx, mcy, mRad, `${uid}-mm${i}`, atm.isDark);
        extraDefs.push(mm.defs);
        const { val, lbl, nextGap } = formatMedalDisplay(m, annual, isEn, hideCost);
        return [
          `<g class="gb-anim-pop" style="--i:${i}">`,
          mm.body,
          `<text x="${mcx.toFixed(1)}" y="${mcy + mRad + 36}" text-anchor="middle" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(val, slotW - 18, 26, 17, 800)}" font-weight="800" fill="${atm.textPrimary}">${escapeXml(val)}</text>`,
          `<text x="${mcx.toFixed(1)}" y="${mcy + mRad + 66}" text-anchor="middle" font-family="${SANS_FONT}" font-size="17" font-weight="600" fill="${atm.textSecondary}">${escapeXml(lbl)}</text>`,
          nextGap
            ? `<text x="${mcx.toFixed(1)}" y="${mcy + mRad + 94}" text-anchor="middle" font-family="${SANS_FONT}" font-size="${fitFontSize(nextGap, slotW - 16, 15.5, 14, 500)}" font-weight="500" fill="${atm.textMuted}">${escapeXml(truncateVisual(nextGap, isEn ? 36 : 26))}</text>`
            : '',
          `</g>`,
        ].join('');
      })
      .join('');
  } else {
    // 4–6 medals: Balanced 2-row showcase grid (2x2 for 4, 3x2 for 5-6) with r=40 relief medals
    const cols = medals.length === 4 ? 2 : 3;
    const rows = 2;
    const gridTop = medalY + 78;
    const gridAvailH = medalH - 96;
    const rowH = gridAvailH / rows;
    const mRad = rowH >= 230 ? 40 : 35;
    const innerLeft = padX + 28;
    const slotW = (innerW - 56) / cols;

    medalItemsSvg = medals
      .map((m, i) => {
        const row = Math.floor(i / cols);
        const col = i % cols;
        const rowItemCount = row === 1 ? medals.length - cols : cols;
        const rowOffset = row === 1 && rowItemCount < cols ? ((cols - rowItemCount) * slotW) / 2 : 0;
        const mcx = innerLeft + rowOffset + slotW * (col + 0.5);
        const rowTop = gridTop + row * rowH;
        const mcy = rowTop + mRad + 16;
        const mm = renderMicroMedal(m.category, mcx, mcy, mRad, `${uid}-mm${i}`, atm.isDark);
        extraDefs.push(mm.defs);
        const { val, lbl, nextGap } = formatMedalDisplay(m, annual, isEn, hideCost);
        const showGap = Boolean(nextGap) && rowH >= 215;
        return [
          `<g class="gb-anim-pop" style="--i:${i}">`,
          mm.body,
          `<text x="${mcx.toFixed(1)}" y="${mcy + mRad + 30}" text-anchor="middle" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(val, slotW - 18, 24, 16, 800)}" font-weight="800" fill="${atm.textPrimary}">${escapeXml(val)}</text>`,
          `<text x="${mcx.toFixed(1)}" y="${mcy + mRad + 58}" text-anchor="middle" font-family="${SANS_FONT}" font-size="16.5" font-weight="600" fill="${atm.textSecondary}">${escapeXml(lbl)}</text>`,
          showGap && nextGap
            ? `<text x="${mcx.toFixed(1)}" y="${mcy + mRad + 84}" text-anchor="middle" font-family="${SANS_FONT}" font-size="${fitFontSize(nextGap, slotW - 14, 15, 13.5, 500)}" font-weight="500" fill="${atm.textMuted}">${escapeXml(truncateVisual(nextGap, isEn ? 34 : 24))}</text>`
            : '',
          `</g>`,
        ].join('');
      })
      .join('');
  }

  const unlockedBadge = medals.length === 0
    ? (isEn ? 'LOCAL HONORS' : '本地里程碑')
    : medals.length === 1
      ? (isEn ? '1 MEDAL' : '点亮 1 枚')
      : (isEn ? `${medals.length} Unlocked` : `点亮 ${medals.length} 枚`);

  const medalCabinet = [
    renderGlassRect(padX, medalY, innerW, medalH, 30, atm, uid, { alt: atm.isDark, strong: true }),
    `<text x="${padX + 32}" y="${medalY + 46}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="18" font-weight="700" letter-spacing="${isEn ? '1.6' : '0.8'}" fill="${atm.accent}">${isEn ? 'VERIFIED MILESTONES' : '年度荣耀勋章柜'}</text>`,
    `<text x="${padX + innerW - 32}" y="${medalY + 46}" text-anchor="end" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="17.5" font-weight="700" fill="${atm.textSecondary}">${escapeXml(unlockedBadge)}</text>`,
    `<line x1="${padX + 32}" y1="${medalY + 66}" x2="${padX + innerW - 32}" y2="${medalY + 66}" stroke="${atm.border}" stroke-width="1" />`,
    medalItemsSvg,
  ].join('');

  return [
    header,
    filament,
    `<text x="${padX + innerW}" y="${m1Y + 126}" text-anchor="end" font-family="${SERIF_FONT}" font-size="210" font-weight="700" fill="${atm.accent}" opacity="${atm.isDark ? '0.11' : '0.09'}">“</text>`,

    // Moment 1
    `<g class="gb-anim-rise">`,
    drawNode(m1Y + 6, atm.accent),
    `<text x="${contentX}" y="${m1Y + 12}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="17.5" font-weight="700" letter-spacing="${isEn ? '1.8' : '1.0'}" fill="${atm.accent}">${escapeXml(m1Tag)}</text>`,
    `<text x="${contentX}" y="${m1HeroY}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(m1Hero, contentW, 54, 34, 900)}" font-weight="900" letter-spacing="-1.4" fill="${atm.textPrimary}">${escapeXml(m1Hero)}</text>`,
    ...m1Lines.map(
      (ln, i) =>
        `<text x="${contentX}" y="${m1QuoteY + i * quoteLH}" font-family="${SERIF_FONT}" font-size="${quoteFs}" font-weight="500" fill="${quoteColor}">${escapeXml(ln)}</text>`,
    ),
    `<text x="${contentX}" y="${m1SubY}" font-family="${MONO_FONT}" font-size="16" font-weight="600" fill="${atm.textMuted}">${escapeXml(m1Sub)}</text>`,
    `</g>`,

    `<line x1="${contentX}" y1="${div1Y}" x2="${padX + innerW}" y2="${div1Y}" stroke="${atm.border}" stroke-width="1" />`,

    // Moment 2
    `<g class="gb-anim-rise">`,
    drawNode(m2Y + 6, atm.alt),
    `<text x="${contentX}" y="${m2Y + 12}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="17.5" font-weight="700" letter-spacing="${isEn ? '1.8' : '1.0'}" fill="${atm.alt}">${escapeXml(m2Tag)}</text>`,
    m2Pill
      ? `<rect x="${padX + innerW - m2PillW}" y="${m2Y - 10}" width="${m2PillW}" height="32" rx="16" fill="${atm.soft}" /><text x="${(padX + innerW - m2PillW / 2).toFixed(1)}" y="${m2Y + 6}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="16" font-weight="800" fill="${atm.accent}">${escapeXml(m2Pill)}</text>`
      : '',
    `<text x="${contentX}" y="${m2HeroY}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(m2Hero, contentW, 52, 32, 900)}" font-weight="900" letter-spacing="-1.4" fill="${atm.textPrimary}">${escapeXml(m2Hero)}</text>`,
    ...m2Lines.map(
      (ln, i) =>
        `<text x="${contentX}" y="${m2QuoteY + i * quoteLH}" font-family="${SERIF_FONT}" font-size="${quoteFs}" font-weight="500" fill="${quoteColor}">${escapeXml(ln)}</text>`,
    ),
    m2Sub
      ? `<text x="${contentX}" y="${m2SubY}" font-family="${MONO_FONT}" font-size="16" font-weight="600" fill="${atm.textMuted}">${escapeXml(m2Sub)}</text>`
      : '',
    `</g>`,

    `<line x1="${contentX}" y1="${div2Y}" x2="${padX + innerW}" y2="${div2Y}" stroke="${atm.border}" stroke-width="1" />`,

    // Moment 3
    `<g class="gb-anim-rise">`,
    drawNode(m3Y + 6, atm.accent),
    `<text x="${contentX}" y="${m3Y + 12}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="17.5" font-weight="700" letter-spacing="${isEn ? '1.8' : '1.0'}" fill="${atm.accent}">${escapeXml(m3Tag)}</text>`,
    m3Range
      ? `<text x="${padX + innerW}" y="${m3Y + 12}" text-anchor="end" font-family="${SANS_FONT}" font-size="17.5" font-weight="600" fill="${atm.textMuted}">${escapeXml(m3Range)}</text>`
      : '',
    `<text x="${contentX}" y="${m3HeroY}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(m3Hero, contentW, 52, 32, 900)}" font-weight="900" letter-spacing="-1.4" fill="${atm.textPrimary}">${escapeXml(m3Hero)}</text>`,
    beadsSvg,
    ...m3Lines.map(
      (ln, i) =>
        `<text x="${contentX}" y="${m3QuoteY + i * quoteLH}" font-family="${SERIF_FONT}" font-size="${quoteFs}" font-weight="500" fill="${quoteColor}">${escapeXml(ln)}</text>`,
    ),
    `</g>`,

    // Migrated Honor Medal Cabinet
    medalCabinet,
  ].join('');
}
