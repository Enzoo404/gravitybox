import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  FileText,
  Image as ImageIcon,
  RotateCw,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react';
import { Modal } from '../components/Modal';
import { useAppShell } from '../context/AppContext';
import {
  copyPosterPngToClipboard,
  exportPosterPdf,
  exportPosterPng,
  extractFileName,
  looksLikeEmail,
} from '../lib/posterExport';
import { backendRequest } from '../lib/tauri';
import type {
  AnnualReportPayload,
  AnnualReportReply,
  AnnualReportSlide,
  PosterSvgPage,
  PosterSvgReply,
} from '../lib/types';

export interface AnnualReportGalleryProps {
  active: boolean;
  initialYear?: number;
  availableYears: number[];
  accountId: string;
  environmentId: string;
  scopeLabel?: string;
  locale: 'zh-Hans' | 'en';
  isDark: boolean;
  t: (key: string, params?: Record<string, string | number>) => string;
  standalone?: boolean;
  dismissSubmenuRef?: { current: (() => boolean) | null };
  onClose: () => void;
}

interface ModalProps {
  open: boolean;
  initialYear?: number;
  availableYears: number[];
  accountId: string;
  environmentId: string;
  scopeLabel?: string;
  onClose: () => void;
}

type ExportKind = 'slide' | 'summary' | 'long' | 'pdf' | 'copy';

function normalizePosterPages(
  rawPages: Array<string | PosterSvgPage> | undefined,
  fallbackSvg: string | undefined,
  defaultWidth = 1080,
  defaultHeight = 1440,
): PosterSvgPage[] {
  if (Array.isArray(rawPages) && rawPages.length > 0) {
    const out: PosterSvgPage[] = [];
    for (const item of rawPages) {
      if (typeof item === 'string' && item.trim()) {
        out.push({ width: defaultWidth, height: defaultHeight, svg: item });
      } else if (item && typeof item === 'object' && typeof item.svg === 'string' && item.svg.trim()) {
        out.push({
          width: item.width || defaultWidth,
          height: item.height || defaultHeight,
          svg: item.svg,
        });
      }
    }
    if (out.length > 0) return out;
  }
  if (typeof fallbackSvg === 'string' && fallbackSvg.trim()) {
    return [{ width: defaultWidth, height: defaultHeight, svg: fallbackSvg }];
  }
  return [];
}

export function AnnualReportGallery({
  active,
  initialYear,
  availableYears,
  accountId,
  environmentId,
  scopeLabel,
  locale,
  isDark,
  t,
  standalone = false,
  dismissSubmenuRef,
  onClose,
}: AnnualReportGalleryProps) {
  const [discoveredYears, setDiscoveredYears] = useState<number[]>(availableYears);
  useEffect(() => {
    setDiscoveredYears(availableYears);
  }, [availableYears]);

  const yearOptions = useMemo(() => {
    const curYear = new Date().getFullYear();
    const list = Array.from(
      new Set([curYear, ...(initialYear ? [initialYear] : []), ...discoveredYears]),
    ).sort((a, b) => b - a);
    return [
      ...list.map((y) => ({ id: String(y), label: String(y) })),
      { id: 'rolling_365', label: t('annual_report.ui.rolling_365') },
      { id: 'all_time', label: t('annual_report.ui.all_time') },
    ];
  }, [discoveredYears, initialYear, t]);

  const [selectedYear, setSelectedYear] = useState<string>(() =>
    String(initialYear ?? availableYears[0] ?? new Date().getFullYear()),
  );
  const [report, setReport] = useState<AnnualReportPayload | null>(null);
  const [reportReadyKey, setReportReadyKey] = useState<string>('');
  const [previewPages, setPreviewPages] = useState<PosterSvgPage[]>([]);
  const [slideIdx, setSlideIdx] = useState(0);
  const [loadingReport, setLoadingReport] = useState(false);
  const [loadingPreview, setLoadingPreview] = useState(false);

  const [posterTheme, setPosterTheme] = useState<'dark' | 'light'>(isDark ? 'dark' : 'light');
  const [appliedNickname, setAppliedNickname] = useState('');
  const [nicknameDraft, setNicknameDraft] = useState('');
  const [styleMenuOpen, setStyleMenuOpen] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [exporting, setExporting] = useState<ExportKind | null>(null);
  const [exportProgress, setExportProgress] = useState<string>('');
  const [justCopied, setJustCopied] = useState(false);
  const [stageHovered, setStageHovered] = useState(false);
  const [toastState, setToastState] = useState<{ text: string; isError: boolean } | null>(null);

  const reportSeqRef = useRef(0);
  const previewSeqRef = useRef(0);
  const wasActiveRef = useRef(false);
  const exportMenuRef = useRef<HTMLDivElement | null>(null);
  const styleMenuRef = useRef<HTMLDivElement | null>(null);
  const nicknameInputRef = useRef<HTMLInputElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const nicknameInvalidEmail = looksLikeEmail(nicknameDraft);

  const handleApplyNickname = useCallback(() => {
    const trimmed = nicknameDraft.trim().slice(0, 24);
    if (looksLikeEmail(trimmed)) {
      return;
    }
    setNicknameDraft(trimmed);
    setAppliedNickname(trimmed);
    setStyleMenuOpen(false);
  }, [nicknameDraft]);

  const showFloatingToast = useCallback((text: string, isError = false, durationMs = 2200) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToastState({ text, isError });
    toastTimerRef.current = window.setTimeout(() => {
      setToastState(null);
      toastTimerRef.current = null;
    }, durationMs);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  // Sync initialYear / app theme when opened or standalone params update
  useEffect(() => {
    if (active && (!wasActiveRef.current || standalone)) {
      const target = String(initialYear ?? availableYears[0] ?? new Date().getFullYear());
      setSelectedYear(target);
      setPosterTheme(isDark ? 'dark' : 'light');
      setSlideIdx(0);
      setReport(null);
      setReportReadyKey('');
      setPreviewPages([]);
      setStyleMenuOpen(false);
      setExportMenuOpen(false);
      setExportProgress('');
      setJustCopied(false);
    }
    wasActiveRef.current = active;
  }, [active, standalone, initialYear, availableYears, isDark]);

  useEffect(() => {
    if (!dismissSubmenuRef) return;
    dismissSubmenuRef.current = () => {
      if (styleMenuOpen || exportMenuOpen) {
        setStyleMenuOpen(false);
        setExportMenuOpen(false);
        return true;
      }
      return false;
    };
    return () => {
      dismissSubmenuRef.current = null;
    };
  }, [dismissSubmenuRef, styleMenuOpen, exportMenuOpen]);

  // Outside click closes popovers
  useEffect(() => {
    if (!exportMenuOpen && !styleMenuOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (exportMenuOpen && exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setExportMenuOpen(false);
      }
      if (styleMenuOpen && styleMenuRef.current && !styleMenuRef.current.contains(e.target as Node)) {
        setStyleMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [exportMenuOpen, styleMenuOpen]);

  const yearPayload = useMemo(() => {
    if (selectedYear === 'rolling_365') return 'rolling_365';
    if (selectedYear === 'all_time') return 'all_time';
    return Number(selectedYear);
  }, [selectedYear]);

  const scopeSignature = `${selectedYear}|${accountId}|${environmentId}|${locale}`;

  // Step 1: Fetch annual report metadata & slides
  useEffect(() => {
    if (!active) return;
    const seq = ++reportSeqRef.current;
    previewSeqRef.current += 1;
    setLoadingReport(true);
    setLoadingPreview(false);
    setPreviewPages([]);
    setReportReadyKey('');

    void (async () => {
      try {
        const reply = await backendRequest<AnnualReportReply>({
          command: 'annual_report',
          year: yearPayload,
          accountId,
          environmentId,
        });
        if (seq !== reportSeqRef.current) return;
        if (reply?.ok && reply.report) {
          setReport(reply.report);
          setSlideIdx(0);
          if (Array.isArray(reply.report.available_years) && reply.report.available_years.length > 0) {
            setDiscoveredYears(reply.report.available_years);
          }
          setReportReadyKey(scopeSignature);
        } else if (reply?.error) {
          showFloatingToast(reply.error, true, 3200);
        }
      } catch (err) {
        if (seq !== reportSeqRef.current) return;
        showFloatingToast(err instanceof Error ? err.message : String(err), true, 3200);
      } finally {
        if (seq === reportSeqRef.current) {
          setLoadingReport(false);
        }
      }
    })();
  }, [active, yearPayload, accountId, environmentId, locale, scopeSignature, showFloatingToast]);

  const slides: AnnualReportSlide[] = useMemo(
    () => (Array.isArray(report?.slides) ? report.slides : []),
    [report],
  );
  const hasData = report === null ? true : report.has_data !== false && slides.length > 0;

  // Step 2: Fetch canonical 3:4 WYSIWYG poster preview pages (forced QR)
  useEffect(() => {
    if (!active || !reportReadyKey || reportReadyKey !== scopeSignature || !hasData || slides.length === 0) {
      return;
    }
    const seq = ++previewSeqRef.current;
    setLoadingPreview(true);
    const safeNickname = appliedNickname.trim() && !looksLikeEmail(appliedNickname) ? appliedNickname.trim() : undefined;

    void (async () => {
      try {
        const reply = await backendRequest<PosterSvgReply>({
          command: 'insights_poster_svg',
          kind: 'annual_pdf_pages',
          year: yearPayload,
          accountId,
          environmentId,
          theme: posterTheme,
          showQrCode: true,
          qrOnAllPages: true,
          aspect: '3:4',
          nickname: safeNickname,
        });
        if (seq !== previewSeqRef.current) return;
        if (reply?.ok) {
          const normalized = normalizePosterPages(
            reply.pages,
            reply.svg,
            reply.width ?? 1080,
            reply.height ?? 1440,
          );
          setPreviewPages(normalized);
        }
      } catch {
        // Non-fatal fallback
      } finally {
        if (seq === previewSeqRef.current) {
          setLoadingPreview(false);
        }
      }
    })();
  }, [
    active,
    reportReadyKey,
    scopeSignature,
    hasData,
    slides.length,
    yearPayload,
    accountId,
    environmentId,
    posterTheme,
    appliedNickname,
  ]);

  const currentSlide = slides[slideIdx] ?? null;
  const activePreviewPage = previewPages[slideIdx] ?? previewPages[0] ?? null;
  const activePreviewDataUrl = useMemo(
    () =>
      activePreviewPage?.svg
        ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(activePreviewPage.svg)}`
        : null,
    [activePreviewPage],
  );

  const handleCopyCurrentPoster = useCallback(async () => {
    if (exporting || !hasData || slides.length === 0) return;
    if (looksLikeEmail(appliedNickname)) {
      showFloatingToast(t('insights.ui.export.nickname_email_rejected'), true, 3200);
      return;
    }
    setExporting('copy');
    try {
      let page = activePreviewPage;
      if (!page) {
        const reply = await backendRequest<PosterSvgReply>({
          command: 'insights_poster_svg',
          kind: 'annual_slide',
          year: yearPayload,
          accountId,
          environmentId,
          theme: posterTheme,
          showQrCode: true,
          aspect: '3:4',
          slideId: currentSlide?.id ?? 'cover',
          nickname: appliedNickname.trim() || undefined,
        });
        if (!reply?.ok || !reply.svg) {
          showFloatingToast(reply?.error || t('annual_report.ui.copy_failed'), true, 3200);
          return;
        }
        page = {
          svg: reply.svg,
          width: reply.width ?? 1080,
          height: reply.height ?? 1440,
        };
      }
      await copyPosterPngToClipboard(page.svg, page.width, page.height, locale);
      setJustCopied(true);
      window.setTimeout(() => setJustCopied(false), 1600);
      showFloatingToast(t('annual_report.ui.copied_image'));
    } catch (err) {
      showFloatingToast(err instanceof Error ? err.message : String(err), true, 3200);
    } finally {
      setExporting(null);
    }
  }, [
    exporting,
    hasData,
    slides.length,
    appliedNickname,
    activePreviewPage,
    yearPayload,
    accountId,
    environmentId,
    posterTheme,
    currentSlide,
    locale,
    showFloatingToast,
    t,
  ]);

  // Keyboard shortcuts: Left / Right / Space to navigate, Ctrl/Cmd+C to copy, Esc closes popovers or window
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isTextInput =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        target?.tagName === 'SELECT' ||
        Boolean(target?.isContentEditable);

      if (e.key === 'Escape') {
        if (styleMenuOpen || exportMenuOpen) {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          setStyleMenuOpen(false);
          setExportMenuOpen(false);
          return;
        }
        if (isTextInput) {
          e.stopPropagation();
          e.stopImmediatePropagation();
          (target as HTMLElement).blur();
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onClose();
        return;
      }

      if (isTextInput) return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
        const sel = window.getSelection?.()?.toString();
        if (!sel) {
          e.preventDefault();
          void handleCopyCurrentPoster();
        }
        return;
      }
      if (!hasData || slides.length === 0) return;

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setSlideIdx((prev) => Math.max(0, prev - 1));
      } else if (e.key === 'ArrowRight' || e.key === ' ') {
        e.preventDefault();
        setSlideIdx((prev) => Math.min(slides.length - 1, prev + 1));
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [active, hasData, slides.length, styleMenuOpen, exportMenuOpen, handleCopyCurrentPoster, onClose]);

  const handleExport = async (kind: Exclude<ExportKind, 'copy'>) => {
    if (exporting || !hasData || slides.length === 0) return;
    if (looksLikeEmail(appliedNickname)) {
      showFloatingToast(t('insights.ui.export.nickname_email_rejected'), true, 3200);
      return;
    }
    setExportMenuOpen(false);
    setExporting(kind);
    setExportProgress('');
    showFloatingToast(t('insights.ui.export.generating'), false, 10_000);
    try {
      const safeNickname = appliedNickname.trim() || undefined;
      if (kind === 'pdf') {
        const reply = await backendRequest<PosterSvgReply>({
          command: 'insights_poster_svg',
          kind: 'annual_pdf_pages',
          year: yearPayload,
          accountId,
          environmentId,
          theme: posterTheme,
          showQrCode: true,
          aspect: '3:4',
          nickname: safeNickname,
        });
        if (!reply?.ok) {
          showFloatingToast(reply?.error || t('usage_log.export.failed', { error: 'SVG failed' }), true, 3200);
          return;
        }
        const pages = normalizePosterPages(reply.pages, reply.svg, reply.width ?? 1080, reply.height ?? 1440);
        if (pages.length === 0) {
          showFloatingToast(t('usage_log.export.failed', { error: 'Empty PDF pages' }), true, 3200);
          return;
        }
        const res = await exportPosterPdf({
          pages,
          defaultFileName: reply.suggestedFilename || `gravitybox-annual-${selectedYear}.pdf`,
          dialogTitle: t('annual_report.ui.export_pdf'),
          locale,
          onProgress: (completed, total) => setExportProgress(`${completed}/${total}`),
        });
        if (res.canceled) {
          setToastState(null);
          return;
        }
        if (res.saved && res.path) {
          showFloatingToast(t('insights.ui.export.saved', { file: res.fileName || extractFileName(res.path, 'annual.pdf') }));
        }
        return;
      }

      const backendKind =
        kind === 'slide' ? 'annual_slide' : kind === 'summary' ? 'annual_summary' : 'annual_long';
      const payload: Record<string, unknown> = {
        command: 'insights_poster_svg',
        kind: backendKind,
        year: yearPayload,
        accountId,
        environmentId,
        theme: posterTheme,
        showQrCode: true,
        aspect: '3:4',
        nickname: safeNickname,
      };
      if (kind === 'slide') {
        payload.slideId = currentSlide?.id ?? 'cover';
      }
      const reply = await backendRequest<PosterSvgReply>(payload);
      if (!reply?.ok || !reply.svg) {
        showFloatingToast(reply?.error || t('usage_log.export.failed', { error: 'SVG failed' }), true, 3200);
        return;
      }
      const dialogTitle =
        kind === 'slide'
          ? t('annual_report.ui.export_current_png')
          : kind === 'summary'
            ? t('annual_report.ui.export_summary')
            : t('annual_report.ui.export_long');
      const res = await exportPosterPng({
        svg: reply.svg,
        width: reply.width || 1080,
        height: reply.height || 1440,
        defaultFileName: reply.suggestedFilename || `gravitybox-annual-${selectedYear}-${kind}.png`,
        dialogTitle,
        locale,
      });
      if (res.canceled) {
        setToastState(null);
        return;
      }
      if (res.saved && res.path) {
        showFloatingToast(t('insights.ui.export.saved', { file: res.fileName || extractFileName(res.path, 'annual.png') }));
      }
    } catch (err) {
      showFloatingToast(
        t('usage_log.export.failed', { error: err instanceof Error ? err.message : String(err) }),
        true,
        3200,
      );
    } finally {
      setExporting(null);
      setExportProgress('');
    }
  };

  const totalSlides = Math.max(1, slides.length || 8);
  const actionsDisabled = !hasData || loadingReport || slides.length === 0 || Boolean(exporting);
  const alternativeYears = useMemo(() => {
    const selectedNum = Number(selectedYear);
    return discoveredYears.filter((y) => y !== selectedNum);
  }, [discoveredYears, selectedYear]);

  const showPrevArrow = hasData && !loadingReport && slideIdx > 0;
  const showNextArrow = hasData && !loadingReport && slideIdx < slides.length - 1;

  return (
    <div
      data-testid="annual-report-modal"
      style={{
        display: 'flex',
        flexDirection: 'column',
        width: '100%',
        height: '100%',
        background: 'var(--bg)',
        color: 'var(--text)',
        position: 'relative',
        overflow: 'hidden',
        userSelect: 'none',
      }}
    >
      {/* Minimal Gallery Top Bar (draggable on standalone window) */}
      <div
        data-tauri-drag-region={standalone ? '' : undefined}
        style={{
          height: 42,
          padding: '0 14px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <select
            className="gb-select"
            aria-label={t('annual_report.ui.window_title')}
            value={selectedYear}
            onChange={(e) => setSelectedYear(e.target.value)}
            style={{
              height: 25,
              fontSize: 12,
              fontWeight: 600,
              padding: '0 22px 0 8px',
              width: 'auto',
              minWidth: 74,
              flexShrink: 0,
            }}
          >
            {yearOptions.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>

          {scopeLabel && (accountId !== 'all' || environmentId !== 'all') && (
            <span
              className="gb-pill gb-pill-neutral"
              title={scopeLabel}
              style={{
                fontSize: 10.5,
                maxWidth: 108,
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
          {hasData && (
            <span
              data-testid="annual-slide-counter"
              className="gb-tabular"
              style={{
                fontSize: 11.5,
                fontWeight: 600,
                color: 'var(--text-secondary)',
                marginRight: 2,
              }}
            >
              {String(slideIdx + 1).padStart(2, '0')} / {String(totalSlides).padStart(2, '0')}
            </span>
          )}

          {/* Simplified Style Popover Trigger (Icon-Only) */}
          <div ref={styleMenuRef} style={{ position: 'relative' }}>
            <button
              type="button"
              data-testid="annual-style-btn"
              className={`gb-btn gb-icon-btn${styleMenuOpen ? ' active' : ''}`}
              title={t('annual_report.ui.style_popover')}
              aria-label={t('annual_report.ui.style_popover')}
              aria-expanded={styleMenuOpen}
              aria-haspopup="dialog"
              style={{ width: 28, height: 26 }}
              onClick={() => {
                setExportMenuOpen(false);
                setStyleMenuOpen((prev) => {
                  const next = !prev;
                  if (next) {
                    setNicknameDraft(appliedNickname);
                  }
                  return next;
                });
              }}
            >
              <SlidersHorizontal size={13.5} />
            </button>

            {styleMenuOpen && (
              <div
                role="dialog"
                data-testid="annual-style-popover"
                aria-label={t('annual_report.ui.customize_heading')}
                className="gb-dropdown"
                style={{
                  width: 264,
                  padding: 12,
                  right: 0,
                  left: 'auto',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                  zIndex: 60,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>
                    {t('annual_report.ui.poster_theme_label')}
                  </span>
                  <div className="gb-segmented" role="group">
                    <button
                      type="button"
                      className={`gb-segmented-btn${posterTheme === 'dark' ? ' active' : ''}`}
                      style={{ height: 22, padding: '0 10px', fontSize: 11.5 }}
                      onClick={() => setPosterTheme('dark')}
                    >
                      {t('insights.ui.export.theme_dark')}
                    </button>
                    <button
                      type="button"
                      className={`gb-segmented-btn${posterTheme === 'light' ? ' active' : ''}`}
                      style={{ height: 22, padding: '0 10px', fontSize: 11.5 }}
                      onClick={() => setPosterTheme('light')}
                    >
                      {t('insights.ui.export.theme_light')}
                    </button>
                  </div>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                  <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>
                    {t('annual_report.ui.nickname_label')}
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <input
                      ref={nicknameInputRef}
                      type="text"
                      className="gb-input"
                      data-testid="annual-nickname-input"
                      value={nicknameDraft}
                      onChange={(e) => setNicknameDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          e.stopPropagation();
                          handleApplyNickname();
                        }
                      }}
                      placeholder={t('insights.ui.export.nickname_placeholder')}
                      maxLength={24}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        height: 28,
                        fontSize: 12,
                        borderColor: nicknameInvalidEmail ? 'var(--danger-border)' : undefined,
                      }}
                    />
                    <button
                      type="button"
                      data-testid="annual-nickname-apply"
                      className="gb-btn gb-btn-sm gb-btn-primary"
                      disabled={nicknameInvalidEmail}
                      style={{ height: 28, padding: '0 10px', fontSize: 11.5, flexShrink: 0 }}
                      onClick={handleApplyNickname}
                    >
                      {t('annual_report.ui.nickname_apply')}
                    </button>
                  </div>
                  {nicknameInvalidEmail && (
                    <span style={{ fontSize: 11, color: 'var(--danger)', lineHeight: 1.35 }}>
                      {t('insights.ui.export.nickname_email_rejected')}
                    </span>
                  )}
                </div>

                <div style={{ fontSize: 10.5, color: 'var(--text-tertiary)', lineHeight: 1.4 }}>
                  {t('annual_report.ui.privacy_hint')}
                </div>
              </div>
            )}
          </div>

          {/* One-Click Copy Image Icon (Ctrl+C) */}
          <button
            type="button"
            data-testid="annual-copy-btn"
            className="gb-btn gb-icon-btn"
            title={t('annual_report.ui.copy_image')}
            aria-label={t('annual_report.ui.copy_image')}
            disabled={actionsDisabled}
            style={{ width: 28, height: 26 }}
            onClick={() => void handleCopyCurrentPoster()}
          >
            {justCopied ? <Check size={13.5} style={{ color: 'var(--success)' }} /> : <Copy size={13.5} />}
          </button>

          {/* Simplified 3-Item Export Menu */}
          <div ref={exportMenuRef} style={{ position: 'relative' }}>
            <button
              type="button"
              data-testid="annual-export-btn"
              className="gb-btn gb-btn-sm gb-btn-primary"
              disabled={actionsDisabled}
              style={{ height: 26, padding: '0 10px', fontSize: 11.5 }}
              onClick={() => {
                setStyleMenuOpen(false);
                setExportMenuOpen((prev) => !prev);
              }}
              aria-expanded={exportMenuOpen}
              aria-haspopup="menu"
            >
              {exporting && exporting !== 'copy' ? <RotateCw size={12.5} className="gb-spin" /> : null}
              <span>
                {exportProgress
                  ? `${t('annual_report.ui.export_menu')} ${exportProgress}`
                  : t('annual_report.ui.export_menu')}
              </span>
            </button>

            {exportMenuOpen && (
              <div
                role="menu"
                className="gb-dropdown"
                style={{ minWidth: 184, right: 0, left: 'auto', zIndex: 60 }}
              >
                <button
                  type="button"
                  role="menuitem"
                  data-testid="annual-export-current-png"
                  className="gb-dropdown-item"
                  onClick={() => void handleExport('slide')}
                >
                  <Download size={13} />
                  <span>{t('annual_report.ui.export_current_png')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="annual-export-summary-png"
                  className="gb-dropdown-item"
                  onClick={() => void handleExport('summary')}
                >
                  <Sparkles size={13} />
                  <span>{t('annual_report.ui.export_summary')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-testid="annual-export-long-png"
                  className="gb-dropdown-item"
                  onClick={() => void handleExport('long')}
                >
                  <ImageIcon size={13} />
                  <span>{t('annual_report.ui.export_long')}</span>
                </button>
                <div className="gb-dropdown-sep" />
                <button
                  type="button"
                  role="menuitem"
                  data-testid="annual-export-pdf"
                  className="gb-dropdown-item"
                  onClick={() => void handleExport('pdf')}
                >
                  <FileText size={13} />
                  <span>{t('annual_report.ui.export_pdf')}</span>
                </button>
              </div>
            )}
          </div>

          {/* Close Button (Esc / X) */}
          <button
            type="button"
            data-testid="annual-close-btn"
            className="gb-btn gb-btn-ghost gb-icon-btn"
            title={locale === 'en' ? 'Close (Esc)' : '关闭 (Esc)'}
            aria-label={locale === 'en' ? 'Close' : '关闭'}
            style={{ width: 26, height: 26 }}
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {/* 8-Segment Spoiler-Free Story Progress Bar */}
      {hasData && (
        <div
          style={{
            padding: '0 14px 10px',
            display: 'grid',
            gridTemplateColumns: `repeat(${totalSlides}, 1fr)`,
            gap: 5,
            flexShrink: 0,
          }}
        >
          {Array.from({ length: totalSlides }, (_, idx) => {
            const slide = slides[idx];
            const slideTitle = slide?.title || '';
            const activeSeg = hasData && idx === slideIdx;
            const visitedSeg = hasData && idx < slideIdx;
            return (
              <button
                key={idx}
                type="button"
                disabled={!hasData || idx >= slides.length}
                onClick={() => idx < slides.length && setSlideIdx(idx)}
                title={slideTitle ? `${String(idx + 1).padStart(2, '0')} · ${slideTitle}` : undefined}
                aria-label={t('annual_report.ui.slide_a11y', {
                  index: String(idx + 1),
                  total: String(totalSlides),
                  title: slideTitle,
                })}
                style={{
                  height: 4,
                  border: 'none',
                  borderRadius: 999,
                  padding: 0,
                  cursor: hasData && idx < slides.length ? 'pointer' : 'default',
                  background: activeSeg || visitedSeg ? 'var(--blue)' : 'var(--track)',
                  opacity: activeSeg ? 1 : visitedSeg ? 0.5 : 0.72,
                  transition: 'opacity 140ms ease, background-color 140ms ease',
                }}
              />
            );
          })}
        </div>
      )}

      {/* Full-Height Poster Gallery Stage (Zero Footer!) */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          padding: '0 14px 14px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          position: 'relative',
          overflow: 'hidden',
        }}
      >
        {!loadingReport && !hasData ? (
          <div
            data-testid="annual-empty-state"
            className="gb-card"
            style={{
              maxWidth: 360,
              padding: '24px 22px',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 12,
              textAlign: 'center',
            }}
          >
            <span className="gb-icon-well gb-icon-well--blue" style={{ width: 38, height: 38, borderRadius: 11 }}>
              <Sparkles size={18} />
            </span>
            <div style={{ fontSize: 15.5, fontWeight: 700, color: 'var(--text)' }}>
              {t('annual_report.ui.empty_title')}
            </div>
            <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.55 }}>
              {t('annual_report.ui.empty_body')}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'center', marginTop: 4 }}>
              {alternativeYears.slice(0, 2).map((yr) => (
                <button
                  key={yr}
                  type="button"
                  className="gb-btn gb-btn-sm gb-btn-primary"
                  onClick={() => setSelectedYear(String(yr))}
                >
                  {t('annual_report.ui.switch_year', { year: String(yr) })}
                </button>
              ))}
              {selectedYear !== 'all_time' && (
                <button
                  type="button"
                  className="gb-btn gb-btn-sm"
                  onClick={() => setSelectedYear('all_time')}
                >
                  {t('annual_report.ui.switch_all_time')}
                </button>
              )}
            </div>
          </div>
        ) : (
          <div
            data-testid="annual-poster-stage"
            onMouseEnter={() => setStageHovered(true)}
            onMouseLeave={() => setStageHovered(false)}
            style={{
              height: '100%',
              maxHeight: '100%',
              maxWidth: '100%',
              aspectRatio: '3 / 4',
              borderRadius: 14,
              overflow: 'hidden',
              border: '0.75px solid var(--border-strong)',
              background: 'var(--subcard)',
              boxShadow: '0 12px 32px rgba(0, 0, 0, 0.20)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              position: 'relative',
            }}
          >
            {loadingReport || (loadingPreview && !activePreviewDataUrl) ? (
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, padding: 16, textAlign: 'center' }}>
                <RotateCw size={18} className="gb-spin" style={{ color: 'var(--blue-text)' }} />
                <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                  {loadingReport ? t('insights.ui.loading') : t('annual_report.ui.rendering_preview')}
                </span>
              </div>
            ) : activePreviewDataUrl ? (
              <img
                src={activePreviewDataUrl}
                alt={t('annual_report.ui.slide_alt', {
                  index: String(slideIdx + 1),
                  title: currentSlide?.title || '',
                })}
                style={{
                  width: '100%',
                  height: '100%',
                  display: 'block',
                  objectFit: 'contain',
                  opacity: loadingPreview ? 0.6 : 1,
                  transition: 'opacity 140ms ease',
                  pointerEvents: 'none',
                }}
              />
            ) : (
              <span style={{ fontSize: 12.5, color: 'var(--text-secondary)', padding: 16, textAlign: 'center' }}>
                {currentSlide?.title || '—'}
              </span>
            )}

            {/* Left / Right Invisible Click Zones */}
            {showPrevArrow && (
              <div
                onClick={() => setSlideIdx((p) => Math.max(0, p - 1))}
                style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: '22%', cursor: 'pointer', zIndex: 4 }}
              />
            )}
            {showNextArrow && (
              <div
                onClick={() => setSlideIdx((p) => Math.min(Math.max(0, slides.length - 1), p + 1))}
                style={{ position: 'absolute', right: 0, top: 0, bottom: 0, width: '22%', cursor: 'pointer', zIndex: 4 }}
              />
            )}

            {/* Floating Translucent Circular Edge Navigation Arrows */}
            {showPrevArrow && (
              <button
                type="button"
                data-testid="annual-prev-btn"
                aria-label={t('annual_report.ui.prev')}
                onClick={(e) => {
                  e.stopPropagation();
                  setSlideIdx((p) => Math.max(0, p - 1));
                }}
                style={{
                  position: 'absolute',
                  left: 10,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  width: 34,
                  height: 34,
                  borderRadius: '50%',
                  border: '0.75px solid rgba(255,255,255,0.28)',
                  background: isDark ? 'rgba(20, 23, 30, 0.72)' : 'rgba(255, 255, 255, 0.84)',
                  color: isDark ? '#f8fafc' : '#0f172a',
                  backdropFilter: 'blur(12px)',
                  boxShadow: '0 4px 14px rgba(0, 0, 0, 0.16)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: 'pointer',
                  opacity: stageHovered ? 0.94 : 0.30,
                  transition: 'opacity 150ms ease',
                  zIndex: 6,
                }}
              >
                <ChevronLeft size={16} />
              </button>
            )}

            {showNextArrow && (
              <button
                type="button"
                data-testid="annual-next-btn"
                aria-label={t('annual_report.ui.next')}
                onClick={(e) => {
                  e.stopPropagation();
                  setSlideIdx((p) => Math.min(Math.max(0, slides.length - 1), p + 1));
                }}
                style={{
                  position: 'absolute',
                  right: 10,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  width: 34,
                  height: 34,
                  borderRadius: '50%',
                  border: '0.75px solid rgba(255,255,255,0.28)',
                  background: isDark ? 'rgba(20, 23, 30, 0.72)' : 'rgba(255, 255, 255, 0.84)',
                  color: isDark ? '#f8fafc' : '#0f172a',
                  backdropFilter: 'blur(12px)',
                  boxShadow: '0 4px 14px rgba(0, 0, 0, 0.16)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: 'pointer',
                  opacity: stageHovered ? 0.94 : 0.30,
                  transition: 'opacity 150ms ease',
                  zIndex: 6,
                }}
              >
                <ChevronRight size={16} />
              </button>
            )}

            {/* Floating Bottom Toast (Zero Permanent Footer) */}
            {toastState && (
              <div
                role="status"
                data-testid="annual-floating-toast"
                style={{
                  position: 'absolute',
                  bottom: 16,
                  left: '50%',
                  transform: 'translateX(-50%)',
                  background: toastState.isError
                    ? 'rgba(220, 38, 38, 0.94)'
                    : isDark
                    ? 'rgba(248, 250, 252, 0.94)'
                    : 'rgba(15, 23, 42, 0.90)',
                  color: toastState.isError ? '#ffffff' : isDark ? '#0f172a' : '#ffffff',
                  fontSize: 12,
                  fontWeight: 600,
                  padding: '7px 14px',
                  borderRadius: 999,
                  boxShadow: '0 8px 24px rgba(0, 0, 0, 0.24)',
                  whiteSpace: 'nowrap',
                  maxWidth: '90%',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  pointerEvents: 'none',
                  zIndex: 20,
                }}
              >
                {toastState.text}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Fallback narrow 3:4 vertical gallery modal used when running outside the Tauri multi-window desktop runtime
 * (e.g. browser preview / Playwright UI smoke checks). Desktop runtime opens the standalone `annual` window.
 */
export function AnnualReportModal({
  open,
  initialYear,
  availableYears,
  accountId,
  environmentId,
  scopeLabel,
  onClose,
}: ModalProps) {
  const { t, locale, isDark } = useAppShell();
  const dismissSubmenuRef = useRef<(() => boolean) | null>(null);
  const handleModalClose = useCallback(() => {
    if (dismissSubmenuRef.current?.()) {
      return;
    }
    onClose();
  }, [onClose]);
  if (!open) return null;

  const modalNode = (
    <Modal
      open={open}
      onClose={handleModalClose}
      maxWidth={418}
      ariaLabelledBy="gb-annual-report-title"
    >
      <span id="gb-annual-report-title" style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
        {t('annual_report.ui.window_title')}
      </span>
      <div style={{ width: '100%', height: 'min(590px, calc(100vh - 28px))', overflow: 'hidden' }}>
        <AnnualReportGallery
          active={open}
          initialYear={initialYear}
          availableYears={availableYears}
          accountId={accountId}
          environmentId={environmentId}
          scopeLabel={scopeLabel}
          locale={locale}
          isDark={isDark}
          t={t}
          standalone={false}
          dismissSubmenuRef={dismissSubmenuRef}
          onClose={onClose}
        />
      </div>
    </Modal>
  );

  return typeof document !== 'undefined' ? createPortal(modalNode, document.body) : modalNode;
}
