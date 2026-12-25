import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { maskEmailsInText, maskKnownHostsInText } from '../lib/format';
import { cleanSshHostLabel, displaySshHostLabel } from '../lib/ssh';
import {
  normalizeLanguageSetting,
  resolveLocale,
  translate,
  type ResolvedLocale,
} from '../lib/i18n';
import {
  NAVIGATION_VERSION,
  pageKeyToIndex,
} from '../lib/navigation';
import {
  backendRequest,
  broadcastPrivacyMask,
  saveUiConfig,
  setTrayAutohideSuppressed,
  setWindowDarkMode,
  syncTrayLanguage,
} from '../lib/tauri';
import type {
  AppInfo,
  EnvironmentNode,
  PageKey,
  ThemeMode,
  UiConfig,
} from '../lib/types';
import type { ToastMessage } from '../components/Toast';
import type {
  AccountsContextValue,
  AppActionsContextValue,
  AppContextValue,
  AppShellContextValue,
  ConfirmDialogState,
  LiveStatusContextValue,
  UpdateCheckState,
  UsageContextValue,
} from './app-context-types';
import {
  AccountsContext,
  AppActionsContext,
  AppContext,
  AppShellContext,
  LiveStatusContext,
  UsageContext,
  useAccountsState,
  useAppActions,
  useAppShell,
  useLiveStatus,
  useUsageState,
} from './domain-contexts';
import { createDefaultUiConfig } from '../lib/ui-config-defaults';
import {
  collectKnownEmails,
  filterSshEnvironments,
  resolveActiveAccountId,
  selectArbitratedEnvironments,
} from './app-context-selectors';
import { useBackendQueries } from './useBackendQueries';
import { useReleaseUpdater } from './useReleaseUpdater';
import { useAccountAndSystemActions } from './useAccountAndSystemActions';
import { useAppLifecycle } from './useAppLifecycle';

export type {
  AccountsContextValue,
  AppActionsContextValue,
  AppContextValue,
  AppShellContextValue,
  ConfirmDialogState,
  LiveStatusContextValue,
  UpdateCheckState,
  UsageContextValue,
};
export {
  useAccountsState,
  useAppActions,
  useAppShell,
  useLiveStatus,
  useUsageState,
};

function readInitialThemeMode(): ThemeMode {
  try {
    const saved = localStorage.getItem('gb.theme');
    if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
  } catch {
    // Ignore storage unavailable
  }
  return 'system';
}

export function AppProvider({
  windowRole,
  children,
}: {
  windowRole: 'main' | 'tray';
  children: ReactNode;
}) {
  const [config, setConfig] = useState<UiConfig>(() => ({
    ...createDefaultUiConfig(),
    themeMode: readInitialThemeMode(),
  }));
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.matchMedia('(prefers-color-scheme: dark)').matches : false,
  );
  const [activePage, setActivePageState] = useState<PageKey>('overview');
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [configLoaded, setConfigLoaded] = useState(false);

  const [toast, setToast] = useState<ToastMessage | null>(null);
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState | null>(null);
  const pendingConfirmResolveRef = useRef<((confirmed: boolean) => void) | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const timersRef = useRef<Set<number>>(new Set());
  const configRef = useRef<UiConfig>(config);
  const configRevisionRef = useRef(0);
  const mountedRef = useRef(true);
  const postUpdateHandledRef = useRef(false);
  const quotaRefreshMinutesRef = useRef<number>(config.quotaRefreshMinutes);
  useEffect(() => {
    quotaRefreshMinutesRef.current = config.quotaRefreshMinutes;
  }, [config.quotaRefreshMinutes]);
  const remoteSyncRevisionRef = useRef<string | number>(0);

  const {
    reachable,
    status,
    setStatus,
    dashboard,
    accountsPayload,
    autoSwitchConfig,
    autoSwitchPreview,
    usageByPeriod,
    usageLoading,
    usageErrors,
    maintenanceScan,
    proxyInfo,
    setProxyInfo,
    statusFingerprintRef,
    usageCacheCoordinatorRef,
    mergePartialStatus,
    fetchStatus,
    fetchDashboard,
    fetchAccounts,
    fetchAutoSwitch,
    fetchUsage,
    fetchMaintenanceScan,
    fetchProxy,
  } = useBackendQueries({
    windowRole,
    mountedRef,
    quotaRefreshMinutesRef,
    remoteSyncRevisionRef,
  });

  remoteSyncRevisionRef.current = status.remoteSyncRevision ?? 0;

  const environments = useMemo<EnvironmentNode[]>(
    () => selectArbitratedEnvironments(status, dashboard),
    [status, dashboard],
  );

  const sshEnvironments = useMemo<EnvironmentNode[]>(
    () => filterSshEnvironments(environments),
    [environments],
  );

  const accounts = useMemo(() => accountsPayload?.accounts ?? [], [accountsPayload]);

  const knownEmails = useMemo(
    () =>
      collectKnownEmails({
        statusActiveAccountEmail: status.activeAccountEmail,
        statusLiveAccountEmail: status.liveAccountEmail,
        dashboardActiveEmail: dashboard?.accounts?.activeEmail,
        accounts,
        sshEnvironments,
      }),
    [accounts, dashboard?.accounts?.activeEmail, sshEnvironments, status.activeAccountEmail, status.liveAccountEmail],
  );

  const scheduleTimer = useCallback((fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      timersRef.current.delete(id);
      fn();
    }, ms);
    timersRef.current.add(id);
    return id;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (toastTimerRef.current) {
        window.clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
      for (const id of timersRef.current) {
        window.clearTimeout(id);
      }
      timersRef.current.clear();
    };
  }, []);

  const languageSetting = normalizeLanguageSetting(config.appLanguage);
  const locale: ResolvedLocale = useMemo(() => resolveLocale(languageSetting), [languageSetting]);
  const themeMode: ThemeMode = config.themeMode ?? 'system';
  const isDark = themeMode === 'dark' || (themeMode === 'system' && systemDark);

  const t = useCallback(
    (key: string, params?: Record<string, string | number>, fallback?: string) =>
      translate(locale, key, params, fallback),
    [locale],
  );

  const knownHostReplacements = useMemo(() => {
    const pairs: Array<{ token: string; replacement: string }> = [];
    const fallbackHost = t('ssh.remote_fallback');
    const append = (rawHost: unknown, envId?: unknown) => {
      const raw = typeof rawHost === 'string' ? rawHost.trim() : '';
      if (!raw) return;
      const cleaned = cleanSshHostLabel(raw, '');
      const token = cleaned || raw;
      if (token.length < 2) return;
      const envIdStr = typeof envId === 'string' ? envId : undefined;
      pairs.push({
        token,
        replacement: displaySshHostLabel(token, envIdStr, true, locale, fallbackHost),
      });
    };
    for (const host of status.activeSshHosts ?? []) append(host);
    for (const env of sshEnvironments) {
      append(env.hostLabel ?? env.label ?? env.host, env.environmentId ?? env.id);
    }
    return pairs;
  }, [locale, sshEnvironments, status.activeSshHosts, t]);

  const maskText = useCallback(
    (raw: string | undefined | null): string =>
      maskKnownHostsInText(
        maskEmailsInText(String(raw ?? ''), knownEmails, Boolean(config.privacyMaskAccounts)),
        knownHostReplacements,
        Boolean(config.privacyMaskAccounts),
      ),
    [knownEmails, knownHostReplacements, config.privacyMaskAccounts],
  );

  // Store raw toast message so ToastBanner renders live-masked text via maskText when Ctrl+Shift+M toggles
  const showToast = useCallback((message: string, error = false) => {
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    setToast({ id: Date.now(), message, error });
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setToast(null);
    }, error ? 5500 : 3400);
  }, []);

  const clearToast = useCallback(() => {
    if (toastTimerRef.current) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToast(null);
  }, []);

  const askConfirm = useCallback(
    async (opts: Omit<ConfirmDialogState, 'resolve'>) => {
      if (windowRole === 'tray') {
        await setTrayAutohideSuppressed(true, true).catch(() => {});
      }
      if (pendingConfirmResolveRef.current) {
        const staleResolve = pendingConfirmResolveRef.current;
        pendingConfirmResolveRef.current = null;
        staleResolve(false);
      }
      return new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (confirmed: boolean) => {
          if (settled) return;
          settled = true;
          if (pendingConfirmResolveRef.current === finish) {
            pendingConfirmResolveRef.current = null;
            setConfirmDialog(null);
          }
          resolve(confirmed);
        };
        pendingConfirmResolveRef.current = finish;
        setConfirmDialog({
          ...opts,
          resolve: finish,
        });
      });
    },
    [windowRole],
  );

  // VC-P1-30 & VC-P3-13 / PE-04: Persist config.themeMode and only touch native DWM after configLoaded on main window
  useEffect(() => {
    document.documentElement.dataset.theme = isDark ? 'dark' : 'light';
    if (configLoaded) {
      try {
        localStorage.setItem('gb.theme', config.themeMode ?? 'system');
      } catch {
        // Ignore storage unavailable
      }
      void setWindowDarkMode(isDark)
        .then((backdrop) => {
          document.documentElement.dataset.backdrop = backdrop || 'none';
        })
        .catch(() => {
          document.documentElement.dataset.backdrop = 'none';
        });
    }
  }, [isDark, configLoaded, config.themeMode, windowRole]);

  // Listen to OS color scheme changes
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);

  // Keep native tray menu language synced once config is loaded on main window
  useEffect(() => {
    if (configLoaded && windowRole === 'main') {
      void syncTrayLanguage(locale === 'en');
    }
  }, [locale, configLoaded, windowRole]);

  // VC-P1-30 & B06-05: Send only the changed Partial<UiConfig> patch for Rust field-level merge,
  // with fail-closed persistence semantics for privacyMaskAccounts.
  const updateConfig = useCallback(async (patch: Partial<UiConfig>) => {
    const rev = ++configRevisionRef.current;
    const hasPrivacyPatch = typeof patch.privacyMaskAccounts === 'boolean';
    const targetMasked = patch.privacyMaskAccounts;

    if (hasPrivacyPatch && targetMasked === false) {
      // Turning off privacy mask must wait for confirmed disk persistence before revealing identities.
      try {
        const merged = await saveUiConfig(patch);
        if (configRevisionRef.current === rev && mountedRef.current) {
          const applied: UiConfig =
            merged && typeof merged.schema === 'number'
              ? merged
              : { ...configRef.current, ...patch };
          configRef.current = applied;
          setConfig(applied);
        }
        void broadcastPrivacyMask(false);
        void backendRequest({ command: 'privacy_mask_set', enabled: false }).catch(() => {});
      } catch {
        const loc = resolveLocale(normalizeLanguageSetting(configRef.current.appLanguage));
        showToastRef.current(translate(loc, 'accounts.privacy.save_failed_disable'), true);
      }
      return;
    }

    const next: UiConfig = { ...configRef.current, ...patch };
    configRef.current = next;
    setConfig(next);

    if (hasPrivacyPatch && targetMasked === true) {
      // Enabling privacy mask protects current and sibling windows immediately even if disk write fails.
      void broadcastPrivacyMask(true);
      void backendRequest({ command: 'privacy_mask_set', enabled: true }).catch(() => {});
    }

    try {
      const merged = await saveUiConfig(patch);
      if (
        merged &&
        typeof merged.schema === 'number' &&
        configRevisionRef.current === rev &&
        mountedRef.current
      ) {
        configRef.current = merged;
        setConfig(merged);
      }
    } catch {
      if (hasPrivacyPatch && targetMasked === true) {
        const loc = resolveLocale(normalizeLanguageSetting(configRef.current.appLanguage));
        showToastRef.current(translate(loc, 'accounts.privacy.save_failed_enabled'), true);
      }
      // Ignore transient disk write failure for non-privacy UI preferences
    }
  }, []);

  const setActivePage = useCallback(
    (page: PageKey) => {
      setActivePageState(page);
      const idx = pageKeyToIndex(page);
      if (windowRole === 'main') {
        void updateConfig({
          lastPage: idx,
          lastPageKey: page,
          navigationVersion: NAVIGATION_VERSION,
        });
      }
    },
    [updateConfig, windowRole],
  );

  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;

  const {
    updateCheck,
    setUpdateCheck,
    updateModalOpen,
    starPromptDismissed,
    openUpdateModal,
    closeUpdateModal,
    markStarClicked,
    checkForUpdates,
    startUpdateDownload,
    cancelUpdateDownload,
    demoteUpdateDownloadToBackground,
    installDownloadedUpdate,
  } = useReleaseUpdater({
    windowRole,
    configLoaded,
    config,
    reachable,
    appInfo,
    mountedRef,
    t,
    showToast,
  });

  const {
    sshWindowsCount,
    activeSshHosts,
    remoteSyncing,
    quotaRefreshing,
    refreshingAccountIds,
    relaunching,
    setRelaunching,
    switchingAccount,
    reconnecting,
    quotaRefreshLockRef,
    applyProxy,
    refreshAll,
    refreshRemoteEnvironments,
    setLanguage,
    setThemeMode,
    toggleLocalization,
    toggleHud,
    askBackgroundExitConfirmation,
    closeAntigravitySafely,
    triggerSafeRelaunch,
    openAntigravity,
    refreshAllQuotas,
    refreshSingleAccountQuota,
    interactiveSwitchAccount,
    reconnectBackend,
  } = useAccountAndSystemActions({
    windowRole,
    locale,
    config,
    reachable,
    status,
    dashboard,
    proxyInfo,
    accounts,
    sshEnvironments,
    configRef,
    mountedRef,
    statusFingerprintRef,
    remoteSyncRevisionRef,
    t,
    showToast,
    askConfirm,
    scheduleTimer,
    updateConfig,
    setStatus,
    setAppInfo,
    mergePartialStatus,
    setProxyInfo,
    fetchStatus,
    fetchDashboard,
    fetchAccounts,
    fetchAutoSwitch,
    fetchUsage,
    fetchProxy,
  });

  useAppLifecycle({
    windowRole,
    config,
    configLoaded,
    reachable,
    accounts,
    switchingAccount,
    configRef,
    configRevisionRef,
    postUpdateHandledRef,
    quotaRefreshLockRef,
    usageCacheCoordinatorRef,
    setConfig,
    setConfigLoaded,
    setAppInfo,
    setActivePageState,
    setStatus,
    setUpdateCheck,
    setRelaunching,
    updateConfig,
    fetchStatus,
    fetchDashboard,
    fetchAccounts,
    fetchAutoSwitch,
    fetchUsage,
    fetchMaintenanceScan,
    refreshAll,
    refreshAllQuotas,
    showToast,
    askBackgroundExitConfirmation,
    scheduleTimer,
    t,
  });

  const activeAccountId = useMemo(
    () => resolveActiveAccountId(accounts, accountsPayload, status.liveAccountEmail),
    [accounts, accountsPayload, status.liveAccountEmail],
  );

  const hasPendingSwitch = useMemo(() => {
    const p = accountsPayload?.pendingSwitch;
    if (typeof p === 'boolean') return p;
    return Boolean(p?.isPending);
  }, [accountsPayload]);

  const shellValue = useMemo<AppShellContextValue>(
    () => ({
      windowRole,
      config,
      locale,
      languageSetting,
      themeMode,
      isDark,
      t,
      maskText,
      activePage,
      appInfo,
      updateCheck,
      updateModalOpen,
      starPromptDismissed,
      toast,
      confirmDialog,
    }),
    [
      windowRole,
      config,
      locale,
      languageSetting,
      themeMode,
      isDark,
      t,
      maskText,
      activePage,
      appInfo,
      updateCheck,
      updateModalOpen,
      starPromptDismissed,
      toast,
      confirmDialog,
    ],
  );

  const liveStatusValue = useMemo<LiveStatusContextValue>(
    () => ({
      reachable,
      status,
      dashboard,
      maintenanceScan,
      proxyInfo,
      environments,
      sshEnvironments,
      sshWindowsCount,
      activeSshHosts,
      remoteSyncing,
      relaunching,
      reconnecting,
    }),
    [
      reachable,
      status,
      dashboard,
      maintenanceScan,
      proxyInfo,
      environments,
      sshEnvironments,
      sshWindowsCount,
      activeSshHosts,
      remoteSyncing,
      relaunching,
      reconnecting,
    ],
  );

  const accountsValue = useMemo<AccountsContextValue>(
    () => ({
      accountsPayload,
      accounts,
      activeAccountId,
      hasPendingSwitch,
      autoSwitchConfig,
      autoSwitchPreview,
      quotaRefreshing,
      refreshingAccountIds,
      switchingAccount,
    }),
    [
      accountsPayload,
      accounts,
      activeAccountId,
      hasPendingSwitch,
      autoSwitchConfig,
      autoSwitchPreview,
      quotaRefreshing,
      refreshingAccountIds,
      switchingAccount,
    ],
  );

  const usageValue = useMemo<UsageContextValue>(
    () => ({
      usageByPeriod,
      usageLoading,
      usageErrors,
    }),
    [usageByPeriod, usageLoading, usageErrors],
  );

  const actionsValue = useMemo<AppActionsContextValue>(
    () => ({
      updateConfig,
      setLanguage,
      setThemeMode,
      setActivePage,
      openUpdateModal,
      closeUpdateModal,
      markStarClicked,
      checkForUpdates,
      startUpdateDownload,
      cancelUpdateDownload,
      demoteUpdateDownloadToBackground,
      installDownloadedUpdate,
      refreshAll,
      fetchDashboard,
      fetchAccounts,
      fetchAutoSwitch,
      fetchUsage,
      fetchMaintenanceScan,
      fetchProxy,
      applyProxy,
      refreshRemoteEnvironments,
      refreshAllQuotas,
      refreshSingleAccountQuota,
      toggleLocalization,
      toggleHud,
      openAntigravity,
      triggerSafeRelaunch,
      closeAntigravitySafely,
      interactiveSwitchAccount,
      reconnectBackend,
      showToast,
      clearToast,
      askConfirm,
    }),
    [
      updateConfig,
      setLanguage,
      setThemeMode,
      setActivePage,
      openUpdateModal,
      closeUpdateModal,
      markStarClicked,
      checkForUpdates,
      startUpdateDownload,
      cancelUpdateDownload,
      demoteUpdateDownloadToBackground,
      installDownloadedUpdate,
      refreshAll,
      fetchDashboard,
      fetchAccounts,
      fetchAutoSwitch,
      fetchUsage,
      fetchMaintenanceScan,
      fetchProxy,
      applyProxy,
      refreshRemoteEnvironments,
      refreshAllQuotas,
      refreshSingleAccountQuota,
      toggleLocalization,
      toggleHud,
      openAntigravity,
      triggerSafeRelaunch,
      closeAntigravitySafely,
      interactiveSwitchAccount,
      reconnectBackend,
      showToast,
      clearToast,
      askConfirm,
    ],
  );

  const value = useMemo<AppContextValue>(
    () => ({
      ...shellValue,
      ...liveStatusValue,
      ...accountsValue,
      ...usageValue,
      ...actionsValue,
    }),
    [shellValue, liveStatusValue, accountsValue, usageValue, actionsValue],
  );

  return (
    <AppActionsContext.Provider value={actionsValue}>
      <AppShellContext.Provider value={shellValue}>
        <LiveStatusContext.Provider value={liveStatusValue}>
          <AccountsContext.Provider value={accountsValue}>
            <UsageContext.Provider value={usageValue}>
              <AppContext.Provider value={value}>{children}</AppContext.Provider>
            </UsageContext.Provider>
          </AccountsContext.Provider>
        </LiveStatusContext.Provider>
      </AppShellContext.Provider>
    </AppActionsContext.Provider>
  );
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used within AppProvider');
  return ctx;
}
