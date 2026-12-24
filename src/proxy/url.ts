import { bt } from '../i18n.js';

const DISALLOWED_BARE_SCHEMES =
  /^(?:javascript|vbscript|data|file|ftp|mailto|socks|socks4|socks4a|socks5|socks5h|ws|wss|about|blob|https?):/i;
const REDACTED_MARKER = '[redacted]';
const PROXY_RFC3986_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//;

export function unbracketHost(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

export function formatHostForUrl(host: string): string {
  const trimmed = host.trim();
  if (trimmed.includes(':') && !trimmed.startsWith('[')) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

export function safeDecodeComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function splitProxyScheme(
  trimmed: string,
): { hasScheme: boolean; rawScheme: string; schemePrefix: string; rest: string } {
  const m = PROXY_RFC3986_SCHEME_RE.exec(trimmed);
  if (!m || !m[1]) {
    return { hasScheme: false, rawScheme: '', schemePrefix: '', rest: trimmed };
  }
  return {
    hasScheme: true,
    rawScheme: m[1],
    schemePrefix: `${m[1].toLowerCase()}://`,
    rest: trimmed.slice(m[0].length),
  };
}

export function parseProxyEndpointUrl(
  defaultScheme: 'http' | 'socks5',
  rawValue: string | undefined,
): { scheme: 'http' | 'https' | 'socks'; url: string } | null {
  const trimmed = (rawValue ?? '').trim();
  if (!trimmed) return null;
  if (/^socks(?:4a?|5h?)?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (!parsed.hostname || !parsed.port) return null;
      return { scheme: 'socks', url: `${parsed.protocol}//${parsed.hostname}:${parsed.port}` };
    } catch {
      return null;
    }
  }
  const hasHttpScheme = /^https?:\/\//i.test(trimmed);
  const candidate = hasHttpScheme ? trimmed : `${defaultScheme}://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (!parsed.hostname) return null;
    const port = parsed.port
      ? Number.parseInt(parsed.port, 10)
      : parsed.protocol === 'https:'
        ? 443
        : parsed.protocol === 'http:'
          ? 80
          : 0;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    const authPrefix = parsed.username || parsed.password
      ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@`
      : '';
    const url = `${parsed.protocol}//${authPrefix}${parsed.hostname}:${port}`;
    if (parsed.protocol === 'https:') return { scheme: 'https', url };
    if (parsed.protocol === 'http:') return { scheme: 'http', url };
    return { scheme: 'socks', url };
  } catch {
    return null;
  }
}

/**
 * Check whether a proxy URL authority carries a redacted credential placeholder (`[REDACTED]` / `%5BREDACTED%5D`).
 */
export function containsRedactedProxyCredentials(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const { rest } = splitProxyScheme(trimmed);
  const { authority, atIdx } = splitProxyAuthority(rest);
  if (atIdx < 0) return false;
  const userInfo = authority.slice(0, atIdx);
  const lowerRaw = userInfo.toLowerCase();
  if (lowerRaw.includes(REDACTED_MARKER) || lowerRaw.includes('%5bredacted%5d')) {
    return true;
  }
  const lowerDecoded = safeDecodeComponent(userInfo).toLowerCase();
  return lowerDecoded.includes(REDACTED_MARKER);
}

const HOST_PORT_RE = /^(?:\[[^\]]+\]|[^:@/?#]+):(\d{1,5})$/;
const BRACKETED_HOST_RE = /^\[[^\]]+\]$/;
const IPV4_HOST_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const DOTTED_HOST_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)+$/;

function isLikelyProxyHost(host: string): boolean {
  return (
    IPV4_HOST_RE.test(host) ||
    BRACKETED_HOST_RE.test(host) ||
    host.toLowerCase() === 'localhost' ||
    DOTTED_HOST_RE.test(host)
  );
}

function isLikelyProxyHostPort(candidate: string): boolean {
  const m = HOST_PORT_RE.exec(candidate);
  if (!m || !m[1]) return false;
  const port = Number.parseInt(m[1], 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  const host = candidate.slice(0, candidate.lastIndexOf(':'));
  return isLikelyProxyHost(host);
}

/**
 * Split authority and optional embedded userInfo from the post-scheme remainder of a proxy URL.
 * Handles unencoded `/`, `?`, `#` (and `@`) inside passwords — including portless hosts,
 * token-only credentials, and numeric password prefixes that superficially resemble `host:port`.
 */
function splitProxyAuthority(rest: string): {
  authority: string;
  delimIdx: number;
  atIdx: number;
} {
  const delimIdx = rest.search(/[/?#]/);
  const beforeDelim = delimIdx >= 0 ? rest.slice(0, delimIdx) : rest;
  const atInBefore = beforeDelim.lastIndexOf('@');
  if (atInBefore >= 0 && HOST_PORT_RE.test(beforeDelim.slice(atInBefore + 1))) {
    return { authority: beforeDelim, delimIdx, atIdx: atInBefore };
  }
  if (delimIdx >= 0) {
    const lastAt = rest.lastIndexOf('@');
    if (lastAt > delimIdx) {
      const afterAt = rest.slice(lastAt + 1);
      const afterDelim = afterAt.search(/[/?#]/);
      const candidateHostPort = afterDelim >= 0 ? afterAt.slice(0, afterDelim) : afterAt;
      const beforeIsRealEndpoint = isLikelyProxyHostPort(beforeDelim) || BRACKETED_HOST_RE.test(beforeDelim);
      const between = rest.slice(delimIdx, lastAt);
      const beforeIsPortlessPathHost =
        !beforeDelim.includes(':') &&
        isLikelyProxyHost(beforeDelim) &&
        (between.includes('=') || (between.startsWith('/') && /[/?#]/.test(between.slice(1))));
      if (
        HOST_PORT_RE.test(candidateHostPort) ||
        (candidateHostPort.length > 0 && !beforeIsRealEndpoint && !beforeIsPortlessPathHost)
      ) {
        const effectiveDelim = afterDelim >= 0 ? lastAt + 1 + afterDelim : -1;
        return {
          authority: `${rest.slice(0, lastAt)}@${candidateHostPort}`,
          delimIdx: effectiveDelim,
          atIdx: lastAt,
        };
      }
    }
  }
  if (atInBefore >= 0) {
    return { authority: beforeDelim, delimIdx, atIdx: atInBefore };
  }
  return { authority: beforeDelim, delimIdx, atIdx: -1 };
}

/**
 * Check whether a proxy URL contains embedded authentication credentials in its authority.
 */
export function proxyUrlHasCredentials(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const { rest } = splitProxyScheme(trimmed);
  const { atIdx } = splitProxyAuthority(rest);
  return atIdx > 0;
}

/**
 * Normalize and validate a manual proxy URL.
 * Accepts `http://host:port`, `https://host:port`, or bare `host:port` (normalized to `http://host:port`).
 * Rejects unsupported schemes, missing/invalid ports, empty hosts, paths, queries, control chars, and redacted placeholders.
 */
export function normalizeManualProxyUrl(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Error(bt('proxy.err.url_must_be_string'));
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(bt('proxy.err.url_empty'));
  }
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error(bt('proxy.err.url_invalid_chars'));
  }

  let candidate: string;
  if (trimmed.includes('://')) {
    const schemeMatch = trimmed.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//);
    if (!schemeMatch || !schemeMatch[1]) {
      throw new Error(bt('proxy.err.url_invalid'));
    }
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') {
      throw new Error(bt('proxy.err.unsupported_scheme_named', { scheme }));
    }
    candidate = trimmed;
  } else {
    if (DISALLOWED_BARE_SCHEMES.test(trimmed)) {
      throw new Error(bt('proxy.err.unsupported_scheme'));
    }
    candidate = `http://${trimmed}`;
  }

  if (containsRedactedProxyCredentials(candidate)) {
    throw new Error(bt('proxy.err.redacted_credentials'));
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(bt('proxy.err.url_invalid'));
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(bt('proxy.err.unsupported_scheme'));
  }
  if (!parsed.hostname) {
    throw new Error(bt('proxy.err.missing_host'));
  }
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    throw new Error(bt('proxy.err.disallowed_path_query_fragment'));
  }
  const decodedUser = safeDecodeComponent(parsed.username).toLowerCase();
  const decodedPass = safeDecodeComponent(parsed.password).toLowerCase();
  if (decodedUser.includes(REDACTED_MARKER) || decodedPass.includes(REDACTED_MARKER)) {
    throw new Error(bt('proxy.err.redacted_credentials'));
  }

  // Verify explicit numeric port in raw authority (also handles default ports :80 and :443).
  const afterScheme = candidate.slice(candidate.indexOf('://') + 3);
  const authority = afterScheme.split('/')[0] ?? '';
  const hostPort = authority.includes('@') ? authority.slice(authority.lastIndexOf('@') + 1) : authority;
  const portMatch = hostPort.startsWith('[')
    ? hostPort.match(/^\[[^\]]+\]:(\d+)$/)
    : hostPort.match(/^([^:]+):(\d+)$/);

  if (!portMatch) {
    throw new Error(bt('proxy.err.missing_port'));
  }
  const rawHostPart = hostPort.startsWith('[') ? hostPort.slice(0, hostPort.lastIndexOf(':')) : portMatch[1];
  const rawPortPart = hostPort.startsWith('[') ? portMatch[1] : portMatch[2];
  if (!rawHostPart || !rawPortPart) {
    throw new Error(bt('proxy.err.invalid_host_port'));
  }

  const portNum = Number.parseInt(rawPortPart, 10);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new Error(bt('proxy.err.invalid_port'));
  }

  const authPrefix = parsed.username || parsed.password
    ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@`
    : '';
  return `${parsed.protocol}//${authPrefix}${parsed.hostname}:${portNum}`;
}

/**
 * Redact embedded credentials (username/password) and strip query/fragment/path suffixes from a proxy URL
 * before exposing it over IPC responses, CLI output, or diagnostics.
 */
export function redactProxyUrl(raw: string | null): string | null {
  if (raw === null || raw === '') return raw;
  const trimmed = raw.trim();
  if (!trimmed) return raw;

  const { hasScheme, schemePrefix, rest } = splitProxyScheme(trimmed);

  const { authority, delimIdx, atIdx } = splitProxyAuthority(rest);
  if (atIdx < 0) {
    if (
      delimIdx >= 0 &&
      rest.slice(delimIdx).includes('@') &&
      !isLikelyProxyHostPort(authority) &&
      !BRACKETED_HOST_RE.test(authority) &&
      !isLikelyProxyHost(authority)
    ) {
      return `${schemePrefix}[REDACTED]`;
    }
    if (delimIdx < 0) return trimmed === raw ? raw : trimmed;
    return hasScheme ? `${schemePrefix}${authority}` : authority;
  }
  if (atIdx === 0) {
    return `${schemePrefix}${authority}`;
  }

  const userInfo = authority.slice(0, atIdx);
  const hostPort = authority.slice(atIdx + 1);
  const colonIdx = userInfo.indexOf(':');
  // Empty password (`token:@host`) or token-only (`token@host`) redacts the entire userInfo;
  // explicit `user:pass@host` keeps the non-empty username prefix per established proxy contract.
  const hasExplicitPassword = colonIdx >= 0 && colonIdx < userInfo.length - 1;
  const authPart = hasExplicitPassword
    ? `${userInfo.slice(0, colonIdx)}:[REDACTED]`
    : '[REDACTED]';
  return `${schemePrefix}${authPart}@${hostPort}`;
}
