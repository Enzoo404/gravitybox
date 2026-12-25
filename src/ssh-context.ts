import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { open, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, win32 as win32Path } from 'node:path';
import { promisify } from 'node:util';
import type { CDP } from './cdp.js';
import { compareAppVersions } from './semver.js';
import { defaultAntigravityProfileDir, isWindows, processTree, type Win32ProcessTreeEntry } from './platform/index.js';

const execFileRaw = promisify(execFile);

export type WindowSourceKind = 'local' | 'remote';

export interface RemoteWindowIdentity {
  kind: 'remote';
  remoteKey: string;
  hostLabel: string;
  origin: string;
  browserContextId?: string;
  machineId?: string;
  verifiedBy: 'process' | 'process+log';
}

export interface MainWorldSshRemoteProbe {
  ready: boolean;
  kind?: string;
  currentHost?: string;
  connectedCount?: number;
}

export type RemoteWindowVerification =
  | { status: 'verified'; identity: RemoteWindowIdentity }
  | { status: 'pending'; reason: 'bridge_not_ready' }
  | {
      status: 'rejected';
      reason:
        | 'version_too_old'
        | 'shared_local_context'
        | 'not_ssh_kind'
        | 'no_active_ssh_tunnel'
        | 'invalid_url';
    };

export interface SshTunnelProcessInfo {
  pid: number;
  socksPort?: number;
}

export type ExecFileFn = (
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer?: number }
) => Promise<{ stdout: string; stderr?: string }>;

const defaultExecFile: ExecFileFn = (file, args, options) => execFileRaw(file, args, options);

/**
 * 清理 Main World 返回的显示标签，防止控制字符、过长字符串或空白异常污染日志与展示态。
 */
export function sanitizeHostLabel(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.slice(0, 256);
}

/**
 * 清洗主机显示名为纯主机名（与 macOS/Windows 三端统一：剥离 `SSH:` / `SSH · ` / `SSH - ` / `host:` 前缀、离线后缀并拒绝裸 `ssh`）。
 */
export function cleanHostLabel(raw: unknown): string {
  const sanitized = sanitizeHostLabel(raw);
  if (!sanitized) return '';
  let result = sanitized;
  let changed = true;
  while (changed) {
    changed = false;
    const withoutSuffix = result.replace(/(?:\s*(?:（离线）|\(离线\)|\(Offline\)))+$/i, '').trim();
    if (withoutSuffix !== result) {
      result = withoutSuffix;
      changed = true;
    }
    const withoutPrefix = result.replace(/^(?:ssh\s*(?:[:·]|-\s)\s*|host:\s*)+/i, '').trim();
    if (withoutPrefix !== result) {
      result = withoutPrefix;
      changed = true;
    }
  }
  if (!result || result.toLowerCase() === 'ssh') return '';
  return result.slice(0, 256);
}

/**
 * Antigravity 从 2.33.0 起提供 window.sshRemote 预加载桥。
 */
export function supportsSshRemoteBridge(appVersion: string | undefined): boolean {
  if (typeof appVersion !== 'string') return false;
  const trimmed = appVersion.trim();
  if (!/^\d+\.\d+\.\d+/.test(trimmed)) return false;
  return compareAppVersions(trimmed, '2.33.0') >= 0;
}

/**
 * 仅在 Main World（不传 contextId）执行极简只读探针；Isolated World 中 window.sshRemote 恒为 undefined。
 */
export async function probeMainWorldSshRemote(
  cdp: Pick<CDP, 'evaluate'>,
  timeoutMs = 800
): Promise<MainWorldSshRemoteProbe> {
  const expr = `(async () => {
    try {
      const bridge = window.sshRemote;
      if (!bridge || typeof bridge.kind !== 'string') return { ready: false };
      if (bridge.kind !== 'ssh') {
        return { ready: true, kind: String(bridge.kind), currentHost: '', connectedCount: 0 };
      }
      const st = typeof bridge.getState === 'function' ? await bridge.getState() : null;
      const currentHost = typeof st?.currentHost === 'string' ? st.currentHost : '';
      const connectedCount = Array.isArray(st?.connected) ? st.connected.length : 0;
      return { ready: true, kind: 'ssh', currentHost, connectedCount };
    } catch {
      return { ready: false };
    }
  })()`;

  let timer: NodeJS.Timeout | undefined;
  try {
    const raw = await Promise.race([
      cdp.evaluate(expr),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('ssh_probe_timeout')), timeoutMs);
      }),
    ]);
    const rawObj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
    if (!rawObj || rawObj.ready !== true) {
      return { ready: false };
    }
    return {
      ready: true,
      kind: typeof rawObj.kind === 'string' ? rawObj.kind : undefined,
      currentHost: sanitizeHostLabel(rawObj.currentHost),
      connectedCount: typeof rawObj.connectedCount === 'number' && Number.isFinite(rawObj.connectedCount) ? rawObj.connectedCount : 0,
    };
  } catch {
    return { ready: false };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function splitCommandPrefixTokens(args: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < args.length) {
    while (i < args.length && /\s/.test(args[i]!)) i++;
    if (i >= args.length) break;
    let tok = '';
    const q = args[i];
    if (q === '"' || q === "'") {
      i++;
      while (i < args.length && args[i] !== q) {
        if (args[i] === '\\' && i + 1 < args.length && q === '"' && (args[i + 1] === '"' || args[i + 1] === '\\')) i++;
        tok += args[i++];
      }
      if (i < args.length && args[i] === q) i++;
    } else {
      while (i < args.length && !/\s/.test(args[i]!)) tok += args[i++];
    }
    tokens.push(tok);
    if (tok === '--') break;
  }
  return tokens;
}

function isSshExecutableToken(token: string): boolean {
  if (!token) return false;
  const base = basename(token.replaceAll('\\', '/')).toLowerCase();
  return base === 'ssh' || base === 'ssh.exe';
}

function extractSocksPortFromTokens(tokens: string[]): number | undefined {
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok === '--') break;
    let spec: string | undefined;
    if (tok === '-D' && i + 1 < tokens.length) {
      spec = tokens[++i];
    } else if (tok.startsWith('-D') && tok.length > 2) {
      spec = tok.slice(2);
    }
    if (!spec) continue;
    const match = spec.match(/^(?:(?:127\.0\.0\.1|\[::1\]|localhost):)?(\d{1,5})$/i);
    if (match) {
      const port = Number(match[1]);
      if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
    }
  }
  return undefined;
}

export function resolveWindowsPowerShellPath(env: NodeJS.ProcessEnv = process.env): string {
  const systemRoot = (env.SystemRoot || env.WINDIR || 'C:\\Windows').trim() || 'C:\\Windows';
  return win32Path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/**
 * 解析 `ps -ax -ww -o pid=,ppid=,args=` 输出，筛选父进程（或可选全部后代链）属于官方 Antigravity 的活跃 `ssh -D` 隧道。
 */
export function parseSshTunnelProcesses(
  psStdout: string,
  antigravityPid: number,
  options?: { includeDescendants?: boolean }
): SshTunnelProcessInfo[] {
  if (!Number.isSafeInteger(antigravityPid) || antigravityPid <= 0) return [];
  const rows: Array<{ pid: number; ppid: number; args: string }> = [];
  for (const line of psStdout.split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+(\d+)(?:\s+([\s\S]*))?$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(ppid) || ppid < 0) continue;
    rows.push({ pid, ppid, args: m[3] ?? '' });
  }

  let matchedPids: Set<number> | null = null;
  if (options?.includeDescendants) {
    const childrenByPpid = new Map<number, number[]>();
    for (const row of rows) {
      if (row.pid === row.ppid) continue;
      let list = childrenByPpid.get(row.ppid);
      if (!list) {
        list = [];
        childrenByPpid.set(row.ppid, list);
      }
      list.push(row.pid);
    }
    matchedPids = new Set<number>();
    const queue: number[] = [antigravityPid];
    while (queue.length > 0) {
      const parentPid = queue.shift()!;
      const children = childrenByPpid.get(parentPid);
      if (!children) continue;
      for (const childPid of children) {
        if (childPid === antigravityPid || matchedPids.has(childPid)) continue;
        matchedPids.add(childPid);
        queue.push(childPid);
      }
    }
  }

  const results: SshTunnelProcessInfo[] = [];
  for (const row of rows) {
    if (matchedPids ? !matchedPids.has(row.pid) : row.ppid !== antigravityPid) continue;
    if (!row.args) continue;
    const tokens = splitCommandPrefixTokens(row.args);
    if (tokens.length === 0 || !isSshExecutableToken(tokens[0]!)) continue;
    const socksPort = extractSocksPortFromTokens(tokens);
    if (socksPort === undefined) continue;
    results.push({ pid: row.pid, socksPort });
  }
  return results;
}

export async function hasActiveAntigravitySshTunnel(
  antigravityPid: number,
  deps?: { execFile?: ExecFileFn; processTreeImpl?: () => Promise<Win32ProcessTreeEntry[]> }
): Promise<{ found: boolean; tunnels: SshTunnelProcessInfo[] }> {
  if (!Number.isSafeInteger(antigravityPid) || antigravityPid <= 0) {
    return { found: false, tunnels: [] };
  }
  if ((isWindows() && !deps?.execFile) || deps?.processTreeImpl) {
    try {
      const entries = await (deps?.processTreeImpl ? deps.processTreeImpl() : processTree());
      const formatted = entries
        .map((entry) => {
          const args = (entry.cmdLine || entry.exePath || entry.exeName || '').replace(/[\r\n]+/g, ' ').trim();
          return `${entry.pid} ${entry.ppid} ${args}`;
        })
        .join('\n');
      const tunnels = parseSshTunnelProcesses(formatted, antigravityPid, { includeDescendants: true });
      return { found: tunnels.length > 0, tunnels };
    } catch {
      if (deps?.processTreeImpl) {
        return { found: false, tunnels: [] };
      }
      try {
        const cmd = 'Get-CimInstance Win32_Process | ForEach-Object { $cl = ($_.CommandLine -replace "[\\r\\n]+", " "); "$($_.ProcessId) $($_.ParentProcessId) $cl" }';
        const { stdout } = await execFileRaw(
          resolveWindowsPowerShellPath(),
          ['-NoProfile', '-NonInteractive', '-Command', cmd],
          { timeout: 5000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }
        );
        const tunnels = parseSshTunnelProcesses(String(stdout ?? ''), antigravityPid, { includeDescendants: true });
        return { found: tunnels.length > 0, tunnels };
      } catch {
        return { found: false, tunnels: [] };
      }
    }
  }
  const exec = deps?.execFile ?? defaultExecFile;
  try {
    const { stdout } = await exec('/bin/ps', ['-ax', '-ww', '-o', 'pid=,ppid=,args='], {
      timeout: 2500,
      maxBuffer: 16 * 1024 * 1024,
    });
    const tunnels = parseSshTunnelProcesses(stdout, antigravityPid, { includeDescendants: true });
    return { found: tunnels.length > 0, tunnels };
  } catch {
    return { found: false, tunnels: [] };
  }
}

const LOG_TIMESTAMP_RE = /^(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}(?:\.\d{3})?)/;

const processStartMsCache = new Map<number, { checkedAt: number; startMs?: number }>();

/**
 * 查询指定 PID 的进程启动时间戳（毫秒），用于限定 `main.log` 校验窗口。
 * 无法安全获取时返回 `undefined`，调用方须降级为 `'process'`，绝不信任无界历史日志。
 */
export async function resolveProcessStartTimeMs(
  pid: number,
  deps?: { execFile?: ExecFileFn }
): Promise<number | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  if (!deps?.execFile) {
    const cached = processStartMsCache.get(pid);
    if (cached && Date.now() - cached.checkedAt < 60_000) {
      return cached.startMs;
    }
  }
  if (isWindows() && !deps?.execFile) {
    return undefined;
  }
  const exec = deps?.execFile ?? defaultExecFile;
  try {
    const { stdout } = await exec('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
      timeout: 1500,
      maxBuffer: 64 * 1024,
    });
    const firstLine = stdout.split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? '';
    const parsedMs = firstLine ? Date.parse(firstLine) : Number.NaN;
    const result = Number.isFinite(parsedMs) && parsedMs > 0 ? parsedMs : undefined;
    if (!deps?.execFile) {
      processStartMsCache.set(pid, { checkedAt: Date.now(), startMs: result });
      if (processStartMsCache.size > 32) {
        const oldest = processStartMsCache.keys().next().value;
        if (oldest !== undefined) processStartMsCache.delete(oldest);
      }
    }
    return result;
  } catch {
    return undefined;
  }
}

/**
 * 可选只读增强校验：读取 Antigravity main.log 末尾 256KB，确认当前进程周期内的连接端口记录。
 * 要求必须提供真实 `hostLabel`（禁止 `'SSH Host'` 通用回退）；调用方（`verifyRemotePageWindow`）
 * 须传入当前主进程启动时间 `sinceMs`，无法获取时降级 `'process'`。
 */
export async function matchMainLogRemotePort(
  originPort: string,
  hostLabel: string,
  options?: { logPath?: string; sinceMs?: number }
): Promise<boolean> {
  if (!originPort || !hostLabel || hostLabel === 'SSH Host') return false;
  if (
    options?.sinceMs !== undefined &&
    (typeof options.sinceMs !== 'number' || !Number.isFinite(options.sinceMs) || options.sinceMs <= 0)
  ) {
    return false;
  }
  const defaultLogPath = isWindows()
    ? join(defaultAntigravityProfileDir(), 'logs', 'main.log')
    : join(homedir(), 'Library', 'Logs', 'Antigravity', 'main.log');
  const logPath = options?.logPath ?? defaultLogPath;
  const needles = [
    `[SSH] Connected to ${hostLabel} at https://127.0.0.1:${originPort}/`,
    `[SSH] Connected to ${hostLabel} at http://127.0.0.1:${originPort}/`,
  ];
  try {
    const st = await stat(logPath);
    if (!st.isFile() || st.size <= 0) return false;
    const maxBytes = 262_144;
    const readSize = Math.min(st.size, maxBytes);
    const startOffset = Math.max(0, st.size - readSize);
    const fh = await open(logPath, 'r');
    try {
      const buf = Buffer.allocUnsafe(readSize);
      const { bytesRead } = await fh.read(buf, 0, readSize, startOffset);
      const text = buf.subarray(0, bytesRead).toString('utf8');
      const lines = text.split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]!;
        if (!needles.some(needle => line.includes(needle))) continue;
        if (options?.sinceMs !== undefined) {
          const tsMatch = line.match(LOG_TIMESTAMP_RE);
          if (!tsMatch) continue;
          const parsedMs = Date.parse(tsMatch[1]!.replace(' ', 'T'));
          if (!Number.isFinite(parsedMs) || parsedMs < options.sinceMs - 10_000) {
            continue;
          }
        }
        return true;
      }
      return false;
    } finally {
      await fh.close();
    }
  } catch {
    return false;
  }
}

export function buildRemoteWindowKey(hostLabel: string, origin: string): string {
  return createHash('sha256')
    .update(JSON.stringify(['ssh-window', hostLabel, origin]))
    .digest('hex')
    .slice(0, 16);
}

/**
 * 对未在本机监听的 allowedTarget 执行零网络 SSH 窗口准入三联验真：
 * 1) 仅 2.33.0+ 放行；
 * 2) 若存在已知本地浏览器上下文，必须与其隔离；
 * 3) Main World window.sshRemote.kind === 'ssh'（未就绪返回 pending）；
 * 4) 本机 ps 存在父进程为官方 Antigravity 主进程的活跃 ssh -D 隧道。
 */
export async function verifyRemotePageWindow(params: {
  appVersion: string;
  antigravityPid: number;
  url: string;
  cdp: Pick<CDP, 'evaluate'>;
  browserContextId?: string;
  localBrowserContextIds?: ReadonlySet<string>;
  probeTimeoutMs?: number;
  deps?: { execFile?: ExecFileFn; logPath?: string; mainLogSinceMs?: number };
}): Promise<RemoteWindowVerification> {
  if (!supportsSshRemoteBridge(params.appVersion)) {
    return { status: 'rejected', reason: 'version_too_old' };
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(params.url);
    if ((parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') || parsedUrl.hostname !== '127.0.0.1' || !parsedUrl.port) {
      return { status: 'rejected', reason: 'invalid_url' };
    }
  } catch {
    return { status: 'rejected', reason: 'invalid_url' };
  }

  if (
    params.browserContextId &&
    params.localBrowserContextIds &&
    params.localBrowserContextIds.size > 0 &&
    params.localBrowserContextIds.has(params.browserContextId)
  ) {
    return { status: 'rejected', reason: 'shared_local_context' };
  }

  const probe = await probeMainWorldSshRemote(params.cdp, params.probeTimeoutMs ?? 800);
  if (!probe.ready) {
    return { status: 'pending', reason: 'bridge_not_ready' };
  }
  if (probe.kind !== 'ssh') {
    return { status: 'rejected', reason: 'not_ssh_kind' };
  }

  const tunnelRes = await hasActiveAntigravitySshTunnel(params.antigravityPid, params.deps);
  if (!tunnelRes.found) {
    return { status: 'rejected', reason: 'no_active_ssh_tunnel' };
  }

  const cleanedHost = cleanHostLabel(probe.currentHost);
  const hostLabel = cleanedHost || 'SSH Host';
  const origin = parsedUrl.origin;
  const effectiveSinceMs =
    typeof params.deps?.mainLogSinceMs === 'number' &&
    Number.isFinite(params.deps.mainLogSinceMs) &&
    params.deps.mainLogSinceMs > 0
      ? params.deps.mainLogSinceMs
      : await resolveProcessStartTimeMs(params.antigravityPid, params.deps);
  const logMatched =
    Boolean(cleanedHost) && effectiveSinceMs !== undefined
      ? await matchMainLogRemotePort(parsedUrl.port, cleanedHost, {
          logPath: params.deps?.logPath,
          sinceMs: effectiveSinceMs,
        })
      : false;

  return {
    status: 'verified',
    identity: {
      kind: 'remote',
      remoteKey: buildRemoteWindowKey(hostLabel, origin),
      hostLabel,
      origin,
      browserContextId: params.browserContextId,
      verifiedBy: logMatched ? 'process+log' : 'process',
    },
  };
}
