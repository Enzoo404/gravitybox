/**
 * Deterministic local-midday clock anchor for tests that exercise local-calendar
 * `today` / `today_hourly` summaries, eliminating 00:00:00–00:01:30 midnight
 * failures and fixture-build midnight rollover races across all timezones.
 *
 * Uses Node's built-in `t.mock.timers.enable({ apis: ['Date'], now })`, leaving
 * real `setTimeout` / I/O timers untouched and automatically resetting on teardown.
 */
export function withFixedLocalNoon(t, date = new Date(2026, 11, 15, 12, 0, 0, 0)) {
  const fixedDate = date instanceof Date ? new Date(date.getTime()) : new Date(date);
  const nowMs = fixedDate.getTime();
  const nowSec = Math.floor(nowMs / 1000);
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  if (typeof t.after === 'function') {
    t.after(() => {
      t.mock.timers.reset();
    });
  }
  return {
    nowMs,
    nowSec,
    date: fixedDate,
  };
}
