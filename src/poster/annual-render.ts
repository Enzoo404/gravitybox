import {
  ANNUAL_SLIDE_ORDER,
  resolveAnnualSlideId,
  type AnnualReport,
  type AnnualSlideId,
} from '../annual-report.js';
import type {
  AnnualSlideRenderContext,
  PosterAspect,
  PosterRenderOptions,
  PosterRenderResult,
} from './types.js';
import { getChapterAtmosphere } from './tokens.js';
import {
  buildReplayTag,
  normalizeSvgRgbaAttributes,
  sanitizePosterNickname,
} from './text-layout.js';
import {
  renderAtmosphereShell,
  renderEditorialMasthead,
  renderMinimalColophon,
} from './primitives.js';
import { renderSlide01Cover } from './slides/slide-01-cover.js';
import { renderSlide02ModelJourney } from './slides/slide-02-model-journey.js';
import { renderSlide03ComputeAlchemy } from './slides/slide-03-compute-alchemy.js';
import { renderSlide04RhythmDepth } from './slides/slide-04-rhythm-depth.js';
import { renderSlide05MemorableMoments } from './slides/slide-05-memorable-moments.js';
import { renderSlide06Passport } from './slides/slide-06-passport.js';
import { renderEmptyGuideBody } from './slides/slide-empty-guide.js';
export { renderAnnualLongPosterSvg } from './annual-long.js';

function resolvePosterAspect(_aspect: PosterAspect | undefined): '9:16' {
  // Replay 5.1 converges all single-page chapters to pure 9:16 (1080×1920); legacy '3:4' calls coerce silently.
  return '9:16';
}

function renderAnnualSlideInternal(
  annual: AnnualReport,
  slideId: AnnualSlideId,
  options: PosterRenderOptions = {},
): PosterRenderResult {
  const theme = options.theme ?? 'dark';
  resolvePosterAspect(options.aspect);
  const isEn = annual.locale === 'en';
  const hideCost = Boolean(options.hideEquivalentCost);
  const hideProgressDots = Boolean(options.hideProgressDots);
  const forPdf = Boolean(options.forPdf);
  const nickname = sanitizePosterNickname(options.nickname);

  const width = 1080;
  const height = 1920;
  const padX = 64;
  const innerW = width - padX * 2;
  const atm = getChapterAtmosphere(slideId, annual, theme);
  const uid = `r5-${slideId}-${atm.isDark ? 'd' : 'l'}-916`;
  const slideIdx = Math.max(0, ANNUAL_SLIDE_ORDER.indexOf(slideId));
  const mastY = 66;
  const footerY = height - 66;
  const pageStamp = `0${slideIdx + 1} / 0${ANNUAL_SLIDE_ORDER.length}`;
  const tag = buildReplayTag(annual, isEn);

  const extraDefs: string[] = [];
  const ctx: AnnualSlideRenderContext = {
    width,
    height,
    padX,
    innerW,
    isEn,
    hideCost,
    atm,
    uid,
    footerY,
    extraDefs,
  };

  // P3-1 (Option 1A): Empty annual reports render a single clean "Start Recording" onboarding poster
  // instead of 6 hollow placeholder chapters filled with em-dashes.
  if (!annual.has_data) {
    const emptyAtm = getChapterAtmosphere('cover', annual, theme);
    const emptyUid = `r5-empty-${emptyAtm.isDark ? 'd' : 'l'}-916`;
    const emptyCtx: AnnualSlideRenderContext = { ...ctx, atm: emptyAtm, uid: emptyUid };
    const guideBody = renderEmptyGuideBody(annual, emptyCtx);
    const emptyStamp = annual.data_availability === 'unavailable'
      ? (isEn ? 'SCAN UNAVAILABLE' : '扫描暂不可用')
      : (isEn ? 'READY TO RECORD' : '等待首次记录');
    const fullEmptyBody = [
      renderEditorialMasthead(width, padX, mastY, tag, 0, 1, nickname, emptyAtm, emptyUid, true, annual.is_all_time),
      guideBody,
      renderMinimalColophon(width, footerY, padX, emptyAtm, emptyUid, emptyStamp),
    ].join('');
    const svg = normalizeSvgRgbaAttributes(
      renderAtmosphereShell(width, height, emptyAtm, emptyUid, fullEmptyBody, extraDefs.join(''), true, forPdf),
    );
    const periodSlug = annual.year ? String(annual.year) : annual.is_rolling_365 ? '365d' : 'all-time';
    return {
      kind: 'annual_slide',
      width,
      height,
      svg,
      suggestedFilename: `gravitybox-replay-${periodSlug}-start.png`,
    };
  }

  let body: string;
  switch (slideId) {
    case 'cover':
      body = renderSlide01Cover(annual, ctx);
      break;
    case 'model_journey':
      body = renderSlide02ModelJourney(annual, ctx);
      break;
    case 'compute_alchemy':
      body = renderSlide03ComputeAlchemy(annual, ctx);
      break;
    case 'rhythm_and_depth':
      body = renderSlide04RhythmDepth(annual, ctx);
      break;
    case 'memorable_moments':
      body = renderSlide05MemorableMoments(annual, ctx);
      break;
    case 'dev_profile':
    default:
      body = renderSlide06Passport(annual, ctx);
      break;
  }

  const stampedPageStamp = annual.data_availability === 'historical_only'
    ? `${pageStamp} · ${isEn ? 'HISTORY ONLY' : '仅含历史账本'}`
    : pageStamp;
  const fullBody = [
    renderEditorialMasthead(width, padX, mastY, tag, slideIdx, ANNUAL_SLIDE_ORDER.length, nickname, atm, uid, hideProgressDots, annual.is_all_time),
    body,
    renderMinimalColophon(width, footerY, padX, atm, uid, stampedPageStamp),
  ].join('');

  const withArcs = slideId === 'cover' || slideId === 'rhythm_and_depth' || slideId === 'dev_profile';
  const svg = normalizeSvgRgbaAttributes(
    renderAtmosphereShell(width, height, atm, uid, fullBody, extraDefs.join(''), withArcs, forPdf),
  );

  const periodSlug = annual.year ? String(annual.year) : annual.is_rolling_365 ? '365d' : 'all-time';
  return {
    kind: 'annual_slide',
    width,
    height,
    svg,
    suggestedFilename: `gravitybox-replay-${periodSlug}-${slideId}.png`,
  };
}

/**
 * Render one of the 6 Gravity Replay 5.1 annual report chapters in pure 9:16 (1080×1920).
 */
export function renderAnnualSlidePosterSvg(
  annual: AnnualReport,
  slideId: AnnualSlideId | string,
  options: PosterRenderOptions = {},
): PosterRenderResult {
  const canonical = resolveAnnualSlideId(slideId) ?? 'cover';
  return renderAnnualSlideInternal(annual, canonical, options);
}

/**
 * Render the flagship single-image Annual Summary / Developer Passport card (Chapter 06, 9:16).
 */
export function renderAnnualSummaryPosterSvg(
  annual: AnnualReport,
  options: PosterRenderOptions = {},
): PosterRenderResult {
  const res = renderAnnualSlideInternal(annual, 'dev_profile', options);
  const periodSlug = annual.year ? String(annual.year) : annual.is_rolling_365 ? '365d' : 'all-time';
  return {
    ...res,
    kind: 'annual_summary',
    suggestedFilename: `gravitybox-replay-${periodSlug}-passport.png`,
  };
}

/**
 * Render all 6 Gravity Replay 5.1 chapter pages in 9:16 (for batch PNG, multi-page vector PDF, or in-app preview).
 * Pass `forPdf: true` when generating vector PDFs so film-grain rasterization is automatically disabled.
 */
export function renderAnnualPdfPageSvgs(
  annual: AnnualReport,
  options: PosterRenderOptions = {},
): PosterRenderResult {
  const aspect = resolvePosterAspect(options.aspect);
  const pages = !annual.has_data
    ? [renderAnnualSlideInternal(annual, 'cover', { ...options, aspect }).svg ?? '']
    : ANNUAL_SLIDE_ORDER.map(slideId => {
        const rendered = renderAnnualSlideInternal(annual, slideId, { ...options, aspect });
        return rendered.svg ?? '';
      });
  const periodSlug = annual.year ? String(annual.year) : annual.is_rolling_365 ? '365d' : 'all-time';
  return {
    kind: 'annual_pdf_pages',
    width: 1080,
    height: 1920,
    pages,
    suggestedFilename: `gravitybox-replay-${periodSlug}.pdf`,
  };
}
