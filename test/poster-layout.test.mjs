import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { layoutFlexColumn } from '../dist/poster/layout.js';
import { planSlide05Layout } from '../dist/poster/slides/slide-05-memorable-moments.js';
import { planSlide06Layout } from '../dist/poster/slides/slide-06-passport.js';
import { buildPosterAuditFixtures } from '../tools/poster-audit-fixtures.mjs';

const FOOTER_Y = 1920 - 66;
const INNER_W = 1080 - 64 * 2;

test('layoutFlexColumn: natural fit, proportional fill, residual spread, overflow compression', () => {
  // Exact fit: no fill, no residual.
  const exact = layoutFlexColumn(0, 300, [{ h: 100 }, { h: 100 }], [{ base: 100 }]);
  assert.deepEqual(exact.y, [0, 200]);
  assert.equal(exact.fill, 0);
  assert.equal(exact.residual, 0);

  // Slack below capacity: every item/gap grows by the same fraction of its cap; containers hug content.
  const half = layoutFlexColumn(0, 400, [{ h: 100, cap: 100 }, { h: 100, cap: 100 }], [{ base: 0, cap: 0 }]);
  assert.equal(half.fill, 1);
  assert.deepEqual(half.h, [200, 200]);
  const part = layoutFlexColumn(0, 300, [{ h: 100, cap: 100 }, { h: 100, cap: 100 }], [{ base: 0 }]);
  assert.equal(part.fill, 0.5);
  assert.deepEqual(part.h, [150, 150]);

  // Slack beyond capacity: remainder spreads over inner gaps (1 share) + outer margins (0.5 each),
  // never into a single container.
  const spread = layoutFlexColumn(0, 600, [{ h: 100 }, { h: 100 }, { h: 100 }], [{ base: 50 }, { base: 50 }]);
  assert.equal(spread.residual, 200);
  assert.deepEqual(spread.h, [100, 100, 100]);
  assert.equal(spread.topMargin, spread.bottomMargin);
  assert.ok(Math.max(...spread.gaps) <= 50 + 200 / 3 + 0.1);

  // Overflow: gaps compress to 50% before overflow is reported.
  const tight = layoutFlexColumn(0, 260, [{ h: 100 }, { h: 100 }], [{ base: 100 }]);
  assert.deepEqual(tight.gaps, [60]);
  assert.equal(tight.overflow, 0);
  const over = layoutFlexColumn(0, 200, [{ h: 100 }, { h: 100 }], [{ base: 100 }]);
  assert.equal(over.overflow, 50);

  assert.throws(() => layoutFlexColumn(0, 100, [{ h: 10 }, { h: 10 }], []), /expected 1 gaps/);
});

test('Replay Ch.05/06 vertical budget: no overflow and no concentrated void across load profiles', () => {
  const fixtures = buildPosterAuditFixtures();
  for (const [label, annual] of Object.entries(fixtures)) {
    const isEn = annual.locale === 'en';
    for (const hideCost of [false, true]) {
      for (const lines of [
        { m1Lines: 1, m2Lines: 1, m2HasSub: true, m3Lines: 1 },
        { m1Lines: 2, m2Lines: 2, m2HasSub: true, m3Lines: 2 },
        { m1Lines: 1, m2Lines: 1, m2HasSub: false, m3Lines: 1 },
      ]) {
        const p5 = planSlide05Layout(annual, { footerY: FOOTER_Y, isEn, hideCost }, lines);
        const tag = `${label} ch05 hideCost=${hideCost} lines=${JSON.stringify(lines)}`;
        assert.equal(p5.stack.overflow, 0, `${tag}: overflow`);
        // Leftover after all elastic capacity is used must stay small per gap (no concentrated void).
        // Empty reports only carry placeholder copy, so they get a slightly looser (still bounded) budget.
        const share5 = p5.stack.residual / (p5.stack.gaps.length + 1);
        const maxShare5 = annual.has_data ? 30 : 40;
        assert.ok(share5 <= maxShare5, `${tag}: residual share ${share5}`);
        assert.ok(p5.stack.topMargin <= 24 && p5.stack.bottomMargin <= 24, `${tag}: margins ${p5.stack.topMargin}/${p5.stack.bottomMargin}`);
        // The cabinet hugs its content: height is natural + fill × cap, never "whatever is left".
        assert.equal(p5.stack.h[3], Math.round((p5.cabinet.h + p5.cabinet.cap * p5.stack.fill) * 10) / 10, `${tag}: cabinet hug`);
      }
    }
    for (const crownBottom of [456, 500]) {
      const p6 = planSlide06Layout(annual, { innerW: INNER_W, footerY: FOOTER_Y }, crownBottom);
      const tag = `${label} ch06 crownBottom=${crownBottom}`;
      assert.equal(p6.stack.overflow, 0, `${tag}: overflow`);
      const share6 = p6.stack.residual / (p6.stack.gaps.length + 1);
      assert.ok(share6 <= 30, `${tag}: residual share ${share6}`);
      // Heatmap card = header + grid/legend block + footer padding (+ shared fill), not leftover space.
      const hmNatural = 72 + p6.heatmap.blockH + 26;
      assert.ok(p6.stack.h[2] - hmNatural <= p6.heatmap.cap + 14 + 0.1, `${tag}: heatmap card hug`);
    }
  }
});

test('Replay Ch.05/06 sources never size containers from leftover page height', () => {
  for (const file of ['slide-05-memorable-moments.ts', 'slide-06-passport.ts']) {
    const src = readFileSync(new URL(`../src/poster/slides/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /footerY\s*-\s*\d+\s*-\s*\w+Y\b/, `${file}: leftover-height container sizing is banned; use layoutFlexColumn`);
  }
});
