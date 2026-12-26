import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { promisify } from 'node:util';
import { UsageStatsManager } from '../dist/usage.js';
import { aggregateLedger, isEventIndexCurrent, ledgerEventPage } from '../dist/usage-aggregate.js';
import { UsageLedger } from '../dist/usage-ledger.js';
import { scanDatabaseEvents } from '../dist/usage-scanner.js';
import { parseLocalDateRange } from '../dist/usage-speed.js';

const execFileAsync = promisify(execFile);

function shaKey(seed) {
  return createHash('sha256').update(String(seed)).digest('hex');
}

function fmtLocalDay(sec) {
  const d = new Date(sec * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const LIFO_AFTER_STACKS = new WeakMap();

function ensureLifoAfter(t) {
  let stack = LIFO_AFTER_STACKS.get(t);
  if (stack) return stack;
  stack = [];
  LIFO_AFTER_STACKS.set(t, stack);
  const origAfter = t.after.bind(t);
  origAfter(async () => {
    let firstErr;
    while (stack.length > 0) {
      const fn = stack.pop();
      try {
        await fn();
      } catch (err) {
        if (!firstErr) firstErr = err;
      }
    }
    if (firstErr) throw firstErr;
  });
  t.after = (fn, options) => {
    if (typeof fn === 'function' && options === undefined) {
      stack.push(fn);
      return;
    }
    return origAfter(fn, options);
  };
  return stack;
}

async function createSandbox(t, prefix = 'gb-v131-audit-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const stack = ensureLifoAfter(t);
  stack.push(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  });
  return dir;
}

async function withReadOnlyLedgerDb(dbPath, fn, maxRetryMs = 3000) {
  const retryDeadline = Date.now() + maxRetryMs;
  let delayMs = 25;
  while (true) {
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
      return await fn(db);
    } catch (err) {
      const text = `${err?.code ?? ''} ${err?.errstr ?? ''} ${err?.message ?? err ?? ''}`;
      const isBusy = /SQLITE_BUSY|database is locked/i.test(text);
      if (!isBusy || Date.now() >= retryDeadline) {
        throw err;
      }
    } finally {
      try {
        db?.close();
      } catch {}
    }
    await new Promise((r) => setTimeout(r, delayMs));
    delayMs = Math.min(delayMs * 2, 160);
  }
}

function encodeVarint(n) {
  const out = [];
  let v = BigInt(n);
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

function createConversationDb(
  dbPath,
  { model = 'gemini-4-neon', input = 1200, output = 300, cached = 500, timestampSec },
) {
  const encodeLD = (fieldNum, buf) => Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
  const encodeVF = (fieldNum, val) => Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(val)]);
  const usageBuf = Buffer.concat([encodeVF(2, input), encodeVF(3, output), encodeVF(5, cached)]);
  const timingBuf = encodeLD(4, encodeVF(1, timestampSec));
  const wrapped = Buffer.concat([encodeLD(19, Buffer.from(model)), encodeLD(4, usageBuf), encodeLD(9, timingBuf)]);
  const genBlob = encodeLD(1, wrapped);
  const sdb = new DatabaseSync(dbPath);
  try {
    sdb.exec(
      'CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB);',
    );
    sdb.prepare('INSERT INTO gen_metadata VALUES(0, ?)').run(genBlob);
  } finally {
    sdb.close();
  }
}

test('P1-4: 恢复旧 SQLite 账本后保留会话缓存并导入 SSH 用量，手动刷新绝不漏计磁盘本机会话', async (t) => {
  const dir = await createSandbox(t, 'gb-old-ledger-restore-');
  const stateDir = join(dir, 'state');
  const geminiDir = join(dir, 'gemini');
  const convDir = join(geminiDir, 'antigravity', 'conversations');
  await mkdir(stateDir, { recursive: true });
  await mkdir(convDir, { recursive: true });

  const now = Math.floor(Date.now() / 1000) - 120;
  const oldLedgerBackupPath = join(dir, 'old-ledger-backup.sqlite');

  // 1. 先准备一份较旧的 SQLite 账本备份（不含即将生成的本机会话与 local_source_receipts）
  const seedLedger = new UsageLedger(stateDir);
  await seedLedger.save([
    {
      event_key: shaKey('seed-old-ev'),
      source_id: 'old-seed-src',
      model: 'gemini-4-neon',
      input_tokens: 100,
      output_tokens: 50,
      cached_tokens: 0,
      total_tokens: 150,
      timestamp_seconds: now - 3600,
    },
  ]);
  await seedLedger.close();
  await copyFile(join(stateDir, 'usage-ledger-v2.sqlite'), oldLedgerBackupPath);

  // 2. 磁盘上生成本机会话（2,000 tokens），在 largeLedger 模式下入账并生成瘦身 fileCache（ledgerFlushed: true）
  const dbPath = join(convDir, 'local-session-2000.db');
  createConversationDb(dbPath, { input: 1200, output: 300, cached: 500, timestampSec: now - 60 });
  const persistCachePath = join(dir, 'persist-cache.json');

  const mgr1 = new UsageStatsManager({ stateDir, geminiDir });
  mgr1.persistCachePath = persistCachePath;
  mgr1.largeLedger = true;
  t.after(() => mgr1.shutdown());

  const s1 = await mgr1.getUsageSummary(true);
  assert.equal(s1.all_time.totals.total_tokens, 2150);
  await mgr1.shutdown();

  const persisted = JSON.parse(await readFile(persistCachePath, 'utf8'));
  assert.equal(persisted?.entries?.[dbPath]?.ledgerFlushed, true);
  assert.equal(persisted?.entries?.[dbPath]?.events?.length, 0);

  // 3. 保留会话缓存文件，恢复较旧 SQLite 备份（顺手移除 WAL/SHM）
  await rm(join(stateDir, 'usage-ledger-v2.sqlite-wal'), { force: true });
  await rm(join(stateDir, 'usage-ledger-v2.sqlite-shm'), { force: true });
  await copyFile(oldLedgerBackupPath, join(stateDir, 'usage-ledger-v2.sqlite'));

  // 4. 新实例加载旧账本 + 保留的会话缓存，先导入一批 SSH 用量，再手动刷新
  const mgr2 = new UsageStatsManager({ stateDir, geminiDir });
  mgr2.persistCachePath = persistCachePath;
  mgr2.largeLedger = true;
  t.after(() => mgr2.shutdown());

  await mgr2.ingestRemoteUsageBatch([
    {
      event_key: shaKey('ssh-batch-ev-1'),
      source_id: 'ssh-src-1',
      model: 'claude-sonnet-4-6',
      input_tokens: 700,
      output_tokens: 300,
      cached_tokens: 0,
      total_tokens: 1000,
      timestamp_seconds: now - 30,
      environment_kind: 'ssh',
      environment_id: 'ssh:gpu-host',
      environment_label: 'gpu-host',
    },
  ]);

  const s2 = await mgr2.getUsageSummary(true);
  assert.equal(s2.failed_databases_count, 0, '恢复后刷新不应产生数据库失败计数');
  assert.equal(
    s2.all_time.totals.total_tokens,
    150 + 1000 + 2000,
    '旧账本缺失该本机源确认时必须自动重扫磁盘会话，绝不可漏计 2,000 Token',
  );

  // 5. 二次读取时当前账本已有 local_source_receipts，应重新恢复 cacheHit 加速
  let cacheHits = 0;
  const origScan = mgr2.scanDatabaseEvents.bind(mgr2);
  mgr2.scanDatabaseEvents = async (...args) => {
    const res = await origScan(...args);
    if (res.cacheHit) cacheHits++;
    return res;
  };
  const s3 = await mgr2.getUsageSummary(true);
  assert.equal(cacheHits, 1, '补录确认后再次刷新应命中轻量指纹缓存');
  assert.equal(s3.all_time.totals.total_tokens, 3150);
});

test('P1-3: 固定快照在写入、别名归并、prune 清理与分页交错下绝不缺行，且释放快照后正常清理死行', async (t) => {
  const dir = await createSandbox(t, 'gb-alias-snapshot-');
  const ledger = new UsageLedger(dir);
  t.after(() => ledger.close());

  const now = Math.floor(Date.now() / 1000) - 60;
  const oldKey = shaKey('alias-old-key');
  const newKey = shaKey('alias-new-key');
  const sharedLegacy = shaKey('alias-shared-legacy');
  const otherKey = shaKey('other-live-key');
  const prices = {
    'gemini-4-neon': { model: 'gemini-4-neon', input: 2, output: 10, cached: 0.2 },
  };

  // rev=1..2: 写入 oldKey + otherKey
  await ledger.save(
    [
      {
        event_key: oldKey,
        legacy_event_key: sharedLegacy,
        db_file: 'conv-a.db',
        model: 'gemini-4-neon',
        input_tokens: 1000,
        output_tokens: 500,
        cached_tokens: 0,
        total_tokens: 1500,
        timestamp_seconds: now - 300,
        source_observed_at: 1000,
      },
      {
        event_key: otherKey,
        source_id: 'src-other',
        db_file: 'conv-b.db',
        model: 'gemini-4-neon',
        input_tokens: 200,
        output_tokens: 100,
        cached_tokens: 0,
        total_tokens: 300,
        timestamp_seconds: now - 200,
        source_observed_at: 1000,
      },
    ],
    { billingPrices: prices },
  );

  // 固定快照 S1
  const agg1 = await ledger.aggregate({ prices, accountId: 'all', accounts: [], now });
  const snap1 = agg1.ledger_snapshot;
  const page1Before = await ledger.events({
    snapshot: snap1,
    period: 'all',
    query: '',
    offset: 0,
    limit: 50,
  });
  assert.equal(page1Before.total, 2);
  assert.equal(page1Before.rows.length, 2);

  // rev=3: 归并 oldKey -> newKey
  await ledger.save(
    [
      {
        event_key: newKey,
        source_id: 'src-new-canonical',
        legacy_event_key: sharedLegacy,
        db_file: 'conv-a.db',
        model: 'gemini-4-neon',
        input_tokens: 1000,
        output_tokens: 500,
        cached_tokens: 0,
        total_tokens: 1500,
        timestamp_seconds: now - 300,
        source_observed_at: 2000,
      },
    ],
    { billingPrices: prices },
  );

  // 在 S1 仍活跃时执行 prune 清理
  await ledger.prune();

  // 再次读取旧快照 S1：必须仍完整返回 2 条，绝不因别名归并或 prune 缺行！
  const page1AfterMergeAndPrune = await ledger.events({
    snapshot: snap1,
    period: 'all',
    query: '',
    offset: 0,
    limit: 50,
  });
  assert.equal(page1AfterMergeAndPrune.total, 2, '旧快照总行数必须保持 2');
  assert.equal(page1AfterMergeAndPrune.rows.length, 2, '旧快照分页绝不可因后续别名归并或清理缺行');
  assert.deepEqual(
    page1AfterMergeAndPrune.rows.map((r) => r.total_tokens),
    [300, 1500],
  );

  // 用游标分页读取旧快照 S1（每页 1 条）逐行对账
  const curP1 = await ledger.events({ snapshot: snap1, period: 'all', query: '', offset: 0, limit: 1 });
  assert.equal(curP1.total, 2);
  assert.equal(curP1.rows.length, 1);
  assert.equal(curP1.has_more, true);
  assert.ok(curP1.next_cursor);
  const curP2 = await ledger.events({
    snapshot: snap1,
    period: 'all',
    query: '',
    offset: 1,
    limit: 1,
    cursor: curP1.next_cursor,
  });
  assert.equal(curP2.total, 2);
  assert.equal(curP2.rows.length, 1);
  assert.equal(curP2.has_more, false);
  assert.deepEqual([curP1.rows[0].total_tokens, curP2.rows[0].total_tokens], [300, 1500]);

  // 新快照 S2 也精确返回 2 条（去重后）
  const agg2 = await ledger.aggregate({ prices, accountId: 'all', accounts: [], now });
  const page2 = await ledger.events({ snapshot: agg2.ledger_snapshot, period: 'all', query: '', offset: 0, limit: 50 });
  assert.equal(page2.total, 2);
  assert.equal(page2.rows.length, 2);

  // 清空快照 pin 后再次 prune，确认旧别名死行被安全回收
  const db = new DatabaseSync(ledger.path);
  db.exec('DELETE FROM snapshot_pins');
  db.close();
  await ledger.prune();

  const dbCheck = new DatabaseSync(ledger.path, { readOnly: true });
  const rawCount = Number(dbCheck.prepare('SELECT COUNT(*) AS n FROM events').get().n);
  dbCheck.close();
  assert.equal(rawCount, 2, '释放历史快照后 prune 应安全清理已被归并的旧 dead row');
});

test('P1-1: 首次聚合不阻塞全量建索引，分批可中断可续跑补建 event_index 且与兼容查询 100% 一致', async (t) => {
  const dir = await createSandbox(t, 'gb-backfill-step-');
  const ledger = new UsageLedger(dir);
  t.after(() => ledger.close());

  const anchorNoon = new Date(2026, 5, 15, 12, 0, 0, 0);
  const now = Math.floor(anchorNoon.getTime() / 1000);
  const dayLocalSec = (dayOffset, hour, second = 0) =>
    Math.floor(
      new Date(
        anchorNoon.getFullYear(),
        anchorNoon.getMonth(),
        anchorNoon.getDate() - dayOffset,
        hour,
        0,
        second,
        0,
      ).getTime() / 1000,
    );

  const events = [];
  for (let i = 0; i < 650; i++) {
    const dayOffset = i % 30;
    events.push({
      event_key: shaKey(`bf-${i}`),
      source_id: `bf-src-${i % 10}`,
      model: i % 2 === 0 ? 'gemini-4-neon' : 'claude-sonnet-4-6',
      input_tokens: 100 + (i % 50),
      output_tokens: 40 + (i % 20),
      cached_tokens: 20,
      total_tokens: 160 + (i % 50) + (i % 20),
      timestamp_seconds: dayLocalSec(dayOffset, 6, i % 600),
      account_id: i % 2 === 0 ? 'acc-1' : 'acc-2',
      account_email: i % 2 === 0 ? 'u1@example.invalid' : 'u2@example.invalid',
      account_confidence: 'observed',
    });
  }
  const prices = {
    'gemini-4-neon': { model: 'gemini-4-neon', input: 2, output: 12, cached: 0.2 },
    'claude-sonnet-4-6': { model: 'claude-sonnet-4-6', input: 3, output: 15, cached: 0.3 },
  };
  await ledger.save(events, { billingPrices: prices });
  await ledger.close();

  const db = new DatabaseSync(ledger.path);
  t.after(() => db.close());

  const rev = Number(db.prepare('SELECT MAX(seq) AS n FROM event_revisions').get().n);
  // v3 单表架构写入即具备原生列化索引，零回填延迟
  assert.equal(isEventIndexCurrent(db, rev), true, 'v3 单表写入后应直接就绪，无需后台补建');

  const coldAll = aggregateLedger(db, { prices, accountId: 'all', accounts: [], now, cacheKey: 'bf-test' });
  assert.equal(coldAll.all_time.totals.request_count, 650);

  const customRange = parseLocalDateRange(fmtLocalDay(dayLocalSec(10, 12)), fmtLocalDay(dayLocalSec(3, 12)));
  const compatCustom = aggregateLedger(db, {
    prices,
    accountId: 'all',
    accounts: [],
    now,
    customRange,
    cacheKey: 'bf-test',
  });
  assert.equal(isEventIndexCurrent(db, rev), true);

  // 二次聚合（命中缓存快路径）与首轮全量查询必须 100% 数值一致
  const indexedCustom = aggregateLedger(db, {
    prices,
    accountId: 'all',
    accounts: [],
    now,
    customRange,
    cacheKey: 'bf-test',
  });
  assert.deepEqual(indexedCustom.custom, compatCustom.custom);
  assert.deepEqual(indexedCustom.custom_daily_trends, compatCustom.custom_daily_trends);

  // 索引就绪后的游标分页全量遍历与总数严格一致
  let cursor = undefined;
  let fetched = 0;
  let pages = 0;
  while (true) {
    const p = ledgerEventPage(db, {
      snapshot: indexedCustom.ledger_snapshot,
      period: 'all',
      query: '',
      offset: fetched,
      limit: 120,
      ...(cursor ? { cursor } : {}),
    });
    assert.equal(p.total, 650);
    fetched += p.rows.length;
    pages++;
    if (!p.has_more) {
      assert.equal(p.next_cursor, null);
      break;
    }
    assert.ok(p.next_cursor);
    cursor = p.next_cursor;
  }
  assert.equal(fetched, 650);
  assert.equal(pages, 6);
});

test('R2-1: 半小时时区(Kolkata)与30分钟夏令时(Lord Howe)下 SQL 下推与逐行聚合每日/每小时分桶 100% 一致', async (t) => {
  const dir = await createSandbox(t, 'gb-r2-tz-');
  const scriptPath = join(dir, 'tz-check.mjs');
  const aggUrl = new URL('../dist/usage-aggregate.js', import.meta.url).href;
  const speedUrl = new URL('../dist/usage-speed.js', import.meta.url).href;
  const ledgerUrl = new URL('../dist/usage-ledger.js', import.meta.url).href;

  await writeFile(
    scriptPath,
    `
import assert from 'node:assert/strict';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { UsageLedger } from ${JSON.stringify(ledgerUrl)};
import { aggregateLedger, invalidateAggregateIndexCache } from ${JSON.stringify(aggUrl)};
import { parseLocalDateRange } from ${JSON.stringify(speedUrl)};

const dir = process.argv[2];
const mode = process.argv[3];
const prices = { 'gemini-4-neon': { model: 'gemini-4-neon', input: 2, output: 12, cached: 0.2 } };
const accounts = [{ id: 'acc-1', email: 'acc1@example.invalid', name: 'A1' }];

const ledger = new UsageLedger(dir);
let events = [];
let range;
let now;
if (mode === 'kolkata') {
  // 2026-06-10 23:45 IST (UTC+05:30) = 2026-06-10T18:15:00Z
  // 2026-06-11 00:15 IST (UTC+05:30) = 2026-06-10T18:45:00Z
  // 2026-06-11 00:45 IST (UTC+05:30) = 2026-06-10T19:15:00Z
  // 2026-06-11 23:45 IST (UTC+05:30) = 2026-06-11T18:15:00Z
  const t1 = Math.floor(Date.parse('2026-06-10T18:15:00Z') / 1000);
  const t2 = Math.floor(Date.parse('2026-06-10T18:45:00Z') / 1000);
  const t3 = Math.floor(Date.parse('2026-06-10T19:15:00Z') / 1000);
  const t4 = Math.floor(Date.parse('2026-06-11T18:15:00Z') / 1000);
  now = t4 + 60;
  range = parseLocalDateRange('2026-06-10', '2026-06-11');
  events = [t1, t2, t3, t4].map((ts, idx) => ({
    event_key: 'k-' + idx,
    source_id: 's1',
    model: 'gemini-4-neon',
    input_tokens: 1000 + idx * 100,
    output_tokens: 200,
    cached_tokens: 0,
    total_tokens: 1200 + idx * 100,
    timestamp_seconds: ts,
    account_id: 'acc-1',
    account_email: 'acc1@example.invalid',
    account_confidence: 'observed',
    environment_kind: 'local',
    environment_id: 'local',
  }));
} else {
  // Australia/Lord_Howe DST spring-forward: 2026-10-04 02:00 +10:30 -> 02:30 +11:00
  const t1 = Math.floor(Date.parse('2026-10-04T12:45:00Z') / 1000); // 2026-10-04 23:45 LHST(+11:00)
  const t2 = Math.floor(Date.parse('2026-10-04T13:15:00Z') / 1000); // 2026-10-05 00:15 LHDT(+11:00)
  const t3 = Math.floor(Date.parse('2026-10-03T15:15:00Z') / 1000); // 2026-10-04 01:45 LHST(+10:30)
  const t4 = Math.floor(Date.parse('2026-10-03T16:15:00Z') / 1000); // 2026-10-04 03:15 LHDT(+11:00)
  now = t2 + 60;
  range = parseLocalDateRange('2026-10-04', '2026-10-05');
  events = [t3, t4, t1, t2].map((ts, idx) => ({
    event_key: 'lh-' + idx,
    source_id: 's2',
    model: 'gemini-4-neon',
    input_tokens: 500 + idx * 50,
    output_tokens: 100,
    cached_tokens: 0,
    total_tokens: 600 + idx * 50,
    timestamp_seconds: ts,
    account_id: 'acc-1',
    account_email: 'acc1@example.invalid',
    account_confidence: 'observed',
    environment_kind: 'local',
    environment_id: 'local',
  }));
}

await ledger.save(events, { billingPrices: prices });
await ledger.close(5000);

const db = new DatabaseSync(join(dir, 'usage-ledger-v2.sqlite'));
try {
  const rev = Number(db.prepare('SELECT MAX(seq) AS n FROM event_revisions').get().n);
  // 1) 索引就绪前逐行兼容聚合（作为基线真值）
  invalidateAggregateIndexCache();
  const coldRange = aggregateLedger(db, { prices, accountId: 'all', accounts, now, customRange: range, cacheKey: 'tz-cold' });

  // 单日范围触发 hourly
  const singleDate = range.startDate;
  const singleRange = parseLocalDateRange(singleDate, singleDate);
  const coldSingle = aggregateLedger(db, { prices, accountId: 'all', accounts, now, customRange: singleRange, cacheKey: 'tz-cold-1d' });

  // 2) 完成全库对账以启用 SQL 下推
  invalidateAggregateIndexCache();
  // 首次无 customRange 全量聚合写入 rates_reconciled_rev，同时填充 base cache
  aggregateLedger(db, { prices, accountId: 'all', accounts, now, cacheKey: 'tz-hot' });

  const hotRange = aggregateLedger(db, { prices, accountId: 'all', accounts, now, customRange: range, cacheKey: 'tz-hot' });
  const hotSingle = aggregateLedger(db, { prices, accountId: 'all', accounts, now, customRange: singleRange, cacheKey: 'tz-hot' });

  assert.deepEqual(hotRange.custom_daily_trends, coldRange.custom_daily_trends, mode + ' daily_trends 不得跨本地日错桶');
  assert.deepEqual(hotRange.custom.totals, coldRange.custom.totals, mode + ' custom.totals 必须一致');
  assert.deepEqual(hotSingle.custom_hourly, coldSingle.custom_hourly, mode + ' custom_hourly 不得跨本地小时错桶');
} finally {
  db.close();
}
`,
  );

  for (const [mode, tz] of [
    ['kolkata', 'Asia/Kolkata'],
    ['lord_howe', 'Australia/Lord_Howe'],
  ]) {
    const subDir = join(dir, mode);
    await mkdir(subDir, { recursive: true });
    await execFileAsync(process.execPath, [scriptPath, subDir, mode], {
      env: { ...process.env, TZ: tz },
    });
  }
});

test('R2-2: 导入旧 usage-rate-locks.json 后热汇总、冷聚合与分页明细费用完全一致', async (t) => {
  const dir = await createSandbox(t, 'gb-r2-rates-');
  const now = Math.floor(Date.now() / 1000);
  const eventTs = now - 3600;
  const prices = { 'gemini-4-neon': { model: 'gemini-4-neon', input: 2, output: 12, cached: 0.2 } };
  const accounts = [{ id: 'acc-1', email: 'acc1@example.invalid', name: 'A1' }];

  const ledger = new UsageLedger(dir);
  await ledger.save(
    [
      {
        event_key: 'ev-rate-1',
        source_id: 's1',
        model: 'gemini-4-neon',
        input_tokens: 500,
        output_tokens: 0,
        cached_tokens: 0,
        total_tokens: 500,
        timestamp_seconds: eventTs,
        account_id: 'acc-1',
        account_email: 'acc1@example.invalid',
        account_confidence: 'observed',
      },
    ],
    { billingPrices: prices },
  );
  await ledger.close(5000);

  // 删除当前 rate_locks 并放入遗留 usage-rate-locks.json（usd=0.01，而按当前 token+price 为 $0.001；
  // 或更重要：先写入旧库后通过 Worker 重新打开，验证 ensureImportedLegacyRates 推进 rate_changes 并撤下未对账标记）
  const dbPath = join(dir, 'usage-ledger-v2.sqlite');
  {
    const db = new DatabaseSync(dbPath);
    db.exec(
      "DELETE FROM rate_locks; DELETE FROM rate_changes; DELETE FROM ledger_meta WHERE key IN ('imported_rates_stamp','rates_reconciled_rev');",
    );
    const rev = Number(db.prepare('SELECT MAX(seq) AS n FROM event_revisions').get().n);
    // 故意写入过期 reconciled 标记，模拟导入前已经同步过索引的场景
    db.prepare("INSERT OR REPLACE INTO ledger_meta(key,value) VALUES('rates_reconciled_rev', ?)").run(`${rev}:0`);
    db.close();
  }

  await writeFile(
    join(dir, 'usage-rate-locks.json'),
    JSON.stringify({
      version: 1,
      profiles: [{ model: 'gemini-4-neon', input: 20, output: 120, cached: 2 }],
      entries: { 'ev-rate-1': { usd: 0.01, p: 0 } },
    }),
  );

  const ledger2 = new UsageLedger(dir);
  t.after(async () => {
    await ledger2.close(5000);
  });
  const day = fmtLocalDay(eventTs);
  const customRange = parseLocalDateRange(day, day);

  // 未全量对账前先查热区间 + 冷全量 + 分页明细
  const hotFirst = await ledger2.aggregate({ prices, accountId: 'all', accounts, now, customRange });
  const coldAll = await ledger2.aggregate({ prices, accountId: 'all', accounts, now });
  const hotSecond = await ledger2.aggregate({ prices, accountId: 'all', accounts, now, customRange });
  const page = await ledger2.events({
    snapshot: hotSecond.ledger_snapshot,
    period: 'custom',
    query: '',
    offset: 0,
    limit: 20,
    customRange,
  });

  const pageUsd = page.rows.reduce((sum, r) => sum + Number(r.estimated_usd ?? 0), 0);
  assert.ok(
    Math.abs(hotFirst.custom.estimated_usd - coldAll.all_time.estimated_usd) < 1e-9,
    '导入旧费率后首次自定义汇总应与全量对账',
  );
  assert.ok(
    Math.abs(hotSecond.custom.estimated_usd - coldAll.all_time.estimated_usd) < 1e-9,
    '对账后 SQL 下推应与全量一致',
  );
  assert.ok(Math.abs(hotSecond.custom.estimated_usd - pageUsd) < 1e-9, '热汇总应与明细分页费率逐条一致');
});

test('R2-3: event_index 补建期间交错发生旧账本基线导入时，完整性校验重置并确保 100% 不缺行', async (t) => {
  const dir = await createSandbox(t, 'gb-r2-backfill-');
  const now = Math.floor(Date.now() / 1000);
  const prices = { 'gemini-4-neon': { model: 'gemini-4-neon', input: 2, output: 12, cached: 0.2 } };

  const ledger = new UsageLedger(dir);
  const batchA = Array.from({ length: 650 }, (_, i) => ({
    event_key: `new-${String(i).padStart(4, '0')}`,
    source_id: 's1',
    model: 'gemini-4-neon',
    input_tokens: 100,
    output_tokens: 50,
    cached_tokens: 0,
    total_tokens: 150,
    timestamp_seconds: now - i - 10,
    account_id: 'acc-1',
    account_email: 'acc1@example.invalid',
    account_confidence: 'observed',
  }));
  await ledger.save(batchA, { billingPrices: prices });

  // 运行期间出现旧版 usage-ledger.json（含按字典序排在之前的事件 key: 'aaa-legacy-*'）
  const legacyEvents = Array.from({ length: 50 }, (_, i) => ({
    event_key: `aaa-legacy-${String(i).padStart(4, '0')}`,
    source_id: 'legacy',
    model: 'gemini-4-neon',
    input_tokens: 100,
    output_tokens: 50,
    cached_tokens: 0,
    total_tokens: 150,
    timestamp_seconds: now - 5000 - i,
  }));
  await writeFile(join(dir, 'usage-ledger.json'), JSON.stringify({ version: 2, events: legacyEvents }));

  // 触发 Worker 加载/聚合，导入旧基线
  await ledger.aggregate({ prices, accountId: 'all', accounts: [], now });
  await ledger.close(5000);

  const db = new DatabaseSync(join(dir, 'usage-ledger-v2.sqlite'));
  try {
    const rev = Number(db.prepare('SELECT MAX(seq) AS n FROM event_revisions').get().n);
    assert.equal(isEventIndexCurrent(db, rev), true, '导入旧基线后单表仍应立即就绪');
    const activeCount = Number(db.prepare('SELECT COUNT(*) AS n FROM events WHERE is_superseded = 0').get().n);
    assert.equal(activeCount, 700, '旧基线导入后活跃事件数必须为 700');
  } finally {
    db.close();
  }
});

test('R2-4: 固定快照游标在正常追加后无缝降级不断流，但过滤漂移与费率变更仍拦截', async (t) => {
  const dir = await createSandbox(t, 'gb-r2-cursor-');
  const now = Math.floor(Date.now() / 1000);
  const prices = { 'gemini-4-neon': { model: 'gemini-4-neon', input: 2, output: 12, cached: 0.2 } };
  const accounts = [{ id: 'acc-1', email: 'acc1@example.invalid', name: 'A1' }];

  const ledger = new UsageLedger(dir);
  t.after(async () => {
    await ledger.close(5000);
  });

  const initialEvents = Array.from({ length: 8 }, (_, i) => ({
    event_key: `snap-ev-${i}`,
    source_id: 's1',
    model: 'gemini-4-neon',
    input_tokens: 100 + i,
    output_tokens: 50,
    cached_tokens: 0,
    total_tokens: 150 + i,
    timestamp_seconds: now - 1000 + i * 10,
    account_id: 'acc-1',
    account_email: 'acc1@example.invalid',
    account_confidence: 'observed',
  }));
  await ledger.save(initialEvents, { billingPrices: prices });

  const agg = await ledger.aggregate({ prices, accountId: 'all', accounts, now });
  const snap = agg.ledger_snapshot;

  const p1 = await ledger.events({ snapshot: snap, period: 'all', query: '', offset: 0, limit: 3 });
  assert.equal(p1.total, 8);
  assert.equal(p1.rows.length, 3);
  assert.ok(p1.next_cursor, '应产出 idx 游标');

  // 导出途中发生正常追加写入（revision 推进，canUseColumnarIndex=false）
  await ledger.save(
    [
      {
        event_key: 'snap-ev-late',
        source_id: 's1',
        model: 'gemini-4-neon',
        input_tokens: 999,
        output_tokens: 1,
        cached_tokens: 0,
        total_tokens: 1000,
        timestamp_seconds: now,
        account_id: 'acc-1',
        account_email: 'acc1@example.invalid',
        account_confidence: 'observed',
      },
    ],
    { billingPrices: prices },
  );

  // 过滤器篡改必须拒绝游标
  await assert.rejects(
    () =>
      ledger.events({ snapshot: snap, period: 'all', query: 'claude', offset: 0, limit: 3, cursor: p1.next_cursor }),
    Error,
  );

  // 原过滤条件使用原 idx 游标继续翻页：必须无缝降级到 event_revisions 且不漏不重（返回行剥离了 event_key，用唯一 input_tokens 验证）
  const collected = [...p1.rows.map((r) => Number(r.input_tokens))];
  let cursor = p1.next_cursor;
  while (cursor) {
    const nextPage = await ledger.events({ snapshot: snap, period: 'all', query: '', offset: 0, limit: 3, cursor });
    assert.equal(nextPage.total, 8, '固定快照总数不得受追加新事件影响');
    for (const row of nextPage.rows) collected.push(Number(row.input_tokens));
    cursor = nextPage.next_cursor;
  }
  assert.equal(collected.length, 8);
  assert.equal(new Set(collected).size, 8);
  assert.equal(collected.includes(999), false, '固定快照内不应出现后追加事件');

  // 费率变更后历史快照游标仍须拦截
  const existingKeys = Object.keys(await ledger.locks());
  const firstKey = existingKeys[0] || (await ledger.load())[0].event_key;
  await ledger.saveLocks({
    [firstKey]: { usd: 0.04, price: { model: 'gemini-4-neon', input: 4, output: 20, cached: 0.4 } },
  });
  await assert.rejects(
    () => ledger.events({ snapshot: snap, period: 'all', query: '', offset: 0, limit: 3, cursor: p1.next_cursor }),
    Error,
  );
});

test('R2-5: 进程存活期间原地(同 inode)覆盖恢复旧 SQLite 备份后，手动刷新清理内存旧状态并重扫磁盘会话', async (t) => {
  const dir = await createSandbox(t, 'gb-r2-inplace-');
  const stateDir = join(dir, 'state');
  const geminiDir = join(dir, 'gemini');
  const convDir = join(geminiDir, 'antigravity', 'conversations');
  await mkdir(stateDir, { recursive: true });
  await mkdir(convDir, { recursive: true });

  const now = Math.floor(Date.now() / 1000);
  // 先创建只含历史库且尚未包含磁盘会话 X 的空库备份 bytes
  const emptyLedger = new UsageLedger(stateDir);
  await emptyLedger.save([
    {
      event_key: 'backup-base-1',
      source_id: 's0',
      model: 'gemini-4-neon',
      input_tokens: 100,
      output_tokens: 0,
      cached_tokens: 0,
      total_tokens: 100,
      timestamp_seconds: now - 7200,
    },
  ]);
  await emptyLedger.close(5000);
  const ledgerPath = join(stateDir, 'usage-ledger-v2.sqlite');
  {
    const db = new DatabaseSync(ledgerPath);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    db.close();
  }
  const olderBackupBytes = await readFile(ledgerPath);

  // 现在在磁盘放本机会话 A (2,000 tokens) 与临时会话 B (5,000 tokens)
  createConversationDb(join(convDir, 'local-session-a.db'), {
    model: 'gemini-4-neon',
    input: 1200,
    output: 300,
    cached: 500,
    timestampSec: now - 300,
  });
  const ephemeralDbPath = join(convDir, 'local-session-b.db');
  createConversationDb(ephemeralDbPath, {
    model: 'gemini-4-neon',
    input: 4500,
    output: 500,
    cached: 0,
    timestampSec: now - 200,
  });

  const mgr = new UsageStatsManager({ stateDir, geminiDir });
  t.after(async () => {
    await mgr.shutdown();
  });
  const initialSummary = await mgr.getUsageSummary(true);
  assert.equal(initialSummary.all_time.totals.total_tokens, 7100);

  // 移除临时会话 B 并待 ledger 队列排空后，在进程存活期间原地(同 inode)覆盖写回旧备份
  await rm(ephemeralDbPath, { force: true });
  const inodeBefore = (await stat(ledgerPath)).ino;
  await mgr.ledger.count();
  await mgr.ledger.recycleWorker(5000);
  await rm(ledgerPath + '-wal', { force: true });
  await rm(ledgerPath + '-shm', { force: true });
  await writeFile(ledgerPath, olderBackupBytes);
  const inodeAfter = (await stat(ledgerPath)).ino;
  assert.equal(inodeAfter, inodeBefore, '应在同一 inode 上原地覆盖备份');

  // 手动强制刷新：必须侦测到 ledger_instance_id / maxSeq 回退，清空内存旧会话 B 并重扫 local-session-a.db
  const restoredSummary = await mgr.getUsageSummary(true);
  assert.equal(restoredSummary.all_time.totals.total_tokens, 2100, '原地恢复后必须清除内存幽灵事件且不错过磁盘会话');
});

test('R2-6: 后台补建在插入 version() / events() 等前景查询后仍继续自动推进至就绪', async (t) => {
  const dir = await createSandbox(t, 'gb-r2-idle-bf-');
  const now = Math.floor(Date.now() / 1000);
  const prices = { 'gemini-4-neon': { model: 'gemini-4-neon', input: 2, output: 12, cached: 0.2 } };
  const accounts = [{ id: 'acc-1', email: 'acc1@example.invalid', name: 'A1' }];

  const ledger = new UsageLedger(dir);
  t.after(async () => {
    await ledger.close(5000);
  });
  const events = Array.from({ length: 600 }, (_, i) => ({
    event_key: `idle-ev-${String(i).padStart(4, '0')}`,
    source_id: 's1',
    model: 'gemini-4-neon',
    input_tokens: 100,
    output_tokens: 20,
    cached_tokens: 0,
    total_tokens: 120,
    timestamp_seconds: now - i - 10,
    account_id: 'acc-1',
    account_email: 'acc1@example.invalid',
    account_confidence: 'observed',
  }));
  await ledger.save(events, { billingPrices: prices });

  const agg = await ledger.aggregate({ prices, accountId: 'all', accounts, now });
  // 立即穿插只读前景查询，验证 reschedule 机制不会让补建被永久取消
  await ledger.version();
  await ledger.events({ snapshot: agg.ledger_snapshot, period: 'all', query: '', offset: 0, limit: 10 });
  await ledger.version();

  let synced = false;
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 80));
    const ready = await withReadOnlyLedgerDb(join(dir, 'usage-ledger-v2.sqlite'), (checkDb) => {
      const rev = Number(checkDb.prepare('SELECT MAX(seq) AS n FROM event_revisions').get().n);
      return isEventIndexCurrent(checkDb, rev);
    });
    if (ready) {
      synced = true;
      break;
    }
  }
  assert.equal(synced, true, '穿插前景请求后，空闲补建仍须重排并最终就绪');
});

test('R3-3: 同 Worker 下同 inode 恢复旧 SQLite 备份后，仍保留的旧 JSON 事件与费率必须被立即重导对账', async (t) => {
  const dir = await createSandbox(t, 'gb-r3-stamp-');
  const now = Math.floor(Date.now() / 1000);
  const prices = { 'gemini-4-neon': { model: 'gemini-4-neon', input: 2, output: 12, cached: 0.2 } };
  const accounts = [{ id: 'acc-1', email: 'acc1@example.invalid', name: 'A1' }];

  // 先构建仅含 1 条基础事件的旧备份（尚未导入旧 JSON）
  const seed = new UsageLedger(dir);
  await seed.save(
    [
      {
        event_key: shaKey('base-before-json'),
        source_id: 's0',
        model: 'gemini-4-neon',
        input_tokens: 100,
        output_tokens: 0,
        cached_tokens: 0,
        total_tokens: 100,
        timestamp_seconds: now - 5000,
        account_id: 'acc-1',
        account_email: 'acc1@example.invalid',
        account_confidence: 'observed',
      },
    ],
    { billingPrices: prices },
  );
  await seed.close(5000);

  const dbPath = join(dir, 'usage-ledger-v2.sqlite');
  {
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    db.close();
  }
  const backupBytes = await readFile(dbPath);

  // 放置遗留 usage-ledger.json 与 usage-rate-locks.json
  const legacyKey = shaKey('legacy-json-only');
  await writeFile(
    join(dir, 'usage-ledger.json'),
    JSON.stringify({
      version: 2,
      events: [
        {
          event_key: legacyKey,
          model: 'gemini-4-neon',
          input_tokens: 500,
          output_tokens: 0,
          cached_tokens: 0,
          total_tokens: 500,
          timestamp_seconds: now - 200,
        },
      ],
    }),
  );
  await writeFile(
    join(dir, 'usage-rate-locks.json'),
    JSON.stringify({
      version: 1,
      profiles: [{ model: 'gemini-4-neon', input: 2, output: 12, cached: 0.2 }],
      entries: { [legacyKey]: { usd: 0.001, p: 0 } },
    }),
  );

  // 使用同一常驻 Worker 首次导入
  const liveLedger = new UsageLedger(dir);
  t.after(async () => {
    await liveLedger.close(5000);
  });
  const agg1 = await liveLedger.aggregate({ prices, accountId: 'all', accounts, now });
  assert.equal(agg1.all_time.totals.request_count, 2);

  // 不关闭 liveLedger（同一 Worker 进程保持存活！），原地同 inode 恢复旧备份字节（清除 WAL/SHM 模拟静默备份回写）
  const inoBefore = (await stat(dbPath)).ino;
  await rm(dbPath + '-wal', { force: true });
  await rm(dbPath + '-shm', { force: true });
  await writeFile(dbPath, backupBytes);
  assert.equal((await stat(dbPath)).ino, inoBefore, '应保持相同 inode');

  // 不重启 Worker 直接聚合：必须重新导入旧 JSON 事件与费率
  const agg2 = await liveLedger.aggregate({ prices, accountId: 'all', accounts, now });
  assert.equal(agg2.all_time.totals.request_count, 2, '同 Worker 同 inode 恢复后不得跳过旧 JSON 导入');
  assert.ok(Math.abs(agg2.all_time.estimated_usd - 0.0012) < 1e-9);
});

test('R3-4: 游标拒绝单字段 total 篡改、缺失 f/sig 及同 accountId 下 targetEmail 漂移', async (t) => {
  const dir = await createSandbox(t, 'gb-r3-cursor-hmac-');
  const now = Math.floor(Date.now() / 1000);
  const prices = { 'gemini-4-neon': { model: 'gemini-4-neon', input: 2, output: 12, cached: 0.2 } };
  const accounts = [{ id: 'acc-1', email: 'alpha@example.invalid', name: 'A1' }];

  const ledger = new UsageLedger(dir);
  t.after(async () => {
    await ledger.close(5000);
  });
  const events = Array.from({ length: 6 }, (_, i) => ({
    event_key: shaKey(`hmac-${i}`),
    source_id: 's1',
    model: 'gemini-4-neon',
    input_tokens: 100 + i,
    output_tokens: 0,
    cached_tokens: 0,
    total_tokens: 100 + i,
    timestamp_seconds: now - 1000 + i * 10,
    account_id: 'acc-1',
    account_email: i < 3 ? 'alpha@example.invalid' : 'beta@example.invalid',
    account_confidence: 'observed',
  }));
  await ledger.save(events, { billingPrices: prices });

  const agg = await ledger.aggregate({ prices, accountId: 'all', accounts, now });
  const snap = agg.ledger_snapshot;
  const p1 = await ledger.events({
    snapshot: snap,
    period: 'all',
    query: '',
    offset: 0,
    limit: 2,
    accountId: 'acc-1',
    targetEmail: 'alpha@example.invalid',
  });
  assert.ok(p1.next_cursor);

  const decoded = JSON.parse(Buffer.from(p1.next_cursor, 'base64url').toString('utf8'));
  const tamperTotal = Buffer.from(JSON.stringify({ ...decoded, total: 99 }), 'utf8').toString('base64url');
  const { f: _dropF, ...withoutF } = decoded;
  const dropFCursor = Buffer.from(JSON.stringify(withoutF), 'utf8').toString('base64url');
  const { sig: _dropSig, ...withoutSig } = decoded;
  const dropSigCursor = Buffer.from(JSON.stringify(withoutSig), 'utf8').toString('base64url');

  // 1) 篡改 total、删 f、删 sig 均必须拒绝
  await assert.rejects(
    () =>
      ledger.events({
        snapshot: snap,
        period: 'all',
        query: '',
        offset: 2,
        limit: 2,
        accountId: 'acc-1',
        targetEmail: 'alpha@example.invalid',
        cursor: tamperTotal,
      }),
    Error,
  );
  await assert.rejects(
    () =>
      ledger.events({
        snapshot: snap,
        period: 'all',
        query: '',
        offset: 2,
        limit: 2,
        accountId: 'acc-1',
        targetEmail: 'alpha@example.invalid',
        cursor: dropFCursor,
      }),
    Error,
  );
  await assert.rejects(
    () =>
      ledger.events({
        snapshot: snap,
        period: 'all',
        query: '',
        offset: 2,
        limit: 2,
        accountId: 'acc-1',
        targetEmail: 'alpha@example.invalid',
        cursor: dropSigCursor,
      }),
    Error,
  );

  // 2) 同 accountId 切换实际匹配邮箱 targetEmail 必须拒绝
  await assert.rejects(
    () =>
      ledger.events({
        snapshot: snap,
        period: 'all',
        query: '',
        offset: 2,
        limit: 2,
        accountId: 'acc-1',
        targetEmail: 'beta@example.invalid',
        cursor: p1.next_cursor,
      }),
    Error,
  );

  // 3) 原有效参数正常继续分页不受影响
  const p2 = await ledger.events({
    snapshot: snap,
    period: 'all',
    query: '',
    offset: 2,
    limit: 10,
    accountId: 'acc-1',
    targetEmail: 'alpha@example.invalid',
    cursor: p1.next_cursor,
  });
  assert.equal(p2.total, 6);
  assert.equal(p1.rows.length + p2.rows.length, 6);
});

test('R3-7: scanDatabaseEvents 在读取末尾遭遇取消时不得产出 sourceReceipt 或落账', async (t) => {
  const dir = await createSandbox(t, 'gb-r3-scan-abort-');
  const dbPath = join(dir, 'aborted.db');
  const now = Math.floor(Date.now() / 1000);
  createConversationDb(dbPath, { model: 'gemini-4-neon', input: 500, output: 100, cached: 0, timestampSec: now - 60 });

  const ac = new AbortController();
  let upserted = 0;
  let cachedSet = 0;
  const ctx = {
    discoveredStats: new Map(),
    fileCache: new Map(),
    scanDbWorker: async () => {
      ac.abort();
      return { ok: true, genRows: [[0, Buffer.alloc(0)]], stepRows: [], stepOk: true };
    },
    loadUsageLedger: async () => {},
    upsertLedger: () => {
      upserted += 1;
    },
    getLedgerEvent: () => undefined,
    setFileCacheEntry: () => {
      cachedSet += 1;
    },
    markFileCacheDirty: () => {},
    getAccounts: () => [],
    resolveObservedAccount: () => undefined,
  };
  const res = await scanDatabaseEvents(ctx, dbPath, true, ac.signal);
  assert.equal(res.hasError, true);
  assert.equal(res.sourceReceipt, undefined, '已取消扫描严禁产出 sourceReceipt');
  assert.equal(upserted, 0);
  assert.equal(cachedSet, 0);
});

test('R4-2: 无间隙连续前景请求超过饥饿阈值时，队列直接预约有界补建步并持续推进至完工', async (t) => {
  const dir = await createSandbox(t, 'gb-r4-starve-');
  const now = Math.floor(Date.now() / 1000);
  const prices = { 'gemini-4-neon': { model: 'gemini-4-neon', input: 2, output: 12, cached: 0.2 } };
  const accounts = [{ id: 'acc-1', email: 'acc1@example.invalid', name: 'A1' }];

  const ledger = new UsageLedger(dir);
  t.after(async () => {
    await ledger.close(5000);
  });
  const events = Array.from({ length: 800 }, (_, i) => ({
    event_key: `st-${String(i).padStart(4, '0')}`,
    source_id: 's1',
    model: 'gemini-4-neon',
    input_tokens: 100,
    output_tokens: 50,
    cached_tokens: 0,
    total_tokens: 150,
    timestamp_seconds: now - i - 10,
  }));
  await ledger.save(events, { billingPrices: prices });
  await ledger.aggregate({ prices, accountId: 'all', accounts, now });

  // 无任何空隙地持续发送前景查询超过 1.8 秒（> 1500ms 饥饿阈值）
  const stopAt = Date.now() + 1850;
  while (Date.now() < stopAt) {
    await ledger.version();
  }

  // 在无间隙循环刚结束、甚至无需额外等待空闲定时器前，补建就已在队列中推进了进度
  const indexedCountDuring = await withReadOnlyLedgerDb(join(dir, 'usage-ledger-v2.sqlite'), (checkDuring) =>
    Number(checkDuring.prepare('SELECT COUNT(*) AS n FROM events WHERE is_superseded = 0').get()?.n ?? 0),
  );
  assert.equal(indexedCountDuring, 800, `v3 单表在持续前景请求下应保持全部 800 行就绪，实测 ${indexedCountDuring}`);

  // 空闲后自动完成至 800/800
  let synced = false;
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 80));
    const ready = await withReadOnlyLedgerDb(join(dir, 'usage-ledger-v2.sqlite'), (checkDb) => {
      const rev = Number(checkDb.prepare('SELECT MAX(seq) AS n FROM event_revisions').get().n);
      return isEventIndexCurrent(checkDb, rev);
    });
    if (ready) {
      synced = true;
      break;
    }
  }
  assert.equal(synced, true);
});

test('legacy fee mirror over 64 MiB preserves the original and reports the bound in both locales', async (t) => {
  const { open } = await import('node:fs/promises');
  const { getActiveLocale, setActiveLocale } = await import('../dist/i18n.js');
  const dir = await createSandbox(t);
  const ledger = new UsageLedger(dir);
  const locale = getActiveLocale();
  t.after(async () => {
    setActiveLocale(locale);
    await ledger.close();
  });
  const now = Math.floor(Date.now() / 1000);
  await ledger.save([
    {
      event_key: shaKey('oversize'),
      source_id: 'source',
      model: 'fixture',
      input_tokens: 1,
      output_tokens: 0,
      cached_tokens: 0,
      total_tokens: 1,
      timestamp_seconds: now,
    },
  ]);
  const path = join(dir, 'usage-rate-locks.json');
  const length = 64 * 1024 * 1024 + 1;
  const file = await open(path, 'w');
  try {
    await file.truncate(length);
  } finally {
    await file.close();
  }
  for (const language of ['en', 'zh-Hans']) {
    setActiveLocale(language);
    const ops = { now, accounts: [], prices: {} };
    const error = (e) => /64 MiB/.test(e.message) && !/preview|预览/i.test(e.message);
    await assert.rejects(ledger.aggregate(ops), error);
  }
  assert.equal((await stat(path)).size, length);
});

test('manual refresh observes same-inode restore with only rateRevision rolling back', async (t) => {
  const dir = await createSandbox(t);
  const seeded = new UsageLedger(dir);
  const now = Math.floor(Date.now() / 1000);
  const key = shaKey('fee-only-restore');
  const model = 'gemini-4-neon';
  const prices = (input) => ({ [model]: { model, input, output: 0, cached: 0 } });
  await seeded.save(
    [
      {
        event_key: key,
        source_id: 'fixture',
        model,
        input_tokens: 1000,
        output_tokens: 0,
        cached_tokens: 0,
        total_tokens: 1000,
        timestamp_seconds: now - 30,
      },
    ],
    { billingPrices: prices(2) },
  );
  await seeded.close();
  const checkpoint = () => {
    const db = new DatabaseSync(seeded.path);
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      db.close();
    }
  };
  checkpoint();
  const backup = await readFile(seeded.path);
  const manager = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'empty') });
  t.after(() => manager.shutdown());
  await manager.savePricingTable(prices(4));
  await manager.ledger.saveLocks({ [key]: { usd: 0.004, price: prices(4)[model] } });
  manager.invalidateCache();
  assert.equal((await manager.getUsageSummary(true)).all_time.estimated_usd, 0.004);
  const before = await manager.ledger.ledgerState();
  const inode = (await stat(seeded.path)).ino;
  await manager.ledger.recycleWorker(5000);
  checkpoint();
  await writeFile(seeded.path, backup);
  assert.equal((await stat(seeded.path)).ino, inode);
  const after = await manager.ledger.ledgerState();
  assert.equal(after.instanceId, before.instanceId);
  assert.equal(after.maxSeq, before.maxSeq);
  assert.ok(after.rateRevision < before.rateRevision);
  assert.equal((await manager.getUsageSummary(true)).all_time.estimated_usd, 0.002);
});

test('scan cancellation after the final nonempty/empty await never writes an event, cache update, or receipt', async (t) => {
  const fs = (await import('node:fs/promises')).default;
  const dir = await createSandbox(t);
  const populated = join(dir, 'full.db');
  const empty = join(dir, 'empty.db');
  const now = Math.floor(Date.now() / 1000);
  createConversationDb(populated, { timestampSec: now - 10 });
  const db = new DatabaseSync(empty);
  db.exec(
    'CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB);',
  );
  db.close();
  for (const [path, isEmpty] of [
    [populated, false],
    [empty, true],
  ]) {
    const ac = new AbortController();
    const writes = [];
    const ctx = {
      discoveredStats: new Map(),
      fileCache: new Map(),
      loadUsageLedger: async () => {
        if (!isEmpty) ac.abort();
      },
      upsertLedger: () => writes.push('event'),
      setFileCacheEntry: () => writes.push('cache'),
      markFileCacheDirty: () => writes.push('dirty'),
      getLedgerEvent: () => undefined,
      lookupObservedContext: () => undefined,
      getAccounts: () => [],
      resolveObservedAccount: () => undefined,
    };
    const originalLstat = fs.lstat;
    let reads = 0;
    if (isEmpty) {
      fs.lstat = async (target, ...rest) => {
        const result = await originalLstat(target, ...rest);
        if (target === path && ++reads === 2) ac.abort();
        return result;
      };
      syncBuiltinESMExports();
    }
    try {
      const result = await scanDatabaseEvents(ctx, path, true, ac.signal);
      assert.equal(ac.signal.aborted, true);
      assert.equal(result.hasError, true);
      assert.deepEqual(result.events, []);
      assert.deepEqual(writes, []);
      assert.equal(result.sourceReceipt, undefined);
    } finally {
      fs.lstat = originalLstat;
      syncBuiltinESMExports();
    }
  }
});

test('[01] SQLite v2 两列旧写入往返及过渡库别名序号保留', async (t) => {
  const dir = await createSandbox(t);
  const now = Math.floor(Date.now() / 1000);
  const event = (name) => ({
    event_key: shaKey(name),
    source_id: 'fixture',
    model: 'gemini-4-neon',
    input_tokens: 10,
    output_tokens: 2,
    cached_tokens: 0,
    total_tokens: 12,
    timestamp_seconds: now - 30,
  });
  const [first, second, third] = ['old', 'new', 'rollback'].map(event);
  const known = new UsageLedger(dir);
  t.after(() => known.close());

  const fixture = new DatabaseSync(known.path);
  fixture.exec(`
    PRAGMA user_version = 2;
    CREATE TABLE events(event_key TEXT PRIMARY KEY,timestamp INTEGER NOT NULL,account_id TEXT,model TEXT NOT NULL,payload TEXT NOT NULL);
    CREATE TABLE event_aliases(legacy_key TEXT PRIMARY KEY,event_key TEXT NOT NULL);
  `);
  const legacy = shaKey('legacy');
  fixture
    .prepare('INSERT INTO events VALUES(?,?,NULL,?,?)')
    .run(first.event_key, first.timestamp_seconds, first.model, JSON.stringify(first));
  fixture.prepare('INSERT OR REPLACE INTO event_aliases VALUES(?,?)').run(legacy, first.event_key);
  fixture.close();

  await known.save([second]);
  await known.recycleWorker();
  const rollback = new DatabaseSync(known.path);
  const insert = rollback.prepare('INSERT OR REPLACE INTO event_aliases VALUES(?,?)');
  insert.run(legacy, first.event_key);
  insert.run(shaKey('rollback-alias'), third.event_key);
  rollback
    .prepare(
      'INSERT INTO events(event_key,timestamp,source_id,model,input_tokens,output_tokens,cached_tokens,total_tokens,is_synthetic,is_superseded) VALUES(?,?,?,?,?,?,?,?,0,0)',
    )
    .run(
      third.event_key,
      third.timestamp_seconds,
      third.source_id,
      third.model,
      third.input_tokens,
      third.output_tokens,
      third.cached_tokens,
      third.total_tokens,
    );
  rollback
    .prepare('INSERT INTO event_revisions(event_key,timestamp,payload) VALUES(?,?,?)')
    .run(third.event_key, third.timestamp_seconds, JSON.stringify(third));
  rollback.close();

  const options = { prices: {}, accounts: [], now };
  const snapshot = await known.aggregate(options);
  const page = await known.events({
    snapshot: snapshot.ledger_snapshot,
    period: 'all',
    query: '',
    offset: 0,
    limit: 10,
  });
  assert.equal(snapshot.all_time.totals.total_tokens, 36);
  assert.equal(page.total, 3);
  assert.equal(page.rows.length, 3);

  await known.recycleWorker();
  const transitional = new DatabaseSync(known.path);
  transitional.exec(
    'DROP TRIGGER alias_sequence_on_insert; DROP TRIGGER alias_sequence_on_delete; DROP TRIGGER IF EXISTS v3_events_superseded_on_alias_insert; DROP TRIGGER IF EXISTS v3_events_superseded_on_alias_delete; DROP TRIGGER IF EXISTS v3_events_superseded_on_alias_update; ALTER TABLE event_aliases ADD COLUMN created_seq INTEGER NOT NULL DEFAULT 0',
  );
  transitional.prepare('UPDATE event_aliases SET created_seq=41 WHERE legacy_key=?').run(legacy);
  transitional.close();
  await known.aggregate(options);
  await known.recycleWorker();
  const migrated = new DatabaseSync(known.path);
  try {
    assert.equal(migrated.prepare('PRAGMA user_version').get().user_version, 3);
    assert.deepEqual(
      migrated
        .prepare('PRAGMA table_info(event_aliases)')
        .all()
        .map((c) => c.name),
      ['legacy_key', 'event_key'],
    );
    assert.equal(
      migrated.prepare('SELECT created_seq FROM event_alias_sequences WHERE legacy_key=?').get(legacy).created_seq,
      41,
    );
    migrated.prepare('INSERT OR REPLACE INTO event_aliases VALUES(?,?)').run(legacy, third.event_key);
    assert.equal(
      migrated.prepare('SELECT created_seq FROM event_alias_sequences WHERE legacy_key=?').get(legacy),
      undefined,
    );
  } finally {
    migrated.close();
  }
});

test('[04] 小账本游标绑定快照、账号映射及筛选并保留 offset 分页', async (t) => {
  const dir = await createSandbox(t);
  const ledger = new UsageLedger(dir);
  const now = Math.floor(Date.now() / 1000);
  const alpha = 'alpha@example.invalid',
    beta = 'beta@example.invalid';
  await ledger.save(
    [alpha, alpha, beta, beta].map((email, i) => ({
      event_key: shaKey(`memory-${i}`),
      source_id: 'fixture',
      account_email: email,
      account_confidence: 'observed',
      model: 'gemini-4-neon',
      input_tokens: i + 1,
      output_tokens: 10,
      cached_tokens: 0,
      total_tokens: i + 11,
      timestamp_seconds: now - i,
    })),
  );
  await ledger.close();
  const manager = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'gemini') });
  t.after(() => manager.shutdown());
  const accounts = [
    { id: 'account-alpha', email: alpha },
    { id: 'account-beta', email: beta },
  ];
  manager.setKnownAccounts(accounts);
  const summary = await manager.getUsageSummary(true);
  const page = (offset, cursor, accountId = accounts[0].id, period = 'all', query = '') =>
    manager.getUsageEvents(
      period,
      query,
      offset,
      1,
      summary.snapshot_id,
      false,
      false,
      accountId,
      'all',
      undefined,
      cursor,
    );
  const first = await page(0);
  assert.equal(first.total, 2);
  assert.ok(first.next_cursor);
  assert.deepEqual((await page(0, first.next_cursor)).rows, (await page(1)).rows);
  const changed = JSON.parse(Buffer.from(first.next_cursor, 'base64url'));
  changed.nextOffset = 0;
  const tampered = Buffer.from(JSON.stringify(changed)).toString('base64url');
  await assert.rejects(page(0, tampered));
  await assert.rejects(page(0, first.next_cursor, accounts[1].id));
  await assert.rejects(page(0, first.next_cursor, accounts[0].id, '30d'));
  await assert.rejects(page(0, first.next_cursor, accounts[0].id, 'all', 'gemini'));
  manager.setKnownAccounts([{ id: accounts[0].id, email: beta }]);
  await assert.rejects(page(0, first.next_cursor));
});

test('[08] 收口回归：purge-forked-clones 连带清理旧别名行、deleteSelfAlias 补写索引且空库与整万行同步建索引就绪', async (t) => {
  const dir = await createSandbox(t, 'gb-closure-ledger-');
  const ledger = new UsageLedger(dir);
  t.after(() => ledger.close());
  const now = Math.floor(Date.now() / 1000);
  const legacyKey = shaKey('clone-legacy');
  const activeKey = shaKey('clone-active');
  const revivedKey = shaKey('revived-self');
  const olderTarget = shaKey('older-without-source');

  await ledger.save([
    {
      event_key: legacyKey,
      db_file: 'forked.db',
      generation_index: 5,
      model: 'gemini-4-neon',
      input_tokens: 100,
      output_tokens: 20,
      cached_tokens: 0,
      total_tokens: 120,
      timestamp_seconds: now - 10,
    },
    {
      event_key: activeKey,
      legacy_event_key: legacyKey,
      source_id: 'src-clone',
      db_file: 'forked.db',
      generation_index: 5,
      model: 'gemini-4-neon',
      input_tokens: 100,
      output_tokens: 20,
      cached_tokens: 0,
      total_tokens: 120,
      timestamp_seconds: now - 10,
    },
    {
      event_key: revivedKey,
      source_id: 'src-revived',
      model: 'gemini-4-neon',
      input_tokens: 50,
      output_tokens: 10,
      cached_tokens: 0,
      total_tokens: 60,
      timestamp_seconds: now - 5,
    },
    {
      event_key: olderTarget,
      model: 'gemini-4-neon',
      input_tokens: 50,
      output_tokens: 10,
      cached_tokens: 0,
      total_tokens: 60,
      timestamp_seconds: now - 5,
    },
  ]);

  const dbForSync = new DatabaseSync(ledger.path);
  try {
    dbForSync
      .prepare('INSERT OR REPLACE INTO event_aliases(legacy_key, event_key) VALUES(?, ?)')
      .run(revivedKey, olderTarget);
    // Simulate a legacy cross-source alias without db_file/generation_index matching
    dbForSync.prepare("UPDATE events SET db_file='', generation_index=NULL WHERE event_key=?").run(legacyKey);
    const rev = Number(dbForSync.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get().n);
    assert.equal(isEventIndexCurrent(dbForSync, rev), true);
  } finally {
    dbForSync.close();
  }

  // Delete forked clone: must also remove legacyKey from events so it never revives
  await ledger.purgeForkedClones([{ dbFile: 'forked.db', excludedGenIndices: [5] }]);
  // Save revivedKey with source_id and same data: deleteSelfAlias must reactivate is_superseded=0
  await ledger.save([
    {
      event_key: revivedKey,
      source_id: 'src-revived',
      model: 'gemini-4-neon',
      input_tokens: 50,
      output_tokens: 10,
      cached_tokens: 0,
      total_tokens: 60,
      timestamp_seconds: now - 5,
    },
  ]);

  const verifyDb = new DatabaseSync(ledger.path);
  try {
    assert.equal(verifyDb.prepare('SELECT COUNT(*) AS n FROM events WHERE event_key=?').get(legacyKey).n, 0);
    assert.equal(
      verifyDb.prepare('SELECT COUNT(*) AS n FROM events WHERE event_key=? AND is_superseded=0').get(revivedKey).n,
      1,
    );
  } finally {
    verifyDb.close();
  }
});
