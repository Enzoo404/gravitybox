import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  closeSqliteReadPool,
  getIdleSqliteWorkerCountForTest,
  SqliteReadSnapshot,
  setIdleWorkerTtlForTest,
} from '../dist/sqlite-read.js';
import {
  DEFAULT_LEDGER_IDLE_TTL_MS,
  setLedgerWorkerIdleTtlForTest,
  UsageLedger,
} from '../dist/usage-ledger.js';
import { UsageStatsManager } from '../dist/usage.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 3000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(stepMs);
  }
  return predicate();
}

test('A1/A2: UsageLedger 只读 mmap 限制 32MB、挂起解绑，Worker 空闲自动回收且再次查询自动懒拉起', async (t) => {
  const workerSrc = await readFile(new URL('../src/usage-ledger-worker.ts', import.meta.url), 'utf8');
  const valSrc = await readFile(new URL('../src/usage/worker-validation.ts', import.meta.url), 'utf8');
  assert.match(workerSrc, /PRAGMA mmap_size=33554432;/);
  assert.doesNotMatch(workerSrc, /PRAGMA mmap_size=268435456;/);
  assert.match(valSrc, /PRAGMA mmap_size=0;\s*PRAGMA shrink_memory;/);

  const dir = await mkdtemp(join(tmpdir(), 'gb-perf-ledger-idle-'));
  setLedgerWorkerIdleTtlForTest(80);
  const ledger = new UsageLedger(dir);
  t.after(async () => {
    setLedgerWorkerIdleTtlForTest();
    await ledger.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const nowSec = Math.floor(Date.now() / 1000);
  await ledger.save([
    {
      event_key: 'perf-idle-evt-1',
      timestamp_seconds: nowSec,
      model: 'gemini-3-flash',
      input_tokens: 100,
      output_tokens: 50,
      cached_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 150,
      source_id: 'src-perf',
      generation_index: 0,
    },
  ]);
  assert.equal(ledger.hasActiveWorkerForTest(), true, '写入后 Worker 应处于活跃状态');

  const exited = await waitFor(() => !ledger.hasActiveWorkerForTest(), 3000);
  assert.equal(exited, true, '空闲超过 TTL 后 UsageLedger Worker 必须自动回收');

  // 回收后再次查询必须按需懒拉起且返回一致结果
  const summary = await ledger.aggregate({
    prices: { 'gemini-3-flash': { model: 'gemini-3-flash', input: 1, output: 2, cached: 0.1 } },
    accountId: 'all',
    environmentId: 'all',
    accounts: [],
    now: nowSec,
  });
  assert.equal(summary.all_time.totals.total_tokens, 150);
  assert.equal(summary.all_time.totals.request_count, 1);
  assert.equal(ledger.hasActiveWorkerForTest(), true);

  const exitedAgain = await waitFor(() => !ledger.hasActiveWorkerForTest(), 3000);
  assert.equal(exitedAgain, true, '二次查询空闲后 Worker 应再次自动回收');
});

test('A2: sqlite-read 空闲池上限收紧为 1，并在空闲 TTL 后自动回收归零', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-perf-sqlite-idle-'));
  const dbPath = join(dir, 'sample.db');
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'ok');");
  db.close();

  await closeSqliteReadPool();
  setIdleWorkerTtlForTest(120);
  t.after(async () => {
    setIdleWorkerTtlForTest();
    await closeSqliteReadPool();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 同时打开 2 个快照并先后关闭，验证空闲池最多只保留 1 个 Worker
  const s1 = new SqliteReadSnapshot(dbPath);
  const s2 = new SqliteReadSnapshot(dbPath);
  const [r1, r2] = await Promise.all([s1.query('SELECT id, name FROM items'), s2.query('SELECT id, name FROM items')]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  await s1.close();
  await s2.close();
  assert.ok(getIdleSqliteWorkerCountForTest() <= 1, '空闲 SQLite Worker 池上限不得超过 1');

  const drained = await waitFor(() => getIdleSqliteWorkerCountForTest() === 0, 3000);
  assert.equal(drained, true, '空闲超时后 SQLite Worker 池必须彻底归零');

  // 归零后仍可无缝懒拉起执行新查询
  const s3 = new SqliteReadSnapshot(dbPath);
  const r3 = await s3.query('SELECT COUNT(*) AS n FROM items');
  assert.equal(r3.ok, true);
  assert.equal(r3.rows[0]?.n, 1);
  await s3.close();
});

test('A3: 磁盘与账本指纹未变化时，即使 UsageLedger Worker 已回收且 30s TTL 过期仍零唤醒复用摘要，有新写入立即失效', async (t) => {
  assert.equal(DEFAULT_LEDGER_IDLE_TTL_MS, 90_000, '默认 UsageLedger Worker 空闲 TTL 应覆盖 30s 摘要与 60s 后台周期');

  const root = await mkdtemp(join(tmpdir(), 'gb-perf-disk-reuse-'));
  const stateDir = join(root, 'state');
  const geminiDir = join(root, 'gemini');
  setLedgerWorkerIdleTtlForTest(80);
  const manager = new UsageStatsManager({ stateDir, geminiDir });
  manager.autoRemotePricingSync = false;
  t.after(async () => {
    setLedgerWorkerIdleTtlForTest();
    await manager.shutdown();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const nowSec = Math.floor(Date.now() / 1000);
  await manager.ledger.save([
    {
      event_key: 'reuse-evt-1',
      timestamp_seconds: nowSec,
      model: 'gemini-3-flash',
      input_tokens: 400,
      output_tokens: 100,
      cached_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 500,
      source_id: 'src-reuse',
      generation_index: 0,
    },
  ]);

  const first = await manager.getUsageSummary(false);
  assert.equal(first.all_time.totals.total_tokens, 500);
  assert.equal(first.all_time.totals.request_count, 1);

  const workerExited = await waitFor(() => !manager.ledger.hasActiveWorkerForTest(), 3000);
  assert.equal(workerExited, true, '空闲超过测试 TTL 后 UsageLedger Worker 应已回收');

  // 超过 300ms 历史 backfill 定时器窗口后，新建 v3 账本不得被后台定时器再次唤醒
  await sleep(360);
  assert.equal(
    manager.ledger.hasActiveWorkerForTest(),
    false,
    '新建 v3 账本空闲回收并超过 300ms 后不得因旧 backfill 定时器重新拉起 Worker',
  );

  // 模拟只读连接池超时关闭后 SQLite 自动删除 0 字节 -wal 占位文件，且 30s 内存热缓存过期
  await unlink(`${manager.ledger.path}-wal`).catch(() => {});
  for (const entry of manager.cachedSummariesByAccount.values()) {
    entry.expiresAt = 0;
  }

  const reused = await manager.getUsageSummary(false);
  assert.equal(reused.all_time.totals.total_tokens, 500);
  assert.equal(reused.all_time.totals.request_count, 1);
  assert.equal(
    manager.ledger.hasActiveWorkerForTest(),
    false,
    '磁盘与账本指纹未变更时，二次 getUsageSummary(false) 不得唤醒已销毁的 UsageLedger Worker',
  );

  // 向账本追加新记录（模拟新对话/远端同步写入）后，磁盘指纹改变，必须重新唤醒 Worker 拉取最新用量
  await manager.ledger.save([
    {
      event_key: 'reuse-evt-2',
      timestamp_seconds: nowSec + 1,
      model: 'gemini-3-flash',
      input_tokens: 200,
      output_tokens: 100,
      cached_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 300,
      source_id: 'src-reuse',
      generation_index: 1,
    },
  ]);
  for (const entry of manager.cachedSummariesByAccount.values()) {
    entry.expiresAt = 0;
  }

  const refreshed = await manager.getUsageSummary(false);
  assert.equal(refreshed.all_time.totals.total_tokens, 800, '账本写入变更后必须失效旧指纹并返回最新汇总');
  assert.equal(refreshed.all_time.totals.request_count, 2);
});
