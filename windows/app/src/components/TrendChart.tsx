import { useState } from 'react';
import { formatCompactTokens, formatInteger, formatUsd } from '../lib/format';
import type { ResolvedLocale } from '../lib/i18n';
import type { TrendBarPoint } from '../lib/types';

export type { TrendBarPoint };

export function TrendChart({
  points,
  metric = 'tokens',
  locale,
  height = 128,
  onHover,
}: {
  points: TrendBarPoint[];
  metric?: 'tokens' | 'requests' | 'cost';
  locale: ResolvedLocale;
  height?: number;
  onHover?: (point: TrendBarPoint | null) => void;
}) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  const maxVal = points.reduce((acc, p) => (p.value > acc ? p.value : acc), 0);
  if (points.length === 0 || maxVal <= 0) {
    const emptyText =
      points.length === 0
        ? locale === 'en'
          ? 'No session records in this period'
          : '暂无该时段会话记录'
        : locale === 'en'
        ? 'No usage in this period'
        : '当前时段暂无消耗分布';
    return (
      <div
        style={{
          width: '100%',
          height: height + 18,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: 'var(--text-secondary)',
          fontSize: 12,
        }}
      >
        {emptyText}
      </div>
    );
  }
  const safeMax = maxVal;

  const formatAxis = (v: number) => {
    if (v <= 0) return '0';
    if (metric === 'cost') return formatUsd(v);
    if (metric === 'requests') return formatInteger(v, locale);
    return formatCompactTokens(v, locale);
  };

  const count = points.length;
  const xTickIndices = new Set<number>();
  if (count > 0) {
    const maxTicks = Math.min(6, count);
    if (maxTicks === 1) {
      xTickIndices.add(0);
    } else {
      for (let tIdx = 0; tIdx < maxTicks; tIdx += 1) {
        const mapped = Math.round((tIdx * (count - 1)) / (maxTicks - 1));
        xTickIndices.add(mapped);
      }
    }
  }

  const barGap = count > 40 ? 1 : count > 20 ? 2 : 5;
  const hoveredPt = hoveredIdx !== null && hoveredIdx >= 0 && hoveredIdx < points.length ? points[hoveredIdx] : null;
  const hoveredCapsuleText = (() => {
    if (!hoveredPt) return '';
    const prefix = (hoveredPt.tooltipLabel || hoveredPt.label || '').trim();
    if (hoveredPt.isFuture) {
      const futureWord = locale === 'en' ? 'Not yet reached' : '尚未到达';
      return prefix ? `${prefix} · ${futureWord}` : futureWord;
    }
    const valStr =
      metric === 'cost'
        ? formatUsd(hoveredPt.value)
        : metric === 'requests'
        ? `${formatInteger(hoveredPt.value, locale)} ${locale === 'en' ? 'req' : '次'}`
        : `${formatCompactTokens(hoveredPt.value, locale, true)} Token`;
    return prefix ? `${prefix} · ${valStr}` : valStr;
  })();
  const hoveredPctX = hoveredIdx !== null && count > 0 ? ((hoveredIdx + 0.5) / count) * 100 : 50;
  const capsuleAlignStyle =
    hoveredPctX < 24
      ? { left: 4, transform: 'none' }
      : hoveredPctX > 76
      ? { right: 4, transform: 'none' }
      : { left: `${hoveredPctX}%`, transform: 'translateX(-50%)' };

  return (
    <div style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: 4, overflow: 'hidden' }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'stretch',
          gap: 8,
          height,
          position: 'relative',
          minWidth: 0,
        }}
      >
        {/* Y-Axis labels */}
        <div
          className="tabular"
          style={{
            width: 40,
            flexShrink: 0,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            alignItems: 'flex-end',
            fontSize: 10,
            color: 'var(--text-secondary)',
            paddingTop: 2,
            paddingBottom: 2,
          }}
        >
          <span>{maxVal > 0 ? formatAxis(maxVal) : ''}</span>
          {height >= 110 && maxVal > 0 ? <span>{formatAxis(maxVal / 2)}</span> : <span />}
          <span>0</span>
        </div>

        {/* Plot area */}
        <div
          style={{
            flex: 1,
            minWidth: 0,
            position: 'relative',
            display: 'flex',
            alignItems: 'flex-end',
            gap: barGap,
            paddingTop: 4,
            borderBottom: '1px solid var(--divider)',
            overflow: 'hidden',
          }}
          onMouseLeave={() => {
            setHoveredIdx(null);
            onHover?.(null);
          }}
        >
          {/* Dashed top & middle guide lines */}
          <div
            style={{
              position: 'absolute',
              top: 4,
              left: 0,
              right: 0,
              borderTop: '1px dashed var(--divider)',
              opacity: 0.72,
              pointerEvents: 'none',
            }}
          />
          {height >= 110 && (
            <div
              style={{
                position: 'absolute',
                top: '50%',
                left: 0,
                right: 0,
                borderTop: '1px dashed var(--divider)',
                opacity: 0.45,
                pointerEvents: 'none',
              }}
            />
          )}

          {hoveredPt && hoveredCapsuleText && (
            <div
              className="tabular"
              style={{
                position: 'absolute',
                top: 4,
                ...capsuleAlignStyle,
                padding: '2px 8px',
                borderRadius: 999,
                fontSize: 10.5,
                fontWeight: 600,
                lineHeight: '15px',
                whiteSpace: 'nowrap',
                color: '#ffffff',
                background: 'rgba(28, 30, 36, 0.92)',
                border: '0.5px solid rgba(255, 255, 255, 0.16)',
                boxShadow: '0 2px 8px rgba(0, 0, 0, 0.2)',
                pointerEvents: 'none',
                zIndex: 4,
              }}
            >
              {hoveredCapsuleText}
            </div>
          )}

          {points.map((pt, idx) => {
            const pct = maxVal > 0 && pt.value > 0 ? Math.max(5, Math.min(100, (pt.value / safeMax) * 100)) : 0;
            const isHovered = hoveredIdx === idx;
            return (
              <div
                key={`${pt.label}-${idx}`}
                style={{
                  flex: 1,
                  minWidth: 0,
                  height: '100%',
                  display: 'flex',
                  alignItems: 'flex-end',
                  justifyContent: 'center',
                  cursor: 'pointer',
                  position: 'relative',
                }}
                onMouseEnter={() => {
                  setHoveredIdx(idx);
                  onHover?.(pt);
                }}
              >
                {pct > 0 ? (
                  <div
                    className="gb-quota-fill"
                    style={{
                      width: '100%',
                      maxWidth: 16,
                      height: `${pct}%`,
                      borderRadius: '4px 4px 1.5px 1.5px',
                      background: isHovered
                        ? 'var(--blue-bright)'
                        : 'linear-gradient(180deg, var(--bar-grad-top) 0%, var(--bar-grad-bottom) 100%)',
                      opacity: hoveredIdx !== null && !isHovered ? 0.62 : 1,
                      transition: 'height 220ms cubic-bezier(0.22, 1, 0.36, 1), opacity 120ms ease, background 120ms ease',
                    }}
                  />
                ) : (
                  <div
                    style={{
                      width: '100%',
                      maxWidth: 16,
                      height: 3,
                      borderRadius: 2,
                      background: isHovered ? 'var(--blue-border)' : 'var(--track)',
                      opacity: pt.isFuture ? 0.35 : 0.7,
                    }}
                  />
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* X-axis tick row */}
      <div
        className="tabular"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          paddingLeft: 48,
          gap: 4,
          fontSize: 10,
          color: 'var(--text-secondary)',
          overflow: 'hidden',
        }}
      >
        {Array.from(xTickIndices)
          .sort((a, b) => a - b)
          .map((idx, pos, arr) => (
            <span
              key={`x-${idx}`}
              style={{
                maxWidth: 64,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                textAlign: pos === 0 ? 'left' : pos === arr.length - 1 ? 'right' : 'center',
              }}
            >
              {points[idx]?.label ?? ''}
            </span>
          ))}
      </div>
    </div>
  );
}
