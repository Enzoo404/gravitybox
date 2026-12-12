import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  displayAccountIdentity,
  formatDetachedDaemonKinds,
  maskEmailsInText,
} from '../lib/format';
import {
  getSystemLocales,
  normalizeLanguageSetting,
  resolveLocale,
  translate,
  type ResolvedLocale,
} from '../lib/i18n';
import { UsageCacheCoordinator } from '../lib/usage-cache-state';
import {
  NAVIGATION_VERSION,
  PAGE_INDEX_MAP,
  pageKeyToIndex,
  resolveMigratedNavigation,
} from '../lib/navigation';
import { pollBackendTaskUntilDone, type BackendTaskItem } from '../lib/task-polling';
import {
  backendRequest,
  backendRequestRaw,
  broadcastPrivacyMask,
  consumePostUpdateNotice,
  getAppInfo,
  getAntigravityRunning,
  installWindowsUpdate,
  launchAntigravity,
  listenEvent,
  loadUiConfig,
  quitAntigravityAndWait,
  restartBackend,
  safeRelaunchAntigravity,
  saveUiConfig,
  setTrayAutohideSuppressed,
  setWindowDarkMode,
  syncTrayLanguage,
} from '../lib/tauri';
import type {
  AccountRecord,
  AccountsListReply,
  AppInfo,
  AutoSwitchConfig,
  AutoSwitchPreview,
  DashboardSummaryReply,
  EnvironmentNode,
  FixedUsagePeriodKey,
  LanguageSetting,
  LiveStatus,
  MaintenanceScanReply,
  PageKey,
  PostUpdateNotice,
  ProxyInfo,
  ProxyMode,
  ReleaseUpdateCheckReply,
  ReleaseUpdateDownloadReply,
  ReleaseUpdateDownloadStatus,
  SwitchPreflightReply,
  ThemeMode,
  UiConfig,
  UsagePeriodKey,
  UsageSummaryReply,
} from '../lib/types';
import type { ToastMessage } from '../components/Toast';
import { readStarPromptDismissed, writeStarPromptDismissed } from '../lib/starPrompt';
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

const DEFAULT_CONFIG: UiConfig = {
  schema: 2,
  lastPage: 0,
  lastPageKey: 'overview',
  navigationVersion: NAVIGATION_VERSION,
  quotaRefreshMinutes: 0,
  hudEnabled: true,
  translationEnabled: true,
  autoPricingSyncEnabled: false,
  autoDictionarySyncEnabled: false,
  launchAntigravityOnStart: false,
  syncAntigravityLifecycle: false,
  autoUpdateEnabled: false,
  accountsCollapsed: false,
  menuSelectedTab: 0,
  menuUsagePeriod: 0,
  menuUsageEnvironmentId: 'all',
  menuTrendMetric: 'tokens',
  applicationChannel: 'stable',
  appLanguage: 'system',
  themeMode: 'system',
  antigravityProxyMode: 'off',
  antigravityProxyManualUrl: '',
  privacyMaskAccounts: false,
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
    ...DEFAULT_CONFIG,
    themeMode: readInitialThemeMode(),
  }));
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.matchMedia('(prefers-color-scheme: dark)').matches : false,
  );
  const [activePage, setActivePageState] = useState<PageKey>('overview');
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [reachable, setReachable] = useState<boolean>(false);
  const [status, setStatus] = useState<LiveStatus>({ mode: 'starting' });
  const [dashboard, setDashboard] = useState<DashboardSummaryReply | null>(null);
  const [accountsPayload, setAccountsPayload] = useState<AccountsListReply | null>(null);
  const [autoSwitchConfig, setAutoSwitchConfig] = useState<AutoSwitchConfig>({
    enabled: false,
    strategy: 'priority',
    monitored_model: 'all',
    reserve_percentage: 10,
    candidate_min_percentage: 30,
  });
  const [autoSwitchPreview, setAutoSwitchPreview] = useState<AutoSwitchPreview | null>(null);
  const [usageByPeriod, setUsageByPeriod] = useState<Partial<Record<FixedUsagePeriodKey, UsageSummaryReply>>>({});
  const [usageLoading, setUsageLoading] = useState<Partial<Record<UsagePeriodKey, boolean>>>({});
  const [usageErrors, setUsageErrors] = useState<Partial<Record<UsagePeriodKey, string>>>({});
  const [maintenanceScan, setMaintenanceScan] = useState<MaintenanceScanReply | null>(null);
  const [proxyInfo, setProxyInfo] = useState<ProxyInfo | null>(null);
  const [remoteSyncing, setRemoteSyncing] = useState(false);
  const [updateCheck, setUpdateCheck] = useState<UpdateCheckState>({ status: 'idle' });
  const updateCheckRef = useRef<UpdateCheckState>(updateCheck);
  updateCheckRef.current = updateCheck;
  const appInfoRef = useRef<AppInfo | null>(appInfo);
  appInfoRef.current = appInfo;
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [starPromptDismissed, setStarPromptDismissed] = useState<boolean>(() => readStarPromptDismissed());

  const openUpdateModal = useCallback(() => setUpdateModalOpen(true), []);
  const closeUpdateModal = useCallback(() => {
    if (updateCheckRef.current.status === 'installing') return;
    setUpdateModalOpen(false);
  }, []);
  const markStarClicked = useCallback(() => {
    writeStarPromptDismissed();
    setStarPromptDismissed(true);
  }, []);
  const [configLoaded, setConfigLoaded] = useState(false);

  const [quotaRefreshing, setQuotaRefreshing] = useState(false);
  const [refreshingAccountIds, setRefreshingAccountIds] = useState<Set<string>>(new Set());
  const [relaunching, setRelaunching] = useState(false);
  const [switchingAccount, setSwitchingAccount] = useState(false);

  const [toast, setToast] = useState<ToastMessage | null>(null);
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const timersRef = useRef<Set<number>>(new Set());
  const configRef = useRef<UiConfig>(config);
  const configRevisionRef = useRef(0);
  const statusFingerprintRef = useRef('');
  const statusReqSeqRef = useRef(0);
  const dashboardReqSeqRef = useRef(0);
  const accountsReqSeqRef = useRef(0);
  const autoSwitchReqSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const updateCheckInFlightRef = useRef(false);
  const readyExpectedShaRef = useRef<string | null>(null);
  const postUpdateHandledRef = useRef(false);
  const quotaRefreshLockRef = useRef(false);
  const remoteSyncRevisionRef = useRef<string | number>(0);
  remoteSyncRevisionRef.current = status.remoteSyncRevision ?? 0;
  const usageCacheCoordinatorRef = useRef<UsageCacheCoordinator>(new UsageCacheCoordinator({ maxEntries: 24, ttlMs: 15_000 }));

  const environments = useMemo<EnvironmentNode[]>(() => {
    const statusEnvs = Array.isArray(status.environments) ? status.environments : null;
    const dashEnvs = Array.isArray(dashboard?.environments) ? dashboard.environments : null;
    let raw: EnvironmentNode[] | undefined;
    if (statusEnvs && dashEnvs) {
      const statusInst = status.environmentsInstanceId;
      const dashInst = dashboard?.environmentsInstanceId;
      if (statusInst && dashInst && statusInst !== dashInst) {
        raw = statusEnvs;
      } else {
        const statusRev = Number(status.environmentsRevision ?? -1);
        const dashRev = Number(dashboard?.environmentsRevision ?? -1);
        raw = (Number.isFinite(statusRev) && Number.isFinite(dashRev) && dashRev > statusRev)
          ? dashEnvs
          : statusEnvs;
      }
    } else {
      raw =
        statusEnvs ??
        dashEnvs ??
        dashboard?.remoteSessions ??
        status.remoteSessions ??
        [];
    }
    return Array.isArray(raw) ? raw : [];
  }, [
    dashboard?.environments,
    dashboard?.environmentsInstanceId,
    dashboard?.environmentsRevision,
    dashboard?.remoteSessions,
    status.environments,
    status.environmentsInstanceId,
    status.environmentsRevision,
    status.remoteSessions,
  ]);

  const sshEnvironments = useMemo<EnvironmentNode[]>(() => {
    return environments.filter((env) => {
      const id = String(env.environmentId ?? env.id ?? '').trim();
      const kind = String(env.kind ?? '').trim().toLowerCase();
      return kind === 'ssh' || id.startsWith('ssh:') || id.startsWith('host:');
    });
  }, [environments]);

  const accounts = useMemo(() => accountsPayload?.accounts ?? [], [accountsPayload]);

  const knownEmails = useMemo(() => {
    const set = new Set<string>();
    const push = (raw: unknown) => {
      const s = typeof raw === 'string' ? raw.trim() : '';
      if (s) set.add(s);
    };
    push(status.activeAccountEmail);
    push(status.liveAccountEmail);
    push(dashboard?.accounts?.activeEmail);
    for (const acc of accounts) {
      push(acc.email);
    }
    for (const env of sshEnvironments) {
      const rec = env as Record<string, unknown>;
      const quotaObj = rec.quota && typeof rec.quota === 'object' ? (rec.quota as Record<string, unknown>) : null;
      push(rec.accountEmail);
      push(rec.account_email);
      push(env.email);
      push(quotaObj?.email);
    }
    return Array.from(set);
  }, [accounts, dashboard?.accounts?.activeEmail, sshEnvironments, status.activeAccountEmail, status.liveAccountEmail]);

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

  const maskText = useCallback(
    (raw: string | undefined | null): string =>
      maskEmailsInText(String(raw ?? ''), knownEmails, Boolean(config.privacyMaskAccounts)),
    [knownEmails, config.privacyMaskAccounts],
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
      return new Promise<boolean>((resolve) => {
        setConfirmDialog({
          ...opts,
          resolve: (confirmed: boolean) => {
            setConfirmDialog(null);
            resolve(confirmed);
          },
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

  // VC-P1-31: Status fingerprint comparison avoids unnecessary full-tree re-renders
  const quotaRefreshMinutesRef = useRef<number>(config.quotaRefreshMinutes);
  useEffect(() => {
    quotaRefreshMinutesRef.current = config.quotaRefreshMinutes;
  }, [config.quotaRefreshMinutes]);
  const lastStatusEnvRef = useRef<{
    revision?: string | number;
    instanceId?: string;
    environments?: LiveStatus['environments'];
    remoteSessions?: LiveStatus['remoteSessions'];
  }>({});
  const lastStatusAccountRef = useRef<{
    activeAccountEmail?: LiveStatus['activeAccountEmail'];
    activeFiveHourQuota?: LiveStatus['activeFiveHourQuota'];
    activeSubscriptionTier?: LiveStatus['activeSubscriptionTier'];
    liveAccountEmail?: LiveStatus['liveAccountEmail'];
    accountsRevision?: LiveStatus['accountsRevision'];
  }>({});
  const wakeTrayPollingRef = useRef<(() => void) | null>(null);
  const hiddenDirtyRef = useRef<{
    needsRefreshAll: boolean;
    needsUsageToday: boolean;
    needsMaintenance: boolean;
  }>({ needsRefreshAll: false, needsUsageToday: false, needsMaintenance: false });

  const reachabilityEpochRef = useRef(0);
  const lastReachabilityCommittedRef = useRef(0);
  const commitReachability = useCallback((token: number, next: boolean) => {
    if (!mountedRef.current || token < lastReachabilityCommittedRef.current) return;
    lastReachabilityCommittedRef.current = token;
    setReachable(next);
  }, []);

  const mergePartialStatus = useCallback((patch: Partial<LiveStatus>) => {
    statusFingerprintRef.current = '';
    setStatus((prev) => ({ ...prev, ...patch }));
  }, []);

  const fetchStatus = useCallback(async (opts?: { includeAccounts?: boolean }): Promise<boolean> => {
    const reqSeq = ++statusReqSeqRef.current;
    const reachToken = ++reachabilityEpochRef.current;
    try {
      const visible = typeof document === 'undefined' || document.visibilityState === 'visible';
      const includeAccounts = opts?.includeAccounts ?? visible;
      const envMeta = lastStatusEnvRef.current;
      const res = await backendRequest<{ ok?: boolean; status?: LiveStatus }>({
        command: 'status',
        includeTasks: false,
        includeAccounts,
        skipLiveQuotaProbe: quotaRefreshMinutesRef.current === 0,
        ...(envMeta.revision !== undefined && envMeta.instanceId
          ? {
              environmentsSince: envMeta.revision,
              environmentsInstanceIdSince: envMeta.instanceId,
            }
          : {}),
      });
      if (!mountedRef.current || reqSeq !== statusReqSeqRef.current) return true;
      commitReachability(reachToken, true);
      if (res?.status) {
        const incoming = res.status;
        const latestEnvMeta = lastStatusEnvRef.current;
        const nextEnvs = incoming.environments ?? latestEnvMeta.environments;
        const nextRemotes = incoming.remoteSessions ?? latestEnvMeta.remoteSessions;
        if (incoming.environmentsRevision !== undefined && incoming.environmentsInstanceId) {
          lastStatusEnvRef.current = {
            revision: incoming.environmentsRevision,
            instanceId: incoming.environmentsInstanceId,
            environments: nextEnvs,
            remoteSessions: nextRemotes,
          };
        }
        const prevAcc = lastStatusAccountRef.current;
        if (includeAccounts) {
          lastStatusAccountRef.current = {
            activeAccountEmail: incoming.activeAccountEmail,
            activeFiveHourQuota: incoming.activeFiveHourQuota,
            activeSubscriptionTier: incoming.activeSubscriptionTier,
            liveAccountEmail: incoming.liveAccountEmail,
            accountsRevision: incoming.accountsRevision,
          };
        }
        const mergedStatus: LiveStatus = {
          ...incoming,
          ...(!includeAccounts
            ? {
                ...(incoming.activeAccountEmail === undefined && prevAcc.activeAccountEmail !== undefined ? { activeAccountEmail: prevAcc.activeAccountEmail } : {}),
                ...(incoming.activeFiveHourQuota === undefined && prevAcc.activeFiveHourQuota !== undefined ? { activeFiveHourQuota: prevAcc.activeFiveHourQuota } : {}),
                ...(incoming.activeSubscriptionTier === undefined && prevAcc.activeSubscriptionTier !== undefined ? { activeSubscriptionTier: prevAcc.activeSubscriptionTier } : {}),
                ...(incoming.liveAccountEmail === undefined && prevAcc.liveAccountEmail !== undefined ? { liveAccountEmail: prevAcc.liveAccountEmail } : {}),
                ...(incoming.accountsRevision === undefined && prevAcc.accountsRevision !== undefined ? { accountsRevision: prevAcc.accountsRevision } : {}),
              }
            : {}),
          ...(nextEnvs !== undefined ? { environments: nextEnvs } : {}),
          ...(nextRemotes !== undefined ? { remoteSessions: nextRemotes } : {}),
        };
        // 与后端 status.json 一致，指纹比对前剔除每次必变的 updatedAt / rssMB，避免每 4s 全树重渲染
        const { updatedAt: _u, rssMB: _r, ...stableFields } = mergedStatus;
        const fp = JSON.stringify(stableFields);
        if (fp !== statusFingerprintRef.current) {
          statusFingerprintRef.current = fp;
          setStatus(mergedStatus);
        }
      }
      return true;
    } catch {
      if (mountedRef.current && reqSeq === statusReqSeqRef.current) commitReachability(reachToken, false);
      return false;
    }
  }, [commitReachability]);

  const fetchDashboard = useCallback(
    async (_force = false, environmentId?: string): Promise<DashboardSummaryReply | null> => {
      const scoped = Boolean(environmentId && environmentId !== 'all');
      const reqSeq = scoped ? 0 : ++dashboardReqSeqRef.current;
      const reachToken = ++reachabilityEpochRef.current;
      try {
        const coordinator = usageCacheCoordinatorRef.current;
        const usageToken = scoped ? null : coordinator.beginDashboardRequest();
        const payload: Record<string, unknown> = {
          command: 'dashboard_summary',
          skipLiveQuotaProbe: !_force && quotaRefreshMinutesRef.current === 0,
        };
        if (scoped) {
          payload.environmentId = environmentId;
        }
        const res = await backendRequest<DashboardSummaryReply>(payload);
        if (!mountedRef.current) return res;
        if (!scoped) {
          if (reqSeq !== dashboardReqSeqRef.current) return res;
          commitReachability(reachToken, true);
          setDashboard(res);
          if (usageToken && res?.usage?.periods) {
            const revision = res.usage.remoteSyncRevision ?? res.remoteSyncRevision ?? remoteSyncRevisionRef.current;
            const acceptedPeriods = coordinator.commitDashboardPeriods(usageToken, res.usage.periods, revision);
            if (Object.keys(acceptedPeriods).length) setUsageByPeriod(prev => ({ ...prev, ...acceptedPeriods }));
          }
        } else {
          commitReachability(reachToken, true);
        }
        return res;
      } catch {
        // Retain previous dashboard snapshot on transient failure
        return null;
      }
    },
    [commitReachability],
  );

  const fetchAccounts = useCallback(async () => {
    const reqSeq = ++accountsReqSeqRef.current;
    const reachToken = ++reachabilityEpochRef.current;
    try {
      const res = await backendRequest<AccountsListReply>({ command: 'account_list' });
      if (!mountedRef.current || reqSeq !== accountsReqSeqRef.current) return;
      commitReachability(reachToken, true);
      setAccountsPayload(res);
    } catch {
      // Keep last known list
    }
  }, [commitReachability]);

  const fetchAutoSwitch = useCallback(async () => {
    const reqSeq = ++autoSwitchReqSeqRef.current;
    try {
      const res = await backendRequest<{ config?: AutoSwitchConfig }>({ command: 'auto_switch_get' });
      if (!mountedRef.current || reqSeq !== autoSwitchReqSeqRef.current) return;
      if (res?.config) {
        setAutoSwitchConfig(res.config);
        if (res.config.enabled) {
          const preview = await backendRequest<AutoSwitchPreview>({
            command: 'auto_switch_best',
            preview: true,
          }).catch(() => null);
          if (!mountedRef.current || reqSeq !== autoSwitchReqSeqRef.current) return;
          setAutoSwitchPreview(preview);
        } else {
          setAutoSwitchPreview(null);
        }
      }
    } catch {
      // Ignore
    }
  }, []);

  const fetchUsage = useCallback(
    async (
      period: UsagePeriodKey,
      force = false,
      environmentId?: string,
      accountId?: string,
      startDate?: string,
      endDate?: string,
      exactRange?: {
        startSec: number;
        endExclusiveSec: number;
        cycleWindow?: '5h' | 'weekly';
        cycleFamily?: string;
        cycleResetTime?: string;
      },
    ): Promise<UsageSummaryReply | null> => {
      const isAllEnv = !environmentId || environmentId === 'all';
      const isAllAcc = !accountId || accountId === 'all';
      const cleanStart = (startDate ?? '').trim();
      const cleanEnd = (endDate ?? '').trim();
      const hasExact =
        period === 'custom' &&
        Boolean(exactRange) &&
        Number.isFinite(exactRange!.startSec) &&
        Number.isFinite(exactRange!.endExclusiveSec) &&
        exactRange!.endExclusiveSec > exactRange!.startSec;
      const resolvedEnv = isAllEnv ? 'all' : environmentId;
      const resolvedAcc = isAllAcc ? 'all' : accountId;
      const periodToken =
        period === 'custom'
          ? hasExact
            ? `custom:ts:${exactRange!.startSec}..${exactRange!.endExclusiveSec}`
            : `custom:${cleanStart}..${cleanEnd}`
          : period;
      const cacheKey = isAllEnv && isAllAcc ? periodToken : `${periodToken}|env=${resolvedEnv}|acc=${resolvedAcc}`;
      const currentRev = remoteSyncRevisionRef.current;

      const coord = usageCacheCoordinatorRef.current;
      if (!force) {
        const fresh = coord.getFreshCache(cacheKey, currentRev);
        if (fresh) {
          return fresh;
        }
        const existingFlight = coord.inFlight.get(cacheKey);
        if (existingFlight) {
          return existingFlight;
        }
      }

      const token = coord.beginRequest(cacheKey, period, force);
      const reachToken = ++reachabilityEpochRef.current;
      setUsageLoading((prev) => ({ ...prev, [period]: true }));
      let run!: Promise<UsageSummaryReply | null>;
      run = (async (): Promise<UsageSummaryReply | null> => {
        try {
          const res = await backendRequest<UsageSummaryReply>({
            command: 'usage_summary',
            period,
            ...(hasExact
              ? {
                  startSec: exactRange!.startSec,
                  endExclusiveSec: exactRange!.endExclusiveSec,
                  ...(exactRange!.cycleWindow ? { cycleWindow: exactRange!.cycleWindow } : {}),
                  ...(exactRange!.cycleFamily ? { cycleFamily: exactRange!.cycleFamily } : {}),
                  ...(exactRange!.cycleResetTime ? { cycleResetTime: exactRange!.cycleResetTime } : {}),
                }
              : {
                  ...(period === 'custom' && cleanStart ? { startDate: cleanStart } : {}),
                  ...(period === 'custom' && cleanEnd ? { endDate: cleanEnd } : {}),
                }),
            ...(force ? { force: true } : {}),
            ...(!isAllEnv ? { environmentId } : {}),
            ...(!isAllAcc ? { accountId } : {}),
          });
          commitReachability(reachToken, true);
          const revAfter = res?.remoteSyncRevision ?? res?.remote_sync_revision ?? remoteSyncRevisionRef.current;
          const commit = coord.commitSuccess(token, res, {
            isAllEnv,
            isAllAcc,
            remoteSyncRevision: revAfter,
          });
          if (!commit.accepted) {
            return commit.latestCached;
          }
          setUsageErrors((prev) => ({ ...prev, [period]: undefined }));
          if (Object.keys(commit.acceptedPeriods).length) {
            setUsageByPeriod(prev => ({ ...prev, ...commit.acceptedPeriods }));
          }
          return commit.latestCached ?? res;
        } catch (err) {
          if (coord.isTokenCurrent(token)) {
            const msg = err instanceof Error ? err.message : String(err);
            setUsageErrors((prev) => ({ ...prev, [period]: msg }));
          }
          return null;
        } finally {
          const stillLoading = coord.finishRequest(token, run);
          setUsageLoading((prev) => ({ ...prev, [period]: stillLoading }));
        }
      })();
      coord.inFlight.set(cacheKey, run);
      return run;
    },
    [commitReachability],
  );

  const applyDownloadStatusSnapshot = useCallback((dl: ReleaseUpdateDownloadStatus) => {
    setUpdateCheck((prev) => {
      if (prev.status === 'installing') return prev;
      if (dl.phase === 'downloading' || dl.phase === 'verifying') {
        readyExpectedShaRef.current = null;
        return {
          ...prev,
          status: dl.phase,
          latestVersion: dl.version ?? prev.latestVersion ?? null,
          tagName: dl.tagName ?? prev.tagName ?? null,
          downloadedBytes: dl.downloadedBytes,
          totalBytes: dl.totalBytes,
          downloadProgressPercent: dl.percent,
          downloadSilent: dl.silent,
          error: undefined,
          errorCode: undefined,
        };
      }
      if (dl.phase === 'ready') {
        readyExpectedShaRef.current =
          typeof dl.expectedSha256 === 'string' && /^[0-9a-f]{64}$/i.test(dl.expectedSha256.trim())
            ? dl.expectedSha256.trim().toLowerCase()
            : null;
        return {
          ...prev,
          status: 'readyToInstall',
          latestVersion: dl.version ?? prev.latestVersion ?? null,
          tagName: dl.tagName ?? prev.tagName ?? null,
          downloadedBytes: dl.downloadedBytes,
          totalBytes: dl.totalBytes,
          downloadProgressPercent: 100,
          downloadSilent: false,
          error: undefined,
          errorCode: undefined,
        };
      }
      if (dl.phase === 'cancelled') {
        readyExpectedShaRef.current = null;
        return {
          ...prev,
          status: prev.latestVersion ? 'available' : 'idle',
          downloadProgressPercent: null,
          downloadedBytes: 0,
          totalBytes: null,
          downloadSilent: false,
          error: undefined,
          errorCode: undefined,
        };
      }
      if (dl.phase === 'failed') {
        readyExpectedShaRef.current = null;
        // 后台静默预下载瞬时失败不打扰用户、保留可用版本状态；显式下载失败才展示错误与重试按钮。
        if (prev.downloadSilent) {
          return {
            ...prev,
            status: prev.latestVersion ? 'available' : 'idle',
            downloadProgressPercent: null,
            downloadedBytes: 0,
            totalBytes: null,
            downloadSilent: false,
          };
        }
        return {
          ...prev,
          status: 'failed',
          downloadProgressPercent: null,
          downloadSilent: false,
          error: dl.error || t('update.error.save_failed'),
          errorCode: dl.errorCode ?? undefined,
        };
      }
      return prev;
    });
  }, [t]);

  const startUpdateDownload = useCallback(
    async (opts?: { silent?: boolean; releaseOverride?: Partial<UpdateCheckState> }): Promise<void> => {
      const current = { ...updateCheckRef.current, ...(opts?.releaseOverride ?? {}) };
      const version = (current.latestVersion ?? '').trim().replace(/^v/i, '');
      if (!version) return;
      const silent = opts?.silent === true;
      setUpdateCheck((prev) => ({
        ...prev,
        ...(opts?.releaseOverride ?? {}),
        status: 'downloading',
        downloadSilent: silent,
        downloadProgressPercent: prev.status === 'downloading' ? prev.downloadProgressPercent ?? null : null,
        downloadedBytes: prev.status === 'downloading' ? prev.downloadedBytes ?? 0 : 0,
        error: undefined,
        errorCode: undefined,
      }));
      try {
        const res = await backendRequestRaw<ReleaseUpdateDownloadReply>({
          command: 'release_update_download_start',
          version,
          tagName: current.tagName ?? `v${version}`,
          installerUrl: current.installerUrl ?? undefined,
          sha256Url: current.sha256Url ?? undefined,
          silent,
        });
        if (!mountedRef.current) return;
        if (res?.ok && res.state) {
          applyDownloadStatusSnapshot(res.state);
        } else if (!silent) {
          setUpdateCheck((prev) => ({
            ...prev,
            status: 'failed',
            downloadSilent: false,
            error: res?.error || t('update.error.save_failed'),
          }));
        } else {
          setUpdateCheck((prev) => ({
            ...prev,
            status: prev.latestVersion ? 'available' : 'idle',
            downloadSilent: false,
          }));
        }
      } catch (err) {
        if (!mountedRef.current) return;
        if (!silent) {
          setUpdateCheck((prev) => ({
            ...prev,
            status: 'failed',
            downloadSilent: false,
            error: err instanceof Error ? err.message : String(err),
          }));
        } else {
          setUpdateCheck((prev) => ({
            ...prev,
            status: prev.latestVersion ? 'available' : 'idle',
            downloadSilent: false,
          }));
        }
      }
    },
    [applyDownloadStatusSnapshot, t],
  );

  const cancelUpdateDownload = useCallback(async (): Promise<void> => {
    try {
      const res = await backendRequest<ReleaseUpdateDownloadReply>({
        command: 'release_update_download_cancel',
      });
      if (!mountedRef.current) return;
      if (res?.state) {
        applyDownloadStatusSnapshot(res.state);
        return;
      }
    } catch {
      // Fall through to local reset
    }
    if (mountedRef.current) {
      setUpdateCheck((prev) => ({
        ...prev,
        status: prev.latestVersion ? 'available' : 'idle',
        downloadProgressPercent: null,
        downloadedBytes: 0,
        totalBytes: null,
        downloadSilent: false,
      }));
    }
  }, [applyDownloadStatusSnapshot]);

  const demoteUpdateDownloadToBackground = useCallback(() => {
    setUpdateCheck((prev) =>
      prev.status === 'downloading' || prev.status === 'verifying'
        ? { ...prev, downloadSilent: true }
        : prev,
    );
    setUpdateModalOpen(false);
  }, []);

  const installDownloadedUpdate = useCallback(async (): Promise<void> => {
    const version = (updateCheckRef.current.latestVersion ?? '').trim().replace(/^v/i, '');
    if (!version || updateCheckRef.current.status === 'installing') return;
    setUpdateCheck((prev) => ({ ...prev, status: 'installing', error: undefined, errorCode: undefined }));
    try {
      await installWindowsUpdate(version, readyExpectedShaRef.current);
    } catch (err) {
      if (!mountedRef.current) return;
      setUpdateCheck((prev) => ({
        ...prev,
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  }, []);

  // 仅在下载/校验活跃期每 300ms 轮询状态，进入就绪/失败/空闲后立即停表（零后台空转）
  useEffect(() => {
    if (updateCheck.status !== 'downloading' && updateCheck.status !== 'verifying') return;
    let active = true;
    const poll = async () => {
      try {
        const res = await backendRequestRaw<ReleaseUpdateDownloadReply>({
          command: 'release_update_download_status',
        });
        if (!active || !mountedRef.current || !res?.ok || !res.state) return;
        applyDownloadStatusSnapshot(res.state);
      } catch {
        // Ignore transient poll errors
      }
    };
    const timer = window.setInterval(() => void poll(), 300);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [updateCheck.status, applyDownloadStatusSnapshot]);

  // VC-P1-29: Controlled read-only release update check via backend proxy-aware IPC
  const checkForUpdates = useCallback(
    async (opts?: { silent?: boolean }): Promise<ReleaseUpdateCheckReply | null> => {
      if (updateCheckInFlightRef.current) return null;
      const curStatus = updateCheckRef.current.status;
      if (curStatus === 'downloading' || curStatus === 'verifying' || curStatus === 'installing') {
        if (!opts?.silent && updateCheckRef.current.latestVersion) {
          setUpdateModalOpen(true);
        }
        return null;
      }
      updateCheckInFlightRef.current = true;
      const preservedReady =
        curStatus === 'readyToInstall' && updateCheckRef.current.latestVersion
          ? { ...updateCheckRef.current }
          : null;
      if (!opts?.silent && !preservedReady) {
        setUpdateCheck((prev) => ({ ...prev, status: 'checking', error: undefined }));
      }
      try {
        const res = await backendRequestRaw<ReleaseUpdateCheckReply>({
          command: 'release_update_check',
        });
        if (!mountedRef.current) return res;
        if (res && res.ok) {
          const checkedAt = Date.now();
          try {
            localStorage.setItem('gb.lastUpdateCheckAt', String(checkedAt));
            localStorage.removeItem('gb.updateCheckRetryAt');
          } catch {
            // Ignore storage unavailable
          }
          const hasApplicableWindowsUpdate = Boolean(res.hasUpdate) && res.windowsAssetAvailable !== false;
          const nextVersion = res.latestVersion ?? null;
          const nextTag = res.tagName ?? (nextVersion ? `v${nextVersion}` : null);
          const alreadyReadyForSame =
            hasApplicableWindowsUpdate &&
            preservedReady &&
            preservedReady.latestVersion === nextVersion;
          const nextState: UpdateCheckState = {
            status: hasApplicableWindowsUpdate
              ? alreadyReadyForSame
                ? 'readyToInstall'
                : 'available'
              : 'upToDate',
            currentVersion: res.currentVersion,
            latestVersion: nextVersion,
            tagName: nextTag,
            releaseUrl: res.releaseUrl ?? null,
            publishedAt: res.publishedAt ?? null,
            changelog: res.changelog ?? null,
            windowsInstallerAvailable: res.windowsInstallerAvailable,
            installerUrl: res.windowsInstallerUrl ?? null,
            sha256Url: res.windowsInstallerSha256Url ?? null,
            downloadProgressPercent: alreadyReadyForSame ? 100 : null,
            downloadedBytes: alreadyReadyForSame ? preservedReady?.downloadedBytes ?? 0 : 0,
            totalBytes: alreadyReadyForSame ? preservedReady?.totalBytes ?? null : null,
            downloadSilent: false,
            checkedAt,
          };
          setUpdateCheck(nextState);
          if (!opts?.silent && hasApplicableWindowsUpdate) {
            setUpdateModalOpen(true);
          }
          // 与 macOS 对齐：NSIS 安装版发现新版本后在后台静默预下载，绝不顶走更新要点视图。
          const canSilentPreDownload =
            hasApplicableWindowsUpdate &&
            !alreadyReadyForSame &&
            appInfoRef.current?.installMode === 'nsis' &&
            res.windowsInstallerAvailable !== false;
          if (canSilentPreDownload) {
            void startUpdateDownload({ silent: true, releaseOverride: nextState });
          }
        } else {
          const errMsg = res?.error || t('about.status.failed', { message: t('common.unknown') });
          const retryAt = typeof res?.retryAt === 'number' && Number.isFinite(res.retryAt) ? res.retryAt : null;
          if (res?.errorCode === 'rate_limited') {
            // 限流期间暂停后台自动检查，避免越查越触发限流；未知解除时间时保守顺延 1 小时。
            try {
              localStorage.setItem('gb.updateCheckRetryAt', String(retryAt ?? Date.now() + 60 * 60 * 1000));
            } catch {
              // Ignore storage unavailable
            }
          }
          if (!opts?.silent) {
            setUpdateCheck({
              status: 'failed',
              error: errMsg,
              errorCode: res?.errorCode,
              retryAt,
              checkedAt: Date.now(),
            });
          } else if (preservedReady) {
            setUpdateCheck(preservedReady);
          }
        }
        return res;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        if (mountedRef.current && !opts?.silent) {
          setUpdateCheck({
            status: 'failed',
            error: errMsg,
            checkedAt: Date.now(),
          });
        } else if (mountedRef.current && preservedReady) {
          setUpdateCheck(preservedReady);
        }
        return null;
      } finally {
        updateCheckInFlightRef.current = false;
      }
    },
    [startUpdateDownload, t],
  );

  const fetchMaintenanceScan = useCallback(
    async (retentionDays = 7, _force = false): Promise<MaintenanceScanReply | null> => {
      try {
        const res = await backendRequest<MaintenanceScanReply>({
          command: 'maintenance_scan',
          retentionDays,
        });
        setMaintenanceScan(res);
        return res;
      } catch {
        return null;
      }
    },
    [],
  );

  const fetchProxy = useCallback(async (force = false): Promise<ProxyInfo | null> => {
    try {
      const res = await backendRequest<{ proxy?: ProxyInfo }>({
        command: 'proxy_get',
        ...(force ? { force: true } : {}),
      });
      if (res?.proxy) {
        setProxyInfo(res.proxy);
        return res.proxy;
      }
      return null;
    } catch {
      return null;
    }
  }, []);

  const applyProxy = useCallback(
    async (mode: ProxyMode, manualUrl?: string): Promise<ProxyInfo> => {
      const payload: Record<string, unknown> = { command: 'proxy_set', mode };
      if (manualUrl !== undefined) {
        payload.manualUrl = manualUrl;
      }
      const res = await backendRequest<{ proxy?: ProxyInfo }>(payload);
      const nextProxy: ProxyInfo = res?.proxy ?? {
        mode,
        manualUrl: manualUrl ?? configRef.current.antigravityProxyManualUrl,
        effectiveUrl: null,
        source: mode,
      };
      setProxyInfo(nextProxy);
      // 仅当调用方显式提供新 manualUrl 时才落盘，避免模式切换或保留凭据时覆写已有配置中的真实认证信息
      await updateConfig({
        antigravityProxyMode: nextProxy.mode,
        ...(manualUrl !== undefined ? { antigravityProxyManualUrl: manualUrl.trim() } : {}),
      });
      return nextProxy;
    },
    [updateConfig],
  );

  const refreshAll = useCallback(
    async (force = false, opts?: { includeProxy?: boolean; includeAppInfo?: boolean }) => {
      const ok = await fetchStatus({ includeAccounts: true });
      if (!ok) return;
      const includeProxy = opts?.includeProxy ?? (windowRole === 'main' && force);
      const tasks: Array<Promise<unknown>> = [
        fetchDashboard(force),
        fetchAccounts(),
        fetchAutoSwitch(),
      ];
      if (includeProxy) {
        tasks.push(fetchProxy(force));
      }
      await Promise.all(tasks);
      if (opts?.includeAppInfo) {
        void getAppInfo().then(setAppInfo).catch(() => {});
      }
    },
    [fetchAccounts, fetchAutoSwitch, fetchDashboard, fetchProxy, fetchStatus, windowRole],
  );

  const refreshRemoteEnvironments = useCallback(
    async (environmentId?: string, opts?: { rethrow?: boolean }) => {
      if (remoteSyncing || !reachable) {
        if (opts?.rethrow) {
          throw new Error(reachable ? t('assistant_account.refresh_in_progress') : t('assistant_account.service_not_ready'));
        }
        return;
      }
      setRemoteSyncing(true);
      try {
        await backendRequest({
          command: 'remote_quota_refresh',
          ...(environmentId && environmentId !== 'all' && environmentId !== 'local'
            ? { environmentId }
            : {}),
        });
        await Promise.all([fetchStatus(), fetchDashboard(true), fetchAccounts()]);
        showToast(locale === 'en' ? 'Remote SSH environments synced' : '已同步 SSH 远端配额与用量');
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
        if (opts?.rethrow) throw err;
      } finally {
        setRemoteSyncing(false);
      }
    },
    [fetchAccounts, fetchDashboard, fetchStatus, locale, reachable, remoteSyncing, showToast, t],
  );

  const setLanguage = useCallback(
    async (lang: LanguageSetting) => {
      await updateConfig({ appLanguage: lang });
      try {
        const res = await backendRequest<{ status?: LiveStatus }>({
          command: 'language_set',
          language: lang,
          systemLocales: getSystemLocales(),
        });
        if (res?.status) mergePartialStatus(res.status);
        void fetchDashboard(true);
        void fetchAccounts();
      } catch (err) {
        statusFingerprintRef.current = '';
        showToast(err instanceof Error ? err.message : String(err), true);
        void fetchStatus({ includeAccounts: true });
      }
    },
    [fetchAccounts, fetchDashboard, fetchStatus, mergePartialStatus, showToast, updateConfig],
  );

  const setThemeMode = useCallback(
    async (mode: ThemeMode) => {
      await updateConfig({ themeMode: mode });
    },
    [updateConfig],
  );

  const toggleLocalization = useCallback(
    async (enable: boolean) => {
      const prevConfigTranslation = config.translationEnabled;
      statusFingerprintRef.current = '';
      setStatus((prev) => ({
        ...prev,
        translationEnabled: enable,
        ...(enable
          ? prev.mode === 'paused'
            ? { mode: 'waiting' }
            : {}
          : prev.localizationState !== 'native_upstream'
          ? { localizationState: 'paused', mode: 'paused' }
          : {}),
      }));
      void updateConfig({ translationEnabled: enable });
      try {
        const res = await backendRequest<{ status?: LiveStatus }>({
          command: enable ? 'resume' : 'pause',
        });
        if (res?.status) mergePartialStatus(res.status);
        void fetchStatus({ includeAccounts: true });
      } catch (err) {
        statusFingerprintRef.current = '';
        void updateConfig({ translationEnabled: prevConfigTranslation ?? !enable });
        showToast(err instanceof Error ? err.message : String(err), true);
        void fetchStatus({ includeAccounts: true });
      }
    },
    [config.translationEnabled, fetchStatus, mergePartialStatus, showToast, updateConfig],
  );

  const toggleHud = useCallback(
    async (enable: boolean) => {
      const prevHudEnabled = config.hudEnabled;
      statusFingerprintRef.current = '';
      setStatus((prev) => ({ ...prev, hudEnabled: enable }));
      await updateConfig({ hudEnabled: enable });
      try {
        const res = await backendRequest<{ status?: LiveStatus }>({
          command: 'hud_set',
          enabled: enable,
        });
        if (res?.status) mergePartialStatus(res.status);
      } catch (err) {
        statusFingerprintRef.current = '';
        void updateConfig({ hudEnabled: prevHudEnabled });
        showToast(err instanceof Error ? err.message : String(err), true);
        void fetchStatus({ includeAccounts: true });
      }
    },
    [config.hudEnabled, fetchStatus, mergePartialStatus, showToast, updateConfig],
  );

  const sshWindowsCount = dashboard?.sshWindowsCount ?? status.sshWindowsCount ?? 0;
  const activeSshHosts = useMemo<string[]>(() => {
    const list = dashboard?.activeSshHosts ?? status.activeSshHosts;
    if (Array.isArray(list) && list.length > 0) return list;
    return sshEnvironments
      .filter((e) => (e.lifecycleState ?? e.state) === 'online' || e.online === true)
      .map((e) => String(e.hostLabel ?? e.host_label ?? e.label ?? e.environmentId ?? '').trim())
      .filter(Boolean);
  }, [dashboard?.activeSshHosts, sshEnvironments, status.activeSshHosts]);

  const askBackgroundExitConfirmation = useCallback(
    async (message: string, purpose: 'relaunch' | 'switch' | 'maintenance' = 'relaunch'): Promise<boolean> => {
      const confirmLabel =
        locale === 'en'
          ? purpose === 'switch'
            ? 'End Background & Switch'
            : purpose === 'maintenance'
            ? 'End Background & Continue'
            : 'End Background & Relaunch'
          : purpose === 'switch'
          ? '确认结束并切号'
          : purpose === 'maintenance'
          ? '确认结束并继续'
          : '确认结束并重启';
      return askConfirm({
        title:
          locale === 'en'
            ? 'Close Windowless Background Processes?'
            : '确认结束无界面后台进程？',
        body:
          message ||
          (locale === 'en'
            ? 'All visible Antigravity windows are closed, but windowless background/tray processes are still running. End them to continue, or click Cancel to quit manually from the system tray.'
            : 'Antigravity 的可见窗口已全部关闭，但仍有无界面后台/托盘进程驻留。是否确认结束这些无界面后台进程以继续？（也可点「取消」自行从系统托盘退出）'),
        confirmLabel,
        cancelLabel: t('common.cancel'),
        danger: true,
      });
    },
    [askConfirm, locale, t],
  );

  const closeAntigravitySafely = useCallback(
    async (
      timeoutMs = 15_000,
      purpose: 'switch' | 'maintenance' = 'maintenance',
      preConfirmedBackgroundExit = false,
    ): Promise<{ closed: boolean; reason?: string }> => {
      // Only when `preConfirmedBackgroundExit === true` (detachedOnly paths after explicit confirmation)
      // should detached background daemons (`language_server` / `sidecar`) be included in close candidates.
      let outcome = await quitAntigravityAndWait(timeoutMs, preConfirmedBackgroundExit, preConfirmedBackgroundExit);
      if (!outcome.closed && outcome.reason === 'background_resident' && !preConfirmedBackgroundExit) {
        const confirmed = await askBackgroundExitConfirmation('', purpose);
        if (!confirmed) {
          return { closed: false, reason: 'user_cancelled' };
        }
        outcome = await quitAntigravityAndWait(timeoutMs, true, false);
      }
      return { closed: outcome.closed, reason: outcome.reason };
    },
    [askBackgroundExitConfirmation],
  );

  const triggerSafeRelaunch = useCallback(async () => {
    if (relaunching) return;
    const hasSsh = sshWindowsCount > 0;
    const confirmed = await askConfirm({
      title: hasSsh ? t('ssh.relaunch.confirm_title') : t('assistant.safe_relaunch_title'),
      body: hasSsh
        ? `${t('assistant.safe_relaunch_body')}\n\n${t('ssh.relaunch.active_windows_warning', {
            count: sshWindowsCount,
            hosts: activeSshHosts.join(', ') || 'SSH',
          })}`
        : t('assistant.safe_relaunch_body'),
      confirmLabel: hasSsh ? t('ssh.relaunch.confirm_btn') : t('assistant.safe_relaunch_confirm'),
    });
    if (!confirmed) return;
    setRelaunching(true);
    try {
      // Step 1: Pure graceful close ONLY (never silently force-kills background processes).
      const first = await safeRelaunchAntigravity(false);
      if (first.needsBackgroundExitConfirmation) {
        const bgConfirmed = await askBackgroundExitConfirmation(first.message, 'relaunch');
        if (!bgConfirmed) {
          showToast(
            locale === 'en'
              ? 'Cancelled. You can quit Antigravity manually from the system tray.'
              : '已取消。您可自行从系统托盘退出 Antigravity 后重试。',
          );
          return;
        }
        const second = await safeRelaunchAntigravity(true);
        showToast(second.message, !second.ok);
      } else {
        showToast(first.message, !first.ok);
      }
      scheduleTimer(() => void refreshAll(true), 1200);
      // Re-inspect proxy running state after language_server finishes spawning
      scheduleTimer(() => void fetchProxy(true), 3600);
    } catch (err) {
      showToast(
        t('assistant.safe_relaunch_failed', {
          detail: err instanceof Error ? err.message : String(err),
        }),
        true,
      );
    } finally {
      setRelaunching(false);
    }
  }, [
    activeSshHosts,
    askBackgroundExitConfirmation,
    askConfirm,
    fetchProxy,
    locale,
    refreshAll,
    relaunching,
    scheduleTimer,
    showToast,
    sshWindowsCount,
    t,
  ]);

  const openAntigravity = useCallback(async () => {
    const needsProxyRelaunch =
      Boolean(proxyInfo?.effectiveUrl) &&
      (proxyInfo?.runningState === 'missing' || proxyInfo?.runningState === 'mismatch');
    if (status.mode === 'debug-port-missing' || needsProxyRelaunch) {
      await triggerSafeRelaunch();
      return;
    }
    try {
      await launchAntigravity();
      scheduleTimer(() => void fetchStatus(), 1500);
      scheduleTimer(() => void fetchProxy(true), 2500);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }, [fetchProxy, fetchStatus, proxyInfo?.effectiveUrl, proxyInfo?.runningState, scheduleTimer, showToast, status.mode, triggerSafeRelaunch]);

  const refreshAllQuotas = useCallback(async (opts?: { silent?: boolean; rethrow?: boolean }) => {
    if (quotaRefreshLockRef.current || quotaRefreshing || !reachable) {
      if (opts?.rethrow) {
        throw new Error(reachable ? t('assistant_account.refresh_in_progress') : t('assistant_account.service_not_ready'));
      }
      return;
    }
    const silent = Boolean(opts?.silent);
    const rethrow = Boolean(opts?.rethrow);
    quotaRefreshLockRef.current = true;
    setQuotaRefreshing(true);
    let taskFailureMessage = '';
    try {
      const start = await backendRequest<{ taskId?: string }>({ command: 'quota_refresh_start' });
      const taskId = typeof start?.taskId === 'string' ? start.taskId.trim() : '';
      if (taskId) {
        const outcome = await pollBackendTaskUntilDone({
          taskId,
          fetchTaskList: () =>
            backendRequest<{ tasks?: BackendTaskItem[] }>({ command: 'task_list' }).catch(() => null),
          isActive: () => mountedRef.current,
          timeoutMs: 60_000,
          pollIntervalMs: 450,
          maxMissingPolls: 5,
          messages: {
            incomplete: t('assistant.quota_refresh_incomplete'),
            partialFallback: t('assistant.quota_refresh_incomplete'),
            interruptedFallback: t('assistant.quota_refresh_incomplete'),
            missing: t('assistant.quota_refresh_incomplete'),
            timeout: t('assistant.quota_refresh_timeout'),
          },
        });
        if (outcome.status === 'succeeded') {
          if (!silent && outcome.message) showToast(outcome.message);
        } else if (outcome.status === 'partial' || outcome.status === 'failed' || outcome.status === 'missing' || outcome.status === 'timeout') {
          taskFailureMessage = outcome.message;
          if (!silent) showToast(taskFailureMessage, true);
        }
      } else {
        await backendRequest({ command: 'quota_refresh_all' });
      }
      if (mountedRef.current) {
        await Promise.all([fetchDashboard(true), fetchAccounts(), fetchAutoSwitch()]);
      }
      if (taskFailureMessage && rethrow) {
        throw new Error(taskFailureMessage);
      }
    } catch (err) {
      if (mountedRef.current && !silent) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
      if (rethrow) throw err;
    } finally {
      quotaRefreshLockRef.current = false;
      if (mountedRef.current) {
        setQuotaRefreshing(false);
      }
    }
  }, [fetchAccounts, fetchAutoSwitch, fetchDashboard, quotaRefreshing, reachable, showToast, t]);

  const refreshSingleAccountQuota = useCallback(
    async (id: string, opts?: { rethrow?: boolean }) => {
      if (!id || !reachable) {
        if (opts?.rethrow) {
          throw new Error(reachable ? t('assistant_account.invalid_id') : t('assistant_account.service_not_ready'));
        }
        return;
      }
      setRefreshingAccountIds((prev) => new Set(prev).add(id));
      try {
        const res = await backendRequest<{ message?: string; notice?: string; standbyDeferred?: boolean }>({
          command: 'quota_refresh',
          id,
        });
        const msg = res?.standbyDeferred ? (res.notice || res.message) : res?.message;
        if (msg) showToast(msg);
        await Promise.all([fetchDashboard(true), fetchAccounts()]);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
        if (opts?.rethrow) throw err;
      } finally {
        setRefreshingAccountIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }
    },
    [fetchAccounts, fetchDashboard, reachable, showToast, t],
  );

  const interactiveSwitchAccount = useCallback(
    async (acc: { id: string; email: string; name?: string }) => {
      if (!acc.id || switchingAccount || !reachable) return;
      setSwitchingAccount(true);
      try {
        const preflight = await backendRequest<SwitchPreflightReply>({
          command: 'account_switch_preflight',
          id: acc.id,
        });

        if (preflight?.insidersRunning) {
          showToast(t('assistant_account.insiders_running'), true);
          return;
        }

        let hasUiRunning = Boolean(
          preflight?.uiRunning ?? preflight?.stableRunning ?? preflight?.appRunning,
        );
        const detachedCount = Number(preflight?.detachedDaemonCount ?? 0);
        const detachedKinds = preflight?.detachedDaemonKinds ?? [];
        const detachedPids = preflight?.detachedDaemonPids ?? [];
        if (!hasUiRunning && detachedCount === 0 && (await getAntigravityRunning())) {
          hasUiRunning = true;
        }
        const needClose = hasUiRunning || detachedCount > 0;
        const detachedOnly = !hasUiRunning && detachedCount > 0;
        const kindsLabel = formatDetachedDaemonKinds(detachedKinds, t, locale);
        const busy = preflight?.hasRunningTask === true || preflight?.safe === false;
        const masked = Boolean(configRef.current.privacyMaskAccounts);
        const identity = displayAccountIdentity(acc.name, acc.email, locale, masked);
        const trimmedName = (acc.name ?? '').trim();
        const display =
          trimmedName && identity.email && trimmedName.toLowerCase() !== acc.email.trim().toLowerCase()
            ? locale === 'en'
              ? `${identity.name} (${identity.email})`
              : `${identity.name}（${identity.email}）`
            : identity.email || identity.name || t('assistant_account.target_fallback');

        const baseBody = detachedOnly
          ? busy
            ? t('assistant_account.switch_detached_busy_body', {
                count: detachedCount,
                kinds: kindsLabel,
              })
            : t('assistant_account.switch_detached_body', {
                count: detachedCount,
                kinds: kindsLabel,
              })
          : busy
          ? t('assistant_account.switch_busy_body')
          : hasUiRunning
          ? t('assistant_account.switch_ready_body')
          : t('assistant_account.switch_stopped_body');
        // VC-P2-39: Prefer authoritative preflight SSH counts/hosts over potentially stale context state
        const effectiveSshCount =
          typeof preflight?.activeSshWindowsCount === 'number'
            ? preflight.activeSshWindowsCount
            : sshWindowsCount;
        const effectiveSshHosts =
          Array.isArray(preflight?.activeSshHosts) && preflight.activeSshHosts.length > 0
            ? preflight.activeSshHosts
            : activeSshHosts;
        const bodyWithSsh =
          effectiveSshCount > 0
            ? `${baseBody}\n\n${t('ssh.preflight.active_windows_warning', {
                count: effectiveSshCount,
                hosts: effectiveSshHosts.join(', ') || 'SSH',
              })}`
            : baseBody;

        const confirmed = await askConfirm({
          title: t('assistant_account.switch_prompt_title', { display }),
          body: bodyWithSsh,
          confirmLabel: detachedOnly
            ? t('assistant_account.switch_detached_confirm')
            : busy
            ? t('assistant_account.switch_busy_confirm')
            : t('assistant_account.switch_confirm'),
          danger: busy || detachedOnly,
        });
        if (!confirmed) return;

        if (needClose) {
          const outcome = await closeAntigravitySafely(18_000, 'switch', detachedOnly);
          if (!outcome.closed) {
            if (outcome.reason === 'user_cancelled') {
              showToast(
                locale === 'en'
                  ? 'Cancelled. You can quit Antigravity manually from the system tray.'
                  : '已取消。您可自行从系统托盘退出 Antigravity 后重试。',
              );
              return;
            }
            showToast(
              outcome.reason === 'visible_window_open'
                ? locale === 'en'
                  ? 'Visible Antigravity windows are still open. Save and close them before switching accounts.'
                  : '检测到 Antigravity 仍有未关闭的可见窗口，请先保存并关闭后再切换账号。'
                : outcome.reason === 'uipi_access_denied'
                ? locale === 'en'
                  ? 'Antigravity is running elevated (administrator). Close it manually before switching accounts.'
                  : '检测到 Antigravity 以管理员权限运行，无法直接关闭。请先手动退出后再切换账号。'
                : detachedOnly
                ? t('assistant_account.detached_daemons_remaining', {
                    kinds: kindsLabel,
                    pids: detachedPids.join(', ') || '-',
                  })
                : t('assistant_account.quit_first'),
              true,
            );
            return;
          }
        }

        try {
          const switchRes = await backendRequest<{ message?: string }>({
            command: 'account_switch',
            id: acc.id,
            target: 'all',
            autoRefreshToken: true,
            ...(preflight?.preflightToken ? { preflightToken: preflight.preflightToken } : {}),
          });
          const maskedNow = Boolean(configRef.current.privacyMaskAccounts);
          const switchedMsg = switchRes?.message
            ? maskEmailsInText(switchRes.message, [acc.email], maskedNow)
            : t('assistant_account.switched_to', {
                email: displayAccountIdentity(acc.name, acc.email, locale, maskedNow).email || identity.name,
              });
          showToast(switchedMsg);
        } finally {
          if (hasUiRunning) {
            await launchAntigravity().catch((e) => {
              showToast(
                t('assistant.relaunch_failed', { detail: e instanceof Error ? e.message : String(e) }),
                true,
              );
            });
          }
        }

        await refreshAll(true);
      } catch (err) {
        showToast(
          t('assistant_account.switch_failed', {
            error: err instanceof Error ? err.message : String(err),
          }),
          true,
        );
      } finally {
        setSwitchingAccount(false);
      }
    },
    [activeSshHosts, askConfirm, closeAntigravitySafely, locale, reachable, refreshAll, showToast, sshWindowsCount, switchingAccount, t],
  );

  const reconnectBackend = useCallback(async () => {
    try {
      await restartBackend();
      await refreshAll(true);
      showToast(t('status.connected'));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }, [refreshAll, showToast, t]);

  const refreshAllRef = useRef(refreshAll);
  const fetchUsageRef = useRef(fetchUsage);
  const fetchMaintenanceScanRef = useRef(fetchMaintenanceScan);
  const showToastRef = useRef(showToast);
  const askBackgroundExitConfirmationRef = useRef(askBackgroundExitConfirmation);
  const scheduleTimerRef = useRef(scheduleTimer);
  const tRef = useRef(t);

  refreshAllRef.current = refreshAll;
  fetchUsageRef.current = fetchUsage;
  fetchMaintenanceScanRef.current = fetchMaintenanceScan;
  showToastRef.current = showToast;
  askBackgroundExitConfirmationRef.current = askBackgroundExitConfirmation;
  scheduleTimerRef.current = scheduleTimer;
  tRef.current = t;

  // Initial load & cross-window event sync (VC-P1-30)
  useEffect(() => {
    let mounted = true;
    (async () => {
      const bootRev = configRevisionRef.current;
      const [cfg, info] = await Promise.all([loadUiConfig(), getAppInfo()]);
      if (!mounted) return;
      if (configRevisionRef.current === bootRev) {
        configRef.current = cfg;
        setConfig(cfg);
      }
      setConfigLoaded(true);
      setAppInfo(info);
      const effectiveCfg = configRef.current;
      if (windowRole === 'main') {
        const nav = resolveMigratedNavigation(effectiveCfg);
        setActivePageState(nav.page);
        if (nav.migrated) {
          void updateConfig({
            lastPage: nav.lastPage,
            lastPageKey: nav.lastPageKey,
            navigationVersion: nav.navigationVersion,
          });
        }
      }
      await refreshAllRef.current(false, { includeProxy: windowRole === 'main', includeAppInfo: false });
      if (mounted && windowRole === 'main') {
        if (configRef.current.privacyMaskAccounts) {
          void backendRequest({ command: 'privacy_mask_set', enabled: true }).catch(() => {});
        }
        const langSetting = normalizeLanguageSetting(configRef.current.appLanguage);
        const expectedLocale = resolveLocale(langSetting);
        if (langSetting === 'system') {
          try {
            const st = await backendRequest<{ status?: LiveStatus }>({
              command: 'status',
              includeTasks: false,
              includeAccounts: false,
            });
            const backendLocale = (st?.status?.locale || '').trim();
            if (mounted && backendLocale && backendLocale !== expectedLocale) {
              const syncRes = await backendRequest<{ status?: LiveStatus }>({
                command: 'language_set',
                language: 'system',
                systemLocales: getSystemLocales(),
              });
              if (mounted && syncRes?.status) {
                setStatus((prev) => ({ ...prev, ...syncRes.status }));
              }
            }
          } catch {
            // Non-fatal: backend may still be starting or offline
          }
        }
      }
      // dashboard_summary.usage.periods 已回填今日用量，避免冷启动冗余二次拉取；
      // 维护磁盘扫描仅在主窗口按需执行（总览/设置页需要展示可清理容量），托盘窗口跳过以防双窗并发扫盘。
      const handlePostUpdateNotice = (notice: PostUpdateNotice | null | undefined) => {
        if (!mounted || !notice || postUpdateHandledRef.current) return;
        postUpdateHandledRef.current = true;
        const loc = resolveLocale(normalizeLanguageSetting(configRef.current.appLanguage));
        const tag = notice.version.startsWith('v') ? notice.version : `v${notice.version}`;
        if (notice.status === 'succeeded') {
          showToastRef.current(translate(loc, 'update.notice.succeeded', { tag }));
        } else if (notice.status === 'locked') {
          const msg = translate(loc, 'update.notice.locked', { tag });
          setActivePageState('about');
          setUpdateCheck({ status: 'failed', error: msg, checkedAt: Date.now() });
          showToastRef.current(msg, true);
        } else {
          const msg = translate(loc, 'update.notice.rolled_back', { tag });
          setActivePageState('about');
          setUpdateCheck({ status: 'failed', error: msg, checkedAt: Date.now() });
          showToastRef.current(msg, true);
        }
      };

      if (windowRole === 'main') {
        void fetchMaintenanceScanRef.current(7, false);
        void consumePostUpdateNotice()
          .then(handlePostUpdateNotice)
          .catch(() => {});
      }
    })();

    const unlisteners: Array<Promise<() => void>> = [
      listenEvent<PostUpdateNotice>('post-update-notice', (notice) => {
        if (!mounted || windowRole !== 'main' || !notice || postUpdateHandledRef.current) return;
        postUpdateHandledRef.current = true;
        const loc = resolveLocale(normalizeLanguageSetting(configRef.current.appLanguage));
        const tag = notice.version.startsWith('v') ? notice.version : `v${notice.version}`;
        if (notice.status === 'succeeded') {
          showToastRef.current(translate(loc, 'update.notice.succeeded', { tag }));
        } else if (notice.status === 'locked') {
          const msg = translate(loc, 'update.notice.locked', { tag });
          setActivePageState('about');
          setUpdateCheck({ status: 'failed', error: msg, checkedAt: Date.now() });
          showToastRef.current(msg, true);
        } else {
          const msg = translate(loc, 'update.notice.rolled_back', { tag });
          setActivePageState('about');
          setUpdateCheck({ status: 'failed', error: msg, checkedAt: Date.now() });
          showToastRef.current(msg, true);
        }
      }),
      listenEvent<UiConfig>('ui-config-changed', (nextCfg) => {
        if (!nextCfg || typeof nextCfg !== 'object' || typeof nextCfg.schema !== 'number') {
          return;
        }
        configRevisionRef.current += 1;
        configRef.current = nextCfg;
        setConfig(nextCfg);
      }),
      listenEvent<{ privacyMaskAccounts?: boolean }>('ui-privacy-mask-session', (payload) => {
        if (!payload || typeof payload.privacyMaskAccounts !== 'boolean') {
          return;
        }
        configRevisionRef.current += 1;
        const nextCfg: UiConfig = {
          ...configRef.current,
          privacyMaskAccounts: payload.privacyMaskAccounts,
        };
        configRef.current = nextCfg;
        setConfig(nextCfg);
      }),
      listenEvent<string>('navigate-page', (page) => {
        if (PAGE_INDEX_MAP.includes(page as PageKey)) {
          setActivePageState(page as PageKey);
        }
      }),
      listenEvent<{ command?: string } | string | null>('backend-data-changed', (payload) => {
        const cmd = typeof payload === 'string' ? payload : payload?.command ?? '';
        if (cmd === 'pause' || cmd === 'resume') {
          void loadUiConfig()
            .then((nextCfg) => {
              if (!mounted) return;
              configRef.current = nextCfg;
              setConfig(nextCfg);
            })
            .catch(() => {});
        }
        const invalidateUsage =
          !cmd ||
          cmd.startsWith('pricing_sync') ||
          cmd.startsWith('usage_revalue') ||
          cmd.startsWith('maintenance_') ||
          cmd === 'remote_quota_refresh' ||
          cmd.startsWith('account_');
        if (invalidateUsage) {
          usageCacheCoordinatorRef.current.invalidate();
        }
        // 隐藏窗口仅记录脏位，待恢复可见或展开托盘时统一增量刷新，避免隐藏双窗并发 IPC 风暴
        if (document.visibilityState !== 'visible') {
          hiddenDirtyRef.current.needsRefreshAll = true;
          if (invalidateUsage) hiddenDirtyRef.current.needsUsageToday = true;
          if (cmd.startsWith('maintenance_')) hiddenDirtyRef.current.needsMaintenance = true;
          return;
        }
        void refreshAllRef.current(false, { includeProxy: cmd.startsWith('proxy_') });
        if (invalidateUsage) {
          void fetchUsageRef.current('today', false);
        }
        if (cmd.startsWith('maintenance_')) {
          void fetchMaintenanceScanRef.current(7, false);
        }
      }),
      listenEvent<{ message: string; error?: boolean }>('toast-message', (msg) => {
        showToastRef.current(msg.message, Boolean(msg.error));
      }),
      listenEvent<{ message?: string }>('confirm-background-relaunch', (payload) => {
        if (windowRole !== 'main') return;
        void (async () => {
          const ok = await askBackgroundExitConfirmationRef.current(payload?.message ?? '', 'relaunch');
          if (!ok) return;
          setRelaunching(true);
          try {
            const res = await safeRelaunchAntigravity(true);
            showToastRef.current(res.message, !res.ok);
            scheduleTimerRef.current(() => void refreshAllRef.current(true), 1200);
          } catch (err) {
            showToastRef.current(
              tRef.current('assistant.safe_relaunch_failed', {
                detail: err instanceof Error ? err.message : String(err),
              }),
              true,
            );
          } finally {
            setRelaunching(false);
          }
        })();
      }),
      listenEvent<void>('tray-opened', () => {
        if (windowRole === 'tray') {
          if (wakeTrayPollingRef.current) {
            wakeTrayPollingRef.current();
          } else {
            const runUsage = hiddenDirtyRef.current.needsUsageToday;
            hiddenDirtyRef.current.needsRefreshAll = false;
            hiddenDirtyRef.current.needsUsageToday = false;
            void refreshAllRef.current(false, { includeProxy: false, includeAppInfo: false });
            if (runUsage) void fetchUsageRef.current('today', false);
          }
        }
      }),
    ];

    return () => {
      mounted = false;
      for (const p of unlisteners) {
        void p.then((fn) => fn());
      }
    };
  }, [windowRole]);

  // VC-P1-31 & P1-10: Visibility-aware single-flight status & data polling (visible 4s, hidden main 15s, hidden tray paused)
  useEffect(() => {
    let statusTimer = 0;
    let dataTimer = 0;
    let active = true;
    let pollGeneration = 0;
    let pollInFlight = false;
    let pendingTrailingWake: null | 'status' | 'refreshAll' = null;

    const clearStatusTimer = () => {
      if (statusTimer) {
        window.clearTimeout(statusTimer);
        statusTimer = 0;
      }
    };

    const clearDataTimer = () => {
      if (dataTimer) {
        window.clearInterval(dataTimer);
        dataTimer = 0;
      }
    };

    const startDataTimerIfVisible = () => {
      clearDataTimer();
      if (!active || document.visibilityState !== 'visible') return;
      // 定期数据刷新不再每 20s 轮询 proxy_get（避免每 20s 派生 win-helper.exe），代理状态改为设置页/启动前按需探测
      dataTimer = window.setInterval(() => {
        if (!active || document.visibilityState !== 'visible') {
          clearDataTimer();
          return;
        }
        void fetchDashboard(false);
        void fetchAccounts();
        void fetchAutoSwitch();
      }, 20_000);
    };

    const runSingleFlightPoll = (gen: number, kind: 'status' | 'refreshAll', includeAccounts: boolean) => {
      if (!active || gen !== pollGeneration) return;
      if (pollInFlight) {
        // Coalesce concurrent visibility / tray-open wakes into one trailing refresh.
        if (pendingTrailingWake !== 'refreshAll') {
          pendingTrailingWake = kind;
        }
        return;
      }
      pollInFlight = true;
      const task =
        kind === 'refreshAll'
          ? refreshAllRef.current(false, { includeProxy: false, includeAppInfo: false })
          : fetchStatus({ includeAccounts });
      void task.finally(() => {
        pollInFlight = false;
        if (!active) return;
        const trailing = pendingTrailingWake;
        pendingTrailingWake = null;
        if (trailing) {
          const nextGen = pollGeneration;
          const stillVisible = document.visibilityState === 'visible';
          if (!stillVisible && trailing === 'refreshAll') {
            scheduleNextStatus(nextGen);
            return;
          }
          runSingleFlightPoll(nextGen, trailing, stillVisible);
          return;
        }
        scheduleNextStatus(gen);
      });
    };

    const scheduleNextStatus = (gen: number) => {
      if (!active || gen !== pollGeneration) return;
      clearStatusTimer();
      const visible = document.visibilityState === 'visible';
      if (!visible && windowRole === 'tray') {
        return; // Hidden tray pauses polling; wakes via visibilitychange / tray-opened
      }
      const delay = visible ? 4000 : 15_000;
      statusTimer = window.setTimeout(() => {
        statusTimer = 0;
        if (!active || gen !== pollGeneration) return;
        const stillVisible = document.visibilityState === 'visible';
        if (stillVisible || windowRole === 'main') {
          runSingleFlightPoll(gen, 'status', stillVisible);
        } else {
          scheduleNextStatus(gen);
        }
      }, delay);
    };

    const onVisibilityChange = () => {
      const gen = ++pollGeneration;
      clearStatusTimer();
      if (document.visibilityState === 'visible') {
        startDataTimerIfVisible();
        const dirty = hiddenDirtyRef.current;
        if (dirty.needsRefreshAll || dirty.needsUsageToday || dirty.needsMaintenance) {
          const runUsage = dirty.needsUsageToday;
          const runMaint = dirty.needsMaintenance;
          dirty.needsRefreshAll = false;
          dirty.needsUsageToday = false;
          dirty.needsMaintenance = false;
          runSingleFlightPoll(gen, 'refreshAll', true);
          if (runUsage) void fetchUsageRef.current('today', false);
          if (runMaint) void fetchMaintenanceScanRef.current(7, false);
        } else {
          runSingleFlightPoll(gen, 'status', true);
        }
      } else {
        clearDataTimer();
        scheduleNextStatus(gen);
      }
    };

    wakeTrayPollingRef.current = () => {
      if (!active) return;
      const gen = ++pollGeneration;
      clearStatusTimer();
      startDataTimerIfVisible();
      const dirty = hiddenDirtyRef.current;
      const runUsage = dirty.needsUsageToday;
      const runMaint = dirty.needsMaintenance;
      dirty.needsRefreshAll = false;
      dirty.needsUsageToday = false;
      dirty.needsMaintenance = false;
      runSingleFlightPoll(gen, 'refreshAll', true);
      if (runUsage) void fetchUsageRef.current('today', false);
      if (runMaint) void fetchMaintenanceScanRef.current(7, false);
    };

    const initialGen = ++pollGeneration;
    scheduleNextStatus(initialGen);
    startDataTimerIfVisible();
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      active = false;
      pollGeneration += 1;
      wakeTrayPollingRef.current = null;
      clearStatusTimer();
      clearDataTimer();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [fetchAccounts, fetchAutoSwitch, fetchDashboard, fetchStatus, windowRole]);

  // Global keyboard shortcut: Ctrl+Shift+M (or Cmd+Shift+M) toggles privacy masking
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'm') {
        const target = e.target as HTMLElement | null;
        const tag = target?.tagName;
        if (
          target?.isContentEditable ||
          tag === 'INPUT' ||
          tag === 'TEXTAREA' ||
          tag === 'SELECT'
        ) {
          return;
        }
        e.preventDefault();
        void updateConfig({ privacyMaskAccounts: !configRef.current.privacyMaskAccounts });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [updateConfig]);

  // VC-P1-31: Scheduled periodic quota refresh via stable ref + timestamp freshness guard against backend timer collision
  const refreshAllQuotasRef = useRef(refreshAllQuotas);
  refreshAllQuotasRef.current = refreshAllQuotas;
  const accountsRef = useRef(accounts);
  accountsRef.current = accounts;
  const switchingAccountRef = useRef(switchingAccount);
  switchingAccountRef.current = switchingAccount;

  useEffect(() => {
    const allowedIntervals = [5, 10, 15, 30, 60];
    const mins = config.quotaRefreshMinutes;
    if (!allowedIntervals.includes(mins) || windowRole !== 'main' || !reachable) return;
    const intervalMs = mins * 60_000;
    const guardThresholdMs = Math.max(60_000, intervalMs - 60_000);
    const id = window.setInterval(() => {
      if (quotaRefreshLockRef.current || switchingAccountRef.current) return;
      const eligible = accountsRef.current.filter((a) => {
        if (a.disabled || a.validation_blocked) return false;
        if (a.credentialReadiness?.state === 'needs_authorization') return false;
        const standbyMode = a.standbyRefreshStatus?.mode;
        if (standbyMode === 'snapshot_cooling' || standbyMode === 'snapshot_cooldown_elapsed') {
          return false;
        }
        return true;
      });
      if (eligible.length === 0) return;
      let oldestMs = Number.POSITIVE_INFINITY;
      let allHaveTimestamp = true;
      for (const acc of eligible) {
        const rawTs = Number(
          acc.persisted_quota_last_updated ??
            (acc.quota as { last_updated?: number } | null)?.last_updated ??
            acc.quota_last_updated ??
            acc.quotaLastUpdated ??
            0,
        );
        if (!Number.isFinite(rawTs) || rawTs <= 0) {
          allHaveTimestamp = false;
          break;
        }
        const ms = rawTs < 10_000_000_000 ? rawTs * 1000 : rawTs;
        if (ms < oldestMs) oldestMs = ms;
      }
      // Backend already runs its own periodic quota refresh; skip if all eligible accounts are fresh
      if (allHaveTimestamp && oldestMs < Number.POSITIVE_INFINITY && Date.now() - oldestMs < guardThresholdMs) {
        return;
      }
      void refreshAllQuotasRef.current({ silent: true });
    }, intervalMs);
    return () => window.clearInterval(id);
  }, [config.quotaRefreshMinutes, reachable, windowRole]);

  // VC-P1-29: Controlled 24h auto update check driven by config.autoUpdateEnabled
  const checkForUpdatesRef = useRef(checkForUpdates);
  checkForUpdatesRef.current = checkForUpdates;
  useEffect(() => {
    if (windowRole !== 'main' || !configLoaded || !config.autoUpdateEnabled || !reachable) return;
    const DAY_MS = 24 * 60 * 60 * 1000;
    const maybeCheck = () => {
      try {
        const lastRaw = localStorage.getItem('gb.lastUpdateCheckAt');
        const last = lastRaw ? Number(lastRaw) : 0;
        if (Number.isFinite(last) && last > 0 && Date.now() - last < DAY_MS) {
          return;
        }
        const retryAtRaw = localStorage.getItem('gb.updateCheckRetryAt');
        const retryAt = retryAtRaw ? Number(retryAtRaw) : 0;
        if (Number.isFinite(retryAt) && retryAt > Date.now()) {
          return;
        }
      } catch {
        // Proceed if storage unavailable
      }
      void checkForUpdatesRef.current({ silent: true });
    };
    const bootTimer = window.setTimeout(maybeCheck, 5000);
    const hourlyTimer = window.setInterval(maybeCheck, 60 * 60 * 1000);
    return () => {
      window.clearTimeout(bootTimer);
      window.clearInterval(hourlyTimer);
    };
  }, [windowRole, configLoaded, config.autoUpdateEnabled, reachable]);

  const activeAccountId = useMemo(() => {
    const liveEmail = (status.liveAccountEmail ?? '').trim().toLowerCase();
    if (liveEmail) {
      const matched = accounts.find((a) => a.email.toLowerCase() === liveEmail);
      if (matched) return matched.id;
    }
    return accountsPayload?.activeId ?? accountsPayload?.currentAccountId ?? '';
  }, [accounts, accountsPayload, status.liveAccountEmail]);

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
