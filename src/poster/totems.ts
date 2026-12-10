import type { SlideAtmosphere } from './types.js';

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
  const d0 = Number.isFinite(seedMetrics[0]) ? Math.max(0, Math.min(1, seedMetrics[0]!)) : 0.75;
  const d1 = Number.isFinite(seedMetrics[1]) ? Math.max(0, Math.min(1, seedMetrics[1]!)) : 0.70;
  const strokeMain = atm.accent;
  const strokeAlt = atm.alt;
  const ringBg = atm.isDark ? 'rgba(255,255,255,0.035)' : 'rgba(15,23,42,0.03)';

  const defs = [
    `<linearGradient id="totem-g-${uid}" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${strokeMain}" /><stop offset="100%" stop-color="${strokeAlt}" /></linearGradient>`,
    `<radialGradient id="totem-glow-${uid}" cx="50%" cy="50%" r="54%"><stop offset="0%" stop-color="${strokeMain}" stop-opacity="${atm.isDark ? '0.26' : '0.16'}" /><stop offset="65%" stop-color="${strokeAlt}" stop-opacity="${atm.isDark ? '0.07' : '0.04'}" /><stop offset="100%" stop-color="${strokeMain}" stop-opacity="0" /></radialGradient>`,
  ].join('');

  const parts: string[] = [
    `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 1.18).toFixed(1)}" fill="url(#totem-glow-${uid})" />`,
    `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(1)}" fill="${ringBg}" stroke="url(#totem-g-${uid})" stroke-opacity="0.42" stroke-width="1.4" />`,
    `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.88).toFixed(1)}" fill="none" stroke="${strokeMain}" stroke-opacity="0.22" stroke-width="1" stroke-dasharray="3 6" />`,
  ];

  if (archetypeId === 'deep_reasoner') {
    for (let layer = 0; layer < 4; layer++) {
      const rad = r * (0.76 - layer * 0.16);
      const rot = layer * 22.5 + d0 * 12;
      const pts = Array.from({ length: 8 }, (_, i) => {
        const a = ((i * 45 + rot) * Math.PI) / 180;
        return `${(cx + Math.cos(a) * rad).toFixed(1)},${(cy + Math.sin(a) * rad).toFixed(1)}`;
      }).join(' ');
      parts.push(
        `<polygon points="${pts}" fill="${layer === 3 ? strokeMain : 'none'}" fill-opacity="${layer === 3 ? '0.25' : '0'}" stroke="url(#totem-g-${uid})" stroke-width="${layer === 0 ? 2 : 1.4}" stroke-opacity="${(0.92 - layer * 0.16).toFixed(2)}" />`,
      );
    }
    for (let i = 0; i < 4; i++) {
      const a = ((i * 45) * Math.PI) / 180;
      parts.push(
        `<line x1="${(cx - Math.cos(a) * r * 0.78).toFixed(1)}" y1="${(cy - Math.sin(a) * r * 0.78).toFixed(1)}" x2="${(cx + Math.cos(a) * r * 0.78).toFixed(1)}" y2="${(cy + Math.sin(a) * r * 0.78).toFixed(1)}" stroke="${strokeAlt}" stroke-opacity="0.28" stroke-width="1" />`,
      );
    }
    parts.push(
      `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.11).toFixed(1)}" fill="${strokeMain}" /><circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.045).toFixed(1)}" fill="#FFFFFF" />`,
    );
  } else if (archetypeId === 'marathon_debugger') {
    const spiralPts: Array<[number, number]> = [];
    const steps = 48;
    const turns = 4.8 + d1 * 0.8;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const ang = -Math.PI / 2 + t * Math.PI * turns;
      const rad = r * (0.80 * (1 - t * 0.84));
      spiralPts.push([cx + Math.cos(ang) * rad, cy + Math.sin(ang) * rad]);
    }
    const d = spiralPts.map(([px, py], i) => `${i === 0 ? 'M' : 'L'}${px.toFixed(1)} ${py.toFixed(1)}`).join(' ');
    parts.push(`<path d="${d}" fill="none" stroke="url(#totem-g-${uid})" stroke-width="2.4" stroke-linecap="round" />`);
    [0, 12, 26, 38, 48].forEach((idx, k) => {
      const pt = spiralPts[idx];
      if (!pt) return;
      parts.push(
        `<circle cx="${pt[0].toFixed(1)}" cy="${pt[1].toFixed(1)}" r="${k === 4 ? 6.5 : 3.6}" fill="${k === 4 ? '#FFFFFF' : strokeMain}" opacity="${k === 4 ? 1 : 0.85}" />`,
      );
    });
  } else if (archetypeId === 'night_builder') {
    const cr = r * 0.56;
    parts.push(`<circle cx="${(cx - r * 0.06).toFixed(1)}" cy="${cy.toFixed(1)}" r="${cr.toFixed(1)}" fill="none" stroke="url(#totem-g-${uid})" stroke-width="2.6" />`);
    parts.push(
      `<path d="M${(cx + cr * 0.12).toFixed(1)} ${(cy - cr * 0.92).toFixed(1)} A${cr.toFixed(1)} ${cr.toFixed(1)} 0 1 0 ${(cx + cr * 0.12).toFixed(1)} ${(cy + cr * 0.92).toFixed(1)} A${(cr * 0.78).toFixed(1)} ${(cr * 0.78).toFixed(1)} 0 1 1 ${(cx + cr * 0.12).toFixed(1)} ${(cy - cr * 0.92).toFixed(1)} Z" fill="url(#totem-g-${uid})" fill-opacity="0.86" />`,
    );
    const stars: Array<[number, number, number]> = [
      [0.48, -0.34, 4.2],
      [0.62, 0.04, 2.8],
      [0.34, 0.36, 3.2],
      [0.18, -0.58, 2.4],
    ];
    for (const [ox, oy, sr] of stars) {
      parts.push(`<circle cx="${(cx + r * ox).toFixed(1)}" cy="${(cy + r * oy).toFixed(1)}" r="${sr}" fill="${strokeAlt}" />`);
    }
  } else if (archetypeId === 'cache_architect') {
    const rx = r * 0.44;
    const ry = r * 0.28;
    parts.push(
      `<ellipse cx="${(cx - r * 0.22).toFixed(1)}" cy="${cy.toFixed(1)}" rx="${rx.toFixed(1)}" ry="${ry.toFixed(1)}" transform="rotate(-24 ${cx.toFixed(1)} ${cy.toFixed(1)})" fill="none" stroke="${strokeMain}" stroke-width="3" />`,
      `<ellipse cx="${(cx + r * 0.22).toFixed(1)}" cy="${cy.toFixed(1)}" rx="${rx.toFixed(1)}" ry="${ry.toFixed(1)}" transform="rotate(24 ${cx.toFixed(1)} ${cy.toFixed(1)})" fill="none" stroke="${strokeAlt}" stroke-width="3" opacity="0.9" />`,
      `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.16).toFixed(1)}" fill="${strokeMain}" fill-opacity="0.28" stroke="${strokeMain}" stroke-width="1.8" />`,
      `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.06).toFixed(1)}" fill="#FFFFFF" />`,
    );
  } else if (archetypeId === 'high_velocity_shipper') {
    for (let i = -1; i <= 1; i++) {
      const off = i * r * 0.26;
      const s = r * 0.40;
      parts.push(
        `<polyline points="${(cx - s * 0.4 + off).toFixed(1)},${(cy - s).toFixed(1)} ${(cx + s * 0.55 + off).toFixed(1)},${cy.toFixed(1)} ${(cx - s * 0.4 + off).toFixed(1)},${(cy + s).toFixed(1)}" fill="none" stroke="url(#totem-g-${uid})" stroke-width="${i === 1 ? 3.8 : 2.4}" stroke-linecap="round" stroke-linejoin="round" opacity="${(0.45 + (i + 1) * 0.27).toFixed(2)}" />`,
      );
    }
    parts.push(`<circle cx="${(cx + r * 0.56).toFixed(1)}" cy="${cy.toFixed(1)}" r="5" fill="#FFFFFF" />`);
  } else if (archetypeId === 'polyglot_orchestrator') {
    const angles = [-35, 25, 85];
    angles.forEach((deg, idx) => {
      const col = idx === 0 ? strokeMain : idx === 1 ? strokeAlt : '#38BDF8';
      parts.push(
        `<ellipse cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" rx="${(r * 0.78).toFixed(1)}" ry="${(r * 0.30).toFixed(1)}" transform="rotate(${deg} ${cx.toFixed(1)} ${cy.toFixed(1)})" fill="none" stroke="${col}" stroke-width="2" opacity="0.82" />`,
      );
      const rad = (deg * Math.PI) / 180;
      const px = cx + Math.cos(rad) * r * 0.78;
      const py = cy + Math.sin(rad) * r * 0.78;
      parts.push(`<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="5.2" fill="${col}" />`);
    });
    parts.push(`<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.13).toFixed(1)}" fill="#FFFFFF" opacity="0.92" />`);
  } else if (archetypeId === 'loyal_craftsman') {
    for (let i = 0; i < 36; i++) {
      const a = (i * 10 * Math.PI) / 180;
      const r1 = r * (i % 3 === 0 ? 0.62 : 0.70);
      const r2 = r * 0.78;
      parts.push(
        `<line x1="${(cx + Math.cos(a) * r1).toFixed(1)}" y1="${(cy + Math.sin(a) * r1).toFixed(1)}" x2="${(cx + Math.cos(a) * r2).toFixed(1)}" y2="${(cy + Math.sin(a) * r2).toFixed(1)}" stroke="${strokeMain}" stroke-width="${i % 9 === 0 ? 2.4 : 1.2}" opacity="${i % 3 === 0 ? 0.9 : 0.4}" />`,
      );
    }
    parts.push(
      `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.42).toFixed(1)}" fill="none" stroke="${strokeAlt}" stroke-width="2.2" />`,
      `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.17).toFixed(1)}" fill="url(#totem-g-${uid})" />`,
      `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.06).toFixed(1)}" fill="#FFFFFF" />`,
    );
  } else if (archetypeId === 'multi_host_engineer') {
    const nodes: Array<[number, number]> = Array.from({ length: 5 }, (_, i) => {
      const a = ((i * 72 - 90) * Math.PI) / 180;
      const dist = r * (0.58 + (i % 2) * 0.14);
      return [cx + Math.cos(a) * dist, cy + Math.sin(a) * dist];
    });
    const poly = nodes.map(([nx, ny]) => `${nx.toFixed(1)},${ny.toFixed(1)}`).join(' ');
    parts.push(`<polygon points="${poly}" fill="none" stroke="${strokeAlt}" stroke-opacity="0.35" stroke-width="1.3" stroke-dasharray="4 4" />`);
    for (const [nx, ny] of nodes) {
      parts.push(
        `<line x1="${cx.toFixed(1)}" y1="${cy.toFixed(1)}" x2="${nx.toFixed(1)}" y2="${ny.toFixed(1)}" stroke="url(#totem-g-${uid})" stroke-width="2" opacity="0.78" />`,
        `<circle cx="${nx.toFixed(1)}" cy="${ny.toFixed(1)}" r="6" fill="${strokeAlt}" stroke="${atm.isDark ? '#06151E' : '#FFFFFF'}" stroke-width="2" />`,
      );
    }
    parts.push(
      `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="11" fill="${strokeMain}" /><circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4.5" fill="#FFFFFF" />`,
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
    // steady_craftsman: Harmonic hexagonal crystal lattice
    const ptsOuter: Array<[number, number]> = Array.from({ length: 6 }, (_, i) => {
      const a = ((i * 60 - 90) * Math.PI) / 180;
      return [cx + Math.cos(a) * r * 0.72, cy + Math.sin(a) * r * 0.72];
    });
    parts.push(
      `<polygon points="${ptsOuter.map(p => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ')}" fill="${strokeMain}" fill-opacity="0.08" stroke="url(#totem-g-${uid})" stroke-width="2.2" />`,
    );
    for (const [px, py] of ptsOuter) {
      parts.push(`<line x1="${cx.toFixed(1)}" y1="${cy.toFixed(1)}" x2="${px.toFixed(1)}" y2="${py.toFixed(1)}" stroke="${strokeMain}" stroke-opacity="0.35" stroke-width="1.3" />`);
    }
    const ptsInner = Array.from({ length: 6 }, (_, i) => {
      const a = ((i * 60 - 60) * Math.PI) / 180;
      return `${(cx + Math.cos(a) * r * 0.36).toFixed(1)},${(cy + Math.sin(a) * r * 0.36).toFixed(1)}`;
    }).join(' ');
    parts.push(`<polygon points="${ptsInner}" fill="url(#totem-g-${uid})" fill-opacity="0.45" stroke="${strokeAlt}" stroke-width="1.6" />`);
  }

  return {
    defs,
    body: `<g class="gb-totem" data-archetype="${archetypeId}" aria-label="Archetype Totem">${parts.join('')}</g>`,
  };
}
