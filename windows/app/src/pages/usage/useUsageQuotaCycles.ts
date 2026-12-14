import { useEffect, useMemo, type MutableRefObject } from 'react';
import { formatLocalIsoDate } from '../../lib/format';
import type { ResolvedLocale } from '../../lib/i18n';
import { parseQuotaContract } from '../../lib/quota';
import { fuseAccountWithSshHosts, normalizeSshEnvironment } from '../../lib/ssh';
import type {
  AccountRecord,
  DashboardSummaryReply,
  EnvironmentNode,
} from '../../lib/types';
import {
  buildQuotaCycleOptions,
  type UsageQuotaCycleOption,
} from '../../lib/usage-cycles';

export interface UseUsageQuotaCyclesParams {
  accounts: AccountRecord[];
  activeAccountId: string;
  accountId: string;
  environmentId: string;
  dashboard: DashboardSummaryReply | null;
  sshEnvironments: EnvironmentNode[];
  locale: ResolvedLocale;
  activeQuotaCycle: UsageQuotaCycleOption | null;
  setActiveQuotaCycle: (opt: UsageQuotaCycleOption | null) => void;
  setCustomStartDate: (iso: string) => void;
  setCustomEndDate: (iso: string) => void;
  environmentBeforeCycleRef: MutableRefObject<string | null>;
}

export function useUsageQuotaCycles({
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
}: UseUsageQuotaCyclesParams) {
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

  return {
    quotaContext,
    quotaCycleOptions,
  };
}
