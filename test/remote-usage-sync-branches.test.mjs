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
