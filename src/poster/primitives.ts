import {
  formatHumanDateRange,
  type AnnualDailyActivityCell,
  type AnnualMilestone,
  type AnnualReport,
} from '../annual-report.js';
import {
  GRAVITY_ARCH_INNER_PATH,
  GRAVITY_ARCH_OUTER_PATH,
  type SlideAtmosphere,
} from './types.js';
import {
  MONO_FONT,
  NUM_STYLE,
  SANS_FONT,
  getModelVisual,
} from './tokens.js';
import {
  escapeXml,
  estimateTextWidthPx,
  truncateVisual,
} from './text-layout.js';

export function renderArchMark(
  x: number,
  y: number,
  size: number,
  variant: 'mono' | 'color',
  uid: string,
  monoColor: string,
  monoOpacity: number,
  isDark: boolean,
): string {
  if (variant === 'mono') {
    const sc = size / 100;
    return `<g aria-label="GravityBox Icon" transform="translate(${x.toFixed(1)},${y.toFixed(1)}) scale(${sc.toFixed(4)})" opacity="${monoOpacity}"><path d="${GRAVITY_ARCH_OUTER_PATH}" fill="${monoColor}" /><path d="${GRAVITY_ARCH_INNER_PATH}" fill="${monoColor}" opacity="0.82" /></g>`;
  }
  const r = Math.round(size * 0.24);
  const inset = size * 0.10;
  const sc = (size - inset * 2) / 100;
  const strokeCol = isDark ? 'rgba(255,255,255,0.22)' : 'rgba(15,23,42,0.12)';
  return [
    `<g aria-label="GravityBox Icon">`,
    `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${size}" height="${size}" rx="${r}" fill="url(#gb-sq-${uid})" stroke="${strokeCol}" stroke-width="1" />`,
    `<g transform="translate(${(x + inset).toFixed(1)},${(y + inset).toFixed(1)}) scale(${sc.toFixed(4)})">`,
    `<path d="${GRAVITY_ARCH_OUTER_PATH}" fill="url(#gb-ao-${uid})" />`,
    `<path d="${GRAVITY_ARCH_INNER_PATH}" fill="url(#gb-ai-${uid})" />`,
    `</g>`,
    `</g>`,
  ].join('');
}

export function renderGlassRect(
  x: number,
  y: number,
  w: number,
  h: number,
  rx: number,
  atm: SlideAtmosphere,
  uid: string,
  opts: { alt?: boolean; strong?: boolean; shadow?: boolean; flatShadow?: boolean } = {},
): string {
  const fill = opts.alt ? atm.surfaceAlt : atm.surface;
  const stroke = opts.strong
    ? (atm.isDark ? `url(#rim-${uid})` : atm.borderStrong)
    : atm.border;
  const sw = opts.strong ? 1.35 : 1.0;
  const useFlatShadow = !atm.isDark && Boolean(opts.flatShadow);
  const sh = !atm.isDark && !useFlatShadow && opts.shadow !== false ? ` filter="url(#sh-${uid})"` : '';
  const flatShadowEl = useFlatShadow
    ? `<rect x="${(x + 0.5).toFixed(1)}" y="${(y + 5).toFixed(1)}" width="${(w - 1).toFixed(1)}" height="${h.toFixed(1)}" rx="${rx}" fill="rgba(15,23,42,0.022)" /><rect x="${x.toFixed(1)}" y="${(y + 2).toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="${rx}" fill="rgba(15,23,42,0.032)" />`
    : '';
  const inset = Math.min(w * 0.25, Math.max(16, rx * 0.85));
  const rimLight = w > inset * 2 + 8
    ? `<line x1="${(x + inset).toFixed(1)}" y1="${(y + 1.1).toFixed(1)}" x2="${(x + w - inset).toFixed(1)}" y2="${(y + 1.1).toFixed(1)}" stroke="url(#spec-${uid})" stroke-width="1.1" stroke-linecap="round" />`
    : '';
  return `${flatShadowEl}<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="${rx}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}"${sh} />${rimLight}`;
}

export function renderAtmosphereShell(
  width: number,
  height: number,
  atm: SlideAtmosphere,
  uid: string,
  body: string,
  extraDefs = '',
  withArcs = false,
  forPdf = false,
): string {
  const regColor = atm.isDark ? '#FFFFFF' : '#0F172A';
  const regMarks = [
    [26, 26],
    [width - 26, 26],
    [26, height - 26],
    [width - 26, height - 26],
  ]
    .map(
      ([mx, my]) =>
        `<g opacity="${atm.isDark ? '0.13' : '0.10'}"><line x1="${mx! - 5}" y1="${my!}" x2="${mx! + 5}" y2="${my!}" stroke="${regColor}" stroke-width="1" /><line x1="${mx!}" y1="${my! - 5}" x2="${mx!}" y2="${my! + 5}" stroke="${regColor}" stroke-width="1" /></g>`,
    )
    .join('');

  const fieldArcs = withArcs
    ? [260, 410, 580, 780]
        .map(
          (rad, i) =>
            `<circle cx="${Math.round(width * 0.78)}" cy="${Math.round(height * 0.30)}" r="${rad}" fill="none" stroke="${regColor}" stroke-width="1" stroke-dasharray="${i === 1 ? '5 10' : 'none'}" opacity="${((atm.isDark ? 0.045 : 0.038) * (1 - i * 0.16)).toFixed(4)}" />`,
        )
        .join('')
    : '';

  const specMidOp = atm.isDark ? '0.34' : '0.88';
  const disableGrain = forPdf || height > 2200;
  const grainDef = disableGrain
    ? ''
    : `<filter id="grain-${uid}" x="0%" y="0%" width="100%" height="100%"><feTurbulence type="fractalNoise" baseFrequency="0.78" numOctaves="2" stitchTiles="stitch"/></filter>`;
  const grainLayer = disableGrain
    ? ''
    : `<rect width="${width}" height="${height}" filter="url(#grain-${uid})" opacity="0.025" />`;

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<defs>`,
    `<linearGradient id="gb-ao-${uid}" x1="0.1" y1="0.72" x2="0.88" y2="0.14"><stop offset="0%" stop-color="#3588FD"/><stop offset="30%" stop-color="#38BDF8"/><stop offset="50%" stop-color="#4ECB71"/><stop offset="70%" stop-color="#F59E0B"/><stop offset="86%" stop-color="#FF5252"/><stop offset="100%" stop-color="#7B61FF"/></linearGradient>`,
    `<linearGradient id="gb-ai-${uid}" x1="0.5" y1="0" x2="0.5" y2="1"><stop offset="0%" stop-color="#8B72C8"/><stop offset="50%" stop-color="#458EF5"/><stop offset="100%" stop-color="#3B82F6"/></linearGradient>`,
    `<linearGradient id="gb-sq-${uid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#FFFFFF"/><stop offset="100%" stop-color="#EEF2F8"/></linearGradient>`,
    `<linearGradient id="bg-${uid}" x1="0.06" y1="0" x2="0.92" y2="1"><stop offset="0%" stop-color="${atm.bgTop}"/><stop offset="50%" stop-color="${atm.bgMid}"/><stop offset="100%" stop-color="${atm.bgBottom}"/></linearGradient>`,
    `<radialGradient id="g1-${uid}" cx="${atm.g1Cx}" cy="${atm.g1Cy}" r="72%"><stop offset="0%" stop-color="${atm.g1}" stop-opacity="${atm.g1Op}"/><stop offset="36%" stop-color="${atm.g1}" stop-opacity="${(atm.g1Op * 0.46).toFixed(3)}"/><stop offset="70%" stop-color="${atm.g1}" stop-opacity="${(atm.g1Op * 0.12).toFixed(3)}"/><stop offset="100%" stop-color="${atm.g1}" stop-opacity="0"/></radialGradient>`,
    `<radialGradient id="g2-${uid}" cx="${atm.g2Cx}" cy="${atm.g2Cy}" r="68%"><stop offset="0%" stop-color="${atm.g2}" stop-opacity="${atm.g2Op}"/><stop offset="40%" stop-color="${atm.g2}" stop-opacity="${(atm.g2Op * 0.42).toFixed(3)}"/><stop offset="74%" stop-color="${atm.g2}" stop-opacity="${(atm.g2Op * 0.10).toFixed(3)}"/><stop offset="100%" stop-color="${atm.g2}" stop-opacity="0"/></radialGradient>`,
    `<linearGradient id="rim-${uid}" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${atm.rimStart}"/><stop offset="50%" stop-color="${atm.border}"/><stop offset="100%" stop-color="${atm.rimEnd}"/></linearGradient>`,
    `<linearGradient id="spec-${uid}" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="#FFFFFF" stop-opacity="0"/><stop offset="50%" stop-color="#FFFFFF" stop-opacity="${specMidOp}"/><stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/></linearGradient>`,
    `<filter id="sh-${uid}" x="-8%" y="-8%" width="116%" height="122%"><feDropShadow dx="0" dy="8" stdDeviation="16" flood-color="#0F172A" flood-opacity="0.055"/></filter>`,
    grainDef,
    extraDefs,
    `</defs>`,
    `<rect width="${width}" height="${height}" fill="url(#bg-${uid})" />`,
    `<rect class="gb-anim-fade" width="${width}" height="${height}" fill="url(#g1-${uid})" />`,
    `<rect class="gb-anim-fade" width="${width}" height="${height}" fill="url(#g2-${uid})" />`,
    grainLayer,
    fieldArcs,
    regMarks,
    body,
    `</svg>`,
  ].join('');
}

export function renderEditorialMasthead(
  width: number,
  padX: number,
  y: number,
  tag: string,
  slideIdx: number,
  totalSlides: number,
  nickname: string,
  atm: SlideAtmosphere,
  uid: string,
  hideProgressDots = false,
  isAllTime = false,
): string {
  const hasCjkTag = /[\u4e00-\u9fff]/.test(tag);
  const tagFont = hasCjkTag ? SANS_FONT : MONO_FONT;
  const tagLs = hasCjkTag ? 1.2 : 1.8;
  const tagTextW = estimateTextWidthPx(tag, 18, 700, !hasCjkTag) + tag.length * (hasCjkTag ? 1.1 : 1.5);
  let dx = padX + Math.round(tagTextW) + 22;
  let tagEl: string;
  if (isAllTime) {
    const badgeW = Math.ceil(tagTextW + 28);
    const badgeBg = atm.isDark ? 'rgba(226,232,240,0.12)' : 'rgba(180,83,9,0.09)';
    const badgeStroke = atm.isDark ? 'rgba(251,191,36,0.48)' : 'rgba(180,83,9,0.34)';
    const badgeFg = atm.isDark ? '#FDE68A' : '#92400E';
    tagEl = `<rect x="${padX}" y="${y - 21}" width="${badgeW}" height="32" rx="16" fill="${badgeBg}" stroke="${badgeStroke}" stroke-width="1.1" /><text x="${(padX + badgeW / 2).toFixed(1)}" y="${y - 5}" text-anchor="middle" dominant-baseline="central" font-family="${tagFont}" font-size="17" font-weight="700" letter-spacing="${tagLs}" fill="${badgeFg}">${escapeXml(tag)}</text>`;
    dx = padX + badgeW + 16;
  } else {
    tagEl = `<text x="${padX}" y="${y}" font-family="${tagFont}" font-size="18.5" font-weight="700" letter-spacing="${tagLs}" fill="${atm.textPrimary}" opacity="0.88">${escapeXml(tag)}</text>`;
  }

  const dotY = y - 5;
  const beads: string[] = [];
  if (!hideProgressDots && totalSlides > 1) {
    for (let i = 0; i < totalSlides; i++) {
      const act = i === slideIdx;
      const bw = act ? 22 : 6;
      beads.push(
        `<rect x="${dx}" y="${dotY - 3}" width="${bw}" height="6" rx="3" fill="${act ? atm.accent : atm.textPrimary}" opacity="${act ? '0.95' : '0.22'}" />`,
      );
      dx += bw + 6;
    }
  }
  let nickEl = '';
  if (nickname) {
    const lbl = `@${nickname}`;
    const px = dx + (beads.length > 0 ? 14 : 4);
    const maxW = Math.max(0, width - padX - 42 - px);
    if (maxW >= 72) {
      const pw = Math.min(maxW, Math.ceil(estimateTextWidthPx(lbl, 16, 700, true) + 28));
      const maxChars = Math.max(6, Math.floor((pw - 24) / 10));
      nickEl = `<rect x="${px}" y="${y - 20}" width="${pw}" height="30" rx="15" fill="${atm.soft}" stroke="${atm.borderStrong}" stroke-width="1" /><text x="${(px + pw / 2).toFixed(1)}" y="${y - 5}" text-anchor="middle" dominant-baseline="central" font-family="${MONO_FONT}" font-size="16" font-weight="700" fill="${atm.accent}">${escapeXml(truncateVisual(lbl, maxChars))}</text>`;
    }
  }
  const rightMark = renderArchMark(
    width - padX - 24,
    y - 18,
    24,
    'mono',
    uid,
    atm.textPrimary,
    atm.isDark ? 0.55 : 0.45,
    atm.isDark,
  );
  return `<g class="gb-anim-fade">${tagEl}${beads.join('')}${nickEl}${rightMark}</g>`;
}

/**
 * Ultra-clean ~48px Minimal Gallery Colophon (ZERO QR code, ZERO GitHub repo URL, ZERO ad tagline).
 */
export function renderMinimalColophon(
  width: number,
  footerY: number,
  padX: number,
  atm: SlideAtmosphere,
  uid: string,
  rightStamp: string,
): string {
  const cy = footerY + 26;
  return [
    `<g aria-label="Minimal Colophon">`,
    `<line x1="${padX}" y1="${footerY}" x2="${width - padX}" y2="${footerY}" stroke="${atm.border}" stroke-width="1" opacity="0.85" />`,
    renderArchMark(padX, cy - 11, 22, 'color', uid, atm.textPrimary, 0.8, atm.isDark),
    `<text x="${padX + 32}" y="${cy}" dominant-baseline="central" font-family="${SANS_FONT}" font-size="17" font-weight="700" letter-spacing="0.2" fill="${atm.textSecondary}">GravityBox</text>`,
    `<text x="${width - padX}" y="${cy}" text-anchor="end" dominant-baseline="central" font-family="${MONO_FONT}" font-size="15.5" font-weight="600" letter-spacing="1.6" fill="${atm.textMuted}">${escapeXml(rightStamp)}</text>`,
    `</g>`,
  ].join('');
}

export function renderModelGlyph(
  name: string,
  cx: number,
  cy: number,
  r: number,
  color: string,
  isDark: boolean,
): string {
  const vis = getModelVisual(name, isDark);
  const ring = `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(1)}" fill="${color}" fill-opacity="${isDark ? '0.15' : '0.11'}" stroke="${color}" stroke-opacity="0.42" stroke-width="1.2" />`;
  if (vis.family.startsWith('claude')) {
    const rays: string[] = [];
    for (let i = 0; i < 8; i++) {
      const a = (i * Math.PI) / 4;
      const r1 = r * (vis.family === 'claude_hollow' ? 0.28 : 0.16);
      const r2 = i % 2 === 0 ? r * 0.62 : r * 0.44;
      rays.push(
        `<line x1="${(cx + Math.cos(a) * r1).toFixed(1)}" y1="${(cy + Math.sin(a) * r1).toFixed(1)}" x2="${(cx + Math.cos(a) * r2).toFixed(1)}" y2="${(cy + Math.sin(a) * r2).toFixed(1)}" stroke="${color}" stroke-width="${i % 2 === 0 ? 2.2 : 1.6}" stroke-linecap="round" />`,
      );
    }
    const core =
      vis.family === 'claude_hollow'
        ? `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.16).toFixed(1)}" fill="none" stroke="${color}" stroke-width="1.6" />`
        : `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.14).toFixed(1)}" fill="${color}" />`;
    return ring + rays.join('') + core;
  }
  if (vis.family === 'gemini') {
    const s = r * 0.60;
    const c = s * 0.24;
    const d = `M${cx.toFixed(1)} ${(cy - s).toFixed(1)} Q${(cx + c).toFixed(1)} ${(cy - c).toFixed(1)} ${(cx + s).toFixed(1)} ${cy.toFixed(1)} Q${(cx + c).toFixed(1)} ${(cy + c).toFixed(1)} ${cx.toFixed(1)} ${(cy + s).toFixed(1)} Q${(cx - c).toFixed(1)} ${(cy + c).toFixed(1)} ${(cx - s).toFixed(1)} ${cy.toFixed(1)} Q${(cx - c).toFixed(1)} ${(cy - c).toFixed(1)} ${cx.toFixed(1)} ${(cy - s).toFixed(1)} Z`;
    return ring + `<path d="${d}" fill="${color}" />`;
  }
  if (vis.family === 'gpt') {
    const pts = Array.from({ length: 6 }, (_, i) => {
      const a = ((i * 60 - 30) * Math.PI) / 180;
      return `${(cx + Math.cos(a) * r * 0.56).toFixed(1)},${(cy + Math.sin(a) * r * 0.56).toFixed(1)}`;
    }).join(' ');
    return (
      ring
      + `<polygon points="${pts}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" /><circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.17).toFixed(1)}" fill="${color}" />`
    );
  }
  const s = r * 0.54;
  return (
    ring
    + `<polygon points="${cx.toFixed(1)},${(cy - s).toFixed(1)} ${(cx + s * 0.82).toFixed(1)},${cy.toFixed(1)} ${cx.toFixed(1)},${(cy + s).toFixed(1)} ${(cx - s * 0.82).toFixed(1)},${cy.toFixed(1)}" fill="${color}" fill-opacity="0.88" />`
  );
}

export function renderOdometer(
  valStr: string,
  x: number,
  y: number,
  w: number,
  h: number,
  atm: SlideAtmosphere,
  uid: string,
): { defs: string; body: string } {
  const chars = [...String(valStr || '0')];
  const gap = 12;
  const dotW = 30;
  const nonDot = chars.filter(c => c !== '.').length;
  const dots = chars.length - nonDot;
  const tileW = Math.min(132, Math.floor((w - gap * Math.max(0, chars.length - 1) - dots * dotW) / Math.max(1, nonDot)));
  const tileH = Math.min(208, h);
  const totalW = nonDot * tileW + dots * dotW + gap * Math.max(0, chars.length - 1);
  let cx = x + Math.round((w - totalW) / 2);
  const isDark = atm.isDark;

  const defs = [
    `<linearGradient id="ot-${uid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${isDark ? '#253759' : '#FFFFFF'}"/><stop offset="100%" stop-color="${isDark ? '#152238' : '#F2F5FA'}"/></linearGradient>`,
    `<linearGradient id="ob-${uid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${isDark ? '#0D1627' : '#E9EFF8'}"/><stop offset="100%" stop-color="${isDark ? '#182843' : '#FFFFFF'}"/></linearGradient>`,
    `<linearGradient id="ou-${uid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${atm.accent}" stop-opacity="${isDark ? '0.32' : '0.96'}"/><stop offset="100%" stop-color="${atm.accent}" stop-opacity="${isDark ? '0.16' : '0.82'}"/></linearGradient>`,
    `<radialGradient id="ofl-${uid}" cx="50%" cy="50%" r="50%"><stop offset="0%" stop-color="${atm.accent}" stop-opacity="${isDark ? '0.26' : '0.12'}"/><stop offset="100%" stop-color="${atm.accent}" stop-opacity="0"/></radialGradient>`,
    `<filter id="osh-${uid}" x="-12%" y="-12%" width="124%" height="136%"><feDropShadow dx="0" dy="${isDark ? '12' : '9'}" stdDeviation="${isDark ? '16' : '13'}" flood-color="${isDark ? '#040814' : '#334155'}" flood-opacity="${isDark ? '0.48' : '0.13'}"/></filter>`,
  ].join('');

  const floorGlow = `<ellipse cx="${(x + w / 2).toFixed(1)}" cy="${y + tileH + 14}" rx="${Math.round(totalW * 0.48)}" ry="26" fill="url(#ofl-${uid})" />`;
  const tiles = chars
    .map((ch, idx) => {
      const isDot = ch === '.';
      const cw = isDot ? dotW : tileW;
      const isUnit = /[A-Za-z]/.test(ch);
      const midY = y + Math.round(tileH / 2);
      const fs = Math.min(Math.round(tileH * 0.50), cw >= 110 ? 104 : cw >= 88 ? 88 : 72);
      const el = isDot
        ? (() => {
            const dcx = cx + cw / 2;
            const dcy = y + Math.round(tileH * 0.72);
            const pedH = Math.round(tileH * 0.42);
            const pedY = y + tileH - pedH - 12;
            return [
              `<g class="gb-anim-flap" style="--i:${idx}">`,
              `<rect x="${cx + 2}" y="${pedY}" width="${cw - 4}" height="${pedH}" rx="12" fill="${isDark ? 'rgba(255,255,255,0.06)' : 'rgba(255,255,255,0.90)'}" stroke="${isDark ? 'rgba(255,255,255,0.14)' : 'rgba(15,23,42,0.10)'}" stroke-width="1" />`,
              `<circle cx="${dcx.toFixed(1)}" cy="${dcy}" r="11" fill="${atm.accent}" opacity="0.22" />`,
              `<circle cx="${dcx.toFixed(1)}" cy="${dcy}" r="5.5" fill="${atm.accent}" />`,
              `</g>`,
            ].join('');
          })()
        : [
            `<g class="gb-anim-flap" style="--i:${idx}" filter="url(#osh-${uid})">`,
            `<rect x="${cx}" y="${y}" width="${cw}" height="${tileH}" rx="24" fill="${isUnit ? `url(#ou-${uid})` : `url(#ob-${uid})`}" stroke="${isUnit ? atm.accent : isDark ? 'rgba(255,255,255,0.20)' : 'rgba(15,23,42,0.13)'}" stroke-width="${isUnit ? '1.8' : '1.3'}" />`,
            `<path d="M${cx + 1} ${y + 24} Q${cx + 1} ${y + 1} ${cx + 24} ${y + 1} L${cx + cw - 24} ${y + 1} Q${cx + cw - 1} ${y + 1} ${cx + cw - 1} ${y + 24} L${cx + cw - 1} ${midY} L${cx + 1} ${midY} Z" fill="${isUnit ? '#FFFFFF' : `url(#ot-${uid})`}" fill-opacity="${isUnit ? '0.12' : '1'}" />`,
            `<line x1="${cx + 4}" y1="${midY}" x2="${cx + cw - 4}" y2="${midY}" stroke="${isDark ? 'rgba(0,0,0,0.74)' : 'rgba(15,23,42,0.18)'}" stroke-width="${isDark ? '2.8' : '1.5'}" />`,
            `<line x1="${cx + 4}" y1="${(midY + 2.0).toFixed(1)}" x2="${cx + cw - 4}" y2="${(midY + 2.0).toFixed(1)}" stroke="${isDark ? 'rgba(255,255,255,0.16)' : 'rgba(255,255,255,0.96)'}" stroke-width="1" />`,
            `<rect x="${cx + 5}" y="${midY - 7}" width="4" height="14" rx="2" fill="${isDark ? '#0B1220' : '#CBD5E1'}" stroke="${isDark ? 'rgba(255,255,255,0.18)' : 'rgba(15,23,42,0.16)'}" stroke-width="0.8" />`,
            `<rect x="${cx + cw - 9}" y="${midY - 7}" width="4" height="14" rx="2" fill="${isDark ? '#0B1220' : '#CBD5E1'}" stroke="${isDark ? 'rgba(255,255,255,0.18)' : 'rgba(15,23,42,0.16)'}" stroke-width="0.8" />`,
            `<text x="${(cx + cw / 2).toFixed(1)}" y="${midY + 2}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" style="${NUM_STYLE}" font-size="${fs}" font-weight="800" fill="${isUnit ? (isDark ? atm.accent : '#FFFFFF') : isDark ? '#F8FAFC' : '#0F172A'}">${escapeXml(ch)}</text>`,
            `</g>`,
          ].join('');
      cx += cw + gap;
      return el;
    })
    .join('');

  return { defs, body: floorGlow + tiles };
}

export function renderPolarAstrolabe(
  hourly: readonly number[],
  peakHour: number | null,
  peakWindow: string,
  persona: string,
  cx: number,
  cy: number,
  r: number,
  atm: SlideAtmosphere,
  uid: string,
): { defs: string; body: string } {
  const safeHourly = Array.from({ length: 24 }, (_, i) => Math.max(0, Number(hourly[i] ?? 0)));
  const maxHr = Math.max(1, ...safeHourly);
  const innerR = r * 0.45;
  const outerMaxR = r * 0.82;
  const tickR = r * 0.89;
  const arcR = r * 0.96;
  const labelR = r * 1.15;

  const defs = `<radialGradient id="ast-${uid}" cx="50%" cy="50%" r="54%"><stop offset="0%" stop-color="${atm.accent}" stop-opacity="${atm.isDark ? '0.18' : '0.11'}"/><stop offset="65%" stop-color="${atm.accent}" stop-opacity="0.03"/><stop offset="100%" stop-color="${atm.accent}" stop-opacity="0"/></radialGradient>`;
  const parts: string[] = [
    `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 1.06).toFixed(1)}" fill="url(#ast-${uid})" />`,
    `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.45).toFixed(1)}" fill="none" stroke="${atm.border}" stroke-width="1" />`,
    `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.65).toFixed(1)}" fill="none" stroke="${atm.border}" stroke-width="1" stroke-dasharray="4 6" opacity="0.6" />`,
    `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.84).toFixed(1)}" fill="none" stroke="${atm.borderStrong}" stroke-width="1.1" opacity="0.7" />`,
  ];

  // Day (06:00-18:00) & Night (18:00-06:00) outer arcs
  const dayArc = `<path d="M${(cx + arcR).toFixed(1)} ${cy.toFixed(1)} A${arcR.toFixed(1)} ${arcR.toFixed(1)} 0 0 1 ${(cx - arcR).toFixed(1)} ${cy.toFixed(1)}" fill="none" stroke="${atm.isDark ? '#FDE68A' : '#D97706'}" stroke-width="2" stroke-opacity="${atm.isDark ? '0.24' : '0.26'}" stroke-dasharray="3 5" />`;
  const nightArc = `<path d="M${(cx - arcR).toFixed(1)} ${cy.toFixed(1)} A${arcR.toFixed(1)} ${arcR.toFixed(1)} 0 0 1 ${(cx + arcR).toFixed(1)} ${cy.toFixed(1)}" fill="none" stroke="${atm.alt}" stroke-width="2.2" stroke-opacity="${atm.isDark ? '0.36' : '0.32'}" />`;
  parts.push(dayArc, nightArc);

  if (peakHour !== null && peakHour >= 0 && peakHour < 24 && (safeHourly[peakHour] ?? 0) > 0) {
    const a1 = -Math.PI / 2 + ((peakHour - 1.35) / 24) * Math.PI * 2;
    const a2 = -Math.PI / 2 + ((peakHour + 1.35) / 24) * Math.PI * 2;
    const fx1 = cx + Math.cos(a1) * tickR;
    const fy1 = cy + Math.sin(a1) * tickR;
    const fx2 = cx + Math.cos(a2) * tickR;
    const fy2 = cy + Math.sin(a2) * tickR;
    parts.push(
      `<path d="M${cx.toFixed(1)} ${cy.toFixed(1)} L${fx1.toFixed(1)} ${fy1.toFixed(1)} A${tickR.toFixed(1)} ${tickR.toFixed(1)} 0 0 1 ${fx2.toFixed(1)} ${fy2.toFixed(1)} Z" fill="${atm.accent}" fill-opacity="${atm.isDark ? '0.10' : '0.09'}" />`,
      `<path d="M${fx1.toFixed(1)} ${fy1.toFixed(1)} A${tickR.toFixed(1)} ${tickR.toFixed(1)} 0 0 1 ${fx2.toFixed(1)} ${fy2.toFixed(1)}" fill="none" stroke="${atm.accent}" stroke-width="5.5" stroke-linecap="round" />`,
    );
  }

  const rayW = Math.max(7.5, r * 0.048);
  for (let hr = 0; hr < 24; hr++) {
    const val = safeHourly[hr] ?? 0;
    const ang = -Math.PI / 2 + (hr / 24) * Math.PI * 2;
    const cos = Math.cos(ang);
    const sin = Math.sin(ang);
    const ratio = val > 0 ? val / maxHr : 0;
    const dist = peakHour !== null ? Math.min(Math.abs(hr - peakHour), 24 - Math.abs(hr - peakHour)) : 99;
    const isPeak = val > 0 && dist <= 1;

    const t1 = tickR - (hr % 6 === 0 ? 7 : 3.5);
    const t2 = tickR;
    parts.push(
      `<line x1="${(cx + cos * t1).toFixed(1)}" y1="${(cy + sin * t1).toFixed(1)}" x2="${(cx + cos * t2).toFixed(1)}" y2="${(cy + sin * t2).toFixed(1)}" stroke="${hr % 6 === 0 ? atm.textSecondary : atm.textMuted}" stroke-width="${hr % 6 === 0 ? 2 : 1.1}" opacity="${hr % 6 === 0 ? 0.85 : 0.40}" />`,
    );

    const rStart = innerR + 8;
    const len = val > 0 ? Math.max(12, Math.pow(ratio, 0.78) * (outerMaxR - rStart)) : 5;
    const rEnd = rStart + len;
    const rayCol = isPeak ? atm.accent : val > 0 ? (atm.isDark ? '#FDE68A' : '#D97706') : atm.textMuted;
    const rayOp = val > 0 ? (isPeak ? 1.0 : 0.30 + ratio * 0.52) : 0.16;
    parts.push(
      `<line class="gb-anim-bar" style="--i:${hr}" x1="${(cx + cos * rStart).toFixed(1)}" y1="${(cy + sin * rStart).toFixed(1)}" x2="${(cx + cos * rEnd).toFixed(1)}" y2="${(cy + sin * rEnd).toFixed(1)}" stroke="${rayCol}" stroke-width="${rayW.toFixed(1)}" stroke-linecap="round" opacity="${rayOp.toFixed(2)}" />`,
    );
    if (hr === peakHour && val > 0) {
      parts.push(
        `<circle data-peak-beacon="true" cx="${(cx + cos * rEnd).toFixed(1)}" cy="${(cy + sin * rEnd).toFixed(1)}" r="${(rayW * 1.15).toFixed(1)}" fill="${atm.accent}" opacity="0.28" />`,
        `<circle cx="${(cx + cos * rEnd).toFixed(1)}" cy="${(cy + sin * rEnd).toFixed(1)}" r="${(rayW * 0.42).toFixed(1)}" fill="#FFFFFF" />`,
      );
    }
  }

  const cardinals: Array<[number, string]> = [
    [0, '00:00'],
    [6, '06:00'],
    [12, '12:00'],
    [18, '18:00'],
  ];
  for (const [hr, txt] of cardinals) {
    const a = -Math.PI / 2 + (hr / 24) * Math.PI * 2;
    const lx = cx + Math.cos(a) * labelR;
    const ly = cy + Math.sin(a) * labelR;
    parts.push(
      `<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${MONO_FONT}" font-size="${r < 220 ? 15.5 : 18.5}" font-weight="700" fill="${atm.textMuted}">${txt}</text>`,
    );
  }

  const windowDisplay = peakWindow && peakWindow !== '—' ? peakWindow : '—';
  const winFs = Math.round(r * (windowDisplay.length > 7 ? 0.112 : 0.128));
  parts.push(
    `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(innerR - 4).toFixed(1)}" fill="${atm.isDark ? '#0D0A08' : '#FFFFFF'}" stroke="${atm.borderStrong}" stroke-width="1.4" />`,
    `<text x="${cx.toFixed(1)}" y="${(cy - (r < 220 ? 11 : 14)).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${MONO_FONT}" font-size="${winFs}" font-weight="800" fill="${atm.textPrimary}">${escapeXml(windowDisplay)}</text>`,
    `<text x="${cx.toFixed(1)}" y="${(cy + (r < 220 ? 16 : 22)).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${SANS_FONT}" font-size="${r < 220 ? 15.5 : 19}" font-weight="700" fill="${atm.accent}">${escapeXml(persona)}</text>`,
  );

  return { defs, body: parts.join('') };
}

export function renderMicroMedal(
  category: AnnualMilestone['category'],
  cx: number,
  cy: number,
  r: number,
  uid: string,
  isDark: boolean,
): { defs: string; body: string } {
  const mats: Record<AnnualMilestone['category'], [string, string, string, string]> = {
    tokens: isDark ? ['#BAE6FD', '#38BDF8', '#1D4ED8', '#0D1E3B'] : ['#DBEAFE', '#2563EB', '#1E40AF', '#EFF6FF'],
    streak: isDark ? ['#FEF3C7', '#FBBF24', '#B45309', '#2A1B08'] : ['#FEF3C7', '#D97706', '#92400E', '#FFFBEB'],
    cache_saved: isDark ? ['#A7F3D0', '#34D399', '#047857', '#06261E'] : ['#D1FAE5', '#059669', '#065F46', '#ECFDF5'],
    active_days: isDark ? ['#E9D5FF', '#A78BFA', '#6D28D9', '#1D1036'] : ['#EDE9FE', '#7C3AED', '#5B21B6', '#F5F3FF'],
    session_depth: isDark ? ['#FBCFE8', '#F472B6', '#BE185D', '#2D0C1D'] : ['#FCE7F3', '#DB2777', '#9D174D', '#FDF2F8'],
    ssh: isDark ? ['#A5F3FC', '#22D3EE', '#0E7490', '#06212A'] : ['#CFFAFE', '#0891B2', '#155E75', '#ECFEFF'],
  };
  const [r0, r1, r2, face] = mats[category] ?? mats.tokens;
  const fg = isDark ? r0 : r2;
  const defs = `<linearGradient id="mm-${uid}" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${r0}"/><stop offset="50%" stop-color="${r1}"/><stop offset="100%" stop-color="${r2}"/></linearGradient>`;
  const s = r * 0.44;
  const sw = Math.max(2, r * 0.085).toFixed(1);
  let glyph = '';
  if (category === 'tokens') {
    glyph = `<path d="M${(cx + s * 0.14).toFixed(1)} ${(cy - s * 0.88).toFixed(1)} L${(cx - s * 0.56).toFixed(1)} ${(cy + s * 0.08).toFixed(1)} L${cx.toFixed(1)} ${(cy + s * 0.08).toFixed(1)} L${(cx - s * 0.14).toFixed(1)} ${(cy + s * 0.88).toFixed(1)} L${(cx + s * 0.56).toFixed(1)} ${(cy - s * 0.10).toFixed(1)} L${cx.toFixed(1)} ${(cy - s * 0.10).toFixed(1)} Z" fill="${fg}" />`;
  } else if (category === 'streak') {
    glyph = `<path d="M${cx.toFixed(1)} ${(cy - s * 0.84).toFixed(1)} C${(cx + s * 0.64).toFixed(1)} ${(cy - s * 0.18).toFixed(1)} ${(cx + s * 0.66).toFixed(1)} ${(cy + s * 0.66).toFixed(1)} ${cx.toFixed(1)} ${(cy + s * 0.82).toFixed(1)} C${(cx - s * 0.66).toFixed(1)} ${(cy + s * 0.66).toFixed(1)} ${(cx - s * 0.64).toFixed(1)} ${(cy - s * 0.18).toFixed(1)} ${cx.toFixed(1)} ${(cy - s * 0.84).toFixed(1)} Z" fill="${fg}" />`;
  } else if (category === 'cache_saved') {
    glyph = `<polygon points="${cx.toFixed(1)},${(cy - s * 0.82).toFixed(1)} ${(cx + s * 0.72).toFixed(1)},${(cy - s * 0.08).toFixed(1)} ${cx.toFixed(1)},${(cy + s * 0.84).toFixed(1)} ${(cx - s * 0.72).toFixed(1)},${(cy - s * 0.08).toFixed(1)}" fill="none" stroke="${fg}" stroke-width="${sw}" stroke-linejoin="round" />`;
  } else if (category === 'active_days') {
    glyph = `<rect x="${(cx - s * 0.68).toFixed(1)}" y="${(cy - s * 0.58).toFixed(1)}" width="${(s * 1.36).toFixed(1)}" height="${(s * 1.24).toFixed(1)}" rx="3" fill="none" stroke="${fg}" stroke-width="${sw}" /><line x1="${(cx - s * 0.68).toFixed(1)}" y1="${(cy - s * 0.14).toFixed(1)}" x2="${(cx + s * 0.68).toFixed(1)}" y2="${(cy - s * 0.14).toFixed(1)}" stroke="${fg}" stroke-width="${sw}" />`;
  } else if (category === 'session_depth') {
    glyph = `<polyline points="${(cx - s * 0.62).toFixed(1)},${(cy - s * 0.34).toFixed(1)} ${cx.toFixed(1)},${(cy + s * 0.16).toFixed(1)} ${(cx + s * 0.62).toFixed(1)},${(cy - s * 0.34).toFixed(1)}" fill="none" stroke="${fg}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" /><polyline points="${(cx - s * 0.62).toFixed(1)},${(cy + s * 0.20).toFixed(1)} ${cx.toFixed(1)},${(cy + s * 0.70).toFixed(1)} ${(cx + s * 0.62).toFixed(1)},${(cy + s * 0.20).toFixed(1)}" fill="none" stroke="${fg}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" />`;
  } else {
    glyph = `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(s * 0.42).toFixed(1)}" fill="none" stroke="${fg}" stroke-width="${sw}" /><circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(s * 0.16).toFixed(1)}" fill="${fg}" />`;
  }
  const hiR = r - 1.6;
  const a1 = (-145 * Math.PI) / 180;
  const a2 = (-35 * Math.PI) / 180;
  const hx1 = (cx + Math.cos(a1) * hiR).toFixed(1);
  const hy1 = (cy + Math.sin(a1) * hiR).toFixed(1);
  const hx2 = (cx + Math.cos(a2) * hiR).toFixed(1);
  const hy2 = (cy + Math.sin(a2) * hiR).toFixed(1);
  const lightShadow = isDark
    ? `<circle cx="${cx.toFixed(1)}" cy="${(cy + 3).toFixed(1)}" r="${(r + 1).toFixed(1)}" fill="#000000" fill-opacity="0.32" />`
    : `<circle cx="${cx.toFixed(1)}" cy="${(cy + 3.5).toFixed(1)}" r="${(r + 1).toFixed(1)}" fill="#0F172A" fill-opacity="0.11" />`;
  const rimThickness = Math.max(3.4, r * 0.105);
  const body = [
    lightShadow,
    `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(1)}" fill="url(#mm-${uid})" />`,
    `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r - rimThickness).toFixed(1)}" fill="${face}" />`,
    `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r - rimThickness - 2.2).toFixed(1)}" fill="none" stroke="${r1}" stroke-opacity="${isDark ? '0.45' : '0.36'}" stroke-width="1.0" />`,
    `<path d="M${hx1} ${hy1} A${hiR.toFixed(1)} ${hiR.toFixed(1)} 0 0 1 ${hx2} ${hy2}" fill="none" stroke="#FFFFFF" stroke-opacity="${isDark ? '0.48' : '0.82'}" stroke-width="1.6" stroke-linecap="round" />`,
    glyph,
  ].join('');
  return { defs, body };
}

function parseYmdUtc(ymd: string): Date | null {
  const m = String(ymd || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return Number.isNaN(d.getTime()) ? null : d;
}

function fmtYmdUtc(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Adaptive Weekly Activity Heatmap (Sole occurrence on Ch.06 & Long Scroll Act VI).
 * Crops partial-year users cleanly to their active month window (min 12 weeks) so late joiners
 * never see 9 months of empty gray void, while full-year users see all 12 months cleanly.
 */
interface HeatmapRange {
  startDate: Date;
  endDate: Date;
  gridStart: Date;
  cols: number;
}

function resolveHeatmapRange(annual: AnnualReport): HeatmapRange {
  let endDate = parseYmdUtc(annual.coverage.end_date ?? '') ?? new Date(Date.UTC(annual.year ?? new Date().getUTCFullYear(), 11, 31));
  let startDate: Date;

  if (!annual.is_all_time && !annual.is_rolling_365 && annual.year) {
    const jan1 = new Date(Date.UTC(annual.year, 0, 1));
    const dec31 = new Date(Date.UTC(annual.year, 11, 31));
    const actStart = parseYmdUtc(annual.coverage.start_date ?? '');
    if (annual.coverage.is_partial_coverage && actStart) {
      // Crop to start of active month (at least 12 weeks so proportions stay handsome)
      const monthStart = new Date(Date.UTC(actStart.getUTCFullYear(), actStart.getUTCMonth(), 1));
      const minSpanStart = new Date(endDate.getTime() - 83 * 86400_000);
      startDate = monthStart < minSpanStart ? monthStart : new Date(Date.UTC(minSpanStart.getUTCFullYear(), minSpanStart.getUTCMonth(), 1));
      if (startDate < jan1) startDate = jan1;
    } else {
      startDate = jan1;
      endDate = dec31;
    }
  } else {
    const actStart = parseYmdUtc(annual.coverage.start_date ?? '');
    const back364 = new Date(endDate.getTime() - 364 * 86400_000);
    if (actStart && actStart > back364) {
      startDate = new Date(Date.UTC(actStart.getUTCFullYear(), actStart.getUTCMonth(), 1));
    } else {
      startDate = back364;
    }
  }

  // Align gridStart to Sunday on or before startDate
  const gridStart = new Date(startDate.getTime());
  gridStart.setUTCDate(gridStart.getUTCDate() - gridStart.getUTCDay());
  const totalDays = Math.max(7, Math.floor((endDate.getTime() - gridStart.getTime()) / 86400_000) + 1);
  const cols = Math.min(54, Math.max(8, Math.ceil(totalDays / 7)));
  return { startDate, endDate, gridStart, cols };
}

/** Tall-mode heatmap column geometry for a given width (shared by measure + render). */
function tallHeatmapColumns(cols: number, w: number): { colGap: number; cellW: number } {
  const colGap = cols <= 24 ? 6 : cols <= 32 ? 4 : 3;
  const maxCellW = cols <= 24 ? 28 : 22;
  const cellW = Math.max(8, Math.min(maxCellW, Math.floor((w - colGap * (cols - 1)) / cols)));
  return { colGap, cellW };
}

/** Height of the legend/tick block rendered under the heatmap grid (tick row + legend row). */
export const HEATMAP_LEGEND_BLOCK_H = 62;

/**
 * Content-first measurement for the tall heatmap: natural grid height at a compact cell ratio,
 * plus how many px the grid can grow (taller cells / row gaps) before looking stretched.
 */
export function measureAdaptiveHeatmap(
  annual: AnnualReport,
  w: number,
): { cellW: number; cellH: number; rowGap: number; gridH: number; blockH: number; cap: number; cellHMax: number; rowGapMax: number } {
  const { cols } = resolveHeatmapRange(annual);
  const { cellW } = tallHeatmapColumns(cols, w);
  const cellH = Math.max(cellW, Math.round(cellW * 1.25));
  const cellHMax = Math.max(cellH, Math.min(Math.round(cellW * 1.9), 30));
  const rowGap = 5;
  const rowGapMax = 8;
  const gridH = 7 * cellH + 6 * rowGap;
  const cap = 7 * (cellHMax - cellH) + 6 * (rowGapMax - rowGap);
  return { cellW, cellH, rowGap, gridH, blockH: gridH + HEATMAP_LEGEND_BLOCK_H, cap, cellHMax, rowGapMax };
}

export function renderAdaptiveHeatmap(
  annual: AnnualReport,
  x: number,
  y: number,
  w: number,
  h: number,
  atm: SlideAtmosphere,
  isEn: boolean,
  opts: { tall?: boolean; fixedCellH?: number; fixedRowGap?: number } = {},
): string {
  const activityMap = new Map<string, number>();
  for (const c of annual.daily_activity as readonly AnnualDailyActivityCell[]) {
    if (c.date) activityMap.set(c.date, c.level);
  }
  const { startDate, endDate, gridStart, cols } = resolveHeatmapRange(annual);

  const rows = 7;
  const fixed = opts.tall && typeof opts.fixedCellH === 'number';
  const showLegend = fixed || h >= 210;
  const tickH = showLegend ? 68 : 28;
  const availH = Math.max(60, h - tickH);
  const tallCols = tallHeatmapColumns(cols, w);
  const colGap = opts.tall ? tallCols.colGap : (cols <= 24 ? 6 : cols <= 32 ? 5 : 4);
  const rowGap = fixed ? (opts.fixedRowGap ?? 5) : opts.tall ? 6 : colGap;
  const maxCellW = cols <= 24 ? 28 : 22;
  const cellW = opts.tall
    ? tallCols.cellW
    : Math.max(
        8,
        Math.min(
          maxCellW,
          Math.floor((w - colGap * (cols - 1)) / cols),
          Math.floor((availH - rowGap * (rows - 1)) / rows),
        ),
      );
  const cellH = fixed
    ? Math.round(opts.fixedCellH!)
    : opts.tall
      ? Math.max(cellW, Math.min(Math.round(cellW * 1.72), 26, Math.floor((availH - rowGap * (rows - 1)) / rows)))
      : cellW;
  const gridW = cols * cellW + (cols - 1) * colGap;
  const gridH = rows * cellH + (rows - 1) * rowGap;
  const gx = x + Math.round((w - gridW) / 2);
  const contentBlockH = gridH + (showLegend ? 62 : 24);
  // Fixed (content-first) mode anchors the grid to the top of its slot: the card hugs it.
  const gy = fixed ? y : y + Math.max(0, Math.round((h - contentBlockH) / 2));
  const rx = Math.max(2.5, Math.round(Math.min(cellW, cellH) * 0.26));

  const fills: [string, string, string, string, string] = atm.isDark
    ? [atm.track, `${atm.accent}42`, `${atm.accent}7D`, `${atm.accent}BF`, atm.accent]
    : [atm.track, `${atm.accent}2B`, `${atm.accent}63`, `${atm.accent}A8`, atm.accent];

  const rects: string[] = [];
  const monthLabels: Array<{ col: number; month: number }> = [];
  let prevMonth = -1;

  for (let c = 0; c < cols; c++) {
    let colRepresentativeMonth = -1;
    for (let r = 0; r < rows; r++) {
      const cur = new Date(gridStart.getTime() + (c * 7 + r) * 86400_000);
      if (cur < startDate || cur > endDate) {
        continue;
      }
      if (colRepresentativeMonth === -1 || cur.getUTCDate() === 1) {
        colRepresentativeMonth = cur.getUTCMonth();
      }
      const key = fmtYmdUtc(cur);
      const lv = Math.max(0, Math.min(4, activityMap.get(key) ?? 0));
      const fillVal = fills[lv] ?? fills[0];
      // Convert 8-digit hex (#RRGGBBAA) cleanly to fill + fill-opacity for CoreSVG fidelity
      if (fillVal.startsWith('#') && fillVal.length === 9) {
        const hex6 = fillVal.slice(0, 7);
        const op = (parseInt(fillVal.slice(7, 9), 16) / 255).toFixed(3);
        rects.push(
          `<rect x="${gx + c * (cellW + colGap)}" y="${gy + r * (cellH + rowGap)}" width="${cellW}" height="${cellH}" rx="${rx}" fill="${hex6}" fill-opacity="${op}" />`,
        );
      } else {
        rects.push(
          `<rect x="${gx + c * (cellW + colGap)}" y="${gy + r * (cellH + rowGap)}" width="${cellW}" height="${cellH}" rx="${rx}" fill="${fillVal}" />`,
        );
      }
    }
    if (colRepresentativeMonth !== -1 && colRepresentativeMonth !== prevMonth) {
      const lastLabel = monthLabels[monthLabels.length - 1];
      if (!lastLabel || c - lastLabel.col >= 3) {
        monthLabels.push({ col: c, month: colRepresentativeMonth });
      }
      prevMonth = colRepresentativeMonth;
    }
  }

  const enM = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const tickY = gy + gridH + 24;
  const ticks = monthLabels
    .map(({ col, month }) => {
      const tx = gx + col * (cellW + colGap);
      const label = isEn ? enM[month]! : `${month + 1}月`;
      return `<text x="${tx}" y="${tickY}" font-family="${isEn ? MONO_FONT : SANS_FONT}" font-size="15" font-weight="600" fill="${atm.textMuted}">${label}</text>`;
    })
    .join('');

  let legendSvg = '';
  if (showLegend) {
    const legY = fixed ? tickY + 30 : Math.min(y + h - 8, tickY + 30);
    const spanTxt = annual.coverage.start_date && annual.coverage.end_date
      ? formatHumanDateRange(annual.coverage.start_date, annual.coverage.end_date, annual.locale)
      : annual.period_label;
    const swatchSize = 13;
    const swatchGap = 5;
    const moreLabel = isEn ? 'More' : '高';
    const lessLabel = isEn ? 'Less' : '低';
    const rightEnd = gx + gridW;
    const moreW = isEn ? 42 : 20;
    const boxesTotal = 5 * swatchSize + 4 * swatchGap;
    const boxesStart = rightEnd - moreW - 8 - boxesTotal;
    const swatches = fills
      .map((fv, idx) => {
        const sx = boxesStart + idx * (swatchSize + swatchGap);
        const sy = legY - swatchSize + 2;
        if (fv.startsWith('#') && fv.length === 9) {
          const hex6 = fv.slice(0, 7);
          const op = (parseInt(fv.slice(7, 9), 16) / 255).toFixed(3);
          return `<rect x="${sx}" y="${sy}" width="${swatchSize}" height="${swatchSize}" rx="3" fill="${hex6}" fill-opacity="${op}" />`;
        }
        return `<rect x="${sx}" y="${sy}" width="${swatchSize}" height="${swatchSize}" rx="3" fill="${fv}" />`;
      })
      .join('');
    legendSvg = [
      `<text x="${gx}" y="${legY}" font-family="${SANS_FONT}" font-size="15.5" font-weight="600" fill="${atm.textMuted}" opacity="0.90">${escapeXml(spanTxt)}</text>`,
      `<text x="${boxesStart - 10}" y="${legY}" text-anchor="end" font-family="${SANS_FONT}" font-size="15" font-weight="600" fill="${atm.textMuted}" opacity="0.86">${lessLabel}</text>`,
      swatches,
      `<text x="${rightEnd}" y="${legY}" text-anchor="end" font-family="${SANS_FONT}" font-size="15" font-weight="600" fill="${atm.textMuted}" opacity="0.86">${moreLabel}</text>`,
    ].join('');
  }

  return rects.join('') + ticks + legendSvg;
}
