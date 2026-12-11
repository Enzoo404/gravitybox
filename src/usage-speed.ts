import { bt } from './i18n.js';
import type { CustomDateRange } from './usage-types.js';

export const MAX_CUSTOM_DATE_RANGE_DAYS = 3660;
export const MIN_SPEED_DURATION_SECONDS = 0.1;
export const MIN_SPEED_OUTPUT_TOKENS = 10;

export interface OutputSpeedSampleInput {
  output_tokens: number;
  streaming_duration_seconds?: number;
  timestamp_seconds?: number;
}

export interface OutputSpeedSummary {
  avg_output_tps: number | null;
  /** 兼容旧字段别名，值与 `avg_output_tps` 完全一致 */
  median_output_tps: number | null;
  speed_sample_count: number;
  speed_output_tokens: number;
  speed_duration_seconds: number;
}

/** Round output speed consistently to 1 decimal place per Apple HIG precision guidelines. */
export function roundOutputTps(value: number): number {
  const rounded = Math.round(value * 10) / 10;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Compute raw per-event output speed (tokens/second) when output_tokens >= 10
 * and streaming_duration_seconds >= 0.1s to filter sub-threshold noise bursts.
 */
export function computeEventOutputTps(
  ev: Pick<OutputSpeedSampleInput, 'output_tokens' | 'streaming_duration_seconds'> | null | undefined
): number | null {
  if (!ev) return null;
  const out = ev.output_tokens;
  const dur = ev.streaming_duration_seconds;
  if (
    typeof out !== 'number' ||
    !Number.isFinite(out) ||
    out < MIN_SPEED_OUTPUT_TOKENS ||
    typeof dur !== 'number' ||
    !Number.isFinite(dur) ||
    dur < MIN_SPEED_DURATION_SECONDS
  ) {
    return null;
  }
  const tps = out / dur;
  return Number.isFinite(tps) && tps > 0 ? tps : null;
}

/**
 * Accumulates output tokens and streaming duration across all valid samples in a period/model
 * (`output_tokens >= 10` and `streaming_duration_seconds >= 0.1s`) to compute weighted throughput.
 */
export class WeightedSpeedTracker {
  private totalOutputTokens = 0;
  private totalStreamingSeconds = 0;
  private sampleCount = 0;

  add(ev: OutputSpeedSampleInput): boolean {
    if (computeEventOutputTps(ev) === null) return false;
    this.totalOutputTokens += ev.output_tokens;
    this.totalStreamingSeconds += ev.streaming_duration_seconds!;
    this.sampleCount += 1;
    return true;
  }

  addAggregate(outputTokens: number, streamingSeconds: number, sampleCount: number): void {
    if (sampleCount <= 0 || streamingSeconds <= 0 || outputTokens <= 0) return;
    this.totalOutputTokens += outputTokens;
    this.totalStreamingSeconds += streamingSeconds;
    this.sampleCount += sampleCount;
  }

  summary(): OutputSpeedSummary {
    if (this.sampleCount === 0 || this.totalStreamingSeconds <= 0) {
      return {
        avg_output_tps: null,
        median_output_tps: null,
        speed_sample_count: 0,
        speed_output_tokens: 0,
        speed_duration_seconds: 0,
      };
    }
    const raw = this.totalOutputTokens / this.totalStreamingSeconds;
    const tps = Number.isFinite(raw) && raw > 0 ? roundOutputTps(raw) : null;
    return {
      avg_output_tps: tps,
      // 历史兼容字段别名：保留既有 IPC 键名，真实口径与 avg_output_tps 一致，均为加权吞吐（样本输出 Token / 样本流式总耗时），非分位数中位数。
      median_output_tps: tps,
      speed_sample_count: this.sampleCount,
      speed_output_tokens: this.totalOutputTokens,
      speed_duration_seconds: Math.round(this.totalStreamingSeconds * 1e6) / 1e6,
    };
  }
}

const ISO_LOCAL_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseCalendarDateParts(
  raw: unknown,
  label: string
): { dateStr: string; year: number; month: number; day: number; midnightMs: number } {
  const text = typeof raw === 'string' ? raw.trim() : '';
  const match = text.match(ISO_LOCAL_DATE_RE);
  if (!match) {
    throw new Error(
      bt('usage.err.invalid_date_format', { field: label }, `Invalid ${label}: expected YYYY-MM-DD`)
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const d = new Date(year, month - 1, day, 0, 0, 0, 0);
  if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) {
    throw new Error(
      bt('usage.err.invalid_calendar_date', { date: text }, `Invalid calendar date: ${text}`)
    );
  }
  return { dateStr: text, year, month, day, midnightMs: d.getTime() };
}

/**
 * Validate a YYYY-MM-DD local calendar date range and return local midnight half-open bounds
 * `[startSec, endExclusiveSec)`.
 */
export function parseLocalDateRange(startDate: unknown, endDate: unknown): CustomDateRange {
  const start = parseCalendarDateParts(startDate, 'startDate');
  const end = parseCalendarDateParts(endDate, 'endDate');
  if (start.dateStr > end.dateStr) {
    throw new Error(
      bt(
        'usage.err.invalid_date_range',
        undefined,
        'Start date must be on or before end date'
      )
    );
  }
  const utcStart = Date.UTC(start.year, start.month - 1, start.day);
  const utcEnd = Date.UTC(end.year, end.month - 1, end.day);
  const dayCount = Math.round((utcEnd - utcStart) / 86_400_000) + 1;
  if (dayCount > MAX_CUSTOM_DATE_RANGE_DAYS) {
    throw new Error(
      bt(
        'usage.err.date_range_too_large',
        { max: MAX_CUSTOM_DATE_RANGE_DAYS },
        `Custom date range cannot exceed ${MAX_CUSTOM_DATE_RANGE_DAYS} days`
      )
    );
  }
  const endExclusiveDate = new Date(end.year, end.month - 1, end.day + 1, 0, 0, 0, 0);
  return {
    startDate: start.dateStr,
    endDate: end.dateStr,
    startSec: Math.floor(start.midnightMs / 1000),
    endExclusiveSec: Math.floor(endExclusiveDate.getTime() / 1000),
    isSingleDay: dayCount === 1,
    dayCount,
    isExactTimestamp: false,
    useHourly: dayCount === 1,
  };
}

function formatLocalCalendarDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * B03-06: 从锚点本地年月日加减偏移构造独立自然日零点，避免经 setHours(0,0,0,0) 后再用 setDate 保留 DST 跳时后的 01:00。
 */
export function startOfLocalDayOffset(anchorMs: number, deltaDays: number): Date {
  const base = new Date(anchorMs);
  return new Date(base.getFullYear(), base.getMonth(), base.getDate() + deltaDays, 0, 0, 0, 0);
}

export function resolveLocalPeriodBounds(anchorMs: number): {
  todayDate: Date;
  todayStart: number;
  tomorrowDate: Date;
  tomorrowStart: number;
  sevenDaysDate: Date;
  sevenDaysStart: number;
  thirtyDaysDate: Date;
  thirtyDaysStart: number;
} {
  const todayDate = startOfLocalDayOffset(anchorMs, 0);
  const tomorrowDate = startOfLocalDayOffset(anchorMs, 1);
  const sevenDaysDate = startOfLocalDayOffset(anchorMs, -6);
  const thirtyDaysDate = startOfLocalDayOffset(anchorMs, -29);
  return {
    todayDate,
    todayStart: Math.floor(todayDate.getTime() / 1000),
    tomorrowDate,
    tomorrowStart: Math.floor(tomorrowDate.getTime() / 1000),
    sevenDaysDate,
    sevenDaysStart: Math.floor(sevenDaysDate.getTime() / 1000),
    thirtyDaysDate,
    thirtyDaysStart: Math.floor(thirtyDaysDate.getTime() / 1000),
  };
}

export interface LocalHourBucketParts {
  dateStr: string;
  baseHourStr: string;
  hourStartSec: number;
  offsetSuffix: string;
}

function formatUtcOffsetSuffix(offsetMinutesEast: number): string {
  const sign = offsetMinutesEast >= 0 ? '+' : '-';
  const abs = Math.abs(Math.trunc(offsetMinutesEast));
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${sign}${hh}:${mm}`;
}

/**
 * B03-08: 计算带绝对起点秒与 UTC 偏移后缀的小时分桶信息，用于区分夏令时回拨日重复的同一本地小时。
 */
export function resolveLocalHourBucket(tsSec: number): LocalHourBucketParts {
  const wholeSec = Math.floor(tsSec);
  const d = new Date(wholeSec * 1000);
  const dateStr = formatLocalCalendarDate(d);
  const baseHourStr = `${dateStr} ${String(d.getHours()).padStart(2, '0')}:00`;
  const hourStartSec = wholeSec - (d.getMinutes() * 60 + d.getSeconds());
  const offsetSuffix = formatUtcOffsetSuffix(-d.getTimezoneOffset());
  return { dateStr, baseHourStr, hourStartSec, offsetSuffix };
}

/**
 * 按绝对小时起点升序输出小时趋势桶：仅当同一本地小时因夏令时回拨出现多次时附带 UTC 偏移消歧，其余保持 `YYYY-MM-DD HH:00`。
 */
export function finalizeHourlyTrendBuckets<T extends { hour: string }>(
  entries: Iterable<{ hourStartSec: number; baseHourStr: string; offsetSuffix: string; bucket: T }>
): T[] {
  const sorted = [...entries].sort((a, b) => a.hourStartSec - b.hourStartSec);
  const baseCounts = new Map<string, number>();
  for (const item of sorted) {
    baseCounts.set(item.baseHourStr, (baseCounts.get(item.baseHourStr) ?? 0) + 1);
  }
  return sorted.map(item => ({
    ...item.bucket,
    hour: (baseCounts.get(item.baseHourStr) ?? 0) > 1
      ? `${item.baseHourStr}${item.offsetSuffix}`
      : item.baseHourStr,
  }));
}

export function formatCustomRangeCacheKey(customRange: CustomDateRange): string {
  return customRange.isExactTimestamp
    ? `custom:ts:${customRange.startSec}:${customRange.endExclusiveSec}`
    : `custom:${customRange.startDate}:${customRange.endDate}`;
}

/**
 * Parse either an exact unix-second half-open window `[startSec, endExclusiveSec)`
 * (used by official 5h / weekly quota cycles) or a local calendar `YYYY-MM-DD` range.
 */
export function parseCustomTimeRange(input: {
  startDate?: unknown;
  endDate?: unknown;
  startSec?: unknown;
  endExclusiveSec?: unknown;
  cycleWindow?: unknown;
  cycleFamily?: unknown;
  cycleResetTime?: unknown;
}): CustomDateRange {
  const hasExactBounds = input.startSec !== undefined || input.endExclusiveSec !== undefined;
  if (!hasExactBounds) {
    return parseLocalDateRange(input.startDate, input.endDate);
  }
  const startSec = Number(input.startSec);
  const endExclusiveSec = Number(input.endExclusiveSec);
  if (!Number.isFinite(startSec) || !Number.isFinite(endExclusiveSec) || startSec <= 0 || endExclusiveSec <= startSec) {
    throw new Error(
      bt(
        'usage.err.invalid_date_range',
        undefined,
        'Start date must be on or before end date'
      )
    );
  }
  const flooredStartSec = Math.floor(startSec);
  const ceiledEndSec = Math.ceil(endExclusiveSec);
  const spanSec = ceiledEndSec - flooredStartSec;
  if (spanSec > MAX_CUSTOM_DATE_RANGE_DAYS * 86_400) {
    throw new Error(
      bt(
        'usage.err.date_range_too_large',
        { max: MAX_CUSTOM_DATE_RANGE_DAYS },
        `Custom date range cannot exceed ${MAX_CUSTOM_DATE_RANGE_DAYS} days`
      )
    );
  }
  const startLocal = new Date(flooredStartSec * 1000);
  const endInclusiveLocal = new Date(Math.max(flooredStartSec, ceiledEndSec - 1) * 1000);
  if (!Number.isFinite(startLocal.getTime()) || !Number.isFinite(endInclusiveLocal.getTime())) {
    throw new Error(
      bt(
        'usage.err.invalid_date_range',
        undefined,
        'Start date must be on or before end date'
      )
    );
  }
  const startDate = formatLocalCalendarDate(startLocal);
  const endDate = formatLocalCalendarDate(endInclusiveLocal);
  const utcStart = Date.UTC(startLocal.getFullYear(), startLocal.getMonth(), startLocal.getDate());
  const utcEnd = Date.UTC(endInclusiveLocal.getFullYear(), endInclusiveLocal.getMonth(), endInclusiveLocal.getDate());
  if (!Number.isFinite(utcStart) || !Number.isFinite(utcEnd)) {
    throw new Error(
      bt(
        'usage.err.invalid_date_range',
        undefined,
        'Start date must be on or before end date'
      )
    );
  }
  const dayCount = Math.max(1, Math.round((utcEnd - utcStart) / 86_400_000) + 1);
  const cycleWindow = input.cycleWindow === '5h' || input.cycleWindow === 'weekly'
    ? input.cycleWindow
    : undefined;
  const cycleFamily = typeof input.cycleFamily === 'string' && input.cycleFamily.trim()
    ? input.cycleFamily.trim()
    : undefined;
  const cycleResetTime = typeof input.cycleResetTime === 'string' && input.cycleResetTime.trim()
    ? input.cycleResetTime.trim()
    : undefined;

  return {
    startDate,
    endDate,
    startSec: flooredStartSec,
    endExclusiveSec: ceiledEndSec,
    isSingleDay: dayCount === 1,
    dayCount,
    isExactTimestamp: true,
    useHourly: spanSec <= 86_400,
    ...(cycleWindow ? { cycleWindow } : {}),
    ...(cycleFamily ? { cycleFamily } : {}),
    ...(cycleResetTime ? { cycleResetTime } : {}),
  };
}
