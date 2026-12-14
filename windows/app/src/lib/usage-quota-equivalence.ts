import { translate, type ResolvedLocale } from './i18n';
import { baseModelKey, foldThinkingVariants } from './format';
import type { ModelUsageRaw, UsagePeriodSummaryData } from './types';

const CLAUDE_POOL_OPENAI_O_SERIES_RE = /(?:^|[^a-z0-9])o[134](?:$|[^a-z0-9])/;
const ORCHESTRATOR_META_RE = /(?:^|[^a-z0-9])(orchestrator|coordinator)(?:$|[^a-z0-9])/;
const GEMINI_VERSIONED_CODENAME_RE = /^gemini[-_\s]*[0-9]+(?:\.[0-9]+)?[-_\s]+([a-z0-9][a-z0-9-]*)$/;
const GENERIC_GEMINI_TIER_TOKENS = new Set([
  'pro',
  'flash',
  'ultra',
  'nano',
  'lite',
  'default',
  'exp',
  'preview',
  'trial',
  'high',
  'low',
  'medium',
  'minimal',
  'max',
  'thinking',
]);

export interface UsageQuotaCycleOption {
  readonly id: string;
  readonly window: '5h' | 'weekly';
  readonly familyKey: string;
  readonly familyTitle: string;
  readonly menuTitle: string;
  readonly buttonShortTitle: string;
  readonly trendTitle: string;
  readonly subtitle: string;
  readonly metaText: string;
  readonly rangeSummaryText: string;
  readonly countdownText: string;
  readonly startSec: number | null;
  readonly endExclusiveSec: number | null;
  readonly resetTimeIso: string | null;
  readonly isAvailable: boolean;
  readonly targetAccountId: string | null;
  readonly remainingPct: number | null;
  readonly isStale: boolean;
  readonly isExpired: boolean;
  readonly isIdle: boolean;
  readonly includedSubfamilies?: readonly string[];
  readonly excludedSubfamilies?: readonly string[];
}

export type QuotaPoolEstimateStatus =
  | 'ready'
  | 'stale'
  | 'idle'
  | 'unavailable'
  | 'low_sample'
  | 'no_ledger'
  | 'ledger_error';

export interface QuotaPoolEstimate {
  readonly option: UsageQuotaCycleOption;
  readonly status: QuotaPoolEstimateStatus;
  readonly remainingPct: number | null;
  readonly usedPct: number | null;
  readonly poolUsd: number;
  readonly poolTokens: number;
  readonly impliedFullUsd: number | null;
  readonly impliedFullTokens: number | null;
  readonly cacheRatePct: number | null;
  readonly isRough: boolean;
  readonly isPartialPricing: boolean;
  readonly isUnpriced: boolean;
  readonly matchedModelCount: number;
}

const FIVE_HOUR_SEC = 5 * 3600;
const WEEKLY_SEC = 7 * 86_400;


function matchesWordBoundedToken(token: string, haystack: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`).test(haystack);
}

function matchesStandalonePoolToken(poolKey: string, haystack: string, compactHaystack: string): boolean {
  const fk = poolKey.trim().toLowerCase();
  if (!fk) return false;
  if (matchesWordBoundedToken(fk, haystack)) return true;
  const spacedFk = fk.replace(/[-_]+/g, ' ');
  if (spacedFk !== fk && matchesWordBoundedToken(spacedFk, haystack)) return true;
  const match = fk.match(GEMINI_VERSIONED_CODENAME_RE);
  if (match && match[1]) {
    const codename = match[1].trim();
    const codenameTokens = codename.split(/[-\s]+/).filter(Boolean);
    if (
      codename.length >= 3 &&
      codenameTokens.length > 0 &&
      !codenameTokens.every((tok) => GENERIC_GEMINI_TIER_TOKENS.has(tok))
    ) {
      if (matchesWordBoundedToken(codename, haystack)) return true;
      const spacedCode = codename.replace(/-/g, ' ');
      if (spacedCode !== codename && matchesWordBoundedToken(spacedCode, haystack)) return true;
    }
  }
  const compactFk = fk.replace(/[^a-z0-9]+/g, '');
  if (compactFk.length >= 3 && compactHaystack === compactFk) return true;
  return false;
}

/**
 * Pure model-to-quota-pool matcher matching macOS Swift implementation 1:1.
 */
export function modelMatchesQuotaPool(
  familyKey: string,
  modelName: string,
  modelId?: string,
  poolHints?: {
    includedSubfamilies?: readonly string[];
    excludedSubfamilies?: readonly string[];
  },
): boolean {
  const haystack = `${modelName ?? ''} ${modelId ?? ''}`.toLowerCase();
  if (!haystack.trim()) return false;
  if (ORCHESTRATOR_META_RE.test(haystack)) return false;

  const fk = familyKey.trim().toLowerCase();
  if (!fk || fk === 'all') return true;

  const compactHaystack = haystack.replace(/[^a-z0-9]+/g, '');
  const included = poolHints?.includedSubfamilies ?? [];
  const excluded = poolHints?.excludedSubfamilies ?? [];

  for (const sub of excluded) {
    if (matchesStandalonePoolToken(sub, haystack, compactHaystack)) return false;
  }
  for (const sub of included) {
    if (matchesStandalonePoolToken(sub, haystack, compactHaystack)) return true;
  }

  if (fk === 'gemini') {
    return (
      haystack.includes('gemini') &&
      !haystack.includes('argon') &&
      !haystack.includes('carbon') &&
      !haystack.includes('claude') &&
      !haystack.includes('gpt') &&
      !haystack.includes('openai')
    );
  }

  if (fk === 'claude') {
    return (
      haystack.includes('claude') ||
      haystack.includes('sonnet') ||
      haystack.includes('opus') ||
      haystack.includes('haiku') ||
      haystack.includes('gpt') ||
      haystack.includes('openai') ||
      CLAUDE_POOL_OPENAI_O_SERIES_RE.test(haystack)
    );
  }

  return matchesStandalonePoolToken(fk, haystack, compactHaystack);
}

/**
 * Pure quota pool 100% equivalence estimator matching macOS Swift 4-guardrail pipeline 1:1:
 * stale/expired -> idle (isIdle or remaining >= 100) -> unavailable -> usedPct < 5 (low_sample)
 * -> ledger_error -> poolTokens <= 0 (no_ledger) -> ready.
 */
export function evaluateQuotaPoolEquivalence(
  option: UsageQuotaCycleOption,
  models: ModelUsageRaw[],
  ledgerFailed = false,
  forceUnavailable = false,
): QuotaPoolEstimate {
  const remainingPct =
    option.remainingPct !== null && Number.isFinite(option.remainingPct)
      ? Math.min(100, Math.max(0, Math.round(option.remainingPct)))
      : null;
  const usedPct = remainingPct !== null ? Math.min(100, Math.max(0, 100 - remainingPct)) : null;

  const baseEmpty = (status: QuotaPoolEstimateStatus): QuotaPoolEstimate => ({
    option,
    status,
    remainingPct,
    usedPct,
    poolUsd: 0,
    poolTokens: 0,
    impliedFullUsd: null,
    impliedFullTokens: null,
    cacheRatePct: null,
    isRough: false,
    isPartialPricing: false,
    isUnpriced: false,
    matchedModelCount: 0,
  });

  if (forceUnavailable) {
    return {
      ...baseEmpty('unavailable'),
      remainingPct: 0,
      usedPct: 0,
    };
  }
  if (option.isStale || option.isExpired) {
    return baseEmpty('stale');
  }
  if (option.isIdle || (remainingPct !== null && remainingPct >= 100)) {
    return {
      ...baseEmpty('idle'),
      remainingPct: 100,
      usedPct: 0,
    };
  }
  if (
    !option.isAvailable ||
    option.startSec === null ||
    option.endExclusiveSec === null ||
    option.endExclusiveSec <= option.startSec ||
    remainingPct === null ||
    usedPct === null
  ) {
    return baseEmpty('unavailable');
  }

  if (usedPct < 5) {
    return {
      ...baseEmpty('low_sample'),
      remainingPct,
      usedPct,
    };
  }

  if (ledgerFailed) {
    return baseEmpty('ledger_error');
  }

  let poolUsd = 0;
  let poolTokens = 0;
  let promptTokens = 0;
  let cachedTokens = 0;
  let cacheWriteTokens = 0;
  let unpricedTokens = 0;
  let anyPriced = false;
  let anyUnpriced = false;
  let matchedModelCount = 0;

  for (const m of models) {
    const modelName = String(m.model ?? '').trim();
    const modelId = String(m.modelId ?? m.model_id ?? m.pricingKey ?? '').trim();
    if (
      !modelMatchesQuotaPool(option.familyKey, modelName, modelId, {
        includedSubfamilies: option.includedSubfamilies,
        excludedSubfamilies: option.excludedSubfamilies,
      })
    ) {
      continue;
    }

    const total = Math.max(0, Number(m.totalTokens ?? m.total_tokens ?? 0) || 0);
    const prompt = Math.max(0, Number(m.promptTokens ?? m.input_tokens ?? m.inputTokens ?? 0) || 0);
    const cached = Math.max(0, Number(m.cachedTokens ?? m.cached_tokens ?? m.cacheReadTokens ?? m.cache_read_tokens ?? 0) || 0);
    const cacheWrite = Math.max(0, Number(m.cacheWriteTokens ?? m.cache_write_tokens ?? 0) || 0);
    const usd = Math.max(0, Number(m.estimatedUsd ?? m.estimated_usd ?? 0) || 0);
    const unpriced = Math.max(0, Number(m.unpricedTokens ?? m.unpriced_tokens ?? 0) || 0);

    if (total <= 0 && usd <= 0) continue;

    matchedModelCount += 1;
    poolTokens += total;
    promptTokens += prompt;
    cachedTokens += cached;
    cacheWriteTokens += cacheWrite;
    poolUsd += usd;

    const pricingStatus = String(m.pricingStatus ?? m.pricing_status ?? '').trim().toLowerCase();
    const itemPartial = m.partiallyPriced === true || m.partially_priced === true || pricingStatus === 'partial';
    const isExplicitUnpriced = m.priced === false || pricingStatus === 'unpriced';
    const itemPriced =
      m.priced ?? (!isExplicitUnpriced && (usd > 0 || (unpriced === 0 && total > 0)));
    if (itemPartial) {
      anyPriced = true;
      anyUnpriced = true;
      unpricedTokens += unpriced > 0 ? unpriced : 0;
    } else if (itemPriced && !isExplicitUnpriced) {
      anyPriced = true;
      if (unpriced > 0) {
        anyUnpriced = true;
        unpricedTokens += unpriced;
      }
    } else {
      anyUnpriced = true;
      unpricedTokens += unpriced > 0 ? unpriced : total;
    }
  }

  const cacheDenom = promptTokens + cachedTokens + cacheWriteTokens;
  const cacheRatePct = cacheDenom > 0 ? Math.min(100, Math.max(0, Math.round((cachedTokens / cacheDenom) * 100))) : null;

  if (poolTokens <= 0) {
    return {
      option,
      status: 'no_ledger',
      remainingPct,
      usedPct,
      poolUsd: 0,
      poolTokens: 0,
      impliedFullUsd: null,
      impliedFullTokens: null,
      cacheRatePct: null,
      isRough: false,
      isPartialPricing: false,
      isUnpriced: false,
      matchedModelCount: 0,
    };
  }

  const ratio = usedPct / 100;
  const isUnpriced = !anyPriced && poolUsd <= 0;
  const isPartialPricing = !isUnpriced && (anyUnpriced || unpricedTokens > 0);
  const impliedFullUsd = isUnpriced ? null : poolUsd / ratio;
  const impliedFullTokens = Math.round(poolTokens / ratio);
  const isRough = usedPct < 15;

  return {
    option,
    status: 'ready',
    remainingPct,
    usedPct,
    poolUsd,
    poolTokens,
    impliedFullUsd,
    impliedFullTokens,
    cacheRatePct,
    isRough,
    isPartialPricing,
    isUnpriced,
    matchedModelCount,
  };
}
