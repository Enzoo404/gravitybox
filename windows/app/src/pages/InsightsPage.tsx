import {
  CARD_META,
  FALLBACK_CARD_GROUPS,
  SkeletonCard,
  clipText,
  readSeasonalYearKey,
  shortAccountTriggerLabel,
  writeSeasonalYearKey,
} from './insights/InsightsMicroVisuals';
import { InsightBentoCard, InsightYearEndCard } from './insights/InsightBentoCard';
import { InsightsHeaderBar } from './insights/InsightsHeaderBar';
export { CARD_META };

import { useCallback, useEffect, useMemo, useRef, useState, } from 'react';
import {
  AlertTriangle,
} from 'lucide-react';
import { useAccountsState, useAppActions, useAppShell, useLiveStatus } from '../context/AppContext';
import { formatAccountOptionLabel } from '../lib/format';
import {
  displaySshHostLabel,
  normalizeSshEnvironment,
  sshStateSortOrder,
} from '../lib/ssh';
import { backendRequest, isTauriRuntime, openAnnualReportWindow } from '../lib/tauri';
import type {
  AvailableAccountUsageOption,
  InsightCardGroup,
  InsightCardPayload,
  InsightsRangeId,
  InsightsReportPayload,
  InsightsSummaryReply,
} from '../lib/types';
import { AnnualReportModal } from '../sheets/AnnualReportModal';
import { InsightDetailModal } from '../sheets/InsightDetailModal';

/** 开启全部年度总结用户入口（洞察页顶栏按钮、季节性邀请横幅与独立年度剧场窗口）。 */
export const ANNUAL_REPORT_ENTRY_ENABLED = true;

const SEASONAL_SEEN_KEY = 'gravitybox.annualReportSeenYear';
const SEASONAL_DISMISSED_KEY = 'gravitybox.annualReportDismissedYear';
const SESSION_FRESH_TTL_MS = 30_000;

export interface InsightsPageProps {
  range?: InsightsRangeId;
  accountId?: string;
  environmentId?: string;
  cachedSession?: {
    key: string;
    report: InsightsReportPayload;
    fetchedAt: number;
  } | null;
  onRangeChange?: (range: InsightsRangeId) => void;
  onAccountChange?: (accountId: string) => void;
  onEnvironmentChange?: (environmentId: string) => void;
  onCacheReport?: (entry: { key: string; report: InsightsReportPayload; fetchedAt: number }) => void;
}

export function InsightsPage({
  range: controlledRange,
  accountId: controlledAccountId,
  environmentId: controlledEnvId,
  cachedSession,
  onRangeChange,
  onAccountChange,
  onEnvironmentChange,
  onCacheReport,
}: InsightsPageProps = {}) {
  const { t, locale, config, isDark, maskText } = useAppShell();
  const { accountsPayload } = useAccountsState();
  const { reachable, reconnecting, sshEnvironments } = useLiveStatus();
  const { reconnectBackend } = useAppActions();
  const privacyMaskAccounts = Boolean(config.privacyMaskAccounts);

  const [localRange, setLocalRange] = useState<InsightsRangeId>(controlledRange ?? '90d');
  const [localAccountId, setLocalAccountId] = useState<string>(controlledAccountId ?? 'all');
  const [localEnvId, setLocalEnvId] = useState<string>(controlledEnvId ?? 'all');

  const range = controlledRange ?? localRange;
  const accountId = controlledAccountId ?? localAccountId;
  const rawEnvironmentId = controlledEnvId ?? localEnvId;
  const environmentId = rawEnvironmentId === 'ssh' ? 'all' : rawEnvironmentId;

  const setRange = useCallback(
    (next: InsightsRangeId) => {
      setLocalRange(next);
      onRangeChange?.(next);
    },
    [onRangeChange],
  );
  const setAccountId = useCallback(
    (next: string) => {
      setLocalAccountId(next);
      onAccountChange?.(next);
    },
    [onAccountChange],
  );
  const setEnvironmentId = useCallback(
    (next: string) => {
      setLocalEnvId(next);
      onEnvironmentChange?.(next);
    },
    [onEnvironmentChange],
  );

  const queryKey = `${range}|${accountId}|${environmentId}|${locale}`;
  const initialCommitted =
    cachedSession && cachedSession.key === queryKey
      ? {
          report: cachedSession.report,
          scope: { range, accountId, environmentId, locale },
        }
      : null;

  const [loading, setLoading] = useState<boolean>(!initialCommitted);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [committedReport, setCommittedReport] = useState<{
    report: InsightsReportPayload;
    scope: { range: InsightsRangeId; accountId: string; environmentId: string; locale: string };
  } | null>(initialCommitted);
  const report = committedReport?.report ?? null;
  const [selectedCardId, setSelectedCardId] = useState<string | null>(null);
  const [annualOpen, setAnnualOpen] = useState<boolean>(false);
  const [annualInitialYear, setAnnualInitialYear] = useState<number | undefined>(undefined);
  const [scopeMenuOpen, setScopeMenuOpen] = useState<boolean>(false);
  const [isHeaderScrolled, setIsHeaderScrolled] = useState<boolean>(false);
  const [seenSeasonalYear, setSeenSeasonalYear] = useState<string>(() => readSeasonalYearKey(SEASONAL_SEEN_KEY));
  const [dismissedSeasonalYear, setDismissedSeasonalYear] = useState<string>(() => readSeasonalYearKey(SEASONAL_DISMISSED_KEY));

  const fetchSeqRef = useRef(0);
  const stickyHeaderRef = useRef<HTMLDivElement | null>(null);
  const scopeMenuRef = useRef<HTMLDivElement | null>(null);
  const cachedSessionRef = useRef(cachedSession);
  cachedSessionRef.current = cachedSession;

  // Sticky frosted header scroll listener (identical to UsagePage)
  useEffect(() => {
    const scroller = stickyHeaderRef.current?.closest('.gb-page-scroll') as HTMLElement | null;
    if (!scroller) return;
    const onScroll = () => setIsHeaderScrolled(scroller.scrollTop > 2);
    onScroll();
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => scroller.removeEventListener('scroll', onScroll);
  }, []);

  // Outside click / Escape closes scope menu
  useEffect(() => {
    if (!scopeMenuOpen) return;
    const onPointerDown = (ev: MouseEvent) => {
      if (scopeMenuRef.current && !scopeMenuRef.current.contains(ev.target as Node)) {
        setScopeMenuOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        setScopeMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [scopeMenuOpen]);

  const fetchInsights = useCallback(
    async (force = false) => {
      if (!reachable) {
        setLoading(false);
        return;
      }
      const seq = ++fetchSeqRef.current;
      setLoading(true);
      setFetchError(null);
      try {
        const reply = await backendRequest<InsightsSummaryReply>({
          command: 'insights_summary',
          range,
          accountId,
          environmentId,
          force,
        });
        if (seq !== fetchSeqRef.current) return;
        if (reply?.ok && reply.report) {
          setCommittedReport({
            report: reply.report,
            scope: { range, accountId, environmentId, locale },
          });
          onCacheReport?.({ key: queryKey, report: reply.report, fetchedAt: Date.now() });
        } else if (reply?.error) {
          setFetchError(reply.error);
        }
      } catch (err) {
        if (seq !== fetchSeqRef.current) return;
        setFetchError(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === fetchSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [reachable, range, accountId, environmentId, locale, queryKey, onCacheReport],
  );

  useEffect(() => {
    if (!reachable) {
      fetchSeqRef.current += 1;
      setLoading(false);
      return;
    }
    const cached = cachedSessionRef.current;
    if (cached && cached.key === queryKey && Date.now() - cached.fetchedAt < SESSION_FRESH_TTL_MS) {
      fetchSeqRef.current += 1;
      setCommittedReport({
        report: cached.report,
        scope: { range, accountId, environmentId, locale },
      });
      setLoading(false);
      return;
    }
    void fetchInsights(false);
    return () => {
      fetchSeqRef.current += 1;
    };
  }, [reachable, range, accountId, environmentId, locale, queryKey, fetchInsights]);

  // Align account options with UsagePage (exclude 'unattributed', keep consistent label formatting)
  const mergedAccountOptions = useMemo(() => {
    const byId = new Map<string, AvailableAccountUsageOption>();
    const fromReport = Array.isArray(report?.available_accounts) ? report.available_accounts : [];
    for (const opt of fromReport) {
      const id = String(opt.id ?? '').trim();
      if (!id || id === 'all' || id === 'unattributed' || byId.has(id)) continue;
      byId.set(id, {
        id,
        email: opt.email ?? '',
        name: opt.name ?? '',
        label: opt.label || opt.email || id,
      });
    }
    if (byId.size === 0) {
      const saved = Array.isArray(accountsPayload?.accounts) ? accountsPayload.accounts : [];
      for (const acc of saved) {
        const id = String(acc.id ?? '').trim();
        if (!id || id === 'all' || id === 'unattributed' || byId.has(id)) continue;
        byId.set(id, {
          id,
          email: String(acc.email ?? ''),
          name: acc.name ?? '',
          label: String(acc.email || acc.name || id),
        });
      }
    }
    return Array.from(byId.values()).map((opt) => ({
      id: opt.id,
      label: formatAccountOptionLabel(opt, privacyMaskAccounts),
      rawLabel: formatAccountOptionLabel(opt, false),
    }));
  }, [accountsPayload, report?.available_accounts, privacyMaskAccounts]);

  // Merge live sshEnvironments and report.available_environments using UsagePage's canonical SSH normalizer
  const normalizedSshHosts = useMemo(() => {
    const fallback = t('ssh.remote_fallback');
    const seen = new Map<string, ReturnType<typeof normalizeSshEnvironment>>();
    for (const env of Array.isArray(sshEnvironments) ? sshEnvironments : []) {
      const norm = normalizeSshEnvironment(env, fallback, { masked: privacyMaskAccounts, locale });
      if (norm.id && norm.id !== 'local' && norm.id !== 'all') seen.set(norm.id, norm);
    }
    for (const env of Array.isArray(report?.available_environments) ? report.available_environments : []) {
      const norm = normalizeSshEnvironment(env, fallback, { masked: privacyMaskAccounts, locale });
      if (norm.id && norm.id !== 'local' && norm.id !== 'all' && !seen.has(norm.id)) {
        seen.set(norm.id, norm);
      }
    }
    return Array.from(seen.values()).sort(
      (a, b) => sshStateSortOrder(b.state) - sshStateSortOrder(a.state) || a.hostLabel.localeCompare(b.hostLabel),
    );
  }, [locale, privacyMaskAccounts, sshEnvironments, report?.available_environments, t]);

  const envShareTextById = useMemo(() => {
    const map = new Map<string, string>();
    const rawEnvs = Array.isArray(report?.available_environments) ? report.available_environments : [];
    const tokenById = new Map<string, number>();
    for (const item of rawEnvs) {
      const rec = item as unknown as Record<string, unknown>;
      const id = String(rec?.id ?? rec?.environmentId ?? '').trim();
      if (!id || id === 'all' || tokenById.has(id)) continue;
      const tok = Number(rec?.totalTokens ?? rec?.total_tokens ?? 0) || 0;
      if (tok > 0) tokenById.set(id, tok);
    }
    let sumTok = 0;
    for (const v of tokenById.values()) sumTok += v;
    if (sumTok > 0) {
      for (const [id, tok] of tokenById.entries()) {
        const pct = Math.round((tok / sumTok) * 100);
        map.set(id, pct === 0 ? '<1%' : `${pct}%`);
      }
    }
    const breakdown = report?.environment_breakdown;
    const localSharePct = Number(breakdown?.local_share_pct ?? 0) || 0;
    const sshSharePct = Number(breakdown?.ssh_share_pct ?? 0) || 0;
    const hasSshBreakdown = Boolean(breakdown?.has_ssh_data) || (Number(breakdown?.ssh_tokens ?? 0) || 0) > 0;
    if (!map.has('local') && (localSharePct > 0 || hasSshBreakdown)) {
      map.set('local', `${Math.round(localSharePct)}%`);
    }
    if (normalizedSshHosts.length === 1 && sshSharePct > 0) {
      const onlyHost = normalizedSshHosts[0]!;
      if (!map.has(onlyHost.id)) {
        const pct = Math.round(sshSharePct);
        map.set(onlyHost.id, pct === 0 ? '<1%' : `${pct}%`);
      }
    }
    return map;
  }, [report?.available_environments, report?.environment_breakdown, normalizedSshHosts]);

  const hasSsh =
    Boolean(report?.filters?.has_ssh_data) ||
    Boolean(report?.environment_breakdown?.has_ssh_data) ||
    normalizedSshHosts.length > 0 ||
    (environmentId !== 'all' && environmentId !== 'local');

  const showAccountSection = mergedAccountOptions.length > 1 || accountId !== 'all';
  const showScopePill = showAccountSection || hasSsh || environmentId !== 'all';

  const scopeSummary = useMemo(() => {
    const accObj = accountId === 'all' ? null : mergedAccountOptions.find((a) => a.id === accountId) ?? null;
    const accLabel = accObj ? shortAccountTriggerLabel(accObj.label) : null;
    const envObj =
      environmentId === 'all' || environmentId === 'local'
        ? null
        : normalizedSshHosts.find((h) => h.id === environmentId) ?? null;
    const envLabel =
      environmentId === 'local'
        ? t('ssh.scope.local')
        : envObj
        ? clipText(envObj.hostLabel, 12)
        : null;

    if (accLabel && envLabel) {
      return { label: `${envLabel} · ${accLabel}`, active: true };
    }
    if (envLabel) {
      return { label: envLabel, active: true };
    }
    if (accLabel) {
      return { label: accLabel, active: true };
    }
    return {
      label: hasSsh ? t('ssh.scope.all') : t('usage.scope.all_accounts_short'),
      active: false,
    };
  }, [accountId, environmentId, mergedAccountOptions, normalizedSshHosts, hasSsh, t]);

  const buildScopeLabel = useCallback(
    (targetRange: InsightsRangeId, targetAccountId: string, targetEnvId: string) => {
      const parts: string[] = [t(`insights.ui.range.${targetRange}`)];
      if (targetAccountId !== 'all') {
        const acc = mergedAccountOptions.find((a) => a.id === targetAccountId);
        parts.push(acc ? shortAccountTriggerLabel(acc.label) : targetAccountId);
      } else {
        parts.push(t('usage.account.all'));
      }
      if (targetEnvId !== 'all' && targetEnvId !== 'ssh') {
        if (targetEnvId === 'local') parts.push(t('ssh.scope.local'));
        else {
          const host = normalizedSshHosts.find((h) => h.id === targetEnvId);
          parts.push(
            host
              ? host.hostLabel
              : displaySshHostLabel(
                  targetEnvId,
                  targetEnvId,
                  privacyMaskAccounts,
                  locale,
                  t('ssh.remote_fallback'),
                ),
          );
        }
      }
      return parts.join(' · ');
    },
    [locale, mergedAccountOptions, normalizedSshHosts, privacyMaskAccounts, t],
  );

  const detailScopeLabel = useMemo(
    () => buildScopeLabel(range, accountId, environmentId),
    [buildScopeLabel, range, accountId, environmentId],
  );

  const committedScopeLabel = useMemo(
    () =>
      committedReport
        ? buildScopeLabel(
            committedReport.scope.range,
            committedReport.scope.accountId,
            committedReport.scope.environmentId,
          )
        : detailScopeLabel,
    [committedReport, buildScopeLabel, detailScopeLabel],
  );

  const cardGroups = useMemo<InsightCardGroup[]>(() => {
    const groups = report?.card_groups;
    if (Array.isArray(groups) && groups.length > 0) return groups;
    return FALLBACK_CARD_GROUPS;
  }, [report?.card_groups]);

  const selectedCard = useMemo<InsightCardPayload | null>(() => {
    if (!selectedCardId || !committedReport?.report?.cards) return null;
    return committedReport.report.cards[selectedCardId] ?? null;
  }, [selectedCardId, committedReport]);

  const scopeMatchesCurrent =
    committedReport?.scope.accountId === accountId && committedReport?.scope.environmentId === environmentId;

  const availableYears = useMemo(
    () =>
      scopeMatchesCurrent &&
      Array.isArray(report?.meta?.available_years) &&
      report.meta.available_years.length > 0
        ? report.meta.available_years
        : [new Date().getFullYear()],
    [scopeMatchesCurrent, report?.meta?.available_years],
  );

  // Seasonal window: Dec 1 – Jan 20
  const nowDate = new Date();
  const curMonth = nowDate.getMonth() + 1;
  const curDay = nowDate.getDate();
  const isSeasonal = curMonth === 12 || (curMonth === 1 && curDay <= 20);
  const seasonalYear = curMonth === 1 && curDay <= 20 ? nowDate.getFullYear() - 1 : nowDate.getFullYear();
  const seasonalUnseen = isSeasonal && seenSeasonalYear !== String(seasonalYear);
  const seasonalCardVisible = isSeasonal && dismissedSeasonalYear !== String(seasonalYear);
  const hasLedgerData = (report?.meta?.total_requests ?? 0) > 0;
  const showYearEndCard =
    ANNUAL_REPORT_ENTRY_ENABLED &&
    seasonalCardVisible &&
    (hasLedgerData || availableYears.includes(seasonalYear));

  const annualBtnLabel = isSeasonal
    ? t('insights.ui.annual_entry_year', { year: String(seasonalYear) })
    : t('insights.ui.annual_entry');

  const markSeasonalSeen = useCallback(() => {
    if (isSeasonal) {
      writeSeasonalYearKey(SEASONAL_SEEN_KEY, seasonalYear);
      setSeenSeasonalYear(String(seasonalYear));
    }
  }, [isSeasonal, seasonalYear]);

  const dismissYearEndCard = useCallback(() => {
    if (isSeasonal) {
      writeSeasonalYearKey(SEASONAL_DISMISSED_KEY, seasonalYear);
      setDismissedSeasonalYear(String(seasonalYear));
    }
  }, [isSeasonal, seasonalYear]);

  const openAnnualReport = useCallback(
    (explicitYear?: number) => {
      if (!ANNUAL_REPORT_ENTRY_ENABLED) return;
      markSeasonalSeen();
      const targetYear =
        explicitYear ?? (isSeasonal ? seasonalYear : (availableYears[0] ?? new Date().getFullYear()));
      if (isTauriRuntime()) {
        // T3-04: Pass an unmasked, range-free scope label to the standalone #annual window so toggling
        // Ctrl+Shift+M inside #annual can cleanly mask and unmask account & SSH host segments.
        const rawScopeParts: string[] = [];
        if (accountId !== 'all') {
          const acc = mergedAccountOptions.find((a) => a.id === accountId);
          rawScopeParts.push(acc ? shortAccountTriggerLabel(acc.rawLabel) : accountId);
        }
        if (environmentId !== 'all' && environmentId !== 'ssh') {
          if (environmentId === 'local') {
            rawScopeParts.push(t('ssh.scope.local'));
          } else {
            const fallback = t('ssh.remote_fallback');
            const rawEnv =
              (Array.isArray(sshEnvironments) ? sshEnvironments : []).find((env) => {
                const norm = normalizeSshEnvironment(env, fallback, { masked: false, locale });
                return norm.id === environmentId;
              }) ??
              (Array.isArray(report?.available_environments) ? report.available_environments : []).find((env) => {
                const norm = normalizeSshEnvironment(env, fallback, { masked: false, locale });
                return norm.id === environmentId;
              });
            const rawHostLabel = rawEnv
              ? normalizeSshEnvironment(rawEnv, fallback, { masked: false, locale }).hostLabel
              : displaySshHostLabel(environmentId, environmentId, false, locale, fallback);
            rawScopeParts.push(rawHostLabel);
          }
        }
        const scopeLabel = rawScopeParts.length > 0 ? rawScopeParts.join(' · ') : undefined;
        void openAnnualReportWindow({
          year: targetYear,
          availableYears,
          accountId,
          environmentId,
          scopeLabel,
          isDark,
        })
          .then((opened) => {
            if (!opened) {
              setAnnualInitialYear(targetYear);
              setAnnualOpen(true);
            }
          })
          .catch(() => {
            setAnnualInitialYear(targetYear);
            setAnnualOpen(true);
          });
        return;
      }
      setAnnualInitialYear(targetYear);
      setAnnualOpen(true);
    },
    [
      markSeasonalSeen,
      isSeasonal,
      seasonalYear,
      availableYears,
      accountId,
      environmentId,
      mergedAccountOptions,
      sshEnvironments,
      report?.available_environments,
      locale,
      t,
      isDark,
    ],
  );

  const renderCard = (card: InsightCardPayload, weight: 'hero' | 'wide' | 'standard') => (
    <InsightBentoCard key={card.id} card={card} weight={weight} t={t} onSelect={setSelectedCardId} />
  );

  return (
    <div className="gb-page-inner gb-fade-in">
      {/* Sticky Single-Row Frosted Header (aligned with UsagePage) */}
      <InsightsHeaderBar
        stickyHeaderRef={stickyHeaderRef}
        scopeMenuRef={scopeMenuRef}
        isHeaderScrolled={isHeaderScrolled}
        showScopePill={showScopePill}
        scopeSummary={scopeSummary}
        scopeMenuOpen={scopeMenuOpen}
        setScopeMenuOpen={setScopeMenuOpen}
        hasSsh={hasSsh}
        showAccountSection={showAccountSection}
        normalizedSshHosts={normalizedSshHosts}
        environmentId={environmentId}
        setEnvironmentId={setEnvironmentId}
        envShareTextById={envShareTextById}
        accountId={accountId}
        setAccountId={setAccountId}
        mergedAccountOptions={mergedAccountOptions}
        range={range}
        setRange={setRange}
        annualReportEntryEnabled={ANNUAL_REPORT_ENTRY_ENABLED}
        isSeasonal={isSeasonal}
        showYearEndCard={showYearEndCard}
        seasonalUnseen={seasonalUnseen}
        annualBtnLabel={annualBtnLabel}
        openAnnualReport={openAnnualReport}
        loading={loading}
        reachable={reachable}
        fetchInsights={fetchInsights}
        t={t}
      />

      {/* Inline Error Banner with Retry */}
      {fetchError && (
        <div
          role="alert"
          data-testid="insights-error-banner"
          className="gb-card"
          style={{
            padding: '10px 14px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            borderColor: 'var(--danger-border)',
            background: 'var(--danger-soft)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, fontSize: 12, color: 'var(--danger)' }}>
            <AlertTriangle size={14} style={{ flexShrink: 0 }} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {t('insights.ui.error_banner', { error: maskText(fetchError) })}
            </span>
          </div>
          <button
            type="button"
            className="gb-btn gb-btn-sm"
            onClick={() => void fetchInsights(true)}
          >
            {t('insights.ui.retry')}
          </button>
        </div>
      )}

      {!fetchError && report?.data_availability === 'historical_only' && (
        <div
          role="status"
          data-testid="insights-historical-only-banner"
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
              {t('insights.ui.historical_only_notice')}
            </span>
          </div>
          <button
            type="button"
            className="gb-btn gb-btn-sm"
            onClick={() => void fetchInsights(true)}
          >
            {t('insights.ui.retry')}
          </button>
        </div>
      )}

      {showYearEndCard && (
        <InsightYearEndCard
          seasonalYear={seasonalYear}
          t={t}
          openAnnualReport={openAnnualReport}
          dismissYearEndCard={dismissYearEndCard}
        />
      )}

      {/* Uniform 2x4 Apple Bento Gallery */}
      {report === null && loading ? (
        <div data-testid="insights-loading-skeleton" style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 12 }}>
          {Array.from({ length: 8 }, (_, i) => (
            <SkeletonCard key={i} />
          ))}
        </div>
      ) : report === null ? (
        <div
          className="gb-card"
          data-testid="insights-empty-offline"
          style={{
            padding: '28px 20px',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            textAlign: 'center',
            gap: 10,
          }}
        >
          <AlertTriangle size={18} style={{ color: 'var(--warning)' }} />
          <div style={{ fontSize: 13.5, fontWeight: 600 }}>
            {!reachable
              ? t('menu_panel.usage.service_offline')
              : fetchError
                ? maskText(fetchError)
                : t('overview.usage.stats_unavailable')}
          </div>
          {!reachable ? (
            <button
              type="button"
              className="gb-btn gb-btn-primary gb-btn-sm"
              disabled={reconnecting}
              onClick={() => void reconnectBackend()}
            >
              {t('common.reconnect')}
            </button>
          ) : (
            <button
              type="button"
              className="gb-btn gb-btn-sm"
              onClick={() => void fetchInsights(true)}
            >
              {t('insights.ui.retry')}
            </button>
          )}
        </div>
      ) : (
        <div
          data-testid="insights-bento-root"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
            opacity: loading ? 0.68 : 1,
            transition: 'opacity 140ms ease',
          }}
        >
          {(() => {
            const dict = report?.cards ?? {};
            const spotlightEntries: Array<{ card: InsightCardPayload; weight: 'hero' | 'wide' | 'standard' }> = [];
            const pairedEntries: Array<{ card: InsightCardPayload; weight: 'hero' | 'wide' | 'standard' }> = [];
            for (const group of cardGroups) {
              for (const entry of group.cards) {
                const c = dict[entry.id];
                if (!c) continue;
                if (group.id === 'spotlight' && spotlightEntries.length < 2) {
                  spotlightEntries.push({ card: c, weight: entry.weight });
                } else {
                  pairedEntries.push({ card: c, weight: 'standard' });
                }
              }
            }
            return (
              <>
                {spotlightEntries.length > 0 && (
                  <section
                    data-testid="insights-group-spotlight"
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                      gap: 12,
                    }}
                  >
                    {spotlightEntries.map(({ card, weight }) => renderCard(card, weight))}
                  </section>
                )}
                {pairedEntries.length > 0 && (
                  <section
                    data-testid="insights-bento-paired-grid"
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                      gap: 12,
                    }}
                  >
                    {pairedEntries.map(({ card }) => renderCard(card, 'standard'))}
                  </section>
                )}
              </>
            );
          })()}
        </div>
      )}

      {/* Modals */}
      <InsightDetailModal
        open={Boolean(selectedCard && committedReport)}
        card={selectedCard}
        range={committedReport?.scope.range ?? range}
        accountId={committedReport?.scope.accountId ?? accountId}
        environmentId={committedReport?.scope.environmentId ?? environmentId}
        scopeLabel={committedScopeLabel}
        snapshotId={committedReport?.report?.snapshot_id}
        onSnapshotExpired={() => void fetchInsights(true)}
        onClose={() => setSelectedCardId(null)}
      />

      {ANNUAL_REPORT_ENTRY_ENABLED && (
        <AnnualReportModal
          open={annualOpen}
          initialYear={annualInitialYear}
          availableYears={availableYears}
          accountId={accountId}
          environmentId={environmentId}
          scopeLabel={accountId !== 'all' || environmentId !== 'all' ? detailScopeLabel : undefined}
          onClose={() => setAnnualOpen(false)}
        />
      )}
    </div>
  );
}
