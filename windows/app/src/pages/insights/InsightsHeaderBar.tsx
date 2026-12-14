import type { Dispatch, RefObject, SetStateAction } from 'react';
import {
  Check,
  ChevronDown,
  CircleUserRound,
  Layers,
  RotateCw,
  Sparkles,
} from 'lucide-react';
import {
  normalizeSshEnvironment,
  sshStateI18nKey,
  type NormalizedSshEnv,
} from '../../lib/ssh';
import type { InsightsRangeId } from '../../lib/types';
import { RANGE_OPTIONS } from './InsightsMicroVisuals';

export interface InsightsHeaderBarProps {
  stickyHeaderRef: RefObject<HTMLDivElement | null>;
  scopeMenuRef: RefObject<HTMLDivElement | null>;
  isHeaderScrolled: boolean;
  showScopePill: boolean;
  scopeSummary: { label: string; active: boolean };
  scopeMenuOpen: boolean;
  setScopeMenuOpen: Dispatch<SetStateAction<boolean>>;
  hasSsh: boolean;
  showAccountSection: boolean;
  normalizedSshHosts: NormalizedSshEnv[];
  environmentId: string;
  setEnvironmentId: (id: string) => void;
  envShareTextById: Map<string, string>;
  accountId: string;
  setAccountId: (id: string) => void;
  mergedAccountOptions: Array<{ id: string; label: string }>;
  range: InsightsRangeId;
  setRange: (r: InsightsRangeId) => void;
  annualReportEntryEnabled: boolean;
  isSeasonal: boolean;
  showYearEndCard: boolean;
  seasonalUnseen: boolean;
  annualBtnLabel: string;
  openAnnualReport: (year?: number) => void;
  loading: boolean;
  reachable: boolean;
  fetchInsights: (force?: boolean) => Promise<void>;
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
}

export function InsightsHeaderBar({
  stickyHeaderRef,
  scopeMenuRef,
  isHeaderScrolled,
  showScopePill,
  scopeSummary,
  scopeMenuOpen,
  setScopeMenuOpen,
  hasSsh,
  showAccountSection,
  normalizedSshHosts,
  environmentId,
  setEnvironmentId,
  envShareTextById,
  accountId,
  setAccountId,
  mergedAccountOptions,
  range,
  setRange,
  annualReportEntryEnabled: ANNUAL_REPORT_ENTRY_ENABLED,
  isSeasonal,
  showYearEndCard,
  seasonalUnseen,
  annualBtnLabel,
  openAnnualReport,
  loading,
  reachable,
  fetchInsights,
  t,
}: InsightsHeaderBarProps) {
  return (
      <div
        ref={stickyHeaderRef}
        className={`gb-usage-sticky-header${isHeaderScrolled ? ' is-scrolled' : ''}`}
      >
        <div
          className="gb-usage-header-row"
          data-testid="win-insights-header-row"
          style={{ flexWrap: 'wrap', rowGap: 6 }}
        >
          <h1 className="gb-page-title" style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>
            {t('nav.insights')}
          </h1>

          <div className="gb-usage-header-filters">
            {showScopePill && (
              <div ref={scopeMenuRef} style={{ position: 'relative' }}>
                <button
                  type="button"
                  data-testid="insights-scope-trigger"
                  className={`gb-usage-pill-trigger${scopeSummary.active ? ' is-active' : ''}`}
                  aria-label={t('insights.ui.filter_scope_a11y')}
                  aria-haspopup="menu"
                  aria-expanded={scopeMenuOpen}
                  onClick={() => setScopeMenuOpen((prev) => !prev)}
                >
                  {hasSsh ? (
                    <Layers size={12.5} className="gb-usage-pill-icon" />
                  ) : (
                    <CircleUserRound size={12.5} className="gb-usage-pill-icon" />
                  )}
                  <span style={{ maxWidth: 118, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {scopeSummary.label}
                  </span>
                  <ChevronDown size={11.5} className="gb-usage-pill-chevron" />
                </button>

                {scopeMenuOpen && (() => {
                  const onlineHosts = normalizedSshHosts.filter(
                    (h) => h.state === 'online' || h.state === 'auth_expired',
                  );
                  const offlineHosts = normalizedSshHosts.filter(
                    (h) => h.state !== 'online' && h.state !== 'auth_expired',
                  );
                  const renderHostButton = (host: ReturnType<typeof normalizeSshEnvironment>) => {
                    const isSelected = environmentId === host.id;
                    const label =
                      host.state === 'auth_expired'
                        ? `${host.hostLabel} · ${t(sshStateI18nKey(host.state))}`
                        : host.state !== 'online'
                        ? `${host.hostLabel} · ${t(sshStateI18nKey(host.state))}`
                        : host.hostLabel;
                    const shareText = envShareTextById.get(host.id);
                    return (
                      <button
                        key={host.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={isSelected}
                        className={`gb-usage-scope-item${isSelected ? ' is-selected' : ''}`}
                        onClick={() => {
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
                  };
                  return (
                  <div role="menu" className="gb-dropdown gb-usage-scope-menu" data-testid="insights-scope-menu">
                    {hasSsh && (
                      <>
                        {showAccountSection && (
                          <div className="gb-usage-scope-section">{t('usage.scope.section.environment')}</div>
                        )}
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={environmentId === 'all'}
                          className={`gb-usage-scope-item${environmentId === 'all' ? ' is-selected' : ''}`}
                          onClick={() => {
                            setEnvironmentId('all');
                            setScopeMenuOpen(false);
                          }}
                        >
                          <span className="gb-usage-scope-item-main">
                            <span className="gb-usage-scope-item-check">
                              {environmentId === 'all' && <Check size={12} />}
                            </span>
                            <span className="gb-usage-scope-item-label">{t('ssh.scope.all')}</span>
                          </span>
                          {(envShareTextById.has('local') || normalizedSshHosts.length > 0) && (
                            <span className="gb-usage-scope-item-meta tabular">100%</span>
                          )}
                        </button>
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={environmentId === 'local'}
                          className={`gb-usage-scope-item${environmentId === 'local' ? ' is-selected' : ''}`}
                          onClick={() => {
                            setEnvironmentId('local');
                            setScopeMenuOpen(false);
                          }}
                        >
                          <span className="gb-usage-scope-item-main">
                            <span className="gb-usage-scope-item-check">
                              {environmentId === 'local' && <Check size={12} />}
                            </span>
                            <span className="gb-usage-scope-item-label">{t('ssh.scope.local')}</span>
                          </span>
                          {envShareTextById.get('local') && (
                            <span className="gb-usage-scope-item-meta tabular">
                              {envShareTextById.get('local')}
                            </span>
                          )}
                        </button>
                        {onlineHosts.length > 0 && (
                          <>
                            <div className="gb-usage-scope-divider" />
                            <div className="gb-usage-scope-section">{t('ssh.picker.group.online')}</div>
                            {onlineHosts.map(renderHostButton)}
                          </>
                        )}
                        {offlineHosts.length > 0 && (
                          <>
                            <div className="gb-usage-scope-divider" />
                            <div className="gb-usage-scope-section">{t('ssh.picker.group.offline')}</div>
                            {offlineHosts.map(renderHostButton)}
                          </>
                        )}
                        {showAccountSection && <div className="gb-usage-scope-divider" />}
                      </>
                    )}

                    {showAccountSection && (
                      <>
                        {hasSsh && (
                          <div className="gb-usage-scope-section">{t('usage.scope.section.account')}</div>
                        )}
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={accountId === 'all'}
                          className={`gb-usage-scope-item${accountId === 'all' ? ' is-selected' : ''}`}
                          onClick={() => {
                            setAccountId('all');
                            setScopeMenuOpen(false);
                          }}
                        >
                          <span className="gb-usage-scope-item-main">
                            <span className="gb-usage-scope-item-check">
                              {accountId === 'all' && <Check size={12} />}
                            </span>
                            <span className="gb-usage-scope-item-label">{t('usage.account.all')}</span>
                          </span>
                        </button>
                        {mergedAccountOptions.map((acc) => (
                          <button
                            key={acc.id}
                            type="button"
                            role="menuitemradio"
                            aria-checked={accountId === acc.id}
                            className={`gb-usage-scope-item${accountId === acc.id ? ' is-selected' : ''}`}
                            onClick={() => {
                              setAccountId(acc.id);
                              setScopeMenuOpen(false);
                            }}
                          >
                            <span className="gb-usage-scope-item-main">
                              <span className="gb-usage-scope-item-check">
                                {accountId === acc.id && <Check size={12} />}
                              </span>
                              <span className="gb-usage-scope-item-label">{acc.label}</span>
                            </span>
                          </button>
                        ))}
                      </>
                    )}
                  </div>
                  );
                })()}
              </div>
            )}

            <div
              className="gb-segmented gb-usage-period-seg"
              role="tablist"
              aria-label={t('insights.ui.range_a11y')}
            >
              {RANGE_OPTIONS.map((opt) => {
                const active = range === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className={`gb-segmented-btn${active ? ' active' : ''}`}
                    onClick={() => setRange(opt.id)}
                  >
                    {t(opt.labelKey)}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="gb-usage-header-actions">
            {ANNUAL_REPORT_ENTRY_ENABLED && (
              <button
                type="button"
                data-testid="insights-annual-report-btn"
                className="gb-btn gb-btn-sm"
                style={
                  isSeasonal && !showYearEndCard && seasonalUnseen
                    ? {
                        borderColor: 'var(--blue-border)',
                        background: 'var(--blue-soft)',
                        color: 'var(--blue-text)',
                        fontWeight: 600,
                      }
                    : undefined
                }
                onClick={() => openAnnualReport()}
              >
                <Sparkles size={13} />
                <span>{annualBtnLabel}</span>
                {seasonalUnseen && !showYearEndCard && (
                  <span
                    aria-hidden="true"
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: '50%',
                      background: 'var(--blue)',
                      flexShrink: 0,
                    }}
                  />
                )}
              </button>
            )}

            <button
              type="button"
              className="gb-btn gb-btn-sm gb-icon-btn"
              disabled={loading || !reachable}
              title={t('common.refresh')}
              aria-label={t('insights.ui.refresh_a11y')}
              onClick={() => void fetchInsights(true)}
            >
              <RotateCw size={13} className={loading ? 'gb-spin' : ''} />
            </button>
          </div>
        </div>
      </div>
  );
}
