import { readFileSync } from 'node:fs';
import type { ApiPricingEntry } from '../pricing-types.js';
import { bt } from '../i18n.js';

export const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isSafeCatalogKey(raw: unknown): raw is string {
  return typeof raw === 'string' && raw.length > 0 && raw.length <= 128 && !FORBIDDEN_KEYS.has(raw);
}

interface BundledModelCatalogFile {
  schema?: unknown;
  names?: Record<string, string>;
  capacities?: Record<string, number>;
  prices?: Record<string, ApiPricingEntry>;
  aliases?: Record<string, string>;
  feedModels?: unknown;
  activeModels?: unknown;
  pricingVersion?: unknown;
  pricingUpdatedAt?: unknown;
}

function loadBundledModelCatalog(): BundledModelCatalogFile {
  // 编译产物位于 dist/model-catalog/bundled.js（较 dist/model-catalog.js 深一级目录）
  const candidates = [
    new URL('../../assets/model-catalog.json', import.meta.url),
    new URL('../../../model-catalog.json', import.meta.url),
  ];
  for (const url of candidates) {
    try {
      return JSON.parse(readFileSync(url, 'utf8')) as BundledModelCatalogFile;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    }
  }
  return JSON.parse(readFileSync(candidates[0]!, 'utf8')) as BundledModelCatalogFile;
}

const catalog = loadBundledModelCatalog();
if (catalog.schema !== 1 || !catalog.names || !catalog.prices) throw Error(bt('model_catalog.err.invalid'));

export const MODEL_NAMES = Object.assign(Object.create(null), catalog.names) as Record<string, string>;
export const MODEL_CAPACITIES = Object.assign(
  Object.create(null),
  catalog.capacities && typeof catalog.capacities === 'object' ? catalog.capacities : {}
) as Record<string, number>;
export const MODEL_PRICES = Object.assign(Object.create(null), catalog.prices) as Record<string, ApiPricingEntry>;
export const MODEL_PRICE_ALIASES = (catalog.aliases ?? {}) as Record<string, string>;
export const FEED_MODEL_KEYS = Object.freeze(
  Array.isArray(catalog.feedModels) ? [...(catalog.feedModels as string[])] : []
) as readonly string[];
export const ACTIVE_MODEL_KEYS = Object.freeze(
  Array.isArray(catalog.activeModels) ? [...(catalog.activeModels as string[])] : [...FEED_MODEL_KEYS]
) as readonly string[];
export const CATALOG_PRICING_VERSION = typeof catalog.pricingVersion === 'string' ? catalog.pricingVersion : '';
export const CATALOG_PRICING_UPDATED_AT = typeof catalog.pricingUpdatedAt === 'string' ? catalog.pricingUpdatedAt : '';

let modelMappingEpoch = 0;

export function getModelMappingEpoch(): number {
  return modelMappingEpoch;
}

export function bumpModelMappingEpoch(): void {
  modelMappingEpoch += 1;
}
