import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  Activity,
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  CircleUserRound,
  Clock,
  Cpu,
  DollarSign,
  Gauge,
  Layers,
  RotateCw,
  Scale,
  Sparkles,
  UserCheck,
  X,
  Zap,
} from 'lucide-react';
import { useAccountsState, useAppShell, useLiveStatus } from '../context/AppContext';
import { formatAccountOptionLabel } from '../lib/format';
import {
  displaySshHostLabel,
  normalizeSshEnvironment,
  sshStateI18nKey,
  sshStateSortOrder,
} from '../lib/ssh';
import { backendRequest, isTauriRuntime, openAnnualReportWindow } from '../lib/tauri';
import type {
  AvailableAccountUsageOption,
  DevProfileDimension,
  DevProfileModifier,
  InsightCardGroup,
  InsightCardPayload,
  InsightsRangeId,
  InsightsReportPayload,
  InsightsSummaryReply,
} from '../lib/types';
import { AnnualReportModal } from '../sheets/AnnualReportModal';
import { InsightDetailModal } from '../sheets/InsightDetailModal';

/** 开启全部年度总结用户入口（洞察页顶栏按钮、季节性邀请横幅与独立年度剧场窗口）。 */
export const ANNUAL_REPORT_ENTRY_ENABLED = true;

const SEASONAL_SEEN_KEY = 'gravitybox.annualReportSeenYear';
const SEASONAL_DISMISSED_KEY = 'gravitybox.annualReportDismissedYear';
const SESSION_FRESH_TTL_MS = 30_000;

export interface InsightsPageProps {
  range?: InsightsRangeId;
  accountId?: string;
  environmentId?: string;
  cachedSession?: {
    key: string;
    report: InsightsReportPayload;
    fetchedAt: number;
  } | null;
  onRangeChange?: (range: InsightsRangeId) => void;
  onAccountChange?: (accountId: string) => void;
  onEnvironmentChange?: (environmentId: string) => void;
  onCacheReport?: (entry: { key: string; report: InsightsReportPayload; fetchedAt: number }) => void;
}

const RANGE_OPTIONS: Array<{ id: InsightsRangeId; labelKey: string }> = [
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

const FALLBACK_CARD_GROUPS: InsightCardGroup[] = [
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

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function clipText(text: string, maxChars: number): string {
  const chars = Array.from(text.trim());
  if (chars.length <= maxChars) return chars.join('');
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`;
}

function shortAccountTriggerLabel(label: string): string {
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

function readSeasonalYearKey(key: string): string {
  try {
    return localStorage.getItem(key) || '';
  } catch {
    return '';
  }
}

function writeSeasonalYearKey(key: string, year: number): void {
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

function MiniRadarSvg({ dims }: { dims: DevProfileDimension[] }) {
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

function BentoMicroVisual({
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

function SkeletonCard() {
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

export function InsightsPage({
  range: controlledRange,
  accountId: controlledAccountId,
  environmentId: controlledEnvId,
  cachedSession,
  onRangeChange,
  onAccountChange,
  onEnvironmentChange,
  onCacheReport,
}: InsightsPageProps = {}) {
  const { t, locale, config, isDark, maskText } = useAppShell();
  const { accountsPayload } = useAccountsState();
  const { reachable, sshEnvironments } = useLiveStatus();
  const privacyMaskAccounts = Boolean(config.privacyMaskAccounts);

  const [localRange, setLocalRange] = useState<InsightsRangeId>(controlledRange ?? '90d');
  const [localAccountId, setLocalAccountId] = useState<string>(controlledAccountId ?? 'all');
  const [localEnvId, setLocalEnvId] = useState<string>(controlledEnvId ?? 'all');

  const range = controlledRange ?? localRange;
  const accountId = controlledAccountId ?? localAccountId;
  const rawEnvironmentId = controlledEnvId ?? localEnvId;
  const environmentId = rawEnvironmentId === 'ssh' ? 'all' : rawEnvironmentId;

  const setRange = useCallback(
    (next: InsightsRangeId) => {
      setLocalRange(next);
      onRangeChange?.(next);
    },
    [onRangeChange],
  );
  const setAccountId = useCallback(
    (next: string) => {
      setLocalAccountId(next);
      onAccountChange?.(next);
    },
    [onAccountChange],
  );
  const setEnvironmentId = useCallback(
    (next: string) => {
      setLocalEnvId(next);
      onEnvironmentChange?.(next);
    },
    [onEnvironmentChange],
  );

  const queryKey = `${range}|${accountId}|${environmentId}|${locale}`;
  const initialCommitted =
    cachedSession && cachedSession.key === queryKey
      ? {
          report: cachedSession.report,
          scope: { range, accountId, environmentId, locale },
        }
      : null;

  const [loading, setLoading] = useState<boolean>(!initialCommitted);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [committedReport, setCommittedReport] = useState<{
    report: InsightsReportPayload;
    scope: { range: InsightsRangeId; accountId: string; environmentId: string; locale: string };
  } | null>(initialCommitted);
  const report = committedReport?.report ?? null;
  const [selectedCardId, setSelectedCardId] = useState<string | null>(null);
  const [annualOpen, setAnnualOpen] = useState<boolean>(false);
  const [annualInitialYear, setAnnualInitialYear] = useState<number | undefined>(undefined);
  const [scopeMenuOpen, setScopeMenuOpen] = useState<boolean>(false);
  const [isHeaderScrolled, setIsHeaderScrolled] = useState<boolean>(false);
  const [seenSeasonalYear, setSeenSeasonalYear] = useState<string>(() => readSeasonalYearKey(SEASONAL_SEEN_KEY));
  const [dismissedSeasonalYear, setDismissedSeasonalYear] = useState<string>(() => readSeasonalYearKey(SEASONAL_DISMISSED_KEY));

  const fetchSeqRef = useRef(0);
  const stickyHeaderRef = useRef<HTMLDivElement | null>(null);
  const scopeMenuRef = useRef<HTMLDivElement | null>(null);
  const cachedSessionRef = useRef(cachedSession);
  cachedSessionRef.current = cachedSession;

  // Sticky frosted header scroll listener (identical to UsagePage)
  useEffect(() => {
    const scroller = stickyHeaderRef.current?.closest('.gb-page-scroll') as HTMLElement | null;
    if (!scroller) return;
    const onScroll = () => setIsHeaderScrolled(scroller.scrollTop > 2);
    onScroll();
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => scroller.removeEventListener('scroll', onScroll);
  }, []);

  // Outside click / Escape closes scope menu
  useEffect(() => {
    if (!scopeMenuOpen) return;
    const onPointerDown = (ev: MouseEvent) => {
      if (scopeMenuRef.current && !scopeMenuRef.current.contains(ev.target as Node)) {
        setScopeMenuOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        setScopeMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [scopeMenuOpen]);

  const fetchInsights = useCallback(
    async (force = false) => {
      if (!reachable) {
        setLoading(false);
        return;
      }
      const seq = ++fetchSeqRef.current;
      setLoading(true);
      setFetchError(null);
      try {
        const reply = await backendRequest<InsightsSummaryReply>({
          command: 'insights_summary',
          range,
          accountId,
          environmentId,
          force,
        });
        if (seq !== fetchSeqRef.current) return;
        if (reply?.ok && reply.report) {
          setCommittedReport({
            report: reply.report,
            scope: { range, accountId, environmentId, locale },
          });
          onCacheReport?.({ key: queryKey, report: reply.report, fetchedAt: Date.now() });
        } else if (reply?.error) {
          setFetchError(reply.error);
        }
      } catch (err) {
        if (seq !== fetchSeqRef.current) return;
        setFetchError(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === fetchSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [reachable, range, accountId, environmentId, locale, queryKey, onCacheReport],
  );

  useEffect(() => {
    if (!reachable) return;
    const cached = cachedSessionRef.current;
    if (cached && cached.key === queryKey && Date.now() - cached.fetchedAt < SESSION_FRESH_TTL_MS) {
      setCommittedReport({
        report: cached.report,
        scope: { range, accountId, environmentId, locale },
      });
      setLoading(false);
      return;
    }
    void fetchInsights(false);
  }, [reachable, range, accountId, environmentId, locale, queryKey, fetchInsights]);

  // Align account options with UsagePage (exclude 'unattributed', keep consistent label formatting)
  const mergedAccountOptions = useMemo(() => {
    const byId = new Map<string, AvailableAccountUsageOption>();
    const fromReport = Array.isArray(report?.available_accounts) ? report.available_accounts : [];
    for (const opt of fromReport) {
      const id = String(opt.id ?? '').trim();
      if (!id || id === 'all' || id === 'unattributed' || byId.has(id)) continue;
      byId.set(id, {
        id,
        email: opt.email ?? '',
        name: opt.name ?? '',
        label: opt.label || opt.email || id,
      });
    }
    if (byId.size === 0) {
      const saved = Array.isArray(accountsPayload?.accounts) ? accountsPayload.accounts : [];
      for (const acc of saved) {
        const id = String(acc.id ?? '').trim();
        if (!id || id === 'all' || id === 'unattributed' || byId.has(id)) continue;
        byId.set(id, {
          id,
          email: String(acc.email ?? ''),
          name: acc.name ?? '',
          label: String(acc.email || acc.name || id),
        });
      }
    }
    return Array.from(byId.values()).map((opt) => ({
      id: opt.id,
      label: formatAccountOptionLabel(opt, privacyMaskAccounts),
      rawLabel: formatAccountOptionLabel(opt, false),
    }));
  }, [accountsPayload, report?.available_accounts, privacyMaskAccounts]);

  // Merge live sshEnvironments and report.available_environments using UsagePage's canonical SSH normalizer
  const normalizedSshHosts = useMemo(() => {
    const fallback = t('ssh.remote_fallback');
    const seen = new Map<string, ReturnType<typeof normalizeSshEnvironment>>();
    for (const env of Array.isArray(sshEnvironments) ? sshEnvironments : []) {
      const norm = normalizeSshEnvironment(env, fallback, { masked: privacyMaskAccounts, locale });
      if (norm.id && norm.id !== 'local' && norm.id !== 'all') seen.set(norm.id, norm);
    }
    for (const env of Array.isArray(report?.available_environments) ? report.available_environments : []) {
      const norm = normalizeSshEnvironment(env, fallback, { masked: privacyMaskAccounts, locale });
      if (norm.id && norm.id !== 'local' && norm.id !== 'all' && !seen.has(norm.id)) {
        seen.set(norm.id, norm);
      }
    }
    return Array.from(seen.values()).sort(
      (a, b) => sshStateSortOrder(b.state) - sshStateSortOrder(a.state) || a.hostLabel.localeCompare(b.hostLabel),
    );
  }, [locale, privacyMaskAccounts, sshEnvironments, report?.available_environments, t]);

  const envShareTextById = useMemo(() => {
    const map = new Map<string, string>();
    const rawEnvs = Array.isArray(report?.available_environments) ? report.available_environments : [];
    const tokenById = new Map<string, number>();
    for (const item of rawEnvs) {
      const rec = item as unknown as Record<string, unknown>;
      const id = String(rec?.id ?? rec?.environmentId ?? '').trim();
      if (!id || id === 'all' || tokenById.has(id)) continue;
      const tok = Number(rec?.totalTokens ?? rec?.total_tokens ?? 0) || 0;
      if (tok > 0) tokenById.set(id, tok);
    }
    let sumTok = 0;
    for (const v of tokenById.values()) sumTok += v;
    if (sumTok > 0) {
      for (const [id, tok] of tokenById.entries()) {
        const pct = Math.round((tok / sumTok) * 100);
        map.set(id, pct === 0 ? '<1%' : `${pct}%`);
      }
    }
    const breakdown = report?.environment_breakdown;
    const localSharePct = Number(breakdown?.local_share_pct ?? 0) || 0;
    const sshSharePct = Number(breakdown?.ssh_share_pct ?? 0) || 0;
    const hasSshBreakdown = Boolean(breakdown?.has_ssh_data) || (Number(breakdown?.ssh_tokens ?? 0) || 0) > 0;
    if (!map.has('local') && (localSharePct > 0 || hasSshBreakdown)) {
      map.set('local', `${Math.round(localSharePct)}%`);
    }
    if (normalizedSshHosts.length === 1 && sshSharePct > 0) {
      const onlyHost = normalizedSshHosts[0]!;
      if (!map.has(onlyHost.id)) {
        const pct = Math.round(sshSharePct);
        map.set(onlyHost.id, pct === 0 ? '<1%' : `${pct}%`);
      }
    }
    return map;
  }, [report?.available_environments, report?.environment_breakdown, normalizedSshHosts]);

  const hasSsh =
    Boolean(report?.filters?.has_ssh_data) ||
    Boolean(report?.environment_breakdown?.has_ssh_data) ||
    normalizedSshHosts.length > 0 ||
    (environmentId !== 'all' && environmentId !== 'local');

  const showAccountSection = mergedAccountOptions.length > 1 || accountId !== 'all';
  const showScopePill = showAccountSection || hasSsh || environmentId !== 'all';

  const scopeSummary = useMemo(() => {
    const accObj = accountId === 'all' ? null : mergedAccountOptions.find((a) => a.id === accountId) ?? null;
    const accLabel = accObj ? shortAccountTriggerLabel(accObj.label) : null;
    const envObj =
      environmentId === 'all' || environmentId === 'local'
        ? null
        : normalizedSshHosts.find((h) => h.id === environmentId) ?? null;
    const envLabel =
      environmentId === 'local'
        ? t('ssh.scope.local')
        : envObj
        ? clipText(envObj.hostLabel, 12)
        : null;

    if (accLabel && envLabel) {
      return { label: `${envLabel} · ${accLabel}`, active: true };
    }
    if (envLabel) {
      return { label: envLabel, active: true };
    }
    if (accLabel) {
      return { label: accLabel, active: true };
    }
    return {
      label: hasSsh ? t('ssh.scope.all') : t('usage.scope.all_accounts_short'),
      active: false,
    };
  }, [accountId, environmentId, mergedAccountOptions, normalizedSshHosts, hasSsh, t]);

  const buildScopeLabel = useCallback(
    (targetRange: InsightsRangeId, targetAccountId: string, targetEnvId: string) => {
      const parts: string[] = [t(`insights.ui.range.${targetRange}`)];
      if (targetAccountId !== 'all') {
        const acc = mergedAccountOptions.find((a) => a.id === targetAccountId);
        parts.push(acc ? shortAccountTriggerLabel(acc.label) : targetAccountId);
      } else {
        parts.push(t('usage.account.all'));
      }
      if (targetEnvId !== 'all' && targetEnvId !== 'ssh') {
        if (targetEnvId === 'local') parts.push(t('ssh.scope.local'));
        else {
          const host = normalizedSshHosts.find((h) => h.id === targetEnvId);
          parts.push(
            host
              ? host.hostLabel
              : displaySshHostLabel(
                  targetEnvId,
                  targetEnvId,
                  privacyMaskAccounts,
                  locale,
                  t('ssh.remote_fallback'),
                ),
          );
        }
      }
      return parts.join(' · ');
    },
    [mergedAccountOptions, normalizedSshHosts, t],
  );

  const detailScopeLabel = useMemo(
    () => buildScopeLabel(range, accountId, environmentId),
    [buildScopeLabel, range, accountId, environmentId],
  );

  const committedScopeLabel = useMemo(
    () =>
      committedReport
        ? buildScopeLabel(
            committedReport.scope.range,
            committedReport.scope.accountId,
            committedReport.scope.environmentId,
          )
        : detailScopeLabel,
    [committedReport, buildScopeLabel, detailScopeLabel],
  );

  const cardGroups = useMemo<InsightCardGroup[]>(() => {
    const groups = report?.card_groups;
    if (Array.isArray(groups) && groups.length > 0) return groups;
    return FALLBACK_CARD_GROUPS;
  }, [report?.card_groups]);

  const selectedCard = useMemo<InsightCardPayload | null>(() => {
    if (!selectedCardId || !committedReport?.report?.cards) return null;
    return committedReport.report.cards[selectedCardId] ?? null;
  }, [selectedCardId, committedReport]);

  const scopeMatchesCurrent =
    committedReport?.scope.accountId === accountId && committedReport?.scope.environmentId === environmentId;

  const availableYears = useMemo(
    () =>
      scopeMatchesCurrent &&
      Array.isArray(report?.meta?.available_years) &&
      report.meta.available_years.length > 0
        ? report.meta.available_years
        : [new Date().getFullYear()],
    [scopeMatchesCurrent, report?.meta?.available_years],
  );

  // Seasonal window: Dec 1 – Jan 20
  const nowDate = new Date();
  const curMonth = nowDate.getMonth() + 1;
  const curDay = nowDate.getDate();
  const isSeasonal = curMonth === 12 || (curMonth === 1 && curDay <= 20);
  const seasonalYear = curMonth === 1 && curDay <= 20 ? nowDate.getFullYear() - 1 : nowDate.getFullYear();
  const seasonalUnseen = isSeasonal && seenSeasonalYear !== String(seasonalYear);
  const seasonalCardVisible = isSeasonal && dismissedSeasonalYear !== String(seasonalYear);
  const hasLedgerData = (report?.meta?.total_requests ?? 0) > 0;
  const showYearEndCard =
    ANNUAL_REPORT_ENTRY_ENABLED &&
    seasonalCardVisible &&
    (hasLedgerData || availableYears.includes(seasonalYear));

  const annualBtnLabel = isSeasonal
    ? t('insights.ui.annual_entry_year', { year: String(seasonalYear) })
    : t('insights.ui.annual_entry');

  const markSeasonalSeen = useCallback(() => {
    if (isSeasonal) {
      writeSeasonalYearKey(SEASONAL_SEEN_KEY, seasonalYear);
      setSeenSeasonalYear(String(seasonalYear));
    }
  }, [isSeasonal, seasonalYear]);

  const dismissYearEndCard = useCallback(() => {
    if (isSeasonal) {
      writeSeasonalYearKey(SEASONAL_DISMISSED_KEY, seasonalYear);
      setDismissedSeasonalYear(String(seasonalYear));
    }
  }, [isSeasonal, seasonalYear]);

  const openAnnualReport = useCallback(
    (explicitYear?: number) => {
      if (!ANNUAL_REPORT_ENTRY_ENABLED) return;
      markSeasonalSeen();
      const targetYear =
        explicitYear ?? (isSeasonal ? seasonalYear : (availableYears[0] ?? new Date().getFullYear()));
      if (isTauriRuntime()) {
        // T3-04: Pass an unmasked, range-free scope label to the standalone #annual window so toggling
        // Ctrl+Shift+M inside #annual can cleanly mask and unmask account & SSH host segments.
        const rawScopeParts: string[] = [];
        if (accountId !== 'all') {
          const acc = mergedAccountOptions.find((a) => a.id === accountId);
          rawScopeParts.push(acc ? shortAccountTriggerLabel(acc.rawLabel) : accountId);
        }
        if (environmentId !== 'all' && environmentId !== 'ssh') {
          if (environmentId === 'local') {
            rawScopeParts.push(t('ssh.scope.local'));
          } else {
            const fallback = t('ssh.remote_fallback');
            const rawEnv =
              (Array.isArray(sshEnvironments) ? sshEnvironments : []).find((env) => {
                const norm = normalizeSshEnvironment(env, fallback, { masked: false, locale });
                return norm.id === environmentId;
              }) ??
              (Array.isArray(report?.available_environments) ? report.available_environments : []).find((env) => {
                const norm = normalizeSshEnvironment(env, fallback, { masked: false, locale });
                return norm.id === environmentId;
              });
            const rawHostLabel = rawEnv
              ? normalizeSshEnvironment(rawEnv, fallback, { masked: false, locale }).hostLabel
              : displaySshHostLabel(environmentId, environmentId, false, locale, fallback);
            rawScopeParts.push(rawHostLabel);
          }
        }
        const scopeLabel = rawScopeParts.length > 0 ? rawScopeParts.join(' · ') : undefined;
        void openAnnualReportWindow({
          year: targetYear,
          availableYears,
          accountId,
          environmentId,
          scopeLabel,
          isDark,
        })
          .then((opened) => {
            if (!opened) {
              setAnnualInitialYear(targetYear);
              setAnnualOpen(true);
            }
          })
          .catch(() => {
            setAnnualInitialYear(targetYear);
            setAnnualOpen(true);
          });
        return;
      }
      setAnnualInitialYear(targetYear);
      setAnnualOpen(true);
    },
    [
      markSeasonalSeen,
      isSeasonal,
      seasonalYear,
      availableYears,
      accountId,
      environmentId,
      mergedAccountOptions,
      sshEnvironments,
      report?.available_environments,
      locale,
      t,
      isDark,
    ],
  );

  const renderCard = (card: InsightCardPayload, weight: 'hero' | 'wide' | 'standard') => {
    const meta = CARD_META[card.id] ?? {
      Icon: Activity,
      color: 'var(--icon-blue)',
      bg: 'var(--icon-blue-bg)',
      border: 'var(--icon-blue-border)',
    };
    const isQuotaCollecting = card.id === 'quota_value' && card.data?.status === 'collecting';
    const isProfileCalibrating = card.id === 'dev_profile' && card.data?.status === 'calibrating';
    const useWarningBadge = isQuotaCollecting || isProfileCalibrating;
    const useSemanticUnitColor = card.id === 'compute_value' || card.id === 'cache_hit';
    const rawBadge = isQuotaCollecting
      ? t('insights.ui.status.collecting')
      : isProfileCalibrating
      ? t('insights.ui.status.calibrating')
      : (card.badge || '');
    const envShare = (card.data?.environment_share as Record<string, unknown> | undefined) ?? {};
    const hideZeroSshBadge =
      card.id === 'session_depth' &&
      (!Boolean(envShare.has_ssh) || num(envShare.ssh_share_pct, 0) <= 0.05) &&
      rawBadge.toUpperCase().includes('SSH');
    const baseBadgeText = hideZeroSshBadge ? '' : rawBadge;
    const scopeAllEnvBadge =
      card.id === 'quota_value' && Boolean(card.data?.scope_ignores_env_filter)
        ? t('insights.quota_value.scope_all_env_badge')
        : '';
    const badgeText = [baseBadgeText, scopeAllEnvBadge].filter(Boolean).join(' · ');
    const badgeStyle = useWarningBadge
      ? {
          background: 'var(--warning-soft)',
          color: 'var(--warning)',
          border: '0.5px solid var(--warning-border)',
        }
      : {
          background: meta.bg,
          color: meta.color,
          border: `0.5px solid ${meta.border}`,
        };
    const tileStyle = { '--insight-accent-border': meta.border } as CSSProperties;

    if (card.id === 'dev_profile' && weight === 'hero') {
      const dims = Array.isArray(card.data?.dimensions) ? (card.data.dimensions as DevProfileDimension[]) : [];
      const modifiers = Array.isArray(card.data?.modifiers) ? (card.data.modifiers as DevProfileModifier[]) : [];
      const traits = Array.isArray(card.data?.traits) ? (card.data.traits as string[]) : [];
      const chips = modifiers.length > 0 ? modifiers.slice(0, 2).map((m) => m.label) : traits.slice(0, 2);

      return (
        <button
          key={card.id}
          type="button"
          data-testid={`insight-card-${card.id}`}
          className="gb-card gb-insight-tile gb-focusable"
          onClick={() => setSelectedCardId(card.id)}
          style={{
            ...tileStyle,
            padding: '14px 16px',
            textAlign: 'left',
            cursor: 'pointer',
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            gap: 10,
            minWidth: 0,
            minHeight: 148,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {card.title}
            </span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
              {badgeText && (
                <span
                  className="gb-pill tabular"
                  style={{
                    ...badgeStyle,
                    fontWeight: 500,
                    maxWidth: 136,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  {badgeText}
                </span>
              )}
              <ChevronRight size={14} className="gb-insight-chevron" />
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
            <MiniRadarSvg dims={dims} />
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0, flex: 1 }}>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, minWidth: 0 }}>
                <span
                  style={{
                    fontSize: 19.5,
                    fontWeight: 800,
                    color: 'var(--text)',
                    lineHeight: 1.15,
                    letterSpacing: '-0.02em',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {card.headline_value || '—'}
                </span>
                {card.headline_unit && (
                  <span style={{ fontSize: 11, fontWeight: 500, color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
                    {card.headline_unit}
                  </span>
                )}
              </div>
              {chips.length > 0 && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'nowrap', overflow: 'hidden' }}>
                  {chips.map((label, idx) => (
                    <span
                      key={idx}
                      style={{
                        padding: '2.5px 8px',
                        borderRadius: 999,
                        fontSize: 10.5,
                        fontWeight: 500,
                        background: 'var(--subcard)',
                        border: '0.5px solid var(--border)',
                        color: 'var(--text-secondary)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        maxWidth: '52%',
                      }}
                    >
                      {label}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div
            style={{
              fontSize: 11.5,
              color: 'var(--text-secondary)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {card.summary_line || card.narrative?.[0] || card.subtitle || ''}
          </div>
        </button>
      );
    }

    return (
      <button
        key={card.id}
        type="button"
        data-testid={`insight-card-${card.id}`}
        className="gb-card gb-insight-tile gb-focusable"
        onClick={() => setSelectedCardId(card.id)}
        style={{
          ...tileStyle,
          padding: '14px 16px',
          textAlign: 'left',
          cursor: 'pointer',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
          gap: 10,
          minWidth: 0,
          minHeight: 148,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <span style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {card.title}
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
            {badgeText && (
              <span
                className="gb-pill tabular"
                style={{
                  ...badgeStyle,
                  fontWeight: 500,
                  maxWidth: 136,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {badgeText}
              </span>
            )}
            <ChevronRight size={14} className="gb-insight-chevron" />
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, minWidth: 0 }}>
          <span
            className="tabular"
            style={{
              fontSize: 22.5,
              fontWeight: 800,
              color: 'var(--text)',
              lineHeight: 1.15,
              letterSpacing: '-0.02em',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {(() => {
              if (card.id === 'model_mix') {
                const topModels = Array.isArray(card.data?.top_models)
                  ? (card.data?.top_models as Array<Record<string, unknown>>)
                  : [];
                const firstShort = String(topModels[0]?.short_name ?? '').trim();
                if (firstShort) return firstShort;
              }
              return card.headline_value || '—';
            })()}
          </span>
          {card.headline_unit && (
            <span
              className="tabular"
              style={{
                fontSize: 11.5,
                fontWeight: useSemanticUnitColor ? 600 : 500,
                color: useSemanticUnitColor ? meta.color : 'var(--text-secondary)',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {card.headline_unit}
            </span>
          )}
        </div>

        <BentoMicroVisual card={card} color={meta.color} />

        <div
          style={{
            fontSize: 11.5,
            color: 'var(--text-secondary)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {card.summary_line || card.narrative?.[0] || card.subtitle || ''}
        </div>
      </button>
    );
  };

  return (
    <div className="gb-page-inner gb-fade-in">
      {/* Sticky Single-Row Frosted Header (aligned with UsagePage) */}
      <div
        ref={stickyHeaderRef}
        className={`gb-usage-sticky-header${isHeaderScrolled ? ' is-scrolled' : ''}`}
      >
        <div
          className="gb-usage-header-row"
          data-testid="win-insights-header-row"
          style={{ flexWrap: 'wrap', rowGap: 6 }}
        >
          <h1 className="gb-page-title" style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>
            {t('nav.insights')}
          </h1>

          <div className="gb-usage-header-filters">
            {showScopePill && (
              <div ref={scopeMenuRef} style={{ position: 'relative' }}>
                <button
                  type="button"
                  data-testid="insights-scope-trigger"
                  className={`gb-usage-pill-trigger${scopeSummary.active ? ' is-active' : ''}`}
                  aria-label={t('insights.ui.filter_scope_a11y')}
                  aria-haspopup="menu"
                  aria-expanded={scopeMenuOpen}
                  onClick={() => setScopeMenuOpen((prev) => !prev)}
                >
                  {hasSsh ? (
                    <Layers size={12.5} className="gb-usage-pill-icon" />
                  ) : (
                    <CircleUserRound size={12.5} className="gb-usage-pill-icon" />
                  )}
                  <span style={{ maxWidth: 118, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {scopeSummary.label}
                  </span>
                  <ChevronDown size={11.5} className="gb-usage-pill-chevron" />
                </button>

                {scopeMenuOpen && (() => {
                  const onlineHosts = normalizedSshHosts.filter(
                    (h) => h.state === 'online' || h.state === 'auth_expired',
                  );
                  const offlineHosts = normalizedSshHosts.filter(
                    (h) => h.state !== 'online' && h.state !== 'auth_expired',
                  );
                  const renderHostButton = (host: ReturnType<typeof normalizeSshEnvironment>) => {
                    const isSelected = environmentId === host.id;
                    const label =
                      host.state === 'auth_expired'
                        ? `${host.hostLabel} · ${t(sshStateI18nKey(host.state))}`
                        : host.state !== 'online'
                        ? `${host.hostLabel} · ${t(sshStateI18nKey(host.state))}`
                        : host.hostLabel;
                    const shareText = envShareTextById.get(host.id);
                    return (
                      <button
                        key={host.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={isSelected}
                        className={`gb-usage-scope-item${isSelected ? ' is-selected' : ''}`}
                        onClick={() => {
                          setEnvironmentId(host.id);
                          setScopeMenuOpen(false);
                        }}
                      >
                        <span className="gb-usage-scope-item-main">
                          <span className="gb-usage-scope-item-check">
                            {isSelected && <Check size={12} />}
                          </span>
                          <span className="gb-usage-scope-item-label">{label}</span>
                        </span>
                        {shareText && (
                          <span className="gb-usage-scope-item-meta tabular">{shareText}</span>
                        )}
                      </button>
                    );
                  };
                  return (
                  <div role="menu" className="gb-dropdown gb-usage-scope-menu" data-testid="insights-scope-menu">
                    {hasSsh && (
                      <>
                        {showAccountSection && (
                          <div className="gb-usage-scope-section">{t('usage.scope.section.environment')}</div>
                        )}
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={environmentId === 'all'}
                          className={`gb-usage-scope-item${environmentId === 'all' ? ' is-selected' : ''}`}
                          onClick={() => {
                            setEnvironmentId('all');
                            setScopeMenuOpen(false);
                          }}
                        >
                          <span className="gb-usage-scope-item-main">
                            <span className="gb-usage-scope-item-check">
                              {environmentId === 'all' && <Check size={12} />}
                            </span>
                            <span className="gb-usage-scope-item-label">{t('ssh.scope.all')}</span>
                          </span>
                          {(envShareTextById.has('local') || normalizedSshHosts.length > 0) && (
                            <span className="gb-usage-scope-item-meta tabular">100%</span>
                          )}
                        </button>
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={environmentId === 'local'}
                          className={`gb-usage-scope-item${environmentId === 'local' ? ' is-selected' : ''}`}
                          onClick={() => {
                            setEnvironmentId('local');
                            setScopeMenuOpen(false);
                          }}
                        >
                          <span className="gb-usage-scope-item-main">
                            <span className="gb-usage-scope-item-check">
                              {environmentId === 'local' && <Check size={12} />}
                            </span>
                            <span className="gb-usage-scope-item-label">{t('ssh.scope.local')}</span>
                          </span>
                          {envShareTextById.get('local') && (
                            <span className="gb-usage-scope-item-meta tabular">
                              {envShareTextById.get('local')}
                            </span>
                          )}
                        </button>
                        {onlineHosts.length > 0 && (
                          <>
                            <div className="gb-usage-scope-divider" />
                            <div className="gb-usage-scope-section">{t('ssh.picker.group.online')}</div>
                            {onlineHosts.map(renderHostButton)}
                          </>
                        )}
                        {offlineHosts.length > 0 && (
                          <>
                            <div className="gb-usage-scope-divider" />
                            <div className="gb-usage-scope-section">{t('ssh.picker.group.offline')}</div>
                            {offlineHosts.map(renderHostButton)}
                          </>
                        )}
                        {showAccountSection && <div className="gb-usage-scope-divider" />}
                      </>
                    )}

                    {showAccountSection && (
                      <>
                        {hasSsh && (
                          <div className="gb-usage-scope-section">{t('usage.scope.section.account')}</div>
                        )}
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={accountId === 'all'}
                          className={`gb-usage-scope-item${accountId === 'all' ? ' is-selected' : ''}`}
                          onClick={() => {
                            setAccountId('all');
                            setScopeMenuOpen(false);
                          }}
                        >
                          <span className="gb-usage-scope-item-main">
                            <span className="gb-usage-scope-item-check">
                              {accountId === 'all' && <Check size={12} />}
                            </span>
                            <span className="gb-usage-scope-item-label">{t('usage.account.all')}</span>
                          </span>
                        </button>
                        {mergedAccountOptions.map((acc) => (
                          <button
                            key={acc.id}
                            type="button"
                            role="menuitemradio"
                            aria-checked={accountId === acc.id}
                            className={`gb-usage-scope-item${accountId === acc.id ? ' is-selected' : ''}`}
                            onClick={() => {
                              setAccountId(acc.id);
                              setScopeMenuOpen(false);
                            }}
                          >
                            <span className="gb-usage-scope-item-main">
                              <span className="gb-usage-scope-item-check">
                                {accountId === acc.id && <Check size={12} />}
                              </span>
                              <span className="gb-usage-scope-item-label">{acc.label}</span>
                            </span>
                          </button>
                        ))}
                      </>
                    )}
                  </div>
                  );
                })()}
              </div>
            )}

            <div
              className="gb-segmented gb-usage-period-seg"
              role="tablist"
              aria-label={t('insights.ui.range_a11y')}
            >
              {RANGE_OPTIONS.map((opt) => {
                const active = range === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className={`gb-segmented-btn${active ? ' active' : ''}`}
                    onClick={() => setRange(opt.id)}
                  >
                    {t(opt.labelKey)}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="gb-usage-header-actions">
            {ANNUAL_REPORT_ENTRY_ENABLED && (
              <button
                type="button"
                data-testid="insights-annual-report-btn"
                className="gb-btn gb-btn-sm"
                style={
                  isSeasonal && !showYearEndCard && seasonalUnseen
                    ? {
                        borderColor: 'var(--blue-border)',
                        background: 'var(--blue-soft)',
                        color: 'var(--blue-text)',
                        fontWeight: 600,
                      }
                    : undefined
                }
                onClick={() => openAnnualReport()}
              >
                <Sparkles size={13} />
                <span>{annualBtnLabel}</span>
                {seasonalUnseen && !showYearEndCard && (
                  <span
                    aria-hidden="true"
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: '50%',
                      background: 'var(--blue)',
                      flexShrink: 0,
                    }}
                  />
                )}
              </button>
            )}

            <button
              type="button"
              className="gb-btn gb-btn-sm gb-icon-btn"
              disabled={loading || !reachable}
              title={t('common.refresh')}
              aria-label={t('insights.ui.refresh_a11y')}
              onClick={() => void fetchInsights(true)}
            >
              <RotateCw size={13} className={loading ? 'gb-spin' : ''} />
            </button>
          </div>
        </div>
      </div>

      {/* Inline Error Banner with Retry */}
      {fetchError && (
        <div
          role="alert"
          data-testid="insights-error-banner"
          className="gb-card"
          style={{
            padding: '10px 14px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            borderColor: 'var(--danger-border)',
            background: 'var(--danger-soft)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, fontSize: 12, color: 'var(--danger)' }}>
            <AlertTriangle size={14} style={{ flexShrink: 0 }} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {t('insights.ui.error_banner', { error: maskText(fetchError) })}
            </span>
          </div>
          <button
            type="button"
            className="gb-btn gb-btn-sm"
            onClick={() => void fetchInsights(true)}
          >
            {t('insights.ui.retry')}
          </button>
        </div>
      )}

      {!fetchError && report?.data_availability === 'historical_only' && (
        <div
          role="status"
          data-testid="insights-historical-only-banner"
          className="gb-card"
          style={{
            padding: '10px 14px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            borderColor: 'var(--warning-border)',
            background: 'var(--warning-soft)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, fontSize: 12, color: 'var(--warning)' }}>
            <AlertTriangle size={14} style={{ flexShrink: 0 }} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {t('insights.ui.historical_only_notice')}
            </span>
          </div>
          <button
            type="button"
            className="gb-btn gb-btn-sm"
            onClick={() => void fetchInsights(true)}
          >
            {t('insights.ui.retry')}
          </button>
        </div>
      )}

      {/* Apple-Minimalist Year-End Invitation Card (Dec 1 – Jan 20, pure card material + subtle right-edge ambient glow) */}
      {showYearEndCard && (
        <div
          role="button"
          tabIndex={0}
          data-testid="insights-year-end-card"
          className="gb-card gb-insight-tile gb-year-end-tile gb-focusable"
          onClick={() => openAnnualReport(seasonalYear)}
          onKeyDown={(ev) => {
            if (ev.key === 'Enter' || ev.key === ' ') {
              ev.preventDefault();
              openAnnualReport(seasonalYear);
            }
          }}
          style={{
            padding: '12px 14px 12px 16px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 14,
            cursor: 'pointer',
            ['--insight-accent-border' as string]: 'var(--blue-border)',
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0, flex: 1 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
              <Sparkles size={13.5} style={{ color: 'var(--icon-indigo)', flexShrink: 0 }} />
              <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {t('insights.ui.year_end_card.title', { year: String(seasonalYear) })}
              </span>
              <span
                className="gb-pill"
                style={{
                  background: 'var(--icon-indigo-bg)',
                  color: 'var(--icon-indigo)',
                  border: '0.5px solid var(--icon-indigo-border)',
                  fontSize: 10,
                  fontWeight: 600,
                  padding: '1.5px 7px',
                  flexShrink: 0,
                }}
              >
                {t('insights.ui.year_end_card.badge')}
              </span>
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {t('insights.ui.year_end_card.subtitle')}
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            <span className="gb-year-end-cta-pill">
              <span>{t('insights.ui.year_end_card.cta')}</span>
              <ChevronRight size={12.5} className="gb-insight-chevron" style={{ color: 'var(--blue-text)' }} />
            </span>
            <button
              type="button"
              className="gb-year-end-dismiss gb-focusable"
              title={t('insights.ui.year_end_card.dismiss')}
              aria-label={t('insights.ui.year_end_card.dismiss')}
              onClick={(ev) => {
                ev.stopPropagation();
                dismissYearEndCard();
              }}
            >
              <X size={12} />
            </button>
          </div>
        </div>
      )}

      {/* Uniform 2x4 Apple Bento Gallery */}
      {report === null && loading ? (
        <div data-testid="insights-loading-skeleton" style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 12 }}>
          {Array.from({ length: 8 }, (_, i) => (
            <SkeletonCard key={i} />
          ))}
        </div>
      ) : (
        <div
          data-testid="insights-bento-root"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
            opacity: loading ? 0.68 : 1,
            transition: 'opacity 140ms ease',
          }}
        >
          {(() => {
            const dict = report?.cards ?? {};
            const spotlightEntries: Array<{ card: InsightCardPayload; weight: 'hero' | 'wide' | 'standard' }> = [];
            const pairedEntries: Array<{ card: InsightCardPayload; weight: 'hero' | 'wide' | 'standard' }> = [];
            for (const group of cardGroups) {
              for (const entry of group.cards) {
                const c = dict[entry.id];
                if (!c) continue;
                if (group.id === 'spotlight' && spotlightEntries.length < 2) {
                  spotlightEntries.push({ card: c, weight: entry.weight });
                } else {
                  pairedEntries.push({ card: c, weight: 'standard' });
                }
              }
            }
            return (
              <>
                {spotlightEntries.length > 0 && (
                  <section
                    data-testid="insights-group-spotlight"
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                      gap: 12,
                    }}
                  >
                    {spotlightEntries.map(({ card, weight }) => renderCard(card, weight))}
                  </section>
                )}
                {pairedEntries.length > 0 && (
                  <section
                    data-testid="insights-bento-paired-grid"
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                      gap: 12,
                    }}
                  >
                    {pairedEntries.map(({ card }) => renderCard(card, 'standard'))}
                  </section>
                )}
              </>
            );
          })()}
        </div>
      )}

      {/* Modals */}
      <InsightDetailModal
        open={Boolean(selectedCard && committedReport)}
        card={selectedCard}
        range={committedReport?.scope.range ?? range}
        accountId={committedReport?.scope.accountId ?? accountId}
        environmentId={committedReport?.scope.environmentId ?? environmentId}
        scopeLabel={committedScopeLabel}
        snapshotId={committedReport?.report?.snapshot_id}
        onSnapshotExpired={() => void fetchInsights(true)}
        onClose={() => setSelectedCardId(null)}
      />

      {ANNUAL_REPORT_ENTRY_ENABLED && (
        <AnnualReportModal
          open={annualOpen}
          initialYear={annualInitialYear}
          availableYears={availableYears}
          accountId={accountId}
          environmentId={environmentId}
          scopeLabel={accountId !== 'all' || environmentId !== 'all' ? detailScopeLabel : undefined}
          onClose={() => setAnnualOpen(false)}
        />
      )}
    </div>
  );
}
