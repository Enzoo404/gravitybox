import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises';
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
import { settlePendingRevalueJournal } from '../dist/usage/revalue-apply.js';
import {
  feesDigest,
  ledgerRevision,
  MAX_RATE_LOCKS_JSON_MIRROR_ROWS,
  readRateMirror,
  removeReceiptTemps,
  replaceFile,
  serializeRateLocks,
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

test('revalue-mirror 与 settlePendingRevalueJournal 全分支与边界守卫', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-revalue-branch-'));
  const dbPath = join(dir, 'usage-ledger-v2.sqlite');
  const ratesPath = join(dir, 'usage-rate-locks.json');
  const reviewsDir = join(dir, 'ledger-reviews');
  const db = createV3Db(dbPath);
  t.after(async () => {
    try {
      db.close();
    } catch {}
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1) readRateMirror: ENOENT -> null; 目录或符号链接拒绝
  assert.equal(readRateMirror(join(dir, 'missing.json')), null);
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

  // 2) 种入 v3 事件与 rate_locks，验证 syncRateLocksJsonMirrorBounded / readRateMirror / feesDigest / ledgerRevision
  const middaySec = Math.floor(new Date(2026, 5, 15, 12, 0, 0, 0).getTime() / 1000);
  insertV3Event(db, { eventKey: 'e-old', timestamp: middaySec - 120, model: 'gemini-3-flash', seq: 1 });
  insertV3Event(db, { eventKey: 'e-new', timestamp: middaySec - 60, model: 'gemini-3-flash', seq: 2 });
  const priceJson = JSON.stringify({ input: 1, output: 2, cached: 0.1 });
  db.prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES (?, ?, ?)').run('e-old', priceJson, 1.0);
  assert.equal(ledgerRevision(db), 2);
  assert.equal(syncRateLocksJsonMirrorBounded(db, ratesPath), true);
  assert.ok(readRateMirror(ratesPath));
  const initialDigest = feesDigest(db);

  // 3) verifyDbLocksMatchSnapshot 覆盖缺失快照、主匹配、companion 冲突校验
  await mkdir(reviewsDir, { recursive: true });
  const previewId = '11111111-2222-4333-8444-555555555555';
  const candPath = join(reviewsDir, `${previewId}-candidate.sqlite`);
  const backupPath = join(reviewsDir, `${previewId}-before.sqlite`);
  const candDb = createV3Db(candPath);
  const backupDb = createV3Db(backupPath);
  try {
    candDb.prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES (?, ?, ?)').run('e-old', priceJson, 1.0);
    backupDb
      .prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES (?, ?, ?)')
      .run('e-old', JSON.stringify({ input: 9, output: 9, cached: 0.9 }), 9.0);
    backupDb.prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES (?, ?, ?)').run('e-stale', priceJson, 2.0);
  } finally {
    candDb.close();
    backupDb.close();
  }
  assert.equal(verifyDbLocksMatchSnapshot(db, join(dir, 'nonexistent.sqlite')), false);
  assert.equal(verifyDbLocksMatchSnapshot(db, candPath, backupPath), true);
  assert.equal(verifyDbLocksMatchSnapshot(db, backupPath, candPath), false);

  // 4) settlePendingRevalueJournal: 无日志 / 损坏 JSON / 非法 UUID / 已 settled 均返回 settled:false
  assert.deepEqual(settlePendingRevalueJournal(db, dbPath), { settled: false });
  db.prepare("INSERT OR REPLACE INTO ledger_meta(key, value) VALUES ('revalue_journal', ?)").run('{bad-json');
  assert.deepEqual(settlePendingRevalueJournal(db, dbPath), { settled: false });
  db.prepare("INSERT OR REPLACE INTO ledger_meta(key, value) VALUES ('revalue_journal', ?)").run(
    JSON.stringify({ previewId: 'not-a-uuid', phase: 'applied' }),
  );
  assert.deepEqual(settlePendingRevalueJournal(db, dbPath), { settled: false });
  db.prepare("INSERT OR REPLACE INTO ledger_meta(key, value) VALUES ('revalue_journal', ?)").run(
    JSON.stringify({ previewId, phase: 'applied', settled: true }),
  );
  assert.deepEqual(settlePendingRevalueJournal(db, dbPath), { settled: false });

  // 5) restored 阶段回执文件 ENOENT 时自动标记 settled:true
  db.prepare("INSERT OR REPLACE INTO ledger_meta(key, value) VALUES ('revalue_journal', ?)").run(
    JSON.stringify({
      previewId,
      phase: 'restored',
      sourceRevision: 1,
      sourceFeesDigest: initialDigest,
      appliedFeesDigest: initialDigest,
      completedAt: new Date().toISOString(),
    }),
  );
  assert.deepEqual(settlePendingRevalueJournal(db, dbPath), { settled: true, previewId });

  // 6) applied 阶段：无效 schema / 路径逃逸 / 摘要不匹配抛错
  const receiptPath = join(reviewsDir, `${previewId}.json`);
  const setAppliedJournal = (overrides = {}) => {
    db.prepare("INSERT OR REPLACE INTO ledger_meta(key, value) VALUES ('revalue_journal', ?)").run(
      JSON.stringify({
        previewId,
        phase: 'applied',
        sourceRevision: 1,
        sourceFeesDigest: 'old',
        appliedFeesDigest: initialDigest,
        completedAt: new Date().toISOString(),
        ...overrides,
      }),
    );
  };
  await writeFile(receiptPath, JSON.stringify({ schema: 999 }));
  setAppliedJournal();
  assert.throws(() => settlePendingRevalueJournal(db, dbPath));

  await writeFile(
    receiptPath,
    JSON.stringify({ schema: 1, previewId, backup: '/tmp/evil.sqlite', candidate: candPath, rateDigest: 'x' }),
  );
  setAppliedJournal();
  assert.throws(() => settlePendingRevalueJournal(db, dbPath));

  await writeFile(
    receiptPath,
    JSON.stringify({ schema: 1, previewId, backup: backupPath, candidate: candPath, rateDigest: 'x' }),
  );
  setAppliedJournal({ appliedFeesDigest: 'mismatch', sourceRevision: 999 });
  assert.throws(() => settlePendingRevalueJournal(db, dbPath));

  // 7) 正常结算（精确 digest 命中）与后续新入账后的 post-commit snapshot 校验结算，并清理临时回执文件
  await writeFile(join(reviewsDir, `${previewId}.json.123.tmp`), 'tmp');
  setAppliedJournal();
  assert.deepEqual(settlePendingRevalueJournal(db, dbPath), { settled: true, previewId });
  const settledReceipt = JSON.parse(await readFile(receiptPath, 'utf8'));
  assert.equal(settledReceipt.settled, true);

  // 追加新事件使 feesDigest 改变但快照匹配 -> 走 canVerifyPostCommit 分支成功结算
  insertV3Event(db, { eventKey: 'e-after', timestamp: middaySec, model: 'gemini-3-flash', seq: 3 });
  db.prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES (?, ?, ?)').run('e-after', priceJson, 1.0);
  setAppliedJournal({ appliedFeesDigest: initialDigest, sourceRevision: 2 });
  assert.deepEqual(settlePendingRevalueJournal(db, dbPath), { settled: true, previewId });

  removeReceiptTemps(reviewsDir, previewId);
});

test('revalue-mirror: 非 ENOENT、64MiB 预算超限、replaceFile 失败清理、50k 行镜像上限与 companion 残留拒绝', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-revalue-mirror-ext-'));
  const dbPath = join(dir, 'main.sqlite');
  const db = createV3Db(dbPath);
  t.after(async () => {
    try {
      db.close();
    } catch {}
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 1) lstatSync 非 ENOENT 错误透传（POSIX 以普通文件作为父路径触发 ENOTDIR；跨平台校验空字节非法路径与目录拒绝）
  const regularFile = join(dir, 'plain.json');
  await writeFile(regularFile, '{}');
  if (process.platform !== 'win32') {
    assert.throws(() => readRateMirror(join(regularFile, 'child.json')), (err) => err?.code === 'ENOTDIR');
  }
  assert.throws(() => readRateMirror(join(dir, 'invalid\0name')));
  assert.throws(() => readRateMirror(dir));

  // 2) openSync 非 ENOENT（EACCES）错误透传（非 root POSIX）
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const unreadable = join(dir, 'unreadable.json');
    await writeFile(unreadable, '{"version":1}');
    await chmod(unreadable, 0o000);
    try {
      assert.throws(() => readRateMirror(unreadable), (err) => err?.code === 'EACCES');
    } finally {
      await chmod(unreadable, 0o600).catch(() => {});
    }
  }

  // 3) 超过 64 MiB 预算的稀疏文件必须立即拒绝
  const hugeMirror = join(dir, 'huge-rates.json');
  await writeFile(hugeMirror, '');
  await truncate(hugeMirror, 64 * 1024 * 1024 + 1);
  assert.throws(() => readRateMirror(hugeMirror));

  // 4) replaceFile: beforeReplace 回调执行，rename 遇到目标为非空目录时抛错并清理 .tmp
  const targetDir = join(dir, 'nonempty-dir');
  await mkdir(targetDir);
  await writeFile(join(targetDir, 'keep.txt'), 'keep');
  let beforeCalls = 0;
  assert.throws(() =>
    replaceFile(targetDir, 'data', () => {
      beforeCalls += 1;
    }),
  );
  assert.equal(beforeCalls, process.platform === 'win32' ? 7 : 1);

  // 5) serializeRateLocks 复用相同 unit_price profile；verifyDbLocksMatchSnapshot 无 companion 与 companion 残留拒绝
  const pJson = JSON.stringify({ input: 2, output: 10, cached: 0.2 });
  db.prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES (?, ?, ?)').run('k-1', pJson, 0.5);
  db.prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES (?, ?, ?)').run('k-2', pJson, 0.75);
  const serialized = JSON.parse(serializeRateLocks(db).toString('utf8'));
  assert.equal(serialized.profiles.length, 1, '相同费率应复用单一 profile 索引');
  assert.equal(serialized.entries['k-1'].p, 0);
  assert.equal(serialized.entries['k-2'].p, 0);

  const snapPath = join(dir, 'snap.sqlite');
  const compPath = join(dir, 'comp.sqlite');
  const snapDb = createV3Db(snapPath);
  const compDb = createV3Db(compPath);
  try {
    snapDb.prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES (?, ?, ?)').run('k-1', pJson, 0.5);
    compDb.prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES (?, ?, ?)').run('k-1', pJson, 0.5);
    // k-2 仅存在于 companion backup 而不在 snap 中，且主库仍保留 k-2 -> 触发 staleRestored 拒绝
    compDb.prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES (?, ?, ?)').run('k-2', pJson, 0.75);
  } finally {
    snapDb.close();
    compDb.close();
  }
  // 无 companion 参数（或 companion 不存在）时仅比对主快照
  assert.equal(verifyDbLocksMatchSnapshot(db, snapPath), true);
  // 带 companion 且主库残留已删键 k-2 时必须返回 false
  assert.equal(verifyDbLocksMatchSnapshot(db, snapPath, compPath), false);
  // companion 为非 SQLite 目录或损坏导致第二次 ATTACH 失败时，必须安全 DETACH chk_snap 供后续重试
  const badCompDir = join(dir, 'comp-is-dir');
  await mkdir(badCompDir);
  assert.equal(verifyDbLocksMatchSnapshot(db, snapPath, badCompDir), false);
  const corruptCompFile = join(dir, 'comp-corrupt.sqlite');
  await writeFile(corruptCompFile, 'not-a-valid-sqlite-database');
  assert.throws(() => verifyDbLocksMatchSnapshot(db, snapPath, corruptCompFile));
  assert.equal(verifyDbLocksMatchSnapshot(db, snapPath), true, '第二次 ATTACH 失败后 chk_snap 不得泄漏滞留');

  // 无 rate_profiles 表的极简主库同样支持 verifyDbLocksMatchSnapshot
  const plainDb = new DatabaseSync(':memory:');
  try {
    plainDb.exec('CREATE TABLE rate_locks(event_key TEXT PRIMARY KEY, unit_price TEXT NOT NULL, usd REAL NOT NULL)');
    plainDb.prepare('INSERT INTO rate_locks VALUES (?, ?, ?)').run('k-1', pJson, 0.5);
    assert.equal(verifyDbLocksMatchSnapshot(plainDb, snapPath), true);
  } finally {
    plainDb.close();
  }

  // 6) removeReceiptTemps: 不传 id 全量清理匹配项、忽略非匹配项、目录不存在静默容错
  const revDir = join(dir, 'reviews');
  await mkdir(revDir);
  const uuidA = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const uuidB = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
  await writeFile(join(revDir, `${uuidA}.json.1.tmp`), 'a');
  await writeFile(join(revDir, `${uuidB}.json.2.tmp`), 'b');
  await writeFile(join(revDir, 'keep.json'), 'keep');
  removeReceiptTemps(revDir, uuidA);
  assert.equal(readRateMirror(join(revDir, `${uuidA}.json.1.tmp`)), null);
  assert.ok(readRateMirror(join(revDir, `${uuidB}.json.2.tmp`)));
  removeReceiptTemps(revDir);
  assert.equal(readRateMirror(join(revDir, `${uuidB}.json.2.tmp`)), null);
  assert.ok(readRateMirror(join(revDir, 'keep.json')));
  removeReceiptTemps(join(dir, 'nonexistent-reviews'));

  // 7) syncRateLocksJsonMirrorBounded 超过 50,000 行阈值时返回 false 不写镜像
  const hugeDb = new DatabaseSync(':memory:');
  try {
    hugeDb.exec('CREATE TABLE rate_locks(event_key TEXT PRIMARY KEY, unit_price TEXT NOT NULL, usd REAL NOT NULL)');
    hugeDb.exec('BEGIN');
    const ins = hugeDb.prepare('INSERT INTO rate_locks VALUES (?, ?, ?)');
    for (let i = 0; i <= MAX_RATE_LOCKS_JSON_MIRROR_ROWS; i += 1) {
      ins.run(`k-${i}`, pJson, 0.01);
    }
    hugeDb.exec('COMMIT');
    const mirrorPath = join(dir, 'bounded-skipped.json');
    assert.equal(syncRateLocksJsonMirrorBounded(hugeDb, mirrorPath), false);
    assert.equal(readRateMirror(mirrorPath), null);
  } finally {
    hugeDb.close();
  }
});
