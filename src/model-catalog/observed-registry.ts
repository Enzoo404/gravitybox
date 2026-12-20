import {
  normalizeModelId,
  stripModelProviderPrefix,
  THINKING_EFFORT_DISPLAY_TOKENS,
  TIERED_OR_THINKING_EFFORT_SUFFIX_RE,
} from '../model-identity.js';
import { MODEL_PRICE_ALIASES, bumpModelMappingEpoch, isSafeCatalogKey } from './bundled.js';
import { isRemoteAliasesTakeover, remoteAliases } from './remote-registry.js';

const MIN_OBSERVED_TOKENS = 1_024;
const MAX_OBSERVED_TOKENS = 10_000_000;
const PLACEHOLDER_ENUM_RE = /^MODEL_PLACEHOLDER_M(\d+)$/i;
const AMBIGUOUS_ORCHESTRATOR_WRAPPER_RE = /^(?:gemini-flash-worker(?:-agy)?|gemini-pro-orchestrator(?:-g1-pro)?|orchestrator)$/i;
const DISPLAY_EFFORT_SUFFIX_PAREN_RE = new RegExp(
  `\\s*[（(]\\s*(?:${THINKING_EFFORT_DISPLAY_TOKENS})\\s*[）)]\\s*$`,
  'i',
);
const DISPLAY_EFFORT_SUFFIX_SPACE_RE = new RegExp(
  `\\s+(?:${THINKING_EFFORT_DISPLAY_TOKENS})\\s*$`,
  'i',
);

export const OBSERVED_SOURCE_RANK = Object.freeze({
  account_cloud: 1,
  account_live: 2,
  snapshot: 3,
  live: 4,
} as const);

export interface ObservedIdeModelEntry {
  modelId: string;
  displayName?: string | null;
  modelOrAlias?: string | null;       // e.g. "MODEL_PLACEHOLDER_M532"
  modelEnum?: number | null;          // auto-derived from M(\d+) -> 1000 + parseInt(digits, 10) if omitted
  maxTokens?: number | null;
  maxOutputTokens?: number | null;
  modelProvider?: string | null;
  isInternal?: boolean;
  deprecated?: boolean;
  nonChatSpecialized?: boolean;
  inModelSelector?: boolean | null;
  observedAt?: number | null;         // epoch seconds
  sourceRank?: number | null;         // higher wins (live > snapshot > account_live > account_cloud)
}

export interface ObservedDisplayMeta {
  displayName: string;
  observedAt: number;
  sourceRank: number;
}

const observedByEnum = new Map<number, ObservedIdeModelEntry>();
const observedByExactKey = new Map<string, ObservedIdeModelEntry>();
export const observedByBaseKey = new Map<string, ObservedIdeModelEntry>();
const observedByDisplayName = new Map<string, ObservedIdeModelEntry>();
const observedDisplayMeta = new Map<string, { observedAt: number; sourceRank: number }>();
export const observedAliases: Record<string, string> = Object.create(null);
export const observedDisplayNames: Record<string, string> = Object.create(null);

function sanitizeObservedAt(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0;
  return raw > 1e11 ? Math.floor(raw / 1000) : Math.floor(raw);
}

function sanitizeSourceRank(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  const rounded = Math.trunc(raw);
  return rounded >= 0 && rounded <= 10 ? rounded : 0;
}

function compareFreshness(
  aRank: number,
  aTs: number,
  bRank: number,
  bTs: number,
): number {
  if (aTs !== bTs) return aTs > bTs ? 1 : -1;
  if (aRank !== bRank) return aRank > bRank ? 1 : -1;
  return 0;
}

function isIncomingAtLeastAsFresh(existing: ObservedIdeModelEntry | undefined, incoming: ObservedIdeModelEntry): boolean {
  if (!existing) return true;
  const exRank = sanitizeSourceRank(existing.sourceRank);
  const exTs = sanitizeObservedAt(existing.observedAt);
  const inRank = sanitizeSourceRank(incoming.sourceRank);
  const inTs = sanitizeObservedAt(incoming.observedAt);
  if (exRank === 0 && exTs === 0 && inRank === 0 && inTs === 0) return true;
  return compareFreshness(inRank, inTs, exRank, exTs) >= 0;
}

function isIncomingStrictlyFresher(existing: ObservedIdeModelEntry | undefined, incoming: ObservedIdeModelEntry): boolean {
  if (!existing) return true;
  const exRank = sanitizeSourceRank(existing.sourceRank);
  const exTs = sanitizeObservedAt(existing.observedAt);
  const inRank = sanitizeSourceRank(incoming.sourceRank);
  const inTs = sanitizeObservedAt(incoming.observedAt);
  if (exRank === 0 && exTs === 0 && inRank === 0 && inTs === 0) return false;
  return compareFreshness(inRank, inTs, exRank, exTs) > 0;
}

function deriveModelEnumFromPlaceholder(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const match = raw.trim().match(PLACEHOLDER_ENUM_RE);
  if (!match?.[1]) return null;
  const digits = Number.parseInt(match[1], 10);
  if (!Number.isSafeInteger(digits) || digits < 0) return null;
  return 1000 + digits;
}

function sanitizeObservedTokenLimit(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  const rounded = Math.trunc(raw);
  if (!Number.isSafeInteger(rounded) || rounded < MIN_OBSERVED_TOKENS || rounded > MAX_OBSERVED_TOKENS) {
    return null;
  }
  return rounded;
}

function stripDisplayEffortSuffix(displayName: string): string {
  let out = displayName.trim();
  for (let i = 0; i < 3; i += 1) {
    const next = out
      .replace(DISPLAY_EFFORT_SUFFIX_PAREN_RE, '')
      .replace(DISPLAY_EFFORT_SUFFIX_SPACE_RE, '')
      .trim();
    if (!next || next === out) break;
    out = next;
  }
  return out || displayName.trim();
}

function isOrchestratorDisplayName(displayName: string): boolean {
  const trimmed = displayName.trim();
  return /^orchestrator(?:\s*\(|\s+)/i.test(trimmed) || /\(\s*orchestrator\s*\)$/i.test(trimmed);
}

function mergeObservedEntry(
  existing: ObservedIdeModelEntry | undefined,
  incoming: ObservedIdeModelEntry
): ObservedIdeModelEntry {
  if (!existing) return incoming;
  const incomingFresher = isIncomingAtLeastAsFresh(existing, incoming);
  const exRank = sanitizeSourceRank(existing.sourceRank);
  const exTs = sanitizeObservedAt(existing.observedAt);
  const inRank = sanitizeSourceRank(incoming.sourceRank);
  const inTs = sanitizeObservedAt(incoming.observedAt);
  const bestMeta = compareFreshness(inRank, inTs, exRank, exTs) >= 0
    ? { observedAt: inTs, sourceRank: inRank }
    : { observedAt: exTs, sourceRank: exRank };
  return {
    modelId: incoming.modelId || existing.modelId,
    displayName: incomingFresher
      ? (incoming.displayName ?? existing.displayName ?? null)
      : (existing.displayName ?? incoming.displayName ?? null),
    modelOrAlias: incoming.modelOrAlias ?? existing.modelOrAlias ?? null,
    modelEnum: incoming.modelEnum ?? existing.modelEnum ?? null,
    maxTokens: incoming.maxTokens ?? existing.maxTokens ?? null,
    maxOutputTokens: incoming.maxOutputTokens ?? existing.maxOutputTokens ?? null,
    modelProvider: incoming.modelProvider ?? existing.modelProvider ?? null,
    ...(bestMeta.observedAt > 0 ? { observedAt: bestMeta.observedAt } : {}),
    ...(bestMeta.sourceRank > 0 ? { sourceRank: bestMeta.sourceRank } : {}),
    ...(incoming.isInternal !== undefined
      ? { isInternal: incoming.isInternal }
      : existing.isInternal !== undefined
        ? { isInternal: existing.isInternal }
        : {}),
    ...(incoming.deprecated !== undefined
      ? { deprecated: incoming.deprecated }
      : existing.deprecated !== undefined
        ? { deprecated: existing.deprecated }
        : {}),
    ...(incoming.nonChatSpecialized !== undefined
      ? { nonChatSpecialized: incoming.nonChatSpecialized }
      : existing.nonChatSpecialized !== undefined
        ? { nonChatSpecialized: existing.nonChatSpecialized }
        : {}),
    ...(incoming.inModelSelector !== undefined
      ? { inModelSelector: incoming.inModelSelector }
      : existing.inModelSelector !== undefined
        ? { inModelSelector: existing.inModelSelector }
        : {}),
  };
}

function shouldPreferBaseObservedEntry(
  existing: ObservedIdeModelEntry | undefined,
  incoming: ObservedIdeModelEntry
): boolean {
  if (!existing) return true;
  const existingInternal = existing.isInternal === true || existing.nonChatSpecialized === true || existing.deprecated === true;
  const incomingInternal = incoming.isInternal === true || incoming.nonChatSpecialized === true || incoming.deprecated === true;
  if (existingInternal !== incomingInternal) return !incomingInternal;
  const existingInSel = existing.inModelSelector === true;
  const incomingInSel = incoming.inModelSelector === true;
  if (existingInSel !== incomingInSel) return incomingInSel;
  const existingDisabled = /(?:^|[-_])disabled$/i.test(existing.modelId);
  const incomingDisabled = /(?:^|[-_])disabled$/i.test(incoming.modelId);
  if (existingDisabled !== incomingDisabled) return !incomingDisabled;
  if (!existing.displayName && incoming.displayName) return true;
  if (existing.displayName && !incoming.displayName) return false;
  if (isIncomingStrictlyFresher(existing, incoming)) return true;
  if (isIncomingStrictlyFresher(incoming, existing)) return false;
  if (!existing.maxTokens && incoming.maxTokens) return true;
  return false;
}

export function registerObservedIdeModels(entries: readonly ObservedIdeModelEntry[]): void {
  if (!Array.isArray(entries) || entries.length === 0) return;
  let mappingChanged = false;
  const remoteTakeover = isRemoteAliasesTakeover();
  for (const raw of entries) {
    if (!raw || typeof raw !== 'object') continue;
    const rawId = typeof raw.modelId === 'string' ? raw.modelId.trim() : '';
    const rawAlias = typeof raw.modelOrAlias === 'string' && raw.modelOrAlias.trim() ? raw.modelOrAlias.trim() : null;
    const modelId = rawId || rawAlias || '';
    if (!isSafeCatalogKey(modelId)) continue;
    const modelOrAlias = rawAlias && isSafeCatalogKey(rawAlias) ? rawAlias : null;
    const explicitEnum = typeof raw.modelEnum === 'number' && Number.isSafeInteger(raw.modelEnum) && raw.modelEnum > 0
      ? raw.modelEnum
      : null;
    const modelEnum = explicitEnum
      ?? deriveModelEnumFromPlaceholder(modelOrAlias)
      ?? deriveModelEnumFromPlaceholder(modelId);
    const displayName = typeof raw.displayName === 'string' && raw.displayName.trim().length > 0 && raw.displayName.trim().length <= 128
      ? raw.displayName.trim()
      : null;
    const maxTokens = sanitizeObservedTokenLimit(raw.maxTokens);
    const maxOutputTokens = sanitizeObservedTokenLimit(raw.maxOutputTokens);
    const modelProvider = typeof raw.modelProvider === 'string' && raw.modelProvider.trim().length > 0 && raw.modelProvider.trim().length <= 128
      ? raw.modelProvider.trim()
      : null;
    const observedAt = sanitizeObservedAt(raw.observedAt);
    const sourceRank = sanitizeSourceRank(raw.sourceRank);
    const entry: ObservedIdeModelEntry = {
      modelId,
      displayName,
      modelOrAlias: modelOrAlias ?? (modelEnum !== null && modelEnum > 1000 ? `MODEL_PLACEHOLDER_M${modelEnum - 1000}` : null),
      modelEnum,
      maxTokens,
      maxOutputTokens,
      modelProvider,
      ...(observedAt > 0 ? { observedAt } : {}),
      ...(sourceRank > 0 ? { sourceRank } : {}),
      ...(typeof raw.isInternal === 'boolean' ? { isInternal: raw.isInternal } : {}),
      ...(typeof raw.deprecated === 'boolean' ? { deprecated: raw.deprecated } : {}),
      ...(typeof raw.nonChatSpecialized === 'boolean' ? { nonChatSpecialized: raw.nonChatSpecialized } : {}),
      ...(typeof raw.inModelSelector === 'boolean' || raw.inModelSelector === null ? { inModelSelector: raw.inModelSelector } : {}),
    };

    const strippedId = stripModelProviderPrefix(modelId) || modelId;
    const withoutDisabled = strippedId.replace(/(?:^|[-_])disabled$/i, '').trim();
    const normWithoutDisabled = withoutDisabled ? normalizeModelId(withoutDisabled) : '';
    const baseModelId = normWithoutDisabled
      ? normWithoutDisabled.replace(TIERED_OR_THINKING_EFFORT_SUFFIX_RE, '')
      : '';

    const prevByEnum = modelEnum !== null ? observedByEnum.get(modelEnum) : undefined;
    const mergedByEnum = modelEnum !== null ? mergeObservedEntry(prevByEnum, entry) : entry;
    if (modelEnum !== null) {
      if (
        !prevByEnum ||
        prevByEnum.modelId !== mergedByEnum.modelId ||
        prevByEnum.modelOrAlias !== mergedByEnum.modelOrAlias ||
        prevByEnum.displayName !== mergedByEnum.displayName
      ) {
        mappingChanged = true;
      }
      observedByEnum.set(modelEnum, mergedByEnum);
    }

    const indexExact = (k: string | null | undefined, overwrite: boolean) => {
      if (!k) return;
      const lower = k.trim().toLowerCase();
      if (!isSafeCatalogKey(lower)) return;
      const prev = observedByExactKey.get(lower);
      if (!prev || overwrite || shouldPreferBaseObservedEntry(prev, mergedByEnum)) {
        observedByExactKey.set(lower, mergeObservedEntry(prev, mergedByEnum));
      }
    };

    const isDisabledId = /(?:^|[-_])disabled$/i.test(strippedId);
    indexExact(modelId, true);
    indexExact(strippedId, true);
    if (withoutDisabled && withoutDisabled !== strippedId) {
      indexExact(withoutDisabled, !isDisabledId);
    }
    if (normWithoutDisabled && normWithoutDisabled !== withoutDisabled.toLowerCase()) {
      indexExact(normWithoutDisabled, !isDisabledId);
    }
    if (mergedByEnum.modelOrAlias) {
      indexExact(mergedByEnum.modelOrAlias, true);
    }

    const isWrapperOrPlaceholder = !baseModelId
      || PLACEHOLDER_ENUM_RE.test(withoutDisabled)
      || AMBIGUOUS_ORCHESTRATOR_WRAPPER_RE.test(withoutDisabled)
      || AMBIGUOUS_ORCHESTRATOR_WRAPPER_RE.test(baseModelId);

    let preferIncomingBase = false;
    if (!isWrapperOrPlaceholder && isSafeCatalogKey(baseModelId)) {
      const prevBase = observedByBaseKey.get(baseModelId);
      if (!prevBase) mappingChanged = true;
      preferIncomingBase = shouldPreferBaseObservedEntry(prevBase, mergedByEnum);
      const nextBase = preferIncomingBase
        ? mergeObservedEntry(prevBase, mergedByEnum)
        : mergeObservedEntry(mergedByEnum, prevBase!);
      observedByBaseKey.set(baseModelId, nextBase);
    }

    if (displayName) {
      const lowerDisp = displayName.toLowerCase();
      if (isSafeCatalogKey(lowerDisp)) {
        const prevDisp = observedByDisplayName.get(lowerDisp);
        if (!prevDisp || shouldPreferBaseObservedEntry(prevDisp, mergedByEnum)) {
          observedByDisplayName.set(lowerDisp, mergeObservedEntry(prevDisp, mergedByEnum));
        }
      }
      if (!isOrchestratorDisplayName(displayName)) {
        const strippedDisp = stripDisplayEffortSuffix(displayName);
        const lowerStripped = strippedDisp.toLowerCase();
        if (isSafeCatalogKey(lowerStripped) && lowerStripped !== lowerDisp) {
          const prevStripped = observedByDisplayName.get(lowerStripped);
          if (!prevStripped || shouldPreferBaseObservedEntry(prevStripped, mergedByEnum)) {
            observedByDisplayName.set(lowerStripped, mergeObservedEntry(prevStripped, mergedByEnum));
          }
        }
      }
    }

    // Alias mapping: MODEL_PLACEHOLDER_M* -> canonical base model ID
    const aliasKey = mergedByEnum.modelOrAlias;
    if (aliasKey && isSafeCatalogKey(aliasKey) && !isWrapperOrPlaceholder && isSafeCatalogKey(baseModelId)) {
      const aliasTarget =
        (Object.hasOwn(remoteAliases, baseModelId) ? remoteAliases[baseModelId] : undefined)
        ?? (!remoteTakeover && Object.hasOwn(MODEL_PRICE_ALIASES, baseModelId) ? MODEL_PRICE_ALIASES[baseModelId] : undefined)
        ?? baseModelId;
      if (aliasTarget && isSafeCatalogKey(aliasTarget) && !PLACEHOLDER_ENUM_RE.test(aliasTarget)) {
        const lowerAliasKey = aliasKey.toLowerCase();
        if (
          (Object.hasOwn(observedAliases, aliasKey) ? observedAliases[aliasKey] : undefined) !== aliasTarget ||
          (Object.hasOwn(observedAliases, lowerAliasKey) ? observedAliases[lowerAliasKey] : undefined) !== aliasTarget
        ) {
          mappingChanged = true;
        }
        observedAliases[aliasKey] = aliasTarget;
        observedAliases[lowerAliasKey] = aliasTarget;
      }
    }

    // Display name mapping (skip raw-id-as-label, internal, non-chat & deprecated models)
    const setObservedDisplay = (targetKey: string, nextDisplay: string, forceOverwrite: boolean): void => {
      const lowerKey = targetKey.toLowerCase();
      const prevMeta = observedDisplayMeta.get(lowerKey);
      const hasMeta = Boolean(prevMeta && (prevMeta.observedAt > 0 || prevMeta.sourceRank > 0));
      const inHasMeta = observedAt > 0 || sourceRank > 0;
      const allowWrite =
        !Object.hasOwn(observedDisplayNames, targetKey) ||
        forceOverwrite ||
        (hasMeta && inHasMeta
          ? compareFreshness(sourceRank, observedAt, prevMeta!.sourceRank, prevMeta!.observedAt) >= 0
          : !hasMeta);
      if (!allowWrite) return;
      if ((Object.hasOwn(observedDisplayNames, targetKey) ? observedDisplayNames[targetKey] : undefined) !== nextDisplay) {
        mappingChanged = true;
      }
      observedDisplayNames[targetKey] = nextDisplay;
      if (inHasMeta || !hasMeta) {
        const nextMeta = prevMeta && compareFreshness(prevMeta.sourceRank, prevMeta.observedAt, sourceRank, observedAt) > 0
          ? prevMeta
          : { observedAt, sourceRank };
        observedDisplayMeta.set(lowerKey, nextMeta);
      }
    };

    if (displayName && entry.isInternal !== true && entry.nonChatSpecialized !== true && entry.deprecated !== true) {
      if (displayName.toLowerCase() !== modelId.toLowerCase()) {
        setObservedDisplay(modelId, displayName, false);
        setObservedDisplay(modelId.toLowerCase(), displayName, false);
      }
      if (aliasKey && displayName.toLowerCase() !== aliasKey.toLowerCase()) {
        setObservedDisplay(aliasKey, displayName, false);
        setObservedDisplay(aliasKey.toLowerCase(), displayName, false);
      }
      if (!isWrapperOrPlaceholder && !isOrchestratorDisplayName(displayName) && isSafeCatalogKey(baseModelId)) {
        const cleanBaseDisp = stripDisplayEffortSuffix(displayName);
        if (cleanBaseDisp && cleanBaseDisp.toLowerCase() !== baseModelId.toLowerCase()) {
          setObservedDisplay(baseModelId, cleanBaseDisp, preferIncomingBase);
        }
      }
    }
  }
  if (mappingChanged) {
    bumpModelMappingEpoch();
  }
}

export function resolveObservedModelByEnum(modelEnum: number): ObservedIdeModelEntry | null {
  if (typeof modelEnum !== 'number' || !Number.isSafeInteger(modelEnum) || modelEnum <= 0) return null;
  return observedByEnum.get(modelEnum) ?? null;
}

export function resolveObservedModelByIdOrAlias(raw: string): ObservedIdeModelEntry | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (!isSafeCatalogKey(lower)) return null;

  const direct = observedByExactKey.get(lower);
  if (direct) return direct;

  const enumFromRaw = deriveModelEnumFromPlaceholder(trimmed);
  if (enumFromRaw !== null) {
    const byEnum = observedByEnum.get(enumFromRaw);
    if (byEnum) return byEnum;
  }

  const stripped = stripModelProviderPrefix(trimmed) || trimmed;
  const strippedLower = stripped.toLowerCase();
  if (strippedLower !== lower && isSafeCatalogKey(strippedLower)) {
    const byStripped = observedByExactKey.get(strippedLower);
    if (byStripped) return byStripped;
  }

  const withoutDisabled = stripped.replace(/(?:^|[-_])disabled$/i, '').trim();
  const norm = withoutDisabled ? normalizeModelId(withoutDisabled) : '';
  if (norm && isSafeCatalogKey(norm)) {
    const byNorm = observedByExactKey.get(norm);
    if (byNorm) return byNorm;
    const base = norm.replace(TIERED_OR_THINKING_EFFORT_SUFFIX_RE, '');
    if (base && isSafeCatalogKey(base)) {
      const byBase = observedByBaseKey.get(base) ?? observedByExactKey.get(base);
      if (byBase) return byBase;
    }
  }

  const byDisplay = observedByDisplayName.get(lower);
  if (byDisplay) return byDisplay;

  const strippedDisp = stripDisplayEffortSuffix(trimmed).toLowerCase();
  if (strippedDisp && strippedDisp !== lower && isSafeCatalogKey(strippedDisp)) {
    const byStrippedDisp = observedByDisplayName.get(strippedDisp);
    if (byStrippedDisp) return byStrippedDisp;
  }

  return null;
}

export function getObservedDisplayMeta(key: string): ObservedDisplayMeta | undefined {
  if (!key || !isSafeCatalogKey(key)) return undefined;
  const lower = key.toLowerCase();
  const displayName = Object.hasOwn(observedDisplayNames, key)
    ? observedDisplayNames[key]
    : Object.hasOwn(observedDisplayNames, lower)
      ? observedDisplayNames[lower]
      : undefined;
  if (!displayName) return undefined;
  const meta = observedDisplayMeta.get(lower);
  return {
    displayName,
    observedAt: meta?.observedAt ?? 0,
    sourceRank: meta?.sourceRank ?? 0,
  };
}

export function clearObservedIdeModelsForTest(): void {
  const hadAny =
    observedByEnum.size > 0 ||
    observedByExactKey.size > 0 ||
    observedByBaseKey.size > 0 ||
    observedByDisplayName.size > 0 ||
    observedDisplayMeta.size > 0 ||
    Object.keys(observedAliases).length > 0 ||
    Object.keys(observedDisplayNames).length > 0;
  observedByEnum.clear();
  observedByExactKey.clear();
  observedByBaseKey.clear();
  observedByDisplayName.clear();
  observedDisplayMeta.clear();
  for (const key of Object.keys(observedAliases)) {
    delete observedAliases[key];
  }
  for (const key of Object.keys(observedDisplayNames)) {
    delete observedDisplayNames[key];
  }
  if (hadAny) {
    bumpModelMappingEpoch();
  }
}
