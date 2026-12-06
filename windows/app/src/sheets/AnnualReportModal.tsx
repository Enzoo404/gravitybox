import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  FileText,
  Image as ImageIcon,
  Palette,
  RotateCw,
  Smartphone,
  Sparkles,
  Square,
} from 'lucide-react';
import { Modal } from '../components/Modal';
import { useAppActions, useAppShell } from '../context/AppContext';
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

interface Props {
  open: boolean;
  initialYear?: number;
  availableYears: number[];
  accountId: string;
  environmentId: string;
  scopeLabel?: string;
  onClose: () => void;
}

type PosterAspect = '3:4' | '9:16';
type ExportKind = 'story_9_16' | 'card_3_4' | 'summary' | 'long' | 'pdf' | 'copy';

// Subtle chapter-keyed ambient accents (strictly low-saturation tokens)
const SLIDE_AMBIENT_TONES: Record<string, string> = {
  cover: 'var(--icon-blue-bg)',
  model_mix: 'var(--icon-indigo-bg)',
  monthly_models: 'var(--icon-purple-bg)',
  compute_value: 'var(--icon-emerald-bg)',
  coding_rhythm: 'var(--icon-blue-bg)',
  session_depth: 'var(--icon-teal-bg)',
  milestones: 'var(--icon-amber-bg)',
  dev_profile: 'var(--icon-emerald-bg)',
};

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

export function AnnualReportModal({
  open,
  initialYear,
  availableYears,
  accountId,
  environmentId,
  scopeLabel,
  onClose,
}: Props) {
  const { t, locale, isDark } = useAppShell();
  const { showToast } = useAppActions();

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
  const [aspect, setAspect] = useState<PosterAspect>('3:4');
  const [showQrCode, setShowQrCode] = useState(true);
  const [nickname, setNickname] = useState('');
  const [styleMenuOpen, setStyleMenuOpen] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [exporting, setExporting] = useState<ExportKind | null>(null);
  const [exportProgress, setExportProgress] = useState<string>('');
  const [justCopied, setJustCopied] = useState(false);

  const reportSeqRef = useRef(0);
  const previewSeqRef = useRef(0);
  const wasOpenRef = useRef(false);
  const exportMenuRef = useRef<HTMLDivElement | null>(null);
  const styleMenuRef = useRef<HTMLDivElement | null>(null);
  const nicknameInputRef = useRef<HTMLInputElement | null>(null);

  const nicknameInvalidEmail = looksLikeEmail(nickname);

  // Sync initialYear, current app theme, and cleanly reset session state each time modal opens
  useEffect(() => {
    if (open && !wasOpenRef.current) {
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
    wasOpenRef.current = open;
  }, [open, initialYear, availableYears, isDark]);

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

  // Step 1: Fetch annual report first (serialized with preview to eliminate concurrent double scans)
  useEffect(() => {
    if (!open) return;
    const seq = ++reportSeqRef.current;
    // Cancel any stale preview inflight & clear old year poster immediately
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
          showToast(reply.error, true);
        }
      } catch (err) {
        if (seq !== reportSeqRef.current) return;
        showToast(err instanceof Error ? err.message : String(err), true);
      } finally {
        if (seq === reportSeqRef.current) {
          setLoadingReport(false);
        }
      }
    })();
  }, [open, yearPayload, accountId, environmentId, locale, scopeSignature, showToast]);

  const slides: AnnualReportSlide[] = useMemo(
    () => (Array.isArray(report?.slides) ? report.slides : []),
    [report],
  );
  const hasData = report === null ? true : report.has_data !== false && slides.length > 0;

  // Step 2: Fetch WYSIWYG poster preview pages only AFTER annual_report has settled and has data
  useEffect(() => {
    if (!open || !reportReadyKey || reportReadyKey !== scopeSignature || !hasData || slides.length === 0) {
      return;
    }
    const seq = ++previewSeqRef.current;
    setLoadingPreview(true);
    const defaultH = aspect === '9:16' ? 1920 : 1440;
    const safeNickname = nickname.trim() && !looksLikeEmail(nickname) ? nickname.trim() : undefined;

    const timer = window.setTimeout(async () => {
      try {
        const reply = await backendRequest<PosterSvgReply>({
          command: 'insights_poster_svg',
          kind: 'annual_pdf_pages',
          year: yearPayload,
          accountId,
          environmentId,
          theme: posterTheme,
          showQrCode,
          qrOnAllPages: true,
          aspect,
          nickname: safeNickname,
        });
        if (seq !== previewSeqRef.current) return;
        if (reply?.ok) {
          const normalized = normalizePosterPages(
            reply.pages,
            reply.svg,
            reply.width ?? 1080,
            reply.height ?? defaultH,
          );
          setPreviewPages(normalized);
        }
      } catch {
        // Non-fatal: stage shows clean title fallback
      } finally {
        if (seq === previewSeqRef.current) {
          setLoadingPreview(false);
        }
      }
    }, nickname ? 240 : 0);

    return () => window.clearTimeout(timer);
  }, [
    open,
    reportReadyKey,
    scopeSignature,
    hasData,
    slides.length,
    yearPayload,
    accountId,
    environmentId,
    posterTheme,
    aspect,
    showQrCode,
    nickname,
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
    if (looksLikeEmail(nickname)) {
      showToast(t('insights.ui.export.nickname_email_rejected'), true);
      return;
    }
    setExporting('copy');
    try {
      let page = activePreviewPage;
      if (!page) {
        const defaultH = aspect === '9:16' ? 1920 : 1440;
        const reply = await backendRequest<PosterSvgReply>({
          command: 'insights_poster_svg',
          kind: 'annual_slide',
          year: yearPayload,
          accountId,
          environmentId,
          theme: posterTheme,
          showQrCode,
          aspect,
          slideId: currentSlide?.id ?? 'cover',
          nickname: nickname.trim() || undefined,
        });
        if (!reply?.ok || !reply.svg) {
          throw new Error(reply?.error || t('insights.ui.export.err_invalid'));
        }
        page = {
          svg: reply.svg,
          width: reply.width ?? 1080,
          height: reply.height ?? defaultH,
        };
      }
      await copyPosterPngToClipboard(page.svg, page.width, page.height, locale);
      setJustCopied(true);
      showToast(t('annual_report.ui.copied_image'));
      window.setTimeout(() => setJustCopied(false), 1800);
    } catch {
      showToast(t('annual_report.ui.copy_failed'), true);
    } finally {
      setExporting(null);
    }
  }, [
    exporting,
    hasData,
    slides.length,
    nickname,
    activePreviewPage,
    aspect,
    yearPayload,
    accountId,
    environmentId,
    posterTheme,
    showQrCode,
    currentSlide?.id,
    locale,
    showToast,
    t,
  ]);

  const escapeStateRef = useRef({ open, exportMenuOpen, styleMenuOpen });
  escapeStateRef.current = { open, exportMenuOpen, styleMenuOpen };

  // Layered Escape handling registered once at mount so it always precedes Modal's window listener
  useEffect(() => {
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const st = escapeStateRef.current;
      if (!st.open) return;
      if (st.exportMenuOpen) {
        e.preventDefault();
        e.stopImmediatePropagation();
        setExportMenuOpen(false);
        return;
      }
      if (st.styleMenuOpen) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (document.activeElement === nicknameInputRef.current) {
          nicknameInputRef.current?.blur();
        } else {
          setStyleMenuOpen(false);
        }
      }
    };
    window.addEventListener('keydown', onKeyCapture, true);
    return () => window.removeEventListener('keydown', onKeyCapture, true);
  }, []);

  // Keyboard navigation (ArrowLeft / ArrowRight / Space / Ctrl+C)
  useEffect(() => {
    if (!open) return;
    const onKeyBubble = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c' && !e.shiftKey && !e.altKey) {
        const selection = window.getSelection?.()?.toString() ?? '';
        if (!selection && hasData && slides.length > 0) {
          e.preventDefault();
          void handleCopyCurrentPoster();
        }
        return;
      }

      if (!hasData || slides.length === 0) return;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setSlideIdx((prev) => Math.max(0, prev - 1));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setSlideIdx((prev) => Math.min(Math.max(0, slides.length - 1), prev + 1));
      } else if (e.key === ' ' || e.code === 'Space') {
        if (tag === 'BUTTON') return;
        e.preventDefault();
        setSlideIdx((prev) => Math.min(Math.max(0, slides.length - 1), prev + 1));
      }
    };

    window.addEventListener('keydown', onKeyBubble);
    return () => window.removeEventListener('keydown', onKeyBubble);
  }, [open, hasData, slides.length, handleCopyCurrentPoster]);

  const handleExport = async (kind: Exclude<ExportKind, 'copy'>) => {
    if (exporting || !hasData || slides.length === 0) return;
    setExportMenuOpen(false);
    if (looksLikeEmail(nickname)) {
      showToast(t('insights.ui.export.nickname_email_rejected'), true);
      return;
    }
    setExporting(kind);
    setExportProgress('');
    try {
      const mode =
        kind === 'story_9_16' || kind === 'card_3_4'
          ? 'annual_slide'
          : kind === 'summary'
          ? 'annual_summary'
          : kind === 'long'
          ? 'annual_long'
          : 'annual_pdf_pages';

      const exportAspect: PosterAspect | undefined =
        kind === 'story_9_16' ? '9:16' : kind === 'card_3_4' ? '3:4' : undefined;

      const reply = await backendRequest<PosterSvgReply>({
        command: 'insights_poster_svg',
        kind: mode,
        year: yearPayload,
        accountId,
        environmentId,
        theme: posterTheme,
        showQrCode,
        nickname: nickname.trim() || undefined,
        ...(kind === 'story_9_16' || kind === 'card_3_4'
          ? { slideId: currentSlide?.id ?? 'cover', aspect: exportAspect }
          : {}),
        ...(kind === 'pdf' ? { aspect: '3:4', qrOnAllPages: false } : {}),
      });

      if (!reply?.ok) {
        throw new Error(reply?.error || t('insights.ui.export.err_invalid'));
      }

      const suffix = selectedYear === 'rolling_365' ? '365d' : selectedYear === 'all_time' ? 'all-time' : selectedYear;
      let outcome: { saved: boolean; path?: string; fileName?: string };
      let fallbackFile: string;

      if (kind === 'pdf') {
        const pages = normalizePosterPages(reply.pages, reply.svg, reply.width ?? 1080, reply.height ?? 1440);
        fallbackFile = reply.suggestedFilename || `GravityBox-Replay-${suffix}.pdf`;
        outcome = await exportPosterPdf({
          pages,
          defaultFileName: fallbackFile,
          dialogTitle: t('annual_report.ui.export_pdf'),
          locale,
          onProgress: (cur, tot) => setExportProgress(`${cur}/${tot}`),
        });
      } else {
        if (!reply.svg) throw new Error(t('insights.ui.export.err_invalid'));
        fallbackFile =
          reply.suggestedFilename ||
          (kind === 'story_9_16'
            ? `GravityBox-Replay-${suffix}-${currentSlide?.id ?? 'slide'}-9x16.png`
            : kind === 'card_3_4'
            ? `GravityBox-Replay-${suffix}-${currentSlide?.id ?? 'slide'}-3x4.png`
            : `GravityBox-Replay-${suffix}-${kind}.png`);
        const dialogTitle =
          kind === 'story_9_16'
            ? t('annual_report.ui.export_story_9_16')
            : kind === 'card_3_4'
            ? t('annual_report.ui.export_card_3_4')
            : kind === 'long'
            ? t('annual_report.ui.export_long')
            : t('annual_report.ui.export_summary');
        outcome = await exportPosterPng({
          svg: reply.svg,
          width: reply.width ?? 1080,
          height: reply.height ?? (kind === 'story_9_16' ? 1920 : kind === 'long' ? 3400 : 1440),
          defaultFileName: fallbackFile,
          dialogTitle,
          locale,
        });
      }

      if (outcome.saved) {
        const safeName = extractFileName(outcome.fileName || outcome.path, fallbackFile);
        showToast(t('insights.ui.export.saved', { file: safeName }));
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setExporting(null);
      setExportProgress('');
    }
  };

  const totalSlides = Math.max(1, slides.length || 8);
  const ambientTint = currentSlide?.id ? (SLIDE_AMBIENT_TONES[currentSlide.id] ?? 'var(--icon-blue-bg)') : 'var(--icon-blue-bg)';
  const alternativeYears = useMemo(
    () => discoveredYears.filter((y) => String(y) !== selectedYear),
    [discoveredYears, selectedYear],
  );
  const actionsDisabled = exporting !== null || !hasData || slides.length === 0;

  const modalNode = (
    <Modal open={open} onClose={onClose} maxWidth={820} ariaLabelledBy="gb-annual-report-title">
      <div
        data-testid="annual-report-theater"
        style={{
          display: 'flex',
          flexDirection: 'column',
          height: 'min(640px, calc(100vh - 36px))',
          maxHeight: 'calc(100vh - 36px)',
          minHeight: 0,
          overflow: 'hidden',
        }}
      >
        {/* Fixed Theater Header */}
        <div
          style={{
            padding: '11px 16px 9px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <Sparkles size={15} style={{ color: 'var(--blue-text)', flexShrink: 0 }} />
            <h3
              id="gb-annual-report-title"
              style={{
                margin: 0,
                fontSize: 15.5,
                fontWeight: 700,
                letterSpacing: '-0.015em',
                whiteSpace: 'nowrap',
              }}
            >
              {t('annual_report.ui.window_title')}
            </h3>
            <select
              className="gb-select"
              data-testid="annual-year-select"
              value={selectedYear}
              onChange={(e) => setSelectedYear(e.target.value)}
              aria-label={t('annual_report.ui.window_title')}
              style={{ height: 26, fontSize: 12, padding: '0 8px' }}
            >
              {yearOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
            {scopeLabel && (
              <span
                className="gb-pill gb-pill-neutral"
                style={{ maxWidth: 140, overflow: 'hidden', textOverflow: 'ellipsis' }}
                title={scopeLabel}
              >
                {scopeLabel}
              </span>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexShrink: 0 }}>
            {hasData && slides.length > 0 && (
              <span
                data-testid="annual-slide-counter"
                className="tabular"
                style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary)', marginRight: 2 }}
              >
                {String(slideIdx + 1).padStart(2, '0')} / {String(slides.length).padStart(2, '0')}
              </span>
            )}

            {/* Style Popover Trigger */}
            <div ref={styleMenuRef} style={{ position: 'relative' }}>
              <button
                type="button"
                data-testid="annual-style-btn"
                className="gb-btn gb-btn-sm"
                aria-expanded={styleMenuOpen}
                aria-haspopup="dialog"
                onClick={() => {
                  setExportMenuOpen(false);
                  setStyleMenuOpen((prev) => !prev);
                }}
              >
                <Palette size={13} />
                <span>{t('annual_report.ui.style_popover')}</span>
              </button>

              {styleMenuOpen && (
                <div
                  role="dialog"
                  data-testid="annual-style-popover"
                  aria-label={t('annual_report.ui.customize_heading')}
                  className="gb-dropdown"
                  style={{
                    width: 268,
                    padding: 12,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 10,
                    zIndex: 60,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary)' }}>
                      {t('annual_report.ui.customize_heading')}
                    </span>
                    <div className="gb-segmented" role="group">
                      <button
                        type="button"
                        className={`gb-segmented-btn${posterTheme === 'dark' ? ' active' : ''}`}
                        style={{ height: 22, padding: '0 9px', fontSize: 11.5 }}
                        onClick={() => setPosterTheme('dark')}
                      >
                        {t('insights.ui.export.theme_dark')}
                      </button>
                      <button
                        type="button"
                        className={`gb-segmented-btn${posterTheme === 'light' ? ' active' : ''}`}
                        style={{ height: 22, padding: '0 9px', fontSize: 11.5 }}
                        onClick={() => setPosterTheme('light')}
                      >
                        {t('insights.ui.export.theme_light')}
                      </button>
                    </div>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary)' }}>
                      {t('annual_report.ui.aspect_label')}
                    </span>
                    <div className="gb-segmented" role="group">
                      <button
                        type="button"
                        data-testid="annual-aspect-3-4"
                        className={`gb-segmented-btn${aspect === '3:4' ? ' active' : ''}`}
                        style={{ height: 22, padding: '0 8px', fontSize: 11.5 }}
                        onClick={() => setAspect('3:4')}
                      >
                        {t('annual_report.ui.aspect_3_4')}
                      </button>
                      <button
                        type="button"
                        data-testid="annual-aspect-9-16"
                        className={`gb-segmented-btn${aspect === '9:16' ? ' active' : ''}`}
                        style={{ height: 22, padding: '0 8px', fontSize: 11.5 }}
                        onClick={() => setAspect('9:16')}
                      >
                        {t('annual_report.ui.aspect_9_16')}
                      </button>
                    </div>
                  </div>

                  <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: 12, color: 'var(--text)', cursor: 'pointer' }}>
                    <span>{t('insights.ui.export.qr_toggle')}</span>
                    <input
                      type="checkbox"
                      checked={showQrCode}
                      onChange={(e) => setShowQrCode(e.target.checked)}
                    />
                  </label>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <input
                      ref={nicknameInputRef}
                      type="text"
                      className="gb-input"
                      value={nickname}
                      onChange={(e) => setNickname(e.target.value)}
                      placeholder={t('insights.ui.export.nickname_placeholder')}
                      maxLength={24}
                      style={{
                        width: '100%',
                        height: 28,
                        fontSize: 12,
                        borderColor: nicknameInvalidEmail ? 'var(--danger-border)' : undefined,
                      }}
                    />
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

            {/* One-Click Copy Image (Ctrl+C) */}
            <button
              type="button"
              data-testid="annual-copy-btn"
              className="gb-btn gb-btn-sm"
              disabled={actionsDisabled}
              onClick={() => void handleCopyCurrentPoster()}
            >
              {justCopied ? <Check size={13} style={{ color: 'var(--success)' }} /> : <Copy size={13} />}
              <span>{t('annual_report.ui.copy_image')}</span>
            </button>

            {/* Scenario-Based Export Menu */}
            <div ref={exportMenuRef} style={{ position: 'relative' }}>
              <button
                type="button"
                data-testid="annual-export-btn"
                className="gb-btn gb-btn-sm"
                disabled={actionsDisabled}
                onClick={() => {
                  setStyleMenuOpen(false);
                  setExportMenuOpen((prev) => !prev);
                }}
                aria-expanded={exportMenuOpen}
                aria-haspopup="menu"
              >
                {exporting && exporting !== 'copy' ? <RotateCw size={13} className="gb-spin" /> : <Download size={13} />}
                <span>
                  {exportProgress ? `${t('annual_report.ui.export_menu')} ${exportProgress}` : t('annual_report.ui.export_menu')}
                </span>
                <ChevronDown size={12} style={{ opacity: 0.7 }} />
              </button>
              {exportMenuOpen && (
                <div role="menu" className="gb-dropdown" style={{ minWidth: 212, zIndex: 60 }}>
                  <button
                    type="button"
                    role="menuitem"
                    className="gb-dropdown-item"
                    onClick={() => void handleExport('story_9_16')}
                  >
                    <Smartphone size={13} />
                    <span>{t('annual_report.ui.export_story_9_16')}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="gb-dropdown-item"
                    onClick={() => void handleExport('card_3_4')}
                  >
                    <Square size={13} />
                    <span>{t('annual_report.ui.export_card_3_4')}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="gb-dropdown-item"
                    onClick={() => void handleExport('summary')}
                  >
                    <Download size={13} />
                    <span>{t('annual_report.ui.export_summary')}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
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
                    className="gb-dropdown-item"
                    onClick={() => void handleExport('pdf')}
                  >
                    <FileText size={13} />
                    <span>{t('annual_report.ui.export_pdf')}</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* 8-Segment Spoiler-Free Story Progress Bar */}
        <div
          style={{
            padding: '0 16px 8px',
            display: 'grid',
            gridTemplateColumns: `repeat(${totalSlides}, 1fr)`,
            gap: 6,
            flexShrink: 0,
          }}
        >
          {Array.from({ length: totalSlides }, (_, idx) => {
            const slide = slides[idx];
            const slideTitle = slide?.title || '';
            const active = hasData && idx === slideIdx;
            const visited = hasData && idx < slideIdx;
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
                  height: 4.5,
                  border: 'none',
                  borderRadius: 999,
                  padding: 0,
                  cursor: hasData && idx < slides.length ? 'pointer' : 'default',
                  background: active || visited ? 'var(--blue)' : 'var(--track)',
                  opacity: active ? 1 : visited ? 0.55 : 0.72,
                  transition: 'opacity 140ms ease, background-color 140ms ease',
                }}
              />
            );
          })}
        </div>

        {/* Responsive Centered Poster Theater Stage (fits cleanly in 880x580 without clipping) */}
        <div
          style={{
            flex: 1,
            minHeight: 0,
            position: 'relative',
            padding: '8px 16px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 14,
            overflow: 'hidden',
            background: `radial-gradient(ellipse 68% 72% at 50% 50%, ${ambientTint} 0%, transparent 72%)`,
          }}
        >
          {!loadingReport && !hasData ? (
            <div
              data-testid="annual-empty-state"
              className="gb-card"
              style={{
                maxWidth: 420,
                padding: '24px 24px',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 12,
                textAlign: 'center',
              }}
            >
              <span
                className="gb-icon-well gb-icon-well--blue"
                style={{ width: 38, height: 38, borderRadius: 11 }}
              >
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
            <>
              <button
                type="button"
                className="gb-btn gb-icon-btn"
                aria-label={t('annual_report.ui.prev')}
                disabled={slideIdx <= 0 || loadingReport}
                onClick={() => setSlideIdx((p) => Math.max(0, p - 1))}
                style={{ width: 34, height: 34, borderRadius: 999, flexShrink: 0 }}
              >
                <ChevronLeft size={16} />
              </button>

              <div
                style={{
                  flex: 1,
                  minWidth: 0,
                  height: '100%',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  overflow: 'hidden',
                }}
              >
                <div
                  data-testid="annual-poster-stage"
                  style={{
                    height: '100%',
                    maxHeight: '100%',
                    maxWidth: '100%',
                    aspectRatio: aspect === '9:16' ? '9 / 16' : '3 / 4',
                    borderRadius: 16,
                    overflow: 'hidden',
                    border: '1px solid var(--border-strong)',
                    background: 'var(--subcard)',
                    boxShadow: '0 14px 36px rgba(0, 0, 0, 0.22)',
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
                      }}
                    />
                  ) : (
                    <span style={{ fontSize: 12.5, color: 'var(--text-secondary)', padding: 16, textAlign: 'center' }}>
                      {currentSlide?.title || '—'}
                    </span>
                  )}
                </div>
              </div>

              <button
                type="button"
                className="gb-btn gb-icon-btn"
                aria-label={t('annual_report.ui.next')}
                disabled={slideIdx >= slides.length - 1 || loadingReport}
                onClick={() => setSlideIdx((p) => Math.min(Math.max(0, slides.length - 1), p + 1))}
                style={{ width: 34, height: 34, borderRadius: 999, flexShrink: 0 }}
              >
                <ChevronRight size={16} />
              </button>
            </>
          )}
        </div>

        {/* Fixed Global Footer */}
        <div
          data-testid="annual-modal-footer"
          style={{
            padding: '10px 16px',
            borderTop: '0.5px solid var(--divider)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            flexShrink: 0,
          }}
        >
          <span
            style={{
              fontSize: 11.5,
              color: 'var(--text-tertiary)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              minWidth: 0,
            }}
          >
            {loadingPreview ? t('annual_report.ui.rendering_preview') : t('annual_report.ui.privacy_hint')}
          </span>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            {hasData && slides.length > 0 && (
              <>
                <button
                  type="button"
                  className="gb-btn gb-btn-sm"
                  disabled={slideIdx <= 0}
                  onClick={() => setSlideIdx((p) => Math.max(0, p - 1))}
                >
                  <ChevronLeft size={13.5} />
                  <span>{t('annual_report.ui.prev')}</span>
                </button>
                <button
                  type="button"
                  className="gb-btn gb-btn-sm"
                  disabled={slideIdx >= slides.length - 1}
                  onClick={() => setSlideIdx((p) => Math.min(Math.max(0, slides.length - 1), p + 1))}
                >
                  <span>{t('annual_report.ui.next')}</span>
                  <ChevronRight size={13.5} />
                </button>
              </>
            )}
            <button
              type="button"
              data-testid="annual-done-btn"
              className="gb-btn gb-btn-sm gb-btn-primary"
              onClick={onClose}
            >
              <span>{t('pricing_sheet.done')}</span>
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );

  return typeof document !== 'undefined' ? createPortal(modalNode, document.body) : modalNode;
}
