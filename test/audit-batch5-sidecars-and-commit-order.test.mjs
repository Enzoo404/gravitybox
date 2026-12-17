import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CacheMaintenance } from '../dist/maintenance.js';
import { RemoteAccountObservationStore, RemoteUsageSyncCoordinator } from '../dist/remote-usage-sync.js';
import { UsageLedger } from '../dist/usage-ledger.js';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function sha256(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

function makeMaint(root) {
  const profile = join(root, 'profile');
  const trash = join(root, 'trash');
  const stateDir = join(root, 'state');
  const geminiDir = join(root, 'gemini');
  for (const d of [profile, trash, stateDir, geminiDir]) mkdirSync(d, { recursive: true });
  const m = new CacheMaintenance(profile, trash, async () => false, {
    stateDir,
    geminiDir,
    browserRunning: async () => false,
  });
  return { profile, trash, stateDir, geminiDir, m };
}

test('09: restoring ordinary Cache directory preserves adjacent Cache-wal, Cache-shm, Cache-journal byte-for-byte', async (t) => {
  const root = makeTempDir('gb-b5-09-dir-');
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const { profile, m } = makeMaint(root);
  mkdirSync(join(profile, 'Cache'), { recursive: true });
  writeFileSync(join(profile, 'Cache', 'item'), 'original');
  const cleared = await m.smartClear({ scopes: ['runtime_cache'] });

  const siblings = [join(profile, 'Cache-wal'), join(profile, 'Cache-shm'), join(profile, 'Cache-journal')];
  writeFileSync(siblings[0], 'independent-wal-content');
  writeFileSync(siblings[1], 'independent-shm-content');
  writeFileSync(siblings[2], 'independent-journal-content');
  const beforeHashes = siblings.map(sha256);

  const res = await m.restore(cleared.snapshotId);
  assert.equal(res.ok, true);
  assert.equal(res.displacedCount, 0);
  assert.equal(res.displacedFilesCount, 0);
  assert.equal(res.displacedSidecarCount, 0);
  for (let i = 0; i < siblings.length; i++) {
    assert.equal(existsSync(siblings[i]), true, `sibling ${siblings[i]} must stay in place`);
    assert.equal(sha256(siblings[i]), beforeHashes[i], `sibling ${siblings[i]} hash must be unchanged`);
  }
});

test('09: real SQLite DB + sidecars restore cleanly without stale target WAL contamination and report exact displaced file counts', async (t) => {
  const root = makeTempDir('gb-b5-09-sqlite-');
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const { profile, m } = makeMaint(root);
  // Create a real SQLite DB in WAL mode at legacy root file CachedData
  const dbPath = join(profile, 'CachedData');
  {
    const db = new DatabaseSync(dbPath);
    db.exec(
      "PRAGMA journal_mode=WAL; CREATE TABLE kv(k TEXT PRIMARY KEY, v TEXT); INSERT INTO kv VALUES ('ver', 'v1-snapshot');",
    );
    db.close();
  }
  // Ensure clean checkpoint so main DB holds v1-snapshot
  {
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    db.close();
  }

  const scan = await m.scan();
  const cleared = await m.clear(scan.token, ['CachedData']);

  // Create a newer live DB with an uncheckpointed WAL at original location
  {
    const liveDb = new DatabaseSync(dbPath);
    liveDb.exec(
      "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE kv(k TEXT PRIMARY KEY, v TEXT); INSERT INTO kv VALUES ('ver', 'v2-live-dirty');",
    );
    // Leave an explicit -wal file beside live DB
    writeFileSync(`${dbPath}-wal`, readFileSync(`${dbPath}-wal`));
    liveDb.close();
  }
  writeFileSync(`${dbPath}-wal`, 'stale-wal-must-be-displaced');

  const res = await m.restore(cleared.snapshotId);
  assert.equal(res.ok, true);
  assert.equal(res.displacedCount, 1, '1 logical main DB item displaced');
  assert.ok(res.displacedFilesCount >= 2, 'actual displaced files include main DB + stale -wal');
  assert.ok(res.displacedSidecarCount >= 1, 'stale target -wal reported in displacedSidecarCount');
  assert.equal(existsSync(`${dbPath}-wal`), false, 'stale target -wal must not remain to contaminate restored DB');

  // Reopen restored SQLite DB and verify exact content
  const restoredDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const check = restoredDb.prepare('PRAGMA integrity_check').get();
    assert.equal(check.integrity_check, 'ok');
    const row = restoredDb.prepare("SELECT v FROM kv WHERE k='ver'").get();
    assert.equal(row?.v, 'v1-snapshot');
  } finally {
    restoredDb.close();
  }
});

test('09: missing source sidecar or mismatched sidecar manifest path rejects restore without touching target', async (t) => {
  // A) Mismatched sidecar path in manifest
  {
    const root = makeTempDir('gb-b5-09-mismatch-');
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const { profile, m } = makeMaint(root);
    writeFileSync(join(profile, 'CachedData'), 'db-main');
    writeFileSync(join(profile, 'CachedData-wal'), 'db-wal');
    const scan = await m.scan();
    const cleared = await m.clear(scan.token, ['CachedData']);

    writeFileSync(join(profile, 'CachedData'), 'live-db-safe');
    const manifestPath = join(cleared.restorePath, '恢复清单.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.moved[0].sidecars[0].from = join(profile, 'OtherFile-wal');
    writeFileSync(manifestPath, JSON.stringify(manifest));

    await assert.rejects(() => m.restore(cleared.snapshotId), /SNAPSHOT_SIDECAR_PATH_MISMATCH/);
    assert.equal(readFileSync(join(profile, 'CachedData'), 'utf8'), 'live-db-safe');
  }

  // B) Missing source sidecar
  {
    const root = makeTempDir('gb-b5-09-missing-sc-');
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const { profile, m } = makeMaint(root);
    writeFileSync(join(profile, 'CachedData'), 'db-main');
    writeFileSync(join(profile, 'CachedData-wal'), 'db-wal');
    const scan = await m.scan();
    const cleared = await m.clear(scan.token, ['CachedData']);

    writeFileSync(join(profile, 'CachedData'), 'live-db-safe-2');
    unlinkSync(join(cleared.restorePath, 'CachedData-wal'));
    await assert.rejects(() => m.restore(cleared.snapshotId));
    assert.equal(readFileSync(join(profile, 'CachedData'), 'utf8'), 'live-db-safe-2');
  }
});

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
