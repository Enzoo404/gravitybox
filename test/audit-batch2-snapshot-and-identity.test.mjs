import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, unlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CacheMaintenance } from '../dist/maintenance.js';
import {
  RemoteAccountObservationStore,
  RemoteUsageSyncCoordinator,
  syncRemoteSessionUsage,
} from '../dist/remote-usage-sync.js';
import { RemoteEnvCoordinator } from '../dist/remote-env-coordinator.js';
import { UsageLedger } from '../dist/usage-ledger.js';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function setupMaintenanceEnv(root, extraOpts = {}) {
  const profile = join(root, 'profile');
  const trash = join(root, 'trash');
  const stateDir = join(root, 'state');
  const geminiDir = join(root, 'gemini');
  for (const d of [profile, trash, stateDir, geminiDir]) mkdirSync(d, { recursive: true });
  const m = new CacheMaintenance(profile, trash, async () => false, {
    stateDir,
    geminiDir,
    browserRunning: async () => false,
    ...extraOpts,
  });
  return { profile, trash, stateDir, geminiDir, m };
}

test('03: normal 8-byte roundtrip restores byte-identical content and displaces live target', async (t) => {
  const root = makeTempDir('gb-b2-03-normal-');
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const { profile, m } = setupMaintenanceEnv(root);
  mkdirSync(join(profile, 'Cache'), { recursive: true });
  const liveFile = join(profile, 'Cache', 'item');
  writeFileSync(liveFile, 'original');

  const cleared = await m.smartClear({ scopes: ['runtime_cache'] });
  // Place distinct live target before restore
  mkdirSync(join(profile, 'Cache'), { recursive: true });
  writeFileSync(liveFile, 'different-live');

  const hist = await m.history();
  assert.equal(hist[0]?.restorable, true);
  assert.equal(hist[0]?.integrityStatus, 'verified');

  const restored = await m.restore(cleared.snapshotId);
  assert.equal(restored.ok, true);
  assert.equal(restored.displacedCount, 1);
  assert.equal(readFileSync(liveFile, 'utf8'), 'original');
});

test('03: truncated 0-byte, same-length tamper, dir added/deleted file, and 2nd-item corruption all fail before moving live targets', async (t) => {
  const scenarios = [
    'truncate_zero',
    'same_length_tamper',
    'dir_extra_file',
    'dir_missing_file',
    'second_item_corrupt',
  ];

  for (const scenario of scenarios) {
    const root = makeTempDir(`gb-b2-03-${scenario}-`);
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    const { profile, m } = setupMaintenanceEnv(root);
    mkdirSync(join(profile, 'Cache'), { recursive: true });
    writeFileSync(join(profile, 'Cache', 'item'), 'original');
    if (scenario === 'second_item_corrupt') {
      mkdirSync(join(profile, 'GPUCache'), { recursive: true });
      writeFileSync(join(profile, 'GPUCache', 'shader'), 'gpu-1234');
    }

    const cleared = await m.smartClear({ scopes: ['runtime_cache'] });

    // Seed distinct live targets at original locations
    mkdirSync(join(profile, 'Cache'), { recursive: true });
    writeFileSync(join(profile, 'Cache', 'item'), 'live-cache-sentinel');
    if (scenario === 'second_item_corrupt') {
      mkdirSync(join(profile, 'GPUCache'), { recursive: true });
      writeFileSync(join(profile, 'GPUCache', 'shader'), 'live-gpu-sentinel');
    }

    // Inject corruption into vault snapshot
    if (scenario === 'truncate_zero') {
      writeFileSync(join(cleared.restorePath, 'Cache', 'item'), '');
    } else if (scenario === 'same_length_tamper') {
      writeFileSync(join(cleared.restorePath, 'Cache', 'item'), 'tampered');
    } else if (scenario === 'dir_extra_file') {
      writeFileSync(join(cleared.restorePath, 'Cache', 'injected'), 'extra');
    } else if (scenario === 'dir_missing_file') {
      unlinkSync(join(cleared.restorePath, 'Cache', 'item'));
    } else if (scenario === 'second_item_corrupt') {
      // First item Cache stays intact; second item GPUCache is tampered
      writeFileSync(join(cleared.restorePath, 'GPUCache', 'shader'), 'corrupt!');
    }

    const hist = await m.history();
    assert.equal(hist[0]?.restorable, false, `${scenario}: history must not show restorable=true`);
    assert.equal(hist[0]?.integrityStatus, 'corrupted', `${scenario}: integrityStatus must be corrupted`);

    await assert.rejects(() => m.restore(cleared.snapshotId), /SNAPSHOT_CORRUPTED/);
    assert.equal(
      readFileSync(join(profile, 'Cache', 'item'), 'utf8'),
      'live-cache-sentinel',
      `${scenario}: Cache live target untouched`,
    );
    if (scenario === 'second_item_corrupt') {
      assert.equal(
        readFileSync(join(profile, 'GPUCache', 'shader'), 'utf8'),
        'live-gpu-sentinel',
        'GPUCache live target untouched',
      );
    }
    const manifest = JSON.parse(readFileSync(join(cleared.restorePath, '恢复清单.json'), 'utf8'));
    assert.equal(manifest.restoredAt, undefined, `${scenario}: restoredAt must not be set`);
  }
});

test('03: missing/tampered SQLite sidecar blocks restore without displacing live DB', async (t) => {
  const root = makeTempDir('gb-b2-03-sidecar-');
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const { profile, m } = setupMaintenanceEnv(root);
  // CachedData as single file with -wal sidecar (legacy root file)
  writeFileSync(join(profile, 'CachedData'), 'main-db-bytes');
  writeFileSync(join(profile, 'CachedData-wal'), 'wal-bytes-123');

  const scan = await m.scan();
  const cleared = await m.clear(scan.token, ['CachedData']);

  // Place new live DB at original location
  writeFileSync(join(profile, 'CachedData'), 'new-live-db');
  // Tamper sidecar in snapshot
  writeFileSync(join(cleared.restorePath, 'CachedData-wal'), 'wal-corrupted');

  const hist = await m.history();
  assert.equal(hist[0]?.restorable, false);
  await assert.rejects(() => m.restore(cleared.snapshotId), /SNAPSHOT_CORRUPTED/);
  assert.equal(readFileSync(join(profile, 'CachedData'), 'utf8'), 'new-live-db');

  // Also test missing sidecar
  unlinkSync(join(cleared.restorePath, 'CachedData-wal'));
  await assert.rejects(() => m.restore(cleared.snapshotId));
  assert.equal(readFileSync(join(profile, 'CachedData'), 'utf8'), 'new-live-db');
});

test('03: TOCTOU replacement after precheck, legacy missing digest, partial digest, and unknown process state all block overwrite', async (t) => {
  // A) TOCTOU replacement between precheck and execution
  {
    const root = makeTempDir('gb-b2-03-toctou-');
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    let tamperPath = '';
    const { profile, m } = setupMaintenanceEnv(root, {
      beforeRestoreExecute: () => {
        if (tamperPath) writeFileSync(tamperPath, 'swapped!');
      },
    });
    mkdirSync(join(profile, 'Cache'), { recursive: true });
    writeFileSync(join(profile, 'Cache', 'item'), 'original');
    const cleared = await m.smartClear({ scopes: ['runtime_cache'] });
    mkdirSync(join(profile, 'Cache'), { recursive: true });
    writeFileSync(join(profile, 'Cache', 'item'), 'live-protected');
    tamperPath = join(cleared.restorePath, 'Cache', 'item');

    await assert.rejects(() => m.restore(cleared.snapshotId), /SNAPSHOT_CHANGED_AFTER_PRECHECK/);
    assert.equal(readFileSync(join(profile, 'Cache', 'item'), 'utf8'), 'live-protected');
  }

  // B) Legacy manifest without fingerprint & partial digest precision -> unverified, blocks auto-overwrite
  for (const mode of ['legacy_no_digest', 'partial_digest']) {
    const root = makeTempDir(`gb-b2-03-${mode}-`);
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    const { profile, m } = setupMaintenanceEnv(root);
    mkdirSync(join(profile, 'Cache'), { recursive: true });
    writeFileSync(join(profile, 'Cache', 'item'), 'original');
    const cleared = await m.smartClear({ scopes: ['runtime_cache'] });
    mkdirSync(join(profile, 'Cache'), { recursive: true });
    writeFileSync(join(profile, 'Cache', 'item'), 'live-unverified-guard');

    const manifestPath = join(cleared.restorePath, '恢复清单.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (mode === 'legacy_no_digest') {
      delete manifest.clearEvidence;
      delete manifest.transaction;
    } else {
      manifest.clearEvidence.moves[0].digestPrecision = 'partial';
      manifest.transaction.moves[0].digestPrecision = 'partial';
    }
    writeFileSync(manifestPath, JSON.stringify(manifest));

    const hist = await m.history();
    assert.equal(hist[0]?.restorable, false, `${mode} must not be auto-restorable`);
    assert.equal(hist[0]?.integrityStatus, 'unverified', `${mode} must be labeled unverified`);
    await assert.rejects(() => m.restore(cleared.snapshotId), /SNAPSHOT_UNVERIFIED/);
    assert.equal(readFileSync(join(profile, 'Cache', 'item'), 'utf8'), 'live-unverified-guard');
  }

  // C) Interrupted restore retry retains original clearEvidence and still catches tampering
  {
    const root = makeTempDir('gb-b2-03-retry-');
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    const { profile, m } = setupMaintenanceEnv(root);
    mkdirSync(join(profile, 'Cache'), { recursive: true });
    writeFileSync(join(profile, 'Cache', 'item'), 'original');
    const cleared = await m.smartClear({ scopes: ['runtime_cache'] });
    const manifestPath = join(cleared.restorePath, '恢复清单.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    assert.ok(manifest.clearEvidence?.moves?.length > 0, 'clearEvidence must be persisted on clear');

    // Simulate an interrupted prior restore transaction that got rolled back via reconcileMoves
    manifest.transaction = { phase: 'rolled-back', purpose: 'restore', moves: [] };
    writeFileSync(manifestPath, JSON.stringify(manifest));

    // Even after rolled-back restore transaction, clearEvidence still detects tampering!
    writeFileSync(join(cleared.restorePath, 'Cache', 'item'), 'corrupt!');
    mkdirSync(join(profile, 'Cache'), { recursive: true });
    writeFileSync(join(profile, 'Cache', 'item'), 'live-retry-guard');
    await assert.rejects(() => m.restore(cleared.snapshotId), /SNAPSHOT_CORRUPTED/);
    assert.equal(readFileSync(join(profile, 'Cache', 'item'), 'utf8'), 'live-retry-guard');

    // Fix content back to original -> retry succeeds!
    writeFileSync(join(cleared.restorePath, 'Cache', 'item'), 'original');
    const okRes = await m.restore(cleared.snapshotId);
    assert.equal(okRes.ok, true);
    assert.equal(readFileSync(join(profile, 'Cache', 'item'), 'utf8'), 'original');
  }

  // D) Process probe state unknown refuses restore
  {
    const root = makeTempDir('gb-b2-03-unknown-');
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    const { profile, trash, stateDir, geminiDir, m } = setupMaintenanceEnv(root);
    mkdirSync(join(profile, 'Cache'), { recursive: true });
    writeFileSync(join(profile, 'Cache', 'item'), 'original');
    const cleared = await m.smartClear({ scopes: ['runtime_cache'] });
    mkdirSync(join(profile, 'Cache'), { recursive: true });
    writeFileSync(join(profile, 'Cache', 'item'), 'live-unknown');

    const unknownMaint = new CacheMaintenance(profile, trash, async () => 'unknown', {
      stateDir,
      geminiDir,
      browserRunning: async () => false,
    });
    await assert.rejects(() => unknownMaint.restore(cleared.snapshotId));
    assert.equal(readFileSync(join(profile, 'Cache', 'item'), 'utf8'), 'live-unknown');
  }
});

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
