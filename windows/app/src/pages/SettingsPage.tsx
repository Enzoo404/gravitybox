import {
  hasRedactedProxyPlaceholder,
  resolveProxyStatusView,
  stripProxyCredentials,
  validateManualProxyInput,
} from './settings/proxy-helpers';
import { SettingsEnhancementsAndSync } from './settings/SettingsEnhancementsAndSync';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Globe,
  HardDrive,
  Power,
  Rocket,
  SunMoon,
} from 'lucide-react';
import { ToggleSwitch } from '../components/ToggleSwitch';
import { useAppActions, useAppShell, useLiveStatus } from '../context/AppContext';
import { formatBytes, } from '../lib/format';
import {
  isReachableSshState,
  normalizeAndSortSshHosts,
  redactProxyUrl,
} from '../lib/ssh';
import { backendRequest, getAutostart, setAutostart } from '../lib/tauri';
import type {
  LanguageSetting,
  PricingPayload,
  ProxyMode,
  ThemeMode,
} from '../lib/types';
import { MaintenanceModal } from '../sheets/MaintenanceModal';
import { PricingSyncModal } from '../sheets/PricingSyncModal';

const REFRESH_OPTIONS = [
  { value: 0, key: 'settings.refresh.manual' },
  { value: 5, key: 'settings.refresh.5m' },
  { value: 10, key: 'settings.refresh.10m' },
  { value: 15, key: 'settings.refresh.15m' },
  { value: 30, key: 'settings.refresh.30m' },
  { value: 60, key: 'settings.refresh.60m' },
];

export function SettingsPage() {
  const {
    t,
    locale,
    config,
    languageSetting,
    themeMode,
    appInfo,
    maskText,
  } = useAppShell();
  const {
    reachable,
    status,
    maintenanceScan,
    proxyInfo,
    sshEnvironments,
    remoteSyncing,
    relaunching,
  } = useLiveStatus();
  const {
    updateConfig,
    setLanguage,
    setThemeMode,
    toggleHud,
    fetchMaintenanceScan,
    fetchProxy,
    applyProxy,
    refreshRemoteEnvironments,
    refreshAll,
    triggerSafeRelaunch,
    showToast,
  } = useAppActions();

  const [autostartOn, setAutostartOn] = useState(false);
  const [autostartBusy, setAutostartBusy] = useState(false);
  const [pricingBusy, setPricingBusy] = useState(false);
  const [pricingChecking, setPricingChecking] = useState(false);
  const [pricingPayload, setPricingPayload] = useState<PricingPayload | null>(null);
  const [pricingOpen, setPricingOpen] = useState(false);
  const [maintenanceOpen, setMaintenanceOpen] = useState(false);

  const [proxyModeDraft, setProxyModeDraft] = useState<ProxyMode>(
    proxyInfo?.mode ?? config.antigravityProxyMode ?? 'off',
  );
  const [proxyManualInput, setProxyManualInput] = useState<string>(
    stripProxyCredentials(proxyInfo?.manualUrl ?? config.antigravityProxyManualUrl ?? ''),
  );
  const [proxyManualDirty, setProxyManualDirty] = useState(false);
  const proxyManualDirtyRef = useRef(false);
  const setProxyManualDirtySynced = (next: boolean) => {
    proxyManualDirtyRef.current = next;
    setProxyManualDirty(next);
  };
  const [proxyBusy, setProxyBusy] = useState(false);
  const [proxyError, setProxyError] = useState('');
  const [proxyDirtyRelaunch, setProxyDirtyRelaunch] = useState(false);

  useEffect(() => {
    void getAutostart().then(setAutostartOn).catch(() => {});
    if (reachable) {
      void fetchMaintenanceScan(7, false);
      void fetchProxy(false);
    }
  }, [fetchMaintenanceScan, fetchProxy, reachable]);

  useEffect(() => {
    const serverMode = proxyInfo?.mode ?? config.antigravityProxyMode ?? 'off';
    setProxyModeDraft(serverMode);
  }, [proxyInfo?.mode, config.antigravityProxyMode]);

  useEffect(() => {
    if (!proxyManualDirtyRef.current) {
      if (proxyInfo?.manualUrl !== undefined) {
        setProxyManualInput(stripProxyCredentials(proxyInfo.manualUrl));
      } else if (config.antigravityProxyManualUrl) {
        setProxyManualInput(stripProxyCredentials(config.antigravityProxyManualUrl));
      }
    }
  }, [proxyInfo?.manualUrl, config.antigravityProxyManualUrl]);

  const normalizedSshHosts = useMemo(
    () =>
      normalizeAndSortSshHosts(sshEnvironments, t('ssh.remote_fallback'), {
        masked: Boolean(config.privacyMaskAccounts),
        locale,
      }),
    [config.privacyMaskAccounts, locale, sshEnvironments, t],
  );

  const onlineSshCount = useMemo(
    () => normalizedSshHosts.filter((h) => isReachableSshState(h.state)).length,
    [normalizedSshHosts],
  );

  const safeBytes =
    maintenanceScan?.buckets?.runtimeCache?.clearableBytes ?? maintenanceScan?.safeBytes ?? 0;
  const statefulBytes =
    maintenanceScan?.buckets?.historyLogs?.clearableBytes ?? maintenanceScan?.statefulBytes ?? 0;

  const storageBadge =
    safeBytes >= 10 * 1024 * 1024
      ? { label: t('settings.storage.reclaimable', { size: formatBytes(safeBytes) }), cls: 'gb-pill-blue' }
      : statefulBytes >= 50 * 1024 * 1024
      ? { label: t('settings.storage.slimmable', { size: formatBytes(statefulBytes) }), cls: 'gb-pill-neutral' }
      : safeBytes + statefulBytes > 0
      ? { label: t('settings.storage.healthy'), cls: 'gb-pill-neutral' }
      : null;

  const storageSubtitle =
    safeBytes > 0 && statefulBytes > 0
      ? t('settings.storage.detail_subtitle', {
          safe: formatBytes(safeBytes),
          stateful: formatBytes(statefulBytes),
        })
      : t('settings.storage.default_subtitle');

  const antigravityRunning =
    appInfo?.antigravity?.running === true ||
    status.mode === 'connected' ||
    status.mode === 'waiting-window' ||
    status.mode === 'debug-port-missing';

  const prevRunningRef = useRef(antigravityRunning);
  useEffect(() => {
    if (prevRunningRef.current && !antigravityRunning) {
      setProxyDirtyRelaunch(false);
    }
    prevRunningRef.current = antigravityRunning;
  }, [antigravityRunning]);

  useEffect(() => {
    if (proxyInfo?.runningState === 'matched') {
      setProxyDirtyRelaunch(false);
    }
  }, [proxyInfo?.runningState]);

  const proxyStatus = useMemo(
    () =>
      resolveProxyStatusView({
        proxyError,
        proxyModeDraft,
        proxyInfo,
        proxyManualInput,
        proxyDirtyRelaunch,
        antigravityRunning,
        maskText,
        redactUrl: redactProxyUrl,
        t,
      }),
    [antigravityRunning, maskText, proxyDirtyRelaunch, proxyError, proxyInfo, proxyManualInput, proxyModeDraft, t],
  );

  const handleProxyModeChange = async (nextMode: ProxyMode) => {
    const prevMode = proxyModeDraft;
    setProxyModeDraft(nextMode);
    setProxyError('');
    const savedEndpoint = stripProxyCredentials(proxyInfo?.manualUrl || config.antigravityProxyManualUrl);
    const trimmedInput = proxyManualInput.trim();
    const shouldPreserveExistingManual =
      nextMode === 'manual' &&
      !proxyManualDirty &&
      Boolean(savedEndpoint) &&
      (trimmedInput === '' || trimmedInput === savedEndpoint);

    if (nextMode === 'manual' && !shouldPreserveExistingManual) {
      if (!trimmedInput) {
        // Wait for user to type URL and click Apply
        return;
      }
      if (!validateManualProxyInput(trimmedInput)) {
        setProxyError(t('settings.proxy.status.invalid_manual'));
        return;
      }
    }
    setProxyBusy(true);
    try {
      const updated = await applyProxy(
        nextMode,
        nextMode === 'manual' && !shouldPreserveExistingManual ? trimmedInput : undefined,
      );
      if (nextMode === 'manual') {
        setProxyManualDirtySynced(false);
        setProxyManualInput(stripProxyCredentials(updated.manualUrl || savedEndpoint || trimmedInput));
      }
      setProxyDirtyRelaunch(
        nextMode === 'off' ? antigravityRunning : updated.runningState !== 'matched',
      );
    } catch (err) {
      setProxyModeDraft(prevMode);
      setProxyError(err instanceof Error ? err.message : String(err));
    } finally {
      setProxyBusy(false);
    }
  };

  const handleApplyManualProxy = async () => {
    const trimmed = proxyManualInput.trim();
    const savedEndpoint = stripProxyCredentials(proxyInfo?.manualUrl || config.antigravityProxyManualUrl);
    const shouldPreserveExistingManual =
      !proxyManualDirty &&
      Boolean(proxyInfo?.hasCredentials || hasRedactedProxyPlaceholder(proxyInfo?.manualUrl ?? '')) &&
      Boolean(savedEndpoint) &&
      trimmed === savedEndpoint;

    if (!shouldPreserveExistingManual && !validateManualProxyInput(trimmed)) {
      setProxyError(t('settings.proxy.status.invalid_manual'));
      return;
    }
    setProxyError('');
    setProxyBusy(true);
    try {
      const updated = await applyProxy('manual', shouldPreserveExistingManual ? undefined : trimmed);
      setProxyModeDraft(updated.mode);
      setProxyManualDirtySynced(false);
      setProxyManualInput(stripProxyCredentials(updated.manualUrl || trimmed));
      setProxyDirtyRelaunch(updated.runningState !== 'matched');
      showToast(
        t('settings.proxy.applied_toast', {
          url: redactProxyUrl(updated.effectiveUrl || updated.manualUrl || trimmed),
        }),
      );
    } catch (err) {
      setProxyError(err instanceof Error ? err.message : String(err));
    } finally {
      setProxyBusy(false);
    }
  };

  const handleToggleAutostart = async (next: boolean) => {
    setAutostartBusy(true);
    try {
      await setAutostart(next);
      setAutostartOn(next);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setAutostartBusy(false);
    }
  };

  const handleTogglePricingSync = async (enabled: boolean) => {
    setPricingBusy(true);
    try {
      await backendRequest({ command: 'pricing_sync_set', enabled });
      await updateConfig({ autoPricingSyncEnabled: enabled });
    } catch {
      showToast(t('settings.pricing_sync.update_failed'), true);
    } finally {
      setPricingBusy(false);
    }
  };

  const handleCheckPricingNow = async () => {
    if (pricingChecking) return;
    setPricingChecking(true);
    try {
      const payload = await backendRequest<PricingPayload>({ command: 'pricing_sync_check' });
      setPricingPayload(payload);
      setPricingOpen(true);
    } catch (err) {
      showToast(
        t('settings.pricing_sync.sync_failed', { error: err instanceof Error ? err.message : String(err) }),
        true,
      );
    } finally {
      setPricingChecking(false);
    }
  };

  const hudOn = status.hudEnabled ?? config.hudEnabled;

  return (
    <div className="gb-page-inner gb-fade-in">
      <div className="gb-page-header">
        <h1 className="gb-page-title">{t('settings.title')}</h1>
      </div>

      {/* Section 1: General */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary)', paddingLeft: 2 }}>
          {t('settings.section.general')}
        </div>
        <div className="gb-card" style={{ padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: 11 }}>
          {/* Display Language */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div className="gb-icon-badge gb-icon-well gb-icon-well--emerald">
              <Globe size={14} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>{t('settings.language.title')}</div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                {t('settings.language.subtitle')}
              </div>
            </div>
            <select
              className="gb-select"
              style={{ minWidth: 128 }}
              aria-label={t('settings.language.title')}
              value={languageSetting}
              onChange={(e) => void setLanguage(e.target.value as LanguageSetting)}
            >
              <option value="system">{t('language.system')}</option>
              <option value="zh-Hans">简体中文</option>
              <option value="en">English</option>
            </select>
          </div>

          <div className="gb-divider" />

          {/* Appearance Theme */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div className="gb-icon-badge gb-icon-well gb-icon-well--indigo">
              <SunMoon size={14} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>
                {t('settings.theme.title')}
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                {t('settings.theme.subtitle_win')}
              </div>
            </div>
            <select
              className="gb-select"
              style={{ minWidth: 128 }}
              aria-label={t('settings.theme.title')}
              value={themeMode}
              onChange={(e) => void setThemeMode(e.target.value as ThemeMode)}
            >
              <option value="system">{t('language.system')}</option>
              <option value="light">{t('settings.theme.light')}</option>
              <option value="dark">{t('settings.theme.dark')}</option>
            </select>
          </div>

          <div className="gb-divider" />

          {/* Launch at Windows Login */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div className="gb-icon-badge gb-icon-well gb-icon-well--slate">
              <Power size={14} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>{t('settings.login.title')}</div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                {t('settings.login.subtitle')}
              </div>
            </div>
            <ToggleSwitch
              checked={autostartOn}
              disabled={autostartBusy}
              onChange={(next) => void handleToggleAutostart(next)}
              ariaLabel={t('settings.login.title')}
            />
          </div>

          <div className="gb-divider" />

          {/* Auto-Open Antigravity on Launch - v1.2.0 */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div className="gb-icon-badge gb-icon-well gb-icon-well--teal">
              <Rocket size={14} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>{t('settings.launch_antigravity.title')}</div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                {t('settings.launch_antigravity.subtitle')}
              </div>
            </div>
            <ToggleSwitch
              checked={config.launchAntigravityOnStart}
              onChange={(next) => void updateConfig({ launchAntigravityOnStart: next })}
              ariaLabel={t('settings.launch_antigravity.title')}
            />
          </div>

          <div className="gb-divider" />

          {/* Storage & Maintenance */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div className="gb-icon-badge gb-icon-well gb-icon-well--amber">
              <HardDrive size={14} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                <span style={{ fontSize: 13, fontWeight: 600 }}>{t('settings.storage.title')}</span>
                {storageBadge && <span className={`gb-pill ${storageBadge.cls}`}>{storageBadge.label}</span>}
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                {storageSubtitle}
              </div>
            </div>
            <button
              type="button"
              className="gb-btn gb-btn-sm"
              disabled={!reachable}
              onClick={() => setMaintenanceOpen(true)}
            >
              {t('settings.storage.manage_btn')}
            </button>
          </div>
        </div>
      </div>

      <SettingsEnhancementsAndSync
        t={t}
        locale={locale}
        config={config}
        reachable={reachable}
        relaunching={relaunching}
        remoteSyncing={remoteSyncing}
        hudOn={hudOn}
        proxyStatus={proxyStatus}
        proxyBusy={proxyBusy}
        proxyModeDraft={proxyModeDraft}
        proxyManualInput={proxyManualInput}
        proxyError={proxyError}
        setProxyDirtyRelaunch={setProxyDirtyRelaunch}
        setProxyManualDirtySynced={setProxyManualDirtySynced}
        setProxyManualInput={setProxyManualInput}
        setProxyError={setProxyError}
        handleProxyModeChange={handleProxyModeChange}
        handleApplyManualProxy={handleApplyManualProxy}
        refreshOptions={REFRESH_OPTIONS}
        pricingChecking={pricingChecking}
        pricingBusy={pricingBusy}
        handleCheckPricingNow={handleCheckPricingNow}
        handleTogglePricingSync={handleTogglePricingSync}
        normalizedSshHosts={normalizedSshHosts}
        onlineSshCount={onlineSshCount}
        toggleHud={toggleHud}
        triggerSafeRelaunch={triggerSafeRelaunch}
        updateConfig={updateConfig}
        refreshAll={refreshAll}
        refreshRemoteEnvironments={refreshRemoteEnvironments}
      />

      <PricingSyncModal
        open={pricingOpen}
        initialPayload={pricingPayload}
        onClose={() => setPricingOpen(false)}
      />
      <MaintenanceModal open={maintenanceOpen} onClose={() => setMaintenanceOpen(false)} />
    </div>
  );
}
