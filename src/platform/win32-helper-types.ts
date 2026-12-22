import type { spawn } from 'node:child_process';

export interface Win32HelperOptions {
  helperPath?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Internal test-only spawn override (non-serializable, never set by production callers). */
  spawnFn?: typeof spawn;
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
  sameUserSid?: boolean;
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
