import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as https from 'node:https';
import * as http from 'node:http';
import {
  applicationTarget,
  isLanguageServerCommandForTarget,
  isLanguageServerExecutableForApp,
  matchingTargetForLanguageServerCommand,
  resolveBundleLayout,
  type ApplicationTarget,
} from './application-target.js';
import { inspectBundle, resolveVerifiedLanguageServerPorts } from './discovery.js';
import { isWindows, lsInspect, type Win32LsProcess } from './platform/index.js';
import { SqliteReadSnapshot } from './sqlite-read.js';
import {
  applyFamilyWindows,
  mergeGroupSets,
} from './quota.js';
import type { LiveLanguageServerStatus, ModelQuota, QuotaGroup } from './account-quota.js';
import { bt } from './i18n.js';
import { LS_CSRF_HEADER, LS_RPC_METHODS, lsRpcPath } from './upstream/ls-protocol.js';
import {
  isEnterpriseVertexUserStatus,
  classifySubscriptionTierCandidate,
  isFreeSubscriptionTier,
  isPaidSubscriptionTier,
  resolveProbeSubscriptionTier,
  mergeSubscriptionTier,
  buildLiveProbeResultFromRpc,
} from './upstream/user-status-decoder.js';

export {
  isEnterpriseVertexUserStatus,
  classifySubscriptionTierCandidate,
  isFreeSubscriptionTier,
  isPaidSubscriptionTier,
  resolveProbeSubscriptionTier,
  mergeSubscriptionTier,
  buildLiveProbeResultFromRpc,
};

const execFileAsync = promisify(execFile);

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options?: { timeout?: number; maxBuffer?: number }
) => Promise<{ stdout: string; stderr?: string }>;

export type ProbeLiveLanguageServerOptions = {
  forceRefresh?: boolean;
  identityOnly?: boolean;
  execFileImpl?: ExecFileLike;
  lsInspectImpl?: () => Promise<Win32LsProcess[]>;
};

export type LanguageServerCandidate = {
  pid: number;
  cmd: string;
  appPath: string;
};

const defaultExecFile: ExecFileLike = (file, args, options) =>
  execFileAsync(file, args, { encoding: 'utf8', ...options });

/** Collect all running language_server candidates matching the supported application target. */
export function collectLanguageServerCandidates(
  psOut: string,
  target: ApplicationTarget = applicationTarget()
): LanguageServerCandidate[] {
  const candidates: LanguageServerCandidate[] = [];
  for (const line of psOut.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const mPid = trimmed.match(/^(\d+)\s+(.+)$/);
    if (!mPid) continue;
    const pidText = mPid[1];
    const cmd = mPid[2];
    if (!pidText || !cmd) continue;
    const pid = Number.parseInt(pidText, 10);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    const matchedTarget = matchingTargetForLanguageServerCommand(cmd, target);
    if (!matchedTarget) continue;
    candidates.push({ pid, cmd, appPath: matchedTarget.appPath });
  }
  return candidates;
}

/** Extract legacy (<= 2.33.0) `--csrf_token` from language_server CLI arguments. */
export function extractCsrfTokenFromCommand(cmd: string): string | null {
  const match = cmd.match(/(?:^|\s)--csrf_token(?:=|\s+)([^\s]+)/);
  return match?.[1] ?? null;
}

/**
 * Extract `ANTIGRAVITY_SERVER_CSRF_TOKEN` (>= 2.34.0) from `ps -E -p <pid> -ww -o args=` output.
 * Strips the leading command-line prefix when present so args or spaces in preceding env vars do not interfere.
 */
export function extractCsrfTokenFromPsEnv(psEnvOutput: string, cmd = ''): string | null {
  const trimmedOut = psEnvOutput.trim();
  if (!trimmedOut) return null;
  const trimmedCmd = cmd.trim();
  let envSection = trimmedOut;
  if (trimmedCmd && trimmedOut.startsWith(trimmedCmd)) {
    const rest = trimmedOut.slice(trimmedCmd.length);
    if (rest.length === 0 || /^\s/.test(rest)) {
      envSection = rest;
    }
  }
  const match = envSection.match(/(?:^|\s)ANTIGRAVITY_SERVER_CSRF_TOKEN=([^\s]+)/);
  return match?.[1] ?? null;
}

/** Parse unique loopback IPv4 listening ports from `lsof -Fn` output. */
export function parseLoopbackListenPorts(lsofOut: string): number[] {
  const ports: number[] = [];
  for (const match of lsofOut.matchAll(/n127\.0\.0\.1:(\d+)/g)) {
    const portText = match[1];
    if (!portText) continue;
    const port = Number.parseInt(portText, 10);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      ports.push(port);
    }
  }
  return Array.from(new Set(ports));
}

async function resolveCandidateCsrfToken(
  candidate: LanguageServerCandidate,
  execFileFn: ExecFileLike
): Promise<string | null> {
  const cliToken = extractCsrfTokenFromCommand(candidate.cmd);
  if (cliToken) return cliToken;
  try {
    const { stdout: psEnvOut } = await execFileFn(
      '/bin/ps',
      ['-E', '-p', String(candidate.pid), '-ww', '-o', 'args='],
      { timeout: 3000, maxBuffer: 16 * 1024 * 1024 }
    );
    return extractCsrfTokenFromPsEnv(psEnvOut, candidate.cmd);
  } catch {
    return null;
  }
}

async function resolveCandidatePorts(
  candidate: LanguageServerCandidate,
  useVerifiedBundlePorts: boolean,
  execFileFn: ExecFileLike
): Promise<number[]> {
  if (useVerifiedBundlePorts) {
    const verifiedPorts = await resolveVerifiedLanguageServerPorts(candidate.pid, candidate.appPath);
    return verifiedPorts ?? [];
  }
  try {
    const { stdout: lsofOut } = await execFileFn(
      '/usr/sbin/lsof',
      ['-nP', '-a', '-p', String(candidate.pid), '-iTCP', '-sTCP:LISTEN', '-Fn'],
      { timeout: 3000 }
    );
    return parseLoopbackListenPorts(lsofOut);
  } catch {
    return [];
  }
}

export type CloudProviderContext = { origin: string; userAgent: string; appVersion: string; clientSubType?: string; identityVersion?: 2 };
const CLOUD_ORIGINS = new Set(['https://cloudcode-pa.googleapis.com', 'https://daily-cloudcode-pa.googleapis.com', 'https://daily-cloudcode-pa.sandbox.googleapis.com']);

export function cloudOriginFromCommand(command: string, target = applicationTarget()): string | null {
  if (!isLanguageServerCommandForTarget(command, target)) return null;
  const value = command.match(/(?:^|\s)--cloud_code_endpoint(?:=|\s+)(?:"([^"]+)"|([^\s"]+))/);
  const raw = value?.[1] ?? value?.[2];
  return raw && CLOUD_ORIGINS.has(raw.replace(/\/$/, '')) ? raw.replace(/\/$/, '') : null;
}

/** The hub component is significant: omitting it makes CCPA return a different model/quota catalogue. */
export function cloudProviderContextFromCommand(command: string, appVersion: string, target = applicationTarget()): CloudProviderContext | null {
  const origin = cloudOriginFromCommand(command, target);
  const option = (name: string) => {
    const m = command.match(new RegExp('(?:^|\\s)--' + name + '(?:=|\\s+)(?:"([^"]+)"|([^\\s"]+))'));
    return m?.[1] ?? m?.[2];
  };
  const clientSubType = option('subclient_type') ?? '';
  if (!origin || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(appVersion)
    || (clientSubType !== '' && !/^[a-z][a-z0-9_-]{0,31}$/.test(clientSubType))
    || (option('override_user_agent_name') ?? 'antigravity') !== 'antigravity'
    || (option('override_ide_version') ?? appVersion) !== appVersion) return null;
  return {
    origin,
    appVersion,
    clientSubType,
    identityVersion: 2,
    userAgent: ['antigravity', clientSubType, appVersion].filter(Boolean).join('/'),
  };
}

function asRpcRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

interface RawUserStatusRpcResponse {
  userStatus?: {
    email?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

function isUserStatusRpcResponse(value: unknown): value is RawUserStatusRpcResponse {
  const rec = asRpcRecord(value);
  const userStatus = asRpcRecord(rec?.userStatus);
  return Boolean(userStatus && typeof userStatus.email === 'string' && userStatus.email);
}

export function validCachedCloudProviderContext(value: unknown, appVersion: string, target = applicationTarget()): value is CloudProviderContext {
  const rec = asRpcRecord(value);
  if (!rec || rec.identityVersion !== 2 || typeof rec.origin !== 'string' || !CLOUD_ORIGINS.has(rec.origin)
    || typeof rec.clientSubType !== 'string'
    || (rec.clientSubType !== '' && !/^[a-z][a-z0-9_-]{0,31}$/.test(rec.clientSubType))) return false;
  const lsPath = resolveBundleLayout(target.appPath).languageServerPath;
  const commandPrefix = /\s/.test(lsPath) ? `"${lsPath}"` : lsPath;
  const expected = cloudProviderContextFromCommand(commandPrefix + ' --cloud_code_endpoint '
    + rec.origin + (rec.clientSubType ? ' --subclient_type ' + rec.clientSubType : ''), appVersion, target);
  return !!expected && rec.appVersion === expected.appVersion && rec.userAgent === expected.userAgent;
}

export class CloudQuotaAuthorityError extends Error {}

const MAX_LOCAL_RPC_BYTES = 4 * 1024 * 1024;

/**
 * 本地免密 RPC 请求 helper，自动处理 HTTP/HTTPS、自签名证书、硬挂钟超时与 4MB 载荷上限
 */
export async function localRpcFetch(
  protocol: 'http' | 'https',
  port: number,
  path: string,
  csrfToken: string,
  body = '{}',
  timeoutMs = 2500
): Promise<unknown> {
  return new Promise<unknown>((resolveReply, rejectReply) => {
    let settled = false;
    let wallTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = <T>(fn: (val: T) => void, val: T) => {
      if (settled) return;
      settled = true;
      if (wallTimer) {
        clearTimeout(wallTimer);
        wallTimer = null;
      }
      fn(val);
    };
    const isHttps = protocol === 'https';
    const client = isHttps ? https : http;
    const req = client.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [LS_CSRF_HEADER]: csrfToken,
          'Content-Length': Buffer.byteLength(body),
        },
        rejectUnauthorized: false,
        timeout: timeoutMs,
      },
      res => {
        const chunks: Buffer[] = [];
        let receivedBytes = 0;
        res.on('data', (chunk: Buffer | string) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          receivedBytes += buf.length;
          if (receivedBytes > MAX_LOCAL_RPC_BYTES) {
            req.destroy();
            finish(rejectReply, new Error(bt('main.response_too_large')));
            return;
          }
          chunks.push(buf);
        });
        res.on('error', err => finish(rejectReply, err));
        res.on('end', () => {
          if (settled) return;
          const data = Buffer.concat(chunks, receivedBytes).toString('utf8');
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            try {
              finish(resolveReply, JSON.parse(data));
            } catch (err) {
              finish(rejectReply, err);
            }
          } else {
            finish(rejectReply, new Error(`HTTP ${res.statusCode}: ${data.slice(0, 200)}`));
          }
        });
      }
    );
    wallTimer = setTimeout(() => {
      req.destroy();
      finish(rejectReply, new Error(bt('account_probe.err.rpc_timeout')));
    }, Math.max(250, timeoutMs));
    wallTimer.unref?.();
    req.on('error', err => finish(rejectReply, err));
    req.on('timeout', () => {
      req.destroy();
      finish(rejectReply, new Error(bt('account_probe.err.rpc_timeout')));
    });
    req.write(body);
    req.end();
  });
}

export async function readAntigravityStateDb(vscdbPath: string, keys: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!existsSync(vscdbPath) || keys.length === 0) return out;
  const reader = new SqliteReadSnapshot(vscdbPath);
  try {
    const quotedKeys = keys.map(k => `'${String(k).replaceAll("'", "''")}'`).join(', ');
    const res = await reader.query(`SELECT key, value FROM ItemTable WHERE key IN (${quotedKeys});`);
    if (res.ok && Array.isArray(res.rows)) {
      for (const r of res.rows) {
        if (typeof r?.key === 'string' && typeof r?.value === 'string') {
          out.set(r.key, r.value);
        }
      }
    }
  } catch {}
  finally {
    await reader.close().catch(() => {});
  }
  return out;
}

export { extractTopicDataString } from './upstream/state-vscdb-schema.js';

let cachedLiveEndpoint: {
  targetAppPath: string;
  pid: number;
  port: number;
  protocol: 'https' | 'http';
  csrfToken: string;
  expiresAt: number;
} | null = null;
const LIVE_ENDPOINT_CACHE_TTL_MS = 60_000;

function isTlsPlaintextFallbackCandidateError(err: unknown): boolean {
  const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : '';
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (/EPROTO|ERR_SSL_WRONG_VERSION_NUMBER|ERR_SSL_PACKET_LENGTH_TOO_LONG|ERR_SSL_HTTP_REQUEST/i.test(code)) {
    return true;
  }
  return /wrong version number|http request|packet length too long|ssl routines|socket hang up|ECONNRESET/i.test(msg);
}

export function clearLiveEndpointCache(): void {
  cachedLiveEndpoint = null;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function probeLiveLanguageServerOnce(
  target: ApplicationTarget,
  fetchImpl: typeof fetch,
  options: ProbeLiveLanguageServerOptions,
  mappers: {
    modelQuotaFromNormalized: (model: ReturnType<typeof applyFamilyWindows>[number]) => ModelQuota;
    groupToQuotaGroup: (group: ReturnType<typeof mergeGroupSets>[number]) => QuotaGroup;
  }
): Promise<LiveLanguageServerStatus | null> {
  const tryPortList = async (
    targetPid: number,
    csrfToken: string,
    ports: number[],
    preferredProtocol?: 'https' | 'http',
    refreshCacheExpiry = true
  ): Promise<LiveLanguageServerStatus | null> => {
    const probeSinglePortStatus = async (port: number): Promise<{ port: number; userStatusData: RawUserStatusRpcResponse; activeProtocol: 'https' | 'http' } | null> => {
      if (fetchImpl !== globalThis.fetch) {
        try {
          const resp = await fetchImpl(`http://127.0.0.1:${port}${lsRpcPath(LS_RPC_METHODS.GET_USER_STATUS)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', [LS_CSRF_HEADER]: csrfToken },
            body: '{}',
          });
          if (resp.ok) {
            const data: unknown = await resp.json();
            if (isUserStatusRpcResponse(data)) return { port, userStatusData: data, activeProtocol: preferredProtocol ?? 'https' };
          }
        } catch {}
        return null;
      }
      const firstProto: 'https' | 'http' = preferredProtocol ?? 'https';
      const secondProto: 'https' | 'http' = firstProto === 'https' ? 'http' : 'https';
      try {
        const data = await localRpcFetch(firstProto, port, lsRpcPath(LS_RPC_METHODS.GET_USER_STATUS), csrfToken, '{}', 1200);
        if (isUserStatusRpcResponse(data)) return { port, userStatusData: data, activeProtocol: firstProto };
      } catch (err) {
        // P1-18 / P1-19: Never downgrade a pinned cached protocol; on initial discovery only fall back
        // from https -> http when TLS handshake indicates a plaintext HTTP loopback service.
        const allowFallback =
          preferredProtocol === undefined &&
          (firstProto !== 'https' || isTlsPlaintextFallbackCandidateError(err));
        if (allowFallback) {
          try {
            const data = await localRpcFetch(secondProto, port, lsRpcPath(LS_RPC_METHODS.GET_USER_STATUS), csrfToken, '{}', 1000);
            if (isUserStatusRpcResponse(data)) return { port, userStatusData: data, activeProtocol: secondProto };
          } catch {}
        }
      }
      return null;
    };

    let matchedPortInfo: { port: number; userStatusData: RawUserStatusRpcResponse; activeProtocol: 'https' | 'http' } | null = null;
    if (fetchImpl !== globalThis.fetch || ports.length <= 1) {
      for (const port of ports) {
        const found = await probeSinglePortStatus(port);
        if (found) {
          matchedPortInfo = found;
          break;
        }
      }
    } else {
      try {
        matchedPortInfo = await Promise.any(
          ports.map(async port => {
            const found = await probeSinglePortStatus(port);
            if (!found) throw new Error('port_not_rpc');
            return found;
          })
        );
      } catch {
        matchedPortInfo = null;
      }
    }

    if (!matchedPortInfo) return null;
    const { port, userStatusData, activeProtocol } = matchedPortInfo;
    const userStatus = userStatusData?.userStatus;
    if (!userStatus?.email) return null;

    if (fetchImpl === globalThis.fetch) {
      const nextExpiresAt =
        !refreshCacheExpiry && cachedLiveEndpoint && cachedLiveEndpoint.pid === targetPid && cachedLiveEndpoint.port === port
          ? cachedLiveEndpoint.expiresAt
          : Date.now() + LIVE_ENDPOINT_CACHE_TTL_MS;
      cachedLiveEndpoint = {
        targetAppPath: target.appPath,
        pid: targetPid,
        port,
        protocol: activeProtocol,
        csrfToken,
        expiresAt: nextExpiresAt,
      };
    }

    let quotaSummaryData: unknown = null;
    if (options?.identityOnly !== true) {
      if (fetchImpl !== globalThis.fetch) {
        try {
          const respQ = await fetchImpl(`http://127.0.0.1:${port}${lsRpcPath(LS_RPC_METHODS.RETRIEVE_USER_QUOTA_SUMMARY)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', [LS_CSRF_HEADER]: csrfToken },
            body: '{}',
          });
          if (respQ.ok) {
            const qRes: unknown = await respQ.json();
            quotaSummaryData = asRpcRecord(qRes)?.response ?? qRes;
          }
        } catch {}
      } else {
        const reqBody = JSON.stringify({ forceRefresh: options?.forceRefresh === true });
        // GetUserStatus 已验证端口传输协议，严禁反向协议重试以免超时翻倍；被动探测收紧预算防止拖慢冷启动
        const summaryTimeoutMs = options?.forceRefresh === true ? 4500 : 2200;
        try {
          const qRes = await localRpcFetch(activeProtocol, port, lsRpcPath(LS_RPC_METHODS.RETRIEVE_USER_QUOTA_SUMMARY), csrfToken, reqBody, summaryTimeoutMs);
          quotaSummaryData = asRpcRecord(qRes)?.response ?? qRes;
        } catch {}
      }
    }

    return buildLiveProbeResultFromRpc(userStatusData, quotaSummaryData, mappers);
  };

  try {
    if (
      fetchImpl === globalThis.fetch &&
      cachedLiveEndpoint &&
      cachedLiveEndpoint.targetAppPath === target.appPath &&
      cachedLiveEndpoint.expiresAt > Date.now() &&
      isPidAlive(cachedLiveEndpoint.pid)
    ) {
      const fastRes = await tryPortList(
        cachedLiveEndpoint.pid,
        cachedLiveEndpoint.csrfToken,
        [cachedLiveEndpoint.port],
        cachedLiveEndpoint.protocol,
        false
      );
      if (fastRes) return fastRes;
      cachedLiveEndpoint = null;
    }

    const useVerifiedBundlePorts = fetchImpl === globalThis.fetch;

    if (options?.lsInspectImpl || (isWindows() && !options?.execFileImpl)) {
      const inspectFn = options?.lsInspectImpl ?? (() => lsInspect());
      const processes = await inspectFn();
      const verifiedApps = new Set<string>();
      for (const proc of processes) {
        if (!Number.isSafeInteger(proc.pid) || proc.pid <= 0) continue;
        let matchedTarget: ApplicationTarget | null = null;
        if (proc.exePath && isLanguageServerExecutableForApp(proc.exePath, target.appPath, true)) {
          const dataDirMatch = proc.cmdLine?.match(/(?:^|\s)--app_data_dir(?:=|\s+)(?:"([^"]+)"|([^\s"]+))/);
          const dataDirectory = dataDirMatch?.[1] ?? dataDirMatch?.[2];
          if (!dataDirectory || dataDirectory === target.dataDirectoryName) {
            matchedTarget = target;
          }
        }
        if (!matchedTarget && proc.cmdLine) {
          const cmdMatched = matchingTargetForLanguageServerCommand(proc.cmdLine, target);
          if (cmdMatched) {
            if (!proc.exePath || isLanguageServerExecutableForApp(proc.exePath, cmdMatched.appPath, true)) {
              matchedTarget = cmdMatched;
            }
          }
        }
        if (!matchedTarget) continue;
        if (useVerifiedBundlePorts && !verifiedApps.has(matchedTarget.appPath)) {
          try {
            await inspectBundle(matchedTarget.appPath);
            verifiedApps.add(matchedTarget.appPath);
          } catch {
            continue;
          }
        }
        const csrfToken = proc.csrfToken?.trim() || extractCsrfTokenFromCommand(proc.cmdLine || '');
        if (!csrfToken) continue;
        const ports = Array.from(
          new Set((proc.ports ?? []).filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535)),
        );
        if (ports.length === 0) continue;
        const liveStatus = await tryPortList(proc.pid, csrfToken, ports);
        if (liveStatus) return liveStatus;
      }
      return null;
    }

    const execFileFn = options?.execFileImpl ?? defaultExecFile;
    const { stdout: psOut } = await execFileFn('/bin/ps', ['-ax', '-ww', '-o', 'pid=,args='], {
      timeout: 3000,
      maxBuffer: 16 * 1024 * 1024,
    });
    const candidates = collectLanguageServerCandidates(psOut, target);

    for (const candidate of candidates) {
      const csrfToken = await resolveCandidateCsrfToken(candidate, execFileFn);
      if (!csrfToken) continue;

      const ports = await resolveCandidatePorts(candidate, useVerifiedBundlePorts, execFileFn);
      if (ports.length === 0) continue;

      const liveStatus = await tryPortList(candidate.pid, csrfToken, ports);
      if (liveStatus) return liveStatus;
    }

    return null;
  } catch {}
  return null;
}
