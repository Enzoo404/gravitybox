export {
  GRAVITYBOX_REPO_SHORT,
  GRAVITYBOX_REPO_URL,
  type PosterAspect,
  type PosterKind,
  type PosterRenderOptions,
  type PosterRenderResult,
  type PosterTheme,
} from './poster/types.js';
export {
  escapeXml,
  sanitizePosterNickname,
} from './poster/text-layout.js';
export {
  renderAnnualLongPosterSvg,
  renderAnnualPdfPageSvgs,
  renderAnnualSlidePosterSvg,
  renderAnnualSummaryPosterSvg,
} from './poster/annual-render.js';
export {
  renderInsightCardPosterSvg,
} from './poster/card-render.js';
