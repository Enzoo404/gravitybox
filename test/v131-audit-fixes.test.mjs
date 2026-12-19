import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { copyFile, mkdtemp, mkdir, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { UsageLedger } from '../dist/usage-ledger.js';
import { UsageStatsManager } from '../dist/usage.js';
import {
  aggregateLedger,
  ensureEventIndexSynced,
  isEventIndexCurrent,
  ledgerEventPage,
  stepEventIndexBackfill,
} from '../dist/usage-aggregate.js';
import { revalueLedger, MAX_RATE_LOCKS_JSON_MIRROR_ROWS } from '../dist/usage-revalue.js';
import { scanDatabaseEvents } from '../dist/usage-scanner.js';

const execFileAsync = promisify(execFile);
import { parseLocalDateRange } from '../dist/usage-speed.js';
import { Controller } from '../dist/controller.js';
import { AccountsManager } from '../dist/accounts.js';
import { isManualOnlyQuotaRefreshConfiguredFor } from '../dist/main.js';
import { isStrictSubagentSummary, SshRemoteRpcClient } from '../dist/ssh-remote-rpc.js';
import { dictionaryFromEntries } from '../dist/dictionary.js';
import { CdpHudBridge } from '../dist/hud/hud-bridge.js';
import { EnvironmentRegistry } from '../dist/ipc-projections.js';
import { parseCssColor } from '../runtime/hud-instance.js';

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
      try { db?.close(); } catch {}
    }
    await new Promise(r => setTimeout(r, delayMs));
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

function createConversationDb(dbPath, { model = 'gemini-4-neon', input = 1200, output = 300, cached = 500, timestampSec }) {
  const encodeLD = (fieldNum, buf) => Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
  const encodeVF = (fieldNum, val) => Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(val)]);
  const usageBuf = Buffer.concat([encodeVF(2, input), encodeVF(3, output), encodeVF(5, cached)]);
  const timingBuf = encodeLD(4, encodeVF(1, timestampSec));
  const wrapped = Buffer.concat([
    encodeLD(19, Buffer.from(model)),
    encodeLD(4, usageBuf),
    encodeLD(9, timingBuf),
  ]);
  const genBlob = encodeLD(1, wrapped);
  const sdb = new DatabaseSync(dbPath);
  try {
    sdb.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB);');
    sdb.prepare('INSERT INTO gen_metadata VALUES(0, ?)').run(genBlob);
  } finally {
    sdb.close();
  }
}

test('P1-4: 恢复旧 SQLite 账本后保留会话缓存并导入 SSH 用量，手动刷新绝不漏计磁盘本机会话', async t => {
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
    '旧账本缺失该本机源确认时必须自动重扫磁盘会话，绝不可漏计 2,000 Token'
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

test('P1-3: 固定快照在写入、别名归并、prune 清理与分页交错下绝不缺行，且释放快照后正常清理死行', async t => {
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
    { billingPrices: prices }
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
    { billingPrices: prices }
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
    page1AfterMergeAndPrune.rows.map(r => r.total_tokens),
    [300, 1500]
  );

  // 用游标分页读取旧快照 S1（每页 1 条）逐行对账
  const curP1 = await ledger.events({ snapshot: snap1, period: 'all', query: '', offset: 0, limit: 1 });
  assert.equal(curP1.total, 2);
  assert.equal(curP1.rows.length, 1);
  assert.equal(curP1.has_more, true);
  assert.ok(curP1.next_cursor);
  const curP2 = await ledger.events({ snapshot: snap1, period: 'all', query: '', offset: 1, limit: 1, cursor: curP1.next_cursor });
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

test('P1-5: 慢 SSH 远端绝不拖慢本机 HUD 独立轮询节奏，且分栏卸载后零唤醒、重附着恢复', async () => {
  const bridge = new CdpHudBridge({ pollIntervalMs: 80 });
  const localPolls = [];
  const remotePolls = [];
  const origRefresh = bridge.refreshPaneMetrics.bind(bridge);
  bridge.refreshPaneMetrics = async (paneKey) => {
    if (paneKey.startsWith('local-win::')) {
      localPolls.push(Date.now());
      await new Promise(r => setTimeout(r, 5));
      return;
    }
    if (paneKey.startsWith('remote-win::')) {
      remotePolls.push(Date.now());
      await new Promise(r => setTimeout(r, 950));
      return;
    }
    return origRefresh(paneKey, false);
  };

  try {
    const mockCdp = { send: async () => ({}), evaluate: async () => true };
    await bridge.attachToTarget('local-win', mockCdp, () => 1, 'GRAVITYBOX-localization-v1', { sourceKind: 'local' });
    await bridge.attachToTarget('remote-win', mockCdp, () => 1, 'GRAVITYBOX-localization-v1', {
      sourceKind: 'remote',
      remoteKey: 'rk-slow',
      hostLabel: 'slow-ssh',
    });

    bridge.handleRawBindingPayload('local-win', JSON.stringify({
      type: 'SESSION_ATTACHED',
      cascadeId: 'c-local',
      paneSlotId: 's-local',
      conversationId: 'conv-local',
      sessionRevision: 1,
      isStreaming: true,
    }));
    bridge.handleRawBindingPayload('remote-win', JSON.stringify({
      type: 'SESSION_ATTACHED',
      cascadeId: 'c-remote',
      paneSlotId: 's-remote',
      conversationId: 'conv-remote',
      sessionRevision: 1,
      isStreaming: true,
    }));

    // 主动先触发一次远端进入慢 in-flight（耗时 950ms）
    const slowSeed = bridge.pollActiveSessions(true);
    const beforeLocal = localPolls.length;
    const beforeRemote = remotePolls.length;
    await new Promise(r => setTimeout(r, 520));
    const localCountDuringSlowRemote = localPolls.length - beforeLocal;
    const remoteDeltaDuringSlowRemote = remotePolls.length - beforeRemote;

    assert.ok(
      localCountDuringSlowRemote >= 3,
      `慢远端耗时 950ms 期间，本机活跃轮询应持续独立推进（实测仅 ${localCountDuringSlowRemote} 次）`
    );
    assert.equal(remoteDeltaDuringSlowRemote, 0, '慢远端在途期间只应限制自身不重入');

    // 卸载全部分栏后必须停表
    bridge.handleRawBindingPayload('local-win', JSON.stringify({
      type: 'SESSION_DETACHED',
      cascadeId: 'c-local',
      paneSlotId: 's-local',
      conversationId: 'conv-local',
      sessionRevision: 1,
    }));
    bridge.handleRawBindingPayload('remote-win', JSON.stringify({
      type: 'SESSION_DETACHED',
      cascadeId: 'c-remote',
      paneSlotId: 's-remote',
      conversationId: 'conv-remote',
      sessionRevision: 1,
    }));
    await slowSeed;
    assert.equal(bridge.isPollTimerScheduled(), false, '分栏全部卸载后定时器必须彻底停止');

    // 重新附着后恢复按需调度
    bridge.handleRawBindingPayload('local-win', JSON.stringify({
      type: 'SESSION_ATTACHED',
      cascadeId: 'c-local',
      paneSlotId: 's-local',
      conversationId: 'conv-local-2',
      sessionRevision: 2,
      isStreaming: true,
    }));
    assert.equal(bridge.isPollTimerScheduled(), true, '重新附着后应恢复按需轮询');
  } finally {
    bridge.dispose();
  }
});

test('P2-1: EnvironmentRegistry 签名覆盖独立配额池与模型余量变化，且忽略易变倒计时文本', () => {
  const registry = new EnvironmentRegistry();
  const baseInput = (poolRemaining, modelPct, countdownText) => ({
    nowMs: 1_750_000_000_000,
    localWindowCount: 1,
    localFocusedAt: 1_750_000_000_000,
    focusedEnvironmentId: 'local',
    remoteSessions: [],
    remoteSyncRevision: 1,
    localAccount: {
      email: 'user@example.invalid',
      name: 'User',
      tier: 'PRO',
      observedAtSec: 1_750_000_000,
      quota: {
        last_updated: 1_750_000_000,
        models: [
          {
            id: 'argon-pool-model',
            name: 'Argon Model',
            percentage: modelPct,
            reset_time: '2026-12-01T12:00:00Z',
            reset_countdown: countdownText,
          },
        ],
      },
    },
    getQuotaOverview: () => ({
      subscriptionTier: 'PRO',
      lastUpdated: 1_750_000_000,
      fiveHourRemaining: 80,
      weeklyRemaining: 75,
      resetTime: 1_750_018_000,
      resetCountdown: countdownText,
      staleGroups: [],
      isStale: false,
      models: [
        {
          id: 'argon-pool-model',
          name: 'Argon Model',
          percentage: modelPct,
          reset_time: '2026-12-01T12:00:00Z',
          reset_countdown: countdownText,
        },
      ],
      familyWindows: null,
      argonStatus: {
        enabled: true,
        remaining: poolRemaining,
        resetTime: '2026-12-01T12:00:00Z',
        resetCountdown: countdownText,
      },
      carbonStatus: null,
      standaloneModels: [
        {
          id: 'argon-pool-model',
          remaining: poolRemaining,
          resetTime: '2026-12-01T12:00:00Z',
          resetCountdown: countdownText,
        },
      ],
      projectedQuotaGroups: [],
      refreshState: { complete: true },
      quotaWarnings: [],
      quotaWarningCodes: [],
    }),
  });

  const snap1 = registry.buildSnapshot(baseInput(30, 30, '4h 59m'));
  assert.equal(snap1.environmentsRevision, 1);

  // 仅易变倒计时文本变化时，environmentsRevision 必须保持不变
  const snapCountdownOnly = registry.buildSnapshot(baseInput(30, 30, '4h 58m'));
  assert.equal(snapCountdownOnly.environmentsRevision, 1, '仅倒计时文本跳动不应无谓递增 environmentsRevision');

  // 独立配额池和模型余量从 30 变到 20（fiveHour/weekly/last_updated 均不变）
  const snapChanged = registry.buildSnapshot(baseInput(20, 20, '4h 58m'));
  assert.equal(snapChanged.environmentsRevision, 2, '独立配额池与模型余量变化必须递增 environmentsRevision');
});

test('P1-1: 首次聚合不阻塞全量建索引，分批可中断可续跑补建 event_index 且与兼容查询 100% 一致', async t => {
  const dir = await createSandbox(t, 'gb-backfill-step-');
  const ledger = new UsageLedger(dir);
  t.after(() => ledger.close());

  const now = Math.floor(Date.now() / 1000);
  const todayMidnight = (() => {
    const d = new Date(now * 1000);
    d.setHours(0, 0, 0, 0);
    return Math.floor(d.getTime() / 1000);
  })();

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
      timestamp_seconds: todayMidnight - dayOffset * 86400 + 3600 + (i % 600),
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

  const customRange = parseLocalDateRange(fmtLocalDay(todayMidnight - 10 * 86400), fmtLocalDay(todayMidnight - 3 * 86400));
  const compatCustom = aggregateLedger(db, { prices, accountId: 'all', accounts: [], now, customRange, cacheKey: 'bf-test' });

  const step1 = stepEventIndexBackfill(db, rev, { batchSize: 200, timeBudgetMs: 0 });
  assert.equal(step1.done, true);
  assert.equal(step1.ready, true);
  assert.equal(isEventIndexCurrent(db, rev), true);

  // 二次聚合（命中缓存快路径）与首轮全量查询必须 100% 数值一致
  const indexedCustom = aggregateLedger(db, { prices, accountId: 'all', accounts: [], now, customRange, cacheKey: 'bf-test' });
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

test('P1-2 & P2-2: Windows 流式导出（100,001 条/短页/空页/总数变化/取消/写入失败）与缓存乱序防覆盖', async () => {
  // 通过 TypeScript 转译验证真实 Windows 模块逻辑
  const winExportModPath = join(process.cwd(), 'windows/app/src/lib/usage-log-export.ts');
  const winCacheModPath = join(process.cwd(), 'windows/app/src/lib/usage-cache-state.ts');
  const st1 = await stat(winExportModPath);
  const st2 = await stat(winCacheModPath);
  assert.ok(st1.isFile() && st2.isFile());

  // 使用仓库内自带的 typescript (tsc transpileModule) 在内存中加载真实 TS 模块运行断言
  const ts = (await import('typescript')).default;
  const loadTsModule = async (absPath, replacements = {}) => {
    let src = await readFile(absPath, 'utf8');
    for (const [from, to] of Object.entries(replacements)) {
      src = src.replaceAll(from, to);
    }
    const out = ts.transpileModule(src, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText;
    return import(`data:text/javascript;base64,${Buffer.from(out, 'utf8').toString('base64')}`);
  };

  const csvSrc = await readFile(join(process.cwd(), 'windows/app/src/lib/csv.ts'), 'utf8');
  const csvJs = ts.transpileModule(csvSrc, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const csvDataUrl = `data:text/javascript;base64,${Buffer.from(csvJs, 'utf8').toString('base64')}`;
  const { exportUsageEventsStream } = await loadTsModule(winExportModPath, {
    "'./csv'": `'${csvDataUrl}'`,
  });
  const { UsageCacheCoordinator } = await loadTsModule(winCacheModPath);

  const makeMockStream = ({ failOnWriteAt = -1 } = {}) => {
    const chunks = [];
    let writeCalls = 0;
    let committed = false;
    let aborted = false;
    return {
      sink: {
        open: async () => 'sid-1',
        write: async (_sid, chunk) => {
          writeCalls++;
          if (failOnWriteAt > 0 && writeCalls === failOnWriteAt) {
            throw new Error('disk full');
          }
          chunks.push(chunk);
        },
        commit: async () => { committed = true; },
        abort: async () => { aborted = true; },
      },
      state: () => ({ committed, aborted, text: chunks.join('') }),
    };
  };

  const messages = {
    snapshotChanged: 'SNAPSHOT_CHANGED',
    incomplete: (loaded, total) => `INCOMPLETE:${loaded}/${total}`,
    cancelled: 'CANCELLED',
  };

  // 1) 100,001 条 CSV 与 JSON 均完整导出，不再在 100,000 静默截断
  for (const format of ['csv', 'json']) {
    const total = 100_001;
    const mock = makeMockStream();
    const res = await exportUsageEventsStream({
      format,
      targetPath: `/tmp/out.${format}`,
      period: 'all',
      environmentId: 'all',
      accountId: 'all',
      query: '',
      initialSnapshotId: 'snap-100k',
      defaultScope: 'All',
      fetchPage: async (payload) => {
        const offset = Number(payload.offset ?? 0);
        const limit = Number(payload.limit ?? 500);
        const count = Math.max(0, Math.min(limit, total - offset));
        const rows = Array.from({ length: count }, (_, i) => ({
          timestamp_seconds: 1750000000 - (offset + i),
          model: 'gemini-4-neon',
          input_tokens: 10,
          output_tokens: 5,
          cached_tokens: 0,
          total_tokens: 15,
          estimated_usd: 0.0001,
          priced: true,
        }));
        const nextOffset = offset + count;
        return {
          snapshot_id: 'snap-100k',
          generated_at: 1750000000,
          period: 'all',
          scope: 'All',
          total,
          rows,
          next_cursor: nextOffset < total ? `cur-${nextOffset}` : null,
          has_more: nextOffset < total,
        };
      },
      stream: mock.sink,
      messages,
    });
    const st = mock.state();
    assert.equal(res.count, total, `${format} 必须完整导出 100,001 条`);
    assert.equal(st.committed, true);
    assert.equal(st.aborted, false);
    if (format === 'csv') {
      const lineCount = st.text.trimEnd().split('\r\n').length - 1;
      assert.equal(lineCount, total);
    } else {
      const parsed = JSON.parse(st.text);
      assert.equal(parsed.total, total);
      assert.equal(parsed.rows.length, total);
    }
  }

  // 2) 中途短页必须中止并 abort，绝不 commit 残缺文件
  {
    const mock = makeMockStream();
    await assert.rejects(
      () => exportUsageEventsStream({
        format: 'csv',
        targetPath: '/tmp/short.csv',
        period: 'all',
        environmentId: 'all',
        accountId: 'all',
        query: '',
        initialSnapshotId: 'snap-s',
        defaultScope: 'All',
        fetchPage: async (payload) => ({
          snapshot_id: 'snap-s',
          generated_at: 1750000000,
          total: 1200,
          rows: Number(payload.offset) === 0
            ? Array.from({ length: 500 }, () => ({ model: 'm', total_tokens: 1 }))
            : Array.from({ length: 100 }, () => ({ model: 'm', total_tokens: 1 })), // 短页！
        }),
        stream: mock.sink,
        messages,
      }),
      /INCOMPLETE:600\/1200/
    );
    assert.equal(mock.state().committed, false);
    assert.equal(mock.state().aborted, true);
  }

  // 3) 提前空页、总数变化、取消、写入失败均必须中止并清理临时文件
  {
    const mockEmpty = makeMockStream();
    await assert.rejects(
      () => exportUsageEventsStream({
        format: 'json',
        targetPath: '/tmp/empty.json',
        period: 'all',
        environmentId: 'all',
        accountId: 'all',
        query: '',
        initialSnapshotId: 'snap-e',
        defaultScope: 'All',
        fetchPage: async (payload) => ({
          snapshot_id: 'snap-e',
          generated_at: 1750000000,
          total: 1000,
          rows: Number(payload.offset) === 0 ? Array.from({ length: 500 }, () => ({ model: 'm', total_tokens: 1 })) : [],
        }),
        stream: mockEmpty.sink,
        messages,
      }),
      /INCOMPLETE:500\/1000/
    );
    assert.equal(mockEmpty.state().aborted, true);

    const mockDrift = makeMockStream();
    await assert.rejects(
      () => exportUsageEventsStream({
        format: 'csv',
        targetPath: '/tmp/drift.csv',
        period: 'all',
        environmentId: 'all',
        accountId: 'all',
        query: '',
        initialSnapshotId: 'snap-d',
        defaultScope: 'All',
        fetchPage: async (payload) => ({
          snapshot_id: 'snap-d',
          generated_at: 1750000000,
          total: Number(payload.offset) === 0 ? 1000 : 1005,
          rows: Array.from({ length: 500 }, () => ({ model: 'm', total_tokens: 1 })),
        }),
        stream: mockDrift.sink,
        messages,
      }),
      /SNAPSHOT_CHANGED/
    );
    assert.equal(mockDrift.state().aborted, true);

    const ac = new AbortController();
    const mockCancel = makeMockStream();
    await assert.rejects(
      () => exportUsageEventsStream({
        format: 'csv',
        targetPath: '/tmp/cancel.csv',
        period: 'all',
        environmentId: 'all',
        accountId: 'all',
        query: '',
        initialSnapshotId: 'snap-c',
        defaultScope: 'All',
        signal: ac.signal,
        fetchPage: async () => {
          ac.abort();
          return {
            snapshot_id: 'snap-c',
            generated_at: 1750000000,
            total: 1000,
            rows: Array.from({ length: 500 }, () => ({ model: 'm', total_tokens: 1 })),
          };
        },
        stream: mockCancel.sink,
        messages,
      }),
      /CANCELLED/
    );
    assert.equal(mockCancel.state().aborted, true);

    const mockWriteFail = makeMockStream({ failOnWriteAt: 2 });
    await assert.rejects(
      () => exportUsageEventsStream({
        format: 'csv',
        targetPath: '/tmp/writefail.csv',
        period: 'all',
        environmentId: 'all',
        accountId: 'all',
        query: '',
        initialSnapshotId: 'snap-w',
        defaultScope: 'All',
        fetchPage: async () => ({
          snapshot_id: 'snap-w',
          generated_at: 1750000000,
          total: 500,
          rows: Array.from({ length: 500 }, () => ({ model: 'm', total_tokens: 1 })),
        }),
        stream: mockWriteFail.sink,
        messages,
      }),
      /disk full/
    );
    assert.equal(mockWriteFail.state().committed, false);
    assert.equal(mockWriteFail.state().aborted, true);
  }

  // 4) UsageCacheCoordinator: 强刷先返回后，较早发起的普通请求绝不可覆盖缓存与 UI，且容量严格 <= 24
  {
    const coord = new UsageCacheCoordinator({ maxEntries: 24, ttlMs: 15_000 });
    const oldToken = coord.beginRequest('today', 'today', false);
    const forceToken = coord.beginRequest('today', 'today', true);

    const freshSnap = { snapshotId: 'new', summary: { totalTokens: 9999, failedDatabasesCount: 0 } };
    const staleSnap = { snapshotId: 'old', summary: { totalTokens: 1111, failedDatabasesCount: 0 } };

    const rForce = coord.commitSuccess(forceToken, freshSnap, {
      isAllEnv: true,
      isAllAcc: true,
      remoteSyncRevision: 2,
      fetchedAt: 10_000,
    });
    assert.equal(rForce.accepted, true);

    // 较早普通请求晚返回
    const rOld = coord.commitSuccess(oldToken, staleSnap, {
      isAllEnv: true,
      isAllAcc: true,
      remoteSyncRevision: 1,
      fetchedAt: 10_500,
    });
    assert.equal(rOld.accepted, false, '乱序旧请求不得被接受');
    assert.equal(coord.getFreshCache('today', 2, 11_000)?.snapshotId, 'new', '15s 缓存必须保留新快照');

    // 在途计数管理：先结束一个请求后，另一个同 period 请求仍在途时 loading 保持 true
    const p1 = Promise.resolve(null);
    const p2 = Promise.resolve(null);
    assert.equal(coord.finishRequest(oldToken, p1), true, '仍有同 period 请求在途时 loading 应保持 true');
    assert.equal(coord.finishRequest(forceToken, p2), false, '全部结束时 loading 才置 false');

    // 批量写入固定周期后容量严格封顶 24
    for (let i = 0; i < 24; i++) {
      const tk = coord.beginRequest(`custom:2026-01-${String(i + 1).padStart(2, '0')}..2026-01-${String(i + 1).padStart(2, '0')}`, 'custom', false);
      coord.commitSuccess(tk, { snapshotId: `c-${i}`, summary: { failedDatabasesCount: 0 } }, {
        isAllEnv: true,
        isAllAcc: true,
        remoteSyncRevision: 2,
      });
    }
    const batchTk = coord.beginRequest('today', 'today', false);
    coord.commitSuccess(
      batchTk,
      {
        snapshotId: 'batch-all',
        summary: { failedDatabasesCount: 0 },
        periods: {
          today: { snapshotId: 'p-today', summary: { failedDatabasesCount: 0 } },
          '7d': { snapshotId: 'p-7d', summary: { failedDatabasesCount: 0 } },
          '30d': { snapshotId: 'p-30d', summary: { failedDatabasesCount: 0 } },
          all: { snapshotId: 'p-all', summary: { failedDatabasesCount: 0 } },
        },
      },
      { isAllEnv: true, isAllAcc: true, remoteSyncRevision: 2 }
    );
    assert.ok(coord.cache.size <= 24, `批量写入后缓存容量必须 <= 24，实测 ${coord.cache.size}`);
  }
});

test('R2-1: 半小时时区(Kolkata)与30分钟夏令时(Lord Howe)下 SQL 下推与逐行聚合每日/每小时分桶 100% 一致', async (t) => {
  const dir = await createSandbox(t, 'gb-r2-tz-');
  const scriptPath = join(dir, 'tz-check.mjs');
  const aggUrl = new URL('../dist/usage-aggregate.js', import.meta.url).href;
  const speedUrl = new URL('../dist/usage-speed.js', import.meta.url).href;
  const ledgerUrl = new URL('../dist/usage-ledger.js', import.meta.url).href;

  await writeFile(scriptPath, `
import assert from 'node:assert/strict';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { UsageLedger } from ${JSON.stringify(ledgerUrl)};
import { aggregateLedger, invalidateAggregateIndexCache, stepEventIndexBackfill } from ${JSON.stringify(aggUrl)};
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

  // 2) 补齐 event_index 并完成全库对账以启用 SQL 下推
  let step;
  do {
    step = stepEventIndexBackfill(db, rev, { batchSize: 1000, timeBudgetMs: 0 });
  } while (!step.ready && !step.done);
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
`);

  for (const [mode, tz] of [['kolkata', 'Asia/Kolkata'], ['lord_howe', 'Australia/Lord_Howe']]) {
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
  await ledger.save([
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
  ], { billingPrices: prices });
  await ledger.close(5000);

  // 删除当前 rate_locks 并放入遗留 usage-rate-locks.json（usd=0.01，而按当前 token+price 为 $0.001；
  // 或更重要：先写入旧库后通过 Worker 重新打开，验证 ensureImportedLegacyRates 推进 rate_changes 并撤下未对账标记）
  const dbPath = join(dir, 'usage-ledger-v2.sqlite');
  {
    const db = new DatabaseSync(dbPath);
    db.exec("DELETE FROM rate_locks; DELETE FROM rate_changes; DELETE FROM ledger_meta WHERE key IN ('imported_rates_stamp','rates_reconciled_rev');");
    const rev = Number(db.prepare('SELECT MAX(seq) AS n FROM event_revisions').get().n);
    let step;
    do {
      step = stepEventIndexBackfill(db, rev, { batchSize: 1000, timeBudgetMs: 0 });
    } while (!step.ready && !step.done);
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
    })
  );

  const ledger2 = new UsageLedger(dir);
  t.after(async () => { await ledger2.close(5000); });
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
  assert.ok(Math.abs(hotFirst.custom.estimated_usd - coldAll.all_time.estimated_usd) < 1e-9, '导入旧费率后首次自定义汇总应与全量对账');
  assert.ok(Math.abs(hotSecond.custom.estimated_usd - coldAll.all_time.estimated_usd) < 1e-9, '对账后 SQL 下推应与全量一致');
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
  const s1 = await ledger.backfillEventIndexStep({ batchSize: 200, timeBudgetMs: 0 });
  assert.equal(s1.ready, true, 'v3 单表写入即就绪');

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
  t.after(async () => { await ledger.close(5000); });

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
  // 补建索引使首屏游标为 k='idx'
  for (let i = 0; i < 10; i++) {
    const st = await ledger.backfillEventIndexStep({ batchSize: 500, timeBudgetMs: 0 });
    if (st.ready) break;
  }

  const agg = await ledger.aggregate({ prices, accountId: 'all', accounts, now });
  const snap = agg.ledger_snapshot;

  const p1 = await ledger.events({ snapshot: snap, period: 'all', query: '', offset: 0, limit: 3 });
  assert.equal(p1.total, 8);
  assert.equal(p1.rows.length, 3);
  assert.ok(p1.next_cursor, '应产出 idx 游标');

  // 导出途中发生正常追加写入（revision 推进，canUseColumnarIndex=false）
  await ledger.save([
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
  ], { billingPrices: prices });

  // 过滤器篡改必须拒绝游标
  await assert.rejects(
    () => ledger.events({ snapshot: snap, period: 'all', query: 'claude', offset: 0, limit: 3, cursor: p1.next_cursor }),
    Error
  );

  // 原过滤条件使用原 idx 游标继续翻页：必须无缝降级到 event_revisions 且不漏不重（返回行剥离了 event_key，用唯一 input_tokens 验证）
  const collected = [...p1.rows.map(r => Number(r.input_tokens))];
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
  const preview = await ledger.revalue({ action: 'preview', mode: 'force_all', prices: { 'gemini-4-neon': { model: 'gemini-4-neon', input: 4, output: 20, cached: 0.4 } }, accountId: 'all', accounts, now });
  await ledger.revalue({ action: 'apply', previewId: preview.previewId, confirmed: true, prices: { 'gemini-4-neon': { model: 'gemini-4-neon', input: 4, output: 20, cached: 0.4 } }, accountId: 'all', accounts, now });
  await assert.rejects(
    () => ledger.events({ snapshot: snap, period: 'all', query: '', offset: 0, limit: 3, cursor: p1.next_cursor }),
    Error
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
  t.after(async () => { await mgr.shutdown(); });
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
  t.after(async () => { await ledger.close(5000); });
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
    await new Promise(r => setTimeout(r, 80));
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

test('R2-7: Windows UsageCacheCoordinator 跨周期乱序拒绝覆盖，且 latestSeqByKey 随淘汰保持有界', async () => {
  const { UsageCacheCoordinator } = await import('../windows/app/src/lib/usage-cache-state.ts');
  const coord = new UsageCacheCoordinator({ maxEntries: 24, ttlMs: 15_000 });

  const tkToday = coord.beginRequest('today', 'today', false);
  const tk7d = coord.beginRequest('7d', '7d', false);

  // 7d 新强刷先到达并提交
  const newer7d = { snapshotId: 'snap-7d-new', summary: { totalTokens: 7777, failedDatabasesCount: 0 } };
  const r7d = coord.commitSuccess(tk7d, newer7d, { isAllEnv: true, isAllAcc: true, remoteSyncRevision: 2, fetchedAt: 20_000 });
  assert.equal(r7d.accepted, true);

  // 较早发出的 today 请求后返回，且其附带 periods['7d'] 旧数据
  const olderTodayWithPeriods = {
    snapshotId: 'snap-today-old',
    summary: { totalTokens: 111, failedDatabasesCount: 0 },
    periods: {
      today: { snapshotId: 'snap-today-old', summary: { totalTokens: 111, failedDatabasesCount: 0 } },
      '7d': { snapshotId: 'snap-7d-stale', summary: { totalTokens: 1, failedDatabasesCount: 0 } },
    },
  };
  const rToday = coord.commitSuccess(tkToday, olderTodayWithPeriods, { isAllEnv: true, isAllAcc: true, remoteSyncRevision: 2, fetchedAt: 20_100 });
  assert.equal(rToday.accepted, true);
  assert.ok('today' in rToday.acceptedPeriods, '自身周期 today 应被接受');
  assert.equal('7d' in rToday.acceptedPeriods, false, '较旧请求的附带 periods[7d] 绝不得覆盖较新 7d');
  assert.equal(coord.getFreshCache('7d', 2, 21_000)?.snapshotId, 'snap-7d-new');

  // 连续写入 1,000 条不同自定义查询后验证缓存与代次表均有上界
  for (let i = 0; i < 1000; i++) {
    const key = `custom:2024-01-01..2024-01-${String((i % 28) + 1).padStart(2, '0')}#${i}`;
    const tk = coord.beginRequest(key, 'custom', false);
    const pr = Promise.resolve(null);
    coord.commitSuccess(tk, { snapshotId: `s-${i}`, summary: { failedDatabasesCount: 0 } }, { isAllEnv: true, isAllAcc: true, remoteSyncRevision: 2 });
    coord.finishRequest(tk, pr);
  }
  assert.ok(coord.cache.size <= 24, `cache.size 应封顶 24，实测 ${coord.cache.size}`);
  assert.ok(coord.latestSeqByKey.size <= 72, `latestSeqByKey 应随缓存淘汰保持 <= 72，实测 ${coord.latestSeqByKey.size}`);
});

test('R2-8: revalueLedger 流式 preview 正常完成且失败时清理 ledger-reviews 全部临时产物', async (t) => {
  const dir = await createSandbox(t, 'gb-r2-revalue-');
  const now = Math.floor(Date.now() / 1000);
  const oldPrices = { 'gemini-4-neon': { model: 'gemini-4-neon', input: 2, output: 12, cached: 0.2 } };
  const newPrices = { 'gemini-4-neon': { model: 'gemini-4-neon', input: 4, output: 24, cached: 0.4 } };
  const accounts = [{ id: 'acc-1', email: 'acc1@example.invalid', name: 'A1' }];

  const ledger = new UsageLedger(dir);
  await ledger.save([
    {
      event_key: 'rev-ev-1',
      source_id: 's1',
      model: 'gemini-4-neon',
      input_tokens: 1000,
      output_tokens: 500,
      cached_tokens: 0,
      total_tokens: 1500,
      timestamp_seconds: now - 600,
      account_id: 'acc-1',
      account_email: 'acc1@example.invalid',
      account_confidence: 'observed',
    },
  ], { billingPrices: oldPrices });
  await ledger.close(5000);

  // 注入损坏的 usage-rate-locks.json 触发 preview 中途抛错，验证不留任何孤儿临时文件
  await writeFile(
    join(dir, 'usage-rate-locks.json'),
    JSON.stringify({ version: 1, entries: { bad: { usd: -1, price: { input: 1 } } } })
  );
  const dbPath = join(dir, 'usage-ledger-v2.sqlite');
  {
    const db = new DatabaseSync(dbPath);
    try {
      assert.throws(() => revalueLedger(db, dbPath, {
        action: 'preview',
        mode: 'force_all',
        prices: newPrices,
        accountId: 'all',
        accounts,
        now,
      }));
    } finally {
      db.close();
    }
  }
  const reviewsDir = join(dir, 'ledger-reviews');
  const leftover = await readdir(reviewsDir);
  assert.deepEqual(leftover, [], `preview 异常中止后不得残留任何临时产物: ${leftover.join(', ')}`);
});

test('R3-1: 大账本(>50k) revalue apply/restore 遵守有界镜像上限不触发 OOM，且 SQLite 与撤销正常完成', async (t) => {
  const dir = await createSandbox(t, 'gb-r3-bounded-');
  const now = Math.floor(Date.now() / 1000);
  const oldPrices = { 'gemini-4-neon': { model: 'gemini-4-neon', input: 2, output: 12, cached: 0.2 } };
  const newPrices = { 'gemini-4-neon': { model: 'gemini-4-neon', input: 4, output: 24, cached: 0.4 } };
  const accounts = [{ id: 'acc-1', email: 'acc1@example.invalid', name: 'A1' }];

  const totalRows = MAX_RATE_LOCKS_JSON_MIRROR_ROWS + 50;
  const dbPath = join(dir, 'usage-ledger-v2.sqlite');
  {
    const seedLedger = new UsageLedger(dir);
    await seedLedger.save([], {}); // noop init via worker
    await seedLedger.close(5000);
    const db = new DatabaseSync(dbPath);
    db.exec(`
      PRAGMA journal_mode=WAL; PRAGMA synchronous=OFF; PRAGMA user_version=2;
      CREATE TABLE IF NOT EXISTS events(event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, account_id TEXT, model TEXT NOT NULL, payload TEXT NOT NULL, observed_at REAL NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS event_revisions(seq INTEGER PRIMARY KEY AUTOINCREMENT,event_key TEXT NOT NULL,timestamp INTEGER NOT NULL,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS rate_locks(event_key TEXT PRIMARY KEY,unit_price TEXT NOT NULL,usd REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS event_aliases(legacy_key TEXT PRIMARY KEY,event_key TEXT NOT NULL,created_seq INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS rate_changes(version INTEGER PRIMARY KEY,min_event_seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS snapshot_pins(snapshot_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS ledger_maintenance(key TEXT PRIMARY KEY,last_run INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS ledger_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sync_receipts(source_id TEXT PRIMARY KEY, environment_id TEXT NOT NULL DEFAULT 'local', cursor_offset INTEGER NOT NULL DEFAULT 0, step_offset INTEGER NOT NULL DEFAULT 0, last_modified_sec REAL NOT NULL DEFAULT 0, step_count INTEGER NOT NULL DEFAULT 0, committed_at INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS local_source_receipts(source_id TEXT PRIMARY KEY, mtime_ms REAL NOT NULL DEFAULT 0, size INTEGER NOT NULL DEFAULT 0, wal_mtime_ms REAL NOT NULL DEFAULT 0, wal_size INTEGER NOT NULL DEFAULT 0, projection_version INTEGER NOT NULL DEFAULT 0, committed_at INTEGER NOT NULL DEFAULT 0);
    `);
    const insEv = db.prepare('INSERT INTO events(event_key,timestamp,account_id,model,payload,observed_at) VALUES(?,?,?,?,?,?)');
    const insRev = db.prepare('INSERT INTO event_revisions(event_key,timestamp,payload) VALUES(?,?,?)');
    const insLock = db.prepare('INSERT INTO rate_locks(event_key,unit_price,usd) VALUES(?,?,?)');
    const unitJson = JSON.stringify(oldPrices['gemini-4-neon']);
    db.exec('BEGIN');
    for (let i = 0; i < totalRows; i++) {
      const k = shaKey(`bounded-${i}`);
      const ts = now - 3600 - i;
      const payload = JSON.stringify({
        event_key: k,
        source_id: 's1',
        model: 'gemini-4-neon',
        input_tokens: 1000,
        output_tokens: 0,
        cached_tokens: 0,
        total_tokens: 1000,
        timestamp_seconds: ts,
        account_id: 'acc-1',
        account_email: 'acc1@example.invalid',
        account_confidence: 'observed',
      });
      insEv.run(k, ts, 'acc-1', 'gemini-4-neon', payload, ts * 1000);
      insRev.run(k, ts, payload);
      insLock.run(k, unitJson, 0.002);
    }
    db.exec('COMMIT; PRAGMA wal_checkpoint(TRUNCATE);');
    db.close();
  }

  const ratesPath = join(dir, 'usage-rate-locks.json');
  const legacySeedJson = JSON.stringify({ version: 1, entries: {} });
  await writeFile(ratesPath, legacySeedJson);

  const ledger = new UsageLedger(dir);
  t.after(async () => { await ledger.close(5000); });
  const preview = await ledger.revalue({ action: 'preview', mode: 'force_all', prices: newPrices, accountId: 'all', accounts, now });
  assert.equal(preview.changedCount, totalRows);
  const applied = await ledger.revalue({ action: 'apply', previewId: preview.previewId, confirmed: true, prices: newPrices, accountId: 'all', accounts, now });
  assert.ok(Math.abs(applied.after - totalRows * 0.004) < 1e-6);
  // 超出 50k 上限时不得重写膨胀旧 JSON 镜像
  assert.equal(await readFile(ratesPath, 'utf8'), legacySeedJson, '超上限时 usage-rate-locks.json 不得被全量膨胀改写');

  const restored = await ledger.revalue({ action: 'restore', previewId: preview.previewId, confirmed: true, prices: newPrices, accountId: 'all', accounts, now });
  assert.ok(Math.abs(restored.after - totalRows * 0.002) < 1e-6);
});

function denyReceiptWrite(reviewsDir, fn) {
  const original = fs.writeFileSync;
  fs.writeFileSync = (target, ...args) => {
    if (typeof target === 'string' && dirname(target) === reviewsDir && /\.json\..+\.tmp$/.test(basename(target))) {
      throw Object.assign(new Error('fixture denied receipt write'), { code: 'EACCES' });
    }
    return original(target, ...args);
  };
  syncBuiltinESMExports();
  try { return fn(); } finally {
    fs.writeFileSync = original;
    syncBuiltinESMExports();
  }
}

test('R3-2: revalue apply 在 SQLite 提交后遭遇回执目录 EACCES，恢复权限后可经 ledger_meta.revalue_journal 完成撤销与幂等续写', async (t) => {
  const dir = await createSandbox(t, 'gb-r3-journal-');
  const now = Math.floor(Date.now() / 1000);
  const oldPrices = { 'gemini-4-neon': { model: 'gemini-4-neon', input: 2, output: 12, cached: 0.2 } };
  const newPrices = { 'gemini-4-neon': { model: 'gemini-4-neon', input: 10, output: 20, cached: 1 } };
  const accounts = [{ id: 'acc-1', email: 'acc1@example.invalid', name: 'A1' }];

  const ledger = new UsageLedger(dir);
  await ledger.save([
    {
      event_key: shaKey('journal-1'),
      source_id: 's1',
      model: 'gemini-4-neon',
      input_tokens: 1000,
      output_tokens: 0,
      cached_tokens: 0,
      total_tokens: 1000,
      timestamp_seconds: now - 300,
      account_id: 'acc-1',
      account_email: 'acc1@example.invalid',
      account_confidence: 'observed',
    },
  ], { billingPrices: oldPrices });
  await ledger.close(5000);

  const dbPath = join(dir, 'usage-ledger-v2.sqlite');
  const reviewsDir = join(dir, 'ledger-reviews');
  const db = new DatabaseSync(dbPath);
  t.after(() => db.close());

  const pv1 = revalueLedger(db, dbPath, { action: 'preview', mode: 'force_all', prices: newPrices, accountId: 'all', accounts, now });
  assert.throws(() => denyReceiptWrite(reviewsDir, () => revalueLedger(db, dbPath, {
    action: 'apply', previewId: pv1.previewId, confirmed: true, prices: newPrices, accountId: 'all', accounts, now,
  })), { code: 'EACCES' });
  // 1) 回执仍无 phase='applied' 时，通过 revalue_journal 必须允许直接 restore 回滚！
  const receiptBeforeRecovery = JSON.parse(await readFile(join(reviewsDir, `${pv1.previewId}.json`), 'utf8'));
  assert.equal(receiptBeforeRecovery.phase, undefined);
  const restored = revalueLedger(db, dbPath, { action: 'restore', previewId: pv1.previewId, confirmed: true, prices: newPrices, accountId: 'all', accounts, now });
  assert.ok(Math.abs(restored.after - pv1.before) < 1e-9);
  const aggRestored = aggregateLedger(db, { prices: oldPrices, accountId: 'all', accounts, now, cacheKey: 'j-restored' });
  assert.ok(Math.abs(aggRestored.all_time.estimated_usd - 0.002) < 1e-9);

  // 2) 幂等 apply 续写回执测试
  const pv2 = revalueLedger(db, dbPath, { action: 'preview', mode: 'force_all', prices: newPrices, accountId: 'all', accounts, now });
  assert.throws(() => denyReceiptWrite(reviewsDir, () => revalueLedger(db, dbPath, {
    action: 'apply', previewId: pv2.previewId, confirmed: true, prices: newPrices, accountId: 'all', accounts, now,
  })), { code: 'EACCES' });
  const replayedApply = revalueLedger(db, dbPath, { action: 'apply', previewId: pv2.previewId, confirmed: true, prices: newPrices, accountId: 'all', accounts, now });
  assert.ok(Math.abs(replayedApply.after - 0.01) < 1e-9);
  const receiptAfterReplay = JSON.parse(await readFile(join(reviewsDir, `${pv2.previewId}.json`), 'utf8'));
  assert.equal(receiptAfterReplay.phase, 'applied');
});

test('R3-3: 同 Worker 下同 inode 恢复旧 SQLite 备份后，仍保留的旧 JSON 事件与费率必须被立即重导对账', async (t) => {
  const dir = await createSandbox(t, 'gb-r3-stamp-');
  const now = Math.floor(Date.now() / 1000);
  const prices = { 'gemini-4-neon': { model: 'gemini-4-neon', input: 2, output: 12, cached: 0.2 } };
  const accounts = [{ id: 'acc-1', email: 'acc1@example.invalid', name: 'A1' }];

  // 先构建仅含 1 条基础事件的旧备份（尚未导入旧 JSON）
  const seed = new UsageLedger(dir);
  await seed.save([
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
  ], { billingPrices: prices });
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
    })
  );
  await writeFile(
    join(dir, 'usage-rate-locks.json'),
    JSON.stringify({
      version: 1,
      profiles: [{ model: 'gemini-4-neon', input: 2, output: 12, cached: 0.2 }],
      entries: { [legacyKey]: { usd: 0.001, p: 0 } },
    })
  );

  // 使用同一常驻 Worker 首次导入
  const liveLedger = new UsageLedger(dir);
  t.after(async () => { await liveLedger.close(5000); });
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
  t.after(async () => { await ledger.close(5000); });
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
  for (let i = 0; i < 15; i++) {
    const st = await ledger.backfillEventIndexStep({ batchSize: 500, timeBudgetMs: 0 });
    if (st.ready) break;
  }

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
  await assert.rejects(() => ledger.events({ snapshot: snap, period: 'all', query: '', offset: 2, limit: 2, accountId: 'acc-1', targetEmail: 'alpha@example.invalid', cursor: tamperTotal }), Error);
  await assert.rejects(() => ledger.events({ snapshot: snap, period: 'all', query: '', offset: 2, limit: 2, accountId: 'acc-1', targetEmail: 'alpha@example.invalid', cursor: dropFCursor }), Error);
  await assert.rejects(() => ledger.events({ snapshot: snap, period: 'all', query: '', offset: 2, limit: 2, accountId: 'acc-1', targetEmail: 'alpha@example.invalid', cursor: dropSigCursor }), Error);

  // 2) 同 accountId 切换实际匹配邮箱 targetEmail 必须拒绝
  await assert.rejects(() => ledger.events({ snapshot: snap, period: 'all', query: '', offset: 2, limit: 2, accountId: 'acc-1', targetEmail: 'beta@example.invalid', cursor: p1.next_cursor }), Error);

  // 3) 原有效参数正常继续分页不受影响
  const p2 = await ledger.events({ snapshot: snap, period: 'all', query: '', offset: 2, limit: 10, accountId: 'acc-1', targetEmail: 'alpha@example.invalid', cursor: p1.next_cursor });
  assert.equal(p2.total, 6);
  assert.equal(p1.rows.length + p2.rows.length, 6);
});

test('R3-5: 分步无锁索引校验在遗留 v2 库上能检测 verify_missing / verify_extra 阶段异常并自动自愈重建', async (t) => {
  const dir = await createSandbox(t, 'gb-r3-verify-phases-');
  const now = Math.floor(Date.now() / 1000);
  const db = new DatabaseSync(join(dir, 'legacy-v2-verify.sqlite'));
  t.after(() => db.close());
  db.exec(`
    PRAGMA user_version = 2;
    CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, account_id TEXT, model TEXT NOT NULL, payload TEXT NOT NULL, observed_at REAL NOT NULL DEFAULT 0);
    CREATE TABLE event_revisions(seq INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL, timestamp INTEGER NOT NULL, payload TEXT NOT NULL);
    CREATE TABLE event_aliases(legacy_key TEXT PRIMARY KEY, event_key TEXT NOT NULL);
    CREATE TABLE ledger_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  const insEv = db.prepare('INSERT INTO events(event_key, timestamp, account_id, model, payload, observed_at) VALUES(?, ?, NULL, ?, ?, ?)');
  const insRev = db.prepare('INSERT INTO event_revisions(event_key, timestamp, payload) VALUES(?, ?, ?)');
  db.exec('BEGIN IMMEDIATE');
  for (let i = 0; i < 300; i++) {
    const key = `vp-${String(i).padStart(4, '0')}`;
    const ts = now - i - 10;
    const payload = JSON.stringify({
      event_key: key,
      source_id: 's1',
      model: 'gemini-4-neon',
      input_tokens: 100,
      output_tokens: 50,
      cached_tokens: 0,
      total_tokens: 150,
      timestamp_seconds: ts,
    });
    insEv.run(key, ts, 'gemini-4-neon', payload, ts);
    insRev.run(key, ts, payload);
  }
  db.exec('COMMIT');
  const rev = Number(db.prepare('SELECT MAX(seq) AS n FROM event_revisions').get().n);

  // 跑完 fill 阶段（300 条 batchSize=200 需 1 次满批 + 第 2 次 exhausted -> 进入 verify_missing）
  let st = stepEventIndexBackfill(db, rev, { batchSize: 200, timeBudgetMs: 0 });
  assert.equal(st.ready, false);
  st = stepEventIndexBackfill(db, rev, { batchSize: 200, timeBudgetMs: 0 }); // 进入 verify_missing
  assert.equal(st.ready, false);
  assert.equal(db.prepare("SELECT value FROM ledger_meta WHERE key='event_index_backfill_phase'").get().value, 'verify_missing');

  // 故意删掉 1 行 event_index，验证 verify_missing 能拦截并回退重启 fill
  db.exec("DELETE FROM event_index WHERE event_key='vp-0010'");
  st = stepEventIndexBackfill(db, rev, { batchSize: 200, timeBudgetMs: 0 });
  assert.equal(st.ready, false);
  assert.equal(db.prepare("SELECT value FROM ledger_meta WHERE key='event_index_backfill_phase'").get().value, 'fill');

  // 跑通全流程（fill -> verify_missing -> verify_extra）
  for (let i = 0; i < 30; i++) {
    st = stepEventIndexBackfill(db, rev, { batchSize: 200, timeBudgetMs: 0 });
    if (st.ready) break;
  }
  assert.equal(st.ready, true);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM event_index').get().n), 300);
});

test('R3-6: preview 启动回收无回执孤立临时文件，同时完整保留已应用备份', async (t) => {
  const dir = await createSandbox(t, 'gb-r3-gc-');
  const now = Math.floor(Date.now() / 1000);
  const oldPrices = { 'gemini-4-neon': { model: 'gemini-4-neon', input: 2, output: 12, cached: 0.2 } };
  const newPrices = { 'gemini-4-neon': { model: 'gemini-4-neon', input: 4, output: 24, cached: 0.4 } };
  const accounts = [{ id: 'acc-1', email: 'acc1@example.invalid', name: 'A1' }];

  const ledger = new UsageLedger(dir);
  t.after(async () => { await ledger.close(5000); });
  await ledger.save([
    {
      event_key: shaKey('gc-1'),
      source_id: 's1',
      model: 'gemini-4-neon',
      input_tokens: 1000,
      output_tokens: 0,
      cached_tokens: 0,
      total_tokens: 1000,
      timestamp_seconds: now - 100,
    },
  ], { billingPrices: oldPrices });

  const appliedPreview = await ledger.revalue({ action: 'preview', mode: 'force_all', prices: newPrices, accountId: 'all', accounts, now });
  await ledger.revalue({ action: 'apply', previewId: appliedPreview.previewId, confirmed: true, prices: newPrices, accountId: 'all', accounts, now });

  const reviewsDir = join(dir, 'ledger-reviews');
  const orphanId = '11111111-2222-4333-8444-555555555555';
  await writeFile(join(reviewsDir, `${orphanId}-before.sqlite`), 'orphan');
  await writeFile(join(reviewsDir, `${orphanId}-candidate.sqlite`), 'orphan');
  await writeFile(join(reviewsDir, `${orphanId}-candidate.sqlite-wal`), 'orphan');
  await writeFile(join(reviewsDir, `${orphanId}-rates-before.json`), '{}');
  await writeFile(join(reviewsDir, `${orphanId}.json.999.tmp`), '{}');

  await ledger.revalue({ action: 'preview', mode: 'force_all', prices: oldPrices, accountId: 'all', accounts, now });
  const filesAfter = await readdir(reviewsDir);
  assert.equal(filesAfter.some(f => f.startsWith(orphanId)), false, '无回执孤立预览产物必须被回收');
  assert.ok(filesAfter.includes(`${appliedPreview.previewId}.json`), '已应用回执必须保留');
  assert.ok(filesAfter.includes(`${appliedPreview.previewId}-before.sqlite`), '已应用备份必须保留以便撤销');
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
    upsertLedger: () => { upserted += 1; },
    getLedgerEvent: () => undefined,
    setFileCacheEntry: () => { cachedSet += 1; },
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

test('R4-1: apply 写回执遭遇 EACCES 后再连续创建 6 次新 preview，revalue_journal 保护原备份不被轮转删除并可撤销', async (t) => {
  const dir = await createSandbox(t, 'gb-r4-journal-protect-');
  const now = Math.floor(Date.now() / 1000);
  const oldPrices = { 'gemini-4-neon': { model: 'gemini-4-neon', input: 1, output: 1, cached: 0 } };
  const newPrices = { 'gemini-4-neon': { model: 'gemini-4-neon', input: 2, output: 2, cached: 0 } };
  const accounts = [{ id: 'acc-1', email: 'acc1@example.invalid', name: 'A1' }];

  const ledger = new UsageLedger(dir);
  await ledger.save([
    {
      event_key: shaKey('r4-j1'),
      source_id: 's1',
      model: 'gemini-4-neon',
      input_tokens: 1000,
      output_tokens: 0,
      cached_tokens: 0,
      total_tokens: 1000,
      timestamp_seconds: now - 300,
    },
  ], { billingPrices: oldPrices });
  await ledger.close(5000);

  const dbPath = join(dir, 'usage-ledger-v2.sqlite');
  const reviewsDir = join(dir, 'ledger-reviews');
  const db = new DatabaseSync(dbPath);
  t.after(() => db.close());

  const mirrorPath = join(dir, 'usage-rate-locks.json');
  const sourceMirror = JSON.stringify({ version: 1, entries: {} });
  await writeFile(mirrorPath, sourceMirror);
  const targetPreview = revalueLedger(db, dbPath, { action: 'preview', mode: 'force_all', prices: newPrices, accountId: 'all', accounts, now });
  const transition = action => revalueLedger(db, dbPath, {
    action, previewId: targetPreview.previewId, confirmed: true, prices: newPrices, accountId: 'all', accounts, now,
  });
  assert.throws(() => denyReceiptWrite(reviewsDir, () => transition('apply')), { code: 'EACCES' });
  const appliedMirror = await readFile(mirrorPath, 'utf8');
  assert.notEqual(appliedMirror, sourceMirror);
  const journal = JSON.parse(db.prepare("SELECT value FROM ledger_meta WHERE key='revalue_journal'").get().value);
  assert.equal(journal.appliedRateDigest, createHash('sha256').update(appliedMirror).digest('hex'));

  // 连续生成 6 次新预览（超出最多保留 4 个旧预览的轮转上限）
  for (let i = 0; i < 6; i++) {
    revalueLedger(db, dbPath, {
      action: 'preview',
      mode: 'force_all',
      prices: { 'gemini-4-neon': { model: 'gemini-4-neon', input: 3 + i, output: 3, cached: 0 } },
      accountId: 'all',
      accounts,
      now,
    });
  }

  // 原受保护的 targetPreview 回执与备份绝不得被轮转淘汰
  const files = await readdir(reviewsDir);
  assert.ok(files.includes(`${targetPreview.previewId}.json`), '受 revalue_journal 保护的回执不得被预览轮转删除');
  assert.ok(files.includes(`${targetPreview.previewId}-before.sqlite`), '受 revalue_journal 保护的撤销备份不得被轮转删除');

  // An interrupted restore still preserves the receipt and can be re-run independently.
  assert.throws(() => denyReceiptWrite(reviewsDir, () => transition('restore')), { code: 'EACCES' });
  assert.equal(await readFile(mirrorPath, 'utf8'), sourceMirror);
  for (let i = 0; i < 6; i++) revalueLedger(db, dbPath, { action: 'preview', prices: newPrices, accounts, now });
  const restored = transition('restore');
  assert.ok(Math.abs(restored.after - 0.001) < 1e-9);
  const agg = aggregateLedger(db, { prices: oldPrices, accountId: 'all', accounts, now, cacheKey: 'r4-restored' });
  assert.ok(Math.abs(agg.all_time.estimated_usd - 0.001) < 1e-9);
});

test('R4-2: 无间隙连续前景请求超过饥饿阈值时，队列直接预约有界补建步并持续推进至完工', async (t) => {
  const dir = await createSandbox(t, 'gb-r4-starve-');
  const now = Math.floor(Date.now() / 1000);
  const prices = { 'gemini-4-neon': { model: 'gemini-4-neon', input: 2, output: 12, cached: 0.2 } };
  const accounts = [{ id: 'acc-1', email: 'acc1@example.invalid', name: 'A1' }];

  const ledger = new UsageLedger(dir);
  t.after(async () => { await ledger.close(5000); });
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
  const indexedCountDuring = await withReadOnlyLedgerDb(
    join(dir, 'usage-ledger-v2.sqlite'),
    (checkDuring) => Number(checkDuring.prepare('SELECT COUNT(*) AS n FROM events WHERE is_superseded = 0').get()?.n ?? 0),
  );
  assert.equal(indexedCountDuring, 800, `v3 单表在持续前景请求下应保持全部 800 行就绪，实测 ${indexedCountDuring}`);

  // 空闲后自动完成至 800/800
  let synced = false;
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 80));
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




test('revalue rejects external mirror drift without writing, validates recovery digests and cleans same-ID receipt temps', async t => {
  const dir = await createSandbox(t);
  const ledger = new UsageLedger(dir);
  t.after(() => ledger.close());
  const key = shaKey('mirror-observed');
  const rate = (input) => ({ model: 'audit-model', input, output: 0, cached: 0 });
  const old = rate(2), prices = { 'audit-model': rate(4) };
  const now = Math.floor(Date.now() / 1000);
  await ledger.save([{ event_key: key, source_id: 'source', model: 'audit-model', input_tokens: 1000,
    output_tokens: 0, cached_tokens: 0, total_tokens: 1000, timestamp_seconds: now - 30 }], { billingPrices: { 'audit-model': old } });
  const path = join(dir, 'usage-rate-locks.json');
  const mirror = usd => JSON.stringify({ version: 1, profiles: [old], entries: { [key]: { p: 0, usd } } });
  const review = join(dir, 'ledger-reviews');
  const options = { prices, accounts: [], now };
  await writeFile(path, mirror(.002));
  const { previewId } = await ledger.revalue({ ...options, action: 'preview' });
  const run = action => ledger.revalue({ ...options, action, previewId, confirmed: true });
  await writeFile(path, mirror(.099));
  await assert.rejects(run('apply'));
  assert.equal(await readFile(path, 'utf8'), mirror(.099));
  assert.equal((await ledger.locks())[key].usd, .002);
  await writeFile(path, mirror(.002));
  const receiptPath = join(review, previewId + '.json');
  const orphan = receiptPath + '.stale.tmp';
  await writeFile(orphan, 'interrupted receipt');
  await ledger.revalue({ ...options, action: 'preview' });
  await assert.rejects(stat(orphan), { code: 'ENOENT' });
  await run('apply');
  const applied = await readFile(path);
  const digest = createHash('sha256').update(applied).digest('hex');
  const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
  const db = new DatabaseSync(ledger.path, { readOnly: true });
  try {
    assert.equal(receipt.appliedRateDigest, digest);
    const journal = JSON.parse(db.prepare("SELECT value FROM ledger_meta WHERE key='revalue_journal'").get().value);
    assert.equal(journal.appliedRateDigest, digest);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3);
  } finally { db.close(); }
  await writeFile(path, mirror(.123));
  for (const action of ['apply', 'restore']) await assert.rejects(run(action));
  assert.equal(await readFile(path, 'utf8'), mirror(.123));
  await writeFile(path, applied);
  await writeFile(orphan, 'interrupted restore');
  await run('restore');
  await assert.rejects(stat(orphan), { code: 'ENOENT' });
  assert.equal(await readFile(path, 'utf8'), mirror(.002));
  await run('restore');
});

test('legacy fee mirror over 64 MiB preserves the original and reports the bound in both locales', async t => {
  const { open } = await import('node:fs/promises');
  const { getActiveLocale, setActiveLocale } = await import('../dist/i18n.js');
  const dir = await createSandbox(t);
  const ledger = new UsageLedger(dir);
  const locale = getActiveLocale();
  t.after(async () => { setActiveLocale(locale); await ledger.close(); });
  const now = Math.floor(Date.now() / 1000);
  await ledger.save([{ event_key: shaKey('oversize'), source_id: 'source', model: 'fixture',
    input_tokens: 1, output_tokens: 0, cached_tokens: 0, total_tokens: 1, timestamp_seconds: now }]);
  const path = join(dir, 'usage-rate-locks.json');
  const length = 64 * 1024 * 1024 + 1;
  const file = await open(path, 'w');
  try { await file.truncate(length); } finally { await file.close(); }
  for (const language of ['en', 'zh-Hans']) {
    setActiveLocale(language);
    const ops = { now, accounts: [], prices: {} };
    const error = e => /64 MiB/.test(e.message) && !/preview|预览/i.test(e.message);
    await assert.rejects(ledger.aggregate(ops), error);
    await assert.rejects(ledger.revalue({ ...ops, action: 'preview' }), error);
  }
  assert.equal((await stat(path)).size, length);
});

test('manual refresh observes same-inode restore with only rateRevision rolling back', async t => {
  const dir = await createSandbox(t);
  const seeded = new UsageLedger(dir);
  const now = Math.floor(Date.now() / 1000);
  const key = shaKey('fee-only-restore');
  const model = 'gemini-4-neon';
  const prices = input => ({ [model]: { model, input, output: 0, cached: 0 } });
  await seeded.save([{ event_key: key, source_id: 'fixture', model, input_tokens: 1000,
    output_tokens: 0, cached_tokens: 0, total_tokens: 1000, timestamp_seconds: now - 30 }], { billingPrices: prices(2) });
  await seeded.close();
  const checkpoint = () => {
    const db = new DatabaseSync(seeded.path);
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } finally { db.close(); }
  };
  checkpoint();
  const backup = await readFile(seeded.path);
  const manager = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'empty') });
  t.after(() => manager.shutdown());
  await manager.savePricingTable(prices(4));
  const { previewId } = await manager.previewRevalueHistory();
  await manager.revalueHistory(true, { previewId });
  assert.equal((await manager.getUsageSummary(true)).all_time.estimated_usd, .004);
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
  assert.equal((await manager.getUsageSummary(true)).all_time.estimated_usd, .002);
});

test('scan cancellation after the final nonempty/empty await never writes an event, cache update, or receipt', async t => {
  const fs = (await import('node:fs/promises')).default;
  const dir = await createSandbox(t);
  const populated = join(dir, 'full.db');
  const empty = join(dir, 'empty.db');
  const now = Math.floor(Date.now() / 1000);
  createConversationDb(populated, { timestampSec: now - 10 });
  const db = new DatabaseSync(empty);
  db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB);');
  db.close();
  for (const [path, isEmpty] of [[populated, false], [empty, true]]) {
    const ac = new AbortController();
    const writes = [];
    const ctx = {
      discoveredStats: new Map(), fileCache: new Map(),
      loadUsageLedger: async () => { if (!isEmpty) ac.abort(); },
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

test('deleting the ledger directory after backfill checks the file never recreates it', async t => {
  const { Worker } = await import('node:worker_threads');
  const dir = await createSandbox(t);
  const ledger = new UsageLedger(dir);
  await ledger.save([{ event_key: 'backfill-delete', source_id: 'fixture', model: 'fixture', input_tokens: 1, output_tokens: 0,
    cached_tokens: 0, total_tokens: 1, timestamp_seconds: 1750000000 }]);
  await ledger.close();
  const worker = new Worker(`
    const { workerData } = require('node:worker_threads');
    const fs = require('node:fs');
    const stat = fs.lstatSync;
    fs.lstatSync = (path, ...rest) => {
      const result = stat(path, ...rest);
      if (path === workerData.path) fs.rmSync(workerData.dir, { recursive: true, force: true });
      return result;
    };
    require('node:module').syncBuiltinESMExports();
    import(workerData.module);
  `, { eval: true, workerData: { path: ledger.path, dir, module: new URL('../dist/usage-ledger-worker.js', import.meta.url).href } });
  t.after(() => worker.terminate());
  const reply = await new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.postMessage({ id: 'backfill', path: ledger.path, legacyPath: join(dir, 'usage-ledger.json'), operation: 'backfill-index-step' });
  });
  assert.deepEqual(reply, { id: 'backfill', ok: true, value: { done: true, processed: 0, ready: false } });
  await assert.rejects(stat(dir), { code: 'ENOENT' });
});

test('status environment deltas reject a previous process instance with an identical revision', () => {
  const old = new EnvironmentRegistry(), restarted = new EnvironmentRegistry();
  const rev = old.getRevision();
  assert.equal(restarted.getRevision(), rev);
  assert.notEqual(old.instanceId, restarted.instanceId);
  assert.equal(old.matchesStatusRevision(rev, old.instanceId), true);
  assert.equal(restarted.matchesStatusRevision(rev, old.instanceId), false);
  assert.equal(restarted.matchesStatusRevision(rev, restarted.instanceId), true);
  assert.equal(restarted.matchesStatusRevision(rev, undefined), true, 'legacy numeric handshake');
  assert.equal(restarted.matchesStatusRevision(rev + 1, restarted.instanceId), false);
});

test('bilingual release README carries dynamic release badge, latest support bound, browser E2E prerequisite and export-masking guarantee without conflict markers', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const { getLatestSupportedBundleVersion } = await import('../dist/bundle.js');
  const latestSupported = getLatestSupportedBundleVersion();
  const version = pkg.version;
  assert.ok(typeof version === 'string' && version.length > 0);
  assert.ok(typeof latestSupported === 'string' && latestSupported.length > 0);
  const expectations = [
    ['README.md', /request-log exports/],
    ['README_ZH.md', /请求明细导出/],
  ];
  for (const [name, exportPattern] of expectations) {
    const content = await readFile(new URL(`../${name}`, import.meta.url), 'utf8');
    assert.doesNotMatch(content, /^(<<<<<<<|=======|>>>>>>>)/m);
    assert.equal(content.includes('**GravityBox v1.3.0**'), false, `${name} still mentions **GravityBox v1.3.0**`);
    for (const match of content.matchAll(/\*\*GravityBox\s+v?(\d+\.\d+\.\d+)\*\*/gi)) {
      assert.equal(match[1], version, `${name} contains stale inline version **GravityBox v${match[1]}**`);
    }
    assert.ok(
      content.includes('img.shields.io/github/v/release/Enzoo404/gravitybox'),
      `${name} missing dynamic release badge`,
    );
    assert.ok(content.includes(latestSupported), `${name} missing ${latestSupported} supported bundle upper bound`);
    assert.ok(content.includes('node tools/setup-test-browser.mjs'), `${name} missing setup-test-browser prerequisite`);
    assert.match(content, exportPattern);
  }
});

test('release docs specify single-week timing and manual Scoop dispatch; packaging pins and verifies checkout', async () => {
  for (const [file, patterns] of [
    ['CHANGELOG.md', [/10 万条账本索引就绪后的单周热筛选基准为 5–15 ms/]],
    ['tools/scoop/README.md', [/GITHUB_TOKEN/, /workflow_dispatch/, /PAT/]],
    ['.github/workflows/package-windows.yml', [/inputs\.ref \|\| github\.ref/, /git rev-parse --verify HEAD/, /Checked-out commit/, /GITHUB_STEP_SUMMARY/]],
  ]) {
    const content = await readFile(new URL('../' + file, import.meta.url), 'utf8');
    for (const pattern of patterns) assert.match(content, pattern);
  }
});

async function loadWindowsContract(name, dependency) {
  const ts = (await import('typescript')).default;
  const src = await readFile(new URL('../windows/app/src/lib/' + name + '.ts', import.meta.url), 'utf8');
  const js = ts.transpileModule(dependency ? src.replace("'./csv'", JSON.stringify(dependency)) : src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return 'data:text/javascript;base64,' + Buffer.from(js).toString('base64');
}

test('Windows aborts a pending commit and rejects missing first/subsequent snapshot metadata', async () => {
  const { exportUsageEventsStream } = await import(await loadWindowsContract('usage-log-export', await loadWindowsContract('csv')));
  const email = 'private-fixture@example.invalid';
  const response = { total: 1, snapshot_id: 'fixture', generated_at: 1750000000, rows: [{ account_email: email, nested: { ownerEmail: email }, total_tokens: 1 }] };
  const options = {
    targetPath: 'fixture.json', format: 'json', period: 'all', query: '', defaultScope: 'All',
    environmentId: 'all', accountId: 'all', initialSnapshotId: 'fixture', pageSize: 1,
    messages: { snapshotChanged: 'snapshot changed', incomplete: () => 'incomplete', cancelled: 'cancelled' },
  };
  let start, finish, cancelled;
  const started = new Promise(resolve => { start = resolve; });
  const finished = new Promise(resolve => { finish = resolve; });
  const abortCalled = new Promise(resolve => { cancelled = resolve; });
  const ac = new AbortController();
  let aborts = 0;
  const run = exportUsageEventsStream({
    ...options, signal: ac.signal, fetchPage: async () => response,
    stream: { open: async () => 'id', write: async () => {}, commit: async () => { start(); await finished; },
      abort: async () => { aborts++; cancelled(); } },
  });
  await started;
  ac.abort();
  await abortCalled;
  finish();
  await assert.rejects(run, /cancelled/);
  assert.equal(aborts, 1);

  for (const key of ['snapshot_id', 'generated_at']) {
    for (const missingPage of [0, 1]) {
      let page = 0, abort = 0;
      await assert.rejects(exportUsageEventsStream({
        ...options,
        fetchPage: async () => ({ ...response, total: 2, ...(page++ === missingPage ? { [key]: undefined } : {}) }),
        stream: { open: async () => 'id', write: async () => {}, commit: async () => assert.fail('committed missing metadata'),
          abort: async () => { abort++; } },
      }), /snapshot changed/);
      assert.equal(abort, 1);
    }
  }

  for (const masked of [true, false]) {
    let text = '';
    const out = await exportUsageEventsStream({
      ...options, fetchPage: async () => response,
      maskAccountText: masked ? value => value.replaceAll(email, 'masked') : undefined,
      stream: { open: async () => 'id', write: async (_, chunk) => { text += chunk; }, commit: async () => {},
        abort: async () => assert.fail('aborted valid stream') },
    });
    assert.equal(out.count, 1);
    const row = JSON.parse(text).rows[0];
    assert.equal(row.account_email, masked ? '•••' : email);
    assert.equal(row.nested.ownerEmail, masked ? '•••' : email);
    assert.equal(row.total_tokens, 1);
  }
  assert.match(await readFile(new URL('../windows/app/src/sheets/UsageLogModal.tsx', import.meta.url), 'utf8'),
    /listenEvent\('main-window-hidden',[\s\S]{0,140}exportAbortRef\.current\?\.abort/);
});

test('Windows rejects stale force and Dashboard period replies, including after fixed-period eviction', async () => {
  const { UsageCacheCoordinator } = await import(await loadWindowsContract('usage-cache-state'));
  const coord = new UsageCacheCoordinator({ maxEntries: 4 });
  const scopes = { isAllEnv: true, isAllAcc: true };
  const force = coord.beginRequest('today', 'today', true);
  const dashboard = coord.beginDashboardRequest();
  const week = coord.beginRequest('7d', '7d', false);
  const weekRow = { summary: { requestCount: 7 } };
  const oldRow = { summary: { requestCount: 1 } };
  coord.commitSuccess(week, weekRow, { ...scopes, remoteSyncRevision: 2 });
  const custom = coord.beginRequest('custom:fixture', 'custom', false);
  coord.commitSuccess(custom, weekRow, { ...scopes, remoteSyncRevision: 2 });
  const forced = coord.commitSuccess(force, { ...oldRow, periods: { '7d': oldRow } }, { ...scopes, remoteSyncRevision: 1 });
  assert.equal(forced.acceptedPeriods['7d'], undefined);
  assert.equal(coord.cache.get('7d').data, weekRow);
  assert.equal(coord.cache.get('custom:fixture').data, weekRow);
  for (let index = 0; index < 5; index++) {
    const token = coord.beginRequest('custom:' + index, 'custom', false);
    coord.commitSuccess(token, oldRow, { ...scopes, remoteSyncRevision: 2 });
  }
  assert.equal(coord.cache.has('7d'), false);
  assert.deepEqual(coord.commitDashboardPeriods(dashboard, { '7d': oldRow }, 1), {});
  const freshDashboard = coord.beginDashboardRequest();
  assert.equal(coord.commitDashboardPeriods(freshDashboard, { '7d': weekRow }, 3)['7d'], weekRow);
  assert.match(
    (await readFile(new URL('../windows/app/src/context/AppContext.tsx', import.meta.url), 'utf8')) +
      '\n' +
      (await readFile(new URL('../windows/app/src/context/useBackendQueries.ts', import.meta.url), 'utf8')),
    /commitDashboardPeriods\(usageToken,/,
  );
});

test('[01] SQLite v2 两列旧写入往返及过渡库别名序号保留', async t => {
  const dir = await createSandbox(t);
  const now = Math.floor(Date.now() / 1000);
  const event = (name) => ({ event_key: shaKey(name), source_id: 'fixture', model: 'gemini-4-neon',
    input_tokens: 10, output_tokens: 2, cached_tokens: 0, total_tokens: 12, timestamp_seconds: now - 30 });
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
  fixture.prepare('INSERT INTO events VALUES(?,?,NULL,?,?)').run(first.event_key, first.timestamp_seconds, first.model, JSON.stringify(first));
  fixture.prepare('INSERT OR REPLACE INTO event_aliases VALUES(?,?)').run(legacy, first.event_key);
  fixture.close();

  await known.save([second]);
  await known.recycleWorker();
  const rollback = new DatabaseSync(known.path);
  const insert = rollback.prepare('INSERT OR REPLACE INTO event_aliases VALUES(?,?)');
  insert.run(legacy, first.event_key);
  insert.run(shaKey('rollback-alias'), third.event_key);
  rollback.prepare('INSERT INTO events(event_key,timestamp,source_id,model,input_tokens,output_tokens,cached_tokens,total_tokens,is_synthetic,is_superseded) VALUES(?,?,?,?,?,?,?,?,0,0)').run(
    third.event_key, third.timestamp_seconds, third.source_id, third.model, third.input_tokens, third.output_tokens, third.cached_tokens, third.total_tokens,
  );
  rollback.prepare('INSERT INTO event_revisions(event_key,timestamp,payload) VALUES(?,?,?)').run(third.event_key, third.timestamp_seconds, JSON.stringify(third));
  rollback.close();

  const options = { prices: {}, accounts: [], now };
  const snapshot = await known.aggregate(options);
  while (!(await known.backfillEventIndexStep()).ready) {}
  const page = await known.events({ snapshot: snapshot.ledger_snapshot, period: 'all', query: '', offset: 0, limit: 10 });
  assert.equal(snapshot.all_time.totals.total_tokens, 36);
  assert.equal(page.total, 3);
  assert.equal(page.rows.length, 3);

  await known.recycleWorker();
  const transitional = new DatabaseSync(known.path);
  transitional.exec('DROP TRIGGER alias_sequence_on_insert; DROP TRIGGER alias_sequence_on_delete; DROP TRIGGER IF EXISTS v3_events_superseded_on_alias_insert; DROP TRIGGER IF EXISTS v3_events_superseded_on_alias_delete; DROP TRIGGER IF EXISTS v3_events_superseded_on_alias_update; ALTER TABLE event_aliases ADD COLUMN created_seq INTEGER NOT NULL DEFAULT 0');
  transitional.prepare('UPDATE event_aliases SET created_seq=41 WHERE legacy_key=?').run(legacy);
  transitional.close();
  await known.aggregate(options);
  await known.recycleWorker();
  const migrated = new DatabaseSync(known.path);
  try {
    assert.equal(migrated.prepare('PRAGMA user_version').get().user_version, 3);
    assert.deepEqual(migrated.prepare('PRAGMA table_info(event_aliases)').all().map(c => c.name), ['legacy_key', 'event_key']);
    assert.equal(migrated.prepare('SELECT created_seq FROM event_alias_sequences WHERE legacy_key=?').get(legacy).created_seq, 41);
    migrated.prepare('INSERT OR REPLACE INTO event_aliases VALUES(?,?)').run(legacy, third.event_key);
    assert.equal(migrated.prepare('SELECT created_seq FROM event_alias_sequences WHERE legacy_key=?').get(legacy), undefined);
  } finally {
    migrated.close();
  }
});

test('[04] 小账本游标绑定快照、账号映射及筛选并保留 offset 分页', async t => {
  const dir = await createSandbox(t);
  const ledger = new UsageLedger(dir);
  const now = Math.floor(Date.now() / 1000);
  const alpha = 'alpha@example.invalid', beta = 'beta@example.invalid';
  await ledger.save([alpha, alpha, beta, beta].map((email, i) => ({
    event_key: shaKey(`memory-${i}`), source_id: 'fixture', account_email: email, account_confidence: 'observed',
    model: 'gemini-4-neon', input_tokens: i + 1, output_tokens: 10, cached_tokens: 0, total_tokens: i + 11, timestamp_seconds: now - i,
  })));
  await ledger.close();
  const manager = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'gemini') });
  t.after(() => manager.shutdown());
  const accounts = [{ id: 'account-alpha', email: alpha }, { id: 'account-beta', email: beta }];
  manager.setKnownAccounts(accounts);
  const summary = await manager.getUsageSummary(true);
  const page = (offset, cursor, accountId = accounts[0].id, period = 'all', query = '') =>
    manager.getUsageEvents(period, query, offset, 1, summary.snapshot_id, false, false, accountId, 'all', undefined, cursor);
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

test('[07] 仅手动 SSH 初次失败只探测一次，明确刷新可恢复', async t => {
  const dir = await createSandbox(t);
  const controller = new Controller({ appPath: join(dir, 'fixture.app'), profile: join(dir, 'profile'),
    dictionary: dictionaryFromEntries({}), hudEnabled: false, onStatus: () => {} });
  const targetId = 'fixture-remote';
  let calls = 0;
  let reply = { ok: false, reason: 'rpc_error' };
  controller.pages.set(targetId, { targetId, sourceKind: 'remote', remoteKey: targetId,
    environmentId: 'ssh:fixture', hostLabel: 'fixture', url: 'https://127.0.0.1:44139/',
    rpcClient: { probeUserAndQuota: async () => { calls++; return reply; } } });
  for (let n = 0; n < 3; n++) {
    const [remote] = await controller.probeRemoteSessions({ onlyUnobserved: true });
    assert.equal(remote.observedAt, null);
    assert.equal(remote.initialProbeAttempted, true);
  }
  assert.equal(calls, 1);
  reply = { ok: true, data: { email: 'fixture@example.invalid', quota: null } };
  const [remote] = await controller.probeRemoteSessions({ onlyUnobserved: true, force: true });
  assert.equal(calls, 2);
  assert.ok(remote.observedAt);
  controller.pages.get(targetId).url = 'https://127.0.0.1:44140/';
  await controller.probeRemoteSessions({ onlyUnobserved: true });
  assert.equal(calls, 3);
});

test('[3-01] 仅手动模式口径统一（缺配置默认手动、5->0 零滞后）且新 SSH 首次被动探测零 RetrieveUserQuotaSummary', async t => {
  const vm = await import('node:vm');
  const dir = await createSandbox(t, 'gb-closure-301-');
  const accountsManager = new AccountsManager(dir);

  // ① 无 config.json 与缺失 quotaRefreshMinutes 字段时均默认返回 true（仅手动）
  assert.equal(isManualOnlyQuotaRefreshConfiguredFor(accountsManager), true, '无 config.json 时必须默认仅手动');
  const cfgPath = join(dir, 'config.json');
  await writeFile(cfgPath, JSON.stringify({ hudEnabled: true }));
  assert.equal(isManualOnlyQuotaRefreshConfiguredFor(accountsManager), true, '缺少 quotaRefreshMinutes 字段时必须默认仅手动');

  // ② 5 -> 0 切换立即生效（无 2000ms 时间缓存滞后）
  await writeFile(cfgPath, JSON.stringify({ quotaRefreshMinutes: 5 }));
  assert.equal(isManualOnlyQuotaRefreshConfiguredFor(accountsManager), false, 'quotaRefreshMinutes=5 时应启用自动刷新');
  await writeFile(cfgPath, JSON.stringify({ quotaRefreshMinutes: 0 }));
  assert.equal(isManualOnlyQuotaRefreshConfiguredFor(accountsManager), true, '5 -> 0 切换必须立即生效，不得有 2s 缓存滞后');

  // ③ 0 模式下新 SSH 首次被动探测仅发 GetUserStatus、RetrieveUserQuotaSummary=0，且显式手动刷新可正常拉配额
  const invokedMethods = [];
  const fakeWindow = {
    localStorage: { getItem: () => 'csrf-301' },
    fetch: async (url) => {
      const urlStr = String(url);
      if (urlStr.includes('GetUserStatus')) {
        invokedMethods.push('GetUserStatus');
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              userStatus: {
                email: 'ssh-301@example.invalid',
                name: 'SSH 301',
                userTier: { name: 'Google AI Pro' },
                cascadeModelConfigData: {
                  clientModelConfigs: [
                    {
                      modelOrAlias: { model: 'gemini-4-neon' },
                      label: 'Gemini 4 Neon',
                      quotaInfo: { remainingFraction: 0.75, resetTime: '2026-12-03T12:00:00Z' },
                    },
                  ],
                },
              },
            };
          },
        };
      }
      if (urlStr.includes('RetrieveUserQuotaSummary')) {
        invokedMethods.push('RetrieveUserQuotaSummary');
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              groups: [
                {
                  displayName: 'Gemini Models',
                  buckets: [{ window: 'WINDOW_5_HOUR', remainingFraction: 0.75, resetTime: '2026-12-03T12:00:00Z' }],
                },
              ],
            };
          },
        };
      }
      return { ok: false, status: 404, async json() { return {}; } };
    },
    AbortController, Date, Object, Array, Number, String, Boolean, JSON, Math, setTimeout, clearTimeout,
  };
  const rpcClient = new SshRemoteRpcClient({
    cdp: { evaluate: async (expr) => vm.runInNewContext(expr, fakeWindow) },
    getContextId: () => 1,
  });

  const controller = new Controller({
    appPath: join(dir, 'fixture.app'),
    profile: join(dir, 'profile'),
    dictionary: dictionaryFromEntries({}),
    hudEnabled: false,
    onStatus: () => {},
  });
  const targetId = 'ssh-301-target';
  controller.pages.set(targetId, {
    targetId,
    sourceKind: 'remote',
    remoteKey: targetId,
    environmentId: 'ssh:box301',
    hostLabel: 'box301',
    url: 'https://127.0.0.1:44301/',
    contextId: 1,
    rpcClient,
  });

  // 首次被动探测（仅身份）：只发 GetUserStatus，绝不发 RetrieveUserQuotaSummary，不伪造 observedAt/quota
  const [first] = await controller.probeRemoteSessions({ onlyUnobserved: true, includeQuota: false });
  assert.equal(first.email, 'ssh-301@example.invalid');
  assert.equal(first.initialProbeAttempted, true);
  assert.equal(first.observedAt, null, '仅身份探测不得伪造配额 observedAt');
  assert.equal(first.quota, null);
  assert.deepEqual(invokedMethods, ['GetUserStatus']);

  // 重复被动探测（仅手动模式后续轮询）：不再发任何 RPC
  await controller.probeRemoteSessions({ onlyUnobserved: true, includeQuota: false });
  assert.deepEqual(invokedMethods, ['GetUserStatus']);

  // 显式手动刷新（force: true, includeQuota: true）：正常发 GetUserStatus + RetrieveUserQuotaSummary 并更新配额
  const [manual] = await controller.probeRemoteSessions({ force: true, includeQuota: true });
  assert.ok(manual.observedAt, '显式手动刷新后应记录 observedAt');
  assert.ok(manual.quota?.models?.length > 0, '显式手动刷新后应填充远端配额模型');
  assert.equal(invokedMethods.filter(m => m === 'RetrieveUserQuotaSummary').length, 1);

  // 重连（origin 变化）后在仅手动模式下做仅身份探测：不得清空既有配额快照，且 RetrieveUserQuotaSummary 仍为 1
  const savedQuotaCount = manual.quota.models.length;
  controller.pages.get(targetId).url = 'https://127.0.0.1:44302/';
  const [reconnected] = await controller.probeRemoteSessions({ onlyUnobserved: true, includeQuota: false });
  assert.equal(reconnected.email, 'ssh-301@example.invalid');
  assert.equal(reconnected.quota?.models?.length, savedQuotaCount, '重连仅身份探测绝不得清空既有配额快照');
  assert.equal(invokedMethods.filter(m => m === 'RetrieveUserQuotaSummary').length, 1);
});

test('[08] 收口回归：purge-forked-clones 连带清理旧别名行、deleteSelfAlias 补写索引且空库与整万行同步建索引就绪', async t => {
  const dir = await createSandbox(t, 'gb-closure-ledger-');
  const ledger = new UsageLedger(dir);
  t.after(() => ledger.close());
  const now = Math.floor(Date.now() / 1000);
  const legacyKey = shaKey('clone-legacy');
  const activeKey = shaKey('clone-active');
  const revivedKey = shaKey('revived-self');
  const olderTarget = shaKey('older-without-source');

  await ledger.save([
    { event_key: legacyKey, db_file: 'forked.db', generation_index: 5, model: 'gemini-4-neon', input_tokens: 100, output_tokens: 20, cached_tokens: 0, total_tokens: 120, timestamp_seconds: now - 10 },
    { event_key: activeKey, legacy_event_key: legacyKey, source_id: 'src-clone', db_file: 'forked.db', generation_index: 5, model: 'gemini-4-neon', input_tokens: 100, output_tokens: 20, cached_tokens: 0, total_tokens: 120, timestamp_seconds: now - 10 },
    { event_key: revivedKey, source_id: 'src-revived', model: 'gemini-4-neon', input_tokens: 50, output_tokens: 10, cached_tokens: 0, total_tokens: 60, timestamp_seconds: now - 5 },
    { event_key: olderTarget, model: 'gemini-4-neon', input_tokens: 50, output_tokens: 10, cached_tokens: 0, total_tokens: 60, timestamp_seconds: now - 5 },
  ]);

  const dbForSync = new DatabaseSync(ledger.path);
  try {
    dbForSync.prepare('INSERT OR REPLACE INTO event_aliases(legacy_key, event_key) VALUES(?, ?)').run(revivedKey, olderTarget);
    // Simulate a legacy cross-source alias without db_file/generation_index matching
    dbForSync.prepare("UPDATE events SET db_file='', generation_index=NULL WHERE event_key=?").run(legacyKey);
    const rev = Number(dbForSync.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get().n);
    assert.equal(ensureEventIndexSynced(dbForSync, rev), true);
  } finally {
    dbForSync.close();
  }

  // Delete forked clone: must also remove legacyKey from events so it never revives
  await ledger.purgeForkedClones([{ dbFile: 'forked.db', excludedGenIndices: [5] }]);
  // Save revivedKey with source_id and same data: deleteSelfAlias must reactivate is_superseded=0
  await ledger.save([
    { event_key: revivedKey, source_id: 'src-revived', model: 'gemini-4-neon', input_tokens: 50, output_tokens: 10, cached_tokens: 0, total_tokens: 60, timestamp_seconds: now - 5 },
  ]);

  const verifyDb = new DatabaseSync(ledger.path);
  try {
    assert.equal(verifyDb.prepare('SELECT COUNT(*) AS n FROM events WHERE event_key=?').get(legacyKey).n, 0);
    assert.equal(verifyDb.prepare('SELECT COUNT(*) AS n FROM events WHERE event_key=? AND is_superseded=0').get(revivedKey).n, 1);
  } finally {
    verifyDb.close();
  }

  // Empty DB and exact 10,000 rows batch boundary for ensureEventIndexSynced
  const emptyDb = new DatabaseSync(':memory:');
  emptyDb.exec(`
    CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp_seconds INTEGER NOT NULL, account_id TEXT, model TEXT NOT NULL, payload TEXT NOT NULL, observed_at INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE event_revisions(seq INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL, timestamp_seconds INTEGER NOT NULL, payload TEXT NOT NULL);
    CREATE TABLE event_aliases(legacy_key TEXT PRIMARY KEY, event_key TEXT NOT NULL);
    CREATE TABLE rate_locks(event_key TEXT PRIMARY KEY, unit_price TEXT NOT NULL, usd REAL NOT NULL);
  `);
  assert.equal(ensureEventIndexSynced(emptyDb, 0), true);
  emptyDb.close();

  const tenKDb = new DatabaseSync(':memory:');
  tenKDb.exec(`
    CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp_seconds INTEGER NOT NULL, account_id TEXT, model TEXT NOT NULL, payload TEXT NOT NULL, observed_at INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE event_revisions(seq INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL, timestamp_seconds INTEGER NOT NULL, payload TEXT NOT NULL);
    CREATE TABLE event_aliases(legacy_key TEXT PRIMARY KEY, event_key TEXT NOT NULL);
    CREATE TABLE rate_locks(event_key TEXT PRIMARY KEY, unit_price TEXT NOT NULL, usd REAL NOT NULL);
  `);
  tenKDb.exec('BEGIN');
  const insEv = tenKDb.prepare('INSERT INTO events VALUES(?,?,?,?,?,0)');
  const insRev = tenKDb.prepare('INSERT INTO event_revisions(event_key,timestamp_seconds,payload) VALUES(?,?,?)');
  for (let i = 0; i < 10_000; i++) {
    const k = i.toString(16).padStart(64, '0');
    const p = JSON.stringify({ event_key: k, model: 'gemini-4-neon', input_tokens: 1, output_tokens: 1, cached_tokens: 0, total_tokens: 2, timestamp_seconds: now });
    insEv.run(k, now, null, 'gemini-4-neon', p);
    insRev.run(k, now, p);
  }
  tenKDb.exec('COMMIT');
  assert.equal(ensureEventIndexSynced(tenKDb, 10_000), true);
  tenKDb.close();
});

test('[09] 收口回归：大账本缓存键复用 ledger.renew，配额签名感知 quotaGroups/familyModelQuota，HUD 对比度 fail-closed 拦截透明色并支持 hsl()', async t => {
  const dir = await createSandbox(t, 'gb-closure-misc-');
  const ledger = new UsageLedger(dir);
  const now = Math.floor(Date.now() / 1000);
  const batch = [];
  for (let i = 0; i < 50_001; i++) {
    batch.push({
      event_key: (i + 1).toString(16).padStart(64, '0'),
      source_id: 'large-renew',
      model: 'gemini-4-neon',
      input_tokens: 10,
      output_tokens: 5,
      cached_tokens: 0,
      total_tokens: 15,
      timestamp_seconds: now - 30,
    });
    if (batch.length === 5000 || i === 50_000) {
      await ledger.save(batch.splice(0));
    }
  }
  await ledger.close();

  const mgr = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'gemini') });
  t.after(() => mgr.shutdown());
  const first = await mgr.getUsageSummary(true);
  let renewCalls = 0;
  const origRenew = mgr.ledger.renew.bind(mgr.ledger);
  mgr.ledger.renew = async snap => { renewCalls++; return origRenew(snap); };
  const second = await mgr.getUsageSummary(true);
  assert.equal(renewCalls, 1, '无变化大账本强刷必须命中 ledger.renew 快速复用通道');
  assert.equal(second.snapshot_id, first.snapshot_id);

  // EnvironmentRegistry quotaGroups / familyModelQuota sensitivity vs countdown invariance
  const reg = new EnvironmentRegistry();
  let currentGroupRemaining = 80;
  let currentModelRemaining = 80;
  let currentCountdown = '4h';
  const makeSnapshotInput = () => ({
    nowMs: 1_750_000_000_000,
    localAccount: {
      email: 'env-test@example.invalid',
      tier: 'PRO',
      observedAtSec: 1_750_000_000,
      quota: {
        last_updated: 1_750_000_000,
        subscription_tier: 'PRO',
        models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', percentage: 80, reset_time: '2026-12-01T12:00:00Z' }],
      },
    },
    localWindowCount: 1,
    remoteSessions: [],
    historicalEnvironments: [],
    getQuotaOverview: () => ({
      subscriptionTier: 'PRO',
      lastUpdated: 1_750_000_000,
      fiveHourRemaining: 80,
      weeklyRemaining: 90,
      resetTime: 1_750_018_000,
      resetCountdown: currentCountdown,
      models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', percentage: 80 }],
      projectedQuotaGroups: [
        {
          id: 'g1',
          remaining: currentGroupRemaining,
          resetCountdown: currentCountdown,
          windows: [{ window: '5h', remaining: currentGroupRemaining, resetCountdown: currentCountdown }],
        },
      ],
      familyModelQuota: { 'gemini-4-neon': currentModelRemaining },
    }),
  });
  const snap1 = reg.buildSnapshot(makeSnapshotInput());
  currentCountdown = '3h 59m';
  const snapCountdown = reg.buildSnapshot(makeSnapshotInput());
  assert.equal(snapCountdown.environmentsRevision, snap1.environmentsRevision);
  currentGroupRemaining = 40;
  const snapGroupChanged = reg.buildSnapshot(makeSnapshotInput());
  assert.ok(snapGroupChanged.environmentsRevision > snap1.environmentsRevision);
  currentModelRemaining = 60;
  const snapModelChanged = reg.buildSnapshot(makeSnapshotInput());
  assert.ok(snapModelChanged.environmentsRevision > snapGroupChanged.environmentsRevision);

  // HUD parseCssColor hsl() & evaluateNativeThemeSync fail-closed for transparent secondary/muted foreground
  const { parseCssColor, HudInstance } = await import('../runtime/hud-instance.js');
  const hslParsed = parseCssColor('hsl(210 100% 50% / 0.5)');
  assert.ok(hslParsed && hslParsed.r === 0 && Math.abs(hslParsed.g - 127.5) < 0.01 && hslParsed.b === 255 && hslParsed.a === 0.5);

  const makeMockHud = (vars) => {
    const merged = { '--background': '#1e1e1e', '--card': '#1e1e1e', '--foreground': '#f4f4f6', ...vars };
    const fakeInstance = Object.create(HudInstance.prototype);
    fakeInstance.shadow = { querySelector: () => null, getElementById: () => null };
    fakeInstance.readThemeProbeStyles = () => null;
    fakeInstance.readRootCssVar = name => merged[name] ?? '';
    return fakeInstance;
  };
  assert.equal(makeMockHud({ '--secondary-foreground': 'transparent' }).evaluateNativeThemeSync(true), false);
  assert.equal(makeMockHud({ '--muted-foreground': 'rgba(255,255,255,0)' }).evaluateNativeThemeSync(true), false);
  assert.equal(makeMockHud({ '--secondary-foreground': 'hsl(0 0% 80%)', '--muted-foreground': 'hsl(0 0% 70%)' }).evaluateNativeThemeSync(true), true);
});

test('v1.3.1 final audit regressions: cursor fallback trim, revalue journal protection, HUD estimated stepCacheRatio, NSIS rescue, and Windows cache invalidation', async t => {
  // P1-4: idx cursor fallback to event_revisions must trim legacy account_email / account_id consistently
  const dir1 = await createSandbox(t, 'gb-v131-final-cursor-');
  const ledger1 = new UsageLedger(dir1);
  t.after(() => ledger1.close());
  const nowSec = Math.floor(Date.now() / 1000) - 600;
  const prices = { 'gemini-3.8-flash': { input: 0.001, output: 0.002, cached: 0.0002 } };
  await ledger1.save([
    {
      event_key: 'trim-ev-2',
      model: 'gemini-3.8-flash',
      input_tokens: 100,
      output_tokens: 50,
      cached_tokens: 0,
      total_tokens: 150,
      timestamp_seconds: nowSec - 10,
      account_id: 'acc-trim',
      account_email: 'user@example.invalid',
    },
    {
      event_key: 'trim-ev-1',
      model: 'gemini-3.8-flash',
      input_tokens: 100,
      output_tokens: 50,
      cached_tokens: 0,
      total_tokens: 150,
      timestamp_seconds: nowSec - 20,
      account_id: '\u00a0\u000b',
      account_email: '\u00a0ÄLICE@EXAMPLE.INVALID\u000c',
    },
    {
      event_key: 'trim-ev-unattr',
      model: 'gemini-3.8-flash',
      input_tokens: 60,
      output_tokens: 20,
      cached_tokens: 0,
      total_tokens: 80,
      timestamp_seconds: nowSec - 30,
      account_id: 12345,
      account_email: '\u00a0\u000b',
    },
  ], { billingPrices: prices });
  const db1 = new DatabaseSync(ledger1.path);
  try {
    ensureEventIndexSynced(db1);
    const agg1 = aggregateLedger(db1, { prices, accountId: 'acc-trim', accounts: [{ id: 'acc-trim', email: 'älice@example.invalid' }], now: nowSec + 60, cacheKey: 'trim-snap' });
    const page1 = ledgerEventPage(db1, {
      snapshot: agg1.ledger_snapshot,
      period: 'all',
      query: 'gemini-3.8-flash',
      accountId: 'acc-trim',
      targetEmail: 'älice@example.invalid',
      limit: 1,
      offset: 0,
    });
    assert.equal(page1.total, 2);
    assert.equal(page1.rows.length, 1);
    assert.ok(page1.next_cursor, 'first page should emit idx keyset cursor');
    // Append an unrelated event so snapshot revision falls behind current revision and triggers event_revisions fallback
    await ledger1.save([
      {
        event_key: 'unrelated-ev-3',
        model: 'claude-sonnet-4-6',
        input_tokens: 50,
        output_tokens: 10,
        cached_tokens: 0,
        total_tokens: 60,
        timestamp_seconds: nowSec,
        account_id: 'acc-someone-else',
        account_email: 'other@example.invalid',
      },
    ], { billingPrices: prices });
    const page2 = ledgerEventPage(db1, {
      snapshot: agg1.ledger_snapshot,
      period: 'all',
      query: 'gemini-3.8-flash',
      accountId: 'acc-trim',
      targetEmail: 'älice@example.invalid',
      limit: 1,
      offset: 1,
      cursor: page1.next_cursor,
    });
    assert.equal(page2.rows.length, 1, 'fallback event_revisions query must match NBSP/VT/FF and non-ASCII uppercase email');
    assert.equal(page2.rows[0].timestamp_seconds, nowSec - 20);
    assert.equal(page2.has_more, false);

    // Also verify unattributed fallback with NBSP/VT whitespace & numeric account_id
    const aggUnattr = aggregateLedger(db1, { prices, accountId: 'unattributed', accounts: [], now: nowSec + 60, cacheKey: 'unattr-snap' });
    // Append another event so aggUnattr snapshot falls behind and forces event_revisions fallback
    await ledger1.save([
      {
        event_key: 'unrelated-ev-4',
        model: 'claude-sonnet-4-6',
        input_tokens: 40,
        output_tokens: 10,
        cached_tokens: 0,
        total_tokens: 50,
        timestamp_seconds: nowSec + 5,
        account_id: 'acc-someone-else',
        account_email: 'other@example.invalid',
      },
    ], { billingPrices: prices });
    const unattrPage = ledgerEventPage(db1, {
      snapshot: aggUnattr.ledger_snapshot,
      period: 'all',
      query: 'gemini-3.8-flash',
      accountId: 'unattributed',
      limit: 10,
      offset: 0,
    });
    assert.equal(unattrPage.total, 1);
    assert.equal(unattrPage.rows.length, 1);
    assert.equal(unattrPage.rows[0].timestamp_seconds, nowSec - 30);
  } finally {
    db1.close();
  }

  // P1-5: second revalue apply must refuse to overwrite an unfinished revalue_journal,
  // but MUST allow subsequent revalue B after finished revalue A followed by normal ingestion updating rate mirror.
  const dir2 = await createSandbox(t, 'gb-v131-final-revalue-');
  const ledger2 = new UsageLedger(dir2);
  t.after(() => ledger2.close());
  const pricesA = { 'gemini-3.8-flash': { input: 0.002, output: 0.004, cached: 0.0005 } };
  const pricesB = { 'gemini-3.8-flash': { input: 0.003, output: 0.006, cached: 0.0005 } };
  await ledger2.save([
    {
      event_key: 'rev-ev-1',
      model: 'gemini-3.8-flash',
      input_tokens: 1_000_000,
      output_tokens: 0,
      cached_tokens: 0,
      total_tokens: 1_000_000,
      timestamp_seconds: nowSec - 100,
    },
  ], { billingPrices: { 'gemini-3.8-flash': { input: 0.001, output: 0.002, cached: 0.0002 } } });
  const db2 = new DatabaseSync(ledger2.path);
  try {
    const prevA = revalueLedger(db2, ledger2.path, { action: 'preview', mode: 'force_all', prices: pricesA, accountId: 'all', accounts: [], now: nowSec });
    const reviewsDir2 = join(dir2, 'ledger-reviews');
    assert.throws(() => denyReceiptWrite(reviewsDir2, () => revalueLedger(db2, ledger2.path, {
      action: 'apply', previewId: prevA.previewId, confirmed: true, prices: pricesA, accountId: 'all', accounts: [], now: nowSec,
    })), { code: 'EACCES' });
    const receiptAPath = join(reviewsDir2, `${prevA.previewId}.json`);
    const receiptAObj = JSON.parse(await readFile(receiptAPath, 'utf8'));
    assert.equal(receiptAObj.phase, undefined);

    const prevBBlocked = revalueLedger(db2, ledger2.path, { action: 'preview', mode: 'force_all', prices: pricesB, accountId: 'all', accounts: [], now: nowSec });
    assert.throws(
      () => revalueLedger(db2, ledger2.path, { action: 'apply', previewId: prevBBlocked.previewId, confirmed: true, prices: pricesB, accountId: 'all', accounts: [], now: nowSec }),
      /recovery|收口|恢复/i,
      'must reject applying a second revaluation while previous revalue_journal is unfinished',
    );
    assert.throws(
      () => revalueLedger(db2, ledger2.path, { action: 'restore', previewId: prevBBlocked.previewId, confirmed: true, prices: pricesB, accountId: 'all', accounts: [], now: nowSec }),
      /recovery|收口|恢复/i,
      'must reject restoring another previewId while previous revalue_journal is unfinished',
    );
    // Restore A, then cleanly apply A, delete completed receipt A (simulating rotated/missing old receipt), ingest a normal new event (updating external mirror), and verify B applies cleanly
    const restored = revalueLedger(db2, ledger2.path, { action: 'restore', previewId: prevA.previewId, confirmed: true, prices: pricesA, accountId: 'all', accounts: [], now: nowSec });
    assert.ok(Math.abs(restored.after - prevA.before) < 1e-9);
    const prevA2 = revalueLedger(db2, ledger2.path, { action: 'preview', mode: 'force_all', prices: pricesA, accountId: 'all', accounts: [], now: nowSec });
    revalueLedger(db2, ledger2.path, { action: 'apply', previewId: prevA2.previewId, confirmed: true, prices: pricesA, accountId: 'all', accounts: [], now: nowSec });
    await unlink(join(reviewsDir2, `${prevA2.previewId}.json`));
    // Normal ingestion appends a new locked event and updates usage-rate-locks.json
    await ledger2.save([
      {
        event_key: 'rev-ev-2',
        model: 'gemini-3.8-flash',
        input_tokens: 500_000,
        output_tokens: 0,
        cached_tokens: 0,
        total_tokens: 500_000,
        timestamp_seconds: nowSec - 50,
      },
    ], { billingPrices: pricesA });
    const prevBAllowed = revalueLedger(db2, ledger2.path, { action: 'preview', mode: 'force_all', prices: pricesB, accountId: 'all', accounts: [], now: nowSec });
    const appliedB = revalueLedger(db2, ledger2.path, { action: 'apply', previewId: prevBAllowed.previewId, confirmed: true, prices: pricesB, accountId: 'all', accounts: [], now: nowSec });
    assert.ok(Math.abs(appliedB.after - prevBAllowed.after) < 1e-9);
    const receiptBObj = JSON.parse(await readFile(join(dir2, 'ledger-reviews', `${prevBAllowed.previewId}.json`), 'utf8'));
    assert.equal(receiptBObj.phase, 'applied');
  } finally {
    db2.close();
  }

  // P2-2: HUD metrics builder must emit stepCacheRatio=null when latest step only has estimatedTokensUsed (no real usage)
  const { buildConversationHudMetrics } = await import('../dist/hud/metrics-builder.js');
  const estMetrics = buildConversationHudMetrics({
    conversationId: 'conv-p2-2-est',
    observedAt: Date.now(),
    isStreaming: false,
    activityPhase: 'idle',
    isSubagentRunning: false,
    steps: [
      {
        step_type: 15,
        status: 3,
        hasUsage: false,
        generation: { model: 'gemini-3.8-flash', estimatedTokensUsed: 12000 },
      },
    ],
  });
  assert.equal(estMetrics.context.usedTokens, 12000);
  assert.equal(estMetrics.context.stepCacheRatio, null);
  assert.equal(estMetrics.context.stepCacheRatioFormatted, '');

  // P0-1: NSIS partial upgrade recovery branch must guard recovery-required.txt, restore resources before APP_EXE, and rescue missing old files
  const nsiText = await readFile(join(process.cwd(), 'tools/gravitybox-win.nsi'), 'utf8');
  assert.match(nsiText, /\$\{AndIfNot\} \$\{FileExists\} "\$INSTDIR\\\.gb-upgrade-backup\\recovery-required\.txt"/);
  assert.match(nsiText, /\$\{If\} \$R2 == "0"[\s\S]*?Rename "\$INSTDIR\\\$\{APP_EXE\}" "\$INSTDIR\\\.gb-upgrade-backup\\\$\{APP_EXE\}"/);
  assert.match(nsiText, /Rollback branch 3: restore resources first[\s\S]*?Rename "\$INSTDIR\\\.gb-upgrade-backup\\resources" "\$INSTDIR\\resources"[\s\S]*?\$\{If\} \$R4 == "0"\s*\$\{AndIf\} \$R2 == "1"/);

  // P1-6: Windows UsageCacheCoordinator.invalidate must advance forceEpoch and clear inFlight
  const cacheStateSrc = await readFile(join(process.cwd(), 'windows/app/src/lib/usage-cache-state.ts'), 'utf8');
  assert.match(cacheStateSrc, /invalidate\(\): void \{\s*this\.forceEpoch \+= 1;\s*this\.cache\.clear\(\);\s*this\.inFlight\.clear\(\);\s*\}/);

  // P1-8: Windows proxy redaction must strip query/path/fragment suffixes and Rust helper must match known protocol prefixes only
  const winSshSrc = await readFile(join(process.cwd(), 'windows/app/src/lib/ssh.ts'), 'utf8');
  assert.doesNotMatch(winSshSrc, /const suffix = slashIdx/);
  const rustProcSrc = await readFile(join(process.cwd(), 'windows/win-helper/src/process/redact.rs'), 'utf8');
  assert.match(rustProcSrc, /fn is_chromium_proxy_rule_scheme\(/);
  assert.match(rustProcSrc, /non_empty_segments\.iter\(\)\.all\(/);
  assert.match(rustProcSrc, /\.trim_end_matches\('\/'\)\s*\.contains\(\['\/',\s*'\?',\s*'#'\]\)/);
  assert.match(rustProcSrc, /if has_ambiguous_suffix && idx \+ 1 < total_segments \{\s*return None;\s*\}/);
  assert.doesNotMatch(rustProcSrc, /if trimmed\.contains\('='\)/);

  // P1-7: background refresh & auto quota task must propagate shouldContinue guard into local refreshAllQuotas too
  const bootstrapSchedulersSrc = await readFile(join(process.cwd(), 'src/bootstrap/schedulers.ts'), 'utf8');
  const remoteEnvSrc = await readFile(join(process.cwd(), 'src/remote-env-coordinator.ts'), 'utf8');
  const schedulersSrc = await readFile(join(process.cwd(), 'src/background-schedulers.ts'), 'utf8');
  assert.match(remoteEnvSrc, /const isAllowedToProbeQuota = \(\) =>/);
  assert.match(schedulersSrc, /startQuotaRefreshTask\(\{ shouldContinue: isAutoRefreshStillValid \}\)/);
  assert.match(bootstrapSchedulersSrc, /refreshAllQuotas\(globalThis\.fetch,\s*\{\s*signal,\s*\.\.\.\(guard \? \{ shouldContinue: guard \} : \{\}\),/s);

  // P1-7 behavioral test: switching to manual-only during outer loadIndex OR nested refreshQuota loadIndex must trigger 0 probes
  const dirRace = await createSandbox(t, 'gb-v131-local-race-');
  const raceMgr = new AccountsManager(dirRace);
  let allowContinue = true;
  let liveProbeCalls = 0;
  let refreshQuotaCalls = 0;
  raceMgr.loadIndex = async () => {
    allowContinue = false; // Simulate switching refresh interval 5 -> 0 during outer loadIndex()
    return {
      schema: 1,
      current_account_id: 'acc-race',
      accounts: [{ id: 'acc-race', email: 'race@example.invalid', disabled: false }],
    };
  };
  raceMgr.probeLiveLanguageServer = async () => {
    liveProbeCalls += 1;
    return null;
  };
  raceMgr.refreshQuota = async () => {
    refreshQuotaCalls += 1;
    throw new Error('must not call refreshQuota after shouldContinue turns false');
  };
  const raceRes = await raceMgr.refreshAllQuotas(globalThis.fetch, { shouldContinue: () => allowContinue });
  assert.equal(liveProbeCalls, 0, 'refreshAllQuotas must not probe live LS after shouldContinue flips false during loadIndex');
  assert.equal(refreshQuotaCalls, 0, 'refreshAllQuotas must not refresh any account after shouldContinue flips false');
  assert.equal(raceRes.accounts.length, 0);

  // Nested race: flip shouldContinue=false inside single-account refreshQuota()'s own loadIndex()
  const nestedMgr = new AccountsManager(dirRace);
  let nestedAllow = true;
  let nestedLoadCalls = 0;
  let nestedLiveProbes = 0;
  nestedMgr.loadIndex = async () => {
    nestedLoadCalls += 1;
    if (nestedLoadCalls >= 2) {
      nestedAllow = false; // Flip 5 -> 0 when nested refreshQuota() calls loadIndex()
    }
    return {
      schema: 1,
      current_account_id: 'acc-nested',
      accounts: [{ id: 'acc-nested', email: 'nested@example.invalid', disabled: false }],
    };
  };
  nestedMgr.getAccount = async () => ({
    id: 'acc-nested',
    email: 'nested@example.invalid',
    token: { access_token: 'a', refresh_token: 'r', expiry_timestamp: 0 },
    disabled: false,
  });
  nestedMgr.probeLiveLanguageServer = async () => {
    nestedLiveProbes += 1;
    return { email: 'nested@example.invalid', quota: { models: [], quota_groups: [], last_updated: 0, is_forbidden: false, model_forwarding_rules: {} } };
  };
  const nestedRes = await nestedMgr.refreshAllQuotas(globalThis.fetch, { shouldContinue: () => nestedAllow });
  assert.equal(nestedLiveProbes, 1, 'only outer pre-check probe before flip should run; nested refreshQuota must abort before second probe');
  assert.equal(nestedRes.accounts.length, 0);
  assert.equal(nestedRes.failures.length, 0, 'auto_refresh_cancelled must not be recorded as a refresh failure');

  // P2-3 (updated): Star CTA has been completely removed from MainWindow update modal (kept only in About page)
  const mainWinSrc = await readFile(join(process.cwd(), 'windows/app/src/windows/MainWindow.tsx'), 'utf8');
  assert.equal(mainWinSrc.includes('recordUpdateModalStarShown'), false);
  assert.equal(mainWinSrc.includes('update.sheet.star_cta'), false);
});

test('v1.3.1 全量审计收口回归：并发刷新取消隔离、Controller 去重与模式切换、半小时时区精确补桶、Ledger 终态与 HUD/NSIS 契约', async t => {
  // 1) AccountsManager.refreshQuota: cancelled auto-refresh must not fail concurrent manual refresh, and detectCurrentAntigravityEmail uses identityOnly
  const accDir = await createSandbox(t, 'gb-v131-acc-isolation-');
  const mgr = new AccountsManager(accDir);
  await mgr.init();
  const sampleAcc = {
    id: 'acc-iso-1',
    email: 'iso1@example.invalid',
    name: 'Iso User',
    token: { access_token: 'a1', refresh_token: 'r1', expiry_timestamp: 0 },
    disabled: false,
  };
  await mkdir(join(accDir, 'accounts'), { recursive: true });
  await mgr.saveIndex({ schema: 1, current_account_id: 'acc-iso-1', accounts: [{ id: 'acc-iso-1', email: 'iso1@example.invalid', disabled: false }] });
  await writeFile(join(accDir, 'accounts', 'acc-iso-1.json'), JSON.stringify(sampleAcc));

  const probeCalls = [];
  let releaseFirstProbe;
  const firstProbeGate = new Promise(r => { releaseFirstProbe = r; });
  let markFirstProbeEntered;
  const firstProbeEntered = new Promise(r => { markFirstProbeEntered = r; });
  mgr.probeLiveOnceOverride = async (_target, _fetchImpl, opts) => {
    probeCalls.push({ identityOnly: Boolean(opts?.identityOnly), forceRefresh: Boolean(opts?.forceRefresh) });
    if (probeCalls.length === 1) {
      markFirstProbeEntered();
      await firstProbeGate;
    }
    return {
      email: 'iso1@example.invalid',
      name: 'Iso User',
      tier: 'PRO',
      models: [{ name: 'gemini-3-pro-high', percentage: 90, reset_time: '' }],
      groups: [],
      quota: {
        models: [{ name: 'gemini-3-pro-high', percentage: 90, reset_time: '' }],
        quota_groups: [],
        last_updated: Math.floor(Date.now() / 1000),
        is_forbidden: false,
        model_forwarding_rules: {},
      },
      observedAt: Date.now(),
    };
  };

  let autoAllow = true;
  const autoPromise = mgr.refreshQuota('acc-iso-1', globalThis.fetch, { shouldContinue: () => autoAllow });
  const autoSettled = autoPromise.then(
    acc => ({ ok: true, acc }),
    err => ({ ok: false, err }),
  );
  await firstProbeEntered;
  // Concurrent manual refresh joins inFlightRefreshes without external cancellation
  const manualPromise = mgr.refreshQuota('acc-iso-1', globalThis.fetch);
  autoAllow = false;
  releaseFirstProbe();

  const [autoOut, manualAcc] = await Promise.all([autoSettled, manualPromise]);
  assert.equal(autoOut.ok, false, 'cancelled auto-refresh must reject');
  assert.match(String(autoOut.err?.message || autoOut.err?.name || autoOut.err), /cancelled|AutoRefreshCancelledError|已取消|手动/i);
  assert.equal(manualAcc.id, 'acc-iso-1', 'manual refresh must retry independently and succeed when cancelled auto-refresh drops');
  assert.equal(probeCalls.length, 2, 'manual refresh must re-probe live LS after cancelled auto-refresh cleared inFlightRefreshes');

  probeCalls.length = 0;
  mgr.liveProbeCache = null;
  mgr.identityProbeCache = null;
  const detected = await mgr.detectCurrentAntigravityEmail();
  assert.equal(detected, 'iso1@example.invalid');
  assert.equal(probeCalls.length, 1);
  assert.equal(probeCalls[0].identityOnly, true, 'detectCurrentAntigravityEmail must invoke probeLiveLanguageServer with identityOnly: true');

  const schedulersAuditSrc = await readFile(join(process.cwd(), 'src/background-schedulers.ts'), 'utf8');
  const remoteEnvAuditSrc = await readFile(join(process.cwd(), 'src/remote-env-coordinator.ts'), 'utf8');
  assert.match(schedulersAuditSrc, /const scheduledEpoch = this\.autoQuotaRefreshEpoch;\s*const shouldContinue = \(\) =>\s*!this\.deps\.isStopping\(\) && !this\.isDisabledByEnv\(\) && this\.isAutoQuotaRefreshEnabled\(\) && this\.autoQuotaRefreshEpoch === scheduledEpoch;/);
  assert.match(remoteEnvAuditSrc, /const sshAutoRefreshIntervalMs = autoRefreshEnabled \? resolveSshAutoRefreshIntervalMs\(\) : 0/);
  assert.match(schedulersAuditSrc, /watcher\.on\('error'/);

  // 2) Controller.probeRemoteSessions: custom cacheTtlMs + incomplete remoteProbeInFlight must not swallow concurrent force=true
  const ctrlDir = await createSandbox(t, 'gb-v131-ctrl-probe-');
  const controller = new Controller({
    appPath: join(ctrlDir, 'fixture.app'),
    profile: join(ctrlDir, 'profile'),
    dictionary: dictionaryFromEntries({}),
    hudEnabled: false,
    onStatus: () => {},
  });
  let finishCtxUnavail;
  const ctxUnavailGate = new Promise(r => { finishCtxUnavail = r; });
  let rpcCallSeq = 0;
  controller.pages.set('remote-1', {
    targetId: 'remote-1',
    sourceKind: 'remote',
    remoteKey: 'ssh:host-1',
    environmentId: 'ssh:host-1',
    hostLabel: 'host-1',
    origin: 'https://127.0.0.1:44199/',
    url: 'https://127.0.0.1:44199/',
    rpcClient: {
      probeUserAndQuota: async ({ includeQuota }) => {
        rpcCallSeq += 1;
        if (rpcCallSeq === 1) {
          await ctxUnavailGate;
          return { ok: false, reason: 'context_unavailable' };
        }
        return {
          ok: true,
          data: {
            email: 'ssh@example.invalid',
            quota: includeQuota ? { quota_groups: [], last_updated: Math.floor(Date.now() / 1000) } : null,
          },
        };
      },
    },
  });
  const firstProbe = controller.probeRemoteSessions({ includeQuota: false, force: false });
  await new Promise(r => setTimeout(r, 20));
  const forcedProbe = controller.probeRemoteSessions({ includeQuota: true, force: true });
  finishCtxUnavail();
  await Promise.all([firstProbe, forcedProbe]);
  assert.equal(rpcCallSeq, 2, 'incomplete or non-forced remoteProbeInFlight must not suppress a subsequent force+includeQuota probe');
  const cachedRemote = controller.remoteSessions.get('ssh:host-1');
  assert.ok(cachedRemote && cachedRemote.observedAt !== null);
  cachedRemote.observedAt = Date.now() - 10_000;
  await controller.probeRemoteSessions({ includeQuota: true, cacheTtlMs: 5_000 });
  assert.equal(rpcCallSeq, 3, 'cacheTtlMs=5000 must treat 10s-old remote quota observation as expired');

  // 3) hudOnly standalone path in queueBootstrap & runtime/engine.js translationEnabled recovery guard
  const ctrlSrc = await readFile(join(process.cwd(), 'src/controller.ts'), 'utf8');
  assert.match(ctrlSrc, /private get hudOnly\(\) \{ return this\.paused && this\.hudEnabled; \}/);
  assert.match(ctrlSrc, /if \(this\.hudOnly\)/);
  assert.match(ctrlSrc, /hudTransitionTask = session\.updateChain\.catch\(\(\) => \{\}\)\.then/);
  const engineSrc = await readFile(join(process.cwd(), 'runtime/engine.js'), 'utf8');
  assert.match(engineSrc, /state\?\.\(\)\?\.hudOnly === true/);

  // 4) Half-hour timezone exact-timestamp 900s hourly gap fill (TZ=Asia/Kolkata)
  const tzSubDir = await createSandbox(t, 'gb-v131-halfhr-fill-');
  const tzScript = join(tzSubDir, 'halfhr-fill.mjs');
  await writeFile(tzScript, `
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { UsageLedger } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'dist/usage-ledger.js')).href)};
import { aggregateLedger } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'dist/usage-aggregate.js')).href)};
import { parseLocalDateRange } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'dist/usage-speed.js')).href)};

const dir = process.argv[2];
const ledger = new UsageLedger(dir);
const startSec = Math.floor(Date.UTC(2026, 10, 10, 10, 30, 0) / 1000);
const endExclusiveSec = startSec + 3 * 3600;
await ledger.save([
  {
    event_key: 'halfhr-ev-1',
    model: 'gemini-3.8-flash',
    input_tokens: 100,
    output_tokens: 20,
    cached_tokens: 0,
    total_tokens: 120,
    timestamp_seconds: startSec + 1800,
  },
], { billingPrices: { 'gemini-3.8-flash': { input: 0.001, output: 0.002, cached: 0.0002 } } });
await ledger.close(5000);
const db = new DatabaseSync(join(dir, 'usage-ledger-v2.sqlite'));
try {
  const baseRange = parseLocalDateRange('2026-11-10', '2026-11-10');
  const res = aggregateLedger(db, {
    prices: { 'gemini-3.8-flash': { input: 0.001, output: 0.002, cached: 0.0002 } },
    accountId: 'all',
    accounts: [],
    now: endExclusiveSec,
    cacheKey: 'halfhr-fill-test',
    customRange: {
      ...baseRange,
      startSec,
      endExclusiveSec,
      isExactTimestamp: true,
      useHourly: true,
    },
  });
  const hours = (res.custom_hourly || []).map(h => h.hour);
  // Asia/Kolkata is UTC+05:30 -> 10:30 UTC is 16:00 IST, 13:30 UTC (exclusive) ends at 18:59 IST
  assert.ok(hours.some(h => h.endsWith('16:00')), 'must include start half-hour slot 16:00 IST: ' + JSON.stringify(hours));
  assert.ok(hours.some(h => h.endsWith('17:00')), 'must include middle hour slot 17:00 IST: ' + JSON.stringify(hours));
  assert.ok(hours.some(h => h.endsWith('18:00')), 'must include final hour slot 18:00 IST: ' + JSON.stringify(hours));
} finally {
  db.close();
}
`);
  await execFileAsync(process.execPath, [tzScript, tzSubDir], {
    env: { ...process.env, TZ: 'Asia/Kolkata' },
  });

  // 5) UsageLedger.close() rejects subsequent requests instead of reviving worker
  const closeDir = await createSandbox(t, 'gb-v131-ledger-close-');
  const closeLedger = new UsageLedger(closeDir);
  await closeLedger.save([
    {
      event_key: 'close-ev-1',
      model: 'gemini-3.8-flash',
      input_tokens: 10,
      output_tokens: 5,
      cached_tokens: 0,
      total_tokens: 15,
      timestamp_seconds: Math.floor(Date.now() / 1000) - 60,
    },
  ]);
  await closeLedger.close(5000);
  await assert.rejects(() => closeLedger.count(), /UsageLedger is closed/);

  // 6) revalue_journal marks settled: true immediately after apply writes receipt
  const revDir = await createSandbox(t, 'gb-v131-revalue-settled-');
  const revLedger = new UsageLedger(revDir);
  t.after(() => revLedger.close());
  const revNow = Math.floor(Date.now() / 1000);
  await revLedger.save([
    {
      event_key: 'settle-ev-1',
      model: 'gemini-3.8-flash',
      input_tokens: 1_000_000,
      output_tokens: 0,
      cached_tokens: 0,
      total_tokens: 1_000_000,
      timestamp_seconds: revNow - 120,
    },
  ], { billingPrices: { 'gemini-3.8-flash': { input: 0.001, output: 0.002, cached: 0.0002 } } });
  const revDb = new DatabaseSync(revLedger.path);
  try {
    const revNewPrices = { 'gemini-3.8-flash': { input: 0.002, output: 0.004, cached: 0.0004 } };
    const preview = revalueLedger(revDb, revLedger.path, {
      action: 'preview', mode: 'force_all', prices: revNewPrices, accountId: 'all', accounts: [], now: revNow,
    });
    revalueLedger(revDb, revLedger.path, {
      action: 'apply', previewId: preview.previewId, confirmed: true, prices: revNewPrices, accountId: 'all', accounts: [], now: revNow,
    });
    const metaRow = revDb.prepare("SELECT value FROM ledger_meta WHERE key='revalue_journal'").get();
    const journalObj = JSON.parse(String(metaRow?.value || '{}'));
    assert.equal(journalObj.previewId, preview.previewId);
    assert.equal(journalObj.settled, true, 'completed revalue apply must record settled: true in ledger_meta');
  } finally {
    revDb.close();
  }

  // 7) isStrictSubagentSummary excludes Fork trajectories
  assert.equal(
    isStrictSubagentSummary('fork-conv', { parentConversationId: 'parent-conv', forkStepIndex: 3 }),
    false,
    'trajectory with forkStepIndex must be excluded from strict subagent status',
  );
  assert.equal(
    isStrictSubagentSummary('fork-conv', { parentConversationId: 'parent-conv', forkParentCascadeId: 'other-cascade', trajectoryId: 'fork-conv' }),
    false,
    'trajectory with external forkParentCascadeId must be excluded from strict subagent status',
  );
  assert.equal(
    isStrictSubagentSummary('fork-conv', { rootConversationId: 'parent-conv', parentReferences: [{ forkStepIndex: 2 }] }),
    false,
    'trajectory with parentReferences[].forkStepIndex must be excluded from strict subagent status',
  );
  assert.equal(
    isStrictSubagentSummary('sub-conv', { parentConversationId: 'root-conv', rootConversationId: 'root-conv' }),
    true,
  );

  // 8) HUD light probe CSS has no #FFFFFF fallback & parseCssColor supports unitless hsl() and none keyword
  const hudStylesSrc = await readFile(join(process.cwd(), 'runtime/hud-styles.js'), 'utf8');
  const lightProbeMatch = hudStylesSrc.match(/:host\(\[data-theme="light"\]\) \.hud-theme-probe \{[^}]+\}/);
  assert.ok(lightProbeMatch, 'hud-theme-probe light rule must exist');
  assert.ok(!/#ffffff/i.test(lightProbeMatch[0]), 'light .hud-theme-probe must not hardcode #FFFFFF fallback');

  const hslUnitless = parseCssColor('hsl(210 50 40)');
  assert.ok(hslUnitless && hslUnitless.a === 1 && hslUnitless.b > hslUnitless.r, `unitless hsl(210 50 40) must parse: ${JSON.stringify(hslUnitless)}`);
  const hslNone = parseCssColor('hsl(none 50% 40% / none)');
  assert.ok(hslNone && hslNone.r > hslNone.g && hslNone.a === 0, `hsl(none 50% 40% / none) must parse: ${JSON.stringify(hslNone)}`);
  const oklchNone = parseCssColor('oklch(0.6 0.1 none)');
  assert.ok(oklchNone && oklchNone.a === 1, `oklch(0.6 0.1 none) must parse: ${JSON.stringify(oklchNone)}`);

  const hudFormatSrc = await readFile(join(process.cwd(), 'runtime/hud-format.js'), 'utf8');
  assert.match(hudFormatSrc, /stepCacheRatio:\s*null/);
  assert.match(hudFormatSrc, /stepCacheRatioFormatted:\s*''/);

  // 9) NSIS SetOutPath "$INSTDIR" after STAGE_DIR & rollback MessageBox & Scoop single concurrency
  const nsisSrc = await readFile(join(process.cwd(), 'tools/gravitybox-win.nsi'), 'utf8');
  const stageCopyIdx = nsisSrc.indexOf('File /r "${STAGE_DIR}\\*"');
  const setOutIdx = nsisSrc.indexOf('SetOutPath "$INSTDIR"', stageCopyIdx);
  assert.ok(stageCopyIdx > 0 && setOutIdx > stageCopyIdx && setOutIdx - stageCopyIdx < 200, 'NSIS must restore SetOutPath "$INSTDIR" right after staging files');
  const noBackupAborts = nsisSrc.match(/\$\{Else\}\s+RMDir \/r "\$GB_STAGE_DIR"\s+Call ReleaseInstallDirLock\s+MessageBox MB_OK\|MB_ICONSTOP "\$\(ERR_AppRunning\)" \/SD IDOK\s+Abort\s+\$\{EndIf\}/g) || [];
  assert.ok(noBackupAborts.length >= 2, `NSIS outer no-backup rollback paths must display MessageBox before Abort (found ${noBackupAborts.length})`);

  const scoopWfSrc = await readFile(join(process.cwd(), 'tools/scoop/sync-scoop-bucket.yml.example'), 'utf8');
  assert.match(scoopWfSrc, /group:\s*sync-scoop-bucket\b/);
  assert.doesNotMatch(scoopWfSrc, /group:\s*sync-scoop-bucket-\$\{\{/);
});
