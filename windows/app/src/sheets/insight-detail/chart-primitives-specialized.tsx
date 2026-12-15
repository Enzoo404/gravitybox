import {
  type ChartDrawBase,
  type HoverPayload,
} from './chart-helpers';

export function createSpecializedPrimitives(ctx: ChartDrawBase) {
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

    const renderHorizontalBars = (
      items: Array<{
        label: string;
        sharePct: number;
        rightText: string;
        tint: string;
        segments?: Array<{ pct: number; color: string; opacity?: number }>;
        hover: HoverPayload;
      }>,
      verticalRef?: { pct: number; label: string },
      footerRail?: { leftLabel: string; rightLabel: string; leftPct: number },
    ) => {
      if (items.length === 0) return renderEmpty();
      return (
        <div style={{ position: 'relative', display: 'flex', flexDirection: 'column', gap: 6, padding: '2px 0' }}>
          {verticalRef && (
            <div style={{ position: 'relative', height: 15, margin: '0 8px' }}>
              <span
                style={{
                  position: 'absolute',
                  ...(verticalRef.pct > 82
                    ? { right: 0 }
                    : verticalRef.pct < 18
                      ? { left: 0 }
                      : { left: `${verticalRef.pct}%`, transform: 'translateX(-50%)' }),
                  fontSize: 10,
                  fontWeight: 600,
                  color: 'var(--icon-emerald)',
                  whiteSpace: 'nowrap',
                }}
              >
                {verticalRef.label}
              </span>
            </div>
          )}
          <div style={{ position: 'relative', display: 'flex', flexDirection: 'column', gap: 4 }}>
            {/* Align 75% reference line strictly with inner 8px padded track coordinates */}
            {verticalRef && (
              <div
                aria-hidden="true"
                style={{
                  position: 'absolute',
                  left: 8,
                  right: 8,
                  top: 0,
                  bottom: 0,
                  pointerEvents: 'none',
                  zIndex: 2,
                }}
              >
                <div
                  style={{
                    position: 'absolute',
                    left: `${verticalRef.pct}%`,
                    top: 0,
                    bottom: 0,
                    borderLeft: '1.2px dashed var(--icon-emerald)',
                    opacity: 0.78,
                  }}
                />
              </div>
            )}
            {items.map((it, idx) => {
              const isHov = hoverIdx === idx;
              const dim = hoverIdx !== null && !isHov ? 0.42 : 1;
              return (
                <div
                  key={idx}
                  onMouseEnter={() => {
                    setHoverIdx(idx);
                    onHoverChange(it.hover);
                  }}
                  onMouseLeave={() => {
                    setHoverIdx(null);
                    onHoverChange(null);
                  }}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 5,
                    padding: '5px 8px',
                    borderRadius: 8,
                    background: isHov ? 'var(--subcard)' : 'transparent',
                    opacity: dim,
                    transition: 'background 120ms ease, opacity 120ms ease',
                    cursor: 'pointer',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, fontSize: 12 }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontWeight: 500, color: 'var(--text)', minWidth: 0 }}>
                      <span style={{ width: 7, height: 7, borderRadius: 99, background: it.tint, flexShrink: 0 }} />
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{it.label}</span>
                    </span>
                    <span className="tabular" style={{ color: 'var(--text-secondary)', fontSize: 11.5, flexShrink: 0 }}>{it.rightText}</span>
                  </div>
                  <div style={{ height: 7, borderRadius: 999, background: 'var(--track)', overflow: 'hidden', display: 'flex' }}>
                    {it.segments ? (
                      it.segments.map((seg, sIdx) =>
                        seg.pct > 0 ? (
                          <div
                            key={sIdx}
                            style={{
                              width: `${Math.max(0, Math.min(100, seg.pct))}%`,
                              height: '100%',
                              background: seg.color,
                              opacity: seg.opacity ?? 1,
                            }}
                          />
                        ) : null,
                      )
                    ) : (
                      <div style={{ width: `${Math.max(2, Math.min(100, it.sharePct))}%`, height: '100%', borderRadius: 999, background: it.tint }} />
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          {footerRail && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5, padding: '6px 8px 0' }}>
              <div className="tabular" style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--text-secondary)' }}>
                <span>{footerRail.leftLabel}</span>
                <span style={{ color: 'var(--icon-indigo)', fontWeight: 600 }}>{footerRail.rightLabel}</span>
              </div>
              <div style={{ height: 8, borderRadius: 999, overflow: 'hidden', display: 'flex', background: 'var(--track)' }}>
                <div style={{ width: `${Math.max(0, Math.min(100, footerRail.leftPct))}%`, background: 'var(--icon-indigo)' }} />
                <div style={{ width: `${Math.max(0, 100 - footerRail.leftPct)}%`, background: 'var(--icon-blue)', opacity: 0.45 }} />
              </div>
            </div>
          )}
        </div>
      );
    };

    const renderDonutBreakdown = (
      centerValue: string,
      centerLabel: string,
      items: Array<{ label: string; sharePct: number; rightText: string; color: string; hover: HoverPayload }>,
      showOtherSlice = false,
    ) => {
      if (items.length === 0) return renderEmpty();
      const size = 188;
      const cx = size / 2;
      const cy = size / 2;
      const midR = 66;
      const strokeW = 18;
      const sumPct = items.reduce((acc, it) => acc + Math.max(0, it.sharePct), 0);
      const denom = showOtherSlice ? Math.max(100, sumPct) : Math.max(0.001, sumPct);
      const visibleCount = items.filter((it) => it.sharePct > 0.2).length + (showOtherSlice && sumPct < 99.4 ? 1 : 0);
      const gapDeg = visibleCount > 1 ? 2.0 : 0;

      const polar = (deg: number) => {
        const rad = ((deg - 90) * Math.PI) / 180;
        return { x: cx + Math.cos(rad) * midR, y: cy + Math.sin(rad) * midR };
      };
      const arcPath = (startDeg: number, endDeg: number) => {
        const span = Math.max(0.5, Math.min(359.4, endDeg - startDeg));
        const p1 = polar(startDeg);
        const p2 = polar(startDeg + span);
        const largeArc = span > 180 ? 1 : 0;
        return `M ${p1.x.toFixed(2)} ${p1.y.toFixed(2)} A ${midR} ${midR} 0 ${largeArc} 1 ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`;
      };

      let cursorDeg = 0;
      const arcs: Array<{ idx: number; d: string; color: string; hover: HoverPayload }> = [];
      items.forEach((it, idx) => {
        const rawDeg = (Math.max(0, it.sharePct) / denom) * 360;
        if (rawDeg <= 0.4) return;
        const startDeg = cursorDeg + gapDeg / 2;
        const endDeg = startDeg + Math.max(0.8, rawDeg - gapDeg);
        cursorDeg += rawDeg;
        arcs.push({ idx, d: arcPath(startDeg, endDeg), color: it.color, hover: it.hover });
      });

      const otherArcD =
        showOtherSlice && sumPct < 99.4 && ((100 - sumPct) / denom) * 360 > 1.2
          ? arcPath(cursorDeg + gapDeg / 2, cursorDeg + ((100 - sumPct) / denom) * 360 - gapDeg / 2)
          : null;

      return (
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(176px, 37%) minmax(0, 1fr)', gap: 14, alignItems: 'center', minHeight: 192 }}>
          <svg viewBox={`0 0 ${size} ${size}`} width="100%" height={size} role="img" aria-label={card.title} style={{ maxWidth: 210, margin: '0 auto' }}>
            <circle cx={cx} cy={cy} r={midR} fill="none" stroke="var(--track)" strokeWidth={strokeW} />
            {arcs.map((a) => {
              const isHov = hoverIdx === a.idx;
              const opacity = hoverIdx === null || isHov ? 1 : 0.3;
              return (
                <path
                  key={a.idx}
                  d={a.d}
                  fill="none"
                  stroke={a.color}
                  strokeWidth={isHov ? strokeW + 3 : strokeW}
                  strokeLinecap="butt"
                  opacity={opacity}
                  style={{ cursor: 'pointer', transition: 'opacity 120ms ease, stroke-width 120ms ease' }}
                  onMouseEnter={() => {
                    setHoverIdx(a.idx);
                    onHoverChange(a.hover);
                  }}
                  onMouseLeave={() => {
                    setHoverIdx(null);
                    onHoverChange(null);
                  }}
                />
              );
            })}
            {otherArcD && (
              <path
                d={otherArcD}
                fill="none"
                stroke="var(--icon-slate)"
                strokeWidth={strokeW}
                opacity={hoverIdx === null ? 0.35 : 0.16}
              />
            )}
            <text
              x={cx}
              y={cy - 2}
              textAnchor="middle"
              className="tabular"
              fontSize={centerValue.length > 7 ? 15 : 18}
              fontWeight="700"
              fill="var(--text)"
            >
              {centerValue}
            </text>
            <text x={cx} y={cy + 15} textAnchor="middle" fontSize="10.5" fontWeight="500" fill="var(--text-secondary)">
              {centerLabel}
            </text>
          </svg>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
            {items.map((it, idx) => {
              const isHov = hoverIdx === idx;
              const dim = hoverIdx !== null && !isHov ? 0.42 : 1;
              return (
                <div
                  key={idx}
                  onMouseEnter={() => {
                    setHoverIdx(idx);
                    onHoverChange(it.hover);
                  }}
                  onMouseLeave={() => {
                    setHoverIdx(null);
                    onHoverChange(null);
                  }}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                    padding: '7px 8px',
                    borderRadius: 8,
                    background: isHov ? 'var(--subcard)' : 'transparent',
                    borderTop: idx > 0 && !isHov ? '0.5px solid var(--divider)' : '0.5px solid transparent',
                    opacity: dim,
                    cursor: 'pointer',
                    transition: 'background 120ms ease, opacity 120ms ease',
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, fontSize: 12, fontWeight: 500, color: 'var(--text)', minWidth: 0 }}>
                    <span style={{ width: 7.5, height: 7.5, borderRadius: '50%', background: it.color, flexShrink: 0 }} />
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{it.label}</span>
                  </span>
                  <span className="tabular" style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary)', flexShrink: 0 }}>
                    {it.rightText}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      );
    };

    const renderHandoffFlow = (
      items: Array<{
        fromName: string;
        toName: string;
        fromColor: string;
        toColor: string;
        count: number;
        sharePct: number;
        hover: HoverPayload;
      }>,
    ) => {
      if (items.length === 0) return renderEmpty();
      const maxCount = Math.max(1, ...items.map((it) => it.count));
      return (
        <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 8, minHeight: 192, padding: '4px 0' }}>
          {items.map((it, idx) => {
            const isHov = hoverIdx === idx;
            const dim = hoverIdx !== null && !isHov ? 0.38 : 1;
            const pctW = Math.max(16, Math.min(100, (it.count / maxCount) * 100));
            return (
              <div
                key={idx}
                onMouseEnter={() => {
                  setHoverIdx(idx);
                  onHoverChange(it.hover);
                }}
                onMouseLeave={() => {
                  setHoverIdx(null);
                  onHoverChange(null);
                }}
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'minmax(112px, 1.3fr) minmax(72px, 1fr) minmax(112px, 1.3fr) 64px',
                  alignItems: 'center',
                  gap: 8,
                  padding: '6px 8px',
                  borderRadius: 9,
                  background: isHov ? 'var(--subcard)' : 'transparent',
                  opacity: dim,
                  cursor: 'pointer',
                  transition: 'background 120ms ease, opacity 120ms ease',
                }}
              >
                <div
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    padding: '4px 9px',
                    borderRadius: 8,
                    background: 'var(--subcard)',
                    border: '0.5px solid var(--border)',
                    minWidth: 0,
                  }}
                >
                  <span style={{ width: 7, height: 7, borderRadius: '50%', background: it.fromColor, flexShrink: 0 }} />
                  <span style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {it.fromName}
                  </span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 3, minWidth: 0 }}>
                  <div style={{ flex: 1, height: 6, borderRadius: 999, background: 'var(--track)', overflow: 'hidden' }}>
                    <div
                      style={{
                        width: `${pctW}%`,
                        height: '100%',
                        borderRadius: 999,
                        background: `linear-gradient(90deg, ${it.fromColor}, ${it.toColor})`,
                      }}
                    />
                  </div>
                  <svg width="7" height="9" viewBox="0 0 7 9" aria-hidden="true" style={{ flexShrink: 0 }}>
                    <path d="M0 0.5 L6.5 4.5 L0 8.5 Z" fill={it.toColor} />
                  </svg>
                </div>
                <div
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    padding: '4px 9px',
                    borderRadius: 8,
                    background: 'var(--subcard)',
                    border: '0.5px solid var(--border)',
                    minWidth: 0,
                  }}
                >
                  <span style={{ width: 7, height: 7, borderRadius: '50%', background: it.toColor, flexShrink: 0 }} />
                  <span style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {it.toName}
                  </span>
                </div>
                <div className="tabular" style={{ textAlign: 'right', lineHeight: 1.25 }}>
                  <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text)' }}>{it.count}×</div>
                  {it.sharePct > 0.5 && (
                    <div style={{ fontSize: 10.5, color: 'var(--text-tertiary)' }}>{Math.round(it.sharePct)}%</div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      );
    };

    const renderVerticalStackedColumns = (
      items: Array<{
        label: string;
        topText: string;
        segments: Array<{ pct: number; color: string; opacity?: number }>;
        muted?: boolean;
        hover: HoverPayload;
      }>,
    ) => {
      if (items.length === 0) return renderEmpty();
      const localPadT = 24;
      const localPlotH = H - localPadT - padB;
      const slot = plotW / items.length;
      const barW = Math.min(44, Math.max(24, slot * 0.38));
      return (
        <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} role="img" aria-label={card.title}>
          <defs>
            <linearGradient id="gb-cache-mint-grad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#12A594" stopOpacity="0.90" />
              <stop offset="100%" stopColor="#12A594" stopOpacity="0.66" />
            </linearGradient>
            {items.map((_, i) => {
              const x = padL + slot * i + (slot - barW) / 2;
              return (
                <clipPath key={i} id={`gb-vstack-clip-${i}`}>
                  <rect x={x} y={localPadT} width={barW} height={localPlotH} rx={7.5} />
                </clipPath>
              );
            })}
          </defs>
          {[0, 0.5, 1].map((frac, idx) => {
            const y = localPadT + localPlotH * (1 - frac);
            return (
              <g key={idx}>
                <line x1={padL} y1={y} x2={padL + plotW} y2={y} stroke="var(--divider)" strokeOpacity={idx === 0 ? 0.85 : 0.55} strokeWidth={idx === 0 ? '0.9' : '0.75'} strokeDasharray={idx === 0 ? undefined : '2.5 3'} />
                <text x={padL - 8} y={y + 3.5} textAnchor="end" fontSize="10" fill="var(--text-tertiary)">
                  {Math.round(frac * 100)}%
                </text>
              </g>
            );
          })}
          {items.map((it, i) => {
            const x = padL + slot * i + (slot - barW) / 2;
            const isHov = hoverIdx === i;
            const baseOpacity = it.muted ? 0.6 : 1;
            const opacity = hoverIdx === null || isHov ? baseOpacity : 0.34;
            let bottomY = localPadT + localPlotH;
            return (
              <g
                key={i}
                style={{ cursor: 'pointer', transition: 'opacity 140ms ease' }}
                onMouseEnter={() => {
                  setHoverIdx(i);
                  onHoverChange(it.hover);
                }}
                onMouseLeave={() => {
                  setHoverIdx(null);
                  onHoverChange(null);
                }}
              >
                <rect x={padL + slot * i} y={localPadT - 4} width={slot} height={localPlotH + 14} fill="transparent" />
                {isHov && <rect x={x - 10} y={localPadT - 14} width={barW + 20} height={localPlotH + 14} rx={8} fill="var(--subcard)" />}
                <rect x={x} y={localPadT} width={barW} height={localPlotH} rx={7.5} fill="var(--track)" opacity={0.55} stroke="var(--divider)" strokeOpacity={0.7} strokeWidth={0.6} />
                <g clipPath={`url(#gb-vstack-clip-${i})`} opacity={opacity}>
                  {it.segments.map((seg, sIdx) => {
                    if (seg.pct <= 0.1) return null;
                    const sh = (Math.max(0, Math.min(100, seg.pct)) / 100) * localPlotH;
                    const gap = sIdx > 0 ? 1.8 : 0;
                    const yTop = bottomY - sh;
                    const hDraw = Math.max(1.5, sh - gap);
                    bottomY = yTop;
                    return (
                      <rect
                        key={sIdx}
                        x={x}
                        y={yTop}
                        width={barW}
                        height={hDraw}
                        fill={sIdx === 0 ? 'url(#gb-cache-mint-grad)' : seg.color}
                        opacity={sIdx === 0 ? 1 : seg.opacity ?? 1}
                      />
                    );
                  })}
                </g>
                <text x={x + barW / 2} y={localPadT - 7} textAnchor="middle" fontSize="11" fontWeight="600" fill="var(--text)">
                  {it.topText}
                </text>
                <text x={x + barW / 2} y={H - 6} textAnchor="middle" fontSize="10.5" fill="var(--text-secondary)">
                  {it.label.length > 14 ? `${it.label.slice(0, 13)}…` : it.label}
                </text>
              </g>
            );
          })}
        </svg>
      );
    };

    const renderDumbbellRange = (
      items: Array<{ label: string; p50: number; p90: number; rightText: string; tint: string; hover: HoverPayload }>,
      maxValRaw: number,
      unitSuffix: string,
    ) => {
      if (items.length === 0) return renderEmpty();
      const safeMax = niceAxisMax(Math.max(1, maxValRaw), 2);
      const localPadL = 148;
      const localPadR = 104;
      const localPadT = 8;
      const localPadB = 24;
      const localPlotW = W - localPadL - localPadR;
      const localPlotH = H - localPadT - localPadB;
      const rowH = Math.min(35, localPlotH / items.length);
      const startY = localPadT + Math.max(0, (localPlotH - rowH * items.length) / 2);

      return (
        <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} role="img" aria-label={card.title}>
          {[0, 0.5, 1].map((frac, idx) => {
            const gx = localPadL + localPlotW * frac;
            const val = Math.round(safeMax * frac);
            return (
              <g key={idx}>
                <line
                  x1={gx}
                  y1={localPadT}
                  x2={gx}
                  y2={localPadT + localPlotH}
                  stroke="var(--divider)"
                  strokeOpacity={idx === 0 ? 0.72 : 0.48}
                  strokeWidth={idx === 0 ? 0.85 : 0.7}
                  strokeDasharray={idx === 0 ? undefined : '2.5 3'}
                />
                <text x={gx} y={H - 6} textAnchor={idx === 0 ? 'start' : idx === 2 ? 'end' : 'middle'} fontSize="10" fill="var(--text-tertiary)">
                  {idx === 2 && unitSuffix ? `${val}${unitSuffix}` : val}
                </text>
              </g>
            );
          })}
          {items.map((it, idx) => {
            const rowY = startY + idx * rowH;
            const midY = rowY + rowH / 2;
            const isHov = hoverIdx === idx;
            const opacity = hoverIdx === null || isHov ? 1 : 0.35;
            const x50 = localPadL + Math.max(0, Math.min(1, it.p50 / safeMax)) * localPlotW;
            const hi = Math.max(it.p50, it.p90);
            const x90 = localPadL + Math.max(0, Math.min(1, hi / safeMax)) * localPlotW;
            return (
              <g
                key={idx}
                style={{ cursor: 'pointer', transition: 'opacity 140ms ease' }}
                opacity={opacity}
                onMouseEnter={() => {
                  setHoverIdx(idx);
                  onHoverChange(it.hover);
                }}
                onMouseLeave={() => {
                  setHoverIdx(null);
                  onHoverChange(null);
                }}
              >
                <rect x={0} y={rowY} width={W} height={rowH} fill="transparent" />
                <rect x={0} y={rowY + 1} width={W} height={rowH - 2} rx={8} fill={isHov ? 'var(--subcard)' : 'transparent'} style={{ transition: 'fill 140ms ease' }} />
                <text x={6} y={midY + 4} fontSize="11.5" fontWeight="500" fill="var(--text)">
                  {it.label.length > 18 ? `${it.label.slice(0, 17)}…` : it.label}
                </text>
                <rect x={localPadL} y={midY - 0.75} width={localPlotW} height={1.5} rx={0.75} fill="var(--divider)" opacity={0.65} />
                {x90 - x50 > 2 && (
                  <>
                    <rect x={x50} y={midY - 3.2} width={x90 - x50} height={6.4} rx={3.2} fill="var(--card)" />
                    <rect x={x50} y={midY - 3.2} width={x90 - x50} height={6.4} rx={3.2} fill={it.tint} opacity={0.36} />
                    <circle cx={x90} cy={midY} r={isHov ? 5.2 : 4.4} fill="var(--card)" stroke={it.tint} strokeWidth={2} />
                  </>
                )}
                <circle cx={x50} cy={midY} r={isHov ? 5.6 : 4.6} fill={it.tint} stroke="var(--card)" strokeWidth={1.4} />
                <text x={W - 6} y={midY + 4} textAnchor="end" className="tabular" fontSize="11" fill="var(--text-secondary)">
                  {it.rightText}
                </text>
              </g>
            );
          })}
        </svg>
      );
    };


  return {
    renderHorizontalBars,
    renderDonutBreakdown,
    renderHandoffFlow,
    renderVerticalStackedColumns,
    renderDumbbellRange,
  };
}
export type SpecializedPrimitives = ReturnType<typeof createSpecializedPrimitives>;
