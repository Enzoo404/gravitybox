import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DEFAULT_API_PRICES } from '../dist/pricing.js';
import { UsageLedger } from '../dist/usage-ledger.js';
import {
  derivePublicConversationId,
  parseValidRateLockPriceJson,
  queryInMemoryUsageConversationsPage,
} from '../dist/usage-aggregate.js';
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
