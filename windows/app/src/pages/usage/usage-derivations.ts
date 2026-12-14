import { useMemo } from 'react';
import { allocateRoundedPercentages, getDonutPalette, type DonutSlice } from '../../components/DonutChart';
import type { TrendBarPoint } from '../../components/TrendChart';
import {
  bucketDailyTrends,
  foldThinkingVariants,
  formatLocalIsoDate,
  localizedModelLabel,
  normalizeEffortModelRows,
  parseHourIndex,
  sortModelsByUsage,
  thinkingEffortDisplayLabel,
} from '../../lib/format';
import type { ResolvedLocale } from '../../lib/i18n';
import type {
  FixedUsagePeriodKey,
  UsagePeriodKey,
  UsagePeriodSummaryData,
  UsageSummaryReply,
} from '../../lib/types';
import type { UsageQuotaCycleOption } from '../../lib/usage-cycles';

export const FIXED_PERIODS: FixedUsagePeriodKey[] = ['today', '7d', '30d', 'all'];
export const SUPPRESSED_PRICING_WARNING_CODES = new Set([
  'legacy_json_migrated',
  'legacy_ledger_migrated',
  'historical_receipts_locked',
]);

export function isLegacyWarningText(text: string): boolean {
  return (
    text.startsWith('旧JSON') ||
    text.startsWith('旧账本') ||
    text.startsWith('历史金额凭据') ||
    text.startsWith('Legacy JSON') ||
    text.startsWith('Legacy ledger') ||
    text.startsWith('Historical cost')
  );
}

export function clipScopeLabel(text: string, maxChars: number): string {
  const chars = Array.from(text.trim());
  if (chars.length <= maxChars) return chars.join('');
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`;
}

export function scopeAccountShortLabel(title: string, others: string[]): string {
  const local = (t: string): string => {
    const trimmed = t.trim();
    const at = trimmed.indexOf('@');
    return at >= 0 ? trimmed.slice(0, at) : trimmed;
  };
  const firstToken = (t: string): string => {
    const parts = t.split(/[._-]+/).filter(Boolean);
    return parts[0] ?? t;
  };
  const selfLocal = local(title);
  if (!title.includes('@')) return clipScopeLabel(selfLocal, 10);
  const token = firstToken(selfLocal);
  const clash = others.some((other) => {
    if (!other.includes('@')) return false;
    const otherLocal = local(other);
    return firstToken(otherLocal) === token && otherLocal !== selfLocal;
  });
  return clipScopeLabel(clash || !token ? selfLocal : token, 10);
}

export function scopeEnvironmentShortLabel(title: string): string {
  return clipScopeLabel(title, 12);
}


export interface UseUsageVisualMetricsParams {
  summary: UsagePeriodSummaryData;
  report: UsageSummaryReply | null | undefined;
  period: UsagePeriodKey;
  activeQuotaCycle: UsageQuotaCycleOption | null;
  hasExactCycle: boolean;
  customStartDate: string;
  customEndDate: string;
  customRangeDays: number | null;
  isUnavailable: boolean;
  isDark: boolean;
  effortSplit: boolean;
  chartMetric: 'tokens' | 'requests';
  estimatedUsd: number;
  locale: ResolvedLocale;
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
}

export function useUsageVisualMetrics({
  summary,
  report,
  period,
  activeQuotaCycle,
  hasExactCycle,
  customStartDate,
  customEndDate,
  customRangeDays,
  isUnavailable,
  isDark,
  effortSplit,
  chartMetric,
  estimatedUsd,
  locale,
  t,
}: UseUsageVisualMetricsParams) {
  const foldedModelRows = useMemo(() => {
    const raw = report?.byModel ?? report?.models ?? [];
    return sortModelsByUsage(foldThinkingVariants(raw));
  }, [report]);

  const effortModelRows = useMemo(() => {
    const rawEffort = report?.byModelEffort ?? report?.by_model_effort ?? [];
    if (rawEffort.length > 0) {
      return normalizeEffortModelRows(rawEffort);
    }
    return foldedModelRows;
  }, [foldedModelRows, report]);

  const hasThinkingEffortVariants = useMemo(() => {
    const flag =
      report?.hasThinkingEffortVariants ??
      report?.has_thinking_effort_variants ??
      summary.hasThinkingEffortVariants ??
      summary.has_thinking_effort_variants;
    if (typeof flag === 'boolean') return flag;
    return effortModelRows.some((r) => Boolean(thinkingEffortDisplayLabel(r.thinkingEffort)));
  }, [effortModelRows, report, summary]);

  const showEffortSplit = hasThinkingEffortVariants && effortSplit;
  const modelRows = showEffortSplit ? effortModelRows : foldedModelRows;

  const trendPoints = useMemo<TrendBarPoint[]>(() => {
    if (period === 'today') {
      const hourly = report?.todayHourly ?? [];
      const map = new Map<number, { tokens: number; requests: number }>();
      for (const item of hourly) {
        const h = parseHourIndex(item);
        if (h !== null) {
          const prev = map.get(h) ?? { tokens: 0, requests: 0 };
          map.set(h, {
            tokens: prev.tokens + (Number(item.totalTokens ?? item.total_tokens ?? 0) || 0),
            requests: prev.requests + (Number(item.requestCount ?? item.request_count ?? 0) || 0),
          });
        }
      }
      const nowHour = new Date().getHours();
      return Array.from({ length: 24 }, (_, hour) => {
        const hh = String(hour).padStart(2, '0');
        const row = map.get(hour);
        const tokensVal = row?.tokens ?? 0;
        const val = chartMetric === 'requests' ? row?.requests ?? 0 : tokensVal;
        return {
          label: locale === 'en' ? `${hh}h` : `${hh}时`,
          tooltipLabel: t('menu_panel.trend.today_key', { time: `${hh}:00` }),
          value: val,
          isFuture: val === 0 && hour > nowHour,
        };
      });
    }

    if (period === 'custom') {
      const customRange = report?.customRange ?? report?.custom_range;
      const resolvedStart = (
        (customRange as { startDate?: string; start_date?: string } | undefined)?.startDate ??
        (customRange as { startDate?: string; start_date?: string } | undefined)?.start_date ??
        customStartDate
      ).trim();
      const isExactTimestamp =
        (customRange as { isExactTimestamp?: boolean; is_exact_timestamp?: boolean } | undefined)?.isExactTimestamp ??
        (customRange as { isExactTimestamp?: boolean; is_exact_timestamp?: boolean } | undefined)?.is_exact_timestamp ??
        hasExactCycle;
      const useHourly =
        (customRange as { useHourly?: boolean; use_hourly?: boolean } | undefined)?.useHourly ??
        (customRange as { useHourly?: boolean; use_hourly?: boolean } | undefined)?.use_hourly ??
        false;
      const isSingleDay =
        (customRange as { isSingleDay?: boolean; is_single_day?: boolean } | undefined)?.isSingleDay ??
        (customRange as { isSingleDay?: boolean; is_single_day?: boolean } | undefined)?.is_single_day ??
        (Boolean(customStartDate) && customStartDate === customEndDate);
      if (isExactTimestamp && useHourly) {
        const hourly = report?.todayHourly ?? [];
        const nowFloorHourMs = Math.floor(Date.now() / 3_600_000) * 3_600_000;
        return hourly.map((item) => {
          const raw = String(item.hour ?? '').trim();
          const parts = raw.split(/\s+/);
          const datePart = parts.length >= 2 ? parts[0]! : '';
          const timePart = parts[parts.length - 1] ?? raw;
          const hh = timePart.slice(0, 2);
          const tokensVal = Number(item.totalTokens ?? item.total_tokens ?? 0) || 0;
          const reqVal = Number(item.requestCount ?? item.request_count ?? 0) || 0;
          const val = chartMetric === 'requests' ? reqVal : tokensVal;
          const parsedMs = datePart && timePart ? Date.parse(`${datePart}T${timePart}:00`) : Number.NaN;
          const isFuture = val === 0 && Number.isFinite(parsedMs) && parsedMs > nowFloorHourMs;
          const shortDate = datePart.length >= 10 ? datePart.slice(5) : datePart;
          return {
            label: locale === 'en' ? `${hh}h` : `${hh}时`,
            tooltipLabel: shortDate ? `${shortDate} ${timePart}` : timePart,
            value: val,
            isFuture,
          };
        });
      }
      if (isSingleDay && !isExactTimestamp) {
        const hourly = report?.todayHourly ?? [];
        const map = new Map<number, { tokens: number; requests: number }>();
        for (const item of hourly) {
          const h = parseHourIndex(item);
          if (h !== null) {
            const prev = map.get(h) ?? { tokens: 0, requests: 0 };
            map.set(h, {
              tokens: prev.tokens + (Number(item.totalTokens ?? item.total_tokens ?? 0) || 0),
              requests: prev.requests + (Number(item.requestCount ?? item.request_count ?? 0) || 0),
            });
          }
        }
        const nowHour = new Date().getHours();
        const isToday = resolvedStart === formatLocalIsoDate(new Date());
        return Array.from({ length: 24 }, (_, hour) => {
          const hh = String(hour).padStart(2, '0');
          const row = map.get(hour);
          const tokensVal = row?.tokens ?? 0;
          const val = chartMetric === 'requests' ? row?.requests ?? 0 : tokensVal;
          return {
            label: locale === 'en' ? `${hh}h` : `${hh}时`,
            tooltipLabel: `${resolvedStart || ''} ${hh}:00`.trim(),
            value: val,
            isFuture: isToday && val === 0 && hour > nowHour,
          };
        });
      }
      const daily = report?.dailyTrends ?? [];
      const todayIso = formatLocalIsoDate(new Date());
      const pts = bucketDailyTrends(daily, chartMetric);
      if (isExactTimestamp) {
        return pts.map((pt) => ({
          ...pt,
          isFuture: pt.value === 0 && pt.tooltipLabel > todayIso,
        }));
      }
      return pts;
    }

    const daily = report?.dailyTrends ?? [];
    const sliced = period === '7d' ? daily.slice(-7) : period === '30d' ? daily.slice(-30) : daily;
    return bucketDailyTrends(sliced, chartMetric);
  }, [period, report, chartMetric, customStartDate, customEndDate, hasExactCycle, locale, t]);

  // Donut slices (top 4 + Other) always stay grouped by base model so the Model Usage toggle stays strictly local.
  const { donutSlices, donutPercentages, effectiveTotalUsd } = useMemo(() => {
    if (isUnavailable) return { donutSlices: [] as DonutSlice[], donutPercentages: [] as number[], effectiveTotalUsd: 0 };
    const palette = getDonutPalette(isDark);
    const priced = foldedModelRows
      .filter((m) => (m.priced || m.partiallyPriced) && m.estimatedUsd > 0)
      .sort((a, b) => b.estimatedUsd - a.estimatedUsd);
    const totalPriced = priced.reduce((s, m) => s + m.estimatedUsd, 0);
    const effTotal = Math.max(estimatedUsd, totalPriced);
    const slices: DonutSlice[] = [];
    let otherUsd = 0;
    let otherCount = 0;
    priced.forEach((m, idx) => {
      const sliceLabel = localizedModelLabel(m.model, locale);
      if (idx < 4 || priced.length <= 5) {
        slices.push({
          label: sliceLabel,
          usd: m.estimatedUsd,
          color: palette[idx % palette.length],
        });
      } else {
        otherUsd += m.estimatedUsd;
        otherCount += 1;
      }
    });
    if (otherCount > 0 && otherUsd > 0) {
      slices.push({
        label: t('usage.donut.other_models', { count: otherCount }),
        usd: otherUsd,
        color: isDark ? '#98989f' : '#8e8e93',
      });
    }
    const percentages = allocateRoundedPercentages(
      slices.map((s) => s.usd),
      effTotal,
    );
    return { donutSlices: slices, donutPercentages: percentages, effectiveTotalUsd: effTotal };
  }, [isUnavailable, isDark, foldedModelRows, estimatedUsd, locale, t]);

  // VC-P1-23: Cost completeness & pricing warnings parity with macOS evaluateCost / updateReadStatus
  const summaryRec = summary as UsagePeriodSummaryData & { priced_models?: number; unpriced_models?: number };
  const summaryPricedCount = summaryRec.pricedModels ?? summaryRec.priced_models;
  const summaryUnpricedCount = summaryRec.unpricedModels ?? summaryRec.unpriced_models ?? 0;
  const displayUnpricedCount =
    modelRows.length === 0
      ? summaryUnpricedCount
      : modelRows.filter((m) => !m.priced && !m.partiallyPriced && m.totalTokens > 0).length;
  const effectiveUnpricedCount = Math.max(
    displayUnpricedCount,
    modelRows.length === 0 && summaryUnpricedCount > 0 ? summaryUnpricedCount : 0,
  );
  const pricedCount =
    typeof summaryPricedCount === 'number'
      ? summaryPricedCount
      : modelRows.filter((m) => m.priced || m.partiallyPriced).length;
  const hasUnpriced = summaryUnpricedCount > 0 || displayUnpricedCount > 0;
  const isAllUnpriced = hasUnpriced && pricedCount === 0 && estimatedUsd === 0;
  const isPartialCost = hasUnpriced && !isAllUnpriced;
  const outdatedModelsCount = modelRows.filter((m) => m.pricingStatus === 'expired').length;

  return {
    foldedModelRows,
    effortModelRows,
    hasThinkingEffortVariants,
    showEffortSplit,
    modelRows,
    trendPoints,
    donutSlices,
    donutPercentages,
    effectiveTotalUsd,
    effectiveUnpricedCount,
    isAllUnpriced,
    isPartialCost,
    outdatedModelsCount,
  };
}
