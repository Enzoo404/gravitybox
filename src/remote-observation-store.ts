import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicJson } from './files.js';
import {
  type ConflictMatchEventLike,
  type RemoteAccountConfidence,
  type RemoteAccountType,
  type RemoteAttributionResult,
  type RemoteObservationEnvironmentRecord,
  type RemoteObservationSegment,
  type RemoteSyncedTrajectoryRecord,
  areSameKeyEventsCompatible,
  buildConflictScopedEventKey,
  buildRemoteEnvironmentId,
  buildRemoteEventKey,
  buildRemoteTrajectorySourceId,
  isGenericRemoteHostLabel,
  normalizePositiveUnixSec,
  normalizeRemoteAccountType,
  resolveConflictScopedEventKey,
  resolveSessionRemoteEnvironmentId,
  selectCompatibleConflictCandidate,
} from './remote-observation-helpers.js';
import { cleanHostLabel, sanitizeHostLabel } from './ssh-context.js';

export {
  type ConflictMatchEventLike,
  type RemoteAccountConfidence,
  type RemoteAccountType,
  type RemoteAttributionResult,
  type RemoteObservationEnvironmentRecord,
  type RemoteObservationSegment,
  type RemoteSyncedTrajectoryRecord,
  areSameKeyEventsCompatible,
  buildConflictScopedEventKey,
  buildRemoteEnvironmentId,
  buildRemoteEventKey,
  buildRemoteTrajectorySourceId,
  isGenericRemoteHostLabel,
  normalizeRemoteAccountType,
  resolveConflictScopedEventKey,
  resolveSessionRemoteEnvironmentId,
  selectCompatibleConflictCandidate,
};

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
  last_heartbeat_at?: number;
  last_attempted_at?: number;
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
        const lastHeartbeatAt = normalizePositiveUnixSec(rawEnv.last_heartbeat_at);
        const lastAttemptedAt = normalizePositiveUnixSec(rawEnv.last_attempted_at);
        this.environments.set(envId, {
          environment_id: envId,
          host_label: sanitizeHostLabel(rawEnv.host_label) || 'ssh-host',
          first_observed_at: resolvedFirst,
          updated_at: updatedAt,
          ...(lastHeartbeatAt > 0 ? { last_heartbeat_at: lastHeartbeatAt } : {}),
          ...(lastAttemptedAt > 0 ? { last_attempted_at: lastAttemptedAt } : {}),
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

  listEnvironments(): Array<{
    environmentId: string;
    hostLabel: string;
    updatedAt: number;
    lastSyncedAt?: number;
    lastAttemptedAt?: number;
  }> {
    this.ensureLoaded();
    const out: Array<{
      environmentId: string;
      hostLabel: string;
      updatedAt: number;
      lastSyncedAt?: number;
      lastAttemptedAt?: number;
    }> = [];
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
        ...(env.last_attempted_at && env.last_attempted_at > 0 ? { lastAttemptedAt: env.last_attempted_at } : {}),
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
        ...(rec.last_heartbeat_at && rec.last_heartbeat_at > 0 ? { last_heartbeat_at: rec.last_heartbeat_at } : {}),
        ...(rec.last_attempted_at && rec.last_attempted_at > 0 ? { last_attempted_at: rec.last_attempted_at } : {}),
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

  /**
   * 仅记录连接活跃心跳时间，绝不延长或升级任何身份观测段。
   */
  recordConnectionHeartbeat(environmentId: string, hostLabel?: string, nowSec?: number): void {
    this.ensureLoaded();
    const envId = typeof environmentId === 'string' ? environmentId.trim() : '';
    if (!envId) return;
    const heartbeatSec = normalizePositiveUnixSec(nowSec ?? Math.floor(Date.now() / 1000));
    if (heartbeatSec <= 0) return;
    const rec = this.environments.get(envId);
    if (!rec) return;
    const cleanHost = sanitizeHostLabel(hostLabel);
    if (cleanHost && rec.host_label !== cleanHost) {
      rec.host_label = cleanHost;
    }
    rec.last_heartbeat_at = Math.max(rec.last_heartbeat_at ?? 0, heartbeatSec);
    rec.updated_at = Math.max(rec.updated_at, heartbeatSec);
    this.dirty = true;
  }

  /**
   * 重连或身份复核失败时，按最后可信核验边界闭合开放的旧身份区间，绝不向未来延伸。
   */
  closeAtTrustedBoundary(environmentId: string, maxTrustedSec?: number): void {
    this.ensureLoaded();
    const envId = typeof environmentId === 'string' ? environmentId.trim() : '';
    if (!envId) return;
    const rec = this.environments.get(envId);
    const last = rec?.segments.at(-1);
    if (!rec || !last || last.disconnectedAt !== undefined) return;
    const trustedSec = normalizePositiveUnixSec(maxTrustedSec);
    const bound =
      trustedSec > 0
        ? Math.max(last.startedAt, Math.min(last.lastObservedAt, trustedSec))
        : last.lastObservedAt;
    last.disconnectedAt = bound;
    last.lastObservedAt = bound;
    this.scheduleSave();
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

  /**
   * 仅记录最近尝试同步时间，绝不公布为已提交成功时间 `lastSyncedAt`。
   */
  recordSyncAttempt(environmentId: string, hostLabel: string, attemptedAtSec?: number): void {
    this.ensureLoaded();
    const envId = typeof environmentId === 'string' ? environmentId.trim() : '';
    if (!envId) return;
    const sec = normalizePositiveUnixSec(attemptedAtSec ?? Math.floor(Date.now() / 1000));
    if (sec <= 0) return;
    let rec = this.environments.get(envId);
    const cleanHost = sanitizeHostLabel(hostLabel);
    if (!rec) {
      rec = {
        environment_id: envId,
        host_label: cleanHost || 'ssh-host',
        first_observed_at: sec,
        updated_at: sec,
        last_attempted_at: sec,
        segments: [],
        recent_trajectories: [],
      };
      this.environments.set(envId, rec);
    } else {
      if (cleanHost && rec.host_label !== cleanHost) {
        rec.host_label = cleanHost;
      }
      rec.last_attempted_at = Math.max(rec.last_attempted_at ?? 0, sec);
      rec.updated_at = Math.max(rec.updated_at, sec);
    }
    this.pruneEnvironments();
    this.scheduleSave();
  }

  /**
   * 从账本已持久化的回执重建各环境最近成功同步时间（单调不倒退）。
   */
  reconcileFromCommittedReceipts(
    receipts: ReadonlyArray<{
      environment_id?: string;
      source_id?: string;
      last_modified_sec?: number;
      committed_at?: number;
    }>,
    hostLabelsByEnv?: ReadonlyMap<string, string>,
  ): void {
    const grouped = new Map<string, RemoteSyncedTrajectoryRecord[]>();
    for (const r of receipts) {
      if (!r?.environment_id || !r?.source_id) continue;
      const syncedSec = normalizePositiveUnixSec(r.committed_at);
      if (syncedSec <= 0) continue;
      let list = grouped.get(r.environment_id);
      if (!list) {
        list = [];
        grouped.set(r.environment_id, list);
      }
      list.push({
        source_id: r.source_id,
        last_modified_sec:
          typeof r.last_modified_sec === 'number' && Number.isFinite(r.last_modified_sec) && r.last_modified_sec >= 0
            ? r.last_modified_sec
            : 0,
        synced_at_sec: syncedSec,
      });
    }
    for (const [envId, entries] of grouped.entries()) {
      this.recordSyncedTrajectories(envId, hostLabelsByEnv?.get(envId) ?? '', entries);
    }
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
      const prev = bySource.get(entry.source_id);
      const syncedSec = Math.max(prev?.synced_at_sec ?? 0, normalizePositiveUnixSec(entry.synced_at_sec));
      const lastMod = Math.max(
        prev?.last_modified_sec ?? 0,
        typeof entry.last_modified_sec === 'number' && Number.isFinite(entry.last_modified_sec) && entry.last_modified_sec >= 0
          ? entry.last_modified_sec
          : 0
      );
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
  resolveAttribution(
    environmentId: string,
    timestampSec: number,
    options?: { maxOpenHorizonSec?: number }
  ): RemoteAttributionResult {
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

    const maxOpenHorizonSec = Math.max(0, Math.floor(options?.maxOpenHorizonSec ?? 120));
    const covering: RemoteObservationSegment[] = [];
    for (const seg of segments) {
      const segEnd =
        seg.disconnectedAt !== undefined
          ? seg.disconnectedAt
          : seg.lastObservedAt + maxOpenHorizonSec;
      if (timestampSec >= seg.startedAt && timestampSec <= segEnd) {
        covering.push(seg);
      }
    }

    if (covering.length > 0) {
      const distinctKeys = new Set(covering.map(seg => seg.accountKey));
      if (distinctKeys.size > 1) {
        // 同秒切换存在多个相互冲突账号，无法区分归属时必须保留 unknown
        return { account_confidence: 'unknown' };
      }
      const picked = covering[covering.length - 1]!;
      return {
        account_confidence: 'observed',
        ...(picked.accountId ? { account_id: picked.accountId } : {}),
        ...(picked.email ? { account_email: picked.email } : {}),
        account_type: picked.accountType,
      };
    }

    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i]!;
      const next = segments[i + 1]!;
      const segEnd = seg.disconnectedAt ?? seg.lastObservedAt;
      if (timestampSec > segEnd && timestampSec < next.startedAt) {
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
