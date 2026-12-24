import {
  BarChart3,
  BookOpen,
  DollarSign,
  Languages,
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
  DictionarySyncStatus,
  LiveStatus,
  ProxyMode,
  UiConfig,
} from '../../lib/types';

export interface SettingsEnhancementsAndSyncProps {
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
  locale: ResolvedLocale;
  config: UiConfig;
  status: LiveStatus;
  reachable: boolean;
  relaunching: boolean;
  remoteSyncing: boolean;
  isNativeUpstream: boolean;
  isEnglishUI: boolean;
  translationOn: boolean;
  hudOn: boolean;
  hideDictionarySyncRow: boolean;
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
  dictSyncStatus: DictionarySyncStatus | null;
  dictSyncStatusSummary: { text: string; tone: 'muted' | 'warning' | 'active' };
  dictAutoSyncOn: boolean;
  dictSyncBusy: boolean;
  dictChecking: boolean;
  dictRestoring: boolean;
  handleRestoreBuiltinDictionary: () => Promise<void>;
  handleCheckDictionaryNow: () => Promise<void>;
  handleToggleDictionarySync: (enabled: boolean) => Promise<void>;
  normalizedSshHosts: NormalizedSshEnv[];
  onlineSshCount: number;
  toggleLocalization: (enabled: boolean) => Promise<void>;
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
  status,
  reachable,
  relaunching,
  remoteSyncing,
  isNativeUpstream,
  isEnglishUI,
  translationOn,
  hudOn,
  hideDictionarySyncRow,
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
  dictSyncStatus,
  dictSyncStatusSummary,
  dictAutoSyncOn,
  dictSyncBusy,
  dictChecking,
  dictRestoring,
  handleRestoreBuiltinDictionary,
  handleCheckDictionaryNow,
  handleToggleDictionarySync,
  normalizedSshHosts,
  onlineSshCount,
  toggleLocalization,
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
        <div className="gb-card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 13 }}>
          {/* Interface Localization Toggle */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div className="gb-icon-badge gb-icon-well gb-icon-well--blue">
              <Languages size={14} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>{t('settings.translation.title')}</div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                {isNativeUpstream
                  ? t('settings.translation.native_upstream', { locale: status.upstreamLocale || 'zh' })
                  : isEnglishUI
                  ? t('settings.translation.english_locale')
                  : t('settings.translation.subtitle')}
              </div>
            </div>
            <ToggleSwitch
              checked={translationOn}
              disabled={!reachable || isNativeUpstream || isEnglishUI || status.mode === 'unsupported'}
              onChange={(next) => void toggleLocalization(next)}
              ariaLabel={t('settings.translation.title')}
            />
          </div>

          <div className="gb-divider" />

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
        <div className="gb-card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 13 }}>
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

          {!hideDictionarySyncRow && (
            <>
              <div className="gb-divider" />

              {/* Auto-Sync Localization Dictionary */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <div className="gb-icon-badge gb-icon-well gb-icon-well--emerald">
                  <BookOpen size={14} />
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 600 }}>{t('settings.dictionary_sync.title')}</div>
                  <div
                    style={{
                      fontSize: 11,
                      color: isNativeUpstream
                        ? 'var(--text-secondary)'
                        : dictSyncStatusSummary.tone === 'warning'
                        ? 'var(--warning)'
                        : dictSyncStatusSummary.tone === 'active'
                        ? 'var(--blue)'
                        : 'var(--text-secondary)',
                      marginTop: 2,
                      lineHeight: 1.45,
                    }}
                  >
                    {isNativeUpstream ? t('settings.dictionary_sync.paused_native') : dictSyncStatusSummary.text}
                  </div>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                  {dictSyncStatus?.active && (
                    <button
                      type="button"
                      className="gb-btn gb-btn-sm"
                      aria-label={t('settings.dictionary_sync.restore_a11y')}
                      disabled={!reachable || isNativeUpstream || dictRestoring || dictChecking}
                      onClick={() => void handleRestoreBuiltinDictionary()}
                    >
                      <span>{t('settings.dictionary_sync.restore_builtin')}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="gb-btn gb-btn-sm"
                    aria-label={t('settings.dictionary_sync.check_a11y')}
                    disabled={!reachable || isNativeUpstream || dictChecking || dictRestoring}
                    onClick={() => void handleCheckDictionaryNow()}
                  >
                    <RotateCw size={12} className={dictChecking ? 'gb-spin' : undefined} />
                    <span>{t('settings.dictionary_sync.check_now')}</span>
                  </button>
                  <ToggleSwitch
                    checked={dictAutoSyncOn}
                    disabled={!reachable || isNativeUpstream || dictSyncBusy}
                    onChange={(next) => void handleToggleDictionarySync(next)}
                    ariaLabel={t('settings.dictionary_sync.title')}
                  />
                </div>
              </div>
            </>
          )}

          <div className="gb-divider" />

          {/* SSH Remote Environments & Sync - v1.2.0 */}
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
