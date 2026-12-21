import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  V3_EVENTS_TABLE_SQL,
  V3_INDEXES_AND_TRIGGERS_SQL,
  V3_SECONDARY_TABLES_SQL,
} from '../dist/usage/ledger-schema-v3.js';
import { selectMinFirstEventSeq } from '../dist/usage/ledger-storage.js';
import { handleSaveLocksOp } from '../dist/usage/worker-ops-write.js';

const SAMPLE_PRICE = { input: 1.5, output: 6, cached: 0.15, cacheWrite: 0.375 };
const UPDATED_PRICE = { input: 2, output: 8, cached: 0.2, cacheWrite: 0.5 };

function createV3Db() {
  const db = new DatabaseSync(':memory:');
  db.exec(V3_EVENTS_TABLE_SQL);
  for (const sql of V3_SECONDARY_TABLES_SQL) db.exec(sql);
  for (const sql of V3_INDEXES_AND_TRIGGERS_SQL) db.exec(sql);
  db.exec('PRAGMA user_version = 3;');
  return db;
}

function createLegacyDbWithoutSeqCols() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE events(
      event_key TEXT PRIMARY KEY,
      timestamp INTEGER NOT NULL,
      payload TEXT NOT NULL
    );
    CREATE TABLE event_revisions(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event_key TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      payload TEXT NOT NULL
    );
    CREATE INDEX revisions_key ON event_revisions(event_key, seq);
    CREATE TABLE rate_locks(
      event_key TEXT PRIMARY KEY,
      unit_price TEXT NOT NULL,
      usd REAL NOT NULL
    );
    CREATE TABLE rate_changes(
      version INTEGER PRIMARY KEY,
      min_event_seq INTEGER NOT NULL
    );
  `);
  return db;
}

function insertV3Events(db, count, startSeq = 1) {
  const stmt = db.prepare(
    `INSERT INTO events(event_key, timestamp, model, created_seq, updated_seq) VALUES(?, ?, 'gemini-3-pro', ?, ?)`,
  );
  db.exec('BEGIN');
  try {
    for (let i = 0; i < count; i++) {
      const seq = startSeq + i;
      stmt.run(`k-${seq}`, 1780000000 + i, seq, seq);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function instrumentSeqQueries(db) {
  const counts = { eventsSeqGets: 0, revisionsSeqGets: 0, totalSeqGets: 0 };
  const origPrepare = db.prepare.bind(db);
  db.prepare = (sql, ...rest) => {
    const stmt = origPrepare(sql, ...rest);
    const isEventsSeq = /SELECT\s+(?:MIN\()?created_seq\b/i.test(sql);
    const isRevisionsSeq = /SELECT\s+MIN\(seq\)\s+AS\s+seq\s+FROM\s+event_revisions\b/i.test(sql);
    if (isEventsSeq || isRevisionsSeq) {
      const origGet = stmt.get.bind(stmt);
      stmt.get = (...args) => {
        if (isEventsSeq) counts.eventsSeqGets += 1;
        if (isRevisionsSeq) counts.revisionsSeqGets += 1;
        counts.totalSeqGets += 1;
        return origGet(...args);
      };
    }
    return stmt;
  };
  return counts;
}

test('selectMinFirstEventSeq short-circuits at minSeq <= 1 and batches tail chunks of 500', () => {
  const db = createV3Db();
  try {
    insertV3Events(db, 1600, 1);
    const counts = instrumentSeqQueries(db);

    assert.equal(selectMinFirstEventSeq(db, []), undefined);
    assert.equal(counts.totalSeqGets, 0);

    // Single key uses point lookup path.
    assert.equal(selectMinFirstEventSeq(db, ['k-42']), 42);
    assert.equal(counts.eventsSeqGets, 1);
    assert.equal(counts.revisionsSeqGets, 0);

    // Full batch starting at seq 1 executes only 1 chunked query and stops.
    counts.eventsSeqGets = 0;
    counts.revisionsSeqGets = 0;
    counts.totalSeqGets = 0;
    const allKeys = Array.from({ length: 1600 }, (_, i) => `k-${i + 1}`);
    assert.equal(selectMinFirstEventSeq(db, allKeys), 1);
    assert.equal(counts.eventsSeqGets, 1);
    assert.equal(counts.revisionsSeqGets, 0);

    // Tail batch of 1,250 keys above seq 1 executes ceil(1250 / 500) = 3 chunked queries.
    counts.eventsSeqGets = 0;
    counts.revisionsSeqGets = 0;
    counts.totalSeqGets = 0;
    const tailKeys = Array.from({ length: 1250 }, (_, i) => `k-${351 + i}`);
    assert.equal(selectMinFirstEventSeq(db, tailKeys), 351);
    assert.equal(counts.eventsSeqGets, 3);
    assert.equal(counts.revisionsSeqGets, 0);

    // Duplicate keys in an array are deduplicated so cnt == chunk.length (no spurious revisions fallback).
    counts.eventsSeqGets = 0;
    counts.revisionsSeqGets = 0;
    counts.totalSeqGets = 0;
    assert.equal(selectMinFirstEventSeq(db, ['k-500', 'k-500', 'k-501', 'k-501']), 500);
    assert.equal(counts.eventsSeqGets, 1);
    assert.equal(counts.revisionsSeqGets, 0);
  } finally {
    db.close();
  }
});

test('selectMinFirstEventSeq falls back to event_revisions when created_seq is 0 or missing', () => {
  const db = createV3Db();
  try {
    db.prepare(
      `INSERT INTO events(event_key, timestamp, model, created_seq, updated_seq) VALUES(?, 1780000001, 'gemini-3-pro', ?, ?)`,
    ).run('ev-positive', 200, 200);
    db.prepare(
      `INSERT INTO events(event_key, timestamp, model, created_seq, updated_seq) VALUES(?, 1780000002, 'gemini-3-pro', 0, 0)`,
    ).run('ev-zero');
    db.prepare(`INSERT INTO event_revisions(seq, event_key, timestamp, payload) VALUES(?, ?, 1780000002, '{}')`).run(
      15,
      'ev-zero',
    );
    db.prepare(`INSERT INTO event_revisions(seq, event_key, timestamp, payload) VALUES(?, ?, 1780000003, '{}')`).run(
      9,
      'ev-missing',
    );

    const counts = instrumentSeqQueries(db);

    assert.equal(selectMinFirstEventSeq(db, ['ev-positive', 'ev-zero']), 15);
    assert.equal(counts.eventsSeqGets, 1);
    assert.equal(counts.revisionsSeqGets, 1);

    counts.eventsSeqGets = 0;
    counts.revisionsSeqGets = 0;
    counts.totalSeqGets = 0;
    assert.equal(selectMinFirstEventSeq(db, ['ev-positive', 'ev-missing']), 9);
    assert.equal(counts.eventsSeqGets, 1);
    assert.equal(counts.revisionsSeqGets, 1);

    // When events already finds seq = 1 in the chunk, event_revisions fallback is skipped even if cnt < chunk.length.
    db.prepare(
      `INSERT INTO events(event_key, timestamp, model, created_seq, updated_seq) VALUES(?, 1780000000, 'gemini-3-pro', 1, 1)`,
    ).run('ev-one');
    counts.eventsSeqGets = 0;
    counts.revisionsSeqGets = 0;
    counts.totalSeqGets = 0;
    assert.equal(selectMinFirstEventSeq(db, ['ev-one', 'ev-missing']), 1);
    assert.equal(counts.eventsSeqGets, 1);
    assert.equal(counts.revisionsSeqGets, 0);

    // Keys with no sequence in either table return undefined.
    assert.equal(selectMinFirstEventSeq(db, ['ghost-1', 'ghost-2']), undefined);
  } finally {
    db.close();
  }
});

test('selectMinFirstEventSeq handles legacy pre-v3 schema without created_seq and short-circuits at 1', () => {
  const db = createLegacyDbWithoutSeqCols();
  try {
    const insertRev = db.prepare(
      `INSERT INTO event_revisions(seq, event_key, timestamp, payload) VALUES(?, ?, ?, '{}')`,
    );
    insertRev.run(10, 'leg-10', 1780000010);
    insertRev.run(1, 'leg-1', 1780000001);
    insertRev.run(25, 'leg-25', 1780000025);
    insertRev.run(50, 'leg-50', 1780000050);

    const counts = instrumentSeqQueries(db);
    assert.equal(selectMinFirstEventSeq(db, ['leg-10', 'leg-1', 'leg-25', 'leg-50']), 1);
    assert.equal(counts.eventsSeqGets, 0);
    // Stops right after leg-1 yields 1 (2 queries instead of 4).
    assert.equal(counts.revisionsSeqGets, 2);
  } finally {
    db.close();
  }
});

test('handleSaveLocksOp preserves parity across full batch, tail batch, no-op, mixed upsert/remove, and duplicate removeKeys', () => {
  const db = createV3Db();
  try {
    insertV3Events(db, 1600, 1);
    const counts = instrumentSeqQueries(db);

    // 1. Full batch starting at seq 1 (1,200 entries -> > 512 map path, 1 seq query).
    const fullEntries = {};
    for (let i = 1; i <= 1200; i++) {
      fullEntries[`k-${i}`] = { usd: 0.01 * i, price: SAMPLE_PRICE };
    }
    const res1 = handleSaveLocksOp(db, ':memory:', { entries: fullEntries });
    assert.equal(res1.saved, 1200);
    assert.equal(counts.eventsSeqGets, 1);
    assert.equal(counts.revisionsSeqGets, 0);
    assert.deepEqual(
      db
        .prepare('SELECT version, min_event_seq FROM rate_changes ORDER BY version')
        .all()
        .map((r) => ({ ...r })),
      [{ version: 1, min_event_seq: 1 }],
    );

    // 2. Zero-change re-save skips sequence queries and keeps rate_changes unchanged.
    counts.eventsSeqGets = 0;
    counts.revisionsSeqGets = 0;
    counts.totalSeqGets = 0;
    handleSaveLocksOp(db, ':memory:', { entries: fullEntries, removeKeys: ['non-existent-key'] });
    assert.equal(counts.totalSeqGets, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM rate_changes').get().n, 1);

    // 3. Tail batch of 600 keys (k-1001..k-1600) executes ceil(600 / 500) = 2 seq queries.
    counts.eventsSeqGets = 0;
    counts.revisionsSeqGets = 0;
    counts.totalSeqGets = 0;
    const tailEntries = {};
    for (let i = 1001; i <= 1600; i++) {
      tailEntries[`k-${i}`] = { usd: 0.02 * i, price: UPDATED_PRICE };
    }
    handleSaveLocksOp(db, ':memory:', { entries: tailEntries });
    assert.equal(counts.eventsSeqGets, 2);
    assert.equal(counts.revisionsSeqGets, 0);
    assert.deepEqual(
      { ...db.prepare('SELECT version, min_event_seq FROM rate_changes ORDER BY version DESC LIMIT 1').get() },
      { version: 2, min_event_seq: 1001 },
    );

    // 4. Mixed upsert + duplicate removeKeys in point-lookup path (<= 512): removed key has lower seq.
    counts.eventsSeqGets = 0;
    counts.revisionsSeqGets = 0;
    counts.totalSeqGets = 0;
    handleSaveLocksOp(db, ':memory:', {
      entries: { 'k-900': { usd: 99.5, price: UPDATED_PRICE } },
      removeKeys: ['k-250', 'k-250', 'k-300', 'k-300'],
    });
    assert.equal(counts.eventsSeqGets, 1);
    assert.equal(counts.revisionsSeqGets, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM rate_locks WHERE event_key IN ('k-250','k-300')").get().n, 0);
    assert.deepEqual(
      { ...db.prepare('SELECT version, min_event_seq FROM rate_changes ORDER BY version DESC LIMIT 1').get() },
      { version: 3, min_event_seq: 250 },
    );

    // 5. Duplicate removeKeys in full-map path (> 512 total entries + removeKeys).
    counts.eventsSeqGets = 0;
    counts.revisionsSeqGets = 0;
    counts.totalSeqGets = 0;
    const dupRemoveKeys = Array.from({ length: 600 }, (_, i) => (i % 2 === 0 ? 'k-400' : 'k-401'));
    handleSaveLocksOp(db, ':memory:', { entries: {}, removeKeys: dupRemoveKeys });
    // Only 2 unique removed keys -> 1 chunked events query, 0 revisions queries.
    assert.equal(counts.eventsSeqGets, 1);
    assert.equal(counts.revisionsSeqGets, 0);
    assert.deepEqual(
      { ...db.prepare('SELECT version, min_event_seq FROM rate_changes ORDER BY version DESC LIMIT 1').get() },
      { version: 4, min_event_seq: 400 },
    );
  } finally {
    db.close();
  }
});

test('handleSaveLocksOp falls back to event_revisions, effectiveMinSeq=0, and legacy pre-v3 schema', () => {
  // V3 fallback to event_revisions and effectiveMinSeq = 0.
  const v3 = createV3Db();
  try {
    v3.prepare(
      `INSERT INTO events(event_key, timestamp, model, created_seq, updated_seq) VALUES('ev-hi', 1780000010, 'gemini-3-pro', 50, 50)`,
    ).run();
    v3.prepare(
      `INSERT INTO events(event_key, timestamp, model, created_seq, updated_seq) VALUES('ev-zero', 1780000005, 'gemini-3-pro', 0, 0)`,
    ).run();
    v3.prepare(
      `INSERT INTO event_revisions(seq, event_key, timestamp, payload) VALUES(7, 'ev-zero', 1780000005, '{}')`,
    ).run();

    handleSaveLocksOp(v3, ':memory:', {
      entries: {
        'ev-hi': { usd: 1, price: SAMPLE_PRICE },
        'ev-zero': { usd: 2, price: SAMPLE_PRICE },
      },
    });
    assert.deepEqual(
      { ...v3.prepare('SELECT version, min_event_seq FROM rate_changes ORDER BY version DESC LIMIT 1').get() },
      { version: 1, min_event_seq: 7 },
    );

    // Keys with no sequence record effectiveMinSeq = 0.
    handleSaveLocksOp(v3, ':memory:', {
      entries: {
        'orphan-a': { usd: 0.5, price: SAMPLE_PRICE },
        'orphan-b': { usd: 0.6, price: SAMPLE_PRICE },
      },
    });
    assert.deepEqual(
      { ...v3.prepare('SELECT version, min_event_seq FROM rate_changes ORDER BY version DESC LIMIT 1').get() },
      { version: 2, min_event_seq: 0 },
    );
  } finally {
    v3.close();
  }

  // Legacy pre-v3 schema without created_seq.
  const legacy = createLegacyDbWithoutSeqCols();
  try {
    legacy
      .prepare(`INSERT INTO event_revisions(seq, event_key, timestamp, payload) VALUES(12, 'leg-a', 1780000012, '{}')`)
      .run();
    legacy
      .prepare(`INSERT INTO event_revisions(seq, event_key, timestamp, payload) VALUES(4, 'leg-b', 1780000004, '{}')`)
      .run();
    handleSaveLocksOp(legacy, ':memory:', {
      entries: {
        'leg-a': { usd: 1.2, price: SAMPLE_PRICE },
        'leg-b': { usd: 0.4, price: SAMPLE_PRICE },
      },
    });
    assert.deepEqual(
      { ...legacy.prepare('SELECT version, min_event_seq FROM rate_changes ORDER BY version DESC LIMIT 1').get() },
      { version: 1, min_event_seq: 4 },
    );
  } finally {
    legacy.close();
  }
});
