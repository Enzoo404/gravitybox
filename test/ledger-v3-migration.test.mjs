import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  getV3MigrationPaths,
  hasPendingV3MigrationArtifacts,
  migrateLedgerV2ToV3,
  recoverInterruptedV3MigrationIfNeeded,
} from '../dist/usage/ledger-migrate-v3.js';
import { copyV2DataIntoV3Stage } from '../dist/usage/ledger-migrate-v3-copy.js';
import {
  captureParityFingerprint,
  diffParityFingerprints,
  hasPendingAppUpdateTransaction,
  isValidParityFingerprint,
  validateV2SourceForMigration,
} from '../dist/usage/ledger-migrate-v3-verify.js';
import { createV3BaseTables, normalizeV2EventRowForV3 } from '../dist/usage/ledger-schema-v3.js';
import { UsageLedger } from '../dist/usage-ledger.js';
import { computeSummaryDiskFingerprint } from '../dist/usage/summary-disk-fingerprint.js';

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
  let roLedger = null;
  let rwLedger = null;
  t.after(async () => {
    if (rwLedger) await rwLedger.close(1000);
    if (roLedger) await roLedger.close(1000);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const nowSec = Math.floor(Date.now() / 1000) - 60;
  const dbPath = join(dir, 'usage-ledger-v2.sqlite');
  const keys = createRealisticV2Ledger(dbPath, nowSec);
  const v2HashBefore = sha256File(dbPath);
  const v2SizeBefore = statSync(dbPath).size;

  // 1) Read-only calls on frozen v2 DB MUST succeed losslessly WITHOUT changing user_version or file bytes
  roLedger = new UsageLedger(dir);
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
  rwLedger = new UsageLedger(dir);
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
    let ledger = null;
    t.after(async () => {
      if (ledger) await ledger.close(1000);
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    createRealisticV2Ledger(dbPath, nowSec);
    const pendingFile = join(dir, 'update-pending.json');
    writeFileSync(pendingFile, JSON.stringify({ fromVersion: '1.4.2', toVersion: '1.4.3', startedAtSecs: nowSec }));

    ledger = new UsageLedger(dir);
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
    let cold = null;
    t.after(async () => {
      if (cold) await cold.close(1000);
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });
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

    cold = new UsageLedger(dir);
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
    let reader = null;
    t.after(async () => {
      if (reader) await reader.close(1000);
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });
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

    reader = new UsageLedger(dir);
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

test('v2 -> v3 post-swap reopen mismatches, non-WAL WAL_NONEMPTY abort, and version guards', (t) => {
  const nowSec = Math.floor(Date.now() / 1000) - 60;

  // 1) Post-swap reopen user_version mismatch -> rolls back to untouched v2 backup and cleans temp files
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-reopen-ver-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    createRealisticV2Ledger(dbPath, nowSec);
    const hashBefore = sha256File(dbPath);
    const paths = getV3MigrationPaths(dbPath);

    assert.throws(
      () =>
        migrateLedgerV2ToV3(dbPath, {
          hooks: {
            afterSwapBeforeReopenVerify: ({ dbPath: live }) => {
              const liveDb = new DatabaseSync(live);
              try {
                liveDb.exec('PRAGMA user_version = 2;');
              } finally {
                liveDb.close();
              }
            },
          },
        }),
      /Reopened v3 ledger user_version mismatch: 2/,
    );
    assert.equal(sha256File(dbPath), hashBefore, 'must roll back to byte-identical v2 backup on user_version mismatch');
    assert.equal(existsSync(paths.backupPath), false);
    assert.equal(existsSync(paths.stagePath), false);
    assert.equal(existsSync(paths.journalPath), false);
  }

  // 2) Post-swap reopen parity mismatch -> rolls back to untouched v2 backup and cleans temp files
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-reopen-parity-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    createRealisticV2Ledger(dbPath, nowSec);
    const hashBefore = sha256File(dbPath);
    const paths = getV3MigrationPaths(dbPath);

    assert.throws(
      () =>
        migrateLedgerV2ToV3(dbPath, {
          hooks: {
            afterSwapBeforeReopenVerify: ({ dbPath: live }) => {
              const liveDb = new DatabaseSync(live);
              try {
                liveDb.exec(
                  'UPDATE events SET output_tokens = output_tokens + 1 WHERE event_key = (SELECT event_key FROM events WHERE is_superseded = 0 LIMIT 1)',
                );
              } finally {
                liveDb.close();
              }
            },
          },
        }),
      /Reopened v3 ledger parity mismatch/,
    );
    assert.equal(sha256File(dbPath), hashBefore, 'must roll back to byte-identical v2 backup on reopen parity mismatch');
    assert.equal(existsSync(paths.backupPath), false);
    assert.equal(existsSync(paths.stagePath), false);
    assert.equal(existsSync(paths.journalPath), false);
  }

  // 3) Staged user_version mismatch before swap -> aborts cleanly without touching v2
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-stage-ver-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    createRealisticV2Ledger(dbPath, nowSec);
    const hashBefore = sha256File(dbPath);
    const paths = getV3MigrationPaths(dbPath);

    assert.throws(
      () =>
        migrateLedgerV2ToV3(dbPath, {
          hooks: {
            afterStageBuild: (stagePath) => {
              const stageDb = new DatabaseSync(stagePath);
              try {
                stageDb.exec('PRAGMA user_version = 2;');
              } finally {
                stageDb.close();
              }
            },
          },
        }),
      /Staged v3 ledger user_version mismatch: 2/,
    );
    assert.equal(sha256File(dbPath), hashBefore);
    assert.equal(existsSync(paths.stagePath), false);
  }

  // 4) Non-WAL v2 database with non-empty -wal file -> triggers LEDGER_V3_MIGRATION_WAL_NONEMPTY without deleting -wal
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-wal-nonempty-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    createRealisticV2Ledger(dbPath, nowSec);
    const prep = new DatabaseSync(dbPath);
    try {
      prep.exec('PRAGMA journal_mode = DELETE;');
    } finally {
      prep.close();
    }
    const hashBefore = sha256File(dbPath);
    const walPath = `${dbPath}-wal`;
    const walSentinel = Buffer.from('UNMERGED_WAL_SENTINEL_BYTES');
    try {
      assert.throws(
        () =>
          migrateLedgerV2ToV3(dbPath, {
            hooks: {
              afterStageVerify: () => {
                writeFileSync(walPath, walSentinel);
                chmodSync(walPath, 0o444);
              },
            },
          }),
        /LEDGER_V3_MIGRATION_WAL_NONEMPTY/,
      );
      assert.equal(existsSync(walPath), true, 'non-empty -wal file must not be deleted on WAL_NONEMPTY abort');
      assert.deepEqual(readFileSync(walPath), walSentinel, 'non-empty -wal file bytes must stay intact');
      assert.equal(sha256File(dbPath), hashBefore, 'source v2 DB must remain untouched on WAL_NONEMPTY abort');
      assert.equal(existsSync(getV3MigrationPaths(dbPath).stagePath), false);
    } finally {
      if (existsSync(walPath)) {
        try {
          chmodSync(walPath, 0o644);
        } catch {}
      }
    }
  }

  // 5) Missing dbPath, already-v3 dbPath, and unsupported user_version guards
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-guards-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

    const missingPath = join(dir, 'does-not-exist.sqlite');
    const missingRes = migrateLedgerV2ToV3(missingPath);
    assert.equal(missingRes.migrated, false);
    assert.equal(missingRes.alreadyV3, false);
    assert.equal(missingRes.bytesBefore, 0);

    const unsupportedPath = join(dir, 'unsupported-v1.sqlite');
    const uDb = new DatabaseSync(unsupportedPath);
    try {
      uDb.exec('PRAGMA user_version = 1;');
    } finally {
      uDb.close();
    }
    assert.throws(() => migrateLedgerV2ToV3(unsupportedPath), /Unsupported ledger user_version=1/);

    const v3Path = join(dir, 'already-v3.sqlite');
    createRealisticV2Ledger(v3Path, nowSec);
    const first = migrateLedgerV2ToV3(v3Path);
    assert.equal(first.migrated, true);
    const second = migrateLedgerV2ToV3(v3Path);
    assert.equal(second.migrated, false);
    assert.equal(second.alreadyV3, true);
  }
});

test('v2 -> v3 copyV2DataIntoV3Stage rollback, legacy pre-seq schema, empty revisions sqlite_sequence, and minimal tables', (t) => {
  const nowSec = Math.floor(Date.now() / 1000) - 60;

  // 1) BEFORE INSERT trigger failure -> copyV2DataIntoV3Stage runs ROLLBACK, leaves events empty and user_version at 0
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-copy-rollback-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const srcPath = join(dir, 'src-v2.sqlite');
    const stagePath = join(dir, 'stage-v3.sqlite');
    createRealisticV2Ledger(srcPath, nowSec);

    const srcDb = new DatabaseSync(srcPath, { readOnly: true });
    const stageDb = new DatabaseSync(stagePath);
    try {
      createV3BaseTables(stageDb);
      stageDb.exec(`
        CREATE TRIGGER fail_second_event_insert
        BEFORE INSERT ON events
        WHEN (SELECT COUNT(*) FROM events) >= 1
        BEGIN
          SELECT RAISE(ABORT, 'INJECTED_STAGE_INSERT_FAILURE');
        END;
      `);
      assert.throws(() => copyV2DataIntoV3Stage(srcDb, stageDb), /INJECTED_STAGE_INSERT_FAILURE/);
      assert.equal(
        Number(stageDb.prepare('SELECT COUNT(*) AS n FROM events').get().n),
        0,
        'ROLLBACK must leave events table empty after partial insert failure',
      );
      assert.equal(
        Number(stageDb.prepare('PRAGMA user_version').get().user_version),
        0,
        'ROLLBACK must keep user_version at 0',
      );
    } finally {
      srcDb.close();
      stageDb.close();
    }
  }

  // 2) Legacy pre-seq v2 schema lacking observed_at, created_seq, updated_seq, rate_profiles, and optional columns
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-legacy-preseq-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    const k1 = shaKey('legacy-ev-1');
    const k2 = shaKey('legacy-ev-2');

    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, account_id TEXT, model TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE event_revisions(seq INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL, timestamp INTEGER NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE rate_locks(event_key TEXT PRIMARY KEY, unit_price TEXT NOT NULL, usd REAL NOT NULL);
        CREATE TABLE snapshot_pins(snapshot_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, expires INTEGER NOT NULL);
        CREATE TABLE ledger_maintenance(key TEXT PRIMARY KEY, last_run INTEGER NOT NULL);
        CREATE TABLE sync_receipts(source_id TEXT PRIMARY KEY, environment_id TEXT NOT NULL DEFAULT 'local', cursor_offset INTEGER NOT NULL DEFAULT 0, step_offset INTEGER NOT NULL DEFAULT 0, last_modified_sec REAL NOT NULL DEFAULT 0, step_count INTEGER NOT NULL DEFAULT 0, committed_at INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE quota_cycle_snapshots(snapshot_key TEXT PRIMARY KEY, account_id TEXT NOT NULL DEFAULT '', account_email TEXT NOT NULL DEFAULT '', account_email_lower TEXT NOT NULL DEFAULT '', subscription_tier TEXT NOT NULL DEFAULT '', environment_kind TEXT NOT NULL DEFAULT 'local', environment_id TEXT NOT NULL DEFAULT 'local', pool_key TEXT NOT NULL, pool_display_name TEXT NOT NULL DEFAULT '', is_standalone INTEGER NOT NULL DEFAULT 0, included_subfamilies TEXT NOT NULL DEFAULT '[]', excluded_subfamilies TEXT NOT NULL DEFAULT '[]', window_kind TEXT NOT NULL, cycle_start_sec INTEGER NOT NULL, cycle_reset_sec INTEGER NOT NULL, cycle_bucket_sec INTEGER NOT NULL, min_remaining_pct REAL NOT NULL, latest_remaining_pct REAL NOT NULL, max_used_pct REAL NOT NULL, first_observed_at INTEGER NOT NULL, last_observed_at INTEGER NOT NULL, peak_observed_at INTEGER NOT NULL, observation_count INTEGER NOT NULL DEFAULT 1, source TEXT NOT NULL DEFAULT 'live');
        CREATE TABLE quota_cycle_snapshot_observations(snapshot_key TEXT NOT NULL, observed_at INTEGER NOT NULL, remaining_pct REAL NOT NULL, PRIMARY KEY(snapshot_key, observed_at));
      `);

      const p1 = JSON.stringify({
        event_key: k1,
        timestamp_seconds: nowSec - 200,
        model: 'gemini-2.5-pro',
        input_tokens: 120,
        output_tokens: 30,
        cached_tokens: 10,
        total_tokens: 160,
      });
      const p2 = JSON.stringify({
        event_key: k2,
        timestamp_seconds: nowSec - 100,
        model: 'gemini-2.5-flash',
        input_tokens: 40,
        output_tokens: 20,
        cached_tokens: 0,
        total_tokens: 60,
      });
      db.prepare('INSERT INTO events(event_key, timestamp, account_id, model, payload) VALUES(?, ?, ?, ?, ?)').run(
        k1,
        nowSec - 200,
        'acc-legacy',
        'gemini-2.5-pro',
        p1,
      );
      db.prepare('INSERT INTO events(event_key, timestamp, account_id, model, payload) VALUES(?, ?, ?, ?, ?)').run(
        k2,
        nowSec - 100,
        null,
        'gemini-2.5-flash',
        p2,
      );
      // Multiple revisions for k1 so revisionBounds computes MIN(seq)=5, MAX(seq)=19; k2 has no revisions
      db.prepare('INSERT INTO event_revisions(seq, event_key, timestamp, payload) VALUES(?, ?, ?, ?)').run(
        5,
        k1,
        nowSec - 200,
        p1,
      );
      db.prepare('INSERT INTO event_revisions(seq, event_key, timestamp, payload) VALUES(?, ?, ?, ?)').run(
        19,
        k1,
        nowSec - 200,
        p1,
      );
      db.prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES(?, ?, ?)').run(
        k1,
        JSON.stringify({ model: 'gemini-2.5-pro', input: 1.25, output: 10 }),
        0.00045,
      );
      db.prepare('INSERT INTO snapshot_pins(snapshot_id, revision, expires) VALUES(?, ?, ?)').run(
        'pin-1',
        19,
        nowSec + 600,
      );
      db.prepare('INSERT INTO ledger_maintenance(key, last_run) VALUES(?, ?)').run('vacuum', nowSec - 50);
      db.prepare(
        'INSERT INTO sync_receipts(source_id, environment_id, cursor_offset, step_offset, last_modified_sec, step_count, committed_at) VALUES(?, ?, ?, ?, ?, ?, ?)',
      ).run('legacy-src', 'local', 10, 2, nowSec - 20, 2, nowSec - 10);
      db.prepare('INSERT INTO quota_cycle_snapshots VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
        'legacy-snap',
        'acc-legacy',
        '',
        '',
        'FREE',
        'local',
        'local',
        'pool-1',
        'Pool 1',
        0,
        '[]',
        '[]',
        '5h',
        nowSec - 1000,
        nowSec + 1000,
        18000,
        55,
        60,
        45,
        nowSec - 500,
        nowSec - 100,
        nowSec - 300,
        2,
        'live',
      );
      db.prepare(
        'INSERT INTO quota_cycle_snapshot_observations(snapshot_key, observed_at, remaining_pct) VALUES(?, ?, ?)',
      ).run('legacy-snap', nowSec - 300, 55);
      db.exec('PRAGMA user_version = 2;');
    } finally {
      db.close();
    }

    const res = migrateLedgerV2ToV3(dbPath);
    assert.equal(res.migrated, true);

    const chk = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(Number(chk.prepare('PRAGMA user_version').get().user_version), 3);
      const r1 = chk.prepare('SELECT observed_at, created_seq, updated_seq FROM events WHERE event_key = ?').get(k1);
      assert.equal(Number(r1.observed_at), 0);
      assert.equal(Number(r1.created_seq), 5, 'revisionBounds must populate created_seq from MIN(seq)');
      assert.equal(Number(r1.updated_seq), 19, 'revisionBounds must populate updated_seq from MAX(seq)');

      const r2 = chk.prepare('SELECT created_seq, updated_seq FROM events WHERE event_key = ?').get(k2);
      assert.equal(Number(r2.created_seq), 0);
      assert.equal(Number(r2.updated_seq), 0);

      const syncRow = chk
        .prepare('SELECT incomplete, unresolved_ts_offset FROM sync_receipts WHERE source_id = ?')
        .get('legacy-src');
      assert.equal(Number(syncRow.incomplete), 0);
      assert.equal(Number(syncRow.unresolved_ts_offset), -1);

      const obsRow = chk
        .prepare('SELECT subscription_tier, has_meta FROM quota_cycle_snapshot_observations WHERE snapshot_key = ?')
        .get('legacy-snap');
      assert.equal(obsRow.subscription_tier, null);
      assert.equal(Number(obsRow.has_meta), 0);

      assert.equal(Number(chk.prepare('SELECT COUNT(*) AS n FROM snapshot_pins').get().n), 1);
      assert.equal(Number(chk.prepare('SELECT COUNT(*) AS n FROM ledger_maintenance').get().n), 1);
      const instId = chk.prepare("SELECT value FROM ledger_meta WHERE key = 'ledger_instance_id'").get()?.value;
      assert.ok(typeof instId === 'string' && instId.length > 0, 'migration must generate ledger_instance_id if absent');
    } finally {
      chk.close();
    }
  }

  // 3) Empty event_revisions with non-zero sqlite_sequence watermark preserves sequence via INSERT into sqlite_sequence
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-empty-rev-seq-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    const k = shaKey('empty-rev-ev');

    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, account_id TEXT, model TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE event_revisions(seq INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL, timestamp INTEGER NOT NULL, payload TEXT NOT NULL);
      `);
      db.prepare('INSERT INTO events(event_key, timestamp, account_id, model, payload) VALUES(?, ?, ?, ?, ?)').run(
        k,
        nowSec - 10,
        null,
        'gemini-3.1-pro',
        JSON.stringify({
          event_key: k,
          timestamp_seconds: nowSec - 10,
          model: 'gemini-3.1-pro',
          input_tokens: 10,
          output_tokens: 5,
          cached_tokens: 0,
          total_tokens: 15,
        }),
      );
      // Insert & delete a revision so sqlite_sequence exists with non-zero watermark while event_revisions is empty
      db.prepare('INSERT INTO event_revisions(seq, event_key, timestamp, payload) VALUES(77, ?, ?, ?)').run(
        k,
        nowSec - 10,
        '{}',
      );
      db.exec('DELETE FROM event_revisions; PRAGMA user_version = 2;');
    } finally {
      db.close();
    }

    const res = migrateLedgerV2ToV3(dbPath);
    assert.equal(res.migrated, true);

    const chk = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(Number(chk.prepare('SELECT COUNT(*) AS n FROM event_revisions').get().n), 0);
      const seqRow = chk.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'event_revisions'").get();
      assert.equal(
        Number(seqRow?.seq ?? 0),
        77,
        'sqlite_sequence watermark must be preserved even when event_revisions is empty',
      );
    } finally {
      chk.close();
    }
  }
});

test('v2 -> v3 recovery branches: hasPendingV3MigrationArtifacts, missing-primary restore, orphan stage, Case A/B, relocated journals, corrupt backups, and symlink rejection', (t) => {
  const nowSec = Math.floor(Date.now() / 1000) - 60;

  // Helper to produce both a v2 byte buffer and a verified v3 byte buffer + parity fingerprint
  const fixtureDir = mkdtempSync(join(tmpdir(), 'gb-v3-rec-fixture-'));
  t.after(() => rmSync(fixtureDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const fixtureDbPath = join(fixtureDir, 'usage-ledger-v2.sqlite');
  createRealisticV2Ledger(fixtureDbPath, nowSec);
  const v2Bytes = readFileSync(fixtureDbPath);
  const v2Hash = sha256File(fixtureDbPath);
  let fixtureFp;
  {
    const db = new DatabaseSync(fixtureDbPath, { readOnly: true });
    try {
      fixtureFp = captureParityFingerprint(db);
    } finally {
      db.close();
    }
  }
  assert.equal(migrateLedgerV2ToV3(fixtureDbPath).migrated, true);
  const v3Bytes = readFileSync(fixtureDbPath);

  // 1) hasPendingV3MigrationArtifacts across clean, journal-only, missing-primary+backup, and primary+backup-without-journal
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-pending-artifacts-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    const paths = getV3MigrationPaths(dbPath);

    assert.equal(hasPendingV3MigrationArtifacts(dbPath), false);
    writeFileSync(dbPath, v2Bytes);
    assert.equal(hasPendingV3MigrationArtifacts(dbPath), false);
    writeFileSync(paths.backupPath, v2Bytes);
    assert.equal(hasPendingV3MigrationArtifacts(dbPath), false, 'backup with existing primary and no journal is not pending');
    rmSync(dbPath);
    assert.equal(hasPendingV3MigrationArtifacts(dbPath), true, 'missing primary with backup is pending');
    writeFileSync(dbPath, v2Bytes);
    rmSync(paths.backupPath);
    writeFileSync(paths.journalPath, '{}');
    assert.equal(hasPendingV3MigrationArtifacts(dbPath), true, 'journal presence is pending');
  }

  // 2) No journal + missing primary + healthy v2 backup -> restores backup and cleans orphan stage
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-rec-nojournal-restore-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    const paths = getV3MigrationPaths(dbPath);
    writeFileSync(paths.backupPath, v2Bytes);
    writeFileSync(paths.stagePath, 'ORPHAN_STAGE');

    assert.equal(recoverInterruptedV3MigrationIfNeeded(dbPath), true);
    assert.equal(existsSync(dbPath), true);
    assert.equal(sha256File(dbPath), v2Hash);
    assert.equal(existsSync(paths.backupPath), false);
    assert.equal(existsSync(paths.stagePath), false);
  }

  // 3) No journal + primary exists + orphan stage -> removes orphan stage and returns false
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-rec-orphan-stage-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    const paths = getV3MigrationPaths(dbPath);
    writeFileSync(dbPath, v2Bytes);
    writeFileSync(paths.stagePath, 'ORPHAN_STAGE');

    assert.equal(recoverInterruptedV3MigrationIfNeeded(dbPath), false);
    assert.equal(existsSync(paths.stagePath), false);
    assert.equal(sha256File(dbPath), v2Hash);
  }

  // 4) Case A: local journal + healthy v2 primary + no backup -> cleans stage & journal, returns true
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-rec-case-a-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    const paths = getV3MigrationPaths(dbPath);
    writeFileSync(dbPath, v2Bytes);
    writeFileSync(paths.stagePath, v3Bytes);
    writeFileSync(
      paths.journalPath,
      JSON.stringify({
        version: 2,
        dbPath,
        backupPath: paths.backupPath,
        stagePath: paths.stagePath,
        expectedFingerprint: fixtureFp,
        createdAt: Date.now(),
      }),
    );

    assert.equal(recoverInterruptedV3MigrationIfNeeded(dbPath), true);
    assert.equal(sha256File(dbPath), v2Hash);
    assert.equal(existsSync(paths.stagePath), false);
    assert.equal(existsSync(paths.journalPath), false);
  }

  // 5) Case B: local journal + verified v3 primary + intact v2 backup -> finalizes & deletes backup/stage/journal
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-rec-case-b-bak-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    const paths = getV3MigrationPaths(dbPath);
    writeFileSync(dbPath, v3Bytes);
    writeFileSync(paths.backupPath, v2Bytes);
    writeFileSync(paths.stagePath, 'LEFTOVER_STAGE');
    writeFileSync(
      paths.journalPath,
      JSON.stringify({
        version: 2,
        dbPath,
        backupPath: paths.backupPath,
        stagePath: paths.stagePath,
        expectedFingerprint: fixtureFp,
        createdAt: Date.now(),
      }),
    );

    assert.equal(recoverInterruptedV3MigrationIfNeeded(dbPath), true);
    assert.equal(existsSync(dbPath), true);
    assert.equal(existsSync(paths.backupPath), false);
    assert.equal(existsSync(paths.stagePath), false);
    assert.equal(existsSync(paths.journalPath), false);
  }

  // 6) Case B (no backup): local journal with valid expectedFingerprint + verified v3 primary -> finalizes cleanly
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-rec-case-b-fp-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    const paths = getV3MigrationPaths(dbPath);
    writeFileSync(dbPath, v3Bytes);
    writeFileSync(
      paths.journalPath,
      JSON.stringify({
        version: 2,
        dbPath,
        backupPath: paths.backupPath,
        stagePath: paths.stagePath,
        expectedFingerprint: fixtureFp,
        createdAt: Date.now(),
      }),
    );

    assert.equal(recoverInterruptedV3MigrationIfNeeded(dbPath), true);
    assert.equal(existsSync(paths.journalPath), false);
  }

  // 7) Relocated journal: (a) missing primary + healthy backup -> restores; (b) primary + backup -> ambiguous false
  {
    const extDir = mkdtempSync(join(tmpdir(), 'gb-v3-rec-reloc-ext-'));
    const curDir = mkdtempSync(join(tmpdir(), 'gb-v3-rec-reloc-cur-'));
    t.after(() => {
      rmSync(extDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      rmSync(curDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    });
    const dbPath = join(curDir, 'usage-ledger-v2.sqlite');
    const paths = getV3MigrationPaths(dbPath);
    const relocJournal = JSON.stringify({
      version: 2,
      dbPath: join(extDir, 'usage-ledger-v2.sqlite'),
      backupPath: join(extDir, 'usage-ledger-v2.sqlite.v2-pre-v3.bak'),
      stagePath: join(extDir, 'usage-ledger-v2.sqlite.v3-stage.tmp'),
      createdAt: Date.now(),
    });

    // (a) missing primary + healthy local backup
    writeFileSync(paths.backupPath, v2Bytes);
    writeFileSync(paths.journalPath, relocJournal);
    assert.equal(recoverInterruptedV3MigrationIfNeeded(dbPath), true);
    assert.equal(sha256File(dbPath), v2Hash);
    assert.equal(existsSync(paths.backupPath), false);
    assert.equal(existsSync(paths.journalPath), false);

    // (b) both primary and backup exist -> ambiguous, keeps both and journal untouched
    writeFileSync(paths.backupPath, v2Bytes);
    writeFileSync(paths.journalPath, relocJournal);
    assert.equal(recoverInterruptedV3MigrationIfNeeded(dbPath), false);
    assert.equal(existsSync(dbPath), true);
    assert.equal(existsSync(paths.backupPath), true);
    assert.equal(existsSync(paths.journalPath), true);
  }

  // 8) Corrupt backup + valid v3 primary -> refuses destructive cleanup and returns false
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-rec-corrupt-bak-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    const paths = getV3MigrationPaths(dbPath);
    writeFileSync(dbPath, v3Bytes);
    writeFileSync(paths.backupPath, 'NOT_A_VALID_SQLITE_DB');
    writeFileSync(
      paths.journalPath,
      JSON.stringify({
        version: 2,
        dbPath,
        backupPath: paths.backupPath,
        stagePath: paths.stagePath,
        expectedFingerprint: fixtureFp,
        createdAt: Date.now(),
      }),
    );

    assert.equal(recoverInterruptedV3MigrationIfNeeded(dbPath), false);
    assert.equal(existsSync(dbPath), true);
    assert.equal(existsSync(paths.backupPath), true);
    assert.equal(existsSync(paths.journalPath), true);
  }

  // 9) Missing primary + no valid stage + healthy v2 backup -> restores backup; corrupt backup -> preserves & returns false
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-rec-missing-primary-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    const paths = getV3MigrationPaths(dbPath);

    // Healthy backup fallback
    writeFileSync(paths.backupPath, v2Bytes);
    writeFileSync(paths.journalPath, 'NOT_JSON');
    assert.equal(recoverInterruptedV3MigrationIfNeeded(dbPath), true);
    assert.equal(sha256File(dbPath), v2Hash);
    assert.equal(existsSync(paths.journalPath), false);

    // Corrupt backup + missing primary -> returns false and preserves artifacts
    rmSync(dbPath);
    writeFileSync(paths.backupPath, 'CORRUPT_BACKUP');
    writeFileSync(paths.journalPath, '{}');
    assert.equal(recoverInterruptedV3MigrationIfNeeded(dbPath), false);
    assert.equal(existsSync(paths.backupPath), true);
    assert.equal(existsSync(paths.journalPath), true);
  }

  // 10) Symlink rejection across dbPath, stagePath, backupPath, and journalPath
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-rec-symlink-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const realTarget = join(dir, 'real-target.sqlite');
    writeFileSync(realTarget, v2Bytes);
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    const paths = getV3MigrationPaths(dbPath);

    let symlinksSupported = true;
    for (const [label, linkPath] of [
      ['dbPath', dbPath],
      ['stagePath', paths.stagePath],
      ['backupPath', paths.backupPath],
      ['journalPath', paths.journalPath],
    ]) {
      try {
        symlinkSync(realTarget, linkPath);
      } catch (err) {
        if (process.platform === 'win32' && err?.code === 'EPERM') {
          symlinksSupported = false;
          break;
        }
        throw err;
      }
      try {
        assert.throws(
          () => recoverInterruptedV3MigrationIfNeeded(dbPath),
          new RegExp(`Refusing ledger migration operation on symbolic link \\(${label}\\)`),
        );
      } finally {
        rmSync(linkPath, { force: true });
      }
    }
    if (process.platform !== 'win32') {
      assert.equal(symlinksSupported, true);
    }
  }
});

test('v2 -> v3 parity fingerprint validation, diffing, and hasPendingAppUpdateTransaction deferral checks', (t) => {
  const validDigest = 'a'.repeat(64);
  const makeFp = (overrides = {}) => ({
    instanceId: 'inst-1',
    snapshot: {
      activeEventCount: 3,
      totalEventsRows: 4,
      totalInputTokens: 3000,
      totalOutputTokens: 1200,
      totalCachedTokens: 700,
      totalCacheWriteTokens: 50,
      totalTokens: 4950,
      activeLockedCount: 2,
      activeLockedUsd: 0.025115,
      unmatchedReceiptCount: 1,
      unmatchedReceiptUsd: 0.12,
      maxSeq: 15,
      ...(overrides.snapshot ?? {}),
    },
    tableCounts: {
      event_revisions: 1,
      event_aliases: 1,
      event_alias_sequences: 1,
      rate_locks: 3,
      rate_changes: 1,
      snapshot_pins: 0,
      sync_receipts: 1,
      sync_receipts_by_env: 1,
      local_source_receipts: 1,
      quota_cycle_snapshots: 1,
      quota_cycle_snapshot_observations: 1,
      quota_cycle_snapshot_legacy_bounds: 1,
      ...(overrides.tableCounts ?? {}),
    },
    businessDigest: validDigest,
    ...(overrides.instanceId !== undefined ? { instanceId: overrides.instanceId } : {}),
    ...(overrides.businessDigest !== undefined ? { businessDigest: overrides.businessDigest } : {}),
  });

  // 1) isValidParityFingerprint: malformed inputs vs valid fingerprint
  assert.equal(isValidParityFingerprint(null), false);
  assert.equal(isValidParityFingerprint(undefined), false);
  assert.equal(isValidParityFingerprint('invalid'), false);
  assert.equal(isValidParityFingerprint([]), false);
  assert.equal(isValidParityFingerprint({ ...makeFp(), businessDigest: 'not-a-sha256' }), false);
  assert.equal(isValidParityFingerprint({ ...makeFp(), snapshot: null }), false);
  assert.equal(isValidParityFingerprint({ ...makeFp(), tableCounts: null }), false);
  assert.equal(isValidParityFingerprint(makeFp({ snapshot: { totalEventsRows: '4' } })), false);
  assert.equal(isValidParityFingerprint(makeFp({ snapshot: { activeEventCount: '3' } })), false);
  assert.equal(isValidParityFingerprint(makeFp()), true);

  // 2) diffParityFingerprints: identical, instanceId, snapshot exact keys, USD tolerance, tableCounts, businessDigest
  const baseFp = makeFp();
  assert.deepEqual(diffParityFingerprints(baseFp, makeFp()), []);

  // Null before.instanceId does not trigger instanceId diff
  assert.deepEqual(diffParityFingerprints(makeFp({ instanceId: null }), makeFp({ instanceId: 'inst-new' })), []);

  // Non-null instanceId mismatch
  const instDiffs = diffParityFingerprints(baseFp, makeFp({ instanceId: 'inst-other' }));
  assert.ok(instDiffs.some((d) => d.startsWith('instanceId:')));

  // USD delta within 1e-6 tolerance produces zero diffs
  assert.deepEqual(
    diffParityFingerprints(
      baseFp,
      makeFp({
        snapshot: {
          activeLockedUsd: baseFp.snapshot.activeLockedUsd + 5e-7,
          unmatchedReceiptUsd: baseFp.snapshot.unmatchedReceiptUsd - 5e-7,
        },
      }),
    ),
    [],
  );

  // Snapshot exact key, USD tolerance > 1e-6, secondary table count, and businessDigest diffs
  const multiDiffs = diffParityFingerprints(
    baseFp,
    makeFp({
      snapshot: {
        activeEventCount: 2,
        activeLockedUsd: baseFp.snapshot.activeLockedUsd + 1e-5,
        unmatchedReceiptUsd: baseFp.snapshot.unmatchedReceiptUsd + 2e-5,
      },
      tableCounts: { rate_locks: 2 },
      businessDigest: 'b'.repeat(64),
    }),
  );
  assert.ok(multiDiffs.some((d) => d.startsWith('activeEventCount:')));
  assert.ok(multiDiffs.some((d) => d.startsWith('activeLockedUsd:')));
  assert.ok(multiDiffs.some((d) => d.startsWith('unmatchedReceiptUsd:')));
  assert.ok(multiDiffs.some((d) => d.startsWith('table[rate_locks]:')));
  assert.ok(multiDiffs.some((d) => d.startsWith('businessDigest:')));

  // 3) hasPendingAppUpdateTransaction with explicit nowMs across Windows & macOS receipts
  const HOUR_MS = 3600 * 1000;
  assert.equal(hasPendingAppUpdateTransaction('', 1_000_000), false);
  assert.equal(hasPendingAppUpdateTransaction(join(tmpdir(), 'gb-nonexistent-state-dir-999999'), 1_000_000), false);

  // Windows update-pending.json: fresh vs stale
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-upd-win-pending-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const pendingPath = join(dir, 'update-pending.json');
    writeFileSync(pendingPath, JSON.stringify({ toVersion: '1.4.3' }));
    const mtimeMs = statSync(pendingPath).mtimeMs;
    assert.equal(hasPendingAppUpdateTransaction(dir, mtimeMs + 1000), true, 'fresh update-pending.json defers migration');
    assert.equal(
      hasPendingAppUpdateTransaction(dir, mtimeMs + 25 * HOUR_MS),
      false,
      'stale (>24h) update-pending.json does not defer migration',
    );
  }

  // Windows update-last-result.json: staged_relaunch fresh/stale, confirmed status, malformed JSON
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-upd-win-result-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const resultPath = join(dir, 'update-last-result.json');

    writeFileSync(resultPath, JSON.stringify({ status: 'staged_relaunch' }));
    const mtimeMs = statSync(resultPath).mtimeMs;
    assert.equal(hasPendingAppUpdateTransaction(dir, mtimeMs + 1000), true, 'fresh staged_relaunch defers migration');
    assert.equal(hasPendingAppUpdateTransaction(dir, mtimeMs + 25 * HOUR_MS), false, 'stale staged_relaunch ignored');

    writeFileSync(resultPath, JSON.stringify({ status: 'confirmed' }));
    assert.equal(hasPendingAppUpdateTransaction(dir, statSync(resultPath).mtimeMs + 1000), false);

    writeFileSync(resultPath, '{broken json');
    assert.equal(hasPendingAppUpdateTransaction(dir, statSync(resultPath).mtimeMs + 1000), false);
  }

  // macOS updates/transactions/install-*/install-receipt.json: ignored entries, fresh/stale unconfirmed, confirmed, malformed
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-v3-upd-mac-tx-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const txRoot = join(dir, 'updates', 'transactions');
    mkdirSync(txRoot, { recursive: true });

    // Non-matching file, non-install-* dir, and install-* dir without receipt are all ignored
    writeFileSync(join(txRoot, 'notes.txt'), 'ignore');
    mkdirSync(join(txRoot, 'other-dir'), { recursive: true });
    mkdirSync(join(txRoot, 'install-empty'), { recursive: true });
    assert.equal(hasPendingAppUpdateTransaction(dir, Date.now()), false);

    // Malformed receipt is ignored
    const badDir = join(txRoot, 'install-bad');
    mkdirSync(badDir, { recursive: true });
    writeFileSync(join(badDir, 'install-receipt.json'), 'NOT_JSON');
    assert.equal(hasPendingAppUpdateTransaction(dir, statSync(join(badDir, 'install-receipt.json')).mtimeMs + 1000), false);

    // Confirmed phase is ignored
    const confirmedDir = join(txRoot, 'install-confirmed');
    mkdirSync(confirmedDir, { recursive: true });
    const confirmedReceipt = join(confirmedDir, 'install-receipt.json');
    writeFileSync(confirmedReceipt, JSON.stringify({ phase: 'confirmed' }));
    assert.equal(hasPendingAppUpdateTransaction(dir, statSync(confirmedReceipt).mtimeMs + 1000), false);

    // Fresh unconfirmed phase (mixed case + whitespace) defers migration; stale (>24h) does not
    const activeDir = join(txRoot, 'install-active');
    mkdirSync(activeDir, { recursive: true });
    const activeReceipt = join(activeDir, 'install-receipt.json');
    writeFileSync(activeReceipt, JSON.stringify({ phase: '  Installing  ' }));
    const activeMtime = statSync(activeReceipt).mtimeMs;
    assert.equal(hasPendingAppUpdateTransaction(dir, activeMtime + 1000), true);
    assert.equal(hasPendingAppUpdateTransaction(dir, activeMtime + 25 * HOUR_MS), false);
  }
});

test('TR3: v3 migration recovery fail-closed guards, corrupt JSON fallback, and SQLite B-tree integrity aborts', (t) => {
  const nowSec = Math.floor(Date.now() / 1000) - 60;

  // Helper: corrupt B-tree page headers starting at page 2 while keeping page 1 (and the 100-byte SQLite header)
  // intact so DatabaseSync opens and PRAGMA user_version succeeds, while PRAGMA quick_check / integrity_check fails.
  const corruptSqliteDataPage = (filePath) => {
    const buf = Buffer.from(readFileSync(filePath));
    const rawPageSize = buf.readUInt16BE(16);
    const pageSize = rawPageSize === 1 ? 65536 : rawPageSize;
    assert.ok(buf.length >= pageSize * 2, `expected multi-page SQLite DB (>=${pageSize * 2}B), got ${buf.length}`);
    // Bump SQLite file change counter (bytes 24..27) so any open connection invalidates its page cache on next read
    buf.writeUInt32BE((buf.readUInt32BE(24) + 1) >>> 0, 24);
    for (let off = pageSize; off < buf.length; off += pageSize) {
      buf.fill(0xff, off, Math.min(off + 32, buf.length));
    }
    writeFileSync(filePath, buf);
  };

  // 1) normalizeV2EventRowForV3 gracefully falls back when payload JSON is corrupt
  const fallbackRow = normalizeV2EventRowForV3({
    event_key: 'corrupt-json-key',
    timestamp: nowSec,
    model: 'gemini-3-pro',
    account_id: 'acc-fallback',
    payload: '{not-valid-json',
  });
  assert.equal(fallbackRow.event_key, 'corrupt-json-key');
  assert.equal(fallbackRow.timestamp_seconds, nowSec);
  assert.equal(fallbackRow.model, 'gemini-3-pro');
  assert.equal(fallbackRow.account_id, 'acc-fallback');
  assert.equal(fallbackRow.total_tokens, 0);

  // 2) Recovery fail-closed when local v2 backup exists but disagrees with journal expectedFromJournal
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-tr3-journal-mismatch-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    createRealisticV2Ledger(dbPath, nowSec);
    const paths = getV3MigrationPaths(dbPath);
    const ro = new DatabaseSync(dbPath, { readOnly: true });
    const realFp = captureParityFingerprint(ro, 2);
    ro.close();

    // Run normal migration first, then simulate post-swap state where live=v3, backup=v2, and journal expectedFp mismatches
    const backupCopy = readFileSync(dbPath);
    migrateLedgerV2ToV3(dbPath);
    writeFileSync(paths.backupPath, backupCopy);
    const mismatchedFp = { ...realFp, businessDigest: 'f'.repeat(64) };
    writeFileSync(
      paths.journalPath,
      JSON.stringify({
        phase: 'swapped_live',
        dbPath,
        backupPath: paths.backupPath,
        stagePath: paths.stagePath,
        startedAtMs: Date.now(),
        expectedFingerprint: mismatchedFp,
      }),
    );

    // Must NOT delete backupPath when journal expected fingerprint contradicts local v2 backup; rolls back to v2
    assert.equal(recoverInterruptedV3MigrationIfNeeded(dbPath), true);
    const verify = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(Number(verify.prepare('PRAGMA user_version').get().user_version), 2, 'must roll back to intact v2 backup on journal mismatch');
    } finally {
      verify.close();
    }
  }

  // 3) Recovery fail-closed when neither local v2 backup nor valid journal expectedFingerprint exists
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-tr3-no-baseline-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    createRealisticV2Ledger(dbPath, nowSec);
    migrateLedgerV2ToV3(dbPath);
    const paths = getV3MigrationPaths(dbPath);
    // Live is v3, backupPath is absent, journal lacks expectedFingerprint -> verifyV3CandidateMatchesBaseline returns false
    writeFileSync(
      paths.journalPath,
      JSON.stringify({
        phase: 'swapped_live',
        dbPath,
        backupPath: paths.backupPath,
        stagePath: paths.stagePath,
        startedAtMs: Date.now(),
      }),
    );
    assert.equal(recoverInterruptedV3MigrationIfNeeded(dbPath), false);
    assert.equal(existsSync(paths.journalPath), true, 'must preserve journal when baseline cannot be verified');
  }

  // 4) Source v2 DB fails PRAGMA quick_check(1) -> migration aborts before modifying live DB
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-tr3-src-corrupt-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    createRealisticV2Ledger(dbPath, nowSec);
    // Inflate with extra rows so DB has multiple 4KB pages for B-tree page corruption
    const db = new DatabaseSync(dbPath);
    try {
      const stmt = db.prepare(
        'INSERT INTO events(event_key, timestamp, model, payload) VALUES(?, ?, ?, ?)',
      );
      for (let i = 0; i < 60; i++) {
        stmt.run(`pad-key-${i}`, nowSec - i, 'gemini-3-pro', JSON.stringify({ event_key: `pad-key-${i}`, timestamp_seconds: nowSec - i, model: 'gemini-3-pro', total_tokens: 100 + i, pad: 'x'.repeat(200) }));
      }
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } finally {
      db.close();
    }
    corruptSqliteDataPage(dbPath);
    assert.throws(() => migrateLedgerV2ToV3(dbPath), /quick_check|integrity|corrupt|malformed/i);
  }

  // 5) Stage v3 DB fails verifyDatabaseIntegrity -> migration aborts and leaves v2 intact
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-tr3-stage-corrupt-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    createRealisticV2Ledger(dbPath, nowSec);
    const hashBefore = sha256File(dbPath);
    assert.throws(
      () =>
        migrateLedgerV2ToV3(dbPath, {
          hooks: {
            afterStageBuild: (stagePath) => {
              corruptSqliteDataPage(stagePath);
            },
          },
        }),
      /integrity_check|malformed|corrupt/i,
    );
    assert.equal(sha256File(dbPath), hashBefore);
  }

  // 6) Post-swap live v3 DB fails verifyDatabaseIntegrity (not header open) -> rolls back to v2 backup
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-tr3-postswap-integrity-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'usage-ledger-v2.sqlite');
    createRealisticV2Ledger(dbPath, nowSec);
    const hashBefore = sha256File(dbPath);
    assert.throws(() =>
      migrateLedgerV2ToV3(dbPath, {
        hooks: {
          afterSwapBeforeReopenVerify: ({ dbPath: live }) => {
            corruptSqliteDataPage(live);
          },
        },
      }),
    );
    assert.equal(sha256File(dbPath), hashBefore);
  }
});

test('F01: v2 -> v3 migration rejects tampered project/trajectory, revision payload, extra_json, quota metadata, and non-standard v2 inputs', (t) => {
  const nowSec = 1_760_000_000;

  // 1) Post-stage mutations on previously unhashed fields must fail & leave original v2 intact
  const stageTamperCases = [
    ['project-and-trajectory', "UPDATE events SET project_id='WRONG_PROJ', trajectory_id='WRONG_TRAJ'"],
    ['revision-payload', "UPDATE event_revisions SET payload='{}'"],
    ['event-extra-json', "UPDATE events SET extra_json='{\"tampered\":true}' WHERE extra_json IS NOT NULL"],
    ['quota-snapshot-meta', "UPDATE quota_cycle_snapshots SET pool_display_name='TAMPERED'"],
    ['quota-obs-meta', "UPDATE quota_cycle_snapshot_observations SET subscription_tier='TAMPERED'"],
    ['revision-watermark', "UPDATE sqlite_sequence SET seq = 999 WHERE name = 'event_revisions'"],
  ];
  for (const [label, sql] of stageTamperCases) {
    const dir = mkdtempSync(join(tmpdir(), `gb-f01-${label}-`));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'ledger.db');
    createRealisticV2Ledger(dbPath, nowSec);
    const hashBefore = sha256File(dbPath);
    assert.throws(
      () =>
        migrateLedgerV2ToV3(dbPath, {
          hooks: {
            afterStageBuild(stagePath) {
              const s = new DatabaseSync(stagePath);
              try {
                s.exec(sql);
              } finally {
                s.close();
              }
            },
          },
        }),
      /parity mismatch|businessDigest/i,
      `${label}: tampered stage must fail parity verification`,
    );
    assert.equal(sha256File(dbPath), hashBefore, `${label}: original v2 ledger must remain untouched`);
    assert.equal(existsSync(getV3MigrationPaths(dbPath).stagePath), false, `${label}: stage tmp must be removed`);
  }

  // 2) Post-swap reopen verification catches revision payload tampering and rolls back to untouched v2 backup
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-f01-reopen-rev-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'ledger.db');
    createRealisticV2Ledger(dbPath, nowSec);
    const hashBefore = sha256File(dbPath);
    assert.throws(
      () =>
        migrateLedgerV2ToV3(dbPath, {
          hooks: {
            afterSwapBeforeReopenVerify({ dbPath: live }) {
              const s = new DatabaseSync(live);
              try {
                s.exec("UPDATE event_revisions SET payload='{}'");
              } finally {
                s.close();
              }
            },
          },
        }),
      /parity mismatch|businessDigest/i,
    );
    assert.equal(sha256File(dbPath), hashBefore);
  }

  // 3) Non-standard v2 inputs (JSON array payload, corrupt JSON payload, unexpected extra table, unexpected extra column) must be refused
  const nonStandardCases = [
    ['json-array', (db) => db.prepare('UPDATE events SET payload = ?').run('[{"a":1}]'), /object|shape/i],
    ['corrupt-json', (db) => {
      db.exec('DROP INDEX IF EXISTS events_legacy_key; DROP INDEX IF EXISTS events_source_gen;');
      db.prepare('UPDATE events SET payload = ?').run('{not-json');
    }, /Corrupt|JSON/i],
    ['extra-table', (db) => db.exec("CREATE TABLE plugin_data(id TEXT); INSERT INTO plugin_data VALUES('keep');"), /unexpected tables: plugin_data/i],
    ['extra-column', (db) => db.exec("ALTER TABLE events ADD COLUMN extension_note TEXT DEFAULT 'keep-me';"), /unexpected columns: extension_note/i],
    [
      'standalone-source-observed-at-only',
      (db) =>
        db.exec(
          "ALTER TABLE events ADD COLUMN source_observed_at INTEGER; UPDATE events SET source_observed_at = 1700000123, payload = json_remove(payload, '$.source_observed_at');",
        ),
      /unexpected columns: source_observed_at/i,
    ],
    [
      'standalone-source-observed-at-match-json',
      (db) =>
        db.exec(
          "ALTER TABLE events ADD COLUMN source_observed_at INTEGER; UPDATE events SET source_observed_at = 1700000123, payload = json_set(payload, '$.source_observed_at', 1700000123);",
        ),
      /unexpected columns: source_observed_at/i,
    ],
    [
      'standalone-source-observed-at-conflict-json',
      (db) =>
        db.exec(
          "ALTER TABLE events ADD COLUMN source_observed_at INTEGER; UPDATE events SET source_observed_at = 1700000999, payload = json_set(payload, '$.source_observed_at', 1700000123);",
        ),
      /unexpected columns: source_observed_at/i,
    ],
    [
      'standalone-timestamp-seconds',
      (db) => db.exec('ALTER TABLE events ADD COLUMN timestamp_seconds INTEGER; UPDATE events SET timestamp_seconds = timestamp;'),
      /unexpected columns: timestamp_seconds/i,
    ],
  ];
  for (const [label, mutate, expectedErr] of nonStandardCases) {
    const dir = mkdtempSync(join(tmpdir(), `gb-f01-${label}-`));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'ledger.db');
    createRealisticV2Ledger(dbPath, nowSec);
    const db = new DatabaseSync(dbPath);
    try {
      mutate(db);
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } finally {
      db.close();
    }
    const hashBefore = sha256File(dbPath);
    assert.throws(() => migrateLedgerV2ToV3(dbPath), expectedErr, `${label}: must fail closed`);
    assert.equal(sha256File(dbPath), hashBefore, `${label}: original v2 must stay intact`);
    assert.equal(existsSync(getV3MigrationPaths(dbPath).backupPath), false, `${label}: no stray backup left`);
  }

  // 3b) JSON-only payload.source_observed_at migrates losslessly into v3 events.source_observed_at column
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-f01-json-source-obs-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'ledger.db');
    createRealisticV2Ledger(dbPath, nowSec);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("UPDATE events SET payload = json_set(payload, '$.source_observed_at', 1700000123); PRAGMA wal_checkpoint(TRUNCATE);");
    } finally {
      db.close();
    }
    const res = migrateLedgerV2ToV3(dbPath);
    assert.equal(res.migrated, true);
    const chk = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const kept = Number(chk.prepare('SELECT COUNT(*) AS n FROM events WHERE source_observed_at = 1700000123').get().n);
      assert.equal(kept, 4, 'payload.source_observed_at must be preserved across all 4 rows');
    } finally {
      chk.close();
    }
  }

  // 4) Corrupt historical event_revisions.payload is preserved verbatim AND surfaced as explicit migration diagnostic
  {
    const dir = mkdtempSync(join(tmpdir(), 'gb-f01-corrupt-rev-diag-'));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const dbPath = join(dir, 'ledger.db');
    createRealisticV2Ledger(dbPath, nowSec);
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare('UPDATE event_revisions SET payload = ? WHERE seq = (SELECT MIN(seq) FROM event_revisions)').run('{broken-revision-json');
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } finally {
      db.close();
    }
    const res = migrateLedgerV2ToV3(dbPath);
    assert.equal(res.migrated, true);
    assert.ok(Array.isArray(res.diagnostics) && res.diagnostics.some((d) => /event_revisions.*1 non-JSON-object/i.test(d)));
    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = verifyDb.prepare('SELECT payload FROM event_revisions ORDER BY seq ASC LIMIT 1').get();
      assert.equal(row.payload, '{broken-revision-json', 'corrupt historical revision payload must be preserved verbatim');
    } finally {
      verifyDb.close();
    }
  }
});

test('copyV2DataIntoV3Stage: covers legacy schema omissions, alias created_seq, snapshot_pins/maintenance, null quota meta, and rollback on failure', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gb-v3-copy-branches-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  // 1) Legacy v2 schema: no observed_at, no created_seq/updated_seq, no rate_profiles,
  //    no event_alias_sequences, legacy event_aliases with created_seq + invalid/self rows,
  //    sync_receipts missing incomplete/unresolved_ts_offset, quota_obs missing optional columns,
  //    plus snapshot_pins, ledger_maintenance, and missing ledger_instance_id.
  const legacySrcPath = join(dir, 'legacy-src.sqlite');
  const legacyStagePath = join(dir, 'legacy-stage.sqlite');
  const srcDb = new DatabaseSync(legacySrcPath);
  const stageDb = new DatabaseSync(legacyStagePath);
  try {
    srcDb.exec(`
      CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, account_id TEXT, model TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE event_revisions(seq INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL, timestamp INTEGER NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE rate_locks(event_key TEXT PRIMARY KEY, unit_price TEXT NOT NULL, usd REAL NOT NULL);
      CREATE TABLE event_aliases(legacy_key TEXT PRIMARY KEY, event_key TEXT NOT NULL, created_seq INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE snapshot_pins(snapshot_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE ledger_maintenance(key TEXT PRIMARY KEY, last_run INTEGER NOT NULL);
      CREATE TABLE ledger_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE sync_receipts(source_id TEXT PRIMARY KEY, environment_id TEXT NOT NULL, cursor_offset INTEGER NOT NULL, step_offset INTEGER NOT NULL, last_modified_sec REAL NOT NULL, step_count INTEGER NOT NULL, committed_at INTEGER NOT NULL);
      CREATE TABLE quota_cycle_snapshots(snapshot_key TEXT PRIMARY KEY, account_id TEXT, account_email TEXT, account_email_lower TEXT, subscription_tier TEXT, environment_kind TEXT, environment_id TEXT, pool_key TEXT, pool_display_name TEXT, is_standalone INTEGER, included_subfamilies TEXT, excluded_subfamilies TEXT, window_kind TEXT, cycle_start_sec INTEGER, cycle_reset_sec INTEGER, cycle_bucket_sec INTEGER, min_remaining_pct REAL, latest_remaining_pct REAL, max_used_pct REAL, first_observed_at INTEGER, last_observed_at INTEGER, peak_observed_at INTEGER, observation_count INTEGER, source TEXT);
      CREATE TABLE quota_cycle_snapshot_observations(snapshot_key TEXT NOT NULL, observed_at INTEGER NOT NULL, remaining_pct REAL NOT NULL, PRIMARY KEY(snapshot_key, observed_at));
    `);

    const k1 = shaKey('legacy-ev-1');
    const kOld = shaKey('legacy-ev-old');
    const evPayload = JSON.stringify({
      event_key: k1,
      model: 'gemini-3.1-pro',
      input_tokens: 100,
      output_tokens: 50,
      cached_tokens: 0,
      total_tokens: 150,
      timestamp_seconds: 1_760_000_000,
    });
    srcDb
      .prepare('INSERT INTO events(event_key, timestamp, account_id, model, payload) VALUES(?, ?, ?, ?, ?)')
      .run(k1, 1_760_000_000, null, 'gemini-3.1-pro', evPayload);
    srcDb
      .prepare('INSERT INTO event_revisions(seq, event_key, timestamp, payload) VALUES(?, ?, ?, ?)')
      .run(5, k1, 1_760_000_000, evPayload);
    srcDb
      .prepare('INSERT INTO event_revisions(seq, event_key, timestamp, payload) VALUES(?, ?, ?, ?)')
      .run(9, k1, 1_760_000_001, evPayload);
    srcDb
      .prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES(?, ?, ?)')
      .run(k1, '{"input":1,"output":2}', 0.0002);
    srcDb
      .prepare('INSERT INTO event_aliases(legacy_key, event_key, created_seq) VALUES(?, ?, ?)')
      .run(kOld, k1, 7);
    // Self-alias and empty-key alias must be skipped cleanly
    srcDb.prepare('INSERT INTO event_aliases(legacy_key, event_key, created_seq) VALUES(?, ?, ?)').run(k1, k1, 8);
    srcDb.prepare('INSERT INTO event_aliases(legacy_key, event_key, created_seq) VALUES(?, ?, ?)').run('', k1, 9);
    srcDb
      .prepare('INSERT INTO snapshot_pins(snapshot_id, revision, expires) VALUES(?, ?, ?)')
      .run('pin-1', 9, 1_800_000_000);
    srcDb
      .prepare('INSERT INTO ledger_maintenance(key, last_run) VALUES(?, ?)')
      .run('prune_superseded', 1_760_000_010);
    srcDb.prepare('INSERT INTO ledger_meta(key, value) VALUES(?, ?)').run('event_index_version', '2');
    srcDb.prepare('INSERT INTO ledger_meta(key, value) VALUES(?, ?)').run('custom_meta', 'kept');
    srcDb
      .prepare('INSERT INTO sync_receipts VALUES(?, ?, ?, ?, ?, ?, ?)')
      .run('src-legacy', 'local', 10, 2, 1_760_000_000, 2, 1_760_000_005);
    srcDb
      .prepare(
        'INSERT INTO quota_cycle_snapshots VALUES(?, NULL, NULL, NULL, NULL, NULL, NULL, ?, NULL, NULL, NULL, NULL, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)',
      )
      .run('snap-nulls', 'pool-x', '5h');
    srcDb
      .prepare('INSERT INTO quota_cycle_snapshot_observations(snapshot_key, observed_at, remaining_pct) VALUES(?, ?, ?)')
      .run('snap-nulls', 1_760_000_000, 88.5);

    createV3BaseTables(stageDb);
    copyV2DataIntoV3Stage(srcDb, stageDb);

    const evRow = stageDb.prepare('SELECT observed_at, created_seq, updated_seq FROM events WHERE event_key=?').get(k1);
    assert.equal(Number(evRow.observed_at), 0);
    assert.equal(Number(evRow.created_seq), 5);
    assert.equal(Number(evRow.updated_seq), 9);

    const aliasSeq = stageDb.prepare('SELECT created_seq FROM event_alias_sequences WHERE legacy_key=?').get(kOld);
    assert.equal(Number(aliasSeq.created_seq), 7);
    assert.equal(Number(stageDb.prepare('SELECT COUNT(*) AS n FROM event_aliases').get().n), 1);

    assert.equal(Number(stageDb.prepare('SELECT COUNT(*) AS n FROM snapshot_pins').get().n), 1);
    assert.equal(Number(stageDb.prepare('SELECT COUNT(*) AS n FROM ledger_maintenance').get().n), 1);
    assert.equal(stageDb.prepare("SELECT value FROM ledger_meta WHERE key='custom_meta'").get()?.value, 'kept');
    assert.equal(stageDb.prepare("SELECT value FROM ledger_meta WHERE key='event_index_version'").get(), undefined);
    assert.ok(stageDb.prepare("SELECT value FROM ledger_meta WHERE key='ledger_instance_id'").get()?.value);

    const receipt = stageDb.prepare("SELECT incomplete, unresolved_ts_offset FROM sync_receipts WHERE source_id='src-legacy'").get();
    assert.equal(Number(receipt.incomplete), 0);
    assert.equal(Number(receipt.unresolved_ts_offset), -1);

    const obs = stageDb.prepare("SELECT subscription_tier, has_meta FROM quota_cycle_snapshot_observations WHERE snapshot_key='snap-nulls'").get();
    assert.equal(obs.subscription_tier, null);
    assert.equal(Number(obs.has_meta), 0);
  } finally {
    srcDb.close();
    stageDb.close();
  }

  // 2) Minimal v2 schema with only events table (all optional tables absent) + sqlite_sequence insert branch
  const minimalSrcPath = join(dir, 'minimal-src.sqlite');
  const minimalStagePath = join(dir, 'minimal-stage.sqlite');
  const minSrc = new DatabaseSync(minimalSrcPath);
  const minStage = new DatabaseSync(minimalStagePath);
  try {
    minSrc.exec(`
      CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, account_id TEXT, model TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE event_revisions(seq INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL, timestamp INTEGER NOT NULL, payload TEXT NOT NULL);
    `);
    // Populate sqlite_sequence on src without inserting any rows into event_revisions (pruned table)
    minSrc.prepare('INSERT INTO event_revisions(seq, event_key, timestamp, payload) VALUES(?, ?, ?, ?)').run(77, 'gone', 1, '{}');
    minSrc.exec('DELETE FROM event_revisions;');
    createV3BaseTables(minStage);
    copyV2DataIntoV3Stage(minSrc, minStage);
    const seqRow = minStage.prepare("SELECT seq FROM sqlite_sequence WHERE name='event_revisions'").get();
    assert.equal(Number(seqRow?.seq), 77);
  } finally {
    minSrc.close();
    minStage.close();
  }

  // 3) Failure mid-copy rolls back cleanly and rethrows
  const badStagePath = join(dir, 'bad-stage.sqlite');
  const badSrc = new DatabaseSync(minimalSrcPath, { readOnly: true });
  const badStage = new DatabaseSync(badStagePath);
  try {
    // Missing events table in stageDb forces copyV2DataIntoV3Stage to throw and hit ROLLBACK
    assert.throws(() => copyV2DataIntoV3Stage(badSrc, badStage));
    assert.equal(Number(badStage.prepare('PRAGMA user_version').get().user_version), 0);
  } finally {
    badSrc.close();
    badStage.close();
  }
});

test('ledger-migrate-v3-verify: 非法类型/JSON payload、旧表缺失分支、指纹校验与更新事务门禁覆盖', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gb-v3-verify-branches-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  // 1) validateV2SourceForMigration: 非 string events.payload (BLOB/INTEGER) 拒绝；非 string / array event_revisions 记诊断
  {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, model TEXT NOT NULL, payload BLOB)');
      db.prepare('INSERT INTO events VALUES(?, ?, ?, ?)').run('k-blob', 100, 'm', Buffer.from('raw'));
      assert.throws(() => validateV2SourceForMigration(db), /Unsupported v2 ledger event payload type/);
    } finally {
      db.close();
    }
  }
  {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, model TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE event_revisions(seq INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL, timestamp INTEGER NOT NULL, payload BLOB);
      `);
      db.prepare('INSERT INTO events VALUES(?, ?, ?, ?)').run(
        'k-ok',
        100,
        'gemini-3.1-pro',
        JSON.stringify({ model: 'gemini-3.1-pro', input_tokens: 1, output_tokens: 1, cached_tokens: 0, total_tokens: 2, timestamp_seconds: 100 }),
      );
      db.prepare('INSERT INTO event_revisions(event_key, timestamp, payload) VALUES(?, ?, ?)').run('k-ok', 100, Buffer.from('not-text'));
      db.prepare('INSERT INTO event_revisions(event_key, timestamp, payload) VALUES(?, ?, ?)').run('k-ok', 101, '[1,2,3]');
      db.prepare('INSERT INTO event_revisions(event_key, timestamp, payload) VALUES(?, ?, ?)').run('k-ok', 102, '{bad-json');
      const diags = validateV2SourceForMigration(db);
      assert.equal(diags.length, 1);
      assert.match(diags[0], /3 non-JSON-object/);
    } finally {
      db.close();
    }
  }

  // 2) 极简旧 v2（缺 event_aliases / rate_locks / event_revisions / observed_at / seq 列 / payload.total_tokens）与迁移后 v3 指纹 100% 一致
  {
    const src = new DatabaseSync(':memory:');
    const stage = new DatabaseSync(':memory:');
    try {
      src.exec('CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, account_id TEXT, model TEXT NOT NULL, payload TEXT NOT NULL)');
      src
        .prepare('INSERT INTO events VALUES(?, ?, ?, ?, ?)')
        .run(
          shaKey('min-no-total'),
          1_760_000_000,
          null,
          'gemini-3.1-pro',
          JSON.stringify({ input_tokens: 10, output_tokens: 5, cached_tokens: 2, cache_write_tokens: 3, timestamp_seconds: 1_760_000_000 }),
        );
      const fpBefore = captureParityFingerprint(src);
      assert.equal(fpBefore.snapshot.totalTokens, 20);
      assert.equal(fpBefore.snapshot.activeLockedCount, 0);
      assert.equal(fpBefore.snapshot.maxSeq, 0);
      assert.equal(isValidParityFingerprint(fpBefore), true);

      createV3BaseTables(stage);
      copyV2DataIntoV3Stage(src, stage);
      const fpAfter = captureParityFingerprint(stage);
      assert.deepEqual(diffParityFingerprints(fpBefore, fpAfter), []);

      // isValidParityFingerprint 各类非法输入覆盖
      assert.equal(isValidParityFingerprint(null), false);
      assert.equal(isValidParityFingerprint([]), false);
      assert.equal(isValidParityFingerprint({ ...fpBefore, businessDigest: 'not-hex' }), false);
      assert.equal(isValidParityFingerprint({ ...fpBefore, snapshot: null }), false);
      assert.equal(isValidParityFingerprint({ ...fpBefore, tableCounts: null }), false);
      assert.equal(isValidParityFingerprint({ ...fpBefore, snapshot: { ...fpBefore.snapshot, totalEventsRows: '1' } }), false);

      // diffParityFingerprints 覆盖 instanceId / snapshot exact / usd / tableCounts 差异
      const tampered = {
        ...fpAfter,
        instanceId: 'other-inst',
        snapshot: { ...fpAfter.snapshot, activeEventCount: 99, activeLockedUsd: 1.5 },
        tableCounts: { ...fpAfter.tableCounts, rate_locks: 4 },
      };
      const diffs = diffParityFingerprints({ ...fpBefore, instanceId: 'orig-inst' }, tampered);
      assert.ok(diffs.some((d) => d.startsWith('instanceId:')));
      assert.ok(diffs.some((d) => d.startsWith('activeEventCount:')));
      assert.ok(diffs.some((d) => d.startsWith('activeLockedUsd:')));
      assert.ok(diffs.some((d) => d.startsWith('table[rate_locks]:')));
    } finally {
      src.close();
      stage.close();
    }
  }

  // 3) hasPendingAppUpdateTransaction 全状态分支：空/不存在目录、过期/活跃 update-pending、staged_relaunch、macOS transactions
  assert.equal(hasPendingAppUpdateTransaction(''), false);
  assert.equal(hasPendingAppUpdateTransaction(join(dir, 'missing')), false);

  const txDir = join(dir, 'tx-state');
  mkdirSync(txDir, { recursive: true });
  assert.equal(hasPendingAppUpdateTransaction(txDir), false);

  // Windows update-pending.json 过期 -> false；当前 -> true
  const pendingPath = join(txDir, 'update-pending.json');
  writeFileSync(pendingPath, '{}');
  const nowMs = Date.now();
  assert.equal(hasPendingAppUpdateTransaction(txDir, nowMs), true);
  assert.equal(hasPendingAppUpdateTransaction(txDir, nowMs + 25 * 3600 * 1000), false);
  rmSync(pendingPath);

  // Windows update-last-result.json: staged_relaunch 活跃 -> true；非 staged_relaunch 或损坏 JSON -> false
  const lastResPath = join(txDir, 'update-last-result.json');
  writeFileSync(lastResPath, JSON.stringify({ status: 'staged_relaunch' }));
  assert.equal(hasPendingAppUpdateTransaction(txDir, nowMs), true);
  assert.equal(hasPendingAppUpdateTransaction(txDir, nowMs + 25 * 3600 * 1000), false);
  writeFileSync(lastResPath, JSON.stringify({ status: 'confirmed' }));
  assert.equal(hasPendingAppUpdateTransaction(txDir, nowMs), false);
  writeFileSync(lastResPath, '{corrupt');
  assert.equal(hasPendingAppUpdateTransaction(txDir, nowMs), false);
  rmSync(lastResPath);

  // macOS updates/transactions/install-*/install-receipt.json
  const macTxRoot = join(txDir, 'updates', 'transactions');
  mkdirSync(join(macTxRoot, 'ignore-dir'), { recursive: true });
  mkdirSync(join(macTxRoot, 'install-no-receipt'), { recursive: true });
  mkdirSync(join(macTxRoot, 'install-bad-json'), { recursive: true });
  writeFileSync(join(macTxRoot, 'install-bad-json', 'install-receipt.json'), '{bad');
  mkdirSync(join(macTxRoot, 'install-confirmed'), { recursive: true });
  writeFileSync(join(macTxRoot, 'install-confirmed', 'install-receipt.json'), JSON.stringify({ phase: 'confirmed' }));
  assert.equal(hasPendingAppUpdateTransaction(txDir, nowMs), false);

  mkdirSync(join(macTxRoot, 'install-staged'), { recursive: true });
  writeFileSync(join(macTxRoot, 'install-staged', 'install-receipt.json'), JSON.stringify({ phase: 'installing' }));
  assert.equal(hasPendingAppUpdateTransaction(txDir, nowMs), true);
  assert.equal(hasPendingAppUpdateTransaction(txDir, nowMs + 25 * 3600 * 1000), false);
});

test('BD-04: v2->v3 migration handles missing total_tokens, non-AUTOINCREMENT revisions, and rejects non-numeric token strings', (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'gb-bd04-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  // Case A: omitted total_tokens
  {
    const dbPath = join(workDir, 'case-a.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, account_id TEXT NOT NULL DEFAULT '', model TEXT NOT NULL, payload TEXT NOT NULL, observed_at REAL NOT NULL DEFAULT 0, created_seq INTEGER NOT NULL DEFAULT 0, updated_seq INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE event_revisions(seq INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL, timestamp INTEGER NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE ledger_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO ledger_meta(key, value) VALUES('ledger_instance_id', 'inst-a');
      INSERT INTO events VALUES('ev-1', 1700000000, 'acc-1', 'gemini-2.5-pro', '{"event_key":"ev-1","model":"gemini-2.5-pro","input_tokens":1000,"output_tokens":500,"cached_tokens":200,"timestamp_seconds":1700000000}', 1700000000, 1, 1);
      INSERT INTO event_revisions VALUES(1, 'ev-1', 1700000000, '{"event_key":"ev-1","model":"gemini-2.5-pro","input_tokens":1000,"output_tokens":500,"cached_tokens":200,"timestamp_seconds":1700000000}');
      PRAGMA user_version = 2;
    `);
    db.close();
    const res = migrateLedgerV2ToV3(dbPath);
    assert.equal(res.migrated, true);
    const check = new DatabaseSync(dbPath, { readOnly: true });
    assert.equal(Number(check.prepare('PRAGMA user_version').get()?.user_version), 3);
    assert.equal(
      Number(check.prepare("SELECT total_tokens FROM events WHERE event_key='ev-1'").get()?.total_tokens),
      1700,
    );
    check.close();
  }

  // Case B: event_revisions without AUTOINCREMENT
  {
    const dbPath = join(workDir, 'case-b.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, account_id TEXT NOT NULL DEFAULT '', model TEXT NOT NULL, payload TEXT NOT NULL, observed_at REAL NOT NULL DEFAULT 0, created_seq INTEGER NOT NULL DEFAULT 0, updated_seq INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE event_revisions(seq INTEGER PRIMARY KEY, event_key TEXT NOT NULL, timestamp INTEGER NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE ledger_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO ledger_meta(key, value) VALUES('ledger_instance_id', 'inst-b');
      INSERT INTO events VALUES('ev-1', 1700000000, 'acc-1', 'gemini-2.5-pro', '{"event_key":"ev-1","model":"gemini-2.5-pro","input_tokens":100,"output_tokens":50,"cached_tokens":0,"total_tokens":150,"timestamp_seconds":1700000000}', 1700000000, 1, 1);
      INSERT INTO event_revisions VALUES(7, 'ev-1', 1700000000, '{"event_key":"ev-1","model":"gemini-2.5-pro","input_tokens":100,"output_tokens":50,"cached_tokens":0,"total_tokens":150,"timestamp_seconds":1700000000}');
      PRAGMA user_version = 2;
    `);
    db.close();
    const res = migrateLedgerV2ToV3(dbPath);
    assert.equal(res.migrated, true);
  }

  // Case C: non-numeric token string rejected with clear diagnostic before copy
  {
    const dbPath = join(workDir, 'case-c.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, account_id TEXT NOT NULL DEFAULT '', model TEXT NOT NULL, payload TEXT NOT NULL, observed_at REAL NOT NULL DEFAULT 0, created_seq INTEGER NOT NULL DEFAULT 0, updated_seq INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE ledger_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO ledger_meta(key, value) VALUES('ledger_instance_id', 'inst-c');
      INSERT INTO events VALUES('ev-1', 1700000000, 'acc-1', 'gemini-2.5-pro', '{"event_key":"ev-1","model":"gemini-2.5-pro","input_tokens":"corrupt","output_tokens":50,"cached_tokens":0,"total_tokens":50,"timestamp_seconds":1700000000}', 1700000000, 1, 1);
      PRAGMA user_version = 2;
    `);
    db.close();
    assert.throws(() => migrateLedgerV2ToV3(dbPath), /Invalid v2 ledger event token field "input_tokens"/);
    const check = new DatabaseSync(dbPath, { readOnly: true });
    assert.equal(Number(check.prepare('PRAGMA user_version').get()?.user_version), 2);
    check.close();
  }
});

test('BD-07: computeSummaryDiskFingerprint reacts to external remote_pricing.json / pricing.json edits and temporal window transitions', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'gb-bd07-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const remotePricingPath = join(workDir, 'remote_pricing.json');
  const customPricingPath = join(workDir, 'pricing.json');
  writeFileSync(
    remotePricingPath,
    JSON.stringify({ prices: { 'demo-m': { model: 'demo-m', input: 1, output: 2, cached: 0.1 } } }),
  );
  writeFileSync(
    customPricingPath,
    JSON.stringify({
      'temporal-m': [
        { input: 1, output: 2, cached: 0.1, validFrom: '2026-01-01T00:00:00Z', validUntil: '2026-06-01T00:00:00Z' },
        { input: 2, output: 4, cached: 0.2, validFrom: '2026-06-01T00:00:00Z' },
      ],
    }),
  );

  const fakeHost = {
    ledger: { path: join(workDir, 'usage-ledger-v2.sqlite') },
    archivedEventsPath: join(workDir, 'usage-archived.json'),
    rateLocksPath: join(workDir, 'usage-rate-locks.json'),
    calendarKey: () => '2026-06-01',
    remoteSyncRevision: 1,
    getPricingRevision: () => '1',
    rateLocksRevision: 1,
    onlineRemoteEnvSig: '[]',
    discoveryErrors: [],
    archivedUnavailable: false,
    knownAccounts: [],
    discoveredStats: new Map(),
  };

  const tBeforeBoundary = Math.floor(Date.parse('2026-05-31T23:59:00Z') / 1000);
  const tAfterBoundary = Math.floor(Date.parse('2026-06-01T00:01:00Z') / 1000);
  const fpWindowBefore = await computeSummaryDiskFingerprint(fakeHost, [], 1, tBeforeBoundary);
  const fpWindowAfter = await computeSummaryDiskFingerprint(fakeHost, [], 1, tAfterBoundary);
  assert.notEqual(fpWindowBefore, fpWindowAfter, 'crossing pricing interval boundary must bust disk fingerprint');

  writeFileSync(
    remotePricingPath,
    JSON.stringify({ prices: { 'demo-m': { model: 'demo-m', input: 99, output: 199, cached: 9 } } }),
  );
  const fpAfterExternalEdit = await computeSummaryDiskFingerprint(fakeHost, [], 1, tAfterBoundary);
  assert.notEqual(
    fpWindowAfter,
    fpAfterExternalEdit,
    'external edit to remote_pricing.json must bust disk fingerprint',
  );
});
