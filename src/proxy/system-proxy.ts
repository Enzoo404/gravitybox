import { execFile } from 'node:child_process';
import { win32 as win32Path } from 'node:path';
import { promisify } from 'node:util';
import type { SystemProxySnapshot } from './types.js';
import { formatHostForUrl, parseProxyEndpointUrl } from './url.js';

const execFileAsync = promisify(execFile);

const SYSTEM_PROXY_CACHE_TTL_MS = 5_000;

const EMPTY_SYSTEM_SNAPSHOT: SystemProxySnapshot = {
  httpEnabled: false,
  httpUrl: null,
  httpsEnabled: false,
  httpsUrl: null,
  socksEnabled: false,
  socksUrl: null,
  pacEnabled: false,
  pacUrl: null,
  exceptions: [],
};

let systemProxyCache: { snapshot: SystemProxySnapshot; expiresAt: number } | null = null;
let inFlightSystemProxyRead: Promise<SystemProxySnapshot> | null = null;

function buildScutilProxyUrl(
  defaultScheme: 'http' | 'socks5',
  rawHost: string | undefined,
  rawPort: string | undefined,
): string | null {
  const host = (rawHost ?? '').trim();
  const portText = (rawPort ?? '').trim();
  if (!host) return null;

  if (/^https?:\/\//i.test(host)) {
    try {
      const parsed = new URL(host);
      if (parsed.port) return `${parsed.protocol}//${parsed.hostname}:${parsed.port}`;
      if (/^\d+$/.test(portText)) {
        const port = Number.parseInt(portText, 10);
        if (port >= 1 && port <= 65535) {
          return `${parsed.protocol}//${parsed.hostname}:${port}`;
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  if (!/^\d+$/.test(portText)) return null;
  const port = Number.parseInt(portText, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  const formattedHost = formatHostForUrl(host);
  const candidate = `${defaultScheme}://${formattedHost}:${port}`;
  try {
    const parsed = new URL(candidate);
    if (!parsed.hostname) return null;
    return `${parsed.protocol}//${parsed.hostname}:${port}`;
  } catch {
    return null;
  }
}

/**
 * Parse macOS `scutil --proxy` output into a structured snapshot.
 * Tracks brace depth so nested blocks (e.g. `Scoped` / `__SCOPED__`) do not override top-level keys.
 */
export function parseScutilProxyOutput(stdout: string): SystemProxySnapshot {
  const topLevel = new Map<string, string>();
  const exceptions: string[] = [];
  const seenExceptions = new Set<string>();

  let depth = 0;
  let inExceptionsList = false;

  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line === '}') {
      if (inExceptionsList && depth === 2) {
        inExceptionsList = false;
      }
      depth = Math.max(0, depth - 1);
      continue;
    }

    if (depth === 0) {
      if (line.endsWith('{')) {
        depth = 1;
      }
      continue;
    }

    if (depth === 1) {
      if (/^ExceptionsList\s*:\s*<array>\s*\{$/i.test(line)) {
        inExceptionsList = true;
        depth = 2;
        continue;
      }
      if (line.endsWith('{')) {
        depth += 1;
        continue;
      }
      const sep = line.indexOf(':');
      if (sep > 0) {
        const key = line.slice(0, sep).trim();
        const value = line.slice(sep + 1).trim();
        if (key) topLevel.set(key, value);
      }
      continue;
    }

    if (depth === 2 && inExceptionsList) {
      if (line.endsWith('{')) {
        depth += 1;
        continue;
      }
      const match = line.match(/^\d+\s*:\s*(.+)$/);
      if (match && match[1]) {
        let entry = match[1].trim();
        if (
          (entry.startsWith('"') && entry.endsWith('"')) ||
          (entry.startsWith("'") && entry.endsWith("'"))
        ) {
          entry = entry.slice(1, -1).trim();
        }
        if (entry && !seenExceptions.has(entry)) {
          seenExceptions.add(entry);
          exceptions.push(entry);
        }
      }
      continue;
    }

    if (line.endsWith('{')) {
      depth += 1;
    }
  }

  const isEnabled = (key: string): boolean => {
    const v = topLevel.get(key)?.trim().toLowerCase();
    return v === '1' || v === 'true';
  };

  const httpEnabled = isEnabled('HTTPEnable');
  const httpUrl = httpEnabled
    ? buildScutilProxyUrl('http', topLevel.get('HTTPProxy'), topLevel.get('HTTPPort'))
    : null;

  const httpsEnabled = isEnabled('HTTPSEnable');
  // macOS HTTPSProxy is an HTTP proxy endpoint that tunnels HTTPS via HTTP CONNECT.
  const httpsUrl = httpsEnabled
    ? buildScutilProxyUrl('http', topLevel.get('HTTPSProxy'), topLevel.get('HTTPSPort'))
    : null;

  const socksEnabled = isEnabled('SOCKSEnable');
  const socksUrl = socksEnabled
    ? buildScutilProxyUrl('socks5', topLevel.get('SOCKSProxy'), topLevel.get('SOCKSPort'))
    : null;

  const pacEnabled = isEnabled('ProxyAutoConfigEnable');
  const rawPacUrl = topLevel.get('ProxyAutoConfigURLString')?.trim() ?? '';
  const pacUrl = pacEnabled && rawPacUrl ? rawPacUrl : null;

  return {
    httpEnabled: httpEnabled && httpUrl !== null,
    httpUrl,
    httpsEnabled: httpsEnabled && httpsUrl !== null,
    httpsUrl,
    socksEnabled: socksEnabled && socksUrl !== null,
    socksUrl,
    pacEnabled: pacEnabled && pacUrl !== null,
    pacUrl,
    exceptions,
  };
}

/**
 * Parse Windows `reg.exe query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings"` output.
 */
export function parseWindowsInternetSettingsOutput(stdout: string): SystemProxySnapshot {
  const values = new Map<string, string>();
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const match = rawLine.match(/^\s*(\S+)\s+REG_[A-Z0-9_]+\s+(.*)$/i);
    if (!match || !match[1]) continue;
    values.set(match[1].toLowerCase(), (match[2] ?? '').trim());
  }

  const rawEnable = (values.get('proxyenable') ?? '').toLowerCase();
  const proxyEnabled = rawEnable === '0x1' || rawEnable === '1';
  const rawServer = (values.get('proxyserver') ?? '').trim();
  const rawOverride = (values.get('proxyoverride') ?? '').trim();
  const rawPacUrl = (values.get('autoconfigurl') ?? '').trim();

  const exceptions: string[] = [];
  const seenExceptions = new Set<string>();
  if (rawOverride) {
    for (const part of rawOverride.split(';')) {
      const entry = part.trim();
      if (entry && !seenExceptions.has(entry)) {
        seenExceptions.add(entry);
        exceptions.push(entry);
      }
    }
  }

  let httpUrl: string | null = null;
  let httpsUrl: string | null = null;
  let socksUrl: string | null = null;

  if (proxyEnabled && rawServer) {
    const entries = rawServer.includes('=')
      ? rawServer.split(';').map(s => s.trim()).filter(Boolean)
      : [rawServer];

    if (rawServer.includes('=')) {
      for (const item of entries) {
        const eqIdx = item.indexOf('=');
        if (eqIdx <= 0) continue;
        const proto = item.slice(0, eqIdx).trim().toLowerCase();
        const target = item.slice(eqIdx + 1).trim();
        if (!target) continue;
        if (proto === 'http') {
          const parsed = parseProxyEndpointUrl('http', target);
          if (parsed && parsed.scheme !== 'socks') httpUrl = parsed.url;
        } else if (proto === 'https') {
          const parsed = parseProxyEndpointUrl('http', target);
          if (parsed && parsed.scheme !== 'socks') httpsUrl = parsed.url;
        } else if (proto === 'socks' || proto === 'socks4' || proto === 'socks5') {
          const parsed = parseProxyEndpointUrl('socks5', target);
          if (parsed) socksUrl = parsed.url;
        }
      }
    } else {
      const parsed = parseProxyEndpointUrl('http', rawServer);
      if (parsed) {
        if (parsed.scheme === 'socks') {
          socksUrl = parsed.url;
        } else {
          httpUrl = parsed.url;
          httpsUrl = parsed.url;
        }
      }
    }
  }

  const pacUrl = rawPacUrl || null;
  return {
    httpEnabled: httpUrl !== null,
    httpUrl,
    httpsEnabled: httpsUrl !== null,
    httpsUrl,
    socksEnabled: socksUrl !== null,
    socksUrl,
    pacEnabled: pacUrl !== null,
    pacUrl,
    exceptions,
  };
}

/**
 * Build a SystemProxySnapshot from standard proxy environment variables (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NO_PROXY`).
 */
export function parseEnvProxySnapshot(env: NodeJS.ProcessEnv = process.env): SystemProxySnapshot {
  const rawHttp = (env.HTTP_PROXY ?? env.http_proxy ?? '').trim();
  const rawHttps = (env.HTTPS_PROXY ?? env.https_proxy ?? '').trim();
  const rawAll = (env.ALL_PROXY ?? env.all_proxy ?? '').trim();
  const rawNoProxy = (env.NO_PROXY ?? env.no_proxy ?? '').trim();

  let httpUrl: string | null = null;
  let httpsUrl: string | null = null;
  let socksUrl: string | null = null;

  const parsedHttp = parseProxyEndpointUrl('http', rawHttp);
  if (parsedHttp) {
    if (parsedHttp.scheme === 'socks') socksUrl = parsedHttp.url;
    else httpUrl = parsedHttp.url;
  }

  const parsedHttps = parseProxyEndpointUrl('http', rawHttps);
  if (parsedHttps) {
    if (parsedHttps.scheme === 'socks') socksUrl ??= parsedHttps.url;
    else httpsUrl = parsedHttps.url;
  }

  if (!httpUrl && !httpsUrl && !socksUrl && rawAll) {
    const parsedAll = parseProxyEndpointUrl('http', rawAll);
    if (parsedAll) {
      if (parsedAll.scheme === 'socks') {
        socksUrl = parsedAll.url;
      } else {
        httpUrl = parsedAll.url;
        httpsUrl = parsedAll.url;
      }
    }
  }

  const exceptions: string[] = [];
  const seen = new Set<string>();
  if (rawNoProxy) {
    for (const part of rawNoProxy.split(',')) {
      const entry = part.trim();
      if (entry && !seen.has(entry)) {
        seen.add(entry);
        exceptions.push(entry);
      }
    }
  }

  return {
    httpEnabled: httpUrl !== null,
    httpUrl,
    httpsEnabled: httpsUrl !== null,
    httpsUrl,
    socksEnabled: socksUrl !== null,
    socksUrl,
    pacEnabled: false,
    pacUrl: null,
    exceptions,
  };
}

function hasAnyConfiguredProxy(snapshot: SystemProxySnapshot): boolean {
  return snapshot.httpEnabled || snapshot.httpsEnabled || snapshot.socksEnabled || snapshot.pacEnabled;
}

export function resolveWindowsRegExePath(env: NodeJS.ProcessEnv = process.env): string {
  const systemRoot = (env.SystemRoot || env.WINDIR || 'C:\\Windows').trim() || 'C:\\Windows';
  return win32Path.join(systemRoot, 'System32', 'reg.exe');
}

export function clearSystemProxyCache(): void {
  systemProxyCache = null;
}

export async function readSystemProxySnapshot(options?: {
  forceRefresh?: boolean;
  execScutil?: () => Promise<string>;
  execWinReg?: () => Promise<string>;
  env?: NodeJS.ProcessEnv;
}): Promise<SystemProxySnapshot> {
  if (options?.execScutil) {
    try {
      const stdout = await options.execScutil();
      return parseScutilProxyOutput(stdout);
    } catch {
      return { ...EMPTY_SYSTEM_SNAPSHOT, exceptions: [] };
    }
  }

  if (options?.execWinReg) {
    try {
      const stdout = await options.execWinReg();
      const regSnap = parseWindowsInternetSettingsOutput(stdout);
      if (hasAnyConfiguredProxy(regSnap)) return regSnap;
      const envSnap = parseEnvProxySnapshot(options.env ?? {});
      if (hasAnyConfiguredProxy(envSnap)) {
        return {
          ...envSnap,
          exceptions: Array.from(new Set([...regSnap.exceptions, ...envSnap.exceptions])),
        };
      }
      return regSnap;
    } catch {
      return options.env ? parseEnvProxySnapshot(options.env) : { ...EMPTY_SYSTEM_SNAPSHOT, exceptions: [] };
    }
  }

  if (process.platform !== 'darwin' && process.platform !== 'win32') {
    return parseEnvProxySnapshot(options?.env ?? process.env);
  }

  const now = Date.now();
  if (!options?.forceRefresh && systemProxyCache && now < systemProxyCache.expiresAt) {
    return {
      ...systemProxyCache.snapshot,
      exceptions: [...systemProxyCache.snapshot.exceptions],
    };
  }

  if (!options?.forceRefresh && inFlightSystemProxyRead) {
    const snap = await inFlightSystemProxyRead;
    return { ...snap, exceptions: [...snap.exceptions] };
  }

  const task = (async (): Promise<SystemProxySnapshot> => {
    try {
      let parsed: SystemProxySnapshot;
      if (process.platform === 'win32') {
        const { stdout } = await execFileAsync(
          resolveWindowsRegExePath(),
          ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
          { encoding: 'utf8', timeout: 2000, windowsHide: true },
        );
        const regSnap = parseWindowsInternetSettingsOutput(stdout);
        if (hasAnyConfiguredProxy(regSnap)) {
          parsed = regSnap;
        } else {
          const envSnap = parseEnvProxySnapshot(options?.env ?? process.env);
          parsed = hasAnyConfiguredProxy(envSnap)
            ? { ...envSnap, exceptions: Array.from(new Set([...regSnap.exceptions, ...envSnap.exceptions])) }
            : regSnap;
        }
      } else {
        const { stdout } = await execFileAsync('/usr/sbin/scutil', ['--proxy'], {
          encoding: 'utf8',
          timeout: 2000,
        });
        parsed = parseScutilProxyOutput(stdout);
      }
      systemProxyCache = {
        snapshot: parsed,
        expiresAt: Date.now() + SYSTEM_PROXY_CACHE_TTL_MS,
      };
      return parsed;
    } catch {
      const fallback: SystemProxySnapshot =
        process.platform === 'win32'
          ? parseEnvProxySnapshot(options?.env ?? process.env)
          : { ...EMPTY_SYSTEM_SNAPSHOT, exceptions: [] };
      systemProxyCache = {
        snapshot: fallback,
        expiresAt: Date.now() + SYSTEM_PROXY_CACHE_TTL_MS,
      };
      return fallback;
    }
  })();

  inFlightSystemProxyRead = task;
  try {
    const snap = await task;
    return { ...snap, exceptions: [...snap.exceptions] };
  } finally {
    if (inFlightSystemProxyRead === task) {
      inFlightSystemProxyRead = null;
    }
  }
}
