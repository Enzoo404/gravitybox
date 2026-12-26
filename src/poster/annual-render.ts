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
import { renderEmptyGuideBody } from './slides/slide-empty-guide.js';
export { renderAnnualLongPosterSvg } from './annual-long.js';

export const ANNUAL_SLIDE_WIDTH = 1080;
export const ANNUAL_SLIDE_HEIGHT = 1440;
export const ANNUAL_SLIDE_PAD_X = 68;
export const ANNUAL_SLIDE_FOOTER_Y = ANNUAL_SLIDE_HEIGHT - 46;

function resolvePosterAspect(_aspect: PosterAspect | undefined): '3:4' {
  // Gravity Replay converges all single-page chapters to 3:4 (1080×1440); legacy '9:16' calls coerce silently.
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
  const nickname = sanitizePosterNickname(options.nickname);

  const width = ANNUAL_SLIDE_WIDTH;
  const height = ANNUAL_SLIDE_HEIGHT;
  const padX = ANNUAL_SLIDE_PAD_X;
  const innerW = width - padX * 2;
  const atm = getChapterAtmosphere(slideId, annual, theme);
  const uid = `r6-${slideId}-${atm.isDark ? 'd' : 'l'}-34`;
  const mastY = 62;
  const footerY = ANNUAL_SLIDE_FOOTER_Y;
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

  const periodSlug = annual.year ? String(annual.year) : annual.is_rolling_365 ? '365d' : 'all-time';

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
      renderAtmosphereShell(width, height, emptyAtm, emptyUid, fullEmptyBody, extraDefs.join(''), true),
    );
    return {
      kind: 'annual_slide',
      width,
      height,
      svg,
      suggestedFilename: `gravitybox-replay-${periodSlug}-start.png`,
    };
  }

  return {
    kind: 'annual_slide',
    width,
    height,
    svg: normalizeSvgRgbaAttributes(renderOrbit(annual, slideId, ctx, nickname, hideProgressDots)),
    suggestedFilename: `gravitybox-replay-${periodSlug}-${slideId}.png`,
  };
}

/**
 * Render one of the 6 Gravity Replay annual report pages in 3:4 Orbit format (1080×1440).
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
 * Render all 6 Gravity Replay chapter pages in 3:4 (for batch PNG export or in-app preview).
 */
export function renderAnnualPageSvgs(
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
    kind: 'annual_pages',
    width: ANNUAL_SLIDE_WIDTH,
    height: ANNUAL_SLIDE_HEIGHT,
    pages,
    suggestedFilename: `gravitybox-replay-${periodSlug}-pages.png`,
  };
}
