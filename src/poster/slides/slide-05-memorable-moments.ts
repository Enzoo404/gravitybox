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
  fitAndTruncate,
  fitFontSize,
  formatCompactTokens,
  sanitizePosterPublicModelLabel,
  truncateVisual,
  wrapVisualLines,
} from '../text-layout.js';
import { renderGlassRect, renderMicroMedal } from '../primitives.js';
import { flex, layoutFlexColumn, type FlexColumnResult } from '../layout.js';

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
  const formattedRaw = m.category === 'session_depth' && /^\d+$/.test(m.badge_value.trim())
    ? Number(m.badge_value.trim()).toLocaleString('en-US')
    : m.badge_value;
  const zhVal = m.category === 'streak' || m.category === 'active_days'
    ? formattedRaw.replace(/d$/i, ' 天')
    : m.category === 'session_depth'
      ? `${formattedRaw} 步`
      : formattedRaw;
  const val = isEn ? formattedRaw : zhVal;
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
  const { padX, innerW, isEn, hideCost, atm, uid, extraDefs } = ctx;
  const slide = annual.slides.find(s => s.id === 'memorable_moments');
  const sData = (slide?.data ?? {}) as Record<string, unknown>;

  const eyebrowY = 136;
  const eyebrow = isEn ? 'MEMORABLE MOMENTS & HONORS' : '高光记忆与荣耀勋章';
  const title = isEn ? 'Timestamps & Milestones' : '铭记的时间坐标与勋章';
  const sub = annual.has_data
    ? (isEn ? 'Three real timestamps and the verified milestones they forged' : '三帧真实日志坐标，与它们共同铸就的年度勋章')
    : (isEn ? 'Key timestamps and milestones from your local ledger appear here' : '有活跃编码记录后将自动收录高光时刻与年度勋章');
  const eyebrowRight = annual.has_data && annual.coverage.covered_days > 0
    ? (isEn ? `${annual.coverage.covered_days}D CHRONICLE` : `跨越 ${annual.coverage.covered_days} 天日志`)
    : '';

  const header = [
    `<g class="gb-anim-rise">`,
    `<text x="${padX}" y="${eyebrowY}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="20" font-weight="700" letter-spacing="${isEn ? '2.0' : '1.0'}" fill="${atm.accent}">${escapeXml(eyebrow)}</text>`,
    eyebrowRight
      ? `<text x="${padX + innerW}" y="${eyebrowY}" text-anchor="end" font-family="${isEn ? MONO_FONT : SANS_FONT}" style="${NUM_STYLE}" font-size="17.5" font-weight="600" fill="${atm.textMuted}">${escapeXml(eyebrowRight)}</text>`
      : '',
    `<text x="${padX}" y="${eyebrowY + 70}" font-family="${SANS_FONT}" font-size="${fitFontSize(title, innerW, 60, 38, 900)}" font-weight="900" letter-spacing="${isEn ? '-1.2' : '-0.9'}" fill="${atm.textPrimary}">${escapeXml(title)}</text>`,
    `<text x="${padX}" y="${eyebrowY + 126}" font-family="${SANS_FONT}" font-size="${fitFontSize(sub, innerW, 29, 18, 600)}" font-weight="600" fill="${atm.textSecondary}">${escapeXml(sub)}</text>`,
    `</g>`,
  ].join('');

  const railX = padX + 14;
  const contentX = padX + 54;
  const contentW = innerW - 54;
  const quoteColor = atm.isDark ? atm.textSecondary : '#334155';
  const quoteFs = 25;
  const quoteLH = QUOTE_LH;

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
  let m1Right = '';
  let m1Hero: string;
  let m1Quote: string;
  let m1Sub: string;

  if (!annual.has_data) {
    m1Tag = isEn ? '01 · FIRST MEMORY' : '01 · 序幕时刻';
    m1Hero = '—';
    m1Quote = isEn ? '“Waiting for your first recorded session in this period.”' : '「等待你的第一场编码对话点亮时间轴。」';
    m1Sub = isEn ? 'Local ledger · zero upload' : '纯本地账本核算 · 零上传';
  } else if (nm) {
    const mName = sanitizePosterPublicModelLabel(nm.model, 'AI');
    const dateHuman = formatHumanDate(nm.date, annual.locale, includeYear);
    m1Tag = isEn ? '01 · MIDNIGHT MEMORY' : '01 · 深夜守夜';
    m1Right = dateHuman;
    m1Hero = isEn ? `${nm.time} Late Night` : `凌晨 ${nm.time}`;
    m1Quote = isEn
      ? `“At ${nm.time}, with the world asleep, you were still debugging side-by-side with ${mName}.”`
      : `「万籁俱寂的凌晨 ${nm.time}，你仍和 ${mName} 并肩调试。」`;
    m1Sub = isEn ? `Latest night session · ${mName}` : `最晚的一次并肩调试 · ${mName}`;
  } else if (eb) {
    const mName = sanitizePosterPublicModelLabel(eb.model, 'AI');
    const dateHuman = formatHumanDate(eb.date, annual.locale, includeYear);
    m1Tag = isEn ? '01 · FIRST LIGHT' : '01 · 晨光开篇';
    m1Right = dateHuman;
    m1Hero = isEn ? `${eb.time} First Light` : `清晨 ${eb.time}`;
    m1Quote = isEn
      ? `“At ${eb.time}, before the day began, you opened your earliest build with ${mName}.”`
      : `「清晨 ${eb.time}，天色微明，你用 ${mName} 敲下这一天最早的代码。」`;
    m1Sub = isEn ? `Earliest kickoff · ${mName}` : `最早的一次晨光编码 · ${mName}`;
  } else {
    m1Tag = isEn ? '01 · BALANCED CRAFT' : '01 · 稳健作息典范';
    m1Right = peakWindow;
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
    const pdModel = sanitizePosterPublicModelLabel(pd.top_model_display_name || pd.top_model || annual.model_bond?.top_model_display_name || 'AI', 'AI');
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


  // ---- Content-first vertical budget (see layout.ts) -------------------------------------
  // Every block reports its natural height + how much it may grow; spare page height is shared
  // proportionally (never dumped into one card), so neither the timeline nor the cabinet can hollow out.
  const plan = planSlide05Layout(annual, ctx, {
    m1Lines: m1Lines.length,
    m2Lines: m2Lines.length,
    m2HasSub: Boolean(m2Sub),
    m3Lines: m3Lines.length,
  });
  const { stack, cabinet } = plan;
  const f = stack.fill;

  const momentLayout = (y0: number, lines: number, hasSub: boolean) => {
    const tagY = y0 + 22;
    const heroY = tagY + flex(62, 14, f);
    const quoteY = heroY + flex(52, 10, f);
    const subY = quoteY + Math.max(0, lines - 1) * quoteLH + flex(38, 8, f);
    return { tagY, heroY, quoteY, subY, hasSub };
  };
  const L1 = momentLayout(stack.y[0]!, m1Lines.length, true);
  const L2 = momentLayout(stack.y[1]!, m2Lines.length, Boolean(m2Sub));
  const m3TagY = stack.y[2]! + 22;
  const m3HeroY = m3TagY + flex(62, 14, f);
  const beadY = m3HeroY + flex(28, 6, f);
  const m3QuoteY = annual.has_data ? beadY + flex(50, 10, f) : m3HeroY + flex(52, 10, f);
  const m3Bottom = stack.y[2]! + stack.h[2]!;
  const div1Y = Math.round(stack.y[0]! + stack.h[0]! + stack.gaps[0]! / 2) + 0.5;
  const div2Y = Math.round(stack.y[1]! + stack.h[1]! + stack.gaps[1]! / 2) + 0.5;

  const filTop = stack.y[0]! + 4;
  const filamentH = Math.max(320, m3Bottom - filTop);
  extraDefs.push(
    `<linearGradient id="fil-${uid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${atm.accent}" stop-opacity="0"/><stop offset="8%" stop-color="${atm.accent}" stop-opacity="0.78"/><stop offset="92%" stop-color="${atm.alt}" stop-opacity="0.78"/><stop offset="100%" stop-color="${atm.alt}" stop-opacity="0"/></linearGradient>`,
  );
  const filament = `<rect x="${railX - 1}" y="${filTop.toFixed(1)}" width="2" height="${filamentH.toFixed(1)}" rx="1" fill="url(#fil-${uid})" />`;

  const beadCount = Math.min(28, Math.max(1, streakDays || 1));
  const beadGap = 8;
  const beadW = Math.min(22, Math.max(10, Math.floor((contentW - beadGap * Math.max(0, beadCount - 1)) / beadCount)));
  const beadsSvg = annual.has_data
    ? Array.from({ length: beadCount }, (_, i) => {
        const bx = contentX + i * (beadW + beadGap);
        const op = (0.46 + (i / Math.max(1, beadCount - 1)) * 0.54).toFixed(2);
        return `<rect class="gb-anim-pop" style="--i:${i}" x="${bx}" y="${beadY.toFixed(1)}" width="${beadW}" height="10" rx="5" fill="${i === beadCount - 1 ? atm.accent : atm.alt}" opacity="${op}" />`;
      }).join('')
    : '';

  const drawNode = (ny: number, col: string) =>
    `<circle cx="${railX}" cy="${ny.toFixed(1)}" r="16" fill="${col}" opacity="0.14" /><circle cx="${railX}" cy="${ny.toFixed(1)}" r="10.5" fill="${col}" opacity="0.28" /><circle cx="${railX}" cy="${ny.toFixed(1)}" r="5.2" fill="${col}" stroke="${atm.isDark ? '#0C0815' : atm.bgMid}" stroke-width="2" />`;

  // ---- Honor medal cabinet (card hugs its content) ---------------------------------------
  const medalY = stack.y[3]!;
  const medalH = stack.h[3]!;
  const medals = annual.milestones.slice(0, 6);
  const contentTop = medalY + CAB_HEAD;

  let medalItemsSvg = '';
  if (cabinet.kind === 'list') {
    // 1–3 medals: Fitness-style award rows (medal · value + label · next tier); ≤2 adds an invitation row
    const rowH = flex(LIST_ROW_H, LIST_ROW_CAP, f);
    const rTop = contentTop + flex(LIST_PAD_TOP, LIST_PAD_TOP_CAP, f);
    const mRad = flex(34, 8, f);
    const medalCx = padX + 36 + 42;
    const textX = padX + 36 + 84 + 30;
    const textW = innerW - (textX - padX) - 32;
    const rowsSvg: string[] = [];
    medals.forEach((m, i) => {
      const mid = rTop + rowH * (i + 0.5);
      const mm = renderMicroMedal(m.category, medalCx, mid, mRad, `${uid}-mm${i}`, atm.isDark);
      extraDefs.push(mm.defs);
      const { val, lbl, nextGap } = formatMedalDisplay(m, annual, isEn, hideCost);
      const line2 = nextGap ?? (isEn ? 'Verified on your local ledger' : '本地账本核验 · 零上传');
      const valFs = fitFontSize(val, textW * 0.55, 34, 22, 800);
      // Right-aligned tier pill balances the row horizontally (next tier target, or top tier).
      // hideCost: never surface the dollar tier for cache savings.
      const rawNext = typeof m.next_badge_value === 'string' && m.next_badge_value.trim() ? m.next_badge_value.trim() : null;
      const nextTier = hideCost && m.category === 'cache_saved'
        ? null
        : rawNext && !isEn
          ? (m.category === 'streak' || m.category === 'active_days'
              ? rawNext.replace(/d$/i, ' 天')
              : m.category === 'session_depth' && /^\d+$/.test(rawNext) ? `${rawNext} 步` : rawNext)
          : rawNext;
      const tierTxt = hideCost && m.category === 'cache_saved'
        ? null
        : nextTier
          ? (isEn ? `NEXT ${nextTier}` : `下一档 ${nextTier}`)
          : (isEn ? 'TOP TIER' : '最高荣誉档');
      const tierW = tierTxt ? Math.ceil(estimateTextWidthPx(tierTxt, 15, 800, isEn) + 28) : 0;
      const tierX = padX + innerW - 32 - tierW;
      const tierSvg = tierTxt
        ? `<rect x="${tierX}" y="${(mid - 16).toFixed(1)}" width="${tierW}" height="32" rx="16" fill="${atm.soft}" /><text x="${(tierX + tierW / 2).toFixed(1)}" y="${mid.toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${isEn ? MONO_FONT : SANS_FONT}" style="${NUM_STYLE}" font-size="15" font-weight="800" letter-spacing="${isEn ? '1.2' : '0.4'}" fill="${atm.accent}">${escapeXml(tierTxt)}</text>`
        : '';
      rowsSvg.push(
        [
          `<g class="gb-anim-pop" style="--i:${i}">`,
          mm.body,
          `<text x="${textX}" y="${(mid - 4).toFixed(1)}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${valFs}" font-weight="800" letter-spacing="-0.6" fill="${atm.textPrimary}">${escapeXml(val)}<tspan dx="14" font-size="19" font-weight="700" letter-spacing="0" fill="${atm.textSecondary}">${escapeXml(lbl)}</tspan></text>`,
          `<text x="${textX}" y="${(mid + 30).toFixed(1)}" font-family="${SANS_FONT}" font-size="${fitFontSize(line2, textW - tierW - 16, 17, 14.5, 500)}" font-weight="500" fill="${atm.textMuted}">${escapeXml(line2)}</text>`,
          tierSvg,
          `</g>`,
        ].join(''),
      );
      if (i < cabinet.rows - 1) {
        const ly = Math.round(rTop + rowH * (i + 1)) + 0.5;
        rowsSvg.push(`<line x1="${textX}" y1="${ly.toFixed(1)}" x2="${padX + innerW - 32}" y2="${ly.toFixed(1)}" stroke="${atm.border}" stroke-width="1" />`);
      }
    });
    if (cabinet.invite) {
      const i = medals.length;
      const mid = rTop + rowH * (i + 0.5);
      const t1 = isEn ? 'More medals are within reach' : '继续编码，点亮更多勋章';
      const t2 = isEn ? 'Streaks, deep threads and cache wins all land here' : '连击、深潜与缓存复利都会在这里留下印记';
      rowsSvg.push(
        `<circle cx="${medalCx}" cy="${mid.toFixed(1)}" r="${mRad.toFixed(1)}" fill="${atm.soft}" stroke="${atm.accent}" stroke-opacity="0.38" stroke-width="1.4" stroke-dasharray="4 5" />`,
        `<text x="${medalCx}" y="${mid.toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="24" font-weight="700" fill="${atm.accent}">✦</text>`,
        `<text x="${textX}" y="${(mid - 4).toFixed(1)}" font-family="${SANS_FONT}" font-size="${fitFontSize(t1, textW, 24, 18, 800)}" font-weight="800" fill="${atm.textPrimary}">${escapeXml(t1)}</text>`,
        `<text x="${textX}" y="${(mid + 30).toFixed(1)}" font-family="${SANS_FONT}" font-size="${fitFontSize(t2, textW, 17, 14.5, 500)}" font-weight="500" fill="${atm.textMuted}">${escapeXml(t2)}</text>`,
      );
    }
    medalItemsSvg = rowsSvg.join('');
  } else {
    // 4–6 medals: 2-row showcase grid (2×2 for 4, 3×2 for 5–6); medal size scales with spare height.
    // 0 medals: the same grid shows all six categories as dimmed, locked slots (no hollow empty card).
    const locked = cabinet.kind === 'locked';
    const slots = locked ? LOCKED_SLOTS.length : medals.length;
    const cols = slots === 4 ? 2 : 3;
    const mRad = flex(GRID_R, GRID_R_CAP, f);
    const rowGap = flex(GRID_ROW_GAP, GRID_ROW_GAP_CAP, f);
    const gridTop = contentTop + flex(GRID_PAD_TOP, GRID_PAD_CAP, f);
    const rowH = gridRowContent(mRad, cabinet.anyGap);
    const innerLeft = padX + 28;
    const slotW = (innerW - 56) / cols;

    const lockedLabel = (c: AnnualMilestone['category']): string => {
      const map: Record<AnnualMilestone['category'], [string, string]> = {
        tokens: ['算力吞吐', 'Compute'],
        streak: ['最长连击', 'Streak'],
        cache_saved: hideCost ? ['缓存命中', 'Cache Hit'] : ['缓存省下', 'Saved'],
        active_days: ['活跃开发', 'Active'],
        session_depth: ['单场深潜', 'Marathon'],
        ssh: ['多端远征', 'Multi-Host'],
      };
      return isEn ? map[c][1] : map[c][0];
    };
    medalItemsSvg = Array.from({ length: slots }, (_, i) => i)
      .map(i => {
        const row = Math.floor(i / cols);
        const col = i % cols;
        const rowItemCount = row === 1 ? slots - cols : cols;
        const rowOffset = row === 1 && rowItemCount < cols ? ((cols - rowItemCount) * slotW) / 2 : 0;
        const mcx = innerLeft + rowOffset + slotW * (col + 0.5);
        const rowTop = gridTop + row * (rowH + rowGap);
        const mcy = rowTop + mRad + 6;
        if (locked) {
          const cat = LOCKED_SLOTS[i]!;
          const mm = renderMicroMedal(cat, mcx, mcy, mRad, `${uid}-mm${i}`, atm.isDark);
          extraDefs.push(mm.defs);
          return [
            `<g class="gb-anim-pop" style="--i:${i}">`,
            `<g opacity="0.30">${mm.body}</g>`,
            `<text x="${mcx.toFixed(1)}" y="${(mcy + mRad + 36).toFixed(1)}" text-anchor="middle" font-family="${SANS_FONT}" font-size="21" font-weight="800" fill="${atm.textMuted}">${isEn ? 'Locked' : '待解锁'}</text>`,
            `<text x="${mcx.toFixed(1)}" y="${(mcy + mRad + 64).toFixed(1)}" text-anchor="middle" font-family="${SANS_FONT}" font-size="17" font-weight="600" fill="${atm.textMuted}">${escapeXml(lockedLabel(cat))}</text>`,
            `</g>`,
          ].join('');
        }
        const m = medals[i]!;
        const mm = renderMicroMedal(m.category, mcx, mcy, mRad, `${uid}-mm${i}`, atm.isDark);
        extraDefs.push(mm.defs);
        const { val, lbl, nextGap } = formatMedalDisplay(m, annual, isEn, hideCost);
        return [
          `<g class="gb-anim-pop" style="--i:${i}">`,
          mm.body,
          `<text x="${mcx.toFixed(1)}" y="${(mcy + mRad + 36).toFixed(1)}" text-anchor="middle" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(val, slotW - 18, 26, 16, 800)}" font-weight="800" fill="${atm.textPrimary}">${escapeXml(val)}</text>`,
          `<text x="${mcx.toFixed(1)}" y="${(mcy + mRad + 64).toFixed(1)}" text-anchor="middle" font-family="${SANS_FONT}" font-size="17" font-weight="600" fill="${atm.textSecondary}">${escapeXml(lbl)}</text>`,
          nextGap
            ? `<text x="${mcx.toFixed(1)}" y="${(mcy + mRad + 90).toFixed(1)}" text-anchor="middle" font-family="${SANS_FONT}" font-size="${fitFontSize(nextGap, slotW - 14, 15, 13.5, 500)}" font-weight="500" fill="${atm.textMuted}">${escapeXml(truncateVisual(nextGap, isEn ? 34 : 24))}</text>`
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
    `<text x="${padX + 32}" y="${(medalY + 46).toFixed(1)}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="18" font-weight="700" letter-spacing="${isEn ? '1.6' : '0.8'}" fill="${atm.accent}">${isEn ? 'VERIFIED MILESTONES' : '年度荣耀勋章柜'}</text>`,
    `<text x="${padX + innerW - 32}" y="${(medalY + 46).toFixed(1)}" text-anchor="end" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="17.5" font-weight="700" fill="${atm.textSecondary}">${escapeXml(unlockedBadge)}</text>`,
    `<line x1="${padX + 32}" y1="${Math.round(medalY + 66) + 0.5}" x2="${padX + innerW - 32}" y2="${Math.round(medalY + 66) + 0.5}" stroke="${atm.border}" stroke-width="1" />`,
    medalItemsSvg,
  ].join('');

  const quoteLine = (lines: string[], y: number) =>
    lines.map(
      (ln, i) =>
        `<text x="${contentX}" y="${(y + i * quoteLH).toFixed(1)}" font-family="${SERIF_FONT}" font-size="${quoteFs}" font-weight="500" fill="${quoteColor}">${escapeXml(ln)}</text>`,
    );

  return [
    header,
    filament,

    // Moment 1
    `<g class="gb-anim-rise">`,
    drawNode(L1.tagY - 6, atm.accent),
    `<text x="${contentX}" y="${L1.tagY.toFixed(1)}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="17.5" font-weight="700" letter-spacing="${isEn ? '1.8' : '1.0'}" fill="${atm.accent}">${escapeXml(m1Tag)}</text>`,
    m1Right
      ? `<text x="${padX + innerW}" y="${L1.tagY.toFixed(1)}" text-anchor="end" font-family="${SANS_FONT}" font-size="17.5" font-weight="600" fill="${atm.textMuted}">${escapeXml(m1Right)}</text>`
      : '',
    `<text x="${contentX}" y="${L1.heroY.toFixed(1)}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(m1Hero, contentW, 54, 34, 900)}" font-weight="900" letter-spacing="-1.4" fill="${atm.textPrimary}">${escapeXml(m1Hero)}</text>`,
    ...quoteLine(m1Lines, L1.quoteY),
    `<text x="${contentX}" y="${L1.subY.toFixed(1)}" font-family="${MONO_FONT}" font-size="${fitAndTruncate(m1Sub, contentW, 16, 13.5, 600, true).fs}" font-weight="600" fill="${atm.textMuted}">${escapeXml(fitAndTruncate(m1Sub, contentW, 16, 13.5, 600, true).text)}</text>`,
    `</g>`,

    `<line x1="${contentX}" y1="${div1Y.toFixed(1)}" x2="${padX + innerW}" y2="${div1Y.toFixed(1)}" stroke="${atm.border}" stroke-width="1" />`,

    // Moment 2
    `<g class="gb-anim-rise">`,
    drawNode(L2.tagY - 6, atm.alt),
    `<text x="${contentX}" y="${L2.tagY.toFixed(1)}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="17.5" font-weight="700" letter-spacing="${isEn ? '1.8' : '1.0'}" fill="${atm.alt}">${escapeXml(m2Tag)}</text>`,
    m2Pill
      ? `<rect x="${padX + innerW - m2PillW}" y="${(L2.tagY - 22).toFixed(1)}" width="${m2PillW}" height="32" rx="16" fill="${atm.soft}" /><text x="${(padX + innerW - m2PillW / 2).toFixed(1)}" y="${(L2.tagY - 6).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="16" font-weight="800" fill="${atm.accent}">${escapeXml(m2Pill)}</text>`
      : '',
    `<text x="${contentX}" y="${L2.heroY.toFixed(1)}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(m2Hero, contentW, 52, 32, 900)}" font-weight="900" letter-spacing="-1.4" fill="${atm.textPrimary}">${escapeXml(m2Hero)}</text>`,
    ...quoteLine(m2Lines, L2.quoteY),
    m2Sub
      ? `<text x="${contentX}" y="${L2.subY.toFixed(1)}" font-family="${MONO_FONT}" font-size="${fitAndTruncate(m2Sub, contentW, 16, 13.5, 600, true).fs}" font-weight="600" fill="${atm.textMuted}">${escapeXml(fitAndTruncate(m2Sub, contentW, 16, 13.5, 600, true).text)}</text>`
      : '',
    `</g>`,

    `<line x1="${contentX}" y1="${div2Y.toFixed(1)}" x2="${padX + innerW}" y2="${div2Y.toFixed(1)}" stroke="${atm.border}" stroke-width="1" />`,

    // Moment 3
    `<g class="gb-anim-rise">`,
    drawNode(m3TagY - 6, atm.accent),
    `<text x="${contentX}" y="${m3TagY.toFixed(1)}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="17.5" font-weight="700" letter-spacing="${isEn ? '1.8' : '1.0'}" fill="${atm.accent}">${escapeXml(m3Tag)}</text>`,
    m3Range
      ? `<text x="${padX + innerW}" y="${m3TagY.toFixed(1)}" text-anchor="end" font-family="${SANS_FONT}" font-size="17.5" font-weight="600" fill="${atm.textMuted}">${escapeXml(m3Range)}</text>`
      : '',
    `<text x="${contentX}" y="${m3HeroY.toFixed(1)}" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fitFontSize(m3Hero, contentW, 52, 32, 900)}" font-weight="900" letter-spacing="-1.4" fill="${atm.textPrimary}">${escapeXml(m3Hero)}</text>`,
    beadsSvg,
    ...quoteLine(m3Lines, m3QuoteY),
    `</g>`,

    // Honor Medal Cabinet
    medalCabinet,
  ].join('');
}

// ---- Ch.05 layout plan (pure; unit-tested for residual/overflow) -----------------------------
const CAB_HEAD = 78;
const GRID_R = 38;
const GRID_R_CAP = 16;
const GRID_ROW_GAP = 14;
const GRID_ROW_GAP_CAP = 48;
const GRID_PAD_TOP = 18;
const GRID_PAD_BOTTOM = 22;
const GRID_PAD_CAP = 26;
const LIST_ROW_H = 112;
const LIST_ROW_CAP = 62;
const LIST_PAD_TOP = 10;
const LIST_PAD_TOP_CAP = 14;
const LIST_PAD_BOTTOM = 14;
const LIST_PAD_BOTTOM_CAP = 14;
const LOCKED_SLOTS: AnnualMilestone['category'][] = ['tokens', 'streak', 'cache_saved', 'active_days', 'session_depth', 'ssh'];
const QUOTE_LH = 36;

function gridRowContent(r: number, anyGap: boolean): number {
  return 2 * r + 6 + 64 + (anyGap ? 26 : 0) + 10;
}

export interface Slide05CabinetPlan {
  kind: 'locked' | 'list' | 'grid';
  rows: number;
  invite: boolean;
  anyGap: boolean;
  h: number;
  cap: number;
}

export interface Slide05LayoutPlan {
  stack: FlexColumnResult;
  cabinet: Slide05CabinetPlan;
}

function planCabinet(annual: AnnualReport, isEn: boolean, hideCost: boolean): Slide05CabinetPlan {
  const medals = annual.milestones.slice(0, 6);
  if (medals.length === 0) {
    return {
      kind: 'locked',
      rows: 2,
      invite: false,
      anyGap: false,
      h: CAB_HEAD + GRID_PAD_TOP + 2 * gridRowContent(GRID_R, false) + GRID_ROW_GAP + GRID_PAD_BOTTOM,
      cap: GRID_PAD_CAP * 2 + 4 * GRID_R_CAP + GRID_ROW_GAP_CAP,
    };
  }
  if (medals.length <= 3) {
    const invite = medals.length <= 2;
    const rows = medals.length + (invite ? 1 : 0);
    return {
      kind: 'list',
      rows,
      invite,
      anyGap: true,
      h: CAB_HEAD + LIST_PAD_TOP + rows * LIST_ROW_H + LIST_PAD_BOTTOM,
      cap: LIST_PAD_TOP_CAP + rows * LIST_ROW_CAP + LIST_PAD_BOTTOM_CAP,
    };
  }
  const anyGap = medals.some(m => Boolean(formatMedalDisplay(m, annual, isEn, hideCost).nextGap));
  return {
    kind: 'grid',
    rows: 2,
    invite: false,
    anyGap,
    h: CAB_HEAD + GRID_PAD_TOP + 2 * gridRowContent(GRID_R, anyGap) + GRID_ROW_GAP + GRID_PAD_BOTTOM,
    cap: GRID_PAD_CAP * 2 + 4 * GRID_R_CAP + GRID_ROW_GAP_CAP,
  };
}

export function planSlide05Layout(
  annual: AnnualReport,
  ctx: Pick<AnnualSlideRenderContext, 'footerY' | 'isEn' | 'hideCost'>,
  lines: { m1Lines: number; m2Lines: number; m2HasSub: boolean; m3Lines: number },
): Slide05LayoutPlan {
  const extra = (n: number) => Math.max(0, n - 1) * QUOTE_LH;
  const m1 = 22 + 62 + 52 + 38 + 8 + extra(lines.m1Lines);
  const m2 = lines.m2HasSub ? 22 + 62 + 52 + 38 + 8 + extra(lines.m2Lines) : 22 + 62 + 52 + 12 + extra(lines.m2Lines);
  const m3 = annual.has_data ? 22 + 62 + 28 + 50 + 12 + extra(lines.m3Lines) : 22 + 62 + 52 + 12 + extra(lines.m3Lines);
  const cabinet = planCabinet(annual, ctx.isEn, ctx.hideCost);
  const stack = layoutFlexColumn(
    300,
    ctx.footerY - 26,
    [
      { h: m1, cap: 32 },
      { h: m2, cap: lines.m2HasSub ? 32 : 24 },
      { h: m3, cap: annual.has_data ? 30 : 24 },
      { h: cabinet.h, cap: cabinet.cap },
    ],
    [
      { base: 50, cap: 24 },
      { base: 50, cap: 24 },
      { base: 44, cap: 20 },
    ],
  );
  return { stack, cabinet };
}
