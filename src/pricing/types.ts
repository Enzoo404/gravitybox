import {
  MODEL_PRICES,
  CATALOG_PRICING_VERSION,
  CATALOG_PRICING_UPDATED_AT,
} from '../model-catalog.js';
import type {
  ApiPricingContextTier,
  ApiPricing,
  ApiPricingInterval,
  ApiPricingEntry,
} from '../pricing-types.js';

export type {
  ApiPricingContextTier,
  ApiPricing,
  ApiPricingInterval,
  ApiPricingEntry,
};

export const DEFAULT_PRICING_FEED_URLS = [
  'https://raw.githubusercontent.com/Enzoo404/gravitybox/main/assets/pricing-feed.json',
  'https://cdn.jsdelivr.net/gh/Enzoo404/gravitybox@main/assets/pricing-feed.json',
  'https://api.github.com/repos/Enzoo404/gravitybox/contents/assets/pricing-feed.json?ref=main',
];

export const PRICING_METADATA = {
  version: CATALOG_PRICING_VERSION || '2026-11-13',
  updatedAt: CATALOG_PRICING_UPDATED_AT || '',
  sourceUrl: 'https://cloud.google.com/vertex-ai/pricing',
  effectiveDate: '2026-12-01',
  currency: 'USD',
  conditions: 'List prices for standard context tier, input caching enabled, per million tokens',
};

export const DEFAULT_API_PRICES: Record<string, ApiPricingEntry> = MODEL_PRICES;

export type ModelAvailabilityKind =
  | 'available'
  | 'tier_locked'
  | 'other_tier_only'
  | 'unpriced_live'
  | 'retired';

export interface ModelCatalogEntryMeta {
  availability: ModelAvailabilityKind;
  displayName: string;
  hostOrder?: number;
  availableInTiers?: string[];
  activeTier?: string;
}

export interface UnpricedLiveModelEntry {
  key: string;
  displayName: string;
  disabled: boolean;
  variants?: string[];
}

export interface PricingCatalogModelInput {
  id?: string | null;
  name?: string | null;
  model_id?: string | null;
  displayName?: string | null;
  display_name?: string | null;
  modelOrAlias?: string | null;
  model_or_alias?: string | null;
  disabled?: boolean | null;
  stale?: boolean | null;
  quota_source?: string | null;
  is_internal?: boolean | null;
  isInternal?: boolean | null;
  deprecated?: boolean | null;
  non_chat_specialized?: boolean | null;
  nonChatSpecialized?: boolean | null;
  in_model_selector?: boolean | null;
  inModelSelector?: boolean | null;
  model_provider?: string | null;
  modelProvider?: string | null;
  max_tokens?: number | null;
  maxTokens?: number | null;
  max_output_tokens?: number | null;
  maxOutputTokens?: number | null;
}

export interface PricingCatalogSourceInput {
  tier?: string | null;
  source?: string | null;
  lastUpdated?: number | null;
  models?: readonly PricingCatalogModelInput[] | null;
}

export const POOL_ACCOUNT_LIVE_MAX_AGE_SEC = 12 * 3600;
export const POOL_ACCOUNT_CLOUD_MAX_AGE_SEC = 24 * 3600;

export interface ResolvePricingCatalogSnapshotInput {
  rawPricingTable?: Record<string, ApiPricingEntry>;
  timestampSeconds?: number;
  nowMs?: number;
  locale?: string;
  publicPricingKeys?: Iterable<string>;
  activeModelKeys?: Iterable<string>;
  live?: PricingCatalogSourceInput | null;
  snapshot?: PricingCatalogSourceInput | null;
  activeAccount?: PricingCatalogSourceInput | null;
  poolAccounts?: readonly PricingCatalogSourceInput[] | null;
}

export interface PricingCatalogSnapshotResult {
  prices: Record<string, ApiPricing>;
  retiredPrices: Record<string, ApiPricing>;
  pricingStatus: Record<string, 'confirmed' | 'historical' | 'expired' | 'user'>;
  modelCatalogState: Record<string, ModelCatalogEntryMeta>;
  unpricedLiveModels: UnpricedLiveModelEntry[];
}
