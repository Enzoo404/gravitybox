/**
 * 备用账号冷却态评估、IPC 脱敏投影、过期窗口检测与实时配额快照合并。
 */

import type {
  Family,
  QuotaSource,
  StandaloneModelStatus,
} from './quota-types.js';
import {
  classifyFamily,
  classifyWindow,
  isOrchestratorMetaModel,
  normalizeFraction,
  normalizeResetTime,
  normalizeStoredGroups,
} from './quota-normalize.js';
import {
  applyFamilyWindows,
  familyWindowsFromGroups,
  mergeGroupsWithPrevious,
  mergeModelsWithPrevious,
} from './quota-merge.js';
import { matchModelToSharedPool } from './quota-standalone.js';
import type {
  Account,
  AccountSummary,
  MergedLiveQuotaSnapshotResult,
  MergeLiveQuotaSnapshotParams,
  ModelQuota,
  ProjectedAccountForIpc,
  QuotaData,
  QuotaOverview,
  StandbyCandidateEvaluation,
  StandbyRefreshStatus,
  TokenData,
} from './types.js';
import {
  MISSING_OAUTH_CLIENT_PATTERN,
  accountCredentialReadiness,
  cleanAndLocalizeRefreshError,
  computeAccountRevision,
  groupToQuotaGroup,
  modelQuotaFromNormalized,
  normalizedModelFromStored,
} from './quota-errors.js';
import {
  buildAccountQuotaOverview,
  localizeStoredQuotaForIpc,
} from './quota-overview.js';
import {
  computeAccountRemaining,
  findMatchingModels,
  normalizedGroupsFromQuota,
} from './quota-remaining.js';
import {
  findStandaloneModelByTarget,
  listDynamicGeminiStandaloneModels,
  parseMonitoredModelTarget,
} from './quota-monitored.js';

function collectQuotaWindowTiming(
  quota: QuotaData | null | undefined,
  overview: QuotaOverview | undefined,
  nowMs: number,
): { cooldownElapsedFamilies: Family[]; nextResetAt: string | null } {
  const elapsedSet = new Set<Family>();
  let earliestFutureMs: number | null = null;
  let nextResetAt: string | null = null;

  const consider = (family: Family, resetTime: unknown) => {
    const iso = normalizeResetTime(resetTime);
    if (!iso) return;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return;
    if (ms <= nowMs) {
      elapsedSet.add(family);
    } else if (earliestFutureMs === null || ms < earliestFutureMs) {
      earliestFutureMs = ms;
      nextResetAt = iso;
    }
  };

  if (overview?.familyWindows) {
    for (const family of ['gemini', 'claude', 'argon', 'carbon'] as const) {
      const pair = overview.familyWindows[family];
      if (!pair) continue;
      if (pair.fiveHour?.known && pair.fiveHour.resetTime) {
        consider(family, pair.fiveHour.resetTime);
      }
      if (pair.daily?.known && pair.daily.resetTime) {
        consider(family, pair.daily.resetTime);
      }
      if (pair.weekly?.known && pair.weekly.resetTime) {
        consider(family, pair.weekly.resetTime);
      }
    }
  }

  if (quota && Array.isArray(quota.quota_groups)) {
    for (const group of quota.quota_groups) {
      if (!group || !Array.isArray(group.buckets)) continue;
      const family = group.family ?? classifyFamily({
        groupName: group.display_name,
        description: group.description,
        bucketId: group.buckets[0]?.bucket_id,
      });
      for (const bucket of group.buckets) {
        if (!bucket || bucket.disabled === true || bucket.remaining_fraction_known === false) continue;
        const win = classifyWindow(bucket.window, bucket.bucket_id, bucket.display_name);
        if (win !== '5h' && win !== 'daily' && win !== 'weekly') continue;
        consider(family, bucket.reset_time);
      }
    }
  }

  if (!overview?.familyWindows && quota && Array.isArray(quota.models)) {
    for (const model of quota.models) {
      if (!model || model.disabled === true) continue;
      const family = model.family ?? classifyFamily({
        modelId: model.model_id ?? model.name,
        displayName: model.display_name,
      });
      if (model.family_5h?.known && model.family_5h.resetTime) {
        consider(family, model.family_5h.resetTime);
      }
      if (model.family_weekly?.known && model.family_weekly.resetTime) {
        consider(family, model.family_weekly.resetTime);
      }
    }
  }

  return {
    cooldownElapsedFamilies: Array.from(elapsedSet),
    nextResetAt,
  };
}

export function computeStandbyRefreshStatus(
  account: Account | AccountSummary | { quota?: QuotaData | null; quota_last_updated?: number | null; token?: Partial<TokenData> | null } | null | undefined,
  options: {
    isActive?: boolean;
    isRemoteActive?: boolean;
    hasLocalOAuthClient: boolean;
    nowMs?: number;
    overview?: QuotaOverview;
  },
): StandbyRefreshStatus {
  const nowMs = options.nowMs ?? Date.now();
  const hasLocalOAuthClient = Boolean(options.hasLocalOAuthClient);
  const rawLastUpdated = account?.quota?.last_updated ?? (account as AccountSummary | null | undefined)?.quota_last_updated ?? null;
  const lastSampledAt = typeof rawLastUpdated === 'number' && Number.isFinite(rawLastUpdated) && rawLastUpdated > 0
    ? rawLastUpdated
    : null;
  const { cooldownElapsedFamilies, nextResetAt } = collectQuotaWindowTiming(account?.quota, options.overview, nowMs);

  if (options.isActive === true || options.isRemoteActive === true) {
    return {
      mode: 'live_active',
      hasLocalOAuthClient,
      canBackgroundRefresh: true,
      lastSampledAt,
      nextResetAt,
      cooldownElapsedFamilies: [],
    };
  }

  const elapsed = cooldownElapsedFamilies.length > 0 || hasExpiredQuotaWindow(account?.quota, nowMs);
  return {
    mode: elapsed ? 'snapshot_cooldown_elapsed' : 'snapshot_cooling',
    hasLocalOAuthClient,
    canBackgroundRefresh: false,
    lastSampledAt,
    nextResetAt,
    cooldownElapsedFamilies,
  };
}

function resolveTargetFamiliesForCandidate(
  account: Account,
  overview: QuotaOverview,
  monitoredModel: string,
  nowSec = Math.floor(Date.now() / 1000),
): {
  families: Set<Family>;
  matchedModel: ModelQuota | null;
  matchedStandalone?: StandaloneModelStatus | null;
  matchedStandalones?: StandaloneModelStatus[];
} {
  const target = parseMonitoredModelTarget(monitoredModel);
  if (target.kind === 'argon') {
    if (overview.argonStatus.mode === 'unified' && overview.argonStatus.pooledInFamily) {
      return { families: new Set<Family>([overview.argonStatus.pooledInFamily]), matchedModel: null };
    }
    return { families: new Set<Family>(['argon']), matchedModel: null };
  }
  if (target.kind === 'carbon') {
    if (overview.carbonStatus.mode === 'unified' && overview.carbonStatus.pooledInFamily) {
      return { families: new Set<Family>([overview.carbonStatus.pooledInFamily]), matchedModel: null };
    }
    return { families: new Set<Family>(['carbon']), matchedModel: null };
  }
  if (target.kind === 'claude') {
    return { families: new Set<Family>(['claude']), matchedModel: null };
  }
  if (target.kind === 'gemini') {
    return { families: new Set<Family>(['gemini']), matchedModel: null };
  }
  if (target.kind === 'gemini_all') {
    const extraGeminiStandalones = listDynamicGeminiStandaloneModels(overview).filter(
      item => item.availability === 'available' && item.mode !== 'disabled',
    );
    return {
      families: new Set<Family>(['gemini', 'argon', 'carbon']),
      matchedModel: null,
      matchedStandalones: extraGeminiStandalones,
    };
  }
  if (target.kind === 'all') {
    const hasCore = overview.models.some(m => (m.family === 'gemini' || m.family === 'claude') && m.disabled !== true)
      || overview.familyWindows.gemini.fiveHour !== null
      || Boolean(overview.familyWindows.gemini.daily)
      || overview.familyWindows.gemini.weekly !== null
      || overview.familyWindows.claude.fiveHour !== null
      || Boolean(overview.familyWindows.claude.daily)
      || overview.familyWindows.claude.weekly !== null;
    return {
      families: new Set<Family>(hasCore ? ['gemini', 'claude'] : ['argon', 'carbon']),
      matchedModel: null,
    };
  }

  const trimmed = target.normalized;
  // H-63: Match dynamic standalone pools (e.g. Nova) before falling back to model/family matching so they participate in candidate recommendations.
  const matchedStandalone = findStandaloneModelByTarget(overview, trimmed);
  if (matchedStandalone) {
    return {
      families: new Set<Family>(),
      matchedModel: null,
      matchedStandalone,
      matchedStandalones: [matchedStandalone],
    };
  }

  const matchedModels = findMatchingModels(overview.models, trimmed);
  const model = matchedModels.find(m => m.disabled !== true && m.stale !== true) ?? matchedModels[0] ?? null;
  if (model) {
    const modelFamily = model.family ?? classifyFamily({ modelId: model.name, displayName: model.display_name });
    if ((model.is_argon || modelFamily === 'argon') && overview.argonStatus.mode === 'unified' && overview.argonStatus.pooledInFamily) {
      return { families: new Set<Family>([overview.argonStatus.pooledInFamily]), matchedModel: model, matchedStandalone: null };
    }
    if ((model.is_carbon || modelFamily === 'carbon') && overview.carbonStatus.mode === 'unified' && overview.carbonStatus.pooledInFamily) {
      return { families: new Set<Family>([overview.carbonStatus.pooledInFamily]), matchedModel: model, matchedStandalone: null };
    }
    if (modelFamily === 'other') {
      const sourceDefault: QuotaSource = account.quota?.source === 'live' ? 'live' : 'cloud';
      const groups = normalizedGroupsFromQuota(account.quota, nowSec);
      const normalizedAll = overview.models.map(item => normalizedModelFromStored(item, sourceDefault));
      const pooledFamily = matchModelToSharedPool(
        normalizedModelFromStored(model, sourceDefault),
        overview.familyWindows,
        groups,
        account.quota?.subscription_tier,
        normalizedAll,
      )?.family ?? null;
      if (pooledFamily) {
        return { families: new Set<Family>([pooledFamily]), matchedModel: model, matchedStandalone: null };
      }
    }
    return { families: new Set<Family>([modelFamily]), matchedModel: model, matchedStandalone: null };
  }

  const classified = classifyFamily({ modelId: trimmed, displayName: trimmed });
  return {
    families: new Set<Family>(classified === 'other' ? [] : [classified]),
    matchedModel: null,
    matchedStandalone: null,
  };
}

export function evaluateStandbyCandidate(
  account: Account,
  monitoredModel = 'all',
  options?: {
    staleAfterSeconds?: number;
    nowMs?: number;
    minPercentage?: number;
    overview?: QuotaOverview;
  },
): StandbyCandidateEvaluation | null {
  if (!account || account.disabled || account.validation_blocked || account.quota?.is_forbidden) return null;
  const nowMs = options?.nowMs ?? Date.now();
  const nowSec = nowMs / 1000;
  if (accountCredentialReadiness(account, nowSec).state === 'needs_authorization') return null;
  const quota = account.quota;
  if (!quota || !Array.isArray(quota.models)) return null;

  const minPct = typeof options?.minPercentage === 'number' ? options.minPercentage : 0;
  const overview = options?.overview ?? buildAccountQuotaOverview(account, {
    nowMs,
    staleAfterSeconds: options?.staleAfterSeconds,
  });
  const {
    families: targetFamilies,
    matchedModel,
    matchedStandalone,
    matchedStandalones = [],
  } = resolveTargetFamiliesForCandidate(account, overview, monitoredModel, Math.floor(nowSec));
  if (matchedModel?.disabled === true) return null;
  if (matchedStandalone?.availability === 'disabled' || matchedStandalone?.mode === 'disabled') return null;
  if (targetFamilies.size === 0 && !matchedModel && !matchedStandalone && matchedStandalones.length === 0) return null;

  const expiredResetMs: number[] = [];
  const unexpiredFractions: number[] = [];

  const inspectWindow = (known: boolean | undefined, remaining: number | null | undefined, resetTime: unknown) => {
    if (!known) return;
    const iso = normalizeResetTime(resetTime);
    const ms = iso ? Date.parse(iso) : Number.NaN;
    if (Number.isFinite(ms) && ms <= nowMs) {
      expiredResetMs.push(ms);
    } else if (typeof remaining === 'number' && Number.isFinite(remaining)) {
      unexpiredFractions.push(remaining);
    }
  };

  const standalonesToInspect = matchedStandalones.length > 0
    ? matchedStandalones
    : matchedStandalone
      ? [matchedStandalone]
      : [];
  for (const standalone of standalonesToInspect) {
    if (Array.isArray(standalone.windows) && standalone.windows.length > 0) {
      for (const w of standalone.windows) {
        inspectWindow(w.status.known, w.status.remaining, w.status.resetTime);
      }
    } else {
      const frac = typeof standalone.remaining === 'number'
        ? normalizeFraction(standalone.remaining)
        : null;
      inspectWindow(standalone.quotaState === 'known' || standalone.quotaState === 'stale', frac, standalone.resetTime);
    }
  }

  for (const family of targetFamilies) {
    if (family === 'gemini' || family === 'claude' || family === 'argon' || family === 'carbon') {
      const fw = overview.familyWindows[family];
      if (fw.fiveHour) inspectWindow(fw.fiveHour.known, fw.fiveHour.remaining, fw.fiveHour.resetTime);
      if (fw.daily) inspectWindow(fw.daily.known, fw.daily.remaining, fw.daily.resetTime);
      if (fw.weekly) inspectWindow(fw.weekly.known, fw.weekly.remaining, fw.weekly.resetTime);
    }
  }

  if (Array.isArray(quota.quota_groups)) {
    for (const group of quota.quota_groups) {
      if (!group || !Array.isArray(group.buckets)) continue;
      const family = group.family ?? classifyFamily({
        groupName: group.display_name,
        description: group.description,
        bucketId: group.buckets[0]?.bucket_id,
      });
      if (!targetFamilies.has(family)) continue;
      for (const bucket of group.buckets) {
        if (!bucket || bucket.disabled === true || bucket.remaining_fraction_known === false) continue;
        const frac = normalizeFraction(bucket.remaining_fraction);
        if (frac === null) continue;
        inspectWindow(true, frac, bucket.reset_time);
      }
    }
  }

  if (matchedModel) {
    if (matchedModel.own_percentage_known && typeof matchedModel.own_percentage === 'number') {
      const frac = normalizeFraction(matchedModel.own_percentage / 100);
      if (frac !== null) {
        inspectWindow(true, frac, matchedModel.own_reset_time !== undefined ? matchedModel.own_reset_time : matchedModel.reset_time);
      }
    }
    if (matchedModel.family_5h) inspectWindow(matchedModel.family_5h.known, matchedModel.family_5h.remaining, matchedModel.family_5h.resetTime);
    if (matchedModel.family_weekly) inspectWindow(matchedModel.family_weekly.known, matchedModel.family_weekly.remaining, matchedModel.family_weekly.resetTime);
  }

  for (const model of overview.models) {
    if (model.disabled === true || model.is_internal === true || model.deprecated === true || model.non_chat_specialized === true) continue;
    if (isOrchestratorMetaModel(model.model_id ?? model.name, model.display_name)) continue;
    const mf = model.family ?? classifyFamily({ modelId: model.model_id ?? model.name, displayName: model.display_name });
    if (!targetFamilies.has(mf)) continue;
    if (model.own_percentage_known && typeof model.own_percentage === 'number') {
      const frac = normalizeFraction(model.own_percentage / 100);
      if (frac === null) continue;
      const fw = (mf === 'gemini' || mf === 'claude' || mf === 'argon' || mf === 'carbon')
        ? overview.familyWindows[mf]
        : null;
      const hasFreshFamilyWin = Boolean(
        (fw?.fiveHour?.known && !fw.fiveHour.stale)
        || (fw?.daily?.known && !fw.daily.stale)
        || (fw?.weekly?.known && !fw.weekly.stale)
      );
      const resetIso = normalizeResetTime(model.own_reset_time !== undefined ? model.own_reset_time : model.reset_time);
      const resetMs = resetIso ? Date.parse(resetIso) : Number.NaN;
      if (Number.isFinite(resetMs) && resetMs <= nowMs) {
        if (!hasFreshFamilyWin) {
          expiredResetMs.push(resetMs);
        }
      } else {
        unexpiredFractions.push(frac);
      }
    }
  }

  const freshRem = computeAccountRemaining(account, monitoredModel, {
    staleAfterSeconds: options?.staleAfterSeconds,
    nowMs,
  });
  if (freshRem !== null && expiredResetMs.length === 0) {
    return freshRem > 0 && freshRem >= minPct
      ? { tier: 'fresh', remaining: freshRem, earliestResetMs: null }
      : null;
  }

  if (expiredResetMs.length === 0) {
    const snapshotRem = computeAccountRemaining(account, monitoredModel, {
      staleAfterSeconds: Number.MAX_SAFE_INTEGER,
      nowMs,
    });
    if (snapshotRem !== null && snapshotRem > 0 && snapshotRem >= minPct) {
      return { tier: 'snapshot', remaining: snapshotRem, earliestResetMs: null };
    }
    return null;
  }

  // If any unexpired known window on the target family is depleted or below minPct, do not treat as ready.
  if (unexpiredFractions.some(frac => frac <= 0 || Math.round(frac * 100) < minPct)) {
    return null;
  }

  return {
    tier: 'cooldown_elapsed',
    remaining: null,
    earliestResetMs: Math.min(...expiredResetMs),
  };
}

export function projectAccountForIpc(
  account: Account | AccountSummary | null | undefined,
  options?: {
    isActive?: boolean;
    isRemoteActive?: boolean;
    hasLocalOAuthClient?: boolean;
    nowMs?: number;
    overview?: QuotaOverview;
  },
): ProjectedAccountForIpc | null {
  if (!account) return null;
  const summary = account as AccountSummary;
  const rawQuota = summary.quota ?? null;
  const quota = localizeStoredQuotaForIpc(rawQuota);
  const hasTokenObject = Boolean((account as Account).token && typeof (account as Account).token === 'object');
  const nowSec = (options?.nowMs ?? Date.now()) / 1000;
  const resolvedReadiness =
    summary.credentialReadiness ??
    (hasTokenObject
      ? accountCredentialReadiness(account as Account, nowSec)
      : accountCredentialReadiness({
          ...(summary as unknown as Account),
          token: {
            access_token: 'summary_projected',
            refresh_token: 'summary_projected',
            expires_in: 3600,
            expiry_timestamp: nowSec + 3600,
            token_type: 'Bearer',
            is_gcp_tos: false,
          },
        }, nowSec));
  const standbyRefreshStatus = computeStandbyRefreshStatus(account, {
    isActive: options?.isActive,
    isRemoteActive: options?.isRemoteActive,
    hasLocalOAuthClient: options?.hasLocalOAuthClient ?? false,
    nowMs: options?.nowMs,
    overview: options?.overview,
  });
  const rawError = typeof summary.quota_refresh_error === 'string' ? summary.quota_refresh_error.trim() : '';
  const isMissingOAuthError =
    summary.quota_refresh_error_code === 'missing_oauth_client'
    || (rawError.length > 0 && MISSING_OAUTH_CLIENT_PATTERN.test(rawError));
  const isStandbySnapshotMode =
    standbyRefreshStatus.mode === 'snapshot_cooling'
    || standbyRefreshStatus.mode === 'snapshot_cooldown_elapsed';
  const projectedError = isStandbySnapshotMode && isMissingOAuthError
    ? null
    : cleanAndLocalizeRefreshError(summary.quota_refresh_error);
  return {
    id: summary.id,
    email: summary.email,
    name: summary.name ?? null,
    custom_label: summary.custom_label ?? null,
    disabled: Boolean(summary.disabled),
    disabled_reason: summary.disabled_reason ?? null,
    disabled_at: summary.disabled_at ?? null,
    protected_models: Array.isArray(summary.protected_models) ? summary.protected_models : [],
    validation_blocked: Boolean((summary as Account).validation_blocked),
    created_at: summary.created_at ?? null,
    last_used: summary.last_used ?? null,
    quota,
    credentialReadiness: resolvedReadiness,
    standbyRefreshStatus,
    quota_refresh_error: projectedError,
    quota_last_updated: summary.quota_last_updated ?? rawQuota?.last_updated ?? 0,
    subscription_tier: rawQuota?.subscription_tier ?? null,
    revision: summary.revision ?? computeAccountRevision(summary),
  };
}

function isExpiredResetIso(resetTime: unknown, nowMs: number): boolean {
  const iso = normalizeResetTime(resetTime);
  if (!iso) return false;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms <= nowMs;
}

/**
 * 检测配额快照中是否包含已超过 reset_time 的已知窗口桶。
 */
export function hasExpiredQuotaWindow(quota: QuotaData | null | undefined, nowMs: number = Date.now()): boolean {
  if (!quota || !Array.isArray(quota.quota_groups)) return false;
  for (const group of quota.quota_groups) {
    if (!group || !Array.isArray(group.buckets)) continue;
    for (const bucket of group.buckets) {
      if (!bucket || bucket.disabled === true || bucket.remaining_fraction_known === false) continue;
      if (isExpiredResetIso(bucket.reset_time, nowMs)) return true;
    }
  }
  return false;
}

/**
 * 统一合并最新实时配额快照（本地 LS 或远端 SSH）与历史快照：
 * 保留缺失分组/窗口作为 stale，重算模型家族窗口、有效 last_updated 与完整 refresh_state。
 */
export function mergeLiveQuotaSnapshot(params: MergeLiveQuotaSnapshotParams): MergedLiveQuotaSnapshotResult {
  const {
    fresh,
    previous,
    subscriptionTier,
    baseRefreshState,
    staleSeconds,
    nowMs = Date.now(),
    source,
    requireNonEmptyGroupsForComplete = false,
  } = params;

  const freshGroups = normalizeStoredGroups(fresh.quota_groups, fresh.last_updated, 'live');
  const prevGroups = normalizeStoredGroups(previous?.quota_groups, previous?.last_updated ?? fresh.last_updated);
  const { groups, staleGroups } = mergeGroupsWithPrevious(freshGroups, prevGroups, nowMs);
  const { models, carriedCount } = mergeModelsWithPrevious(
    (fresh.models ?? []).map(model => normalizedModelFromStored(model, 'live')),
    (previous?.models ?? []).map(model => normalizedModelFromStored(model)),
  );
  const missingWindows = groups.flatMap(group =>
    group.buckets.filter(bucket => bucket.stale).map(bucket => ({ family: group.family, window: bucket.window })),
  );
  const complete = requireNonEmptyGroupsForComplete
    ? Boolean(
        baseRefreshState.complete !== false &&
        staleGroups.length === 0 &&
        groups.length > 0 &&
        missingWindows.length === 0,
      )
    : Boolean(baseRefreshState.complete && staleGroups.length === 0);
  const obsValues = [
    ...groups.map(g => g.observed_at),
    ...staleGroups.map(sg => sg.observed_at),
  ].filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
  const effectiveLastUpdated =
    staleGroups.length > 0 && obsValues.length > 0
      ? Math.floor(Math.min(...obsValues))
      : freshGroups.length === 0 && typeof previous?.last_updated === 'number' && previous.last_updated > 0
        ? previous.last_updated
        : fresh.last_updated;

  const merged: QuotaData = {
    ...fresh,
    last_updated: effectiveLastUpdated,
    ...(subscriptionTier !== undefined ? { subscription_tier: subscriptionTier } : {}),
    ...(source !== undefined ? { source } : {}),
    models: applyFamilyWindows(models, familyWindowsFromGroups(groups, nowMs, staleSeconds)).map(modelQuotaFromNormalized),
    quota_groups: groups.map(groupToQuotaGroup),
    ...(staleGroups.length ? { stale_groups: staleGroups } : {}),
    refresh_state: {
      ...baseRefreshState,
      complete,
      missingWindows,
      carriedGroups: staleGroups.length,
      carriedModels: carriedCount,
    },
  };

  return {
    quota: merged,
    complete,
    carriedGroups: staleGroups.length,
    carriedModels: carriedCount,
  };
}
