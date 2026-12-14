import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react';
import { buildUsageSummaryCsv, createUsageExportMask, redactUsageExport } from '../../lib/csv';
import { getCustomDatePresetRange, type CustomDatePreset } from '../../lib/date';
import {
  formatAccountOptionLabel,
  formatLocalIsoDate,
  formatShortDateTime,
} from '../../lib/format';
import type { ResolvedLocale } from '../../lib/i18n';
import {
  pickSaveCsvPath,
  pickSaveJsonPath,
  saveCsvFile,
  saveJsonFile,
} from '../../lib/tauri';
import { displaySshHostLabel, type NormalizedSshEnv } from '../../lib/ssh';
import type {
  AccountRecord,
  AvailableAccountUsageOption,
  EnvironmentNode,
  EnvironmentShareBreakdown,
  FixedUsagePeriodKey,
  UiConfig,
  UsagePeriodKey,
  UsageSummaryReply,
} from '../../lib/types';
import type { UsageQuotaCycleOption } from '../../lib/usage-cycles';
import type { AppContextValue } from '../../context/AppContext';
import {
  FIXED_PERIODS,
  clipScopeLabel,
  scopeAccountShortLabel,
  scopeEnvironmentShortLabel,
} from './usage-derivations';

export interface UseUsagePageActionsParams {
  canExport: boolean;
  report: UsageSummaryReply | null | undefined;
  period: UsagePeriodKey;
  setPeriod: Dispatch<SetStateAction<UsagePeriodKey>>;
  activeQuotaCycle: UsageQuotaCycleOption | null;
  setActiveQuotaCycle: Dispatch<SetStateAction<UsageQuotaCycleOption | null>>;
  customStartDate: string;
  setCustomStartDate: Dispatch<SetStateAction<string>>;
  customEndDate: string;
  setCustomEndDate: Dispatch<SetStateAction<string>>;
  setSelectedCalendarPreset: Dispatch<SetStateAction<CustomDatePreset | null>>;
  setCustomPopoverOpen: Dispatch<SetStateAction<boolean>>;
  setExportMenuOpen: Dispatch<SetStateAction<boolean>>;
  config: UiConfig;
  availableAccountOptions: AvailableAccountUsageOption[];
  accounts: AccountRecord[];
  sshEnvironments: EnvironmentNode[];
  normalizedSshHosts: NormalizedSshEnv[];
  selectedSshHost: NormalizedSshEnv | null;
  accountId: string;
  setAccountId: Dispatch<SetStateAction<string>>;
  environmentId: string;
  setEnvironmentId: Dispatch<SetStateAction<string>>;
  envBreakdown: EnvironmentShareBreakdown | undefined;
  envLocalSharePct: number;
  envSshSharePct: number;
  envHasSshData: boolean;
  usageByPeriod: Partial<Record<FixedUsagePeriodKey, UsageSummaryReply>>;
  matchedCalendarPreset: CustomDatePreset | null;
  isScoped: boolean;
  isCustomInvalid: boolean;
  hasExactCycle: boolean;
  currentQueryKey: string;
  showEffortSplit: boolean;
  isPeriodSegmentFolded: boolean;
  setIsPeriodSegmentFolded: Dispatch<SetStateAction<boolean>>;
  accountBeforeCycleRef: MutableRefObject<string | null>;
  environmentBeforeCycleRef: MutableRefObject<string | null>;
  fetchSeqRef: MutableRefObject<number>;
  lastSuccessAtByKeyRef: MutableRefObject<Map<string, Date>>;
  headerRowRef: RefObject<HTMLDivElement | null>;
  headerTitleRef: RefObject<HTMLHeadingElement | null>;
  headerActionsRef: RefObject<HTMLDivElement | null>;
  scopeTriggerRef: RefObject<HTMLButtonElement | null>;
  periodSegRef: RefObject<HTMLDivElement | null>;
  customTriggerRef: RefObject<HTMLButtonElement | null>;
  measuredSegWidthRef: MutableRefObject<Partial<Record<ResolvedLocale, number>>>;
  measuredMoreWidthRef: MutableRefObject<Partial<Record<ResolvedLocale, number>>>;
  setScopedReport: Dispatch<SetStateAction<UsageSummaryReply | null>>;
  setScopedQueryKey: Dispatch<SetStateAction<string>>;
  fetchUsage: AppContextValue['fetchUsage'];
  showToast: (message: string, error?: boolean) => void;
  locale: ResolvedLocale;
  t: (key: string, params?: Record<string, string | number>, fallback?: string) => string;
}

export function useUsagePageActions({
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
  isScoped,
  isCustomInvalid,
  hasExactCycle,
  currentQueryKey,
  showEffortSplit,
  isPeriodSegmentFolded,
  setIsPeriodSegmentFolded,
  accountBeforeCycleRef,
  environmentBeforeCycleRef,
  fetchSeqRef,
  lastSuccessAtByKeyRef,
  headerRowRef,
  headerTitleRef,
  headerActionsRef,
  scopeTriggerRef,
  periodSegRef,
  customTriggerRef,
  measuredSegWidthRef,
  measuredMoreWidthRef,
  setScopedReport,
  setScopedQueryKey,
  fetchUsage,
  showToast,
  locale,
  t,
}: UseUsagePageActionsParams) {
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

  return {
    handleExport,
    restoreScopeBeforeQuotaCycleIfNeeded,
    handleSelectQuotaCycle,
    applyCustomDatePreset,
    handleApplyCustomDates,
    handleRefreshUsage,
    handleAccountSelectChange,
    hasSshEnvs,
    showAccountSection,
    showScopePill,
    formattedAccountItems,
    envShareTextById,
    scopeTriggerState,
    customButtonLabel,
    commonPopoverPeriods,
  };
}
