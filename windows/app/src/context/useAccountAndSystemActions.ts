import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import {
  displayAccountIdentity,
  formatDetachedDaemonKinds,
  maskEmailsInText,
} from '../lib/format';
import { getSystemLocales, normalizeLanguageSetting, resolveLocale, type ResolvedLocale } from '../lib/i18n';
import { cleanSshHostLabel, displaySshHostLabel } from '../lib/ssh';
import {
  classifyCloseAntigravityFailure,
  inspectAntigravityProcessState,
} from '../lib/process-preflight';
import { pollBackendTaskUntilDone, type BackendTaskItem } from '../lib/task-polling';
import {
  backendRequest,
  backendRequestRaw,
  getAppInfo,
  launchAntigravity,
  quitAntigravityAndWait,
  restartBackend,
  safeRelaunchAntigravity,
  syncTrayLanguage,
} from '../lib/tauri';
import type {
  AccountRecord,
  AppInfo,
  DashboardSummaryReply,
  EnvironmentNode,
  LanguageSetting,
  LiveStatus,
  ProxyInfo,
  ProxyMode,
  ThemeMode,
  UiConfig,
} from '../lib/types';
import type { AppContextValue, ConfirmDialogState } from './app-context-types';
import {
  beginHudToggle,
  createHudToggleGuardState,
  settleHudToggleFailure,
  settleHudToggleSuccess,
} from './hud-toggle-guard';
import {
  beginLanguageSwitch,
  createLanguageSwitchGuardState,
  settleLanguageSwitchFailure,
  settleLanguageSwitchSuccess,
} from './language-switch-guard';

export interface UseAccountAndSystemActionsParams {
  windowRole: 'main' | 'tray';
  locale: ResolvedLocale;
  config: UiConfig;
  reachable: boolean;
  status: LiveStatus;
  dashboard: DashboardSummaryReply | null;
  proxyInfo: ProxyInfo | null;
  accounts: AccountRecord[];
  sshEnvironments: EnvironmentNode[];
  configRef: MutableRefObject<UiConfig>;
  mountedRef: MutableRefObject<boolean>;
  statusFingerprintRef: MutableRefObject<string>;
  remoteSyncRevisionRef: MutableRefObject<string | number>;
  t: (key: string, params?: Record<string, string | number>) => string;
  showToast: (message: string, error?: boolean) => void;
  askConfirm: (dialog: Omit<ConfirmDialogState, 'resolve'>) => Promise<boolean>;
  scheduleTimer: (fn: () => void, ms: number) => number;
  updateConfig: (patch: Partial<UiConfig>) => Promise<void>;
  setStatus: Dispatch<SetStateAction<LiveStatus>>;
  setAppInfo: Dispatch<SetStateAction<AppInfo | null>>;
  mergePartialStatus: (patch: Partial<LiveStatus>) => void;
  setProxyInfo: Dispatch<SetStateAction<ProxyInfo | null>>;
  fetchStatus: (opts?: { includeAccounts?: boolean }) => Promise<boolean>;
  fetchDashboard: (force?: boolean) => Promise<DashboardSummaryReply | null>;
  fetchAccounts: () => Promise<void>;
  fetchAutoSwitch: () => Promise<void>;
  fetchUsage: AppContextValue['fetchUsage'];
  fetchProxy: (force?: boolean) => Promise<ProxyInfo | null>;
}

export function useAccountAndSystemActions({
  windowRole,
  locale,
  reachable,
  status,
  dashboard,
  proxyInfo,
  sshEnvironments,
  configRef,
  mountedRef,
  statusFingerprintRef,
  t,
  showToast,
  askConfirm,
  scheduleTimer,
  updateConfig,
  setAppInfo,
  mergePartialStatus,
  setProxyInfo,
  fetchStatus,
  fetchDashboard,
  fetchAccounts,
  fetchAutoSwitch,
  fetchProxy,
}: UseAccountAndSystemActionsParams) {
  const [remoteSyncing, setRemoteSyncing] = useState(false);
  const [quotaRefreshing, setQuotaRefreshing] = useState(false);
  const [refreshingAccountIds, setRefreshingAccountIds] = useState<Set<string>>(new Set());
  const [relaunching, setRelaunching] = useState(false);
  const [switchingAccount, setSwitchingAccount] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const reconnectingRef = useRef(false);
  const quotaRefreshLockRef = useRef(false);
  const remoteSyncingRef = useRef(false);
  const relaunchingRef = useRef(false);
  const switchingAccountRef = useRef(false);
  const hudGuardRef = useRef(createHudToggleGuardState());
  const statusRef = useRef(status);
  statusRef.current = status;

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
    async (force = false, opts?: { includeProxy?: boolean; includeAppInfo?: boolean }): Promise<boolean> => {
      const ok = await fetchStatus({ includeAccounts: true });
      if (!ok) return false;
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
      return true;
    },
    [fetchAccounts, fetchAutoSwitch, fetchDashboard, fetchProxy, fetchStatus, windowRole],
  );

  const refreshRemoteEnvironments = useCallback(
    async (environmentId?: string, opts?: { rethrow?: boolean }) => {
      if (remoteSyncingRef.current || remoteSyncing || !reachable) {
        if (opts?.rethrow) {
          throw new Error(reachable ? t('assistant_account.refresh_in_progress') : t('assistant_account.service_not_ready'));
        }
        return;
      }
      remoteSyncingRef.current = true;
      setRemoteSyncing(true);
      try {
        await backendRequest({
          command: 'remote_quota_refresh',
          ...(environmentId && environmentId !== 'all' && environmentId !== 'local'
            ? { environmentId }
            : {}),
        });
        await Promise.all([fetchStatus(), fetchDashboard(true), fetchAccounts()]);
        showToast(t('ssh.sync.synced_toast'));
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
        if (opts?.rethrow) throw err;
      } finally {
        remoteSyncingRef.current = false;
        if (mountedRef.current) setRemoteSyncing(false);
      }
    },
    [fetchAccounts, fetchDashboard, fetchStatus, locale, reachable, remoteSyncing, showToast, t],
  );

  const languageGuardRef = useRef(createLanguageSwitchGuardState());

  const setLanguage = useCallback(
    async (lang: LanguageSetting) => {
      const begun = beginLanguageSwitch(languageGuardRef.current, configRef.current.appLanguage);
      languageGuardRef.current = begun.next;
      const { seq } = begun;
      await updateConfig({ appLanguage: lang });
      if (!mountedRef.current || seq !== languageGuardRef.current.seq) return;
      try {
        const res = await backendRequest<{ status?: LiveStatus }>({
          command: 'language_set',
          language: lang,
          systemLocales: getSystemLocales(),
        });
        if (!mountedRef.current) return;
        const settled = settleLanguageSwitchSuccess(languageGuardRef.current, seq);
        languageGuardRef.current = settled.next;
        if (settled.stale) return;
        if (res?.status) mergePartialStatus(res.status);
        void fetchDashboard(true);
        void fetchAccounts();
      } catch (err) {
        if (!mountedRef.current) return;
        const settled = settleLanguageSwitchFailure(languageGuardRef.current, seq);
        languageGuardRef.current = settled.next;
        if (settled.stale) return;
        statusFingerprintRef.current = '';
        if (settled.rollbackTo !== null) {
          await updateConfig({ appLanguage: settled.rollbackTo });
          if (windowRole === 'tray') {
            void syncTrayLanguage(resolveLocale(normalizeLanguageSetting(settled.rollbackTo)) === 'en');
          }
        }
        showToast(err instanceof Error ? err.message : String(err), true);
        void fetchStatus({ includeAccounts: true });
      }
    },
    [
      configRef,
      fetchAccounts,
      fetchDashboard,
      fetchStatus,
      mergePartialStatus,
      mountedRef,
      showToast,
      statusFingerprintRef,
      updateConfig,
      windowRole,
    ],
  );

  const setThemeMode = useCallback(
    async (mode: ThemeMode) => {
      await updateConfig({ themeMode: mode });
    },
    [updateConfig],
  );

  const toggleHud = useCallback(
    async (enable: boolean) => {
      const currentHud = statusRef.current.hudEnabled ?? configRef.current.hudEnabled;
      const { seq, next } = beginHudToggle(hudGuardRef.current, currentHud);
      hudGuardRef.current = next;
      mergePartialStatus({ hudEnabled: enable });
      await updateConfig({ hudEnabled: enable });
      try {
        const res = await backendRequest<{ status?: LiveStatus }>({
          command: 'hud_set',
          enabled: enable,
        });
        const settled = settleHudToggleSuccess(hudGuardRef.current, seq);
        hudGuardRef.current = settled.next;
        if (settled.stale || !mountedRef.current) return;
        if (res?.status) mergePartialStatus(res.status);
      } catch (err) {
        const settled = settleHudToggleFailure(hudGuardRef.current, seq);
        hudGuardRef.current = settled.next;
        if (settled.stale || !mountedRef.current) return;
        if (settled.rollbackTo !== null) {
          mergePartialStatus({ hudEnabled: settled.rollbackTo });
          void updateConfig({ hudEnabled: settled.rollbackTo });
        }
        showToast(err instanceof Error ? err.message : String(err), true);
        void fetchStatus({ includeAccounts: true });
      }
    },
    [configRef, fetchStatus, mergePartialStatus, mountedRef, showToast, updateConfig],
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
        purpose === 'switch'
          ? t('assistant.win_close.bg_confirm_switch')
          : purpose === 'maintenance'
          ? t('assistant.win_close.bg_confirm_continue')
          : t('assistant.win_close.bg_confirm_relaunch');
      return askConfirm({
        title: t('assistant.win_close.bg_confirm_title'),
        body: message || t('assistant.win_close.bg_confirm_body'),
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

  const formatSshHostsForConfirm = useCallback(
    (hosts: string[], masked: boolean): string => {
      if (!hosts.length) return 'SSH';
      const fallback = t('ssh.remote_fallback');
      const seen = new Set<string>();
      const mapped: string[] = [];
      for (const rawHost of hosts) {
        const trimmed = String(rawHost ?? '').trim();
        if (!trimmed) continue;
        const cleanedLower = cleanSshHostLabel(trimmed, '').toLowerCase();
        const matchedEnv = sshEnvironments.find((e) => {
          const envId = String(e.environmentId ?? e.id ?? e.remoteKey ?? '').trim();
          const envHost = String(e.hostLabel ?? e.host_label ?? e.label ?? '').trim();
          return (
            (envId && envId.toLowerCase() === trimmed.toLowerCase()) ||
            (envHost && cleanSshHostLabel(envHost, '').toLowerCase() === cleanedLower)
          );
        });
        const matchedEnvId = matchedEnv
          ? String(matchedEnv.environmentId ?? matchedEnv.id ?? matchedEnv.remoteKey ?? '').trim() || undefined
          : undefined;
        const label = displaySshHostLabel(trimmed, matchedEnvId, masked, locale, fallback);
        if (label && !seen.has(label)) {
          seen.add(label);
          mapped.push(label);
        }
      }
      const sep = locale === 'en' ? ', ' : '、';
      return mapped.length > 0 ? mapped.join(sep) : 'SSH';
    },
    [locale, sshEnvironments, t],
  );

  const triggerSafeRelaunch = useCallback(async (): Promise<boolean> => {
    if (relaunchingRef.current || relaunching) return false;
    relaunchingRef.current = true;
    try {
      const hasSsh = sshWindowsCount > 0;
      const masked = Boolean(configRef.current.privacyMaskAccounts);
      const hostsSummary = formatSshHostsForConfirm(activeSshHosts, masked);
      const confirmed = await askConfirm({
        title: hasSsh ? t('ssh.relaunch.confirm_title') : t('assistant.safe_relaunch_title'),
        body: hasSsh
          ? `${t('assistant.safe_relaunch_body')}\n\n${t('ssh.relaunch.active_windows_warning', {
              count: sshWindowsCount,
              hosts: hostsSummary,
            })}`
          : t('assistant.safe_relaunch_body'),
        confirmLabel: hasSsh ? t('ssh.relaunch.confirm_btn') : t('assistant.safe_relaunch_confirm'),
      });
      if (!confirmed) return false;
      setRelaunching(true);
      // Step 1: Pure graceful close ONLY (never silently force-kills background processes).
      const first = await safeRelaunchAntigravity(false);
      let relaunchedOk = first.ok;
      if (first.needsBackgroundExitConfirmation) {
        const bgConfirmed = await askBackgroundExitConfirmation(first.message, 'relaunch');
        if (!bgConfirmed) {
          showToast(t('assistant.win_close.cancelled_toast'));
          return false;
        }
        const second = await safeRelaunchAntigravity(true);
        relaunchedOk = second.ok;
        showToast(second.message, !second.ok);
      } else {
        showToast(first.message, !first.ok);
      }
      scheduleTimer(() => void refreshAll(true), 1200);
      // Re-inspect proxy running state after language_server finishes spawning
      scheduleTimer(() => void fetchProxy(true), 3600);
      return relaunchedOk;
    } catch (err) {
      showToast(
        t('assistant.safe_relaunch_failed', {
          detail: err instanceof Error ? err.message : String(err),
        }),
        true,
      );
      return false;
    } finally {
      relaunchingRef.current = false;
      if (mountedRef.current) setRelaunching(false);
    }
  }, [
    activeSshHosts,
    askBackgroundExitConfirmation,
    askConfirm,
    fetchProxy,
    formatSshHostsForConfirm,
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
        const res = await backendRequestRaw<{
          ok?: boolean;
          error?: string;
          message?: string;
          partial?: boolean;
          failures?: Array<{ email?: string; error?: string }>;
        }>({ command: 'quota_refresh_all' });
        if (res?.ok !== true) {
          const firstFailure = Array.isArray(res?.failures)
            ? res.failures.find((f) => typeof f?.error === 'string' && f.error.trim())?.error?.trim()
            : undefined;
          taskFailureMessage =
            (typeof res?.error === 'string' && res.error.trim()) ||
            (typeof res?.message === 'string' && res.message.trim()) ||
            firstFailure ||
            t('assistant.quota_refresh_incomplete');
          if (!silent) showToast(taskFailureMessage, true);
        }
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
    async (acc: { id: string; email: string; name?: string; disabled?: boolean; validation_blocked?: boolean }) => {
      if (!acc.id || switchingAccountRef.current || switchingAccount || !reachable || acc.disabled || acc.validation_blocked) return;
      switchingAccountRef.current = true;
      setSwitchingAccount(true);
      try {
        const procState = await inspectAntigravityProcessState({ accountId: acc.id });
        const { preflight, insidersRunning, uiRunning: hasUiRunning, detachedCount, detachedKinds, detachedPids, needClose, detachedOnly } = procState;

        if (insidersRunning) {
          showToast(t('assistant_account.insiders_running'), true);
          return;
        }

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
        const sshHostsSummary = formatSshHostsForConfirm(effectiveSshHosts, masked);
        const bodyWithSsh =
          effectiveSshCount > 0
            ? `${baseBody}\n\n${t('ssh.preflight.active_windows_warning', {
                count: effectiveSshCount,
                hosts: sshHostsSummary,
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
            const notice = classifyCloseAntigravityFailure({
              reason: outcome.reason,
              context: 'switch',
              detachedOnly,
              kindsLabel,
              detachedPids,
              t,
            });
            showToast(notice.message, notice.isError);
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
        switchingAccountRef.current = false;
        if (mountedRef.current) setSwitchingAccount(false);
      }
    },
    [activeSshHosts, askConfirm, closeAntigravitySafely, formatSshHostsForConfirm, locale, reachable, refreshAll, showToast, sshWindowsCount, switchingAccount, t],
  );

  const reconnectBackend = useCallback(async () => {
    if (reconnectingRef.current) return;
    reconnectingRef.current = true;
    setReconnecting(true);
    try {
      await restartBackend();
      const ok = await refreshAll(true);
      if (ok) {
        showToast(t('status.connected'));
      } else {
        showToast(t('backend.error.not_connected'), true);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      reconnectingRef.current = false;
      if (mountedRef.current) {
        setReconnecting(false);
      }
    }
  }, [mountedRef, refreshAll, showToast, t]);

  return {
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
    toggleHud,
    askBackgroundExitConfirmation,
    closeAntigravitySafely,
    triggerSafeRelaunch,
    openAntigravity,
    refreshAllQuotas,
    refreshSingleAccountQuota,
    interactiveSwitchAccount,
    reconnectBackend,
  };
}
