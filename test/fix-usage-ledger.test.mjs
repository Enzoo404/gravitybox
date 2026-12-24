import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir, } from 'node:fs/promises';
import fs, { existsSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { UsageLedger, setLedgerWorkerIdleTtlForTest } from '../dist/usage-ledger.js';
import { createSandbox } from './helpers/sandbox.mjs';
import { UsageStatsManager } from '../dist/usage.js';
import { revalueLedger } from '../dist/usage-revalue.js';
import { aggregateLedger, ledgerEventPage } from '../dist/usage-aggregate.js';
import { buildUsageSummaryReport } from '../dist/usage-report.js';
import {
  discoverDatabaseFiles,
  parseProtobufDurationSeconds,
  scanDatabaseEvents,
} from '../dist/usage-scanner.js';
import { resolveDatabaseModelFullName } from '../dist/usage-types.js';
import {
  ProtobufReader,
  ProtobufWriter as W,
  decodeVarint64,
  skipProtobufField,
} from '../dist/protobuf.js';
import {
  projectProtobuf,
  GENERATION_PROJECTION,
  USAGE_PROTO_LIMITS,
} from '../dist/protobuf-projection.js';
import {
  SqliteReadSnapshot,
  runHudDbScanInWorker,
  runUsageDbScanInWorker,
} from '../dist/sqlite-read.js';
import { hasInlineGenerationTimestamp } from '../dist/sqlite-worker.js';
import {
  RemoteAccountObservationStore,
  RemoteUsageSyncCoordinator,
  syncRemoteSessionUsage,
} from '../dist/remote-usage-sync.js';
import {
  buildConflictScopedEventKey,
  resolveConflictScopedEventKey,
} from '../dist/remote-observation-store.js';
import { computeEmptyExecutionEventKey } from '../dist/usage-event-merge.js';
import {
  V3_EVENTS_COLUMNS_SQL,
  ledgerEventToV3BindParams,
} from '../dist/usage/ledger-schema-v3.js';
import { handleSaveOp } from '../dist/usage/worker-ops-save.js';
import { ensureLedgerSchemaInitialized, readLedgerMeta } from '../dist/usage/worker-validation.js';

async function withTmpDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'gb-fix-usage-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

function makeHashKey(seed) {
  return createHash('sha256').update(String(seed)).digest('hex');
}

function makeSimpleEvent(overrides = {}) {
  const input = overrides.input_tokens ?? 1000;
  const output = overrides.output_tokens ?? 500;
  const cached = overrides.cached_tokens ?? 0;
  const cw = overrides.cache_write_tokens ?? 0;
  return {
    event_key: makeHashKey(overrides.seed ?? Math.random()),
    source_id: 'src-test',
    db_file: 'conv-test.db',
    generation_index: 0,
    model: 'gemini-3.8-flash',
    input_tokens: input,
    output_tokens: output,
    cached_tokens: cached,
    ...(cw > 0 ? { cache_write_tokens: cw } : {}),
    total_tokens: input + output + cached + cw,
    timestamp_seconds: 1_760_000_000,
    ...overrides,
  };
}

function encodeUsageProto(input, output, cw = 0, cached = 0) {
  const parts = [W.encodeVarintField(2, input), W.encodeVarintField(3, output)];
  if (cw > 0) parts.push(W.encodeVarintField(4, cw));
  if (cached > 0) parts.push(W.encodeVarintField(5, cached));
  return Buffer.concat(parts);
}

// ==================== 1B-01 ====================
test('1B-01: version 无库早退不建空文件，0B 空库安全兼容且损坏库仍严格报错', () => withTmpDir(async dir => {
  const ledger = new UsageLedger(dir);
  assert.equal(await ledger.version(), '[0,0]');
  assert.equal(existsSync(ledger.path), false, '只读 version 不应创建空数据库文件');

  // 模拟崩溃残留的 0 字节空库
  writeFileSync(ledger.path, '');
  assert.equal(await ledger.version(), '[0,0]');
  assert.deepEqual(await ledger.load(), []);
  assert.deepEqual(await ledger.locks(), {});
  assert.deepEqual(await ledger.receipts(), {});

  // 后续正常写入可初始化为 schema v2
  const ev = makeSimpleEvent({ seed: 'empty-db-recovery' });
  const saved = await ledger.save([ev]);
  assert.equal(saved.saved, 1);
  assert.equal((await ledger.load()).length, 1);

  // 损坏字节库与非法 user_version 仍严格报错
  const corruptDir = join(dir, 'corrupt');
  await mkdir(corruptDir, { recursive: true });
  const corruptLedger = new UsageLedger(corruptDir);
  await writeFile(corruptLedger.path, Buffer.from('NOT_A_VALID_SQLITE_HEADER_1234567890'));
  await assert.rejects(() => corruptLedger.load());
  await assert.rejects(() => corruptLedger.locks());
  await assert.rejects(() => corruptLedger.version());

  const badVerDir = join(dir, 'badver');
  await mkdir(badVerDir, { recursive: true });
  const badVerLedger = new UsageLedger(badVerDir);
  const badDb = new DatabaseSync(badVerLedger.path);
  badDb.exec('PRAGMA user_version = 99;');
  badDb.close();
  await assert.rejects(() => badVerLedger.load());
  await assert.rejects(() => badVerLedger.locks());
  await assert.rejects(() => badVerLedger.version());
}));

// ==================== 1B-02 + CE-04 ====================
test('1B-02 + CE-04: rate_locks 超 50000 自动切大账本零丢锁，save-locks 默认仅 upsert 并支持显式 removeKeys 删 0 哨兵锁', () => withTmpDir(async dir => {
  const ledger = new UsageLedger(dir);
  const k1 = makeHashKey('lock-k1');
  const k2 = makeHashKey('lock-k2');
  const k3 = makeHashKey('lock-k3');
  const price = { input: 1, output: 2, cached: 0.1 };

  // 初始化库并写入两条锁
  await ledger.save([makeSimpleEvent({ event_key: k1 })]);
  await ledger.saveLocks({ [k1]: { usd: 0.5, price }, [k2]: { usd: 0.8, price } });

  // saveLocks 默认只 upsert：仅传 k3 不得删除 k1、k2
  await ledger.saveLocks({ [k3]: { usd: 1.2, price } });
  const afterUpsert = await ledger.locks();
  assert.equal(Object.keys(afterUpsert).length, 3);
  assert.equal(afterUpsert[k1].usd, 0.5);
  assert.equal(afterUpsert[k2].usd, 0.8);
  assert.equal(afterUpsert[k3].usd, 1.2);

  // 显式传 removeKeys 精确删除 k2
  await ledger.saveLocks({ [k3]: { usd: 1.2, price } }, { removeKeys: [k2] });
  const afterRemove = await ledger.locks();
  assert.equal(afterRemove[k2], undefined);
  assert.equal(afterRemove[k1].usd, 0.5);
  assert.equal(afterRemove[k3].usd, 1.2);

  // CE-04: autoHealUnpricedHistory 删除 0 哨兵锁后，通过 pendingRemovedLockKeys 同步删除 SQLite 锁并重算
  const healDir = join(dir, 'heal-ce04');
  const healGeminiDir = join(healDir, 'gemini');
  await mkdir(join(healGeminiDir, 'antigravity', 'conversations'), { recursive: true });
  const healLedger = new UsageLedger(healDir);
  const sentinelKey = makeHashKey('zero-sentinel-ev');
  const unpricedModel = 'custom-unpriced-ce04-model';
  await healLedger.save([
    makeSimpleEvent({
      event_key: sentinelKey,
      model: unpricedModel,
      input_tokens: 1_000_000,
      output_tokens: 0,
      cached_tokens: 0,
      timestamp_seconds: 1_760_000_100,
    }),
  ]);
  await healLedger.saveLocks({
    [sentinelKey]: { usd: 0, price: { input: 0, output: 0, cached: 0 } },
  });
  const mgrHeal = new UsageStatsManager({ stateDir: healDir, geminiDir: healGeminiDir });
  await mgrHeal.autoHealUnpricedHistory();
  const remainingHealLocks = await healLedger.locks();
  assert.equal(remainingHealLocks[sentinelKey], undefined, '无新价的 0 哨兵锁必须通过 removeKeys 从 SQLite 清除');

  // 1B-02 核心：events <= 50,000 但 rate_locks = 50,005 时，绝不静默截断删锁，自动切入大账本聚合
  const bigLocksDir = join(dir, 'big-locks');
  const bigGeminiDir = join(bigLocksDir, 'gemini');
  const convDir = join(bigGeminiDir, 'antigravity', 'conversations');
  await mkdir(convDir, { recursive: true });
  const bigLedger = new UsageLedger(bigLocksDir);
  await bigLedger.save([makeSimpleEvent({ seed: 'seed-big-lock-init' })]);

  const rawDb = new DatabaseSync(bigLedger.path);
  rawDb.exec('BEGIN IMMEDIATE');
  const insLock = rawDb.prepare('INSERT OR REPLACE INTO rate_locks VALUES(?,?,?)');
  const unitJson = JSON.stringify({ input: 1, output: 2, cached: 0.1 });
  for (let i = 0; i < 50_005; i++) {
    insLock.run(i.toString(16).padStart(64, '0'), unitJson, 0.01);
  }
  rawDb.exec('COMMIT');
  rawDb.close();

  await assert.rejects(() => bigLedger.locks(), /RATE_LOCKS_EXCEED_MEMORY_LIMIT/);

  // 放入 1 个真实会话数据库触发新事件入账 + 汇总
  const convDbPath = join(convDir, 'new-conv.db');
  const convDb = new DatabaseSync(convDbPath);
  convDb.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB)');
  const genBlob = Buffer.concat([
    W.encodeLengthDelimited(
      1,
      Buffer.concat([
        W.encodeString(19, 'gemini-3.8-flash'),
        W.encodeLengthDelimited(4, encodeUsageProto(1000, 500)),
        W.encodeLengthDelimited(9, W.encodeLengthDelimited(4, W.encodeVarintField(1, 1_760_500_000))),
      ])
    ),
  ]);
  convDb.prepare('INSERT INTO gen_metadata VALUES(?,?)').run(0, genBlob);
  convDb.close();

  const mgrBig = new UsageStatsManager({ stateDir: bigLocksDir, geminiDir: bigGeminiDir });
  // 先走 autoHealUnpricedHistory（触发 loadRateLocks 切入大账本），再走 getUsageSummary（内部 loadUsageLedger）不得把 largeLedger 冲回 false
  await mgrBig.autoHealUnpricedHistory();
  const summary = await mgrBig.getUsageSummary(true);
  assert.ok(summary.all_time.totals.request_count >= 2);
  const checkDb = new DatabaseSync(bigLedger.path, { readOnly: true });
  const totalLocks = Number(checkDb.prepare('SELECT COUNT(*) AS n FROM rate_locks').get().n);
  checkDb.close();
  assert.ok(totalLocks >= 50_006, `历史 50005 条锁不得丢失且新事件应锁价，实得 ${totalLocks}`);
}));

// ==================== 1B-06 + CE-13 ====================
test('1B-06 + CE-13: SSH BTW 父轨迹超时/截断禁止提交克隆事件与游标，恢复后精确去重，孤儿 NOT_FOUND 有限重试防死循环', async () => {
  const nowMs = 1_760_600_000_000;
  const nowIso = new Date(nowMs).toISOString();
  const parentCid = '11111111-1111-1111-1111-111111111111';
  const btwCid = '22222222-2222-2222-2222-222222222222';

  const makeTarget = parentGenHandler => ({
    remoteKey: 'remote-btw',
    hostLabel: 'gpu-host',
    environmentId: 'ssh:gpu-host',
    email: 'dev@example.invalid',
    state: 'connected',
    rpcClient: {
      async getAllCascadeTrajectories() {
        return {
          ok: true,
          latencyMs: 1,
          data: [
            {
              cascadeId: btwCid,
              trajectoryId: btwCid,
              trajectoryType: 22,
              parentConversationId: parentCid,
              stepCount: 4,
              lastModifiedTime: nowIso,
            },
          ],
        };
      },
      async getGeneratorMetadata(cid) {
        if (cid === parentCid) return parentGenHandler();
        return {
          ok: true,
          complete: true,
          latencyMs: 1,
          data: [
            {
              executionId: 'exec-parent-clone',
              responseModel: 'gemini-3.8-flash',
              usage: { inputTokens: 50000, outputTokens: 10000 },
              createdAt: nowIso,
            },
            {
              executionId: 'exec-btw-own',
              responseModel: 'gemini-3.8-flash',
              usage: { inputTokens: 500, outputTokens: 200 },
              createdAt: nowIso,
            },
          ],
        };
      },
      async getTrajectorySteps() {
        return { ok: true, complete: true, latencyMs: 1, data: [] };
      },
    },
  });

  // 1) 父轨迹 timeout
  const resTimeout = await syncRemoteSessionUsage({
    target: makeTarget(async () => ({ ok: false, reason: 'timeout', authExpired: false, latencyMs: 5 })),
    nowMs,
  });
  assert.equal(resTimeout.events.length, 0);
  assert.equal(resTimeout.receipts.length, 0);
  assert.equal(resTimeout.ok, false);

  // 2) 父轨迹 complete: false (分页截断)
  const resPartial = await syncRemoteSessionUsage({
    target: makeTarget(async () => ({
      ok: true,
      complete: false,
      partialReason: 'page_limit',
      latencyMs: 5,
      data: [{ executionId: 'exec-other', responseModel: 'gemini-3.8-flash', usage: { inputTokens: 10, outputTokens: 10 } }],
    })),
    nowMs,
  });
  assert.equal(resPartial.events.length, 0);
  assert.equal(resPartial.receipts.length, 0);

  // 3) 预算超时阻断阶段 2
  const resBudget = await syncRemoteSessionUsage({
    target: makeTarget(async () => {
      await new Promise(r => setTimeout(r, 150));
      return { ok: true, complete: true, latencyMs: 150, data: [] };
    }),
    nowMs,
    budgetMs: 60,
  });
  assert.equal(resBudget.events.length, 0);
  assert.equal(resBudget.receipts.length, 0);

  // 4) 父轨迹恢复完整后精确去重克隆前缀，仅提交 BTW 自有事件与回执
  const resRecovered = await syncRemoteSessionUsage({
    target: makeTarget(async () => ({
      ok: true,
      complete: true,
      latencyMs: 2,
      data: [{ executionId: 'exec-parent-clone', responseModel: 'gemini-3.8-flash', usage: { inputTokens: 50000, outputTokens: 10000 } }],
    })),
    nowMs,
  });
  assert.equal(resRecovered.ok, true);
  assert.equal(resRecovered.events.length, 1);
  assert.equal(resRecovered.events[0].execution, 'exec-btw-own');
  assert.equal(resRecovered.receipts.length, 1);

  // 5) CE-13: 孤儿父轨迹持续 404 NOT_FOUND 时前 2 轮延迟，第 3 轮安全降级提交避免死循环
  const orphanCounts = new Map();
  const notFoundTarget = makeTarget(async () => ({
    ok: false,
    reason: 'http_error',
    status: 404,
    error: 'NOT_FOUND: parent deleted',
    authExpired: false,
    latencyMs: 2,
  }));
  const r1 = await syncRemoteSessionUsage({ target: notFoundTarget, nowMs, orphanParentNotFoundCounts: orphanCounts });
  const r2 = await syncRemoteSessionUsage({ target: notFoundTarget, nowMs, orphanParentNotFoundCounts: orphanCounts });
  const r3 = await syncRemoteSessionUsage({ target: notFoundTarget, nowMs, orphanParentNotFoundCounts: orphanCounts });
  assert.equal(r1.receipts.length, 0);
  assert.equal(r2.receipts.length, 0);
  assert.equal(r3.receipts.length, 1, '孤儿父轨迹连续 NOT_FOUND 达上限后应安全降级提交');
  assert.equal(orphanCounts.size, 0);
});

// ==================== 1B-07 + CE-13 ====================
test('1B-07 + CE-13: revalueLedger 保留 legacy_event_key 锁与缺 cacheWrite 费率时不删旧锁', () => withTmpDir(async dir => {
  const ledger = new UsageLedger(dir);
  const legKey = makeHashKey('legacy-key-1b07');
  const evKey = makeHashKey('event-key-1b07');
  const cwKey = makeHashKey('cw-event-1b07');

  await ledger.save([
    makeSimpleEvent({
      event_key: evKey,
      legacy_event_key: legKey,
      source_id: undefined,
      model: 'gemini-3.8-flash',
      input_tokens: 1_000_000,
      output_tokens: 0,
      cached_tokens: 0,
      timestamp_seconds: 1_760_000_000,
    }),
    makeSimpleEvent({
      event_key: cwKey,
      model: 'claude-sonnet-4-5',
      input_tokens: 1_000_000,
      output_tokens: 0,
      cached_tokens: 0,
      cache_write_tokens: 500_000,
      timestamp_seconds: 1_760_000_000,
    }),
  ]);

  const oldLockPrice = { input: 1.5, output: 3, cached: 0.1 };
  const oldCwPrice = { input: 3, output: 15, cached: 0.3, cacheWrite: 3.75 };
  await ledger.saveLocks({
    [legKey]: { usd: 1.5, price: oldLockPrice },
    [cwKey]: { usd: 4.875, price: oldCwPrice },
  });

  // 1) unpriced_only 预览：新价格暴涨但已有 legacy_event_key 锁不得被改写，changedCount === 0 且 before === after
  const db = new DatabaseSync(ledger.path);
  try {
    const previewUnpriced = revalueLedger(db, ledger.path, {
      action: 'preview',
      mode: 'unpriced_only',
      prices: {
        'gemini-3.8-flash': { model: 'gemini-3.8-flash', input: 99, output: 99, cached: 99 },
        'claude-sonnet-4-5': { model: 'claude-sonnet-4-5', input: 3, output: 15, cached: 0.3, cacheWrite: 3.75 },
      },
      accounts: [],
      now: 1_760_100_000,
    });
    assert.equal(previewUnpriced.changedCount, 0);
    assert.equal(previewUnpriced.before, previewUnpriced.after);
    assert.equal(previewUnpriced.before, 6.375);

    // 2) force_all 预览：新价格表移除 cacheWrite 费率时，带 cache_write_tokens 的旧锁绝不被删除归零
    const previewForceMissingCw = revalueLedger(db, ledger.path, {
      action: 'preview',
      mode: 'force_all',
      prices: {
        'gemini-3.8-flash': { model: 'gemini-3.8-flash', input: 1.5, output: 3, cached: 0.1 },
        'claude-sonnet-4-5': { model: 'claude-sonnet-4-5', input: 5, output: 20, cached: 0.5 },
      },
      accounts: [],
      now: 1_760_100_000,
    });
    assert.ok(previewForceMissingCw.unverifiableCount >= 1);
    assert.equal(previewForceMissingCw.after, 6.375, '缺失 cacheWrite 费率不得删掉已有合法锁导致金额归零');
  } finally {
    db.close();
  }
}));

// ==================== 1B-08 ====================
test('1B-08: hasInlineGenerationTimestamp 拒绝顶层 Field 9 假阳性并触发 steps 表真实时间戳解析', () => withTmpDir(async dir => {
  const execBytes = Buffer.from('aabbccdd11223344', 'hex');
  const usageBytes = encodeUsageProto(2000, 1000);
  // Field 1 内无 Field 9 时间戳，但顶层故意放置 Field 9 -> Field 4 -> Field 1 = 1700000000
  const blobWithTopLevelF9 = Buffer.concat([
    W.encodeLengthDelimited(
      1,
      Buffer.concat([
        W.encodeString(19, 'gemini-3.8-flash'),
        W.encodeLengthDelimited(4, usageBytes),
      ])
    ),
    W.encodeLengthDelimited(2, W.encodeVarint(7)),
    W.encodeLengthDelimited(4, execBytes),
    W.encodeLengthDelimited(9, W.encodeLengthDelimited(4, W.encodeVarintField(1, 1_700_000_000))),
  ]);

  assert.equal(hasInlineGenerationTimestamp(blobWithTopLevelF9), false, '顶层 Field 9 绝不可误判为 Field 1 内联时间戳');

  const dbPath = join(dir, 'top-f9.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);');
  db.prepare('INSERT INTO gen_metadata VALUES(?,?)').run(0, blobWithTopLevelF9);
  const stepMeta = Buffer.concat([
    W.encodeLengthDelimited(1, W.encodeVarintField(1, 1_760_001_234)),
    W.encodeLengthDelimited(9, usageBytes),
    W.encodeLengthDelimited(12, execBytes),
  ]);
  db.prepare('INSERT INTO steps VALUES(?,?,?)').run(7, 15, stepMeta);
  db.close();

  const workerRes = await runUsageDbScanInWorker({ dbPath });
  assert.equal(workerRes.ok, true);
  assert.equal(workerRes.stepRows.length, 1);

  const fileCache = new Map();
  const ledgerMap = new Map();
  const scanRes = await scanDatabaseEvents(
    {
      discoveredStats: new Map(),
      fileCache,
      setFileCacheEntry: (k, v) => fileCache.set(k, v),
      markFileCacheDirty: () => {},
      lookupObservedContext: () => null,
      loadUsageLedger: async () => {},
      upsertLedger: ev => ledgerMap.set(ev.event_key, ev),
      getLedgerEvent: k => ledgerMap.get(k),
    },
    dbPath
  );
  assert.equal(scanRes.events.length, 1);
  assert.equal(scanRes.events[0].timestamp_seconds, 1_760_001_234);
}));

// ==================== 1A-05 ====================
test('1A-05: usage-types 思考档位剥离支持 x-high/xlow/x-low/extrahigh/extralow 且不截断为 -x', () => {
  assert.equal(resolveDatabaseModelFullName('', 'Orchestrator (Claude Opus 4.6 X-High)'), 'claude-opus-4-6');
  assert.equal(resolveDatabaseModelFullName('', 'Orchestrator (Claude Opus 4.6 XLow)'), 'claude-opus-4-6');
  assert.equal(resolveDatabaseModelFullName('', 'Orchestrator (Claude Opus 4.6 ExtraLow)'), 'claude-opus-4-6');
  assert.equal(resolveDatabaseModelFullName('', 'Orchestrator (Claude Opus 4.6 ExtraHigh)'), 'claude-opus-4-6');
  assert.equal(resolveDatabaseModelFullName('gemini-pro-orchestrator-carbon', 'Orchestrator (Carbon)', null, {
    siblingModelIds: ['gemini-4-carbon-x-high'],
  }), 'gemini-4-carbon');
});

// ==================== 1B-09 ====================
test('1B-09: 连续查询 6 个自定义区间后不传 snapshotId 查第 1 个区间明细不误抛 snapshot_expired', () => withTmpDir(async dir => {
  const geminiDir = join(dir, 'gemini');
  const convDir = join(geminiDir, 'antigravity', 'conversations');
  await mkdir(convDir, { recursive: true });
  const dbPath = join(convDir, 'custom-snap.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB)');
  const baseDate = new Date();
  baseDate.setHours(12, 0, 0, 0);
  const ts = Math.floor(baseDate.getTime() / 1000);
  const blob = Buffer.concat([
    W.encodeLengthDelimited(
      1,
      Buffer.concat([
        W.encodeString(19, 'gemini-3.8-flash'),
        W.encodeLengthDelimited(4, encodeUsageProto(1000, 500)),
        W.encodeLengthDelimited(9, W.encodeLengthDelimited(4, W.encodeVarintField(1, ts))),
      ])
    ),
  ]);
  db.prepare('INSERT INTO gen_metadata VALUES(?,?)').run(0, blob);
  db.close();

  const mgr = new UsageStatsManager({ stateDir: dir, geminiDir });
  const makeRange = daysAgo => {
    const d = new Date(baseDate);
    d.setDate(d.getDate() - daysAgo);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const ds = `${yyyy}-${mm}-${dd}`;
    const start = new Date(yyyy, d.getMonth(), d.getDate(), 0, 0, 0, 0);
    const endExcl = new Date(yyyy, d.getMonth(), d.getDate() + 1, 0, 0, 0, 0);
    return {
      startDate: ds,
      endDate: ds,
      startSec: Math.floor(start.getTime() / 1000),
      endExclusiveSec: Math.floor(endExcl.getTime() / 1000),
      isSingleDay: true,
      dayCount: 1,
    };
  };

  const ranges = [0, 1, 2, 3, 4, 5].map(makeRange);
  for (const r of ranges) {
    await mgr.getUsageSummary(false, 'all', 'all', r);
  }
  const page = await mgr.getUsageEvents('custom', '', 0, 50, undefined, false, false, 'all', 'all', ranges[0]);
  assert.equal(page.total, 1);
}));

// ==================== 1B-10 ====================
test('1B-10: stepsComplete=false 不跨过 ts=0 推进 cursor_offset；genComplete=false 末条不借用 lastModifiedSec', async () => {
  const nowMs = 1_760_700_000_000;
  const nowIso = new Date(nowMs).toISOString();
  const cid = '33333333-3333-3333-3333-333333333333';

  // 1) stepsComplete = false，10 条生成记录只有前 5 条能解析时间戳
  const genRecords = Array.from({ length: 10 }, (_, idx) => ({
    executionId: `exec-${idx}`,
    stepIndices: [idx],
    responseModel: 'gemini-3.8-flash',
    usage: { inputTokens: 100, outputTokens: 50 },
  }));
  const firstFiveSteps = Array.from({ length: 5 }, (_, idx) => ({
    idx,
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    metadata: { executionId: `exec-${idx}`, createdAt: new Date(nowMs - (10 - idx) * 1000).toISOString() },
  }));

  const resStepsPartial = await syncRemoteSessionUsage({
    target: {
      remoteKey: 'rk-steps',
      hostLabel: 'host-steps',
      environmentId: 'ssh:host-steps',
      rpcClient: {
        async getAllCascadeTrajectories() {
          return { ok: true, latencyMs: 1, data: [{ cascadeId: cid, trajectoryId: cid, stepCount: 10, lastModifiedTime: nowIso }] };
        },
        async getGeneratorMetadata() {
          return { ok: true, complete: true, nextOffset: 10, latencyMs: 1, data: genRecords };
        },
        async getTrajectorySteps() {
          return { ok: true, complete: false, partialReason: 'timeout', latencyMs: 1, data: firstFiveSteps };
        },
      },
    },
    nowMs,
  });
  assert.equal(resStepsPartial.receipts.length, 1);
  assert.ok(resStepsPartial.receipts[0].cursor_offset <= 5, `cursor_offset 不得跨过首个 ts=0 索引 5，实得 ${resStepsPartial.receipts[0].cursor_offset}`);
  assert.equal(resStepsPartial.receipts[0].incomplete, true);

  // 2) genComplete = false，截断页末条不得借用 lastModifiedSec
  const resGenPartial = await syncRemoteSessionUsage({
    target: {
      remoteKey: 'rk-gen',
      hostLabel: 'host-gen',
      environmentId: 'ssh:host-gen',
      rpcClient: {
        async getAllCascadeTrajectories() {
          return { ok: true, latencyMs: 1, data: [{ cascadeId: cid, trajectoryId: cid, stepCount: 10, lastModifiedTime: nowIso }] };
        },
        async getGeneratorMetadata() {
          return {
            ok: true,
            complete: false,
            partialReason: 'page_limit',
            nextOffset: 2,
            latencyMs: 1,
            data: [
              { executionId: 'g0', responseModel: 'gemini-3.8-flash', usage: { inputTokens: 100, outputTokens: 50 } },
              { executionId: 'g1', responseModel: 'gemini-3.8-flash', usage: { inputTokens: 100, outputTokens: 50 } },
            ],
          };
        },
        async getTrajectorySteps() {
          return { ok: true, complete: true, latencyMs: 1, data: [] };
        },
      },
    },
    nowMs,
  });
  assert.equal(resGenPartial.events.length, 2);
  assert.equal(resGenPartial.events[1].timestamp_seconds, 0, 'genComplete=false 时截断页末条不可错赋 lastModifiedSec');
});

// ==================== 1B-12 ====================
test('1B-12: projectProtobuf 嵌套输出精准计费、30MB 多跳步不爆字节预算及大内联行就地投影', () => withTmpDir(async dir => {
  // 1) 30MB 虚拟 BLOB 含 1500 个 20KB 跳过字段 + 尾部有效 usage
  const skipPayloadLen = 20 * 1024;
  const skipHeader = Buffer.concat([W.encodeVarint((8 << 3) | 2), W.encodeVarint(skipPayloadLen)]);
  const skipFieldLen = skipHeader.length + skipPayloadLen;
  const skipCount = 1500;
  const tail = W.encodeLengthDelimited(
    1,
    Buffer.concat([
      W.encodeString(19, 'gemini-3.8-flash'),
      W.encodeLengthDelimited(4, encodeUsageProto(321, 123)),
    ])
  );
  const totalSize = skipCount * skipFieldLen + tail.length;
  const projRes = projectProtobuf(
    totalSize,
    (offset, length) => {
      const out = Buffer.alloc(length);
      const tailStart = skipCount * skipFieldLen;
      if (offset + length > tailStart) {
        const l = Math.max(tailStart, offset);
        const r = Math.min(totalSize, offset + length);
        if (r > l) tail.copy(out, l - offset, l - tailStart, r - tailStart);
      }
      const firstIdx = Math.floor(offset / skipFieldLen);
      const lastIdx = Math.min(skipCount - 1, Math.floor((offset + length - 1) / skipFieldLen));
      for (let i = firstIdx; i <= lastIdx; i++) {
        const hStart = i * skipFieldLen;
        const l = Math.max(hStart, offset);
        const r = Math.min(hStart + skipHeader.length, offset + length);
        if (r > l) skipHeader.copy(out, l - offset, l - hStart, r - hStart);
      }
      return out;
    },
    GENERATION_PROJECTION,
    USAGE_PROTO_LIMITS
  );
  assert.ok(projRes.bytesRead < 2 * 1024 * 1024, `30MB 多跳步读取量应远低于预算，实得 ${projRes.bytesRead}`);
  assert.equal(ProtobufReader.findVarint(ProtobufReader.findField(ProtobufReader.findField(projRes.data, 1), 4), 2), 321);

  // 2) 4 层嵌套 100KB 输出载荷不误触 256KB output_budget
  const leafA = W.encodeLengthDelimited(5, Buffer.alloc(50_000, 0x61));
  const leafB = W.encodeLengthDelimited(5, Buffer.alloc(50_000, 0x62));
  const nested = W.encodeLengthDelimited(
    10,
    W.encodeLengthDelimited(
      5,
      W.encodeLengthDelimited(
        1,
        W.encodeLengthDelimited(9, Buffer.concat([leafA, leafB]))
      )
    )
  );
  const nestedSelection = { 10: { 5: { 1: { 9: { 5: true } } } } };
  const nestedProj = projectProtobuf(
    nested.length,
    (o, n) => nested.subarray(o, o + n),
    nestedSelection,
    { maxOutputBytes: 256 * 1024, maxFieldBytes: 64 * 1024 }
  );
  assert.ok(nestedProj.data.length > 100_000 && nestedProj.data.length < 110_000);

  // 3) executeUsageScan 对 >16KB 内联行就地投影压缩
  const dbPath = join(dir, 'inline-proj.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB)');
  const largeInline = Buffer.concat([
    W.encodeLengthDelimited(8, Buffer.alloc(40_000, 0x41)),
    W.encodeLengthDelimited(
      1,
      Buffer.concat([
        W.encodeString(19, 'gemini-3.8-flash'),
        W.encodeLengthDelimited(4, encodeUsageProto(777, 333)),
        W.encodeLengthDelimited(9, W.encodeLengthDelimited(4, W.encodeVarintField(1, 1_760_000_555))),
      ])
    ),
  ]);
  db.prepare('INSERT INTO gen_metadata VALUES(?,?)').run(0, largeInline);
  db.close();

  const scanRes = await runUsageDbScanInWorker({ dbPath });
  assert.equal(scanRes.ok, true);
  assert.equal(scanRes.genRows.length, 1);
  assert.equal(scanRes.genRows[0].projected, true);
  assert.ok(scanRes.genRows[0].data_blob.byteLength < 1024, '40KB 内联行应被就地投影压缩至 <1KB');
}));

// ==================== 1B-13 ====================
test('1B-13: SqliteReadSnapshot 对已取消 AbortSignal 立即早退且安全关闭', async () => {
  const controller = new AbortController();
  controller.abort(new Error('pre-aborted'));
  const snap = new SqliteReadSnapshot('/nonexistent/path.db', controller.signal);
  const res = await snap.query('SELECT 1');
  assert.equal(res.ok, false);
  assert.match(res.error ?? '', /pre-aborted/);
  await snap.close();
});

// ==================== 1B-14 ====================
test('1B-14: save-locks 改写 usd 即时刷新 rateRevision、snapshot_id 与 Worker 索引缓存', () => withTmpDir(async dir => {
  const ledger = new UsageLedger(dir);
  const key = makeHashKey('cache-inval-1b14');
  const ev = makeSimpleEvent({
    event_key: key,
    source_id: undefined,
    input_tokens: 1_000_000,
    output_tokens: 0,
    cached_tokens: 0,
    timestamp_seconds: 1_760_000_000,
  });
  await ledger.save([ev]);
  const price = { input: 1, output: 2, cached: 0.1 };
  await ledger.saveLocks({ [key]: { usd: 1.0, price } });

  const agg1 = await ledger.aggregate({
    prices: { 'gemini-3.8-flash': { model: 'gemini-3.8-flash', input: 1, output: 2, cached: 0.1 } },
    accountId: 'all',
    environmentId: 'all',
    accounts: [],
    now: 1_760_010_000,
  });
  assert.equal(agg1.all_time.estimated_usd, 1.0);

  // 仅改变 usd（保持 unit_price 相同）
  await ledger.saveLocks({ [key]: { usd: 2.5, price } });
  const agg2 = await ledger.aggregate({
    prices: { 'gemini-3.8-flash': { model: 'gemini-3.8-flash', input: 1, output: 2, cached: 0.1 } },
    accountId: 'all',
    environmentId: 'all',
    accounts: [],
    now: 1_760_010_000,
  });
  assert.equal(agg2.all_time.estimated_usd, 2.5);
  assert.notEqual(agg2.snapshot_id, agg1.snapshot_id);
}));

// ==================== 1B-16 + CE-13 ====================
test('1B-16 + CE-13: Protobuf 10 字节溢出 varint、非法 tag=0/回绕、负数写回与 Duration.nanos>=1e9 边界防护', () => {
  // 10 字节第 10 字节为 0x02（溢出）
  const overflow10 = Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02]);
  assert.equal(ProtobufReader.readVarint(overflow10, 0), null);
  const c1 = { pos: 0 };
  assert.equal(skipProtobufField(overflow10, c1, 0), false);
  const c2 = { pos: 0 };
  assert.equal(decodeVarint64(overflow10, c2), 0n);
  assert.equal(c2.pos, overflow10.length);

  // 零填充 tag=0 (0x00) 后面跟着合法 field 9
  const zeroTagPrefix = Buffer.concat([Buffer.from([0x00, 0x00]), W.encodeVarintField(9, 42)]);
  assert.equal(ProtobufReader.findVarint(zeroTagPrefix, 9), null);
  assert.equal(ProtobufReader.findField(zeroTagPrefix, 9), null);
  assert.deepEqual(ProtobufReader.stepIndices(Buffer.from([0x05, 0x01, 0x02, 0x03, 0x04])), []);

  // 超 32 位 tag (0x1_0000_0048，低 32 位回绕成 field 9 wire 0)
  const wrappedTag = Buffer.concat([W.encodeVarint(0x1_0000_0048n), W.encodeVarint(99)]);
  assert.equal(ProtobufReader.findVarint(wrappedTag, 9), null);

  // ProtobufWriter 负数编码可无损往返
  const negBuf = W.encodeVarint(-1);
  assert.equal(negBuf.length, 10);
  assert.deepEqual(ProtobufReader.readVarint(negBuf, 0), [-1, 10]);

  // Duration nanos >= 1e9 拒绝
  const badDuration = Buffer.concat([W.encodeVarintField(1, 0), W.encodeVarintField(2, 5_000_000_000_000)]);
  assert.equal(parseProtobufDurationSeconds(badDuration), undefined);
  const goodDuration = Buffer.concat([W.encodeVarintField(1, 2), W.encodeVarintField(2, 500_000_000)]);
  assert.equal(parseProtobufDurationSeconds(goodDuration), 2.5);
});

// ==================== 1B-17 ====================
test('1B-17: 较旧 observed_at 允许无损补全 1.3.0 流速字段且远端观测时间线抗时钟回拨', () => withTmpDir(async dir => {
  const ledger = new UsageLedger(dir);
  const key = makeHashKey('enrich-1b17');
  const tBase = 1_760_000_000_000;

  await ledger.save([
    makeSimpleEvent({
      event_key: key,
      source_observed_at: tBase + 3_600_000,
      account_id: 'acc-1',
      account_email: 'a@example.invalid',
      account_confidence: 'observed',
    }),
  ]);
  // 模拟睡眠漂移后以更小的 source_observed_at 重扫并携带 1.3.0 流速字段
  await ledger.save([
    makeSimpleEvent({
      event_key: key,
      source_observed_at: tBase,
      streaming_duration_seconds: 2.5,
      ttft_seconds: 0.4,
      thinking_effort: 'xhigh',
    }),
  ]);

  const loaded = await ledger.load();
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].streaming_duration_seconds, 2.5);
  assert.equal(loaded[0].ttft_seconds, 0.4);
  assert.equal(loaded[0].thinking_effort, 'xhigh');
  assert.equal(loaded[0].account_id, 'acc-1');
  assert.equal(loaded[0].source_observed_at, tBase + 3_600_000);

  // RemoteAccountObservationStore 时钟回拨保护
  const obsStore = new RemoteAccountObservationStore({ stateDir: dir });
  obsStore.recordObservation({ environmentId: 'ssh:box', email: 'a@example.invalid', observedAtSec: 2000 });
  obsStore.recordObservation({ environmentId: 'ssh:box', email: 'a@example.invalid', observedAtSec: 1500 }); // 时钟回拨
  obsStore.recordObservation({ environmentId: 'ssh:box', email: 'b@example.invalid', observedAtSec: 1600 }); // 切号且时钟回拨
  const rec = obsStore.getEnvironmentRecord('ssh:box');
  assert.equal(rec.segments[0].startedAt, 2000, '时钟回拨不得倒拉 startedAt');
  assert.equal(rec.segments[0].disconnectedAt, 2000);
  assert.equal(rec.segments[1].disconnectedAt, undefined, '活跃未闭合段必须位于段列表末尾');
  assert.ok(rec.segments[1].startedAt >= rec.segments[0].disconnectedAt);
  await obsStore.flush();
}));

// ==================== 1B-18, 1B-19, 1B-20, 1B-21, 1B-22 ====================
test('1B-18~1B-22: 历史 executor_metadata 单行容错、count 去重、明细旧键锁、目标择优与重估回执优先写盘', () => withTmpDir(async dir => {
  // 1B-18: executor_metadata 历史 2 条正常 + 1 条损坏 -> 保留 2 条
  const hudDbPath = join(dir, 'hud-exec.db');
  const hudDb = new DatabaseSync(hudDbPath);
  hudDb.exec('CREATE TABLE executor_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);');
  const validExec = W.encodeLengthDelimited(10, W.encodeLengthDelimited(1, W.encodeVarintField(1, 42)));
  const corruptExec = Buffer.from([0x0a, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x02]);
  hudDb.prepare('INSERT INTO executor_metadata VALUES(?,?)').run(1, validExec);
  hudDb.prepare('INSERT INTO executor_metadata VALUES(?,?)').run(2, corruptExec);
  hudDb.prepare('INSERT INTO executor_metadata VALUES(?,?)').run(3, validExec);
  hudDb.close();
  const hudScan = await runHudDbScanInWorker({ dbPath: hudDbPath, inlineBlobLimitBytes: 262_144 });
  assert.equal(hudScan.executorMetaHistoryBlobs?.length, 2);

  // 1B-19: count 去重已导入 legacyEvents，不双倍计数
  const countDir = join(dir, 'count-dedup');
  await mkdir(countDir, { recursive: true });
  const legacyEvs = Array.from({ length: 10 }, (_, i) =>
    makeSimpleEvent({ event_key: makeHashKey(`leg-${i}`), generation_index: i })
  );
  await writeFile(join(countDir, 'usage-ledger.json'), JSON.stringify({ version: 2, events: legacyEvs }));
  const countLedger = new UsageLedger(countDir);
  await countLedger.save(legacyEvs);
  assert.equal(await countLedger.count(), 10, '已导入 SQLite 的 legacyEvents 不得被双倍计数');

  // 1B-20: ledgerEventPage 回退 legacy_event_key 锁与 !source_id 锁定 usd + usage-report $0 部分计价对齐
  const pageDir = join(dir, 'page-legacy');
  await mkdir(pageDir, { recursive: true });
  const pageLedger = new UsageLedger(pageDir);
  const legKey = makeHashKey('page-leg-lock');
  const evKey = makeHashKey('page-ev-lock');
  await pageLedger.save([
    makeSimpleEvent({
      event_key: evKey,
      legacy_event_key: legKey,
      source_id: undefined,
      model: 'gemini-3.8-flash',
      input_tokens: 1_000_000,
      output_tokens: 0,
      cached_tokens: 0,
      timestamp_seconds: 1_760_000_000,
    }),
  ]);
  await pageLedger.saveLocks({ [legKey]: { usd: 3.25, price: { input: 1, output: 2, cached: 0.1 } } });
  const pageDb = new DatabaseSync(pageLedger.path);
  try {
    const agg = aggregateLedger(pageDb, {
      prices: { 'gemini-3.8-flash': { model: 'gemini-3.8-flash', input: 1, output: 2, cached: 0.1 } },
      accountId: 'all',
      environmentId: 'all',
      accounts: [],
      now: 1_760_001_000,
    });
    const page = ledgerEventPage(pageDb, {
      snapshot: agg.ledger_snapshot,
      period: 'all',
      query: '',
      offset: 0,
      limit: 10,
    });
    assert.equal(page.rows.length, 1);
    assert.equal(page.rows[0].priced, true);
    assert.equal(page.rows[0].estimated_usd, 3.25);
  } finally {
    pageDb.close();
  }

  // usage-report: $0 有效计价事件 + 未计价事件混合 -> partiallyPriced: true
  const evFree = makeSimpleEvent({ event_key: makeHashKey('free-ev'), model: 'free-model', timestamp_seconds: 1_760_000_000 });
  const evUnpriced = makeSimpleEvent({ event_key: makeHashKey('unp-ev'), model: 'free-model', timestamp_seconds: 0 });
  const report = buildUsageSummaryReport({
    allEvents: [evFree, evUnpriced],
    effectiveEvents: [evFree, evUnpriced],
    knownReceiptKeys: new Set(),
    unattributedRequests: 2,
    unattributedTokens: evFree.total_tokens + evUnpriced.total_tokens,
    accountMap: new Map([['all', { id: 'all', label: 'All', type: 'all', total_tokens: 3000, request_count: 2 }]]),
    accKey: 'all',
    environmentId: 'all',
    now: 1_760_000_100,
    rawPricing: { 'free-model': { model: 'free-model', input: 0, output: 0, cached: 0 } },
    pricing: { 'free-model': { model: 'free-model', input: 0, output: 0, cached: 0 } },
    calKey: '2025-10-10',
    rateLocks: {},
    resolvePricing: () => ({ model: 'free-model', input: 0, output: 0, cached: 0 }),
    lockedCost: ev => (ev.timestamp_seconds > 0 ? 0 : null),
    dbPathsCount: 1,
    archivedDbCount: 0,
    lastDiscoveredDatabaseCount: 1,
    cachedDatabasesCount: 0,
    liveEventsCount: 2,
    generationsScanned: 2,
    skippedLargeRecords: 0,
    failedDatabasesCount: 0,
    diagnostics: [],
    ledgerCorrupt: false,
    archivedUnavailable: false,
    storageWarnings: new Set(),
    pricingWarnings: [],
  });
  assert.equal(report.all_time.by_model[0].partiallyPriced, true);
  assert.equal(report.all_time.by_model[0].priced, false);

  // 1B-21: RemoteUsageSyncCoordinator 按状态择优选择 connected 目标
  let calledKey = '';
  const coord = new RemoteUsageSyncCoordinator({
    stateDir: join(dir, 'coord-rank'),
    getTargets: () => [
      {
        remoteKey: 'expired-win',
        hostLabel: 'same-host',
        environmentId: 'ssh:same-host',
        state: 'auth_expired',
        rpcClient: {
          async getAllCascadeTrajectories() {
            calledKey = 'expired-win';
            return { ok: false, reason: 'auth_expired', authExpired: true, latencyMs: 1 };
          },
          async getGeneratorMetadata() { return { ok: true, data: [], latencyMs: 1 }; },
          async getTrajectorySteps() { return { ok: true, data: [], latencyMs: 1 }; },
        },
      },
      {
        remoteKey: 'connected-win',
        hostLabel: 'same-host',
        environmentId: 'ssh:same-host',
        state: 'connected',
        rpcClient: {
          async getAllCascadeTrajectories() {
            calledKey = 'connected-win';
            return { ok: true, data: [], latencyMs: 1 };
          },
          async getGeneratorMetadata() { return { ok: true, data: [], latencyMs: 1 }; },
          async getTrajectorySteps() { return { ok: true, data: [], latencyMs: 1 }; },
        },
      },
    ],
  });
  const roundRes = await coord.syncNow();
  assert.equal(roundRes.ok, true);
  assert.equal(calledKey, 'connected-win');

  // 1B-22: 归档库发现采集 -wal 指纹
  const archGemini = join(dir, 'arch-wal');
  const archDir = join(archGemini, 'antigravity');
  await mkdir(archDir, { recursive: true });
  const archPath = join(archDir, 'token_usage_archive.db');
  await writeFile(archPath, Buffer.from('db-stub'));
  await writeFile(archPath + '-wal', Buffer.from('wal-payload-123456'));
  const discStats = new Map();
  await discoverDatabaseFiles(archGemini, ['antigravity'], discStats);
  assert.equal(discStats.get(archPath)?.walSize, 18);
  assert.ok((discStats.get(archPath)?.walMtimeMs ?? 0) > 0);

  // 1B-22: revalue apply 先写 applied 回执再同步镜像，即使镜像写盘失败也可 restore
  const revDir = join(dir, 'revalue-order');
  await mkdir(revDir, { recursive: true });
  const revLedger = new UsageLedger(revDir);
  const rk = makeHashKey('rev-order-ev');
  await revLedger.save([
    makeSimpleEvent({
      event_key: rk,
      model: 'gemini-3.8-flash',
      input_tokens: 1_000_000,
      output_tokens: 0,
      cached_tokens: 0,
      timestamp_seconds: 1_760_000_000,
    }),
  ]);
  await revLedger.saveLocks({ [rk]: { usd: 1.0, price: { input: 1, output: 2, cached: 0.1 } } });
  const ratesMirrorPath = join(revDir, 'usage-rate-locks.json');
  await writeFile(ratesMirrorPath, JSON.stringify({ version: 1, profiles: [{ input: 1, output: 2, cached: 0.1 }], entries: { [rk]: { usd: 1.0, p: 0 } } }));

  const revDb = new DatabaseSync(revLedger.path);
  try {
    const newPrices = { 'gemini-3.8-flash': { model: 'gemini-3.8-flash', input: 2, output: 4, cached: 0.2 } };
    const preview = revalueLedger(revDb, revLedger.path, {
      action: 'preview',
      mode: 'force_all',
      prices: newPrices,
      accounts: [],
      now: 1_760_010_000,
    });
    // 模拟 SQLite 提交后替换 ratesMirrorPath 时原子改名失败（不篡改提交前镜像校验）
    const originalRenameSync = fs.renameSync;
    fs.renameSync = (src, dest) => {
      if (dest === ratesMirrorPath) {
        throw Object.assign(new Error('fixture denied mirror rename'), { code: 'EACCES' });
      }
      return originalRenameSync(src, dest);
    };
    syncBuiltinESMExports();
    try {
      assert.throws(
        () =>
          revalueLedger(revDb, revLedger.path, {
            action: 'apply',
            confirmed: true,
            previewId: preview.previewId,
            prices: newPrices,
            accounts: [],
            now: 1_760_010_000,
          }),
        { code: 'EACCES' }
      );
    } finally {
      fs.renameSync = originalRenameSync;
      syncBuiltinESMExports();
    }
    // 恢复文件系统后，通过 SQLite revalue_journal 仍可顺利执行 restore 回滚至 $1.0
    const restored = revalueLedger(revDb, revLedger.path, {
      action: 'restore',
      confirmed: true,
      previewId: preview.previewId,
      prices: newPrices,
      accounts: [],
      now: 1_760_010_000,
    });
    assert.equal(restored.after, 1.0);
  } finally {
    revDb.close();
  }
}));

// ==================== 1B-11 ====================
test('1B-11: largeLedger 分批落盘中途失败时回灌 pendingLedgerEvents 且不将半截数据标为 complete', () => withTmpDir(async dir => {
  const geminiDir = join(dir, 'gemini');
  const convDir = join(geminiDir, 'antigravity', 'conversations');
  await mkdir(convDir, { recursive: true });
  const nowSec = Math.floor(Date.now() / 1000) - 60;

  // 创建 3 个会话库，每个库 4000 条生成记录（共 12000 条，触发 >=10000 分批 flush）
  for (let d = 0; d < 3; d++) {
    const dbPath = join(convDir, `batch-${d}.db`);
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB)');
    db.exec('BEGIN IMMEDIATE');
    const ins = db.prepare('INSERT INTO gen_metadata VALUES(?,?)');
    for (let i = 0; i < 4000; i++) {
      const blob = Buffer.concat([
        W.encodeLengthDelimited(
          1,
          Buffer.concat([
            W.encodeString(19, 'gemini-3.8-flash'),
            W.encodeLengthDelimited(4, encodeUsageProto(10, 5)),
            W.encodeLengthDelimited(9, W.encodeLengthDelimited(4, W.encodeVarintField(1, nowSec - i))),
          ])
        ),
        W.encodeLengthDelimited(4, Buffer.from(`db${d}-ev${i}`)),
      ]);
      ins.run(i, blob);
    }
    db.exec('COMMIT');
    db.close();
  }

  const mgr = new UsageStatsManager({ stateDir: dir, geminiDir });
  // 模拟已处于 largeLedger 模式，并在落盘时注入失败
  mgr.largeLedger = true;
  mgr.usageLedgerLoaded = true;
  mgr.ledger.save = async () => {
    throw new Error('ENOSPC: simulated disk full');
  };

  const summary = await mgr.getUsageSummary(true);
  // pendingLedgerEvents 中全部 12000 条事件均应回灌到 allEvents（零丢失），且不得标为 complete
  assert.equal(summary.all_time.totals.request_count, 12000);
  assert.notEqual(summary.availability, 'complete');
}));

// ==================== UsageLedger branch coverage regressions ====================
test('UsageLedger: pre-aborted/mid-queue AbortSignal, expired/queued deadlineMs, and closed-ledger guards', async t => {
  const sandbox = await createSandbox(t, 'gb-ledger-ctrl-');
  const ledger = new UsageLedger(sandbox.dir);
  sandbox.register(() => ledger.close());

  // 1) Pre-aborted signal bypasses empty-store short-circuit and rejects with AbortError
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    () => ledger.load({ signal: preAborted.signal }),
    err => err?.name === 'AbortError'
  );
  assert.equal(ledger.hasActiveWorkerForTest(), false);

  // 2) Expired deadlineMs rejects immediately before touching worker
  await assert.rejects(
    () => ledger.review({ deadlineMs: Date.now() - 10 }),
    /timeout|超时/i
  );

  // Seed store so subsequent reads hit the worker
  await ledger.save([makeSimpleEvent({ seed: 'ctrl-seed-1' })]);
  assert.equal(ledger.hasActiveWorkerForTest(), true);

  // Pre-aborted signal on non-empty store
  await assert.rejects(
    () => ledger.review({ signal: preAborted.signal }),
    err => err?.name === 'AbortError'
  );

  // 3) Mid-queue AbortSignal cancels queued read without breaking earlier in-flight request
  await ledger.recycleWorker();
  const midAbort = new AbortController();
  const firstInFlight = ledger.version();
  const queuedAborted = ledger.review({ signal: midAbort.signal });
  midAbort.abort();
  await assert.rejects(() => queuedAborted, err => err?.name === 'AbortError');
  assert.equal(typeof (await firstInFlight), 'string');

  // 4) Queued deadlineMs expires before dispatch while earlier worker startup/request completes
  await ledger.recycleWorker();
  const blockingOp = ledger.version();
  const queuedTimedOut = ledger.review({ deadlineMs: Date.now() + 2 });
  await assert.rejects(() => queuedTimedOut, /timeout|超时/i);
  assert.equal(typeof (await blockingOp), 'string');

  // 5) close() rejects later requests and recycleWorker() after close() is a no-op
  await ledger.close();
  assert.equal(ledger.hasActiveWorkerForTest(), false);
  await assert.rejects(() => ledger.version(), /UsageLedger is closed/);
  await assert.rejects(() => ledger.load(), /UsageLedger is closed/);
  await ledger.recycleWorker();
});

test('UsageLedger: worker idle reclaim via setLedgerWorkerIdleTtlForTest and recycleWorker() reuse', async t => {
  const sandbox = await createSandbox(t, 'gb-ledger-idle-');
  sandbox.register(() => setLedgerWorkerIdleTtlForTest());
  const ledger = new UsageLedger(sandbox.dir);
  sandbox.register(() => ledger.close());

  // Reset/invalid TTL falls back cleanly; short positive TTL enables deterministic idle reclaim
  setLedgerWorkerIdleTtlForTest(0);
  setLedgerWorkerIdleTtlForTest(undefined);
  setLedgerWorkerIdleTtlForTest(150);

  assert.equal(ledger.hasActiveWorkerForTest(), false);
  assert.equal(await ledger.version(), '[0,0]');
  assert.equal(ledger.hasActiveWorkerForTest(), true);

  const deadline = Date.now() + 3000;
  while (ledger.hasActiveWorkerForTest() && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(ledger.hasActiveWorkerForTest(), false, 'idle timer should terminate inactive worker');

  // Restore default idle TTL so subsequent active-worker assertions cannot race under CI load
  setLedgerWorkerIdleTtlForTest();

  // Subsequent request respawns worker cleanly
  await ledger.save([makeSimpleEvent({ seed: 'after-idle-reclaim' })]);
  assert.equal(ledger.hasActiveWorkerForTest(), true);

  // recycleWorker() terminates active worker while keeping instance usable
  await ledger.recycleWorker();
  assert.equal(ledger.hasActiveWorkerForTest(), false);
  assert.equal(await ledger.count(), 1);
  assert.equal(ledger.hasActiveWorkerForTest(), true);
});

test('UsageLedger: empty-store short-circuit reads and migration/legacy artifact detection', async t => {
  const sandbox = await createSandbox(t, 'gb-ledger-empty-');

  // 1) Completely empty store short-circuits reads without spawning a worker
  const emptyDir = sandbox.join('empty');
  await mkdir(emptyDir, { recursive: true });
  const emptyLedger = new UsageLedger(emptyDir);
  sandbox.register(() => emptyLedger.close());

  assert.deepEqual(await emptyLedger.load(), []);
  assert.deepEqual(await emptyLedger.locks(), {});
  assert.deepEqual(await emptyLedger.receipts(), {});
  assert.deepEqual(await emptyLedger.localSourceReceipts(), {});
  assert.deepEqual(await emptyLedger.ledgerState(), {
    exists: false,
    instanceId: null,
    maxSeq: 0,
    rateRevision: 0,
    eventsCount: 0,
    localSourceReceipts: {},
  });
  assert.equal(await emptyLedger.count(), 0);
  assert.deepEqual(await emptyLedger.loadQuotaCycleSnapshots(), []);
  assert.equal(emptyLedger.hasActiveWorkerForTest(), false);

  // backfillEventIndexStep on empty store exits early without spawning worker
  const emptyBackfill = await emptyLedger.backfillEventIndexStep({ batchSize: 10, timeBudgetMs: 10 });
  assert.deepEqual(emptyBackfill, { done: true, processed: 0, ready: false, progressed: false });
  assert.equal(emptyLedger.hasActiveWorkerForTest(), false);

  // 2) Synthetic .v3-swap.journal disables short-circuit and triggers worker dispatch
  const journalDir = sandbox.join('journal');
  await mkdir(journalDir, { recursive: true });
  const journalLedger = new UsageLedger(journalDir);
  sandbox.register(() => journalLedger.close());
  await writeFile(`${journalLedger.path}.v3-swap.journal`, JSON.stringify({ state: 'pending' }));
  await journalLedger.count().catch(() => {});
  assert.equal(journalLedger.hasActiveWorkerForTest(), true);

  // 3) Synthetic .v2-pre-v3.bak (without sqlite db) disables short-circuit and triggers worker dispatch
  const bakDir = sandbox.join('bak');
  await mkdir(bakDir, { recursive: true });
  const bakLedger = new UsageLedger(bakDir);
  sandbox.register(() => bakLedger.close());
  await writeFile(`${bakLedger.path}.v2-pre-v3.bak`, '');
  await bakLedger.count().catch(() => {});
  assert.equal(bakLedger.hasActiveWorkerForTest(), true);

  // 4) Legacy usage-ledger.json disables short-circuit and loads via worker
  const legacyJsonDir = sandbox.join('legacy-json');
  await mkdir(legacyJsonDir, { recursive: true });
  const legacyEvent = makeSimpleEvent({ seed: 'legacy-json-detect' });
  await writeFile(join(legacyJsonDir, 'usage-ledger.json'), JSON.stringify({ version: 2, events: [legacyEvent] }));
  const legacyJsonLedger = new UsageLedger(legacyJsonDir);
  sandbox.register(() => legacyJsonLedger.close());
  const loadedLegacy = await legacyJsonLedger.load();
  assert.equal(loadedLegacy.length, 1);
  assert.equal(loadedLegacy[0].event_key, legacyEvent.event_key);
  assert.equal(legacyJsonLedger.hasActiveWorkerForTest(), true);

  const importRes = await legacyJsonLedger.importLegacyBaseline();
  assert.equal(typeof importRes.imported, 'boolean');

  // 5) Legacy usage-rate-locks.json disables locks() short-circuit and loads via worker
  const locksJsonDir = sandbox.join('locks-json');
  await mkdir(locksJsonDir, { recursive: true });
  const lockKey = makeHashKey('legacy-rate-lock-detect');
  await writeFile(
    join(locksJsonDir, 'usage-rate-locks.json'),
    JSON.stringify({
      version: 1,
      profiles: [{ input: 1, output: 2, cached: 0.1 }],
      entries: { [lockKey]: { usd: 0.75, p: 0 } },
    })
  );
  const locksJsonLedger = new UsageLedger(locksJsonDir);
  sandbox.register(() => locksJsonLedger.close());
  assert.deepEqual(await locksJsonLedger.locks(), {});
  assert.equal(locksJsonLedger.hasActiveWorkerForTest(), true);
  const importedLocks = await locksJsonLedger.importLegacyBaseline();
  assert.equal(importedLocks.imported, true);
  const loadedLocks = await locksJsonLedger.locks();
  assert.equal(loadedLocks[lockKey]?.usd, 0.75);
});

test('UsageLedger: save() normalization and public facade methods', async t => {
  const sandbox = await createSandbox(t, 'gb-ledger-facade-');
  const ledger = new UsageLedger(sandbox.dir);
  sandbox.register(() => ledger.close());

  // 1) save() empty and non-array short-circuit paths without spawning worker
  assert.deepEqual(await ledger.save([]), {
    saved: 0,
    locksWritten: 0,
    receiptsWritten: 0,
    localSourceReceiptsWritten: 0,
  });
  assert.deepEqual(
    await ledger.save(null, {
      receipts: 'invalid',
      localSourceReceipts: 123,
      archivedFileStamp: '',
    }),
    {
      saved: 0,
      locksWritten: 0,
      receiptsWritten: 0,
      localSourceReceiptsWritten: 0,
    }
  );
  assert.equal(ledger.hasActiveWorkerForTest(), false);

  // 2) save() with receipts, localSourceReceipts, and archivedFileStamp
  const saveReceipts = await ledger.save([], {
    receipts: [
      {
        source_id: 'remote-src-1',
        environment_id: 'ssh:box',
        cursor_offset: 3,
        step_offset: 3,
        last_modified_sec: 1_760_000_000,
        step_count: 3,
        committed_at: 1_760_000_100,
      },
    ],
  });
  assert.equal(saveReceipts.receiptsWritten, 1);
  const receipts = await ledger.receipts({ scopedByEnvironment: true });
  assert.ok(Object.keys(receipts).length >= 1);

  const saveLocalReceipts = await ledger.save([], {
    localSourceReceipts: [
      {
        source_id: 'local-conv-1',
        mtime_ms: 1_760_000_000_000,
        size: 4096,
        wal_mtime_ms: 0,
        wal_size: 0,
        projection_version: 1,
        committed_at: 1_760_000_200,
      },
    ],
  });
  assert.equal(saveLocalReceipts.localSourceReceiptsWritten, 1);
  const localReceipts = await ledger.localSourceReceipts();
  assert.equal(localReceipts['local-conv-1']?.size, 4096);

  await ledger.save([], { archivedFileStamp: 'archive-stamp-v1' });
  const state = await ledger.ledgerState({ includeReceipts: true });
  assert.equal(state.exists, true);
  assert.equal(state.archivedFileStamp, 'archive-stamp-v1');
  assert.equal(state.localSourceReceipts['local-conv-1']?.size, 4096);

  // 3) Seed events and exercise prune, compact, review, revalue, aggregate, renew, events, backfill
  const mainEv = makeSimpleEvent({
    seed: 'facade-main-ev',
    db_file: 'main-conv.db',
    generation_index: 0,
    account_id: 'acc-facade',
    account_email: 'facade@example.invalid',
    timestamp_seconds: 1_760_000_000,
  });
  const cloneEv = makeSimpleEvent({
    seed: 'facade-clone-ev',
    db_file: 'fork-clone.db',
    generation_index: 3,
    account_id: 'acc-facade',
    account_email: 'facade@example.invalid',
    timestamp_seconds: 1_760_000_050,
  });
  await ledger.save([mainEv, cloneEv]);

  const prices = {
    'gemini-3.8-flash': { model: 'gemini-3.8-flash', input: 1, output: 2, cached: 0.1 },
  };
  await ledger.prune();
  const compactRes = await ledger.compact({ force: true, keepBackup: false });
  assert.equal(typeof compactRes.compacted, 'boolean');

  const reviewRes = await ledger.review();
  assert.equal(typeof reviewRes, 'object');

  const revalueRes = await ledger.revalue({
    action: 'preview',
    mode: 'unpriced_only',
    prices,
    accounts: [],
    now: 1_760_010_000,
  });
  assert.equal(typeof revalueRes, 'object');

  const agg = await ledger.aggregate({
    prices,
    accountId: 'all',
    environmentId: 'all',
    accounts: [],
    now: 1_760_010_000,
  });
  assert.equal(agg.all_time.totals.request_count, 2);

  const renewed = await ledger.renew(agg.ledger_snapshot);
  assert.equal(typeof renewed, 'boolean');

  const eventPage = await ledger.events({
    snapshot: agg.ledger_snapshot,
    period: 'all',
    query: '',
    offset: 0,
    limit: 10,
  });
  assert.equal(eventPage.total, 2);

  const backfillRes = await ledger.backfillEventIndexStep({ batchSize: 100, timeBudgetMs: 25 });
  assert.equal(typeof backfillRes.done, 'boolean');

  // 4) purgeForkedClones() normalization and deletion
  assert.deepEqual(await ledger.purgeForkedClones(null), { deleted: 0 });
  assert.deepEqual(
    await ledger.purgeForkedClones([
      { dbFile: '   ', excludedGenIndices: [1] },
      { dbFile: 'fork-clone.db', excludedGenIndices: [-1, 1.5, 'bad'] },
      { dbFile: 'fork-clone.db', excludedGenIndices: null },
    ]),
    { deleted: 0 }
  );
  const purged = await ledger.purgeForkedClones([
    { dbFile: ' fork-clone.db ', excludedGenIndices: [3, 3] },
  ]);
  assert.equal(purged.deleted, 1);
  assert.equal(await ledger.count(), 1);

  // 5) Quota cycle snapshots, insights, and annual report facades
  assert.deepEqual(await ledger.recordQuotaCycleSnapshots(null), { recorded: 0 });
  assert.deepEqual(await ledger.recordQuotaCycleSnapshots([]), { recorded: 0 });
  const recorded = await ledger.recordQuotaCycleSnapshots([
    {
      snapshot_key: 'snap-facade-1',
      account_id: 'acc-facade',
      account_email: 'facade@example.invalid',
      subscription_tier: 'pro',
      environment_kind: 'local',
      environment_id: 'local',
      pool_key: 'gemini',
      pool_display_name: 'Gemini',
      is_standalone: false,
      included_subfamilies: ['gemini-3.8-flash'],
      excluded_subfamilies: [],
      window_kind: '5h',
      cycle_start_sec: 1_760_000_000,
      cycle_reset_sec: 1_760_018_000,
      cycle_bucket_sec: 1_760_000_000,
      remaining_pct: 80,
      used_pct: 20,
      observed_at: 1_760_001_000,
      source: 'live',
    },
  ]);
  assert.equal(recorded.recorded, 1);
  const snapshots = await ledger.loadQuotaCycleSnapshots({ accountId: 'acc-facade' });
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].snapshot_key, 'snap-facade-1');

  const insights = await ledger.queryInsights({
    range: 'all',
    accountId: 'all',
    nowMs: 1_760_010_000_000,
    locale: 'en',
  });
  assert.equal(typeof insights, 'object');

  const annual = await ledger.queryAnnualReport({
    year: 2025,
    accountId: 'all',
    nowMs: 1_760_010_000_000,
    locale: 'en',
  });
  assert.equal(typeof annual, 'object');
});

// ==================== Direct handleSaveOp fault-injection & reconciliation tests ====================
function openV3SaveFixture(sandbox, name = 'save-op.db') {
  const dbPath = sandbox.join(name);
  const db = new DatabaseSync(dbPath);
  sandbox.register(() => db.close());
  ensureLedgerSchemaInitialized(db, dbPath, 0);
  return { db, dbPath };
}

function seedRawV3Event(db, event, meta = {}) {
  const placeholders = new Array(38).fill('?').join(',');
  db.prepare(`INSERT INTO events(${V3_EVENTS_COLUMNS_SQL}) VALUES(${placeholders})`).run(
    ...ledgerEventToV3BindParams(event, meta),
  );
}

test('handleSaveOp: input validation, corrupt usage-rate-locks.json fallback, and archivedFileStamp persistence', async t => {
  const sandbox = await createSandbox(t, 'gb-saveop-valid-');
  const { db, dbPath } = openV3SaveFixture(sandbox);

  // 1) Malformed event, sync receipt, and local source receipt are rejected before DB writes
  assert.throws(
    () => handleSaveOp(db, dbPath, [{ ...makeSimpleEvent({ seed: 'bad-ev' }), total_tokens: 999999 }], undefined, () => []),
    /非法|invalid|事件|event/i,
  );
  assert.throws(
    () =>
      handleSaveOp(
        db,
        dbPath,
        [],
        { receipts: [{ source_id: 's1', environment_id: 'local', cursor_offset: -1 }] },
        () => [],
      ),
    /非法|invalid|事件|event/i,
  );
  assert.throws(
    () =>
      handleSaveOp(
        db,
        dbPath,
        [],
        { localSourceReceipts: [{ source_id: 'l1', mtime_ms: 1, size: -5 }] },
        () => [],
      ),
    /非法|invalid|事件|event/i,
  );
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n), 0);

  // 2) Corrupt usage-rate-locks.json when billingPrices is omitted logs warning and still commits event + archivedFileStamp
  await writeFile(sandbox.join('usage-rate-locks.json'), '{not-valid-json');
  const ev = makeSimpleEvent({ seed: 'corrupt-rates-fallback' });
  const res = handleSaveOp(
    db,
    dbPath,
    [ev],
    {
      receipts: [
        {
          source_id: 'remote-r1',
          environment_id: 'ssh:host-1',
          cursor_offset: 2,
          step_offset: 2,
          last_modified_sec: 1_760_000_000,
          step_count: 2,
          committed_at: 1_760_000_100,
          incomplete: true,
          unresolved_ts_offset: 1,
        },
      ],
      localSourceReceipts: [
        {
          source_id: 'local-r1',
          mtime_ms: 1_760_000_000_000,
          size: 1024,
          wal_mtime_ms: 0,
          wal_size: 0,
          projection_version: 1,
          committed_at: 1_760_000_100,
        },
      ],
      archivedFileStamp: 'archive-stamp-direct-v1',
    },
    () => [],
  );

  assert.equal(res.saved, 1);
  assert.equal(res.receiptsWritten, 1);
  assert.equal(res.localSourceReceiptsWritten, 1);
  assert.equal(readLedgerMeta(db, 'imported_archived_file_stamp'), 'archive-stamp-direct-v1');
  const receiptRow = db.prepare('SELECT incomplete, unresolved_ts_offset FROM sync_receipts WHERE source_id=?').get('remote-r1');
  assert.equal(Number(receiptRow?.incomplete), 1);
  assert.equal(Number(receiptRow?.unresolved_ts_offset), 1);
});

test('handleSaveOp: BEFORE INSERT trigger abort verifies safeRollback atomicity across events, receipts, and ledger_meta', async t => {
  const sandbox = await createSandbox(t, 'gb-saveop-rollback-');
  const { db, dbPath } = openV3SaveFixture(sandbox);

  const okEvent = makeSimpleEvent({ seed: 'rb-ok-1' });
  const abortEvent = makeSimpleEvent({ seed: 'rb-abort-2', generation_index: 1 });
  db.exec(
    `CREATE TRIGGER fail_save_on_abort_key BEFORE INSERT ON events WHEN NEW.event_key = '${abortEvent.event_key}' BEGIN SELECT RAISE(ABORT, 'injected_saveop_abort'); END;`,
  );

  assert.throws(
    () =>
      handleSaveOp(
        db,
        dbPath,
        [okEvent, abortEvent],
        {
          receipts: [
            {
              source_id: 'rb-src',
              environment_id: 'ssh:rb',
              cursor_offset: 1,
              step_offset: 1,
              last_modified_sec: 1_760_000_000,
              step_count: 1,
              committed_at: 1_760_000_100,
            },
          ],
          archivedFileStamp: 'should-rollback-stamp',
        },
        () => [],
      ),
    /injected_saveop_abort/,
  );

  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n), 0);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM event_revisions').get()?.n), 0);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM sync_receipts').get()?.n), 0);
  assert.equal(readLedgerMeta(db, 'imported_archived_file_stamp'), null);
});

test('handleSaveOp: writtenLocks returns entries within limit and truncates above 2048 unique locks', async t => {
  const sandbox = await createSandbox(t, 'gb-saveop-locks-');
  const { db, dbPath } = openV3SaveFixture(sandbox);
  const billingPrices = {
    'gemini-3.8-flash': { model: 'gemini-3.8-flash', input: 1, output: 2, cached: 0.1 },
  };

  // Below limit: writtenLocks is returned
  const singleEv = makeSimpleEvent({ seed: 'locks-single-ev', generation_index: 0 });
  const smallRes = handleSaveOp(db, dbPath, [singleEv], { billingPrices }, () => []);
  assert.equal(smallRes.locksWritten, 1);
  assert.ok(smallRes.writtenLocks && Object.hasOwn(smallRes.writtenLocks, singleEv.event_key));

  // Above 2048 unique locks in a single save: writtenLocks is omitted due to truncation
  const bulkEvents = Array.from({ length: 2049 }, (_, i) =>
    makeSimpleEvent({
      seed: `locks-bulk-${i}`,
      generation_index: i + 1,
      timestamp_seconds: 1_760_000_000 + i,
    }),
  );
  const bulkRes = handleSaveOp(db, dbPath, bulkEvents, { billingPrices }, () => []);
  assert.equal(bulkRes.saved, 2049);
  assert.equal(bulkRes.locksWritten, 2049);
  assert.equal(bulkRes.writtenLocks, undefined, 'writtenLocks must be omitted once unique locks exceed 2048');
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM rate_locks').get()?.n), 2050);
});

test('handleSaveOp: reverse execution backfill, forward execution backfill, and ambiguous slot handling', async t => {
  const sandbox = await createSandbox(t, 'gb-saveop-exec-backfill-');
  const { db, dbPath } = openV3SaveFixture(sandbox);

  // 1) Reverse execution backfill: empty-execution observation arrives after explicit execution
  const revCanon = makeSimpleEvent({
    seed: 'rev-canon',
    source_id: 'src-rev-slot',
    generation_index: 1,
    execution: 'exec-rev-1',
    input_tokens: 1000,
    output_tokens: 500,
    total_tokens: 1500,
    source_observed_at: 2_000,
  });
  handleSaveOp(db, dbPath, [revCanon], undefined, () => []);

  const revEmptyKey = computeEmptyExecutionEventKey('src-rev-slot', 1);
  const revIncoming = makeSimpleEvent({
    event_key: revEmptyKey,
    source_id: 'src-rev-slot',
    generation_index: 1,
    input_tokens: 1200,
    output_tokens: 600,
    total_tokens: 1800,
    streaming_duration_seconds: 2.25,
    source_observed_at: 3_000,
  });
  handleSaveOp(db, dbPath, [revIncoming], undefined, () => []);

  const revAlias = db.prepare('SELECT event_key FROM event_aliases WHERE legacy_key=?').get(revEmptyKey);
  assert.equal(revAlias?.event_key, revCanon.event_key);
  const revUpdated = db
    .prepare('SELECT execution, input_tokens, streaming_duration_seconds FROM events WHERE event_key=?')
    .get(revCanon.event_key);
  assert.equal(revUpdated?.execution, 'exec-rev-1');
  assert.equal(Number(revUpdated?.input_tokens), 1200);
  assert.equal(Number(revUpdated?.streaming_duration_seconds), 2.25);

  // 2) Reverse ambiguous slot (F11): pre-existing alias pointing to explicit execution is unbound when a second compatible execution exists
  const ambigExecA = makeSimpleEvent({
    seed: 'rev-ambig-a',
    source_id: 'src-rev-ambig',
    generation_index: 2,
    execution: 'exec-ambig-a',
    source_observed_at: 1_000,
  });
  const ambigExecB = makeSimpleEvent({
    seed: 'rev-ambig-b',
    source_id: 'src-rev-ambig',
    generation_index: 2,
    execution: 'exec-ambig-b',
    source_observed_at: 1_500,
  });
  handleSaveOp(db, dbPath, [ambigExecA, ambigExecB], undefined, () => []);
  const ambigEmptyKey = computeEmptyExecutionEventKey('src-rev-ambig', 2);
  db.prepare('INSERT INTO event_aliases(legacy_key,event_key) VALUES(?,?)').run(ambigEmptyKey, ambigExecA.event_key);

  const ambigEmptyEv = makeSimpleEvent({
    event_key: ambigEmptyKey,
    source_id: 'src-rev-ambig',
    generation_index: 2,
    source_observed_at: 2_000,
  });
  handleSaveOp(db, dbPath, [ambigEmptyEv], undefined, () => []);
  assert.equal(db.prepare('SELECT event_key FROM event_aliases WHERE legacy_key=?').get(ambigEmptyKey), undefined);
  assert.ok(db.prepare('SELECT event_key FROM events WHERE event_key=?').get(ambigEmptyKey));

  // 3) Forward execution backfill: explicit execution arrives after empty-execution record and inherits its rate lock
  const fwdEmptyKey = computeEmptyExecutionEventKey('src-fwd-slot', 3);
  const fwdEmptyEv = makeSimpleEvent({
    event_key: fwdEmptyKey,
    source_id: 'src-fwd-slot',
    generation_index: 3,
    streaming_duration_seconds: 1.5,
    source_observed_at: 1_000,
  });
  handleSaveOp(db, dbPath, [fwdEmptyEv], undefined, () => []);
  db.prepare('INSERT INTO rate_locks(event_key,unit_price,usd) VALUES(?,?,?)').run(
    fwdEmptyKey,
    JSON.stringify({ input: 1, output: 2, cached: 0.1 }),
    0.77,
  );

  const fwdExplicitEv = makeSimpleEvent({
    seed: 'fwd-explicit',
    source_id: 'src-fwd-slot',
    generation_index: 3,
    execution: 'exec-fwd-3',
    source_observed_at: 2_000,
  });
  handleSaveOp(db, dbPath, [fwdExplicitEv], undefined, () => []);
  assert.equal(
    db.prepare('SELECT event_key FROM event_aliases WHERE legacy_key=?').get(fwdEmptyKey)?.event_key,
    fwdExplicitEv.event_key,
  );
  assert.equal(
    Number(db.prepare('SELECT usd FROM rate_locks WHERE event_key=?').get(fwdExplicitEv.event_key)?.usd),
    0.77,
  );

  // 4) Forward ambiguous slot: another compatible explicit execution already exists at the same slot -> do NOT alias empty row
  const fwdAmbigEmptyKey = computeEmptyExecutionEventKey('src-fwd-ambig', 4);
  const fwdAmbigEmpty = makeSimpleEvent({
    event_key: fwdAmbigEmptyKey,
    source_id: 'src-fwd-ambig',
    generation_index: 4,
    source_observed_at: 1_000,
  });
  const fwdAmbigExisting = makeSimpleEvent({
    seed: 'fwd-ambig-existing',
    source_id: 'src-fwd-ambig',
    generation_index: 4,
    execution: 'exec-other-4',
    source_observed_at: 1_200,
  });
  seedRawV3Event(db, fwdAmbigEmpty, { observedAt: 1_000 });
  seedRawV3Event(db, fwdAmbigExisting, { observedAt: 1_200 });

  const fwdAmbigNew = makeSimpleEvent({
    seed: 'fwd-ambig-new',
    source_id: 'src-fwd-ambig',
    generation_index: 4,
    execution: 'exec-new-4',
    source_observed_at: 2_000,
  });
  handleSaveOp(db, dbPath, [fwdAmbigNew], undefined, () => []);
  assert.equal(db.prepare('SELECT event_key FROM event_aliases WHERE legacy_key=?').get(fwdAmbigEmptyKey), undefined);
});

test('handleSaveOp: cross-environment same-key conflict scoping creates and reuses conflict-scoped keys', async t => {
  const sandbox = await createSandbox(t, 'gb-saveop-xenv-');
  const { db, dbPath } = openV3SaveFixture(sandbox);

  const sharedKey = makeHashKey('xenv-shared-key');
  const hostA = makeSimpleEvent({
    event_key: sharedKey,
    source_id: 'src-xenv',
    generation_index: 5,
    execution: 'exec-xenv',
    environment_kind: 'ssh',
    environment_id: 'ssh:host-a',
    input_tokens: 1000,
    output_tokens: 500,
    total_tokens: 1500,
    source_observed_at: 1_000,
  });
  handleSaveOp(db, dbPath, [hostA], undefined, () => []);

  // Incompatible cross-environment event with same base key -> allocated under conflict-scoped key
  const hostB = makeSimpleEvent({
    event_key: sharedKey,
    legacy_event_key: sharedKey,
    source_id: 'src-xenv',
    generation_index: 5,
    execution: 'exec-xenv',
    environment_kind: 'ssh',
    environment_id: 'ssh:host-b',
    input_tokens: 9000,
    output_tokens: 500,
    total_tokens: 9500,
    source_observed_at: 2_000,
  });
  handleSaveOp(db, dbPath, [hostB], undefined, () => []);

  const scopedKey = resolveConflictScopedEventKey(sharedKey, hostB);
  assert.notEqual(scopedKey, sharedKey);
  assert.ok(buildConflictScopedEventKey(sharedKey, 'ssh:host-b'));
  const scopedRow = db.prepare('SELECT env_id, input_tokens, legacy_event_key FROM events WHERE event_key=?').get(scopedKey);
  assert.equal(scopedRow?.env_id, 'ssh:host-b');
  assert.equal(Number(scopedRow?.input_tokens), 9000);
  assert.equal(scopedRow?.legacy_event_key, '', 'legacy_event_key matching colliding baseKey must be stripped');

  // Subsequent compatible update for host-b reuses the existing conflict-scoped candidate instead of creating a 3rd row
  const hostBUpdate = makeSimpleEvent({
    event_key: sharedKey,
    source_id: 'src-xenv',
    generation_index: 5,
    execution: 'exec-xenv',
    environment_kind: 'ssh',
    environment_id: 'ssh:host-b',
    input_tokens: 9000,
    output_tokens: 500,
    total_tokens: 9500,
    streaming_duration_seconds: 3.5,
    source_observed_at: 3_000,
  });
  handleSaveOp(db, dbPath, [hostBUpdate], undefined, () => []);

  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n), 2);
  const updatedScoped = db.prepare('SELECT streaming_duration_seconds FROM events WHERE event_key=?').get(scopedKey);
  assert.equal(Number(updatedScoped?.streaming_duration_seconds), 3.5);
});

test('handleSaveOp: legacy-match merges, older-observation preservation, canonical alias redirect, and bindAliases conflict cleanup', async t => {
  const sandbox = await createSandbox(t, 'gb-saveop-legacy-merge-');
  const { db, dbPath } = openV3SaveFixture(sandbox);

  // 1) Legacy-match merge where stored legacy row is NEWER than incoming event
  const legMerge = makeHashKey('leg-merge-newer');
  const legOld = makeSimpleEvent({
    seed: 'leg-merge-old',
    legacy_event_key: legMerge,
    input_tokens: 1000,
    output_tokens: 500,
    total_tokens: 1500,
    streaming_duration_seconds: 4.2,
    source_observed_at: 1_000,
  });
  const legNewer = makeSimpleEvent({
    seed: 'leg-merge-new',
    legacy_event_key: legMerge,
    input_tokens: 2500,
    output_tokens: 500,
    total_tokens: 3000,
    account_id: 'acc-leg',
    account_confidence: 'observed',
    source_observed_at: 5_000,
  });
  seedRawV3Event(db, legOld, { observedAt: 1_000 });
  seedRawV3Event(db, legNewer, { observedAt: 5_000 });
  db.prepare('INSERT INTO rate_locks(event_key,unit_price,usd) VALUES(?,?,?)').run(
    legMerge,
    JSON.stringify({ input: 1, output: 2, cached: 0.1 }),
    0.25,
  );
  // Mark dedup maintenance done so handleSaveOp's own legacy-match merge path executes directly
  db.prepare("INSERT OR REPLACE INTO ledger_maintenance VALUES('dedup_legacy_aliases_v1', ?)").run(Date.now());

  const incomingCanon = makeSimpleEvent({
    seed: 'leg-merge-canon',
    legacy_event_key: legMerge,
    execution: 'exec-leg-merge',
    input_tokens: 1000,
    output_tokens: 500,
    total_tokens: 1500,
    source_observed_at: 2_000,
  });
  handleSaveOp(db, dbPath, [incomingCanon], undefined, () => []);

  const mergedCanon = db
    .prepare('SELECT input_tokens, streaming_duration_seconds, observed_at, account_id FROM events WHERE event_key=?')
    .get(incomingCanon.event_key);
  assert.equal(Number(mergedCanon?.input_tokens), 2500);
  assert.equal(Number(mergedCanon?.streaming_duration_seconds), 4.2);
  assert.equal(Number(mergedCanon?.observed_at), 5_000);
  assert.equal(mergedCanon?.account_id, 'acc-leg');
  assert.equal(
    db.prepare('SELECT event_key FROM event_aliases WHERE legacy_key=?').get(legNewer.event_key)?.event_key,
    incomingCanon.event_key,
  );
  assert.equal(
    db.prepare('SELECT event_key FROM event_aliases WHERE legacy_key=?').get(legOld.event_key)?.event_key,
    incomingCanon.event_key,
  );
  assert.equal(
    db.prepare('SELECT event_key FROM event_aliases WHERE legacy_key=?').get(legMerge)?.event_key,
    incomingCanon.event_key,
  );

  // 2) Older incoming observation on existing sameKeyStored with an unaliased legacy match and no enrichment
  const legSame = makeHashKey('leg-same-older');
  const storedNewer = makeSimpleEvent({
    seed: 'same-newer-1',
    source_id: 'src-same-older',
    generation_index: 10,
    legacy_event_key: legSame,
    input_tokens: 3000,
    output_tokens: 500,
    total_tokens: 3500,
    streaming_duration_seconds: 1.1,
    source_observed_at: 8_000,
  });
  handleSaveOp(db, dbPath, [storedNewer], undefined, () => []);
  const orphanLegacy = makeSimpleEvent({
    seed: 'same-orphan-leg',
    source_id: 'src-same-older',
    generation_index: 10,
    legacy_event_key: legSame,
    source_observed_at: 1_000,
  });
  seedRawV3Event(db, orphanLegacy, { observedAt: 1_000 });

  const olderIncoming = makeSimpleEvent({
    event_key: storedNewer.event_key,
    source_id: 'src-same-older',
    generation_index: 10,
    legacy_event_key: legSame,
    input_tokens: 1000,
    output_tokens: 500,
    total_tokens: 1500,
    source_observed_at: 2_000,
  });
  handleSaveOp(db, dbPath, [olderIncoming], undefined, () => []);
  assert.equal(
    Number(db.prepare('SELECT input_tokens FROM events WHERE event_key=?').get(storedNewer.event_key)?.input_tokens),
    3000,
  );
  assert.equal(
    db.prepare('SELECT event_key FROM event_aliases WHERE legacy_key=?').get(orphanLegacy.event_key)?.event_key,
    storedNewer.event_key,
  );

  // 3) bindAliases conflict cleanup: ambiguous non-canonical legacy_event_key alias is deleted on conflict
  const legConflict = makeHashKey('leg-conflict-clean');
  const conflictExisting = makeSimpleEvent({
    seed: 'conflict-existing',
    source_id: 'src-conflict-clean',
    generation_index: 11,
    legacy_event_key: legConflict,
    timestamp_seconds: 1_760_000_000,
  });
  handleSaveOp(db, dbPath, [conflictExisting], undefined, () => []);
  db.prepare('INSERT OR REPLACE INTO event_aliases(legacy_key,event_key) VALUES(?,?)').run(
    legConflict,
    conflictExisting.event_key,
  );

  const conflictIncoming = makeSimpleEvent({
    seed: 'conflict-incoming',
    source_id: 'src-conflict-clean',
    generation_index: 11,
    legacy_event_key: legConflict,
    timestamp_seconds: 1_760_999_000,
  });
  handleSaveOp(db, dbPath, [conflictIncoming], undefined, () => []);
  assert.equal(
    db.prepare('SELECT event_key FROM event_aliases WHERE legacy_key=?').get(legConflict),
    undefined,
    'ambiguous legacy_event_key alias must be deleted when hasLegacyConflict is true',
  );

  // 4) Existing canonical via alias + redirectAlias on legacy_event_key
  const canonTarget = makeSimpleEvent({
    seed: 'alias-canon-target',
    source_id: 'src-alias-canon',
    generation_index: 12,
    input_tokens: 1000,
    output_tokens: 500,
    total_tokens: 1500,
    source_observed_at: 1_000,
  });
  handleSaveOp(db, dbPath, [canonTarget], undefined, () => []);
  const aliasedKey = makeHashKey('alias-key-incoming');
  const chainedLegacyKey = makeHashKey('alias-chained-legacy');
  db.prepare('INSERT INTO event_aliases(legacy_key,event_key) VALUES(?,?)').run(aliasedKey, canonTarget.event_key);
  db.prepare('INSERT INTO event_aliases(legacy_key,event_key) VALUES(?,?)').run(chainedLegacyKey, aliasedKey);

  const viaAliasUpdate = makeSimpleEvent({
    event_key: aliasedKey,
    legacy_event_key: chainedLegacyKey,
    source_id: 'src-alias-canon',
    generation_index: 12,
    input_tokens: 1800,
    output_tokens: 500,
    total_tokens: 2300,
    source_observed_at: 4_000,
  });
  handleSaveOp(db, dbPath, [viaAliasUpdate], undefined, () => []);
  assert.equal(
    Number(db.prepare('SELECT input_tokens FROM events WHERE event_key=?').get(canonTarget.event_key)?.input_tokens),
    1800,
  );
  assert.equal(
    db.prepare('SELECT event_key FROM event_aliases WHERE legacy_key=?').get(chainedLegacyKey)?.event_key,
    canonTarget.event_key,
  );
});

test('UsageManagerState: sourceGenIndex tracks inserts, slot moves, deletes, and clears accurately', async t => {
  const sandbox = await createSandbox(t, 'gb-source-gen-idx-');
  const mgr = new UsageStatsManager({
    stateDir: sandbox.dir,
    geminiDir: join(sandbox.dir, 'gemini'),
  });
  t.after(async () => {
    await mgr.shutdown();
  });

  const ev1 = makeSimpleEvent({ event_key: 'k1', source_id: 'src-a', generation_index: 3 });
  const ev2 = makeSimpleEvent({ event_key: 'k2', source_id: 'src-a', generation_index: 3, execution: 'exec-1' });
  mgr.setLedgerEventInMap('k1', ev1);
  mgr.setLedgerEventInMap('k2', ev2);
  assert.deepEqual(
    mgr.getLedgerEventsBySourceGen('src-a', 3).map(([k]) => k).sort(),
    ['k1', 'k2'],
  );

  // Move k1 to a different generation_index and verify old slot cleanup
  mgr.setLedgerEventInMap('k1', { ...ev1, generation_index: 4 });
  assert.deepEqual(
    mgr.getLedgerEventsBySourceGen('src-a', 3).map(([k]) => k),
    ['k2'],
  );
  assert.deepEqual(
    mgr.getLedgerEventsBySourceGen('src-a', 4).map(([k]) => k),
    ['k1'],
  );

  mgr.deleteLedgerEventFromMap('k2');
  assert.deepEqual(mgr.getLedgerEventsBySourceGen('src-a', 3), []);

  mgr.clearLedgerEventsMap();
  assert.deepEqual(mgr.getLedgerEventsBySourceGen('src-a', 4), []);
  assert.equal(mgr.sourceGenIndex.size, 0);
});

test('P-R2-1 & P-R2-4: batched computeUsageEventsDigest parity, unified cold/warm snapshot_id, and rate-lock price sharing', async t => {
  const { createHash } = await import('node:crypto');
  const { computeUsageEventsDigest } = await import('../dist/usage-events-query.js');
  const { buildUsageSummaryReport } = await import('../dist/usage/report-builder.js');
  const { saveRateLocks } = await import('../dist/usage/manager-persistence.js');

  const priceA = Object.freeze({ input: 1.25, output: 10, cached: 0.125 });
  const priceB = Object.freeze({ input: 0.3, output: 2.5, cached: 0.03 });
  const events = [];
  const rateLocks = Object.create(null);
  const nowSec = Math.floor(Date.now() / 1000) - 60;
  for (let i = 0; i < 135; i++) {
    const key = `ev-batch-${i}`;
    events.push({
      event_key: key,
      model: i % 2 === 0 ? 'gemini-3.1-pro' : 'gemini-3-flash',
      timestamp_seconds: nowSec + (i % 30),
      input_tokens: 100 + i,
      output_tokens: 20 + i,
      cached_tokens: 5,
      cache_write_tokens: 0,
      total_tokens: 125 + i * 2,
      db_file: 'conv-1.db',
      source_id: 'conv-1',
      generation_index: i,
    });
    rateLocks[key] = { usd: (i + 1) * 0.001, price: i % 2 === 0 ? priceA : priceB };
  }

  const expectedHash = createHash('sha256');
  for (const ev of events) {
    expectedHash.update(
      `${ev.model}|${ev.thinking_effort ?? ''}|${ev.timestamp_seconds}|${ev.input_tokens}|${ev.output_tokens}|${ev.cached_tokens}|${ev.cache_write_tokens ?? 0}|${ev.total_tokens}|${ev.streaming_duration_seconds ?? ''}|${ev.ttft_seconds ?? ''}\n`,
    );
    expectedHash.update(`locked-cost:${ev.event_key ? rateLocks[ev.event_key]?.usd ?? 'unpriced' : 'unpriced'}\n`);
  }
  const actualDigest = computeUsageEventsDigest(events, rateLocks);
  assert.equal(actualDigest, expectedHash.digest('hex'));

  let emittedColdDigest = '';
  const baseReportInput = {
    allEvents: events,
    effectiveEvents: events,
    knownReceiptKeys: new Set(),
    unattributedRequests: 0,
    unattributedTokens: 0,
    accountMap: new Map(),
    accountId: undefined,
    accKey: 'all',
    now: Date.now(),
    rawPricing: {},
    pricing: {},
    calKey: '2026-12-20',
    rateLocks,
    resolvePricing: () => null,
    lockedCost: (ev) => rateLocks[ev.event_key]?.usd ?? null,
    dbPathsCount: 1,
    archivedDbCount: 0,
    lastDiscoveredDatabaseCount: 1,
    cachedDatabasesCount: 0,
    liveEventsCount: events.length,
    generationsScanned: events.length,
    skippedLargeRecords: 0,
    failedDatabasesCount: 0,
    diagnostics: [],
    ledgerCorrupt: false,
    archivedUnavailable: false,
    storageWarnings: new Set(),
    pricingWarnings: [],
  };
  const coldReport = buildUsageSummaryReport({
    ...baseReportInput,
    onEventsDigest: (d) => { emittedColdDigest = d; },
  });
  assert.equal(emittedColdDigest, actualDigest);
  const warmReport = buildUsageSummaryReport({
    ...baseReportInput,
    precomputedEventsDigest: emittedColdDigest,
    canReusePrecomputedDigest: () => true,
  });
  assert.equal(coldReport.snapshot_id, warmReport.snapshot_id);

  let emittedRefreshedDigest = '';
  const staleInvalidatedReport = buildUsageSummaryReport({
    ...baseReportInput,
    precomputedEventsDigest: 'stale-digest-must-not-be-used',
    canReusePrecomputedDigest: () => false,
    onEventsDigest: (d) => { emittedRefreshedDigest = d; },
  });
  assert.equal(emittedRefreshedDigest, actualDigest);
  assert.equal(staleInvalidatedReport.snapshot_id, coldReport.snapshot_id);

  const sandbox = await createSandbox(t, 'gb-ratelock-dedup-');
  const ledger = new UsageLedger(sandbox.dir);
  sandbox.register(() => ledger.close());
  await ledger.saveLocks(rateLocks);
  const loadedLocks = await ledger.locks();
  assert.equal(Object.keys(loadedLocks).length, 135);
  assert.equal(loadedLocks['ev-batch-0'].price, loadedLocks['ev-batch-2'].price);
  assert.notEqual(loadedLocks['ev-batch-0'].price, loadedLocks['ev-batch-1'].price);

  const mgr = new UsageStatsManager({
    stateDir: sandbox.dir,
    geminiDir: join(sandbox.dir, 'gemini'),
  });
  sandbox.register(() => mgr.close?.());
  mgr.rateLocks = { ...rateLocks };
  mgr.rateLocksFullSyncNeeded = true;
  await saveRateLocks(mgr);
  const { readFile } = await import('node:fs/promises');
  const mirrorRaw = JSON.parse(await readFile(mgr.rateLocksPath, 'utf8'));
  assert.equal(mirrorRaw.profiles.length, 2);
  assert.equal(Object.keys(mirrorRaw.entries).length, 135);
});

test('v2 冻结账本 aggregate 自动触发后台 event_index 回填直至 ready，而 v3 账本收到 schemaVersion=3 后立即抑制后台回填', async (t) => {
  const sandbox = await createSandbox(t, 'gb-v2-backfill-timer-');
  const dbPath = join(sandbox.dir, 'usage-ledger-v2.sqlite');
  const middaySec = Math.floor(new Date(2026, 5, 15, 12, 0, 0, 0).getTime() / 1000);
  const rawDb = new DatabaseSync(dbPath);
  try {
    rawDb.exec(`
      CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, account_id TEXT, model TEXT NOT NULL, payload TEXT NOT NULL, observed_at REAL NOT NULL DEFAULT 0);
      CREATE TABLE event_revisions(seq INTEGER PRIMARY KEY AUTOINCREMENT,event_key TEXT NOT NULL,timestamp INTEGER NOT NULL,payload TEXT NOT NULL);
      CREATE TABLE rate_locks(event_key TEXT PRIMARY KEY,unit_price TEXT NOT NULL,usd REAL NOT NULL);
      CREATE TABLE event_aliases(legacy_key TEXT PRIMARY KEY,event_key TEXT NOT NULL);
      CREATE TABLE rate_changes(version INTEGER PRIMARY KEY,min_event_seq INTEGER NOT NULL);
      CREATE TABLE snapshot_pins(snapshot_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,expires INTEGER NOT NULL);
      CREATE TABLE ledger_maintenance(key TEXT PRIMARY KEY,last_run INTEGER NOT NULL);
      PRAGMA user_version = 2;
    `);
    const payload = JSON.stringify({
      event_key: 'v2-bg-evt-1',
      model: 'gemini-3-flash',
      input_tokens: 100,
      output_tokens: 50,
      cached_tokens: 0,
      total_tokens: 150,
      timestamp_seconds: middaySec - 60,
    });
    rawDb.prepare('INSERT INTO events VALUES(?,?,?,?,?,?)').run('v2-bg-evt-1', middaySec - 60, null, 'gemini-3-flash', payload, middaySec);
    rawDb.prepare('INSERT INTO event_revisions(seq,event_key,timestamp,payload) VALUES(1,?,?,?)').run('v2-bg-evt-1', middaySec - 60, payload);
  } finally {
    rawDb.close();
  }

  const ledger = new UsageLedger(sandbox.dir);
  sandbox.register(() => ledger.close());
  const agg = await ledger.aggregate({
    prices: { 'gemini-3-flash': { model: 'gemini-3-flash', input: 1, output: 2, cached: 0.1 } },
    accountId: 'all',
    accounts: [],
    now: middaySec,
  });
  assert.equal(agg.all_time.totals.request_count, 1);

  // 等待 300ms 后台 idle backfill 自动执行并将 v2 event_index 推进到最新 revision（Windows 并发构建负载下需放宽等待窗口）
  const deadline = Date.now() + 15_000;
  let ready = false;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    let check;
    try {
      check = new DatabaseSync(dbPath, { readOnly: true });
      const hasMeta = check.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='ledger_meta'").get();
      if (hasMeta) {
        const revRow = check.prepare("SELECT value FROM ledger_meta WHERE key='event_index_rev'").get();
        if (Number(revRow?.value ?? 0) >= 1) {
          ready = true;
          break;
        }
      }
    } catch (err) {
      if (!/locked|busy/i.test(String(err))) throw err;
    } finally {
      try { check?.close(); } catch {}
    }
  }
  assert.equal(ready, true, 'v2 冻结账本在 aggregate 后应由后台定时器自动完成 event_index 回填');
});



