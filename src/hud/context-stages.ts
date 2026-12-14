import type {
  ComputeHudMetricsInput,
  HudModelContextStage,
  ParsedGenMetadata,
} from './types.js';
import {
  resolveObservedModelSpecByEnum,
  stripOrchestratorWrapper,
} from './model-catalog.js';
import {
  isPositiveSafeInt,
  isStepCompleted,
} from './step-parser.js';
import {
  buildHistoricalSlotKeys,
  classifyContextModelSlot,
  createStageSnapshot,
  sanitizeExecMetaPlannerModelName,
  type ClassifiedContextSlot,
  type LiveHudContextInfo,
  type StageAccumulator,
} from './context-stage-classifier.js';
import {
  buildOrchestratorOrderedEntries,
  buildStandaloneOrderedEntries,
  resolveEmptyContextStages,
  type SequencedStageAccumulator,
} from './context-stage-resolver.js';

export type { LiveHudContextInfo };

export function resolveContextStagesAndActiveSlot(
  usageContextEntries: ReadonlyArray<{ step: ComputeHudMetricsInput['steps'][number]; prompt: number; turnIndex?: number }>,
  input: ComputeHudMetricsInput,
  compactionContextEntries: ReadonlyArray<{
    step: ComputeHudMetricsInput['steps'][number];
    precedingUsageIndex: number;
    turnIndex: number;
  }> = [],
  liveContext?: LiveHudContextInfo
): {
  latestStep?: ComputeHudMetricsInput['steps'][number];
  latestUsageStep?: ComputeHudMetricsInput['steps'][number];
  latestGenMeta?: ParsedGenMetadata;
  sessionPeakContextTokens: number;
  activeStage: HudModelContextStage;
  hasExplicitModelEvidence: boolean;
  isMultiModel: boolean;
  isOrchestrator: boolean;
  modelStages?: HudModelContextStage[];
  defaultFallbackModel: string;
} {
  const trimmedInputModel = typeof input.modelId === 'string' ? input.modelId.trim() : '';
  const inputAsStandaloneSlot = trimmedInputModel
    ? classifyContextModelSlot({ fallbackInputModelId: trimmedInputModel })
    : null;
  const inputOrch = stripOrchestratorWrapper(trimmedInputModel);
  const inputIsOrchestrator = Boolean(
    trimmedInputModel &&
      (inputOrch.isOrchestrator ||
        /\bgemini-pro-orchestrator\b|^gemini-flash-worker(?:-agy)?$/i.test(trimmedInputModel))
  );
  const inputExplicitCapacity = isPositiveSafeInt(input.modelCapacity) ? input.modelCapacity : undefined;
  const rawExecMetaPlanEnum = isPositiveSafeInt(input.executorMetadata?.planModelEnum)
    ? input.executorMetadata!.planModelEnum
    : undefined;
  const execMetaExecEnum = isPositiveSafeInt(input.executorMetadata?.executionModelEnum)
    ? input.executorMetadata!.executionModelEnum
    : undefined;
  const execMetaPlanRewritten =
    rawExecMetaPlanEnum !== undefined && execMetaExecEnum !== undefined && rawExecMetaPlanEnum === execMetaExecEnum;
  const execMetaPlanEnum = execMetaPlanRewritten ? undefined : rawExecMetaPlanEnum;
  const execMetaPlannerModelName = sanitizeExecMetaPlannerModelName(
    input.executorMetadata?.plannerModelName,
    execMetaExecEnum,
    execMetaPlanRewritten,
  );
  const executorExplicitCap =
    (isPositiveSafeInt(input.executorMetadata?.checkpointMaxTokenLimit)
      ? input.executorMetadata!.checkpointMaxTokenLimit
      : undefined) ??
    (isPositiveSafeInt(input.executorMetadata?.maxContextTokens)
      ? input.executorMetadata!.maxContextTokens
      : undefined);

  const historicalPlannerKeys = buildHistoricalSlotKeys(
    input.executorMetadata?.historicalPlanModelEnums,
    input.executorMetadata?.historicalPlannerModelNames
  );
  const historicalExecutorKeys = buildHistoricalSlotKeys(
    input.executorMetadata?.historicalExecutionModelEnums
  );

  if (usageContextEntries.length === 0) {
    return resolveEmptyContextStages({
      input,
      compactionContextEntries,
      trimmedInputModel,
      inputAsStandaloneSlot,
      inputIsOrchestrator,
      inputExplicitCapacity,
      execMetaPlanEnum,
      execMetaExecEnum,
      execMetaPlannerModelName,
      executorExplicitCap,
    });
  }

  const stageMap = new Map<string, SequencedStageAccumulator>();
  const slotKeyByUsageIndex: string[] = [];
  const orchestratorTurns = new Set<number>();
  const turnPlanExecConfig = new Map<number, { planModelEnum?: number; executionModelEnum?: number }>();
  let sessionPeakContextTokens = 0;
  let latestEntry!: {
    step: ComputeHudMetricsInput['steps'][number];
    slot: ClassifiedContextSlot;
    genMeta?: ParsedGenMetadata;
  };
  let latestPlanModelEnum: number | undefined;
  let latestExecutionModelEnum: number | undefined;
  const lastTurnNum = usageContextEntries[usageContextEntries.length - 1]?.turnIndex ?? 0;
  const execMetaInLatestSessionTurn = lastTurnNum === (liveContext?.latestSessionTurn ?? lastTurnNum);
  const execMetaAppliesToCurrentSession = Boolean(
    execMetaExecEnum &&
      execMetaExecEnum > 0 &&
      (inputIsOrchestrator || !trimmedInputModel)
  );
  const execMetaAppliesToLatestUsageTurn = Boolean(
    execMetaAppliesToCurrentSession && execMetaInLatestSessionTurn
  );
  const execMetaCapAppliesToLatestUsageTurn = Boolean(
    execMetaInLatestSessionTurn &&
      (!execMetaExecEnum || inputIsOrchestrator || !trimmedInputModel)
  );
  const hasAnyExplicitUsageModel = usageContextEntries.some((entry, idx) => {
    const isGlobalLatest = idx === usageContextEntries.length - 1;
    const gm = entry.step.generation ?? (isGlobalLatest ? input.genMetadata : undefined);
    return Boolean(
      gm?.responseModel || gm?.modelDisplayName || gm?.plannerModelName || gm?.modelEnum || entry.step.modelName
    );
  });
  let lastExplicitFallbackModel = '';

  for (let i = 0; i < usageContextEntries.length; i++) {
    const entry = usageContextEntries[i]!;
    const turnIndex = entry.turnIndex ?? 0;
    const isGlobalLatest = i === usageContextEntries.length - 1;
    const stepGenMeta = entry.step.generation ?? (isGlobalLatest ? input.genMetadata : undefined);
    const prevTurnConfig = turnPlanExecConfig.get(turnIndex);
    const stepExecEnum =
      stepGenMeta?.executionModelEnum ??
      prevTurnConfig?.executionModelEnum ??
      (turnIndex === lastTurnNum && execMetaAppliesToLatestUsageTurn ? execMetaExecEnum : undefined);
    const rawStepPlanEnum = stepGenMeta?.planModelEnum;
    const distinctPrevPlanEnum =
      prevTurnConfig?.planModelEnum !== undefined && prevTurnConfig.planModelEnum !== stepExecEnum
        ? prevTurnConfig.planModelEnum
        : undefined;
    const distinctExecMetaPlanEnum =
      execMetaPlanEnum !== undefined && execMetaPlanEnum !== stepExecEnum
        ? execMetaPlanEnum
        : undefined;
    let stepPlanEnum: number | undefined;
    if (rawStepPlanEnum !== undefined && stepExecEnum !== undefined && rawStepPlanEnum === stepExecEnum) {
      // 宿主在执行步会将 gen_metadata.f3.1 改写为当前执行模型枚举（与 f3.60.1 相同）：
      // 优先保留同轮前步或 executor_metadata 中真实的 planModelEnum；若无则校验 DOM 规划模型是否不同，避免把执行步错判为第二个 Planner。
      const execSpec = resolveObservedModelSpecByEnum(stepExecEnum);
      const domSuggestsDifferentPlanner = Boolean(
        inputAsStandaloneSlot &&
          inputAsStandaloneSlot.role === 'planner' &&
          inputAsStandaloneSlot.hasExplicitEvidence &&
          execSpec &&
          inputAsStandaloneSlot.modelId !== execSpec.modelId
      );
      stepPlanEnum =
        distinctPrevPlanEnum ??
        (turnIndex === lastTurnNum || !prevTurnConfig ? distinctExecMetaPlanEnum : undefined) ??
        (domSuggestsDifferentPlanner ? undefined : rawStepPlanEnum);
    } else {
      stepPlanEnum =
        rawStepPlanEnum ??
        prevTurnConfig?.planModelEnum ??
        (turnIndex === lastTurnNum && execMetaAppliesToLatestUsageTurn ? execMetaPlanEnum : undefined);
    }
    if (stepExecEnum && stepExecEnum > 0) {
      const preservedPlanEnum =
        stepPlanEnum !== undefined && stepPlanEnum !== stepExecEnum
          ? stepPlanEnum
          : distinctPrevPlanEnum ?? stepPlanEnum;
      turnPlanExecConfig.set(turnIndex, {
        planModelEnum: preservedPlanEnum,
        executionModelEnum: stepExecEnum,
      });
    }
    const hasStepExplicitModel = Boolean(
      stepGenMeta?.responseModel ||
        stepGenMeta?.modelDisplayName ||
        stepGenMeta?.plannerModelName ||
        stepGenMeta?.modelEnum ||
        entry.step.modelName
    );
    const stepFallbackModel =
      !hasAnyExplicitUsageModel || (isGlobalLatest && !isStepCompleted(entry.step))
        ? trimmedInputModel
        : lastExplicitFallbackModel;
    const slot = classifyContextModelSlot({
      responseModel: stepGenMeta?.responseModel,
      modelDisplayName: stepGenMeta?.modelDisplayName,
      plannerModelName: stepGenMeta?.plannerModelName,
      stepModelName: entry.step.modelName,
      modelEnum: stepGenMeta?.modelEnum,
      planModelEnum: stepPlanEnum,
      executionModelEnum: stepExecEnum,
      fallbackInputModelId: stepFallbackModel,
      hasPriorOrchestrator: orchestratorTurns.has(turnIndex),
    });
    if (hasStepExplicitModel && slot.hasExplicitEvidence && slot.modelId !== 'unknown') {
      lastExplicitFallbackModel = slot.role === 'model' ? slot.displayName : slot.modelId;
    }
    if (slot.role === 'planner' || slot.role === 'executor') {
      orchestratorTurns.add(turnIndex);
    }
    if (isGlobalLatest) {
      latestPlanModelEnum = stepPlanEnum;
      latestExecutionModelEnum = stepExecEnum;
    }
    // 容量优先级：stepGenMeta.maxContextTokens > executorMetadata.checkpointMaxTokenLimit > step.modelMaxTokens > inputExplicitCapacity > 动态目录 > ~200K
    const stepExplicitCap = [
      stepGenMeta?.maxContextTokens,
      execMetaCapAppliesToLatestUsageTurn &&
      (isGlobalLatest || (turnIndex === lastTurnNum && (slot.role === 'planner' || slot.role === 'executor')))
        ? executorExplicitCap
        : undefined,
      entry.step.modelMaxTokens,
      isGlobalLatest ? inputExplicitCapacity : undefined,
    ].find(isPositiveSafeInt);
    const prev = stageMap.get(slot.slotKey);
    stageMap.set(slot.slotKey, {
      slot,
      latestStep: entry.step,
      latestPrompt: entry.prompt,
      peakContextTokens: Math.max(prev?.peakContextTokens ?? 0, entry.prompt),
      explicitCapacity: stepExplicitCap ?? prev?.explicitCapacity,
      ...(prev?.compactionCount ? { compactionCount: prev.compactionCount } : {}),
      lastSeenSeq: i,
    });
    slotKeyByUsageIndex.push(slot.slotKey);
    sessionPeakContextTokens = Math.max(sessionPeakContextTokens, entry.prompt);
    latestEntry = { step: entry.step, slot, genMeta: stepGenMeta };
  }

  for (const cpEntry of compactionContextEntries) {
    let targetSlotKey: string | undefined;
    const cpGen = cpEntry.step.generation;
    const cpTurnCfg = turnPlanExecConfig.get(cpEntry.turnIndex);
    if (
      cpGen?.responseModel ||
      cpGen?.modelDisplayName ||
      cpGen?.plannerModelName ||
      cpGen?.modelEnum ||
      cpEntry.step.modelName
    ) {
      const cpSlot = classifyContextModelSlot({
        responseModel: cpGen?.responseModel,
        modelDisplayName: cpGen?.modelDisplayName,
        plannerModelName: cpGen?.plannerModelName,
        stepModelName: cpEntry.step.modelName,
        modelEnum: cpGen?.modelEnum,
        planModelEnum: cpGen?.planModelEnum ?? cpTurnCfg?.planModelEnum,
        executionModelEnum: cpGen?.executionModelEnum ?? cpTurnCfg?.executionModelEnum,
        hasPriorOrchestrator: orchestratorTurns.has(cpEntry.turnIndex),
      });
      if (cpSlot.hasExplicitEvidence && cpSlot.modelId !== 'unknown') {
        if (stageMap.has(cpSlot.slotKey)) {
          targetSlotKey = cpSlot.slotKey;
        } else {
          const matchedByModelId = [...stageMap.values()].find((a) => a.slot.modelId === cpSlot.modelId);
          if (matchedByModelId) targetSlotKey = matchedByModelId.slot.slotKey;
        }
      }
    }
    if (!targetSlotKey) {
      if (cpEntry.precedingUsageIndex >= 0 && cpEntry.precedingUsageIndex < slotKeyByUsageIndex.length) {
        targetSlotKey = slotKeyByUsageIndex[cpEntry.precedingUsageIndex];
      } else {
        targetSlotKey = slotKeyByUsageIndex[0] ?? latestEntry.slot.slotKey;
      }
    }
    const targetAcc = targetSlotKey ? stageMap.get(targetSlotKey) : undefined;
    if (targetAcc) {
      targetAcc.compactionCount = (targetAcc.compactionCount ?? 0) + 1;
    }
  }

  let effectiveActiveSlotKey = latestEntry.slot.slotKey;
  const activeAcc = stageMap.get(effectiveActiveSlotKey)!;
  const allAccs = [...stageMap.values()];
  const effectivePlanModelEnum = latestPlanModelEnum ?? (execMetaAppliesToCurrentSession ? execMetaPlanEnum : undefined);
  const effectiveExecutionModelEnum =
    latestExecutionModelEnum ?? (execMetaAppliesToCurrentSession ? execMetaExecEnum : undefined);
  const isOrchestrator =
    latestEntry.slot.role === 'planner' ||
    latestEntry.slot.role === 'executor' ||
    Boolean(effectiveExecutionModelEnum && effectiveExecutionModelEnum > 0) ||
    inputIsOrchestrator;

  const resolveTrailingLiveModelSlot = (): { slot: ClassifiedContextSlot; explicitCap?: number } | null => {
    const trailing = liveContext?.trailingActiveModelStep;
    if (!trailing) return null;
    const liveStep = trailing.step;
    const liveGen = liveStep.generation;
    const hasLiveModelEvidence = Boolean(
      liveGen?.responseModel ||
        liveGen?.modelDisplayName ||
        liveGen?.plannerModelName ||
        liveGen?.modelEnum ||
        liveStep.modelName
    );
    if (!hasLiveModelEvidence) return null;
    const liveTurnIdx = trailing.turnIndex;
    const liveTurnCfg = turnPlanExecConfig.get(liveTurnIdx);
    const isCurrentLatestSessionTurn = liveTurnIdx === liveContext!.latestSessionTurn;
    const liveExecEnum =
      liveGen?.executionModelEnum ??
      liveTurnCfg?.executionModelEnum ??
      (execMetaAppliesToCurrentSession && isCurrentLatestSessionTurn ? execMetaExecEnum : undefined);
    const rawLivePlanEnum = liveGen?.planModelEnum;
    const liveDistinctPrevPlan =
      liveTurnCfg?.planModelEnum !== undefined && liveTurnCfg.planModelEnum !== liveExecEnum
        ? liveTurnCfg.planModelEnum
        : undefined;
    const liveDistinctExecMetaPlan =
      execMetaAppliesToCurrentSession &&
      isCurrentLatestSessionTurn &&
      execMetaPlanEnum !== undefined &&
      execMetaPlanEnum !== liveExecEnum
        ? execMetaPlanEnum
        : undefined;
    let livePlanEnum: number | undefined;
    if (rawLivePlanEnum !== undefined && liveExecEnum !== undefined && rawLivePlanEnum === liveExecEnum) {
      const execSpec = resolveObservedModelSpecByEnum(liveExecEnum);
      const domSuggestsDifferentPlanner = Boolean(
        inputAsStandaloneSlot &&
          inputAsStandaloneSlot.role === 'planner' &&
          inputAsStandaloneSlot.hasExplicitEvidence &&
          execSpec &&
          inputAsStandaloneSlot.modelId !== execSpec.modelId
      );
      livePlanEnum =
        liveDistinctPrevPlan ??
        liveDistinctExecMetaPlan ??
        (domSuggestsDifferentPlanner ? undefined : rawLivePlanEnum);
    } else {
      livePlanEnum =
        rawLivePlanEnum ??
        liveTurnCfg?.planModelEnum ??
        (execMetaAppliesToCurrentSession && isCurrentLatestSessionTurn ? execMetaPlanEnum : undefined);
    }
    const slot = classifyContextModelSlot({
      responseModel: liveGen?.responseModel,
      modelDisplayName: liveGen?.modelDisplayName,
      plannerModelName: liveGen?.plannerModelName,
      stepModelName: liveStep.modelName,
      modelEnum: liveGen?.modelEnum,
      planModelEnum: livePlanEnum,
      executionModelEnum: liveExecEnum,
      hasPriorOrchestrator: orchestratorTurns.has(liveTurnIdx),
    });
    const explicitCap = [liveGen?.maxContextTokens, liveStep.modelMaxTokens].find(isPositiveSafeInt);
    return { slot, explicitCap };
  };

  const trailingLiveSlot = resolveTrailingLiveModelSlot();
  let orderedEntries: Array<{ acc: StageAccumulator; section: 'primary' | 'history' }>;
  let inheritedOrchCap: number | undefined;

  if (isOrchestrator) {
    const res = buildOrchestratorOrderedEntries({
      allAccs,
      activeAcc,
      effectiveActiveSlotKey,
      effectivePlanModelEnum,
      effectiveExecutionModelEnum,
      latestGenMeta: latestEntry.genMeta,
      execMetaPlannerModelName,
      executorExplicitCap,
      inputExplicitCapacity,
      inputAsStandaloneSlot,
      historicalPlannerKeys,
      historicalExecutorKeys,
      trailingLiveSlot,
      liveContext,
      lastTurnNum,
    });
    orderedEntries = res.orderedEntries;
    effectiveActiveSlotKey = res.effectiveActiveSlotKey;
    inheritedOrchCap = res.inheritedOrchCap;
  } else {
    const res = buildStandaloneOrderedEntries({
      allAccs,
      effectiveActiveSlotKey,
      inputAsStandaloneSlot,
      inputExplicitCapacity,
      trailingLiveSlot,
      liveContext,
      lastTurnNum,
    });
    orderedEntries = res.orderedEntries;
    effectiveActiveSlotKey = res.effectiveActiveSlotKey;
  }

  const primaryNonPending = orderedEntries.filter(({ acc }) => Boolean(acc.latestStep));
  const isMultiModel =
    orderedEntries.length >= 2 &&
    (isOrchestrator ||
      primaryNonPending.length >= 2 ||
      orderedEntries.some(({ acc }) => !acc.latestStep));
  const modelStages = isMultiModel
    ? (() => {
        let assignedActive = false;
        return orderedEntries.map(({ acc, section }) => {
          const inheritCap =
            !acc.latestStep && isOrchestrator && (acc.slot.role === 'planner' || acc.slot.role === 'executor')
              ? inheritedOrchCap
              : undefined;
          const isMatch = !assignedActive && acc.slot.slotKey === effectiveActiveSlotKey;
          if (isMatch) assignedActive = true;
          return createStageSnapshot(acc, isMatch, inheritCap, section);
        });
      })()
    : undefined;
  const activeStageAcc =
    orderedEntries.find(({ acc }) => acc.slot.slotKey === effectiveActiveSlotKey)?.acc ??
    orderedEntries[0]?.acc ??
    activeAcc;
  const activeStage =
    modelStages?.find((s) => s.isActive) ??
    createStageSnapshot(activeStageAcc, true);

  return {
    latestStep: activeStageAcc?.latestStep,
    latestUsageStep: latestEntry.step,
    latestGenMeta: latestEntry.genMeta,
    sessionPeakContextTokens,
    activeStage,
    hasExplicitModelEvidence: activeStageAcc
      ? activeStageAcc.slot.hasExplicitEvidence
      : latestEntry.slot.hasExplicitEvidence,
    isMultiModel,
    isOrchestrator,
    modelStages,
    defaultFallbackModel: latestEntry.slot.hasExplicitEvidence
      ? latestEntry.slot.role === 'model'
        ? latestEntry.slot.displayName
        : latestEntry.slot.modelId
      : '',
  };
}
