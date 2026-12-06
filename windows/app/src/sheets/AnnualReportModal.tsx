import { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, Download, FileText, Image as ImageIcon, X } from 'lucide-react';
import { Modal } from '../components/Modal';
import { useAppActions, useAppShell } from '../context/AppContext';
import { exportPosterPdf, exportPosterPng, looksLikeEmail } from '../lib/posterExport';
import { backendRequest } from '../lib/tauri';
import type { AnnualReportReply, AnnualReportSlide, PosterSvgReply } from '../lib/types';

interface Props {
  open: boolean;
  availableYears: number[];
  accountId: string;
  environmentId: string;
  onClose: () => void;
}

const SLIDE_COLORS = [
  'var(--icon-blue)',
  'var(--icon-emerald)',
  'var(--icon-indigo)',
  'var(--icon-amber)',
  'var(--icon-teal)',
];

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function SlideVisual({ slide }: { slide: AnnualReportSlide }) {
  const data = slide.data ?? {};

  if (slide.id === 'compute_value') {
    const monthly = Array.isArray(data.buckets) ? (data.buckets as Array<Record<string, unknown>>) : [];
    if (monthly.length === 0) return null;
    const maxUsd = Math.max(1e-6, ...monthly.map((m) => num(m.usd)));
    return (
      <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, height: 112, paddingTop: 12 }}>
        {monthly.map((m, idx) => {
          const usd = num(m.usd);
          const pct = Math.max(6, (usd / maxUsd) * 100);
          const label = String(m.label ?? '').slice(-2);
          return (
            <div key={idx} style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4, height: '100%', justifyContent: 'flex-end' }}>
              <div
                style={{
                  width: '100%',
                  maxWidth: 32,
                  height: `${pct}%`,
                  borderRadius: 6,
                  background: 'var(--icon-blue)',
                  opacity: 0.85,
                }}
              />
              <span className="tabular" style={{ fontSize: 10, color: 'var(--text-tertiary)' }}>
                {label}
              </span>
            </div>
          );
        })}
      </div>
    );
  }

  if (slide.id === 'model_mix') {
    const top = Array.isArray(data.top_models) ? (data.top_models as Array<Record<string, unknown>>) : [];
    if (top.length === 0) return null;
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 6 }}>
        {top.slice(0, 4).map((m, idx) => {
          const share = Math.max(0, Math.min(100, num(m.share_pct)));
          return (
            <div key={idx} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                <span style={{ fontWeight: 600 }}>{String(m.display_name ?? m.model ?? '')}</span>
                <span className="tabular" style={{ color: 'var(--text-secondary)' }}>
                  {share.toFixed(1)}%
                </span>
              </div>
              <div style={{ height: 7, borderRadius: 999, background: 'var(--track)', overflow: 'hidden' }}>
                <div
                  style={{
                    width: `${Math.max(2, share)}%`,
                    height: '100%',
                    borderRadius: 999,
                    background: SLIDE_COLORS[idx % SLIDE_COLORS.length],
                  }}
                />
              </div>
            </div>
          );
        })}
      </div>
    );
  }

  if (slide.id === 'coding_rhythm') {
    const hourly = Array.isArray(data.hourly_requests) ? (data.hourly_requests as number[]) : [];
    if (hourly.length === 0) return null;
    const maxVal = Math.max(1, ...hourly.map((v) => num(v)));
    return (
      <div style={{ display: 'flex', alignItems: 'flex-end', gap: 3, height: 100, paddingTop: 12 }}>
        {hourly.map((val, hr) => {
          const pct = Math.max(4, (num(val) / maxVal) * 100);
          return (
            <div key={hr} style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 3, height: '100%', justifyContent: 'flex-end' }}>
              <div
                style={{
                  width: '100%',
                  height: `${pct}%`,
                  borderRadius: 3,
                  background: 'var(--icon-emerald)',
                  opacity: 0.85,
                }}
              />
              {hr % 6 === 0 && (
                <span className="tabular" style={{ fontSize: 9.5, color: 'var(--text-tertiary)' }}>
                  {String(hr).padStart(2, '0')}
                </span>
              )}
            </div>
          );
        })}
      </div>
    );
  }

  if (slide.id === 'dev_profile') {
    const traits = Array.isArray(data.traits) ? (data.traits as string[]) : [];
    if (traits.length === 0) return null;
    return (
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, paddingTop: 8 }}>
        {traits.map((tr, idx) => (
          <span key={idx} className="gb-pill gb-pill-blue">
            {tr}
          </span>
        ))}
      </div>
    );
  }

  return null;
}

export function AnnualReportModal({
  open,
  availableYears,
  accountId,
  environmentId,
  onClose,
}: Props) {
  const { t, locale, isDark } = useAppShell();
  const { showToast } = useAppActions();

  const yearOptions = useMemo(() => {
    const curYear = new Date().getFullYear();
    const list = Array.from(new Set([curYear, ...availableYears])).sort((a, b) => b - a);
    return [...list.map((y) => ({ id: String(y), label: String(y) })), { id: 'rolling_365', label: t('annual_report.ui.rolling_365') }];
  }, [availableYears, t]);

  const [selectedYear, setSelectedYear] = useState<string>(() => String(availableYears[0] ?? new Date().getFullYear()));
  const [slides, setSlides] = useState<AnnualReportSlide[]>([]);
  const [slideIdx, setSlideIdx] = useState(0);
  const [loading, setLoading] = useState(false);

  const [posterTheme, setPosterTheme] = useState<'dark' | 'light'>(isDark ? 'dark' : 'light');
  const [showQrCode, setShowQrCode] = useState(true);
  const [nickname, setNickname] = useState('');
  const [exporting, setExporting] = useState<'summary' | 'long' | 'pdf' | null>(null);

  const fetchReport = useCallback(async () => {
    if (!open) return;
    setLoading(true);
    try {
      const reply = await backendRequest<AnnualReportReply>({
        command: 'annual_report',
        year: selectedYear === 'rolling_365' ? 'rolling_365' : Number(selectedYear),
        accountId,
        environmentId,
      });
      if (reply?.ok && Array.isArray(reply.report?.slides)) {
        setSlides(reply.report.slides);
        setSlideIdx(0);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setLoading(false);
    }
  }, [open, selectedYear, accountId, environmentId, locale, showToast]);

  useEffect(() => {
    void fetchReport();
  }, [fetchReport]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setSlideIdx((prev) => Math.max(0, prev - 1));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setSlideIdx((prev) => Math.min(Math.max(0, slides.length - 1), prev + 1));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, slides.length]);

  const currentSlide = slides[slideIdx] ?? null;

  const handleExport = async (kind: 'summary' | 'long' | 'pdf') => {
    if (exporting) return;
    if (looksLikeEmail(nickname)) {
      showToast(t('insights.ui.export.nickname_email_rejected'), true);
      return;
    }
    setExporting(kind);
    try {
      const mode =
        kind === 'summary'
          ? 'annual_summary'
          : kind === 'long'
          ? 'annual_long'
          : 'annual_pdf_pages';
      const reply = await backendRequest<PosterSvgReply>({
        command: 'insights_poster_svg',
        kind: mode,
        year: selectedYear === 'rolling_365' ? 'rolling_365' : Number(selectedYear),
        accountId,
        environmentId,
        theme: posterTheme,
        showQrCode,
        nickname: nickname.trim() || undefined,
      });
      if (!reply?.ok) {
        throw new Error(reply?.error || t('insights.ui.export.err_invalid'));
      }
      const suffix = selectedYear === 'rolling_365' ? '365d' : selectedYear;
      let outcome: { saved: boolean; path?: string };
      if (kind === 'pdf') {
        const pages = Array.isArray(reply.pages) && reply.pages.length > 0
          ? reply.pages
          : reply.svg
          ? [{ width: reply.width ?? 1080, height: reply.height ?? 1440, svg: reply.svg }]
          : [];
        outcome = await exportPosterPdf({
          pages,
          defaultFileName: `GravityBox-Year-in-Review-${suffix}.pdf`,
          dialogTitle: t('annual_report.ui.export_pdf'),
        });
      } else {
        if (!reply.svg) throw new Error(t('insights.ui.export.err_invalid'));
        outcome = await exportPosterPng({
          svg: reply.svg,
          width: reply.width ?? 1080,
          height: reply.height ?? (kind === 'long' ? 3200 : 1440),
          defaultFileName: `GravityBox-Year-in-Review-${suffix}-${kind}.png`,
          dialogTitle: kind === 'long' ? t('annual_report.ui.export_long') : t('annual_report.ui.export_summary'),
        });
      }
      if (outcome.saved) {
        showToast(t('insights.ui.export.saved', { file: outcome.path || `GravityBox-Year-in-Review-${suffix}` }));
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setExporting(null);
    }
  };

  return (
    <Modal open={open} onClose={onClose} maxWidth={760} ariaLabelledBy="gb-annual-report-title">
      <div style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 14 }}>
        {/* Header */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <h3 id="gb-annual-report-title" style={{ margin: 0, fontSize: 17, fontWeight: 700 }}>
              {t('annual_report.ui.window_title')}
            </h3>
            <select
              className="gb-select"
              value={selectedYear}
              onChange={(e) => setSelectedYear(e.target.value)}
              aria-label={t('annual_report.ui.window_title')}
              style={{ height: 28, fontSize: 12 }}
            >
              {yearOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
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

        {/* 7-segment Progress Indicator */}
        <div style={{ display: 'grid', gridTemplateColumns: `repeat(${Math.max(1, slides.length || 7)}, 1fr)`, gap: 6 }}>
          {Array.from({ length: Math.max(1, slides.length || 7) }, (_, idx) => (
            <button
              key={idx}
              type="button"
              onClick={() => idx < slides.length && setSlideIdx(idx)}
              aria-label={`Slide ${idx + 1}`}
              style={{
                height: 4,
                border: 'none',
                borderRadius: 999,
                padding: 0,
                cursor: 'pointer',
                background: idx <= slideIdx ? 'var(--blue)' : 'var(--track)',
                opacity: idx === slideIdx ? 1 : idx < slideIdx ? 0.55 : 0.7,
              }}
            />
          ))}
        </div>

        {/* Slide Body */}
        <div
          className="gb-subcard"
          style={{
            padding: '22px 24px',
            minHeight: 270,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            gap: 14,
          }}
        >
          {loading || !currentSlide ? (
            <div style={{ margin: 'auto', fontSize: 13, color: 'var(--text-secondary)' }}>
              {t('insights.ui.loading')}
            </div>
          ) : (
            <>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--blue-text)', letterSpacing: '0.04em' }}>
                  {currentSlide.eyebrow}
                </div>
                <div style={{ fontSize: 22, fontWeight: 700, lineHeight: 1.25 }}>{currentSlide.title}</div>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginTop: 4 }}>
                  <span className="tabular" style={{ fontSize: 40, fontWeight: 800, lineHeight: 1.08 }}>
                    {currentSlide.headline_value}
                  </span>
                  {currentSlide.headline_unit && (
                    <span style={{ fontSize: 15, fontWeight: 600, color: 'var(--icon-emerald)' }}>
                      {currentSlide.headline_unit}
                    </span>
                  )}
                </div>
                {currentSlide.caption && (
                  <div style={{ fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.5, marginTop: 2 }}>
                    {currentSlide.caption}
                  </div>
                )}
              </div>

              <SlideVisual slide={currentSlide} />

              {Array.isArray(currentSlide.bullets) && currentSlide.bullets.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  {currentSlide.bullets.map((b, i) => (
                    <div key={i} style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                      · {b}
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>

        {/* Slide Nav Controls */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <button
            type="button"
            className="gb-btn gb-btn-sm"
            disabled={slideIdx <= 0}
            onClick={() => setSlideIdx((p) => Math.max(0, p - 1))}
          >
            <ChevronLeft size={14} />
            <span>{t('annual_report.ui.prev')}</span>
          </button>
          <span className="tabular" style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>
            {String(slideIdx + 1).padStart(2, '0')} / {String(Math.max(1, slides.length)).padStart(2, '0')}
          </span>
          <button
            type="button"
            className="gb-btn gb-btn-sm"
            disabled={slideIdx >= slides.length - 1}
            onClick={() => setSlideIdx((p) => Math.min(slides.length - 1, p + 1))}
          >
            <span>{t('annual_report.ui.next')}</span>
            <ChevronRight size={14} />
          </button>
        </div>

        <div className="gb-divider" />

        {/* Export Bar */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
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
              style={{ width: 136, height: 28, fontSize: 12 }}
            />
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="gb-btn gb-btn-sm"
              disabled={exporting !== null || slides.length === 0}
              onClick={() => void handleExport('pdf')}
            >
              <FileText size={13} />
              <span>{exporting === 'pdf' ? t('insights.ui.export.generating') : t('annual_report.ui.export_pdf')}</span>
            </button>
            <button
              type="button"
              className="gb-btn gb-btn-sm"
              disabled={exporting !== null || slides.length === 0}
              onClick={() => void handleExport('long')}
            >
              <ImageIcon size={13} />
              <span>{exporting === 'long' ? t('insights.ui.export.generating') : t('annual_report.ui.export_long')}</span>
            </button>
            <button
              type="button"
              className="gb-btn gb-btn-sm gb-btn-primary"
              disabled={exporting !== null || slides.length === 0}
              onClick={() => void handleExport('summary')}
            >
              <Download size={13} />
              <span>{exporting === 'summary' ? t('insights.ui.export.generating') : t('annual_report.ui.export_summary')}</span>
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
