import {
  ACTIVE_MODEL_KEYS,
  FEED_MODEL_KEYS,
  FORBIDDEN_KEYS,
  MODEL_NAMES,
  MODEL_PRICE_ALIASES,
  bumpModelMappingEpoch,
  isSafeCatalogKey,
} from './bundled.js';

const MIN_REMOTE_CAPACITY_TOKENS = 4_096;
const MAX_REMOTE_CAPACITY_TOKENS = 10_000_000;

export interface RemoteModelMetadataSpec {
  displayName?: string;
  capacityTokens?: number;
}

export const remoteAliases: Record<string, string> = Object.create(null);
export const remoteModelSpecs: Record<string, RemoteModelMetadataSpec> = Object.create(null);
let remoteActiveModelKeys: readonly string[] | null = null;
let remoteFeedModelKeys: readonly string[] | null = null;
let remoteAliasesTakeover = false;
let remoteFeedUpdatedAtSec: number | null = null;
let remoteRegistryRevision = 0;

function parseUpdatedAtSec(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e11 ? Math.floor(raw / 1000) : Math.floor(raw);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw.trim());
    if (Number.isFinite(ms) && ms > 0) {
      return Math.floor(ms / 1000);
    }
  }
  return null;
}

export function isRemoteAliasesTakeover(): boolean {
  return remoteAliasesTakeover;
}

export function getRemoteFeedUpdatedAtSec(): number | null {
  return remoteFeedUpdatedAtSec;
}

export function getRemoteRegistryRevision(): number {
  return remoteRegistryRevision;
}

export function sanitizeRemoteModelMetadata(raw: unknown): {
  aliases?: Record<string, string>;
  models?: Record<string, RemoteModelMetadataSpec>;
  activeModels?: string[];
  feedModels?: string[];
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const source = raw as Record<string, unknown>;
  let aliasesOut: Record<string, string> | undefined;
  if (source.aliases && typeof source.aliases === 'object' && !Array.isArray(source.aliases)) {
    aliasesOut = {};
    for (const [aliasKey, targetVal] of Object.entries(source.aliases as Record<string, unknown>)) {
      const cleanAlias = aliasKey.trim();
      const cleanTarget = typeof targetVal === 'string' ? targetVal.trim() : '';
      if (!isSafeCatalogKey(cleanAlias) || !isSafeCatalogKey(cleanTarget)) continue;
      aliasesOut[cleanAlias] = cleanTarget;
    }
  }
  let modelsOut: Record<string, RemoteModelMetadataSpec> | undefined;
  if (source.models && typeof source.models === 'object' && !Array.isArray(source.models)) {
    for (const [modelKey, metaVal] of Object.entries(source.models as Record<string, unknown>)) {
      const cleanKey = modelKey.trim().toLowerCase();
      if (!isSafeCatalogKey(cleanKey) || !metaVal || typeof metaVal !== 'object' || Array.isArray(metaVal)) continue;
      const rec = metaVal as Record<string, unknown>;
      const displayName = typeof rec.displayName === 'string' && rec.displayName.trim().length > 0 && rec.displayName.trim().length <= 128
        ? rec.displayName.trim()
        : undefined;
      const rawCap = rec.capacityTokens;
      const capacityTokens = typeof rawCap === 'number'
        && Number.isSafeInteger(rawCap)
        && rawCap >= MIN_REMOTE_CAPACITY_TOKENS
        && rawCap <= MAX_REMOTE_CAPACITY_TOKENS
        ? rawCap
        : undefined;
      if (!displayName && capacityTokens === undefined) continue;
      modelsOut ??= {};
      modelsOut[cleanKey] = {
        ...(displayName ? { displayName } : {}),
        ...(capacityTokens !== undefined ? { capacityTokens } : {}),
      };
    }
  }
  let activeModelsOut: string[] | undefined;
  if (Array.isArray(source.activeModels)) {
    const seen = new Set<string>();
    for (const item of source.activeModels) {
      const cleanKey = typeof item === 'string' ? item.trim() : '';
      if (!isSafeCatalogKey(cleanKey) || seen.has(cleanKey)) continue;
      seen.add(cleanKey);
      activeModelsOut ??= [];
      activeModelsOut.push(cleanKey);
    }
  }
  let feedModelsOut: string[] | undefined;
  if (Array.isArray(source.feedModels)) {
    const seen = new Set<string>();
    for (const item of source.feedModels) {
      const cleanKey = typeof item === 'string' ? item.trim() : '';
      if (!isSafeCatalogKey(cleanKey) || seen.has(cleanKey)) continue;
      seen.add(cleanKey);
      feedModelsOut ??= [];
      feedModelsOut.push(cleanKey);
    }
  }
  return {
    ...(aliasesOut !== undefined ? { aliases: aliasesOut } : {}),
    ...(modelsOut ? { models: modelsOut } : {}),
    ...(activeModelsOut ? { activeModels: activeModelsOut } : {}),
    ...(feedModelsOut ? { feedModels: feedModelsOut } : {}),
  };
}

function applyRemoteModelMetadata(
  raw: unknown,
  options?: { onlyNewEntries?: boolean; authoritativeSnapshot?: boolean; updatedAt?: string | number | null }
): boolean {
  const sanitized = sanitizeRemoteModelMetadata(raw);
  const rawRecord = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
  const parsedUpdatedAt = parseUpdatedAtSec(
    options?.updatedAt ?? rawRecord?.feedUpdatedAt ?? rawRecord?.updatedAt
  );
  const onlyNew = options?.onlyNewEntries === true;
  const authoritative = options?.authoritativeSnapshot === true && !onlyNew;
  let mappingChanged = false;
  let registryTouched = false;
  if (parsedUpdatedAt !== null && parsedUpdatedAt !== remoteFeedUpdatedAtSec && (!onlyNew || remoteFeedUpdatedAtSec === null)) {
    remoteFeedUpdatedAtSec = parsedUpdatedAt;
    mappingChanged = true;
    registryTouched = true;
  }
  if (sanitized.aliases) {
    if (authoritative && !remoteAliasesTakeover) {
      remoteAliasesTakeover = true;
      mappingChanged = true;
      registryTouched = true;
    }
    for (const [aliasKey, target] of Object.entries(sanitized.aliases)) {
      if (onlyNew && Object.hasOwn(MODEL_PRICE_ALIASES, aliasKey)) continue;
      const lowerKey = aliasKey.toLowerCase();
      if (
        (Object.hasOwn(remoteAliases, aliasKey) ? remoteAliases[aliasKey] : undefined) !== target ||
        (Object.hasOwn(remoteAliases, lowerKey) ? remoteAliases[lowerKey] : undefined) !== target
      ) {
        mappingChanged = true;
        registryTouched = true;
      }
      remoteAliases[aliasKey] = target;
      remoteAliases[lowerKey] = target;
    }
  }
  if (sanitized.models) {
    for (const [modelKey, spec] of Object.entries(sanitized.models)) {
      if (onlyNew && Object.hasOwn(MODEL_NAMES, modelKey)) continue;
      const prevSpec = Object.hasOwn(remoteModelSpecs, modelKey) ? remoteModelSpecs[modelKey] : undefined;
      if (!prevSpec || prevSpec.capacityTokens !== spec.capacityTokens) {
        registryTouched = true;
      }
      if (spec.displayName !== undefined && prevSpec?.displayName !== spec.displayName) {
        mappingChanged = true;
        registryTouched = true;
      }
      remoteModelSpecs[modelKey] = {
        ...(prevSpec ?? {}),
        ...spec,
      };
    }
  }
  if (sanitized.activeModels && sanitized.activeModels.length > 0 && !onlyNew) {
    remoteActiveModelKeys = Object.freeze([...sanitized.activeModels]);
  }
  if (sanitized.feedModels && sanitized.feedModels.length > 0 && !onlyNew) {
    remoteFeedModelKeys = Object.freeze([...sanitized.feedModels]);
  }
  if (registryTouched) {
    remoteRegistryRevision += 1;
  }
  return mappingChanged;
}

export function registerRemoteModelMetadata(
  raw: unknown,
  options?: { onlyNewEntries?: boolean; authoritativeSnapshot?: boolean; updatedAt?: string | number | null }
): void {
  if (applyRemoteModelMetadata(raw, options)) {
    bumpModelMappingEpoch();
  }
}

export function resetAndRegisterRemoteModelMetadata(
  raw: unknown,
  options?: { onlyNewEntries?: boolean; authoritativeSnapshot?: boolean; updatedAt?: string | number | null }
): void {
  const prevAliases = Object.entries(remoteAliases).sort(([a], [b]) => a.localeCompare(b));
  const prevSpecs = Object.entries(remoteModelSpecs)
    .map(([k, v]) => [k, v?.displayName ?? ''] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  const prevTakeover = remoteAliasesTakeover;
  const prevUpdatedAtSec = remoteFeedUpdatedAtSec;
  for (const key of Object.keys(remoteAliases)) {
    delete remoteAliases[key];
  }
  for (const key of Object.keys(remoteModelSpecs)) {
    delete remoteModelSpecs[key];
  }
  remoteActiveModelKeys = null;
  remoteFeedModelKeys = null;
  remoteAliasesTakeover = false;
  remoteFeedUpdatedAtSec = null;
  remoteRegistryRevision += 1;
  applyRemoteModelMetadata(raw, options);
  const nextAliases = Object.entries(remoteAliases).sort(([a], [b]) => a.localeCompare(b));
  const nextSpecs = Object.entries(remoteModelSpecs)
    .map(([k, v]) => [k, v?.displayName ?? ''] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  const changed =
    prevTakeover !== remoteAliasesTakeover ||
    prevUpdatedAtSec !== remoteFeedUpdatedAtSec ||
    prevAliases.length !== nextAliases.length ||
    prevSpecs.length !== nextSpecs.length ||
    prevAliases.some(([k, v], i) => nextAliases[i]?.[0] !== k || nextAliases[i]?.[1] !== v) ||
    prevSpecs.some(([k, v], i) => nextSpecs[i]?.[0] !== k || nextSpecs[i]?.[1] !== v);
  if (changed) {
    bumpModelMappingEpoch();
  }
}

export function getEffectiveActiveModelKeys(): readonly string[] {
  return remoteActiveModelKeys ?? ACTIVE_MODEL_KEYS;
}

export function getEffectiveFeedModelKeys(): readonly string[] {
  return remoteFeedModelKeys ?? FEED_MODEL_KEYS;
}

export function getRemoteModelSpec(normalizedId: string): RemoteModelMetadataSpec | undefined {
  if (!normalizedId || FORBIDDEN_KEYS.has(normalizedId)) return undefined;
  const lower = normalizedId.toLowerCase();
  return Object.hasOwn(remoteModelSpecs, lower) ? remoteModelSpecs[lower] : undefined;
}
