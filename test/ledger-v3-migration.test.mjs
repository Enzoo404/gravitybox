import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  getV3MigrationPaths,
  migrateLedgerV2ToV3,
  recoverInterruptedV3MigrationIfNeeded,
} from '../dist/usage/ledger-migrate-v3.js';
import { UsageLedger } from '../dist/usage-ledger.js';

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function shaKey(seed) {
  return createHash('sha256').update(String(seed)).digest('hex');
}

/**
 * Builds a realistic v2 SQLite ledger with every table populated:
 * events (with alias_environment_ids, minimal legacy row, superseded row, SSH & local rows),
 * event_index, event_revisions (with pruned high sqlite_sequence), event_aliases + sequences,
 * rate_locks (mix of raw JSON & rate_profiles), rate_changes, snapshot_pins,
 * sync_receipts, sync_receipts_by_env, local_source_receipts, and quota_cycle_snapshots*.
 */
function createRealisticV2Ledger(dbPath, nowSec) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, account_id TEXT, model TEXT NOT NULL, payload TEXT NOT NULL, observed_at REAL NOT NULL DEFAULT 0, created_seq INTEGER NOT NULL DEFAULT 0, updated_seq INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX events_time ON events(timestamp);
      CREATE INDEX events_legacy_key ON events(json_extract(payload,'$.legacy_event_key'));
      CREATE INDEX events_source_gen ON events(json_extract(payload,'$.source_id'), json_extract(payload,'$.generation_index')) WHERE json_extract(payload,'$.source_id') IS NOT NULL;
      CREATE TABLE event_index(
        event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, last_seq INTEGER NOT NULL DEFAULT 0,
        account_id TEXT NOT NULL DEFAULT '', account_email TEXT NOT NULL DEFAULT '', account_email_lower TEXT NOT NULL DEFAULT '',
        account_confidence TEXT NOT NULL DEFAULT 'unknown', env_kind TEXT NOT NULL DEFAULT 'local', env_id TEXT NOT NULL DEFAULT 'local',
        env_label TEXT NOT NULL DEFAULT '', model TEXT NOT NULL, thinking_effort TEXT NOT NULL DEFAULT '',
        input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cached_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0,
        streaming_duration_seconds REAL, ttft_seconds REAL, source_id TEXT NOT NULL DEFAULT '', db_file TEXT NOT NULL DEFAULT '',
        legacy_event_key TEXT NOT NULL DEFAULT '', is_synthetic INTEGER NOT NULL DEFAULT 0,
        trajectory_id TEXT NOT NULL DEFAULT '', generation_index INTEGER, execution TEXT NOT NULL DEFAULT '',
        account_type TEXT NOT NULL DEFAULT 'unknown', timestamp_kind TEXT NOT NULL DEFAULT '',
        turn_index INTEGER, turn_active_seconds REAL, turn_tool_calls INTEGER
      );
      CREATE TABLE event_revisions(seq INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL, timestamp INTEGER NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE rate_profiles(ref TEXT PRIMARY KEY, unit_price TEXT NOT NULL UNIQUE) WITHOUT ROWID;
      CREATE TABLE rate_locks(event_key TEXT PRIMARY KEY, unit_price TEXT NOT NULL, usd REAL NOT NULL) WITHOUT ROWID;
      CREATE TABLE event_aliases(legacy_key TEXT PRIMARY KEY, event_key TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE event_alias_sequences(legacy_key TEXT PRIMARY KEY, created_seq INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
      CREATE TABLE rate_changes(version INTEGER PRIMARY KEY, min_event_seq INTEGER NOT NULL);
      CREATE TABLE snapshot_pins(snapshot_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE ledger_maintenance(key TEXT PRIMARY KEY, last_run INTEGER NOT NULL);
      CREATE TABLE ledger_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE sync_receipts(source_id TEXT PRIMARY KEY, environment_id TEXT NOT NULL DEFAULT 'local', cursor_offset INTEGER NOT NULL DEFAULT 0, step_offset INTEGER NOT NULL DEFAULT 0, last_modified_sec REAL NOT NULL DEFAULT 0, step_count INTEGER NOT NULL DEFAULT 0, committed_at INTEGER NOT NULL DEFAULT 0, incomplete INTEGER NOT NULL DEFAULT 0, unresolved_ts_offset INTEGER NOT NULL DEFAULT -1);
      CREATE TABLE sync_receipts_by_env(environment_id TEXT NOT NULL, source_id TEXT NOT NULL, cursor_offset INTEGER NOT NULL DEFAULT 0, step_offset INTEGER NOT NULL DEFAULT 0, last_modified_sec REAL NOT NULL DEFAULT 0, step_count INTEGER NOT NULL DEFAULT 0, committed_at INTEGER NOT NULL DEFAULT 0, incomplete INTEGER NOT NULL DEFAULT 0, unresolved_ts_offset INTEGER NOT NULL DEFAULT -1, PRIMARY KEY(environment_id, source_id));
      CREATE TABLE local_source_receipts(source_id TEXT PRIMARY KEY, mtime_ms REAL NOT NULL DEFAULT 0, size INTEGER NOT NULL DEFAULT 0, wal_mtime_ms REAL NOT NULL DEFAULT 0, wal_size INTEGER NOT NULL DEFAULT 0, projection_version INTEGER NOT NULL DEFAULT 0, committed_at INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE quota_cycle_snapshots(snapshot_key TEXT PRIMARY KEY, account_id TEXT NOT NULL DEFAULT '', account_email TEXT NOT NULL DEFAULT '', account_email_lower TEXT NOT NULL DEFAULT '', subscription_tier TEXT NOT NULL DEFAULT '', environment_kind TEXT NOT NULL DEFAULT 'local', environment_id TEXT NOT NULL DEFAULT 'local', pool_key TEXT NOT NULL, pool_display_name TEXT NOT NULL DEFAULT '', is_standalone INTEGER NOT NULL DEFAULT 0, included_subfamilies TEXT NOT NULL DEFAULT '[]', excluded_subfamilies TEXT NOT NULL DEFAULT '[]', window_kind TEXT NOT NULL, cycle_start_sec INTEGER NOT NULL, cycle_reset_sec INTEGER NOT NULL, cycle_bucket_sec INTEGER NOT NULL, min_remaining_pct REAL NOT NULL, latest_remaining_pct REAL NOT NULL, max_used_pct REAL NOT NULL, first_observed_at INTEGER NOT NULL, last_observed_at INTEGER NOT NULL, peak_observed_at INTEGER NOT NULL, observation_count INTEGER NOT NULL DEFAULT 1, source TEXT NOT NULL DEFAULT 'live');
      CREATE TABLE quota_cycle_snapshot_observations(snapshot_key TEXT NOT NULL, observed_at INTEGER NOT NULL, remaining_pct REAL NOT NULL, subscription_tier TEXT, environment_kind TEXT, environment_id TEXT, pool_display_name TEXT, is_standalone INTEGER, included_subfamilies TEXT, excluded_subfamilies TEXT, cycle_start_sec INTEGER, cycle_reset_sec INTEGER, has_meta INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(snapshot_key, observed_at));
      CREATE TABLE quota_cycle_snapshot_legacy_bounds(snapshot_key TEXT PRIMARY KEY, legacy_first_observed_at INTEGER NOT NULL, legacy_last_observed_at INTEGER NOT NULL);
    `);

    const kLocal = shaKey('v2-local-1');
    const kSsh = shaKey('v2-ssh-1');
    const kSuperseded = shaKey('v2-old-superseded');
    const kMinimal = shaKey('v2-minimal-legacy');

    const evLocal = {
      event_key: kLocal,
      source_id: shaKey('src-local'),
      source_observed_at: nowSec - 100,
      generation_index: 2,
      legacy_event_key: kSuperseded,
      account_id: 'acc-1',
      account_email: 'Alice@Example.Invalid',
      account_confidence: 'observed',
      account_type: 'consumer',
      trajectory_id: 'traj-local-1',
      execution: 'exec-local-1',
      model: 'gemini-3.1-pro',
      thinking_effort: 'high',
      input_tokens: 1000,
      output_tokens: 400,
      cached_tokens: 200,
      cache_write_tokens: 50,
      total_tokens: 1650,
      timestamp_seconds: nowSec - 300,
      timestamp_kind: 'start',
      streaming_duration_seconds: 3.5,
      ttft_seconds: 0.45,
      turn_index: 2,
      turn_active_seconds: 6.2,
      turn_tool_calls: 3,
      db_file: '11111111-1111-4111-8111-111111111111.db',
      ingested_at: '2026-12-01T00:00:00.000Z',
    };
    const evSsh = {
      event_key: kSsh,
      source_id: shaKey('src-ssh'),
      source_observed_at: nowSec - 50,
      generation_index: 0,
      account_id: 'acc-2',
      account_email: 'bob@example.invalid',
      account_confidence: 'observed',
      account_type: 'enterprise_vertex',
      environment_kind: 'ssh',
      environment_id: 'ssh:gpu-box',
      environment_label: 'gpu-box',
      alias_environment_ids: ['ssh:gpu-box-alt', 'ssh:gpu-box-mirror'],
      trajectory_id: 'traj-ssh-1',
      execution: 'exec-ssh-1',
      model: 'claude-sonnet-4-6',
      thinking_effort: 'xhigh',
      input_tokens: 2000,
      output_tokens: 800,
      cached_tokens: 500,
      total_tokens: 3300,
      timestamp_seconds: nowSec - 120,
      db_file: 'ssh_remote.db',
    };
    const evSuperseded = {
      event_key: kSuperseded,
      model: 'gemini-3.1-pro',
      input_tokens: 1000,
      output_tokens: 400,
      cached_tokens: 200,
      total_tokens: 1600,
      timestamp_seconds: nowSec - 300,
    };

    const insEv = db.prepare(
      'INSERT INTO events(event_key,timestamp,account_id,model,payload,observed_at,created_seq,updated_seq) VALUES(?,?,?,?,?,?,?,?)',
    );
    insEv.run(
      kLocal,
      evLocal.timestamp_seconds,
      evLocal.account_id,
      evLocal.model,
      JSON.stringify(evLocal),
      nowSec - 90,
      10,
      12,
    );
    insEv.run(kSsh, evSsh.timestamp_seconds, evSsh.account_id, evSsh.model, JSON.stringify(evSsh), nowSec - 50, 11, 15);
    insEv.run(
      kSuperseded,
      evSuperseded.timestamp_seconds,
      null,
      evSuperseded.model,
      JSON.stringify(evSuperseded),
      nowSec - 400,
      1,
      1,
    );
    // Minimal payload missing event_key/model (relies on table columns)
    insEv.run(
      kMinimal,
      nowSec - 600,
      null,
      'gemini-2.5-flash',
      JSON.stringify({
        input_tokens: 10,
        output_tokens: 5,
        cached_tokens: 0,
        total_tokens: 15,
        timestamp_seconds: nowSec - 600,
      }),
      0,
      2,
      2,
    );

    db.prepare('INSERT INTO event_revisions(seq,event_key,timestamp,payload) VALUES(?,?,?,?)').run(
      15,
      kSsh,
      evSsh.timestamp_seconds,
      JSON.stringify(evSsh),
    );
    // Simulate higher sqlite_sequence watermark after earlier prune
    db.prepare("UPDATE sqlite_sequence SET seq = 42 WHERE name = 'event_revisions'").run();

    db.prepare('INSERT INTO event_aliases(legacy_key,event_key) VALUES(?,?)').run(kSuperseded, kLocal);
    db.prepare('INSERT INTO event_alias_sequences(legacy_key,created_seq) VALUES(?,?)').run(kSuperseded, 12);

    const priceJson = JSON.stringify({ model: 'gemini-3.1-pro', input: 2, output: 12, cached: 0.2, cacheWrite: 2.5 });
    db.prepare('INSERT INTO rate_profiles(ref,unit_price) VALUES(?,?)').run('@1', priceJson);
    db.prepare('INSERT INTO rate_locks(event_key,unit_price,usd) VALUES(?,?,?)').run(kLocal, '@1', 0.006965);
    db.prepare('INSERT INTO rate_locks(event_key,unit_price,usd) VALUES(?,?,?)').run(
      kSsh,
      JSON.stringify({ model: 'claude-sonnet-4-6', input: 3, output: 15, cached: 0.3 }),
      0.01815,
    );
    // Unmatched historical receipt lock
    db.prepare('INSERT INTO rate_locks(event_key,unit_price,usd) VALUES(?,?,?)').run(
      shaKey('orphan-receipt'),
      '@1',
      0.12,
    );

    db.prepare('INSERT INTO rate_changes(version,min_event_seq) VALUES(?,?)').run(1, 0);
    db.prepare('INSERT INTO ledger_meta(key,value) VALUES(?,?)').run('ledger_instance_id', 'inst-v2-fixture-001');
    db.prepare('INSERT INTO ledger_meta(key,value) VALUES(?,?)').run('storage_compaction_v', '1');
    db.prepare('INSERT INTO ledger_meta(key,value) VALUES(?,?)').run('event_index_rev', '15');

    db.prepare('INSERT INTO sync_receipts VALUES(?,?,?,?,?,?,?,?,?)').run(
      'remote-src-1',
      'ssh:gpu-box',
      100,
      12,
      nowSec - 10,
      12,
      nowSec - 5,
      1,
      4,
    );
    db.prepare('INSERT INTO sync_receipts_by_env VALUES(?,?,?,?,?,?,?,?,?)').run(
      'ssh:gpu-box',
      'remote-src-1',
      100,
      12,
      nowSec - 10,
      12,
      nowSec - 5,
      1,
      4,
    );
    db.prepare('INSERT INTO local_source_receipts VALUES(?,?,?,?,?,?,?)').run(
      '11111111-1111-4111-8111-111111111111.db',
      1700000000,
      4096,
      1700000001,
      512,
      3,
      nowSec - 5,
    );

    db.prepare('INSERT INTO quota_cycle_snapshots VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
      'snap-key-1',
      'acc-1',
      'Alice@Example.Invalid',
      'alice@example.invalid',
      'PRO',
      'local',
      'local',
      'pool-gemini',
      'Gemini Pro',
      0,
      '["pro"]',
      '[]',
      '5h',
      nowSec - 3600,
      nowSec + 14400,
      18000,
      40,
      45,
      60,
      nowSec - 3000,
      nowSec - 60,
      nowSec - 1200,
      3,
      'live',
    );
    db.prepare('INSERT INTO quota_cycle_snapshot_observations VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
      'snap-key-1',
      nowSec - 1200,
      40,
      'PRO',
      'local',
      'local',
      'Gemini Pro',
      0,
      '["pro"]',
      '[]',
      nowSec - 3600,
      nowSec + 14400,
      1,
    );
    db.prepare('INSERT INTO quota_cycle_snapshot_legacy_bounds VALUES(?,?,?)').run(
      'snap-key-1',
      nowSec - 3000,
      nowSec - 60,
    );

    db.exec('PRAGMA user_version = 2; PRAGMA wal_checkpoint(TRUNCATE);');
    return { kLocal, kSsh, kSuperseded, kMinimal };
  } finally {
    db.close();
  }
}

test('v2 -> v3: frozen v2 read-only calls never mutate DB; first RW op atomically migrates to v3 with 100% parity & deletes temp backup', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gb-v3-mig-happy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const nowSec = Math.floor(Date.now() / 1000) - 60;
  const dbPath = join(dir, 'usage-ledger-v2.sqlite');
  const keys = createRealisticV2Ledger(dbPath, nowSec);
  const v2HashBefore = sha256File(dbPath);
  const v2SizeBefore = statSync(dbPath).size;

  // 1) Read-only calls on frozen v2 DB MUST succeed losslessly WITHOUT changing user_version or file bytes
  const roLedger = new UsageLedger(dir);
  t.after(() => roLedger.close(1000));
  assert.equal(await roLedger.count(), 3, '3 active events (1 superseded excluded)');
  const stateRo = await roLedger.ledgerState();
  assert.equal(stateRo.exists, true);
  assert.equal(stateRo.instanceId, 'inst-v2-fixture-001');
  assert.equal(stateRo.maxSeq, 15);
  assert.equal(stateRo.eventsCount, 4);
  const locksRo = await roLedger.locks();
  assert.equal(Object.keys(locksRo).length, 3);
  const receiptsRo = await roLedger.receipts({ scopedByEnvironment: true });
  assert.equal(receiptsRo['remote-src-1']?.incomplete, true);
  assert.equal(receiptsRo['remote-src-1']?.unresolved_ts_offset, 4);
  const insightsRo = await roLedger.queryInsights({ range: 'all', nowMs: (nowSec + 60) * 1000 });
  assert.equal(insightsRo.meta.total_requests, 3);
  await roLedger.close(1000);

  // Confirm frozen v2 file stayed strictly untouched
  assert.equal(statSync(dbPath).size, v2SizeBefore);
  assert.equal(sha256File(dbPath), v2HashBefore);
  {
    const checkV2 = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(Number(checkV2.prepare('PRAGMA user_version').get().user_version), 2);
    } finally {
      checkV2.close();
    }
  }

  // 2) aggregate() stays on v2 without triggering irreversible v2 -> v3 migration (rollback safety)
  const rwLedger = new UsageLedger(dir);
  t.after(() => rwLedger.close(1000));
  const agg = await rwLedger.aggregate({ prices: {}, accounts: [], now: nowSec + 60 });
  assert.equal(agg.all_time.totals.request_count, 3);
  assert.equal(agg.all_time.totals.total_tokens, 1650 + 3300 + 15);
  assert.equal(agg.historical_amount_receipts?.unmatchedCount, 1);
  {
    const checkStillV2 = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(
        Number(checkStillV2.prepare('PRAGMA user_version').get().user_version),
        2,
        'aggregate() must keep v2 untouched so rollback to v1.4.2 remains readable',
      );
    } finally {
      checkStillV2.close();
    }
  }

  // 3) First real write op (saveLocks) triggers seamless atomic v2 -> v3 upgrade before prune runs
  await rwLedger.saveLocks({});

  // Temporary v2 backup, stage file, and swap journal must be cleaned up immediately after verification
  const { stagePath, backupPath, journalPath } = getV3MigrationPaths(dbPath);
  assert.equal(existsSync(stagePath), false, 'stage temp file removed');
  assert.equal(existsSync(backupPath), false, 'temporary v2 backup deleted immediately after reopen verification');
  assert.equal(existsSync(journalPath), false, 'swap journal deleted');

  // Inspect migrated v3 schema, triggers, extra_json, sqlite_sequence, and dropped event_index
  const loadedEvents = await rwLedger.load();
  const sshLoaded = loadedEvents.find((e) => e.event_key === keys.kSsh);
  assert.deepEqual(
    sshLoaded?.alias_environment_ids,
    ['ssh:gpu-box-alt', 'ssh:gpu-box-mirror'],
    'extra_json preserves alias_environment_ids losslessly',
  );
  const localLoaded = loadedEvents.find((e) => e.event_key === keys.kLocal);
  assert.equal(localLoaded?.turn_index, 2);
  assert.equal(localLoaded?.turn_tool_calls, 3);
  assert.equal(localLoaded?.source_observed_at, nowSec - 90);

  // Insights & pagination parity after migration
  const insightsAfter = await rwLedger.queryInsights({ range: 'all', nowMs: (nowSec + 60) * 1000 });
  assert.equal(insightsAfter.meta.total_requests, insightsRo.meta.total_requests);
  assert.equal(insightsAfter.meta.total_tokens, insightsRo.meta.total_tokens);

  const aggV3 = await rwLedger.aggregate({ prices: {}, accounts: [], now: nowSec + 60 });
  const page = await rwLedger.events({ snapshot: aggV3.ledger_snapshot, period: 'all', query: '', offset: 0, limit: 10 });
  assert.equal(page.total, 3);
  assert.equal(page.rows.length, 3);

  // Immediately after v2 -> v3 migration (before prune maintenance deletes superseded dead rows), verify is_superseded=1
  {
    const checkMid = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const supersededFlag = Number(
        checkMid.prepare('SELECT is_superseded FROM events WHERE event_key=?').get(keys.kSuperseded).is_superseded,
      );
      assert.equal(
        supersededFlag,
        1,
        'superseded legacy event must carry is_superseded=1 right after v2 -> v3 migration',
      );
    } finally {
      checkMid.close();
    }
  }

  // Append a new event in v3 -> verify AUTOINCREMENT seq > 42 (preserved sqlite_sequence watermark!)
  await rwLedger.save([
    {
      event_key: shaKey('v3-post-mig-new'),
      source_id: shaKey('src-new'),
      db_file: 'post-mig-new.db',
      model: 'gemini-3.1-pro',
      input_tokens: 50,
      output_tokens: 10,
      cached_tokens: 0,
      total_tokens: 60,
      timestamp_seconds: nowSec - 10,
    },
  ]);
  await rwLedger.close(1000);

  const checkV3 = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(Number(checkV3.prepare('PRAGMA user_version').get().user_version), 3);
    assert.equal(
      Boolean(checkV3.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='event_index'").get()?.ok),
      false,
      'event_index table must be eliminated in v3',
    );
    const maxRevSeq = Number(checkV3.prepare('SELECT MAX(seq) AS n FROM event_revisions').get().n);
    assert.ok(maxRevSeq >= 43, `AUTOINCREMENT sqlite_sequence must stay strictly monotonic (>42), got ${maxRevSeq}`);
    const metaKeys = checkV3
      .prepare('SELECT key FROM ledger_meta')
      .all()
      .map((r) => String(r.key));
    assert.equal(
      metaKeys.some((k) => k.startsWith('event_index_')),
      false,
      'obsolete event_index_* meta keys stripped',
    );
    assert.equal(
      checkV3.prepare("SELECT value FROM ledger_meta WHERE key='ledger_instance_id'").get().value,
      'inst-v2-fixture-001',
    );
  } finally {
    checkV3.close();
  }
});

test('v2 -> v3 fault injection: disk headroom, stage crash, parity tamper, mid-swap crash recovery, and post-swap corruption rollback', (t) => {
  const nowSec = Math.floor(Date.now() / 1000) - 60;

  // 1) Insufficient disk space headroom -> aborts cleanly before touching v2
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-fault-disk-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    createRealisticV2Ledger(dbPath, nowSec);
    const hashBefore = sha256File(dbPath);
    assert.throws(
      () => migrateLedgerV2ToV3(dbPath, { minFreeBytesOverride: Number.MAX_SAFE_INTEGER }),
      /Insufficient disk space/,
    );
    assert.equal(sha256File(dbPath), hashBefore);
    assert.equal(existsSync(getV3MigrationPaths(dbPath).stagePath), false);
  }

  // 2) Crash during stage build -> original v2 byte-for-byte untouched & stage cleaned
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-fault-stage-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    createRealisticV2Ledger(dbPath, nowSec);
    const hashBefore = sha256File(dbPath);
    assert.throws(
      () =>
        migrateLedgerV2ToV3(dbPath, {
          hooks: {
            afterStageBuild: () => {
              throw new Error('SIMULATED_STAGE_BUILD_CRASH');
            },
          },
        }),
      /SIMULATED_STAGE_BUILD_CRASH/,
    );
    assert.equal(sha256File(dbPath), hashBefore);
    assert.equal(existsSync(getV3MigrationPaths(dbPath).stagePath), false);
  }

  // 3) Parity tamper detected in stage DB -> aborts before swap, original v2 untouched
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-fault-parity-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    createRealisticV2Ledger(dbPath, nowSec);
    const hashBefore = sha256File(dbPath);
    assert.throws(
      () =>
        migrateLedgerV2ToV3(dbPath, {
          hooks: {
            afterStageBuild: (stagePath) => {
              const tamper = new DatabaseSync(stagePath);
              try {
                tamper.exec(
                  'UPDATE events SET input_tokens = input_tokens + 1 WHERE event_key = (SELECT event_key FROM events WHERE is_superseded = 0 LIMIT 1)',
                );
              } finally {
                tamper.close();
              }
            },
          },
        }),
      /parity mismatch/,
    );
    assert.equal(sha256File(dbPath), hashBefore);
    assert.equal(existsSync(getV3MigrationPaths(dbPath).stagePath), false);
  }

  // 4) Crash mid-swap (after renaming dbPath -> backupPath, before stagePath -> dbPath) -> startup recovery self-heals!
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-fault-midswap-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    createRealisticV2Ledger(dbPath, nowSec);
    const paths = getV3MigrationPaths(dbPath);

    // Simulate hard crash right after moving original -> backup (leaving journal + verified stage + backup on disk)
    const dir2 = join(dir, 'sub');
    mkdirSync(dir2, { recursive: true });
    const dbPath2 = join(dir2, 'usage-ledger-v2.sqlite');
    createRealisticV2Ledger(dbPath2, nowSec);
    const paths2 = getV3MigrationPaths(dbPath2);
    // Run migration to produce a verified stage, copy stage out before hook fails, then simulate crash state
    let savedStageBytes = null;
    assert.throws(
      () =>
        migrateLedgerV2ToV3(dbPath2, {
          hooks: {
            afterBackupRenameBeforeStageSwap: ({ stagePath }) => {
              savedStageBytes = readFileSync(stagePath);
              throw new Error('SIMULATED_MID_SWAP_CRASH');
            },
          },
        }),
      /SIMULATED_MID_SWAP_CRASH/,
    );
    // The catch block already restored v2 automatically! Verify v2 is intact.
    {
      const check = new DatabaseSync(dbPath2, { readOnly: true });
      try {
        assert.equal(Number(check.prepare('PRAGMA user_version').get().user_version), 2);
      } finally {
        check.close();
      }
    }
    // Now explicitly simulate a sudden SIGKILL leaving journal + backup + verified stage with dbPath missing
    writeFileSync(paths.stagePath, savedStageBytes);
    writeFileSync(paths.backupPath, readFileSync(dbPath));
    rmSync(dbPath);
    writeFileSync(
      paths.journalPath,
      JSON.stringify({ backupPath: paths.backupPath, stagePath: paths.stagePath, createdAt: Date.now() }),
    );

    const recovered = recoverInterruptedV3MigrationIfNeeded(dbPath);
    assert.equal(recovered, true, 'recovery must detect journal and heal missing primary db');
    assert.equal(existsSync(dbPath), true);
    assert.equal(existsSync(paths.backupPath), false);
    assert.equal(existsSync(paths.stagePath), false);
    assert.equal(existsSync(paths.journalPath), false);
    assert.equal(existsSync(paths2.journalPath), false);
    const verify = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(Number(verify.prepare('PRAGMA user_version').get().user_version), 3);
      assert.equal(Number(verify.prepare('SELECT COUNT(*) AS n FROM events WHERE is_superseded = 0').get().n), 3);
    } finally {
      verify.close();
    }
  }

  // 5) Post-swap reopen verification catches corrupted live DB -> rolls back atomically to untouched v2 backup
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-fault-reopen-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    createRealisticV2Ledger(dbPath, nowSec);
    const hashBefore = sha256File(dbPath);
    assert.throws(() =>
      migrateLedgerV2ToV3(dbPath, {
        hooks: {
          afterSwapBeforeReopenVerify: ({ dbPath: live }) => {
            writeFileSync(live, 'CORRUPTED_AFTER_SWAP');
          },
        },
      }),
    );
    assert.equal(sha256File(dbPath), hashBefore, 'must restore exact original v2 file on post-swap corruption');
    const paths = getV3MigrationPaths(dbPath);
    assert.equal(existsSync(paths.backupPath), false);
    assert.equal(existsSync(paths.stagePath), false);
    assert.equal(existsSync(paths.journalPath), false);
  }
});

test('v2 -> v3 audit regressions (#1-#6): business digest, recovery rollback, pending-update deferral, cold-start gap, leaseless read isolation, stale journal & inline alias sequences', async (t) => {
  const nowSec = Math.floor(Date.now() / 1000) - 60;

  // #1A: Recovery with structurally valid v3 missing rows MUST roll back to intact v2 backup instead of deleting backup
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-reg1a-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    createRealisticV2Ledger(dbPath, nowSec);
    const v2Hash = sha256File(dbPath);
    const paths = getV3MigrationPaths(dbPath);

    let truncatedStageBytes = null;
    assert.throws(() =>
      migrateLedgerV2ToV3(dbPath, {
        hooks: {
          afterSwapBeforeReopenVerify: ({ dbPath: live }) => {
            const db = new DatabaseSync(live);
            try {
              db.exec('DELETE FROM events;');
            } finally {
              db.close();
            }
            truncatedStageBytes = readFileSync(live);
            throw new Error('SIMULATE_CRASH_WITH_EMPTY_V3');
          },
        },
      }),
    );

    // Construct post-swap crash state: live dbPath is structurally valid v3 with 0 rows, v2 backup & journal remain
    writeFileSync(paths.backupPath, readFileSync(dbPath));
    writeFileSync(dbPath, truncatedStageBytes);
    writeFileSync(
      paths.journalPath,
      JSON.stringify({ version: 2, dbPath, backupPath: paths.backupPath, stagePath: paths.stagePath, createdAt: Date.now() }),
    );

    const recovered = recoverInterruptedV3MigrationIfNeeded(dbPath);
    assert.equal(recovered, true);
    assert.equal(sha256File(dbPath), v2Hash, 'truncated v3 must roll back to intact original v2');
    assert.equal(existsSync(paths.journalPath), false);
  }

  // #1B: Equal-total account_id swap or receipt mutation MUST fail parity check
  for (const [label, sql] of [
    ['account_id swap', "UPDATE events SET account_id = 'acc-tampered' WHERE account_id = 'acc-1'"],
    ['receipt tamper', "UPDATE sync_receipts SET step_offset = step_offset + 7 WHERE source_id = 'remote-src-1'"],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-reg1b-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    createRealisticV2Ledger(dbPath, nowSec);
    const v2Hash = sha256File(dbPath);
    assert.throws(
      () =>
        migrateLedgerV2ToV3(dbPath, {
          hooks: {
            afterStageBuild: (stagePath) => {
              const db = new DatabaseSync(stagePath);
              try {
                db.exec(sql);
              } finally {
                db.close();
              }
            },
          },
        }),
      /businessDigest/,
      `${label} must be caught by businessDigest parity check`,
    );
    assert.equal(sha256File(dbPath), v2Hash);
  }

  // #2: Unconfirmed macOS/Windows update transaction defers irreversible v2 -> v3 migration until confirmed
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-reg2-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    createRealisticV2Ledger(dbPath, nowSec);
    const pendingFile = join(dir, 'update-pending.json');
    writeFileSync(pendingFile, JSON.stringify({ fromVersion: '1.4.2', toVersion: '1.4.3', startedAtSecs: nowSec }));

    const ledger = new UsageLedger(dir);
    t.after(() => ledger.close(1000));
    await assert.rejects(
      () =>
        ledger.save([
          {
            event_key: shaKey('reg2-deferred-save'),
            source_id: shaKey('src-reg2'),
            db_file: 'reg2.db',
            model: 'gemini-3.1-pro',
            input_tokens: 10,
            output_tokens: 5,
            cached_tokens: 0,
            total_tokens: 15,
            timestamp_seconds: nowSec,
          },
        ]),
      /LEDGER_V3_MIGRATION_DEFERRED_UPDATE_PENDING/,
    );
    {
      const chk = new DatabaseSync(dbPath, { readOnly: true });
      try {
        assert.equal(Number(chk.prepare('PRAGMA user_version').get().user_version), 2);
      } finally {
        chk.close();
      }
    }
    rmSync(pendingFile);
    await ledger.save([
      {
        event_key: shaKey('reg2-confirmed-save'),
        source_id: shaKey('src-reg2'),
        db_file: 'reg2.db',
        model: 'gemini-3.1-pro',
        input_tokens: 10,
        output_tokens: 5,
        cached_tokens: 0,
        total_tokens: 15,
        timestamp_seconds: nowSec,
      },
    ]);
    await ledger.close(1000);
    {
      const chk = new DatabaseSync(dbPath, { readOnly: true });
      try {
        assert.equal(Number(chk.prepare('PRAGMA user_version').get().user_version), 3);
      } finally {
        chk.close();
      }
    }
  }

  // #3: Cold-start public APIs (load/count/ledgerState/loadQuotaCycleSnapshots) must recover instead of short-circuiting empty
  for (const mode of ['load', 'count', 'ledgerState', 'quota']) {
    const dir = mkdtempSync(join(tmpdir(), `gb-v3-reg3-${mode}-`));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    const keys = createRealisticV2Ledger(dbPath, nowSec);
    // Remove synthetic minimal-payload row without event_key/model so v2 handleLoadOp validates cleanly
    const prep = new DatabaseSync(dbPath);
    try {
      prep.prepare('DELETE FROM events WHERE event_key = ?').run(keys.kMinimal);
      prep.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } finally {
      prep.close();
    }
    const paths = getV3MigrationPaths(dbPath);
    writeFileSync(paths.backupPath, readFileSync(dbPath));
    rmSync(dbPath);
    writeFileSync(
      paths.journalPath,
      JSON.stringify({ version: 2, dbPath, backupPath: paths.backupPath, stagePath: paths.stagePath, createdAt: Date.now() }),
    );

    const cold = new UsageLedger(dir);
    t.after(() => cold.close(1000));
    if (mode === 'load') {
      const evs = await cold.load();
      assert.equal(evs.length, 2, 'cold load must recover from swap gap');
    } else if (mode === 'count') {
      assert.equal(await cold.count(), 2, 'cold count must recover from swap gap');
    } else if (mode === 'ledgerState') {
      const st = await cold.ledgerState();
      assert.equal(st.exists, true, 'cold ledgerState must recover from swap gap');
      assert.equal(st.eventsCount, 3);
    } else {
      const snaps = await cold.loadQuotaCycleSnapshots();
      assert.equal(snaps.length, 1, 'cold loadQuotaCycleSnapshots must recover from swap gap');
    }
    await cold.close(1000);
  }

  // #4: Leaseless read (load) MUST NOT delete an in-flight `.v3-stage.tmp` owned by a concurrent writer
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-reg4-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    const keys = createRealisticV2Ledger(dbPath, nowSec);
    const prep = new DatabaseSync(dbPath);
    try {
      prep.prepare('DELETE FROM events WHERE event_key = ?').run(keys.kMinimal);
      prep.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } finally {
      prep.close();
    }
    const paths = getV3MigrationPaths(dbPath);
    writeFileSync(paths.stagePath, 'IN_FLIGHT_STAGE_MARKER');

    const reader = new UsageLedger(dir);
    t.after(() => reader.close(1000));
    const events = await reader.load();
    assert.equal(events.length, 2);
    assert.equal(existsSync(paths.stagePath), true, 'leaseless load must not remove active stage file');
    await reader.close(1000);
  }

  // #5: Stale journal pointing to another directory MUST NOT delete or rename files in that external directory
  {
    const extDir = mkdtempSync(join(tmpdir(), 'gb-v3-reg5-ext-'));
    const curDir = mkdtempSync(join(tmpdir(), 'gb-v3-reg5-cur-'));
    t.after(() => {
      rmSync(extDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      rmSync(curDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });
    const extBackup = join(extDir, 'usage-ledger-v2.sqlite.v2-pre-v3.bak');
    const extStage = join(extDir, 'usage-ledger-v2.sqlite.v3-stage.tmp');
    writeFileSync(extBackup, 'EXTERNAL_BACKUP_MUST_SURVIVE');
    writeFileSync(extStage, 'EXTERNAL_STAGE_MUST_SURVIVE');

    const dbPath = join(curDir, 'usage-ledger-v2.sqlite');
    createRealisticV2Ledger(dbPath, nowSec);
    const paths = getV3MigrationPaths(dbPath);
    writeFileSync(
      paths.journalPath,
      JSON.stringify({ backupPath: extBackup, stagePath: extStage, createdAt: Date.now() }),
    );

    recoverInterruptedV3MigrationIfNeeded(dbPath);
    assert.equal(existsSync(extBackup), true, 'external backup path in stale journal must never be deleted');
    assert.equal(existsSync(extStage), true, 'external stage path in stale journal must never be deleted');
  }

  // #6: Legacy v2 DB with inline event_aliases.created_seq and no event_alias_sequences table migrates cleanly
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-reg6-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    createRealisticV2Ledger(dbPath, nowSec);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        DROP TABLE event_alias_sequences;
        DROP TABLE event_aliases;
        CREATE TABLE event_aliases(legacy_key TEXT PRIMARY KEY, event_key TEXT NOT NULL, created_seq INTEGER NOT NULL DEFAULT 0);
        INSERT INTO event_aliases(legacy_key, event_key, created_seq) VALUES('${shaKey('v2-old-superseded')}', '${shaKey('v2-local-1')}', 7);
      `);
    } finally {
      db.close();
    }

    const res = migrateLedgerV2ToV3(dbPath);
    assert.equal(res.migrated, true);
    const chk = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(Number(chk.prepare('PRAGMA user_version').get().user_version), 3);
      assert.equal(Number(chk.prepare('SELECT COUNT(*) AS n FROM event_alias_sequences').get().n), 1);
    } finally {
      chk.close();
    }
  }
});

test('P0-1/P0-2/P0-3/P2-5 regressions: whitespace email/id parity, self-alias cleanup, WAL busy abort without unlinking -wal, and deferred save resilience', async (t) => {
  const nowSec = Math.floor(Date.now() / 1000) - 60;

  // 1) P0-2 + P2-5: Untrimmed account_email/account_id + self-alias (k, k) + extra_json __proto__/column overwrite protection
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-p02-trim-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    createRealisticV2Ledger(dbPath, nowSec);
    const db = new DatabaseSync(dbPath);
    try {
      const k = shaKey('v2-trim-and-self-alias');
      const payload = JSON.stringify({
        event_key: k,
        timestamp_seconds: nowSec - 5,
        account_id: '  acc-space  ',
        account_email: '  TrimUser@Example.COM  ',
        model: 'Gemini 4 Neon',
        input_tokens: 100,
        output_tokens: 50,
        cached_tokens: 0,
        cache_write_tokens: -5,
        total_tokens: 150,
        db_file: 'trim.db',
      });
      db.prepare('INSERT INTO events(event_key, timestamp, account_id, model, payload) VALUES(?, ?, ?, ?, ?)').run(
        k,
        nowSec - 5,
        '  acc-space  ',
        'Gemini 4 Neon',
        payload,
      );
      // Insert self-alias (k, k)
      db.prepare('INSERT INTO event_aliases(legacy_key, event_key) VALUES(?, ?)').run(k, k);
    } finally {
      db.close();
    }

    const res = migrateLedgerV2ToV3(dbPath);
    assert.equal(res.migrated, true, 'v2 with untrimmed account_email/id & self-alias must migrate without digest mismatch');
    const chk = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const k = shaKey('v2-trim-and-self-alias');
      const row = chk.prepare('SELECT account_id, account_email_lower, cache_write_tokens FROM events WHERE event_key = ?').get(k);
      assert.equal(row.account_id, 'acc-space');
      assert.equal(row.account_email_lower, 'trimuser@example.com');
      assert.equal(row.cache_write_tokens, 0);
      const selfAliasCnt = chk.prepare('SELECT COUNT(*) AS n FROM event_aliases WHERE legacy_key = event_key').get().n;
      assert.equal(Number(selfAliasCnt), 0, 'self-alias (k, k) must be dropped on migration');
    } finally {
      chk.close();
    }
  }

  // 2) P0-1: Concurrent WAL reader holding read snapshot -> migration MUST abort safely without unlinking non-empty -wal
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-p01-wal-busy-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    createRealisticV2Ledger(dbPath, nowSec);

    const reader = new DatabaseSync(dbPath, { readOnly: true });
    let writer = null;
    try {
      // Open a read transaction so SQLite WAL cannot be truncated past the reader's snapshot
      reader.exec('BEGIN DEFERRED; SELECT COUNT(*) FROM events;');
      writer = new DatabaseSync(dbPath);
      writer.exec('PRAGMA journal_mode=WAL;');
      const walKey = shaKey('v2-wal-only-row');
      writer
        .prepare('INSERT INTO events(event_key, timestamp, account_id, model, payload) VALUES(?, ?, ?, ?, ?)')
        .run(
          walKey,
          nowSec,
          'acc-wal',
          'Gemini 4 Neon',
          JSON.stringify({ event_key: walKey, timestamp_seconds: nowSec, model: 'Gemini 4 Neon', input_tokens: 42, output_tokens: 8, cached_tokens: 0, total_tokens: 50 }),
        );
      writer.close();
      writer = null;

      assert.throws(() => migrateLedgerV2ToV3(dbPath), /WAL_BUSY|WAL_NONEMPTY/);
      assert.equal(existsSync(`${dbPath}-wal`), true, 'non-empty -wal MUST be preserved when checkpoint is busy');
    } finally {
      try { writer?.close(); } catch {}
      try { reader.exec('ROLLBACK;'); } catch {}
      try { reader.close(); } catch {}
    }

    // After reader releases snapshot, retry migration succeeds with the WAL-only row 100% preserved
    const retried = migrateLedgerV2ToV3(dbPath);
    assert.equal(retried.migrated, true);
    const verify = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const hit = verify.prepare('SELECT total_tokens FROM events WHERE event_key = ?').get(shaKey('v2-wal-only-row'));
      assert.equal(Number(hit?.total_tokens), 50, 'WAL-only committed row must survive busy abort and subsequent migration');
    } finally {
      verify.close();
    }
  }

  // 3) P0-3: saveUsageLedger hitting LEDGER_V3_MIGRATION_DEFERRED_UPDATE_PENDING must NOT latch ledgerUnavailable
  {
    const { saveUsageLedger } = await import('../dist/usage/manager-ledger-sync.js');
    let saveCalls = 0;
    const host = {
      usageLedgerDirty: true,
      pendingLocalSourceReceipts: new Map(),
      committedArchivedFileStamp: null,
      ledgerUnavailable: false,
      archivedUnavailable: false,
      pendingLedgerEvents: new Map([
        ['k1', { event_key: 'k1', timestamp_seconds: nowSec, model: 'Gemini 4 Neon', input_tokens: 10, output_tokens: 5, cached_tokens: 0, total_tokens: 15 }],
      ]),
      storageWarnings: new Set(),
      rateLocksUnavailable: true,
      rateLocksLoaded: false,
      largeLedger: false,
      committedLocalSourceReceipts: new Map(),
      runSerializedLedgerSave: async (fn) => fn(),
      loadRateLocks: async () => {},
      getBillingPricingTable: async () => undefined,
      readCurrentLedgerFileIdentity: async () => null,
      ledger: {
        save: async () => {
          saveCalls += 1;
          if (saveCalls === 1) throw new Error('LEDGER_V3_MIGRATION_DEFERRED_UPDATE_PENDING');
          return { saved: 1 };
        },
        ledgerState: async () => ({ instanceId: 'id-1', maxSeq: 1, rateRevision: 0, eventsCount: 1 }),
      },
    };
    await saveUsageLedger(host);
    assert.equal(host.ledgerUnavailable, false, 'deferred v3 migration must never latch ledgerUnavailable = true');
    assert.equal(host.usageLedgerDirty, true, 'dirty flag must remain true for retry after update confirmation');
    assert.equal(host.storageWarnings.size, 0, 'deferred migration must not emit corrupt storage warning');
    assert.equal(host.pendingLedgerEvents.size, 1, 'pending events must remain queued');

    // Once update receipt clears, next save commits normally
    await saveUsageLedger(host);
    assert.equal(saveCalls, 2);
    assert.equal(host.pendingLedgerEvents.size, 0);
    assert.equal(host.usageLedgerDirty, false);
  }
});
