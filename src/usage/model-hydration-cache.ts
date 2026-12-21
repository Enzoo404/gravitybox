import { getActiveLocale } from '../i18n.js';
import { getModelMappingEpoch } from '../model-catalog.js';
import { extractThinkingEffort, normalizeThinkingEffort, type ThinkingEffortLevel } from '../model-identity.js';
import { resolveDatabaseModelFullName } from '../usage-types.js';

const MAX_HYDRATED_MODEL_CACHE_ENTRIES = 2048;

export interface HydratedModelInfo {
  readonly resolved: string;
  readonly inferredEffort?: ThinkingEffortLevel;
  readonly effort?: ThinkingEffortLevel;
}

export interface ResolveHydratedModelOptions {
  readonly canonicalUnknown?: boolean;
}

let cacheEpoch = -1;
let cacheLocale = '';
const hydratedModelCache = new Map<string, HydratedModelInfo>();
const canonicalHydratedModelCache = new Map<string, HydratedModelInfo>();

function ensureCacheFresh(): void {
  const epoch = getModelMappingEpoch();
  const locale = getActiveLocale();
  if (epoch !== cacheEpoch || locale !== cacheLocale) {
    hydratedModelCache.clear();
    canonicalHydratedModelCache.clear();
    cacheEpoch = epoch;
    cacheLocale = locale;
  }
}

export function clearModelHydrationCache(): void {
  hydratedModelCache.clear();
  canonicalHydratedModelCache.clear();
  cacheEpoch = -1;
  cacheLocale = '';
}

export function getModelHydrationCacheSize(): number {
  return hydratedModelCache.size + canonicalHydratedModelCache.size;
}

function setBoundedCacheEntry(store: Map<string, HydratedModelInfo>, key: string, value: HydratedModelInfo): void {
  if (store.size >= MAX_HYDRATED_MODEL_CACHE_ENTRIES) {
    const oldestKey = store.keys().next().value;
    if (oldestKey !== undefined) {
      store.delete(oldestKey);
    }
  }
  store.set(key, value);
}

/**
 * Resolve canonical database model full name and thinking effort with a bounded
 * cache keyed by raw model string and automatically invalidated on
 * `getModelMappingEpoch()` or `getActiveLocale()` changes.
 */
export function resolveHydratedModelInfo(
  rawModel: string | null | undefined,
  rawEffort?: unknown,
  options?: ResolveHydratedModelOptions,
): HydratedModelInfo {
  ensureCacheFresh();
  const modelKey = typeof rawModel === 'string' ? rawModel : '';
  const useCanonicalUnknown = options?.canonicalUnknown === true;
  const store = useCanonicalUnknown ? canonicalHydratedModelCache : hydratedModelCache;
  let base = store.get(modelKey);
  if (!base) {
    const resolved = useCanonicalUnknown
      ? resolveDatabaseModelFullName(modelKey, null, undefined, { canonicalUnknown: true })
      : resolveDatabaseModelFullName(modelKey, null);
    const inferredEffort = modelKey ? extractThinkingEffort(modelKey) : undefined;
    base = {
      resolved,
      inferredEffort,
      effort: inferredEffort,
    };
    setBoundedCacheEntry(store, modelKey, base);
  }
  if (rawEffort === undefined || rawEffort === null || rawEffort === '') {
    return base;
  }
  const normalizedEffort = normalizeThinkingEffort(rawEffort);
  if (normalizedEffort === undefined || normalizedEffort === base.inferredEffort) {
    return base;
  }
  return {
    resolved: base.resolved,
    inferredEffort: base.inferredEffort,
    effort: normalizedEffort,
  };
}
