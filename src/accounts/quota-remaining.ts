/**
 * 配额融合、等效监测模型解析、剩余额度计算与套餐权重排序。
 */

import type {
  ArgonStatus,
  NormalizedGroup,
  QuotaSource,
  WindowStatus,
} from './quota-types.js';
import {
  classifyFamily,
  extractStandaloneGeminiCodename,
  isOrchestratorMetaModel,
  normalizeCloudGroups,
  normalizeCloudModels,
  normalizeStoredGroups,
  resolveModelsWithGroupDescriptions,
} from './quota-normalize.js';
import {
  applyFamilyWindows,
  familyWindowsFromGroups,
  mergeGroupSets,
  mergeModelCatalogues,
} from './quota-merge.js';
import {
  matchModelToSharedPool,
  normalizeBaseModelKey,
} from './quota-standalone.js';
import type {
  Account,
  AccountSummary,
  QuotaData,
} from './types.js';
import {
  groupToQuotaGroup,
  modelQuotaFromNormalized,
  normalizedModelFromStored,
} from './quota-errors.js';
import {
  buildAccountQuotaOverview,
  resolveStandaloneBrands,
} from './quota-overview.js';

export function fuseQuotaData(fetchAvailableModelsData: unknown, quotaSummaryData?: unknown): QuotaData {
  const observedAt = Math.floor(Date.now() / 1000);
  const groups = mergeGroupSets([normalizeCloudGroups(quotaSummaryData ?? {}, observedAt)]);
  const models = resolveModelsWithGroupDescriptions(
    mergeModelCatalogues([normalizeCloudModels(fetchAvailableModelsData ?? {}, observedAt)]),
    groups,
  );
  const windows = familyWindowsFromGroups(groups, Date.now());
  const applied = applyFamilyWindows(models, windows);
  const forwarding: Record<string, string> = {};
  const modelsRoot = fetchAvailableModelsData && typeof fetchAvailableModelsData === 'object'
    ? fetchAvailableModelsData as Record<string, unknown>
    : null;
  const deprecated = modelsRoot?.deprecatedModelIds;
  if (deprecated && typeof deprecated === 'object' && !Array.isArray(deprecated)) {
    for (const [oldId, info] of Object.entries(deprecated as Record<string, unknown>)) {
      const infoRec = info && typeof info === 'object' ? info as Record<string, unknown> : null;
      if (infoRec?.newModelId) forwarding[oldId] = String(infoRec.newModelId);
    }
  }
  return {
    models: applied.map(modelQuotaFromNormalized),
    last_updated: observedAt,
    is_forbidden: false,
    model_forwarding_rules: forwarding,
    quota_groups: groups.map(groupToQuotaGroup),
    source: 'cloud',
    refresh_state: {
      complete: models.length > 0,
      endpointsAttempted: ['fuseQuota'],
      endpointsSucceeded: ['fuseQuota'],
      missingFamilies: [],
      missingWindows: [],
      carriedGroups: 0,
      refreshedAt: observedAt,
    },
  };
}

export function findMatchingModels<T extends { name: string; model_id?: string; display_name?: string | null }>(models: T[], target: string): T[] {
  const trimmed = target.trim().toLowerCase();
  if (!trimmed) return [];
  const exact = models.filter(item =>
    (item.model_id ?? item.name).toLowerCase() === trimmed
    || (item.display_name ?? '').toLowerCase() === trimmed);
  if (exact.length > 0) return exact;
  const targetBase = normalizeBaseModelKey(trimmed);
  if (targetBase) {
    const byBase = models.filter(item => normalizeBaseModelKey(item.model_id ?? item.name) === targetBase);
    if (byBase.length > 0) return byBase;
  }
  const targetCodename = extractStandaloneGeminiCodename(trimmed)
    ?? (/^[a-z][a-z0-9]{2,24}$/.test(trimmed) && !['all', 'gemini', 'claude', 'gpt', 'openai', '3p', 'gemini_all'].includes(trimmed) ? trimmed : null);
  if (!targetCodename) return [];
  return models.filter(item => {
    const itemText = `${item.model_id ?? item.name} ${item.display_name ?? ''}`;
    return extractStandaloneGeminiCodename(itemText) === targetCodename;
  });
}

export function normalizedGroupsFromQuota(quota: QuotaData | null | undefined, nowSec: number): NormalizedGroup[] {
  if (!quota || !Array.isArray(quota.quota_groups)) return [];
  const sourceDefault: QuotaSource = quota.source === 'live' ? 'live' : 'cloud';
  try {
    return normalizeStoredGroups(quota.quota_groups, quota.last_updated ?? nowSec, sourceDefault);
  } catch {
    return [];
  }
}

/**
 * 根据当前正在使用的账号套餐与可用配额结构，将用户配置的监测范围安全解析为当前账号的等效有效监测范围。
 * 不改动持久化配置本身，仅避免切到 Ultra / Free 套餐后因独立模型已并入共享池或无权限而导致推荐静默失效。
 */
export function resolveEffectiveMonitoredModel(account: Account | { quota?: QuotaData | null }, monitoredModel = 'all'): string {
  const trimmed = monitoredModel.trim().toLowerCase();
  if (!trimmed || trimmed === 'all') return 'all';
  if (trimmed === 'gemini' || trimmed === 'claude' || trimmed === '3p' || trimmed === 'claude/gpt') {
    return monitoredModel;
  }
  if (!account.quota) return monitoredModel;

  const overview = buildAccountQuotaOverview(account);
  const hasGeminiCore = overview.models.some(m => m.family === 'gemini' && m.disabled !== true && !m.stale)
    || overview.familyWindows.gemini.fiveHour !== null
    || Boolean(overview.familyWindows.gemini.daily)
    || overview.familyWindows.gemini.weekly !== null;
  const hasClaudeCore = overview.models.some(m => m.family === 'claude' && m.disabled !== true && !m.stale)
    || overview.familyWindows.claude.fiveHour !== null
    || Boolean(overview.familyWindows.claude.daily)
    || overview.familyWindows.claude.weekly !== null;
  if (!hasGeminiCore && !hasClaudeCore) return monitoredModel;

  if (
    trimmed === 'gemini_all'
    || trimmed === 'gemini 全系模型'
    || trimmed === 'all gemini models'
    || trimmed === 'gemini 全系（含 argon）'
    || trimmed === 'all gemini (incl. argon)'
  ) {
    if (!hasGeminiCore) return monitoredModel;
    const hasStandaloneGemini =
      (overview.argonStatus.mode === 'standalone' && overview.argonStatus.availability === 'available')
      || (overview.carbonStatus.mode === 'standalone' && overview.carbonStatus.availability === 'available')
      || (overview.standaloneModels ?? []).some(m =>
        m.availability === 'available'
        && (resolveStandaloneBrands(m.key, m.displayName).includes('gemini')
          || m.key.toLowerCase().includes('gemini')
          || m.displayName.toLowerCase().includes('gemini')));
    return hasStandaloneGemini ? 'gemini_all' : 'gemini';
  }

  if (trimmed === 'argon' || trimmed === 'gemini 4 argon' || trimmed === 'gemini-4-argon') {
    if (!hasGeminiCore) return monitoredModel;
    if (overview.argonStatus.mode === 'unified') {
      return overview.argonStatus.pooledInFamily ?? 'gemini';
    }
    if (overview.argonStatus.availability === 'disabled') {
      return 'gemini';
    }
    return monitoredModel;
  }

  if (trimmed === 'carbon' || trimmed === 'gemini 4 carbon' || trimmed === 'gemini-4-carbon') {
    if (!hasGeminiCore) return monitoredModel;
    if (overview.carbonStatus.mode === 'unified') {
      return overview.carbonStatus.pooledInFamily ?? 'gemini';
    }
    if (overview.carbonStatus.availability === 'disabled') {
      return 'gemini';
    }
    return monitoredModel;
  }

  // 动态新独立模型跨套餐兼容：可用独立项保留，已并入共享池则映射至对应共享池，缺失/禁用则按品牌兜底。
  const standalone = (overview.standaloneModels ?? []).find(item =>
    item.key.toLowerCase() === trimmed || item.displayName.toLowerCase() === trimmed);
  if (standalone) {
    if (standalone.availability === 'available') return monitoredModel;
  } else {
    const matchedModels = findMatchingModels(overview.models, trimmed);
    const activeMatches = matchedModels.filter(m => m.disabled !== true && !m.stale);
    if (activeMatches.length > 0) {
      const nowSec = Math.floor(Date.now() / 1000);
      const sourceDefault: QuotaSource = account.quota?.source === 'live' ? 'live' : 'cloud';
      const groups = normalizedGroupsFromQuota(account.quota, nowSec);
      const normalizedAll = overview.models.map(item => normalizedModelFromStored(item, sourceDefault));
      const poolMatches = activeMatches.map(m =>
        matchModelToSharedPool(normalizedModelFromStored(m, sourceDefault), overview.familyWindows, groups, account.quota?.subscription_tier, normalizedAll));
      if (poolMatches.every((p): p is NonNullable<typeof p> => p !== null)) {
        return poolMatches[0]!.family;
      }
      return monitoredModel;
    }
  }

  const brands = resolveStandaloneBrands(trimmed, trimmed);
  const classified = classifyFamily({ modelId: trimmed, displayName: trimmed });
  if ((brands.includes('gemini') || classified === 'gemini') && hasGeminiCore) return 'gemini';
  if ((brands.includes('claude') || brands.includes('openai') || classified === 'claude') && hasClaudeCore) return 'claude';
  return hasGeminiCore || hasClaudeCore ? 'all' : monitoredModel;
}

export function computeAccountRemaining(
  account: Account,
  monitoredModel = 'all',
  options?: { staleAfterSeconds?: number; nowMs?: number },
): number | null {
  if (account.disabled || account.validation_blocked || account.quota?.is_forbidden) return null;
  const quota = account.quota;
  if (!quota || !Array.isArray(quota.models)) return null;

  const overview = buildAccountQuotaOverview(account, options);
  const nowSec = (options?.nowMs ?? Date.now()) / 1000;
  const FRESH_SECONDS = typeof options?.staleAfterSeconds === 'number' && options.staleAfterSeconds > 0 ? options.staleAfterSeconds : 900;

  const freshFraction = (status: WindowStatus | null | undefined): number | null => {
    if (!status?.known || status.stale || status.remaining === null) return null;
    if (typeof status.observedAt === 'number' && nowSec - status.observedAt > FRESH_SECONDS) return null;
    return status.remaining;
  };
  const familyValues = (family: 'gemini' | 'claude'): number[] => {
    const windows = overview.familyWindows[family];
    const own = overview.models.filter(model => model.family === family
      && model.disabled !== true
      && model.is_internal !== true
      && model.deprecated !== true
      && model.non_chat_specialized !== true
      && !isOrchestratorMetaModel(model.model_id ?? model.name, model.display_name)
      && !(model.quota_bucket_name && classifyFamily({ groupName: model.quota_bucket_name, bucketId: model.quota_bucket_name }) === 'other')
      && model.stale !== true && model.own_stale !== true && model.own_percentage_known === true
      && typeof model.own_percentage === 'number').map(model => model.own_percentage! / 100);
    return [freshFraction(windows.fiveHour), freshFraction(windows.daily), freshFraction(windows.weekly), ...own]
      .filter((value): value is number => value !== null);
  };
  const bounded = (fraction: number): number => Math.max(0, Math.min(100, Math.round(fraction * 100)));
  const modelsOfFamily = (family: 'gemini' | 'claude') => overview.models.filter(model => (model.family ?? classifyFamily({ modelId: model.name, displayName: model.display_name })) === family);
  const familyHasKnownModel = (family: 'gemini' | 'claude') => modelsOfFamily(family).some(model => model.effective_known === true && model.stale !== true);

  const trimmed = monitoredModel.trim().toLowerCase();
  const isArgonTarget = trimmed === 'argon' || trimmed === 'gemini 4 argon' || trimmed === 'gemini-4-argon';
  const isCarbonTarget = trimmed === 'carbon' || trimmed === 'gemini 4 carbon' || trimmed === 'gemini-4-carbon';
  const isClaudeTarget = trimmed === 'claude' || trimmed === '3p' || trimmed === 'claude/gpt' || trimmed === 'gpt';
  const isGeminiTarget = trimmed === 'gemini';
  const isGeminiAllTarget =
    trimmed === 'gemini_all'
    || trimmed === 'gemini 全系模型'
    || trimmed === 'all gemini models'
    || trimmed === 'gemini 全系（含 argon）'
    || trimmed === 'all gemini (incl. argon)';
  const isAllTarget = !trimmed || trimmed === 'all';

  const resolveStandaloneRemaining = (status: ArgonStatus): number | null => {
    if (status.mode === 'disabled') return null;
    if (status.mode === 'unified' && status.pooledInFamily) {
      const poolValues = familyValues(status.pooledInFamily);
      if (poolValues.length > 0) return bounded(Math.min(...poolValues));
    }
    if (status.availability !== 'available') return null;
    if (status.quotaState !== 'known' || status.remaining === null) return null;
    if (typeof status.observedAt === 'number' && nowSec - status.observedAt > FRESH_SECONDS) return null;
    return bounded(status.remaining);
  };

  // 具体模型或动态新增独立模型：优先匹配 standaloneModels，其次使用规范化后的 effective（= min(own, 相关 family 新鲜窗口)）
  if (!isArgonTarget && !isCarbonTarget && !isClaudeTarget && !isGeminiTarget && !isGeminiAllTarget && !isAllTarget) {
    const standalone = (overview.standaloneModels ?? []).find(item =>
      item.key.toLowerCase() === trimmed || item.displayName.toLowerCase() === trimmed);
    if (standalone) {
      if (standalone.mode === 'disabled' || standalone.availability !== 'available') return null;
      if (standalone.quotaState !== 'known' || standalone.remaining === null) return null;
      if (typeof standalone.observedAt === 'number' && nowSec - standalone.observedAt > FRESH_SECONDS) return null;
      return bounded(standalone.remaining);
    }
    const matchedModels = findMatchingModels(overview.models, trimmed);
    const model = matchedModels.find(m => m.disabled !== true && m.stale !== true) ?? matchedModels[0];
    if (model) {
      if (model.disabled === true || model.stale === true) return null;
      const modelFamily = model.family ?? classifyFamily({ modelId: model.name, displayName: model.display_name });
      let pooledFamily = (model.is_argon || modelFamily === 'argon') && overview.argonStatus.mode === 'unified'
        ? overview.argonStatus.pooledInFamily
        : (model.is_carbon || modelFamily === 'carbon') && overview.carbonStatus.mode === 'unified'
          ? overview.carbonStatus.pooledInFamily
          : null;
      if (!pooledFamily && modelFamily === 'other') {
        const sourceDefault: QuotaSource = account.quota?.source === 'live' ? 'live' : 'cloud';
        const groups = normalizedGroupsFromQuota(account.quota, Math.floor(nowSec));
        const normalizedAll = overview.models.map(item => normalizedModelFromStored(item, sourceDefault));
        pooledFamily = matchModelToSharedPool(
          normalizedModelFromStored(model, sourceDefault),
          overview.familyWindows,
          groups,
          account.quota?.subscription_tier,
          normalizedAll,
        )?.family ?? null;
      }
      if (pooledFamily) {
        const poolValues = familyValues(pooledFamily);
        if (model.effective_known === true && typeof model.effective_percentage === 'number') {
          const observed = [model.family_5h, model.family_weekly].filter(status => status?.known && !status.stale).map(status => status!.observedAt).find(value => typeof value === 'number') ?? (!model.own_stale ? model.own_observed_at : null);
          if (typeof observed !== 'number' || nowSec - observed <= FRESH_SECONDS) {
            poolValues.push(model.effective_percentage / 100);
          }
        }
        return poolValues.length > 0 ? bounded(Math.min(...poolValues)) : null;
      }
      if (model.effective_known !== true || typeof model.effective_percentage !== 'number') return null;
      const observed = [model.family_5h, model.family_weekly].filter(status => status?.known && !status.stale).map(status => status!.observedAt).find(value => typeof value === 'number') ?? (!model.own_stale ? model.own_observed_at : null);
      if (typeof observed === 'number' && nowSec - observed > FRESH_SECONDS) return null;
      return bounded((model.effective_percentage ?? 0) / 100);
    }
    return null;
  }

  if (isArgonTarget) {
    // 未知/禁用不是“0%”，但也不能作为可切换依据；unified 模式解析到其共享池。
    return resolveStandaloneRemaining(overview.argonStatus);
  }

  if (isCarbonTarget) {
    return resolveStandaloneRemaining(overview.carbonStatus);
  }

  if (isGeminiAllTarget) {
    const values: number[] = [];
    if (familyHasKnownModel('gemini')) {
      values.push(...familyValues('gemini'));
    }
    for (const status of [overview.argonStatus, overview.carbonStatus]) {
      if (
        status.availability === 'available' &&
        status.quotaState === 'known' &&
        status.remaining !== null &&
        (typeof status.observedAt !== 'number' || nowSec - status.observedAt <= FRESH_SECONDS)
      ) {
        values.push(status.remaining);
      }
    }
    for (const extra of overview.standaloneModels ?? []) {
      const keyLower = extra.key.toLowerCase();
      if (keyLower === 'argon' || keyLower === 'carbon') continue;
      const nameLower = extra.displayName.toLowerCase();
      if (
        !resolveStandaloneBrands(extra.key, extra.displayName).includes('gemini') &&
        !keyLower.includes('gemini') &&
        !nameLower.includes('gemini')
      ) continue;
      if (
        extra.availability === 'available' &&
        extra.quotaState === 'known' &&
        extra.remaining !== null &&
        (typeof extra.observedAt !== 'number' || nowSec - extra.observedAt <= FRESH_SECONDS)
      ) {
        values.push(extra.remaining);
      }
    }
    if (values.length === 0) return null;
    if (values.some(value => value <= 0)) return 0;
    return bounded(Math.min(...values));
  }
  if (isGeminiTarget) {
    if (!familyHasKnownModel('gemini')) return null;
    const values = familyValues('gemini');
    return values.length > 0 ? bounded(Math.min(...values)) : null;
  }
  if (isClaudeTarget) {
    if (!familyHasKnownModel('claude')) return null;
    const values = familyValues('claude');
    return values.length > 0 ? bounded(Math.min(...values)) : null;
  }

  // all：优先统计核心主力模型家族（Gemini + Claude/GPT），避免实验性 Argon / Carbon 单项偏低把主力充裕账号误判为耗尽；
  // 仅当账号没有任何已知 Gemini/Claude 模型记录时才回退参考 Argon / Carbon。
  const gemini = familyHasKnownModel('gemini') ? familyValues('gemini') : [];
  const claude = familyHasKnownModel('claude') ? familyValues('claude') : [];
  const argonStatus = overview.argonStatus;
  const argonFresh = argonStatus.availability === 'available'
    && argonStatus.quotaState === 'known'
    && argonStatus.remaining !== null
    && (typeof argonStatus.observedAt === 'number' ? nowSec - argonStatus.observedAt <= FRESH_SECONDS : true)
    ? [argonStatus.remaining]
    : [];
  const carbonStatus = overview.carbonStatus;
  const carbonFresh = carbonStatus.availability === 'available'
    && carbonStatus.quotaState === 'known'
    && carbonStatus.remaining !== null
    && (typeof carbonStatus.observedAt === 'number' ? nowSec - carbonStatus.observedAt <= FRESH_SECONDS : true)
    ? [carbonStatus.remaining]
    : [];
  const core = [...gemini, ...claude];
  const all = core.length > 0 ? core : [...argonFresh, ...carbonFresh];
  if (all.length === 0) return null;
  if (all.some(value => value <= 0)) return 0;
  return bounded(Math.min(...all));
}

export function subscriptionTierRank(account: Account | AccountSummary | null | undefined): number {
  if (!account) return 0;
  const raw = String(account.quota?.subscription_tier ?? '').toUpperCase();
  const normalized = raw.replace(/[_-]+/g, ' ');
  if (raw.includes('ULTRA') || raw.includes('ENTERPRISE')) return 5;
  if (raw.includes('TEAM') || raw.includes('BUSINESS') || raw.includes('WORKSPACE')) return 4;
  if (/\bPRO\b/.test(normalized) || normalized.includes('AI PREMIUM')) return 3;
  if (raw.includes('PLUS')) return 2.5;
  if (raw.includes('FREE') || raw.includes('STARTER') || raw.includes('TRIAL')) return 1;
  return 2;
}
