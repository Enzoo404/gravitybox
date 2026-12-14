import {
  type ChartDrawBase,
  type HoverPayload,
} from './chart-helpers';

export function createAdvancedPrimitives(ctx: ChartDrawBase) {
  const {
    W,
    H,
    padL,
    padR,
    padT,
    padB,
    plotW,
    plotH,
    card,
    t,
    hoverIdx,
    setHoverIdx,
    onHoverChange,
    niceAxisMax,
    renderEmpty,
  } = ctx;

    const renderVelocityScatter = (
      points: Array<{
        shortLabel: string;
        ttftSec: number;
        tps: number;
        samples: number;
        color: string;
        hover: HoverPayload;
      }>,
      fastZoneLabel: string,
    ) => {
      if (points.length === 0) return renderEmpty();
      const maxTtft = niceAxisMax(Math.max(0.6, Math.max(...points.map((p) => p.ttftSec)) * 1.12), 2);
      const maxTps = niceAxisMax(Math.max(10, Math.max(...points.map((p) => p.tps)) * 1.1), 2);
      const maxSamples = Math.max(1, ...points.map((p) => p.samples));
      const logMax = Math.log10(maxSamples + 9);

      const bubbles = points.map((pt, idx) => {
        const px = padL + Math.max(0.04, Math.min(0.96, pt.ttftSec / maxTtft)) * plotW;
        const py = padT + plotH - Math.max(0.10, Math.min(0.91, pt.tps / maxTps)) * plotH;
        const norm = logMax > 1 ? Math.max(0, Math.min(1, (Math.log10(Math.max(1, pt.samples) + 9) - 1) / (logMax - 1))) : 0.5;
        const r = 7.5 + 10.5 * norm;
        return { ...pt, idx, px, py, r };
      });

      // 8-direction + 2-ring collision-aware frosted pill label placement
      const placedPills: Array<{ x: number; y: number; w: number; h: number }> = [];
      const dirs: Array<[number, number]> = [
        [1, 0], [-1, 0], [0, -1], [0, 1],
        [0.85, -0.85], [-0.85, -0.85], [0.85, 0.85], [-0.85, 0.85],
      ];
      const labelOrder = [...bubbles].sort((a, b) => {
        if (hoverIdx === a.idx) return -1;
        if (hoverIdx === b.idx) return 1;
        return b.samples - a.samples;
      });
      const pillByIdx = new Map<number, { x: number; y: number; w: number; h: number; leader?: { x1: number; y1: number; x2: number; y2: number } }>();
      for (const b of labelOrder) {
        const pillW = Math.min(126, Math.max(48, b.shortLabel.length * 6.3 + 20));
        const pillH = 18;
        let best: { x: number; y: number; w: number; h: number } | null = null;
        let bestPenalty = Infinity;
        const rings = [b.r + 6, b.r + 17, b.r + 29];
        for (let ri = 0; ri < rings.length; ri++) {
          const dist = rings[ri];
          for (const [dx, dy] of dirs) {
            const ax = b.px + dx * dist;
            const ay = b.py + dy * dist;
            const rx = dx > 0.2 ? ax : dx < -0.2 ? ax - pillW : ax - pillW / 2;
            const ry = dy > 0.2 ? ay : dy < -0.2 ? ay - pillH : ay - pillH / 2;
            const cx = Math.max(padL + 2, Math.min(padL + plotW - pillW - 2, rx));
            const cy = Math.max(padT + 2, Math.min(padT + plotH - pillH - 2, ry));
            let pen = ri * 14;
            for (const prev of placedPills) {
              const ox = Math.min(cx + pillW, prev.x + prev.w + 2.5) - Math.max(cx, prev.x - 2.5);
              const oy = Math.min(cy + pillH, prev.y + prev.h + 2) - Math.max(cy, prev.y - 2);
              if (ox > 0 && oy > 0) pen += 2000 + ox * oy;
            }
            for (const ob of bubbles) {
              const ox = Math.min(cx + pillW, ob.px + ob.r + 2) - Math.max(cx, ob.px - ob.r - 2);
              const oy = Math.min(cy + pillH, ob.py + ob.r + 2) - Math.max(cy, ob.py - ob.r - 2);
              if (ox > 0 && oy > 0) pen += (ob.idx === b.idx ? 900 : 480) + ox * oy;
            }
            if (pen < bestPenalty) {
              bestPenalty = pen;
              best = { x: cx, y: cy, w: pillW, h: pillH };
              if (pen === 0) break;
            }
          }
          if (bestPenalty === 0) break;
        }
        if (best) {
          placedPills.push(best);
          const nx = Math.max(best.x, Math.min(best.x + best.w, b.px));
          const ny = Math.max(best.y, Math.min(best.y + best.h, b.py));
          const d = Math.hypot(nx - b.px, ny - b.py);
          let leader: { x1: number; y1: number; x2: number; y2: number } | undefined;
          if (d - b.r > 4.5 && d > 0.01) {
            leader = {
              x1: b.px + ((nx - b.px) / d) * (b.r + 1.5),
              y1: b.py + ((ny - b.py) / d) * (b.r + 1.5),
              x2: nx,
              y2: ny,
            };
          }
          pillByIdx.set(b.idx, { ...best, leader });
        }
      }

      const drawOrder = [...bubbles].sort((a, b) => {
        if (hoverIdx === a.idx) return 1;
        if (hoverIdx === b.idx) return -1;
        return b.r - a.r;
      });

      const handleScatterMove = (e: React.MouseEvent<SVGSVGElement>) => {
        const rect = e.currentTarget.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const sx = ((e.clientX - rect.left) / rect.width) * W;
        const sy = ((e.clientY - rect.top) / rect.height) * H;
        let best: { idx: number; dist: number; hover: HoverPayload } | null = null;
        for (const b of bubbles) {
          const dist = Math.hypot(sx - b.px, sy - b.py);
          const hitR = Math.max(20, b.r + 8);
          if (dist <= hitR && (!best || dist < best.dist)) {
            best = { idx: b.idx, dist, hover: b.hover };
          }
        }
        if (best) {
          if (hoverIdx !== best.idx) {
            setHoverIdx(best.idx);
            onHoverChange(best.hover);
          }
        } else if (hoverIdx !== null) {
          setHoverIdx(null);
          onHoverChange(null);
        }
      };

      return (
        <svg
          viewBox={`0 0 ${W} ${H}`}
          width="100%"
          height={H}
          role="img"
          aria-label={card.title}
          onMouseMove={handleScatterMove}
          onMouseLeave={() => {
            setHoverIdx(null);
            onHoverChange(null);
          }}
        >
          <rect x={padL} y={padT} width={plotW / 2} height={plotH / 2} rx={8} fill="var(--icon-emerald)" opacity={0.055} />
          <text x={padL + 8} y={padT + 15} fontSize="9.5" fontWeight="600" fill="var(--icon-emerald)" opacity={0.82}>
            {fastZoneLabel}
          </text>
          {[0, 0.5, 1].map((frac, idx) => {
            const y = padT + plotH * (1 - frac);
            const x = padL + plotW * frac;
            return (
              <g key={idx}>
                <line x1={padL} y1={y} x2={padL + plotW} y2={y} stroke="var(--divider)" strokeOpacity={idx === 0 ? 0.8 : 0.5} strokeWidth={idx === 0 ? '0.9' : '0.7'} strokeDasharray={idx === 0 ? undefined : '2.5 3'} />
                <text x={padL - 8} y={y + 3.5} textAnchor="end" fontSize="10" fill="var(--text-tertiary)">
                  {Math.round(maxTps * frac)}
                </text>
                {idx > 0 && <line x1={x} y1={padT} x2={x} y2={padT + plotH} stroke="var(--divider)" strokeOpacity={0.5} strokeWidth="0.7" strokeDasharray="2.5 3" />}
                <text x={x} y={H - 6} textAnchor={idx === 0 ? 'start' : idx === 2 ? 'end' : 'middle'} fontSize="10" fill="var(--text-tertiary)">
                  {idx === 0 ? '0s' : `${(maxTtft * frac).toFixed(1)}s`}
                </text>
              </g>
            );
          })}
          {drawOrder.map((c) => {
            const isHov = hoverIdx === c.idx;
            const opacity = hoverIdx === null || isHov ? 1 : 0.24;
            const drawR = isHov ? c.r + 1.8 : c.r;
            return (
              <g key={c.idx} style={{ cursor: 'pointer', transition: 'opacity 140ms ease' }} opacity={opacity}>
                {isHov && <circle cx={c.px} cy={c.py} r={drawR + 6} fill={c.color} opacity={0.14} />}
                <circle cx={c.px} cy={c.py} r={drawR} fill={c.color} fillOpacity={isHov ? 0.28 : 0.19} stroke={c.color} strokeOpacity={isHov ? 0.96 : 0.82} strokeWidth={isHov ? 2.0 : 1.4} />
              </g>
            );
          })}
          {labelOrder.map((c) => {
            const pill = pillByIdx.get(c.idx);
            if (!pill) return null;
            const isHov = hoverIdx === c.idx;
            const opacity = hoverIdx === null || isHov ? 1 : 0.26;
            return (
              <g key={`pill-${c.idx}`} style={{ pointerEvents: 'none', transition: 'opacity 140ms ease' }} opacity={opacity}>
                {pill.leader && (
                  <line x1={pill.leader.x1} y1={pill.leader.y1} x2={pill.leader.x2} y2={pill.leader.y2} stroke={c.color} strokeOpacity={0.42} strokeWidth={0.85} />
                )}
                <rect
                  x={pill.x}
                  y={pill.y}
                  width={pill.w}
                  height={pill.h}
                  rx={pill.h / 2}
                  fill="var(--card-elevated)"
                  fillOpacity={isHov ? 0.96 : 0.88}
                  stroke={isHov ? c.color : 'var(--divider)'}
                  strokeOpacity={isHov ? 0.6 : 0.85}
                  strokeWidth={isHov ? 1 : 0.65}
                />
                <circle cx={pill.x + 8} cy={pill.y + pill.h / 2} r={2.3} fill={c.color} />
                <text x={pill.x + 14} y={pill.y + pill.h / 2 + 3.4} fontSize="10" fontWeight="500" fill="var(--text)">
                  {c.shortLabel.length > 16 ? `${c.shortLabel.slice(0, 15)}…` : c.shortLabel}
                </text>
              </g>
            );
          })}
        </svg>
      );
    };

    const renderRadarProfile = (
      dims: Array<{ label: string; shortLabel: string; scorePct: number; valueText: string; detail: string; tint: string; hover: HoverPayload }>,
    ) => {
      if (dims.length < 3) return renderEmpty();
      const n = dims.length;
      const rw = 296;
      const rh = 204;
      const cx = rw / 2;
      const cy = rh / 2 + 4;
      const radius = 64;
      const angleFor = (i: number) => -Math.PI / 2 + (i * 2 * Math.PI) / n;
      const dataPts = dims.map((d, i) => {
        const a = angleFor(i);
        const r = radius * (Math.max(10, Math.min(100, d.scorePct)) / 100);
        return { x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r };
      });
      return (
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(240px, 45%) minmax(0, 1fr)', gap: 14, alignItems: 'center' }}>
          <svg viewBox={`0 0 ${rw} ${rh}`} width="100%" height={rh} role="img" aria-label={card.title}>
            {[0.33, 0.66, 1].map((frac) => {
              const pts = Array.from({ length: n }, (_, i) => {
                const a = angleFor(i);
                return `${(cx + Math.cos(a) * radius * frac).toFixed(1)},${(cy + Math.sin(a) * radius * frac).toFixed(1)}`;
              }).join(' ');
              return <polygon key={frac} points={pts} fill="none" stroke="var(--divider)" strokeWidth={frac === 1 ? 1.1 : 0.8} />;
            })}
            {dims.map((d, i) => {
              const a = angleFor(i);
              const ex = cx + Math.cos(a) * radius;
              const ey = cy + Math.sin(a) * radius;
              const lx = cx + Math.cos(a) * (radius + 16);
              const ly = cy + Math.sin(a) * (radius + 15) + 3.5;
              const anchor = Math.abs(Math.cos(a)) < 0.2 ? 'middle' : Math.cos(a) > 0 ? 'start' : 'end';
              return (
                <g key={d.label}>
                  <line x1={cx} y1={cy} x2={ex} y2={ey} stroke="var(--divider)" strokeWidth={0.8} />
                  <text x={lx} y={ly} textAnchor={anchor} fontSize="10" fill="var(--text-secondary)">
                    {d.shortLabel}
                  </text>
                </g>
              );
            })}
            <polygon
              points={dataPts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')}
              fill="var(--icon-emerald)"
              fillOpacity={0.16}
              stroke="var(--icon-emerald)"
              strokeWidth={2}
              strokeLinejoin="round"
            />
            {dataPts.map((pt, i) => {
              const d = dims[i];
              const isHov = hoverIdx === i;
              return (
                <g
                  key={d.label}
                  style={{ cursor: 'pointer' }}
                  onMouseEnter={() => {
                    setHoverIdx(i);
                    onHoverChange(d.hover);
                  }}
                  onMouseLeave={() => {
                    setHoverIdx(null);
                    onHoverChange(null);
                  }}
                >
                  {isHov && <circle cx={pt.x} cy={pt.y} r={9} fill={d.tint} opacity={0.22} />}
                  <circle cx={pt.x} cy={pt.y} r={isHov ? 5 : 3.8} fill={d.tint} stroke="var(--card)" strokeWidth={1.4} />
                  <circle cx={pt.x} cy={pt.y} r={14} fill="transparent" />
                </g>
              );
            })}
          </svg>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            {dims.map((d, i) => {
              const isHov = hoverIdx === i;
              return (
                <div
                  key={d.label}
                  onMouseEnter={() => {
                    setHoverIdx(i);
                    onHoverChange(d.hover);
                  }}
                  onMouseLeave={() => {
                    setHoverIdx(null);
                    onHoverChange(null);
                  }}
                  style={{
                    padding: '5px 8px',
                    borderRadius: 8,
                    background: isHov ? 'var(--subcard)' : 'transparent',
                    borderTop: i > 0 && !isHov ? '0.5px solid var(--divider)' : '0.5px solid transparent',
                    cursor: 'pointer',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600 }}>
                      <span style={{ width: 7, height: 7, borderRadius: '50%', background: d.tint }} />
                      {d.label}
                    </span>
                    <span className="tabular" style={{ fontSize: 12, fontWeight: 700 }}>{d.valueText}</span>
                  </div>
                  <div style={{ fontSize: 10.5, color: 'var(--text-tertiary)', paddingLeft: 13, marginTop: 1 }}>
                    {d.detail}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      );
    };

    // ─── Card 1: quota_value ───

  return {
    renderVelocityScatter,
    renderRadarProfile,
  };
}
export type AdvancedPrimitives = ReturnType<typeof createAdvancedPrimitives>;
