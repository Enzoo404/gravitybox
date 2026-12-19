import * as net from 'node:net';
import { unbracketHost } from './url.js';

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number.parseInt(part, 10);
    if (octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

/**
 * Parse IPv4 CIDR including macOS short CIDR notation such as `169.254/16` or `10/8`.
 */
function parseIpv4Cidr(pattern: string): { network: number; mask: number } | null {
  const slash = pattern.indexOf('/');
  if (slash <= 0 || slash !== pattern.lastIndexOf('/')) return null;
  const ipPart = pattern.slice(0, slash);
  const prefixPart = pattern.slice(slash + 1);
  if (!/^\d{1,2}$/.test(prefixPart)) return null;
  const prefix = Number.parseInt(prefixPart, 10);
  if (prefix < 0 || prefix > 32) return null;

  const octets = ipPart.split('.');
  if (octets.length < 1 || octets.length > 4) return null;
  let network = 0;
  for (let i = 0; i < 4; i++) {
    const raw = octets[i] ?? '0';
    if (!/^\d{1,3}$/.test(raw)) return null;
    const num = Number.parseInt(raw, 10);
    if (num < 0 || num > 255) return null;
    network = ((network << 8) | num) >>> 0;
  }
  const mask = prefix === 0 ? 0 : ((~0 << (32 - prefix)) >>> 0);
  return { network: (network & mask) >>> 0, mask };
}

function stripTrailingDnsDots(host: string): string {
  let end = host.length;
  while (end > 0 && host.charCodeAt(end - 1) === 46) {
    end -= 1;
  }
  return end === host.length ? host : host.slice(0, end);
}

export function isMandatoryLoopbackHost(unbracketedHost: string): boolean {
  const host = stripTrailingDnsDots(unbracketHost(unbracketedHost.trim()).toLowerCase());
  if (!host) return false;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '::1' ||
    host === '0:0:0:0:0:0:0:1' ||
    host === '::' ||
    host === '0:0:0:0:0:0:0:0' ||
    host === '0.0.0.0' ||
    host === '::ffff:0.0.0.0' ||
    host === '::ffff:0:0' ||
    host === '::ffff:127.0.0.1' ||
    /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/i.test(host) ||
    /^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/i.test(host)
  ) {
    return true;
  }
  const ipv4 = ipv4ToUint32(host);
  if (ipv4 !== null && ((ipv4 >>> 24) === 127 || ipv4 === 0)) {
    return true;
  }
  return false;
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

function matchesBypassPattern(
  unbracketedHost: string,
  targetPort: number,
  targetIpv4: number | null,
  rawPattern: string,
): boolean {
  const pattern = rawPattern.trim().toLowerCase();
  if (!pattern) return false;
  if (pattern === '*') return true;
  if (pattern === '<local>') {
    return !unbracketedHost.includes('.') && targetIpv4 === null && !unbracketedHost.includes(':');
  }

  if (pattern.includes('/')) {
    if (targetIpv4 === null) return false;
    const cidr = parseIpv4Cidr(pattern);
    if (!cidr) return false;
    return ((targetIpv4 & cidr.mask) >>> 0) === cidr.network;
  }

  let patHost = pattern;
  let patPort: number | null = null;

  if (pattern.startsWith('[')) {
    const bracketMatch = pattern.match(/^\[([^\]]+)\](?::(\d+))?$/);
    if (!bracketMatch || !bracketMatch[1]) return false;
    patHost = bracketMatch[1];
    if (bracketMatch[2]) {
      patPort = Number.parseInt(bracketMatch[2], 10);
    }
  } else {
    const firstColon = pattern.indexOf(':');
    if (firstColon > 0 && firstColon === pattern.lastIndexOf(':')) {
      const maybePort = pattern.slice(firstColon + 1);
      if (/^\d+$/.test(maybePort)) {
        patHost = pattern.slice(0, firstColon);
        patPort = Number.parseInt(maybePort, 10);
      }
    }
  }

  if (patPort !== null && patPort !== targetPort) {
    return false;
  }
  patHost = stripTrailingDnsDots(patHost);
  if (!patHost) return false;

  if (patHost.includes('*')) {
    if (patHost.startsWith('*.') && !patHost.slice(2).includes('*')) {
      const suffix = patHost.slice(1); // e.g. ".local"
      return unbracketedHost.endsWith(suffix) && unbracketedHost.length > suffix.length;
    }
    const collapsed = patHost.replace(/\*+/g, '*');
    const regexSource = '^' + collapsed.split('*').map(escapeRegexLiteral).join('.*') + '$';
    return new RegExp(regexSource).test(unbracketedHost);
  }

  if (patHost.startsWith('.')) {
    const clean = patHost.slice(1);
    if (!clean) return false;
    return unbracketedHost === clean || unbracketedHost.endsWith(`.${clean}`);
  }

  if (unbracketedHost === patHost) {
    return true;
  }
  if (net.isIP(patHost) === 0 && unbracketedHost.endsWith(`.${patHost}`)) {
    return true;
  }
  return false;
}

/**
 * Determine whether `targetUrl` must bypass the proxy.
 * Always bypasses `127.0.0.1` (and `127.0.0.0/8`), `localhost`, and `::1`,
 * plus any matching system `ExceptionsList` or `NO_PROXY` patterns.
 */
export function shouldBypassProxy(
  targetUrl: string | URL,
  exceptions: readonly string[] = [],
  envNoProxy?: string,
): boolean {
  let parsed: URL;
  try {
    parsed = targetUrl instanceof URL ? targetUrl : new URL(targetUrl);
  } catch {
    return true;
  }

  const unbracketedHost = stripTrailingDnsDots(unbracketHost(parsed.hostname.toLowerCase()));
  if (isMandatoryLoopbackHost(unbracketedHost)) {
    return true;
  }

  const targetPort = parsed.port
    ? Number.parseInt(parsed.port, 10)
    : parsed.protocol === 'https:'
      ? 443
      : 80;
  const targetIpv4 = ipv4ToUint32(unbracketedHost);

  const noProxyText =
    envNoProxy !== undefined ? envNoProxy : (process.env.NO_PROXY ?? process.env.no_proxy ?? '');
  const envPatterns = noProxyText ? noProxyText.split(',') : [];

  for (const pattern of exceptions) {
    if (matchesBypassPattern(unbracketedHost, targetPort, targetIpv4, pattern)) {
      return true;
    }
  }
  for (const pattern of envPatterns) {
    if (matchesBypassPattern(unbracketedHost, targetPort, targetIpv4, pattern)) {
      return true;
    }
  }
  return false;
}
