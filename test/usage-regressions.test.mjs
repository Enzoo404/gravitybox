import test, { after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { UsageLedger } from '../dist/usage-ledger.js';
import { UsageStatsManager } from '../dist/usage.js';
import { parseProtobufDurationSeconds } from '../dist/usage-scanner.js';
import { WeightedSpeedTracker, parseCustomTimeRange, startOfLocalDayOffset } from '../dist/usage-speed.js';
import {
  RemoteUsageSyncCoordinator,
  buildRemoteEventKey,
  syncRemoteSessionUsage,
} from '../dist/remote-usage-sync.js';
import {
  buildRemoteTrajectorySourceId,
  buildRemoteEnvironmentId,
} from '../dist/remote-observation-store.js';
import {
  buildInsightEventIndexSelectQuery,
  ensureEventIndexSchema,
  EVENT_INDEX_SCHEMA_VERSION,
  hasRequiredEventIndexColumns,
  isEventIndexCurrent,
} from '../dist/usage-aggregate.js';
import { revalueLedger } from '../dist/usage-revalue.js';
import { GENERATION_PROJECTION, USAGE_PROTO_LIMITS, projectProtobuf } from '../dist/protobuf-projection.js';
import { computeInsightsReport, InsightsAccumulator } from '../dist/usage-insights.js';
import { computeAnnualReport } from '../dist/annual-report.js';
import { IdempotencyStore } from '../dist/ipc-idempotency.js';
import { handleInsightsReadCommand } from '../dist/ipc/handlers/read-insights.js';
import { parseBenchmarkArgs } from '../tools/benchmark-usage.mjs';
import { resolveAnnualSpanTone } from '../dist/poster/text-layout.js';
import { rmRetry } from './helpers/sandbox.mjs';
import { encodeVarint, encodeVarintField, encodeLengthDelimited } from './helpers/protobuf.mjs';

describe('用量与账本回归 · batch3 健壮性与 DST/精度边界', { concurrency: false }, () => {
const execFileAsync = promisify(execFile);
const shaKey = (label) => createHash('sha256').update(label).digest('hex');

async function withTempDir(t, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'gb-audit-b3-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return fn(dir);
}

function encodeDurationProtobuf(seconds, nanos) {
  const bytes = [];
  const pushVarint = (fieldNum, value) => {
    let tag = (fieldNum << 3) | 0;
    while (tag >= 0x80) {
      bytes.push((tag & 0x7f) | 0x80);
      tag >>>= 7;
    }
    bytes.push(tag);
    let v = value >>> 0;
    while (v >= 0x80) {
      bytes.push((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    bytes.push(v);
  };
  if (seconds > 0) pushVarint(1, seconds);
  if (nanos > 0) pushVarint(2, nanos);
  return Buffer.from(bytes);
}

test('B03-01: 初始化中断停在 user_version=0 时仅可信部分建表可自愈，未知结构仍拒绝覆写', async (t) => {
  await withTempDir(t, async (dir) => {
    const partialDir = join(dir, 'partial');
    await mkdir(partialDir, { recursive: true });
    const partialDbPath = join(partialDir, 'usage-ledger-v2.sqlite');
    const rawPartial = new DatabaseSync(partialDbPath);
    try {
      rawPartial.exec(`
        CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, account_id TEXT, model TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE INDEX events_time ON events(timestamp);
        PRAGMA user_version = 0;
      `);
    } finally {
      rawPartial.close();
    }

    const now = Math.floor(Date.now() / 1000) - 60;
    const ledger = new UsageLedger(partialDir);
    try {
      assert.equal(await ledger.count(), 0);
      await ledger.save([
        {
          event_key: shaKey('b03-01-partial-recovery'),
          model: 'gemini-3.8-flash',
          input_tokens: 100,
          output_tokens: 20,
          cached_tokens: 0,
          total_tokens: 120,
          timestamp_seconds: now,
        },
      ]);
      assert.equal(await ledger.count(), 1);
    } finally {
      await ledger.close();
    }

    const checkDb = new DatabaseSync(partialDbPath, { readOnly: true });
    try {
      const uv = Number(checkDb.prepare('PRAGMA user_version').get()?.user_version ?? 0);
      assert.equal(uv, 2);
      const tableNames = new Set(
        checkDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => String(r.name))
      );
      for (const expectedTable of [
        'events',
        'event_revisions',
        'rate_locks',
        'sync_receipts',
        'sync_receipts_by_env',
        'ledger_meta',
      ]) {
        assert.equal(tableNames.has(expectedTable), true, `missing table ${expectedTable}`);
      }
    } finally {
      checkDb.close();
    }

    const foreignDir = join(dir, 'foreign');
    await mkdir(foreignDir, { recursive: true });
    const foreignDb = new DatabaseSync(join(foreignDir, 'usage-ledger-v2.sqlite'));
    try {
      foreignDb.exec('CREATE TABLE completely_unrelated(id INTEGER PRIMARY KEY); PRAGMA user_version = 0;');
    } finally {
      foreignDb.close();
    }
    const foreignLedger = new UsageLedger(foreignDir);
    try {
      await assert.rejects(() => foreignLedger.count());
      await assert.rejects(() =>
        foreignLedger.save([
          {
            event_key: shaKey('b03-01-foreign-reject'),
            model: 'gemini-3.8-flash',
            input_tokens: 10,
            output_tokens: 5,
            cached_tokens: 0,
            total_tokens: 15,
            timestamp_seconds: now,
          },
        ])
      );
    } finally {
      await foreignLedger.close();
    }
  });
});

test('B03-02: SQLite 提交重估但回执未写入后遇新入账，可自动收尾并支持幂等重试、新预览及选择性撤销', async (t) => {
  await withTempDir(t, async (dir) => {
    const ledger = new UsageLedger(dir);
    const now = Math.floor(Date.now() / 1000) - 120;
    const initialPrices = { 'rev-model': { model: 'rev-model', input: 1, output: 1, cached: 0.1 } };
    const nextPrices = { 'rev-model': { model: 'rev-model', input: 4, output: 1, cached: 0.1 } };
    const k1 = shaKey('b03-02-k1');
    const k2 = shaKey('b03-02-k2');

    let preview;
    try {
      await ledger.save(
        [
          {
            event_key: k1,
            model: 'rev-model',
            input_tokens: 1_000_000,
            output_tokens: 0,
            cached_tokens: 0,
            total_tokens: 1_000_000,
            timestamp_seconds: now - 30,
          },
        ],
        { billingPrices: initialPrices }
      );

      preview = await ledger.revalue({
        action: 'preview',
        mode: 'force_all',
        prices: nextPrices,
        accounts: [],
        now,
      });
      assert.equal(preview.before, 1);
      assert.equal(preview.after, 4);
    } finally {
      await ledger.close();
    }

    // 模拟 SQLite apply 事务已提交，但在写 usage-rate-locks.json 与 <previewId>.json 回执时崩溃退出
    const db = new DatabaseSync(join(dir, 'usage-ledger-v2.sqlite'));
    const receiptPath = join(dir, 'ledger-reviews', `${preview.previewId}.json`);
    const receiptBeforeCrash = JSON.parse(await readFile(receiptPath, 'utf8'));
    try {
      const candidatePath = String(receiptBeforeCrash.candidate).replace(/'/g, "''");
      db.exec(`ATTACH DATABASE '${candidatePath}' AS cand`);
      try {
        db.exec('BEGIN IMMEDIATE;');
        db.exec(
          "DELETE FROM rate_locks; INSERT INTO rate_locks SELECT * FROM cand.rate_locks; INSERT INTO rate_changes VALUES((SELECT COALESCE(MAX(version),0)+1 FROM rate_changes),0); DELETE FROM ledger_meta WHERE key='rates_reconciled_rev';"
        );
        const feesHash = createHash('sha256');
        for (const r of db.prepare('SELECT event_key,unit_price,usd FROM rate_locks ORDER BY event_key').iterate()) {
          feesHash.update(JSON.stringify([r.event_key, r.unit_price, r.usd])).update('\n');
        }
        const appliedFeesDigest = feesHash.digest('hex');
        const currentRev = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
        db.prepare("INSERT OR REPLACE INTO ledger_meta(key,value) VALUES('revalue_journal',?)").run(
          JSON.stringify({
            previewId: preview.previewId,
            phase: 'applied',
            sourceRevision: currentRev,
            sourceFeesDigest: receiptBeforeCrash.sourceFeesDigest,
            appliedFeesDigest,
            completedAt: new Date().toISOString(),
            settled: false,
          })
        );
        db.exec('COMMIT;');
      } finally {
        try {
          db.exec('DETACH DATABASE cand');
        } catch {}
      }
    } finally {
      db.close();
    }

    // 紧接着发生一次正常新事件入账：必须先收尾已提交重估，再落盘新事件，不阻止后续恢复
    const ledger2 = new UsageLedger(dir);
    try {
      await ledger2.save(
        [
          {
            event_key: k2,
            model: 'rev-model',
            input_tokens: 1_000_000,
            output_tokens: 0,
            cached_tokens: 0,
            total_tokens: 1_000_000,
            timestamp_seconds: now,
          },
        ],
        { billingPrices: initialPrices }
      );
      assert.equal(await ledger2.count(), 2);

      const settledReceipt = JSON.parse(await readFile(receiptPath, 'utf8'));
      assert.equal(settledReceipt.phase, 'applied');

      // 同 previewId 重试 apply 保持幂等成功
      const retried = await ledger2.revalue({
        action: 'apply',
        previewId: preview.previewId,
        confirmed: true,
        prices: nextPrices,
        accounts: [],
        now,
      });
      assert.equal(retried.after, 4);

      // 新的 preview 不再被旧 pending_journal 阻塞
      const preview2 = await ledger2.revalue({
        action: 'preview',
        mode: 'force_all',
        prices: nextPrices,
        accounts: [],
        now,
      });
      assert.equal(preview2.before, 5); // k1 ($4) + k2 ($1)
      assert.equal(preview2.after, 8);

      // 撤销原 preview：仅回退 k1 ($4 -> $1)，保留预览后新增的 k2 ($1)
      const restored = await ledger2.revalue({
        action: 'restore',
        previewId: preview.previewId,
        confirmed: true,
        prices: nextPrices,
        accounts: [],
        now,
      });
      assert.equal(restored.after, 1);

      const aggAfterRestore = await ledger2.aggregate({
        prices: initialPrices,
        accountId: 'all',
        accounts: [],
        now,
      });
      assert.equal(aggAfterRestore.all_time.estimated_usd, 2); // k1 ($1) + k2 ($1)
    } finally {
      await ledger2.close();
    }
  });
});

test('B03-03: 已完成迁移的 SQLite 遇旧 JSON 截断损坏降级放行，首次未迁移时仍严格拒绝', async (t) => {
  await withTempDir(t, async (dir) => {
    const legacyPath = join(dir, 'usage-ledger.json');
    const now = Math.floor(Date.now() / 1000) - 60;
    const legacyKey = shaKey('b03-03-legacy-event');
    await writeFile(
      legacyPath,
      JSON.stringify({
        version: 2,
        events: [
          {
            event_key: legacyKey,
            model: 'gemini-3.8-flash',
            input_tokens: 500,
            output_tokens: 100,
            cached_tokens: 0,
            total_tokens: 600,
            timestamp_seconds: now - 10,
          },
        ],
      })
    );

    const ledger = new UsageLedger(dir);
    try {
      const baseline = await ledger.importLegacyBaseline();
      assert.equal(baseline.imported, true);
      assert.equal(await ledger.count(), 1);

      // 破坏已迁移完成的旧 JSON 文件
      await writeFile(legacyPath, '{"version": 2, "events": [{"broken');

      assert.equal(await ledger.count(), 1);
      const agg = await ledger.aggregate({ prices: {}, accountId: 'all', accounts: [], now });
      assert.equal(agg.all_time.totals.total_tokens, 600);
      await ledger.save([
        {
          event_key: shaKey('b03-03-new-event'),
          model: 'gemini-3.8-flash',
          input_tokens: 200,
          output_tokens: 50,
          cached_tokens: 0,
          total_tokens: 250,
          timestamp_seconds: now,
        },
      ]);
      assert.equal(await ledger.count(), 2);
    } finally {
      await ledger.close();
    }

    // 尚未迁移时损坏 JSON 仍必须严格失败
    const unmigratedDir = join(dir, 'unmigrated');
    await mkdir(unmigratedDir, { recursive: true });
    await writeFile(join(unmigratedDir, 'usage-ledger.json'), '{"version": 2, "events": [{"broken');
    const unmigratedLedger = new UsageLedger(unmigratedDir);
    try {
      await assert.rejects(() => unmigratedLedger.count());
    } finally {
      await unmigratedLedger.close();
    }
  });
});

test('B03-04: SSH 同 event_key 显式账号与 Token 冲突保留各自实体不覆盖，同主机多别名仍正常合并', async (t) => {
  await withTempDir(t, async (dir) => {
    const ledger = new UsageLedger(dir);
    try {
      const now = Math.floor(Date.now() / 1000) - 60;
      const sharedKey = buildRemoteEventKey({
        environmentId: 'ssh:hostA',
        trajectoryId: 'traj-conflict',
        generationIndex: 1,
        executionId: 'exec-shared-1',
      });

      await ledger.save([
        {
          event_key: sharedKey,
          environment_kind: 'ssh',
          environment_id: 'ssh:hostA',
          environment_label: 'host-a',
          source_id: 'remote:ssh:hostA:traj-conflict',
          trajectory_id: 'traj-conflict',
          generation_index: 1,
          execution: 'exec-shared-1',
          account_id: 'acc-alpha',
          account_email: 'alpha@example.com',
          account_confidence: 'observed',
          model: 'gemini-3.8-flash',
          input_tokens: 1500,
          output_tokens: 500,
          cached_tokens: 0,
          total_tokens: 2000,
          timestamp_seconds: now - 10,
        },
      ]);

      // 不同明确账号 + 不同 Token 碰撞同一 event_key，不得覆盖第一条
      await ledger.save([
        {
          event_key: sharedKey,
          environment_kind: 'ssh',
          environment_id: 'ssh:hostB',
          environment_label: 'host-b',
          source_id: 'remote:ssh:hostB:traj-conflict',
          trajectory_id: 'traj-conflict',
          generation_index: 1,
          execution: 'exec-shared-1',
          account_id: 'acc-beta',
          account_email: 'beta@example.com',
          account_confidence: 'observed',
          model: 'gemini-3.8-flash',
          input_tokens: 2500,
          output_tokens: 500,
          cached_tokens: 0,
          total_tokens: 3000,
          timestamp_seconds: now,
        },
      ]);

      assert.equal(await ledger.count(), 2);
      const aggAlpha = await ledger.aggregate({
        prices: {},
        accountId: 'acc-alpha',
        accounts: [{ id: 'acc-alpha', email: 'alpha@example.com' }],
        now,
      });
      const aggBeta = await ledger.aggregate({
        prices: {},
        accountId: 'acc-beta',
        accounts: [{ id: 'acc-beta', email: 'beta@example.com' }],
        now,
      });
      assert.equal(aggAlpha.all_time.totals.total_tokens, 2000);
      assert.equal(aggBeta.all_time.totals.total_tokens, 3000);

      // 以更晚 source_observed_at 重放两方记录，仍互不覆盖归属与 Token
      await ledger.save([
        {
          event_key: sharedKey,
          environment_kind: 'ssh',
          environment_id: 'ssh:hostA',
          environment_label: 'host-a',
          source_id: 'remote:ssh:hostA:traj-conflict',
          trajectory_id: 'traj-conflict',
          generation_index: 1,
          execution: 'exec-shared-1',
          account_id: 'acc-alpha',
          account_email: 'alpha@example.com',
          account_confidence: 'observed',
          model: 'gemini-3.8-flash',
          input_tokens: 1500,
          output_tokens: 500,
          cached_tokens: 0,
          total_tokens: 2000,
          timestamp_seconds: now - 10,
          source_observed_at: 99_999,
        },
        {
          event_key: sharedKey,
          environment_kind: 'ssh',
          environment_id: 'ssh:hostB',
          environment_label: 'host-b',
          source_id: 'remote:ssh:hostB:traj-conflict',
          trajectory_id: 'traj-conflict',
          generation_index: 1,
          execution: 'exec-shared-1',
          account_id: 'acc-beta',
          account_email: 'beta@example.com',
          account_confidence: 'observed',
          model: 'gemini-3.8-flash',
          input_tokens: 2500,
          output_tokens: 500,
          cached_tokens: 0,
          total_tokens: 3000,
          timestamp_seconds: now,
          source_observed_at: 99_999,
        },
      ]);
      assert.equal(await ledger.count(), 2);
      assert.equal(
        (await ledger.aggregate({ prices: {}, accountId: 'acc-alpha', accounts: [{ id: 'acc-alpha', email: 'alpha@example.com' }], now })).all_time.totals.total_tokens,
        2000
      );
      assert.equal(
        (await ledger.aggregate({ prices: {}, accountId: 'acc-beta', accounts: [{ id: 'acc-beta', email: 'beta@example.com' }], now })).all_time.totals.total_tokens,
        3000
      );

      // 同主机不同标签/旧兼容别名但身份与 Token 兼容：仍去重合并
      const compatKey = buildRemoteEventKey({
        environmentId: 'ssh:hostA',
        trajectoryId: 'traj-alias',
        generationIndex: 2,
        executionId: 'exec-alias-2',
      });
      await ledger.save([
        {
          event_key: compatKey,
          environment_kind: 'ssh',
          environment_id: 'ssh:hostA',
          environment_label: 'host-a-1',
          source_id: 'remote:ssh:hostA:traj-alias',
          trajectory_id: 'traj-alias',
          generation_index: 2,
          execution: 'exec-alias-2',
          account_id: 'acc-alpha',
          account_email: 'alpha@example.com',
          account_confidence: 'observed',
          model: 'gemini-3.8-flash',
          input_tokens: 400,
          output_tokens: 100,
          cached_tokens: 0,
          total_tokens: 500,
          timestamp_seconds: now,
        },
        {
          event_key: compatKey,
          environment_kind: 'ssh',
          environment_id: 'ssh:hostA',
          environment_label: 'host-a-2',
          source_id: 'remote:ssh:hostA:traj-alias',
          trajectory_id: 'traj-alias',
          generation_index: 2,
          execution: 'exec-alias-2',
          account_id: 'acc-alpha',
          account_email: 'alpha@example.com',
          account_confidence: 'observed',
          model: 'gemini-3.8-flash',
          input_tokens: 400,
          output_tokens: 100,
          cached_tokens: 0,
          total_tokens: 500,
          timestamp_seconds: now,
        },
      ]);
      assert.equal(await ledger.count(), 3);
    } finally {
      await ledger.close();
    }
  });
});

test('B03-05: 两条同显示主机名但 remoteKey 不同的 SSH 目标在采集前不会丢弃其一', async (t) => {
  await withTempDir(t, async (dir) => {
    const fetchedTargets = [];
    const savedBatches = [];
    const makeRpcClient = (tag) => ({
      async probeUserAndQuota() {
        return {
          ok: true,
          data: { email: `${tag}@example.com`, name: tag, tier: 'Pro', quota: null },
        };
      },
      async getAllCascadeTrajectories() {
        fetchedTargets.push(tag);
        return {
          ok: true,
          data: [
            {
              cascadeId: `cascade-${tag}`,
              trajectoryId: `traj-${tag}`,
              lastModifiedTime: '2026-09-10T10:00:00Z',
              stepCount: 1,
            },
          ],
        };
      },
      async getGeneratorMetadata() {
        return {
          ok: true,
          data: [
            {
              model: 'MODEL_GOOGLE_GEMINI_2_5_FLASH',
              executionId: `exec-${tag}`,
              stepIndices: [0],
              usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
              completedAt: '2026-09-10T10:00:00Z',
            },
          ],
        };
      },
      async getTrajectorySteps() {
        return {
          ok: true,
          data: [
            {
              idx: 0,
              type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
              status: 'CORTEX_STEP_STATUS_DONE',
              metadata: { createdAt: '2026-09-10T10:00:00Z', executionId: `exec-${tag}` },
            },
          ],
        };
      },
    });

    const coordinator = new RemoteUsageSyncCoordinator({
      stateDir: dir,
      getTargets: () => [
        {
          remoteKey: '127.0.0.1:41001',
          hostLabel: 'dev-box',
          state: 'connected',
          origin: 'http://127.0.0.1:41001',
          rpcClient: makeRpcClient('box1'),
        },
        {
          remoteKey: '127.0.0.1:41002',
          hostLabel: 'dev-box',
          state: 'connected',
          origin: 'http://127.0.0.1:41002',
          rpcClient: makeRpcClient('box2'),
        },
      ],
      ledger: {
        async receipts() {
          return {};
        },
        async locks() {
          return {};
        },
        async save(events) {
          savedBatches.push(events);
        },
      },
    });
    try {
      const result = await coordinator.syncNow({ force: true });
      assert.equal(result.targetCount, 2);
      assert.deepEqual(fetchedTargets.sort(), ['box1', 'box2']);
      const savedEnvIds = new Set(savedBatches.flat().map((e) => e.environment_id));
      assert.equal(savedEnvIds.size, 2);
    } finally {
      await coordinator.shutdown();
    }
  });
});

test('B03-06 & B03-08: 夏令时午夜跳时与回拨重复小时在内存与 SQLite 路径均准确界定', async (t) => {
  await withTempDir(t, async (dir) => {
    // 1) TZ=America/Santiago 2026-09-06 00:00 跳时至 01:00: 次日 09-07 00:30 不得计入 09-06 的「今天」
    const santiagoScript = `
      import assert from 'node:assert/strict';
      import { createHash } from 'node:crypto';
      import { UsageLedger } from './dist/usage-ledger.js';
      import { buildUsageSummaryReport } from './dist/usage-report.js';
      import { queryInMemoryUsageEventsPage } from './dist/usage-events-query.js';
      import { calculateLockedEventUsd } from './dist/usage-aggregate.js';
      import { resolvePricingFromTable } from './dist/pricing.js';

      const anchorSec = Math.floor(Date.UTC(2026, 8, 6, 16, 0, 0) / 1000); // 2026-09-06 12:00 CLST (UTC-3)
      const nextDayMidnightSec = Math.floor(Date.UTC(2026, 8, 7, 3, 30, 0) / 1000); // 2026-09-07 00:30 CLST
      const sameDayEventSec = anchorSec - 600;
      const sha = (s) => createHash('sha256').update(s).digest('hex');

      const events = [
        {
          event_key: sha('clt-today'),
          model: 'gemini-3.8-flash',
          input_tokens: 100,
          output_tokens: 50,
          cached_tokens: 0,
          total_tokens: 150,
          timestamp_seconds: sameDayEventSec,
        },
        {
          event_key: sha('clt-tomorrow-0030'),
          model: 'gemini-3.8-flash',
          input_tokens: 400,
          output_tokens: 100,
          cached_tokens: 0,
          total_tokens: 500,
          timestamp_seconds: nextDayMidnightSec,
        },
      ];

      const summary = buildUsageSummaryReport({
        allEvents: events,
        effectiveEvents: events,
        knownReceiptKeys: new Set(),
        unattributedRequests: 0,
        unattributedTokens: 0,
        accountMap: new Map([['all', { id: 'all', type: 'all', label: 'All' }]]),
        accountId: 'all',
        accKey: 'all',
        now: anchorSec,
        rawPricing: {},
        pricing: {},
        calKey: 'test',
        rateLocks: {},
        resolvePricing: resolvePricingFromTable,
        lockedCost: (ev, p) => calculateLockedEventUsd(ev, typeof p === 'function' ? p() : p),
        dbPathsCount: 0,
        archivedDbCount: 0,
        lastDiscoveredDatabaseCount: 0,
        cachedDatabasesCount: 0,
        liveEventsCount: events.length,
        generationsScanned: 0,
        skippedLargeRecords: 0,
        failedDatabasesCount: 0,
        diagnostics: { total: 0, scanned: 0, cached: 0, failed: 0, empty_uninitialized: 0, skipped_large_records: 0, sample_errors: [] },
        ledgerCorrupt: false,
        archivedUnavailable: false,
        storageWarnings: new Set(),
        pricingWarnings: [],
      });
      assert.equal(summary.today.totals.total_tokens, 150);

      const pageToday = queryInMemoryUsageEventsPage({
        snapshot: { summary, events, rateLocks: {}, prices: {}, rawPricing: {} },
        period: 'today',
        query: '',
        offset: 0,
        limit: 20,
        knownAccounts: [],
        memoryCursorKey: Buffer.alloc(32, 1),
        resolvePricing: resolvePricingFromTable,
        resolveCost: (ev, p) => calculateLockedEventUsd(ev, p),
      });
      assert.equal(pageToday.total, 1);

      const ledger = new UsageLedger(${JSON.stringify(join(dir, 'santiago'))});
      try {
        await ledger.save(events);
        const agg = await ledger.aggregate({ prices: {}, accountId: 'all', accounts: [], now: anchorSec });
        assert.equal(agg.today.totals.total_tokens, 150);
        const sqlTodayPage = await ledger.events({
          snapshot: agg.ledger_snapshot,
          period: 'today',
          query: '',
          offset: 0,
          limit: 20,
        });
        assert.equal(sqlTodayPage.total, 1);
      } finally {
        await ledger.close();
      }
    `;
    await execFileAsync(process.execPath, ['--input-type=module', '-e', santiagoScript], {
      cwd: process.cwd(),
      env: { ...process.env, TZ: 'America/Santiago' },
    });

    // 2) TZ=America/New_York 2026-11-01 回拨日：两次 01:30（EDT UTC-4 与 EST UTC-5）不得被合并
    const nyScript = `
      import assert from 'node:assert/strict';
      import { createHash } from 'node:crypto';
      import { UsageLedger } from './dist/usage-ledger.js';
      import { buildUsageSummaryReport } from './dist/usage-report.js';
      import { calculateLockedEventUsd } from './dist/usage-aggregate.js';
      import { resolvePricingFromTable } from './dist/pricing.js';

      // 2026-11-01 01:30 EDT = 05:30 UTC; 2026-11-01 01:30 EST = 06:30 UTC; anchor = 12:00 EST = 17:00 UTC
      const edt0130 = Math.floor(Date.UTC(2026, 10, 1, 5, 30, 0) / 1000);
      const est0130 = Math.floor(Date.UTC(2026, 10, 1, 6, 30, 0) / 1000);
      const anchorSec = Math.floor(Date.UTC(2026, 10, 1, 17, 0, 0) / 1000);
      const sha = (s) => createHash('sha256').update(s).digest('hex');

      const events = [
        {
          event_key: sha('ny-edt-0130'),
          model: 'gemini-3.8-flash',
          input_tokens: 100,
          output_tokens: 20,
          cached_tokens: 0,
          total_tokens: 120,
          timestamp_seconds: edt0130,
        },
        {
          event_key: sha('ny-est-0130'),
          model: 'gemini-3.8-flash',
          input_tokens: 200,
          output_tokens: 40,
          cached_tokens: 0,
          total_tokens: 240,
          timestamp_seconds: est0130,
        },
      ];

      const summary = buildUsageSummaryReport({
        allEvents: events,
        effectiveEvents: events,
        knownReceiptKeys: new Set(),
        unattributedRequests: 0,
        unattributedTokens: 0,
        accountMap: new Map([['all', { id: 'all', type: 'all', label: 'All' }]]),
        accountId: 'all',
        accKey: 'all',
        now: anchorSec,
        rawPricing: {},
        pricing: {},
        calKey: 'test',
        rateLocks: {},
        resolvePricing: resolvePricingFromTable,
        lockedCost: (ev, p) => calculateLockedEventUsd(ev, typeof p === 'function' ? p() : p),
        dbPathsCount: 0,
        archivedDbCount: 0,
        lastDiscoveredDatabaseCount: 0,
        cachedDatabasesCount: 0,
        liveEventsCount: events.length,
        generationsScanned: 0,
        skippedLargeRecords: 0,
        failedDatabasesCount: 0,
        diagnostics: { total: 0, scanned: 0, cached: 0, failed: 0, empty_uninitialized: 0, skipped_large_records: 0, sample_errors: [] },
        ledgerCorrupt: false,
        archivedUnavailable: false,
        storageWarnings: new Set(),
        pricingWarnings: [],
      });
      const memBuckets = summary.today_hourly.filter((b) => b.total_tokens > 0);
      assert.equal(memBuckets.length, 2);
      assert.deepEqual(memBuckets.map((b) => b.total_tokens), [120, 240]);
      assert.notEqual(memBuckets[0].hour, memBuckets[1].hour);

      const ledger = new UsageLedger(${JSON.stringify(join(dir, 'newyork'))});
      try {
        await ledger.save(events);
        const agg = await ledger.aggregate({ prices: {}, accountId: 'all', accounts: [], now: anchorSec });
        const sqlBuckets = agg.today_hourly.filter((b) => b.total_tokens > 0);
        assert.equal(sqlBuckets.length, 2);
        assert.deepEqual(sqlBuckets.map((b) => b.total_tokens), [120, 240]);
        assert.notEqual(sqlBuckets[0].hour, sqlBuckets[1].hour);
      } finally {
        await ledger.close();
      }
    `;
    await execFileAsync(process.execPath, ['--input-type=module', '-e', nyScript], {
      cwd: process.cwd(),
      env: { ...process.env, TZ: 'America/New_York' },
    });
  });
});

test('B03-07: SQLite 聚合从 sync_receipts_by_env 读取各环境最后同步时间，不遗漏同轨迹多环境', async (t) => {
  await withTempDir(t, async (dir) => {
    const ledger = new UsageLedger(dir);
    try {
      const now = Math.floor(Date.now() / 1000) - 60;
      const sharedSourceId = 'remote-traj-shared';

      await ledger.save(
        [
          {
            event_key: shaKey('b03-07-ev-a'),
            environment_kind: 'ssh',
            environment_id: 'ssh:envA',
            environment_label: 'env-a',
            source_id: sharedSourceId,
            model: 'gemini-3.8-flash',
            input_tokens: 100,
            output_tokens: 20,
            cached_tokens: 0,
            total_tokens: 120,
            timestamp_seconds: now - 20,
          },
          {
            event_key: shaKey('b03-07-ev-b'),
            environment_kind: 'ssh',
            environment_id: 'ssh:envB',
            environment_label: 'env-b',
            source_id: sharedSourceId,
            model: 'gemini-3.8-flash',
            input_tokens: 100,
            output_tokens: 20,
            cached_tokens: 0,
            total_tokens: 120,
            timestamp_seconds: now - 10,
          },
        ],
        {
          receipts: [
            {
              source_id: sharedSourceId,
              environment_id: 'ssh:envA',
              cursor_offset: 1,
              step_offset: 1,
              last_modified_sec: now - 20,
              step_count: 1,
              committed_at: 1000,
            },
          ],
        }
      );
      await ledger.save([], {
        receipts: [
          {
            source_id: sharedSourceId,
            environment_id: 'ssh:envB',
            cursor_offset: 2,
            step_offset: 2,
            last_modified_sec: now - 10,
            step_count: 2,
            committed_at: 2000,
          },
        ],
      });

      const agg = await ledger.aggregate({
        prices: {},
        accountId: 'all',
        environmentId: 'all',
        accounts: [],
        now,
      });
      const envMap = new Map((agg.available_environments ?? []).map((e) => [e.id, e]));
      assert.equal(envMap.get('ssh:envA')?.last_synced_at, 1000);
      assert.equal(envMap.get('ssh:envB')?.last_synced_at, 2000);
    } finally {
      await ledger.close();
    }
  });
});

test('B03-09: 本地 Protobuf 与远端 SSH 解析保留原始亚 100ms 耗时，99.9999ms 不被提前舍入跨越 tok/s 门槛', async () => {
  const buf = encodeDurationProtobuf(0, 99_999_900);
  const parsedSec = parseProtobufDurationSeconds(buf);
  assert.ok(parsedSec !== undefined && parsedSec < 0.1, `expected < 0.1s, got ${parsedSec}`);

  const tracker = new WeightedSpeedTracker();
  tracker.add({ output_tokens: 10, streaming_duration_seconds: parsedSec });
  assert.equal(tracker.sampleCount, 0);

  const remoteRes = await syncRemoteSessionUsage({
    target: {
      remoteKey: 'rk-speed-test',
      hostLabel: 'speed-test',
      origin: 'http://127.0.0.1:41099',
      rpcClient: {
        async probeUserAndQuota() {
          return { ok: false, reason: 'rpc_error', authExpired: false };
        },
        async getAllCascadeTrajectories() {
          return {
            ok: true,
            data: [
              {
                cascadeId: 'cascade-sub100ms',
                trajectoryId: 'traj-sub100ms',
                lastModifiedTime: '2026-09-10T10:00:00Z',
                stepCount: 1,
              },
            ],
          };
        },
        async getTrajectorySteps() {
          return {
            ok: true,
            data: [
              {
                idx: 0,
                type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
                status: 'CORTEX_STEP_STATUS_DONE',
                metadata: { createdAt: '2026-09-10T10:00:00Z', executionId: 'exec-sub100ms' },
              },
            ],
          };
        },
        async getGeneratorMetadata() {
          return {
            ok: true,
            data: [
              {
                model: 'MODEL_GOOGLE_GEMINI_2_5_FLASH',
                executionId: 'exec-sub100ms',
                stepIndices: [0],
                streamingDuration: '0.0999999s',
                usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
                completedAt: '2026-09-10T10:00:00Z',
              },
            ],
          };
        },
      },
    },
  });
  assert.equal(remoteRes.events.length, 1);
  assert.ok(
    remoteRes.events[0].streaming_duration_seconds < 0.1,
    `expected < 0.1s, got ${remoteRes.events[0].streaming_duration_seconds}`
  );
  const remoteTracker = new WeightedSpeedTracker();
  remoteTracker.add(remoteRes.events[0]);
  assert.equal(remoteTracker.sampleCount, 0);
});

test('B03-10: 两条安全整数大值事件求和超过 MAX_SAFE_INTEGER 时 SQLite 聚合不抛错', async (t) => {
  await withTempDir(t, async (dir) => {
    const ledger = new UsageLedger(dir);
    try {
      const now = Math.floor(Date.now() / 1000) - 60;
      const huge = Number.MAX_SAFE_INTEGER - 10;

      const billingPrices = { 'gemini-3.8-flash': { model: 'gemini-3.8-flash', input: 0, output: 0, cached: 0 } };
      await ledger.save(
        [
          {
            event_key: shaKey('b03-10-huge-1'),
            model: 'gemini-3.8-flash',
            input_tokens: huge,
            output_tokens: 0,
            cached_tokens: 0,
            total_tokens: huge,
            timestamp_seconds: now - 5,
          },
          {
            event_key: shaKey('b03-10-huge-2'),
            model: 'gemini-3.8-flash',
            input_tokens: huge,
            output_tokens: 0,
            cached_tokens: 0,
            total_tokens: huge,
            timestamp_seconds: now,
          },
        ],
        { billingPrices }
      );

      for (let i = 0; i < 10; i++) {
        const step = await ledger.backfillEventIndexStep({ batchSize: 100, timeBudgetMs: 1000 });
        if (step.ready) break;
      }

      // 预热基础四区间缓存以使随后的 customRange 查询走入 SQL 索引快路径 (TOTAL())
      await ledger.aggregate({ prices: billingPrices, accountId: 'all', accounts: [], now });

      const d0 = startOfLocalDayOffset(now * 1000, 0);
      const d1 = startOfLocalDayOffset(now * 1000, 1);
      const dayStartSec = Math.floor(d0.getTime() / 1000);
      const dayEndSec = Math.floor(d1.getTime() / 1000);
      const dateStr = `${d0.getFullYear()}-${String(d0.getMonth() + 1).padStart(2, '0')}-${String(d0.getDate()).padStart(2, '0')}`;

      const agg = await ledger.aggregate({
        prices: billingPrices,
        accountId: 'all',
        accounts: [],
        now,
        customRange: {
          startDate: dateStr,
          endDate: dateStr,
          startSec: dayStartSec,
          endExclusiveSec: dayEndSec,
          isSingleDay: true,
          dayCount: 1,
        },
      });
      assert.ok(Number.isFinite(agg.all_time.totals.total_tokens));
      assert.ok(agg.all_time.totals.total_tokens > Number.MAX_SAFE_INTEGER);
      assert.ok(Number.isFinite(agg.custom?.totals.total_tokens));
      assert.ok((agg.custom?.totals.total_tokens ?? 0) > Number.MAX_SAFE_INTEGER);
      assert.equal(agg.all_time.totals.request_count, 2);
    } finally {
      await ledger.close();
    }
  });
});
});

describe('用量与账本回归 · 回执持久化/重估校验/SSH 顺序不变性与混合结构索引', { concurrency: false }, () => {
test('3-02: SSH 分页回执的 incomplete 标记在 SQLite 写入与读回后完整保留且保持 user_version=2', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-302-'));
  try {
    const ledger = new UsageLedger(dir);
    await ledger.save([], {
      receipts: [
        {
          source_id: 'ssh:host-a:traj-1',
          environment_id: 'ssh:host-a',
          cursor_offset: 10,
          step_offset: 20,
          last_modified_sec: 1700000000,
          step_count: 50,
          committed_at: 1700000001,
          incomplete: true,
        },
        {
          source_id: 'ssh:host-a:traj-2',
          environment_id: 'ssh:host-a',
          cursor_offset: 30,
          step_offset: 40,
          last_modified_sec: 1700000010,
          step_count: 40,
          committed_at: 1700000011,
        },
      ],
    });

    const loaded = await ledger.receipts();
    assert.equal(loaded['ssh:host-a:traj-1']?.incomplete, true, 'incomplete=true 必须持久化并读回');
    assert.equal(loaded['ssh:host-a:traj-2']?.incomplete, undefined, '完整回执不应带 incomplete');

    const db = new DatabaseSync(ledger.path);
    try {
      const ver = Number(db.prepare('PRAGMA user_version').get()?.user_version);
      assert.equal(ver, 2, 'SQLite user_version 必须保持 2');
    } finally {
      db.close();
    }
    await ledger.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('4-03: 重估 apply 阶段若 candidate.sqlite 的 rate_locks 被篡改，必须拒绝应用并回滚', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-403-'));
  try {
    const ledger = new UsageLedger(dir);
    await ledger.save([
      {
        event_key: 'ev-1',
        trajectory_id: 't1',
        generation_index: 0,
        model: 'gemini-2.5-pro',
        timestamp_seconds: 1700000000,
        input_tokens: 1000,
        output_tokens: 500,
        cached_tokens: 0,
        total_tokens: 1500,
        environment_id: 'local',
      },
    ]);
    await ledger.close();

    const prices = { 'gemini-2.5-pro': { model: 'gemini-2.5-pro', input: 2.0, output: 8.0, cached: 0.2 } };
    const mainDb = new DatabaseSync(ledger.path);
    try {
      const preview = revalueLedger(mainDb, ledger.path, { action: 'preview', prices, mode: 'force_all' });
      assert.ok(preview.candidateFeesDigest, 'preview receipt 应记录 candidateFeesDigest');

      // 篡改 candidate.sqlite 中的 rate_locks 金额
      const candDb = new DatabaseSync(preview.candidate);
      try {
        candDb.prepare('UPDATE rate_locks SET usd = 999.99').run();
      } finally {
        candDb.close();
      }

      assert.throws(
        () => revalueLedger(mainDb, ledger.path, { action: 'apply', confirmed: true, previewId: preview.previewId, prices }),
        /恢复|路径|无效|invalid/i,
        '篡改后的 candidate.sqlite 必须被摘要校验拦截',
      );
    } finally {
      mainDb.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('B07-03: SSH 同键冲突观测（异账号异 Token）在 A→B 与 B→A 两种顺序下均独立保留，总额与归属不随顺序漂移', async (t) => {
  const runOrder = async (order) => {
    const dir = await mkdtemp(join(tmpdir(), 'gb-b0703-'));
    const manager = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'gemini') });
    t.after(async () => {
      await manager.shutdown();
    });
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

    const nowSec = Math.floor(Date.now() / 1000) - 600;
    const sharedKey = buildRemoteEventKey('remote-src-shared', 0, 'exec-shared-1', 'ssh:env-a');
    const eventA = {
      event_key: sharedKey,
      source_id: 'remote-src-shared',
      trajectory_id: 'traj-shared-1',
      generation_index: 0,
      execution: 'exec-shared-1',
      source_observed_at: Date.now() - 2000,
      timestamp_seconds: nowSec,
      environment_kind: 'ssh',
      environment_id: 'ssh:env-a',
      environment_label: 'host-a.example.invalid',
      account_id: 'acc-a',
      account_email: 'acct-a@example.invalid',
      account_confidence: 'observed',
      model: 'claude-sonnet-4-6',
      input_tokens: 100,
      output_tokens: 20,
      cached_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 120,
    };
    const eventB = {
      event_key: sharedKey,
      source_id: 'remote-src-shared',
      trajectory_id: 'traj-shared-1',
      generation_index: 0,
      execution: 'exec-shared-1',
      source_observed_at: Date.now() - 1000,
      timestamp_seconds: nowSec,
      environment_kind: 'ssh',
      environment_id: 'ssh:env-b',
      environment_label: 'host-b.example.invalid',
      account_id: 'acc-b',
      account_email: 'acct-b@example.invalid',
      account_confidence: 'observed',
      model: 'claude-sonnet-4-6',
      input_tokens: 300,
      output_tokens: 20,
      cached_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 320,
    };
    const sameHostAliasDup = {
      ...eventA,
      environment_id: 'ssh:env-a-alias',
      environment_label: 'host-a-alias.example.invalid',
    };

    const sequence = order === 'AB' ? [eventA, sameHostAliasDup, eventB] : [eventB, eventA, sameHostAliasDup];
    for (const ev of sequence) {
      await manager.ingestRemoteUsageBatch([ev], []);
    }

    const summaryAll = await manager.getUsageSummary(true);
    const summaryA = await manager.getUsageSummary(true, 'acc-a');
    const summaryB = await manager.getUsageSummary(true, 'acc-b');
    const ledgerDb = new DatabaseSync(join(dir, 'usage-ledger-v2.sqlite'), { readOnly: true });
    let totalRows = 0;
    try {
      totalRows = Number(ledgerDb.prepare('SELECT COUNT(*) AS n FROM events').get()?.n ?? 0);
    } finally {
      ledgerDb.close();
    }
    return {
      totalRows,
      allTokens: summaryAll.last_30_days.totals.total_tokens,
      tokensA: summaryA.last_30_days.totals.total_tokens,
      tokensB: summaryB.last_30_days.totals.total_tokens,
    };
  };

  const ab = await runOrder('AB');
  const ba = await runOrder('BA');
  assert.equal(ab.totalRows, 2, `A→B 应对同账号别名去重并保留 2 条冲突归属记录，实得 ${ab.totalRows}`);
  assert.equal(ba.totalRows, 2, `B→A 应对同账号别名去重并保留 2 条冲突归属记录，实得 ${ba.totalRows}`);
  assert.equal(ab.tokensA, 120);
  assert.equal(ba.tokensA, 120);
  assert.equal(ab.tokensB, 320);
  assert.equal(ba.tokensB, 320);
  assert.equal(ab.allTokens, 440);
  assert.equal(ba.allTokens, 440);
});

test('B07-05: 混合结构 event_index（新版 schema 标记但物理缺列）冷只读安全回退不改写主库，写端自动补齐列', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-b0705-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const dbPath = join(dir, 'usage-ledger-v2.sqlite');
  const nowSec = Math.floor(Date.now() / 1000) - 3600;
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA user_version = 2;
    CREATE TABLE ledger_meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE events (
      event_key TEXT PRIMARY KEY,
      timestamp INTEGER NOT NULL,
      account_id TEXT,
      model TEXT NOT NULL,
      payload TEXT NOT NULL,
      source_observed_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE event_revisions (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event_key TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      payload TEXT NOT NULL
    );
    CREATE TABLE event_aliases (
      legacy_key TEXT PRIMARY KEY,
      event_key TEXT NOT NULL,
      created_seq INTEGER NOT NULL
    );
    CREATE TABLE rate_locks (
      event_key TEXT PRIMARY KEY,
      usd REAL,
      unit_price TEXT
    );
    CREATE TABLE rate_changes (
      version INTEGER PRIMARY KEY AUTOINCREMENT,
      min_seq INTEGER NOT NULL
    );
    CREATE TABLE snapshot_pins (
      snapshot_id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL,
      expires INTEGER NOT NULL
    );
    CREATE TABLE event_index (
      event_key TEXT PRIMARY KEY,
      last_seq INTEGER NOT NULL,
      timestamp INTEGER NOT NULL,
      account_id TEXT NOT NULL DEFAULT '',
      account_email TEXT NOT NULL DEFAULT '',
      account_email_lower TEXT NOT NULL DEFAULT '',
      account_confidence TEXT NOT NULL DEFAULT 'unknown',
      env_kind TEXT NOT NULL DEFAULT 'local',
      env_id TEXT NOT NULL DEFAULT 'local',
      env_label TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL,
      thinking_effort TEXT NOT NULL DEFAULT '',
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cached_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      streaming_duration_seconds REAL,
      ttft_seconds REAL,
      source_id TEXT NOT NULL DEFAULT '',
      db_file TEXT NOT NULL DEFAULT '',
      legacy_event_key TEXT NOT NULL DEFAULT '',
      is_synthetic INTEGER NOT NULL DEFAULT 0
    );
  `);

  const payload = JSON.stringify({
    event_key: 'evt-mixed-1',
    timestamp_seconds: nowSec,
    account_id: 'acc-mixed',
    account_email: 'mixed@example.invalid',
    account_confidence: 'observed',
    environment_kind: 'local',
    environment_id: 'local',
    model: 'claude-sonnet-4-6',
    input_tokens: 500,
    output_tokens: 150,
    cached_tokens: 0,
    cache_write_tokens: 0,
    total_tokens: 650,
    trajectory_id: 'traj-mixed-1',
    generation_index: 0,
  });
  db.prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?)').run('evt-mixed-1', nowSec, 'acc-mixed', 'claude-sonnet-4-6', payload, Date.now());
  db.prepare('INSERT INTO event_revisions (event_key, timestamp, payload) VALUES (?, ?, ?)').run('evt-mixed-1', nowSec, payload);
  db.prepare('INSERT INTO event_index VALUES (?,1,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,?,?,?,0)').run(
    'evt-mixed-1', nowSec, 'acc-mixed', 'mixed@example.invalid', 'mixed@example.invalid', 'observed',
    'local', 'local', '', 'claude-sonnet-4-6', '', 500, 150, 0, 0, 650, 'src-mixed', 'conv.pb', '',
  );
  db.prepare('INSERT INTO ledger_meta VALUES (?, ?)').run('event_index_schema', EVENT_INDEX_SCHEMA_VERSION);
  db.prepare('INSERT INTO ledger_meta VALUES (?, ?)').run('event_index_rev', '1');

  // 1) isEventIndexCurrent 必须因物理缺列返回 false，且兼容查询构造器也不崩
  assert.equal(hasRequiredEventIndexColumns(db), false);
  assert.equal(isEventIndexCurrent(db, 1), false);
  const query = buildInsightEventIndexSelectQuery({ hasRateLocks: true, conn: db });
  const rows = db.prepare(query.sql).all(...query.params);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].trajectory_id, '');
  db.close();

  // 2) 冷只读 Insights 与 Annual Report 查询不报 no such column，且主库文件字节不被改写
  const bytesBefore = await readFile(dbPath);
  const roLedger = new UsageLedger(dir);
  t.after(async () => {
    await roLedger.close(2000);
  });
  const insights = await roLedger.queryInsights({ range: '30d', locale: 'en' });
  assert.equal(insights.meta.total_requests, 1, '混合结构冷读 Insights 应安全回退成功');
  const annual = await roLedger.queryAnnualReport({ year: new Date(nowSec * 1000).getFullYear(), locale: 'en' });
  assert.equal(annual.totals.total_requests, 1, '混合结构冷读 Annual Report 应安全回退成功');
  await roLedger.close(2000);
  const bytesAfter = await readFile(dbPath);
  assert.equal(Buffer.compare(bytesBefore, bytesAfter), 0, '只读冷查询不得改写混合结构主库字节');

  // 3) 写端 ensureEventIndexSchema 修复后补齐列并保持 user_version=2
  const rwDb = new DatabaseSync(dbPath);
  try {
    ensureEventIndexSchema(rwDb);
    assert.equal(hasRequiredEventIndexColumns(rwDb), true);
    const uv = rwDb.prepare('PRAGMA user_version').get();
    assert.equal(uv.user_version, 2);
  } finally {
    rwDb.close();
  }
});

  test('B02-10: 设置 GRAVITYBOX_DISABLE_AUTO_PRICING_NETWORK=1 时，用量汇总零自动请求而手动检查仍正常', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gb-b02-10-'));
    const geminiDir = join(dir, 'gemini');
    const stateDir = join(dir, 'state');
    await mkdir(geminiDir, { recursive: true });
    await mkdir(stateDir, { recursive: true });

    const prevDisableEnv = process.env.GRAVITYBOX_DISABLE_AUTO_PRICING_NETWORK;
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;

    try {
      process.env.GRAVITYBOX_DISABLE_AUTO_PRICING_NETWORK = '1';
      globalThis.fetch = async () => {
        fetchCalls += 1;
        return new Response(
          JSON.stringify({
            schema: 1,
            version: '2099-02-01',
            updatedAt: '2099-02-01T00:00:00Z',
            prices: {
              'claude-sonnet-4-5': { model: 'claude-sonnet-4-5', input: 3, output: 15, cached: 0.3, cacheWrite: 3.75 },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      };

      const mgr = new UsageStatsManager({
        geminiDir,
        stateDir,
        remotePricingUrl: 'http://127.0.0.1:19999/pricing.json',
      });
      mgr.setAutoRemotePricingSync(true);

      await mgr.getUsageSummary(false);
      await new Promise(r => setTimeout(r, 30));
      assert.equal(fetchCalls, 0, '禁网环境变量开启时，用量汇总不得绕过门禁触发自动定价请求');

      const autoRes = await mgr.syncRemotePricing(undefined, false);
      assert.equal(autoRes.synced, false);
      assert.equal(fetchCalls, 0);

      const manualRes = await mgr.syncRemotePricing(undefined, true);
      assert.equal(manualRes.synced, true, '手动强制检查不受自动禁网标志限制');
      assert.equal(fetchCalls, 1);

      await mgr.shutdown();
    } finally {
      globalThis.fetch = originalFetch;
      if (prevDisableEnv === undefined) {
        delete process.env.GRAVITYBOX_DISABLE_AUTO_PRICING_NETWORK;
      } else {
        process.env.GRAVITYBOX_DISABLE_AUTO_PRICING_NETWORK = prevDisableEnv;
      }
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
});

describe('用量与账本回归 · v1.4.0 执行 ID 归并/防倒退/超限投影与 SQL 下推', { concurrency: false }, () => {
const createdTmpDirs = [];
after(async () => {
  for (const dir of createdTmpDirs) {
    await rmRetry(dir, { maxRetries: 10, retryDelay: 50 }).catch(() => {});
  }
});

function makeTmpDir(_t, prefix = 'gb-audit-v140-') {
  return mkdtemp(join(tmpdir(), prefix)).then(dir => {
    createdTmpDirs.push(dir);
    return dir;
  });
}

function encodeBytesField(fieldNum, buf) {
  return encodeLengthDelimited(fieldNum, buf);
}

test('P0-01: missing->backfilled executionId, reverse arrival, and genuine slot reuse behave accurately', async t => {
  const dir = await makeTmpDir(t, 'gb-p001-');
  const ledger = new UsageLedger(dir);
  t.after(async () => { await ledger.close(2000); });

  const sourceId = buildRemoteTrajectorySourceId('traj-p001');
  const ts = 1_770_000_100;
  const emptyKey = buildRemoteEventKey(sourceId, 0, undefined);
  const execKey1 = buildRemoteEventKey(sourceId, 0, 'exec-aaa');
  const execKey2 = buildRemoteEventKey(sourceId, 0, 'exec-bbb');

  // 1) Forward arrival: first without executionId, then backfilled with exec-aaa
  await ledger.save([{
    event_key: emptyKey,
    source_id: sourceId,
    source_observed_at: 1000,
    generation_index: 0,
    model: 'claude-sonnet-4-6',
    input_tokens: 80,
    output_tokens: 40,
    cached_tokens: 0,
    total_tokens: 120,
    timestamp_seconds: ts,
    account_confidence: 'observed',
    account_id: 'acc-1',
    account_email: 'dev@example.invalid',
    environment_kind: 'ssh',
    environment_id: 'ssh:host-a',
  }]);
  await ledger.save([{
    event_key: execKey1,
    source_id: sourceId,
    source_observed_at: 2000,
    generation_index: 0,
    execution: 'exec-aaa',
    model: 'claude-sonnet-4-6',
    input_tokens: 80,
    output_tokens: 40,
    cached_tokens: 0,
    total_tokens: 120,
    timestamp_seconds: ts,
    account_confidence: 'observed',
    account_id: 'acc-1',
    account_email: 'dev@example.invalid',
    environment_kind: 'ssh',
    environment_id: 'ssh:host-a',
  }]);

  let loaded = await ledger.load();
  assert.equal(loaded.length, 1, 'backfilling executionId must not double-count');
  assert.equal(loaded[0].event_key, execKey1);
  assert.equal(loaded[0].total_tokens, 120);

  // 2) Reverse arrival: slot 1 arrives first WITH executionId, then late WITHOUT executionId
  const emptyKeySlot1 = buildRemoteEventKey(sourceId, 1, undefined);
  const execKeySlot1 = buildRemoteEventKey(sourceId, 1, 'exec-slot1');
  await ledger.save([{
    event_key: execKeySlot1,
    source_id: sourceId,
    source_observed_at: 3000,
    generation_index: 1,
    execution: 'exec-slot1',
    model: 'claude-sonnet-4-6',
    input_tokens: 100,
    output_tokens: 50,
    cached_tokens: 0,
    total_tokens: 150,
    timestamp_seconds: ts + 60,
    account_confidence: 'observed',
    account_id: 'acc-1',
    account_email: 'dev@example.invalid',
  }]);
  await ledger.save([{
    event_key: emptyKeySlot1,
    source_id: sourceId,
    source_observed_at: 2500,
    generation_index: 1,
    model: 'claude-sonnet-4-6',
    input_tokens: 100,
    output_tokens: 50,
    cached_tokens: 0,
    total_tokens: 150,
    timestamp_seconds: ts + 60,
    account_confidence: 'observed',
    account_id: 'acc-1',
    account_email: 'dev@example.invalid',
  }]);
  loaded = await ledger.load();
  assert.equal(loaded.length, 2, 'reverse arrival without executionId must merge into canonical execution record');

  // 3) Genuine slot reuse: same (sourceId, 0) regenerated with a DIFFERENT executionId must stay independent
  await ledger.save([{
    event_key: execKey2,
    source_id: sourceId,
    source_observed_at: 4000,
    generation_index: 0,
    execution: 'exec-bbb',
    model: 'claude-sonnet-4-6',
    input_tokens: 200,
    output_tokens: 100,
    cached_tokens: 0,
    total_tokens: 300,
    timestamp_seconds: ts + 120,
    account_confidence: 'observed',
    account_id: 'acc-1',
    account_email: 'dev@example.invalid',
    environment_kind: 'ssh',
    environment_id: 'ssh:host-a',
  }]);
  loaded = await ledger.load();
  assert.equal(loaded.length, 3, 'different executionId at same slot must count independently');
});

test('P0-02: distinct SSH environments keep isolated sync cursors while shared trajectory events stay deduplicated', async t => {
  const dir = await makeTmpDir(t, 'gb-p002-');
  const ledger = new UsageLedger(dir);
  t.after(async () => { await ledger.close(2000); });

  const envA = buildRemoteEnvironmentId('host-a');
  const envB = buildRemoteEnvironmentId('host-b');
  const nowSec = 1_770_010_000;
  const makeTarget = (hostLabel, envId, extraGen) => ({
    hostLabel,
    environmentId: envId,
    state: 'connected',
    rpcClient: {
      getUserStatus: async () => ({ ok: true, data: { email: 'dev@example.invalid' }, latencyMs: 1 }),
      getAllCascadeTrajectories: async () => ({
        ok: true,
        data: [{
          cascadeId: 'c-shared',
          trajectoryId: 'traj-copied-1',
          stepCount: extraGen ? 2 : 1,
          lastModifiedTime: { seconds: nowSec },
        }],
        latencyMs: 1,
      }),
      getGeneratorMetadata: async (_cid, offset = 0) => {
        const list = [
          {
            stepIndices: [0],
            executionId: 'exec-shared-0',
            createdAt: { seconds: nowSec - 60 },
            usage: { inputTokens: 100, outputTokens: 20 },
            model: 'claude-sonnet-4-6',
          },
          ...(extraGen ? [{
            stepIndices: [1],
            executionId: 'exec-hostb-1',
            createdAt: { seconds: nowSec - 10 },
            usage: { inputTokens: 200, outputTokens: 50 },
            model: 'claude-sonnet-4-6',
          }] : []),
        ];
        return { ok: true, data: list.slice(offset), complete: true, nextOffset: list.length, latencyMs: 1 };
      },
      getTrajectorySteps: async () => ({ ok: true, data: [], complete: true, nextOffset: 0, latencyMs: 1 }),
    },
  });

  let activeTargets = [makeTarget('host-a', envA, false)];
  const coord = new RemoteUsageSyncCoordinator({
    stateDir: dir,
    ledger,
    getTargets: () => activeTargets,
  });
  // Sync Host A first (1 event)
  const r1 = await coord.syncNow({ nowMs: nowSec * 1000 });
  assert.equal(r1.eventsSaved, 1);

  // Sync Host B with copied trajectoryId + independent new event -> must NOT skip using Host A's receipt
  activeTargets = [makeTarget('host-b', envB, true)];
  const r2 = await coord.syncNow({ nowMs: (nowSec + 10) * 1000 });
  assert.equal(r2.eventsSaved, 2);
  assert.equal(r2.receiptsUpdated, 1);

  // Verify ledger deduplicated shared event (exec-shared-0) while retaining Host B's new event (exec-hostb-1)
  const events = await ledger.load();
  assert.equal(events.length, 2);
  const receipts = await ledger.receipts({ scopedByEnvironment: true });
  assert.equal(receipts[`${envA}::${buildRemoteTrajectorySourceId('traj-copied-1')}`]?.cursor_offset, 1);
  assert.equal(receipts[`${envB}::${buildRemoteTrajectorySourceId('traj-copied-1')}`]?.cursor_offset, 2);
});

test('P0-03: stale observation with larger tokens never overwrites newer event or regresses receipt cursor', async t => {
  const dir = await makeTmpDir(t, 'gb-p003-');
  const ledger = new UsageLedger(dir);
  t.after(async () => { await ledger.close(2000); });

  const key = createHash('sha256').update('p003-key').digest('hex');
  const srcId = 'src-p003';
  // Newer observation: 120 tokens, acc-new, cursor 10
  await ledger.save([{
    event_key: key,
    source_id: srcId,
    source_observed_at: 20_000,
    generation_index: 0,
    model: 'claude-sonnet-4-6',
    input_tokens: 80,
    output_tokens: 40,
    cached_tokens: 0,
    total_tokens: 120,
    timestamp_seconds: 1_770_020_000,
    account_confidence: 'observed',
    account_id: 'acc-new',
    account_email: 'new@example.invalid',
    environment_kind: 'ssh',
    environment_id: 'ssh:new',
  }], {
    receipts: [{
      source_id: srcId,
      environment_id: 'ssh:new',
      cursor_offset: 10,
      step_offset: 20,
      last_modified_sec: 1_770_020_000,
      step_count: 20,
      committed_at: 200,
    }],
  });

  // Stale observation arrives later: 220 tokens, acc-old, cursor 3, committed_at 100
  await ledger.save([{
    event_key: key,
    source_id: srcId,
    source_observed_at: 10_000,
    generation_index: 0,
    model: 'claude-opus-4-6',
    input_tokens: 120,
    output_tokens: 100,
    cached_tokens: 0,
    total_tokens: 220,
    timestamp_seconds: 1_770_019_000,
    account_confidence: 'observed',
    account_id: 'acc-old',
    account_email: 'old@example.invalid',
    environment_kind: 'ssh',
    environment_id: 'ssh:old',
    streaming_duration_seconds: 3.5, // missing field can still be enriched
  }], {
    receipts: [{
      source_id: srcId,
      environment_id: 'ssh:new',
      cursor_offset: 3,
      step_offset: 6,
      last_modified_sec: 1_770_019_000,
      step_count: 6,
      committed_at: 100,
    }],
  });

  const [ev] = await ledger.load();
  assert.equal(ev.total_tokens, 120);
  assert.equal(ev.account_id, 'acc-new');
  assert.equal(ev.environment_id, 'ssh:new');
  assert.equal(ev.model, 'claude-sonnet-4-6');
  assert.equal(ev.streaming_duration_seconds, 3.5, 'missing optional metadata may still be enriched safely');
  const receipts = await ledger.receipts({ scopedByEnvironment: true });
  assert.equal(receipts[`ssh:new::${srcId}`].cursor_offset, 10, 'stale receipt must not regress cursor');

  // Explicit newer truncation (higher committed_at) IS allowed to lower cursor
  await ledger.save([], {
    receipts: [{
      source_id: srcId,
      environment_id: 'ssh:new',
      cursor_offset: 2,
      step_offset: 4,
      last_modified_sec: 1_770_020_500,
      step_count: 4,
      committed_at: 201,
    }],
  });
  const afterTrunc = await ledger.receipts({ scopedByEnvironment: true });
  assert.equal(afterTrunc[`ssh:new::${srcId}`].cursor_offset, 2);
});

test('P0-05: usage sub-projection extracts billing fields from oversized usage message (>64KiB unknown field)', () => {
  const bigUnknownInUsage = encodeBytesField(99, Buffer.alloc(75 * 1024, 0x41));
  const usageMsg = Buffer.concat([
    encodeVarintField(1, 10),
    encodeVarintField(2, 1234),
    encodeVarintField(3, 567),
    encodeVarintField(4, 89),
    encodeVarintField(5, 4321),
    bigUnknownInUsage,
  ]);
  const wrapped = Buffer.concat([
    encodeBytesField(4, usageMsg),
    encodeBytesField(19, Buffer.from('claude-sonnet-4-6')),
  ]);
  const fullBlob = encodeBytesField(1, wrapped);
  const projected = projectProtobuf(
    fullBlob.length,
    (offset, length) => fullBlob.subarray(offset, offset + length),
    GENERATION_PROJECTION,
    USAGE_PROTO_LIMITS
  );
  assert.ok(projected.data.length > 0 && projected.data.length < 1024, 'projected blob should drop the 75KiB unknown field');
});

test('P1-06: SSH sync rejects schema_mismatch without advancing receipt while allowing legal empty {} page', async t => {
  const dir = await makeTmpDir(t, 'gb-p106-');
  const envId = buildRemoteEnvironmentId('schema-host');
  const nowSec = 1_770_060_000;
  const resMismatch = await syncRemoteSessionUsage({
    target: {
      hostLabel: 'schema-host',
      environmentId: envId,
      state: 'connected',
      rpcClient: {
        getUserStatus: async () => ({ ok: true, data: { email: 'dev@example.invalid' }, latencyMs: 1 }),
        getAllCascadeTrajectories: async () => ({
          ok: true,
          data: [{ cascadeId: 'c1', trajectoryId: 't-schema', stepCount: 5, lastModifiedTime: { seconds: nowSec } }],
          latencyMs: 1,
        }),
        getGeneratorMetadata: async () => ({ ok: false, reason: 'schema_mismatch', authExpired: false, status: 200, latencyMs: 1 }),
        getTrajectorySteps: async () => ({ ok: true, data: [], complete: true, nextOffset: 0, latencyMs: 1 }),
      },
    },
    receipts: {},
    nowMs: nowSec * 1000,
  });
  assert.equal(resMismatch.receipts.length, 0, 'schema_mismatch must not advance receipt');
  assert.equal(resMismatch.trajectoriesFailed, 1);
  assert.equal(resMismatch.error, 'schema_mismatch');
});

test('P1-11, P1-12, P1-13 & P2-04: Set ownership transfer, SQL pushdown with zero/tiered locks, annual cache isolation, realistic bench args', async t => {
  // P1-11: InsightsAccumulator takes ownership of Set without cloning when requested
  const sharedSet = new Set(['sess-1', 'sess-2']);
  const acc = new InsightsAccumulator(
    { range: '30d', locale: 'en' },
    [],
    { preWindowPromptSessionKeys: sharedSet, takePreWindowSessionKeysOwnership: true }
  );
  assert.ok(acc.finalize());

  // P1-13: quotaSnapshotRevision bump invalidates insights cache, NOT annual report cache
  const dir = await makeTmpDir(t, 'gb-p113-');
  const mgr = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'absent') });
  t.after(async () => { await mgr.shutdown?.(2000); });
  let annualCalls = 0;
  let insightsCalls = 0;
  mgr.getUsageSummary = async () => ({
    availability: 'complete',
    has_error: false,
    hasError: false,
    failed_databases_count: 0,
    available_accounts: [],
    available_environments: [],
  });
  mgr.ledger = {
    queryAnnualReport: async () => {
      annualCalls += 1;
      return { has_data: true, year: 2026, totals: { total_requests: 1 }, locale: 'en', slides: [] };
    },
    queryInsights: async () => {
      insightsCalls += 1;
      return computeInsightsReport([], [], { range: '30d', locale: 'en' });
    },
    close: async () => {},
  };
  await mgr.getAnnualReport({ year: 2026, locale: 'en' });
  await mgr.getInsightsSummary({ range: '30d', locale: 'en' });
  assert.equal(annualCalls, 1);
  assert.equal(insightsCalls, 1);

  // Pure quota revision bump
  mgr.quotaSnapshotRevision += 1;
  await mgr.getAnnualReport({ year: 2026, locale: 'en' });
  await mgr.getInsightsSummary({ range: '30d', locale: 'en' });
  assert.equal(annualCalls, 1, 'pure quota write must not invalidate annual report cache');
  assert.equal(insightsCalls, 2, 'insights report must still refresh on quota snapshot revision');

  // P1-12: verified zero-price & valid tiered cacheWrite locks aggregate accurately on customRange
  const ledgerDir = await makeTmpDir(t, 'gb-p112-');
  const ledger = new UsageLedger(ledgerDir);
  t.after(async () => { await ledger.close(2000); });
  const nowSec = Math.floor(Date.now() / 1000) - 60;
  const billingPrices = {
    'free-model': { model: 'free-model', input: 0, output: 0, cached: 0, provenance: { source: 'test', verification: 'confirmed' } },
    'tiered-model': {
      model: 'tiered-model',
      input: 2,
      output: 12,
      cached: 0.2,
      cacheWrite: 2.5,
      contextTiers: [{ thresholdTokens: 200_000, input: 4, output: 18, cached: 0.4, cacheWrite: 5 }],
    },
  };
  await ledger.save([
    {
      event_key: createHash('sha256').update('p112-1').digest('hex'),
      source_id: 's1',
      generation_index: 0,
      model: 'free-model',
      input_tokens: 1000,
      output_tokens: 500,
      cached_tokens: 0,
      total_tokens: 1500,
      timestamp_seconds: nowSec,
      account_confidence: 'observed',
    },
    {
      event_key: createHash('sha256').update('p112-2').digest('hex'),
      source_id: 's1',
      generation_index: 1,
      model: 'tiered-model',
      input_tokens: 1000,
      output_tokens: 500,
      cached_tokens: 0,
      cache_write_tokens: 200,
      total_tokens: 1700,
      timestamp_seconds: nowSec,
      account_confidence: 'observed',
    },
  ], { billingPrices });
  await ledger.backfillEventIndexStep({ batchSize: 100, timeBudgetMs: 5000 });
  const localDate = new Date(nowSec * 1000);
  const dayStr = `${localDate.getFullYear()}-${String(localDate.getMonth() + 1).padStart(2, '0')}-${String(localDate.getDate()).padStart(2, '0')}`;
  const agg = await ledger.aggregate({
    prices: billingPrices,
    accounts: [],
    environments: [],
    now: nowSec + 10,
    customRange: parseCustomTimeRange({ startDate: dayStr, endDate: dayStr }),
  });
  assert.equal(agg.custom?.totals.request_count, 2);
  assert.equal(agg.custom?.totals.total_tokens, 3200);
  assert.equal(agg.custom?.unpriced_models, 0);

  // P2-04: benchmark parser supports --scenario realistic
  const parsed = parseBenchmarkArgs(['--scenario=realistic', '500']);
  assert.equal(parsed.scenario, 'realistic');
  assert.deepEqual(parsed.counts, [500]);
});

// ==================== Round 2 Audit Probes ====================

test('P0-09: legacy indexed SQLite v2 ledger (without timestamp_kind column) succeeds on first read-only insights & annual queries', async t => {
  const dir = await makeTmpDir(t, 'gb-p009-');
  const dbPath = join(dir, 'usage-ledger-v2.sqlite');
  const nowSec = Math.floor(Date.now() / 1000) - 120;
  const evKey = createHash('sha256').update('legacy-head-event').digest('hex');
  const payload = JSON.stringify({
    event_key: evKey,
    source_id: 'legacy-src',
    generation_index: 0,
    model: 'claude-sonnet-4-6',
    input_tokens: 100,
    output_tokens: 50,
    cached_tokens: 0,
    total_tokens: 150,
    timestamp_seconds: nowSec,
    account_confidence: 'observed',
    account_id: 'acc-legacy',
    account_email: 'legacy@example.invalid',
  });

  // Construct an exact HEAD-era indexed SQLite v2 DB WITHOUT `timestamp_kind` column
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec(`
    PRAGMA user_version=2;
    CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, account_id TEXT, model TEXT NOT NULL, payload TEXT NOT NULL, observed_at REAL NOT NULL DEFAULT 0);
    CREATE TABLE event_revisions(seq INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL, timestamp INTEGER NOT NULL, payload TEXT NOT NULL);
    CREATE TABLE event_aliases(legacy_key TEXT PRIMARY KEY, event_key TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE rate_locks(event_key TEXT PRIMARY KEY, unit_price TEXT NOT NULL, usd REAL NOT NULL);
    CREATE TABLE ledger_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE event_index(
      event_key TEXT PRIMARY KEY,
      timestamp INTEGER NOT NULL,
      last_seq INTEGER NOT NULL DEFAULT 0,
      account_id TEXT NOT NULL DEFAULT '',
      account_email TEXT NOT NULL DEFAULT '',
      account_email_lower TEXT NOT NULL DEFAULT '',
      account_confidence TEXT NOT NULL DEFAULT 'unknown',
      env_kind TEXT NOT NULL DEFAULT 'local',
      env_id TEXT NOT NULL DEFAULT 'local',
      env_label TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL,
      thinking_effort TEXT NOT NULL DEFAULT '',
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cached_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      streaming_duration_seconds REAL,
      ttft_seconds REAL,
      source_id TEXT NOT NULL DEFAULT '',
      db_file TEXT NOT NULL DEFAULT '',
      legacy_event_key TEXT NOT NULL DEFAULT '',
      is_synthetic INTEGER NOT NULL DEFAULT 0,
      trajectory_id TEXT NOT NULL DEFAULT '',
      generation_index INTEGER,
      execution TEXT NOT NULL DEFAULT '',
      account_type TEXT NOT NULL DEFAULT 'unknown'
    );
  `);
  rawDb.prepare('INSERT INTO events VALUES(?,?,?,?,?,?)').run(evKey, nowSec, 'acc-legacy', 'claude-sonnet-4-6', payload, nowSec * 1000);
  rawDb.prepare('INSERT INTO event_revisions(event_key,timestamp,payload) VALUES(?,?,?)').run(evKey, nowSec, payload);
  rawDb.prepare(
    `INSERT INTO event_index(event_key,timestamp,last_seq,account_id,account_email,account_email_lower,account_confidence,env_kind,env_id,env_label,model,thinking_effort,input_tokens,output_tokens,cached_tokens,cache_write_tokens,total_tokens,streaming_duration_seconds,ttft_seconds,source_id,db_file,legacy_event_key,is_synthetic,trajectory_id,generation_index,execution,account_type)
     VALUES(?,?,1,'acc-legacy','legacy@example.invalid','legacy@example.invalid','observed','local','local','','claude-sonnet-4-6','',100,50,0,0,150,2.0,0.5,'legacy-src','legacy.db','',0,'',0,'','unknown')`
  ).run(evKey, nowSec);
  rawDb.prepare("INSERT INTO ledger_meta VALUES('event_index_schema', '2')").run();
  rawDb.prepare("INSERT INTO ledger_meta VALUES('event_index_rev', '1')").run();
  rawDb.prepare("INSERT INTO ledger_meta VALUES('ledger_instance_id', 'legacy-inst-1')").run();
  rawDb.close();

  // First operations MUST be pure read-only queries without any prior write/aggregate initialization
  const ledger = new UsageLedger(dir);
  t.after(async () => { await ledger.close(2000); });
  const ins = await ledger.queryInsights({ range: '30d', locale: 'en' });
  assert.equal(ins.meta.total_requests, 1);
  const ann = await ledger.queryAnnualReport({ year: 'all_time', locale: 'en' });
  assert.equal(ann.totals.total_requests, 1);
});

test('P0-01 R2: local in-memory upsertLedger reverse-merges empty-execution rescan consistently with SQLite ledger', async t => {
  const dir = await makeTmpDir(t, 'gb-p001-r2-');
  const mgr = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'absent') });
  t.after(async () => { await mgr.shutdown?.(2000); });

  const sourceId = createHash('sha256').update('local-src-r2').digest('hex');
  const ts = Math.floor(Date.now() / 1000) - 60;
  const execKey = createHash('sha256').update(JSON.stringify([sourceId, 0, 'abcd1234'])).digest('hex');
  const emptyKey = createHash('sha256').update(JSON.stringify([sourceId, 0, ''])).digest('hex');

  // First local scan sees executionId
  mgr.upsertLedger({
    event_key: execKey,
    source_id: sourceId,
    source_observed_at: 2000,
    generation_index: 0,
    execution: 'abcd1234',
    model: 'claude-sonnet-4-6',
    input_tokens: 80,
    output_tokens: 40,
    cached_tokens: 0,
    total_tokens: 120,
    timestamp_seconds: ts,
    account_confidence: 'observed',
    account_id: 'acc-local',
    db_file: 'conv.db',
  });
  // Second local rescan of same slot misses executionId
  const merged = mgr.upsertLedger({
    event_key: emptyKey,
    source_id: sourceId,
    source_observed_at: 3000,
    generation_index: 0,
    model: 'claude-sonnet-4-6',
    input_tokens: 80,
    output_tokens: 40,
    cached_tokens: 0,
    total_tokens: 120,
    timestamp_seconds: ts,
    account_confidence: 'observed',
    account_id: 'acc-local',
    db_file: 'conv.db',
  });
  assert.equal(merged?.event_key, execKey, 'local reverse merge must resolve back to canonical execution key');
  assert.equal(mgr.usageLedgerEvents.size, 1, 'in-memory ledger map must keep 1 event, not 2');
});

test('P0-02 R2: two SSH hosts independently generating at same slot without executionId stay isolated in both arrival orders', async t => {
  for (const order of ['AB', 'BA']) {
    const dir = await makeTmpDir(t, `gb-p002-r2-${order}-`);
    const ledger = new UsageLedger(dir);
    t.after(async () => { await ledger.close(2000); });

    const envA = buildRemoteEnvironmentId('ssh-box-a');
    const envB = buildRemoteEnvironmentId('ssh-box-b');
    const baseSec = 1_770_100_000;
    const makeHost = (label, envId, tokens, tsOffset) => ({
      hostLabel: label,
      environmentId: envId,
      state: 'connected',
      rpcClient: {
        getUserStatus: async () => ({ ok: true, data: { email: 'dev@example.invalid' }, latencyMs: 1 }),
        getAllCascadeTrajectories: async () => ({
          ok: true,
          data: [{ cascadeId: 'c1', trajectoryId: 'copied-traj-noid', stepCount: 1, lastModifiedTime: { seconds: baseSec + tsOffset } }],
          latencyMs: 1,
        }),
        getGeneratorMetadata: async () => ({
          ok: true,
          data: [{
            stepIndices: [0],
            // intentionally missing executionId on both hosts
            createdAt: { seconds: baseSec + tsOffset },
            usage: { inputTokens: tokens - 20, outputTokens: 20 },
            model: 'claude-sonnet-4-6',
          }],
          complete: true,
          nextOffset: 1,
          latencyMs: 1,
        }),
        getTrajectorySteps: async () => ({ ok: true, data: [], complete: true, nextOffset: 0, latencyMs: 1 }),
      },
    });

    const targets = order === 'AB'
      ? [makeHost('ssh-box-a', envA, 120, 10), makeHost('ssh-box-b', envB, 320, 90)]
      : [makeHost('ssh-box-b', envB, 320, 90), makeHost('ssh-box-a', envA, 120, 10)];

    const coord = new RemoteUsageSyncCoordinator({ stateDir: dir, ledger, getTargets: () => targets });
    await coord.syncNow({ nowMs: (baseSec + 200) * 1000 });

    const events = await ledger.load();
    assert.equal(events.length, 2, `order ${order}: both hosts' unverified-id events must be preserved`);
    const byEnv = new Map(events.map(e => [e.environment_id, e]));
    assert.equal(byEnv.get(envA)?.total_tokens, 120);
    assert.equal(byEnv.get(envB)?.total_tokens, 320);
  }
});

test('P0-03 & P0-08 R2: conflicting explicit accounts never cross-stitch email, and backfilled timestamp preserves timestamp_kind', async t => {
  const dir = await makeTmpDir(t, 'gb-p003-r2-');
  const ledger = new UsageLedger(dir);
  t.after(async () => { await ledger.close(2000); });

  const key = createHash('sha256').update('p003-r2-stitch').digest('hex');
  // Newer record explicitly belongs to B (no email, timestamp missing = 0)
  await ledger.save([{
    event_key: key,
    source_id: 's-r2',
    source_observed_at: 50_000,
    generation_index: 0,
    model: 'claude-sonnet-4-6',
    input_tokens: 100,
    output_tokens: 20,
    cached_tokens: 0,
    total_tokens: 120,
    timestamp_seconds: 0,
    account_confidence: 'observed',
    account_id: 'acc-B',
  }]);
  // Older record explicitly belongs to A WITH email and carries an explicit 'end' timestamp
  await ledger.save([{
    event_key: key,
    source_id: 's-r2',
    source_observed_at: 40_000,
    generation_index: 0,
    model: 'claude-sonnet-4-6',
    input_tokens: 100,
    output_tokens: 20,
    cached_tokens: 0,
    total_tokens: 120,
    timestamp_seconds: 1_770_200_000,
    timestamp_kind: 'end',
    account_confidence: 'observed',
    account_id: 'acc-A',
    account_email: 'a@example.invalid',
  }]);

  const [ev] = await ledger.load();
  assert.equal(ev.account_id, 'acc-B');
  assert.equal(ev.account_email, undefined, 'must NEVER stitch acc-A email onto acc-B');
  assert.equal(ev.timestamp_seconds, 1_770_200_000);
  assert.equal(ev.timestamp_kind, 'end', 'backfilled timestamp must preserve timestamp_kind=end');
});

test('P1-02 R2, P1-04 R2, P1-05 R2, P1-07 R2 & P1-12 R2: same-sec quota MIN, persisted idempotency, deferred force abort, 340d year, inherited tier cacheWrite', async t => {
  // P1-02 R2: same-second 80% -> 60% remaining keeps 60% in observations table for as-of reconstruction
  const dir = await makeTmpDir(t, 'gb-r2-all-');
  const ledger = new UsageLedger(dir);
  t.after(async () => { await ledger.close(2000); });
  const t0 = 1_770_300_000;
  const makeSnap = (rem, obsAt) => ({
    snapshot_key: `email:samesec@example.invalid|claude|5h|${t0 + 14400}`,
    account_id: 'acc-samesec',
    account_email: 'samesec@example.invalid',
    subscription_tier: 'PRO',
    environment_kind: 'local',
    environment_id: 'local',
    pool_key: 'claude',
    pool_display_name: 'Claude',
    is_standalone: false,
    included_subfamilies: ['claude'],
    excluded_subfamilies: [],
    window_kind: '5h',
    cycle_start_sec: t0 - 3600,
    cycle_reset_sec: t0 + 14400,
    cycle_bucket_sec: t0 + 14400,
    remaining_pct: rem,
    used_pct: 100 - rem,
    observed_at: obsAt,
    source: 'live',
  });
  await ledger.recordQuotaCycleSnapshots([makeSnap(80, t0)]);
  await ledger.recordQuotaCycleSnapshots([makeSnap(60, t0)]); // same second, deeper usage
  await ledger.recordQuotaCycleSnapshots([makeSnap(20, t0 + 600)]); // later observation after cutoff
  const asOfRows = await ledger.loadQuotaCycleSnapshots({
    accountId: 'acc-samesec',
    maxObservedAtSec: t0 + 60,
    maxPeakObservedAtSec: t0 + 60,
  });
  assert.equal(asOfRows.length, 1);
  assert.equal(asOfRows[0].max_used_pct, 40, 'same-second observation must reflect 60% remaining (40% used), not stale 80%');
  assert.equal(asOfRows[0].observation_count, 1, 'same-second update must not inflate observation_count');

  // P1-04 R2: persisted IdempotencyStore survives restart within TTL
  const idemPath = join(dir, 'ipc-idempotency.json');
  const s1 = new IdempotencyStore({ persistPath: idemPath, resultTtlMs: 60_000 });
  const res1 = s1.reserveWithToken('restart-key', 'fp-1', () => {});
  assert.equal(res1.state, 'owner');
  s1.complete('restart-key', { ok: true, persisted: 42 }, res1.token);

  const s2 = new IdempotencyStore({ persistPath: idemPath, resultTtlMs: 60_000 });
  let replayed = null;
  const res2 = s2.reserveWithToken('restart-key', 'fp-1', v => { replayed = v; });
  assert.equal(res2.state, 'waiting', 'restarted store must replay completed key instead of granting a second owner');
  assert.deepEqual(replayed, { ok: true, persisted: 42 });

  // P1-05 R2: cancelling a deferred force refresh while normal refresh is in-flight prevents launching the deferred force run
  const mgr = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'absent') });
  t.after(async () => { await mgr.shutdown?.(2000); });
  let collectCalls = 0;
  let releaseNormal = null;
  mgr.collectUsage = async () => {
    collectCalls += 1;
    if (collectCalls === 1) {
      await new Promise(resolve => { releaseNormal = resolve; });
    }
    return { snapshot_id: 'snap-1', all_time: { totals: { request_count: 0, total_tokens: 0 } } };
  };
  const pNormal = mgr.getUsageSummary(false);
  while (!releaseNormal) await new Promise(r => setTimeout(r, 5));
  const forceAc = new AbortController();
  const pForce = mgr.getUsageSummary(true, undefined, undefined, undefined, forceAc.signal);
  forceAc.abort();
  await assert.rejects(() => pForce, err => err.name === 'AbortError');
  releaseNormal();
  await pNormal;
  await new Promise(r => setTimeout(r, 15));
  assert.equal(collectCalls, 1, 'cancelled deferred force refresh must NOT invoke a second collectUsage');

  // P1-07 R2: 340-day calendar year span must resolve as partial_span, not full_year
  const span340 = resolveAnnualSpanTone({
    year: 2025,
    is_all_time: false,
    is_rolling_365: false,
    coverage: {
      covered_days: 340,
      active_days: 340,
      is_partial_coverage: false,
      is_year_in_progress: false,
      is_year_end_review_season: false,
    },
  });
  assert.equal(span340, 'partial_span', '340-day calendar year must not be described as full_year');

  // P1-12 R2: contextTiers omitting tier-level cacheWrite (inheriting valid top-level cacheWrite) aggregates cleanly on SQL pushdown
  const pricesInherit = {
    'inherit-tiered': {
      model: 'inherit-tiered',
      input: 2,
      output: 12,
      cached: 0.2,
      cacheWrite: 2.5,
      contextTiers: [{ thresholdTokens: 200_000, input: 4, output: 18, cached: 0.4 }], // omits cacheWrite -> inherits 2.5
    },
  };
  const nowSec = Math.floor(Date.now() / 1000) - 60;
  await ledger.save([{
    event_key: createHash('sha256').update('p112-r2-inherit').digest('hex'),
    source_id: 's-inherit',
    generation_index: 0,
    model: 'inherit-tiered',
    input_tokens: 1000,
    output_tokens: 500,
    cached_tokens: 0,
    cache_write_tokens: 200,
    total_tokens: 1700,
    timestamp_seconds: nowSec,
    account_confidence: 'observed',
  }], { billingPrices: pricesInherit });
  await ledger.backfillEventIndexStep({ batchSize: 100, timeBudgetMs: 5000 });
  const localDate = new Date(nowSec * 1000);
  const dayStr = `${localDate.getFullYear()}-${String(localDate.getMonth() + 1).padStart(2, '0')}-${String(localDate.getDate()).padStart(2, '0')}`;
  const aggInherit = await ledger.aggregate({
    prices: pricesInherit,
    accounts: [],
    environments: [],
    now: nowSec + 10,
    customRange: parseCustomTimeRange({ startDate: dayStr, endDate: dayStr }),
  });
  assert.equal(aggInherit.custom?.totals.request_count, 1);
  assert.equal(aggInherit.custom?.unpriced_models, 0);
});

test('UsageStatsManager rejects non-object constructor options and enforces test stateDir isolation', () => {
  assert.throws(
    () => new UsageStatsManager('/tmp/wrong-positional-state-dir'),
    /plain object/i,
    'positional string path must throw instead of silently falling back to live user stateDir',
  );
  assert.throws(
    () => new UsageStatsManager(null),
    /plain object/i,
    'null options must throw TypeError',
  );
  assert.throws(
    () => new UsageStatsManager(['/tmp/bad-array']),
    /plain object/i,
    'array options must throw TypeError',
  );

  const prevIsolation = process.env.GRAVITYBOX_TEST_ISOLATION;
  process.env.GRAVITYBOX_TEST_ISOLATION = '1';
  try {
    assert.throws(
      () => new UsageStatsManager({}),
      /Test isolation violation/i,
      'empty options under GRAVITYBOX_TEST_ISOLATION=1 must block fallback to live user stateDir',
    );
  } finally {
    if (prevIsolation === undefined) delete process.env.GRAVITYBOX_TEST_ISOLATION;
    else process.env.GRAVITYBOX_TEST_ISOLATION = prevIsolation;
  }
});

test('getInsightsReport returns window-scoped environment_breakdown and per-env tokens even when filtered to local', async t => {
  const dir = await makeTmpDir(t, 'gb-insights-env-breakdown-');
  const geminiDir = await makeTmpDir(t, 'gb-insights-env-gem-');
  const mgr = new UsageStatsManager({ stateDir: dir, geminiDir });
  t.after(async () => { await mgr.shutdown(2000); });

  const nowSec = Math.floor(Date.now() / 1000);
  await mgr.ledger.save([
    {
      event_key: createHash('sha256').update('ins-env-local-1').digest('hex'),
      db_file: 'local.db',
      source_id: 'src-local-1',
      model: 'gemini-3-pro',
      input_tokens: 800,
      output_tokens: 200,
      cached_tokens: 0,
      total_tokens: 1000,
      timestamp_seconds: nowSec - 3600,
      account_id: 'acc-1',
      account_email: 'user1@example.invalid',
      account_confidence: 'observed',
      environment_kind: 'local',
      environment_id: 'local',
    },
    {
      event_key: createHash('sha256').update('ins-env-ssh-1').digest('hex'),
      db_file: 'remote.db',
      source_id: 'src-ssh-1',
      model: 'gemini-3-pro',
      input_tokens: 150,
      output_tokens: 100,
      cached_tokens: 0,
      total_tokens: 250,
      timestamp_seconds: nowSec - 1800,
      account_id: 'acc-1',
      account_email: 'user1@example.invalid',
      account_confidence: 'observed',
      environment_kind: 'ssh',
      environment_id: 'ssh:abcdef123456',
      environment_label: 'demo-remote-host',
    },
  ]);

  // Even when scoped to 'local', environment_breakdown keeps full account-level local vs SSH comparison
  const report = await mgr.getInsightsSummary({
    range: '30d',
    accountId: 'acc-1',
    environmentId: 'local',
    locale: 'zh-Hans',
    force: true,
  });
  assert.equal(report.environment_breakdown?.local_tokens, 1000);
  assert.equal(report.environment_breakdown?.ssh_tokens, 250);
  assert.equal(report.environment_breakdown?.local_share_pct, 80);
  assert.equal(report.environment_breakdown?.ssh_share_pct, 20);
  assert.equal(report.environment_breakdown?.has_ssh_data, true);
  assert.equal('by_environment' in (report.environment_breakdown ?? {}), false, 'public breakdown must stay aligned with Usage breakdown schema');

  const localEnv = (report.available_environments ?? []).find(e => e.id === 'local');
  const sshEnv = (report.available_environments ?? []).find(e => e.id === 'ssh:abcdef123456');
  assert.equal(localEnv?.total_tokens, 1000);
  assert.equal(sshEnv?.total_tokens, 250);
});
});
