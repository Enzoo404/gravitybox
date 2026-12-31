import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { UsageLedger } from '../dist/usage-ledger.js';
import { UsageStatsManager } from '../dist/usage.js';
import {
  aggregateLedger,
  invalidateAggregateIndexCache,
  isEventIndexCurrent,
  ledgerEventPage,
} from '../dist/usage-aggregate.js';
import { parseLocalDateRange } from '../dist/usage-speed.js';

function shaKey(seed) {
  return createHash('sha256').update(String(seed)).digest('hex');
}

function fmtLocalDay(sec) {
  const d = new Date(sec * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function localCalendarSec(anchor, dayOffset, hour, minute = 0, second = 0) {
  return Math.floor(
    new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() - dayOffset, hour, minute, second, 0).getTime() /
      1000,
  );
}

async function createSandbox(t, prefix = 'gb-usage-perf-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const cleanups = [];
  t.after(async () => {
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      await cleanups[i]();
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return {
    dir,
    defer(fn) {
      cleanups.push(fn);
    },
  };
}

test('Stage1B+2A: customRange 二分切片快路径与全量聚合 100% 数值对账，且 event_index 原生列化与明细分页精确一致', async t => {
  const sandbox = await createSandbox(t, 'gb-perf-bsearch-');
  const dir = sandbox.dir;
  const ledger = new UsageLedger(dir);
  sandbox.defer(() => ledger.close());

  const anchorNoon = new Date(2026, 5, 15, 12, 0, 0, 0);
  const now = Math.floor(anchorNoon.getTime() / 1000);

  const events = [];
  for (let dayOffset = 0; dayOffset < 45; dayOffset++) {
    for (let i = 0; i < 4; i++) {
      const isSsh = i % 2 === 1;
      const isAccB = (dayOffset + i) % 3 === 0;
      const model = i % 2 === 0 ? 'gemini-4-neon' : 'claude-sonnet-4-6';
      const effort = i === 0 ? 'high' : (i === 1 ? 'low' : undefined);
      const input = 1000 * (i + 1);
      const output = 400 * (i + 1);
      const cached = 500 * (i + 1);
      events.push({
        event_key: shaKey(`ev-${dayOffset}-${i}`),
        source_id: `src-${dayOffset}`,
        generation_index: i,
        model,
        ...(effort ? { thinking_effort: effort } : {}),
        input_tokens: input,
        output_tokens: output,
        cached_tokens: cached,
        total_tokens: input + output + cached,
        timestamp_seconds: localCalendarSec(anchorNoon, dayOffset, 6 + i, 2, 3),
        streaming_duration_seconds: 2.0 + i * 0.5,
        ttft_seconds: 0.4,
        account_id: isAccB ? 'acc-b' : 'acc-a',
        account_email: isAccB ? 'b@example.invalid' : 'a@example.invalid',
        account_confidence: 'observed',
        environment_kind: isSsh ? 'ssh' : 'local',
        environment_id: isSsh ? 'ssh:gpu-01' : 'local',
        environment_label: isSsh ? 'gpu-01' : '',
      });
    }
  }

  const prices = {
    'gemini-4-neon': { model: 'gemini-4-neon', input: 2, output: 12, cached: 0.2 },
    'claude-sonnet-4-6': { model: 'claude-sonnet-4-6', input: 3, output: 15, cached: 0.3 },
  };
  await ledger.save(events, { billingPrices: prices });

  const db = new DatabaseSync(ledger.path);
  sandbox.defer(() => db.close());

  const rev = Number(db.prepare('SELECT MAX(seq) AS n FROM event_revisions').get().n);
  assert.equal(isEventIndexCurrent(db, rev), true, 'v3 单表结构应直接就绪');
  const idxCount = Number(db.prepare('SELECT COUNT(*) AS n FROM events WHERE is_superseded = 0').get().n);
  assert.equal(idxCount, events.length, 'events 活跃行数必须与写入事件完全一致');

  const accounts = [
    { id: 'acc-a', email: 'a@example.invalid', name: 'A' },
    { id: 'acc-b', email: 'b@example.invalid', name: 'B' },
  ];
  const ranges = [
    parseLocalDateRange(fmtLocalDay(localCalendarSec(anchorNoon, 10, 12)), fmtLocalDay(localCalendarSec(anchorNoon, 5, 12))),
    parseLocalDateRange(fmtLocalDay(localCalendarSec(anchorNoon, 2, 12)), fmtLocalDay(localCalendarSec(anchorNoon, 2, 12))), // 单日
    parseLocalDateRange(fmtLocalDay(localCalendarSec(anchorNoon, 40, 12)), fmtLocalDay(localCalendarSec(anchorNoon, 20, 12))),
  ];

  // 先预热 baseSummaryCache（不传 customRange）
  invalidateAggregateIndexCache();
  const baseAll = aggregateLedger(db, { prices, accountId: 'all', environmentId: 'all', accounts, now, cacheKey: 'reconcile-db' });
  assert.equal(baseAll.all_time.totals.request_count, events.length);

  for (const customRange of ranges) {
    // 命中 baseSummaryCache -> 走二分快路径
    const fast = aggregateLedger(db, { prices, accountId: 'all', environmentId: 'all', accounts, now, customRange, cacheKey: 'reconcile-db' });
    // 清缓存 -> 走完整单遍路径作为黄金基准
    invalidateAggregateIndexCache();
    const baseline = aggregateLedger(db, { prices, accountId: 'all', environmentId: 'all', accounts, now, customRange, cacheKey: 'reconcile-db' });
    // 再次调用重新预热 baseSummaryCache 给下一轮
    assert.deepEqual(fast.custom, baseline.custom, `customRange ${customRange.startDate}..${customRange.endDate} 二分结果必须与全量基准逐字段一致`);
    assert.deepEqual(fast.custom_daily_trends, baseline.custom_daily_trends);
    assert.deepEqual(fast.custom_hourly ?? [], baseline.custom_hourly ?? []);
    assert.equal(fast.snapshot_id, baseline.snapshot_id);
    assert.deepEqual(fast.historical_amount_receipts, baseline.historical_amount_receipts);

    // 验证 ledgerEventPage (event_index 快路径) 对齐自定义日期 + 思考档搜索 + 账号/环境筛选
    const pageAll = ledgerEventPage(db, {
      snapshot: fast.ledger_snapshot,
      period: 'custom',
      query: '',
      offset: 0,
      limit: 500,
      customRange,
    });
    assert.equal(pageAll.total, fast.custom.totals.request_count, '明细总数必须与聚合 custom 请求数一致');

    const pageHigh = ledgerEventPage(db, {
      snapshot: fast.ledger_snapshot,
      period: 'custom',
      query: 'high',
      offset: 0,
      limit: 500,
      customRange,
    });
    assert.ok(pageHigh.rows.length > 0, 'thinking_effort=high 查询结果不得为空');
    assert.ok(pageHigh.rows.every(r => r.thinking_effort === 'high'));
  }

  // 验证指定账号 + 指定环境下的二分快路径同样 100% 一致
  invalidateAggregateIndexCache();
  aggregateLedger(db, { prices, accountId: 'acc-b', environmentId: 'ssh:gpu-01', accounts, now, cacheKey: 'reconcile-scoped' });
  const scopedRange = ranges[0];
  const fastScoped = aggregateLedger(db, { prices, accountId: 'acc-b', environmentId: 'ssh:gpu-01', accounts, now, customRange: scopedRange, cacheKey: 'reconcile-scoped' });
  invalidateAggregateIndexCache();
  const baseScoped = aggregateLedger(db, { prices, accountId: 'acc-b', environmentId: 'ssh:gpu-01', accounts, now, customRange: scopedRange, cacheKey: 'reconcile-scoped' });
  assert.deepEqual(fastScoped.custom, baseScoped.custom);
  assert.deepEqual(fastScoped.custom_daily_trends, baseScoped.custom_daily_trends);
});

test('Stage2C: prune 安全清理已被 alias 取代的冗余死行后，费率锁、别名映射与全周期聚合 100% 无损一致', async t => {
  const sandbox = await createSandbox(t, 'gb-perf-prune-');
  const dir = sandbox.dir;
  const ledger = new UsageLedger(dir);
  sandbox.defer(() => ledger.close());

  const now = Math.floor(Date.now() / 1000) - 60;
  const legacyKey = shaKey('legacy-dead-row');
  const canonKey = shaKey('canonical-live-row');
  const sharedLegacySig = shaKey('shared-legacy-sig');
  const prices = {
    'gemini-4-carbon': { model: 'gemini-4-carbon', input: 2, output: 10, cached: 0.2 },
  };

  // 先写入旧键（带初始费率锁）
  await ledger.save(
    [
      {
        event_key: legacyKey,
        legacy_event_key: sharedLegacySig,
        db_file: 'conv-1.db',
        model: 'gemini-4-carbon',
        input_tokens: 1_000_000,
        output_tokens: 500_000,
        cached_tokens: 0,
        total_tokens: 1_500_000,
        timestamp_seconds: now - 300,
        source_observed_at: 1000,
      },
    ],
    { billingPrices: prices }
  );

  // 再以新 source_id/event_key 写入同一事件，产生 event_aliases(legacyKey -> canonKey)
  await ledger.save(
    [
      {
        event_key: canonKey,
        source_id: 'new-src-1',
        legacy_event_key: sharedLegacySig,
        db_file: 'conv-1.db',
        model: 'gemini-4-carbon',
        input_tokens: 1_000_000,
        output_tokens: 500_000,
        cached_tokens: 0,
        total_tokens: 1_500_000,
        timestamp_seconds: now - 300,
        source_observed_at: 2000,
      },
    ],
    { billingPrices: prices }
  );

  const beforeAgg = await ledger.aggregate({ prices, accountId: 'all', accounts: [], now });
  assert.equal(beforeAgg.all_time.totals.request_count, 1);
  assert.equal(beforeAgg.all_time.totals.total_tokens, 1_500_000);
  assert.equal(beforeAgg.all_time.estimated_usd, 7);

  // 清空 snapshot_pins 模拟无活跃历史快照，执行 prune
  const dbCheck = new DatabaseSync(ledger.path);
  dbCheck.exec('DELETE FROM snapshot_pins');
  const rawEventsBefore = Number(dbCheck.prepare('SELECT COUNT(*) AS n FROM events').get().n);
  assert.equal(rawEventsBefore, 2, 'prune 前 events 表包含 1 条活跃行 + 1 条已被 alias 淘汰的死行');
  dbCheck.close();

  await ledger.prune();

  const dbAfter = new DatabaseSync(ledger.path, { readOnly: true });
  const rawEventsAfter = Number(dbAfter.prepare('SELECT COUNT(*) AS n FROM events').get().n);
  const aliasStillExists = Boolean(dbAfter.prepare('SELECT 1 AS ok FROM event_aliases WHERE legacy_key=? AND event_key=?').get(legacyKey, canonKey)?.ok);
  const canonLockStillExists = Boolean(dbAfter.prepare('SELECT 1 AS ok FROM rate_locks WHERE event_key=?').get(canonKey)?.ok);
  dbAfter.close();

  assert.equal(rawEventsAfter, 1, 'prune 必须安全清理已被 alias 淘汰的旧 events 死行');
  assert.equal(aliasStillExists, true, 'prune 绝不可删除 event_aliases 映射');
  assert.equal(canonLockStillExists, true, '规范键上的历史 rate_locks 必须完好保留');

  const afterAgg = await ledger.aggregate({ prices: {}, accountId: 'all', accounts: [], now });
  assert.equal(afterAgg.all_time.totals.request_count, beforeAgg.all_time.totals.request_count);
  assert.equal(afterAgg.all_time.totals.total_tokens, beforeAgg.all_time.totals.total_tokens);
  assert.equal(afterAgg.all_time.estimated_usd, beforeAgg.all_time.estimated_usd);
});

test('Stage1A+1B+2B: largeLedger 归档不重复写库、Worker 重启免重导 rate-locks、fileCache 瘦身为轻量指纹且多区间并发零串行阻塞', async t => {
  const sandbox = await createSandbox(t, 'gb-perf-mgr-');
  const dir = sandbox.dir;
  const stateDir = join(dir, 'state');
  const geminiDir = join(dir, 'gemini');
  await mkdir(stateDir, { recursive: true });
  await mkdir(join(geminiDir, 'antigravity', 'conversations'), { recursive: true });

  const anchorNoon = new Date(2026, 5, 15, 12, 0, 0, 0);
  const archivedEvent = {
    event_key: shaKey('arch-ev-1'),
    source_id: 'arch-src-1',
    model: 'gemini-4-neon',
    input_tokens: 500_000,
    output_tokens: 100_000,
    cached_tokens: 0,
    total_tokens: 600_000,
    timestamp_seconds: localCalendarSec(anchorNoon, 3, 12),
  };
  await writeFile(
    join(stateDir, 'usage-archived-events.json'),
    JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      databases: {
        'antigravity/old-archived.db': {
          archivedAt: '2026-10-01T00:00:00.000Z',
          generationsScanned: 1,
          skippedLargeRecords: 0,
          events: [archivedEvent],
        },
      },
    })
  );

  // 预写一份合法的 usage-rate-locks.json，验证 Worker 重启后通过 ledger_meta 跳过重复导入
  const preLockKey = shaKey('pre-lock-1');
  await writeFile(
    join(stateDir, 'usage-rate-locks.json'),
    JSON.stringify({
      version: 1,
      profiles: [{ model: 'gemini-4-neon', input: 2, output: 12, cached: 0.2 }],
      entries: { [preLockKey]: { usd: 1.5, p: 0 } },
    })
  );

  const mgr = new UsageStatsManager({ stateDir, geminiDir });
  const persistCachePath = join(dir, 'persist-file-cache.json');
  mgr.persistCachePath = persistCachePath;
  sandbox.defer(() => mgr.shutdown());

  // 切入 largeLedger 模式并记录 ledger.save 调用次数
  mgr.largeLedger = true;
  mgr.largeLedgerBaselinePresent = true;
  let saveCalls = 0;
  const origSave = mgr.ledger.save.bind(mgr.ledger);
  mgr.ledger.save = async (...args) => {
    saveCalls++;
    return origSave(...args);
  };

  // 第一次扫描：归档事件安全入库一次
  const s1 = await mgr.getUsageSummary(false);
  assert.equal(s1.all_time.totals.total_tokens, 600_000);
  const savesAfterFirst = saveCalls;
  assert.equal(savesAfterFirst, 1, '首次扫描应将归档事件写入一次总账');

  // 模拟超过 30s 扫描复用窗口：强制过期 lastLargeLedgerScanAtMs，但归档文件未变
  mgr.lastLargeLedgerScanAtMs = 0;
  mgr.cachedSummariesByAccount.clear();

  const d1 = fmtLocalDay(localCalendarSec(anchorNoon, 4, 12));
  const d2 = fmtLocalDay(localCalendarSec(anchorNoon, 2, 12));
  const d3 = fmtLocalDay(localCalendarSec(anchorNoon, 1, 12));

  // 并发查询 3 个不同的自定义日期范围
  const [rA, rB, rC] = await Promise.all([
    mgr.getUsageSummary(false, 'all', 'all', parseLocalDateRange(d1, d2)),
    mgr.getUsageSummary(false, 'all', 'all', parseLocalDateRange(d2, d3)),
    mgr.getUsageSummary(false, 'all', 'all', parseLocalDateRange(d1, d3)),
  ]);

  assert.equal(saveCalls, savesAfterFirst, '再次扫描切换自定义日期时绝不可重复把归档事件写入 SQLite');
  assert.equal(rA.custom.totals.total_tokens, 600_000);
  assert.equal(rB.custom.totals.total_tokens, 0);
  assert.equal(rC.custom.totals.total_tokens, 600_000);

  // 验证 Worker 重启后 imported_rates_stamp 已落盘至 ledger_meta
  await mgr.ledger.recycleWorker();
  const dbMeta = new DatabaseSync(mgr.ledger.path, { readOnly: true });
  const stampRow = dbMeta.prepare("SELECT value FROM ledger_meta WHERE key='imported_rates_stamp'").get();
  dbMeta.close();
  assert.ok(stampRow && typeof stampRow.value === 'string' && stampRow.value.length > 0, 'imported_rates_stamp 应持久化到 ledger_meta');

  // 验证关闭并重启 Worker 后仍能正常聚合且不报错
  const afterRestart = await mgr.getUsageSummary(false, 'all', 'all', parseLocalDateRange(d1, d2));
  assert.equal(afterRestart.custom.totals.total_tokens, 600_000);
});

test('Stage2B: largeLedger 下 fileCache 瘦身为轻量指纹壳且重启后仍 100% 命中 cacheHit', async t => {
  const sandbox = await createSandbox(t, 'gb-perf-fc-');
  const dir = sandbox.dir;
  const stateDir = join(dir, 'state');
  const geminiDir = join(dir, 'gemini');
  const convDir = join(geminiDir, 'antigravity', 'conversations');
  await mkdir(stateDir, { recursive: true });
  await mkdir(convDir, { recursive: true });

  // 构造一个最小合法会话 .db（含 1 条有效 gen_metadata）
  const dbPath = join(convDir, 'conv-compact-test.db');
  const now = Math.floor(Date.now() / 1000) - 60;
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
  const usageBuf = Buffer.concat([encodeVF(2, 1200), encodeVF(3, 300), encodeVF(5, 500)]);
  const timingBuf = encodeLD(4, encodeVF(1, now));
  const wrapped = Buffer.concat([
    encodeLD(19, Buffer.from('gemini-4-neon')),
    encodeLD(4, usageBuf),
    encodeLD(9, timingBuf),
  ]);
  const genBlob = encodeLD(1, wrapped);
  const sdb = new DatabaseSync(dbPath);
  sdb.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, metadata BLOB);');
  sdb.prepare('INSERT INTO gen_metadata VALUES(0, ?)').run(genBlob);
  sdb.close();

  const persistCachePath = join(dir, 'persist-cache.json');
  const mgr1 = new UsageStatsManager({ stateDir, geminiDir });
  mgr1.persistCachePath = persistCachePath;
  mgr1.largeLedger = true;
  sandbox.defer(() => mgr1.shutdown());

  const s1 = await mgr1.getUsageSummary(true);
  assert.equal(s1.all_time.totals.total_tokens, 2000);
  await mgr1.shutdown();

  const persisted = JSON.parse(await readFile(persistCachePath, 'utf8'));
  const entry = persisted?.entries?.[dbPath];
  assert.ok(entry, '持久化 fileCache 应保留该 DB 的指纹条目');
  assert.equal(entry.ledgerFlushed, true, 'largeLedger 落盘后条目应标记为 ledgerFlushed');
  assert.equal(entry.events.length, 0, '瘦身后不应在 fileCache 中重复保存冗长 events 数组');
  assert.ok(typeof entry.sourceId === 'string' && entry.sourceId.length > 0, '瘦身指纹必须保留 sourceId');

  // 重启新的 UsageStatsManager 实例加载瘦身后的 fileCache：验证命中 cacheHit 且零重新解析
  const mgr2 = new UsageStatsManager({ stateDir, geminiDir });
  mgr2.persistCachePath = persistCachePath;
  mgr2.largeLedger = true;
  mgr2.largeLedgerBaselinePresent = true;
  sandbox.defer(() => mgr2.shutdown());

  let hitCount = 0;
  const origScan = mgr2.scanDatabaseEvents.bind(mgr2);
  mgr2.scanDatabaseEvents = async (...args) => {
    const res = await origScan(...args);
    if (res.cacheHit) hitCount++;
    return res;
  };
  const s2 = await mgr2.getUsageSummary(false);
  assert.equal(hitCount, 1, '重启加载瘦身后的轻量指纹缓存必须 100% 命中 cacheHit');
  assert.equal(s2.all_time.totals.total_tokens, 2000, '瘦身命中后 SQLite 总账统计结果必须完全一致');
});

test('1.3.1 效率优化: 裁剪 supported_mime_types、IPC 投影瘦身与 CdpHudBridge 按需调度', async () => {
  const { normalizeCloudModels, normalizeLiveModels } = await import('../dist/quota.js');
  const { normalizedModelFromStored, localizeStoredQuotaForIpc } = await import('../dist/account-quota.js');
  const { projectDatabaseDiagnostics, projectUsagePeriodSummary } = await import('../dist/ipc-projections.js');
  const { CdpHudBridge } = await import('../dist/hud/hud-bridge.js');

  // 1) supported_mime_types 裁剪且保留 supports_images
  const mimeMap = { 'image/png': true, 'image/jpeg': true, 'application/pdf': true };
  const cloudModels = normalizeCloudModels({
    models: {
      'gemini-3-pro': {
        displayName: 'Gemini 3 Pro',
        supportsImages: true,
        supportsThinking: true,
        supportedMimeTypes: mimeMap,
        quotaInfo: { remainingFraction: 0.8 },
      },
    },
  }, 1700000000);
  assert.equal(cloudModels.length, 1);
  assert.equal(cloudModels[0].supports_images, true);
  assert.equal('supported_mime_types' in cloudModels[0], false);

  const liveModels = normalizeLiveModels([
    {
      modelId: 'gemini-3-pro',
      label: 'Gemini 3 Pro',
      supportsImages: true,
      supportedMimeTypes: mimeMap,
      quotaInfo: { remainingFraction: 0.75 },
    },
  ], 1700000000);
  assert.equal(liveModels.length, 1);
  assert.equal(liveModels[0].supports_images, true);
  assert.equal('supported_mime_types' in liveModels[0], false);

  const normalizedStored = normalizedModelFromStored({ ...liveModels[0], supported_mime_types: mimeMap }, 'live', []);
  assert.equal(normalizedStored.supports_images, true);
  assert.equal('supported_mime_types' in normalizedStored, false);

  const ipcQuota = localizeStoredQuotaForIpc({
    models: [{ ...liveModels[0], supported_mime_types: mimeMap }],
    last_updated: 1700000000,
    is_forbidden: false,
  });
  assert.equal(ipcQuota.models.length, 1);
  assert.equal(ipcQuota.models[0].supports_images, true);
  assert.equal('supported_mime_types' in ipcQuota.models[0], false, '历史 accounts.json 残留的 supported_mime_types 在 IPC 投影时也必须剥离');

  // 2) projectDatabaseDiagnostics 与 projectUsagePeriodSummary 瘦身
  const manyDiags = [
    ...Array.from({ length: 120 }, (_, i) => ({ id: `ok-${i}`, state: 'read', category: 'ok', lastSuccessAt: 1700000000 })),
    ...Array.from({ length: 60 }, (_, i) => ({ id: `err-${i}`, state: 'failed', category: 'corrupt' })),
  ];
  const projectedDiags = projectDatabaseDiagnostics(manyDiags);
  assert.equal(projectedDiags.length, 50, '非健康诊断应保留且封顶 50 条');
  assert.equal(projectedDiags.every(d => d.state === 'failed'), true, '健康 state=read 诊断必须被过滤');

  const emptyPeriod = {
    totals: { input_tokens: 0, output_tokens: 0, cached_tokens: 0, cache_write_tokens: 0, total_tokens: 0, request_count: 0 },
    estimated_usd: 0,
    by_model: [],
    by_model_effort: [],
  };
  const fakeSummary = {
    snapshot_id: 'snap-1',
    today: emptyPeriod,
    last_7_days: emptyPeriod,
    last_30_days: emptyPeriod,
    all_time: emptyPeriod,
    daily_trends: [],
    today_hourly: [],
    databases_scanned: 120,
    databases_discovered: 180,
    failed_databases_count: 60,
    skipped_large_records: 0,
    scan_scope_description: 'test',
    last_scanned_at: 1700000000,
    availability: 'partial',
    database_diagnostics: manyDiags,
    ledger_snapshot: { revision: 9, rateRevision: 2, liveFiles: ['a.db', 'b.db'] },
  };
  const envSnap = {
    environments: [{ environmentId: 'local', kind: 'local', hostLabel: '本机', lifecycleState: 'online' }],
    environmentsRevision: 3,
    remoteSyncRevision: 1,
    focusedEnvironmentId: 'local',
  };
  const projected = projectUsagePeriodSummary(fakeSummary, 'today', {
    includeAllPeriods: true,
    environmentsSnapshot: envSnap,
  });
  assert.equal('ledger_snapshot' in projected.summary, false, 'IPC 投影不得泄露 ledger_snapshot');
  assert.equal('environments' in projected.summary, false, 'summary 内不得重复拷贝 environments');
  assert.equal(Array.isArray(projected.environments), true, '顶层 environments 必须保留');
  assert.equal(projected.summary.databaseDiagnostics.length, 50);
  assert.equal(projected.summary.database_diagnostics.length, 50);
  assert.equal('ledger_snapshot' in projected.periods.all.summary, false);

  // 3) CdpHudBridge 按需调度：无分栏 0 唤醒，附着后激活，卸载后停表
  const bridge = new CdpHudBridge({ pollIntervalMs: 250 });
  try {
    assert.equal(bridge.isPollTimerScheduled(), false, '无活跃分栏时不应挂起后台定时器');
    const mockCdp = { send: async () => ({}) };
    await bridge.attachToTarget('t1', mockCdp, () => 1, 'GRAVITYBOX-hud-v1', { sourceKind: 'local' });
    assert.equal(bridge.isPollTimerScheduled(), false, '仅附着窗口尚无会话分栏时仍不应挂起轮询');

    bridge.handleRawBindingPayload('t1', JSON.stringify({
      type: 'SESSION_ATTACHED',
      cascadeId: 'c1',
      paneSlotId: 'slot1',
      conversationId: 'conv-1',
      sessionRevision: 1,
      isStreaming: false,
    }));
    assert.equal(bridge.isPollTimerScheduled(), true, '会话分栏注册后应启动按需轮询定时器');

    bridge.handleRawBindingPayload('t1', JSON.stringify({
      type: 'SESSION_DETACHED',
      cascadeId: 'c1',
      paneSlotId: 'slot1',
      conversationId: 'conv-1',
      sessionRevision: 1,
    }));
    assert.equal(bridge.isPollTimerScheduled(), false, '最后一个分栏卸载后应立即停掉定时器');
  } finally {
    bridge.dispose();
  }
});

test('Phase 2 用量与计费降耗契约：loadRawPricingTable 零缓存雪崩、Claude cacheWrite SQL 下推与增量锁/水位直返', async t => {
  const { loadRawPricingTable, invalidateRawPricingTableCache } = await import('../dist/usage-pricing.js');
  const { getModelMappingEpoch, resetAndRegisterRemoteModelMetadata } = await import('../dist/model-catalog.js');
  const { UsageLedger } = await import('../dist/usage-ledger.js');
  const { DEFAULT_API_PRICES } = await import('../dist/pricing.js');

  const sandbox = await createSandbox(t, 'gb-perf-p2-');
  const dir = sandbox.dir;
  const stateDir = join(dir, 'state');
  await mkdir(stateDir, { recursive: true });
  sandbox.defer(() => {
    invalidateRawPricingTableCache();
    resetAndRegisterRemoteModelMetadata({});
  });

  // 1. loadRawPricingTable 含 remote aliases/models 时，重复读取不得触发 modelMappingEpoch 递增（防 30s 缓存雪崩）
  const remotePath = join(stateDir, 'remote_pricing.json');
  const customPath = join(stateDir, 'api_pricing.json');
  await writeFile(
    remotePath,
    JSON.stringify({
      feedVersion: '2099-01-01-r1',
      feedUpdatedAt: '2099-01-01T00:00:00Z',
      aliases: { 'remote-test-alias': 'claude-sonnet-4-6' },
      models: { 'claude-sonnet-4-6': { displayName: 'Claude Sonnet 4.6', capacityTokens: 200000 } },
      prices: {
        'claude-sonnet-4-6': { model: 'claude-sonnet-4-6', input: 3, output: 15, cached: 0.3, cacheWrite: 3.75 },
      },
    })
  );
  const firstLoad = await loadRawPricingTable(remotePath, customPath);
  const epochAfterFirst = getModelMappingEpoch();
  const secondLoad = await loadRawPricingTable(remotePath, customPath);
  const thirdLoad = await loadRawPricingTable(remotePath, customPath);
  assert.equal(getModelMappingEpoch(), epochAfterFirst, '重复 loadRawPricingTable 不得递增 modelMappingEpoch');
  assert.equal(secondLoad.pricingDigest, firstLoad.pricingDigest, '缓存命中应复用一致 pricingDigest');
  assert.equal(thirdLoad.pricingDigest, firstLoad.pricingDigest);

  // 2. ledger.save() 直接返回增量 writtenLocks 与 ledgerState；ledgerState({ includeReceipts: false }) 跳过 receipts 序列化
  const ledger = new UsageLedger(stateDir);
  sandbox.defer(() => ledger.close());
  const nowSec = Math.floor(Date.now() / 1000) - 600;
  const cwEvent = {
    event_key: shaKey('claude-cw-pushdown-1'),
    source_id: 'src-cw-1',
    db_file: 'conv-cw.db',
    model: 'claude-sonnet-4-6',
    timestamp_seconds: nowSec,
    input_tokens: 100_000,
    output_tokens: 20_000,
    cached_tokens: 50_000,
    cache_write_tokens: 40_000,
    total_tokens: 210_000,
  };
  const saveRes = await ledger.save([cwEvent], {
    billingPrices: firstLoad.billingPrices,
    localSourceReceipts: [
      {
        source_id: 'src-cw-1',
        mtime_ms: 1000,
        size: 1024,
        wal_mtime_ms: 0,
        wal_size: 0,
        projection_version: 2,
        committed_at: nowSec,
      },
    ],
  });
  assert.equal(saveRes.locksWritten, 1);
  assert.ok(saveRes.writtenLocks && saveRes.writtenLocks[cwEvent.event_key], 'save 应直接返回增量 writtenLocks');
  assert.ok(saveRes.ledgerState && saveRes.ledgerState.eventsCount === 1, 'save 应直接返回最新 ledgerState 水位');

  const liteState = await ledger.ledgerState({ includeReceipts: false });
  assert.equal(liteState.eventsCount, 1);
  assert.deepEqual(liteState.localSourceReceipts, {}, 'includeReceipts=false 不得全表读回 localSourceReceipts');
  const fullState = await ledger.ledgerState();
  assert.ok(fullState.localSourceReceipts['src-cw-1'], '默认 ledgerState 保持返回 localSourceReceipts');

  // 3. 验证 Claude cache_write_tokens > 0 锁定后自定义区间聚合精确一致（恢复 SQL 下推）
  const dayStr = fmtLocalDay(nowSec);
  const customRange = parseLocalDateRange(dayStr, dayStr);
  const agg = await ledger.aggregate({
    prices: firstLoad.billingPrices ?? DEFAULT_API_PRICES,
    accounts: [],
    now: Math.floor(Date.now() / 1000),
    customRange,
  });
  // expected USD = (100k*3 + 20k*15 + 50k*0.3 + 40k*3.75) / 1e6 = (300000 + 300000 + 15000 + 150000)/1e6 = 0.765
  assert.equal(agg.custom?.totals.total_tokens, 210_000);
  assert.equal(agg.custom?.totals.cache_write_tokens, 40_000);
  assert.ok(Math.abs((agg.custom?.estimated_usd ?? 0) - 0.765) < 1e-6, `Claude cacheWrite 费用应精确为 0.765，实得 ${agg.custom?.estimated_usd}`);
});

test('Phase 3 洞察与年度报告性能契约：大账本跳过 ledger.aggregate()、_scope_rollup 剥离与 5 分钟水位扫后缓存复用', async t => {
  const { UsageStatsManager } = await import('../dist/usage.js');
  const { DEFAULT_API_PRICES } = await import('../dist/pricing.js');

  const sandbox = await createSandbox(t, 'gb-perf-p3-');
  const stateDir = join(sandbox.dir, 'state');
  const homeDir = join(sandbox.dir, 'home');
  await mkdir(stateDir, { recursive: true });
  await mkdir(join(homeDir, '.gemini', 'antigravity', 'conversations'), { recursive: true });

  const mgr = new UsageStatsManager({
    stateDir,
    geminiDir: join(homeDir, '.gemini'),
    cacheDir: join(sandbox.dir, 'cache'),
  });
  sandbox.defer(() => mgr.shutdown(1000));
  mgr.setKnownAccounts([{ id: 'acc-p3', email: 'dev@example.com', name: 'Dev' }]);

  const nowSec = Math.floor(Date.now() / 1000) - 300;
  await mgr.ledger.save(
    [
      {
        event_key: shaKey('p3-ins-ev-1'),
        source_id: 'src-p3-1',
        db_file: 'conv-p3-1.db',
        trajectory_id: 'traj-p3-1',
        model: 'claude-sonnet-4-6',
        account_id: 'acc-p3',
        account_email: 'dev@example.com',
        account_confidence: 'observed',
        environment_kind: 'local',
        environment_id: 'local',
        timestamp_seconds: nowSec,
        input_tokens: 10_000,
        output_tokens: 2_000,
        cached_tokens: 30_000,
        cache_write_tokens: 5_000,
        total_tokens: 47_000,
      },
      {
        event_key: shaKey('p3-ins-ev-2'),
        source_id: 'src-p3-2',
        db_file: 'conv-p3-2.db',
        trajectory_id: 'traj-p3-2',
        model: 'gemini-3-pro',
        account_id: 'acc-p3',
        account_email: 'dev@example.com',
        account_confidence: 'observed',
        environment_kind: 'ssh',
        environment_id: 'ssh:prod-box',
        environment_label: 'prod-box',
        timestamp_seconds: nowSec + 60,
        input_tokens: 8_000,
        output_tokens: 1_500,
        cached_tokens: 12_000,
        cache_write_tokens: 0,
        total_tokens: 21_500,
      },
    ],
    { billingPrices: DEFAULT_API_PRICES },
  );

  // 模拟大账本模式，并监控 ledger.aggregate 与 queryInsights/queryAnnualReport 调用次数
  await mgr.loadUsageLedger();
  mgr.largeLedger = true;
  mgr.largeLedgerBaselinePresent = true;

  let aggregateCalls = 0;
  let queryInsightsCalls = 0;
  let queryAnnualCalls = 0;
  const origAgg = mgr.ledger.aggregate.bind(mgr.ledger);
  const origIns = mgr.ledger.queryInsights.bind(mgr.ledger);
  const origAnn = mgr.ledger.queryAnnualReport.bind(mgr.ledger);
  mgr.ledger.aggregate = async (...args) => {
    aggregateCalls += 1;
    return origAgg(...args);
  };
  mgr.ledger.queryInsights = async (...args) => {
    queryInsightsCalls += 1;
    return origIns(...args);
  };
  mgr.ledger.queryAnnualReport = async (...args) => {
    queryAnnualCalls += 1;
    return origAnn(...args);
  };

  // 1) 强制刷新与常规查询大账本洞察和年度报告均不得调用 ledger.aggregate()
  const ins1 = await mgr.getInsightsSummary({ range: '90d', locale: 'en', force: true });
  const ann1 = await mgr.getAnnualReport({ year: 'all_time', locale: 'en', force: true });
  assert.equal(aggregateCalls, 0, '大账本洞察与年度强制刷新不得白跑 ledger.aggregate()');
  assert.equal('_scope_rollup' in ins1, false, '公开洞察报告必须剥离内部 _scope_rollup');
  assert.equal('_scope_rollup' in ann1, false, '公开年度报告必须剥离内部 _scope_rollup');
  assert.ok(ins1.available_accounts?.some(a => a.id === 'acc-p3' && a.request_count === 2), '应从 _scope_rollup 精确构建 available_accounts');
  assert.ok(ins1.available_environments?.some(e => e.id === 'ssh:prod-box' && e.request_count === 1), '应从 _scope_rollup 精确构建 SSH available_environments');
  assert.ok(ann1.available_accounts?.some(a => a.id === 'acc-p3' && a.request_count === 2));

  // 2) 非强制预热写入 5 分钟水位化缓存后，即使超过 30s 本地扫盘窗口且无新事件，扫后复核应直接命中缓存（0 次额外 Worker SQLite 查询）
  const insCached1 = await mgr.getInsightsSummary({ range: '90d', locale: 'en', force: false });
  const annCached1 = await mgr.getAnnualReport({ year: 'all_time', locale: 'en', force: false });
  assert.equal(insCached1.meta.total_requests, 2);
  assert.equal(annCached1.totals.total_requests, 2);
  const insCallsAfterWarm = queryInsightsCalls;
  const annCallsAfterWarm = queryAnnualCalls;

  // 模拟静置 45 秒（超过 30s 扫盘窗口，但仍在 5 分钟水位化缓存 TTL 内）
  mgr.lastLargeLedgerScanAtMs = Date.now() - 45_000;
  for (const entry of mgr.insightsReportCache.values()) {
    entry.cachedWallMs -= 45_000;
  }
  for (const entry of mgr.annualReportCache.values()) {
    entry.cachedWallMs -= 45_000;
  }
  const insReused = await mgr.getInsightsSummary({ range: '90d', locale: 'en', force: false });
  const annReused = await mgr.getAnnualReport({ year: 'all_time', locale: 'en', force: false });
  assert.equal(aggregateCalls, 0, '扫后复用阶段同样不得触发 ledger.aggregate()');
  assert.equal(queryInsightsCalls, insCallsAfterWarm, '账本水位未变时应直接命中 5 分钟水位化洞察缓存');
  assert.equal(queryAnnualCalls, annCallsAfterWarm, '账本水位未变时应直接命中 5 分钟水位化年度缓存');
  assert.equal(insReused.meta.total_requests, 2);
  assert.equal(annReused.totals.total_requests, 2);
});

test('T3: computeSummaryDiskFingerprint detects equal-size same-mtime SQLite/WAL overwrites via content sampling', async t => {
  const { utimes } = await import('node:fs/promises');
  const { computeSummaryDiskFingerprint } = await import('../dist/usage/summary-disk-fingerprint.js');
  const sandbox = await createSandbox(t, 'gb-t3-fp-');
  const ledgerPath = join(sandbox.dir, 'usage-ledger-v2.sqlite');
  const walPath = `${ledgerPath}-wal`;
  const archivedPath = join(sandbox.dir, 'usage-archived-events.json');
  const rateLocksPath = join(sandbox.dir, 'usage-rate-locks.json');

  // Simulate two equal-size writes inside the same Windows 15.625ms NTFS mtime tick
  const buf1 = Buffer.alloc(256, 0x11);
  buf1.writeUInt32BE(1, 24); // SQLite file_change_counter = 1
  const buf2 = Buffer.alloc(256, 0x11);
  buf2.writeUInt32BE(2, 24); // SQLite file_change_counter = 2
  const fixedTime = new Date('2026-06-15T12:00:00.000Z');
  await writeFile(ledgerPath, buf1);
  await utimes(ledgerPath, fixedTime, fixedTime);
  await writeFile(walPath, Buffer.alloc(128, 0xaa));
  await utimes(walPath, fixedTime, fixedTime);

  const mockHost = {
    ledger: { path: ledgerPath },
    archivedEventsPath: archivedPath,
    rateLocksPath,
    calendarKey: () => '2026-06-15',
    remoteSyncRevision: 0,
    getPricingRevision: () => '1',
    rateLocksRevision: 0,
    onlineRemoteEnvSig: '',
    discoveryErrors: [],
    archivedUnavailable: false,
    knownAccounts: [],
    discoveredStats: new Map(),
  };

  const fp1 = await computeSummaryDiskFingerprint(mockHost, [], 1);
  await writeFile(ledgerPath, buf2);
  await utimes(ledgerPath, fixedTime, fixedTime);
  const fp2 = await computeSummaryDiskFingerprint(mockHost, [], 1);
  assert.notEqual(fp1, fp2, 'SQLite header change_counter mutation with identical size & mtime must invalidate fingerprint');

  // Equal-size same-mtime WAL tail mutation must also invalidate fingerprint
  const wal2 = Buffer.alloc(128, 0xaa);
  wal2[120] = 0xbb;
  await writeFile(walPath, wal2);
  await utimes(walPath, fixedTime, fixedTime);
  const fp3 = await computeSummaryDiskFingerprint(mockHost, [], 1);
  assert.notEqual(fp2, fp3, 'WAL frame tail mutation with identical size & mtime must invalidate fingerprint');
});

test('PR9 (P2/P3/P4/P6/P10): 标准 4/5 周期 SQL 下推逐字段对账、会话元组预筛选/匿名回退及原子 seq 写入', async t => {
  const sandbox = await createSandbox(t, 'gb-perf-pr9-');
  const dir = sandbox.dir;
  const ledger = new UsageLedger(dir);
  sandbox.defer(() => ledger.close());

  const anchorNoon = new Date(2026, 6, 15, 12, 0, 0, 0);
  const now = Math.floor(anchorNoon.getTime() / 1000);
  const prevYearSec = Math.floor(new Date(anchorNoon.getFullYear() - 1, 5, 15, 10, 30, 0, 0).getTime() / 1000);

  const prices = {
    'gemini-4-neon': { model: 'gemini-4-neon', input: 2, output: 12, cached: 0.2, cacheWrite: 2.5 },
    'claude-sonnet-4-6': { model: 'claude-sonnet-4-6', input: 3, output: 15, cached: 0.3, cacheWrite: 3.75 },
  };
  const convUuidA = '11111111-2222-4333-8444-555555555555';
  const convUuidB = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const events = [
    // 今日本地带 cache_write
    {
      event_key: shaKey('pr9-today-local'),
      source_id: 'src-pr9-1',
      generation_index: 0,
      db_file: `${convUuidA}.db`,
      trajectory_id: 'traj-pr9-a',
      model: 'gemini-4-neon',
      thinking_effort: 'high',
      input_tokens: 2000,
      output_tokens: 600,
      cached_tokens: 400,
      cache_write_tokens: 300,
      total_tokens: 3300,
      timestamp_seconds: localCalendarSec(anchorNoon, 0, 8, 2, 0),
      streaming_duration_seconds: 3.0,
      account_id: 'acc-a',
      account_email: 'a@example.invalid',
      account_confidence: 'observed',
      environment_kind: 'local',
      environment_id: 'local',
    },
    // 3 天前 SSH 同会话不同账号
    {
      event_key: shaKey('pr9-3d-ssh'),
      source_id: 'src-pr9-2',
      generation_index: 1,
      db_file: `${convUuidB}.db`,
      trajectory_id: 'traj-pr9-b',
      model: 'claude-sonnet-4-6',
      thinking_effort: 'low',
      input_tokens: 1500,
      output_tokens: 500,
      cached_tokens: 200,
      cache_write_tokens: 0,
      total_tokens: 2200,
      timestamp_seconds: localCalendarSec(anchorNoon, 3, 8, 0, 0),
      streaming_duration_seconds: 2.5,
      account_id: 'acc-b',
      account_email: 'b@example.invalid',
      account_confidence: 'observed',
      environment_kind: 'ssh',
      environment_id: 'ssh:gpu-pr9',
      environment_label: 'gpu-pr9',
    },
    // 跨年历史（用于验证整数年份分段与去年摘要）
    {
      event_key: shaKey('pr9-prev-year'),
      source_id: 'src-pr9-3',
      generation_index: 0,
      db_file: `${convUuidA}.db`,
      trajectory_id: 'traj-pr9-a',
      model: 'gemini-4-neon',
      input_tokens: 4000,
      output_tokens: 1000,
      cached_tokens: 1000,
      total_tokens: 6000,
      timestamp_seconds: prevYearSec,
      streaming_duration_seconds: 4.0,
      account_id: 'acc-a',
      account_email: 'a@example.invalid',
      account_confidence: 'observed',
      environment_kind: 'local',
      environment_id: 'local',
    },
    // 未知时间戳 + 未归属账号
    {
      event_key: shaKey('pr9-unknown-ts'),
      source_id: 'src-pr9-4',
      generation_index: 0,
      db_file: `${convUuidB}.db`,
      model: 'gemini-4-neon',
      input_tokens: 500,
      output_tokens: 100,
      cached_tokens: 0,
      total_tokens: 600,
      timestamp_seconds: 0,
      environment_kind: 'local',
      environment_id: 'local',
    },
  ];
  await ledger.save(events, { billingPrices: prices });

  // P10: 验证单条原子 upsert 直接写入 created_seq/updated_seq，且二次更新保留 created_seq 并推进 updated_seq
  const dbCheck = new DatabaseSync(ledger.path);
  sandbox.defer(() => dbCheck.close());
  const firstRowSeq = dbCheck.prepare('SELECT created_seq, updated_seq FROM events WHERE event_key=?').get(events[0].event_key);
  assert.ok(Number(firstRowSeq.created_seq) > 0, '初次保存应直接写入正 created_seq');
  assert.equal(firstRowSeq.created_seq, firstRowSeq.updated_seq);
  await ledger.save([{ ...events[0], output_tokens: 650, total_tokens: 3350, source_observed_at: Date.now() }], { billingPrices: prices });
  const updatedRowSeq = dbCheck.prepare('SELECT created_seq, updated_seq FROM events WHERE event_key=?').get(events[0].event_key);
  assert.equal(updatedRowSeq.created_seq, firstRowSeq.created_seq, '更新事件时 created_seq 不可漂移');
  assert.ok(Number(updatedRowSeq.updated_seq) > Number(firstRowSeq.updated_seq), '更新事件时 updated_seq 必须推进');

  const accounts = [
    { id: 'acc-a', email: 'a@example.invalid', name: 'A' },
    { id: 'acc-b', email: 'b@example.invalid', name: 'B' },
  ];
  const exactCustom = {
    startDate: fmtLocalDay(localCalendarSec(anchorNoon, 4, 12)),
    endDate: fmtLocalDay(localCalendarSec(anchorNoon, 0, 12)),
    startSec: localCalendarSec(anchorNoon, 3, 7, 0, 0),
    endExclusiveSec: localCalendarSec(anchorNoon, 0, 9, 0, 0),
    isSingleDay: false,
    dayCount: 4,
    isExactTimestamp: true,
    useHourly: false,
  };

  // 先跑一次全量（强制删除 rates_reconciled_rev -> 走 JS 流式基准并重新写出 rates_reconciled_rev）
  const comparePushdownVsBaseline = (scopeOpts) => {
    dbCheck.prepare("DELETE FROM ledger_meta WHERE key IN ('rates_reconciled_rev', 'rates_clean_rev')").run();
    invalidateAggregateIndexCache();
    const baseline = aggregateLedger(dbCheck, { prices, accounts, now, ...scopeOpts });
    // 确保 rates_reconciled_rev 与 rates_clean_rev 已就绪（非 all/all 作用域由先前的 all/all 写好）
    const rev = Number(dbCheck.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get().n);
    const rateRev = Number(dbCheck.prepare('SELECT COALESCE(MAX(version),0) AS n FROM rate_changes').get().n);
    dbCheck.prepare("INSERT OR REPLACE INTO ledger_meta(key,value) VALUES('rates_reconciled_rev',?)").run(`${rev}:${rateRev}`);
    dbCheck.prepare("INSERT OR REPLACE INTO ledger_meta(key,value) VALUES('rates_clean_rev',?)").run(`${rev}:${rateRev}`);
    invalidateAggregateIndexCache();

    // PERF-7: 统计单次 SQL 下推执行的 LEFT JOIN rate_locks 查询次数，确认合并后严格 <= 1 次
    let rateLocksJoinCount = 0;
    const origPrepare = dbCheck.prepare.bind(dbCheck);
    dbCheck.prepare = (sql) => {
      if (typeof sql === 'string' && /LEFT\s+JOIN\s+rate_locks\b/i.test(sql)) {
        rateLocksJoinCount += 1;
      }
      return origPrepare(sql);
    };
    let pushed;
    try {
      pushed = aggregateLedger(dbCheck, { prices, accounts, now, ...scopeOpts });
    } finally {
      dbCheck.prepare = origPrepare;
    }
    assert.equal(
      rateLocksJoinCount,
      1,
      `PERF-7: 标准 SQL 下推 (${scopeOpts.accountId}/${scopeOpts.environmentId}) 应仅执行 1 次 LEFT JOIN rate_locks，实际 ${rateLocksJoinCount}`,
    );

    assert.deepEqual(pushed.today, baseline.today);
    assert.deepEqual(pushed.last_7_days, baseline.last_7_days);
    assert.deepEqual(pushed.last_30_days, baseline.last_30_days);
    assert.deepEqual(pushed.all_time, baseline.all_time);
    assert.deepEqual(pushed.custom, baseline.custom);
    assert.deepEqual(pushed.daily_trends, baseline.daily_trends);
    assert.deepEqual(pushed.today_hourly, baseline.today_hourly);
    assert.deepEqual(pushed.custom_daily_trends, baseline.custom_daily_trends);
    assert.deepEqual(pushed.available_accounts, baseline.available_accounts);
    assert.deepEqual(pushed.available_environments, baseline.available_environments);
    assert.equal(pushed.unknown_time_records, baseline.unknown_time_records);
    assert.equal(pushed.unknown_time_tokens, baseline.unknown_time_tokens);
    assert.equal(pushed.unattributed_requests, baseline.unattributed_requests);
    assert.equal(pushed.unattributed_tokens, baseline.unattributed_tokens);
    assert.equal(pushed.snapshot_id, baseline.snapshot_id);
    return pushed;
  };

  const dayCustom = {
    startDate: fmtLocalDay(localCalendarSec(anchorNoon, 3, 12)),
    endDate: fmtLocalDay(localCalendarSec(anchorNoon, 0, 12)),
    startSec: localCalendarSec(anchorNoon, 3, 0, 0, 0),
    endExclusiveSec: localCalendarSec(anchorNoon, -1, 0, 0, 0),
    isSingleDay: false,
    dayCount: 4,
    isExactTimestamp: false,
    useHourly: false,
  };

  const pushedAll = comparePushdownVsBaseline({ accountId: 'all', environmentId: 'all' });
  comparePushdownVsBaseline({ accountId: 'all', environmentId: 'ssh:gpu-pr9' });
  comparePushdownVsBaseline({ accountId: 'all', environmentId: 'all', customRange: exactCustom });
  comparePushdownVsBaseline({ accountId: 'all', environmentId: 'all', customRange: dayCustom });
  comparePushdownVsBaseline({ accountId: 'acc-a', environmentId: 'all' });
  comparePushdownVsBaseline({ accountId: 'acc-a', environmentId: 'local' });
  comparePushdownVsBaseline({ accountId: 'acc-b', environmentId: 'ssh:gpu-pr9' });
  comparePushdownVsBaseline({ accountId: 'unattributed', environmentId: 'all' });

  // P4: 验证会话元组预筛选（无匿名行）与 token_usage_archive.db 匿名回退路径结果精确一致
  const convIdA = (await import('../dist/usage/conversation-id.js')).derivePublicConversationId({
    env_kind: 'local',
    env_id: 'local',
    db_file: `${convUuidA}.db`,
    trajectory_id: 'traj-pr9-a',
  });
  const drillFast = ledgerEventPage(dbCheck, {
    snapshot: pushedAll.ledger_snapshot,
    period: 'all',
    query: '',
    offset: 0,
    limit: 1,
    conversationId: convIdA,
  });
  assert.equal(drillFast.total, 2);
  assert.equal(drillFast.rows.length, 1);
  assert.equal(drillFast.has_more, true);
  assert.ok(drillFast.next_cursor);
  const drillPage2 = ledgerEventPage(dbCheck, {
    snapshot: pushedAll.ledger_snapshot,
    period: 'all',
    query: '',
    offset: 1,
    limit: 5,
    cursor: drillFast.next_cursor,
    conversationId: convIdA,
  });
  assert.equal(drillPage2.rows.length, 1);
  assert.equal(drillPage2.has_more, false);

  // 追加一条 token_usage_archive.db 匿名行后，验证匿名下钻仍精准命中且不误匹配
  const anonEv = {
    event_key: shaKey('pr9-anon-archive'),
    db_file: 'token_usage_archive.db',
    model: 'gemini-4-neon',
    input_tokens: 100,
    output_tokens: 50,
    cached_tokens: 0,
    total_tokens: 150,
    timestamp_seconds: localCalendarSec(anchorNoon, 0, 6, 30, 0),
    environment_kind: 'local',
    environment_id: 'local',
  };
  await ledger.save([anonEv], { billingPrices: prices });
  const afterAnonAgg = aggregateLedger(dbCheck, { prices, accounts, now, accountId: 'all', environmentId: 'all' });
  const anonConvId = (await import('../dist/usage/conversation-id.js')).derivePublicConversationId(anonEv);
  const drillAnon = ledgerEventPage(dbCheck, {
    snapshot: afterAnonAgg.ledger_snapshot,
    period: 'all',
    query: '',
    offset: 0,
    limit: 10,
    conversationId: anonConvId,
  });
  assert.equal(drillAnon.total, 1);
  assert.equal(drillAnon.rows[0].total_tokens, 150);

  // P2/P6: 验证跨年洞察（含去年 >=5 条跨日请求触发 YoY）与去年摘要预加载准确
  const prevYearBatch = Array.from({ length: 4 }, (_, idx) => ({
    event_key: shaKey(`pr9-prev-year-extra-${idx}`),
    source_id: `src-pr9-prev-${idx}`,
    generation_index: idx,
    db_file: `${convUuidA}.db`,
    trajectory_id: 'traj-pr9-a',
    model: 'gemini-4-neon',
    input_tokens: 1000,
    output_tokens: 200,
    cached_tokens: 100,
    total_tokens: 1300,
    timestamp_seconds: Math.floor(
      new Date(anchorNoon.getFullYear() - 1, 5, 15 + (idx === 0 ? 1 : 0), 10, 30 + idx, 0, 0).getTime() / 1000,
    ),
    streaming_duration_seconds: 1.5,
    account_id: 'acc-a',
    account_email: 'a@example.invalid',
    account_confidence: 'observed',
    environment_kind: 'local',
    environment_id: 'local',
  }));
  await ledger.save(prevYearBatch, { billingPrices: prices });
  const annual = await ledger.queryAnnualReport({ year: new Date(now * 1000).getFullYear(), locale: 'en', nowMs: now * 1000 });
  assert.ok(annual.available_years.includes(new Date(now * 1000).getFullYear() - 1));
  assert.equal(annual.yoy_comparison?.prev_total_requests, 5);
  assert.equal(annual.yoy_comparison?.prev_active_days, 2);
});
