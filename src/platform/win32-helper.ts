import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultAntigravityInstallDirs, isPathUnder, normalizePathForCompare } from './paths.js';

export interface Win32HelperOptions {
  helperPath?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface Win32LsProcess {
  pid: number;
  exePath: string;
  cmdLine: string;
  ports: number[];
  csrfToken: string | null;
}

export interface Win32PortOwner {
  pid: number;
  exePath: string;
  localAddress: string;
  port: number;
}

export type Win32AppProcessRole = 'ui' | 'detached_daemon' | 'crashpad' | 'other';

export interface Win32AppProcess {
  pid: number;
  ppid?: number;
  exePath: string;
  cmdLine: string;
  role?: Win32AppProcessRole;
}

export interface Win32ProcessTreeEntry {
  pid: number;
  ppid: number;
  exeName: string;
  exePath: string;
  cmdLine: string;
}

export type WindowsDetachedDaemonKind = 'language_server' | 'sidecar';

export interface WindowsProcessClassification {
  uiRunning: boolean;
  insidersRunning: boolean;
  detachedDaemons: Array<{
    pid: number;
    ppid: number;
    kind: WindowsDetachedDaemonKind;
    exePath: string;
    cmdLine: string;
  }>;
  detachedDaemonKinds: WindowsDetachedDaemonKind[];
}

export type Win32GracefulCloseReason =
  | 'clean_exit'
  | 'background_resident'
  | 'background_terminated'
  | 'visible_window_open'
  | 'timeout'
  | (string & {});

export interface Win32GracefulCloseResult {
  closed: boolean;
  remainingPids: number[];
  reason?: Win32GracefulCloseReason;
}

export interface Win32GracefulCloseOptions extends Win32HelperOptions {
  closeTimeoutMs?: number;
  /**
   * Explicit user-confirmed opt-in to terminate headless/background processes
   * remaining after all visible windows have closed (`--confirm-background-exit`).
   * Default `false`: strictly graceful WM_CLOSE only, zero TerminateProcess.
   */
  confirmBackgroundExit?: boolean;
  /**
   * Explicit user-confirmed opt-in to also include detached background daemons
   * (`language_server` / `sidecar`) when `confirmBackgroundExit` is `true`.
   */
  includeDetachedDaemons?: boolean;
  graceMs?: number;
}

export type Win32PipeVerifyReason =
  | 'pid_mismatch'
  | 'sid_mismatch'
  | 'integrity_mismatch'
  | 'exe_mismatch'
  | 'pipe_not_found'
  | (string & {});

export interface Win32VerifyPipeServerOptions extends Win32HelperOptions {
  expectedPid?: number;
  expectedExe?: string;
}

export interface Win32VerifyPipeServerResult {
  verified: boolean;
  pipeName: string;
  serverPid: number | null;
  sameUserSid: boolean;
  exePath: string;
  reason: Win32PipeVerifyReason | null;
}

export interface Win32FileOwnerResult {
  ownedByCurrentUser: boolean;
  isReparsePoint: boolean;
  reason: string | null;
}

export interface Win32PipeRequestOptions extends Win32HelperOptions {
  pipeName: string;
  expectedPid: number;
  expectedExe?: string;
  requestPayload: Record<string, unknown>;
}

export interface Win32PeVersion {
  fileVersion: string;
  productVersion: string;
  productName: string;
  companyName: string;
}

export class Win32HelperError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'Win32HelperError';
    this.code = code;
  }
}

const HELPER_BINARY_NAME = 'gravitybox-win-helper.exe';
const MAX_HELPER_OUTPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_HELPER_TIMEOUT_MS = 8_000;

/**
 * Candidate search order for `gravitybox-win-helper.exe`:
 * 1. Explicit `explicitPath` option
 * 2. `process.env.GRAVITYBOX_WIN_HELPER_PATH`
 * 3. `windows/win-helper/target/x86_64-pc-windows-msvc/release/gravitybox-win-helper.exe`
 * 4. `windows/win-helper/target/release/gravitybox-win-helper.exe`
 * 5. `windows/win-helper/target/debug/gravitybox-win-helper.exe`
 * 6. Packaged relative `resources/gravitybox-win-helper.exe` locations
 */
function stripVerbatimPrefix(filePath: string): string {
  if (/^\\\\\?\\UNC\\/i.test(filePath)) return '\\\\' + filePath.slice(8);
  if (/^\\\\\?\\/.test(filePath)) return filePath.slice(4);
  return filePath;
}

export function resolveWin32HelperCandidates(explicitPath?: string): string[] {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = join(moduleDir, '..', '..');
  const execDir = dirname(process.execPath);

  const raw = [
    explicitPath?.trim(),
    process.env.GRAVITYBOX_WIN_HELPER_PATH?.trim(),
    join(repoRoot, 'windows', 'win-helper', 'target', 'x86_64-pc-windows-msvc', 'release', HELPER_BINARY_NAME),
    join(repoRoot, 'windows', 'win-helper', 'target', 'release', HELPER_BINARY_NAME),
    join(repoRoot, 'windows', 'win-helper', 'target', 'debug', HELPER_BINARY_NAME),
    join(repoRoot, 'resources', HELPER_BINARY_NAME),
    // Packaged layout: <app>/resources/core/dist/platform/win32-helper.js -> <app>/resources/gravitybox-win-helper.exe
    join(moduleDir, '..', '..', '..', HELPER_BINARY_NAME),
    // Packaged runtime layout: <app>/resources/runtime/node.exe -> <app>/resources/gravitybox-win-helper.exe
    join(execDir, '..', HELPER_BINARY_NAME),
    join(execDir, 'resources', HELPER_BINARY_NAME),
    join(execDir, HELPER_BINARY_NAME),
  ];

  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const item of raw) {
    if (!item) continue;
    const normalized = stripVerbatimPrefix(item);
    const key = normalized.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push(normalized);
    }
  }
  return candidates;
}

export function resolveWin32HelperPath(
  explicitPath?: string,
  existsFn: (path: string) => boolean = existsSync,
): string | null {
  for (const candidate of resolveWin32HelperCandidates(explicitPath)) {
    if (existsFn(candidate)) return candidate;
  }
  return null;
}

interface RawHelperErrorResponse {
  ok: false;
  code?: unknown;
  error?: unknown;
}

interface InvokeOptions extends Win32HelperOptions {
  stdinJson?: unknown;
  /** Suppress echoing stdout details in error messages for commands handling credentials/tokens. */
  sensitiveOutput?: boolean;
  /** Override stdout buffer byte limit for framed base64 / JSON-escaped responses. */
  maxOutputBytes?: number;
}

function sanitizeHelperMessage(text: unknown, fallback: string): string {
  if (typeof text !== 'string') return fallback;
  const cleaned = text.replace(/[\r\n]+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, 240) : fallback;
}

async function invokeWin32Helper<T extends Record<string, unknown>>(
  args: string[],
  options: InvokeOptions = {},
): Promise<T> {
  const helperPath = resolveWin32HelperPath(options.helperPath);
  if (!helperPath) {
    throw new Win32HelperError(
      'HELPER_NOT_FOUND',
      `Unable to locate ${HELPER_BINARY_NAME}. Build windows/win-helper or set GRAVITYBOX_WIN_HELPER_PATH.`,
    );
  }

  options.signal?.throwIfAborted();

  const timeoutMs = Math.max(500, options.timeoutMs ?? DEFAULT_HELPER_TIMEOUT_MS);
  const stdinPayload = options.stdinJson !== undefined ? JSON.stringify(options.stdinJson) + '\n' : undefined;

  return new Promise<T>((resolveResult, reject) => {
    const child = spawn(helperPath, args, {
      stdio: [stdinPayload !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let settled = false;
    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;

    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (val: T) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveResult(val);
    };

    let killed = false;
    const killChild = () => {
      if (killed) return;
      killed = true;
      try { child.stdin?.destroy(); } catch {}
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
      try {
        child.kill();
      } catch {
        // ignore kill failures
      }
      try { child.unref(); } catch {}
    };

    const onAbort = () => {
      killChild();
      fail(new Win32HelperError('HELPER_ABORTED', `win32-helper command aborted: ${args[0] ?? 'unknown'}`));
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      killChild();
      fail(new Win32HelperError('HELPER_TIMEOUT', `win32-helper timed out after ${timeoutMs}ms (${args[0] ?? 'unknown'})`));
    }, timeoutMs);

    const maxOutputBytes = Math.max(MAX_HELPER_OUTPUT_BYTES, options.maxOutputBytes ?? MAX_HELPER_OUTPUT_BYTES);
    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxOutputBytes) {
        killChild();
        fail(new Win32HelperError('HELPER_OUTPUT_TOO_LARGE', `win32-helper output exceeded ${maxOutputBytes} bytes`));
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (settled || stderrBytes >= 8192) return;
      const remaining = 8192 - stderrBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });

    child.once('error', (error: NodeJS.ErrnoException) => {
      const code = error?.code === 'ENOENT' ? 'HELPER_NOT_FOUND' : 'HELPER_SPAWN_ERROR';
      fail(new Win32HelperError(code, `Failed to spawn ${HELPER_BINARY_NAME}: ${sanitizeHelperMessage(error?.message, code)}`));
    });

    child.once('close', (exitCode) => {
      if (settled) return;
      const stdoutText = Buffer.concat(stdoutChunks).toString('utf8').trim();
      const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
      let parsed: unknown;
      if (stdoutText) {
        try {
          parsed = JSON.parse(stdoutText);
        } catch {
          const lastLine = stdoutText.split(/\r?\n/).filter((line) => line.trim()).pop();
          if (lastLine) {
            try {
              parsed = JSON.parse(lastLine);
            } catch {
              parsed = undefined;
            }
          }
        }
      }

      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        if (record.ok === true) {
          succeed(record as T);
          return;
        }
        if (record.ok === false) {
          const errResp = record as unknown as RawHelperErrorResponse;
          const code = typeof errResp.code === 'string' && errResp.code.trim() ? errResp.code.trim() : 'HELPER_ERROR';
          const fallbackMsg = `win32-helper failed with code ${code}`;
          const message = options.sensitiveOutput
            ? fallbackMsg
            : sanitizeHelperMessage(errResp.error, fallbackMsg);
          fail(new Win32HelperError(code, message));
          return;
        }
      }

      const detail = options.sensitiveOutput
        ? `exit=${exitCode ?? 'null'}`
        : sanitizeHelperMessage(stderrText || `exit=${exitCode ?? 'null'}`, `exit=${exitCode ?? 'null'}`);
      fail(new Win32HelperError('HELPER_INVALID_RESPONSE', `win32-helper (${args[0] ?? 'unknown'}) returned invalid JSON (${detail})`));
    });

    if (stdinPayload !== undefined && child.stdin) {
      child.stdin.on('error', () => {
        // EPIPE is handled by close/error listeners
      });
      child.stdin.end(stdinPayload, 'utf8');
    }
  });
}

/**
 * Read a generic credential from Windows Credential Manager (`${service}:${account}`).
 * Returns `null` when not found.
 */
export async function credRead(
  service: string,
  account: string,
  options?: Win32HelperOptions,
): Promise<string | null> {
  const res = await invokeWin32Helper<{ ok: true; found?: boolean; value?: string | null }>(
    ['cred-read', '--service', service, '--account', account],
    { ...options, sensitiveOutput: true },
  );
  if (!res.found) return null;
  return typeof res.value === 'string' ? res.value : null;
}

/**
 * Write a generic credential to Windows Credential Manager (`${service}:${account}`).
 * Secret payload is strictly transmitted over stdin JSON, never in argv.
 */
export async function credWrite(
  service: string,
  account: string,
  value: string,
  options?: Win32HelperOptions,
): Promise<void> {
  await invokeWin32Helper<{ ok: true }>(
    ['cred-write'],
    { ...options, stdinJson: { service, account, value }, sensitiveOutput: true },
  );
}

/**
 * Delete a generic credential from Windows Credential Manager (`${service}:${account}`).
 */
export async function credDelete(
  service: string,
  account: string,
  options?: Win32HelperOptions,
): Promise<{ deleted: boolean }> {
  const res = await invokeWin32Helper<{ ok: true; deleted?: boolean }>(
    ['cred-delete', '--service', service, '--account', account],
    options,
  );
  return { deleted: res.deleted === true };
}

/**
 * Inspect running Antigravity language server processes, listening 127.0.0.1 ports,
 * command line, and CSRF token (from CLI flag or PEB environment block).
 */
export async function lsInspect(
  options?: Win32HelperOptions & { exeFilter?: string },
): Promise<Win32LsProcess[]> {
  const args = ['ls-inspect'];
  if (options?.exeFilter) {
    args.push('--exe-filter', options.exeFilter);
  }
  const res = await invokeWin32Helper<{ ok: true; processes?: unknown }>(args, {
    ...options,
    sensitiveOutput: true,
  });
  if (!Array.isArray(res.processes)) {
    throw new Win32HelperError('HELPER_INVALID_RESPONSE', 'win32-helper ls-inspect returned invalid processes list');
  }
  return res.processes
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .map((item) => ({
      pid: Number(item.pid) || 0,
      exePath: typeof item.exePath === 'string' ? item.exePath : '',
      cmdLine: typeof item.cmdLine === 'string' ? item.cmdLine : '',
      ports: Array.isArray(item.ports)
        ? item.ports.map((p) => Number(p)).filter((p) => Number.isInteger(p) && p > 0 && p <= 65535)
        : [],
      csrfToken: typeof item.csrfToken === 'string' && item.csrfToken.length > 0 ? item.csrfToken : null,
    }))
    .filter((item) => item.pid > 0);
}

/**
 * Find processes listening on a specific TCP port (IPv4 and IPv6).
 */
export async function portOwner(
  port: number,
  options?: Win32HelperOptions,
): Promise<Win32PortOwner[]> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Win32HelperError('INVALID_PORT', `Invalid TCP port: ${String(port)}`);
  }
  const res = await invokeWin32Helper<{ ok: true; owners?: unknown }>(
    ['port-owner', '--port', String(port)],
    options,
  );
  if (!Array.isArray(res.owners)) {
    throw new Win32HelperError('HELPER_INVALID_RESPONSE', 'win32-helper port-owner returned invalid owners list');
  }
  return res.owners
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .map((item) => ({
      pid: Number(item.pid) || 0,
      exePath: typeof item.exePath === 'string' ? item.exePath : '',
      localAddress: typeof item.localAddress === 'string' ? item.localAddress : '',
      port: Number(item.port) || port,
    }))
    .filter((item) => item.pid > 0);
}

/**
 * Enumerate running processes whose executable path matches any of the given prefixes.
 */
export async function appProcesses(
  prefixes: string[] = [],
  options?: Win32HelperOptions,
): Promise<Win32AppProcess[]> {
  const args = ['app-processes'];
  for (const prefix of prefixes) {
    if (typeof prefix === 'string' && prefix.trim()) {
      args.push('--prefix', prefix);
    }
  }
  const res = await invokeWin32Helper<{ ok: true; processes?: unknown }>(args, options);
  if (!Array.isArray(res.processes)) {
    throw new Win32HelperError('HELPER_INVALID_RESPONSE', 'win32-helper app-processes returned invalid processes list');
  }
  return res.processes
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .map((item): Win32AppProcess => {
      const ppidRaw = Number(item.ppid);
      const roleRaw = typeof item.role === 'string' ? item.role : undefined;
      const role: Win32AppProcessRole | undefined =
        roleRaw === 'ui' || roleRaw === 'detached_daemon' || roleRaw === 'crashpad' || roleRaw === 'other'
          ? roleRaw
          : undefined;
      return {
        pid: Number(item.pid) || 0,
        ...(Number.isInteger(ppidRaw) && ppidRaw >= 0 ? { ppid: ppidRaw } : {}),
        exePath: typeof item.exePath === 'string' ? item.exePath : '',
        cmdLine: typeof item.cmdLine === 'string' ? item.cmdLine : '',
        ...(role ? { role } : {}),
      };
    })
    .filter((item) => item.pid > 0);
}

/**
 * Enumerate active user processes (pid, ppid, exeName, exePath, cmdLine) via win-helper.
 */
export async function processTree(
  options?: Win32HelperOptions,
): Promise<Win32ProcessTreeEntry[]> {
  const res = await invokeWin32Helper<{ ok: true; processes?: unknown }>(['process-tree'], options);
  if (!Array.isArray(res.processes)) {
    throw new Win32HelperError('HELPER_INVALID_RESPONSE', 'win32-helper process-tree returned invalid processes list');
  }
  return res.processes
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .map((item) => ({
      pid: Number(item.pid) || 0,
      ppid: Number.isInteger(Number(item.ppid)) && Number(item.ppid) >= 0 ? Number(item.ppid) : 0,
      exeName: typeof item.exeName === 'string' ? item.exeName : '',
      exePath: typeof item.exePath === 'string' ? item.exePath : '',
      cmdLine: typeof item.cmdLine === 'string' ? item.cmdLine : '',
    }))
    .filter((item) => item.pid > 0);
}

function windowsExeBasenameLower(exePath: string, cmdLine: string): string {
  const norm = normalizePathForCompare(exePath || '', 'win32');
  if (norm) {
    const slash = norm.lastIndexOf('/');
    return slash >= 0 ? norm.slice(slash + 1) : norm;
  }
  const trimmed = cmdLine.trim();
  if (!trimmed) return '';
  const firstToken = trimmed.startsWith('"')
    ? trimmed.slice(1, Math.max(1, trimmed.indexOf('"', 1)))
    : (trimmed.split(/\s+/)[0] ?? '');
  const normTok = normalizePathForCompare(firstToken, 'win32');
  const slash = normTok.lastIndexOf('/');
  return slash >= 0 ? normTok.slice(slash + 1) : normTok;
}

const WINDOWS_INSIDERS_PATH_RE = /\/antigravity(?:\s*-\s*|\s+)insiders(?:\/|$)/i;
const WINDOWS_INSIDERS_EXE_RE = /^antigravity(?:\s*-\s*|\s+)insiders\.exe$/i;

/**
 * Classify Windows Antigravity processes using the same isolation contract as macOS:
 * - Excludes `chrome_crashpad_handler.exe`
 * - Flags any Insiders executable under Insiders roots
 * - Distinguishes live UI / browser helpers from detached background daemons (`language_server` / `sidecar`)
 */
export function classifyWindowsProcesses(
  processes: Win32AppProcess[],
  stableAppPath: string,
  installDirs: string[] = defaultAntigravityInstallDirs(),
): WindowsProcessClassification {
  const cleanDir = (dir: string) => dir.replace(/[\\/]+$/, '');
  const stableRoots = Array.from(new Set([
    stableAppPath,
    ...installDirs.map((dir) => `${cleanDir(dir)}\\Antigravity`),
  ].filter(Boolean)));
  const insidersRoots = Array.from(new Set(
    installDirs.flatMap((dir) => {
      const base = cleanDir(dir);
      return [
        `${base}\\Antigravity - Insiders`,
        `${base}\\Antigravity Insiders`,
        `${base}\\Antigravity-Insiders`,
      ];
    }),
  ));
  const isInsidersProcess = (proc: Win32AppProcess, exeName: string): boolean => {
    if (insidersRoots.some((root) => isPathUnder(proc.exePath, root, 'win32'))) return true;
    const normExe = normalizePathForCompare(proc.exePath, 'win32');
    return WINDOWS_INSIDERS_PATH_RE.test(normExe) || WINDOWS_INSIDERS_EXE_RE.test(exeName);
  };

  const byPid = new Map<number, Win32AppProcess>();
  const uiRootPids = new Set<number>();
  for (const proc of processes) {
    byPid.set(proc.pid, proc);
    const exeName = windowsExeBasenameLower(proc.exePath, proc.cmdLine);
    if (proc.role === 'crashpad' || exeName === 'chrome_crashpad_handler.exe') continue;
    if (isInsidersProcess(proc, exeName)) continue;
    if (proc.role === 'ui' || (proc.role === undefined && exeName === 'antigravity.exe')) {
      uiRootPids.add(proc.pid);
    }
  }

  const hasUiAncestor = (proc: Win32AppProcess): boolean => {
    if (typeof proc.ppid !== 'number' || proc.ppid <= 0) return false;
    const visited = new Set<number>([proc.pid]);
    let cur = proc.ppid;
    while (cur > 0 && !visited.has(cur)) {
      if (uiRootPids.has(cur)) return true;
      visited.add(cur);
      const parent = byPid.get(cur);
      if (!parent || typeof parent.ppid !== 'number' || parent.ppid <= 0) break;
      cur = parent.ppid;
    }
    return false;
  };

  let uiRunning = false;
  let insidersRunning = false;
  const detachedDaemons: WindowsProcessClassification['detachedDaemons'] = [];

  for (const proc of processes) {
    const exeName = windowsExeBasenameLower(proc.exePath, proc.cmdLine);
    if (
      proc.role === 'crashpad' ||
      exeName === 'chrome_crashpad_handler.exe' ||
      exeName === 'chrome_crashpad_handler'
    ) {
      continue;
    }
    if (isInsidersProcess(proc, exeName)) {
      insidersRunning = true;
      continue;
    }
    const matchesStable = stableRoots.some((root) => isPathUnder(proc.exePath, root, 'win32'));
    if (!matchesStable && proc.role === undefined) {
      continue;
    }

    if (proc.role === 'detached_daemon') {
      const kind: WindowsDetachedDaemonKind = exeName.includes('language_server') ? 'language_server' : 'sidecar';
      detachedDaemons.push({
        pid: proc.pid,
        ppid: proc.ppid ?? 0,
        kind,
        exePath: proc.exePath,
        cmdLine: proc.cmdLine,
      });
      continue;
    }

    if (proc.role === 'ui') {
      uiRunning = true;
      continue;
    }

    const isLsExe = exeName.startsWith('language_server');
    const isSidecarCmd =
      proc.cmdLine.includes('sidecar_sdk') && !/--type=(renderer|gpu-process|utility|zygote|broker|ppapi)\b/i.test(proc.cmdLine);
    if (proc.role === undefined && (isLsExe || isSidecarCmd)) {
      const attachedToUi = typeof proc.ppid === 'number' && proc.ppid > 0
        ? hasUiAncestor(proc)
        : uiRootPids.size > 0;
      if (!attachedToUi) {
        detachedDaemons.push({
          pid: proc.pid,
          ppid: proc.ppid ?? 0,
          kind: isLsExe ? 'language_server' : 'sidecar',
          exePath: proc.exePath,
          cmdLine: proc.cmdLine,
        });
        continue;
      }
    }

    uiRunning = true;
  }

  const presentKinds = new Set(detachedDaemons.map((d) => d.kind));
  const detachedDaemonKinds: WindowsDetachedDaemonKind[] = (['language_server', 'sidecar'] as const).filter((k) =>
    presentKinds.has(k),
  );

  return {
    uiRunning,
    insidersRunning,
    detachedDaemons,
    detachedDaemonKinds,
  };
}

/**
 * Gracefully close all processes under `prefix` using progressive staged shutdown:
 * 1. Send WM_CLOSE to visible top-level windows (never force-kills while any visible window remains open).
 * 2. Once no visible windows remain, send WM_CLOSE to hidden/tray top-level windows and wait `graceMs`.
 *    In default mode (`confirmBackgroundExit !== true`), zero `TerminateProcess` calls are ever made;
 *    any remaining headless/tray processes return `{ closed: false, reason: 'background_resident' }`.
 * 3. Only when `confirmBackgroundExit` is explicitly `true` and 0 visible windows are re-confirmed,
 *    terminate remaining headless/background processes under `prefix` (same user SID only).
 */
export async function appGracefulClose(
  prefix: string,
  options?: Win32GracefulCloseOptions,
): Promise<Win32GracefulCloseResult> {
  const closeTimeoutMs = Math.max(200, Math.floor(options?.closeTimeoutMs ?? 8_000));
  const confirmBackgroundExit = options?.confirmBackgroundExit === true;
  const includeDetachedDaemons = confirmBackgroundExit && options?.includeDetachedDaemons === true;
  const args = ['app-graceful-close', '--prefix', prefix, '--timeout-ms', String(closeTimeoutMs)];
  if (confirmBackgroundExit) {
    args.push('--confirm-background-exit');
    if (includeDetachedDaemons) {
      args.push('--include-detached-daemons');
    }
  }
  const graceMs =
    typeof options?.graceMs === 'number' && Number.isFinite(options.graceMs)
      ? Math.max(100, Math.floor(options.graceMs))
      : undefined;
  if (graceMs !== undefined) {
    args.push('--grace-ms', String(graceMs));
  }
  const stageOverheadMs = (confirmBackgroundExit ? 8_000 : 4_000) + (graceMs ?? 0);
  const processTimeoutMs = Math.max(options?.timeoutMs ?? 0, closeTimeoutMs + stageOverheadMs);
  const res = await invokeWin32Helper<{
    ok: true;
    closed?: boolean;
    remainingPids?: unknown;
    reason?: unknown;
  }>(args, {
    ...options,
    timeoutMs: processTimeoutMs,
  });
  const remainingPids = Array.isArray(res.remainingPids)
    ? res.remainingPids.map((pid) => Number(pid)).filter((pid) => Number.isInteger(pid) && pid > 0)
    : [];
  const reason = typeof res.reason === 'string' && res.reason.trim().length > 0
    ? (res.reason.trim() as Win32GracefulCloseReason)
    : undefined;
  return {
    closed: res.closed === true,
    remainingPids,
    ...(reason !== undefined ? { reason } : {}),
  };
}

/**
 * Verify the server identity of a GravityBox Named Pipe (`\\.\pipe\gravitybox-...`) via
 * `CreateFileW(SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION)` + `GetNamedPipeServerProcessId`
 * + `OpenProcessToken` + `EqualSid`.
 */
export async function verifyPipeServer(
  pipeName: string,
  options?: Win32VerifyPipeServerOptions,
): Promise<Win32VerifyPipeServerResult> {
  if (typeof pipeName !== 'string' || !pipeName.trim()) {
    throw new Win32HelperError('INVALID_ARGS', 'pipeName must be a non-empty string');
  }
  const args = ['verify-pipe-server', '--pipe', pipeName];
  if (options?.expectedPid !== undefined) {
    if (!Number.isInteger(options.expectedPid) || options.expectedPid <= 0) {
      throw new Win32HelperError('INVALID_ARGS', `Invalid expectedPid: ${String(options.expectedPid)}`);
    }
    args.push('--expected-pid', String(options.expectedPid));
  }
  if (options?.expectedExe !== undefined) {
    if (typeof options.expectedExe !== 'string' || !options.expectedExe.trim()) {
      throw new Win32HelperError('INVALID_ARGS', 'expectedExe must be a non-empty string');
    }
    args.push('--expected-exe', options.expectedExe);
  }
  const res = await invokeWin32Helper<{
    ok: true;
    verified?: unknown;
    pipeName?: unknown;
    serverPid?: unknown;
    sameUserSid?: unknown;
    exePath?: unknown;
    reason?: unknown;
  }>(args, options);
  const serverPid =
    typeof res.serverPid === 'number' && Number.isInteger(res.serverPid) && res.serverPid > 0
      ? res.serverPid
      : null;
  const reason =
    typeof res.reason === 'string' && res.reason.trim().length > 0
      ? (res.reason.trim() as Win32PipeVerifyReason)
      : null;
  return {
    verified: res.verified === true,
    pipeName: typeof res.pipeName === 'string' ? res.pipeName : pipeName,
    serverPid,
    sameUserSid: res.sameUserSid === true,
    exePath: typeof res.exePath === 'string' ? res.exePath : '',
    reason,
  };
}

/**
 * Verify a Windows file or directory's NTFS owner SID and reparse-point status on a single
 * non-following Win32 handle (`FILE_FLAG_OPEN_REPARSE_POINT`).
 */
export async function checkFileOwner(
  filePath: string,
  options?: Win32HelperOptions,
): Promise<Win32FileOwnerResult> {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Win32HelperError('INVALID_ARGS', 'filePath must be a non-empty string');
  }
  const res = await invokeWin32Helper<{
    ok: true;
    ownedByCurrentUser?: unknown;
    isReparsePoint?: unknown;
    reason?: unknown;
  }>(['check-file-owner', '--path', filePath], options);
  return {
    ownedByCurrentUser: res.ownedByCurrentUser === true,
    isReparsePoint: res.isReparsePoint === true,
    reason: typeof res.reason === 'string' && res.reason.trim().length > 0 ? res.reason.trim() : null,
  };
}

/**
 * Verify ancestors have no reparse points, open a Windows file without following reparse points,
 * verify regular file + current-user NTFS Owner SID + size limit on that exact handle, and read
 * its bounded contents in one single-handle Win32 operation.
 */
export async function readSafeFile(
  filePath: string,
  maxBytes: number,
  options?: Win32HelperOptions,
): Promise<Buffer> {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Win32HelperError('INVALID_ARGS', 'filePath must be a non-empty string');
  }
  const safeMaxBytes = Math.max(1, Math.min(16 * 1024 * 1024, Math.floor(maxBytes)));
  const res = await invokeWin32Helper<{
    ok: true;
    contentBase64?: unknown;
    byteLength?: unknown;
  }>(
    ['read-safe-file', '--path', filePath, '--max-bytes', String(safeMaxBytes)],
    {
      ...options,
      sensitiveOutput: true,
      maxOutputBytes: Math.ceil((safeMaxBytes * 4) / 3) + 65_536,
    },
  );
  if (typeof res.contentBase64 !== 'string') {
    throw new Win32HelperError('HELPER_INVALID_RESPONSE', 'win32-helper read-safe-file missing contentBase64');
  }
  const decoded = Buffer.from(res.contentBase64, 'base64');
  if (decoded.byteLength > safeMaxBytes) {
    throw new Win32HelperError('FILE_TOO_LARGE', `file exceeded ${safeMaxBytes} bytes`);
  }
  return decoded;
}

/**
 * Authenticate a GravityBox Named Pipe (PID + same user SID + integrity level + exe) and perform
 * one NDJSON request/response exchange on that exact verified Win32 handle, preventing TOCTOU
 * token leakage across separate connections.
 */
export async function sendAuthenticatedPipeRequest(
  options: Win32PipeRequestOptions,
): Promise<string> {
  const { pipeName, expectedPid, expectedExe, requestPayload, timeoutMs, helperPath, signal } = options;
  if (typeof pipeName !== 'string' || !pipeName.trim()) {
    throw new Win32HelperError('INVALID_ARGS', 'pipeName must be a non-empty string');
  }
  if (!Number.isInteger(expectedPid) || expectedPid <= 0) {
    throw new Win32HelperError('INVALID_ARGS', `Invalid expectedPid: ${String(expectedPid)}`);
  }
  const ioTimeoutMs = Math.max(500, Math.min(300_000, Math.floor(timeoutMs ?? DEFAULT_HELPER_TIMEOUT_MS)));
  const requestLine = JSON.stringify(requestPayload);
  // R2-P2-02: Outer JSON string escaping of a 4 MB responseLine can expand up to ~8 MiB on stdout;
  // allow headroom on the outer bridge and enforce the exact 4,000,000-byte payload cap after decoding.
  const res = await invokeWin32Helper<{
    ok: true;
    responseLine?: unknown;
  }>(
    ['pipe-request'],
    {
      helperPath,
      signal,
      timeoutMs: ioTimeoutMs + 3_000,
      sensitiveOutput: true,
      maxOutputBytes: 8 * 1024 * 1024 + 4_096,
      stdinJson: {
        pipeName,
        expectedPid,
        ...(expectedExe ? { expectedExe } : {}),
        requestLine,
        timeoutMs: ioTimeoutMs,
      },
    },
  );
  if (typeof res.responseLine !== 'string' || !res.responseLine.trim()) {
    throw new Win32HelperError('PIPE_EMPTY_RESPONSE', 'win32-helper returned empty pipe response');
  }
  if (Buffer.byteLength(res.responseLine, 'utf8') > 4_000_000) {
    throw new Win32HelperError('RESPONSE_TOO_LARGE', 'named pipe response exceeded 4 MB limit');
  }
  return res.responseLine;
}

/**
 * Move files or directories to the Windows Recycle Bin via SHFileOperationW.
 * Paths are passed over stdin JSON.
 */
export async function trashMove(
  paths: string[],
  options?: Win32HelperOptions,
): Promise<{ moved: string[] }> {
  const cleaned = paths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0);
  if (cleaned.length === 0) return { moved: [] };
  const res = await invokeWin32Helper<{ ok: true; moved?: unknown }>(
    ['trash-move'],
    {
      ...options,
      timeoutMs: options?.timeoutMs ?? 15_000,
      stdinJson: { paths: cleaned },
    },
  );
  const moved = Array.isArray(res.moved)
    ? res.moved.filter((item): item is string => typeof item === 'string')
    : [];
  return { moved };
}

/**
 * Read PE version info (`FileVersion`, `ProductVersion`, `ProductName`, `CompanyName`)
 * from a Windows executable or DLL.
 */
export async function peVersion(
  exePath: string,
  options?: Win32HelperOptions,
): Promise<Win32PeVersion> {
  const res = await invokeWin32Helper<{
    ok: true;
    fileVersion?: unknown;
    productVersion?: unknown;
    productName?: unknown;
    companyName?: unknown;
  }>(['pe-version', '--path', exePath], options);
  return {
    fileVersion: typeof res.fileVersion === 'string' ? res.fileVersion : '',
    productVersion: typeof res.productVersion === 'string' ? res.productVersion : '',
    productName: typeof res.productName === 'string' ? res.productName : '',
    companyName: typeof res.companyName === 'string' ? res.companyName : '',
  };
}
