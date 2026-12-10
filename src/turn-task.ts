import { ACTIVE_STEP_STATUSES } from './upstream/cortex-status.js';
import { isWaitingSubagentToolName } from './hud/step-parser.js';

export const USER_INPUT_STEP_TYPE = 14;
export const MODEL_STEP_TYPE = 15;
export const NON_TOOL_STEP_TYPES = new Set<number>([0, 1, 2, 14, 15, 23, 81, 98, 99, 101, 102, 104]);
export const MAX_TURN_ACTIVE_SECONDS = 86400;

export interface NormalizedTurnStep {
  idx: number;
  stepType: number;
  status?: number;
  startSec: number | null;
  endSec: number | null;
  toolCallName?: string;
  executionId?: string;
}

export interface TurnGenerationDurationHint {
  ttftSeconds?: number;
  streamingDurationSeconds?: number;
}

export interface ComputedTurnSummary {
  /** 1-based step index of the USER_INPUT (step_type = 14) boundary step (globally stable per conversation). */
  turnIndex: number;
  /** HUD-parity merged active duration (model intervals ∪ tool intervals, excluding human approval/idle wait). */
  activeSeconds: number;
  /** Non-waiting tool invocations executed within this turn. */
  toolCalls: number;
  stepIdxStart: number;
  stepIdxEnd: number;
}

export interface TurnTaskLookup {
  turns: ComputedTurnSummary[];
  resolveForGeneration(
    stepIndices: readonly number[] | null | undefined,
    executionId?: string | null
  ): ComputedTurnSummary | null;
}

function isValidSec(v: number | null | undefined): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function round1(v: number): number {
  const r = Math.round(v * 10) / 10;
  return Object.is(r, -0) ? 0 : r;
}

/**
 * Merges overlapping or contiguous [start, end] intervals (seconds) and returns total union length.
 * Mirrors HUD `mergeDurationIntervals` so active task duration never double-counts parallel steps
 * and excludes human idle gaps between user approval prompts and tool execution.
 */
export function mergeTurnDurationIntervals(intervals: ReadonlyArray<readonly [number, number]>): number {
  const normalized: Array<[number, number]> = [];
  for (const [start, end] of intervals) {
    if (isValidSec(start) && isValidSec(end) && end > start) {
      const span = end - start;
      if (span <= MAX_TURN_ACTIVE_SECONDS) {
        normalized.push([start, end]);
      }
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
  return Math.min(MAX_TURN_ACTIVE_SECONDS, Math.max(0, total));
}

export interface ComputeTurnTasksOptions {
  /** Optional fork cutoff: steps at or before this idx belong to a parent conversation and are skipped. */
  minStepIdxExclusive?: number;
  /** Optional per-step generation duration hints (keyed by step idx) so model steps prefer ttft+streaming like HUD. */
  genDurationsByStepIdx?: ReadonlyMap<number, TurnGenerationDurationHint>;
  /** Optional per-execution generation duration hints (keyed by lowercase hex or raw executionId). */
  genDurationsByExecId?: ReadonlyMap<string, TurnGenerationDurationHint>;
}

/**
 * Splits a conversation's step sequence into single-turn tasks bounded by `step_type === 14` (USER_INPUT),
 * computing HUD-parity active execution duration and tool call count for each turn.
 * Steps appearing before the first `USER_INPUT` boundary (e.g., incremental SSH tails) are honestly omitted.
 */
export function computeTurnTasksFromSteps(
  rawSteps: readonly NormalizedTurnStep[] | null | undefined,
  options?: ComputeTurnTasksOptions
): TurnTaskLookup {
  const emptyLookup: TurnTaskLookup = {
    turns: [],
    resolveForGeneration: () => null,
  };
  if (!rawSteps || rawSteps.length === 0) return emptyLookup;

  const minExclusive =
    typeof options?.minStepIdxExclusive === 'number' && Number.isFinite(options.minStepIdxExclusive)
      ? options.minStepIdxExclusive
      : -1;

  const steps = rawSteps
    .filter(s => Number.isSafeInteger(s.idx) && s.idx > minExclusive)
    .sort((a, b) => a.idx - b.idx);
  if (steps.length === 0) return emptyLookup;

  interface MutableTurn {
    turnIndex: number;
    stepIdxStart: number;
    stepIdxEnd: number;
    intervals: Array<readonly [number, number]>;
    unanchoredModelDuration: number;
    toolCalls: number;
  }

  const turns: MutableTurn[] = [];
  const stepIdxToTurn = new Map<number, MutableTurn>();
  const execIdToTurn = new Map<string, MutableTurn>();
  let currentTurn: MutableTurn | null = null;

  for (const step of steps) {
    if (step.stepType === USER_INPUT_STEP_TYPE) {
      currentTurn = {
        turnIndex: step.idx + 1,
        stepIdxStart: step.idx,
        stepIdxEnd: step.idx,
        intervals: [],
        unanchoredModelDuration: 0,
        toolCalls: 0,
      };
      turns.push(currentTurn);
      stepIdxToTurn.set(step.idx, currentTurn);
      continue;
    }

    if (!currentTurn) {
      // Steps before the first observed USER_INPUT boundary (e.g., incremental SSH tail) are skipped cleanly.
      continue;
    }

    if (step.idx > currentTurn.stepIdxEnd) {
      currentTurn.stepIdxEnd = step.idx;
    }
    stepIdxToTurn.set(step.idx, currentTurn);

    const execNorm = typeof step.executionId === 'string' ? step.executionId.trim().toLowerCase() : '';
    if (execNorm && (step.stepType === MODEL_STEP_TYPE || !execIdToTurn.has(execNorm))) {
      execIdToTurn.set(execNorm, currentTurn);
    }

    const start = isValidSec(step.startSec) ? step.startSec : null;
    const end = isValidSec(step.endSec) ? step.endSec : null;
    const hasInterval = start !== null && end !== null && end > start && end - start <= MAX_TURN_ACTIVE_SECONDS;
    const status = typeof step.status === 'number' ? step.status : 3;

    if (step.stepType === MODEL_STEP_TYPE) {
      const hint =
        options?.genDurationsByStepIdx?.get(step.idx) ??
        (execNorm ? options?.genDurationsByExecId?.get(execNorm) : undefined);
      const rawTtft = hint?.ttftSeconds;
      const rawStream = hint?.streamingDurationSeconds;
      const hintDur =
        isValidSec(rawTtft) && isValidSec(rawStream) && rawTtft + rawStream > 0 && rawTtft + rawStream <= MAX_TURN_ACTIVE_SECONDS
          ? rawTtft + rawStream
          : isValidSec(rawStream) && rawStream <= MAX_TURN_ACTIVE_SECONDS
            ? rawStream
            : null;
      const dur = hintDur ?? (hasInterval ? end! - start! : null);
      if (dur !== null && dur > 0 && !ACTIVE_STEP_STATUSES.has(status)) {
        if (start !== null) {
          currentTurn.intervals.push([start, start + dur]);
        } else {
          currentTurn.unanchoredModelDuration += dur;
        }
      }
    } else if (!NON_TOOL_STEP_TYPES.has(step.stepType)) {
      if (!isWaitingSubagentToolName(step.toolCallName)) {
        currentTurn.toolCalls += 1;
        if (hasInterval && !ACTIVE_STEP_STATUSES.has(status)) {
          currentTurn.intervals.push([start!, end!]);
        }
      }
    }
  }

  if (turns.length === 0) return emptyLookup;

  const summaries: ComputedTurnSummary[] = turns.map(t => {
    const merged = mergeTurnDurationIntervals(t.intervals) + t.unanchoredModelDuration;
    const clamped = Math.min(MAX_TURN_ACTIVE_SECONDS, Math.max(0, round1(merged)));
    return {
      turnIndex: t.turnIndex,
      activeSeconds: clamped,
      toolCalls: t.toolCalls,
      stepIdxStart: t.stepIdxStart,
      stepIdxEnd: t.stepIdxEnd,
    };
  });

  const summaryByTurnIndex = new Map<number, ComputedTurnSummary>();
  for (const s of summaries) summaryByTurnIndex.set(s.turnIndex, s);

  const resolveByStepIdx = (idx: number): ComputedTurnSummary | null => {
    const direct = stepIdxToTurn.get(idx);
    if (direct) return summaryByTurnIndex.get(direct.turnIndex) ?? null;
    // Binary search last turn with stepIdxStart <= idx (covers gaps where an intermediate step row wasn't emitted)
    let lo = 0;
    let hi = summaries.length - 1;
    let best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (summaries[mid]!.stepIdxStart <= idx) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (best < 0) return null;
    const candidate = summaries[best]!;
    // Ensure idx is not beyond the next turn's start (guaranteed by binary search) and after cutoff
    return idx > minExclusive ? candidate : null;
  };

  return {
    turns: summaries,
    resolveForGeneration(
      stepIndices: readonly number[] | null | undefined,
      executionId?: string | null
    ): ComputedTurnSummary | null {
      if (Array.isArray(stepIndices) && stepIndices.length > 0) {
        for (const idx of stepIndices) {
          if (Number.isSafeInteger(idx) && idx > minExclusive) {
            const matched = resolveByStepIdx(idx);
            if (matched) return matched;
          }
        }
      }
      if (typeof executionId === 'string' && executionId.trim()) {
        const direct = execIdToTurn.get(executionId.trim().toLowerCase());
        if (direct) return summaryByTurnIndex.get(direct.turnIndex) ?? null;
      }
      return null;
    },
  };
}
