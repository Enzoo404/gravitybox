import { ANNUAL_SLIDE_ORDER, type AnnualReport, type AnnualSlideId } from '../annual-report.js';
import type { AnnualSlideRenderContext } from './types.js';
import { createOrbitCanvas, repeatSvg } from './orbit-geometry.js';
import { renderOrbitChapter } from './orbit-chapters.js';

// The fixed 1080 × 1440 canvas is shared by preview, PNG and vector PDF.

export const ORBIT_LONG_HEIGHT = 3060;

export function renderOrbit(
  annual: AnnualReport,
  chapter: AnnualSlideId | 'chronicle',
  ctx: Pick<AnnualSlideRenderContext, 'isEn' | 'atm' | 'uid' | 'hideCost'>,
  nickname: string,
  hideProgress: boolean,
) {
  const long = chapter === 'chronicle';
  const height = long ? ORBIT_LONG_HEIGHT : 1440;
  const { canvas, backdrop, getDefs } = createOrbitCanvas(annual, chapter, ctx, height);
  const { light, foreground, accent, localize, text, dot } = canvas;

  let artwork = backdrop + renderOrbitChapter(canvas, chapter);

  // The subject and period travel with every shared image, independently of the app chrome.
  const replayPeriod = annual.year ? String(annual.year) : annual.is_rolling_365 ? '365D' : 'ALL TIME';
  const chromeOpacity = light ? '0.88' : '0.9';
  artwork +=
    `<g opacity="${chromeOpacity}">` +
    text(72, 88, 'Antigravity · GravityBox', 27, 600, foreground, 'start', -0.4, 540) +
    text(1008, 88, 'REPLAY / ' + replayPeriod, 24, 540, foreground, 'end', 2.2, 440) +
    '</g>';
  const creditY = height - 45;
  const cleanNick = nickname.replace(/^@+/, '').trim();
  if (cleanNick)
    artwork +=
      `<g opacity="${chromeOpacity}">` +
      text(1008, creditY, '@' + cleanNick, 25, 540, foreground, 'end', 0, 310) +
      '</g>';
  if (annual.data_availability === 'historical_only')
    artwork += text(540, height - 45, localize('仅含历史账本', 'History only'), 25, 500, accent);
  else if (!long && !hideProgress)
    artwork += repeatSvg(ANNUAL_SLIDE_ORDER.length, (i) =>
      dot(480 + i * 24, 1388, 4, foreground, i === ANNUAL_SLIDE_ORDER.indexOf(chapter) ? 0.9 : 0.28),
    );
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="${height}" viewBox="0 0 1080 ${height}" font-family="Helvetica Neue,Arial,PingFang SC,Segoe UI,Microsoft YaHei,sans-serif"><defs>${getDefs()}</defs>${artwork}</svg>`;
}
