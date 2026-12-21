import { sanitizeHostLabel } from './ssh-context.js';
import {
  RemoteAccountObservationStore,
  buildRemoteEnvironmentId,
  type RemoteAccountType,
} from './remote-observation-store.js';
import {
  DEFAULT_CONCURRENCY,
  DEFAULT_IDENTITY_VERIFY_COOLDOWN_MS,
  DEFAULT_MAX_TRAJECTORIES,
  DEFAULT_PER_TARGET_BUDGET_MS,
  DEFAULT_TARGET_CONCURRENCY,
  MAX_KNOWN_EXECUTION_IDS_PER_ENV,
  type RemoteIdentityObservedInfo,
  type RemoteRpcTargetLike,
  type RemoteSyncRoundResult,
  type RemoteUsageSyncCoordinatorOptions,
  type RemoteUsageSyncLedgerPort,
  type RemoteUsageSyncReceipt,
  type SyncRemoteSessionUsageResult,
} from './remote-usage-sync-types.js';
import {
  aggregateRoundSyncResults,
  deduplicateRoundTargets,
} from './remote-usage-sync-helpers.js';
import { syncRemoteSessionUsage } from './remote-usage-sync-session.js';

export { syncRemoteSessionUsage };

/**
 * 远端用量采集协调器：单轮单飞互斥（in-flight 去重），不阻塞调用方，按目标聚合入账并推进同步修订号。
 */
export class RemoteUsageSyncCoordinator {
  private readonly getTargets: () => RemoteRpcTargetLike[];
  private readonly ledger?: RemoteUsageSyncLedgerPort;
  readonly observationStore: RemoteAccountObservationStore;
  private readonly resolveMatchedLocalAccountId?: (email: string) => string | null;
  private readonly getBillingPrices?: () => Promise<Record<string, unknown>>;
  private readonly maxTrajectoriesPerTarget: number;
  private readonly concurrencyPerTarget: number;
  private readonly perTargetBudgetMs: number;
  private readonly targetConcurrency: number;
  private readonly identityVerifyCooldownMs: number;
  private readonly includeQuotaInIdentityProbe: boolean | (() => boolean);
  private readonly onIdentityObserved?: (info: RemoteIdentityObservedInfo) => void;
  private readonly onCommitted?: (info: {
    revision: number;
    eventsSaved: number;
    receiptsUpdated: number;
    committedReceipts: RemoteUsageSyncReceipt[];
  }) => void;
  private readonly lastIdentityVerifiedAtByEnv = new Map<string, number>();
  private readonly knownExecutionIdsByEnv = new Map<string, Set<string>>();
  private readonly orphanParentNotFoundCountsByEnv = new Map<string, Map<string, number>>();
  private static readonly MAX_TRACKED_ENV_MAPS = 64;
  private inFlight?: Promise<RemoteSyncRoundResult>;
  private revision = 0;
  private stopped = false;

  constructor(options: RemoteUsageSyncCoordinatorOptions) {
    this.getTargets = options.getTargets;
    this.ledger = options.ledger;
    this.observationStore =
      options.observationStore ?? new RemoteAccountObservationStore({ stateDir: options.stateDir });
    this.resolveMatchedLocalAccountId = options.resolveMatchedLocalAccountId;
    this.getBillingPrices = options.getBillingPrices;
    this.maxTrajectoriesPerTarget = options.maxTrajectoriesPerTarget ?? DEFAULT_MAX_TRAJECTORIES;
    this.concurrencyPerTarget = options.concurrencyPerTarget ?? DEFAULT_CONCURRENCY;
    this.perTargetBudgetMs = Math.max(50, options.perTargetBudgetMs ?? options.budgetMs ?? DEFAULT_PER_TARGET_BUDGET_MS);
    this.targetConcurrency = Math.max(1, Math.min(4, Math.floor(options.targetConcurrency ?? DEFAULT_TARGET_CONCURRENCY)));
    this.identityVerifyCooldownMs = Math.max(0, options.identityVerifyCooldownMs ?? DEFAULT_IDENTITY_VERIFY_COOLDOWN_MS);
    this.includeQuotaInIdentityProbe = options.includeQuotaInIdentityProbe ?? true;
    this.onIdentityObserved = options.onIdentityObserved;
    this.onCommitted = options.onCommitted;
  }

  private pruneBoundedEnvMaps(): void {
    const pruneMap = <V>(map: Map<string, V>) => {
      while (map.size > RemoteUsageSyncCoordinator.MAX_TRACKED_ENV_MAPS) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
    };
    pruneMap(this.lastIdentityVerifiedAtByEnv);
    pruneMap(this.knownExecutionIdsByEnv);
    pruneMap(this.orphanParentNotFoundCountsByEnv);
  }

  isSyncing(): boolean {
    return Boolean(this.inFlight);
  }

  getRevision(): number {
    return this.revision;
  }

  recordObservation(params: {
    hostLabel: string;
    environmentId?: string;
    email?: string;
    matchedLocalAccountId?: string | null;
    accountType?: RemoteAccountType;
    observedAtSec?: number;
  }): void {
    const cleanHost = sanitizeHostLabel(params.hostLabel) || 'ssh-host';
    const envId = params.environmentId || buildRemoteEnvironmentId(cleanHost);
    this.observationStore.recordObservation({
      environmentId: envId,
      hostLabel: cleanHost,
      email: params.email,
      matchedLocalAccountId: params.matchedLocalAccountId,
      accountType: params.accountType,
      observedAtSec: params.observedAtSec,
    });
  }

  markEnvironmentDisconnected(hostLabelOrEnvId: string, disconnectedAtSec?: number): void {
    const envId = hostLabelOrEnvId.startsWith('ssh:')
      ? hostLabelOrEnvId
      : buildRemoteEnvironmentId(hostLabelOrEnvId);
    this.observationStore.markDisconnected(envId, disconnectedAtSec);
    this.lastIdentityVerifiedAtByEnv.delete(envId);
    this.knownExecutionIdsByEnv.delete(envId);
    this.orphanParentNotFoundCountsByEnv.delete(envId);
    this.pruneBoundedEnvMaps();
  }

  triggerSync(options?: { force?: boolean; nowMs?: number; signal?: AbortSignal }): boolean {
    if (this.stopped || this.inFlight) return false;
    void this.syncNow(options).catch(() => {});
    return true;
  }

  syncNow(options?: { force?: boolean; nowMs?: number; signal?: AbortSignal }): Promise<RemoteSyncRoundResult> {
    if (this.inFlight) return this.inFlight;
    if (this.stopped) {
      return Promise.resolve({
        ok: true,
        revision: this.revision,
        targetCount: 0,
        eventsSaved: 0,
        receiptsUpdated: 0,
        authExpiredTargets: [],
        abortedByBudget: false,
        errors: [],
      });
    }
    const task = this.runRound(options).finally(() => {
      if (this.inFlight === task) {
        this.inFlight = undefined;
      }
    });
    this.inFlight = task;
    return task;
  }

  async shutdown(timeoutMs = 2000): Promise<void> {
    this.stopped = true;
    if (this.inFlight) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          this.inFlight.catch(() => {}),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, Math.max(0, Math.floor(timeoutMs)));
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    await this.observationStore.flush().catch(() => {});
  }

  private recordKnownParentExecutionIds(envId: string, executionIds: ReadonlySet<string>): void {
    if (executionIds.size === 0) return;
    let bucket = this.knownExecutionIdsByEnv.get(envId);
    if (!bucket) {
      bucket = new Set<string>();
      this.knownExecutionIdsByEnv.set(envId, bucket);
      this.pruneBoundedEnvMaps();
    }
    for (const execId of executionIds) {
      if (!execId) continue;
      if (bucket.has(execId)) bucket.delete(execId);
      bucket.add(execId);
      while (bucket.size > MAX_KNOWN_EXECUTION_IDS_PER_ENV) {
        const oldest = bucket.values().next().value;
        if (oldest === undefined) break;
        bucket.delete(oldest);
      }
    }
  }

  private async runRound(options?: {
    force?: boolean;
    nowMs?: number;
    signal?: AbortSignal;
  }): Promise<RemoteSyncRoundResult> {
    const targets = deduplicateRoundTargets(this.getTargets());
    if (targets.length === 0) {
      return {
        ok: true,
        revision: this.revision,
        targetCount: 0,
        eventsSaved: 0,
        receiptsUpdated: 0,
        authExpiredTargets: [],
        abortedByBudget: false,
        errors: [],
      };
    }

    const existingReceipts = this.ledger
      ? await (this.ledger as { receipts: (opts?: { scopedByEnvironment?: boolean }) => Promise<Record<string, RemoteUsageSyncReceipt>> }).receipts({ scopedByEnvironment: true })
      : {};
    const receiptsSnapshot: Readonly<Record<string, RemoteUsageSyncReceipt>> = { ...existingReceipts };
    const results: SyncRemoteSessionUsageResult[] = new Array(targets.length);
    const workerCount = Math.min(this.targetConcurrency, targets.length);
    let cursor = 0;

    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < targets.length) {
          const idx = cursor++;
          const rawTarget = targets[idx]!;
          const envId = rawTarget.environmentId!;
          const knownLastVerified = this.lastIdentityVerifiedAtByEnv.get(envId);
          const effectiveLastVerified =
            rawTarget.lastIdentityVerifiedAt !== undefined
              ? rawTarget.lastIdentityVerifiedAt
              : knownLastVerified;
          const targetForSync: RemoteRpcTargetLike =
            effectiveLastVerified !== undefined
              ? { ...rawTarget, lastIdentityVerifiedAt: effectiveLastVerified }
              : rawTarget;

          let orphanCounts = this.orphanParentNotFoundCountsByEnv.get(envId);
          if (!orphanCounts) {
            orphanCounts = new Map<string, number>();
            this.orphanParentNotFoundCountsByEnv.set(envId, orphanCounts);
            this.pruneBoundedEnvMaps();
          }
          if (orphanCounts.size > 500) orphanCounts.clear();

          const includeQuota =
            typeof this.includeQuotaInIdentityProbe === 'function'
              ? Boolean(this.includeQuotaInIdentityProbe())
              : this.includeQuotaInIdentityProbe;

          results[idx] = await syncRemoteSessionUsage({
            target: targetForSync,
            receipts: receiptsSnapshot,
            observationStore: this.observationStore,
            resolveMatchedLocalAccountId: this.resolveMatchedLocalAccountId,
            identityVerifyCooldownMs: this.identityVerifyCooldownMs,
            includeQuotaInIdentityProbe: includeQuota,
            knownParentExecutionIds: this.knownExecutionIdsByEnv.get(envId),
            orphanParentNotFoundCounts: orphanCounts,
            onParentExecutionIdsObserved: ids => {
              this.recordKnownParentExecutionIds(envId, ids);
            },
            onIdentityObserved: info => {
              this.lastIdentityVerifiedAtByEnv.set(info.environmentId, info.observedAtMs);
              this.pruneBoundedEnvMaps();
              this.onIdentityObserved?.(info);
            },
            nowMs: options?.nowMs,
            maxTrajectories: this.maxTrajectoriesPerTarget,
            concurrency: this.concurrencyPerTarget,
            budgetMs: this.perTargetBudgetMs,
            force: options?.force,
            signal: options?.signal,
          });
        }
      })
    );

    const { allEvents, allReceipts, authExpiredTargets, errors, abortedByBudget } =
      aggregateRoundSyncResults(results);

    const attemptSec = Math.floor((options?.nowMs ?? Date.now()) / 1000);
    const hostLabelsByEnv = new Map<string, string>();
    for (const r of results) {
      if (r?.environmentId) {
        hostLabelsByEnv.set(r.environmentId, r.hostLabel);
        this.observationStore.recordSyncAttempt(r.environmentId, r.hostLabel, attemptSec);
      }
    }

    if (this.ledger && (allEvents.length > 0 || allReceipts.length > 0)) {
      const billingPrices = this.getBillingPrices ? await this.getBillingPrices() : undefined;
      await this.ledger.save(allEvents, {
        ...(billingPrices ? { billingPrices } : {}),
        ...(allReceipts.length > 0 ? { receipts: allReceipts } : {}),
      });
    }

    // 仅在账本提交确认之后统一发布已提交回执的同步时间（失败时绝不提前落盘 lastSyncedAt）
    if (allReceipts.length > 0) {
      this.observationStore.reconcileFromCommittedReceipts(allReceipts, hostLabelsByEnv);
    }

    try {
      await this.observationStore.flush();
    } catch {
      // 账本已提交，观察缓存刷盘失败不回滚已提交账本；重启后由账本回执重建同步时间且不重计费
    }

    if (allEvents.length > 0 || allReceipts.length > 0) {
      this.revision++;
      this.onCommitted?.({
        revision: this.revision,
        eventsSaved: allEvents.length,
        receiptsUpdated: allReceipts.length,
        committedReceipts: allReceipts,
      });
    }

    return {
      ok: authExpiredTargets.length === 0 && !abortedByBudget && errors.length === 0,
      revision: this.revision,
      targetCount: targets.length,
      eventsSaved: allEvents.length,
      receiptsUpdated: allReceipts.length,
      authExpiredTargets,
      abortedByBudget,
      errors,
    };
  }
}
