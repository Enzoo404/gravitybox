import { AlertTriangle } from 'lucide-react';
import type { InsightsBannerViewModel } from './insights-helpers';

export interface InsightsStatusBannerProps {
  banner: InsightsBannerViewModel;
  reconnecting: boolean;
  onRetry: () => void;
  onReconnect: () => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function InsightsStatusBanner({ banner, reconnecting, onRetry, onReconnect, t }: InsightsStatusBannerProps) {
  if (banner.kind === 'none') return null;
  const isError = banner.kind === 'error';
  const isReconnect = banner.actionKind === 'reconnect';

  return (
    <div
      role={isError ? 'alert' : 'status'}
      data-testid={isError ? 'insights-error-banner' : 'insights-historical-only-banner'}
      data-stale-scope={isError && banner.isStaleScope ? 'true' : undefined}
      className="gb-card"
      style={{
        padding: '10px 14px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
        borderColor: isError ? 'var(--danger-border)' : 'var(--warning-border)',
        background: isError ? 'var(--danger-soft)' : 'var(--warning-soft)',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          minWidth: 0,
          fontSize: 12,
          color: isError ? 'var(--danger)' : 'var(--warning)',
        }}
      >
        <AlertTriangle size={14} style={{ flexShrink: 0 }} />
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{banner.message}</span>
      </div>
      {isReconnect ? (
        <button
          type="button"
          className="gb-btn gb-btn-sm"
          data-testid="insights-banner-reconnect-btn"
          disabled={reconnecting}
          onClick={onReconnect}
        >
          {t('common.reconnect')}
        </button>
      ) : (
        <button type="button" className="gb-btn gb-btn-sm" onClick={onRetry}>
          {t('insights.ui.retry')}
        </button>
      )}
    </div>
  );
}

export interface InsightsEmptyStateProps {
  reachable: boolean;
  reconnecting: boolean;
  fetchError: string | null;
  maskText: (raw: string | undefined | null) => string;
  onRetry: () => void;
  onReconnect: () => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function InsightsEmptyState({
  reachable,
  reconnecting,
  fetchError,
  maskText,
  onRetry,
  onReconnect,
  t,
}: InsightsEmptyStateProps) {
  return (
    <div
      className="gb-card"
      data-testid="insights-empty-offline"
      style={{
        padding: '28px 20px',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        textAlign: 'center',
        gap: 10,
      }}
    >
      <AlertTriangle size={18} style={{ color: 'var(--warning)' }} />
      <div style={{ fontSize: 13.5, fontWeight: 600 }}>
        {!reachable
          ? t('menu_panel.usage.service_offline')
          : fetchError
            ? maskText(fetchError)
            : t('overview.usage.stats_unavailable')}
      </div>
      {!reachable ? (
        <button type="button" className="gb-btn gb-btn-primary gb-btn-sm" disabled={reconnecting} onClick={onReconnect}>
          {t('common.reconnect')}
        </button>
      ) : (
        <button type="button" className="gb-btn gb-btn-sm" onClick={onRetry}>
          {t('insights.ui.retry')}
        </button>
      )}
    </div>
  );
}
