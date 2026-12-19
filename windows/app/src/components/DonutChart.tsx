import { formatCompactUsd, formatUsd } from '../lib/format';

export interface DonutSlice {
  label: string;
  usd: number;
  color: string;
}

export const DONUT_PALETTE_LIGHT = [
  '#2563eb',
  '#0d9488',
  '#7c3aed',
  '#d97706',
  '#4f46e5',
  '#db2777',
];

export const DONUT_PALETTE_DARK = [
  '#60a5fa',
  '#2dd4bf',
  '#a78bfa',
  '#fbbf24',
  '#818cf8',
  '#f472b6',
];

export function getDonutPalette(isDark: boolean): string[] {
  return isDark ? DONUT_PALETTE_DARK : DONUT_PALETTE_LIGHT;
}

/**
 * Largest-remainder rounding for integer donut percentages so displayed shares sum cleanly to 100%
 * instead of 101% / 99%. Tiny non-zero slices (< 0.5%) stay at 0 so callers render "<1%".
 */
export function allocateRoundedPercentages(values: number[], total: number): number[] {
  if (values.length === 0 || !Number.isFinite(total) || total <= 0) {
    return values.map(() => 0);
  }
  const raw = values.map((v) => Math.max(0, (v / total) * 100));
  const rawSum = raw.reduce((a, b) => a + b, 0);
  const targetTotal = Math.min(100, Math.round(rawSum));
  const floors = raw.map((val) => (val > 0 && val < 0.5 ? 0 : Math.floor(val)));
  let remainder = targetTotal - floors.reduce((a, b) => a + b, 0);

  if (remainder > 0) {
    const ranked = raw
      .map((_, i) => i)
      .filter((i) => raw[i] >= 0.5)
      .sort((a, b) => {
        const diff = (raw[b] - Math.floor(raw[b])) - (raw[a] - Math.floor(raw[a]));
        return Math.abs(diff) > 1e-9 ? diff : values[b] - values[a];
      });
    for (let i = 0; i < ranked.length && remainder > 0; i += 1) {
      floors[ranked[i]] += 1;
      remainder -= 1;
    }
  } else if (remainder < 0) {
    const ranked = raw
      .map((_, i) => i)
      .filter((i) => floors[i] > 1)
      .sort((a, b) => {
        const diff = (raw[a] - Math.floor(raw[a])) - (raw[b] - Math.floor(raw[b]));
        return Math.abs(diff) > 1e-9 ? diff : values[a] - values[b];
      });
    for (let i = 0; i < ranked.length && remainder < 0; i += 1) {
      floors[ranked[i]] -= 1;
      remainder += 1;
    }
  }
  return floors;
}

export function DonutChart({
  slices,
  totalUsd,
  centerCaption,
  size = 114,
}: {
  slices: DonutSlice[];
  totalUsd: number;
  centerCaption: string;
  size?: number;
}) {
  const stroke = 11;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const sum = slices.reduce((acc, s) => acc + Math.max(0, s.usd), 0);
  const effectiveTotal = Math.max(totalUsd, sum, 1e-9);

  let accLen = 0;
  const gap = slices.length > 1 ? 2.5 : 0;

  return (
    <div style={{ position: 'relative', width: size, height: size, flexShrink: 0 }} title={formatUsd(totalUsd)}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke="var(--track)"
          strokeWidth={stroke}
        />
        {slices.map((s, idx) => {
          const frac = Math.max(0, s.usd) / effectiveTotal;
          const rawLen = frac * c;
          const dashLen = Math.max(0, rawLen - gap);
          const dashOffset = -accLen;
          accLen += rawLen;
          if (dashLen <= 0.2) return null;
          return (
            <circle
              key={`${s.label}-${idx}`}
              cx={size / 2}
              cy={size / 2}
              r={r}
              fill="none"
              stroke={s.color}
              strokeWidth={stroke}
              strokeDasharray={`${dashLen} ${c - dashLen}`}
              strokeDashoffset={dashOffset}
              transform={`rotate(-90 ${size / 2} ${size / 2})`}
              style={{ transition: 'stroke-dasharray 260ms ease' }}
            />
          );
        })}
      </svg>
      <div
        style={{
          position: 'absolute',
          inset: 0,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          textAlign: 'center',
          pointerEvents: 'none',
          padding: 14,
        }}
      >
        <div
          className="tabular"
          style={{
            fontSize: 15,
            fontWeight: 700,
            color: 'var(--text)',
            lineHeight: 1.15,
          }}
        >
          {formatCompactUsd(totalUsd)}
        </div>
        <div
          style={{
            fontSize: 10,
            color: 'var(--text-secondary)',
            marginTop: 2,
          }}
        >
          {centerCaption}
        </div>
      </div>
    </div>
  );
}
