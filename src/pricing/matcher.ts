import {
  normalizeModelId,
  stripModelProviderPrefix,
  THINKING_EFFORT_SUFFIX_TOKENS,
} from '../model-identity.js';
import {
  getEffectiveActiveModelKeys,
  getEffectiveFeedModelKeys,
  getEffectiveModelPriceAlias,
  getModelMappingEpoch,
  getRemoteRegistryRevision,
} from '../model-catalog.js';
import { resolvePricingForTimestamp } from './temporal-pricing.js';
import { DEFAULT_API_PRICES, type ApiPricing, type ApiPricingEntry } from './types.js';

const SORTED_DEFAULT_PRICE_KEYS = Object.keys(DEFAULT_API_PRICES).sort((a, b) => b.length - a.length);
const PRICING_TABLE_SORTED_KEYS_CACHE = new WeakMap<object, readonly string[]>();
const PRICING_LOOKUP_CACHE = new WeakMap<
  object,
  { stamp: string; entries: Map<string, { key: string; entry: ApiPricingEntry } | null> }
>();
const MAX_PRICING_LOOKUP_CACHE_ENTRIES = 512;
const EXTRA_KEYS_SORTED_CACHE = new WeakMap<object, { size: number; keys: readonly string[] }>();

const SUFFIX_VARIANT_RE = new RegExp(
  `^(?:tiered(?:-(?:${THINKING_EFFORT_SUFFIX_TOKENS}|latest|preview|trial))?|(?:${THINKING_EFFORT_SUFFIX_TOKENS}|latest|preview|trial|\\d{8}|\\d{4}-\\d{2}-\\d{2}|\\d{3}))(?:-thinking)?(?:-(?:\\d{8}|\\d{4}-\\d{2}-\\d{2}|\\d{2}-\\d{2}))?$`
);

export const LEGACY_INTERNAL_TRIAL_LITE_IDS = new Set([
  'gemini-3.1-flash-lite',
  'gemini-4-argon-trial',
]);

function getSortedPricingTableKeys(pricingTable: Record<string, ApiPricingEntry>): readonly string[] {
  if (pricingTable === DEFAULT_API_PRICES) return SORTED_DEFAULT_PRICE_KEYS;
  let cached = PRICING_TABLE_SORTED_KEYS_CACHE.get(pricingTable);
  if (!cached) {
    const union = new Set<string>(SORTED_DEFAULT_PRICE_KEYS);
    for (const k of Object.keys(pricingTable)) {
      const norm = normalizeModelId(k);
      if (norm) union.add(norm);
    }
    cached = [...union].sort((a, b) => b.length - a.length);
    PRICING_TABLE_SORTED_KEYS_CACHE.set(pricingTable, cached);
  }
  return cached;
}

export function getSortedExtraPricingKeys(extraKeys?: Iterable<string>): readonly string[] {
  if (!extraKeys) return SORTED_DEFAULT_PRICE_KEYS;
  const cacheableSize = extraKeys instanceof Set
    ? extraKeys.size
    : Array.isArray(extraKeys)
      ? extraKeys.length
      : -1;
  if (cacheableSize >= 0) {
    const hit = EXTRA_KEYS_SORTED_CACHE.get(extraKeys as object);
    if (hit && hit.size === cacheableSize) {
      return hit.keys;
    }
  }
  const union = new Set<string>(SORTED_DEFAULT_PRICE_KEYS);
  for (const rawKey of extraKeys) {
    const norm = normalizeModelId(String(rawKey));
    if (norm) union.add(norm);
  }
  const sorted = union.size === SORTED_DEFAULT_PRICE_KEYS.length
    ? SORTED_DEFAULT_PRICE_KEYS
    : [...union].sort((a, b) => b.length - a.length);
  if (cacheableSize >= 0) {
    EXTRA_KEYS_SORTED_CACHE.set(extraKeys as object, { size: cacheableSize, keys: sorted });
  }
  return sorted;
}

export function matchPricingKeysWithCandidates(modelName: string, sortedCandidateKeys: readonly string[]): string {
  if (!modelName || modelName.includes('未知模型') || modelName.toLowerCase().includes('unknown')) {
    return '';
  }
  const directAlias = getEffectiveModelPriceAlias(modelName);
  if (directAlias) return directAlias;
  // Only audited suffixes may inherit a base model price. Custom/experimental suffixes stay unknown.
  const lower = normalizeModelId(modelName);
  const lowerAlias = getEffectiveModelPriceAlias(lower);
  if (lowerAlias) return lowerAlias;
  for (const key of sortedCandidateKeys) {
    if (lower === key) return key;
    if (lower.startsWith(key + '-') && SUFFIX_VARIANT_RE.test(lower.slice(key.length + 1))) return key;
  }
  return lower;
}

/**
 * 模型价格归一化匹配算法（支持叠加远端/自定义价格表候选键）
 */
export function matchPricingKeys(modelName: string, extraKeys?: Iterable<string>): string {
  return matchPricingKeysWithCandidates(modelName, getSortedExtraPricingKeys(extraKeys));
}

export function lookupPricingEntry(
  pricingTable: Record<string, ApiPricingEntry>,
  modelName: string
): { key: string; entry: ApiPricingEntry } | null {
  if (!modelName || modelName.includes('未知模型') || modelName.toLowerCase().includes('unknown')) {
    return null;
  }
  const stamp = `${getModelMappingEpoch()}:${getRemoteRegistryRevision()}`;
  let bucket = PRICING_LOOKUP_CACHE.get(pricingTable);
  if (!bucket || bucket.stamp !== stamp) {
    bucket = { stamp, entries: new Map() };
    PRICING_LOOKUP_CACHE.set(pricingTable, bucket);
  }
  if (bucket.entries.has(modelName)) {
    return bucket.entries.get(modelName) ?? null;
  }
  const resolved = computePricingEntry(pricingTable, modelName);
  if (bucket.entries.size >= MAX_PRICING_LOOKUP_CACHE_ENTRIES) {
    bucket.entries.clear();
  }
  bucket.entries.set(modelName, resolved);
  return resolved;
}

function computePricingEntry(
  pricingTable: Record<string, ApiPricingEntry>,
  modelName: string
): { key: string; entry: ApiPricingEntry } | null {
  if (Object.hasOwn(pricingTable, modelName)) {
    const direct = pricingTable[modelName];
    if (direct) return { key: modelName, entry: direct };
  }
  const normalizedDirect = normalizeModelId(modelName);
  if (normalizedDirect && Object.hasOwn(pricingTable, normalizedDirect) && pricingTable[normalizedDirect]) {
    return { key: normalizedDirect, entry: pricingTable[normalizedDirect]! };
  }
  const canonicalKey = matchPricingKeysWithCandidates(modelName, getSortedPricingTableKeys(pricingTable));
  if (canonicalKey && Object.hasOwn(pricingTable, canonicalKey) && pricingTable[canonicalKey]) {
    return { key: canonicalKey, entry: pricingTable[canonicalKey]! };
  }
  return null;
}

export function resolvePricingFromTable(
  pricingTable: Record<string, ApiPricingEntry>,
  modelName: string,
  timestampSeconds: number
): ApiPricing | null {
  const found = lookupPricingEntry(pricingTable, modelName);
  if (!found) return null;
  return resolvePricingForTimestamp(found.entry, timestampSeconds, found.key);
}

export function buildKnownPricedKeys(
  rawPricingTable?: Record<string, ApiPricingEntry> | null,
  extraPricingKeys?: Iterable<string>
): Set<string> {
  const known = new Set<string>();
  for (const k of getEffectiveFeedModelKeys()) {
    const norm = normalizeModelId(k);
    if (norm) known.add(norm);
  }
  if (rawPricingTable) {
    for (const k of Object.keys(rawPricingTable)) {
      const norm = normalizeModelId(k);
      if (norm) known.add(norm);
    }
  }
  if (extraPricingKeys) {
    for (const rawKey of extraPricingKeys) {
      const norm = normalizeModelId(String(rawKey));
      if (norm) known.add(norm);
    }
  }
  return known;
}

export function isPricedCatalogFlashLiteModel(
  rawId: string,
  canonicalKey: string,
  knownPricedKeys: ReadonlySet<string>
): boolean {
  const id = stripModelProviderPrefix(String(rawId ?? '')).trim();
  if (!id) return false;
  if (
    /^(?:chat_|tab_|model_placeholder_)/i.test(id) ||
    /(?:^|[-_])(?:image|tiered|safety[-_]le|control|exp[-_][a-z0-9]+|trial)(?:$|[-_])/i.test(id)
  ) {
    return false;
  }
  const normId = normalizeModelId(id);
  const normKey = normalizeModelId(canonicalKey);
  if (
    !normId ||
    LEGACY_INTERNAL_TRIAL_LITE_IDS.has(normId) ||
    (normKey && LEGACY_INTERNAL_TRIAL_LITE_IDS.has(normKey))
  ) {
    return false;
  }
  if (!/(?:^|[-_])flash[-_]lite(?:$|[-_])/i.test(id)) {
    return false;
  }
  return knownPricedKeys.has(normId) || (Boolean(normKey) && knownPricedKeys.has(normKey));
}

export function isTieredVariantModelId(rawId: string): boolean {
  const id = stripModelProviderPrefix(String(rawId ?? '')).trim();
  if (!id) return false;
  if (
    /^(?:chat_|tab_)/i.test(id) ||
    /(?:^|[-_])(?:image|flash[-_]lite|safety[-_]le|control|exp[-_][a-z0-9]+|trial)(?:$|[-_])/i.test(id)
  ) {
    return false;
  }
  return /(?:^|[-_])tiered(?:$|[-_])/i.test(id);
}

export function isInternalNonChatModelId(rawId: string): boolean {
  const id = stripModelProviderPrefix(String(rawId ?? '')).trim();
  if (!id) return false;
  return (
    /^(?:chat_|tab_)/i.test(id) ||
    /(?:^|[-_])(?:image|flash[-_]lite|tiered|safety[-_]le|control|exp[-_][a-z0-9]+|trial)(?:$|[-_])/i.test(id)
  );
}

export function canonicalActivePricingKeys(
  modelIds: Iterable<string> | null | undefined,
  extraPricingKeys?: Iterable<string>
): Set<string> {
  const source = modelIds ? Array.from(modelIds) : [];
  const effectiveActive = new Set(Array.from(getEffectiveActiveModelKeys(), (k) => normalizeModelId(k)));
  const knownPricedKeys = buildKnownPricedKeys(DEFAULT_API_PRICES, extraPricingKeys);
  const sortedCandidates = getSortedExtraPricingKeys(extraPricingKeys);
  const keys = new Set<string>();
  for (const rawId of source) {
    const trimmed = String(rawId).trim();
    if (!trimmed) continue;
    const baseId = trimmed.replace(/(?:^|[-_])disabled$/i, '').trim();
    const normBase = normalizeModelId(baseId);
    const matched = matchPricingKeysWithCandidates(baseId, sortedCandidates);
    const isPricedFlashLite = isPricedCatalogFlashLiteModel(baseId, matched, knownPricedKeys);
    const isActiveTieredVariant = isTieredVariantModelId(baseId) && effectiveActive.has(matched);
    if (!baseId || (!effectiveActive.has(normBase) && !isActiveTieredVariant && !isPricedFlashLite && isInternalNonChatModelId(baseId))) continue;
    if (matched) keys.add(matched);
  }
  if (keys.size === 0) {
    for (const key of getEffectiveActiveModelKeys()) keys.add(key);
  }
  return keys;
}
