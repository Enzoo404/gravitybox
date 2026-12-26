import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RemoteAccountObservationStore } from '../dist/remote-observation-store.js';
import { RemoteUsageSyncCoordinator, syncRemoteSessionUsage } from '../dist/remote-usage-sync.js';
import {
  aggregateRoundSyncResults,
  attachRemoteTurnAttribution,
  deduplicateRoundTargets,
  extractStepTimestampSeconds,
  extractStepTimestampWithKind,
  finalizeSideQuestionDedupAndCollectEvents,
  hasInlineGenModelInfo,
  hasPositiveUsageTokens,
  isAuthExpiredResult,
  isGenerationBeforeOrAtForkCutoff,
  isPermanentParentNotFoundResult,
  isSideQuestionTrajectory,
  lastUnresolvedBackfillAttemptSecBySource,
  normalizeNonNegativeInt,
  normalizeRemoteDurationSeconds,
  parseValidForkStepIndex,
  pickNonEmptyString,
  recordUnresolvedBackfillAttempt,
  resolveEventModelInfo,
  resolveLinkedStep,
  resolveRemoteForkCutoff,
  resolveSideQuestionParentCascadeIds,
  resolveUnresolvedBackfillAnchorSec,
  shouldSyncTrajectory,
} from '../dist/remote-usage-sync-helpers.js';
import { processSingleRemoteTrajectory } from '../dist/remote-usage-sync-trajectory.js';
import { existsSync as b2rExistsSync, mkdirSync as b2rMkdirSync } from 'node:fs';
import { RemoteEnvCoordinator } from '../dist/remote-env-coordinator.js';
import { UsageLedger } from '../dist/usage-ledger.js';
import { mkdtemp as v132RemMkdtemp, rm as v132RemRm } from 'node:fs/promises';

test('remote-usage-sync-helpers: timestamps, model resolution, fork/side-question parsing, backfill clock, and aggregation', () => {
  assert.equal(normalizeNonNegativeInt(' 42 '), 42);
  assert.equal(normalizeNonNegativeInt(-5), 0);
  assert.equal(normalizeNonNegativeInt('nan'), 0);
  assert.equal(pickNonEmptyString(null, '  ', ' ok '), 'ok');
  assert.equal(pickNonEmptyString(null, undefined), '');

  const t1 = '2026-06-15T12:00:00Z';
  const t2 = '2026-06-15T12:00:10Z';
  assert.equal(extractStepTimestampWithKind(undefined), null);
  assert.equal(extractStepTimestampWithKind({ idx: 0, type: 'x', metadata: {} }), null);
  assert.equal(extractStepTimestampWithKind({ idx: 0, type: 'x', metadata: { createdAt: t1 } })?.kind, 'start');
  assert.equal(extractStepTimestampWithKind({ idx: 0, type: 'x', metadata: { completedAt: t2 } })?.kind, 'end');
  assert.ok((extractStepTimestampSeconds({ idx: 0, type: 'x', metadata: { finishedGeneratingAt: t2 } }) ?? 0) > 0);

  // resolveEventModelInfo with numeric enum + thinking effort from fallback candidate
  const mi = resolveEventModelInfo(
    { model: 0, usage: { model: 'claude-opus-4-6-thinking-high' }, modelDisplayName: 'Claude Opus' },
    undefined,
    { cascadeId: 'c1' },
    new Set(['claude-opus-4-6']),
  );
  assert.ok(mi.model.length > 0);
  assert.equal(hasInlineGenModelInfo({ model: 5 }), true);
  assert.equal(hasInlineGenModelInfo({ usage: { model: 7 } }), true);
  assert.equal(hasInlineGenModelInfo({}), false);
  assert.equal(hasPositiveUsageTokens({}), false);
  assert.equal(hasPositiveUsageTokens({ usage: { inputTokens: 10, outputTokens: 5 } }), true);

  assert.equal(normalizeRemoteDurationSeconds('2.5s'), 2.5);
  assert.equal(normalizeRemoteDurationSeconds('0s'), undefined);
  assert.equal(normalizeRemoteDurationSeconds('999999s'), undefined);

  // resolveLinkedStep prefers planner step with timestamp, else first fallback, else executionId
  const stepsByIdx = new Map([
    [1, { idx: 1, type: 'CORTEX_STEP_TYPE_TOOL', metadata: {} }],
    [2, { idx: 2, type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: { createdAt: t1 } }],
  ]);
  const stepsByExecId = new Map([['ex-9', { idx: 9, type: 'CORTEX_STEP_TYPE_TOOL', metadata: {} }]]);
  assert.equal(resolveLinkedStep({ stepIndices: [1, 2] }, stepsByIdx, stepsByExecId)?.idx, 2);
  assert.equal(resolveLinkedStep({ stepIndices: [1] }, stepsByIdx, stepsByExecId)?.idx, 1);
  assert.equal(resolveLinkedStep({ executionId: 'ex-9' }, stepsByIdx, stepsByExecId)?.idx, 9);
  assert.equal(resolveLinkedStep({}, stepsByIdx, stepsByExecId), undefined);

  // Fork step & side question helpers
  assert.equal(isAuthExpiredResult({ ok: false, authExpired: true }), true);
  assert.equal(isAuthExpiredResult({ ok: true, authExpired: true }), false);
  assert.equal(parseValidForkStepIndex(5), 5);
  assert.equal(parseValidForkStepIndex(-1), undefined);
  assert.equal(parseValidForkStepIndex('12'), 12);
  assert.equal(parseValidForkStepIndex('12a'), undefined);
  assert.equal(parseValidForkStepIndex(null), undefined);

  assert.equal(isSideQuestionTrajectory({ cascadeId: 'c' }), false);
  assert.equal(isSideQuestionTrajectory({ cascadeId: 'c', trajectoryType: 22 }), true);
  assert.equal(isSideQuestionTrajectory({ cascadeId: 'c', trajectoryType: 'TRAJECTORY_TYPE_SIDE_QUESTION' }), true);

  const cutoff = resolveRemoteForkCutoff({
    cascadeId: 'self-c',
    trajectoryId: 'self-t',
    forkStepIndex: 4,
    forkParentCascadeId: 'parent-a',
    parentReferences: [
      { parentCascadeId: 'self-c', forkStepIndex: 99 },
      { parentTrajectoryId: 'parent-b', forkStepIndex: 10 },
    ],
  });
  assert.deepEqual(cutoff, { forkStepIndex: 10, forkParentCascadeId: 'parent-b' });
  assert.equal(isGenerationBeforeOrAtForkCutoff({ stepIndices: [1, 10] }, 10), true);
  assert.equal(isGenerationBeforeOrAtForkCutoff({ stepIndices: [1, 11] }, 10), false);

  const parents = resolveSideQuestionParentCascadeIds(
    {
      cascadeId: 'self-c',
      forkParentCascadeId: 't-parent',
      parentConversationId: 'self-c',
      rootConversationId: 'root-1',
      parentReferences: [{ parentCascadeId: 'root-1', parentTrajectoryId: 't-parent' }],
    },
    new Map([['t-parent', 'c-parent']]),
  );
  assert.deepEqual(parents, ['c-parent', 'root-1']);

  assert.equal(isPermanentParentNotFoundResult({ ok: true }), false);
  assert.equal(isPermanentParentNotFoundResult({ ok: false, reason: 'timeout' }), false);
  assert.equal(isPermanentParentNotFoundResult({ ok: false, status: 404 }), true);
  assert.equal(isPermanentParentNotFoundResult({ ok: false, error: 'no such cascade' }), true);

  // Backfill clock & shouldSyncTrajectory
  const ck = 'ssh:box::src-1';
  lastUnresolvedBackfillAttemptSecBySource.delete(ck);
  recordUnresolvedBackfillAttempt(ck, 1000);
  recordUnresolvedBackfillAttempt(ck, 1010);
  assert.equal(resolveUnresolvedBackfillAnchorSec(ck, undefined, 1020), 1010);
  assert.equal(resolveUnresolvedBackfillAnchorSec(ck, { committed_at: 900 }, 950), 900);
  assert.equal(shouldSyncTrajectory(undefined, 0, 0, false, 1500), true);
  assert.equal(
    shouldSyncTrajectory(
      {
        source_id: 's',
        environment_id: 'ssh:box',
        cursor_offset: 1,
        step_offset: 1,
        last_modified_sec: 100,
        step_count: 2,
        committed_at: 1000,
        unresolved_ts_offset: 0,
      },
      100,
      2,
      false,
      1500,
      ck,
    ),
    true,
  );
  assert.equal(
    shouldSyncTrajectory(
      {
        source_id: 's',
        environment_id: 'ssh:box',
        cursor_offset: 1,
        step_offset: 1,
        last_modified_sec: 100,
        step_count: 2,
        committed_at: 1000,
      },
      100,
      2,
      false,
      1500,
    ),
    false,
  );

  // attachRemoteTurnAttribution (model + tool step timestamp selection)
  const ev = { event_key: 'ek-1' };
  attachRemoteTurnAttribution({
    steps: [
      { idx: -1, type: 'bad' },
      { idx: 0, type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'DONE', metadata: { createdAt: t1, completedAt: t1 } },
      {
        idx: 1,
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'DONE',
        metadata: { createdAt: t1, finishedGeneratingAt: t2, executionId: 'ex-1' },
      },
      {
        idx: 2,
        type: 'CORTEX_STEP_TYPE_TOOL',
        status: 'DONE',
        metadata: { createdAt: t1, startedAt: t1, completedAt: t2, toolCallName: 'read_file' },
      },
      {
        idx: 3,
        type: 'CORTEX_STEP_TYPE_TOOL',
        status: 'DONE',
        metadata: { createdAt: t2, startedAt: t1, completedAt: t2 },
      },
    ],
    remoteTurnAttribution: [{ event: ev, stepIndices: [1], executionId: 'ex-1' }],
    remoteGenDurByStepIdx: new Map([[1, { streamingDurationSeconds: 5 }]]),
    remoteGenDurByExecId: new Map(),
  });
  assert.equal(typeof ev.turn_index, 'number');

  // finalizeSideQuestionDedupAndCollectEvents: orphan retry defer -> exhaustion -> dedup
  const retryMap = new Map();
  const batch = {
    sourceId: 'src-sq',
    isSideQuestion: true,
    hasForkCutoff: false,
    parentCascadeIds: ['missing-p'],
    events: [
      { event_key: 'e1', execution: 'ex-clone' },
      { event_key: 'e2', execution: 'ex-unique' },
    ],
    receipt: {
      source_id: 'src-sq',
      environment_id: 'ssh:box',
      cursor_offset: 2,
      step_offset: 2,
      last_modified_sec: 10,
      step_count: 2,
      committed_at: 10,
    },
    isComplete: true,
  };
  const d1 = finalizeSideQuestionDedupAndCollectEvents({
    scannedBatches: [batch],
    scannedFullFromZeroCascadeIds: new Set(),
    permanentlyMissingParentCascadeIds: new Set(['missing-p']),
    envNonSideQuestionExecIds: new Set(['ex-clone']),
    parentExecIdsByCascadeId: new Map(),
    orphanParentNotFoundCounts: retryMap,
    trajectoriesScanned: 1,
    trajectoriesFailed: 0,
  });
  assert.equal(d1.events.length, 0);
  assert.equal(d1.trajectoriesFailed, 1);

  // Exhaust retries -> emits non-cloned event and clears retryMap key
  retryMap.set('src-sq:missing-p', 10);
  const d2 = finalizeSideQuestionDedupAndCollectEvents({
    scannedBatches: [batch],
    scannedFullFromZeroCascadeIds: new Set(),
    permanentlyMissingParentCascadeIds: new Set(['missing-p']),
    envNonSideQuestionExecIds: new Set(['ex-clone']),
    parentExecIdsByCascadeId: new Map(),
    orphanParentNotFoundCounts: retryMap,
    trajectoriesScanned: 1,
    trajectoriesFailed: 0,
  });
  assert.equal(d2.events.length, 1);
  assert.equal(d2.events[0].event_key, 'e2');
  assert.equal(retryMap.size, 0);

  // deduplicateRoundTargets: state ranking + unverified same-host multi-connection split
  const deduped = deduplicateRoundTargets([
    { hostLabel: 'prod', remoteKey: 'rk-1', identityVerified: false, state: 'unverified', rpcClient: {} },
    { hostLabel: 'prod', remoteKey: 'rk-1', identityVerified: false, state: 'connected', rpcClient: {} },
    { hostLabel: 'prod', remoteKey: 'rk-2', identityVerified: false, state: 'auth_expired', rpcClient: {} },
  ]);
  assert.equal(deduped.length, 2);
  assert.notEqual(deduped[0].environmentId, deduped[1].environmentId);

  // aggregateRoundSyncResults: compatible alias merge + incompatible keep + receipt tie-breakers
  const agg = aggregateRoundSyncResults([
    {
      ok: false,
      environmentId: 'ssh:a',
      hostLabel: 'a',
      authExpired: true,
      abortedByBudget: true,
      error: 'auth_expired',
      trajectoriesTotal: 1,
      trajectoriesChanged: 1,
      trajectoriesScanned: 0,
      trajectoriesFailed: 1,
      events: [
        {
          event_key: 'k1',
          source_id: 's1',
          environment_id: 'ssh:a',
          environment_kind: 'ssh',
          total_tokens: 100,
          input_tokens: 80,
          output_tokens: 20,
          cached_tokens: 0,
          timestamp_seconds: 1_780_000_000,
          model: 'claude-sonnet-4-6',
          account_confidence: 'observed',
          source_observed_at: 1000,
          generation_index: 0,
          environment_label: 'a',
          trajectory_id: 't1',
        },
      ],
      receipts: [
        {
          source_id: 's1',
          environment_id: 'ssh:a',
          cursor_offset: 1,
          step_offset: 1,
          last_modified_sec: 1,
          step_count: 1,
          committed_at: 100,
          incomplete: true,
        },
      ],
    },
    {
      ok: false,
      environmentId: 'ssh:a',
      hostLabel: 'a',
      authExpired: false,
      abortedByBudget: false,
      error: 'rpc_timeout',
      trajectoriesTotal: 1,
      trajectoriesChanged: 1,
      trajectoriesScanned: 1,
      trajectoriesFailed: 0,
      events: [
        {
          event_key: 'k1',
          source_id: 's1',
          environment_id: 'ssh:a',
          environment_kind: 'ssh',
          total_tokens: 200,
          input_tokens: 160,
          output_tokens: 40,
          cached_tokens: 0,
          timestamp_seconds: 1_780_000_000,
          model: 'claude-sonnet-4-6',
          account_confidence: 'observed',
          source_observed_at: 2000,
          generation_index: 0,
          environment_label: 'a',
          trajectory_id: 't1',
        },
      ],
      receipts: [
        {
          source_id: 's1',
          environment_id: 'ssh:a',
          cursor_offset: 1,
          step_offset: 1,
          last_modified_sec: 1,
          step_count: 1,
          committed_at: 100,
          incomplete: false,
        },
      ],
    },
  ]);
  assert.equal(agg.authExpiredTargets.length, 1);
  assert.equal(agg.abortedByBudget, true);
  assert.equal(agg.errors.length, 1);
  assert.equal(agg.allEvents.length, 1);
  assert.equal(agg.allEvents[0].total_tokens, 200);
  assert.equal(agg.allReceipts[0].incomplete, false);
});

test('remote-usage-sync-session & coordinator: identity verify, abort/budget, side-question parent 404/auth, and shutdown', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gb-remote-sync-br-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const store = new RemoteAccountObservationStore({ stateDir: dir });

  // Pre-aborted signal & auth_expired skip
  const preAborted = new AbortController();
  preAborted.abort();
  const rAbort = await syncRemoteSessionUsage({
    target: { hostLabel: 'box', rpcClient: {} },
    signal: preAborted.signal,
  });
  assert.equal(rAbort.abortedByBudget, true);

  const rAuth = await syncRemoteSessionUsage({
    target: { hostLabel: 'box', state: 'auth_expired', rpcClient: {} },
  });
  assert.equal(rAuth.authExpired, true);

  // Missing probeUserAndQuota when unverified/reconnected
  const rNoProbe = await syncRemoteSessionUsage({
    target: { hostLabel: 'box', reconnected: true, rpcClient: {} },
    observationStore: store,
  });
  assert.equal(rNoProbe.error, 'identity_probe_unavailable');

  // probeUserAndQuota error / auth_expired / empty email
  for (const [probeRes, expectedErr, expectedAuth] of [
    [{ ok: false, authExpired: true }, 'auth_expired', true],
    [{ ok: false, reason: 'probe_down' }, 'probe_down', false],
    [{ ok: true, data: { email: '  ' } }, 'identity_verify_empty', false],
  ]) {
    const r = await syncRemoteSessionUsage({
      target: { hostLabel: 'box', state: 'unverified', rpcClient: { probeUserAndQuota: async () => probeRes } },
      observationStore: store,
    });
    assert.equal(r.ok, false);
    assert.equal(r.error, expectedErr);
    assert.equal(r.authExpired, expectedAuth);
  }

  // getAllCascadeTrajectories failure
  const rTrajFail = await syncRemoteSessionUsage({
    target: {
      hostLabel: 'box',
      email: 'alice@example.invalid',
      rpcClient: {
        getAllCascadeTrajectories: async () => ({ ok: false, reason: 'net_err' }),
      },
    },
  });
  assert.equal(rTrajFail.error, 'net_err');

  // Side-question parent fetch: permanent 404 & auth_expired branches
  const nowSec = Math.floor(new Date(2026, 5, 15, 12, 0, 0, 0).getTime() / 1000);
  const rSq404 = await syncRemoteSessionUsage({
    target: {
      hostLabel: 'box',
      email: 'alice@example.invalid',
      rpcClient: {
        getAllCascadeTrajectories: async () => ({
          ok: true,
          data: [
            {
              cascadeId: 'sq-1',
              trajectoryType: 22,
              forkParentCascadeId: 'gone-parent',
              stepCount: 2,
              lastModifiedTime: new Date(nowSec * 1000).toISOString(),
            },
          ],
        }),
        getGeneratorMetadata: async (cid) => {
          if (cid === 'gone-parent') return { ok: false, status: 404, error: 'not found' };
          return {
            ok: true,
            data: [
              {
                executionId: 'ex-1',
                createdAt: new Date(nowSec * 1000).toISOString(),
                responseModel: 'claude-sonnet-4-6',
                usage: { inputTokens: 100, outputTokens: 20 },
              },
            ],
          };
        },
        getTrajectorySteps: async () => ({ ok: true, data: [] }),
      },
    },
    orphanParentNotFoundCounts: new Map(),
    nowMs: nowSec * 1000,
  });
  assert.equal(rSq404.ok, false);
  assert.equal(rSq404.error, 'side_question_parent_dedup_incomplete');

  const rSqAuth = await syncRemoteSessionUsage({
    target: {
      hostLabel: 'box',
      email: 'alice@example.invalid',
      rpcClient: {
        getAllCascadeTrajectories: async () => ({
          ok: true,
          data: [
            {
              cascadeId: 'sq-2',
              trajectoryType: 22,
              forkParentCascadeId: 'auth-parent',
              stepCount: 2,
              lastModifiedTime: new Date(nowSec * 1000).toISOString(),
            },
          ],
        }),
        getGeneratorMetadata: async (cid) => {
          if (cid === 'auth-parent') return { ok: false, authExpired: true };
          return {
            ok: true,
            data: [
              {
                executionId: 'ex-2',
                createdAt: new Date(nowSec * 1000).toISOString(),
                responseModel: 'claude-sonnet-4-6',
                usage: { inputTokens: 100, outputTokens: 20 },
              },
            ],
          };
        },
        getTrajectorySteps: async () => ({ ok: true, data: [] }),
      },
    },
    nowMs: nowSec * 1000,
  });
  assert.equal(rSqAuth.authExpired, true);

  // Coordinator lifecycle: recordObservation, markEnvironmentDisconnected, triggerSync, in-flight dedupe, billingPrices, onCommitted, shutdown
  let committedCount = 0;
  let savedCount = 0;
  const coord = new RemoteUsageSyncCoordinator({
    stateDir: dir,
    getTargets: () => [
      {
        hostLabel: 'gpu-1',
        environmentId: 'ssh:gpu-1',
        state: 'unverified',
        rpcClient: {
          probeUserAndQuota: async () => ({ ok: true, data: { email: 'alice@example.invalid', accountType: 'pro' } }),
          getAllCascadeTrajectories: async () => ({
            ok: true,
            data: [{ cascadeId: 'c-1', stepCount: 1, lastModifiedTime: new Date(nowSec * 1000).toISOString() }],
          }),
          getGeneratorMetadata: async () => ({
            ok: true,
            data: [
              {
                executionId: 'ex-coord-1',
                createdAt: new Date(nowSec * 1000).toISOString(),
                responseModel: 'claude-sonnet-4-6',
                usage: { inputTokens: 500, outputTokens: 100 },
              },
            ],
          }),
          getTrajectorySteps: async () => ({ ok: true, data: [] }),
        },
      },
    ],
    ledger: {
      receipts: async () => ({}),
      save: async (events) => {
        savedCount += events.length;
      },
    },
    getBillingPrices: async () => ({ 'claude-sonnet-4-6': { input: 3, output: 15, cacheRead: 0.3 } }),
    includeQuotaInIdentityProbe: () => false,
    onCommitted: () => {
      committedCount++;
    },
  });

  coord.recordObservation({ hostLabel: 'gpu-1', email: 'alice@example.invalid', observedAtSec: nowSec });
  assert.equal(coord.isSyncing(), false);
  const p1 = coord.syncNow({ nowMs: nowSec * 1000 });
  assert.equal(coord.isSyncing(), true);
  assert.equal(coord.triggerSync(), false); // already in flight
  const p2 = coord.syncNow({ nowMs: nowSec * 1000 });
  assert.equal(p1, p2);
  const round = await p1;
  assert.equal(round.ok, true);
  assert.equal(savedCount, 1);
  assert.equal(committedCount, 1);
  assert.equal(coord.getRevision(), 1);

  coord.markEnvironmentDisconnected('ssh:gpu-1', nowSec + 10);
  coord.markEnvironmentDisconnected('gpu-2', nowSec + 10);
  await coord.shutdown(100);
  assert.equal(coord.triggerSync(), false); // stopped
  const afterStop = await coord.syncNow();
  assert.equal(afterStop.targetCount, 0);
});

test('remote-usage-sync-trajectory: duplicate_page zero-rescan, step fetch failure/degraded budget, and unresolved backfill watermark', async () => {
  const nowSec = Math.floor(new Date(2026, 5, 15, 12, 0, 0, 0).getTime() / 1000);
  const scannedBatches = [];
  let failed = 0;
  let scanned = 0;
  let authExpired = false;
  let abortedByBudget = false;
  let firstError;
  let genCalls = 0;

  const baseCtx = (rpcClient, overrides = {}) => ({
    target: { hostLabel: 'box', rpcClient },
    environmentId: 'ssh:box',
    hostLabel: 'box',
    nowMs: nowSec * 1000,
    nowSec,
    maxValidTs: nowSec + 86400,
    force: false,
    deadlineAt: Date.now() + 5000,
    effectiveEmail: 'alice@example.invalid',
    effectiveAccountType: 'pro',
    effectiveLocalAccountId: 'acc-1',
    summarySiblingModelIds: new Set(),
    cascadeIdByTrajectoryId: new Map(),
    scannedFullFromZeroCascadeIds: new Set(),
    scannedBatches,
    remainingBudgetMs: () => 5000,
    isFinalized: () => false,
    getAuthExpired: () => authExpired,
    setAuthExpired: () => {
      authExpired = true;
    },
    getAbortedByBudget: () => abortedByBudget,
    setAbortedByBudget: () => {
      abortedByBudget = true;
    },
    recordFirstError: (e) => {
      if (!firstError && e) firstError = e;
    },
    incScanned: () => {
      scanned++;
    },
    incFailed: () => {
      failed++;
    },
    recordCascadeExecutionIds: () => {},
    ...overrides,
  });

  // 1. duplicate_page triggers offset=0 rescan; steps fail non-auth -> incomplete receipt with unresolved_ts_offset
  await processSingleRemoteTrajectory(
    baseCtx({
      getGeneratorMetadata: async (_cid, offset) => {
        genCalls++;
        if (offset > 0) return { ok: true, data: [], complete: false, partialReason: 'duplicate_page' };
        return {
          ok: true,
          complete: true,
          data: [
            {
              executionId: 'ex-dp',
              usage: { inputTokens: 100, outputTokens: 20 },
              stepIndices: [0],
              timeToFirstToken: '0.5s',
              streamingDuration: '2s',
            },
          ],
        };
      },
      getTrajectorySteps: async () => ({ ok: false, reason: 'steps_err' }),
    }),
    {
      summary: { cascadeId: 'c-dp', stepCount: 5 },
      trajectoryId: 't-dp',
      remoteSourceId: 'remote:t-dp',
      prevReceipt: {
        source_id: 'remote:t-dp',
        environment_id: 'ssh:box',
        cursor_offset: 3,
        step_offset: 2,
        last_modified_sec: nowSec - 100,
        step_count: 4,
        committed_at: nowSec - 500,
      },
      lastModifiedSec: nowSec,
      stepCount: 5,
    },
  );
  assert.equal(genCalls, 2);
  assert.equal(failed, 1);
  assert.equal(scannedBatches.length, 1);
  assert.equal(scannedBatches[0].receipt.unresolved_ts_offset, 0);

  // 2. Zero budget before getGeneratorMetadata -> aborts by budget
  abortedByBudget = false;
  await processSingleRemoteTrajectory(baseCtx({}, { remainingBudgetMs: () => 0 }), {
    summary: { cascadeId: 'c-zero' },
    trajectoryId: 't-zero',
    remoteSourceId: 'remote:t-zero',
    lastModifiedSec: nowSec,
    stepCount: 1,
  });
  assert.equal(abortedByBudget, true);

  // 3. Steps fetch returns authExpired -> sets authExpired and aborts trajectory
  authExpired = false;
  abortedByBudget = false;
  await processSingleRemoteTrajectory(
    baseCtx({
      getGeneratorMetadata: async () => ({
        ok: true,
        complete: true,
        data: [{ usage: { inputTokens: 50, outputTokens: 10 }, stepIndices: [0] }],
      }),
      getTrajectorySteps: async () => ({ ok: false, authExpired: true }),
    }),
    {
      summary: { cascadeId: 'c-step-auth' },
      trajectoryId: 't-sa',
      remoteSourceId: 'remote:t-sa',
      lastModifiedSec: nowSec,
      stepCount: 1,
    },
  );
  assert.equal(authExpired, true);

  // 4. Steps degraded by expired deadline -> still emits batch with incomplete receipt
  authExpired = false;
  abortedByBudget = false;
  await processSingleRemoteTrajectory(
    baseCtx(
      {
        getGeneratorMetadata: async () => ({
          ok: true,
          complete: true,
          data: [{ usage: { inputTokens: 50, outputTokens: 10 }, stepIndices: [0] }],
        }),
      },
      { deadlineAt: Date.now() - 100, effectiveEmail: '', effectiveLocalAccountId: null },
    ),
    {
      summary: { cascadeId: 'c-deg' },
      trajectoryId: 't-deg',
      remoteSourceId: 'remote:t-deg',
      lastModifiedSec: nowSec,
      stepCount: 1,
    },
  );
  assert.equal(abortedByBudget, true);
  assert.equal(scannedBatches.length, 2);
  assert.equal(scanned, 0);
});

{
  const existsSync = b2rExistsSync, mkdirSync = b2rMkdirSync;
function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('04: identity verification matrix (auth_expired, rpc_error, timeout, success, retry without backfill, manual quota mode)', async () => {
  const now = Date.UTC(2026, 10, 20, 6, 0, 0);
  const nowSec = Math.floor(now / 1000);
  const environmentId = 'ssh:lab';

  const makeTrajRpc = (probeImpl, eventTimeIso) => ({
    probeUserAndQuota: probeImpl,
    async getAllCascadeTrajectories() {
      return {
        ok: true,
        data: [{ cascadeId: 'a', trajectoryId: 'b', stepCount: 1, lastModifiedTime: eventTimeIso }],
      };
    },
    async getGeneratorMetadata() {
      return {
        ok: true,
        data: [
          {
            stepIndices: [0],
            executionId: 'e',
            responseModel: 'gemini-3.8-flash-n',
            usage: { inputTokens: '4', outputTokens: '5' },
          },
        ],
      };
    },
    async getTrajectorySteps() {
      return {
        ok: true,
        data: [
          {
            idx: 0,
            type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
            status: 'CORTEX_STEP_STATUS_DONE',
            metadata: { createdAt: eventTimeIso, executionId: 'e' },
          },
        ],
      };
    },
  });

  // 1) auth_expired, rpc_error, timeout must all yield 0 events and 0 receipts for old account, and close old segment
  for (const branch of ['auth_expired', 'rpc_error', 'timeout']) {
    const store = new RemoteAccountObservationStore();
    store.recordObservation({
      environmentId,
      email: 'old@example.invalid',
      matchedLocalAccountId: 'old',
      observedAtSec: nowSec - 900,
    });
    const probeOptsSeen = [];
    const rpcClient = makeTrajRpc(async (opts) => {
      probeOptsSeen.push(opts);
      if (branch === 'timeout') {
        await new Promise((r) => setTimeout(r, 120));
        return { ok: true, data: { email: 'new@example.invalid', accountType: 'consumer' } };
      }
      return { ok: false, reason: branch, authExpired: branch === 'auth_expired' };
    }, new Date(now).toISOString());

    const result = await syncRemoteSessionUsage({
      target: {
        environmentId,
        email: 'old@example.invalid',
        matchedLocalAccountId: 'old',
        rpcClient,
        hostLabel: 'lab',
        remoteKey: 'rk',
        lastIdentityVerifiedAt: now - 900_000,
        reconnected: true,
      },
      nowMs: now,
      budgetMs: branch === 'timeout' ? 50 : 5000,
      observationStore: store,
      includeQuotaInIdentityProbe: false,
      resolveMatchedLocalAccountId: (email) => email.split('@')[0],
    });

    assert.equal(result.ok, false, `${branch}: must pause/fail round`);
    assert.equal(result.events.length, 0, `${branch}: old account gets 0 confirmed events`);
    assert.equal(result.receipts.length, 0, `${branch}: receipts must not advance`);
    assert.equal(probeOptsSeen[0]?.includeQuota, false, `${branch}: manual quota mode must not refresh quota`);
    assert.equal(
      store.resolveAttribution(environmentId, nowSec).account_confidence,
      'unknown',
      `${branch}: old segment must be closed`,
    );
  }

  // 2) Success switch attributes exactly 9 tokens once to new account
  {
    const store = new RemoteAccountObservationStore();
    store.recordObservation({
      environmentId,
      email: 'old@example.invalid',
      matchedLocalAccountId: 'old',
      observedAtSec: nowSec - 900,
    });
    const rpcClient = makeTrajRpc(
      async () => ({
        ok: true,
        data: { email: 'new@example.invalid', accountType: 'consumer' },
      }),
      new Date(now).toISOString(),
    );

    const res = await syncRemoteSessionUsage({
      target: {
        environmentId,
        email: 'old@example.invalid',
        matchedLocalAccountId: 'old',
        rpcClient,
        hostLabel: 'lab',
        remoteKey: 'rk',
        lastIdentityVerifiedAt: now - 900_000,
        reconnected: true,
      },
      nowMs: now,
      observationStore: store,
      includeQuotaInIdentityProbe: false,
      resolveMatchedLocalAccountId: (email) => email.split('@')[0],
    });
    assert.equal(res.ok, true);
    assert.equal(res.events.length, 1);
    assert.equal(res.events[0].account_confidence, 'observed');
    assert.equal(res.events[0].account_id, 'new');
    assert.equal(res.events[0].total_tokens, 9);
  }

  // 3) Failure followed by recovery: evidenced event at T2 gets 'new', unverified gap event at T1 stays 'unknown' (no backfill!)
  {
    const store = new RemoteAccountObservationStore();
    store.recordObservation({
      environmentId,
      email: 'old@example.invalid',
      matchedLocalAccountId: 'old',
      observedAtSec: nowSec - 900,
    });
    const t1Iso = new Date((nowSec - 300) * 1000).toISOString();
    const t2Ms = now + 60_000;
    const t2Iso = new Date(t2Ms).toISOString();

    // First round fails verification at now
    const failRpc = makeTrajRpc(async () => ({ ok: false, reason: 'rpc_error', authExpired: false }), t1Iso);
    const failRes = await syncRemoteSessionUsage({
      target: {
        environmentId,
        email: 'old@example.invalid',
        matchedLocalAccountId: 'old',
        rpcClient: failRpc,
        hostLabel: 'lab',
        remoteKey: 'rk',
        lastIdentityVerifiedAt: now - 900_000,
        reconnected: true,
      },
      nowMs: now,
      observationStore: store,
      includeQuotaInIdentityProbe: false,
      resolveMatchedLocalAccountId: (email) => email.split('@')[0],
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.receipts.length, 0);

    // Second round succeeds at t2 with new account and two generations: gen0 at t1 (gap), gen1 at t2 (evidenced)
    const recoverRpc = {
      async probeUserAndQuota() {
        return { ok: true, data: { email: 'new@example.invalid', accountType: 'consumer' } };
      },
      async getAllCascadeTrajectories() {
        return {
          ok: true,
          data: [{ cascadeId: 'a', trajectoryId: 'b', stepCount: 2, lastModifiedTime: t2Iso }],
        };
      },
      async getGeneratorMetadata() {
        return {
          ok: true,
          data: [
            {
              stepIndices: [0],
              executionId: 'e-gap',
              responseModel: 'gemini-3.8-flash-n',
              usage: { inputTokens: '4', outputTokens: '5' },
            },
            {
              stepIndices: [1],
              executionId: 'e-new',
              responseModel: 'gemini-3.8-flash-n',
              usage: { inputTokens: '6', outputTokens: '7' },
            },
          ],
        };
      },
      async getTrajectorySteps() {
        return {
          ok: true,
          data: [
            {
              idx: 0,
              type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
              status: 'CORTEX_STEP_STATUS_DONE',
              metadata: { createdAt: t1Iso, executionId: 'e-gap' },
            },
            {
              idx: 1,
              type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
              status: 'CORTEX_STEP_STATUS_DONE',
              metadata: { createdAt: t2Iso, executionId: 'e-new' },
            },
          ],
        };
      },
    };
    const recRes = await syncRemoteSessionUsage({
      target: {
        environmentId,
        email: 'old@example.invalid',
        matchedLocalAccountId: 'old',
        rpcClient: recoverRpc,
        hostLabel: 'lab',
        remoteKey: 'rk',
        lastIdentityVerifiedAt: now - 900_000,
        reconnected: true,
      },
      nowMs: t2Ms,
      observationStore: store,
      includeQuotaInIdentityProbe: false,
      resolveMatchedLocalAccountId: (email) => email.split('@')[0],
    });
    assert.equal(recRes.ok, true);
    assert.equal(recRes.events.length, 2);
    const gapEv = recRes.events.find((e) => e.execution === 'e-gap');
    const newEv = recRes.events.find((e) => e.execution === 'e-new');
    assert.equal(
      gapEv?.account_confidence,
      'unknown',
      'unverified gap history must stay unknown, never backfilled with new account',
    );
    assert.equal(gapEv?.account_id, undefined);
    assert.equal(newEv?.account_confidence, 'observed');
    assert.equal(newEv?.account_id, 'new');
  }
});

test('04: same-second conflict, heartbeats never extend identity, offline restart, receipt replay, and dual-env isolation', async (t) => {
  const dir = makeTempDir('gb-b2-04-multi-');
  const ledger = new UsageLedger(dir);
  t.after(async () => {
    await ledger.close(1000);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const now = Date.UTC(2026, 10, 20, 6, 0, 0);
  const nowSec = Math.floor(now / 1000);

  // A) Same-second switch conflict + heartbeat isolation + offline restart
  const store = new RemoteAccountObservationStore({ stateDir: dir });
  store.recordObservation({ environmentId: 'ssh:same-sec', matchedLocalAccountId: 'first', observedAtSec: nowSec });
  store.recordObservation({ environmentId: 'ssh:same-sec', matchedLocalAccountId: 'second', observedAtSec: nowSec });
  assert.equal(store.resolveAttribution('ssh:same-sec', nowSec).account_confidence, 'unknown');
  assert.equal(store.resolveAttribution('ssh:same-sec', nowSec + 1).account_id, 'second');

  // Heartbeats at +600s and +1200s must NOT extend the identity observation segment
  store.recordConnectionHeartbeat('ssh:same-sec', 'same-sec', nowSec + 600);
  store.recordConnectionHeartbeat('ssh:same-sec', 'same-sec', nowSec + 1200);
  assert.equal(
    store.resolveAttribution('ssh:same-sec', nowSec + 1200).account_confidence,
    'unknown',
    'connection heartbeat must never promote stale identity to observed',
  );
  await store.flush();

  // Offline restart: reloaded store closes open segments at their last verified time
  const reloaded = new RemoteAccountObservationStore({ stateDir: dir });
  await reloaded.load();
  assert.equal(reloaded.resolveAttribution('ssh:same-sec', nowSec + 5).account_confidence, 'unknown');

  // B) Dual-environment parallel sync + receipt replay dedup
  const envA = 'ssh:env-fail';
  const envB = 'ssh:env-ok';
  const coordStore = new RemoteAccountObservationStore({ stateDir: join(dir, 'coord') });
  mkdirSync(join(dir, 'coord'), { recursive: true });
  coordStore.recordObservation({
    environmentId: envA,
    email: 'old-a@example.invalid',
    matchedLocalAccountId: 'old-a',
    observedAtSec: nowSec - 900,
  });
  coordStore.recordObservation({
    environmentId: envB,
    email: 'ok-b@example.invalid',
    matchedLocalAccountId: 'ok-b',
    observedAtSec: nowSec - 900,
  });

  const makeTarget = (envId, hostLabel, failProbe) => ({
    remoteKey: `rk-${envId}`,
    hostLabel,
    environmentId: envId,
    email: failProbe ? 'old-a@example.invalid' : 'ok-b@example.invalid',
    matchedLocalAccountId: failProbe ? 'old-a' : 'ok-b',
    lastIdentityVerifiedAt: now - 900_000,
    reconnected: true,
    rpcClient: {
      async probeUserAndQuota() {
        if (failProbe) return { ok: false, reason: 'rpc_error', authExpired: false };
        return { ok: true, data: { email: 'ok-b@example.invalid', accountType: 'consumer' } };
      },
      async getAllCascadeTrajectories() {
        return {
          ok: true,
          data: [
            {
              cascadeId: `c-${envId}`,
              trajectoryId: `t-${envId}`,
              stepCount: 1,
              lastModifiedTime: new Date(now).toISOString(),
            },
          ],
        };
      },
      async getGeneratorMetadata() {
        return {
          ok: true,
          data: [
            {
              stepIndices: [0],
              executionId: `exec-${envId}`,
              responseModel: 'gemini-3.8-flash-n',
              usage: { inputTokens: '4', outputTokens: '5' },
            },
          ],
        };
      },
      async getTrajectorySteps() {
        return {
          ok: true,
          data: [
            {
              idx: 0,
              type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
              status: 'CORTEX_STEP_STATUS_DONE',
              metadata: { createdAt: new Date(now).toISOString(), executionId: `exec-${envId}` },
            },
          ],
        };
      },
    },
  });

  const coordinator = new RemoteUsageSyncCoordinator({
    getTargets: () => [makeTarget(envA, 'host-fail', true), makeTarget(envB, 'host-ok', false)],
    ledger,
    observationStore: coordStore,
    resolveMatchedLocalAccountId: (email) => email.split('@')[0],
    includeQuotaInIdentityProbe: false,
  });

  const round1 = await coordinator.syncNow({ nowMs: now });
  assert.equal(round1.ok, false, 'round reports error for envA');
  assert.equal(round1.eventsSaved, 1, 'envB still syncs and commits 1 event');
  assert.equal(round1.receiptsUpdated, 1, 'only envB advances receipt');

  // Replay round2 with same receipts -> no double-counting!
  const round2 = await coordinator.syncNow({ nowMs: now + 1000 });
  assert.equal(round2.eventsSaved, 0, 'receipt replay must not double-count envB');
  const savedEvents = await ledger.load();
  assert.equal(savedEvents.length, 1);
  assert.equal(savedEvents[0].environment_id, envB);
  assert.equal(savedEvents[0].account_id, 'ok-b');
  assert.equal(savedEvents[0].total_tokens, 9);

  // C) RemoteEnvCoordinator heartbeat must NOT write unverified/reconnected identity into observationStore
  const envCoordStore = new RemoteAccountObservationStore();
  const envCoord = new RemoteEnvCoordinator({
    isStopping: () => false,
    isFixture: () => false,
    controller: {
      getConnectedRemoteRpcTargets: () => [
        {
          remoteKey: 'rk-hb',
          hostLabel: 'hb-host',
          environmentId: 'ssh:hb',
          origin: 'http://127.0.0.1:1',
          rpcClient: {},
          email: 'stale@example.invalid',
          name: null,
          accountType: 'consumer',
          matchedLocalAccountId: 'stale',
          state: 'connected',
          windowCount: 1,
          lastIdentityVerifiedAt: now - 900_000,
          reconnected: true,
        },
      ],
      getRemoteSessionsSnapshot: () => [],
      getEnvironmentWindowCounts: () => new Map(),
      getLocalWindowsCount: () => 0,
      getLocalFocusedAt: () => 0,
      getFocusedEnvironmentId: () => 'local',
      refreshRemoteSessionsQuota: async () => {},
    },
    remoteSyncCoordinator: {
      observationStore: envCoordStore,
      recordObservation: (p) => envCoordStore.recordObservation(p),
      markEnvironmentDisconnected: () => {},
      triggerSync: () => false,
      syncNow: async () => ({
        ok: true,
        revision: 0,
        targetCount: 0,
        eventsSaved: 0,
        receiptsUpdated: 0,
        authExpiredTargets: [],
        abortedByBudget: false,
        errors: [],
      }),
    },
    usageManager: {
      setKnownEnvironments: () => {},
      setOnlineRemoteEnvironments: () => {},
      getRemoteSyncRevision: () => 0,
    },
    accountsManager: {
      getConfiguredQuotaStaleSeconds: () => 300,
      getAccountQuotaOverview: () => ({}),
    },
    environmentRegistry: { buildSnapshot: () => ({}) },
    matchCachedAccountId: () => 'stale',
    getQuotaRefreshIntervalMs: () => 0,
  });
  envCoord.syncRemoteTargetStateAndMaybeTriggerSync();
  assert.equal(
    envCoordStore.resolveAttribution('ssh:hb', nowSec).account_confidence,
    'unknown',
    'reconnected target heartbeat must not record unverified cached identity',
  );
  assert.equal(existsSync(join(dir, 'usage-ledger-v2.sqlite')), true);
});
}

{
function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('10: SSH sync timestamp published only after ledger commit across failure, retry, cache-flush-error, replay, and partial dual-env', async (t) => {
  const now1 = Date.UTC(2026, 10, 20, 6, 0, 0);
  const now2 = now1 + 60_000;
  const now3 = now2 + 60_000;
  const sec1 = Math.floor(now1 / 1000);
  const sec2 = Math.floor(now2 / 1000);

  const makeRpc = (tsMs, execId, genCount = 1) => ({
    async probeUserAndQuota() {
      return { ok: true, data: { email: 'demo@example.invalid', accountType: 'consumer' } };
    },
    async getAllCascadeTrajectories() {
      return {
        ok: true,
        data: [
          { cascadeId: 'c1', trajectoryId: 't1', stepCount: genCount, lastModifiedTime: new Date(tsMs).toISOString() },
        ],
      };
    },
    async getGeneratorMetadata(_cid, offset = 0) {
      const items = [];
      for (let i = 0; i < genCount; i++) {
        items.push({
          stepIndices: [i],
          executionId: `${execId}-${i}`,
          responseModel: 'gemini-3.8-flash-n',
          usage: { inputTokens: '4', outputTokens: '5' },
        });
      }
      return { ok: true, data: items.slice(offset), complete: true, nextOffset: items.length };
    },
    async getTrajectorySteps() {
      const steps = [];
      for (let i = 0; i < genCount; i++) {
        steps.push({
          idx: i,
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: { createdAt: new Date(tsMs).toISOString(), executionId: `${execId}-${i}` },
        });
      }
      return { ok: true, data: steps, complete: true };
    },
  });

  // 1) First failure -> no lastSyncedAt after restart, only lastAttemptedAt
  {
    const dir = makeTempDir('gb-b5-10-firstfail-');
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const c = new RemoteUsageSyncCoordinator({
      stateDir: dir,
      getTargets: () => [
        {
          remoteKey: 'demo',
          environmentId: 'ssh:demo',
          hostLabel: 'demo',
          email: 'demo@example.invalid',
          lastIdentityVerifiedAt: now1,
          state: 'connected',
          rpcClient: makeRpc(now1, 'e1'),
        },
      ],
      ledger: {
        receipts: async () => ({}),
        save: async () => {
          throw new Error('simulated write failure');
        },
      },
    });
    await assert.rejects(() => c.syncNow({ nowMs: now1 }), /simulated write failure/);
    assert.equal(c.getRevision(), 0);
    await c.shutdown();

    const reloaded = new RemoteAccountObservationStore({ stateDir: dir });
    const env = reloaded.listEnvironments().find((e) => e.environmentId === 'ssh:demo');
    assert.equal(env?.lastSyncedAt, undefined, 'first failure must not produce lastSyncedAt');
    assert.equal(env?.lastAttemptedAt, sec1, 'attempt time is recorded separately');
  }

  // 2) Existing old time T1 followed by failure at T2 -> keeps T1; retry succeeds at T2 -> publishes T2; replay never regresses or double-counts
  {
    const dir = makeTempDir('gb-b5-10-retry-');
    const ledger = new UsageLedger(dir);
    t.after(async () => {
      await ledger.close(1000);
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    let failSave = false;
    let currentRpc = makeRpc(now1, 'e1', 1);
    const makeCoord = () =>
      new RemoteUsageSyncCoordinator({
        stateDir: dir,
        getTargets: () => [
          {
            remoteKey: 'demo',
            environmentId: 'ssh:demo',
            hostLabel: 'demo',
            email: 'demo@example.invalid',
            lastIdentityVerifiedAt: now1,
            state: 'connected',
            rpcClient: currentRpc,
          },
        ],
        ledger: {
          receipts: (opts) => ledger.receipts(opts),
          save: async (evs, opts) => {
            if (failSave) throw new Error('disk full on T2');
            return ledger.save(evs, opts);
          },
        },
      });

    // Round 1 succeeds at now1
    const c1 = makeCoord();
    const r1 = await c1.syncNow({ nowMs: now1 });
    assert.equal(r1.ok, true);
    assert.equal(r1.eventsSaved, 1);
    await c1.shutdown();
    assert.equal(new RemoteAccountObservationStore({ stateDir: dir }).listEnvironments()[0]?.lastSyncedAt, sec1);

    // Round 2 at now2 fails save -> lastSyncedAt must remain sec1 after restart
    failSave = true;
    currentRpc = makeRpc(now2, 'e1', 2);
    const c2 = makeCoord();
    await assert.rejects(() => c2.syncNow({ nowMs: now2 }), /disk full on T2/);
    await c2.shutdown();
    const afterFailEnv = new RemoteAccountObservationStore({ stateDir: dir }).listEnvironments()[0];
    assert.equal(afterFailEnv?.lastSyncedAt, sec1, 'failed round must preserve prior lastSyncedAt');
    assert.equal(afterFailEnv?.lastAttemptedAt, sec2);

    // Round 3 retry succeeds at now2 -> advances to sec2; replay with older timestamp does not regress or double-count
    failSave = false;
    const c3 = makeCoord();
    const r3 = await c3.syncNow({ nowMs: now2 });
    assert.equal(r3.ok, true);
    await c3.shutdown();
    const afterRetryEnv = new RemoteAccountObservationStore({ stateDir: dir }).listEnvironments()[0];
    assert.equal(afterRetryEnv?.lastSyncedAt, sec2);

    // Replay does not regress time or double-count events
    const c4 = makeCoord();
    const r4 = await c4.syncNow({ nowMs: now3 });
    assert.equal(r4.eventsSaved, 0);
    await c4.shutdown();
    assert.equal((await ledger.load()).length, 2, 'exactly 2 events without double-counting');
    assert.equal(new RemoteAccountObservationStore({ stateDir: dir }).listEnvironments()[0]?.lastSyncedAt, sec2);
  }

  // 3) Ledger commits successfully but observation cache flush fails -> restart rebuilds time from ledger receipts and never double-bills
  {
    const dir = makeTempDir('gb-b5-10-obs-fail-');
    const ledger = new UsageLedger(dir);
    t.after(async () => {
      await ledger.close(1000);
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const obsStore = new RemoteAccountObservationStore({ stateDir: dir });
    obsStore.flush = async () => {
      throw new Error('simulated observation cache flush error');
    };
    const c = new RemoteUsageSyncCoordinator({
      stateDir: dir,
      observationStore: obsStore,
      getTargets: () => [
        {
          remoteKey: 'demo',
          environmentId: 'ssh:demo',
          hostLabel: 'demo',
          email: 'demo@example.invalid',
          lastIdentityVerifiedAt: now1,
          state: 'connected',
          rpcClient: makeRpc(now1, 'e-obsfail', 1),
        },
      ],
      ledger,
    });
    const res = await c.syncNow({ nowMs: now1 });
    assert.equal(res.ok, true);
    assert.equal(res.eventsSaved, 1);

    // Simulate restart: reconstruct observationStore time from persisted ledger receipts
    const persistedReceipts = await ledger.receipts({ scopedByEnvironment: true });
    const freshStore = new RemoteAccountObservationStore({ stateDir: join(dir, 'fresh-obs') });
    freshStore.reconcileFromCommittedReceipts(Object.values(persistedReceipts));
    assert.equal(freshStore.listEnvironments()[0]?.lastSyncedAt, sec1);

    // Subsequent sync after restart reads persisted ledger receipts -> 0 new events (no double-billing)
    const cAfterRestart = new RemoteUsageSyncCoordinator({
      stateDir: join(dir, 'fresh-obs'),
      observationStore: freshStore,
      getTargets: () => [
        {
          remoteKey: 'demo',
          environmentId: 'ssh:demo',
          hostLabel: 'demo',
          email: 'demo@example.invalid',
          lastIdentityVerifiedAt: now1,
          state: 'connected',
          rpcClient: makeRpc(now1, 'e-obsfail', 1),
        },
      ],
      ledger,
    });
    const replayRes = await cAfterRestart.syncNow({ nowMs: now2 });
    assert.equal(replayRes.eventsSaved, 0, 'must not double-bill after restart when ledger committed');
    assert.equal((await ledger.load()).length, 1);
  }

  // 4) Two environments partial success (envA fails identity probe, envB succeeds) -> only envB publishes lastSyncedAt
  {
    const dir = makeTempDir('gb-b5-10-partial-');
    const ledger = new UsageLedger(dir);
    t.after(async () => {
      await ledger.close(1000);
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const c = new RemoteUsageSyncCoordinator({
      stateDir: dir,
      getTargets: () => [
        {
          remoteKey: 'rk-a',
          environmentId: 'ssh:env-a-fail',
          hostLabel: 'env-a',
          email: 'a@example.invalid',
          lastIdentityVerifiedAt: now1 - 900_000,
          reconnected: true,
          state: 'connected',
          rpcClient: {
            ...makeRpc(now1, 'ea', 1),
            async probeUserAndQuota() {
              return { ok: false, reason: 'rpc_error', authExpired: false };
            },
          },
        },
        {
          remoteKey: 'rk-b',
          environmentId: 'ssh:env-b-ok',
          hostLabel: 'env-b',
          email: 'b@example.invalid',
          lastIdentityVerifiedAt: now1,
          state: 'connected',
          rpcClient: makeRpc(now1, 'eb', 1),
        },
      ],
      ledger,
    });
    const res = await c.syncNow({ nowMs: now1 });
    assert.equal(res.ok, false);
    assert.equal(res.eventsSaved, 1);
    await c.shutdown();

    const envs = new RemoteAccountObservationStore({ stateDir: dir }).listEnvironments();
    const envA = envs.find((e) => e.environmentId === 'ssh:env-a-fail');
    const envB = envs.find((e) => e.environmentId === 'ssh:env-b-ok');
    assert.equal(envA?.lastSyncedAt, undefined, 'failed identity env must NOT publish lastSyncedAt');
    assert.equal(envB?.lastSyncedAt, sec1, 'healthy env must publish its committed lastSyncedAt');
  }
});
}

{
  const mkdtemp = v132RemMkdtemp, rm = v132RemRm;
function makeTempSandbox(t, prefix) {
  const cleanups = [];
  const promise = mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      await cleanups[i]();
    }
    const dir = await promise;
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return promise.then(dir => ({
    dir,
    defer(fn) {
      cleanups.push(fn);
    },
  }));
}

test('P1-08: SSH 上游补齐旧记录时间戳后，force 同步从待回补偏移重新拉取并持久化 unresolved_ts_offset', async t => {
  const sandbox = await makeTempSandbox(t, 'gb-p108-');
  const ledger = new UsageLedger(join(sandbox.dir, 'state'));
  sandbox.defer(() => ledger.close());

  const trajId = 'traj-p108-backfill';
  let resolvedTs = false;
  const requestedOffsets = [];
  const rpcClient = {
    async probeUserAndQuota() {
      return {
        ok: true,
        latencyMs: 5,
        data: {
          email: 'ssh-user@example.invalid',
          name: 'SSH User',
          tier: 'PRO',
          quota: null,
        },
      };
    },
    async getAllCascadeTrajectories() {
      return {
        ok: true,
        latencyMs: 5,
        data: [
          {
            cascadeId: trajId,
            trajectoryId: trajId,
            stepCount: 2,
            lastModifiedTime: '2026-12-01T10:00:00Z',
          },
        ],
      };
    },
    async getGeneratorMetadata(_id, startIdx = 0) {
      requestedOffsets.push(startIdx);
      const all = [
        {
          responseModel: 'claude-sonnet-4-6',
          usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0 },
          stepIndices: [0],
        },
        {
          responseModel: 'claude-sonnet-4-6',
          usage: { inputTokens: 500, outputTokens: 100, cacheReadTokens: 0 },
          stepIndices: [1],
        },
      ];
      return {
        ok: true,
        latencyMs: 5,
        complete: true,
        data: all.slice(startIdx),
      };
    },
    async getTrajectorySteps(_id, startIdx = 0) {
      const steps = [
        { idx: 0, type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: resolvedTs ? { createdAt: '2026-12-01T10:00:05Z' } : {} },
        { idx: 1, type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: { createdAt: '2026-12-01T10:00:10Z' } },
      ];
      return {
        ok: true,
        latencyMs: 5,
        complete: true,
        data: steps.slice(startIdx),
      };
    },
  };

  const target = {
    remoteKey: 'ssh:host-a',
    hostLabel: 'host-a',
    environmentId: 'ssh:host-a',
    rpcClient,
    email: 'ssh-user@example.invalid',
    state: 'connected',
    lastIdentityVerifiedAt: Date.now(),
  };

  // 第 1 轮：第 0 条事件缺少时间戳，收据应记录 unresolved_ts_offset = 0
  const r1 = await syncRemoteSessionUsage({ target, receipts: {} });
  assert.equal(r1.ok, true);
  assert.equal(r1.receipts.length, 1);
  assert.equal(r1.receipts[0].unresolved_ts_offset, 0, '缺时间戳记录必须记录 unresolved_ts_offset');

  // 验证 UsageLedger 持久化并读回 unresolved_ts_offset（保持 user_version = 2）
  await ledger.save(r1.events, { receipts: r1.receipts });
  const persistedReceipts = await ledger.receipts();
  const savedReceipt = persistedReceipts[r1.receipts[0].source_id];
  assert.equal(savedReceipt?.unresolved_ts_offset, 0, 'sync_receipts 必须持久化 unresolved_ts_offset');

  // 第 2 轮：上游补齐第 0 条时间戳后，强制同步必须回退到偏移 0 回补
  resolvedTs = true;
  requestedOffsets.length = 0;
  const r2 = await syncRemoteSessionUsage({
    target,
    receipts: persistedReceipts,
    force: true,
  });
  assert.equal(r2.ok, true);
  assert.ok(requestedOffsets.includes(0), `force 同步必须回退至待回补偏移 0，实际偏移: ${JSON.stringify(requestedOffsets)}`);
  const backfilledFirst = r2.events.find(e => e.generation_index === 0);
  assert.ok(backfilledFirst && backfilledFirst.timestamp_seconds > 0, '旧事件时间戳必须成功回补');
  assert.equal(r2.receipts[0].unresolved_ts_offset, undefined, '全部补齐后应清除 unresolved_ts_offset');
});

test('R2-P1-04: 首条记录永久缺时间戳且超过单轮分页预算时，主增量仍稳步推进追平全部后续页', async () => {
  const trajId = 'traj-r2-p104-five';
  const allGens = [0, 1, 2, 3, 4].map(idx => ({
    responseModel: 'claude-sonnet-4-6',
    usage: { inputTokens: 100 * (idx + 1), outputTokens: 20, cacheReadTokens: 0 },
    stepIndices: [idx],
  }));
  const allSteps = [0, 1, 2, 3, 4].map(idx => ({
    idx,
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    // index 0 永久缺时间戳，index 1..4 正常
    metadata: idx === 0 ? {} : { createdAt: `2026-12-01T10:00:0${idx}Z` },
  }));

  const seenOffsets = [];
  const rpcClient = {
    async probeUserAndQuota() {
      return { ok: true, latencyMs: 1, data: { email: 'ssh@example.invalid', name: 'SSH', tier: 'PRO', quota: null } };
    },
    async getAllCascadeTrajectories() {
      return {
        ok: true,
        latencyMs: 1,
        data: [{ cascadeId: trajId, trajectoryId: trajId, stepCount: 5, lastModifiedTime: '2026-12-01T10:00:04Z' }],
      };
    },
    async getGeneratorMetadata(_id, startIdx = 0) {
      seenOffsets.push(startIdx);
      const page = allGens.slice(startIdx, startIdx + 2);
      const nextOffset = startIdx + page.length;
      return {
        ok: true,
        latencyMs: 1,
        data: page,
        nextOffset,
        complete: nextOffset >= allGens.length,
        ...(nextOffset < allGens.length ? { partialReason: 'page_limit' } : {}),
      };
    },
    async getTrajectorySteps(_id, startIdx = 0) {
      return { ok: true, latencyMs: 1, complete: true, data: allSteps.slice(startIdx) };
    },
  };
  const target = {
    remoteKey: 'ssh:host-b',
    hostLabel: 'host-b',
    environmentId: 'ssh:host-b',
    rpcClient,
    email: 'ssh@example.invalid',
    state: 'connected',
    lastIdentityVerifiedAt: 1_764_583_200_000,
  };

  let receipts = {};
  const collectedIndices = new Set();
  for (let round = 0; round < 3; round++) {
    const res = await syncRemoteSessionUsage({
      target,
      receipts,
      nowMs: 1_764_583_200_000 + round * 301_000,
    });
    for (const ev of res.events) collectedIndices.add(ev.generation_index);
    receipts = Object.fromEntries(res.receipts.map(r => [r.source_id, r]));
  }
  assert.deepEqual(seenOffsets, [0, 2, 4], `3 轮分页偏移必须连续推进 [0, 2, 4]，实际: ${JSON.stringify(seenOffsets)}`);
  assert.deepEqual([...collectedIndices].sort((a, b) => a - b), [0, 1, 2, 3, 4], '全部 5 条事件均须入账');
  const finalReceipt = Object.values(receipts)[0];
  assert.equal(finalReceipt.cursor_offset, 5);
  assert.equal(finalReceipt.incomplete, undefined);
  assert.equal(finalReceipt.unresolved_ts_offset, 0, '追平后仍保留待回补游标供后续有界回补');
});

test('R3-P1-06: 持续活跃会话不断刷新 committed_at 时，跨过 300s 窗口仍能由独立时钟触发时间戳回补', async () => {
  const cascadeId = 'traj-r3-p106-active';
  const baseSec = 1_760_000_000;
  let ts0Ready = false;
  let totalRecords = 2;

  const rpcClient = {
    async probeUserAndQuota() {
      return { ok: true, latencyMs: 1, data: { email: 'ssh@example.invalid', name: 'SSH', tier: 'PRO', quota: null } };
    },
    async getAllCascadeTrajectories() {
      return {
        ok: true,
        latencyMs: 1,
        data: [{
          cascadeId,
          trajectoryId: cascadeId,
          stepCount: totalRecords,
          lastModifiedTime: new Date((baseSec + totalRecords * 60) * 1000).toISOString(),
        }],
      };
    },
    async getGeneratorMetadata(_cid, startIndex = 0) {
      const data = [];
      for (let idx = startIndex; idx < totalRecords; idx++) {
        data.push({
          idx,
          model: 'MODEL_PLACEHOLDER_M26',
          responseModel: 'claude-sonnet-4-6',
          usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0 },
          stepIndices: [idx],
        });
      }
      return { ok: true, latencyMs: 1, data, nextOffset: totalRecords, complete: true };
    },
    async getTrajectorySteps(_cid, startIndex = 0) {
      const data = [];
      for (let idx = startIndex; idx < totalRecords; idx++) {
        data.push({
          idx,
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          metadata: idx === 0 && !ts0Ready ? {} : { createdAt: new Date((baseSec + idx * 60) * 1000).toISOString() },
        });
      }
      return { ok: true, latencyMs: 1, data, nextOffset: totalRecords, complete: true };
    },
  };
  const target = {
    remoteKey: 'ssh:r3-p106',
    hostLabel: 'r3-host',
    environmentId: 'ssh:r3-p106',
    rpcClient,
    email: 'ssh@example.invalid',
    state: 'connected',
    lastIdentityVerifiedAt: baseSec * 1000,
  };

  let receipts = {};
  // 第 1 轮 (t = 0s): 记录 0 无时间戳，记录 1 正常 -> unresolved_ts_offset = 0
  let res = await syncRemoteSessionUsage({
    target,
    receipts,
    nowMs: baseSec * 1000,
  });
  receipts = Object.fromEntries(res.receipts.map(r => [r.source_id, r]));
  const srcId = Object.keys(receipts)[0];
  assert.equal(receipts[srcId].unresolved_ts_offset, 0);

  // 第 2~5 轮 (t = 60s, 120s, 180s, 240s): 持续每分钟新增 1 条消息且记录 0 时间戳已就绪，committed_at 不断刷新
  ts0Ready = true;
  for (const offsetSec of [60, 120, 180, 240]) {
    totalRecords += 1;
    res = await syncRemoteSessionUsage({
      target,
      receipts,
      nowMs: (baseSec + offsetSec) * 1000,
    });
    receipts = Object.fromEntries(res.receipts.map(r => [r.source_id, r]));
  }
  assert.equal(receipts[srcId].unresolved_ts_offset, 0, '300s 冷却内保持增量推进');

  // 第 6 轮 (t = 301s): 虽然距上次 committed_at 仅 61s，但独立回补时钟已跨过 300s，必须立即回补并清零 unresolved_ts_offset
  totalRecords += 1;
  res = await syncRemoteSessionUsage({
    target,
    receipts,
    nowMs: (baseSec + 301) * 1000,
  });
  receipts = Object.fromEntries(res.receipts.map(r => [r.source_id, r]));
  assert.equal(receipts[srcId].unresolved_ts_offset, undefined, '持续活跃会话跨过 300s 后必须通过独立时钟完成回补');
  assert.equal(receipts[srcId].cursor_offset, totalRecords);
});

test('R2-P1-REMOTE: force 历史回补分页截断于 prevCursor 之前时，不得提前推进 last_modified_sec/step_count 导致漏采尾部增量', async () => {
  const baseSec = 1_760_000_000;
  const cascadeId = 'traj-force-backfill-tail';
  let totalRecords = 100;
  let lastMod = baseSec + 1000;
  let stepCount = 50;
  let forceTruncateBeforeHead = false;

  const rpcClient = {
    async getAllCascadeTrajectories() {
      return {
        ok: true,
        latencyMs: 1,
        data: [{
          cascadeId,
          stepCount,
          lastModifiedTime: new Date(lastMod * 1000).toISOString(),
        }],
      };
    },
    async getGeneratorMetadata(_cid, startIndex = 0) {
      if (forceTruncateBeforeHead) {
        const data = [];
        for (let idx = startIndex; idx < Math.min(60, totalRecords); idx += 1) {
          data.push({
            idx,
            model: 'MODEL_PLACEHOLDER_M26',
            responseModel: 'claude-sonnet-4-6',
            usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0 },
            stepIndices: [idx],
            timestampSeconds: baseSec + idx,
          });
        }
        return { ok: true, latencyMs: 1, data, nextOffset: 60, complete: false, partialReason: 'page_limit' };
      }
      const data = [];
      for (let idx = startIndex; idx < totalRecords; idx += 1) {
        data.push({
          idx,
          model: 'MODEL_PLACEHOLDER_M26',
          responseModel: 'claude-sonnet-4-6',
          usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0 },
          stepIndices: [idx],
          timestampSeconds: baseSec + idx,
        });
      }
      return { ok: true, latencyMs: 1, data, nextOffset: totalRecords, complete: true };
    },
    async getTrajectorySteps() {
      return { ok: true, latencyMs: 1, data: [], nextOffset: 0, complete: true };
    },
  };

  const target = {
    remoteKey: 'ssh:dev-tail',
    hostLabel: 'dev-tail',
    environmentId: 'ssh:dev-tail',
    rpcClient,
    email: 'ssh@example.invalid',
    state: 'connected',
    lastIdentityVerifiedAt: baseSec * 1000,
  };

  // 第 0 轮：建立基线回执 (cursor=100, last_modified_sec=baseSec+1000, step_count=50)
  const res0 = await syncRemoteSessionUsage({
    target,
    receipts: {},
    nowMs: (baseSec + 1000) * 1000,
  });
  const receipts0 = Object.fromEntries(res0.receipts.map(r => [r.source_id, r]));
  const srcId = Object.keys(receipts0)[0];
  assert.ok(srcId);
  assert.equal(receipts0[srcId].cursor_offset, 100);

  // 第 1 轮：新增尾部记录 100..119，force 回补在 offset=60 < prevCursor(100) 截断
  totalRecords = 120;
  lastMod = baseSec + 2000;
  stepCount = 80;
  forceTruncateBeforeHead = true;
  const res1 = await syncRemoteSessionUsage({
    target,
    receipts: receipts0,
    force: true,
    nowMs: (baseSec + 2500) * 1000,
  });
  const receipt1 = res1.receipts.find(r => r.source_id === srcId);
  assert.ok(receipt1);
  assert.equal(receipt1.cursor_offset, 100, '截断在 prevCursor 之前时游标保持 100');
  assert.equal(receipt1.last_modified_sec, baseSec + 1000, '不得提前推进 last_modified_sec 掩盖未同步的尾部增量');
  assert.equal(receipt1.step_count, 50, '不得提前推进 step_count 掩盖未同步的尾部增量');

  // 第 2 轮：常规增量同步必须识别出 last_modified_sec/step_count 仍有新尾部更新，立即追平至 120
  forceTruncateBeforeHead = false;
  const res2 = await syncRemoteSessionUsage({
    target,
    receipts: Object.fromEntries(res1.receipts.map(r => [r.source_id, r])),
    force: false,
    nowMs: (baseSec + 2510) * 1000,
  });
  const receipt2 = res2.receipts.find(r => r.source_id === srcId);
  assert.ok(receipt2);
  assert.equal(receipt2.cursor_offset, 120, '常规增量同步必须立即追平 100..120 新增尾部记录');
  assert.equal(receipt2.last_modified_sec, lastMod);
  assert.equal(receipt2.step_count, stepCount);
});
}
