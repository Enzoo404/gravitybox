const PROXY_RFC3986_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//;
const HOST_PORT_RE = /^(?:\[[^\]]+\]|[^:@/?#]+):\d{1,5}$/;
const BRACKETED_HOST_RE = /^\[[^\]]+\]$/;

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
 * Mirrors `src/proxy/url.ts` and handles unencoded `/`, `?`, `#` (and `@`) inside passwords
 * when an explicit `@host:port` suffix follows or when the leading segment is broken `user:pass`.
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
      const beforeLooksLikeBrokenUserInfo =
        beforeDelim.includes(':') && !HOST_PORT_RE.test(beforeDelim) && !BRACKETED_HOST_RE.test(beforeDelim);
      if (HOST_PORT_RE.test(candidateHostPort) || (candidateHostPort.length > 0 && beforeLooksLikeBrokenUserInfo)) {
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
  const { authority, atIdx } = splitProxyAuthority(rest);
  if (atIdx <= 0) return `${schemePrefix}${authority}`;
  return `${schemePrefix}***@${authority.slice(atIdx + 1)}`;
}
