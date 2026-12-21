import type { Dispatch, RefObject, SetStateAction } from 'react';
import { RotateCw, Sparkles } from 'lucide-react';
import { ScopeDropdownMenu } from '../../components/ScopeDropdownMenu';
import { sshStateI18nKey, type NormalizedSshEnv } from '../../lib/ssh';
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
              <ScopeDropdownMenu
                menuRef={scopeMenuRef}
                triggerLabel={scopeSummary.label}
                triggerActive={scopeSummary.active}
                triggerLabelMaxWidth={118}
                ariaLabel={t('insights.ui.filter_scope_a11y')}
                open={scopeMenuOpen}
                setOpen={setScopeMenuOpen}
                hasSsh={hasSsh}
                showAccountSection={showAccountSection}
                normalizedSshHosts={normalizedSshHosts}
                environmentId={environmentId}
                onSelectEnvironment={setEnvironmentId}
                envShareTextById={envShareTextById}
                accountId={accountId}
                onSelectAccount={setAccountId}
                accountOptions={mergedAccountOptions}
                groupSshHosts
                formatHostLabel={(host) =>
                  host.state === 'online'
                    ? host.hostLabel
                    : `${host.hostLabel} · ${t(sshStateI18nKey(host.state))}`
                }
                testIds={{
                  trigger: 'insights-scope-trigger',
                  menu: 'insights-scope-menu',
                }}
                t={t}
              />
            )}

            <div
              className="gb-segmented gb-usage-period-seg"
              role="tablist"
              aria-label={t('insights.ui.range_a11y')}
              onKeyDown={(e) => {
                if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return;
                e.preventDefault();
                const curIdx = Math.max(0, RANGE_OPTIONS.findIndex((o) => o.id === range));
                const nextIdx =
                  e.key === 'Home'
                    ? 0
                    : e.key === 'End'
                    ? RANGE_OPTIONS.length - 1
                    : e.key === 'ArrowRight'
                    ? (curIdx + 1) % RANGE_OPTIONS.length
                    : (curIdx + RANGE_OPTIONS.length - 1) % RANGE_OPTIONS.length;
                const nextOpt = RANGE_OPTIONS[nextIdx];
                if (nextOpt) {
                  setRange(nextOpt.id);
                  const tabs = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
                  tabs[nextIdx]?.focus();
                }
              }}
            >
              {RANGE_OPTIONS.map((opt) => {
                const active = range === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    tabIndex={active ? 0 : -1}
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
