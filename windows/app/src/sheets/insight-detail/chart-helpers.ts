import type { ReactNode } from 'react';
import type { InsightCardPayload } from '../../lib/types';

export interface HoverPayload {
  primaryValue: string;
  secondaryPill?: string;
  contextLine: string;
}

export interface LegendItem {
  label: string;
  color: string;
  hollow?: boolean;
}

export const CARD_TONE: Record<string, { color: string; bg: string; border: string }> = {
  dev_profile: { color: 'var(--icon-emerald)', bg: 'var(--icon-emerald-bg)', border: 'var(--icon-emerald-border)' },
  model_mix: { color: 'var(--icon-indigo)', bg: 'var(--icon-indigo-bg)', border: 'var(--icon-indigo-border)' },
  compute_value: { color: 'var(--icon-emerald)', bg: 'var(--icon-emerald-bg)', border: 'var(--icon-emerald-border)' },
  cache_hit: { color: 'var(--icon-teal)', bg: 'var(--icon-teal-bg)', border: 'var(--icon-teal-border)' },
  quota_value: { color: 'var(--icon-blue)', bg: 'var(--icon-blue-bg)', border: 'var(--icon-blue-border)' },
  coding_rhythm: { color: 'var(--icon-blue)', bg: 'var(--icon-blue-bg)', border: 'var(--icon-blue-border)' },
  session_depth: { color: 'var(--icon-purple)', bg: 'var(--icon-purple-bg)', border: 'var(--icon-purple-border)' },
  token_velocity: { color: 'var(--icon-amber)', bg: 'var(--icon-amber-bg)', border: 'var(--icon-amber-border)' },
};

// Unified 5-color series palette synced with macOS (indigo, emerald, purple, blue, teal, slate)
export const CHART_PALETTE = [
  'var(--icon-indigo)',
  'var(--icon-emerald)',
  'var(--icon-purple)',
  'var(--icon-blue)',
  'var(--icon-teal)',
  'var(--icon-slate)',
];

// Unified radar 5-axis palette synced with macOS
export const RADAR_PALETTE = [
  'var(--icon-teal)',
  'var(--icon-indigo)',
  'var(--icon-purple)',
  'var(--icon-blue)',
  'var(--icon-emerald)',
];

// Monday-first row order mapping from backend 0=Sun..6=Sat
export const MONDAY_FIRST_INDICES = [1, 2, 3, 4, 5, 6, 0] as const;

export const PROMPT_SIZE_LABELS: Record<string, string> = {
  le_32k: '≤32K',
  '32k_100k': '32–100K',
  '100k_200k': '100–200K',
  gt_200k: '>200K',
};

export function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export function optNum(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

export function arr(v: unknown): Array<Record<string, unknown>> {
  return Array.isArray(v) ? (v as Array<Record<string, unknown>>) : [];
}

export function fmtUsd(v: number): string {
  if (!Number.isFinite(v) || v === 0) return '$0.00';
  const sign = v < 0 ? '-' : '';
  const abs = Math.abs(v);
  if (abs >= 1000) return `${sign}$${Math.round(abs).toLocaleString('en-US')}`;
  if (abs >= 10) return `${sign}$${abs.toFixed(1)}`;
  return `${sign}$${abs.toFixed(2)}`;
}

export function fmtUsdAxis(v: number, maxVal: number): string {
  if (v >= 1000) {
    const k = v / 1000;
    return Math.abs(k - Math.round(k)) < 0.05 ? `$${Math.round(k)}k` : `$${k.toFixed(1)}k`;
  }
  if (maxVal < 1) return `$${v.toFixed(2)}`;
  if (maxVal < 10) return `$${v.toFixed(1)}`;
  return `$${Math.round(v)}`;
}

export function fmtTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

/** Smart short label for YYYY-MM, YYYY-MM-DD, Wxx, MM-DD so YYYY-MM is never mangled by .slice(-5). */
export function formatBucketLabel(raw: string): string {
  const s = raw.trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}$/.test(s)) return s.slice(2); // "2026-11" -> "26-11"
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s.slice(5); // "2026-11-28" -> "11-28"
  return s.length > 7 ? s.slice(-7) : s;
}

export function smoothPath(pts: Array<{ x: number; y: number }>, minY: number, maxY: number): string {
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

/** Compute 4 positive quantile thresholds so 5-tier heatmaps stay crisp regardless of outliers. */
export function computeQuantileLevel(value: number, sortedPositive: number[]): number {
  if (value <= 0 || sortedPositive.length === 0) return 0;
  const at = (q: number) => sortedPositive[Math.min(sortedPositive.length - 1, Math.floor(q * (sortedPositive.length - 1)))];
  const q1 = at(0.25);
  const q2 = at(0.5);
  const q3 = at(0.75);
  if (value <= q1) return 1;
  if (value <= q2) return 2;
  if (value <= q3) return 3;
  return 4;
}

export const HEATMAP_OPACITIES = [1, 0.24, 0.48, 0.74, 0.98];

export interface SubTabSpec {
  id: string;
  label: string;
}

export function resolveCardInfoText(
  card: InsightCardPayload,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  const env = (card.data?.environment_share as Record<string, unknown> | undefined) ?? {};
  const hasSsh = Boolean(env.has_ssh) && num(env.ssh_share_pct, 0) > 0.05;
  switch (card.id) {
    case 'quota_value':
      return t('insights.ui.info.quota_value');
    case 'compute_value':
      return t('insights.ui.info.compute_value');
    case 'model_mix':
      return t('insights.ui.info.model_mix');
    case 'cache_hit':
      return t('insights.ui.info.cache_hit');
    case 'coding_rhythm':
      return t('insights.ui.info.coding_rhythm');
    case 'token_velocity':
      return t('insights.ui.info.token_velocity');
    case 'session_depth':
      return hasSsh ? t('insights.ui.info.session_depth') : t('insights.ui.info.session_depth_local');
    case 'dev_profile':
      return t('insights.ui.info.dev_profile');
    default:
      return t('insights.ui.detail.footer_note');
  }
}


export type TranslateFn = (key: string, params?: Record<string, string | number>, fallback?: string) => string;

export interface ChartDrawBase {
  W: number;
  H: number;
  padL: number;
  padR: number;
  padT: number;
  padB: number;
  plotW: number;
  plotH: number;
  card: InsightCardPayload;
  detail: Record<string, unknown>;
  subMode: number;
  subTabId: string;
  emptyLabel: string;
  t: TranslateFn;
  hoverIdx: number | null;
  setHoverIdx: (idx: number | null) => void;
  hoverCell: string | null;
  setHoverCell: (cell: string | null) => void;
  onHoverChange: (payload: HoverPayload | null) => void;
  niceAxisMax: (rawMax: number, steps?: number) => number;
  renderEmpty: (msg?: string) => ReactNode;
}
