/**
 * 多端点分组合并、模型目录合并、carryover 与 family 窗口计算。
 */

import type {
  Family,
  FamilyWindows,
  GroupWindowEntry,
  NormalizedBucket,
  NormalizedGroup,
  NormalizedModel,
  QuotaSource,
  StaleGroup,
  WindowKind,
  WindowStatus,
} from './quota-types.js';
import {
  classifyFamily,
  extractGroupMemberLabels,
  formatCountdown,
  isExcludedFromStandaloneModelPool,
  isOrchestratorMetaModel,
  normalizeGroupMemberKey,
} from './quota-normalize.js';

/**
 * 多端点分组合并（输入按优先级从高到低）。键 = family + window（当 family === 'other' 时按 display_name 区分独立组）；
 * 高优先级有效值不被覆盖，低优先级只补缺项。
 */
export function mergeGroupSets(groupSets: NormalizedGroup[][]): NormalizedGroup[] {
  interface BucketAcc { bucket: NormalizedBucket; priority: number }
  const bucketAccByGroup = new Map<string, Map<string, BucketAcc>>();
  const groupMeta = new Map<string, { groupId?: string; family: Family; name: string; description?: string; priority: number; observedAt: number | null }>();
  const groupOrder: string[] = [];
  groupSets.forEach((groups, priority) => {
    for (const group of groups) {
      const groupKey = group.family === 'other'
        ? `other:${(group.display_name || group.group_id || 'other').toLowerCase()}`
        : group.family;
      if (!groupOrder.includes(groupKey)) groupOrder.push(groupKey);
      const current = groupMeta.get(groupKey);
      if (!current || priority < current.priority) {
        groupMeta.set(groupKey, { groupId: group.group_id, family: group.family, name: group.display_name, description: group.description, priority, observedAt: group.observed_at });
      } else {
        if (!current.description && group.description) current.description = group.description;
        if (!current.groupId && group.group_id) current.groupId = group.group_id;
      }
      let groupBuckets = bucketAccByGroup.get(groupKey);
      if (!groupBuckets) {
        groupBuckets = new Map<string, BucketAcc>();
        bucketAccByGroup.set(groupKey, groupBuckets);
      }
      for (const bucket of group.buckets) {
        const bucketSubKey = bucket.window !== 'unspecified'
          ? `win:${bucket.window}`
          : `id:${bucket.bucket_id || 'unspecified'}`;
        const existing = groupBuckets.get(bucketSubKey);
        const usable = bucket.disabled !== true && (bucket.remaining_fraction_known || bucket.reset_time !== null);
        if (!existing) {
          groupBuckets.set(bucketSubKey, { bucket: { ...bucket }, priority });
          continue;
        }
        // 高优先级优先（input index 0 > 1 > 2）；同优先级取更小/更保守的已知值；低优先级绝不覆盖已 known 的高优先级值。
        if (priority < existing.priority) {
          if (usable) groupBuckets.set(bucketSubKey, { bucket: { ...bucket }, priority });
          continue;
        }
        if (priority > existing.priority) {
          if ((existing.bucket.disabled === true || !existing.bucket.remaining_fraction_known) && usable) {
            groupBuckets.set(bucketSubKey, { bucket: { ...bucket }, priority });
          }
          continue;
        }
        if (existing.bucket.disabled !== true && existing.bucket.remaining_fraction_known && !usable) continue;
        if ((existing.bucket.disabled === true || !existing.bucket.remaining_fraction_known) && usable) {
          groupBuckets.set(bucketSubKey, { bucket: { ...bucket }, priority: existing.priority });
          continue;
        }
        if (
          existing.bucket.disabled !== true &&
          bucket.disabled !== true &&
          existing.bucket.remaining_fraction_known &&
          bucket.remaining_fraction_known &&
          bucket.remaining_fraction !== null &&
          existing.bucket.remaining_fraction !== null &&
          bucket.remaining_fraction < existing.bucket.remaining_fraction
        ) {
          groupBuckets.set(bucketSubKey, { bucket: { ...bucket }, priority: existing.priority });
        }
      }
    }
  });
  const result: NormalizedGroup[] = [];
  for (const groupKey of groupOrder) {
    const meta = groupMeta.get(groupKey);
    const buckets: NormalizedBucket[] = Array.from(
      bucketAccByGroup.get(groupKey)?.values() ?? [],
      entry => entry.bucket
    );
    if (buckets.length === 0 && !meta) continue;
    buckets.sort((a, b) => windowRank(a.window) - windowRank(b.window) || a.bucket_id.localeCompare(b.bucket_id));
    const observedAt = meta?.observedAt ?? buckets[0]?.observed_at ?? null;
    const source: QuotaSource = buckets[0]?.source ?? 'cloud';
    result.push({
      ...(meta?.groupId ? { group_id: meta.groupId } : {}),
      display_name: meta?.name ?? groupKey,
      description: meta?.description,
      family: meta?.family ?? 'other',
      observed_at: observedAt,
      buckets,
      stale: false,
      source,
    });
  }
  return result;
}

function windowRank(window: WindowKind): number {
  if (window === '5h') return 0;
  if (window === 'daily') return 1;
  if (window === 'weekly') return 2;
  return 3;
}

function isGroupAbsorbedByFreshDescriptions(oldGroup: NormalizedGroup, freshGroups: NormalizedGroup[]): boolean {
  const candidates = new Set<string>();
  for (const raw of [oldGroup.display_name, oldGroup.group_id, oldGroup.family === 'argon' ? 'gemini-4-argon' : oldGroup.family === 'carbon' ? 'gemini-4-carbon' : '']) {
    if (!raw) continue;
    const norm = normalizeGroupMemberKey(raw);
    if (norm) candidates.add(norm);
  }
  if (candidates.size === 0) return false;
  for (const fg of freshGroups) {
    for (const label of extractGroupMemberLabels(fg.description)) {
      const normLabel = normalizeGroupMemberKey(label);
      if (normLabel && candidates.has(normLabel)) return true;
    }
  }
  return false;
}

/**
 * 语义 carryover：fresh 覆盖 previous 中同 family+window；previous 独有核心组（gemini/claude）及其桶以 stale 追加。
 * 当 freshGroups 已返回权威核心组（或新组 description 已吸收该模型）时，不再永久 carryover 已撤销/合并的非核心独立组。
 */
export function mergeGroupsWithPrevious(
  freshGroups: NormalizedGroup[],
  previousGroups: NormalizedGroup[],
  nowMs: number,
): { groups: NormalizedGroup[]; staleGroups: StaleGroup[] } {
  const result = freshGroups.map(group => ({
    ...group,
    buckets: group.buckets.map(bucket => ({ ...bucket, stale: false })),
  }));
  const staleGroups: StaleGroup[] = [];
  const hasFreshCoreGroups = freshGroups.some(g => g.family === 'gemini' || g.family === 'claude');
  for (const oldGroup of previousGroups) {
    const target = result.find(group =>
      group.family === oldGroup.family &&
      (group.family !== 'other'
        || (Boolean(group.group_id && oldGroup.group_id) && group.group_id === oldGroup.group_id)
        || group.display_name.toLowerCase() === oldGroup.display_name.toLowerCase())
    );
    if (!target) {
      if (isOrchestratorMetaModel(oldGroup.group_id, oldGroup.display_name)) continue;
      const isCoreGroup = oldGroup.family === 'gemini' || oldGroup.family === 'claude';
      if (!isCoreGroup && (hasFreshCoreGroups || isGroupAbsorbedByFreshDescriptions(oldGroup, freshGroups))) {
        continue;
      }
      staleGroups.push({ name: oldGroup.display_name, observed_at: oldGroup.observed_at ?? nowMs / 1000 });
      result.push({ ...oldGroup, stale: true, source: 'carried',
        buckets: oldGroup.buckets.map(bucket => ({ ...bucket, stale: true, source: 'carried' as const })) });
      continue;
    }
    for (const oldBucket of oldGroup.buckets) {
      if (oldBucket.disabled === true) continue;
      const exists = target.buckets.some(bucket => bucket.window === oldBucket.window && bucket.bucket_id === oldBucket.bucket_id)
        || target.buckets.some(bucket => bucket.window === oldBucket.window && bucket.window !== 'unspecified');
      if (exists) continue;
      const observedAt = oldBucket.observed_at ?? oldGroup.observed_at ?? Math.floor(nowMs / 1000);
      target.buckets.push({ ...oldBucket, stale: true, source: 'carried', observed_at: observedAt });
      staleGroups.push({ name: `${oldGroup.display_name} · ${oldBucket.bucket_id || oldBucket.window}`.trim(), observed_at: observedAt });
    }
  }
  for (const group of result) {
    group.buckets.sort((a, b) => windowRank(a.window) - windowRank(b.window) || a.bucket_id.localeCompare(b.bucket_id));
  }
  return { groups: result, staleGroups };
}

// ---------------------------------------------------------------------------
// 模型合并 / carryover
// ---------------------------------------------------------------------------

export function mergeModelCatalogues(catalogues: NormalizedModel[][]): NormalizedModel[] {
  const byId = new Map<string, { model: NormalizedModel; priority: number }>();
  const order: string[] = [];
  catalogues.forEach((models, priority) => {
    for (const model of models) {
      const key = (model.model_id || model.name).toLowerCase();
      if (!key) continue;
      const existing = byId.get(key);
      if (!existing) {
        byId.set(key, { model: { ...model }, priority });
        order.push(key);
        continue;
      }
      // 高优先级元数据优先，缺项用低优先级补；own quota 已知值优先。
      const merged = existing.model;
      if (!merged.display_name && model.display_name) merged.display_name = model.display_name;
      if (merged.disabled === null && model.disabled !== null) merged.disabled = model.disabled;
      if (!merged.model_or_alias && model.model_or_alias) merged.model_or_alias = model.model_or_alias;
      if (!merged.quota_bucket_name && model.quota_bucket_name) merged.quota_bucket_name = model.quota_bucket_name;
      if (!merged.model_provider && model.model_provider) merged.model_provider = model.model_provider;
      if (model.is_internal === true) merged.is_internal = true;
      if (model.deprecated === true) merged.deprecated = true;
      if (model.non_chat_specialized === true) merged.non_chat_specialized = true;
      if (merged.in_model_selector === undefined && model.in_model_selector !== undefined) merged.in_model_selector = model.in_model_selector;
      if (merged.max_tokens === undefined && model.max_tokens !== undefined) merged.max_tokens = model.max_tokens;
      if (merged.max_output_tokens === undefined && model.max_output_tokens !== undefined) merged.max_output_tokens = model.max_output_tokens;
      if (!merged.own_percentage_known && model.own_percentage_known) {
        merged.own_percentage = model.own_percentage;
        merged.own_percentage_known = true;
        merged.own_reset_time = model.own_reset_time;
        merged.own_observed_at = model.own_observed_at;
      }
      if (priority < existing.priority) existing.priority = priority;
    }
  });
  return order.map(key => byId.get(key)!.model);
}

export function mergeModelsWithPrevious(
  freshModels: NormalizedModel[],
  previousModels: NormalizedModel[],
): { models: NormalizedModel[]; carriedCount: number } {
  const result = freshModels.map(model => ({ ...model, stale: false }));
  // 本轮返回了有效模型目录时以 freshModels 为权威目录，不再把已下线/改名的历史模型永久 carryover。
  if (result.length > 0) {
    return { models: result, carriedCount: 0 };
  }
  const seen = new Set<string>();
  let carriedCount = 0;
  for (const old of previousModels) {
    if (
      old.is_internal === true
      || old.deprecated === true
      || old.non_chat_specialized === true
      || isOrchestratorMetaModel(old.model_id || old.name, old.display_name)
    ) {
      continue;
    }
    const key = (old.model_id || old.name).toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push({
      ...old,
      quota_source: 'carried',
      stale: true,
      own_stale: true,
      percentage: 0,
      percentage_known: false,
      effective_percentage: null,
      effective_known: false,
      reset_time: '',
      own_observed_at: old.own_observed_at ?? null,
    });
    carriedCount++;
  }
  return { models: result, carriedCount };
}

// ---------------------------------------------------------------------------
// family 窗口与 effective 计算
// ---------------------------------------------------------------------------

/** Model quota is independent of family periods; never infer a 5h window from its reset time. */
export function familyModelQuotaFromModels(models: NormalizedModel[]): Record<'gemini' | 'claude', WindowStatus | null> {
  const result: Record<'gemini' | 'claude', WindowStatus | null> = { gemini: null, claude: null };
  for (const family of ['gemini', 'claude'] as const) {
    const eligible = models.filter(model => model.family === family
      && !isExcludedFromStandaloneModelPool(model)
      && !(model.quota_bucket_name && classifyFamily({ groupName: model.quota_bucket_name, bucketId: model.quota_bucket_name }) === 'other')
      && model.own_percentage_known && model.own_percentage !== null
      && Number.isFinite(model.own_percentage) && model.own_percentage >= 0 && model.own_percentage <= 100);
    const fresh = eligible.filter(model => !model.own_stale);
    const pool = fresh.length ? fresh : eligible;
    const chosen = [...pool].sort((left, right) => left.own_percentage! - right.own_percentage!
      || (Date.parse(left.own_reset_time ?? '') || Infinity) - (Date.parse(right.own_reset_time ?? '') || Infinity)
      || left.name.localeCompare(right.name))[0];
    if (chosen) result[family] = {
      remaining: chosen.own_percentage! / 100, known: true, stale: chosen.own_stale,
      resetTime: chosen.own_reset_time, observedAt: chosen.own_observed_at, source: chosen.quota_source,
    };
  }
  return result;
}

export function resolveQuotaStaleSeconds(quotaRefreshMinutes?: number | null): number {
  const mins = typeof quotaRefreshMinutes === 'number' && Number.isFinite(quotaRefreshMinutes) ? Math.floor(quotaRefreshMinutes) : 0;
  return mins > 15 ? mins * 60 + 120 : 900;
}

export function isGroupAllDisabled(group: NormalizedGroup): boolean {
  return group.buckets.length > 0 && group.buckets.every(bucket => bucket.disabled === true);
}

/**
 * 从一个或多个官方 QuotaSummaryGroup 中提取全部非禁用窗口（保留 5h / daily / weekly / unspecified 及 resetTime）。
 */
export function extractGroupWindows(
  groupOrGroups: NormalizedGroup | NormalizedGroup[],
  nowMs: number,
  staleAfterSeconds: number = 900,
): GroupWindowEntry[] {
  const threshold = Number.isFinite(staleAfterSeconds) && staleAfterSeconds > 0 ? staleAfterSeconds : 900;
  const groups = Array.isArray(groupOrGroups) ? groupOrGroups : [groupOrGroups];
  const activeBuckets = groups
    .flatMap(group => group.buckets)
    .filter(bucket => bucket.disabled !== true)
    .map(bucket => ({
      ...bucket,
      stale: bucket.stale
        || (bucket.observed_at !== null && nowMs / 1000 - bucket.observed_at > threshold)
        || (bucket.reset_time !== null && Date.parse(bucket.reset_time) <= nowMs),
    }));

  const collapseBucketPool = (candidates: typeof activeBuckets): WindowStatus => {
    const fresh = candidates.filter(bucket => !bucket.stale && bucket.remaining_fraction_known);
    const pool = fresh.length > 0 ? fresh : candidates.filter(bucket => bucket.remaining_fraction_known);
    if (pool.length === 0) {
      const first = candidates[0]!;
      return {
        remaining: null,
        known: false,
        stale: candidates.every(bucket => bucket.stale),
        resetTime: first.reset_time,
        observedAt: first.observed_at,
        source: first.source,
      };
    }
    const chosen = pool.reduce((left, right) => (left.remaining_fraction! <= right.remaining_fraction! ? left : right));
    return {
      remaining: chosen.remaining_fraction,
      known: true,
      stale: chosen.stale,
      resetTime: chosen.reset_time,
      observedAt: chosen.observed_at,
      source: chosen.source,
    };
  };

  const entries: GroupWindowEntry[] = [];
  for (const period of ['5h', 'daily', 'weekly'] as const) {
    const candidates = activeBuckets.filter(bucket => bucket.window === period);
    if (candidates.length === 0) continue;
    entries.push({ id: period, period, status: collapseBucketPool(candidates) });
  }

  const unspecByKey = new Map<string, typeof activeBuckets>();
  for (const bucket of activeBuckets) {
    if (bucket.window !== 'unspecified') continue;
    const key = bucket.bucket_id || 'model';
    const existing = unspecByKey.get(key);
    if (existing) existing.push(bucket);
    else unspecByKey.set(key, [bucket]);
  }
  for (const [key, candidates] of unspecByKey.entries()) {
    entries.push({ id: key, period: 'unspecified', status: collapseBucketPool(candidates) });
  }

  entries.sort((a, b) => windowRank(a.period) - windowRank(b.period) || a.id.localeCompare(b.id));
  return entries;
}

export function familyWindowsFromGroups(
  groups: NormalizedGroup[],
  nowMs: number,
  staleAfterSeconds: number = 900,
): FamilyWindows {
  const threshold = Number.isFinite(staleAfterSeconds) && staleAfterSeconds > 0 ? staleAfterSeconds : 900;
  const windows: FamilyWindows = {
    gemini: { fiveHour: null, weekly: null },
    claude: { fiveHour: null, weekly: null },
    argon: { fiveHour: null, weekly: null },
    carbon: { fiveHour: null, weekly: null },
  };
  for (const family of ['gemini', 'claude', 'argon', 'carbon'] as const) {
    for (const window of ['5h', 'daily', 'weekly'] as const) {
      const candidates = groups
        .filter(group => group.family === family)
        .flatMap(group => group.buckets.filter(bucket => bucket.disabled !== true && bucket.window === window))
        .map(bucket => ({ ...bucket, stale: bucket.stale ||
          (bucket.observed_at !== null && nowMs / 1000 - bucket.observed_at > threshold) ||
          (bucket.reset_time !== null && Date.parse(bucket.reset_time) <= nowMs) }));
      if (candidates.length === 0) continue;
      // 新鲜优先；同 window 多桶取更保守（remaining 更小）的已知值。
      const fresh = candidates.filter(bucket => !bucket.stale && bucket.remaining_fraction_known);
      const pool = fresh.length > 0 ? fresh : candidates.filter(bucket => bucket.remaining_fraction_known);
      const targetKey = window === '5h' ? 'fiveHour' : window === 'daily' ? 'daily' : 'weekly';
      if (pool.length === 0) {
        const first = candidates[0]!;
        windows[family][targetKey] = {
          remaining: null,
          known: false,
          stale: candidates.every(bucket => bucket.stale),
          resetTime: first.reset_time,
          observedAt: first.observed_at,
          source: first.source,
        };
        continue;
      }
      const chosen = pool.reduce((left, right) => (left.remaining_fraction! <= right.remaining_fraction! ? left : right));
      windows[family][targetKey] = {
        remaining: chosen.remaining_fraction,
        known: true,
        stale: chosen.stale,
        resetTime: chosen.reset_time,
        observedAt: chosen.observed_at,
        source: chosen.source,
      };
    }
  }
  return windows;
}

function mergeWindowStatus(left: WindowStatus | null, right: WindowStatus | null): WindowStatus | null {
  if (!left) return right;
  if (!right) return left;
  if (left.stale !== right.stale) return left.stale ? right : left;
  if (left.known && !right.known) return left;
  if (!left.known && right.known) return right;
  if (left.known && right.known) {
    return left.remaining !== null && right.remaining !== null && right.remaining < left.remaining ? right : left;
  }
  return left;
}

/** 把 family 窗口写入模型：effective = min(own known fresh, family 已知 fresh 窗口)；legacy 字段=effective。 */
export function applyFamilyWindows(models: NormalizedModel[], windows: FamilyWindows): NormalizedModel[] {
  return models.map(model => {
    const hasNonCoreExplicitBucket = Boolean(
      model.quota_bucket_name
      && classifyFamily({ groupName: model.quota_bucket_name, bucketId: model.quota_bucket_name }) === 'other'
    );
    const family = model.family === 'other' || hasNonCoreExplicitBucket ? null : model.family;
    const familyWindowSet = family ? windows[family] : null;
    const family5h = familyWindowSet ? familyWindowSet.fiveHour : null;
    const familyDaily = familyWindowSet?.daily ?? null;
    const familyWeekly = familyWindowSet ? familyWindowSet.weekly : null;
    const freshWindows = [family5h, familyDaily, familyWeekly].filter((status): status is WindowStatus => !!status && status.known && !status.stale);
    const usable: number[] = [];
    if (!model.disabled && model.own_percentage_known && !model.own_stale && model.own_percentage !== null) usable.push(model.own_percentage / 100);
    if (!model.disabled) for (const status of freshWindows) if (status.remaining !== null) usable.push(status.remaining);
    const effective = usable.length > 0 ? Math.min(...usable) : null;
    let limitingReset: string | null = null;
    let limitingBucket: string | undefined;
    if (effective !== null) {
      if (model.own_percentage_known && !model.own_stale && model.own_percentage !== null && Math.abs(model.own_percentage / 100 - effective) < 1e-9) {
        limitingReset = model.own_reset_time;
        limitingBucket = model.model_id;
      }
      const windowOrder: [WindowStatus | null, string][] = [[family5h, '5h'], [familyDaily, 'daily'], [familyWeekly, 'weekly']];
      for (const [status, name] of windowOrder) {
        if (status?.known && !status.stale && status.remaining !== null && Math.abs(status.remaining - effective) < 1e-9) {
          limitingReset = limitingReset ?? status.resetTime;
          const familyGroup = `${model.family}-${name}`;
          limitingBucket = limitingBucket ?? familyGroup;
        }
      }
    }
    return {
      ...model,
      family_5h: family5h,
      family_weekly: familyWeekly,
      effective_percentage: effective === null ? null : Math.round(effective * 100),
      effective_known: effective !== null,
      percentage: effective === null ? 0 : Math.round(effective * 100),
      percentage_known: effective !== null,
      reset_time: effective === null ? '' : (limitingReset ?? ''),
      quota_bucket_id: effective === null ? model.model_id : (limitingBucket ?? model.model_id),
    };
  });
}

/** 从规范化分组重新计算 legacy 字段（供 overview 使用）。 */
export function legacyFromFamilyWindows(familyWindows: FamilyWindows, nowMs: number = Date.now()): {
  geminiFiveHourRemaining: number | null;
  geminiWeeklyRemaining: number | null;
  geminiFiveHourResetCountdown: string;
  geminiWeeklyResetCountdown: string;
  claudeFiveHourRemaining: number | null;
  claudeWeeklyRemaining: number | null;
  claudeFiveHourResetCountdown: string;
  claudeWeeklyResetCountdown: string;
  argonWeeklyRemaining: number | null;
  argonWeeklyResetCountdown: string;
  carbonWeeklyRemaining: number | null;
  carbonWeeklyResetCountdown: string;
} {
  const pct = (status: WindowStatus | null | undefined) => status?.known && !status.stale ? Math.round(status.remaining! * 100) : null;
  const countdown = (status: WindowStatus | null | undefined, nowMs: number) => (status?.known && !status.stale ? formatCountdown(status.resetTime, nowMs) : '');
  return {
    geminiFiveHourRemaining: pct(familyWindows.gemini.fiveHour),
    geminiWeeklyRemaining: pct(familyWindows.gemini.weekly),
    geminiFiveHourResetCountdown: countdown(familyWindows.gemini.fiveHour, nowMs),
    geminiWeeklyResetCountdown: countdown(familyWindows.gemini.weekly, nowMs),
    claudeFiveHourRemaining: pct(familyWindows.claude.fiveHour),
    claudeWeeklyRemaining: pct(familyWindows.claude.weekly),
    claudeFiveHourResetCountdown: countdown(familyWindows.claude.fiveHour, nowMs),
    claudeWeeklyResetCountdown: countdown(familyWindows.claude.weekly, nowMs),
    argonWeeklyRemaining: pct(familyWindows.argon.weekly),
    argonWeeklyResetCountdown: countdown(familyWindows.argon.weekly, nowMs),
    carbonWeeklyRemaining: pct(familyWindows.carbon?.weekly),
    carbonWeeklyResetCountdown: countdown(familyWindows.carbon?.weekly, nowMs),
  };
}

export function mergeWindowStatuses(...statuses: (WindowStatus | null)[]): WindowStatus | null {
  return statuses.reduce<WindowStatus | null>((acc, item) => mergeWindowStatus(acc, item), null);
}
