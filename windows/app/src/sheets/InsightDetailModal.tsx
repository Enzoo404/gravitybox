import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  ChevronDown,
  Copy,
  Download,
  FileText,
  Image as ImageIcon,
  Info,
  Sparkles,
} from 'lucide-react';
import { Modal } from '../components/Modal';
import { useAppActions, useAppShell } from '../context/AppContext';
import {
  copyPosterPngToClipboard,
  exportPosterPdf,
  exportPosterPng,
  extractFileName,
} from '../lib/posterExport';
import { backendRequest } from '../lib/tauri';
import type {
  ComputeCostBreakdown,
  DevProfileHighlight,
  DevProfileModifier,
  InsightCardPayload,
  InsightMetricPill,
  InsightsRangeId,
  ModelHandoffPair,
  PosterSvgReply,
  QuotaValueSeriesSummary,
} from '../lib/types';

interface Props {
  open: boolean;
  card: InsightCardPayload | null;
  range: InsightsRangeId;
  accountId: string;
  environmentId: string;
  scopeLabel?: string;
  onClose: () => void;
}

interface HoverPayload {
  primaryValue: string;
  secondaryPill?: string;
  contextLine: string;
}

interface LegendItem {
  label: string;
  color: string;
  hollow?: boolean;
}

const CARD_TONE: Record<string, { color: string; bg: string; border: string }> = {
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
const CHART_PALETTE = [
  'var(--icon-indigo)',
  'var(--icon-emerald)',
  'var(--icon-purple)',
  'var(--icon-blue)',
  'var(--icon-teal)',
  'var(--icon-slate)',
];

// Unified radar 5-axis palette synced with macOS
const RADAR_PALETTE = [
  'var(--icon-teal)',
  'var(--icon-indigo)',
  'var(--icon-purple)',
  'var(--icon-blue)',
  'var(--icon-emerald)',
];

// Monday-first row order mapping from backend 0=Sun..6=Sat
const MONDAY_FIRST_INDICES = [1, 2, 3, 4, 5, 6, 0] as const;

const PROMPT_SIZE_LABELS: Record<string, string> = {
  le_32k: '≤32K',
  '32k_100k': '32–100K',
  '100k_200k': '100–200K',
  gt_200k: '>200K',
};

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function optNum(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function arr(v: unknown): Array<Record<string, unknown>> {
  return Array.isArray(v) ? (v as Array<Record<string, unknown>>) : [];
}

function fmtUsd(v: number): string {
  if (!Number.isFinite(v)) return '$0.00';
  if (v >= 1000) return `$${Math.round(v).toLocaleString('en-US')}`;
  if (v >= 10) return `$${v.toFixed(1)}`;
  return `$${v.toFixed(2)}`;
}

function fmtUsdAxis(v: number, maxVal: number): string {
  if (v >= 1000) {
    const k = v / 1000;
    return Math.abs(k - Math.round(k)) < 0.05 ? `$${Math.round(k)}k` : `$${k.toFixed(1)}k`;
  }
  if (maxVal < 1) return `$${v.toFixed(2)}`;
  if (maxVal < 10) return `$${v.toFixed(1)}`;
  return `$${Math.round(v)}`;
}

function fmtTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

/** Smart short label for YYYY-MM, YYYY-MM-DD, Wxx, MM-DD so YYYY-MM is never mangled by .slice(-5). */
function formatBucketLabel(raw: string): string {
  const s = raw.trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}$/.test(s)) return s.slice(2); // "2026-11" -> "26-11"
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s.slice(5); // "2026-11-28" -> "11-28"
  return s.length > 7 ? s.slice(-7) : s;
}

function smoothPath(pts: Array<{ x: number; y: number }>, minY: number, maxY: number): string {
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
function computeQuantileLevel(value: number, sortedPositive: number[]): number {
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

const HEATMAP_OPACITIES = [1, 0.24, 0.48, 0.74, 0.98];

interface SubTabSpec {
  id: string;
  label: string;
}

function resolveCardInfoText(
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

function DetailSvgChart({
  card,
  subMode,
  subTabId,
  emptyLabel,
  t,
  onHoverChange,
}: {
  card: InsightCardPayload;
  subMode: number;
  subTabId: string;
  emptyLabel: string;
  t: (key: string, params?: Record<string, string | number>) => string;
  onHoverChange: (payload: HoverPayload | null) => void;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [hoverCell, setHoverCell] = useState<string | null>(null);
  const detail = card.data ?? {};

  useEffect(() => {
    setHoverIdx(null);
    setHoverCell(null);
    onHoverChange(null);
  }, [card.id, subMode, subTabId, onHoverChange]);

  const content = useMemo(() => {
    const W = 660;
    const H = 200;
    const padL = 52;
    const padR = 14;
    const padT = 16;
    const padB = 26;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const niceAxisMax = (rawMax: number, steps = 2): number => {
      if (!Number.isFinite(rawMax) || rawMax <= 0) return steps;
      const padded = rawMax * 1.06;
      const stepRough = padded / steps;
      const mag = Math.pow(10, Math.floor(Math.log10(stepRough)));
      const norm = stepRough / mag;
      let niceNorm = 1;
      if (norm <= 1) niceNorm = 1;
      else if (norm <= 1.5) niceNorm = 1.5;
      else if (norm <= 2) niceNorm = 2;
      else if (norm <= 2.5) niceNorm = 2.5;
      else if (norm <= 3) niceNorm = 3;
      else if (norm <= 4) niceNorm = 4;
      else if (norm <= 5) niceNorm = 5;
      else if (norm <= 6) niceNorm = 6;
      else if (norm <= 7.5) niceNorm = 7.5;
      else if (norm <= 8) niceNorm = 8;
      else niceNorm = 10;
      return niceNorm * mag * steps;
    };

    const renderEmpty = (msg = emptyLabel) => (
      <div style={{ padding: '48px 16px', textAlign: 'center', fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.55 }}>
        {msg}
      </div>
    );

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
          <path d={areaD} fill={tint} opacity={0.14} />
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
                  style={{ cursor: 'crosshair' }}
                  onMouseEnter={() => {
                    setHoverIdx(i);
                    onHoverChange(c.hover);
                  }}
                  onMouseLeave={() => {
                    setHoverIdx(null);
                    onHoverChange(null);
                  }}
                />
                {(i % labelStep === 0 || i === coords.length - 1) && (
                  <text x={c.x} y={H - 6} textAnchor="middle" fontSize="10" fill="var(--text-tertiary)">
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
                style={{ cursor: 'pointer' }}
                onMouseEnter={() => {
                  setHoverIdx(i);
                  onHoverChange(it.hover);
                }}
                onMouseLeave={() => {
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
      items: Array<{ label: string; primary: number; secondary: number; hover: HoverPayload }>,
      primaryTint: string,
      secondaryTint: string,
      fmtAxis: (v: number, maxVal: number) => string,
    ) => {
      if (items.length === 0) return renderEmpty();
      const maxVal = niceAxisMax(Math.max(1e-6, ...items.map((p) => p.primary + p.secondary)), 2);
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
            const h1 = it.primary > 0 ? Math.max(4, (it.primary / maxVal) * plotH) : 0;
            const h2 = it.secondary > 0 ? Math.max(4, (it.secondary / maxVal) * plotH) : 0;
            const x = padL + slot * i + (slot - barW) / 2;
            const isHov = hoverIdx === i;
            const dim = hoverIdx === null || isHov ? 1 : 0.3;
            const y1 = padT + plotH - h1;
            const y2 = Math.max(padT, y1 - h2 - (h1 > 0 ? 2 : 0));
            const clampedH2 = Math.max(0, y1 - (h1 > 0 ? 2 : 0) - y2);
            return (
              <g
                key={i}
                style={{ cursor: 'pointer' }}
                onMouseEnter={() => {
                  setHoverIdx(i);
                  onHoverChange(it.hover);
                }}
                onMouseLeave={() => {
                  setHoverIdx(null);
                  onHoverChange(null);
                }}
              >
                <rect x={padL + slot * i} y={padT} width={slot} height={plotH} fill="transparent" />
                {isHov && <rect x={x - 5} y={padT} width={barW + 10} height={plotH} rx={7} fill="var(--subcard)" />}
                {h1 > 0 && <rect x={x} y={y1} width={barW} height={h1} rx={Math.min(4.5, barW / 2)} fill={primaryTint} opacity={dim * 0.94} />}
                {clampedH2 > 0.5 && <rect x={x} y={y2} width={barW} height={clampedH2} rx={Math.min(4.5, barW / 2)} fill={secondaryTint} opacity={dim * 0.74} />}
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
      items: Array<{ label: string; valuePct: number; topText: string; tint: string; hover: HoverPayload }>,
      footerRail?: { leftLabel: string; rightLabel: string; leftPct: number; rightColor?: string },
    ) => {
      if (items.length === 0) return renderEmpty();
      const maxVal = niceAxisMax(Math.max(10, ...items.map((it) => it.valuePct)), 2);
      const localPadT = 22;
      const localPlotH = H - localPadT - padB;
      const slot = plotW / items.length;
      const barW = Math.min(68, Math.max(26, slot * 0.48));
      return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} role="img" aria-label={card.title}>
            {[0, 0.5, 1].map((frac, idx) => {
              const y = localPadT + localPlotH * (1 - frac);
              return (
                <g key={idx}>
                  <line x1={padL} y1={y} x2={padL + plotW} y2={y} stroke="var(--divider)" strokeWidth="1" strokeDasharray={idx === 0 ? undefined : '2.5 3'} />
                  <text x={padL - 8} y={y + 3.5} textAnchor="end" fontSize="10" fill="var(--text-tertiary)">
                    {Math.round(maxVal * frac)}%
                  </text>
                </g>
              );
            })}
            {items.map((it, i) => {
              const bh = it.valuePct > 0 ? Math.max(4.5, (it.valuePct / maxVal) * localPlotH) : 0;
              const x = padL + slot * i + (slot - barW) / 2;
              const isHov = hoverIdx === i;
              const opacity = hoverIdx === null || isHov ? 1 : 0.34;
              return (
                <g
                  key={i}
                  style={{ cursor: 'pointer' }}
                  onMouseEnter={() => {
                    setHoverIdx(i);
                    onHoverChange(it.hover);
                  }}
                  onMouseLeave={() => {
                    setHoverIdx(null);
                    onHoverChange(null);
                  }}
                >
                  <rect x={padL + slot * i} y={localPadT} width={slot} height={localPlotH} fill="transparent" />
                  {isHov && <rect x={x - 8} y={localPadT - 12} width={barW + 16} height={localPlotH + 12} rx={8} fill="var(--subcard)" />}
                  {bh > 0 && <rect x={x} y={localPadT + localPlotH - bh} width={barW} height={bh} rx={6.5} fill={it.tint} opacity={opacity} />}
                  <text x={x + barW / 2} y={localPadT + localPlotH - bh - 6} textAnchor="middle" fontSize="11" fontWeight="600" fill="var(--text)">
                    {it.topText}
                  </text>
                  <text x={x + barW / 2} y={H - 6} textAnchor="middle" fontSize="10.5" fill="var(--text-secondary)">
                    {it.label}
                  </text>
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
                  left: `${verticalRef.pct}%`,
                  transform: 'translateX(-50%)',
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
    if (card.id === 'quota_value') {
      const status = str(detail.status, 'empty');
      const seriesList = arr(detail.series);
      const target = seriesList[Math.min(subMode, Math.max(0, seriesList.length - 1))] ?? {};
      const previewPoint = detail.preview_point as Record<string, unknown> | null | undefined;
      if (status !== 'ready' || arr(target.points).length === 0) {
        const valid = num(detail.valid_cycle_count, 0);
        const previewUsd = optNum(previewPoint?.implied_full_usd);
        return (
          <div style={{ padding: '20px 16px 14px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12, textAlign: 'center' }}>
            <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--text)' }}>
              {t('insights.ui.quota.calibration_title')}
            </div>
            <div style={{ width: '100%', maxWidth: 360, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              {[0, 1].map((idx) => (
                <div key={idx} style={{ display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'center' }}>
                  <div style={{ width: '100%', height: 10, borderRadius: 999, background: idx < valid ? 'var(--icon-blue)' : 'var(--track)' }} />
                  <span className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                    {t('insights.ui.quota.cycle_step', { n: String(idx + 1) })}
                  </span>
                </div>
              ))}
            </div>
            {previewPoint && previewUsd !== null && (
              <div className="gb-subcard tabular" style={{ padding: '6px 12px', fontSize: 11.5, color: 'var(--text-secondary)' }}>
                {str(previewPoint.date_label)} · <strong style={{ color: 'var(--text)' }}>{fmtUsd(previewUsd)}</strong>
                {optNum(previewPoint.max_used_pct) !== null ? ` (${Math.round(num(previewPoint.max_used_pct))}%)` : ''}
              </div>
            )}
            <div style={{ maxWidth: 460, fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.55 }}>
              {t('insights.ui.quota.calibration_subtitle')}
            </div>
          </div>
        );
      }

      const pts = arr(target.points)
        .filter((p) => optNum(p.implied_full_usd) !== null)
        .map((p) => {
          const usd = num(p.implied_full_usd);
          const cache = optNum(p.cache_rate_pct);
          const isPartial = Boolean(p.is_partial_pricing);
          const isRough = Boolean(p.is_rough);
          const dateLabel = str(p.date_label);
          const statusNote = isPartial
            ? t('insights.ui.chart.partial_pricing_note', { pct: Math.round(num(p.priced_token_pct, 0)) })
            : cache !== null && cache >= 80
            ? t('insights.ui.chart.high_cache_cycle')
            : isRough
            ? t('insights.ui.chart.rough_estimate')
            : t('insights.ui.chart.net_spend');
          return {
            label: formatBucketLabel(dateLabel),
            value: usd,
            rough: isRough || isPartial,
            hover: {
              primaryValue: fmtUsd(usd),
              secondaryPill: cache !== null ? `${t('insights.ui.chart.hit_rate')} ${Math.round(cache)}%` : undefined,
              contextLine: `${dateLabel} · ${statusNote}`,
            },
          };
        });
      const avg = optNum(target.avg_implied_full_usd);
      return renderLine(
        pts,
        'var(--icon-blue)',
        fmtUsdAxis,
        avg !== null && avg > 0 ? { value: avg, label: t('insights.ui.chart.pool_avg', { avg: fmtUsd(avg) }) } : undefined,
      );
    }

    // ─── Card 2: compute_value ───
    if (card.id === 'compute_value') {
      const pricingCoverage = str(detail.pricing_coverage);
      if (pricingCoverage === 'unpriced') {
        return renderEmpty(card.summary_line || emptyLabel);
      }
      const buckets = arr(detail.buckets);
      if (subTabId === 'cost_breakdown') {
        const cb = detail.cost_breakdown as ComputeCostBreakdown | undefined;
        if (!cb || !cb.has_breakdown) return renderEmpty();
        const rows = [
          { label: t('insights.ui.micro.output_tokens'), usd: num(cb.output_usd), color: 'var(--icon-indigo)' },
          { label: t('insights.ui.micro.uncached_input'), usd: num(cb.input_usd), color: 'var(--icon-blue)' },
          { label: t('insights.ui.micro.cache_write'), usd: num(cb.cache_write_usd), color: 'var(--icon-amber)' },
          { label: t('insights.ui.micro.cached_read'), usd: num(cb.cache_read_usd), color: 'var(--icon-teal)' },
        ];
        const total = Math.max(1e-6, rows.reduce((acc, r) => acc + r.usd, 0));
        return renderHorizontalBars(
          rows.map((r) => {
            const share = (r.usd / total) * 100;
            return {
              label: r.label,
              sharePct: share,
              rightText: `${fmtUsd(r.usd)} · ${share.toFixed(1)}%`,
              tint: r.color,
              hover: {
                primaryValue: fmtUsd(r.usd),
                secondaryPill: `${share.toFixed(1)}%`,
                contextLine: `${r.label} · ${t('insights.ui.chart.net_spend')}`,
              },
            };
          }),
        );
      }
      if (subTabId === 'save_rate') {
        const savePct = num(detail.cache_save_pct);
        const pts = buckets.map((b) => {
          const usd = num(b.usd);
          const saved = num(b.cache_saved_usd);
          const gross = Math.max(num(b.gross_usd), usd + saved);
          const pct = optNum(b.save_pct) ?? (gross > 0 ? (saved / gross) * 100 : 0);
          return {
            label: formatBucketLabel(str(b.label)),
            value: pct,
            hover: {
              primaryValue: `${pct.toFixed(1)}%`,
              secondaryPill: `${t('insights.ui.chart.cache_saved')} ${fmtUsd(saved)}`,
              contextLine: `${str(b.label)} · ${t('insights.ui.chart.net_spend')} ${fmtUsd(usd)} / ${t('insights.ui.chart.gross_value')} ${fmtUsd(gross)}`,
            },
          };
        });
        return renderLine(
          pts,
          'var(--icon-emerald)',
          (v) => `${Math.round(v)}%`,
          savePct > 0 ? { value: savePct, label: `${t('insights.ui.chart.save_rate')} ${savePct.toFixed(1)}%` } : undefined,
          undefined,
          true,
        );
      }
      const items = buckets.map((s) => {
        const usd = num(s.usd);
        const saved = num(s.cache_saved_usd);
        const gross = Math.max(num(s.gross_usd), usd + saved);
        const pct = gross > 0 ? (saved / gross) * 100 : 0;
        return {
          label: formatBucketLabel(str(s.label)),
          primary: usd,
          secondary: saved,
          hover: {
            primaryValue: fmtUsd(usd),
            secondaryPill: saved > 0 ? `${t('insights.ui.chart.cache_saved')} ${fmtUsd(saved)} (-${Math.round(pct)}%)` : undefined,
            contextLine: `${str(s.label)} · ${t('insights.ui.chart.gross_value')} ${fmtUsd(gross)}`,
          },
        };
      });
      return renderStackedBars(items, 'var(--icon-blue)', 'var(--icon-emerald)', fmtUsdAxis);
    }

    // ─── Card 3: model_mix ───
    if (card.id === 'model_mix') {
      if (subTabId === 'evolution') {
        const rawBuckets = arr(detail.trend_buckets).filter((b) => !Boolean(b.is_empty));
        const buckets = rawBuckets.slice(-16);
        const trendModels = Array.isArray(detail.trend_models) ? (detail.trend_models as string[]).slice(0, 4) : [];
        const labelMap = (detail.trend_model_labels as Record<string, string> | undefined) ?? {};
        const labels = buckets.map((b) => formatBucketLabel(str(b.label)));
        const seriesList: Array<{ name: string; color: string; values: number[] }> = trendModels.map((key, idx) => ({
          name: labelMap[key] || key,
          color: CHART_PALETTE[idx % (CHART_PALETTE.length - 1)],
          values: buckets.map((b) => {
            const shares = (b.shares as Record<string, unknown> | undefined) ?? {};
            return Math.max(0, Math.min(100, num(shares[key])));
          }),
        }));
        const otherVals = buckets.map((b) => {
          const shares = (b.shares as Record<string, unknown> | undefined) ?? {};
          const explicitOther = optNum(shares.__other__);
          if (explicitOther !== null) return Math.max(0, explicitOther);
          const sum = trendModels.reduce((acc, k) => acc + Math.max(0, num(shares[k])), 0);
          return Math.max(0, 100 - sum);
        });
        if (Boolean(detail.has_other_trend_series) || Math.max(0, ...otherVals) > 1.5) {
          seriesList.push({
            name: t('insights.ui.chart.other_models'),
            color: 'var(--icon-slate)',
            values: otherVals,
          });
        }
        const hovers: HoverPayload[] = buckets.map((b, bIdx) => {
          const ranked = seriesList
            .map((s) => ({ name: s.name, share: s.values[bIdx] ?? 0 }))
            .filter((x) => x.share > 0.4)
            .sort((a, b2) => b2.share - a.share);
          const top = ranked[0];
          const breakdown = ranked.slice(0, 3).map((r) => `${r.name} ${Math.round(r.share)}%`);
          return {
            primaryValue: top?.name || card.headline_value || '—',
            secondaryPill: top ? `${top.share.toFixed(1)}%` : undefined,
            contextLine: `${str(b.label)} · ${breakdown.join(' · ')}`,
          };
        });
        return renderStackedArea(labels, seriesList, hovers);
      }

      const models = arr(detail.top_models).slice(0, 5);
      const deepPct = optNum(detail.deep_thinking_share_pct);
      const handoffs = Array.isArray(detail.handoff_pairs) ? (detail.handoff_pairs as ModelHandoffPair[]).slice(0, 2) : [];
      return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {renderHorizontalBars(
            models.map((m, idx) => {
              const name = str(m.display_name || m.model);
              const share = num(m.share_pct);
              const reqs = num(m.requests);
              const usd = num(m.usd);
              const avgTok = reqs > 0 ? num(m.tokens) / reqs : 0;
              return {
                label: name,
                sharePct: share,
                rightText: `${share.toFixed(1)}% · ${t('insights.ui.chart.calls_unit', { count: reqs })}`,
                tint: CHART_PALETTE[idx % (CHART_PALETTE.length - 1)],
                hover: {
                  primaryValue: `${share.toFixed(1)}%`,
                  secondaryPill: name,
                  contextLine: `${t('insights.ui.chart.calls_unit', { count: reqs })} · ${fmtTokens(avgTok)}/call${usd > 0 ? ` · ${fmtUsd(usd)}` : ''}`,
                },
              };
            }),
            undefined,
            deepPct !== null
              ? {
                  leftLabel: `${t('insights.ui.chart.deep_effort')} ${Math.round(deepPct)}%`,
                  rightLabel: `${t('insights.ui.chart.standard_effort')} ${Math.round(Math.max(0, 100 - deepPct))}%`,
                  leftPct: deepPct,
                }
              : undefined,
          )}
          {handoffs.length > 0 && (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '2px 8px 0', flexWrap: 'wrap' }}>
              <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-secondary)' }}>
                {t('insights.ui.chart.handoff_heading')}
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                {handoffs.map((h, i) => (
                  <span key={i} className="gb-pill tabular" style={{ background: 'var(--subcard)', border: '0.5px solid var(--border)', color: 'var(--text)' }}>
                    {h.from_display_name} → {h.to_display_name} · {h.count}×
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      );
    }

    // ─── Card 4: cache_hit ───
    if (card.id === 'cache_hit') {
      if (subTabId === 'model_compare') {
        const models = arr(detail.by_model).slice(0, 5);
        return renderHorizontalBars(
          models.map((m) => {
            const name = str(m.display_name || m.model);
            const rate = Math.max(0, Math.min(100, num(m.hit_rate_pct)));
            const writePct = Math.max(0, Math.min(100 - rate, num(m.write_share_pct)));
            const cached = num(m.cached_tokens);
            const reqs = num(m.requests);
            return {
              label: name,
              sharePct: rate,
              rightText: `${rate.toFixed(1)}%`,
              tint: rate >= 75 ? 'var(--icon-teal)' : 'var(--icon-amber)',
              segments:
                writePct > 0
                  ? [
                      { pct: rate, color: rate >= 75 ? 'var(--icon-teal)' : 'var(--icon-amber)' },
                      { pct: writePct, color: 'var(--icon-amber)', opacity: 0.55 },
                    ]
                  : undefined,
              hover: {
                primaryValue: `${rate.toFixed(1)}%`,
                secondaryPill: name,
                contextLine: [
                  cached > 0 ? fmtTokens(cached) : '',
                  reqs > 0 ? t('insights.ui.chart.calls_unit', { count: reqs }) : '',
                  rate >= 75 ? t('insights.ui.chart.healthy_zone') : t('insights.ui.chart.baseline_75'),
                ]
                  .filter(Boolean)
                  .join(' · '),
              },
            };
          }),
          { pct: 75, label: t('insights.ui.chart.baseline_75') },
        );
      }

      if (subTabId === 'prompt_size') {
        const psBuckets = arr(detail.prompt_size_buckets);
        const tints = ['var(--icon-slate)', 'var(--icon-blue)', 'var(--icon-teal)', 'var(--icon-purple)'];
        return renderDistributionBars(
          psBuckets.map((b, idx) => {
            const id = str(b.id);
            const lbl = PROMPT_SIZE_LABELS[id] || id;
            const share = num(b.share_pct);
            const reqs = num(b.requests);
            return {
              label: lbl,
              valuePct: share,
              topText: `${share.toFixed(1)}%`,
              tint: tints[idx % tints.length],
              hover: {
                primaryValue: `${share.toFixed(1)}%`,
                secondaryPill: t('insights.ui.chart.calls_unit', { count: reqs }),
                contextLine: `${lbl}${num(b.tokens) > 0 ? ` · ${fmtTokens(num(b.tokens))}` : ''}`,
              },
            };
          }),
        );
      }

      const buckets = arr(detail.buckets);
      const pts = buckets.map((s) => {
        const rate = num(s.hit_rate_pct);
        const cached = num(s.cached_tokens);
        return {
          label: formatBucketLabel(str(s.label)),
          value: rate,
          hover: {
            primaryValue: `${rate.toFixed(1)}%`,
            secondaryPill: cached > 0 ? `${t('insights.ui.micro.cached_read')} ${fmtTokens(cached)}` : undefined,
            contextLine: `${str(s.label)} · ${rate >= 75 ? t('insights.ui.chart.healthy_zone') : t('insights.ui.chart.baseline_75')}`,
          },
        };
      });
      const minRate = pts.length > 0 ? Math.min(...pts.map((p) => p.value)) : 0;
      const adaptiveMin = minRate >= 50 ? 50 : 0;
      return renderLine(
        pts,
        'var(--icon-teal)',
        (v) => `${Math.round(v)}%`,
        { value: 75, label: t('insights.ui.chart.baseline_75') },
        75,
        true,
        adaptiveMin,
      );
    }

    // ─── Card 5: coding_rhythm ───
    if (card.id === 'coding_rhythm') {
      const matrix = Array.isArray(detail.heatmap_requests) ? (detail.heatmap_requests as number[][]) : null;
      if (subTabId === 'heatmap' && matrix && matrix.length === 7) {
        const weekdayLabels = [
          t('insights.ui.chart.weekday_mon'),
          t('insights.ui.chart.weekday_tue'),
          t('insights.ui.chart.weekday_wed'),
          t('insights.ui.chart.weekday_thu'),
          t('insights.ui.chart.weekday_fri'),
          t('insights.ui.chart.weekday_sat'),
          t('insights.ui.chart.weekday_sun'),
        ];
        const positives = matrix
          .flat()
          .map((n) => num(n))
          .filter((n) => n > 0)
          .sort((a, b) => a - b);
        const hourTicks = [0, 4, 8, 12, 16, 20, 23];

        return (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: '2px 2px' }}>
            {MONDAY_FIRST_INDICES.map((rawDayIdx, displayIdx) => {
              const row = matrix[rawDayIdx] ?? [];
              const dayName = weekdayLabels[displayIdx];
              return (
                <div key={rawDayIdx} style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                  <span style={{ width: 32, fontSize: 10, color: 'var(--text-tertiary)', flexShrink: 0 }}>{dayName}</span>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(24, 1fr)', gap: 2.5, flex: 1 }}>
                    {Array.from({ length: 24 }, (_, h) => {
                      const count = num(row[h]);
                      const lvl = computeQuantileLevel(count, positives);
                      const cellKey = `${rawDayIdx}-${h}`;
                      const isHov = hoverCell === cellKey;
                      return (
                        <div
                          key={h}
                          onMouseEnter={() => {
                            setHoverCell(cellKey);
                            onHoverChange({
                              primaryValue: String(count),
                              secondaryPill: t('insights.ui.chart.calls_unit', { count }),
                              contextLine: `${dayName} ${String(h).padStart(2, '0')}:00–${String((h + 1) % 24).padStart(2, '0')}:00`,
                            });
                          }}
                          onMouseLeave={() => {
                            setHoverCell(null);
                            onHoverChange(null);
                          }}
                          style={{
                            height: 17,
                            borderRadius: 3.5,
                            background: lvl > 0 ? 'var(--icon-blue)' : 'var(--track)',
                            opacity: HEATMAP_OPACITIES[lvl],
                            outline: isHov ? '1.5px solid var(--text)' : 'none',
                            outlineOffset: -0.5,
                            cursor: 'pointer',
                          }}
                        />
                      );
                    })}
                  </div>
                </div>
              );
            })}
            {/* Bottom Hour Ticks */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 5, marginTop: 2 }}>
              <span style={{ width: 32, flexShrink: 0 }} />
              <div style={{ position: 'relative', flex: 1, height: 13 }}>
                {hourTicks.map((hr) => (
                  <span
                    key={hr}
                    className="tabular"
                    style={{
                      position: 'absolute',
                      left: `${((hr + 0.5) / 24) * 100}%`,
                      transform: hr === 0 ? 'none' : hr === 23 ? 'translateX(-100%)' : 'translateX(-50%)',
                      fontSize: 9.5,
                      color: 'var(--text-tertiary)',
                    }}
                  >
                    {String(hr).padStart(2, '0')}
                  </span>
                ))}
              </div>
            </div>
          </div>
        );
      }

      if (subTabId === 'activity_calendar') {
        const daily = arr(detail.daily);
        if (daily.length === 0) return renderEmpty();
        const byDate = new Map<string, { requests: number; tokens: number }>();
        const positives: number[] = [];
        for (const item of daily) {
          const d = str(item.date);
          const reqs = num(item.requests);
          if (d) {
            byDate.set(d, { requests: reqs, tokens: num(item.tokens) });
            if (reqs > 0) positives.push(reqs);
          }
        }
        positives.sort((a, b) => a - b);

        // Build last 16 weeks (Monday-first grid) ending at latest date in daily[]
        const lastIso = str(daily[daily.length - 1]?.date);
        const endDate = lastIso ? new Date(`${lastIso}T00:00:00`) : new Date();
        const weeksCount = 16;
        const endDowMon = (endDate.getDay() + 6) % 7; // Mon=0..Sun=6
        const totalCells = weeksCount * 7;
        const gridStart = new Date(endDate);
        gridStart.setDate(endDate.getDate() - (totalCells - 1 - (6 - endDowMon)));

        const weekdayLabels = [
          t('insights.ui.chart.weekday_mon'),
          t('insights.ui.chart.weekday_tue'),
          t('insights.ui.chart.weekday_wed'),
          t('insights.ui.chart.weekday_thu'),
          t('insights.ui.chart.weekday_fri'),
          t('insights.ui.chart.weekday_sat'),
          t('insights.ui.chart.weekday_sun'),
        ];

        const cellsByRow: Array<Array<{ iso: string; requests: number; tokens: number; future: boolean }>> =
          Array.from({ length: 7 }, () => []);
        for (let w = 0; w < weeksCount; w++) {
          for (let r = 0; r < 7; r++) {
            const d = new Date(gridStart);
            d.setDate(gridStart.getDate() + w * 7 + r);
            const y = d.getFullYear();
            const m = String(d.getMonth() + 1).padStart(2, '0');
            const dd = String(d.getDate()).padStart(2, '0');
            const iso = `${y}-${m}-${dd}`;
            const rec = byDate.get(iso);
            cellsByRow[r].push({
              iso,
              requests: rec?.requests ?? 0,
              tokens: rec?.tokens ?? 0,
              future: d.getTime() > endDate.getTime(),
            });
          }
        }

        return (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: '4px 2px' }}>
            {cellsByRow.map((row, rIdx) => (
              <div key={rIdx} style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                <span style={{ width: 32, fontSize: 10, color: 'var(--text-tertiary)', flexShrink: 0 }}>
                  {rIdx % 2 === 0 ? weekdayLabels[rIdx] : ''}
                </span>
                <div style={{ display: 'grid', gridTemplateColumns: `repeat(${weeksCount}, 1fr)`, gap: 3, flex: 1 }}>
                  {row.map((cell) => {
                    const lvl = cell.future ? 0 : computeQuantileLevel(cell.requests, positives);
                    const isHov = hoverCell === cell.iso;
                    return (
                      <div
                        key={cell.iso}
                        onMouseEnter={() => {
                          if (cell.future) return;
                          setHoverCell(cell.iso);
                          onHoverChange({
                            primaryValue: String(cell.requests),
                            secondaryPill: t('insights.ui.chart.calls_unit', { count: cell.requests }),
                            contextLine: `${cell.iso}${cell.tokens > 0 ? ` · ${fmtTokens(cell.tokens)} Tokens` : ''}`,
                          });
                        }}
                        onMouseLeave={() => {
                          setHoverCell(null);
                          onHoverChange(null);
                        }}
                        style={{
                          height: 17,
                          borderRadius: 3.5,
                          background: cell.future ? 'transparent' : lvl > 0 ? 'var(--icon-blue)' : 'var(--track)',
                          opacity: cell.future ? 0 : HEATMAP_OPACITIES[lvl],
                          outline: isHov ? '1.5px solid var(--text)' : 'none',
                          outlineOffset: -0.5,
                          cursor: cell.future ? 'default' : 'pointer',
                        }}
                      />
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        );
      }

      const hourly = Array.isArray(detail.hourly_requests) ? (detail.hourly_requests as number[]) : [];
      const peakHr = optNum(detail.peak_hour);
      const peakSet = new Set<number>();
      if (peakHr !== null && peakHr >= 0) {
        hourly.forEach((v, hr) => {
          if (num(v) > 0) {
            const dist = Math.min(Math.abs(hr - peakHr), 24 - Math.abs(hr - peakHr));
            if (dist <= 1) peakSet.add(hr);
          }
        });
      }
      return renderBars(
        hourly.map((v, hr) => {
          const count = Math.round(num(v));
          return {
            label: String(hr).padStart(2, '0'),
            value: num(v),
            hover: {
              primaryValue: String(count),
              secondaryPill: t('insights.ui.chart.calls_unit', { count }),
              contextLine: `${String(hr).padStart(2, '0')}:00–${String((hr + 1) % 24).padStart(2, '0')}:00`,
            },
          };
        }),
        'var(--icon-blue)',
        (v) => (v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(Math.round(v))),
        peakSet,
      );
    }

    // ─── Card 6: token_velocity ───
    if (card.id === 'token_velocity') {
      const customEmpty = card.summary_line || emptyLabel;
      if (subTabId === 'model_speed') {
        const models = arr(detail.by_model).filter((m) => optNum(m.avg_tps) !== null).slice(0, 5);
        if (models.length === 0) return renderEmpty(customEmpty);
        const maxTps = Math.max(1, ...models.map((m) => num(m.avg_tps)));
        const alphas = [100, 78, 60, 46, 36];
        return renderHorizontalBars(
          models.map((m, idx) => {
            const name = str(m.display_name || m.model);
            const tps = num(m.avg_tps);
            const ttft = optNum(m.median_ttft_sec);
            const p90 = optNum(m.p90_ttft_sec);
            const pct = alphas[Math.min(idx, alphas.length - 1)];
            return {
              label: name,
              sharePct: (tps / maxTps) * 100,
              rightText: ttft !== null ? `${tps.toFixed(1)} tok/s · P50 ${ttft.toFixed(2)}s` : `${tps.toFixed(1)} tok/s`,
              tint: `color-mix(in srgb, var(--icon-amber) ${pct}%, transparent)`,
              hover: {
                primaryValue: tps.toFixed(1),
                secondaryPill: 'tok/s',
                contextLine: [
                  name,
                  ttft !== null ? `${t('insights.ui.chart.ttft_median')} ${ttft.toFixed(2)}s` : '',
                  p90 !== null ? `${t('insights.ui.chart.ttft_p90')} ${p90.toFixed(2)}s` : '',
                ]
                  .filter(Boolean)
                  .join(' · '),
              },
            };
          }),
        );
      }

      if (subTabId === 'effort_tax') {
        const efforts = arr(detail.by_effort).filter(
          (e) => optNum(e.median_ttft_sec) !== null || optNum(e.avg_tps) !== null,
        );
        if (efforts.length === 0) return renderEmpty(customEmpty);
        const maxTtft = Math.max(0.1, ...efforts.map((e) => Math.max(num(e.median_ttft_sec), num(e.p90_ttft_sec))));
        return renderHorizontalBars(
          efforts.map((e) => {
            const isDeep = str(e.group) === 'deep';
            const label = isDeep ? t('insights.ui.chart.deep_effort') : t('insights.ui.chart.standard_effort');
            const p50 = optNum(e.median_ttft_sec);
            const p90 = optNum(e.p90_ttft_sec);
            const tps = optNum(e.avg_tps);
            const primaryMetric = p50 ?? 0;
            return {
              label,
              sharePct: p50 !== null ? (primaryMetric / maxTtft) * 100 : 10,
              rightText: [
                p50 !== null ? `P50 ${p50.toFixed(2)}s` : '',
                p90 !== null ? `P90 ${p90.toFixed(2)}s` : '',
                tps !== null ? `${tps.toFixed(1)} tok/s` : '',
              ]
                .filter(Boolean)
                .join(' · '),
              tint: isDeep ? 'var(--icon-purple)' : 'var(--icon-blue)',
              hover: {
                primaryValue: p50 !== null ? `${p50.toFixed(2)}s` : tps !== null ? `${tps.toFixed(1)} tok/s` : '—',
                secondaryPill: label,
                contextLine: [
                  t('insights.ui.chart.calls_unit', { count: num(e.requests) }),
                  p90 !== null ? `${t('insights.ui.chart.ttft_p90')} ${p90.toFixed(2)}s` : '',
                  tps !== null ? `${tps.toFixed(1)} tok/s` : '',
                ]
                  .filter(Boolean)
                  .join(' · '),
              },
            };
          }),
        );
      }

      const isTtft = subTabId === 'ttft_trend';
      const buckets = arr(detail.buckets);
      const pts = buckets
        .map((b) => ({
          rawLabel: str(b.label),
          val: optNum(b[isTtft ? 'median_ttft_sec' : 'avg_tps']),
          p90: optNum(b.p90_ttft_sec),
        }))
        .filter((item): item is { rawLabel: string; val: number; p90: number | null } => item.val !== null)
        .map((item) => ({
          label: formatBucketLabel(item.rawLabel),
          value: item.val,
          hover: {
            primaryValue: isTtft ? `${item.val.toFixed(2)}s` : item.val.toFixed(1),
            secondaryPill: isTtft ? t('insights.ui.chart.ttft_median') : 'tok/s',
            contextLine: isTtft
              ? `${item.rawLabel} · ${t('insights.ui.chart.ttft_median')} ${item.val.toFixed(2)}s${item.p90 !== null ? ` · ${t('insights.ui.chart.ttft_p90')} ${item.p90.toFixed(2)}s` : ''}`
              : `${item.rawLabel} · ${t('insights.ui.chart.throughput_tps')}`,
          },
        }));
      const avgTps = optNum(detail.avg_tps);
      const medTtft = optNum(detail.median_ttft_sec);
      return renderLine(
        pts,
        isTtft ? 'var(--icon-amber)' : 'var(--icon-blue)',
        (v) => (isTtft ? `${v.toFixed(1)}s` : `${Math.round(v)}`),
        isTtft
          ? medTtft !== null && medTtft > 0
            ? { value: medTtft, label: `${t('insights.ui.chart.ttft_median')} ${medTtft.toFixed(2)}s` }
            : undefined
          : avgTps !== null && avgTps > 0
          ? { value: avgTps, label: t('insights.ui.chart.pool_avg', { avg: `${avgTps.toFixed(1)}` }) }
          : undefined,
        undefined,
        false,
        0,
        customEmpty,
      );
    }

    // ─── Card 7: session_depth ───
    if (card.id === 'session_depth') {
      if (subTabId === 'depth_by_model') {
        const models = arr(detail.by_model).slice(0, 5);
        if (models.length === 0) return renderEmpty();
        const maxMed = Math.max(1, ...models.map((m) => Math.max(num(m.median_turns), num(m.avg_turns))));
        const ramp = [96, 78, 62, 48, 36];
        return renderHorizontalBars(
          models.map((m, idx) => {
            const name = str(m.display_name || m.model);
            const med = num(m.median_turns, num(m.avg_turns));
            const p90 = num(m.p90_turns);
            const sess = num(m.sessions);
            return {
              label: name,
              sharePct: (med / maxMed) * 100,
              rightText: `${t('insights.ui.chart.steps_unit', { count: med })} · ${t('insights.ui.chart.sessions_unit', { count: sess })}`,
              tint: `color-mix(in srgb, var(--icon-purple) ${ramp[idx % ramp.length]}%, transparent)`,
              hover: {
                primaryValue: t('insights.ui.chart.steps_unit', { count: med }),
                secondaryPill: name,
                contextLine: `${t('insights.ui.chart.sessions_unit', { count: sess })}${p90 > 0 ? ` · P90 ${t('insights.ui.chart.steps_unit', { count: p90 })}` : ''}`,
              },
            };
          }),
        );
      }

      const dist = arr(detail.distribution);
      if (dist.length === 0) return renderEmpty();
      const ramp = [32, 54, 76, 96];
      const env = (detail.environment_share as Record<string, unknown> | undefined) ?? {};
      const localPct = num(env.local_share_pct, 100);
      const sshPct = num(env.ssh_share_pct, 0);
      const activeSsh = Boolean(env.has_ssh) && sshPct > 0.05;
      return renderDistributionBars(
        dist.map((d, idx) => {
          const label = str(d.label) || str(d.id);
          const rangeLbl = str(d.range_label);
          const title = rangeLbl && !label.includes(rangeLbl) ? `${label} (${rangeLbl})` : label;
          const share = num(d.share_pct);
          const count = num(d.sessions);
          const pct = ramp[Math.min(idx, ramp.length - 1)];
          return {
            label: title,
            valuePct: share,
            topText: `${share.toFixed(1)}%`,
            tint: `color-mix(in srgb, var(--icon-purple) ${pct}%, transparent)`,
            hover: {
              primaryValue: `${share.toFixed(1)}%`,
              secondaryPill: t('insights.ui.chart.sessions_unit', { count }),
              contextLine: title,
            },
          };
        }),
        activeSsh
          ? {
              leftLabel: `${t('insights.ui.micro.local')} ${Math.round(localPct)}%`,
              rightLabel: `${t('insights.ui.micro.ssh_remote')} ${Math.round(sshPct)}%`,
              leftPct: localPct,
              rightColor: 'var(--icon-purple)',
            }
          : undefined,
      );
    }

    // ─── Card 8: dev_profile (5-axis orthogonal radar) ───
    const dims = arr(detail.dimensions).slice(0, 5);
    return renderRadarProfile(
      dims.map((d, idx) => {
        const label = str(d.label);
        const shortLabel = str(d.axis_short_label) || label;
        const score = num(d.score_pct);
        const valLbl = str(d.value_label);
        const detailTxt = str(d.detail);
        return {
          label,
          shortLabel,
          scorePct: score,
          valueText: valLbl,
          detail: detailTxt,
          tint: RADAR_PALETTE[idx % RADAR_PALETTE.length],
          hover: {
            primaryValue: valLbl || `${Math.round(score)}%`,
            secondaryPill: label,
            contextLine: detailTxt,
          },
        };
      }),
    );
  }, [card, detail, subMode, subTabId, emptyLabel, t, hoverIdx, hoverCell, onHoverChange]);

  return <div>{content}</div>;
}

export function InsightDetailModal({
  open,
  card,
  range,
  accountId,
  environmentId,
  scopeLabel,
  onClose,
}: Props) {
  const { t, locale, isDark } = useAppShell();
  const { showToast } = useAppActions();

  const [subMode, setSubMode] = useState(0);
  const [hoverPayload, setHoverPayload] = useState<HoverPayload | null>(null);
  const [infoOpen, setInfoOpen] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [exporting, setExporting] = useState<'png' | 'pdf' | 'copy' | null>(null);
  const [justCopied, setJustCopied] = useState(false);
  const exportMenuRef = useRef<HTMLDivElement | null>(null);
  const infoRef = useRef<HTMLDivElement | null>(null);

  const subTabs = useMemo<SubTabSpec[]>(() => {
    if (!card) return [];
    const detail = card.data ?? {};
    if (card.id === 'quota_value') {
      const series = arr(detail.series);
      if (series.length > 1) {
        const names = series.map((s) => `${str(s.pool_display_name, 'Pool')} · ${str(s.window_kind)}`);
        const hasDup = new Set(names).size < names.length;
        return series.map((s, idx) => {
          const tier = str(s.subscription_tier).trim();
          const pool = str(s.pool_display_name, 'Pool');
          const win = str(s.window_kind);
          const label = tier && (hasDup || tier.toUpperCase() !== 'FREE')
            ? `${tier} · ${pool} · ${win}`
            : `${pool} · ${win}`;
          const id = str(s.series_id) || `${str(s.pool_key, 'pool')}-${win}-${tier || 'std'}-${idx}`;
          return { id, label };
        });
      }
      return [];
    }
    if (card.id === 'compute_value') {
      const cb = detail.cost_breakdown as ComputeCostBreakdown | undefined;
      const tabs: SubTabSpec[] = [{ id: 'bill_compare', label: t('insights.ui.sub.bill_compare') }];
      if (cb?.has_breakdown) {
        tabs.push({ id: 'cost_breakdown', label: t('insights.ui.sub.cost_breakdown') });
      }
      tabs.push({ id: 'save_rate', label: t('insights.ui.sub.save_rate') });
      return tabs;
    }
    if (card.id === 'model_mix') {
      return [
        { id: 'evolution', label: t('insights.ui.sub.evolution') },
        { id: 'models_and_effort', label: t('insights.ui.sub.models_and_effort') },
      ];
    }
    if (card.id === 'cache_hit') {
      const tabs: SubTabSpec[] = [
        { id: 'stability_trend', label: t('insights.ui.sub.stability_trend') },
        { id: 'model_compare', label: t('insights.ui.sub.model_compare') },
      ];
      if (arr(detail.prompt_size_buckets).length > 0) {
        tabs.push({ id: 'prompt_size', label: t('insights.ui.sub.prompt_size') });
      }
      return tabs;
    }
    if (card.id === 'coding_rhythm') {
      const tabs: SubTabSpec[] = [
        { id: 'heatmap', label: t('insights.ui.sub.heatmap') },
        { id: 'hourly', label: t('insights.ui.sub.hourly') },
      ];
      if (arr(detail.daily).length > 0) {
        tabs.push({ id: 'activity_calendar', label: t('insights.ui.sub.activity_calendar') });
      }
      return tabs;
    }
    if (card.id === 'session_depth') {
      if (arr(detail.by_model).length > 0) {
        return [
          { id: 'depth_distribution', label: t('insights.ui.sub.depth_distribution') },
          { id: 'depth_by_model', label: t('insights.ui.sub.depth_by_model') },
        ];
      }
      return [];
    }
    if (card.id === 'token_velocity') {
      const tabs: SubTabSpec[] = [
        { id: 'model_speed', label: t('insights.ui.sub.model_speed') },
        { id: 'speed_trend', label: t('insights.ui.sub.speed_trend') },
        { id: 'ttft_trend', label: t('insights.ui.sub.ttft_trend') },
      ];
      if (arr(detail.by_effort).length >= 2) {
        tabs.push({ id: 'effort_tax', label: t('insights.ui.sub.effort_tax') });
      }
      return tabs;
    }
    return [];
  }, [card, t]);

  useEffect(() => {
    const defaultSub =
      card?.id === 'model_mix' && Number(card.data?.default_sub_mode) === 1 ? 1 : 0;
    setSubMode(defaultSub);
    setHoverPayload(null);
    setInfoOpen(false);
    setExportMenuOpen(false);
    setJustCopied(false);
  }, [card?.id, card?.data?.default_sub_mode, open]);

  // Clamp subMode if subTabs shrink on scope/language refresh
  const safeSubMode = subTabs.length > 0 ? Math.min(subMode, subTabs.length - 1) : 0;
  const activeSubTabId = subTabs[safeSubMode]?.id ?? '';

  // Close popovers on outside click
  useEffect(() => {
    if (!exportMenuOpen && !infoOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (exportMenuOpen && exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setExportMenuOpen(false);
      }
      if (infoOpen && infoRef.current && !infoRef.current.contains(e.target as Node)) {
        setInfoOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [exportMenuOpen, infoOpen]);

  const layeredStateRef = useRef({ open, infoOpen, exportMenuOpen });
  layeredStateRef.current = { open, infoOpen, exportMenuOpen };

  // Layered Escape handling (capture phase, registered at mount so it always precedes Modal's window listener)
  useEffect(() => {
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const st = layeredStateRef.current;
      if (!st.open || (!st.infoOpen && !st.exportMenuOpen)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (st.exportMenuOpen) setExportMenuOpen(false);
      else if (st.infoOpen) setInfoOpen(false);
    };
    window.addEventListener('keydown', onKeyCapture, true);
    return () => window.removeEventListener('keydown', onKeyCapture, true);
  }, []);

  // Active quota series summary when switching sub-pools
  const activeQuotaSummary = useMemo<QuotaValueSeriesSummary | null>(() => {
    if (!card || card.id !== 'quota_value') return null;
    const summaries = Array.isArray(card.data?.series_summaries)
      ? (card.data.series_summaries as QuotaValueSeriesSummary[])
      : [];
    if (summaries[safeSubMode]) return summaries[safeSubMode];
    const seriesList = Array.isArray(card.data?.series)
      ? (card.data.series as QuotaValueSeriesSummary[])
      : [];
    return seriesList[safeSubMode] ?? null;
  }, [card, safeSubMode]);

  const activeMetrics = useMemo<InsightMetricPill[]>(() => {
    if (!card) return [];
    if (card.id === 'quota_value' && activeQuotaSummary?.metrics && activeQuotaSummary.metrics.length > 0) {
      return activeQuotaSummary.metrics;
    }
    return Array.isArray(card.metrics) ? card.metrics : [];
  }, [card, activeQuotaSummary]);

  const restingHero = useMemo<{
    primary: string;
    pill: string;
    legend: string;
    legendItems?: LegendItem[];
    isHeatmapScale?: boolean;
  }>(() => {
    if (!card) return { primary: '—', pill: '', legend: '' };
    const d = card.data ?? {};

    if (card.id === 'quota_value') {
      const status = str(d.status, 'empty');
      if (status !== 'ready') {
        const valid = num(d.valid_cycle_count, 0);
        return {
          primary: `${valid} / 2`,
          pill: t('insights.ui.status.collecting'),
          legend: card.summary_line || t('insights.ui.quota.calibration_title'),
        };
      }
      const primaryVal = activeQuotaSummary?.headline_value || card.headline_value || '—';
      const pillVal = activeQuotaSummary?.headline_unit || activeQuotaSummary?.badge || card.headline_unit || '';
      return {
        primary: primaryVal,
        pill: pillVal,
        legend: '',
        legendItems: [
          { label: t('insights.ui.chart.net_spend'), color: 'var(--icon-blue)' },
          { label: t('insights.ui.chart.rough_estimate'), color: 'var(--icon-amber)', hollow: true },
        ],
      };
    }

    if (card.id === 'compute_value') {
      const savePct = num(d.cache_save_pct);
      if (activeSubTabId === 'save_rate') {
        return {
          primary: savePct > 0 ? `${savePct.toFixed(1)}%` : '—',
          pill: card.headline_unit || '',
          legend: t('insights.ui.chart.save_rate'),
        };
      }
      if (activeSubTabId === 'cost_breakdown') {
        return {
          primary: card.headline_value || '—',
          pill: card.headline_unit || '',
          legend: '',
          legendItems: [
            { label: t('insights.ui.micro.output_tokens'), color: 'var(--icon-indigo)' },
            { label: t('insights.ui.micro.uncached_input'), color: 'var(--icon-blue)' },
            { label: t('insights.ui.micro.cache_write'), color: 'var(--icon-amber)' },
            { label: t('insights.ui.micro.cached_read'), color: 'var(--icon-teal)' },
          ],
        };
      }
      const pill =
        savePct > 0 && card.headline_unit
          ? `${card.headline_unit} · -${savePct.toFixed(1)}%`
          : card.headline_unit || '';
      return {
        primary: card.headline_value || '—',
        pill,
        legend: '',
        legendItems: [
          { label: t('insights.ui.chart.net_spend'), color: 'var(--icon-blue)' },
          { label: t('insights.ui.chart.cache_saved'), color: 'var(--icon-emerald)' },
        ],
      };
    }

    if (card.id === 'model_mix') {
      if (activeSubTabId === 'evolution') {
        const trendModels = Array.isArray(d.trend_models) ? (d.trend_models as string[]).slice(0, 4) : [];
        const labelMap = (d.trend_model_labels as Record<string, string> | undefined) ?? {};
        const items: LegendItem[] = trendModels.map((key, idx) => ({
          label: labelMap[key] || key,
          color: CHART_PALETTE[idx % (CHART_PALETTE.length - 1)],
        }));
        const buckets = arr(d.trend_buckets).filter((b) => !Boolean(b.is_empty));
        const hasOther =
          Boolean(d.has_other_trend_series) ||
          buckets.some((b) => {
            const shares = (b.shares as Record<string, unknown> | undefined) ?? {};
            const explicitOther = optNum(shares.__other__);
            if (explicitOther !== null) return explicitOther > 1.5;
            const sum = trendModels.reduce((acc, k) => acc + Math.max(0, num(shares[k])), 0);
            return 100 - sum > 1.5;
          });
        if (hasOther) {
          items.push({ label: t('insights.ui.chart.other_models'), color: 'var(--icon-slate)' });
        }
        return {
          primary: card.headline_value || '—',
          pill: card.headline_unit || '',
          legend: '',
          legendItems: items,
        };
      }
      return {
        primary: card.headline_value || '—',
        pill: card.headline_unit || '',
        legend: t('insights.ui.chart.model_mix_hint'),
      };
    }

    if (card.id === 'cache_hit') {
      if (activeSubTabId === 'model_compare') {
        return {
          primary: card.headline_value || '—',
          pill: card.headline_unit || '',
          legend: '',
          legendItems: [
            { label: t('insights.ui.micro.cached_read'), color: 'var(--icon-teal)' },
            { label: t('insights.ui.micro.cache_write'), color: 'var(--icon-amber)' },
            { label: t('insights.ui.chart.baseline_75'), color: 'var(--icon-emerald)' },
          ],
        };
      }
      if (activeSubTabId === 'prompt_size') {
        return {
          primary: card.headline_value || '—',
          pill: card.headline_unit || '',
          legend: t('insights.ui.sub.prompt_size'),
        };
      }
      return {
        primary: card.headline_value || '—',
        pill: card.headline_unit || '',
        legend: '',
        legendItems: [
          { label: t('insights.ui.chart.hit_rate'), color: 'var(--icon-teal)' },
          { label: t('insights.ui.chart.healthy_zone'), color: 'var(--icon-emerald)' },
        ],
      };
    }

    if (card.id === 'token_velocity') {
      const medTtft = optNum(d.median_ttft_sec);
      const p90Ttft = optNum(d.p90_ttft_sec);
      if (activeSubTabId === 'ttft_trend' && medTtft !== null) {
        return {
          primary: `${medTtft.toFixed(2)}s`,
          pill: p90Ttft !== null ? `P90 ${p90Ttft.toFixed(2)}s` : t('insights.ui.chart.ttft_median'),
          legend: '',
          legendItems: [{ label: t('insights.ui.chart.ttft_median'), color: 'var(--icon-amber)' }],
        };
      }
      if (activeSubTabId === 'effort_tax') {
        return {
          primary: medTtft !== null ? `${medTtft.toFixed(2)}s` : card.headline_value || '—',
          pill: card.headline_unit || '',
          legend: '',
          legendItems: [
            { label: t('insights.ui.chart.standard_effort'), color: 'var(--icon-blue)' },
            { label: t('insights.ui.chart.deep_effort'), color: 'var(--icon-purple)' },
          ],
        };
      }
      return {
        primary: card.headline_value || '—',
        pill: card.headline_unit || '',
        legend: '',
        legendItems: [
          {
            label: t('insights.ui.chart.throughput_tps'),
            color: activeSubTabId === 'speed_trend' ? 'var(--icon-blue)' : 'var(--icon-amber)',
          },
        ],
      };
    }

    if (card.id === 'coding_rhythm') {
      const wdPct = optNum(d.weekday_share_pct);
      const wePct = optNum(d.weekend_share_pct);
      const splitText =
        wdPct !== null && wePct !== null && wdPct + wePct > 0
          ? t('insights.ui.chart.weekday_vs_weekend', {
              weekday: Math.round(wdPct),
              weekend: Math.round(wePct),
            })
          : '';
      if (activeSubTabId === 'heatmap' || activeSubTabId === 'activity_calendar') {
        return {
          primary: card.headline_value || '—',
          pill: card.badge || '',
          legend: splitText,
          isHeatmapScale: true,
        };
      }
      return {
        primary: card.headline_value || '—',
        pill: card.badge || '',
        legend: splitText || t('insights.ui.sub.hourly'),
      };
    }

    if (card.id === 'session_depth') {
      return {
        primary: card.headline_value || '—',
        pill: card.headline_unit || '',
        legend: '',
        legendItems: [
          {
            label:
              activeSubTabId === 'depth_by_model'
                ? t('insights.ui.sub.depth_by_model')
                : t('insights.ui.sub.depth_distribution'),
            color: 'var(--icon-purple)',
          },
        ],
      };
    }

    if (card.id === 'dev_profile') {
      const isCalibrating = d.status === 'calibrating';
      return {
        primary: card.headline_value || '—',
        pill: isCalibrating ? t('insights.ui.status.calibrating') : card.badge || '',
        legend: str(d.archetype_tagline) || card.summary_line || '',
      };
    }

    return {
      primary: card.headline_value || '—',
      pill: card.headline_unit || '',
      legend: card.subtitle || '',
    };
  }, [card, activeSubTabId, activeQuotaSummary, t]);

  const cardTone = useMemo(() => {
    if (!card) return CARD_TONE.compute_value;
    const isWarn =
      (card.id === 'quota_value' && card.data?.status === 'collecting') ||
      (card.id === 'dev_profile' && card.data?.status === 'calibrating');
    if (isWarn) {
      return { color: 'var(--warning)', bg: 'var(--warning-soft)', border: 'var(--warning-border)' };
    }
    return CARD_TONE[card.id] ?? CARD_TONE.quota_value;
  }, [card]);

  const activePrimary = hoverPayload?.primaryValue ?? restingHero.primary;
  const activePill = hoverPayload ? hoverPayload.secondaryPill ?? '' : restingHero.pill;
  const legendItems = restingHero.legendItems;
  const activeHoverLine = hoverPayload?.contextLine ?? '';
  const activeContext = hoverPayload?.contextLine ?? (restingHero.legend || t('insights.ui.detail.hover_hint'));

  const primaryTakeaway = card?.insights?.[0] ?? null;
  const profileHighlights = useMemo<DevProfileHighlight[]>(() => {
    if (!card || card.id !== 'dev_profile') return [];
    const raw = card.data?.highlights;
    return Array.isArray(raw) ? (raw as DevProfileHighlight[]).slice(0, 3) : [];
  }, [card]);
  const profileModifiers = useMemo<DevProfileModifier[]>(() => {
    if (!card || card.id !== 'dev_profile') return [];
    const raw = card.data?.modifiers;
    return Array.isArray(raw) ? (raw as DevProfileModifier[]).slice(0, 4) : [];
  }, [card]);

  const handleExport = async (kind: 'png' | 'pdf' | 'copy') => {
    if (!card || exporting) return;
    setExportMenuOpen(false);
    setExporting(kind);
    try {
      const reply = await backendRequest<PosterSvgReply>({
        command: 'insights_poster_svg',
        kind: 'card',
        cardId: card.id,
        range,
        accountId,
        environmentId,
        theme: isDark ? 'dark' : 'light',
        showQrCode: false,
        subMode: safeSubMode,
      });
      if (!reply?.ok || !reply.svg) {
        throw new Error(reply?.error || t('insights.ui.export.err_invalid'));
      }
      const w = reply.width ?? 1200;
      const h = reply.height ?? 760;

      if (kind === 'copy') {
        await copyPosterPngToClipboard(reply.svg, w, h, locale);
        setJustCopied(true);
        showToast(t('insights.ui.export.copied'));
        window.setTimeout(() => setJustCopied(false), 1800);
        return;
      }

      const fallbackBase = `GravityBox-Insight-${card.id}-${range}`;
      const suggested = reply.suggestedFilename
        ? kind === 'pdf'
          ? reply.suggestedFilename.replace(/\.png$/i, '.pdf')
          : reply.suggestedFilename
        : `${fallbackBase}.${kind}`;

      const outcome =
        kind === 'png'
          ? await exportPosterPng({
              svg: reply.svg,
              width: w,
              height: h,
              defaultFileName: suggested,
              dialogTitle: t('insights.ui.export.png_card'),
              locale,
            })
          : await exportPosterPdf({
              pages: [{ width: w, height: h, svg: reply.svg }],
              defaultFileName: suggested,
              dialogTitle: t('insights.ui.export.pdf_card'),
              locale,
            });

      if (outcome.saved) {
        // Privacy guard: show basename only, never full local OS path
        const safeName = extractFileName(outcome.fileName || outcome.path, suggested);
        showToast(t('insights.ui.export.saved', { file: safeName }));
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setExporting(null);
    }
  };

  const showMultiAccountNotice =
    card?.id === 'quota_value' && Boolean(card.data?.multi_account_isolated);
  const showPartialPricingNotice =
    card?.id === 'compute_value' &&
    card.data?.pricing_coverage === 'partial' &&
    optNum(card.data?.priced_token_pct) !== null;

  const modalNode = (
    <Modal open={open && Boolean(card)} onClose={onClose} maxWidth={760} ariaLabelledBy="gb-insight-detail-title">
      {card && (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            flex: '1 1 auto',
            maxHeight: 'calc(100vh - 36px)',
            minHeight: 0,
            overflow: 'hidden',
          }}
        >
          {/* Fixed Header */}
          <div
            style={{
              padding: '16px 20px 12px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              flexShrink: 0,
              borderBottom: '0.5px solid var(--divider)',
            }}
          >
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <h3
                  id="gb-insight-detail-title"
                  style={{
                    margin: 0,
                    fontSize: 17.5,
                    fontWeight: 700,
                    letterSpacing: '-0.015em',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {card.title}
                </h3>
                <div ref={infoRef} style={{ position: 'relative', flexShrink: 0 }}>
                  <button
                    type="button"
                    className="gb-btn gb-btn-sm gb-btn-ghost"
                    aria-label={t('insights.ui.info.a11y')}
                    aria-expanded={infoOpen}
                    onClick={() => setInfoOpen((prev) => !prev)}
                    style={{ width: 22, height: 22, padding: 0, borderRadius: 99, color: 'var(--text-secondary)' }}
                  >
                    <Info size={13.5} />
                  </button>
                  {infoOpen && (
                    <div
                      role="dialog"
                      aria-label={t('insights.ui.info.a11y')}
                      className="gb-card"
                      style={{
                        position: 'absolute',
                        left: 0,
                        top: 'calc(100% + 6px)',
                        width: 288,
                        maxWidth: 'calc(100vw - 90px)',
                        padding: '11px 13px',
                        zIndex: 55,
                        background: 'var(--card-elevated)',
                        boxShadow: '0 10px 28px rgba(0, 0, 0, 0.20)',
                      }}
                    >
                      <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text)', marginBottom: 4 }}>
                        {t('insights.ui.info.a11y')}
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', lineHeight: 1.55 }}>
                        {resolveCardInfoText(card, t)}
                      </div>
                    </div>
                  )}
                </div>
              </div>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: 11.5,
                  color: 'var(--text-secondary)',
                  marginTop: 2,
                  flexWrap: 'wrap',
                }}
              >
                {card.subtitle && <span>{card.subtitle}</span>}
                {scopeLabel && (
                  <span style={{ color: 'var(--text-tertiary)' }}>
                    {card.subtitle ? `· ${scopeLabel}` : scopeLabel}
                  </span>
                )}
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                disabled={exporting !== null}
                onClick={() => void handleExport('copy')}
              >
                {justCopied ? <Check size={13} style={{ color: 'var(--success)' }} /> : <Copy size={13} />}
                <span>{justCopied ? t('insights.ui.export.copied') : t('insights.ui.export.copy_card')}</span>
              </button>

              <div ref={exportMenuRef} style={{ position: 'relative' }}>
                <button
                  type="button"
                  className="gb-btn gb-btn-sm"
                  disabled={exporting !== null}
                  onClick={() => setExportMenuOpen((prev) => !prev)}
                  aria-expanded={exportMenuOpen}
                  aria-haspopup="menu"
                >
                  <Download size={13} />
                  <span>{exporting === 'png' || exporting === 'pdf' ? t('insights.ui.export.generating') : t('usage.export_btn')}</span>
                  <ChevronDown size={12} style={{ opacity: 0.7 }} />
                </button>
                {exportMenuOpen && (
                  <div
                    role="menu"
                    className="gb-dropdown"
                    style={{ minWidth: 196 }}
                  >
                    <button
                      type="button"
                      role="menuitem"
                      className="gb-dropdown-item"
                      onClick={() => void handleExport('png')}
                    >
                      <ImageIcon size={13} />
                      <span>{t('insights.ui.export.png_card')}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="gb-dropdown-item"
                      onClick={() => void handleExport('pdf')}
                    >
                      <FileText size={13} />
                      <span>{t('insights.ui.export.pdf_card')}</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Scrollable Body (guarantees zero clipping at 880x580) */}
          <div
            style={{
              flex: 1,
              minHeight: 0,
              overflowY: 'auto',
              padding: '14px 20px',
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
            }}
          >
            <div className="gb-card" style={{ padding: '15px 16px', display: 'flex', flexDirection: 'column', gap: 10 }}>
              {/* Hero KPI + .gb-segmented sub-view tabs */}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                  <span className="tabular" style={{ fontSize: card.id === 'dev_profile' ? 23 : 27, fontWeight: 800, lineHeight: 1.1 }}>
                    {activePrimary}
                  </span>
                  {activePill && (
                    <span
                      className="gb-pill tabular"
                      style={{
                        background: cardTone.bg,
                        color: cardTone.color,
                        border: `0.5px solid ${cardTone.border}`,
                        fontSize: 11.5,
                        fontWeight: 600,
                      }}
                    >
                      {activePill}
                    </span>
                  )}
                </div>

                {subTabs.length > 0 && (
                  <div className="gb-segmented" role="tablist">
                    {subTabs.map((tab, idx) => {
                      const active = safeSubMode === idx;
                      return (
                        <button
                          key={tab.id}
                          type="button"
                          role="tab"
                          aria-selected={active}
                          className={`gb-segmented-btn${active ? ' active' : ''}`}
                          onClick={() => setSubMode(idx)}
                          style={{ height: 22, padding: '0 9px', fontSize: 11.5, flex: '0 0 auto' }}
                        >
                          {tab.label}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Legend + Hover Context Row */}
              <div
                className="tabular"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                  fontSize: 11.5,
                  color: 'var(--text-secondary)',
                  minHeight: 18,
                  flexWrap: 'wrap',
                }}
              >
                {restingHero.isHeatmapScale ? (
                  <>
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <span>{t('insights.ui.chart.low_activity')}</span>
                      {[0, 1, 2, 3, 4].map((lvl) => (
                        <span
                          key={lvl}
                          aria-hidden="true"
                          style={{
                            width: 10,
                            height: 10,
                            borderRadius: 2.5,
                            background: lvl === 0 ? 'var(--track)' : 'var(--icon-blue)',
                            opacity: HEATMAP_OPACITIES[lvl],
                            display: 'inline-block',
                          }}
                        />
                      ))}
                      <span>{t('insights.ui.chart.high_activity')}</span>
                    </div>
                    <span style={{ textAlign: 'right', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {activeHoverLine || restingHero.legend}
                    </span>
                  </>
                ) : legendItems && legendItems.length > 0 ? (
                  <>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                      {legendItems.map((it) => (
                        <span key={it.label} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                          <span
                            style={{
                              width: 7,
                              height: 7,
                              borderRadius: '50%',
                              background: it.hollow ? 'var(--card-elevated)' : it.color,
                              border: it.hollow ? `1.5px solid ${it.color}` : 'none',
                              display: 'inline-block',
                              flexShrink: 0,
                            }}
                          />
                          <span>{it.label}</span>
                        </span>
                      ))}
                    </div>
                    <span style={{ textAlign: 'right', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {activeHoverLine}
                    </span>
                  </>
                ) : (
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {activeContext}
                  </span>
                )}
              </div>

              {/* Main Visualization */}
              <DetailSvgChart
                card={card}
                subMode={safeSubMode}
                subTabId={activeSubTabId}
                emptyLabel={t('insights.ui.empty_chart')}
                t={t}
                onHoverChange={setHoverPayload}
              />

              {/* Single-Line Key Takeaway Strip (card.insights[0]) */}
              {primaryTakeaway && (primaryTakeaway.title || primaryTakeaway.detail) && (
                <div
                  data-testid="insight-detail-takeaway"
                  className="gb-subcard"
                  style={{
                    padding: '8px 11px',
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 8,
                    fontSize: 12,
                    lineHeight: 1.45,
                  }}
                >
                  <Sparkles size={13.5} style={{ color: cardTone.color, marginTop: 2, flexShrink: 0 }} />
                  <div style={{ minWidth: 0, color: 'var(--text-secondary)' }}>
                    <strong style={{ color: 'var(--text)', fontWeight: 600 }}>
                      {primaryTakeaway.title || t('insights.ui.takeaway.highlight')}
                    </strong>
                    {primaryTakeaway.detail ? ` — ${primaryTakeaway.detail}` : ''}
                  </div>
                </div>
              )}

              {/* Contextual Notices (Multi-account isolation / Partial pricing) */}
              {showMultiAccountNotice && (
                <div style={{ fontSize: 11, color: 'var(--text-tertiary)', padding: '0 2px' }}>
                  {t('insights.ui.chart.multi_account_notice')}
                </div>
              )}
              {showPartialPricingNotice && (
                <div style={{ fontSize: 11, color: 'var(--warning)', padding: '0 2px' }}>
                  {t('insights.ui.chart.partial_pricing_note', { pct: Math.round(num(card.data?.priced_token_pct)) })}
                </div>
              )}

              {/* dev_profile: Context Modifiers + 3-Column Highlights Strip */}
              {card.id === 'dev_profile' && profileModifiers.length > 0 && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-secondary)', marginRight: 2 }}>
                    {t('insights.ui.chart.modifiers_heading')}
                  </span>
                  {profileModifiers.map((m) => (
                    <span
                      key={m.id}
                      title={m.detail}
                      className="gb-pill"
                      style={{
                        background: cardTone.bg,
                        color: cardTone.color,
                        border: `0.5px solid ${cardTone.border}`,
                      }}
                    >
                      {m.label}
                    </span>
                  ))}
                </div>
              )}

              {card.id === 'dev_profile' && profileHighlights.length > 0 && (
                <>
                  <div className="gb-divider" />
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-secondary)' }}>
                      {t('insights.ui.chart.highlights_heading')}
                    </div>
                    <div
                      data-testid="dev-profile-highlights"
                      style={{
                        display: 'grid',
                        gridTemplateColumns: `repeat(${Math.min(3, profileHighlights.length)}, minmax(0, 1fr))`,
                        gap: 0,
                      }}
                    >
                      {profileHighlights.map((h, idx) => (
                        <div
                          key={h.id || idx}
                          style={{
                            position: 'relative',
                            paddingLeft: idx === 0 ? 0 : 14,
                            paddingRight: idx === profileHighlights.length - 1 ? 0 : 14,
                            minWidth: 0,
                          }}
                        >
                          {idx > 0 && (
                            <span
                              aria-hidden="true"
                              style={{
                                position: 'absolute',
                                left: 0,
                                top: 4,
                                bottom: 4,
                                width: 1,
                                background: 'var(--divider)',
                                opacity: 0.6,
                              }}
                            />
                          )}
                          <div style={{ fontSize: 11, color: 'var(--text-secondary)', fontWeight: 500 }}>{h.label}</div>
                          <div className="tabular" style={{ fontSize: 15.5, fontWeight: 700, marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {h.value}
                          </div>
                          <div style={{ fontSize: 11, color: 'var(--text-tertiary)', marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {h.detail}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                </>
              )}

              {/* Standard 3-Column Metrics Strip */}
              {card.id !== 'dev_profile' && activeMetrics.length > 0 && (
                <>
                  <div className="gb-divider" />
                  <div style={{ display: 'grid', gridTemplateColumns: `repeat(${Math.min(3, activeMetrics.length)}, minmax(0, 1fr))`, gap: 0 }}>
                    {activeMetrics.slice(0, 3).map((m, idx) => (
                      <div
                        key={m.id || idx}
                        style={{
                          position: 'relative',
                          paddingLeft: idx === 0 ? 0 : 14,
                          paddingRight: idx === Math.min(3, activeMetrics.length) - 1 ? 0 : 14,
                          minWidth: 0,
                        }}
                      >
                        {idx > 0 && (
                          <span
                            aria-hidden="true"
                            style={{
                              position: 'absolute',
                              left: 0,
                              top: 6,
                              bottom: 6,
                              width: 1,
                              background: 'var(--divider)',
                              opacity: 0.6,
                            }}
                          />
                        )}
                        <div style={{ fontSize: 11, color: 'var(--text-secondary)', fontWeight: 500 }}>{m.label}</div>
                        <div className="tabular" style={{ fontSize: 16, fontWeight: 700, marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {m.value}
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--text-tertiary)', marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {m.detail}
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          </div>

          {/* Fixed Global Footer */}
          <div
            style={{
              padding: '12px 20px',
              borderTop: '0.5px solid var(--divider)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              flexShrink: 0,
            }}
          >
            <span style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
              {t('insights.ui.detail.footer_note')}
            </span>
            <button
              type="button"
              className="gb-btn gb-btn-sm gb-btn-primary"
              onClick={onClose}
            >
              <span>{t('pricing_sheet.done')}</span>
            </button>
          </div>
        </div>
      )}
    </Modal>
  );

  return typeof document !== 'undefined' ? createPortal(modalNode, document.body) : modalNode;
}
