import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  closeSqliteReadPool,
  getIdleSqliteWorkerCountForTest,
  getSqliteScanPoolStatsForTest,
  MAX_ACTIVE_SCAN_WORKERS,
  resetSqliteScanPoolTestCounters,
  runHudDbScanInWorker,
  runSummariesLookupInWorker,
  runUsageDbScanInWorker,
  SqliteReadSnapshot,
  setIdleWorkerTtlForTest,
} from '../dist/sqlite-read.js';

function createUsageFixtureDb(dbPath, rows = 2) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
    `);
    const insertGen = db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)');
    const insertStep = db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)');
    for (let i = 0; i < rows; i += 1) {
      insertGen.run(i, new Uint8Array([0x0a, 0x02, 0x08, 0x01]));
      insertStep.run(i, 14, 3, new Uint8Array([0x08, i + 1]));
    }
  } finally {
    db.close();
  }
}

function createSummariesFixtureDb(dbPath, parentId, childId) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        parent_conversation_id TEXT,
        status TEXT
      );
    `);
    db.prepare(
      'INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, status) VALUES (?, ?, ?)',
    ).run(childId, parentId, 'RUNNING');
  } finally {
    db.close();
  }
}

async function setupPoolFixture(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  await closeSqliteReadPool();
  resetSqliteScanPoolTestCounters();
  t.after(async () => {
    setIdleWorkerTtlForTest();
    await closeSqliteReadPool();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return dir;
}

test('sqlite-read pool: concurrent scans above MAX_ACTIVE_SCAN_WORKERS queue and hand off workers directly without leaking slots', async (t) => {
  const dir = await setupPoolFixture(t, 'gb-sqlite-pool-queue-');
  const dbPaths = Array.from({ length: 6 }, (_, idx) => {
    const p = join(dir, `conv-${idx}.db`);
    createUsageFixtureDb(p, idx + 1);
    return p;
  });

  const pending = dbPaths.map((dbPath) => runUsageDbScanInWorker({ dbPath }));
  const during = getSqliteScanPoolStatsForTest();
  assert.equal(during.activeScanWorkers, MAX_ACTIVE_SCAN_WORKERS);
  assert.equal(during.queuedScanTasks, dbPaths.length - MAX_ACTIVE_SCAN_WORKERS);

  const results = await Promise.all(pending);
  results.forEach((res, idx) => {
    assert.equal(res.ok, true, `scan ${idx} should succeed: ${res.error ?? ''}`);
    assert.equal(res.genRows.length, idx + 1);
  });

  const after = getSqliteScanPoolStatsForTest();
  assert.equal(after.activeScanWorkers, 0);
  assert.equal(after.queuedScanTasks, 0);
  assert.ok(after.idleWorkers <= 1, `idleWorkers must stay <= 1, got ${after.idleWorkers}`);
  assert.ok(
    after.totalWorkersCreated <= MAX_ACTIVE_SCAN_WORKERS,
    `direct handoff should cap worker creation at ${MAX_ACTIVE_SCAN_WORKERS}, got ${after.totalWorkersCreated}`,
  );

  await closeSqliteReadPool();
  assert.equal(getIdleSqliteWorkerCountForTest(), 0);
});

test('sqlite-read pool: aborting a queued scan removes it cleanly and preserves pool capacity for remaining scans', async (t) => {
  const dir = await setupPoolFixture(t, 'gb-sqlite-pool-qabort-');
  const dbPath = join(dir, 'queued.db');
  createUsageFixtureDb(dbPath, 2);

  // Pre-aborted signal short-circuits without claiming any worker slot.
  const preAborted = new AbortController();
  preAborted.abort(new Error('pre-cancelled-usage'));
  const preRes = await runUsageDbScanInWorker({ dbPath }, preAborted.signal);
  assert.equal(preRes.ok, false);
  assert.match(preRes.error ?? '', /pre-cancelled-usage/);
  assert.equal(getSqliteScanPoolStatsForTest().totalWorkersCreated, 0);

  // Fill all active slots synchronously, then queue 3 more tasks and abort the middle queued task before dispatch.
  const activeTasks = Array.from({ length: MAX_ACTIVE_SCAN_WORKERS }, () => runUsageDbScanInWorker({ dbPath }));
  const queuedAc = new AbortController();
  const q1 = runUsageDbScanInWorker({ dbPath });
  const qCancelled = runUsageDbScanInWorker({ dbPath }, queuedAc.signal);
  const q2 = runUsageDbScanInWorker({ dbPath });

  assert.equal(getSqliteScanPoolStatsForTest().activeScanWorkers, MAX_ACTIVE_SCAN_WORKERS);
  assert.equal(getSqliteScanPoolStatsForTest().queuedScanTasks, 3);

  queuedAc.abort(new Error('cancelled-while-queued'));
  assert.equal(getSqliteScanPoolStatsForTest().queuedScanTasks, 2);

  const cancelledRes = await qCancelled;
  assert.equal(cancelledRes.ok, false);
  assert.match(cancelledRes.error ?? '', /cancelled-while-queued/);

  const remainingResults = await Promise.all([...activeTasks, q1, q2]);
  for (const res of remainingResults) {
    assert.equal(res.ok, true);
    assert.equal(res.genRows.length, 2);
  }

  const stats = getSqliteScanPoolStatsForTest();
  assert.equal(stats.activeScanWorkers, 0);
  assert.equal(stats.queuedScanTasks, 0);
  assert.ok(stats.idleWorkers <= 1);
});

test('sqlite-read pool: aborting an active scan terminates its worker and drains queued tasks cleanly', async (t) => {
  const dir = await setupPoolFixture(t, 'gb-sqlite-pool-active-abort-');
  const dbPath = join(dir, 'active-abort.db');
  createUsageFixtureDb(dbPath, 3);

  const activeAc = new AbortController();
  const tActiveCancelled = runUsageDbScanInWorker({ dbPath }, activeAc.signal);
  const tActive2 = runUsageDbScanInWorker({ dbPath });
  const tActive3 = runUsageDbScanInWorker({ dbPath });
  const tQueued1 = runUsageDbScanInWorker({ dbPath });
  const tQueued2 = runUsageDbScanInWorker({ dbPath });

  assert.equal(getSqliteScanPoolStatsForTest().activeScanWorkers, MAX_ACTIVE_SCAN_WORKERS);
  assert.equal(getSqliteScanPoolStatsForTest().queuedScanTasks, 2);

  // Abort an active slot synchronously; releaseOrReuseScanWorker(worker, false) must drain one queued task immediately.
  activeAc.abort(new Error('aborted-in-flight'));
  const mid = getSqliteScanPoolStatsForTest();
  assert.equal(mid.activeScanWorkers, MAX_ACTIVE_SCAN_WORKERS);
  assert.equal(mid.queuedScanTasks, 1);

  const cancelled = await tActiveCancelled;
  assert.equal(cancelled.ok, false);
  assert.match(cancelled.error ?? '', /aborted-in-flight/);

  const okResults = await Promise.all([tActive2, tActive3, tQueued1, tQueued2]);
  for (const res of okResults) {
    assert.equal(res.ok, true);
    assert.equal(res.genRows.length, 3);
  }

  const finalStats = getSqliteScanPoolStatsForTest();
  assert.equal(finalStats.activeScanWorkers, 0);
  assert.equal(finalStats.queuedScanTasks, 0);
  assert.ok(finalStats.idleWorkers <= 1);
});

test('sqlite-read pool: missing/corrupt DB errors and timeouts never leak active slots across usage, HUD, and summaries tasks', async (t) => {
  const dir = await setupPoolFixture(t, 'gb-sqlite-pool-errors-');
  const validDb = join(dir, 'valid.db');
  const corruptDb = join(dir, 'corrupt.db');
  const missingDb = join(dir, 'does-not-exist.db');
  const summariesDb = join(dir, 'summaries.db');
  const parentId = '11111111-1111-4111-8111-111111111111';
  const childId = '22222222-2222-4222-8222-222222222222';

  createUsageFixtureDb(validDb, 2);
  createSummariesFixtureDb(summariesDb, parentId, childId);
  await writeFile(corruptDb, 'not-a-valid-sqlite-database-header');

  // 1. Mix corrupt/missing DBs with valid DBs in a queued batch to verify error responses release slots cleanly.
  const [corruptRes, missingRes, validRes1, validRes2, validRes3] = await Promise.all([
    runUsageDbScanInWorker({ dbPath: corruptDb }),
    runUsageDbScanInWorker({ dbPath: missingDb }),
    runUsageDbScanInWorker({ dbPath: validDb }),
    runUsageDbScanInWorker({ dbPath: validDb }),
    runUsageDbScanInWorker({ dbPath: validDb }),
  ]);
  assert.equal(corruptRes.ok, false);
  assert.ok((corruptRes.error ?? '').length > 0);
  assert.equal(missingRes.ok, false);
  assert.ok((missingRes.error ?? '').length > 0);
  assert.equal(validRes1.ok, true);
  assert.equal(validRes2.ok, true);
  assert.equal(validRes3.ok, true);

  // 2. HUD scan success and failure paths.
  const hudOk = await runHudDbScanInWorker({ dbPath: validDb, inlineBlobLimitBytes: 65_536 });
  assert.equal(hudOk.maxIdx, 1);
  assert.equal(hudOk.appendedSteps.length, 2);
  await assert.rejects(() => runHudDbScanInWorker({ dbPath: corruptDb, inlineBlobLimitBytes: 65_536 }));

  // 3. Summaries lookup success and error fallback (returns null).
  const sumOk = await runSummariesLookupInWorker({ dbPath: summariesDb, parentIds: [parentId] });
  assert.ok(sumOk);
  assert.equal(sumOk.foundTable, true);
  assert.deepEqual(sumOk.childIds, [childId]);
  assert.deepEqual(sumOk.runningChildIds, [childId]);
  const sumCorrupt = await runSummariesLookupInWorker({ dbPath: corruptDb, parentIds: [parentId] });
  assert.equal(sumCorrupt, null);

  // 4. Cold-worker timeout recovery: force timeout on a freshly spawned worker while a valid scan waits behind it.
  await closeSqliteReadPool();
  const timeoutUsage = await runUsageDbScanInWorker({ dbPath: validDb }, undefined, 1);
  assert.equal(timeoutUsage.ok, false);
  assert.ok((timeoutUsage.error ?? '').length > 0);

  await closeSqliteReadPool();
  await assert.rejects(() => runHudDbScanInWorker({ dbPath: validDb, inlineBlobLimitBytes: 65_536 }, 1));

  await closeSqliteReadPool();
  const timeoutSummaries = await runSummariesLookupInWorker({ dbPath: summariesDb, parentIds: [parentId] }, 1);
  assert.equal(timeoutSummaries, null);

  // Verify pool recovers fully after timeouts.
  const recovered = await runUsageDbScanInWorker({ dbPath: validDb });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.genRows.length, 2);

  const stats = getSqliteScanPoolStatsForTest();
  assert.equal(stats.activeScanWorkers, 0);
  assert.equal(stats.queuedScanTasks, 0);
  assert.ok(stats.idleWorkers <= 1);
});

test('SqliteReadSnapshot: handles pre-aborted signals, concurrent query guard, verifyUnchanged, projectBlob, and in-flight abort', async (t) => {
  const dir = await setupPoolFixture(t, 'gb-sqlite-snap-');
  const dbPath = join(dir, 'snap.db');
  createUsageFixtureDb(dbPath, 1);

  // 1. Pre-aborted signal fails queries without spawning a worker.
  const preAc = new AbortController();
  preAc.abort(new Error('snapshot-pre-aborted'));
  const preSnap = new SqliteReadSnapshot(dbPath, preAc.signal);
  const preQuery = await preSnap.query('SELECT 1 AS v');
  assert.equal(preQuery.ok, false);
  assert.match(preQuery.error ?? '', /snapshot-pre-aborted/);
  await preSnap.close();
  await preSnap.close();

  // 2. Normal query, verifyUnchanged, projectBlob, and concurrent query guard.
  const snap = new SqliteReadSnapshot(dbPath);
  const q1 = snap.query('SELECT idx FROM gen_metadata ORDER BY idx');
  const qConcurrent = await snap.query('SELECT 2 AS v');
  assert.equal(qConcurrent.ok, false);
  const r1 = await q1;
  assert.equal(r1.ok, true);
  assert.equal(r1.rows.length, 1);

  const unchanged = await snap.verifyUnchanged();
  assert.equal(unchanged, true);

  const proj = await snap.projectBlob('gen_metadata', 'data', 0);
  assert.equal(proj.ok, true);
  assert.equal(proj.rows.length, 1);
  await snap.close();
  assert.equal(getIdleSqliteWorkerCountForTest(), 1);

  // 3. In-flight abort taints and terminates the snapshot worker cleanly.
  const liveAc = new AbortController();
  const liveSnap = new SqliteReadSnapshot(dbPath, liveAc.signal);
  const pendingQuery = liveSnap.query('SELECT idx FROM gen_metadata');
  liveAc.abort(new Error('snapshot-live-abort'));
  const abortedRes = await pendingQuery;
  assert.equal(abortedRes.ok, false);
  assert.match(abortedRes.error ?? '', /snapshot-live-abort/);
  await liveSnap.close();

  const stats = getSqliteScanPoolStatsForTest();
  assert.equal(stats.activeScanWorkers, 0);
  assert.equal(stats.queuedScanTasks, 0);
  assert.ok(stats.idleWorkers <= 1);
});

test('sqlite-read pool: closeSqliteReadPool terminates active/queued scans without resurrecting idle workers and allows fresh epoch scans', async (t) => {
  const dir = await setupPoolFixture(t, 'gb-sqlite-close-');
  const dbPath = join(dir, 'close.db');
  createUsageFixtureDb(dbPath, 80);

  const inFlight = Array.from({ length: 6 }, () => runUsageDbScanInWorker({ dbPath }));
  await closeSqliteReadPool();
  const settled = await Promise.all(inFlight);
  assert.equal(settled.length, 6);

  const afterClose = getSqliteScanPoolStatsForTest();
  assert.equal(afterClose.activeScanWorkers, 0);
  assert.equal(afterClose.queuedScanTasks, 0);
  assert.equal(afterClose.idleWorkers, 0);

  const fresh = await runUsageDbScanInWorker({ dbPath });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.genRows.length, 80);
});
