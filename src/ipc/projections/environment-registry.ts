import { randomUUID } from 'node:crypto';
import type { QuotaData, QuotaOverview } from '../../accounts.js';
import type { EnvironmentLifecycleState, EnvironmentNode } from '../../usage-types.js';
import { getActiveLocale } from '../../i18n.js';
import { cleanHostLabel } from '../../ssh-context.js';
import { resolveSessionRemoteEnvironmentId } from '../../remote-usage-sync.js';
import type { RemoteSessionState } from '../../controller/types.js';
import { normalizeSubscriptionTier, projectQuotaContract } from './account-quota.js';
import {
  computeQuotaFreshness,
  fuseAccountQuotaAcrossEnvironments,
  type RemoteQuotaCandidate,
} from './quota-fusion.js';

export interface EnvironmentRegistryLocalAccountInput {
  email?: string | null;
  name?: string | null;
  tier?: string | null;
  quota?: QuotaData | null;
  observedAtSec?: number | null;
  lastError?: string | null;
  lastSyncedAtSec?: number | null;
}

export interface EnvironmentRegistryHistoricalInput {
  environmentId: string;
  hostLabel?: string;
  lastSyncedAtSec?: number | null;
}

export interface EnvironmentRegistryBuildInput {
  nowMs?: number;
  localWindowCount: number;
  localFocusedAt: number;
  focusedEnvironmentId: string;
  localAccount?: EnvironmentRegistryLocalAccountInput | null;
  remoteSessions: RemoteSessionState[];
  windowCountsByEnvId?: ReadonlyMap<string, number>;
  historicalEnvironments?: ReadonlyArray<EnvironmentRegistryHistoricalInput>;
  receiptSyncTimes?: ReadonlyMap<string, number>;
  remoteSyncRevision: number;
  staleAfterSeconds?: number;
  matchAccountId?: (email: string) => string | null;
  getQuotaOverview?: (quota: QuotaData, nowMs: number) => QuotaOverview | null;
  formatResetTime?: (resetTime: number | null | undefined) => string;
  resolveUnsavedTier?: (
    live: { tier?: string | null; accountType?: 'consumer' | 'enterprise_vertex' | 'unknown' | null },
    overview: QuotaOverview | null | undefined
  ) => string;
  localLabel?: string;
}

export interface EnvironmentRegistrySnapshot {
  environments: EnvironmentNode[];
  environmentsRevision: number;
  remoteSyncRevision: number;
  focusedEnvironmentId: string;
  remoteSessions: Record<string, unknown>[];
}

function lifecycleSortPriority(state: EnvironmentLifecycleState): number {
  switch (state) {
    case 'online':
      return 3;
    case 'auth_expired':
      return 2;
    case 'offline_recent':
      return 1;
    case 'historical_only':
      return 0;
  }
}

function buildProjectedQuotaPayload(
  quota: QuotaData | null | undefined,
  overview: QuotaOverview | null | undefined,
  resolvedTier: string,
  formatResetTime?: (resetTime: number | null | undefined) => string,
): Record<string, unknown> | null {
  if (!quota && !overview) return null;
  const contract = projectQuotaContract(overview ?? {
    familyWindows: null,
    argonStatus: null,
    carbonStatus: null,
    standaloneModels: [],
    projectedQuotaGroups: [],
    refreshState: quota?.refresh_state ?? { complete: false },
    quotaWarnings: quota?.quota_warnings ?? [],
    quotaWarningCodes: [],
  });
  const resetTimeStr = formatResetTime
    ? formatResetTime(overview?.resetTime ?? null)
    : (overview?.resetTime !== null && overview?.resetTime !== undefined ? String(overview.resetTime) : '');
  return {
    ...(quota ?? {}),
    subscription_tier: resolvedTier || normalizeSubscriptionTier(overview?.subscriptionTier),
    last_updated: quota?.last_updated ?? overview?.lastUpdated ?? null,
    five_hour_remaining: overview?.fiveHourRemaining ?? null,
    weekly_remaining: overview?.weeklyRemaining ?? null,
    fiveHourRemaining: overview?.fiveHourRemaining ?? null,
    weeklyRemaining: overview?.weeklyRemaining ?? null,
    resetTime: resetTimeStr,
    reset_time: overview?.resetTime ?? null,
    resetCountdown: overview?.resetCountdown ?? '',
    reset_countdown: overview?.resetCountdown ?? '',
    staleGroups: overview?.staleGroups ?? [],
    stale_groups: overview?.staleGroups ?? [],
    models: overview?.models ?? quota?.models ?? [],
    ...contract,
  };
}

const VOLATILE_QUOTA_SIGNATURE_KEYS = new Set([
  'resetCountdown',
  'reset_countdown',
  'argonWeeklyResetCountdown',
  'carbonWeeklyResetCountdown',
]);

function stripVolatileQuotaSignatureFields(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(item => stripVolatileQuotaSignatureFields(item));
  }
  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src).sort()) {
    if (VOLATILE_QUOTA_SIGNATURE_KEYS.has(key)) continue;
    out[key] = stripVolatileQuotaSignatureFields(src[key]);
  }
  return out;
}

function buildStableQuotaSignature(quota: Record<string, unknown> | null): unknown {
  if (!quota) return null;
  return stripVolatileQuotaSignatureFields({
    subscription_tier: quota.subscription_tier ?? null,
    last_updated: quota.last_updated ?? quota.quotaLastUpdated ?? null,
    fiveHourRemaining: quota.fiveHourRemaining ?? null,
    weeklyRemaining: quota.weeklyRemaining ?? null,
    reset_time: quota.reset_time ?? null,
    resetTime: quota.resetTime ?? null,
    staleGroups: quota.staleGroups ?? null,
    is_forbidden: quota.is_forbidden ?? null,
    forbidden_reason: quota.forbidden_reason ?? null,
    models: quota.models ?? null,
    familyWindows: quota.familyWindows ?? null,
    familyModelQuota: quota.familyModelQuota ?? null,
    argonStatus: quota.argonStatus ?? null,
    carbonStatus: quota.carbonStatus ?? null,
    standaloneModels: quota.standaloneModels ?? null,
    quotaGroups: quota.quotaGroups ?? quota.projectedQuotaGroups ?? null,
    refreshState: quota.refreshState ?? null,
    quotaWarnings: quota.quotaWarnings ?? null,
    quotaWarningCodes: quota.quotaWarningCodes ?? null,
  });
}

/**
 * 后端统一主机环境注册表（SSOT）：
 * 聚合本机、在线/近期离线 SSH 与历史归档 SSH 节点，保证 status / status.json / dashboard_summary / usage_summary 同源一致。
 */
export class EnvironmentRegistry {
  readonly instanceId = randomUUID();
  private revision = 0;
  private lastSignature = '';

  getRevision(): number {
    return this.revision;
  }

  matchesStatusRevision(revision: unknown, instanceId: unknown): boolean {
    // Clients using the original numeric-only negotiation may still request deltas.
    return revision === this.revision && (instanceId === undefined || instanceId === this.instanceId);
  }

  buildSnapshot(input: EnvironmentRegistryBuildInput): EnvironmentRegistrySnapshot {
    const nowMs = input.nowMs ?? Date.now();
    const staleAfterSeconds = Math.max(60, input.staleAfterSeconds ?? 900);

    type GroupedRemote = {
      envId: string;
      machineId?: string;
      hostLabel: string;
      lifecycleState: EnvironmentLifecycleState;
      windowCount: number;
      probing: boolean;
      session: RemoteSessionState;
      lastFocusedAt: number;
      observedAtMs: number;
    };

    const groupedByEnvId = new Map<string, GroupedRemote>();
    for (const s of input.remoteSessions) {
      const hostLabel = cleanHostLabel(s.hostLabel) || s.hostLabel || 'ssh-host';
      const envId =
        s.environmentId ||
        resolveSessionRemoteEnvironmentId({
          hostLabel,
          machineId: s.machineId,
          remoteKey: s.remoteKey,
        });
      const lifecycleState: EnvironmentLifecycleState =
        s.state === 'disconnected'
          ? 'offline_recent'
          : s.state === 'auth_expired'
            ? 'auth_expired'
            : 'online';
      const observedAtMs = s.observedAt ?? (s.quota?.last_updated ? s.quota.last_updated * 1000 : 0);
      const lastFocusedAt = s.lastFocusedAt ?? 0;
      const existing = groupedByEnvId.get(envId);
      if (!existing) {
        const winCount =
          lifecycleState === 'offline_recent'
            ? 0
            : (input.windowCountsByEnvId?.get(envId) ?? Math.max(s.windowCount ?? 0, 1));
        groupedByEnvId.set(envId, {
          envId,
          machineId: s.machineId,
          hostLabel,
          lifecycleState,
          windowCount: winCount,
          probing: lifecycleState === 'online' ? Boolean(s.probing) : false,
          session: s,
          lastFocusedAt,
          observedAtMs,
        });
        continue;
      }

      const nextPriority = lifecycleSortPriority(lifecycleState);
      const prevPriority = lifecycleSortPriority(existing.lifecycleState);
      const shouldReplace =
        nextPriority > prevPriority ||
        (nextPriority === prevPriority && lastFocusedAt > existing.lastFocusedAt) ||
        (nextPriority === prevPriority && lastFocusedAt === existing.lastFocusedAt && observedAtMs > existing.observedAtMs);
      if (shouldReplace) {
        existing.session = s;
        existing.lifecycleState = lifecycleState;
        existing.hostLabel = hostLabel;
        if (s.machineId) existing.machineId = s.machineId;
        existing.probing = lifecycleState === 'online' ? Boolean(s.probing) : false;
        existing.observedAtMs = observedAtMs;
      }
      existing.lastFocusedAt = Math.max(existing.lastFocusedAt, lastFocusedAt);
      if (existing.lifecycleState === 'offline_recent') {
        existing.windowCount = 0;
      } else {
        existing.windowCount =
          input.windowCountsByEnvId?.get(envId) ??
          Math.max(existing.windowCount, s.windowCount ?? 1);
      }
    }

    const remoteCandidates: RemoteQuotaCandidate[] = [];
    for (const grp of groupedByEnvId.values()) {
      if (grp.session.email) {
        const pendingVerify = grp.session.needsIdentityVerify === true;
        remoteCandidates.push({
          environmentId: grp.envId,
          email: grp.session.email,
          lifecycleState: pendingVerify ? 'offline_recent' : grp.lifecycleState,
          quota: grp.session.quota,
          observedAtMs: grp.session.observedAt,
          ...(pendingVerify ? { needsIdentityVerify: true } : {}),
        });
      }
    }

    const sshNodes: EnvironmentNode[] = [];
    const remoteSessionsPayload: Array<{ sortPriority: number; lastFocusedAt: number; payload: Record<string, unknown> }> = [];

    for (const grp of groupedByEnvId.values()) {
      const s = grp.session;
      const pendingVerify = s.needsIdentityVerify === true;
      const displayEmail = pendingVerify ? '' : s.email;
      const displayName = pendingVerify ? '' : (s.name ?? '');
      const displayQuota = pendingVerify ? null : s.quota;
      const matchedId = displayEmail && input.matchAccountId
        ? input.matchAccountId(displayEmail)
        : (pendingVerify ? null : s.matchedLocalAccountId);
      // H-67: Always recompute SSH overview at current `nowMs` when getQuotaOverview is provided,
      // matching local environment freshness & expiration semantics instead of reusing a stale cached overview.
      const overview = displayQuota
        ? (input.getQuotaOverview?.(displayQuota, nowMs) ?? (s.quotaOverview as QuotaOverview | null) ?? null)
        : null;
      const contract = projectQuotaContract(overview ?? {
        familyWindows: null,
        argonStatus: null,
        carbonStatus: null,
        standaloneModels: [],
        projectedQuotaGroups: [],
        refreshState: displayQuota?.refresh_state ?? { complete: false },
        quotaWarnings: [],
        quotaWarningCodes: [],
      });
      const resolvedTier = !pendingVerify && (s.tier || overview?.subscriptionTier)
        ? normalizeSubscriptionTier(
            input.resolveUnsavedTier
              ? input.resolveUnsavedTier({ tier: s.tier, accountType: s.accountType }, overview)
              : (overview?.subscriptionTier ?? s.tier)
          )
        : '';
      const lastQuotaObservedAt = pendingVerify
        ? null
        : (displayQuota?.last_updated ?? (s.observedAt ? Math.floor(s.observedAt / 1000) : null));
      const lastUsageSyncedAt = input.receiptSyncTimes?.get(grp.envId) ?? null;
      const quotaFreshness = computeQuotaFreshness({
        lifecycleState: grp.lifecycleState,
        hasQuota: Boolean(displayQuota),
        lastError: s.lastError,
        lastQuotaObservedAtSec: lastQuotaObservedAt,
        isStale: pendingVerify ? true : overview?.isStale,
        staleAfterSeconds,
        nowMs,
      });
      const projectedQuota = buildProjectedQuotaPayload(
        displayQuota,
        overview,
        resolvedTier,
        input.formatResetTime
      );
      const resetTimeStr = input.formatResetTime
        ? input.formatResetTime(overview?.resetTime ?? null)
        : (overview?.resetTime !== null && overview?.resetTime !== undefined ? String(overview.resetTime) : '');

      sshNodes.push({
        environmentId: grp.envId,
        ...(grp.machineId ? { machineId: grp.machineId } : {}),
        kind: 'ssh',
        hostLabel: grp.hostLabel,
        lifecycleState: grp.lifecycleState,
        windowCount: grp.windowCount,
        focused: false,
        probing: grp.probing,
        accountEmail: displayEmail || '',
        accountName: displayName,
        tier: resolvedTier || (pendingVerify ? '' : (s.tier || '')),
        quota: projectedQuota,
        quotaFreshness,
        lastFocusedAt: grp.lastFocusedAt,
        lastQuotaObservedAt,
        lastUsageSyncedAt,
        lastError: s.lastError || '',
      });

      remoteSessionsPayload.push({
        sortPriority: lifecycleSortPriority(grp.lifecycleState),
        lastFocusedAt: grp.lastFocusedAt,
        payload: {
          remoteKey: s.remoteKey,
          environmentId: grp.envId,
          ...(grp.machineId ? { machineId: grp.machineId } : {}),
          hostLabel: grp.hostLabel,
          targetId: s.targetId,
          state: s.state,
          lifecycleState: grp.lifecycleState,
          windowCount: grp.windowCount,
          probing: grp.probing,
          needsIdentityVerify: pendingVerify,
          quotaFreshness,
          email: displayEmail,
          name: displayName,
          tier: resolvedTier || (pendingVerify ? '' : s.tier),
          subscription_tier: resolvedTier,
          activeTier: resolvedTier,
          accountType: s.accountType,
          matchedLocalAccountId: matchedId ?? null,
          observedAt: s.observedAt,
          quotaLastUpdated: lastQuotaObservedAt,
          disconnectedAt: s.disconnectedAt,
          lastError: s.lastError,
          lastFocusedAt: grp.lastFocusedAt,
          fiveHourRemaining: overview?.fiveHourRemaining ?? null,
          weeklyRemaining: overview?.weeklyRemaining ?? null,
          resetTime: resetTimeStr,
          resetCountdown: overview?.resetCountdown ?? '',
          staleGroups: overview?.staleGroups ?? [],
          stale_groups: overview?.staleGroups ?? [],
          models: overview?.models ?? [],
          ...contract,
        },
      });
    }

    if (Array.isArray(input.historicalEnvironments)) {
      for (const hist of input.historicalEnvironments) {
        if (!hist || !hist.environmentId || hist.environmentId === 'local') continue;
        if (groupedByEnvId.has(hist.environmentId)) continue;
        const hostLabel = cleanHostLabel(hist.hostLabel) || hist.hostLabel || hist.environmentId;
        const lastUsageSyncedAt = hist.lastSyncedAtSec ?? input.receiptSyncTimes?.get(hist.environmentId) ?? null;
        sshNodes.push({
          environmentId: hist.environmentId,
          kind: 'ssh',
          hostLabel,
          lifecycleState: 'historical_only',
          windowCount: 0,
          focused: false,
          probing: false,
          accountEmail: '',
          accountName: '',
          tier: '',
          quota: null,
          quotaFreshness: 'offline_snapshot',
          lastFocusedAt: 0,
          lastQuotaObservedAt: null,
          lastUsageSyncedAt: lastUsageSyncedAt && lastUsageSyncedAt > 0 ? lastUsageSyncedAt : null,
          lastError: '',
        });
      }
    }

    const localEmail = input.localAccount?.email?.trim() || '';
    const fusedLocal = fuseAccountQuotaAcrossEnvironments({
      email: localEmail,
      savedQuota: input.localAccount?.quota ?? null,
      liveLocalQuota: null,
      remoteSessions: remoteCandidates,
      nowMs,
    });
    const localEffectiveQuota = fusedLocal.quota;
    const localOverview = localEffectiveQuota
      ? (input.getQuotaOverview?.(localEffectiveQuota, nowMs) ?? null)
      : null;
    const localTierRaw = localEffectiveQuota?.subscription_tier || input.localAccount?.tier || localOverview?.subscriptionTier || '';
    const localResolvedTier = localTierRaw
      ? normalizeSubscriptionTier(
          input.resolveUnsavedTier
            ? input.resolveUnsavedTier({ tier: localTierRaw, accountType: 'consumer' }, localOverview)
            : localTierRaw
        )
      : (localEmail ? normalizeSubscriptionTier('') : 'FREE');
    const localLastQuotaObservedAt =
      fusedLocal.freshestObservedAtSec ??
      localEffectiveQuota?.last_updated ??
      input.localAccount?.observedAtSec ??
      null;
    const localLastError = input.localAccount?.lastError ?? '';
    const localQuotaFreshness = computeQuotaFreshness({
      lifecycleState: 'online',
      hasQuota: Boolean(localEffectiveQuota),
      lastError: localLastError,
      lastQuotaObservedAtSec: localLastQuotaObservedAt,
      isStale: localOverview?.isStale,
      staleAfterSeconds,
      nowMs,
    });
    const localProjectedQuota = buildProjectedQuotaPayload(
      localEffectiveQuota,
      localOverview,
      localResolvedTier,
      input.formatResetTime
    );
    const localDisplayLabel =
      input.localLabel ?? (getActiveLocale() === 'en' ? 'Local' : '本机');
    const localLastUsageSyncedAt =
      input.localAccount?.lastSyncedAtSec ??
      input.receiptSyncTimes?.get('local') ??
      null;

    const localNode: EnvironmentNode = {
      environmentId: 'local',
      kind: 'local',
      hostLabel: localDisplayLabel,
      lifecycleState: 'online',
      windowCount: Math.max(0, input.localWindowCount),
      focused: false,
      probing: false,
      accountEmail: localEmail,
      accountName: input.localAccount?.name?.trim() || '',
      tier: localResolvedTier,
      quota: localProjectedQuota,
      quotaFreshness: localQuotaFreshness,
      lastFocusedAt: input.localFocusedAt ?? 0,
      lastQuotaObservedAt: localLastQuotaObservedAt,
      lastUsageSyncedAt: localLastUsageSyncedAt && localLastUsageSyncedAt > 0 ? localLastUsageSyncedAt : null,
      lastError: localLastError,
    };

    sshNodes.sort((a, b) => {
      const pDiff = lifecycleSortPriority(b.lifecycleState) - lifecycleSortPriority(a.lifecycleState);
      if (pDiff !== 0) return pDiff;
      if (b.lastFocusedAt !== a.lastFocusedAt) return b.lastFocusedAt - a.lastFocusedAt;
      return a.hostLabel.localeCompare(b.hostLabel);
    });

    const environments = [localNode, ...sshNodes];
    const requestedFocus = input.focusedEnvironmentId || 'local';
    const focusCandidate = environments.find(
      n => n.environmentId === requestedFocus && (n.lifecycleState === 'online' || n.lifecycleState === 'auth_expired')
    );
    const resolvedFocusedEnvironmentId = focusCandidate ? focusCandidate.environmentId : 'local';
    for (const node of environments) {
      node.focused = node.environmentId === resolvedFocusedEnvironmentId;
    }

    remoteSessionsPayload.sort((a, b) => {
      if (b.sortPriority !== a.sortPriority) return b.sortPriority - a.sortPriority;
      return b.lastFocusedAt - a.lastFocusedAt;
    });

    const signature = JSON.stringify([
      resolvedFocusedEnvironmentId,
      environments.map(n => ({
        environmentId: n.environmentId,
        machineId: n.machineId ?? null,
        kind: n.kind,
        hostLabel: n.hostLabel,
        lifecycleState: n.lifecycleState,
        windowCount: n.windowCount,
        focused: n.focused,
        probing: n.probing,
        accountEmail: n.accountEmail,
        accountName: n.accountName,
        tier: n.tier,
        quotaFreshness: n.quotaFreshness,
        lastFocusedAt: n.lastFocusedAt,
        lastQuotaObservedAt: n.lastQuotaObservedAt,
        lastUsageSyncedAt: n.lastUsageSyncedAt,
        lastError: n.lastError,
        quota: buildStableQuotaSignature(n.quota),
      })),
      remoteSessionsPayload.map(({ payload }) => ({
        remoteKey: payload.remoteKey ?? null,
        environmentId: payload.environmentId ?? null,
        targetId: payload.targetId ?? null,
        state: payload.state ?? null,
        matchedLocalAccountId: payload.matchedLocalAccountId ?? null,
        observedAt: payload.observedAt ?? null,
        disconnectedAt: payload.disconnectedAt ?? null,
        quota: buildStableQuotaSignature(payload),
      })),
    ]);
    if (signature !== this.lastSignature) {
      this.lastSignature = signature;
      this.revision += 1;
    }

    return {
      environments,
      environmentsRevision: this.revision,
      remoteSyncRevision: input.remoteSyncRevision,
      focusedEnvironmentId: resolvedFocusedEnvironmentId,
      remoteSessions: remoteSessionsPayload.map(item => item.payload),
    };
  }
}
