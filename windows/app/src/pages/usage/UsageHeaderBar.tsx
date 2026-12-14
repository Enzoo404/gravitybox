import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Calendar,
  Check,
  ChevronDown,
  CircleUserRound,
  Download,
  FileJson,
  FileSpreadsheet,
  Layers,
  RotateCw,
  Server,
  SlidersHorizontal,
  Timer,
} from 'lucide-react';
import { UsageCustomRangePopover } from '../../components/UsageCustomRangePopover';
import { formatShortTime } from '../../lib/format';
import type { CustomDatePreset } from '../../lib/date';
import type { ResolvedLocale } from '../../lib/i18n';
import {
  normalizeSshEnvironment,
  sshStateI18nKey,
  sshStatePillClass,
  type NormalizedSshEnv,
} from '../../lib/ssh';
import type {
  FixedUsagePeriodKey,
  UsagePeriodKey,
  UsageSummaryReply,
} from '../../lib/types';
import type { UsageQuotaCycleOption } from '../../lib/usage-cycles';
import { FIXED_PERIODS } from './usage-derivations';

export interface UsageHeaderBarProps {
  stickyHeaderRef: RefObject<HTMLDivElement | null>;
  headerRowRef: RefObject<HTMLDivElement | null>;
  headerTitleRef: RefObject<HTMLHeadingElement | null>;
  headerActionsRef: RefObject<HTMLDivElement | null>;
  scopeMenuRef: RefObject<HTMLDivElement | null>;
  scopeTriggerRef: RefObject<HTMLButtonElement | null>;
  periodSegRef: RefObject<HTMLDivElement | null>;
  customTriggerRef: RefObject<HTMLButtonElement | null>;
  customPopoverRef: RefObject<HTMLDivElement | null>;
  exportMenuRef: RefObject<HTMLDivElement | null>;
  environmentBeforeCycleRef: MutableRefObject<string | null>;
  isHeaderScrolled: boolean;
  isPeriodSegmentFolded: boolean;
  showScopePill: boolean;
  hasSshEnvs: boolean;
  showAccountSection: boolean;
  scopeMenuOpen: boolean;
  setScopeMenuOpen: Dispatch<SetStateAction<boolean>>;
  scopeTriggerState: { label: string; active: boolean };
  normalizedSshHosts: NormalizedSshEnv[];
  selectedSshHost: NormalizedSshEnv | null;
  environmentId: string;
  setEnvironmentId: (id: string) => void;
  envShareTextById: Map<string, string>;
  accountId: string;
  formattedAccountItems: Array<{ id: string; label: string }>;
  handleAccountSelectChange: (nextAcc: string) => void;
  period: UsagePeriodKey;
  setPeriod: (p: UsagePeriodKey) => void;
  activeQuotaCycle: UsageQuotaCycleOption | null;
  setActiveQuotaCycle: (opt: UsageQuotaCycleOption | null) => void;
  restoreScopeBeforeQuotaCycleIfNeeded: () => void;
  customPopoverOpen: boolean;
  setCustomPopoverOpen: Dispatch<SetStateAction<boolean>>;
  customButtonLabel: string;
  customStartDate: string;
  customEndDate: string;
  isCustomInvalid: boolean;
  matchedCalendarPreset: CustomDatePreset | null;
  commonPopoverPeriods?: Array<{ key: FixedUsagePeriodKey; label: string }>;
  quotaCycleOptions: UsageQuotaCycleOption[];
  applyCustomDatePreset: (preset: CustomDatePreset) => void;
  handleApplyCustomDates: (start: string, end: string) => void;
  handleSelectQuotaCycle: (opt: UsageQuotaCycleOption) => void;
  exportMenuOpen: boolean;
  setExportMenuOpen: Dispatch<SetStateAction<boolean>>;
  canExport: boolean;
  handleExport: (format: 'json' | 'csv') => Promise<void>;
  loading: boolean;
  reachable: boolean;
  remoteSyncing: boolean;
  readError?: string;
  report: UsageSummaryReply | null | undefined;
  lastSuccessAt: Date | null;
  handleRefreshUsage: () => void;
  refreshRemoteEnvironments: (envId?: string) => Promise<void>;
  locale: ResolvedLocale;
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
  maskText: (raw: string | undefined | null) => string;
}

export function UsageHeaderBar({
  stickyHeaderRef,
  headerRowRef,
  headerTitleRef,
  headerActionsRef,
  scopeMenuRef,
  scopeTriggerRef,
  periodSegRef,
  customTriggerRef,
  customPopoverRef,
  exportMenuRef,
  environmentBeforeCycleRef,
  isHeaderScrolled,
  isPeriodSegmentFolded,
  showScopePill,
  hasSshEnvs,
  showAccountSection,
  scopeMenuOpen,
  setScopeMenuOpen,
  scopeTriggerState,
  normalizedSshHosts,
  selectedSshHost,
  environmentId,
  setEnvironmentId,
  envShareTextById,
  accountId,
  formattedAccountItems,
  handleAccountSelectChange,
  period,
  setPeriod,
  activeQuotaCycle,
  setActiveQuotaCycle,
  restoreScopeBeforeQuotaCycleIfNeeded,
  customPopoverOpen,
  setCustomPopoverOpen,
  customButtonLabel,
  customStartDate,
  customEndDate,
  isCustomInvalid,
  matchedCalendarPreset,
  commonPopoverPeriods,
  quotaCycleOptions,
  applyCustomDatePreset,
  handleApplyCustomDates,
  handleSelectQuotaCycle,
  exportMenuOpen,
  setExportMenuOpen,
  canExport,
  handleExport,
  loading,
  reachable,
  remoteSyncing,
  readError,
  report,
  lastSuccessAt,
  handleRefreshUsage,
  refreshRemoteEnvironments,
  locale,
  t,
  maskText,
}: UsageHeaderBarProps) {
  return (
    <>
      {/* Sticky Single-Row Page Header (v1.3.1 unified with Overview / Accounts / Settings / About) */}
      <div
        ref={stickyHeaderRef}
        className={`gb-usage-sticky-header${isHeaderScrolled ? ' is-scrolled' : ''}`}
      >
        <div
          ref={headerRowRef}
          className="gb-usage-header-row"
          data-testid="win-usage-header-row"
        >
          <h1
            ref={headerTitleRef}
            className="gb-page-title"
            style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
          >
            {t('usage.title')}
          </h1>

          <div className="gb-usage-header-filters">
            {showScopePill && (
              <div ref={scopeMenuRef} style={{ position: 'relative' }}>
                <button
                  ref={scopeTriggerRef}
                  type="button"
                  className={`gb-usage-pill-trigger${scopeTriggerState.active ? ' is-active' : ''}`}
                  data-testid="win-usage-scope-trigger"
                  aria-label={t('usage.scope.a11y')}
                  aria-haspopup="menu"
                  aria-expanded={scopeMenuOpen}
                  onClick={() => setScopeMenuOpen((prev) => !prev)}
                >
                  {hasSshEnvs ? (
                    <Layers size={12.5} className="gb-usage-pill-icon" />
                  ) : (
                    <CircleUserRound size={12.5} className="gb-usage-pill-icon" />
                  )}
                  <span>{scopeTriggerState.label}</span>
                  <ChevronDown size={11.5} className="gb-usage-pill-chevron" />
                </button>
                {scopeMenuOpen && (() => {
                  const onlineHosts = normalizedSshHosts.filter(
                    (h) => h.state === 'online' || h.state === 'auth_expired',
                  );
                  const offlineHosts = normalizedSshHosts.filter(
                    (h) => h.state !== 'online' && h.state !== 'auth_expired',
                  );
                  return (
                    <div
                      role="menu"
                      className="gb-dropdown gb-usage-scope-menu"
                      data-testid="win-usage-scope-menu"
                    >
                      {hasSshEnvs && (
                        <>
                          {showAccountSection && (
                            <div className="gb-usage-scope-section">
                              {t('usage.scope.section.environment')}
                            </div>
                          )}
                          <button
                            type="button"
                            role="menuitemradio"
                            aria-checked={environmentId === 'all'}
                            data-testid="win-usage-scope-env-all"
                            className={`gb-usage-scope-item${environmentId === 'all' ? ' is-selected' : ''}`}
                            onClick={() => {
                              environmentBeforeCycleRef.current = null;
                              setEnvironmentId('all');
                              setScopeMenuOpen(false);
                            }}
                          >
                            <span className="gb-usage-scope-item-main">
                              <span className="gb-usage-scope-item-check">
                                {environmentId === 'all' && <Check size={12} />}
                              </span>
                              <span className="gb-usage-scope-item-label">
                                {t('ssh.scope.all', undefined, '全部')}
                              </span>
                            </span>
                            {(envShareTextById.has('local') || normalizedSshHosts.length > 0) && (
                              <span className="gb-usage-scope-item-meta tabular">100%</span>
                            )}
                          </button>
                          <button
                            type="button"
                            role="menuitemradio"
                            aria-checked={environmentId === 'local'}
                            data-testid="win-usage-scope-env-local"
                            className={`gb-usage-scope-item${environmentId === 'local' ? ' is-selected' : ''}`}
                            onClick={() => {
                              environmentBeforeCycleRef.current = null;
                              setEnvironmentId('local');
                              setScopeMenuOpen(false);
                            }}
                          >
                            <span className="gb-usage-scope-item-main">
                              <span className="gb-usage-scope-item-check">
                                {environmentId === 'local' && <Check size={12} />}
                              </span>
                              <span className="gb-usage-scope-item-label">
                                {t('ssh.scope.local', undefined, '本机')}
                              </span>
                            </span>
                            {envShareTextById.get('local') && (
                              <span className="gb-usage-scope-item-meta tabular">
                                {envShareTextById.get('local')}
                              </span>
                            )}
                          </button>
                          {[...onlineHosts, ...offlineHosts].map((host) => {
                            const isSelected = environmentId === host.id;
                            const label =
                              host.state === 'auth_expired'
                                ? `${host.hostLabel} · ${t(sshStateI18nKey(host.state))}`
                                : host.state !== 'online'
                                ? t('usage.env.offline_suffix', { label: host.hostLabel })
                                : host.hostLabel;
                            const shareText = envShareTextById.get(host.id);
                            return (
                              <button
                                key={host.id}
                                type="button"
                                role="menuitemradio"
                                aria-checked={isSelected}
                                data-testid={`win-usage-scope-env-${host.id}`}
                                className={`gb-usage-scope-item${isSelected ? ' is-selected' : ''}`}
                                onClick={() => {
                                  environmentBeforeCycleRef.current = null;
                                  setEnvironmentId(host.id);
                                  setScopeMenuOpen(false);
                                }}
                              >
                                <span className="gb-usage-scope-item-main">
                                  <span className="gb-usage-scope-item-check">
                                    {isSelected && <Check size={12} />}
                                  </span>
                                  <span className="gb-usage-scope-item-label">{label}</span>
                                </span>
                                {shareText && (
                                  <span className="gb-usage-scope-item-meta tabular">{shareText}</span>
                                )}
                              </button>
                            );
                          })}
                          <button
                            type="button"
                            role="menuitem"
                            className="gb-usage-scope-item"
                            disabled={!reachable || remoteSyncing}
                            style={{ color: 'var(--text-secondary)', fontSize: 11.5 }}
                            onClick={() => {
                              setScopeMenuOpen(false);
                              void refreshRemoteEnvironments(environmentId);
                            }}
                          >
                            <span className="gb-usage-scope-item-main">
                              <span className="gb-usage-scope-item-check">
                                <RotateCw size={11} className={remoteSyncing ? 'gb-spin' : undefined} />
                              </span>
                              <span className="gb-usage-scope-item-label">
                                {t('ssh.sync.short_btn')}
                              </span>
                            </span>
                          </button>
                        </>
                      )}
                      {hasSshEnvs && showAccountSection && <div className="gb-usage-scope-divider" />}
                      {showAccountSection && (
                        <>
                          {hasSshEnvs && (
                            <div className="gb-usage-scope-section">
                              {t('usage.scope.section.account')}
                            </div>
                          )}
                          <button
                            type="button"
                            role="menuitemradio"
                            aria-checked={accountId === 'all'}
                            data-testid="win-usage-scope-acc-all"
                            className={`gb-usage-scope-item${accountId === 'all' ? ' is-selected' : ''}`}
                            onClick={() => {
                              handleAccountSelectChange('all');
                              setScopeMenuOpen(false);
                            }}
                          >
                            <span className="gb-usage-scope-item-main">
                              <span className="gb-usage-scope-item-check">
                                {accountId === 'all' && <Check size={12} />}
                              </span>
                              <span className="gb-usage-scope-item-label">
                                {t('usage.account.all')}
                              </span>
                            </span>
                          </button>
                          {formattedAccountItems.map((acc) => {
                            const isSelected = accountId === acc.id;
                            return (
                              <button
                                key={acc.id}
                                type="button"
                                role="menuitemradio"
                                aria-checked={isSelected}
                                data-testid={`win-usage-scope-acc-${acc.id}`}
                                className={`gb-usage-scope-item${isSelected ? ' is-selected' : ''}`}
                                onClick={() => {
                                  handleAccountSelectChange(acc.id);
                                  setScopeMenuOpen(false);
                                }}
                              >
                                <span className="gb-usage-scope-item-main">
                                  <span className="gb-usage-scope-item-check">
                                    {isSelected && <Check size={12} />}
                                  </span>
                                  <span className="gb-usage-scope-item-label">{acc.label}</span>
                                </span>
                              </button>
                            );
                          })}
                        </>
                      )}
                    </div>
                  );
                })()}
              </div>
            )}

            <div className="gb-usage-time-cluster">
              {!isPeriodSegmentFolded && (
                <div
                  ref={periodSegRef}
                  className="gb-segmented gb-usage-period-seg"
                  data-testid="win-usage-period-segment"
                >
                  {FIXED_PERIODS.map((p) => {
                    const segLabel =
                      p === '7d'
                        ? t('usage.period.7d_short')
                        : p === '30d'
                        ? t('usage.period.30d_short')
                        : t(`usage.period.${p}`);
                    return (
                      <button
                        key={p}
                        type="button"
                        className={`gb-segmented-btn ${period === p ? 'active' : ''}`}
                        onClick={() => {
                          setActiveQuotaCycle(null);
                          restoreScopeBeforeQuotaCycleIfNeeded();
                          setPeriod(p);
                        }}
                      >
                        {segLabel}
                      </button>
                    );
                  })}
                </div>
              )}

              <div ref={customPopoverRef} style={{ position: 'relative' }}>
                <button
                  ref={customTriggerRef}
                  type="button"
                  className={`gb-usage-pill-trigger${period === 'custom' ? ' is-active' : ''}`}
                  data-testid="win-usage-custom-trigger"
                  aria-label={t('usage.period.more_a11y')}
                  aria-haspopup="dialog"
                  aria-expanded={customPopoverOpen}
                  onClick={() => setCustomPopoverOpen((prev) => !prev)}
                >
                  {period === 'custom' && activeQuotaCycle ? (
                    <Timer size={12.5} className="gb-usage-pill-icon" />
                  ) : (
                    <Calendar size={12.5} className="gb-usage-pill-icon" />
                  )}
                  <span>{customButtonLabel}</span>
                  <ChevronDown size={11.5} className="gb-usage-pill-chevron" />
                </button>
                {customPopoverOpen && (
                  <UsageCustomRangePopover
                    anchorRef={customPopoverRef}
                    onClose={() => setCustomPopoverOpen(false)}
                    startDate={customStartDate}
                    endDate={customEndDate}
                    cycleOptions={quotaCycleOptions}
                    activeCycleId={period === 'custom' ? activeQuotaCycle?.id ?? null : null}
                    activeCalendarPreset={period === 'custom' ? matchedCalendarPreset : null}
                    commonPeriods={commonPopoverPeriods}
                    activeCommonPeriod={period === 'custom' ? null : period}
                    locale={locale}
                    t={t}
                    onSelectCommonPeriod={(nextP) => {
                      setCustomPopoverOpen(false);
                      setActiveQuotaCycle(null);
                      restoreScopeBeforeQuotaCycleIfNeeded();
                      setPeriod(nextP);
                    }}
                    onSelectCycle={handleSelectQuotaCycle}
                    onSelectPreset={applyCustomDatePreset}
                    onApplyDates={handleApplyCustomDates}
                  />
                )}
              </div>
            </div>
          </div>

          <div ref={headerActionsRef} className="gb-usage-header-actions">
            <button
              type="button"
              className="gb-btn gb-btn-sm"
              data-testid="win-usage-refresh-btn"
              disabled={!reachable || loading || isCustomInvalid}
              onClick={handleRefreshUsage}
            >
              <RotateCw size={12} className={loading ? 'gb-spin' : undefined} />
              <span>{t('common.refresh')}</span>
            </button>
            <div ref={exportMenuRef} style={{ position: 'relative' }}>
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                data-testid="win-usage-export-btn"
                disabled={!canExport}
                aria-haspopup="menu"
                aria-expanded={exportMenuOpen}
                onClick={() => setExportMenuOpen((prev) => !prev)}
              >
                <Download size={12} />
                <span>{t('usage.export_btn')}</span>
              </button>
              {exportMenuOpen && canExport && (
                <div
                  role="menu"
                  className="gb-dropdown"
                  data-testid="win-usage-export-menu"
                  style={{ minWidth: 152 }}
                >
                  <button
                    type="button"
                    role="menuitem"
                    className="gb-dropdown-item"
                    onClick={() => void handleExport('json')}
                  >
                    {t('usage.export.json')}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="gb-dropdown-item"
                    onClick={() => void handleExport('csv')}
                  >
                    {t('usage.export.csv')}
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {selectedSshHost && (selectedSshHost.state === 'offline_recent' || selectedSshHost.state === 'historical_only') && (
        <div className="gb-subcard" style={{ padding: '8px 12px', fontSize: 11.5, color: 'var(--text-secondary)' }}>
          {selectedSshHost.state === 'offline_recent'
            ? t('usage.env.offline_recent_notice', { host: selectedSshHost.hostLabel })
            : t('usage.env.historical_notice', { host: selectedSshHost.hostLabel })}
        </div>
      )}

      {readError && (
        <div
          data-testid="win-usage-read-error-banner"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            padding: '8px 12px',
            borderRadius: 10,
            fontSize: 11.5,
            fontWeight: 500,
            color: 'var(--warning)',
            background: 'color-mix(in srgb, var(--warning) 10%, transparent)',
            border: '1px solid color-mix(in srgb, var(--warning) 28%, transparent)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <AlertTriangle size={13} style={{ flexShrink: 0 }} />
            <span>
              {!report
                ? t('menu_panel.usage.read_failed', { error: maskText(readError) })
                : lastSuccessAt
                ? t('usage.error.read_keep_cached_time', {
                    period: t(`usage.period.${period}`),
                    time: `${String(lastSuccessAt.getHours()).padStart(2, '0')}:${String(
                      lastSuccessAt.getMinutes(),
                    ).padStart(2, '0')}`,
                    error: maskText(readError),
                  })
                : t('usage.error.read_keep_cached', {
                    period: t(`usage.period.${period}`),
                    error: maskText(readError),
                  })}
            </span>
          </div>
          <button
            type="button"
            className="gb-btn gb-btn-sm"
            data-testid="win-usage-read-error-retry-btn"
            disabled={!reachable || loading || isCustomInvalid}
            onClick={handleRefreshUsage}
          >
            {t('usage.error.retry')}
          </button>
        </div>
      )}
    </>
  );
}
