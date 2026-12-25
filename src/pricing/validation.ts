import { bt } from '../i18n.js';
import { mergeIntervalProvenance } from './temporal-pricing.js';
import type { ApiPricing, ApiPricingEntry, ApiPricingInterval } from './types.js';

function isValidRateValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 500.0;
}

function validateContextTiers(tiers: unknown, key: string): void {
  if (!Array.isArray(tiers)) throw Error(bt('pricing.err.interval_entry_invalid', { key }));
  for (const tier of tiers) {
    if (!tier || typeof tier !== 'object' || Array.isArray(tier)) throw Error(bt('pricing.err.interval_entry_invalid', { key }));
    const rec = tier as unknown as Record<string, unknown>;
    if (typeof rec.thresholdTokens !== 'number' || !Number.isSafeInteger(rec.thresholdTokens) || rec.thresholdTokens <= 0) {
      throw Error(bt('pricing.err.interval_entry_invalid', { key }));
    }
    if (!['input', 'output', 'cached'].every(k => isValidRateValue(rec[k]))) {
      throw Error(bt('pricing.err.interval_rate_invalid', { key }));
    }
    if (rec.cacheWrite !== undefined && !isValidRateValue(rec.cacheWrite)) {
      throw Error(bt('pricing.err.interval_cache_write_invalid', { key }));
    }
  }
}

const MAX_PROVENANCE_KEYS = 16;
const MAX_PROVENANCE_STRING_LEN = 512;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateProvenance(provenance: unknown, key: string): void {
  if (!isPlainObject(provenance)) {
    throw Error(bt('pricing.err.entry_rate_invalid', { key }));
  }
  const entries = Object.entries(provenance);
  if (entries.length > MAX_PROVENANCE_KEYS) {
    throw Error(bt('pricing.err.entry_rate_invalid', { key }));
  }
  for (const [field, val] of entries) {
    if (field === '__proto__' || field === 'constructor' || field === 'prototype') {
      throw Error(bt('pricing.err.entry_rate_invalid', { key }));
    }
    if (val === undefined || val === null) continue;
    if (typeof val === 'string') {
      if (val.length > MAX_PROVENANCE_STRING_LEN) {
        throw Error(bt('pricing.err.entry_rate_invalid', { key }));
      }
      continue;
    }
    if (typeof val === 'boolean' || (typeof val === 'number' && Number.isFinite(val))) {
      continue;
    }
    throw Error(bt('pricing.err.entry_rate_invalid', { key }));
  }
  const validFrom = provenance.validFrom;
  const validUntil = provenance.validUntil;
  const hasFrom = validFrom !== undefined && validFrom !== null;
  const hasUntil = validUntil !== undefined && validUntil !== null;
  const fromMs = hasFrom && typeof validFrom === 'string' ? Date.parse(validFrom) : -Infinity;
  const untilMs = hasUntil && typeof validUntil === 'string' ? Date.parse(validUntil) : Infinity;
  if (hasFrom && (typeof validFrom !== 'string' || !Number.isFinite(fromMs))) {
    throw Error(bt('pricing.err.entry_rate_invalid', { key }));
  }
  if (hasUntil && (typeof validUntil !== 'string' || !Number.isFinite(untilMs))) {
    throw Error(bt('pricing.err.entry_rate_invalid', { key }));
  }
  if (hasFrom && hasUntil && fromMs > untilMs) {
    throw Error(bt('pricing.err.entry_rate_invalid', { key }));
  }
}

export function validatePricingIntervals(value: ApiPricingInterval[], key: string): void {
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw Error(bt('pricing.err.interval_entry_invalid', { key }));
    if (!['input', 'output', 'cached'].every(k => isValidRateValue((item as unknown as Record<string, unknown>)[k]))) {
      throw Error(bt('pricing.err.interval_rate_invalid', { key }));
    }
    if (item.cacheWrite !== undefined && !isValidRateValue(item.cacheWrite)) {
      throw Error(bt('pricing.err.interval_cache_write_invalid', { key }));
    }
    if (item.contextTiers !== undefined) {
      validateContextTiers(item.contextTiers, key);
    }
    const hasFrom = item.validFrom !== undefined && item.validFrom !== null;
    const hasUntil = item.validUntil !== undefined && item.validUntil !== null;
    const fromMs = hasFrom && typeof item.validFrom === 'string' ? Date.parse(item.validFrom) : -Infinity;
    const untilMs = hasUntil && typeof item.validUntil === 'string' ? Date.parse(item.validUntil) : Infinity;
    if (hasFrom && (typeof item.validFrom !== 'string' || !Number.isFinite(fromMs))) {
      throw Error(bt('pricing.err.valid_from_invalid', { key }));
    }
    if (hasUntil && (typeof item.validUntil !== 'string' || !Number.isFinite(untilMs))) {
      throw Error(bt('pricing.err.valid_until_invalid', { key }));
    }
    if (hasFrom && hasUntil && fromMs > untilMs) {
      throw Error(bt('pricing.err.valid_until_invalid', { key }));
    }
    if (item.provenance !== undefined) {
      validateProvenance(item.provenance, key);
    }
  }
}

export function validateRawPrices(table: unknown): Record<string, ApiPricingEntry> {
  if (!table || typeof table !== 'object' || Array.isArray(table)) throw Error(bt('pricing.err.table_invalid'));
  const result: Record<string, ApiPricingEntry> = Object.create(null);
  for (const [key, value] of Object.entries(table)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) throw Error(bt('pricing.err.illegal_entry_name', { key }));
    if (Array.isArray(value)) {
      if (value.length === 0) throw Error(bt('pricing.err.interval_array_empty', { key }));
      validatePricingIntervals(value, key);
      result[key] = value as ApiPricingInterval[];
    } else {
      const price = value as ApiPricing;
      const priceRec = price as unknown as Record<string, unknown>;
      if (!price || typeof price !== 'object' || typeof price.model !== 'string' || !['input', 'output', 'cached'].every(k => isValidRateValue(priceRec[k])) || (price.cacheWrite !== undefined && !isValidRateValue(price.cacheWrite))) {
        throw Error(bt('pricing.err.entry_rate_invalid', { key }));
      }
      if (price.contextTiers !== undefined) {
        validateContextTiers(price.contextTiers, key);
      }
      if (price.provenance !== undefined) {
        validateProvenance(price.provenance, key);
      }
      if (price.intervals !== undefined) {
        if (!Array.isArray(price.intervals) || price.intervals.length === 0) {
          throw Error(bt('pricing.err.interval_array_empty', { key }));
        }
        validatePricingIntervals(price.intervals, key);
      }
      result[key] = price;
    }
  }
  return result;
}

export function mergePricingEntries(
  merged: Record<string, ApiPricingEntry>,
  entries: object,
  warningPrefix: string,
  warnings: string[],
  acceptedKeys?: Set<string>
): void {
  for (const [key, value] of Object.entries(entries)) {
    try {
      const validated = validateRawPrices({ [key]: value });
      const incoming = validated[key];
      const base = Object.hasOwn(merged, key) ? merged[key] : undefined;
      const baseProv = base && !Array.isArray(base) ? base.provenance : undefined;
      let nextEntry: ApiPricingEntry | undefined = incoming;
      if (incoming && baseProv) {
        if (Array.isArray(incoming)) {
          nextEntry = incoming.map((iv) => ({
            ...iv,
            provenance: mergeIntervalProvenance(iv, baseProv),
          }));
        } else {
          const hasIncomingIntervals = Array.isArray(incoming.intervals) && incoming.intervals.length > 0;
          const sanitizedBaseProv: NonNullable<ApiPricing['provenance']> = { ...baseProv };
          if (!hasIncomingIntervals) {
            delete sanitizedBaseProv.validFrom;
            delete sanitizedBaseProv.validUntil;
          }
          nextEntry = {
            ...incoming,
            provenance: incoming.provenance
              ? { ...sanitizedBaseProv, ...incoming.provenance }
              : sanitizedBaseProv,
            ...(hasIncomingIntervals
              ? {
                  intervals: incoming.intervals!.map((iv) => ({
                    ...iv,
                    provenance: mergeIntervalProvenance(iv, baseProv),
                  })),
                }
              : {}),
          };
        }
      } else if (incoming) {
        nextEntry = Array.isArray(incoming)
          ? incoming.map((iv) => ({ ...iv }))
          : {
              ...incoming,
              ...(Array.isArray(incoming.intervals)
                ? { intervals: incoming.intervals.map((iv) => ({ ...iv })) }
                : {}),
            };
      }
      if (nextEntry) {
        merged[key] = nextEntry;
      }
      if (acceptedKeys) acceptedKeys.add(key);
    } catch {
      warnings.push(warningPrefix + key);
    }
  }
}
