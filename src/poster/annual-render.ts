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
import { renderOrbit } from './orbit.js';
import { renderSlide01Cover } from './slides/slide-01-cover.js';
import { renderSlide02ModelJourney } from './slides/slide-02-model-journey.js';
import { renderSlide03ComputeAlchemy } from './slides/slide-03-compute-alchemy.js';
import { renderSlide04RhythmDepth } from './slides/slide-04-rhythm-depth.js';
import { renderSlide05MemorableMoments } from './slides/slide-05-memorable-moments.js';
import { renderSlide06Passport } from './slides/slide-06-passport.js';
import { renderEmptyGuideBody } from './slides/slide-empty-guide.js';
export { renderAnnualLongPosterSvg } from './annual-long.js';

export const ANNUAL_SLIDE_WIDTH = 1080;
export const ANNUAL_SLIDE_HEIGHT = 1440;
export const ANNUAL_SLIDE_PAD_X = 68;
export const ANNUAL_SLIDE_FOOTER_Y = ANNUAL_SLIDE_HEIGHT - 46;

function resolvePosterAspect(_aspect: PosterAspect | undefined): '3:4' {
  // Replay 6.0 Editorial converges all single-page chapters to 3:4 (1080×1440); legacy '9:16' calls coerce silently.
  return '3:4';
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

  const width = ANNUAL_SLIDE_WIDTH;
  const height = ANNUAL_SLIDE_HEIGHT;
  const padX = ANNUAL_SLIDE_PAD_X;
  const innerW = width - padX * 2;
  const atm = getChapterAtmosphere(slideId, annual, theme);
  const uid = `r6-${slideId}-${atm.isDark ? 'd' : 'l'}-34`;
  const slideIdx = Math.max(0, ANNUAL_SLIDE_ORDER.indexOf(slideId));
  const mastY = 62;
  const footerY = ANNUAL_SLIDE_FOOTER_Y;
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

  if (!annual.has_data) {
    const emptyAtm = getChapterAtmosphere('cover', annual, theme);
    const emptyUid = `r6-empty-${emptyAtm.isDark ? 'd' : 'l'}-34`;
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

  const periodSlug = annual.year ? String(annual.year) : annual.is_rolling_365 ? '365d' : 'all-time';
  const page = (svg: string): PosterRenderResult => ({
    kind: 'annual_slide',
    width,
    height,
    svg,
    suggestedFilename: `gravitybox-replay-${periodSlug}-${slideId}.png`,
  });
  if (options.annualStyle === 'orbit') {
    return page(normalizeSvgRgbaAttributes(renderOrbit(annual, slideId, ctx, nickname, hideProgressDots)));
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

  const withArcs = slideId === 'cover' || slideId === 'dev_profile';
  const svg = normalizeSvgRgbaAttributes(
    renderAtmosphereShell(width, height, atm, uid, fullBody, extraDefs.join(''), withArcs, forPdf),
  );

  return page(svg);
}

/**
 * Render one of the 6 Gravity Replay 6.0 annual report pages in 3:4 Editorial format (1080×1440).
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
 * Render the flagship single-image Annual Summary / Developer Passport card (Page 06, 3:4).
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
 * Render all 6 Gravity Replay 6.0 chapter pages in 3:4 (for batch PNG, multi-page vector PDF, or in-app preview).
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
    width: ANNUAL_SLIDE_WIDTH,
    height: ANNUAL_SLIDE_HEIGHT,
    pages,
    suggestedFilename: `gravitybox-replay-${periodSlug}.pdf`,
  };
}
