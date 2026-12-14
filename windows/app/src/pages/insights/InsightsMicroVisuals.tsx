import type { CSSProperties } from 'react';
import {
  Activity,
  Clock,
  Cpu,
  DollarSign,
  Flame,
  Gauge,
  Layers,
  Scale,
  Sparkles,
  UserCheck,
  Zap,
} from 'lucide-react';
import type {
  DevProfileDimension,
  InsightCardGroup,
  InsightCardId,
  InsightCardPayload,
  InsightsRangeId,
} from '../../lib/types';

export const RANGE_OPTIONS: Array<{ id: InsightsRangeId; labelKey: string }> = [
  { id: '30d', labelKey: 'insights.ui.range.30d' },
  { id: '90d', labelKey: 'insights.ui.range.90d' },
  { id: '365d', labelKey: 'insights.ui.range.365d' },
  { id: 'all', labelKey: 'insights.ui.range.all' },
];

export const CARD_META: Record<
  string,
  { Icon: typeof Scale; color: string; bg: string; border: string }
> = {
  dev_profile: {
    Icon: UserCheck,
    color: 'var(--icon-emerald)',
    bg: 'var(--icon-emerald-bg)',
    border: 'var(--icon-emerald-border)',
  },
  model_mix: {
    Icon: Cpu,
    color: 'var(--icon-indigo)',
    bg: 'var(--icon-indigo-bg)',
    border: 'var(--icon-indigo-border)',
  },
  compute_value: {
    Icon: DollarSign,
    color: 'var(--icon-emerald)',
    bg: 'var(--icon-emerald-bg)',
    border: 'var(--icon-emerald-border)',
  },
  cache_hit: {
    Icon: Zap,
    color: 'var(--icon-teal)',
    bg: 'var(--icon-teal-bg)',
    border: 'var(--icon-teal-border)',
  },
  quota_value: {
    Icon: Scale,
    color: 'var(--icon-blue)',
    bg: 'var(--icon-blue-bg)',
    border: 'var(--icon-blue-border)',
  },
  coding_rhythm: {
    Icon: Clock,
    color: 'var(--icon-blue)',
    bg: 'var(--icon-blue-bg)',
    border: 'var(--icon-blue-border)',
  },
  session_depth: {
    Icon: Layers,
    color: 'var(--icon-purple)',
    bg: 'var(--icon-purple-bg)',
    border: 'var(--icon-purple-border)',
  },
  token_velocity: {
    Icon: Gauge,
    color: 'var(--icon-amber)',
    bg: 'var(--icon-amber-bg)',
    border: 'var(--icon-amber-border)',
  },
};

export const FALLBACK_CARD_GROUPS: InsightCardGroup[] = [
  {
    id: 'spotlight',
    title: '',
    cards: [
      { id: 'dev_profile', weight: 'hero' },
      { id: 'model_mix', weight: 'wide' },
    ],
  },
  {
    id: 'efficiency_value',
    title: '',
    cards: [
      { id: 'compute_value', weight: 'standard' },
      { id: 'cache_hit', weight: 'standard' },
    ],
  },
  {
    id: 'rhythm_experience',
    title: '',
    cards: [
      { id: 'coding_rhythm', weight: 'standard' },
      { id: 'session_depth', weight: 'standard' },
      { id: 'token_velocity', weight: 'standard' },
      { id: 'quota_value', weight: 'standard' },
    ],
  },
];

// Unified 5-color sequence synced with macOS (indigo, emerald, purple, blue, teal)
const MIX_PALETTE = [
  'var(--icon-indigo)',
  'var(--icon-emerald)',
  'var(--icon-purple)',
  'var(--icon-blue)',
  'var(--icon-teal)',
];

// Unified radar 5-axis color sequence synced with macOS (teal, indigo, purple, blue, emerald)
const RADAR_AXIS_COLORS = [
  'var(--icon-teal)',
  'var(--icon-indigo)',
  'var(--icon-purple)',
  'var(--icon-blue)',
  'var(--icon-emerald)',
];

export function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export function clipText(text: string, maxChars: number): string {
  const chars = Array.from(text.trim());
  if (chars.length <= maxChars) return chars.join('');
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`;
}

export function shortAccountTriggerLabel(label: string): string {
  const trimmed = label.trim();
  const at = trimmed.indexOf('@');
  const head = at > 0 ? trimmed.slice(0, at) : trimmed;
  return clipText(head, 12);
}

function smoothSvgPath(pts: Array<{ x: number; y: number }>, minY: number, maxY: number): string {
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`;
  let d = `M${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = Math.max(minY, Math.min(maxY, p1.y + (p2.y - p0.y) / 6));
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = Math.max(minY, Math.min(maxY, p2.y - (p3.y - p1.y) / 6));
    d += ` C${cp1x.toFixed(1)},${cp1y.toFixed(1)} ${cp2x.toFixed(1)},${cp2y.toFixed(1)} ${p2.x.toFixed(1)},${p2.y.toFixed(1)}`;
  }
  return d;
}

export function readSeasonalYearKey(key: string): string {
  try {
    return localStorage.getItem(key) || '';
  } catch {
    return '';
  }
}

export function writeSeasonalYearKey(key: string, year: number): void {
  try {
    localStorage.setItem(key, String(year));
  } catch {
    // Ignore storage errors
  }
}

function EmptyRule({ height = 40 }: { height?: number }) {
  return (
    <div style={{ height, display: 'flex', alignItems: 'center' }}>
      <div style={{ width: '100%', height: 1, borderTop: '1px dashed var(--divider)' }} />
    </div>
  );
}

export function MiniRadarSvg({ dims }: { dims: DevProfileDimension[] }) {
  const n = Math.min(5, dims.length);
  const size = 56;
  const cx = size / 2;
  const cy = size / 2;
  const r = 22;
  const angle = (i: number) => -Math.PI / 2 + (i * 2 * Math.PI) / Math.max(3, n);

  if (n < 3) {
    return (
      <svg viewBox={`0 0 ${size} ${size}`} width={size} height={size} aria-hidden="true" style={{ flexShrink: 0 }}>
        {[0.45, 0.9].map((f) => (
          <circle key={f} cx={cx} cy={cy} r={r * f} fill="none" stroke="var(--divider)" strokeWidth="1" strokeDasharray="2 2" />
        ))}
        <circle cx={cx} cy={cy} r={3} fill="var(--icon-emerald)" opacity={0.6} />
      </svg>
    );
  }

  const pts = dims.slice(0, n).map((d, i) => {
    const a = angle(i);
    const raw = num(d.score_pct, 0);
    const val = raw <= 0 ? 0 : Math.max(4, Math.min(100, raw));
    const dist = (val / 100) * r;
    return { x: cx + Math.cos(a) * dist, y: cy + Math.sin(a) * dist, color: RADAR_AXIS_COLORS[i % RADAR_AXIS_COLORS.length] };
  });

  return (
    <svg viewBox={`0 0 ${size} ${size}`} width={size} height={size} aria-hidden="true" style={{ flexShrink: 0 }}>
      {[0.45, 1].map((frac) => {
        const poly = Array.from({ length: n }, (_, i) => {
          const a = angle(i);
          return `${(cx + Math.cos(a) * r * frac).toFixed(1)},${(cy + Math.sin(a) * r * frac).toFixed(1)}`;
        }).join(' ');
        return (
          <polygon
            key={frac}
            points={poly}
            fill="none"
            stroke="var(--divider)"
            strokeWidth={frac === 1 ? 1 : 0.75}
          />
        );
      })}
      {Array.from({ length: n }, (_, i) => {
        const a = angle(i);
        return (
          <line
            key={i}
            x1={cx}
            y1={cy}
            x2={cx + Math.cos(a) * r}
            y2={cy + Math.sin(a) * r}
            stroke="var(--divider)"
            strokeWidth="0.7"
          />
        );
      })}
      <polygon
        points={pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')}
        fill="var(--icon-emerald)"
        fillOpacity={0.2}
        stroke="var(--icon-emerald)"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
      {pts.map((p, i) => (
        <circle key={i} cx={p.x} cy={p.y} r="2.5" fill={p.color} stroke="var(--card)" strokeWidth="0.8" />
      ))}
    </svg>
  );
}

export function BentoMicroVisual({
  card,
  color,
}: {
  card: InsightCardPayload;
  color: string;
}) {
  const data = card.data ?? {};
  const microH = 32;

  if (card.id === 'compute_value') {
    const pricingCoverage = String(data.pricing_coverage ?? '');
    if (!card.has_data || pricingCoverage === 'empty' || pricingCoverage === 'unpriced') {
      return <EmptyRule height={microH} />;
    }
    const totalUsd = num(data.total_usd);
    const totalSaved = num(data.total_cache_saved_usd);
    const totalGross = Math.max(num(data.total_gross_usd), totalUsd + totalSaved);
    if (totalGross > 0) {
      const netPct = totalSaved > 0 ? Math.max(4, Math.min(96, (totalUsd / totalGross) * 100)) : 100;
      const savedPct = Math.max(0, 100 - netPct);
      return (
        <div style={{ height: microH, display: 'flex', alignItems: 'center' }}>
          <div style={{ width: '100%', height: 10, borderRadius: 999, overflow: 'hidden', display: 'flex', gap: savedPct > 0.5 ? 2 : 0, background: 'var(--track)' }}>
            <div style={{ width: `${netPct}%`, background: 'var(--icon-blue)', borderRadius: 999 }} />
            {savedPct > 0.5 && <div style={{ width: `${savedPct}%`, background: 'var(--icon-emerald)', opacity: 0.82, borderRadius: 999 }} />}
          </div>
        </div>
      );
    }
    return <EmptyRule height={microH} />;
  }

  if (card.id === 'model_mix') {
    const models = Array.isArray(data.top_models) ? (data.top_models as Array<Record<string, unknown>>).slice(0, 5) : [];
    if (models.length === 0) return <EmptyRule height={microH} />;
    return (
      <div style={{ height: microH, display: 'flex', alignItems: 'center' }}>
        <div style={{ width: '100%', height: 10, borderRadius: 999, overflow: 'hidden', display: 'flex', gap: 2, background: 'var(--track)' }}>
          {models.map((m, i) => (
            <div key={i} style={{ width: `${Math.max(2, num(m.share_pct))}%`, background: MIX_PALETTE[i % MIX_PALETTE.length] }} />
          ))}
        </div>
      </div>
    );
  }

  if (card.id === 'cache_hit') {
    if (!card.has_data) return <EmptyRule height={microH} />;
    let cachedPct = num(data.cached_share_pct, -1);
    const writePct = Math.max(0, num(data.write_share_pct, 0));
    const uncachedPct = Math.max(0, num(data.uncached_share_pct, 0));
    if (cachedPct < 0) {
      cachedPct = num(data.overall_hit_rate_pct);
      if (cachedPct <= 0 && typeof card.headline_value === 'string') {
        const parsed = Number.parseFloat(card.headline_value.replace('%', '').trim());
        if (Number.isFinite(parsed) && parsed > 0) cachedPct = parsed;
      }
    }
    cachedPct = Math.max(0, Math.min(100, cachedPct));
    const clampedWrite = Math.max(0, Math.min(100 - cachedPct, writePct));
    const clampedUncached = Math.max(0, Math.min(100 - cachedPct - clampedWrite, uncachedPct));
    return (
      <div style={{ height: microH, display: 'flex', alignItems: 'center' }}>
        <div style={{ width: '100%', height: 10, borderRadius: 999, background: 'var(--track)', overflow: 'hidden', display: 'flex', gap: 1.5 }}>
          {cachedPct > 0.1 && <div style={{ width: `${cachedPct}%`, height: '100%', background: 'var(--icon-teal)' }} />}
          {clampedWrite > 0.1 && <div style={{ width: `${clampedWrite}%`, height: '100%', background: 'var(--icon-amber)', opacity: 0.85 }} />}
          {clampedUncached > 0.1 && <div style={{ width: `${clampedUncached}%`, height: '100%', background: 'var(--icon-slate)', opacity: 0.36 }} />}
        </div>
      </div>
    );
  }

  if (card.id === 'coding_rhythm') {
    const hourly = Array.isArray(data.hourly_requests) ? (data.hourly_requests as number[]) : [];
    if (hourly.length === 0) return <EmptyRule height={microH} />;
    const maxH = Math.max(1, ...hourly.map((v) => num(v)));
    let peakHr: number | null = typeof data.peak_hour === 'number' ? data.peak_hour : null;
    if (peakHr === null) {
      let bestIdx = -1;
      let bestVal = 0;
      hourly.forEach((v, idx) => {
        if (num(v) > bestVal) {
          bestVal = num(v);
          bestIdx = idx;
        }
      });
      if (bestIdx >= 0) peakHr = bestIdx;
    }
    return (
      <div style={{ height: microH, display: 'flex', alignItems: 'flex-end', gap: 2 }}>
        {hourly.map((val, hr) => {
          const pct = Math.max(12, (num(val) / maxH) * 100);
          const dist = peakHr !== null ? Math.min(Math.abs(hr - peakHr), 24 - Math.abs(hr - peakHr)) : 99;
          const isPeak = num(val) > 0 && dist <= 1;
          return (
            <div
              key={hr}
              style={{
                flex: 1,
                height: `${pct}%`,
                borderRadius: 99,
                background: isPeak ? 'var(--icon-blue)' : 'var(--text-tertiary)',
                opacity: num(val) > 0 ? (isPeak ? 1 : 0.34) : 0.14,
              }}
            />
          );
        })}
      </div>
    );
  }

  if (card.id === 'session_depth') {
    const dist = Array.isArray(data.distribution) ? (data.distribution as Array<Record<string, unknown>>) : [];
    if (dist.length === 0) return <EmptyRule height={microH} />;
    // Unified 4-step purple gradient synced with macOS
    const opacities = [0.28, 0.52, 0.76, 1.0];
    return (
      <div style={{ height: microH, display: 'flex', alignItems: 'center' }}>
        <div style={{ width: '100%', height: 10, borderRadius: 999, overflow: 'hidden', display: 'flex', gap: 1.5, background: 'var(--track)' }}>
          {dist.map((d, i) => (
            <div
              key={i}
              style={{
                width: `${Math.max(0, num(d.share_pct))}%`,
                background: 'var(--icon-purple)',
                opacity: opacities[i % opacities.length],
              }}
            />
          ))}
        </div>
      </div>
    );
  }

  if (card.id === 'quota_value') {
    if (data.status !== 'ready') {
      const valid = num(data.valid_cycle_count, 0);
      return (
        <div style={{ height: microH, display: 'flex', alignItems: 'center' }}>
          <div style={{ width: '100%', display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
            {[0, 1].map((idx) => (
              <div
                key={idx}
                style={{
                  height: 8,
                  borderRadius: 999,
                  background: idx < valid ? 'var(--icon-amber)' : 'var(--track)',
                }}
              />
            ))}
          </div>
        </div>
      );
    }

    const seriesList = Array.isArray(data.series) ? (data.series as Array<Record<string, unknown>>) : [];
    const primaryPts = Array.isArray(seriesList[0]?.points)
      ? (seriesList[0].points as Array<Record<string, unknown>>)
          .filter((p) => !(Boolean(p.is_partial_pricing) && num(p.priced_token_pct, 0) < 50))
          .map((p) => ({
            val: p.implied_full_usd !== null && p.implied_full_usd !== undefined ? num(p.implied_full_usd, Number.NaN) : Number.NaN,
            rough: Boolean(p.is_rough || p.is_partial_pricing),
          }))
          .filter((p) => Number.isFinite(p.val))
      : [];

    if (primaryPts.length >= 2) {
      const W = 220;
      const H = microH;
      const minVal = Math.min(...primaryPts.map((p) => p.val)) * 0.86;
      const maxVal = Math.max(minVal + 0.01, Math.max(...primaryPts.map((p) => p.val)) * 1.08);
      const span = maxVal - minVal;
      const coords = primaryPts.map((p, i) => ({
        x: 6 + ((W - 12) * i) / (primaryPts.length - 1),
        y: H - 6 - ((p.val - minVal) / span) * (H - 12),
        rough: p.rough,
      }));
      const d = smoothSvgPath(coords, 4, H - 4);
      const area = `${d} L${coords[coords.length - 1].x.toFixed(1)},${H} L${coords[0].x.toFixed(1)},${H} Z`;
      const last = coords[coords.length - 1];
      return (
        <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} aria-hidden="true">
          <path d={area} fill={color} opacity={0.13} />
          <path d={d} fill="none" stroke={color} strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
          <circle cx={last.x} cy={last.y} r="6.5" fill={color} opacity={0.18} />
          {coords.map((pt, idx) =>
            pt.rough ? (
              <circle key={idx} cx={pt.x} cy={pt.y} r="3.4" fill="var(--card-elevated)" stroke="var(--icon-amber)" strokeWidth="1.6" />
            ) : idx === coords.length - 1 ? (
              <circle key={idx} cx={pt.x} cy={pt.y} r="3.4" fill={color} />
            ) : null,
          )}
        </svg>
      );
    }
  }

  // Smooth cubic Bezier curve for token_velocity and ready quota_value fallback (filter null/zero cliffs)
  const clean = (Array.isArray(card.sparkline) ? card.sparkline : []).filter((n) => typeof n === 'number' && Number.isFinite(n) && n > 0);
  if (clean.length < 2) {
    if (card.id === 'token_velocity') {
      const models = Array.isArray(data.by_model) ? (data.by_model as Array<Record<string, unknown>>).filter((m) => num(m.avg_tps) > 0).slice(0, 2) : [];
      if (models.length > 0) {
        const maxTps = Math.max(1, ...models.map((m) => num(m.avg_tps)));
        return (
          <div style={{ height: microH, display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 5 }}>
            {models.map((m, i) => (
              <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 10.5 }}>
                <span style={{ width: 84, color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flexShrink: 0 }}>
                  {String(m.short_name || m.display_name || m.model || '')}
                </span>
                <div style={{ flex: 1, height: 6, borderRadius: 999, background: 'var(--track)', overflow: 'hidden' }}>
                  <div style={{ width: `${Math.max(8, (num(m.avg_tps) / maxTps) * 100)}%`, height: '100%', background: color, opacity: i === 0 ? 0.95 : 0.6 }} />
                </div>
                <span className="tabular" style={{ color: 'var(--text)', fontWeight: 600, flexShrink: 0 }}>{num(m.avg_tps).toFixed(0)}</span>
              </div>
            ))}
          </div>
        );
      }
    }
    return <EmptyRule height={microH} />;
  }

  const W = 220;
  const H = microH;
  const minVal = Math.min(...clean) * 0.86;
  const maxVal = Math.max(minVal + 0.01, Math.max(...clean) * 1.08);
  const span = maxVal - minVal;
  const pts = clean.map((v, i) => ({
    x: 4 + ((W - 8) * i) / (clean.length - 1),
    y: H - 5 - ((v - minVal) / span) * (H - 10),
  }));
  const d = smoothSvgPath(pts, 4, H - 4);
  const area = `${d} L${pts[pts.length - 1].x.toFixed(1)},${H} L${pts[0].x.toFixed(1)},${H} Z`;
  const last = pts[pts.length - 1];
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} aria-hidden="true">
      <path d={area} fill={color} opacity={0.14} />
      <path d={d} fill="none" stroke={color} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx={last.x} cy={last.y} r="3.4" fill={color} />
    </svg>
  );
}

export function SkeletonCard() {
  return (
    <div
      className="gb-card"
      aria-hidden="true"
      style={{
        padding: '14px 16px',
        minHeight: 148,
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        gap: 10,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ width: 76, height: 12, borderRadius: 6, background: 'var(--subcard)' }} />
        <div style={{ width: 42, height: 16, borderRadius: 99, background: 'var(--subcard)' }} />
      </div>
      <div style={{ width: 104, height: 22, borderRadius: 6, background: 'var(--subcard)' }} />
      <div style={{ width: '100%', height: 10, borderRadius: 999, background: 'var(--subcard)', opacity: 0.75 }} />
      <div style={{ width: '72%', height: 10, borderRadius: 5, background: 'var(--subcard)', opacity: 0.8 }} />
    </div>
  );
}
