import {
  useEffect,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import {
  getSystemLocales,
  normalizeLanguageSetting,
  resolveLocale,
  translate,
} from '../lib/i18n';
import { PAGE_INDEX_MAP, resolveMigratedNavigation } from '../lib/navigation';
import {
  backendRequest,
  consumePostUpdateNotice,
  getAppInfo,
  listenEvent,
  loadUiConfig,
  safeRelaunchAntigravity,
} from '../lib/tauri';
import type {
  AccountRecord,
  AppInfo,
  DashboardSummaryReply,
  LiveStatus,
  MaintenanceScanReply,
  PageKey,
  PostUpdateNotice,
  UiConfig,
} from '../lib/types';
import type { UsageCacheCoordinator } from '../lib/usage-cache-state';
import type { AppContextValue, UpdateCheckState } from './app-context-types';

export interface UseAppLifecycleParams {
  windowRole: 'main' | 'tray';
  config: UiConfig;
  configLoaded: boolean;
  reachable: boolean;
  accounts: AccountRecord[];
  switchingAccount: boolean;
  configRef: MutableRefObject<UiConfig>;
  configRevisionRef: MutableRefObject<number>;
  postUpdateHandledRef: MutableRefObject<boolean>;
  quotaRefreshLockRef: MutableRefObject<boolean>;
  usageCacheCoordinatorRef: MutableRefObject<UsageCacheCoordinator>;
  setConfig: Dispatch<SetStateAction<UiConfig>>;
  setConfigLoaded: Dispatch<SetStateAction<boolean>>;
  setAppInfo: Dispatch<SetStateAction<AppInfo | null>>;
  setActivePageState: Dispatch<SetStateAction<PageKey>>;
  setStatus: Dispatch<SetStateAction<LiveStatus>>;
  setUpdateCheck: Dispatch<SetStateAction<UpdateCheckState>>;
  setRelaunching: Dispatch<SetStateAction<boolean>>;
  updateConfig: (patch: Partial<UiConfig>) => Promise<void>;
  fetchStatus: (opts?: { includeAccounts?: boolean }) => Promise<boolean>;
  fetchDashboard: (force?: boolean) => Promise<DashboardSummaryReply | null>;
  fetchAccounts: () => Promise<void>;
  fetchAutoSwitch: () => Promise<void>;
  fetchUsage: AppContextValue['fetchUsage'];
  fetchMaintenanceScan: (retentionDays?: number, force?: boolean) => Promise<MaintenanceScanReply | null>;
  refreshAll: (
    force?: boolean,
    opts?: { includeMaintenance?: boolean; includeProxy?: boolean; includeAppInfo?: boolean },
  ) => Promise<boolean | void>;
  refreshAllQuotas: (opts?: { silent?: boolean; rethrow?: boolean }) => Promise<void>;
  showToast: (message: string, error?: boolean) => void;
  askBackgroundExitConfirmation: (
    message: string,
    purpose?: 'switch' | 'relaunch' | 'maintenance',
  ) => Promise<boolean>;
  scheduleTimer: (fn: () => void, ms: number) => number;
  t: (key: string, params?: Record<string, string | number>) => string;
}

export function useAppLifecycle({
  windowRole,
  config,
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
}: UseAppLifecycleParams) {
  const wakeTrayPollingRef = useRef<(() => void) | null>(null);
  const hiddenDirtyRef = useRef<{
    needsRefreshAll: boolean;
    needsUsageToday: boolean;
    needsMaintenance: boolean;
  }>({ needsRefreshAll: false, needsUsageToday: false, needsMaintenance: false });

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
      const [cfg, info] = await Promise.all([
        loadUiConfig().catch(() => configRef.current),
        getAppInfo().catch(() => null),
      ]);
      if (!mounted) return;
      if (configRevisionRef.current === bootRev && cfg) {
        configRef.current = cfg;
        setConfig(cfg);
      }
      setConfigLoaded(true);
      if (info) {
        setAppInfo(info);
      }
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
        void consumePostUpdateNotice().catch(() => {});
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
        if (!mounted || !nextCfg || typeof nextCfg !== 'object' || typeof nextCfg.schema !== 'number') {
          return;
        }
        configRevisionRef.current += 1;
        configRef.current = nextCfg;
        setConfig(nextCfg);
      }),
      listenEvent<{ privacyMaskAccounts?: boolean }>('ui-privacy-mask-session', (payload) => {
        if (!mounted || !payload || typeof payload.privacyMaskAccounts !== 'boolean') {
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
        if (!mounted) return;
        if (PAGE_INDEX_MAP.includes(page as PageKey)) {
          setActivePageState(page as PageKey);
        }
      }),
      listenEvent<{ command?: string } | string | null>('backend-data-changed', (payload) => {
        if (!mounted) return;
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
        if (!mounted) return;
        showToastRef.current(msg.message, Boolean(msg.error));
      }),
      listenEvent<{ message?: string }>('confirm-background-relaunch', (payload) => {
        if (!mounted || windowRole !== 'main') return;
        void (async () => {
          const ok = await askBackgroundExitConfirmationRef.current(payload?.message ?? '', 'relaunch');
          if (!ok || !mounted) return;
          setRelaunching(true);
          try {
            const res = await safeRelaunchAntigravity(true);
            if (!mounted) return;
            showToastRef.current(res.message, !res.ok);
            scheduleTimerRef.current(() => void refreshAllRef.current(true), 1200);
          } catch (err) {
            if (!mounted) return;
            showToastRef.current(
              tRef.current('assistant.safe_relaunch_failed', {
                detail: err instanceof Error ? err.message : String(err),
              }),
              true,
            );
          } finally {
            if (mounted) setRelaunching(false);
          }
        })();
      }),
      listenEvent<void>('tray-opened', () => {
        if (!mounted) return;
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
        void p.then((fn) => fn()).catch(() => {});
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
      // 定期数据刷新不再每 20s 轮询 proxy_get（避免派生 win-helper.exe），配合 ETag 放宽至 45s 稳态兜底
      dataTimer = window.setInterval(() => {
        if (!active || document.visibilityState !== 'visible') {
          clearDataTimer();
          return;
        }
        void fetchDashboard(false);
        void fetchAccounts();
        void fetchAutoSwitch();
      }, 45_000);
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
      const delay = visible ? 12_000 : 45_000;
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
    const guardThresholdMs = Math.max(30_000, intervalMs - 30_000);
    const id = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      if (quotaRefreshLockRef.current || switchingAccountRef.current) return;
      const eligible = accountsRef.current.filter((a) => {
        if (a.disabled || a.validation_blocked) return false;
        if (a.credentialReadiness?.state === 'needs_authorization') return false;
        const standbyMode = a.standbyRefreshStatus?.mode;
        if (standbyMode && standbyMode !== 'live_active') {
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
}
