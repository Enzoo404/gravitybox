import assert from 'node:assert/strict';
import test from 'node:test';

import { buildSmoothCurvePath } from '../dist/poster/card-primitives.js';
import { buildChronologicalEras, formatEraRangeLabel } from '../dist/poster/primitives.js';

function makeMonth(month, model, display_name) {
  return {
    month,
    model,
    display_name,
    tokens: 1000,
    requests: 10,
    share_pct: 60,
  };
}

test('buildChronologicalEras: merges consecutive same-model months and preserves non-consecutive eras', () => {
  assert.deepEqual(buildChronologicalEras([], true), []);

  const months = [
    makeMonth('2025-01', 'claude-3-7-sonnet', 'Claude 3.7 Sonnet'),
    makeMonth('2025-02', 'claude-3-7-sonnet', 'Claude 3.7 Sonnet'),
    makeMonth('2025-03', 'gemini-2.5-pro', 'Gemini 2.5 Pro'),
    makeMonth('2025-04', 'claude-3-7-sonnet', 'Claude 3.7 Sonnet'),
    makeMonth('2025-05', '', ''),
  ];

  const erasDark = buildChronologicalEras(months, true);
  assert.equal(erasDark.length, 4);

  assert.equal(erasDark[0].startIdx, 0);
  assert.equal(erasDark[0].endIdx, 1);
  assert.equal(erasDark[0].startMonth, '2025-01');
  assert.equal(erasDark[0].endMonth, '2025-02');
  assert.equal(erasDark[0].model, 'Claude 3.7 Sonnet');
  assert.ok(erasDark[0].color.length > 0);

  assert.equal(erasDark[1].startIdx, 2);
  assert.equal(erasDark[1].endIdx, 2);
  assert.equal(erasDark[1].startMonth, '2025-03');
  assert.equal(erasDark[1].endMonth, '2025-03');
  assert.equal(erasDark[1].model, 'Gemini 2.5 Pro');

  assert.equal(erasDark[2].startIdx, 3);
  assert.equal(erasDark[2].endIdx, 3);
  assert.equal(erasDark[2].model, 'Claude 3.7 Sonnet');

  assert.equal(erasDark[3].startIdx, 4);
  assert.equal(erasDark[3].endIdx, 4);
  assert.equal(erasDark[3].model, 'Custom Model');

  const erasLight = buildChronologicalEras(months.slice(0, 2), false);
  assert.equal(erasLight.length, 1);
  assert.ok(erasLight[0].color.length > 0);
});

test('formatEraRangeLabel: formats single-month and multi-month labels for EN and ZH', () => {
  assert.equal(formatEraRangeLabel('2025-03', '2025-03', true), 'Mar');
  assert.equal(formatEraRangeLabel('2025-03', '2025-03', false), '3月');
  assert.equal(formatEraRangeLabel('2025-01', '2025-04', true), 'Jan–Apr');
  assert.equal(formatEraRangeLabel('2025-01', '2025-04', false), '1–4月');
  assert.equal(formatEraRangeLabel('2025-10', '2025-12', false), '10–12月');
});

test('buildSmoothCurvePath: handles empty, single-point, and clamped multi-point curves', () => {
  assert.equal(buildSmoothCurvePath([], 10, 200), '');
  assert.equal(buildSmoothCurvePath([{ px: 12.34, py: 56.78 }], 10, 200), 'M12.3 56.8');

  const twoPts = buildSmoothCurvePath(
    [
      { px: 0, py: 100 },
      { px: 60, py: 40 },
    ],
    10,
    200,
  );
  assert.equal(twoPts, 'M0.0 100.0 C10.0 90.0 50.0 50.0 60.0 40.0');

  // Sharp vertical oscillation forces Catmull-Rom control points past [minY, maxY] unless clamped.
  const minY = 20;
  const maxY = 120;
  const spiky = [
    { px: 0, py: 120 },
    { px: 40, py: 20 },
    { px: 80, py: 20 },
    { px: 120, py: 120 },
    { px: 160, py: 120 },
  ];
  const d = buildSmoothCurvePath(spiky, minY, maxY);
  assert.ok(d.startsWith('M0.0 120.0 '));

  const segments = [...d.matchAll(/C(-?\d+\.\d) (-?\d+\.\d) (-?\d+\.\d) (-?\d+\.\d) (-?\d+\.\d) (-?\d+\.\d)/g)];
  assert.equal(segments.length, spiky.length - 1);

  let hitMinClamp = false;
  let hitMaxClamp = false;
  for (const match of segments) {
    const cp1y = Number(match[2]);
    const cp2y = Number(match[4]);
    assert.ok(cp1y >= minY && cp1y <= maxY, `cp1y ${cp1y} out of [${minY}, ${maxY}]`);
    assert.ok(cp2y >= minY && cp2y <= maxY, `cp2y ${cp2y} out of [${minY}, ${maxY}]`);
    if (cp1y === minY || cp2y === minY) hitMinClamp = true;
    if (cp1y === maxY || cp2y === maxY) hitMaxClamp = true;
  }
  assert.ok(hitMinClamp, 'expected at least one control point to clamp to minY');
  assert.ok(hitMaxClamp, 'expected at least one control point to clamp to maxY');
});
