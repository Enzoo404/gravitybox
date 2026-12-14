/**
 * 账号配额总览投影（buildProjectedQuotaGroups / buildAccountQuotaOverview / localizeStoredQuotaForIpc）。
 */

import { bt, getActiveLocale, translate } from '../i18n.js';
import type {
  ArgonStatus,
  Availability,
  Family,
  FamilyWindows,
  NormalizedGroup,
  NormalizedModel,
  QuotaSource,
  QuotaState,
  StandaloneModelStatus,
  WindowKind,
  WindowStatus,
} from './quota-types.js';
import {
  isExcludedFromStandaloneModelPool,
  isOrchestratorMetaModel,
  normalizeFraction,
  normalizeStoredGroups,
} from './quota-normalize.js';
import {
  applyFamilyWindows,
  extractGroupWindows,
  familyModelQuotaFromModels,
  familyWindowsFromGroups,
  legacyFromFamilyWindows,
  mergeWindowStatuses,
} from './quota-merge.js';
import {
  buildArgonStatus,
  buildCarbonStatus,
  buildStandaloneModels,
} from './quota-standalone.js';
import type {
  Account,
  AccountSummary,
  ModelQuota,
  ProjectedGroupWindow,
  ProjectedQuotaGroup,
  QuotaData,
  QuotaGroup,
  QuotaOverview,
  QuotaOverviewWindowStatus,
  QuotaRefreshState,
} from './types.js';
import {
  familyLabel,
  formatResetCountdown,
  groupToQuotaGroup,
  localizeStoredQuotaError,
  modelQuotaFromNormalized,
  normalizedModelFromStored,
  pickNextReset,
  refreshResetDescription,
  resolveStoredQuotaWarning,
} from './quota-errors.js';

function quotaPeriodLabel(period: string): string {
  const locale = getActiveLocale();
  const isEn = locale === 'en';
  if (period === '5h') return translate(locale, 'common.period.5h', undefined, { namespace: 'app', fallback: isEn ? '5 Hours' : '5 小时' });
  if (period === 'weekly') return translate(locale, 'common.period.weekly', undefined, { namespace: 'app', fallback: isEn ? 'Weekly' : '每周' });
  if (period === 'daily') return translate(locale, 'common.period.daily', undefined, { namespace: 'app', fallback: isEn ? 'Daily' : '每日' });
  return translate(locale, 'quota.model_quota', undefined, { namespace: 'app', fallback: isEn ? 'Model Quota' : '模型配额' });
}

function toProjectedWindow(
  id: string,
  period: string,
  status: WindowStatus | null | undefined,
  nowMs: number,
): ProjectedGroupWindow | null {
  if (!status) return null;
  return {
    id,
    period,
    label: quotaPeriodLabel(period),
    known: status.known === true,
    remaining: status.known ? status.remaining : null,
    stale: status.stale === true,
    resetCountdown: status.resetTime ? formatResetCountdown(status.resetTime, nowMs) : '',
    resetTime: status.resetTime ?? null,
    observedAt: status.observedAt ?? null,
    source: status.source ?? null,
  };
}

export function resolveStandaloneBrands(key: string, displayName: string, description?: string): string[] {
  const text = `${key} ${displayName} ${description ?? ''}`.toLowerCase();
  const brands: string[] = [];
  if (/\bclaude\b|\banthropic\b/.test(text)) brands.push('claude');
  if (/\bgpt\b|\bopenai\b/.test(text)) brands.push('openai');
  if (/\bgemini\b|\bargon\b|\bcarbon\b|\bhydrogen\b/.test(text)) brands.push('gemini');
  return brands.length > 0 ? brands : [key];
}

const CLAUDE_BRAND_RE = /\bclaude\b|\banthropic\b|\bopus\b|\bsonnet\b|\bhaiku\b/i;
const OPENAI_BRAND_RE = /\bgpt\b|\bopenai\b|\bchatgpt\b|(?:^|[^a-z0-9])o[1-9]\d*(?:$|[-_\s])/i;

function extractGroupMemberList(description?: string): string[] {
  const trimmed = (description ?? '').trim();
  if (!trimmed) return [];
  const match = trimmed.match(/models?\s+within\s+this\s+group\s*[:：]\s*(.+)/i);
  if (!match?.[1]) return [];
  const raw = match[1].replace(/\.\s+.*$/, '').replace(/\.+$/, '').trim();
  if (!raw) return [];
  return raw
    .replace(/[，、;]/g, ',')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
}

export function resolveThirdPartyCoreIdentity(
  famModels: NormalizedModel[],
  famGroups: NormalizedGroup[],
): { displayName: string; summaryLabel: string; brands: string[] } {
  const freshModels = famModels.filter(m => !m.stale);
  const poolModels = freshModels.length > 0 ? freshModels : famModels;
  const activeModels = poolModels.filter(m => m.disabled !== true);
  const candidateModels = activeModels.length > 0 ? activeModels : poolModels;
  const descMembers = famGroups.flatMap(g => extractGroupMemberList(g.description));

  let hasClaude = false;
  let hasOpenAI = false;

  const inspectText = (text: string) => {
    if (!text) return;
    if (CLAUDE_BRAND_RE.test(text)) hasClaude = true;
    if (OPENAI_BRAND_RE.test(text)) hasOpenAI = true;
  };

  if (candidateModels.length > 0 || descMembers.length > 0) {
    for (const m of candidateModels) {
      inspectText(`${m.model_id ?? ''} ${m.name ?? ''} ${m.display_name ?? ''} ${m.model_provider ?? ''}`);
    }
    for (const member of descMembers) {
      inspectText(member);
    }
  } else {
    for (const g of famGroups) {
      inspectText(`${g.display_name ?? ''} ${g.description ?? ''}`);
    }
  }

  if (hasClaude && hasOpenAI) {
    return { displayName: 'Claude/GPT', summaryLabel: 'Claude/GPT', brands: ['claude', 'gpt'] };
  }
  if (hasClaude) {
    return { displayName: 'Claude', summaryLabel: 'Claude', brands: ['claude'] };
  }
  if (hasOpenAI) {
    return { displayName: 'GPT', summaryLabel: 'GPT', brands: ['gpt'] };
  }
  return { displayName: 'Claude', summaryLabel: 'Claude', brands: ['claude'] };
}

export function buildProjectedQuotaGroups(
  applied: NormalizedModel[],
  groups: NormalizedGroup[],
  familyWindows: FamilyWindows,
  modelQuota: Record<'gemini' | 'claude', WindowStatus | null>,
  standaloneModels: StandaloneModelStatus[],
  nowMs: number,
  staleAfterSeconds: number = 900,
): ProjectedQuotaGroup[] {
  const out: ProjectedQuotaGroup[] = [];
  const claudeAllModels = applied.filter(m => m.family === 'claude' && !isExcludedFromStandaloneModelPool(m));
  const claudeGroups = groups.filter(g => g.family === 'claude');
  const thirdPartyIdentity = resolveThirdPartyCoreIdentity(claudeAllModels, claudeGroups);
  const coreSpecs: Array<{ family: 'gemini' | 'claude'; displayName: string; summaryLabel: string; brands: string[] }> = [
    { family: 'gemini', displayName: 'Gemini', summaryLabel: 'Gemini', brands: ['gemini'] },
    { family: 'claude', ...thirdPartyIdentity },
  ];

  for (const spec of coreSpecs) {
    const fw = familyWindows[spec.family];
    const mq = modelQuota[spec.family];
    const famModels = applied.filter(m => m.family === spec.family && !m.stale && !isExcludedFromStandaloneModelPool(m));
    const famGroups = groups.filter(g => g.family === spec.family);
    const hasGroup = famGroups.length > 0;
    const description = famGroups.find(g => typeof g.description === 'string' && g.description.trim())?.description;
    const windows: ProjectedGroupWindow[] = [];
    const fiveHourWin = toProjectedWindow('5h', '5h', fw.fiveHour, nowMs);
    if (fiveHourWin) windows.push(fiveHourWin);
    if (famGroups.length > 0) {
      const dailyEntry = extractGroupWindows(famGroups, nowMs, staleAfterSeconds).find(w => w.period === 'daily');
      if (dailyEntry) {
        const dailyWin = toProjectedWindow(dailyEntry.id, 'daily', dailyEntry.status, nowMs);
        if (dailyWin) windows.push(dailyWin);
      }
    }
    const weeklyWin = toProjectedWindow('weekly', 'weekly', fw.weekly, nowMs);
    if (weeklyWin) windows.push(weeklyWin);
    if (windows.length === 0 && mq) {
      const modelWin = toProjectedWindow('model', 'unspecified', mq, nowMs);
      if (modelWin) windows.push(modelWin);
    }
    if (windows.length === 0 && famModels.length === 0 && !hasGroup) continue;

    const hasKnownWindow = windows.some(w => w.known);
    const hasFreshWindow = windows.some(w => w.known && !w.stale);
    const hasStaleWindow = windows.some(w => w.stale);
    const allDisabled = famModels.length > 0 && famModels.every(m => m.disabled === true) && !hasKnownWindow;
    const availability: Availability = allDisabled
      ? 'disabled'
      : (hasKnownWindow || hasGroup || famModels.some(m => m.disabled !== true))
        ? 'available'
        : 'unknown';
    const quotaState: QuotaState = hasFreshWindow ? 'known' : hasStaleWindow ? 'stale' : 'not_reported';
    out.push({
      key: spec.family,
      displayName: spec.displayName,
      ...(description ? { description } : {}),
      summaryLabel: spec.summaryLabel,
      brands: spec.brands,
      isStandalone: false,
      availability,
      quotaState,
      windows,
      message: '',
    });
  }

  for (const item of standaloneModels) {
    const windows: ProjectedGroupWindow[] = [];
    if (Array.isArray(item.windows) && item.windows.length > 0) {
      for (const entry of item.windows) {
        const projected = toProjectedWindow(entry.id, entry.period, entry.status, nowMs);
        if (projected) windows.push(projected);
      }
    } else if (item.key === 'argon' || item.key === 'carbon') {
      const fw = item.key === 'argon' ? familyWindows.argon : familyWindows.carbon;
      const w5h = toProjectedWindow('5h', '5h', fw.fiveHour, nowMs);
      if (w5h) windows.push(w5h);
      const famGroups = groups.filter(g => g.family === item.key);
      if (famGroups.length > 0) {
        const dailyEntry = extractGroupWindows(famGroups, nowMs, staleAfterSeconds).find(w => w.period === 'daily');
        if (dailyEntry) {
          const wDaily = toProjectedWindow(dailyEntry.id, 'daily', dailyEntry.status, nowMs);
          if (wDaily) windows.push(wDaily);
        }
      }
      const wWeekly = toProjectedWindow('weekly', 'weekly', fw.weekly, nowMs);
      if (wWeekly) windows.push(wWeekly);
    }
    if (windows.length === 0 && (item.period || item.remaining !== null || item.quotaState !== 'not_reported')) {
      const period = item.period ?? 'unspecified';
      windows.push({
        id: period === 'unspecified' ? 'model' : period,
        period,
        label: quotaPeriodLabel(period),
        known: item.quotaState !== 'not_reported' && item.remaining !== null,
        remaining: item.remaining,
        stale: item.quotaState === 'stale',
        resetCountdown: item.resetCountdown,
        resetTime: item.resetTime ?? null,
        observedAt: item.observedAt,
        source: item.source ?? null,
      });
    }
    out.push({
      key: item.key,
      displayName: item.displayName,
      ...(item.description ? { description: item.description } : {}),
      summaryLabel: item.key === 'argon' ? 'Argon' : item.key === 'carbon' ? 'Carbon' : item.displayName,
      brands: resolveStandaloneBrands(item.key, item.displayName, item.description),
      isStandalone: true,
      availability: item.availability,
      quotaState: item.quotaState,
      windows,
      message: item.message,
    });
  }

  return out;
}

export function buildAccountQuotaOverview(
  account: Account | AccountSummary | { quota?: QuotaData | null },
  options?: { nowMs?: number; staleAfterSeconds?: number },
): QuotaOverview {
  const nowMs = options?.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const staleAfterSeconds = typeof options?.staleAfterSeconds === 'number' && options.staleAfterSeconds > 0 ? options.staleAfterSeconds : 900;
  const emptyArgon: ArgonStatus = {
    availability: 'unknown',
    quotaState: 'not_reported',
    period: null,
    remaining: null,
    resetCountdown: '',
    message: bt('account_quota.empty'),
    observedAt: null,
    mode: 'unknown',
    pooledInFamily: null,
  };
  const emptyRefresh: QuotaRefreshState = {
    complete: false,
    endpointsAttempted: [],
    endpointsSucceeded: [],
    missingFamilies: [],
    missingWindows: [],
    carriedGroups: 0,
    refreshedAt: 0,
  };
  const quota = account.quota;
  if (!quota) {
    return {
      fiveHourRemaining: null, weeklyRemaining: null,
      geminiFiveHourRemaining: null, geminiWeeklyRemaining: null,
      geminiFiveHourResetCountdown: '', geminiWeeklyResetCountdown: '', geminiResetCountdown: '',
      claudeFiveHourRemaining: null, claudeWeeklyRemaining: null,
      claudeFiveHourResetCountdown: '', claudeWeeklyResetCountdown: '', claudeResetCountdown: '',
      argonWeeklyRemaining: null, argonWeeklyResetCountdown: '', argonResetCountdown: '',
      carbonWeeklyRemaining: null, carbonWeeklyResetCountdown: '', carbonResetCountdown: '',
      resetTime: null, resetCountdown: '',
      subscriptionTier: bt('quota.tier.pending'), quotaGroups: [], staleGroups: [], unknownBuckets: [], models: [],
      lastUpdated: null, isStale: false, staleHours: 0,
      argonStatus: emptyArgon,
      carbonStatus: emptyArgon,
      standaloneModels: [],
      projectedQuotaGroups: [],
      familyWindows: {
        gemini: { fiveHour: null, weekly: null }, claude: { fiveHour: null, weekly: null }, argon: { fiveHour: null, weekly: null }, carbon: { fiveHour: null, weekly: null },
      },
      familyModelQuota: { gemini: null, claude: null },
      nextResets: { fiveHour: null, weekly: null },
      refreshState: emptyRefresh,
      quotaWarnings: [bt('account_quota.warn.no_quota')],
      quotaWarningCodes: ['NO_QUOTA'],
    };
  }

  const warnings: string[] = [];
  const codes: string[] = [];
  const seenCodes = new Set<string>();
  const addWarning = (code: string, text: string) => {
    seenCodes.add(code);
    if (!warnings.includes(text)) warnings.push(text);
    if (!codes.includes(code)) codes.push(code);
  };
  const sourceDefault: QuotaSource = quota.source === 'live' ? 'live' : 'cloud';
  const rawGroups = Array.isArray(quota.quota_groups) ? quota.quota_groups : [];
  let groups: NormalizedGroup[] = [];
  try {
    groups = normalizeStoredGroups(rawGroups, quota.last_updated ?? nowSec, sourceDefault);
    if (rawGroups.length > groups.length) {
      addWarning('MALFORMED_GROUPS', bt('account_quota.warn.malformed_groups', { count: rawGroups.length - groups.length }));
    }
  } catch {
    addWarning('GROUPS_PARSE_FAILED', bt('account_quota.warn.groups_parse_failed'));
    groups = [];
  }

  const rawModels = Array.isArray(quota.models) ? quota.models : [];
  const models: NormalizedModel[] = [];
  for (let index = 0; index < rawModels.length; index++) {
    try {
      const model = normalizedModelFromStored(rawModels[index]!, sourceDefault, groups);
      const observed = model.own_observed_at ?? quota.last_updated;
      model.own_observed_at = observed ?? null;
      model.own_stale = model.own_stale || (typeof observed === 'number' && nowSec - observed > staleAfterSeconds)
        || (!!model.own_reset_time && Date.parse(model.own_reset_time) <= nowMs);
      for (const key of ['family_5h', 'family_weekly'] as const) {
        const status = model[key];
        if (!status) continue;
        const remaining = normalizeFraction(status.remaining);
        model[key] = { ...status, remaining, known: status.known === true && remaining !== null,
          observedAt: status.observedAt ?? observed ?? null,
          stale: status.stale || (typeof (status.observedAt ?? observed) === 'number' && nowSec - (status.observedAt ?? observed)! > staleAfterSeconds)
            || (!!status.resetTime && Date.parse(status.resetTime) <= nowMs) };
      }
      models.push(model);
    } catch {
      seenCodes.add(`MALFORMED_MODEL:${index}`);
      addWarning('MALFORMED_MODEL', bt('account_quota.warn.malformed_model', { index }));
    }
  }

  const familyWindows = familyWindowsFromGroups(groups, nowMs, staleAfterSeconds);
  for (const family of ['gemini', 'claude', 'argon', 'carbon'] as const) {
    const familyModels = models.filter(model => model.family === family);
    if (!familyWindows[family].fiveHour) {
      const merged = mergeWindowStatuses(...familyModels.map(model => model.family_5h ?? null));
      if (merged) familyWindows[family].fiveHour = merged;
    }
    if (!familyWindows[family].weekly) {
      const merged = mergeWindowStatuses(...familyModels.map(model => model.family_weekly ?? null));
      if (merged) familyWindows[family].weekly = merged;
    }
    // A model's own reset time does not identify a family window. Missing periods stay unknown.
  }

  const applied = applyFamilyWindows(models, familyWindows);
  const legacy = legacyFromFamilyWindows(familyWindows, nowMs);
  const argonStatus = buildArgonStatus(applied, groups, familyWindows, nowMs, quota.subscription_tier, staleAfterSeconds);
  const carbonStatus = buildCarbonStatus(applied, groups, familyWindows, nowMs, quota.subscription_tier, staleAfterSeconds);
  const standaloneModels = buildStandaloneModels(applied, groups, familyWindows, nowMs, argonStatus, carbonStatus, quota.subscription_tier, staleAfterSeconds);
  const argonConverged = argonStatus.mode === 'unified' || argonStatus.mode === 'disabled';
  const carbonConverged = carbonStatus.mode === 'unified' || carbonStatus.mode === 'disabled';
  const hasArgonEvidence = applied.some(m => (m.is_argon || m.family === 'argon') && !isOrchestratorMetaModel(m.model_id || m.name, m.display_name)) || groups.some(g => g.family === 'argon');
  const isFamilyConverged = (family: Family): boolean =>
    (family === 'argon' && argonConverged) || (family === 'carbon' && carbonConverged);
  const nextFiveHour = pickNextReset(familyWindows, '5h', nowMs);
  const nextWeekly = pickNextReset(familyWindows, 'weekly', nowMs);
  const resetPick = nextFiveHour ?? nextWeekly;
  const resetTime = resetPick ? Math.floor(Date.parse(resetPick.resetTime) / 1000) : null;
  const resetCountdown = resetPick?.resetCountdown ?? '';

  const staleGroups = (quota.stale_groups ?? []).map(item => ({ name: item.name, observed_at: item.observed_at }));
  const unknownBuckets = groups.flatMap(group => group.buckets
    .filter(bucket => bucket.disabled !== true && !bucket.remaining_fraction_known)
    .map(bucket => ({ group: group.display_name, bucket: bucket.bucket_id || bucket.window })));

  const knownFreshGroups = groups.filter(group => group.buckets.some(bucket => bucket.remaining_fraction_known && !bucket.stale));
  const derivedMissingFamilies = (['gemini', 'claude'] as Family[]).filter(family =>
    models.some(model => model.family === family) && !knownFreshGroups.some(group => group.family === family));
  const storedRefresh = quota.refresh_state;
  const rawMissingFamilies: Family[] = storedRefresh
    ? (Array.isArray(storedRefresh.missingFamilies) ? storedRefresh.missingFamilies : [])
    : derivedMissingFamilies;
  const rawMissingWindows: { family: Family; window: WindowKind }[] = storedRefresh
    ? (Array.isArray(storedRefresh.missingWindows) ? storedRefresh.missingWindows : [])
    : [];
  const refreshState: QuotaRefreshState = storedRefresh
    ? {
      complete: storedRefresh.complete === true,
      projectContextRecovered: storedRefresh.projectContextRecovered === true,
      endpointsAttempted: Array.isArray(storedRefresh.endpointsAttempted) ? storedRefresh.endpointsAttempted : [],
      endpointsSucceeded: Array.isArray(storedRefresh.endpointsSucceeded) ? storedRefresh.endpointsSucceeded : [],
      missingFamilies: rawMissingFamilies.filter(family => !isFamilyConverged(family)),
      missingWindows: rawMissingWindows.filter(item => !isFamilyConverged(item.family)),
      carriedGroups: Number(storedRefresh.carriedGroups) || 0,
      carriedModels: Number(storedRefresh.carriedModels) || 0,
      refreshedAt: Number(storedRefresh.refreshedAt) || 0,
      usedFallbackEndpoint: storedRefresh.usedFallbackEndpoint === true,
      ...(storedRefresh.error ? { error: localizeStoredQuotaError(String(storedRefresh.error)) } : {}),
    }
    : {
      complete: knownFreshGroups.length > 0 && models.length > 0,
      endpointsAttempted: [],
      endpointsSucceeded: [],
      missingFamilies: derivedMissingFamilies,
      missingWindows: [],
      carriedGroups: staleGroups.length,
      refreshedAt: typeof quota.last_updated === 'number' ? quota.last_updated : 0,
    };

  if (argonStatus.availability === 'disabled') {
    addWarning('ARGON_DISABLED', bt('account_quota.warn.argon_disabled'));
  }
  if (argonStatus.availability === 'unknown' && hasArgonEvidence) {
    addWarning('ARGON_UNKNOWN', argonStatus.message);
  }
  if (argonStatus.availability === 'available' && argonStatus.quotaState === 'not_reported' && !argonConverged) {
    addWarning('ARGON_QUOTA_NOT_REPORTED', bt('account_quota.warn.argon_not_reported'));
  }
  if (argonStatus.quotaState === 'stale' && !argonConverged) {
    addWarning('ARGON_STALE', bt('account_quota.warn.argon_stale'));
  }
  for (const family of refreshState.missingFamilies) {
    addWarning(`MISSING_FAMILY:${family}`, bt('account_quota.warn.missing_family', { family, label: familyLabel(family) }));
  }
  for (const item of refreshState.missingWindows) {
    addWarning(`MISSING_WINDOW:${item.family}:${item.window}`, bt('account_quota.warn.missing_window', { family: item.family, window: item.window, label: familyLabel(item.family) }));
  }
  if (staleGroups.length > 0) {
    addWarning('CARRIED_GROUPS', bt('account_quota.warn.carried_groups', { count: staleGroups.length, names: staleGroups.map(item => item.name).join(bt('common.list_separator')) }));
  }
  for (const warning of quota.quota_warnings ?? []) {
    const resolved = resolveStoredQuotaWarning(warning);
    if (resolved) {
      if (resolved.code === 'ARGON_MODEL_QUOTA' && argonConverged) continue;
      if (resolved.code === 'MISSING_FAMILY:argon' && argonConverged) continue;
      if (resolved.code === 'MISSING_FAMILY:carbon' && carbonConverged) continue;
      if (seenCodes.has(resolved.code)) continue;
      addWarning(resolved.code, resolved.text);
    } else if (!warnings.includes(warning)) {
      warnings.push(warning);
    }
  }

  const legacySnapshot = legacy;
  let oldestGroup = typeof quota.last_updated === 'number' ? quota.last_updated : null;
  let oldestBucket: number | null = null;
  for (const group of groups) {
    if (typeof group.observed_at === 'number' && (oldestGroup === null || group.observed_at < oldestGroup)) oldestGroup = group.observed_at;
    for (const bucket of group.buckets) {
      if (typeof bucket.observed_at === 'number' && (oldestBucket === null || bucket.observed_at < oldestBucket)) oldestBucket = bucket.observed_at;
    }
  }
  const oldest = oldestBucket !== null && (oldestGroup === null || oldestBucket < oldestGroup) ? oldestBucket : oldestGroup;
  const isStale = oldest !== null ? nowSec - oldest > staleAfterSeconds : false;
  const staleHours = oldestGroup !== null ? Math.max(0, Math.floor((nowSec - oldestGroup) / 3600)) : 0;

  const windowOut = (status: WindowStatus | null): QuotaOverviewWindowStatus | null => status
    ? { ...status, resetCountdown: status.resetTime ? formatResetCountdown(status.resetTime, nowMs) : '' }
    : null;
  const modelQuota = familyModelQuotaFromModels(models);

  const outModels: ModelQuota[] = applied.map(model => ({
    ...modelQuotaFromNormalized(model),
    reset_countdown: model.reset_time ? formatResetCountdown(model.reset_time, nowMs) : '',
  }));
  const outGroups: QuotaGroup[] = groups.map(group => {
    const mapped = groupToQuotaGroup(group);
    return {
      ...mapped,
      buckets: mapped.buckets.map(bucket => ({
        ...bucket,
        reset_countdown: bucket.reset_time ? formatResetCountdown(bucket.reset_time, nowMs) : '',
        description: refreshResetDescription(bucket.description, bucket.reset_time, nowMs),
      })),
    };
  });

  const projectedQuotaGroups = buildProjectedQuotaGroups(
    applied,
    groups,
    familyWindows,
    modelQuota,
    standaloneModels,
    nowMs,
    staleAfterSeconds,
  );

  return {
    fiveHourRemaining: legacySnapshot.geminiFiveHourRemaining,
    weeklyRemaining: legacySnapshot.geminiWeeklyRemaining,
    geminiFiveHourRemaining: legacySnapshot.geminiFiveHourRemaining,
    geminiWeeklyRemaining: legacySnapshot.geminiWeeklyRemaining,
    geminiFiveHourResetCountdown: legacySnapshot.geminiFiveHourResetCountdown,
    geminiWeeklyResetCountdown: legacySnapshot.geminiWeeklyResetCountdown,
    geminiResetCountdown: legacySnapshot.geminiFiveHourResetCountdown || legacySnapshot.geminiWeeklyResetCountdown,
    claudeFiveHourRemaining: legacySnapshot.claudeFiveHourRemaining,
    claudeWeeklyRemaining: legacySnapshot.claudeWeeklyRemaining,
    claudeFiveHourResetCountdown: legacySnapshot.claudeFiveHourResetCountdown,
    claudeWeeklyResetCountdown: legacySnapshot.claudeWeeklyResetCountdown,
    claudeResetCountdown: legacySnapshot.claudeWeeklyResetCountdown || legacySnapshot.claudeFiveHourResetCountdown,
    argonWeeklyRemaining: legacySnapshot.argonWeeklyRemaining,
    argonWeeklyResetCountdown: legacySnapshot.argonWeeklyResetCountdown,
    argonResetCountdown: legacySnapshot.argonWeeklyResetCountdown,
    carbonWeeklyRemaining: legacySnapshot.carbonWeeklyRemaining,
    carbonWeeklyResetCountdown: legacySnapshot.carbonWeeklyResetCountdown,
    carbonResetCountdown: legacySnapshot.carbonWeeklyResetCountdown,
    resetTime,
    resetCountdown,
    subscriptionTier: (() => {
      if (!quota.subscription_tier) return bt('quota.tier.pending');
      const normalizedTier = quota.subscription_tier.replace(/[_-]+/g, ' ');
      return !/\b(?:ultra|enterprise|teams?|business|workspace|plus|pro|ai\s+premium)\b/i.test(normalizedTier) &&
        /\b(?:free|starter|trial)\b/i.test(normalizedTier)
        ? 'FREE'
        : quota.subscription_tier;
    })(),
    quotaGroups: outGroups,
    staleGroups,
    unknownBuckets,
    models: outModels,
    lastUpdated: typeof quota.last_updated === 'number' ? quota.last_updated : null,
    isStale,
    staleHours,
    argonStatus,
    carbonStatus,
    standaloneModels,
    projectedQuotaGroups,
    familyWindows: {
      gemini: {
        fiveHour: windowOut(familyWindows.gemini.fiveHour),
        ...(familyWindows.gemini.daily ? { daily: windowOut(familyWindows.gemini.daily) } : {}),
        weekly: windowOut(familyWindows.gemini.weekly),
      },
      claude: {
        fiveHour: windowOut(familyWindows.claude.fiveHour),
        ...(familyWindows.claude.daily ? { daily: windowOut(familyWindows.claude.daily) } : {}),
        weekly: windowOut(familyWindows.claude.weekly),
      },
      argon: {
        fiveHour: windowOut(familyWindows.argon.fiveHour),
        ...(familyWindows.argon.daily ? { daily: windowOut(familyWindows.argon.daily) } : {}),
        weekly: windowOut(familyWindows.argon.weekly),
      },
      carbon: {
        fiveHour: windowOut(familyWindows.carbon.fiveHour),
        ...(familyWindows.carbon.daily ? { daily: windowOut(familyWindows.carbon.daily) } : {}),
        weekly: windowOut(familyWindows.carbon.weekly),
      },
    },
    familyModelQuota: { gemini: windowOut(modelQuota.gemini), claude: windowOut(modelQuota.claude) },
    nextResets: {
      fiveHour: nextFiveHour ? { family: nextFiveHour.family, resetTime: nextFiveHour.resetTime, resetCountdown: nextFiveHour.resetCountdown } : null,
      weekly: nextWeekly ? { family: nextWeekly.family, resetTime: nextWeekly.resetTime, resetCountdown: nextWeekly.resetCountdown } : null,
    },
    refreshState,
    quotaWarnings: warnings,
    quotaWarningCodes: codes,
  };
}

/**
 * IPC 投影：账号对象中只有 token 是敏感字段，原生端不消费 token（仅后端刷新/切号链路使用）。
 * 所有 account_* / quota_refresh / auto_switch_best 的对外返回统一经过此函数，避免 access/refresh/id token
 * 进入原生内存、桥接日志或 `--command` 标准输出。
 */
export function localizeStoredQuotaForIpc(quota: QuotaData | null | undefined): QuotaData | null {
  if (!quota) return null;
  let next: QuotaData = quota;
  if (Array.isArray(quota.quota_warnings) && quota.quota_warnings.length > 0) {
    const seen = new Set<string>();
    const localizedWarnings: string[] = [];
    for (const warning of quota.quota_warnings) {
      const resolved = resolveStoredQuotaWarning(warning);
      if (resolved) {
        if (seen.has(resolved.code)) continue;
        seen.add(resolved.code);
        if (!localizedWarnings.includes(resolved.text)) localizedWarnings.push(resolved.text);
      } else if (!localizedWarnings.includes(warning)) {
        localizedWarnings.push(warning);
      }
    }
    next = { ...next, quota_warnings: localizedWarnings };
  }
  if (quota.refresh_state?.error) {
    next = {
      ...next,
      refresh_state: {
        ...quota.refresh_state,
        error: localizeStoredQuotaError(String(quota.refresh_state.error)),
      },
    };
  }
  if (Array.isArray(next.models) && next.models.some((m) => m && Object.prototype.hasOwnProperty.call(m, 'supported_mime_types'))) {
    next = {
      ...next,
      models: next.models.map((m) => {
        if (!m || !Object.prototype.hasOwnProperty.call(m, 'supported_mime_types')) return m;
        const { supported_mime_types: _unused, ...rest } = m;
        return rest;
      }),
    };
  }
  return next;
}
