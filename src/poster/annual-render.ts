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
export { renderAnnualLongPosterSvg } from './annual-long.js';

function resolvePosterAspect(aspect: PosterAspect | undefined): '9:16' | '3:4' {
  return aspect === '3:4' ? '3:4' : '9:16';
}

function renderAnnualSlideInternal(
  annual: AnnualReport,
  slideId: AnnualSlideId,
  options: PosterRenderOptions = {},
): PosterRenderResult {
  const theme = options.theme ?? 'dark';
  const aspect = resolvePosterAspect(options.aspect);
  const is34 = aspect === '3:4';
  const isEn = annual.locale === 'en';
  const hideCost = Boolean(options.hideEquivalentCost);
  const hideProgressDots = Boolean(options.hideProgressDots);
  const nickname = sanitizePosterNickname(options.nickname);

  const width = 1080;
  const height = is34 ? 1440 : 1920;
  const padX = is34 ? 58 : 64;
  const innerW = width - padX * 2;
  const atm = getChapterAtmosphere(slideId, annual, theme);
  const uid = `r5-${slideId}-${atm.isDark ? 'd' : 'l'}-${is34 ? '34' : '916'}`;
  const slideIdx = Math.max(0, ANNUAL_SLIDE_ORDER.indexOf(slideId));
  const mastY = is34 ? 54 : 66;
  const footerY = height - (is34 ? 60 : 66);
  const pageStamp = `0${slideIdx + 1} / 0${ANNUAL_SLIDE_ORDER.length}`;
  const tag = buildReplayTag(annual);

  const extraDefs: string[] = [];
  const ctx: AnnualSlideRenderContext = {
    width,
    height,
    padX,
    innerW,
    is34,
    isEn,
    hideCost,
    atm,
    uid,
    footerY,
    extraDefs,
  };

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

  const fullBody = [
    renderEditorialMasthead(width, padX, mastY, tag, slideIdx, ANNUAL_SLIDE_ORDER.length, nickname, atm, uid, hideProgressDots),
    body,
    renderMinimalColophon(width, footerY, padX, atm, uid, pageStamp),
  ].join('');

  const withArcs = slideId === 'cover' || slideId === 'rhythm_and_depth' || slideId === 'dev_profile';
  const svg = normalizeSvgRgbaAttributes(
    renderAtmosphereShell(width, height, atm, uid, fullBody, extraDefs.join(''), withArcs),
  );

  const periodSlug = annual.year ? String(annual.year) : annual.is_rolling_365 ? '365d' : 'all-time';
  const aspectSuffix = is34 ? '-3x4' : '';
  return {
    kind: 'annual_slide',
    width,
    height,
    svg,
    suggestedFilename: `gravitybox-replay-${periodSlug}-${slideId}${aspectSuffix}.png`,
  };
}

/**
 * Render one of the 6 Gravity Replay 5.0 annual report chapters in 9:16 (1080×1920)
 * or dedicated 3:4 (1080×1440) editorial composition.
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
 * Render the flagship single-image Annual Summary / Developer Passport card (Chapter 06).
 * Honors requested aspect ('9:16' default, or '3:4') and hideEquivalentCost.
 */
export function renderAnnualSummaryPosterSvg(
  annual: AnnualReport,
  options: PosterRenderOptions = {},
): PosterRenderResult {
  const res = renderAnnualSlideInternal(annual, 'dev_profile', options);
  const periodSlug = annual.year ? String(annual.year) : annual.is_rolling_365 ? '365d' : 'all-time';
  const aspectSuffix = resolvePosterAspect(options.aspect) === '3:4' ? '-3x4' : '';
  return {
    ...res,
    kind: 'annual_summary',
    suggestedFilename: `gravitybox-replay-${periodSlug}-passport${aspectSuffix}.png`,
  };
}

/**
 * Render all 6 Gravity Replay 5.0 chapter pages (for batch PNG, multi-page vector PDF, or in-app preview).
 * Honors requested aspect ('9:16' default, or '3:4'), hideProgressDots, and hideEquivalentCost.
 */
export function renderAnnualPdfPageSvgs(
  annual: AnnualReport,
  options: PosterRenderOptions = {},
): PosterRenderResult {
  const aspect = resolvePosterAspect(options.aspect);
  const pages = ANNUAL_SLIDE_ORDER.map(slideId => {
    const rendered = renderAnnualSlideInternal(annual, slideId, { ...options, aspect });
    return rendered.svg ?? '';
  });
  const height = aspect === '3:4' ? 1440 : 1920;
  const periodSlug = annual.year ? String(annual.year) : annual.is_rolling_365 ? '365d' : 'all-time';
  return {
    kind: 'annual_pdf_pages',
    width: 1080,
    height,
    pages,
    suggestedFilename: `gravitybox-replay-${periodSlug}.pdf`,
  };
}
