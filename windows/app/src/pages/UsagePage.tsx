import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  BarChart2,
  Calendar,
  Check,
  ChevronDown,
  ChevronRight,
  AlertTriangle,
  CircleUserRound,
  Download,
  FileText,
  Gauge,
  Layers,
  RotateCw,
  Tag,
  Timer,
} from 'lucide-react';
import {
  DonutChart,
  allocateRoundedPercentages,
  getDonutPalette,
  type DonutSlice,
} from '../components/DonutChart';
import { BrandIcons } from '../components/ModelIcon';
import { TrendChart, type TrendBarPoint } from '../components/TrendChart';
import { UsageCustomRangePopover } from '../components/UsageCustomRangePopover';
import { useApp } from '../context/AppContext';
import { CUSTOM_DATE_PRESETS, countInclusiveDays, getCustomDatePresetRange, type CustomDatePreset } from '../lib/date';
import { buildUsageSummaryCsv, createUsageExportMask, redactUsageExport } from '../lib/csv';
import {
  bucketDailyTrends,
  defaultCustomDateRange,
  foldThinkingVariants,
  formatAccountOptionLabel,
  formatCompactCount,
  formatCompactTokens,
  formatInteger,
  formatLocalIsoDate,
  formatOutputTps,
  formatUsd,
  localizedModelLabel,
  normalizeEffortModelRows,
  parseHourIndex,
  sortModelsByUsage,
  thinkingEffortDisplayLabel,
  usageScopeText,
} from '../lib/format';
import { parseQuotaContract } from '../lib/quota';
import {
  displaySshHostLabel,
  normalizeSshEnvironment,
  sshStateI18nKey,
  sshStateSortOrder,
} from '../lib/ssh';
import { pickSaveCsvPath, pickSaveJsonPath, saveCsvFile, saveJsonFile } from '../lib/tauri';
import type {
  AvailableAccountUsageOption,
  EnvironmentNode,
  FixedUsagePeriodKey,
  UsagePeriodKey,
  UsageSummaryReply,
} from '../lib/types';
import { buildQuotaCycleOptions, type UsageQuotaCycleOption } from '../lib/usage-cycles';
import { PricingSyncModal } from '../sheets/PricingSyncModal';
import { QuotaEquivalenceModal } from '../sheets/QuotaEquivalenceModal';
import { UsageLogModal } from '../sheets/UsageLogModal';

const FIXED_PERIODS: FixedUsagePeriodKey[] = ['today', '7d', '30d', 'all'];
const SUPPRESSED_PRICING_WARNING_CODES = new Set([
  'legacy_json_migrated',
  'legacy_ledger_migrated',
  'historical_receipts_locked',
]);

function isLegacyWarningText(text: string): boolean {
  return (
    text.startsWith('旧JSON') ||
    text.startsWith('旧账本') ||
    text.startsWith('历史金额凭据') ||
    text.startsWith('Legacy JSON') ||
    text.startsWith('Legacy ledger') ||
    text.startsWith('Historical cost')
  );
}

function clipScopeLabel(text: string, maxChars: number): string {
  const chars = Array.from(text.trim());
  if (chars.length <= maxChars) return chars.join('');
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`;
}

function scopeAccountShortLabel(title: string, others: string[]): string {
  const local = (t: string): string => {
    const trimmed = t.trim();
    const at = trimmed.indexOf('@');
    return at >= 0 ? trimmed.slice(0, at) : trimmed;
  };
  const firstToken = (t: string): string => {
    const parts = t.split(/[._-]+/).filter(Boolean);
    return parts[0] ?? t;
  };
  const selfLocal = local(title);
  if (!title.includes('@')) return clipScopeLabel(selfLocal, 10);
  const token = firstToken(selfLocal);
  const clash = others.some((other) => {
    if (!other.includes('@')) return false;
    const otherLocal = local(other);
    return firstToken(otherLocal) === token && otherLocal !== selfLocal;
  });
  return clipScopeLabel(clash || !token ? selfLocal : token, 10);
}

function scopeEnvironmentShortLabel(title: string): string {
  return clipScopeLabel(title, 12);
}

export function UsagePage() {
  const {
    t,
    locale,
    isDark,
    config,
    reachable,
    dashboard,
    accounts,
    activeAccountId,
    usageByPeriod,
    usageLoading,
    usageErrors,
    sshEnvironments,
    remoteSyncing,
    quotaRefreshing,
    refreshingAccountIds,
    maskText,
    fetchUsage,
    refreshRemoteEnvironments,
    refreshSingleAccountQuota,
    refreshAllQuotas,
    showToast,
  } = useApp();

  const [period, setPeriod] = useState<UsagePeriodKey>('today');
  const [{ startDate: defaultStart, endDate: defaultEnd }] = useState(() => defaultCustomDateRange());
  const [customStartDate, setCustomStartDate] = useState<string>(defaultStart);
  const [customEndDate, setCustomEndDate] = useState<string>(defaultEnd);
  const [activeQuotaCycle, setActiveQuotaCycle] = useState<UsageQuotaCycleOption | null>(null);
  const [selectedCalendarPreset, setSelectedCalendarPreset] = useState<CustomDatePreset | null>(null);
  const accountBeforeCycleRef = useRef<string | null>(null);
  const environmentBeforeCycleRef = useRef<string | null>(null);
  const lastSuccessAtByKeyRef = useRef<Map<string, Date>>(new Map());
  const [effortSplit, setEffortSplit] = useState<boolean>(false);
  const [environmentId, setEnvironmentId] = useState<string>('all');
  const [accountId, setAccountId] = useState<string>('all');
  const [scopedReport, setScopedReport] = useState<UsageSummaryReply | null>(null);
  const [scopedQueryKey, setScopedQueryKey] = useState<string>('');
  const [chartMetric, setChartMetric] = useState<'tokens' | 'requests'>('tokens');
  const [logOpen, setLogOpen] = useState(false);
  const [pricingOpen, setPricingOpen] = useState(false);
  const [quotaEstOpen, setQuotaEstOpen] = useState(false);
  const [customPopoverOpen, setCustomPopoverOpen] = useState(false);
  const [scopeMenuOpen, setScopeMenuOpen] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [isHeaderScrolled, setIsHeaderScrolled] = useState(false);
  const [isPeriodSegmentFolded, setIsPeriodSegmentFolded] = useState(false);
  const fetchSeqRef = useRef(0);
  const prevNonDateScopeRef = useRef<string>('');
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

  const MAX_CUSTOM_DATE_RANGE_DAYS = 3660;
  const hasExactCycle =
    period === 'custom' &&
    Boolean(activeQuotaCycle?.isAvailable) &&
    typeof activeQuotaCycle?.startSec === 'number' &&
    typeof activeQuotaCycle?.endExclusiveSec === 'number' &&
    activeQuotaCycle!.endExclusiveSec! > activeQuotaCycle!.startSec!;
  const customRangeDays = useMemo(
    () => (period === 'custom' && !hasExactCycle ? countInclusiveDays(customStartDate, customEndDate) : null),
    [period, hasExactCycle, customStartDate, customEndDate],
  );
  const isCustomReversed =
    period === 'custom' && !hasExactCycle && (!customStartDate || !customEndDate || customStartDate > customEndDate);
  const isCustomTooLarge =
    period === 'custom' && !hasExactCycle && !isCustomReversed && customRangeDays !== null && customRangeDays > MAX_CUSTOM_DATE_RANGE_DAYS;
  const isCustomInvalid = isCustomReversed || isCustomTooLarge;

  useEffect(() => {
    if (period !== 'custom') {
      setCustomPopoverOpen(false);
    }
  }, [period]);
  const isScoped = period === 'custom' || environmentId !== 'all' || accountId !== 'all';
  const currentQueryKey = `${period}|${environmentId}|${accountId}|${
    period === 'custom'
      ? hasExactCycle
        ? `ts:${activeQuotaCycle!.startSec}:${activeQuotaCycle!.endExclusiveSec}`
        : `${customStartDate}:${customEndDate}`
      : ''
  }`;

  const quotaContext = useMemo<{
    cycleOptions: UsageQuotaCycleOption[];
    poolEstimateOptions: UsageQuotaCycleOption[];
    targetAccountId: string | null;
    sourceEnvironmentId: string | null;
    accountName: string | null;
    accountEmail: string | null;
    subscriptionTier: string | null;
  }>(() => {
    const explicitAccountFilter = accountId !== 'all' ? accountId : null;
    let targetAccId: string | null = explicitAccountFilter;
    let sourceEnvId: string | null = null;
    let rawQuota: Record<string, unknown> | null = null;
    let resolvedName: string | null = null;
    let resolvedEmail: string | null = null;
    let resolvedTier: string | null = null;

    const findMatchingSavedAccount = (idOrEmail: string) => {
      const lower = idOrEmail.trim().toLowerCase();
      return accounts.find((a) => a.id === idOrEmail || (a.email || '').trim().toLowerCase() === lower);
    };

    if (environmentId !== 'all' && environmentId !== 'local') {
      const envNode = sshEnvironments.find((e) => (e.environmentId || e.id) === environmentId);
      if (envNode?.quota && typeof envNode.quota === 'object') {
        const sshEmail = String(envNode.accountEmail ?? envNode.account_email ?? envNode.email ?? '').trim();
        const sshEmailLower = sshEmail.toLowerCase();
        const sshMatchedSaved = sshEmail ? findMatchingSavedAccount(sshEmail) : undefined;
        const explicitSaved = explicitAccountFilter ? findMatchingSavedAccount(explicitAccountFilter) : undefined;
        const explicitEmailLower = (explicitSaved?.email || explicitAccountFilter || '').trim().toLowerCase();

        // P1-2: Never pair SSH host B's quota percentage with a different explicitly selected account A.
        const sshMatchesSelectedAccount =
          !explicitAccountFilter ||
          (Boolean(sshEmailLower) &&
            (explicitAccountFilter === sshMatchedSaved?.id ||
              explicitEmailLower === sshEmailLower));

        if (sshMatchesSelectedAccount) {
          rawQuota = envNode.quota as Record<string, unknown>;
          sourceEnvId = environmentId;
          const envName = String(envNode.accountName ?? envNode.account_name ?? envNode.name ?? '').trim();
          const envTier = String(envNode.subscriptionTier ?? envNode.subscription_tier ?? envNode.tier ?? envNode.activeTier ?? '').trim();
          if (sshEmail) resolvedEmail = sshEmail;
          if (envName) resolvedName = envName;
          if (envTier) resolvedTier = envTier;
          if (!targetAccId && sshEmail) {
            targetAccId = sshMatchedSaved?.id || sshEmail;
            if (!resolvedName && sshMatchedSaved?.name) resolvedName = sshMatchedSaved.name;
            if (!resolvedTier && sshMatchedSaved?.subscription_tier) resolvedTier = sshMatchedSaved.subscription_tier;
          }
        }
      }
    }

    if (!rawQuota) {
      if (targetAccId) {
        const matched = findMatchingSavedAccount(targetAccId);
        if (matched) {
          rawQuota = matched as unknown as Record<string, unknown>;
          resolvedName = matched.name ?? null;
          resolvedEmail = matched.email ?? null;
          resolvedTier = matched.subscription_tier ?? null;
        } else {
          // D3-1: When drilling into an unsaved SSH or live local account cycle switches environmentId to 'all',
          // keep resolving its quota context from sshEnvironments (prioritizing environmentBeforeCycleRef) or dashboard.accounts.
          const preferredEnvId = environmentBeforeCycleRef.current;
          const targetLower = targetAccId.trim().toLowerCase();
          const tryMatchSsh = (): boolean => {
            const matchesSshNode = (envNode: EnvironmentNode) => {
              if (!envNode?.quota || typeof envNode.quota !== 'object') return false;
              const sshEmail = String(envNode.accountEmail ?? envNode.account_email ?? envNode.email ?? '')
                .trim()
                .toLowerCase();
              const envId = String(envNode.environmentId || envNode.id || '').trim();
              const matchedLocalId = String(
                envNode.matchedLocalAccountId ?? (envNode as Record<string, unknown>).matched_local_account_id ?? '',
              ).trim();
              return (
                (Boolean(sshEmail) && sshEmail === targetLower) ||
                (Boolean(matchedLocalId) && matchedLocalId === targetAccId) ||
                (Boolean(envId) && envId === targetAccId)
              );
            };
            const preferredNode =
              preferredEnvId && preferredEnvId !== 'all' && preferredEnvId !== 'local'
                ? sshEnvironments.find((e) => (e.environmentId || e.id) === preferredEnvId && matchesSshNode(e))
                : undefined;
            const onlineNode = sshEnvironments.find(
              (e) => (e.lifecycleState === 'online' || e.online === true) && matchesSshNode(e),
            );
            const sshNode = preferredNode ?? onlineNode ?? sshEnvironments.find(matchesSshNode);
            if (!sshNode?.quota || typeof sshNode.quota !== 'object') return false;
            rawQuota = sshNode.quota as Record<string, unknown>;
            sourceEnvId = (sshNode.environmentId || sshNode.id) ?? null;
            const sshEmail = String(sshNode.accountEmail ?? sshNode.account_email ?? sshNode.email ?? '').trim();
            const envName = String(sshNode.accountName ?? sshNode.account_name ?? sshNode.name ?? '').trim();
            const envTier = String(
              sshNode.subscriptionTier ?? sshNode.subscription_tier ?? sshNode.tier ?? sshNode.activeTier ?? '',
            ).trim();
            if (sshEmail) resolvedEmail = sshEmail;
            if (envName) resolvedName = envName;
            if (envTier) resolvedTier = envTier;
            return true;
          };
          const tryMatchLocalLive = (): boolean => {
            const dashAccounts = dashboard?.accounts;
            const dashHasLiveQuota = Boolean(
              dashAccounts &&
                (dashAccounts.familyWindows ||
                  (Array.isArray(dashAccounts.quotaGroups) && dashAccounts.quotaGroups.length > 0) ||
                  dashAccounts.quota ||
                  (Array.isArray(dashAccounts.standaloneModels) && dashAccounts.standaloneModels.length > 0)),
            );
            if (!dashAccounts || !dashHasLiveQuota) return false;
            const liveEmailLower = String(dashAccounts.liveAccountEmail ?? '').trim().toLowerCase();
            const activeEmailLower = String(dashAccounts.activeEmail ?? dashAccounts.email ?? '').trim().toLowerCase();
            const dashId = String(dashAccounts.currentAccountId ?? dashAccounts.id ?? '').trim();
            const matchedLive =
              (Boolean(liveEmailLower) && liveEmailLower === targetLower) ||
              (Boolean(activeEmailLower) && activeEmailLower === targetLower) ||
              (Boolean(dashId) && dashId === targetAccId);
            if (!matchedLive) return false;
            rawQuota = dashAccounts as unknown as Record<string, unknown>;
            resolvedName = dashAccounts.activeName || dashAccounts.name || null;
            resolvedEmail = dashAccounts.liveAccountEmail || dashAccounts.activeEmail || dashAccounts.email || null;
            resolvedTier = dashAccounts.activeTier || dashAccounts.subscription_tier || null;
            return true;
          };

          if (environmentId === 'all') {
            if (preferredEnvId === 'local') {
              if (!tryMatchLocalLive()) tryMatchSsh();
            } else {
              if (!tryMatchSsh()) tryMatchLocalLive();
            }
          } else if (environmentId === 'local') {
            tryMatchLocalLive();
          }
        }
      } else {
        const dashAccounts = dashboard?.accounts;
        const liveEmailLower = String(dashAccounts?.liveAccountEmail ?? '').trim().toLowerCase();
        const matchedLiveSaved = liveEmailLower ? findMatchingSavedAccount(liveEmailLower) : undefined;
        const activeRec =
          matchedLiveSaved ??
          (activeAccountId ? accounts.find((a) => a.id === activeAccountId) : undefined) ??
          accounts[0];
        const dashHasLiveQuota = Boolean(
          dashAccounts &&
            (dashAccounts.familyWindows ||
              (Array.isArray(dashAccounts.quotaGroups) && dashAccounts.quotaGroups.length > 0) ||
              dashAccounts.quota ||
              (Array.isArray(dashAccounts.standaloneModels) && dashAccounts.standaloneModels.length > 0)),
        );
        const activeMatchesLive = Boolean(
          activeRec &&
            liveEmailLower &&
            (activeRec.email || '').trim().toLowerCase() === liveEmailLower,
        );
        if (dashAccounts && dashHasLiveQuota && ((liveEmailLower && !matchedLiveSaved) || !activeRec || activeMatchesLive)) {
          rawQuota = dashAccounts as unknown as Record<string, unknown>;
          const matchedActive = activeMatchesLive ? activeRec : undefined;
          targetAccId =
            matchedActive?.id ||
            dashAccounts.currentAccountId ||
            dashAccounts.id ||
            dashAccounts.liveAccountEmail ||
            dashAccounts.activeEmail ||
            null;
          resolvedName = matchedActive?.name || dashAccounts.activeName || dashAccounts.name || null;
          resolvedEmail =
            dashAccounts.liveAccountEmail ||
            matchedActive?.email ||
            dashAccounts.activeEmail ||
            dashAccounts.email ||
            null;
          resolvedTier = matchedActive?.subscription_tier || dashAccounts.activeTier || dashAccounts.subscription_tier || null;
        } else if (activeRec && !(liveEmailLower && !matchedLiveSaved)) {
          rawQuota = activeRec as unknown as Record<string, unknown>;
          targetAccId = activeRec.id || activeRec.email || null;
          resolvedName = activeRec.name || dashAccounts?.activeName || null;
          resolvedEmail = activeRec.email || dashAccounts?.activeEmail || null;
          resolvedTier = activeRec.subscription_tier || dashAccounts?.activeTier || null;
        } else if (dashAccounts && typeof dashAccounts === 'object') {
          rawQuota = dashAccounts as unknown as Record<string, unknown>;
          targetAccId =
            dashAccounts.currentAccountId ||
            dashAccounts.id ||
            dashAccounts.liveAccountEmail ||
            dashAccounts.activeEmail ||
            null;
          resolvedName = dashAccounts.activeName || dashAccounts.name || null;
          resolvedEmail = dashAccounts.liveAccountEmail || dashAccounts.activeEmail || dashAccounts.email || null;
          resolvedTier = dashAccounts.activeTier || dashAccounts.subscription_tier || null;
        }
      }
    }

    const nowMs = Date.now();
    const contract = rawQuota ? parseQuotaContract(rawQuota, locale, { compact: false, nowMs }) : null;
    return {
      cycleOptions: buildQuotaCycleOptions(contract, targetAccId, locale, nowMs),
      poolEstimateOptions: buildQuotaCycleOptions(contract, targetAccId, locale, nowMs, {
        separateFamilies: true,
      }),
      targetAccountId: targetAccId,
      sourceEnvironmentId: sourceEnvId,
      accountName: resolvedName,
      accountEmail: resolvedEmail,
      subscriptionTier: resolvedTier,
    };
  }, [accountId, environmentId, sshEnvironments, accounts, activeAccountId, dashboard, locale]);

  const quotaCycleOptions = quotaContext.cycleOptions;

  // P1-2: Keep activeQuotaCycle aligned when accountId or environmentId changes; exit if unavailable.
  // Search poolEstimateOptions before cycleOptions so an exact per-pool window clicked from the
  // equivalence modal (e.g. `claude:5h` ending at 12:00:30) is never overwritten by a merged cycle.
  useEffect(() => {
    if (!activeQuotaCycle) return;
    if (accountId === 'all' && !quotaContext.sourceEnvironmentId) {
      setActiveQuotaCycle(null);
      return;
    }
    const desiredTarget = quotaContext.targetAccountId ?? null;
    const sameAccount = (activeQuotaCycle.targetAccountId ?? null) === desiredTarget;
    const exactMatch =
      quotaContext.poolEstimateOptions.find((opt) => opt.isAvailable && opt.id === activeQuotaCycle.id) ??
      quotaContext.cycleOptions.find((opt) => opt.isAvailable && opt.id === activeQuotaCycle.id);
    const sameWindowMatch =
      quotaContext.cycleOptions.find((opt) => opt.isAvailable && opt.window === activeQuotaCycle.window) ??
      quotaContext.poolEstimateOptions.find((opt) => opt.isAvailable && opt.window === activeQuotaCycle.window);
    const nextMatch = exactMatch ?? sameWindowMatch ?? null;
    if (!nextMatch || (nextMatch.targetAccountId ?? null) !== desiredTarget) {
      setActiveQuotaCycle(null);
      return;
    }
    if (
      !sameAccount ||
      nextMatch.id !== activeQuotaCycle.id ||
      nextMatch.startSec !== activeQuotaCycle.startSec ||
      nextMatch.endExclusiveSec !== activeQuotaCycle.endExclusiveSec
    ) {
      setActiveQuotaCycle(nextMatch);
      if (nextMatch.startSec !== null && nextMatch.endExclusiveSec !== null) {
        setCustomStartDate(formatLocalIsoDate(new Date(nextMatch.startSec * 1000)));
        setCustomEndDate(
          formatLocalIsoDate(new Date(Math.max(nextMatch.startSec, nextMatch.endExclusiveSec - 1) * 1000)),
        );
      }
    }
  }, [accountId, environmentId, quotaContext, activeQuotaCycle]);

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

  // VC-P1-23: Clear stale scopedReport immediately on scope switch and require scopedQueryKey === currentQueryKey
  useEffect(() => {
    if (!reachable) return;
    if (period === 'custom' && isCustomInvalid) return;
    const seq = ++fetchSeqRef.current;
    const nonDateScope = `${period}|${environmentId}|${accountId}`;
    const isCustomDateEditOnly = period === 'custom' && prevNonDateScopeRef.current === nonDateScope;
    prevNonDateScopeRef.current = nonDateScope;

    if (!isScoped) {
      setScopedReport(null);
      setScopedQueryKey('');
      void fetchUsage(period, false);
      return;
    }

    setScopedReport(null);
    setScopedQueryKey('');
    const targetKey = currentQueryKey;
    const runScopedFetch = () => {
      if (fetchSeqRef.current !== seq) return;
      void fetchUsage(
        period,
        false,
        environmentId,
        accountId,
        period === 'custom' ? customStartDate : undefined,
        period === 'custom' ? customEndDate : undefined,
        hasExactCycle
          ? {
              startSec: activeQuotaCycle!.startSec!,
              endExclusiveSec: activeQuotaCycle!.endExclusiveSec!,
              cycleWindow: activeQuotaCycle!.window,
              cycleFamily: activeQuotaCycle!.familyKey,
              cycleResetTime: activeQuotaCycle!.resetTimeIso ?? undefined,
            }
          : undefined,
      ).then((res) => {
        if (fetchSeqRef.current === seq && res) {
          setScopedReport(res);
          setScopedQueryKey(targetKey);
        }
      });
    };

    if (isCustomDateEditOnly) {
      const timer = window.setTimeout(runScopedFetch, 150);
      return () => window.clearTimeout(timer);
    }
    runScopedFetch();
    return undefined;
  }, [
    period,
    environmentId,
    accountId,
    customStartDate,
    customEndDate,
    hasExactCycle,
    activeQuotaCycle,
    isCustomInvalid,
    isScoped,
    currentQueryKey,
    reachable,
    fetchUsage,
  ]);

  const report = isScoped
    ? scopedQueryKey === currentQueryKey
      ? scopedReport
      : undefined
    : usageByPeriod[period];
  const selectedSshHost = useMemo(
    () => normalizedSshHosts.find((h) => h.id === environmentId) ?? null,
    [environmentId, normalizedSshHosts],
  );
  const loading = Boolean(usageLoading[period]);
  const readError = usageErrors[period];
  const lastSuccessAt = lastSuccessAtByKeyRef.current.get(currentQueryKey) ?? null;
  useEffect(() => {
    if (report && !readError) {
      lastSuccessAtByKeyRef.current.set(currentQueryKey, new Date());
    }
  }, [report, readError, currentQueryKey]);
  const summary = report?.summary ?? {};
  const isUnavailable = summary.availability === 'unavailable';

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

  const foldedModelRows = useMemo(() => {
    const raw = report?.byModel ?? report?.models ?? [];
    return sortModelsByUsage(foldThinkingVariants(raw));
  }, [report]);

  const effortModelRows = useMemo(() => {
    const rawEffort = report?.byModelEffort ?? report?.by_model_effort ?? [];
    if (rawEffort.length > 0) {
      return normalizeEffortModelRows(rawEffort);
    }
    return foldedModelRows;
  }, [foldedModelRows, report]);

  const hasThinkingEffortVariants = useMemo(() => {
    const flag =
      report?.hasThinkingEffortVariants ??
      report?.has_thinking_effort_variants ??
      summary.hasThinkingEffortVariants ??
      summary.has_thinking_effort_variants;
    if (typeof flag === 'boolean') return flag;
    return effortModelRows.some((r) => Boolean(thinkingEffortDisplayLabel(r.thinkingEffort)));
  }, [effortModelRows, report, summary]);

  const showEffortSplit = hasThinkingEffortVariants && effortSplit;
  const modelRows = showEffortSplit ? effortModelRows : foldedModelRows;

  const trendPoints = useMemo<TrendBarPoint[]>(() => {
    if (period === 'today') {
      const hourly = report?.todayHourly ?? [];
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
        const tokensVal = row?.tokens ?? 0;
        const val = chartMetric === 'requests' ? row?.requests ?? 0 : tokensVal;
        return {
          label: locale === 'en' ? `${hh}h` : `${hh}时`,
          tooltipLabel: t('menu_panel.trend.today_key', { time: `${hh}:00` }),
          value: val,
          isFuture: val === 0 && hour > nowHour,
        };
      });
    }

    if (period === 'custom') {
      const customRange = report?.customRange ?? report?.custom_range;
      const resolvedStart = (
        (customRange as { startDate?: string; start_date?: string } | undefined)?.startDate ??
        (customRange as { startDate?: string; start_date?: string } | undefined)?.start_date ??
        customStartDate
      ).trim();
      const isExactTimestamp =
        (customRange as { isExactTimestamp?: boolean; is_exact_timestamp?: boolean } | undefined)?.isExactTimestamp ??
        (customRange as { isExactTimestamp?: boolean; is_exact_timestamp?: boolean } | undefined)?.is_exact_timestamp ??
        hasExactCycle;
      const useHourly =
        (customRange as { useHourly?: boolean; use_hourly?: boolean } | undefined)?.useHourly ??
        (customRange as { useHourly?: boolean; use_hourly?: boolean } | undefined)?.use_hourly ??
        false;
      const isSingleDay =
        (customRange as { isSingleDay?: boolean; is_single_day?: boolean } | undefined)?.isSingleDay ??
        (customRange as { isSingleDay?: boolean; is_single_day?: boolean } | undefined)?.is_single_day ??
        (Boolean(customStartDate) && customStartDate === customEndDate);
      if (isExactTimestamp && useHourly) {
        const hourly = report?.todayHourly ?? [];
        const nowFloorHourMs = Math.floor(Date.now() / 3_600_000) * 3_600_000;
        return hourly.map((item) => {
          const raw = String(item.hour ?? '').trim();
          const parts = raw.split(/\s+/);
          const datePart = parts.length >= 2 ? parts[0]! : '';
          const timePart = parts[parts.length - 1] ?? raw;
          const hh = timePart.slice(0, 2);
          const tokensVal = Number(item.totalTokens ?? item.total_tokens ?? 0) || 0;
          const reqVal = Number(item.requestCount ?? item.request_count ?? 0) || 0;
          const val = chartMetric === 'requests' ? reqVal : tokensVal;
          const parsedMs = datePart && timePart ? Date.parse(`${datePart}T${timePart}:00`) : Number.NaN;
          const isFuture = val === 0 && Number.isFinite(parsedMs) && parsedMs > nowFloorHourMs;
          const shortDate = datePart.length >= 10 ? datePart.slice(5) : datePart;
          return {
            label: locale === 'en' ? `${hh}h` : `${hh}时`,
            tooltipLabel: shortDate ? `${shortDate} ${timePart}` : timePart,
            value: val,
            isFuture,
          };
        });
      }
      if (isSingleDay && !isExactTimestamp) {
        const hourly = report?.todayHourly ?? [];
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
        const isToday = resolvedStart === formatLocalIsoDate(new Date());
        return Array.from({ length: 24 }, (_, hour) => {
          const hh = String(hour).padStart(2, '0');
          const row = map.get(hour);
          const tokensVal = row?.tokens ?? 0;
          const val = chartMetric === 'requests' ? row?.requests ?? 0 : tokensVal;
          return {
            label: locale === 'en' ? `${hh}h` : `${hh}时`,
            tooltipLabel: `${resolvedStart || ''} ${hh}:00`.trim(),
            value: val,
            isFuture: isToday && val === 0 && hour > nowHour,
          };
        });
      }
      const daily = report?.dailyTrends ?? [];
      const todayIso = formatLocalIsoDate(new Date());
      const pts = bucketDailyTrends(daily, chartMetric);
      if (isExactTimestamp) {
        return pts.map((pt) => ({
          ...pt,
          isFuture: pt.value === 0 && pt.tooltipLabel > todayIso,
        }));
      }
      return pts;
    }

    const daily = report?.dailyTrends ?? [];
    const sliced = period === '7d' ? daily.slice(-7) : period === '30d' ? daily.slice(-30) : daily;
    return bucketDailyTrends(sliced, chartMetric);
  }, [period, report, chartMetric, customStartDate, customEndDate, hasExactCycle, locale, t]);

  // Donut slices (top 4 + Other) always stay grouped by base model so the Model Usage toggle stays strictly local.
  const { donutSlices, donutPercentages, effectiveTotalUsd } = useMemo(() => {
    if (isUnavailable) return { donutSlices: [] as DonutSlice[], donutPercentages: [] as number[], effectiveTotalUsd: 0 };
    const palette = getDonutPalette(isDark);
    const priced = foldedModelRows
      .filter((m) => (m.priced || m.partiallyPriced) && m.estimatedUsd > 0)
      .sort((a, b) => b.estimatedUsd - a.estimatedUsd);
    const totalPriced = priced.reduce((s, m) => s + m.estimatedUsd, 0);
    const effTotal = Math.max(estimatedUsd, totalPriced);
    const slices: DonutSlice[] = [];
    let otherUsd = 0;
    let otherCount = 0;
    priced.forEach((m, idx) => {
      const sliceLabel = localizedModelLabel(m.model, locale);
      if (idx < 4 || priced.length <= 5) {
        slices.push({
          label: sliceLabel,
          usd: m.estimatedUsd,
          color: palette[idx % palette.length],
        });
      } else {
        otherUsd += m.estimatedUsd;
        otherCount += 1;
      }
    });
    if (otherCount > 0 && otherUsd > 0) {
      slices.push({
        label: t('usage.donut.other_models', { count: otherCount }),
        usd: otherUsd,
        color: isDark ? '#98989f' : '#8e8e93',
      });
    }
    const percentages = allocateRoundedPercentages(
      slices.map((s) => s.usd),
      effTotal,
    );
    return { donutSlices: slices, donutPercentages: percentages, effectiveTotalUsd: effTotal };
  }, [isUnavailable, isDark, foldedModelRows, estimatedUsd, locale, t]);

  // VC-P1-23: Cost completeness & pricing warnings parity with macOS evaluateCost / updateReadStatus
  const summaryPricedCount = summary.pricedModels ?? summary.priced_models;
  const summaryUnpricedCount = summary.unpricedModels ?? summary.unpriced_models ?? 0;
  const displayUnpricedCount =
    modelRows.length === 0
      ? summaryUnpricedCount
      : modelRows.filter((m) => !m.priced && !m.partiallyPriced && m.totalTokens > 0).length;
  const effectiveUnpricedCount = Math.max(
    displayUnpricedCount,
    modelRows.length === 0 && summaryUnpricedCount > 0 ? summaryUnpricedCount : 0,
  );
  const pricedCount =
    typeof summaryPricedCount === 'number'
      ? summaryPricedCount
      : modelRows.filter((m) => m.priced || m.partiallyPriced).length;
  const hasUnpriced = summaryUnpricedCount > 0 || displayUnpricedCount > 0;
  const isAllUnpriced = hasUnpriced && pricedCount === 0 && estimatedUsd === 0;
  const isPartialCost = hasUnpriced && !isAllUnpriced;
  const outdatedModelsCount = modelRows.filter((m) => m.pricingStatus === 'expired').length;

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
    isUnavailable ||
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

  const handleExport = async (format: 'json' | 'csv') => {
    setExportMenuOpen(false);
    if (!canExport || !report) return;
    const periodSlug =
      period === 'custom' && activeQuotaCycle
        ? activeQuotaCycle.familyKey === 'all'
          ? `cycle-${activeQuotaCycle.window}`
          : `cycle-${activeQuotaCycle.familyKey}-${activeQuotaCycle.window}`
        : period === 'custom' && customStartDate && customEndDate
        ? `custom-${customStartDate}-to-${customEndDate}`
        : period;
    const exportMask = config.privacyMaskAccounts
      ? createUsageExportMask([...availableAccountOptions, ...accounts, ...sshEnvironments], accountId)
      : undefined;
    try {
      const exactCycle =
        period === 'custom' &&
        activeQuotaCycle &&
        typeof activeQuotaCycle.startSec === 'number' &&
        typeof activeQuotaCycle.endExclusiveSec === 'number' &&
        activeQuotaCycle.endExclusiveSec > activeQuotaCycle.startSec
          ? {
              startSec: activeQuotaCycle.startSec,
              endExclusiveSec: activeQuotaCycle.endExclusiveSec,
              cycleWindow: activeQuotaCycle.window,
            }
          : null;
      if (format === 'csv') {
        const defaultName = t('usage.models.export_csv_filename', { period: periodSlug });
        const path = await pickSaveCsvPath(t('usage.title'), defaultName);
        if (!path) return;
        const csv = buildUsageSummaryCsv({
          report,
          period,
          startDate: period === 'custom' ? customStartDate : '',
          endDate: period === 'custom' ? customEndDate : '',
          ...(exactCycle ?? {}),
          environmentId,
          accountId,
          effortSplit: showEffortSplit,
          maskAccountText: exportMask,
        });
        await saveCsvFile(path, csv);
      } else {
        const defaultName = t('usage.models.export_filename', { period: periodSlug });
        const path = await pickSaveJsonPath(t('usage.title'), defaultName);
        if (!path) return;
        let payload: Record<string, unknown> =
          period === 'custom' && !report.customRange && !report.custom_range
            ? { ...report, customRange: { startDate: customStartDate, endDate: customEndDate } }
            : { ...report };
        if (exactCycle) {
          payload = {
            ...payload,
            startSec: exactCycle.startSec,
            endExclusiveSec: exactCycle.endExclusiveSec,
            startUtc: new Date(exactCycle.startSec * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
            endExclusiveUtc: new Date(exactCycle.endExclusiveSec * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
            cycleWindow: exactCycle.cycleWindow,
          };
        }
        await saveJsonFile(path, redactUsageExport(payload, exportMask));
      }
      showToast(t('usage_log.export.done'));
    } catch (err) {
      showToast(t('usage_log.export.failed', { error: err instanceof Error ? err.message : String(err) }), true);
    }
  };

  const restoreScopeBeforeQuotaCycleIfNeeded = () => {
    const prevAcc = accountBeforeCycleRef.current;
    if (prevAcc !== null) {
      accountBeforeCycleRef.current = null;
      if (accountId !== prevAcc) {
        setAccountId(prevAcc);
      }
    }
    const prevEnv = environmentBeforeCycleRef.current;
    if (prevEnv !== null) {
      environmentBeforeCycleRef.current = null;
      if (environmentId !== prevEnv) {
        setEnvironmentId(prevEnv);
      }
    }
  };

  const handleSelectQuotaCycle = (opt: UsageQuotaCycleOption) => {
    if (!opt.isAvailable || opt.startSec === null || opt.endExclusiveSec === null) return;
    setCustomPopoverOpen(false);
    if (environmentId !== 'all') {
      if (environmentBeforeCycleRef.current === null) {
        environmentBeforeCycleRef.current = environmentId;
      }
      setEnvironmentId('all');
    }
    if (accountId === 'all' && opt.targetAccountId) {
      if (accountBeforeCycleRef.current === null) {
        accountBeforeCycleRef.current = 'all';
      }
      setAccountId(opt.targetAccountId);
    }
    setActiveQuotaCycle(opt);
    setSelectedCalendarPreset(null);
    setCustomStartDate(formatLocalIsoDate(new Date(opt.startSec * 1000)));
    setCustomEndDate(formatLocalIsoDate(new Date(Math.max(opt.startSec, opt.endExclusiveSec - 1) * 1000)));
    setPeriod('custom');
  };

  const applyCustomDatePreset = (preset: CustomDatePreset) => {
    const range = getCustomDatePresetRange(preset, undefined, locale);
    setCustomPopoverOpen(false);
    setActiveQuotaCycle(null);
    setSelectedCalendarPreset(preset);
    restoreScopeBeforeQuotaCycleIfNeeded();
    setCustomStartDate(range.start);
    setCustomEndDate(range.end);
    setPeriod('custom');
  };

  const handleApplyCustomDates = (start: string, end: string) => {
    setCustomPopoverOpen(false);
    setActiveQuotaCycle(null);
    setSelectedCalendarPreset(null);
    restoreScopeBeforeQuotaCycleIfNeeded();
    setCustomStartDate(start);
    setCustomEndDate(end);
    setPeriod('custom');
  };

  const handleRefreshUsage = () => {
    if (isCustomInvalid) return;
    const seq = ++fetchSeqRef.current;
    if (!isScoped) {
      void fetchUsage(period, true);
    } else {
      const targetKey = currentQueryKey;
      void fetchUsage(
        period,
        true,
        environmentId,
        accountId,
        period === 'custom' ? customStartDate : undefined,
        period === 'custom' ? customEndDate : undefined,
        hasExactCycle
          ? {
              startSec: activeQuotaCycle!.startSec!,
              endExclusiveSec: activeQuotaCycle!.endExclusiveSec!,
              cycleWindow: activeQuotaCycle!.window,
              cycleFamily: activeQuotaCycle!.familyKey,
              cycleResetTime: activeQuotaCycle!.resetTimeIso ?? undefined,
            }
          : undefined,
      ).then((res) => {
        if (fetchSeqRef.current === seq && res) {
          setScopedReport(res);
          setScopedQueryKey(targetKey);
        }
      });
    }
  };

  const handleAccountSelectChange = (nextAcc: string) => {
    accountBeforeCycleRef.current = null;
    setAccountId(nextAcc);
    if (nextAcc === 'all' && activeQuotaCycle) {
      setActiveQuotaCycle(null);
    }
  };

  const hasSshEnvs =
    normalizedSshHosts.length > 0 || (environmentId !== 'all' && environmentId !== 'local');
  const showAccountSection = availableAccountOptions.length > 1 || accountId !== 'all';
  const showScopePill = hasSshEnvs || showAccountSection;

  const formattedAccountItems = useMemo(
    () =>
      availableAccountOptions.map((opt) => ({
        id: opt.id,
        label:
          opt.id === 'unattributed'
            ? t('usage.account.unattributed')
            : formatAccountOptionLabel(opt, Boolean(config.privacyMaskAccounts)),
      })),
    [availableAccountOptions, config.privacyMaskAccounts, t],
  );

  const envShareTextById = useMemo(() => {
    const map = new Map<string, string>();
    const rawEnvs = [
      ...(report?.availableEnvironments ?? report?.available_environments ?? []),
      ...(period !== 'custom'
        ? usageByPeriod[period]?.availableEnvironments ?? usageByPeriod[period]?.available_environments ?? []
        : []),
    ];
    const tokenById = new Map<string, number>();
    for (const item of rawEnvs) {
      const id = String((item as Record<string, unknown>)?.id ?? (item as Record<string, unknown>)?.environmentId ?? '').trim();
      if (!id || id === 'all' || tokenById.has(id)) continue;
      const tok = Number((item as Record<string, unknown>)?.totalTokens ?? (item as Record<string, unknown>)?.total_tokens ?? 0) || 0;
      if (tok > 0) tokenById.set(id, tok);
    }
    let sumTok = 0;
    for (const v of tokenById.values()) sumTok += v;
    if (sumTok > 0) {
      for (const [id, tok] of tokenById.entries()) {
        map.set(id, `${Math.round((tok / sumTok) * 100)}%`);
      }
    }
    if (!map.has('local') && (envLocalSharePct > 0 || envHasSshData)) {
      map.set('local', `${Math.round(envLocalSharePct)}%`);
    }
    if (normalizedSshHosts.length === 1 && envSshSharePct > 0) {
      const onlyHost = normalizedSshHosts[0]!;
      if (!map.has(onlyHost.id)) {
        map.set(onlyHost.id, `${Math.round(envSshSharePct)}%`);
      }
    }
    return map;
  }, [envHasSshData, envLocalSharePct, envSshSharePct, normalizedSshHosts, period, report, usageByPeriod]);

  const scopeTriggerState = useMemo(() => {
    const selectedAccount =
      accountId === 'all' ? null : formattedAccountItems.find((item) => item.id === accountId) ?? null;
    const otherAccountLabels = formattedAccountItems
      .filter((item) => item.id !== accountId)
      .map((item) => item.label);
    const accountShort = selectedAccount
      ? scopeAccountShortLabel(selectedAccount.label, otherAccountLabels)
      : null;

    if (hasSshEnvs) {
      const rawEnvLabel =
        environmentId === 'all'
          ? t('ssh.scope.all', undefined, '全部')
          : environmentId === 'local'
          ? t('ssh.scope.local', undefined, '本机')
          : selectedSshHost?.hostLabel ??
            displaySshHostLabel(
              environmentId,
              environmentId,
              Boolean(config.privacyMaskAccounts),
              locale,
              t('ssh.remote_fallback'),
            );
      const envShort = scopeEnvironmentShortLabel(rawEnvLabel);
      return {
        label: accountShort ? `${envShort} · ${accountShort}` : envShort,
        active: environmentId !== 'all' || accountId !== 'all',
      };
    }
    return {
      label: accountShort ?? t('usage.scope.all_accounts_short'),
      active: accountId !== 'all',
    };
  }, [accountId, environmentId, formattedAccountItems, hasSshEnvs, selectedSshHost, t]);

  const customButtonLabel =
    period === 'custom'
      ? activeQuotaCycle
        ? activeQuotaCycle.buttonShortTitle
        : matchedCalendarPreset
        ? t(`usage.custom.preset.${matchedCalendarPreset}`)
        : t('usage.period.custom')
      : isPeriodSegmentFolded
      ? t(`usage.period.${period}`)
      : t('usage.period.more');

  const commonPopoverPeriods = useMemo(
    () =>
      isPeriodSegmentFolded
        ? FIXED_PERIODS.map((p) => ({
            key: p,
            label: t(`usage.custom.common.${p}`),
          }))
        : undefined,
    [isPeriodSegmentFolded, t],
  );

  const evaluateHeaderFold = useCallback(() => {
    const row = headerRowRef.current;
    const titleEl = headerTitleRef.current;
    const actionsEl = headerActionsRef.current;
    if (!row || !titleEl || !actionsEl) return;
    const avail = row.clientWidth;
    if (avail <= 1) return;

    if (!isPeriodSegmentFolded && periodSegRef.current && periodSegRef.current.offsetWidth > 0) {
      measuredSegWidthRef.current[locale] = periodSegRef.current.offsetWidth;
    }
    if (!isPeriodSegmentFolded && period !== 'custom' && customTriggerRef.current && customTriggerRef.current.offsetWidth > 0) {
      measuredMoreWidthRef.current[locale] = customTriggerRef.current.offsetWidth;
    }

    const titleW = titleEl.offsetWidth;
    const scopeW = showScopePill && scopeTriggerRef.current ? scopeTriggerRef.current.offsetWidth + 8 : 0;
    const segW =
      measuredSegWidthRef.current[locale] ?? (locale === 'en' ? 186 : 208);
    const timeTriggerW =
      period === 'custom'
        ? customTriggerRef.current?.offsetWidth ?? 96
        : measuredMoreWidthRef.current[locale] ?? 76;
    const actionsW = actionsEl.offsetWidth;
    const need = titleW + 12 + scopeW + segW + 6 + timeTriggerW + 10 + actionsW;
    const shouldFold = need + 16 > avail;
    setIsPeriodSegmentFolded((prev) => (prev === shouldFold ? prev : shouldFold));
  }, [isPeriodSegmentFolded, locale, period, showScopePill]);

  useLayoutEffect(() => {
    evaluateHeaderFold();
  }, [evaluateHeaderFold, scopeTriggerState.label, customButtonLabel, activeQuotaCycle]);

  useEffect(() => {
    const row = headerRowRef.current;
    if (!row || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => evaluateHeaderFold());
    observer.observe(row);
    return () => observer.disconnect();
  }, [evaluateHeaderFold]);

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
      {/* Sticky Single-Row Page Header (v1.3.1 unified with Overview / Accounts / Settings / About) */}
      <div
        ref={stickyHeaderRef}
        className={`gb-usage-sticky-header${isHeaderScrolled ? ' is-scrolled' : ''}`}
      >
        <div
          ref={headerRowRef}
          className="gb-usage-header-row"
          data-testid="win-usage-header-row"
        >
          <h1
            ref={headerTitleRef}
            className="gb-page-title"
            style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
          >
            {t('usage.title')}
          </h1>

          <div className="gb-usage-header-filters">
            {showScopePill && (
              <div ref={scopeMenuRef} style={{ position: 'relative' }}>
                <button
                  ref={scopeTriggerRef}
                  type="button"
                  className={`gb-usage-pill-trigger${scopeTriggerState.active ? ' is-active' : ''}`}
                  data-testid="win-usage-scope-trigger"
                  aria-label={t('usage.scope.a11y')}
                  aria-haspopup="menu"
                  aria-expanded={scopeMenuOpen}
                  onClick={() => setScopeMenuOpen((prev) => !prev)}
                >
                  {hasSshEnvs ? (
                    <Layers size={12.5} className="gb-usage-pill-icon" />
                  ) : (
                    <CircleUserRound size={12.5} className="gb-usage-pill-icon" />
                  )}
                  <span>{scopeTriggerState.label}</span>
                  <ChevronDown size={11.5} className="gb-usage-pill-chevron" />
                </button>
                {scopeMenuOpen && (() => {
                  const onlineHosts = normalizedSshHosts.filter(
                    (h) => h.state === 'online' || h.state === 'auth_expired',
                  );
                  const offlineHosts = normalizedSshHosts.filter(
                    (h) => h.state !== 'online' && h.state !== 'auth_expired',
                  );
                  return (
                    <div
                      role="menu"
                      className="gb-dropdown gb-usage-scope-menu"
                      data-testid="win-usage-scope-menu"
                    >
                      {hasSshEnvs && (
                        <>
                          {showAccountSection && (
                            <div className="gb-usage-scope-section">
                              {t('usage.scope.section.environment')}
                            </div>
                          )}
                          <button
                            type="button"
                            role="menuitemradio"
                            aria-checked={environmentId === 'all'}
                            data-testid="win-usage-scope-env-all"
                            className={`gb-usage-scope-item${environmentId === 'all' ? ' is-selected' : ''}`}
                            onClick={() => {
                              environmentBeforeCycleRef.current = null;
                              setEnvironmentId('all');
                              setScopeMenuOpen(false);
                            }}
                          >
                            <span className="gb-usage-scope-item-main">
                              <span className="gb-usage-scope-item-check">
                                {environmentId === 'all' && <Check size={12} />}
                              </span>
                              <span className="gb-usage-scope-item-label">
                                {t('ssh.scope.all', undefined, '全部')}
                              </span>
                            </span>
                            {(envShareTextById.has('local') || normalizedSshHosts.length > 0) && (
                              <span className="gb-usage-scope-item-meta tabular">100%</span>
                            )}
                          </button>
                          <button
                            type="button"
                            role="menuitemradio"
                            aria-checked={environmentId === 'local'}
                            data-testid="win-usage-scope-env-local"
                            className={`gb-usage-scope-item${environmentId === 'local' ? ' is-selected' : ''}`}
                            onClick={() => {
                              environmentBeforeCycleRef.current = null;
                              setEnvironmentId('local');
                              setScopeMenuOpen(false);
                            }}
                          >
                            <span className="gb-usage-scope-item-main">
                              <span className="gb-usage-scope-item-check">
                                {environmentId === 'local' && <Check size={12} />}
                              </span>
                              <span className="gb-usage-scope-item-label">
                                {t('ssh.scope.local', undefined, '本机')}
                              </span>
                            </span>
                            {envShareTextById.get('local') && (
                              <span className="gb-usage-scope-item-meta tabular">
                                {envShareTextById.get('local')}
                              </span>
                            )}
                          </button>
                          {[...onlineHosts, ...offlineHosts].map((host) => {
                            const isSelected = environmentId === host.id;
                            const label =
                              host.state === 'auth_expired'
                                ? `${host.hostLabel} · ${t(sshStateI18nKey(host.state))}`
                                : host.state !== 'online'
                                ? t('usage.env.offline_suffix', { label: host.hostLabel })
                                : host.hostLabel;
                            const shareText = envShareTextById.get(host.id);
                            return (
                              <button
                                key={host.id}
                                type="button"
                                role="menuitemradio"
                                aria-checked={isSelected}
                                data-testid={`win-usage-scope-env-${host.id}`}
                                className={`gb-usage-scope-item${isSelected ? ' is-selected' : ''}`}
                                onClick={() => {
                                  environmentBeforeCycleRef.current = null;
                                  setEnvironmentId(host.id);
                                  setScopeMenuOpen(false);
                                }}
                              >
                                <span className="gb-usage-scope-item-main">
                                  <span className="gb-usage-scope-item-check">
                                    {isSelected && <Check size={12} />}
                                  </span>
                                  <span className="gb-usage-scope-item-label">{label}</span>
                                </span>
                                {shareText && (
                                  <span className="gb-usage-scope-item-meta tabular">{shareText}</span>
                                )}
                              </button>
                            );
                          })}
                          <button
                            type="button"
                            role="menuitem"
                            className="gb-usage-scope-item"
                            disabled={!reachable || remoteSyncing}
                            style={{ color: 'var(--text-secondary)', fontSize: 11.5 }}
                            onClick={() => {
                              setScopeMenuOpen(false);
                              void refreshRemoteEnvironments(environmentId);
                            }}
                          >
                            <span className="gb-usage-scope-item-main">
                              <span className="gb-usage-scope-item-check">
                                <RotateCw size={11} className={remoteSyncing ? 'gb-spin' : undefined} />
                              </span>
                              <span className="gb-usage-scope-item-label">
                                {locale === 'en' ? 'Sync SSH' : '同步 SSH'}
                              </span>
                            </span>
                          </button>
                        </>
                      )}
                      {hasSshEnvs && showAccountSection && <div className="gb-usage-scope-divider" />}
                      {showAccountSection && (
                        <>
                          {hasSshEnvs && (
                            <div className="gb-usage-scope-section">
                              {t('usage.scope.section.account')}
                            </div>
                          )}
                          <button
                            type="button"
                            role="menuitemradio"
                            aria-checked={accountId === 'all'}
                            data-testid="win-usage-scope-acc-all"
                            className={`gb-usage-scope-item${accountId === 'all' ? ' is-selected' : ''}`}
                            onClick={() => {
                              handleAccountSelectChange('all');
                              setScopeMenuOpen(false);
                            }}
                          >
                            <span className="gb-usage-scope-item-main">
                              <span className="gb-usage-scope-item-check">
                                {accountId === 'all' && <Check size={12} />}
                              </span>
                              <span className="gb-usage-scope-item-label">
                                {t('usage.account.all')}
                              </span>
                            </span>
                          </button>
                          {formattedAccountItems.map((acc) => {
                            const isSelected = accountId === acc.id;
                            return (
                              <button
                                key={acc.id}
                                type="button"
                                role="menuitemradio"
                                aria-checked={isSelected}
                                data-testid={`win-usage-scope-acc-${acc.id}`}
                                className={`gb-usage-scope-item${isSelected ? ' is-selected' : ''}`}
                                onClick={() => {
                                  handleAccountSelectChange(acc.id);
                                  setScopeMenuOpen(false);
                                }}
                              >
                                <span className="gb-usage-scope-item-main">
                                  <span className="gb-usage-scope-item-check">
                                    {isSelected && <Check size={12} />}
                                  </span>
                                  <span className="gb-usage-scope-item-label">{acc.label}</span>
                                </span>
                              </button>
                            );
                          })}
                        </>
                      )}
                    </div>
                  );
                })()}
              </div>
            )}

            <div className="gb-usage-time-cluster">
              {!isPeriodSegmentFolded && (
                <div
                  ref={periodSegRef}
                  className="gb-segmented gb-usage-period-seg"
                  data-testid="win-usage-period-segment"
                >
                  {FIXED_PERIODS.map((p) => {
                    const segLabel =
                      p === '7d'
                        ? t('usage.period.7d_short')
                        : p === '30d'
                        ? t('usage.period.30d_short')
                        : t(`usage.period.${p}`);
                    return (
                      <button
                        key={p}
                        type="button"
                        className={`gb-segmented-btn ${period === p ? 'active' : ''}`}
                        onClick={() => {
                          setActiveQuotaCycle(null);
                          restoreScopeBeforeQuotaCycleIfNeeded();
                          setPeriod(p);
                        }}
                      >
                        {segLabel}
                      </button>
                    );
                  })}
                </div>
              )}

              <div ref={customPopoverRef} style={{ position: 'relative' }}>
                <button
                  ref={customTriggerRef}
                  type="button"
                  className={`gb-usage-pill-trigger${period === 'custom' ? ' is-active' : ''}`}
                  data-testid="win-usage-custom-trigger"
                  aria-label={t('usage.period.more_a11y')}
                  aria-haspopup="dialog"
                  aria-expanded={customPopoverOpen}
                  onClick={() => setCustomPopoverOpen((prev) => !prev)}
                >
                  {period === 'custom' && activeQuotaCycle ? (
                    <Timer size={12.5} className="gb-usage-pill-icon" />
                  ) : (
                    <Calendar size={12.5} className="gb-usage-pill-icon" />
                  )}
                  <span>{customButtonLabel}</span>
                  <ChevronDown size={11.5} className="gb-usage-pill-chevron" />
                </button>
                {customPopoverOpen && (
                  <UsageCustomRangePopover
                    anchorRef={customPopoverRef}
                    onClose={() => setCustomPopoverOpen(false)}
                    startDate={customStartDate}
                    endDate={customEndDate}
                    cycleOptions={quotaCycleOptions}
                    activeCycleId={period === 'custom' ? activeQuotaCycle?.id ?? null : null}
                    activeCalendarPreset={period === 'custom' ? matchedCalendarPreset : null}
                    commonPeriods={commonPopoverPeriods}
                    activeCommonPeriod={period === 'custom' ? null : period}
                    locale={locale}
                    t={t}
                    onSelectCommonPeriod={(nextP) => {
                      setCustomPopoverOpen(false);
                      setActiveQuotaCycle(null);
                      restoreScopeBeforeQuotaCycleIfNeeded();
                      setPeriod(nextP);
                    }}
                    onSelectCycle={handleSelectQuotaCycle}
                    onSelectPreset={applyCustomDatePreset}
                    onApplyDates={handleApplyCustomDates}
                  />
                )}
              </div>
            </div>
          </div>

          <div ref={headerActionsRef} className="gb-usage-header-actions">
            <button
              type="button"
              className="gb-btn gb-btn-sm"
              data-testid="win-usage-refresh-btn"
              disabled={!reachable || loading || isCustomInvalid}
              onClick={handleRefreshUsage}
            >
              <RotateCw size={12} className={loading ? 'gb-spin' : undefined} />
              <span>{t('common.refresh')}</span>
            </button>
            <div ref={exportMenuRef} style={{ position: 'relative' }}>
              <button
                type="button"
                className="gb-btn gb-btn-sm"
                data-testid="win-usage-export-btn"
                disabled={!canExport}
                aria-haspopup="menu"
                aria-expanded={exportMenuOpen}
                onClick={() => setExportMenuOpen((prev) => !prev)}
              >
                <Download size={12} />
                <span>{t('usage.export_btn')}</span>
              </button>
              {exportMenuOpen && canExport && (
                <div
                  role="menu"
                  className="gb-dropdown"
                  data-testid="win-usage-export-menu"
                  style={{ minWidth: 152 }}
                >
                  <button
                    type="button"
                    role="menuitem"
                    className="gb-dropdown-item"
                    onClick={() => void handleExport('json')}
                  >
                    {t('usage.export.json')}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="gb-dropdown-item"
                    onClick={() => void handleExport('csv')}
                  >
                    {t('usage.export.csv')}
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {selectedSshHost && (selectedSshHost.state === 'offline_recent' || selectedSshHost.state === 'historical_only') && (
        <div className="gb-subcard" style={{ padding: '8px 12px', fontSize: 11.5, color: 'var(--text-secondary)' }}>
          {selectedSshHost.state === 'offline_recent'
            ? t('usage.env.offline_recent_notice', { host: selectedSshHost.hostLabel })
            : t('usage.env.historical_notice', { host: selectedSshHost.hostLabel })}
        </div>
      )}

      {readError && (
        <div
          data-testid="win-usage-read-error-banner"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            padding: '8px 12px',
            borderRadius: 10,
            fontSize: 11.5,
            fontWeight: 500,
            color: 'var(--warning)',
            background: 'color-mix(in srgb, var(--warning) 10%, transparent)',
            border: '1px solid color-mix(in srgb, var(--warning) 28%, transparent)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <AlertTriangle size={13} style={{ flexShrink: 0 }} />
            <span>
              {!report
                ? t('menu_panel.usage.read_failed', { error: maskText(readError) })
                : lastSuccessAt
                ? t('usage.error.read_keep_cached_time', {
                    period: t(`usage.period.${period}`),
                    time: `${String(lastSuccessAt.getHours()).padStart(2, '0')}:${String(
                      lastSuccessAt.getMinutes(),
                    ).padStart(2, '0')}`,
                    error: maskText(readError),
                  })
                : t('usage.error.read_keep_cached', {
                    period: t(`usage.period.${period}`),
                    error: maskText(readError),
                  })}
            </span>
          </div>
          <button
            type="button"
            className="gb-btn gb-btn-sm"
            data-testid="win-usage-read-error-retry-btn"
            disabled={!reachable || loading || isCustomInvalid}
            onClick={handleRefreshUsage}
          >
            {t('usage.error.retry')}
          </button>
        </div>
      )}

      {/* Full-width Token Usage & Trend Card */}
      <div className="gb-card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
          <div style={{ minWidth: 0 }}>
            <div className="gb-usage-token-title-row">
              <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', lineHeight: 1.2 }}>
                {t('usage.section.token_usage')}
              </span>
            </div>
            <div className="gb-display-num" style={{ fontSize: 30, fontWeight: 700, lineHeight: 1.15, marginTop: 3 }}>
              {isUnavailable ? '—' : formatCompactTokens(totalTokens, locale, true)}
            </div>
            <div className="tabular" style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 4 }}>
              {isUnavailable
                ? t('usage.unavailable.tokens')
                : report
                ? t('usage.tokens.summary', {
                    input: formatCompactTokens(promptTokens, locale, true),
                    cached: formatCompactTokens(cachedTokens, locale, true),
                    cacheWrite: cacheWritePart,
                    output: formatCompactTokens(outputTokens, locale, true),
                  })
                : t('usage.tokens.placeholder')}
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 5, flexShrink: 0, maxWidth: '58%' }}>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <button
                type="button"
                data-testid="win-usage-quota-est-btn"
                className="gb-disclosure-pill gb-usage-inline-pill gb-focusable"
                title={t('usage.quota_est.entry_tooltip')}
                onClick={() => setQuotaEstOpen(true)}
              >
                <Gauge size={11.5} className="gb-disclosure-pill-icon gb-usage-inline-pill-icon" aria-hidden="true" />
                <span>{t('usage.quota_est.entry_btn')}</span>
                <ChevronRight size={11} className="gb-disclosure-pill-chevron gb-usage-inline-pill-chevron" aria-hidden="true" />
              </button>
              <div className="gb-segmented">
                <button
                  type="button"
                  className={`gb-segmented-btn ${chartMetric === 'tokens' ? 'active' : ''}`}
                  style={{ height: 22, padding: '0 8px', fontSize: 11 }}
                  onClick={() => setChartMetric('tokens')}
                >
                  {t('menu_panel.dim.tokens')}
                </button>
                <button
                  type="button"
                  className={`gb-segmented-btn ${chartMetric === 'requests' ? 'active' : ''}`}
                  style={{ height: 22, padding: '0 8px', fontSize: 11 }}
                  onClick={() => setChartMetric('requests')}
                >
                  {t('menu_panel.dim.requests')}
                </button>
              </div>
            </div>
            {period === 'custom' && (
              <button
                type="button"
                data-testid="win-usage-trend-heading"
                className="gb-focusable"
                onClick={() => setCustomPopoverOpen(true)}
                style={{
                  border: 'none',
                  borderRadius: 4,
                  background: 'transparent',
                  padding: 0,
                  color: 'var(--text-secondary)',
                  fontSize: 11.5,
                  fontWeight: 500,
                  cursor: 'pointer',
                  textAlign: 'right',
                }}
              >
                {trendHeadingText}
              </button>
            )}
            {trendRangeSubtext && (
              <div className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)', textAlign: 'right' }}>
                {trendRangeSubtext}
              </div>
            )}
          </div>
        </div>

        <TrendChart
          points={trendPoints}
          metric={chartMetric}
          locale={locale}
          height={138}
        />
      </div>

      {/* Middle 2-Column Row: API Cost Donut + Requests & Cache */}
      <div className="gb-usage-mid-grid">
        {/* Left: API Cost Estimation */}
        <div className="gb-card" style={{ padding: 15, display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 13.5, fontWeight: 600 }}>{t('usage.section.cost')}</span>
              {!isUnavailable && isPartialCost && (
                <span className="gb-pill gb-pill-warning" style={{ height: 18, fontSize: 10 }}>
                  {t('usage.cost.partial_badge')}
                </span>
              )}
              <button
                type="button"
                data-testid="win-usage-pricing-btn"
                className="gb-disclosure-pill gb-usage-inline-pill gb-focusable"
                onClick={() => setPricingOpen(true)}
              >
                <Tag size={11.5} className="gb-disclosure-pill-icon gb-usage-inline-pill-icon" aria-hidden="true" />
                <span>{t('pricing_sheet.title')}</span>
                <ChevronRight size={11} className="gb-disclosure-pill-chevron gb-usage-inline-pill-chevron" aria-hidden="true" />
              </button>
            </div>
            <span className="gb-display-num" style={{ fontSize: 23, fontWeight: 700 }}>
              {isUnavailable
                ? '—'
                : isAllUnpriced
                ? t('menu_panel.usage.unpriced')
                : formatUsd(estimatedUsd)}
            </span>
          </div>

          <div className="gb-divider" />

          {donutSlices.length > 0 ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 16, flex: 1, minWidth: 0 }}>
              <DonutChart
                slices={donutSlices}
                totalUsd={effectiveTotalUsd}
                centerCaption={t('component.donut.equivalent_bill')}
              />
              <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 7 }}>
                {donutSlices.map((s, sliceIdx) => {
                  const pct = donutPercentages[sliceIdx] ?? 0;
                  const pctStr = s.usd > 0 && pct === 0 ? '<1%' : `${pct}%`;
                  return (
                    <div key={s.label} style={{ display: 'flex', alignItems: 'flex-start', gap: 7, minWidth: 0 }}>
                      <span
                        style={{
                          width: 8,
                          height: 8,
                          borderRadius: '50%',
                          background: s.color,
                          marginTop: 4,
                          flexShrink: 0,
                        }}
                      />
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div
                          style={{
                            fontSize: 12,
                            fontWeight: 600,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                          title={s.label}
                        >
                          {s.label}
                        </div>
                        <div className="tabular" style={{ fontSize: 10.5, color: 'var(--text-secondary)' }}>
                          {t('usage.donut.value_share', { usd: formatUsd(s.usd), pct: pctStr })}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', padding: '24px 0', textAlign: 'center' }}>
              {isUnavailable
                ? t('usage.unavailable.cost')
                : modelRows.length === 0
                ? t('usage.donut.empty_calls')
                : isAllUnpriced
                ? t('usage.donut.no_pricing')
                : t('usage.donut.zero_cost')}
            </div>
          )}

          {!isUnavailable && (effectiveUnpricedCount > 0 || outdatedModelsCount > 0) && (
            <div style={{ fontSize: 11, color: 'var(--warning)' }}>
              {[
                effectiveUnpricedCount > 0
                  ? t('usage.cost.unpriced_models_note', { count: effectiveUnpricedCount })
                  : '',
                outdatedModelsCount > 0
                  ? t('usage.cost.outdated_models', { count: outdatedModelsCount })
                  : '',
              ]
                .filter(Boolean)
                .join(' · ')}
            </div>
          )}
        </div>

        {/* Right: Requests & Efficiency */}
        <div className="gb-card" style={{ padding: 15, display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span style={{ fontSize: 13.5, fontWeight: 600 }}>{t('usage.section.requests_cache')}</span>
            <button
              type="button"
              data-testid="win-usage-request-details-btn"
              className="gb-disclosure-pill gb-usage-inline-pill gb-focusable"
              disabled={isCustomInvalid || !reachable}
              onClick={() => {
                if (isCustomInvalid) return;
                setLogOpen(true);
              }}
            >
              <FileText size={11.5} className="gb-disclosure-pill-icon gb-usage-inline-pill-icon" aria-hidden="true" />
              <span>{t('usage.request_details_btn')}</span>
              <ChevronRight size={11} className="gb-disclosure-pill-chevron gb-usage-inline-pill-chevron" aria-hidden="true" />
            </button>
          </div>

          <div className="gb-divider" />

          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'space-between', gap: 12 }}>
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'flex-start', gap: 9 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                <div>
                  <div style={{ fontSize: 12.5, fontWeight: 600 }}>{t('usage.section.cache_hit_rate')}</div>
                  <div className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                    {isUnavailable
                      ? t('usage.unavailable.cache')
                      : t('usage.cache.read_detail', {
                          count: formatCompactTokens(cachedTokens, locale, true),
                        })}
                  </div>
                </div>
                <div className="gb-display-num" style={{ fontSize: 22, fontWeight: 700 }}>
                  {isUnavailable ? '—' : `${cacheHitRate.toFixed(1)}%`}
                </div>
              </div>

              <div style={{ height: 7, borderRadius: 999, background: 'var(--track)', overflow: 'hidden' }}>
                {!isUnavailable && (
                  <div
                    className="gb-quota-fill"
                    style={{
                      width: `${Math.max(0, Math.min(100, cacheHitRate))}%`,
                      height: '100%',
                      borderRadius: 999,
                      background: 'linear-gradient(90deg, var(--bar-grad-top) 0%, var(--bar-grad-bottom) 100%)',
                      boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.24)',
                      transition: 'width 260ms var(--ease-hover)',
                    }}
                  />
                )}
              </div>
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                borderTop: '1px solid var(--divider)',
                paddingTop: 11,
              }}
            >
              <div
                title={requestsSubcardTooltip}
                style={{ padding: '4px 12px 2px 0', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 4 }}
              >
                <div style={{ fontSize: 11, fontWeight: 500, color: 'var(--text-secondary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {t('usage.section.total_requests')}
                </div>
                <div className="tabular" style={{ fontSize: 18, fontWeight: 700, lineHeight: 1.2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {isUnavailable ? (
                    '—'
                  ) : (
                    <>
                      <span>{requestSuffix ? requestCountText : requestFullText}</span>
                      {requestSuffix && (
                        <span style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--text-secondary)' }}>
                          {requestSuffix}
                        </span>
                      )}
                    </>
                  )}
                </div>
                <div className="tabular" style={{ fontSize: 10.5, color: 'var(--text-secondary)', marginTop: 1, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {isUnavailable
                    ? t('usage.unavailable.requests')
                    : requestCount > 0
                    ? t('usage.requests.avg_per_call', {
                        count: formatCompactTokens(Math.round(totalTokens / requestCount), locale, true),
                      })
                    : t('usage.requests.none')}
                </div>
              </div>

              <div
                title={speedSubcardTooltip}
                style={{
                  borderLeft: '1px solid var(--divider)',
                  padding: '4px 0 2px 14px',
                  minWidth: 0,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                }}
              >
                <div style={{ fontSize: 11, fontWeight: 500, color: 'var(--text-secondary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {t('usage.section.output_speed')}
                </div>
                <div className="tabular" style={{ fontSize: 18, fontWeight: 700, lineHeight: 1.2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {isUnavailable || !avgOutputTpsValue ? (
                    '—'
                  ) : (
                    <>
                      <span>{avgOutputTpsValue}</span>
                      <span style={{ fontSize: 11.5, fontWeight: 500, color: 'var(--text-secondary)' }}> tok/s</span>
                    </>
                  )}
                </div>
                <div className="tabular" style={{ fontSize: 10.5, color: 'var(--text-secondary)', marginTop: 1, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {!isUnavailable && avgOutputTpsValue
                    ? speedSampleCount > 0
                      ? t('usage.speed.weighted_desc', { count: formatCompactCount(speedSampleCount, locale, 10_000) })
                      : ''
                    : t('usage.speed.no_samples')}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Model Breakdown List */}
      <div
        className="gb-card"
        data-testid="win-usage-model-breakdown-card"
        style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 14 }}
      >
        <div
          data-testid="win-usage-breakdown-header"
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}
        >
          <span style={{ fontSize: 13.5, fontWeight: 600 }}>{t('usage.section.model_breakdown')}</span>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
            <span className="tabular" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
              {modelRows.length > 0
                ? showEffortSplit
                  ? modelRows.length === 1
                    ? t('usage.models.entry_single')
                    : t('usage.models.entries_count', { count: modelRows.length })
                  : t('usage.models.count', { count: modelRows.length })
                : ''}
            </span>
            {hasThinkingEffortVariants && (
              <div
                className="gb-segmented"
                data-testid="win-usage-effort-segment"
                role="tablist"
                aria-label={t('usage.model_view.a11y')}
              >
                <button
                  type="button"
                  className={`gb-segmented-btn ${!effortSplit ? 'active' : ''}`}
                  style={{ height: 21, padding: '0 9px', fontSize: 11.5 }}
                  onClick={() => setEffortSplit(false)}
                >
                  {t('usage.model_view.folded')}
                </button>
                <button
                  type="button"
                  className={`gb-segmented-btn ${effortSplit ? 'active' : ''}`}
                  style={{ height: 21, padding: '0 9px', fontSize: 11.5 }}
                  onClick={() => setEffortSplit(true)}
                >
                  {t('usage.model_view.by_effort')}
                </button>
              </div>
            )}
          </div>
        </div>

        {modelRows.length === 0 ? (
          <div
            style={{
              padding: '28px 0',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 8,
              color: 'var(--text-secondary)',
            }}
          >
            <BarChart2 size={22} />
            <span style={{ fontSize: 13 }}>{t('usage.models.empty')}</span>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
            {modelRows.map((item, idx) => {
              const name = localizedModelLabel(item.model, locale);
              const effortLabel = showEffortSplit ? thinkingEffortDisplayLabel(item.thinkingEffort) : null;
              const speedLabel = formatOutputTps(item.avgOutputTps ?? item.medianOutputTps);
              const sharePct =
                totalTokens > 0 ? Math.min(100, Math.max(0, Math.round((item.totalTokens / totalTokens) * 100))) : 0;
              const shareText = item.totalTokens > 0 && sharePct === 0 ? '<1%' : `${sharePct}%`;
              const costLabel =
                item.priced || item.partiallyPriced
                  ? `${item.partiallyPriced ? t('usage.models.partial_prefix') : ''}${formatUsd(item.estimatedUsd)}`
                  : item.totalTokens > 0
                  ? t('menu_panel.usage.unpriced')
                  : '$0.00';

              return (
                <div key={`${item.model}::${item.thinkingEffort ?? ''}::${idx}`}>
                  {idx > 0 && <div className="gb-divider" style={{ marginBottom: 9 }} />}
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
                      <div
                        style={{
                          width: 22,
                          height: 22,
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          flexShrink: 0,
                        }}
                      >
                        <BrandIcons modelId={item.modelId} fallbackName={name} size={14} isDark={isDark} />
                      </div>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                          <span
                            style={{
                              fontSize: 13.5,
                              fontWeight: 600,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {name}
                          </span>
                          {effortLabel && (
                            <span
                              className="gb-pill gb-pill-blue"
                              style={{ height: 17, fontSize: 10, padding: '0 6px', flexShrink: 0 }}
                            >
                              {effortLabel}
                            </span>
                          )}
                        </div>
                        <div
                          className="tabular"
                          style={{
                            fontSize: 11.5,
                            color: 'var(--text-secondary)',
                            marginTop: 2,
                            display: 'flex',
                            alignItems: 'center',
                            gap: 6,
                          }}
                        >
                          <span style={{ color: 'var(--text)', fontWeight: 600 }}>
                            {t('usage.model_row.tokens', {
                              tokens: formatCompactTokens(item.totalTokens, locale, true),
                            })}
                          </span>
                          <span style={{ color: 'var(--text-tertiary)' }}>·</span>
                          <span>
                            {t('usage.model_row.requests', { count: formatInteger(item.requestCount, locale) })}
                          </span>
                          {speedLabel && (
                            <>
                              <span style={{ color: 'var(--text-tertiary)' }}>·</span>
                              <span>{speedLabel}</span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>

                    <div style={{ textAlign: 'right', flexShrink: 0 }}>
                      <div className="tabular" style={{ fontSize: 14, fontWeight: 700 }}>
                        {costLabel}
                      </div>
                      <div className="tabular" style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2 }}>
                        {t('usage.model_row.share', { share: shareText })}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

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
          {isUnavailable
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
