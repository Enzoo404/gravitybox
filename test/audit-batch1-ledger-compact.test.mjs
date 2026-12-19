import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { UsageLedger } from '../dist/usage-ledger.js';
import {
  LedgerCompactionError,
  compactLedgerFileWithRollback,
  captureLedgerVerificationSnapshot,
  diffVerificationSnapshots,
  verifyDatabaseIntegrity,
} from '../dist/usage/ledger-compact.js';
import {
  captureLedgerCommitWatermark,
  coordinateCompactionRecovery,
  createVerifiedConsistentBackup,
  diffCommitWatermarks,
  hasNewerCommits,
} from '../dist/usage/ledger-compact-backup.js';
import { ensureLedgerSchemaInitialized } from '../dist/usage/worker-validation.js';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeEvent(key, tsOffset = 0, tokens = 12) {
  return {
    event_key: key,
    source_id: `src-${key}`,
    generation_index: 1,
    db_file: 'audit-b1.db',
    model: 'gemini-4-neon',
    input_tokens: tokens - 2,
    output_tokens: 2,
    cached_tokens: 0,
    total_tokens: tokens,
    timestamp_seconds: 1780000000 + tsOffset,
    source_observed_at: 1000 + tsOffset,
    account_id: 'acc-b1',
    account_email: 'b1@example.invalid',
    account_confidence: 'observed',
  };
}

function makePrice() {
  return {
    model: 'gemini-4-neon',
    input: 3,
    output: 15,
    cached: 0.15,
    cacheWrite: 0,
  };
}

function readEventKeys(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare('SELECT event_key FROM events ORDER BY event_key')
      .all()
      .map((r) => String(r.event_key));
  } finally {
    db.close();
  }
}

function createUncompactedLegacyDb(dbPath, nowSec) {
  const db = new DatabaseSync(dbPath);
  const priceJson = JSON.stringify(makePrice());
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, account_id TEXT, model TEXT NOT NULL, payload TEXT NOT NULL, observed_at REAL NOT NULL DEFAULT 0);
    CREATE INDEX events_time ON events(timestamp);
    CREATE TABLE event_revisions(seq INTEGER PRIMARY KEY AUTOINCREMENT,event_key TEXT NOT NULL,timestamp INTEGER NOT NULL,payload TEXT NOT NULL);
    CREATE INDEX revisions_key ON event_revisions(event_key,seq);
    CREATE TABLE rate_locks(event_key TEXT PRIMARY KEY,unit_price TEXT NOT NULL,usd REAL NOT NULL);
    CREATE TABLE event_aliases(legacy_key TEXT PRIMARY KEY,event_key TEXT NOT NULL);
    CREATE TABLE event_alias_sequences(legacy_key TEXT PRIMARY KEY, created_seq INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE rate_changes(version INTEGER PRIMARY KEY,min_event_seq INTEGER NOT NULL);
    CREATE TABLE snapshot_pins(snapshot_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,expires INTEGER NOT NULL);
    CREATE TABLE ledger_maintenance(key TEXT PRIMARY KEY,last_run INTEGER NOT NULL);
    CREATE TABLE ledger_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE sync_receipts(source_id TEXT PRIMARY KEY, environment_id TEXT NOT NULL DEFAULT 'local', cursor_offset INTEGER NOT NULL DEFAULT 0, step_offset INTEGER NOT NULL DEFAULT 0, last_modified_sec REAL NOT NULL DEFAULT 0, step_count INTEGER NOT NULL DEFAULT 0, committed_at INTEGER NOT NULL DEFAULT 0, incomplete INTEGER NOT NULL DEFAULT 0, unresolved_ts_offset INTEGER NOT NULL DEFAULT -1);
    CREATE TABLE sync_receipts_by_env(environment_id TEXT NOT NULL, source_id TEXT NOT NULL, cursor_offset INTEGER NOT NULL DEFAULT 0, step_offset INTEGER NOT NULL DEFAULT 0, last_modified_sec REAL NOT NULL DEFAULT 0, step_count INTEGER NOT NULL DEFAULT 0, committed_at INTEGER NOT NULL DEFAULT 0, incomplete INTEGER NOT NULL DEFAULT 0, unresolved_ts_offset INTEGER NOT NULL DEFAULT -1, PRIMARY KEY(environment_id, source_id));
    CREATE TABLE local_source_receipts(source_id TEXT PRIMARY KEY, mtime_ms REAL NOT NULL DEFAULT 0, size INTEGER NOT NULL DEFAULT 0, wal_mtime_ms REAL NOT NULL DEFAULT 0, wal_size INTEGER NOT NULL DEFAULT 0, projection_version INTEGER NOT NULL DEFAULT 0, committed_at INTEGER NOT NULL DEFAULT 0);
    INSERT INTO ledger_meta VALUES('ledger_instance_id', 'legacy-uncompacted-inst');
    INSERT INTO ledger_maintenance VALUES('revisions', 0);
    INSERT INTO ledger_maintenance VALUES('alias_dead_rows', 0);
    PRAGMA user_version = 2;
  `);
  const insEv = db.prepare('INSERT INTO events VALUES(?,?,?,?,?,?)');
  const insRev = db.prepare('INSERT INTO event_revisions(event_key,timestamp,payload) VALUES(?,?,?)');
  const insLock = db.prepare('INSERT INTO rate_locks VALUES(?,?,?)');
  for (let i = 0; i < 4; i++) {
    const key = createHash('sha256').update(`legacy-${i}`).digest('hex');
    const payload = JSON.stringify({
      event_key: key,
      model: 'gemini-4-neon',
      input_tokens: 100,
      output_tokens: 50,
      cached_tokens: 0,
      total_tokens: 150,
      timestamp_seconds: nowSec - 1000 + i * 10,
      source_observed_at: 1000 + i,
      account_id: 'acc-legacy',
      account_email: 'legacy@example.invalid',
      account_confidence: 'observed',
    });
    insEv.run(key, nowSec - 1000 + i * 10, 'acc-legacy', 'gemini-4-neon', payload, 1000 + i);
    insRev.run(key, nowSec - 1000 + i * 10, payload);
    insLock.run(key, priceJson, 0.00105);
  }
  db.prepare("INSERT INTO sync_receipts VALUES('remote-src-1','ssh:dev',42,3,1780000100,3,1780000105,0,-1)").run();
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  db.close();
}

test('01: normal, pinnedReader, and heldWriter forced compaction matrix with full conservation after restart', async (t) => {
  const prices = { 'gemini-4-neon': makePrice() };
  const nowSec = 1780000500;

  for (const scenario of ['normal', 'pinnedReader', 'heldWriter']) {
    const dir = makeTempDir(`gb-b1-${scenario}-`);
    const ledger = new UsageLedger(dir);
    let reopened = null;
    t.after(async () => {
      if (reopened) await reopened.close(1000);
      await ledger.close(1000);
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    const receipts = [
      {
        source_id: 'src-a',
        environment_id: 'local',
        cursor_offset: 10,
        step_offset: 1,
        last_modified_sec: 1780000010,
        step_count: 1,
        committed_at: 1780000015,
      },
    ];
    await ledger.save([makeEvent('a', 0, 12)], { billingPrices: prices, receipts });

    // Create an active snapshot pin at revision 1 to test MVCC snapshot visibility conservation.
    const aggPin = await ledger.aggregate({ prices, accounts: [], now: nowSec });
    const pinSnapshot = aggPin.ledger_snapshot;
    assert.equal(pinSnapshot.revision, 1);

    const ext = new DatabaseSync(ledger.path);
    ext.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    if (scenario === 'pinnedReader') {
      ext.exec('BEGIN; SELECT * FROM events;');
    }
    await ledger.save([makeEvent('b', 10, 22)], { billingPrices: prices });
    const beforeAgg = await ledger.aggregate({ prices, accounts: [], now: nowSec });
    const beforeLocks = await ledger.locks();
    const beforeReceipts = await ledger.receipts();

    if (scenario === 'heldWriter') {
      ext.exec('BEGIN IMMEDIATE');
    }

    let compactRes = null;
    let compactError = null;
    try {
      compactRes = await ledger.compact({ force: true, keepBackup: true });
    } catch (err) {
      compactError = err;
    } finally {
      if (scenario !== 'normal') {
        try {
          ext.exec('ROLLBACK');
        } catch {}
      }
      ext.close();
    }

    if (scenario === 'heldWriter') {
      assert.ok(compactError, 'heldWriter must fail/defer safely without corrupting DB');
      assert.match(String(compactError.message), /locked|busy/i);
    } else {
      assert.equal(compactError, null, `${scenario} compaction must succeed`);
      assert.equal(compactRes.compacted, true);
      assert.ok(compactRes.backupPath && existsSync(compactRes.backupPath), `${scenario} backup must exist`);
      assert.deepEqual(
        readEventKeys(compactRes.backupPath),
        ['a', 'b'],
        `${scenario} backup opened read-only must contain both A and B`,
      );
    }

    await ledger.close(1000);

    // Cold restart check: integrity, events, revisions, active snapshot pin, tokens/USD, rate locks, receipts.
    const dbCheck = new DatabaseSync(ledger.path, { readOnly: true });
    try {
      assert.equal(verifyDatabaseIntegrity(dbCheck).ok, true);
      assert.equal(Number(dbCheck.prepare('PRAGMA user_version').get().user_version), 3);
      assert.deepEqual(
        dbCheck
          .prepare('SELECT event_key FROM events ORDER BY event_key')
          .all()
          .map((r) => r.event_key),
        ['a', 'b'],
      );
    } finally {
      dbCheck.close();
    }

    reopened = new UsageLedger(dir);
    const afterAgg = await reopened.aggregate({ prices, accounts: [], now: nowSec });
    const afterLocks = await reopened.locks();
    const afterReceipts = await reopened.receipts();
    const pinnedPage = await reopened.events({
      snapshot: pinSnapshot,
      period: 'all',
      query: '',
      offset: 0,
      limit: 20,
    });

    assert.equal(afterAgg.all_time.totals.request_count, beforeAgg.all_time.totals.request_count);
    assert.equal(afterAgg.all_time.totals.total_tokens, beforeAgg.all_time.totals.total_tokens);
    assert.ok(Math.abs(afterAgg.all_time.estimated_usd - beforeAgg.all_time.estimated_usd) < 1e-8);
    assert.deepEqual(Object.keys(afterLocks).sort(), Object.keys(beforeLocks).sort());
    assert.deepEqual(afterReceipts, beforeReceipts);
    assert.equal(pinnedPage.total, 1, `${scenario}: active snapshot pin at rev 1 must remain visible`);
    assert.equal(pinnedPage.rows[0]?.total_tokens, 12);
  }
});

test('01: reopen I/O failure after backup under pinnedReader preserves 1 committed row (never 1 -> 0)', (t) => {
  const dir = makeTempDir('gb-b1-reopen-');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const dbPath = join(dir, 'ledger-busy.sqlite');
  const w = new DatabaseSync(dbPath);
  ensureLedgerSchemaInitialized(w, dbPath, 0);
  w.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)');
  const r = new DatabaseSync(dbPath);
  r.exec('BEGIN; SELECT * FROM events');
  w.exec(
    "INSERT INTO events(event_key,timestamp,model,input_tokens,output_tokens,cached_tokens,total_tokens) VALUES ('example',123,'demo',10,2,0,12);",
  );

  let opens = 0;
  let injectedHit = false;
  let caught = null;
  try {
    compactLedgerFileWithRollback(
      dbPath,
      (x) => {
        if (++opens === 2) {
          injectedHit = true;
          try {
            r.exec('ROLLBACK');
          } catch {}
          r.close();
          w.close();
          throw new Error('simulate reopen I/O failure after backup');
        }
        return new DatabaseSync(x);
      },
      { force: true },
    );
  } catch (err) {
    caught = err;
  }

  assert.equal(injectedHit, true, 'fault injection must fire');
  assert.ok(caught instanceof LedgerCompactionError);
  assert.equal(caught.phase, 'reopen');
  assert.equal(caught.recoveryStatus, 'preserved_live');
  assert.equal(caught.safeToContinueWrites, true);

  const afterDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(verifyDatabaseIntegrity(afterDb).ok, true);
    assert.equal(Number(afterDb.prepare('SELECT COUNT(*) AS n FROM events').get().n), 1);
  } finally {
    afterDb.close();
  }
});

test('01: new commit C after backup is never overwritten by rollback on subsequent failure', (t) => {
  const dir = makeTempDir('gb-b1-commit-c-');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const dbPath = join(dir, 'ledger-c.sqlite');
  const initDb = new DatabaseSync(dbPath);
  ensureLedgerSchemaInitialized(initDb, dbPath, 0);
  initDb.exec(`
    INSERT INTO events(event_key,timestamp,model,input_tokens,output_tokens,cached_tokens,total_tokens) VALUES ('a',100,'demo',10,2,0,12);
    INSERT INTO events(event_key,timestamp,model,input_tokens,output_tokens,cached_tokens,total_tokens) VALUES ('b',110,'demo',20,2,0,22);
    INSERT INTO event_revisions(event_key,timestamp,payload) VALUES ('a',100,'{"input_tokens":10,"output_tokens":2,"cached_tokens":0,"total_tokens":12}');
    INSERT INTO event_revisions(event_key,timestamp,payload) VALUES ('b',110,'{"input_tokens":20,"output_tokens":2,"cached_tokens":0,"total_tokens":22}');
    PRAGMA wal_checkpoint(TRUNCATE);
  `);
  initDb.close();

  let wroteC = false;
  let caught = null;
  try {
    compactLedgerFileWithRollback(dbPath, (x) => new DatabaseSync(x), {
      force: true,
      hooks: {
        afterBackup: () => {
          const writer = new DatabaseSync(dbPath);
          writer.exec(`
            INSERT INTO events(event_key,timestamp,model,input_tokens,output_tokens,cached_tokens,total_tokens) VALUES ('c',120,'demo',30,2,0,32);
            INSERT INTO event_revisions(event_key,timestamp,payload) VALUES ('c',120,'{"input_tokens":30,"output_tokens":2,"cached_tokens":0,"total_tokens":32}');
          `);
          writer.close();
          wroteC = true;
          throw new Error('simulate interruption after commit C');
        },
      },
    });
  } catch (err) {
    caught = err;
  }

  assert.equal(wroteC, true);
  assert.ok(caught instanceof LedgerCompactionError);
  assert.equal(caught.recoveryStatus, 'preserved_live_newer_data');
  assert.ok(
    caught.backupPath && existsSync(caught.backupPath),
    'recovery material retained when live DB has newer commits',
  );

  const afterDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(verifyDatabaseIntegrity(afterDb).ok, true);
    const keys = afterDb
      .prepare('SELECT event_key FROM events ORDER BY event_key')
      .all()
      .map((r) => r.event_key);
    assert.deepEqual(keys, ['a', 'b', 'c']);
    const snap = captureLedgerVerificationSnapshot(afterDb);
    assert.equal(snap.activeEventCount, 3);
    assert.equal(snap.totalTokens, 66);
  } finally {
    afterDb.close();
  }
});

test('01: post-commit compaction failure triggers verified restore, and repeated recovery does not double-count', (t) => {
  const dir = makeTempDir('gb-b1-post-commit-');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const dbPath = join(dir, 'ledger-post.sqlite');
  const initDb = new DatabaseSync(dbPath);
  ensureLedgerSchemaInitialized(initDb, dbPath, 0);
  initDb.exec(`
    INSERT INTO events(event_key,timestamp,model,input_tokens,output_tokens,cached_tokens,total_tokens) VALUES ('a',100,'demo',10,2,0,12);
    INSERT INTO events(event_key,timestamp,model,input_tokens,output_tokens,cached_tokens,total_tokens) VALUES ('b',110,'demo',20,2,0,22);
    INSERT INTO event_revisions(event_key,timestamp,payload) VALUES ('a',100,'{"input_tokens":10,"output_tokens":2,"cached_tokens":0,"total_tokens":12}');
    INSERT INTO event_revisions(event_key,timestamp,payload) VALUES ('b',110,'{"input_tokens":20,"output_tokens":2,"cached_tokens":0,"total_tokens":22}');
    PRAGMA wal_checkpoint(TRUNCATE);
  `);
  initDb.close();

  // Trigger failure twice in a row after commit (simulate post-commit corruption/interruption)
  for (let attempt = 1; attempt <= 2; attempt++) {
    let hit = false;
    let caught = null;
    try {
      compactLedgerFileWithRollback(dbPath, (x) => new DatabaseSync(x), {
        force: true,
        hooks: {
          afterVacuumBeforeVerify: () => {
            hit = true;
            throw new Error(`simulated post-commit failure #${attempt}`);
          },
        },
      });
    } catch (err) {
      caught = err;
    }
    assert.equal(hit, true);
    assert.ok(caught instanceof LedgerCompactionError);
    assert.equal(caught.recoveryStatus, 'restored');
    assert.equal(caught.safeToContinueWrites, true);
  }

  const afterDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(verifyDatabaseIntegrity(afterDb).ok, true);
    const snap = captureLedgerVerificationSnapshot(afterDb);
    assert.equal(snap.activeEventCount, 2);
    assert.equal(snap.totalTokens, 34);
    assert.equal(snap.maxSeq, 2);
  } finally {
    afterDb.close();
  }
});

test('01: post-commit failure under active pinnedReader defers restore safely instead of deleting WAL', (t) => {
  const dir = makeTempDir('gb-b1-defer-recovery-');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const dbPath = join(dir, 'ledger-defer.sqlite');
  const initDb = new DatabaseSync(dbPath);
  ensureLedgerSchemaInitialized(initDb, dbPath, 0);
  initDb.exec(`
    INSERT INTO events(event_key,timestamp,model,input_tokens,output_tokens,cached_tokens,total_tokens) VALUES ('a',100,'demo',10,2,0,12);
    INSERT INTO event_revisions(event_key,timestamp,payload) VALUES ('a',100,'{"input_tokens":10,"output_tokens":2,"cached_tokens":0,"total_tokens":12}');
    PRAGMA wal_checkpoint(TRUNCATE);
  `);
  initDb.close();

  const reader = new DatabaseSync(dbPath);
  reader.exec('BEGIN; SELECT * FROM events;');
  let caught = null;
  try {
    compactLedgerFileWithRollback(dbPath, (x) => new DatabaseSync(x), {
      force: true,
      hooks: {
        afterVacuumBeforeVerify: () => {
          throw new Error('post-commit failure while reader holds WAL');
        },
      },
    });
  } catch (err) {
    caught = err;
  } finally {
    try {
      reader.exec('ROLLBACK');
    } catch {}
    reader.close();
  }

  assert.ok(caught instanceof LedgerCompactionError);
  assert.equal(caught.recoveryStatus, 'deferred_busy');
  assert.equal(caught.safeToContinueWrites, false);
  assert.ok(caught.backupPath && existsSync(caught.backupPath), 'backup preserved when recovery is deferred');

  const afterDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(verifyDatabaseIntegrity(afterDb).ok, true);
    assert.deepEqual(
      afterDb
        .prepare('SELECT event_key FROM events ORDER BY event_key')
        .all()
        .map((r) => r.event_key),
      ['a'],
    );
  } finally {
    afterDb.close();
  }
});

test('01: non-forced save and prune on uncompacted legacy DB run safe one-time maintenance and preserve receipts/events', async (t) => {
  const nowSec = 1780001000;
  const prices = { 'gemini-4-neon': makePrice() };

  for (const op of ['save', 'prune']) {
    const dir = makeTempDir(`gb-b1-legacy-${op}-`);
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    createUncompactedLegacyDb(dbPath, nowSec);

    const ledger = new UsageLedger(dir);
    t.after(async () => {
      await ledger.close(1000);
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    if (op === 'save') {
      await ledger.save([makeEvent('new-from-save', 50, 30)], { billingPrices: prices });
    } else {
      await ledger.prune();
    }

    await ledger.close(1000);
    const dbCheck = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(verifyDatabaseIntegrity(dbCheck).ok, true);
      assert.equal(Number(dbCheck.prepare('PRAGMA user_version').get().user_version), 3);
      const count = Number(dbCheck.prepare('SELECT COUNT(*) AS n FROM events').get().n);
      assert.equal(count, op === 'save' ? 5 : 4);
      const receipt = dbCheck.prepare("SELECT cursor_offset FROM sync_receipts WHERE source_id='remote-src-1'").get();
      assert.equal(Number(receipt?.cursor_offset), 42);
      const compactVer = dbCheck.prepare("SELECT value FROM ledger_meta WHERE key='storage_compaction_v'").get();
      assert.equal(compactVer?.value, '1');
    } finally {
      dbCheck.close();
    }
  }
});

test('01: recovery refuses corrupted backup instead of overwriting live DB', (t) => {
  const dir = makeTempDir('gb-b1-bad-backup-');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const dbPath = join(dir, 'ledger-badbk.sqlite');
  const backupPath = join(dir, 'custom-backup.sqlite');
  const initDb = new DatabaseSync(dbPath);
  ensureLedgerSchemaInitialized(initDb, dbPath, 0);
  initDb.exec(`
    INSERT INTO events(event_key,timestamp,model,input_tokens,output_tokens,cached_tokens,total_tokens) VALUES ('a',100,'demo',10,2,0,12);
    INSERT INTO event_revisions(event_key,timestamp,payload) VALUES ('a',100,'{"input_tokens":10,"output_tokens":2,"cached_tokens":0,"total_tokens":12}');
    PRAGMA wal_checkpoint(TRUNCATE);
  `);
  initDb.close();

  let caught = null;
  try {
    compactLedgerFileWithRollback(dbPath, (x) => new DatabaseSync(x), {
      force: true,
      backupPath,
      hooks: {
        afterVacuumBeforeVerify: () => {
          // Corrupt the backup file before simulated post-commit failure
          writeFileSync(backupPath, 'NOT_A_VALID_SQLITE_FILE');
          throw new Error('post-commit failure with corrupted backup');
        },
      },
    });
  } catch (err) {
    caught = err;
  }

  assert.ok(caught instanceof LedgerCompactionError);
  assert.equal(caught.recoveryStatus, 'failed');
  assert.equal(caught.safeToContinueWrites, false);

  const afterDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(verifyDatabaseIntegrity(afterDb).ok, true);
    assert.equal(Number(afterDb.prepare('SELECT COUNT(*) AS n FROM events').get().n), 1);
  } finally {
    afterDb.close();
  }
});

function makeSyntheticSnapshot(overrides = {}) {
  return {
    activeEventCount: 10,
    totalEventsRows: 12,
    totalInputTokens: 1000,
    totalOutputTokens: 200,
    totalCachedTokens: 300,
    totalCacheWriteTokens: 50,
    totalTokens: 1550,
    activeLockedCount: 10,
    activeLockedUsd: 1.25,
    unmatchedReceiptCount: 2,
    unmatchedReceiptUsd: 0.5,
    maxSeq: 20,
    ...overrides,
  };
}

function makeSyntheticWatermark(overrides = {}) {
  const { snapshot: snapshotOverrides, ...rest } = overrides;
  return {
    instanceId: 'inst-synthetic',
    userVersion: 3,
    snapshot: makeSyntheticSnapshot(snapshotOverrides),
    eventRevisionsCount: 5,
    maxEventUpdatedSeq: 20,
    activePinCount: 0,
    syncReceiptCount: 3,
    syncReceiptMaxCommittedAt: 1780000100,
    syncReceiptByEnvCount: 4,
    syncReceiptByEnvMaxCommittedAt: 1780000200,
    localSourceReceiptCount: 2,
    localSourceReceiptMaxCommittedAt: 1780000300,
    quotaSnapshotCount: 1,
    ...rest,
  };
}

function initSingleEventV3Db(dbPath, eventKey = 'a') {
  const db = new DatabaseSync(dbPath);
  try {
    ensureLedgerSchemaInitialized(db, dbPath, 0);
    db.exec(`
      INSERT INTO events(event_key,timestamp,model,input_tokens,output_tokens,cached_tokens,total_tokens)
      VALUES ('${eventKey}',100,'demo',10,2,0,12);
      INSERT INTO event_revisions(event_key,timestamp,payload)
      VALUES ('${eventKey}',100,'{"input_tokens":10,"output_tokens":2,"cached_tokens":0,"total_tokens":12}');
      PRAGMA wal_checkpoint(TRUNCATE);
    `);
  } finally {
    db.close();
  }
}

test('02: hasNewerCommits verifies all 19 field comparisons, activeLockedUsd epsilon, and maxEventUpdatedSeq baseline', () => {
  const baseline = makeSyntheticWatermark();
  assert.equal(hasNewerCommits(makeSyntheticWatermark(), baseline), false, 'identical watermarks must return false');

  const snapshotFields = [
    'totalEventsRows',
    'activeEventCount',
    'maxSeq',
    'totalTokens',
    'totalInputTokens',
    'totalOutputTokens',
    'totalCachedTokens',
    'totalCacheWriteTokens',
    'activeLockedCount',
    'unmatchedReceiptCount',
  ];
  for (const field of snapshotFields) {
    const live = makeSyntheticWatermark({ snapshot: { [field]: baseline.snapshot[field] + 1 } });
    assert.equal(hasNewerCommits(live, baseline), true, `increasing snapshot.${field} must report newer commits`);
  }

  // maxEventUpdatedSeq compares against Math.max(baseline.maxEventUpdatedSeq, baseline.snapshot.maxSeq)
  const baselineWithHigherMaxSeq = makeSyntheticWatermark({ maxEventUpdatedSeq: 10, snapshot: { maxSeq: 25 } });
  assert.equal(
    hasNewerCommits(
      makeSyntheticWatermark({ maxEventUpdatedSeq: 25, snapshot: { maxSeq: 25 } }),
      baselineWithHigherMaxSeq,
    ),
    false,
    'maxEventUpdatedSeq equal to Math.max baseline must return false',
  );
  assert.equal(
    hasNewerCommits(
      makeSyntheticWatermark({ maxEventUpdatedSeq: 26, snapshot: { maxSeq: 25 } }),
      baselineWithHigherMaxSeq,
    ),
    true,
    'maxEventUpdatedSeq above Math.max baseline must return true',
  );
  const baselineWithHigherUpdatedSeq = makeSyntheticWatermark({ maxEventUpdatedSeq: 30, snapshot: { maxSeq: 20 } });
  assert.equal(
    hasNewerCommits(
      makeSyntheticWatermark({ maxEventUpdatedSeq: 30, snapshot: { maxSeq: 20 } }),
      baselineWithHigherUpdatedSeq,
    ),
    false,
  );
  assert.equal(
    hasNewerCommits(
      makeSyntheticWatermark({ maxEventUpdatedSeq: 31, snapshot: { maxSeq: 20 } }),
      baselineWithHigherUpdatedSeq,
    ),
    true,
  );

  // activeLockedUsd uses a 1e-6 epsilon guard
  assert.equal(
    hasNewerCommits(
      makeSyntheticWatermark({ snapshot: { activeLockedUsd: baseline.snapshot.activeLockedUsd + 5e-7 } }),
      baseline,
    ),
    false,
    'activeLockedUsd delta within 1e-6 epsilon must return false',
  );
  assert.equal(
    hasNewerCommits(
      makeSyntheticWatermark({ snapshot: { activeLockedUsd: baseline.snapshot.activeLockedUsd + 1e-6 } }),
      baseline,
    ),
    false,
    'activeLockedUsd delta equal to 1e-6 epsilon must return false',
  );
  assert.equal(
    hasNewerCommits(
      makeSyntheticWatermark({ snapshot: { activeLockedUsd: baseline.snapshot.activeLockedUsd + 2e-6 } }),
      baseline,
    ),
    true,
    'activeLockedUsd delta exceeding 1e-6 epsilon must return true',
  );

  const topLevelFields = [
    'syncReceiptCount',
    'syncReceiptMaxCommittedAt',
    'syncReceiptByEnvCount',
    'syncReceiptByEnvMaxCommittedAt',
    'localSourceReceiptCount',
    'localSourceReceiptMaxCommittedAt',
    'quotaSnapshotCount',
  ];
  for (const field of topLevelFields) {
    const live = makeSyntheticWatermark({ [field]: baseline[field] + 1 });
    assert.equal(hasNewerCommits(live, baseline), true, `increasing ${field} must report newer commits`);
  }
});

test('02: diffCommitWatermarks reports mismatches for userVersion, instanceId, snapshot, and all 7 receipt/quota fields', () => {
  const expected = makeSyntheticWatermark();
  assert.deepEqual(diffCommitWatermarks(expected, makeSyntheticWatermark(), diffVerificationSnapshots), []);

  const versionDiffs = diffCommitWatermarks(
    expected,
    makeSyntheticWatermark({ userVersion: 2 }),
    diffVerificationSnapshots,
  );
  assert.equal(versionDiffs.length, 1);
  assert.match(versionDiffs[0], /^userVersion: expected=3 actual=2$/);

  const instanceDiffs = diffCommitWatermarks(
    expected,
    makeSyntheticWatermark({ instanceId: 'inst-other' }),
    diffVerificationSnapshots,
  );
  assert.equal(instanceDiffs.length, 1);
  assert.match(instanceDiffs[0], /^instanceId: expected=inst-synthetic actual=inst-other$/);

  const snapDiffs = diffCommitWatermarks(
    expected,
    makeSyntheticWatermark({ snapshot: { activeEventCount: 9 } }),
    diffVerificationSnapshots,
  );
  assert.equal(snapDiffs.length, 1);
  assert.match(snapDiffs[0], /^activeEventCount: before=10 after=9$/);

  const numericFields = [
    'syncReceiptCount',
    'syncReceiptMaxCommittedAt',
    'syncReceiptByEnvCount',
    'syncReceiptByEnvMaxCommittedAt',
    'localSourceReceiptCount',
    'localSourceReceiptMaxCommittedAt',
    'quotaSnapshotCount',
  ];
  for (const field of numericFields) {
    const actual = makeSyntheticWatermark({ [field]: expected[field] + 5 });
    const diffs = diffCommitWatermarks(expected, actual, diffVerificationSnapshots);
    assert.equal(diffs.length, 1, `mismatch on ${field} must produce exactly one diff`);
    assert.match(diffs[0], new RegExp(`^${field}: expected=${expected[field]} actual=${expected[field] + 5}$`));
  }
});

test('02: createVerifiedConsistentBackup guards unsupported user_version, concurrent writes, and watermark drift', (t) => {
  const dir = makeTempDir('gb-b1-backup-guards-');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  // Verify captureLedgerCommitWatermark fallback defaults on minimal DB missing optional tables
  const minimalDb = new DatabaseSync(join(dir, 'minimal.sqlite'));
  try {
    const wm = captureLedgerCommitWatermark(minimalDb, () => makeSyntheticSnapshot());
    assert.equal(wm.instanceId, null);
    assert.equal(wm.eventRevisionsCount, 0);
    assert.equal(wm.maxEventUpdatedSeq, 0);
    assert.equal(wm.quotaSnapshotCount, 0);
  } finally {
    minimalDb.close();
  }

  // 1) Unsupported user_version -> LEDGER_COMPACT_UNSUPPORTED_VERSION
  const unsupportedPath = join(dir, 'unsupported.sqlite');
  const unsupportedDb = new DatabaseSync(unsupportedPath);
  try {
    ensureLedgerSchemaInitialized(unsupportedDb, unsupportedPath, 0);
    unsupportedDb.exec('PRAGMA user_version = 1;');
    assert.throws(
      () =>
        createVerifiedConsistentBackup({
          db: unsupportedDb,
          backupPath: join(dir, 'unsupported.bak.sqlite'),
          captureSnapshot: captureLedgerVerificationSnapshot,
          diffSnapshots: diffVerificationSnapshots,
        }),
      (err) => {
        assert.ok(err instanceof LedgerCompactionError);
        assert.equal(err.code, 'LEDGER_COMPACT_UNSUPPORTED_VERSION');
        assert.equal(err.phase, 'prepare');
        assert.equal(err.recoveryStatus, 'not_needed');
        assert.equal(err.safeToContinueWrites, false);
        assert.equal(err.backupPath, null);
        return true;
      },
    );
  } finally {
    unsupportedDb.close();
  }

  // verifyDatabaseIntegrity error path on closed DB handle
  const integrityClosed = verifyDatabaseIntegrity(unsupportedDb);
  assert.equal(integrityClosed.ok, false);
  assert.ok(integrityClosed.detail.length > 0);

  // 2) Concurrent write during backup -> LEDGER_COMPACT_DEFERRED_CONCURRENT_WRITE
  const concurrentPath = join(dir, 'concurrent.sqlite');
  initSingleEventV3Db(concurrentPath, 'a');
  const concurrentDb = new DatabaseSync(concurrentPath);
  try {
    let calls = 0;
    const backupPath = join(dir, 'concurrent.bak.sqlite');
    assert.throws(
      () =>
        createVerifiedConsistentBackup({
          db: concurrentDb,
          backupPath,
          captureSnapshot: (conn) => {
            calls++;
            const snap = captureLedgerVerificationSnapshot(conn);
            if (calls === 3) {
              return { ...snap, totalEventsRows: snap.totalEventsRows + 1 };
            }
            return snap;
          },
          diffSnapshots: diffVerificationSnapshots,
        }),
      (err) => {
        assert.ok(err instanceof LedgerCompactionError);
        assert.equal(err.code, 'LEDGER_COMPACT_DEFERRED_CONCURRENT_WRITE');
        assert.equal(err.phase, 'backup');
        assert.equal(err.recoveryStatus, 'not_needed');
        assert.equal(err.safeToContinueWrites, true);
        assert.equal(err.backupPath, null);
        return true;
      },
    );
    assert.equal(existsSync(backupPath), false, 'deferred backup must not leave final backup file');
  } finally {
    concurrentDb.close();
  }

  // 3) Watermark drift between postBackupLive and backupWatermark -> LEDGER_COMPACT_BACKUP_FAILED
  const driftPath = join(dir, 'drift.sqlite');
  initSingleEventV3Db(driftPath, 'a');
  const driftDb = new DatabaseSync(driftPath);
  try {
    let calls = 0;
    const backupPath = join(dir, 'drift.bak.sqlite');
    assert.throws(
      () =>
        createVerifiedConsistentBackup({
          db: driftDb,
          backupPath,
          captureSnapshot: (conn) => {
            calls++;
            const snap = captureLedgerVerificationSnapshot(conn);
            if (calls === 3) {
              return { ...snap, activeEventCount: snap.activeEventCount - 1 };
            }
            return snap;
          },
          diffSnapshots: diffVerificationSnapshots,
        }),
      (err) => {
        assert.ok(err instanceof LedgerCompactionError);
        assert.equal(err.code, 'LEDGER_COMPACT_BACKUP_FAILED');
        assert.equal(err.phase, 'backup');
        assert.equal(err.recoveryStatus, 'not_needed');
        assert.equal(err.safeToContinueWrites, true);
        assert.match(err.message, /backup watermark mismatch with live db/);
        return true;
      },
    );
  } finally {
    driftDb.close();
  }

  // 4) Backup watermark lags behind pre-backup source -> LEDGER_COMPACT_BACKUP_FAILED
  const lagPath = join(dir, 'lag.sqlite');
  initSingleEventV3Db(lagPath, 'a');
  const lagDb = new DatabaseSync(lagPath);
  try {
    let calls = 0;
    assert.throws(
      () =>
        createVerifiedConsistentBackup({
          db: lagDb,
          backupPath: join(dir, 'lag.bak.sqlite'),
          captureSnapshot: (conn) => {
            calls++;
            const snap = captureLedgerVerificationSnapshot(conn);
            if (calls === 1) {
              return { ...snap, totalEventsRows: snap.totalEventsRows + 1 };
            }
            return snap;
          },
          diffSnapshots: diffVerificationSnapshots,
        }),
      (err) => {
        assert.ok(err instanceof LedgerCompactionError);
        assert.equal(err.code, 'LEDGER_COMPACT_BACKUP_FAILED');
        assert.match(err.message, /backup watermark lags behind pre-backup source database/);
        return true;
      },
    );
  } finally {
    lagDb.close();
  }

  // 5) Backup instanceId mismatch -> LEDGER_COMPACT_BACKUP_FAILED
  const metaMismatchPath = join(dir, 'meta-mismatch.sqlite');
  initSingleEventV3Db(metaMismatchPath, 'a');
  const metaMismatchDb = new DatabaseSync(metaMismatchPath);
  try {
    let mutated = false;
    assert.throws(
      () =>
        createVerifiedConsistentBackup({
          db: metaMismatchDb,
          backupPath: join(dir, 'meta-mismatch.bak.sqlite'),
          captureSnapshot: (conn) => {
            const snap = captureLedgerVerificationSnapshot(conn);
            if (!mutated) {
              mutated = true;
              conn.exec("UPDATE ledger_meta SET value = 'mutated-inst' WHERE key = 'ledger_instance_id'");
            }
            return snap;
          },
          diffSnapshots: diffVerificationSnapshots,
        }),
      (err) => {
        assert.ok(err instanceof LedgerCompactionError);
        assert.equal(err.code, 'LEDGER_COMPACT_BACKUP_FAILED');
        assert.match(err.message, /backup instanceId mismatch/);
        return true;
      },
    );
  } finally {
    metaMismatchDb.close();
  }
});

test('02: coordinateCompactionRecovery covers missing backup, pre-restore drift, quiesce busy/non-busy, beforeSwitch race, and post-restore mismatch', (t) => {
  const dir = makeTempDir('gb-b1-recovery-direct-');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const createPair = (name) => {
    const dbPath = join(dir, `${name}.sqlite`);
    const backupPath = join(dir, `${name}.bak.sqlite`);
    initSingleEventV3Db(dbPath, 'a');
    const db = new DatabaseSync(dbPath);
    let watermark;
    try {
      const res = createVerifiedConsistentBackup({
        db,
        backupPath,
        captureSnapshot: captureLedgerVerificationSnapshot,
        diffSnapshots: diffVerificationSnapshots,
      });
      watermark = res.watermark;
    } finally {
      db.close();
    }
    return { dbPath, backupPath, watermark };
  };

  // 1) Missing backup file -> failed, backupRetained: false
  {
    const { dbPath, watermark } = createPair('missing-bk');
    const result = coordinateCompactionRecovery({
      dbPath,
      backupPath: join(dir, 'does-not-exist.sqlite'),
      backupWatermark: watermark,
      compactionCommitted: true,
      keepBackup: false,
      captureSnapshot: captureLedgerVerificationSnapshot,
      diffSnapshots: diffVerificationSnapshots,
    });
    assert.equal(result.recoveryStatus, 'failed');
    assert.equal(result.safeToContinueWrites, false);
    assert.equal(result.backupRetained, false);
    assert.match(result.detail, /database file does not exist/);
  }

  // 2) Pre-restore backup watermark drift -> failed, backupRetained: true
  {
    const { dbPath, backupPath, watermark } = createPair('pre-drift');
    const driftedWatermark = { ...watermark, syncReceiptCount: watermark.syncReceiptCount + 9 };
    const result = coordinateCompactionRecovery({
      dbPath,
      backupPath,
      backupWatermark: driftedWatermark,
      compactionCommitted: true,
      keepBackup: false,
      captureSnapshot: captureLedgerVerificationSnapshot,
      diffSnapshots: diffVerificationSnapshots,
    });
    assert.equal(result.recoveryStatus, 'failed');
    assert.equal(result.safeToContinueWrites, false);
    assert.equal(result.backupRetained, true);
    assert.match(result.detail, /Backup watermark drift detected before restore/);
  }

  // 3) Busy writer lock in checkCanQuiesceLiveDbForReplace -> deferred_busy
  {
    const { dbPath, backupPath, watermark } = createPair('quiesce-busy');
    const locker = new DatabaseSync(dbPath);
    let result;
    try {
      locker.exec('BEGIN IMMEDIATE');
      result = coordinateCompactionRecovery({
        dbPath,
        backupPath,
        backupWatermark: watermark,
        compactionCommitted: true,
        keepBackup: false,
        captureSnapshot: captureLedgerVerificationSnapshot,
        diffSnapshots: diffVerificationSnapshots,
      });
    } finally {
      try {
        locker.exec('ROLLBACK');
      } catch {}
      locker.close();
    }
    assert.equal(result.recoveryStatus, 'deferred_busy');
    assert.equal(result.safeToContinueWrites, false);
    assert.equal(result.backupRetained, true);
    assert.match(result.detail, /Cannot safely switch live DB for restore/);
  }

  // 4) Non-busy quiesce error in checkCanQuiesceLiveDbForReplace -> failed
  {
    const { dbPath, backupPath, watermark } = createPair('quiesce-nonbusy');
    let inspectCalls = 0;
    const result = coordinateCompactionRecovery({
      dbPath,
      backupPath,
      backupWatermark: watermark,
      compactionCommitted: true,
      keepBackup: false,
      captureSnapshot: (conn) => {
        inspectCalls++;
        const snap = captureLedgerVerificationSnapshot(conn);
        // After liveInspection (call 1) has closed, corrupt dbPath during backupInspection (call 2)
        // so checkCanQuiesceLiveDbForReplace fails with a non-busy SQLite error ("file is not a database").
        if (inspectCalls === 2) {
          writeFileSync(dbPath, 'NOT_A_VALID_SQLITE_FILE');
        }
        return snap;
      },
      diffSnapshots: diffVerificationSnapshots,
    });
    assert.equal(result.recoveryStatus, 'failed');
    assert.equal(result.safeToContinueWrites, false);
    assert.equal(result.backupRetained, true);
    assert.match(result.detail, /Cannot safely switch live DB for restore/);
  }

  // 5) beforeSwitch concurrent commit -> preserved_live_newer_data
  {
    const { dbPath, backupPath, watermark } = createPair('before-switch-race');
    const result = coordinateCompactionRecovery({
      dbPath,
      backupPath,
      backupWatermark: watermark,
      compactionCommitted: true,
      keepBackup: false,
      captureSnapshot: captureLedgerVerificationSnapshot,
      diffSnapshots: diffVerificationSnapshots,
      beforeSwitch: () => {
        const writer = new DatabaseSync(dbPath);
        try {
          writer.exec(
            "INSERT INTO events(event_key,timestamp,model,input_tokens,output_tokens,cached_tokens,total_tokens) VALUES ('concurrent-row',200,'demo',20,5,0,25);",
          );
        } finally {
          writer.close();
        }
      },
    });
    assert.equal(result.recoveryStatus, 'preserved_live_newer_data');
    assert.equal(result.safeToContinueWrites, true);
    assert.equal(result.backupRetained, true);
    assert.match(result.detail, /Concurrent commit detected immediately before restore switch/);
    assert.deepEqual(readEventKeys(dbPath), ['a', 'concurrent-row']);
  }

  // 6) Post-restore watermark mismatch -> failed
  {
    const { dbPath, backupPath, watermark } = createPair('post-restore-mismatch');
    let inspectCalls = 0;
    const result = coordinateCompactionRecovery({
      dbPath,
      backupPath,
      backupWatermark: watermark,
      compactionCommitted: true,
      keepBackup: true,
      captureSnapshot: (conn) => {
        inspectCalls++;
        const snap = captureLedgerVerificationSnapshot(conn);
        // Call 1: liveInspection, Call 2: backupInspection, Call 3: preSwitchLive, Call 4: restoredInspection
        if (inspectCalls === 4) {
          return { ...snap, activeEventCount: snap.activeEventCount - 1 };
        }
        return snap;
      },
      diffSnapshots: diffVerificationSnapshots,
    });
    assert.equal(result.recoveryStatus, 'failed');
    assert.equal(result.safeToContinueWrites, false);
    assert.equal(result.backupRetained, true);
    assert.match(result.detail, /Post-restore watermark mismatch/);
  }

  // 7) Post-restore integrity verification failed -> failed
  {
    const { dbPath, backupPath, watermark } = createPair('post-restore-integrity-fail');
    let inspectCalls = 0;
    const result = coordinateCompactionRecovery({
      dbPath,
      backupPath,
      backupWatermark: watermark,
      compactionCommitted: true,
      keepBackup: true,
      captureSnapshot: (conn) => {
        inspectCalls++;
        if (inspectCalls === 4) {
          throw new Error('simulated post-restore inspection failure');
        }
        return captureLedgerVerificationSnapshot(conn);
      },
      diffSnapshots: diffVerificationSnapshots,
    });
    assert.equal(result.recoveryStatus, 'failed');
    assert.equal(result.safeToContinueWrites, false);
    assert.equal(result.backupRetained, true);
    assert.match(result.detail, /Post-restore integrity verification failed/);
  }
});
