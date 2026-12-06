import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { useAccountsState, useAppActions, useAppShell, useLiveStatus } from '../context/AppContext';
import { formatAccountOptionLabel } from '../lib/format';
import { backendRequest } from '../lib/tauri';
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

const SEASONAL_SEEN_KEY = 'gravitybox.annualReportSeenYear';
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
  onViewUsageDetails?: (scope: { range: InsightsRangeId; accountId: string; environmentId: string }) => void;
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

function fmtCompactUsd(v: number): string {
  if (!Number.isFinite(v) || v <= 0) return '$0';
  if (v >= 1000) return `$${Math.round(v).toLocaleString('en-US')}`;
  if (v >= 100) return `$${v.toFixed(0)}`;
  if (v >= 10) return `$${v.toFixed(1)}`;
  return `$${v.toFixed(2)}`;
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

function readSeenSeasonalYear(): string {
  try {
    return localStorage.getItem(SEASONAL_SEEN_KEY) || '';
  } catch {
    return '';
  }
}

function writeSeenSeasonalYear(year: number): void {
  try {
    localStorage.setItem(SEASONAL_SEEN_KEY, String(year));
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
  const size = 68;
  const cx = size / 2;
  const cy = size / 2;
  const r = 27;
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
    const val = Math.max(12, Math.min(100, num(d.score_pct, 12)));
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
  isSpotlight,
  t,
}: {
  card: InsightCardPayload;
  color: string;
  isSpotlight: boolean;
  t: (key: string, params?: Record<string, string | number>) => string;
}) {
  const data = card.data ?? {};
  const microH = isSpotlight ? 46 : 40;

  if (card.id === 'compute_value') {
    const pricingCoverage = String(data.pricing_coverage ?? '');
    if (!card.has_data || pricingCoverage === 'empty' || pricingCoverage === 'unpriced') {
      return <EmptyRule height={microH} />;
    }
    const totalUsd = num(data.total_usd);
    const totalSaved = num(data.total_cache_saved_usd);
    const totalGross = Math.max(num(data.total_gross_usd), totalUsd + totalSaved);
    if (totalGross > 0 && totalSaved > 0) {
      const netPct = Math.max(4, Math.min(96, (totalUsd / totalGross) * 100));
      const savedPct = Math.max(4, 100 - netPct);
      return (
        <div style={{ height: microH, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', paddingTop: 2 }}>
          <div style={{ height: 10, borderRadius: 999, overflow: 'hidden', display: 'flex', gap: 2, background: 'var(--track)' }}>
            <div style={{ width: `${netPct}%`, background: 'var(--icon-blue)', borderRadius: 999 }} />
            <div style={{ width: `${savedPct}%`, background: 'var(--icon-emerald)', opacity: 0.85, borderRadius: 999 }} />
          </div>
          <div
            className="tabular"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              fontSize: 10.5,
              color: 'var(--text-secondary)',
            }}
          >
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {t('insights.ui.micro.gross_to_net', {
                gross: fmtCompactUsd(totalGross),
                net: fmtCompactUsd(totalUsd),
              })}
            </span>
            <span style={{ color: 'var(--icon-emerald)', fontWeight: 600, flexShrink: 0 }}>
              -{Math.round(savedPct)}%
            </span>
          </div>
        </div>
      );
    }
    const buckets = Array.isArray(data.buckets) ? (data.buckets as Array<Record<string, unknown>>).slice(-12) : [];
    if (buckets.length === 0) return <EmptyRule height={microH} />;
    const maxV = Math.max(1e-6, ...buckets.map((b) => num(b.usd) + num(b.cache_saved_usd)));
    return (
      <div style={{ height: microH, display: 'flex', alignItems: 'flex-end', gap: 4 }}>
        {buckets.map((b, i) => {
          const nh = num(b.usd) > 0 ? Math.max(10, (num(b.usd) / maxV) * 100) : 0;
          const sh = num(b.cache_saved_usd) > 0 ? Math.max(10, (num(b.cache_saved_usd) / maxV) * 100) : 0;
          return (
            <div key={i} style={{ flex: 1, height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', gap: 1.5 }}>
              {sh > 0 && <div style={{ height: `${sh}%`, borderRadius: 2.5, background: 'var(--icon-emerald)', opacity: 0.85 }} />}
              {nh > 0 && <div style={{ height: `${nh}%`, borderRadius: 2.5, background: 'var(--icon-blue)', opacity: 0.9 }} />}
            </div>
          );
        })}
      </div>
    );
  }

  if (card.id === 'model_mix') {
    const models = Array.isArray(data.top_models) ? (data.top_models as Array<Record<string, unknown>>).slice(0, 5) : [];
    if (models.length === 0) return <EmptyRule height={microH} />;
    const visibleLegend = models.slice(0, isSpotlight ? 3 : 2);
    return (
      <div style={{ height: microH, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', paddingTop: 2 }}>
        <div style={{ height: 10, borderRadius: 999, overflow: 'hidden', display: 'flex', gap: 2, background: 'var(--track)' }}>
          {models.map((m, i) => (
            <div key={i} style={{ width: `${Math.max(2, num(m.share_pct))}%`, background: MIX_PALETTE[i % MIX_PALETTE.length] }} />
          ))}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, overflow: 'hidden', fontSize: 10.5, color: 'var(--text-secondary)' }}>
          {visibleLegend.map((m, i) => {
            const label = String(m.short_name || m.display_name || m.model || '');
            return (
              <span
                key={i}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  minWidth: 0,
                  maxWidth: visibleLegend.length >= 3 ? '36%' : '52%',
                }}
              >
                <span style={{ width: 6, height: 6, borderRadius: 99, background: MIX_PALETTE[i % MIX_PALETTE.length], flexShrink: 0 }} />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
                <strong className="tabular" style={{ color: 'var(--text)', flexShrink: 0 }}>{Math.round(num(m.share_pct))}%</strong>
              </span>
            );
          })}
        </div>
      </div>
    );
  }

  if (card.id === 'cache_hit') {
    if (!card.has_data) return <EmptyRule height={microH} />;
    let cachedPct = num(data.cached_share_pct, -1);
    const writePct = Math.max(0, num(data.write_share_pct, 0));
    if (cachedPct < 0) {
      cachedPct = num(data.overall_hit_rate_pct);
      if (cachedPct <= 0 && typeof card.headline_value === 'string') {
        const parsed = Number.parseFloat(card.headline_value.replace('%', '').trim());
        if (Number.isFinite(parsed) && parsed > 0) cachedPct = parsed;
      }
    }
    cachedPct = Math.max(0, Math.min(100, cachedPct));
    const clampedWrite = Math.max(0, Math.min(100 - cachedPct, writePct));
    return (
      <div style={{ height: microH, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', paddingTop: 2 }}>
        <div style={{ position: 'relative', height: 10, borderRadius: 999, background: 'var(--track)', overflow: 'hidden', display: 'flex' }}>
          {cachedPct > 0 && <div style={{ width: `${cachedPct}%`, height: '100%', background: 'var(--icon-teal)' }} />}
          {clampedWrite > 0 && <div style={{ width: `${clampedWrite}%`, height: '100%', background: 'var(--icon-amber)', opacity: 0.85 }} />}
          <div
            aria-hidden="true"
            style={{ position: 'absolute', left: '75%', top: 0, bottom: 0, width: 1.5, background: 'var(--text)', opacity: 0.72 }}
          />
        </div>
        <div className="tabular" style={{ position: 'relative', height: 14, fontSize: 10, color: 'var(--text-tertiary)' }}>
          <span style={{ position: 'absolute', left: 0, top: 0 }}>0%</span>
          <span
            style={{
              position: 'absolute',
              left: '75%',
              top: 0,
              transform: 'translateX(-50%)',
              color: 'var(--icon-teal)',
              fontWeight: 600,
              whiteSpace: 'nowrap',
            }}
          >
            {t('insights.ui.micro.cache_target_short')}
          </span>
          <span style={{ position: 'absolute', right: 0, top: 0 }}>100%</span>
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
          const pct = Math.max(10, (num(val) / maxH) * 100);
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
    const env = (data.environment_share as Record<string, unknown> | undefined) ?? {};
    const localPct = num(env.local_share_pct, 100);
    const sshPct = num(env.ssh_share_pct, 0);
    const hasSsh = Boolean(env.has_ssh) && sshPct > 0.05;
    if (dist.length === 0) return <EmptyRule height={microH} />;
    // Strict color alignment between segments and legend
    const cols = ['var(--icon-slate)', 'var(--icon-blue)', 'var(--icon-purple)', 'var(--icon-purple)'];
    const shortPct = num(dist[0]?.share_pct, 0);
    const medPct = num(dist[1]?.share_pct, 0);
    const deepPct = num(dist[2]?.share_pct, 0) + num(dist[3]?.share_pct, 0);
    return (
      <div style={{ height: microH, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', paddingTop: 2 }}>
        <div style={{ height: 9, borderRadius: 999, overflow: 'hidden', display: 'flex', gap: 1.5, background: 'var(--track)' }}>
          {dist.map((d, i) => (
            <div
              key={i}
              style={{
                width: `${Math.max(0, num(d.share_pct))}%`,
                background: cols[i % cols.length],
                opacity: i === 2 ? 0.72 : 1,
              }}
            />
          ))}
        </div>
        {hasSsh ? (
          <div className="tabular" style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10.5, color: 'var(--text-secondary)' }}>
            <span>{t('insights.ui.micro.local')} {Math.round(localPct)}%</span>
            <span style={{ color: 'var(--icon-purple)', fontWeight: 600 }}>
              {t('insights.ui.micro.ssh_remote')} {Math.round(sshPct)}%
            </span>
          </div>
        ) : (
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, overflow: 'hidden', fontSize: 10.5, color: 'var(--text-secondary)' }}>
            {[
              { label: t('insights.ui.micro.short_turns'), pct: shortPct, color: 'var(--icon-slate)' },
              { label: t('insights.ui.micro.medium_turns'), pct: medPct, color: 'var(--icon-blue)' },
              { label: t('insights.ui.micro.deep_turns'), pct: deepPct, color: 'var(--icon-purple)' },
            ].map((it) => (
              <span key={it.label} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap' }}>
                <span style={{ width: 6, height: 6, borderRadius: 99, background: it.color }} />
                <span>{it.label}</span>
                <strong className="tabular" style={{ color: 'var(--text)' }}>{Math.round(it.pct)}%</strong>
              </span>
            ))}
          </div>
        )}
      </div>
    );
  }

  if (card.id === 'quota_value') {
    if (data.status !== 'ready') {
      const valid = num(data.valid_cycle_count, 0);
      return (
        <div style={{ height: microH, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', paddingTop: 2 }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
            {[0, 1].map((idx) => (
              <div
                key={idx}
                style={{
                  height: 8,
                  borderRadius: 999,
                  background: idx < valid ? 'var(--icon-blue)' : 'var(--track)',
                }}
              />
            ))}
          </div>
          <div className="tabular" style={{ display: 'flex', justifyContent: 'space-between', gap: 6, fontSize: 10, color: 'var(--text-secondary)' }}>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {t('insights.ui.micro.quota_auto_sample_short')}
            </span>
            <span style={{ flexShrink: 0 }}>{t('insights.ui.micro.quota_unlock_short', { count: '2' })}</span>
          </div>
        </div>
      );
    }

    const seriesList = Array.isArray(data.series) ? (data.series as Array<Record<string, unknown>>) : [];
    const primaryPts = Array.isArray(seriesList[0]?.points)
      ? (seriesList[0].points as Array<Record<string, unknown>>)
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

function SkeletonCard({ isSpotlight }: { isSpotlight?: boolean }) {
  return (
    <div
      className="gb-card"
      aria-hidden="true"
      style={{
        padding: isSpotlight ? '16px 18px' : '14px 16px',
        minHeight: isSpotlight ? 164 : 148,
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        gap: 10,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <div style={{ width: 24, height: 24, borderRadius: 7, background: 'var(--subcard)' }} />
          <div style={{ width: 76, height: 12, borderRadius: 6, background: 'var(--subcard)' }} />
        </div>
        <div style={{ width: 42, height: 16, borderRadius: 99, background: 'var(--subcard)' }} />
      </div>
      <div style={{ width: isSpotlight ? 140 : 104, height: 22, borderRadius: 6, background: 'var(--subcard)' }} />
      <div style={{ width: '100%', height: isSpotlight ? 44 : 36, borderRadius: 8, background: 'var(--subcard)', opacity: 0.7 }} />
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
  onViewUsageDetails,
}: InsightsPageProps = {}) {
  const { t, locale, config } = useAppShell();
  const { accountsPayload } = useAccountsState();
  const { reachable, sshEnvironments } = useLiveStatus();
  const { setActivePage } = useAppActions();
  const privacyMaskAccounts = Boolean(config.privacyMaskAccounts);

  const [localRange, setLocalRange] = useState<InsightsRangeId>(controlledRange ?? '90d');
  const [localAccountId, setLocalAccountId] = useState<string>(controlledAccountId ?? 'all');
  const [localEnvId, setLocalEnvId] = useState<string>(controlledEnvId ?? 'all');

  const range = controlledRange ?? localRange;
  const accountId = controlledAccountId ?? localAccountId;
  const environmentId = controlledEnvId ?? localEnvId;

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
  const initialCachedReport =
    cachedSession && cachedSession.key === queryKey ? cachedSession.report : cachedSession?.report ?? null;

  const [loading, setLoading] = useState<boolean>(!initialCachedReport);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [report, setReport] = useState<InsightsReportPayload | null>(initialCachedReport);
  const [selectedCardId, setSelectedCardId] = useState<string | null>(null);
  const [annualOpen, setAnnualOpen] = useState<boolean>(false);
  const [annualInitialYear, setAnnualInitialYear] = useState<number | undefined>(undefined);
  const [scopeMenuOpen, setScopeMenuOpen] = useState<boolean>(false);
  const [isHeaderScrolled, setIsHeaderScrolled] = useState<boolean>(false);
  const [seenSeasonalYear, setSeenSeasonalYear] = useState<string>(() => readSeenSeasonalYear());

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
          setReport(reply.report);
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
    [reachable, range, accountId, environmentId, queryKey, onCacheReport],
  );

  useEffect(() => {
    if (!reachable) return;
    const cached = cachedSessionRef.current;
    if (cached && cached.key === queryKey && Date.now() - cached.fetchedAt < SESSION_FRESH_TTL_MS) {
      setReport(cached.report);
      setLoading(false);
      return;
    }
    void fetchInsights(false);
  }, [reachable, queryKey, fetchInsights]);

  // Merge report.available_accounts and accountsPayload.accounts with deduplication
  const mergedAccountOptions = useMemo(() => {
    const byId = new Map<string, AvailableAccountUsageOption>();
    const saved = Array.isArray(accountsPayload?.accounts) ? accountsPayload.accounts : [];
    for (const acc of saved) {
      const id = String(acc.id ?? '').trim();
      if (!id || id === 'all') continue;
      byId.set(id, {
        id,
        email: String(acc.email ?? ''),
        name: acc.name ?? '',
        label: String(acc.name || acc.email || id),
      });
    }
    const fromReport = Array.isArray(report?.available_accounts) ? report.available_accounts : [];
    for (const opt of fromReport) {
      const id = String(opt.id ?? '').trim();
      if (!id || id === 'all') continue;
      if (!byId.has(id)) {
        byId.set(id, {
          id,
          email: opt.email ?? '',
          name: opt.name ?? '',
          label: opt.label || opt.email || id,
        });
      }
    }
    return Array.from(byId.values()).map((opt) => ({
      id: opt.id,
      label:
        opt.id === 'unattributed'
          ? t('usage.account.unattributed')
          : formatAccountOptionLabel(opt, privacyMaskAccounts),
    }));
  }, [accountsPayload, report?.available_accounts, privacyMaskAccounts, t]);

  // Merge live sshEnvironments and report.available_environments with deduplication
  const mergedSshHosts = useMemo(() => {
    const byId = new Map<string, { id: string; label: string; offline: boolean }>();
    const live = Array.isArray(sshEnvironments) ? sshEnvironments : [];
    for (const env of live) {
      const id = String(env.environmentId ?? env.id ?? '').trim();
      if (!id || id === 'all' || id === 'local') continue;
      const label = String(env.hostLabel ?? env.host_label ?? env.label ?? id.replace(/^(ssh|host):/i, ''));
      const state = String(env.lifecycleState ?? env.lifecycle_state ?? '').toLowerCase();
      const offline = env.online === false || state === 'historical_only' || state === 'offline_recent';
      byId.set(id, { id, label, offline });
    }
    const fromReport = Array.isArray(report?.available_environments) ? report.available_environments : [];
    for (const env of fromReport) {
      const id = String(env.environmentId ?? env.id ?? '').trim();
      const kind = String(env.kind ?? '').toLowerCase();
      if (!id || id === 'all' || id === 'local') continue;
      if (kind !== 'ssh' && !id.startsWith('ssh:') && !id.startsWith('host:')) continue;
      if (!byId.has(id)) {
        const label = String(env.hostLabel ?? env.host_label ?? env.label ?? id.replace(/^(ssh|host):/i, ''));
        const state = String(env.lifecycleState ?? env.lifecycle_state ?? '').toLowerCase();
        const offline = env.online === false || state === 'historical_only' || state === 'offline_recent';
        byId.set(id, { id, label, offline });
      }
    }
    return Array.from(byId.values());
  }, [sshEnvironments, report?.available_environments]);

  const hasSsh =
    Boolean(report?.filters?.has_ssh_data) ||
    mergedSshHosts.length > 0 ||
    (environmentId !== 'all' && environmentId !== 'local');

  const showScopePill =
    mergedAccountOptions.length > 0 || hasSsh || accountId !== 'all' || environmentId !== 'all';

  const scopeSummary = useMemo(() => {
    const accObj = accountId === 'all' ? null : mergedAccountOptions.find((a) => a.id === accountId) ?? null;
    const accLabel = accObj ? shortAccountTriggerLabel(accObj.label) : null;
    const envObj =
      environmentId === 'all' || environmentId === 'local' || environmentId === 'ssh'
        ? null
        : mergedSshHosts.find((h) => h.id === environmentId) ?? null;
    const envLabel =
      environmentId === 'local'
        ? t('ssh.scope.local')
        : environmentId === 'ssh'
        ? t('insights.ui.env.ssh_only')
        : envObj
        ? clipText(envObj.label, 12)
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
  }, [accountId, environmentId, mergedAccountOptions, mergedSshHosts, hasSsh, t]);

  const detailScopeLabel = useMemo(() => {
    const parts: string[] = [t(`insights.ui.range.${range}`)];
    if (accountId !== 'all') {
      const acc = mergedAccountOptions.find((a) => a.id === accountId);
      parts.push(acc ? shortAccountTriggerLabel(acc.label) : accountId);
    } else {
      parts.push(t('usage.account.all'));
    }
    if (environmentId !== 'all') {
      if (environmentId === 'local') parts.push(t('ssh.scope.local'));
      else if (environmentId === 'ssh') parts.push(t('insights.ui.env.ssh_only'));
      else {
        const host = mergedSshHosts.find((h) => h.id === environmentId);
        parts.push(host ? host.label : environmentId.replace(/^(ssh|host):/i, ''));
      }
    }
    return parts.join(' · ');
  }, [range, accountId, environmentId, mergedAccountOptions, mergedSshHosts, t]);

  const cardGroups = useMemo<InsightCardGroup[]>(() => {
    const groups = report?.card_groups;
    if (Array.isArray(groups) && groups.length > 0) return groups;
    return FALLBACK_CARD_GROUPS;
  }, [report?.card_groups]);

  const selectedCard = useMemo<InsightCardPayload | null>(() => {
    if (!selectedCardId || !report?.cards) return null;
    return report.cards[selectedCardId] ?? null;
  }, [selectedCardId, report?.cards]);

  const availableYears = useMemo(
    () =>
      Array.isArray(report?.meta?.available_years) && report.meta.available_years.length > 0
        ? report.meta.available_years
        : [new Date().getFullYear()],
    [report?.meta?.available_years],
  );

  // Seasonal window: Dec 1 – Jan 20
  const nowDate = new Date();
  const curMonth = nowDate.getMonth() + 1;
  const curDay = nowDate.getDate();
  const isSeasonal = curMonth === 12 || (curMonth === 1 && curDay <= 20);
  const seasonalYear = curMonth === 1 && curDay <= 20 ? nowDate.getFullYear() - 1 : nowDate.getFullYear();
  const seasonalUnseen = isSeasonal && seenSeasonalYear !== String(seasonalYear);
  const hasLedgerData = (report?.meta?.total_requests ?? 0) > 0;
  const showYearEndCard = seasonalUnseen && (hasLedgerData || availableYears.includes(seasonalYear));

  const annualBtnLabel = isSeasonal
    ? t('insights.ui.annual_entry_year', { year: String(seasonalYear) })
    : t('insights.ui.annual_entry');

  const markSeasonalSeen = useCallback(() => {
    if (isSeasonal) {
      writeSeenSeasonalYear(seasonalYear);
      setSeenSeasonalYear(String(seasonalYear));
    }
  }, [isSeasonal, seasonalYear]);

  const openAnnualReport = useCallback(
    (explicitYear?: number) => {
      markSeasonalSeen();
      const targetYear =
        explicitYear ?? (isSeasonal ? seasonalYear : (availableYears[0] ?? new Date().getFullYear()));
      setAnnualInitialYear(targetYear);
      setAnnualOpen(true);
    },
    [markSeasonalSeen, isSeasonal, seasonalYear, availableYears],
  );

  const footerText = useMemo(() => {
    if (!reachable) return t('insights.ui.waiting_service');
    if (report === null && loading) return t('insights.ui.loading');
    const meta = report?.meta;
    if (meta && (meta.total_requests ?? 0) > 0 && meta.actual_start_date && meta.actual_end_date) {
      return t('insights.ui.footer_coverage', {
        start: meta.actual_start_date,
        end: meta.actual_end_date,
        days: String(meta.active_days ?? 0),
        requests: String(meta.total_requests ?? 0),
      });
    }
    return t('insights.ui.empty_footer');
  }, [reachable, report, loading, t]);

  const handleOpenUsageDetails = () => {
    if (onViewUsageDetails) {
      onViewUsageDetails({ range, accountId, environmentId });
    } else {
      setActivePage('usage');
    }
  };

  const renderCard = (card: InsightCardPayload, weight: 'hero' | 'wide' | 'standard') => {
    const meta = CARD_META[card.id] ?? {
      Icon: Activity,
      color: 'var(--icon-blue)',
      bg: 'var(--icon-blue-bg)',
      border: 'var(--icon-blue-border)',
    };
    const IconComp = meta.Icon;
    const isSpotlight = weight === 'hero' || weight === 'wide';
    const isQuotaCollecting = card.id === 'quota_value' && card.data?.status === 'collecting';
    const isProfileCalibrating = card.id === 'dev_profile' && card.data?.status === 'calibrating';
    const useWarningBadge = isQuotaCollecting || isProfileCalibrating;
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
    const badgeText = hideZeroSshBadge ? '' : rawBadge;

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
          className="gb-card gb-card-interactive gb-focusable"
          onClick={() => setSelectedCardId(card.id)}
          style={{
            padding: '15px 16px',
            textAlign: 'left',
            cursor: 'pointer',
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            gap: 10,
            minWidth: 0,
            minHeight: 164,
            backgroundImage: 'linear-gradient(180deg, var(--icon-emerald-bg) 0%, transparent 56%)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              <span
                style={{
                  width: 25,
                  height: 25,
                  borderRadius: 7.5,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  background: meta.bg,
                  border: `1px solid ${meta.border}`,
                  color: meta.color,
                  flexShrink: 0,
                }}
              >
                <IconComp size={14} />
              </span>
              <span style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {card.title}
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
              {badgeText && (
                <span
                  className="gb-pill tabular"
                  style={{
                    background: useWarningBadge ? 'var(--warning-soft)' : meta.bg,
                    color: useWarningBadge ? 'var(--warning)' : meta.color,
                    border: `0.5px solid ${useWarningBadge ? 'var(--warning-border)' : meta.border}`,
                    maxWidth: 108,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  {badgeText}
                </span>
              )}
              <ChevronRight size={14} style={{ color: 'var(--text-tertiary)' }} />
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 14, minWidth: 0 }}>
            <MiniRadarSvg dims={dims} />
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0, flex: 1 }}>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, minWidth: 0 }}>
                <span
                  style={{
                    fontSize: 21,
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
                  <span style={{ fontSize: 11, fontWeight: 600, color: meta.color, whiteSpace: 'nowrap' }}>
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
        className="gb-card gb-card-interactive gb-focusable"
        onClick={() => setSelectedCardId(card.id)}
        style={{
          padding: isSpotlight ? '15px 16px' : '14px 16px',
          textAlign: 'left',
          cursor: 'pointer',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
          gap: 9,
          minWidth: 0,
          minHeight: isSpotlight ? 164 : 148,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <span
              style={{
                width: 25,
                height: 25,
                borderRadius: 7.5,
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                background: meta.bg,
                border: `1px solid ${meta.border}`,
                color: meta.color,
                flexShrink: 0,
              }}
            >
              <IconComp size={14} />
            </span>
            <span style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {card.title}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
            {badgeText && (
              <span
                className="gb-pill tabular"
                style={{
                  background: useWarningBadge ? 'var(--warning-soft)' : meta.bg,
                  color: useWarningBadge ? 'var(--warning)' : meta.color,
                  border: `0.5px solid ${useWarningBadge ? 'var(--warning-border)' : meta.border}`,
                  maxWidth: 108,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {badgeText}
              </span>
            )}
            <ChevronRight size={14} style={{ color: 'var(--text-tertiary)' }} />
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, minWidth: 0 }}>
          <span
            className="tabular"
            style={{
              fontSize: isSpotlight ? 24 : 23,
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
              style={{
                fontSize: 11.5,
                fontWeight: 600,
                color: meta.color,
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {card.headline_unit}
            </span>
          )}
        </div>

        <BentoMicroVisual card={card} color={meta.color} isSpotlight={isSpotlight} t={t} />

        <div
          style={{
            fontSize: 11.5,
            color: 'var(--text-secondary)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            paddingTop: 1,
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

                {scopeMenuOpen && (
                  <div role="menu" className="gb-dropdown gb-usage-scope-menu" data-testid="insights-scope-menu">
                    {hasSsh && (
                      <>
                        <div className="gb-usage-scope-section">{t('usage.scope.section.environment')}</div>
                        {[
                          { id: 'all', label: t('ssh.scope.all') },
                          { id: 'local', label: t('ssh.scope.local') },
                          { id: 'ssh', label: t('insights.ui.env.ssh_only') },
                          ...mergedSshHosts.map((h) => ({
                            id: h.id,
                            label: h.offline ? t('usage.env.offline_suffix', { label: h.label }) : h.label,
                          })),
                        ].map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            role="menuitemradio"
                            aria-checked={environmentId === opt.id}
                            className={`gb-usage-scope-item${environmentId === opt.id ? ' is-selected' : ''}`}
                            onClick={() => {
                              setEnvironmentId(opt.id);
                              setScopeMenuOpen(false);
                            }}
                          >
                            <span className="gb-usage-scope-item-main">
                              <span className="gb-usage-scope-item-check">
                                {environmentId === opt.id && <Check size={12} />}
                              </span>
                              <span className="gb-usage-scope-item-label">{opt.label}</span>
                            </span>
                          </button>
                        ))}
                        {mergedAccountOptions.length > 0 && <div className="gb-usage-scope-divider" />}
                      </>
                    )}

                    {mergedAccountOptions.length > 0 && (
                      <>
                        <div className="gb-usage-scope-section">{t('usage.scope.section.account')}</div>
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
                )}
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
            <button
              type="button"
              data-testid="insights-annual-report-btn"
              className="gb-btn gb-btn-sm"
              style={
                isSeasonal
                  ? {
                      borderColor: 'var(--blue-border)',
                      background: seasonalUnseen ? 'var(--blue-soft)' : undefined,
                      color: 'var(--blue-text)',
                      fontWeight: 600,
                    }
                  : undefined
              }
              onClick={() => openAnnualReport()}
            >
              <Sparkles size={13} />
              <span>{annualBtnLabel}</span>
              {seasonalUnseen && (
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
              {t('insights.ui.error_banner', { error: fetchError })}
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

      {/* Year-End Unwrap Card (Dec 1 – Jan 20, unseen only) */}
      {showYearEndCard && (
        <div
          data-testid="insights-year-end-card"
          className="gb-card"
          style={{
            padding: '12px 16px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 14,
            borderColor: 'var(--blue-border)',
            background: 'linear-gradient(135deg, var(--blue-soft) 0%, var(--card) 68%)',
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 10.5, fontWeight: 700, color: 'var(--blue-text)', letterSpacing: '0.02em' }}>
              <Sparkles size={12} />
              <span>{t('insights.ui.year_end_card.eyebrow', { year: String(seasonalYear) })}</span>
            </div>
            <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--text)' }}>
              {t('insights.ui.year_end_card.title', { year: String(seasonalYear) })}
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {t('insights.ui.year_end_card.subtitle')}
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            <button
              type="button"
              className="gb-btn gb-btn-sm gb-btn-primary"
              onClick={() => openAnnualReport(seasonalYear)}
            >
              <Sparkles size={12} />
              <span>{t('insights.ui.year_end_card.cta')}</span>
            </button>
            <button
              type="button"
              className="gb-btn gb-btn-sm gb-btn-ghost gb-icon-btn"
              title={t('insights.ui.year_end_card.dismiss')}
              aria-label={t('insights.ui.year_end_card.dismiss')}
              onClick={markSeasonalSeen}
            >
              <X size={13} />
            </button>
          </div>
        </div>
      )}

      {/* 3-Layer Apple Bento Gallery */}
      {report === null && loading ? (
        <div data-testid="insights-loading-skeleton" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1.22fr) minmax(0, 1fr)', gap: 12 }}>
            <SkeletonCard isSpotlight />
            <SkeletonCard isSpotlight />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 12 }}>
            {Array.from({ length: 6 }, (_, i) => (
              <SkeletonCard key={i} />
            ))}
          </div>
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
                      gridTemplateColumns: 'minmax(0, 1.22fr) minmax(0, 1fr)',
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

      {/* Footer Coverage + View Usage Details Link */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          paddingTop: 2,
          flexWrap: 'wrap',
        }}
      >
        <span style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>{footerText}</span>
        {hasLedgerData && (
          <button
            type="button"
            data-testid="insights-view-usage-link"
            className="gb-focusable"
            onClick={handleOpenUsageDetails}
            style={{
              border: 'none',
              background: 'transparent',
              padding: '2px 4px',
              borderRadius: 5,
              color: 'var(--blue-text)',
              fontSize: 11.5,
              fontWeight: 500,
              cursor: 'pointer',
              fontFamily: 'inherit',
            }}
          >
            {t('insights.ui.view_usage_details')}
          </button>
        )}
      </div>

      {/* Modals */}
      <InsightDetailModal
        open={Boolean(selectedCard)}
        card={selectedCard}
        range={range}
        accountId={accountId}
        environmentId={environmentId}
        scopeLabel={detailScopeLabel}
        onClose={() => setSelectedCardId(null)}
      />

      <AnnualReportModal
        open={annualOpen}
        initialYear={annualInitialYear}
        availableYears={availableYears}
        accountId={accountId}
        environmentId={environmentId}
        scopeLabel={accountId !== 'all' || environmentId !== 'all' ? detailScopeLabel : undefined}
        onClose={() => setAnnualOpen(false)}
      />
    </div>
  );
}
