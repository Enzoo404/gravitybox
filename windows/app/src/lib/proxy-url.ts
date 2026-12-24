const PROXY_RFC3986_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//;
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

export function splitProxyScheme(trimmed: string): {
  hasScheme: boolean;
  rawScheme: string;
  schemePrefix: string;
  rest: string;
} {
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

/**
 * Split authority and optional embedded userInfo from the post-scheme remainder of a proxy URL.
 * Mirrors `src/proxy/url.ts` and handles unencoded `/`, `?`, `#` (and `@`) inside passwords —
 * including portless hosts, token-only credentials, and numeric password prefixes.
 */
export function splitProxyAuthority(rest: string): {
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
 * Redact credentials from a proxy URL before rendering in UI text or diagnostics.
 * Example: http://user:pass@127.0.0.1:7890 -> http://***@127.0.0.1:7890
 */
export function redactProxyUrl(raw: string | null | undefined): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  const { schemePrefix, rest } = splitProxyScheme(trimmed);
  const { authority, delimIdx, atIdx } = splitProxyAuthority(rest);
  if (atIdx < 0) {
    if (
      delimIdx >= 0 &&
      rest.slice(delimIdx).includes('@') &&
      !isLikelyProxyHostPort(authority) &&
      !BRACKETED_HOST_RE.test(authority) &&
      !isLikelyProxyHost(authority)
    ) {
      return `${schemePrefix}***`;
    }
    return `${schemePrefix}${authority}`;
  }
  if (atIdx === 0) return `${schemePrefix}${authority}`;
  return `${schemePrefix}***@${authority.slice(atIdx + 1)}`;
}
