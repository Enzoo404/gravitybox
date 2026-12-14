/**
 * 独立配额池（Argon / Carbon / 其他独立模型池）共享池匹配与 standalone 投影。
 */

import { bt } from '../i18n.js';
import type {
  ArgonPeriod,
  ArgonStatus,
  Availability,
  FamilyWindows,
  GroupWindowEntry,
  NormalizedGroup,
  NormalizedModel,
  QuotaSource,
  QuotaState,
  StandaloneMode,
  StandaloneModelStatus,
  WindowKind,
  WindowStatus,
} from './quota-types.js';
import {
  classifyFamily,
  extractGroupMemberLabels,
  findGroupForModelByDescription,
  formatCountdown,
  isExcludedFromStandaloneModelPool,
  isOrchestratorMetaModel,
  normalizeCloudModels,
  normalizeFraction,
  normalizeGroupMemberKey,
} from './quota-normalize.js';
import { extractGroupWindows, isGroupAllDisabled } from './quota-merge.js';

function formatStandaloneKnownMessage(period: ArgonPeriod, shortLabel: string, pct: number): string {
  if (period === 'weekly') return bt('quota.standalone.weekly_known', { shortLabel, pct });
  if (period === '5h') return bt('quota.standalone.5h_known', { shortLabel, pct });
  if (period === 'daily') return bt('quota.standalone.daily_known', { shortLabel, pct });
  return bt('quota.standalone.unspecified_known', { shortLabel, pct });
}

function buildStandaloneFamilyStatus(
  familyModels: NormalizedModel[],
  familyWindowPair: { fiveHour: WindowStatus | null; weekly: WindowStatus | null },
  nowMs: number,
  options: {
    shortLabel: string;
    fullLabel: string;
    inferredDisabled?: boolean;
    allWindows?: GroupWindowEntry[];
  },
): ArgonStatus {
  const eligibleModels = familyModels.filter(model => model.disabled !== true && !model.stale);
  const ownModels = familyModels.filter(model => model.disabled !== true && model.own_percentage_known && model.own_percentage !== null);
  const freshOwn = ownModels.filter(model => !model.own_stale);
  const enabledModel = (freshOwn.length ? freshOwn : ownModels).reduce<NormalizedModel | undefined>(
    (best, model) => !best || model.own_percentage! < best.own_percentage! ? model : best, undefined);

  const windowEntries: Array<{ period: WindowKind; status: WindowStatus }> = options.allWindows
    ? options.allWindows.map(entry => ({ period: entry.period, status: entry.status }))
    : ([
      ...(familyWindowPair.weekly ? [{ period: 'weekly' as const, status: familyWindowPair.weekly }] : []),
      ...(familyWindowPair.fiveHour ? [{ period: '5h' as const, status: familyWindowPair.fiveHour }] : []),
    ]);

  const hasKnownBucket = windowEntries.some(entry => entry.status.known && !entry.status.stale);

  const availability: Availability = (eligibleModels.some(model => model.disabled === false ||
    (model.own_percentage_known && !model.own_stale)) || hasKnownBucket) ? 'available'
    : (familyModels.length > 0 && familyModels.every(model => model.disabled === true && !model.stale)) || (familyModels.length === 0 && options.inferredDisabled === true)
      ? 'disabled'
      : 'unknown';

  let period: ArgonPeriod = null;
  let remaining: number | null = null;
  let stale = false;
  let observedAt: number | null = null;
  let source: QuotaSource | undefined;
  const knownWindows = windowEntries.filter(entry => entry.status.known && entry.status.remaining !== null);
  const freshKnown = knownWindows.filter(entry => !entry.status.stale);
  const selected = (freshKnown.length ? freshKnown : knownWindows).reduce<typeof knownWindows[number] | null>(
    (best, entry) => !best || (entry.status.remaining ?? 1) < (best.status.remaining ?? 1) ? entry : best, null);
  let selectedReset: string | null = null;
  if (selected) {
    period = selected.period;
    remaining = selected.status.remaining;
    stale = selected.status.stale;
    observedAt = selected.status.observedAt;
    source = selected.status.source;
    selectedReset = selected.status.resetTime;
  } else if (windowEntries.length > 0) {
    const first = windowEntries[0]!;
    period = first.period;
    observedAt = first.status.observedAt;
    source = first.status.source;
    stale = first.status.stale;
  }
  if (enabledModel?.own_percentage_known && enabledModel.own_percentage !== null &&
    ((!enabledModel.own_stale && (remaining === null || stale || enabledModel.own_percentage < Math.round(remaining * 100))) ||
      (remaining === null && enabledModel.own_stale))) {
    period = 'unspecified';
    remaining = enabledModel.own_percentage / 100;
    observedAt = enabledModel.own_observed_at;
    source = enabledModel.quota_source;
    stale = enabledModel.own_stale;
    selectedReset = enabledModel.own_reset_time;
  }
  const quotaState: QuotaState = remaining !== null ? (stale ? 'stale' : 'known') : (stale ? 'stale' : 'not_reported');
  const resetSource = selectedReset ?? (remaining === null ? windowEntries[0]?.status.resetTime ?? null : null);
  const resetCountdown = resetSource ? formatCountdown(resetSource, nowMs) : '';

  const { shortLabel, fullLabel } = options;
  let message: string;
  if (availability === 'disabled') {
    message = bt('quota.standalone.backend_no_permission', { fullLabel });
  } else if (availability === 'unknown') {
    message = familyModels.length ? bt('quota.standalone.listed_unknown', { shortLabel })
      : bt('quota.standalone.not_reported', { shortLabel });
  } else if (quotaState === 'known') {
    const pct = Math.round((remaining ?? 0) * 100);
    message = formatStandaloneKnownMessage(period, shortLabel, pct);
  } else if (quotaState === 'stale') {
    message = bt('quota.standalone.stale', { shortLabel });
  } else {
    message = bt('quota.standalone.no_value', { shortLabel });
  }
  return {
    availability,
    quotaState,
    period,
    remaining,
    resetCountdown,
    resetTime: resetSource ?? null,
    message,
    observedAt,
    source,
    mode: availability === 'disabled' ? 'disabled' : availability === 'unknown' ? 'unknown' : 'standalone',
    pooledInFamily: null,
  };
}

interface PoolCandidate {
  family: 'gemini' | 'claude';
  period: ArgonPeriod;
  status: WindowStatus;
}

function collectCorePoolCandidates(
  familyWindows: FamilyWindows,
  groups: NormalizedGroup[],
): PoolCandidate[] {
  const candidates: PoolCandidate[] = [];
  for (const family of ['gemini', 'claude'] as const) {
    const fw = familyWindows[family];
    if (fw.fiveHour?.known && fw.fiveHour.remaining !== null) {
      candidates.push({ family, period: '5h', status: fw.fiveHour });
    }
    if (fw.weekly?.known && fw.weekly.remaining !== null) {
      candidates.push({ family, period: 'weekly', status: fw.weekly });
    }
    for (const group of groups) {
      if (group.family !== family) continue;
      for (const bucket of group.buckets) {
        if (bucket.disabled === true) continue;
        if ((bucket.window !== 'unspecified' && bucket.window !== 'daily') || !bucket.remaining_fraction_known || bucket.remaining_fraction === null) continue;
        candidates.push({
          family,
          period: bucket.window,
          status: {
            remaining: bucket.remaining_fraction,
            known: true,
            stale: bucket.stale,
            resetTime: bucket.reset_time,
            observedAt: bucket.observed_at,
            source: bucket.source,
          },
        });
      }
    }
  }
  return candidates;
}

function matchPoolByBucketName(
  quotaBucketName: string | null | undefined,
  groups: NormalizedGroup[],
): 'gemini' | 'claude' | null {
  if (!quotaBucketName) return null;
  const norm = quotaBucketName.trim().toLowerCase();
  if (!norm) return null;
  for (const group of groups) {
    if (group.family !== 'gemini' && group.family !== 'claude') continue;
    if (group.display_name.toLowerCase() === norm || (group.group_id ?? '').toLowerCase() === norm) return group.family;
    if (group.buckets.some(b => b.bucket_id.toLowerCase() === norm || (b.display_name ?? '').toLowerCase() === norm)) {
      return group.family;
    }
  }
  const bucketFamily = classifyFamily({ groupName: quotaBucketName, bucketId: quotaBucketName });
  if (bucketFamily === 'argon' || bucketFamily === 'carbon' || bucketFamily === 'other') return null;
  if (/claude|anthropic|openai|gpt|grok|xai|deepseek|mistral|llama|third[_-]?party|3p\b|\bo[1-9]\d*(?:$|[-_\s]|-(?:mini|pro|preview|high|low|medium))\b/i.test(norm)) return 'claude';
  if (/gemini|google/i.test(norm)) return 'gemini';
  return null;
}

function resetTimesMatch(left: string | null, right: string | null, allowMissingOnUltra: boolean): boolean {
  if (!left && !right) return true;
  if (!left || !right) return allowMissingOnUltra;
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (Number.isNaN(leftMs) || Number.isNaN(rightMs)) return left === right;
  return Math.abs(leftMs - rightMs) <= 60_000;
}

function isGeminiBrandModel(model: NormalizedModel): boolean {
  if (model.family === 'argon' || model.family === 'carbon' || model.family === 'gemini') return true;
  if (typeof model.model_provider === 'string' && /google|gemini/i.test(model.model_provider)) return true;
  const text = `${model.model_id} ${model.name} ${model.display_name ?? ''} ${model.model_or_alias ?? ''}`.toLowerCase();
  return /\bgemini\b|\bargon\b|\bcarbon\b|\bhydrogen\b/.test(text);
}

function pickBestPoolCandidateForFamily(
  family: 'gemini' | 'claude',
  candidates: PoolCandidate[],
  fallbackModel: NormalizedModel,
): PoolCandidate {
  const familyCandidates = candidates.filter(c => c.family === family);
  const fresh = familyCandidates.find(c => c.status.known && !c.status.stale);
  if (fresh) return fresh;
  if (familyCandidates.length > 0) return familyCandidates[0]!;
  return {
    family,
    period: 'unspecified',
    status: {
      remaining: fallbackModel.own_percentage !== null ? fallbackModel.own_percentage / 100 : null,
      known: fallbackModel.own_percentage_known,
      stale: fallbackModel.own_stale,
      resetTime: fallbackModel.own_reset_time,
      observedAt: fallbackModel.own_observed_at,
      source: fallbackModel.quota_source,
    },
  };
}

function pickBestGeminiPoolCandidate(candidates: PoolCandidate[], fallbackModel: NormalizedModel): PoolCandidate {
  return pickBestPoolCandidateForFamily('gemini', candidates, fallbackModel);
}

export function matchModelToSharedPool(
  model: NormalizedModel,
  familyWindows: FamilyWindows,
  groups: NormalizedGroup[] = [],
  subscriptionTier?: string | null,
  allModels: NormalizedModel[] = [],
): PoolCandidate | null {
  if (model.disabled === true) return null;
  if (model.family === 'argon' || model.family === 'carbon') {
    const familyWindowPair = familyWindows[model.family];
    const hasDedicatedGroup = groups.some(g => g.family === model.family && !isGroupAllDisabled(g))
      || Boolean(familyWindowPair?.fiveHour || familyWindowPair?.weekly);
    if (hasDedicatedGroup) return null;
  }

  const normalizedTier = typeof subscriptionTier === 'string' ? subscriptionTier.replace(/[_-]+/g, ' ') : '';
  const isUltra = Boolean(normalizedTier && /\bultra\b/i.test(normalizedTier));
  const candidates = collectCorePoolCandidates(familyWindows, groups);
  const hasGeminiGroup = groups.some(g => g.family === 'gemini') || candidates.some(c => c.family === 'gemini');

  const rawBucketName = typeof model.quota_bucket_name === 'string' ? model.quota_bucket_name.trim() : '';
  if (rawBucketName) {
    const bucketFamily = matchPoolByBucketName(rawBucketName, groups);
    if (!bucketFamily) return null;
    const familyCandidates = candidates.filter(c => c.family === bucketFamily);
    if (familyCandidates.length > 0) {
      const exact = model.own_percentage_known && model.own_percentage !== null
        ? familyCandidates.find(c =>
            Math.abs(Math.round(c.status.remaining! * 100) - Math.round(model.own_percentage!)) <= 1
            && resetTimesMatch(c.status.resetTime, model.own_reset_time, true))
        : null;
      return exact ?? familyCandidates.find(c => c.status.known && !c.status.stale) ?? familyCandidates[0]!;
    }
    if (isUltra && hasGeminiGroup && bucketFamily === 'gemini') {
      return pickBestGeminiPoolCandidate(candidates, model);
    }
    return null;
  }

  // 上游权威信号：官方 QuotaSummaryGroup.description 明确列明该模型归属核心共享池。
  const describedGroup = findGroupForModelByDescription(model, groups);
  if (describedGroup && (describedGroup.family === 'gemini' || describedGroup.family === 'claude')) {
    return pickBestPoolCandidateForFamily(describedGroup.family, candidates, model);
  }

  const geminiBrand = isGeminiBrandModel(model);
  const allowedCandidates = geminiBrand ? candidates.filter(c => c.family === 'gemini') : candidates;

  if (model.own_percentage_known && model.own_percentage !== null) {
    const modelPct = Math.round(model.own_percentage);
    const matched = allowedCandidates.find(c => {
      const candPct = Math.round(c.status.remaining! * 100);
      if (Math.abs(candPct - modelPct) > 1) return false;
      if (!isUltra && model.family === 'other' && !c.status.resetTime && !model.own_reset_time) return false;
      if (resetTimesMatch(c.status.resetTime, model.own_reset_time, isUltra)) return true;
      if (isUltra && (model.family === 'argon' || model.family === 'carbon')
        && modelPct === 100 && candPct === 100
        && c.status.resetTime && model.own_reset_time) {
        const leftMs = Date.parse(c.status.resetTime);
        const rightMs = Date.parse(model.own_reset_time);
        return !Number.isNaN(leftMs) && !Number.isNaN(rightMs) && Math.abs(leftMs - rightMs) <= 15 * 60_000;
      }
      return false;
    });
    if (matched) return matched;
  }

  const coSampledCoreGeminiPeers = (hasGeminiGroup && geminiBrand)
    ? allModels.filter(peer =>
        peer.family === 'gemini'
        && !isExcludedFromStandaloneModelPool(peer)
        && !peer.stale
        && peer.quota_source === model.quota_source
        && peer.own_percentage_known
        && peer.own_percentage !== null
        && (peer.own_observed_at === null || model.own_observed_at === null || Math.abs(peer.own_observed_at - model.own_observed_at) <= 60))
    : [];

  if (hasGeminiGroup && geminiBrand && model.own_percentage_known && model.own_percentage !== null && coSampledCoreGeminiPeers.length > 0) {
    const modelPct = Math.round(model.own_percentage);
    const matchesPeer = coSampledCoreGeminiPeers.some(peer =>
      Math.abs(Math.round(peer.own_percentage!) - modelPct) <= 1
      && (isUltra || model.family !== 'other' || Boolean(peer.own_reset_time || model.own_reset_time))
      && resetTimesMatch(peer.own_reset_time, model.own_reset_time, isUltra));
    if (matchesPeer) {
      return pickBestGeminiPoolCandidate(allowedCandidates, model);
    }
  }

  // Ultra 兼容共享池兜底：仅在无显式独立桶名（rawBucketName 已在上方早退）、无官方独立分组且无同采样核心对照冲突时，
  // 将 Ultra 下缺少独立证据的 Argon/Carbon 归并至 Gemini 共享池，避免误吞并真实独立桶或破坏 Ultra 共享池契约。
  const hasOfficialStandaloneGroup = groups.some(g => g.family === model.family && !isGroupAllDisabled(g));
  if (
    isUltra
    && hasGeminiGroup
    && !rawBucketName
    && !hasOfficialStandaloneGroup
    && (model.family === 'argon' || model.family === 'carbon')
  ) {
    if (!model.own_percentage_known || model.own_percentage === null || coSampledCoreGeminiPeers.length === 0) {
      return pickBestGeminiPoolCandidate(allowedCandidates, model);
    }
  }

  return null;
}

export function resolveStandaloneFamilyStatus(
  family: 'argon' | 'carbon',
  models: NormalizedModel[],
  groups: NormalizedGroup[],
  familyWindows: FamilyWindows,
  nowMs: number,
  options: { shortLabel: string; fullLabel: string; subscriptionTier?: string | null; staleAfterSeconds?: number },
): ArgonStatus {
  const familyModels = models.filter(model =>
    (family === 'argon' ? (model.is_argon || model.family === 'argon') : (model.is_carbon || model.family === 'carbon'))
    && model.is_internal !== true
    && model.deprecated !== true
    && model.non_chat_specialized !== true
    && !isOrchestratorMetaModel(model.model_id || model.name, model.display_name));
  const familyWindowPair = family === 'argon' ? familyWindows.argon : (familyWindows.carbon ?? { fiveHour: null, weekly: null });
  const familyGroups = groups.filter(g => g.family === family);
  if (familyGroups.length > 0 && familyGroups.every(isGroupAllDisabled)) {
    // H-62: Explicitly disabled pools must report disabled availability and null remaining so they never enter candidate recommendations.
    const status = buildStandaloneFamilyStatus(familyModels, { fiveHour: null, weekly: null }, nowMs, {
      shortLabel: options.shortLabel,
      fullLabel: options.fullLabel,
      inferredDisabled: true,
    });
    return {
      ...status,
      availability: 'disabled',
      quotaState: 'not_reported',
      remaining: null,
      mode: 'disabled',
      pooledInFamily: null,
    };
  }
  const activeFamilyGroups = familyGroups.filter(g => !isGroupAllDisabled(g));
  const hasDedicatedGroup = activeFamilyGroups.length > 0
    || Boolean(familyWindowPair.fiveHour || familyWindowPair.weekly);

  if (hasDedicatedGroup) {
    const allWindows = activeFamilyGroups.length > 0
      ? extractGroupWindows(activeFamilyGroups, nowMs, options.staleAfterSeconds ?? 900)
      : undefined;
    const status = buildStandaloneFamilyStatus(familyModels, familyWindowPair, nowMs, {
      shortLabel: options.shortLabel,
      fullLabel: options.fullLabel,
      allWindows: allWindows && allWindows.length > 0 ? allWindows : undefined,
    });
    return { ...status, mode: 'standalone', pooledInFamily: null };
  }

  const nonStaleModels = familyModels.filter(m => !m.stale);
  if (nonStaleModels.length > 0 && nonStaleModels.every(m => m.disabled === true)) {
    const status = buildStandaloneFamilyStatus(familyModels, familyWindowPair, nowMs, {
      shortLabel: options.shortLabel,
      fullLabel: options.fullLabel,
      inferredDisabled: true,
    });
    return {
      ...status,
      availability: 'disabled',
      quotaState: 'not_reported',
      remaining: null,
      mode: 'disabled',
      pooledInFamily: null,
    };
  }

  const enabledModels = nonStaleModels.filter(m => m.disabled !== true);
  if (enabledModels.length > 0) {
    const poolMatches = enabledModels.map(m => matchModelToSharedPool(m, familyWindows, groups, options.subscriptionTier, models));
    if (poolMatches.every((match): match is PoolCandidate => match !== null)) {
      const targetFamily = poolMatches[0]!.family;
      const sameFamilyMatches = poolMatches.filter(m => m.family === targetFamily);
      const chosen = sameFamilyMatches.find(m => m.status.known && !m.status.stale) ?? sameFamilyMatches[0]!;
      const resetCountdown = chosen.status.resetTime ? formatCountdown(chosen.status.resetTime, nowMs) : '';
      const quotaState: QuotaState = chosen.status.known && chosen.status.remaining !== null
        ? (chosen.status.stale ? 'stale' : 'known')
        : (chosen.status.stale ? 'stale' : 'not_reported');
      const pct = Math.round((chosen.status.remaining ?? 0) * 100);
      const message = quotaState === 'known'
        ? formatStandaloneKnownMessage(chosen.period, options.shortLabel, pct)
        : bt('quota.standalone.no_value', { shortLabel: options.shortLabel });
      return {
        availability: 'available',
        quotaState,
        period: chosen.period,
        remaining: chosen.status.remaining,
        resetCountdown,
        resetTime: chosen.status.resetTime ?? null,
        message,
        observedAt: chosen.status.observedAt,
        source: chosen.status.source,
        mode: 'unified',
        pooledInFamily: targetFamily,
      };
    }
  }

  const status = buildStandaloneFamilyStatus(familyModels, familyWindowPair, nowMs, {
    shortLabel: options.shortLabel,
    fullLabel: options.fullLabel,
  });
  const mode: StandaloneMode = status.availability === 'disabled'
    ? 'disabled'
    : (status.availability === 'available' || status.quotaState === 'stale')
      ? 'standalone'
      : 'unknown';
  return { ...status, mode, pooledInFamily: null };
}

export function buildArgonStatus(
  models: NormalizedModel[],
  groups: NormalizedGroup[],
  familyWindows: FamilyWindows,
  nowMs: number,
  subscriptionTier?: string | null,
  staleAfterSeconds?: number,
): ArgonStatus {
  return resolveStandaloneFamilyStatus('argon', models, groups, familyWindows, nowMs, {
    shortLabel: 'Argon',
    fullLabel: 'Gemini 4 Argon',
    subscriptionTier,
    staleAfterSeconds,
  });
}

export function buildCarbonStatus(
  models: NormalizedModel[],
  groups: NormalizedGroup[],
  familyWindows: FamilyWindows,
  nowMs: number,
  subscriptionTier?: string | null,
  staleAfterSeconds?: number,
): ArgonStatus {
  return resolveStandaloneFamilyStatus('carbon', models, groups, familyWindows, nowMs, {
    shortLabel: 'Carbon',
    fullLabel: 'Gemini 4 Carbon',
    subscriptionTier,
    staleAfterSeconds,
  });
}

function autoPrettyModelTitle(rawIdOrName: string): string {
  const trimmed = rawIdOrName.trim();
  const geminiMatch = trimmed.match(/^gemini[\s_-]*([4-9](?:\.\d+)?)[\s_-]+([a-z][a-z0-9]*?)(?:[\s_-]+(trial|preview|exp))?$/i);
  if (geminiMatch) {
    const ver = geminiMatch[1]!;
    const code = geminiMatch[2]!.charAt(0).toUpperCase() + geminiMatch[2]!.slice(1).toLowerCase();
    return `Gemini ${ver} ${code}`;
  }
  return trimmed;
}

export function normalizeBaseModelKey(rawId: string): string {
  let baseKey = rawId.trim().toLowerCase();
  while (/-(?:extra-high|extra-low|low|medium|high|xhigh|extra|minimal|max|thinking|trial|preview|exp|disabled|tiered|latest)$/i.test(baseKey)) {
    baseKey = baseKey.replace(/-(?:extra-high|extra-low|low|medium|high|xhigh|extra|minimal|max|thinking|trial|preview|exp|disabled|tiered|latest)$/i, '');
  }
  return baseKey
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * 构建所有独立配额池列表（以官方 RetrieveUserQuotaSummary.groups[] 为单一事实来源）：
 * - 官方非核心配额分组（argon / carbon / 任意未知 'other' 分组）自动映射为独立配额池并保留全部非禁用窗口；
 * - 存在权威 groups[] 时，不从孤立/陈旧/内部/编排器模型凭空捏造独立池（仅接受带显式非核心 quota_bucket_name 的新鲜用户模型）；
 * - groups[] 为空时保留历史降级兼容，同时严格排除编排器、内部、已废弃、非对话专用及陈旧僵尸模型。
 */
export function buildStandaloneModels(
  models: NormalizedModel[],
  groups: NormalizedGroup[],
  familyWindows: FamilyWindows,
  nowMs: number,
  argonStatus?: ArgonStatus,
  carbonStatus?: ArgonStatus,
  subscriptionTier?: string | null,
  staleAfterSeconds: number = 900,
): StandaloneModelStatus[] {
  const resolvedArgon = argonStatus ?? buildArgonStatus(models, groups, familyWindows, nowMs, subscriptionTier, staleAfterSeconds);
  const resolvedCarbon = carbonStatus ?? buildCarbonStatus(models, groups, familyWindows, nowMs, subscriptionTier, staleAfterSeconds);

  const list: StandaloneModelStatus[] = [];
  const hasAuthoritativeGroups = groups.length > 0;
  const activeGroupForFamily = (family: 'argon' | 'carbon'): NormalizedGroup | undefined =>
    groups.find(g => g.family === family && !isGroupAllDisabled(g));
  const hasFreshModelForFamily = (family: 'argon' | 'carbon'): boolean =>
    models.some(m =>
      (family === 'argon' ? (m.is_argon || m.family === 'argon') : (m.is_carbon || m.family === 'carbon'))
      && !isExcludedFromStandaloneModelPool(m)
      && !m.stale && m.quota_source !== 'carried');

  if (resolvedArgon.mode === 'standalone') {
    const argonGroup = activeGroupForFamily('argon');
    if (argonGroup || !hasAuthoritativeGroups || hasFreshModelForFamily('argon')) {
      const argonWindows = argonGroup ? extractGroupWindows(argonGroup, nowMs, staleAfterSeconds) : undefined;
      list.push({
        key: 'argon',
        displayName: argonGroup?.display_name ? autoPrettyModelTitle(argonGroup.display_name) : 'Gemini 4 Argon',
        ...(argonGroup?.description ? { description: argonGroup.description } : {}),
        ...(argonWindows && argonWindows.length > 0 ? { windows: argonWindows } : {}),
        ...(argonGroup ? { fromOfficialGroup: true, ...(argonGroup.group_id ? { groupId: argonGroup.group_id } : {}) } : {}),
        ...resolvedArgon,
      });
    }
  }
  if (resolvedCarbon.mode === 'standalone') {
    const carbonGroup = activeGroupForFamily('carbon');
    if (carbonGroup || !hasAuthoritativeGroups || hasFreshModelForFamily('carbon')) {
      const carbonWindows = carbonGroup ? extractGroupWindows(carbonGroup, nowMs, staleAfterSeconds) : undefined;
      list.push({
        key: 'carbon',
        displayName: carbonGroup?.display_name ? autoPrettyModelTitle(carbonGroup.display_name) : 'Gemini 4 Carbon',
        ...(carbonGroup?.description ? { description: carbonGroup.description } : {}),
        ...(carbonWindows && carbonWindows.length > 0 ? { windows: carbonWindows } : {}),
        ...(carbonGroup ? { fromOfficialGroup: true, ...(carbonGroup.group_id ? { groupId: carbonGroup.group_id } : {}) } : {}),
        ...resolvedCarbon,
      });
    }
  }

  const seenKeys = new Set<string>(['argon', 'carbon', 'gemini-4-argon', 'gemini-4-carbon']);
  const officialGroupNames = new Set<string>();
  for (const group of groups) {
    if (group.display_name) officialGroupNames.add(group.display_name.trim().toLowerCase());
    if (group.group_id) officialGroupNames.add(group.group_id.trim().toLowerCase());
    for (const bucket of group.buckets) {
      if (bucket.bucket_id) officialGroupNames.add(bucket.bucket_id.trim().toLowerCase());
      if (bucket.display_name) officialGroupNames.add(bucket.display_name.trim().toLowerCase());
    }
  }

  // 1. 官方非核心 QuotaSummaryGroup（family === 'other'）自动投影为独立多窗口配额池
  for (const group of groups) {
    if (group.family !== 'other') continue;
    if (isOrchestratorMetaModel(group.group_id, group.display_name)) continue;
    if (isGroupAllDisabled(group)) continue;
    const rawName = (group.display_name || group.group_id || '')
      .replace(/(?:[\s_-]+(?:weekly|daily|5h|five[\s_-]*hour|limit|quota))+$/i, '')
      .trim();
    if (!rawName) continue;
    const normKey = rawName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    if (!normKey || seenKeys.has(normKey)) continue;
    seenKeys.add(normKey);

    const memberLabels = extractGroupMemberLabels(group.description);
    const memberKeySet = new Set(memberLabels.map(normalizeGroupMemberKey).filter(Boolean));
    for (const mk of memberKeySet) seenKeys.add(mk);

    const allWindows = extractGroupWindows(group, nowMs, staleAfterSeconds);
    const groupWindowPair = {
      fiveHour: allWindows.find(w => w.period === '5h')?.status ?? null,
      weekly: allWindows.find(w => w.period === 'weekly')?.status ?? null,
    };

    const rawNameLower = rawName.toLowerCase();
    const groupDisplayLower = (group.display_name || '').trim().toLowerCase();
    const matchingModels = models.filter(m => {
      if (m.is_internal === true || m.deprecated === true || m.non_chat_specialized === true) return false;
      if (isOrchestratorMetaModel(m.model_id || m.name, m.display_name)) return false;
      if (memberKeySet.size > 0) {
        for (const raw of [m.model_id, m.name, m.display_name]) {
          if (raw && memberKeySet.has(normalizeGroupMemberKey(raw))) return true;
        }
      }
      if (m.quota_bucket_name && (m.quota_bucket_name.trim().toLowerCase() === groupDisplayLower || m.quota_bucket_name.trim().toLowerCase() === rawNameLower)) {
        return true;
      }
      return m.family === 'other' && (
        (m.display_name || '').toLowerCase().includes(rawNameLower)
        || m.model_id.toLowerCase().includes(normKey)
      );
    });
    const hasFreshKnownBucket = allWindows.some(w => w.status.known && !w.status.stale);
    if (matchingModels.length > 0 && matchingModels.every(m => m.disabled === true) && !hasFreshKnownBucket) continue;

    const displayName = autoPrettyModelTitle(rawName);
    const status = buildStandaloneFamilyStatus(matchingModels, groupWindowPair, nowMs, {
      shortLabel: displayName,
      fullLabel: displayName,
      allWindows,
    });
    list.push({
      key: normKey,
      displayName,
      ...(group.description ? { description: group.description } : {}),
      windows: allWindows,
      fromOfficialGroup: true,
      ...(group.group_id ? { groupId: group.group_id } : {}),
      ...status,
    });
  }

  // 2. 模型级回退（严格门禁：有权威 groups[] 时仅接受带显式非核心 quota_bucket_name 的新鲜用户模型）
  const hasFreshModels = models.some(m => !m.stale && m.quota_source !== 'carried');
  const extraByBaseKey = new Map<string, { displayName: string; items: NormalizedModel[] }>();
  for (const model of models) {
    if (model.is_argon || model.family === 'argon' || model.is_carbon || model.family === 'carbon') continue;
    if (isExcludedFromStandaloneModelPool(model)) continue;

    const rawBucket = typeof model.quota_bucket_name === 'string' ? model.quota_bucket_name.trim() : '';
    const hasExplicitNonCoreBucket = Boolean(
      rawBucket
      && matchPoolByBucketName(rawBucket, groups) === null
      && !officialGroupNames.has(rawBucket.toLowerCase())
    );

    if (hasAuthoritativeGroups) {
      // 有权威 groups[] 时绝不从 carried/stale 或无显式非核心 quota_bucket_name 的孤立模型凭空造池。
      if (model.stale || model.own_stale || model.quota_source === 'carried') continue;
      if (!hasExplicitNonCoreBucket) continue;
      if (findGroupForModelByDescription(model, groups) !== null) continue;
    } else {
      // 无 groups[] 时的旧降级路径：只接受 family === 'other' 或带显式非核心 quota_bucket_name 的用户模型，
      // 且存在新鲜模型时绝不把 carried/stale 僵尸模型抬成独立池。
      if (hasFreshModels && (model.stale || model.quota_source === 'carried')) continue;
      if (model.family !== 'other' && !hasExplicitNonCoreBucket) continue;
    }

    const rawId = (model.model_id || model.name || '').trim();
    if (!rawId) continue;
    const baseKey = normalizeBaseModelKey(rawId);
    if (!baseKey || seenKeys.has(baseKey)) continue;
    const displayName = model.display_name
      ? model.display_name
        .replace(/\s*\((?:Extra\s+High|Extra\s+Low|Low|Medium|High|XHigh|Extra|Minimal|Max|Thinking)\)\s*$/i, '')
        .replace(/\s+(?:Trial|Preview|Exp|Extra\s+High|Extra\s+Low|Low|Medium|High|XHigh|Extra|Minimal|Max|Thinking)$/i, '')
        .trim()
      : autoPrettyModelTitle(baseKey);
    const existing = extraByBaseKey.get(baseKey);
    if (existing) {
      existing.items.push(model);
    } else {
      extraByBaseKey.set(baseKey, { displayName, items: [model] });
    }
  }

  for (const [baseKey, entry] of extraByBaseKey.entries()) {
    if (seenKeys.has(baseKey)) continue;
    if (entry.items.length > 0 && entry.items.every(m => matchModelToSharedPool(m, familyWindows, groups, subscriptionTier, models) !== null)) continue;
    seenKeys.add(baseKey);
    const status = buildStandaloneFamilyStatus(
      entry.items,
      { fiveHour: null, weekly: null },
      nowMs,
      {
        shortLabel: entry.displayName,
        fullLabel: entry.displayName,
      },
    );
    list.push({ key: baseKey, displayName: entry.displayName, ...status });
  }

  return list;
}

interface RawIndependentBucket {
  modelId: string;
  displayName?: unknown;
  remainingFraction: unknown;
  resetTime?: unknown;
}

function isRawIndependentBucket(value: unknown): value is RawIndependentBucket {
  return Boolean(value && typeof value === 'object' && typeof (value as Record<string, unknown>).modelId === 'string');
}

/** Independent quota endpoint buckets are metering evidence, not model-list defaults. */
export function normalizeIndependentArgonQuota(
  payload: unknown,
  observedAt: number,
  options?: { allowedModelIds?: ReadonlySet<string> }
): NormalizedModel[] {
  const allowedNormalized = options?.allowedModelIds && options.allowedModelIds.size > 0
    ? new Set(
        Array.from(options.allowedModelIds)
          .flatMap(id => {
            const raw = id.trim().toLowerCase();
            const base = normalizeBaseModelKey(id).toLowerCase();
            return [raw, base];
          })
          .filter(Boolean)
      )
    : null;
  const rawBuckets = payload && typeof payload === 'object' && Array.isArray((payload as Record<string, unknown>).buckets)
    ? (payload as Record<string, unknown>).buckets as unknown[]
    : [];
  const rows = rawBuckets.filter((b): b is RawIndependentBucket => {
    if (!isRawIndependentBucket(b) || normalizeFraction(b.remainingFraction) === null) return false;
    if (isOrchestratorMetaModel(b.modelId, b.displayName)) return false;
    const rawId = b.modelId.trim().toLowerCase();
    const baseKey = normalizeBaseModelKey(b.modelId).toLowerCase();
    if (allowedNormalized && (allowedNormalized.has(rawId) || allowedNormalized.has(baseKey))) {
      return true;
    }
    const family = classifyFamily({ modelId: b.modelId, displayName: b.displayName });
    return family !== 'gemini' && family !== 'claude';
  });
  return normalizeCloudModels(
    {
      models: Object.fromEntries(
        rows.map(b => [
          b.modelId,
          {
            displayName: b.displayName ?? b.modelId,
            quotaInfo: { remainingFraction: b.remainingFraction, resetTime: b.resetTime },
          },
        ])
      ),
    },
    observedAt
  );
}
