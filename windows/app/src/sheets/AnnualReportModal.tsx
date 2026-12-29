import {
  canCommitAnnualDeck,
  canReuseAnnualPreviewPage,
  hasCommittedAnnualDeck,
  normalizePosterPages,
  shouldSkipAnnualPreviewFetch,
  shouldSkipAnnualReportFetch,
  type CommittedAnnualGalleryState,
  type ExportKind,
} from './annual-report/poster-helpers';
import { useAnnualReportExport } from './annual-report/useAnnualReportExport';
import { AnnualReportTopBar } from './annual-report/AnnualReportTopBar';
import { AnnualReportStage } from './annual-report/AnnualReportStage';
export { canReuseAnnualPreviewPage };

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Modal } from '../components/Modal';
import { useAppShell } from '../context/AppContext';
import {
  looksLikeEmail,
} from '../lib/posterExport';
import { backendRequest, isBackendRequestError } from '../lib/tauri';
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
  maskText?: (raw: string | undefined | null) => string;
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
  maskText,
  standalone = false,
  dismissSubmenuRef,
  onClose,
}: AnnualReportGalleryProps) {
  const availableYearsKey = availableYears.join(',');
  const [discoveredYears, setDiscoveredYears] = useState<number[]>(availableYears);
  useEffect(() => {
    setDiscoveredYears(availableYears);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [availableYearsKey]);

  const yearOptions = useMemo(() => {
    const curYear = new Date().getFullYear();
    const list = Array.from(
      new Set([curYear, ...(initialYear ? [initialYear] : []), ...discoveredYears]),
    ).sort((a, b) => b - a);
    const knownSet = new Set(discoveredYears);
    const noDataSuffix = t('annual_report.ui.year_no_data_suffix');
    return [
      ...list.map((y) => ({
        id: String(y),
        label: knownSet.size > 0 && !knownSet.has(y) ? `${y}${noDataSuffix}` : String(y),
      })),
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
  const [previewReadyKey, setPreviewReadyKey] = useState<string>('');
  const [slideIdx, setSlideIdx] = useState(0);
  const [loadingReport, setLoadingReport] = useState(false);
  const [loadingPreview, setLoadingPreview] = useState(false);

  const [posterTheme, setPosterTheme] = useState<'dark' | 'light'>('dark');
  const [posterLocale, setPosterLocale] = useState<'zh-Hans' | 'en'>(locale);
  const [appliedNickname, setAppliedNickname] = useState('');
  const [nicknameDraft, setNicknameDraft] = useState('');
  const [styleMenuOpen, setStyleMenuOpen] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [exporting, setExporting] = useState<ExportKind | null>(null);
  const [exportProgress, setExportProgress] = useState<string>('');
  const [stageHovered, setStageHovered] = useState(false);
  const [toastState, setToastState] = useState<{ text: string; isError: boolean } | null>(null);
  const [slideDir, setSlideDir] = useState<1 | -1 | 0>(0);

  const reportSeqRef = useRef(0);
  const previewSeqRef = useRef(0);
  const committedRef = useRef<CommittedAnnualGalleryState | null>(null);
  const wasActiveRef = useRef(false);
  const prevStandaloneScopeRef = useRef<string>('');
  const prevScopeBaseRef = useRef<string>('');
  const exportMenuRef = useRef<HTMLDivElement | null>(null);
  const styleMenuRef = useRef<HTMLDivElement | null>(null);
  const nicknameInputRef = useRef<HTMLInputElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const wheelAccumRef = useRef(0);
  const lastSwipeAtRef = useRef(0);
  const touchStartXRef = useRef<number | null>(null);

  const prefersReducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const nicknameInvalidEmail = looksLikeEmail(nicknameDraft);

  const handleApplyNickname = useCallback(() => {
    const trimmed = nicknameDraft.trim().slice(0, 24);
    if (looksLikeEmail(trimmed)) {
      return;
    }
    setPreviewFailed(false);
    setNicknameDraft(trimmed);
    setAppliedNickname(trimmed);
    setStyleMenuOpen(false);
  }, [nicknameDraft]);

  const handleThemeChange = useCallback((nextTheme: 'dark' | 'light') => {
    setPreviewFailed(false);
    setPosterTheme(nextTheme);
  }, []);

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

  // R-01: Keep locale syncing decoupled from report state so refocusing or changing appearance
  // never clears reportReadyKey; Orbit annual posters always open in dark mode by default.
  useEffect(() => {
    if (!active) return;
    setPosterLocale(locale);
  }, [active, locale]);

  // Reset gallery state only when opening from inactive, or when standalone scope parameters actually
  // target a different effective scope than the currently displayed report (T3-03).
  const standaloneScopeKey = `${initialYear ?? ''}|${accountId}|${environmentId}`;
  useEffect(() => {
    if (active) {
      const openingFromInactive = !wasActiveRef.current;
      const standaloneScopeChanged =
        standalone &&
        prevStandaloneScopeRef.current !== '' &&
        prevStandaloneScopeRef.current !== standaloneScopeKey;
      const targetYear = String(initialYear ?? availableYears[0] ?? new Date().getFullYear());
      const targetScopeBase = `${targetYear}|${accountId}|${environmentId}`;
      if (openingFromInactive || (standaloneScopeChanged && targetScopeBase !== scopeBaseSignature)) {
        const hadPriorOpen = prevScopeBaseRef.current !== '';
        committedRef.current = null;
        setSelectedYear(targetYear);
        setPosterTheme('dark');
        setPosterLocale(locale);
        setSlideIdx(0);
        setReport(null);
        setReportReadyKey('');
        setPreviewPages([]);
        setPreviewReadyKey('');
        setReportLoadFailed(false);
        setPreviewFailed(false);
        setStyleMenuOpen(false);
        setExportMenuOpen(false);
        setExportProgress('');
        setSlideDir(0);
        if (hadPriorOpen && targetScopeBase === scopeBaseSignature) {
          setReloadNonce((n) => n + 1);
        }
      } else if (standaloneScopeChanged) {
        setStyleMenuOpen(false);
        setExportMenuOpen(false);
      }
      prevStandaloneScopeRef.current = standaloneScopeKey;
    }
    wasActiveRef.current = active;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, standalone, standaloneScopeKey]);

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

  const [reloadNonce, setReloadNonce] = useState(0);
  const [reportLoadFailed, setReportLoadFailed] = useState(false);
  const [previewFailed, setPreviewFailed] = useState(false);
  const scopeBaseSignature = `${selectedYear}|${accountId}|${environmentId}`;
  const scopeSignature = `${scopeBaseSignature}|${posterLocale}`;
  const expectedPreviewKey = `${scopeSignature}|3:4|${posterTheme}|${appliedNickname.trim()}|${report?.snapshot_id ?? ''}`;

  const handleSnapshotExpired = useCallback(() => {
    setReport((prev) => (prev ? { ...prev, snapshot_id: undefined } : prev));
    setReloadNonce((n) => n + 1);
    showFloatingToast(t('insights.ui.export.snapshot_expired_refreshing'), true, 4200);
  }, [showFloatingToast, t]);

  const isSnapshotExpiredFailure = (err: unknown, reply?: { errorCode?: string; error?: string } | null): boolean => {
    if (isBackendRequestError(err) && err.errorCode === 'snapshot_expired') return true;
    if (reply?.errorCode === 'snapshot_expired') return true;
    const msg = err instanceof Error ? err.message : reply?.error || '';
    return msg.includes('SNAPSHOT_EXPIRED');
  };

  const restoreCommittedDeck = useCallback((): boolean => {
    const committed = committedRef.current;
    if (!hasCommittedAnnualDeck(committed)) return false;
    prevScopeBaseRef.current = committed.scopeBaseSignature;
    setSelectedYear(committed.selectedYear);
    setPosterLocale(committed.posterLocale);
    setPosterTheme(committed.posterTheme);
    setAppliedNickname(committed.appliedNickname);
    setNicknameDraft(committed.appliedNickname);
    setSlideIdx(committed.slideIdx);
    setReport(committed.report);
    setReportReadyKey(committed.reportReadyKey);
    setPreviewPages(committed.previewPages);
    setPreviewReadyKey(committed.previewReadyKey);
    setReportLoadFailed(false);
    setPreviewFailed(false);
    setLoadingReport(false);
    setLoadingPreview(false);
    return true;
  }, []);

  // Step 1: Fetch annual report metadata & slides (D7: re-fetch on posterLocale change while preserving slideIdx!)
  useEffect(() => {
    if (!active) return;
    if (
      shouldSkipAnnualReportFetch({
        committed: committedRef.current,
        reportReadyKey,
        scopeSignature,
        reportLoadFailed,
      })
    ) {
      return;
    }
    const seq = ++reportSeqRef.current;
    previewSeqRef.current += 1;
    const sameScopeBase = prevScopeBaseRef.current === scopeBaseSignature;
    prevScopeBaseRef.current = scopeBaseSignature;
    const hasCommitted = hasCommittedAnnualDeck(committedRef.current);
    setLoadingReport(!sameScopeBase && !hasCommitted);
    setLoadingPreview(sameScopeBase || hasCommitted);
    setReportLoadFailed(false);
    setPreviewFailed(false);
    setPreviewReadyKey('');
    if (!sameScopeBase && !hasCommitted) {
      setReport(null);
      setPreviewPages([]);
    }
    setReportReadyKey('');

    void (async () => {
      let reportCommitted = false;
      try {
        const reply = await backendRequest<AnnualReportReply>({
          command: 'annual_report',
          year: yearPayload,
          accountId,
          environmentId,
          locale: posterLocale,
        });
        if (seq !== reportSeqRef.current) return;
        if (reply?.ok && reply.report) {
          reportCommitted = true;
          if (reply.report.has_data === false || !Array.isArray(reply.report.slides) || reply.report.slides.length === 0) {
            committedRef.current = null;
            setPreviewPages([]);
            setPreviewReadyKey('');
          }
          setReport(reply.report);
          if (!sameScopeBase) {
            setSlideIdx(0);
            setSlideDir(0);
          }
          // D19: Accept explicit empty available_years [] to clear stale years; only preserve when field is absent
          if (Array.isArray(reply.report.available_years)) {
            setDiscoveredYears(reply.report.available_years);
          }
          setReportReadyKey(scopeSignature);
        } else {
          const errMsg = reply?.error || t('common.action_incomplete');
          if (!restoreCommittedDeck()) {
            setReportLoadFailed(true);
          }
          showFloatingToast(errMsg, true, 3200);
        }
      } catch (err) {
        if (seq !== reportSeqRef.current) return;
        const errMsg = err instanceof Error ? err.message : String(err);
        if (!restoreCommittedDeck()) {
          setReportLoadFailed(true);
        }
        showFloatingToast(errMsg, true, 3200);
      } finally {
        if (seq === reportSeqRef.current) {
          setLoadingReport(false);
          if (!reportCommitted) {
            setLoadingPreview(false);
          }
        }
      }
    })();
    return () => {
      reportSeqRef.current += 1;
    };
  }, [active, yearPayload, accountId, environmentId, posterLocale, scopeBaseSignature, scopeSignature, reloadNonce, restoreCommittedDeck, showFloatingToast]);

  const slides: AnnualReportSlide[] = useMemo(
    () => (Array.isArray(report?.slides) ? report.slides : []),
    [report],
  );
  const hasData =
    !reportLoadFailed &&
    !previewFailed &&
    (report === null ? loadingReport : report.has_data !== false && slides.length > 0);

  // Step 2: Progressive WYSIWYG preview hydration — render active slide immediately, then hydrate full 6+1 deck in background
  useEffect(() => {
    if (!active || !reportReadyKey || reportReadyKey !== scopeSignature || !hasData || slides.length === 0) {
      setPreviewReadyKey('');
      return;
    }
    if (
      shouldSkipAnnualPreviewFetch({
        committed: committedRef.current,
        previewReadyKey,
        expectedPreviewKey,
        previewFailed,
      })
    ) {
      return;
    }
    const seq = ++previewSeqRef.current;
    const reqPreviewKey = expectedPreviewKey;
    setPreviewReadyKey('');
    setLoadingPreview(true);
    const safeNickname = appliedNickname.trim() && !looksLikeEmail(appliedNickname) ? appliedNickname.trim() : undefined;
    const totalExpected = slides.length + 1;
    const targetIdx = Math.max(0, Math.min(totalExpected - 1, slideIdx));
    const isLongTarget = targetIdx === slides.length;

    void (async () => {
      let fullDeckDone = false;
      let firstFrameSvg: string | null = null;
      try {
        const basePayload = {
          command: 'insights_poster_svg',
          year: yearPayload,
          accountId,
          environmentId,
          theme: posterTheme,
          locale: posterLocale,
          hideProgressDots: true,
          hideEquivalentCost: true,
          aspect: '3:4',
          nickname: safeNickname,
          ...(report?.snapshot_id ? { snapshotId: report.snapshot_id } : {}),
        };
        const pagesPromise = backendRequest<PosterSvgReply>({ ...basePayload, kind: 'annual_pages' });
        const longPromise = backendRequest<PosterSvgReply>({ ...basePayload, kind: 'annual_long' });

        // Stage 1: Prioritize active page for immediate first frame
        const firstPromise = isLongTarget
          ? longPromise
          : backendRequest<PosterSvgReply>({
              ...basePayload,
              kind: 'annual_slide',
              slideId: slides[targetIdx]?.id ?? 'cover',
            });
        void firstPromise
          .then((firstReply) => {
            if (fullDeckDone || seq !== previewSeqRef.current) return;
            if (firstReply?.ok && typeof firstReply.svg === 'string' && firstReply.svg.trim()) {
              firstFrameSvg = firstReply.svg;
              const sparse: PosterSvgPage[] = Array.from({ length: totalExpected }, () => ({
                width: 1080,
                height: 1440,
                svg: '',
              }));
              sparse[targetIdx] = {
                width: firstReply.width ?? 1080,
                height: firstReply.height ?? (isLongTarget ? 2400 : 1440),
                svg: firstReply.svg,
              };
              setPreviewPages(sparse);
            }
          })
          .catch(() => {
            // Fall through to full deck hydration
          });

        // Stage 2: Background full 6-page + long scroll hydration
        const [pagesReply, longReply] = await Promise.all([pagesPromise, longPromise]);
        if (seq !== previewSeqRef.current) return;
        fullDeckDone = true;
        if (pagesReply?.ok) {
          const normalized = normalizePosterPages(
            pagesReply.pages,
            pagesReply.svg,
            pagesReply.width ?? 1080,
            pagesReply.height ?? 1440,
          );
          if (longReply?.ok && typeof longReply.svg === 'string' && longReply.svg.trim()) {
            normalized.push({
              width: longReply.width ?? 1080,
              height: longReply.height ?? 2400,
              svg: longReply.svg,
            });
          }
          if (normalized.length === 0) {
            const errMsg = pagesReply?.error || t('insights.ui.export.err_render');
            if (!restoreCommittedDeck()) {
              setPreviewFailed(true);
            }
            showFloatingToast(errMsg, true, 3200);
            return;
          }
          // Preserve exact SVG reference for already-painted active slide so SafeInlinePosterSvg skips re-parsing/re-animating
          if (firstFrameSvg && normalized[targetIdx] && normalized[targetIdx].svg === firstFrameSvg) {
            normalized[targetIdx] = { ...normalized[targetIdx], svg: firstFrameSvg };
          }
          setPreviewPages(normalized);
          setPreviewReadyKey(reqPreviewKey);
          if (report && canCommitAnnualDeck(normalized, totalExpected)) {
            committedRef.current = {
              selectedYear,
              posterLocale,
              posterTheme,
              appliedNickname,
              slideIdx: targetIdx,
              scopeBaseSignature,
              report,
              reportReadyKey: scopeSignature,
              previewPages: normalized,
              previewReadyKey: reqPreviewKey,
            };
          }
        } else {
          const errMsg = pagesReply?.error || t('insights.ui.export.err_render');
          if (!restoreCommittedDeck()) {
            setPreviewFailed(true);
          }
          showFloatingToast(errMsg, true, 3200);
        }
      } catch (err) {
        if (seq === previewSeqRef.current) {
          if (isSnapshotExpiredFailure(err)) {
            setReloadNonce((n) => n + 1);
          } else {
            const errMsg = err instanceof Error ? err.message : String(err);
            if (!restoreCommittedDeck()) {
              setPreviewFailed(true);
            }
            showFloatingToast(errMsg, true, 3200);
          }
        }
      } finally {
        if (seq === previewSeqRef.current) {
          setLoadingPreview(false);
        }
      }
    })();
    return () => {
      previewSeqRef.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    active,
    reportReadyKey,
    scopeSignature,
    expectedPreviewKey,
    hasData,
    slides.length,
    yearPayload,
    accountId,
    environmentId,
    posterTheme,
    posterLocale,
    appliedNickname,
    report?.snapshot_id,
  ]);

  const totalGalleryPages = hasData && slides.length > 0 ? slides.length + 1 : 0;
  const isOnLongScrollPage = hasData && slides.length > 0 && slideIdx === slides.length;
  const currentSlide = slides[slideIdx] ?? null;

  useEffect(() => {
    if (committedRef.current && previewReadyKey === expectedPreviewKey) {
      committedRef.current = { ...committedRef.current, slideIdx };
    }
  }, [slideIdx, previewReadyKey, expectedPreviewKey]);
  const activePreviewPage = previewPages[slideIdx] ?? null;

  const navigateToSlide = useCallback(
    (nextIdx: number) => {
      if (!hasData || totalGalleryPages === 0) return;
      const clamped = Math.max(0, Math.min(totalGalleryPages - 1, nextIdx));
      setSlideIdx((prev) => {
        if (clamped === prev) return prev;
        setSlideDir(clamped > prev ? 1 : -1);
        return clamped;
      });
    },
    [hasData, totalGalleryPages],
  );

  const { handleCopyCurrentPoster, handleExport } = useAnnualReportExport({
    active,
    locale,
    styleMenuOpen,
    setStyleMenuOpen,
    exportMenuOpen,
    totalGalleryPages,
    navigateToSlide,
    onClose,
    isSnapshotExpiredFailure,
    exporting,
    setExporting,
    setExportProgress,
    setExportMenuOpen,
    setToastState,
    hasData,
    slides,
    appliedNickname,
    previewReadyKey,
    expectedPreviewKey,
    loadingReport,
    loadingPreview,
    activePreviewPage,
    reportReadyKey,
    scopeSignature,
    report,
    isOnLongScrollPage,
    yearPayload,
    selectedYear,
    accountId,
    environmentId,
    posterTheme,
    posterLocale,
    currentSlide,
    slideIdx,
    previewPages,
    showFloatingToast,
    handleSnapshotExpired,
    t,
  });

  const totalSlides = Math.max(1, totalGalleryPages || 7);
  const actionsDisabled = !hasData || loadingReport || slides.length === 0 || Boolean(exporting);
  const alternativeYears = useMemo(() => {
    const selectedNum = Number(selectedYear);
    return discoveredYears.filter((y) => y !== selectedNum);
  }, [discoveredYears, selectedYear]);

  const showPrevArrow = hasData && !loadingReport && slideIdx > 0;
  const showNextArrow = hasData && !loadingReport && slideIdx < totalGalleryPages - 1;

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
      <AnnualReportTopBar
        standalone={standalone}
        selectedYear={selectedYear}
        setSelectedYear={setSelectedYear}
        yearOptions={yearOptions}
        scopeLabel={scopeLabel}
        accountId={accountId}
        environmentId={environmentId}
        maskText={maskText}
        styleMenuRef={styleMenuRef}
        styleMenuOpen={styleMenuOpen}
        setStyleMenuOpen={setStyleMenuOpen}
        exportMenuRef={exportMenuRef}
        exportMenuOpen={exportMenuOpen}
        setExportMenuOpen={setExportMenuOpen}
        appliedNickname={appliedNickname}
        nicknameDraft={nicknameDraft}
        setNicknameDraft={setNicknameDraft}
        nicknameInputRef={nicknameInputRef}
        nicknameInvalidEmail={nicknameInvalidEmail}
        handleApplyNickname={handleApplyNickname}
        posterTheme={posterTheme}
        setPosterTheme={handleThemeChange}
        posterLocale={posterLocale}
        setPosterLocale={setPosterLocale}
        actionsDisabled={actionsDisabled}
        exporting={exporting}
        exportProgress={exportProgress}
        handleCopyCurrentPoster={handleCopyCurrentPoster}
        handleExport={handleExport}
        onClose={onClose}
        t={t}
      />

      <AnnualReportStage
        hasData={hasData}
        loadFailed={reportLoadFailed || previewFailed}
        onRetry={() => setReloadNonce((n) => n + 1)}
        totalSlides={totalSlides}
        totalGalleryPages={totalGalleryPages}
        slides={slides}
        slideIdx={slideIdx}
        slideDir={slideDir}
        currentSlide={currentSlide}
        isOnLongScrollPage={isOnLongScrollPage}
        report={report}
        loadingReport={loadingReport}
        loadingPreview={loadingPreview}
        activePreviewPage={activePreviewPage}
        alternativeYears={alternativeYears}
        selectedYear={selectedYear}
        setSelectedYear={setSelectedYear}
        stageHovered={stageHovered}
        setStageHovered={setStageHovered}
        showPrevArrow={showPrevArrow}
        showNextArrow={showNextArrow}
        isDark={isDark}
        posterTheme={posterTheme}
        posterLocale={posterLocale}
        appliedNickname={appliedNickname}
        prefersReducedMotion={prefersReducedMotion}
        wheelAccumRef={wheelAccumRef}
        lastSwipeAtRef={lastSwipeAtRef}
        touchStartXRef={touchStartXRef}
        toastState={toastState}
        maskText={maskText}
        navigateToSlide={navigateToSlide}
        t={t}
      />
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
  const { t, locale, isDark, maskText } = useAppShell();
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
      maxWidth={448}
      ariaLabelledBy="gb-annual-report-title"
    >
      <span id="gb-annual-report-title" style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
        {t('annual_report.ui.window_title')}
      </span>
      <div style={{ width: '100%', height: 'min(680px, calc(100vh - 28px))', overflow: 'hidden' }}>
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
          maskText={maskText}
          standalone={false}
          dismissSubmenuRef={dismissSubmenuRef}
          onClose={onClose}
        />
      </div>
    </Modal>
  );

  return typeof document !== 'undefined' ? createPortal(modalNode, document.body) : modalNode;
}
