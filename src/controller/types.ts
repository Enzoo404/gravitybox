import type { CDP } from '../cdp.js';
import type { WindowSourceKind } from '../ssh-context.js';
import type { SshRemoteRpcClient, RemoteRpcClientLike } from '../ssh-remote-rpc.js';
import type { QuotaData, QuotaOverview } from '../accounts.js';

export type RemoteQuotaOverview = QuotaOverview | Record<string, unknown> | null;

export const WORLD = 'GRAVITYBOX-hud-v1';
export const LEGACY_WORLD = 'GRAVITYBOX-localization-v1';

export type RemoteSessionConnectionState = 'connected' | 'disconnected' | 'auth_expired' | 'unverified';

export interface RemoteSessionState {
  remoteKey: string;
  environmentId: string;
  machineId?: string;
  identityVerified?: boolean;
  hostLabel: string;
  targetId: string;
  origin: string;
  state: RemoteSessionConnectionState;
  windowCount?: number;
  probing: boolean;
  email: string;
  name: string | null;
  tier: string;
  accountType: 'consumer' | 'enterprise_vertex' | 'unknown';
  matchedLocalAccountId: string | null;
  quota: QuotaData | null;
  quotaOverview: RemoteQuotaOverview;
  observedAt: number | null;
  initialProbeAttempted?: boolean;
  lastIdentityVerifiedAt: number | null;
  needsIdentityVerify?: boolean;
  disconnectedAt: number | null;
  lastError: string;
  lastFocusedAt: number;
}

export interface ConnectedRemoteRpcTarget {
  remoteKey: string;
  hostLabel: string;
  environmentId: string;
  machineId?: string;
  identityVerified?: boolean;
  origin: string;
  rpcClient: RemoteRpcClientLike;
  email: string;
  name: string | null;
  accountType: 'consumer' | 'enterprise_vertex' | 'unknown';
  matchedLocalAccountId: string | null;
  state: RemoteSessionConnectionState;
  windowCount: number;
  lastIdentityVerifiedAt: number;
  reconnected: boolean;
}

export type ConnectionState =
  | 'starting'
  | 'waiting_app'
  | 'debug_port_missing'
  | 'waiting_window'
  | 'connected'
  | 'error'
  | 'stopped';

export type HudState = 'active' | 'idle' | 'disabled';

export type AssistantStatus = {
  schema: 1;
  mode: string;
  connectionState?: ConnectionState;
  hudState?: HudState;
  message: string;
  appVersion?: string;
  windows: number;
  sshWindows?: number;
  sshWindowsCount?: number;
  activeSshHosts?: string[];
  focusedContextKey?: string;
  remoteObservedVersion?: number;
  errors: string[];
  rssMB: number;
  updatedAt: string;
  pid: number;
  hudEnabled?: boolean;
  bundleSha256?: string;
  locale?: string;
  configuredLanguage?: string;
  taskRevision?: number;
};

export type PageSession = {
  cdp: CDP;
  targetId: string;
  contextId?: number;
  navigationGeneration?: number;
  registration?: string;
  updateChain: Promise<void>;
  url: string;
  detaching?: boolean;
  sourceKind?: WindowSourceKind;
  verifiedOrigin?: string;
  remoteKey?: string;
  environmentId?: string;
  machineId?: string;
  hostLabel?: string;
  browserContextId?: string;
  bundleSha256?: string;
  lastFocusedAt?: number;
  rpcClient?: SshRemoteRpcClient;
};

export class StaleExecutionContextError extends Error {
  constructor() {
    super('Execution context invalidated by navigation or context reset');
    this.name = 'StaleExecutionContextError';
  }
}

export type TranslateFn = (key: string, params?: Record<string, string | number | boolean | null | undefined>) => string;
