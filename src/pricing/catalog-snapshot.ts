import {
  normalizeModelId,
  stripModelProviderPrefix,
  THINKING_EFFORT_DISPLAY_TOKENS,
  THINKING_EFFORT_SUFFIX_TOKENS,
  TIERED_OR_THINKING_EFFORT_SUFFIX_RE,
} from '../model-identity.js';
import {
  getEffectiveActiveModelKeys,
  getEffectiveFeedModelKeys,
  getEffectiveModelDisplayName,
} from '../model-catalog.js';
import { getActiveLocale } from '../i18n.js';
import { resolveDynamicOrchestratorModel } from '../usage-types.js';
import {
  DEFAULT_API_PRICES,
  POOL_ACCOUNT_CLOUD_MAX_AGE_SEC,
  POOL_ACCOUNT_LIVE_MAX_AGE_SEC,
  type ApiPricing,
  type ApiPricingEntry,
  type ModelCatalogEntryMeta,
  type PricingCatalogModelInput,
  type PricingCatalogSnapshotResult,
  type ResolvePricingCatalogSnapshotInput,
  type UnpricedLiveModelEntry,
} from './types.js';
import { priceStatus, resolvePricingForTimestamp } from './temporal-pricing.js';
import {
  LEGACY_INTERNAL_TRIAL_LITE_IDS,
  buildKnownPricedKeys,
  getSortedExtraPricingKeys,
  isInternalNonChatModelId,
  isPricedCatalogFlashLiteModel,
  isTieredVariantModelId,
  lookupPricingEntry,
  matchPricingKeysWithCandidates,
} from './matcher.js';
import { localizePricingTable } from './provenance-i18n.js';

const FORBIDDEN_CATALOG_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CATALOG_TIER_ORDER: Record<string, number> = {
  ULTRA: 0,
  ENTERPRISE: 1,
  TEAM: 2,
  PRO: 3,
  PLUS: 4,
  FREE: 5,
};

const NON_COMMERCIAL_TIER_SENTINELS_RE =
  /^(?:unknown|none|null|undefined|unspecified|default|n\/a|na|empty|other)$/i;
const INTERNAL_NON_TIER_WORD_RE = /\b(?:prototype|internal|debug|test)\b/i;

export function sanitizeFallbackTierLabel(rawTier: unknown): string {
  const raw = typeof rawTier === 'string' ? rawTier.trim() : '';
  if (!raw || raw.length > 48) return '';
  if (INTERNAL_NON_TIER_WORD_RE.test(raw)) return '';
  const cleaned = raw
    .replace(/^(?:g1|agy|google[\s_-]*ai|google[\s_-]*one|antigravity)[\s_-]+/i, '')
    .replace(/[\s_-]+(?:tier|plan)$/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || cleaned.length > 32 || !/[a-z]/i.test(cleaned)) return '';
  if (cleaned.split(' ').length > 3) return '';
  if (NON_COMMERCIAL_TIER_SENTINELS_RE.test(cleaned) || INTERNAL_NON_TIER_WORD_RE.test(cleaned)) {
    return '';
  }
  return cleaned.toUpperCase();
}

export function normalizeCatalogTierLabel(rawTier: unknown): string {
  const text = typeof rawTier === 'string' ? rawTier.trim() : '';
  if (!text) return '';
  const tokenized = text.replace(/[_-]+/g, ' ');
  if (/ultra/i.test(text)) return 'ULTRA';
  if (/enterprise/i.test(text)) return 'ENTERPRISE';
  if (/\b(?:team|teams|business|workspace)\b/i.test(tokenized)) return 'TEAM';
  if (/\bplus\b/i.test(tokenized)) return 'PLUS';
  if (/\b(?:pro|ai\s+premium)\b/i.test(tokenized)) return 'PRO';
  if (/\b(?:free|starter|trial)\b/i.test(tokenized)) return 'FREE';
  return sanitizeFallbackTierLabel(text);
}

export function compareCatalogTiers(a: string, b: string): number {
  const ra = CATALOG_TIER_ORDER[a] ?? 99;
  const rb = CATALOG_TIER_ORDER[b] ?? 99;
  return ra !== rb ? ra - rb : a.localeCompare(b);
}

function resolveCatalogDisplayName(
  key: string,
  observedDisplayName?: string,
  previousDisplayName?: string
): string {
  const catalogName = getEffectiveModelDisplayName(key);
  if (catalogName && catalogName !== key) return catalogName;
  if (observedDisplayName && observedDisplayName.toLowerCase() !== key.toLowerCase()) {
    return observedDisplayName;
  }
  if (previousDisplayName) return previousDisplayName;
  return observedDisplayName || key;
}

type CatalogSourceKind = 'live' | 'snapshot' | 'account_live' | 'account_cloud';

interface ExtractedCatalogCandidate {
  canonicalKey: string;
  resolvedPricing: ApiPricing | null;
  displayName: string;
  disabled: boolean;
  variantLabel?: string;
  isOrchestratorVariant?: boolean;
}

const UNPRICED_THINKING_SUFFIX_LABELS: Record<string, string> = {
  minimal: 'Minimal',
  'extra-low': 'Extra Low',
  extralow: 'Extra Low',
  'x-low': 'Extra Low',
  xlow: 'Extra Low',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  'x-high': 'XHigh',
  extrahigh: 'XHigh',
  extra: 'Extra',
  'extra-high': 'Extra High',
  max: 'Max',
  thinking: 'Thinking',
};

const UNPRICED_VARIANT_ORDER: Record<string, number> = {
  Minimal: -1,
  Low: 0,
  Medium: 1,
  High: 2,
  XHigh: 3,
  Extra: 4,
  'Extra High': 5,
  'Extra Low': 6,
  Max: 7,
  Thinking: 8,
  Orchestrator: 9,
};

const DISPLAY_TIER_PAREN_RE = new RegExp(
  `\\s*[（(]\\s*(?:${THINKING_EFFORT_DISPLAY_TOKENS})\\s*[）)]\\s*$`,
  'i',
);
const DISPLAY_TIER_SPACE_RE = new RegExp(
  `\\s+(?:${THINKING_EFFORT_DISPLAY_TOKENS})\\s*$`,
  'i',
);
const UNPRICED_THINKING_SUFFIX_RE = new RegExp(
  `^(.+?)(?:-tiered)?-(${THINKING_EFFORT_SUFFIX_TOKENS})$`,
  'i',
);

function stripDisplayTierSuffix(displayName: string): string {
  const cleaned = displayName
    .replace(DISPLAY_TIER_PAREN_RE, '')
    .replace(DISPLAY_TIER_SPACE_RE, '')
    .trim();
  return cleaned || displayName;
}

function foldUnpricedLiveCandidate(
  baseId: string,
  canonicalKey: string,
  rawDisplayName: string,
  siblingNormIds: ReadonlySet<string>
): { canonicalKey: string; displayName: string; variantLabel?: string; isOrchestratorVariant?: boolean } {
  const orchestratorTarget = resolveDynamicOrchestratorModel(baseId, rawDisplayName, siblingNormIds);
  if (orchestratorTarget) {
    const isOrchLabel =
      /^(?:Orchestrator\s*[(\uFF08]|Orchestrator\s+)/i.test(rawDisplayName) ||
      /[(\uFF08]\s*Orchestrator\s*[)\uFF09]$/i.test(rawDisplayName);
    return {
      canonicalKey: orchestratorTarget,
      displayName: isOrchLabel ? '' : stripDisplayTierSuffix(rawDisplayName),
      variantLabel: 'Orchestrator',
      isOrchestratorVariant: true,
    };
  }
  if (canonicalKey && !/^(?:chat_|tab_|model_placeholder_)/i.test(canonicalKey)) {
    const suffixMatch = canonicalKey.match(UNPRICED_THINKING_SUFFIX_RE);
    if (suffixMatch) {
      const baseKey = suffixMatch[1]!;
      if (baseKey.length >= 2 && /[a-z0-9]/i.test(baseKey)) {
        const rawSuffix = suffixMatch[2]!.toLowerCase();
        return {
          canonicalKey: baseKey,
          displayName: stripDisplayTierSuffix(rawDisplayName),
          variantLabel: UNPRICED_THINKING_SUFFIX_LABELS[rawSuffix] ?? rawSuffix,
        };
      }
    }
    const bareTieredMatch = canonicalKey.match(/^(.+)-tiered$/i);
    if (bareTieredMatch && bareTieredMatch[1]!.length >= 2 && /[a-z0-9]/i.test(bareTieredMatch[1]!)) {
      return {
        canonicalKey: bareTieredMatch[1]!,
        displayName: stripDisplayTierSuffix(rawDisplayName),
      };
    }
  }
  return { canonicalKey, displayName: rawDisplayName };
}

function isUserVisiblePreviewChatModel(
  sourceKind: CatalogSourceKind,
  baseId: string,
  normBase: string,
  rawDisplayName: string,
  feedModelSet: Set<string>
): boolean {
  if (!normBase || feedModelSet.has(normBase) || LEGACY_INTERNAL_TRIAL_LITE_IDS.has(normBase)) {
    return false;
  }
  const id = stripModelProviderPrefix(baseId).trim();
  if (!id) return false;
  if (
    /^(?:chat_|tab_|model_placeholder_)/i.test(id) ||
    /(?:^|[-_])(?:image|tiered|safety[-_]le|control|exp[-_][a-z0-9]+)(?:$|[-_])/i.test(id)
  ) {
    return false;
  }
  const label = rawDisplayName.trim();
  if (!label || /^model_placeholder_/i.test(label) || label.toLowerCase() === id.toLowerCase()) {
    return false;
  }
  if (sourceKind === 'account_cloud' && !/\s/.test(label)) {
    return false;
  }
  return /(?:^|[-_])(?:flash[-_]lite|trial)(?:$|[-_])/i.test(id);
}

function isOrchestratorCatalogEntry(
  baseId: string,
  rawDisplayName: string,
  siblingNormIds: ReadonlySet<string>
): boolean {
  if (resolveDynamicOrchestratorModel(baseId, rawDisplayName, siblingNormIds)) return true;
  const strippedId = stripModelProviderPrefix(baseId).trim();
  if (/^gemini-pro-orchestrator(?:[-_].*)?$/i.test(strippedId) || /^orchestrator$/i.test(strippedId)) {
    return true;
  }
  const label = rawDisplayName.trim();
  return (
    /^orchestrator(?:\s*[(\uFF08]|\s+|$)/i.test(label) ||
    /[(\uFF08]\s*orchestrator\s*[)\uFF09]$/i.test(label)
  );
}

function extractCatalogModels(
  sourceKind: CatalogSourceKind,
  rawModels: readonly PricingCatalogModelInput[] | null | undefined,
  rawPricingTable: Record<string, ApiPricingEntry>,
  extraKeys: Set<string>,
  effectiveActiveSet: Set<string>,
  feedModelSet: Set<string>,
  knownPricedKeys: ReadonlySet<string>,
  timestampSeconds: number,
  options?: { applyFamilySupersedeFilter?: boolean }
): ExtractedCatalogCandidate[] {
  if (!Array.isArray(rawModels) || rawModels.length === 0) return [];
  const sortedExtraKeys = getSortedExtraPricingKeys(extraKeys);
  const siblingNormIds = new Set<string>();
  for (const m of rawModels) {
    if (!m || typeof m !== 'object') continue;
    if (m.stale === true || m.quota_source === 'carried') continue;
    if (m.is_internal === true || m.isInternal === true || m.deprecated === true || m.non_chat_specialized === true || m.nonChatSpecialized === true) {
      continue;
    }
    const rawId = String(m.model_id ?? m.id ?? m.name ?? m.model_or_alias ?? m.modelOrAlias ?? '').trim();
    if (!rawId) continue;
    const cleaned = normalizeModelId(rawId.replace(/(?:^|[-_])disabled$/i, '').trim())
      .replace(TIERED_OR_THINKING_EFFORT_SUFFIX_RE, '');
    if (cleaned) siblingNormIds.add(cleaned);
  }
  const parsed: ExtractedCatalogCandidate[] = [];
  for (const m of rawModels) {
    if (!m || typeof m !== 'object') continue;
    if (m.stale === true || m.quota_source === 'carried') continue;
    const isUpstreamInternal = m.is_internal === true || m.isInternal === true;
    const isUpstreamDeprecated = m.deprecated === true;
    const isUpstreamNonChat = m.non_chat_specialized === true || m.nonChatSpecialized === true;
    if (isUpstreamInternal || isUpstreamDeprecated || isUpstreamNonChat) continue;
    const rawInSelector = m.in_model_selector ?? m.inModelSelector;
    const explicitlyExcludedFromSelector = rawInSelector === false;
    const explicitlyInSelector = rawInSelector === true;
    const rawId = String(m.model_id ?? m.id ?? m.name ?? m.model_or_alias ?? m.modelOrAlias ?? '').trim();
    if (!rawId) continue;
    const hasDisabledSuffix = /(?:^|[-_])disabled$/i.test(rawId);
    const baseId = rawId.replace(/(?:^|[-_])disabled$/i, '').trim();
    if (!baseId || baseId.includes('未知模型') || baseId.toLowerCase() === 'unknown') continue;
    const normBase = normalizeModelId(baseId);
    const rawDisplayName = typeof (m.display_name ?? m.displayName) === 'string'
      ? String(m.display_name ?? m.displayName).trim()
      : '';
    const foundPricing = lookupPricingEntry(rawPricingTable, baseId);
    const resolvedPricing = foundPricing
      ? resolvePricingForTimestamp(foundPricing.entry, timestampSeconds, foundPricing.key)
      : null;
    const initialKey = foundPricing?.key || matchPricingKeysWithCandidates(baseId, sortedExtraKeys) || normBase;
    if (!initialKey || FORBIDDEN_CATALOG_KEYS.has(initialKey)) continue;
    if (explicitlyExcludedFromSelector && !resolvedPricing && !effectiveActiveSet.has(initialKey)) {
      continue;
    }
    const isPricedFlashLite = isPricedCatalogFlashLiteModel(baseId, initialKey, knownPricedKeys);
    const nonTieredBaseId = stripModelProviderPrefix(baseId)
      .trim()
      .replace(/[-_]tiered(?=$|[-_])/gi, '');
    const isFallbackTieredChatModel =
      (rawInSelector === undefined || rawInSelector === null) &&
      Boolean(nonTieredBaseId) &&
      !isInternalNonChatModelId(nonTieredBaseId);
    const isActiveTieredVariant = isTieredVariantModelId(baseId) && (
      effectiveActiveSet.has(initialKey) ||
      Boolean(resolvedPricing) ||
      explicitlyInSelector ||
      isFallbackTieredChatModel
    );
    if (
      !effectiveActiveSet.has(normBase) &&
      !isActiveTieredVariant &&
      !isPricedFlashLite &&
      isInternalNonChatModelId(baseId) &&
      !isUserVisiblePreviewChatModel(sourceKind, baseId, normBase, rawDisplayName, feedModelSet)
    ) {
      continue;
    }
    const disabled = m.disabled === true || hasDisabledSuffix;
    const isOrchestratorEntry = isOrchestratorCatalogEntry(baseId, rawDisplayName, siblingNormIds);
    const folded = resolvedPricing
      ? {
          canonicalKey: initialKey,
          displayName: rawDisplayName,
          ...(isOrchestratorEntry ? { isOrchestratorVariant: true } : {}),
        }
      : foldUnpricedLiveCandidate(baseId, initialKey, rawDisplayName, siblingNormIds);
    if (!folded.canonicalKey || FORBIDDEN_CATALOG_KEYS.has(folded.canonicalKey)) continue;

    parsed.push({
      canonicalKey: folded.canonicalKey,
      resolvedPricing,
      displayName: folded.displayName,
      disabled,
      ...(folded.variantLabel ? { variantLabel: folded.variantLabel } : {}),
      ...(folded.isOrchestratorVariant ? { isOrchestratorVariant: true } : {}),
    });
  }

  // 剔除已下架模型的孤立 Orchestrator 包装残留（如 language_server 残留 Orchestrator (Argon)，但同源无独立 gemini-4-argon 条目且不在 activeModels 中）
  const standaloneCanonicalKeys = new Set<string>();
  for (const c of parsed) {
    if (!c.isOrchestratorVariant) {
      standaloneCanonicalKeys.add(c.canonicalKey);
    }
  }
  const withoutOrphanRetiredOrchestrators = parsed.filter((c) => {
    if (!c.isOrchestratorVariant) return true;
    return effectiveActiveSet.has(c.canonicalKey) || standaloneCanonicalKeys.has(c.canonicalKey);
  });

  if (sourceKind !== 'account_cloud' && options?.applyFamilySupersedeFilter !== true) {
    return withoutOrphanRetiredOrchestrators;
  }

  const isOpenAiFamily = (key: string): boolean =>
    key.startsWith('gpt-') || /^o(?:[1-9]|[1-9]\d+)(?:$|[-_])/.test(key);
  const hasEnabledActiveClaude = withoutOrphanRetiredOrchestrators.some(
    (c) => !c.disabled && c.canonicalKey.startsWith('claude-') && effectiveActiveSet.has(c.canonicalKey)
  );
  const hasEnabledActiveGemini = withoutOrphanRetiredOrchestrators.some(
    (c) => !c.disabled && c.canonicalKey.startsWith('gemini-') && effectiveActiveSet.has(c.canonicalKey)
  );
  const hasEnabledActiveOpenAi = withoutOrphanRetiredOrchestrators.some(
    (c) => !c.disabled && isOpenAiFamily(c.canonicalKey) && effectiveActiveSet.has(c.canonicalKey)
  );

  return withoutOrphanRetiredOrchestrators.filter((c) => {
    if (effectiveActiveSet.has(c.canonicalKey)) return true;
    // 未出现在官方历史下架名录中的全新模型（如未来新增的 gemini-* / claude-* / gpt-*）在非禁用时直接放行，避免被历史前缀过滤误杀
    if (!feedModelSet.has(c.canonicalKey)) {
      return !c.disabled;
    }
    if (c.canonicalKey.startsWith('claude-')) {
      return !c.disabled && !hasEnabledActiveClaude;
    }
    if (c.canonicalKey.startsWith('gemini-')) {
      return !c.disabled && !hasEnabledActiveGemini;
    }
    if (isOpenAiFamily(c.canonicalKey)) {
      return !c.disabled && !hasEnabledActiveOpenAi;
    }
    return !c.disabled;
  });
}

export function resolvePricingCatalogSnapshot(
  input: ResolvePricingCatalogSnapshotInput = {}
): PricingCatalogSnapshotResult {
  const rawPricingTable = input.rawPricingTable ?? DEFAULT_API_PRICES;
  const effectiveNowMs = input.nowMs ?? (input.timestampSeconds !== undefined ? input.timestampSeconds * 1000 : Date.now());
  const timestampSeconds = input.timestampSeconds ?? Math.floor(effectiveNowMs / 1000);
  const locale = input.locale ?? getActiveLocale();

  const effectiveFeedKeys = getEffectiveFeedModelKeys();
  const publicCandidateKeys = new Set<string>(effectiveFeedKeys);
  if (input.publicPricingKeys) {
    for (const rawKey of input.publicPricingKeys) {
      const k = String(rawKey).trim();
      if (k && !FORBIDDEN_CATALOG_KEYS.has(k)) publicCandidateKeys.add(k);
    }
  }

  const extraKeys = new Set<string>(publicCandidateKeys);
  for (const k of Object.keys(rawPricingTable)) {
    if (k && !FORBIDDEN_CATALOG_KEYS.has(k)) extraKeys.add(k);
  }

  const effectiveActiveList = Array.from(input.activeModelKeys ?? getEffectiveActiveModelKeys())
    .map((k) => String(k).trim())
    .filter((k) => Boolean(k) && !FORBIDDEN_CATALOG_KEYS.has(k));
  const effectiveActiveSet = new Set<string>(effectiveActiveList);
  const feedModelSet = new Set<string>(effectiveFeedKeys);
  const knownPricedKeys = buildKnownPricedKeys(rawPricingTable);

  let primaryKind: CatalogSourceKind | null = null;
  let primaryTier = '';
  let primaryCandidates: ExtractedCatalogCandidate[] = [];

  const liveModelsCount = Array.isArray(input.live?.models) ? input.live.models.length : 0;
  if (liveModelsCount > 0) {
    const extracted = extractCatalogModels(
      'live',
      input.live?.models,
      rawPricingTable,
      extraKeys,
      effectiveActiveSet,
      feedModelSet,
      knownPricedKeys,
      timestampSeconds
    );
    if (extracted.length > 0) {
      primaryKind = 'live';
      primaryTier = normalizeCatalogTierLabel(input.live?.tier);
      primaryCandidates = extracted;
    }
  }

  if (!primaryKind && Array.isArray(input.snapshot?.models) && input.snapshot.models.length > 0) {
    const extracted = extractCatalogModels(
      'snapshot',
      input.snapshot.models,
      rawPricingTable,
      extraKeys,
      effectiveActiveSet,
      feedModelSet,
      knownPricedKeys,
      timestampSeconds
    );
    if (extracted.length > 0) {
      primaryKind = 'snapshot';
      primaryTier = normalizeCatalogTierLabel(input.snapshot.tier);
      primaryCandidates = extracted;
    }
  }

  if (!primaryKind && Array.isArray(input.activeAccount?.models) && input.activeAccount.models.length > 0) {
    const accKind: CatalogSourceKind = input.activeAccount.source === 'live' || input.activeAccount.source === 'account_live'
      ? 'account_live'
      : 'account_cloud';
    const extracted = extractCatalogModels(
      accKind,
      input.activeAccount.models,
      rawPricingTable,
      extraKeys,
      effectiveActiveSet,
      feedModelSet,
      knownPricedKeys,
      timestampSeconds
    );
    if (extracted.length > 0 || accKind === 'account_cloud') {
      primaryKind = accKind;
      primaryTier = normalizeCatalogTierLabel(input.activeAccount.tier);
      primaryCandidates = extracted;
    }
  }

  const primaryPricedMap = new Map<string, { pricing: ApiPricing; enabled: boolean; displayName: string; hostOrder?: number }>();
  const unpricedMap = new Map<string, {
    key: string;
    displayName: string;
    hasNonOrchestratorName: boolean;
    disabled: boolean;
    variants: Set<string>;
  }>();
  const recordUnpricedCandidate = (c: ExtractedCatalogCandidate, disabled: boolean) => {
    const existing = unpricedMap.get(c.canonicalKey);
    const incomingNonOrch = !c.isOrchestratorVariant && Boolean(c.displayName);
    const nextDisplayName = incomingNonOrch || !existing?.hasNonOrchestratorName
      ? resolveCatalogDisplayName(c.canonicalKey, c.displayName, existing?.displayName)
      : existing.displayName;
    const variants = existing?.variants ?? new Set<string>();
    if (c.variantLabel) variants.add(c.variantLabel);
    unpricedMap.set(c.canonicalKey, {
      key: c.canonicalKey,
      displayName: nextDisplayName,
      hasNonOrchestratorName: Boolean(existing?.hasNonOrchestratorName || incomingNonOrch),
      disabled: existing ? (existing.disabled && disabled) : disabled,
      variants,
    });
  };

  const isHostMenuOrdered = primaryKind === 'live' || primaryKind === 'snapshot' || primaryKind === 'account_live';
  if (primaryKind) {
    const allowUnpricedLive = isHostMenuOrdered;
    for (let idx = 0; idx < primaryCandidates.length; idx += 1) {
      const c = primaryCandidates[idx]!;
      if (c.resolvedPricing) {
        const existing = primaryPricedMap.get(c.canonicalKey);
        primaryPricedMap.set(c.canonicalKey, {
          pricing: existing?.pricing ?? c.resolvedPricing,
          enabled: (existing?.enabled ?? false) || !c.disabled,
          displayName: resolveCatalogDisplayName(c.canonicalKey, c.displayName, existing?.displayName),
          ...(existing?.hostOrder !== undefined
            ? { hostOrder: existing.hostOrder }
            : isHostMenuOrdered
              ? { hostOrder: idx }
              : {}),
        });
        unpricedMap.delete(c.canonicalKey);
      } else if (
        !primaryPricedMap.has(c.canonicalKey) &&
        (allowUnpricedLive ||
          (primaryKind === 'account_cloud' && !c.disabled && !feedModelSet.has(c.canonicalKey)))
      ) {
        recordUnpricedCandidate(c, c.disabled);
      }
    }

    if (primaryKind === 'account_cloud') {
      for (const activeKey of effectiveActiveSet) {
        if (primaryPricedMap.has(activeKey)) continue;
        const found = lookupPricingEntry(rawPricingTable, activeKey);
        const resolved = found ? resolvePricingForTimestamp(found.entry, timestampSeconds, found.key) : null;
        if (resolved) {
          primaryPricedMap.set(activeKey, {
            pricing: resolved,
            enabled: false,
            displayName: resolveCatalogDisplayName(activeKey),
          });
        }
      }
    }
  }

  const otherTierMap = new Map<string, { pricing: ApiPricing; displayName: string; tiers: Set<string> }>();
  for (const acc of input.poolAccounts ?? []) {
    if (!acc || !Array.isArray(acc.models) || acc.models.length === 0) continue;
    const accKind: CatalogSourceKind = acc.source === 'live' || acc.source === 'account_live'
      ? 'account_live'
      : 'account_cloud';
    if (typeof acc.lastUpdated === 'number' && Number.isFinite(acc.lastUpdated)) {
      const maxAgeSec = accKind === 'account_live'
        ? POOL_ACCOUNT_LIVE_MAX_AGE_SEC
        : POOL_ACCOUNT_CLOUD_MAX_AGE_SEC;
      if (acc.lastUpdated <= 0 || timestampSeconds - acc.lastUpdated > maxAgeSec) {
        continue;
      }
    }
    const accTier = normalizeCatalogTierLabel(acc.tier);
    const extracted = extractCatalogModels(
      accKind,
      acc.models,
      rawPricingTable,
      extraKeys,
      effectiveActiveSet,
      feedModelSet,
      knownPricedKeys,
      timestampSeconds,
      { applyFamilySupersedeFilter: true }
    );
    for (const c of extracted) {
      if (c.disabled || primaryPricedMap.has(c.canonicalKey)) continue;
      if (!c.resolvedPricing) {
        if (!feedModelSet.has(c.canonicalKey)) {
          recordUnpricedCandidate(c, false);
        }
        continue;
      }
      let bucket = otherTierMap.get(c.canonicalKey);
      if (!bucket) {
        bucket = {
          pricing: c.resolvedPricing,
          displayName: resolveCatalogDisplayName(c.canonicalKey, c.displayName),
          tiers: new Set<string>(),
        };
        otherTierMap.set(c.canonicalKey, bucket);
      }
      if (accTier) bucket.tiers.add(accTier);
    }
  }

  // Cold-start fallback when neither Primary nor standby pool has any models
  if (!primaryKind && otherTierMap.size === 0) {
    for (const activeKey of effectiveActiveSet) {
      const found = lookupPricingEntry(rawPricingTable, activeKey);
      const resolved = found ? resolvePricingForTimestamp(found.entry, timestampSeconds, found.key) : null;
      if (resolved) {
        primaryPricedMap.set(activeKey, {
          pricing: resolved,
          enabled: true,
          displayName: resolveCatalogDisplayName(activeKey),
        });
      }
    }
  }

  const rawActivePrices: Record<string, ApiPricing> = {};
  const rawRetiredPrices: Record<string, ApiPricing> = {};
  const pricingStatus: Record<string, 'confirmed' | 'historical' | 'expired' | 'user'> = {};
  const modelCatalogState: Record<string, ModelCatalogEntryMeta> = {};

  for (const [key, info] of primaryPricedMap.entries()) {
    rawActivePrices[key] = info.pricing;
    pricingStatus[key] = priceStatus(info.pricing, effectiveNowMs);
    modelCatalogState[key] = {
      availability: info.enabled ? 'available' : 'tier_locked',
      displayName: info.displayName,
      ...(info.hostOrder !== undefined ? { hostOrder: info.hostOrder } : {}),
      ...(primaryTier ? { activeTier: primaryTier } : {}),
    };
  }

  for (const [key, info] of otherTierMap.entries()) {
    rawActivePrices[key] = info.pricing;
    pricingStatus[key] = priceStatus(info.pricing, effectiveNowMs);
    const tiers = [...info.tiers].sort(compareCatalogTiers);
    modelCatalogState[key] = {
      availability: 'other_tier_only',
      displayName: info.displayName,
      ...(tiers.length > 0 ? { availableInTiers: tiers } : {}),
      ...(primaryTier ? { activeTier: primaryTier } : {}),
    };
  }

  const unpricedLiveModels: UnpricedLiveModelEntry[] = Array.from(unpricedMap.values()).map((u) => {
    const variants = [...u.variants].sort(
      (a, b) => (UNPRICED_VARIANT_ORDER[a] ?? 99) - (UNPRICED_VARIANT_ORDER[b] ?? 99) || a.localeCompare(b)
    );
    return {
      key: u.key,
      displayName: u.displayName,
      disabled: u.disabled,
      ...(variants.length > 0 ? { variants } : {}),
    };
  });
  for (const u of unpricedLiveModels) {
    modelCatalogState[u.key] = {
      availability: 'unpriced_live',
      displayName: u.displayName,
      ...(primaryTier ? { activeTier: primaryTier } : {}),
    };
  }

  for (const key of publicCandidateKeys) {
    if (!key || FORBIDDEN_CATALOG_KEYS.has(key)) continue;
    const isPricedFlashLite = isPricedCatalogFlashLiteModel(key, key, knownPricedKeys);
    if (!effectiveActiveSet.has(key) && !isPricedFlashLite && isInternalNonChatModelId(key)) continue;
    if (Object.hasOwn(rawActivePrices, key)) continue;
    const entry = Object.hasOwn(rawPricingTable, key) ? rawPricingTable[key] : lookupPricingEntry(rawPricingTable, key)?.entry;
    if (!entry) continue;
    const resolved = resolvePricingForTimestamp(entry, timestampSeconds, key);
    if (!resolved) continue;
    rawRetiredPrices[key] = resolved;
    pricingStatus[key] = priceStatus(resolved, effectiveNowMs);
    modelCatalogState[key] = {
      availability: 'retired',
      displayName: getEffectiveModelDisplayName(key),
    };
  }

  return {
    prices: localizePricingTable(rawActivePrices, locale),
    retiredPrices: localizePricingTable(rawRetiredPrices, locale),
    pricingStatus,
    modelCatalogState,
    unpricedLiveModels,
  };
}
