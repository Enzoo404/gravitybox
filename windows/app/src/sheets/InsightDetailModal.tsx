import { useMemo, useState } from 'react';
import { Download, FileText, X } from 'lucide-react';
import { Modal } from '../components/Modal';
import { useAppActions, useAppShell } from '../context/AppContext';
import { exportPosterPdf, exportPosterPng, looksLikeEmail } from '../lib/posterExport';
import { backendRequest } from '../lib/tauri';
import type { InsightCardPayload, InsightsRangeId, PosterSvgReply } from '../lib/types';

interface Props {
  open: boolean;
  card: InsightCardPayload | null;
  range: InsightsRangeId;
  accountId: string;
  environmentId: string;
  onClose: () => void;
}

const CHART_PALETTE = [
  'var(--icon-blue)',
  'var(--icon-emerald)',
  'var(--icon-indigo)',
  'var(--icon-amber)',
  'var(--icon-teal)',
  'var(--icon-slate)',
];

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function arr(v: unknown): Array<Record<string, unknown>> {
  return Array.isArray(v) ? (v as Array<Record<string, unknown>>) : [];
}

function DetailSvgChart({
  card,
  subMode,
  emptyLabel,
}: {
  card: InsightCardPayload;
  subMode: number;
  emptyLabel: string;
}) {
  const [hoverText, setHoverText] = useState<string>('');
  const detail = card.data ?? {};

  const content = useMemo(() => {
    const W = 640;
    const H = 216;
    const padL = 44;
    const padR = 16;
    const padT = 18;
    const padB = 30;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const renderLine = (
      points: Array<{ label: string; value: number; rough?: boolean; tip: string }>,
      tint: string,
      refLine?: { value: number; label: string },
    ) => {
      if (points.length === 0) {
        return <div style={{ padding: '56px 0', textAlign: 'center', fontSize: 12.5, color: 'var(--text-secondary)' }}>{emptyLabel}</div>;
      }
      const maxVal = Math.max(1e-6, ...points.map((p) => p.value), refLine?.value ?? 0) * 1.12;
      const coords = points.map((p, i) => {
        const x = points.length === 1 ? padL + plotW / 2 : padL + (plotW * i) / (points.length - 1);
        const y = padT + plotH - (p.value / maxVal) * plotH;
        return { ...p, x, y };
      });
      const lineD = coords.map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
      const areaD = `${lineD} L${coords[coords.length - 1].x.toFixed(1)},${(padT + plotH).toFixed(1)} L${coords[0].x.toFixed(1)},${(padT + plotH).toFixed(1)} Z`;
      const labelStep = Math.max(1, Math.ceil(coords.length / 6));

      return (
        <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} role="img" aria-label={card.title}>
          {[0, 0.33, 0.66, 1].map((frac, idx) => {
            const y = padT + plotH * (1 - frac);
            const v = maxVal * frac;
            return (
              <g key={idx}>
                <line x1={padL} y1={y} x2={padL + plotW} y2={y} stroke="var(--divider)" strokeWidth="1" />
                <text x={padL - 6} y={y + 3.5} textAnchor="end" fontSize="10" fill="var(--text-tertiary)">
                  {v >= 1000 ? `${(v / 1000).toFixed(1)}k` : v >= 10 ? v.toFixed(0) : v.toFixed(1)}
                </text>
              </g>
            );
          })}
          {refLine && refLine.value > 0 && (() => {
            const ry = padT + plotH - (refLine.value / maxVal) * plotH;
            return (
              <g>
                <line x1={padL} y1={ry} x2={padL + plotW} y2={ry} stroke="var(--icon-emerald)" strokeWidth="1.2" strokeDasharray="4 4" />
                <text x={padL + plotW} y={ry - 4} textAnchor="end" fontSize="10" fill="var(--icon-emerald)">
                  {refLine.label}
                </text>
              </g>
            );
          })()}
          <path d={areaD} fill={tint} opacity={0.12} />
          <path d={lineD} fill="none" stroke={tint} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
          {coords.map((c, i) => (
            <g key={i}>
              <circle
                cx={c.x}
                cy={c.y}
                r={c.rough ? 4.5 : 3.5}
                fill={c.rough ? 'var(--card-elevated)' : tint}
                stroke={tint}
                strokeWidth={c.rough ? 1.8 : 1}
              />
              <rect
                x={c.x - Math.max(10, plotW / Math.max(2, coords.length * 2))}
                y={padT}
                width={Math.max(20, plotW / Math.max(1, coords.length))}
                height={plotH}
                fill="transparent"
                onMouseEnter={() => setHoverText(c.tip)}
                onMouseLeave={() => setHoverText('')}
              />
              {(i % labelStep === 0 || i === coords.length - 1) && (
                <text x={c.x} y={H - 8} textAnchor="middle" fontSize="10" fill="var(--text-tertiary)">
                  {c.label}
                </text>
              )}
            </g>
          ))}
        </svg>
      );
    };

    const renderBars = (
      items: Array<{ label: string; value: number; tip: string }>,
      tint: string,
    ) => {
      if (items.length === 0) {
        return <div style={{ padding: '56px 0', textAlign: 'center', fontSize: 12.5, color: 'var(--text-secondary)' }}>{emptyLabel}</div>;
      }
      const maxVal = Math.max(1e-6, ...items.map((p) => p.value)) * 1.12;
      const slot = plotW / items.length;
      const barW = Math.max(4, Math.min(28, slot * 0.64));
      const labelStep = Math.max(1, Math.ceil(items.length / 8));
      return (
        <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} role="img" aria-label={card.title}>
          {[0, 0.5, 1].map((frac, idx) => {
            const y = padT + plotH * (1 - frac);
            return <line key={idx} x1={padL} y1={y} x2={padL + plotW} y2={y} stroke="var(--divider)" strokeWidth="1" />;
          })}
          {items.map((it, i) => {
            const h = Math.max(2, (it.value / maxVal) * plotH);
            const x = padL + slot * i + (slot - barW) / 2;
            const y = padT + plotH - h;
            return (
              <g
                key={i}
                onMouseEnter={() => setHoverText(it.tip)}
                onMouseLeave={() => setHoverText('')}
              >
                <rect x={x} y={y} width={barW} height={h} rx={Math.min(4, barW / 2)} fill={tint} opacity={0.88} />
                {(i % labelStep === 0 || i === items.length - 1) && (
                  <text x={x + barW / 2} y={H - 8} textAnchor="middle" fontSize="10" fill="var(--text-tertiary)">
                    {it.label}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      );
    };

    if (card.id === 'quota_value') {
      const seriesList = arr(detail.series);
      const firstSeries = seriesList[0] ?? {};
      const pts = arr(firstSeries.points).map((p) => ({
        label: str(p.date_label || '').slice(-5),
        value: num(p.implied_full_usd),
        rough: Boolean(p.is_rough),
        tip: `${str(p.date_label)} · $${num(p.implied_full_usd).toFixed(2)}${p.is_rough ? ' (~)' : ''}`,
      }));
      const avg = num(firstSeries.avg_implied_full_usd);
      return renderLine(
        pts,
        'var(--icon-blue)',
        avg > 0 ? { value: avg, label: `Avg $${avg.toFixed(2)}` } : undefined,
      );
    }

    if (card.id === 'compute_value') {
      const buckets = arr(detail.buckets);
      const useTokens = subMode === 1;
      const items = buckets.map((s) => {
        const val = useTokens ? num(s.tokens) / 1_000_000 : num(s.usd);
        return {
          label: str(s.label).slice(-5),
          value: val,
          tip: useTokens
            ? `${str(s.label)} · ${val.toFixed(2)}M tokens`
            : `${str(s.label)} · $${val.toFixed(2)}`,
        };
      });
      return renderBars(items, useTokens ? 'var(--icon-indigo)' : 'var(--icon-emerald)');
    }

    if (card.id === 'model_mix') {
      const models = arr(detail.top_models);
      if (models.length === 0) {
        return <div style={{ padding: '56px 0', textAlign: 'center', fontSize: 12.5, color: 'var(--text-secondary)' }}>{emptyLabel}</div>;
      }
      return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: '8px 4px' }}>
          {models.slice(0, 6).map((m, idx) => {
            const share = Math.max(0, Math.min(100, num(m.share_pct)));
            const usd = num(m.usd);
            return (
              <div key={idx} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                  <span style={{ fontWeight: 600, color: 'var(--text)' }}>{str(m.display_name || m.model)}</span>
                  <span className="tabular" style={{ color: 'var(--text-secondary)' }}>
                    {share.toFixed(1)}%{usd > 0 ? ` · $${usd.toFixed(2)}` : ''}
                  </span>
                </div>
                <div style={{ height: 8, borderRadius: 999, background: 'var(--track)', overflow: 'hidden' }}>
                  <div
                    style={{
                      width: `${Math.max(2, share)}%`,
                      height: '100%',
                      borderRadius: 999,
                      background: CHART_PALETTE[idx % CHART_PALETTE.length],
                    }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      );
    }

    if (card.id === 'cache_hit') {
      if (subMode === 1) {
        const models = arr(detail.by_model);
        if (models.length === 0) {
          return <div style={{ padding: '56px 0', textAlign: 'center', fontSize: 12.5, color: 'var(--text-secondary)' }}>{emptyLabel}</div>;
        }
        return (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: '8px 4px' }}>
            {models.slice(0, 6).map((m, idx) => {
              const rate = Math.max(0, Math.min(100, num(m.hit_rate_pct)));
              return (
                <div key={idx} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                    <span style={{ fontWeight: 600 }}>{str(m.display_name || m.model)}</span>
                    <span className="tabular" style={{ color: 'var(--text-secondary)' }}>{rate.toFixed(1)}%</span>
                  </div>
                  <div style={{ height: 8, borderRadius: 999, background: 'var(--track)', overflow: 'hidden' }}>
                    <div style={{ width: `${Math.max(2, rate)}%`, height: '100%', borderRadius: 999, background: CHART_PALETTE[idx % CHART_PALETTE.length] }} />
                  </div>
                </div>
              );
            })}
          </div>
        );
      }
      const buckets = arr(detail.buckets);
      const pts = buckets.map((s) => ({
        label: str(s.label).slice(-5),
        value: num(s.hit_rate_pct),
        tip: `${str(s.label)} · ${num(s.hit_rate_pct).toFixed(1)}%`,
      }));
      return renderLine(pts, 'var(--icon-teal)');
    }

    if (card.id === 'coding_rhythm') {
      const matrix = Array.isArray(detail.heatmap_requests)
        ? (detail.heatmap_requests as number[][])
        : null;
      if (subMode === 1 && matrix && matrix.length === 7) {
        const flatMax = Math.max(1, ...matrix.flat().map((n) => num(n)));
        const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        return (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: '6px 2px' }}>
            {matrix.map((row, rIdx) => (
              <div key={rIdx} style={{ display: 'flex', alignItems: 'center', gap: 3 }}>
                <span style={{ width: 30, fontSize: 10, color: 'var(--text-tertiary)' }}>{days[rIdx]}</span>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(24, 1fr)', gap: 2, flex: 1 }}>
                  {Array.from({ length: 24 }, (_, h) => {
                    const count = num(row[h]);
                    const ratio = count / flatMax;
                    return (
                      <div
                        key={h}
                        onMouseEnter={() => setHoverText(`${days[rIdx]} ${String(h).padStart(2, '0')}:00 · ${count}`)}
                        onMouseLeave={() => setHoverText('')}
                        style={{
                          height: 18,
                          borderRadius: 3,
                          background: count > 0 ? 'var(--icon-blue)' : 'var(--track)',
                          opacity: count > 0 ? 0.2 + ratio * 0.8 : 0.45,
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
      const items = hourly.map((val, hr) => ({
        label: String(hr).padStart(2, '0'),
        value: num(val),
        tip: `${String(hr).padStart(2, '0')}:00 · ${num(val)}`,
      }));
      return renderBars(items, 'var(--icon-blue)');
    }

    if (card.id === 'token_velocity') {
      const buckets = arr(detail.buckets);
      const pts = buckets
        .filter((s) => s.avg_tps !== null && s.avg_tps !== undefined)
        .map((s) => ({
          label: str(s.label).slice(-5),
          value: num(s.avg_tps),
          tip: `${str(s.label)} · ${num(s.avg_tps).toFixed(1)} tok/s`,
        }));
      return renderLine(pts, 'var(--icon-amber)');
    }

    if (card.id === 'session_depth') {
      const buckets = arr(detail.distribution);
      if (buckets.length === 0) {
        return <div style={{ padding: '56px 0', textAlign: 'center', fontSize: 12.5, color: 'var(--text-secondary)' }}>{emptyLabel}</div>;
      }
      return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: '8px 4px' }}>
          {buckets.map((b, idx) => {
            const share = Math.max(0, Math.min(100, num(b.share_pct)));
            const label =
              b.id === 'short'
                ? '1–5'
                : b.id === 'medium'
                ? '6–20'
                : b.id === 'long'
                ? '21–50'
                : b.id === 'deep'
                ? '50+'
                : str(b.id);
            return (
              <div key={idx} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                  <span style={{ fontWeight: 600 }}>{label}</span>
                  <span className="tabular" style={{ color: 'var(--text-secondary)' }}>
                    {num(b.sessions)} ({share.toFixed(0)}%)
                  </span>
                </div>
                <div style={{ height: 8, borderRadius: 999, background: 'var(--track)', overflow: 'hidden' }}>
                  <div
                    style={{
                      width: `${Math.max(2, share)}%`,
                      height: '100%',
                      borderRadius: 999,
                      background: CHART_PALETTE[idx % CHART_PALETTE.length],
                    }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      );
    }

    // dev_profile or generic highlights
    const traits = Array.isArray(detail.traits) ? (detail.traits as string[]) : [];
    const highlights = arr(detail.highlights);
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: '8px 4px' }}>
        {traits.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {traits.map((tr, idx) => (
              <span key={idx} className="gb-pill gb-pill-blue">
                {tr}
              </span>
            ))}
          </div>
        )}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 8 }}>
          {highlights.map((h, idx) => (
            <div key={idx} className="gb-subcard" style={{ padding: '10px 12px' }}>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{str(h.label)}</div>
              <div style={{ fontSize: 16, fontWeight: 700, marginTop: 2 }}>{str(h.value)}</div>
              {str(h.detail) && (
                <div style={{ fontSize: 11, color: 'var(--text-tertiary)', marginTop: 2 }}>{str(h.detail)}</div>
              )}
            </div>
          ))}
        </div>
      </div>
    );
  }, [card, detail, subMode, emptyLabel]);

  return (
    <div>
      {content}
      <div style={{ minHeight: 18, marginTop: 4, fontSize: 11.5, color: 'var(--text-secondary)', textAlign: 'right' }}>
        {hoverText}
      </div>
    </div>
  );
}

export function InsightDetailModal({
  open,
  card,
  range,
  accountId,
  environmentId,
  onClose,
}: Props) {
  const { t, locale, isDark } = useAppShell();
  const { showToast } = useAppActions();

  const [subMode, setSubMode] = useState(0);
  const [posterTheme, setPosterTheme] = useState<'dark' | 'light'>(isDark ? 'dark' : 'light');
  const [showQrCode, setShowQrCode] = useState(true);
  const [nickname, setNickname] = useState('');
  const [exporting, setExporting] = useState<'png' | 'pdf' | null>(null);

  const subTabs = useMemo(() => {
    if (!card) return [];
    if (card.id === 'compute_value') {
      return [t('insights.ui.sub.usd'), t('insights.ui.sub.tokens')];
    }
    if (card.id === 'cache_hit') {
      return [t('insights.ui.sub.trend'), t('insights.ui.sub.by_model')];
    }
    if (card.id === 'coding_rhythm') {
      return [t('insights.ui.sub.daily_calls'), t('insights.ui.sub.heatmap')];
    }
    return [];
  }, [card, t]);

  const handleExport = async (kind: 'png' | 'pdf') => {
    if (!card || exporting) return;
    if (looksLikeEmail(nickname)) {
      showToast(t('insights.ui.export.nickname_email_rejected'), true);
      return;
    }
    setExporting(kind);
    try {
      const reply = await backendRequest<PosterSvgReply>({
        command: 'insights_poster_svg',
        kind: 'card',
        cardId: card.id,
        range,
        accountId,
        environmentId,
        theme: posterTheme,
        showQrCode,
        nickname: nickname.trim() || undefined,
      });
      if (!reply?.ok || !reply.svg) {
        throw new Error(reply?.error || t('insights.ui.export.err_invalid'));
      }
      const w = reply.width ?? 1080;
      const h = reply.height ?? 1440;
      const baseName = `GravityBox-Insight-${card.id}-${range}`;
      const outcome =
        kind === 'png'
          ? await exportPosterPng({
              svg: reply.svg,
              width: w,
              height: h,
              defaultFileName: `${baseName}.png`,
              dialogTitle: t('insights.ui.export.png'),
            })
          : await exportPosterPdf({
              pages: [{ width: w, height: h, svg: reply.svg }],
              defaultFileName: `${baseName}.pdf`,
              dialogTitle: t('insights.ui.export.pdf'),
            });
      if (outcome.saved) {
        showToast(t('insights.ui.export.saved', { file: outcome.path || `${baseName}.${kind}` }));
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setExporting(null);
    }
  };

  return (
    <Modal open={open && Boolean(card)} onClose={onClose} maxWidth={720} ariaLabelledBy="gb-insight-detail-title">
      {card && (
        <div style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 14 }}>
          {/* Header */}
          <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
            <div>
              <h3 id="gb-insight-detail-title" style={{ margin: 0, fontSize: 17, fontWeight: 700 }}>
                {card.title}
              </h3>
              {card.subtitle && (
                <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>{card.subtitle}</div>
              )}
            </div>
            <button
              type="button"
              className="gb-btn gb-btn-ghost gb-icon-btn"
              onClick={onClose}
              aria-label={t('common.cancel')}
            >
              <X size={15} />
            </button>
          </div>

          {/* KPI + Sub-mode Tabs */}
          <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
              <span className="tabular" style={{ fontSize: 30, fontWeight: 700, lineHeight: 1.1 }}>
                {card.headline_value}
              </span>
              {card.headline_unit && (
                <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--icon-emerald)' }}>
                  {card.headline_unit}
                </span>
              )}
              {card.summary_line && (
                <span style={{ fontSize: 12, color: 'var(--text-secondary)', marginLeft: 4 }}>
                  {card.summary_line}
                </span>
              )}
            </div>

            {subTabs.length > 0 && (
              <div style={{ display: 'flex', gap: 4, background: 'var(--subcard)', padding: 3, borderRadius: 'var(--radius-control)' }}>
                {subTabs.map((label, idx) => (
                  <button
                    key={label}
                    type="button"
                    className={`gb-btn gb-btn-sm ${subMode === idx ? 'gb-btn-primary' : 'gb-btn-ghost'}`}
                    onClick={() => setSubMode(idx)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Chart */}
          <div className="gb-subcard" style={{ padding: '12px 14px' }}>
            <DetailSvgChart card={card} subMode={subMode} emptyLabel={t('insights.ui.empty_chart')} />
          </div>

          {/* Narrative */}
          {Array.isArray(card.narrative) && card.narrative.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12.5, lineHeight: 1.6, color: 'var(--text-secondary)' }}>
              {card.narrative.map((line, i) => (
                <div key={i}>{line}</div>
              ))}
            </div>
          )}

          <div className="gb-divider" />

          {/* Export Toolbar */}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', gap: 4 }}>
                <button
                  type="button"
                  className={`gb-btn gb-btn-sm ${posterTheme === 'dark' ? 'gb-btn-primary' : ''}`}
                  onClick={() => setPosterTheme('dark')}
                >
                  {t('insights.ui.export.theme_dark')}
                </button>
                <button
                  type="button"
                  className={`gb-btn gb-btn-sm ${posterTheme === 'light' ? 'gb-btn-primary' : ''}`}
                  onClick={() => setPosterTheme('light')}
                >
                  {t('insights.ui.export.theme_light')}
                </button>
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--text-secondary)', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={showQrCode}
                  onChange={(e) => setShowQrCode(e.target.checked)}
                />
                <span>{t('insights.ui.export.qr_toggle')}</span>
              </label>
              <input
                type="text"
                className="gb-input"
                value={nickname}
                onChange={(e) => setNickname(e.target.value)}
                placeholder={t('insights.ui.export.nickname_placeholder')}
                maxLength={24}
                style={{ width: 150, height: 28, fontSize: 12 }}
              />
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                disabled={exporting !== null}
                onClick={() => void handleExport('pdf')}
              >
                <FileText size={13} />
                <span>{exporting === 'pdf' ? t('insights.ui.export.generating') : t('insights.ui.export.pdf')}</span>
              </button>
              <button
                type="button"
                className="gb-btn gb-btn-sm gb-btn-primary"
                disabled={exporting !== null}
                onClick={() => void handleExport('png')}
              >
                <Download size={13} />
                <span>{exporting === 'png' ? t('insights.ui.export.generating') : t('insights.ui.export.png')}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </Modal>
  );
}
