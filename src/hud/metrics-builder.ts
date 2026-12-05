import { compactPercent, compactRate, formatTurnDurationCompact } from '../metric-format.js';
import { bt } from '../i18n.js';
import type {
  ComputeHudMetricsInput,
  ConversationHudMetrics,
  HudActivityPhase,
  HudDataAvailability,
} from './types.js';
import {
  DEFAULT_API_PRICES,
  isTemporalPricingEntry,
  lookupPricingEntry,
  resolveContextTierPricing,
  resolvePricingFromTable,
  calculateEstimatedUsd,
} from '../pricing.js';
import { resolveDatabaseModelFullName } from '../usage-types.js';
import {
  CORTEX_STEP_STATUS,
  ACTIVE_STEP_STATUSES,
  RUNNING_SUBAGENT_STEP_STATUSES,
  TERMINAL_ABORTED_STEP_STATUSES,
  TERMINAL_INACTIVE_STEP_STATUSES,
} from './cortex-status.js';
import {
  TRANSPARENT_HANDOFF_STEP_TYPES,
  SUBAGENT_TOOL_NAMES,
  findLastSubstantiveStep,
  isWaitingSubagentToolName,
  computeTps,
  formatCompactTokenNumber,
  formatThousandsTokens,
  formatDurationSeconds,
  formatTurnDurationCard,
  formatHudUsd,
  validSeconds,
  safeTokens,
  isStepCompleted,
} from './step-parser.js';
import { resolveContextStagesAndActiveSlot, type LiveHudContextInfo } from './context-stages.js';

const TURN_STEP_HANDOFF_GRACE_SEC = 600;

export type { ComputeHudMetricsInput };

const NON_TOOL_STEP_TYPES = new Set([0, 1, 2, 14, 15, 23, 81, 98, 99, 101, 102, 104]);


function isStepActiveNow(
  step: ComputeHudMetricsInput['steps'][number],
  isStreaming: boolean,
  allowActiveInference: boolean,
  options?: { allowWaitingStatus?: boolean }
): boolean {
  if (isStepCompleted(step)) return false;
  if (isWaitingSubagentToolName(step.toolCallName)) return false;
  const rawStatus = step.status ?? CORTEX_STEP_STATUS.DONE;
  if (TERMINAL_INACTIVE_STEP_STATUSES.has(rawStatus) || rawStatus === CORTEX_STEP_STATUS.UNSPECIFIED) return false;
  if (rawStatus === CORTEX_STEP_STATUS.WAITING) {
    return Boolean(options?.allowWaitingStatus && isStreaming);
  }
  if (ACTIVE_STEP_STATUSES.has(rawStatus)) {
    return allowActiveInference || isStreaming;
  }
  const end = step.t_end ?? step.endTimeSeconds;
  return isStreaming && end == null;
}

function mergeDurationIntervals(intervals: ReadonlyArray<readonly [number, number]>): number {
  const normalized: Array<[number, number]> = [];
  for (const [start, end] of intervals) {
    if (validSeconds(start) && validSeconds(end) && end > start) {
      normalized.push([start, end]);
    }
  }
  if (normalized.length === 0) return 0;
  normalized.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let total = 0;
  let curStart = normalized[0]![0];
  let curEnd = normalized[0]![1];
  for (let i = 1; i < normalized.length; i++) {
    const [nextStart, nextEnd] = normalized[i]!;
    if (nextStart <= curEnd) {
      if (nextEnd > curEnd) curEnd = nextEnd;
    } else {
      total += curEnd - curStart;
      curStart = nextStart;
      curEnd = nextEnd;
    }
  }
  total += curEnd - curStart;
  return total;
}

export function buildConversationHudMetrics(input: ComputeHudMetricsInput): ConversationHudMetrics {
  const steps = input.steps || [];
  const contextSteps = input.contextSteps ?? steps;
  const contextStepSet = input.contextSteps ? new Set(contextSteps) : null;
  let modelSteps = 0;
  let toolSteps = 0;
  let mainCompletedModelDuration = 0;
  let unanchoredChildModelDuration = 0;
  const mainCompletedModelIntervals: Array<readonly [number, number]> = [];
  const childCompletedModelIntervals: Array<readonly [number, number]> = [];
  const completedToolIntervals: Array<readonly [number, number]> = [];
  let timedOutputTokens = 0;
  let timedOutputSeconds = 0;
  let timedOutputCount = 0;
  let latestForegroundStepTps: { outputTps: number; formatted: string } | null = null;
  let latestAnyStepTps: { outputTps: number; formatted: string } | null = null;
  let latestForegroundStepTtft: { seconds: number; formatted: string; formattedEn: string } | null = null;
  let latestAnyStepTtft: { seconds: number; formatted: string; formattedEn: string } | null = null;
  let validTtftSum = 0;
  let validTtftCount = 0;
  const usageStepsForCost: Array<{
    step: ComputeHudMetricsInput['steps'][number];
    isChildStep: boolean;
    rawInput: number;
    cached: number;
    written: number;
    output: number;
  }> = [];
  let detectedSubagents = 0;
  let detectedRunningSubagents = 0;
  let uncachedInputTokens = 0;
  let cachedReadTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let candidateTokens = 0;
  let usageSampleCount = 0;

  for (const step of steps) {
    const stepType = step.step_type ?? step.stepType ?? 0;
    const start = step.t_start ?? step.startTimeSeconds;
    const first = step.t_first_token ?? step.firstTokenSeconds;
    const end = step.t_end ?? step.endTimeSeconds;
    const rawStatus = step.status ?? 3;
    const complete = isStepCompleted(step);
    const hasInterval = validSeconds(start) && validSeconds(end) && end > start;
    const isChildStep = Boolean(contextStepSet && !contextStepSet.has(step));
    const subagent = Boolean(step.isSubagentStep) || stepType === 127 ||
      Boolean(step.toolCallName && SUBAGENT_TOOL_NAMES.has(step.toolCallName));
    if (subagent) {
      detectedSubagents++;
    }
    if (stepType === 15) {
      modelSteps++;
      if (step.hasUsage !== false) usageSampleCount++;
      const rawInput = safeTokens(step.rawInput ?? step.rawInputTokens);
      const cached = safeTokens(step.cachedTokens ?? step.cachedReadTokens);
      const written = safeTokens(step.cacheWriteTokens);
      const output = safeTokens(step.outputTokens);
      uncachedInputTokens += rawInput;
      cachedReadTokens += cached;
      cacheWriteTokens += written;
      outputTokens += output;
      reasoningTokens += safeTokens(step.reasoningTokens);
      candidateTokens += safeTokens(step.candidateTokens);
      if (step.hasUsage !== false) {
        usageStepsForCost.push({ step, isChildStep, rawInput, cached, written, output });
      }

      const gen = step.generation;
      const rawTtft = gen?.timeToFirstTokenSeconds;
      const rawStreaming = gen?.streamingDurationSeconds;
      const duration = validSeconds(rawTtft) && validSeconds(rawStreaming) && rawTtft + rawStreaming > 0
        ? rawTtft + rawStreaming
        : hasInterval ? end! - start! : null;
      if (complete && duration !== null) {
        if (isChildStep) {
          if (validSeconds(start)) {
            childCompletedModelIntervals.push([start, start + duration]);
          } else {
            unanchoredChildModelDuration += duration;
          }
        } else {
          mainCompletedModelDuration += duration;
          if (validSeconds(start)) {
            mainCompletedModelIntervals.push([start, start + duration]);
          }
        }
        if (step.hasUsage !== false && Number.isSafeInteger(step.outputTokens) && step.outputTokens! >= 0) {
          timedOutputTokens += output;
          timedOutputSeconds += duration;
          timedOutputCount++;
          const stepTps = computeTps(duration, output);
          if (stepTps.status === 'calculated') {
            const snapshot = { outputTps: stepTps.outputTps, formatted: stepTps.formatted };
            if (!isChildStep) {
              latestForegroundStepTps = snapshot;
            }
            latestAnyStepTps = snapshot;
          }
        }
      }
      const ttft = validSeconds(rawTtft)
        ? rawTtft
        : hasInterval && validSeconds(first) && first >= start! && first <= end!
        ? first - start! : null;
      if (complete && ttft !== null) {
        validTtftSum += ttft;
        validTtftCount++;
        const ttftText = compactRate(ttft);
        const ttftSnapshot = {
          seconds: ttft,
          formatted: bt('metrics.ttft_seconds', { value: ttftText }),
          formattedEn: `${ttftText}s`,
        };
        if (!isChildStep) {
          latestForegroundStepTtft = ttftSnapshot;
        }
        latestAnyStepTtft = ttftSnapshot;
      }
    } else if (!NON_TOOL_STEP_TYPES.has(stepType)) {
      toolSteps++;
      if (hasInterval && !ACTIVE_STEP_STATUSES.has(rawStatus) && !isWaitingSubagentToolName(step.toolCallName)) {
        completedToolIntervals.push([start!, end!]);
      }
    }
  }
  if (Array.isArray(input.extraUsageGenerations) && input.extraUsageGenerations.length > 0) {
    for (const extra of input.extraUsageGenerations) {
      const u = extra?.generation?.usage;
      if (!u) continue;
      const rawInput = safeTokens(u.rawInputTokens);
      const cached = safeTokens(u.cachedReadTokens);
      const written = safeTokens(u.cacheWriteTokens);
      const output = safeTokens(u.outputTokens);
      if (rawInput + cached + written + output <= 0) continue;
      usageSampleCount++;
      uncachedInputTokens += rawInput;
      cachedReadTokens += cached;
      cacheWriteTokens += written;
      outputTokens += output;
      reasoningTokens += safeTokens(u.reasoningTokens);
      candidateTokens += safeTokens(u.candidateTokens);
      const ts = validSeconds(extra.timestampSeconds) && extra.timestampSeconds > 0
        ? extra.timestampSeconds
        : validSeconds(extra.generation.startedAtSeconds) && extra.generation.startedAtSeconds > 0
        ? extra.generation.startedAtSeconds
        : null;
      usageStepsForCost.push({
        step: {
          stepType: 15,
          hasUsage: true,
          startTimeSeconds: ts,
          rawInputTokens: rawInput,
          cachedReadTokens: cached,
          cacheWriteTokens: written,
          outputTokens: output,
          generation: extra.generation,
        },
        isChildStep: Boolean(extra.isChildStep),
        rawInput,
        cached,
        written,
        output,
      });
    }
  }
  const mainCompletedAnchoredTotal = mergeDurationIntervals(mainCompletedModelIntervals);
  const allCompletedModelIntervals = [
    ...mainCompletedModelIntervals,
    ...childCompletedModelIntervals,
  ];
  const allCompletedAnchoredTotal = mergeDurationIntervals(allCompletedModelIntervals);
  const incrementalChildAnchoredDuration = Math.max(
    0,
    allCompletedAnchoredTotal - mainCompletedAnchoredTotal
  );
  const childCompletedModelDuration = incrementalChildAnchoredDuration + unanchoredChildModelDuration;
  const modelDurationSeconds = mainCompletedModelDuration + childCompletedModelDuration;
  const toolDurationSeconds = mergeDurationIntervals(completedToolIntervals);

  const usageContextEntries: Array<{ step: ComputeHudMetricsInput['steps'][number]; prompt: number; turnIndex: number }> = [];
  const compactionContextEntries: Array<{
    step: ComputeHudMetricsInput['steps'][number];
    precedingUsageIndex: number;
    turnIndex: number;
  }> = [];
  let turns = 0;
  let compactionCount = 0;
  let lastUserStepIdx = -1;
  let lastUsageContextStepIdx = -1;
  let trailingActiveModelStep:
    | { step: ComputeHudMetricsInput['steps'][number]; turnIndex: number }
    | undefined;
  for (let i = 0; i < contextSteps.length; i++) {
    const step = contextSteps[i]!;
    const stepType = step.step_type ?? step.stepType ?? 0;
    const rawStatus = step.status ?? 3;
    if (stepType === 14) {
      turns++;
      lastUserStepIdx = i;
    }
    if (stepType === 23 && (rawStatus === 3 || rawStatus === 5)) {
      compactionCount++;
      compactionContextEntries.push({
        step,
        precedingUsageIndex: usageContextEntries.length - 1,
        turnIndex: turns,
      });
    }
    if (stepType !== 15) continue;
    const hasUsage = step.hasUsage !== false;
    const prompt = hasUsage
      ? safeTokens(step.rawInput ?? step.rawInputTokens) +
        safeTokens(step.cachedTokens ?? step.cachedReadTokens) +
        safeTokens(step.cacheWriteTokens)
      : 0;
    const estCtx = safeTokens(step.generation?.estimatedTokensUsed);
    const effectivePrompt = prompt > 0 ? prompt : estCtx;
    const outputTok = hasUsage ? safeTokens(step.outputTokens) : 0;
    if (effectivePrompt > 0 || (step.hasUsage === true && outputTok > 0)) {
      usageContextEntries.push({ step, prompt: effectivePrompt, turnIndex: turns });
      lastUsageContextStepIdx = i;
      trailingActiveModelStep = undefined;
    } else if (
      i > lastUsageContextStepIdx &&
      !isStepCompleted(step) &&
      !TERMINAL_INACTIVE_STEP_STATUSES.has(rawStatus) &&
      rawStatus !== 5
    ) {
      trailingActiveModelStep = { step, turnIndex: turns };
    }
  }
  const latestTurnSteps = lastUserStepIdx >= 0 ? contextSteps.slice(lastUserStepIdx + 1) : contextSteps;
  const latestTurnLastSub = findLastSubstantiveStep(latestTurnSteps);
  const latestTurnLastSubType = latestTurnLastSub
    ? (latestTurnLastSub.step_type ?? latestTurnLastSub.stepType ?? 0)
    : 0;
  const latestTurnLastSubStatus = latestTurnLastSub?.status ?? 3;
  const isLatestTurnAborted =
    Boolean(latestTurnLastSub) &&
    TERMINAL_ABORTED_STEP_STATUSES.has(latestTurnLastSubStatus);
  const isLatestTurnClosed =
    Boolean(latestTurnLastSub) &&
    latestTurnLastSubType === 2 &&
    (latestTurnLastSubStatus === 3 || latestTurnLastSubStatus === 5);
  const hasActiveNonTerminalStepInLatestTurn = latestTurnSteps.some((step) => {
    const st = step.step_type ?? step.stepType ?? 0;
    if (TRANSPARENT_HANDOFF_STEP_TYPES.has(st)) return false;
    if (isWaitingSubagentToolName(step.toolCallName)) return false;
    const rawStatus = step.status ?? 3;
    return (
      RUNNING_SUBAGENT_STEP_STATUSES.has(rawStatus) &&
      !isStepCompleted(step) &&
      !TERMINAL_INACTIVE_STEP_STATUSES.has(rawStatus) &&
      rawStatus !== 5
    );
  });
  const liveContext: LiveHudContextInfo = {
    latestSessionTurn: turns,
    trailingActiveModelStep,
    latestTurnRunning:
      isLatestTurnAborted || isLatestTurnClosed
        ? false
        : Boolean(input.isStreaming || trailingActiveModelStep || hasActiveNonTerminalStepInLatestTurn),
  };
  let effectiveUsageContextEntries = usageContextEntries;
  let effectiveContextInput = input;
  if (usageContextEntries.length === 0 && input.inheritedContextStep) {
    const inh = input.inheritedContextStep;
    const inhWithGen =
      inh.generation || !input.inheritedGenMetadata
        ? inh
        : { ...inh, generation: input.inheritedGenMetadata };
    const inhPrompt =
      safeTokens(inhWithGen.rawInput ?? inhWithGen.rawInputTokens) +
      safeTokens(inhWithGen.cachedTokens ?? inhWithGen.cachedReadTokens) +
      safeTokens(inhWithGen.cacheWriteTokens);
    const inhEstCtx = safeTokens(
      inhWithGen.generation?.estimatedTokensUsed ?? input.inheritedGenMetadata?.estimatedTokensUsed
    );
    const inhEffectivePrompt = inhPrompt > 0 ? inhPrompt : inhEstCtx;
    const inhOutputTok = safeTokens(inhWithGen.outputTokens);
    if (inhEffectivePrompt > 0 || (inhWithGen.hasUsage === true && inhOutputTok > 0)) {
      effectiveUsageContextEntries = [{ step: inhWithGen, prompt: inhEffectivePrompt, turnIndex: 0 }];
    }
    if (!input.genMetadata && input.inheritedGenMetadata) {
      effectiveContextInput = { ...input, genMetadata: input.inheritedGenMetadata };
    }
  }
  const {
    latestStep,
    latestUsageStep,
    sessionPeakContextTokens,
    activeStage,
    hasExplicitModelEvidence,
    isMultiModel,
    isOrchestrator,
    modelStages,
    defaultFallbackModel: stageFallbackModel,
  } = resolveContextStagesAndActiveSlot(
    effectiveUsageContextEntries,
    effectiveContextInput,
    compactionContextEntries,
    liveContext
  );
  const activeModelCompactionCount = activeStage.compactionCount ?? 0;
  const peakContextTokens = activeStage.peakContextTokens;
  const capacityTokens = activeStage.capacityTokens;
  const capacityTokensCompact = activeStage.capacityTokensCompact;
  const capacitySource = activeStage.capacitySource;
  const hasExplicitDbCapacity = !activeStage.isFallbackCapacity;
  const latestHasUsage = latestStep?.hasUsage !== false;
  const stepCached = latestHasUsage ? safeTokens(latestStep?.cachedTokens ?? latestStep?.cachedReadTokens) : 0;
  const stepUncached = latestHasUsage
    ? safeTokens(latestStep?.rawInput ?? latestStep?.rawInputTokens) + safeTokens(latestStep?.cacheWriteTokens)
    : 0;
  const rawPromptTokens = stepCached + stepUncached;
  const fallbackEstimatedTokens =
    rawPromptTokens === 0 ? safeTokens(latestStep?.generation?.estimatedTokensUsed) : 0;
  const effectiveStepUncached = rawPromptTokens > 0 ? stepUncached : fallbackEstimatedTokens;
  const usedTokens = stepCached + effectiveStepUncached;
  const usedRatio = capacityTokens > 0 ? usedTokens / capacityTokens : 0;
  const hasObservedStepPrompt = latestHasUsage && rawPromptTokens > 0;
  const stepCacheRatio: number | null = hasObservedStepPrompt ? stepCached / rawPromptTokens : null;
  const denominator = Math.max(capacityTokens, usedTokens, 1);
  const cachedBarRatio = stepCached / denominator * 100;
  const uncachedBarRatio = effectiveStepUncached / denominator * 100;
  const latestOutput = latestHasUsage ? safeTokens(latestStep?.outputTokens) : 0;
  let latestActiveForegroundKind: 'model' | 'tool' | null = null;
  const lastCtx = findLastSubstantiveStep(contextSteps);
  const lastCtxType = lastCtx ? (lastCtx.step_type ?? lastCtx.stepType ?? 0) : 0;
  const lastCtxStatus = lastCtx?.status ?? CORTEX_STEP_STATUS.DONE;
  const lastTurnAborted = Boolean(!input.isStreaming && lastCtx && lastCtxType !== 14 && TERMINAL_ABORTED_STEP_STATUSES.has(lastCtxStatus));
  if (input.allowDbActiveStepInference !== false && !lastTurnAborted) {
    let turnFinished = false;
    for (let index = contextSteps.length - 1; index >= 0; index--) {
      const candidate = contextSteps[index]!;
      const candidateType = candidate.step_type ?? candidate.stepType ?? 0;
      if (candidateType === 14) break;
      if (candidateType === 2 && (candidate.status ?? 3) === 3) {
        turnFinished = true;
        break;
      }
      const candidateStatus = candidate.status ?? 3;
      if (!ACTIVE_STEP_STATUSES.has(candidateStatus)) continue;
      const isCandidateSubagent =
        !isWaitingSubagentToolName(candidate.toolCallName) &&
        (Boolean(candidate.isSubagentStep) ||
          candidateType === 127 ||
          Boolean(candidate.toolCallName && SUBAGENT_TOOL_NAMES.has(candidate.toolCallName)));
      if (
        isCandidateSubagent &&
        !turnFinished &&
        RUNNING_SUBAGENT_STEP_STATUSES.has(candidateStatus)
      ) {
        detectedRunningSubagents++;
      }
      if (
        input.allowDbActiveStepInference &&
        latestActiveForegroundKind === null &&
        candidateStatus !== 9 &&
        !isWaitingSubagentToolName(candidate.toolCallName)
      ) {
        if (candidateType === 15) {
          latestActiveForegroundKind = 'model';
        } else if (!NON_TOOL_STEP_TYPES.has(candidateType)) {
          latestActiveForegroundKind = 'tool';
        }
      }
    }
  }
  const runningSubagentCount = Math.max(
    input.runningSubagentCount ?? 0, detectedRunningSubagents, input.isSubagentRunning ? 1 : 0
  );
  const isSubagentRunning = Boolean(input.isSubagentRunning || runningSubagentCount > 0);
  const dbForegroundActive = input.allowDbActiveStepInference === true && latestActiveForegroundKind !== null;
  const isStreaming = Boolean(input.isStreaming || isSubagentRunning || dbForegroundActive);
  // 小圆点活动阶段默认绑定当前分栏前台流式状态（input.isStreaming）；
  // 独立子智能体轨迹分栏因宿主 DOM 常无内部停止按钮，允许由底层数据库实锤的前台活跃步骤驱动状态圆点。
  let activityPhase: HudActivityPhase = 'idle';
  if (input.isStreaming || (input.isSubagentTrajectory === true && dbForegroundActive)) {
    if (input.activityPhase === 'executing' || latestActiveForegroundKind === 'tool') {
      activityPhase = 'executing';
    } else {
      activityPhase = 'generating';
    }
  }
  const tpsInfo = computeTps(timedOutputSeconds, timedOutputTokens);
  const outputTpsPending = timedOutputCount === 0 && isStreaming;
  const outputTpsFormatted = timedOutputCount > 0 ? tpsInfo.formatted : isStreaming ? bt('metrics.calculating') : '—';
  const latestStepTpsInfo = timedOutputCount > 0 ? (latestForegroundStepTps ?? latestAnyStepTps) : null;
  const latestStepTtftInfo = validTtftCount > 0 ? (latestForegroundStepTtft ?? latestAnyStepTtft) : null;
  const averageTtftSeconds = validTtftCount > 0 ? validTtftSum / validTtftCount : 0;
  const totalTokens = uncachedInputTokens + cachedReadTokens + cacheWriteTokens + outputTokens;
  const inputTokens = uncachedInputTokens + cachedReadTokens + cacheWriteTokens;
  const cacheHitRate = inputTokens > 0 ? cachedReadTokens / inputTokens : 0;
  const availability: HudDataAvailability = input.availability ?? 'ready';
  const isFrozenSnapshot = availability === 'cached' || availability === 'remote_stale';
  const nowMs = Date.now();
  const observedAt = input.observedAt !== undefined ? input.observedAt : (availability === 'unavailable' ? null : nowMs);
  const lastSuccessAt = input.lastSuccessAt !== undefined ? input.lastSuccessAt : observedAt;
  const referenceNowMs =
    isFrozenSnapshot && typeof lastSuccessAt === 'number' && Number.isFinite(lastSuccessAt)
      ? lastSuccessAt
      : nowMs;
  const pricingTable = input.pricingTable ?? DEFAULT_API_PRICES;
  let estimatedCostUsd = 0;
  let cacheSavedUsd = 0;
  let pricedUsageSteps = 0;
  let unpricedUsageSteps = 0;
  const defaultFallbackModel =
    (typeof stageFallbackModel === 'string' && stageFallbackModel.trim()) ||
    (typeof input.modelId === 'string' && input.modelId.trim()) ||
    '';
  const defaultPriceTsSeconds = Math.floor(referenceNowMs / 1000);
  const resolveExplicitStepModel = (step: ComputeHudMetricsInput['steps'][number]): string => {
    const resolvedStepGenModel =
      step.generation && (step.generation.responseModel || step.generation.modelDisplayName || step.generation.modelEnum)
        ? resolveDatabaseModelFullName(
            step.generation.responseModel,
            step.generation.modelDisplayName,
            step.generation.modelEnum ?? null
          )
        : '';
    return (
      (resolvedStepGenModel &&
      resolvedStepGenModel !== '未知模型' &&
      resolvedStepGenModel !== 'Unknown Model' &&
      resolvedStepGenModel !== bt('usage.unknown_model')
        ? resolvedStepGenModel
        : '') ||
      step.generation?.plannerModelName ||
      step.modelName ||
      ''
    );
  };
  let firstExplicitMainStepModel = '';
  for (const candidate of usageStepsForCost) {
    if (candidate.isChildStep) continue;
    const explicit = resolveExplicitStepModel(candidate.step);
    if (explicit) {
      firstExplicitMainStepModel = explicit;
      break;
    }
  }
  let lastExplicitMainStepModel = '';
  const pricingLookupMemo = new Map<string, ReturnType<typeof lookupPricingEntry>>();
  const resolvedPriceMemo = new Map<string, ReturnType<typeof resolvePricingFromTable>>();
  for (const item of usageStepsForCost) {
    const step = item.step;
    const explicitStepModel = resolveExplicitStepModel(step);
    if (!item.isChildStep && explicitStepModel) {
      lastExplicitMainStepModel = explicitStepModel;
    }
    const isLiveLatestStep = Boolean(
      input.isStreaming && latestUsageStep && step === latestUsageStep && !isStepCompleted(step)
    );
    const contextualMainFallback = isLiveLatestStep
      ? defaultFallbackModel
      : lastExplicitMainStepModel || firstExplicitMainStepModel || defaultFallbackModel;
    const stepModel =
      explicitStepModel ||
      (item.isChildStep ? '' : contextualMainFallback);
    const stepTs =
      validSeconds(step.t_start) && step.t_start > 0
        ? step.t_start
        : validSeconds(step.startTimeSeconds) && step.startTimeSeconds > 0
          ? step.startTimeSeconds
          : validSeconds(step.createdAtSeconds) && step.createdAtSeconds > 0
            ? step.createdAtSeconds
            : validSeconds(step.t_end) && step.t_end > 0
              ? step.t_end
              : validSeconds(step.endTimeSeconds) && step.endTimeSeconds > 0
                ? step.endTimeSeconds
                : validSeconds(step.completedAtSeconds) && step.completedAtSeconds > 0
                  ? step.completedAtSeconds
                  : undefined;
    let rawPricingEntry: ReturnType<typeof lookupPricingEntry> = null;
    if (stepModel) {
      if (pricingLookupMemo.has(stepModel)) {
        rawPricingEntry = pricingLookupMemo.get(stepModel) ?? null;
      } else {
        rawPricingEntry = lookupPricingEntry(pricingTable, stepModel);
        pricingLookupMemo.set(stepModel, rawPricingEntry);
      }
    }
    let price: ReturnType<typeof resolvePricingFromTable> = null;
    if (stepModel && rawPricingEntry) {
      const isTemporal = isTemporalPricingEntry(rawPricingEntry.entry);
      if (stepTs || !isTemporal) {
        const effectiveTs = stepTs ?? defaultPriceTsSeconds;
        // 静态定价按模型名直接缓存；时序定价按天桶缓存（价格表生效边界为日期粒度），并在跨界日精准回退
        const memoKey = isTemporal
          ? `${stepModel}@${Math.floor(effectiveTs / 86_400)}:${effectiveTs}`
          : `${stepModel}@static`;
        if (resolvedPriceMemo.has(memoKey)) {
          price = resolvedPriceMemo.get(memoKey) ?? null;
        } else {
          price = resolvePricingFromTable(pricingTable, stepModel, effectiveTs);
          resolvedPriceMemo.set(memoKey, price);
        }
      }
    }
    const effectivePrice = price
      ? resolveContextTierPricing(price, item.rawInput + item.cached + item.written)
      : null;
    if (!effectivePrice || (item.written > 0 && !Number.isFinite(effectivePrice.cacheWrite))) {
      if (item.rawInput + item.cached + item.written + item.output > 0) {
        unpricedUsageSteps++;
      }
      continue;
    }
    try {
      estimatedCostUsd += calculateEstimatedUsd(item.rawInput, item.output, item.cached, effectivePrice, item.written);
      const unitSaved = Math.max(0, effectivePrice.input - effectivePrice.cached);
      if (item.cached > 0 && unitSaved > 0) {
        cacheSavedUsd += (item.cached * unitSaved) / 1_000_000;
      }
      pricedUsageSteps++;
    } catch {
      unpricedUsageSteps++;
    }
  }
  estimatedCostUsd = Math.round(estimatedCostUsd * 1e8) / 1e8;
  cacheSavedUsd = Math.round(cacheSavedUsd * 1e8) / 1e8;
  const resolvedModelId = !hasExplicitModelEvidence ? 'unknown' : activeStage.modelId;
  const resolvedModelDisplayName =
    !hasExplicitModelEvidence
      ? '—'
      : activeStage.modelDisplayName;

  // 计算本轮起步点与当轮耗时 (Turn Duration)
  let lastTurnStartIndex = -1;
  for (let index = contextSteps.length - 1; index >= 0; index--) {
    const candidate = contextSteps[index]!;
    const candidateType = candidate.step_type ?? candidate.stepType ?? 0;
    if (candidateType === 14) {
      lastTurnStartIndex = index;
      break;
    }
  }

  const turnSteps = lastTurnStartIndex >= 0 ? contextSteps.slice(lastTurnStartIndex) : contextSteps;
  const turnModelIntervals: Array<readonly [number, number]> = [];
  const turnToolIntervals: Array<readonly [number, number]> = [];
  const turnChildIntervals: Array<readonly [number, number]> = [];
  let unanchoredTurnModelDuration = 0;
  let currentTurnTimedOutputTokens = 0;
  let currentTurnTimedOutputSeconds = 0;
  let currentTurnTimedSamples = 0;
  let turnWallStart: number | null = null;
  let turnCompletedEnd: number | null = null;
  let hasActiveStepInTurn = false;
  let hasSubagentStepInTurn = false;
  const nowSeconds = referenceNowMs / 1000;
  const allowActiveInference = !isFrozenSnapshot && input.allowDbActiveStepInference !== false;
  const lastTurnStep = findLastSubstantiveStep(turnSteps);
  const lastTurnStepAborted =
    lastTurnStep !== undefined &&
    TERMINAL_ABORTED_STEP_STATUSES.has(lastTurnStep.status ?? CORTEX_STEP_STATUS.DONE);
  const lastTurnStepAbortedMissingEnd =
    lastTurnStepAborted &&
    !validSeconds(
      lastTurnStep!.t_end ??
        lastTurnStep!.endTimeSeconds ??
        lastTurnStep!.completedAtSeconds ??
        lastTurnStep!.finishedGeneratingSeconds
    );
  const allowForegroundActiveInTurn = allowActiveInference && !(!input.isStreaming && lastTurnStepAborted);

  const trackWallStart = (ts: number | null | undefined) => {
    if (validSeconds(ts)) {
      turnWallStart = turnWallStart === null ? ts : Math.min(turnWallStart, ts);
    }
  };
  const trackWallEnd = (ts: number | null | undefined) => {
    if (validSeconds(ts)) {
      turnCompletedEnd = turnCompletedEnd === null ? ts : Math.max(turnCompletedEnd, ts);
    }
  };

  for (const step of turnSteps) {
    const stepType = step.step_type ?? step.stepType ?? 0;
    const stepStart = step.t_start ?? step.startTimeSeconds ?? step.createdAtSeconds;
    trackWallStart(stepStart);
    if (stepType === 14) continue;
    const start = step.t_start ?? step.startTimeSeconds;
    const end = step.t_end ?? step.endTimeSeconds;
    const rawStatus = step.status ?? 3;
    if (
      Boolean(step.isSubagentStep) ||
      stepType === 127 ||
      Boolean(step.toolCallName && SUBAGENT_TOOL_NAMES.has(step.toolCallName)) ||
      (step.childConversationIds && step.childConversationIds.length > 0)
    ) {
      hasSubagentStepInTurn = true;
    }
    const complete = isStepCompleted(step);
    const activeNow =
      !isFrozenSnapshot &&
      isStepActiveNow(step, isStreaming, allowForegroundActiveInTurn, {
        allowWaitingStatus: Boolean(input.isStreaming),
      });
    const hasInterval = validSeconds(start) && validSeconds(end) && end > start;
    if (complete) {
      trackWallEnd(end ?? step.finishedGeneratingSeconds ?? step.completedAtSeconds ?? start);
    } else if (activeNow) {
      hasActiveStepInTurn = true;
    } else if (TERMINAL_ABORTED_STEP_STATUSES.has(rawStatus)) {
      const terminalEndedTs = end ?? step.completedAtSeconds ?? step.finishedGeneratingSeconds;
      if (validSeconds(terminalEndedTs) && (!validSeconds(start) || terminalEndedTs >= start)) {
        trackWallEnd(terminalEndedTs);
      }
    }

    if (stepType === 15) {
      const gen = step.generation;
      const rawTtft = gen?.timeToFirstTokenSeconds;
      const rawStreaming = gen?.streamingDurationSeconds;
      const duration = validSeconds(rawTtft) && validSeconds(rawStreaming) && rawTtft + rawStreaming > 0
        ? rawTtft + rawStreaming
        : hasInterval ? end! - start! : null;
      if (complete && duration !== null) {
        if (validSeconds(start)) {
          turnModelIntervals.push([start, start + duration]);
        } else {
          unanchoredTurnModelDuration += duration;
        }
        if (step.hasUsage !== false && Number.isSafeInteger(step.outputTokens) && step.outputTokens! >= 0) {
          currentTurnTimedOutputTokens += safeTokens(step.outputTokens);
          currentTurnTimedOutputSeconds += duration;
          currentTurnTimedSamples++;
        }
      } else if (validSeconds(start) && activeNow) {
        turnModelIntervals.push([start, Math.max(start, nowSeconds)]);
      }
    } else if (!NON_TOOL_STEP_TYPES.has(stepType)) {
      if (!isWaitingSubagentToolName(step.toolCallName)) {
        if (hasInterval && !ACTIVE_STEP_STATUSES.has(rawStatus)) {
          turnToolIntervals.push([start!, end!]);
        } else if (validSeconds(start) && activeNow) {
          turnToolIntervals.push([start, Math.max(start, nowSeconds)]);
        }
      }
    }
  }

  let prevTurnBoundarySeconds: number | null = null;
  if (lastTurnStartIndex > 0) {
    for (let index = lastTurnStartIndex - 1; index >= 0; index--) {
      const prev = contextSteps[index]!;
      const prevEnd =
        prev.t_end ??
        prev.endTimeSeconds ??
        prev.finishedGeneratingSeconds ??
        prev.completedAtSeconds ??
        prev.t_start ??
        prev.startTimeSeconds ??
        prev.createdAtSeconds;
      if (validSeconds(prevEnd)) {
        prevTurnBoundarySeconds =
          prevTurnBoundarySeconds === null ? prevEnd : Math.max(prevTurnBoundarySeconds, prevEnd);
      }
    }
  }
  // HR-14: 与 contextStepSet 契约一致，避免强假设 contextSteps 必为 steps 连续前缀
  const childStepsAll = contextStepSet ? steps.filter((s) => !contextStepSet.has(s)) : [];
  // HR-05: 跨轮仍在运行或跨界完工的子步骤必须纳入本轮重叠区间，并按本轮起点夹紧防历史时间倒灌
  const mainTurnWallStart = turnWallStart;
  const childStepsInTurn = childStepsAll.filter((step) => {
    const start = step.t_start ?? step.startTimeSeconds ?? step.createdAtSeconds;
    const end = step.t_end ?? step.endTimeSeconds ?? step.finishedGeneratingSeconds ?? step.completedAtSeconds;
    const activeChildNow =
      !isFrozenSnapshot && isStepActiveNow(step, isStreaming, allowActiveInference);
    if (mainTurnWallStart !== null) {
      if (activeChildNow) return true;
      if (validSeconds(end) && end >= mainTurnWallStart - 1) return true;
      if (validSeconds(start) && start >= mainTurnWallStart - 1) return true;
      return false;
    }
    if (prevTurnBoundarySeconds !== null) {
      if (!hasSubagentStepInTurn && !activeChildNow) {
        return false;
      }
      if (activeChildNow) return true;
      if (validSeconds(end) && end >= prevTurnBoundarySeconds) return true;
      if (validSeconds(start) && start >= prevTurnBoundarySeconds) return true;
      return false;
    }
    return isSubagentRunning || activeChildNow;
  });
  for (const childStep of childStepsInTurn) {
    const stepType = childStep.step_type ?? childStep.stepType ?? 0;
    const rawStatus = childStep.status ?? 3;
    const start = childStep.t_start ?? childStep.startTimeSeconds ?? childStep.createdAtSeconds;
    const end = childStep.t_end ?? childStep.endTimeSeconds ?? childStep.finishedGeneratingSeconds ?? childStep.completedAtSeconds;
    const rawStart = childStep.t_start ?? childStep.startTimeSeconds;
    const rawEnd = childStep.t_end ?? childStep.endTimeSeconds;
    const hasInterval = validSeconds(rawStart) && validSeconds(rawEnd) && rawEnd > rawStart;
    const isWaitingTool = isWaitingSubagentToolName(childStep.toolCallName);
    if (mainTurnWallStart === null || (validSeconds(start) && start >= mainTurnWallStart)) {
      trackWallStart(start);
    }
    if (!isFrozenSnapshot && stepType !== 14 && isStepActiveNow(childStep, isStreaming, allowActiveInference)) {
      hasActiveStepInTurn = true;
      if (validSeconds(rawStart)) {
        const clampedStart = mainTurnWallStart !== null ? Math.max(rawStart, mainTurnWallStart) : rawStart;
        const activeInterval: readonly [number, number] = [clampedStart, Math.max(clampedStart, nowSeconds)];
        if (stepType === 15) {
          turnChildIntervals.push(activeInterval);
          turnModelIntervals.push(activeInterval);
        } else if (!NON_TOOL_STEP_TYPES.has(stepType)) {
          if (!isWaitingTool) {
            turnChildIntervals.push(activeInterval);
            turnToolIntervals.push(activeInterval);
          }
        } else {
          turnChildIntervals.push(activeInterval);
        }
      }
    } else if (stepType !== 14) {
      const childCompleted =
        stepType === 15
          ? isStepCompleted(childStep)
          : !TERMINAL_ABORTED_STEP_STATUSES.has(rawStatus) && (rawStatus === 3 || rawStatus === 5 || !ACTIVE_STEP_STATUSES.has(rawStatus));
      if (childCompleted) {
        if (!isWaitingTool) {
          trackWallEnd(end ?? start);
        }
        if (stepType === 15) {
          const gen = childStep.generation;
          const rawTtft = gen?.timeToFirstTokenSeconds;
          const rawStreaming = gen?.streamingDurationSeconds;
          const duration = validSeconds(rawTtft) && validSeconds(rawStreaming) && rawTtft + rawStreaming > 0
            ? rawTtft + rawStreaming
            : hasInterval ? rawEnd! - rawStart! : null;
          if (duration !== null) {
            if (validSeconds(rawStart)) {
              const modelEnd = rawStart + duration;
              const clampedStart = mainTurnWallStart !== null ? Math.max(rawStart, mainTurnWallStart) : rawStart;
              if (modelEnd > clampedStart) {
                const modelInterval: readonly [number, number] = [clampedStart, modelEnd];
                turnModelIntervals.push(modelInterval);
                turnChildIntervals.push(modelInterval);
              }
            } else {
              unanchoredTurnModelDuration += duration;
            }
          } else if (hasInterval) {
            const clampedStart = mainTurnWallStart !== null ? Math.max(rawStart!, mainTurnWallStart) : rawStart!;
            if (rawEnd! > clampedStart) {
              turnChildIntervals.push([clampedStart, rawEnd!]);
            }
          }
        } else if (hasInterval && !isWaitingTool) {
          const clampedStart = mainTurnWallStart !== null ? Math.max(rawStart!, mainTurnWallStart) : rawStart!;
          if (rawEnd! > clampedStart) {
            const toolInterval: readonly [number, number] = [clampedStart, rawEnd!];
            turnChildIntervals.push(toolInterval);
            if (!NON_TOOL_STEP_TYPES.has(stepType)) {
              turnToolIntervals.push(toolInterval);
            }
          }
        }
      } else if (TERMINAL_ABORTED_STEP_STATUSES.has(rawStatus)) {
        const terminalEndedTs =
          rawEnd ?? childStep.completedAtSeconds ?? childStep.finishedGeneratingSeconds;
        if (validSeconds(terminalEndedTs) && (!validSeconds(start) || terminalEndedTs >= start)) {
          trackWallEnd(terminalEndedTs);
        }
      }
    }
  }

  // 统计当前会话真实活跃步（主对话本轮 + 全量子步骤，确保跨轮运行中的子智能体实时耗时不冻结，并保持原始起点做精确并集去重）
  const activeModelIntervals: Array<readonly [number, number]> = [];
  const activeToolIntervals: Array<readonly [number, number]> = [];
  let activeModelStepCount = 0;
  let activeToolStepCount = 0;
  if (!isFrozenSnapshot) {
    for (const step of turnSteps) {
      const stepType = step.step_type ?? step.stepType ?? 0;
      if (stepType === 14) continue;
      const start = step.t_start ?? step.startTimeSeconds;
      if (!validSeconds(start)) continue;
      if (!isStepActiveNow(step, isStreaming, allowForegroundActiveInTurn)) continue;
      const interval: readonly [number, number] = [start, Math.max(start, nowSeconds)];
      if (stepType === 15) {
        activeModelIntervals.push(interval);
        activeModelStepCount++;
      } else if (!NON_TOOL_STEP_TYPES.has(stepType) && !isWaitingSubagentToolName(step.toolCallName)) {
        activeToolIntervals.push(interval);
        activeToolStepCount++;
      }
    }
    for (const step of childStepsAll) {
      const stepType = step.step_type ?? step.stepType ?? 0;
      if (stepType === 14) continue;
      const start = step.t_start ?? step.startTimeSeconds;
      if (!validSeconds(start)) continue;
      if (!isStepActiveNow(step, isStreaming, allowActiveInference)) continue;
      const interval: readonly [number, number] = [start, Math.max(start, nowSeconds)];
      if (stepType === 15) {
        activeModelIntervals.push(interval);
        activeModelStepCount++;
      } else if (!NON_TOOL_STEP_TYPES.has(stepType) && !isWaitingSubagentToolName(step.toolCallName)) {
        activeToolIntervals.push(interval);
        activeToolStepCount++;
      }
    }
  }
  const inFlightModelDurationSeconds =
    activeModelIntervals.length === 0
      ? 0
      : Math.max(
          0,
          mergeDurationIntervals([...allCompletedModelIntervals, ...activeModelIntervals]) -
            allCompletedAnchoredTotal
        );
  const inFlightToolDurationSeconds =
    activeToolIntervals.length === 0
      ? 0
      : Math.max(
          0,
          mergeDurationIntervals([...completedToolIntervals, ...activeToolIntervals]) -
            toolDurationSeconds
        );

  const currentTurnModelDurationSeconds =
    mergeDurationIntervals(turnModelIntervals) + unanchoredTurnModelDuration;
  const currentTurnToolDurationSeconds = mergeDurationIntervals(turnToolIntervals);
  const hasSubagentInTurn = Boolean(isSubagentRunning || hasSubagentStepInTurn || childStepsInTurn.length > 0);
  const mergedTurnDuration =
    mergeDurationIntervals([...turnModelIntervals, ...turnToolIntervals, ...turnChildIntervals]) +
    unanchoredTurnModelDuration;
  let currentTurnDurationSeconds = mergedTurnDuration;
  // 本轮用时按挂钟时间展示：覆盖上下文压缩、步骤间调度/排队等不属于任何步骤区间的空档；
  // 仅在能定位到本轮起点（存在用户输入步）或独立子智能体轨迹中启用，避免把轮次之间的空闲时间算入。
  if ((hasSubagentInTurn || input.isSubagentTrajectory === true || lastTurnStartIndex >= 0) && turnWallStart !== null) {
    const completedWallSpan = turnCompletedEnd !== null && turnCompletedEnd > turnWallStart
      ? turnCompletedEnd - turnWallStart
      : 0;
    const lastTurnStepType = lastTurnStep ? (lastTurnStep.step_type ?? lastTurnStep.stepType ?? 0) : 0;
    const lastTurnStepStatus = lastTurnStep?.status ?? 3;
    const lastTurnExplicitlyClosed =
      lastTurnStep !== undefined &&
      lastTurnStepType === 2 &&
      (lastTurnStepStatus === 3 || lastTurnStepStatus === 5);
    const lastTurnStepStaleCompleted =
      lastTurnStep !== undefined &&
      lastTurnStepType !== 14 &&
      isStepCompleted(lastTurnStep) &&
      turnCompletedEnd !== null &&
      nowSeconds - turnCompletedEnd > TURN_STEP_HANDOFF_GRACE_SEC;
    // 前台流式中但末步已被中止/取消、轮次已明确收尾 (stepType=2)，或上轮末步已完结且超出步间交接宽限期 (600s) 时，
    // 视为上轮已终止，不再因前端瞬时 isStreaming 信号或新轮未落盘而把跨轮空闲时间外推累加到上轮用时；
    // 主库处于错误回退缓存态 (cached) 或远端离线缓存态 (remote_stale) 时快照已冻结，不再把旧轮起始时间外推到当前时刻。
    const wallClockRunning =
      !isFrozenSnapshot &&
      (isSubagentRunning ||
        hasActiveStepInTurn ||
        (isStreaming &&
          !lastTurnStepAborted &&
          !lastTurnExplicitlyClosed &&
          !lastTurnStepStaleCompleted));
    if (wallClockRunning) {
      currentTurnDurationSeconds = Math.max(mergedTurnDuration, nowSeconds - turnWallStart, completedWallSpan);
    } else if (completedWallSpan > 0) {
      currentTurnDurationSeconds = Math.max(mergedTurnDuration, completedWallSpan);
    }
  }
  const hasTurnDuration = turns > 0 || (turnSteps.length > 0 && currentTurnDurationSeconds > 0) || isStreaming;
  const currentTurnDurationFormatted = hasTurnDuration
    ? formatTurnDurationCard(currentTurnDurationSeconds, 'zh')
    : '—';
  const currentTurnDurationFormattedEn = hasTurnDuration
    ? formatTurnDurationCard(currentTurnDurationSeconds, 'en')
    : '—';
  const currentTurnTpsInfo = computeTps(currentTurnTimedOutputSeconds, currentTurnTimedOutputTokens);
  const currentTurnOutputTpsPending = currentTurnTimedSamples === 0 && isStreaming;
  const currentTurnOutputTpsFormatted =
    currentTurnTimedSamples > 0 ? currentTurnTpsInfo.formatted : isStreaming ? bt('metrics.calculating') : '—';
  let effectiveLastCtxIdx = contextSteps.length - 1;
  while (effectiveLastCtxIdx > lastTurnStartIndex && effectiveLastCtxIdx >= 0) {
    const candidate = contextSteps[effectiveLastCtxIdx]!;
    const candidateType = candidate.step_type ?? candidate.stepType ?? 0;
    if (!TRANSPARENT_HANDOFF_STEP_TYPES.has(candidateType)) break;
    effectiveLastCtxIdx--;
  }
  const lastContextStep = effectiveLastCtxIdx >= 0 ? contextSteps[effectiveLastCtxIdx] : undefined;
  const lastContextStepType = lastContextStep ? (lastContextStep.step_type ?? lastContextStep.stepType ?? 0) : 0;
  const lastContextStepStatus = lastContextStep?.status ?? 3;
  const lastContextToolCompleted =
    Boolean(lastContextStep) &&
    !NON_TOOL_STEP_TYPES.has(lastContextStepType) &&
    (lastContextStepStatus === 3 ||
      lastContextStepStatus === 5 ||
      (!ACTIVE_STEP_STATUSES.has(lastContextStepStatus) &&
        !TERMINAL_ABORTED_STEP_STATUSES.has(lastContextStepStatus) &&
        validSeconds(lastContextStep!.t_end ?? lastContextStep!.endTimeSeconds)));
  const awaitingFirstTurnStep = Boolean(
    input.isStreaming &&
      !isSubagentRunning &&
      activeModelStepCount === 0 &&
      activeToolStepCount === 0 &&
      (contextSteps.length === 0 ||
        lastTurnStartIndex === effectiveLastCtxIdx ||
        ((lastContextStepType === 2 || lastContextStepType === 23) &&
          (lastContextStepStatus === 3 || lastContextStepStatus === 5)) ||
        lastContextToolCompleted)
  );
  const currentTurnDurationCompactZh = hasTurnDuration
    ? formatTurnDurationCompact(currentTurnDurationSeconds, 'zh')
    : formatTurnDurationCompact(0, 'zh');
  const currentTurnDurationCompactEn = hasTurnDuration
    ? formatTurnDurationCompact(currentTurnDurationSeconds, 'en')
    : formatTurnDurationCompact(0, 'en');

  const resolvedSubagentSteps =
    input.subagentSteps ?? (input.contextSteps ? Math.max(0, steps.length - contextSteps.length) : 0);
  const resolvedTotalSteps =
    input.totalStepsOverride ??
    (input.contextSteps
      ? contextSteps.length + Math.max(steps.length - contextSteps.length, resolvedSubagentSteps)
      : steps.length + Math.max(0, resolvedSubagentSteps));

  return {
    conversationId: input.conversationId || 'default',
    ...(input.paneSlotId ? { paneSlotId: input.paneSlotId } : {}),
    sessionRevision: input.sessionRevision ?? 1,
    ...(typeof input.metricsSequence === 'number' ? { metricsSequence: input.metricsSequence } : {}),
    availability,
    observedAt,
    lastSuccessAt,
    ...(typeof input.failedChildCount === 'number' && input.failedChildCount > 0
      ? { failedChildCount: input.failedChildCount }
      : {}),
    updatedAt: observedAt ?? nowMs,
    isStreaming,
    activityPhase,
    isSubagentRunning,
    runningSubagentCount,
    session: {
      turns,
      steps: resolvedTotalSteps,
      modelSteps,
      samples: { usage: usageSampleCount,
        timed: timedOutputCount, ttft: validTtftCount },
      toolSteps,
      compactionCount,
      subagentCount: Math.max(input.subagentCount ?? detectedSubagents, runningSubagentCount),
      runningSubagentCount,
      subagentSteps: resolvedSubagentSteps,
      hasSubagentInTurn,
      ...(lastTurnStepAborted ? { turnAborted: true } : {}),
      ...(lastTurnStepAbortedMissingEnd ? { turnAbortedMissingEnd: true } : {}),
      ...(input.isSubagentTrajectory ? { isSubagentTrajectory: true } : {}),
      ...(input.isBtwTrajectory ? { isBtwTrajectory: true } : {}),
      ...(awaitingFirstTurnStep ? { awaitingFirstTurnStep: true } : {}),
      modelDurationSeconds,
      modelDurationFormatted: formatDurationSeconds(modelDurationSeconds, 'zh'),
      modelDurationFormattedEn: formatDurationSeconds(modelDurationSeconds, 'en'),
      toolDurationSeconds,
      toolDurationFormatted: formatDurationSeconds(toolDurationSeconds, 'zh'),
      toolDurationFormattedEn: formatDurationSeconds(toolDurationSeconds, 'en'),
      averageTtftSeconds,
      averageTtftFormatted: validTtftCount > 0 ? bt('metrics.ttft_seconds', { value: compactRate(averageTtftSeconds) }) : '—',
      averageTtftFormattedEn: validTtftCount > 0 ? `${compactRate(averageTtftSeconds)}s` : '—',
      outputTps: tpsInfo.outputTps,
      outputTpsFormatted,
      outputTpsPending,
      ...(latestStepTpsInfo
        ? {
            latestStepOutputTps: latestStepTpsInfo.outputTps,
            latestStepOutputTpsFormatted: latestStepTpsInfo.formatted,
          }
        : {}),
      ...(latestStepTtftInfo
        ? {
            latestStepTtftSeconds: latestStepTtftInfo.seconds,
            latestStepTtftFormatted: latestStepTtftInfo.formatted,
            latestStepTtftFormattedEn: latestStepTtftInfo.formattedEn,
          }
        : {}),
      currentTurnOutputTps: currentTurnTpsInfo.outputTps,
      currentTurnOutputTpsFormatted,
      currentTurnOutputTpsPending,
      currentTurnTimedSamples,
      currentTurnDurationSeconds,
      currentTurnDurationFormatted,
      currentTurnDurationFormattedEn,
      currentTurnDurationCompactZh,
      currentTurnDurationCompactEn,
      currentTurnModelDurationSeconds,
      currentTurnToolDurationSeconds,
      inFlightModelDurationSeconds,
      activeModelStepCount,
      inFlightToolDurationSeconds,
      activeToolStepCount,
    },
    tokens: {
      totalTokens,
      totalTokensCompact: `${formatCompactTokenNumber(totalTokens)} tok`,
      totalTokensFormatted: formatThousandsTokens(totalTokens),
      cacheHitRate,
      cacheHitRateFormatted: compactPercent(cacheHitRate),
      uncachedInputTokens,
      uncachedInputFormatted: formatThousandsTokens(uncachedInputTokens),
      cachedReadTokens,
      cachedReadFormatted: formatThousandsTokens(cachedReadTokens),
      ...(cacheWriteTokens > 0 ? { cacheWriteTokens, cacheWriteFormatted: formatThousandsTokens(cacheWriteTokens) } : {}),
      outputTokens,
      outputFormatted: formatThousandsTokens(outputTokens),
      ...(reasoningTokens > 0 ? { reasoningTokens, reasoningFormatted: formatThousandsTokens(reasoningTokens) } : {}),
      ...(candidateTokens > 0 ? { candidateTokens, candidateFormatted: formatThousandsTokens(candidateTokens) } : {}),
      ...(pricedUsageSteps > 0
        ? {
            estimatedCostUsd,
            estimatedCostFormatted: formatHudUsd(estimatedCostUsd),
            cacheSavedUsd,
            cacheSavedFormatted: formatHudUsd(cacheSavedUsd),
            pricedStepCount: pricedUsageSteps,
            ...(unpricedUsageSteps > 0 ? { hasUnpricedSteps: true } : {}),
          }
        : {}),
    },
    context: {
      hasUsageData: Boolean(latestStep),
      modelId: resolvedModelId,
      modelDisplayName: resolvedModelDisplayName,
      ...(hasExplicitModelEvidence && activeStage.shortLabel
        ? {
            modelShortLabel: activeStage.shortLabel,
            modelCompactLabel: activeStage.compactLabel,
          }
        : {}),
      ...(isMultiModel ? { isMultiModel: true } : {}),
      ...(isOrchestrator ? { isOrchestrator: true } : {}),
      ...(sessionPeakContextTokens > 0 ? { sessionPeakContextTokens } : {}),
      ...(compactionCount > 0 ? { activeModelCompactionCount } : {}),
      ...(modelStages ? { modelStages } : {}),
      usedTokens,
      usedTokensCompact: formatCompactTokenNumber(usedTokens),
      usedTokensFormatted: formatThousandsTokens(usedTokens),
      peakContextTokens,
      peakContextCompact: formatCompactTokenNumber(peakContextTokens),
      peakContextFormatted: formatThousandsTokens(peakContextTokens),
      capacityTokens,
      capacityTokensCompact,
      hasExplicitDbCapacity,
      isFallbackCapacity: !hasExplicitDbCapacity,
      capacitySource,
      usedRatio,
      usedRatioFormatted: compactPercent(usedRatio),
      stepCacheRatio,
      stepCacheRatioFormatted: stepCacheRatio !== null ? compactPercent(stepCacheRatio) : '',
      breakdown: {
        cachedContextTokens: stepCached,
        cachedContextFormatted: formatThousandsTokens(stepCached),
        cachedContextRatio: cachedBarRatio,
        uncachedContextTokens: effectiveStepUncached,
        uncachedContextFormatted: formatThousandsTokens(effectiveStepUncached),
        uncachedContextRatio: uncachedBarRatio,
        latestOutputTokens: latestOutput,
        latestOutputFormatted: formatThousandsTokens(latestOutput),
        systemTokens: stepCached,
        systemTokensCompact: formatThousandsTokens(stepCached),
        systemRatio: cachedBarRatio,
        toolTokens: effectiveStepUncached,
        toolTokensCompact: formatThousandsTokens(effectiveStepUncached),
        toolRatio: uncachedBarRatio,
        messageTokens: latestOutput,
        messageTokensCompact: formatThousandsTokens(latestOutput),
        messageRatio: 0,
      },
    },
  };
}
