import type { ApiPricingEntry } from '../pricing.js';
import {
  buildConversationHudMetrics,
  type ComputeHudMetricsInput,
} from '../hud/metrics-engine.js';
import {
  CORTEX_STEP_STATUS,
  RUNNING_SUBAGENT_STEP_STATUSES,
  TERMINAL_ABORTED_STEP_STATUSES,
  TERMINAL_INACTIVE_STEP_STATUSES,
  mapCortexStepStatusToNumeric,
} from '../hud/cortex-status.js';
import type {
  ConversationHudMetrics,
  HudActivityPhase,
  HudDataAvailability,
  ParsedConversationStep,
  ParsedExecutorMetadata,
  ParsedGenMetadata,
} from '../hud/types.js';
import type {
  RemoteGenMetadataRecord,
  RemoteStepRecord,
  RemoteTrajectorySummary,
} from './ls-protocol.js';
import {
  SUBAGENT_TOOL_NAME_SET,
  mapCortexStepTypeToNumeric,
  normalizeModelEnum,
  normalizePositiveInt,
  normalizeTokenInt,
  parseConnectDurationSeconds,
  parseConnectTimestampSeconds,
} from './connect-codec.js';

/**
 * Antigravity 远端 Connect JSON 轨迹（Summary + Steps + GeneratorMetadata + ExecutorMetadata）
 * 到标准 HUD 指标输入的纯函数防腐映射层。
 */

/**
 * 主轨迹自身也会携带 `rootConversationId === cascadeId`，
 * 因此必须结合父会话指针或严格不等判据识别子智能体轨迹。
 */
export function isStrictSubagentSummary(
  cascadeId: string,
  summary: Pick<
    RemoteTrajectorySummary,
    'parentConversationId' | 'rootConversationId' | 'trajectoryType' | 'trajectoryId' | 'forkStepIndex' | 'forkParentCascadeId' | 'parentReferences'
  > | null | undefined
): boolean {
  if (!summary) return false;
  if (summary.trajectoryType !== undefined && summary.trajectoryType !== null) {
    if (summary.trajectoryType === 22 || String(summary.trajectoryType).trim() === '22') return false;
    if (String(summary.trajectoryType).toUpperCase().includes('SIDE_QUESTION')) return false;
  }
  if (summary.forkStepIndex !== undefined && summary.forkStepIndex !== null) {
    return false;
  }
  const cascadeLower = cascadeId.trim().toLowerCase();
  const trajLower = summary.trajectoryId?.trim().toLowerCase() ?? '';
  const forkParentLower = summary.forkParentCascadeId?.trim().toLowerCase() ?? '';
  if (forkParentLower && forkParentLower !== cascadeLower && (!trajLower || forkParentLower !== trajLower)) {
    return false;
  }
  if (Array.isArray(summary.parentReferences) && summary.parentReferences.some(ref => ref && ref.forkStepIndex !== undefined && ref.forkStepIndex !== null)) {
    return false;
  }
  if (summary.parentConversationId) return true;
  return Boolean(summary.rootConversationId && summary.rootConversationId !== cascadeId);
}

function convertRemoteStep(raw: RemoteStepRecord): ParsedConversationStep {
  const meta = raw.metadata;
  const toolCallName = typeof meta?.toolCallName === 'string' && meta.toolCallName.trim()
    ? meta.toolCallName.trim()
    : undefined;
  let stepType = mapCortexStepTypeToNumeric(raw.type);
  if (stepType === 81 && toolCallName) {
    stepType = SUBAGENT_TOOL_NAME_SET.has(toolCallName) ? 127 : 16;
  }
  const status = mapCortexStepStatusToNumeric(raw.status);
  const createdAtSeconds = parseConnectTimestampSeconds(meta?.createdAt);
  const startedAtSeconds = parseConnectTimestampSeconds(meta?.startedAt);
  const firstTokenSeconds = parseConnectTimestampSeconds(meta?.viewableAt);
  const finishedGeneratingSeconds = parseConnectTimestampSeconds(meta?.finishedGeneratingAt);
  const completedAtSeconds = parseConnectTimestampSeconds(meta?.completedAt);

  let startTimeSeconds: number | null;
  let endTimeSeconds: number | null;
  if (stepType === 15) {
    startTimeSeconds = createdAtSeconds ?? startedAtSeconds;
    endTimeSeconds = finishedGeneratingSeconds ?? completedAtSeconds;
  } else {
    const toolEnd = completedAtSeconds ?? finishedGeneratingSeconds;
    endTimeSeconds = toolEnd;
    if (
      startedAtSeconds !== null &&
      (createdAtSeconds === null || startedAtSeconds >= createdAtSeconds) &&
      (toolEnd === null || startedAtSeconds <= toolEnd)
    ) {
      startTimeSeconds = startedAtSeconds;
    } else {
      startTimeSeconds = createdAtSeconds ?? startedAtSeconds;
    }
  }

  const childIds = Array.isArray(raw.childConversationIds)
    ? [...new Set(raw.childConversationIds.filter(id => typeof id === 'string' && id.trim().length > 0))]
    : [];

  const rawUsage = meta?.modelUsage;
  const rawInputTokens = rawUsage ? normalizeTokenInt(rawUsage.inputTokens ?? rawUsage.rawInputTokens) : 0;
  const outputTokens = rawUsage ? normalizeTokenInt(rawUsage.outputTokens) : 0;
  const cacheWriteTokens = rawUsage ? normalizeTokenInt(rawUsage.cacheCreationInputTokens ?? rawUsage.cacheWriteTokens) : 0;
  const cachedReadTokens = rawUsage ? normalizeTokenInt(rawUsage.cacheReadTokens ?? rawUsage.cachedReadTokens) : 0;
  const reasoningTokens = rawUsage ? normalizeTokenInt(rawUsage.thinkingOutputTokens ?? rawUsage.reasoningTokens) : 0;
  const candidateTokens = rawUsage ? normalizeTokenInt(rawUsage.responseOutputTokens ?? rawUsage.candidateTokens) : 0;
  const hasUsage = rawInputTokens + outputTokens + cacheWriteTokens + cachedReadTokens > 0;

  return {
    idx: Number.isSafeInteger(raw.idx) && raw.idx >= 0 ? raw.idx : 0,
    stepType,
    status,
    createdAtSeconds,
    startedAtSeconds,
    startTimeSeconds,
    firstTokenSeconds,
    finishedGeneratingSeconds,
    completedAtSeconds,
    endTimeSeconds,
    executionId: typeof meta?.executionId === 'string' && meta.executionId ? meta.executionId : undefined,
    modelName:
      (typeof meta?.generatorModel === 'string' && meta.generatorModel.trim()) ||
      (typeof meta?.requestedModel === 'string' && meta.requestedModel.trim()) ||
      undefined,
    rawInputTokens,
    outputTokens,
    cacheWriteTokens,
    cachedReadTokens,
    reasoningTokens,
    candidateTokens,
    hasUsage,
    toolCallName,
    isSubagentStep: stepType === 85 || stepType === 127 || Boolean(toolCallName && SUBAGENT_TOOL_NAME_SET.has(toolCallName)),
    ...(childIds.length > 0 ? { childConversationIds: childIds } : {}),
  };
}

function convertRemoteGenMetadata(raw: RemoteGenMetadataRecord): ParsedGenMetadata {
  const out: ParsedGenMetadata = {};
  if (Array.isArray(raw.stepIndices) && raw.stepIndices.length > 0) {
    out.stepIndices = raw.stepIndices.filter((n): n is number => Number.isSafeInteger(n) && n >= 0);
  }
  if (typeof raw.executionId === 'string' && raw.executionId) {
    out.executionId = raw.executionId;
  }
  const usageModelEnum = normalizeModelEnum(raw.usage?.model);
  const chatModelEnum = normalizeModelEnum(raw.model);
  if (chatModelEnum ?? usageModelEnum) {
    out.modelEnum = chatModelEnum ?? usageModelEnum;
  }
  const planModelEnum = normalizeModelEnum(raw.plannerModel?.planModel);
  if (planModelEnum) out.planModelEnum = planModelEnum;
  const executionModelEnum = normalizeModelEnum(raw.plannerModel?.executionModel);
  if (executionModelEnum) out.executionModelEnum = executionModelEnum;
  if (typeof raw.responseModel === 'string' && raw.responseModel.trim()) {
    out.responseModel = raw.responseModel.trim();
  }
  if (typeof raw.modelDisplayName === 'string' && raw.modelDisplayName.trim()) {
    out.modelDisplayName = raw.modelDisplayName.trim();
  }
  const rawPlannerName =
    (typeof raw.plannerModel?.modelName === 'string' && raw.plannerModel.modelName.trim()) ||
    (typeof raw.model === 'string' && raw.model.trim()) ||
    (typeof raw.usage?.model === 'string' && raw.usage.model.trim()) ||
    '';
  if (rawPlannerName) {
    out.plannerModelName = rawPlannerName;
  }
  const createdAtSec =
    parseConnectTimestampSeconds(raw.createdAt) ??
    parseConnectTimestampSeconds(raw.chatStartMetadata?.createdAt) ??
    parseConnectTimestampSeconds(raw.chatStartMetadata?.startTime) ??
    parseConnectTimestampSeconds(raw.chatStartMetadata?.startedAt) ??
    parseConnectTimestampSeconds(raw.chatStartMetadata?.timestamp);
  if (createdAtSec !== null) out.startedAtSeconds = createdAtSec;
  const ttft = parseConnectDurationSeconds(raw.timeToFirstToken);
  if (ttft !== null) out.timeToFirstTokenSeconds = ttft;
  const stream = parseConnectDurationSeconds(raw.streamingDuration);
  if (stream !== null) out.streamingDurationSeconds = stream;
  const estUsed = normalizePositiveInt(raw.contextWindowMetadata?.estimatedTokensUsed);
  if (estUsed) out.estimatedTokensUsed = estUsed;
  const maxCtx =
    normalizePositiveInt(raw.contextWindowMetadata?.maxContextTokens) ??
    normalizePositiveInt(raw.plannerModel?.maxTokens);
  if (maxCtx) out.maxContextTokens = maxCtx;

  if (raw.usage) {
    out.usage = {
      ...(out.modelEnum ? { modelEnum: out.modelEnum } : {}),
      rawInputTokens: normalizeTokenInt(raw.usage.inputTokens ?? raw.usage.rawInputTokens),
      outputTokens: normalizeTokenInt(raw.usage.outputTokens),
      cacheWriteTokens: normalizeTokenInt(raw.usage.cacheCreationInputTokens ?? raw.usage.cacheWriteTokens),
      cachedReadTokens: normalizeTokenInt(raw.usage.cacheReadTokens ?? raw.usage.cachedReadTokens),
      reasoningTokens: normalizeTokenInt(raw.usage.thinkingOutputTokens ?? raw.usage.reasoningTokens),
      candidateTokens: normalizeTokenInt(raw.usage.responseOutputTokens ?? raw.usage.candidateTokens),
    };
  }
  return out;
}

function linkGenerationsToSteps(
  baseSteps: ParsedConversationStep[],
  genRecords: ReadonlyArray<RemoteGenMetadataRecord>,
  summaryLastModifiedSeconds: number | null,
  isChildTrajectory: boolean
): {
  genMetadata?: ParsedGenMetadata;
  extraUsageGenerations: NonNullable<ComputeHudMetricsInput['extraUsageGenerations']>;
} {
  const generations = genRecords.map(convertRemoteGenMetadata);
  const stepByIndex = new Map(baseSteps.map(step => [step.idx, step]));
  const claimedUsageStepIdxs = new Set<number>();
  const matchedGenIdxs = new Set<number>();

  const resolveCandidate15Steps = (gen: ParsedGenMetadata): ParsedConversationStep[] => {
    const fromIndices = [...new Set(gen.stepIndices ?? [])]
      .map(index => stepByIndex.get(index))
      .filter((step): step is ParsedConversationStep => step?.stepType === 15);
    if (fromIndices.length > 0) return fromIndices;
    if (gen.executionId) {
      return baseSteps.filter(step => step.stepType === 15 && step.executionId === gen.executionId);
    }
    return [];
  };

  const resolveTimestampForGen = (gen: ParsedGenMetadata): number | null => {
    for (const sIdx of gen.stepIndices ?? []) {
      const s = stepByIndex.get(sIdx);
      const ts = s?.startTimeSeconds ?? s?.createdAtSeconds ?? s?.completedAtSeconds ?? null;
      if (ts !== null && ts > 0) return ts;
    }
    if (gen.executionId) {
      const matched = baseSteps.find(s => s.executionId === gen.executionId);
      const ts = matched?.startTimeSeconds ?? matched?.createdAtSeconds ?? matched?.completedAtSeconds ?? null;
      if (ts !== null && ts > 0) return ts;
    }
    return summaryLastModifiedSeconds;
  };

  const stripTiming = (gen: ParsedGenMetadata): ParsedGenMetadata => {
    const { timeToFirstTokenSeconds: _t, streamingDurationSeconds: _s, ...rest } = gen;
    return rest;
  };

  const canAttachTiming = (gen: ParsedGenMetadata, candidateCount: number, step: ParsedConversationStep): boolean =>
    candidateCount === 1 && (!gen.executionId || !step.executionId || step.executionId === gen.executionId);

  const attachCompactionModel = (gen: ParsedGenMetadata): void => {
    if (
      !(
        gen.responseModel ||
        gen.modelDisplayName ||
        gen.plannerModelName ||
        gen.modelEnum ||
        gen.planModelEnum ||
        gen.executionModelEnum ||
        gen.maxContextTokens
      )
    ) {
      return;
    }
    const modelOnly: ParsedGenMetadata = {
      ...(gen.responseModel ? { responseModel: gen.responseModel } : {}),
      ...(gen.modelDisplayName ? { modelDisplayName: gen.modelDisplayName } : {}),
      ...(gen.plannerModelName ? { plannerModelName: gen.plannerModelName } : {}),
      ...(gen.modelEnum ? { modelEnum: gen.modelEnum } : {}),
      ...(gen.planModelEnum ? { planModelEnum: gen.planModelEnum } : {}),
      ...(gen.executionModelEnum ? { executionModelEnum: gen.executionModelEnum } : {}),
      ...(gen.maxContextTokens ? { maxContextTokens: gen.maxContextTokens } : {}),
    };
    for (const sIdx of gen.stepIndices ?? []) {
      const cpStep = stepByIndex.get(sIdx);
      if (
        cpStep &&
        cpStep.stepType === 23 &&
        !cpStep.generation &&
        (!gen.executionId || !cpStep.executionId || cpStep.executionId === gen.executionId)
      ) {
        cpStep.generation = modelOnly;
      }
    }
  };

  // Pre-populate startedAtSeconds from linked step timestamps
  generations.forEach(gen => {
    const resolvedTs = resolveTimestampForGen(gen);
    if (gen.startedAtSeconds === undefined && resolvedTs !== null) {
      gen.startedAtSeconds = resolvedTs;
    }
  });

  // Pass 1a: Exact token-tuple alignment when remote steps carry inline modelUsage
  generations.forEach((gen, genIdx) => {
    const u = gen.usage;
    if (!u) return;
    const uTotal = u.rawInputTokens + u.cachedReadTokens + u.cacheWriteTokens + u.outputTokens;
    if (uTotal <= 0) return;
    const linked = resolveCandidate15Steps(gen);
    const exactMatch = linked.find(
      step =>
        !claimedUsageStepIdxs.has(step.idx) &&
        step.hasUsage &&
        (!gen.executionId || !step.executionId || step.executionId === gen.executionId) &&
        step.rawInputTokens === u.rawInputTokens &&
        step.outputTokens === u.outputTokens &&
        step.cachedReadTokens === u.cachedReadTokens &&
        step.cacheWriteTokens === u.cacheWriteTokens
    );
    if (exactMatch) {
      if (exactMatch.reasoningTokens === 0 && u.reasoningTokens > 0) exactMatch.reasoningTokens = u.reasoningTokens;
      if (exactMatch.candidateTokens === 0 && u.candidateTokens > 0) exactMatch.candidateTokens = u.candidateTokens;
      exactMatch.generation = canAttachTiming(gen, linked.length, exactMatch) ? gen : stripTiming(gen);
      attachCompactionModel(gen);
      claimedUsageStepIdxs.add(exactMatch.idx);
      matchedGenIdxs.add(genIdx);
    }
  });

  // Pass 1b: Token-aware & retry-safe alignment for steps lacking inline modelUsage.
  // When multiple generations target the same single step (retries), pick the final successful generation
  // (preferring outputTokens > 0 and chronologically latest) for step context; earlier retries go to extraUsageGenerations.
  const singleStepCompetitors = new Map<number, number[]>();
  generations.forEach((gen, genIdx) => {
    if (matchedGenIdxs.has(genIdx) || !gen.usage) return;
    const u = gen.usage;
    const uTotal = u.rawInputTokens + u.cachedReadTokens + u.cacheWriteTokens + u.outputTokens;
    if (uTotal <= 0) return;
    const linked = resolveCandidate15Steps(gen).filter(
      step =>
        !claimedUsageStepIdxs.has(step.idx) &&
        !step.hasUsage &&
        (!gen.executionId || !step.executionId || step.executionId === gen.executionId)
    );
    if (linked.length === 1) {
      const targetIdx = linked[0]!.idx;
      const list = singleStepCompetitors.get(targetIdx) ?? [];
      list.push(genIdx);
      singleStepCompetitors.set(targetIdx, list);
    }
  });

  for (const [stepIdx, genIdxList] of singleStepCompetitors.entries()) {
    const targetStep = stepByIndex.get(stepIdx);
    if (!targetStep || claimedUsageStepIdxs.has(stepIdx)) continue;
    // Choose final attempt: prefer outputTokens > 0, then chronologically last genIdx
    let winnerGenIdx = genIdxList[genIdxList.length - 1]!;
    for (let k = genIdxList.length - 1; k >= 0; k--) {
      const candidateIdx = genIdxList[k]!;
      const candidateGen = generations[candidateIdx]!;
      if ((candidateGen.usage?.outputTokens ?? 0) > 0) {
        winnerGenIdx = candidateIdx;
        break;
      }
    }
    const gen = generations[winnerGenIdx]!;
    const u = gen.usage!;
    const linked = resolveCandidate15Steps(gen);
    targetStep.hasUsage = true;
    targetStep.rawInputTokens = u.rawInputTokens;
    targetStep.outputTokens = u.outputTokens;
    targetStep.cacheWriteTokens = u.cacheWriteTokens;
    targetStep.cachedReadTokens = u.cachedReadTokens;
    targetStep.reasoningTokens = u.reasoningTokens;
    targetStep.candidateTokens = u.candidateTokens;
    targetStep.generation = canAttachTiming(gen, linked.length, targetStep) ? gen : stripTiming(gen);
    attachCompactionModel(gen);
    claimedUsageStepIdxs.add(targetStep.idx);
    matchedGenIdxs.add(winnerGenIdx);
  }

  // Pass 1c: Remaining multi-step linked generations (prefer exact executionId + completed step)
  generations.forEach((gen, genIdx) => {
    const linked = resolveCandidate15Steps(gen);
    if (!matchedGenIdxs.has(genIdx) && gen.usage) {
      const u = gen.usage;
      const uTotal = u.rawInputTokens + u.cachedReadTokens + u.cacheWriteTokens + u.outputTokens;
      if (uTotal > 0) {
        const candidates = linked.filter(
          step =>
            !claimedUsageStepIdxs.has(step.idx) &&
            !step.hasUsage &&
            (!gen.executionId || !step.executionId || step.executionId === gen.executionId)
        );
        const targetStep =
          candidates.find(s => Boolean(gen.executionId && s.executionId === gen.executionId) && (s.status === 3 || s.status === 5)) ??
          candidates.find(s => Boolean(gen.executionId && s.executionId === gen.executionId)) ??
          candidates.find(s => s.status === 3 || s.status === 5) ??
          candidates[0];
        if (targetStep) {
          targetStep.hasUsage = true;
          targetStep.rawInputTokens = u.rawInputTokens;
          targetStep.outputTokens = u.outputTokens;
          targetStep.cacheWriteTokens = u.cacheWriteTokens;
          targetStep.cachedReadTokens = u.cachedReadTokens;
          targetStep.reasoningTokens = u.reasoningTokens;
          targetStep.candidateTokens = u.candidateTokens;
          targetStep.generation = canAttachTiming(gen, linked.length, targetStep) ? gen : stripTiming(gen);
          attachCompactionModel(gen);
          claimedUsageStepIdxs.add(targetStep.idx);
          matchedGenIdxs.add(genIdx);
          return;
        }
      }
    }
    if (
      gen.responseModel ||
      gen.modelDisplayName ||
      gen.plannerModelName ||
      gen.modelEnum ||
      gen.planModelEnum ||
      gen.executionModelEnum ||
      gen.maxContextTokens
    ) {
      const modelOnly: ParsedGenMetadata = {
        ...(gen.responseModel ? { responseModel: gen.responseModel } : {}),
        ...(gen.modelDisplayName ? { modelDisplayName: gen.modelDisplayName } : {}),
        ...(gen.plannerModelName ? { plannerModelName: gen.plannerModelName } : {}),
        ...(gen.modelEnum ? { modelEnum: gen.modelEnum } : {}),
        ...(gen.planModelEnum ? { planModelEnum: gen.planModelEnum } : {}),
        ...(gen.executionModelEnum ? { executionModelEnum: gen.executionModelEnum } : {}),
        ...(gen.maxContextTokens ? { maxContextTokens: gen.maxContextTokens } : {}),
      };
      for (const step of linked) {
        if (!step.generation && (!gen.executionId || !step.executionId || step.executionId === gen.executionId)) {
          step.generation = modelOnly;
        }
      }
      attachCompactionModel(gen);
    }
  });

  // Pass 2: leftover billed generations go to extraUsageGenerations with joined timestamps
  const extraUsageGenerations: NonNullable<ComputeHudMetricsInput['extraUsageGenerations']> = [];
  generations.forEach((gen, genIdx) => {
    if (matchedGenIdxs.has(genIdx) || !gen.usage) return;
    const u = gen.usage;
    const uTotal = u.rawInputTokens + u.cachedReadTokens + u.cacheWriteTokens + u.outputTokens;
    if (uTotal <= 0) return;
    extraUsageGenerations.push({
      generation: gen,
      isChildStep: isChildTrajectory,
      timestampSeconds: gen.startedAtSeconds ?? resolveTimestampForGen(gen),
    });
  });

  const latestModelStep = [...baseSteps].reverse().find(s => s.stepType === 15 && s.hasUsage);
  const genMetadata = latestModelStep?.generation ?? generations.at(-1);
  return { genMetadata, extraUsageGenerations };
}

export interface MapRemoteRpcToHudInputParams {
  conversationId: string;
  paneSlotId?: string;
  sessionRevision?: number;
  metricsSequence?: number;
  availability?: HudDataAvailability;
  allowDbActiveStepInference?: boolean;
  observedAt?: number | null;
  lastSuccessAt?: number | null;
  isStreaming?: boolean;
  activityPhase?: HudActivityPhase;
  isSubagentRunning?: boolean;
  runningSubagentCount?: number;
  modelId?: string;
  modelCapacity?: number;
  pricingTable?: Record<string, ApiPricingEntry>;
  summary?: RemoteTrajectorySummary | null;
  steps?: RemoteStepRecord[];
  generatorMetadata?: RemoteGenMetadataRecord[];
  executorMetadata?: ParsedExecutorMetadata | null;
  childTrajectories?: Array<{
    cascadeId: string;
    summary?: RemoteTrajectorySummary | null;
    steps: RemoteStepRecord[];
    generatorMetadata: RemoteGenMetadataRecord[];
  }>;
  failedChildCount?: number;
}

const REMOTE_RUNNING_SUMMARY_RE = /^(?:CASCADE_RUN_STATUS_)?(?:RUNNING|IN_PROGRESS|ACTIVE)$/i;
const REMOTE_NON_RUNNING_SUMMARY_RE = /^(?:CASCADE_RUN_STATUS_)?(?:IDLE|UNSPECIFIED|DONE|COMPLETED|CLEARED|ERROR|CANCELL?ED|KILLED|INTERRUPTED|WAITING|PAUSED|BLOCKED|STANDING[_ -]?BY)$/i;
const REMOTE_TRANSPARENT_STEP_TYPES = new Set([81, 98, 99, 101, 102, 104]);

function isRemoteChildTrajectoryRunning(
  summary: RemoteTrajectorySummary | null | undefined,
  childSteps: readonly ParsedConversationStep[]
): boolean {
  let terminated = false;
  if (summary?.status !== undefined && summary.status !== null) {
    const raw = String(summary.status).trim();
    if (REMOTE_NON_RUNNING_SUMMARY_RE.test(raw) || raw === '0' || raw === '1') {
      terminated = true;
    }
  }
  let explicitActive = false;
  let inspectedTail = false;
  for (let i = childSteps.length - 1; i >= 0; i--) {
    const st = childSteps[i]!;
    if (st.stepType === 14) break;
    if (st.stepType === 2 && (st.status === CORTEX_STEP_STATUS.DONE || st.status === CORTEX_STEP_STATUS.CLEARED)) {
      terminated = true;
      break;
    }
    const isWaitTool = Boolean(st.toolCallName && /^(?:default_api:)?swarm_wait$/i.test(st.toolCallName.trim()));
    if (!inspectedTail && !REMOTE_TRANSPARENT_STEP_TYPES.has(st.stepType)) {
      inspectedTail = true;
      if (
        TERMINAL_ABORTED_STEP_STATUSES.has(st.status) ||
        st.status === CORTEX_STEP_STATUS.WAITING ||
        isWaitTool
      ) {
        terminated = true;
        break;
      }
    }
    if (isWaitTool) {
      if (RUNNING_SUBAGENT_STEP_STATUSES.has(st.status) || st.status === CORTEX_STEP_STATUS.WAITING) {
        terminated = true;
        break;
      }
      continue;
    }
    if (RUNNING_SUBAGENT_STEP_STATUSES.has(st.status)) {
      explicitActive = true;
      break;
    }
  }
  if (explicitActive) return true;
  if (!terminated && summary?.status !== undefined && summary.status !== null) {
    const raw = String(summary.status).trim();
    if (REMOTE_RUNNING_SUMMARY_RE.test(raw) || raw === '2') return true;
  }
  return false;
}

/**
 * 判定远端只读子轨迹是否已处于明确终态（仅当非运行中且存在终态汇总状态或终态尾步时允许复用到期缓存）。
 */
export function isRemoteChildTrajectoryTerminal(
  summary: RemoteTrajectorySummary | null | undefined,
  rawSteps: ReadonlyArray<RemoteStepRecord>
): boolean {
  if (!summary) return false;
  const converted = rawSteps.map(convertRemoteStep);
  if (isRemoteChildTrajectoryRunning(summary, converted)) return false;
  if (summary.status !== undefined && summary.status !== null) {
    const raw = String(summary.status).trim();
    if (REMOTE_NON_RUNNING_SUMMARY_RE.test(raw) || raw === '1') {
      return true;
    }
  }
  for (let i = converted.length - 1; i >= 0; i--) {
    const st = converted[i]!;
    if (REMOTE_TRANSPARENT_STEP_TYPES.has(st.stepType)) continue;
    if (st.stepType === 2 && (st.status === CORTEX_STEP_STATUS.DONE || st.status === CORTEX_STEP_STATUS.CLEARED)) {
      return true;
    }
    return TERMINAL_ABORTED_STEP_STATUSES.has(st.status) || TERMINAL_INACTIVE_STEP_STATUSES.has(st.status);
  }
  return false;
}

/**
 * 将远端 Connect JSON RPC（Summary + Steps + GeneratorMetadata + ExecutorMetadata）映射为 buildConversationHudMetrics 标准输入。
 */
export function mapRemoteRpcToHudInput(params: MapRemoteRpcToHudInputParams): ComputeHudMetricsInput {
  const rawMainSteps = (params.steps ?? []).map(convertRemoteStep);
  const summaryLastModified = parseConnectTimestampSeconds(params.summary?.lastModifiedTime);
  const mainLinked = linkGenerationsToSteps(
    rawMainSteps,
    params.generatorMetadata ?? [],
    summaryLastModified,
    false
  );

  const mainIdLower = params.conversationId.trim().toLowerCase();
  const mainTrajLower = params.summary?.trajectoryId?.trim().toLowerCase() ?? '';
  const forkParentLower = params.summary?.forkParentCascadeId?.trim().toLowerCase();
  const forkStepCutoff = params.summary?.forkStepIndex;
  const hasForkSlice = Boolean(
    typeof forkStepCutoff === 'number' &&
      Number.isSafeInteger(forkStepCutoff) &&
      forkStepCutoff >= 0 &&
      forkStepCutoff < 10_000_000 &&
      (!forkParentLower || (forkParentLower !== mainIdLower && (!mainTrajLower || forkParentLower !== mainTrajLower)))
  );
  const mainSteps = hasForkSlice
    ? rawMainSteps.filter(s => s.idx > forkStepCutoff!)
    : rawMainSteps;

  let ownExtraUsageGenerations = mainLinked.extraUsageGenerations;
  let inheritedContextStep: ParsedConversationStep | undefined;
  let inheritedGenMetadata: ParsedGenMetadata | undefined;
  let effectiveGenMetadata = [...mainSteps].reverse().find(s => s.stepType === 15 && s.hasUsage)?.generation;

  if (hasForkSlice) {
    let hasPreForkSteps = false;
    let maxPreForkTs: number | null = null;
    for (const s of rawMainSteps) {
      if (s.idx > forkStepCutoff!) continue;
      hasPreForkSteps = true;
      for (const ts of [
        s.startTimeSeconds,
        s.createdAtSeconds,
        s.endTimeSeconds,
        s.completedAtSeconds,
        s.finishedGeneratingSeconds,
        s.generation?.startedAtSeconds,
      ]) {
        if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
          maxPreForkTs = maxPreForkTs === null ? ts : Math.max(maxPreForkTs, ts);
        }
      }
    }
    ownExtraUsageGenerations = mainLinked.extraUsageGenerations.filter(item => {
      const indices = item.generation.stepIndices;
      if (indices && indices.length > 0) {
        return indices.every(idx => idx > forkStepCutoff!);
      }
      if (!hasPreForkSteps) {
        return typeof item.timestampSeconds === 'number' && item.timestampSeconds > 0;
      }
      if (maxPreForkTs === null) return false;
      return typeof item.timestampSeconds === 'number' && item.timestampSeconds > maxPreForkTs;
    });
    if (!effectiveGenMetadata) {
      const ownGen = [...(params.generatorMetadata ?? [])]
        .map(convertRemoteGenMetadata)
        .filter(g => g.stepIndices && g.stepIndices.length > 0 && g.stepIndices.every(idx => idx > forkStepCutoff!))
        .at(-1);
      effectiveGenMetadata = ownGen;
    }
    if (!mainSteps.some(s => s.stepType === 15 && s.hasUsage)) {
      inheritedContextStep = [...rawMainSteps]
        .reverse()
        .find(s => s.idx <= forkStepCutoff! && s.stepType === 15 && s.hasUsage);
      inheritedGenMetadata = inheritedContextStep?.generation ?? mainLinked.genMetadata;
    }
  } else if (!effectiveGenMetadata) {
    effectiveGenMetadata = mainLinked.genMetadata;
  }

  const allSteps: ParsedConversationStep[] = [...mainSteps];
  const extraUsageGenerations = [...ownExtraUsageGenerations];
  let subagentSteps = 0;
  let activeChildSubagents = 0;

  for (const child of params.childTrajectories ?? []) {
    const childSteps = (child.steps ?? []).map(s => ({
      ...convertRemoteStep(s),
      isSubagentStep: true,
    }));
    const childLastMod = parseConnectTimestampSeconds(child.summary?.lastModifiedTime) ?? summaryLastModified;
    const childLinked = linkGenerationsToSteps(childSteps, child.generatorMetadata ?? [], childLastMod, true);
    allSteps.push(...childSteps);
    extraUsageGenerations.push(...childLinked.extraUsageGenerations);
    subagentSteps += Math.max(childSteps.length, Number(child.summary?.stepCount) || 0);
    if (isRemoteChildTrajectoryRunning(child.summary, childSteps)) {
      activeChildSubagents++;
    }
  }

  const effectiveRunningSubagents = Math.max(params.runningSubagentCount ?? 0, activeChildSubagents);
  const effectiveSubagentRunning = Boolean(params.isSubagentRunning || effectiveRunningSubagents > 0);

  const fallbackMetaForModel = effectiveGenMetadata ?? inheritedGenMetadata;
  const resolvedModelId =
    params.modelId ||
    fallbackMetaForModel?.responseModel ||
    fallbackMetaForModel?.modelDisplayName ||
    fallbackMetaForModel?.plannerModelName ||
    params.summary?.requestedModel;

  const isBtwTrajectory = Boolean(
    params.summary &&
      params.summary.trajectoryType !== undefined &&
      params.summary.trajectoryType !== null &&
      (params.summary.trajectoryType === 22 ||
        String(params.summary.trajectoryType).trim() === '22' ||
        String(params.summary.trajectoryType).toUpperCase().includes('SIDE_QUESTION'))
  );
  const isSubagentTrajectory = !isBtwTrajectory && !hasForkSlice && isStrictSubagentSummary(params.conversationId, params.summary);
  const ownStepCount = hasForkSlice ? mainSteps.length : (mainSteps.length || params.summary?.stepCount || 0);
  const totalStepsOverride = isSubagentTrajectory
    ? ownStepCount
    : ownStepCount + subagentSteps;

  const availability = params.availability ?? 'ready';
  const allowDbActiveStepInference =
    params.allowDbActiveStepInference ?? availability !== 'remote_stale';

  return {
    conversationId: params.conversationId,
    paneSlotId: params.paneSlotId,
    sessionRevision: params.sessionRevision,
    metricsSequence: params.metricsSequence,
    availability,
    observedAt: params.observedAt ?? Date.now(),
    lastSuccessAt: params.lastSuccessAt ?? Date.now(),
    failedChildCount: params.failedChildCount ?? 0,
    isStreaming: params.isStreaming,
    activityPhase: params.activityPhase,
    isSubagentRunning: effectiveSubagentRunning,
    runningSubagentCount: effectiveRunningSubagents,
    subagentCount: params.childTrajectories?.length ?? 0,
    subagentSteps,
    totalStepsOverride: totalStepsOverride > 0 || hasForkSlice ? totalStepsOverride : undefined,
    allowDbActiveStepInference,
    isSubagentTrajectory,
    ...(isBtwTrajectory ? { isBtwTrajectory: true } : {}),
    ...(inheritedContextStep ? { inheritedContextStep } : {}),
    ...(inheritedGenMetadata ? { inheritedGenMetadata } : {}),
    modelId: resolvedModelId,
    modelCapacity: params.modelCapacity,
    pricingTable: params.pricingTable,
    genMetadata: effectiveGenMetadata,
    executorMetadata: params.executorMetadata ?? undefined,
    extraUsageGenerations: extraUsageGenerations.length > 0 ? extraUsageGenerations : undefined,
    contextSteps: mainSteps,
    steps: allSteps,
  };
}

export function computeRemoteConversationHudMetrics(
  params: MapRemoteRpcToHudInputParams & { remoteHostLabel?: string }
): ConversationHudMetrics {
  const input = mapRemoteRpcToHudInput(params);
  const metrics = buildConversationHudMetrics(input);
  metrics.sourceKind = 'remote';
  if (params.remoteHostLabel) {
    metrics.remoteHostLabel = params.remoteHostLabel;
  }
  return metrics;
}
