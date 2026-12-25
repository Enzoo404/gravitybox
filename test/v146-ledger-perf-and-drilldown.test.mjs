import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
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
import { clearLedgerConversationsCacheForTests } from '../dist/usage/aggregate-conversations-page.js';
import { clearDistinctModelEffortCacheForTests } from '../dist/usage/aggregate-events-helpers.js';
import { getLedgerUserVersion, LEDGER_SCHEMA_VERSION_V3 } from '../dist/usage/ledger-schema-v3.js';
import { preloadInsightsMetaFromIndex } from '../dist/usage/worker-insights-preload.js';
import { handleSaveOp } from '../dist/usage/worker-ops-save.js';
import { ensureLedgerSchemaInitialized } from '../dist/usage/worker-validation.js';
import {
  aggregateLedger,
  ledgerConversationsPage,
  ledgerEventPage,
  resolveCanonicalScopedSessionKey,
} from '../dist/usage-aggregate.js';
import { UsageLedger } from '../dist/usage-ledger.js';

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
  t.after(async () => {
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
  const ledger = new UsageLedger(dir);
  t.after(async () => {
    await ledger.close();
  });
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
