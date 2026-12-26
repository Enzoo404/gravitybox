import {
  BarChart3,
  DollarSign,
  Network,
  RotateCw,
  Server,
} from 'lucide-react';
import { ToggleSwitch } from '../../components/ToggleSwitch';
import { displayAccountIdentity, formatShortDateTime } from '../../lib/format';
import type { ResolvedLocale } from '../../lib/i18n';
import {
  sshStateI18nKey,
  sshStatePillClass,
  type NormalizedSshEnv,
} from '../../lib/ssh';
import type {
  ProxyMode,
  UiConfig,
} from '../../lib/types';

export interface SettingsEnhancementsAndSyncProps {
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
  locale: ResolvedLocale;
  config: UiConfig;
  reachable: boolean;
  relaunching: boolean;
  remoteSyncing: boolean;
  hudOn: boolean;
  proxyStatus: { text: string; tone: 'muted' | 'warning' | 'active'; showRelaunch: boolean };
  proxyBusy: boolean;
  proxyModeDraft: ProxyMode;
  proxyManualInput: string;
  proxyError: string;
  setProxyDirtyRelaunch: (v: boolean) => void;
  setProxyManualDirtySynced: (v: boolean) => void;
  setProxyManualInput: (v: string) => void;
  setProxyError: (v: string) => void;
  handleProxyModeChange: (nextMode: ProxyMode) => Promise<void>;
  handleApplyManualProxy: () => Promise<void>;
  refreshOptions: Array<{ value: number; key: string }>;
  pricingChecking: boolean;
  pricingBusy: boolean;
  handleCheckPricingNow: () => Promise<void>;
  handleTogglePricingSync: (enabled: boolean) => Promise<void>;
  normalizedSshHosts: NormalizedSshEnv[];
  onlineSshCount: number;
  toggleHud: (enabled: boolean) => Promise<void>;
  triggerSafeRelaunch: () => Promise<boolean | void>;
  updateConfig: (patch: Partial<UiConfig>) => Promise<void>;
  refreshAll: (force?: boolean) => Promise<boolean | void>;
  refreshRemoteEnvironments: (envId?: string) => Promise<void>;
}

export function SettingsEnhancementsAndSync({
  t,
  locale,
  config,
  reachable,
  relaunching,
  remoteSyncing,
  hudOn,
  proxyStatus,
  proxyBusy,
  proxyModeDraft,
  proxyManualInput,
  proxyError,
  setProxyDirtyRelaunch,
  setProxyManualDirtySynced,
  setProxyManualInput,
  setProxyError,
  handleProxyModeChange,
  handleApplyManualProxy,
  refreshOptions,
  pricingChecking,
  pricingBusy,
  handleCheckPricingNow,
  handleTogglePricingSync,
  normalizedSshHosts,
  onlineSshCount,
  toggleHud,
  triggerSafeRelaunch,
  updateConfig,
  refreshAll,
  refreshRemoteEnvironments,
}: SettingsEnhancementsAndSyncProps) {
  return (
    <>
      {/* Section 2: Antigravity Enhancements */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary)', paddingLeft: 2 }}>
          {t('settings.section.enhance')}
        </div>
        <div className="gb-card" style={{ padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 11 }}>
          {/* Session HUD */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div className="gb-icon-badge gb-icon-well gb-icon-well--indigo">
              <BarChart3 size={14} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>{t('settings.hud.title')}</div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                {t('settings.hud.subtitle')}
              </div>
            </div>
            <ToggleSwitch
              checked={hudOn}
              disabled={!reachable}
              onChange={(next) => void toggleHud(next)}
              ariaLabel={t('settings.hud.title')}
            />
          </div>

          <div className="gb-divider" />

          {/* Proxy Forwarding (No TUN) - v1.2.0 */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <div className="gb-icon-badge gb-icon-well gb-icon-well--blue">
                <Network size={14} />
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13, fontWeight: 600 }}>{t('settings.proxy.title')}</div>
                <div
                  style={{
                    fontSize: 11,
                    color:
                      proxyStatus.tone === 'warning'
                        ? 'var(--warning)'
                        : proxyStatus.tone === 'active'
                        ? 'var(--blue)'
                        : 'var(--text-secondary)',
                    marginTop: 2,
                    lineHeight: 1.45,
                  }}
                >
                  {proxyStatus.text}
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                {proxyStatus.showRelaunch && (
                  <button
                    type="button"
                    className="gb-btn gb-btn-primary gb-btn-sm"
                    disabled={relaunching || proxyBusy}
                    onClick={() => {
                      void triggerSafeRelaunch().then((relaunched) => {
                        if (relaunched !== false) setProxyDirtyRelaunch(false);
                      });
                    }}
                  >
                    <RotateCw size={11.5} className={relaunching ? 'gb-spin' : undefined} />
                    <span>{t('settings.proxy.relaunch_btn')}</span>
                  </button>
                )}
                <select
                  className="gb-select"
                  style={{ minWidth: 128 }}
                  aria-label={t('settings.proxy.title')}
                  disabled={!reachable || proxyBusy}
                  value={proxyModeDraft}
                  onChange={(e) => void handleProxyModeChange(e.target.value as ProxyMode)}
                >
                  <option value="off">{t('settings.proxy.mode.off')}</option>
                  <option value="system">{t('settings.proxy.mode.system')}</option>
                  <option value="manual">{t('settings.proxy.mode.manual')}</option>
                </select>
              </div>
            </div>

            {proxyModeDraft === 'manual' && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 40 }}>
                <input
                  type="text"
                  className="gb-input"
                  style={{ flex: 1 }}
                  aria-label={t('settings.proxy.manual_url_a11y')}
                  placeholder="http://127.0.0.1:7890"
                  disabled={!reachable || proxyBusy}
                  value={proxyManualInput}
                  onChange={(e) => {
                    setProxyManualDirtySynced(true);
                    setProxyManualInput(e.target.value);
                    if (proxyError) setProxyError('');
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleApplyManualProxy();
                  }}
                />
                <button
                  type="button"
                  className="gb-btn gb-btn-sm"
                  disabled={!reachable || proxyBusy || !proxyManualInput.trim()}
                  onClick={() => void handleApplyManualProxy()}
                >
                  {t('settings.proxy.apply_btn')}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Section 3: Refresh & Sync */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary)', paddingLeft: 2 }}>
          {t('settings.section.refresh_sync')}
        </div>
        <div className="gb-card" style={{ padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 11 }}>
          {/* Quota Refresh Interval */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div className="gb-icon-badge gb-icon-well gb-icon-well--blue">
              <RotateCw size={14} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>{t('settings.refresh.title')}</div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                {t('settings.refresh.subtitle')}
              </div>
            </div>
            <select
              className="gb-select"
              style={{ minWidth: 128 }}
              aria-label={t('settings.refresh.title')}
              value={[0, 5, 10, 15, 30, 60].includes(config.quotaRefreshMinutes) ? config.quotaRefreshMinutes : 0}
              onChange={(e) => {
                const parsed = Number(e.target.value);
                const next = [0, 5, 10, 15, 30, 60].includes(parsed) ? parsed : 0;
                void updateConfig({ quotaRefreshMinutes: next }).then(() => {
                  void refreshAll(false);
                });
              }}
            >
              {refreshOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {t(opt.key)}
                </option>
              ))}
            </select>
          </div>

          <div className="gb-divider" />

          {/* Auto-Sync Pricing Feed */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div className="gb-icon-badge gb-icon-well gb-icon-well--teal">
              <DollarSign size={14} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>{t('settings.pricing_sync.title')}</div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                {t('settings.pricing_sync.subtitle')}
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                disabled={!reachable || pricingChecking}
                onClick={() => void handleCheckPricingNow()}
              >
                <RotateCw size={12} className={pricingChecking ? 'gb-spin' : undefined} />
                <span>{t('settings.pricing_sync.check_now')}</span>
              </button>
              <ToggleSwitch
                checked={config.autoPricingSyncEnabled}
                disabled={!reachable || pricingBusy}
                onChange={(next) => void handleTogglePricingSync(next)}
                ariaLabel={t('settings.pricing_sync.title')}
              />
            </div>
          </div>
        </div>

        {/* SSH Remote Environments & Sync - v1.2.0 */}
        <div
          className="gb-card"
          style={{ padding: '14px 16px', marginTop: 10, display: 'flex', flexDirection: 'column', gap: 9 }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <div
                className={`gb-icon-badge gb-icon-well ${onlineSshCount > 0 ? 'gb-icon-well--emerald' : 'gb-icon-well--slate'}`}
              >
                <Server size={14} />
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 13, fontWeight: 600 }}>
                    {t('settings.ssh.title')}
                  </span>
                  <span className={`gb-pill ${onlineSshCount > 0 ? 'gb-pill-success' : 'gb-pill-neutral'}`}>
                    {onlineSshCount > 0
                      ? t('ssh.context.all_online_badge', { count: onlineSshCount })
                      : t('ssh.context.local_scope_badge')}
                  </span>
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2, lineHeight: 1.45 }}>
                  {normalizedSshHosts.length > 0
                    ? t('ssh.context.accounts_local_only_note')
                    : t('settings.ssh.subtitle')}
                </div>
              </div>
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                disabled={!reachable || remoteSyncing}
                onClick={() => void refreshRemoteEnvironments()}
              >
                <RotateCw size={12} className={remoteSyncing ? 'gb-spin' : undefined} />
                <span>{t('settings.ssh.sync_now')}</span>
              </button>
            </div>

            {normalizedSshHosts.length > 0 && (
              <div style={{ paddingLeft: 40, display: 'flex', flexDirection: 'column', gap: 6 }}>
                {normalizedSshHosts.map((host) => (
                  <div
                    key={host.id || host.hostLabel}
                    className="gb-subcard"
                    style={{
                      padding: '8px 11px',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                    }}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span style={{ fontSize: 12, fontWeight: 600 }}>{host.hostLabel}</span>
                        <span className={`gb-pill ${sshStatePillClass(host.state)}`}>
                          {t(sshStateI18nKey(host.state))}
                        </span>
                        {host.windowCount > 0 && (
                          <span style={{ fontSize: 10.5, color: 'var(--text-secondary)' }}>
                            {t('accounts.ssh.remote_window_count', { count: host.windowCount })}
                          </span>
                        )}
                      </div>
                      <div
                        className="tabular"
                        style={{
                          fontSize: 10.5,
                          color: 'var(--text-secondary)',
                          marginTop: 2,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {[
                          host.email
                            ? displayAccountIdentity(
                                host.name,
                                host.email,
                                locale,
                                Boolean(config.privacyMaskAccounts),
                              ).email
                            : t('ssh.context.remote_readonly_badge'),
                          host.lastUsageSyncedAt > 0
                            ? t('common.updated_at', { time: formatShortDateTime(host.lastUsageSyncedAt) })
                            : host.quotaLastUpdated > 0
                            ? t('common.updated_at', { time: formatShortDateTime(host.quotaLastUpdated) })
                            : '',
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="gb-btn gb-btn-ghost gb-btn-sm"
                      disabled={!reachable || remoteSyncing}
                      title={t('common.refresh')}
                      aria-label={`${t('common.refresh')} ${host.hostLabel}`}
                      onClick={() => void refreshRemoteEnvironments(host.id)}
                    >
                      <RotateCw size={11} className={remoteSyncing ? 'gb-spin' : undefined} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
