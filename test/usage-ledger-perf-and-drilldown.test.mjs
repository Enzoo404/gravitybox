import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  closeSqliteReadPool,
  getIdleSqliteWorkerCountForTest,
  getSqliteScanPoolStatsForTest,
  MAX_ACTIVE_SCAN_WORKERS,
  resetSqliteScanPoolTestCounters,
  runUsageDbScanInWorker,
  setIdleWorkerTtlForTest,
} from '../dist/sqlite-read.js';
import {
  clearLedgerConversationsCacheForTests,
  getLedgerConversationsCacheKeysForTests,
} from '../dist/usage/aggregate-conversations-page.js';
import {
  clearDistinctModelEffortCacheForTests,
  getDistinctModelEffortCacheKeysForTests,
} from '../dist/usage/aggregate-events-helpers.js';
import {
  getLedgerUserVersion,
  LEDGER_SCHEMA_VERSION_V3,
  V3_EVENTS_TABLE_SQL,
  V3_INDEXES_AND_TRIGGERS_SQL,
  V3_SECONDARY_TABLES_SQL,
} from '../dist/usage/ledger-schema-v3.js';
import { preloadAnnualMetaFromIndex, preloadInsightsMetaFromIndex } from '../dist/usage/worker-insights-preload.js';
import { handleSaveOp } from '../dist/usage/worker-ops-save.js';
import { ensureLedgerSchemaInitialized, getDbIdentity } from '../dist/usage/worker-validation.js';
import { UsageStatsManager } from '../dist/usage.js';
import {
  aggregateLedger,
  buildInsightEventIndexSelectQuery,
  getAggregateIndexCacheStats,
  invalidateAggregateIndexCache,
  ledgerConversationsPage,
  ledgerEventPage,
  resolveCanonicalScopedSessionKey,
} from '../dist/usage-aggregate.js';
import { UsageLedger } from '../dist/usage-ledger.js';
import { runLedgerWorkerRequestForTest } from '../dist/usage-ledger-worker.js';

const TEST_PRICES = {
  'gemini-3-flash': { model: 'gemini-3-flash', input: 1, output: 2, cached: 0.1, cacheWrite: 0.25 },
  'claude-sonnet-4': { model: 'claude-sonnet-4', input: 3, output: 15, cached: 0.3, cacheWrite: 3.75 },
};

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

function createV3Db(dbPath) {
  const db = new DatabaseSync(dbPath);
  ensureLedgerSchemaInitialized(db, dbPath, 0);
  return db;
}

test('C3: 非 UUID db_file 与纯空白 source_id/trajectory_id 匿名行下钻绝不返回 0 条且保持单调一致', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-v146-c3-'));
  const dbPath = join(dir, 'ledger.sqlite');
  const db = createV3Db(dbPath);
  t.after(async () => {
    clearLedgerConversationsCacheForTests();
    clearDistinctModelEffortCacheForTests();
    db.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const nowSec = Math.floor(Date.now() / 1000);
  const events = [
    {
      event_key: 'c3-uuid-1',
      timestamp_seconds: nowSec - 300,
      model: 'gemini-3-flash',
      input_tokens: 100,
      output_tokens: 50,
      cached_tokens: 0,
      total_tokens: 150,
      db_file: '11111111-1111-1111-1111-111111111111.db',
    },
    {
      event_key: 'c3-anon-nonuuid-db',
      timestamp_seconds: nowSec - 200,
      model: 'gemini-3-flash',
      input_tokens: 200,
      output_tokens: 80,
      cached_tokens: 0,
      total_tokens: 280,
      db_file: 'legacy_custom_session.db',
      source_id: '',
      trajectory_id: '',
    },
    {
      event_key: 'c3-anon-whitespace',
      timestamp_seconds: nowSec - 100,
      model: 'claude-sonnet-4',
      input_tokens: 300,
      output_tokens: 90,
      cached_tokens: 10,
      total_tokens: 400,
      db_file: 'notes_archive.db',
      source_id: '   ',
      trajectory_id: '   ',
    },
  ];

  handleSaveOp(db, dbPath, events, { billingPrices: TEST_PRICES }, () => []);
  const agg = aggregateLedger(db, {
    prices: TEST_PRICES,
    accountId: 'all',
    environmentId: 'all',
    accounts: [],
    now: nowSec,
  });
  const snapshot = agg.ledger_snapshot;

  clearLedgerConversationsCacheForTests();
  const convs = ledgerConversationsPage(db, {
    snapshot,
    period: 'all',
    query: '',
    offset: 0,
    limit: 50,
  });
  assert.equal(convs.total, 3, '应聚合出 1 个 UUID 会话与 2 个独立匿名事件会话');
  assert.equal(convs.rows.length, 3, '返回页行必须非空且数量匹配');

  // 1. 在会话作用域缓存已预热的情况下逐个下钻（缓存须识别 hasAnonymousRows 并安全回退 gb_conv_id）
  for (const row of convs.rows) {
    const page = ledgerEventPage(db, {
      snapshot,
      period: 'all',
      query: '',
      offset: 0,
      limit: 50,
      conversationId: row.conversation_id,
    });
    assert.equal(page.total, 1, `缓存预热下会话 ${row.conversation_id} 下钻必须精确返回 1 条`);
    assert.equal(page.rows[0]?.total_tokens, row.total_tokens);
  }

  // 2. 清空会话缓存后直接下钻（走 SELECT DISTINCT 真源判定，命中匿名行立即中止 pushdown 回退 gb_conv_id）
  clearLedgerConversationsCacheForTests();
  for (const row of convs.rows) {
    const page = ledgerEventPage(db, {
      snapshot,
      period: 'all',
      query: '',
      offset: 0,
      limit: 50,
      conversationId: row.conversation_id,
    });
    assert.equal(page.total, 1, `无缓存下会话 ${row.conversation_id} 下钻必须精确返回 1 条`);
    assert.equal(page.rows[0]?.total_tokens, row.total_tokens);
  }

  // 3. 单调性校验：缩小 query 范围后结果数只能 <= 原全量下钻，绝不可从 0 突变回 1
  const anonWhitespaceConv = convs.rows.find((r) => r.total_tokens === 400);
  assert.ok(anonWhitespaceConv);
  clearLedgerConversationsCacheForTests();
  const fullDrill = ledgerEventPage(db, {
    snapshot,
    period: 'all',
    query: '',
    offset: 0,
    limit: 50,
    conversationId: anonWhitespaceConv.conversation_id,
  });
  const narrowedMatch = ledgerEventPage(db, {
    snapshot,
    period: 'all',
    query: 'claude-sonnet-4',
    offset: 0,
    limit: 50,
    conversationId: anonWhitespaceConv.conversation_id,
  });
  const narrowedMiss = ledgerEventPage(db, {
    snapshot,
    period: 'all',
    query: 'gemini-3-flash',
    offset: 0,
    limit: 50,
    conversationId: anonWhitespaceConv.conversation_id,
  });
  assert.equal(fullDrill.total, 1);
  assert.equal(narrowedMatch.total, 1);
  assert.equal(narrowedMiss.total, 0);
});

test('P6 + P3 + P1: events_active_db_file 索引无破坏补建、同快照元组缓存复用、模型去重缓存与精简列会话聚合等价', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-v146-p136-'));
  const dbPath = join(dir, 'ledger.sqlite');
  const db = createV3Db(dbPath);
  t.after(async () => {
    clearLedgerConversationsCacheForTests();
    clearDistinctModelEffortCacheForTests();
    db.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  // 确认新建 v3 库存在 events_active_db_file 索引且 user_version = 3
  assert.equal(getLedgerUserVersion(db), LEDGER_SCHEMA_VERSION_V3);
  const idxBefore = db
    .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='events_active_db_file'")
    .get();
  assert.equal(idxBefore?.name, 'events_active_db_file');

  // 模拟已有 v3 老库缺少该二级索引，经 ensureLedgerSchemaInitialized 安全补建且不修改 user_version
  db.exec('DROP INDEX events_active_db_file;');
  assert.equal(
    db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='events_active_db_file'").get(),
    undefined,
  );
  // 模拟新进程重新打开已有 v3 库（换一个 dbPath 标识绕过进程内 initializedDbIdentities 缓存）
  ensureLedgerSchemaInitialized(db, `${dbPath}#reopen`, LEDGER_SCHEMA_VERSION_V3);
  assert.equal(getLedgerUserVersion(db), LEDGER_SCHEMA_VERSION_V3);
  assert.equal(
    db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='events_active_db_file'").get()?.name,
    'events_active_db_file',
  );

  const nowSec = Math.floor(Date.now() / 1000);
  handleSaveOp(
    db,
    dbPath,
    [
      {
        event_key: 'p1-ev-1',
        timestamp_seconds: nowSec - 120,
        model: 'claude-sonnet-4',
        thinking_effort: 'high',
        input_tokens: 500,
        output_tokens: 200,
        cached_tokens: 100,
        cache_write_tokens: 50,
        total_tokens: 850,
        streaming_duration_seconds: 4,
        turn_index: 1,
        db_file: '22222222-2222-2222-2222-222222222222.db',
      },
      {
        event_key: 'p1-ev-2',
        timestamp_seconds: nowSec - 60,
        model: 'gemini-3-flash',
        thinking_effort: 'low',
        input_tokens: 300,
        output_tokens: 100,
        cached_tokens: 50,
        total_tokens: 450,
        streaming_duration_seconds: 2,
        turn_index: 2,
        db_file: '22222222-2222-2222-2222-222222222222.db',
      },
      {
        event_key: 'p1-ev-3',
        timestamp_seconds: nowSec - 30,
        model: 'gemini-3-flash',
        input_tokens: 400,
        output_tokens: 100,
        cached_tokens: 0,
        total_tokens: 500,
        environment_kind: 'ssh',
        environment_id: 'ssh:gpu-box',
        environment_label: 'gpu-box',
        source_id: 'ssh-src-1',
      },
    ],
    { billingPrices: TEST_PRICES },
    () => [],
  );

  const agg = aggregateLedger(db, {
    prices: TEST_PRICES,
    accountId: 'all',
    environmentId: 'all',
    accounts: [],
    now: nowSec,
  });
  const snapshot = agg.ledger_snapshot;

  clearLedgerConversationsCacheForTests();
  const convPage = ledgerConversationsPage(db, {
    snapshot,
    period: 'all',
    query: '',
    offset: 0,
    limit: 20,
    dbCacheKey: dbPath,
  });
  assert.equal(convPage.total, 2);
  const localConv = convPage.rows.find((r) => r.environment_kind === 'local');
  assert.ok(localConv);
  assert.equal(localConv.request_count, 2);
  assert.equal(localConv.turn_count, 2);
  assert.equal(localConv.total_tokens, 1300);
  assert.equal(localConv.output_tps, 50); // (200+100)/(4+2) = 50

  // 同快照带 query + conversationId 下钻（复用会话作用域缓存元组 + 命中 distinctModelEffort 缓存）
  const drillCachedAll = ledgerEventPage(db, {
    snapshot,
    period: 'all',
    query: '',
    offset: 0,
    limit: 20,
    conversationId: localConv.conversation_id,
    dbCacheKey: dbPath,
  });
  const drillCachedEffort = ledgerEventPage(db, {
    snapshot,
    period: 'all',
    query: 'high',
    offset: 0,
    limit: 20,
    conversationId: localConv.conversation_id,
    dbCacheKey: dbPath,
  });
  assert.equal(drillCachedAll.total, 2);
  assert.equal(drillCachedEffort.total, 1);
  assert.equal(drillCachedEffort.rows[0]?.thinking_effort, 'high');

  // 清空全部缓存后结果完全一致
  clearLedgerConversationsCacheForTests();
  clearDistinctModelEffortCacheForTests();
  const drillUncachedAll = ledgerEventPage(db, {
    snapshot,
    period: 'all',
    query: '',
    offset: 0,
    limit: 20,
    conversationId: localConv.conversation_id,
    dbCacheKey: dbPath,
  });
  const drillUncachedEffort = ledgerEventPage(db, {
    snapshot,
    period: 'all',
    query: 'high',
    offset: 0,
    limit: 20,
    conversationId: localConv.conversation_id,
    dbCacheKey: dbPath,
  });
  assert.deepEqual(drillCachedAll.rows, drillUncachedAll.rows);
  assert.deepEqual(drillCachedEffort.rows, drillUncachedEffort.rows);
});

test('P9 + P5: 事务内 aliasMap 正确去重且干净写入推进 rates_reconciled_rev/rates_clean_rev 并命中 SQL pushdown', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-v146-p59-'));
  const dbPath = join(dir, 'ledger.sqlite');
  const db = createV3Db(dbPath);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const nowSec = Math.floor(Date.now() / 1000);
  // 1. 先写入一条旧键事件，再写入带 legacy_event_key 的新规范键事件，触发 event_aliases 写入
  handleSaveOp(
    db,
    dbPath,
    [
      {
        event_key: 'legacy-key-1',
        timestamp_seconds: nowSec - 500,
        model: 'gemini-3-flash',
        input_tokens: 100,
        output_tokens: 50,
        cached_tokens: 0,
        total_tokens: 150,
        db_file: '33333333-3333-3333-3333-333333333333.db',
      },
    ],
    { billingPrices: TEST_PRICES },
    () => [],
  );
  handleSaveOp(
    db,
    dbPath,
    [
      {
        event_key: 'canon-key-1',
        legacy_event_key: 'legacy-key-1',
        timestamp_seconds: nowSec - 500,
        model: 'gemini-3-flash',
        input_tokens: 100,
        output_tokens: 50,
        cached_tokens: 0,
        total_tokens: 150,
        source_id: 'src-canon',
        generation_index: 0,
        db_file: '33333333-3333-3333-3333-333333333333.db',
      },
    ],
    { billingPrices: TEST_PRICES },
    () => [],
  );
  const aliasRow = db.prepare("SELECT event_key FROM event_aliases WHERE legacy_key='legacy-key-1'").get();
  assert.equal(aliasRow?.event_key, 'canon-key-1');

  // 2. 执行两次 aggregate：第一次写 rates_reconciled_rev，第二次命中 pushdown 并证明整库干净写入 rates_clean_rev
  aggregateLedger(db, { prices: TEST_PRICES, accountId: 'all', environmentId: 'all', accounts: [], now: nowSec });
  aggregateLedger(db, { prices: TEST_PRICES, accountId: 'all', environmentId: 'all', accounts: [], now: nowSec });

  const metaBefore = Object.fromEntries(
    db
      .prepare("SELECT key, value FROM ledger_meta WHERE key IN ('rates_reconciled_rev','rates_clean_rev')")
      .all()
      .map((r) => [r.key, r.value]),
  );
  const revBefore = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get().n);
  const rateRevBefore = Number(db.prepare('SELECT COALESCE(MAX(version),0) AS n FROM rate_changes').get().n);
  assert.equal(metaBefore.rates_reconciled_rev, `${revBefore}:${rateRevBefore}`);
  assert.equal(metaBefore.rates_clean_rev, `${revBefore}:${rateRevBefore}`);

  // 3. 在存在 alias 的情况下再写入一批新事件（含命中旧 alias 的重复上报 + 新独立事件），验证 P9 去重与 P5 自动推进
  handleSaveOp(
    db,
    dbPath,
    [
      {
        event_key: 'legacy-key-1',
        timestamp_seconds: nowSec - 500,
        model: 'gemini-3-flash',
        input_tokens: 100,
        output_tokens: 50,
        cached_tokens: 0,
        total_tokens: 150,
        db_file: '33333333-3333-3333-3333-333333333333.db',
      },
      {
        event_key: 'fresh-clean-1',
        timestamp_seconds: nowSec - 50,
        model: 'claude-sonnet-4',
        input_tokens: 1000,
        output_tokens: 500,
        cached_tokens: 200,
        cache_write_tokens: 100,
        total_tokens: 1800,
        source_id: 'src-fresh',
        generation_index: 1,
      },
    ],
    { billingPrices: TEST_PRICES },
    () => [],
  );

  const revAfter = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get().n);
  const rateRevAfter = Number(db.prepare('SELECT COALESCE(MAX(version),0) AS n FROM rate_changes').get().n);
  assert.ok(revAfter > revBefore);
  const metaAfter = Object.fromEntries(
    db
      .prepare("SELECT key, value FROM ledger_meta WHERE key IN ('rates_reconciled_rev','rates_clean_rev')")
      .all()
      .map((r) => [r.key, r.value]),
  );
  assert.equal(
    metaAfter.rates_reconciled_rev,
    `${revAfter}:${rateRevAfter}`,
    '干净写入应同步推进 rates_reconciled_rev',
  );
  assert.equal(metaAfter.rates_clean_rev, `${revAfter}:${rateRevAfter}`, '干净写入应同步推进 rates_clean_rev');

  // 4. SQL pushdown 结果与强制流式基准必须 100% 一致
  const pushdownSummary = aggregateLedger(db, {
    prices: TEST_PRICES,
    accountId: 'all',
    environmentId: 'all',
    accounts: [],
    now: nowSec,
  });
  db.prepare("DELETE FROM ledger_meta WHERE key IN ('rates_reconciled_rev','rates_clean_rev')").run();
  const streamSummary = aggregateLedger(db, {
    prices: TEST_PRICES,
    accountId: 'all',
    environmentId: 'all',
    accounts: [],
    now: nowSec,
  });
  assert.equal(pushdownSummary.all_time.totals.request_count, 2, '旧 alias 重复上报不得双计');
  assert.deepEqual(pushdownSummary.all_time.totals, streamSummary.all_time.totals);
  assert.equal(pushdownSummary.all_time.estimated_usd, streamSummary.all_time.estimated_usd);
  assert.deepEqual(pushdownSummary.today.totals, streamSummary.today.totals);

  // 5. 写入一条未定价模型事件后，不得错误推进 rates_reconciled_rev，且必须清除 rates_clean_rev
  aggregateLedger(db, { prices: TEST_PRICES, accountId: 'all', environmentId: 'all', accounts: [], now: nowSec });
  handleSaveOp(
    db,
    dbPath,
    [
      {
        event_key: 'unpriced-model-ev',
        timestamp_seconds: nowSec - 10,
        model: 'mystery-unpriced-model-xyz',
        input_tokens: 100,
        output_tokens: 50,
        cached_tokens: 0,
        total_tokens: 150,
      },
    ],
    { billingPrices: TEST_PRICES },
    () => [],
  );
  const revUnpriced = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get().n);
  const rateRevUnpriced = Number(db.prepare('SELECT COALESCE(MAX(version),0) AS n FROM rate_changes').get().n);
  const metaUnpriced = Object.fromEntries(
    db
      .prepare("SELECT key, value FROM ledger_meta WHERE key IN ('rates_reconciled_rev','rates_clean_rev')")
      .all()
      .map((r) => [r.key, r.value]),
  );
  assert.notEqual(metaUnpriced.rates_reconciled_rev, `${revUnpriced}:${rateRevUnpriced}`);
  assert.equal(metaUnpriced.rates_clean_rev, undefined);
});

test('P4: preWindowPromptSessionKeys 窗口反查与全历史 SELECT DISTINCT 交集 100% 集合等价', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-v146-p4-'));
  const dbPath = join(dir, 'ledger.sqlite');
  const db = createV3Db(dbPath);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const cutoff = 1_750_000_000;
  const asOf = cutoff + 86_400;
  const uuidHit = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const uuidCrossExt = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const uuidNoPrePrompt = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
  const uuidOnlyOld = 'dddddddd-dddd-dddd-dddd-dddddddddddd';

  handleSaveOp(
    db,
    dbPath,
    [
      // 1. UUID .db 跨窗口命中
      {
        event_key: 'p4-1a',
        timestamp_seconds: cutoff - 100,
        model: 'gemini-3-flash',
        input_tokens: 10,
        output_tokens: 5,
        cached_tokens: 0,
        total_tokens: 15,
        db_file: `${uuidHit}.db`,
        account_id: 'acc-1',
      },
      {
        event_key: 'p4-1b',
        timestamp_seconds: cutoff + 100,
        model: 'gemini-3-flash',
        input_tokens: 20,
        output_tokens: 5,
        cached_tokens: 0,
        total_tokens: 25,
        db_file: `${uuidHit}.db`,
        account_id: 'acc-1',
      },
      // 2. UUID 窗口前 .pb、窗口内 .db 跨扩展名命中
      {
        event_key: 'p4-2a',
        timestamp_seconds: cutoff - 200,
        model: 'gemini-3-flash',
        input_tokens: 0,
        output_tokens: 5,
        cached_tokens: 30,
        total_tokens: 35,
        db_file: `${uuidCrossExt}.pb`,
        account_id: 'acc-1',
      },
      {
        event_key: 'p4-2b',
        timestamp_seconds: cutoff + 200,
        model: 'gemini-3-flash',
        input_tokens: 10,
        output_tokens: 5,
        cached_tokens: 0,
        total_tokens: 15,
        db_file: `${uuidCrossExt}.db`,
        account_id: 'acc-1',
      },
      // 3. 窗口前 0 prompt tokens（不应命中）
      {
        event_key: 'p4-3a',
        timestamp_seconds: cutoff - 50,
        model: 'gemini-3-flash',
        input_tokens: 0,
        output_tokens: 20,
        cached_tokens: 0,
        cache_write_tokens: 0,
        total_tokens: 20,
        db_file: `${uuidNoPrePrompt}.db`,
        account_id: 'acc-1',
      },
      {
        event_key: 'p4-3b',
        timestamp_seconds: cutoff + 50,
        model: 'gemini-3-flash',
        input_tokens: 10,
        output_tokens: 5,
        cached_tokens: 0,
        total_tokens: 15,
        db_file: `${uuidNoPrePrompt}.db`,
        account_id: 'acc-1',
      },
      // 4. 仅在窗口前的老会话（不应命中）
      {
        event_key: 'p4-4a',
        timestamp_seconds: cutoff - 300,
        model: 'gemini-3-flash',
        input_tokens: 50,
        output_tokens: 10,
        cached_tokens: 0,
        total_tokens: 60,
        db_file: `${uuidOnlyOld}.db`,
        account_id: 'acc-1',
      },
      // 5. source_id 作用域（CLI）跨窗口命中
      {
        event_key: 'p4-5a',
        timestamp_seconds: cutoff - 80,
        model: 'gemini-3-flash',
        input_tokens: 15,
        output_tokens: 5,
        cached_tokens: 0,
        total_tokens: 20,
        source_id: 'antigravity-cli:session-1',
        account_id: 'acc-1',
      },
      {
        event_key: 'p4-5b',
        timestamp_seconds: cutoff + 80,
        model: 'gemini-3-flash',
        input_tokens: 15,
        output_tokens: 5,
        cached_tokens: 0,
        total_tokens: 20,
        source_id: 'antigravity-cli:session-1',
        account_id: 'acc-1',
      },
      // 6. trajectory_id 跨不同 db_file 命中 + 仅窗口内新 trajectory
      {
        event_key: 'p4-6a',
        timestamp_seconds: cutoff - 90,
        model: 'gemini-3-flash',
        input_tokens: 12,
        output_tokens: 4,
        cached_tokens: 0,
        total_tokens: 16,
        trajectory_id: 'traj-cross-db',
        db_file: 'old-host.db',
        account_id: 'acc-1',
      },
      {
        event_key: 'p4-6b',
        timestamp_seconds: cutoff + 90,
        model: 'gemini-3-flash',
        input_tokens: 12,
        output_tokens: 4,
        cached_tokens: 0,
        total_tokens: 16,
        trajectory_id: 'traj-cross-db',
        db_file: 'new-host.db',
        account_id: 'acc-1',
      },
      {
        event_key: 'p4-6c',
        timestamp_seconds: cutoff + 95,
        model: 'gemini-3-flash',
        input_tokens: 12,
        output_tokens: 4,
        cached_tokens: 0,
        total_tokens: 16,
        trajectory_id: 'traj-only-in-win',
        db_file: 'fresh-host.db',
        account_id: 'acc-1',
      },
      // 7. 匿名行（不进集合）
      {
        event_key: 'p4-7a',
        timestamp_seconds: cutoff - 10,
        model: 'gemini-3-flash',
        input_tokens: 5,
        output_tokens: 5,
        cached_tokens: 0,
        total_tokens: 10,
        db_file: 'non_uuid.db',
      },
      {
        event_key: 'p4-7b',
        timestamp_seconds: cutoff + 10,
        model: 'gemini-3-flash',
        input_tokens: 5,
        output_tokens: 5,
        cached_tokens: 0,
        total_tokens: 10,
        db_file: 'non_uuid.db',
      },
    ],
    { billingPrices: TEST_PRICES },
    () => [],
  );

  // 参考基准：原全历史 8 列 SELECT DISTINCT 交集
  const refInWin = new Set();
  for (const row of db
    .prepare(
      'SELECT DISTINCT account_id, account_email_lower, env_kind, env_id, env_label, trajectory_id, source_id, db_file FROM events WHERE is_superseded=0 AND is_synthetic=0 AND timestamp >= ? AND timestamp < ?',
    )
    .all(cutoff, asOf)) {
    const k = resolveCanonicalScopedSessionKey(row);
    if (k) refInWin.add(k);
  }
  const refPreWindow = new Set();
  for (const row of db
    .prepare(
      'SELECT DISTINCT account_id, account_email_lower, env_kind, env_id, env_label, trajectory_id, source_id, db_file FROM events WHERE is_superseded=0 AND is_synthetic=0 AND timestamp > 0 AND timestamp < ? AND (input_tokens + cached_tokens + cache_write_tokens) > 0',
    )
    .all(cutoff)) {
    const k = resolveCanonicalScopedSessionKey(row);
    if (k && refInWin.has(k)) refPreWindow.add(k);
  }

  const preloaded = preloadInsightsMetaFromIndex(db, {}, cutoff, asOf);
  assert.deepEqual(
    [...preloaded.meta.preWindowPromptSessionKeys].sort(),
    [...refPreWindow].sort(),
    '窗口反查结果必须与全历史 SELECT DISTINCT 交集 100% 集合等价',
  );
  assert.equal(preloaded.meta.preWindowPromptSessionKeys.size, 4);
});

test('P2: 多 DB 并发扫盘受限于 MAX_ACTIVE_SCAN_WORKERS=3 复用活跃 Worker，完成后仅保留 <=1 空闲 Worker 并按 TTL 回收归零', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-v146-p2-'));
  const dbPaths = [];
  for (let i = 0; i < 10; i++) {
    const p = join(dir, `session-${i}.db`);
    const db = new DatabaseSync(p);
    db.exec(
      'CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);',
    );
    db.close();
    dbPaths.push(p);
  }

  await closeSqliteReadPool();
  setIdleWorkerTtlForTest(120);
  resetSqliteScanPoolTestCounters();
  let ledger;
  t.after(async () => {
    try {
      await ledger?.close(2000);
    } catch {
      // ignore
    }
    setIdleWorkerTtlForTest();
    await closeSqliteReadPool();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const results = await Promise.all(
    dbPaths.map((dbPath) =>
      runUsageDbScanInWorker({
        dbPath,
        inlineBlobLimitBytes: 262_144,
      }),
    ),
  );
  assert.equal(results.length, 10);
  for (const res of results) {
    assert.equal(res.ok, true);
  }

  const stats = getSqliteScanPoolStatsForTest();
  assert.ok(
    stats.totalWorkersCreated <= MAX_ACTIVE_SCAN_WORKERS,
    `并发扫 10 个 DB 创建的 Worker 线程数 (${stats.totalWorkersCreated}) 不得超过上限 ${MAX_ACTIVE_SCAN_WORKERS}`,
  );
  assert.equal(stats.activeScanWorkers, 0);
  assert.equal(stats.queuedScanTasks, 0);
  assert.ok(getIdleSqliteWorkerCountForTest() <= 1, '整批结束后空闲池上限必须保持 <= 1');

  const drained = await waitFor(() => getIdleSqliteWorkerCountForTest() === 0, 3000);
  assert.equal(drained, true, '超过 idle TTL 后空闲 Worker 必须彻底回收至 0');

  // 顺带验证 UsageLedger 端到端写入 + 下钻无回归
  ledger = new UsageLedger(dir);
  const nowSec = Math.floor(Date.now() / 1000);
  await ledger.save(
    [
      {
        event_key: 'e2e-nonuuid-1',
        timestamp_seconds: nowSec,
        model: 'gemini-3-flash',
        input_tokens: 100,
        output_tokens: 20,
        cached_tokens: 0,
        total_tokens: 120,
        db_file: 'custom_non_uuid.db',
      },
    ],
    { billingPrices: TEST_PRICES },
  );
  const summary = await ledger.aggregate({
    prices: TEST_PRICES,
    accountId: 'all',
    environmentId: 'all',
    accounts: [],
    now: nowSec,
  });
  const convs = await ledger.conversations({
    snapshot: summary.ledger_snapshot,
    period: 'all',
    query: '',
    offset: 0,
    limit: 20,
  });
  assert.equal(convs.total, 1);
  const evs = await ledger.events({
    snapshot: summary.ledger_snapshot,
    period: 'all',
    query: '',
    offset: 0,
    limit: 20,
    conversationId: convs.rows[0].conversation_id,
  });
  assert.equal(evs.total, 1);
});

function createMinimalV2Db(dbPath, nowSec) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, account_id TEXT, model TEXT NOT NULL, payload TEXT NOT NULL, observed_at REAL NOT NULL DEFAULT 0, created_seq INTEGER NOT NULL DEFAULT 0, updated_seq INTEGER NOT NULL DEFAULT 0);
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
    const ev = {
      event_key: 'v2-cache-ev-1',
      source_id: 'src-v2-1',
      generation_index: 0,
      db_file: '44444444-4444-4444-8444-444444444444.db',
      model: 'gemini-3-flash',
      input_tokens: 500,
      output_tokens: 100,
      cached_tokens: 0,
      total_tokens: 600,
      timestamp_seconds: nowSec - 120,
      account_id: 'acc-1',
      account_email: 'alice@example.invalid',
      account_confidence: 'observed',
      environment_kind: 'local',
      environment_id: 'local',
    };
    const payload = JSON.stringify(ev);
    db.prepare(
      'INSERT INTO events(event_key, timestamp, account_id, model, payload, observed_at, created_seq, updated_seq) VALUES(?,?,?,?,?,?,1,1)',
    ).run(ev.event_key, ev.timestamp_seconds, ev.account_id, ev.model, payload, nowSec);
    db.prepare('INSERT INTO event_revisions(seq, event_key, timestamp, payload) VALUES(1,?,?,?)').run(
      ev.event_key,
      ev.timestamp_seconds,
      payload,
    );
    db.prepare("INSERT INTO ledger_meta(key, value) VALUES('ledger_instance_id', 'inst-v2-cache-test')").run();
    db.prepare("INSERT INTO ledger_meta(key, value) VALUES('imported_legacy_stamp', 'done')").run();
    db.exec('PRAGMA user_version = 2;');
  } finally {
    db.close();
  }
}

test('C-New1: 迁移、手动压缩与自动一次性压缩变更 inode 后彻底清理旧 inode 三大缓存且无死 UDF 导出', async (t) => {
  const aggMod = await import('../dist/usage-aggregate.js');
  const idMod = await import('../dist/usage/aggregate-identity.js');
  assert.equal('registerScopedSessionKeyFunction' in aggMod, false, '死导出 registerScopedSessionKeyFunction 应已移除');
  assert.equal('registerScopedSessionKeyFunction' in idMod, false, 'aggregate-identity 不得残留死导出');

  const dir = await mkdtemp(join(tmpdir(), 'gb-v146-cnew1-'));
  const dbPath = join(dir, 'usage-ledger-v2.sqlite');
  const legacyPath = join(dir, 'usage-ledger.json');
  t.after(async () => {
    invalidateAggregateIndexCache();
    clearLedgerConversationsCacheForTests();
    clearDistinctModelEffortCacheForTests();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const nowSec = Math.floor(Date.now() / 1000);
  createMinimalV2Db(dbPath, nowSec);

  const warmAllThreeCaches = () => {
    const agg = runLedgerWorkerRequestForTest({
      path: dbPath,
      legacyPath,
      operation: 'aggregate',
      options: {
        prices: TEST_PRICES,
        accountId: 'all',
        environmentId: 'all',
        accounts: [{ id: 'acc-1', email: 'alice@example.invalid' }],
        now: nowSec,
      },
    });
    runLedgerWorkerRequestForTest({
      path: dbPath,
      legacyPath,
      operation: 'conversations',
      options: {
        snapshot: agg.ledger_snapshot,
        period: 'all',
        query: '',
        offset: 0,
        limit: 20,
      },
    });
    runLedgerWorkerRequestForTest({
      path: dbPath,
      legacyPath,
      operation: 'events',
      options: {
        snapshot: agg.ledger_snapshot,
        period: 'all',
        query: 'gemini',
        offset: 0,
        limit: 20,
      },
    });
  };

  const hasIdInAllCaches = (dbId) => ({
    agg: getAggregateIndexCacheStats().keys.some((k) => k.startsWith(`${dbId}|`)),
    conv: getLedgerConversationsCacheKeysForTests().some((k) => k.startsWith(`${dbId}\0`)),
    model: getDistinctModelEffortCacheKeysForTests().some((k) => k.startsWith(`${dbId}\0`)),
  });

  // 1. v2 -> v3 原子迁移后清理旧 inode 缓存
  invalidateAggregateIndexCache();
  clearLedgerConversationsCacheForTests();
  clearDistinctModelEffortCacheForTests();
  const v2DbId = getDbIdentity(dbPath);
  warmAllThreeCaches();
  assert.deepEqual(hasIdInAllCaches(v2DbId), { agg: true, conv: true, model: true });

  runLedgerWorkerRequestForTest({
    path: dbPath,
    legacyPath,
    operation: 'save',
    hasProcessLease: true,
    events: [
      {
        event_key: 'v3-migrated-ev-2',
        source_id: 'src-v3-2',
        generation_index: 0,
        db_file: '44444444-4444-4444-8444-444444444444.db',
        model: 'claude-sonnet-4',
        input_tokens: 200,
        output_tokens: 100,
        cached_tokens: 0,
        total_tokens: 300,
        timestamp_seconds: nowSec - 60,
      },
    ],
    options: { billingPrices: TEST_PRICES },
  });
  const afterMigrateDbId = getDbIdentity(dbPath);
  assert.notEqual(afterMigrateDbId, v2DbId, 'v2->v3 原子替换应产生新 inode');
  assert.deepEqual(
    hasIdInAllCaches(v2DbId),
    { agg: false, conv: false, model: false },
    'v2->v3 迁移后旧 inode 在三大缓存中的条目必须全部清空',
  );

  // 2. 手动 compact 后清理三大缓存（无论是否发生回滚换 inode，新旧 dbId 均须清空）
  warmAllThreeCaches();
  assert.deepEqual(hasIdInAllCaches(afterMigrateDbId), { agg: true, conv: true, model: true });
  const manualRes = runLedgerWorkerRequestForTest({
    path: dbPath,
    legacyPath,
    operation: 'compact',
    options: { force: true },
  });
  assert.equal(manualRes.compacted, true);
  const afterManualCompactDbId = getDbIdentity(dbPath);
  assert.deepEqual(
    hasIdInAllCaches(afterMigrateDbId),
    { agg: false, conv: false, model: false },
    '手动 compact 后旧 dbId 在三大缓存中的条目必须全部清空',
  );
  assert.deepEqual(
    hasIdInAllCaches(afterManualCompactDbId),
    { agg: false, conv: false, model: false },
    '手动 compact 后新 dbId 在三大缓存中的条目必须全部清空',
  );

  // 3. 自动 one-time compact（经 prune 触发）后必须同步清理包括 distinct model 在内的三大缓存
  warmAllThreeCaches();
  assert.deepEqual(hasIdInAllCaches(afterManualCompactDbId), { agg: true, conv: true, model: true });
  const rawDb = new DatabaseSync(dbPath);
  rawDb.prepare("DELETE FROM ledger_meta WHERE key='storage_compaction_v'").run();
  rawDb.close();

  const pruneRes = runLedgerWorkerRequestForTest({
    path: dbPath,
    legacyPath,
    operation: 'prune',
  });
  assert.equal(pruneRes.pruned, true);
  const afterAutoCompactDbId = getDbIdentity(dbPath);
  assert.deepEqual(
    hasIdInAllCaches(afterManualCompactDbId),
    { agg: false, conv: false, model: false },
    '自动 one-time compact 后旧 dbId 在三大缓存（含 distinct model 缓存）中的条目必须全部清空',
  );
  assert.deepEqual(
    hasIdInAllCaches(afterAutoCompactDbId),
    { agg: false, conv: false, model: false },
    '自动 one-time compact 后新 dbId 在三大缓存（含 distinct model 缓存）中的条目必须全部清空',
  );
});

function createMinimalSessionDb(dbPath, nowSec, inputTokens, outputTokens) {
  const encodeVarint = (n) => {
    const out = [];
    let v = BigInt(n);
    while (v >= 0x80n) {
      out.push(Number((v & 0x7fn) | 0x80n));
      v >>= 7n;
    }
    out.push(Number(v));
    return Buffer.from(out);
  };
  const encodeLD = (fieldNum, buf) => Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
  const encodeVF = (fieldNum, val) => Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(val)]);
  const usageBuf = Buffer.concat([encodeVF(2, inputTokens), encodeVF(3, outputTokens), encodeVF(5, 0)]);
  const timingBuf = encodeLD(4, encodeVF(1, nowSec));
  const wrapped = Buffer.concat([
    encodeLD(19, Buffer.from('gemini-3-flash')),
    encodeLD(4, usageBuf),
    encodeLD(9, timingBuf),
  ]);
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

test('P-ScanWorker: 多库冷扫通过 manager-collect 复用活跃 Worker（零反复销毁重建），结束后保持 idle<=1 且 TTL 归零', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gb-v146-scan-reuse-'));
  const stateDir = join(root, 'state');
  const geminiDir = join(root, 'gemini');
  const convDir = join(geminiDir, 'antigravity', 'conversations');
  await mkdir(stateDir, { recursive: true });
  await mkdir(convDir, { recursive: true });

  const nowSec = Math.floor(Date.now() / 1000) - 60;
  for (let i = 0; i < 18; i++) {
    createMinimalSessionDb(
      join(convDir, `10000000-0000-4000-8000-${String(i).padStart(12, '0')}.db`),
      nowSec - i,
      100 + i,
      50,
    );
  }

  await closeSqliteReadPool();
  setIdleWorkerTtlForTest(120);
  resetSqliteScanPoolTestCounters();
  const manager = new UsageStatsManager({ stateDir, geminiDir });
  manager.autoRemotePricingSync = false;
  t.after(async () => {
    setIdleWorkerTtlForTest();
    await manager.shutdown();
    await closeSqliteReadPool();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const summary = await manager.getUsageSummary(true);
  assert.equal(summary.databases_scanned, 18);
  assert.equal(summary.all_time.totals.request_count, 18);

  const stats = getSqliteScanPoolStatsForTest();
  assert.ok(
    stats.totalWorkersCreated <= MAX_ACTIVE_SCAN_WORKERS,
    `冷扫 18 个 DB 创建的 Worker 数 (${stats.totalWorkersCreated}) 必须 <= ${MAX_ACTIVE_SCAN_WORKERS}`,
  );
  assert.equal(stats.activeScanWorkers, 0);
  assert.equal(stats.queuedScanTasks, 0);
  assert.ok(getIdleSqliteWorkerCountForTest() <= 1, '扫盘结束后空闲池必须保持 <= 1');

  const drained = await waitFor(() => getIdleSqliteWorkerCountForTest() === 0, 3000);
  assert.equal(drained, true, '空闲超过 TTL 后 SQLite Worker 池必须彻底归零');
});

test('P-Drilldown & P-EventsSearch: 匿名行不误伤非匿名会话 SQL 下推、匿名下钻仍精确回退且空搜索免双扫', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-v146-drilldown-opt-'));
  const dbPath = join(dir, 'ledger.sqlite');
  const db = createV3Db(dbPath);
  t.after(async () => {
    clearLedgerConversationsCacheForTests();
    clearDistinctModelEffortCacheForTests();
    db.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const nowSec = Math.floor(Date.now() / 1000);
  const events = [
    {
      event_key: 'opt-local-1',
      timestamp_seconds: nowSec - 500,
      model: 'gemini-3-flash',
      input_tokens: 100,
      output_tokens: 50,
      cached_tokens: 0,
      total_tokens: 150,
      db_file: 'aaaaaaaa-1111-4111-8111-111111111111.db',
    },
    {
      event_key: 'opt-local-2',
      timestamp_seconds: nowSec - 400,
      model: 'claude-sonnet-4',
      input_tokens: 200,
      output_tokens: 50,
      cached_tokens: 0,
      total_tokens: 250,
      db_file: 'aaaaaaaa-1111-4111-8111-111111111111.db',
    },
    {
      event_key: 'opt-ssh-1',
      timestamp_seconds: nowSec - 300,
      model: 'gemini-3-flash',
      input_tokens: 300,
      output_tokens: 60,
      cached_tokens: 0,
      total_tokens: 360,
      environment_kind: 'ssh',
      environment_id: 'ssh:dev-host',
      environment_label: 'dev-host',
      source_id: 'ssh-src-opt-1',
    },
    {
      event_key: 'opt-anon-archive',
      timestamp_seconds: nowSec - 200,
      model: 'gemini-3-flash',
      input_tokens: 400,
      output_tokens: 70,
      cached_tokens: 0,
      total_tokens: 470,
      db_file: 'token_usage_archive.db',
    },
    {
      event_key: 'opt-anon-nonuuid',
      timestamp_seconds: nowSec - 150,
      model: 'gemini-3-flash',
      input_tokens: 500,
      output_tokens: 80,
      cached_tokens: 0,
      total_tokens: 580,
      db_file: 'custom_non_uuid_notes.db',
      source_id: '',
      trajectory_id: '',
    },
    {
      event_key: 'opt-anon-blank',
      timestamp_seconds: nowSec - 100,
      model: 'claude-sonnet-4',
      input_tokens: 600,
      output_tokens: 90,
      cached_tokens: 0,
      total_tokens: 690,
      db_file: '',
      source_id: '   ',
      trajectory_id: '   ',
    },
  ];
  handleSaveOp(db, dbPath, events, { billingPrices: TEST_PRICES }, () => []);
  const agg = aggregateLedger(db, {
    prices: TEST_PRICES,
    accountId: 'all',
    environmentId: 'all',
    accounts: [],
    now: nowSec,
  });
  const snapshot = agg.ledger_snapshot;

  clearLedgerConversationsCacheForTests();
  const convs = ledgerConversationsPage(db, {
    snapshot,
    period: 'all',
    query: '',
    offset: 0,
    limit: 50,
    dbCacheKey: dbPath,
  });
  assert.equal(convs.total, 5, '应聚合出 2 个非匿名会话 + 3 个匿名单行会话');
  const localConv = convs.rows.find((r) => r.total_tokens === 400);
  const sshConv = convs.rows.find((r) => r.total_tokens === 360);
  const anonConvs = convs.rows.filter(
    (r) => r.total_tokens === 470 || r.total_tokens === 580 || r.total_tokens === 690,
  );
  assert.ok(localConv && sshConv && anonConvs.length === 3);

  const executedSqls = [];
  const origPrepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    executedSqls.push(String(sql));
    return origPrepare(sql);
  };

  // 1. 缓存命中路径：尽管存在匿名行，钻取非匿名本地/SSH 会话仍走 SQL tuple pushdown（不退化 gb_conv_id）
  executedSqls.length = 0;
  const cachedLocalDrill = ledgerEventPage(db, {
    snapshot,
    period: 'all',
    query: '',
    offset: 0,
    limit: 20,
    conversationId: localConv.conversation_id,
    dbCacheKey: dbPath,
  });
  assert.equal(cachedLocalDrill.total, 2);
  assert.equal(cachedLocalDrill.rows.length, 2);
  assert.equal(
    executedSqls.some((s) => s.includes('gb_conv_id(')),
    false,
    '缓存命中下钻取非匿名会话不得退化为全表 gb_conv_id()',
  );

  executedSqls.length = 0;
  const cachedSshDrill = ledgerEventPage(db, {
    snapshot,
    period: 'all',
    query: '',
    offset: 0,
    limit: 20,
    conversationId: sshConv.conversation_id,
    dbCacheKey: dbPath,
  });
  assert.equal(cachedSshDrill.total, 1);
  assert.equal(cachedSshDrill.rows[0]?.total_tokens, 360);
  assert.equal(
    executedSqls.some((s) => s.includes('gb_conv_id(')),
    false,
  );

  // 缓存命中下钻取各匿名会话：PERF-5 直接命中缓存的 event_key 主键 IN 下推，免 gb_conv_id 全表扫描
  for (const anonConv of anonConvs) {
    executedSqls.length = 0;
    const drill = ledgerEventPage(db, {
      snapshot,
      period: 'all',
      query: '',
      offset: 0,
      limit: 20,
      conversationId: anonConv.conversation_id,
      dbCacheKey: dbPath,
    });
    assert.equal(drill.total, 1);
    assert.equal(drill.rows[0]?.total_tokens, anonConv.total_tokens);
    assert.equal(
      executedSqls.some((s) => s.includes('gb_conv_id(')),
      false,
      'PERF-5: 缓存命中匿名会话下钻应走 event_key IN 主键下推，不得回退 gb_conv_id 全表扫描',
    );
    assert.equal(
      executedSqls.some((s) => s.includes('ei.event_key IN (')),
      true,
      'PERF-5: 缓存命中匿名会话下钻应使用 ei.event_key IN (...)',
    );
  }

  // 缓存命中下钻取不存在会话 ID（含匿名行场景）应直接 1=0 早退且不触发 gb_conv_id 全表扫描
  executedSqls.length = 0;
  const missingWithAnon = ledgerEventPage(db, {
    snapshot,
    period: 'all',
    query: '',
    offset: 0,
    limit: 20,
    conversationId: '000000000000',
    dbCacheKey: dbPath,
  });
  assert.equal(missingWithAnon.total, 0);
  assert.equal(missingWithAnon.rows.length, 0);
  assert.equal(missingWithAnon.has_more, false);
  assert.equal(
    executedSqls.some((s) => s.includes('gb_conv_id(')),
    false,
    'PERF-5: 缓存完备时零匹配会话下钻应直接早退，不得触发 gb_conv_id 全表扫描',
  );

  // 2. 无缓存路径（SELECT DISTINCT）：存在匿名行时，非匿名会话仍走 SQL tuple pushdown，匿名会话仍回退 gb_conv_id
  clearLedgerConversationsCacheForTests();
  executedSqls.length = 0;
  const uncachedLocalDrill = ledgerEventPage(db, {
    snapshot,
    period: 'all',
    query: '',
    offset: 0,
    limit: 20,
    conversationId: localConv.conversation_id,
    dbCacheKey: dbPath,
  });
  assert.equal(uncachedLocalDrill.total, 2);
  assert.equal(
    executedSqls.some((s) => s.includes('gb_conv_id(')),
    false,
    '无缓存下钻取非匿名会话遇到匿名行应跳过而非中断 pushdown',
  );

  for (const anonConv of anonConvs) {
    executedSqls.length = 0;
    const drill = ledgerEventPage(db, {
      snapshot,
      period: 'all',
      query: '',
      offset: 0,
      limit: 20,
      conversationId: anonConv.conversation_id,
      dbCacheKey: dbPath,
    });
    assert.equal(drill.total, 1);
    assert.equal(drill.rows[0]?.total_tokens, anonConv.total_tokens);
    assert.equal(
      executedSqls.some((s) => s.includes('gb_conv_id(')),
      true,
    );
  }

  // 3. 空搜索早退免双扫（columnar 路径与 pinned CTE 路径均跳过第二趟 SELECT）
  executedSqls.length = 0;
  const emptySearchCol = ledgerEventPage(db, {
    snapshot,
    period: 'all',
    query: 'nonexistent-model-xyz-404',
    offset: 0,
    limit: 20,
    dbCacheKey: dbPath,
  });
  assert.equal(emptySearchCol.total, 0);
  assert.deepEqual(emptySearchCol.rows, []);
  assert.equal(emptySearchCol.has_more, false);
  assert.equal(emptySearchCol.next_cursor, null);
  assert.equal(
    executedSqls.some((s) => s.includes('ORDER BY ei.timestamp DESC')),
    false,
    'columnar 路径 total === 0 时必须跳过第二趟分页 SELECT 扫描',
  );

  // 触发非 columnar pinned CTE 路径（覆写既有事件使 snapshot.revision 落后于覆写修订）
  db.prepare = origPrepare;
  handleSaveOp(
    db,
    dbPath,
    [{ ...events[0], output_tokens: 55, total_tokens: 155, source_observed_at: Date.now() }],
    { billingPrices: TEST_PRICES },
    () => [],
  );
  db.prepare = (sql) => {
    executedSqls.push(String(sql));
    return origPrepare(sql);
  };
  executedSqls.length = 0;
  const emptySearchRev = ledgerEventPage(db, {
    snapshot,
    period: 'all',
    query: 'nonexistent-model-xyz-404',
    offset: 0,
    limit: 20,
    dbCacheKey: dbPath,
  });
  assert.equal(emptySearchRev.total, 0);
  assert.deepEqual(emptySearchRev.rows, []);
  assert.equal(emptySearchRev.has_more, false);
  assert.equal(emptySearchRev.next_cursor, null);
  assert.equal(
    executedSqls.some((s) => s.includes('ORDER BY r.timestamp DESC')),
    false,
    'pinned CTE 路径 total === 0 时同样必须跳过第二趟分页 SELECT 扫描',
  );
});

function createV3SeqPerfDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(V3_EVENTS_TABLE_SQL);
  for (const sql of V3_SECONDARY_TABLES_SQL) db.exec(sql);
  for (const sql of V3_INDEXES_AND_TRIGGERS_SQL) db.exec(sql);
  db.exec(`PRAGMA user_version = ${LEDGER_SCHEMA_VERSION_V3};`);
  return db;
}

function seedV3SeqPerfEvent(
  db,
  { eventKey, timestamp, seq, model = 'gemini-3-flash', accountId = 'acc-1', envId = 'local' },
) {
  db.prepare(
    `INSERT INTO events(
      event_key, timestamp, account_id, account_email, account_email_lower, account_confidence,
      env_kind, env_id, env_label, model, input_tokens, output_tokens, cached_tokens, cache_write_tokens, total_tokens,
      created_seq, updated_seq, is_synthetic, is_superseded
    ) VALUES (?, ?, ?, ?, ?, 'observed', ?, ?, '', ?, 1000, 500, 0, 0, 1500, ?, ?, 0, 0)`,
  ).run(
    eventKey,
    timestamp,
    accountId,
    `${accountId}@example.invalid`,
    `${accountId}@example.invalid`,
    envId === 'local' ? 'local' : 'ssh',
    envId,
    model,
    seq,
    seq,
  );
  const revSeq = seq > 0 ? seq : 10;
  db.prepare('INSERT INTO event_revisions(seq, event_key, timestamp, payload) VALUES (?, ?, ?, ?)').run(
    revSeq,
    eventKey,
    timestamp,
    JSON.stringify({ event_key: eventKey, timestamp_seconds: timestamp, model, total_tokens: 1500 }),
  );
}

test('Perf-1: v3 无过滤全历史查询使用顺序表扫描，带选择性过滤查询保留索引计划', () => {
  const db = createV3SeqPerfDb();
  try {
    const middaySec = Math.floor(new Date(2026, 5, 15, 12, 0, 0, 0).getTime() / 1000);
    seedV3SeqPerfEvent(db, { eventKey: 'e-1', timestamp: middaySec - 3600, seq: 1 });
    seedV3SeqPerfEvent(db, { eventKey: 'e-2', timestamp: middaySec - 60, seq: 2, accountId: 'acc-2', envId: 'ssh:box' });

    const unfiltered = buildInsightEventIndexSelectQuery({
      hasRateLocks: true,
      endExclusiveSec: middaySec + 1,
      conn: db,
    });
    assert.match(unfiltered.sql, /FROM events ei NOT INDEXED/);
    const unfilteredPlan = db
      .prepare(`EXPLAIN QUERY PLAN ${unfiltered.sql}`)
      .all(...unfiltered.params)
      .map((r) => String(r.detail ?? ''))
      .join(' | ');
    assert.match(unfilteredPlan, /SCAN ei\b/);
    assert.doesNotMatch(unfilteredPlan, /USING INDEX events_active_/);

    const timeFiltered = buildInsightEventIndexSelectQuery({
      hasRateLocks: true,
      startSec: middaySec - 7200,
      endExclusiveSec: middaySec + 1,
      conn: db,
    });
    assert.doesNotMatch(timeFiltered.sql, /NOT INDEXED/);
    const timePlan = db
      .prepare(`EXPLAIN QUERY PLAN ${timeFiltered.sql}`)
      .all(...timeFiltered.params)
      .map((r) => String(r.detail ?? ''))
      .join(' | ');
    assert.match(timePlan, /USING INDEX events_active_order/);

    const accountFiltered = buildInsightEventIndexSelectQuery({
      hasRateLocks: false,
      endExclusiveSec: middaySec + 1,
      filter: { accountId: 'acc-1' },
      conn: db,
    });
    assert.doesNotMatch(accountFiltered.sql, /NOT INDEXED/);

    const insightsMeta = preloadInsightsMetaFromIndex(
      db,
      { range: 'all', includeScopeRollup: true },
      null,
      middaySec + 1,
    );
    assert.equal(insightsMeta.windowRowCount, 2);
    assert.equal(insightsMeta.meta.hasAnySshData, true);

    const annualMeta = preloadAnnualMetaFromIndex(
      db,
      { year: 2026, includeScopeRollup: true },
      {
        year: 2026,
        startSec: Math.floor(new Date(2026, 0, 1).getTime() / 1000),
        endExclusiveSec: Math.floor(new Date(2027, 0, 1).getTime() / 1000),
      },
      middaySec * 1000,
    );
    assert.equal(annualMeta.windowRowCount, 2);
  } finally {
    db.close();
  }
});

test('Perf-2: v3 aggregateLedger 写锁直接复用流式 created_seq 避免逐行回查，且 created_seq=0 正确回退 event_revisions', () => {
  const db = createV3SeqPerfDb();
  try {
    const middaySec = Math.floor(new Date(2026, 5, 15, 12, 0, 0, 0).getTime() / 1000);
    seedV3SeqPerfEvent(db, { eventKey: 'seq-5', timestamp: middaySec - 120, seq: 5 });
    seedV3SeqPerfEvent(db, { eventKey: 'seq-3', timestamp: middaySec - 60, seq: 3 });

    // Wrap prepare() to count per-row created_seq / event_revisions sequence lookups during lock writes.
    let seqLookupCount = 0;
    const origPrepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      const stmt = origPrepare(sql);
      if (
        typeof sql === 'string' &&
        (sql.includes('SELECT created_seq AS seq FROM events WHERE event_key=?') ||
          sql.includes('SELECT MIN(seq) AS seq FROM event_revisions WHERE event_key=?'))
      ) {
        const origGet = stmt.get.bind(stmt);
        stmt.get = (...args) => {
          seqLookupCount += 1;
          return origGet(...args);
        };
      }
      return stmt;
    };

    const prices = { 'gemini-3-flash': { model: 'gemini-3-flash', input: 1, output: 2, cached: 0.1 } };
    const summary = aggregateLedger(db, {
      prices,
      accountId: 'all',
      accounts: [],
      now: middaySec,
    });
    assert.equal(summary.all_time.totals.request_count, 2);
    assert.equal(seqLookupCount, 0, 'v3 流式投影 created_seq > 0 时不得回查 events/event_revisions');

    const rateChange = origPrepare('SELECT min_event_seq FROM rate_changes ORDER BY version DESC LIMIT 1').get();
    assert.equal(Number(rateChange?.min_event_seq), 3, 'rate_changes.min_event_seq 必须记录最小 created_seq');

    // 再插入一条 created_seq=0（旧迁移缺列场景）事件，验证回退到 event_revisions(seq=2)
    db.prepare(
      `INSERT INTO events(
        event_key, timestamp, account_id, account_email, account_email_lower, account_confidence,
        env_kind, env_id, env_label, model, input_tokens, output_tokens, cached_tokens, cache_write_tokens, total_tokens,
        created_seq, updated_seq, is_synthetic, is_superseded
      ) VALUES ('seq-zero', ?, 'acc-1', 'acc-1@example.invalid', 'acc-1@example.invalid', 'observed', 'local', 'local', '', 'gemini-3-flash', 1000, 500, 0, 0, 1500, 0, 0, 0, 0)`,
    ).run(middaySec - 30);
    db.prepare('INSERT INTO event_revisions(seq, event_key, timestamp, payload) VALUES (2, ?, ?, ?)').run(
      'seq-zero',
      middaySec - 30,
      JSON.stringify({
        event_key: 'seq-zero',
        timestamp_seconds: middaySec - 30,
        model: 'gemini-3-flash',
        total_tokens: 1500,
      }),
    );
    // Raw SQL inserted seq=2 < MAX(seq)=5 without going through handleSaveOp; clear watermarks to mirror an unpriced save.
    db.prepare("DELETE FROM ledger_meta WHERE key IN ('rates_reconciled_rev', 'rates_clean_rev')").run();

    aggregateLedger(db, {
      prices,
      accountId: 'all',
      accounts: [],
      now: middaySec,
    });
    assert.ok(seqLookupCount >= 1, 'created_seq = 0 时必须安全回退查询 event_revisions');
    const rateChange2 = origPrepare('SELECT min_event_seq FROM rate_changes ORDER BY version DESC LIMIT 1').get();
    assert.equal(Number(rateChange2?.min_event_seq), 2, '回退路径必须精确捕获 event_revisions 中的 MIN(seq)');
  } finally {
    db.close();
  }
});

test('Perf-3: ledgerEventPage 游标分页采用三列行值比较直达 events_active_order B-tree seek，且跨同时间戳并列行零漏零重', () => {
  const db = createV3SeqPerfDb();
  try {
    const middaySec = Math.floor(new Date(2026, 5, 15, 12, 0, 0, 0).getTime() / 1000);
    // 构造多组同时间戳/同 updated_seq 并列事件 + 跨时间窗口事件，覆盖所有 tie-breaking 边界
    const seeded = [
      { eventKey: 'k-09-c', timestamp: middaySec - 10, seq: 20, tagTokens: 1001 },
      { eventKey: 'k-09-b', timestamp: middaySec - 10, seq: 21, tagTokens: 1002 },
      { eventKey: 'k-09-a', timestamp: middaySec - 10, seq: 15, tagTokens: 1003 },
      { eventKey: 'k-08-z', timestamp: middaySec - 20, seq: 30, tagTokens: 1004 },
      { eventKey: 'k-08-m', timestamp: middaySec - 20, seq: 31, tagTokens: 1005 },
      { eventKey: 'k-08-a', timestamp: middaySec - 20, seq: 10, tagTokens: 1006 },
      { eventKey: 'k-07-a', timestamp: middaySec - 30, seq: 5, tagTokens: 1007 },
      { eventKey: 'k-old', timestamp: middaySec - 40 * 86400, seq: 1, tagTokens: 1008 },
    ];
    for (const item of seeded) {
      seedV3SeqPerfEvent(db, item);
      db.prepare('UPDATE events SET total_tokens = ? WHERE event_key = ?').run(item.tagTokens, item.eventKey);
    }
    // 同步压平两条事件的 updated_seq 以覆盖三列行值比较的 event_key 决胜分支
    db.prepare("UPDATE events SET updated_seq = 20 WHERE event_key = 'k-09-b'").run();
    db.prepare("UPDATE events SET updated_seq = 30 WHERE event_key = 'k-08-m'").run();
    db.exec('ANALYZE');

    const prices = { 'gemini-3-flash': { model: 'gemini-3-flash', input: 1, output: 2, cached: 0.1 } };
    const agg = aggregateLedger(db, {
      prices,
      accountId: 'all',
      environmentId: 'all',
      accounts: [],
      now: middaySec,
    });
    const snapshot = agg.ledger_snapshot;

    const capturedCursorPlans = [];
    const origPrepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      if (typeof sql === 'string' && sql.includes('(ei.timestamp, ei.updated_seq, ei.event_key) < (?, ?, ?)')) {
        const stmt = origPrepare(sql);
        const origAll = stmt.all.bind(stmt);
        stmt.all = (...args) => {
          const plan = origPrepare(`EXPLAIN QUERY PLAN ${sql}`)
            .all(...args)
            .map((r) => String(r.detail ?? ''))
            .join(' | ');
          capturedCursorPlans.push({ sql, plan });
          return origAll(...args);
        };
        return stmt;
      }
      return origPrepare(sql);
    };

    const paginateAll = (period) => {
      const seenTags = [];
      let cursor = undefined;
      let pages = 0;
      while (pages < 20) {
        const page = ledgerEventPage(db, {
          snapshot,
          period,
          query: '',
          limit: 2,
          offset: 0,
          cursor,
          now: middaySec,
        });
        for (const row of page.rows) seenTags.push(row.total_tokens);
        pages += 1;
        if (!page.has_more) break;
        assert.ok(page.next_cursor, `period=${period} page=${pages} 必须返回 next_cursor`);
        cursor = page.next_cursor;
      }
      return seenTags;
    };

    // 1. period='all'：完整 8 条严格按 (timestamp DESC, updated_seq DESC, event_key DESC) 翻页无遗漏无重复
    const allTags = paginateAll('all');
    assert.deepEqual(allTags, [1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008]);

    // 2. period='30d'：排除 40 天前 k-old，且省略冗余上界后依然命中三列行值 seek
    const recentTags = paginateAll('30d');
    assert.deepEqual(recentTags, [1001, 1002, 1003, 1004, 1005, 1006, 1007]);

    assert.ok(capturedCursorPlans.length >= 6, `预期捕获多页游标计划，实际 ${capturedCursorPlans.length}`);
    for (const { plan } of capturedCursorPlans) {
      assert.match(
        plan,
        /SEARCH ei USING INDEX events_active_order \(.*\(timestamp,updated_seq,event_key\)<\(\?,\?,\?\)\)/,
        `游标分页必须命中三列行值 B-tree seek，实际计划：${plan}`,
      );
      assert.doesNotMatch(plan, /\bSCAN ei\b/, `游标分页不得退化为索引全扫：${plan}`);
    }
  } finally {
    db.close();
  }
});

test('PERF-2: ledgerConversationsPage v3 SQL GROUP BY pushdown matches JS streaming baseline bit-for-bit across subagents, turns, anonymous rows, unpriced models, and tuple index', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-perf2-conv-pushdown-'));
  let db;
  t.after(async () => {
    try {
      db?.close();
    } catch {
      // ignore already closed
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const dbPath = join(dir, 'usage-ledger-v2.sqlite');
  const summariesDbPath = join(dir, 'conversation_summaries.db');
  const parentUuid = '11111111-2222-3333-4444-555555555555';
  const subUuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const subOnlyParentUuid = '66666666-7777-8888-9999-000000000000';
  const subOnlyChildUuid = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';

  // Seed conversation_summaries.db with parent -> subagent links
  const sumDb = new DatabaseSync(summariesDbPath);
  sumDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      workspace_uris TEXT,
      parent_conversation_id TEXT
    );
  `);
  sumDb
    .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)')
    .run(parentUuid, 'Parent Flow', 'file:///Users/demo/gravitybox', null);
  sumDb
    .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)')
    .run(subUuid, 'Subagent Task', 'file:///Users/demo/gravitybox', parentUuid);
  sumDb
    .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)')
    .run(subOnlyChildUuid, 'Child Only', 'file:///Users/demo/sub-ws', subOnlyParentUuid);
  sumDb.close();

  db = new DatabaseSync(dbPath);
  db.exec(V3_EVENTS_TABLE_SQL);
  for (const sql of V3_SECONDARY_TABLES_SQL) db.exec(sql);
  for (const sql of V3_INDEXES_AND_TRIGGERS_SQL) db.exec(sql);
  db.exec(`PRAGMA user_version = ${LEDGER_SCHEMA_VERSION_V3};`);

  const baseTs = Math.floor(new Date(2026, 5, 15, 12, 0, 0).getTime() / 1000);
  const events = [
    // Parent turn 1 model A (source_id non-empty to verify reconciled l.usd parity)
    {
      event_key: 'perf2-p1-a',
      source_id: 'src-parent-1',
      generation_index: 1,
      db_file: `${parentUuid}.db`,
      trajectory_id: 'traj-p1',
      model: 'claude-sonnet-4-5',
      thinking_effort: 'high',
      input_tokens: 1000,
      output_tokens: 400,
      cached_tokens: 200,
      cache_write_tokens: 50,
      total_tokens: 1650,
      timestamp_seconds: baseTs - 300,
      streaming_duration_seconds: 2.0,
      turn_index: 1,
      account_id: 'acc-1',
      account_email: 'early@example.invalid',
      account_confidence: 'inferred',
      environment_kind: 'local',
      environment_id: 'local',
    },
    // Same parent turn 1 switched to model B (turn_index=1 must deduplicate across models!)
    {
      event_key: 'perf2-p1-b',
      source_id: 'src-parent-1',
      generation_index: 2,
      db_file: `${parentUuid}.db`,
      trajectory_id: 'traj-p1',
      model: 'gemini-3-flash',
      input_tokens: 600,
      output_tokens: 300,
      cached_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 900,
      timestamp_seconds: baseTs - 200,
      streaming_duration_seconds: 1.5,
      turn_index: 1,
      account_id: 'acc-1',
      account_email: 'latest@example.invalid',
      account_confidence: 'observed',
      environment_kind: 'local',
      environment_id: 'local',
    },
    // Subagent under parentUuid (merges into parentUuid; subagent turn_index=7 must not inflate parent turn_count=1)
    {
      event_key: 'perf2-sub-1',
      source_id: 'src-sub-1',
      generation_index: 1,
      db_file: `${subUuid}.db`,
      trajectory_id: 'traj-sub',
      model: 'gemini-3-flash',
      input_tokens: 500,
      output_tokens: 100,
      cached_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 600,
      timestamp_seconds: baseTs - 150,
      streaming_duration_seconds: 1.0,
      turn_index: 7,
      account_id: 'acc-1',
      account_email: 'latest@example.invalid',
      account_confidence: 'observed',
      environment_kind: 'local',
      environment_id: 'local',
    },
    // Subagent-only conversation (no parent rows -> fallbackTurnKeys counts child's turn_index)
    {
      event_key: 'perf2-subonly-1',
      source_id: 'src-subonly',
      generation_index: 1,
      db_file: `${subOnlyChildUuid}.db`,
      trajectory_id: 'traj-subonly',
      model: 'claude-sonnet-4-5',
      input_tokens: 300,
      output_tokens: 80,
      cached_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 380,
      timestamp_seconds: baseTs - 120,
      streaming_duration_seconds: 0.8,
      turn_index: 2,
      account_id: 'acc-1',
      account_email: 'latest@example.invalid',
      account_confidence: 'observed',
      environment_kind: 'local',
      environment_id: 'local',
    },
    // SSH conversation with unpriced model + unknown timestamp row
    {
      event_key: 'perf2-ssh-unpriced',
      source_id: 'ssh-src-1',
      generation_index: 1,
      db_file: '',
      trajectory_id: 'traj-ssh-1',
      model: 'mystery-unpriced-model',
      input_tokens: 700,
      output_tokens: 200,
      cached_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 900,
      timestamp_seconds: baseTs - 90,
      streaming_duration_seconds: 2.0,
      turn_index: 1,
      account_id: 'acc-2',
      account_email: 'ssh@example.invalid',
      account_confidence: 'observed',
      environment_kind: 'ssh',
      environment_id: 'ssh:gpu-box',
      environment_label: 'gpu-box',
    },
    {
      event_key: 'perf2-ssh-ts0',
      source_id: 'ssh-src-1',
      generation_index: 2,
      db_file: '',
      trajectory_id: 'traj-ssh-1',
      model: 'gemini-3-flash',
      input_tokens: 200,
      output_tokens: 50,
      cached_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 250,
      timestamp_seconds: 0,
      environment_kind: 'ssh',
      environment_id: 'ssh:gpu-box',
      environment_label: 'gpu-box-newer',
    },
    // Anonymous rows: token_usage_archive.db (even with source_id!) + non-UUID db_file
    {
      event_key: 'perf2-anon-1',
      source_id: 'archive-row-a',
      db_file: 'token_usage_archive.db',
      model: 'gemini-3-flash',
      input_tokens: 120,
      output_tokens: 30,
      cached_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 150,
      timestamp_seconds: baseTs - 60,
      environment_kind: 'local',
      environment_id: 'local',
    },
    {
      event_key: 'perf2-anon-2',
      source_id: 'archive-row-a',
      db_file: 'token_usage_archive.db',
      model: 'gemini-3-flash',
      input_tokens: 180,
      output_tokens: 40,
      cached_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 220,
      timestamp_seconds: baseTs - 50,
      environment_kind: 'local',
      environment_id: 'local',
    },
    {
      event_key: 'perf2-anon-nonuuid',
      db_file: 'custom_notes.db',
      model: 'gemini-3-flash',
      input_tokens: 90,
      output_tokens: 20,
      cached_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 110,
      timestamp_seconds: baseTs - 40,
      environment_kind: 'local',
      environment_id: 'local',
    },
  ];

  const prices = {
    'claude-sonnet-4-5': { model: 'claude-sonnet-4-5', input: 3, output: 15, cached: 0.3, cacheWrite: 3.75 },
    'gemini-3-flash': { model: 'gemini-3-flash', input: 0.5, output: 3, cached: 0.05 },
  };
  handleSaveOp(db, dbPath, events, { billingPrices: prices }, () => []);
  const agg = aggregateLedger(db, { prices, accountId: 'all', environmentId: 'all', accounts: [], now: baseTs });
  const snapshot = agg.ledger_snapshot;

  // 1. Baseline: delete rates_reconciled_rev to force row-by-row JS streaming
  db.prepare("DELETE FROM ledger_meta WHERE key IN ('rates_reconciled_rev', 'rates_clean_rev')").run();
  clearLedgerConversationsCacheForTests();
  const baselinePage = ledgerConversationsPage(db, {
    snapshot,
    period: 'all',
    query: '',
    sortBy: 'cost',
    offset: 0,
    limit: 50,
    summariesDbPath,
    dbCacheKey: `${dbPath}#baseline`,
  });

  // 2. Pushdown: restore rates_reconciled_rev and verify SQL GROUP BY executes & matches baseline bit-for-bit
  db.prepare("INSERT OR REPLACE INTO ledger_meta(key,value) VALUES('rates_reconciled_rev',?)").run(
    `${snapshot.revision}:${snapshot.rateRevision}`,
  );
  clearLedgerConversationsCacheForTests();
  const executedSqls = [];
  const origPrepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    executedSqls.push(String(sql));
    return origPrepare(sql);
  };
  let pushdownPage;
  try {
    pushdownPage = ledgerConversationsPage(db, {
      snapshot,
      period: 'all',
      query: '',
      sortBy: 'cost',
      offset: 0,
      limit: 50,
      summariesDbPath,
      dbCacheKey: `${dbPath}#pushdown`,
    });
  } finally {
    db.prepare = origPrepare;
  }

  assert.equal(
    executedSqls.some((s) => /GROUP\s+BY\s+ei\.env_kind/i.test(s)),
    true,
    'PERF-2: v3 reconciled snapshot must execute SQL GROUP BY pushdown',
  );
  assert.equal(
    executedSqls.some((s) => s.includes('ei.legacy_event_key, ei.account_id')),
    false,
    'PERF-2: SQL GROUP BY pushdown must not fall back to 21-column row streaming',
  );
  assert.deepEqual(pushdownPage, baselinePage);
  assert.equal(pushdownPage.total, 6, 'expected parent+sub, sub-only, ssh, and 3 distinct anonymous rows');

  // Verify parent conversation merged subagent cleanly and deduplicated cross-model turn 1
  const parentRow = pushdownPage.rows.find((r) => r.title === 'Parent Flow');
  assert.ok(parentRow);
  assert.equal(parentRow.request_count, 3);
  assert.equal(parentRow.subagent_count, 1);
  assert.equal(parentRow.turn_count, 1);
  assert.equal(parentRow.account_email, 'latest@example.invalid');

  // Verify subagent-only conversation used fallback turn count
  const subOnlyRow = pushdownPage.rows.find((r) => r.workspace_name === 'sub-ws');
  assert.ok(subOnlyRow);
  assert.equal(subOnlyRow.turn_count, 1);

  // Verify CachedConversationTupleIndex was populated directly from grouped tuples and enables drill-down without gb_conv_id
  const drillSqls = [];
  db.prepare = (sql) => {
    drillSqls.push(String(sql));
    return origPrepare(sql);
  };
  try {
    const drillParent = ledgerEventPage(db, {
      snapshot,
      period: 'all',
      query: '',
      offset: 0,
      limit: 20,
      conversationId: parentRow.conversation_id,
      summariesDbPath,
      dbCacheKey: `${dbPath}#pushdown`,
    });
    assert.equal(drillParent.total, 3);
    assert.equal(
      drillSqls.some((s) => s.includes('gb_conv_id(')),
      false,
      'PERF-2: pushdown-populated tuple index must serve non-anonymous drill-down without gb_conv_id scan',
    );
  } finally {
    db.prepare = origPrepare;
  }
});

test('PERF-3: two-stage json_each pre-window probe (>512 trajectories + read-only fallback) and Q1 global facet cache parity', async (t) => {
  const { probePreWindowPromptSessionKeys } = await import('../dist/usage/worker-insights-prewindow.js');
  const { preloadAnnualMetaFromIndex, preloadInsightsMetaFromIndex } = await import(
    '../dist/usage/worker-insights-preload.js'
  );
  const { clearInsightsFacetCacheForTests } = await import('../dist/usage/worker-insights-facet-cache.js');
  const { resolveAnnualReportBounds } = await import('../dist/annual-report.js');
  const { resolveCanonicalScopedSessionKey } = await import('../dist/usage-aggregate.js');

  const db = createV3SeqPerfDb();
  t.after(() => db.close());

  const nowSec = Math.floor(new Date(2026, 6, 15, 12, 0, 0).getTime() / 1000);
  const cutoff = nowSec - 30 * 86400;
  const asOfExclusiveSec = nowSec + 1;

  // Seed 600 distinct trajectory_id sessions (>512 old cliff); 12 of them also have pre-window prompts
  const ins = db.prepare(
    `INSERT INTO events(
      event_key, timestamp, account_id, account_email, account_email_lower, account_confidence,
      env_kind, env_id, env_label, trajectory_id, source_id, db_file, model,
      input_tokens, output_tokens, cached_tokens, cache_write_tokens, total_tokens,
      created_seq, updated_seq, is_synthetic, is_superseded
    ) VALUES (?, ?, ?, ?, ?, 'observed', ?, ?, ?, ?, ?, ?, 'gemini-3-flash', 100, 50, 0, 0, 150, ?, ?, 0, 0)`,
  );
  db.exec('BEGIN');
  let seq = 1;
  for (let i = 0; i < 600; i++) {
    const tid = `Traj-${String(i).padStart(4, '0')}`;
    const envKind = i % 10 === 0 ? 'ssh' : 'local';
    const envId = envKind === 'ssh' ? 'ssh:gpu-1' : 'local';
    const accId = i % 2 === 0 ? 'acc-1' : 'acc-2';
    ins.run(
      `win-traj-${i}`,
      cutoff + 1000 + i,
      accId,
      `${accId}@example.invalid`,
      `${accId}@example.invalid`,
      envKind,
      envId,
      envKind === 'ssh' ? 'gpu-1' : '',
      tid,
      '',
      '',
      seq,
      seq,
    );
    seq += 1;
    if (i < 12) {
      ins.run(
        `pre-traj-${i}`,
        cutoff - 5000 - i,
        accId,
        `${accId}@example.invalid`,
        `${accId}@example.invalid`,
        envKind,
        envId,
        envKind === 'ssh' ? 'gpu-1' : '',
        tid.toLowerCase(),
        '',
        '',
        seq,
        seq,
      );
      seq += 1;
    }
  }
  db.exec('COMMIT');

  // Compute exact baseline via full pre-window SELECT DISTINCT intersection
  const inWinKeys = new Set();
  for (const r of db
    .prepare(
      'SELECT DISTINCT account_id, account_email_lower, env_kind, env_id, env_label, trajectory_id, source_id, db_file FROM events WHERE is_superseded = 0 AND is_synthetic = 0 AND timestamp >= ? AND timestamp < ?',
    )
    .all(cutoff, asOfExclusiveSec)) {
    const k = resolveCanonicalScopedSessionKey(r);
    if (k) inWinKeys.add(k);
  }
  const expectedPreKeys = new Set();
  for (const r of db
    .prepare(
      'SELECT DISTINCT account_id, account_email_lower, env_kind, env_id, env_label, trajectory_id, source_id, db_file FROM events WHERE is_superseded = 0 AND is_synthetic = 0 AND timestamp > 0 AND timestamp < ? AND (input_tokens + cached_tokens + cache_write_tokens) > 0',
    )
    .all(cutoff)) {
    const k = resolveCanonicalScopedSessionKey(r);
    if (k && inWinKeys.has(k)) expectedPreKeys.add(k);
  }
  assert.equal(expectedPreKeys.size, 12);

  // 1. With events_active_traj_time: must use json_each EXISTS (no 512 fallback scan) and match baseline 100%
  const executedSqls = [];
  const origPrepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    executedSqls.push(String(sql));
    return origPrepare(sql);
  };
  const actualPreKeys = new Set();
  try {
    probePreWindowPromptSessionKeys({
      conn: db,
      srcTable: 'events',
      isV3: true,
      activeNonSynth: 'is_superseded = 0 AND is_synthetic = 0',
      cutoff,
      asOfExclusiveSec,
      fullFiltClauses: [],
      fullFiltParams: [],
      preWindowPromptSessionKeys: actualPreKeys,
    });
  } finally {
    db.prepare = origPrepare;
  }
  assert.deepEqual([...actualPreKeys].sort(), [...expectedPreKeys].sort());
  assert.equal(
    executedSqls.some((s) => s.includes('json_each(?)')),
    true,
    'PERF-3: >512 trajectory probe must use json_each EXISTS semi-join instead of full scan',
  );

  // 2. Q1 global facet cache: switching range / account / annual report reuses cached facets without repeated NOT INDEXED scans
  clearInsightsFacetCacheForTests();
  const facetSqls = [];
  db.prepare = (sql) => {
    facetSqls.push(String(sql));
    return origPrepare(sql);
  };
  try {
    const r30 = preloadInsightsMetaFromIndex(db, { range: '30d', includeScopeRollup: true }, cutoff, asOfExclusiveSec);
    const notIndexedAfterFirst = facetSqls.filter((s) => s.includes('NOT INDEXED')).length;
    assert.equal(notIndexedAfterFirst, 1, 'cold Q1 global facet load should run exactly 1 NOT INDEXED scan');

    const rAll = preloadInsightsMetaFromIndex(db, { range: 'all', includeScopeRollup: true }, null, asOfExclusiveSec);
    const rAcc = preloadInsightsMetaFromIndex(
      db,
      { range: '30d', accountId: 'acc-1', includeScopeRollup: true },
      cutoff,
      asOfExclusiveSec,
    );
    const bounds = resolveAnnualReportBounds(2026, nowSec * 1000);
    const rAnn = preloadAnnualMetaFromIndex(db, { year: 2026, includeScopeRollup: true }, bounds, nowSec * 1000);

    const notIndexedAfterAll = facetSqls.filter((s) => s.includes('NOT INDEXED')).length;
    assert.equal(
      notIndexedAfterAll,
      1,
      'PERF-3: range switch, account filter, and Annual Report preload must reuse cached Q1 facets with 0 extra NOT INDEXED scans',
    );
    assert.equal(r30.windowRowCount, 600);
    assert.equal(rAll.windowRowCount, 612);
    assert.equal(rAcc.windowRowCount, 300);
    assert.equal(rAnn.windowRowCount, 612);
    assert.equal(r30.meta.hasAnySshData, true);
    assert.equal(rAnn.scopeRollup?.accounts.length, r30.scopeRollup?.accounts.length);
  } finally {
    db.prepare = origPrepare;
  }

  // Direct SQL write bumps total_changes() and immediately invalidates Q1 facet cache
  ins.run(
    'post-write-row',
    nowSec - 10,
    'acc-1',
    'acc-1@example.invalid',
    'acc-1@example.invalid',
    'local',
    'local',
    '',
    'traj-new',
    '',
    '',
    seq,
    seq,
  );
  const rAfterWrite = preloadInsightsMetaFromIndex(db, { range: 'all', includeScopeRollup: true }, null, asOfExclusiveSec);
  assert.equal(rAfterWrite.windowRowCount, 613, 'Q1 facet cache must invalidate immediately after ledger writes');

  // 3. Dropping events_active_traj_time simulates a frozen older v3 read-only DB: graceful fallback preserves 100% parity
  db.exec('DROP INDEX events_active_traj_time');
  const legacyPreKeys = new Set();
  probePreWindowPromptSessionKeys({
    conn: db,
    srcTable: 'events',
    isV3: true,
    activeNonSynth: 'is_superseded = 0 AND is_synthetic = 0',
    cutoff,
    asOfExclusiveSec,
    fullFiltClauses: [],
    fullFiltParams: [],
    preWindowPromptSessionKeys: legacyPreKeys,
  });
  assert.deepEqual([...legacyPreKeys].sort(), [...expectedPreKeys].sort());
});

test('PERF-4 & PERF-5: loose index skip-scan, exact model IN late materialization, +source_id & multi-tuple IN EQP guards, and zero env_kind regression', async (t) => {
  const { getCachedDistinctModelEffortRows, clearDistinctModelEffortCacheForTests } = await import(
    '../dist/usage/aggregate-events-helpers.js'
  );
  const { derivePublicConversationId } = await import('../dist/usage/conversation-id.js');

  const db = createV3SeqPerfDb();
  t.after(() => db.close());

  const nowSec = Math.floor(new Date(2026, 6, 15, 12, 0, 0).getTime() / 1000);
  const uuidParent = '11111111-2222-3333-4444-555555555555';
  const uuidChild = '22222222-3333-4444-5555-666666666666';
  const ins = db.prepare(
    `INSERT INTO events(
      event_key, timestamp, account_id, account_email, account_email_lower, account_confidence,
      env_kind, env_id, env_label, trajectory_id, source_id, db_file, model, thinking_effort,
      input_tokens, output_tokens, cached_tokens, cache_write_tokens, total_tokens,
      created_seq, updated_seq, is_synthetic, is_superseded
    ) VALUES (?, ?, 'acc-1', 'a@example.invalid', 'a@example.invalid', 'observed', ?, ?, '', ?, ?, ?, ?, ?, 100, 50, 0, 0, 150, ?, ?, 0, 0)`,
  );
  db.exec('BEGIN');
  let seq = 1;
  for (let i = 0; i < 60; i++) {
    const model = i % 3 === 0 ? 'claude-sonnet-4-5' : i % 3 === 1 ? 'gemini-3-flash' : 'gpt-5-codex';
    const eff = i % 3 === 0 ? 'high' : i % 2 === 0 ? 'low' : '';
    const dbFile = i < 3 ? `${uuidParent}.db` : i < 5 ? `${uuidChild}.db` : `00000000-0000-0000-0000-${String(i).padStart(12, '0')}.db`;
    ins.run(`ev-${i}`, nowSec - i * 60, 'local', 'local', '', '', dbFile, model, eff, seq, seq);
    db.prepare('INSERT INTO event_revisions(seq, event_key, timestamp, payload) VALUES (?, ?, ?, ?)').run(
      seq,
      `ev-${i}`,
      nowSec - i * 60,
      JSON.stringify({ event_key: `ev-${i}`, timestamp_seconds: nowSec - i * 60, model, thinking_effort: eff || undefined, total_tokens: 150 }),
    );
    seq += 1;
  }
  db.exec('COMMIT');
  db.exec('ANALYZE');

  const prices = {
    'claude-sonnet-4-5': { model: 'claude-sonnet-4-5', input: 3, output: 15, cached: 0.3 },
    'gemini-3-flash': { model: 'gemini-3-flash', input: 0.5, output: 3, cached: 0.05 },
    'gpt-5-codex': { model: 'gpt-5-codex', input: 2, output: 8, cached: 0.2 },
  };
  const agg = aggregateLedger(db, { prices, accountId: 'all', environmentId: 'all', accounts: [], now: nowSec });
  const snapshot = agg.ledger_snapshot;

  // 1. PERF-4: Loose index skip-scan hits events_active_model_effort_order
  clearDistinctModelEffortCacheForTests();
  const capturedSqls = [];
  const origPrepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    capturedSqls.push(String(sql));
    return origPrepare(sql);
  };
  let pairs;
  try {
    pairs = getCachedDistinctModelEffortRows(db, {
      revision: snapshot.revision,
      useColumnarIndex: true,
      pinnedMaxSeq: null,
      colSrc: {
        isV3: true,
        table: 'events',
        activeCond: () => 'is_superseded = 0',
        nonSyntheticActiveCond: () => 'is_superseded = 0 AND is_synthetic = 0',
        seqCol: 'updated_seq',
      },
      pinnedCte: null,
    });
  } finally {
    db.prepare = origPrepare;
  }
  assert.ok(pairs.length >= 4);
  const cteSql = capturedSqls.find((s) => s.includes('WITH RECURSIVE models'));
  assert.ok(cteSql, 'PERF-4: cold distinct model-effort query must use recursive CTE loose index skip-scan');
  const ctePlan = db
    .prepare(`EXPLAIN QUERY PLAN ${cteSql}`)
    .all()
    .map((r) => String(r.detail ?? ''))
    .join(' | ');
  assert.match(ctePlan, /USING COVERING INDEX events_active_model_effort_order/);

  // 2. PERF-4: Events search pushes exact ei.model without LIKE/lower() and late-materializes page keys
  capturedSqls.length = 0;
  db.prepare = (sql) => {
    capturedSqls.push(String(sql));
    return origPrepare(sql);
  };
  let searchPage;
  let emptyOffsetPage;
  try {
    searchPage = ledgerEventPage(db, {
      snapshot,
      period: 'all',
      query: 'claude high',
      offset: 0,
      limit: 5,
    });
    emptyOffsetPage = ledgerEventPage(db, {
      snapshot,
      period: 'all',
      query: 'claude high',
      offset: 999,
      limit: 5,
    });
  } finally {
    db.prepare = origPrepare;
  }
  assert.equal(searchPage.total, 20);
  assert.equal(searchPage.rows.length, 5);
  assert.equal(emptyOffsetPage.total, 20);
  assert.equal(emptyOffsetPage.rows.length, 0);
  assert.equal(
    capturedSqls.some((s) => s.includes('LIKE ?') || s.includes('lower(ei.model)')),
    false,
    'PERF-4: v3 model/effort search must use exact indexable predicates without LIKE or lower()',
  );
  assert.equal(
    capturedSqls.some((s) => s.includes('SELECT ei.event_key') && s.includes('LIMIT ? OFFSET ?')),
    true,
    'PERF-4: all-history model search must late-materialize event_key inside covering index',
  );

  // 3. PERF-5: Single-tuple empty source_id drill-down uses +ei.source_id=? and never picks events_source_gen
  const parentConvId = derivePublicConversationId({
    env_kind: 'local',
    env_id: 'local',
    db_file: `${uuidParent}.db`,
  });
  const drillPlans = [];
  db.prepare = (sql) => {
    const stmt = origPrepare(sql);
    if (typeof sql === 'string' && sql.includes('+ei.source_id=?')) {
      const origGet = stmt.get.bind(stmt);
      stmt.get = (...args) => {
        const plan = origPrepare(`EXPLAIN QUERY PLAN ${sql}`)
          .all(...args)
          .map((r) => String(r.detail ?? ''))
          .join(' | ');
        drillPlans.push(plan);
        return origGet(...args);
      };
    }
    return stmt;
  };
  let drillRes;
  try {
    drillRes = ledgerEventPage(db, {
      snapshot,
      period: 'all',
      query: '',
      offset: 0,
      limit: 10,
      conversationId: parentConvId,
    });
  } finally {
    db.prepare = origPrepare;
  }
  assert.equal(drillRes.total, 3);
  assert.ok(drillPlans.length >= 1, 'PERF-5: empty source_id drill-down must emit unary +ei.source_id=? guard');
  for (const plan of drillPlans) {
    assert.doesNotMatch(plan, /events_source_gen/, `PERF-5: empty source_id drill-down must never use events_source_gen: ${plan}`);
  }

  // 4. PERF-5: Verify events_active_conv_identity causes ZERO regression on env_kind='local' + timestamp queries
  const localRecentPlan = db
    .prepare(
      "EXPLAIN QUERY PLAN SELECT event_key FROM events ei WHERE ei.is_superseded = 0 AND ei.is_synthetic = 0 AND ei.env_kind = 'local' AND ei.timestamp >= ? ORDER BY ei.timestamp DESC, ei.updated_seq DESC, ei.event_key DESC LIMIT 20",
    )
    .all(nowSec - 1800)
    .map((r) => String(r.detail ?? ''))
    .join(' | ');
  assert.match(localRecentPlan, /events_active_order/, `events_active_conv_identity must not hijack local time-ordered scans: ${localRecentPlan}`);
});

test('PERF-6: pure-SQL session grouping, preloaded rate_profiles, setReturnArrays streaming, and reusable sample parity', async (t) => {
  const { streamInsightEventSamples } = await import('../dist/usage/worker-insights-stream.js');
  const { resolveCanonicalSessionGroupKey } = await import('../dist/usage-aggregate.js');
  const { handleQueryInsightsOp, handleQueryAnnualReportOp } = await import('../dist/usage/worker-insights-query.js');

  const dir = await mkdtemp(join(tmpdir(), 'gb-perf6-stream-'));
  let db;
  t.after(async () => {
    try {
      db?.close();
    } catch {
      // ignore
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const dbPath = join(dir, 'usage-ledger-v2.sqlite');
  db = new DatabaseSync(dbPath);
  db.exec(V3_EVENTS_TABLE_SQL);
  for (const sql of V3_SECONDARY_TABLES_SQL) db.exec(sql);
  for (const sql of V3_INDEXES_AND_TRIGGERS_SQL) db.exec(sql);
  db.exec(`PRAGMA user_version = ${LEDGER_SCHEMA_VERSION_V3};`);

  const nowSec = Math.floor(new Date(2026, 6, 15, 12, 0, 0).getTime() / 1000);
  const u1 = '11111111-1111-1111-1111-111111111111';
  const u2 = '22222222-2222-2222-2222-222222222222';
  const events = [
    {
      event_key: 'p6-a',
      source_id: 's-1',
      generation_index: 1,
      db_file: `${u1}.db`,
      trajectory_id: 'Traj-Alpha',
      model: 'claude-sonnet-4-5',
      thinking_effort: 'high',
      input_tokens: 1000,
      output_tokens: 400,
      cached_tokens: 500,
      cache_write_tokens: 100,
      total_tokens: 2000,
      timestamp_seconds: nowSec - 600,
      streaming_duration_seconds: 2.5,
      ttft_seconds: 0.4,
      turn_index: 1,
      turn_active_seconds: 5.0,
      turn_tool_calls: 2,
      account_id: 'acc-1',
      account_email: 'a@example.invalid',
      account_confidence: 'observed',
      environment_kind: 'local',
      environment_id: 'local',
    },
    {
      event_key: 'p6-b',
      source_id: 's-2',
      generation_index: 1,
      db_file: `${u2}.db`,
      model: 'gemini-3-flash',
      input_tokens: 500,
      output_tokens: 200,
      cached_tokens: 100,
      total_tokens: 800,
      timestamp_seconds: nowSec - 500,
      streaming_duration_seconds: 1.2,
      account_id: 'acc-1',
      account_email: 'a@example.invalid',
      account_confidence: 'observed',
      environment_kind: 'local',
      environment_id: 'local',
    },
    {
      event_key: 'p6-c',
      source_id: 's-1',
      generation_index: 2,
      db_file: `${u1}.db`,
      trajectory_id: 'traj-alpha',
      model: 'claude-sonnet-4-5',
      input_tokens: 800,
      output_tokens: 300,
      cached_tokens: 200,
      total_tokens: 1300,
      timestamp_seconds: nowSec - 400,
      streaming_duration_seconds: 1.8,
      account_id: 'acc-1',
      account_email: 'a@example.invalid',
      account_confidence: 'observed',
      environment_kind: 'local',
      environment_id: 'local',
    },
    {
      event_key: 'p6-ssh',
      source_id: 'ssh-src',
      generation_index: 1,
      db_file: '',
      trajectory_id: 'traj-ssh',
      model: 'gemini-3-flash',
      input_tokens: 400,
      output_tokens: 100,
      cached_tokens: 0,
      total_tokens: 500,
      timestamp_seconds: nowSec - 300,
      environment_kind: 'ssh',
      environment_id: 'ssh:gpu-host',
      environment_label: 'gpu-host',
    },
  ];
  const prices = {
    'claude-sonnet-4-5': { model: 'claude-sonnet-4-5', input: 3, output: 15, cached: 0.3, cacheWrite: 3.75 },
    'gemini-3-flash': { model: 'gemini-3-flash', input: 0.5, output: 3, cached: 0.05 },
  };
  handleSaveOp(db, dbPath, events, { billingPrices: prices }, () => []);
  aggregateLedger(db, { prices, accountId: 'all', environmentId: 'all', accounts: [], now: nowSec });
  const rateProfilesCount = Number(db.prepare('SELECT COUNT(*) AS n FROM rate_profiles').get()?.n ?? 0);
  assert.ok(rateProfilesCount > 0, 'PERF-6 fixture must exercise rate_profiles ref preloading');

  // Verify SQL omits gb_session_group_key UDF and rate_profiles JOIN when preloading
  const q = buildInsightEventIndexSelectQuery({
    hasRateLocks: true,
    orderBySessionGroup: true,
    preloadRateProfiles: true,
    conn: db,
  });
  assert.equal(q.sql.includes('gb_session_group_key('), false, 'PERF-6: indexed ORDER BY must use pure SQL expression, not JS UDF');
  assert.equal(q.sql.includes('rate_profiles'), false, 'PERF-6: preloadRateProfiles must omit per-row rate_profiles LEFT JOIN');

  // Verify reuseSampleObject=true + orderBySessionGroup=true produces identical per-row values and contiguous session groups
  const freshByTs = new Map();
  streamInsightEventSamples(
    db,
    (s) => freshByTs.set(s.timestamp, { ...s }),
    { useIndex: true, orderBySessionGroup: false, reuseSampleObject: false },
  );
  const reusedOrdered = [];
  streamInsightEventSamples(
    db,
    (s) => reusedOrdered.push({ ...s }),
    { useIndex: true, orderBySessionGroup: true, reuseSampleObject: true },
  );
  assert.equal(reusedOrdered.length, freshByTs.size);
  assert.ok(reusedOrdered.every((s) => s.priced && s.usd > 0), 'PERF-6: all seeded events must resolve priced USD via preloaded rate_profiles');
  for (const s of reusedOrdered) {
    assert.deepEqual(s, freshByTs.get(s.timestamp));
  }
  // Check contiguity of canonical session groups (p6-a and p6-c have Traj-Alpha vs traj-alpha -> must be adjacent!)
  const seenFinishedGroups = new Set();
  let currentGroup = null;
  for (const s of reusedOrdered) {
    const g = resolveCanonicalSessionGroupKey({
      env_kind: s.env_kind,
      env_id: s.env_id,
      env_label: '',
      trajectory_id: s.trajectory_id,
      source_id: s.source_id,
      db_file: s.db_file,
    });
    if (g !== currentGroup) {
      assert.equal(seenFinishedGroups.has(g), false, `session group ${g} was split non-contiguously by pure-SQL ORDER BY`);
      if (currentGroup !== null) seenFinishedGroups.add(currentGroup);
      currentGroup = g;
    }
  }

  // Smoke end-to-end handleQueryInsightsOp & handleQueryAnnualReportOp with reuseSampleObject=true
  const insights = handleQueryInsightsOp(db, { range: '90d', nowMs: nowSec * 1000 }, dbPath);
  const annual = handleQueryAnnualReportOp(db, { year: 2026, nowMs: nowSec * 1000 }, dbPath);
  assert.equal(insights.meta.total_requests, 4);
  assert.equal(annual.totals.total_tokens, 4600);
  assert.ok(annual.totals.total_usd > 0);
});

test('PERF-1 / PERF-2 / PERF-6: single-stage json_each EQP, deferred pre-window parity, 4096+ FIFO session cache, precomputed TTFT, and compact projections', async (t) => {
  const { streamInsightEventSamples } = await import('../dist/usage/worker-insights-stream.js');
  const { handleQueryInsightsOp, handleQueryAnnualReportOp } = await import('../dist/usage/worker-insights-query.js');
  const { LogTtftHistogram } = await import('../dist/insights/helpers-pricing.js');
  const { createInsightsAccumulatorState, resolveCachedSessionGroupKey } = await import(
    '../dist/insights/accumulator-state.js'
  );
  const {
    createPreWindowCandidateCollector,
    probePreWindowPromptSessionKeysFromCollector,
  } = await import('../dist/usage/worker-insights-prewindow.js');

  const dir = await mkdtemp(join(tmpdir(), 'gb-perf126-'));
  const dbPath = join(dir, 'usage-ledger.sqlite');
  const db = new DatabaseSync(dbPath);
  ensureLedgerSchemaInitialized(db);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const nowSec = Math.floor(new Date('2026-06-15T12:00:00Z').getTime() / 1000);
  const cutoff = nowSec - 30 * 86400;
  const uuid1 = '11111111-2222-3333-4444-555555555555';
  const prices = {
    'claude-sonnet-4-5': { model: 'claude-sonnet-4-5', input: 3, output: 15, cached: 0.3, cacheWrite: 3.75 },
  };
  handleSaveOp(
    db,
    dbPath,
    [
      // Pre-window prompt events for traj, local uuid, and source_id sessions
      {
        event_key: 'pw-traj-pre',
        source_id: 'src-a',
        generation_index: 1,
        db_file: 'conv-a.db',
        trajectory_id: 'Traj-Cont',
        model: 'claude-sonnet-4-5',
        input_tokens: 800,
        output_tokens: 200,
        cached_tokens: 100,
        total_tokens: 1100,
        timestamp_seconds: cutoff - 86400,
        streaming_duration_seconds: 1.5,
        ttft_seconds: 0.4,
        account_id: 'acc-1',
        account_email: 'u@example.invalid',
        environment_kind: 'local',
        environment_id: 'local',
      },
      {
        event_key: 'pw-uuid-pre',
        source_id: '',
        generation_index: 1,
        db_file: `${uuid1}.db`,
        trajectory_id: '',
        model: 'claude-sonnet-4-5',
        input_tokens: 600,
        output_tokens: 100,
        cached_tokens: 50,
        total_tokens: 750,
        timestamp_seconds: cutoff - 72000,
        streaming_duration_seconds: 1.0,
        ttft_seconds: 0.3,
        account_id: 'acc-1',
        account_email: 'u@example.invalid',
        environment_kind: 'local',
        environment_id: 'local',
      },
      {
        event_key: 'pw-src-pre',
        source_id: 'src-only-1',
        generation_index: 1,
        db_file: 'custom.db',
        trajectory_id: '',
        model: 'claude-sonnet-4-5',
        input_tokens: 400,
        output_tokens: 80,
        cached_tokens: 20,
        total_tokens: 500,
        timestamp_seconds: cutoff - 50000,
        account_id: 'acc-1',
        account_email: 'u@example.invalid',
        environment_kind: 'local',
        environment_id: 'local',
      },
      // In-window continuation events (including 1 unpriced model to verify scratch zeroing)
      {
        event_key: 'pw-traj-win',
        source_id: 'src-a',
        generation_index: 2,
        db_file: 'conv-a.db',
        trajectory_id: 'traj-cont',
        model: 'claude-sonnet-4-5',
        input_tokens: 200,
        output_tokens: 150,
        cached_tokens: 800,
        total_tokens: 1150,
        timestamp_seconds: nowSec - 3600,
        streaming_duration_seconds: 2.0,
        ttft_seconds: 0.5,
        turn_index: 1,
        turn_active_seconds: 12.5,
        turn_tool_calls: 2,
        account_id: 'acc-1',
        account_email: 'u@example.invalid',
        environment_kind: 'local',
        environment_id: 'local',
      },
      {
        event_key: 'pw-uuid-win',
        source_id: '',
        generation_index: 2,
        db_file: `${uuid1}.pb`,
        trajectory_id: '',
        model: 'mystery-unpriced-1',
        input_tokens: 100,
        output_tokens: 50,
        cached_tokens: 400,
        total_tokens: 550,
        timestamp_seconds: nowSec - 2400,
        account_id: 'acc-1',
        account_email: 'u@example.invalid',
        environment_kind: 'local',
        environment_id: 'local',
      },
      {
        event_key: 'pw-src-win',
        source_id: 'src-only-1',
        generation_index: 2,
        db_file: 'custom.db',
        trajectory_id: '',
        model: 'mystery-unpriced-2',
        input_tokens: 100,
        output_tokens: 50,
        cached_tokens: 300,
        total_tokens: 450,
        timestamp_seconds: nowSec - 1200,
        account_id: 'acc-1',
        account_email: 'u@example.invalid',
        environment_kind: 'local',
        environment_id: 'local',
      },
    ],
    { billingPrices: prices },
    () => [],
  );
  aggregateLedger(db, { prices, accountId: 'all', environmentId: 'all', accounts: [], now: nowSec });

  // 1) PERF-1 EQP: single-stage json_each CROSS JOIN must drive indexed probes on events
  const eqpDbFile = db
    .prepare(
      `EXPLAIN QUERY PLAN
       SELECT DISTINCT events.account_id, events.account_email_lower, events.env_kind, events.env_id, events.env_label, events.trajectory_id, events.source_id, events.db_file
       FROM json_each(?) j CROSS JOIN events
       WHERE is_superseded = 0 AND is_synthetic = 0 AND timestamp > 0 AND timestamp < ? AND (input_tokens + cached_tokens + cache_write_tokens) > 0 AND events.db_file = j.value AND events.trajectory_id = ''`,
    )
    .all(JSON.stringify([`${uuid1}.db`]), cutoff)
    .map((r) => String(r.detail ?? ''))
    .join(' | ');
  assert.ok(eqpDbFile.includes('events_active_db_file'), `expected events_active_db_file index seek, got: ${eqpDbFile}`);

  const eqpTraj = db
    .prepare(
      `EXPLAIN QUERY PLAN
       SELECT DISTINCT events.account_id, events.account_email_lower, events.env_kind, events.env_id, events.env_label, events.trajectory_id, events.source_id, events.db_file
       FROM json_each(?) j CROSS JOIN events
       WHERE is_superseded = 0 AND is_synthetic = 0 AND timestamp > 0 AND timestamp < ? AND (input_tokens + cached_tokens + cache_write_tokens) > 0 AND events.trajectory_id <> '' AND lower(events.trajectory_id) = j.value`,
    )
    .all(JSON.stringify(['traj-cont']), cutoff)
    .map((r) => String(r.detail ?? ''))
    .join(' | ');
  assert.ok(eqpTraj.includes('events_active_traj_time'), `expected events_active_traj_time index seek, got: ${eqpTraj}`);

  // 2) PERF-1: eager vs deferred pre-window probe exact set parity
  const asOf = nowSec + 1;
  const eager = preloadInsightsMetaFromIndex(db, { range: '30d' }, cutoff, asOf, dbPath);
  const deferred = preloadInsightsMetaFromIndex(db, { range: '30d' }, cutoff, asOf, dbPath, {
    deferPreWindowProbe: true,
  });
  assert.ok(deferred.deferredPreWindow, 'expected deferredPreWindow spec for <=90k rows');
  assert.equal(deferred.meta.preWindowPromptSessionKeys.size, 0);
  const collector = createPreWindowCandidateCollector(true, false);
  streamInsightEventSamples(
    db,
    (s) => {
      if (s.timestamp >= cutoff && s.timestamp < asOf) collector.addRow(s);
    },
    { startSec: cutoff, endExclusiveSec: asOf, useIndex: true, projectionMode: 'insights', reuseSampleObject: true },
  );
  const deferredKeys = new Set();
  probePreWindowPromptSessionKeysFromCollector(db, deferred.deferredPreWindow, collector, deferredKeys);
  assert.deepEqual([...deferredKeys].sort(), [...eager.meta.preWindowPromptSessionKeys].sort());
  assert.equal(deferredKeys.size, 3);

  // 3) PERF-6: single-eval GLOB in ORDER BY and compact annual/insights projection parity
  const qFull = buildInsightEventIndexSelectQuery({
    hasRateLocks: true,
    orderBySessionGroup: true,
    preloadRateProfiles: true,
    conn: db,
  });
  assert.equal(qFull.sql.split('GLOB').length, 2, 'PERF-6: pure-SQL session group expression must evaluate GLOB once');

  const qAnnualOrdered = buildInsightEventIndexSelectQuery({
    hasRateLocks: true,
    orderBySessionGroup: true,
    preloadRateProfiles: true,
    projectionMode: 'annual',
    includeTimestampKind: false,
    conn: db,
  });
  assert.equal(qAnnualOrdered.columns.env_label, -1);
  assert.equal(qAnnualOrdered.columns.account_type, -1);
  assert.equal(qAnnualOrdered.columns.timestamp_kind, -1);
  assert.equal(qAnnualOrdered.columns.generation_index, -1);
  assert.equal(qAnnualOrdered.columns.trajectory_id, -1);
  assert.equal(qAnnualOrdered.columns.event_key, -1);
  assert.ok(qAnnualOrdered.columns.session_group_key >= 0);

  // Verify consecutive unpriced samples on reused scratch object stay cleanly zeroed after a priced sample
  const streamedSamples = [];
  streamInsightEventSamples(
    db,
    (s) => streamedSamples.push({ model: s.model, priced: s.priced, usd: s.usd, input_usd: s.input_usd, groupKey: s.session_group_key }),
    {
      useIndex: true,
      orderBySessionGroup: true,
      projectionMode: 'annual',
      includeTimestampKind: false,
      reuseSampleObject: true,
    },
  );
  const unpricedSamples = streamedSamples.filter((s) => s.model.startsWith('mystery-unpriced'));
  assert.equal(unpricedSamples.length, 2);
  for (const s of unpricedSamples) {
    assert.equal(s.priced, false);
    assert.equal(s.usd, 0);
    assert.equal(s.input_usd, 0);
    assert.ok(typeof s.groupKey === 'string' && s.groupKey.includes('\0'));
  }

  // 4) PERF-2: 4096+ FIFO sessionGroupKeyCache eviction & MRU + LogTtftHistogram.addPrecomputed parity
  const accState = createInsightsAccumulatorState({});
  for (let i = 0; i < 4200; i++) {
    const k = resolveCachedSessionGroupKey(accState, {
      env_kind: 'local',
      env_id: 'local',
      trajectory_id: `traj-${i}`,
      source_id: '',
      db_file: '',
    });
    assert.equal(k, `local\0traj:traj-${i}`);
  }
  assert.equal(accState.sessionGroupKeyCache.size, 4096);
  // Most recent 4199th entry must remain cached after FIFO eviction (not frozen at 0..4095)
  assert.equal(accState.sessionGroupKeyCache.has('local\0local\0traj-4199\0\0'), true);
  assert.equal(accState.sessionGroupKeyCache.has('local\0local\0traj-0\0\0'), false);

  const histRef = new LogTtftHistogram();
  const histFast = new LogTtftHistogram();
  for (let i = 1; i <= 700; i++) {
    const v = (i % 120) * 0.15 + 0.05;
    histRef.add(v);
    histFast.addPrecomputed(v, LogTtftHistogram.bucketIndexFor(v));
  }
  assert.equal(histFast.count, histRef.count);
  assert.ok(Math.abs(histFast.sum - histRef.sum) < 1e-9);
  assert.equal(histFast.quantile(0.5), histRef.quantile(0.5));
  assert.equal(histFast.quantile(0.9), histRef.quantile(0.9));

  // End-to-end Insights (deferred pre-window) & Annual (compact projection + pre-filtered fast path) checks
  const insightsRes = handleQueryInsightsOp(db, { range: '30d', nowMs: nowSec * 1000 }, dbPath);
  assert.equal(insightsRes.meta.total_requests, 3);
  assert.equal(insightsRes.cards.cache_hit.data.cold_start_request_pct, 0, 'all 3 in-window sessions are pre-window continuations');
  const annualRes = handleQueryAnnualReportOp(db, { year: 2026, nowMs: nowSec * 1000 }, dbPath);
  assert.equal(annualRes.totals.total_requests, 6);
  assert.equal(annualRes.longest_task?.duration_sec, 12.5);
});
