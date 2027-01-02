import type { RefObject } from 'react';
import { ChevronLeft, Download, RotateCw, Search } from 'lucide-react';
import { formatAccountOptionLabel } from '../../lib/format';
import type { AvailableAccountUsageOption, FixedUsagePeriodKey, UsageConversationSortBy } from '../../lib/types';
import type { NormalizedSshEnv } from '../../lib/ssh';

const PERIODS: FixedUsagePeriodKey[] = ['today', '7d', '30d', 'all'];

export interface UsageLogToolbarProps {
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
  viewMode: 'events' | 'conversations';
  sortBy: UsageConversationSortBy;
  drillConversation: { id: string; code: string; title?: string; workspaceName?: string } | null;
  period: FixedUsagePeriodKey;
  usingCustomRange: boolean;
  customRange: { startDate: string; endDate: string; label?: string } | null;
  environmentId: string;
  accountId: string;
  query: string;
  loading: boolean;
  exporting: boolean;
  reachable?: boolean;
  onCancelExport?: () => void;
  hasEventRows: boolean;
  exportMenuOpen: boolean;
  exportMenuRef: RefObject<HTMLDivElement | null>;
  normalizedSshHosts: NormalizedSshEnv[];
  accountOptions: AvailableAccountUsageOption[];
  privacyMaskAccounts: boolean;
  onViewModeChange: (mode: 'events' | 'conversations') => void;
  onSortByChange: (sortBy: UsageConversationSortBy) => void;
  onClearDrilldown: () => void;
  onRefresh: () => void;
  onToggleExportMenu: () => void;
  onExport: (format: 'json' | 'csv') => void;
  onQueryChange: (val: string) => void;
  onEnvironmentChange: (val: string) => void;
  onAccountChange: (val: string) => void;
  onPeriodChange: (p: FixedUsagePeriodKey) => void;
  onReturnToCustomRange: () => void;
}

export function UsageLogToolbar({
  t,
  viewMode,
  sortBy,
  drillConversation,
  period,
  usingCustomRange,
  customRange,
  environmentId,
  accountId,
  query,
  loading,
  exporting,
  reachable = true,
  onCancelExport,
  hasEventRows,
  exportMenuOpen,
  exportMenuRef,
  normalizedSshHosts,
  accountOptions,
  privacyMaskAccounts,
  onViewModeChange,
  onSortByChange,
  onClearDrilldown,
  onRefresh,
  onToggleExportMenu,
  onExport,
  onQueryChange,
  onEnvironmentChange,
  onAccountChange,
  onPeriodChange,
  onReturnToCustomRange,
}: UsageLogToolbarProps) {
  const controlsDisabled = exporting || !reachable;
  const isConversationList = viewMode === 'conversations' && drillConversation === null;
  const isConversationDrilldown = viewMode === 'conversations' && drillConversation !== null;
  const drillTitleText = drillConversation
    ? !privacyMaskAccounts && drillConversation.title
      ? drillConversation.title
      : `#${drillConversation.code}`
    : '';
  const drillWorkspaceText =
    !privacyMaskAccounts && drillConversation?.workspaceName ? drillConversation.workspaceName : '';

  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <h3 id="gb-usage-log-title" style={{ margin: 0, fontSize: 18, fontWeight: 700 }}>
            {t('usage_log.title')}
          </h3>
          <div
            className="gb-segmented"
            role="tablist"
            aria-label={t('usage_log.mode.a11y')}
            onKeyDown={(e) => {
              if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return;
              e.preventDefault();
              const nextMode: 'events' | 'conversations' =
                e.key === 'Home'
                  ? 'events'
                  : e.key === 'End'
                  ? 'conversations'
                  : viewMode === 'events'
                  ? 'conversations'
                  : 'events';
              onViewModeChange(nextMode);
              const tabs = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
              tabs[nextMode === 'events' ? 0 : 1]?.focus();
            }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'events'}
              tabIndex={viewMode === 'events' ? 0 : -1}
              data-testid="win-usage-log-mode-events"
              className={`gb-segmented-btn ${viewMode === 'events' ? 'active' : ''}`}
              disabled={controlsDisabled}
              onClick={() => onViewModeChange('events')}
            >
              {t('usage_log.mode.events')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'conversations'}
              tabIndex={viewMode === 'conversations' ? 0 : -1}
              data-testid="win-usage-log-mode-conversations"
              className={`gb-segmented-btn ${viewMode === 'conversations' ? 'active' : ''}`}
              disabled={controlsDisabled}
              onClick={() => onViewModeChange('conversations')}
            >
              {t('usage_log.mode.conversations')}
            </button>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            type="button"
            className="gb-btn gb-btn-sm"
            disabled={loading || controlsDisabled}
            onClick={onRefresh}
          >
            <RotateCw size={12} className={loading ? 'gb-spin' : undefined} />
            <span>{t('common.refresh')}</span>
          </button>
          {exporting && onCancelExport && (
            <button type="button" className="gb-btn gb-btn-sm" onClick={onCancelExport}>
              <span>{t('common.cancel')}</span>
            </button>
          )}
          <div ref={exportMenuRef} style={{ position: 'relative' }}>
            <button
              type="button"
              className="gb-btn gb-btn-sm"
              disabled={loading || controlsDisabled || isConversationList || !hasEventRows}
              aria-haspopup="menu"
              aria-expanded={exportMenuOpen}
              onClick={onToggleExportMenu}
            >
              <Download size={12} />
              <span>{exporting ? t('usage_log.loading') : t('usage.export_btn')}</span>
            </button>
            {exportMenuOpen && !loading && !controlsDisabled && !isConversationList && hasEventRows && (
              <div
                role="menu"
                className="gb-dropdown"
                data-testid="win-usage-log-export-menu"
                style={{ minWidth: 152 }}
              >
                <button type="button" role="menuitem" className="gb-dropdown-item" onClick={() => onExport('json')}>
                  {t('usage.export.json')}
                </button>
                <button type="button" role="menuitem" className="gb-dropdown-item" onClick={() => onExport('csv')}>
                  {t('usage.export.csv')}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <div style={{ position: 'relative', flex: 1, minWidth: 160 }}>
          <Search
            size={13}
            style={{
              position: 'absolute',
              left: 10,
              top: '50%',
              transform: 'translateY(-50%)',
              color: 'var(--text-secondary)',
              pointerEvents: 'none',
            }}
          />
          <input
            type="text"
            className="gb-input"
            style={{ width: '100%', paddingLeft: 30 }}
            aria-label={isConversationList ? t('usage_log.conv.search_a11y') : t('usage_log.search_a11y')}
            placeholder={
              isConversationList ? t('usage_log.conv.search_placeholder') : t('usage_log.search_placeholder')
            }
            value={query}
            disabled={controlsDisabled}
            onChange={(e) => onQueryChange(e.target.value)}
          />
        </div>
        {normalizedSshHosts.length > 0 && (
          <select
            className="gb-select"
            style={{ height: 30, fontSize: 12, maxWidth: 160 }}
            aria-label={t('usage_log.env.a11y')}
            value={environmentId}
            disabled={controlsDisabled}
            onChange={(e) => onEnvironmentChange(e.target.value)}
          >
            <option value="all">{t('usage_log.env.all')}</option>
            <option value="local">{t('usage_log.env.local_label')}</option>
            {normalizedSshHosts.map((host) => (
              <option key={host.id || host.hostLabel} value={host.id}>
                {t('usage_log.env.ssh_label', { host: host.hostLabel })}
              </option>
            ))}
          </select>
        )}
        {accountOptions.length > 0 && (
          <select
            className="gb-select"
            style={{ height: 30, fontSize: 12, maxWidth: 170 }}
            aria-label={t('usage_log.account.a11y')}
            value={accountId}
            disabled={controlsDisabled}
            onChange={(e) => onAccountChange(e.target.value)}
          >
            <option value="all">{t('usage_log.account.all')}</option>
            {accountOptions.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {formatAccountOptionLabel(opt, privacyMaskAccounts)}
              </option>
            ))}
          </select>
        )}
        {isConversationList && (
          <select
            className="gb-select"
            data-testid="win-usage-log-conv-sort"
            style={{ height: 30, fontSize: 12 }}
            aria-label={t('usage_log.sort.a11y')}
            value={sortBy}
            disabled={controlsDisabled}
            onChange={(e) => onSortByChange(e.target.value as UsageConversationSortBy)}
          >
            <option value="cost">{t('usage_log.sort.cost')}</option>
            <option value="tokens">{t('usage_log.sort.tokens')}</option>
            <option value="requests">{t('usage_log.sort.requests')}</option>
            <option value="recent">{t('usage_log.sort.recent')}</option>
          </select>
        )}
        {usingCustomRange && customRange && (
          <span
            className="gb-pill gb-pill-blue tabular"
            style={{ height: 24, fontSize: 11, padding: '0 8px', flexShrink: 0 }}
          >
            {customRange.label || `${customRange.startDate} – ${customRange.endDate}`}
          </span>
        )}
        <div className="gb-segmented" role="group" aria-label={t('usage.period_a11y')}>
          {PERIODS.map((p) => (
            <button
              key={p}
              type="button"
              aria-pressed={!usingCustomRange && period === p}
              className={`gb-segmented-btn gb-focusable ${!usingCustomRange && period === p ? 'active' : ''}`}
              disabled={controlsDisabled}
              onClick={() => onPeriodChange(p)}
            >
              {t(`usage.period.${p}`)}
            </button>
          ))}
          {customRange && (
            <button
              type="button"
              data-testid="win-usage-log-custom-period"
              aria-pressed={usingCustomRange}
              className={`gb-segmented-btn gb-focusable ${usingCustomRange ? 'active' : ''}`}
              disabled={controlsDisabled}
              onClick={onReturnToCustomRange}
            >
              {t('usage.period.custom')}
            </button>
          )}
        </div>
      </div>

      {isConversationDrilldown && drillConversation && (
        <div
          data-testid="win-usage-log-drill-context"
          style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, height: 26 }}
        >
          <button
            type="button"
            className="gb-btn gb-btn-sm"
            data-testid="win-usage-log-drill-pill"
            aria-label={t('usage_log.conv.drill_a11y', { code: drillConversation.code })}
            disabled={controlsDisabled}
            style={{ height: 26, padding: '0 9px', gap: 3, flexShrink: 0 }}
            onClick={onClearDrilldown}
          >
            <ChevronLeft size={13} />
            <span>{t('usage_log.conv.back_to_list')}</span>
          </button>
          <span
            aria-hidden="true"
            style={{ width: 1, height: 13, background: 'var(--border)', flexShrink: 0 }}
          />
          <span
            title={drillTitleText}
            style={{
              fontSize: 12,
              fontWeight: 500,
              color: 'var(--text)',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              minWidth: 0,
            }}
          >
            {drillTitleText}
          </span>
          {drillWorkspaceText && (
            <span
              className="gb-pill gb-pill-neutral"
              style={{
                height: 17,
                fontSize: 10,
                padding: '0 6px',
                maxWidth: 112,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                flexShrink: 0,
              }}
            >
              {drillWorkspaceText}
            </span>
          )}
        </div>
      )}
    </>
  );
}
