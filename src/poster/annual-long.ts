import { ORBIT_LONG_HEIGHT, renderOrbit } from './orbit.js';
import type { AnnualReport } from '../annual-report.js';
import type { AnnualSlideRenderContext, PosterRenderOptions, PosterRenderResult } from './types.js';
import { getChapterAtmosphere, getLongScrollAtmosphere } from './tokens.js';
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
import { renderEmptyGuideBody } from './slides/slide-empty-guide.js';

/**
 * Render the Orbit Annual Chronicle Long Scroll (1080 × ORBIT_LONG_HEIGHT),
 * or the 3:4 empty onboarding guide when no activity data is available.
 */
export function renderAnnualLongPosterSvg(
  annual: AnnualReport,
  options: PosterRenderOptions = {},
): PosterRenderResult {
  const theme = options.theme ?? 'dark';
  const isEn = annual.locale === 'en';
  const hideCost = Boolean(options.hideEquivalentCost);
  const nickname = sanitizePosterNickname(options.nickname);
  const width = 1080;
  const padX = 68;
  const innerW = width - padX * 2;
  const mastY = 62;
  const tag = buildReplayTag(annual, isEn);
  const periodSlug = annual.year ? String(annual.year) : annual.is_rolling_365 ? '365d' : 'all-time';

  // Empty reports gracefully render the 3:4 empty onboarding page
  if (!annual.has_data) {
    const height = 1440;
    const footerY = height - 46;
    const emptyAtm = getChapterAtmosphere('cover', annual, theme);
    const emptyUid = `r6-long-empty-${emptyAtm.isDark ? 'd' : 'l'}`;
    const extraDefs: string[] = [];
    const emptyCtx: AnnualSlideRenderContext = {
      width,
      height,
      padX,
      innerW,
      isEn,
      hideCost,
      atm: emptyAtm,
      uid: emptyUid,
      footerY,
      extraDefs,
    };
    const emptyStamp = annual.data_availability === 'unavailable'
      ? (isEn ? 'SCAN UNAVAILABLE' : '扫描暂不可用')
      : (isEn ? 'READY TO RECORD' : '等待首次记录');
    const body = [
      renderEditorialMasthead(width, padX, mastY, tag, 0, 1, nickname, emptyAtm, emptyUid, true, annual.is_all_time),
      renderEmptyGuideBody(annual, emptyCtx),
      renderMinimalColophon(width, footerY, padX, emptyAtm, emptyUid, emptyStamp),
    ].join('');
    const svg = normalizeSvgRgbaAttributes(
      renderAtmosphereShell(width, height, emptyAtm, emptyUid, body, extraDefs.join(''), true),
    );
    return {
      kind: 'annual_long',
      width,
      height,
      svg,
      suggestedFilename: `gravitybox-replay-${periodSlug}-start.png`,
    };
  }

  const atm = getLongScrollAtmosphere(annual, theme);
  const uid = `r6-long-${atm.isDark ? 'd' : 'l'}`;
  const svg = renderOrbit(annual, 'chronicle', { isEn, atm, uid, hideCost }, nickname, true);
  return {
    kind: 'annual_long',
    width,
    height: ORBIT_LONG_HEIGHT,
    svg: normalizeSvgRgbaAttributes(svg),
    suggestedFilename: `gravitybox-replay-${periodSlug}-chronicle.png`,
  };
}
