import { AlertTriangle, Eye, EyeOff, Server } from 'lucide-react';
import { BrandIcons } from '../../components/ModelIcon';
import { QuotaMeterRow } from '../../components/QuotaBar';
import { TierBadge } from '../../components/TierBadge';
import {
  displayAccountIdentity,
  formatShortTime,
  normalizeTier,
} from '../../lib/format';
import type { ResolvedLocale } from '../../lib/i18n';
import type { QuotaContractView } from '../../lib/quota';
import {
  sshStateI18nKey,
  sshStatePillClass,
  type NormalizedSshEnv,
} from '../../lib/ssh';
import { showMainWindow } from '../../lib/tauri';
import type { AccountRecord, DashboardSummaryReply, UiConfig } from '../../lib/types';
import { collectTrayQuotaAlerts, resolveTrayQuotaOfflineMode } from './tray-helpers';

export interface TrayQuotaTabProps {
  normalizedSshHosts: NormalizedSshEnv[];
  quotaEnvId: string;
  setQuotaEnvId: (id: string) => void;
  selectedQuotaSshHost: NormalizedSshEnv | null;
  activeAccount: AccountRecord | null;
  effectiveActiveAccount: AccountRecord | null;
  dashboard: DashboardSummaryReply | null;
  quotaContract: QuotaContractView;
  quotaUpdatedTs: number;
  hasKnownQuota: boolean;
  activeQuotaFromHost: string | null;
  reachable: boolean;
  reconnecting?: boolean;
  onReconnect?: () => void;
  masked: boolean;
  privacyLabel: string;
  updateConfig: (patch: Partial<UiConfig>) => Promise<void>;
  locale: ResolvedLocale;
  isDark: boolean;
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
  maskText: (raw: string | undefined | null) => string;
}

export function TrayQuotaTab({
  normalizedSshHosts,
  quotaEnvId,
  setQuotaEnvId,
  selectedQuotaSshHost,
  activeAccount,
  effectiveActiveAccount,
  dashboard,
  quotaContract,
  quotaUpdatedTs,
  hasKnownQuota,
  activeQuotaFromHost,
  reachable,
  reconnecting,
  onReconnect,
  masked,
  privacyLabel,
  updateConfig,
  locale,
  isDark,
  t,
  maskText,
}: TrayQuotaTabProps) {
  const hasAccountView = Boolean(selectedQuotaSshHost || activeAccount || dashboard?.accounts?.activeEmail);
  const offlineMode = resolveTrayQuotaOfflineMode({ reachable, hasAccountView });
  return (
          <div className="gb-fade-in" style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
            {normalizedSshHosts.length > 0 && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
                <Server size={11} style={{ color: 'var(--text-secondary)', flexShrink: 0 }} />
                <div
                  className="gb-tray-env-chips"
                  role="group"
                  aria-label={t('menu_panel.ssh.scope_picker_a11y')}
                  style={{ minWidth: 0, overflow: 'hidden' }}
                >
                  <button
                    type="button"
                    aria-pressed={quotaEnvId === 'local'}
                    className={`gb-tray-env-chip gb-focusable ${quotaEnvId === 'local' ? 'active' : ''}`}
                    onClick={() => setQuotaEnvId('local')}
                  >
                    {t('menu_panel.ssh.scope_local')}
                  </button>
                  {normalizedSshHosts.slice(0, 2).map((host) => (
                    <button
                      key={host.id}
                      type="button"
                      aria-pressed={quotaEnvId === host.id}
                      title={host.hostLabel}
                      className={`gb-tray-env-chip gb-focusable ${quotaEnvId === host.id ? 'active' : ''}`}
                      style={{ maxWidth: 100, minWidth: 0 }}
                      onClick={() => setQuotaEnvId(host.id)}
                    >
                      <span className="gb-ellipsis-text">{host.hostLabel}</span>
                    </button>
                  ))}
                </div>
                {normalizedSshHosts.length > 2 && (
                  <select
                    className="gb-select"
                    style={{ height: 21, fontSize: 10.5, padding: '0 5px', maxWidth: 86 }}
                    aria-label={t('usage.env.more_hosts_a11y', { count: normalizedSshHosts.length - 2 })}
                    value={normalizedSshHosts.slice(2).some((h) => h.id === quotaEnvId) ? quotaEnvId : ''}
                    onChange={(e) => {
                      if (e.target.value) setQuotaEnvId(e.target.value);
                    }}
                  >
                    <option value="">+{normalizedSshHosts.length - 2}</option>
                    {normalizedSshHosts.slice(2).map((h) => (
                      <option key={h.id} value={h.id}>
                        {h.hostLabel}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            )}

            {offlineMode === 'offline_cached' && (
              <div
                data-testid="win-tray-quota-offline-banner"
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
                    data-testid="win-tray-quota-reconnect-btn"
                    style={{ flexShrink: 0 }}
                    disabled={Boolean(reconnecting)}
                    onClick={onReconnect}
                  >
                    {t('common.reconnect')}
                  </button>
                )}
              </div>
            )}

            {hasAccountView ? (
              <>
                {(() => {
                  const activeIdentity = selectedQuotaSshHost
                    ? displayAccountIdentity(
                        selectedQuotaSshHost.name,
                        selectedQuotaSshHost.email,
                        locale,
                        masked,
                      )
                    : displayAccountIdentity(
                        activeAccount?.name ?? dashboard?.accounts?.activeName,
                        activeAccount?.email ?? dashboard?.accounts?.activeEmail,
                        locale,
                        masked,
                      );
                  const displayTitle = selectedQuotaSshHost
                    ? selectedQuotaSshHost.email || selectedQuotaSshHost.name
                      ? activeIdentity.name
                      : selectedQuotaSshHost.hostLabel
                    : activeIdentity.name;
                  const displaySub = selectedQuotaSshHost
                    ? activeIdentity.email || t('ssh.context.remote_readonly_badge')
                    : activeIdentity.email;
                  const displayTier = normalizeTier(
                    selectedQuotaSshHost
                      ? selectedQuotaSshHost.tier
                      : (effectiveActiveAccount?.subscription_tier ?? dashboard?.accounts?.activeTier),
                    locale,
                  );
                  const quotaAlerts = collectTrayQuotaAlerts({
                    selectedQuotaSshHost,
                    effectiveActiveAccount: effectiveActiveAccount as Record<string, unknown> | null,
                    dashboard,
                    quotaContract,
                    locale,
                    t,
                    maskText,
                  });
                  return (
                    <div className="gb-tray-card" style={{ padding: '11px 12px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flexWrap: 'wrap' }}>
                        <span
                          key={`tray-name-${masked ? 'm' : 'p'}`}
                          className="gb-privacy-text-fade"
                          style={{
                            fontSize: 15,
                            fontWeight: 700,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {displayTitle}
                        </span>
                        <TierBadge tier={displayTier} />
                        {selectedQuotaSshHost && (
                          <span
                            className={`gb-pill gb-pill-truncate ${sshStatePillClass(selectedQuotaSshHost.state)}`}
                            style={{ maxWidth: 120 }}
                            title={selectedQuotaSshHost.hostLabel}
                          >
                            <span className="gb-ellipsis-text">{t(sshStateI18nKey(selectedQuotaSshHost.state))}</span>
                          </span>
                        )}
                        <button
                          type="button"
                          className="gb-btn gb-privacy-eye-btn gb-icon-btn"
                          style={{
                            width: 22,
                            height: 22,
                            flexShrink: 0,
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
                      <div
                        key={`tray-email-${masked ? 'm' : 'p'}`}
                        className="gb-privacy-text-fade"
                        style={{
                          fontSize: 11.5,
                          color: 'var(--text-secondary)',
                          marginTop: 2,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {displaySub}
                      </div>
                      {quotaAlerts.length > 0 && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 3, marginTop: 4 }}>
                          {quotaAlerts.map((alert) => (
                            <div key={alert.key} style={{ fontSize: 11, color: 'var(--warning)' }}>
                              {alert.text}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })()}

                <div className="gb-tray-card" style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 11 }}>
                  {quotaContract.displayGroups.length === 0 ? (
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                      {t('menu_panel.quota.no_record')}
                    </div>
                  ) : (
                    quotaContract.displayGroups.map((group, idx) => (
                      <div key={group.key} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        {idx > 0 && <div className="gb-divider" />}
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <BrandIcons brands={group.brands} fallbackName={group.displayName} size={14} isDark={isDark} />
                          <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>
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
                    ))
                  )}
                </div>

                {(quotaUpdatedTs > 0 || hasKnownQuota || activeQuotaFromHost) && (
                  <div className="tabular" style={{ fontSize: 10.5, color: 'var(--text-secondary)', textAlign: 'right' }}>
                    {[
                      quotaUpdatedTs > 0
                        ? t('common.updated_at', { time: formatShortTime(quotaUpdatedTs) })
                        : hasKnownQuota
                        ? t('menu_panel.quota.unknown_time')
                        : '',
                      activeQuotaFromHost ? t('accounts.ssh.quota_from_remote', { host: activeQuotaFromHost }) : '',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </div>
                )}
              </>
            ) : offlineMode === 'offline_empty' ? (
              <div
                className="gb-tray-card"
                data-testid="win-tray-quota-offline-empty"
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
                <div style={{ fontSize: 14, fontWeight: 600 }}>{t('menu_panel.usage.service_offline')}</div>
                {onReconnect && (
                  <button
                    type="button"
                    className="gb-btn gb-btn-primary gb-btn-sm"
                    data-testid="win-tray-quota-reconnect-btn"
                    disabled={Boolean(reconnecting)}
                    onClick={onReconnect}
                  >
                    {t('common.reconnect')}
                  </button>
                )}
              </div>
            ) : (
              <div className="gb-tray-card" style={{ padding: 18, textAlign: 'center', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}>
                <div style={{ fontSize: 14, fontWeight: 600 }}>{t('menu_panel.quota.no_saved')}</div>
                <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                  {t('menu_panel.quota.empty_hint')}
                </div>
                <button
                  type="button"
                  className="gb-btn gb-btn-primary gb-btn-sm"
                  onClick={() => void showMainWindow('accounts')}
                >
                  {t('menu_panel.quota.go_add_account')}
                </button>
              </div>
            )}
          </div>
  );
}
