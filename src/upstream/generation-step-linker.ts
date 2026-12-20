import type { ParsedConversationStep, ParsedGenMetadata } from '../hud/types.js';

export interface LinkedExtraUsageGeneration {
  generation: ParsedGenMetadata;
  timestampSeconds: number | null;
  isChildStep?: boolean;
}

export interface LinkGenerationsToStepsParams {
  baseSteps: ParsedConversationStep[];
  /** 已按 genIdx 升序排列的 `(genIdx, ParsedGenMetadata)` 序列 */
  sortedGenerations: ReadonlyArray<readonly [number, ParsedGenMetadata]>;
  mode: 'local' | 'remote';
  summaryLastModifiedSeconds?: number | null;
  isChildTrajectory?: boolean;
}

export interface LinkGenerationsToStepsResult {
  genMetadata?: ParsedGenMetadata;
  unmatchedUsageGenerations: LinkedExtraUsageGeneration[];
}

function stripTimingFromGeneration(gen: ParsedGenMetadata): ParsedGenMetadata {
  const { timeToFirstTokenSeconds: _ttft, streamingDurationSeconds: _stream, ...rest } = gen;
  return rest;
}

function buildModelOnlyGeneration(gen: ParsedGenMetadata, includeEstimatedTokens: boolean): ParsedGenMetadata | null {
  const hasEstimatedTokensUsed =
    includeEstimatedTokens &&
    typeof gen.estimatedTokensUsed === 'number' &&
    Number.isFinite(gen.estimatedTokensUsed) &&
    gen.estimatedTokensUsed > 0;
  if (
    !(
      gen.responseModel ||
      gen.modelDisplayName ||
      gen.plannerModelName ||
      gen.modelEnum ||
      gen.planModelEnum ||
      gen.executionModelEnum ||
      gen.maxContextTokens ||
      hasEstimatedTokensUsed
    )
  ) {
    return null;
  }
  return {
    ...(gen.responseModel ? { responseModel: gen.responseModel } : {}),
    ...(gen.modelDisplayName ? { modelDisplayName: gen.modelDisplayName } : {}),
    ...(gen.plannerModelName ? { plannerModelName: gen.plannerModelName } : {}),
    ...(gen.modelEnum ? { modelEnum: gen.modelEnum } : {}),
    ...(gen.planModelEnum ? { planModelEnum: gen.planModelEnum } : {}),
    ...(gen.executionModelEnum ? { executionModelEnum: gen.executionModelEnum } : {}),
    ...(gen.maxContextTokens ? { maxContextTokens: gen.maxContextTokens } : {}),
    ...(hasEstimatedTokensUsed ? { estimatedTokensUsed: gen.estimatedTokensUsed } : {}),
  };
}

function applyUsageToStep(
  step: ParsedConversationStep,
  gen: ParsedGenMetadata,
  attachTiming: boolean,
): void {
  const u = gen.usage!;
  step.hasUsage = true;
  step.rawInputTokens = u.rawInputTokens;
  step.outputTokens = u.outputTokens;
  step.cacheWriteTokens = u.cacheWriteTokens;
  step.cachedReadTokens = u.cachedReadTokens;
  step.reasoningTokens = u.reasoningTokens;
  step.candidateTokens = u.candidateTokens;
  step.generation = attachTiming ? gen : stripTimingFromGeneration(gen);
}

/**
 * 统一的 3 趟 `gen_metadata ↔ stepType=15` 对齐引擎（供本地 HUD `metrics-engine.ts` 与远端 SSH `trajectory-mapper.ts` 共享）：
 * 1. Pass 1a：精确 token 四元组 1:1 认领，避免同轮多次调用互相吞并；
 * 2. Pass 1b：缺失内联 usage 的单步竞争仲裁（优先 `outputTokens > 0` 且时间靠后的最终响应）；
 * 3. Pass 1c/2：剩余缺失 usage 步骤回填、本地单步 `cacheWriteTokens` 回填、压缩步 (step_type=23) 模型归属与独立计费 generation 收集。
 */
export function linkGenerationsToConversationSteps(
  params: LinkGenerationsToStepsParams,
): LinkGenerationsToStepsResult {
  const { baseSteps, sortedGenerations, mode, summaryLastModifiedSeconds = null, isChildTrajectory } = params;
  const isLocal = mode === 'local';
  const stepByIndex = new Map<number, ParsedConversationStep>();
  const step15ByExecId = new Map<string, ParsedConversationStep[]>();
  const firstStepByExecId = new Map<string, ParsedConversationStep>();
  for (const step of baseSteps) {
    stepByIndex.set(step.idx, step);
    if (step.executionId) {
      if (!firstStepByExecId.has(step.executionId)) {
        firstStepByExecId.set(step.executionId, step);
      }
      if (step.stepType === 15) {
        let list = step15ByExecId.get(step.executionId);
        if (!list) {
          list = [];
          step15ByExecId.set(step.executionId, list);
        }
        list.push(step);
      }
    }
  }
  const genByIdx = new Map<number, ParsedGenMetadata>(sortedGenerations);
  const claimedUsageStepIdxs = new Set<number>();
  const matchedGenIdxs = new Set<number>();
  const candidate15ByGenIdx = new Map<number, ParsedConversationStep[]>();

  const resolveCandidate15Steps = (genIdx: number, gen: ParsedGenMetadata): ParsedConversationStep[] => {
    const cached = candidate15ByGenIdx.get(genIdx);
    if (cached) return cached;
    let resolved: ParsedConversationStep[] = [];
    const indices = gen.stepIndices;
    if (indices && indices.length > 0) {
      const seen = indices.length > 1 ? new Set<number>() : null;
      for (const index of indices) {
        if (seen) {
          if (seen.has(index)) continue;
          seen.add(index);
        }
        const step = stepByIndex.get(index);
        if (step?.stepType === 15) {
          resolved.push(step);
        }
      }
    }
    if (resolved.length === 0 && gen.executionId && (!isLocal || !indices || indices.length === 0)) {
      resolved = step15ByExecId.get(gen.executionId) ?? [];
    }
    candidate15ByGenIdx.set(genIdx, resolved);
    return resolved;
  };

  const findLatestModelStepWithUsage = (): ParsedConversationStep | undefined => {
    for (let i = baseSteps.length - 1; i >= 0; i--) {
      const step = baseSteps[i]!;
      if (step.stepType === 15 && step.hasUsage) return step;
    }
    return undefined;
  };

  const canAttachTiming = (gen: ParsedGenMetadata, candidateCount: number, step: ParsedConversationStep): boolean =>
    isLocal
      ? candidateCount === 1 && Boolean(gen.executionId) && Boolean(step.executionId) && step.executionId === gen.executionId
      : candidateCount === 1 && (!gen.executionId || !step.executionId || step.executionId === gen.executionId);

  const attachCompactionStepModel = (gen: ParsedGenMetadata): void => {
    const modelOnly = buildModelOnlyGeneration(gen, false);
    if (!modelOnly) return;
    for (const stepIdx of new Set(gen.stepIndices ?? [])) {
      const cpStep = stepByIndex.get(stepIdx);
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

  const resolveTimestampForGen = (gen: ParsedGenMetadata): number | null => {
    for (const sIdx of gen.stepIndices ?? []) {
      const step = stepByIndex.get(sIdx);
      const ts = step?.startTimeSeconds ?? step?.createdAtSeconds ?? step?.completedAtSeconds ?? null;
      if (ts !== null && ts > 0) return ts;
    }
    if (!isLocal) {
      if (gen.executionId) {
        const matched = firstStepByExecId.get(gen.executionId);
        const ts = matched?.startTimeSeconds ?? matched?.createdAtSeconds ?? matched?.completedAtSeconds ?? null;
        if (ts !== null && ts > 0) return ts;
      }
      return summaryLastModifiedSeconds;
    }
    return null;
  };

  if (!isLocal) {
    for (const [, gen] of sortedGenerations) {
      const resolvedTs = resolveTimestampForGen(gen);
      if (gen.startedAtSeconds === undefined && resolvedTs !== null) {
        gen.startedAtSeconds = resolvedTs;
      }
    }
  }

  // Pass 1a: 精确 token 四元组对齐
  for (const [genIdx, gen] of sortedGenerations) {
    const linked = resolveCandidate15Steps(genIdx, gen);
    if (gen.usage) {
      const u = gen.usage;
      const uTotal = u.rawInputTokens + u.cachedReadTokens + u.cacheWriteTokens + u.outputTokens;
      if (uTotal > 0) {
        const exactMatch = linked.find(
          step =>
            !claimedUsageStepIdxs.has(step.idx) &&
            step.hasUsage &&
            (!gen.executionId || !step.executionId || step.executionId === gen.executionId) &&
            step.rawInputTokens === u.rawInputTokens &&
            step.outputTokens === u.outputTokens &&
            step.cachedReadTokens === u.cachedReadTokens &&
            step.cacheWriteTokens === u.cacheWriteTokens,
        );
        if (exactMatch) {
          if (exactMatch.reasoningTokens === 0 && u.reasoningTokens > 0) exactMatch.reasoningTokens = u.reasoningTokens;
          if (exactMatch.candidateTokens === 0 && u.candidateTokens > 0) exactMatch.candidateTokens = u.candidateTokens;
          exactMatch.generation = canAttachTiming(gen, linked.length, exactMatch) ? gen : stripTimingFromGeneration(gen);
          attachCompactionStepModel(gen);
          claimedUsageStepIdxs.add(exactMatch.idx);
          matchedGenIdxs.add(genIdx);
          continue;
        }
      }
    }
    if (isLocal) {
      const modelOnly = buildModelOnlyGeneration(gen, true);
      if (modelOnly) {
        const hasEst = typeof modelOnly.estimatedTokensUsed === 'number' && modelOnly.estimatedTokensUsed > 0;
        for (const step of linked) {
          if (!gen.executionId || !step.executionId || step.executionId === gen.executionId) {
            if (!step.generation) {
              step.generation = modelOnly;
            } else if (
              hasEst &&
              !(typeof step.generation.estimatedTokensUsed === 'number' && step.generation.estimatedTokensUsed > 0)
            ) {
              step.generation = {
                ...step.generation,
                estimatedTokensUsed: modelOnly.estimatedTokensUsed,
              };
            }
          }
        }
        attachCompactionStepModel(gen);
      }
    }
  }

  // Pass 1b: 统计关联计数 & 单步竞争仲裁（retry-safe）
  const genCountByStepIdx = new Map<number, number>();
  const singleStepCompetitors = new Map<number, number[]>();
  for (const [genIdx, gen] of sortedGenerations) {
    const u = gen.usage;
    if (!u || u.rawInputTokens + u.cachedReadTokens + u.cacheWriteTokens + u.outputTokens <= 0) continue;
    const allLinked = resolveCandidate15Steps(genIdx, gen);
    for (const step of allLinked) {
      genCountByStepIdx.set(step.idx, (genCountByStepIdx.get(step.idx) ?? 0) + 1);
    }
    if (matchedGenIdxs.has(genIdx)) continue;
    const missingCandidates = allLinked.filter(
      step =>
        !claimedUsageStepIdxs.has(step.idx) &&
        !step.hasUsage &&
        (!gen.executionId || !step.executionId || step.executionId === gen.executionId),
    );
    if (missingCandidates.length === 1) {
      const targetIdx = missingCandidates[0]!.idx;
      const list = singleStepCompetitors.get(targetIdx) ?? [];
      list.push(genIdx);
      singleStepCompetitors.set(targetIdx, list);
    }
  }

  for (const [stepIdx, genIdxList] of singleStepCompetitors.entries()) {
    const targetStep = stepByIndex.get(stepIdx);
    if (!targetStep || claimedUsageStepIdxs.has(stepIdx) || targetStep.hasUsage) continue;
    let winnerGenIdx = genIdxList[genIdxList.length - 1]!;
    for (let k = genIdxList.length - 1; k >= 0; k--) {
      const candidateIdx = genIdxList[k]!;
      const candidateGen = genByIdx.get(candidateIdx);
      if ((candidateGen?.usage?.outputTokens ?? 0) > 0) {
        winnerGenIdx = candidateIdx;
        break;
      }
    }
    const winnerGen = genByIdx.get(winnerGenIdx);
    if (!winnerGen || !winnerGen.usage) continue;
    const linked = resolveCandidate15Steps(winnerGenIdx, winnerGen);
    applyUsageToStep(targetStep, winnerGen, canAttachTiming(winnerGen, linked.length, targetStep));
    if (!isLocal) attachCompactionStepModel(winnerGen);
    claimedUsageStepIdxs.add(targetStep.idx);
    matchedGenIdxs.add(winnerGenIdx);
  }

  // Pass 1c & Pass 2: 剩余缺失 usage 回填、本地 cacheWrite 回填、模型元信息附着与独立计费 generation 收集
  const unmatchedUsageGenerations: LinkedExtraUsageGeneration[] = [];

  if (!isLocal) {
    for (const [genIdx, gen] of sortedGenerations) {
      const linked = resolveCandidate15Steps(genIdx, gen);
      if (!matchedGenIdxs.has(genIdx) && gen.usage) {
        const u = gen.usage;
        const uTotal = u.rawInputTokens + u.cachedReadTokens + u.cacheWriteTokens + u.outputTokens;
        if (uTotal > 0) {
          const candidates = linked.filter(
            step =>
              !claimedUsageStepIdxs.has(step.idx) &&
              !step.hasUsage &&
              (!gen.executionId || !step.executionId || step.executionId === gen.executionId),
          );
          const targetStep =
            candidates.find(s => Boolean(gen.executionId && s.executionId === gen.executionId) && (s.status === 3 || s.status === 5)) ??
            candidates.find(s => Boolean(gen.executionId && s.executionId === gen.executionId)) ??
            candidates.find(s => s.status === 3 || s.status === 5) ??
            candidates[0];
          if (targetStep) {
            applyUsageToStep(targetStep, gen, canAttachTiming(gen, linked.length, targetStep));
            attachCompactionStepModel(gen);
            claimedUsageStepIdxs.add(targetStep.idx);
            matchedGenIdxs.add(genIdx);
            continue;
          }
        }
      }
      const modelOnly = buildModelOnlyGeneration(gen, false);
      if (modelOnly) {
        for (const step of linked) {
          if (!step.generation && (!gen.executionId || !step.executionId || step.executionId === gen.executionId)) {
            step.generation = modelOnly;
          }
        }
        attachCompactionStepModel(gen);
      }
    }

    for (const [genIdx, gen] of sortedGenerations) {
      if (matchedGenIdxs.has(genIdx) || !gen.usage) continue;
      const u = gen.usage;
      const uTotal = u.rawInputTokens + u.cachedReadTokens + u.cacheWriteTokens + u.outputTokens;
      if (uTotal <= 0) continue;
      unmatchedUsageGenerations.push({
        generation: gen,
        ...(isChildTrajectory !== undefined ? { isChildStep: isChildTrajectory } : {}),
        timestampSeconds: gen.startedAtSeconds ?? resolveTimestampForGen(gen),
      });
    }

    const latestModelStep = findLatestModelStepWithUsage();
    const genMetadata = latestModelStep?.generation ?? sortedGenerations.at(-1)?.[1];
    return { genMetadata, unmatchedUsageGenerations };
  }

  for (const [genIdx, gen] of sortedGenerations) {
    if (matchedGenIdxs.has(genIdx) || !gen.usage) continue;
    const u = gen.usage;
    const uTotal = u.rawInputTokens + u.cachedReadTokens + u.cacheWriteTokens + u.outputTokens;
    if (uTotal <= 0) continue;
    const linked = resolveCandidate15Steps(genIdx, gen);
    const missingUsageStep = linked.find(
      step =>
        !claimedUsageStepIdxs.has(step.idx) &&
        !step.hasUsage &&
        (!gen.executionId || !step.executionId || step.executionId === gen.executionId),
    );
    if (missingUsageStep) {
      applyUsageToStep(missingUsageStep, gen, canAttachTiming(gen, linked.length, missingUsageStep));
      claimedUsageStepIdxs.add(missingUsageStep.idx);
      matchedGenIdxs.add(genIdx);
      continue;
    }
    if (linked.length === 1) {
      const soleStep = linked[0]!;
      if (
        !claimedUsageStepIdxs.has(soleStep.idx) &&
        (genCountByStepIdx.get(soleStep.idx) ?? 0) === 1 &&
        soleStep.hasUsage &&
        (!gen.executionId || !soleStep.executionId || soleStep.executionId === gen.executionId)
      ) {
        if (
          soleStep.rawInputTokens === u.rawInputTokens &&
          soleStep.outputTokens === u.outputTokens &&
          soleStep.cachedReadTokens === u.cachedReadTokens &&
          soleStep.cacheWriteTokens === 0 &&
          u.cacheWriteTokens > 0
        ) {
          soleStep.cacheWriteTokens = u.cacheWriteTokens;
          if (soleStep.reasoningTokens === 0 && u.reasoningTokens > 0) soleStep.reasoningTokens = u.reasoningTokens;
          if (soleStep.candidateTokens === 0 && u.candidateTokens > 0) soleStep.candidateTokens = u.candidateTokens;
          soleStep.generation = canAttachTiming(gen, linked.length, soleStep) ? gen : stripTimingFromGeneration(gen);
          claimedUsageStepIdxs.add(soleStep.idx);
          matchedGenIdxs.add(genIdx);
          continue;
        }
        if (Boolean(gen.executionId) && soleStep.executionId === gen.executionId) {
          claimedUsageStepIdxs.add(soleStep.idx);
          matchedGenIdxs.add(genIdx);
          continue;
        }
      }
    }
    const fallbackStepTs = gen.startedAtSeconds ?? resolveTimestampForGen(gen);
    unmatchedUsageGenerations.push({ generation: gen, timestampSeconds: fallbackStepTs });
  }

  const latestModelStep = findLatestModelStepWithUsage();
  let genMetadata = latestModelStep?.generation;
  if (!genMetadata && sortedGenerations.length > 0) {
    const lastGen = sortedGenerations[sortedGenerations.length - 1]?.[1];
    const indices = lastGen?.stepIndices;
    const compatible = !latestModelStep
      ? true
      : (!indices?.length || indices.includes(latestModelStep.idx)) &&
        (!lastGen?.executionId || !latestModelStep.executionId || lastGen.executionId === latestModelStep.executionId);
    if (lastGen && compatible) {
      genMetadata = lastGen;
    }
  }

  return { genMetadata, unmatchedUsageGenerations };
}
