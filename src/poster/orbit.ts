import { groupDailyActivityToWeeks, renderAdaptiveHeatmap } from './primitives.js';
import { ANNUAL_SLIDE_ORDER, type AnnualReport, type AnnualSlideId } from '../annual-report.js';
import { ARCHETYPE_THEMES } from './tokens.js';
import {
  escapeXml,
  fitAndTruncate,
  formatCompactTokens as compactTokens,
  formatShortDateLabel,
  formatShortMonthLabel,
  sanitizePosterPublicModelLabel as modelLabel,
  wrapEditorialLines,
} from './text-layout.js';
import type { AnnualSlideRenderContext } from './types.js';

const repeatSvg = (n: number, f: (index: number) => string) =>
  Array.from({ length: n }, (_, i) => f(i)).join('');
const { sin, cos, PI, sqrt } = Math,
  tau = 2 * PI,
  fix = (x: number) => +x.toFixed(2);
// The fixed 1080 × 1440 canvas is shared by preview, PNG and vector PDF.

export const ORBIT_LONG_HEIGHT = 3060;

export function renderOrbit(
  annual: AnnualReport,
  chapter: AnnualSlideId | 'chronicle',
  ctx: Pick<AnnualSlideRenderContext, 'isEn' | 'atm' | 'uid' | 'hideCost'>,
  nickname: string,
  hideProgress: boolean,
) {
  const long = chapter === 'chronicle';
  const height = long ? ORBIT_LONG_HEIGHT : 1440;
  const en = ctx.isEn,
    light = !ctx.atm.isDark;
  const localize = (zh: string, english: string) => (en ? english : zh);
  const period = annual.year
    ? String(annual.year)
    : annual.is_rolling_365
      ? '365D'
      : localize('全历史', 'ALL TIME');
  const days = annual.coverage.active_days,
    totals = annual.totals;
  const arch = annual.profile.archetype_id;
  let seed = 137 + days,
    rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const palette: Record<AnnualSlideId, [string, string, string, string, string, string]> = {
    cover: ['#060824', '#eff1ff', '#5361ff', '#88efff', '#ea99ff', '#293fc5'],
    model_journey: ['#190915', '#fff1e4', '#fb4437', '#ffcb66', '#fe77aa', '#a92913'],
    compute_alchemy: ['#001a21', '#e4faf4', '#008694', '#89ffd5', '#47dfff', '#00625f'],
    rhythm_and_depth: ['#080e23', '#fff5df', '#495edf', '#ffcb67', '#ff712d', '#964010'],
    memorable_moments: ['#1c091f', '#fff0ef', '#bc236a', '#ffb1a3', '#ff665e', '#a31a50'],
    dev_profile: ['#110c28', '#f4efff', '#7745ff', '#99efff', '#fda6fc', '#5b2ba6'],
  };
  let [background, paper, primary, highlight, secondary, ink] = palette[long ? 'cover' : chapter];
  if (chapter === 'dev_profile' && arch !== 'deep_reasoner') {
    const spec = ARCHETYPE_THEMES[arch] ?? ARCHETYPE_THEMES.calibrating!;
    primary = spec.dark.g1;
    highlight = spec.dark.accent;
    secondary = spec.dark.alt;
    ink = spec.light.accent;
    background = spec.dark.bg[0];
  }
  const foreground = light ? '#11142a' : '#fffaff',
    accent = light ? ink : highlight,
    base = light ? paper : background;
  let defs = '',
    artwork = '',
    id = 0;
  function grad(colors: [string, number?][], rad = false, angle = 0) {
    let name = ctx.uid + '-orbit-' + id++,
      tag = rad ? 'radialGradient' : 'linearGradient';
    defs +=
      `<${tag} id="${name}" ${rad ? '' : `gradientTransform="rotate(${angle} .5 .5)"`}>` +
      colors
        .map(
          (x, i) =>
            `<stop offset="${i / (colors.length - 1)}" stop-color="${x[0]}" stop-opacity="${x[1] ?? 1}"/>`,
        )
        .join('') +
      `</${tag}>`;
    return 'url(#' + name + ')';
  }
  const linear = (...args: string[]) => grad(args.map((x) => [x])),
    haloFill = (col: string, op = 1) =>
      grad(
        [
          [col, op],
          [col, op * 0.38],
          [col, 0],
        ],
        true,
      );
  const ellipse = (
    x: number,
    y: number,
    rx: number,
    ry: number,
    f: string,
    op = 1,
    stroke = 'none',
    w = 1,
    rot = 0,
  ) =>
    `<ellipse cx="${x}" cy="${y}" rx="${rx}" ry="${ry}" fill="${f}" opacity="${op}" stroke="${stroke}" stroke-width="${w}" transform="rotate(${rot} ${x} ${y})"/>`;
  const dot = (x: number, y: number, r: number, f: string, op = 1) =>
    `<circle cx="${x}" cy="${y}" r="${r}" fill="${f}" opacity="${fix(op)}"/>`;
  const path = (p: string, col: string, w = 1, op = 1, fill = 'none') =>
    `<path d="${p}" stroke="${col}" stroke-width="${w}" opacity="${op}" fill="${fill}" stroke-linecap="round" stroke-linejoin="round"/>`;
  const text = (
    x: number,
    y: number,
    str: string,
    size: number,
    wt = 600,
    col = foreground,
    anchor = 'middle',
    ls = 0,
    maxWidth = 920,
  ) => {
    const fit = fitAndTruncate(str, maxWidth, size, Math.min(size, 32), wt);
    return `<text x="${x}" y="${y}" fill="${col}" font-size="${fit.fs}" font-weight="${wt}" text-anchor="${anchor}" letter-spacing="${ls}">${escapeXml(fit.text)}</text>`;
  };
  const spark = light ? primary : foreground;
  const star = (x: number, y: number, r: number, col = spark) =>
    `<g transform="translate(${x} ${y}) scale(${r})"><path d="M0 -1 Q.04 -.05 .74 0 Q.04 .05 0 1 Q-.04 .05 -.74 0 Q-.04 -.05 0 -1" fill="${col}"/></g>`;
  const nodeDot = (x: number, y: number, r: number, bold = false) =>
    light
      ? `<circle cx="${x}" cy="${y}" r="${r}" fill="#ffffff" stroke="${ink}" stroke-width="${bold ? 4 : 2.6}"/>`
      : dot(x, y, r, foreground);
  const polar = (r: number, t: number, y = 720): [number, number] => [
    fix(540 + r * sin(t)),
    fix(y - r * cos(t)),
  ];

  artwork +=
    `<rect width="1080" height="${height}" fill="${base}"/>` +
    dot(530, 698, 802, haloFill(primary, light ? 0.17 : 0.38));
  artwork += repeatSvg(long ? 470 : 225, () =>
    dot(
      fix(rand() * 1080),
      fix(117 + rand() * (height - 400)),
      fix(rand() * 1.8 + 0.3),
      spark,
      fix(rand() * (light ? 0.34 : 0.67)),
    ),
  );
  const glow = linear(primary, secondary, highlight, '#fff', highlight, primary),
    ice = linear(primary, highlight, '#fff', secondary, primary);
  function planet() {
    const tilt = -17 + (days % 10) * 0.5;
    let artwork = '';
    artwork += dot(540, 720, 528, haloFill(primary, 0.93)) + dot(418, 536, 343, haloFill(secondary, 0.62));
    artwork += repeatSvg(16, (i) =>
      ellipse(540, 720, 409 + i * 30, 161 + i * 10, 'none', 0.27, light ? ink : highlight, 1, tilt),
    );
    artwork += ellipse(540, 720, 880, 183, 'none', 0.9, ice, 7, tilt);
    const orb = grad([[highlight], [primary], [background], [background]], true);
    artwork += dot(540, 720, 321, ice) + dot(540, 720, 316, orb);
    // A displaced light source and curved latitude bands give the sphere depth.
    const core = ctx.uid + '-core';
    defs += `<radialGradient id="${core}" cx=".29" cy=".12" r=".89">
       <stop stop-color="#d6f9ff"/><stop offset=".13" stop-color="#80ceff"/>
       <stop offset=".38" stop-color="#5451ed"/><stop offset=".7" stop-color="#181051"/>
       <stop offset=".93" stop-color="#050721"/><stop offset="1" stop-color="#5536a0"/>
    </radialGradient>`;
    artwork += dot(540, 720, 315, 'url(#' + core + ')');
    artwork += `<g transform="translate(540 720) rotate(${tilt})">`;
    artwork +=
      repeatSvg(94, (i) => {
        const latitude = ((i + 1) * PI) / 95;
        const width = fix(313 * sin(latitude)),
          y = fix(-313 * cos(latitude));
        const bend = fix(width * width * 0.00089);
        return path(
          `M-${width} ${y} Q0 ${y + bend} ${width} ${y}`,
          i % 7 === 0 ? secondary : highlight,
          1 + 1.5 * sin(i * 0.27) ** 4,
          0.05 + 0.13 * cos(i * 0.18) ** 6,
        );
      }) + '</g>';
    artwork += repeatSvg(13, (i) => ellipse(540, 720, 316 - i, 316 - i, 'none', 0.42 * (1 - i / 13), ice, 1.5));
    artwork += dot(386, 447, 127, haloFill('#e7faff', 0.64)) + star(386, 447, 46, '#ffffff');
    artwork += `<g transform="translate(540 720) rotate(${tilt})">`;
    artwork +=
      ellipse(0, 138, 800, 125, haloFill(secondary, 0.66)) +
      ellipse(0, 152, 690, 67, haloFill(highlight, 0.84));
    artwork += repeatSvg(92, (i) => {
      let r = 396 + i * 3.8,
        h = 90 + i * 1.25 + rand() * 10;
      return path(`M-${r} 0 A${r} ${h} 0 0 0 ${r} 0`, glow, rand() * 3 + 0.6, rand() * 0.76 + 0.19);
    });
    artwork += repeatSvg(780, (i) => {
      let t = rand() * PI,
        r = 382 + rand() * 470;
      return dot(
        fix(r * cos(t)),
        fix((r * 0.25 + rand() * 38) * sin(t)),
        fix(rand() * 2.4),
        i % 2 ? highlight : '#fff',
        rand(),
      );
    });
    artwork += '</g>';
    // Map each calendar month to its clock position, folding multiple years into one orbit.
    const monthTotals = Array<number>(12).fill(0);
    for (const row of annual.monthly_top_models) {
      const i = Number(row.month.slice(-2)) - 1;
      if (i >= 0 && i < 12) monthTotals[i] = monthTotals[i]! + row.month_tokens;
    }
    const brightest = Math.max(1, ...monthTotals),
      halo = haloFill(light ? primary : highlight, light ? 0.36 : 1);
    artwork += repeatSvg(12, (i) => {
      if (!monthTotals[i]) return '';
      const t = ((i + 0.5) * tau) / 12,
        r = 4 + 15 * sqrt(monthTotals[i]! / brightest),
        [x, y] = polar(365, t);
      return light
        ? dot(x, y, r * 2.8, halo) + dot(x, y, r, primary) + dot(x, y, fix(r * 0.48), '#ffffff', 0.92)
        : dot(x, y, r * 3, halo) + dot(x, y, r, foreground);
    });
    artwork += star(861, 907, 23);
    return artwork;
  }
  function seal() {
    let artwork = '';
    const y = 630;
    artwork += dot(540, y, 467, haloFill(primary, 0.73));
    artwork += repeatSvg(3, (i) => ellipse(540, y, 346 + 16 * i, 346 + 16 * i, 'none', 0.48, accent, 1.4));
    artwork += repeatSvg(144, (i) =>
      path(
        'M' + polar(359, (i * tau) / 144, y) + 'L' + polar(i % 6 ? 366 : 379, (i * tau) / 144, y),
        accent,
        i % 6 ? 1 : 3,
        0.8,
      ),
    );
    artwork += repeatSvg(4, (i) => star(...polar(362, (i * PI) / 2, y), 23));
    artwork += dot(540, y, 320, haloFill(secondary, 0.2));
    artwork += ellipse(540, y, 306, 306, 'none', 0.42, ice, 1.6);
    artwork += repeatSvg(36, (i) =>
      dot(...polar(324, (tau * i) / 36, y), i % 3 === 0 ? 3.5 : 1.6, accent, 0.78),
    );
    if (arch === 'deep_reasoner') {
      for (let j = 4; j >= 0; j--) {
        let cy = y - 104 + j * 48;
        const pts = [
          [540, cy - 134],
          [802, cy],
          [540, cy + 134],
          [278, cy],
        ];
        let side = `M278 ${cy}l262 134 262 -134v30l-262 134 -262 -134Z`;
        artwork += path(side, '#fff', 1.7, 1, linear(primary, secondary, '#fff', primary, highlight));
        artwork += path(
          'M' + pts.join('L') + 'Z',
          ice,
          4,
          1,
          grad([[primary], [background], [primary]], false, 42),
        );
        artwork += repeatSvg(14, (i) => {
          let w = 249 - 16 * i;
          return path(
            `M540 ${cy - w * 0.51}l${w} ${w * 0.51} -${w} ${w * 0.51} -${w} -${w * 0.51}Z`,
            ice,
            1.8,
            0.81,
          );
        });
        if (!j) artwork += star(540, cy, 45, '#ffffff');
      }
    } else if (arch === 'loyal_craftsman') {
      const vertices = Array.from({ length: 8 }, (_, i) => polar(254, (i * PI) / 4, y));
      artwork += repeatSvg(8, (i) =>
        path(
          'M540 ' + y + 'L' + vertices[i] + 'L' + vertices[(i + 1) % 8] + 'Z',
          '#fff',
          2,
          1,
          i % 2 ? ice : glow,
        ),
      );
      artwork += repeatSvg(8, (i) =>
        path(
          'M' + vertices[i] + 'L' + polar(139, ((i + 0.5) * PI) / 4, y) + 'L' + vertices[(i + 1) % 8],
          foreground,
          2,
          0.8,
        ),
      );
      artwork += path(
        'M' + repeatSvg(8, (i) => (i ? 'L' : '') + polar(139, ((i + 0.5) * PI) / 4, y)) + 'Z',
        ice,
        4,
        0.9,
        background,
      );
      artwork += star(540, y, 85, '#ffffff');
    } else if (arch === 'night_builder') {
      artwork += path('M613 409 A232 232 0 1 0 761 703 A204 204 0 0 1 613 409 Z', ice, 3, 1, ice);
      artwork += repeatSvg(10, (i) =>
        path(
          `M${593 - i * 9} ${420 + i * 3} Q${334 + i * 7} ${734 - i * 9} ${748 - i * 7} ${716 + i * 8}`,
          background,
          1.4,
          0.5,
        ),
      );
      artwork += star(636, y - 60, 88) + star(717, y - 132, 24);
    } else if (arch === 'multi_host_engineer') {
      artwork +=
        repeatSvg(3, (i) => ellipse(540, y, 266, 102, 'none', 1, ice, 11, i * 60)) + dot(540, y, 42, ice);
      artwork += repeatSvg(3, (i) => dot(...polar(266, PI / 2 + (tau * i) / 3, y), 19, ice));
    } else if (arch === 'high_velocity_shipper') {
      artwork += repeatSvg(3, (i) => {
        const top = y + 38 - i * 126;
        return (
          path(`M345 ${top + 101}L540 ${top - 42}l195 143v80L540 ${top + 44}l-195 137Z`, ice, 3, 1, ice) +
          path(`M345 ${top + 101}L540 ${top - 42}v86l-195 137Z`, primary, 1, 0.42, background) +
          path(`M345 ${top + 102}L540 ${top - 42}l195 144`, '#fff', 3, 0.84)
        );
      });
    } else if (arch === 'marathon_debugger') {
      artwork += repeatSvg(32, (i) => ellipse(540, y, 244, 106, 'none', 0.85, ice, 4, i * 2.5 - 40));
    } else if (arch === 'polyglot_orchestrator') {
      artwork += repeatSvg(6, (i) =>
        ellipse(...polar(116, (tau * i) / 6, y), 82, 157, 'none', 1, ice, 9, i * 60),
      );
      artwork += repeatSvg(6, (i) => dot(...polar(271, (tau * i) / 6, y), 14, ice)) + star(540, y, 51);
    } else if (arch === 'cache_architect') {
      artwork += repeatSvg(34, (i) => ellipse(540, y, 254 - i * 3, 204 - i * 4, 'none', 0.9, ice, 4, i * 5));
    } else if (arch === 'steady_craftsman') {
      // Growth rings share a center but change shape gradually from the core to the rim.
      artwork += repeatSvg(25, (layer) => {
        const ring = repeatSvg(112, (point) => {
          const angle = (tau * point) / 112;
          const radius =
            (39 + 8.6 * layer) * (1 + 0.055 * sin(5 * angle + layer / 9) + 0.038 * cos(3 * angle - layer / 12));
          return (point ? 'L' : 'M') + polar(radius, angle, y);
        });
        return path(ring + 'Z', ice, layer % 5 === 4 ? 5 : 2.5);
      });
      artwork += star(540, y, 26);
    } else {
      artwork += star(540, y, 186);
    }
    return artwork;
  }
  // The top contour encodes actual monthly tokens. Interior strokes only provide texture.
  function monthlyContours(
    curveY: number[],
    start: number,
    dx: number,
    bottom: number,
    wave: string,
    layers: number,
  ) {
    if (curveY.length < 2) return '';
    return repeatSvg(layers, (i) => {
      const fraction = i / layers;
      const y = (j: number) =>
        fix(curveY[j]! + fraction * (bottom - curveY[j]!) * (0.86 + 0.11 * sin(j * 0.9 + fraction * 4)));
      let d = 'M' + start + ' ' + y(0);
      for (let j = 1; j < curveY.length; j++) {
        const x = fix(start + (j - 0.5) * dx);
        d += `C${x} ${y(j - 1)} ${x} ${y(j)} ${fix(start + j * dx)} ${y(j)}`;
      }
      return path(d, wave, i === 0 ? 5 : 1.8, 1 - fraction * 0.9);
    });
  }
  function leader() {
    const data = annual.slides.find((row) => row.id === 'model_journey')?.data;
    const top = Array.isArray(data?.top_models) ? data.top_models[0] : null;
    const share = Number.isFinite(top?.share_pct)
      ? Math.round(Math.max(0, Math.min(100, top.share_pct)) * 10) / 10 + '%'
      : '—';
    return { top, share };
  }
  function rhythm() {
    const hours = annual.slides.find((row) => row.id === 'rhythm_and_depth')?.data.hourly_requests;
    const h = Array.from({ length: 24 }, (_, i) => (Array.isArray(hours) ? Number(hours[i]) || 0 : 0));
    const maximum = Math.max(...h),
      peak = h.indexOf(maximum),
      hh = (i: number) => String(i).padStart(2, '0');
    return { h, maximum, peak, hh };
  }
  const fmt = (n: number) => (Number.isFinite(n) ? Math.round(n) : 0).toLocaleString('en-US');
  const safeCacheHitPct = Number.isFinite(totals.overall_cache_hit_pct)
    ? Math.max(0, Math.min(100, Math.round(totals.overall_cache_hit_pct * 10) / 10))
    : 0;
  const formatPct = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(1));
  function profileReason() {
    const depth = annual.slides.find((row) => row.id === 'rhythm_and_depth')?.data ?? {};
    const modelData = annual.slides.find((row) => row.id === 'model_journey')?.data ?? {};
    const profileData = annual.slides.find((row) => row.id === 'dev_profile')?.data ?? {};
    const distRows = Array.isArray(depth.distribution) ? depth.distribution : null;
    const longCount = distRows
      ? distRows.reduce((count, row) => count + (row.min_turns >= 21 ? row.sessions : 0), 0)
      : 0;
    const distTotal = distRows ? distRows.reduce((sum, row) => sum + (row.sessions > 0 ? row.sessions : 0), 0) : 0;
    const sessionDenom = distTotal > 0 ? distTotal : totals.total_sessions;
    const deepThreadPct =
      distRows && sessionDenom > 0 && longCount > 0
        ? Math.min(100, Math.round((longCount / sessionDenom) * 1000) / 10)
        : null;
    const reasoning = modelData.deep_thinking_share_pct;
    const model = leader();
    const fallback = localize(
      '并肩走过 ' + days + ' 天 · 留下 ' + fmt(totals.total_sessions) + ' 场对话',
      days + ' days together · ' + fmt(totals.total_sessions) + ' conversations',
    );
    const hourly = rhythm().h;
    const nightCount = hourly.filter((_, i) => i >= 23 || i < 5).reduce((a, b) => a + b, 0);
    const hourlyTotal = hourly.reduce((a, b) => a + (b > 0 ? b : 0), 0);
    const nightDenom = hourlyTotal > 0 ? hourlyTotal : totals.total_requests;
    const nightSharePct =
      nightDenom > 0 && nightCount > 0
        ? Math.min(100, Math.round((nightCount / nightDenom) * 1000) / 10)
        : null;
    const envShare = (depth.environment_share ?? profileData.environment_share) as
      | { has_ssh?: boolean; ssh_share_pct?: number }
      | undefined;
    const rawSshShare = envShare?.ssh_share_pct;
    const sshSharePct =
      typeof rawSshShare === 'number' && Number.isFinite(rawSshShare) && rawSshShare > 0
        ? Math.min(100, Math.round(rawSshShare * 10) / 10)
        : null;
    const avgDaily = Math.round(totals.total_requests / Math.max(1, days));
    const reasons: Record<string, string> = {
      marathon_debugger:
        deepThreadPct === null
          ? fallback
          : localize(
              '难题从不浅尝辄止，' + formatPct(deepThreadPct) + '% 的对话超过 20 步',
              'Never stopping halfway · ' + formatPct(deepThreadPct) + '% of sessions past 20 turns',
            ),
      deep_reasoner: !Number.isFinite(reasoning)
        ? fallback
        : localize(
            reasoning + '% 的推理时刻，你都选择把问题想透',
            'Deep reasoning on ' + reasoning + '% of tracked turns',
          ),
      loyal_craftsman: localize(
        '你把 ' + model.share + ' 的算力，都交给了 ' + modelLabel(model.top?.display_name),
        model.share + ' of your tokens trusted to ' + modelLabel(model.top?.display_name),
      ),
      cache_architect: localize(
        formatPct(safeCacheHitPct) + '% 的前文自然延续，从不重复铺垫',
        formatPct(safeCacheHitPct) + '% context carried forward without repeating',
      ),
      polyglot_orchestrator: !Number.isFinite(modelData.model_count)
        ? fallback
        : localize(
            '在 ' + modelData.model_count + ' 款模型间自如切换，主力占 ' + model.share,
            'Switching across ' + modelData.model_count + ' models · ' + model.share + ' on lead',
          ),
      high_velocity_shipper: localize(
        '节奏飞快，每个编码日推进 ' + avgDaily + ' 次对话',
        'Fast-paced craft · ' + avgDaily + ' exchanges every active day',
      ),
      night_builder:
        nightSharePct === null
          ? fallback
          : localize(
              '你把 ' + formatPct(nightSharePct) + '% 的对话，留给了寂静深夜',
              formatPct(nightSharePct) + '% of your exchanges happened late at night',
            ),
      multi_host_engineer:
        sshSharePct === null
          ? localize(
              '本机与远端并肩，在多台环境持续交付',
              'Shipping seamlessly across local and remote worlds',
            )
          : localize(
              '本机与远端并肩，' + formatPct(sshSharePct) + '% 的算力跑在远端',
              formatPct(sshSharePct) + '% of your tokens ran remotely across environments',
            ),
      steady_craftsman: !annual.longest_streak_range
        ? fallback
        : localize(
            '并肩 ' + days + ' 个编码日，最长连续 ' + annual.longest_streak_range.days + ' 天不断档',
            days + ' active days · a ' + annual.longest_streak_range.days + '-day unbroken streak',
          ),
    };
    return (
      reasons[arch] ??
      localize(
        '故事才刚开始，再多写几天就能看清你的节奏',
        'Just getting started — a few more days will reveal your rhythm',
      )
    );
  }

  const left = (y: number, msg: string, size = 40, color = foreground, weight = 520) =>
    text(72, y, msg, size, weight, color, 'start', 0, 924);

  const center = (y: number, msg: string, size: number, weight = 650, color = foreground) =>
    text(540, y, msg, size, weight, color, 'middle', size > 70 ? -2 : 0, 924);
  const aura = (x: number, y: number, r: number, c: string, o: number) => dot(x, y, r, haloFill(c, o));
  const passportLabel = () => {
    const id = ctx.uid + '-passport';
    const curve = 'M151 594 A389 389 0 0 1 929 594';
    const msg = localize('开 发 者 护 照', 'DEVELOPER PASSPORT');
    defs += '<path id="' + id + '" d="' + curve + '"/>';
    return `<text font-size="39" font-weight="570" letter-spacing="1.1" fill="${accent}" text-anchor="middle"><textPath href="#${id}" startOffset="50%">${escapeXml(msg)}</textPath></text>`;
  };
  const note = (y: number, str: string, color = foreground, fs = 40) =>
    text(540, y, str, fs, 530, color, 'middle', 0, 912);

  const { start_date, end_date } = annual.coverage;
  const sameSelectedYear =
    Boolean(annual.year) &&
    Boolean(start_date?.startsWith(annual.year + '-')) &&
    Boolean(end_date?.startsWith(annual.year + '-'));
  const formatCoverageDate = (iso: string) =>
    (sameSelectedYear ? iso.slice(5) : iso).replaceAll('-', '.');
  const dateRange =
    start_date && end_date
      ? start_date === end_date
        ? formatCoverageDate(start_date)
        : formatCoverageDate(start_date) + ' — ' + formatCoverageDate(end_date)
      : '';
  const dateCaption = (y: number, fs = 27) =>
    dateRange
      ? `<text x="540" y="${y}" fill="${foreground}" opacity="${light ? '0.68' : '0.72'}" font-size="${fs}" font-weight="520" text-anchor="middle" letter-spacing="2.2">${escapeXml(dateRange)}</text>`
      : '';

  if (long) {
    const section = (y: number, label: string) => text(72, y, label, 39, 550, accent, 'start');

    const gold = light ? '#9b4216' : '#ffbf7a';
    const mint = light ? '#006653' : '#83efc9';
    const { top, share } = leader();
    const model = modelLabel(top?.display_name || annual.model_bond.top_model_display_name, '—');
    artwork += text(540, 248, period, 152, 720, foreground, 'middle', -5);
    artwork += dateCaption(296, 26);
    artwork += '<g transform="translate(226.8 128) scale(.58)">' + planet() + '</g>';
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
        fmt(days) + ' days together   ·   ' + fmt(totals.total_sessions) + ' conversations',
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
    const max = Math.max(1, ...months.map((row) => row.month_tokens));
    const monthlyX = (i: number) => (months.length === 1 ? 540 : 104 + (i * 872) / (months.length - 1));
    const interval = Math.max(1, Math.ceil(months.length / (annual.year ? 12 : 6)));
    const contour = months.map((month) => 1378 - (124 * month.month_tokens) / max);
    const wave = light ? linear(ink, gold, ink) : linear(secondary, gold, highlight);
    artwork += monthlyContours(contour, 104, 872 / Math.max(1, months.length - 1), 1422, wave, 32);
    artwork += repeatSvg(months.length, (i) => {
      const month = months[i]!,
        x = monthlyX(i);
      const label = annual.year ? month.month.slice(-2) : month.month.slice(2).replace('-', '.');
      return (
        nodeDot(x, contour[i]!, month.month_tokens === max ? 10 : 5, month.month_tokens === max) +
        (i % interval === 0 ? text(x, 1460, label, 36, 550) : '')
      );
    });
    const peakMonth = months.find((row) => row.month_tokens === max);
    if (peakMonth) {
      const peakMonthText = annual.year
        ? formatShortMonthLabel(peakMonth.month, en)
        : peakMonth.month;
      artwork += text(
        540,
        1534,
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
    const { h, maximum, peak, hh } = rhythm();
    const pct = safeCacheHitPct;
    const dialY = 1876;
    artwork += dot(302, dialY, 356, haloFill(primary, 0.26)) + dot(778, dialY, 354, haloFill(mint, 0.12));
    const radial = (cx: number, r: number, t: number) => [fix(cx + r * sin(t)), fix(dialY - r * cos(t))];
    artwork += repeatSvg(120, (i) => {
      const t = (tau * i) / 120,
        v = h[Math.floor(((i + 2) % 120) / 5)]! / Math.max(1, maximum);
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
    const first = visible[0]?.date,
      last = visible.at(-1)?.date;
    const recent = first && last && cells.some((cell) => cell.date < first);
    const map = renderAdaptiveHeatmap(cells, 72, 2328, 936, ctx.atm, en, accent, 'mobile');
    artwork += section(
      2292,
      recent ? first.slice(0, 7) + ' — ' + last.slice(0, 7) : localize('编码足迹', 'Daily activity'),
    );
    const streak = annual.longest_streak_range?.days ?? 0;
    if (streak > 1)
      artwork += text(
        1008,
        2292,
        localize('最长连续 ' + streak + ' 天', streak + '-day streak'),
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
    artwork += '<g transform="translate(47 2568) scale(.386)">' + seal() + '</g>';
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
  } else if (chapter === 'cover') {
    artwork += aura(885, 376, 605, secondary, light ? 0.14 : 0.22);
    artwork += center(276, period, annual.year ? 196 : 142, 720);
    artwork += dateCaption(352, 27);
    artwork += '<g transform="translate(64.8 70) scale(.88)">' + planet() + '</g>';
    artwork += center(1174, compactTokens(totals.total_tokens) + ' Tokens', 108, 710);
    artwork += note(
      1280,
      localize(
        '并肩 ' + fmt(days) + ' 天   ·   共 ' + fmt(totals.total_sessions) + ' 场对话',
        fmt(days) + ' days together   ·   ' + fmt(totals.total_sessions) + ' conversations',
      ),
      accent,
      44,
    );
  } else if (chapter === 'model_journey') {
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
    const shareTag = localize(annual.year ? '年度主力模型' : '最常用模型', 'Most-used model');
    artwork +=
      `<text x="70" y="418" text-anchor="start">` +
      `<tspan fill="${accent}" font-size="145" font-weight="720" letter-spacing="-5">${escapeXml(share)}</tspan>` +
      `<tspan dx="30" dy="-10" fill="${foreground}" font-size="42" font-weight="540" letter-spacing="0">${escapeXml(shareTag)}</tspan>` +
      '</text>';
    const months = annual.monthly_top_models,
      maximum = Math.max(1, ...months.map((z) => z.month_tokens)),
      dx = (annual.year ? 892 : 864) / Math.max(1, months.length - 1),
      start = months.length === 1 ? 540 : annual.year ? 94 : 108;
    const change = annual.model_bond.transition_moment;
    const index = months.length > 1 ? months.findIndex((row) => row.month === change?.month) : -1;
    const curveY = months.map((z) => 987 - 381 * (z.month_tokens / maximum));
    const wave = light ? linear(ink, primary, ink) : glow;
    if (index >= 0) {
      const marker = start + index * dx;
      artwork += path(`M${marker} ${curveY[index]! + 20} V1092`, accent, 2, 0.76);
    }
    artwork += ellipse(570, 872, 830, 427, haloFill(primary, 0.54));
    artwork += monthlyContours(curveY, start, dx, 1095, wave, 72);
    const peakIndex = months.findIndex((row) => row.month_tokens === maximum);
    const interval = Math.max(1, Math.ceil(months.length / (annual.year ? 12 : 6)));
    artwork += repeatSvg(months.length, (j) => {
      const row = months[j]!,
        x = start + j * dx,
        y = curveY[j]!,
        top = j === peakIndex;
      const label = annual.year ? row.month.slice(-2) : row.month.slice(2).replace('-', '.');
      return (
        nodeDot(x, y, top ? 13 : 6, top) +
        (j % interval === 0 ? text(x, 1140, label, 34) : '') +
        (top
          ? `<g opacity="${light ? '0.74' : '0.78'}">` +
            text(
              x,
              y - 34,
              localize('峰值 ' + compactTokens(maximum), 'Peak · ' + compactTokens(maximum)),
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
      artwork += ellipse(540, 800, 161, 270, haloFill(highlight, 0.45)) + path('M540 615V1080', accent, 4);
    if (change && index >= 0) {
      const x = start + index * dx;
      artwork +=
        `<g aria-label="${localize('主力模型切换', 'Model change')}">` +
        aura(x, curveY[index]!, 86, highlight, 0.79) +
        star(x, curveY[index]!, 32) +
        '</g>';
      const label = annual.year ? formatShortMonthLabel(change.month, en) : change.month;
      const before = modelLabel(change.from_display_name),
        after = modelLabel(change.to_display_name);
      const summary =
        before.length + after.length > 32
          ? localize(label + '，' + after + ' 接棒成为主力', after + ' took the lead in ' + label)
          : label + '  ·  ' + before + ' → ' + after;
      artwork += note(1280, summary, accent, 44);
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
  } else if (chapter === 'compute_alchemy') {
    artwork += center(220, localize('不必从头说起', 'No need to repeat'), 76, 660);
    artwork += aura(754, 725, 770, primary, 0.3);
    artwork += '<g transform="translate(54 90) scale(.90)">';
    artwork += dot(540, 728, 510, haloFill(primary, 0.64));
    const pct = safeCacheHitPct,
      thread = light ? linear(ink, primary, ink) : ice;
    artwork += repeatSvg(240, (i) => {
      let t = (i * tau) / 240,
        [x, y] = polar(335, t, 722),
        active = i < Math.round((240 * pct) / 100);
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
    const amount = compactTokens(totals.total_cached_tokens);
    const cacheStory =
      totals.total_cached_tokens > 0
        ? localize(
            amount + ' Tokens 的前文，它都替你记着',
            amount + ' tokens remembered across your sessions',
          )
        : localize('每一次对话，都从全新上下文开始', 'Every session started with a fresh context');
    artwork += note(1280, cacheStory, accent, 44);
  } else if (chapter === 'rhythm_and_depth') {
    const { h, maximum, peak, hh } = rhythm();
    const y = 712;
    artwork += center(220, localize('你的心流时刻', 'Your flow hour'), 76, 660);
    artwork += aura(286, 775, 660, secondary, light ? 0.09 : 0.2);
    artwork += '<g transform="translate(32.4 58) scale(.94)">';
    artwork += dot(540, y, 442, haloFill(primary, 0.43));

    for (const r of [229, 252, 326, 400, 425]) artwork += ellipse(540, y, r, r, 'none', 0.35, foreground, 1);
    artwork += repeatSvg(144, (i) => {
      let t = (i * tau) / 144;
      return path(
        'M' + polar(407, t, y) + 'L' + polar(i % 6 ? 414 : 423, t, y),
        foreground,
        i % 6 ? 1.4 : 3,
        0.7,
      );
    });
    artwork += repeatSvg(24, (i) => {
      let t = (i * tau) / 24,
        v = h[i]! / Math.max(1, maximum);
      let lines = repeatSvg(9, (j) => {
        let u = t + (j - 4) * 0.023;
        return path(
          'M' + polar(254, u, y) + 'L' + polar(258 + 139 * v, u, y),
          v ? (light ? ink : i === peak ? '#fff' : highlight) : foreground,
          4.6,
          v ? 0.5 + 0.5 * v : 0.3,
        );
      });
      return lines + (i % 3 === 0 ? text(polar(455, t, y)[0], polar(455, t, y)[1] + 11, hh(i), 36, 600) : '');
    });
    let [x, y1] = polar(354, (peak * tau) / 24, y);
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
        ? localize('此刻灵感最盛 · 共 ' + fmt(maximum) + ' 次对话', 'Peak focus · ' + fmt(maximum) + ' exchanges')
        : localize('节奏还在形成中，等待下一次敲击', 'Your rhythm is still taking shape'),
      accent,
      44,
    );
  } else if (chapter === 'memorable_moments') {
    const night = annual.night_moment,
      first = annual.daily_activity.find((row) => row.requests > 0)?.date || annual.coverage.start_date;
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
        let y =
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
        localize('从这天起，并肩走过 ' + days + ' 天', days + ' active days since that first hello'),
        accent,
        44,
      );
    }
  } else {
    const spec = ARCHETYPE_THEMES[arch] ?? ARCHETYPE_THEMES.calibrating!;
    const title = localize(spec.fallbackTitleZh, spec.fallbackTitleEn);
    artwork += aura(530, 565, 705, primary, 0.26);
    artwork += '<g transform="translate(81 51) scale(.85)">' + seal() + '</g>';
    artwork += passportLabel();
    artwork += center(1085, title, en ? 80 : 106, 700);
    artwork += note(1206, profileReason(), accent, 44);
    artwork += star(540, 1320, 28);
  }
  // The subject and period travel with every shared image, independently of the app chrome.
  const replayPeriod = annual.year ? String(annual.year) : annual.is_rolling_365 ? '365D' : 'ALL TIME';
  const chromeOpacity = light ? '0.88' : '0.9';
  artwork +=
    `<g opacity="${chromeOpacity}">` +
    text(72, 88, 'Antigravity · GravityBox', 27, 600, foreground, 'start', -0.4, 540) +
    text(1008, 88, 'REPLAY / ' + replayPeriod, 24, 540, foreground, 'end', 2.2, 440) +
    '</g>';
  const creditY = height - 45;
  const cleanNick = nickname.replace(/^@+/, '').trim();
  if (cleanNick)
    artwork +=
      `<g opacity="${chromeOpacity}">` +
      text(1008, creditY, '@' + cleanNick, 25, 540, foreground, 'end', 0, 310) +
      '</g>';
  if (annual.data_availability === 'historical_only')
    artwork += text(540, height - 45, localize('仅含历史账本', 'History only'), 25, 500, accent);
  else if (!long && !hideProgress)
    artwork += repeatSvg(ANNUAL_SLIDE_ORDER.length, (i) =>
      dot(480 + i * 24, 1388, 4, foreground, i === ANNUAL_SLIDE_ORDER.indexOf(chapter) ? 0.9 : 0.28),
    );
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="${height}" viewBox="0 0 1080 ${height}" font-family="Helvetica Neue,Arial,PingFang SC,Segoe UI,Microsoft YaHei,sans-serif"><defs>${defs}</defs>${artwork}</svg>`;
}
