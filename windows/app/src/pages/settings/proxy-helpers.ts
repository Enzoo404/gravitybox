import { splitProxyAuthority, splitProxyScheme } from '../../lib/proxy-url';
import type { ProxyInfo, ProxyMode } from '../../lib/types';

export interface ProxyStatusView {
  text: string;
  tone: 'muted' | 'warning' | 'active';
  showRelaunch: boolean;
}

export function resolveProxyStatusView(params: {
  proxyError: string;
  proxyModeDraft: ProxyMode;
  proxyInfo: ProxyInfo | null;
  proxyManualInput: string;
  proxyDirtyRelaunch: boolean;
  antigravityRunning: boolean;
  maskText: (raw: string | undefined | null) => string;
  redactUrl: (raw?: string | null) => string;
  t: (key: string, vars?: Record<string, string | number>) => string;
}): ProxyStatusView {
  const {
    proxyError,
    proxyModeDraft,
    proxyInfo,
    proxyManualInput,
    proxyDirtyRelaunch,
    antigravityRunning,
    maskText,
    redactUrl,
    t,
  } = params;
  if (proxyError) {
    return { text: maskText(proxyError), tone: 'warning', showRelaunch: false };
  }
  if (proxyModeDraft === 'off') {
    return {
      text: t('settings.proxy.status.disabled'),
      tone: 'muted',
      showRelaunch: proxyDirtyRelaunch && antigravityRunning,
    };
  }
  if (proxyModeDraft === 'manual' && proxyInfo?.mode !== 'manual') {
    return { text: t('settings.proxy.status.manual_prompt'), tone: 'muted', showRelaunch: false };
  }
  const source = proxyInfo?.source ?? (proxyModeDraft === 'manual' ? 'manual' : 'system');
  const redactedEffective = redactUrl(proxyInfo?.effectiveUrl);

  if (proxyModeDraft === 'manual' && !proxyInfo?.effectiveUrl && !proxyManualInput.trim()) {
    return { text: t('settings.proxy.status.manual_prompt'), tone: 'muted', showRelaunch: false };
  }
  if (source === 'invalid_manual') {
    return { text: t('settings.proxy.status.invalid_manual'), tone: 'warning', showRelaunch: false };
  }
  if (source === 'system_unconfigured') {
    return { text: t('settings.proxy.status.system_not_configured'), tone: 'warning', showRelaunch: false };
  }
  if (source === 'system_pac_unsupported') {
    return { text: t('settings.proxy.status.system_pac'), tone: 'warning', showRelaunch: false };
  }
  if (source === 'system_socks_unsupported') {
    return { text: t('settings.proxy.status.system_socks_only'), tone: 'warning', showRelaunch: false };
  }
  if (redactedEffective) {
    const runtimeState = proxyInfo?.runningState;
    const redactedActual = redactUrl(proxyInfo?.runningActualUrl);
    if (antigravityRunning && runtimeState !== 'not_running') {
      // VC-P1-28: Never report fake green unless host/backend explicitly confirms runningState === 'matched'
      if (!proxyDirtyRelaunch && runtimeState === 'matched') {
        return {
          text: t('settings.proxy.status.matched', { url: redactedActual || redactedEffective }),
          tone: 'active',
          showRelaunch: false,
        };
      }
      if (runtimeState === 'overridden' || runtimeState === 'overridden_by_shell') {
        return {
          text: t('settings.proxy.status.overridden_by_shell', {
            expected: redactedEffective,
            actual: redactedActual || '-',
          }),
          tone: 'warning',
          showRelaunch: false,
        };
      }
      if (runtimeState === 'mismatch') {
        return {
          text: t('settings.proxy.status.mismatch', {
            expected: redactedEffective,
            actual: redactedActual || '-',
          }),
          tone: 'warning',
          showRelaunch: true,
        };
      }
      if (!proxyDirtyRelaunch && runtimeState === 'unknown') {
        return {
          text: t('settings.proxy.status.unknown_running', { url: redactedEffective }),
          tone: 'warning',
          showRelaunch: true,
        };
      }
      const key =
        proxyModeDraft === 'manual'
          ? 'settings.proxy.status.missing_manual'
          : 'settings.proxy.status.missing_system';
      return {
        text: t(key, { url: redactedEffective }),
        tone: 'warning',
        showRelaunch: true,
      };
    }
    return {
      text: t('settings.proxy.status.not_running', { url: redactedEffective }),
      tone: 'active',
      showRelaunch: false,
    };
  }
  return {
    text: proxyModeDraft === 'manual' ? t('settings.proxy.status.manual_prompt') : t('settings.proxy.status.disabled'),
    tone: 'muted',
    showRelaunch: false,
  };
}

const DISALLOWED_BARE_PROXY_SCHEMES =
  /^(?:javascript|vbscript|data|file|ftp|mailto|socks|socks4|socks4a|socks5|socks5h|ws|wss|about|blob|https?):/i;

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
  const { rest } = splitProxyScheme(trimmed);
  const { authority, atIdx } = splitProxyAuthority(rest);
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
  const { schemePrefix, rest } = splitProxyScheme(trimmed);
  const { authority, atIdx } = splitProxyAuthority(rest);
  if (atIdx < 0) return `${schemePrefix}${authority}`;
  const hostPort = authority.slice(atIdx + 1);
  return hostPort ? `${schemePrefix}${hostPort}` : '';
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

