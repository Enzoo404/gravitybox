import { stripDisplayEffortSuffix } from '../model-identity.js';
import type {
  ComputeHudMetricsInput,
  HudModelContextStage,
  ParsedGenMetadata,
} from './types.js';
import { isPositiveSafeInt } from './step-parser.js';
import {
  buildOrchestratorSlotKey,
  classifyContextModelSlot,
  createPendingExecutorSlot,
  createPendingPlannerSlot,
  createStageSnapshot,
  type ClassifiedContextSlot,
  type LiveHudContextInfo,
  type StageAccumulator,
} from './context-stage-classifier.js';

export type SequencedStageAccumulator = StageAccumulator & { lastSeenSeq: number };

export function resolveEmptyContextStages(params: {
  input: ComputeHudMetricsInput;
  compactionContextEntries: ReadonlyArray<{
    step: ComputeHudMetricsInput['steps'][number];
    precedingUsageIndex: number;
    turnIndex: number;
  }>;
  trimmedInputModel: string;
  inputAsStandaloneSlot: ClassifiedContextSlot | null;
  inputIsOrchestrator: boolean;
  inputExplicitCapacity?: number;
  execMetaPlanEnum?: number;
  execMetaExecEnum?: number;
  execMetaPlannerModelName?: string;
  executorExplicitCap?: number;
}): {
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
  const {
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
  } = params;

  const emptyPlanEnum = input.genMetadata?.planModelEnum ?? execMetaPlanEnum;
  const emptyExecEnum = input.genMetadata?.executionModelEnum ?? execMetaExecEnum;
  const emptySlot = classifyContextModelSlot({
    responseModel: input.genMetadata?.responseModel,
    modelDisplayName: input.genMetadata?.modelDisplayName,
    plannerModelName: input.genMetadata?.plannerModelName ?? execMetaPlannerModelName,
    modelEnum: input.genMetadata?.modelEnum ?? emptyPlanEnum,
    planModelEnum: emptyPlanEnum,
    executionModelEnum: emptyExecEnum,
    fallbackInputModelId: trimmedInputModel,
  });
  const emptyExplicitCap = [
    input.genMetadata?.maxContextTokens,
    executorExplicitCap,
    inputExplicitCapacity,
  ].find(isPositiveSafeInt);
  const emptyAcc: StageAccumulator = {
    slot: emptySlot,
    latestStep: undefined,
    latestPrompt: 0,
    peakContextTokens: 0,
    explicitCapacity: emptyExplicitCap,
  };
  const isOrchestrator =
    emptySlot.role === 'planner' ||
    emptySlot.role === 'executor' ||
    Boolean(emptyExecEnum && emptyExecEnum > 0) ||
    inputIsOrchestrator;
  if (isOrchestrator) {
    const pair: StageAccumulator[] = [];
    let historyModelAcc: StageAccumulator | undefined;
    if (emptySlot.role === 'executor') {
      const plannerSlot = createPendingPlannerSlot({
        planModelEnum: emptyPlanEnum,
        plannerModelName: input.genMetadata?.plannerModelName ?? execMetaPlannerModelName,
        inputPlannerSlot: inputAsStandaloneSlot?.role === 'planner' ? inputAsStandaloneSlot : null,
        capacityTokens: emptySlot.capacityTokens,
        isFallbackModel: emptySlot.isFallbackModel,
      });
      pair.push({ slot: plannerSlot, latestPrompt: 0, peakContextTokens: 0, explicitCapacity: emptyExplicitCap });
      pair.push(emptyAcc);
    } else if (emptySlot.role === 'planner') {
      pair.push(emptyAcc);
      const pendingExecSlot = createPendingExecutorSlot({
        executionModelEnum: emptyExecEnum,
        capacityTokens: emptySlot.capacityTokens,
        isFallbackModel: emptySlot.isFallbackModel,
      });
      const sameAsPlanner =
        (pendingExecSlot.modelId !== 'pending' && pendingExecSlot.modelId === emptySlot.modelId) ||
        (!emptyExecEnum && emptySlot.shortLabel === 'Hydrogen');
      if (!sameAsPlanner) {
        pair.push({
          slot: pendingExecSlot,
          latestPrompt: 0,
          peakContextTokens: 0,
          explicitCapacity: emptyExplicitCap,
        });
      }
    } else {
      const plannerSlot = createPendingPlannerSlot({
        planModelEnum: emptyPlanEnum,
        plannerModelName: input.genMetadata?.plannerModelName ?? execMetaPlannerModelName,
        inputPlannerSlot: inputAsStandaloneSlot?.role === 'planner' ? inputAsStandaloneSlot : null,
        capacityTokens: emptySlot.capacityTokens,
        isFallbackModel: emptySlot.isFallbackModel,
      });
      // 空对话未有 DB / DOM 明确上限时，严禁把参考容量写入 explicitCapacity（保持 ~ 前缀）
      pair.push({
        slot: plannerSlot,
        latestPrompt: 0,
        peakContextTokens: 0,
        explicitCapacity: emptyExplicitCap,
      });
      const pendingExecSlot = createPendingExecutorSlot({
        executionModelEnum: emptyExecEnum,
        capacityTokens: plannerSlot.capacityTokens,
        isFallbackModel: plannerSlot.isFallbackModel,
      });
      const sameAsPlanner =
        (pendingExecSlot.modelId !== 'pending' && pendingExecSlot.modelId === plannerSlot.modelId) ||
        (!emptyExecEnum && plannerSlot.shortLabel === 'Hydrogen');
      if (!sameAsPlanner) {
        pair.push({
          slot: pendingExecSlot,
          latestPrompt: 0,
          peakContextTokens: 0,
          explicitCapacity: emptyExplicitCap,
        });
      }
      if (
        emptySlot.hasExplicitEvidence &&
        emptySlot.modelId !== 'unknown' &&
        !pair.some((a) => a.slot.modelId === emptySlot.modelId)
      ) {
        historyModelAcc = emptyAcc;
      }
    }
    const fallbackTargetAcc = pair[0] ?? emptyAcc;
    for (const cpEntry of compactionContextEntries) {
      const cpGen = cpEntry.step.generation;
      let targetAcc: StageAccumulator | undefined;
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
          planModelEnum: cpGen?.planModelEnum ?? emptyPlanEnum,
          executionModelEnum: cpGen?.executionModelEnum ?? emptyExecEnum,
          hasPriorOrchestrator: true,
        });
        if (cpSlot.hasExplicitEvidence && cpSlot.modelId !== 'unknown') {
          targetAcc =
            pair.find((a) => a.slot.slotKey === cpSlot.slotKey || a.slot.modelId === cpSlot.modelId) ??
            (historyModelAcc &&
            (historyModelAcc.slot.slotKey === cpSlot.slotKey || historyModelAcc.slot.modelId === cpSlot.modelId)
              ? historyModelAcc
              : undefined);
        }
      }
      const resolved = targetAcc ?? (emptySlot.role === 'model' && historyModelAcc ? historyModelAcc : fallbackTargetAcc);
      resolved.compactionCount = (resolved.compactionCount ?? 0) + 1;
    }
    const stages = [
      ...pair.map((acc) => createStageSnapshot(acc, acc.slot.slotKey === emptySlot.slotKey, emptyExplicitCap, 'primary')),
      ...(historyModelAcc
        ? [createStageSnapshot(historyModelAcc, historyModelAcc.slot.slotKey === emptySlot.slotKey, undefined, 'primary')]
        : []),
    ];
    const activeStage = stages.find((s) => s.isActive) ?? stages[0]!;
    return {
      latestStep: undefined,
      latestUsageStep: undefined,
      latestGenMeta: input.genMetadata,
      sessionPeakContextTokens: 0,
      activeStage,
      hasExplicitModelEvidence: emptySlot.hasExplicitEvidence,
      isMultiModel: stages.length >= 2,
      isOrchestrator: true,
      modelStages: stages.length >= 2 ? stages : undefined,
      defaultFallbackModel: emptySlot.hasExplicitEvidence ? (emptySlot.role === 'model' ? emptySlot.displayName : emptySlot.modelId) : '',
    };
  }
  if (compactionContextEntries.length > 0) {
    emptyAcc.compactionCount = compactionContextEntries.length;
  }
  const activeStage = createStageSnapshot(emptyAcc, true);
  return {
    latestStep: undefined,
    latestUsageStep: undefined,
    latestGenMeta: input.genMetadata,
    sessionPeakContextTokens: 0,
    activeStage,
    hasExplicitModelEvidence: emptySlot.hasExplicitEvidence,
    isMultiModel: false,
    isOrchestrator: false,
    defaultFallbackModel: emptySlot.hasExplicitEvidence ? emptySlot.displayName : '',
  };
}

function normalizeComparableDisplayName(slot: ClassifiedContextSlot): string {
  if (slot.role !== 'model' || !slot.displayName) return '';
  const cleaned = stripDisplayEffortSuffix(slot.displayName, {
    includeCjkEffort: true,
    stripTrailingAfterSpaceEffort: true,
  })
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return cleaned && cleaned !== '—' ? cleaned : '';
}

function isSameContextSlot(a: ClassifiedContextSlot, b: ClassifiedContextSlot): boolean {
  if (a.slotKey === b.slotKey) return true;
  if (
    a.modelId !== 'unknown' &&
    a.modelId !== 'pending' &&
    b.modelId !== 'unknown' &&
    b.modelId !== 'pending' &&
    a.modelId === b.modelId
  ) {
    return true;
  }
  const aDisp = normalizeComparableDisplayName(a);
  const bDisp = normalizeComparableDisplayName(b);
  return Boolean(aDisp && bDisp && aDisp === bDisp);
}

function hasPendingInputSlot(
  accs: ReadonlyArray<StageAccumulator>,
  inputAsStandaloneSlot: ClassifiedContextSlot | null
): boolean {
  return Boolean(
    inputAsStandaloneSlot &&
      inputAsStandaloneSlot.hasExplicitEvidence &&
      inputAsStandaloneSlot.modelId !== 'unknown' &&
      inputAsStandaloneSlot.modelId !== 'pending' &&
      !accs.some((a) => isSameContextSlot(a.slot, inputAsStandaloneSlot))
  );
}

function findMatchingSlot(
  accs: ReadonlyArray<StageAccumulator>,
  target: ClassifiedContextSlot
): StageAccumulator | undefined {
  return accs.find((a) => isSameContextSlot(a.slot, target));
}

export function buildOrchestratorOrderedEntries(params: {
  allAccs: ReadonlyArray<SequencedStageAccumulator>;
  activeAcc: SequencedStageAccumulator;
  effectiveActiveSlotKey: string;
  effectivePlanModelEnum?: number;
  effectiveExecutionModelEnum?: number;
  latestGenMeta?: ParsedGenMetadata;
  execMetaPlannerModelName?: string;
  executorExplicitCap?: number;
  inputExplicitCapacity?: number;
  inputAsStandaloneSlot: ClassifiedContextSlot | null;
  historicalPlannerKeys: ReadonlySet<string>;
  historicalExecutorKeys: ReadonlySet<string>;
  trailingLiveSlot: { slot: ClassifiedContextSlot; explicitCap?: number } | null;
  liveContext?: LiveHudContextInfo;
  lastTurnNum: number;
}): {
  orderedEntries: Array<{ acc: StageAccumulator; section: 'primary' | 'history' }>;
  effectiveActiveSlotKey: string;
  inheritedOrchCap?: number;
} {
  let { effectiveActiveSlotKey } = params;
  const {
    allAccs,
    activeAcc,
    effectivePlanModelEnum,
    effectiveExecutionModelEnum,
    latestGenMeta,
    execMetaPlannerModelName,
    executorExplicitCap,
    inputExplicitCapacity,
    inputAsStandaloneSlot,
    historicalPlannerKeys,
    historicalExecutorKeys,
    trailingLiveSlot,
    liveContext,
    lastTurnNum,
  } = params;

  const planners = allAccs.filter((a) => a.slot.role === 'planner');
  const executors = allAccs.filter((a) => a.slot.role === 'executor');
  const others = allAccs.filter((a) => a.slot.role === 'model');
  let inheritedOrchCap =
    [...planners, ...executors].find((a) => a.explicitCapacity !== undefined)?.explicitCapacity ??
    executorExplicitCap;

  if (planners.length === 0) {
    const fallbackPlannerSlot = createPendingPlannerSlot({
      planModelEnum: effectivePlanModelEnum,
      plannerModelName: latestGenMeta?.plannerModelName ?? execMetaPlannerModelName,
      inputPlannerSlot: inputAsStandaloneSlot?.role === 'planner' ? inputAsStandaloneSlot : null,
      capacityTokens: activeAcc.slot.capacityTokens,
      isFallbackModel: activeAcc.slot.isFallbackModel,
    });
    planners.push({
      slot: fallbackPlannerSlot,
      latestPrompt: 0,
      peakContextTokens: 0,
      explicitCapacity: inheritedOrchCap ?? inputExplicitCapacity,
      lastSeenSeq: -1,
    });
  }
  const primaryPlanner = planners[0]!;
  if (executors.length === 0) {
    const pendingExecSlot = createPendingExecutorSlot({
      executionModelEnum: effectiveExecutionModelEnum,
      capacityTokens: primaryPlanner.slot.capacityTokens,
      isFallbackModel: primaryPlanner.slot.isFallbackModel,
    });
    const sameAsAnyPlanner =
      planners.some(
        (p) =>
          p.slot.slotKey === pendingExecSlot.slotKey ||
          (pendingExecSlot.modelId !== 'pending' && p.slot.modelId === pendingExecSlot.modelId)
      ) ||
      (!effectiveExecutionModelEnum && primaryPlanner.slot.shortLabel === 'Hydrogen');
    if (!sameAsAnyPlanner) {
      executors.push({
        slot: pendingExecSlot,
        latestPrompt: 0,
        peakContextTokens: 0,
        explicitCapacity: inheritedOrchCap ?? inputExplicitCapacity,
        lastSeenSeq: -1,
      });
    }
  }

  const peByModelId = new Map<string, SequencedStageAccumulator>();
  for (const pe of [...planners, ...executors]) {
    const modelId = pe.slot.modelId;
    if (modelId && modelId !== 'pending' && modelId !== 'unknown') {
      const existingPe = peByModelId.get(modelId);
      if (!existingPe || (!existingPe.latestStep && Boolean(pe.latestStep))) {
        peByModelId.set(modelId, pe);
      }
    }
  }
  const absorbInto = (
    absorbedTarget: SequencedStageAccumulator,
    other: SequencedStageAccumulator
  ) => {
    absorbedTarget.peakContextTokens = Math.max(absorbedTarget.peakContextTokens, other.peakContextTokens);
    if (other.compactionCount && other.compactionCount > 0) {
      absorbedTarget.compactionCount = (absorbedTarget.compactionCount ?? 0) + other.compactionCount;
    }
    if (other.lastSeenSeq > absorbedTarget.lastSeenSeq) {
      absorbedTarget.latestStep = other.latestStep;
      absorbedTarget.latestPrompt = other.latestPrompt;
      if (other.explicitCapacity !== undefined) {
        absorbedTarget.explicitCapacity = other.explicitCapacity;
      }
      absorbedTarget.lastSeenSeq = other.lastSeenSeq;
    } else if (absorbedTarget.explicitCapacity === undefined && other.explicitCapacity !== undefined) {
      absorbedTarget.explicitCapacity = other.explicitCapacity;
    }
    if (other.slot.slotKey === effectiveActiveSlotKey) {
      effectiveActiveSlotKey = absorbedTarget.slot.slotKey;
    }
  };
  const filteredOthersRaw: SequencedStageAccumulator[] = [];
  for (const other of others) {
    if (!Boolean(other.latestStep)) continue;
    const absorbedTarget = peByModelId.get(other.slot.modelId);
    if (absorbedTarget) {
      absorbInto(absorbedTarget, other);
      continue;
    }
    const histKey = buildOrchestratorSlotKey('planner', other.slot.modelId);
    const inP = historicalPlannerKeys.has(histKey);
    const inE = historicalExecutorKeys.has(histKey);
    const promotedRole: 'planner' | 'executor' | null =
      inP && !inE ? 'planner' : inE && !inP ? 'executor' : null;
    if (promotedRole) {
      const promotedKey = buildOrchestratorSlotKey(promotedRole, other.slot.modelId);
      const existingPe = [...planners, ...executors].find((pe) => pe.slot.slotKey === promotedKey);
      if (existingPe) {
        absorbInto(existingPe, other);
        continue;
      }
      const promoted: SequencedStageAccumulator = {
        ...other,
        slot: {
          ...other.slot,
          role: promotedRole,
          slotKey: promotedKey,
        },
      };
      if (promotedRole === 'planner') {
        planners.push(promoted);
      } else {
        executors.push(promoted);
      }
      peByModelId.set(other.slot.modelId, promoted);
      if (other.slot.slotKey === effectiveActiveSlotKey) {
        effectiveActiveSlotKey = promotedKey;
      }
      continue;
    }
    filteredOthersRaw.push(other);
  }
  // 吸收可能刚刚填充了 planner/executor 的 explicitCapacity，刷新 inheritedOrchCap 供 pending 槽位继承
  inheritedOrchCap =
    [...planners, ...executors].find((a) => a.explicitCapacity !== undefined)?.explicitCapacity ??
    inheritedOrchCap;
  const filteredOthersSorted: StageAccumulator[] = [...filteredOthersRaw].sort((a, b) => a.lastSeenSeq - b.lastSeenSeq);

  const primaryAccs: StageAccumulator[] = [...planners, ...executors];
  if (hasPendingInputSlot([...primaryAccs, ...filteredOthersSorted], inputAsStandaloneSlot) && inputAsStandaloneSlot) {
    primaryAccs.push({
      slot: inputAsStandaloneSlot,
      latestPrompt: 0,
      peakContextTokens: 0,
      explicitCapacity: inputExplicitCapacity,
    });
  }
  if (trailingLiveSlot) {
    const matched = findMatchingSlot([...primaryAccs, ...filteredOthersSorted], trailingLiveSlot.slot);
    if (matched) {
      effectiveActiveSlotKey = matched.slot.slotKey;
    } else if (trailingLiveSlot.slot.hasExplicitEvidence && trailingLiveSlot.slot.modelId !== 'unknown') {
      const pendingLiveAcc: StageAccumulator = {
        slot: trailingLiveSlot.slot,
        latestStep: undefined,
        latestPrompt: 0,
        peakContextTokens: 0,
        ...(trailingLiveSlot.explicitCap !== undefined ? { explicitCapacity: trailingLiveSlot.explicitCap } : {}),
      };
      if (trailingLiveSlot.slot.role === 'planner' || trailingLiveSlot.slot.role === 'executor') {
        primaryAccs.push(pendingLiveAcc);
      } else {
        filteredOthersSorted.push(pendingLiveAcc);
      }
      effectiveActiveSlotKey = trailingLiveSlot.slot.slotKey;
    }
  } else if (liveContext?.latestTurnRunning === true && liveContext.latestSessionTurn > lastTurnNum) {
    const validPlanner = planners.find(
      (p) => p.slot.modelId !== 'unknown' && p.slot.modelId !== 'pending'
    );
    if (validPlanner) {
      effectiveActiveSlotKey = validPlanner.slot.slotKey;
    }
  }
  const allOrchAccs: StageAccumulator[] = [...primaryAccs, ...filteredOthersSorted];
  let cappedAccs: StageAccumulator[];
  if (allOrchAccs.length > 5) {
    const maxOthers = Math.max(0, 5 - primaryAccs.length);
    if (primaryAccs.length >= 5) {
      const tail = primaryAccs.slice(-5);
      const activeInPrimary = primaryAccs.find((a) => a.slot.slotKey === effectiveActiveSlotKey);
      cappedAccs =
        activeInPrimary && !tail.includes(activeInPrimary)
          ? [activeInPrimary, ...tail.slice(1)]
          : tail;
    } else {
      const tailOthers = maxOthers > 0 ? filteredOthersSorted.slice(-maxOthers) : [];
      const activeInOthers = filteredOthersSorted.find((a) => a.slot.slotKey === effectiveActiveSlotKey);
      const keptOthers =
        activeInOthers && !tailOthers.includes(activeInOthers)
          ? maxOthers > 0
            ? [activeInOthers, ...tailOthers.slice(1)]
            : [activeInOthers]
          : tailOthers;
      cappedAccs = [...primaryAccs, ...keptOthers].slice(0, 5);
    }
  } else {
    cappedAccs = allOrchAccs;
  }
  return {
    orderedEntries: cappedAccs.map((acc) => ({ acc, section: 'primary' as const })),
    effectiveActiveSlotKey,
    inheritedOrchCap,
  };
}

export function buildStandaloneOrderedEntries(params: {
  allAccs: ReadonlyArray<SequencedStageAccumulator>;
  effectiveActiveSlotKey: string;
  inputAsStandaloneSlot: ClassifiedContextSlot | null;
  inputExplicitCapacity?: number;
  trailingLiveSlot: { slot: ClassifiedContextSlot; explicitCap?: number } | null;
  liveContext?: LiveHudContextInfo;
  lastTurnNum: number;
}): {
  orderedEntries: Array<{ acc: StageAccumulator; section: 'primary' | 'history' }>;
  effectiveActiveSlotKey: string;
} {
  let { effectiveActiveSlotKey } = params;
  const {
    allAccs,
    inputAsStandaloneSlot,
    inputExplicitCapacity,
    trailingLiveSlot,
    liveContext,
    lastTurnNum,
  } = params;

  const dedupByModelId = new Map<string, SequencedStageAccumulator>();
  const latestOrchRoleByModelId = new Map<
    string,
    { role: 'planner' | 'executor'; slotKey: string; lastSeenSeq: number }
  >();
  for (const acc of allAccs) {
    if (acc.slot.role === 'planner' || acc.slot.role === 'executor') {
      const key = acc.slot.modelId || acc.slot.slotKey;
      const prevOrch = latestOrchRoleByModelId.get(key);
      if (!prevOrch || acc.lastSeenSeq > prevOrch.lastSeenSeq) {
        latestOrchRoleByModelId.set(key, {
          role: acc.slot.role,
          slotKey: acc.slot.slotKey,
          lastSeenSeq: acc.lastSeenSeq,
        });
      }
    }
  }
  for (const acc of allAccs) {
    const key = acc.slot.modelId || acc.slot.slotKey;
    const existing = dedupByModelId.get(key);
    const mergedCompactions = (existing?.compactionCount ?? 0) + (acc.compactionCount ?? 0);
    const mergedPeak = Math.max(existing?.peakContextTokens ?? 0, acc.peakContextTokens);
    if (!existing || acc.lastSeenSeq > existing.lastSeenSeq) {
      if (existing && existing.slot.slotKey === effectiveActiveSlotKey) {
        effectiveActiveSlotKey = acc.slot.slotKey;
      }
      dedupByModelId.set(key, {
        ...acc,
        peakContextTokens: mergedPeak,
        ...(mergedCompactions > 0 ? { compactionCount: mergedCompactions } : {}),
      });
    } else {
      if (acc.slot.slotKey === effectiveActiveSlotKey) {
        effectiveActiveSlotKey = existing.slot.slotKey;
      }
      dedupByModelId.set(key, {
        ...existing,
        peakContextTokens: mergedPeak,
        ...(mergedCompactions > 0 ? { compactionCount: mergedCompactions } : {}),
      });
    }
  }
  for (const [key, acc] of dedupByModelId.entries()) {
    const orch = latestOrchRoleByModelId.get(key);
    if (orch && acc.slot.role === 'model') {
      if (acc.slot.slotKey === effectiveActiveSlotKey) {
        effectiveActiveSlotKey = orch.slotKey;
      }
      dedupByModelId.set(key, {
        ...acc,
        slot: {
          ...acc.slot,
          role: orch.role,
          slotKey: orch.slotKey,
        },
      });
    }
  }
  const orderedAccs: StageAccumulator[] = [...dedupByModelId.values()].sort(
    (a, b) => a.lastSeenSeq - b.lastSeenSeq
  );
  if (hasPendingInputSlot(orderedAccs, inputAsStandaloneSlot) && inputAsStandaloneSlot) {
    orderedAccs.push({
      slot: inputAsStandaloneSlot,
      latestPrompt: 0,
      peakContextTokens: 0,
      explicitCapacity: inputExplicitCapacity,
    });
  }
  if (trailingLiveSlot) {
    const matched = findMatchingSlot(orderedAccs, trailingLiveSlot.slot);
    if (matched) {
      effectiveActiveSlotKey = matched.slot.slotKey;
    } else if (trailingLiveSlot.slot.hasExplicitEvidence && trailingLiveSlot.slot.modelId !== 'unknown') {
      orderedAccs.push({
        slot: trailingLiveSlot.slot,
        latestStep: undefined,
        latestPrompt: 0,
        peakContextTokens: 0,
        ...(trailingLiveSlot.explicitCap !== undefined ? { explicitCapacity: trailingLiveSlot.explicitCap } : {}),
      });
      effectiveActiveSlotKey = trailingLiveSlot.slot.slotKey;
    }
  } else if (liveContext?.latestTurnRunning === true && liveContext.latestSessionTurn > lastTurnNum) {
    if (
      inputAsStandaloneSlot &&
      inputAsStandaloneSlot.hasExplicitEvidence &&
      inputAsStandaloneSlot.modelId !== 'unknown' &&
      inputAsStandaloneSlot.modelId !== 'pending'
    ) {
      const matched = findMatchingSlot(orderedAccs, inputAsStandaloneSlot);
      if (matched) {
        effectiveActiveSlotKey = matched.slot.slotKey;
      }
    }
  }
  let finalAccs: StageAccumulator[];
  if (orderedAccs.length > 5) {
    const tail = orderedAccs.slice(-5);
    const pinnedInput =
      inputAsStandaloneSlot &&
      inputAsStandaloneSlot.hasExplicitEvidence &&
      inputAsStandaloneSlot.modelId !== 'unknown'
        ? orderedAccs.find(
            (a) =>
              a.slot.slotKey === inputAsStandaloneSlot.slotKey ||
              a.slot.modelId === inputAsStandaloneSlot.modelId
          )
        : undefined;
    const activeInOrdered = orderedAccs.find((a) => a.slot.slotKey === effectiveActiveSlotKey);
    if (activeInOrdered && !tail.includes(activeInOrdered)) {
      const dropIdx = tail.findIndex((a) => a !== pinnedInput && a.slot.slotKey !== effectiveActiveSlotKey);
      if (dropIdx >= 0) {
        tail.splice(dropIdx, 1);
        tail.unshift(activeInOrdered);
      }
    }
    if (pinnedInput && !tail.includes(pinnedInput)) {
      const dropIdx = tail.findIndex((a) => a.slot.slotKey !== effectiveActiveSlotKey);
      if (dropIdx >= 0) {
        tail.splice(dropIdx, 1);
        finalAccs = [pinnedInput, ...tail];
      } else {
        finalAccs = tail;
      }
    } else {
      finalAccs = tail;
    }
  } else {
    finalAccs = orderedAccs;
  }
  return {
    orderedEntries: finalAccs.map((acc) => ({ acc, section: 'primary' as const })),
    effectiveActiveSlotKey,
  };
}
