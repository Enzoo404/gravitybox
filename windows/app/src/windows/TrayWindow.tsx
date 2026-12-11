import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  ExternalLink,
  Eye,
  EyeOff,
  Globe,
  Languages,
  Moon,
  MoreHorizontal,
  Power,
  RotateCw,
  Server,
  Settings,
  Sun,
} from 'lucide-react';
import { BrandMark } from '../components/BrandMark';
import { DebugPortBanner } from '../components/DebugPortBanner';
import { Modal } from '../components/Modal';
import { BrandIcons } from '../components/ModelIcon';
import { QuotaMeterRow } from '../components/QuotaBar';
import { TierBadge } from '../components/TierBadge';
import { ToastBanner } from '../components/Toast';
import { TrendChart, type TrendBarPoint } from '../components/TrendChart';
import { useApp } from '../context/AppContext';
import {
  bucketDailyTrends,
  displayAccountIdentity,
  foldThinkingVariants,
  formatCompactTokens,
  formatInteger,
  formatShortTime,
  formatUsd,
  localizedModelLabel,
  normalizeTier,
  parseHourIndex,
  sortModelsByUsage,
} from '../lib/format';
import { formatBarTitleParts, parseQuotaContract } from '../lib/quota';
import {
  fuseAccountWithSshHosts,
  normalizeSshEnvironment,
  sshStateI18nKey,
  sshStatePillClass,
  sshStateSortOrder,
  toEpochMs,
  type NormalizedSshEnv,
} from '../lib/ssh';
import { hideTrayWindow, quitApp, setTrayAutohideSuppressed, showMainWindow } from '../lib/tauri';
import type { FixedUsagePeriodKey, LanguageSetting, UsageSummaryReply } from '../lib/types';

const PERIODS: FixedUsagePeriodKey[] = ['today', '7d', '30d', 'all'];

function resolveQuotaUpdatedTs(
  source: Record<string, unknown> | null | undefined,
  ...fallbacks: unknown[]
): number {
  const quotaObj =
    source?.quota && typeof source.quota === 'object'
      ? (source.quota as Record<string, unknown>)
      : null;
  const directTs = toEpochMs(
    quotaObj?.last_updated ??
      quotaObj?.lastUpdated ??
      source?.quota_last_updated ??
      source?.quotaLastUpdated ??
      source?.lastQuotaObservedAt ??
      source?.last_quota_observed_at ??
      source?.observedAt ??
      source?.observed_at ??
      quotaObj?.observedAt ??
      quotaObj?.observed_at,
  );
  if (directTs > 0) return directTs;

  let latestObserved = 0;
  const bump = (candidate: unknown) => {
    const ms = toEpochMs(candidate);
    if (ms > latestObserved) latestObserved = ms;
  };

  const groupLists = [
    source?.quotaGroups,
    source?.quota_groups,
    quotaObj?.quotaGroups,
    quotaObj?.quota_groups,
    quotaObj?.groups,
    source?.groups,
  ];
  for (const list of groupLists) {
    if (!Array.isArray(list)) continue;
    for (const group of list) {
      if (!group || typeof group !== 'object') continue;
      const gRec = group as Record<string, unknown>;
      bump(gRec.observedAt ?? gRec.observed_at ?? gRec.last_updated ?? gRec.lastUpdated);
      if (Array.isArray(gRec.windows)) {
        for (const win of gRec.windows) {
          if (!win || typeof win !== 'object') continue;
          const wRec = win as Record<string, unknown>;
          bump(wRec.observedAt ?? wRec.observed_at);
        }
      }
    }
  }

  const modelLists = [
    source?.standaloneModels,
    source?.standalone_models,
    quotaObj?.standaloneModels,
    quotaObj?.standalone_models,
    quotaObj?.models,
    source?.models,
  ];
  for (const list of modelLists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const mRec = item as Record<string, unknown>;
      bump(mRec.observedAt ?? mRec.observed_at ?? mRec.own_observed_at ?? mRec.last_updated);
    }
  }

  if (latestObserved > 0) return latestObserved;
  for (const fb of fallbacks) {
    const ms = toEpochMs(fb);
    if (ms > 0) return ms;
  }
  return 0;
}

export function TrayWindow() {
  const {
    t,
    locale,
    languageSetting,
    setLanguage,
    isDark,
    setThemeMode,
    config,
    updateConfig,
    reachable,
    status,
    dashboard,
    accounts,
    activeAccountId,
    autoSwitchConfig,
    autoSwitchPreview,
    usageByPeriod,
    usageLoading,
    sshEnvironments,
    remoteSyncing,
    quotaRefreshing,
    refreshingAccountIds,
    relaunching,
    switchingAccount,
    maskText,
    fetchUsage,
    refreshAllQuotas,
    refreshSingleAccountQuota,
    refreshRemoteEnvironments,
    toggleLocalization,
    openAntigravity,
    triggerSafeRelaunch,
    interactiveSwitchAccount,
    toast,
    clearToast,
    confirmDialog,
  } = useApp();

  const [tab, setTab] = useState<number>(config.menuSelectedTab ?? 0);
  const [periodIdx, setPeriodIdx] = useState<number>(config.menuUsagePeriod ?? 0);
  const [environmentId, setEnvironmentId] = useState<string>(config.menuUsageEnvironmentId || 'all');
  const [quotaEnvId, setQuotaEnvId] = useState<string>('local');
  const [scopedUsage, setScopedUsage] = useState<UsageSummaryReply | null>(null);
  const [scopedKey, setScopedKey] = useState<string>('');
  const [metric, setMetric] = useState<'tokens' | 'requests'>(config.menuTrendMetric ?? 'tokens');
  const [showAllModels, setShowAllModels] = useState(false);
  const [expandedAccountIds, setExpandedAccountIds] = useState<Set<string>>(() => new Set());
  const [moreOpen, setMoreOpen] = useState(false);
  const [hoveredPt, setHoveredPt] = useState<TrendBarPoint | null>(null);
  const moreRef = useRef<HTMLDivElement | null>(null);
  const initializedExpandedRef = useRef(false);
  const usageRefreshSeqRef = useRef(0);

  const period = PERIODS[Math.max(0, Math.min(3, periodIdx))];
  const targetScopedKey = `${period}|${environmentId}`;
  const isScopedEnv = Boolean(environmentId && environmentId !== 'all');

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
  const onlineSshHosts = useMemo(
    () => normalizedSshHosts.filter((h) => h.state === 'online' || h.state === 'auth_expired'),
    [normalizedSshHosts],
  );
  const selectedQuotaSshHost = useMemo(
    () => (quotaEnvId !== 'local' ? normalizedSshHosts.find((h) => h.id === quotaEnvId) ?? null : null),
    [normalizedSshHosts, quotaEnvId],
  );
  const { sshByLocalId, unmanagedSshHosts } = useMemo(() => {
    const byLocal = new Map<string, NormalizedSshEnv[]>();
    const unmanaged: NormalizedSshEnv[] = [];
    for (const host of normalizedSshHosts) {
      const local = accounts.find(
        (a) =>
          (host.matchedLocalAccountId && a.id === host.matchedLocalAccountId) ||
          (host.email && a.email.toLowerCase() === host.email.toLowerCase()),
      );
      if (local) {
        const list = byLocal.get(local.id) ?? [];
        list.push(host);
        byLocal.set(local.id, list);
      } else {
        unmanaged.push(host);
      }
    }
    return { sshByLocalId: byLocal, unmanagedSshHosts: unmanaged };
  }, [accounts, normalizedSshHosts]);

  useEffect(() => {
    if (quotaEnvId !== 'local' && !normalizedSshHosts.some((h) => h.id === quotaEnvId)) {
      setQuotaEnvId('local');
    }
  }, [normalizedSshHosts, quotaEnvId]);

  useEffect(() => {
    setTab(config.menuSelectedTab ?? 0);
    setPeriodIdx(config.menuUsagePeriod ?? 0);
    setEnvironmentId(config.menuUsageEnvironmentId || 'all');
    setMetric(config.menuTrendMetric ?? 'tokens');
  }, [config.menuSelectedTab, config.menuUsagePeriod, config.menuUsageEnvironmentId, config.menuTrendMetric]);

  useEffect(() => {
    if (!initializedExpandedRef.current && accounts.length > 0) {
      initializedExpandedRef.current = true;
      const firstId = activeAccountId || accounts[0].id;
      if (firstId) setExpandedAccountIds(new Set([firstId]));
    }
  }, [accounts, activeAccountId]);

  // VC-P1-33: Single effect drives usage fetch with cancellation + scopedKey guard (zero duplicate IPC on period switch)
  useEffect(() => {
    if (tab !== 0 || !reachable) return;
    const seq = ++usageRefreshSeqRef.current;
    if (!isScopedEnv) {
      setScopedUsage(null);
      setScopedKey('');
      void fetchUsage(period, false);
    } else {
      let active = true;
      setScopedUsage(null);
      setScopedKey('');
      const key = targetScopedKey;
      void fetchUsage(period, false, environmentId).then((res) => {
        if (active && usageRefreshSeqRef.current === seq && res) {
          setScopedUsage(res);
          setScopedKey(key);
        }
      });
      return () => {
        active = false;
      };
    }
  }, [tab, period, environmentId, isScopedEnv, targetScopedKey, reachable, fetchUsage]);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) {
        setMoreOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  useEffect(() => {
    const busyOrConfirm = Boolean(confirmDialog || switchingAccount || relaunching);
    void setTrayAutohideSuppressed(busyOrConfirm, Boolean(confirmDialog));
    return () => {
      void setTrayAutohideSuppressed(false);
    };
  }, [confirmDialog, relaunching, switchingAccount]);

  const selectTab = (idx: number) => {
    setTab(idx);
    setHoveredPt(null);
    void updateConfig({ menuSelectedTab: idx });
  };

  // VC-P1-33: Do not duplicate-fire fetchUsage here; unified useEffect handles it
  const selectPeriod = (idx: number) => {
    setPeriodIdx(idx);
    setHoveredPt(null);
    void updateConfig({ menuUsagePeriod: idx });
  };

  const selectEnvironment = (nextEnv: string) => {
    setEnvironmentId(nextEnv);
    setHoveredPt(null);
    void updateConfig({ menuUsageEnvironmentId: nextEnv });
  };

  const selectMetric = (next: 'tokens' | 'requests') => {
    setMetric(next);
    void updateConfig({ menuTrendMetric: next });
  };

  const handleRefresh = () => {
    if (tab === 0) {
      const seq = ++usageRefreshSeqRef.current;
      if (!isScopedEnv) {
        void fetchUsage(period, true);
      } else {
        const key = targetScopedKey;
        void fetchUsage(period, true, environmentId).then((res) => {
          if (usageRefreshSeqRef.current === seq && res) {
            setScopedUsage(res);
            setScopedKey(key);
          }
        });
      }
    } else if (tab === 1 && selectedQuotaSshHost) {
      void refreshRemoteEnvironments(selectedQuotaSshHost.id);
    } else if (tab === 1 && activeAccountId) {
      void refreshSingleAccountQuota(activeAccountId);
    } else {
      void refreshAllQuotas();
    }
  };

  // VC-P1-33: Merge single-account refresh spinner state on Tab 1
  const isRefreshing =
    tab === 0
      ? Boolean(usageLoading[period])
      : tab === 1 && selectedQuotaSshHost
      ? remoteSyncing
      : tab === 1 && activeAccountId
      ? quotaRefreshing || refreshingAccountIds.has(activeAccountId)
      : quotaRefreshing;

  // Usage tab data (VC-P1-33: never fall back to full usageByPeriod[period] or full todayHourly when scoped)
  const usageReport = isScopedEnv
    ? scopedKey === targetScopedKey
      ? scopedUsage
      : undefined
    : usageByPeriod[period];
  const usageSummary = usageReport?.summary ?? {};
  const usageUnavailable = usageSummary.availability === 'unavailable';
  const totalTokens = usageSummary.totalTokens ?? 0;
  const reqCount = usageSummary.requestCount ?? 0;
  const estUsd = usageSummary.estimatedUsd ?? 0;
  const cacheHit = usageSummary.cacheHitRate ?? 0;
  const lastScannedAt = usageSummary.lastScannedAt ?? 0;

  const modelRows = useMemo(() => {
    if (usageUnavailable) return [];
    const raw = usageReport?.byModel ?? usageReport?.models ?? [];
    return sortModelsByUsage(foldThinkingVariants(raw)).filter((m) => m.totalTokens > 0 || m.requestCount > 0);
  }, [usageReport, usageUnavailable]);
  const maxModelTokens = modelRows[0]?.totalTokens ?? 1;
  const visibleModels = showAllModels ? modelRows : modelRows.slice(0, 3);

  const summaryPricedCount = usageSummary.pricedModels ?? usageSummary.priced_models;
  const summaryUnpricedCount = usageSummary.unpricedModels ?? usageSummary.unpriced_models ?? 0;
  const displayUnpricedCount = modelRows.filter((m) => !m.priced && !m.partiallyPriced && m.totalTokens > 0).length;
  const pricedCount =
    typeof summaryPricedCount === 'number'
      ? summaryPricedCount
      : modelRows.filter((m) => m.priced || m.partiallyPriced).length;
  const isAllUnpriced = (summaryUnpricedCount > 0 || displayUnpricedCount > 0) && pricedCount === 0 && estUsd === 0;

  // VC-P1-24 (PE-03) & VC-P1-33: Bucket long daily trends (>90d monthly, 32..90d weekly); never leak full hourly into SSH scope
  const trendPoints = useMemo<TrendBarPoint[]>(() => {
    if (period === 'today') {
      const hourly = isScopedEnv
        ? (usageReport?.todayHourly ?? [])
        : (usageReport?.todayHourly ?? dashboard?.usage?.todayHourly ?? []);
      const map = new Map<number, { tokens: number; requests: number }>();
      for (const item of hourly) {
        const h = parseHourIndex(item);
        if (h !== null) {
          const prev = map.get(h) ?? { tokens: 0, requests: 0 };
          map.set(h, {
            tokens: prev.tokens + (Number(item.totalTokens ?? item.total_tokens ?? 0) || 0),
            requests: prev.requests + (Number(item.requestCount ?? item.request_count ?? 0) || 0),
          });
        }
      }
      const nowHour = new Date().getHours();
      return Array.from({ length: 24 }, (_, hour) => {
        const hh = String(hour).padStart(2, '0');
        const row = map.get(hour);
        const val = metric === 'requests' ? row?.requests ?? 0 : row?.tokens ?? 0;
        return {
          label: locale === 'en' ? `${hh}h` : `${hh}时`,
          tooltipLabel: t('menu_panel.trend.today_key', { time: `${hh}:00` }),
          value: val,
          isFuture: val === 0 && hour > nowHour,
        };
      });
    }
    const daily = usageReport?.dailyTrends ?? [];
    const sliced = period === '7d' ? daily.slice(-7) : period === '30d' ? daily.slice(-30) : daily;
    return bucketDailyTrends(sliced, metric);
  }, [period, isScopedEnv, usageReport, dashboard, metric, locale, t]);

  // Quota tab data
  const activeAccount = useMemo(() => {
    if (activeAccountId) {
      const m = accounts.find((a) => a.id === activeAccountId);
      if (m) return m;
    }
    return accounts[0] ?? null;
  }, [accounts, activeAccountId]);

  const activeAccountFusion = useMemo(() => {
    if (!activeAccount) return null;
    return fuseAccountWithSshHosts(activeAccount, sshByLocalId.get(activeAccount.id), locale);
  }, [activeAccount, locale, sshByLocalId]);
  const effectiveActiveAccount = activeAccountFusion?.fused ?? activeAccount;
  const activeQuotaFromHost = useMemo(() => {
    if (selectedQuotaSshHost) return null;
    if (activeAccountFusion?.quotaFromHost) return activeAccountFusion.quotaFromHost;
    const srcEnvId = String(dashboard?.accounts?.quotaSourceEnvironmentId ?? '').trim();
    if (!srcEnvId || srcEnvId === 'local') return null;
    return normalizedSshHosts.find((h) => h.id === srcEnvId)?.hostLabel ?? null;
  }, [activeAccountFusion?.quotaFromHost, dashboard?.accounts?.quotaSourceEnvironmentId, normalizedSshHosts, selectedQuotaSshHost]);

  const quotaSource = (
    selectedQuotaSshHost ? selectedQuotaSshHost.raw : (effectiveActiveAccount ?? dashboard?.accounts)
  ) as Record<string, unknown> | null;
  const quotaContract = useMemo(
    () => parseQuotaContract(quotaSource, locale, { compact: true }),
    [quotaSource, locale],
  );
  const quotaUpdatedTs = selectedQuotaSshHost
    ? resolveQuotaUpdatedTs(quotaSource, selectedQuotaSshHost.quotaLastUpdated)
    : resolveQuotaUpdatedTs(quotaSource, dashboard?.accounts?.quotaLastUpdated);
  const hasKnownQuota = quotaContract.displayGroups.some((group) =>
    group.windows.some((win) => win.percentage !== null),
  );

  const recommendedId =
    autoSwitchConfig.enabled && autoSwitchPreview?.shouldSwitch
      ? (autoSwitchPreview.account?.id ?? autoSwitchPreview.bestCandidate?.id ?? null)
      : null;

  const isNativeUpstream = status.localizationState === 'native_upstream';
  const translationOn = !isNativeUpstream && status.translationEnabled !== false && status.mode !== 'paused';
  const showTrayLocalizationAction = !isNativeUpstream && locale !== 'en' && status.locale !== 'en';
  const masked = Boolean(config.privacyMaskAccounts);
  const privacyActionTitle = masked
    ? t('accounts.privacy.show', undefined, locale === 'en' ? 'Show Account Info' : '显示账号信息')
    : t('accounts.privacy.hide', undefined, locale === 'en' ? 'Hide Account Info' : '隐藏账号信息');
  const privacyLabel = `${privacyActionTitle} (Ctrl+Shift+M)`;

  const footerMainTarget: { page: string; label: string } =
    tab === 0
      ? { page: 'usage', label: t('menu_panel.footer.open_usage') }
      : tab === 1
      ? { page: 'overview', label: t('menu_panel.footer.open_overview') }
      : { page: 'accounts', label: t('menu_panel.footer.open_accounts') };

  const cycleLanguage = () => {
    const order: LanguageSetting[] = ['system', 'zh-Hans', 'en'];
    const next = order[(order.indexOf(languageSetting) + 1) % order.length];
    void setLanguage(next);
  };

  const trayScrollRef = useRef<HTMLDivElement>(null);
  const syncTrayScrollEdge = useCallback(() => {
    const el = trayScrollRef.current;
    if (!el) return;
    if (el.scrollTop > 2) {
      el.dataset.fadeTop = '1';
    } else {
      delete el.dataset.fadeTop;
    }
    if (el.scrollTop + el.clientHeight < el.scrollHeight - 2) {
      el.dataset.fadeBottom = '1';
    } else {
      delete el.dataset.fadeBottom;
    }
  }, []);

  useEffect(() => {
    const el = trayScrollRef.current;
    if (!el) return;
    syncTrayScrollEdge();
    const ro = new ResizeObserver(syncTrayScrollEdge);
    ro.observe(el);
    const mo = new MutationObserver(syncTrayScrollEdge);
    mo.observe(el, { childList: true, subtree: true });
    return () => {
      ro.disconnect();
      mo.disconnect();
    };
  }, [tab, syncTrayScrollEdge]);

  return (
    <div className="gb-tray-shell">
      {/* Top Chrome */}
      <header className="gb-tray-header">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
            <BrandMark size={18} />
            <span style={{ fontSize: 15, fontWeight: 700, letterSpacing: '-0.01em' }}>GravityBox</span>
            {onlineSshHosts.length > 0 && (
              <button
                type="button"
                className="gb-pill gb-pill-success gb-focusable"
                style={{
                  fontSize: 10,
                  padding: '1px 6px',
                  maxWidth: 108,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  cursor: 'pointer',
                }}
                title={t('menu_panel.ssh.scope_picker_a11y')}
                onClick={() => {
                  selectTab(1);
                  setQuotaEnvId((cur) =>
                    cur === 'local' ? (onlineSshHosts[0]?.id ?? 'local') : 'local',
                  );
                }}
              >
                <span className="gb-ellipsis-text">
                  {onlineSshHosts.length === 1
                    ? t('menu_panel.ssh.header_badge_one', { host: onlineSshHosts[0].hostLabel })
                    : t('menu_panel.ssh.header_badge_many', { count: onlineSshHosts.length })}
                </span>
              </button>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, position: 'relative' }} ref={moreRef}>
            <button
              type="button"
              className="gb-btn gb-btn-sm gb-btn-pill"
              style={{ minWidth: 68 }}
              disabled={!reachable || isRefreshing}
              onClick={handleRefresh}
            >
              {isRefreshing && <RotateCw size={11} className="gb-spin" />}
              <span>{t('common.refresh')}</span>
            </button>
            <button
              type="button"
              className="gb-btn gb-btn-sm gb-btn-pill"
              style={{ width: 30, padding: 0 }}
              aria-label={t('menu.more_actions')}
              onClick={() => setMoreOpen((v) => !v)}
            >
              <MoreHorizontal size={14} />
            </button>

            {moreOpen && (
              <div className="gb-dropdown" style={{ minWidth: 186 }}>
                {showTrayLocalizationAction && (
                  <button
                    type="button"
                    className="gb-dropdown-item"
                    disabled={!reachable}
                    onClick={() => {
                      setMoreOpen(false);
                      void toggleLocalization(!translationOn);
                    }}
                  >
                    <Languages size={13} />
                    <span>{translationOn ? '暂停界面汉化' : '恢复界面汉化'}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="gb-dropdown-item"
                  onClick={() => {
                    setMoreOpen(false);
                    cycleLanguage();
                  }}
                >
                  <Globe size={13} />
                  <span>
                    {t('menu.language')}:{' '}
                    {languageSetting === 'system'
                      ? t('language.system')
                      : languageSetting === 'en'
                      ? 'EN'
                      : '中文'}
                  </span>
                </button>
                <button
                  type="button"
                  className="gb-dropdown-item"
                  onClick={() => {
                    setMoreOpen(false);
                    void setThemeMode(isDark ? 'light' : 'dark');
                  }}
                >
                  {isDark ? <Sun size={13} /> : <Moon size={13} />}
                  <span>
                    {locale === 'en'
                      ? isDark
                        ? 'Light Theme'
                        : 'Dark Theme'
                      : isDark
                      ? '切换浅色模式'
                      : '切换深色模式'}
                  </span>
                </button>
                <div className="gb-dropdown-sep" />
                <button
                  type="button"
                  className="gb-dropdown-item"
                  onClick={() => {
                    setMoreOpen(false);
                    void showMainWindow('settings');
                  }}
                >
                  <Settings size={13} />
                  <span>{t('menu.settings')}</span>
                </button>
                <div className="gb-dropdown-sep" />
                <button
                  type="button"
                  className="gb-dropdown-item danger"
                  onClick={() => {
                    setMoreOpen(false);
                    void quitApp();
                  }}
                >
                  <Power size={13} />
                  <span>{t('menu.quit')}</span>
                </button>
              </div>
            )}
          </div>
        </div>

        {/* 3 Primary Tabs */}
        <div className="gb-tray-primary-tabs">
          {[
            t('menu_panel.tab.usage'),
            t('menu_panel.tab.quota'),
            t('menu_panel.tab.accounts'),
          ].map((label, idx) => (
            <button
              key={label}
              type="button"
              className={`gb-segmented-btn ${tab === idx ? 'active' : ''}`}
              onClick={() => selectTab(idx)}
            >
              {label}
            </button>
          ))}
        </div>
      </header>

      {/* Scrollable Tab Body */}
      <div ref={trayScrollRef} className="gb-tray-content" onScroll={syncTrayScrollEdge}>
        {status.mode === 'debug-port-missing' && (
          <DebugPortBanner
            title={t('status.debug_port_missing')}
            body={t('debug_port_missing.banner_body')}
            buttonLabel={t('assistant.safe_relaunch_btn')}
            busy={relaunching}
            compact
            onRelaunch={() => void triggerSafeRelaunch()}
          />
        )}

        {/* TAB 0: USAGE */}
        {tab === 0 && (
          <div className="gb-fade-in" style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
            {/* Period Selector — Frameless Liquid Glass Filter Chips */}
            <div className="gb-tray-period-chips">
              {PERIODS.map((p, idx) => (
                <button
                  key={p}
                  type="button"
                  className={`gb-tray-period-chip gb-focusable ${periodIdx === idx ? 'active' : ''}`}
                  onClick={() => selectPeriod(idx)}
                >
                  {t(`menu_panel.period.${p}`)}
                </button>
              ))}
            </div>

            {/* Optional SSH Environment Filter (VC-P1-27: +N compact dropdown for >2 SSH hosts) */}
            {normalizedSshHosts.length > 0 && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
                <Server size={11} style={{ color: 'var(--text-secondary)', flexShrink: 0 }} />
                <div className="gb-segmented" role="tablist" aria-label={t('menu_panel.env.a11y')} style={{ minWidth: 0, overflow: 'hidden' }}>
                  <button
                    type="button"
                    className={`gb-segmented-btn ${environmentId === 'all' ? 'active' : ''}`}
                    style={{ height: 21, padding: '0 7px', fontSize: 10.5 }}
                    onClick={() => selectEnvironment('all')}
                  >
                    {t('menu_panel.env.all')}
                  </button>
                  <button
                    type="button"
                    className={`gb-segmented-btn ${environmentId === 'local' ? 'active' : ''}`}
                    style={{ height: 21, padding: '0 7px', fontSize: 10.5 }}
                    onClick={() => selectEnvironment('local')}
                  >
                    {t('menu_panel.ssh.scope_local')}
                  </button>
                  {normalizedSshHosts.slice(0, 2).map((host) => (
                    <button
                      key={host.id}
                      type="button"
                      title={host.hostLabel}
                      className={`gb-segmented-btn ${environmentId === host.id ? 'active' : ''}`}
                      style={{
                        height: 21,
                        padding: '0 7px',
                        fontSize: 10.5,
                        maxWidth: 94,
                        minWidth: 0,
                      }}
                      onClick={() => selectEnvironment(host.id)}
                    >
                      <span className="gb-ellipsis-text">{host.hostLabel}</span>
                    </button>
                  ))}
                </div>
                {normalizedSshHosts.length > 2 && (
                  <select
                    className="gb-select"
                    style={{ height: 21, fontSize: 10.5, padding: '0 5px', maxWidth: 82 }}
                    aria-label={t('usage.env.more_hosts_a11y', { count: normalizedSshHosts.length - 2 })}
                    value={normalizedSshHosts.slice(2).some((h) => h.id === environmentId) ? environmentId : ''}
                    onChange={(e) => {
                      if (e.target.value) selectEnvironment(e.target.value);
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

            {/* 4 Metric Tiles (2x2) — Text-first Apple Widget typography matching Overview KPIs */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 7 }}>
              <div className="gb-tray-card" style={{ padding: '9px 11px' }}>
                <div style={{ fontSize: 11, color: 'var(--text-secondary)', fontWeight: 500 }} className="gb-ellipsis-text">
                  {t('menu_panel.tile.tokens')}
                </div>
                <div className="gb-display-num" style={{ fontSize: 21, fontWeight: 700, lineHeight: 1.2, marginTop: 4 }}>
                  {usageUnavailable ? '—' : formatCompactTokens(totalTokens, locale, true)}
                </div>
              </div>

              <div className="gb-tray-card" style={{ padding: '9px 11px' }}>
                <div style={{ fontSize: 11, color: 'var(--text-secondary)', fontWeight: 500 }} className="gb-ellipsis-text">
                  {t('menu_panel.tile.requests')}
                </div>
                <div className="gb-display-num" style={{ fontSize: 21, fontWeight: 700, lineHeight: 1.2, marginTop: 4 }}>
                  {usageUnavailable ? '—' : formatInteger(reqCount, locale)}
                </div>
              </div>

              <div className="gb-tray-card" style={{ padding: '9px 11px' }}>
                <div style={{ fontSize: 11, color: 'var(--text-secondary)', fontWeight: 500 }} className="gb-ellipsis-text">
                  {t('menu_panel.tile.cost')}
                </div>
                <div className="gb-display-num" style={{ fontSize: 21, fontWeight: 700, lineHeight: 1.2, marginTop: 4 }}>
                  {usageUnavailable ? '—' : isAllUnpriced ? t('menu_panel.usage.unpriced') : formatUsd(estUsd)}
                </div>
              </div>

              <div className="gb-tray-card" style={{ padding: '9px 11px' }}>
                <div style={{ fontSize: 11, color: 'var(--text-secondary)', fontWeight: 500 }} className="gb-ellipsis-text">
                  {t('menu_panel.tile.cache')}
                </div>
                <div className="gb-display-num" style={{ fontSize: 21, fontWeight: 700, lineHeight: 1.2, marginTop: 4 }}>
                  {usageUnavailable ? '—' : `${cacheHit.toFixed(1)}%`}
                </div>
              </div>
            </div>

            {usageUnavailable && (
              <div style={{ fontSize: 11, color: 'var(--warning)', padding: '0 2px' }}>
                {t('menu_panel.usage.db_unavailable')}
              </div>
            )}

            {/* Trend Card */}
            <div className="gb-tray-card" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 600 }}>
                    {period === 'today'
                      ? t('menu_panel.trend.today')
                      : period === 'all'
                      ? t('menu_panel.trend.all')
                      : t('menu_panel.trend.period', { period: t(`menu_panel.period.${period}`) })}
                  </div>
                  {hoveredPt && (
                    <div className="tabular" style={{ fontSize: 10.5, color: 'var(--text-secondary)' }}>
                      {hoveredPt.isFuture
                        ? t('menu_panel.hover.future', { label: hoveredPt.tooltipLabel })
                        : metric === 'tokens'
                        ? t('menu_panel.hover.tokens', {
                            label: hoveredPt.tooltipLabel,
                            tokens: formatCompactTokens(hoveredPt.value, locale, true),
                          })
                        : t('menu_panel.hover.requests', {
                            label: hoveredPt.tooltipLabel,
                            count: formatInteger(hoveredPt.value, locale),
                          })}
                    </div>
                  )}
                </div>
                <div style={{ display: 'flex', gap: 2 }}>
                  <button
                    type="button"
                    className="gb-segmented-btn"
                    style={{
                      height: 22,
                      padding: '0 9px',
                      fontSize: 11,
                      borderRadius: 6,
                      background: metric === 'tokens' ? 'var(--blue-soft)' : 'transparent',
                      color: metric === 'tokens' ? 'var(--blue-text)' : 'var(--text-secondary)',
                      fontWeight: metric === 'tokens' ? 600 : 500,
                    }}
                    onClick={() => selectMetric('tokens')}
                  >
                    {t('menu_panel.dim.tokens')}
                  </button>
                  <button
                    type="button"
                    className="gb-segmented-btn"
                    style={{
                      height: 22,
                      padding: '0 9px',
                      fontSize: 11,
                      borderRadius: 6,
                      background: metric === 'requests' ? 'var(--blue-soft)' : 'transparent',
                      color: metric === 'requests' ? 'var(--blue-text)' : 'var(--text-secondary)',
                      fontWeight: metric === 'requests' ? 600 : 500,
                    }}
                    onClick={() => selectMetric('requests')}
                  >
                    {t('menu_panel.dim.requests')}
                  </button>
                </div>
              </div>

              <TrendChart
                points={trendPoints}
                metric={metric}
                locale={locale}
                height={84}
                onHover={setHoveredPt}
              />
            </div>

            {/* Model Usage List Card */}
            <div className="gb-tray-card" style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span style={{ fontSize: 12.5, fontWeight: 600 }}>{t('menu_panel.models_header')}</span>
                <span className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                  {modelRows.length > 0
                    ? t('menu_panel.models_count', { count: modelRows.length })
                    : t('menu_panel.models_none')}
                </span>
              </div>

              <div className="gb-divider" />

              {modelRows.length === 0 ? (
                <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', padding: '6px 0' }}>
                  {t('menu_panel.models_empty')}
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {visibleModels.map((item) => {
                    const ratio = maxModelTokens > 0 ? Math.max(4, (item.totalTokens / maxModelTokens) * 100) : 0;
                    const name = localizedModelLabel(item.model, locale);
                    return (
                      <div key={item.model} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                            <BrandIcons modelId={item.modelId} fallbackName={name} size={14} isDark={isDark} />
                            <span
                              style={{
                                fontSize: 12,
                                fontWeight: 600,
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {name}
                            </span>
                          </div>
                          <span className="tabular" style={{ fontSize: 12, fontWeight: 600, flexShrink: 0 }}>
                            {formatCompactTokens(item.totalTokens, locale)}
                          </span>
                        </div>
                        <div style={{ height: 4.5, borderRadius: 999, background: 'var(--track)', overflow: 'hidden' }}>
                          <div
                            style={{
                              width: `${ratio}%`,
                              height: '100%',
                              borderRadius: 999,
                              background: 'var(--blue-bright)',
                            }}
                          />
                        </div>
                      </div>
                    );
                  })}

                  {modelRows.length > 3 && (
                    <button
                      type="button"
                      className="gb-btn gb-btn-sm"
                      style={{ alignSelf: 'flex-start', marginTop: 2 }}
                      onClick={() => setShowAllModels((v) => !v)}
                    >
                      {showAllModels
                        ? t('menu_panel.collapse_other_models')
                        : t('menu_panel.expand_n_models', { count: modelRows.length - 3 })}
                    </button>
                  )}
                </div>
              )}
            </div>

            {lastScannedAt > 0 && (
              <div className="tabular" style={{ fontSize: 10.5, color: 'var(--text-secondary)', textAlign: 'right' }}>
                {t('common.updated_at', { time: formatShortTime(lastScannedAt) })}
              </div>
            )}
          </div>
        )}

        {/* TAB 1: QUOTA (VC-P1-27: SSH environment switcher) */}
        {tab === 1 && (
          <div className="gb-fade-in" style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
            {normalizedSshHosts.length > 0 && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
                <Server size={11} style={{ color: 'var(--text-secondary)', flexShrink: 0 }} />
                <div
                  className="gb-segmented"
                  role="tablist"
                  aria-label={t('menu_panel.ssh.scope_picker_a11y')}
                  style={{ minWidth: 0, overflow: 'hidden' }}
                >
                  <button
                    type="button"
                    className={`gb-segmented-btn ${quotaEnvId === 'local' ? 'active' : ''}`}
                    style={{ height: 21, padding: '0 7px', fontSize: 10.5 }}
                    onClick={() => setQuotaEnvId('local')}
                  >
                    {t('menu_panel.ssh.scope_local')}
                  </button>
                  {normalizedSshHosts.slice(0, 2).map((host) => (
                    <button
                      key={host.id}
                      type="button"
                      title={host.hostLabel}
                      className={`gb-segmented-btn ${quotaEnvId === host.id ? 'active' : ''}`}
                      style={{
                        height: 21,
                        padding: '0 7px',
                        fontSize: 10.5,
                        maxWidth: 100,
                        minWidth: 0,
                      }}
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

            {selectedQuotaSshHost || activeAccount || dashboard?.accounts?.activeEmail ? (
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
                      {selectedQuotaSshHost?.lastError && (
                        <div style={{ fontSize: 11, color: 'var(--warning)', marginTop: 4 }}>
                          {maskText(selectedQuotaSshHost.lastError)}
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
        )}

        {/* TAB 2: ACCOUNTS (VC-P1-27: recommended badge, auth/refresh alerts, local-only hint & unmanaged SSH entry) */}
        {tab === 2 && (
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

            {accounts.length === 0 ? (
              <div className="gb-tray-card" style={{ padding: 18, textAlign: 'center', fontSize: 12, color: 'var(--text-secondary)' }}>
                {reachable ? t('menu_panel.accounts.empty') : t('menu_panel.accounts.waiting_list')}
              </div>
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
                    <div
                      style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}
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
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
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
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {identity.email}
                        </div>
                      </div>
                      {expanded ? (
                        <ChevronUp size={14} style={{ color: 'var(--text-secondary)' }} />
                      ) : (
                        <ChevronDown size={14} style={{ color: 'var(--text-secondary)' }} />
                      )}
                    </div>

                    {expanded && (
                      <>
                        <div className="gb-divider" />
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                          {contract.displayGroups.map((group) =>
                            group.windows.map((win) => {
                              const parts = formatBarTitleParts(group, win);
                              return (
                                <QuotaMeterRow
                                  key={`${group.key}-${win.id}`}
                                  title={parts.modelName}
                                  periodSuffix={parts.periodLabel}
                                  showBrands={false}
                                  window={win}
                                  isDark={isDark}
                                  compact
                                />
                              );
                            }),
                          )}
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
                          ) : (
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
                          )}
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
        )}
      </div>

      {/* Footer Bar */}
      <footer className="gb-tray-footer">
        <button
          type="button"
          className="gb-btn gb-btn-sm gb-btn-pill"
          onClick={() => {
            if (status.mode !== 'debug-port-missing') {
              void hideTrayWindow();
            }
            void openAntigravity();
          }}
        >
          <ExternalLink size={12} />
          <span>{t('sidebar.open_antigravity')}</span>
        </button>

        <button
          type="button"
          className="gb-btn gb-btn-sm gb-btn-pill"
          onClick={() => void showMainWindow(footerMainTarget.page)}
        >
          <span>{footerMainTarget.label.replace(/\s*↗\s*$/, '')}</span>
          <ArrowUpRight size={12} />
        </button>
      </footer>

      <ToastBanner toast={toast} onClose={clearToast} maskText={maskText} />

      <Modal
        open={Boolean(confirmDialog)}
        onClose={() => confirmDialog?.resolve(false)}
        maxWidth={370}
        ariaLabelledBy="gb-tray-confirm-title"
      >
        {confirmDialog && (
          <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <h4 id="gb-tray-confirm-title" style={{ margin: 0, fontSize: 14.5, fontWeight: 700 }}>
              {maskText(confirmDialog.title)}
            </h4>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.45, whiteSpace: 'pre-line' }}>
              {maskText(confirmDialog.body)}
            </div>
            <div className="gb-divider" />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="gb-btn gb-btn-sm" onClick={() => confirmDialog.resolve(false)}>
                {confirmDialog.cancelLabel || t('common.cancel')}
              </button>
              <button
                type="button"
                className={`gb-btn gb-btn-sm ${confirmDialog.danger ? 'gb-btn-danger' : 'gb-btn-primary'}`}
                onClick={() => confirmDialog.resolve(true)}
              >
                {confirmDialog.confirmLabel}
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
