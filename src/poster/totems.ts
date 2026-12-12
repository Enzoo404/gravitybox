import type { SlideAtmosphere } from './types.js';
import { escapeXml } from './text-layout.js';

export interface TotemRenderOutput {
  defs: string;
  body: string;
}

/**
 * Deterministic Algorithmic Generative SVG Totems for all 9 mature developer archetypes
 * plus a clean precision-ring emblem for calibrating / uncalibrated profiles.
 * Subtly modulated by the developer's 5D profile metrics [0..1] while staying crisp in vector PDF.
 */
export function renderArchetypeTotem(
  archetypeId: string,
  cx: number,
  cy: number,
  r: number,
  atm: SlideAtmosphere,
  uid: string,
  seedMetrics: readonly number[] = [0.75, 0.7, 0.8, 0.65, 0.7],
): TotemRenderOutput {
  const clamp01 = (v: number | undefined, fb: number): number =>
    Number.isFinite(v) ? Math.max(0, Math.min(1, v!)) : fb;
  const d0 = clamp01(seedMetrics[0], 0.75);
  const d1 = clamp01(seedMetrics[1], 0.70);
  const d2 = clamp01(seedMetrics[2], 0.80);
  const d3 = clamp01(seedMetrics[3], 0.65);
  const d4 = clamp01(seedMetrics[4], 0.70);
  const strokeMain = atm.accent;
  const strokeAlt = atm.alt;
  const ringBg = atm.isDark ? 'rgba(255,255,255,0.035)' : 'rgba(15,23,42,0.03)';

  const defs = [
    `<linearGradient id="totem-g-${uid}" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${strokeMain}" /><stop offset="100%" stop-color="${strokeAlt}" /></linearGradient>`,
    `<radialGradient id="totem-glow-${uid}" cx="50%" cy="50%" r="54%"><stop offset="0%" stop-color="${strokeMain}" stop-opacity="${atm.isDark ? '0.26' : '0.16'}" /><stop offset="65%" stop-color="${strokeAlt}" stop-opacity="${atm.isDark ? '0.07' : '0.04'}" /><stop offset="100%" stop-color="${strokeMain}" stop-opacity="0" /></radialGradient>`,
  ].join('');

  const orbitR = r * 0.90;
  const satAngles = [-35 + d0 * 25, 115 + d2 * 25, 235 + d4 * 20];
  const orbitSatellites = satAngles
    .map((deg, idx) => {
      const rad = (deg * Math.PI) / 180;
      const sx = cx + Math.cos(rad) * orbitR;
      const sy = cy + Math.sin(rad) * orbitR;
      const sr = idx === 0 ? 3.8 : idx === 1 ? 2.6 : 2.1;
      return `<circle cx="${sx.toFixed(1)}" cy="${sy.toFixed(1)}" r="${sr}" fill="${idx === 0 ? strokeMain : strokeAlt}" opacity="${idx === 0 ? '0.92' : '0.68'}" />`;
    })
    .join('');

  const parts: string[] = [
    `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 1.18).toFixed(1)}" fill="url(#totem-glow-${uid})" />`,
    `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(1)}" fill="${ringBg}" stroke="url(#totem-g-${uid})" stroke-opacity="0.44" stroke-width="1.5" />`,
    `<g class="gb-totem-orbit" style="transform-box:fill-box;transform-origin:center;"><circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${orbitR.toFixed(1)}" fill="none" stroke="${strokeMain}" stroke-opacity="0.26" stroke-width="1.15" stroke-dasharray="4 7" />${orbitSatellites}</g>`,
  ];

  if (archetypeId === 'deep_reasoner') {
    const sides = d2 >= 0.72 ? 8 : 6;
    const stepDeg = 360 / sides;
    for (let layer = 0; layer < 4; layer++) {
      const rad = r * (0.76 - layer * (0.145 + d3 * 0.025));
      const rot = layer * (stepDeg / 2) + d0 * 18 - d4 * 8;
      const pts = Array.from({ length: sides }, (_, i) => {
        const a = ((i * stepDeg + rot) * Math.PI) / 180;
        return `${(cx + Math.cos(a) * rad).toFixed(1)},${(cy + Math.sin(a) * rad).toFixed(1)}`;
      }).join(' ');
      parts.push(
        `<polygon points="${pts}" fill="${layer === 3 ? strokeMain : 'none'}" fill-opacity="${layer === 3 ? '0.28' : '0'}" stroke="url(#totem-g-${uid})" stroke-width="${layer === 0 ? 2.1 : 1.4}" stroke-opacity="${(0.92 - layer * 0.16).toFixed(2)}" />`,
      );
    }
    for (let i = 0; i < 4; i++) {
      const a = ((i * 45 + d1 * 12) * Math.PI) / 180;
      parts.push(
        `<line x1="${(cx - Math.cos(a) * r * 0.78).toFixed(1)}" y1="${(cy - Math.sin(a) * r * 0.78).toFixed(1)}" x2="${(cx + Math.cos(a) * r * 0.78).toFixed(1)}" y2="${(cy + Math.sin(a) * r * 0.78).toFixed(1)}" stroke="${strokeAlt}" stroke-opacity="0.28" stroke-width="1" />`,
      );
    }
    parts.push(
      `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * (0.10 + d1 * 0.03)).toFixed(1)}" fill="${strokeMain}" /><circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.045).toFixed(1)}" fill="#FFFFFF" />`,
    );
  } else if (archetypeId === 'marathon_debugger') {
    const spiralPts: Array<[number, number]> = [];
    const steps = 54;
    const turns = 4.4 + d1 * 1.4 + d3 * 0.4;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const ang = -Math.PI / 2 + d0 * 0.6 + t * Math.PI * turns;
      const rad = r * ((0.76 + d2 * 0.06) * (1 - t * (0.80 + d4 * 0.06)));
      spiralPts.push([cx + Math.cos(ang) * rad, cy + Math.sin(ang) * rad]);
    }
    const d = spiralPts.map(([px, py], i) => `${i === 0 ? 'M' : 'L'}${px.toFixed(1)} ${py.toFixed(1)}`).join(' ');
    parts.push(`<path d="${d}" fill="none" stroke="url(#totem-g-${uid})" stroke-width="2.5" stroke-linecap="round" />`);
    [0, 14, 28, 42, 54].forEach((idx, k) => {
      const pt = spiralPts[idx];
      if (!pt) return;
      parts.push(
        `<circle cx="${pt[0].toFixed(1)}" cy="${pt[1].toFixed(1)}" r="${k === 4 ? 6.8 : (3.2 + d2 * 1.2).toFixed(1)}" fill="${k === 4 ? '#FFFFFF' : strokeMain}" opacity="${k === 4 ? 1 : 0.85}" />`,
      );
    });
  } else if (archetypeId === 'night_builder') {
    const cr = r * (0.52 + d0 * 0.06);
    const tilt = Math.round((d1 - 0.5) * 28);
    const crescentInner = cr * (0.72 + d2 * 0.12);
    parts.push(
      `<g transform="rotate(${tilt} ${cx.toFixed(1)} ${cy.toFixed(1)})">`,
      `<circle cx="${(cx - r * 0.06).toFixed(1)}" cy="${cy.toFixed(1)}" r="${cr.toFixed(1)}" fill="none" stroke="url(#totem-g-${uid})" stroke-width="2.6" />`,
      `<path d="M${(cx + cr * 0.12).toFixed(1)} ${(cy - cr * 0.92).toFixed(1)} A${cr.toFixed(1)} ${cr.toFixed(1)} 0 1 0 ${(cx + cr * 0.12).toFixed(1)} ${(cy + cr * 0.92).toFixed(1)} A${crescentInner.toFixed(1)} ${crescentInner.toFixed(1)} 0 1 1 ${(cx + cr * 0.12).toFixed(1)} ${(cy - cr * 0.92).toFixed(1)} Z" fill="url(#totem-g-${uid})" fill-opacity="0.88" />`,
      `</g>`,
    );
    const stars: Array<[number, number, number]> = [
      [0.44 + d3 * 0.10, -0.36 + d4 * 0.08, 3.8 + d0 * 1.4],
      [0.58 + d2 * 0.08, 0.04 + (d1 - 0.5) * 0.14, 2.8 + d3 * 0.8],
      [0.32 + d4 * 0.10, 0.36 - d2 * 0.08, 3.2 + d1 * 0.8],
      [0.16 + d0 * 0.08, -0.58 + d3 * 0.08, 2.4 + d4 * 0.8],
    ];
    for (const [ox, oy, sr] of stars) {
      parts.push(`<circle cx="${(cx + r * ox).toFixed(1)}" cy="${(cy + r * oy).toFixed(1)}" r="${sr.toFixed(1)}" fill="${strokeAlt}" />`);
    }
  } else if (archetypeId === 'cache_architect') {
    const rx = r * (0.42 + d2 * 0.08);
    const ry = r * (0.24 + d0 * 0.08);
    const deg = 20 + Math.round(d1 * 14);
    const sep = r * (0.18 + d3 * 0.07);
    parts.push(
      `<ellipse cx="${(cx - sep).toFixed(1)}" cy="${cy.toFixed(1)}" rx="${rx.toFixed(1)}" ry="${ry.toFixed(1)}" transform="rotate(-${deg} ${cx.toFixed(1)} ${cy.toFixed(1)})" fill="none" stroke="${strokeMain}" stroke-width="3.1" />`,
      `<ellipse cx="${(cx + sep).toFixed(1)}" cy="${cy.toFixed(1)}" rx="${rx.toFixed(1)}" ry="${ry.toFixed(1)}" transform="rotate(${deg} ${cx.toFixed(1)} ${cy.toFixed(1)})" fill="none" stroke="${strokeAlt}" stroke-width="3.1" opacity="0.92" />`,
      `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * (0.14 + d4 * 0.05)).toFixed(1)}" fill="${strokeMain}" fill-opacity="0.28" stroke="${strokeMain}" stroke-width="1.8" />`,
      `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.06).toFixed(1)}" fill="#FFFFFF" />`,
    );
  } else if (archetypeId === 'high_velocity_shipper') {
    const spread = 0.22 + d0 * 0.08;
    const s = r * (0.36 + d1 * 0.08);
    const tipReach = 0.48 + d2 * 0.14;
    for (let i = -1; i <= 1; i++) {
      const off = i * r * spread;
      parts.push(
        `<polyline points="${(cx - s * 0.4 + off).toFixed(1)},${(cy - s).toFixed(1)} ${(cx + s * tipReach + off).toFixed(1)},${cy.toFixed(1)} ${(cx - s * 0.4 + off).toFixed(1)},${(cy + s).toFixed(1)}" fill="none" stroke="url(#totem-g-${uid})" stroke-width="${i === 1 ? 3.8 : 2.4}" stroke-linecap="round" stroke-linejoin="round" opacity="${(0.45 + (i + 1) * 0.27).toFixed(2)}" />`,
      );
    }
    parts.push(`<circle cx="${(cx + r * (0.50 + d3 * 0.10)).toFixed(1)}" cy="${cy.toFixed(1)}" r="${(4.6 + d4 * 1.8).toFixed(1)}" fill="#FFFFFF" />`);
  } else if (archetypeId === 'polyglot_orchestrator') {
    const baseTilt = Math.round((d0 - 0.5) * 24);
    const angles = [-35 + baseTilt, 25 + baseTilt, 85 + baseTilt];
    const orbRy = r * (0.26 + d1 * 0.09);
    angles.forEach((deg, idx) => {
      const col = idx === 0 ? strokeMain : idx === 1 ? strokeAlt : '#38BDF8';
      const orbRx = r * (0.72 + (idx === 0 ? d2 : idx === 1 ? d3 : d4) * 0.08);
      parts.push(
        `<ellipse cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" rx="${orbRx.toFixed(1)}" ry="${orbRy.toFixed(1)}" transform="rotate(${deg} ${cx.toFixed(1)} ${cy.toFixed(1)})" fill="none" stroke="${col}" stroke-width="2.1" opacity="0.84" />`,
      );
      const rad = (deg * Math.PI) / 180;
      const px = cx + Math.cos(rad) * orbRx;
      const py = cy + Math.sin(rad) * orbRx;
      parts.push(`<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="5.4" fill="${col}" />`);
    });
    parts.push(`<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.13).toFixed(1)}" fill="#FFFFFF" opacity="0.92" />`);
  } else if (archetypeId === 'loyal_craftsman') {
    const tickCount = d0 >= 0.65 ? 36 : 24;
    const stepDeg = 360 / tickCount;
    for (let i = 0; i < tickCount; i++) {
      const a = ((i * stepDeg + d4 * 10) * Math.PI) / 180;
      const isMajor = i % 3 === 0;
      const r1 = r * (isMajor ? (0.58 + d1 * 0.06) : (0.68 + d2 * 0.04));
      const r2 = r * 0.78;
      parts.push(
        `<line x1="${(cx + Math.cos(a) * r1).toFixed(1)}" y1="${(cy + Math.sin(a) * r1).toFixed(1)}" x2="${(cx + Math.cos(a) * r2).toFixed(1)}" y2="${(cy + Math.sin(a) * r2).toFixed(1)}" stroke="${strokeMain}" stroke-width="${i % 9 === 0 ? 2.5 : 1.2}" opacity="${isMajor ? 0.92 : 0.42}" />`,
      );
    }
    parts.push(
      `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * (0.38 + d3 * 0.08)).toFixed(1)}" fill="none" stroke="${strokeAlt}" stroke-width="2.2" />`,
      `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.17).toFixed(1)}" fill="url(#totem-g-${uid})" />`,
      `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.06).toFixed(1)}" fill="#FFFFFF" />`,
    );
  } else if (archetypeId === 'multi_host_engineer') {
    const dims = [d0, d1, d2, d3, d4];
    const nodes: Array<[number, number]> = Array.from({ length: 5 }, (_, i) => {
      const a = ((i * 72 - 90 + d0 * 14) * Math.PI) / 180;
      const dist = r * (0.50 + dims[i]! * 0.28);
      return [cx + Math.cos(a) * dist, cy + Math.sin(a) * dist];
    });
    const poly = nodes.map(([nx, ny]) => `${nx.toFixed(1)},${ny.toFixed(1)}`).join(' ');
    parts.push(`<polygon points="${poly}" fill="none" stroke="${strokeAlt}" stroke-opacity="0.38" stroke-width="1.4" stroke-dasharray="4 4" />`);
    nodes.forEach(([nx, ny], i) => {
      const nr = 5.2 + dims[i]! * 2.4;
      parts.push(
        `<line x1="${cx.toFixed(1)}" y1="${cy.toFixed(1)}" x2="${nx.toFixed(1)}" y2="${ny.toFixed(1)}" stroke="url(#totem-g-${uid})" stroke-width="2.1" opacity="0.80" />`,
        `<circle cx="${nx.toFixed(1)}" cy="${ny.toFixed(1)}" r="${nr.toFixed(1)}" fill="${strokeAlt}" stroke="${atm.isDark ? '#06151E' : '#FFFFFF'}" stroke-width="2" />`,
      );
    });
    parts.push(
      `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="11.5" fill="${strokeMain}" /><circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4.8" fill="#FFFFFF" />`,
    );
  } else if (archetypeId === 'calibrating' || archetypeId === 'uncalibrated') {
    // Clean minimalist calibrating crosshair + partial sweep arc
    parts.push(
      `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.56).toFixed(1)}" fill="none" stroke="url(#totem-g-${uid})" stroke-width="2.2" stroke-dasharray="18 10" />`,
      `<line x1="${(cx - r * 0.34).toFixed(1)}" y1="${cy.toFixed(1)}" x2="${(cx + r * 0.34).toFixed(1)}" y2="${cy.toFixed(1)}" stroke="${strokeMain}" stroke-opacity="0.45" stroke-width="1.4" />`,
      `<line x1="${cx.toFixed(1)}" y1="${(cy - r * 0.34).toFixed(1)}" x2="${cx.toFixed(1)}" y2="${(cy + r * 0.34).toFixed(1)}" stroke="${strokeMain}" stroke-opacity="0.45" stroke-width="1.4" />`,
      `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.10).toFixed(1)}" fill="${strokeMain}" />`,
    );
  } else {
    // steady_craftsman: Harmonic hexagonal crystal lattice modulated by all 5 dimensions
    const dims = [d0, d1, d2, d3, d4, (d0 + d2) / 2];
    const ptsOuter: Array<[number, number]> = Array.from({ length: 6 }, (_, i) => {
      const a = ((i * 60 - 90 + (d4 - 0.5) * 16) * Math.PI) / 180;
      const rad = r * (0.64 + dims[i]! * 0.14);
      return [cx + Math.cos(a) * rad, cy + Math.sin(a) * rad];
    });
    parts.push(
      `<polygon points="${ptsOuter.map(p => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ')}" fill="${strokeMain}" fill-opacity="0.09" stroke="url(#totem-g-${uid})" stroke-width="2.2" />`,
    );
    for (const [px, py] of ptsOuter) {
      parts.push(`<line x1="${cx.toFixed(1)}" y1="${cy.toFixed(1)}" x2="${px.toFixed(1)}" y2="${py.toFixed(1)}" stroke="${strokeMain}" stroke-opacity="0.35" stroke-width="1.3" />`);
    }
    const innerRot = -60 + Math.round(d1 * 24);
    const innerRad = r * (0.32 + d3 * 0.10);
    const ptsInner = Array.from({ length: 6 }, (_, i) => {
      const a = ((i * 60 + innerRot) * Math.PI) / 180;
      return `${(cx + Math.cos(a) * innerRad).toFixed(1)},${(cy + Math.sin(a) * innerRad).toFixed(1)}`;
    }).join(' ');
    parts.push(`<polygon points="${ptsInner}" fill="url(#totem-g-${uid})" fill-opacity="0.48" stroke="${strokeAlt}" stroke-width="1.6" />`);
  }

  return {
    defs,
    body: `<g class="gb-totem" data-archetype="${escapeXml(archetypeId)}" aria-label="Archetype Totem">${parts.join('')}</g>`,
  };
}
