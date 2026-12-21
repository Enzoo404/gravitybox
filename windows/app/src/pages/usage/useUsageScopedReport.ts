import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AppContextValue } from '../../context/AppContext';
import { buildUsageCacheKey } from '../../context/useBackendQueries';
import { countInclusiveDays } from '../../lib/date';
import type { FixedUsagePeriodKey, UsagePeriodKey, UsageSummaryReply } from '../../lib/types';
import type { UsageQuotaCycleOption } from '../../lib/usage-cycles';

const MAX_CUSTOM_DATE_RANGE_DAYS = 3660;

export interface UseUsageScopedReportParams {
  period: UsagePeriodKey;
  environmentId: string;
  accountId: string;
  customStartDate: string;
  customEndDate: string;
  activeQuotaCycle: UsageQuotaCycleOption | null;
  reachable: boolean;
  usageByPeriod: Partial<Record<FixedUsagePeriodKey, UsageSummaryReply>>;
  usageLoading: Partial<Record<UsagePeriodKey, boolean>>;
  usageErrors: Partial<Record<string, string>>;
  fetchUsage: AppContextValue['fetchUsage'];
}

export function useUsageScopedReport({
  period,
  environmentId,
  accountId,
  customStartDate,
  customEndDate,
  activeQuotaCycle,
  reachable,
  usageByPeriod,
  usageLoading,
  usageErrors,
  fetchUsage,
}: UseUsageScopedReportParams) {
  const [scopedReport, setScopedReport] = useState<UsageSummaryReply | null>(null);
  const [scopedQueryKey, setScopedQueryKey] = useState<string>('');
  const [scopedFailedKey, setScopedFailedKey] = useState<string>('');
  const fetchSeqRef = useRef(0);
  const prevNonDateScopeRef = useRef<string>('');
  const lastSuccessAtByKeyRef = useRef<Map<string, Date>>(new Map());

  const hasExactCycle =
    period === 'custom' &&
    Boolean(activeQuotaCycle?.isAvailable) &&
    typeof activeQuotaCycle?.startSec === 'number' &&
    typeof activeQuotaCycle?.endExclusiveSec === 'number' &&
    activeQuotaCycle!.endExclusiveSec! > activeQuotaCycle!.startSec!;

  const customRangeDays = useMemo(
    () => (period === 'custom' && !hasExactCycle ? countInclusiveDays(customStartDate, customEndDate) : null),
    [period, hasExactCycle, customStartDate, customEndDate],
  );
  const isCustomReversed =
    period === 'custom' && !hasExactCycle && (!customStartDate || !customEndDate || customStartDate > customEndDate);
  const isCustomTooLarge =
    period === 'custom' &&
    !hasExactCycle &&
    !isCustomReversed &&
    customRangeDays !== null &&
    customRangeDays > MAX_CUSTOM_DATE_RANGE_DAYS;
  const isCustomInvalid = isCustomReversed || isCustomTooLarge;

  const isScoped = period === 'custom' || environmentId !== 'all' || accountId !== 'all';
  const currentQueryKey = `${period}|${environmentId}|${accountId}|${
    period === 'custom'
      ? hasExactCycle
        ? `ts:${activeQuotaCycle!.startSec}:${activeQuotaCycle!.endExclusiveSec}`
        : `${customStartDate}:${customEndDate}`
      : ''
  }`;

  const dispatchUsageFetch = useCallback(
    (force: boolean, seq: number, targetKey: string) => {
      if (!isScoped) {
        void fetchUsage(period, force);
        return;
      }
      void fetchUsage(
        period,
        force,
        environmentId,
        accountId,
        period === 'custom' ? customStartDate : undefined,
        period === 'custom' ? customEndDate : undefined,
        hasExactCycle
          ? {
              startSec: activeQuotaCycle!.startSec!,
              endExclusiveSec: activeQuotaCycle!.endExclusiveSec!,
              cycleWindow: activeQuotaCycle!.window,
              cycleFamily: activeQuotaCycle!.familyKey,
              cycleResetTime: activeQuotaCycle!.resetTimeIso ?? undefined,
            }
          : undefined,
      ).then((res) => {
        if (fetchSeqRef.current !== seq) return;
        if (res) {
          setScopedReport(res);
          setScopedQueryKey(targetKey);
          setScopedFailedKey('');
        } else {
          setScopedFailedKey(targetKey);
        }
      });
    },
    [
      activeQuotaCycle,
      accountId,
      customEndDate,
      customStartDate,
      environmentId,
      fetchUsage,
      hasExactCycle,
      isScoped,
      period,
    ],
  );

  // VC-P1-23: Clear stale scopedReport immediately on scope switch and require scopedQueryKey === currentQueryKey
  useEffect(() => {
    if (!reachable) return;
    if (period === 'custom' && isCustomInvalid) return;
    const seq = ++fetchSeqRef.current;
    const nonDateScope = `${period}|${environmentId}|${accountId}`;
    const isCustomDateEditOnly = period === 'custom' && prevNonDateScopeRef.current === nonDateScope;
    prevNonDateScopeRef.current = nonDateScope;

    setScopedReport(null);
    setScopedQueryKey('');
    setScopedFailedKey('');
    if (!isScoped) {
      dispatchUsageFetch(false, seq, currentQueryKey);
      return;
    }

    const targetKey = currentQueryKey;
    const runScopedFetch = () => {
      if (fetchSeqRef.current !== seq) return;
      dispatchUsageFetch(false, seq, targetKey);
    };

    if (isCustomDateEditOnly) {
      const timer = window.setTimeout(runScopedFetch, 150);
      return () => window.clearTimeout(timer);
    }
    runScopedFetch();
    return undefined;
  }, [accountId, currentQueryKey, dispatchUsageFetch, environmentId, isCustomInvalid, isScoped, period, reachable]);

  const handleRefreshUsage = useCallback(() => {
    if (isCustomInvalid) return;
    const seq = ++fetchSeqRef.current;
    dispatchUsageFetch(true, seq, currentQueryKey);
  }, [currentQueryKey, dispatchUsageFetch, isCustomInvalid]);

  const report = isScoped ? (scopedQueryKey === currentQueryKey ? scopedReport : undefined) : usageByPeriod[period];
  const loading = Boolean(usageLoading[period]);
  const usageErrorKey = buildUsageCacheKey(
    period,
    environmentId,
    accountId,
    period === 'custom' ? customStartDate : undefined,
    period === 'custom' ? customEndDate : undefined,
    hasExactCycle
      ? {
          startSec: activeQuotaCycle!.startSec!,
          endExclusiveSec: activeQuotaCycle!.endExclusiveSec!,
        }
      : undefined,
  );
  const readError = isScoped
    ? scopedFailedKey === currentQueryKey
      ? usageErrors[usageErrorKey]
      : undefined
    : usageErrors[period];
  const lastSuccessAt = lastSuccessAtByKeyRef.current.get(currentQueryKey) ?? null;

  useEffect(() => {
    if (report && !readError) {
      lastSuccessAtByKeyRef.current.set(currentQueryKey, new Date());
    }
  }, [report, readError, currentQueryKey]);

  return {
    scopedReport,
    scopedQueryKey,
    hasExactCycle,
    customRangeDays,
    isCustomReversed,
    isCustomTooLarge,
    isCustomInvalid,
    isScoped,
    currentQueryKey,
    report,
    loading,
    readError,
    lastSuccessAt,
    handleRefreshUsage,
  };
}
