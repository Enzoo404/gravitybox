import type { AnnualReport, AnnualSlideId } from '../annual-report.js';
import { ARCHETYPE_THEMES } from './tokens.js';
import {
  escapeXml,
  fitAndTruncate,
  sanitizePosterPublicModelLabel as modelLabel,
} from './text-layout.js';
import type { AnnualSlideRenderContext } from './types.js';

export const repeatSvg = (n: number, f: (index: number) => string) =>
  Array.from({ length: n }, (_, i) => f(i)).join('');
export const { sin, cos, PI, sqrt } = Math;
export const tau = 2 * PI;
export const fix = (x: number) => +x.toFixed(2);

export interface OrbitCanvas {
  annual: AnnualReport;
  ctx: Pick<AnnualSlideRenderContext, 'isEn' | 'atm' | 'uid' | 'hideCost'>;
  en: boolean;
  light: boolean;
  period: string;
  days: number;
  totals: AnnualReport['totals'];
  arch: AnnualReport['profile']['archetype_id'];
  background: string;
  paper: string;
  primary: string;
  highlight: string;
  secondary: string;
  ink: string;
  foreground: string;
  accent: string;
  base: string;
  spark: string;
  glow: string;
  ice: string;
  localize: (zh: string, english: string) => string;
  rand: () => number;
  addDef: (def: string) => void;
  grad: (colors: [string, number?][], rad?: boolean, angle?: number) => string;
  linear: (...args: string[]) => string;
  haloFill: (col: string, op?: number) => string;
  ellipse: (
    x: number,
    y: number,
    rx: number,
    ry: number,
    f: string,
    op?: number,
    stroke?: string,
    w?: number,
    rot?: number,
  ) => string;
  dot: (x: number, y: number, r: number, f: string, op?: number) => string;
  path: (p: string, col: string, w?: number, op?: number, fill?: string) => string;
  text: (
    x: number,
    y: number,
    str: string,
    size: number,
    wt?: number,
    col?: string,
    anchor?: string,
    ls?: number,
    maxWidth?: number,
  ) => string;
  star: (x: number, y: number, r: number, col?: string) => string;
  nodeDot: (x: number, y: number, r: number, bold?: boolean) => string;
  polar: (r: number, t: number, y?: number) => [number, number];
  left: (y: number, msg: string, size?: number, color?: string, weight?: number) => string;
  center: (y: number, msg: string, size: number, weight?: number, color?: string) => string;
  aura: (x: number, y: number, r: number, c: string, o: number) => string;
  note: (y: number, str: string, color?: string, fs?: number) => string;
  passportLabel: () => string;
  dateCaption: (y: number, fs?: number) => string;
  fmt: (n: number) => string;
  safeCacheHitPct: number;
  formatPct: (v: number) => string;
  leader: () => {
    top: { display_name?: string; share_pct?: number; tokens?: number; requests?: number } | null;
    share: string;
  };
  rhythm: () => { h: number[]; maximum: number; peak: number; hh: (i: number) => string };
  profileReason: () => string;
}

export function createOrbitCanvas(
  annual: AnnualReport,
  chapter: AnnualSlideId | 'chronicle',
  ctx: Pick<AnnualSlideRenderContext, 'isEn' | 'atm' | 'uid' | 'hideCost'>,
  height: number,
): { canvas: OrbitCanvas; backdrop: string; getDefs: () => string } {
  const long = chapter === 'chronicle';
  const en = ctx.isEn;
  const light = !ctx.atm.isDark;
  const localize = (zh: string, english: string) => (en ? english : zh);
  const period = annual.year
    ? String(annual.year)
    : annual.is_rolling_365
      ? '365D'
      : localize('全历史', 'ALL TIME');
  const rawDays = annual.coverage.active_days;
  const days = typeof rawDays === 'number' && Number.isFinite(rawDays) && rawDays >= 0 ? Math.round(rawDays) : 0;
  const totals = annual.totals;
  const arch = annual.profile.archetype_id;
  let seed = 137 + days;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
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
  const foreground = light ? '#11142a' : '#fffaff';
  const accent = light ? ink : highlight;
  const base = light ? paper : background;
  let defs = '';
  let id = 0;

  const addDef = (def: string) => {
    defs += def;
  };
  function grad(colors: [string, number?][], rad = false, angle = 0) {
    const name = ctx.uid + '-orbit-' + id++;
    const tag = rad ? 'radialGradient' : 'linearGradient';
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
  const linear = (...args: string[]) => grad(args.map((x) => [x]));
  const haloFill = (col: string, op = 1) =>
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

  // Preserve exact call order of haloFill, starfield rand(), glow, ice for byte-identical SVG defs & coordinates
  const backdrop =
    `<rect width="1080" height="${height}" fill="${base}"/>` +
    dot(530, 698, 802, haloFill(primary, light ? 0.17 : 0.38)) +
    repeatSvg(long ? 470 : 225, () =>
      dot(
        fix(rand() * 1080),
        fix(117 + rand() * (height - 400)),
        fix(rand() * 1.8 + 0.3),
        spark,
        fix(rand() * (light ? 0.34 : 0.67)),
      ),
    );
  const glow = linear(primary, secondary, highlight, '#fff', highlight, primary);
  const ice = linear(primary, highlight, '#fff', secondary, primary);

  const fmt = (n: number) => (Number.isFinite(n) ? Math.round(n) : 0).toLocaleString('en-US');
  const safeCacheHitPct = Number.isFinite(totals.overall_cache_hit_pct)
    ? Math.max(0, Math.min(100, Math.round(totals.overall_cache_hit_pct * 10) / 10))
    : 0;
  const formatPct = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(1));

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
    const h = Array.from({ length: 24 }, (_, i) => {
      const raw = Array.isArray(hours) ? Number(hours[i]) : 0;
      return Number.isFinite(raw) && raw > 0 ? raw : 0;
    });
    const maximum = Math.max(...h);
    const peak = h.indexOf(maximum);
    const hh = (i: number) => String(i).padStart(2, '0');
    return { h, maximum, peak, hh };
  }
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
      '并肩走过 ' + fmt(days) + ' 天 · 留下 ' + fmt(totals.total_sessions) + ' 场对话',
      fmt(days) +
        (days === 1 ? ' day' : ' days') +
        ' together · ' +
        fmt(totals.total_sessions) +
        (totals.total_sessions === 1 ? ' conversation' : ' conversations'),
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
    const rawRequests = totals.total_requests;
    const safeRequests = Number.isFinite(rawRequests) && rawRequests > 0 ? rawRequests : 0;
    const avgDaily = safeRequests > 0 ? Math.round(safeRequests / Math.max(1, days)) : 0;
    const reasoningPct =
      typeof reasoning === 'number' && Number.isFinite(reasoning) && reasoning > 0
        ? Math.min(100, Math.round(reasoning * 10) / 10)
        : null;
    const rawStreakDays = annual.longest_streak_range?.days ?? 0;
    const streakDays = Number.isFinite(rawStreakDays) && rawStreakDays > 1 ? Math.round(rawStreakDays) : 0;
    const rawModelCount = modelData.model_count;
    const modelCount =
      typeof rawModelCount === 'number' && Number.isFinite(rawModelCount) && rawModelCount > 1
        ? Math.round(rawModelCount)
        : 0;
    const leadSharePct =
      typeof model.top?.share_pct === 'number' && Number.isFinite(model.top.share_pct) && model.top.share_pct > 0
        ? model.top.share_pct
        : 0;
    const leadModelName = modelLabel(model.top?.display_name || annual.model_bond.top_model_display_name);
    const reasons: Record<string, string> = {
      marathon_debugger:
        deepThreadPct === null
          ? fallback
          : localize(
              '难题从不浅尝辄止，' + formatPct(deepThreadPct) + '% 的对话超过 20 步',
              'Never stopping halfway · ' + formatPct(deepThreadPct) + '% of sessions past 20 turns',
            ),
      deep_reasoner:
        reasoningPct === null
          ? fallback
          : localize(
              formatPct(reasoningPct) + '% 的推理时刻，你都选择把问题想透',
              'Deep reasoning on ' + formatPct(reasoningPct) + '% of tracked turns',
            ),
      loyal_craftsman:
        leadSharePct <= 0 || model.share === '—'
          ? fallback
          : localize(
              '你把 ' + model.share + ' 的算力，都交给了 ' + leadModelName,
              model.share + ' of your tokens trusted to ' + leadModelName,
            ),
      cache_architect:
        safeCacheHitPct <= 0
          ? fallback
          : localize(
              formatPct(safeCacheHitPct) + '% 的前文自然延续，从不重复铺垫',
              formatPct(safeCacheHitPct) + '% context carried forward without repeating',
            ),
      polyglot_orchestrator:
        modelCount <= 1 || leadSharePct <= 0 || model.share === '—'
          ? fallback
          : localize(
              '在 ' + fmt(modelCount) + ' 款模型间自如切换，主力占 ' + model.share,
              'Switching across ' + fmt(modelCount) + ' models · ' + model.share + ' on lead',
            ),
      high_velocity_shipper:
        avgDaily <= 0
          ? fallback
          : localize(
              '节奏飞快，每个编码日推进 ' + fmt(avgDaily) + ' 次调用',
              'Fast-paced craft · ' + fmt(avgDaily) + (avgDaily === 1 ? ' exchange' : ' exchanges') + ' every active day',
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
      steady_craftsman:
        streakDays <= 1
          ? fallback
          : localize(
              '并肩 ' + fmt(days) + ' 个编码日，最长连续 ' + fmt(streakDays) + ' 天不断档',
              fmt(days) + ' active days · a ' + fmt(streakDays) + '-day unbroken streak',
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
    const labelId = ctx.uid + '-passport';
    const curve = 'M151 594 A389 389 0 0 1 929 594';
    const msg = localize('开 发 者 护 照', 'DEVELOPER PASSPORT');
    defs += '<path id="' + labelId + '" d="' + curve + '"/>';
    return `<text font-size="39" font-weight="570" letter-spacing="1.1" fill="${accent}" text-anchor="middle"><textPath href="#${labelId}" startOffset="50%">${escapeXml(msg)}</textPath></text>`;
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

  const canvas: OrbitCanvas = {
    annual,
    ctx,
    en,
    light,
    period,
    days,
    totals,
    arch,
    background,
    paper,
    primary,
    highlight,
    secondary,
    ink,
    foreground,
    accent,
    base,
    spark,
    glow,
    ice,
    localize,
    rand,
    addDef,
    grad,
    linear,
    haloFill,
    ellipse,
    dot,
    path,
    text,
    star,
    nodeDot,
    polar,
    left,
    center,
    aura,
    note,
    passportLabel,
    dateCaption,
    fmt,
    safeCacheHitPct,
    formatPct,
    leader,
    rhythm,
    profileReason,
  };

  return { canvas, backdrop, getDefs: () => defs };
}

export function renderOrbitPlanet(c: OrbitCanvas): string {
  const { annual, ctx, days, light, primary, highlight, secondary, background, ink, foreground, glow, ice } = c;
  const { dot, ellipse, grad, haloFill, path, star, polar, rand, addDef } = c;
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
  addDef(`<radialGradient id="${core}" cx=".29" cy=".12" r=".89">
       <stop stop-color="#d6f9ff"/><stop offset=".13" stop-color="#80ceff"/>
       <stop offset=".38" stop-color="#5451ed"/><stop offset=".7" stop-color="#181051"/>
       <stop offset=".93" stop-color="#050721"/><stop offset="1" stop-color="#5536a0"/>
    </radialGradient>`);
  artwork += dot(540, 720, 315, 'url(#' + core + ')');
  artwork += `<g transform="translate(540 720) rotate(${tilt})">`;
  artwork +=
    repeatSvg(94, (i) => {
      const latitude = ((i + 1) * PI) / 95;
      const width = fix(313 * sin(latitude));
      const y = fix(-313 * cos(latitude));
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
    const r = 396 + i * 3.8;
    const h = 90 + i * 1.25 + rand() * 10;
    return path(`M-${r} 0 A${r} ${h} 0 0 0 ${r} 0`, glow, rand() * 3 + 0.6, rand() * 0.76 + 0.19);
  });
  artwork += repeatSvg(780, (i) => {
    const t = rand() * PI;
    const r = 382 + rand() * 470;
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
    const tok = Number.isFinite(row.month_tokens) && row.month_tokens > 0 ? row.month_tokens : 0;
    if (i >= 0 && i < 12 && tok > 0) monthTotals[i] = monthTotals[i]! + tok;
  }
  const brightest = Math.max(1, ...monthTotals);
  const halo = haloFill(light ? primary : highlight, light ? 0.36 : 1);
  artwork += repeatSvg(12, (i) => {
    if (!monthTotals[i]) return '';
    const t = ((i + 0.5) * tau) / 12;
    const r = 4 + 15 * sqrt(monthTotals[i]! / brightest);
    const [x, y] = polar(365, t);
    return light
      ? dot(x, y, r * 2.8, halo) + dot(x, y, r, primary) + dot(x, y, fix(r * 0.48), '#ffffff', 0.92)
      : dot(x, y, r * 3, halo) + dot(x, y, r, foreground);
  });
  artwork += star(861, 907, 23);
  return artwork;
}

export function renderOrbitSeal(c: OrbitCanvas): string {
  const { arch, primary, secondary, highlight, background, foreground, accent, glow, ice } = c;
  const { dot, ellipse, grad, haloFill, linear, path, star, polar } = c;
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
      const cy = y - 104 + j * 48;
      const pts = [
        [540, cy - 134],
        [802, cy],
        [540, cy + 134],
        [278, cy],
      ];
      const side = `M278 ${cy}l262 134 262 -134v30l-262 134 -262 -134Z`;
      artwork += path(side, '#fff', 1.7, 1, linear(primary, secondary, '#fff', primary, highlight));
      artwork += path(
        'M' + pts.join('L') + 'Z',
        ice,
        4,
        1,
        grad([[primary], [background], [primary]], false, 42),
      );
      artwork += repeatSvg(14, (i) => {
        const w = 249 - 16 * i;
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
export function renderOrbitMonthlyContours(
  c: OrbitCanvas,
  curveY: number[],
  start: number,
  dx: number,
  bottom: number,
  wave: string,
  layers: number,
): string {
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
    return c.path(d, wave, i === 0 ? 5 : 1.8, 1 - fraction * 0.9);
  });
}
