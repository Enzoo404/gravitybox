import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, existsSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { UsageLedger } from '../dist/usage-ledger.js';
import {
  LedgerCompactionError,
  compactLedgerFileWithRollback,
  compactLedgerInTransaction,
  captureLedgerVerificationSnapshot,
  diffVerificationSnapshots,
  isLedgerStorageCompacted,
} from '../dist/usage/ledger-compact.js';
import { ensureLedgerSchemaInitialized } from '../dist/usage/worker-validation.js';
import {
  hasLegacyEmailOnlyIndexRows,
  isEmailSharedAcrossMultipleIds,
} from '../dist/usage-aggregate.js';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeLongPrice(model, input, output, cached) {
  return {
    model,
    input,
    output,
    cached,
    cacheWrite: 0,
    provenance: {
      sourceUrl: 'https://cloud.google.com/model-garden/pricing?hl=en',
      platform: 'Google Cloud Standard Global API',
      conditions: 'Long pricing provenance text repeated verbatim across hundreds of thousands of rows in legacy ledgers to simulate real 400-byte unit_price inflation.',
      checkedAt: '2026-11-02',
      validUntil: '2026-12-31T23:59:59Z',
      verification: 'confirmed',
    },
  };
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

test('Ledger compaction: rate_profiles normalization, zero placeholder aliases, and legacy replay dedup', async (t) => {
  const dir = makeTempDir('gb-compact-new-');
  const ledger = new UsageLedger(dir);
  t.after(async () => {
    await ledger.close(1000);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const now = Math.floor(Date.now() / 1000);
  const priceA = makeLongPrice('gemini-4-neon', 3, 15, 0.15);
  const priceB = makeLongPrice('gemini-3.8-flash', 0.75, 3.75, 0.075);
  const prices = {
    'gemini-4-neon': priceA,
    'gemini-3.8-flash': priceB,
  };

  const events = [];
  for (let i = 0; i < 40; i++) {
    const model = i % 2 === 0 ? 'gemini-4-neon' : 'gemini-3.8-flash';
    events.push({
      event_key: `canon_key_${String(i).padStart(4, '0')}`.padEnd(64, 'a'),
      legacy_event_key: `legacy_sig_${String(i).padStart(4, '0')}`.padEnd(64, 'b'),
      source_id: `src_${i % 4}`.padEnd(64, 'c'),
      generation_index: i,
      db_file: 'conv-new.db',
      model,
      input_tokens: 1000 * (i + 1),
      output_tokens: 200 * (i + 1),
      cached_tokens: 500 * (i + 1),
      total_tokens: 1700 * (i + 1),
      timestamp_seconds: now - 3600 + i * 10,
      source_observed_at: 10_000 + i,
      account_id: 'acc-1',
      account_email: 'user@example.invalid',
      account_confidence: 'observed',
    });
  }

  await ledger.save(events, { billingPrices: prices });

  const db = new DatabaseSync(ledger.path, { readOnly: true });
  try {
    assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), 3);
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM rate_profiles').get().n), 2, 'only 2 distinct price profiles should be stored');
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM rate_locks').get().n), 40);
    const sampleLock = db.prepare('SELECT unit_price FROM rate_locks LIMIT 1').get();
    assert.match(String(sampleLock.unit_price), /^@[1-9]\d*$/, 'rate_locks.unit_price should store compact @id reference');
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM event_aliases').get().n), 0, 'brand new events must not pre-populate placeholder event_aliases');
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM event_alias_sequences').get().n), 0);
  } finally {
    db.close();
  }

  // Locks API transparently expands @id back to full ApiPricing object
  const locks = await ledger.locks();
  assert.equal(Object.keys(locks).length, 40);
  assert.equal(locks[events[0].event_key].price.input, 3);
  assert.equal(locks[events[1].event_key].price.input, 0.75);

  const aggBeforeReplay = await ledger.aggregate({ prices, accounts: [], now });
  assert.equal(aggBeforeReplay.all_time.totals.request_count, 40);

  // Replay an old-format event whose event_key equals events[0].legacy_event_key:
  // must merge into events[0] via events_legacy_key fallback without double-counting!
  await ledger.save([
    {
      event_key: events[0].legacy_event_key,
      db_file: 'conv-new.db',
      model: events[0].model,
      input_tokens: events[0].input_tokens,
      output_tokens: events[0].output_tokens,
      cached_tokens: events[0].cached_tokens,
      total_tokens: events[0].total_tokens,
      timestamp_seconds: events[0].timestamp_seconds,
      source_observed_at: 5000,
    },
  ], { billingPrices: prices });

  const aggAfterReplay = await ledger.aggregate({ prices, accounts: [], now });
  assert.equal(aggAfterReplay.all_time.totals.request_count, 40, 'legacy replay must deduplicate via events_legacy_key fallback');
  assert.equal(aggAfterReplay.all_time.totals.total_tokens, aggBeforeReplay.all_time.totals.total_tokens);
  assert.ok(Math.abs(aggAfterReplay.all_time.estimated_usd - aggBeforeReplay.all_time.estimated_usd) < 1e-8);

  // Full revalue preview -> apply -> restore roundtrip with normalized rate_profiles
  const doubledPrices = {
    'gemini-4-neon': makeLongPrice('gemini-4-neon', 6, 30, 0.3),
    'gemini-3.8-flash': makeLongPrice('gemini-3.8-flash', 1.5, 7.5, 0.15),
  };
  const preview = await ledger.revalue({ action: 'preview', mode: 'force_all', prices: doubledPrices, accounts: [], now });
  assert.ok(Math.abs(Number(preview.after) - Number(preview.before) * 2) < 1e-6);
  await ledger.revalue({ action: 'apply', mode: 'force_all', previewId: String(preview.previewId), confirmed: true, prices: doubledPrices, accounts: [], now });
  const aggApplied = await ledger.aggregate({ prices: doubledPrices, accounts: [], now });
  assert.ok(Math.abs(aggApplied.all_time.estimated_usd - aggBeforeReplay.all_time.estimated_usd * 2) < 1e-6);
  await ledger.revalue({ action: 'restore', previewId: String(preview.previewId), confirmed: true, prices: doubledPrices, accounts: [], now });
  const aggRestored = await ledger.aggregate({ prices, accounts: [], now });
  assert.ok(Math.abs(aggRestored.all_time.estimated_usd - aggBeforeReplay.all_time.estimated_usd) < 1e-6);
});

test('Ledger compaction: on-demand event_revisions undo preserves snapshot_pins MVCC visibility across prune and overwrite', async (t) => {
  const dir = makeTempDir('gb-compact-mvcc-');
  const ledger = new UsageLedger(dir);
  t.after(async () => {
    await ledger.close(1000);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const now = Math.floor(Date.now() / 1000);
  const prices = { 'gemini-4-neon': makeLongPrice('gemini-4-neon', 3, 15, 0.15) };

  await ledger.save([
    {
      event_key: 'ev_a',
      source_id: 's1',
      db_file: 'mvcc.db',
      model: 'gemini-4-neon',
      input_tokens: 100,
      output_tokens: 50,
      cached_tokens: 0,
      total_tokens: 150,
      timestamp_seconds: now - 300,
      source_observed_at: 1000,
    },
    {
      event_key: 'ev_b',
      source_id: 's1',
      db_file: 'mvcc.db',
      model: 'gemini-4-neon',
      input_tokens: 200,
      output_tokens: 50,
      cached_tokens: 0,
      total_tokens: 250,
      timestamp_seconds: now - 200,
      source_observed_at: 1000,
    },
    {
      event_key: 'ev_c',
      source_id: 's1',
      db_file: 'mvcc.db',
      model: 'gemini-4-neon',
      input_tokens: 300,
      output_tokens: 50,
      cached_tokens: 0,
      total_tokens: 350,
      timestamp_seconds: now - 100,
      source_observed_at: 1000,
    },
  ], { billingPrices: prices });

  // Prune with no active snapshot_pins: event_revisions collapses to 1 watermark anchor row!
  await ledger.prune();
  let revBeforePin = 0;
  {
    const db = new DatabaseSync(ledger.path, { readOnly: true });
    try {
      assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM event_revisions').get().n), 1, 'event_revisions should shrink to 1 anchor row when no pins exist');
      revBeforePin = Number(db.prepare('SELECT MAX(seq) AS n FROM event_revisions').get().n);
      assert.equal(revBeforePin, 3, 'MAX(seq) watermark must be preserved');
    } finally {
      db.close();
    }
  }

  // Create an active snapshot pin at revision 3
  const aggPin = await ledger.aggregate({ prices, accounts: [], now });
  const pinSnapshot = aggPin.ledger_snapshot;
  assert.equal(pinSnapshot.revision, 3);

  // While pin is active:
  // 1) Overwrite ev_a (whose revision was already pruned!) without mutating its rate_lock (e.g., streaming_duration_seconds / ttft_seconds / tokens without billingPrices)
  // 2) Insert brand-new ev_d
  await ledger.save([
    {
      event_key: 'ev_a',
      source_id: 's1',
      db_file: 'mvcc.db',
      model: 'gemini-4-neon',
      input_tokens: 999,
      output_tokens: 1,
      cached_tokens: 0,
      total_tokens: 1000,
      ttft_seconds: 1.5,
      streaming_duration_seconds: 4.0,
      timestamp_seconds: now - 300,
      source_observed_at: 2000,
    },
    {
      event_key: 'ev_d',
      source_id: 's1',
      db_file: 'mvcc.db',
      model: 'gemini-4-neon',
      input_tokens: 400,
      output_tokens: 50,
      cached_tokens: 0,
      total_tokens: 450,
      timestamp_seconds: now - 50,
      source_observed_at: 2000,
    },
  ]);

  // Even if prune runs while pin is still active, before-image of ev_a MUST be preserved!
  await ledger.prune();

  const pinnedPage = await ledger.events({
    snapshot: pinSnapshot,
    period: 'all',
    query: '',
    offset: 0,
    limit: 20,
  });
  assert.equal(pinnedPage.total, 3, 'pinned snapshot must still see exactly the 3 original events (excluding ev_d)');
  const tokensAtPin = pinnedPage.rows.map(r => r.total_tokens).sort((a, b) => a - b);
  assert.deepEqual(tokensAtPin, [150, 250, 350], 'pinned snapshot must still see pre-overwrite tokens for ev_a (150, not 1000)');

  // Expire snapshot_pins and prune again -> event_revisions collapses back to 1 anchor row
  {
    const db = new DatabaseSync(ledger.path);
    try {
      db.exec('DELETE FROM snapshot_pins');
    } finally {
      db.close();
    }
  }
  await ledger.prune();
  {
    const db = new DatabaseSync(ledger.path, { readOnly: true });
    try {
      assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM event_revisions').get().n), 1);
      assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM event_alias_sequences').get().n), 0);
    } finally {
      db.close();
    }
  }
});

test('Ledger compaction: legacy bloated DB migrates cleanly with huge size reduction, exact parity, and atomic rollback on failure', async (t) => {
  const dir = makeTempDir('gb-compact-legacy-');
  let ledger = null;
  t.after(async () => {
    if (ledger) await ledger.close(1000);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const dbPath = join(dir, 'usage-ledger-v2.sqlite');
  const now = Math.floor(Date.now() / 1000);
  const priceJsonA = JSON.stringify(makeLongPrice('gemini-4-neon', 3, 15, 0.15));
  const priceJsonB = JSON.stringify(makeLongPrice('gemini-3.8-flash', 0.75, 3.75, 0.075));

  // Build a realistic bloated pre-fix legacy v2 SQLite database:
  // - rowid rate_locks with repeated 400B unit_price JSON + 2x dead alias locks + 15 orphan receipt locks
  // - full duplicate event_revisions
  // - bloated event_aliases (placeholder legacy_event_key aliases + real merged aliases) & event_alias_sequences
  // - redundant overlapping indexes (event_index_time, event_index_acc_time, events_account_time)
  {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, account_id TEXT, model TEXT NOT NULL, payload TEXT NOT NULL, observed_at REAL NOT NULL DEFAULT 0);
      CREATE INDEX events_time ON events(timestamp);
      CREATE INDEX events_account_time ON events(account_id, timestamp);
      CREATE INDEX events_legacy_key ON events(json_extract(payload,'$.legacy_event_key'));
      CREATE INDEX events_source_gen ON events(json_extract(payload,'$.source_id'), json_extract(payload,'$.generation_index')) WHERE json_extract(payload,'$.source_id') IS NOT NULL;
      CREATE TABLE event_revisions(seq INTEGER PRIMARY KEY AUTOINCREMENT,event_key TEXT NOT NULL,timestamp INTEGER NOT NULL,payload TEXT NOT NULL);
      CREATE INDEX revisions_key ON event_revisions(event_key,seq);
      CREATE INDEX revisions_time_order ON event_revisions(timestamp,seq,event_key);
      CREATE TABLE rate_locks(event_key TEXT PRIMARY KEY,unit_price TEXT NOT NULL,usd REAL NOT NULL);
      CREATE TABLE event_aliases(legacy_key TEXT PRIMARY KEY,event_key TEXT NOT NULL);
      CREATE INDEX aliases_event_key ON event_aliases(event_key);
      CREATE TABLE event_alias_sequences(legacy_key TEXT PRIMARY KEY, created_seq INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE rate_changes(version INTEGER PRIMARY KEY,min_event_seq INTEGER NOT NULL);
      CREATE TABLE snapshot_pins(snapshot_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,expires INTEGER NOT NULL);
      CREATE TABLE ledger_maintenance(key TEXT PRIMARY KEY,last_run INTEGER NOT NULL);
      CREATE TABLE ledger_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE event_index(event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, last_seq INTEGER NOT NULL DEFAULT 0, account_id TEXT NOT NULL DEFAULT '', account_email TEXT NOT NULL DEFAULT '', account_email_lower TEXT NOT NULL DEFAULT '', account_confidence TEXT NOT NULL DEFAULT 'unknown', env_kind TEXT NOT NULL DEFAULT 'local', env_id TEXT NOT NULL DEFAULT 'local', env_label TEXT NOT NULL DEFAULT '', model TEXT NOT NULL, thinking_effort TEXT NOT NULL DEFAULT '', input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cached_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0, streaming_duration_seconds REAL, ttft_seconds REAL, source_id TEXT NOT NULL DEFAULT '', db_file TEXT NOT NULL DEFAULT '', legacy_event_key TEXT NOT NULL DEFAULT '', is_synthetic INTEGER NOT NULL DEFAULT 0, trajectory_id TEXT NOT NULL DEFAULT '', generation_index INTEGER, execution TEXT NOT NULL DEFAULT '', account_type TEXT NOT NULL DEFAULT 'unknown', timestamp_kind TEXT NOT NULL DEFAULT '', turn_index INTEGER, turn_active_seconds REAL, turn_tool_calls INTEGER);
      CREATE INDEX event_index_time ON event_index(timestamp, last_seq, event_key);
      CREATE INDEX event_index_acc_time ON event_index(account_id, timestamp);
      CREATE INDEX event_index_synth_acc_time ON event_index(is_synthetic, account_id, timestamp);
      CREATE INDEX event_index_synth_email_time ON event_index(is_synthetic, account_email_lower, timestamp);
      CREATE INDEX event_index_synth_order ON event_index(is_synthetic, timestamp, last_seq, event_key);
      CREATE INDEX event_index_env_time ON event_index(env_id, timestamp);
      INSERT INTO ledger_meta VALUES('ledger_instance_id', 'test-legacy-instance');
      PRAGMA user_version = 2;
    `);

    const insEv = db.prepare('INSERT INTO events VALUES(?,?,?,?,?,?)');
    const insRev = db.prepare('INSERT INTO event_revisions(event_key,timestamp,payload) VALUES(?,?,?)');
    const insLock = db.prepare('INSERT INTO rate_locks VALUES(?,?,?)');
    const insAlias = db.prepare('INSERT INTO event_aliases VALUES(?,?)');
    const insSeq = db.prepare('INSERT INTO event_alias_sequences VALUES(?,?)');

    db.exec('BEGIN IMMEDIATE');
    const N = 600;
    for (let i = 0; i < N; i++) {
      const k = createHash('sha256').update(`canon-${i}`).digest('hex');
      const legField = createHash('sha256').update(`leg-field-${i}`).digest('hex');
      const oldMerged1 = createHash('sha256').update(`old-merged-1-${i}`).digest('hex');
      const oldMerged2 = createHash('sha256').update(`old-merged-2-${i}`).digest('hex');
      const isA = i % 2 === 0;
      const model = isA ? 'gemini-4-neon' : 'gemini-3.8-flash';
      const priceJson = isA ? priceJsonA : priceJsonB;
      const usd = isA ? 0.018 : 0.0045;
      const ts = now - 86400 * 5 + i * 60;
      const payloadObj = {
        event_key: k,
        legacy_event_key: legField,
        source_id: createHash('sha256').update(`src-${i % 10}`).digest('hex'),
        generation_index: i,
        db_file: 'legacy-session.db',
        model,
        input_tokens: 1000,
        output_tokens: 1000,
        cached_tokens: 0,
        total_tokens: 2000,
        timestamp_seconds: ts,
        source_observed_at: 1000 + i,
        account_id: 'acc-legacy',
        account_email: 'legacy@example.invalid',
        account_confidence: 'observed',
        environment_kind: 'local',
        environment_id: 'local',
        environment_label: 'Local',
      };
      const payload = JSON.stringify(payloadObj);
      insEv.run(k, ts, 'acc-legacy', model, payload, 1000 + i);
      insRev.run(k, ts, payload);
      // Active lock + 3 duplicate alias dead locks!
      insLock.run(k, priceJson, usd);
      insLock.run(legField, priceJson, usd);
      insLock.run(oldMerged1, priceJson, usd);
      insLock.run(oldMerged2, priceJson, usd);
      // 1 placeholder alias + 2 real historical merged aliases
      insAlias.run(legField, k);
      insAlias.run(oldMerged1, k);
      insAlias.run(oldMerged2, k);
      insSeq.run(legField, 0);
      insSeq.run(oldMerged1, 0);
      insSeq.run(oldMerged2, 0);
    }
    // Add 15 completely orphan receipt locks (must be preserved for historical_amount_receipts!)
    for (let j = 0; j < 15; j++) {
      const ok = createHash('sha256').update(`orphan-${j}`).digest('hex');
      insLock.run(ok, priceJsonA, 0.25);
    }
    db.exec('COMMIT; PRAGMA wal_checkpoint(TRUNCATE);');
    db.close();
  }

  // Test rollback safety on a cloned copy when compaction fails mid-flight (simulated via failing trigger on rate_profiles)
  const rollbackPath = join(dir, 'rollback-check.sqlite');
  copyFileSync(dbPath, rollbackPath);
  {
    const dbBad = new DatabaseSync(rollbackPath);
    // Inject a trigger that aborts right when ledger_meta records storage_compaction_v
    dbBad.exec(`
      CREATE TRIGGER fail_compaction_test BEFORE INSERT ON ledger_meta
      WHEN NEW.key = 'storage_compaction_v'
      BEGIN SELECT RAISE(ABORT, 'SIMULATED_COMPACTION_CRASH'); END;
      PRAGMA wal_checkpoint(TRUNCATE);
    `);
    dbBad.close();
  }
  const hashBeforeFail = sha256File(rollbackPath);
  assert.throws(
    () => compactLedgerFileWithRollback(rollbackPath, p => new DatabaseSync(p)),
    /SIMULATED_COMPACTION_CRASH/,
    'compaction failure must propagate'
  );
  assert.equal(sha256File(rollbackPath), hashBeforeFail, 'failed compaction must atomically restore exact original file');
  assert.equal(existsSync(`${rollbackPath}.pre-compact-backup.sqlite`), false, 'backup file should be restored into place');

  // Capture pre-migration bloated page count before UsageLedger upgrades v2 -> v3
  const bloatedPageCount = (() => {
    const dbPre = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return Number(dbPre.prepare('PRAGMA page_count').get().page_count);
    } finally {
      dbPre.close();
    }
  })();

  // Capture pre-migration metrics via UsageLedger APIs
  ledger = new UsageLedger(dir);
  const prices = {
    'gemini-4-neon': makeLongPrice('gemini-4-neon', 3, 15, 0.15),
    'gemini-3.8-flash': makeLongPrice('gemini-3.8-flash', 0.75, 3.75, 0.075),
  };
  const aggBefore = await ledger.aggregate({ prices, accounts: [], now });
  const insightsBefore = await ledger.queryInsights({ range: 'all', nowMs: now * 1000 });
  const annualBefore = await ledger.queryAnnualReport({ year: new Date(now * 1000).getFullYear(), nowMs: now * 1000 });

  const compactRes = await ledger.compact({ keepBackup: true });
  assert.equal(compactRes.compacted, true);
  assert.ok(compactRes.backupPath && existsSync(compactRes.backupPath), 'keepBackup=true should preserve rollback backup');
  assert.equal(compactRes.stats.deadAliasLocksRemoved, 1800, 'all 1800 superseded alias dead locks removed');
  assert.equal(compactRes.stats.redundantLegacyAliasesRemoved, 600, 'all 600 placeholder legacy_event_key aliases removed');
  assert.equal(compactRes.stats.prunedRevisionsRemoved, 599, '599 duplicate revision rows pruned, 1 anchor kept');
  assert.equal(compactRes.stats.prunedAliasSequencesRemoved, 1800, 'all 1800 expired alias sequences removed');
  assert.equal(compactRes.stats.rateProfilesCount, 2);
  assert.ok(
    compactRes.stats.pageCountAfter < bloatedPageCount * 0.45,
    `expected >55% total page reduction from bloated v2, before=${bloatedPageCount} after=${compactRes.stats.pageCountAfter}`
  );

  // Verify post-migration DB state & exact API parity
  {
    const dbAfter = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(Number(dbAfter.prepare('PRAGMA user_version').get().user_version), 3);
      const snapAfter = captureLedgerVerificationSnapshot(dbAfter);
      assert.equal(snapAfter.activeEventCount, 600);
      assert.equal(snapAfter.unmatchedReceiptCount, 15, 'orphan receipts must stay intact');
      assert.ok(Math.abs(snapAfter.unmatchedReceiptUsd - 3.75) < 1e-6);
      assert.equal(Number(dbAfter.prepare('SELECT COUNT(*) AS n FROM rate_locks').get().n), 615, '600 active + 15 orphan locks');
      assert.equal(Number(dbAfter.prepare('SELECT COUNT(*) AS n FROM event_aliases').get().n), 1200, '1200 real historical merged aliases preserved');
      assert.equal(Number(dbAfter.prepare('SELECT COUNT(*) AS n FROM event_revisions').get().n), 1);
      assert.equal(Number(dbAfter.prepare('SELECT COUNT(*) AS n FROM event_alias_sequences').get().n), 0);
      const indexes = dbAfter.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(r => r.name);
      assert.equal(indexes.includes('event_index_time'), false);
      assert.equal(indexes.includes('event_index_acc_time'), false);
      assert.equal(indexes.includes('events_account_time'), false);
    } finally {
      dbAfter.close();
    }
  }

  const aggAfter = await ledger.aggregate({ prices, accounts: [], now });
  const insightsAfter = await ledger.queryInsights({ range: 'all', nowMs: now * 1000 });
  const annualAfter = await ledger.queryAnnualReport({ year: new Date(now * 1000).getFullYear(), nowMs: now * 1000 });

  assert.equal(aggAfter.all_time.totals.request_count, aggBefore.all_time.totals.request_count);
  assert.equal(aggAfter.all_time.totals.total_tokens, aggBefore.all_time.totals.total_tokens);
  assert.ok(Math.abs(aggAfter.all_time.estimated_usd - aggBefore.all_time.estimated_usd) < 1e-8);
  assert.deepEqual(aggAfter.historical_amount_receipts, aggBefore.historical_amount_receipts);
  assert.equal(insightsAfter.meta.total_tokens, insightsBefore.meta.total_tokens);
  assert.equal(insightsAfter.meta.total_requests, insightsBefore.meta.total_requests);
  assert.ok(Math.abs(insightsAfter.meta.total_usd - insightsBefore.meta.total_usd) < 1e-6);
  assert.deepEqual(
    { ...insightsAfter, meta: { ...insightsAfter.meta, generated_at: 0 } },
    { ...insightsBefore, meta: { ...insightsBefore.meta, generated_at: 0 } },
    'full InsightsReport must be identical before and after compaction'
  );
  assert.deepEqual(
    { ...annualAfter, generated_at: 0, meta: annualAfter.meta ? { ...annualAfter.meta, generated_at: 0 } : annualAfter.meta },
    { ...annualBefore, generated_at: 0, meta: annualBefore.meta ? { ...annualBefore.meta, generated_at: 0 } : annualBefore.meta },
    'full AnnualReport must be identical before and after compaction'
  );

  // Second compact call is an idempotent no-op
  const compactAgain = await ledger.compact();
  assert.equal(compactAgain.compacted, false);
  assert.equal(compactAgain.alreadyCompacted, true);
});

test('Ledger compaction: diffVerificationSnapshots covers exact fields and 1e-6 float tolerance branches', () => {
  const base = {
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
  };
  assert.deepEqual(diffVerificationSnapshots(base, { ...base }), []);

  const exactFields = [
    'activeEventCount',
    'totalInputTokens',
    'totalOutputTokens',
    'totalCachedTokens',
    'totalCacheWriteTokens',
    'totalTokens',
    'activeLockedCount',
    'unmatchedReceiptCount',
    'maxSeq',
  ];
  for (const field of exactFields) {
    const diffs = diffVerificationSnapshots(base, { ...base, [field]: base[field] + 1 });
    assert.equal(diffs.length, 1, `exact mismatch on ${field} must report one diff`);
    assert.match(diffs[0], new RegExp(`^${field}: before=${base[field]} after=${base[field] + 1}$`));
  }

  for (const floatField of ['activeLockedUsd', 'unmatchedReceiptUsd']) {
    assert.deepEqual(
      diffVerificationSnapshots(base, { ...base, [floatField]: base[floatField] + 5e-7 }),
      [],
      `${floatField} delta within 1e-6 must not diff`,
    );
    const diffs = diffVerificationSnapshots(base, { ...base, [floatField]: base[floatField] + 2e-6 });
    assert.equal(diffs.length, 1, `${floatField} delta above 1e-6 must report a diff`);
    assert.match(diffs[0], new RegExp(`^${floatField}: before=`));
  }
});

test('Ledger compaction: compactLedgerInTransaction rebuilds WITHOUT ROWID rate_locks storing raw JSON unit_price', (t) => {
  const dir = makeTempDir('gb-compact-raw-json-lock-');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  // Verify isLedgerStorageCompacted returns false on uninitialized DB (catch branch)
  const emptyDb = new DatabaseSync(join(dir, 'empty.sqlite'));
  try {
    assert.equal(isLedgerStorageCompacted(emptyDb), false);
  } finally {
    emptyDb.close();
  }

  const dbPath = join(dir, 'raw-json-without-rowid.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    ensureLedgerSchemaInitialized(db, dbPath, 0);
    const rawPriceJson = JSON.stringify(makeLongPrice('gemini-4-neon', 3, 15, 0.15));
    db.exec(`
      INSERT INTO events(event_key,timestamp,model,input_tokens,output_tokens,cached_tokens,total_tokens)
      VALUES ('ev-raw-1',1780000000,'gemini-4-neon',100,50,0,150);
      INSERT INTO event_revisions(event_key,timestamp,payload)
      VALUES ('ev-raw-1',1780000000,'{"input_tokens":100,"output_tokens":50,"cached_tokens":0,"total_tokens":150}');
    `);
    db.prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES (?, ?, ?)').run('ev-raw-1', rawPriceJson, 0.00105);
    db.exec("DELETE FROM ledger_meta WHERE key = 'storage_compaction_v'");

    const res = compactLedgerInTransaction(db, { force: true, vacuum: false });
    assert.equal(res.compacted, true);
    assert.equal(res.stats.rateProfilesCount, 1);
    const lockRow = db.prepare("SELECT unit_price, usd FROM rate_locks WHERE event_key = 'ev-raw-1'").get();
    assert.match(String(lockRow?.unit_price), /^@[1-9]\d*$/, 'raw JSON unit_price must be normalized to @id ref');
    assert.ok(Math.abs(Number(lockRow?.usd) - 0.00105) < 1e-9);
  } finally {
    db.close();
  }
});

test('Ledger compaction: deterministic LEDGER_COMPACT_VERIFICATION_FAILED and LEDGER_COMPACT_POST_VACUUM_MISMATCH guards', (t) => {
  const dir = makeTempDir('gb-compact-verify-guards-');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  // 1) LEDGER_COMPACT_VERIFICATION_FAILED inside transaction -> rolls back cleanly
  const txFailPath = join(dir, 'tx-verify-fail.sqlite');
  const txDb = new DatabaseSync(txFailPath);
  try {
    ensureLedgerSchemaInitialized(txDb, txFailPath, 0);
    txDb.exec(`
      INSERT INTO events(event_key,timestamp,model,input_tokens,output_tokens,cached_tokens,total_tokens)
      VALUES ('ev-tx',1780000000,'gemini-4-neon',100,50,0,150);
      INSERT INTO event_revisions(event_key,timestamp,payload)
      VALUES ('ev-tx',1780000000,'{"input_tokens":100,"output_tokens":50,"cached_tokens":0,"total_tokens":150}');
      CREATE TRIGGER mutate_tokens_on_compact AFTER INSERT ON ledger_meta
      WHEN NEW.key = 'storage_compaction_v'
      BEGIN
        UPDATE events SET total_tokens = total_tokens + 99 WHERE event_key = 'ev-tx';
      END;
    `);
    assert.throws(
      () => compactLedgerInTransaction(txDb, { force: true, vacuum: false }),
      /LEDGER_COMPACT_VERIFICATION_FAILED:.*totalTokens: before=150 after=249/,
    );
    const afterRollback = txDb.prepare("SELECT total_tokens FROM events WHERE event_key = 'ev-tx'").get();
    assert.equal(Number(afterRollback?.total_tokens), 150, 'failed verification must roll back transaction');
  } finally {
    txDb.close();
  }

  // 2) LEDGER_COMPACT_POST_VACUUM_MISMATCH after vacuum -> throws mismatch error
  const postVacPath = join(dir, 'post-vacuum-mismatch.sqlite');
  const vacDb = new DatabaseSync(postVacPath);
  try {
    ensureLedgerSchemaInitialized(vacDb, postVacPath, 0);
    vacDb.exec(`
      INSERT INTO events(event_key,timestamp,model,input_tokens,output_tokens,cached_tokens,total_tokens)
      VALUES ('ev-vac',1780000000,'gemini-4-neon',100,50,0,150);
      INSERT INTO event_revisions(event_key,timestamp,payload)
      VALUES ('ev-vac',1780000000,'{"input_tokens":100,"output_tokens":50,"cached_tokens":0,"total_tokens":150}');
    `);
    let beforeVacuumHookCalled = false;
    assert.throws(
      () =>
        compactLedgerInTransaction(vacDb, {
          force: true,
          vacuum: true,
          hooks: {
            afterTxCommitBeforeVacuum: () => {
              beforeVacuumHookCalled = true;
            },
            afterVacuumBeforeVerify: () => {
              vacDb.exec("UPDATE events SET total_tokens = total_tokens + 77 WHERE event_key = 'ev-vac'");
            },
          },
        }),
      /LEDGER_COMPACT_POST_VACUUM_MISMATCH:.*totalTokens: before=150 after=227/,
    );
    assert.equal(beforeVacuumHookCalled, true, 'afterTxCommitBeforeVacuum hook must execute');
  } finally {
    vacDb.close();
  }
});

test('Ledger compaction: compactLedgerFileWithRollback classifies pre-backup openDb busy vs non-busy prepare errors', (t) => {
  const dir = makeTempDir('gb-compact-open-errors-');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const dbPath = join(dir, 'open-err.sqlite');

  // 1) Busy error before backup -> LEDGER_COMPACT_DEFERRED_BUSY
  assert.throws(
    () =>
      compactLedgerFileWithRollback(dbPath, () => {
        throw new Error('SQLITE_BUSY: database is locked');
      }),
    (err) => {
      assert.ok(err instanceof LedgerCompactionError);
      assert.equal(err.code, 'LEDGER_COMPACT_DEFERRED_BUSY');
      assert.equal(err.phase, 'prepare');
      assert.equal(err.recoveryStatus, 'not_needed');
      assert.equal(err.safeToContinueWrites, true);
      assert.equal(err.backupPath, null);
      return true;
    },
  );

  // 2) Non-busy error before backup -> LEDGER_COMPACT_PREPARE_FAILED
  assert.throws(
    () =>
      compactLedgerFileWithRollback(dbPath, () => {
        throw new Error('EACCES: permission denied');
      }),
    (err) => {
      assert.ok(err instanceof LedgerCompactionError);
      assert.equal(err.code, 'LEDGER_COMPACT_PREPARE_FAILED');
      assert.equal(err.phase, 'prepare');
      assert.equal(err.recoveryStatus, 'not_needed');
      assert.equal(err.safeToContinueWrites, false);
      assert.equal(err.backupPath, null);
      return true;
    },
  );

  // 3) Pre-backup LedgerCompactionError passthrough (unsupported user_version)
  const unsupportedPath = join(dir, 'unsupported-v1.sqlite');
  const setupDb = new DatabaseSync(unsupportedPath);
  try {
    ensureLedgerSchemaInitialized(setupDb, unsupportedPath, 0);
    setupDb.exec('PRAGMA user_version = 1;');
  } finally {
    setupDb.close();
  }
  assert.throws(
    () => compactLedgerFileWithRollback(unsupportedPath, (p) => new DatabaseSync(p), { force: true }),
    (err) => {
      assert.ok(err instanceof LedgerCompactionError);
      assert.equal(err.code, 'LEDGER_COMPACT_UNSUPPORTED_VERSION');
      assert.equal(err.phase, 'prepare');
      assert.equal(err.recoveryStatus, 'not_needed');
      assert.equal(err.safeToContinueWrites, false);
      return true;
    },
  );
});

function decodeCursorKind(rawCursor) {
  assert.ok(typeof rawCursor === 'string' && rawCursor.length > 0, 'cursor must be non-empty');
  return JSON.parse(Buffer.from(rawCursor, 'base64url').toString('utf8')).k;
}

test('Pinned stale append-only pagination stays on v3 columnar index across unfiltered, search, drill-down, and idx cursors', async (t) => {
  const dir = makeTempDir('gb-stale-append-only-');
  const ledger = new UsageLedger(dir);
  t.after(async () => {
    await ledger.close(1000);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const now = Math.floor(Date.now() / 1000);
  const prices = {
    'gemini-4-neon': makeLongPrice('gemini-4-neon', 3, 15, 0.15),
    'claude-sonnet-4-6': makeLongPrice('claude-sonnet-4-6', 3, 15, 0.3),
  };

  const initialEvents = [
    {
      event_key: 'ao_1',
      source_id: 's1',
      model: 'gemini-4-neon',
      thinking_effort: 'high',
      input_tokens: 101,
      output_tokens: 10,
      cached_tokens: 0,
      total_tokens: 111,
      timestamp_seconds: now - 600,
      account_id: 'acc_a',
      account_email: 'a@example.invalid',
      account_confidence: 'observed',
    },
    {
      event_key: 'ao_2',
      source_id: 's1',
      model: 'gemini-4-neon',
      thinking_effort: 'high',
      input_tokens: 102,
      output_tokens: 10,
      cached_tokens: 0,
      total_tokens: 112,
      timestamp_seconds: now - 500,
      account_id: 'acc_a',
      account_email: 'a@example.invalid',
      account_confidence: 'observed',
    },
    {
      event_key: 'ao_3',
      source_id: 's1',
      model: 'claude-sonnet-4-6',
      input_tokens: 103,
      output_tokens: 10,
      cached_tokens: 0,
      total_tokens: 113,
      timestamp_seconds: now - 400,
      account_id: 'acc_a',
      account_email: 'a@example.invalid',
      account_confidence: 'observed',
    },
    {
      event_key: 'ao_solo_1',
      source_id: 's2',
      model: 'gemini-4-neon',
      input_tokens: 201,
      output_tokens: 10,
      cached_tokens: 0,
      total_tokens: 211,
      timestamp_seconds: now - 300,
      account_id: 'acc_solo',
      account_email: 'solo@example.invalid',
      account_confidence: 'observed',
    },
    {
      event_key: 'ao_solo_2',
      source_id: 's2',
      model: 'claude-sonnet-4-6',
      input_tokens: 202,
      output_tokens: 10,
      cached_tokens: 0,
      total_tokens: 212,
      timestamp_seconds: now - 200,
      account_id: 'acc_solo',
      account_email: 'solo@example.invalid',
      account_confidence: 'observed',
    },
    {
      event_key: 'ao_solo_legacy_email',
      source_id: 's2',
      model: 'gemini-4-neon',
      thinking_effort: 'high',
      input_tokens: 203,
      output_tokens: 10,
      cached_tokens: 0,
      total_tokens: 213,
      timestamp_seconds: now - 100,
      account_id: '',
      account_email: 'solo@example.invalid',
      account_confidence: 'legacy',
    },
  ];
  await ledger.save(initialEvents, { billingPrices: prices });

  const agg = await ledger.aggregate({ prices, accounts: [], accountId: 'all', now });
  const pinSnap = agg.ledger_snapshot;
  assert.equal(pinSnap.revision, 6);

  // Page 1 while fresh -> idx cursor
  const freshP1 = await ledger.events({ snapshot: pinSnap, period: 'all', query: '', offset: 0, limit: 2 });
  assert.equal(freshP1.total, 6);
  assert.equal(decodeCursorKind(freshP1.next_cursor), 'idx');

  // Append-only writes after pin:
  // 1) New model + thinking_effort
  // 2) Conflicting explicit account_id for solo@example.invalid (must NOT poison pinned drill-down)
  // 3) New email-only row for a@example.invalid (must NOT poison pinned hasLegacyEmailOnlyIndexRows)
  await ledger.save([
    {
      event_key: 'ao_post_1',
      source_id: 's3',
      model: 'gemini-post-append-only',
      thinking_effort: 'low',
      input_tokens: 901,
      output_tokens: 10,
      cached_tokens: 0,
      total_tokens: 911,
      timestamp_seconds: now - 50,
      account_id: 'acc_other',
      account_email: 'other@example.invalid',
      account_confidence: 'observed',
    },
    {
      event_key: 'ao_post_conflict',
      source_id: 's3',
      model: 'gemini-4-neon',
      input_tokens: 902,
      output_tokens: 10,
      cached_tokens: 0,
      total_tokens: 912,
      timestamp_seconds: now - 40,
      account_id: 'acc_solo_conflict',
      account_email: 'solo@example.invalid',
      account_confidence: 'observed',
    },
    {
      event_key: 'ao_post_email_only_a',
      source_id: 's3',
      model: 'gemini-4-neon',
      input_tokens: 903,
      output_tokens: 10,
      cached_tokens: 0,
      total_tokens: 913,
      timestamp_seconds: now - 30,
      account_id: '',
      account_email: 'a@example.invalid',
      account_confidence: 'legacy',
    },
  ]);

  // 1) Unfiltered stale pagination stays on columnar index (k='idx') and excludes post-append rows
  const staleP1 = await ledger.events({ snapshot: pinSnap, period: 'all', query: '', offset: 0, limit: 2 });
  assert.equal(staleP1.total, 6);
  assert.equal(decodeCursorKind(staleP1.next_cursor), 'idx', 'stale append-only page must keep idx cursor');

  // 2) Continue from freshP1's idx cursor across all remaining pages
  const collectedTokens = [...freshP1.rows.map((r) => Number(r.input_tokens))];
  let cur = freshP1.next_cursor;
  while (cur) {
    const next = await ledger.events({ snapshot: pinSnap, period: 'all', query: '', offset: 0, limit: 2, cursor: cur });
    assert.equal(next.total, 6);
    for (const row of next.rows) collectedTokens.push(Number(row.input_tokens));
    if (next.next_cursor) {
      assert.equal(decodeCursorKind(next.next_cursor), 'idx', 'continued cursor must remain idx');
    }
    cur = next.next_cursor;
  }
  assert.deepEqual(collectedTokens.sort((a, b) => a - b), [101, 102, 103, 201, 202, 203]);

  // 3) Search-filtered stale pagination (post-append model must not appear; thinking effort query stays on idx)
  const postModelSearch = await ledger.events({
    snapshot: pinSnap,
    period: 'all',
    query: 'gemini-post-append-only',
    offset: 0,
    limit: 10,
  });
  assert.equal(postModelSearch.total, 0);
  assert.equal(postModelSearch.rows.length, 0);

  const highEffortP1 = await ledger.events({
    snapshot: pinSnap,
    period: 'all',
    query: 'high',
    offset: 0,
    limit: 2,
  });
  assert.equal(highEffortP1.total, 3);
  assert.equal(highEffortP1.rows.length, 2);
  assert.equal(decodeCursorKind(highEffortP1.next_cursor), 'idx');

  // 4) Account drill-down on acc_solo: post-append conflicting account must NOT hide pre-pin email-only row
  const soloDrill = await ledger.events({
    snapshot: pinSnap,
    period: 'all',
    query: '',
    offset: 0,
    limit: 2,
    accountId: 'acc_solo',
    targetEmail: 'solo@example.invalid',
  });
  assert.equal(soloDrill.total, 3, 'pinned acc_solo drill-down must still include pre-pin email-only row');
  assert.equal(decodeCursorKind(soloDrill.next_cursor), 'idx');

  // 5) Direct helper checks for updated_seq scoping on v3 events table
  const roDb = new DatabaseSync(ledger.path, { readOnly: true });
  try {
    assert.equal(
      isEmailSharedAcrossMultipleIds(roDb, 'solo@example.invalid', { useIndex: true, maxRevision: pinSnap.revision }),
      false,
      'pinned maxRevision must ignore post-pin conflicting account_id',
    );
    assert.equal(
      isEmailSharedAcrossMultipleIds(roDb, 'solo@example.invalid', { useIndex: true }),
      true,
      'unpinned check must see post-pin conflicting account_id',
    );
    assert.equal(
      hasLegacyEmailOnlyIndexRows(roDb, 'a@example.invalid', pinSnap.revision),
      false,
      'pinned maxUpdatedSeq must ignore post-pin email-only row',
    );
    assert.equal(
      hasLegacyEmailOnlyIndexRows(roDb, 'a@example.invalid'),
      true,
      'unpinned check must see post-pin email-only row',
    );
  } finally {
    roDb.close();
  }
});

test('Pinned stale pagination falls back to _pinned_revs on mid-pin overwrite and post-pin alias binding', async (t) => {
  const dir = makeTempDir('gb-stale-fallback-');
  const ledger = new UsageLedger(dir);
  t.after(async () => {
    await ledger.close(1000);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const now = Math.floor(Date.now() / 1000);
  const prices = { 'gemini-4-neon': makeLongPrice('gemini-4-neon', 3, 15, 0.15) };

  await ledger.save([
    {
      event_key: 'fb_legacy',
      source_id: '',
      db_file: 'alias-fb.db',
      model: 'gemini-4-neon',
      input_tokens: 111,
      output_tokens: 10,
      cached_tokens: 0,
      total_tokens: 121,
      timestamp_seconds: now - 500,
      source_observed_at: 1000,
    },
    {
      event_key: 'fb_2',
      source_id: 's1',
      db_file: 'other.db',
      model: 'gemini-4-neon',
      input_tokens: 222,
      output_tokens: 10,
      cached_tokens: 0,
      total_tokens: 232,
      timestamp_seconds: now - 400,
      source_observed_at: 1000,
    },
    {
      event_key: 'fb_3',
      source_id: 's1',
      db_file: 'other.db',
      model: 'gemini-4-neon',
      input_tokens: 333,
      output_tokens: 10,
      cached_tokens: 0,
      total_tokens: 343,
      timestamp_seconds: now - 300,
      source_observed_at: 1000,
    },
  ], { billingPrices: prices });

  const agg1 = await ledger.aggregate({ prices, accounts: [], now });
  const pin1 = agg1.ledger_snapshot;
  assert.equal(pin1.revision, 3);

  // Post-pin alias binding: canon_fb supersedes fb_legacy (sets events.is_superseded=1 & writes event_alias_sequences)
  await ledger.save([
    {
      event_key: 'canon_fb',
      legacy_event_key: 'fb_legacy',
      source_id: 's_canon',
      db_file: 'alias-fb.db',
      model: 'gemini-4-neon',
      input_tokens: 888,
      output_tokens: 10,
      cached_tokens: 0,
      total_tokens: 898,
      timestamp_seconds: now - 500,
      source_observed_at: 2000,
    },
  ]);

  const aliasPage1 = await ledger.events({ snapshot: pin1, period: 'all', query: '', offset: 0, limit: 2 });
  assert.equal(aliasPage1.total, 3, 'post-pin alias must not hide pre-pin legacy event');
  assert.equal(decodeCursorKind(aliasPage1.next_cursor), 'rev', 'post-pin alias must fall back to _pinned_revs');
  const aliasPage2 = await ledger.events({
    snapshot: pin1,
    period: 'all',
    query: '',
    offset: 2,
    limit: 2,
    cursor: aliasPage1.next_cursor,
  });
  const aliasInputs = [...aliasPage1.rows, ...aliasPage2.rows].map((r) => Number(r.input_tokens)).sort((a, b) => a - b);
  assert.deepEqual(aliasInputs, [111, 222, 333], 'pinned snapshot must return pre-alias legacy row (111, not 888)');

  // Now pin at current revision and perform a mid-pin overwrite of fb_2
  const agg2 = await ledger.aggregate({ prices, accounts: [], now });
  const pin2 = agg2.ledger_snapshot;
  await ledger.save([
    {
      event_key: 'fb_2',
      source_id: 's1',
      db_file: 'other.db',
      model: 'gemini-4-neon',
      input_tokens: 777,
      output_tokens: 10,
      cached_tokens: 0,
      total_tokens: 787,
      timestamp_seconds: now - 400,
      source_observed_at: 3000,
    },
  ]);

  const owPage1 = await ledger.events({ snapshot: pin2, period: 'all', query: '', offset: 0, limit: 2 });
  assert.equal(owPage1.total, 3);
  assert.equal(decodeCursorKind(owPage1.next_cursor), 'rev', 'mid-pin overwrite must fall back to _pinned_revs');
  const owPage2 = await ledger.events({
    snapshot: pin2,
    period: 'all',
    query: '',
    offset: 2,
    limit: 2,
    cursor: owPage1.next_cursor,
  });
  const owInputs = [...owPage1.rows, ...owPage2.rows].map((r) => Number(r.input_tokens)).sort((a, b) => a - b);
  assert.deepEqual(owInputs, [222, 333, 888], 'pinned snapshot must return pre-overwrite fb_2 (222, not 777)');
});
