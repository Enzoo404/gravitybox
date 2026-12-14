import {
  useCallback,
  useEffect,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type { ResolvedLocale } from '../../lib/i18n';
import {
  copyPosterPngToClipboard,
  exportPosterPdf,
  exportPosterPng,
  exportPosterPngBatch,
  extractFileName,
  looksLikeEmail,
} from '../../lib/posterExport';
import { backendRequest } from '../../lib/tauri';
import type {
  AnnualReportPayload,
  AnnualReportSlide,
  PosterSvgPage,
  PosterSvgReply,
} from '../../lib/types';
import {
  canReuseAnnualPreviewPage,
  normalizePosterPages,
  type ExportKind,
} from './poster-helpers';

export interface UseAnnualReportExportParams {
  active: boolean;
  locale: ResolvedLocale;
  styleMenuOpen: boolean;
  setStyleMenuOpen: Dispatch<SetStateAction<boolean>>;
  exportMenuOpen: boolean;
  totalGalleryPages: number;
  navigateToSlide: (nextIdx: number) => void;
  onClose: () => void;
  isSnapshotExpiredFailure: (err: unknown, reply?: { errorCode?: string; error?: string } | null) => boolean;
  exporting: ExportKind | null;
  setExporting: Dispatch<SetStateAction<ExportKind | null>>;
  setExportProgress: Dispatch<SetStateAction<string>>;
  setExportMenuOpen: Dispatch<SetStateAction<boolean>>;
  setToastState: Dispatch<SetStateAction<{ text: string; isError: boolean } | null>>;
  hasData: boolean;
  slides: AnnualReportSlide[];
  appliedNickname: string;
  previewReadyKey: string;
  expectedPreviewKey: string;
  loadingReport: boolean;
  loadingPreview: boolean;
  activePreviewPage: PosterSvgPage | null;
  reportReadyKey: string;
  scopeSignature: string;
  report: AnnualReportPayload | null;
  isOnLongScrollPage: boolean;
  yearPayload: number | 'all_time' | 'rolling_365';
  selectedYear: string;
  accountId: string;
  environmentId: string;
  posterTheme: 'light' | 'dark';
  posterLocale: 'zh-Hans' | 'en';
  currentSlide: AnnualReportSlide | null;
  slideIdx: number;
  previewPages: PosterSvgPage[];
  showFloatingToast: (text: string, isError?: boolean, durationMs?: number) => void;
  handleSnapshotExpired: () => void;
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
}

export function useAnnualReportExport({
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
}: UseAnnualReportExportParams) {
  const handleCopyCurrentPoster = useCallback(async () => {
    if (exporting || !hasData || slides.length === 0) return;
    if (looksLikeEmail(appliedNickname)) {
      showFloatingToast(t('insights.ui.export.nickname_email_rejected'), true, 3200);
      return;
    }
    setExportMenuOpen(false);
    setExporting('copy');
    try {
      const canReuse = canReuseAnnualPreviewPage({
        previewReadyKey,
        expectedPreviewKey,
        loadingReport,
        loadingPreview,
        page: activePreviewPage,
      });
      let page = canReuse ? activePreviewPage : null;
      if (!page) {
        const committedSnapshotId = reportReadyKey === scopeSignature ? report?.snapshot_id : undefined;
        if (!committedSnapshotId) {
          showFloatingToast(t('insights.ui.export.snapshot_expired_refreshing'), true, 4200);
          return;
        }
        const reply = await backendRequest<PosterSvgReply>({
          command: 'insights_poster_svg',
          kind: isOnLongScrollPage ? 'annual_long' : 'annual_slide',
          year: yearPayload,
          accountId,
          environmentId,
          theme: posterTheme,
          locale: posterLocale,
          hideEquivalentCost: true,
          aspect: '3:4',
          ...(isOnLongScrollPage ? {} : { slideId: currentSlide?.id ?? 'cover' }),
          nickname: appliedNickname.trim() || undefined,
          snapshotId: committedSnapshotId,
        });
        if (!reply?.ok || !reply.svg) {
          if (isSnapshotExpiredFailure(null, reply)) {
            handleSnapshotExpired();
            return;
          }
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
      showFloatingToast(t('annual_report.ui.copied_image'));
    } catch (err) {
      if (isSnapshotExpiredFailure(err)) {
        handleSnapshotExpired();
      } else {
        showFloatingToast(err instanceof Error ? err.message : String(err), true, 3200);
      }
    } finally {
      setExporting(null);
    }
  }, [
    exporting,
    hasData,
    slides.length,
    appliedNickname,
    activePreviewPage,
    previewReadyKey,
    expectedPreviewKey,
    loadingReport,
    loadingPreview,
    reportReadyKey,
    scopeSignature,
    report?.snapshot_id,
    yearPayload,
    accountId,
    environmentId,
    posterTheme,
    posterLocale,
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

      if (!e.ctrlKey && !e.metaKey && !e.altKey && /^[1-7]$/.test(e.key)) {
        const idx = Number(e.key) - 1;
        if (idx < totalGalleryPages) {
          e.preventDefault();
          navigateToSlide(idx);
        }
        return;
      }

      const isInteractiveControl = Boolean(
        target?.closest?.('button, a[href], [role="button"], [role="switch"], [role="menuitem"], [role="option"]'),
      );

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        navigateToSlide(slideIdx - 1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        navigateToSlide(slideIdx + 1);
      } else if (e.key === ' ' && !isInteractiveControl) {
        e.preventDefault();
        navigateToSlide(slideIdx + 1);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [active, hasData, slides.length, totalGalleryPages, slideIdx, styleMenuOpen, exportMenuOpen, handleCopyCurrentPoster, navigateToSlide, onClose]);

  const handleExport = async (kind: Exclude<ExportKind, 'copy'>) => {
    if (exporting || !hasData || slides.length === 0) return;
    const committedSnapshotId = reportReadyKey === scopeSignature ? report?.snapshot_id : undefined;
    if (!committedSnapshotId) {
      showFloatingToast(t('insights.ui.export.snapshot_expired_refreshing'), true, 4200);
      return;
    }
    if (looksLikeEmail(appliedNickname)) {
      showFloatingToast(t('insights.ui.export.nickname_email_rejected'), true, 3200);
      return;
    }
    setExportMenuOpen(false);
    setExporting(kind);
    setExportProgress('');
    showFloatingToast(t('insights.ui.export.generating'), false, 15_000);
    try {
      const safeNickname = appliedNickname.trim() || undefined;
      if (kind === 'pdf' || kind === 'batch') {
        const reply = await backendRequest<PosterSvgReply>({
          command: 'insights_poster_svg',
          kind: 'annual_pdf_pages',
          year: yearPayload,
          accountId,
          environmentId,
          theme: posterTheme,
          locale: posterLocale,
          hideEquivalentCost: true,
          aspect: '3:4',
          ...(kind === 'pdf' ? { forPdf: true } : {}),
          nickname: safeNickname,
          snapshotId: committedSnapshotId,
        });
        if (!reply?.ok) {
          if (isSnapshotExpiredFailure(null, reply)) {
            handleSnapshotExpired();
            return;
          }
          showFloatingToast(reply?.error || t('usage_log.export.failed', { error: 'SVG failed' }), true, 3200);
          return;
        }
        const pages = normalizePosterPages(reply.pages, reply.svg, reply.width ?? 1080, reply.height ?? 1440);
        if (pages.length === 0) {
          showFloatingToast(t('usage_log.export.failed', { error: 'Empty pages' }), true, 3200);
          return;
        }
        if (kind === 'batch') {
          const yearSlug = selectedYear.replace(/_/g, '-');
          const res = await exportPosterPngBatch({
            pages: pages.map((p, idx) => ({
              ...p,
              fileName: `gravitybox-replay-${yearSlug}-${String(idx + 1).padStart(2, '0')}-${slides[idx]?.id ?? `page-${idx + 1}`}.png`,
            })),
            dialogTitle: t('annual_report.ui.export_all_dir_prompt'),
            locale,
            onProgress: (completed, total) => setExportProgress(`${completed}/${total}`),
          });
          if (res.canceled) {
            setToastState(null);
            return;
          }
          if (res.saved) {
            showFloatingToast(
              t('annual_report.ui.saved_all_pngs', { count: String(res.count), dir: res.dirName || '' }),
            );
          }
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

      const effectiveLong = kind === 'long' || (kind === 'slide' && isOnLongScrollPage);
      const backendKind = effectiveLong ? 'annual_long' : 'annual_slide';
      const payload: Record<string, unknown> = {
        command: 'insights_poster_svg',
        kind: backendKind,
        year: yearPayload,
        accountId,
        environmentId,
        theme: posterTheme,
        locale: posterLocale,
        hideEquivalentCost: true,
        aspect: '3:4',
        nickname: safeNickname,
        snapshotId: committedSnapshotId,
      };
      if (!effectiveLong) {
        payload.slideId = currentSlide?.id ?? 'cover';
      }
      const reply = await backendRequest<PosterSvgReply>(payload);
      if (!reply?.ok || !reply.svg) {
        if (isSnapshotExpiredFailure(null, reply)) {
          handleSnapshotExpired();
          return;
        }
        showFloatingToast(reply?.error || t('usage_log.export.failed', { error: 'SVG failed' }), true, 3200);
        return;
      }
      const dialogTitle =
        !effectiveLong ? t('annual_report.ui.export_current_png') : t('annual_report.ui.export_long');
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
      if (isSnapshotExpiredFailure(err)) {
        handleSnapshotExpired();
      } else {
        showFloatingToast(
          t('usage_log.export.failed', { error: err instanceof Error ? err.message : String(err) }),
          true,
          3200,
        );
      }
    } finally {
      setExporting(null);
      setExportProgress('');
    }
  };

  return {
    handleCopyCurrentPoster,
    handleExport,
  };
}
