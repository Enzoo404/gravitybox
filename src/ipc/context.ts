import type { ApplicationChannel, ApplicationTarget } from '../application-target.js';
import type { GoogleAccountLogin } from '../account-oauth.js';
import type { AccountSwitchService } from '../account-switch.js';
import type { AccountsManager, Account, AccountSummary, LiveLanguageServerStatus, QuotaData } from '../accounts.js';
import type { UsageStatsManager } from '../usage.js';
import type { CacheMaintenance } from '../maintenance.js';
import type { DictionaryStore } from '../dictionary.js';
import type { DictionaryFeedManager } from '../dictionary-feed.js';
import type { Controller, AssistantStatus, RemoteSessionState } from '../controller.js';
import type { RemoteUsageSyncCoordinator } from '../remote-usage-sync.js';
import type { Tasks } from '../tasks.js';
import type {
  EnvironmentRegistry,
  EnvironmentRegistryLocalAccountInput,
  ProjectAccountIpcOptions,
  RemoteQuotaCandidate,
} from '../ipc-projections.js';
import type { buildPricingCatalogPayloadSnapshot } from '../pricing-catalog-runtime.js';
import type { AvailableEnvironmentUsageOption, EnvironmentNode } from '../usage-types.js';
import type { resolveLocale } from '../i18n.js';
import type { ActiveIpcIdentity } from '../background-schedulers.js';

export type IpcReplyFn = (value: unknown, onFlushed?: () => void) => void;
export type WriteCommandOutcome = 'replied' | 'status' | 'unhandled';
export type { ActiveIpcIdentity };

export interface RecommendationPreviewResult {
  currentAccount: Account | null;
  bestCandidate: Account | null;
  shouldSwitch: boolean;
  reason: string;
}

export interface UnifiedEnvironmentSnapshot {
  remoteSessions: Record<string, unknown>[];
  environments: EnvironmentNode[];
  environmentsRevision: number;
  remoteSyncRevision: number;
  focusedEnvironmentId: string;
}

export interface IpcHandlerContext {
  // Core paths & runtime flags
  readonly stateDir: string;
  readonly geminiDir: string;
  readonly homeDir: string;
  readonly appSupportDir: string;
  readonly channel: ApplicationChannel;
  readonly target: ApplicationTarget;
  readonly fixture: { port: number; origin: string } | undefined;
  /** Per-connection abort signal for cancellable concurrent read commands (never attached to serialized writes). */
  readonly signal?: AbortSignal;

  // Core services
  readonly controller: Controller;
  readonly accountsManager: AccountsManager;
  getSwitchService: () => Promise<AccountSwitchService>;
  getAccountLogin: () => Promise<GoogleAccountLogin>;
  readonly usageManager: UsageStatsManager;
  getCacheMaintenance: () => Promise<CacheMaintenance>;
  readonly store: DictionaryStore;
  readonly dictionaryFeed: DictionaryFeedManager;
  readonly tasks: Tasks;
  readonly environmentRegistry: EnvironmentRegistry;
  readonly remoteSyncCoordinator: RemoteUsageSyncCoordinator;

  // Mutable state & metrics accessors
  readonly ipcMetrics: { statusRequests: number; taskPayloadReplies: number };
  getAccountSyncedAt: () => number;
  setCachedLocalAccountSnapshot: (snapshot: EnvironmentRegistryLocalAccountInput | null) => void;
  setCachedLocalUsageSyncedAtSec: (sec: number) => void;

  // Shared helper operations
  resolveInstalledChannels?: () => {
    channels: ApplicationChannel[];
    bothInstalled: boolean;
    effectiveChannel: ApplicationChannel;
  };
  probeLiveCached: (options?: { identityOnly?: boolean }) => Promise<LiveLanguageServerStatus | null>;
  hasLocalOAuthClientConfigured: () => boolean;
  resolveActiveIdentityForIpc: () => Promise<ActiveIpcIdentity>;
  isIdentityActiveAccount: (identity: ActiveIpcIdentity, acc: { id?: string; email?: string } | null | undefined) => boolean;
  projectAccountForIpcNormalized: (
    acc: Account | AccountSummary | null | undefined,
    opts?: ProjectAccountIpcOptions,
  ) => Record<string, unknown> | null;
  toRemoteQuotaCandidates: (sessions: RemoteSessionState[]) => RemoteQuotaCandidate[];
  scheduleExpiredQuotaCorrection: (targetId: string | null, quota: QuotaData | null | undefined, nowMs?: number) => void;
  refreshRemoteSessionsSnapshot: (options?: {
    force?: boolean;
    nonBlocking?: boolean;
    remoteKey?: string;
    environmentId?: string;
    nowMs?: number;
  }) => Promise<RemoteSessionState[]>;
  buildRemoteSessionsPayload: (options?: {
    force?: boolean;
    nonBlocking?: boolean;
    remoteKey?: string;
    environmentId?: string;
    nowMs?: number;
  }) => Promise<Record<string, unknown>[]>;
  buildUnifiedEnvironmentSnapshot: (options?: {
    nowMs?: number;
    remoteSessionsOverride?: RemoteSessionState[];
    availableEnvironments?: AvailableEnvironmentUsageOption[];
  }) => UnifiedEnvironmentSnapshot;
  onStatus: (status: AssistantStatus) => void;
  syncAutoQuotaRefreshTimers: (options?: { initialStartup?: boolean }) => void;
  syncActiveOfficialModelsToUsageManager: () => Promise<void>;
  syncActiveAccountToUsageManager: (forceSync?: boolean) => Promise<void>;
  syncRemoteTargetStateAndMaybeTriggerSync: () => void;
  runBoundedRemoteSyncForDemand: (maxWaitMs?: number, signal?: AbortSignal) => Promise<void>;
  buildPricingCatalogPayload: () => ReturnType<typeof buildPricingCatalogPayloadSnapshot>;
  startQuotaRefreshTask: (taskOptions?: { shouldContinue?: () => boolean }) => string;
  recommendationPreview: (config: unknown, cached: boolean) => Promise<RecommendationPreviewResult | null>;
  saveRuntimePreferences: (patch: { language?: string; translationEnabled?: boolean; hudEnabled?: boolean; persistTranslationPreference?: boolean }) => Promise<void>;
  applyLocalePreference: (requested: string, resolved: ReturnType<typeof resolveLocale>, options?: { persistTranslationPreference?: boolean }) => Promise<unknown>;
  ensureDictionaryReady: () => Promise<void>;
  ensureDictionaryFeedHydrated: () => Promise<void>;
  setExplicitTranslationPreference: (enabled: boolean) => void;
  cancelRunningDeepScan: () => void;
  maybeScheduleAutoPricingSync: (reason: 'startup' | 'timer' | 'enabled' | 'proxy_updated' | 'unpriced', unpricedKeys?: string[]) => void;
  maybeScheduleAutoDictionarySync: (reason: 'startup' | 'timer' | 'enabled' | 'proxy_updated') => void;
  awaitWriteAndCacheChains: () => Promise<void>;
  awaitWriteChain: () => Promise<void>;
  runShutdownCleanup: (options?: { releaseLease?: boolean }) => Promise<void>;
}
