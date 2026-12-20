import { createHash } from 'node:crypto';
import { cleanHostLabel, sanitizeHostLabel } from './ssh-context.js';

export type RemoteAccountConfidence = 'observed' | 'inferred' | 'unknown';
export type RemoteAccountType = 'consumer' | 'enterprise_vertex' | 'unknown';

export interface RemoteObservationSegment {
  startedAt: number;
  lastObservedAt: number;
  disconnectedAt?: number;
  accountKey: string;
  accountId?: string;
  email?: string;
  accountType: RemoteAccountType;
}

export interface RemoteSyncedTrajectoryRecord {
  source_id: string;
  last_modified_sec: number;
  synced_at_sec: number;
}

export interface RemoteObservationEnvironmentRecord {
  environment_id: string;
  host_label: string;
  first_observed_at: number;
  updated_at: number;
  last_heartbeat_at?: number;
  last_attempted_at?: number;
  segments: RemoteObservationSegment[];
  recent_trajectories: RemoteSyncedTrajectoryRecord[];
}

export interface RemoteAttributionResult {
  account_confidence: RemoteAccountConfidence;
  account_id?: string;
  account_email?: string;
  account_type?: RemoteAccountType;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function normalizeRemoteAccountType(raw: unknown): RemoteAccountType {
  if (raw === 'consumer' || raw === 'enterprise_vertex') return raw;
  return 'unknown';
}

export function normalizePositiveUnixSec(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0;
  return Math.floor(raw);
}

/**
 * 判断展示用主机标签是否为空或缺省占位值（`ssh-host` 等），此类标签不得作为独立环境身份归并依据。
 */
export function isGenericRemoteHostLabel(hostLabel: string | undefined): boolean {
  const clean = typeof hostLabel === 'string' ? hostLabel.trim().toLowerCase() : '';
  return (
    !clean ||
    clean === 'ssh-host' ||
    clean === 'ssh host' ||
    clean === 'ssh' ||
    clean === 'remote' ||
    clean === 'localhost' ||
    clean === '127.0.0.1' ||
    clean === '::1' ||
    clean === 'unknown'
  );
}

/**
 * 基于稳定标识（`machineId` / 连接标识）或规范化主机标签生成稳定的远端环境 ID：`ssh:<12位sha256>`。
 */
export function buildRemoteEnvironmentId(hostLabel: string, stableIdentity?: string): string {
  const cleanStable = typeof stableIdentity === 'string' ? stableIdentity.trim().toLowerCase() : '';
  if (cleanStable) {
    return `ssh:${sha256Hex(JSON.stringify(['ssh-env-id', cleanStable])).slice(0, 12)}`;
  }
  const normalizedHostLabel = (cleanHostLabel(hostLabel) || sanitizeHostLabel(hostLabel)).toLowerCase();
  return `ssh:${sha256Hex(JSON.stringify(['ssh-env', normalizedHostLabel])).slice(0, 12)}`;
}

/**
 * 为会话解析远端环境 ID：
 * - 优先使用可验证的 `machineId`（可信同机身份，跨端口/多 SSH 别名统一归属）；
 * - 未验证身份（无 `machineId`）时按精确 `remoteKey` 永久稳定隔离，绝不按同名展示标签合并或随其他窗口上下线抖动；
 * - 仅在历史回退且既无 `machineId` 又无 `remoteKey` 时按规范化主机标签生成。
 */
export function resolveSessionRemoteEnvironmentId(opts: {
  hostLabel?: string;
  machineId?: string;
  remoteKey?: string;
}): string {
  const cleanMachine = typeof opts.machineId === 'string' ? opts.machineId.trim() : '';
  if (cleanMachine) {
    return buildRemoteEnvironmentId(opts.hostLabel || 'ssh-host', cleanMachine);
  }
  const cleanRemoteKey = typeof opts.remoteKey === 'string' ? opts.remoteKey.trim() : '';
  if (cleanRemoteKey) {
    return buildRemoteEnvironmentId(opts.hostLabel || 'ssh-host', `conn:${cleanRemoteKey}`);
  }
  return buildRemoteEnvironmentId(opts.hostLabel || 'ssh-host');
}

/**
 * 为存在明确身份/指标冲突的同源事件生成确定性环境隔离物理键，避免静默覆写原执行归属与用量。
 */
export function buildConflictScopedEventKey(baseEventKey: string, scopeId: string): string {
  return sha256Hex(JSON.stringify(['conflict-scoped', baseEventKey, scopeId.trim() || 'conflict']));
}

/**
 * 为存在跨环境身份/指标冲突的事件计算确定性隔离物理键：
 * 仅依赖稳定环境/账号维度（不包含可变 Token 计数），避免同一记录 Token 修订或身份补齐时分裂新行。
 */
export function resolveConflictScopedEventKey(
  baseEventKey: string,
  event: {
    account_id?: string;
    account_email?: string;
    account_confidence?: string;
    environment_id?: string;
    model?: string;
    input_tokens?: number;
    output_tokens?: number;
    cached_tokens?: number;
    cache_write_tokens?: number;
  },
): string {
  const isFirm = (c?: string) => c !== 'inferred' && c !== 'unknown' && c !== 'legacy';
  const firmAcct = isFirm(event.account_confidence)
    ? (event.account_id ?? '').trim() || (event.account_email ?? '').trim().toLowerCase()
    : '';
  const cleanEnv = (event.environment_id ?? '').trim();
  const conflictScope = cleanEnv
    ? firmAcct
      ? `env:${cleanEnv}|acct:${firmAcct}`
      : `env:${cleanEnv}`
    : firmAcct
      ? `acct:${firmAcct}`
      : 'conflict';
  return buildConflictScopedEventKey(baseEventKey, conflictScope);
}

export interface ConflictMatchEventLike {
  source_id?: string;
  generation_index?: number;
  trajectory_id?: string;
  execution?: string;
  account_id?: string;
  account_email?: string;
  account_confidence?: string;
  environment_id?: string;
  alias_environment_ids?: string[];
  model?: string;
  timestamp_seconds?: number;
  input_tokens?: number;
  output_tokens?: number;
  cached_tokens?: number;
  cache_write_tokens?: number;
}

/**
 * 在同逻辑槽位（`source_id` + `generation_index` + `execution`）的既有物理行中，
 * 按确定性优先级查找与当前冲突事件兼容的目标物理行：
 * 1. 同 `environment_id` 优先（支持同环境 Token 修订与身份升级原地更新）；
 * 2. 跨环境但 `areSameKeyEventsCompatible` 兼容（支持同机多 SSH 别名去重）；
 * 3. `observed_at` 较新优先，最后按 `event_key` 字典序兜底。
 */
export function selectCompatibleConflictCandidate<
  T extends {
    event_key: string;
    event: ConflictMatchEventLike;
    observed_at?: number;
  },
>(baseEventKey: string, incoming: ConflictMatchEventLike, candidates: readonly T[]): T | null {
  const incomingExec = (incoming.execution ?? '').trim();
  const incomingEnv = (incoming.environment_id ?? '').trim();
  let best: T | null = null;
  let bestSameEnv = false;
  let bestObservedAt = -1;

  for (const cand of candidates) {
    if (!cand.event_key || cand.event_key === baseEventKey) continue;
    const candExec = (cand.event.execution ?? '').trim();
    if (candExec !== incomingExec) continue;
    if (!areSameKeyEventsCompatible(cand.event, incoming)) continue;

    const candEnv = (cand.event.environment_id ?? '').trim();
    const sameEnv = Boolean(incomingEnv && candEnv && incomingEnv === candEnv);
    const observedAt = Number(cand.observed_at ?? 0);

    if (
      !best ||
      (sameEnv !== bestSameEnv
        ? sameEnv
        : observedAt !== bestObservedAt
          ? observedAt > bestObservedAt
          : cand.event_key < best.event_key)
    ) {
      best = cand;
      bestSameEnv = sameEnv;
      bestObservedAt = observedAt;
    }
  }
  return best;
}

/**
 * 判断两条同 `event_key` 的事件是否代表同一合法执行的去重/补齐（如单机多 SSH 别名）：
 * - 明确不同的账号归属互不兼容；
 * - 跨不同 `environment_id` 时，要求时间戳、已解析模型与 Token 计数一致才允许合并。
 */
export function areSameKeyEventsCompatible(a: ConflictMatchEventLike, b: ConflictMatchEventLike): boolean {
  const isFirm = (c?: string) => c !== 'inferred' && c !== 'unknown' && c !== 'legacy';
  if (isFirm(a.account_confidence) && isFirm(b.account_confidence)) {
    const idA = (a.account_id ?? '').trim();
    const idB = (b.account_id ?? '').trim();
    if (idA && idB && idA !== idB) return false;
    const emA = (a.account_email ?? '').trim().toLowerCase();
    const emB = (b.account_email ?? '').trim().toLowerCase();
    if (emA && emB && emA !== emB) return false;
  }
  const envA = (a.environment_id ?? '').trim();
  const envB = (b.environment_id ?? '').trim();
  if (envA && envB && envA !== envB) {
    const tsA = Number(a.timestamp_seconds ?? 0);
    const tsB = Number(b.timestamp_seconds ?? 0);
    if (tsA > 0 && tsB > 0 && tsA !== tsB) return false;
    const isUnknownModel = (m?: string) => {
      const lower = (m ?? '').trim().toLowerCase();
      return !lower || lower === 'unknown' || lower === 'unknown model' || lower === '未知模型';
    };
    if (!isUnknownModel(a.model) && !isUnknownModel(b.model) && a.model !== b.model) return false;
    const tokA = [a.input_tokens ?? 0, a.output_tokens ?? 0, a.cached_tokens ?? 0, a.cache_write_tokens ?? 0];
    const tokB = [b.input_tokens ?? 0, b.output_tokens ?? 0, b.cached_tokens ?? 0, b.cache_write_tokens ?? 0];
    if (tokA.some((v, i) => v !== tokB[i])) {
      const execA = (a.execution ?? '').trim();
      const execB = (b.execution ?? '').trim();
      const aliasConfirmed = Boolean(
        (Array.isArray(a.alias_environment_ids) && a.alias_environment_ids.includes(envB)) ||
          (Array.isArray(b.alias_environment_ids) && b.alias_environment_ids.includes(envA)),
      );
      const srcA = (a.source_id ?? '').trim();
      const srcB = (b.source_id ?? '').trim();
      const srcCompatible = !srcA || !srcB || srcA === srcB;
      const genCompatible =
        a.generation_index === undefined ||
        b.generation_index === undefined ||
        a.generation_index === b.generation_index;
      const trajA = (a.trajectory_id ?? '').trim();
      const trajB = (b.trajectory_id ?? '').trim();
      const trajCompatible = !trajA || !trajB || trajA === trajB;
      const confirmedAliasRevision = Boolean(
        aliasConfirmed &&
          execA &&
          execB &&
          execA === execB &&
          tsA > 0 &&
          tsB > 0 &&
          tsA === tsB &&
          srcCompatible &&
          genCompatible &&
          trajCompatible,
      );
      if (!confirmedAliasRevision) return false;
    }
  }
  return true;
}

/**
 * 基于远端轨迹锚点生成稳定的远端 source_id（与 SSH 别名/端口/本地文件 inode 解耦）。
 */
export function buildRemoteTrajectorySourceId(trajectoryAnchor: string): string {
  return sha256Hex(JSON.stringify(['ssh', trajectoryAnchor]));
}

/**
 * 生成与可变 Token 数、模型解耦的事件主键：
 * - 具备显式 `executionId` 时与 SSH 别名/主机解耦，确保同机换别名连接不双计；
 * - 缺少 `executionId` 时纳入 `environmentId` 隔离，防止多台 SSH 主机从同一轨迹副本独立续写时发生主键碰撞。
 */
export function buildRemoteEventKey(
  remoteSourceId: string,
  genIdx: number,
  executionId?: string,
  environmentId?: string,
): string {
  const cleanExec = typeof executionId === 'string' ? executionId.trim() : '';
  if (cleanExec) {
    return sha256Hex(JSON.stringify([remoteSourceId, genIdx, cleanExec]));
  }
  const cleanEnv = typeof environmentId === 'string' ? environmentId.trim() : '';
  if (cleanEnv) {
    return sha256Hex(JSON.stringify([remoteSourceId, genIdx, '', cleanEnv]));
  }
  return sha256Hex(JSON.stringify([remoteSourceId, genIdx, '']));
}
