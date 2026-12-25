import {
  normalizeModelId,
  stripModelProviderPrefix,
  THINKING_EFFORT_DISPLAY_TOKENS,
  THINKING_EFFORT_SUFFIX_RE,
  TIERED_OR_THINKING_EFFORT_SUFFIX_RE,
} from '../model-identity.js';
import {
  FORBIDDEN_KEYS,
  MODEL_NAMES,
  MODEL_PRICE_ALIASES,
  getModelMappingEpoch,
  isSafeCatalogKey,
} from './bundled.js';
import {
  getRemoteFeedUpdatedAtSec,
  getRemoteModelSpec,
  getRemoteRegistryRevision,
  isRemoteAliasesTakeover,
  remoteAliases,
  remoteModelSpecs,
} from './remote-registry.js';
import {
  OBSERVED_SOURCE_RANK,
  getObservedDisplayMeta,
  observedAliases,
  observedByBaseKey,
  observedDisplayNames,
} from './observed-registry.js';

let cachedAliasKeysStamp = '';
let cachedAliasKeys: readonly string[] | null = null;

export function getEffectiveModelAliasKeys(): string[] {
  const stamp = `${getModelMappingEpoch()}:${getRemoteRegistryRevision()}`;
  if (cachedAliasKeys && cachedAliasKeysStamp === stamp) {
    return [...cachedAliasKeys];
  }
  const aliasKeys = isRemoteAliasesTakeover()
    ? Object.keys(remoteAliases)
    : [...Object.keys(MODEL_PRICE_ALIASES), ...Object.keys(remoteAliases)];
  const built = Array.from(new Set([
    ...Object.keys(MODEL_NAMES),
    ...aliasKeys,
    ...Object.keys(remoteModelSpecs),
    ...Object.keys(observedAliases),
    ...observedByBaseKey.keys(),
  ]));
  cachedAliasKeys = built;
  cachedAliasKeysStamp = stamp;
  return [...built];
}

const PLACEHOLDER_DISPLAY_RE = /^MODEL_PLACEHOLDER_M\d+$/i;

function shouldPreferLiveObservedOverRemote(
  observed: { displayName: string; observedAt: number; sourceRank: number } | undefined,
  remoteUpdatedAtSec: number | null,
): boolean {
  if (!observed?.displayName || PLACEHOLDER_DISPLAY_RE.test(observed.displayName)) return false;
  if (observed.sourceRank < OBSERVED_SOURCE_RANK.snapshot || observed.observedAt <= 0) return false;
  if (remoteUpdatedAtSec !== null && remoteUpdatedAtSec > observed.observedAt) return false;
  return true;
}

export function getEffectiveModelDisplayName(key: string): string {
  if (!key || FORBIDDEN_KEYS.has(key)) return key;
  const lower = key.toLowerCase();
  const remoteName = getRemoteModelSpec(key)?.displayName;
  const observedMeta = getObservedDisplayMeta(key) ?? getObservedDisplayMeta(lower);
  const remoteUpdatedAtSec = getRemoteFeedUpdatedAtSec();
  if (shouldPreferLiveObservedOverRemote(observedMeta, remoteUpdatedAtSec)) {
    return observedMeta!.displayName;
  }
  const bundledName = Object.hasOwn(MODEL_NAMES, key)
    ? MODEL_NAMES[key]
    : Object.hasOwn(MODEL_NAMES, lower)
      ? MODEL_NAMES[lower]
      : undefined;
  return remoteName
    ?? bundledName
    ?? observedMeta?.displayName
    ?? (Object.hasOwn(observedDisplayNames, key) ? observedDisplayNames[key] : undefined)
    ?? (Object.hasOwn(observedDisplayNames, lower) ? observedDisplayNames[lower] : undefined)
    ?? key;
}

const USAGE_DISPLAY_EFFORT_PAREN_RE = new RegExp(
  `\\s*[（(]\\s*(?:${THINKING_EFFORT_DISPLAY_TOKENS})\\s*[）)]\\s*$`,
  'i',
);

/**
 * Resolve official UI display name for usage rows while keeping canonical model IDs intact.
 * Exact bundled raw self-maps (e.g. `gemini-3.8-flash-tiered`, `gemini-4-argon-trial`, `gemini-3.8-flash-n`)
 * remain verbatim; effort-bearing keys strip trailing thinking qualifiers so effort badges do not duplicate.
 */
export function getUsageModelDisplayName(rawModel: string): string {
  if (typeof rawModel !== 'string') return '';
  const trimmed = rawModel.trim();
  if (!trimmed || FORBIDDEN_KEYS.has(trimmed)) return trimmed;
  const lower = trimmed.toLowerCase();
  if (Object.hasOwn(MODEL_NAMES, trimmed) && MODEL_NAMES[trimmed] === trimmed) return trimmed;
  if (Object.hasOwn(MODEL_NAMES, lower) && MODEL_NAMES[lower] === lower) return trimmed;
  const exact = getEffectiveModelDisplayName(trimmed);
  if (exact !== trimmed) {
    return exact.replace(USAGE_DISPLAY_EFFORT_PAREN_RE, '').trim() || exact;
  }
  const stripped = trimmed.replace(THINKING_EFFORT_SUFFIX_RE, '');
  if (stripped && stripped !== trimmed) {
    const baseDisplay = getEffectiveModelDisplayName(stripped);
    if (baseDisplay !== stripped) {
      return baseDisplay.replace(USAGE_DISPLAY_EFFORT_PAREN_RE, '').trim() || baseDisplay;
    }
  }
  return trimmed;
}

const MODEL_SLUG_RE = /^[a-z][a-z0-9]*(?:[-_][a-z0-9.]+)+$/;
const MODEL_SLUG_WORDS: Record<string, string> = {
  gpt: 'GPT', oss: 'OSS', ai: 'AI', xl: 'XL', vl: 'VL', it: 'IT', exp: 'Exp',
};

/**
 * 目录未收录的小写模型 slug 兜底美化（仅用于展示，不改变任何账本键）：
 * `gemini-3-pro` → `Gemini 3 Pro`，`claude-sonnet-4-6` → `Claude Sonnet 4.6`，`gpt-5-mini` → `GPT-5 Mini`。
 * 非 slug 形态（含大写、无分隔符、占位符）原样返回。
 */
export function prettifyModelSlug(key: string): string {
  if (!key || !MODEL_SLUG_RE.test(key)) return key;
  const parts = key.split(/[-_]+/).filter(Boolean);
  const out: string[] = [];
  for (const part of parts) {
    const prev = out[out.length - 1];
    if (/^\d+$/.test(part) && prev !== undefined && /^\d+(?:\.\d+)?$/.test(prev) && !prev.includes('.')) {
      out[out.length - 1] = `${prev}.${part}`; // 连续纯数字段合并为版本号：4-6 → 4.6
      continue;
    }
    if (/^\d/.test(part) && prev === 'GPT') {
      out[out.length - 1] = `GPT-${part}`;
      continue;
    }
    out.push(MODEL_SLUG_WORDS[part] ?? (/^\d/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1)));
  }
  return out.join(' ');
}

/**
 * 仅依据受信任公开目录（内置 `MODEL_NAMES`、受控远端 `remoteModelSpecs` 及公开别名）解析展示名；
 * 严格排除本机 Live IDE `observedDisplayNames`/`observedAliases`，防止私有代号或项目名透传至公开报告与 SVG 海报。
 */
export function getTrustedPublicModelDisplayName(key: string): string | null {
  if (!isSafeCatalogKey(key)) return null;
  const trimmed = key.trim();
  if (!trimmed || /[\u0000-\u001F\u007F/\\]/.test(trimmed)) return null;
  const remoteTakeover = isRemoteAliasesTakeover();

  const tryDirectTrusted = (candidate: string): string | null => {
    if (!isSafeCatalogKey(candidate)) return null;
    const candLower = candidate.toLowerCase();
    const spec = getRemoteModelSpec(candLower);
    if (spec?.displayName && spec.displayName.trim()) {
      const disp = spec.displayName.trim();
      return disp === candidate || disp.toLowerCase() === candLower ? prettifyModelSlug(disp) : disp;
    }
    if (Object.hasOwn(MODEL_NAMES, candidate)) {
      const disp = MODEL_NAMES[candidate]!.trim();
      return disp === candidate ? prettifyModelSlug(disp) : disp;
    }
    if (Object.hasOwn(MODEL_NAMES, candLower)) {
      const disp = MODEL_NAMES[candLower]!.trim();
      return disp === candLower ? prettifyModelSlug(disp) : disp;
    }
    return null;
  };

  const resolveTrustedAlias = (candidate: string): string | undefined => {
    if (!isSafeCatalogKey(candidate)) return undefined;
    const candLower = candidate.toLowerCase();
    if (Object.hasOwn(remoteAliases, candidate)) return remoteAliases[candidate];
    if (Object.hasOwn(remoteAliases, candLower)) return remoteAliases[candLower];
    if (!remoteTakeover) {
      if (Object.hasOwn(MODEL_PRICE_ALIASES, candidate)) return MODEL_PRICE_ALIASES[candidate];
      if (Object.hasOwn(MODEL_PRICE_ALIASES, candLower)) return MODEL_PRICE_ALIASES[candLower];
    }
    return undefined;
  };

  const stripped = stripModelProviderPrefix(trimmed) || trimmed;
  const normalized = normalizeModelId(stripped);
  const withoutEffort = normalized ? normalized.replace(TIERED_OR_THINKING_EFFORT_SUFFIX_RE, '') : '';
  const candidates = Array.from(
    new Set([trimmed, trimmed.toLowerCase(), stripped, stripped.toLowerCase(), normalized, withoutEffort].filter(Boolean))
  );

  for (const cand of candidates) {
    const direct = tryDirectTrusted(cand);
    if (direct) return direct;
    const aliased = resolveTrustedAlias(cand);
    if (aliased) {
      const viaAlias = tryDirectTrusted(aliased);
      if (viaAlias) return viaAlias;
    }
  }
  return null;
}

let cachedTrustedDisplayEpoch = -1;
let cachedTrustedDisplayMap: Map<string, string> | null = null;

function getTrustedPublicDisplayIndex(): Map<string, string> {
  const epoch = getModelMappingEpoch();
  if (cachedTrustedDisplayMap && cachedTrustedDisplayEpoch === epoch) {
    return cachedTrustedDisplayMap;
  }
  const index = new Map<string, string>();
  const resolveCanonical = (key: string, val: string): string => {
    const cleanVal = val.trim();
    return cleanVal === key || cleanVal.toLowerCase() === key.toLowerCase()
      ? prettifyModelSlug(cleanVal)
      : cleanVal;
  };
  const registerPair = (key: string, rawVal: string) => {
    const cleanVal = rawVal.trim();
    if (!cleanVal) return;
    const canonical = resolveCanonical(key, cleanVal);
    const rawLower = cleanVal.toLowerCase();
    const canonLower = canonical.toLowerCase();
    if (!index.has(rawLower)) index.set(rawLower, canonical);
    if (!index.has(canonLower)) index.set(canonLower, canonical);
  };
  for (const [key, val] of Object.entries(MODEL_NAMES)) {
    if (typeof val === 'string') registerPair(key, val);
  }
  for (const [key, spec] of Object.entries(remoteModelSpecs)) {
    if (typeof spec?.displayName === 'string') registerPair(key, spec.displayName);
  }
  cachedTrustedDisplayMap = index;
  cachedTrustedDisplayEpoch = epoch;
  return index;
}

/** 解析规范公开展示名（匹配内置 `MODEL_NAMES` 或受控远端 `remoteModelSpecs` 的值，并返回规范大小写形式）。 */
export function getCanonicalTrustedPublicDisplayValue(displayName: string): string | null {
  if (typeof displayName !== 'string') return null;
  const trimmed = displayName.trim();
  if (!trimmed || /[\u0000-\u001F\u007F/\\]/.test(trimmed)) return null;
  return getTrustedPublicDisplayIndex().get(trimmed.toLowerCase()) ?? null;
}

let cachedCatalogDisplayToIdStamp = '';
let cachedCatalogDisplayToIdMap: Map<string, string> | null = null;

function getCatalogDisplayToIdIndex(): Map<string, string> {
  const stamp = `${getModelMappingEpoch()}:${getRemoteRegistryRevision()}`;
  if (cachedCatalogDisplayToIdMap && cachedCatalogDisplayToIdStamp === stamp) {
    return cachedCatalogDisplayToIdMap;
  }
  const index = new Map<string, string>();
  for (const [key, val] of Object.entries(MODEL_NAMES)) {
    if (typeof val !== 'string') continue;
    const cleanVal = val.trim().toLowerCase();
    if (!cleanVal || cleanVal === key.toLowerCase()) continue;
    if (!index.has(cleanVal)) index.set(cleanVal, key);
  }
  for (const [key, spec] of Object.entries(remoteModelSpecs)) {
    if (typeof spec?.displayName !== 'string') continue;
    const cleanVal = spec.displayName.trim().toLowerCase();
    if (!cleanVal || cleanVal === key.toLowerCase()) continue;
    index.set(cleanVal, key);
  }
  cachedCatalogDisplayToIdMap = index;
  cachedCatalogDisplayToIdStamp = stamp;
  return index;
}

/** 根据内置 `MODEL_NAMES` 或受控远端 `remoteModelSpecs` 的展示名反向解析规范模型 ID（如 `Gemini Neon` -> `gemini-4-neon`）。 */
export function resolveCatalogModelIdByDisplayName(displayName: string): string | null {
  if (typeof displayName !== 'string') return null;
  const trimmed = displayName.trim();
  if (!trimmed || /[\u0000-\u001F\u007F/\\]/.test(trimmed)) return null;
  return getCatalogDisplayToIdIndex().get(trimmed.toLowerCase()) ?? null;
}

export function getEffectiveModelPriceAlias(key: string): string | undefined {
  if (!key || FORBIDDEN_KEYS.has(key)) return undefined;
  if (Object.hasOwn(remoteAliases, key)) return remoteAliases[key];
  const lower = key.toLowerCase();
  if (Object.hasOwn(remoteAliases, lower)) return remoteAliases[lower];
  const remoteTakeover = isRemoteAliasesTakeover();
  const obsAlias = Object.hasOwn(observedAliases, key)
    ? observedAliases[key]
    : Object.hasOwn(observedAliases, lower)
      ? observedAliases[lower]
      : undefined;
  if (obsAlias) {
    const obsLower = obsAlias.toLowerCase();
    if (Object.hasOwn(remoteAliases, obsAlias)) return remoteAliases[obsAlias];
    if (Object.hasOwn(remoteAliases, obsLower)) return remoteAliases[obsLower];
    if (!remoteTakeover) {
      if (Object.hasOwn(MODEL_PRICE_ALIASES, obsAlias)) return MODEL_PRICE_ALIASES[obsAlias];
      if (Object.hasOwn(MODEL_PRICE_ALIASES, obsLower)) return MODEL_PRICE_ALIASES[obsLower];
    }
    return obsAlias;
  }
  if (remoteTakeover) return undefined;
  if (Object.hasOwn(MODEL_PRICE_ALIASES, key)) return MODEL_PRICE_ALIASES[key];
  if (Object.hasOwn(MODEL_PRICE_ALIASES, lower)) return MODEL_PRICE_ALIASES[lower];
  return undefined;
}
