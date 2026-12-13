import type { CustomDateRange, DailyTokenUsage, HourlyTokenUsage } from './usage-types.js';

export interface HourlyTrendSlotEntry {
  hourStartSec: number;
  baseHourStr: string;
  offsetSuffix: string;
  bucket: HourlyTokenUsage;
}

export interface LocalHourParts {
  hourStr: string;
  hourStartSec: number;
  offsetSuffix: string;
}

export function compareAsciiDateKey(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function createZeroDailyUsage(date: string): DailyTokenUsage {
  return {
    date,
    input_tokens: 0,
    output_tokens: 0,
    cached_tokens: 0,
    cache_write_tokens: 0,
    total_tokens: 0,
    request_count: 0,
  };
}

export function createZeroHourlyUsage(hour: string): HourlyTokenUsage {
  return {
    hour,
    input_tokens: 0,
    output_tokens: 0,
    cached_tokens: 0,
    cache_write_tokens: 0,
    total_tokens: 0,
    request_count: 0,
  };
}

export function fillDailyUsageGaps(
  dailyMap: Map<string, DailyTokenUsage>,
  earliestStartDate: Date,
  todayDate: Date,
  formatDate: (date: Date) => string,
): void {
  for (
    let cur = new Date(earliestStartDate.getFullYear(), earliestStartDate.getMonth(), earliestStartDate.getDate(), 0, 0, 0, 0);
    cur <= todayDate;
    cur = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + 1, 0, 0, 0, 0)
  ) {
    const curStr = formatDate(cur);
    if (!dailyMap.has(curStr)) {
      dailyMap.set(curStr, createZeroDailyUsage(curStr));
    }
  }
}

export function fillCustomDailyUsageGaps(
  customDailyMap: Map<string, DailyTokenUsage>,
  customRange: CustomDateRange,
  formatDate: (date: Date) => string,
): void {
  if (customRange.dayCount > 366) return;
  const [sy, sm, sd] = customRange.startDate.split('-').map(Number);
  for (let i = 0; i < customRange.dayCount; i++) {
    const cur = new Date(sy!, sm! - 1, sd! + i, 0, 0, 0, 0);
    const curStr = formatDate(cur);
    if (!customDailyMap.has(curStr)) {
      customDailyMap.set(curStr, createZeroDailyUsage(curStr));
    }
  }
}

export function fillCustomHourlyUsageGaps(
  customHourlyMap: Map<number, HourlyTrendSlotEntry>,
  customRange: CustomDateRange,
  resolveHourParts: (tsSec: number) => LocalHourParts | null,
): void {
  if (!customRange.isExactTimestamp || !customRange.useHourly) return;
  // 15-minute buckets (900s) align cleanly with half-hour/45m timezones and 30m DST shifts.
  const firstBucketSec = Math.floor(customRange.startSec / 900) * 900;
  const lastAllowedSec = Math.max(customRange.startSec, customRange.endExclusiveSec - 1);
  const maxSlots = 48;
  const maxSteps = maxSlots * 4 + 4;
  for (let ts = firstBucketSec, step = 0; ts <= lastAllowedSec && customHourlyMap.size < maxSlots && step < maxSteps; ts += 900, step++) {
    const parts = resolveHourParts(ts);
    if (parts && parts.hourStr && !customHourlyMap.has(parts.hourStartSec)) {
      customHourlyMap.set(parts.hourStartSec, {
        hourStartSec: parts.hourStartSec,
        baseHourStr: parts.hourStr,
        offsetSuffix: parts.offsetSuffix,
        bucket: createZeroHourlyUsage(parts.hourStr),
      });
    }
  }
}

export function sortDailyUsageTrends(dailyMap: Map<string, DailyTokenUsage> | null | undefined): DailyTokenUsage[] {
  if (!dailyMap) return [];
  return [...dailyMap.values()].sort((a, b) => compareAsciiDateKey(a.date, b.date));
}
