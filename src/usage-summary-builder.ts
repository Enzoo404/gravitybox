import { resolveLocalHourBucket } from './usage-speed.js';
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

export interface LocalDateParts extends LocalHourParts {
  dateStr: string;
}

export interface TrendTokenEvent {
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  cache_write_tokens?: number;
  total_tokens: number;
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

export function createLocalDatePartsResolver(): (tsSec: number) => LocalDateParts {
  // 15-minute buckets (900s) align cleanly with every IANA timezone offset and DST shift
  // (including UTC+5:30 Kolkata, UTC+9:30 Darwin, UTC+5:45 Kathmandu, and 30m Lord Howe DST).
  const quarterCache = new Map<number, LocalDateParts>();
  return (tsSec: number): LocalDateParts => {
    if (tsSec <= 0) return { dateStr: '', hourStr: '', hourStartSec: 0, offsetSuffix: '' };
    const quarterBucket = Math.floor(tsSec / 900);
    const hit = quarterCache.get(quarterBucket);
    if (hit) return hit;
    const resolved = resolveLocalHourBucket(tsSec);
    const parts: LocalDateParts = {
      dateStr: resolved.dateStr,
      hourStr: resolved.baseHourStr,
      hourStartSec: resolved.hourStartSec,
      offsetSuffix: resolved.offsetSuffix,
    };
    if (quarterCache.size >= 32_768) {
      const oldest = quarterCache.keys().next().value;
      if (oldest !== undefined) quarterCache.delete(oldest);
    }
    quarterCache.set(quarterBucket, parts);
    return parts;
  };
}

export function addDailyTrendEvent(
  map: Map<string, DailyTokenUsage>,
  dateKey: string,
  event: TrendTokenEvent,
): void {
  let value = map.get(dateKey);
  if (!value) {
    value = createZeroDailyUsage(dateKey);
    map.set(dateKey, value);
  }
  value.input_tokens += event.input_tokens;
  value.output_tokens += event.output_tokens;
  value.cached_tokens += event.cached_tokens;
  value.cache_write_tokens = (value.cache_write_tokens ?? 0) + (event.cache_write_tokens ?? 0);
  value.total_tokens += event.total_tokens;
  value.request_count++;
}

export function addHourlyTrendEvent(
  map: Map<number, HourlyTrendSlotEntry>,
  parts: LocalHourParts,
  event: TrendTokenEvent,
): void {
  let entry = map.get(parts.hourStartSec);
  if (!entry) {
    entry = {
      hourStartSec: parts.hourStartSec,
      baseHourStr: parts.hourStr,
      offsetSuffix: parts.offsetSuffix,
      bucket: createZeroHourlyUsage(parts.hourStr),
    };
    map.set(parts.hourStartSec, entry);
  }
  const value = entry.bucket;
  value.input_tokens += event.input_tokens;
  value.output_tokens += event.output_tokens;
  value.cached_tokens += event.cached_tokens;
  value.cache_write_tokens = (value.cache_write_tokens ?? 0) + (event.cache_write_tokens ?? 0);
  value.total_tokens += event.total_tokens;
  value.request_count++;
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
