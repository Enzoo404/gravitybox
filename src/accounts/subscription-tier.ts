/**
 * 订阅套餐等级单一事实源（词边界匹配，覆盖 ULTRA / MAX / ENTERPRISE / TEAM / PLUS / PRO / FREE）。
 */

import { bt } from '../i18n.js';

export type CanonicalSubscriptionTier = 'ULTRA' | 'MAX' | 'ENTERPRISE' | 'TEAM' | 'PLUS' | 'PRO' | 'FREE';

export const CATALOG_TIER_ORDER: Readonly<Record<CanonicalSubscriptionTier, number>> = Object.freeze({
  ULTRA: 0,
  MAX: 1,
  ENTERPRISE: 2,
  TEAM: 3,
  PRO: 4,
  PLUS: 5,
  FREE: 6,
});

const TIER_RANK_MAP: Readonly<Record<CanonicalSubscriptionTier, number>> = Object.freeze({
  ULTRA: 5,
  ENTERPRISE: 5,
  MAX: 4.5,
  TEAM: 4,
  PRO: 3,
  PLUS: 2.5,
  FREE: 1,
});

const NON_COMMERCIAL_TIER_SENTINELS_RE = /^(?:unknown|none|null|undefined|unspecified|default|n\/a|na|empty|other)$/i;
const INTERNAL_NON_TIER_WORD_RE = /\b(?:prototype|internal|debug|test)\b/i;

function tokenizeTierCandidate(raw: string): string {
  return raw.replace(/[_-]+/g, ' ');
}

/**
 * 依据词边界将任意原始套餐标识归类为规范等级枚举；未命中返回空串。
 * 优先级由高到低，避免 `pro-trial` / `max-trial` 误降级为 `FREE`，
 * 同时以词边界避免 `FREEDOM` 误判 `FREE`、`profile-starter` 误判 `PRO`。
 */
export function classifySubscriptionTierCandidate(raw: unknown): CanonicalSubscriptionTier | '' {
  if (typeof raw !== 'string') return '';
  const text = raw.trim();
  if (!text) return '';
  const tokenized = tokenizeTierCandidate(text);
  if (/\bULTRA\b/i.test(tokenized)) return 'ULTRA';
  if (/\bMAX\b/i.test(tokenized)) return 'MAX';
  if (/\bENTERPRISE\b/i.test(tokenized)) return 'ENTERPRISE';
  if (/\b(?:TEAM|TEAMS|BUSINESS|WORKSPACE)\b/i.test(tokenized)) return 'TEAM';
  if (/\bPLUS\b/i.test(tokenized)) return 'PLUS';
  if (/\b(?:PRO|AI\s+PREMIUM)\b/i.test(tokenized)) return 'PRO';
  if (/\b(?:FREE|STARTER|TRIAL)\b/i.test(tokenized)) return 'FREE';
  return '';
}

export function isFreeSubscriptionTier(raw: unknown): boolean {
  return classifySubscriptionTierCandidate(raw) === 'FREE';
}

export function isPaidSubscriptionTier(raw: unknown): boolean {
  const tier = classifySubscriptionTierCandidate(raw);
  return (
    tier === 'ULTRA' || tier === 'MAX' || tier === 'ENTERPRISE' || tier === 'TEAM' || tier === 'PLUS' || tier === 'PRO'
  );
}

/** 套餐枚举统一收口；空值/未知值一律回落到“待确认”，空串不得穿透 IPC。 */
export function normalizeSubscriptionTier(value: unknown): string {
  const classified = classifySubscriptionTierCandidate(value);
  return classified || bt('quota.tier.pending');
}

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
  const classified = classifySubscriptionTierCandidate(text);
  if (classified) return classified;
  return sanitizeFallbackTierLabel(text);
}

export function compareCatalogTiers(a: string, b: string): number {
  const ra = Object.hasOwn(CATALOG_TIER_ORDER, a) ? CATALOG_TIER_ORDER[a as CanonicalSubscriptionTier] : 99;
  const rb = Object.hasOwn(CATALOG_TIER_ORDER, b) ? CATALOG_TIER_ORDER[b as CanonicalSubscriptionTier] : 99;
  return ra !== rb ? ra - rb : a.localeCompare(b);
}

export function subscriptionTierRankFromValue(rawTier: unknown): number {
  const classified = classifySubscriptionTierCandidate(rawTier);
  if (classified) return TIER_RANK_MAP[classified];
  return 2;
}

export function subscriptionTierRank(
  account: { quota?: { subscription_tier?: string | null } | null } | null | undefined,
): number {
  if (!account) return 0;
  return subscriptionTierRankFromValue(account.quota?.subscription_tier);
}

export function normalizeSubscriptionTierLabel(
  raw: string | null | undefined,
  options?: { isUnsafePii?: (text: string) => boolean },
): string {
  const clean = (raw || '').trim();
  if (!clean) return 'UNKNOWN';
  const classified = classifySubscriptionTierCandidate(clean);
  if (classified) return classified;
  if (/\bPREMIUM\b/i.test(tokenizeTierCandidate(clean))) return 'PRO';
  if (options?.isUnsafePii?.(clean)) return 'CUSTOM';
  return clean.toUpperCase();
}
