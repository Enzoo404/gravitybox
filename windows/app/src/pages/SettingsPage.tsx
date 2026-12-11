import { useEffect, useMemo, useRef, useState } from 'react';
import {
  BarChart3,
  BookOpen,
  DollarSign,
  Globe,
  HardDrive,
  Languages,
  Network,
  Power,
  Rocket,
  RotateCw,
  Server,
  SunMoon,
} from 'lucide-react';
import { ToggleSwitch } from '../components/ToggleSwitch';
import { useAppActions, useAppShell, useLiveStatus } from '../context/AppContext';
import { displayAccountIdentity, formatBytes, formatShortDateTime } from '../lib/format';
import {
  normalizeSshEnvironment,
  redactProxyUrl,
  sshStateI18nKey,
  sshStatePillClass,
  sshStateSortOrder,
} from '../lib/ssh';
import { backendRequest, getAutostart, setAutostart } from '../lib/tauri';
import type {
  DictionarySyncReply,
  DictionarySyncStatus,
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

const DISALLOWED_BARE_PROXY_SCHEMES = /^(?:socks5h?|socks4a?|socks|https?|ftp|file):/i;

function decodeProxyUserInfoSafe(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function hasRedactedProxyPlaceholder(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const schemeIdx = trimmed.indexOf('://');
  const rest = schemeIdx >= 0 ? trimmed.slice(schemeIdx + 3) : trimmed;
  const delimIdx = rest.search(/[/?#]/);
  const authority = delimIdx >= 0 ? rest.slice(0, delimIdx) : rest;
  const atIdx = authority.lastIndexOf('@');
  if (atIdx < 0) return false;
  const userInfo = authority.slice(0, atIdx);
  const lower = userInfo.toLowerCase();
  return (
    lower.includes('[redacted]') ||
    lower.includes('%5bredacted%5d') ||
    decodeProxyUserInfoSafe(userInfo).toLowerCase().includes('[redacted]')
  );
}

/**
 * Strip embedded userinfo from a proxy URL so UI draft fields never display or resubmit redacted placeholders.
 */
function stripProxyCredentials(raw?: string | null): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const schemeIdx = trimmed.indexOf('://');
  const schemePrefix = schemeIdx >= 0 ? `${trimmed.slice(0, schemeIdx).toLowerCase()}://` : '';
  const rest = schemeIdx >= 0 ? trimmed.slice(schemeIdx + 3) : trimmed;
  const delimIdx = rest.search(/[/?#]/);
  const authority = delimIdx >= 0 ? rest.slice(0, delimIdx) : rest;
  const atIdx = authority.lastIndexOf('@');
  if (atIdx < 0) return `${schemePrefix}${authority}`;
  return `${schemePrefix}${authority.slice(atIdx + 1)}`;
}

function validateManualProxyInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /[\s\x00-\x1f\x7f]/.test(trimmed)) return false;
  let candidate: string;
  if (trimmed.includes('://')) {
    const schemeMatch = trimmed.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//);
    if (!schemeMatch || !schemeMatch[1]) return false;
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') return false;
    candidate = trimmed;
  } else {
    if (DISALLOWED_BARE_PROXY_SCHEMES.test(trimmed)) return false;
    candidate = `http://${trimmed}`;
  }
  if (hasRedactedProxyPlaceholder(candidate)) return false;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (!parsed.hostname) return false;
    if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) return false;
    const decodedUser = decodeProxyUserInfoSafe(parsed.username).toLowerCase();
    const decodedPass = decodeProxyUserInfoSafe(parsed.password).toLowerCase();
    if (decodedUser.includes('[redacted]') || decodedPass.includes('[redacted]')) return false;
    const afterScheme = candidate.slice(candidate.indexOf('://') + 3);
    const authority = afterScheme.split('/')[0] ?? '';
    const hostPort = authority.includes('@') ? authority.slice(authority.lastIndexOf('@') + 1) : authority;
    const portMatch = hostPort.startsWith('[')
      ? hostPort.match(/^\[[^\]]+\]:(\d+)$/)
      : hostPort.match(/^([^:]+):(\d+)$/);
    if (!portMatch) return false;
    const rawHostPart = hostPort.startsWith('[') ? hostPort.slice(0, hostPort.lastIndexOf(':')) : portMatch[1];
    const rawPortPart = hostPort.startsWith('[') ? portMatch[1] : portMatch[2];
    if (!rawHostPart || !rawPortPart) return false;
    const port = Number.parseInt(rawPortPart, 10);
    return Number.isInteger(port) && port >= 1 && port <= 65535;
  } catch {
    return false;
  }
}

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
    toggleLocalization,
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
  const [dictSyncBusy, setDictSyncBusy] = useState(false);
  const [dictChecking, setDictChecking] = useState(false);
  const [dictRestoring, setDictRestoring] = useState(false);
  const [dictSyncStatus, setDictSyncStatus] = useState<DictionarySyncStatus | null>(null);
  const [dictFeedback, setDictFeedback] = useState<
    { kind: 'error'; message: string } | { kind: 'restored'; version?: string; count: number } | null
  >(null);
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
      void backendRequest<DictionarySyncReply>({ command: 'dictionary_sync_status' })
        .then((res) => {
          if (res.status) setDictSyncStatus(res.status);
        })
        .catch(() => {});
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

  const normalizedSshHosts = useMemo(() => {
    const fallback = t('ssh.remote_fallback');
    return sshEnvironments
      .map((env) =>
        normalizeSshEnvironment(env, fallback, {
          masked: Boolean(config.privacyMaskAccounts),
          locale,
        }),
      )
      .sort((a, b) => sshStateSortOrder(b.state) - sshStateSortOrder(a.state) || a.hostLabel.localeCompare(b.hostLabel));
  }, [config.privacyMaskAccounts, locale, sshEnvironments, t]);

  const onlineSshCount = useMemo(
    () => normalizedSshHosts.filter((h) => h.state === 'online' || h.state === 'auth_expired').length,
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
    status.mode === 'adaptive' ||
    status.mode === 'waiting-window' ||
    status.mode === 'debug-port-missing' ||
    status.mode === 'paused';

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

  const proxyStatus = useMemo<{ text: string; tone: 'muted' | 'warning' | 'active'; showRelaunch: boolean }>(() => {
    if (proxyError) {
      return { text: maskText(proxyError), tone: 'warning', showRelaunch: false };
    }
    if (proxyModeDraft === 'off') {
      return {
        text: t('settings.proxy.status.disabled'),
        tone: 'muted',
        showRelaunch: proxyDirtyRelaunch && antigravityRunning,
      };
    }
    const source = proxyInfo?.source ?? (proxyModeDraft === 'manual' ? 'manual' : 'system');
    const redactedEffective = redactProxyUrl(proxyInfo?.effectiveUrl);

    if (proxyModeDraft === 'manual' && !proxyInfo?.effectiveUrl && !proxyManualInput.trim()) {
      return { text: t('settings.proxy.status.manual_prompt'), tone: 'muted', showRelaunch: false };
    }
    if (source === 'invalid_manual') {
      return { text: t('settings.proxy.status.invalid_manual'), tone: 'warning', showRelaunch: false };
    }
    if (source === 'system_unconfigured') {
      return { text: t('settings.proxy.status.system_not_configured'), tone: 'warning', showRelaunch: false };
    }
    if (source === 'system_pac_unsupported') {
      return { text: t('settings.proxy.status.system_pac'), tone: 'warning', showRelaunch: false };
    }
    if (source === 'system_socks_unsupported') {
      return { text: t('settings.proxy.status.system_socks_only'), tone: 'warning', showRelaunch: false };
    }
    if (redactedEffective) {
      const runtimeState = proxyInfo?.runningState;
      const redactedActual = redactProxyUrl(proxyInfo?.runningActualUrl);
      if (antigravityRunning && runtimeState !== 'not_running') {
        // VC-P1-28: Never report fake green unless host/backend explicitly confirms runningState === 'matched'
        if (!proxyDirtyRelaunch && runtimeState === 'matched') {
          return {
            text: t('settings.proxy.status.matched', { url: redactedActual || redactedEffective }),
            tone: 'active',
            showRelaunch: false,
          };
        }
        if (runtimeState === 'overridden' || runtimeState === 'overridden_by_shell') {
          return {
            text: t('settings.proxy.status.overridden_by_shell', {
              expected: redactedEffective,
              actual: redactedActual || '-',
            }),
            tone: 'warning',
            showRelaunch: false,
          };
        }
        if (runtimeState === 'mismatch') {
          return {
            text: t('settings.proxy.status.mismatch', {
              expected: redactedEffective,
              actual: redactedActual || '-',
            }),
            tone: 'warning',
            showRelaunch: true,
          };
        }
        if (!proxyDirtyRelaunch && runtimeState === 'unknown') {
          return {
            text: t('settings.proxy.status.unknown_running', { url: redactedEffective }),
            tone: 'warning',
            showRelaunch: true,
          };
        }
        const key =
          proxyModeDraft === 'manual'
            ? 'settings.proxy.status.missing_manual'
            : 'settings.proxy.status.missing_system';
        return {
          text: t(key, { url: redactedEffective }),
          tone: 'warning',
          showRelaunch: true,
        };
      }
      return {
        text: t('settings.proxy.status.not_running', { url: redactedEffective }),
        tone: 'active',
        showRelaunch: false,
      };
    }
    return {
      text: proxyModeDraft === 'manual' ? t('settings.proxy.status.manual_prompt') : t('settings.proxy.status.disabled'),
      tone: 'muted',
      showRelaunch: false,
    };
  }, [antigravityRunning, maskText, proxyDirtyRelaunch, proxyError, proxyInfo, proxyManualInput, proxyModeDraft, t]);

  const handleProxyModeChange = async (nextMode: ProxyMode) => {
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
        locale === 'en'
          ? `Proxy applied (${redactProxyUrl(updated.effectiveUrl || updated.manualUrl || trimmed)})`
          : `已应用代理（${redactProxyUrl(updated.effectiveUrl || updated.manualUrl || trimmed)}）`,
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

  const dictSyncStatusSummary = useMemo<{ text: string; tone: 'muted' | 'warning' | 'active' }>(() => {
    if (dictFeedback?.kind === 'error') {
      return {
        text: t('settings.dictionary_sync.check_failed', { error: maskText(dictFeedback.message) }),
        tone: 'warning',
      };
    }
    if (dictSyncStatus?.active && dictSyncStatus.entryCount > 0 && dictSyncStatus.latestAntigravityVersion) {
      return {
        text: t('settings.dictionary_sync.active_subtitle', {
          version: dictSyncStatus.latestAntigravityVersion,
          count: dictSyncStatus.entryCount,
        }),
        tone: 'active',
      };
    }
    if (dictFeedback?.kind === 'restored') {
      if (dictFeedback.count > 0 && dictFeedback.version) {
        return {
          text: t('settings.dictionary_sync.restored_detail', {
            version: dictFeedback.version,
            count: dictFeedback.count,
          }),
          tone: 'muted',
        };
      }
      return { text: t('settings.dictionary_sync.restored'), tone: 'muted' };
    }
    if (
      dictSyncStatus &&
      !dictSyncStatus.active &&
      dictSyncStatus.lastCheckAt > 0 &&
      dictSyncStatus.lastCheckSuccess === true &&
      dictSyncStatus.builtinAntigravityVersion
    ) {
      if (dictSyncStatus.entryCount > 0) {
        return {
          text: t('settings.dictionary_sync.up_to_date_detail', {
            version: dictSyncStatus.builtinAntigravityVersion,
            count: dictSyncStatus.entryCount,
          }),
          tone: 'muted',
        };
      }
      return {
        text: t('settings.dictionary_sync.up_to_date', {
          version: dictSyncStatus.builtinAntigravityVersion,
        }),
        tone: 'muted',
      };
    }
    return { text: t('settings.dictionary_sync.subtitle'), tone: 'muted' };
  }, [dictFeedback, dictSyncStatus, maskText, t]);

  const handleToggleDictionarySync = async (enabled: boolean) => {
    setDictSyncBusy(true);
    try {
      const res = await backendRequest<DictionarySyncReply>({ command: 'dictionary_sync_set', enabled });
      if (res.status) setDictSyncStatus(res.status);
      if (enabled) setDictFeedback(null);
      await updateConfig({ autoDictionarySyncEnabled: enabled });
    } catch {
      showToast(t('settings.dictionary_sync.update_failed'), true);
    } finally {
      setDictSyncBusy(false);
    }
  };

  const handleCheckDictionaryNow = async () => {
    if (dictChecking || dictRestoring) return;
    setDictChecking(true);
    try {
      const res = await backendRequest<DictionarySyncReply>({ command: 'dictionary_sync_check' });
      const nextStatus = res.status;
      if (nextStatus) setDictSyncStatus(nextStatus);
      if (res.synced) {
        setDictFeedback(null);
        const builtinVer =
          nextStatus?.builtinAntigravityVersion || res.builtinAntigravityVersion || '...';
        const latestVer =
          nextStatus?.latestAntigravityVersion || res.latestAntigravityVersion || builtinVer;
        const count = nextStatus?.entryCount ?? res.entryCount ?? 0;
        const isActiveRemote =
          Boolean(nextStatus?.active ?? res.active) && !res.upToDateWithBuiltin && !res.builtinNewerThanRemote;
        showToast(
          isActiveRemote
            ? t('settings.dictionary_sync.synced', { count, version: latestVer })
            : t('settings.dictionary_sync.up_to_date', { version: builtinVer }),
        );
        void refreshAll(true);
      } else {
        const errMsg = res.error || nextStatus?.lastSyncError || t('settings.dictionary_sync.default_error');
        setDictFeedback({ kind: 'error', message: errMsg });
        showToast(t('settings.dictionary_sync.check_failed', { error: errMsg }), true);
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      setDictFeedback({ kind: 'error', message: errMsg });
      showToast(t('settings.dictionary_sync.sync_failed', { error: errMsg }), true);
    } finally {
      setDictChecking(false);
    }
  };

  const handleRestoreBuiltinDictionary = async () => {
    if (dictRestoring || dictChecking) return;
    setDictRestoring(true);
    try {
      const res = await backendRequest<DictionarySyncReply>({ command: 'dictionary_sync_clear' });
      if (res.status) setDictSyncStatus(res.status);
      setDictFeedback({
        kind: 'restored',
        version: res.status?.builtinAntigravityVersion || undefined,
        count: res.status?.entryCount ?? 0,
      });
      showToast(t('settings.dictionary_sync.restored'));
      void refreshAll(true);
    } catch (err) {
      showToast(
        t('settings.dictionary_sync.restore_failed', { error: err instanceof Error ? err.message : String(err) }),
        true,
      );
    } finally {
      setDictRestoring(false);
    }
  };

  const dictAutoSyncOn = dictSyncStatus?.autoSyncEnabled ?? config.autoDictionarySyncEnabled;

  const isNativeUpstream = status.localizationState === 'native_upstream';
  const isEnglishUI = locale === 'en' || status.locale === 'en';
  const translationOn = !isNativeUpstream && !isEnglishUI && status.translationEnabled !== false && status.mode !== 'paused';
  const hideDictionarySyncRow = (!translationOn && !isNativeUpstream) || isEnglishUI;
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
        <div className="gb-card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 13 }}>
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
                {locale === 'en' ? 'Appearance Theme' : '外观主题'}
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                {locale === 'en'
                  ? 'Follow Windows 11 system appearance or switch manually'
                  : '跟随 Windows 11 系统深浅色模式或手动切换'}
              </div>
            </div>
            <select
              className="gb-select"
              style={{ minWidth: 128 }}
              aria-label={locale === 'en' ? 'Appearance Theme' : '外观主题'}
              value={themeMode}
              onChange={(e) => void setThemeMode(e.target.value as ThemeMode)}
            >
              <option value="system">{t('language.system')}</option>
              <option value="light">{locale === 'en' ? 'Light' : '浅色'}</option>
              <option value="dark">{locale === 'en' ? 'Dark' : '深色'}</option>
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
                      setProxyDirtyRelaunch(false);
                      void triggerSafeRelaunch();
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
              {REFRESH_OPTIONS.map((opt) => (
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
                    {locale === 'en' ? 'SSH Remote Sync' : 'SSH 远端环境与同步'}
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
                    : locale === 'en'
                    ? 'Automatically detects Remote-SSH Antigravity windows to aggregate remote quota & usage (read-only).'
                    : '自动发现 Antigravity 的 Remote-SSH 窗口，只读汇总远端配额与 Token 用量。'}
                </div>
              </div>
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                disabled={!reachable || remoteSyncing}
                onClick={() => void refreshRemoteEnvironments()}
              >
                <RotateCw size={12} className={remoteSyncing ? 'gb-spin' : undefined} />
                <span>{locale === 'en' ? 'Sync Now' : '立即同步'}</span>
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

      <PricingSyncModal
        open={pricingOpen}
        initialPayload={pricingPayload}
        onClose={() => setPricingOpen(false)}
      />
      <MaintenanceModal open={maintenanceOpen} onClose={() => setMaintenanceOpen(false)} />
    </div>
  );
}
