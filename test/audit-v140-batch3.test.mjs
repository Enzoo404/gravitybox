import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { UsageLedger } from '../dist/usage-ledger.js';
import { parseProtobufDurationSeconds } from '../dist/usage-scanner.js';
import { WeightedSpeedTracker, startOfLocalDayOffset } from '../dist/usage-speed.js';
import {
  RemoteUsageSyncCoordinator,
  buildRemoteEventKey,
  syncRemoteSessionUsage,
} from '../dist/remote-usage-sync.js';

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
