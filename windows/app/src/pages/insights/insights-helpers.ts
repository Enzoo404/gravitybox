import type { InsightsRangeId, InsightsReportPayload, InsightsSummaryReply } from '../../lib/types';

export interface InsightsScopeRef {
  range: InsightsRangeId;
  accountId: string;
  environmentId: string;
}

export function isCommittedInsightsScopeStale(
  committedScope: InsightsScopeRef | null | undefined,
  currentScope: InsightsScopeRef,
): boolean {
  if (!committedScope) return false;
  return (
    committedScope.range !== currentScope.range ||
    committedScope.accountId !== currentScope.accountId ||
    committedScope.environmentId !== currentScope.environmentId
  );
}

export type InsightsReplyOutcome = { kind: 'ok'; report: InsightsReportPayload } | { kind: 'error'; error: string };

export function resolveInsightsReplyOutcome(
  reply: InsightsSummaryReply | null | undefined,
  fallbackError: string,
): InsightsReplyOutcome {
  if (reply?.ok && reply.report) {
    return { kind: 'ok', report: reply.report };
  }
  const err = typeof reply?.error === 'string' ? reply.error.trim() : '';
  return { kind: 'error', error: err || fallbackError };
}

export function resolveInsightsOfflineError(params: {
  reachable: boolean;
  hasCommittedReport: boolean;
  isStaleScope: boolean;
  force: boolean;
  existingError: string | null;
  offlineErrorText: string;
}): string | null {
  if (params.reachable) return params.existingError;
  if (!params.hasCommittedReport) return params.existingError;
  if (params.force || params.isStaleScope) {
    return params.offlineErrorText;
  }
  return params.existingError;
}

export function formatCommittedInsightsScopeLabel(params: {
  scope: InsightsScopeRef;
  rangeLabel: string;
  environmentLabel: string;
  accountLabel: string | null;
}): string {
  const parts: string[] = [params.rangeLabel];
  if (params.scope.environmentId !== 'all' && params.environmentLabel) {
    parts.push(params.environmentLabel);
  }
  if (params.scope.accountId !== 'all' && params.accountLabel) {
    parts.push(params.accountLabel);
  }
  return parts.filter(Boolean).join(' · ');
}

export interface InsightsBannerViewModel {
  kind: 'error' | 'historical_only' | 'none';
  message: string;
  actionKind: 'retry' | 'reconnect';
  isStaleScope: boolean;
}

export function resolveInsightsBannerState(params: {
  reachable: boolean;
  hasCommittedReport: boolean;
  isStaleScope: boolean;
  fetchError: string | null;
  dataAvailability?: string | null;
  committedScopeLabel: string;
  maskText: (raw: string | undefined | null) => string;
  t: (key: string, vars?: Record<string, string | number>) => string;
}): InsightsBannerViewModel {
  const rawErr = (params.fetchError ?? '').trim();
  const offlineWithCommitted = !params.reachable && params.hasCommittedReport;
  if (rawErr || offlineWithCommitted) {
    const effectiveRawErr = rawErr || params.t('backend.error.not_connected');
    const maskedErr = params.maskText(effectiveRawErr);
    const useStaleCopy = params.hasCommittedReport && params.isStaleScope && Boolean(params.committedScopeLabel.trim());
    const message = useStaleCopy
      ? params.t('insights.ui.error_banner_stale_scope', {
          scope: params.committedScopeLabel,
          error: maskedErr,
        })
      : params.t('insights.ui.error_banner', { error: maskedErr });
    return {
      kind: 'error',
      message,
      actionKind: params.reachable ? 'retry' : 'reconnect',
      isStaleScope: useStaleCopy,
    };
  }
  if (params.dataAvailability === 'historical_only') {
    return {
      kind: 'historical_only',
      message: params.t('insights.ui.historical_only_notice'),
      actionKind: params.reachable ? 'retry' : 'reconnect',
      isStaleScope: false,
    };
  }
  return {
    kind: 'none',
    message: '',
    actionKind: 'retry',
    isStaleScope: false,
  };
}
