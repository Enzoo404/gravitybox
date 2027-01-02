import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  addToAggModelMap,
  applyPeriodSpeedSummary,
  finalizeAggModelMap,
  loadReceiptSyncTimes,
  runCustomRangeFastPath,
} from '../dist/usage/aggregate-ledger-fastpath.js';
import { tryRunStandardSqlPushdown } from '../dist/usage/aggregate-ledger-sql-pushdown.js';
import { streamLedgerRowsWithParams } from '../dist/usage/aggregate-ledger-stream.js';
import { createLegacyRateLockVerifier } from '../dist/usage/aggregate-index-query.js';
import { tryRunConversationsSqlPushdown } from '../dist/usage/aggregate-conversations-sql-pushdown.js';
import {
  buildColumnarModelSearchPredicate,
  buildConvTuplePushdownPredicate,
  clearDistinctModelEffortCacheForDb,
  clearDistinctModelEffortCacheForTests,
  collectSinglePassEventPage,
  decodeEventPageCursor,
  encodeEventPageCursor,
  getCachedDistinctModelEffortRows,
  getDistinctModelEffortCacheKeysForTests,
  resolveCursorHmacKey,
} from '../dist/usage/aggregate-events-helpers.js';
import {
  classifyRateProfilesForPushdown,
  probeScopeNeedsJsPricing,
  readPushdownRateMeta,
} from '../dist/usage/rate-lock-pushdown-probe.js';
import { isCleanSqlPushdownRateLock } from '../dist/usage/worker-ops-save-helpers.js';
import { aggregateLedger } from '../dist/usage/aggregate-ledger.js';
import { loadConversationMetadataIndex } from '../dist/usage/conversation-metadata.js';
import { createEmptyPeriod } from '../dist/usage/aggregate-env-pricing.js';
import { createLocalDatePartsResolver } from '../dist/usage-summary-builder.js';
import { V3_EVENTS_COLUMNS_SQL, ledgerEventToV3BindParams } from '../dist/usage/ledger-schema-v3.js';
import { ensureLedgerSchemaInitialized } from '../dist/usage/worker-validation.js';
import { WeightedSpeedTracker } from '../dist/usage-speed.js';
import { createSandbox } from './helpers/sandbox.mjs';

function openV3TestDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  ensureLedgerSchemaInitialized(db);
  return db;
}

function insertV3Event(db, overrides = {}) {
  const ev = {
    event_key: overrides.event_key ?? `ek-${Math.random().toString(16).slice(2)}`,
    source_id: overrides.source_id ?? 'src-1',
    db_file: overrides.db_file ?? 'conv-1.db',
    generation_index: overrides.generation_index ?? 1,
    model: overrides.model ?? 'claude-sonnet-4-6',
    input_tokens: overrides.input_tokens ?? 1000,
    output_tokens: overrides.output_tokens ?? 200,
    cached_tokens: overrides.cached_tokens ?? 100,
    cache_write_tokens: overrides.cache_write_tokens ?? 0,
    total_tokens: overrides.total_tokens ?? 1300,
    timestamp_seconds: overrides.timestamp_seconds ?? 1_797_336_000,
    account_id: overrides.account_id,
    account_email: overrides.account_email,
    account_confidence: overrides.account_confidence,
    environment_kind: overrides.environment_kind ?? 'local',
    environment_id: overrides.environment_id ?? 'local',
    environment_label: overrides.environment_label ?? '',
    thinking_effort: overrides.thinking_effort,
    streaming_duration_seconds: overrides.streaming_duration_seconds,
    ttft_seconds: overrides.ttft_seconds,
    is_synthetic: overrides.is_synthetic ?? false,
  };
  const placeholders = V3_EVENTS_COLUMNS_SQL.split(',')
    .map(() => '?')
    .join(',');
  db.prepare(`INSERT INTO events(${V3_EVENTS_COLUMNS_SQL}) VALUES(${placeholders})`).run(
    ...ledgerEventToV3BindParams(ev),
  );
  return ev;
}

test('aggregate-ledger-fastpath: loadReceiptSyncTimes、finalizeAggModelMap 与 runCustomRangeFastPath 全分支', async (t) => {
  const sandbox = await createSandbox(t, 'gb-fastpath-branches-');

  // 1) loadReceiptSyncTimes: 无表、仅 legacy 表、双表混合与较高 committed_at 覆盖
  const bareDb = new DatabaseSync(join(sandbox.dir, 'bare.sqlite'));
  sandbox.register(() => bareDb.close());
  assert.deepEqual(loadReceiptSyncTimes(bareDb), { receiptSyncTimes: new Map(), receiptStamp: '0' });

  const legacyOnlyDb = new DatabaseSync(join(sandbox.dir, 'legacy-receipts.sqlite'));
  sandbox.register(() => legacyOnlyDb.close());
  legacyOnlyDb.exec(
    'CREATE TABLE sync_receipts(source_id TEXT PRIMARY KEY, environment_id TEXT, committed_at INTEGER);',
  );
  legacyOnlyDb.prepare('INSERT INTO sync_receipts VALUES(?,?,?)').run('s1', 'ssh:box-a', 100);
  legacyOnlyDb.prepare('INSERT INTO sync_receipts VALUES(?,?,?)').run('s2', 'ssh:box-a', 250);
  const legRes = loadReceiptSyncTimes(legacyOnlyDb);
  assert.equal(legRes.receiptSyncTimes.get('ssh:box-a'), 250);
  assert.equal(legRes.receiptStamp, 'ssh:box-a:250');

  const dualDb = openV3TestDb(join(sandbox.dir, 'dual.sqlite'));
  sandbox.register(() => dualDb.close());
  dualDb
    .prepare('INSERT INTO sync_receipts_by_env(environment_id, source_id, committed_at) VALUES(?,?,?)')
    .run('ssh:box-a', 's1', 200);
  dualDb
    .prepare('INSERT INTO sync_receipts(source_id, environment_id, committed_at) VALUES(?,?,?)')
    .run('s-legacy-only', 'ssh:box-a', 350);
  const dualRes = loadReceiptSyncTimes(dualDb);
  assert.equal(dualRes.receiptSyncTimes.get('ssh:box-a'), 350);

  // 2) addToAggModelMap & finalizeAggModelMap: 全计价、部分计价、未计价、cacheWrite、thinking_effort 与并列排序
  const modelMap = new Map();
  const baseEv = {
    model: 'claude-sonnet-4-6',
    input_tokens: 100,
    output_tokens: 50,
    cached_tokens: 10,
    cache_write_tokens: 25,
    total_tokens: 185,
    timestamp_seconds: 1_797_336_000,
    streaming_duration_seconds: 1.0,
  };
  addToAggModelMap(modelMap, baseEv, 0.5, 'k1', 'high');
  addToAggModelMap(modelMap, { ...baseEv, cache_write_tokens: 0 }, null, 'k1', 'high');
  addToAggModelMap(modelMap, { ...baseEv, model: 'unpriced-model', total_tokens: 370 }, null, 'k2');
  addToAggModelMap(modelMap, { ...baseEv, model: 'alpha-model', total_tokens: 370 }, 0.2, 'k3', 'low');
  addToAggModelMap(modelMap, { ...baseEv, model: 'alpha-model', total_tokens: 370 }, 0.2, 'k4', 'high');
  const finalized = finalizeAggModelMap(
    modelMap,
    { 'claude-sonnet-4-6': { model: 'claude-sonnet-4-6', input: 3, output: 15, cached: 0.3 } },
    [],
    1_797_336_100,
  );
  assert.equal(finalized.length, 4);
  const partialRow = finalized.find((r) => r.model === 'claude-sonnet-4-6');
  assert.equal(partialRow?.priced, false);
  assert.equal(partialRow?.partiallyPriced, true);
  assert.equal(partialRow?.cache_write_tokens, 25);
  assert.equal(partialRow?.thinking_effort, 'high');
  const histRow = finalized.find((r) => r.model === 'alpha-model' && r.thinking_effort === 'high');
  assert.equal(histRow?.pricingStatus, 'historical');

  const p0 = createEmptyPeriod();
  const spd = new WeightedSpeedTracker();
  spd.addAggregate(100, 2, 1);
  applyPeriodSpeedSummary(p0, spd);
  assert.equal(p0.speed_sample_count, 1);

  // 3) runCustomRangeFastPath: SQL pushdown 成功分支（含 local + ssh + effort + cacheWrite + speed + hourly）
  const fpDb = openV3TestDb(join(sandbox.dir, 'fastpath.sqlite'));
  sandbox.register(() => fpDb.close());
  const dayNoon = Math.floor(new Date(2026, 11, 15, 12, 0, 0, 0).getTime() / 1000);
  const dayStart = Math.floor(new Date(2026, 11, 15, 0, 0, 0, 0).getTime() / 1000);
  const dayEnd = Math.floor(new Date(2026, 11, 16, 0, 0, 0, 0).getTime() / 1000);
  const customRange = {
    startDate: '2026-12-15',
    endDate: '2026-12-15',
    startSec: dayStart,
    endExclusiveSec: dayEnd,
    isSingleDay: true,
    dayCount: 1,
  };
  const evLocal = insertV3Event(fpDb, {
    event_key: 'fp-loc-1',
    timestamp_seconds: dayNoon,
    model: 'claude-sonnet-4-6',
    thinking_effort: 'high',
    input_tokens: 1000,
    output_tokens: 200,
    cached_tokens: 50,
    cache_write_tokens: 40,
    total_tokens: 1290,
    streaming_duration_seconds: 2.0,
    account_id: 'acc-1',
    account_email: 'a@example.invalid',
  });
  const evSsh = insertV3Event(fpDb, {
    event_key: 'fp-ssh-1',
    timestamp_seconds: dayNoon + 120,
    model: 'claude-sonnet-4-6',
    input_tokens: 500,
    output_tokens: 100,
    cached_tokens: 0,
    cache_write_tokens: 0,
    total_tokens: 600,
    streaming_duration_seconds: 1.0,
    environment_kind: 'ssh',
    environment_id: 'ssh:gpu-1',
    environment_label: 'gpu-1',
    account_id: 'acc-1',
    account_email: 'a@example.invalid',
  });
  const unitJson = JSON.stringify({ input: 3, output: 15, cached: 0.3, cacheWrite: 3.75 });
  fpDb
    .prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES(?,?,?)')
    .run(evLocal.event_key, unitJson, 0.25);
  fpDb.prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES(?,?,?)').run(evSsh.event_key, unitJson, 0.15);
  fpDb.prepare("INSERT OR REPLACE INTO ledger_meta(key, value) VALUES('rates_reconciled_rev', '1:1')").run();

  const cachedBase = {
    unattributed_requests: 0,
    unattributed_tokens: 0,
    today: createEmptyPeriod(),
    last_7_days: createEmptyPeriod(),
    last_30_days: createEmptyPeriod(),
    all_time: createEmptyPeriod(),
    daily_trends: [],
    today_hourly: [],
    available_accounts: [],
    available_environments: [],
    offlineSshHosts: [],
    unknown_time_records: 0,
    unknown_time_tokens: 0,
  };
  const indexedCache = { baseSummaryCache: new Map(), rateRevision: 1, unmatchedReceipts: undefined };
  const resolveParts = createLocalDatePartsResolver();

  const sqlRes = runCustomRangeFastPath({
    db: fpDb,
    options: { prices: {}, accounts: [], now: dayNoon + 300, remoteSyncRevision: 7 },
    customRange,
    cachedBase,
    indexedCache,
    baseSummaryKey: 'k-base',
    resolvedCacheKey: 'k-cache',
    revision: 1,
    rateRevision: 1,
    useColumnar: true,
    dryRunLocks: undefined,
    selectedAccountId: 'all',
    selectedEnvId: 'all',
    selectedIsEmailForm: false,
    targetEmail: '',
    liveFileSet: null,
    sortedLiveFiles: [],
    pinnedKnownAccounts: [],
    pinnedQuotaIdentityPairs: [],
    pinnedIdentityDigest: 'd0',
    todayDateStr: '2026-12-15',
    tzOffset: 0,
    extraPriceKeys: [],
    customDaily: new Map(),
    customHourly: new Map(),
    customHourlyEnabled: true,
    resolveLocalDateParts: resolveParts,
    streamLedgerRows: function* () {
      throw new Error('SQL pushdown should not fall back to JS streaming');
    },
    resolveIndexedCost: () => 0,
    getWriteTxState: () => ({ writeTxOpened: false, changedRateMinSeq: Infinity, healedUnpricedCount: 0 }),
    getUnmatchedReceipts: () => ({ count: 0, usd: 0 }),
  });
  assert.equal(sqlRes.custom.totals.request_count, 2);
  assert.equal(sqlRes.custom.totals.total_tokens, 1890);
  assert.ok(Math.abs(sqlRes.custom.estimated_usd - 0.4) < 1e-9);
  assert.equal(sqlRes.custom.environment_breakdown?.ssh_tokens, 600);
  assert.equal(sqlRes.remote_sync_revision, 7);
  assert.ok(Array.isArray(sqlRes.custom_hourly) && sqlRes.custom_hourly.length > 0);

  // 4) Fallback JS streaming + writeTxOpened commit + env/account/liveFileSet filtering + rollback on error
  let writeTxOpened = true;
  fpDb.exec('BEGIN IMMEDIATE');
  const streamRes = runCustomRangeFastPath({
    db: fpDb,
    options: { prices: {}, accounts: [], now: dayNoon + 300 },
    customRange,
    cachedBase,
    indexedCache,
    baseSummaryKey: 'k-base',
    resolvedCacheKey: 'k-cache',
    revision: 1,
    rateRevision: 1,
    useColumnar: false,
    dryRunLocks: undefined,
    selectedAccountId: 'acc-1',
    selectedEnvId: 'ssh:gpu-1',
    selectedIsEmailForm: false,
    targetEmail: 'a@example.invalid',
    liveFileSet: new Set(['live-skip.db']),
    sortedLiveFiles: ['live-skip.db'],
    pinnedKnownAccounts: [{ id: 'acc-1', email: 'a@example.invalid' }],
    pinnedQuotaIdentityPairs: [],
    pinnedIdentityDigest: 'd1',
    todayDateStr: '2026-12-15',
    tzOffset: 0,
    extraPriceKeys: [],
    customDaily: new Map(),
    customHourly: new Map(),
    customHourlyEnabled: true,
    resolveLocalDateParts: resolveParts,
    streamLedgerRows: function* () {
      yield {
        event: { ...evLocal, source_id: '', db_file: 'live-skip.db' },
        isSynthetic: false,
        evEnv: { kind: 'local', id: 'local', label: '' },
        accountEmailLower: 'a@example.invalid',
        localDate: '2026-12-15',
        localHour: '12:00',
        localHourStartSec: dayNoon,
        localOffsetSuffix: '+00:00',
      };
      yield {
        event: evLocal,
        isSynthetic: false,
        evEnv: { kind: 'local', id: 'local', label: '' },
        accountEmailLower: 'a@example.invalid',
        localDate: '2026-12-15',
        localHour: '12:00',
        localHourStartSec: dayNoon,
        localOffsetSuffix: '+00:00',
      };
      yield {
        event: { ...evSsh, account_id: 'other-acc', account_email: 'other@example.invalid' },
        isSynthetic: false,
        evEnv: { kind: 'ssh', id: 'ssh:gpu-1', label: 'gpu-1' },
        accountEmailLower: 'other@example.invalid',
        localDate: '2026-12-15',
        localHour: '12:00',
        localHourStartSec: dayNoon,
        localOffsetSuffix: '+00:00',
      };
      yield {
        event: evSsh,
        isSynthetic: false,
        evEnv: { kind: 'ssh', id: 'ssh:gpu-1', label: 'gpu-1' },
        accountEmailLower: 'a@example.invalid',
        localDate: '2026-12-15',
        localHour: '12:00',
        localHourStartSec: dayNoon,
        localOffsetSuffix: '+00:00',
      };
    },
    resolveIndexedCost: () => 0.15,
    getWriteTxState: () => ({ writeTxOpened, changedRateMinSeq: 1, healedUnpricedCount: 1 }),
    getUnmatchedReceipts: () => ({ count: 1, usd: 0.05 }),
  });
  assert.equal(streamRes.custom.totals.request_count, 1);
  assert.equal(streamRes.healed_unpriced_count, 1);

  // 异常回滚路径
  fpDb.exec('BEGIN IMMEDIATE');
  assert.throws(
    () =>
      runCustomRangeFastPath({
        db: fpDb,
        options: { prices: {}, accounts: [], now: dayNoon + 300 },
        customRange,
        cachedBase,
        indexedCache,
        baseSummaryKey: 'k-base',
        resolvedCacheKey: 'k-cache',
        revision: 1,
        rateRevision: 2,
        useColumnar: false,
        dryRunLocks: undefined,
        selectedAccountId: 'all',
        selectedEnvId: 'all',
        selectedIsEmailForm: false,
        targetEmail: '',
        liveFileSet: null,
        sortedLiveFiles: [],
        pinnedKnownAccounts: [],
        pinnedQuotaIdentityPairs: [],
        pinnedIdentityDigest: 'd0',
        todayDateStr: '2026-12-15',
        tzOffset: 0,
        extraPriceKeys: [],
        customDaily: null,
        customHourly: null,
        customHourlyEnabled: false,
        resolveLocalDateParts: resolveParts,
        streamLedgerRows: function* () {
          throw new Error('simulated-stream-boom');
        },
        resolveIndexedCost: () => 0,
        getWriteTxState: () => ({ writeTxOpened: true, changedRateMinSeq: Infinity, healedUnpricedCount: 0 }),
        getUnmatchedReceipts: () => ({ count: 0, usd: 0 }),
      }),
    /simulated-stream-boom/,
  );
});

test('aggregate-ledger-sql-pushdown: 覆盖未对账早退、account/env 全滤镜组合、exactTimestamp 自定义区间与未知时间掩码', async (t) => {
  const sandbox = await createSandbox(t, 'gb-sql-pushdown-branches-');
  const db = openV3TestDb(join(sandbox.dir, 'pushdown.sqlite'));
  sandbox.register(() => db.close());

  const dayNoon = Math.floor(new Date(2026, 11, 15, 12, 0, 0, 0).getTime() / 1000);
  const dayStart = Math.floor(new Date(2026, 11, 15, 0, 0, 0, 0).getTime() / 1000);
  const tomorrowStart = Math.floor(new Date(2026, 11, 16, 0, 0, 0, 0).getTime() / 1000);
  const sevenStart = dayStart - 6 * 86400;
  const thirtyStart = dayStart - 29 * 86400;

  const makeCtx = (overrides = {}) => {
    const hasCustom = Boolean(overrides.customRange);
    const periodCount = hasCustom ? 5 : 4;
    const resolveParts = createLocalDatePartsResolver();
    const accounts = new Map([['all', { id: 'all', label: 'All', type: 'all', total_tokens: 0, request_count: 0 }]]);
    return {
      db,
      revision: 1,
      rateRevision: 1,
      selectedAccountId: 'all',
      selectedEnvId: 'all',
      selectedIsEmailForm: false,
      targetEmail: '',
      liveFileSet: null,
      customRange: undefined,
      todayStartSeconds: dayStart,
      sevenStartSeconds: sevenStart,
      thirtyStartSeconds: thirtyStart,
      tomorrowStartSeconds: tomorrowStart,
      periods: Array.from({ length: periodCount }, () => createEmptyPeriod()),
      periodEnvCounters: Array.from({ length: periodCount }, () => ({
        localTokens: 0,
        sshTokens: 0,
        localRequests: 0,
        sshRequests: 0,
        localUsd: 0,
        sshUsd: 0,
      })),
      models: Array.from({ length: periodCount }, () => new Map()),
      effortModels: Array.from({ length: periodCount }, () => new Map()),
      periodSpeedTrackers: Array.from({ length: periodCount }, () => new WeightedSpeedTracker()),
      daily: new Map(),
      hourly: new Map(),
      customDaily: hasCustom ? new Map() : null,
      customHourly: hasCustom ? new Map() : null,
      accounts,
      knownById: new Map([['acc-1', { id: 'acc-1', email: 'a@example.invalid' }]]),
      knownByEmail: new Map([['a@example.invalid', { id: 'acc-1', email: 'a@example.invalid' }]]),
      isSharedEmailCached: (e) => e === 'shared@example.invalid',
      envStats: new Map(),
      allSshEnvsSeen: new Map([['ssh:gpu-1', 'ssh:gpu-1']]),
      resolveLocalDateParts: resolveParts,
      ...overrides,
    };
  };

  // 1) 未写入 rates_reconciled_rev 直接早退
  assert.equal(tryRunStandardSqlPushdown(makeCtx()).applied, false);

  const unitJson = JSON.stringify({ input: 3, output: 15, cached: 0.3, cacheWrite: 3.75 });
  const rows = [
    insertV3Event(db, {
      event_key: 'pd-1',
      timestamp_seconds: dayNoon,
      account_id: 'acc-1',
      account_email: 'a@example.invalid',
      thinking_effort: 'high',
      streaming_duration_seconds: 2,
      cache_write_tokens: 10,
    }),
    insertV3Event(db, {
      event_key: 'pd-2',
      timestamp_seconds: dayNoon - 60,
      account_id: '',
      account_email: 'a@example.invalid',
      environment_kind: 'ssh',
      environment_id: 'ssh:gpu-1',
      environment_label: 'gpu-1',
    }),
    insertV3Event(db, {
      event_key: 'pd-3',
      timestamp_seconds: dayNoon - 120,
      account_id: '',
      account_email: '',
    }),
    insertV3Event(db, {
      event_key: 'pd-4',
      timestamp_seconds: 0,
      account_id: '',
      account_email: 'shared@example.invalid',
    }),
  ];
  db.prepare("INSERT OR REPLACE INTO ledger_meta(key, value) VALUES('rates_reconciled_rev', '1:1')").run();

  // 2) 缺少 rate_locks 触发 needsPerRowPricing 早退
  assert.equal(tryRunStandardSqlPushdown(makeCtx()).applied, false);

  for (const r of rows) {
    if (r.timestamp_seconds > 0) {
      db.prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES(?,?,?)').run(r.event_key, unitJson, 0.1);
    }
  }

  // 3) all + all + 非精确自定义区间 + liveFileSet + 未知时间掩码 + SSH 标签升级
  const ctxAll = makeCtx({
    liveFileSet: new Set(['nonexistent-live.db']),
    customRange: {
      startDate: '2026-12-15',
      endDate: '2026-12-15',
      startSec: dayStart,
      endExclusiveSec: tomorrowStart,
      isSingleDay: true,
      dayCount: 1,
      isExactTimestamp: false,
    },
  });
  const rAll = tryRunStandardSqlPushdown(ctxAll);
  assert.equal(rAll.applied, true);
  assert.equal(rAll.unknownCount, 1);
  assert.equal(rAll.unattributedRequests, 1);
  assert.equal(ctxAll.allSshEnvsSeen.get('ssh:gpu-1'), 'gpu-1');
  assert.ok(ctxAll.customHourly.size > 0);

  // 4) accountId='unattributed' + selectedEnvId='local' + exactTimestamp customRange
  const ctxUnattr = makeCtx({
    selectedAccountId: 'unattributed',
    selectedEnvId: 'local',
    customRange: {
      startDate: '2026-12-15',
      endDate: '2026-12-15',
      startSec: dayStart,
      endExclusiveSec: tomorrowStart,
      isSingleDay: true,
      dayCount: 1,
      isExactTimestamp: true,
    },
  });
  const rUnattr = tryRunStandardSqlPushdown(ctxUnattr);
  assert.equal(rUnattr.applied, true);
  assert.equal(ctxUnattr.periods[3].totals.request_count, 1);
  assert.equal(ctxUnattr.customDaily.size, 1);

  // 5) selectedIsEmailForm + selectedEnvId='ssh:gpu-1'
  const ctxEmail = makeCtx({
    selectedAccountId: 'a@example.invalid',
    selectedIsEmailForm: true,
    targetEmail: 'a@example.invalid',
    selectedEnvId: 'ssh:gpu-1',
  });
  const rEmail = tryRunStandardSqlPushdown(ctxEmail);
  assert.equal(rEmail.applied, true);
  assert.equal(ctxEmail.periods[3].totals.request_count, 1);

  // 6) selectedAccountId='acc-1' 命中 legacy email-only 索引回退路径
  const ctxLegacyEmail = makeCtx({
    selectedAccountId: 'acc-1',
    selectedIsEmailForm: false,
    targetEmail: 'a@example.invalid',
  });
  const rLegacy = tryRunStandardSqlPushdown(ctxLegacyEmail);
  assert.equal(rLegacy.applied, true);
  assert.equal(ctxLegacyEmail.periods[3].totals.request_count, 2);
});

test('CH-2 & PERF-4: 统一 SQL 费率探针防畸形 JSON 崩溃、禁零 token 哨兵毒化、支持 rate_profiles 预分类与安全写 rates_clean_rev', async (t) => {
  const sandbox = await createSandbox(t, 'gb-sql-probe-parity-');
  const db = openV3TestDb(join(sandbox.dir, 'probe.sqlite'));
  sandbox.register(() => db.close());

  const dayNoon = Math.floor(new Date(2026, 11, 15, 12, 0, 0, 0).getTime() / 1000);

  // 1) isCleanSqlPushdownRateLock rejects zero-token unverified zero sentinel and accepts D09 free-base + paid-tier
  assert.equal(
    isCleanSqlPushdownRateLock({ model: 'm', input: 0, output: 0, cached: 0 }, 0, 0, 0),
    false,
    'zero-token unverified zero sentinel must never be considered clean',
  );
  assert.equal(
    isCleanSqlPushdownRateLock(
      {
        model: 'm',
        input: 0,
        output: 0,
        cached: 0,
        contextTiers: [{ thresholdTokens: 200_000, input: 2, output: 10, cached: 0.2, cacheWrite: 0.5 }],
      },
      0,
      1000,
      0,
    ),
    true,
    'D09 free base + paid contextTiers schedule is clean',
  );

  // 2) rate_profiles preclassification (@ref & p:hash)
  const validAllJson = JSON.stringify({ model: 'm', input: 2, output: 10, cached: 0.2, cacheWrite: 0.5 });
  const validNoCwJson = JSON.stringify({ model: 'm', input: 2, output: 10, cached: 0.2 });
  const sentinelJson = JSON.stringify({ model: 'm', input: 0, output: 0, cached: 0 });
  const d09Json = JSON.stringify({
    model: 'm',
    input: 0,
    output: 0,
    cached: 0,
    contextTiers: [{ thresholdTokens: 200_000, input: 2, output: 10, cached: 0.2, cacheWrite: 0.5 }],
  });
  db.prepare('INSERT INTO rate_profiles(ref, unit_price) VALUES(?, ?)').run('@1', validAllJson);
  db.prepare('INSERT INTO rate_profiles(ref, unit_price) VALUES(?, ?)').run('@2', validNoCwJson);
  db.prepare('INSERT INTO rate_profiles(ref, unit_price) VALUES(?, ?)').run('@3', sentinelJson);
  db.prepare('INSERT INTO rate_profiles(ref, unit_price) VALUES(?, ?)').run('p:deadbeef', d09Json);
  db.prepare('INSERT INTO rate_profiles(ref, unit_price) VALUES(?, ?)').run('@4', '{broken-json');

  const classified = classifyRateProfilesForPushdown(db, true);
  assert.deepEqual(classified.validAllRefs, ['@1']);
  assert.deepEqual(classified.validNoCwRefs.sort(), ['@2', 'p:deadbeef'].sort());

  // 3) Corrupt inline JSON in rate_locks must never crash with ERR_SQLITE_ERROR: malformed JSON
  insertV3Event(db, { event_key: 'ev-corrupt', timestamp_seconds: dayNoon, total_tokens: 100 });
  db.prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES(?, ?, ?)').run('ev-corrupt', '{broken-json', 0.5);
  const corruptStd = probeScopeNeedsJsPricing({
    db,
    table: 'events',
    whereSql: 'ei.is_superseded = 0 AND ei.is_synthetic = 0',
    params: [],
    hasProfiles: true,
    allowMissingNonLegacyLock: false,
  });
  assert.equal(corruptStd.needsJsPricing, true, 'corrupt inline JSON must cleanly signal needsJsPricing without throwing');

  // 4) Zero-token row with unverified zero-sentinel profile @3 must NOT poison rates_clean_rev
  db.prepare("DELETE FROM rate_locks WHERE event_key = 'ev-corrupt'").run();
  db.prepare("DELETE FROM events WHERE event_key = 'ev-corrupt'").run();
  insertV3Event(db, {
    event_key: 'ev-zero-tok',
    timestamp_seconds: dayNoon,
    input_tokens: 0,
    output_tokens: 0,
    cached_tokens: 0,
    total_tokens: 0,
  });
  db.prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES(?, ?, ?)').run('ev-zero-tok', '@3', 0);
  const zeroSentinelProbe = probeScopeNeedsJsPricing({
    db,
    table: 'events',
    whereSql: 'ei.is_superseded = 0 AND ei.is_synthetic = 0',
    params: [],
    hasProfiles: true,
    allowMissingNonLegacyLock: false,
  });
  assert.equal(zeroSentinelProbe.needsJsPricing, true, 'zero-token unverified zero sentinel must block clean pushdown');

  // 5) Unfiltered conversations pushdown stamps rates_clean_rev ONLY when zero missing locks exist
  db.prepare("DELETE FROM rate_locks WHERE event_key = 'ev-zero-tok'").run();
  db.prepare("DELETE FROM events WHERE event_key = 'ev-zero-tok'").run();
  insertV3Event(db, {
    event_key: 'ev-priced',
    timestamp_seconds: dayNoon - 60,
    source_id: 'src-c1',
    db_file: 'conv-c1.db',
    model: 'claude-sonnet-4-6',
    account_email: 'early@example.invalid',
    account_confidence: 'inferred',
  });
  insertV3Event(db, {
    event_key: 'ev-unpriced',
    timestamp_seconds: dayNoon,
    source_id: 'src-c1',
    db_file: 'conv-c1.db',
    model: 'unknown-model-unpriced',
    account_email: 'later@example.invalid',
    account_confidence: 'observed',
  });
  db.prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES(?, ?, ?)').run('ev-priced', '@1', 0.25);
  db.prepare("INSERT OR REPLACE INTO ledger_meta(key, value) VALUES('rates_reconciled_rev', '2:1')").run();
  const metaIndex = loadConversationMetadataIndex(undefined);

  const convWithMissing = tryRunConversationsSqlPushdown({
    db,
    revision: 2,
    rateRevision: 1,
    whereSql: 'ei.is_superseded = 0 AND ei.is_synthetic = 0',
    params: [],
    scanHint: '',
    hasProfiles: true,
    metadataIndex: metaIndex,
    canStampCleanRev: true,
  });
  assert.equal(convWithMissing.applied, true);
  assert.equal(
    readPushdownRateMeta(db, '2:1').ratesCleanForCurrentRev,
    false,
    'conversations pushdown with missing lock must NOT poison rates_clean_rev',
  );
  // Verify 9-col GROUP BY latest_account_meta picked later@example.invalid / observed across sibling models
  const convEntry = [...convWithMissing.buckets.values()][0];
  assert.equal(convEntry.accountEmail, 'later@example.invalid');
  assert.equal(convEntry.accountConfidence, 'observed');
  assert.equal(convEntry.pricedCount, 1);
  assert.equal(convEntry.unpricedCount, 1);

  // Now lock the second event with valid @1 -> unfiltered conversations pushdown stamps rates_clean_rev!
  db.prepare('INSERT INTO rate_locks(event_key, unit_price, usd) VALUES(?, ?, ?)').run('ev-unpriced', '@1', 0.1);
  const convAllClean = tryRunConversationsSqlPushdown({
    db,
    revision: 2,
    rateRevision: 1,
    whereSql: 'ei.is_superseded = 0 AND ei.is_synthetic = 0',
    params: [],
    scanHint: '',
    hasProfiles: true,
    metadataIndex: metaIndex,
    canStampCleanRev: true,
  });
  assert.equal(convAllClean.applied, true);
  assert.equal(
    readPushdownRateMeta(db, '2:1').ratesCleanForCurrentRev,
    true,
    'unfiltered conversations pushdown with zero missing locks stamps rates_clean_rev',
  );
});

test('PERF-3: 冷账本首查通过定向预对账直达 SQL 下推且永久未定价模型安全回退数组流式', async (t) => {
  const sandbox = await createSandbox(t, 'gb-pre-reconcile-');
  const dbPath = join(sandbox.dir, 'reconcile.sqlite');
  const db = openV3TestDb(dbPath);
  sandbox.register(() => db.close());

  const dayNoon = Math.floor(new Date(2026, 11, 15, 12, 0, 0, 0).getTime() / 1000);
  insertV3Event(db, {
    event_key: 'rec-1',
    timestamp_seconds: dayNoon - 120,
    model: 'claude-sonnet-4-6',
    input_tokens: 1_000_000,
    output_tokens: 0,
    cached_tokens: 0,
    total_tokens: 1_000_000,
    created_seq: 1,
    updated_seq: 1,
  });
  insertV3Event(db, {
    event_key: 'rec-2',
    timestamp_seconds: dayNoon - 60,
    model: 'claude-sonnet-4-6',
    input_tokens: 500_000,
    output_tokens: 0,
    cached_tokens: 0,
    total_tokens: 500_000,
    created_seq: 2,
    updated_seq: 2,
  });
  db.prepare('INSERT INTO event_revisions(seq, event_key, timestamp, payload) VALUES(1, ?, ?, ?)').run(
    'rec-1',
    dayNoon - 120,
    '{}',
  );
  db.prepare('INSERT INTO event_revisions(seq, event_key, timestamp, payload) VALUES(2, ?, ?, ?)').run(
    'rec-2',
    dayNoon - 60,
    '{}',
  );

  const prices = {
    'claude-sonnet-4-6': {
      model: 'claude-sonnet-4-6',
      input: 3,
      output: 15,
      cached: 0.3,
      cacheWrite: 3.75,
    },
  };

  // Cold call with NO rates_reconciled_rev: pre-reconciles & stamps both watermarks on first call
  const coldSummary = aggregateLedger(db, { prices, accountId: 'all', environmentId: 'all', accounts: [], now: dayNoon });
  assert.equal(coldSummary.all_time.totals.request_count, 2);
  assert.ok(Math.abs(coldSummary.all_time.estimated_usd - 4.5) < 1e-6);
  const rev = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get().n);
  const rateRev = Number(db.prepare('SELECT COALESCE(MAX(version),0) AS n FROM rate_changes').get().n);
  const meta = readPushdownRateMeta(db, `${rev}:${rateRev}`);
  assert.equal(meta.ratesReconciledForCurrentRev, true);
  assert.equal(meta.ratesCleanForCurrentRev, true);

  // Add a permanently unpriced model: pre-reconcile keeps rates_clean_rev unset and fallback streaming computes exact unpriced_tokens
  insertV3Event(db, {
    event_key: 'rec-unpriced',
    timestamp_seconds: dayNoon - 10,
    model: 'mystery-unpriced-xyz',
    input_tokens: 200,
    output_tokens: 50,
    cached_tokens: 0,
    total_tokens: 250,
    created_seq: 3,
    updated_seq: 3,
  });
  db.prepare('INSERT INTO event_revisions(seq, event_key, timestamp, payload) VALUES(3, ?, ?, ?)').run(
    'rec-unpriced',
    dayNoon - 10,
    '{}',
  );
  const withUnpriced = aggregateLedger(db, { prices, accountId: 'all', environmentId: 'all', accounts: [], now: dayNoon });
  assert.equal(withUnpriced.all_time.totals.request_count, 3);
  assert.equal(withUnpriced.all_time.unpriced_models, 1);
  assert.ok(Math.abs(withUnpriced.all_time.estimated_usd - 4.5) < 1e-6);
  const rev2 = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get().n);
  const rateRev2 = Number(db.prepare('SELECT COALESCE(MAX(version),0) AS n FROM rate_changes').get().n);
  assert.equal(readPushdownRateMeta(db, `${rev2}:${rateRev2}`).ratesCleanForCurrentRev, false);
});

test('aggregate-ledger-stream: range columnar/dryRun and non-array statement fallback parity', async (t) => {
  const sandbox = await createSandbox(t, 'gb-ledger-stream-branches-');
  const db = openV3TestDb(join(sandbox.dir, 'stream.sqlite'));
  sandbox.register(() => db.close());

  const dayNoon = Math.floor(new Date(2026, 11, 15, 12, 0, 0, 0).getTime() / 1000);
  insertV3Event(db, {
    event_key: 'st-1',
    timestamp_seconds: dayNoon - 60,
    account_id: 'acc-1',
    account_email: 'a@example.invalid',
    model: 'claude-sonnet-4-6',
    input_tokens: 100,
    output_tokens: 50,
    cached_tokens: 0,
    total_tokens: 150,
    created_seq: 1,
    updated_seq: 1,
  });

  const noArrayDb = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'prepare') {
        return (sql) => {
          const stmt = target.prepare(sql);
          return new Proxy(stmt, {
            get(sTarget, sProp) {
              if (sProp === 'setReturnArrays') return undefined;
              const val = Reflect.get(sTarget, sProp, sTarget);
              return typeof val === 'function' ? val.bind(sTarget) : val;
            },
          });
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });

  const baseParams = {
    db: noArrayDb,
    useColumnar: true,
    dryRunLocks: undefined,
    hasRateProfiles: true,
    ignoreLegacyRates: false,
    selectedEnvId: 'all',
    selectedAccountId: 'all',
    selectedIsEmailForm: false,
    targetEmail: '',
    selectLock: null,
    legacyLockVerifier: createLegacyRateLockVerifier(db),
    parseUnitPrice: () => null,
    resolveLocalDateParts: createLocalDatePartsResolver(),
  };

  const rangeRows = [
    ...streamLedgerRowsWithParams(baseParams, { startSec: dayNoon - 3600, endExclusiveSec: dayNoon + 3600 }),
  ];
  assert.equal(rangeRows.length, 1);
  assert.equal(rangeRows[0].event.event_key, 'st-1');

  const dryRangeRows = [
    ...streamLedgerRowsWithParams(
      { ...baseParams, db, useColumnar: false, dryRunLocks: new Map() },
      { startSec: dayNoon - 3600, endExclusiveSec: dayNoon + 3600 },
    ),
  ];
  assert.equal(dryRangeRows.length, 1);
  assert.equal(dryRangeRows[0].event.event_key, 'st-1');
});

test('aggregate-events-helpers: 游标回退、缓存清理/淘汰、500+ 模型溢出回退与 source_id 前导守卫全覆盖', async (t) => {
  const sandbox = await createSandbox(t, 'gb-agg-events-helpers-');
  const bareDb = new DatabaseSync(':memory:');
  t.after(() => bareDb.close());

  // 1) resolveCursorHmacKey 在缺少 ledger_meta 时回退至进程密钥
  const fallbackKey = resolveCursorHmacKey(bareDb);
  assert.ok(fallbackKey.startsWith('gb-cursor-v2:'));

  // 2) encodeEventPageCursor / decodeEventPageCursor 合法与非法游标校验
  const encoded = encodeEventPageCursor(fallbackKey, {
    k: 'idx',
    ts: 1700000000,
    seq: 1,
    key: 'ek-1',
    total: 5,
    f: 'fp-1',
  });
  const decoded = decodeEventPageCursor(encoded);
  assert.equal(decoded.key, 'ek-1');
  assert.throws(() => decodeEventPageCursor('not-valid-json-base64'));
  assert.throws(() => decodeEventPageCursor(Buffer.from(JSON.stringify({ k: 'bad' })).toString('base64url')));

  // 3) collectSinglePassEventPage 覆盖 hasMore = true 分支
  const page = collectSinglePassEventPage(
    [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }],
    1,
    2,
  );
  assert.deepEqual(page.rows, [{ id: 2 }, { id: 3 }]);
  assert.equal(page.total, 4);
  assert.equal(page.hasMore, true);

  // 4) distinctModelEffort 缓存清理、按 DB 键清理、无键 WeakMap 路径与 LRU 淘汰
  clearDistinctModelEffortCacheForTests();
  const db = openV3TestDb(join(sandbox.dir, 'helpers.sqlite'));
  sandbox.register(() => db.close());
  insertV3Event(db, {
    event_key: 'h-1',
    timestamp_seconds: 1700000000,
    model: 'claude-sonnet-4-6',
    thinking_effort: 'high',
    created_seq: 1,
    updated_seq: 1,
  });
  const colSrc = {
    table: 'events',
    isV3: true,
    nonSyntheticActiveCond: () => 'is_superseded = 0 AND is_synthetic = 0',
  };
  for (let rev = 1; rev <= 10; rev += 1) {
    getCachedDistinctModelEffortRows(db, {
      dbCacheKey: rev <= 5 ? 'db-a' : 'db-b',
      revision: rev,
      useColumnarIndex: true,
      pinnedMaxSeq: null,
      colSrc,
      pinnedCte: null,
    });
  }
  assert.ok(getDistinctModelEffortCacheKeysForTests().length <= 8);
  clearDistinctModelEffortCacheForDb('db-a');
  assert.equal(
    getDistinctModelEffortCacheKeysForTests().some((k) => k.startsWith('db-a\0')),
    false,
  );
  clearDistinctModelEffortCacheForDb();
  assert.equal(getDistinctModelEffortCacheKeysForTests().length, 0);

  // 无 dbCacheKey 走 distinctModelCacheByDb WeakMap（覆盖创建、命中与 LRU 淘汰）
  for (let rev = 1; rev <= 6; rev += 1) {
    getCachedDistinctModelEffortRows(db, {
      revision: rev,
      useColumnarIndex: true,
      pinnedMaxSeq: 1,
      colSrc,
      pinnedCte: null,
    });
  }
  const hitWeak = getCachedDistinctModelEffortRows(db, {
    revision: 6,
    useColumnarIndex: true,
    pinnedMaxSeq: 1,
    colSrc,
    pinnedCte: null,
  });
  assert.equal(hitWeak.length, 1);

  // 5) buildColumnarModelSearchPredicate 覆盖 >=500 溢出回退（LIKE + lower(ei.model) IN (...)）与空查询早退
  const emptyPred = buildColumnarModelSearchPredicate({
    distinctModelRows: [],
    rawQuery: '',
    qLower: '',
    qCleanNorm: '',
    requiresExactEffortPairs: false,
    modelMatchesQuery: () => false,
    aliasMatchSet: new Set(),
    exactModelEffortPairs: [],
    likePatterns: [],
  });
  assert.equal(emptyPred.clause, '1=1');

  const manyModels = Array.from({ length: 505 }, (_, i) => ({ m: `model-${i}`, eff: '' }));
  const overflowPred = buildColumnarModelSearchPredicate({
    distinctModelRows: manyModels,
    rawQuery: 'model',
    qLower: 'model',
    qCleanNorm: 'model',
    requiresExactEffortPairs: false,
    modelMatchesQuery: () => true,
    aliasMatchSet: new Set(['alias-a']),
    exactModelEffortPairs: [],
    likePatterns: ['%model%'],
  });
  assert.equal(overflowPred.usedExactIndexableClause, false);
  assert.match(overflowPred.clause, /ei\.model LIKE \? ESCAPE/);
  assert.match(overflowPred.clause, /lower\(ei\.model\) IN \(\?\)/);

  // 6) buildConvTuplePushdownPredicate 覆盖空元组与多元组 source_id IN 前导守卫
  assert.equal(buildConvTuplePushdownPredicate([]).clause, '1=0');
  const srcGuardPred = buildConvTuplePushdownPredicate([
    ['local', 'local', '', 'traj-1', 'src-a', ''],
    ['local', 'local', '', 'traj-2', 'src-b', ''],
  ]);
  assert.match(srcGuardPred.clause, /ei\.source_id IN \(\?,\?\)/);
});
