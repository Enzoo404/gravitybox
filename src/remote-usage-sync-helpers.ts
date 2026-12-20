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
  RemoteStepRecord,
  RemoteTrajectorySummary,
} from './upstream/ls-protocol.js';
import { extractThinkingEffort, type ThinkingEffortLevel } from './model-identity.js';
import { resolveDatabaseModelFullName } from './usage-types.js';
import { cleanHostLabel } from './ssh-context.js';
import {
  areSameKeyEventsCompatible,
  buildRemoteEnvironmentId,
  isGenericRemoteHostLabel,
} from './remote-observation-store.js';
import {
  mergeConfirmedAliasEnvironments,
  shouldIncomingEventReplaceValues,
} from './usage-event-merge.js';
import {
  MAX_BACKFILL_CLOCK_ENTRIES,
  MAX_VALID_FORK_STEP_INDEX,
  ORPHAN_PARENT_NOT_FOUND_MAX_RETRIES,
  UNRESOLVED_TS_BACKFILL_COOLDOWN_SEC,
  type RemoteForkCutoff,
  type RemoteGenerationEvent,
  type RemoteRpcTargetLike,
  type RemoteUsageSyncReceipt,
  type ScannedTrajectoryBatch,
  type SyncRemoteSessionUsageResult,
} from './remote-usage-sync-types.js';

export function normalizeNonNegativeInt(raw: unknown): number {
  const n = typeof raw === 'string' ? Number(raw.trim()) : Number(raw);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

export function pickNonEmptyString(...candidates: unknown[]): string {
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed) return trimmed;
    }
  }
  return '';
}

export function extractStepTimestampWithKind(step: RemoteStepRecord | undefined): { seconds: number; kind: 'start' | 'end' } | null {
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

export function extractStepTimestampSeconds(step: RemoteStepRecord | undefined): number | null {
  return extractStepTimestampWithKind(step)?.seconds ?? null;
}

export function resolveEventModelInfo(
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

export function normalizeRemoteDurationSeconds(raw: unknown): number | undefined {
  const sec = parseConnectDurationSeconds(raw);
  if (sec === null || !Number.isFinite(sec) || sec <= 0 || sec > 86400) return undefined;
  return sec;
}

export function resolveLinkedStep(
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

export function isAuthExpiredResult(res: { ok: boolean; reason?: string; authExpired?: boolean }): boolean {
  return !res.ok && (res.authExpired === true || res.reason === 'auth_expired');
}

export function parseValidForkStepIndex(value: unknown): number | undefined {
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

export function isSideQuestionTrajectory(summary: RemoteTrajectorySummary): boolean {
  const raw = summary.trajectoryType;
  if (raw === undefined || raw === null) return false;
  if (raw === 22) return true;
  const text = String(raw).trim();
  return text === '22' || text.toUpperCase().includes('SIDE_QUESTION');
}

export function buildSelfIdSet(summary: RemoteTrajectorySummary): Set<string> {
  const ids = new Set<string>();
  const cid = typeof summary.cascadeId === 'string' ? summary.cascadeId.trim().toLowerCase() : '';
  if (cid) ids.add(cid);
  const tid = typeof summary.trajectoryId === 'string' ? summary.trajectoryId.trim().toLowerCase() : '';
  if (tid) ids.add(tid);
  return ids;
}

export function resolveRemoteForkCutoff(summary: RemoteTrajectorySummary): RemoteForkCutoff | undefined {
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

export function resolveSideQuestionParentCascadeIds(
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

export function extractGenRecordTimestampSeconds(rec: RemoteGenMetadataRecord): number | null {
  return (
    parseConnectTimestampSeconds(rec.createdAt) ??
    parseConnectTimestampSeconds(rec.chatStartMetadata?.createdAt) ??
    parseConnectTimestampSeconds(rec.chatStartMetadata?.startTime) ??
    parseConnectTimestampSeconds(rec.chatStartMetadata?.startedAt) ??
    parseConnectTimestampSeconds(rec.chatStartMetadata?.timestamp) ??
    null
  );
}

export function hasInlineGenModelInfo(rec: RemoteGenMetadataRecord): boolean {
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

export function hasPositiveUsageTokens(rec: RemoteGenMetadataRecord): boolean {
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

export function isGenerationBeforeOrAtForkCutoff(
  rec: RemoteGenMetadataRecord,
  forkStepIndex: number
): boolean {
  return (
    Array.isArray(rec.stepIndices) &&
    rec.stepIndices.length > 0 &&
    rec.stepIndices.every(stepIdx => Number.isSafeInteger(stepIdx) && stepIdx <= forkStepIndex)
  );
}

export function isPermanentParentNotFoundResult(res: {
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

// R3-P1-06: Track per-trajectory last backfill attempt independently from `receipt.committed_at`
// so continuously active trajectories do not reset the 300s backfill cooldown on every incremental sync.
export const lastUnresolvedBackfillAttemptSecBySource = new Map<string, number>();

export function resolveUnresolvedBackfillAnchorSec(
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

export function recordUnresolvedBackfillAttempt(clockKey: string, nowSec: number): void {
  if (lastUnresolvedBackfillAttemptSecBySource.has(clockKey)) {
    lastUnresolvedBackfillAttemptSecBySource.delete(clockKey);
  }
  lastUnresolvedBackfillAttemptSecBySource.set(clockKey, nowSec);
  if (lastUnresolvedBackfillAttemptSecBySource.size > MAX_BACKFILL_CLOCK_ENTRIES) {
    const oldest = lastUnresolvedBackfillAttemptSecBySource.keys().next().value;
    if (oldest !== undefined) lastUnresolvedBackfillAttemptSecBySource.delete(oldest);
  }
}

export function shouldSyncTrajectory(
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

export function attachRemoteTurnAttribution(params: {
  steps: readonly RemoteStepRecord[];
  remoteTurnAttribution: ReadonlyArray<{
    event: RemoteGenerationEvent;
    stepIndices?: number[];
    executionId?: string;
  }>;
  forkCutoff?: RemoteForkCutoff;
  remoteGenDurByStepIdx: Map<number, TurnGenerationDurationHint>;
  remoteGenDurByExecId: Map<string, TurnGenerationDurationHint>;
}): void {
  const { steps, remoteTurnAttribution, forkCutoff, remoteGenDurByStepIdx, remoteGenDurByExecId } = params;
  if (steps.length === 0 || remoteTurnAttribution.length === 0) return;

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

export function finalizeSideQuestionDedupAndCollectEvents(params: {
  scannedBatches: readonly ScannedTrajectoryBatch[];
  scannedFullFromZeroCascadeIds: ReadonlySet<string>;
  permanentlyMissingParentCascadeIds: ReadonlySet<string>;
  envNonSideQuestionExecIds: ReadonlySet<string>;
  parentExecIdsByCascadeId: ReadonlyMap<string, Set<string>>;
  orphanParentNotFoundCounts?: Map<string, number>;
  trajectoriesScanned: number;
  trajectoriesFailed: number;
  firstError?: string;
}): {
  events: RemoteGenerationEvent[];
  nextReceipts: RemoteUsageSyncReceipt[];
  trajectoriesScanned: number;
  trajectoriesFailed: number;
  firstError?: string;
} {
  let { trajectoriesScanned, trajectoriesFailed, firstError } = params;
  const events: RemoteGenerationEvent[] = [];
  const nextReceipts: RemoteUsageSyncReceipt[] = [];

  for (const batch of params.scannedBatches) {
    const needsParentDedup =
      batch.isSideQuestion &&
      !batch.hasForkCutoff &&
      batch.parentCascadeIds.length > 0 &&
      batch.events.some(ev => Boolean(ev.execution));
    if (needsParentDedup) {
      const unresolvedParents = batch.parentCascadeIds.filter(
        cid => !params.scannedFullFromZeroCascadeIds.has(cid.toLowerCase())
      );
      if (unresolvedParents.length > 0) {
        const retryMap = params.orphanParentNotFoundCounts;
        let allOrphanExhausted = Boolean(retryMap);
        for (const cid of unresolvedParents) {
          const cidLower = cid.toLowerCase();
          if (!params.permanentlyMissingParentCascadeIds.has(cidLower)) {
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
      } else if (params.orphanParentNotFoundCounts) {
        for (const cid of batch.parentCascadeIds) {
          params.orphanParentNotFoundCounts.delete(`${batch.sourceId}:${cid.toLowerCase()}`);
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
        if (params.envNonSideQuestionExecIds.has(ev.execution)) continue;
        let matchedExplicitParent = false;
        for (const parentCid of batch.parentCascadeIds) {
          if (params.parentExecIdsByCascadeId.get(parentCid.toLowerCase())?.has(ev.execution)) {
            matchedExplicitParent = true;
            break;
          }
        }
        if (matchedExplicitParent) continue;
      }
      events.push(ev);
    }
  }

  return { events, nextReceipts, trajectoriesScanned, trajectoriesFailed, firstError };
}

export function deduplicateRoundTargets(rawTargets: readonly RemoteRpcTargetLike[]): RemoteRpcTargetLike[] {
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
    const hasVerifiedEnvIdentity =
      Boolean(cleanMachineId) || target.identityVerified === true || (Boolean(explicitEnvId) && target.identityVerified !== false);
    const rawEnvId =
      explicitEnvId ||
      (cleanMachineId
        ? buildRemoteEnvironmentId(hostLabel, cleanMachineId)
        : isGenericRemoteHostLabel(target.hostLabel) && target.remoteKey
          ? buildRemoteEnvironmentId(hostLabel, `conn:${target.remoteKey}`)
          : buildRemoteEnvironmentId(hostLabel));
    const targetKey =
      target.identityVerified === false && !cleanMachineId
        ? (target.remoteKey?.trim() || target.origin?.trim() || rawEnvId)
        : (explicitEnvId || (cleanMachineId ? rawEnvId : target.remoteKey?.trim() || target.origin?.trim() || rawEnvId));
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
  return [...dedupByTargetKey.values()].map(({ hasVerifiedEnvIdentity, ...target }) => {
    const envId = target.environmentId!;
    if (!hasVerifiedEnvIdentity && (envTargetCounts.get(envId) ?? 0) > 1 && target.remoteKey) {
      return {
        ...target,
        environmentId: buildRemoteEnvironmentId(target.hostLabel || 'ssh-host', `conn:${target.remoteKey}`),
      };
    }
    return target;
  });
}

export function aggregateRoundSyncResults(results: readonly SyncRemoteSessionUsageResult[]): {
  allEvents: RemoteGenerationEvent[];
  allReceipts: RemoteUsageSyncReceipt[];
  authExpiredTargets: string[];
  errors: string[];
  abortedByBudget: boolean;
} {
  const eventBucketsByKey = new Map<string, RemoteGenerationEvent[]>();
  const receiptsByEnvSource = new Map<string, RemoteUsageSyncReceipt>();
  const authExpiredTargets: string[] = [];
  const errors: string[] = [];
  let abortedByBudget = false;

  for (const res of results) {
    if (!res) continue;
    if (res.authExpired) authExpiredTargets.push(res.environmentId);
    if (res.abortedByBudget) abortedByBudget = true;
    if (res.error && !res.authExpired) errors.push(`${res.hostLabel}: ${res.error}`);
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
        const incomingWins = shouldIncomingEventReplaceValues(prev, ev);
        const winner: RemoteGenerationEvent = incomingWins ? { ...ev } : { ...prev };
        const loser: RemoteGenerationEvent = incomingWins ? prev : ev;
        // F08: 批内兼容去重时保留另一已证实别名的环境证据，避免同轮并发采集丢弃同机别名关联
        mergeConfirmedAliasEnvironments(winner, [loser]);
        bucket[compatIdx] = winner;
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
  return {
    allEvents,
    allReceipts: [...receiptsByEnvSource.values()],
    authExpiredTargets,
    errors,
    abortedByBudget,
  };
}
