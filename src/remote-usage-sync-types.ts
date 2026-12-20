import type { LiveLanguageServerStatus } from './accounts.js';
import type {
  RemoteRpcClientLike,
  RemoteTrajectorySummary,
} from './upstream/ls-protocol.js';
import type { ThinkingEffortLevel } from './model-identity.js';
import type {
  RemoteAccountConfidence,
  RemoteAccountObservationStore,
  RemoteAccountType,
} from './remote-observation-store.js';

export interface RemoteUsageSyncReceipt {
  source_id: string;
  environment_id: string;
  cursor_offset: number;
  step_offset: number;
  last_modified_sec: number;
  step_count: number;
  committed_at: number;
  incomplete?: boolean;
  /** P1-08: 记录最早一个待回补时间戳（timestamp_seconds <= 0）的 generation_index，供强刷或冷却后回补。 */
  unresolved_ts_offset?: number;
}

export interface RemoteGenerationEvent {
  event_key: string;
  source_id: string;
  source_observed_at?: number;
  generation_index: number;
  account_confidence: RemoteAccountConfidence;
  model: string;
  thinking_effort?: ThinkingEffortLevel;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  cache_write_tokens?: number;
  total_tokens: number;
  timestamp_seconds: number;
  streaming_duration_seconds?: number;
  ttft_seconds?: number;
  turn_index?: number;
  turn_active_seconds?: number;
  turn_tool_calls?: number;
  account_id?: string;
  account_email?: string;
  account_type?: RemoteAccountType;
  environment_kind: 'ssh';
  environment_id: string;
  environment_label: string;
  trajectory_id: string;
  execution?: string;
}

export interface RemoteRpcTargetLike {
  remoteKey: string;
  hostLabel: string;
  environmentId?: string;
  machineId?: string;
  identityVerified?: boolean;
  origin?: string;
  rpcClient: RemoteRpcClientLike;
  email?: string;
  name?: string | null;
  accountType?: RemoteAccountType;
  matchedLocalAccountId?: string | null;
  state?: 'connected' | 'disconnected' | 'auth_expired' | 'unverified';
  lastIdentityVerifiedAt?: number;
  reconnected?: boolean;
  windowCount?: number;
}

export interface RemoteIdentityObservedInfo {
  environmentId: string;
  remoteKey: string;
  live: LiveLanguageServerStatus;
  observedAtMs: number;
  quotaIncluded?: boolean;
}

export interface RemoteUsageSyncLedgerPort {
  receipts(): Promise<Record<string, RemoteUsageSyncReceipt>>;
  save(
    events: RemoteGenerationEvent[],
    options?: {
      billingPrices?: Record<string, unknown>;
      receipts?: RemoteUsageSyncReceipt[];
    }
  ): Promise<unknown>;
}

export interface SyncRemoteSessionUsageOptions {
  target: RemoteRpcTargetLike;
  receipts?: Readonly<Record<string, RemoteUsageSyncReceipt>>;
  observationStore?: RemoteAccountObservationStore;
  resolveMatchedLocalAccountId?: (email: string) => string | null;
  onIdentityObserved?: (info: RemoteIdentityObservedInfo) => void;
  knownParentExecutionIds?: ReadonlySet<string>;
  onParentExecutionIdsObserved?: (executionIds: ReadonlySet<string>) => void;
  orphanParentNotFoundCounts?: Map<string, number>;
  nowMs?: number;
  maxTrajectories?: number;
  concurrency?: number;
  budgetMs?: number;
  identityVerifyCooldownMs?: number;
  includeQuotaInIdentityProbe?: boolean;
  force?: boolean;
  signal?: AbortSignal;
}

export interface SyncRemoteSessionUsageResult {
  ok: boolean;
  environmentId: string;
  hostLabel: string;
  authExpired: boolean;
  abortedByBudget: boolean;
  error?: string;
  trajectoriesTotal: number;
  trajectoriesChanged: number;
  trajectoriesScanned: number;
  trajectoriesFailed: number;
  events: RemoteGenerationEvent[];
  receipts: RemoteUsageSyncReceipt[];
}

export interface RemoteUsageSyncCoordinatorOptions {
  getTargets: () => RemoteRpcTargetLike[];
  ledger?: RemoteUsageSyncLedgerPort;
  observationStore?: RemoteAccountObservationStore;
  stateDir?: string;
  resolveMatchedLocalAccountId?: (email: string) => string | null;
  getBillingPrices?: () => Promise<Record<string, unknown>>;
  maxTrajectoriesPerTarget?: number;
  concurrencyPerTarget?: number;
  budgetMs?: number;
  perTargetBudgetMs?: number;
  targetConcurrency?: number;
  identityVerifyCooldownMs?: number;
  includeQuotaInIdentityProbe?: boolean | (() => boolean);
  onIdentityObserved?: (info: RemoteIdentityObservedInfo) => void;
  onCommitted?: (info: {
    revision: number;
    eventsSaved: number;
    receiptsUpdated: number;
    committedReceipts?: RemoteUsageSyncReceipt[];
  }) => void;
}

export interface RemoteSyncRoundResult {
  ok: boolean;
  revision: number;
  targetCount: number;
  eventsSaved: number;
  receiptsUpdated: number;
  authExpiredTargets: string[];
  abortedByBudget: boolean;
  errors: string[];
}

export interface RemoteForkCutoff {
  forkStepIndex: number;
  forkParentCascadeId: string;
}

export interface SelectedTrajectoryItem {
  summary: RemoteTrajectorySummary;
  trajectoryId: string;
  remoteSourceId: string;
  prevReceipt: RemoteUsageSyncReceipt | undefined;
  lastModifiedSec: number;
  stepCount: number;
}

export interface ScannedTrajectoryBatch {
  sourceId: string;
  isSideQuestion: boolean;
  hasForkCutoff: boolean;
  parentCascadeIds: string[];
  events: RemoteGenerationEvent[];
  receipt: RemoteUsageSyncReceipt;
  isComplete: boolean;
}

export const DEFAULT_MAX_TRAJECTORIES = 20;
export const DEFAULT_CONCURRENCY = 3;
export const DEFAULT_BUDGET_MS = 15_000;
export const DEFAULT_PER_TARGET_BUDGET_MS = 15_000;
export const DEFAULT_TARGET_CONCURRENCY = 2;
export const DEFAULT_IDENTITY_VERIFY_COOLDOWN_MS = 15_000;
export const MIN_VALID_UNIX_SECONDS = 946684800; // 2000-01-01T00:00:00Z
export const MAX_VALID_FORK_STEP_INDEX = 10_000_000;
export const MAX_KNOWN_EXECUTION_IDS_PER_ENV = 10_000;
export const ORPHAN_PARENT_NOT_FOUND_MAX_RETRIES = 3;
export const UNRESOLVED_TS_BACKFILL_COOLDOWN_SEC = 300;
export const MAX_BACKFILL_CLOCK_ENTRIES = 4000;
