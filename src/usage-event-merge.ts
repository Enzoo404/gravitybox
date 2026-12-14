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
  aliasEnvironmentIds?: ReadonlyArray<string>,
): string[] {
  const keys = [computeEmptyExecutionEventKey(sourceId, generationIndex)];
  const appendEnv = (raw?: string) => {
    const clean = typeof raw === 'string' ? raw.trim() : '';
    if (!clean || clean === 'local') return;
    const envKey = computeEmptyExecutionEventKey(sourceId, generationIndex, clean);
    if (!keys.includes(envKey)) keys.push(envKey);
  };
  appendEnv(environmentId);
  if (Array.isArray(aliasEnvironmentIds)) {
    for (const aliasEnv of aliasEnvironmentIds) appendEnv(aliasEnv);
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

const MAX_ALIAS_ENVIRONMENT_IDS = 16;

function normalizedNonEmptyString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * F09: 统一内存路径与 SQLite 路径对同一逻辑记录的观测优先级判定，消除同毫秒平局时的双路径漂移：
 * 1) 严格更新的 `source_observed_at` 胜出；
 * 2) 严格更旧的 `source_observed_at` 不得覆写业务数值（仅补缺失元数据）；
 * 3) 同毫秒平局且仅一方携带显式 `execution` 时，优先保留具备显式执行 ID 的业务数值（与数组顺序无关）；
 * 4) 同毫秒且执行 ID 证据对等时，允许后到观测更新，保持内存与 SQLite 完全一致。
 */
export function shouldIncomingEventReplaceValues(
  existing: Pick<LedgerEvent, 'source_observed_at' | 'execution'>,
  incoming: Pick<LedgerEvent, 'source_observed_at' | 'execution'>,
  existingObservedAtOverride?: number,
): boolean {
  const extObs = existingObservedAtOverride !== undefined
    ? existingObservedAtOverride
    : Number(existing.source_observed_at ?? 0);
  const incObs = Number(incoming.source_observed_at ?? 0);
  if (incObs > extObs) return true;
  if (incObs < extObs) return false;
  const extHasExec = Boolean(normalizedNonEmptyString(existing.execution));
  const incHasExec = Boolean(normalizedNonEmptyString(incoming.execution));
  if (extHasExec !== incHasExec) {
    return incHasExec;
  }
  return true;
}

/**
 * 合并已证实共用同一主记录的同机别名环境 ID：
 * 1) 始终继承 `sources` 中已经持久化/确认过的 `alias_environment_ids`；
 * 2) 仅当 `target` 与某条 `source` 携带相同且非空的显式 `execution` 时，才允许把 `source.environment_id`
 *    （或被替换掉的 `extraConfirmedEnvIds`）登记为 `target` 的已证实别名环境。
 * 不同主机若从未通过相同显式 `execution` 证实共用主记录，绝不记录关联。
 */
export function mergeConfirmedAliasEnvironments(
  target: LedgerEvent,
  sources: ReadonlyArray<LedgerEvent | undefined | null>,
  extraConfirmedEnvIds: ReadonlyArray<string | undefined> = [],
): boolean {
  const targetEnv = normalizedNonEmptyString(target.environment_id);
  const targetExec = normalizedNonEmptyString(target.execution);
  const existing = Array.isArray(target.alias_environment_ids)
    ? target.alias_environment_ids.map(normalizedNonEmptyString).filter((id) => id && id !== targetEnv)
    : [];
  const merged = new Set<string>(existing);

  for (const src of sources) {
    if (!src) continue;
    if (Array.isArray(src.alias_environment_ids)) {
      for (const rawId of src.alias_environment_ids) {
        const clean = normalizedNonEmptyString(rawId);
        if (clean && clean !== targetEnv) merged.add(clean);
      }
    }
    const srcExec = normalizedNonEmptyString(src.execution);
    const srcEnv = normalizedNonEmptyString(src.environment_id);
    if (targetExec && srcExec && targetExec === srcExec && srcEnv && srcEnv !== targetEnv) {
      merged.add(srcEnv);
    }
  }
  for (const rawExtra of extraConfirmedEnvIds) {
    const clean = normalizedNonEmptyString(rawExtra);
    if (clean && clean !== targetEnv) merged.add(clean);
  }

  const nextList = [...merged].sort().slice(0, MAX_ALIAS_ENVIRONMENT_IDS);
  const prevList = Array.isArray(target.alias_environment_ids) ? target.alias_environment_ids : [];
  const changed =
    nextList.length !== prevList.length || nextList.some((id, idx) => id !== prevList[idx]);
  if (nextList.length > 0) {
    target.alias_environment_ids = nextList;
  } else if ('alias_environment_ids' in target) {
    delete target.alias_environment_ids;
  }
  return changed;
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
  // 相同显式 execution 带来的新同机别名环境或已有别名表补全
  const newerEnv = normalizedNonEmptyString(newer.environment_id);
  const olderEnv = normalizedNonEmptyString(older.environment_id);
  const newerExec = normalizedNonEmptyString(newer.execution);
  const olderExec = normalizedNonEmptyString(older.execution);
  const existingAliases = new Set(Array.isArray(newer.alias_environment_ids) ? newer.alias_environment_ids : []);
  if (newerExec && olderExec && newerExec === olderExec && olderEnv && olderEnv !== newerEnv && !existingAliases.has(olderEnv)) {
    return true;
  }
  if (Array.isArray(older.alias_environment_ids)) {
    for (const aliasEnv of older.alias_environment_ids) {
      const clean = normalizedNonEmptyString(aliasEnv);
      if (clean && clean !== newerEnv && !existingAliases.has(clean)) return true;
    }
  }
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

  const prevTargetEnv = normalizedNonEmptyString(target.environment_id);
  const targetExecBefore = normalizedNonEmptyString(target.execution);
  const olderExec = normalizedNonEmptyString(older.execution);
  const sameExplicitExec = Boolean(targetExecBefore && olderExec && targetExecBefore === olderExec);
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

  if (mergeConfirmedAliasEnvironments(target, [older], sameExplicitExec ? [prevTargetEnv] : [])) {
    changed = true;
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
