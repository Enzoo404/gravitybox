import type { CDP } from '../cdp.js';
import type { Endpoint } from '../discovery.js';
import type { WindowSourceKind } from '../ssh-context.js';
import type { SshRemoteRpcClient, RemoteRpcClientLike } from '../ssh-remote-rpc.js';
import type { QuotaData, QuotaOverview } from '../accounts.js';

export type RemoteQuotaOverview = QuotaOverview | Record<string, unknown> | null;

export const WORLD = 'GRAVITYBOX-localization-v1';

export type RemoteSessionConnectionState = 'connected' | 'disconnected' | 'auth_expired' | 'unverified';

export interface RemoteSessionState {
  remoteKey: string;
  environmentId: string;
  machineId?: string;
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

export type LocalizationState =
  | 'active'
  | 'adaptive'
  | 'paused'
  | 'disabled_by_locale'
  | 'native_upstream'
  | 'unsupported'
  | 'legacy_blocked';

export type HudState = 'active' | 'idle' | 'disabled';

export type AssistantStatus = {
  schema: 1;
  mode: string;
  connectionState?: ConnectionState;
  localizationState?: LocalizationState;
  hudState?: HudState;
  upstreamLocale?: string | null;
  message: string;
  appVersion?: string;
  windows: number;
  sshWindows?: number;
  sshWindowsCount?: number;
  activeSshHosts?: string[];
  focusedContextKey?: string;
  remoteObservedVersion?: number;
  dictionaryVersion: string;
  entries: number;
  dictionaryError?: string;
  errors: string[];
  rssMB: number;
  updatedAt: string;
  pid: number;
  translationEnabled?: boolean;
  hudEnabled?: boolean;
  unverifiedVersion?: boolean;
  newStringsCount?: number;
  pendingListPath?: string;
  bundleSha256?: string;
  menuHooked?: boolean;
  dictionaryBaseVersion?: string;
  languageMode?: string;
  locale?: string;
  configuredLanguage?: string;
  bundleCacheHit?: boolean;
  taskRevision?: number;
  bundleReads?: number;
  bundleBytes?: number;
};

export type PageSession = {
  cdp: CDP;
  targetId: string;
  contextId?: number;
  navigationGeneration?: number;
  registration?: string;
  updateChain: Promise<void>;
  url: string;
  languageMode?: string;
  upstreamLocale?: string | null;
  upstreamNativeLocalized?: boolean;
  detaching?: boolean;
  sourceKind?: WindowSourceKind;
  verifiedOrigin?: string;
  remoteKey?: string;
  environmentId?: string;
  machineId?: string;
  hostLabel?: string;
  browserContextId?: string;
  bundleSha256?: string;
  verifiedBundle?: boolean;
  registeredVerifiedBundle?: boolean;
  registeredFullTranslation?: boolean;
  domContractPassed?: boolean;
  bootedConservative?: boolean;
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

export interface IsolatedSessionHost {
  readonly pages: Map<string, PageSession>;
  readonly endpoint: Endpoint | undefined;
  readonly stopped: boolean;
  readonly fixture?: { port: number; origin: string };
  activeAppPath(): string;
  checkPageService(url: string, appPath: string): Promise<boolean>;
  ensureIsolatedContext(session: PageSession, frameId: string): Promise<{ contextId: number; navGeneration: number } | undefined>;
  evaluateInIsolatedWorld(session: PageSession, contextId: number, navGeneration: number, expression: string): Promise<unknown>;
  invokeIsolatedEvaluate(cdp: CDP, expression: string, contextId: number): Promise<unknown>;
  applyDocumentRegistration(session: PageSession): Promise<void>;
  scheduleSync(delayMs?: number): void;
  getActiveSshWindowsSummary(): { count: number; hosts: string[] };
}
