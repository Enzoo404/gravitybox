import type { Dispatch, SetStateAction } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  Eye,
  EyeOff,
  RotateCw,
  Server,
} from 'lucide-react';
import { BrandIcons } from '../../components/ModelIcon';
import { QuotaMeterRow } from '../../components/QuotaBar';
import { TierBadge } from '../../components/TierBadge';
import {
  displayAccountIdentity,
  formatShortTime,
  normalizeTier,
} from '../../lib/format';
import type { ResolvedLocale } from '../../lib/i18n';
import { parseQuotaContract } from '../../lib/quota';
import {
  fuseAccountWithSshHosts,
  sshStateI18nKey,
  sshStatePillClass,
  type NormalizedSshEnv,
} from '../../lib/ssh';
import type { AccountRecord, UiConfig } from '../../lib/types';
import { resolveAccountsOfflineMode } from '../../pages/accounts/accounts-offline-helpers';
import { resolveQuotaUpdatedTs } from './tray-helpers';

export interface TrayAccountsTabProps {
  accounts: AccountRecord[];
  activeAccountId: string;
  recommendedId: string | null;
  expandedAccountIds: Set<string>;
  setExpandedAccountIds: Dispatch<SetStateAction<Set<string>>>;
  normalizedSshHosts: NormalizedSshEnv[];
  sshByLocalId: Map<string, NormalizedSshEnv[]>;
  unmanagedSshHosts: NormalizedSshEnv[];
  reachable: boolean;
  reconnecting?: boolean;
  onReconnect?: () => void;
  quotaRefreshing: boolean;
  refreshingAccountIds: Set<string>;
  switchingAccount: boolean;
  masked: boolean;
  privacyLabel: string;
  updateConfig: (patch: Partial<UiConfig>) => Promise<void>;
  refreshSingleAccountQuota: (id: string) => Promise<void>;
  interactiveSwitchAccount: (acc: AccountRecord) => Promise<void>;
  setQuotaEnvId: (id: string) => void;
  selectTab: (nextTab: 0 | 1 | 2) => void;
  locale: ResolvedLocale;
  isDark: boolean;
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
  maskText: (raw: string | undefined | null) => string;
}

export function TrayAccountsTab({
  accounts,
  activeAccountId,
  recommendedId,
  expandedAccountIds,
  setExpandedAccountIds,
  normalizedSshHosts,
  sshByLocalId,
  unmanagedSshHosts,
  reachable,
  reconnecting,
  onReconnect,
  quotaRefreshing,
  refreshingAccountIds,
  switchingAccount,
  masked,
  privacyLabel,
  updateConfig,
  refreshSingleAccountQuota,
  interactiveSwitchAccount,
  setQuotaEnvId,
  selectTab,
  locale,
  isDark,
  t,
  maskText,
}: TrayAccountsTabProps) {
  const offlineMode = resolveAccountsOfflineMode({ reachable, accountCount: accounts.length });
  return (
          <div className="gb-fade-in" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 2px', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                <span style={{ fontSize: 12.5, fontWeight: 600 }}>{t('menu_panel.accounts.section_title')}</span>
                {normalizedSshHosts.length > 0 && (
                  <span style={{ fontSize: 10.5, color: 'var(--text-secondary)' }}>
                    {t('menu_panel.accounts.local_only_note')}
                  </span>
                )}
                <button
                  type="button"
                  className="gb-btn gb-privacy-eye-btn gb-icon-btn"
                  style={{
                    width: 22,
                    height: 22,
                  }}
                  aria-label={privacyLabel}
                  aria-pressed={masked}
                  title={privacyLabel}
                  onClick={() => void updateConfig({ privacyMaskAccounts: !masked })}
                >
                  <span key={masked ? 'off' : 'on'} className="gb-privacy-eye-glyph">
                    {masked ? <EyeOff size={12.5} /> : <Eye size={12.5} />}
                  </span>
                </button>
              </div>
              <span className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)', flexShrink: 0 }}>
                {t('menu_panel.accounts.count', { count: accounts.length })}
              </span>
            </div>

            {offlineMode === 'offline_cached' && (
              <div
                data-testid="win-tray-accounts-offline-banner"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  padding: '7px 10px',
                  borderRadius: 9,
                  fontSize: 11,
                  fontWeight: 500,
                  color: 'var(--warning)',
                  background: 'color-mix(in srgb, var(--warning) 10%, transparent)',
                  border: '1px solid color-mix(in srgb, var(--warning) 28%, transparent)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  <AlertTriangle size={12} style={{ flexShrink: 0 }} />
                  <span style={{ lineHeight: 1.35 }}>{t('menu_panel.usage.service_offline')}</span>
                </div>
                {onReconnect && (
                  <button
                    type="button"
                    className="gb-btn gb-btn-sm"
                    data-testid="win-tray-accounts-reconnect-btn"
                    style={{ flexShrink: 0 }}
                    disabled={Boolean(reconnecting)}
                    onClick={onReconnect}
                  >
                    {t('common.reconnect')}
                  </button>
                )}
              </div>
            )}

            {accounts.length === 0 ? (
              offlineMode === 'offline_empty' ? (
                <div
                  className="gb-tray-card"
                  data-testid="win-tray-accounts-offline-empty"
                  style={{
                    padding: 18,
                    textAlign: 'center',
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    gap: 8,
                  }}
                >
                  <AlertTriangle size={18} style={{ color: 'var(--warning)' }} />
                  <div style={{ fontSize: 13.5, fontWeight: 600 }}>{t('menu_panel.usage.service_offline')}</div>
                  {onReconnect && (
                    <button
                      type="button"
                      className="gb-btn gb-btn-primary gb-btn-sm"
                      data-testid="win-tray-accounts-reconnect-btn"
                      disabled={Boolean(reconnecting)}
                      onClick={onReconnect}
                    >
                      {t('common.reconnect')}
                    </button>
                  )}
                </div>
              ) : (
                <div className="gb-tray-card" style={{ padding: 18, textAlign: 'center', fontSize: 12, color: 'var(--text-secondary)' }}>
                  {t('menu_panel.accounts.empty')}
                </div>
              )
            ) : (
              accounts.map((acc) => {
                const { fused: effectiveAcc, quotaFromHost } = fuseAccountWithSshHosts(
                  acc,
                  sshByLocalId.get(acc.id),
                  locale,
                );
                const isActive = acc.id === activeAccountId;
                const isRecommended = acc.id === recommendedId && !isActive;
                const needsAuth = effectiveAcc.credentialReadiness?.state === 'needs_authorization';
                const expanded = expandedAccountIds.has(acc.id);
                const contract = parseQuotaContract(effectiveAcc as Record<string, unknown>, locale, { compact: true });
                const tier = normalizeTier(effectiveAcc.subscription_tier, locale);
                const updatedTs = resolveQuotaUpdatedTs(effectiveAcc as Record<string, unknown>);
                const accHasKnownQuota = contract.displayGroups.some((group) =>
                  group.windows.some((win) => win.percentage !== null),
                );
                const identity = displayAccountIdentity(effectiveAcc.name, effectiveAcc.email, locale, masked);
                const singleRefreshing = quotaRefreshing || refreshingAccountIds.has(acc.id);

                return (
                  <div
                    key={acc.id}
                    className="gb-tray-card"
                    style={{
                      padding: '10px 11px',
                      border: isActive ? '1.25px solid var(--blue-border)' : undefined,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                    }}
                  >
                    <button
                      type="button"
                      className="gb-focusable"
                      aria-expanded={expanded}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        cursor: 'pointer',
                        width: '100%',
                        padding: 0,
                        border: 'none',
                        background: 'transparent',
                        color: 'inherit',
                        font: 'inherit',
                        textAlign: 'left',
                      }}
                      onClick={() =>
                        setExpandedAccountIds((prev) => {
                          const next = new Set(prev);
                          if (next.has(acc.id)) next.delete(acc.id);
                          else next.add(acc.id);
                          return next;
                        })
                      }
                    >
                      {isActive ? (
                        <CheckCircle2 size={16} style={{ color: 'var(--blue)', flexShrink: 0 }} />
                      ) : (
                        <Circle size={16} style={{ color: 'var(--text-tertiary)', flexShrink: 0 }} />
                      )}
                      <span style={{ display: 'block', flex: 1, minWidth: 0 }}>
                        <span style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                          <span style={{ fontSize: 13.5, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {identity.name}
                          </span>
                          <TierBadge tier={tier} />
                          {isRecommended && (
                            <span className="gb-pill gb-pill-success" style={{ height: 18, fontSize: 9.5 }}>
                              {t('menu_panel.account_card.recommended')}
                            </span>
                          )}
                          {(needsAuth || effectiveAcc.quota_refresh_error) && !expanded && (
                            <span className="gb-pill gb-pill-warning" style={{ height: 18, fontSize: 9.5 }}>
                              !
                            </span>
                          )}
                        </span>
                        <span style={{ display: 'block', fontSize: 11, color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {identity.email}
                        </span>
                      </span>
                      {expanded ? (
                        <ChevronUp size={14} style={{ color: 'var(--text-secondary)' }} />
                      ) : (
                        <ChevronDown size={14} style={{ color: 'var(--text-secondary)' }} />
                      )}
                    </button>

                    {expanded && (
                      <>
                        <div className="gb-divider" />
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
                          {contract.displayGroups.map((group, grpIdx) => (
                            <div key={group.key} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                              {grpIdx > 0 && <div className="gb-divider" />}
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                <BrandIcons brands={group.brands} fallbackName={group.displayName} size={13} isDark={isDark} />
                                <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary)' }}>
                                  {group.displayName}
                                </span>
                              </div>
                              {group.windows.map((win) => (
                                <QuotaMeterRow
                                  key={`${group.key}-${win.id}`}
                                  title={win.label}
                                  showBrands={false}
                                  window={win}
                                  isDark={isDark}
                                  compact
                                />
                              ))}
                            </div>
                          ))}
                        </div>
                        {needsAuth && (
                          <div style={{ fontSize: 11, color: 'var(--warning)' }}>
                            {t('menu_panel.quota.reauth_needed')}
                          </div>
                        )}
                        {effectiveAcc.quota_refresh_error && (
                          <div style={{ fontSize: 11, color: 'var(--warning)' }}>
                            {maskText(effectiveAcc.quota_refresh_error)}
                          </div>
                        )}
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingTop: 2 }}>
                          <span className="tabular" style={{ fontSize: 10.5, color: 'var(--text-secondary)' }}>
                            {[
                              updatedTs > 0
                                ? t('common.updated_at', { time: formatShortTime(updatedTs) })
                                : accHasKnownQuota
                                ? t('menu_panel.quota.unknown_time')
                                : '',
                              quotaFromHost ? t('accounts.ssh.quota_from_remote', { host: quotaFromHost }) : '',
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                          {isActive ? (
                            <button
                              type="button"
                              className="gb-btn gb-btn-sm"
                              disabled={!reachable || singleRefreshing}
                              onClick={() => void refreshSingleAccountQuota(acc.id)}
                            >
                              {singleRefreshing && <RotateCw size={10.5} className="gb-spin" />}
                              <span>{t('common.refresh_quota')}</span>
                            </button>
                          ) : !acc.disabled && !acc.validation_blocked ? (
                            <button
                              type="button"
                              className="gb-btn gb-btn-primary gb-btn-sm"
                              disabled={!reachable || switchingAccount}
                              onClick={() => {
                                void interactiveSwitchAccount(acc);
                              }}
                            >
                              {t('menu_panel.account_card.switch_btn')}
                            </button>
                          ) : null}
                        </div>
                      </>
                    )}
                  </div>
                );
              })
            )}

            {/* Unmanaged SSH remote hosts entry (VC-P1-27) */}
            {unmanagedSshHosts.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 2px' }}>
                  <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary)' }}>
                    {t('accounts.ssh.remote_section_header')}
                  </span>
                  <span className="gb-pill gb-pill-neutral" style={{ height: 17, fontSize: 9.5 }}>
                    {t('accounts.ssh.remote_section_readonly_note')}
                  </span>
                </div>
                {unmanagedSshHosts.map((host) => {
                  const hostId = displayAccountIdentity(host.name, host.email, locale, masked);
                  return (
                    <button
                      key={host.id || host.hostLabel}
                      type="button"
                      className="gb-tray-card gb-focusable"
                      style={{
                        width: '100%',
                        textAlign: 'left',
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                        padding: '8px 10px',
                        color: 'inherit',
                        fontFamily: 'inherit',
                      }}
                      title={host.hostLabel}
                      onClick={() => {
                        setQuotaEnvId(host.id);
                        selectTab(1);
                      }}
                    >
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <Server size={12} style={{ color: 'var(--text-secondary)', flexShrink: 0 }} />
                          <span style={{ fontSize: 12, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {host.hostLabel}
                          </span>
                          <span className={`gb-pill ${sshStatePillClass(host.state)}`} style={{ height: 17, fontSize: 9.5 }}>
                            {t(sshStateI18nKey(host.state))}
                          </span>
                        </div>
                        {host.email && (
                          <div style={{ fontSize: 10.5, color: 'var(--text-secondary)', marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {hostId.email}
                          </div>
                        )}
                      </div>
                      <ArrowUpRight size={13} style={{ color: 'var(--text-secondary)', flexShrink: 0 }} />
                    </button>
                  );
                })}
              </div>
            )}
          </div>
  );
}
