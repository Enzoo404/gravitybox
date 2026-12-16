import { formatTurnDurationCompact } from '../metric-format.js';
import { bt } from '../i18n.js';
import type { ComputeHudMetricsInput, ConversationHudMetrics, HudActivityPhase } from './types.js';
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
  formatTurnDurationCard,
  validSeconds,
  safeTokens,
  isStepCompleted,
} from './step-parser.js';

const TURN_STEP_HANDOFF_GRACE_SEC = 600;

export const NON_TOOL_STEP_TYPES = new Set([0, 1, 2, 14, 15, 23, 81, 98, 99, 101, 102, 104]);

export function isStepActiveNow(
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

export function mergeDurationIntervals(intervals: ReadonlyArray<readonly [number, number]>): number {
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

export function inferActiveForegroundState(
  input: ComputeHudMetricsInput,
  contextSteps: ComputeHudMetricsInput['steps']
): {
  runningSubagentCount: number;
  isSubagentRunning: boolean;
  isStreaming: boolean;
  activityPhase: HudActivityPhase;
} {
  let detectedRunningSubagents = 0;
  let latestActiveForegroundKind: 'model' | 'tool' | null = null;
  const lastCtx = findLastSubstantiveStep(contextSteps);
  const lastCtxType = lastCtx ? (lastCtx.step_type ?? lastCtx.stepType ?? 0) : 0;
  const lastCtxStatus = lastCtx?.status ?? CORTEX_STEP_STATUS.DONE;
  const lastTurnAborted = Boolean(
    !input.isStreaming && lastCtx && lastCtxType !== 14 && TERMINAL_ABORTED_STEP_STATUSES.has(lastCtxStatus)
  );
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
      if (isCandidateSubagent && !turnFinished && RUNNING_SUBAGENT_STEP_STATUSES.has(candidateStatus)) {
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
    input.runningSubagentCount ?? 0,
    detectedRunningSubagents,
    input.isSubagentRunning ? 1 : 0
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
  return { runningSubagentCount, isSubagentRunning, isStreaming, activityPhase };
}

export interface ComputeTurnDurationParams {
  input: ComputeHudMetricsInput;
  steps: ComputeHudMetricsInput['steps'];
  contextSteps: ComputeHudMetricsInput['steps'];
  contextStepSet: Set<ComputeHudMetricsInput['steps'][number]> | null;
  turns: number;
  isStreaming: boolean;
  isSubagentRunning: boolean;
  isFrozenSnapshot: boolean;
  referenceNowMs: number;
  allCompletedModelIntervals: ReadonlyArray<readonly [number, number]>;
  allCompletedAnchoredTotal: number;
  completedToolIntervals: ReadonlyArray<readonly [number, number]>;
  toolDurationSeconds: number;
}

export interface TurnDurationResult {
  hasSubagentInTurn: boolean;
  lastTurnStepAborted: boolean;
  lastTurnStepAbortedMissingEnd: boolean;
  awaitingFirstTurnStep: boolean;
  currentTurnOutputTps: number;
  currentTurnOutputTpsFormatted: string;
  currentTurnOutputTpsPending: boolean;
  currentTurnTimedSamples: number;
  currentTurnDurationSeconds: number;
  currentTurnDurationFormatted: string;
  currentTurnDurationFormattedEn: string;
  currentTurnDurationCompactZh: string;
  currentTurnDurationCompactEn: string;
  currentTurnModelDurationSeconds: number;
  currentTurnToolDurationSeconds: number;
  inFlightModelDurationSeconds: number;
  activeModelStepCount: number;
  inFlightToolDurationSeconds: number;
  activeToolStepCount: number;
}

export function computeTurnDurationMetrics(params: ComputeTurnDurationParams): TurnDurationResult {
  const {
    input,
    steps,
    contextSteps,
    contextStepSet,
    turns,
    isStreaming,
    isSubagentRunning,
    isFrozenSnapshot,
    referenceNowMs,
    allCompletedModelIntervals,
    allCompletedAnchoredTotal,
    completedToolIntervals,
    toolDurationSeconds,
  } = params;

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

  return {
    hasSubagentInTurn,
    lastTurnStepAborted,
    lastTurnStepAbortedMissingEnd,
    awaitingFirstTurnStep,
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
  };
}

export type LiveTurnDurationBaseParams = Omit<ComputeTurnDurationParams, 'referenceNowMs'>;

/**
 * 流式/活跃期在 DB 内容签名未变时，仅按最新时钟重算当前轮次与在途耗时字段，
 * 跳过全部历史 steps 汇总、上下文阶段分类与定价循环，结果与全量重建逐字段等价。
 */
export function refreshLiveMetricsTurnDuration(
  base: ConversationHudMetrics,
  turnParams: LiveTurnDurationBaseParams,
  overrides: {
    paneSlotId?: string;
    sessionRevision: number;
    metricsSequence?: number;
    nowMs: number;
  }
): ConversationHudMetrics {
  const referenceNowMs =
    turnParams.isFrozenSnapshot &&
    typeof base.lastSuccessAt === 'number' &&
    Number.isFinite(base.lastSuccessAt)
      ? base.lastSuccessAt
      : overrides.nowMs;
  const live = computeTurnDurationMetrics({
    ...turnParams,
    referenceNowMs,
  });
  const nextSession: ConversationHudMetrics['session'] = {
    ...base.session,
    hasSubagentInTurn: live.hasSubagentInTurn,
    currentTurnOutputTps: live.currentTurnOutputTps,
    currentTurnOutputTpsFormatted: live.currentTurnOutputTpsFormatted,
    currentTurnOutputTpsPending: live.currentTurnOutputTpsPending,
    currentTurnTimedSamples: live.currentTurnTimedSamples,
    currentTurnDurationSeconds: live.currentTurnDurationSeconds,
    currentTurnDurationFormatted: live.currentTurnDurationFormatted,
    currentTurnDurationFormattedEn: live.currentTurnDurationFormattedEn,
    currentTurnDurationCompactZh: live.currentTurnDurationCompactZh,
    currentTurnDurationCompactEn: live.currentTurnDurationCompactEn,
    currentTurnModelDurationSeconds: live.currentTurnModelDurationSeconds,
    currentTurnToolDurationSeconds: live.currentTurnToolDurationSeconds,
    inFlightModelDurationSeconds: live.inFlightModelDurationSeconds,
    activeModelStepCount: live.activeModelStepCount,
    inFlightToolDurationSeconds: live.inFlightToolDurationSeconds,
    activeToolStepCount: live.activeToolStepCount,
  };
  if (live.lastTurnStepAborted) nextSession.turnAborted = true;
  else delete nextSession.turnAborted;
  if (live.lastTurnStepAbortedMissingEnd) nextSession.turnAbortedMissingEnd = true;
  else delete nextSession.turnAbortedMissingEnd;
  if (live.awaitingFirstTurnStep) nextSession.awaitingFirstTurnStep = true;
  else delete nextSession.awaitingFirstTurnStep;

  const next: ConversationHudMetrics = {
    ...base,
    sessionRevision: overrides.sessionRevision,
    updatedAt: base.observedAt ?? overrides.nowMs,
    session: nextSession,
  };
  if (overrides.paneSlotId) next.paneSlotId = overrides.paneSlotId;
  else delete next.paneSlotId;
  if (typeof overrides.metricsSequence === 'number') next.metricsSequence = overrides.metricsSequence;
  else delete next.metricsSequence;
  return next;
}
