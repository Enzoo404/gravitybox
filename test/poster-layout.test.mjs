import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { layoutFlexColumn } from '../dist/poster/layout.js';
import { planSlide01Layout } from '../dist/poster/slides/slide-01-cover.js';
import { planSlide02Layout } from '../dist/poster/slides/slide-02-model-journey.js';
import { planSlide03Layout } from '../dist/poster/slides/slide-03-compute-alchemy.js';
import { planSlide04Layout } from '../dist/poster/slides/slide-04-rhythm-depth.js';
import { planSlide05Layout } from '../dist/poster/slides/slide-05-memorable-moments.js';
import { planSlide06Layout } from '../dist/poster/slides/slide-06-passport.js';
import { planEmptyGuideLayout } from '../dist/poster/slides/slide-empty-guide.js';
import { buildPosterAuditFixtures } from '../tools/poster-audit-fixtures.mjs';
import { auditSvgTexts, effectiveMaxBandForItem, findChrome, findEmptyRects } from '../tools/poster-void-audit.mjs';

const FOOTER_Y = 1440 - 46;
const INNER_W = 1080 - 68 * 2;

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

test('Replay Ch.01/05/06 vertical budget: no overflow and no concentrated void across load profiles', () => {
  const fixtures = buildPosterAuditFixtures();
  for (const [label, annual] of Object.entries(fixtures)) {
    const isEn = annual.locale === 'en';
    for (const quoteLinesCount of [2, 3]) {
      const p1 = planSlide01Layout(annual, { footerY: FOOTER_Y }, { quoteLinesCount });
      const tag1 = `${label} ch01 quoteLines=${quoteLinesCount}`;
      assert.equal(p1.stack.overflow, 0, `${tag1}: overflow`);
      const share1 = p1.stack.residual / (p1.stack.gaps.length + 1);
      assert.ok(share1 <= 48, `${tag1}: residual share ${share1}`);
    }
    if (annual.has_data) {
      const p2 = planSlide02Layout(annual, { footerY: FOOTER_Y });
      const tag2 = `${label} ch02 solo=${p2.isSolo} rest=${p2.restCount}`;
      assert.equal(p2.stack.overflow, 0, `${tag2}: overflow`);
      const share2 = p2.stack.residual / (p2.stack.gaps.length + 1);
      assert.ok(share2 <= 32, `${tag2}: residual share ${share2}`);

      const p3 = planSlide03Layout(annual, { footerY: FOOTER_Y });
      const tag3 = `${label} ch03 series=${p3.hasSeries}`;
      assert.equal(p3.stack.overflow, 0, `${tag3}: overflow`);
      const share3 = p3.stack.residual / (p3.stack.gaps.length + 1);
      assert.ok(share3 <= 36, `${tag3}: residual share ${share3}`);

      const p4 = planSlide04Layout(annual, { footerY: FOOTER_Y });
      const tag4 = `${label} ch04 marathon=${p4.hasMarathon}`;
      assert.equal(p4.stack.overflow, 0, `${tag4}: overflow`);
      const share4 = p4.stack.residual / (p4.stack.gaps.length + 1);
      assert.ok(share4 <= 36, `${tag4}: residual share ${share4}`);
    }
    for (const hideCost of [false, true]) {
      const p5 = planSlide05Layout(annual, { footerY: FOOTER_Y, isEn, hideCost });
      const tag = `${label} ch05 hideCost=${hideCost}`;
      assert.equal(p5.stack.overflow, 0, `${tag}: overflow`);
      const share5 = p5.stack.residual / (p5.stack.gaps.length + 1);
      assert.ok(share5 <= 36, `${tag}: residual share ${share5}`);
      assert.ok(p5.stack.topMargin <= 28 && p5.stack.bottomMargin <= 28, `${tag}: margins ${p5.stack.topMargin}/${p5.stack.bottomMargin}`);
    }
    for (const crownBottom of [442, 474]) {
      const p6 = planSlide06Layout(annual, { innerW: INNER_W, footerY: FOOTER_Y }, crownBottom);
      const tag = `${label} ch06 crownBottom=${crownBottom}`;
      assert.equal(p6.stack.overflow, 0, `${tag}: overflow`);
      const share6 = p6.stack.residual / (p6.stack.gaps.length + 1);
      assert.ok(share6 <= 44, `${tag}: residual share ${share6}`);
      const hmNatural = 68 + p6.heatmap.blockH + 20;
      assert.ok(p6.stack.h[1] - hmNatural <= p6.heatmap.cap + 36 + 0.1, `${tag}: heatmap card hug`);
    }
  }
  const pEmpty = planEmptyGuideLayout({ footerY: FOOTER_Y });
  assert.equal(pEmpty.stack.overflow, 0, 'empty guide: overflow');
  assert.ok(pEmpty.stack.residual / (pEmpty.stack.gaps.length + 1) <= 32, 'empty guide: bounded residual');
});

test('Replay Ch.01/02/03/04/05/06/empty sources never size containers from leftover page height', () => {
  for (const file of ['slide-01-cover.ts', 'slide-02-model-journey.ts', 'slide-03-compute-alchemy.ts', 'slide-04-rhythm-depth.ts', 'slide-05-memorable-moments.ts', 'slide-06-passport.ts', 'slide-empty-guide.ts']) {
    const src = readFileSync(new URL(`../src/poster/slides/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /footerY\s*-\s*\d+\s*-\s*\w+Y\b|footerY\s*-\s*\w+Y\s*-\s*\d+\b/, `${file}: leftover-height container sizing is banned; use layoutFlexColumn`);
  }
});

test('G2 findEmptyRects: detects synthetic 2D void above threshold and passes packed layout', () => {
  const W = 1080;
  const H = 1920;
  const makeGrid = (voidRect) => {
    const luma = new Float32Array(W * H).fill(240);
    // Draw horizontal + vertical texture every 32px except inside voidRect
    for (let y = 110; y < 1836; y++) {
      for (let x = 88; x < 992; x++) {
        if (voidRect && x >= voidRect.x && x < voidRect.x + voidRect.w && y >= voidRect.y && y < voidRect.y + voidRect.h) {
          continue;
        }
        if (y % 32 === 0 || x % 32 === 0) luma[y * W + x] = 40;
      }
    }
    return { width: W, height: H, luma };
  };

  const clean = findEmptyRects(makeGrid(null), { maxRectW: 280, maxRectH: 200 });
  assert.equal(clean.worstViolation, null);
  assert.equal(clean.violations, 0);

  const hollow = findEmptyRects(makeGrid({ x: 200, y: 600, w: 400, h: 280 }), { maxRectW: 280, maxRectH: 200 });
  assert.ok(hollow.worstViolation, 'expected synthetic 400x280 void to trigger G2');
  assert.ok(hollow.worstViolation.w >= 384 && hollow.worstViolation.w <= 408, `width ${hollow.worstViolation.w}`);
  assert.ok(hollow.worstViolation.h >= 264 && hollow.worstViolation.h <= 288, `height ${hollow.worstViolation.h}`);
});

test('G3 auditSvgTexts: catches manufactured overlap, column overflow, and card overflow', async (t) => {
  const chrome = findChrome();
  if (!chrome) {
    t.skip('No Chrome/Chromium installed');
    return;
  }
  const workDir = mkdtempSync(join(tmpdir(), 'gb-g3-test-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const cleanSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="400" viewBox="0 0 1080 400"><g><rect x="64" y="40" width="952" height="300" rx="24" fill="#111" /><text x="100" y="120" font-family="sans-serif" font-size="28" fill="#fff">Line One</text><text x="100" y="200" font-family="sans-serif" font-size="28" fill="#fff">Line Two</text></g></svg>`;
  const brokenSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="400" viewBox="0 0 1080 400"><g><rect x="64" y="40" width="220" height="120" rx="24" fill="#111" /><text x="90" y="100" font-family="sans-serif" font-size="28" fill="#fff">Overlapping Label A</text><text x="100" y="104" font-family="sans-serif" font-size="28" fill="#fff">Overlapping Label B</text></g><text x="960" y="280" font-family="sans-serif" font-size="32" fill="#fff">Overflowing Column Edge</text></svg>`;

  const res = await auditSvgTexts(
    chrome,
    [
      { name: 'clean', width: 1080, height: 400, svg: cleanSvg },
      { name: 'broken', width: 1080, height: 400, svg: brokenSvg },
    ],
    workDir,
  );
  const c = res.get('clean');
  const b = res.get('broken');
  assert.equal(c.overlaps.length, 0);
  assert.equal(c.colOverflows.length, 0);
  assert.equal(c.cardOverflows.length, 0);
  assert.ok(b.overlaps.length >= 1, 'expected overlap to be detected');
  assert.ok(b.colOverflows.length >= 1, 'expected column overflow to be detected');
  assert.ok(b.cardOverflows.length >= 1, 'expected card overflow to be detected');

  // P2 regression: dy-shifted <text> overlapping another line must still be caught
  const dyOverlapSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="400" viewBox="0 0 1080 400"><text x="100" y="100" font-family="sans-serif" font-size="28" fill="#fff">Line A</text><text x="100" y="80" dy="20" font-family="sans-serif" font-size="28" fill="#fff">Line B</text></svg>`;
  const dyRes = await auditSvgTexts(chrome, [{ name: 'dy-overlap', width: 1080, height: 400, svg: dyOverlapSvg }], workDir);
  assert.ok(dyRes.get('dy-overlap').overlaps.length >= 1, 'expected dy-shifted text overlap to be detected');

  // F03 regression: space-separated and comma-separated multi-coord y/dy & leading whitespace must behave identically
  const multiCoordCases = [
    {
      name: 'y-space',
      svg: `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="400" viewBox="0 0 1080 400"><text x="100" y="100" font-family="sans-serif" font-size="28" fill="#fff">FIRST</text><text x="100" y="200 100" font-family="sans-serif" font-size="28" fill="#fff">LABEL</text></svg>`,
    },
    {
      name: 'y-comma',
      svg: `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="400" viewBox="0 0 1080 400"><text x="100" y="100" font-family="sans-serif" font-size="28" fill="#fff">FIRST</text><text x="100" y="200,100" font-family="sans-serif" font-size="28" fill="#fff">LABEL</text></svg>`,
    },
    {
      name: 'dy-space',
      svg: `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="400" viewBox="0 0 1080 400"><text x="100" y="100" font-family="sans-serif" font-size="28" fill="#fff">FIRST</text><text x="100" y="200" dy="0 -100" font-family="sans-serif" font-size="28" fill="#fff">LABEL</text></svg>`,
    },
    {
      name: 'leading-ws',
      svg: `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="400" viewBox="0 0 1080 400"><text x="100" y="100" font-family="sans-serif" font-size="28" fill="#fff">FIRST</text><text x="100" y="80" dy="20" font-family="sans-serif" font-size="28" fill="#fff">  LABEL</text></svg>`,
    },
  ];
  const multiRes = await auditSvgTexts(
    chrome,
    multiCoordCases.map((c) => ({ ...c, width: 1080, height: 400 })),
    workDir,
  );
  for (const c of multiCoordCases) {
    assert.ok(multiRes.get(c.name).overlaps.length >= 1, `${c.name}: expected real overlap to be detected`);
  }

  // P3 regression: --style both must keep editorial at 96px and orbit at 112px
  assert.equal(effectiveMaxBandForItem({ annualStyle: 'editorial' }, { maxBand: 112, maxBandExplicit: false, long: false }), 96);
  assert.equal(effectiveMaxBandForItem({ annualStyle: 'orbit' }, { maxBand: 112, maxBandExplicit: false, long: false }), 112);
  assert.equal(effectiveMaxBandForItem({ annualStyle: 'editorial' }, { maxBand: 80, maxBandExplicit: true, long: false }), 80);
});

test('G3 auditSvgTexts: Orbit cover and chronicle posters pass tight glyph bounds without false-positive overlaps', async (t) => {
  const chrome = findChrome();
  if (!chrome) {
    t.skip('No Chrome/Chromium installed');
    return;
  }
  const { renderAnnualSlidePosterSvg, renderAnnualLongPosterSvg } = await import(
    new URL('../dist/insights-poster.js', import.meta.url).href
  );
  const fixtures = buildPosterAuditFixtures();
  const richEn = fixtures['rich-en'];
  const richZh = fixtures['rich-zh'];
  assert.ok(richEn && richZh);

  const cover = renderAnnualSlidePosterSvg(richEn, 'cover', { annualStyle: 'orbit', theme: 'dark', nickname: 'Replay' });
  const chronicle = renderAnnualLongPosterSvg(richZh, { annualStyle: 'orbit', theme: 'light', nickname: 'Replay' });

  const workDir = mkdtempSync(join(tmpdir(), 'gb-g3-orbit-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const res = await auditSvgTexts(
    chrome,
    [
      { name: 'orbit-cover', width: cover.width, height: cover.height, svg: cover.svg },
      { name: 'orbit-chronicle', width: chronicle.width, height: chronicle.height, svg: chronicle.svg },
    ],
    workDir,
    { colLeft: 60, colRight: 1020 },
  );
  for (const key of ['orbit-cover', 'orbit-chronicle']) {
    const r = res.get(key);
    assert.ok(r, `missing G3 audit result for ${key}`);
    assert.deepEqual(r.overlaps, [], `${key}: unexpected text overlaps`);
    assert.deepEqual(r.colOverflows, [], `${key}: unexpected column overflows`);
    assert.deepEqual(r.cardOverflows, [], `${key}: unexpected card overflows`);
  }
});
