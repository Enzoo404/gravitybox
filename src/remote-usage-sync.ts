import { cleanHostLabel, sanitizeHostLabel } from './ssh-context.js';
import type { LiveLanguageServerStatus } from './accounts.js';
import {
  isPlannerStepType,
  mapCortexStepTypeToNumeric,
  normalizeTokenInt,
  parseConnectDurationSeconds,
  parseConnectTimestampSeconds,
} from './upstream/connect-codec.js';
import { mapCortexStepStatusToNumeric } from './upstream/cortex-status.js';
import {
  computeTurnTasksFromSteps,
  MODEL_STEP_TYPE,
  type NormalizedTurnStep,
  type TurnGenerationDurationHint,
} from './turn-task.js';
import type {
  RemoteGenMetadataRecord,
  RemoteRpcClientLike,
  RemoteStepRecord,
  RemoteTrajectorySummary,
} from './upstream/ls-protocol.js';
import { extractThinkingEffort, type ThinkingEffortLevel } from './model-identity.js';
import { resolveDatabaseModelFullName } from './usage-types.js';
import {
  RemoteAccountObservationStore,
  areSameKeyEventsCompatible,
  buildRemoteEnvironmentId,
  buildRemoteTrajectorySourceId,
  buildRemoteEventKey,
  isGenericRemoteHostLabel,
  normalizeRemoteAccountType,
  resolveSessionRemoteEnvironmentId,
  type RemoteAccountConfidence,
  type RemoteAccountType,
  type RemoteObservationSegment,
  type RemoteSyncedTrajectoryRecord,
  type RemoteObservationEnvironmentRecord,
  type RemoteAttributionResult,
} from './remote-observation-store.js';

export type {
  RemoteAccountConfidence,
  RemoteAccountType,
  RemoteObservationSegment,
  RemoteSyncedTrajectoryRecord,
  RemoteObservationEnvironmentRecord,
  RemoteAttributionResult,
};
export {
  RemoteAccountObservationStore,
  buildRemoteEnvironmentId,
  resolveSessionRemoteEnvironmentId,
  buildRemoteTrajectorySourceId,
  buildRemoteEventKey,
};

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
  onCommitted?: (info: { revision: number; eventsSaved: number; receiptsUpdated: number }) => void;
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

const DEFAULT_MAX_TRAJECTORIES = 20;
const DEFAULT_CONCURRENCY = 3;
const DEFAULT_BUDGET_MS = 15_000;
const DEFAULT_PER_TARGET_BUDGET_MS = 15_000;
const DEFAULT_TARGET_CONCURRENCY = 2;
const DEFAULT_IDENTITY_VERIFY_COOLDOWN_MS = 15_000;
const MIN_VALID_UNIX_SECONDS = 946684800; // 2000-01-01T00:00:00Z

const normalizeAccountType = normalizeRemoteAccountType;

function normalizeNonNegativeInt(raw: unknown): number {
  const n = typeof raw === 'string' ? Number(raw.trim()) : Number(raw);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

function pickNonEmptyString(...candidates: unknown[]): string {
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed) return trimmed;
    }
  }
  return '';
}

function extractStepTimestampWithKind(step: RemoteStepRecord | undefined): { seconds: number; kind: 'start' | 'end' } | null {
  const meta = step?.metadata;
  if (!meta) return null;
  const startTs =
    parseConnectTimestampSeconds(meta.createdAt) ??
    parseConnectTimestampSeconds(meta.startedAt);
  if (startTs !== null) return { seconds: startTs, kind: 'start' };
  const endTs =
    parseConnectTimestampSeconds(meta.viewableAt) ??
    parseConnectTimestampSeconds(meta.finishedGeneratingAt) ??
    parseConnectTimestampSeconds(meta.completedAt);
  if (endTs !== null) return { seconds: endTs, kind: 'end' };
  return null;
}

function extractStepTimestampSeconds(step: RemoteStepRecord | undefined): number | null {
  return extractStepTimestampWithKind(step)?.seconds ?? null;
}

function resolveEventModelInfo(
  rec: RemoteGenMetadataRecord,
  linkedStep: RemoteStepRecord | undefined,
  summary: RemoteTrajectorySummary,
  siblingModelIds?: ReadonlySet<string>
): { model: string; thinkingEffort?: ThinkingEffortLevel } {
  const candidates = [
    rec.responseModel,
    typeof rec.model === 'string' ? rec.model : undefined,
    typeof rec.usage?.model === 'string' ? rec.usage.model : undefined,
    rec.plannerModel?.modelName,
    linkedStep?.metadata?.generatorModel,
    linkedStep?.metadata?.requestedModel,
    summary.requestedModel,
  ];
  const rawId = pickNonEmptyString(...candidates);
  const rawLabel = pickNonEmptyString(rec.modelDisplayName);
  const modelEnum =
    (typeof rec.model === 'number' && rec.model > 0 ? rec.model : undefined) ??
    (typeof rec.usage?.model === 'number' && rec.usage.model > 0 ? rec.usage.model : undefined);

  let thinkingEffort = extractThinkingEffort(rawId || undefined, rawLabel || undefined);
  if (!thinkingEffort) {
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim()) {
        thinkingEffort = extractThinkingEffort(candidate.trim(), rawLabel || undefined);
        if (thinkingEffort) break;
      }
    }
  }

  const model = resolveDatabaseModelFullName(rawId || undefined, rawLabel || undefined, modelEnum, {
    canonicalUnknown: true,
    ...(siblingModelIds && siblingModelIds.size > 0 ? { siblingModelIds } : {}),
  });
  return { model, thinkingEffort };
}

function normalizeRemoteDurationSeconds(raw: unknown): number | undefined {
  const sec = parseConnectDurationSeconds(raw);
  if (sec === null || !Number.isFinite(sec) || sec <= 0 || sec > 86400) return undefined;
  return sec;
}

function resolveLinkedStep(
  rec: RemoteGenMetadataRecord,
  stepsByIdx: Map<number, RemoteStepRecord>,
  stepsByExecId: Map<string, RemoteStepRecord>
): RemoteStepRecord | undefined {
  if (Array.isArray(rec.stepIndices) && rec.stepIndices.length > 0) {
    let fallback: RemoteStepRecord | undefined;
    for (const idx of rec.stepIndices) {
      const candidate = stepsByIdx.get(idx);
      if (!candidate) continue;
      if (isPlannerStepType(candidate.type) && extractStepTimestampSeconds(candidate) !== null) {
        return candidate;
      }
      if (!fallback) fallback = candidate;
    }
    if (fallback) return fallback;
  }
  if (typeof rec.executionId === 'string' && rec.executionId.trim()) {
    return stepsByExecId.get(rec.executionId.trim());
  }
  return undefined;
}

function isAuthExpiredResult(res: { ok: boolean; reason?: string; authExpired?: boolean }): boolean {
  return !res.ok && (res.authExpired === true || res.reason === 'auth_expired');
}

const MAX_VALID_FORK_STEP_INDEX = 10_000_000;
const MAX_KNOWN_EXECUTION_IDS_PER_ENV = 10_000;

interface RemoteForkCutoff {
  forkStepIndex: number;
  forkParentCascadeId: string;
}

function parseValidForkStepIndex(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 && value < MAX_VALID_FORK_STEP_INDEX
      ? value
      : undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^[0-9]+$/.test(trimmed)) return undefined;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed >= 0 && parsed < MAX_VALID_FORK_STEP_INDEX
      ? parsed
      : undefined;
  }
  return undefined;
}

function isSideQuestionTrajectory(summary: RemoteTrajectorySummary): boolean {
  const raw = summary.trajectoryType;
  if (raw === undefined || raw === null) return false;
  if (raw === 22) return true;
  const text = String(raw).trim();
  return text === '22' || text.toUpperCase().includes('SIDE_QUESTION');
}

function buildSelfIdSet(summary: RemoteTrajectorySummary): Set<string> {
  const ids = new Set<string>();
  const cid = typeof summary.cascadeId === 'string' ? summary.cascadeId.trim().toLowerCase() : '';
  if (cid) ids.add(cid);
  const tid = typeof summary.trajectoryId === 'string' ? summary.trajectoryId.trim().toLowerCase() : '';
  if (tid) ids.add(tid);
  return ids;
}

function resolveRemoteForkCutoff(summary: RemoteTrajectorySummary): RemoteForkCutoff | undefined {
  const selfIds = buildSelfIdSet(summary);
  let best: RemoteForkCutoff | undefined;

  const consider = (stepIdxRaw: unknown, parentIdRaw: unknown): void => {
    const stepIdx = parseValidForkStepIndex(stepIdxRaw);
    const parentId = typeof parentIdRaw === 'string' ? parentIdRaw.trim() : '';
    if (stepIdx === undefined || !parentId || selfIds.has(parentId.toLowerCase())) return;
    if (!best || stepIdx > best.forkStepIndex) {
      best = { forkStepIndex: stepIdx, forkParentCascadeId: parentId };
    }
  };

  if (Array.isArray(summary.parentReferences)) {
    for (const ref of summary.parentReferences) {
      if (!ref || typeof ref !== 'object') continue;
      const parentId = pickNonEmptyString(ref.parentCascadeId, ref.parentTrajectoryId);
      consider(ref.forkStepIndex, parentId);
    }
  }

  const directParentId = pickNonEmptyString(
    summary.forkParentCascadeId,
    summary.parentConversationId,
    summary.rootConversationId
  );
  consider(summary.forkStepIndex, directParentId);

  return best;
}

function resolveSideQuestionParentCascadeIds(
  summary: RemoteTrajectorySummary,
  cascadeIdByTrajectoryId: ReadonlyMap<string, string>
): string[] {
  const selfIds = buildSelfIdSet(summary);
  const out: string[] = [];
  const seen = new Set<string>();

  const addCandidate = (rawId: unknown): void => {
    if (typeof rawId !== 'string') return;
    const trimmed = rawId.trim();
    if (!trimmed || selfIds.has(trimmed.toLowerCase())) return;
    const mappedCascadeId = cascadeIdByTrajectoryId.get(trimmed.toLowerCase()) ?? trimmed;
    const key = mappedCascadeId.toLowerCase();
    if (selfIds.has(key) || seen.has(key)) return;
    seen.add(key);
    out.push(mappedCascadeId);
  };

  addCandidate(summary.forkParentCascadeId);
  addCandidate(summary.parentConversationId);
  addCandidate(summary.rootConversationId);
  if (Array.isArray(summary.parentReferences)) {
    for (const ref of summary.parentReferences) {
      if (!ref || typeof ref !== 'object') continue;
      addCandidate(ref.parentCascadeId);
      addCandidate(ref.parentTrajectoryId);
    }
  }
  return out;
}

function extractGenRecordTimestampSeconds(rec: RemoteGenMetadataRecord): number | null {
  return (
    parseConnectTimestampSeconds(rec.createdAt) ??
    parseConnectTimestampSeconds(rec.chatStartMetadata?.createdAt) ??
    parseConnectTimestampSeconds(rec.chatStartMetadata?.startTime) ??
    parseConnectTimestampSeconds(rec.chatStartMetadata?.startedAt) ??
    parseConnectTimestampSeconds(rec.chatStartMetadata?.timestamp) ??
    null
  );
}

function hasInlineGenModelInfo(rec: RemoteGenMetadataRecord): boolean {
  if (
    pickNonEmptyString(
      rec.responseModel,
      typeof rec.model === 'string' ? rec.model : undefined,
      typeof rec.usage?.model === 'string' ? rec.usage.model : undefined,
      rec.plannerModel?.modelName,
      rec.modelDisplayName
    )
  ) {
    return true;
  }
  return (
    (typeof rec.model === 'number' && rec.model > 0) ||
    (typeof rec.usage?.model === 'number' && rec.usage.model > 0)
  );
}

function hasPositiveUsageTokens(rec: RemoteGenMetadataRecord): boolean {
  if (!rec.usage) return false;
  const inputTokens = normalizeTokenInt(rec.usage.inputTokens ?? rec.usage.rawInputTokens);
  const outputTokens = normalizeTokenInt(rec.usage.outputTokens);
  const cachedTokens = normalizeTokenInt(rec.usage.cacheReadTokens ?? rec.usage.cachedReadTokens);
  const cacheWriteTokens = normalizeTokenInt(
    rec.usage.cacheCreationInputTokens ?? rec.usage.cacheWriteTokens
  );
  const totalTokens = inputTokens + cachedTokens + cacheWriteTokens + outputTokens;
  return Number.isSafeInteger(totalTokens) && totalTokens > 0;
}

function isGenerationBeforeOrAtForkCutoff(
  rec: RemoteGenMetadataRecord,
  forkStepIndex: number
): boolean {
  return (
    Array.isArray(rec.stepIndices) &&
    rec.stepIndices.length > 0 &&
    rec.stepIndices.every(stepIdx => Number.isSafeInteger(stepIdx) && stepIdx <= forkStepIndex)
  );
}

const ORPHAN_PARENT_NOT_FOUND_MAX_RETRIES = 3;

function isPermanentParentNotFoundResult(res: {
  ok: boolean;
  reason?: string;
  status?: number;
  error?: string;
  authExpired?: boolean;
}): boolean {
  if (res.ok || res.authExpired || res.reason === 'auth_expired' || res.reason === 'timeout') {
    return false;
  }
  if (res.status === 404) return true;
  const text = `${res.reason ?? ''} ${res.error ?? ''}`;
  return /\bnot[_\s-]?found\b|\b404\b|does not exist|no such (?:cascade|trajectory)/i.test(text);
}

const UNRESOLVED_TS_BACKFILL_COOLDOWN_SEC = 300;
const MAX_BACKFILL_CLOCK_ENTRIES = 4000;
// R3-P1-06: Track per-trajectory last backfill attempt independently from `receipt.committed_at`
// so continuously active trajectories do not reset the 300s backfill cooldown on every incremental sync.
const lastUnresolvedBackfillAttemptSecBySource = new Map<string, number>();

function resolveUnresolvedBackfillAnchorSec(
  clockKey: string,
  prevReceipt: RemoteUsageSyncReceipt | undefined,
  nowSec: number
): number {
  const recorded = lastUnresolvedBackfillAttemptSecBySource.get(clockKey);
  if (recorded !== undefined && recorded <= nowSec) {
    return recorded;
  }
  return prevReceipt?.committed_at ?? 0;
}

function recordUnresolvedBackfillAttempt(clockKey: string, nowSec: number): void {
  if (lastUnresolvedBackfillAttemptSecBySource.has(clockKey)) {
    lastUnresolvedBackfillAttemptSecBySource.delete(clockKey);
  }
  lastUnresolvedBackfillAttemptSecBySource.set(clockKey, nowSec);
  if (lastUnresolvedBackfillAttemptSecBySource.size > MAX_BACKFILL_CLOCK_ENTRIES) {
    const oldest = lastUnresolvedBackfillAttemptSecBySource.keys().next().value;
    if (oldest !== undefined) lastUnresolvedBackfillAttemptSecBySource.delete(oldest);
  }
}

function shouldSyncTrajectory(
  prevReceipt: RemoteUsageSyncReceipt | undefined,
  lastModifiedSec: number,
  stepCount: number,
  force: boolean,
  nowSec = Math.floor(Date.now() / 1000),
  backfillClockKey?: string
): boolean {
  if (force || !prevReceipt || prevReceipt.incomplete === true) return true;
  if (lastModifiedSec > 0 && lastModifiedSec > prevReceipt.last_modified_sec) return true;
  if (lastModifiedSec > 0 && prevReceipt.last_modified_sec === 0) return true;
  if (stepCount !== prevReceipt.step_count) return true;
  if (
    typeof prevReceipt.unresolved_ts_offset === 'number' &&
    prevReceipt.unresolved_ts_offset >= 0
  ) {
    const anchorSec = backfillClockKey
      ? resolveUnresolvedBackfillAnchorSec(backfillClockKey, prevReceipt, nowSec)
      : (prevReceipt.committed_at ?? 0);
    if (nowSec - anchorSec >= UNRESOLVED_TS_BACKFILL_COOLDOWN_SEC) {
      return true;
    }
  }
  return false;
}

/**
 * 对单个已连接的 SSH 远端页面会话执行纯同源 CDP RPC 增量用量采集（不依赖外部 ssh 二进制）。
 */
export async function syncRemoteSessionUsage(
  options: SyncRemoteSessionUsageOptions
): Promise<SyncRemoteSessionUsageResult> {
  const { target, receipts = {}, observationStore } = options;
  const hostLabel = cleanHostLabel(target.hostLabel) || 'ssh-host';
  const environmentId = target.environmentId || buildRemoteEnvironmentId(hostLabel);
  const nowMs = options.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const maxTrajectories = Math.max(1, Math.min(100, Math.floor(options.maxTrajectories ?? DEFAULT_MAX_TRAJECTORIES)));
  const concurrency = Math.max(1, Math.min(8, Math.floor(options.concurrency ?? DEFAULT_CONCURRENCY)));
  const budgetMs = Math.max(50, Math.floor(options.budgetMs ?? DEFAULT_BUDGET_MS));
  const identityCooldownMs = Math.max(0, options.identityVerifyCooldownMs ?? DEFAULT_IDENTITY_VERIFY_COOLDOWN_MS);
  const force = options.force === true;
  const deadlineAt = Date.now() + budgetMs;

  const emptyFailure = (authExpired: boolean, abortedByBudget: boolean, error?: string): SyncRemoteSessionUsageResult => ({
    ok: false,
    environmentId,
    hostLabel,
    authExpired,
    abortedByBudget,
    ...(error ? { error } : {}),
    trajectoriesTotal: 0,
    trajectoriesChanged: 0,
    trajectoriesScanned: 0,
    trajectoriesFailed: 0,
    events: [],
    receipts: [],
  });

  if (options.signal?.aborted) {
    return emptyFailure(false, true, 'aborted');
  }
  if (target.state === 'auth_expired' && !force) {
    return emptyFailure(true, false, 'auth_expired');
  }

  const raceWithRemainingBudget = async <T>(work: Promise<T>): Promise<{ timedOut: true } | { timedOut: false; value: T }> => {
    if (options.signal?.aborted) return { timedOut: true };
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) return { timedOut: true };
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        work.then(value => ({ timedOut: false as const, value })),
        new Promise<{ timedOut: true }>(resolve => {
          timer = setTimeout(() => resolve({ timedOut: true }), remainingMs);
          if (options.signal) {
            onAbort = () => resolve({ timedOut: true });
            if (options.signal.aborted) {
              resolve({ timedOut: true });
            } else {
              options.signal.addEventListener('abort', onAbort, { once: true });
            }
          }
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (options.signal && onAbort) {
        options.signal.removeEventListener('abort', onAbort);
      }
    }
  };

  let effectiveEmail = typeof target.email === 'string' ? target.email.trim() : '';
  let effectiveAccountType = normalizeAccountType(target.accountType);
  let effectiveLocalAccountId = target.matchedLocalAccountId ?? null;

  const hasTimedIdentity = typeof target.lastIdentityVerifiedAt === 'number';
  const identityCooldownElapsed = hasTimedIdentity && (nowMs - target.lastIdentityVerifiedAt!) >= identityCooldownMs;
  const shouldVerifyIdentity =
    Boolean(target.reconnected) ||
    identityCooldownElapsed ||
    (!effectiveEmail && Boolean(observationStore));

  const remainingBudgetMs = (): number => Math.max(0, deadlineAt - Date.now());

  if (shouldVerifyIdentity && typeof target.rpcClient.probeUserAndQuota === 'function') {
    const includeQuota = options.includeQuotaInIdentityProbe !== false;
    const budgetMs = remainingBudgetMs();
    if (budgetMs <= 0 || options.signal?.aborted) {
      return emptyFailure(false, true, 'aborted_by_budget');
    }
    const probeCall = target.rpcClient.probeUserAndQuota({ includeQuota, budgetMs });
    const probeRaced = await raceWithRemainingBudget(probeCall);
    if (probeRaced.timedOut) {
      return emptyFailure(false, true, 'aborted_by_budget');
    }
    const probeRes = probeRaced.value;
    if (isAuthExpiredResult(probeRes)) {
      return emptyFailure(true, false, 'auth_expired');
    }
    if (probeRes.ok) {
      effectiveEmail = probeRes.data.email.trim();
      effectiveAccountType = normalizeAccountType(probeRes.data.accountType);
      if (effectiveEmail && options.resolveMatchedLocalAccountId) {
        effectiveLocalAccountId = options.resolveMatchedLocalAccountId(effectiveEmail);
      }
      options.onIdentityObserved?.({
        environmentId,
        remoteKey: target.remoteKey,
        live: probeRes.data,
        observedAtMs: nowMs,
        quotaIncluded: includeQuota,
      });
    }
  } else if (effectiveEmail && !effectiveLocalAccountId && options.resolveMatchedLocalAccountId) {
    effectiveLocalAccountId = options.resolveMatchedLocalAccountId(effectiveEmail);
  }

  const trajBudgetMs = remainingBudgetMs();
  if (trajBudgetMs <= 0 || options.signal?.aborted) {
    return emptyFailure(false, true, 'aborted_by_budget');
  }
  const trajRaced = await raceWithRemainingBudget(target.rpcClient.getAllCascadeTrajectories({ budgetMs: trajBudgetMs }));
  if (trajRaced.timedOut) {
    return emptyFailure(false, true, 'aborted_by_budget');
  }
  const trajectoriesRes = trajRaced.value;
  if (!trajectoriesRes.ok) {
    return emptyFailure(
      isAuthExpiredResult(trajectoriesRes),
      false,
      trajectoriesRes.reason || trajectoriesRes.error || 'rpc_error'
    );
  }

  if (observationStore && (effectiveEmail || effectiveLocalAccountId)) {
    observationStore.recordObservation({
      environmentId,
      hostLabel,
      email: effectiveEmail || undefined,
      matchedLocalAccountId: effectiveLocalAccountId,
      accountType: effectiveAccountType,
      observedAtSec: nowSec,
    });
  }

  const summaries = Array.isArray(trajectoriesRes.data) ? trajectoriesRes.data : [];
  const summarySiblingModelIds = new Set<string>();
  const cascadeIdByTrajectoryId = new Map<string, string>();
  const summaryByCascadeIdLower = new Map<string, RemoteTrajectorySummary>();
  for (const summary of summaries) {
    if (typeof summary.requestedModel === 'string' && summary.requestedModel.trim()) {
      summarySiblingModelIds.add(summary.requestedModel.trim());
    }
    const cid = typeof summary.cascadeId === 'string' ? summary.cascadeId.trim() : '';
    if (cid) {
      const cidLower = cid.toLowerCase();
      cascadeIdByTrajectoryId.set(cidLower, cid);
      summaryByCascadeIdLower.set(cidLower, summary);
      const tid = typeof summary.trajectoryId === 'string' ? summary.trajectoryId.trim() : '';
      if (tid) {
        cascadeIdByTrajectoryId.set(tid.toLowerCase(), cid);
      }
    }
  }

  const changed = summaries
    .map(summary => {
      const trajectoryId = typeof summary.trajectoryId === 'string' ? summary.trajectoryId.trim() : '';
      const trajectoryAnchor = trajectoryId || `${environmentId}:${summary.cascadeId}`;
      const remoteSourceId = buildRemoteTrajectorySourceId(trajectoryAnchor);
      // P0-02: Scope sync cursor per (environmentId, sourceId); only fall back to legacy unscoped receipt
      // when its recorded environment_id explicitly matches this environment (or is absent/local).
      const envScopedReceipt = receipts[`${environmentId}::${remoteSourceId}`];
      const legacyReceipt = receipts[remoteSourceId];
      const prevReceipt =
        envScopedReceipt ??
        (legacyReceipt && (!legacyReceipt.environment_id || legacyReceipt.environment_id === environmentId)
          ? legacyReceipt
          : undefined);
      const lastModifiedSec = parseConnectTimestampSeconds(summary.lastModifiedTime) ?? 0;
      const stepCount = normalizeNonNegativeInt(summary.stepCount);
      return { summary, trajectoryId, remoteSourceId, prevReceipt, lastModifiedSec, stepCount };
    })
    .filter(item =>
      shouldSyncTrajectory(
        item.prevReceipt,
        item.lastModifiedSec,
        item.stepCount,
        force,
        nowSec,
        `${environmentId}::${item.remoteSourceId}`
      )
    );

  changed.sort(
    (a, b) =>
      b.lastModifiedSec - a.lastModifiedSec ||
      b.stepCount - a.stepCount ||
      a.summary.cascadeId.localeCompare(b.summary.cascadeId)
  );

  const selected = changed.slice(0, maxTrajectories);
  if (selected.length === 0) {
    return {
      ok: true,
      environmentId,
      hostLabel,
      authExpired: false,
      abortedByBudget: false,
      trajectoriesTotal: summaries.length,
      trajectoriesChanged: changed.length,
      trajectoriesScanned: 0,
      trajectoriesFailed: 0,
      events: [],
      receipts: [],
    };
  }

  const nextReceipts: RemoteUsageSyncReceipt[] = [];
  const envNonSideQuestionExecIds = new Set<string>(options.knownParentExecutionIds ?? []);
  const newlyObservedNonSideQuestionExecIds = new Set<string>();
  const parentExecIdsByCascadeId = new Map<string, Set<string>>();
  const scannedFullFromZeroCascadeIds = new Set<string>();
  const permanentlyMissingParentCascadeIds = new Set<string>();
  const scannedBatches: Array<{
    sourceId: string;
    isSideQuestion: boolean;
    hasForkCutoff: boolean;
    parentCascadeIds: string[];
    events: RemoteGenerationEvent[];
    receipt: RemoteUsageSyncReceipt;
    isComplete: boolean;
  }> = [];

  const recordCascadeExecutionIds = (
    cascadeIdLower: string,
    records: readonly RemoteGenMetadataRecord[],
    isNonSideQuestion: boolean
  ): void => {
    let bucket = parentExecIdsByCascadeId.get(cascadeIdLower);
    for (const rec of records) {
      const execId = typeof rec.executionId === 'string' ? rec.executionId.trim() : '';
      if (!execId) continue;
      if (!bucket) {
        bucket = new Set<string>();
        parentExecIdsByCascadeId.set(cascadeIdLower, bucket);
      }
      bucket.add(execId);
      if (isNonSideQuestion) {
        envNonSideQuestionExecIds.add(execId);
        newlyObservedNonSideQuestionExecIds.add(execId);
      }
    }
  };

  let trajectoriesScanned = 0;
  let trajectoriesFailed = 0;
  let authExpired = false;
  let abortedByBudget = false;
  let firstError: string | undefined;
  let finalized = false;

  let cursor = 0;
  const maxValidTs = Math.floor(nowMs / 1000) + 86400;

  const processOne = async (item: (typeof selected)[number]): Promise<void> => {
    const { summary, trajectoryId, remoteSourceId, prevReceipt, lastModifiedSec, stepCount } = item;
    const prevCursor = prevReceipt?.cursor_offset ?? 0;
    const prevStepOffset = prevReceipt?.step_offset ?? 0;
    const prevUnresolvedTsOffset =
      typeof prevReceipt?.unresolved_ts_offset === 'number' &&
      Number.isSafeInteger(prevReceipt.unresolved_ts_offset) &&
      prevReceipt.unresolved_ts_offset >= 0
        ? prevReceipt.unresolved_ts_offset
        : undefined;
    const backfillClockKey = `${environmentId}::${remoteSourceId}`;
    if (prevUnresolvedTsOffset !== undefined && !lastUnresolvedBackfillAttemptSecBySource.has(backfillClockKey)) {
      recordUnresolvedBackfillAttempt(backfillClockKey, prevReceipt?.committed_at ?? nowSec);
    }
    const lastBackfillAnchorSec = resolveUnresolvedBackfillAnchorSec(backfillClockKey, prevReceipt, nowSec);
    const trajectoryShortened = Boolean(prevReceipt && stepCount < prevReceipt.step_count);
    const hasPendingTailPagination = Boolean(prevReceipt?.incomplete === true && prevCursor > 0);
    const shouldBackfillUnresolved =
      !hasPendingTailPagination &&
      prevUnresolvedTsOffset !== undefined &&
      (force || nowSec - lastBackfillAnchorSec >= UNRESOLVED_TS_BACKFILL_COOLDOWN_SEC);
    // R2-P1-04: Prioritize advancing main cursor_offset while tail pagination is incomplete so a
    // permanently timestamp-less older record can never starve subsequent pages. Once caught up,
    // perform bounded backfill from prevUnresolvedTsOffset (or 0 on force).
    let genFetchOffset = trajectoryShortened
      ? 0
      : hasPendingTailPagination
        ? prevCursor
        : shouldBackfillUnresolved
          ? Math.min(prevUnresolvedTsOffset!, Math.max(0, prevCursor - 1))
          : force
            ? 0
            : Math.max(0, prevCursor - 1);
    const isBoundedHistoricalBackfill = Boolean(
      !trajectoryShortened &&
      !hasPendingTailPagination &&
      prevCursor > 0 &&
      genFetchOffset < prevCursor - 1 &&
      (shouldBackfillUnresolved || force)
    );
    let rescannedFromZero = trajectoryShortened || genFetchOffset === 0;
    const sideQuestion = isSideQuestionTrajectory(summary);
    const forkCutoff = resolveRemoteForkCutoff(summary);
    const parentCascadeIds = sideQuestion
      ? resolveSideQuestionParentCascadeIds(summary, cascadeIdByTrajectoryId)
      : [];
    const cascadeIdLower = summary.cascadeId.trim().toLowerCase();

    const genBudgetMs = remainingBudgetMs();
    if (genBudgetMs <= 0 || options.signal?.aborted) {
      abortedByBudget = true;
      return;
    }
    let genRes = await target.rpcClient.getGeneratorMetadata(summary.cascadeId, genFetchOffset, { budgetMs: genBudgetMs });
    if (finalized || abortedByBudget || options.signal?.aborted) return;
    if (!genRes.ok) {
      if (isAuthExpiredResult(genRes)) {
        authExpired = true;
        firstError = firstError ?? 'auth_expired';
      } else {
        trajectoriesFailed++;
        firstError = firstError ?? genRes.reason;
      }
      return;
    }

    let genRecords = Array.isArray(genRes.data) ? genRes.data : [];
    let genComplete = genRes.complete !== false;
    let hitDuplicatePage = genRes.partialReason === 'duplicate_page';
    // P1-16 + R-06: When the remote language_server ignores generatorMetadataOffset or hits an EOF duplicate page
    // while resuming from genFetchOffset > 0, accepting records at offset + i would mint fresh event_keys and
    // double-count usage. Instead, trigger a single offset=0 rescan so existing genIdx keys stay idempotent while
    // still capturing any newly appended tail records without silent loss.
    if (hitDuplicatePage && genFetchOffset > 0) {
      const retryBudgetMs = remainingBudgetMs();
      if (retryBudgetMs <= 0 || options.signal?.aborted) {
        abortedByBudget = true;
        return;
      }
      genFetchOffset = 0;
      rescannedFromZero = true;
      genRes = await target.rpcClient.getGeneratorMetadata(summary.cascadeId, 0, { budgetMs: retryBudgetMs });
      if (finalized || abortedByBudget || options.signal?.aborted) return;
      if (!genRes.ok) {
        if (isAuthExpiredResult(genRes)) {
          authExpired = true;
          firstError = firstError ?? 'auth_expired';
        } else {
          trajectoriesFailed++;
          firstError = firstError ?? genRes.reason;
        }
        return;
      }
      genRecords = Array.isArray(genRes.data) ? genRes.data : [];
      genComplete = genRes.complete !== false;
      hitDuplicatePage = genRes.partialReason === 'duplicate_page';
    }
    if (
      genFetchOffset > 0 &&
      prevReceipt &&
      genComplete &&
      !genRes.authExpired &&
      genRecords.length === 0 &&
      (stepCount < prevReceipt.step_count || lastModifiedSec > prevReceipt.last_modified_sec)
    ) {
      const retryBudgetMs = remainingBudgetMs();
      if (retryBudgetMs <= 0 || options.signal?.aborted) {
        abortedByBudget = true;
        return;
      }
      genFetchOffset = 0;
      rescannedFromZero = true;
      genRes = await target.rpcClient.getGeneratorMetadata(summary.cascadeId, 0, { budgetMs: retryBudgetMs });
      if (finalized || abortedByBudget || options.signal?.aborted) return;
      if (!genRes.ok) {
        if (isAuthExpiredResult(genRes)) {
          authExpired = true;
          firstError = firstError ?? 'auth_expired';
        } else {
          trajectoriesFailed++;
          firstError = firstError ?? genRes.reason;
        }
        return;
      }
      genRecords = Array.isArray(genRes.data) ? genRes.data : [];
      genComplete = genRes.complete !== false;
      hitDuplicatePage = genRes.partialReason === 'duplicate_page';
    }
    if (genRes.authExpired) {
      authExpired = true;
      firstError = firstError ?? 'auth_expired';
    }
    recordCascadeExecutionIds(cascadeIdLower, genRecords, !sideQuestion);
    if (genFetchOffset === 0 && genComplete && !genRes.authExpired && cascadeIdLower) {
      scannedFullFromZeroCascadeIds.add(cascadeIdLower);
    }

    const excludedByForkCutoff = new Set<number>();
    if (forkCutoff) {
      for (let i = 0; i < genRecords.length; i++) {
        const rec = genRecords[i]!;
        if (isGenerationBeforeOrAtForkCutoff(rec, forkCutoff.forkStepIndex)) {
          excludedByForkCutoff.add(i);
        }
      }
    }

    let steps: RemoteStepRecord[] = [];
    let minReferencedStepIdx: number | undefined;
    let needsStepsForMetadata = false;
    for (let i = 0; i < genRecords.length; i++) {
      if (excludedByForkCutoff.has(i)) continue;
      const rec = genRecords[i]!;
      if (!hasPositiveUsageTokens(rec)) continue;
      const inlineTs = extractGenRecordTimestampSeconds(rec);
      const hasValidInlineTs =
        inlineTs !== null &&
        Number.isFinite(inlineTs) &&
        Math.floor(inlineTs) >= MIN_VALID_UNIX_SECONDS &&
        Math.floor(inlineTs) <= maxValidTs;
      const hasInlineModel = hasInlineGenModelInfo(rec);
      if (!hasValidInlineTs || !hasInlineModel) {
        needsStepsForMetadata = true;
      }
      if (!Array.isArray(rec.stepIndices)) continue;
      for (const sIdx of rec.stepIndices) {
        if (Number.isSafeInteger(sIdx) && sIdx >= 0) {
          minReferencedStepIdx = minReferencedStepIdx === undefined ? sIdx : Math.min(minReferencedStepIdx, sIdx);
        }
      }
    }

    const stepFetchOffset = rescannedFromZero
      ? 0
      : minReferencedStepIdx !== undefined && minReferencedStepIdx < prevStepOffset
        ? Math.max(0, minReferencedStepIdx)
        : Math.max(0, prevStepOffset - 1);

    let stepsComplete = true;
    let stepsDegradedByBudget = false;
    let stepsHitDuplicatePage = false;
    if (needsStepsForMetadata) {
      if (authExpired || finalized || options.signal?.aborted) {
        return;
      }
      if (abortedByBudget || Date.now() >= deadlineAt) {
        abortedByBudget = true;
        stepsComplete = false;
        stepsDegradedByBudget = true;
        firstError = firstError ?? 'aborted_by_budget';
      } else {
        const stepsBudgetMs = remainingBudgetMs();
        const stepsRes = await target.rpcClient.getTrajectorySteps(summary.cascadeId, stepFetchOffset, undefined, { budgetMs: stepsBudgetMs });
        if (finalized || options.signal?.aborted) return;
        if (!stepsRes.ok) {
          if (isAuthExpiredResult(stepsRes)) {
            authExpired = true;
            firstError = firstError ?? 'auth_expired';
            return;
          }
          // 步骤拉取超时或瞬时失败时降级保留已拉回的 genRecords，
          // 交由下方 unresolved_ts_offset + incomplete 机制在后续轮次自动回补精确时间戳。
          stepsComplete = false;
          firstError = firstError ?? stepsRes.reason ?? 'rpc_error';
        } else {
          if (stepsRes.authExpired) {
            authExpired = true;
            firstError = firstError ?? 'auth_expired';
          }
          if (stepsRes.complete === false) {
            if (stepsRes.partialReason === 'duplicate_page') {
              stepsHitDuplicatePage = true;
            } else {
              stepsComplete = false;
            }
          }
          steps = Array.isArray(stepsRes.data) ? stepsRes.data : [];
        }
      }
    }

    const stepsByIdx = new Map<number, RemoteStepRecord>();
    const stepsByExecId = new Map<string, RemoteStepRecord>();
    let maxFetchedStepOffset = stepFetchOffset;
    for (const step of steps) {
      if (Number.isSafeInteger(step.idx) && step.idx >= 0) {
        stepsByIdx.set(step.idx, step);
        if (step.idx + 1 > maxFetchedStepOffset) maxFetchedStepOffset = step.idx + 1;
      }
      const execId = typeof step.metadata?.executionId === 'string' ? step.metadata.executionId.trim() : '';
      if (execId) {
        const existing = stepsByExecId.get(execId);
        if (!existing || (!isPlannerStepType(existing.type) && isPlannerStepType(step.type))) {
          stepsByExecId.set(execId, step);
        }
      }
    }

    const siblingModelIds = new Set<string>(summarySiblingModelIds);
    for (const rec of genRecords) {
      for (const candidate of [
        rec.responseModel,
        typeof rec.model === 'string' ? rec.model : undefined,
        typeof rec.usage?.model === 'string' ? rec.usage.model : undefined,
        rec.plannerModel?.modelName,
      ]) {
        if (typeof candidate === 'string' && candidate.trim()) siblingModelIds.add(candidate.trim());
      }
    }
    for (const step of steps) {
      for (const candidate of [step.metadata?.generatorModel, step.metadata?.requestedModel]) {
        if (typeof candidate === 'string' && candidate.trim()) siblingModelIds.add(candidate.trim());
      }
    }

    const localEvents: RemoteGenerationEvent[] = [];
    const remoteTurnAttribution: Array<{
      event: RemoteGenerationEvent;
      stepIndices?: number[];
      executionId?: string;
    }> = [];
    const remoteGenDurByStepIdx = new Map<number, TurnGenerationDurationHint>();
    const remoteGenDurByExecId = new Map<string, TurnGenerationDurationHint>();
    for (let i = 0; i < genRecords.length; i++) {
      if (excludedByForkCutoff.has(i)) continue;
      const rec = genRecords[i]!;
      if (!rec.usage) continue;
      const inputTokens = normalizeTokenInt(rec.usage.inputTokens ?? rec.usage.rawInputTokens);
      const outputTokens = normalizeTokenInt(rec.usage.outputTokens);
      const cachedTokens = normalizeTokenInt(rec.usage.cacheReadTokens ?? rec.usage.cachedReadTokens);
      const cacheWriteTokens = normalizeTokenInt(
        rec.usage.cacheCreationInputTokens ?? rec.usage.cacheWriteTokens
      );
      const totalTokens = inputTokens + cachedTokens + cacheWriteTokens + outputTokens;
      if (!Number.isSafeInteger(totalTokens) || totalTokens <= 0) continue;

      const genIdx = genFetchOffset + i;
      const linkedStep = resolveLinkedStep(rec, stepsByIdx, stepsByExecId);
      // P0-04: Only trust verified generation or linked-step timestamps.
      // Never synthesize a request timestamp from trajectory summary lastModifiedTime,
      // which drifts on later edits/title updates and bypasses unresolved_ts_offset backfill.
      const genTs = extractGenRecordTimestampSeconds(rec);
      const stepTsInfo = genTs === null ? extractStepTimestampWithKind(linkedStep) : null;
      const rawTs = genTs ?? stepTsInfo?.seconds ?? null;
      const timestampKind: 'start' | 'end' | undefined =
        genTs !== null ? 'start' : stepTsInfo?.kind;
      let tsSec = rawTs !== null && Number.isFinite(rawTs) ? Math.floor(rawTs) : 0;
      if (tsSec < MIN_VALID_UNIX_SECONDS || tsSec > maxValidTs) {
        tsSec = 0;
      }

      const executionId =
        typeof rec.executionId === 'string' && rec.executionId.trim() ? rec.executionId.trim() : undefined;
      const { model, thinkingEffort } = resolveEventModelInfo(rec, linkedStep, summary, siblingModelIds);
      const ttftSeconds = normalizeRemoteDurationSeconds(rec.timeToFirstToken);
      const streamingDurationSeconds = normalizeRemoteDurationSeconds(rec.streamingDuration);
      const eventKey = buildRemoteEventKey(remoteSourceId, genIdx, executionId, environmentId);

      let attribution: RemoteAttributionResult;
      if (observationStore) {
        attribution = observationStore.resolveAttribution(environmentId, tsSec);
      } else if (effectiveEmail || effectiveLocalAccountId) {
        attribution = {
          account_confidence: 'observed',
          ...(effectiveLocalAccountId ? { account_id: effectiveLocalAccountId } : {}),
          ...(effectiveEmail ? { account_email: effectiveEmail } : {}),
          account_type: effectiveAccountType,
        };
      } else {
        attribution = { account_confidence: 'unknown' };
      }

      const remoteEvent: RemoteGenerationEvent = {
        event_key: eventKey,
        source_id: remoteSourceId,
        source_observed_at: nowMs,
        generation_index: genIdx,
        account_confidence: attribution.account_confidence,
        model,
        ...(thinkingEffort ? { thinking_effort: thinkingEffort } : {}),
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        cached_tokens: cachedTokens,
        ...(cacheWriteTokens > 0 ? { cache_write_tokens: cacheWriteTokens } : {}),
        total_tokens: totalTokens,
        timestamp_seconds: tsSec,
        ...(tsSec > 0 && timestampKind ? { timestamp_kind: timestampKind } : {}),
        ...(streamingDurationSeconds !== undefined ? { streaming_duration_seconds: streamingDurationSeconds } : {}),
        ...(ttftSeconds !== undefined ? { ttft_seconds: ttftSeconds } : {}),
        ...(attribution.account_id ? { account_id: attribution.account_id } : {}),
        ...(attribution.account_email ? { account_email: attribution.account_email } : {}),
        ...(attribution.account_type ? { account_type: attribution.account_type } : {}),
        environment_kind: 'ssh',
        environment_id: environmentId,
        environment_label: hostLabel,
        trajectory_id: trajectoryId || summary.cascadeId,
        ...(executionId ? { execution: executionId } : {}),
      };
      localEvents.push(remoteEvent);
      remoteTurnAttribution.push({
        event: remoteEvent,
        stepIndices: Array.isArray(rec.stepIndices) ? rec.stepIndices : undefined,
        executionId,
      });
      if (ttftSeconds !== undefined || streamingDurationSeconds !== undefined) {
        const hint: TurnGenerationDurationHint = {
          ...(ttftSeconds !== undefined ? { ttftSeconds } : {}),
          ...(streamingDurationSeconds !== undefined ? { streamingDurationSeconds } : {}),
        };
        if (Array.isArray(rec.stepIndices)) {
          for (const sIdx of rec.stepIndices) {
            if (!remoteGenDurByStepIdx.has(sIdx)) remoteGenDurByStepIdx.set(sIdx, hint);
          }
        }
        if (executionId) {
          const execKey = executionId.toLowerCase();
          if (!remoteGenDurByExecId.has(execKey)) remoteGenDurByExecId.set(execKey, hint);
        }
      }
    }

    if (steps.length > 0 && remoteTurnAttribution.length > 0) {
      const normalizedRemoteSteps: NormalizedTurnStep[] = [];
      for (const step of steps) {
        if (!Number.isSafeInteger(step.idx) || step.idx < 0) continue;
        const stepType = mapCortexStepTypeToNumeric(step.type);
        const status = mapCortexStepStatusToNumeric(step.status);
        const createdSec = parseConnectTimestampSeconds(step.metadata?.createdAt);
        const startedSec = parseConnectTimestampSeconds(step.metadata?.startedAt);
        const finishedSec = parseConnectTimestampSeconds(step.metadata?.finishedGeneratingAt);
        const completedSec = parseConnectTimestampSeconds(step.metadata?.completedAt);
        let startSec: number | null;
        let endSec: number | null;
        if (stepType === MODEL_STEP_TYPE) {
          startSec = createdSec ?? startedSec;
          endSec = finishedSec ?? completedSec;
        } else {
          endSec = completedSec ?? finishedSec;
          if (
            startedSec !== null &&
            (createdSec === null || startedSec >= createdSec) &&
            (endSec === null || startedSec <= endSec)
          ) {
            startSec = startedSec;
          } else {
            startSec = createdSec ?? startedSec;
          }
        }
        normalizedRemoteSteps.push({
          idx: step.idx,
          stepType,
          status: status > 0 ? status : 3,
          startSec,
          endSec,
          ...(typeof step.metadata?.toolCallName === 'string' && step.metadata.toolCallName.trim()
            ? { toolCallName: step.metadata.toolCallName.trim() }
            : {}),
          ...(typeof step.metadata?.executionId === 'string' && step.metadata.executionId.trim()
            ? { executionId: step.metadata.executionId.trim() }
            : {}),
        });
      }
      const remoteTurnLookup = computeTurnTasksFromSteps(normalizedRemoteSteps, {
        ...(forkCutoff ? { minStepIdxExclusive: forkCutoff.forkStepIndex } : {}),
        genDurationsByStepIdx: remoteGenDurByStepIdx,
        genDurationsByExecId: remoteGenDurByExecId,
      });
      for (const item of remoteTurnAttribution) {
        const matched = remoteTurnLookup.resolveForGeneration(item.stepIndices, item.executionId);
        if (matched) {
          item.event.turn_index = matched.turnIndex;
          item.event.turn_active_seconds = matched.activeSeconds;
          item.event.turn_tool_calls = matched.toolCalls;
        }
      }
    }

    if (finalized || (abortedByBudget && !stepsDegradedByBudget) || options.signal?.aborted) return;

    const isComplete = genComplete && stepsComplete && !genRes.authExpired;
    let firstUnresolvedTsGenIdx: number | undefined;
    for (const ev of localEvents) {
      if (ev.timestamp_seconds <= 0) {
        firstUnresolvedTsGenIdx =
          firstUnresolvedTsGenIdx === undefined
            ? ev.generation_index
            : Math.min(firstUnresolvedTsGenIdx, ev.generation_index);
      }
    }
    const confirmedGenEnd =
      typeof genRes.nextOffset === 'number' && Number.isSafeInteger(genRes.nextOffset) && genRes.nextOffset >= genFetchOffset
        ? genRes.nextOffset
        : genFetchOffset + genRecords.length;
    const boundedGenEnd =
      !stepsComplete && firstUnresolvedTsGenIdx !== undefined
        ? Math.min(confirmedGenEnd, firstUnresolvedTsGenIdx)
        : confirmedGenEnd;
    // R2-P1-04: When running a bounded backfill pass over older history on an already-caught-up
    // trajectory, hitting the page limit before reaching prevCursor must not regress the trajectory
    // back into an endless `incomplete` loop.
    const backfillStoppedBeforeHead = isBoundedHistoricalBackfill && !genComplete && confirmedGenEnd < prevCursor;
    const effectiveIncomplete = !isComplete && !backfillStoppedBeforeHead;
    const nextUnresolvedTsOffset = (() => {
      if (firstUnresolvedTsGenIdx !== undefined) {
        return prevUnresolvedTsOffset !== undefined && genFetchOffset > prevUnresolvedTsOffset
          ? Math.min(prevUnresolvedTsOffset, firstUnresolvedTsGenIdx)
          : firstUnresolvedTsGenIdx;
      }
      if (prevUnresolvedTsOffset !== undefined && genFetchOffset > prevUnresolvedTsOffset) {
        return prevUnresolvedTsOffset;
      }
      // If a bounded backfill resolved every record in [genFetchOffset, confirmedGenEnd) but stopped
      // before prevCursor due to page limit, advance the backfill bookmark to confirmedGenEnd.
      if (backfillStoppedBeforeHead && prevUnresolvedTsOffset !== undefined) {
        return confirmedGenEnd;
      }
      return undefined;
    })();
    if (nextUnresolvedTsOffset === undefined) {
      lastUnresolvedBackfillAttemptSecBySource.delete(backfillClockKey);
    } else if (shouldBackfillUnresolved || prevUnresolvedTsOffset === undefined) {
      recordUnresolvedBackfillAttempt(backfillClockKey, nowSec);
    }
    const resetWatermarkOnShortened = rescannedFromZero && isComplete;
    const nextCursorOffset = resetWatermarkOnShortened
      ? boundedGenEnd
      : Math.max(prevCursor, boundedGenEnd);
    const nextStepOffset = resetWatermarkOnShortened
      ? Math.max(stepCount, maxFetchedStepOffset)
      : isComplete
        ? Math.max(prevStepOffset, stepCount, maxFetchedStepOffset)
        : Math.max(prevStepOffset, maxFetchedStepOffset);
    const settledDuplicatePage = hitDuplicatePage || stepsHitDuplicatePage;
    const nextReceipt: RemoteUsageSyncReceipt = {
      source_id: remoteSourceId,
      environment_id: environmentId,
      cursor_offset: nextCursorOffset,
      step_offset: nextStepOffset,
      last_modified_sec: resetWatermarkOnShortened
        ? (lastModifiedSec > 0 ? lastModifiedSec : (prevReceipt?.last_modified_sec ?? 0))
        : (!effectiveIncomplete || settledDuplicatePage)
          ? Math.max(prevReceipt?.last_modified_sec ?? 0, lastModifiedSec)
          : (prevReceipt?.last_modified_sec ?? 0),
      step_count: resetWatermarkOnShortened
        ? stepCount
        : (!effectiveIncomplete || settledDuplicatePage)
          ? Math.max(prevReceipt?.step_count ?? 0, stepCount)
          : (prevReceipt?.step_count ?? 0),
      committed_at: resetWatermarkOnShortened
        ? Math.max(nowSec, (prevReceipt?.committed_at ?? 0) + 1)
        : Math.max(nowSec, prevReceipt?.committed_at ?? 0),
      ...(effectiveIncomplete && !settledDuplicatePage ? { incomplete: true } : {}),
      ...(nextUnresolvedTsOffset !== undefined ? { unresolved_ts_offset: nextUnresolvedTsOffset } : {}),
    };

    if (effectiveIncomplete && !settledDuplicatePage) {
      trajectoriesFailed++;
      firstError = firstError ?? genRes.partialReason ?? 'incomplete_pagination';
    } else {
      trajectoriesScanned++;
    }

    scannedBatches.push({
      sourceId: remoteSourceId,
      isSideQuestion: sideQuestion,
      hasForkCutoff: Boolean(forkCutoff),
      parentCascadeIds,
      events: localEvents,
      receipt: nextReceipt,
      isComplete,
    });
  };

  const runWorkers = async (): Promise<void> => {
    const workerCount = Math.min(concurrency, selected.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < selected.length) {
          if (authExpired || abortedByBudget || finalized) return;
          if (options.signal?.aborted || Date.now() >= deadlineAt) {
            abortedByBudget = true;
            return;
          }
          const item = selected[cursor++]!;
          await processOne(item);
        }
      })
    );

    const pendingParentCascadeIds = new Map<string, string>();
    for (const batch of scannedBatches) {
      if (!batch.isSideQuestion || batch.hasForkCutoff) continue;
      if (!batch.events.some(ev => Boolean(ev.execution))) continue;
      for (const parentCid of batch.parentCascadeIds) {
        const parentCidLower = parentCid.toLowerCase();
        if (scannedFullFromZeroCascadeIds.has(parentCidLower) || pendingParentCascadeIds.has(parentCidLower)) {
          continue;
        }
        pendingParentCascadeIds.set(parentCidLower, parentCid);
      }
    }

    for (const [parentCidLower, parentCid] of pendingParentCascadeIds) {
      if (authExpired || abortedByBudget || finalized) break;
      const parentBudgetMs = remainingBudgetMs();
      if (options.signal?.aborted || parentBudgetMs <= 0) {
        abortedByBudget = true;
        break;
      }
      const parentGenRes = await target.rpcClient.getGeneratorMetadata(parentCid, 0, { budgetMs: parentBudgetMs });
      if (finalized || abortedByBudget || options.signal?.aborted) break;
      if (!parentGenRes.ok) {
        if (isAuthExpiredResult(parentGenRes)) {
          authExpired = true;
          firstError = firstError ?? 'auth_expired';
          break;
        }
        if (isPermanentParentNotFoundResult(parentGenRes)) {
          permanentlyMissingParentCascadeIds.add(parentCidLower);
        }
        continue;
      }
      if (parentGenRes.authExpired) {
        authExpired = true;
        firstError = firstError ?? 'auth_expired';
        break;
      }
      const parentGenRecords = Array.isArray(parentGenRes.data) ? parentGenRes.data : [];
      const parentSummary = summaryByCascadeIdLower.get(parentCidLower);
      const isParentNonSideQuestion = !parentSummary || !isSideQuestionTrajectory(parentSummary);
      recordCascadeExecutionIds(parentCidLower, parentGenRecords, isParentNonSideQuestion);
      if (parentGenRes.complete !== false) {
        scannedFullFromZeroCascadeIds.add(parentCidLower);
      }
    }
  };

  let budgetTimer: NodeJS.Timeout | undefined;
  let abortListener: (() => void) | undefined;
  try {
    const remainingMs = Math.max(1, deadlineAt - Date.now());
    await Promise.race([
      runWorkers(),
      new Promise<void>(resolve => {
        budgetTimer = setTimeout(() => {
          abortedByBudget = true;
          resolve();
        }, remainingMs);
        if (options.signal) {
          abortListener = () => {
            abortedByBudget = true;
            resolve();
          };
          if (options.signal.aborted) {
            abortedByBudget = true;
            resolve();
          } else {
            options.signal.addEventListener('abort', abortListener, { once: true });
          }
        }
      }),
    ]);
  } finally {
    finalized = true;
    if (budgetTimer) clearTimeout(budgetTimer);
    if (options.signal && abortListener) {
      options.signal.removeEventListener('abort', abortListener);
    }
  }

  const events: RemoteGenerationEvent[] = [];
  for (const batch of scannedBatches) {
    const needsParentDedup =
      batch.isSideQuestion &&
      !batch.hasForkCutoff &&
      batch.parentCascadeIds.length > 0 &&
      batch.events.some(ev => Boolean(ev.execution));
    if (needsParentDedup) {
      const unresolvedParents = batch.parentCascadeIds.filter(
        cid => !scannedFullFromZeroCascadeIds.has(cid.toLowerCase())
      );
      if (unresolvedParents.length > 0) {
        const retryMap = options.orphanParentNotFoundCounts;
        let allOrphanExhausted = Boolean(retryMap);
        for (const cid of unresolvedParents) {
          const cidLower = cid.toLowerCase();
          if (!permanentlyMissingParentCascadeIds.has(cidLower)) {
            allOrphanExhausted = false;
            continue;
          }
          if (retryMap) {
            const key = `${batch.sourceId}:${cidLower}`;
            const nextCount = (retryMap.get(key) ?? 0) + 1;
            retryMap.set(key, nextCount);
            if (nextCount < ORPHAN_PARENT_NOT_FOUND_MAX_RETRIES) {
              allOrphanExhausted = false;
            }
          }
        }
        if (!allOrphanExhausted) {
          // 延迟至下轮重扫：不提交未去重的克隆父事件，也不推进侧边提问游标
          if (batch.isComplete) {
            trajectoriesScanned = Math.max(0, trajectoriesScanned - 1);
            trajectoriesFailed++;
          }
          firstError = firstError ?? 'side_question_parent_dedup_incomplete';
          continue;
        }
        if (retryMap) {
          for (const cid of unresolvedParents) {
            retryMap.delete(`${batch.sourceId}:${cid.toLowerCase()}`);
          }
        }
      } else if (options.orphanParentNotFoundCounts) {
        for (const cid of batch.parentCascadeIds) {
          options.orphanParentNotFoundCounts.delete(`${batch.sourceId}:${cid.toLowerCase()}`);
        }
      }
    }

    nextReceipts.push(batch.receipt);
    if (!batch.isSideQuestion || batch.hasForkCutoff) {
      events.push(...batch.events);
      continue;
    }
    for (const ev of batch.events) {
      if (ev.execution) {
        if (envNonSideQuestionExecIds.has(ev.execution)) continue;
        let matchedExplicitParent = false;
        for (const parentCid of batch.parentCascadeIds) {
          if (parentExecIdsByCascadeId.get(parentCid.toLowerCase())?.has(ev.execution)) {
            matchedExplicitParent = true;
            break;
          }
        }
        if (matchedExplicitParent) continue;
      }
      events.push(ev);
    }
  }

  if (newlyObservedNonSideQuestionExecIds.size > 0) {
    options.onParentExecutionIdsObserved?.(newlyObservedNonSideQuestionExecIds);
  }

  if (observationStore && nextReceipts.length > 0) {
    observationStore.recordSyncedTrajectories(
      environmentId,
      hostLabel,
      nextReceipts.map(r => ({
        source_id: r.source_id,
        last_modified_sec: r.last_modified_sec,
        synced_at_sec: r.committed_at,
      }))
    );
  }

  return {
    ok: !authExpired && !abortedByBudget && trajectoriesFailed === 0,
    environmentId,
    hostLabel,
    authExpired,
    abortedByBudget,
    ...(firstError ? { error: firstError } : {}),
    trajectoriesTotal: summaries.length,
    trajectoriesChanged: changed.length,
    trajectoriesScanned,
    trajectoriesFailed,
    events,
    receipts: nextReceipts,
  };
}

/**
 * 远端用量采集协调器：单轮单飞互斥（in-flight 去重），不阻塞调用方，按目标聚合入账并推进同步修订号。
 */
export class RemoteUsageSyncCoordinator {
  private readonly getTargets: () => RemoteRpcTargetLike[];
  private readonly ledger?: RemoteUsageSyncLedgerPort;
  readonly observationStore: RemoteAccountObservationStore;
  private readonly resolveMatchedLocalAccountId?: (email: string) => string | null;
  private readonly getBillingPrices?: () => Promise<Record<string, unknown>>;
  private readonly maxTrajectoriesPerTarget: number;
  private readonly concurrencyPerTarget: number;
  private readonly perTargetBudgetMs: number;
  private readonly targetConcurrency: number;
  private readonly identityVerifyCooldownMs: number;
  private readonly includeQuotaInIdentityProbe: boolean | (() => boolean);
  private readonly onIdentityObserved?: (info: RemoteIdentityObservedInfo) => void;
  private readonly onCommitted?: (info: { revision: number; eventsSaved: number; receiptsUpdated: number }) => void;
  private readonly lastIdentityVerifiedAtByEnv = new Map<string, number>();
  private readonly knownExecutionIdsByEnv = new Map<string, Set<string>>();
  private readonly orphanParentNotFoundCountsByEnv = new Map<string, Map<string, number>>();
  private static readonly MAX_TRACKED_ENV_MAPS = 64;

  private pruneBoundedEnvMaps(): void {
    const pruneMap = <V>(map: Map<string, V>) => {
      while (map.size > RemoteUsageSyncCoordinator.MAX_TRACKED_ENV_MAPS) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
    };
    pruneMap(this.lastIdentityVerifiedAtByEnv);
    pruneMap(this.knownExecutionIdsByEnv);
    pruneMap(this.orphanParentNotFoundCountsByEnv);
  }
  private inFlight?: Promise<RemoteSyncRoundResult>;
  private revision = 0;
  private stopped = false;

  constructor(options: RemoteUsageSyncCoordinatorOptions) {
    this.getTargets = options.getTargets;
    this.ledger = options.ledger;
    this.observationStore =
      options.observationStore ?? new RemoteAccountObservationStore({ stateDir: options.stateDir });
    this.resolveMatchedLocalAccountId = options.resolveMatchedLocalAccountId;
    this.getBillingPrices = options.getBillingPrices;
    this.maxTrajectoriesPerTarget = options.maxTrajectoriesPerTarget ?? DEFAULT_MAX_TRAJECTORIES;
    this.concurrencyPerTarget = options.concurrencyPerTarget ?? DEFAULT_CONCURRENCY;
    this.perTargetBudgetMs = Math.max(50, options.perTargetBudgetMs ?? options.budgetMs ?? DEFAULT_PER_TARGET_BUDGET_MS);
    this.targetConcurrency = Math.max(1, Math.min(4, Math.floor(options.targetConcurrency ?? DEFAULT_TARGET_CONCURRENCY)));
    this.identityVerifyCooldownMs = Math.max(0, options.identityVerifyCooldownMs ?? DEFAULT_IDENTITY_VERIFY_COOLDOWN_MS);
    this.includeQuotaInIdentityProbe = options.includeQuotaInIdentityProbe ?? true;
    this.onIdentityObserved = options.onIdentityObserved;
    this.onCommitted = options.onCommitted;
  }

  isSyncing(): boolean {
    return Boolean(this.inFlight);
  }

  getRevision(): number {
    return this.revision;
  }

  recordObservation(params: {
    hostLabel: string;
    environmentId?: string;
    email?: string;
    matchedLocalAccountId?: string | null;
    accountType?: RemoteAccountType;
    observedAtSec?: number;
  }): void {
    const cleanHost = sanitizeHostLabel(params.hostLabel) || 'ssh-host';
    const envId = params.environmentId || buildRemoteEnvironmentId(cleanHost);
    this.observationStore.recordObservation({
      environmentId: envId,
      hostLabel: cleanHost,
      email: params.email,
      matchedLocalAccountId: params.matchedLocalAccountId,
      accountType: params.accountType,
      observedAtSec: params.observedAtSec,
    });
  }

  markEnvironmentDisconnected(hostLabelOrEnvId: string, disconnectedAtSec?: number): void {
    const envId = hostLabelOrEnvId.startsWith('ssh:')
      ? hostLabelOrEnvId
      : buildRemoteEnvironmentId(hostLabelOrEnvId);
    this.observationStore.markDisconnected(envId, disconnectedAtSec);
    this.lastIdentityVerifiedAtByEnv.delete(envId);
    this.knownExecutionIdsByEnv.delete(envId);
    this.orphanParentNotFoundCountsByEnv.delete(envId);
    this.pruneBoundedEnvMaps();
  }

  /**
   * 触发后台非阻塞同步；若已有轮次在途则直接复用，不重复拉起。
   */
  triggerSync(options?: { force?: boolean; nowMs?: number; signal?: AbortSignal }): boolean {
    if (this.stopped || this.inFlight) return false;
    void this.syncNow(options).catch(() => {});
    return true;
  }

  /**
   * 执行单轮同步；并发调用共享同一 in-flight Promise，避免同一轮重复拉取远端 RPC。
   */
  syncNow(options?: { force?: boolean; nowMs?: number; signal?: AbortSignal }): Promise<RemoteSyncRoundResult> {
    if (this.inFlight) return this.inFlight;
    if (this.stopped) {
      return Promise.resolve({
        ok: true,
        revision: this.revision,
        targetCount: 0,
        eventsSaved: 0,
        receiptsUpdated: 0,
        authExpiredTargets: [],
        abortedByBudget: false,
        errors: [],
      });
    }
    const task = this.runRound(options).finally(() => {
      if (this.inFlight === task) {
        this.inFlight = undefined;
      }
    });
    this.inFlight = task;
    return task;
  }

  /** Wait for any in-flight sync round up to `timeoutMs` and flush observations to disk. */
  async shutdown(timeoutMs = 2000): Promise<void> {
    this.stopped = true;
    if (this.inFlight) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          this.inFlight.catch(() => {}),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, Math.max(0, Math.floor(timeoutMs)));
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    await this.observationStore.flush().catch(() => {});
  }

  private recordKnownParentExecutionIds(envId: string, executionIds: ReadonlySet<string>): void {
    if (executionIds.size === 0) return;
    let bucket = this.knownExecutionIdsByEnv.get(envId);
    if (!bucket) {
      bucket = new Set<string>();
      this.knownExecutionIdsByEnv.set(envId, bucket);
      this.pruneBoundedEnvMaps();
    }
    for (const execId of executionIds) {
      if (!execId) continue;
      if (bucket.has(execId)) {
        bucket.delete(execId);
      }
      bucket.add(execId);
      while (bucket.size > MAX_KNOWN_EXECUTION_IDS_PER_ENV) {
        const oldest = bucket.values().next().value;
        if (oldest === undefined) break;
        bucket.delete(oldest);
      }
    }
  }

  private async runRound(options?: {
    force?: boolean;
    nowMs?: number;
    signal?: AbortSignal;
  }): Promise<RemoteSyncRoundResult> {
    const rawTargets = this.getTargets();
    const stateRank = (s?: RemoteRpcTargetLike['state']) =>
      s === 'connected' || s === undefined ? 3 : s === 'unverified' ? 2 : s === 'auth_expired' ? 1 : 0;
    const dedupByTargetKey = new Map<
      string,
      RemoteRpcTargetLike & { hasVerifiedEnvIdentity: boolean }
    >();
    for (const target of rawTargets) {
      const hostLabel = cleanHostLabel(target.hostLabel) || 'ssh-host';
      const explicitEnvId = target.environmentId?.trim() || '';
      const cleanMachineId = target.machineId?.trim() || '';
      const hasVerifiedEnvIdentity = Boolean(explicitEnvId || cleanMachineId);
      const rawEnvId =
        explicitEnvId ||
        (cleanMachineId
          ? buildRemoteEnvironmentId(hostLabel, cleanMachineId)
          : isGenericRemoteHostLabel(target.hostLabel) && target.remoteKey
            ? buildRemoteEnvironmentId(hostLabel, `conn:${target.remoteKey}`)
            : buildRemoteEnvironmentId(hostLabel));
      const targetKey = explicitEnvId || (cleanMachineId ? rawEnvId : target.remoteKey?.trim() || target.origin?.trim() || rawEnvId);
      const existing = dedupByTargetKey.get(targetKey);
      if (!existing || stateRank(target.state) > stateRank(existing.state)) {
        dedupByTargetKey.set(targetKey, { ...target, hostLabel, environmentId: rawEnvId, hasVerifiedEnvIdentity });
      }
    }
    const envTargetCounts = new Map<string, number>();
    for (const target of dedupByTargetKey.values()) {
      const envId = target.environmentId!;
      envTargetCounts.set(envId, (envTargetCounts.get(envId) ?? 0) + 1);
    }
    const targets = [...dedupByTargetKey.values()].map(({ hasVerifiedEnvIdentity, ...target }) => {
      const envId = target.environmentId!;
      if (!hasVerifiedEnvIdentity && (envTargetCounts.get(envId) ?? 0) > 1 && target.remoteKey) {
        return {
          ...target,
          environmentId: buildRemoteEnvironmentId(target.hostLabel || 'ssh-host', `conn:${target.remoteKey}`),
        };
      }
      return target;
    });
    if (targets.length === 0) {
      return {
        ok: true,
        revision: this.revision,
        targetCount: 0,
        eventsSaved: 0,
        receiptsUpdated: 0,
        authExpiredTargets: [],
        abortedByBudget: false,
        errors: [],
      };
    }

    const existingReceipts = this.ledger
      ? await (this.ledger as { receipts: (opts?: { scopedByEnvironment?: boolean }) => Promise<Record<string, RemoteUsageSyncReceipt>> }).receipts({ scopedByEnvironment: true })
      : {};
    const receiptsSnapshot: Readonly<Record<string, RemoteUsageSyncReceipt>> = { ...existingReceipts };
    const results: SyncRemoteSessionUsageResult[] = new Array(targets.length);
    const workerCount = Math.min(this.targetConcurrency, targets.length);
    let cursor = 0;

    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < targets.length) {
          const idx = cursor++;
          const rawTarget = targets[idx]!;
          const envId = rawTarget.environmentId!;
          const knownLastVerified = this.lastIdentityVerifiedAtByEnv.get(envId);
          const effectiveLastVerified =
            rawTarget.lastIdentityVerifiedAt !== undefined
              ? rawTarget.lastIdentityVerifiedAt
              : knownLastVerified;
          const targetForSync: RemoteRpcTargetLike =
            effectiveLastVerified !== undefined
              ? { ...rawTarget, lastIdentityVerifiedAt: effectiveLastVerified }
              : rawTarget;

          let orphanCounts = this.orphanParentNotFoundCountsByEnv.get(envId);
          if (!orphanCounts) {
            orphanCounts = new Map<string, number>();
            this.orphanParentNotFoundCountsByEnv.set(envId, orphanCounts);
            this.pruneBoundedEnvMaps();
          }
          if (orphanCounts.size > 500) {
            orphanCounts.clear();
          }

          const includeQuota =
            typeof this.includeQuotaInIdentityProbe === 'function'
              ? Boolean(this.includeQuotaInIdentityProbe())
              : this.includeQuotaInIdentityProbe;

          results[idx] = await syncRemoteSessionUsage({
            target: targetForSync,
            receipts: receiptsSnapshot,
            observationStore: this.observationStore,
            resolveMatchedLocalAccountId: this.resolveMatchedLocalAccountId,
            identityVerifyCooldownMs: this.identityVerifyCooldownMs,
            includeQuotaInIdentityProbe: includeQuota,
            knownParentExecutionIds: this.knownExecutionIdsByEnv.get(envId),
            orphanParentNotFoundCounts: orphanCounts,
            onParentExecutionIdsObserved: ids => {
              this.recordKnownParentExecutionIds(envId, ids);
            },
            onIdentityObserved: info => {
              this.lastIdentityVerifiedAtByEnv.set(info.environmentId, info.observedAtMs);
              this.pruneBoundedEnvMaps();
              this.onIdentityObserved?.(info);
            },
            nowMs: options?.nowMs,
            maxTrajectories: this.maxTrajectoriesPerTarget,
            concurrency: this.concurrencyPerTarget,
            budgetMs: this.perTargetBudgetMs,
            force: options?.force,
            signal: options?.signal,
          });
        }
      })
    );

    const eventBucketsByKey = new Map<string, RemoteGenerationEvent[]>();
    const receiptsByEnvSource = new Map<string, RemoteUsageSyncReceipt>();
    const authExpiredTargets: string[] = [];
    const errors: string[] = [];
    let abortedByBudget = false;

    for (const res of results) {
      if (!res) continue;
      if (res.authExpired) {
        authExpiredTargets.push(res.environmentId);
      }
      if (res.abortedByBudget) {
        abortedByBudget = true;
      }
      if (res.error && !res.authExpired) {
        errors.push(`${res.hostLabel}: ${res.error}`);
      }
      for (const ev of res.events) {
        const bucket = eventBucketsByKey.get(ev.event_key);
        if (!bucket) {
          eventBucketsByKey.set(ev.event_key, [ev]);
          continue;
        }
        // 在批内仅对兼容事件（如同机多 SSH 别名重复观测）做去重合并；
        // 对不兼容的跨环境冲突事件保留原始逻辑 event_key，统一交由账本层按既有实体顺序无关归并。
        const compatIdx = bucket.findIndex((prev) => areSameKeyEventsCompatible(prev, ev));
        if (compatIdx >= 0) {
          const prev = bucket[compatIdx]!;
          const prevObs = prev.source_observed_at ?? 0;
          const nextObs = ev.source_observed_at ?? 0;
          if (nextObs >= prevObs) {
            bucket[compatIdx] = ev;
          }
        } else {
          bucket.push(ev);
        }
      }
      for (const receipt of res.receipts) {
        const receiptKey = `${receipt.environment_id}::${receipt.source_id}`;
        const prev = receiptsByEnvSource.get(receiptKey);
        if (
          !prev ||
          receipt.committed_at > prev.committed_at ||
          (receipt.committed_at === prev.committed_at && (
            receipt.cursor_offset > prev.cursor_offset ||
            (receipt.cursor_offset === prev.cursor_offset && Number(Boolean(receipt.incomplete)) < Number(Boolean(prev.incomplete)))
          ))
        ) {
          receiptsByEnvSource.set(receiptKey, receipt);
        }
      }
    }

    const allEvents: RemoteGenerationEvent[] = [];
    for (const bucket of eventBucketsByKey.values()) {
      for (const ev of bucket) allEvents.push(ev);
    }
    const allReceipts = [...receiptsByEnvSource.values()];

    if (this.ledger && (allEvents.length > 0 || allReceipts.length > 0)) {
      const billingPrices = this.getBillingPrices ? await this.getBillingPrices() : undefined;
      await this.ledger.save(allEvents, {
        ...(billingPrices ? { billingPrices } : {}),
        ...(allReceipts.length > 0 ? { receipts: allReceipts } : {}),
      });
    }

    await this.observationStore.flush();

    if (allEvents.length > 0 || allReceipts.length > 0) {
      this.revision++;
      this.onCommitted?.({
        revision: this.revision,
        eventsSaved: allEvents.length,
        receiptsUpdated: allReceipts.length,
      });
    }

    return {
      ok: authExpiredTargets.length === 0 && !abortedByBudget && errors.length === 0,
      revision: this.revision,
      targetCount: targets.length,
      eventsSaved: allEvents.length,
      receiptsUpdated: allReceipts.length,
      authExpiredTargets,
      abortedByBudget,
      errors,
    };
  }
}
