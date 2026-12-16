import type { AnnualSlideId } from '../annual-report.js';
import { groupDailyActivityToWeeks, renderAdaptiveHeatmap } from './primitives.js';
import { ARCHETYPE_THEMES } from './tokens.js';
import {
  escapeXml,
  formatCompactTokens as compactTokens,
  formatShortDateLabel,
  formatShortMonthLabel,
  sanitizePosterPublicModelLabel as modelLabel,
  wrapEditorialLines,
} from './text-layout.js';
import {
  cos,
  fix,
  renderOrbitMonthlyContours,
  renderOrbitPlanet,
  renderOrbitSeal,
  repeatSvg,
  sin,
  tau,
  type OrbitCanvas,
} from './orbit-geometry.js';

export function renderOrbitChronicleChapter(c: OrbitCanvas): string {
  const { annual, ctx, en, light, period, days, totals, arch, primary, highlight, secondary, ink, foreground, accent } = c;
  const { localize, text, dateCaption, fmt, leader, linear, nodeDot, rhythm, safeCacheHitPct, dot, haloFill, path, formatPct, profileReason } = c;
  let artwork = '';
  const section = (y: number, label: string) => text(72, y, label, 39, 550, accent, 'start');

  const gold = light ? '#9b4216' : '#ffbf7a';
  const mint = light ? '#006653' : '#83efc9';
  const { top, share } = leader();
  const model = modelLabel(top?.display_name || annual.model_bond.top_model_display_name, '—');
  artwork += text(540, 248, period, 152, 720, foreground, 'middle', -5);
  artwork += dateCaption(296, 26);
  artwork += '<g transform="translate(226.8 128) scale(.58)">' + renderOrbitPlanet(c) + '</g>';
  artwork += text(
    540,
    860,
    compactTokens(totals.total_tokens) + ' Tokens',
    100,
    700,
    foreground,
    'middle',
    -3,
  );
  artwork += text(
    540,
    934,
    localize(
      '并肩 ' + fmt(days) + ' 天   ·   共 ' + fmt(totals.total_sessions) + ' 场对话',
      fmt(days) +
        (days === 1 ? ' day' : ' days') +
        ' together   ·   ' +
        fmt(totals.total_sessions) +
        (totals.total_sessions === 1 ? ' conversation' : ' conversations'),
    ),
    42,
    550,
    accent,
  );
  artwork +=
    section(1106, localize('主力模型', 'Leading model')) +
    text(1008, 1106, localize('Token 占比', 'Token share'), 39, 550, accent, 'end');
  artwork +=
    text(72, 1204, model, 71, 680, foreground, 'start', -2, 628) +
    text(1008, 1204, share, 82, 700, gold, 'end', -3, 274);
  const months = annual.monthly_top_models;
  const safeMonthTok = (v: number) => (Number.isFinite(v) && v > 0 ? v : 0);
  const max = Math.max(1, ...months.map((row) => safeMonthTok(row.month_tokens)));
  const monthlyX = (i: number) => (months.length === 1 ? 540 : 104 + (i * 872) / (months.length - 1));
  const contour = months.map((month) => 1410 - (134 * safeMonthTok(month.month_tokens)) / max);
  const wave = light ? linear(ink, gold, ink) : linear(secondary, gold, highlight);
  artwork += renderOrbitMonthlyContours(c, contour, 104, 872 / Math.max(1, months.length - 1), 1456, wave, 32);
  artwork += repeatSvg(months.length, (i) => {
    const month = months[i]!;
    const x = monthlyX(i);
    const isPeak = safeMonthTok(month.month_tokens) === max;
    return nodeDot(x, contour[i]!, isPeak ? 10 : 5, isPeak);
  });
  const rawLeadTokens = top?.tokens;
  const rawLeadRequests = top?.requests;
  const leadTokens = typeof rawLeadTokens === 'number' && Number.isFinite(rawLeadTokens) && rawLeadTokens > 0 ? rawLeadTokens : 0;
  const leadRequests =
    typeof rawLeadRequests === 'number' && Number.isFinite(rawLeadRequests) && rawLeadRequests > 0
      ? Math.round(rawLeadRequests)
      : 0;
  if (leadTokens > 0) {
    const leadSummary =
      leadRequests > 0
        ? localize(
            '累计陪你走过 ' + compactTokens(leadTokens) + ' Tokens · ' + fmt(leadRequests) + ' 次调用',
            compactTokens(leadTokens) +
              ' tokens · ' +
              fmt(leadRequests) +
              (leadRequests === 1 ? ' exchange with you' : ' exchanges with you'),
          )
        : localize(
            '累计陪你走过 ' + compactTokens(leadTokens) + ' Tokens',
            compactTokens(leadTokens) + ' tokens with you',
          );
    artwork += text(540, 1528, leadSummary, 35, 540, gold);
  } else {
    const peakMonth = months.find((row) => row.month_tokens === max);
    if (peakMonth) {
      const peakMonthText = annual.year
        ? formatShortMonthLabel(peakMonth.month, en)
        : peakMonth.month;
      artwork += text(
        540,
        1528,
        localize('月用量峰值', 'Peak month') +
          '   ·   ' +
          peakMonthText +
          '   ·   ' +
          compactTokens(max) +
          ' Tokens',
        35,
        540,
        gold,
      );
    }
  }
  const { h, maximum, peak, hh } = rhythm();
  const pct = safeCacheHitPct;
  const dialY = 1876;
  artwork += dot(302, dialY, 356, haloFill(primary, 0.26)) + dot(778, dialY, 354, haloFill(mint, 0.12));
  const radial = (cx: number, r: number, t: number) => [fix(cx + r * sin(t)), fix(dialY - r * cos(t))];
  artwork += repeatSvg(120, (i) => {
    const t = (tau * i) / 120;
    const v = h[Math.floor(((i + 2) % 120) / 5)]! / Math.max(1, maximum);
    return (
      path(
        'M' + radial(302, 132, t) + 'L' + radial(302, 141 + 51 * v, t),
        gold,
        4,
        v ? 0.6 + 0.4 * v : 0.27,
      ) +
      path(
        'M' + radial(778, 132, t) + 'L' + radial(778, 163 + 12 * sin(4 * t), t + 0.07),
        mint,
        4,
        i < Math.round(pct * 1.2) ? 1 : 0.17,
      )
    );
  });
  artwork +=
    text(302, dialY + 18, maximum ? hh(peak) + ':00' : '—', 65, 700, foreground, 'middle', -2) +
    text(778, dialY + 18, formatPct(pct) + '%', 65, 700, foreground, 'middle', -2);
  artwork +=
    text(302, 2116, localize('最活跃时段', 'Peak hour'), 38, 600, gold) +
    text(778, 2116, localize('缓存命中率', 'Cache hit rate'), 38, 600, mint);
  const cells = annual.daily_activity;
  // The shared heatmap displays at most 53 weeks, even on multi-year reports.
  const visible = groupDailyActivityToWeeks(cells)
    .flat()
    .filter((cell) => cell !== null);
  const first = visible[0]?.date;
  const last = visible.at(-1)?.date;
  const recent = first && last && cells.some((cell) => cell.date < first);
  const map = renderAdaptiveHeatmap(cells, 72, 2328, 936, ctx.atm, en, accent, 'mobile');
  artwork += section(
    2292,
    recent ? first.slice(0, 7) + ' — ' + last.slice(0, 7) : localize('编码足迹', 'Daily activity'),
  );
  const rawStreak = annual.longest_streak_range?.days ?? 0;
  const streak = Number.isFinite(rawStreak) && rawStreak > 1 ? Math.round(rawStreak) : 0;
  if (streak > 1)
    artwork += text(
      1008,
      2292,
      localize('最长连续 ' + fmt(streak) + ' 天', fmt(streak) + '-day streak'),
      37,
      550,
      foreground,
      'end',
      0,
      410,
    );
  artwork += map.svg;
  const spec = ARCHETYPE_THEMES[arch] ?? ARCHETYPE_THEMES.calibrating!;
  const reasonLines = wrapEditorialLines(profileReason(), en ? 34 : 36, en, 2);
  const passportShiftY = reasonLines.length > 1 ? -16 : 0;
  artwork += '<g transform="translate(47 2568) scale(.386)">' + renderOrbitSeal(c) + '</g>';
  artwork +=
    text(456, 2750 + passportShiftY, localize('开发者护照', 'Developer passport'), 34, 550, accent, 'start') +
    text(
      456,
      2830 + passportShiftY,
      localize(spec.fallbackTitleZh, spec.fallbackTitleEn),
      66,
      700,
      foreground,
      'start',
      -1,
      552,
    ) +
    reasonLines
      .map((line, i) =>
        text(456, 2886 + passportShiftY + i * 40, line, 27, 530, accent, 'start', 0, 552),
      )
      .join('');
  return artwork;
}

export function renderOrbitCoverChapter(c: OrbitCanvas): string {
  const { annual, light, period, days, totals, secondary, accent, aura, center, dateCaption, note, localize, fmt } = c;
  let artwork = '';
  artwork += aura(885, 376, 605, secondary, light ? 0.14 : 0.22);
  artwork += center(276, period, annual.year ? 196 : 142, 720);
  artwork += dateCaption(352, 27);
  artwork += '<g transform="translate(64.8 70) scale(.88)">' + renderOrbitPlanet(c) + '</g>';
  artwork += center(1174, compactTokens(totals.total_tokens) + ' Tokens', 108, 710);
  artwork += note(
    1280,
    localize(
      '并肩 ' + fmt(days) + ' 天   ·   共 ' + fmt(totals.total_sessions) + ' 场对话',
      fmt(days) +
        (days === 1 ? ' day' : ' days') +
        ' together   ·   ' +
        fmt(totals.total_sessions) +
        (totals.total_sessions === 1 ? ' conversation' : ' conversations'),
    ),
    accent,
    44,
  );
  return artwork;
}

export function renderOrbitModelJourneyChapter(c: OrbitCanvas): string {
  const { annual, en, light, primary, highlight, ink, foreground, accent, glow } = c;
  const { leader, text, localize, linear, path, ellipse, haloFill, nodeDot, aura, star, note, fmt } = c;
  let artwork = '';
  const { top, share } = leader();
  artwork += text(
    72,
    253,
    modelLabel(top?.display_name || annual.model_bond.top_model_display_name, '—'),
    96,
    700,
    foreground,
    'start',
    -3,
  );
  const shareTag = localize(annual.year ? '年度主力模型' : '主力模型', 'Leading model');
  artwork +=
    `<text x="70" y="418" text-anchor="start">` +
    `<tspan fill="${accent}" font-size="145" font-weight="720" letter-spacing="-5">${escapeXml(share)}</tspan>` +
    `<tspan dx="30" dy="-10" fill="${foreground}" font-size="42" font-weight="540" letter-spacing="0">${escapeXml(shareTag)}</tspan>` +
    '</text>';
  const months = annual.monthly_top_models;
  const safeMonthTok = (v: number) => (Number.isFinite(v) && v > 0 ? v : 0);
  const maximum = Math.max(1, ...months.map((z) => safeMonthTok(z.month_tokens)));
  const dx = (annual.year ? 892 : 864) / Math.max(1, months.length - 1);
  const start = months.length === 1 ? 540 : annual.year ? 94 : 108;
  const curveY = months.map((z) => 1027 - 401 * (safeMonthTok(z.month_tokens) / maximum));
  const wave = light ? linear(ink, primary, ink) : glow;
  const peakIndex = months.findIndex((row) => safeMonthTok(row.month_tokens) === maximum);
  if (months.length > 1 && peakIndex >= 0) {
    const marker = start + peakIndex * dx;
    artwork += path(`M${marker} ${curveY[peakIndex]! + 20} V1152`, accent, 2, 0.76);
  }
  artwork += ellipse(570, 912, 830, 427, haloFill(primary, 0.54));
  artwork += renderOrbitMonthlyContours(c, curveY, start, dx, 1155, wave, 72);
  artwork += repeatSvg(months.length, (j) => {
    const x = start + j * dx;
    const y = curveY[j]!;
    const isTop = j === peakIndex;
    return (
      nodeDot(x, y, isTop ? 13 : 6, isTop) +
      (isTop
        ? `<g opacity="${light ? '0.74' : '0.78'}">` +
          text(
            x,
            y - (months.length > 1 ? 46 : 34),
            localize('月峰值 ' + compactTokens(maximum), 'Peak month · ' + compactTokens(maximum)),
            29,
            540,
            foreground,
            x > 760 ? 'end' : x < 320 ? 'start' : 'middle',
          ) +
          '</g>'
        : '')
    );
  });
  if (months.length === 1)
    artwork += ellipse(540, 840, 161, 270, haloFill(highlight, 0.45)) + path('M540 655V1140', accent, 4);
  else if (peakIndex >= 0) {
    const x = start + peakIndex * dx;
    artwork +=
      `<g aria-label="${localize('月用量峰值', 'Peak month')}">` +
      aura(x, curveY[peakIndex]!, 86, highlight, 0.79) +
      star(x, curveY[peakIndex]!, 32) +
      '</g>';
  }
  const rawTopTokens = top?.tokens;
  const rawTopRequests = top?.requests;
  const topTokens = typeof rawTopTokens === 'number' && Number.isFinite(rawTopTokens) && rawTopTokens > 0 ? rawTopTokens : 0;
  const topRequests =
    typeof rawTopRequests === 'number' && Number.isFinite(rawTopRequests) && rawTopRequests > 0
      ? Math.round(rawTopRequests)
      : 0;
  if (topTokens > 0) {
    const leadNote =
      topRequests > 0
        ? localize(
            '累计陪你走过 ' + compactTokens(topTokens) + ' Tokens · ' + fmt(topRequests) + ' 次调用',
            compactTokens(topTokens) +
              ' tokens · ' +
              fmt(topRequests) +
              (topRequests === 1 ? ' exchange with you' : ' exchanges with you'),
          )
        : localize(
            '累计陪你走过 ' + compactTokens(topTokens) + ' Tokens',
            compactTokens(topTokens) + ' tokens with you',
          );
    artwork += note(1280, leadNote, accent, 44);
  } else if (months[peakIndex]) {
    const peakMonthLabel = annual.year
      ? formatShortMonthLabel(months[peakIndex]!.month, en)
      : months[peakIndex]!.month;
    artwork += note(
      1280,
      localize(
        peakMonthLabel + (annual.year ? '，是这一年最投入的月份' : '，是全期最投入的月份'),
        'Your busiest month was ' + peakMonthLabel,
      ),
      accent,
      44,
    );
  }
  return artwork;
}

export function renderOrbitComputeAlchemyChapter(c: OrbitCanvas): string {
  const { light, totals, primary, ink, foreground, accent, ice, safeCacheHitPct } = c;
  const { center, localize, aura, dot, haloFill, linear, polar, ellipse, text, formatPct, note } = c;
  let artwork = '';
  artwork += center(220, localize('不必从头说起', 'No need to repeat'), 76, 660);
  artwork += aura(754, 725, 770, primary, 0.3);
  artwork += '<g transform="translate(54 90) scale(.90)">';
  artwork += dot(540, 728, 510, haloFill(primary, 0.64));
  const pct = safeCacheHitPct;
  const thread = light ? linear(ink, primary, ink) : ice;
  artwork += repeatSvg(240, (i) => {
    const t = (i * tau) / 240;
    const [x, y] = polar(335, t, 722);
    const active = i < Math.round((240 * pct) / 100);
    return ellipse(
      x,
      y,
      62 + 42 * sin(t * 3),
      117 + 22 * cos(5 * t),
      'none',
      active ? 0.75 : 0.12,
      active ? thread : foreground,
      active ? 2.4 : 1.5,
      i * 1.5 + 25 + 30 * sin(t * 3),
    );
  });
  artwork += '</g>' + text(540, 754, formatPct(pct) + '%', 112, 720, foreground, 'middle', -4);
  artwork += text(540, 818, localize('缓存命中率', 'Cache hit rate'), 36, 570, foreground);
  const safeCachedTokens =
    Number.isFinite(totals.total_cached_tokens) && totals.total_cached_tokens > 0
      ? totals.total_cached_tokens
      : 0;
  const amount = compactTokens(safeCachedTokens);
  const cacheStory =
    safeCachedTokens > 0
      ? localize(
          amount + ' Tokens 的前文，它都替你记着',
          amount + ' tokens remembered across your sessions',
        )
      : localize('每一次对话，都从全新上下文开始', 'Every session started with a fresh context');
  artwork += note(1280, cacheStory, accent, 44);
  return artwork;
}

export function renderOrbitRhythmAndDepthChapter(c: OrbitCanvas): string {
  const { light, primary, highlight, secondary, ink, foreground, accent } = c;
  const { rhythm, center, localize, aura, dot, haloFill, ellipse, path, polar, text, star, note, fmt } = c;
  let artwork = '';
  const { h, maximum, peak, hh } = rhythm();
  const y = 712;
  artwork += center(220, localize('你的心流时刻', 'Your flow hour'), 76, 660);
  artwork += aura(286, 775, 660, secondary, light ? 0.09 : 0.2);
  artwork += '<g transform="translate(32.4 58) scale(.94)">';
  artwork += dot(540, y, 442, haloFill(primary, 0.43));

  for (const r of [229, 252, 326, 400, 425]) artwork += ellipse(540, y, r, r, 'none', 0.35, foreground, 1);
  artwork += repeatSvg(144, (i) => {
    const t = (i * tau) / 144;
    return path(
      'M' + polar(407, t, y) + 'L' + polar(i % 6 ? 414 : 423, t, y),
      foreground,
      i % 6 ? 1.4 : 3,
      0.7,
    );
  });
  artwork += repeatSvg(24, (i) => {
    const t = (i * tau) / 24;
    const v = h[i]! / Math.max(1, maximum);
    const lines = repeatSvg(9, (j) => {
      const u = t + (j - 4) * 0.023;
      return path(
        'M' + polar(254, u, y) + 'L' + polar(258 + 139 * v, u, y),
        v ? (light ? ink : i === peak ? '#fff' : highlight) : foreground,
        4.6,
        v ? 0.5 + 0.5 * v : 0.3,
      );
    });
    return lines + (i % 3 === 0 ? text(polar(455, t, y)[0], polar(455, t, y)[1] + 11, hh(i), 36, 600) : '');
  });
  const [x, y1] = polar(354, (peak * tau) / 24, y);
  if (maximum)
    artwork +=
      dot(x, y1, 160, haloFill(secondary, 0.85)) +
      star(...polar(397, (peak * tau) / 24, y), 32, light ? secondary : foreground);
  const windowLabel = hh(peak) + ':00–' + hh((peak + 1) % 24) + ':00';
  artwork += text(540, 739, maximum ? windowLabel : '—', 74, 700, foreground, 'middle', -2, 412);
  artwork += '</g>';
  artwork += note(
    1280,
    maximum
      ? localize(
          '此刻灵感最盛 · 共 ' + fmt(maximum) + ' 次调用',
          'Peak focus · ' + fmt(maximum) + (maximum === 1 ? ' exchange' : ' exchanges'),
        )
      : localize('节奏还在形成中，等待下一次敲击', 'Your rhythm is still taking shape'),
    accent,
    44,
  );
  return artwork;
}

export function renderOrbitMemorableMomentsChapter(c: OrbitCanvas): string {
  const { annual, en, light, days, highlight, secondary, ink, foreground, accent, base, glow } = c;
  const { left, localize, text, aura, dot, grad, path, star, note, fmt } = c;
  let artwork = '';
  const night = annual.night_moment;
  const first = annual.daily_activity.find((row) => row.requests > 0)?.date || annual.coverage.start_date;
  const date = (iso: string | null) => formatShortDateLabel(iso, en, !annual.year);
  artwork += left(
    240,
    night
      ? localize('最晚的一次对话', 'Latest night conversation')
      : localize('第一次相遇', 'Where it all began'),
    58,
    accent,
    600,
  );
  if (night) {
    artwork +=
      `<text x="68" y="452" text-anchor="start">` +
      `<tspan fill="${foreground}" font-size="206" font-weight="720" letter-spacing="-8">${escapeXml(night.time)}</tspan>` +
      `<tspan dx="28" dy="-10" fill="${foreground}" font-size="42" font-weight="540" letter-spacing="0">${escapeXml(date(night.date))}</tspan>` +
      '</text>';
  } else {
    artwork += text(68, 452, date(first), 148, 720, foreground, 'start', -2);
  }
  artwork +=
    aura(773, 777, 590, secondary, 0.83) +
    dot(773, 791, 161, grad([['#fff7cd'], [highlight], [secondary]], false, 90));
  artwork += path('M70 811 Q493 742 965 467', accent, 1.6) + star(894, 507, 36);
  artwork += '<g transform="translate(0 44)">';
  artwork += repeatSvg(48, (i) => {
    let p = 'M-10 1100';
    for (let x = -10; x < 1100; x += 6) {
      const y =
        829 +
        5.65 * i +
        sin(x / 111 + i * 0.097) * 42 +
        sin(x / 57 - i * 0.08) * 10 +
        sin(x / 230 - i * 0.1) * 59;
      p += 'L' + x + ' ' + fix(y);
    }
    return path(p + 'L1100 1440H-10Z', 'none', 0, 1, base) + path(p, light ? ink : glow, 2.1, 0.96 - i / 68);
  });
  artwork += `<rect y="1030" width="1080" height="410" fill="${grad([[base, 0], [base], [base]], false, 90)}"/>`;
  artwork += '</g>';
  if (night) {
    const cleanedModel = modelLabel(night.model, '');
    const companion = cleanedModel && cleanedModel !== '—' ? cleanedModel : 'Antigravity';
    artwork += note(
      1280,
      localize('那晚，' + companion + ' 陪你熬过深夜', companion + ' kept you company that night'),
      accent,
      44,
    );
  } else {
    artwork += note(
      1280,
      localize(
        '从这天起，并肩走过 ' + fmt(days) + ' 天',
        fmt(days) + (days === 1 ? ' active day' : ' active days') + ' since that first hello',
      ),
      accent,
      44,
    );
  }
  return artwork;
}

export function renderOrbitDevProfileChapter(c: OrbitCanvas): string {
  const { en, arch, primary, accent, aura, passportLabel, center, note, profileReason, star, localize } = c;
  const spec = ARCHETYPE_THEMES[arch] ?? ARCHETYPE_THEMES.calibrating!;
  const title = localize(spec.fallbackTitleZh, spec.fallbackTitleEn);
  let artwork = '';
  artwork += aura(530, 565, 705, primary, 0.26);
  artwork += '<g transform="translate(81 51) scale(.85)">' + renderOrbitSeal(c) + '</g>';
  artwork += passportLabel();
  artwork += center(1085, title, en ? 80 : 106, 700);
  artwork += note(1206, profileReason(), accent, 44);
  artwork += star(540, 1320, 28);
  return artwork;
}

export function renderOrbitChapter(c: OrbitCanvas, chapter: AnnualSlideId | 'chronicle'): string {
  if (chapter === 'chronicle') return renderOrbitChronicleChapter(c);
  if (chapter === 'cover') return renderOrbitCoverChapter(c);
  if (chapter === 'model_journey') return renderOrbitModelJourneyChapter(c);
  if (chapter === 'compute_alchemy') return renderOrbitComputeAlchemyChapter(c);
  if (chapter === 'rhythm_and_depth') return renderOrbitRhythmAndDepthChapter(c);
  if (chapter === 'memorable_moments') return renderOrbitMemorableMomentsChapter(c);
  return renderOrbitDevProfileChapter(c);
}
