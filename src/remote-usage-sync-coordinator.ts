import { cleanHostLabel, sanitizeHostLabel } from './ssh-context.js';
import { parseConnectTimestampSeconds } from './upstream/connect-codec.js';
import type { RemoteGenMetadataRecord, RemoteTrajectorySummary } from './upstream/ls-protocol.js';
import {
  RemoteAccountObservationStore,
  buildRemoteEnvironmentId,
  resolveSessionRemoteEnvironmentId,
  buildRemoteTrajectorySourceId,
  normalizeRemoteAccountType,
  type RemoteAccountType,
} from './remote-observation-store.js';
import {
  DEFAULT_BUDGET_MS,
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
  type ScannedTrajectoryBatch,
  type SelectedTrajectoryItem,
  type SyncRemoteSessionUsageOptions,
  type SyncRemoteSessionUsageResult,
} from './remote-usage-sync-types.js';
import {
  aggregateRoundSyncResults,
  deduplicateRoundTargets,
  finalizeSideQuestionDedupAndCollectEvents,
  isAuthExpiredResult,
  isPermanentParentNotFoundResult,
  isSideQuestionTrajectory,
  normalizeNonNegativeInt,
  shouldSyncTrajectory,
} from './remote-usage-sync-helpers.js';
import { processSingleRemoteTrajectory } from './remote-usage-sync-trajectory.js';

/**
 * 对单个已连接的 SSH 远端页面会话执行纯同源 CDP RPC 增量用量采集（不依赖外部 ssh 二进制）。
 */
export async function syncRemoteSessionUsage(
  options: SyncRemoteSessionUsageOptions
): Promise<SyncRemoteSessionUsageResult> {
  const { target, receipts = {}, observationStore } = options;
  const hostLabel = cleanHostLabel(target.hostLabel) || 'ssh-host';
  const environmentId =
    target.environmentId ||
    resolveSessionRemoteEnvironmentId({
      hostLabel,
      machineId: target.machineId,
      remoteKey: target.remoteKey,
    });
  const nowMs = options.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const maxTrajectories = Math.max(1, Math.min(100, Math.floor(options.maxTrajectories ?? DEFAULT_MAX_TRAJECTORIES)));
  const concurrency = Math.max(1, Math.min(8, Math.floor(options.concurrency ?? DEFAULT_CONCURRENCY)));
  const budgetMs = Math.max(50, Math.floor(options.budgetMs ?? DEFAULT_BUDGET_MS));
  const identityCooldownMs = Math.max(0, options.identityVerifyCooldownMs ?? DEFAULT_IDENTITY_VERIFY_COOLDOWN_MS);
  const force = options.force === true;
  const deadlineAt = Date.now() + budgetMs;

  const emptyFailure = (authExpired: boolean, abortedByBudget: boolean, error?: string): SyncRemoteSessionUsageResult => ({
    ok: false,
    environmentId,
    hostLabel,
    authExpired,
    abortedByBudget,
    ...(error ? { error } : {}),
    trajectoriesTotal: 0,
    trajectoriesChanged: 0,
    trajectoriesScanned: 0,
    trajectoriesFailed: 0,
    events: [],
    receipts: [],
  });

  if (options.signal?.aborted) {
    return emptyFailure(false, true, 'aborted');
  }
  if (target.state === 'auth_expired' && !force) {
    return emptyFailure(true, false, 'auth_expired');
  }

  const raceWithRemainingBudget = async <T>(work: Promise<T>): Promise<{ timedOut: true } | { timedOut: false; value: T }> => {
    if (options.signal?.aborted) return { timedOut: true };
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) return { timedOut: true };
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        work.then(value => ({ timedOut: false as const, value })),
        new Promise<{ timedOut: true }>(resolve => {
          timer = setTimeout(() => resolve({ timedOut: true }), remainingMs);
          if (options.signal) {
            onAbort = () => resolve({ timedOut: true });
            if (options.signal.aborted) {
              resolve({ timedOut: true });
            } else {
              options.signal.addEventListener('abort', onAbort, { once: true });
            }
          }
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (options.signal && onAbort) {
        options.signal.removeEventListener('abort', onAbort);
      }
    }
  };

  let effectiveEmail = typeof target.email === 'string' ? target.email.trim() : '';
  let effectiveAccountType = normalizeRemoteAccountType(target.accountType);
  let effectiveLocalAccountId = target.matchedLocalAccountId ?? null;

  const hasTimedIdentity = typeof target.lastIdentityVerifiedAt === 'number';
  const trustedBoundarySec =
    hasTimedIdentity && target.lastIdentityVerifiedAt! > 0
      ? Math.floor(target.lastIdentityVerifiedAt! / 1000)
      : undefined;
  const identityCooldownElapsed = hasTimedIdentity && (nowMs - target.lastIdentityVerifiedAt!) >= identityCooldownMs;
  const requiresFreshIdentity =
    Boolean(target.reconnected) ||
    identityCooldownElapsed ||
    target.state === 'unverified';
  const shouldVerifyIdentity =
    requiresFreshIdentity ||
    (!effectiveEmail && Boolean(observationStore));

  const remainingBudgetMs = (): number => Math.max(0, deadlineAt - Date.now());
  let identityFreshlyVerified = false;

  if (shouldVerifyIdentity) {
    if (typeof target.rpcClient.probeUserAndQuota !== 'function') {
      observationStore?.closeAtTrustedBoundary(environmentId, trustedBoundarySec);
      if (target.reconnected || target.state === 'unverified' || (identityCooldownElapsed && Boolean(observationStore))) {
        return emptyFailure(false, false, 'identity_probe_unavailable');
      }
    } else {
      const includeQuota = options.includeQuotaInIdentityProbe !== false;
      const probeBudgetMs = remainingBudgetMs();
      if (probeBudgetMs <= 0 || options.signal?.aborted) {
        observationStore?.closeAtTrustedBoundary(environmentId, trustedBoundarySec);
        return emptyFailure(false, true, 'aborted_by_budget');
      }
      const probeRaced = await raceWithRemainingBudget(
        target.rpcClient.probeUserAndQuota({ includeQuota, budgetMs: probeBudgetMs })
      );
      if (probeRaced.timedOut) {
        observationStore?.closeAtTrustedBoundary(environmentId, trustedBoundarySec);
        return emptyFailure(false, true, 'aborted_by_budget');
      }
      const probeRes = probeRaced.value;
      if (isAuthExpiredResult(probeRes)) {
        observationStore?.closeAtTrustedBoundary(environmentId, trustedBoundarySec);
        return emptyFailure(true, false, 'auth_expired');
      }
      if (!probeRes.ok) {
        observationStore?.closeAtTrustedBoundary(environmentId, trustedBoundarySec);
        return emptyFailure(
          false,
          false,
          probeRes.reason || probeRes.error || 'identity_verify_failed'
        );
      }
      const verifiedEmail = typeof probeRes.data?.email === 'string' ? probeRes.data.email.trim() : '';
      if (!verifiedEmail) {
        observationStore?.closeAtTrustedBoundary(environmentId, trustedBoundarySec);
        return emptyFailure(false, false, 'identity_verify_empty');
      }
      identityFreshlyVerified = true;
      effectiveEmail = verifiedEmail;
      effectiveAccountType = normalizeRemoteAccountType(probeRes.data.accountType);
      effectiveLocalAccountId = options.resolveMatchedLocalAccountId
        ? options.resolveMatchedLocalAccountId(effectiveEmail)
        : null;
      options.onIdentityObserved?.({
        environmentId,
        remoteKey: target.remoteKey,
        live: probeRes.data,
        observedAtMs: nowMs,
        quotaIncluded: includeQuota,
      });
    }
  } else if (effectiveEmail && !effectiveLocalAccountId && options.resolveMatchedLocalAccountId) {
    effectiveLocalAccountId = options.resolveMatchedLocalAccountId(effectiveEmail);
  }

  const trajBudgetMs = remainingBudgetMs();
  if (trajBudgetMs <= 0 || options.signal?.aborted) {
    return emptyFailure(false, true, 'aborted_by_budget');
  }
  const trajRaced = await raceWithRemainingBudget(target.rpcClient.getAllCascadeTrajectories({ budgetMs: trajBudgetMs }));
  if (trajRaced.timedOut) {
    return emptyFailure(false, true, 'aborted_by_budget');
  }
  const trajectoriesRes = trajRaced.value;
  if (!trajectoriesRes.ok) {
    return emptyFailure(
      isAuthExpiredResult(trajectoriesRes),
      false,
      trajectoriesRes.reason || trajectoriesRes.error || 'rpc_error'
    );
  }

  if (observationStore && (effectiveEmail || effectiveLocalAccountId)) {
    const observationTimestampSec = identityFreshlyVerified
      ? nowSec
      : (trustedBoundarySec ?? nowSec);
    observationStore.recordObservation({
      environmentId,
      hostLabel,
      email: effectiveEmail || undefined,
      matchedLocalAccountId: effectiveLocalAccountId,
      accountType: effectiveAccountType,
      observedAtSec: observationTimestampSec,
    });
  }

  const summaries = Array.isArray(trajectoriesRes.data) ? trajectoriesRes.data : [];
  const summarySiblingModelIds = new Set<string>();
  const cascadeIdByTrajectoryId = new Map<string, string>();
  const summaryByCascadeIdLower = new Map<string, RemoteTrajectorySummary>();
  for (const summary of summaries) {
    if (typeof summary.requestedModel === 'string' && summary.requestedModel.trim()) {
      summarySiblingModelIds.add(summary.requestedModel.trim());
    }
    const cid = typeof summary.cascadeId === 'string' ? summary.cascadeId.trim() : '';
    if (cid) {
      const cidLower = cid.toLowerCase();
      cascadeIdByTrajectoryId.set(cidLower, cid);
      summaryByCascadeIdLower.set(cidLower, summary);
      const tid = typeof summary.trajectoryId === 'string' ? summary.trajectoryId.trim() : '';
      if (tid) {
        cascadeIdByTrajectoryId.set(tid.toLowerCase(), cid);
      }
    }
  }

  const changed: SelectedTrajectoryItem[] = summaries
    .map(summary => {
      const trajectoryId = typeof summary.trajectoryId === 'string' ? summary.trajectoryId.trim() : '';
      const trajectoryAnchor = trajectoryId || `${environmentId}:${summary.cascadeId}`;
      const remoteSourceId = buildRemoteTrajectorySourceId(trajectoryAnchor);
      const envScopedReceipt = receipts[`${environmentId}::${remoteSourceId}`];
      const legacyReceipt = receipts[remoteSourceId];
      const prevReceipt =
        envScopedReceipt ??
        (legacyReceipt && (!legacyReceipt.environment_id || legacyReceipt.environment_id === environmentId)
          ? legacyReceipt
          : undefined);
      const lastModifiedSec = parseConnectTimestampSeconds(summary.lastModifiedTime) ?? 0;
      const stepCount = normalizeNonNegativeInt(summary.stepCount);
      return { summary, trajectoryId, remoteSourceId, prevReceipt, lastModifiedSec, stepCount };
    })
    .filter(item =>
      shouldSyncTrajectory(
        item.prevReceipt,
        item.lastModifiedSec,
        item.stepCount,
        force,
        nowSec,
        `${environmentId}::${item.remoteSourceId}`
      )
    );

  changed.sort(
    (a, b) =>
      b.lastModifiedSec - a.lastModifiedSec ||
      b.stepCount - a.stepCount ||
      a.summary.cascadeId.localeCompare(b.summary.cascadeId)
  );

  const selected = changed.slice(0, maxTrajectories);
  if (selected.length === 0) {
    return {
      ok: true,
      environmentId,
      hostLabel,
      authExpired: false,
      abortedByBudget: false,
      trajectoriesTotal: summaries.length,
      trajectoriesChanged: changed.length,
      trajectoriesScanned: 0,
      trajectoriesFailed: 0,
      events: [],
      receipts: [],
    };
  }

  const envNonSideQuestionExecIds = new Set<string>(options.knownParentExecutionIds ?? []);
  const newlyObservedNonSideQuestionExecIds = new Set<string>();
  const parentExecIdsByCascadeId = new Map<string, Set<string>>();
  const scannedFullFromZeroCascadeIds = new Set<string>();
  const permanentlyMissingParentCascadeIds = new Set<string>();
  const scannedBatches: ScannedTrajectoryBatch[] = [];

  const recordCascadeExecutionIds = (
    cascadeIdLower: string,
    records: readonly RemoteGenMetadataRecord[],
    isNonSideQuestion: boolean
  ): void => {
    let bucket = parentExecIdsByCascadeId.get(cascadeIdLower);
    for (const rec of records) {
      const execId = typeof rec.executionId === 'string' ? rec.executionId.trim() : '';
      if (!execId) continue;
      if (!bucket) {
        bucket = new Set<string>();
        parentExecIdsByCascadeId.set(cascadeIdLower, bucket);
      }
      bucket.add(execId);
      if (isNonSideQuestion) {
        envNonSideQuestionExecIds.add(execId);
        newlyObservedNonSideQuestionExecIds.add(execId);
      }
    }
  };

  let trajectoriesScanned = 0;
  let trajectoriesFailed = 0;
  let authExpired = false;
  let abortedByBudget = false;
  let firstError: string | undefined;
  let finalized = false;
  let cursor = 0;
  const maxValidTs = Math.floor(nowMs / 1000) + 86400;

  const trajectoryCtx = {
    target,
    observationStore,
    environmentId,
    hostLabel,
    nowMs,
    nowSec,
    maxValidTs,
    force,
    deadlineAt,
    signal: options.signal,
    effectiveEmail,
    effectiveAccountType,
    effectiveLocalAccountId,
    summarySiblingModelIds,
    cascadeIdByTrajectoryId,
    scannedFullFromZeroCascadeIds,
    scannedBatches,
    remainingBudgetMs,
    isFinalized: () => finalized,
    getAuthExpired: () => authExpired,
    setAuthExpired: () => { authExpired = true; },
    getAbortedByBudget: () => abortedByBudget,
    setAbortedByBudget: () => { abortedByBudget = true; },
    recordFirstError: (err: string | undefined) => { if (!firstError && err) firstError = err; },
    incScanned: () => { trajectoriesScanned++; },
    incFailed: () => { trajectoriesFailed++; },
    recordCascadeExecutionIds,
  };

  const runWorkers = async (): Promise<void> => {
    const workerCount = Math.min(concurrency, selected.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < selected.length) {
          if (authExpired || abortedByBudget || finalized) return;
          if (options.signal?.aborted || Date.now() >= deadlineAt) {
            abortedByBudget = true;
            return;
          }
          const item = selected[cursor++]!;
          await processSingleRemoteTrajectory(trajectoryCtx, item);
        }
      })
    );

    const pendingParentCascadeIds = new Map<string, string>();
    for (const batch of scannedBatches) {
      if (!batch.isSideQuestion || batch.hasForkCutoff) continue;
      if (!batch.events.some(ev => Boolean(ev.execution))) continue;
      for (const parentCid of batch.parentCascadeIds) {
        const parentCidLower = parentCid.toLowerCase();
        if (scannedFullFromZeroCascadeIds.has(parentCidLower) || pendingParentCascadeIds.has(parentCidLower)) {
          continue;
        }
        pendingParentCascadeIds.set(parentCidLower, parentCid);
      }
    }

    for (const [parentCidLower, parentCid] of pendingParentCascadeIds) {
      if (authExpired || abortedByBudget || finalized) break;
      const parentBudgetMs = remainingBudgetMs();
      if (options.signal?.aborted || parentBudgetMs <= 0) {
        abortedByBudget = true;
        break;
      }
      const parentGenRes = await target.rpcClient.getGeneratorMetadata(parentCid, 0, { budgetMs: parentBudgetMs });
      if (finalized || abortedByBudget || options.signal?.aborted) break;
      if (!parentGenRes.ok) {
        if (isAuthExpiredResult(parentGenRes)) {
          authExpired = true;
          firstError = firstError ?? 'auth_expired';
          break;
        }
        if (isPermanentParentNotFoundResult(parentGenRes)) {
          permanentlyMissingParentCascadeIds.add(parentCidLower);
        }
        continue;
      }
      if (parentGenRes.authExpired) {
        authExpired = true;
        firstError = firstError ?? 'auth_expired';
        break;
      }
      const parentGenRecords = Array.isArray(parentGenRes.data) ? parentGenRes.data : [];
      const parentSummary = summaryByCascadeIdLower.get(parentCidLower);
      const isParentNonSideQuestion = !parentSummary || !isSideQuestionTrajectory(parentSummary);
      recordCascadeExecutionIds(parentCidLower, parentGenRecords, isParentNonSideQuestion);
      if (parentGenRes.complete !== false) {
        scannedFullFromZeroCascadeIds.add(parentCidLower);
      }
    }
  };

  let budgetTimer: NodeJS.Timeout | undefined;
  let abortListener: (() => void) | undefined;
  try {
    const remainingMs = Math.max(1, deadlineAt - Date.now());
    await Promise.race([
      runWorkers(),
      new Promise<void>(resolve => {
        budgetTimer = setTimeout(() => {
          abortedByBudget = true;
          resolve();
        }, remainingMs);
        if (options.signal) {
          abortListener = () => {
            abortedByBudget = true;
            resolve();
          };
          if (options.signal.aborted) {
            abortedByBudget = true;
            resolve();
          } else {
            options.signal.addEventListener('abort', abortListener, { once: true });
          }
        }
      }),
    ]);
  } finally {
    finalized = true;
    if (budgetTimer) clearTimeout(budgetTimer);
    if (options.signal && abortListener) {
      options.signal.removeEventListener('abort', abortListener);
    }
  }

  const finalizedOut = finalizeSideQuestionDedupAndCollectEvents({
    scannedBatches,
    scannedFullFromZeroCascadeIds,
    permanentlyMissingParentCascadeIds,
    envNonSideQuestionExecIds,
    parentExecIdsByCascadeId,
    orphanParentNotFoundCounts: options.orphanParentNotFoundCounts,
    trajectoriesScanned,
    trajectoriesFailed,
    firstError,
  });
  trajectoriesScanned = finalizedOut.trajectoriesScanned;
  trajectoriesFailed = finalizedOut.trajectoriesFailed;
  firstError = finalizedOut.firstError;

  if (newlyObservedNonSideQuestionExecIds.size > 0) {
    options.onParentExecutionIdsObserved?.(newlyObservedNonSideQuestionExecIds);
  }

  return {
    ok: !authExpired && !abortedByBudget && trajectoriesFailed === 0,
    environmentId,
    hostLabel,
    authExpired,
    abortedByBudget,
    ...(firstError ? { error: firstError } : {}),
    trajectoriesTotal: summaries.length,
    trajectoriesChanged: changed.length,
    trajectoriesScanned,
    trajectoriesFailed,
    events: finalizedOut.events,
    receipts: finalizedOut.nextReceipts,
  };
}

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
