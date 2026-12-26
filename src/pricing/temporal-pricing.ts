import { bt } from '../i18n.js';
import type {
  ApiPricing,
  ApiPricingContextTier,
  ApiPricingEntry,
  ApiPricingInterval,
} from './types.js';

export function mergeIntervalProvenance(
  iv: ApiPricingInterval,
  baseProv?: ApiPricing['provenance']
): ApiPricing['provenance'] | undefined {
  if (!baseProv) {
    if (!iv.provenance && !iv.validFrom && !iv.validUntil) return undefined;
    const prov: NonNullable<ApiPricing['provenance']> = { ...(iv.provenance ?? {}) };
    if (!prov.validUntil && iv.validUntil) prov.validUntil = iv.validUntil;
    if (!prov.validFrom && iv.validFrom) prov.validFrom = iv.validFrom;
    return prov;
  }
  const mergedProv: NonNullable<ApiPricing['provenance']> = {
    ...baseProv,
    ...(iv.provenance ?? {}),
  };
  if (!iv.provenance?.validUntil) {
    if (iv.validUntil) mergedProv.validUntil = iv.validUntil;
    else delete mergedProv.validUntil;
  }
  if (!iv.provenance?.validFrom) {
    if (iv.validFrom) mergedProv.validFrom = iv.validFrom;
    else delete mergedProv.validFrom;
  }
  return mergedProv;
}

const intervalBoundsCache = new WeakMap<
  ApiPricingInterval,
  { validFrom?: string | null; validUntil?: string | null; fromMs: number; untilMs: number }
>();

export function getIntervalBoundsMs(interval: ApiPricingInterval): { fromMs: number; untilMs: number } {
  const hit = intervalBoundsCache.get(interval);
  if (hit && hit.validFrom === interval.validFrom && hit.validUntil === interval.validUntil) {
    return hit;
  }
  const fromMs = interval.validFrom ? Date.parse(interval.validFrom) : Number.NEGATIVE_INFINITY;
  const untilMs = interval.validUntil ? Date.parse(interval.validUntil) : Number.POSITIVE_INFINITY;
  const next = { validFrom: interval.validFrom, validUntil: interval.validUntil, fromMs, untilMs };
  intervalBoundsCache.set(interval, next);
  return next;
}

function findAdjacentGapIntervalIndex(intervals: ApiPricingInterval[], eventMs: number): number {
  // D09: Only bridge an inter-interval seam (<= 1000ms) when a real succeeding interval exists (e.g. 23:59:59Z -> 00:00:00Z).
  // Isolated expired intervals with validUntil = T must strictly use [validFrom, validUntil) and return null at T / T+1s.
  for (let i = 0; i < intervals.length; i += 1) {
    const iv = intervals[i]!;
    if (!iv.validUntil) continue;
    const { fromMs, untilMs } = getIntervalBoundsMs(iv);
    if (!Number.isFinite(untilMs) || eventMs < fromMs || eventMs < untilMs || eventMs > untilMs + 1000) {
      continue;
    }
    for (let j = 0; j < intervals.length; j += 1) {
      if (j === i) continue;
      const next = intervals[j]!;
      if (!next.validFrom) continue;
      const { fromMs: nextFromMs } = getIntervalBoundsMs(next);
      if (Number.isFinite(nextFromMs) && nextFromMs > untilMs && nextFromMs - untilMs <= 1000 && eventMs < nextFromMs) {
        return i;
      }
    }
  }
  return -1;
}

export function isTemporalPricingEntry(entry: ApiPricingEntry | undefined): boolean {
  if (!entry) return false;
  if (Array.isArray(entry)) return entry.length > 0;
  return Boolean(
    (Array.isArray(entry.intervals) && entry.intervals.length > 0) ||
      entry.provenance?.validFrom ||
      entry.provenance?.validUntil
  );
}

/**
 * 计算当前时刻下价格表中所有时序条目的有效窗口指纹。
 * 用于在跨越 UTC 零点调价/促销到期边界时自动触发 pricingRevision 与多层汇总缓存失效。
 */
export function computeActivePricingWindowSignature(
  rawTable: Record<string, ApiPricingEntry> | null | undefined,
  timestampSeconds = Math.floor(Date.now() / 1000)
): string {
  if (!rawTable || typeof rawTable !== 'object') return '';
  const eventMs = timestampSeconds * 1000;
  const parts: string[] = [];
  const keys = Object.keys(rawTable).sort();
  for (const key of keys) {
    const entry = rawTable[key];
    if (!entry || !isTemporalPricingEntry(entry)) continue;
    const intervals = Array.isArray(entry)
      ? entry
      : (Array.isArray(entry.intervals) && entry.intervals.length > 0 ? entry.intervals : null);
    if (intervals) {
      let matchedIdx = -1;
      for (let i = 0; i < intervals.length; i += 1) {
        const iv = intervals[i]!;
        const { fromMs, untilMs } = getIntervalBoundsMs(iv);
        if (eventMs >= fromMs && eventMs < untilMs) {
          matchedIdx = i;
          break;
        }
      }
      if (matchedIdx < 0) {
        matchedIdx = findAdjacentGapIntervalIndex(intervals, eventMs);
      }
      const matched = matchedIdx >= 0 ? intervals[matchedIdx] : null;
      let expired = false;
      if (matched) {
        const provUntil = matched.provenance?.validUntil;
        if (provUntil) {
          expired = Date.parse(provUntil) <= eventMs;
        } else if (matched.validUntil) {
          expired = getIntervalBoundsMs(matched).untilMs <= eventMs;
        }
      }
      parts.push(`${key}:${matchedIdx}:${expired ? 'e' : 'a'}`);
    } else if (!Array.isArray(entry)) {
      const untilRaw = entry.provenance?.validUntil ?? null;
      const fromRaw = entry.provenance?.validFrom ?? null;
      const beforeFrom = Boolean(fromRaw && eventMs < Date.parse(fromRaw));
      const expired = Boolean(untilRaw && Date.parse(untilRaw) <= eventMs);
      parts.push(`${key}:${beforeFrom ? 'p' : expired ? 'e' : 'a'}`);
    }
  }
  return parts.join(';');
}

export function resolveContextTierPricing(pricing: ApiPricing, promptTokens: number): ApiPricing {
  if (!pricing.contextTiers?.length || !Number.isFinite(promptTokens) || promptTokens < 0) {
    return pricing;
  }
  let matched: ApiPricingContextTier | null = null;
  for (const tier of pricing.contextTiers) {
    const hit = tier.inclusive ? promptTokens >= tier.thresholdTokens : promptTokens > tier.thresholdTokens;
    if (hit && (!matched || tier.thresholdTokens >= matched.thresholdTokens)) {
      matched = tier;
    }
  }
  if (!matched) return pricing;
  return {
    ...pricing,
    input: matched.input,
    output: matched.output,
    cached: matched.cached,
    ...(matched.cacheWrite !== undefined ? { cacheWrite: matched.cacheWrite } : {}),
  };
}

export function resolvePricingForTimestamp(
  entry: ApiPricingEntry | undefined,
  timestampSeconds: number,
  fallbackModelName = ''
): ApiPricing | null {
  if (!entry || !Number.isFinite(timestampSeconds) || timestampSeconds <= 0) return null;
  const intervals: ApiPricingInterval[] | null = Array.isArray(entry)
    ? entry
    : (entry.intervals && Array.isArray(entry.intervals) && entry.intervals.length > 0)
    ? entry.intervals
    : null;

  if (!intervals) {
    if (Array.isArray(entry)) return null;
    const prov = entry.provenance;
    if (prov && (prov.validFrom || prov.validUntil)) {
      const eventMs = timestampSeconds * 1000;
      const fromMs = prov.validFrom ? Date.parse(prov.validFrom) : -Infinity;
      const untilMs = prov.validUntil ? Date.parse(prov.validUntil) : Infinity;
      if ((prov.validFrom && !Number.isFinite(fromMs)) || (prov.validUntil && !Number.isFinite(untilMs))) {
        return null;
      }
      if (eventMs < fromMs || eventMs >= untilMs) {
        return null;
      }
    }
    return entry;
  }
  if (intervals.length === 0) return null;

  const eventMs = timestampSeconds * 1000;

  let match: ApiPricingInterval | null = null;
  for (const interval of intervals) {
    const { fromMs, untilMs } = getIntervalBoundsMs(interval);
    if (eventMs >= fromMs && eventMs < untilMs) {
      match = interval;
      break;
    }
  }

  // D09: 缝隙容错仅对确实存在后继区间且间隔不超过 1000ms 的相邻两段启用（例如 23:59:59Z -> 次日 00:00:00Z）
  if (!match) {
    const gapIdx = findAdjacentGapIntervalIndex(intervals, eventMs);
    if (gapIdx >= 0) {
      match = intervals[gapIdx]!;
    }
  }

  if (!match) return null;

  const baseProv = !Array.isArray(entry) ? entry.provenance : undefined;
  const mergedProvenance = mergeIntervalProvenance(match, baseProv);
  const cwSource = match.cacheWrite !== undefined
    ? match.cacheWrite
    : !Array.isArray(entry) && entry.cacheWrite !== undefined
      ? entry.cacheWrite
      : undefined;
  const tierSource = match.contextTiers !== undefined
    ? match.contextTiers
    : !Array.isArray(entry) && entry.contextTiers !== undefined
      ? entry.contextTiers
      : undefined;

  return {
    model: match.model?.trim() || fallbackModelName?.trim() || (!Array.isArray(entry) ? entry.model : ''),
    input: match.input,
    output: match.output,
    cached: match.cached,
    ...(cwSource !== undefined ? { cacheWrite: cwSource } : {}),
    ...(tierSource !== undefined ? { contextTiers: tierSource } : {}),
    provenance: mergedProvenance,
  };
}

export function priceStatus(price: ApiPricing | ApiPricingInterval[], now = Date.now()) {
  const hasIntervals = Array.isArray(price) || (Array.isArray(price?.intervals) && price.intervals.length > 0);
  const p = hasIntervals ? resolvePricingForTimestamp(price, Math.floor(now / 1000)) : (price as ApiPricing);
  if (!p) return 'historical';
  if (p.provenance?.validUntil && Date.parse(p.provenance.validUntil) <= now) return 'expired';
  return p.provenance?.verification === 'confirmed' ? 'confirmed' : p.provenance?.verification === 'user' ? 'user' : 'historical';
}

export function calculateEstimatedUsd(
  inputTokens: number,
  outputTokens: number,
  cachedTokens: number,
  pricing: ApiPricing | ApiPricingInterval[],
  cacheWriteTokens = 0
): number {
  let resolvedPricing: ApiPricing;
  if (Array.isArray(pricing) || (Array.isArray(pricing.intervals) && pricing.intervals.length > 0)) {
    const r = resolvePricingForTimestamp(pricing, Math.floor(Date.now() / 1000));
    if (!r) throw Error(bt('pricing.err.usage_or_rate_invalid'));
    resolvedPricing = r;
  } else {
    resolvedPricing = pricing;
  }
  if (
    !Number.isFinite(inputTokens) || inputTokens < 0 ||
    !Number.isFinite(outputTokens) || outputTokens < 0 ||
    !Number.isFinite(cachedTokens) || cachedTokens < 0 ||
    !Number.isFinite(cacheWriteTokens) || cacheWriteTokens < 0
  ) {
    throw Error(bt('pricing.err.usage_or_rate_invalid'));
  }
  const effectivePricing = resolveContextTierPricing(resolvedPricing, inputTokens + cachedTokens + cacheWriteTokens);
  if (cacheWriteTokens > 0 && (!Number.isFinite(effectivePricing.cacheWrite) || effectivePricing.cacheWrite! < 0)) {
    throw new Error(bt('pricing.err.cache_write_unconfigured'));
  }
  if (
    !Number.isFinite(effectivePricing.input) || effectivePricing.input < 0 ||
    !Number.isFinite(effectivePricing.output) || effectivePricing.output < 0 ||
    !Number.isFinite(effectivePricing.cached) || effectivePricing.cached < 0
  ) {
    throw Error(bt('pricing.err.usage_or_rate_invalid'));
  }
  const cost =
    (inputTokens * effectivePricing.input +
      outputTokens * effectivePricing.output +
      cachedTokens * effectivePricing.cached +
      cacheWriteTokens * (effectivePricing.cacheWrite ?? 0)) /
    1_000_000;
  return Math.round(cost * 1e8) / 1e8;
}
