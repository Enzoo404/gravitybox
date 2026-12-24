import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DEFAULT_API_PRICES } from '../dist/pricing.js';
import { UsageLedger } from '../dist/usage-ledger.js';
import {
  derivePublicConversationId,
  ledgerConversationsPage,
  parseValidRateLockPriceJson,
  queryInMemoryUsageConversationsPage,
} from '../dist/usage-aggregate.js';
import { setActiveLocale, getActiveLocale } from '../dist/i18n.js';
import { resetAndRegisterRemoteModelMetadata } from '../dist/model-catalog.js';
import {
  clearLedgerConversationsCacheForDb,
  clearLedgerConversationsCacheForTests,
} from '../dist/usage/aggregate-conversations-page.js';
import { queryInMemoryUsageEventsPage } from '../dist/usage-events-query.js';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { clearConversationMetadataCacheForTests } from '../dist/usage/conversation-metadata.js';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

// Deterministic local midday avoids crossing midnight boundaries when querying period='today'
function fixedLocalMiddaySec() {
  return Math.floor(new Date(2026, 5, 15, 12, 0, 0, 0).getTime() / 1000);
}

test('SQLite v3 与内存双路按对话聚合一致：排序、模型过滤、Zero-PII 脱敏与下钻联动', async (t) => {
  const dir = makeTempDir('gb-conv-test-');
  const ledger = new UsageLedger(dir);
  t.after(async () => {
    await ledger.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const nowSec = fixedLocalMiddaySec();
  const events = [
    // 会话 A：2 次请求、高费用（Opus + Sonnet），本地环境
    {
      event_key: 'ev-a-1',
      timestamp_seconds: nowSec - 120,
      source_id: 'antigravity/secret-conv-alpha.db',
      db_file: '/Users/private/secret-conv-alpha.db',
      trajectory_id: 'traj-secret-alpha-uuid',
      account_id: 'acc-1',
      account_email: 'dev@example.com',
      account_confidence: 'observed',
      environment_kind: 'local',
      environment_id: 'local',
      environment_label: '',
      model: 'claude-opus-4-6',
      thinking_effort: 'high',
      input_tokens: 10_000,
      cached_tokens: 90_000,
      cache_write_tokens: 0,
      output_tokens: 8_000,
      total_tokens: 108_000,
      streaming_duration_seconds: 100,
      turn_index: 1,
    },
    {
      event_key: 'ev-a-2',
      timestamp_seconds: nowSec - 60,
      source_id: 'antigravity/secret-conv-alpha.db',
      db_file: '/Users/private/secret-conv-alpha.db',
      trajectory_id: 'traj-secret-alpha-uuid',
      account_id: 'acc-1',
      account_email: 'dev@example.com',
      account_confidence: 'observed',
      environment_kind: 'local',
      environment_id: 'local',
      environment_label: '',
      model: 'claude-sonnet-4-6',
      thinking_effort: 'medium',
      input_tokens: 5_000,
      cached_tokens: 45_000,
      cache_write_tokens: 0,
      output_tokens: 4_000,
      total_tokens: 54_000,
      streaming_duration_seconds: 50,
      turn_index: 2,
    },
    // 会话 B：3 次请求、高 Token、便宜模型（Gemini Flash），SSH 环境
    {
      event_key: 'ev-b-1',
      timestamp_seconds: nowSec - 300,
      source_id: 'remote:traj-secret-beta',
      db_file: '',
      trajectory_id: 'traj-secret-beta-uuid',
      account_id: 'acc-2',
      account_email: 'ssh@example.com',
      account_confidence: 'observed',
      environment_kind: 'ssh',
      environment_id: 'ssh:prod-box',
      environment_label: 'prod-box',
      model: 'gemini-3-flash',
      input_tokens: 20_000,
      cached_tokens: 180_000,
      cache_write_tokens: 0,
      output_tokens: 2_000,
      total_tokens: 202_000,
      streaming_duration_seconds: 20,
      turn_index: 1,
    },
    {
      event_key: 'ev-b-2',
      timestamp_seconds: nowSec - 200,
      source_id: 'remote:traj-secret-beta',
      db_file: '',
      trajectory_id: 'traj-secret-beta-uuid',
      account_id: 'acc-2',
      account_email: 'ssh@example.com',
      account_confidence: 'observed',
      environment_kind: 'ssh',
      environment_id: 'ssh:prod-box',
      environment_label: 'prod-box',
      model: 'gemini-3-flash',
      input_tokens: 20_000,
      cached_tokens: 180_000,
      cache_write_tokens: 0,
      output_tokens: 2_000,
      total_tokens: 202_000,
      streaming_duration_seconds: 20,
      turn_index: 1,
    },
    {
      event_key: 'ev-b-3',
      timestamp_seconds: nowSec - 10,
      source_id: 'remote:traj-secret-beta',
      db_file: '',
      trajectory_id: 'traj-secret-beta-uuid',
      account_id: 'acc-2',
      account_email: 'ssh@example.com',
      account_confidence: 'observed',
      environment_kind: 'ssh',
      environment_id: 'ssh:prod-box',
      environment_label: 'prod-box',
      model: 'gemini-3-flash',
      input_tokens: 20_000,
      cached_tokens: 180_000,
      cache_write_tokens: 0,
      output_tokens: 2_000,
      total_tokens: 202_000,
      streaming_duration_seconds: 20,
      turn_index: 2,
    },
  ];

  await ledger.save(events, { billingPrices: DEFAULT_API_PRICES });
  const agg = await ledger.aggregate({
    prices: DEFAULT_API_PRICES,
    accountId: 'all',
    environmentId: 'all',
    accounts: [
      { id: 'acc-1', email: 'dev@example.com' },
      { id: 'acc-2', email: 'ssh@example.com' },
    ],
    now: nowSec + 100,
  });
  const snapshot = agg.ledger_snapshot;
  assert.ok(snapshot?.snapshotId);

  // 1. 默认按费用排序（会话 A 用 Opus+Sonnet 费用高于会话 B 的 Gemini Flash）
  const byCost = await ledger.conversations({
    snapshot,
    period: 'today',
    query: '',
    sortBy: 'cost',
    offset: 0,
    limit: 50,
  });
  assert.equal(byCost.total, 2);
  assert.equal(byCost.rows.length, 2);
  assert.equal(byCost.sort_by, 'cost');
  assert.equal(byCost.rows[0].primary_model, 'claude-opus-4-6');
  assert.equal(byCost.rows[0].model_count, 2);
  assert.equal(byCost.rows[0].request_count, 2);
  assert.equal(byCost.rows[0].turn_count, 2);
  assert.equal(byCost.rows[0].total_tokens, 162_000);
  assert.equal(byCost.rows[0].cache_hit_rate, 90);
  assert.equal(byCost.rows[0].output_tps, 80); // 12000 / 150
  assert.equal(byCost.rows[1].primary_model, 'gemini-3-flash');
  assert.equal(byCost.rows[1].request_count, 3);
  assert.equal(byCost.rows[1].turn_count, 2);
  assert.equal(byCost.rows[1].total_tokens, 606_000);
  assert.equal(byCost.rows[1].environment_kind, 'ssh');
  assert.equal(byCost.rows[1].environment_id, 'ssh:prod-box');
  assert.ok((byCost.rows[0].estimated_usd ?? 0) > (byCost.rows[1].estimated_usd ?? 0));

  // 2. Zero-PII 硬断言：返回 JSON 绝不含原始路径、db_file、source_id 或 trajectory_id
  const serialized = JSON.stringify(byCost);
  for (const forbidden of ['secret-conv-alpha', 'traj-secret-alpha', 'traj-secret-beta', '/Users/private']) {
    assert.equal(serialized.includes(forbidden), false, `Zero-PII 泄露: ${forbidden}`);
  }
  assert.match(byCost.rows[0].conversation_id, /^[0-9a-f]{12}$/);
  assert.equal(byCost.rows[0].short_code, byCost.rows[0].conversation_id.slice(0, 6).toUpperCase());

  // 3. 按 Token / 请求数 / 最近活跃排序（均为会话 B 排第一）
  for (const sortBy of ['tokens', 'requests', 'recent']) {
    const res = await ledger.conversations({
      snapshot,
      period: 'today',
      query: '',
      sortBy,
      offset: 0,
      limit: 50,
    });
    assert.equal(res.rows[0].conversation_id, byCost.rows[1].conversation_id, `sortBy=${sortBy} 首位应为会话 B`);
  }

  // 4. 下钻联动：按 conversationId 调用 ledger.events 只返回该会话请求
  const convAId = byCost.rows[0].conversation_id;
  const drillA = await ledger.events({
    snapshot,
    period: 'today',
    query: '',
    offset: 0,
    limit: 50,
    conversationId: convAId,
  });
  assert.equal(drillA.total, 2);
  assert.equal(drillA.rows.length, 2);
  assert.equal(
    drillA.rows.reduce((sum, r) => sum + r.total_tokens, 0),
    162_000,
  );

  // 非法 conversationId 返回空结果而非报错或全量泄露
  const drillInvalid = await ledger.events({
    snapshot,
    period: 'today',
    query: '',
    offset: 0,
    limit: 50,
    conversationId: 'not-valid-hex!',
  });
  assert.equal(drillInvalid.total, 0);
  assert.equal(drillInvalid.rows.length, 0);

  // 5. 内存路径与 SQLite 路径口径一致
  const memConv = queryInMemoryUsageConversationsPage({
    snapshot: {
      summary: { generated_at: snapshot.generatedAt, snapshot_id: snapshot.snapshotId },
      events,
      prices: {},
      rawPricing: DEFAULT_API_PRICES,
    },
    period: 'today',
    query: '',
    sortBy: 'cost',
    offset: 0,
    limit: 50,
    knownAccounts: [
      { id: 'acc-1', email: 'dev@example.com' },
      { id: 'acc-2', email: 'ssh@example.com' },
    ],
    resolvePricing: () => null,
    resolveCost: (ev) => (ev.model.includes('opus') ? 1.5 : ev.model.includes('sonnet') ? 0.5 : 0.1),
  });
  assert.equal(memConv.total, 2);
  assert.equal(memConv.rows[0].conversation_id, convAId);
  assert.equal(memConv.rows[0].total_tokens, 162_000);
  assert.equal(memConv.rows[1].conversation_id, derivePublicConversationId(events[2]));

  const memDrill = queryInMemoryUsageEventsPage({
    snapshot: {
      summary: { generated_at: snapshot.generatedAt, snapshot_id: snapshot.snapshotId },
      events,
      prices: {},
      rawPricing: DEFAULT_API_PRICES,
    },
    period: 'today',
    query: '',
    offset: 0,
    limit: 50,
    conversationId: convAId,
    knownAccounts: [],
    memoryCursorKey: randomBytes(32),
    resolvePricing: () => null,
    resolveCost: () => 0.5,
  });
  assert.equal(memDrill.total, 2);
  assert.equal(memDrill.rows.length, 2);

  // 6. 环境筛选（SSH）与模型搜索（opus）
  const sshOnly = await ledger.conversations({
    snapshot,
    period: 'today',
    query: '',
    sortBy: 'cost',
    offset: 0,
    limit: 50,
    environmentId: 'ssh:prod-box',
  });
  assert.equal(sshOnly.total, 1);
  assert.equal(sshOnly.rows[0].environment_id, 'ssh:prod-box');

  const opusOnly = await ledger.conversations({
    snapshot,
    period: 'today',
    query: 'opus',
    sortBy: 'cost',
    offset: 0,
    limit: 50,
  });
  assert.equal(opusOnly.total, 1);
  assert.equal(opusOnly.rows[0].conversation_id, convAId);
  assert.equal(opusOnly.rows[0].request_count, 2);
});

test('只读 conversation_summaries.db 元数据补全、子智能体归并父对话与标题/工作区搜索联动', async (t) => {
  const dir = makeTempDir('gb-conv-meta-test-');
  const summariesPath = join(dir, 'conversation_summaries.db');
  const ledger = new UsageLedger(dir);
  t.after(async () => {
    clearConversationMetadataCacheForTests();
    await ledger.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const parentUuid = '11111111-2222-4333-8444-555555555555';
  const parentTrajUuid = '12121212-2323-4343-8454-565656565656';
  const childUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const childTrajUuid = 'abababab-bcbc-4cdc-8ded-efefefefefef';
  const cliConvUuid = '99999999-8888-4777-8666-555555555555';

  // 构造模拟官方 conversation_summaries.db（含绝对路径 workspace_uris 与父子子智能体关系）
  const sdb = new DatabaseSync(summariesPath);
  sdb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      workspace_uris TEXT,
      parent_conversation_id TEXT,
      agent_name TEXT
    );
  `);
  sdb
    .prepare(
      'INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, parent_conversation_id, agent_name) VALUES (?, ?, ?, ?, ?)',
    )
    .run(parentUuid, '重构按对话统计视图', '["file:///Users/demo/Developer/gravitybox"]', '', '');
  sdb
    .prepare(
      'INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, parent_conversation_id, agent_name) VALUES (?, ?, ?, ?, ?)',
    )
    .run(childUuid, '', '["file:///Users/demo/Developer/gravitybox"]', parentUuid, 'research');
  sdb.close();

  const nowSec = fixedLocalMiddaySec();
  const events = [
    // 父对话事件：真实 Antigravity 场景下 trajectory_id 与 db_file(<conversation_id>.db) 是不同 UUID
    {
      event_key: 'ev-parent-1',
      timestamp_seconds: nowSec - 180,
      source_id: 'e71f038da63eacbcebf4826366dbc0d5',
      db_file: `${parentUuid}.db`,
      trajectory_id: parentTrajUuid,
      account_id: 'acc-1',
      account_email: 'dev@example.com',
      account_confidence: 'observed',
      environment_kind: 'local',
      environment_id: 'local',
      environment_label: '',
      model: 'gemini-3.1-pro',
      input_tokens: 10_000,
      cached_tokens: 40_000,
      cache_write_tokens: 0,
      output_tokens: 2_000,
      total_tokens: 52_000,
      turn_index: 1,
    },
    // 子智能体事件：同样带有独立 trajectory_id，必须按 db_file 的 childUuid 查父子关系归并至父对话
    {
      event_key: 'ev-child-1',
      timestamp_seconds: nowSec - 120,
      source_id: 'c2fc5b7715b415243a206f026deb1c71',
      db_file: `${childUuid}.db`,
      trajectory_id: childTrajUuid,
      account_id: 'acc-1',
      account_email: 'dev@example.com',
      account_confidence: 'observed',
      environment_kind: 'local',
      environment_id: 'local',
      environment_label: '',
      model: 'gemini-3-flash',
      input_tokens: 5_000,
      cached_tokens: 15_000,
      cache_write_tokens: 0,
      output_tokens: 1_000,
      total_tokens: 21_000,
      turn_index: 1,
    },
    // agy CLI 会话（无摘要表记录，source_kind 应识别为 cli）
    {
      event_key: 'ev-cli-1',
      timestamp_seconds: nowSec - 60,
      source_id: `antigravity-cli/${cliConvUuid}`,
      db_file: '',
      trajectory_id: '',
      account_id: 'acc-1',
      account_email: 'dev@example.com',
      account_confidence: 'observed',
      environment_kind: 'local',
      environment_id: 'local',
      environment_label: '',
      model: 'claude-sonnet-4-6',
      input_tokens: 2_000,
      cached_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: 500,
      total_tokens: 2_500,
      turn_index: 1,
    },
  ];

  await ledger.save(events, { billingPrices: DEFAULT_API_PRICES });
  const agg = await ledger.aggregate({
    prices: DEFAULT_API_PRICES,
    accountId: 'all',
    environmentId: 'all',
    accounts: [{ id: 'acc-1', email: 'dev@example.com' }],
    now: nowSec + 60,
  });
  const snapshot = agg.ledger_snapshot;
  assert.ok(snapshot?.snapshotId);

  const page = await ledger.conversations({
    snapshot,
    period: 'today',
    query: '',
    sortBy: 'tokens',
    offset: 0,
    limit: 50,
    summariesDbPath: summariesPath,
  });

  // 子智能体已归并入父对话，总计 2 场对话（父对话 + CLI 对话）
  assert.equal(page.total, 2);
  const parentRow = page.rows[0];
  assert.equal(parentRow.title, '重构按对话统计视图');
  assert.equal(parentRow.workspace_name, 'gravitybox');
  assert.equal(parentRow.source_kind, 'ide');
  assert.equal(parentRow.subagent_count, 1);
  assert.equal(parentRow.request_count, 2);
  assert.equal(parentRow.turn_count, 1);
  assert.equal(parentRow.total_tokens, 73_000);
  assert.equal(parentRow.model_count, 2);

  const cliRow = page.rows[1];
  assert.equal(cliRow.source_kind, 'cli');
  assert.equal(cliRow.title, undefined);
  assert.equal(cliRow.subagent_count, 0);

  // Zero-PII：返回结果不得包含用户绝对路径或原始 UUID
  const serialized = JSON.stringify(page);
  for (const forbidden of ['/Users/demo', 'Developer/gravitybox', parentUuid, childUuid, cliConvUuid]) {
    assert.equal(serialized.includes(forbidden), false, `Zero-PII 泄露: ${forbidden}`);
  }

  // 下钻父对话：应同时命中父对话 + 子智能体的全部 2 条请求
  const drillParent = await ledger.events({
    snapshot,
    period: 'today',
    query: '',
    offset: 0,
    limit: 50,
    conversationId: parentRow.conversation_id,
    summariesDbPath: summariesPath,
  });
  assert.equal(drillParent.total, 2);
  assert.equal(
    drillParent.rows.reduce((sum, r) => sum + r.total_tokens, 0),
    73_000,
  );

  // 按标题、工作区名、#短码搜索均可命中
  for (const q of ['按对话统计', 'gravitybox', `#${parentRow.short_code}`]) {
    const matched = await ledger.conversations({
      snapshot,
      period: 'today',
      query: q,
      sortBy: 'tokens',
      offset: 0,
      limit: 50,
      summariesDbPath: summariesPath,
    });
    assert.equal(matched.total, 1, `query=${q} 应精准命中父对话`);
    assert.equal(matched.rows[0].conversation_id, parentRow.conversation_id);
  }

  // 内存路径同样支持元数据补全与子智能体归并 + 下钻一致
  const memConv = queryInMemoryUsageConversationsPage({
    snapshot: {
      summary: { generated_at: snapshot.generatedAt, snapshot_id: snapshot.snapshotId },
      events,
      prices: {},
      rawPricing: DEFAULT_API_PRICES,
    },
    period: 'today',
    query: 'gravitybox',
    sortBy: 'tokens',
    offset: 0,
    limit: 50,
    summariesDbPath: summariesPath,
    knownAccounts: [{ id: 'acc-1', email: 'dev@example.com' }],
    resolvePricing: () => null,
    resolveCost: () => 0.5,
  });
  assert.equal(memConv.total, 1);
  assert.equal(memConv.rows[0].conversation_id, parentRow.conversation_id);
  assert.equal(memConv.rows[0].subagent_count, 1);
  assert.equal(memConv.rows[0].title, '重构按对话统计视图');

  const memDrill = queryInMemoryUsageEventsPage({
    snapshot: {
      summary: { generated_at: snapshot.generatedAt, snapshot_id: snapshot.snapshotId },
      events,
      prices: {},
      rawPricing: DEFAULT_API_PRICES,
    },
    period: 'today',
    query: '',
    offset: 0,
    limit: 50,
    conversationId: parentRow.conversation_id,
    summariesDbPath: summariesPath,
    knownAccounts: [],
    memoryCursorKey: randomBytes(32),
    resolvePricing: () => null,
    resolveCost: () => 0.5,
  });
  assert.equal(memDrill.total, 2);
});

test('parseValidRateLockPriceJson 对畸形 cacheWrite 与 contextTiers 嵌套费率严格失败关闭', () => {
  assert.ok(
    parseValidRateLockPriceJson(
      JSON.stringify({
        input: 3,
        output: 15,
        cached: 0.3,
        cacheWrite: 3.75,
        contextTiers: [{ thresholdTokens: 200_000, input: 6, output: 22.5, cached: 0.6, cacheWrite: 7.5 }],
      }),
    ),
  );
  assert.equal(parseValidRateLockPriceJson(JSON.stringify({ input: 3, output: 15, cached: 0.3, cacheWrite: -1 })), null);
  assert.equal(parseValidRateLockPriceJson(JSON.stringify({ input: 3, output: 15, cached: 0.3, cacheWrite: 'bad' })), null);
  assert.equal(parseValidRateLockPriceJson(JSON.stringify({ input: 3, output: 15, cached: 0.3, contextTiers: 'bad' })), null);
  assert.equal(
    parseValidRateLockPriceJson(JSON.stringify({ input: 3, output: 15, cached: 0.3, contextTiers: [null] })),
    null,
  );
  assert.equal(
    parseValidRateLockPriceJson(
      JSON.stringify({
        input: 3,
        output: 15,
        cached: 0.3,
        contextTiers: [{ thresholdTokens: 0, input: 6, output: 22.5, cached: 0.6 }],
      }),
    ),
    null,
  );
  assert.equal(
    parseValidRateLockPriceJson(
      JSON.stringify({
        input: 3,
        output: 15,
        cached: 0.3,
        contextTiers: [{ thresholdTokens: 200_000, input: -1, output: 22.5, cached: 0.6 }],
      }),
    ),
    null,
  );
});

test('陈旧固定快照在后续更新/覆写事件后，对话视图与事件视图保持一致隔离（共享 isAppendOnlySinceRevision）', async (t) => {
  const dir = makeTempDir('gb-conv-pinned-stale-');
  const ledger = new UsageLedger(dir);
  t.after(async () => {
    await ledger.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const nowSec = fixedLocalMiddaySec();
  await ledger.save(
    [
      {
        event_key: 'ev-pinned-1',
        timestamp_seconds: nowSec - 120,
        source_id: 'antigravity/pinned-conv.db',
        db_file: 'pinned-conv.db',
        trajectory_id: 'traj-pinned-1',
        account_id: 'acc-1',
        account_email: 'dev@example.invalid',
        account_confidence: 'observed',
        environment_kind: 'local',
        environment_id: 'local',
        environment_label: '',
        model: 'claude-sonnet-4-6',
        input_tokens: 1_000,
        cached_tokens: 0,
        cache_write_tokens: 0,
        output_tokens: 500,
        total_tokens: 1_500,
        turn_index: 1,
      },
    ],
    { billingPrices: DEFAULT_API_PRICES },
  );

  const agg = await ledger.aggregate({
    prices: DEFAULT_API_PRICES,
    accountId: 'all',
    environmentId: 'all',
    accounts: [{ id: 'acc-1', email: 'dev@example.invalid' }],
    now: nowSec + 60,
  });
  const snapshot = agg.ledger_snapshot;
  assert.ok(snapshot?.snapshotId);

  // 快照之后覆写同一 event_key（非 append-only 元数据变更，不触碰 rate_changes），并追加一条新会话
  await ledger.save([
    {
      event_key: 'ev-pinned-1',
      timestamp_seconds: nowSec - 120,
      source_id: 'antigravity/pinned-conv.db',
      db_file: 'pinned-conv.db',
      trajectory_id: 'traj-pinned-1',
      account_id: 'acc-1',
      account_email: 'dev@example.invalid',
      account_confidence: 'observed',
      environment_kind: 'local',
      environment_id: 'local',
      environment_label: '',
      model: 'claude-sonnet-4-6',
      input_tokens: 1_000,
      cached_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: 500,
      total_tokens: 1_500,
      streaming_duration_seconds: 100,
      turn_index: 5,
    },
    {
      event_key: 'ev-post-snap-2',
      timestamp_seconds: nowSec - 30,
      source_id: 'antigravity/post-snap-conv.db',
      db_file: 'post-snap-conv.db',
      trajectory_id: 'traj-post-2',
      account_id: 'acc-1',
      account_email: 'dev@example.invalid',
      account_confidence: 'observed',
      environment_kind: 'local',
      environment_id: 'local',
      environment_label: '',
      model: 'gemini-3-flash',
      input_tokens: 500,
      cached_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: 200,
      total_tokens: 700,
      turn_index: 1,
    },
  ]);

  const convPage = await ledger.conversations({
    snapshot,
    period: 'today',
    query: '',
    sortBy: 'tokens',
    offset: 0,
    limit: 50,
  });
  const evPage = await ledger.events({
    snapshot,
    period: 'today',
    query: '',
    offset: 0,
    limit: 50,
  });
  assert.equal(convPage.total, 1, '陈旧快照下对话视图不得泄露快照后新增会话');
  assert.equal(convPage.rows[0].total_tokens, 1_500, '陈旧快照下对话视图必须回退 pinned CTE 读取覆写前数值');
  assert.equal(convPage.rows[0].output_tps, undefined, '陈旧快照下对话视图不得读取快照后覆写的 streaming_duration_seconds');
  assert.equal(evPage.total, 1);
  assert.equal(evPage.rows[0].total_tokens, 1_500);
});

test('内存路径 period=custom 缺失 customRange 时严格失败关闭，有 snapshot.summary.custom_range 时正确继承', () => {
  const nowSec = fixedLocalMiddaySec();
  const events = [
    {
      event_key: 'mem-custom-1',
      timestamp_seconds: nowSec - 600,
      source_id: 'antigravity/11111111-1111-1111-1111-111111111111.db',
      db_file: '11111111-1111-1111-1111-111111111111.db',
      model: 'claude-sonnet-4-6',
      input_tokens: 1000,
      cached_tokens: 0,
      output_tokens: 200,
      total_tokens: 1200,
    },
    {
      event_key: 'mem-custom-2',
      timestamp_seconds: nowSec - 7200,
      source_id: 'antigravity/22222222-2222-2222-2222-222222222222.db',
      db_file: '22222222-2222-2222-2222-222222222222.db',
      model: 'gemini-3-flash',
      input_tokens: 800,
      cached_tokens: 0,
      output_tokens: 100,
      total_tokens: 900,
    },
  ];
  const baseSnapshot = {
    summary: { generated_at: nowSec, snapshot_id: 'mem-snap-1' },
    events,
    prices: {},
    rawPricing: DEFAULT_API_PRICES,
  };
  assert.throws(
    () =>
      queryInMemoryUsageConversationsPage({
        snapshot: baseSnapshot,
        period: 'custom',
        query: '',
        sortBy: 'cost',
        offset: 0,
        limit: 50,
        knownAccounts: [],
        resolvePricing: () => null,
        resolveCost: () => 0.1,
      }),
    /custom|自定义|日期|时间/i,
  );
  assert.throws(
    () =>
      queryInMemoryUsageEventsPage({
        snapshot: baseSnapshot,
        period: 'custom',
        query: '',
        offset: 0,
        limit: 50,
        knownAccounts: [],
        memoryCursorKey: randomBytes(32),
        resolvePricing: () => null,
        resolveCost: () => 0.1,
      }),
    /custom|自定义|日期|时间/i,
  );

  // 若快照摘要本身携带 custom_range，省略显式参数时应自动继承且按区间过滤
  const inheritedSnapshot = {
    ...baseSnapshot,
    summary: {
      ...baseSnapshot.summary,
      custom_range: {
        startDate: '2026-06-15',
        endDate: '2026-06-15',
        startSec: nowSec - 1800,
        endExclusiveSec: nowSec + 60,
      },
    },
  };
  const convInherited = queryInMemoryUsageConversationsPage({
    snapshot: inheritedSnapshot,
    period: 'custom',
    query: '',
    sortBy: 'tokens',
    offset: 0,
    limit: 50,
    knownAccounts: [],
    resolvePricing: () => null,
    resolveCost: () => 0.1,
  });
  const evInherited = queryInMemoryUsageEventsPage({
    snapshot: inheritedSnapshot,
    period: 'custom',
    query: '',
    offset: 0,
    limit: 50,
    knownAccounts: [],
    memoryCursorKey: randomBytes(32),
    resolvePricing: () => null,
    resolveCost: () => 0.1,
  });
  assert.equal(convInherited.total, 1, '应仅命中继承自定义区间内的 1 个会话');
  assert.equal(evInherited.total, 1, '应仅命中继承自定义区间内的 1 条事件');
});

test('对话分组缓存跨排序/搜索/分页结果严格一致，并在快照更新或摘要库变更后立即失效', async (t) => {
  const dir = makeTempDir('gb-conv-cache-');
  const ledger = new UsageLedger(dir);
  t.after(async () => {
    clearConversationMetadataCacheForTests();
    await ledger.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const nowSec = fixedLocalMiddaySec();
  const uuidA = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1';
  const uuidB = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb2';
  const summariesPath = join(dir, 'conversation_summaries.db');
  const sumDb = new DatabaseSync(summariesPath);
  sumDb.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT);');
  sumDb
    .prepare('INSERT INTO conversation_summaries (conversation_id, title, workspace_uris) VALUES (?, ?, ?)')
    .run(uuidA, '旧标题 Alpha', JSON.stringify(['file:///Users/demo/alpha']));
  sumDb.close();

  const makeEv = (key, dbFile, ts, model, inTok, outTok, turn) => ({
    event_key: key,
    timestamp_seconds: ts,
    source_id: `antigravity/${dbFile}`,
    db_file: dbFile,
    account_id: 'acc-1',
    account_email: 'dev@example.invalid',
    account_confidence: 'observed',
    environment_kind: 'local',
    environment_id: 'local',
    environment_label: '',
    model,
    input_tokens: inTok,
    cached_tokens: 0,
    cache_write_tokens: 0,
    output_tokens: outTok,
    total_tokens: inTok + outTok,
    turn_index: turn,
  });

  await ledger.save(
    [
      makeEv('cache-a-1', `${uuidA}.db`, nowSec - 300, 'claude-sonnet-4-6', 2000, 500, 1),
      makeEv('cache-a-2', `${uuidA}.db`, nowSec - 200, 'claude-sonnet-4-6', 1000, 500, 2),
      makeEv('cache-a-3', `${uuidA}.db`, nowSec - 100, 'claude-sonnet-4-6', 1000, 500, 3),
      makeEv('cache-b-1', `${uuidB}.db`, nowSec - 50, 'gemini-3-flash', 9000, 1000, 1),
    ],
    { billingPrices: DEFAULT_API_PRICES },
  );

  const agg1 = await ledger.aggregate({
    prices: DEFAULT_API_PRICES,
    accountId: 'all',
    environmentId: 'all',
    accounts: [{ id: 'acc-1', email: 'dev@example.invalid' }],
    now: nowSec + 60,
  });
  const snap1 = agg1.ledger_snapshot;

  // 多次以不同 sortBy / query / offset / limit 查询同一快照，命中对话分组缓存
  const byTokens = await ledger.conversations({
    snapshot: snap1,
    period: 'today',
    query: '',
    sortBy: 'tokens',
    offset: 0,
    limit: 10,
    summariesDbPath: summariesPath,
  });
  const byRequests = await ledger.conversations({
    snapshot: snap1,
    period: 'today',
    query: '',
    sortBy: 'requests',
    offset: 0,
    limit: 10,
    summariesDbPath: summariesPath,
  });
  const byQuery = await ledger.conversations({
    snapshot: snap1,
    period: 'today',
    query: '旧标题',
    sortBy: 'cost',
    offset: 0,
    limit: 10,
    summariesDbPath: summariesPath,
  });
  const page2 = await ledger.conversations({
    snapshot: snap1,
    period: 'today',
    query: '',
    sortBy: 'tokens',
    offset: 1,
    limit: 1,
    summariesDbPath: summariesPath,
  });

  assert.equal(byTokens.total, 2);
  assert.equal(byTokens.rows[0].total_tokens, 10_000, 'tokens 降序首位应为 uuidB');
  assert.equal(byRequests.rows[0].request_count, 3, 'requests 降序首位应为 uuidA');
  assert.equal(byQuery.total, 1);
  assert.equal(byQuery.rows[0].title, '旧标题 Alpha');
  assert.equal(page2.total, 2);
  assert.equal(page2.rows.length, 1);
  assert.equal(page2.has_more, false);

  // 单次扫描对话下钻：首页分页 + next_cursor 续页 + 越界 offset 一致性
  const convAId = byRequests.rows[0].conversation_id;
  const drill1 = await ledger.events({
    snapshot: snap1,
    period: 'today',
    query: '',
    offset: 0,
    limit: 2,
    conversationId: convAId,
    summariesDbPath: summariesPath,
  });
  assert.equal(drill1.total, 3);
  assert.equal(drill1.rows.length, 2);
  assert.equal(drill1.has_more, true);
  assert.ok(drill1.next_cursor);

  const drill2 = await ledger.events({
    snapshot: snap1,
    period: 'today',
    query: '',
    offset: 0,
    limit: 2,
    cursor: drill1.next_cursor,
    conversationId: convAId,
    summariesDbPath: summariesPath,
  });
  assert.equal(drill2.total, 3);
  assert.equal(drill2.rows.length, 1);
  assert.equal(drill2.has_more, false);
  assert.equal(drill2.next_cursor, null);

  const drillOutOfBounds = await ledger.events({
    snapshot: snap1,
    period: 'today',
    query: '',
    offset: 10,
    limit: 2,
    conversationId: convAId,
    summariesDbPath: summariesPath,
  });
  assert.equal(drillOutOfBounds.total, 3, '越界 offset 仍须返回准确 total');
  assert.equal(drillOutOfBounds.rows.length, 0);
  assert.equal(drillOutOfBounds.has_more, false);

  // 修改 conversation_summaries.db 标题后，元数据缓存与对话分组缓存应同时失效并立即看到新标题
  const sumDb2 = new DatabaseSync(summariesPath);
  sumDb2.prepare('UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?').run('新标题 Alpha v2', uuidA);
  sumDb2.close();
  // 推进 mtime 避免低精度文件系统下同毫秒写入与缓存命中冲突，同时清理主线程缓存
  const bumped = new Date(Date.now() + 5000);
  utimesSync(summariesPath, bumped, bumped);
  clearConversationMetadataCacheForTests();
  const afterMetaUpdate = await ledger.conversations({
    snapshot: snap1,
    period: 'today',
    query: '新标题',
    sortBy: 'cost',
    offset: 0,
    limit: 10,
    summariesDbPath: summariesPath,
  });
  assert.equal(afterMetaUpdate.total, 1, 'summaries.db 变更后对话分组缓存必须失效');
  assert.equal(afterMetaUpdate.rows[0].title, '新标题 Alpha v2');

  // 覆写既有事件强制走非 columnar pinned CTE 路径，验证 pinned CTE 单次扫描下钻同样准确
  await ledger.save([
    makeEv('cache-a-1', `${uuidA}.db`, nowSec - 300, 'claude-sonnet-4-6', 2000, 500, 9),
  ]);
  const pinnedDrill = await ledger.events({
    snapshot: snap1,
    period: 'today',
    query: '',
    offset: 1,
    limit: 1,
    conversationId: convAId,
    summariesDbPath: summariesPath,
  });
  assert.equal(pinnedDrill.total, 3);
  assert.equal(pinnedDrill.rows.length, 1);
  assert.equal(pinnedDrill.has_more, true);
  assert.ok(pinnedDrill.next_cursor);
});

test('CH-7: 匿名会话下钻不因模型规范化失配，原始别名推断思考档位可搜索，且目录/语言变更立即失效缓存', async (t) => {
  const dir = makeTempDir('gb-conv-ch7-');
  const ledger = new UsageLedger(dir);
  const prevLocale = getActiveLocale();
  t.after(async () => {
    setActiveLocale(prevLocale);
    resetAndRegisterRemoteModelMetadata({});
    clearLedgerConversationsCacheForTests();
    await ledger.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const nowSec = fixedLocalMiddaySec();
  // 匿名会话事件：无 db_file / source_id / trajectory_id，且 raw model 含别名与隐含思考档位后缀
  const anonEv = {
    event_key: 'ch7-anon-1',
    timestamp_seconds: nowSec - 120,
    source_id: '',
    db_file: '',
    trajectory_id: '',
    account_id: 'acc-ch7',
    account_email: 'dev@example.invalid',
    account_confidence: 'observed',
    environment_kind: 'local',
    environment_id: 'local',
    environment_label: '',
    model: 'gemini-3.8-flash-high',
    input_tokens: 1500,
    cached_tokens: 0,
    cache_write_tokens: 0,
    output_tokens: 400,
    total_tokens: 1900,
    turn_index: 1,
  };

  await ledger.save([anonEv], { billingPrices: DEFAULT_API_PRICES });
  const agg = await ledger.aggregate({
    prices: DEFAULT_API_PRICES,
    accountId: 'all',
    environmentId: 'all',
    accounts: [{ id: 'acc-ch7', email: 'dev@example.invalid' }],
    now: nowSec + 60,
  });
  const snap = agg.ledger_snapshot;

  // 1. 匿名会话列表 ID 必须与下钻 events 查询完全一致
  const convPage = await ledger.conversations({
    snapshot: snap,
    period: 'today',
    query: '',
    sortBy: 'recent',
    offset: 0,
    limit: 10,
  });
  assert.equal(convPage.total, 1);
  const anonConvId = convPage.rows[0].conversation_id;
  assert.equal(anonConvId, derivePublicConversationId(anonEv), '匿名会话 ID 必须基于原始 event.model 派生');

  const drill = await ledger.events({
    snapshot: snap,
    period: 'today',
    query: '',
    offset: 0,
    limit: 10,
    conversationId: anonConvId,
  });
  assert.equal(drill.total, 1, '使用匿名会话 ID 下钻必须命中原始事件');
  assert.equal(drill.rows[0].total_tokens, 1900);
  assert.equal(drill.rows[0].thinking_effort, 'high');

  // 2. 未显式落 thinking_effort 时，必须保留从原始模型名推断出的思考档位并支持 SQLite / 内存双路搜索
  const effortSql = await ledger.conversations({
    snapshot: snap,
    period: 'today',
    query: 'high',
    sortBy: 'recent',
    offset: 0,
    limit: 10,
  });
  assert.equal(effortSql.total, 1, 'SQLite 对话搜索必须命中从模型名推断的 high 思考档位');

  const effortMem = queryInMemoryUsageConversationsPage({
    snapshot: {
      summary: { generated_at: nowSec + 60, selected_account_id: 'all', selected_environment_id: 'all' },
      events: [anonEv],
      prices: DEFAULT_API_PRICES,
    },
    period: 'today',
    query: 'high',
    sortBy: 'recent',
    offset: 0,
    limit: 10,
    knownAccounts: [{ id: 'acc-ch7', email: 'dev@example.invalid' }],
    resolvePricing: () => null,
    resolveCost: () => null,
  });
  assert.equal(effortMem.total, 1, '内存对话搜索必须同样命中推断的 high 思考档位');

  // 3. ledgerConversationsPage LRU 缓存必须在模型目录 epoch 变更后立即失效
  const aliasModel = 'MODEL_PLACEHOLDER_M778_CH7';
  const aliasEv = {
    ...anonEv,
    event_key: 'ch7-alias-1',
    timestamp_seconds: nowSec - 60,
    model: aliasModel,
  };
  await ledger.save([aliasEv], { billingPrices: DEFAULT_API_PRICES });
  const aggAlias = await ledger.aggregate({
    prices: DEFAULT_API_PRICES,
    accountId: 'all',
    environmentId: 'all',
    accounts: [{ id: 'acc-ch7', email: 'dev@example.invalid' }],
    now: nowSec + 60,
  });
  const snapAlias = aggAlias.ledger_snapshot;
  const db = new DatabaseSync(ledger.path);
  try {
    clearLedgerConversationsCacheForTests();
    const direct1 = ledgerConversationsPage(db, {
      snapshot: snapAlias,
      period: 'today',
      query: aliasModel,
      sortBy: 'recent',
      offset: 0,
      limit: 10,
    });
    assert.equal(direct1.total, 1);
    assert.equal(direct1.rows[0].primary_model, aliasModel);

    resetAndRegisterRemoteModelMetadata({
      aliases: { [aliasModel]: 'gemini-4-neon' },
    });
    const direct2 = ledgerConversationsPage(db, {
      snapshot: snapAlias,
      period: 'today',
      query: 'gemini-4-neon',
      sortBy: 'recent',
      offset: 0,
      limit: 10,
    });
    assert.equal(direct2.total, 1, '模型目录 epoch 变更后必须失效对话范围缓存并命中新规范模型');
    assert.equal(direct2.rows[0].primary_model, 'gemini-4-neon');

    // 4. Worker 跨 DatabaseSync 句柄（经 dbCacheKey）应命中对话作用域缓存，避免翻页/排序重复全表扫描
    clearLedgerConversationsCacheForTests();
    const dbA = new DatabaseSync(ledger.path);
    try {
      const firstPage = ledgerConversationsPage(dbA, {
        snapshot: snapAlias,
        period: 'today',
        query: '',
        sortBy: 'recent',
        offset: 0,
        limit: 10,
        dbCacheKey: 'worker-db-key-p1',
      });
      assert.equal(firstPage.total, 2);
    } finally {
      dbA.close();
    }
    const dbB = new DatabaseSync(ledger.path);
    let preparedSql = 0;
    const origPrepare = dbB.prepare.bind(dbB);
    dbB.prepare = (sql) => {
      if (String(sql).includes('FROM events')) preparedSql += 1;
      return origPrepare(sql);
    };
    try {
      const secondPage = ledgerConversationsPage(dbB, {
        snapshot: snapAlias,
        period: 'today',
        query: '',
        sortBy: 'tokens',
        offset: 0,
        limit: 10,
        dbCacheKey: 'worker-db-key-p1',
      });
      assert.equal(secondPage.total, 2);
      assert.equal(preparedSql, 0, '跨 DatabaseSync 句柄命中 dbCacheKey 缓存后不得重复扫描 events 表');

      // 按 dbCacheKey 定向失效后应重新查询，空参数调用应清空所有跨句柄缓存
      clearLedgerConversationsCacheForDb('worker-db-key-p1');
      const afterInvalidate = ledgerConversationsPage(dbB, {
        snapshot: snapAlias,
        period: 'today',
        query: '',
        sortBy: 'recent',
        offset: 0,
        limit: 10,
        dbCacheKey: 'worker-db-key-p1',
      });
      assert.equal(afterInvalidate.total, 2);
      assert.ok(preparedSql > 0, 'clearLedgerConversationsCacheForDb 定向失效后必须触发重新查询');

      const sqlBeforeClearAll = preparedSql;
      clearLedgerConversationsCacheForDb();
      const afterClearAll = ledgerConversationsPage(dbB, {
        snapshot: snapAlias,
        period: 'today',
        query: '',
        sortBy: 'recent',
        offset: 0,
        limit: 10,
        dbCacheKey: 'worker-db-key-p1',
      });
      assert.equal(afterClearAll.total, 2);
      assert.ok(preparedSql > sqlBeforeClearAll, 'clearLedgerConversationsCacheForDb() 清空后必须触发重新查询');
    } finally {
      dbB.close();
    }
  } finally {
    db.close();
  }
});
