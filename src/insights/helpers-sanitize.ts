import { createHash } from 'node:crypto';
import { getCanonicalTrustedPublicDisplayValue, getTrustedPublicModelDisplayName } from '../model-catalog.js';
import { CANONICAL_UNKNOWN_MODEL } from '../usage-types.js';

const PUBLIC_CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const PUBLIC_EMAIL_LIKE_RE = /[^\s@]+@[^\s@]+/;
const PUBLIC_PATH_LIKE_RE = /\\|^[/~]|(?:^|[\s:("'])(?:\/(?:Users|home|root|var|tmp|etc|opt|Volumes|private|Applications)\b|~\/|file:\/\/|[A-Za-z]:[\\/])|(?:^|[\s:("'])[^\s/\\]+\/[^\s/\\]+/i;
const PUBLIC_PRIVATE_HOST_RE = /\bssh:[^\s]+|\.(?:local|internal|corp|lan|home|test|invalid|localhost)\b/i;
const PUBLIC_IPV4_RE = /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\d.])/;
const PUBLIC_IPV6_RE = /(?:^|[\s[\](:,@"'=])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,7}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?|:(?::[0-9a-f]{1,4}){1,7}|::)(?:$|[\s\]),"'/%])/i;

export function containsUnsafePublicPii(raw: string): boolean {
  if (!raw) return false;
  return (
    PUBLIC_CONTROL_CHAR_RE.test(raw) ||
    PUBLIC_EMAIL_LIKE_RE.test(raw) ||
    PUBLIC_PATH_LIKE_RE.test(raw) ||
    PUBLIC_PRIVATE_HOST_RE.test(raw) ||
    PUBLIC_IPV4_RE.test(raw) ||
    PUBLIC_IPV6_RE.test(raw)
  );
}

const RESERVED_MODEL_KEYS = new Set(['__other__', '__proto__', 'constructor', 'prototype']);

export function sanitizePublicModelId(baseModel: string): string {
  const clean = String(baseModel ?? '').trim();
  if (!clean || clean === CANONICAL_UNKNOWN_MODEL) return CANONICAL_UNKNOWN_MODEL;
  // D21 + B04-01: Escape reserved prototype keys and non-catalog / private model IDs so internal identifiers never leak publicly
  if (!containsUnsafePublicPii(clean) && !RESERVED_MODEL_KEYS.has(clean) && getTrustedPublicModelDisplayName(clean) !== null) {
    return clean;
  }
  return `redacted:${createHash('sha256').update(clean).digest('hex').slice(0, 12)}`;
}

export function sanitizePublicModelDisplayName(baseModel: string): string {
  const clean = String(baseModel ?? '').trim();
  if (!clean) return 'Custom Model';
  if (/^Custom Model(?:\s+\d+)?$/.test(clean)) return clean;
  const trusted = getTrustedPublicModelDisplayName(clean);
  if (trusted && !containsUnsafePublicPii(trusted)) return trusted;
  const canonicalDisplay = getCanonicalTrustedPublicDisplayValue(clean);
  if (canonicalDisplay && !containsUnsafePublicPii(canonicalDisplay)) return canonicalDisplay;
  return 'Custom Model';
}

export function createReportPublicModelLabelResolver(rawModels: Iterable<string>): (baseModel: string) => string {
  const customKeys = new Set<string>();
  for (const raw of rawModels) {
    const clean = String(raw ?? '').trim();
    if (!clean) continue;
    const trusted = getTrustedPublicModelDisplayName(clean);
    if (!trusted || containsUnsafePublicPii(trusted)) {
      customKeys.add(clean);
    }
  }
  const sortedCustom = [...customKeys].sort((a, b) => a.localeCompare(b));
  const customMap = new Map<string, string>();
  if (sortedCustom.length === 1) {
    customMap.set(sortedCustom[0]!, 'Custom Model');
  } else {
    sortedCustom.forEach((k, idx) => {
      customMap.set(k, `Custom Model ${idx + 1}`);
    });
  }
  return (baseModel: string): string => {
    const clean = String(baseModel ?? '').trim();
    if (!clean) return 'Custom Model';
    const trusted = getTrustedPublicModelDisplayName(clean);
    if (trusted && !containsUnsafePublicPii(trusted)) return trusted;
    return customMap.get(clean) ?? 'Custom Model';
  };
}

export function sanitizePublicPoolKey(raw: string): string {
  const clean = String(raw ?? '').trim();
  if (!clean) return 'unknown';
  if (!containsUnsafePublicPii(clean)) return clean;
  return `pool:${createHash('sha256').update(clean).digest('hex').slice(0, 12)}`;
}

export function sanitizePublicPoolDisplayName(raw: string, fallbackKey?: string): string {
  const clean = String(raw ?? '').trim();
  if (clean && !containsUnsafePublicPii(clean)) return clean;
  const fb = String(fallbackKey ?? '').trim();
  if (fb && !containsUnsafePublicPii(fb)) return fb;
  return 'Quota Pool';
}

export function sanitizePublicFilterAccountId(raw: string): string {
  const clean = String(raw ?? '').trim();
  if (!clean || clean === 'all' || clean === 'unattributed') return clean || 'all';
  if (!containsUnsafePublicPii(clean)) return clean;
  return `acct:${createHash('sha256').update(clean.toLowerCase()).digest('hex').slice(0, 12)}`;
}

export function sanitizePublicFilterEnvironmentId(raw: string): string {
  const clean = String(raw ?? '').trim();
  if (!clean || clean === 'all' || clean === 'local' || clean === 'ssh') return clean || 'all';
  // D03: Always hash concrete environment identifiers (e.g. ssh:<host>) in public report payloads
  return `env:${createHash('sha256').update(clean.toLowerCase()).digest('hex').slice(0, 12)}`;
}

export function resolveDisplayModelName(baseModel: string): string {
  return sanitizePublicModelDisplayName(baseModel);
}

export function anonymizeSnapshotKey(rawKey: string): string {
  return createHash('sha256').update(rawKey).digest('hex').slice(0, 16);
}
