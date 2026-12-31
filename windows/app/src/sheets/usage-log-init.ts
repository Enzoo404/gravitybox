import type { FixedUsagePeriodKey, UsagePeriodKey } from '../lib/types';

export type UsageLogOpenTransition = 'open' | 'close' | 'noop';

export function resolveUsageLogOpenTransition(wasOpen: boolean, isOpen: boolean): UsageLogOpenTransition {
  if (!wasOpen && isOpen) return 'open';
  if (wasOpen && !isOpen) return 'close';
  return 'noop';
}

export interface UsageLogInitialSnapshot {
  initialPeriod: UsagePeriodKey;
  initialCustomStartDate?: string;
  initialCustomEndDate?: string;
  initialCustomStartSec?: number;
  initialCustomEndExclusiveSec?: number;
  initialCustomRangeLabel?: string;
  initialEnvironmentId: string;
  safeInitialAccountId: string;
}

export interface UsageLogResolvedInit {
  hasCustom: boolean;
  hasExact: boolean;
  startDate: string;
  endDate: string;
  periodState: FixedUsagePeriodKey;
  requestPeriod: UsagePeriodKey;
  customRange: {
    startDate: string;
    endDate: string;
    startSec?: number;
    endExclusiveSec?: number;
    label?: string;
  } | null;
  environmentId: string;
  accountId: string;
}

export function buildUsageLogInitialState(snap: UsageLogInitialSnapshot): UsageLogResolvedInit {
  const startDate = (snap.initialCustomStartDate ?? '').trim();
  const endDate = (snap.initialCustomEndDate ?? '').trim();
  const hasExact =
    snap.initialPeriod === 'custom' &&
    typeof snap.initialCustomStartSec === 'number' &&
    typeof snap.initialCustomEndExclusiveSec === 'number' &&
    snap.initialCustomEndExclusiveSec > snap.initialCustomStartSec;
  const hasCustom = hasExact || (snap.initialPeriod === 'custom' && Boolean(startDate) && Boolean(endDate));
  const periodState: FixedUsagePeriodKey = snap.initialPeriod === 'custom' ? 'today' : snap.initialPeriod;
  const requestPeriod: UsagePeriodKey = hasCustom ? 'custom' : periodState;
  const customRange = hasCustom
    ? {
        startDate,
        endDate,
        ...(hasExact
          ? {
              startSec: snap.initialCustomStartSec,
              endExclusiveSec: snap.initialCustomEndExclusiveSec,
              label: snap.initialCustomRangeLabel,
            }
          : {}),
      }
    : null;
  return {
    hasCustom,
    hasExact,
    startDate,
    endDate,
    periodState,
    requestPeriod,
    customRange,
    environmentId: snap.initialEnvironmentId,
    accountId: snap.safeInitialAccountId,
  };
}
