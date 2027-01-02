import { OverviewUsageBentoRow } from './overview/OverviewUsageBentoRow';
import {
  resolveHeroQuotaRefreshError,
  resolveOverviewQuotaScope,
  resolveOverviewUsageDisplayState,
  type ScopedQuotaRefreshError,
  shouldApplyScopedQuotaRefreshError,
  shouldClearScopedQuotaRefreshError,
  shouldShowOverviewPrivacyToggle,
} from './overview/overview-state';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Eye,
  EyeOff,
  HardDrive,
  LayoutDashboard,
  RotateCw,
  Server,
  WifiOff,
} from 'lucide-react';
import { DebugPortBanner } from '../components/DebugPortBanner';
import { QuotaGroupsGrid } from '../components/QuotaBar';
import { TierBadge } from '../components/TierBadge';
import { type TrendBarPoint } from '../components/TrendChart';
import { useApp } from '../context/AppContext';
import {
  bucketHourlyTrends,
  displayAccountIdentity,
  foldThinkingVariants,
  formatBytes,
  formatShortDateTime,
  maskEmail,
  normalizeTier,
  sortModelsByUsage,
} from '../lib/format';
import {
  formatQuotaWarningSummary,
  parseQuotaContract,
} from '../lib/quota';
import {
  isReachableSshState,
  normalizeAndSortSshHosts,
  sshStateI18nKey,
  sshStatePillClass,
} from '../lib/ssh';
import { MaintenanceModal } from '../sheets/MaintenanceModal';
import type { DashboardSummaryReply } from '../lib/types';

export function OverviewPage() {
  const {
    t,
    locale,
    isDark,
    config,
    updateConfig,
    reachable,
    status,
    dashboard,
    usageByPeriod,
    maintenanceScan,
    sshEnvironments,
    remoteSyncing,
    quotaRefreshing,
    relaunching,
    reconnecting,
    maskText,
    fetchDashboard,
    refreshAllQuotas,
    refreshRemoteEnvironments,
    toggleHud,
    triggerSafeRelaunch,
    reconnectBackend,
    setActivePage,
  } = useApp();

  const [hoveredPt, setHoveredPt] = useState<TrendBarPoint | null>(null);
  const [maintenanceOpen, setMaintenanceOpen] = useState(false);
  const [selectedEnvId, setSelectedEnvId] = useState<string>('all');
  const [scopedDashboard, setScopedDashboard] = useState<DashboardSummaryReply | null>(null);
  const [liveQuotaRefreshError, setLiveQuotaRefreshError] = useState<ScopedQuotaRefreshError | null>(null);
  const [scopedEnvKey, setScopedEnvKey] = useState<string>('');
  const [scopedLoading, setScopedLoading] = useState(false);
  const [scopedError, setScopedError] = useState(false);
  const [scopedRetryNonce, setScopedRetryNonce] = useState(0);
  const envFetchSeqRef = useRef(0);
  const quotaRefreshSeqRef = useRef(0);
  const currentQuotaScopeRef = useRef<string>('all');
  const quotaUpdatedTsRef = useRef<number>(0);
  const prevScopedEnvRef = useRef<string>('all');

  const normalizedSshHosts = useMemo(
    () =>
      normalizeAndSortSshHosts(sshEnvironments, t('ssh.remote_fallback'), {
        masked: Boolean(config.privacyMaskAccounts),
        locale,
      }),
    [config.privacyMaskAccounts, locale, sshEnvironments, t],
  );
  const onlineSshHosts = useMemo(
    () => normalizedSshHosts.filter((h) => isReachableSshState(h.state)),
    [normalizedSshHosts],
  );
  const offlineSshCount = normalizedSshHosts.length - onlineSshHosts.length;
  const selectedSshHost = useMemo(
    () => (selectedEnvId !== 'all' && selectedEnvId !== 'local' ? normalizedSshHosts.find((h) => h.id === selectedEnvId) ?? null : null),
    [normalizedSshHosts, selectedEnvId],
  );

  // Auto-fallback to 'all' if the currently selected SSH host disappears from normalizedSshHosts
  useEffect(() => {
    if (
      selectedEnvId !== 'all' &&
      selectedEnvId !== 'local' &&
      !normalizedSshHosts.some((h) => h.id === selectedEnvId)
    ) {
      prevScopedEnvRef.current = 'all';
      envFetchSeqRef.current += 1;
      quotaRefreshSeqRef.current += 1;
      setLiveQuotaRefreshError(null);
      setSelectedEnvId('all');
      setScopedDashboard(null);
      setScopedEnvKey('');
      setHoveredPt(null);
    }
  }, [normalizedSshHosts, selectedEnvId]);

  // Keep scoped dashboard isolated from global 'all' dashboard; trigger on env/reachability/data revision changes
  // rather than raw `dashboard` object identity to avoid doubling dashboard_summary traffic on every 20s poll.
  const dashboardRefreshMarker = [
    dashboard?.revision ?? '',
    dashboard?.remoteSyncRevision ?? dashboard?.usage?.remoteSyncRevision ?? '',
    dashboard?.environmentsRevision ?? dashboard?.usage?.environmentsRevision ?? '',
    dashboard?.remoteObservedVersion ?? '',
    dashboard?.usage?.todayTokens ?? 0,
    dashboard?.usage?.totalTokens ?? 0,
    dashboard?.usage?.requestCount ?? 0,
  ].join('|');
  useEffect(() => {
    if (selectedEnvId === 'all') {
      prevScopedEnvRef.current = 'all';
      envFetchSeqRef.current += 1;
      setScopedDashboard(null);
      setScopedEnvKey('');
      setScopedLoading(false);
      setScopedError(false);
      return;
    }
    if (!reachable) {
      setScopedLoading(false);
      return;
    }
    const seq = ++envFetchSeqRef.current;
    const targetEnv = selectedEnvId;
    if (prevScopedEnvRef.current !== targetEnv) {
      prevScopedEnvRef.current = targetEnv;
      setScopedDashboard(null);
      setScopedEnvKey('');
    }
    setScopedLoading(true);
    setScopedError(false);
    let cancelled = false;
    void fetchDashboard(false, targetEnv)
      .then((res) => {
        if (cancelled || envFetchSeqRef.current !== seq) return;
        if (res) {
          setScopedDashboard(res);
          setScopedEnvKey(targetEnv);
          setScopedError(false);
        } else {
          setScopedError(true);
        }
      })
      .finally(() => {
        if (!cancelled && envFetchSeqRef.current === seq) {
          setScopedLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selectedEnvId, reachable, dashboardRefreshMarker, scopedRetryNonce, fetchDashboard]);

  const handleSelectEnv = (nextEnv: string) => {
    quotaRefreshSeqRef.current += 1;
    setLiveQuotaRefreshError(null);
    setSelectedEnvId(nextEnv);
    setHoveredPt(null);
  };

  const effectiveDashboard =
    selectedEnvId === 'all'
      ? dashboard
      : scopedEnvKey === selectedEnvId
      ? scopedDashboard
      : null;
  const dashAccounts = effectiveDashboard?.accounts ?? dashboard?.accounts ?? null;
  const dashUsage = effectiveDashboard?.usage ?? null;
  const todayReport = selectedEnvId === 'all' ? usageByPeriod.today : undefined;
  const masked = Boolean(config.privacyMaskAccounts);

  const activeName = selectedSshHost
    ? selectedSshHost.email || selectedSshHost.name
      ? displayAccountIdentity(selectedSshHost.name, selectedSshHost.email, locale, masked).name
      : selectedSshHost.hostLabel
    : dashAccounts
    ? displayAccountIdentity(dashAccounts.activeName, dashAccounts.activeEmail, locale, masked).name
    : reachable
    ? t('overview.account.no_saved')
    : t('overview.loading_account');
  const rawActiveEmail = selectedSshHost
    ? selectedSshHost.email
    : (dashAccounts?.activeEmail ?? status.activeAccountEmail ?? '').trim();
  const activeEmail = rawActiveEmail ? (masked ? maskEmail(rawActiveEmail) : rawActiveEmail) : '';
  const activeTier = normalizeTier(
    selectedSshHost ? selectedSshHost.tier : (dashAccounts?.activeTier ?? status.activeSubscriptionTier),
    locale,
  );
  const privacyActionTitle = masked
    ? t('accounts.privacy.show')
    : t('accounts.privacy.hide');
  const privacyLabel = `${privacyActionTitle} (Ctrl+Shift+M)`;

  const contract = useMemo(
    () =>
      parseQuotaContract(
        (selectedSshHost ? selectedSshHost.raw : dashAccounts) as Record<string, unknown> | null,
        locale,
        { compact: true },
      ),
    [dashAccounts, locale, selectedSshHost],
  );

  const activeQuotaScope = resolveOverviewQuotaScope(selectedEnvId, selectedSshHost?.id);
  currentQuotaScopeRef.current = activeQuotaScope;

  const quotaUpdatedTs = selectedSshHost
    ? selectedSshHost.quotaLastUpdated
    : Number(dashAccounts?.quotaLastUpdated ?? dashAccounts?.lastUpdated ?? 0);
  quotaUpdatedTsRef.current = quotaUpdatedTs;

  const localBackendQuotaError = (dashAccounts?.quotaRefreshError || dashAccounts?.quota_refresh_error || '').trim();
  const currentScopeBackendError = selectedSshHost ? selectedSshHost.lastError : localBackendQuotaError;

  useEffect(() => {
    if (
      shouldClearScopedQuotaRefreshError({
        liveQuotaRefreshError,
        currentScope: activeQuotaScope,
        quotaUpdatedTs,
        backendError: currentScopeBackendError,
      })
    ) {
      setLiveQuotaRefreshError(null);
    }
  }, [activeQuotaScope, currentScopeBackendError, liveQuotaRefreshError, quotaUpdatedTs]);

  const showPrivacyToggle = shouldShowOverviewPrivacyToggle({
    rawActiveEmail,
    selectedSshHostLabel: selectedSshHost?.hostLabel,
    sshHostCount: normalizedSshHosts.length,
  });

  const heroQuotaRefreshError = resolveHeroQuotaRefreshError({
    selectedEnvId,
    selectedSshHost,
    liveQuotaRefreshError,
    localBackendError: localBackendQuotaError,
  });
  const heroStaleGroups = selectedSshHost
    ? []
    : (dashAccounts?.staleGroups ?? dashAccounts?.stale_groups ?? []);
  const usageQualityNotice = useMemo(() => {
    if (effectiveDashboard?.usageError) return maskText(effectiveDashboard.usageError);
    if (dashUsage?.availability === 'unavailable') return t('overview.usage.stats_unavailable');
    const failed = dashUsage?.failedDatabasesCount ?? 0;
    const skipped = dashUsage?.skippedLargeRecords ?? 0;
    const unknown = dashUsage?.unknownTimeRecords ?? 0;
    if (failed > 0 || skipped > 0 || unknown > 0) {
      return [
        failed > 0 ? t('usage.scope.failed_dbs', { count: failed }) : '',
        skipped > 0 ? t('usage.scope.skipped_records', { count: skipped }) : '',
        unknown > 0 ? t('usage.scope.unknown_time', { count: unknown }) : '',
      ]
        .filter(Boolean)
        .join(' · ');
    }
    return '';
  }, [dashUsage, effectiveDashboard?.usageError, maskText, t]);

  // Build 24h hourly points
  const hourlyPoints = useMemo<TrendBarPoint[]>(
    () =>
      bucketHourlyTrends(dashUsage?.todayHourly ?? todayReport?.todayHourly ?? [], 'tokens', locale, {
        formatTooltip: (hh) => t('menu_panel.trend.today_key', { time: `${hh}:00` }),
      }),
    [dashUsage, todayReport, locale, t],
  );

  const peakPoint = useMemo(() => {
    let best: TrendBarPoint | null = null;
    for (const p of hourlyPoints) {
      if (p.value > 0 && (!best || p.value > best.value)) best = p;
    }
    return best;
  }, [hourlyPoints]);

  const currentHourPt = hourlyPoints[new Date().getHours()] ?? hourlyPoints[hourlyPoints.length - 1];
  const activeTrendPoint = hoveredPt ?? currentHourPt;

  const activeModels = useMemo(() => {
    const raw = dashUsage?.todayByModel ?? todayReport?.byModel ?? todayReport?.models ?? [];
    return sortModelsByUsage(foldThinkingVariants(raw)).filter(
      (m) => m.totalTokens > 0 || m.requestCount > 0,
    );
  }, [dashUsage, todayReport]);

  const totalModelTokens = activeModels.reduce((s, m) => s + m.totalTokens, 0);

  const todayTokens = dashUsage?.todayTokens ?? todayReport?.summary?.totalTokens ?? 0;
  const totalTokens = dashUsage?.totalTokens ?? 0;
  const todayCost = dashUsage?.estimatedUsd ?? todayReport?.summary?.estimatedUsd ?? 0;
  const totalCost = dashUsage?.allTimeEstimatedUsd ?? 0;
  const todayReqs = dashUsage?.requestCount ?? todayReport?.summary?.requestCount ?? 0;
  const totalReqs = dashUsage?.totalRequestCount ?? 0;
  const { hideMetrics: hideUsageMetrics, loadingMetrics: loadingUsageMetrics } = resolveOverviewUsageDisplayState({
    reachable,
    selectedEnvId,
    hasEffectiveDashboard: Boolean(effectiveDashboard),
    hasUsageData: Boolean(dashUsage),
    hasTodayReport: Boolean(todayReport),
    usageAvailability: dashUsage?.availability ?? todayReport?.summary?.availability ?? null,
    hasUsageError: Boolean(effectiveDashboard?.usageError),
    scopedLoading,
    scopedError,
  });

  const hudOn = status.hudEnabled !== false;

  const reclaimableBytes =
    (maintenanceScan?.buckets?.runtimeCache?.clearableBytes ?? maintenanceScan?.safeBytes ?? 0);

  const statusPill = (() => {
    if (!reachable) return { label: t('status.disconnected'), cls: 'gb-pill-danger' };
    switch (status.mode) {
      case 'connected':
        return {
          label: t('status.connected'),
          cls: 'gb-pill-success',
        };
      case 'debug-port-missing':
        return { label: t('status.debug_port_missing'), cls: 'gb-pill-warning' };
      case 'waiting':
      case 'waiting-window':
      case 'waiting-app':
        return { label: t('status.waiting_app'), cls: 'gb-pill-neutral' };
      default:
        return { label: status.message || t('status.waiting'), cls: 'gb-pill-neutral' };
    }
  })();

  return (
    <div className="gb-page-inner gb-fade-in">
      {/* Page Header + Compact Status & Quick Controls */}
      <div className="gb-page-header" style={{ flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <h1 className="gb-page-title">{t('overview.title')}</h1>
          <span className={`gb-pill ${statusPill.cls}`}>{statusPill.label}</span>
          {!reachable && (
            <button
              type="button"
              className="gb-btn gb-btn-sm"
              disabled={reconnecting}
              onClick={() => void reconnectBackend()}
            >
              <WifiOff size={12} />
              <span>{t('common.reconnect')}</span>
            </button>
          )}
        </div>

        {/* Compact Quick Toggles: HUD / Quick Cache Maintenance */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="gb-btn gb-btn-sm"
            disabled={!reachable}
            style={
              hudOn
                ? { background: 'var(--blue-soft)', color: 'var(--blue-text)', borderColor: 'var(--blue-border)' }
                : undefined
            }
            onClick={() => void toggleHud(!hudOn)}
            title={t('settings.hud.subtitle')}
          >
            <LayoutDashboard size={12} />
            <span>{t('settings.hud.title')}</span>
          </button>

          <button
            type="button"
            className="gb-btn gb-btn-sm"
            disabled={!reachable}
            onClick={() => setMaintenanceOpen(true)}
            title={t('settings.storage.default_subtitle')}
          >
            <HardDrive size={12} />
            <span>
              {reclaimableBytes >= 10 * 1024 * 1024
                ? t('settings.storage.reclaimable', { size: formatBytes(reclaimableBytes) })
                : t('settings.storage.title')}
            </span>
          </button>
        </div>
      </div>

      {/* Debug Port Missing Guidance Banner */}
      {status.mode === 'debug-port-missing' && (
        <DebugPortBanner
          title={t('status.debug_port_missing')}
          body={t('debug_port_missing.banner_body')}
          buttonLabel={t('assistant.safe_relaunch_btn')}
          busy={relaunching}
          onRelaunch={() => void triggerSafeRelaunch()}
        />
      )}

      {/* SSH Remote Companion & Compact Environment Picker Strip */}
      {normalizedSshHosts.length > 0 && (() => {
        const offlineSshHosts = normalizedSshHosts.filter((h) => h.state !== 'online' && h.state !== 'auth_expired');
        const envSummaryText = `${
          selectedSshHost
            ? t('overview.ssh.remote_summary', { host: selectedSshHost.hostLabel })
            : selectedEnvId === 'local'
            ? t('overview.ssh.local_only_summary')
            : onlineSshHosts.length > 0
            ? t('overview.ssh.companion_summary', { online: onlineSshHosts.length })
            : t('overview.ssh.local_only_summary')
        }${
          selectedEnvId === 'all' && offlineSshCount > 0
            ? t('overview.ssh.companion_offline_suffix', { count: offlineSshCount })
            : ''
        }`;
        return (
          <div
            className="gb-card"
            data-testid="win-overview-ssh-strip"
            style={{
              padding: '8px 14px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
              <div
                className="gb-icon-badge gb-icon-badge-sm"
                style={{
                  background: onlineSshHosts.length > 0 ? 'var(--success-soft)' : 'var(--subcard)',
                  border: `0.5px solid ${onlineSshHosts.length > 0 ? 'var(--success-border)' : 'var(--border-strong)'}`,
                  color: onlineSshHosts.length > 0 ? 'var(--success)' : 'var(--text-secondary)',
                }}
              >
                <Server size={11.5} />
              </div>
              <select
                className="gb-select"
                data-testid="win-overview-env-select"
                aria-label={t('ssh.picker.a11y')}
                style={{ height: 26, fontSize: 11.5, maxWidth: 196, minWidth: 108, flexShrink: 0 }}
                value={selectedEnvId}
                onChange={(e) => handleSelectEnv(e.target.value)}
              >
                <option value="all">{t('usage.env.all')}</option>
                <option value="local">{t('ssh.scope.local')}</option>
                {onlineSshHosts.length > 0 && (
                  <optgroup label={t('ssh.picker.group.online')}>
                    {onlineSshHosts.map((host) => (
                      <option key={host.id} value={host.id}>
                        {host.state === 'auth_expired'
                          ? `${host.hostLabel} · ${t(sshStateI18nKey(host.state))}`
                          : host.hostLabel}
                      </option>
                    ))}
                  </optgroup>
                )}
                {offlineSshHosts.length > 0 && (
                  <optgroup label={t('ssh.picker.group.offline')}>
                    {offlineSshHosts.map((host) => (
                      <option key={host.id} value={host.id}>
                        {host.hostLabel} · {t(sshStateI18nKey(host.state))}
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
              <span
                className="gb-ellipsis-text"
                title={envSummaryText}
                style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--text-secondary)', flex: 1, minWidth: 0 }}
              >
                {envSummaryText}
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                disabled={!reachable || remoteSyncing}
                onClick={() => void refreshRemoteEnvironments(selectedSshHost?.id)}
              >
                <RotateCw size={11.5} className={remoteSyncing ? 'gb-spin' : undefined} />
                <span>{t('common.refresh')}</span>
              </button>
              <button
                type="button"
                className="gb-btn gb-btn-ghost gb-btn-sm"
                onClick={() => setActivePage('usage')}
              >
                <span>{t('overview.ssh.view_btn')}</span>
              </button>
            </div>
          </div>
        );
      })()}

      {/* Hero Account & Quota Card */}
      <div className="gb-card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, flexWrap: 'wrap' }}>
              <span
                key={`name-${masked ? 'm' : 'p'}`}
                className="gb-privacy-text-fade"
                style={{
                  fontSize: 16,
                  fontWeight: 700,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {activeName}
              </span>
              <TierBadge tier={activeTier} />
              {selectedSshHost && (
                <span
                  className={`gb-pill gb-pill-truncate ${sshStatePillClass(selectedSshHost.state)}`}
                  title={selectedSshHost.hostLabel}
                >
                  <span className="gb-ellipsis-text">
                    {t('ssh.context.remote', { host: selectedSshHost.hostLabel })} · {t(sshStateI18nKey(selectedSshHost.state))}
                  </span>
                </span>
              )}
              {showPrivacyToggle && (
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
                    {masked ? <EyeOff size={13} /> : <Eye size={13} />}
                  </span>
                </button>
              )}
            </div>
            {(activeEmail || selectedSshHost || contract.displayGroups.length > 0 || Boolean(dashboard?.accountsError) || !reachable) && (
              <div
                key={`email-${masked ? 'm' : 'p'}`}
                className="selectable gb-privacy-text-fade"
                style={{
                  fontSize: 12,
                  color: 'var(--text-secondary)',
                  marginTop: 2,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {activeEmail || (selectedSshHost ? t('ssh.context.remote_readonly_badge') : t('overview.account.add_hint'))}
              </div>
            )}
          </div>
          <button
            type="button"
            className="gb-btn gb-btn-sm"
            disabled={!reachable || (selectedSshHost ? remoteSyncing : quotaRefreshing)}
            onClick={() => {
              const targetScope = activeQuotaScope;
              const seq = ++quotaRefreshSeqRef.current;
              const tsAtStart = quotaUpdatedTsRef.current;
              setLiveQuotaRefreshError((prev) => (prev && prev.scope === targetScope ? null : prev));
              void (selectedSshHost
                ? refreshRemoteEnvironments(selectedSshHost.id, { rethrow: true })
                : refreshAllQuotas({ rethrow: true })
              ).catch((err: unknown) => {
                if (
                  !shouldApplyScopedQuotaRefreshError({
                    requestSeq: seq,
                    currentSeq: quotaRefreshSeqRef.current,
                    targetScope,
                    currentScope: currentQuotaScopeRef.current,
                  })
                ) {
                  return;
                }
                const message = (err instanceof Error ? err.message : String(err)).trim();
                if (!message) return;
                setLiveQuotaRefreshError({
                  scope: targetScope,
                  message,
                  quotaUpdatedTsAtError: Math.max(tsAtStart, quotaUpdatedTsRef.current),
                });
              });
            }}
          >
            <RotateCw
              size={12}
              className={(selectedSshHost ? remoteSyncing : quotaRefreshing) ? 'gb-spin' : undefined}
            />
            <span>{t('common.refresh_quota')}</span>
          </button>
        </div>

        <div className="gb-divider" />

        {contract.displayGroups.length > 0 ? (
          <QuotaGroupsGrid
            coreGroups={contract.coreGroups}
            standaloneGroups={contract.standaloneGroups}
            locale={locale}
            isDark={isDark}
            compact
          />
        ) : (
          <div style={{ fontSize: 12, color: 'var(--text-secondary)', padding: '6px 0' }}>
            {dashboard?.accountsError
              ? maskText(dashboard.accountsError)
              : selectedSshHost
              ? t('ssh.context.remote_no_quota')
              : !reachable
              ? t('overview.status.offline')
              : t('overview.account.add_hint')}
          </div>
        )}

        {/* Hero Quota Alerts: quotaRefreshError / quotaWarnings / stale_groups / standbyMode (VC-P2-33, VC-P1-32) */}
        {(() => {
          const heroWarningSummary = formatQuotaWarningSummary(
            contract,
            locale,
            heroQuotaRefreshError ? [heroQuotaRefreshError] : [],
            { suppressCarriedGroups: heroStaleGroups.length > 0 },
          );
          if (!heroQuotaRefreshError && heroStaleGroups.length === 0 && !heroWarningSummary) {
            return null;
          }
          return (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11, color: 'var(--warning)' }}>
              {heroQuotaRefreshError && <div>{maskText(heroQuotaRefreshError)}</div>}
              {heroStaleGroups.length > 0 && (
                <div>{t('overview.status.stale_groups', { count: heroStaleGroups.length })}</div>
              )}
              {heroWarningSummary && <div>{maskText(heroWarningSummary)}</div>}
            </div>
          );
        })()}

        {quotaUpdatedTs > 0 && (
          <div className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
            {contract.standbyMode === 'snapshot_cooldown_elapsed'
              ? t('accounts.standby.reset_passed')
              : contract.standbyMode === 'snapshot_cooling'
              ? t('accounts.standby.recorded_at', { time: formatShortDateTime(quotaUpdatedTs) })
              : t('common.updated_at', { time: formatShortDateTime(quotaUpdatedTs) })}
          </div>
        )}
      </div>

      {selectedEnvId !== 'all' && !effectiveDashboard && scopedError && (
        <div
          className="gb-subcard"
          data-testid="win-overview-scoped-error"
          style={{
            padding: '8px 12px',
            fontSize: 11.5,
            color: 'var(--warning)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <span>{t('overview.usage.stats_unavailable')}</span>
          <button
            type="button"
            className="gb-btn gb-btn-sm"
            disabled={!reachable || scopedLoading}
            onClick={() => setScopedRetryNonce((n) => n + 1)}
          >
            {t('insights.ui.retry')}
          </button>
        </div>
      )}

      {usageQualityNotice && (
        <div
          className="gb-subcard"
          style={{
            padding: '8px 12px',
            fontSize: 11.5,
            color: 'var(--warning)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <span>{usageQualityNotice}</span>
          <button type="button" className="gb-btn gb-btn-ghost gb-btn-sm" onClick={() => setActivePage('usage')}>
            {t('overview.ssh.view_btn')}
          </button>
        </div>
      )}

      <OverviewUsageBentoRow
        locale={locale}
        isDark={isDark}
        t={t}
        setActivePage={setActivePage}
        hideMetrics={hideUsageMetrics}
        loadingMetrics={loadingUsageMetrics}
        todayTokens={todayTokens}
        totalTokens={totalTokens}
        todayCost={todayCost}
        totalCost={totalCost}
        todayReqs={todayReqs}
        totalReqs={totalReqs}
        hourlyPoints={hourlyPoints}
        peakPoint={peakPoint}
        activeTrendPoint={activeTrendPoint}
        setHoveredPt={setHoveredPt}
        activeModels={activeModels}
        totalModelTokens={totalModelTokens}
      />

      <MaintenanceModal open={maintenanceOpen} onClose={() => setMaintenanceOpen(false)} />
    </div>
  );
}
