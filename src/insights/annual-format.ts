import { translate } from '../i18n.js';
import { sanitizePublicModelDisplayName } from './helpers-sanitize.js';
import type { InsightsLocale } from './types.js';
import type { AnnualPrevYearBounds, AnnualReportBounds, AnnualReportPeriod } from './annual-types.js';

export function annualRound1(v: number): number {
  const r = Math.round(v * 10) / 10;
  return Object.is(r, -0) ? 0 : r;
}

export function formatAnnualCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2)}B`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(Math.round(tokens));
}

/** 勋章徽面专用：最多 3 位有效数字，保证徽章内不溢出（594M / 1.2B / 834K）。 */
export function formatBadgeTokens(tokens: number): string {
  const fmt = (v: number, unit: string, keepDecimalUnder100 = false): string => {
    // 向下取整，徽面绝不高于封面真实总量（594.51M → 594M，11.55B → 11.5B）
    const scale = v >= (keepDecimalUnder100 ? 100 : 10) ? 1 : 10;
    return `${Math.floor(v * scale) / scale}${unit}`;
  };
  if (tokens >= 1_000_000_000) return fmt(tokens / 1_000_000_000, 'B', true);
  if (tokens >= 1_000_000) return fmt(tokens / 1_000_000, 'M');
  if (tokens >= 1_000) return fmt(tokens / 1_000, 'K');
  return String(Math.round(tokens));
}

/** 勋章徽面专用金额：$50 / $618 / $1.4K / $12K。 */
export function formatBadgeUsd(usd: number): string {
  if (usd >= 10_000) return `$${Math.round(usd / 1000)}K`;
  if (usd >= 1_000) return `$${Number((usd / 1000).toFixed(1))}K`;
  return `$${Math.round(usd)}`;
}

export function formatAnnualUsd(usd: number): string {
  if (usd >= 1000) return `$${usd.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
  if (usd >= 100) return `$${Math.round(usd)}`;
  return `$${usd.toFixed(2)}`;
}

export function resolveAnnualDisplayModelName(baseModel: string): string {
  return sanitizePublicModelDisplayName(baseModel);
}

const EN_MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

export function formatHumanMonth(ym: string | null | undefined, locale: InsightsLocale, includeYear = false): string {
  if (!ym) return '—';
  const m = ym.match(/^(\d{4})-(\d{2})/);
  if (!m) return ym;
  const year = m[1]!;
  const monthNum = Number(m[2]);
  if (!Number.isInteger(monthNum) || monthNum < 1 || monthNum > 12) return ym;
  if (locale === 'en') {
    const mon = EN_MONTH_SHORT[monthNum - 1]!;
    return includeYear ? `${mon} ${year}` : mon;
  }
  return includeYear ? `${year}年${monthNum}月` : `${monthNum}月`;
}

export function formatHumanDate(iso: string | null | undefined, locale: InsightsLocale, includeYear = false): string {
  if (!iso) return '—';
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return iso;
  const year = m[1]!;
  const monthNum = Number(m[2]);
  const dayNum = Number(m[3]);
  if (monthNum < 1 || monthNum > 12 || dayNum < 1 || dayNum > 31) return iso;
  if (locale === 'en') {
    const mon = EN_MONTH_SHORT[monthNum - 1]!;
    return includeYear ? `${mon} ${dayNum}, ${year}` : `${mon} ${dayNum}`;
  }
  return includeYear ? `${year}年${monthNum}月${dayNum}日` : `${monthNum}月${dayNum}日`;
}

export function formatHumanDateRange(start: string | null | undefined, end: string | null | undefined, locale: InsightsLocale): string {
  if (!start && !end) return '—';
  if (!end || start === end) return formatHumanDate(start, locale);
  if (!start) return formatHumanDate(end, locale);
  const s = start.match(/^(\d{4})-(\d{2})-(\d{2})/);
  const e = end.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!s || !e) return `${start} – ${end}`;
  const sy = s[1]!; const sm = Number(s[2]); const sd = Number(s[3]);
  const ey = e[1]!; const em = Number(e[2]); const ed = Number(e[3]);
  if (locale === 'en') {
    if (sy === ey && sm === em) return `${EN_MONTH_SHORT[sm - 1]!} ${sd}–${ed}`;
    if (sy === ey) return `${EN_MONTH_SHORT[sm - 1]!} ${sd} – ${EN_MONTH_SHORT[em - 1]!} ${ed}`;
    return `${EN_MONTH_SHORT[sm - 1]!} ${sd}, ${sy} – ${EN_MONTH_SHORT[em - 1]!} ${ed}, ${ey}`;
  }
  if (sy === ey && sm === em) return `${sm}月${sd}日–${ed}日`;
  if (sy === ey) return `${sm}月${sd}日–${em}月${ed}日`;
  return `${sy}年${sm}月${sd}日–${ey}年${em}月${ed}日`;
}

export function calendarDayDiff(startIso: string, endIso: string): number {
  const s = Date.parse(startIso);
  const e = Date.parse(endIso);
  if (!Number.isFinite(s) || !Number.isFinite(e)) return 0;
  return Math.round((e - s) / 86_400_000);
}

export function resolveAnnualReportBounds(
  period: AnnualReportPeriod | undefined,
  nowMs: number,
): AnnualReportBounds {
  const nowDate = new Date(nowMs);
  if (period === 'all_time') {
    const endOfToday = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() + 1, 0, 0, 0, 0);
    return {
      year: null,
      isRolling365: false,
      isAllTime: true,
      startSec: 0,
      endExclusiveSec: Math.floor(endOfToday.getTime() / 1000),
      periodLabel: 'ALL',
    };
  }
  if (period === 'rolling_365') {
    const endOfToday = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() + 1, 0, 0, 0, 0);
    const startDay = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - 364, 0, 0, 0, 0);
    return {
      year: null,
      isRolling365: true,
      isAllTime: false,
      startSec: Math.floor(startDay.getTime() / 1000),
      endExclusiveSec: Math.floor(endOfToday.getTime() / 1000),
      periodLabel: '365D',
    };
  }
  const targetYear = typeof period === 'number' && Number.isInteger(period) && period >= 2020 && period <= 2100
    ? period
    : nowDate.getFullYear();
  const start = new Date(targetYear, 0, 1, 0, 0, 0, 0);
  const end = new Date(targetYear + 1, 0, 1, 0, 0, 0, 0);
  return {
    year: targetYear,
    isRolling365: false,
    isAllTime: false,
    startSec: Math.floor(start.getTime() / 1000),
    endExclusiveSec: Math.floor(end.getTime() / 1000),
    periodLabel: String(targetYear),
  };
}

/**
 * D07: 同口径去年同比区间解析。
 * - 已结束的历史自然年：与去年整年比较 `[prevYear-01-01, year-01-01)`。
 * - 进行中的当前自然年：按本地日历分量映射到去年同一时刻（含闰日 2/29 → 2/28 收口），避免 YTD 与去年整年直接相除。
 * - 滚动 365 天与全历史返回 null。
 */
export function resolveAnnualPrevYearBounds(
  bounds: AnnualReportBounds,
  nowMs: number,
): AnnualPrevYearBounds | null {
  if (bounds.isAllTime || bounds.isRolling365 || bounds.year === null) return null;
  const prevYear = bounds.year - 1;
  const prevStartSec = Math.floor(new Date(prevYear, 0, 1, 0, 0, 0, 0).getTime() / 1000);
  const asOfSec = Math.floor(nowMs / 1000);
  const asOfExclusiveSec = asOfSec + 1;

  // Completed past calendar year (now is at or past the target year's exclusive end)
  if (asOfExclusiveSec >= bounds.endExclusiveSec) {
    return {
      year: prevYear,
      startSec: prevStartSec,
      endExclusiveSec: bounds.startSec,
    };
  }
  // Future year (target year hasn't started yet)
  if (asOfExclusiveSec <= bounds.startSec) {
    return null;
  }

  // In-progress calendar year: map local calendar components of asOfSec into prevYear
  const nowSecDate = new Date(asOfSec * 1000);
  const month = nowSecDate.getMonth();
  const day = nowSecDate.getDate();
  const maxDayInPrevMonth = new Date(prevYear, month + 1, 0).getDate();
  const clampedDay = Math.min(day, maxDayInPrevMonth);
  const targetHour = nowSecDate.getHours();
  const targetMinute = nowSecDate.getMinutes();
  const targetSecond = nowSecDate.getSeconds();
  const mappedDate = new Date(
    prevYear,
    month,
    clampedDay,
    targetHour,
    targetMinute,
    targetSecond,
    0,
  );
  // D18 + B04-05: Detect spring-forward DST gap (including 30/60/120m jumps such as Antarctica/Troll 01:00->03:00)
  // and binary-search the exact first valid local instant after the gap so no valid post-gap requests are over-counted.
  const hitSpringDstGap =
    mappedDate.getFullYear() !== prevYear ||
    mappedDate.getMonth() !== month ||
    mappedDate.getDate() !== clampedDay ||
    mappedDate.getHours() !== targetHour ||
    mappedDate.getMinutes() !== targetMinute;
  const rawPrevEndExclusiveSec = hitSpringDstGap
    ? (() => {
        const jumpedSec = Math.floor(mappedDate.getTime() / 1000);
        const postGapOffset = mappedDate.getTimezoneOffset();
        let lo = jumpedSec - 4 * 3600;
        let hi = jumpedSec;
        while (lo < hi) {
          const mid = lo + Math.floor((hi - lo) / 2);
          if (new Date(mid * 1000).getTimezoneOffset() === postGapOffset) {
            hi = mid;
          } else {
            lo = mid + 1;
          }
        }
        return hi;
      })()
    : Math.floor(mappedDate.getTime() / 1000) + 1;
  const prevEndExclusiveSec = Math.min(bounds.startSec, rawPrevEndExclusiveSec);
  if (prevEndExclusiveSec <= prevStartSec) return null;
  return {
    year: prevYear,
    startSec: prevStartSec,
    endExclusiveSec: prevEndExclusiveSec,
  };
}

export function translateAnnual(
  locale: InsightsLocale,
  key: string,
  params?: Record<string, string | number>,
  fallback = '',
): string {
  return translate(locale, key, params, { namespace: 'backend', fallback: fallback || key });
}

export function formatAnnualDurationHuman(locale: InsightsLocale, seconds: number): string {
  const sec = Math.max(0, Math.round(seconds));
  const hours = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  if (hours > 0) {
    return translateAnnual(locale, 'annual_report.format.duration_hm', { hours, mins });
  }
  return translateAnnual(locale, 'annual_report.format.duration_m', { mins: Math.max(1, mins) });
}

export function formatAnnualSinceMonth(locale: InsightsLocale, isoDate: string | null): string {
  if (!isoDate) return '—';
  const parts = isoDate.split('-');
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  if (!Number.isFinite(y) || !Number.isFinite(m) || m < 1 || m > 12) return isoDate;
  const monthName = translateAnnual(locale, `annual_report.month.${m}`, undefined, String(m));
  return translateAnnual(locale, 'annual_report.format.since_month', { year: y, month: monthName });
}
