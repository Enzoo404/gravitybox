import assert from 'node:assert/strict';
import test from 'node:test';

import { buildSmoothCurvePath } from '../dist/poster/card-primitives.js';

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
