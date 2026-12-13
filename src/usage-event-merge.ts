import { createHash } from 'node:crypto';
import type { LedgerEvent } from './usage-ledger.js';
import { isCompatibleLegacyEventMatch } from './usage-aggregate.js';

const CONFIDENCE_RANK: Record<string, number> = {
  legacy: 1,
  unknown: 2,
  inferred: 3,
  observed: 4,
};

export function confidenceRank(value: unknown): number {
  return typeof value === 'string' && Object.hasOwn(CONFIDENCE_RANK, value) ? CONFIDENCE_RANK[value]! : 0;
}

export function hasAccountIdentity(ev: Partial<LedgerEvent>): boolean {
  return Boolean(ev.account_id || ev.account_email);
}

export function areAccountIdentitiesCompatible(
  a: Pick<LedgerEvent, 'account_id' | 'account_email'>,
  b: Pick<LedgerEvent, 'account_id' | 'account_email'>,
): boolean {
  const idA = typeof a.account_id === 'string' ? a.account_id.trim() : '';
  const idB = typeof b.account_id === 'string' ? b.account_id.trim() : '';
  if (idA && idB && idA !== idB) return false;
  const emA = typeof a.account_email === 'string' ? a.account_email.trim().toLowerCase() : '';
  const emB = typeof b.account_email === 'string' ? b.account_email.trim().toLowerCase() : '';
  if (emA && emB && emA !== emB) return false;
  return true;
}

export function isUnknownModelLabel(model: string | undefined): boolean {
  if (!model) return true;
  const lower = model.trim().toLowerCase();
  return !lower || lower === 'unknown' || lower === 'unknown model' || lower === '未知模型';
}

export function computeEmptyExecutionEventKey(
  sourceId: string,
  generationIndex: number,
  environmentId?: string,
): string {
  const cleanEnv = typeof environmentId === 'string' ? environmentId.trim() : '';
  if (cleanEnv && cleanEnv !== 'local') {
    return createHash('sha256').update(JSON.stringify([sourceId, generationIndex, '', cleanEnv])).digest('hex');
  }
  return createHash('sha256').update(JSON.stringify([sourceId, generationIndex, ''])).digest('hex');
}

export function computeEmptyExecutionCandidateKeys(
  sourceId: string,
  generationIndex: number,
  environmentId?: string,
): string[] {
  const keys = [computeEmptyExecutionEventKey(sourceId, generationIndex)];
  const cleanEnv = typeof environmentId === 'string' ? environmentId.trim() : '';
  if (cleanEnv && cleanEnv !== 'local') {
    const envKey = computeEmptyExecutionEventKey(sourceId, generationIndex, cleanEnv);
    if (!keys.includes(envKey)) keys.push(envKey);
  }
  return keys;
}

export function isCompatibleExecutionBackfillMatch(withExec: LedgerEvent, withoutExec: LedgerEvent): boolean {
  const srcA = typeof withExec.source_id === 'string' ? withExec.source_id.trim() : '';
  const srcB = typeof withoutExec.source_id === 'string' ? withoutExec.source_id.trim() : '';
  if (!srcA || srcA !== srcB) return false;
  if (
    typeof withExec.generation_index !== 'number' ||
    !Number.isSafeInteger(withExec.generation_index) ||
    withExec.generation_index !== withoutExec.generation_index
  ) {
    return false;
  }
  const execA = typeof withExec.execution === 'string' ? withExec.execution.trim() : '';
  const execB = typeof withoutExec.execution === 'string' ? withoutExec.execution.trim() : '';
  if (!execA || execB) return false;
  if (!isCompatibleLegacyEventMatch(withExec, withoutExec)) return false;
  if (!isUnknownModelLabel(withExec.model) && !isUnknownModelLabel(withoutExec.model) && withExec.model !== withoutExec.model) {
    return false;
  }
  return true;
}

export function olderObservationEnrichesNewer(newer: LedgerEvent, older: LedgerEvent): boolean {
  if (newer.streaming_duration_seconds === undefined && older.streaming_duration_seconds !== undefined) return true;
  if (newer.ttft_seconds === undefined && older.ttft_seconds !== undefined) return true;
  if (newer.turn_index === undefined && older.turn_index !== undefined) return true;
  if (older.turn_active_seconds !== undefined && (newer.turn_active_seconds === undefined || older.turn_active_seconds > newer.turn_active_seconds)) return true;
  if (older.turn_tool_calls !== undefined && (newer.turn_tool_calls === undefined || older.turn_tool_calls > newer.turn_tool_calls)) return true;
  if (!newer.thinking_effort && Boolean(older.thinking_effort)) return true;
  if (newer.thinking_effort === 'thinking' && Boolean(older.thinking_effort) && older.thinking_effort !== 'thinking') return true;
  if (newer.timestamp_seconds <= 0 && older.timestamp_seconds > 0) return true;
  if (newer.timestamp_seconds > 0 && newer.timestamp_seconds === older.timestamp_seconds && !newer.timestamp_kind && Boolean(older.timestamp_kind)) return true;
  if (!newer.execution && Boolean(older.execution)) return true;
  if (!newer.trajectory_id && Boolean(older.trajectory_id)) return true;
  if (!newer.environment_kind && Boolean(older.environment_kind)) return true;
  const newerRank = confidenceRank(newer.account_confidence);
  const olderRank = confidenceRank(older.account_confidence);
  const newerHasId = hasAccountIdentity(newer);
  const olderHasId = hasAccountIdentity(older);
  if (olderRank > newerRank && olderHasId) return true;
  if (olderRank === newerRank && olderHasId) {
    if (!newerHasId) return true;
    // Never cross-stitch fields across conflicting explicit account identities
    if (
      areAccountIdentitiesCompatible(newer, older) &&
      ((!newer.account_id && Boolean(older.account_id)) ||
        (!newer.account_email && Boolean(older.account_email)) ||
        (Boolean(older.account_type) &&
          older.account_type !== 'unknown' &&
          (!newer.account_type || newer.account_type === 'unknown')))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 统一合并旧观测元数据到目标事件（同时供主线程 `usage.ts` 与 Worker `usage-ledger-worker.ts` 复用，消除双路径漂移）。
 * 返回 `true` 表示 `target` 至少有一个字段发生更新。
 */
export function mergeOlderObservationInPlace(
  target: LedgerEvent,
  older: LedgerEvent,
  options?: { preserveTargetEnvironment?: boolean },
): boolean {
  let changed = false;

  if (older.ingested_at && (!target.ingested_at || older.ingested_at < target.ingested_at)) {
    target.ingested_at = older.ingested_at;
    changed = true;
  }

  const targetRank = confidenceRank(target.account_confidence);
  const olderRank = confidenceRank(older.account_confidence);
  const targetHasId = hasAccountIdentity(target);
  const olderHasId = hasAccountIdentity(older);

  if (olderRank > targetRank && olderHasId) {
    target.account_id = older.account_id;
    target.account_email = older.account_email;
    target.account_confidence = older.account_confidence;
    if (older.account_type && older.account_type !== 'unknown') {
      target.account_type = older.account_type;
    }
    changed = true;
  } else if (olderRank === targetRank && olderHasId) {
    if (!targetHasId) {
      if (older.account_id) target.account_id = older.account_id;
      if (older.account_email) target.account_email = older.account_email;
      if (older.account_type && older.account_type !== 'unknown' && (!target.account_type || target.account_type === 'unknown')) {
        target.account_type = older.account_type;
      }
      changed = true;
    } else if (areAccountIdentitiesCompatible(target, older)) {
      if (!target.account_id && older.account_id) {
        target.account_id = older.account_id;
        changed = true;
      }
      if (!target.account_email && older.account_email) {
        target.account_email = older.account_email;
        changed = true;
      }
      if (older.account_type && older.account_type !== 'unknown' && (!target.account_type || target.account_type === 'unknown')) {
        target.account_type = older.account_type;
        changed = true;
      }
    }
  }

  if (target.timestamp_seconds <= 0 && older.timestamp_seconds > 0) {
    target.timestamp_seconds = older.timestamp_seconds;
    if (older.timestamp_kind) target.timestamp_kind = older.timestamp_kind;
    changed = true;
  } else if (
    target.timestamp_seconds > 0 &&
    target.timestamp_seconds === older.timestamp_seconds &&
    !target.timestamp_kind &&
    older.timestamp_kind
  ) {
    target.timestamp_kind = older.timestamp_kind;
    changed = true;
  }

  if (!target.thinking_effort && older.thinking_effort) {
    target.thinking_effort = older.thinking_effort;
    changed = true;
  } else if (target.thinking_effort === 'thinking' && older.thinking_effort && older.thinking_effort !== 'thinking') {
    target.thinking_effort = older.thinking_effort;
    changed = true;
  }

  if (target.streaming_duration_seconds === undefined && older.streaming_duration_seconds !== undefined) {
    target.streaming_duration_seconds = older.streaming_duration_seconds;
    changed = true;
  }
  if (target.ttft_seconds === undefined && older.ttft_seconds !== undefined) {
    target.ttft_seconds = older.ttft_seconds;
    changed = true;
  }
  if (target.turn_index === undefined && older.turn_index !== undefined) {
    target.turn_index = older.turn_index;
    changed = true;
  }
  if (
    older.turn_active_seconds !== undefined &&
    (target.turn_active_seconds === undefined || older.turn_active_seconds > target.turn_active_seconds)
  ) {
    target.turn_active_seconds = older.turn_active_seconds;
    changed = true;
  }
  if (
    older.turn_tool_calls !== undefined &&
    (target.turn_tool_calls === undefined || older.turn_tool_calls > target.turn_tool_calls)
  ) {
    target.turn_tool_calls = older.turn_tool_calls;
    changed = true;
  }

  const preserveEnv = options?.preserveTargetEnvironment !== false;
  if (preserveEnv) {
    if (!target.environment_kind && older.environment_kind) {
      target.environment_kind = older.environment_kind;
      if (older.environment_id !== undefined) target.environment_id = older.environment_id;
      if (older.environment_label !== undefined) target.environment_label = older.environment_label;
      changed = true;
    }
    if (!target.trajectory_id && older.trajectory_id) {
      target.trajectory_id = older.trajectory_id;
      changed = true;
    }
    if (!target.execution && older.execution) {
      target.execution = older.execution;
      changed = true;
    }
  } else {
    if (older.environment_kind && older.environment_kind !== target.environment_kind) {
      target.environment_kind = older.environment_kind;
      changed = true;
    }
    if (older.environment_id && older.environment_id !== target.environment_id) {
      target.environment_id = older.environment_id;
      changed = true;
    }
    if (older.environment_label && older.environment_label !== target.environment_label) {
      target.environment_label = older.environment_label;
      changed = true;
    }
    if (older.trajectory_id && older.trajectory_id !== target.trajectory_id) {
      target.trajectory_id = older.trajectory_id;
      changed = true;
    }
    if (older.execution && !target.execution) {
      target.execution = older.execution;
      changed = true;
    }
  }

  return changed;
}

export function mergeOlderObservationIntoNewer(
  newer: LedgerEvent,
  older: LedgerEvent,
  options?: { preserveTargetEnvironment?: boolean },
): LedgerEvent | null {
  const next: LedgerEvent = { ...newer };
  return mergeOlderObservationInPlace(next, older, options) ? next : null;
}
