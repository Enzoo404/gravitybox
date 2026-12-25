import { createHash } from 'node:crypto';
import { getCanonicalTrustedPublicDisplayValue, getTrustedPublicModelDisplayName } from '../model-catalog.js';
import { CANONICAL_UNKNOWN_MODEL } from '../usage-types.js';

const PUBLIC_CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const PUBLIC_KNOWN_UNIX_PATH_RE = /(?:^|[\s:("'])(?:\/(?:Users|home|root|var|tmp|etc|opt|Volumes|private|Applications)\b|~\/|file:\/\/|[A-Za-z]:[\\/])/i;
const PUBLIC_PRIVATE_HOST_RE = /\bssh:[^\s]+|\.(?:local|internal|corp|lan|home|test|invalid|localhost)\b/i;
const PUBLIC_IPV4_RE = /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\d.])/;
const HEX_GROUP_RE = /^[0-9a-f]{1,4}$/i;

function hasEmailLikeToken(raw: string): boolean {
  if (!raw.includes('@')) return false;
  let idx = raw.indexOf('@');
  while (idx !== -1) {
    if (idx > 0 && idx + 1 < raw.length) {
      const prev = raw[idx - 1]!;
      const next = raw[idx + 1]!;
      if (!/\s/.test(prev) && prev !== '@' && !/\s/.test(next) && next !== '@') {
        return true;
      }
    }
    idx = raw.indexOf('@', idx + 1);
  }
  return false;
}

function hasPathLikeToken(raw: string): boolean {
  if (raw.includes('\\')) return true;
  if (raw.startsWith('/') || raw.startsWith('~')) return true;
  if (!raw.includes('/')) return false;
  if (PUBLIC_KNOWN_UNIX_PATH_RE.test(raw)) return true;
  // Linear O(N) check equivalent to `(?:^|[\s:("'])[^\s/\\]+\/[^\s/\\]+` without backtracking
  let idx = raw.indexOf('/');
  while (idx !== -1) {
    if (idx > 0 && idx + 1 < raw.length) {
      const prev = raw[idx - 1]!;
      const next = raw[idx + 1]!;
      if (!/[\s:("'\\/]/.test(prev) && !/[\s\\/]/.test(next)) {
        return true;
      }
    }
    idx = raw.indexOf('/', idx + 1);
  }
  return false;
}

function isIpv6AddressCandidate(candidate: string): boolean {
  if (candidate.length < 2 || candidate.length > 45) return false;
  if (!candidate.includes(':')) return false;
  if (candidate === '::') return true;
  if (!/^[0-9a-f:]+$/i.test(candidate)) return false;
  const doubleColonIdx = candidate.indexOf('::');
  if (doubleColonIdx !== -1) {
    // At most one `::` compression marker
    if (candidate.indexOf('::', doubleColonIdx + 2) !== -1) return false;
    const left = candidate.slice(0, doubleColonIdx);
    const right = candidate.slice(doubleColonIdx + 2);
    const leftParts = left ? left.split(':') : [];
    const rightParts = right ? right.split(':') : [];
    if (leftParts.length + rightParts.length > 7) return false;
    return leftParts.every(part => HEX_GROUP_RE.test(part)) && rightParts.every(part => HEX_GROUP_RE.test(part));
  }
  const parts = candidate.split(':');
  return parts.length === 8 && parts.every(part => HEX_GROUP_RE.test(part));
}

function hasIpv6LikeToken(raw: string): boolean {
  if (!raw.includes(':')) return false;
  const tokens = raw.split(/[\s[\](),@"'=/%]+/);
  for (const tok of tokens) {
    if (!tok || !tok.includes(':')) continue;
    if (isIpv6AddressCandidate(tok)) return true;
    // Handle `label:fe80::1` or `host:2001:db8::1` in O(len(tok)) without nested quantifiers
    const firstColon = tok.indexOf(':');
    if (firstColon > 0) {
      const afterFirst = tok.slice(firstColon + 1);
      if (isIpv6AddressCandidate(afterFirst)) return true;
    }
  }
  return false;
}

export function containsUnsafePublicPii(raw: string): boolean {
  if (!raw) return false;
  return (
    PUBLIC_CONTROL_CHAR_RE.test(raw) ||
    hasEmailLikeToken(raw) ||
    hasPathLikeToken(raw) ||
    ((raw.includes(':') || raw.includes('.')) && PUBLIC_PRIVATE_HOST_RE.test(raw)) ||
    (raw.includes('.') && PUBLIC_IPV4_RE.test(raw)) ||
    hasIpv6LikeToken(raw)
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
