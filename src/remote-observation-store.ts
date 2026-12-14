import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicJson } from './files.js';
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

function normalizePositiveUnixSec(raw: unknown): number {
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
 * 为会话解析远端环境 ID：优先使用可验证的 `machineId`；对缺少主机名的通用连接按 `remoteKey` 隔离。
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
  if (isGenericRemoteHostLabel(opts.hostLabel) && opts.remoteKey?.trim()) {
    return buildRemoteEnvironmentId(opts.hostLabel || 'ssh-host', `conn:${opts.remoteKey.trim()}`);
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
    ? ((event.account_id ?? '').trim() || (event.account_email ?? '').trim().toLowerCase())
    : '';
  const cleanEnv = (event.environment_id ?? '').trim();
  const conflictScope = cleanEnv
    ? (firmAcct ? `env:${cleanEnv}|acct:${firmAcct}` : `env:${cleanEnv}`)
    : (firmAcct ? `acct:${firmAcct}` : 'conflict');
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
export function selectCompatibleConflictCandidate<T extends {
  event_key: string;
  event: ConflictMatchEventLike;
  observed_at?: number;
}>(
  baseEventKey: string,
  incoming: ConflictMatchEventLike,
  candidates: readonly T[],
): T | null {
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
      (sameEnv !== bestSameEnv ? sameEnv : (
        observedAt !== bestObservedAt
          ? observedAt > bestObservedAt
          : cand.event_key < best.event_key
      ))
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
export function areSameKeyEventsCompatible(
  a: ConflictMatchEventLike,
  b: ConflictMatchEventLike,
): boolean {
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
      // F06: 仅当双方已通过相同显式 execution 实证过同机别名关系，且来源/代次/轨迹/有效时间戳完全一致时，
      // 允许已确认别名对同一笔记录执行流式用量修订（同时让旧观测回放走正常的观测时间防倒退逻辑）。
      const execA = (a.execution ?? '').trim();
      const execB = (b.execution ?? '').trim();
      const aliasConfirmed = Boolean(
        (Array.isArray(a.alias_environment_ids) && a.alias_environment_ids.includes(envB)) ||
        (Array.isArray(b.alias_environment_ids) && b.alias_environment_ids.includes(envA))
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
        trajCompatible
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
  environmentId?: string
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

interface DiskSegment {
  started_at: number;
  last_observed_at: number;
  disconnected_at?: number;
  account_id?: string;
  email?: string;
  account_type: RemoteAccountType;
}

interface DiskEnvironmentEntry {
  environment_id: string;
  host_label: string;
  first_observed_at: number;
  updated_at: number;
  segments: DiskSegment[];
  recent_trajectories?: RemoteSyncedTrajectoryRecord[];
}

/**
 * SSH 远端账号观测时间线存储（持久化到 `<stateDir>/usage-remote-observations.json`）。
 * 与本机 `usage-account-observations.json` 严格隔离，按 `environment_id` 独立维护。
 */
export class RemoteAccountObservationStore {
  private readonly filePath?: string;
  private readonly maxEnvironments: number;
  private readonly maxSegmentsPerEnvironment: number;
  private readonly maxRecentTrajectoriesPerEnvironment: number;
  private loaded = false;
  private environments = new Map<string, RemoteObservationEnvironmentRecord>();
  private dirty = false;
  private lastHeartbeatPersistAtByEnv = new Map<string, number>();
  private writeChain: Promise<void> = Promise.resolve();
  private pendingWrite?: Promise<void>;

  constructor(options?: {
    stateDir?: string;
    filePath?: string;
    maxEnvironments?: number;
    maxSegmentsPerEnvironment?: number;
    maxRecentTrajectoriesPerEnvironment?: number;
  }) {
    this.filePath =
      options?.filePath ??
      (options?.stateDir ? join(options.stateDir, 'usage-remote-observations.json') : undefined);
    this.maxEnvironments = Math.max(1, Math.floor(options?.maxEnvironments ?? 64));
    this.maxSegmentsPerEnvironment = Math.max(2, Math.floor(options?.maxSegmentsPerEnvironment ?? 200));
    this.maxRecentTrajectoriesPerEnvironment = Math.max(
      1,
      Math.floor(options?.maxRecentTrajectoriesPerEnvironment ?? 100)
    );
  }

  get path(): string | undefined {
    return this.filePath;
  }

  async load(): Promise<void> {
    this.ensureLoaded();
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.filePath) return;
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as {
        version?: number;
        environments?: Record<string, unknown>;
      };
      if (!raw || raw.version !== 1 || !raw.environments || typeof raw.environments !== 'object') {
        return;
      }
      for (const [envId, rawEnvUnknown] of Object.entries(raw.environments)) {
        if (!envId || !rawEnvUnknown || typeof rawEnvUnknown !== 'object') continue;
        const rawEnv = rawEnvUnknown as Record<string, unknown>;
        const segments: RemoteObservationSegment[] = [];
        if (Array.isArray(rawEnv.segments)) {
          for (const itemUnknown of rawEnv.segments) {
            if (!itemUnknown || typeof itemUnknown !== 'object') continue;
            const item = itemUnknown as Record<string, unknown>;
            const startedAt = normalizePositiveUnixSec(item.started_at);
            const lastObservedAt = Math.max(startedAt, normalizePositiveUnixSec(item.last_observed_at));
            if (startedAt <= 0) continue;
            const email = typeof item.email === 'string' && item.email.trim() ? item.email.trim() : undefined;
            const accountId =
              typeof item.account_id === 'string' && item.account_id.trim()
                ? item.account_id.trim()
                : undefined;
            const accountKey = email ? email.toLowerCase() : accountId;
            if (!accountKey) continue;
            // 从磁盘恢复的未闭合段属于上一进程周期，默认于其最后观测时间闭合，避免跨重启停机期被误判为持续在线观测。
            const rawDisconnected = normalizePositiveUnixSec(item.disconnected_at);
            const disconnectedAt = rawDisconnected > 0 ? Math.max(lastObservedAt, rawDisconnected) : lastObservedAt;
            segments.push({
              startedAt,
              lastObservedAt,
              disconnectedAt,
              accountKey,
              ...(accountId ? { accountId } : {}),
              ...(email ? { email } : {}),
              accountType: normalizeRemoteAccountType(item.account_type),
            });
          }
        }
        segments.sort((a, b) => a.startedAt - b.startedAt);
        const boundedSegments = segments.slice(-this.maxSegmentsPerEnvironment);
        const firstObserved = normalizePositiveUnixSec(rawEnv.first_observed_at);
        const earliestSeg = boundedSegments[0]?.startedAt ?? 0;
        const resolvedFirst =
          firstObserved > 0 && earliestSeg > 0
            ? Math.min(firstObserved, earliestSeg)
            : firstObserved || earliestSeg;
        if (resolvedFirst <= 0 && boundedSegments.length === 0) continue;
        const recentTrajectories: RemoteSyncedTrajectoryRecord[] = [];
        if (Array.isArray(rawEnv.recent_trajectories)) {
          for (const trUnknown of rawEnv.recent_trajectories) {
            if (!trUnknown || typeof trUnknown !== 'object') continue;
            const tr = trUnknown as Record<string, unknown>;
            if (typeof tr.source_id !== 'string' || !tr.source_id) continue;
            recentTrajectories.push({
              source_id: tr.source_id,
              last_modified_sec:
                typeof tr.last_modified_sec === 'number' && Number.isFinite(tr.last_modified_sec) && tr.last_modified_sec >= 0
                  ? tr.last_modified_sec
                  : 0,
              synced_at_sec: normalizePositiveUnixSec(tr.synced_at_sec),
            });
          }
        }
        const updatedAt = Math.max(
          normalizePositiveUnixSec(rawEnv.updated_at),
          boundedSegments.at(-1)?.disconnectedAt ?? boundedSegments.at(-1)?.lastObservedAt ?? resolvedFirst
        );
        this.environments.set(envId, {
          environment_id: envId,
          host_label: sanitizeHostLabel(rawEnv.host_label) || 'ssh-host',
          first_observed_at: resolvedFirst,
          updated_at: updatedAt,
          segments: boundedSegments,
          recent_trajectories: recentTrajectories.slice(-this.maxRecentTrajectoriesPerEnvironment),
        });
      }
      this.pruneEnvironments();
    } catch {
      // 忽略首次不存在或损坏的历史文件，保持安全空状态
    }
  }

  private pruneEnvironments(): void {
    if (this.environments.size <= this.maxEnvironments) return;
    const sorted = [...this.environments.entries()].sort((a, b) => b[1].updated_at - a[1].updated_at);
    this.environments = new Map(sorted.slice(0, this.maxEnvironments));
  }

  listEnvironments(): Array<{ environmentId: string; hostLabel: string; updatedAt: number; lastSyncedAt?: number }> {
    this.ensureLoaded();
    const out: Array<{ environmentId: string; hostLabel: string; updatedAt: number; lastSyncedAt?: number }> = [];
    for (const env of this.environments.values()) {
      let lastSyncedAt = 0;
      for (const tr of env.recent_trajectories) {
        if (tr.synced_at_sec > lastSyncedAt) lastSyncedAt = tr.synced_at_sec;
      }
      out.push({
        environmentId: env.environment_id,
        hostLabel: cleanHostLabel(env.host_label) || env.host_label,
        updatedAt: env.updated_at,
        ...(lastSyncedAt > 0 ? { lastSyncedAt } : {}),
      });
    }
    return out;
  }

  private serializeForDisk(): { version: 1; environments: Record<string, DiskEnvironmentEntry> } {
    const sortedIds = [...this.environments.keys()].sort();
    const environments: Record<string, DiskEnvironmentEntry> = Object.create(null);
    for (const envId of sortedIds) {
      const rec = this.environments.get(envId);
      if (!rec) continue;
      environments[envId] = {
        environment_id: rec.environment_id,
        host_label: sanitizeHostLabel(rec.host_label) || 'ssh-host',
        first_observed_at: rec.first_observed_at,
        updated_at: rec.updated_at,
        segments: rec.segments.slice(-this.maxSegmentsPerEnvironment).map(seg => ({
          started_at: seg.startedAt,
          last_observed_at: seg.lastObservedAt,
          ...(seg.disconnectedAt !== undefined ? { disconnected_at: seg.disconnectedAt } : {}),
          ...(seg.accountId ? { account_id: seg.accountId } : {}),
          ...(seg.email ? { email: seg.email } : {}),
          account_type: seg.accountType,
        })),
        ...(rec.recent_trajectories.length > 0
          ? {
              recent_trajectories: rec.recent_trajectories
                .slice(-this.maxRecentTrajectoriesPerEnvironment)
                .map(t => ({
                  source_id: t.source_id,
                  last_modified_sec: t.last_modified_sec,
                  synced_at_sec: t.synced_at_sec,
                })),
            }
          : {}),
      };
    }
    return { version: 1, environments };
  }

  private scheduleSave(): void {
    if (!this.filePath) return;
    this.dirty = true;
    if (this.pendingWrite) return;
    const writeTask = this.writeChain
      .catch(() => {})
      .then(async () => {
        while (this.dirty && this.filePath) {
          this.dirty = false;
          const payload = this.serializeForDisk();
          await atomicJson(this.filePath, payload, undefined, { durability: 'relaxed' });
        }
      })
      .catch(() => {})
      .finally(() => {
        if (this.pendingWrite === writeTask) {
          this.pendingWrite = undefined;
        }
      });
    this.pendingWrite = writeTask;
    this.writeChain = writeTask;
  }

  async flush(): Promise<void> {
    if (!this.filePath) return;
    if (this.dirty && !this.pendingWrite) {
      this.scheduleSave();
    }
    await this.writeChain;
  }

  recordObservation(params: {
    environmentId: string;
    hostLabel?: string;
    email?: string;
    matchedLocalAccountId?: string | null;
    accountType?: RemoteAccountType;
    observedAtSec?: number;
  }): void {
    this.ensureLoaded();
    const envId = typeof params.environmentId === 'string' ? params.environmentId.trim() : '';
    if (!envId) return;

    const email = typeof params.email === 'string' ? params.email.trim() : '';
    const accountId =
      typeof params.matchedLocalAccountId === 'string' && params.matchedLocalAccountId.trim()
        ? params.matchedLocalAccountId.trim()
        : undefined;
    const accountKey = email ? email.toLowerCase() : accountId;
    if (!accountKey) return;

    const nowSec = normalizePositiveUnixSec(params.observedAtSec ?? Math.floor(Date.now() / 1000));
    if (nowSec <= 0) return;

    const accountType = normalizeRemoteAccountType(params.accountType);
    const cleanHost = sanitizeHostLabel(params.hostLabel);

    let rec = this.environments.get(envId);
    let structuralChange = false;
    if (!rec) {
      structuralChange = true;
      rec = {
        environment_id: envId,
        host_label: cleanHost || 'ssh-host',
        first_observed_at: nowSec,
        updated_at: nowSec,
        segments: [],
        recent_trajectories: [],
      };
      this.environments.set(envId, rec);
    } else {
      if (cleanHost && rec.host_label !== cleanHost) {
        rec.host_label = cleanHost;
        structuralChange = true;
      }
      if (nowSec < rec.first_observed_at) {
        rec.first_observed_at = nowSec;
        structuralChange = true;
      }
      rec.updated_at = Math.max(rec.updated_at, nowSec);
    }

    const last = rec.segments.at(-1);
    if (last && last.disconnectedAt === undefined) {
      if (last.accountKey === accountKey) {
        if (nowSec >= last.lastObservedAt) {
          last.lastObservedAt = Math.max(last.lastObservedAt, nowSec);
        }
        // 时钟回拨（nowSec < last.lastObservedAt）时不倒拉 startedAt，避免与历史闭合段重叠破坏归属状态机
        if (accountId && !last.accountId) {
          last.accountId = accountId;
          structuralChange = true;
        }
        if (email && !last.email) {
          last.email = email;
          structuralChange = true;
        }
        if (accountType !== 'unknown' && last.accountType === 'unknown') {
          last.accountType = accountType;
          structuralChange = true;
        }
      } else {
        structuralChange = true;
        // 连接期检测到账号变化时立即截断上一段观测窗口，避免跨切号窗口继续向后延展。
        last.disconnectedAt = last.lastObservedAt;
        const nextStart = Math.max(nowSec, last.disconnectedAt);
        rec.segments.push({
          startedAt: nextStart,
          lastObservedAt: nextStart,
          accountKey,
          ...(accountId ? { accountId } : {}),
          ...(email ? { email } : {}),
          accountType,
        });
      }
    } else {
      structuralChange = true;
      const nextStart = last
        ? Math.max(nowSec, last.disconnectedAt ?? last.lastObservedAt)
        : nowSec;
      rec.segments.push({
        startedAt: nextStart,
        lastObservedAt: nextStart,
        accountKey,
        ...(accountId ? { accountId } : {}),
        ...(email ? { email } : {}),
        accountType,
      });
    }

    rec.segments.sort((a, b) => {
      const aOpen = a.disconnectedAt === undefined ? 1 : 0;
      const bOpen = b.disconnectedAt === undefined ? 1 : 0;
      if (aOpen !== bOpen) return aOpen - bOpen;
      return a.startedAt - b.startedAt;
    });
    if (rec.segments.length > this.maxSegmentsPerEnvironment) {
      rec.segments = rec.segments.slice(-this.maxSegmentsPerEnvironment);
    }
    this.pruneEnvironments();
    const lastPersistSec = this.lastHeartbeatPersistAtByEnv.get(envId) ?? 0;
    if (structuralChange || nowSec - lastPersistSec >= 60) {
      this.lastHeartbeatPersistAtByEnv.set(envId, nowSec);
      this.scheduleSave();
    } else {
      this.dirty = true;
    }
  }

  markDisconnected(environmentId: string, disconnectedAtSec?: number): void {
    this.ensureLoaded();
    const envId = typeof environmentId === 'string' ? environmentId.trim() : '';
    if (!envId) return;
    const rec = this.environments.get(envId);
    const last = rec?.segments.at(-1);
    if (!rec || !last || last.disconnectedAt !== undefined) return;
    const rawSec = normalizePositiveUnixSec(disconnectedAtSec ?? Math.floor(Date.now() / 1000));
    const endSec = rawSec > 0 ? Math.max(last.lastObservedAt, rawSec) : last.lastObservedAt;
    last.disconnectedAt = endSec;
    last.lastObservedAt = endSec;
    rec.updated_at = Math.max(rec.updated_at, endSec);
    this.scheduleSave();
  }

  recordSyncedTrajectories(
    environmentId: string,
    hostLabel: string,
    entries: readonly RemoteSyncedTrajectoryRecord[]
  ): void {
    this.ensureLoaded();
    const envId = typeof environmentId === 'string' ? environmentId.trim() : '';
    if (!envId || entries.length === 0) return;
    let rec = this.environments.get(envId);
    const cleanHost = sanitizeHostLabel(hostLabel);
    if (!rec) {
      const minSynced = entries.reduce(
        (min, item) => (item.synced_at_sec > 0 && item.synced_at_sec < min ? item.synced_at_sec : min),
        Number.POSITIVE_INFINITY
      );
      const fallbackNow = Number.isFinite(minSynced) ? minSynced : Math.floor(Date.now() / 1000);
      rec = {
        environment_id: envId,
        host_label: cleanHost || 'ssh-host',
        first_observed_at: fallbackNow,
        updated_at: fallbackNow,
        segments: [],
        recent_trajectories: [],
      };
      this.environments.set(envId, rec);
    } else if (cleanHost) {
      rec.host_label = cleanHost;
    }

    const bySource = new Map(rec.recent_trajectories.map(item => [item.source_id, item]));
    for (const entry of entries) {
      if (!entry.source_id) continue;
      const syncedSec = normalizePositiveUnixSec(entry.synced_at_sec);
      const lastMod =
        typeof entry.last_modified_sec === 'number' && Number.isFinite(entry.last_modified_sec) && entry.last_modified_sec >= 0
          ? entry.last_modified_sec
          : 0;
      bySource.set(entry.source_id, {
        source_id: entry.source_id,
        last_modified_sec: lastMod,
        synced_at_sec: syncedSec,
      });
      if (syncedSec > 0) rec.updated_at = Math.max(rec.updated_at, syncedSec);
    }
    rec.recent_trajectories = [...bySource.values()]
      .sort((a, b) => b.synced_at_sec - a.synced_at_sec)
      .slice(0, this.maxRecentTrajectoriesPerEnvironment);
    this.pruneEnvironments();
    this.scheduleSave();
  }

  getEnvironmentRecord(environmentId: string): RemoteObservationEnvironmentRecord | undefined {
    this.ensureLoaded();
    const rec = this.environments.get(environmentId);
    if (!rec) return undefined;
    return {
      ...rec,
      segments: rec.segments.map(seg => ({ ...seg })),
      recent_trajectories: rec.recent_trajectories.map(item => ({ ...item })),
    };
  }

  /**
   * 依据对应 `environment_id` 的独立观测时间线判定事件账号归属与置信度：
   * - `observed`: 落在窗口活跃连接观测期内；
   * - `inferred`: 落在断线空窗期内，且断线前与重连后为同一账号（无切号冲突）；
   * - `unknown`: 早于首次观测时间线、空窗期未重连闭环或前后账号冲突不可判定。
   */
  resolveAttribution(environmentId: string, timestampSec: number): RemoteAttributionResult {
    this.ensureLoaded();
    if (!Number.isFinite(timestampSec) || timestampSec <= 0) {
      return { account_confidence: 'unknown' };
    }
    const rec = this.environments.get(environmentId);
    if (!rec || rec.segments.length === 0 || timestampSec < rec.first_observed_at) {
      return { account_confidence: 'unknown' };
    }

    const segments = rec.segments;
    if (timestampSec < segments[0]!.startedAt) {
      return { account_confidence: 'unknown' };
    }

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      const segEnd = seg.disconnectedAt ?? Number.POSITIVE_INFINITY;
      if (timestampSec >= seg.startedAt && timestampSec <= segEnd) {
        return {
          account_confidence: 'observed',
          ...(seg.accountId ? { account_id: seg.accountId } : {}),
          ...(seg.email ? { account_email: seg.email } : {}),
          account_type: seg.accountType,
        };
      }
      const next = segments[i + 1];
      if (next && timestampSec > segEnd && timestampSec < next.startedAt) {
        if (seg.accountKey === next.accountKey) {
          const accountId = next.accountId ?? seg.accountId;
          const accountEmail = next.email ?? seg.email;
          const accountType = next.accountType !== 'unknown' ? next.accountType : seg.accountType;
          return {
            account_confidence: 'inferred',
            ...(accountId ? { account_id: accountId } : {}),
            ...(accountEmail ? { account_email: accountEmail } : {}),
            account_type: accountType,
          };
        }
        return { account_confidence: 'unknown' };
      }
    }

    return { account_confidence: 'unknown' };
  }
}
