const DISALLOWED_BARE_PROXY_SCHEMES = /^(?:socks5h?|socks4a?|socks|https?|ftp|file):/i;

export function decodeProxyUserInfoSafe(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function hasRedactedProxyPlaceholder(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const schemeIdx = trimmed.indexOf('://');
  const rest = schemeIdx >= 0 ? trimmed.slice(schemeIdx + 3) : trimmed;
  const delimIdx = rest.search(/[/?#]/);
  const authority = delimIdx >= 0 ? rest.slice(0, delimIdx) : rest;
  const atIdx = authority.lastIndexOf('@');
  if (atIdx < 0) return false;
  const userInfo = authority.slice(0, atIdx);
  const lower = userInfo.toLowerCase();
  return (
    lower.includes('[redacted]') ||
    lower.includes('%5bredacted%5d') ||
    decodeProxyUserInfoSafe(userInfo).toLowerCase().includes('[redacted]')
  );
}

/**
 * Strip embedded userinfo from a proxy URL so UI draft fields never display or resubmit redacted placeholders.
 */
export function stripProxyCredentials(raw?: string | null): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const schemeIdx = trimmed.indexOf('://');
  const schemePrefix = schemeIdx >= 0 ? `${trimmed.slice(0, schemeIdx).toLowerCase()}://` : '';
  const rest = schemeIdx >= 0 ? trimmed.slice(schemeIdx + 3) : trimmed;
  const delimIdx = rest.search(/[/?#]/);
  const authority = delimIdx >= 0 ? rest.slice(0, delimIdx) : rest;
  const atIdx = authority.lastIndexOf('@');
  if (atIdx < 0) return `${schemePrefix}${authority}`;
  return `${schemePrefix}${authority.slice(atIdx + 1)}`;
}

export function validateManualProxyInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /[\s\x00-\x1f\x7f]/.test(trimmed)) return false;
  let candidate: string;
  if (trimmed.includes('://')) {
    const schemeMatch = trimmed.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//);
    if (!schemeMatch || !schemeMatch[1]) return false;
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') return false;
    candidate = trimmed;
  } else {
    if (DISALLOWED_BARE_PROXY_SCHEMES.test(trimmed)) return false;
    candidate = `http://${trimmed}`;
  }
  if (hasRedactedProxyPlaceholder(candidate)) return false;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (!parsed.hostname) return false;
    if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) return false;
    const decodedUser = decodeProxyUserInfoSafe(parsed.username).toLowerCase();
    const decodedPass = decodeProxyUserInfoSafe(parsed.password).toLowerCase();
    if (decodedUser.includes('[redacted]') || decodedPass.includes('[redacted]')) return false;
    const afterScheme = candidate.slice(candidate.indexOf('://') + 3);
    const authority = afterScheme.split('/')[0] ?? '';
    const hostPort = authority.includes('@') ? authority.slice(authority.lastIndexOf('@') + 1) : authority;
    const portMatch = hostPort.startsWith('[')
      ? hostPort.match(/^\[[^\]]+\]:(\d+)$/)
      : hostPort.match(/^([^:]+):(\d+)$/);
    if (!portMatch) return false;
    const rawHostPart = hostPort.startsWith('[') ? hostPort.slice(0, hostPort.lastIndexOf(':')) : portMatch[1];
    const rawPortPart = hostPort.startsWith('[') ? portMatch[1] : portMatch[2];
    if (!rawHostPart || !rawPortPart) return false;
    const port = Number.parseInt(rawPortPart, 10);
    return Number.isInteger(port) && port >= 1 && port <= 65535;
  } catch {
    return false;
  }
}

