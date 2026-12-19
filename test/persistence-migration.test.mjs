import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  V3_EVENTS_COLUMNS_SQL,
  V3_EVENTS_SELECT_EVENT_COLS,
  ledgerEventToV3BindParams,
} from '../dist/usage/ledger-schema-v3.js';
import {
  ensureImportedLegacyBaseline,
  ensureImportedLegacyRates,
  findMatchingLegacyRows,
  reconcileDuplicateLegacyAliases,
  repairConflictingLegacyAliases,
  readValidatedLegacyEvents,
} from '../dist/usage/worker-legacy-migration.js';
import { ensureLedgerSchemaInitialized, readLedgerMeta, writeLedgerMeta } from '../dist/usage/worker-validation.js';
import { UsageLedger } from '../dist/usage-ledger.js';
import { createSandbox } from './helpers/sandbox.mjs';

function makeEvent(seed, overrides = {}) {
  const input = overrides.input_tokens ?? 1000;
  const output = overrides.output_tokens ?? 400;
  const cached = overrides.cached_tokens ?? 200;
  const cw = overrides.cache_write_tokens ?? 0;
  return {
    event_key: createHash('sha256').update(String(seed)).digest('hex'),
    source_id: 'src-migration-fixture',
    db_file: 'conv-mig.db',
    generation_index: 0,
    model: 'gemini-2.5-pro',
    input_tokens: input,
    output_tokens: output,
    cached_tokens: cached,
    ...(cw > 0 ? { cache_write_tokens: cw } : {}),
    total_tokens: input + output + cached + cw,
    timestamp_seconds: 1_760_000_000,
    ...overrides,
  };
}

test('persistence-migration: 冻结 v3 SQLite 账本在当前运行时无损读取且只读路径不破坏 user_version', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-mig-v2-'));
  const ledger = new UsageLedger(dir);
  let reader = null;
  t.after(async () => {
    if (reader) await reader.close().catch(() => {});
    await ledger.close().catch(() => {});
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const evt1 = makeEvent('mig-save-001', { environment_id: 'local', model: 'gemini-2.5-pro' });
  const evt2 = makeEvent('mig-save-002', {
    environment_id: 'ssh:host-a',
    model: 'claude-sonnet-4',
    generation_index: 1,
    timestamp_seconds: 1_760_000_060,
  });

  await ledger.save([evt1, evt2]);
  await ledger.close();

  const beforeStat = await stat(ledger.path);
  reader = new UsageLedger(dir);

  const count = await reader.count();
  const state = await reader.ledgerState();
  const events = await reader.load();

  assert.equal(count, 2);
  assert.equal(state.exists, true);
  assert.equal(events.length, 2);
  assert.deepEqual(events.map((e) => e.event_key).sort(), [evt1.event_key, evt2.event_key].sort());

  const dbCheck = new DatabaseSync(ledger.path, { readOnly: true });
  try {
    const ver = Number(dbCheck.prepare('PRAGMA user_version').get()?.user_version);
    assert.equal(ver, 3, 'SQLite 账本必须严格保持 user_version = 3');
  } finally {
    dbCheck.close();
  }
  const afterStat = await stat(ledger.path);
  assert.equal(afterStat.size, beforeStat.size);
});

test('persistence-migration: 未来或损坏的 SQLite user_version 必须失败关闭，绝不静默清空账本', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-mig-future-'));
  const ledger = new UsageLedger(dir);
  let probe = null;
  t.after(async () => {
    if (probe) await probe.close().catch(() => {});
    await ledger.close().catch(() => {});
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  await ledger.save([makeEvent('mig-future-001'), makeEvent('mig-future-002', { generation_index: 1 })]);
  await ledger.close();

  const db = new DatabaseSync(ledger.path);
  db.exec('PRAGMA user_version=99;');
  db.close();

  probe = new UsageLedger(dir);

  await assert.rejects(() => probe.count(), /不支持|unsupported|结构|schema|version/i);

  const verifyDb = new DatabaseSync(ledger.path, { readOnly: true });
  try {
    const rows = verifyDb.prepare('SELECT COUNT(*) AS c FROM events').get();
    assert.equal(Number(rows?.c), 2, '失败关闭不得破坏或清空原有账本行');
    assert.equal(Number(verifyDb.prepare('PRAGMA user_version').get()?.user_version), 99);
  } finally {
    verifyDb.close();
  }
});

test('persistence-migration: 非空但 user_version=0 的未知结构数据库必须失败关闭', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-mig-unknown0-'));
  const ledger = new UsageLedger(dir);
  t.after(async () => {
    await ledger.close().catch(() => {});
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const db = new DatabaseSync(ledger.path);
  db.exec(
    "PRAGMA user_version=0; CREATE TABLE foreign_data (id TEXT PRIMARY KEY); INSERT INTO foreign_data VALUES ('keep');",
  );
  db.close();

  await assert.rejects(() => ledger.save([makeEvent('mig-unknown0-probe')]), /不支持|unsupported|结构|schema|version/i);
});

function openV3MigrationFixture(sandbox, name = 'mig-unit.db') {
  const dbPath = sandbox.join(name);
  const db = new DatabaseSync(dbPath);
  sandbox.register(() => db.close());
  ensureLedgerSchemaInitialized(db, dbPath, 0);
  return { db, dbPath };
}

function seedV3EventRow(db, event, meta = {}) {
  const placeholders = new Array(38).fill('?').join(',');
  db.prepare(`INSERT INTO events(${V3_EVENTS_COLUMNS_SQL}) VALUES(${placeholders})`).run(
    ...ledgerEventToV3BindParams(event, meta),
  );
}

test('worker-legacy-migration: reconcileDuplicateLegacyAliases merges empty db_file buckets, partitions incompatible clusters, copies rate locks, and redirects aliases', async (t) => {
  const sandbox = await createSandbox(t, 'gb-mig-dedup-');
  const { db } = openV3MigrationFixture(sandbox);

  // Group 1: compatible duplicate rows where loser has empty db_file, a rate lock, and an inbound alias
  const leg1 = createHash('sha256').update('dedup-leg-1').digest('hex');
  const priorAlias1 = createHash('sha256').update('dedup-prior-alias-1').digest('hex');
  const winner1 = makeEvent('dedup-winner-1', {
    db_file: 'conv-dedup-1.db',
    source_id: 'src-dedup-1',
    legacy_event_key: leg1,
    account_id: 'acc-1',
    account_confidence: 'observed',
    timestamp_seconds: 1_760_000_100,
    source_observed_at: 2_000,
  });
  const loser1 = makeEvent('dedup-loser-1', {
    db_file: '',
    source_id: undefined,
    legacy_event_key: leg1,
    account_confidence: 'legacy',
    timestamp_seconds: 1_760_000_100,
    streaming_duration_seconds: 1.75,
    source_observed_at: 3_500,
  });
  seedV3EventRow(db, winner1, { observedAt: 2_000, createdSeq: 1, updatedSeq: 1 });
  seedV3EventRow(db, loser1, { observedAt: 3_500, createdSeq: 2, updatedSeq: 2 });
  db.prepare('INSERT INTO rate_locks(event_key,unit_price,usd) VALUES(?,?,?)').run(
    loser1.event_key,
    JSON.stringify({ input: 1, output: 2, cached: 0.1 }),
    0.42,
  );
  db.prepare('INSERT INTO event_aliases(legacy_key,event_key) VALUES(?,?)').run(priorAlias1, loser1.event_key);

  // Group 2: same legacy_event_key with two incompatible clusters (different firm account_id)
  const leg2 = createHash('sha256').update('dedup-leg-2').digest('hex');
  const c1a = makeEvent('dedup-c1-a', {
    db_file: 'conv-dedup-2.db',
    source_id: 'src-dedup-2',
    legacy_event_key: leg2,
    account_id: 'acc-alpha',
    account_confidence: 'observed',
    timestamp_seconds: 1_760_000_200,
    source_observed_at: 4_000,
  });
  const c1b = makeEvent('dedup-c1-b', {
    db_file: 'conv-dedup-2.db',
    source_id: 'src-dedup-2',
    legacy_event_key: leg2,
    account_id: 'acc-alpha',
    account_confidence: 'observed',
    timestamp_seconds: 1_760_000_200,
    source_observed_at: 4_000,
  });
  const c2 = makeEvent('dedup-c2-only', {
    db_file: 'conv-dedup-2.db',
    source_id: 'src-dedup-2',
    legacy_event_key: leg2,
    account_id: 'acc-beta',
    account_confidence: 'observed',
    timestamp_seconds: 1_760_000_200,
    source_observed_at: 4_000,
  });
  seedV3EventRow(db, c1a, { observedAt: 4_000 });
  seedV3EventRow(db, c1b, { observedAt: 4_000 });
  seedV3EventRow(db, c2, { observedAt: 4_000 });

  reconcileDuplicateLegacyAliases(db);

  // Group 1 assertions: winner1 absorbs loser1 metadata, lock, and priorAlias1; leg1 aliases to winner1
  const winnerRow = db.prepare('SELECT streaming_duration_seconds, observed_at FROM events WHERE event_key=?').get(winner1.event_key);
  assert.equal(Number(winnerRow?.streaming_duration_seconds), 1.75);
  assert.equal(Number(winnerRow?.observed_at), 3_500);
  const loserAlias = db.prepare('SELECT event_key FROM event_aliases WHERE legacy_key=?').get(loser1.event_key);
  assert.equal(loserAlias?.event_key, winner1.event_key);
  const redirected = db.prepare('SELECT event_key FROM event_aliases WHERE legacy_key=?').get(priorAlias1);
  assert.equal(redirected?.event_key, winner1.event_key);
  const leg1Alias = db.prepare('SELECT event_key FROM event_aliases WHERE legacy_key=?').get(leg1);
  assert.equal(leg1Alias?.event_key, winner1.event_key);
  const copiedLock = db.prepare('SELECT usd FROM rate_locks WHERE event_key=?').get(winner1.event_key);
  assert.equal(Number(copiedLock?.usd), 0.42);

  // Group 2 assertions: cluster 1 merged internally, cluster 2 stayed independent, and ambiguous leg2 was NOT claimed
  const expectedC1Winner = c1a.event_key > c1b.event_key ? c1a.event_key : c1b.event_key;
  const expectedC1Loser = c1a.event_key > c1b.event_key ? c1b.event_key : c1a.event_key;
  assert.equal(
    db.prepare('SELECT event_key FROM event_aliases WHERE legacy_key=?').get(expectedC1Loser)?.event_key,
    expectedC1Winner,
  );
  assert.equal(db.prepare('SELECT event_key FROM event_aliases WHERE legacy_key=?').get(c2.event_key), undefined);
  assert.equal(db.prepare('SELECT event_key FROM event_aliases WHERE legacy_key=?').get(leg2), undefined);

  // Idempotent second call exits early via ledger_maintenance
  const revCountBefore = Number(db.prepare('SELECT COUNT(*) AS n FROM event_revisions').get()?.n);
  reconcileDuplicateLegacyAliases(db);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM event_revisions').get()?.n), revCountBefore);

  // Rollback safety when a SQLite trigger aborts during reconciliation
  const { db: rollbackDb } = openV3MigrationFixture(sandbox, 'mig-dedup-rb.db');
  const legRb = createHash('sha256').update('dedup-leg-rb').digest('hex');
  seedV3EventRow(rollbackDb, makeEvent('dedup-rb-1', { legacy_event_key: legRb, source_observed_at: 1000 }), { observedAt: 1000 });
  seedV3EventRow(rollbackDb, makeEvent('dedup-rb-2', { legacy_event_key: legRb, source_observed_at: 2000 }), { observedAt: 2000 });
  rollbackDb.exec("CREATE TRIGGER abort_dedup_rev BEFORE INSERT ON event_revisions BEGIN SELECT RAISE(ABORT, 'dedup_injected_abort'); END;");
  assert.throws(() => reconcileDuplicateLegacyAliases(rollbackDb), /dedup_injected_abort/);
  assert.equal(
    rollbackDb.prepare("SELECT last_run FROM ledger_maintenance WHERE key='dedup_legacy_aliases_v1'").get(),
    undefined,
  );
});

test('worker-legacy-migration: repairConflictingLegacyAliases handles missing event_aliases table, unbinds incompatible pairs, and cleans ambiguous legacy keys', async (t) => {
  const sandbox = await createSandbox(t, 'gb-mig-repair-');

  // 1) Missing event_aliases table guard
  const minimalPath = sandbox.join('minimal-no-aliases.db');
  const minimalDb = new DatabaseSync(minimalPath);
  sandbox.register(() => minimalDb.close());
  minimalDb.exec('CREATE TABLE ledger_maintenance(key TEXT PRIMARY KEY, last_run INTEGER NOT NULL);');
  repairConflictingLegacyAliases(minimalDb);
  assert.ok(
    minimalDb.prepare("SELECT last_run FROM ledger_maintenance WHERE key='repair_conflicting_legacy_aliases_v1'").get(),
  );
  // Idempotent repeat
  repairConflictingLegacyAliases(minimalDb);

  // 2) Incompatible canonical pair + ambiguous legacy key + compatible pair preserved
  const { db } = openV3MigrationFixture(sandbox, 'mig-repair.db');
  const ambigLeg = createHash('sha256').update('repair-ambig-leg').digest('hex');
  const srcIncompat = makeEvent('repair-src-incompat', {
    source_id: 'src-r1',
    legacy_event_key: ambigLeg,
    account_id: 'acc-1',
    account_confidence: 'observed',
    timestamp_seconds: 1_760_000_100,
  });
  const dstIncompat = makeEvent('repair-dst-incompat', {
    source_id: 'src-r2',
    legacy_event_key: ambigLeg,
    account_id: 'acc-2',
    account_confidence: 'observed',
    timestamp_seconds: 1_760_000_200,
  });
  const srcCompat = makeEvent('repair-src-compat', {
    source_id: 'src-r3',
    account_id: 'acc-3',
    account_confidence: 'observed',
    timestamp_seconds: 1_760_000_300,
  });
  const dstCompat = makeEvent('repair-dst-compat', {
    source_id: 'src-r3',
    account_id: 'acc-3',
    account_confidence: 'observed',
    timestamp_seconds: 1_760_000_300,
  });
  seedV3EventRow(db, srcIncompat);
  seedV3EventRow(db, dstIncompat);
  seedV3EventRow(db, srcCompat);
  seedV3EventRow(db, dstCompat);

  db.prepare('INSERT INTO event_aliases(legacy_key,event_key) VALUES(?,?)').run(srcIncompat.event_key, dstIncompat.event_key);
  db.prepare('INSERT INTO event_aliases(legacy_key,event_key) VALUES(?,?)').run(ambigLeg, dstIncompat.event_key);
  db.prepare('INSERT INTO event_aliases(legacy_key,event_key) VALUES(?,?)').run(srcCompat.event_key, dstCompat.event_key);

  repairConflictingLegacyAliases(db);

  assert.equal(db.prepare('SELECT event_key FROM event_aliases WHERE legacy_key=?').get(srcIncompat.event_key), undefined);
  assert.equal(db.prepare('SELECT event_key FROM event_aliases WHERE legacy_key=?').get(ambigLeg), undefined);
  assert.equal(
    db.prepare('SELECT event_key FROM event_aliases WHERE legacy_key=?').get(srcCompat.event_key)?.event_key,
    dstCompat.event_key,
  );
  const srcRev = db.prepare('SELECT COUNT(*) AS n FROM event_revisions WHERE event_key=?').get(srcIncompat.event_key);
  assert.equal(Number(srcRev?.n), 1);

  // 3) Rollback on error during unbind
  const { db: rbDb } = openV3MigrationFixture(sandbox, 'mig-repair-rb.db');
  seedV3EventRow(rbDb, srcIncompat);
  seedV3EventRow(rbDb, dstIncompat);
  rbDb.prepare('INSERT INTO event_aliases(legacy_key,event_key) VALUES(?,?)').run(srcIncompat.event_key, dstIncompat.event_key);
  rbDb.exec("CREATE TRIGGER abort_repair_rev BEFORE INSERT ON event_revisions BEGIN SELECT RAISE(ABORT, 'repair_injected_abort'); END;");
  assert.throws(() => repairConflictingLegacyAliases(rbDb), /repair_injected_abort/);
  assert.equal(
    rbDb.prepare('SELECT event_key FROM event_aliases WHERE legacy_key=?').get(srcIncompat.event_key)?.event_key,
    dstIncompat.event_key,
  );
});

test('worker-legacy-migration: findMatchingLegacyRows handles selectByKey direct matches, conflict detection, and observed_at sorting', async (t) => {
  const sandbox = await createSandbox(t, 'gb-mig-find-');
  const { db } = openV3MigrationFixture(sandbox);

  const selectCols = V3_EVENTS_SELECT_EVENT_COLS('e');
  const byLegacyKey = db.prepare(`SELECT ${selectCols} FROM events e WHERE e.legacy_event_key=? AND e.event_key<>?`);
  const selectByKey = db.prepare(`SELECT ${selectCols} FROM events e WHERE e.event_key=?`);

  // Empty legacy_event_key short-circuit
  assert.deepEqual(findMatchingLegacyRows(byLegacyKey, makeEvent('no-leg'), selectByKey), {
    matched: [],
    hasConflict: false,
  });

  const legKey = createHash('sha256').update('find-leg-shared').digest('hex');
  const incoming = makeEvent('find-incoming', {
    legacy_event_key: legKey,
    db_file: 'conv-find.db',
    timestamp_seconds: 1_760_000_500,
    account_id: 'acc-find',
    account_confidence: 'observed',
  });

  const rowLate = makeEvent('find-row-late', {
    legacy_event_key: legKey,
    db_file: 'conv-find.db',
    timestamp_seconds: 1_760_000_500,
    account_id: 'acc-find',
    account_confidence: 'observed',
  });
  const rowEarly = makeEvent('find-row-early', {
    legacy_event_key: legKey,
    db_file: 'conv-find.db',
    timestamp_seconds: 1_760_000_500,
    account_id: 'acc-find',
    account_confidence: 'observed',
  });
  const rowConflict = makeEvent('find-row-conflict', {
    legacy_event_key: legKey,
    db_file: 'conv-find.db',
    timestamp_seconds: 1_760_999_999,
    account_id: 'acc-find',
    account_confidence: 'observed',
  });
  const rowDirect = makeEvent('find-row-direct', {
    event_key: legKey,
    db_file: 'conv-find.db',
    timestamp_seconds: 1_760_000_500,
    account_id: 'acc-find',
    account_confidence: 'observed',
  });

  seedV3EventRow(db, rowLate, { observedAt: 3_000 });
  seedV3EventRow(db, rowEarly, { observedAt: 1_000 });
  seedV3EventRow(db, rowConflict, { observedAt: 4_000 });
  seedV3EventRow(db, rowDirect, { observedAt: 2_000 });

  const res = findMatchingLegacyRows(byLegacyKey, incoming, selectByKey);
  assert.equal(res.hasConflict, true);
  assert.deepEqual(
    res.matched.map((m) => [m.event_key, m.observed_at]),
    [
      [rowEarly.event_key, 1_000],
      [legKey, 2_000],
      [rowLate.event_key, 3_000],
    ],
  );
});

test('worker-legacy-migration: ensureImportedLegacyBaseline filters synthetic recovered DBs and supports stamp-only path', async (t) => {
  const sandbox = await createSandbox(t, 'gb-mig-baseline-');

  // 1) All-synthetic events take the stamp-only path
  const { db: synDb, dbPath: synDbPath } = openV3MigrationFixture(sandbox, 'baseline-syn.db');
  const synEvents = [
    makeEvent('syn-1', { db_file: 'recovered_session.db' }),
    makeEvent('syn-2', { db_file: 'recovered_enterprise_session.db' }),
  ];
  ensureImportedLegacyBaseline(synDb, synDbPath, sandbox.join('legacy-syn.json'), synEvents, false);
  assert.equal(Number(synDb.prepare('SELECT COUNT(*) AS n FROM events').get()?.n), 0);
  assert.equal(readLedgerMeta(synDb, 'imported_legacy_stamp'), 'len:2');

  // 2) Mixed synthetic + real events filter out synthetic and strip account identity to legacy
  const { db: mixDb, dbPath: mixDbPath } = openV3MigrationFixture(sandbox, 'baseline-mix.db');
  writeLedgerMeta(mixDb, 'rates_reconciled_rev', '5');
  const realEvent = makeEvent('real-legacy-1', {
    db_file: 'conv-real.db',
    account_id: 'acc-strip',
    account_email: 'strip@example.invalid',
    account_confidence: 'observed',
  });
  const mixed = [makeEvent('syn-skip', { db_file: 'recovered_session.db' }), realEvent];
  ensureImportedLegacyBaseline(mixDb, mixDbPath, sandbox.join('legacy-mix.json'), mixed, false);

  assert.equal(Number(mixDb.prepare('SELECT COUNT(*) AS n FROM events').get()?.n), 1);
  const stored = mixDb
    .prepare('SELECT account_id, account_email, account_confidence, created_seq, updated_seq FROM events WHERE event_key=?')
    .get(realEvent.event_key);
  assert.equal(stored?.account_id, '');
  assert.equal(stored?.account_email, '');
  assert.equal(stored?.account_confidence, 'legacy');
  assert.ok(Number(stored?.created_seq) > 0);
  assert.equal(readLedgerMeta(mixDb, 'rates_reconciled_rev'), null);
  assert.equal(readLedgerMeta(mixDb, 'imported_legacy_stamp'), 'len:2');

  // Idempotent repeat with matching stamp
  ensureImportedLegacyBaseline(mixDb, mixDbPath, sandbox.join('legacy-mix.json'), mixed, false);
  assert.equal(Number(mixDb.prepare('SELECT COUNT(*) AS n FROM event_revisions').get()?.n), 1);

  // 3) Transaction rollback on SQLite trigger error
  const { db: rbDb, dbPath: rbDbPath } = openV3MigrationFixture(sandbox, 'baseline-rb.db');
  rbDb.exec("CREATE TRIGGER abort_baseline_ins BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'baseline_injected_abort'); END;");
  assert.throws(
    () => ensureImportedLegacyBaseline(rbDb, rbDbPath, sandbox.join('legacy-rb.json'), [realEvent], false),
    /baseline_injected_abort/,
  );
  assert.equal(readLedgerMeta(rbDb, 'imported_legacy_stamp'), null);
});

test('worker-legacy-migration: readValidatedLegacyEvents enforces symlink, 64 MiB size budget, and corrupt payload guards', async (t) => {
  const sandbox = await createSandbox(t, 'gb-mig-read-');

  // 1) Missing file returns []
  const missingPath = sandbox.join('does-not-exist.json');
  assert.deepEqual(readValidatedLegacyEvents(missingPath), []);

  // 2) Valid v2 file parses and caches on repeat read, then clears cache when deleted
  const validPath = sandbox.join('valid-legacy.json');
  const validEv = makeEvent('read-valid-1');
  await writeFile(validPath, JSON.stringify({ version: 2, events: [validEv] }));
  const firstRead = readValidatedLegacyEvents(validPath);
  const secondRead = readValidatedLegacyEvents(validPath);
  assert.equal(firstRead.length, 1);
  assert.equal(firstRead, secondRead, 'identical stat should hit in-memory baseline cache');

  // 3) Symlink rejection (skip assertion on Windows if symlink creation lacks privilege)
  const linkPath = sandbox.join('legacy-symlink.json');
  let symlinkCreated = false;
  try {
    await symlink(validPath, linkPath);
    symlinkCreated = true;
  } catch (err) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EINVAL'].includes(err?.code)) {
      throw err;
    }
  }
  if (symlinkCreated) {
    assert.throws(() => readValidatedLegacyEvents(linkPath), /符号链接|symlink|regular|identity|文件/i);
  }

  // 4) 64 MiB size budget guard via mocked fs.lstatSync (no 64 MiB disk allocation)
  const oversizedPath = sandbox.join('oversized-legacy.json');
  await writeFile(oversizedPath, '{}');
  const realStat = fs.lstatSync(oversizedPath);
  const origLstatSync = fs.lstatSync;
  fs.lstatSync = (p, opts) => {
    if (p === oversizedPath) {
      return {
        ...realStat,
        size: 64 * 1024 * 1024 + 1,
        uid: realStat.uid,
        isFile: () => true,
        isSymbolicLink: () => false,
      };
    }
    return origLstatSync(p, opts);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => readValidatedLegacyEvents(oversizedPath), /64|size|budget|预算|体积|过大|上限/i);
  } finally {
    fs.lstatSync = origLstatSync;
    syncBuiltinESMExports();
  }

  // 5) Corrupt version and corrupt event payload
  const badVerPath = sandbox.join('bad-ver-legacy.json');
  await writeFile(badVerPath, JSON.stringify({ version: 99, events: [] }));
  assert.throws(() => readValidatedLegacyEvents(badVerPath), /损坏|corrupt|legacy|格式/i);

  const badEvPath = sandbox.join('bad-ev-legacy.json');
  await writeFile(badEvPath, JSON.stringify({ version: 2, events: [{ event_key: '', model: 123 }] }));
  assert.throws(() => readValidatedLegacyEvents(badEvPath), /损坏|corrupt|legacy|格式/i);

  // Deleting cached validPath clears cache cleanly
  await rm(validPath, { force: true });
  assert.deepEqual(readValidatedLegacyEvents(validPath), []);
});

test('worker-legacy-migration: ensureImportedLegacyRates imports valid profiles, handles empty entries, rejects invalid version, and rolls back invalid entries', async (t) => {
  const sandbox = await createSandbox(t, 'gb-mig-rates-');

  // 1) Valid rates import with both direct price (with intervals) and profiles[p]
  const validDir = sandbox.join('valid-rates');
  fs.mkdirSync(validDir, { recursive: true });
  const dbPath = join(validDir, 'usage-ledger.db');
  const db = new DatabaseSync(dbPath);
  sandbox.register(() => db.close());
  ensureLedgerSchemaInitialized(db, dbPath, 0);
  writeLedgerMeta(db, 'rates_reconciled_rev', '3');

  const k1 = createHash('sha256').update('rate-k1').digest('hex');
  const k2 = createHash('sha256').update('rate-k2').digest('hex');
  await writeFile(
    join(validDir, 'usage-rate-locks.json'),
    JSON.stringify({
      version: 1,
      profiles: [{ input: 1, output: 2, cached: 0.1 }],
      entries: {
        [k1]: { p: 0, usd: 0.5 },
        [k2]: { price: { input: 3, output: 15, cached: 0.3, intervals: [{ from: 0 }] }, usd: 1.25 },
      },
    }),
  );

  ensureImportedLegacyRates(db, dbPath);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM rate_locks').get()?.n), 2);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM rate_changes').get()?.n), 1);
  assert.equal(readLedgerMeta(db, 'rates_reconciled_rev'), null);
  assert.ok(readLedgerMeta(db, 'imported_rates_stamp'));

  // Repeat call short-circuits on matching stamp
  ensureImportedLegacyRates(db, dbPath);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM rate_changes').get()?.n), 1);

  // 2) Empty entries stamp-only path
  const emptyDir = sandbox.join('empty-rates');
  fs.mkdirSync(emptyDir, { recursive: true });
  const emptyDbPath = join(emptyDir, 'usage-ledger.db');
  const emptyDb = new DatabaseSync(emptyDbPath);
  sandbox.register(() => emptyDb.close());
  ensureLedgerSchemaInitialized(emptyDb, emptyDbPath, 0);
  await writeFile(join(emptyDir, 'usage-rate-locks.json'), JSON.stringify({ version: 1, entries: {} }));
  ensureImportedLegacyRates(emptyDb, emptyDbPath);
  assert.equal(Number(emptyDb.prepare('SELECT COUNT(*) AS n FROM rate_changes').get()?.n), 0);
  assert.ok(readLedgerMeta(emptyDb, 'imported_rates_stamp'));

  // 3) Invalid version rejection
  const badVerDir = sandbox.join('bad-ver-rates');
  fs.mkdirSync(badVerDir, { recursive: true });
  const badVerDbPath = join(badVerDir, 'usage-ledger.db');
  const badVerDb = new DatabaseSync(badVerDbPath);
  sandbox.register(() => badVerDb.close());
  ensureLedgerSchemaInitialized(badVerDb, badVerDbPath, 0);
  await writeFile(join(badVerDir, 'usage-rate-locks.json'), JSON.stringify({ version: 2, entries: {} }));
  assert.throws(() => ensureImportedLegacyRates(badVerDb, badVerDbPath), /费率|rate|version|格式|invalid/i);

  // 4) Invalid rate entry triggers transaction rollback (first valid entry must not persist)
  const badEntryDir = sandbox.join('bad-entry-rates');
  fs.mkdirSync(badEntryDir, { recursive: true });
  const badEntryDbPath = join(badEntryDir, 'usage-ledger.db');
  const badEntryDb = new DatabaseSync(badEntryDbPath);
  sandbox.register(() => badEntryDb.close());
  ensureLedgerSchemaInitialized(badEntryDb, badEntryDbPath, 0);
  await writeFile(
    join(badEntryDir, 'usage-rate-locks.json'),
    JSON.stringify({
      version: 1,
      profiles: [{ input: 1, output: 2, cached: 0.1 }],
      entries: {
        [k1]: { p: 0, usd: 0.5 },
        [k2]: { p: 0, usd: -1 },
      },
    }),
  );
  assert.throws(() => ensureImportedLegacyRates(badEntryDb, badEntryDbPath), /费率|rate|entry|invalid|无效/i);
  assert.equal(Number(badEntryDb.prepare('SELECT COUNT(*) AS n FROM rate_locks').get()?.n), 0);
  assert.equal(readLedgerMeta(badEntryDb, 'imported_rates_stamp'), null);
});

