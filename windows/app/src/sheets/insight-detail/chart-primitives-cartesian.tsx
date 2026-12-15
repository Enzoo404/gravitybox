import {
  fmtTokens,
  fmtUsd,
  fmtUsdAxis,
  smoothPath,
  type ChartDrawBase,
  type HoverPayload,
} from './chart-helpers';

export function createCartesianPrimitives(ctx: ChartDrawBase) {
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
    emptyLabel,
    hoverIdx,
    setHoverIdx,
    onHoverChange,
    niceAxisMax,
    renderEmpty,
  } = ctx;

    const renderLine = (
      points: Array<{ label: string; value: number; rough?: boolean; hover: HoverPayload }>,
      tint: string,
      fmtAxis: (v: number, maxVal: number) => string,
      refLine?: { value: number; label: string },
      targetZoneMin?: number,
      isPercent?: boolean,
      minValue = 0,
      customEmpty?: string,
    ) => {
      if (points.length === 0) return renderEmpty(customEmpty || emptyLabel);
      const rawMax = Math.max(1e-6, ...points.map((p) => p.value), refLine?.value ?? 0);
      const maxVal = isPercent ? 100 : niceAxisMax(rawMax, 2);
      const safeMin = Math.min(minValue, maxVal - 0.01);
      const span = Math.max(0.01, maxVal - safeMin);
      const coords = points.map((p, i) => {
        const x = points.length === 1 ? padL + plotW / 2 : padL + (plotW * i) / (points.length - 1);
        const y = padT + plotH - Math.min(1, Math.max(0, (p.value - safeMin) / span)) * plotH;
        return { ...p, x, y };
      });
      const lineD = smoothPath(coords, padT, padT + plotH);
      const areaD = `${lineD} L${coords[coords.length - 1].x.toFixed(1)},${(padT + plotH).toFixed(1)} L${coords[0].x.toFixed(1)},${(padT + plotH).toFixed(1)} Z`;
      const labelStep = Math.max(1, Math.ceil(coords.length / 6));
      const estW = (lbl: string | undefined) => Math.max(22, String(lbl ?? '').length * 6.2);
      const visibleXLabelIndices = new Set<number>();
      if (coords.length > 0) {
        const lastIdx = coords.length - 1;
        const lastLw = estW(coords[lastIdx].label);
        const lastLeftX = Math.max(padL, padL + plotW - lastLw);
        let prevRightX = -Infinity;
        for (let i = 0; i < coords.length; i++) {
          const isFirst = i === 0;
          const isLast = i === lastIdx;
          if (!isFirst && !isLast && i % labelStep !== 0) continue;
          const lw = estW(coords[i].label);
          const lx = Math.max(padL, Math.min(padL + plotW - lw, coords[i].x - lw / 2));
          if (!isFirst && !isLast) {
            if (lx < prevRightX + 8 || lx + lw + 8 > lastLeftX) continue;
          } else if (isLast && !isFirst && lx < prevRightX + 6) {
            continue;
          }
          visibleXLabelIndices.add(i);
          prevRightX = lx + lw;
        }
      }
      const hov = hoverIdx !== null && coords[hoverIdx] ? coords[hoverIdx] : null;
      const refY =
        refLine && refLine.value > 0
          ? padT + plotH - Math.min(1, Math.max(0, (refLine.value - safeMin) / span)) * plotH
          : null;

      return (
        <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} role="img" aria-label={card.title}>
          {targetZoneMin !== undefined && targetZoneMin < maxVal && (
            <rect
              x={padL}
              y={padT}
              width={plotW}
              height={plotH * (1 - Math.max(0, (targetZoneMin - safeMin) / span))}
              fill="var(--icon-emerald)"
              opacity={0.07}
            />
          )}
          {[0, 0.5, 1].map((frac, idx) => {
            const y = padT + plotH * (1 - frac);
            // Skip mid gray gridline if it overlaps within 3px of a colored reference line (e.g. 75% on 50..100%)
            const overlapsRef = idx === 1 && refY !== null && Math.abs(y - refY) < 3;
            return (
              <g key={idx}>
                {!overlapsRef && (
                  <line
                    x1={padL}
                    y1={y}
                    x2={padL + plotW}
                    y2={y}
                    stroke="var(--divider)"
                    strokeWidth="1"
                    strokeDasharray={idx === 0 ? undefined : '2.5 3'}
                  />
                )}
                <text x={padL - 8} y={y + 3.5} textAnchor="end" fontSize="10" fill="var(--text-tertiary)">
                  {fmtAxis(safeMin + span * frac, maxVal)}
                </text>
              </g>
            );
          })}
          {refLine && refY !== null && (
            <g>
              <line x1={padL} y1={refY} x2={padL + plotW} y2={refY} stroke="var(--icon-emerald)" strokeWidth="1.2" strokeDasharray="4 4" />
              <text
                x={padL + plotW}
                y={refY < padT + 14 ? refY + 12 : refY - 5}
                textAnchor="end"
                fontSize="10"
                fontWeight="600"
                fill="var(--icon-emerald)"
              >
                {refLine.label}
              </text>
            </g>
          )}
          {safeMin <= 0 && <path d={areaD} fill={tint} opacity={0.14} />}
          <path d={lineD} fill="none" stroke={tint} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
          {hov && (
            <g>
              <line x1={hov.x} y1={padT} x2={hov.x} y2={padT + plotH} stroke={tint} strokeWidth="1" strokeDasharray="3 3" opacity={0.65} />
              <circle cx={hov.x} cy={hov.y} r={7.5} fill={tint} opacity={0.18} />
            </g>
          )}
          {coords.map((c, i) => {
            const isDip = targetZoneMin !== undefined && c.value < targetZoneMin;
            const hollow = Boolean(c.rough || isDip);
            return (
              <g key={i}>
                <circle
                  cx={c.x}
                  cy={c.y}
                  r={hoverIdx === i ? 5 : hollow ? 4.3 : 3.4}
                  fill={hollow ? 'var(--card-elevated)' : tint}
                  stroke={hollow ? 'var(--icon-amber)' : 'var(--card)'}
                  strokeWidth={hollow ? 1.8 : 1.3}
                />
                <rect
                  x={c.x - Math.max(10, plotW / Math.max(2, coords.length * 2))}
                  y={padT}
                  width={Math.max(20, plotW / Math.max(1, coords.length))}
                  height={plotH}
                  fill="transparent"
                  style={{ cursor: 'crosshair', outline: 'none' }}
                  tabIndex={0}
                  role="button"
                  aria-label={`${c.label}: ${c.hover.primaryValue}`}
                  onMouseEnter={() => {
                    setHoverIdx(i);
                    onHoverChange(c.hover);
                  }}
                  onMouseLeave={() => {
                    setHoverIdx(null);
                    onHoverChange(null);
                  }}
                  onFocus={() => {
                    setHoverIdx(i);
                    onHoverChange(c.hover);
                  }}
                  onBlur={() => {
                    setHoverIdx(null);
                    onHoverChange(null);
                  }}
                />
                {visibleXLabelIndices.has(i) && (
                  <text
                    x={i === 0 ? padL : i === coords.length - 1 ? padL + plotW : c.x}
                    y={H - 6}
                    textAnchor={i === 0 ? 'start' : i === coords.length - 1 ? 'end' : 'middle'}
                    fontSize="10"
                    fill="var(--text-tertiary)"
                  >
                    {c.label}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      );
    };

    const renderBars = (
      items: Array<{ label: string; value: number; hover: HoverPayload }>,
      tint: string,
      fmtAxis: (v: number, maxVal: number) => string,
      highlightIndices?: Set<number>,
    ) => {
      if (items.length === 0) return renderEmpty();
      const maxVal = niceAxisMax(Math.max(1e-6, ...items.map((p) => p.value)), 2);
      const slot = plotW / items.length;
      const barW = Math.max(6, Math.min(40, slot * 0.58));
      const labelStep = Math.max(1, Math.ceil(items.length / 6));
      const hasHighlights = Boolean(highlightIndices && highlightIndices.size > 0);
      return (
        <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} role="img" aria-label={card.title}>
          {[0, 0.5, 1].map((frac, idx) => {
            const y = padT + plotH * (1 - frac);
            return (
              <g key={idx}>
                <line x1={padL} y1={y} x2={padL + plotW} y2={y} stroke="var(--divider)" strokeWidth="1" strokeDasharray={idx === 0 ? undefined : '2.5 3'} />
                <text x={padL - 8} y={y + 3.5} textAnchor="end" fontSize="10" fill="var(--text-tertiary)">
                  {fmtAxis(maxVal * frac, maxVal)}
                </text>
              </g>
            );
          })}
          {items.map((it, i) => {
            const h = it.value > 0 ? Math.max(3.5, (it.value / maxVal) * plotH) : 0;
            const x = padL + slot * i + (slot - barW) / 2;
            const isHov = hoverIdx === i;
            const baseOpacity = hasHighlights ? (highlightIndices!.has(i) ? 0.96 : 0.32) : 0.92;
            const opacity = hoverIdx === null ? baseOpacity : isHov ? 0.98 : baseOpacity * 0.38;
            return (
              <g
                key={i}
                style={{ cursor: 'pointer', outline: 'none' }}
                tabIndex={0}
                role="button"
                aria-label={`${it.label}: ${it.hover.primaryValue}`}
                onMouseEnter={() => {
                  setHoverIdx(i);
                  onHoverChange(it.hover);
                }}
                onMouseLeave={() => {
                  setHoverIdx(null);
                  onHoverChange(null);
                }}
                onFocus={() => {
                  setHoverIdx(i);
                  onHoverChange(it.hover);
                }}
                onBlur={() => {
                  setHoverIdx(null);
                  onHoverChange(null);
                }}
              >
                <rect x={padL + slot * i} y={padT} width={slot} height={plotH} fill="transparent" />
                {isHov && <rect x={x - 5} y={padT} width={barW + 10} height={plotH} rx={7} fill="var(--subcard)" />}
                {h > 0 && <rect x={x} y={padT + plotH - h} width={barW} height={h} rx={Math.min(5, barW / 2)} fill={tint} opacity={opacity} />}
                {(i % labelStep === 0 || i === items.length - 1) && (
                  <text x={x + barW / 2} y={H - 6} textAnchor="middle" fontSize="10" fill="var(--text-tertiary)">
                    {it.label}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      );
    };

    const renderStackedBars = (
      items: Array<{ label: string; primary: number; secondary: number; unpriced?: boolean; hover: HoverPayload }>,
      primaryTint: string,
      secondaryTint: string,
      fmtAxis: (v: number, maxVal: number) => string,
    ) => {
      if (items.length === 0) return renderEmpty();
      const maxVal = niceAxisMax(
        Math.max(1e-6, ...items.map((p) => (p.unpriced ? 0 : Math.max(p.primary, p.primary + Math.max(0, p.secondary))))),
        2,
      );
      const slot = plotW / items.length;
      const barW = Math.max(6, Math.min(44, slot * 0.6));
      const labelStep = Math.max(1, Math.ceil(items.length / 6));
      return (
        <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} role="img" aria-label={card.title}>
          {[0, 0.5, 1].map((frac, idx) => {
            const y = padT + plotH * (1 - frac);
            return (
              <g key={idx}>
                <line x1={padL} y1={y} x2={padL + plotW} y2={y} stroke="var(--divider)" strokeWidth="1" strokeDasharray={idx === 0 ? undefined : '2.5 3'} />
                <text x={padL - 8} y={y + 3.5} textAnchor="end" fontSize="10" fill="var(--text-tertiary)">
                  {fmtAxis(maxVal * frac, maxVal)}
                </text>
              </g>
            );
          })}
          {items.map((it, i) => {
            const h1 = !it.unpriced && it.primary > 0 ? Math.max(4, (it.primary / maxVal) * plotH) : 0;
            const h2 = !it.unpriced && it.secondary > 0 ? Math.max(4, (it.secondary / maxVal) * plotH) : 0;
            const x = padL + slot * i + (slot - barW) / 2;
            const isHov = hoverIdx === i;
            const dim = hoverIdx === null || isHov ? 1 : 0.3;
            const y1 = padT + plotH - h1;
            const y2 = Math.max(padT, y1 - h2 - (h1 > 0 ? 2 : 0));
            const clampedH2 = Math.max(0, y1 - (h1 > 0 ? 2 : 0) - y2);
            const gapH = Math.max(10, plotH * 0.14);
            return (
              <g
                key={i}
                style={{ cursor: 'pointer', outline: 'none' }}
                tabIndex={0}
                role="button"
                aria-label={`${it.label}: ${it.hover.primaryValue}`}
                onMouseEnter={() => {
                  setHoverIdx(i);
                  onHoverChange(it.hover);
                }}
                onMouseLeave={() => {
                  setHoverIdx(null);
                  onHoverChange(null);
                }}
                onFocus={() => {
                  setHoverIdx(i);
                  onHoverChange(it.hover);
                }}
                onBlur={() => {
                  setHoverIdx(null);
                  onHoverChange(null);
                }}
              >
                <rect x={padL + slot * i} y={padT} width={slot} height={plotH} fill="transparent" />
                {isHov && <rect x={x - 5} y={padT} width={barW + 10} height={plotH} rx={7} fill="var(--subcard)" />}
                {it.unpriced ? (
                  <rect
                    x={x}
                    y={padT + plotH - gapH}
                    width={barW}
                    height={gapH}
                    rx={Math.min(4.5, barW / 2)}
                    fill="var(--subcard)"
                    stroke="var(--text-tertiary)"
                    strokeWidth="1.1"
                    strokeDasharray="2.5 2.5"
                    opacity={dim * 0.8}
                  />
                ) : (
                  <>
                    {h1 > 0 && <rect x={x} y={y1} width={barW} height={h1} rx={Math.min(4.5, barW / 2)} fill={primaryTint} opacity={dim * 0.94} />}
                    {clampedH2 > 0.5 && <rect x={x} y={y2} width={barW} height={clampedH2} rx={Math.min(4.5, barW / 2)} fill={secondaryTint} opacity={dim * 0.74} />}
                  </>
                )}
                {(i % labelStep === 0 || i === items.length - 1) && (
                  <text x={x + barW / 2} y={H - 6} textAnchor="middle" fontSize="10" fill="var(--text-tertiary)">
                    {it.label}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      );
    };

    const renderStackedArea = (
      labels: string[],
      series: Array<{ name: string; color: string; values: number[] }>,
      hovers: HoverPayload[],
    ) => {
      if (labels.length === 0 || series.length === 0) return renderEmpty();
      const stepX = labels.length === 1 ? 0 : plotW / (labels.length - 1);
      const xCoords = labels.map((_, i) => (labels.length === 1 ? padL + plotW / 2 : padL + i * stepX));
      const labelStep = Math.max(1, Math.ceil(labels.length / 6));

      // Normalize each column so stacked bands fill 0..100% cleanly
      const cumulativeBottom: number[][] = [];
      const cumulativeTop: number[][] = [];
      const running = new Array(labels.length).fill(0);

      for (const s of series) {
        const bot = [...running];
        const top = labels.map((_, i) => {
          const next = Math.min(100, running[i] + Math.max(0, s.values[i] ?? 0));
          running[i] = next;
          return next;
        });
        cumulativeBottom.push(bot);
        cumulativeTop.push(top);
      }

      const yForPct = (pct: number) => padT + plotH - (Math.min(100, Math.max(0, pct)) / 100) * plotH;

      return (
        <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} role="img" aria-label={card.title}>
          {[0, 0.5, 1].map((frac, idx) => {
            const y = padT + plotH * (1 - frac);
            return (
              <g key={idx}>
                <line x1={padL} y1={y} x2={padL + plotW} y2={y} stroke="var(--divider)" strokeWidth="1" strokeDasharray={idx === 0 ? undefined : '2.5 3'} />
                <text x={padL - 8} y={y + 3.5} textAnchor="end" fontSize="10" fill="var(--text-tertiary)">
                  {Math.round(frac * 100)}%
                </text>
              </g>
            );
          })}

          {series.map((s, sIdx) => {
            if (labels.length === 1) {
              const yTop = yForPct(cumulativeTop[sIdx][0]);
              const yBot = yForPct(cumulativeBottom[sIdx][0]);
              return (
                <rect
                  key={s.name}
                  x={padL + plotW / 2 - 24}
                  y={yTop}
                  width={48}
                  height={Math.max(0, yBot - yTop)}
                  fill={s.color}
                  opacity={0.78}
                />
              );
            }
            const topPts = labels.map((_, i) => ({ x: xCoords[i], y: yForPct(cumulativeTop[sIdx][i]) }));
            const botPts = labels.map((_, i) => ({ x: xCoords[i], y: yForPct(cumulativeBottom[sIdx][i]) })).reverse();
            const topCurve = smoothPath(topPts, padT, padT + plotH);
            const botLine = botPts.map((pt) => `L${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' ');
            const polyD = `${topCurve} ${botLine} Z`;
            return (
              <g key={s.name}>
                <path d={polyD} fill={s.color} opacity={0.68} />
                <path d={topCurve} fill="none" stroke={s.color} strokeWidth="1.4" opacity={0.95} />
              </g>
            );
          })}

          {hoverIdx !== null && xCoords[hoverIdx] !== undefined && (
            <g>
              <line
                x1={xCoords[hoverIdx]}
                y1={padT}
                x2={xCoords[hoverIdx]}
                y2={padT + plotH}
                stroke="var(--text)"
                strokeWidth="1"
                strokeDasharray="3 3"
                opacity={0.5}
              />
              {series.map((s, sIdx) => {
                const topVal = cumulativeTop[sIdx][hoverIdx];
                const botVal = cumulativeBottom[sIdx][hoverIdx];
                if (topVal - botVal <= 0.5) return null;
                return (
                  <circle
                    key={s.name}
                    cx={xCoords[hoverIdx]}
                    cy={yForPct(topVal)}
                    r={3.8}
                    fill={s.color}
                    stroke="var(--card)"
                    strokeWidth={1.3}
                  />
                );
              })}
            </g>
          )}

          {labels.map((lbl, i) => (
            <g key={i}>
              <rect
                x={xCoords[i] - Math.max(10, stepX / 2)}
                y={padT}
                width={Math.max(20, stepX)}
                height={plotH}
                fill="transparent"
                style={{ cursor: 'crosshair' }}
                onMouseEnter={() => {
                  setHoverIdx(i);
                  if (hovers[i]) onHoverChange(hovers[i]);
                }}
                onMouseLeave={() => {
                  setHoverIdx(null);
                  onHoverChange(null);
                }}
              />
              {(i % labelStep === 0 || i === labels.length - 1) && (
                <text x={xCoords[i]} y={H - 6} textAnchor="middle" fontSize="10" fill="var(--text-tertiary)">
                  {lbl}
                </text>
              )}
            </g>
          ))}
        </svg>
      );
    };

    const renderDistributionBars = (
      items: Array<{ label: string; subLabel?: string; valuePct: number; topText: string; tint: string; hover: HoverPayload }>,
      footerRail?: { leftLabel: string; rightLabel: string; leftPct: number; rightColor?: string },
      fixedMaxPct?: number,
    ) => {
      if (items.length === 0) return renderEmpty();
      const hasSub = items.some((it) => Boolean(it.subLabel));
      const maxVal = fixedMaxPct ?? niceAxisMax(Math.max(10, ...items.map((it) => it.valuePct)), 2);
      const localPadT = 24;
      const localPadB = hasSub ? 34 : padB;
      const localPlotH = H - localPadT - localPadB;
      const slot = plotW / items.length;
      const barW = Math.min(62, Math.max(24, slot * 0.42));
      return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} role="img" aria-label={card.title}>
            {[0, 0.5, 1].map((frac, idx) => {
              const y = localPadT + localPlotH * (1 - frac);
              return (
                <g key={idx}>
                  <line x1={padL} y1={y} x2={padL + plotW} y2={y} stroke="var(--divider)" strokeOpacity={idx === 0 ? 0.85 : 0.55} strokeWidth={idx === 0 ? '0.9' : '0.75'} strokeDasharray={idx === 0 ? undefined : '2.5 3'} />
                  <text x={padL - 8} y={y + 3.5} textAnchor="end" fontSize="10" fill="var(--text-tertiary)">
                    {Math.round(maxVal * frac)}%
                  </text>
                </g>
              );
            })}
            {items.map((it, i) => {
              const bh = it.valuePct > 0 ? Math.max(4.5, (Math.min(maxVal, it.valuePct) / maxVal) * localPlotH) : 0;
              const x = padL + slot * i + (slot - barW) / 2;
              const isHov = hoverIdx === i;
              const opacity = hoverIdx === null || isHov ? 1 : 0.34;
              const topY = fixedMaxPct !== undefined ? localPadT - 7 : localPadT + localPlotH - bh - 6;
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
                  {fixedMaxPct !== undefined && (
                    <rect x={x} y={localPadT} width={barW} height={localPlotH} rx={7} fill="var(--track)" opacity={0.48} />
                  )}
                  {bh > 0 && <rect x={x} y={localPadT + localPlotH - bh} width={barW} height={bh} rx={7} fill={it.tint} opacity={opacity} />}
                  <text x={x + barW / 2} y={topY} textAnchor="middle" fontSize="11" fontWeight="600" fill="var(--text)">
                    {it.topText}
                  </text>
                  <text x={x + barW / 2} y={hasSub ? H - 18 : H - 6} textAnchor="middle" fontSize="10.5" fontWeight="500" fill="var(--text-secondary)">
                    {it.label}
                  </text>
                  {it.subLabel && (
                    <text x={x + barW / 2} y={H - 5} textAnchor="middle" fontSize="9.5" fill="var(--text-tertiary)">
                      {it.subLabel}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>
          {footerRail && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5, padding: '0 4px' }}>
              <div className="tabular" style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--text-secondary)' }}>
                <span>{footerRail.leftLabel}</span>
                <span style={{ color: footerRail.rightColor || 'var(--icon-purple)', fontWeight: 600 }}>{footerRail.rightLabel}</span>
              </div>
              <div style={{ height: 7, borderRadius: 4, background: 'var(--icon-purple-bg)', overflow: 'hidden' }}>
                <div style={{ width: `${Math.max(0, Math.min(100, footerRail.leftPct))}%`, height: '100%', background: 'var(--icon-blue)', borderRadius: 4 }} />
              </div>
            </div>
          )}
        </div>
      );
    };


  return {
    renderLine,
    renderBars,
    renderStackedBars,
    renderStackedArea,
    renderDistributionBars,
  };
}
export type CartesianPrimitives = ReturnType<typeof createCartesianPrimitives>;
