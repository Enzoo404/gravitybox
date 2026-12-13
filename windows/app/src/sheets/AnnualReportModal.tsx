import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  FileText,
  FolderDown,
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
  exportPosterPngBatch,
  extractFileName,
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

type ExportKind = 'slide' | 'batch' | 'long' | 'pdf' | 'copy';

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

export function canReuseAnnualPreviewPage(options: {
  previewReadyKey: string;
  expectedPreviewKey: string;
  loadingReport: boolean;
  loadingPreview: boolean;
  page: PosterSvgPage | null;
}): boolean {
  return Boolean(
    !options.loadingReport &&
    !options.loadingPreview &&
    options.previewReadyKey &&
    options.previewReadyKey === options.expectedPreviewKey &&
    options.page &&
    options.page.svg,
  );
}

/**
 * Safe inline SVG renderer for the interactive annual poster stage so CSS reveal animations
 * (.gb-anim-* and .gb-totem-orbit) work identically to macOS WKWebView while stripping any
 * untrusted script/event-handler nodes under strict CSP.
 */
function SafeInlinePosterSvg({
  svg,
  className,
  scrollable = false,
}: {
  svg: string;
  className?: string;
  scrollable?: boolean;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    host.replaceChildren();
    if (!svg.trim()) return;
    try {
      const parsed = new DOMParser().parseFromString(svg, 'image/svg+xml');
      const root = parsed.documentElement;
      if (!root || root.tagName.toLowerCase() !== 'svg') return;
      root
        .querySelectorAll('script, foreignObject, iframe, object, embed, animate, animateTransform, animateMotion, set')
        .forEach((node) => node.remove());
      const walker = parsed.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let el = walker.currentNode as Element | null;
      while (el) {
        for (const attr of Array.from(el.attributes)) {
          const name = attr.name.toLowerCase();
          const localName = (attr.localName || attr.name).toLowerCase();
          const isHref = localName === 'href' || name === 'href' || name === 'xlink:href';
          if (name.startsWith('on') || (isHref && !attr.value.trim().startsWith('#'))) {
            el.removeAttribute(attr.name);
          }
        }
        el = walker.nextNode() as Element | null;
      }
      const imported = document.importNode(root, true);
      imported.style.width = '100%';
      imported.style.height = scrollable ? 'auto' : '100%';
      imported.style.display = 'block';
      host.appendChild(imported);
    } catch {
      // Fallback safely leaves host empty on malformed SVG
    }
    return () => {
      host.replaceChildren();
    };
  }, [svg, scrollable]);

  return (
    <div
      ref={hostRef}
      className={className}
      style={{ width: '100%', height: scrollable ? 'auto' : '100%' }}
    />
  );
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

  const [posterTheme, setPosterTheme] = useState<'dark' | 'light'>(isDark ? 'dark' : 'light');
  const [posterLocale, setPosterLocale] = useState<'zh-Hans' | 'en'>(locale);
  const [hideEquivalentCost, setHideEquivalentCost] = useState(false);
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

  // R-01: Keep theme / locale syncing decoupled from report state so toggling dark mode or
  // refocusing the standalone #annual window never clears reportReadyKey into a permanent blank stage.
  useEffect(() => {
    if (!active) return;
    setPosterTheme(isDark ? 'dark' : 'light');
  }, [active, isDark]);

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
        setSelectedYear(targetYear);
        setPosterTheme(isDark ? 'dark' : 'light');
        setPosterLocale(locale);
        setSlideIdx(0);
        setReport(null);
        setReportReadyKey('');
        setPreviewPages([]);
        setStyleMenuOpen(false);
        setExportMenuOpen(false);
        setExportProgress('');
        setSlideDir(0);
        if (targetScopeBase === scopeBaseSignature) {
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
  const scopeBaseSignature = `${selectedYear}|${accountId}|${environmentId}`;
  const scopeSignature = `${scopeBaseSignature}|${posterLocale}`;
  const expectedPreviewKey = `${scopeSignature}|3:4|${hideEquivalentCost ? 'nocost' : 'cost'}|${posterTheme}|${appliedNickname.trim()}|${report?.snapshot_id ?? ''}`;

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

  // Step 1: Fetch annual report metadata & slides (D7: re-fetch on posterLocale change while preserving slideIdx!)
  useEffect(() => {
    if (!active) return;
    const seq = ++reportSeqRef.current;
    previewSeqRef.current += 1;
    const sameScopeBase = prevScopeBaseRef.current === scopeBaseSignature;
    prevScopeBaseRef.current = scopeBaseSignature;
    setLoadingReport(!sameScopeBase);
    setLoadingPreview(sameScopeBase);
    setPreviewReadyKey('');
    if (!sameScopeBase) {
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
        } else if (reply?.error) {
          showFloatingToast(reply.error, true, 3200);
        }
      } catch (err) {
        if (seq !== reportSeqRef.current) return;
        showFloatingToast(err instanceof Error ? err.message : String(err), true, 3200);
      } finally {
        if (seq === reportSeqRef.current) {
          setLoadingReport(false);
          if (!reportCommitted) {
            setLoadingPreview(false);
          }
        }
      }
    })();
  }, [active, yearPayload, accountId, environmentId, posterLocale, scopeBaseSignature, scopeSignature, reloadNonce, showFloatingToast]);

  const slides: AnnualReportSlide[] = useMemo(
    () => (Array.isArray(report?.slides) ? report.slides : []),
    [report],
  );
  const hasData = report === null ? true : report.has_data !== false && slides.length > 0;

  // Step 2: Fetch canonical 3:4 WYSIWYG preview pages + Page 7 Annual Chronicle Long Scroll
  useEffect(() => {
    if (!active || !reportReadyKey || reportReadyKey !== scopeSignature || !hasData || slides.length === 0) {
      setPreviewReadyKey('');
      return;
    }
    const seq = ++previewSeqRef.current;
    const reqPreviewKey = expectedPreviewKey;
    setPreviewReadyKey('');
    setLoadingPreview(true);
    const safeNickname = appliedNickname.trim() && !looksLikeEmail(appliedNickname) ? appliedNickname.trim() : undefined;

    void (async () => {
      try {
        const basePayload = {
          command: 'insights_poster_svg',
          year: yearPayload,
          accountId,
          environmentId,
          theme: posterTheme,
          locale: posterLocale,
          hideProgressDots: true,
          hideEquivalentCost,
          aspect: '3:4',
          nickname: safeNickname,
          ...(report?.snapshot_id ? { snapshotId: report.snapshot_id } : {}),
        };
        const [pagesReply, longReply] = await Promise.all([
          backendRequest<PosterSvgReply>({ ...basePayload, kind: 'annual_pdf_pages' }),
          backendRequest<PosterSvgReply>({ ...basePayload, kind: 'annual_long' }),
        ]);
        if (seq !== previewSeqRef.current) return;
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
          setPreviewPages(normalized);
          setPreviewReadyKey(reqPreviewKey);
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
    expectedPreviewKey,
    hasData,
    slides.length,
    yearPayload,
    accountId,
    environmentId,
    posterTheme,
    posterLocale,
    hideEquivalentCost,
    appliedNickname,
    report?.snapshot_id,
  ]);

  const totalGalleryPages = hasData && slides.length > 0 ? slides.length + 1 : 0;
  const isOnLongScrollPage = hasData && slides.length > 0 && slideIdx === slides.length;
  const currentSlide = slides[slideIdx] ?? null;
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
          hideEquivalentCost,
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
    hideEquivalentCost,
    currentSlide,
    locale,
    showFloatingToast,
    t,
  ]);

  const handleCopyShareCaption = useCallback(async () => {
    if (!hasData || !report) return;
    setExportMenuOpen(false);
    const isEn = posterLocale === 'en';
    const raw = report as unknown as Record<string, unknown>;
    const isAllTime = raw.is_all_time === true || selectedYear === 'all_time';
    const isRolling365 = raw.is_rolling_365 === true || selectedYear === 'rolling_365';
    const yearNum = typeof raw.year === 'number' ? raw.year : null;
    const period = typeof raw.period_label === 'string' ? raw.period_label : selectedYear;
    const coverageObj = (raw.coverage ?? {}) as Record<string, unknown>;
    const activeDays = Math.max(0, Math.round(Number(coverageObj.active_days ?? 0)));
    const totals = (raw.totals ?? {}) as Record<string, unknown>;
    const totalTokens = Number(totals.total_tokens ?? 0);
    const hitPctRaw = Number(totals.overall_cache_hit_pct ?? 0);
    const savedUsd = Number(totals.total_cache_saved_usd ?? 0);
    const pricingCoverage = String(totals.pricing_coverage ?? '');
    const pricedTokenPct = Number(totals.priced_token_pct ?? 0);
    const modelBond = (raw.model_bond ?? {}) as Record<string, unknown>;
    const topModel = String(modelBond.top_model_display_name ?? modelBond.top_model ?? '').trim();
    const profile = (raw.profile ?? {}) as Record<string, unknown>;
    const archId = String(profile.archetype_id ?? '');
    const rawArchetype = typeof profile.archetype_title === 'string' ? profile.archetype_title.trim() : '';
    const archetype = archId !== 'calibrating' && archId !== 'uncalibrated' ? rawArchetype : '';

    const tokenStr =
      totalTokens >= 1_000_000_000
        ? `${(totalTokens / 1_000_000_000).toFixed(2)}B`
        : totalTokens >= 1_000_000
          ? `${(totalTokens / 1_000_000).toFixed(2)}M`
          : totalTokens >= 1_000
            ? `${(totalTokens / 1_000).toFixed(1)}K`
            : String(Math.round(totalTokens));
    const savedStr =
      savedUsd >= 100
        ? `$${Math.round(savedUsd).toLocaleString('en-US')}`
        : `$${savedUsd.toFixed(2)}`;
    const isPartialPricing = pricingCoverage === 'partial';
    const hasSaved =
      !hideEquivalentCost &&
      pricingCoverage !== 'unpriced' &&
      pricingCoverage !== 'empty' &&
      savedUsd > 0 &&
      (!isPartialPricing || pricedTokenPct > 0);
    const pctStr = Math.abs(pricedTokenPct - Math.round(pricedTokenPct)) < 0.05
      ? `${Math.round(pricedTokenPct)}%`
      : `${pricedTokenPct.toFixed(1)}%`;
    const hitStr = Math.abs(hitPctRaw - Math.round(hitPctRaw)) < 0.05
      ? `${Math.round(hitPctRaw)}%`
      : `${hitPctRaw.toFixed(1)}%`;

    let caption: string;
    if (isEn) {
      const lead = isAllTime
        ? `${activeDays} active days with Antigravity (All Time)`
        : isRolling365
          ? `${activeDays} active days with Antigravity over the last 365 days`
          : yearNum
            ? `${activeDays} active days with Antigravity in ${yearNum}`
            : `${activeDays} active days with Antigravity (${period})`;
      const savingPart = hasSaved
        ? isPartialPricing
          ? `${savedStr} saved on priced subset (${pctStr} priced) via prompt caching`
          : `${savedStr} saved via prompt caching`
        : `${hitStr} prompt cache hit rate`;
      const parts = [
        `${tokenStr} tokens in motion`,
        savingPart,
        ...(topModel ? [`led by ${topModel}`] : []),
      ];
      const personaPart = !archetype
        ? ''
        : isAllTime
          ? ` My persona: ${archetype}.`
          : yearNum
            ? ` My ${yearNum} persona: ${archetype}.`
            : ` My persona: ${archetype}.`;
      caption = `${lead} — ${parts.join(', ')}.${personaPart} #GravityBox`;
    } else {
      const leadZh = isAllTime
        ? `全历史和 Antigravity 并肩编码 ${activeDays} 天`
        : isRolling365
          ? `近 365 天和 Antigravity 并肩编码 ${activeDays} 天`
          : yearNum
            ? `${yearNum}年和 Antigravity 并肩编码 ${activeDays} 天`
            : `${period}和 Antigravity 并肩编码 ${activeDays} 天`;
      const savingPartZh = hasSaved
        ? isPartialPricing
          ? `已计价部分（覆盖 ${pctStr}）缓存省下 ${savedStr}`
          : `上下文缓存省下 ${savedStr}`
        : `缓存综合命中率 ${hitStr}`;
      const partsZh = [
        `${tokenStr} 算力流转`,
        savingPartZh,
        ...(topModel ? [`主力引擎 ${topModel}`] : []),
      ];
      const personaZh = !archetype
        ? ''
        : isAllTime
          ? `——我的工程师画像是「${archetype}」`
          : `——我的年度画像是「${archetype}」`;
      caption = `${leadZh}，${partsZh.join('，')}${personaZh}。#GravityBox`;
    }

    try {
      await navigator.clipboard.writeText(caption);
      showFloatingToast(t('annual_report.ui.copied_share_caption'));
    } catch {
      showFloatingToast(t('annual_report.ui.copy_failed'), true, 3200);
    }
  }, [hasData, report, posterLocale, hideEquivalentCost, selectedYear, showFloatingToast, t]);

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
          hideEquivalentCost,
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
        hideEquivalentCost,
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

          {scopeLabel && (accountId !== 'all' || environmentId !== 'all') && (() => {
            const safeScope = maskText ? maskText(scopeLabel) : scopeLabel;
            return (
              <span
                className="gb-pill gb-pill-neutral"
                title={safeScope}
                style={{
                  fontSize: 10.5,
                  maxWidth: 108,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {safeScope}
              </span>
            );
          })()}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          {/* Edit Popover Trigger (Icon-Only: Theme + Language + Optional Handle) */}
          <div ref={styleMenuRef} style={{ position: 'relative' }}>
            <button
              type="button"
              data-testid="annual-style-btn"
              className={`gb-btn gb-icon-btn${styleMenuOpen ? ' active' : ''}`}
              title={t('annual_report.ui.edit_popover')}
              aria-label={t('annual_report.ui.edit_popover')}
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
                aria-label={t('annual_report.ui.edit_popover')}
                className="gb-dropdown"
                style={{
                  width: 280,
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
                      onClick={() => {
                        if (posterTheme !== 'dark') {
                          setPosterTheme('dark');
                        }
                      }}
                    >
                      {t('insights.ui.export.theme_dark')}
                    </button>
                    <button
                      type="button"
                      className={`gb-segmented-btn${posterTheme === 'light' ? ' active' : ''}`}
                      style={{ height: 22, padding: '0 10px', fontSize: 11.5 }}
                      onClick={() => {
                        if (posterTheme !== 'light') {
                          setPosterTheme('light');
                        }
                      }}
                    >
                      {t('insights.ui.export.theme_light')}
                    </button>
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>
                    {t('annual_report.ui.poster_language_label')}
                  </span>
                  <div className="gb-segmented" role="group" data-testid="annual-poster-language-segment">
                    <button
                      type="button"
                      data-testid="annual-lang-zh"
                      className={`gb-segmented-btn${posterLocale === 'zh-Hans' ? ' active' : ''}`}
                      style={{ height: 22, padding: '0 10px', fontSize: 11.5 }}
                      onClick={() => {
                        if (posterLocale !== 'zh-Hans') {
                          setPosterLocale('zh-Hans');
                        }
                      }}
                    >
                      {t('annual_report.ui.poster_lang_zh')}
                    </button>
                    <button
                      type="button"
                      data-testid="annual-lang-en"
                      className={`gb-segmented-btn${posterLocale === 'en' ? ' active' : ''}`}
                      style={{ height: 22, padding: '0 10px', fontSize: 11.5 }}
                      onClick={() => {
                        if (posterLocale !== 'en') {
                          setPosterLocale('en');
                        }
                      }}
                    >
                      {t('annual_report.ui.poster_lang_en')}
                    </button>
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>
                    {t('annual_report.ui.hide_equivalent_cost')}
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={hideEquivalentCost}
                    aria-label={t('annual_report.ui.hide_equivalent_cost')}
                    data-testid="annual-hide-cost-switch"
                    className="gb-switch"
                    onClick={() => setHideEquivalentCost((prev) => !prev)}
                    style={{
                      width: 34,
                      height: 20,
                      padding: 2,
                      borderRadius: 999,
                      border: 'none',
                      background: hideEquivalentCost ? 'var(--blue)' : 'var(--switch-off)',
                      display: 'inline-flex',
                      alignItems: 'center',
                      cursor: 'pointer',
                      transition: 'background-color 150ms ease',
                      flexShrink: 0,
                    }}
                  >
                    <span
                      className="gb-switch-thumb"
                      style={{
                        width: 16,
                        height: 16,
                        borderRadius: '50%',
                        background: '#ffffff',
                        boxShadow: '0 1px 3px rgba(0,0,0,0.22)',
                        transform: hideEquivalentCost ? 'translateX(14px)' : 'translateX(0)',
                        transition: 'transform 160ms cubic-bezier(0.22, 1, 0.36, 1)',
                      }}
                    />
                  </button>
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

          {/* Unified Share & Export Menu */}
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
                  ? `${t('annual_report.ui.share_menu')} ${exportProgress}`
                  : t('annual_report.ui.share_menu')}
              </span>
            </button>

            {exportMenuOpen && (
              <div
                role="menu"
                className="gb-dropdown"
                style={{ minWidth: 204, right: 0, left: 'auto', zIndex: 60 }}
              >
                <button
                  type="button"
                  role="menuitem"
                  data-testid="annual-copy-image-item"
                  className="gb-dropdown-item"
                  onClick={() => void handleCopyCurrentPoster()}
                >
                  <Copy size={13} />
                  <span>{t('annual_report.ui.copy_image')}</span>
                </button>
                <div className="gb-dropdown-sep" />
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
                  data-testid="annual-export-all-pngs"
                  className="gb-dropdown-item"
                  onClick={() => void handleExport('batch')}
                >
                  <FolderDown size={13} />
                  <span>{t('annual_report.ui.export_all_pngs')}</span>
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
                <div className="gb-dropdown-sep" />
                <button
                  type="button"
                  role="menuitem"
                  data-testid="annual-copy-share-caption"
                  className="gb-dropdown-item"
                  onClick={() => void handleCopyShareCaption()}
                >
                  <Copy size={13} />
                  <span>{t('annual_report.ui.copy_share_caption')}</span>
                </button>
              </div>
            )}
          </div>

          {/* Close Button (Esc / X) */}
          <button
            type="button"
            data-testid="annual-close-btn"
            className="gb-btn gb-btn-ghost gb-icon-btn"
            title={t('common.close_esc')}
            aria-label={t('common.close')}
            style={{ width: 26, height: 26 }}
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {/* 6-Segment Spoiler-Free Story Progress Bar */}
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
            const slideTitle = slide?.title || t('annual_report.ui.long_scroll_title');
            const activeSeg = hasData && idx === slideIdx;
            const visitedSeg = hasData && idx < slideIdx;
            const clickable = hasData && idx < totalGalleryPages;
            return (
              <button
                key={idx}
                type="button"
                disabled={!clickable}
                onClick={() => {
                  if (clickable) navigateToSlide(idx);
                }}
                title={slideTitle || undefined}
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
                  cursor: clickable ? 'pointer' : 'default',
                  background: 'var(--track)',
                  overflow: 'hidden',
                  position: 'relative',
                }}
              >
                <span
                  style={{
                    display: 'block',
                    height: '100%',
                    borderRadius: 999,
                    background: 'var(--blue)',
                    opacity: activeSeg ? 1 : visitedSeg ? 0.5 : 0,
                    width: activeSeg || visitedSeg ? '100%' : '0%',
                    transition: 'width 140ms ease, opacity 140ms ease',
                  }}
                />
              </button>
            );
          })}
        </div>
      )}

      {/* Full-Height Poster Gallery Stage (Zero Footer!) */}
      {hasData && report?.data_availability === 'historical_only' && (
        <div
          data-testid="annual-historical-only-notice"
          style={{
            margin: '0 14px 8px',
            padding: '5px 10px',
            borderRadius: 8,
            fontSize: 11,
            color: 'var(--warning)',
            background: 'var(--warning-soft)',
            border: '0.5px solid var(--warning-border)',
            textAlign: 'center',
            flexShrink: 0,
          }}
        >
          {t('annual_report.ui.historical_only_notice')}
        </div>
      )}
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
              {report?.data_availability === 'unavailable'
                ? t('annual_report.empty.unavailable_title')
                : t('annual_report.ui.empty_title')}
            </div>
            <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.55 }}>
              {report?.data_availability === 'unavailable'
                ? t('annual_report.empty.unavailable_body')
                : t('annual_report.ui.empty_body')}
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
            onMouseEnter={() => setStageHovered(true)}
            onMouseLeave={() => setStageHovered(false)}
            style={{
              width: '100%',
              height: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
              minHeight: 0,
              position: 'relative',
            }}
          >
            {/* Left Outside Safe-Gutter Nav Button (Zero poster text occlusion!) */}
            <div style={{ width: 34, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              {showPrevArrow && (
                <button
                  type="button"
                  data-testid="annual-prev-btn"
                  aria-label={t('annual_report.ui.prev')}
                  onClick={(e) => {
                    e.stopPropagation();
                    navigateToSlide(slideIdx - 1);
                  }}
                  style={{
                    width: 34,
                    height: 34,
                    borderRadius: '50%',
                    border: '0.75px solid var(--border-strong)',
                    background: isDark ? 'rgba(28, 32, 42, 0.76)' : 'rgba(255, 255, 255, 0.88)',
                    color: isDark ? '#f8fafc' : '#0f172a',
                    boxShadow: '0 4px 12px rgba(0, 0, 0, 0.14)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    cursor: 'pointer',
                    opacity: stageHovered ? 0.96 : 0.68,
                    transition: 'opacity 150ms ease',
                  }}
                >
                  <ChevronLeft size={16} />
                </button>
              )}
            </div>

            <div
              data-testid="annual-poster-stage"
              data-slide-index={slideIdx}
              data-slide-total={totalSlides}
              data-poster-aspect="3:4"
              role="region"
              aria-live="polite"
              aria-label={
                currentSlide
                  ? [currentSlide.title, currentSlide.caption, ...(currentSlide.bullets ?? [])]
                      .filter(Boolean)
                      .join(' — ')
                  : isOnLongScrollPage
                    ? t('annual_report.ui.long_scroll_title')
                    : t('annual_report.ui.window_title')
              }
              onWheel={(e) => {
                if (!hasData || totalGalleryPages <= 1) return;
                if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && Math.abs(e.deltaX) > 4) {
                  wheelAccumRef.current += e.deltaX;
                  const now = performance.now();
                  if (Math.abs(wheelAccumRef.current) >= 48 && now - lastSwipeAtRef.current >= 340) {
                    const delta = wheelAccumRef.current > 0 ? 1 : -1;
                    wheelAccumRef.current = 0;
                    lastSwipeAtRef.current = now;
                    navigateToSlide(slideIdx + delta);
                  }
                }
              }}
              onTouchStart={(e) => {
                touchStartXRef.current = e.touches[0]?.clientX ?? null;
              }}
              onTouchEnd={(e) => {
                if (touchStartXRef.current === null) return;
                const dx = (e.changedTouches[0]?.clientX ?? touchStartXRef.current) - touchStartXRef.current;
                touchStartXRef.current = null;
                if (Math.abs(dx) >= 42) {
                  navigateToSlide(slideIdx + (dx < 0 ? 1 : -1));
                }
              }}
              style={{
                height: '100%',
                maxHeight: '100%',
                maxWidth: 'calc(100% - 84px)',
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
                flexShrink: 1,
              }}
            >
              {loadingReport || (loadingPreview && !activePreviewPage?.svg) ? (
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, padding: 16, textAlign: 'center' }}>
                  <RotateCw size={18} className="gb-spin" style={{ color: 'var(--blue-text)' }} />
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    {loadingReport ? t('insights.ui.loading') : t('annual_report.ui.rendering_preview')}
                  </span>
                </div>
              ) : activePreviewPage?.svg ? (
                <>
                  <div
                    className="gb-stage-animated"
                    aria-label={t('annual_report.ui.slide_alt', {
                      index: String(slideIdx + 1),
                      title: currentSlide?.title || t('annual_report.ui.long_scroll_title'),
                    })}
                    style={{
                      width: '100%',
                      height: '100%',
                      position: 'relative',
                      opacity: loadingPreview ? 0.55 : 1,
                      pointerEvents: isOnLongScrollPage ? 'auto' : 'none',
                      overflowY: isOnLongScrollPage ? 'auto' : 'hidden',
                      overflowX: 'hidden',
                    }}
                  >
                    <section
                      key={`${slideIdx}-${posterTheme}-${posterLocale}-${hideEquivalentCost}-${appliedNickname}`}
                      className="slide active"
                      style={{
                        width: '100%',
                        height: isOnLongScrollPage ? 'auto' : '100%',
                        transform: prefersReducedMotion || slideDir === 0 ? 'none' : 'translate3d(0,0,0)',
                        transition: prefersReducedMotion ? 'opacity 120ms ease' : 'opacity 220ms ease, transform 260ms cubic-bezier(0.22, 1, 0.36, 1)',
                      }}
                    >
                      <SafeInlinePosterSvg svg={activePreviewPage.svg} scrollable={isOnLongScrollPage} />
                    </section>
                  </div>
                  {loadingPreview && (
                    <div
                      style={{
                        position: 'absolute',
                        inset: 0,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        background: 'rgba(0,0,0,0.18)',
                        pointerEvents: 'none',
                        zIndex: 10,
                      }}
                    >
                      <RotateCw size={18} className="gb-spin" style={{ color: '#ffffff' }} />
                    </div>
                  )}
                </>
              ) : (
                <span style={{ fontSize: 12.5, color: 'var(--text-secondary)', padding: 16, textAlign: 'center' }}>
                  {currentSlide?.title || t('annual_report.ui.long_scroll_title')}
                </span>
              )}

              {/* Left / Right Invisible Click Zones (disabled on Page 7 scrollable Long Scroll so vertical scroll stays smooth) */}
              {showPrevArrow && !isOnLongScrollPage && (
                <div
                  onClick={() => {
                    navigateToSlide(slideIdx - 1);
                  }}
                  style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: '22%', cursor: 'pointer', zIndex: 4 }}
                />
              )}
              {showNextArrow && !isOnLongScrollPage && (
                <div
                  onClick={() => {
                    navigateToSlide(slideIdx + 1);
                  }}
                  style={{ position: 'absolute', right: 0, top: 0, bottom: 0, width: '22%', cursor: 'pointer', zIndex: 4 }}
                />
              )}
            </div>

            {/* Right Outside Safe-Gutter Nav Button (Zero poster text occlusion!) */}
            <div style={{ width: 34, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              {showNextArrow && (
                <button
                  type="button"
                  data-testid="annual-next-btn"
                  aria-label={t('annual_report.ui.next')}
                  onClick={(e) => {
                    e.stopPropagation();
                    navigateToSlide(slideIdx + 1);
                  }}
                  style={{
                    width: 34,
                    height: 34,
                    borderRadius: '50%',
                    border: '0.75px solid var(--border-strong)',
                    background: isDark ? 'rgba(28, 32, 42, 0.76)' : 'rgba(255, 255, 255, 0.88)',
                    color: isDark ? '#f8fafc' : '#0f172a',
                    boxShadow: '0 4px 12px rgba(0, 0, 0, 0.14)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    cursor: 'pointer',
                    opacity: stageHovered ? 0.96 : 0.68,
                    transition: 'opacity 150ms ease',
                  }}
                >
                  <ChevronRight size={16} />
                </button>
              )}
            </div>
          </div>
        )}

        {/* Floating Bottom Toast (mounted above empty/stage branches so empty-state errors remain visible) */}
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
            {maskText ? maskText(toastState.text) : toastState.text}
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
