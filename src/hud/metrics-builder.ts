import { compactPercent, compactRate } from '../metric-format.js';
import { bt } from '../i18n.js';
import type {
  ComputeHudMetricsInput,
  ConversationHudMetrics,
  HudDataAvailability,
} from './types.js';
import {
  DEFAULT_API_PRICES,
  getIntervalBoundsMs,
  isTemporalPricingEntry,
  lookupPricingEntry,
  resolveContextTierPricing,
  resolvePricingForTimestamp,
  calculateEstimatedUsd,
  type ApiPricingEntry,
} from '../pricing.js';
import { resolveDatabaseModelFullName } from '../usage-types.js';
import {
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
  formatHudUsd,
  validSeconds,
  safeTokens,
  isStepCompleted,
} from './step-parser.js';
import { resolveContextStagesAndActiveSlot, type LiveHudContextInfo } from './context-stages.js';
import {
  NON_TOOL_STEP_TYPES,
  mergeDurationIntervals,
  inferActiveForegroundState,
  computeTurnDurationMetrics,
  type LiveTurnDurationBaseParams,
} from './metrics-turn-duration.js';

export type { ComputeHudMetricsInput };

function hasTemporalBoundaryWithinDay(entry: ApiPricingEntry, dayStartSec: number): boolean {
  const dayStartMs = dayStartSec * 1000;
  // 包含 1000ms 区间接缝桥接窗口（见 temporal-pricing.ts findAdjacentGapIntervalIndex）
  const dayEndMs = (dayStartSec + 86_400) * 1000 + 1000;
  const intervals = Array.isArray(entry)
    ? entry
    : Array.isArray(entry.intervals) && entry.intervals.length > 0
      ? entry.intervals
      : null;
  if (intervals) {
    for (const iv of intervals) {
      const { fromMs, untilMs } = getIntervalBoundsMs(iv);
      if (Number.isFinite(fromMs) && fromMs >= dayStartMs && fromMs <= dayEndMs) return true;
      if (Number.isFinite(untilMs) && untilMs >= dayStartMs && untilMs <= dayEndMs) return true;
    }
    return false;
  }
  if (!Array.isArray(entry) && entry.provenance) {
    const fromMs = entry.provenance.validFrom ? Date.parse(entry.provenance.validFrom) : Number.NEGATIVE_INFINITY;
    const untilMs = entry.provenance.validUntil ? Date.parse(entry.provenance.validUntil) : Number.POSITIVE_INFINITY;
    if (Number.isFinite(fromMs) && fromMs >= dayStartMs && fromMs <= dayEndMs) return true;
    if (Number.isFinite(untilMs) && untilMs >= dayStartMs && untilMs <= dayEndMs) return true;
  }
  return false;
}

export function buildConversationHudMetrics(
  input: ComputeHudMetricsInput,
  onTurnDurationBase?: (params: LiveTurnDurationBaseParams) => void
): ConversationHudMetrics {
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
  const { runningSubagentCount, isSubagentRunning, isStreaming, activityPhase } =
    inferActiveForegroundState(input, contextSteps);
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
  const resolvedPriceMemo = new Map<string, ReturnType<typeof resolvePricingForTimestamp>>();
  // 时序定价按 UTC 天桶缓存：仅当当天起止 [dayStart, dayEnd] 定价完全一致时复用整天，跨界日精确按秒求解。
  const temporalDayPriceMemo = new Map<
    string,
    { uniform: boolean; price: ReturnType<typeof resolvePricingForTimestamp> }
  >();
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
    let price: ReturnType<typeof resolvePricingForTimestamp> = null;
    if (stepModel && rawPricingEntry) {
      const isTemporal = isTemporalPricingEntry(rawPricingEntry.entry);
      if (stepTs || !isTemporal) {
        const effectiveTs = stepTs ?? defaultPriceTsSeconds;
        if (!isTemporal) {
          const staticKey = rawPricingEntry.key;
          if (resolvedPriceMemo.has(staticKey)) {
            price = resolvedPriceMemo.get(staticKey) ?? null;
          } else {
            price = resolvePricingForTimestamp(rawPricingEntry.entry, effectiveTs, rawPricingEntry.key);
            resolvedPriceMemo.set(staticKey, price);
          }
        } else {
          const dayBucket = Math.floor(effectiveTs / 86_400);
          const dayKey = `${rawPricingEntry.key}@${dayBucket}`;
          let dayEntry = temporalDayPriceMemo.get(dayKey);
          if (!dayEntry) {
            const dayStart = dayBucket * 86_400;
            const uniform = !hasTemporalBoundaryWithinDay(rawPricingEntry.entry, dayStart);
            // Unix Epoch 第 0 天（如单测使用小时间戳 100s）dayStart === 0 会触发 <= 0 保护，用 Math.max(1, dayStart) 探测。
            const probeTs = dayStart > 0 ? dayStart : effectiveTs;
            dayEntry = {
              uniform,
              price: uniform ? resolvePricingForTimestamp(rawPricingEntry.entry, probeTs, rawPricingEntry.key) : null,
            };
            temporalDayPriceMemo.set(dayKey, dayEntry);
          }
          if (dayEntry.uniform) {
            price = dayEntry.price;
          } else {
            const exactKey = `${dayKey}:${effectiveTs}`;
            if (resolvedPriceMemo.has(exactKey)) {
              price = resolvedPriceMemo.get(exactKey) ?? null;
            } else {
              price = resolvePricingForTimestamp(rawPricingEntry.entry, effectiveTs, rawPricingEntry.key);
              resolvedPriceMemo.set(exactKey, price);
            }
          }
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

  const turnDurationBase: LiveTurnDurationBaseParams = {
    input,
    steps,
    contextSteps,
    contextStepSet,
    turns,
    isStreaming,
    isSubagentRunning,
    isFrozenSnapshot,
    allCompletedModelIntervals,
    allCompletedAnchoredTotal,
    completedToolIntervals,
    toolDurationSeconds,
  };
  onTurnDurationBase?.(turnDurationBase);
  const {
    hasSubagentInTurn,
    lastTurnStepAborted,
    lastTurnStepAbortedMissingEnd,
    awaitingFirstTurnStep,
    currentTurnOutputTps,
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
  } = computeTurnDurationMetrics({
    ...turnDurationBase,
    referenceNowMs,
  });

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
      currentTurnOutputTps,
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
