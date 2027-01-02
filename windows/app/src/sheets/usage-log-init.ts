import type { FixedUsagePeriodKey, UsageConversationSortBy, UsagePeriodKey } from '../lib/types';

export type UsageLogOpenTransition = 'open' | 'close' | 'noop';

export function resolveUsageLogOpenTransition(wasOpen: boolean, isOpen: boolean): UsageLogOpenTransition {
  if (!wasOpen && isOpen) return 'open';
  if (wasOpen && !isOpen) return 'close';
  return 'noop';
}

export function shouldPreserveUsageLogRowsOnError(params: {
  reachable: boolean;
  existingRowsCount: number;
}): boolean {
  return !params.reachable && params.existingRowsCount > 0;
}

export function shouldReloadUsageLogOnReconnect(params: {
  open: boolean;
  prevReachable: boolean;
  reachable: boolean;
  hasError: boolean;
  hasRows: boolean;
}): boolean {
  const { open, prevReachable, reachable, hasError, hasRows } = params;
  return open && !prevReachable && reachable && (hasError || !hasRows);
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

export function buildUsageLogRequestPayload(params: {
  period: UsagePeriodKey;
  startDate?: string;
  endDate?: string;
  startSec?: number;
  endExclusiveSec?: number;
  environmentId: string;
  accountId: string;
  query: string;
  offset: number;
  pageSize: number;
  mode: 'events' | 'conversations';
  sortBy?: UsageConversationSortBy;
  conversationId?: string;
  force?: boolean;
  snapshotId: string | null;
}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    command: params.mode === 'conversations' ? 'usage_conversations' : 'usage_events',
    period: params.period,
    query: params.query,
    offset: params.offset,
    limit: params.pageSize,
  };
  if (params.mode === 'conversations') {
    payload.sortBy = params.sortBy ?? 'cost';
  } else if (params.conversationId) {
    payload.conversationId = params.conversationId;
  }
  if (params.period === 'custom') {
    if (
      typeof params.startSec === 'number' &&
      typeof params.endExclusiveSec === 'number' &&
      params.endExclusiveSec > params.startSec
    ) {
      payload.startSec = params.startSec;
      payload.endExclusiveSec = params.endExclusiveSec;
    } else if (params.startDate && params.endDate) {
      payload.startDate = params.startDate;
      payload.endDate = params.endDate;
    }
  }
  if (params.environmentId && params.environmentId !== 'all') {
    payload.environmentId = params.environmentId;
  }
  if (params.accountId && params.accountId !== 'all' && params.accountId !== 'unattributed') {
    payload.accountId = params.accountId;
  }
  if (params.force) {
    payload.force = true;
    payload.pinSnapshot = true;
  } else if (params.snapshotId) {
    payload.snapshotId = params.snapshotId;
  } else {
    payload.pinSnapshot = true;
  }
  return payload;
}
