/**
 * 配额分类与归一化纯 helper（无 I/O、无网络）。
 */

import { bt } from '../i18n.js';
import type {
  Family,
  NormalizedBucket,
  NormalizedGroup,
  NormalizedModel,
  QuotaSource,
  WindowKind,
} from './quota-types.js';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

const numOrNull = (value: unknown): number | null => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return value;
};

/** fraction 合法范围 0..1；越界/非数值一律 unknown。 */
export function normalizeFraction(value: unknown): number | null {
  const n = numOrNull(value);
  if (n === null) return null;
  if (n < 0 || n > 1) return null;
  return n;
}

export function normalizeResetTime(value: unknown): string | null {
  if (typeof value === 'string' && value.trim() && !Number.isNaN(Date.parse(value))) return value;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1e11 ? value * 1000 : value;
    const d = new Date(ms);
    // H-73: Guard against finite numbers outside ECMAScript Date range so toISOString() never throws RangeError.
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

export function classifyWindow(rawWindow: unknown, bucketId?: unknown, displayName?: unknown): WindowKind {
  const raw = `${String(rawWindow ?? '')} ${String(bucketId ?? '')} ${String(displayName ?? '')}`.toLowerCase();
  const text = raw.replace(/[_-]+/g, ' ');
  // H-61: Require word boundaries and explicitly reject multi-week / non-standard durations (e.g. 15h, 17 days, biweekly).
  if (/\b5\s*h(?:our)?s?\b|\bfive\s*hours?\b|\bfivehour\b/.test(text)) return '5h';
  if (/\bdaily\b|\b24\s*h(?:our)?s?\b|\b1\s*d(?:ay)?\b|\bper\s*day\b/.test(text)) return 'daily';
  if (/\b(?:biweekly|fortnight|(?:[2-9]|\d{2,})\s*weeks?)\b/.test(text)) return 'unspecified';
  if (/\b(?:weekly|week|7\s*d(?:ay)?s?|seven\s*days?)\b/.test(text)) return 'weekly';
  return 'unspecified';
}

const SHARED_GEMINI_CODENAMES = new Set([
  'pro', 'flash', 'ultra', 'nano', 'lite', 'default', 'exp', 'preview', 'trial', 'hydrogen',
]);

/**
 * 判断模型是否为 Antigravity 编排器元模型（对齐 2.34.0 main.js:jW）。
 * 编排器是复合代理模式（planModel + executionModel），绝不是独立配额池。
 */
export function isOrchestratorMetaModel(id?: unknown, displayName?: unknown): boolean {
  const normId = String(id ?? '').trim().toLowerCase();
  if (
    normId === 'gemini-pro-coordinator'
    || normId === 'gemini-pro-orchestrator'
    || normId.startsWith('gemini-pro-orchestrator-')
    || normId === 'orchestrator'
    || normId.startsWith('orchestrator-')
    || normId.startsWith('orchestrator_')
  ) {
    return true;
  }
  const normName = String(displayName ?? '').trim();
  if (normName && /^orchestrator(?:\s*\([^)]*\)|\s+\S+)?$/i.test(normName)) {
    return true;
  }
  return false;
}

/**
 * 从官方 QuotaSummaryGroup.description 解析 "Models within this group: ..." 成员列表。
 */
export function extractGroupMemberLabels(description?: unknown): string[] {
  if (typeof description !== 'string' || !description.trim()) return [];
  const match = description.match(/models?\s+(?:within|in)\s+this\s+group\s*:\s*([^\n\r]+)/i);
  if (!match || !match[1]) return [];
  const rawList = match[1].replace(/\.\s+.*$/, '').replace(/\.+$/, '').trim();
  if (!rawList) return [];
  return rawList
    .split(/[,，、]/)
    .map(item => item.trim())
    .filter(Boolean);
}

const GROUP_MEMBER_TIER_PAREN_RE =
  /\s*\((?:extra\s+high|extra\s+low|xhigh|extra|high|medium|low|minimal|max|thinking|disabled|trial|preview|exp|tiered|latest)\)\s*$/i;
const GROUP_MEMBER_TIER_SUFFIX_RE =
  /(?:[\s_-]+(?:extra[\s_-]+high|extra[\s_-]+low|xhigh|extra|high|medium|low|minimal|max|thinking|disabled|trial|preview|exp|tiered|latest))+$/i;

export function normalizeGroupMemberKey(raw: string): string {
  let text = raw.trim().toLowerCase();
  if (!text) return '';
  let prev = '';
  while (text !== prev) {
    prev = text;
    text = text.replace(GROUP_MEMBER_TIER_PAREN_RE, '').replace(GROUP_MEMBER_TIER_SUFFIX_RE, '').trim();
  }
  return text.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

export function findGroupForModelByDescription(
  model: { model_id?: string; name?: string; display_name?: string | null },
  groups: NormalizedGroup[],
): NormalizedGroup | null {
  if (!groups.length) return null;
  const candidateKeys = new Set<string>();
  for (const raw of [model.model_id, model.name, model.display_name]) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const key = normalizeGroupMemberKey(raw);
    if (key) candidateKeys.add(key);
  }
  if (candidateKeys.size === 0) return null;
  for (const group of groups) {
    const labels = extractGroupMemberLabels(group.description);
    if (labels.length === 0) continue;
    for (const label of labels) {
      const normLabel = normalizeGroupMemberKey(label);
      if (normLabel && candidateKeys.has(normLabel)) {
        return group;
      }
    }
  }
  return null;
}

/**
 * 使用官方 QuotaSummaryGroup.description 补全/自愈模型的归属 family（保留 argon/carbon 兼容契约）。
 */
export function resolveModelsWithGroupDescriptions(
  models: NormalizedModel[],
  groups: NormalizedGroup[],
): NormalizedModel[] {
  if (!groups.length || !models.length) return models;
  return models.map(model => {
    if (model.family !== 'other') return model;
    const matchedGroup = findGroupForModelByDescription(model, groups);
    if (matchedGroup && (matchedGroup.family === 'gemini' || matchedGroup.family === 'claude')) {
      return { ...model, family: matchedGroup.family };
    }
    return model;
  });
}

export function isExcludedFromStandaloneModelPool(model: NormalizedModel): boolean {
  if (model.disabled === true) return true;
  if (model.is_internal === true) return true;
  if (model.deprecated === true) return true;
  if (model.non_chat_specialized === true) return true;
  if (isOrchestratorMetaModel(model.model_id || model.name, model.display_name)) return true;
  return false;
}

export function extractStandaloneGeminiCodename(raw: string): string | null {
  const text = raw.trim().toLowerCase();
  if (!text) return null;
  const geminiMatch = text.match(/\bgemini[\s_-]*[4-9](?:\.\d+)?[\s_-]+([a-z][a-z0-9]*)\b/i);
  if (geminiMatch) {
    const codename = geminiMatch[1]!.toLowerCase();
    if (!SHARED_GEMINI_CODENAMES.has(codename)) return codename;
  }
  const orchMatch = text.match(/\borchestrator(?:[\s_-]+|\s*\(\s*)([a-z][a-z0-9]*)\b/i);
  if (orchMatch) {
    const codename = orchMatch[1]!.toLowerCase();
    if (!SHARED_GEMINI_CODENAMES.has(codename) && codename !== 'g1') return codename;
  }
  return null;
}

export function classifyFamily(input: {
  groupName?: unknown;
  description?: unknown;
  bucketId?: unknown;
  modelId?: unknown;
  displayName?: unknown;
  modelProvider?: unknown;
  modelOrAlias?: unknown;
}): Family {
  // A reset description can mention other pools. Identity fields take precedence.
  const identity = [input.bucketId, input.modelId, input.displayName, input.modelOrAlias]
    .map(value => String(value ?? '').toLowerCase()).join(' ');
  const provider = String(input.modelProvider ?? '').toLowerCase();
  const groupNameStr = String(input.groupName ?? '').trim().toLowerCase();
  const text = (identity.includes('argon') || identity.includes('carbon'))
    ? identity
    : [groupNameStr, identity, provider].map(value => String(value ?? '').toLowerCase()).join(' ');
  if (text.includes('argon')) return 'argon';
  if (text.includes('carbon')) return 'carbon';
  // 仅当输入代表官方独立配额分组/桶（显式带 groupName 且不含 modelId）且命名为具体 Gemini 4+ 独立池时，
  // 归为 'other' 以免与核心 "Gemini Models" 组冲突；普通模型绝不凭代号踢出 'gemini'。
  const isGroupOrBucketClassification = Boolean(groupNameStr) && !String(input.modelId ?? '').trim();
  if (
    isGroupOrBucketClassification
    && /^gemini[\s_-]*[4-9](?:\.\d+)?[\s_-]+[a-z][a-z0-9]*/i.test(groupNameStr)
    && !/^gemini[\s_-]*[4-9](?:\.\d+)?[\s_-]+(?:models?|pro|flash|ultra|nano|lite|default|exp|preview|trial)\b/i.test(groupNameStr)
  ) {
    return 'other';
  }
  if (
    /claude|gpt|openai|anthropic|grok|xai|deepseek|mistral|llama|third[_-]?party|3p\b|\bo[1-9]\d*(?:$|[-_\s]|-(?:mini|pro|preview|high|low|medium))\b/.test(text)
    || (Boolean(provider.trim()) && !/google|gemini|vertex|antigravity|unspecified|unknown/.test(provider) && /provider/.test(provider))
  ) {
    return 'claude';
  }
  if (/gemini|google/.test(text)) return 'gemini';
  return 'other';
}

function modelDisabled(record: Record<string, unknown>, id: string): boolean | null {
  if (typeof record.disabled === 'boolean') return record.disabled;
  if (typeof record.isDisabled === 'boolean') return record.isDisabled;
  // The official client also uses an explicit disabled model identifier.
  return /(?:^|[-_])disabled(?:$|[-_])/i.test(id) ? true : null;
}

export function formatCountdown(
  resetTime: string | number | null | undefined,
  nowMs: number = Date.now(),
  options?: { preserveUnparsed?: boolean }
): string {
  if (!resetTime) return '';
  const normalized = normalizeResetTime(resetTime);
  if (!normalized) return options?.preserveUnparsed ? String(resetTime) : '';
  const tsMs = Date.parse(normalized);
  const diffMs = tsMs - nowMs;
  if (diffMs <= 0) return bt('quota.countdown.overdue');
  if (diffMs <= 60000) return bt('quota.countdown.soon');
  const totalMin = Math.floor(diffMs / 60000);
  const days = Math.floor(totalMin / (24 * 60));
  const hours = Math.floor((totalMin % (24 * 60)) / 60);
  const mins = totalMin % 60;
  if (days > 0) return bt('quota.countdown.days_hours', { days, hours });
  if (hours > 0) return bt('quota.countdown.hours_mins', { hours, mins });
  return bt('quota.countdown.mins', { mins });
}

// ---------------------------------------------------------------------------
// 云端 models（fetchAvailableModels）
// ---------------------------------------------------------------------------

function cloudModelEntries(payload: unknown): { id: string; info: Record<string, unknown> }[] {
  const rows: { id: string; info: Record<string, unknown> }[] = [];
  const root = asRecord(payload);
  const response = asRecord(root?.response);
  const raw = root?.models ?? response?.models;
  if (!raw) return rows;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const rec = asRecord(item);
      if (!rec) continue;
      const id = String(rec.id ?? rec.name ?? rec.modelId ?? '');
      if (id) rows.push({ id, info: rec });
    }
    return rows;
  }
  const rawObj = asRecord(raw);
  if (rawObj) {
    for (const [id, info] of Object.entries(rawObj)) {
      if (id) rows.push({ id, info: asRecord(info) ?? {} });
    }
  }
  return rows;
}

function collectStringSet(raw: unknown): Set<string> {
  const out = new Set<string>();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string' && item.trim()) out.add(item.trim());
    }
  } else {
    const obj = asRecord(raw);
    if (obj) {
      for (const key of Object.keys(obj)) {
        if (key.trim()) out.add(key.trim());
      }
    }
  }
  return out;
}

function collectModelSelectorSets(rawSorts: unknown): { ids: Set<string>; labels: Set<string>; present: boolean } {
  const ids = new Set<string>();
  const labels = new Set<string>();
  if (!Array.isArray(rawSorts) || rawSorts.length === 0) {
    return { ids, labels, present: false };
  }
  for (const sort of rawSorts) {
    const sortRec = asRecord(sort);
    if (!sortRec) continue;
    const groups = sortRec.groups;
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      const groupRec = asRecord(group);
      if (!groupRec) continue;
      const modelIds = [
        ...(Array.isArray(groupRec.modelIds) ? groupRec.modelIds : []),
        ...(Array.isArray(groupRec.model_ids) ? groupRec.model_ids : []),
      ];
      for (const id of modelIds) {
        if (typeof id === 'string' && id.trim()) ids.add(id.trim());
      }
      const modelLabels = [
        ...(Array.isArray(groupRec.modelLabels) ? groupRec.modelLabels : []),
        ...(Array.isArray(groupRec.model_labels) ? groupRec.model_labels : []),
      ];
      for (const label of modelLabels) {
        if (typeof label === 'string' && label.trim()) labels.add(label.trim().toLowerCase());
      }
    }
  }
  return { ids, labels, present: ids.size > 0 || labels.size > 0 };
}

const NON_CHAT_SPECIALIZED_KEYS = [
  'tabModelIds', 'tab_model_ids',
  'commandModelIds', 'command_model_ids',
  'imageGenerationModelIds', 'image_generation_model_ids',
  'mqueryModelIds', 'mquery_model_ids',
  'webSearchModelIds', 'web_search_model_ids',
  'commitMessageModelIds', 'commit_message_model_ids',
  'audioTranscriptionModelIds', 'audio_transcription_model_ids',
] as const;

export function normalizeCloudModels(payload: unknown, observedAt: number): NormalizedModel[] {
  const payloadRec = asRecord(payload);
  const root = asRecord(payloadRec?.response) ?? payloadRec;
  const deprecatedIds = new Set<string>([
    ...collectStringSet(payloadRec?.deprecatedModelIds ?? payloadRec?.deprecated_model_ids),
    ...collectStringSet(root?.deprecatedModelIds ?? root?.deprecated_model_ids),
  ]);
  const nonChatIds = new Set<string>();
  for (const key of NON_CHAT_SPECIALIZED_KEYS) {
    for (const id of collectStringSet(payloadRec?.[key])) nonChatIds.add(id);
    if (root !== payloadRec) {
      for (const id of collectStringSet(root?.[key])) nonChatIds.add(id);
    }
  }
  const selector = collectModelSelectorSets(
    payloadRec?.agentModelSorts ?? payloadRec?.agent_model_sorts
    ?? payloadRec?.clientModelSorts ?? payloadRec?.client_model_sorts
    ?? root?.agentModelSorts ?? root?.agent_model_sorts
    ?? root?.clientModelSorts ?? root?.client_model_sorts,
  );

  const models: NormalizedModel[] = [];
  for (const { id, info } of cloudModelEntries(payload)) {
    const rawDisplay = info.displayName ?? info.display_name ?? info.label;
    const displayName = typeof rawDisplay === 'string' ? rawDisplay : null;
    const metadata = asRecord(info.metadata) ?? {};
    const modelOrAliasRec = asRecord(info.modelOrAlias);
    const alias = modelOrAliasRec?.model ?? info.model_or_alias ?? metadata.model ?? info.model;
    const modelOrAlias = typeof alias === 'string' ? alias : null;
    const rawProvider = info.modelProvider ?? info.model_provider ?? info.provider
      ?? metadata.modelProvider ?? metadata.model_provider ?? metadata.provider ?? '';
    const modelProvider = typeof rawProvider === 'string' && rawProvider.trim() ? rawProvider.trim() : null;
    const beyondInfo = asRecord(info.beyondModelInfo);
    const beyondInfoSnake = asRecord(info.beyond_model_info);
    const metaBeyondInfo = asRecord(metadata.beyondModelInfo);
    const metaBeyondInfoSnake = asRecord(metadata.beyond_model_info);
    const rawBucketName =
      info.quotaBucketName ?? info.quota_bucket_name
      ?? beyondInfo?.quotaBucketName ?? beyondInfoSnake?.quota_bucket_name
      ?? metadata.quotaBucketName ?? metadata.quota_bucket_name
      ?? metaBeyondInfo?.quotaBucketName ?? metaBeyondInfoSnake?.quota_bucket_name;
    const quotaBucketName = typeof rawBucketName === 'string' && rawBucketName.trim() ? rawBucketName.trim() : null;
    const isInternal = info.isInternal === true || info.is_internal === true
      || metadata.isInternal === true || metadata.is_internal === true;
    const deprecated = deprecatedIds.has(id) || info.deprecated === true || info.isDeprecated === true;
    const nonChatSpecialized = nonChatIds.has(id);
    const inModelSelector = selector.present
      ? (selector.ids.has(id)
        || (modelOrAlias !== null && selector.ids.has(modelOrAlias))
        || (displayName !== null && selector.labels.has(displayName.trim().toLowerCase())))
      : undefined;
    const quotaInfo = asRecord(info.quotaInfo ?? info.quota_info) ?? {};
    const fraction = normalizeFraction(quotaInfo.remainingFraction ?? quotaInfo.remaining_fraction);
    const family = classifyFamily({ modelId: id, displayName, modelProvider: modelProvider ?? '', modelOrAlias });
    const disabled = modelDisabled(info, id);
    const supportsImages = typeof (info.supportsImages ?? info.supports_images) === 'boolean'
      ? Boolean(info.supportsImages ?? info.supports_images)
      : undefined;
    const supportsThinking = typeof (info.supportsThinking ?? info.supports_thinking) === 'boolean'
      ? Boolean(info.supportsThinking ?? info.supports_thinking)
      : undefined;
    models.push({
      name: id,
      model_id: id,
      display_name: displayName,
      family,
      is_argon: family === 'argon',
      is_carbon: family === 'carbon',
      disabled,
      model_or_alias: modelOrAlias,
      ...(isInternal ? { is_internal: true } : {}),
      ...(modelProvider ? { model_provider: modelProvider } : {}),
      ...(deprecated ? { deprecated: true } : {}),
      ...(nonChatSpecialized ? { non_chat_specialized: true } : {}),
      ...(inModelSelector !== undefined ? { in_model_selector: inModelSelector } : {}),
      ...(quotaBucketName ? { quota_bucket_name: quotaBucketName } : {}),
      own_percentage: fraction === null ? null : Math.round(fraction * 100),
      own_percentage_known: fraction !== null,
      own_reset_time: normalizeResetTime(quotaInfo.resetTime ?? quotaInfo.reset_time),
      own_observed_at: observedAt,
      own_stale: false,
      family_5h: null,
      family_weekly: null,
      percentage: 0,
      percentage_known: false,
      effective_percentage: null,
      effective_known: false,
      reset_time: '',
      quota_source: 'cloud',
      stale: false,
      supports_images: supportsImages,
      supports_thinking: supportsThinking,
      thinking_budget: numOrNull(info.thinkingBudget ?? info.thinking_budget) ?? undefined,
      recommended: info.recommended === true,
      max_tokens: numOrNull(info.maxTokens ?? info.max_tokens) ?? undefined,
      max_output_tokens: numOrNull(info.maxOutputTokens ?? info.max_output_tokens) ?? undefined,
    });
  }
  return models;
}

/** live GetUserStatus.cascadeModelConfigData.clientModelConfigs */
export function normalizeLiveModels(
  clientConfigs: unknown,
  observedAt: number,
  options?: { clientModelSorts?: unknown },
): NormalizedModel[] {
  const selector = collectModelSelectorSets(options?.clientModelSorts);
  const models: NormalizedModel[] = [];
  for (const rawCfg of Array.isArray(clientConfigs) ? clientConfigs : []) {
    const cfg = asRecord(rawCfg);
    if (!cfg) continue;
    const modelOrAliasRec = asRecord(cfg.modelOrAlias);
    const modelOrAlias = typeof modelOrAliasRec?.model === 'string' && modelOrAliasRec.model.trim()
      ? modelOrAliasRec.model.trim()
      : null;
    const id = String(cfg.modelId ?? cfg.id ?? modelOrAlias ?? '').trim();
    if (!id) continue;
    const rawDisplay = cfg.label ?? cfg.displayName;
    const displayName = typeof rawDisplay === 'string' ? rawDisplay : null;
    const rawProvider = cfg.modelProvider ?? cfg.model_provider ?? cfg.provider ?? '';
    const modelProvider = typeof rawProvider === 'string' && rawProvider.trim() ? rawProvider.trim() : null;
    const beyondInfo = asRecord(cfg.beyondModelInfo);
    const beyondInfoSnake = asRecord(cfg.beyond_model_info);
    const rawBucketName =
      cfg.quotaBucketName ?? cfg.quota_bucket_name
      ?? beyondInfo?.quotaBucketName ?? beyondInfoSnake?.quota_bucket_name;
    const quotaBucketName = typeof rawBucketName === 'string' && rawBucketName.trim() ? rawBucketName.trim() : null;
    const isInternal = cfg.isInternal === true || cfg.is_internal === true;
    const deprecated = cfg.deprecated === true || cfg.isDeprecated === true;
    const inModelSelector = selector.present
      ? (selector.ids.has(id)
        || (modelOrAlias !== null && selector.ids.has(modelOrAlias))
        || (displayName !== null && selector.labels.has(displayName.trim().toLowerCase())))
      : undefined;
    const quotaInfo = asRecord(cfg.quotaInfo) ?? {};
    const fraction = normalizeFraction(quotaInfo.remainingFraction ?? quotaInfo.remaining_fraction);
    const family = classifyFamily({ modelId: id, displayName, modelProvider: modelProvider ?? '', modelOrAlias });
    const disabled = modelDisabled(cfg, id);
    const supportsImages = typeof (cfg.supportsImages ?? cfg.supports_images) === 'boolean'
      ? Boolean(cfg.supportsImages ?? cfg.supports_images)
      : undefined;
    const supportsThinking = typeof (cfg.supportsThinking ?? cfg.supports_thinking) === 'boolean'
      ? Boolean(cfg.supportsThinking ?? cfg.supports_thinking)
      : undefined;
    models.push({
      name: id,
      model_id: id,
      display_name: displayName,
      family,
      is_argon: family === 'argon',
      is_carbon: family === 'carbon',
      disabled,
      model_or_alias: modelOrAlias,
      ...(isInternal ? { is_internal: true } : {}),
      ...(modelProvider ? { model_provider: modelProvider } : {}),
      ...(deprecated ? { deprecated: true } : {}),
      ...(inModelSelector !== undefined ? { in_model_selector: inModelSelector } : {}),
      ...(quotaBucketName ? { quota_bucket_name: quotaBucketName } : {}),
      own_percentage: fraction === null ? null : Math.round(fraction * 100),
      own_percentage_known: fraction !== null,
      own_reset_time: normalizeResetTime(quotaInfo.resetTime ?? quotaInfo.reset_time),
      own_observed_at: observedAt,
      own_stale: false,
      family_5h: null,
      family_weekly: null,
      percentage: 0,
      percentage_known: false,
      effective_percentage: null,
      effective_known: false,
      reset_time: '',
      quota_source: 'live',
      stale: false,
      supports_images: supportsImages,
      supports_thinking: supportsThinking,
      thinking_budget: numOrNull(cfg.thinkingBudget ?? cfg.thinking_budget) ?? undefined,
      recommended: cfg.isRecommended === true || cfg.recommended === true,
      max_tokens: numOrNull(cfg.maxTokens ?? cfg.max_tokens) ?? undefined,
      max_output_tokens: numOrNull(cfg.maxOutputTokens ?? cfg.max_output_tokens) ?? undefined,
    });
  }
  return models;
}

// ---------------------------------------------------------------------------
// 分组 / 桶（retrieveUserQuotaSummary）
// ---------------------------------------------------------------------------

function normalizeBuckets(
  rawBuckets: unknown,
  observedAt: number,
  source: QuotaSource,
  groupStale = false,
): NormalizedBucket[] {
  const buckets: NormalizedBucket[] = [];
  for (const rawItem of Array.isArray(rawBuckets) ? rawBuckets : []) {
    const raw = asRecord(rawItem);
    if (!raw) continue;
    const bucketId = String(raw.bucketId ?? raw.bucket_id ?? '');
    const window = classifyWindow(raw.window, bucketId, raw.displayName ?? raw.display_name);
    const fraction = normalizeFraction(raw.remainingFraction ?? raw.remaining_fraction);
    const explicitKnown = raw.remaining_fraction_known ?? raw.remainingFractionKnown;
    const known = explicitKnown === false ? false : fraction !== null;
    const disabled = raw.disabled === true || raw.isDisabled === true;
    const rawSource: QuotaSource = (raw.source === 'carried' || raw.source === 'live' || raw.source === 'cloud')
      ? raw.source
      : source;
    // H-60: A bucket belonging to a carried or stale group must inherit carried/stale state so it can never masquerade as live.
    const effectiveSource: QuotaSource = source === 'carried' ? 'carried' : rawSource;
    const rawDisplayName = raw.displayName ?? raw.display_name;
    buckets.push({
      bucket_id: bucketId,
      window,
      raw_window: String(raw.window ?? ''),
      remaining_fraction: known ? fraction : null,
      remaining_fraction_known: known,
      percentage: known && fraction !== null ? Math.round(fraction * 100) : null,
      reset_time: normalizeResetTime(raw.resetTime ?? raw.reset_time),
      display_name: typeof rawDisplayName === 'string' ? rawDisplayName : undefined,
      description: typeof raw.description === 'string' ? raw.description : undefined,
      ...(disabled ? { disabled: true } : {}),
      observed_at: numOrNull(raw.observedAt ?? raw.observed_at ?? raw.last_updated) ?? observedAt,
      stale: groupStale || raw.stale === true,
      source: effectiveSource,
    });
  }
  return buckets;
}

function normalizeGroupEntries(rawGroups: unknown, observedAt: number, source: QuotaSource): NormalizedGroup[] {
  const groups: NormalizedGroup[] = [];
  for (const rawItem of Array.isArray(rawGroups) ? rawGroups : []) {
    const raw = asRecord(rawItem);
    if (!raw) continue;
    const rawGroupId = raw.groupId ?? raw.group_id ?? raw.id;
    const groupId = typeof rawGroupId === 'string' && rawGroupId.trim() ? rawGroupId.trim() : undefined;
    const displayName = String(raw.displayName ?? raw.display_name ?? '');
    if (!displayName && !Array.isArray(raw.buckets)) continue;
    const description = typeof raw.description === 'string' ? raw.description : undefined;
    const declaredFamily: Family | null =
      raw.family === 'gemini' || raw.family === 'claude' || raw.family === 'argon' || raw.family === 'carbon' || raw.family === 'other'
        ? raw.family
        : null;
    const firstBucket = Array.isArray(raw.buckets) ? asRecord(raw.buckets[0]) : null;
    const family = declaredFamily ?? classifyFamily({
      groupName: displayName,
      description,
      bucketId: firstBucket?.bucketId ?? firstBucket?.bucket_id,
    });
    const groupObserved = numOrNull(raw.observedAt ?? raw.observed_at ?? raw.last_updated) ?? observedAt;
    const groupSource: QuotaSource = (raw.source === 'carried' || raw.source === 'live' || raw.source === 'cloud') ? raw.source : source;
    const groupStale = raw.stale === true;
    const buckets = normalizeBuckets(raw.buckets, groupObserved, groupSource, groupStale);
    groups.push({
      ...(groupId ? { group_id: groupId } : {}),
      display_name: displayName,
      description,
      family,
      observed_at: groupObserved,
      buckets,
      stale: groupStale || (buckets.length > 0 && buckets.every(bucket => bucket.stale)),
      source: groupSource,
    });
  }
  return groups;
}

export function normalizeCloudGroups(payload: unknown, observedAt: number): NormalizedGroup[] {
  const root = asRecord(payload);
  const response = asRecord(root?.response);
  return normalizeGroupEntries(root?.groups ?? response?.groups ?? [], observedAt, 'cloud');
}

export function normalizeLiveGroups(quotaSummary: unknown, observedAt: number): NormalizedGroup[] {
  const root = asRecord(quotaSummary);
  const response = asRecord(root?.response);
  return normalizeGroupEntries(root?.groups ?? response?.groups ?? [], observedAt, 'live');
}

/** 已持久化/外部同步/legacy snake_case 或 camelCase 分组 → 规范化（可容忍坏组）。 */
export function normalizeStoredGroups(rawGroups: unknown, observedAt: number, source: QuotaSource = 'cloud'): NormalizedGroup[] {
  return normalizeGroupEntries(rawGroups ?? [], observedAt, source);
}
