import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { bt } from '../i18n.js';
import {
  isProxyMode,
  type EffectiveProxyResolution,
  type ProxyMode,
  type ProxyRuntimeConfig,
  type SystemProxySnapshot,
} from './types.js';
import { normalizeManualProxyUrl, proxyUrlHasCredentials, unbracketHost } from './url.js';
import { isMandatoryLoopbackHost, shouldBypassProxy } from './bypass.js';
import { clearSystemProxyCache, readSystemProxySnapshot } from './system-proxy.js';

export type ProxyRouteDecision =
  | { action: 'direct'; reason: 'off' | 'loopback' | 'bypass' | 'system_direct' }
  | { action: 'proxy'; proxyUrl: string; source: 'manual' | 'system' }
  | { action: 'block'; code: 'PROXY_MANUAL_CONFIG_INVALID'; message: string };

export class ProxyConfigurationError extends Error {
  readonly code: 'PROXY_MANUAL_CONFIG_INVALID';

  constructor(code: 'PROXY_MANUAL_CONFIG_INVALID', message: string) {
    super(message);
    this.name = 'ProxyConfigurationError';
    this.code = code;
  }
}

/**
 * 普通 fetch 与流式下载共用的代理路由决策：
 * - 受信任本机回环直连；
 * - 显式关闭代理直连；
 * - 无效手动代理访问外部地址时直接阻断（绝不静默回退直连，且不打印完整代理地址或凭据）；
 * - 有效手动/系统代理返回规范化代理地址，系统代理遵守例外列表。
 */
export function decideProxyRoute(
  targetUrl: URL,
  resolved: EffectiveProxyResolution,
): ProxyRouteDecision {
  const host = unbracketHost(targetUrl.hostname.toLowerCase());
  if (isMandatoryLoopbackHost(host)) {
    return { action: 'direct', reason: 'loopback' };
  }
  if (resolved.mode === 'off' || resolved.source === 'off') {
    return { action: 'direct', reason: 'off' };
  }
  if (resolved.mode === 'manual') {
    const proxyStr = targetUrl.protocol === 'https:' ? resolved.httpsUrl : resolved.httpUrl;
    if (resolved.source === 'invalid_manual' || !proxyStr) {
      return {
        action: 'block',
        code: 'PROXY_MANUAL_CONFIG_INVALID',
        message: 'Manual proxy configuration is invalid; external request blocked without direct fallback.',
      };
    }
    return { action: 'proxy', proxyUrl: proxyStr, source: 'manual' };
  }
  if (shouldBypassProxy(targetUrl, resolved.exceptions)) {
    return { action: 'direct', reason: 'bypass' };
  }
  const sysProxyStr = targetUrl.protocol === 'https:' ? resolved.httpsUrl : resolved.httpUrl;
  if (!sysProxyStr) {
    return { action: 'direct', reason: 'system_direct' };
  }
  return { action: 'proxy', proxyUrl: sysProxyStr, source: 'system' };
}

let runtimeProxyConfig: ProxyRuntimeConfig = {
  mode: 'off',
  manualUrl: '',
};

export function getRuntimeProxyConfig(): ProxyRuntimeConfig {
  return { ...runtimeProxyConfig };
}

export function setRuntimeProxyConfig(input: {
  mode: unknown;
  manualUrl?: unknown;
}): ProxyRuntimeConfig {
  if (!isProxyMode(input?.mode)) {
    throw new Error(bt('proxy.err.invalid_mode'));
  }
  const mode = input.mode;
  let manualUrl = runtimeProxyConfig.manualUrl;
  if (input.manualUrl !== undefined) {
    if (typeof input.manualUrl !== 'string') {
      throw new Error(bt('proxy.err.manual_url_must_be_string'));
    }
    const trimmed = input.manualUrl.trim();
    if (mode === 'manual') {
      manualUrl = normalizeManualProxyUrl(trimmed);
    } else if (trimmed) {
      try {
        manualUrl = normalizeManualProxyUrl(trimmed);
      } catch {
        manualUrl = trimmed;
      }
    } else {
      manualUrl = '';
    }
  } else if (mode === 'manual') {
    manualUrl = normalizeManualProxyUrl(manualUrl);
  }

  runtimeProxyConfig = { mode, manualUrl };
  clearSystemProxyCache();
  return { ...runtimeProxyConfig };
}

export function readMacProxyAuthFromKeychain(authRef: string): string | null {
  const trimmed = authRef.trim();
  if (process.platform !== 'darwin' || !/^[a-zA-Z0-9._-]{1,128}$/.test(trimmed)) return null;
  if (process.env.GRAVITYBOX_DISABLE_KEYCHAIN_PROXY_READ === '1') return null;
  try {
    const out = execFileSync(
      '/usr/bin/security',
      ['find-generic-password', '-s', 'com.gravitybox.antigravity.proxy', '-a', trimmed, '-w'],
      { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const secret = out.replace(/\r?\n$/, '');
    return secret.length > 0 ? secret : null;
  } catch {
    return null;
  }
}

/**
 * Load `antigravityProxyMode`, `antigravityProxyManualUrl`, and optional macOS Keychain `antigravityProxyAuthRef`
 * from `<stateDir>/config.json` on startup. Fails safe to `'off'` if config is missing or unreadable.
 */
export function loadProxyConfigFromStateDir(
  stateDir: string,
  options?: { readKeychainAuth?: (ref: string) => string | null },
): ProxyRuntimeConfig {
  const configPath = join(stateDir, 'config.json');
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
    const rawMode = parsed?.antigravityProxyMode;
    const rawManual = typeof parsed?.antigravityProxyManualUrl === 'string'
      ? parsed.antigravityProxyManualUrl.trim()
      : '';
    const rawAuthRef = typeof parsed?.antigravityProxyAuthRef === 'string'
      ? parsed.antigravityProxyAuthRef.trim()
      : '';
    const mode: ProxyMode = isProxyMode(rawMode) ? rawMode : 'off';
    let manualUrl = rawManual;
    if (rawManual) {
      try {
        manualUrl = normalizeManualProxyUrl(rawManual);
      } catch {
        manualUrl = rawManual;
      }
      if (rawAuthRef && !proxyUrlHasCredentials(manualUrl)) {
        const reader = options?.readKeychainAuth ?? readMacProxyAuthFromKeychain;
        const userInfo = reader(rawAuthRef);
        const schemeIdx = manualUrl.indexOf('://');
        if (userInfo && schemeIdx > 0) {
          const encodePart = (part: string): string => {
            if (!/[@:/?#\[\]]/.test(part)) {
              try {
                if (encodeURIComponent(decodeURIComponent(part)) === part) return part;
              } catch {}
            }
            return encodeURIComponent(part);
          };
          const colonIdx = userInfo.indexOf(':');
          const encodedUserInfo = colonIdx >= 0
            ? `${encodePart(userInfo.slice(0, colonIdx))}:${encodePart(userInfo.slice(colonIdx + 1))}`
            : encodePart(userInfo);
          const assembled = `${manualUrl.slice(0, schemeIdx + 3)}${encodedUserInfo}@${manualUrl.slice(schemeIdx + 3)}`;
          try {
            manualUrl = normalizeManualProxyUrl(assembled);
          } catch {}
        }
      }
    }
    runtimeProxyConfig = { mode, manualUrl };
    clearSystemProxyCache();
    return { ...runtimeProxyConfig };
  } catch {
    runtimeProxyConfig = { mode: 'off', manualUrl: '' };
    clearSystemProxyCache();
    return { ...runtimeProxyConfig };
  }
}

export async function resolveEffectiveProxy(options?: {
  config?: ProxyRuntimeConfig;
  systemSnapshot?: SystemProxySnapshot;
  forceRefreshSystem?: boolean;
  execScutil?: () => Promise<string>;
}): Promise<EffectiveProxyResolution> {
  const cfg = options?.config ?? runtimeProxyConfig;

  if (cfg.mode === 'off') {
    return {
      mode: 'off',
      manualUrl: cfg.manualUrl,
      effectiveUrl: null,
      httpUrl: null,
      httpsUrl: null,
      exceptions: [],
      source: 'off',
    };
  }

  if (cfg.mode === 'manual') {
    try {
      const normalized = normalizeManualProxyUrl(cfg.manualUrl);
      return {
        mode: 'manual',
        manualUrl: normalized,
        effectiveUrl: normalized,
        httpUrl: normalized,
        httpsUrl: normalized,
        exceptions: [],
        source: 'manual',
      };
    } catch {
      return {
        mode: 'manual',
        manualUrl: cfg.manualUrl,
        effectiveUrl: null,
        httpUrl: null,
        httpsUrl: null,
        exceptions: [],
        source: 'invalid_manual',
      };
    }
  }

  const snapshot =
    options?.systemSnapshot ??
    (await readSystemProxySnapshot({
      forceRefresh: options?.forceRefreshSystem,
      execScutil: options?.execScutil,
    }));

  if (snapshot.httpsUrl || snapshot.httpUrl) {
    const httpUrl = snapshot.httpUrl ?? snapshot.httpsUrl;
    const httpsUrl = snapshot.httpsUrl ?? snapshot.httpUrl;
    return {
      mode: 'system',
      manualUrl: cfg.manualUrl,
      effectiveUrl: httpsUrl ?? httpUrl,
      httpUrl,
      httpsUrl,
      exceptions: [...snapshot.exceptions],
      source: 'system',
    };
  }

  if (snapshot.pacEnabled && snapshot.pacUrl) {
    return {
      mode: 'system',
      manualUrl: cfg.manualUrl,
      effectiveUrl: null,
      httpUrl: null,
      httpsUrl: null,
      exceptions: [...snapshot.exceptions],
      source: 'system_pac_unsupported',
    };
  }

  if (snapshot.socksEnabled && snapshot.socksUrl) {
    return {
      mode: 'system',
      manualUrl: cfg.manualUrl,
      effectiveUrl: null,
      httpUrl: null,
      httpsUrl: null,
      exceptions: [...snapshot.exceptions],
      source: 'system_socks_unsupported',
    };
  }

  return {
    mode: 'system',
    manualUrl: cfg.manualUrl,
    effectiveUrl: null,
    httpUrl: null,
    httpsUrl: null,
    exceptions: [...snapshot.exceptions],
    source: 'system_unconfigured',
  };
}
