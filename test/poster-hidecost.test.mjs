import test from 'node:test';
import assert from 'node:assert/strict';

import { ANNUAL_SLIDE_ORDER } from '../dist/annual-report.js';
import {
  renderAnnualLongPosterSvg,
  renderAnnualSlidePosterSvg,
} from '../dist/insights-poster.js';
import { buildPosterAuditFixtures } from '../tools/poster-audit-fixtures.mjs';

function findDollarTextNodes(svg) {
  return [...svg.matchAll(/>([^<]*\$[^<]*)</g)].map(m => m[1].trim());
}

test('G4 hideEquivalentCost: zero dollar signs and zero NaN/undefined across all 6 slides + long scroll', () => {
  const fixtures = buildPosterAuditFixtures();
  let checked = 0;

  for (const [label, annual] of Object.entries(fixtures)) {
    for (const theme of ['dark', 'light']) {
      for (const slideId of ANNUAL_SLIDE_ORDER) {
        const { svg } = renderAnnualSlidePosterSvg(annual, slideId, {
          theme,
          nickname: 'Replay',
          hideEquivalentCost: true,
        });
        checked++;
        const leaks = findDollarTextNodes(svg);
        assert.deepEqual(leaks, [], `${label}/${slideId}/${theme}: leaked $ text: ${JSON.stringify(leaks)}`);
        assert.doesNotMatch(svg, /\bNaN\b|\bundefined\b/, `${label}/${slideId}/${theme}: NaN/undefined in SVG`);
      }

      const { svg: longSvg } = renderAnnualLongPosterSvg(annual, {
        theme,
        nickname: 'Replay',
        hideEquivalentCost: true,
      });
      checked++;
      const longLeaks = findDollarTextNodes(longSvg);
      assert.deepEqual(longLeaks, [], `${label}/long/${theme}: leaked $ text: ${JSON.stringify(longLeaks)}`);
      assert.doesNotMatch(longSvg, /\bNaN\b|\bundefined\b/, `${label}/long/${theme}: NaN/undefined in long SVG`);
    }
  }

  assert.ok(checked >= 12 * 2 * 7, `expected full fixture matrix coverage, got ${checked}`);
});
