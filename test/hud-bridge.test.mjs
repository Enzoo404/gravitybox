import test from 'node:test';
import assert from 'node:assert/strict';
import { CdpHudBridge, buildConversationHudMetrics } from '../dist/hud.js';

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
  await new Promise((r) => setTimeout(r, 30));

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
  await new Promise(r => setTimeout(r, 40));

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
  await new Promise(r => setTimeout(r, 30));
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
  t.after(() => rm(dir, { recursive: true, force: true }));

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
    await new Promise(r => setTimeout(r, 60));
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
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline && pushed.at(-1)?.tokens?.totalTokens !== 2100) {
      await new Promise(r => setTimeout(r, 15));
    }
    const elapsedMs = Date.now() - t0;
    assert.equal(pushed.at(-1)?.tokens?.totalTokens, 2100, '活跃会话 .db-wal 变更必须由 fs.watch 立即推送最新指标');
    assert.ok(elapsedMs < 800, `fs.watch 事件驱动唤醒应远快于 10s 轮询周期，实际耗时 ${elapsedMs}ms`);
  } finally {
    bridge.dispose();
  }
  assert.equal(bridge.isConversationsWatcherActive(), false, 'dispose 后必须释放 conversationsWatcher');

  // 本机 inFlight 期间到达的新非强制刷新必须排队补跑，绝不丢弃最新状态
  let releaseFirst;
  let seq = 0;
  const pushedPending = [];
  const inFlightEngine = {
    getConversationMetrics: async (options) => {
      seq += 1;
      const cur = seq;
      if (cur === 1) {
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
    await new Promise(r => setTimeout(r, 20));
    // 第 1 次读取进行中时，模拟 fs.watch 事件（queueIfInFlight: true）触发补刷
    await bridgePending.refreshPaneMetrics('local-p::slot-p', false, { queueIfInFlight: true });
    releaseFirst();
    const waitEnd = Date.now() + 500;
    while (Date.now() < waitEnd && seq < 2) {
      await new Promise(r => setTimeout(r, 15));
    }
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
    await rm(dir, { recursive: true, force: true });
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
  const firstScannedAt = firstEntry.lastScannedAtMs;

  // 1. 仅变更 -shm 的 mtime，即使 .db 与 -wal 不变，也必须失效缓存触发重扫
  const futureSec = (Date.now() + 10_000) / 1000;
  await utimes(`${dbPath}-shm`, futureSec, futureSec);
  await new Promise(r => setTimeout(r, 15));
  await engine.getConversationMetrics({ conversationId: convId, isStreaming: false });
  const afterShmEntry = engine.cache.get(dbPath);
  assert.ok(afterShmEntry.lastScannedAtMs > firstScannedAt, '-shm mtime 变更必须失效 stat 缓存并触发增量重扫');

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
    await rm(dir, { recursive: true, force: true });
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
  const initDeadline = performance.now() + 1000;
  while (performance.now() < initDeadline && pushed.at(-1)?.data?.context?.usedTokens !== 10000) {
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(pushed.at(-1)?.data?.context?.usedTokens, 10000);

  // 切入 10 秒空闲轮询态，验证持续向已打开的 .db-wal 追加 INSERT 仍毫秒级唤醒
  const pane = bridge.getActivePanes()[0];
  pane.lastActivityAt = Date.now() - 30_000;
  bridge.clearPollTimer();
  bridge.scheduleNextPoll(false);
  await new Promise(r => setTimeout(r, 30));

  const t0 = performance.now();
  db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(2, 15, 3, mkMeta(25000, 1200));
  const deadline = performance.now() + 1000;
  while (performance.now() < deadline && pushed.at(-1)?.data?.context?.usedTokens !== 25000) {
    await new Promise(r => setTimeout(r, 5));
  }
  const hit = pushed.find(x => x.data?.context?.usedTokens === 25000);
  assert.ok(hit, '真实 SQLite WAL INSERT 必须在 10s 空闲轮询期内由文件 watcher 自动推送到 HUD');
  const latencyMs = hit.at - t0;
  assert.ok(latencyMs < 500, `SQLite WAL 写入到 HUD 推送端到端延迟应远低于 500ms，实测 ${latencyMs.toFixed(1)}ms`);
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
    await new Promise(r => setTimeout(r, 40));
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
    await rm(dir, { recursive: true, force: true });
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
    await new Promise(r => setTimeout(r, 40));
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
  await new Promise((r) => setTimeout(r, 90));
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
  await new Promise((r) => setTimeout(r, 90));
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
