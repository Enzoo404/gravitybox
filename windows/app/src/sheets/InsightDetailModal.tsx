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
} from 'lucide-react';
import { Modal } from '../components/Modal';
import { useAppActions, useAppShell } from '../context/AppContext';
import {
  copyPosterPngToClipboard,
  exportPosterPdf,
  exportPosterPng,
  extractFileName,
} from '../lib/posterExport';
import { backendRequest, isBackendRequestError } from '../lib/tauri';
import type {
  ComputeCostBreakdown,
  DevProfileHighlight,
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
  snapshotId?: string;
  onSnapshotExpired?: () => void;
  onClose: () => void;
}

import {
  CARD_TONE,
  HEATMAP_OPACITIES,
  num,
  optNum,
  resolveCardInfoText,
  type HoverPayload,
} from './insight-detail/chart-helpers';
import { DetailSvgChart } from './insight-detail/DetailSvgChart';
import { computeRestingHero, computeSubTabs } from './insight-detail/detail-hero';

export function InsightDetailModal({
  open,
  card,
  range,
  accountId,
  environmentId,
  scopeLabel,
  snapshotId,
  onSnapshotExpired,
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

  const subTabs = useMemo(() => computeSubTabs(card, t), [card, t]);

  useEffect(() => {
    const defaultSub =
      card?.id === 'model_mix' && Number(card.data?.default_sub_mode) === 1 ? 1 : 0;
    setSubMode(defaultSub);
    setHoverPayload(null);
    setInfoOpen(false);
    setExportMenuOpen(false);
    setJustCopied(false);
  }, [card?.id, card?.data?.default_sub_mode, open]);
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

  const restingHero = useMemo(
    () => computeRestingHero(card, activeSubTabId, activeQuotaSummary, t),
    [card, activeSubTabId, activeQuotaSummary, t],
  );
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
  const activeTakeawayText = useMemo(() => {
    if (!card) return '';
    if (card.id === 'quota_value' && activeQuotaSummary?.takeaway) {
      return activeQuotaSummary.takeaway;
    }
    if (activeSubTabId && card.sub_takeaways?.[activeSubTabId]) {
      return card.sub_takeaways[activeSubTabId];
    }
    return primaryTakeaway?.detail || primaryTakeaway?.title || '';
  }, [card, activeQuotaSummary, activeSubTabId, primaryTakeaway]);
  const profileHighlights = useMemo<DevProfileHighlight[]>(() => {
    if (!card || card.id !== 'dev_profile') return [];
    const raw = card.data?.highlights;
    return Array.isArray(raw) ? (raw as DevProfileHighlight[]).slice(0, 3) : [];
  }, [card]);

  const handleExport = async (kind: 'png' | 'pdf' | 'copy') => {
    if (!card || exporting) return;
    setExportMenuOpen(false);
    setExporting(kind);
    try {
      const effectiveSubMode =
        card.id === 'session_depth'
          ? (activeSubTabId === 'longest_tasks' ? 2 : activeSubTabId === 'depth_by_model' ? 1 : 0)
          : safeSubMode;
      const reply = await backendRequest<PosterSvgReply>({
        command: 'insights_poster_svg',
        kind: 'card',
        cardId: card.id,
        range,
        accountId,
        environmentId,
        theme: isDark ? 'dark' : 'light',
        showQrCode: false,
        subMode: effectiveSubMode,
        ...(snapshotId ? { snapshotId } : {}),
        ...(card.id === 'quota_value' && activeQuotaSummary?.series_id
          ? { seriesId: activeQuotaSummary.series_id }
          : {}),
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
      const isExpired =
        (isBackendRequestError(err) && err.errorCode === 'snapshot_expired') ||
        (err instanceof Error && err.message.includes('SNAPSHOT_EXPIRED'));
      if (isExpired) {
        onSnapshotExpired?.();
        showToast(t('insights.ui.export.snapshot_expired_refreshing'), true);
      } else {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    } finally {
      setExporting(null);
    }
  };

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
              padding: '13px 20px 11px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              flexShrink: 0,
              borderBottom: '0.5px solid var(--divider)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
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
              {scopeLabel && (
                <span
                  className="gb-pill gb-pill-neutral"
                  style={{
                    fontSize: 10.5,
                    maxWidth: 190,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {scopeLabel}
                </span>
              )}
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
            <div
              className="gb-card"
              style={{
                padding: '15px 16px',
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
                flex: 1,
                justifyContent: 'space-between',
              }}
            >
              {/* Hero KPI + .gb-segmented sub-view tabs */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flexShrink: 0 }}>
                    <span className="tabular" style={{ fontSize: card.id === 'dev_profile' ? 23 : 27, fontWeight: 800, lineHeight: 1.1, whiteSpace: 'nowrap' }}>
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

                  {subTabs.length > 0 && !(card.id === 'quota_value' && subTabs.length > 2) && (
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

                {card.id === 'quota_value' && subTabs.length > 2 && (
                  <div style={{ display: 'flex', alignItems: 'center' }}>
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

              {/* Frameless Inline Storyline (dynamically synced with active sub-view / quota pool) */}
              {activeTakeawayText && (
                <div
                  data-testid="insight-detail-takeaway"
                  style={{
                    padding: '2px 2px',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 7,
                    fontSize: 12,
                    lineHeight: 1.4,
                    color: 'var(--text-secondary)',
                  }}
                >
                  <span
                    aria-hidden="true"
                    style={{
                      width: 5,
                      height: 5,
                      borderRadius: '50%',
                      background: cardTone.color,
                      opacity: 0.72,
                      flexShrink: 0,
                    }}
                  />
                  <div
                    style={{
                      minWidth: 0,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {activeTakeawayText}
                  </div>
                </div>
              )}

              {/* Contextual Notices (Partial pricing) */}
              {showPartialPricingNotice && (
                <div style={{ fontSize: 11, color: 'var(--warning)', padding: '0 2px' }}>
                  {t('insights.ui.chart.partial_pricing_note', { pct: Math.round(num(card.data?.priced_token_pct)) })}
                </div>
              )}

              {/* dev_profile: 3-Column Highlights Strip (aligned with other detail sheets) */}
              {card.id === 'dev_profile' && profileHighlights.length > 0 && (
                <>
                  <div className="gb-divider" />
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
