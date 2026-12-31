import { AlertTriangle } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  useAccountsState,
  useAppActions,
  useAppShell,
  useLiveStatus,
  useUsageState,
} from '../context/AppContext';
import { CUSTOM_DATE_PRESETS, getCustomDatePresetRange, type CustomDatePreset } from '../lib/date';
import {
  defaultCustomDateRange,
  formatCompactCount,
  formatCompactTokens,
  formatInteger,
  usageScopeText,
} from '../lib/format';
import {
  normalizeSshEnvironment,
  sshStateSortOrder,
} from '../lib/ssh';
import type {
  AvailableAccountUsageOption,
  UsagePeriodKey,
} from '../lib/types';
import type { UsageQuotaCycleOption } from '../lib/usage-cycles';
import { PricingSyncModal } from '../sheets/PricingSyncModal';
import { QuotaEquivalenceModal } from '../sheets/QuotaEquivalenceModal';
import { UsageLogModal } from '../sheets/UsageLogModal';
import {
  SUPPRESSED_PRICING_WARNING_CODES,
  isLegacyWarningText,
  useUsageVisualMetrics,
} from './usage/usage-derivations';
import { useUsageQuotaCycles } from './usage/useUsageQuotaCycles';
import { useUsagePageActions } from './usage/useUsagePageActions';
import { useUsageScopedReport } from './usage/useUsageScopedReport';
import { UsageHeaderBar } from './usage/UsageHeaderBar';
import { UsageMetricsAndModels } from './usage/UsageMetricsAndModels';
import { resolveUsageOfflineState } from './usage/usage-offline-helpers';

export function UsagePage() {
  const { t, locale, isDark, config, maskText } = useAppShell();
  const { reachable, reconnecting, dashboard, sshEnvironments, remoteSyncing } = useLiveStatus();
  const { accounts, activeAccountId, quotaRefreshing, refreshingAccountIds } = useAccountsState();
  const { usageByPeriod, usageLoading, usageErrors } = useUsageState();
  const {
    fetchUsage,
    reconnectBackend,
    refreshRemoteEnvironments,
    refreshSingleAccountQuota,
    refreshAllQuotas,
    showToast,
  } = useAppActions();

  const [period, setPeriod] = useState<UsagePeriodKey>('today');
  const [{ startDate: defaultStart, endDate: defaultEnd }] = useState(() => defaultCustomDateRange());
  const [customStartDate, setCustomStartDate] = useState<string>(defaultStart);
  const [customEndDate, setCustomEndDate] = useState<string>(defaultEnd);
  const [activeQuotaCycle, setActiveQuotaCycle] = useState<UsageQuotaCycleOption | null>(null);
  const [selectedCalendarPreset, setSelectedCalendarPreset] = useState<CustomDatePreset | null>(null);
  const accountBeforeCycleRef = useRef<string | null>(null);
  const environmentBeforeCycleRef = useRef<string | null>(null);
  const [effortSplit, setEffortSplit] = useState<boolean>(false);
  const [environmentId, setEnvironmentId] = useState<string>('all');
  const [accountId, setAccountId] = useState<string>('all');
  const [chartMetric, setChartMetric] = useState<'tokens' | 'requests'>('tokens');
  const [logOpen, setLogOpen] = useState(false);
  const [pricingOpen, setPricingOpen] = useState(false);
  const [quotaEstOpen, setQuotaEstOpen] = useState(false);
  const [customPopoverOpen, setCustomPopoverOpen] = useState(false);
  const [scopeMenuOpen, setScopeMenuOpen] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [isHeaderScrolled, setIsHeaderScrolled] = useState(false);
  const [isPeriodSegmentFolded, setIsPeriodSegmentFolded] = useState(false);
  const stickyHeaderRef = useRef<HTMLDivElement>(null);
  const headerRowRef = useRef<HTMLDivElement>(null);
  const headerTitleRef = useRef<HTMLHeadingElement>(null);
  const scopeMenuRef = useRef<HTMLDivElement>(null);
  const scopeTriggerRef = useRef<HTMLButtonElement>(null);
  const periodSegRef = useRef<HTMLDivElement>(null);
  const customPopoverRef = useRef<HTMLDivElement>(null);
  const customTriggerRef = useRef<HTMLButtonElement>(null);
  const headerActionsRef = useRef<HTMLDivElement>(null);
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const measuredSegWidthRef = useRef<Record<string, number>>({});
  const measuredMoreWidthRef = useRef<Record<string, number>>({});

  useEffect(() => {
    if (!scopeMenuOpen) return;
    const onPointerDown = (ev: MouseEvent) => {
      if (scopeMenuRef.current && !scopeMenuRef.current.contains(ev.target as Node)) {
        setScopeMenuOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setScopeMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [scopeMenuOpen]);

  useEffect(() => {
    if (!exportMenuOpen) return;
    const onPointerDown = (ev: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(ev.target as Node)) {
        setExportMenuOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setExportMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [exportMenuOpen]);

  useEffect(() => {
    const scroller = stickyHeaderRef.current?.closest('.gb-page-scroll') as HTMLElement | null;
    if (!scroller) return;
    const onScroll = () => setIsHeaderScrolled(scroller.scrollTop > 2);
    onScroll();
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => scroller.removeEventListener('scroll', onScroll);
  }, []);

  useEffect(() => {
    if (period !== 'custom') {
      setCustomPopoverOpen(false);
    }
  }, [period]);

  const {
    scopedReport,
    scopedQueryKey,
    hasExactCycle,
    customRangeDays,
    isCustomInvalid,
    isScoped,
    currentQueryKey,
    report,
    loading,
    readError,
    lastSuccessAt,
    handleRefreshUsage,
  } = useUsageScopedReport({
    period,
    environmentId,
    accountId,
    customStartDate,
    customEndDate,
    activeQuotaCycle,
    reachable,
    usageByPeriod,
    usageLoading,
    usageErrors,
    fetchUsage,
  });

  const { quotaContext, quotaCycleOptions } = useUsageQuotaCycles({
    accounts,
    activeAccountId,
    accountId,
    environmentId,
    dashboard,
    sshEnvironments,
    locale,
    activeQuotaCycle,
    setActiveQuotaCycle,
    setCustomStartDate,
    setCustomEndDate,
    environmentBeforeCycleRef,
  });

  const matchedCalendarPreset = useMemo<CustomDatePreset | null>(() => {
    if (activeQuotaCycle) return null;
    if (selectedCalendarPreset) {
      const r = getCustomDatePresetRange(selectedCalendarPreset, undefined, locale);
      if (customStartDate === r.start && customEndDate === r.end) return selectedCalendarPreset;
    }
    for (const preset of CUSTOM_DATE_PRESETS) {
      const r = getCustomDatePresetRange(preset, undefined, locale);
      if (customStartDate === r.start && customEndDate === r.end) return preset;
    }
    return null;
  }, [activeQuotaCycle, selectedCalendarPreset, customStartDate, customEndDate, locale]);

  const normalizedSshHosts = useMemo(() => {
    const fallback = t('ssh.remote_fallback');
    const masked = Boolean(config.privacyMaskAccounts);
    const seen = new Map<string, ReturnType<typeof normalizeSshEnvironment>>();
    for (const env of sshEnvironments) {
      const norm = normalizeSshEnvironment(env, fallback, { masked, locale });
      if (norm.id) seen.set(norm.id, norm);
    }
    const baseReport = period === 'custom' ? scopedReport : usageByPeriod[period];
    for (const av of baseReport?.availableEnvironments ?? baseReport?.available_environments ?? []) {
      const norm = normalizeSshEnvironment(av, fallback, { masked, locale });
      if (norm.id && norm.id !== 'local' && norm.id !== 'all' && !seen.has(norm.id)) {
        seen.set(norm.id, norm);
      }
    }
    return Array.from(seen.values()).sort(
      (a, b) => sshStateSortOrder(b.state) - sshStateSortOrder(a.state) || a.hostLabel.localeCompare(b.hostLabel),
    );
  }, [config.privacyMaskAccounts, locale, period, scopedReport, sshEnvironments, t, usageByPeriod]);

  const selectedSshHost = useMemo(
    () => normalizedSshHosts.find((h) => h.id === environmentId) ?? null,
    [environmentId, normalizedSshHosts],
  );
  const summary = report?.summary ?? {};
  const {
    isInitialLoading,
    isDbUnavailable,
    isUnavailable,
    offlineBannerKind,
  } = resolveUsageOfflineState({
    reachable,
    hasReport: Boolean(report),
    hasReadError: Boolean(readError),
    loading,
    availability: summary.availability ?? null,
  });

  // VC-P2-43: Align account dropdown with macOS Usage.swift (exclude 'unattributed' option)
  const availableAccountOptions = useMemo<AvailableAccountUsageOption[]>(() => {
    const seen = new Map<string, AvailableAccountUsageOption>();
    const fixedReport = period === 'custom' ? undefined : usageByPeriod[period];
    const rawLists = [
      fixedReport?.availableAccounts,
      fixedReport?.available_accounts,
      report?.availableAccounts,
      report?.available_accounts,
    ];
    for (const list of rawLists) {
      for (const item of list ?? []) {
        const id = String(item?.id ?? '').trim();
        if (!id || id === 'all' || id === 'unattributed' || seen.has(id)) continue;
        seen.set(id, item);
      }
    }
    if (seen.size === 0 && accounts.length > 0) {
      for (const acc of accounts) {
        if (!acc.id || seen.has(acc.id)) continue;
        seen.set(acc.id, {
          id: acc.id,
          label: acc.email || acc.name || acc.id,
          email: acc.email,
          name: acc.name ?? null,
          type: 'account',
        });
      }
    }
    return Array.from(seen.values());
  }, [accounts, period, report, usageByPeriod]);

  const totalTokens = summary.totalTokens ?? 0;
  const promptTokens = summary.promptTokens ?? 0;
  const outputTokens = summary.candidatesTokens ?? 0;
  const cachedTokens = summary.cachedTokens ?? 0;
  const cacheWriteTokens = summary.cacheWriteTokens ?? 0;
  const requestCount = summary.requestCount ?? 0;
  const estimatedUsd = summary.estimatedUsd ?? 0;
  const cacheDenom = promptTokens + cachedTokens + cacheWriteTokens;
  const cacheHitRate =
    summary.cacheHitRate ?? (cacheDenom > 0 ? (cachedTokens / cacheDenom) * 100 : 0);

  const avgOutputTps =
    summary.avgOutputTps ??
    summary.avg_output_tps ??
    summary.medianOutputTps ??
    summary.median_output_tps ??
    report?.avgOutputTps ??
    report?.avg_output_tps ??
    report?.medianOutputTps ??
    report?.median_output_tps ??
    null;
  const speedSampleCount =
    Number(
      summary.speedSampleCount ??
        summary.speed_sample_count ??
        report?.speedSampleCount ??
        report?.speed_sample_count ??
        0,
    ) || 0;
  const avgOutputTpsValue =
    typeof avgOutputTps === 'number' && Number.isFinite(avgOutputTps) && avgOutputTps > 0
      ? avgOutputTps.toFixed(1)
      : null;
  const speedOutputTokens =
    Number(
      summary.speedOutputTokens ??
        summary.speed_output_tokens ??
        report?.speedOutputTokens ??
        report?.speed_output_tokens ??
        0,
    ) || 0;
  const requestCountText = formatCompactCount(requestCount, locale, 100_000);
  const requestFullText = t('usage.requests.value', { count: requestCountText });
  const requestSuffix = requestFullText.startsWith(requestCountText)
    ? requestFullText.slice(requestCountText.length)
    : '';
  const requestsSubcardTooltip =
    !isUnavailable && requestCount > 0
      ? t('usage.requests.subcard_tooltip', {
          count: formatInteger(requestCount, locale),
          avg: formatCompactTokens(Math.round(totalTokens / requestCount), locale, true),
        })
      : undefined;
  const speedSubcardTooltip =
    !isUnavailable && avgOutputTpsValue && speedSampleCount > 0
      ? speedOutputTokens > 0
        ? t('usage.speed.subcard_tooltip_tokens', {
            count: formatInteger(speedSampleCount, locale),
            tokens: formatCompactTokens(speedOutputTokens, locale, true),
          })
        : t('usage.speed.subcard_tooltip', {
            count: formatInteger(speedSampleCount, locale),
          })
      : undefined;

  const {
    hasThinkingEffortVariants,
    showEffortSplit,
    modelRows,
    trendPoints,
    donutSlices,
    donutPercentages,
    effectiveTotalUsd,
    effectiveUnpricedCount,
    isAllUnpriced,
    isPartialCost,
    outdatedModelsCount,
  } = useUsageVisualMetrics({
    summary,
    report,
    period,
    activeQuotaCycle,
    hasExactCycle,
    customStartDate,
    customEndDate,
    customRangeDays,
    isUnavailable,
    isDark,
    effortSplit,
    chartMetric,
    estimatedUsd,
    locale,
    t,
  });

  const filteredPricingWarnings = useMemo(() => {
    const rawWarnings = Array.isArray(summary.pricing_warnings) ? summary.pricing_warnings : [];
    const warningCodes = Array.isArray(summary.pricing_warning_codes) ? summary.pricing_warning_codes : null;
    if (warningCodes && warningCodes.length === rawWarnings.length) {
      return rawWarnings.filter(
        (text, idx) => !SUPPRESSED_PRICING_WARNING_CODES.has(warningCodes[idx]) && !isLegacyWarningText(text),
      );
    }
    return rawWarnings.filter((text) => !isLegacyWarningText(text));
  }, [summary.pricing_warnings, summary.pricing_warning_codes]);

  const envBreakdown =
    report?.environmentBreakdown ??
    report?.environment_breakdown ??
    report?.environmentShareBreakdown ??
    summary.environmentBreakdown ??
    summary.environment_breakdown ??
    summary.environmentShareBreakdown;
  const envLocalSharePct = Number(envBreakdown?.localSharePct ?? envBreakdown?.local_share_pct ?? 0) || 0;
  const envSshSharePct = Number(envBreakdown?.sshSharePct ?? envBreakdown?.ssh_share_pct ?? 0) || 0;
  const envHasSshData =
    Boolean(envBreakdown?.hasSshData ?? envBreakdown?.has_ssh_data) ||
    envSshSharePct > 0 ||
    (Number(envBreakdown?.sshTokens ?? envBreakdown?.ssh_tokens ?? 0) || 0) > 0;

  const failedDbs = summary.failedDatabasesCount ?? summary.failed_databases_count ?? 0;
  const skippedRecs = summary.skippedLargeRecords ?? summary.skipped_large_records ?? 0;
  const unknownRecs = summary.unknownTimeRecords ?? 0;
  const scannedDbs = summary.databasesScanned ?? summary.databases_scanned ?? 0;
  const discoveredDbs = summary.databasesDiscovered ?? summary.databases_discovered ?? scannedDbs;
  const hasScopeIssue =
    failedDbs > 0 || skippedRecs > 0 || unknownRecs > 0 || (discoveredDbs > 0 && scannedDbs < discoveredDbs);
  const hasFooterNotice =
    isDbUnavailable ||
    summary.availability === 'cached' ||
    hasScopeIssue ||
    effectiveUnpricedCount > 0 ||
    filteredPricingWarnings.length > 0;

  const hasSnapshotId = Boolean(report && (report.snapshotId || report.snapshot_id));
  const canExport =
    Boolean(report) &&
    hasSnapshotId &&
    !isUnavailable &&
    !loading &&
    !isCustomInvalid &&
    (!isScoped || scopedQueryKey === currentQueryKey);

  const {
    handleExport,
    restoreScopeBeforeQuotaCycleIfNeeded,
    handleSelectQuotaCycle,
    applyCustomDatePreset,
    handleApplyCustomDates,
    handleAccountSelectChange,
    hasSshEnvs,
    showAccountSection,
    showScopePill,
    formattedAccountItems,
    envShareTextById,
    scopeTriggerState,
    customButtonLabel,
    commonPopoverPeriods,
  } = useUsagePageActions({
    canExport,
    report,
    period,
    setPeriod,
    activeQuotaCycle,
    setActiveQuotaCycle,
    customStartDate,
    setCustomStartDate,
    customEndDate,
    setCustomEndDate,
    setSelectedCalendarPreset,
    setCustomPopoverOpen,
    setExportMenuOpen,
    config,
    availableAccountOptions,
    accounts,
    sshEnvironments,
    normalizedSshHosts,
    selectedSshHost,
    accountId,
    setAccountId,
    environmentId,
    setEnvironmentId,
    envBreakdown,
    envLocalSharePct,
    envSshSharePct,
    envHasSshData,
    usageByPeriod,
    matchedCalendarPreset,
    showEffortSplit,
    isPeriodSegmentFolded,
    setIsPeriodSegmentFolded,
    accountBeforeCycleRef,
    environmentBeforeCycleRef,
    headerRowRef,
    headerTitleRef,
    headerActionsRef,
    scopeTriggerRef,
    periodSegRef,
    customTriggerRef,
    measuredSegWidthRef,
    measuredMoreWidthRef,
    showToast,
    locale,
    t,
  });


  const trendHeadingText =
    period === 'custom' && activeQuotaCycle
      ? activeQuotaCycle.trendTitle
      : t(`usage.trend_title.${period}`);

  const trendRangeSubtext =
    period === 'custom'
      ? activeQuotaCycle
        ? [
            activeQuotaCycle.rangeSummaryText,
            activeQuotaCycle.countdownText,
            activeQuotaCycle.familyKey !== 'all' ? t('usage.custom.cycle.all_models_note') : '',
          ]
            .filter(Boolean)
            .join(' · ')
        : !isCustomInvalid && customRangeDays !== null
        ? `${customStartDate} → ${customEndDate} · ${
            customRangeDays === 1
              ? t('usage.custom.single_day')
              : t('usage.custom.days_count', { days: customRangeDays })
          }`
        : ''
      : '';

  const cacheWritePart =
    cacheWriteTokens > 0
      ? t('usage.tokens.cache_write_part', { count: formatCompactTokens(cacheWriteTokens, locale, true) })
      : '';

  return (
    <div className="gb-page-inner gb-fade-in">
      <UsageHeaderBar
        stickyHeaderRef={stickyHeaderRef}
        headerRowRef={headerRowRef}
        headerTitleRef={headerTitleRef}
        headerActionsRef={headerActionsRef}
        scopeMenuRef={scopeMenuRef}
        scopeTriggerRef={scopeTriggerRef}
        periodSegRef={periodSegRef}
        customTriggerRef={customTriggerRef}
        customPopoverRef={customPopoverRef}
        exportMenuRef={exportMenuRef}
        environmentBeforeCycleRef={environmentBeforeCycleRef}
        isHeaderScrolled={isHeaderScrolled}
        isPeriodSegmentFolded={isPeriodSegmentFolded}
        showScopePill={showScopePill}
        hasSshEnvs={hasSshEnvs}
        showAccountSection={showAccountSection}
        scopeMenuOpen={scopeMenuOpen}
        setScopeMenuOpen={setScopeMenuOpen}
        scopeTriggerState={scopeTriggerState}
        normalizedSshHosts={normalizedSshHosts}
        selectedSshHost={selectedSshHost}
        environmentId={environmentId}
        setEnvironmentId={setEnvironmentId}
        envShareTextById={envShareTextById}
        accountId={accountId}
        formattedAccountItems={formattedAccountItems}
        handleAccountSelectChange={handleAccountSelectChange}
        period={period}
        setPeriod={setPeriod}
        activeQuotaCycle={activeQuotaCycle}
        setActiveQuotaCycle={setActiveQuotaCycle}
        restoreScopeBeforeQuotaCycleIfNeeded={restoreScopeBeforeQuotaCycleIfNeeded}
        customPopoverOpen={customPopoverOpen}
        setCustomPopoverOpen={setCustomPopoverOpen}
        customButtonLabel={customButtonLabel}
        customStartDate={customStartDate}
        customEndDate={customEndDate}
        isCustomInvalid={isCustomInvalid}
        matchedCalendarPreset={matchedCalendarPreset}
        commonPopoverPeriods={commonPopoverPeriods}
        quotaCycleOptions={quotaCycleOptions}
        applyCustomDatePreset={applyCustomDatePreset}
        handleApplyCustomDates={handleApplyCustomDates}
        handleSelectQuotaCycle={handleSelectQuotaCycle}
        exportMenuOpen={exportMenuOpen}
        setExportMenuOpen={setExportMenuOpen}
        canExport={canExport}
        handleExport={handleExport}
        loading={loading}
        reachable={reachable}
        remoteSyncing={remoteSyncing}
        readError={readError}
        report={report}
        lastSuccessAt={lastSuccessAt}
        handleRefreshUsage={handleRefreshUsage}
        refreshRemoteEnvironments={refreshRemoteEnvironments}
        locale={locale}
        t={t}
        maskText={maskText}
      />

      {offlineBannerKind && (
        <div
          role="alert"
          data-testid="win-usage-offline-banner"
          className="gb-card"
          style={{
            padding: '10px 14px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            borderColor: 'var(--warning-border)',
            background: 'var(--warning-soft)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, fontSize: 12, color: 'var(--warning)' }}>
            <AlertTriangle size={14} style={{ flexShrink: 0 }} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {offlineBannerKind === 'offline_cached'
                ? `${t('menu_panel.usage.service_offline')} · ${t('usage.status.cached_record')}`
                : t('menu_panel.usage.service_offline')}
            </span>
          </div>
          <button
            type="button"
            className="gb-btn gb-btn-sm"
            data-testid="win-usage-reconnect-btn"
            disabled={reconnecting}
            onClick={() => void reconnectBackend()}
          >
            {t('common.reconnect')}
          </button>
        </div>
      )}

      <UsageMetricsAndModels
        period={period}
        report={report}
        readError={readError}
        summary={summary}
        isUnavailable={isUnavailable}
        isInitialLoading={isInitialLoading}
        isCustomInvalid={isCustomInvalid}
        isAllUnpriced={isAllUnpriced}
        isPartialCost={isPartialCost}
        effectiveUnpricedCount={effectiveUnpricedCount}
        outdatedModelsCount={outdatedModelsCount}
        totalTokens={totalTokens}
        promptTokens={promptTokens}
        cachedTokens={cachedTokens}
        outputTokens={outputTokens}
        cacheWritePart={cacheWritePart}
        estimatedUsd={estimatedUsd}
        cacheHitRate={cacheHitRate}
        requestCount={requestCount}
        requestCountText={requestCountText}
        requestFullText={requestFullText}
        requestSuffix={requestSuffix}
        requestsSubcardTooltip={requestsSubcardTooltip}
        avgOutputTps={avgOutputTps}
        avgOutputTpsValue={avgOutputTpsValue}
        speedSampleCount={speedSampleCount}
        speedSubcardTooltip={speedSubcardTooltip}
        chartMetric={chartMetric}
        setChartMetric={setChartMetric}
        trendHeadingText={trendHeadingText}
        trendRangeSubtext={trendRangeSubtext}
        trendPoints={trendPoints}
        donutSlices={donutSlices}
        donutPercentages={donutPercentages}
        effectiveTotalUsd={effectiveTotalUsd}
        modelRows={modelRows}
        hasThinkingEffortVariants={hasThinkingEffortVariants}
        effortSplit={effortSplit}
        setEffortSplit={setEffortSplit}
        showEffortSplit={showEffortSplit}
        reachable={reachable}
        setCustomPopoverOpen={setCustomPopoverOpen}
        setPricingOpen={setPricingOpen}
        setLogOpen={setLogOpen}
        setQuotaEstOpen={setQuotaEstOpen}
        locale={locale}
        isDark={isDark}
        t={t}
      />

      {/* Warning / Scope Footer */}
      {hasFooterNotice && (
        <div
          className="gb-subcard"
          style={{
            padding: '10px 13px',
            fontSize: 11.5,
            color: 'var(--warning)',
          }}
        >
          {isDbUnavailable
            ? t('usage.unavailable.banner')
            : [
                summary.availability === 'cached' ? t('usage.status.cached_record') : '',
                hasScopeIssue || summary.availability === 'cached'
                  ? usageScopeText(scannedDbs, discoveredDbs, failedDbs, skippedRecs, unknownRecs, locale)
                  : '',
                effectiveUnpricedCount > 0
                  ? t('usage.status.unpriced_models', { count: effectiveUnpricedCount })
                  : '',
                filteredPricingWarnings.length > 0
                  ? maskText(filteredPricingWarnings.join(locale === 'en' ? '; ' : '；'))
                  : '',
              ]
                .filter(Boolean)
                .join(' · ')}
        </div>
      )}

      <UsageLogModal
        open={logOpen}
        initialPeriod={period}
        initialCustomStartDate={period === 'custom' ? customStartDate : undefined}
        initialCustomEndDate={period === 'custom' ? customEndDate : undefined}
        initialCustomStartSec={hasExactCycle ? activeQuotaCycle!.startSec! : undefined}
        initialCustomEndExclusiveSec={hasExactCycle ? activeQuotaCycle!.endExclusiveSec! : undefined}
        initialCustomRangeLabel={
          hasExactCycle && activeQuotaCycle
            ? `${activeQuotaCycle.buttonShortTitle} · ${activeQuotaCycle.rangeSummaryText}`
            : undefined
        }
        initialEnvironmentId={environmentId}
        initialAccountId={accountId}
        availableAccounts={availableAccountOptions}
        onClose={() => setLogOpen(false)}
      />
      <PricingSyncModal open={pricingOpen} onClose={() => setPricingOpen(false)} />
      <QuotaEquivalenceModal
        open={quotaEstOpen}
        onClose={() => setQuotaEstOpen(false)}
        options={quotaContext.poolEstimateOptions}
        accountName={quotaContext.accountName}
        accountEmail={quotaContext.accountEmail}
        subscriptionTier={quotaContext.subscriptionTier}
        targetAccountId={quotaContext.targetAccountId}
        savedAccountCount={accounts.length}
        refreshingQuota={
          quotaRefreshing ||
          Boolean(quotaContext.targetAccountId && refreshingAccountIds.has(quotaContext.targetAccountId))
        }
        onRefreshQuota={async () => {
          const sourceEnvId = quotaContext.sourceEnvironmentId;
          if (sourceEnvId && sourceEnvId !== 'all' && sourceEnvId !== 'local') {
            await refreshRemoteEnvironments(sourceEnvId, { rethrow: true });
            return;
          }
          const targetId = quotaContext.targetAccountId;
          if (targetId && accounts.some((a) => a.id === targetId)) {
            await refreshSingleAccountQuota(targetId, { rethrow: true });
          } else {
            await refreshAllQuotas({ rethrow: true });
          }
        }}
        onInspectCycle={handleSelectQuotaCycle}
      />
    </div>
  );
}
