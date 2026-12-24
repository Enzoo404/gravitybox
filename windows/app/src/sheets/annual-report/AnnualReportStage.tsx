import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import { ChevronLeft, ChevronRight, RotateCw, Sparkles } from 'lucide-react';
import type {
  AnnualReportPayload,
  AnnualReportSlide,
  PosterSvgPage,
} from '../../lib/types';
import { SafeInlinePosterSvg } from './poster-helpers';

export interface AnnualReportStageProps {
  hasData: boolean;
  loadFailed?: boolean;
  onRetry?: () => void;
  totalSlides: number;
  totalGalleryPages: number;
  slides: AnnualReportSlide[];
  slideIdx: number;
  slideDir: -1 | 0 | 1;
  currentSlide: AnnualReportSlide | null;
  isOnLongScrollPage: boolean;
  report: AnnualReportPayload | null;
  loadingReport: boolean;
  loadingPreview: boolean;
  activePreviewPage: PosterSvgPage | null;
  alternativeYears: number[];
  selectedYear: string;
  setSelectedYear: (year: string) => void;
  stageHovered: boolean;
  setStageHovered: Dispatch<SetStateAction<boolean>>;
  showPrevArrow: boolean;
  showNextArrow: boolean;
  isDark: boolean;
  posterTheme: 'light' | 'dark';
  posterLocale: 'zh-Hans' | 'en';
  appliedNickname: string;
  prefersReducedMotion: boolean;
  wheelAccumRef: MutableRefObject<number>;
  lastSwipeAtRef: MutableRefObject<number>;
  touchStartXRef: MutableRefObject<number | null>;
  toastState: { text: string; isError: boolean } | null;
  maskText?: (raw: string | undefined | null) => string;
  navigateToSlide: (nextIdx: number) => void;
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
}

export function AnnualReportStage({
  hasData,
  loadFailed,
  onRetry,
  totalSlides,
  totalGalleryPages,
  slides,
  slideIdx,
  slideDir,
  currentSlide,
  isOnLongScrollPage,
  report,
  loadingReport,
  loadingPreview,
  activePreviewPage,
  alternativeYears,
  selectedYear,
  setSelectedYear,
  stageHovered,
  setStageHovered,
  showPrevArrow,
  showNextArrow,
  isDark,
  posterTheme,
  posterLocale,
  appliedNickname,
  prefersReducedMotion,
  wheelAccumRef,
  lastSwipeAtRef,
  touchStartXRef,
  toastState,
  maskText,
  navigateToSlide,
  t,
}: AnnualReportStageProps) {
  return (
    <>
      {/* 6-Segment Spoiler-Free Story Progress Bar */}
      {hasData && (
        <div
          style={{
            padding: '0 14px 4px',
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
                className="gb-focusable"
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
                  height: 18,
                  border: 'none',
                  borderRadius: 6,
                  padding: '7px 0',
                  cursor: clickable ? 'pointer' : 'default',
                  background: 'transparent',
                  position: 'relative',
                  display: 'flex',
                  alignItems: 'center',
                }}
              >
                <span
                  style={{
                    display: 'block',
                    width: '100%',
                    height: 4,
                    borderRadius: 999,
                    background: 'var(--track)',
                    overflow: 'hidden',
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
                </span>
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
              {loadFailed || report?.data_availability === 'unavailable'
                ? t('annual_report.empty.unavailable_title')
                : t('annual_report.ui.empty_title')}
            </div>
            <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.55 }}>
              {loadFailed || report?.data_availability === 'unavailable'
                ? t('annual_report.empty.unavailable_body')
                : t('annual_report.ui.empty_body')}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'center', marginTop: 4 }}>
              {(loadFailed || report?.data_availability === 'unavailable') && onRetry && (
                <button
                  type="button"
                  className="gb-btn gb-btn-sm gb-btn-primary"
                  onClick={onRetry}
                >
                  {t('insights.ui.retry')}
                </button>
              )}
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
                      key={`${slideIdx}-${posterTheme}-${posterLocale}-${appliedNickname}`}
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
    </>
  );
}
