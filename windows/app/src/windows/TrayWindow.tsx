import { PERIODS, resolveQuotaUpdatedTs } from './tray/tray-helpers';
import { TrayUsageTab } from './tray/TrayUsageTab';
import { TrayQuotaTab } from './tray/TrayQuotaTab';
import { TrayAccountsTab } from './tray/TrayAccountsTab';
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
    ? t('accounts.privacy.show')
    : t('accounts.privacy.hide');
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
                    <span>{t(translationOn ? 'menu.pause_localization' : 'menu.resume_localization')}</span>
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
                    {isDark ? t('settings.theme.switch_light') : t('settings.theme.switch_dark')}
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

        {tab === 0 && (
          <TrayUsageTab
            period={period}
            periodIdx={periodIdx}
            selectPeriod={selectPeriod}
            environmentId={environmentId}
            selectEnvironment={selectEnvironment}
            normalizedSshHosts={normalizedSshHosts}
            usageUnavailable={usageUnavailable}
            totalTokens={totalTokens}
            reqCount={reqCount}
            estUsd={estUsd}
            isAllUnpriced={isAllUnpriced}
            cacheHit={cacheHit}
            metric={metric}
            selectMetric={selectMetric}
            trendPoints={trendPoints}
            hoveredPt={hoveredPt}
            setHoveredPt={setHoveredPt}
            modelRows={modelRows}
            visibleModels={visibleModels}
            maxModelTokens={maxModelTokens}
            showAllModels={showAllModels}
            setShowAllModels={setShowAllModels}
            lastScannedAt={lastScannedAt}
            locale={locale}
            isDark={isDark}
            t={t}
          />
        )}

        {tab === 1 && (
          <TrayQuotaTab
            normalizedSshHosts={normalizedSshHosts}
            quotaEnvId={quotaEnvId}
            setQuotaEnvId={setQuotaEnvId}
            selectedQuotaSshHost={selectedQuotaSshHost}
            activeAccount={activeAccount}
            effectiveActiveAccount={effectiveActiveAccount}
            dashboard={dashboard}
            quotaContract={quotaContract}
            quotaUpdatedTs={quotaUpdatedTs}
            hasKnownQuota={hasKnownQuota}
            activeQuotaFromHost={activeQuotaFromHost}
            masked={masked}
            privacyLabel={privacyLabel}
            updateConfig={updateConfig}
            locale={locale}
            isDark={isDark}
            t={t}
            maskText={maskText}
          />
        )}

        {tab === 2 && (
          <TrayAccountsTab
            accounts={accounts}
            activeAccountId={activeAccountId}
            recommendedId={recommendedId}
            expandedAccountIds={expandedAccountIds}
            setExpandedAccountIds={setExpandedAccountIds}
            normalizedSshHosts={normalizedSshHosts}
            sshByLocalId={sshByLocalId}
            unmanagedSshHosts={unmanagedSshHosts}
            reachable={reachable}
            quotaRefreshing={quotaRefreshing}
            refreshingAccountIds={refreshingAccountIds}
            switchingAccount={switchingAccount}
            masked={masked}
            privacyLabel={privacyLabel}
            updateConfig={updateConfig}
            refreshSingleAccountQuota={refreshSingleAccountQuota}
            interactiveSwitchAccount={interactiveSwitchAccount}
            setQuotaEnvId={setQuotaEnvId}
            selectTab={selectTab}
            locale={locale}
            isDark={isDark}
            t={t}
            maskText={maskText}
          />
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
