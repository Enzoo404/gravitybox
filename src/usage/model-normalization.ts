import {
  isOrchestratorDisplayName,
  normalizeModelId,
  parseOrchestratorWrapper,
  stripDisplayEffortSuffix,
  stripModelProviderPrefix,
  THINKING_EFFORT_SUFFIX_RE,
  TIERED_OR_THINKING_EFFORT_SUFFIX_RE,
} from '../model-identity.js';
import {
  getEffectiveModelAliasKeys,
  getEffectiveModelPriceAlias,
  resolveObservedModelByEnum,
  resolveObservedModelByIdOrAlias,
} from '../model-catalog.js';
import { USAGE_PROJECTION_VERSION } from '../protobuf-projection.js';
import { bt } from '../i18n.js';

/**
 * 归一化事件的执行环境标签；未携带 `environment_kind` 的 1.1.3 本地历史记录
 * 在内存中默认归为 `{ kind: 'local', id: 'local', label: '' }`，绝不回写改写存量 payload。
 */
export function normalizeEventEnvironment(
  ev?: {
    environment_kind?: 'local' | 'ssh';
    environment_id?: string;
    environment_label?: string;
  } | null,
): { kind: 'local' | 'ssh'; id: string; label: string } {
  if (ev?.environment_kind === 'ssh') {
    const rawId = typeof ev.environment_id === 'string' ? ev.environment_id.trim() : '';
    const rawLabel = typeof ev.environment_label === 'string' ? ev.environment_label.trim() : '';
    const id = rawId || (rawLabel ? `ssh:${rawLabel}` : 'ssh');
    return {
      kind: 'ssh',
      id,
      label: rawLabel || rawId || 'ssh',
    };
  }
  return {
    kind: 'local',
    id: 'local',
    label: '',
  };
}

/**
 * 基于 Antigravity 数据库 (gen_metadata) 提取真实 Response model 名称（如 "gemini-3.8-flash-n", "gemini-3.8-flash-exp-a"），不包含推理程度 high/medium/low。
 * 针对 Vertex AI / GCP 路径前缀（如 publishers/google/models/gemini-4-carbon）自动解耦并清洗为规范模型名称。
 * 同时对 Orchestrator 双阶段模式（Plan Mode: Argon / Carbon；Execution Mode: gemini-flash-worker-agy / 1669）执行方案 B 归一化合并。
 */
export const CANONICAL_UNKNOWN_MODEL = '未知模型';

export function isUnknownModelName(name: string | null | undefined): boolean {
  const clean = typeof name === 'string' ? name.trim() : '';
  return clean === CANONICAL_UNKNOWN_MODEL || clean.toLowerCase() === 'unknown model';
}

const UNRESOLVED_MODEL_NAME_RE = /\borchestrator\b|^gemini-flash-worker|^MODEL_PLACEHOLDER_M\d+$|^Gemini\s+Flash$/i;

/** Returns true when a cached event model string is still an unresolved placeholder or generic label. */
export function hasUnresolvedModelName(model: string | null | undefined): boolean {
  if (typeof model !== 'string') return true;
  const trimmed = model.trim();
  if (!trimmed) return true;
  return UNRESOLVED_MODEL_NAME_RE.test(trimmed);
}

// 1A-05 思考档位后缀：统一从 model-identity.ts 单一事实源导入（零重复正则）
const ORCHESTRATOR_THINKING_SUFFIX_RE = THINKING_EFFORT_SUFFIX_RE;
const USAGE_TIERED_OR_THINKING_EFFORT_SUFFIX_RE = TIERED_OR_THINKING_EFFORT_SUFFIX_RE;
const NON_GEMINI_ORCHESTRATOR_CODENAMES = new Set([
  'opus',
  'sonnet',
  'haiku',
  'claude',
  'gpt',
  'openai',
  'anthropic',
  'o1',
  'o3',
  'o4',
  'o5',
  'llama',
  'mistral',
  'deepseek',
  'qwen',
  'grok',
  'command',
]);
const EXPLICIT_MODEL_FAMILY_PREFIX_RE =
  /^(?:gemini|claude|gpt|gemma|o[1-9]|deepseek|qwen|llama|mistral|grok|command)-.+$/i;
const PLACEHOLDER_ID_RE = /^MODEL_PLACEHOLDER_M\d+$/i;
const AMBIGUOUS_ORCHESTRATOR_ID_RE =
  /^(?:gemini-pro-orchestrator(?:-g1-pro)?|gemini-flash-worker(?:-agy)?|orchestrator)$/i;

function unwrapOrchestratorModelPhrase(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const parsed = parseOrchestratorWrapper(trimmed);
  const inner = parsed.isOrchestrator ? parsed.inner : trimmed;
  return stripDisplayEffortSuffix(inner);
}

function resolveUnderlyingModelFromLabel(rawLabel: string, siblingModelIds?: Iterable<string>): string | null {
  const trimmed = rawLabel.trim();
  if (!trimmed) return null;
  if (/^gemini\s+flash$/i.test(trimmed) || /^orchestrator$/i.test(trimmed)) return null;

  const phrase = unwrapOrchestratorModelPhrase(trimmed);
  if (!phrase || /^orchestrator$/i.test(phrase) || /^gemini\s+flash$/i.test(phrase) || /^gemini\s+pro$/i.test(phrase)) {
    return null;
  }

  const directAlias = getEffectiveModelPriceAlias(phrase) ?? getEffectiveModelPriceAlias(trimmed);
  if (directAlias && !AMBIGUOUS_ORCHESTRATOR_ID_RE.test(directAlias)) {
    return directAlias;
  }

  const observed = resolveObservedModelByIdOrAlias(phrase) ?? resolveObservedModelByIdOrAlias(trimmed);
  if (observed?.modelId) {
    const obsClean = stripModelProviderPrefix(observed.modelId)
      .replace(/(?:^|[-_])disabled$/i, '')
      .trim();
    if (obsClean && !PLACEHOLDER_ID_RE.test(obsClean) && !AMBIGUOUS_ORCHESTRATOR_ID_RE.test(obsClean)) {
      const obsAlias = getEffectiveModelPriceAlias(obsClean);
      if (obsAlias) return obsAlias;
      const obsNorm = normalizeModelId(obsClean).replace(USAGE_TIERED_OR_THINKING_EFFORT_SUFFIX_RE, '');
      if (obsNorm) return getEffectiveModelPriceAlias(obsNorm) ?? obsNorm;
    }
  }

  const normPhrase = normalizeModelId(phrase).replace(USAGE_TIERED_OR_THINKING_EFFORT_SUFFIX_RE, '');
  if (normPhrase) {
    const normAlias = getEffectiveModelPriceAlias(normPhrase);
    if (normAlias && !AMBIGUOUS_ORCHESTRATOR_ID_RE.test(normAlias)) return normAlias;
    if (
      EXPLICIT_MODEL_FAMILY_PREFIX_RE.test(normPhrase) &&
      normPhrase !== 'gemini-flash' &&
      normPhrase !== 'gemini-pro'
    ) {
      return normPhrase;
    }
  }

  // Single-word codename (e.g. "Carbon", "Hydrogen", "Neon", "Nova")
  if (/^[a-z][a-z0-9]*$/i.test(phrase)) {
    const resolved = resolveOrchestratorCodename(phrase, siblingModelIds);
    if (resolved) return resolved;
  }

  return null;
}

function resolveOrchestratorCodename(rawCodename: string, siblingModelIds?: Iterable<string>): string | null {
  const codename = rawCodename.toLowerCase();
  if (
    codename === 'pro' ||
    codename === 'flash' ||
    codename === 'default' ||
    codename === 'unknown' ||
    codename === 'g1' ||
    NON_GEMINI_ORCHESTRATOR_CODENAMES.has(codename)
  ) {
    return null;
  }
  const cap = codename.charAt(0).toUpperCase() + codename.slice(1);
  const explicitAlias =
    getEffectiveModelPriceAlias(`gemini-pro-orchestrator-${codename}`) ??
    getEffectiveModelPriceAlias(`Orchestrator (${cap})`) ??
    getEffectiveModelPriceAlias(`orchestrator (${codename})`);
  if (explicitAlias) return explicitAlias;

  const versionedRe = new RegExp(`^gemini-(\\d+(?:\\.\\d+)?)-${codename}$`, 'i');
  const unversionedRe = new RegExp(`^gemini-${codename}$`, 'i');
  if (siblingModelIds) {
    for (const raw of siblingModelIds) {
      const cleaned = stripModelProviderPrefix(String(raw ?? ''))
        .trim()
        .replace(/(?:^|[-_])disabled$/i, '')
        .replace(ORCHESTRATOR_THINKING_SUFFIX_RE, '');
      const m = cleaned.match(versionedRe);
      if (m) return `gemini-${m[1]}-${codename}`;
      if (unversionedRe.test(cleaned)) return `gemini-${codename}`;
    }
  }
  for (const known of getEffectiveModelAliasKeys()) {
    const m = known.match(versionedRe);
    if (m) return `gemini-${m[1]}-${codename}`;
    if (unversionedRe.test(known)) return `gemini-${codename}`;
  }
  return null;
}

/**
 * 动态识别尚未入库的新代号 Orchestrator（如 gemini-pro-orchestrator-<codename>、Orchestrator (<Model>)、
 * Orchestrator <Model Name> 或 <Model Name> (Orchestrator)），仅合并模型身份，绝不自行伪造定价或非 Gemini 模型前缀。
 */
export function resolveDynamicOrchestratorModel(
  strippedId: string,
  cleanLabel: string,
  siblingModelIds?: Iterable<string>,
): string | null {
  const idText = String(strippedId ?? '').trim();
  const labelText = String(cleanLabel ?? '').trim();

  for (const candidate of [labelText, idText]) {
    if (!candidate) continue;
    if (isOrchestratorDisplayName(candidate)) {
      const resolved = resolveUnderlyingModelFromLabel(candidate, siblingModelIds);
      if (resolved) return resolved;
    }
  }

  const extractParenCodename = (raw: string): string | undefined => {
    const parsed = parseOrchestratorWrapper(raw);
    if (!parsed.isOrchestrator || !parsed.isParenForm || parsed.isTrailingSuffix) return undefined;
    return parsed.inner.match(/^([a-z][a-z0-9]*)$/i)?.[1];
  };
  const idCodename = idText.match(/^gemini-pro-orchestrator-(?!g1(?:-|$)|default$|pro$)([a-z][a-z0-9]*)$/i)?.[1];
  const labelCodename = extractParenCodename(idText) ?? extractParenCodename(labelText);
  const rawCodename = idCodename ?? labelCodename;
  if (!rawCodename) return null;
  const codename = rawCodename.toLowerCase();
  if (
    codename === 'pro' ||
    codename === 'flash' ||
    codename === 'default' ||
    codename === 'unknown' ||
    codename === 'g1' ||
    NON_GEMINI_ORCHESTRATOR_CODENAMES.has(codename)
  ) {
    return null;
  }
  const directMatch = resolveOrchestratorCodename(codename, siblingModelIds);
  if (directMatch) return directMatch;
  if (idCodename) {
    let highestMajor = 0;
    const majorRe = /^gemini-(\d+)-/i;
    const considerMajor = (raw: string) => {
      const cleaned = stripModelProviderPrefix(String(raw ?? '')).trim();
      const match = cleaned.match(majorRe);
      if (match) {
        const major = Number.parseInt(match[1]!, 10);
        if (Number.isSafeInteger(major) && major > highestMajor) {
          highestMajor = major;
        }
      }
    };
    if (siblingModelIds) {
      for (const raw of siblingModelIds) {
        considerMajor(raw);
      }
    }
    for (const known of getEffectiveModelAliasKeys()) {
      considerMajor(known);
    }
    const major = highestMajor > 0 ? highestMajor : 4;
    return `gemini-${major}-${codename}`;
  }
  return null;
}

export function resolveDatabaseModelFullName(
  modelId: string | null | undefined,
  label: string | null | undefined,
  modelEnum?: number | null,
  options?: { canonicalUnknown?: boolean; siblingModelIds?: Iterable<string> },
): string {
  const rawId = typeof modelId === 'string' ? modelId.trim() : '';
  const cleanId = isUnknownModelName(rawId) ? '' : rawId;
  const strippedId = cleanId ? stripModelProviderPrefix(cleanId) || cleanId : '';
  const rawLabel = typeof label === 'string' ? label.trim() : '';
  const cleanLabel = isUnknownModelName(rawLabel) ? '' : rawLabel;

  const observedByEnum =
    typeof modelEnum === 'number' && Number.isSafeInteger(modelEnum) && modelEnum > 0
      ? resolveObservedModelByEnum(modelEnum)
      : null;
  const observedById = strippedId ? resolveObservedModelByIdOrAlias(strippedId) : null;
  const observedEntry = observedByEnum ?? observedById;

  const resolveFromObservedEntry = (entry: NonNullable<typeof observedEntry>): string | null => {
    const obsId = stripModelProviderPrefix(entry.modelId || '')
      .replace(/(?:^|[-_])disabled$/i, '')
      .trim();
    if (obsId && !PLACEHOLDER_ID_RE.test(obsId) && !AMBIGUOUS_ORCHESTRATOR_ID_RE.test(obsId)) {
      const obsAlias = getEffectiveModelPriceAlias(obsId);
      if (obsAlias) return obsAlias;
      const obsNorm = normalizeModelId(obsId).replace(USAGE_TIERED_OR_THINKING_EFFORT_SUFFIX_RE, '');
      if (obsNorm) return getEffectiveModelPriceAlias(obsNorm) ?? obsNorm;
    }
    if (entry.displayName) {
      const fromObsLabel = resolveUnderlyingModelFromLabel(entry.displayName, options?.siblingModelIds);
      if (fromObsLabel) return fromObsLabel;
    }
    return null;
  };

  const isFlashWorker =
    /^gemini-flash-worker(?:-agy)?$/i.test(strippedId) ||
    /^MODEL_PLACEHOLDER_M669$/i.test(strippedId) ||
    modelEnum === 1669 ||
    (!strippedId && /^Gemini\s+Flash$/i.test(cleanLabel));

  if (isFlashWorker) {
    if (cleanLabel && !/^Gemini\s+Flash$/i.test(cleanLabel)) {
      const fromLabel = resolveUnderlyingModelFromLabel(cleanLabel, options?.siblingModelIds);
      if (fromLabel) return fromLabel;
      const normalizedLabel = stripDisplayEffortSuffix(unwrapOrchestratorModelPhrase(cleanLabel) || cleanLabel);
      const labelAlias = getEffectiveModelPriceAlias(normalizedLabel);
      if (labelAlias) return labelAlias;
      const normId = normalizeModelId(normalizedLabel).replace(USAGE_TIERED_OR_THINKING_EFFORT_SUFFIX_RE, '');
      if (normId && normId !== 'gemini-flash') return normId;
    }
    if (!cleanLabel && observedEntry) {
      const fromObs = resolveFromObservedEntry(observedEntry);
      if (fromObs) return fromObs;
    }
    const workerAlias = strippedId
      ? (getEffectiveModelPriceAlias(strippedId) ?? getEffectiveModelPriceAlias(cleanId))
      : undefined;
    return workerAlias ?? getEffectiveModelPriceAlias('MODEL_PLACEHOLDER_M669') ?? 'gemini-3.8-flash';
  }

  const isLegacyAmbiguousOrchestratorId =
    /^gemini-pro-orchestrator(?:-g1-pro)?$/i.test(strippedId) ||
    /^MODEL_PLACEHOLDER_M66[78]$/i.test(strippedId) ||
    isOrchestratorDisplayName(strippedId);

  if (!strippedId || isLegacyAmbiguousOrchestratorId) {
    if (cleanLabel) {
      const fromLabel = resolveUnderlyingModelFromLabel(cleanLabel, options?.siblingModelIds);
      if (fromLabel) return fromLabel;
    }
    if (strippedId && isOrchestratorDisplayName(strippedId)) {
      const fromIdLabel = resolveUnderlyingModelFromLabel(strippedId, options?.siblingModelIds);
      if (fromIdLabel) return fromIdLabel;
    }
    if (observedEntry) {
      const fromObs = resolveFromObservedEntry(observedEntry);
      if (fromObs) return fromObs;
    }
    if (
      /\bcarbon\b/i.test(cleanLabel) ||
      /\bcarbon\b/i.test(strippedId) ||
      modelEnum === 1667 ||
      /M667$/i.test(strippedId)
    ) {
      return getEffectiveModelPriceAlias('MODEL_PLACEHOLDER_M667') ?? 'gemini-4-carbon';
    }
    if (/\bhydrogen\b/i.test(cleanLabel) || /\bhydrogen\b/i.test(strippedId)) {
      return getEffectiveModelPriceAlias(cleanLabel) ?? 'gemini-4-hydrogen';
    }
    if (
      /\bargon\b/i.test(cleanLabel) ||
      /\bargon\b/i.test(strippedId) ||
      modelEnum === 1668 ||
      /M668$/i.test(strippedId)
    ) {
      return getEffectiveModelPriceAlias('MODEL_PLACEHOLDER_M668') ?? 'gemini-4-argon';
    }
    if (cleanLabel) {
      const labelAlias = getEffectiveModelPriceAlias(cleanLabel);
      if (labelAlias) return labelAlias;
    }
    const dynamicOrchestrator = resolveDynamicOrchestratorModel(strippedId, cleanLabel, options?.siblingModelIds);
    if (dynamicOrchestrator) return dynamicOrchestrator;
    if (isLegacyAmbiguousOrchestratorId && cleanLabel && !/^orchestrator$/i.test(cleanLabel)) {
      const normalizedLabel = stripDisplayEffortSuffix(cleanLabel);
      return getEffectiveModelPriceAlias(normalizedLabel) ?? normalizedLabel;
    }
  }

  if (cleanId) {
    const dynamicIdAlias = getEffectiveModelPriceAlias(strippedId) ?? getEffectiveModelPriceAlias(cleanId);
    if (dynamicIdAlias) return dynamicIdAlias;
    if (PLACEHOLDER_ID_RE.test(strippedId) && observedEntry) {
      const fromObs = resolveFromObservedEntry(observedEntry);
      if (fromObs) return fromObs;
    }
    const dynamicOrchestrator = resolveDynamicOrchestratorModel(strippedId, cleanLabel, options?.siblingModelIds);
    if (dynamicOrchestrator) return dynamicOrchestrator;
    if (
      /^(?:gemini-pro-orchestrator|gemini-pro-orchestrator-g1-pro|gemini-pro-orchestrator-argon)$/i.test(strippedId)
    ) {
      return 'gemini-4-argon';
    }
    if (PLACEHOLDER_ID_RE.test(strippedId) && cleanLabel) {
      const fromLabel = resolveUnderlyingModelFromLabel(cleanLabel, options?.siblingModelIds);
      if (fromLabel) return fromLabel;
      const normalizedLabel = stripDisplayEffortSuffix(cleanLabel);
      return getEffectiveModelPriceAlias(normalizedLabel) ?? normalizedLabel;
    }
    if (strippedId) return strippedId;
    return cleanId;
  }
  if (cleanLabel) {
    const normalizedLabel = stripDisplayEffortSuffix(cleanLabel);
    return getEffectiveModelPriceAlias(normalizedLabel) ?? normalizedLabel;
  }
  return options?.canonicalUnknown ? CANONICAL_UNKNOWN_MODEL : bt('usage.unknown_model');
}

export function isFileCacheEntryReusable(
  entry:
    | {
        hasError?: boolean;
        skippedLargeRecords?: number;
        size: number;
        projectionVersion?: number;
      }
    | undefined
    | null,
): boolean {
  if (!entry || entry.hasError) return false;
  if (entry.projectionVersion !== USAGE_PROJECTION_VERSION) {
    if (entry.projectionVersion !== undefined) return false;
    if ((entry.skippedLargeRecords ?? 0) > 0) return false;
    if (entry.size > 16 * 1024 * 1024) return false;
  }
  return true;
}

export function ledgerEventsEqual<T extends object>(a: T, b: T): boolean {
  for (const key of Object.keys(a) as (keyof T)[]) {
    const va = a[key];
    const vb = b[key];
    if (va === vb) continue;
    if (Array.isArray(va) && Array.isArray(vb) && va.length === vb.length && va.every((v, i) => v === vb[i])) {
      continue;
    }
    return false;
  }
  for (const key of Object.keys(b) as (keyof T)[]) {
    if (!(key in a) && b[key] !== undefined) return false;
  }
  return true;
}
