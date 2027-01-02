import test from 'node:test';
import assert from 'node:assert/strict';
import { CdpHudBridge, buildConversationHudMetrics } from '../dist/hud.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ConversationMetricsEngine } from '../dist/hud.js';
import { HudInstance } from '../runtime/hud-instance.js';
import { rm as remGateRm } from 'node:fs/promises';
import { waitFor } from './helpers/async.mjs';

test('bridge targets physical slots and drops A→B→A late results', async () => {
  const pending = [], sent = [];
  const engine = { getConversationMetrics: options => new Promise(resolve => pending.push({ options, resolve })), clearCache() {} };
  const bridge = new CdpHudBridge({ engine, pollIntervalMs: 0 });
  await bridge.attachToTarget('target', { send: async () => ({}), evaluate: async expression => sent.push(expression) }, () => 1);
  const attach = (id, revision, slot = 'left') => bridge.handleRawBindingPayload('target', JSON.stringify({
    type: 'SESSION_ATTACHED', cascadeId: id, paneSlotId: slot, conversationId: id, sessionRevision: revision,
    isStreaming: false, isSubagentRunning: false, modelId: 'gemini-3.8-flash', timestamp: Date.now(),
  }));
  attach('A', 1); attach('B', 2); attach('A', 3); attach('A', 4, 'right');
  for (const request of pending) request.resolve(buildConversationHudMetrics({ ...request.options, steps: [] }));
  await new Promise(r => setImmediate(r));
  assert.equal(sent.length, 2);
  assert.ok(sent.some(x => x.includes('"paneSlotId":"left"') && x.includes('"sessionRevision":3')));
  assert.ok(sent.some(x => x.includes('"paneSlotId":"right"') && x.includes('"sessionRevision":4')));
  assert.equal(bridge.getActivePanes().length, 2);
  bridge.dispose();
});

test('foreground idle plus running child keeps activityPhase idle while preserving isSubagentRunning and no cross-conversation fallback', async () => {
  const calls = [];
  const bridge = new CdpHudBridge({ pollIntervalMs: 0, engine: {
    getConversationMetrics: async options => { calls.push(options); return buildConversationHudMetrics({ ...options, steps: [] }); }, clearCache() {},
  } });
  const event = data => bridge.handleRawBindingPayload('t', JSON.stringify({ type: 'REQUEST_REFRESH', cascadeId: 'pane', timestamp: Date.now(), ...data }));
  event({ conversationId: 'A', sessionRevision: 1, modelId: 'claude-opus-5-5', isStreaming: true, activityPhase: 'generating' });
  event({ conversationId: 'A', sessionRevision: 1, isStreaming: false, isSubagentRunning: true, activityPhase: 'idle' });
  event({ conversationId: 'B', sessionRevision: 2 });
  await new Promise(r => setImmediate(r));
  assert.equal(calls[1].activityPhase, 'idle');
  assert.equal(calls[1].isSubagentRunning, true);
  assert.equal(calls[2].isStreaming, false);
  assert.notEqual(calls[2].modelId, 'claude-opus-5-5');
  bridge.dispose();
});

test('bridge fingerprint suppresses wall-clock ticking while streaming and pushes on state change', async () => {
  const sent = [];
  let inFlightModel = 10.1;
  let turnDuration = 10.1;
  let activeModelCount = 1;
  let streaming = true;
  const engine = {
    getConversationMetrics: async options => {
      const m = buildConversationHudMetrics({ ...options, observedAt: 1_700_000_000_000, steps: [] });
      m.isStreaming = streaming;
      m.session.currentTurnDurationSeconds = turnDuration;
      m.session.inFlightModelDurationSeconds = inFlightModel;
      m.session.activeModelStepCount = activeModelCount;
      return m;
    },
    clearCache() {},
  };
  const bridge = new CdpHudBridge({ engine, pollIntervalMs: 0 });
  await bridge.attachToTarget('t', { send: async () => ({}), evaluate: async expr => sent.push(expr) }, () => 1);
  bridge.handleRawBindingPayload('t', JSON.stringify({
    type: 'SESSION_ATTACHED', cascadeId: 'p', paneSlotId: 'left', conversationId: 'conv-1', sessionRevision: 1,
    isStreaming: true, activityPhase: 'generating', timestamp: Date.now(),
  }));
  await new Promise(r => setImmediate(r));
  assert.equal(sent.length, 1);

  // 流式运行期间仅挂钟秒数递增（前端本地 250ms 定时器自走表），不触发冗余跨进程 CDP Runtime.evaluate
  inFlightModel = 10.4;
  turnDuration = 10.4;
  await bridge.pollActiveSessions(true);
  assert.equal(sent.length, 1);

  inFlightModel = 24.8;
  turnDuration = 24.8;
  await bridge.pollActiveSessions(true);
  assert.equal(sent.length, 1);

  // 一旦步骤活跃计数或流式状态发生真实变更，立即推送权威指标包
  activeModelCount = 0;
  streaming = false;
  await bridge.pollActiveSessions(true);
  assert.equal(sent.length, 2);
  bridge.dispose();
});

test('P1-2 回归：SSH 远程模式仅采信 allSummaries 中归属当前会话（含传递闭包）的严格子智能体，拦截无关 DOM 提示与 BTW', async () => {
  const pushed = [];
  const fetchedStepIds = [];
  const mainId = '11111111-1111-4111-8111-111111111111';
  const childId = '22222222-2222-4222-8222-222222222222';
  const grandChildId = '33333333-3333-4333-8333-333333333333';
  const strayOtherSubId = '44444444-4444-4444-8444-444444444444';
  const btwId = '55555555-5555-4555-8555-555555555555';
  const otherMainId = '66666666-6666-4666-8666-666666666666';

  const rpcClient = {
    getAllCascadeTrajectories: async () => ({
      ok: true,
      latencyMs: 1,
      data: [
        { cascadeId: mainId, trajectoryType: 0, stepCount: 2 },
        { cascadeId: childId, trajectoryType: 1, parentConversationId: mainId, stepCount: 1 },
        { cascadeId: grandChildId, trajectoryType: 1, parentConversationId: childId, stepCount: 1 },
        { cascadeId: strayOtherSubId, trajectoryType: 1, parentConversationId: otherMainId, stepCount: 1 },
        { cascadeId: btwId, trajectoryType: 22, parentConversationId: mainId, stepCount: 1 },
      ],
    }),
    getTrajectorySteps: async (cid) => {
      fetchedStepIds.push(cid);
      return {
        ok: true,
        latencyMs: 1,
        data: [
          {
            idx: 0,
            type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
            status: 'CORTEX_STEP_STATUS_DONE',
            metadata: {
              createdAt: '2026-11-22T08:00:00Z',
              completedAt: '2026-11-22T08:00:01Z',
              modelUsage: { inputTokens: '100', outputTokens: cid === mainId ? '50' : '25' },
            },
          },
        ],
      };
    },
    getGeneratorMetadata: async () => ({ ok: true, latencyMs: 1, data: [] }),
    getExecutorMetadata: async () => ({ ok: true, latencyMs: 1, data: null }),
  };

  const bridge = new CdpHudBridge({ pollIntervalMs: 0 });
  await bridge.attachToTarget(
    'ssh-target',
    {
      send: async () => ({}),
      evaluate: async (expr) => {
        const match = expr.match(/\)\((.*)\)$/);
        if (match) pushed.push(JSON.parse(match[1]));
        return true;
      },
    },
    () => 1,
    'GRAVITYBOX-hud-v1',
    {
      sourceKind: 'remote',
      remoteKey: 'ssh-box',
      hostLabel: 'ssh-box',
      origin: 'https://ssh-box.local',
      rpcClient,
    }
  );

  bridge.handleRawBindingPayload(
    'ssh-target',
    JSON.stringify({
      type: 'SESSION_ATTACHED',
      cascadeId: 'pane-1',
      paneSlotId: 'slot-1',
      conversationId: mainId,
      sessionRevision: 1,
      isStreaming: false,
      childConversationIds: [strayOtherSubId, btwId, '77777777-7777-4777-8777-777777777777'],
      timestamp: Date.now(),
    })
  );
  await waitFor(() => pushed.length >= 1, { timeoutMs: 3000, label: 'ssh-target initial push' });

  assert.equal(pushed.length, 1);
  assert.ok(fetchedStepIds.includes(childId), '直接子智能体应被拉取');
  assert.ok(fetchedStepIds.includes(grandChildId), '多层嵌套子智能体应通过传递闭包被拉取');
  assert.equal(fetchedStepIds.includes(strayOtherSubId), false, '其他主会话残留 DOM 提示子智能体必须被拦截');
  assert.equal(fetchedStepIds.includes(btwId), false, 'BTW 轨迹必须被拦截');
  assert.equal(fetchedStepIds.includes('77777777-7777-4777-8777-777777777777'), false, '未在 allSummaries 验证的裸 DOM ID 必须被拦截');
  assert.equal(pushed[0].session.subagentCount, 2, '仅应计入属于当前会话的 2 个子智能体');
  assert.equal(pushed[0].tokens.outputTokens, 100, '总输出应为 main(50) + child(25) + grandChild(25) = 100');
  bridge.dispose();
});

test('P1-20: SSH 超过 32 个子轨迹跨轮完整采集、终态复用且单侧失败标为 partial', async () => {
  const mainId = 'aaaa1111-1111-4111-8111-111111111111';
  const childIds = Array.from({ length: 33 }, (_, i) => `bbbb${String(i).padStart(4, '0')}-2222-4222-8222-222222222222`);
  const pushed = [];
  const fetchedChildren = new Map();
  let failSingleSideChild0 = false;

  const rpcClient = {
    getAllCascadeTrajectories: async () => ({
      ok: true,
      latencyMs: 1,
      data: [
        { cascadeId: mainId, trajectoryType: 0, status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 1 },
        ...childIds.map(cid => ({
          cascadeId: cid,
          trajectoryType: 1,
          parentConversationId: mainId,
          status: 'CASCADE_RUN_STATUS_IDLE',
          stepCount: 1,
          lastModifiedTime: '2026-11-22T08:00:00Z',
        })),
      ],
    }),
    getTrajectorySteps: async (cid) => {
      fetchedChildren.set(cid, (fetchedChildren.get(cid) ?? 0) + 1);
      return {
        ok: true,
        latencyMs: 1,
        data: [
          {
            idx: 0,
            type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
            status: 'CORTEX_STEP_STATUS_DONE',
            metadata: {
              createdAt: '2026-11-22T08:00:00Z',
              completedAt: '2026-11-22T08:00:01Z',
              modelUsage: cid === mainId ? { inputTokens: '10', outputTokens: '5' } : { inputTokens: '10', outputTokens: '1' },
            },
          },
        ],
      };
    },
    getGeneratorMetadata: async (cid) => {
      if (failSingleSideChild0 && cid === childIds[0]) {
        return { ok: false, reason: 'http_error', authExpired: false, status: 503 };
      }
      return { ok: true, latencyMs: 1, data: [] };
    },
    getExecutorMetadata: async () => ({ ok: true, latencyMs: 1, data: null }),
  };

  const bridge = new CdpHudBridge({ pollIntervalMs: 0 });
  await bridge.attachToTarget(
    'ssh-33',
    {
      send: async () => ({}),
      evaluate: async (expr) => {
        const match = expr.match(/\)\((.*)\)$/);
        if (match) pushed.push(JSON.parse(match[1]));
        return true;
      },
    },
    () => 1,
    'GRAVITYBOX-hud-v1',
    { sourceKind: 'remote', remoteKey: 'ssh-33', hostLabel: 'ssh-33', origin: 'https://ssh-33.local', rpcClient }
  );

  bridge.handleRawBindingPayload('ssh-33', JSON.stringify({
    type: 'SESSION_ATTACHED',
    cascadeId: 'pane-33',
    paneSlotId: 'slot-33',
    conversationId: mainId,
    sessionRevision: 1,
    isStreaming: false,
    timestamp: Date.now(),
  }));
  await waitFor(() => pushed.length >= 1, { timeoutMs: 3000, label: 'ssh-33 initial partial push' });

  // 第 1 轮最多抓取 32 个子轨迹，未收齐前必须标为 partial
  assert.equal(pushed.at(-1).availability, 'partial');
  assert.equal(pushed.at(-1).session.subagentCount, 32);

  // 第 2 轮收齐第 33 个并复用前 32 个终态缓存，转为 ready 且 33 个全部计入
  await bridge.pollActiveSessions(true);
  assert.equal(pushed.at(-1).availability, 'ready');
  assert.equal(pushed.at(-1).session.subagentCount, 33);
  assert.equal(pushed.at(-1).tokens.outputTokens, 5 + 33);
  assert.equal(fetchedChildren.get(childIds[0]), 1, '已缓存终态子轨迹在第 2 轮不应重复请求 RPC');

  // 单侧失败验证：主链重新拉取新未缓存子轨迹时单侧失败计入 failedChildCount 并标 partial
  failSingleSideChild0 = true;
  // 清空旧会话缓存，强制重拉并触发 child0 单侧 gen 失败
  bridge.dispose();

  const pushedSingle = [];
  const bridge2 = new CdpHudBridge({ pollIntervalMs: 0 });
  const rpcSingleFail = {
    ...rpcClient,
    getAllCascadeTrajectories: async () => ({
      ok: true,
      latencyMs: 1,
      data: [
        { cascadeId: mainId, trajectoryType: 0, status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 1 },
        { cascadeId: childIds[0], trajectoryType: 1, parentConversationId: mainId, status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 1 },
      ],
    }),
  };
  await bridge2.attachToTarget(
    'ssh-single-fail',
    {
      send: async () => ({}),
      evaluate: async (expr) => {
        const match = expr.match(/\)\((.*)\)$/);
        if (match) pushedSingle.push(JSON.parse(match[1]));
        return true;
      },
    },
    () => 1,
    'GRAVITYBOX-hud-v1',
    { sourceKind: 'remote', remoteKey: 'ssh-sf', hostLabel: 'ssh-sf', origin: 'https://ssh-sf.local', rpcClient: rpcSingleFail }
  );
  bridge2.handleRawBindingPayload('ssh-single-fail', JSON.stringify({
    type: 'SESSION_ATTACHED',
    cascadeId: 'pane-sf',
    paneSlotId: 'slot-sf',
    conversationId: mainId,
    sessionRevision: 1,
    isStreaming: false,
    timestamp: Date.now(),
  }));
  await waitFor(() => pushedSingle.length >= 1, { timeoutMs: 3000, label: 'ssh-single-fail partial push' });
  assert.equal(pushedSingle.at(-1).availability, 'partial', '单侧 RPC 失败必须标记 partial');
  assert.ok((pushedSingle.at(-1).failedChildCount ?? 0) >= 1, '单侧 RPC 失败必须计入 failedChildCount');
  bridge2.dispose();
});

test('本机 HUD fs.watch 事件驱动毫秒级唤醒、无关会话零误触发、inFlight 补刷与 dispose 释放', async (t) => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { extractConversationIdFromDbFilename } = await import('../dist/hud/hud-bridge.js');

  assert.equal(
    extractConversationIdFromDbFilename('11111111-2222-3333-4444-555555555555.db-wal'),
    '11111111-2222-3333-4444-555555555555'
  );
  assert.equal(
    extractConversationIdFromDbFilename('11111111-2222-3333-4444-555555555555.db-shm'),
    '11111111-2222-3333-4444-555555555555'
  );
  assert.equal(extractConversationIdFromDbFilename('conversation_summaries.db'), null);

  const dir = await mkdtemp(join(tmpdir(), 'gb-hud-fswatch-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const activeId = '11111111-2222-3333-4444-555555555555';
  const otherId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  let metricVersion = 1;
  let calls = 0;
  const pushed = [];
  const engine = {
    getConversationsDir: () => dir,
    getConversationMetrics: async (options) => {
      calls += 1;
      const tokens = metricVersion * 1000;
      return buildConversationHudMetrics({
        ...options,
        steps: [
          {
            idx: 0,
            stepType: 15,
            status: 3,
            hasUsage: true,
            rawInputTokens: tokens,
            outputTokens: 100,
          },
        ],
      });
    },
    clearCache() {},
  };

  // 将兜底轮询设为 10 秒，验证毫秒级唤醒完全来自 fs.watch 而非定时轮询
  const bridge = new CdpHudBridge({ engine, pollIntervalMs: 10_000 });
  try {
    await bridge.attachToTarget(
      'local-fs',
      {
        send: async () => ({}),
        evaluate: async (expr) => {
          const m = expr.match(/\)\((.*)\)$/);
          if (m) pushed.push(JSON.parse(m[1]));
          return true;
        },
      },
      () => 1
    );

    bridge.handleRawBindingPayload('local-fs', JSON.stringify({
      type: 'SESSION_ATTACHED',
      cascadeId: activeId,
      paneSlotId: 'slot-fs',
      conversationId: activeId,
      sessionRevision: 1,
      isStreaming: false,
      timestamp: Date.now(),
    }));
    await waitFor(
      () => pushed.at(-1)?.tokens?.totalTokens === 1100,
      { timeoutMs: 2000, label: 'initial fs.watch HUD metrics' },
    );
    assert.equal(bridge.isConversationsWatcherActive(), true, '活跃本机分栏应挂载 conversations 目录 fs.watch');
    assert.equal(pushed.at(-1)?.tokens?.totalTokens, 1100);

    // 模拟已过 15 秒活跃宽限期进入 10 秒空闲轮询窗口，确保后续唤醒 100% 来自 fs.watch
    const activePane = bridge.getActivePanes()[0];
    activePane.lastActivityAt = Date.now() - 30_000;
    bridge.clearPollTimer();
    bridge.scheduleNextPoll(false);
    await new Promise(r => setTimeout(r, 30));

    // 写入无关会话的 -wal 不应触发额外刷新
    const callsBeforeOther = calls;
    await writeFile(join(dir, `${otherId}.db-wal`), 'other-wal-1');
    await new Promise(r => setTimeout(r, 120));
    assert.equal(calls, callsBeforeOther, '无关会话 .db-wal 写入不得触发活跃分栏重扫');

    // 写入活跃会话的 -wal 应在远小于 10 秒轮询周期内立即唤醒并推送新数据
    metricVersion = 2;
    const t0 = Date.now();
    await writeFile(join(dir, `${activeId}.db-wal`), 'active-wal-update');
    await waitFor(
      () => pushed.at(-1)?.tokens?.totalTokens === 2100,
      { timeoutMs: 3000, label: 'fs.watch active .db-wal push' },
    );
    const elapsedMs = Date.now() - t0;
    assert.equal(pushed.at(-1)?.tokens?.totalTokens, 2100, '活跃会话 .db-wal 变更必须由 fs.watch 立即推送最新指标');
    assert.ok(elapsedMs < 3000, `fs.watch 事件驱动唤醒应远快于 10s 轮询周期，实际耗时 ${elapsedMs}ms`);
  } finally {
    bridge.dispose();
  }
  assert.equal(bridge.isConversationsWatcherActive(), false, 'dispose 后必须释放 conversationsWatcher');

  // 本机 inFlight 期间到达的新非强制刷新必须排队补跑，绝不丢弃最新状态
  let releaseFirst;
  let markFirstStarted;
  const firstStarted = new Promise((r) => { markFirstStarted = r; });
  let seq = 0;
  const pushedPending = [];
  const inFlightEngine = {
    getConversationMetrics: async (options) => {
      seq += 1;
      const cur = seq;
      if (cur === 1) {
        markFirstStarted();
        await new Promise(r => { releaseFirst = r; });
      }
      return buildConversationHudMetrics({
        ...options,
        steps: [
          {
            idx: 0,
            stepType: 15,
            status: 3,
            hasUsage: true,
            rawInputTokens: cur * 500,
            outputTokens: 50,
          },
        ],
      });
    },
    clearCache() {},
  };
  const bridgePending = new CdpHudBridge({ engine: inFlightEngine, pollIntervalMs: 0 });
  try {
    await bridgePending.attachToTarget(
      'local-p',
      {
        send: async () => ({}),
        evaluate: async (expr) => {
          const m = expr.match(/\)\((.*)\)$/);
          if (m) pushedPending.push(JSON.parse(m[1]));
          return true;
        },
      },
      () => 1
    );
    bridgePending.handleRawBindingPayload('local-p', JSON.stringify({
      type: 'SESSION_ATTACHED',
      cascadeId: activeId,
      paneSlotId: 'slot-p',
      conversationId: activeId,
      sessionRevision: 1,
      isStreaming: true,
      timestamp: Date.now(),
    }));
    await firstStarted;
    // 第 1 次读取进行中时，模拟 fs.watch 事件（queueIfInFlight: true）触发补刷
    await bridgePending.refreshPaneMetrics('local-p::slot-p', false, { queueIfInFlight: true });
    releaseFirst();
    await waitFor(
      () => seq >= 2 && pushedPending.at(-1)?.tokens?.totalTokens === 1050,
      { timeoutMs: 3000, label: 'queued inFlight refresh' },
    );
    assert.equal(seq, 2, '本机 inFlight 期间到达的新变更必须在当前读取结束后自动补跑一轮');
    assert.equal(pushedPending.at(-1)?.tokens?.totalTokens, 1050);
  } finally {
    bridgePending.dispose();
  }
});

test('ConversationMetricsEngine 感知 -shm 变更并在活跃流式 WAL 下防止 stat 缓存假命中', async (t) => {
  const { mkdtemp, writeFile, utimes, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const { ConversationMetricsEngine } = await import('../dist/hud/metrics-engine.js');
  const { closeSqliteReadPool } = await import('../dist/sqlite-read.js');

  const dir = await mkdtemp(join(tmpdir(), 'gb-hud-shm-'));
  t.after(async () => {
    await closeSqliteReadPool().catch(() => {});
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const convId = '22222222-3333-4444-5555-666666666666';
  const dbPath = join(dir, `${convId}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER NOT NULL,
      status INTEGER NOT NULL,
      metadata BLOB,
      data BLOB
    );
    CREATE TABLE gen_metadata (
      idx INTEGER PRIMARY KEY,
      data BLOB
    );
  `);
  db.close();
  await writeFile(`${dbPath}-wal`, Buffer.alloc(64, 0));
  await writeFile(`${dbPath}-shm`, Buffer.alloc(32, 0));

  const engine = new ConversationMetricsEngine({ conversationsDir: dir });
  await engine.getConversationMetrics({ conversationId: convId, isStreaming: false });
  const firstEntry = engine.cache.get(dbPath);
  assert.ok(firstEntry, '首次读取应写入缓存');

  // 1. 仅变更 -shm 的 mtime，即使 .db 与 -wal 不变，也必须失效缓存触发重扫
  firstEntry.lastScannedAtMs -= 50;
  const prevScannedAt = firstEntry.lastScannedAtMs;
  const futureSec = (Date.now() + 10_000) / 1000;
  await utimes(`${dbPath}-shm`, futureSec, futureSec);
  await engine.getConversationMetrics({ conversationId: convId, isStreaming: false });
  const afterShmEntry = engine.cache.get(dbPath);
  assert.ok(afterShmEntry.lastScannedAtMs > prevScannedAt, '-shm mtime 变更必须失效 stat 缓存并触发增量重扫');

  // 2. 模拟 WAL 头覆写导致 db/wal/shm stat 均未变化，但处于活跃流式期且距上次扫描 >= 500ms
  afterShmEntry.lastScannedAtMs = Date.now() - 600;
  const beforeForceCheck = afterShmEntry.lastScannedAtMs;
  await engine.getConversationMetrics({ conversationId: convId, isStreaming: true });
  const afterForceEntry = engine.cache.get(dbPath);
  assert.ok(afterForceEntry.lastScannedAtMs > beforeForceCheck, '活跃流式期且 walSize > 0 超过阈值时必须执行一次防假命中重扫');
});

test('端到端实测：已打开 SQLite WAL 持续 INSERT 写入触发文件级 watcher 毫秒级推送最新上下文', async (t) => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const { ConversationMetricsEngine } = await import('../dist/hud/metrics-engine.js');
  const { ProtobufWriter } = await import('../dist/protobuf.js');
  const { closeSqliteReadPool } = await import('../dist/sqlite-read.js');

  const dir = await mkdtemp(join(tmpdir(), 'gb-hud-e2e-wal-'));
  let db;
  let bridge;
  t.after(async () => {
    bridge?.dispose();
    try { db?.close(); } catch {}
    await closeSqliteReadPool().catch(() => {});
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const convId = '33333333-4444-5555-6666-777777777777';
  const dbPath = join(dir, `${convId}.db`);
  db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER NOT NULL,
      status INTEGER NOT NULL,
      metadata BLOB,
      data BLOB
    );
    CREATE TABLE gen_metadata (
      idx INTEGER PRIMARY KEY,
      data BLOB
    );
  `);
  const mkMeta = (inTok, outTok) => ProtobufWriter.encodeLengthDelimited(9, Buffer.concat([
    ProtobufWriter.encodeVarintField(2, inTok),
    ProtobufWriter.encodeVarintField(3, outTok),
  ]));
  db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(1, 15, 3, mkMeta(10000, 500));

  const engine = new ConversationMetricsEngine({ conversationsDir: dir });
  bridge = new CdpHudBridge({ engine, pollIntervalMs: 10_000 });
  const pushed = [];
  await bridge.attachToTarget(
    'e2e-wal',
    {
      send: async () => ({}),
      evaluate: async (expr) => {
        const m = expr.match(/\)\((.*)\)$/);
        if (m) pushed.push({ at: performance.now(), data: JSON.parse(m[1]) });
        return true;
      },
    },
    () => 1
  );
  bridge.handleRawBindingPayload('e2e-wal', JSON.stringify({
    type: 'SESSION_ATTACHED',
    cascadeId: convId,
    paneSlotId: 'main',
    conversationId: convId,
    sessionRevision: 1,
    isStreaming: false,
    timestamp: Date.now(),
  }));
  await waitFor(
    () => pushed.at(-1)?.data?.context?.usedTokens === 10000,
    { timeoutMs: 3000, label: 'initial e2e WAL context push' },
  );
  assert.equal(pushed.at(-1)?.data?.context?.usedTokens, 10000);

  // 切入 10 秒空闲轮询态，验证持续向已打开的 .db-wal 追加 INSERT 仍毫秒级唤醒
  const pane = bridge.getActivePanes()[0];
  pane.lastActivityAt = Date.now() - 30_000;
  bridge.clearPollTimer();
  bridge.scheduleNextPoll(false);
  await new Promise(r => setTimeout(r, 30));

  const t0 = performance.now();
  db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(2, 15, 3, mkMeta(25000, 1200));
  const hit = await waitFor(
    () => pushed.find(x => x.data?.context?.usedTokens === 25000),
    { timeoutMs: 3000, intervalMs: 10, label: 'e2e WAL INSERT push' },
  );
  assert.ok(hit, '真实 SQLite WAL INSERT 必须在 10s 空闲轮询期内由文件 watcher 自动推送到 HUD');
  const latencyMs = hit.at - t0;
  assert.ok(latencyMs < 3000, `SQLite WAL 写入到 HUD 推送端到端延迟应远低于 10s 空闲轮询，实测 ${latencyMs.toFixed(1)}ms`);
});

test('Phase 1 HUD 降耗契约：softWake 保持指纹去重、真实 SQLite WalIndexHdr 免重扫与远端空闲摘要短路', async (t) => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const { ConversationMetricsEngine } = await import('../dist/hud/metrics-engine.js');
  const { ProtobufWriter } = await import('../dist/protobuf.js');
  const { closeSqliteReadPool } = await import('../dist/sqlite-read.js');

  // 1. softWake=true 唤醒若底层数据未变不得绕过 fingerprint 强推 CDP
  const convId = '44444444-5555-6666-7777-888888888888';
  const pushedSoft = [];
  const staticEngine = {
    getConversationMetrics: async (options) =>
      buildConversationHudMetrics({
        ...options,
        observedAt: 1_700_000_000_000,
        lastSuccessAt: 1_700_000_000_000,
        steps: [{ idx: 0, stepType: 15, status: 3, hasUsage: true, rawInputTokens: 2000, outputTokens: 100 }],
      }),
    clearCache() {},
  };
  const bridgeSoft = new CdpHudBridge({ engine: staticEngine, pollIntervalMs: 0 });
  try {
    await bridgeSoft.attachToTarget(
      'local-soft',
      {
        send: async () => ({}),
        evaluate: async (expr) => {
          const m = expr.match(/\)\((.*)\)$/);
          if (m) pushedSoft.push(JSON.parse(m[1]));
          return true;
        },
      },
      () => 1
    );
    bridgeSoft.handleRawBindingPayload('local-soft', JSON.stringify({
      type: 'SESSION_ATTACHED',
      cascadeId: convId,
      paneSlotId: 'main',
      conversationId: convId,
      sessionRevision: 1,
      isStreaming: false,
      timestamp: Date.now(),
    }));
    await waitFor(() => pushedSoft.length === 1, { timeoutMs: 2000, label: 'initial softWake push' });
    assert.equal(pushedSoft.length, 1);

    bridgeSoft.handleRawBindingPayload('local-soft', JSON.stringify({
      type: 'REQUEST_REFRESH',
      softWake: true,
      cascadeId: convId,
      paneSlotId: 'main',
      conversationId: convId,
      sessionRevision: 1,
      isStreaming: false,
      timestamp: Date.now(),
    }));
    await new Promise(r => setTimeout(r, 40));
    assert.equal(pushedSoft.length, 1, 'softWake=true 在指标指纹未变时不得强推重复 JSON');
  } finally {
    bridgeSoft.dispose();
  }

  // 2. 真实 SQLite WAL 数据库：-shm 48 字节 WalIndexHdr 未变时跳过 500ms 强制 Worker 重扫
  const dir = await mkdtemp(join(tmpdir(), 'gb-hud-walhdr-'));
  let db;
  t.after(async () => {
    try { db?.close(); } catch {}
    await closeSqliteReadPool().catch(() => {});
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const dbPath = join(dir, `${convId}.db`);
  db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status INTEGER NOT NULL, metadata BLOB, data BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
  `);
  const mkMeta = (inTok, outTok) => ProtobufWriter.encodeLengthDelimited(9, Buffer.concat([
    ProtobufWriter.encodeVarintField(2, inTok),
    ProtobufWriter.encodeVarintField(3, outTok),
  ]));
  db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(1, 15, 3, mkMeta(5000, 200));

  const engine = new ConversationMetricsEngine({ conversationsDir: dir });
  const m1 = await engine.getConversationMetrics({ conversationId: convId, isStreaming: true });
  assert.equal(m1.context.usedTokens, 5000);
  const entry1 = engine.cache.get(dbPath);
  assert.ok(entry1?.shmHeaderHex && entry1.shmHeaderHex.length === 96, '真实 SQLite WAL 应记录 48 字节 WalIndexHdr');
  const observedAt1 = entry1.observedAt;
  entry1.lastScannedAtMs = Date.now() - 800;

  // 零新写入：应命中 WalIndexHdr 短路，不触发 Worker 重扫（observedAt 保持不变）
  const m2 = await engine.getConversationMetrics({ conversationId: convId, isStreaming: true });
  assert.equal(m2.context.usedTokens, 5000);
  assert.equal(engine.cache.get(dbPath)?.observedAt, observedAt1, 'WalIndexHdr 未变时不得重复触发 Worker 全前缀扫描');

  // 写入新 WAL 帧：应立即感知变更并更新指标
  db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(2, 15, 3, mkMeta(9000, 300));
  const m3 = await engine.getConversationMetrics({ conversationId: convId, isStreaming: true });
  assert.equal(m3.context.usedTokens, 9000);

  // 3. 远端 SSH 空闲超时（>15s）且摘要未变时跳过 steps/gen/executor 3 次全量 RPC
  let remoteStepsCalls = 0;
  let remoteTrajCalls = 0;
  const remoteRpc = {
    getAllCascadeTrajectories: async () => {
      remoteTrajCalls++;
      return {
        ok: true,
        latencyMs: 1,
        data: [{ cascadeId: convId, stepCount: 1, lastModifiedTime: '2026-12-05T00:00:00Z', status: 'IDLE' }],
      };
    },
    getTrajectorySteps: async () => {
      remoteStepsCalls++;
      return { ok: true, complete: true, latencyMs: 1, data: [{ idx: 0, stepType: 15, status: 3, hasUsage: true, rawInputTokens: 3000, outputTokens: 100 }] };
    },
    getGeneratorMetadata: async () => ({ ok: true, complete: true, latencyMs: 1, data: [] }),
    getExecutorMetadata: async () => ({ ok: true, latencyMs: 1, data: null }),
  };
  let remoteCdpEvaluateCalls = 0;
  const bridgeRemote = new CdpHudBridge({ pollIntervalMs: 0 });
  try {
    await bridgeRemote.attachToTarget('remote-idle', {
      send: async () => ({}),
      evaluate: async () => {
        remoteCdpEvaluateCalls++;
        return true;
      },
    }, () => 1, 'GRAVITYBOX-hud-v1', {
      sourceKind: 'remote',
      remoteKey: 'rk-idle',
      hostLabel: 'host-idle',
      origin: 'https://idle.local',
      rpcClient: remoteRpc,
    });
    bridgeRemote.handleRawBindingPayload('remote-idle', JSON.stringify({
      type: 'SESSION_ATTACHED',
      cascadeId: convId,
      paneSlotId: 'main',
      conversationId: convId,
      sessionRevision: 1,
      isStreaming: false,
      timestamp: Date.now(),
    }));
    await waitFor(() => remoteStepsCalls >= 1 && remoteCdpEvaluateCalls >= 1, {
      timeoutMs: 3000,
      label: 'remote-idle initial steps push',
    });
    assert.equal(remoteStepsCalls, 1);
    const evalsBeforeIdlePoll = remoteCdpEvaluateCalls;

    const rPane = bridgeRemote.getActivePanes()[0];
    rPane.lastActivityAt = Date.now() - 30_000;
    await bridgeRemote.refreshPaneMetrics('remote-idle::main', false);
    assert.equal(remoteTrajCalls, 2, '空闲快速巡检仅请求摘要');
    assert.equal(remoteStepsCalls, 1, '远端摘要未变且处于空闲态时必须跳过全量 steps RPC');
    assert.equal(remoteCdpEvaluateCalls, evalsBeforeIdlePoll, '远端空闲无变更复用缓存指标，不得触发冗余 CDP 推送');
  } finally {
    bridgeRemote.dispose();
  }
});

test('SQLite WAL -shm 自刷新防死循环：零字节 WAL 或 WalIndexHdr 未变时 -shm mtime 变化不触发重扫', async (t) => {
  const { mkdtemp, writeFile, utimes, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const { ConversationMetricsEngine } = await import('../dist/hud/metrics-engine.js');
  const { closeSqliteReadPool } = await import('../dist/sqlite-read.js');

  const dir = await mkdtemp(join(tmpdir(), 'gb-hud-shm-loop-'));
  let dbB = null;
  t.after(async () => {
    try { dbB?.close(); } catch {}
    dbB = null;
    await closeSqliteReadPool().catch(() => {});
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // 场景 A：已完成 WAL 库（-wal 为 0 字节、-shm 存在），多次读取与 -shm mtime 变更均不应触发重复 Worker 扫描
  const convIdZeroWal = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const dbZeroWal = join(dir, `${convIdZeroWal}.db`);
  const dbA = new DatabaseSync(dbZeroWal);
  dbA.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status INTEGER NOT NULL, metadata BLOB, data BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    INSERT INTO steps (idx, step_type, status, metadata, data) VALUES (0, 2, 3, X'', X'');
  `);
  dbA.close();
  await writeFile(`${dbZeroWal}-wal`, Buffer.alloc(0));
  await writeFile(`${dbZeroWal}-shm`, Buffer.alloc(32768, 0));

  const engine = new ConversationMetricsEngine({ conversationsDir: dir });
  await engine.getConversationMetrics({ conversationId: convIdZeroWal, isStreaming: false });
  const entryA1 = engine.cache.get(dbZeroWal);
  assert.ok(entryA1, '首次读取应缓存零 WAL 库');
  const scannedAtA1 = entryA1.lastScannedAtMs;

  const futureSec = (Date.now() + 20_000) / 1000;
  await utimes(`${dbZeroWal}-shm`, futureSec, futureSec);
  await new Promise(r => setTimeout(r, 15));
  await engine.getConversationMetrics({ conversationId: convIdZeroWal, isStreaming: false });
  const entryA2 = engine.cache.get(dbZeroWal);
  assert.equal(entryA2?.lastScannedAtMs, scannedAtA1, 'walSize === 0 时仅 -shm mtime 变化不得触发重复扫描');

  // 场景 B：活跃 WAL 库（walSize > 0 且存在合法 48B WalIndexHdr），读者仅触碰 -shm mtime 但 WalIndexHdr 未变时跳过 Worker 扫描
  const convIdActiveWal = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
  const dbActiveWal = join(dir, `${convIdActiveWal}.db`);
  dbB = new DatabaseSync(dbActiveWal);
  dbB.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status INTEGER NOT NULL, metadata BLOB, data BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    INSERT INTO steps (idx, step_type, status, metadata, data) VALUES (0, 2, 3, X'', X'');
  `);
  await engine.getConversationMetrics({ conversationId: convIdActiveWal, isStreaming: false });
  const entryB1 = engine.cache.get(dbActiveWal);
  assert.ok(entryB1?.shmHeaderHex && entryB1.shmHeaderHex.length === 96, '真实 WAL 库应记录 48 字节 WalIndexHdr');
  const origStepsRef = entryB1.steps;

  await utimes(`${dbActiveWal}-shm`, futureSec + 5, futureSec + 5);
  await new Promise(r => setTimeout(r, 15));
  await engine.getConversationMetrics({ conversationId: convIdActiveWal, isStreaming: false });
  const entryB2 = engine.cache.get(dbActiveWal);
  assert.equal(entryB2?.steps, origStepsRef, 'WalIndexHdr 未变化时仅 -shm mtime 变动必须直接命中缓存、不触发 Worker 重扫');
});

test('P2-05: CdpHudBridge 排除带空格 SSH Host 并在驱逐后分配唯一递增脱敏索引', () => {
  const bridge = new CdpHudBridge({ sendInIsolatedWorld: async () => {} });
  const seen = new Set();
  for (let i = 0; i < 135; i++) {
    const idx = bridge.resolveRemoteMaskIndex({
      hostLabel: 'SSH Host',
      remoteKey: `rk-${i}`,
      origin: `http://127.0.0.1:${30000 + i}`,
    });
    assert.ok(!seen.has(idx), `索引 ${idx} 不得在驱逐后碰撞`);
    seen.add(idx);
  }
  assert.equal(seen.size, 135);
});

test('HudFsWatchController: 目录监听抛错或触发 error 时保留并继续挂载单文件监听（非 Windows）', async (t) => {
  if (process.platform === 'win32') {
    t.skip('仅在非 Windows 平台执行目录监听降级测试');
    return;
  }
  const { EventEmitter } = await import('node:events');
  const { HudFsWatchController } = await import('../dist/hud/hud-bridge-fs-watch.js');

  const convId = '11111111-2222-4333-8444-555555555555';
  const dir = '/tmp/fake-conversations';
  const createStubWatcher = (listener) => {
    const emitter = new EventEmitter();
    emitter.closed = false;
    emitter.close = () => {
      emitter.closed = true;
    };
    emitter.unref = () => emitter;
    emitter.trigger = (eventType, filename) => listener(eventType, filename);
    return emitter;
  };

  // 场景 1：目录 watch(dir) 同步抛错时，依然挂载单文件 watcher 并保持事件驱动活跃
  const matched1 = [];
  const fileWatchers1 = new Map();
  const ctrl1 = new HudFsWatchController({
    isDisposed: () => false,
    getBasePollIntervalMs: () => 2000,
    getConversationsDir: () => dir,
    listLocalPanes: () => [{ paneKey: 'local::main', conversationId: convId, childConversationIds: [] }],
    onMatchedLocalPanes: (keys) => matched1.push(...keys),
    watchImpl: (targetPath, listener) => {
      if (targetPath === dir) throw new Error('EMFILE dir watch');
      const stub = createStubWatcher(listener);
      fileWatchers1.set(targetPath, stub);
      return stub;
    },
  });
  ctrl1.sync();
  assert.equal(ctrl1.isActive(), true, '目录监听失败但单文件监听挂载成功时 isActive 应为 true');
  assert.equal(fileWatchers1.size, 2, '应继续挂载 .db 与 .db-wal 单文件 watcher');
  const walWatcher1 = [...fileWatchers1.entries()].find(([p]) => p.endsWith('.db-wal'))?.[1];
  walWatcher1.trigger('change', null);
  await waitFor(() => matched1.length >= 1, { timeoutMs: 3000, label: 'walWatcher1 debounce flush' });
  assert.deepEqual(matched1, ['local::main']);
  ctrl1.close();

  // 场景 2：目录 watcher 后续发出 error 事件时，仅关闭目录 watcher，不连带关闭已挂载的单文件 watcher
  const matched2 = [];
  let dirWatcher2 = null;
  const fileWatchers2 = new Map();
  const ctrl2 = new HudFsWatchController({
    isDisposed: () => false,
    getBasePollIntervalMs: () => 2000,
    getConversationsDir: () => dir,
    listLocalPanes: () => [{ paneKey: 'local::main', conversationId: convId, childConversationIds: [] }],
    onMatchedLocalPanes: (keys) => matched2.push(...keys),
    watchImpl: (targetPath, listener) => {
      const stub = createStubWatcher(listener);
      if (targetPath === dir) {
        dirWatcher2 = stub;
      } else {
        fileWatchers2.set(targetPath, stub);
      }
      return stub;
    },
  });
  ctrl2.sync();
  assert.ok(dirWatcher2 && !dirWatcher2.closed);
  assert.equal(fileWatchers2.size, 2);
  dirWatcher2.emit('error', new Error('dir watch reset'));
  assert.equal(dirWatcher2.closed, true, '失效的目录 watcher 应被关闭');
  assert.equal([...fileWatchers2.values()].every((w) => !w.closed), true, '单文件 watcher 不得被目录 error 连带关闭');
  assert.equal(ctrl2.isActive(), true);
  const walWatcher2 = [...fileWatchers2.entries()].find(([p]) => p.endsWith('.db-wal'))?.[1];
  walWatcher2.trigger('change', null);
  await waitFor(() => matched2.length >= 1, { timeoutMs: 3000, label: 'walWatcher2 debounce flush' });
  assert.deepEqual(matched2, ['local::main']);
  // 旧目录 watcher 若在 error/close 后晚到回调，不得影响状态
  dirWatcher2.trigger('rename', `${convId}.db`);
  // 当无目录 watcher 且 .db-wal 触发 rename 卸载时，isActive 应降回 false 以恢复快速轮询自愈
  walWatcher2.trigger('rename', null);
  assert.equal(ctrl2.isActive(), false, '目录 watcher 失效且文件 watcher 残缺时应退回快速轮询');
  ctrl2.close();
});

test('P-R2-6: linkGenerationsToConversationSteps indexed executionId fallback preserves exact alignment and order', async () => {
  const { linkGenerationsToConversationSteps } = await import('../dist/upstream/generation-step-linker.js');
  const buildFixture = (count) => {
    const baseSteps = [];
    const sortedGenerations = [];
    for (let i = 0; i < count; i++) {
      const execId = `exec-${i}`;
      baseSteps.push({
        idx: i * 2,
        stepType: 10,
        status: 3,
        executionId: execId,
        createdAtSeconds: 1_700_000_000 + i * 10,
        hasUsage: false,
        rawInputTokens: 0,
        outputTokens: 0,
        cachedReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        candidateTokens: 0,
      });
      baseSteps.push({
        idx: i * 2 + 1,
        stepType: 15,
        status: 3,
        executionId: execId,
        startTimeSeconds: 1_700_000_001 + i * 10,
        hasUsage: false,
        rawInputTokens: 0,
        outputTokens: 0,
        cachedReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        candidateTokens: 0,
      });
      sortedGenerations.push([
        i,
        {
          executionId: execId,
          stepIndices: [],
          model: 'gemini-3.1-pro',
          usage: {
            rawInputTokens: 100 + i,
            outputTokens: 20 + i,
            cachedReadTokens: 10,
            cacheWriteTokens: 0,
            reasoningTokens: 5,
            candidateTokens: 20 + i,
          },
        },
      ]);
    }
    return { baseSteps, sortedGenerations };
  };

  for (const mode of ['local', 'remote']) {
    const { baseSteps, sortedGenerations } = buildFixture(400);
    const result = linkGenerationsToConversationSteps({
      baseSteps,
      sortedGenerations,
      mode,
      summaryLastModifiedSeconds: 1_700_099_999,
    });
    assert.equal(result.unmatchedUsageGenerations.length, 0);
    assert.equal(result.genMetadata?.executionId, 'exec-399');
    const lastStep15 = baseSteps[baseSteps.length - 1];
    assert.equal(lastStep15.hasUsage, true);
    assert.equal(lastStep15.rawInputTokens, 499);
    assert.equal(lastStep15.outputTokens, 419);
    if (mode === 'remote') {
      assert.equal(sortedGenerations[0][1].startedAtSeconds, 1_700_000_000);
    }
  }
});

{
function varint(value) {
  let remaining = BigInt(value);
  const bytes = [];
  do {
    const byte = Number(remaining & 127n);
    remaining >>= 7n;
    bytes.push(byte | (remaining ? 128 : 0));
  } while (remaining);
  return bytes;
}
const scalar = (field, value) => [...varint(field * 8), ...varint(value)];
const message = (field, bytes) => [...varint(field * 8 + 2), ...varint(bytes.length), ...bytes];
const string = (field, value) => message(field, Buffer.from(value));
function seconds(field, value) {
  const whole = Math.floor(value);
  return message(field, [...scalar(1, whole), ...scalar(2, Math.round((value - whole) * 1e9))]);
}

const openDbsByTest = new WeakMap();
function trackDb(t, db) {
  let list = openDbsByTest.get(t);
  if (!list) { list = []; openDbsByTest.set(t, list); }
  list.push(db);
  return db;
}
function closeTrackedDbs(t) {
  const list = openDbsByTest.get(t);
  if (!list) return;
  for (const db of list.splice(0)) { try { db.close(); } catch {} }
}

function createConvDb(t, dir, id, parentId) {
  const dbPath = path.join(dir, `${id}.db`);
  const db = trackDb(t, new DatabaseSync(dbPath));
  t.after(() => {
    try {
      db.close();
    } catch {}
  });
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER NOT NULL,
      status INTEGER NOT NULL,
      metadata BLOB,
      render_info BLOB,
      step_payload BLOB
    );
    CREATE TABLE gen_metadata (
      idx INTEGER PRIMARY KEY,
      data BLOB,
      size INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE trajectory_meta (
      trajectory_id TEXT PRIMARY KEY,
      cascade_id TEXT,
      trajectory_type INTEGER
    );
    CREATE TABLE trajectory_metadata_blob (
      id TEXT PRIMARY KEY,
      data BLOB
    );
  `);
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, ?)').run(id, id, 0);
  if (parentId) {
    const parentBlob = Buffer.from([...string(5, parentId), ...string(6, parentId)]);
    db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', parentBlob);
  }
  return { db, dbPath };
}

test('OPT-01: 子智能体分栏在步间 status=3 空档期借助 conversation_summaries.db RUNNING 保持 HUD 流式计时与父会话活跃计数', async (t) => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-opt01-'));
  t.after(() => { closeTrackedDbs(t); fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); });
  const convDir = path.join(baseDir, 'conversations');
  fs.mkdirSync(convDir, { recursive: true });

  const mainId = '11111111-aaaa-4111-8111-111111111111';
  const childId = '22222222-bbbb-4222-8222-222222222222';

  const summariesDb = trackDb(t, new DatabaseSync(path.join(baseDir, 'conversation_summaries.db')));
  summariesDb.exec(`
    CREATE TABLE conversation_parents (child_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL);
    CREATE TABLE conversation_summaries (id TEXT PRIMARY KEY, status TEXT, updated_at INTEGER);
  `);
  summariesDb.prepare('INSERT INTO conversation_parents VALUES (?, ?)').run(childId, mainId);
  summariesDb
    .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)')
    .run(childId, 'CASCADE_RUN_STATUS_RUNNING', 3000);

  const nowSec = Math.floor(Date.now() / 1000);
  const { db: mainDb } = createConvDb(t, convDir, mainId);
  mainDb.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (0, 14, 3, ?)').run(
    Buffer.from(seconds(1, nowSec - 20))
  );
  mainDb.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (1, 132, 3, ?)').run(
    Buffer.from([
      ...seconds(1, nowSec - 19),
      ...message(4, [...string(2, 'invoke_subagent'), ...string(3, JSON.stringify({ id: childId }))]),
      ...seconds(8, nowSec - 18),
    ])
  );

  // 子智能体前序步骤均为 status=3（正处于下一步落库前的步间过渡窗），且无 step_type=2 终结符
  const { db: childDb, dbPath: childDbPath } = createConvDb(t, convDir, childId, mainId);
  childDb.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (0, 14, 3, ?)').run(
    Buffer.from(seconds(1, nowSec - 18))
  );
  childDb.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (1, 15, 3, ?)').run(
    Buffer.from([...seconds(1, nowSec - 17), ...seconds(7, nowSec - 12)])
  );

  const engine = new ConversationMetricsEngine({ conversationsDir: convDir });

  // 1) 父会话即使前端 DOM isSubagentRunning=false，也能从 summaries RUNNING 识别 1 个活跃子代理
  const parentMetrics = await engine.getConversationMetrics({
    conversationId: mainId,
    isStreaming: false,
    isSubagentRunning: false,
  });
  assert.equal(parentMetrics.isSubagentRunning, true);
  assert.equal(parentMetrics.runningSubagentCount, 1);

  // 2) 子智能体独立分栏无停止按钮 (isStreaming=false) 时，借助 summaries selfRunning 保持流式计时不断流
  const subpaneMetrics = await engine.getConversationMetrics({
    conversationId: childId,
    isStreaming: false,
    isSubagentRunning: false,
  });
  assert.equal(subpaneMetrics.session.isSubagentTrajectory, true);
  assert.equal(subpaneMetrics.isStreaming, true);
  assert.equal(subpaneMetrics.session.currentTurnDurationSeconds >= 15, true);

  // 3) P1-17: 超过 60 分钟仍在运行的子智能体不被 recency 阈值截断；INTERRUPTED(12) 或 DONE(stepType=2) 立即停表
  const oldDate = new Date(Date.now() - 75 * 60 * 1000);
  childDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  fs.utimesSync(childDbPath, oldDate, oldDate);
  if (fs.existsSync(`${childDbPath}-wal`)) fs.utimesSync(`${childDbPath}-wal`, oldDate, oldDate);
  const staleMtimeEngine = new ConversationMetricsEngine({ conversationsDir: convDir });
  const longRunningSub = await staleMtimeEngine.getConversationMetrics({
    conversationId: childId,
    isStreaming: false,
    isSubagentRunning: false,
  });
  assert.equal(longRunningSub.isStreaming, true, '超过 60 分钟且 summaries 为 RUNNING 的子智能体仍保持运行态');

  const parentWithOldRunningChild = await staleMtimeEngine.getConversationMetrics({
    conversationId: mainId,
    isStreaming: false,
    isSubagentRunning: false,
  });
  assert.equal(parentWithOldRunningChild.runningSubagentCount, 1, '父会话也应保留超过 60 分钟但仍 RUNNING 的子智能体计数');

  // 注入 INTERRUPTED(12) 末步 -> 立即停表
  childDb.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (2, 15, 12, ?)').run(
    Buffer.from([...seconds(1, nowSec - 10), ...seconds(7, nowSec - 5)])
  );
  const interruptedSub = await staleMtimeEngine.getConversationMetrics({
    conversationId: childId,
    isStreaming: false,
    isSubagentRunning: false,
  });
  assert.equal(interruptedSub.isStreaming, false, '子智能体出现 INTERRUPTED=12 末步后必须立即停止流式计时');
});

test('OPT-02 & OPT-05: 多步轮次末步无结束时间中止保留 turnAbortedMissingEnd 高水位，且透明步骤不阻断 awaitingFirstTurnStep', () => {
  // OPT-02: 前序步已完成 5s，末步运行 40s 后被中止 (status=4) 且缺失结束时间戳
  const abortedMissingEnd = buildConversationHudMetrics({
    conversationId: 'conv-opt02',
    isStreaming: false,
    steps: [
      { idx: 0, stepType: 14, status: 3, createdAtSeconds: 1000, completedAtSeconds: 1000, hasUsage: false },
      { idx: 1, stepType: 15, status: 3, startTimeSeconds: 1000, endTimeSeconds: 1005, hasUsage: false },
      { idx: 2, stepType: 15, status: 4, startTimeSeconds: 1006, endTimeSeconds: null, hasUsage: false },
    ],
  });
  assert.equal(abortedMissingEnd.session.turnAborted, true);
  assert.equal(abortedMissingEnd.session.turnAbortedMissingEnd, true);
  assert.equal(abortedMissingEnd.session.currentTurnDurationSeconds, 5);

  // 验证 HudInstance 在 turnAbortedMissingEnd=true 时保留前端 45s 实时高水位不回退到 5s
  const inst = new HudInstance('pane-opt02', { languageMode: 'en' });
  inst.turnHighWaterMark = { convId: 'conv-opt02', turns: 1, seconds: 45, hasSubagent: false };
  inst.currentConvId = 'conv-opt02';
  // 仅调用高水位状态对齐逻辑（无需挂载真实 DOM）
  inst.shadow = {
    querySelector: () => ({
      textContent: '',
      setAttribute() {},
      removeAttribute() {},
      style: {},
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    }),
    querySelectorAll: () => [],
  };
  inst.containerEl = {
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {},
    removeAttribute() {},
    style: {},
  };
  inst.updateMetrics(abortedMissingEnd);
  assert.equal(inst.turnHighWaterMark?.seconds, 45);
  inst.dispose();

  // OPT-05: USER_INPUT (14) 后紧跟 EPHEMERAL_MESSAGE (81) / CONVERSATION_HISTORY (98) 透明步骤时，awaitingFirstTurnStep 仍为 true
  const withTransparentSteps = buildConversationHudMetrics({
    conversationId: 'conv-opt05',
    isStreaming: true,
    activityPhase: 'generating',
    steps: [
      { idx: 0, stepType: 14, status: 3, createdAtSeconds: 1000, completedAtSeconds: 1000, hasUsage: false },
      { idx: 1, stepType: 15, status: 3, startTimeSeconds: 1001, endTimeSeconds: 1015, hasUsage: false },
      { idx: 2, stepType: 14, status: 3, createdAtSeconds: 2000, completedAtSeconds: 2000, hasUsage: false },
      { idx: 3, stepType: 81, status: 3, createdAtSeconds: 2000, completedAtSeconds: 2000, hasUsage: false },
      { idx: 4, stepType: 98, status: 3, createdAtSeconds: 2000, completedAtSeconds: 2000, hasUsage: false },
    ],
  });
  assert.equal(withTransparentSteps.session.awaitingFirstTurnStep, true);
});

test('OPT-06: CdpHudBridge 在收到 SESSION_ATTACHED / REQUEST_REFRESH 或重连 attachToTarget 时重置指纹以强制补发快照', async () => {
  const sent = [];
  const bridge = new CdpHudBridge({
    pollIntervalMs: 0,
    engine: {
      getConversationMetrics: async (options) =>
        buildConversationHudMetrics({
          ...options,
          observedAt: 1_700_000_000_000,
          steps: [
            { idx: 0, stepType: 14, status: 3, createdAtSeconds: 100, completedAtSeconds: 100, hasUsage: false },
          ],
        }),
      clearCache() {},
    },
  });

  const cdpClient = {
    send: async () => ({}),
    evaluate: async (expr) => {
      sent.push(expr);
      return true;
    },
  };

  try {
    await bridge.attachToTarget('t-opt06', cdpClient, () => 1);
    const basePayload = {
      cascadeId: 'pane-opt06',
      paneSlotId: 'main',
      conversationId: 'conv-opt06',
      sessionRevision: 1,
      isStreaming: false,
      activityPhase: 'idle',
    };

    bridge.handleRawBindingPayload(
      't-opt06',
      JSON.stringify({ ...basePayload, type: 'SESSION_ATTACHED', timestamp: 1 })
    );
    await new Promise((r) => setImmediate(r));
    assert.equal(sent.length, 1);

    // 常规轮询在指标未变化时保持幂等不重发
    await bridge.pollActiveSessions(true);
    assert.equal(sent.length, 1);

    // 前端 HUD 重建后再次发送同 conversationId 的 SESSION_ATTACHED，必须突破指纹缓存重新下发
    bridge.handleRawBindingPayload(
      't-opt06',
      JSON.stringify({ ...basePayload, type: 'SESSION_ATTACHED', timestamp: 2 })
    );
    await new Promise((r) => setImmediate(r));
    assert.equal(sent.length, 2);

    // REQUEST_REFRESH 同样必须强制补发最新快照
    bridge.handleRawBindingPayload(
      't-opt06',
      JSON.stringify({ ...basePayload, type: 'REQUEST_REFRESH', timestamp: 3 })
    );
    await new Promise((r) => setImmediate(r));
    assert.equal(sent.length, 3);
  } finally {
    bridge.dispose();
  }
});
}

{
  const rm = remGateRm;
function registerDirCleanup(t, dir) {
 const closables = [];
 t.after(async () => {
  await Promise.allSettled(closables.splice(0).map(item => (
   typeof item?.shutdown === 'function' ? item.shutdown(5000) : typeof item?.close === 'function' ? item.close(5000) : Promise.resolve()
  )));
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
 });
 return (item) => { closables.push(item); return item; };
}

test('F11: old attach and detach events cannot replace or remove a newer physical slot',async()=>{
 const bridge=new CdpHudBridge({pollIntervalMs:0,engine:{getConversationMetrics:async options=>({...options}),clearCache(){}}});
 const event=(conversationId,sessionRevision,type='SESSION_ATTACHED')=>bridge.handleRawBindingPayload('target',JSON.stringify({type,conversationId,sessionRevision,paneSlotId:'slot'}));
 event('new',10);event('old',9);assert.equal(bridge.getActivePanes()[0].conversationId,'new');event('old',9,'SESSION_DETACHED');assert.equal(bridge.getActivePanes().length,1);event('new',10,'SESSION_DETACHED');assert.equal(bridge.getActivePanes().length,0);bridge.dispose();
});

test('P0-Batch1: 单账号下钻时请求明细保持严格时间倒序且 HUD 增量追加与上下文压缩结果精确一致',async t=>{
 const {mkdtemp,mkdir,utimes}=await import('node:fs/promises');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const {DatabaseSync}=await import('node:sqlite');
 const {UsageStatsManager}=await import('../dist/usage.js');
 const {ProtobufWriter:W}=await import('../dist/protobuf.js');
 const {ConversationMetricsEngine}=await import('../dist/hud.js');
 const dir=await mkdtemp(join(tmpdir(),'gb-p0-batch1-'));
 const track=registerDirCleanup(t,dir);

 // 1) 验证按具体账号筛选 getUsageSummary 后，getUsageEvents 依然严格按时间戳倒序返回
 const convDir=join(dir,'antigravity','conversations');
 await mkdir(convDir,{recursive:true});
 const realDateNow=Date.now;
 const anchorBaseMs=new Date(2026,5,15,12,0,0,0).getTime();
 const realStartMs=realDateNow();
 Date.now=()=>anchorBaseMs+(realDateNow()-realStartMs);
 t.after(()=>{Date.now=realDateNow;});
 const nowSec=Math.floor(Date.now()/1000);
 const makeUsageGen=(model,input,tsSec)=>W.encodeLengthDelimited(1,Buffer.concat([
  W.encodeString(19,model),
  W.encodeLengthDelimited(4,Buffer.concat([W.encodeVarintField(2,input),W.encodeVarintField(3,10)])),
  W.encodeLengthDelimited(9,W.encodeLengthDelimited(4,W.encodeVarintField(1,tsSec))),
 ]));
 const dbOlder=join(convDir,'older.db'),dbNewer=join(convDir,'newer.db');
 for(const [p,ts,inp] of [[dbOlder,nowSec-300,100],[dbNewer,nowSec-60,200]]){
  const db=new DatabaseSync(p);
  db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB);');
  db.prepare('INSERT INTO gen_metadata VALUES(0,?)').run(makeUsageGen('gemini-3.8-flash',inp,ts));
  db.close();
 }
 // 故意让较旧事件的数据库拥有更新的文件 mtime，模拟扫描发现顺序与真实事件时间相反
 const futureDate=new Date(Date.now()+5000);
 await utimes(dbOlder,futureDate,futureDate);

 const usageMgr=track(new UsageStatsManager({geminiDir:dir,stateDir:dir}));
 usageMgr.setKnownAccounts([{id:'acc-1',email:'one@example.com',name:'One'}]);
 // 将观察起点设为事件之前，使两条事件均归属到 acc-1
 usageMgr.setCurrentAccountContext({id:'acc-1',email:'one@example.com'});
 (usageMgr).accountContextObservedAtSec=nowSec-600;

 const filteredSummary=await usageMgr.getUsageSummary(true,'acc-1');
 const page=await usageMgr.getUsageEvents('today','',0,20,filteredSummary.snapshot_id,false,false,'acc-1');
 assert.equal(page.rows.length,2);
 assert.ok(page.rows[0].timestamp_seconds>page.rows[1].timestamp_seconds,'单账号筛选快照下的请求明细必须按时间戳倒序排列');

 // 2) 验证 HUD SQLite 增量前缀复用、gen_metadata 增量推进及压缩状态变更自动回退全扫
 const hudDbPath=join(convDir,'hud-inc.db');
 const hudDb=new DatabaseSync(hudDbPath);
 hudDb.exec('PRAGMA journal_mode=WAL; CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,status INTEGER,metadata BLOB); CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB);');
 const stepBlob=(s,e,inp,out)=>Buffer.concat([
  W.encodeLengthDelimited(1,W.encodeVarintField(1,s)),
  W.encodeLengthDelimited(7,W.encodeVarintField(1,e)),
  W.encodeLengthDelimited(9,Buffer.concat([W.encodeVarintField(2,inp),W.encodeVarintField(3,out)])),
  W.encodeString(12,'exec-1'),
 ]);
 const genBlob=(stepIdx,inp,out,ttftSec,streamSec)=>Buffer.concat([
  W.encodeLengthDelimited(1,Buffer.concat([
   W.encodeLengthDelimited(4,Buffer.concat([W.encodeVarintField(2,inp),W.encodeVarintField(3,out)])),
   W.encodeLengthDelimited(11,W.encodeVarintField(1,ttftSec)),
   W.encodeLengthDelimited(12,W.encodeVarintField(1,streamSec)),
   W.encodeString(19,'gemini-3.8-flash'),
  ])),
  W.encodeVarintField(2,stepIdx),
  W.encodeString(4,'exec-1'),
 ]);
 for(let i=0;i<6;i++){
  hudDb.prepare('INSERT INTO steps VALUES(?,15,3,?)').run(i,stepBlob(100+i*10,105+i*10,100,50));
  hudDb.prepare('INSERT INTO gen_metadata VALUES(?,?)').run(i,genBlob(i,100,50,1,3));
 }
 const hudEngine=new ConversationMetricsEngine({conversationsDir:convDir});
 const mInitial=await hudEngine.getConversationMetrics({conversationId:'hud-inc'});
 assert.equal(mInitial.tokens.totalTokens,6*150);
 assert.equal(mInitial.session.modelDurationSeconds,6*4);

 // 追加第 6、7 步（命中增量前缀复用路径）
 for(let i=6;i<8;i++){
  hudDb.prepare('INSERT INTO steps VALUES(?,15,3,?)').run(i,stepBlob(100+i*10,105+i*10,200,80));
  hudDb.prepare('INSERT INTO gen_metadata VALUES(?,?)').run(i,genBlob(i,200,80,1,4));
 }
 const mAppended=await hudEngine.getConversationMetrics({conversationId:'hud-inc'});
 assert.equal(mAppended.tokens.totalTokens,6*150+2*280);
 assert.equal(mAppended.session.modelDurationSeconds,6*4+2*5);

 // 模拟前缀步骤发生上下文压缩归档 (status: 3 -> 5) 并插入 CHECKPOINT 步 (step_type=23)
 hudDb.prepare('UPDATE steps SET status=5 WHERE idx<4').run();
 hudDb.prepare('INSERT INTO steps VALUES(8,23,3,NULL)').run();
 const mCompacted=await hudEngine.getConversationMetrics({conversationId:'hud-inc'});
 assert.equal(mCompacted.session.compactionCount,1);
 assert.equal(mCompacted.tokens.totalTokens,6*150+2*280);
 hudDb.close();
});

test('Release-1.1.1-Final-Audit: P0→P1→P2 全量审计修复项端到端回归核验',async t=>{
 const {mkdtemp,mkdir}=await import('node:fs/promises');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const {DatabaseSync}=await import('node:sqlite');
 const {UsageStatsManager,resolveDatabaseModelFullName}=await import('../dist/usage.js');
 const {AccountsManager}=await import('../dist/accounts.js');
 const {classifyFamily,normalizeLiveModels}=await import('../dist/quota.js');
 const {DEFAULT_API_PRICES,calculateEstimatedUsd,matchPricingKeys,resolvePricingForTimestamp}=await import('../dist/pricing.js');
 const {registerRemoteModelMetadata,FEED_MODEL_KEYS}=await import('../dist/model-catalog.js');
 const {ProtobufWriter:W}=await import('../dist/protobuf.js');
 const {ConversationMetricsEngine,buildConversationHudMetrics,resolveModelCapacity}=await import('../dist/hud.js');
 const dir=await mkdtemp(join(tmpdir(),'gb-final-audit-'));
 const track=registerDirCleanup(t,dir);

 // 1) P1-1 & P1-3: 公开价格源覆盖 18 款活跃商业模型、远端动态别名/容量注册与长上下文阶梯计费
 assert.ok(FEED_MODEL_KEYS.length>=18,'公开价格源应覆盖全部主流活跃商业模型');
 assert.equal(resolvePricingForTimestamp(DEFAULT_API_PRICES['gemini-4-carbon-trial'],Math.floor(Date.parse('2026-11-30T23:59:59Z')/1000))?.input,2);
 assert.equal(resolvePricingForTimestamp(DEFAULT_API_PRICES['gemini-4-carbon-trial'],Math.floor(Date.parse('2026-12-01T00:00:00Z')/1000))?.input,4);
 const g31=DEFAULT_API_PRICES['gemini-3.1-pro'];
 assert.equal(calculateEstimatedUsd(200_000,0,0,g31),0.4);
 assert.equal(calculateEstimatedUsd(250_000,0,0,g31),1.0,'Gemini 3.1 Pro >200k 上下文应自动切换至 $4/1M 阶梯费率');

 registerRemoteModelMetadata({
  aliases:{'MODEL_PLACEHOLDER_M699':'gemini-4-xenon-test','__proto__':'evil'},
  models:{'gemini-4-xenon-test':{displayName:'Gemini 4 Xenon',capacityTokens:256_000},'bad-cap':{capacityTokens:99_999_999}},
 });
 assert.equal(matchPricingKeys('MODEL_PLACEHOLDER_M699',['gemini-4-xenon-test']),'gemini-4-xenon-test');
 assert.equal(resolveDatabaseModelFullName('MODEL_PLACEHOLDER_M699',null),'gemini-4-xenon-test');
 const xenonCap=resolveModelCapacity('MODEL_PLACEHOLDER_M699');
 assert.equal(xenonCap.modelId,'gemini-4-xenon-test');
 assert.equal(xenonCap.displayName,'Gemini 4 Xenon');
 assert.equal(xenonCap.capacityTokens,256_000);
 assert.equal(xenonCap.isFallback,false);
 assert.equal(resolveModelCapacity('bad-cap').isFallback,true,'越界容量必须被安全过滤');

 // 2) P1-2: 此前未落锁的未定价历史事件在获取新价格后由 autoHealUnpricedHistory 自动补齐并刷新快照
 const convDir=join(dir,'antigravity','conversations');
 await mkdir(convDir,{recursive:true});
 const nowSec=Math.floor(Date.now()/1000)-30;
 const healDb=new DatabaseSync(join(convDir,'heal-unlocked.db'));
 healDb.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB);');
 healDb.prepare('INSERT INTO gen_metadata VALUES(0,?)').run(W.encodeLengthDelimited(1,Buffer.concat([
  W.encodeString(19,'future-official-model-v9'),
  W.encodeLengthDelimited(4,Buffer.concat([W.encodeVarintField(2,1_000_000),W.encodeVarintField(3,0)])),
  W.encodeLengthDelimited(9,W.encodeLengthDelimited(4,W.encodeVarintField(1,nowSec))),
 ])));
 healDb.close();
 const healState=join(dir,'heal-state');
 const healMgr=track(new UsageStatsManager({geminiDir:dir,stateDir:healState}));
 const beforeHeal=await healMgr.getUsageSummary(true);
 assert.equal(beforeHeal.all_time.estimated_usd,0);
 assert.equal(beforeHeal.all_time.unpriced_models,1);
 await healMgr.savePricingTable({'future-official-model-v9':{model:'future-official-model-v9',input:3.5,output:14,cached:0.35}});
 const healedCount=await healMgr.autoHealUnpricedHistory();
 assert.equal(healedCount,1,'未落锁历史未定价事件在新价格到达后必须被自愈落锁');
 const afterHeal=await healMgr.getUsageSummary(false);
 assert.equal(afterHeal.all_time.estimated_usd,3.5);
 assert.equal(afterHeal.all_time.unpriced_models,0);

 // 3) P0-3 & P1-5: 六档套餐权重 (TEAM > PRO > PLUS > 待确认) 与推理模型归属及实时窗口字段透传
 assert.equal(classifyFamily({modelId:'o3-mini'}),'claude');
 assert.equal(classifyFamily({modelId:'o4-mini'}),'claude');
 const liveNormalized=normalizeLiveModels([{modelId:'claude-sonnet-5-5',maxTokens:200_000,maxOutputTokens:16_384,quotaInfo:{remainingFraction:0.8}}],nowSec);
 assert.equal(liveNormalized[0].max_tokens,200_000);
 assert.equal(liveNormalized[0].max_output_tokens,16_384);

 const tierMgr=new AccountsManager(join(dir,'tier-state'));
 const mkQ=(rem,tier)=>({...tierMgr.fuseQuota(
  {models:{'gemini-3.8-flash':{quotaInfo:{remainingFraction:rem}}}},
  {groups:[{displayName:'Gemini Models',buckets:[{window:'5h',remainingFraction:rem}]}]}
 ),subscription_tier:tier});
 const aTeam=await tierMgr.upsertAccount({email:'team@example.invalid',refreshToken:'rt-t',accessToken:'at-t',expiresIn:3600});
 const aPro=await tierMgr.upsertAccount({email:'pro@example.invalid',refreshToken:'rt-p',accessToken:'at-p',expiresIn:3600});
 const aPlus=await tierMgr.upsertAccount({email:'plus@example.invalid',refreshToken:'rt-pl',accessToken:'at-pl',expiresIn:3600});
 const aCur=await tierMgr.upsertAccount({email:'cur@example.invalid',refreshToken:'rt-c',accessToken:'at-c',expiresIn:3600});
 aTeam.quota=mkQ(0.7,'TEAM');aPro.quota=mkQ(0.9,'PRO');aPlus.quota=mkQ(0.95,'PLUS');aCur.quota=mkQ(0.05,'PRO');
 await tierMgr.saveAccount(aTeam);await tierMgr.saveAccount(aPro);await tierMgr.saveAccount(aPlus);await tierMgr.saveAccount(aCur);
 const bestTeam=await tierMgr.selectBestAccount(
  {enabled:true,strategy:'priority',reserve_percentage:20,candidate_min_percentage:30,monitored_model:'gemini',candidate_account_ids:[aPlus.id,aPro.id,aTeam.id]},
  {currentId:aCur.id,currentEmail:aCur.email,currentQuota:aCur.quota}
 );
 assert.equal(bestTeam.bestCandidate?.id,aTeam.id,'TEAM 套餐权重应高于 PRO 与 PLUS');

 // 4) P0-4, P0-5 & P1-4: 子智能体轨迹标记、轮初等待落盘状态与 2.5s 内并发多子代理即刻嗅探 + 计费继承
 const subMetrics=buildConversationHudMetrics({
  conversationId:'sub-traj',
  isSubagentTrajectory:true,
  steps:[{idx:0,stepType:15,status:3,hasUsage:true,startTimeSeconds:nowSec,endTimeSeconds:nowSec+2,rawInputTokens:1000,outputTokens:100}],
 });
 assert.equal(subMetrics.session.isSubagentTrajectory,true);
 assert.equal(subMetrics.session.turns,0);

 const turn2Boot=buildConversationHudMetrics({
  conversationId:'turn2-boot',
  isStreaming:true,
  steps:[
   {idx:0,stepType:14,status:3,startTimeSeconds:nowSec-20,endTimeSeconds:nowSec-20},
   {idx:1,stepType:15,status:3,hasUsage:true,startTimeSeconds:nowSec-19,endTimeSeconds:nowSec-15,rawInputTokens:1000,outputTokens:100},
   {idx:2,stepType:14,status:3,startTimeSeconds:nowSec-1,endTimeSeconds:nowSec-1},
  ],
 });
 assert.equal(turn2Boot.session.awaitingFirstTurnStep,true);

 const multiConvDir=join(dir,'multi-sub-convs');
 await mkdir(multiConvDir,{recursive:true});
 const parentId='11111111-1111-4111-8111-111111111111';
 const child1Id='22222222-2222-4222-8222-222222222222';
 const child2Id='33333333-3333-4333-8333-333333333333';
 const parentDb=new DatabaseSync(join(multiConvDir,`${parentId}.db`));
 parentDb.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,status INTEGER,metadata BLOB); CREATE TABLE trajectory_meta(trajectory_id TEXT);');
 parentDb.prepare('INSERT INTO trajectory_meta VALUES(?)').run(parentId);
 parentDb.prepare('INSERT INTO steps VALUES(0,14,3,?)').run(W.encodeLengthDelimited(1,W.encodeVarintField(1,nowSec)));
 parentDb.prepare('INSERT INTO steps VALUES(1,127,1,?)').run(W.encodeLengthDelimited(1,W.encodeVarintField(1,nowSec+1)));
 parentDb.close();

 const makeChildDb=(cid)=>{
  const cdb=new DatabaseSync(join(multiConvDir,`${cid}.db`));
  cdb.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,status INTEGER,metadata BLOB); CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB); CREATE TABLE trajectory_meta(trajectory_id TEXT); CREATE TABLE trajectory_metadata_blob(id TEXT PRIMARY KEY,data BLOB);');
  cdb.prepare('INSERT INTO trajectory_meta VALUES(?)').run(cid);
  cdb.prepare('INSERT INTO trajectory_metadata_blob VALUES(?,?)').run('meta',W.encodeString(5,parentId));
  cdb.prepare('INSERT INTO steps VALUES(0,15,1,?)').run(Buffer.concat([
   W.encodeLengthDelimited(1,W.encodeVarintField(1,nowSec+1)),
   W.encodeLengthDelimited(9,Buffer.concat([W.encodeVarintField(2,1_000_000),W.encodeVarintField(3,0)])),
  ]));
  cdb.prepare('INSERT INTO gen_metadata VALUES(0,?)').run(W.encodeLengthDelimited(1,W.encodeString(19,'gemini-3.8-pro')));
  cdb.close();
 };
 makeChildDb(child1Id);
 const engine=new ConversationMetricsEngine({conversationsDir:multiConvDir});
 const mSub1=await engine.getConversationMetrics({conversationId:parentId,isSubagentRunning:true});
 assert.equal(mSub1.session.subagentCount,1);
 assert.equal(mSub1.tokens.estimatedCostUsd,4.0,'子智能体未内嵌 step ModelInfo 时应从 child genMetadata 继承模型单价');

 // 2.5s 缓存窗口内立即创建第 2 个并发子代理 .db，目录 mtime 变化必须立即触发重扫而非盲等 2.5s
 makeChildDb(child2Id);
 const mSub2=await engine.getConversationMetrics({conversationId:parentId,isSubagentRunning:true});
 assert.equal(mSub2.session.subagentCount,2,'2.5s 窗口内新增第 2 个子代理库必须被即刻嗅探纳入');
 assert.equal(mSub2.tokens.estimatedCostUsd,8.0);
});
}
