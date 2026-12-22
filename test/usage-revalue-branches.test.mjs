import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  LEDGER_SCHEMA_VERSION_V3,
  V3_EVENTS_TABLE_SQL,
  V3_INDEXES_AND_TRIGGERS_SQL,
  V3_SECONDARY_TABLES_SQL,
} from '../dist/usage/ledger-schema-v3.js';
import { revalueLedger, settlePendingRevalueJournal } from '../dist/usage/revalue-apply.js';
import { inspectConflictingLegacyRateLocks } from '../dist/usage/revalue-audit.js';
import {
  currentRateMirrorDigest,
  feesDigest,
  readRateMirror,
  removeReceiptTemps,
  syncRateLocksJsonMirrorBounded,
  verifyDbLocksMatchSnapshot,
} from '../dist/usage/revalue-mirror.js';

function createV3Db(dbPath = ':memory:') {
  const db = new DatabaseSync(dbPath);
  db.exec(V3_EVENTS_TABLE_SQL);
  for (const sql of V3_SECONDARY_TABLES_SQL) db.exec(sql);
  for (const sql of V3_INDEXES_AND_TRIGGERS_SQL) db.exec(sql);
  db.exec(`PRAGMA user_version = ${LEDGER_SCHEMA_VERSION_V3};`);
  return db;
}

function insertV3Event(
  db,
  {
    eventKey,
    legacyKey = '',
    timestamp,
    model,
    inputTokens = 1_000_000,
    outputTokens = 0,
    cachedTokens = 0,
    cacheWriteTokens = 0,
    sourceId = 'src-1',
    dbFile = 'conv-1.db',
    seq = 1,
  },
) {
  const total = inputTokens + outputTokens + cachedTokens + cacheWriteTokens;
  db.prepare(
    `INSERT INTO events(
      event_key, timestamp, source_id, legacy_event_key, model,
      input_tokens, output_tokens, cached_tokens, cache_write_tokens, total_tokens,
      db_file, created_seq, updated_seq, is_synthetic, is_superseded
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)`,
  ).run(
    eventKey,
    timestamp,
    sourceId,
    legacyKey,
    model,
    inputTokens,
    outputTokens,
    cachedTokens,
    cacheWriteTokens,
    total,
    dbFile,
    seq,
    seq,
  );
  db.prepare('INSERT INTO event_revisions(seq, event_key, timestamp, payload) VALUES (?, ?, ?, ?)').run(
    seq,
    eventKey,
    timestamp,
    JSON.stringify({
      event_key: eventKey,
      legacy_event_key: legacyKey || undefined,
      timestamp_seconds: timestamp,
      model,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cached_tokens: cachedTokens,
      cache_write_tokens: cacheWriteTokens,
      total_tokens: total,
      source_id: sourceId || undefined,
      db_file: dbFile,
    }),
  );
}

test('revalue-audit: 覆盖缺表、v3/v2 冲突检测、synthetic/liveFiles/坏载荷过滤与 peer 污染判定', () => {
  // 1) Empty DB missing events/rate_locks tables
  const emptyDb = new DatabaseSync(':memory:');
  try {
    const emptyRes = inspectConflictingLegacyRateLocks(emptyDb, { prices: {} });
    assert.deepEqual(emptyRes, { scanned: 0, conflictingKeyEvents: 0, suspiciousCount: 0, suspiciousEvents: [] });
  } finally {
    emptyDb.close();
  }

  const middaySec = Math.floor(new Date(2026, 5, 15, 12, 0, 0, 0).getTime() / 1000);
  const prices = {
    'gemini-3-flash': { model: 'gemini-3-flash', input: 1, output: 2, cached: 0.1 },
    'claude-sonnet-4-6': { model: 'claude-sonnet-4-6', input: 3, output: 15, cached: 0.3 },
  };

  // 2) v3 DB with conflicting legacy peer contamination, mismatch without peer match, synthetic/liveFiles/zero-ts skips
  const v3Db = createV3Db();
  try {
    // Synthetic recovered event must be skipped
    insertV3Event(v3Db, {
      eventKey: 'k-synth',
      legacyKey: 'leg-shared',
      timestamp: middaySec,
      model: 'gemini-3-flash',
      dbFile: 'recovered_session.db',
      seq: 1,
    });
    // Live file without source_id must be skipped
    insertV3Event(v3Db, {
      eventKey: 'k-live',
      legacyKey: 'leg-shared',
      timestamp: middaySec,
      model: 'gemini-3-flash',
      sourceId: '',
      dbFile: 'live-only.db',
      seq: 2,
    });
    // Peer A: legitimate claude-sonnet-4-6 event sharing legacyKey 'leg-peer'
    insertV3Event(v3Db, {
      eventKey: 'k-peer-claude',
      legacyKey: 'leg-peer',
      timestamp: middaySec,
      model: 'claude-sonnet-4-6',
      seq: 3,
    });
    const claudePriceJson = JSON.stringify({ input: 3, output: 15, cached: 0.3 });
    v3Db
      .prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES (?, ?, ?)')
      .run('k-peer-claude', claudePriceJson, 3.0);
    // Victim B: gemini-3-flash event sharing same legacyKey 'leg-peer' but contaminated with claude rate lock
    insertV3Event(v3Db, {
      eventKey: 'k-victim-flash',
      legacyKey: 'leg-peer',
      timestamp: middaySec,
      model: 'gemini-3-flash',
      seq: 4,
    });
    v3Db
      .prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES (?, ?, ?)')
      .run('k-victim-flash', claudePriceJson, 3.0);
    // Victim C: shares another conflicting legacy key 'leg-mismatch' with an unmatching peer price
    insertV3Event(v3Db, {
      eventKey: 'k-mismatch-1',
      legacyKey: 'leg-mismatch',
      timestamp: middaySec,
      model: 'gemini-3-flash',
      seq: 5,
    });
    insertV3Event(v3Db, {
      eventKey: 'k-mismatch-2',
      legacyKey: 'leg-mismatch',
      timestamp: middaySec,
      model: 'gemini-3-flash',
      seq: 6,
    });
    v3Db
      .prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES (?, ?, ?)')
      .run('k-mismatch-1', JSON.stringify({ input: 9, output: 9, cached: 0.9 }), 9.0);
    v3Db
      .prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES (?, ?, ?)')
      .run('k-mismatch-2', JSON.stringify({ input: 1, output: 2, cached: 0.1 }), 1.0);
    // Zero-timestamp & zero-sentinel lock events must be ignored cleanly
    insertV3Event(v3Db, {
      eventKey: 'k-zero-ts',
      legacyKey: 'leg-peer',
      timestamp: 0,
      model: 'gemini-3-flash',
      seq: 7,
    });
    insertV3Event(v3Db, {
      eventKey: 'k-unpriced',
      legacyKey: 'leg-peer',
      timestamp: middaySec,
      model: 'gemini-3-flash',
      seq: 8,
    });
    v3Db
      .prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES (?, ?, ?)')
      .run('k-unpriced', JSON.stringify({ input: 0, output: 0, cached: 0 }), 0);

    const audit = inspectConflictingLegacyRateLocks(v3Db, {
      prices,
      liveFiles: ['live-only.db'],
    });
    assert.equal(audit.scanned, 6);
    assert.equal(audit.suspiciousCount, 2);
    const byKey = new Map(audit.suspiciousEvents.map((e) => [e.event_key, e]));
    assert.equal(byKey.get('k-victim-flash')?.reason, 'matched_conflicting_legacy_peer_lock');
    assert.equal(byKey.get('k-mismatch-1')?.reason, 'conflicting_legacy_key_price_mismatch');
  } finally {
    v3Db.close();
  }

  // 3a) Legacy v2 DB with corrupt JSON payload row is safely skipped by decodeEventRow
  const v2CorruptDb = new DatabaseSync(':memory:');
  try {
    v2CorruptDb.exec(`
      CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, account_id TEXT, model TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE rate_locks(event_key TEXT PRIMARY KEY, unit_price TEXT NOT NULL, usd REAL NOT NULL);
      PRAGMA user_version = 2;
    `);
    v2CorruptDb
      .prepare('INSERT INTO events VALUES (?, ?, NULL, ?, ?)')
      .run('bad-json', middaySec, 'gemini-3-flash', '{corrupt');
    const corruptAudit = inspectConflictingLegacyRateLocks(v2CorruptDb, { prices });
    assert.deepEqual(corruptAudit, { scanned: 0, conflictingKeyEvents: 0, suspiciousCount: 0, suspiciousEvents: [] });
  } finally {
    v2CorruptDb.close();
  }

  // 3b) Legacy v2 DB without event_aliases detects peer contamination
  const v2Db = new DatabaseSync(':memory:');
  try {
    v2Db.exec(`
      CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, account_id TEXT, model TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE rate_locks(event_key TEXT PRIMARY KEY, unit_price TEXT NOT NULL, usd REAL NOT NULL);
      PRAGMA user_version = 2;
    `);
    v2Db.prepare('INSERT INTO events VALUES (?, ?, NULL, ?, ?)').run(
      'v2-a',
      middaySec,
      'gemini-3-flash',
      JSON.stringify({
        event_key: 'v2-a',
        legacy_event_key: 'v2-leg',
        timestamp_seconds: middaySec,
        model: 'gemini-3-flash',
        input_tokens: 1_000_000,
        output_tokens: 0,
        cached_tokens: 0,
        total_tokens: 1_000_000,
      }),
    );
    v2Db.prepare('INSERT INTO events VALUES (?, ?, NULL, ?, ?)').run(
      'v2-b',
      middaySec,
      'claude-sonnet-4-6',
      JSON.stringify({
        event_key: 'v2-b',
        legacy_event_key: 'v2-leg',
        timestamp_seconds: middaySec,
        model: 'claude-sonnet-4-6',
        input_tokens: 1_000_000,
        output_tokens: 0,
        cached_tokens: 0,
        total_tokens: 1_000_000,
      }),
    );
    v2Db
      .prepare('INSERT INTO rate_locks VALUES (?, ?, ?)')
      .run('v2-a', JSON.stringify({ input: 3, output: 15, cached: 0.3 }), 3);
    v2Db
      .prepare('INSERT INTO rate_locks VALUES (?, ?, ?)')
      .run('v2-b', JSON.stringify({ input: 3, output: 15, cached: 0.3 }), 3);

    const v2Audit = inspectConflictingLegacyRateLocks(v2Db, { prices });
    assert.equal(v2Audit.scanned, 2);
    assert.equal(v2Audit.suspiciousCount, 1);
    assert.equal(v2Audit.suspiciousEvents[0]?.event_key, 'v2-a');
    assert.equal(v2Audit.suspiciousEvents[0]?.reason, 'matched_conflicting_legacy_peer_lock');
  } finally {
    v2Db.close();
  }
});

test('revalue-mirror / preview / apply / restore 全周期与边界守卫', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-revalue-branch-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const dbPath = join(dir, 'usage-ledger-v2.sqlite');
  const ratesPath = join(dir, 'usage-rate-locks.json');
  const db = createV3Db(dbPath);
  t.after(() => {
    try {
      db.close();
    } catch {}
  });

  // readRateMirror ENOENT returns null; directory or symlink throws identity mismatch
  assert.equal(readRateMirror(join(dir, 'missing.json')), null);
  assert.equal(currentRateMirrorDigest(join(dir, 'missing.json')), null);
  const subDir = join(dir, 'a-dir');
  await mkdir(subDir);
  assert.throws(() => readRateMirror(subDir));
  if (process.platform !== 'win32') {
    const realFile = join(dir, 'real.json');
    const symFile = join(dir, 'sym.json');
    await writeFile(realFile, '{}');
    await symlink(realFile, symFile);
    assert.throws(() => readRateMirror(symFile));
  }

  // Seed v3 events: one priced at old rate, one unpriced
  const middaySec = Math.floor(new Date(2026, 5, 15, 12, 0, 0, 0).getTime() / 1000);
  insertV3Event(db, { eventKey: 'e-old', timestamp: middaySec - 120, model: 'gemini-3-flash', seq: 1 });
  insertV3Event(db, { eventKey: 'e-new', timestamp: middaySec - 60, model: 'gemini-3-flash', seq: 2 });
  db.prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES (?, ?, ?)').run(
    'e-old',
    JSON.stringify({ input: 1, output: 2, cached: 0.1 }),
    1.0,
  );
  assert.equal(syncRateLocksJsonMirrorBounded(db, ratesPath), true);
  assert.ok(currentRateMirrorDigest(ratesPath));

  // conflicting_legacy_only without targetEventKeys must throw
  const pricesNew = { 'gemini-3-flash': { model: 'gemini-3-flash', input: 4, output: 8, cached: 0.4 } };
  assert.throws(
    () =>
      revalueLedger(db, dbPath, {
        action: 'preview',
        mode: 'conflicting_legacy_only',
        prices: pricesNew,
        accounts: [],
        now: middaySec,
      }),
    /targetEventKeys/,
  );

  // unpriced_only preview -> apply -> restore
  const unpricedPreview = revalueLedger(db, dbPath, {
    action: 'preview',
    mode: 'unpriced_only',
    prices: pricesNew,
    accounts: [],
    now: middaySec,
  });
  assert.equal(unpricedPreview.changedCount, 1);

  // apply without confirmed=true must throw
  assert.throws(() =>
    revalueLedger(db, dbPath, {
      action: 'apply',
      previewId: unpricedPreview.previewId,
      confirmed: false,
      prices: pricesNew,
      accounts: [],
      now: middaySec,
    }),
  );

  // apply with invalid previewId format must throw
  assert.throws(() =>
    revalueLedger(db, dbPath, {
      action: 'apply',
      previewId: '../bad-id',
      confirmed: true,
      prices: pricesNew,
      accounts: [],
      now: middaySec,
    }),
  );

  const beforeDigest = feesDigest(db);
  const applied = revalueLedger(db, dbPath, {
    action: 'apply',
    previewId: unpricedPreview.previewId,
    confirmed: true,
    prices: pricesNew,
    accounts: [],
    now: middaySec,
  });
  assert.ok(applied.after > applied.before);
  assert.notEqual(feesDigest(db), beforeDigest);

  // verifyDbLocksMatchSnapshot checks match vs missing snapshot
  assert.equal(verifyDbLocksMatchSnapshot(db, join(dir, 'nonexistent.sqlite')), false);
  assert.equal(verifyDbLocksMatchSnapshot(db, unpricedPreview.candidate, unpricedPreview.backup), true);
  assert.equal(verifyDbLocksMatchSnapshot(db, unpricedPreview.backup, unpricedPreview.candidate), false);

  // restore rolls back exactly to beforeDigest
  revalueLedger(db, dbPath, {
    action: 'restore',
    previewId: unpricedPreview.previewId,
    confirmed: true,
    prices: pricesNew,
    accounts: [],
    now: middaySec,
  });
  assert.equal(feesDigest(db), beforeDigest);

  // settlePendingRevalueJournal returns settled:false when already settled or journal absent/corrupt
  assert.deepEqual(settlePendingRevalueJournal(db, dbPath), { settled: false });
  db.prepare("INSERT OR REPLACE INTO ledger_meta(key, value) VALUES ('revalue_journal', ?)").run('{bad-json');
  assert.deepEqual(settlePendingRevalueJournal(db, dbPath), { settled: false });

  // removeReceiptTemps cleans matching tmp files only
  const reviewsDir = join(dir, 'ledger-reviews');
  await writeFile(join(reviewsDir, `${unpricedPreview.previewId}.json.123.tmp`), 'tmp');
  removeReceiptTemps(reviewsDir, unpricedPreview.previewId);
});
