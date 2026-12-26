import { isPlannerStepType, normalizeTokenInt } from './upstream/connect-codec.js';
import type { TurnGenerationDurationHint } from './turn-task.js';
import type { RemoteGenMetadataRecord, RemoteStepRecord } from './upstream/ls-protocol.js';
import {
  buildRemoteEventKey,
  type RemoteAccountObservationStore,
  type RemoteAccountType,
  type RemoteAttributionResult,
} from './remote-observation-store.js';
import {
  MIN_VALID_UNIX_SECONDS,
  UNRESOLVED_TS_BACKFILL_COOLDOWN_SEC,
  type RemoteGenerationEvent,
  type RemoteRpcTargetLike,
  type RemoteUsageSyncReceipt,
  type ScannedTrajectoryBatch,
  type SelectedTrajectoryItem,
} from './remote-usage-sync-types.js';
import {
  attachRemoteTurnAttribution,
  extractGenRecordTimestampSeconds,
  extractStepTimestampWithKind,
  hasInlineGenModelInfo,
  hasPositiveUsageTokens,
  isAuthExpiredResult,
  isGenerationBeforeOrAtForkCutoff,
  isSideQuestionTrajectory,
  lastUnresolvedBackfillAttemptSecBySource,
  normalizeRemoteDurationSeconds,
  recordUnresolvedBackfillAttempt,
  resolveEventModelInfo,
  resolveLinkedStep,
  resolveRemoteForkCutoff,
  resolveSideQuestionParentCascadeIds,
  resolveUnresolvedBackfillAnchorSec,
} from './remote-usage-sync-helpers.js';

export interface SingleTrajectorySyncContext {
  target: RemoteRpcTargetLike;
  observationStore?: RemoteAccountObservationStore;
  environmentId: string;
  hostLabel: string;
  nowMs: number;
  nowSec: number;
  maxValidTs: number;
  force: boolean;
  deadlineAt: number;
  signal?: AbortSignal;
  effectiveEmail: string;
  effectiveAccountType: RemoteAccountType;
  effectiveLocalAccountId: string | null;
  summarySiblingModelIds: ReadonlySet<string>;
  cascadeIdByTrajectoryId: ReadonlyMap<string, string>;
  scannedFullFromZeroCascadeIds: Set<string>;
  scannedBatches: ScannedTrajectoryBatch[];
  remainingBudgetMs: () => number;
  isFinalized: () => boolean;
  getAuthExpired: () => boolean;
  setAuthExpired: () => void;
  getAbortedByBudget: () => boolean;
  setAbortedByBudget: () => void;
  recordFirstError: (err: string | undefined) => void;
  incScanned: () => void;
  incFailed: () => void;
  recordCascadeExecutionIds: (
    cascadeIdLower: string,
    records: readonly RemoteGenMetadataRecord[],
    isNonSideQuestion: boolean
  ) => void;
}

export async function processSingleRemoteTrajectory(
  ctx: SingleTrajectorySyncContext,
  item: SelectedTrajectoryItem
): Promise<void> {
  const { summary, trajectoryId, remoteSourceId, prevReceipt, lastModifiedSec, stepCount } = item;
  const { environmentId, hostLabel, nowMs, nowSec, maxValidTs, force, deadlineAt, signal, target, observationStore } = ctx;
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
    ? resolveSideQuestionParentCascadeIds(summary, ctx.cascadeIdByTrajectoryId)
    : [];
  const cascadeIdLower = summary.cascadeId.trim().toLowerCase();

  const genBudgetMs = ctx.remainingBudgetMs();
  if (genBudgetMs <= 0 || signal?.aborted) {
    ctx.setAbortedByBudget();
    return;
  }
  let genRes = await target.rpcClient.getGeneratorMetadata(summary.cascadeId, genFetchOffset, { budgetMs: genBudgetMs });
  if (ctx.isFinalized() || ctx.getAbortedByBudget() || signal?.aborted) return;
  if (!genRes.ok) {
    if (isAuthExpiredResult(genRes)) {
      ctx.setAuthExpired();
      ctx.recordFirstError('auth_expired');
    } else {
      ctx.incFailed();
      ctx.recordFirstError(genRes.reason);
    }
    return;
  }

  let genRecords = Array.isArray(genRes.data) ? genRes.data : [];
  let genComplete = genRes.complete !== false;
  let hitDuplicatePage = genRes.partialReason === 'duplicate_page';
  // P1-16 + R-06: When the remote language_server ignores generatorMetadataOffset or hits an EOF duplicate page
  // while resuming from genFetchOffset > 0, trigger a single offset=0 rescan so existing genIdx keys stay idempotent.
  const needsZeroRescan =
    (hitDuplicatePage && genFetchOffset > 0) ||
    (genFetchOffset > 0 &&
      Boolean(prevReceipt) &&
      genComplete &&
      !genRes.authExpired &&
      genRecords.length === 0 &&
      (stepCount < prevReceipt!.step_count || lastModifiedSec > prevReceipt!.last_modified_sec));
  if (needsZeroRescan) {
    const retryBudgetMs = ctx.remainingBudgetMs();
    if (retryBudgetMs <= 0 || signal?.aborted) {
      ctx.setAbortedByBudget();
      return;
    }
    genFetchOffset = 0;
    rescannedFromZero = true;
    genRes = await target.rpcClient.getGeneratorMetadata(summary.cascadeId, 0, { budgetMs: retryBudgetMs });
    if (ctx.isFinalized() || ctx.getAbortedByBudget() || signal?.aborted) return;
    if (!genRes.ok) {
      if (isAuthExpiredResult(genRes)) {
        ctx.setAuthExpired();
        ctx.recordFirstError('auth_expired');
      } else {
        ctx.incFailed();
        ctx.recordFirstError(genRes.reason);
      }
      return;
    }
    genRecords = Array.isArray(genRes.data) ? genRes.data : [];
    genComplete = genRes.complete !== false;
    hitDuplicatePage = genRes.partialReason === 'duplicate_page';
  }
  if (genRes.authExpired) {
    ctx.setAuthExpired();
    ctx.recordFirstError('auth_expired');
  }
  ctx.recordCascadeExecutionIds(cascadeIdLower, genRecords, !sideQuestion);
  if (genFetchOffset === 0 && genComplete && !genRes.authExpired && cascadeIdLower) {
    ctx.scannedFullFromZeroCascadeIds.add(cascadeIdLower);
  }

  const excludedByForkCutoff = new Set<number>();
  if (forkCutoff) {
    for (let i = 0; i < genRecords.length; i++) {
      if (isGenerationBeforeOrAtForkCutoff(genRecords[i]!, forkCutoff.forkStepIndex)) {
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
  if (needsStepsForMetadata) {
    if (ctx.getAuthExpired() || ctx.isFinalized() || signal?.aborted) {
      return;
    }
    if (ctx.getAbortedByBudget() || Date.now() >= deadlineAt) {
      ctx.setAbortedByBudget();
      stepsComplete = false;
      stepsDegradedByBudget = true;
      ctx.recordFirstError('aborted_by_budget');
    } else {
      const stepsBudgetMs = ctx.remainingBudgetMs();
      const stepsRes = await target.rpcClient.getTrajectorySteps(summary.cascadeId, stepFetchOffset, undefined, { budgetMs: stepsBudgetMs });
      if (ctx.isFinalized() || signal?.aborted) return;
      if (!stepsRes.ok) {
        if (isAuthExpiredResult(stepsRes)) {
          ctx.setAuthExpired();
          ctx.recordFirstError('auth_expired');
          return;
        }
        stepsComplete = false;
        ctx.recordFirstError(stepsRes.reason ?? 'rpc_error');
      } else {
        if (stepsRes.authExpired) {
          ctx.setAuthExpired();
          ctx.recordFirstError('auth_expired');
        }
        if (stepsRes.complete === false && stepsRes.partialReason !== 'duplicate_page') {
          stepsComplete = false;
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

  const siblingModelIds = new Set<string>(ctx.summarySiblingModelIds);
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
    } else if (ctx.effectiveEmail || ctx.effectiveLocalAccountId) {
      attribution = {
        account_confidence: 'observed',
        ...(ctx.effectiveLocalAccountId ? { account_id: ctx.effectiveLocalAccountId } : {}),
        ...(ctx.effectiveEmail ? { account_email: ctx.effectiveEmail } : {}),
        account_type: ctx.effectiveAccountType,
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

  attachRemoteTurnAttribution({
    steps,
    remoteTurnAttribution,
    forkCutoff,
    remoteGenDurByStepIdx,
    remoteGenDurByExecId,
  });

  if (ctx.isFinalized() || (ctx.getAbortedByBudget() && !stepsDegradedByBudget) || signal?.aborted) return;

  const isComplete = (genComplete || hitDuplicatePage) && stepsComplete && !genRes.authExpired;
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
  const backfillStoppedBeforeHead =
    isBoundedHistoricalBackfill && !genComplete && stepsComplete && confirmedGenEnd < prevCursor;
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
  const nextReceipt: RemoteUsageSyncReceipt = {
    source_id: remoteSourceId,
    environment_id: environmentId,
    cursor_offset: nextCursorOffset,
    step_offset: nextStepOffset,
    last_modified_sec: resetWatermarkOnShortened
      ? (lastModifiedSec > 0 ? lastModifiedSec : (prevReceipt?.last_modified_sec ?? 0))
      : isComplete
        ? Math.max(prevReceipt?.last_modified_sec ?? 0, lastModifiedSec)
        : (prevReceipt?.last_modified_sec ?? 0),
    step_count: resetWatermarkOnShortened
      ? stepCount
      : isComplete
        ? Math.max(prevReceipt?.step_count ?? 0, stepCount)
        : (prevReceipt?.step_count ?? 0),
    committed_at: resetWatermarkOnShortened
      ? Math.max(nowSec, (prevReceipt?.committed_at ?? 0) + 1)
      : Math.max(nowSec, prevReceipt?.committed_at ?? 0),
    ...(effectiveIncomplete ? { incomplete: true } : {}),
    ...(nextUnresolvedTsOffset !== undefined ? { unresolved_ts_offset: nextUnresolvedTsOffset } : {}),
  };

  if (effectiveIncomplete) {
    ctx.incFailed();
    ctx.recordFirstError(genRes.partialReason ?? 'incomplete_pagination');
  } else {
    ctx.incScanned();
  }

  ctx.scannedBatches.push({
    sourceId: remoteSourceId,
    isSideQuestion: sideQuestion,
    hasForkCutoff: Boolean(forkCutoff),
    parentCascadeIds,
    events: localEvents,
    receipt: nextReceipt,
    isComplete,
  });
}
