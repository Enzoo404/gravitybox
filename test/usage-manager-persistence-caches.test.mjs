import assert from 'node:assert/strict';
import test from 'node:test';
import { USAGE_PROJECTION_VERSION } from '../dist/protobuf-projection.js';
import {
  applyIncrementalWrittenLocks,
  captureCurrentActiveSessions,
  purgePendingForkedClones,
  recordExcludedForkedClones,
  runSerializedLedgerSave,
  saveUsageLedger,
  syncInMemoryRateLocks,
} from '../dist/usage/manager-ledger-persistence.js';
import {
  buildLargeLedgerAggregationKeyForState,
  compactFileCacheForLargeLedgerOnState,
  invalidateUnresolvedModelCacheOnState,
  normalizeArchivedDbKeyPath,
  pruneSnapshotsOnState,
  releaseSnapshotOnState,
  setFileCacheEntryOnState,
  setSummaryCacheEntryOnState,
  touchCustomSummaryCacheOrderOnState,
} from '../dist/usage/manager-state-caches.js';
import { MAX_CUSTOM_SUMMARY_CACHE_ENTRIES } from '../dist/usage/manager-types.js';

function makePrice(input = 1.25, output = 5.0) {
  return { input, output, cached: 0.125, currency: 'USD' };
}

function makeEvent(overrides = {}) {
  return {
    event_key: 'ev-1',
    source_id: 'src-1',
    db_file: 'session-a.vscdb',
    generation_index: 1,
    model: 'gemini-3.8-flash',
    input_tokens: 100,
    output_tokens: 50,
    cached_tokens: 0,
    total_tokens: 150,
    timestamp_seconds: 1_750_000_000,
    ...overrides,
  };
}

function makeSummary(snapshotId) {
  const emptyPeriod = {
    totals: {
      input_tokens: 0,
      output_tokens: 0,
      cached_tokens: 0,
      total_tokens: 0,
      request_count: 0,
    },
    estimated_usd: 0,
    by_model: [],
  };
  return {
    today: emptyPeriod,
    last_7_days: emptyPeriod,
    last_30_days: emptyPeriod,
    all_time: emptyPeriod,
    daily_trends: [],
    today_hourly: [],
    databases_scanned: 0,
    generations_scanned: 0,
    skipped_large_records: 0,
    generated_at: 1_750_000_000_000,
    ...(snapshotId ? { snapshot_id: snapshotId } : {}),
  };
}

function createMockHost(overrides = {}) {
  const calls = {
    clearSummaryCache: 0,
    invalidateScanBaselines: 0,
    invalidateCache: 0,
    clearLedgerEventsMap: 0,
    loadRateLocks: 0,
    loadPersistentFileCache: 0,
    loadUsageLedger: 0,
    setCurrentAccountContext: [],
    applyIncrementalWrittenLocks: [],
    syncInMemoryRateLocks: 0,
    purgePendingForkedClones: 0,
    saveUsageLedger: 0,
    recordedClones: [],
  };

  const priceRefMap = new Map();
  const host = {
    rateLocks: Object.create(null),
    rateLocksLoaded: true,
    rateLocksDirty: false,
    rateLocksFullSyncNeeded: false,
    dirtyRateLockKeys: new Set(),
    pendingRemovedLockKeys: new Set(),
    rateLocksUnavailable: false,
    rateLocksRevision: 0,
    priceRefMap,
    pricingRevalueApplying: undefined,
    ledgerSaveQueue: Promise.resolve(),
    snapshots: new Map(),
    fileCache: new Map(),
    totalCachedEvents: 0,
    fileCacheDirty: false,
    committedArchivedFileStamp: null,
    usageLedgerDirty: false,
    usageLedgerEvents: new Map(),
    legacyKeyIndex: new Map(),
    pendingLedgerEvents: new Map(),
    committedLocalSourceReceipts: new Map(),
    pendingLocalSourceReceipts: new Map(),
    loadedLedgerFileIdentity: null,
    loadedLedgerInstanceId: null,
    loadedLedgerMaxSeq: 0,
    loadedLedgerRateRevision: 0,
    loadedLedgerEventsCount: 0,
    pendingForkedClonePurges: new Map(),
    largeLedger: false,
    largeLedgerBaselinePresent: false,
    ledgerUnavailable: false,
    ledgerCorrupt: false,
    archivedUnavailable: false,
    storageWarnings: new Set(),
    discoveredStats: new Map(),
    ledger: {
      locks: async () => Object.create(null),
      purgeForkedClones: async () => ({ deleted: 0 }),
      ledgerState: async () => ({
        instanceId: 'inst-1',
        maxSeq: 10,
        rateRevision: 2,
        eventsCount: 5,
      }),
      save: async () => ({
        locksWritten: 0,
        ledgerState: {
          instanceId: 'inst-1',
          maxSeq: 12,
          rateRevision: 3,
          eventsCount: 6,
        },
      }),
    },
    cachedPriceRef(price) {
      const key = JSON.stringify(price);
      let existing = priceRefMap.get(key);
      if (!existing) {
        existing = { ...price };
        priceRefMap.set(key, existing);
      }
      return existing;
    },
    deleteLedgerEventFromMap(key) {
      const ev = host.usageLedgerEvents.get(key);
      host.usageLedgerEvents.delete(key);
      if (ev?.legacy_event_key) {
        const set = host.legacyKeyIndex.get(ev.legacy_event_key);
        if (set) {
          set.delete(key);
          if (set.size === 0) host.legacyKeyIndex.delete(ev.legacy_event_key);
        }
      }
    },
    clearLedgerEventsMap() {
      calls.clearLedgerEventsMap += 1;
      host.usageLedgerEvents.clear();
      host.legacyKeyIndex.clear();
    },
    clearSummaryCache() {
      calls.clearSummaryCache += 1;
    },
    invalidateScanBaselines() {
      calls.invalidateScanBaselines += 1;
    },
    invalidateCache() {
      calls.invalidateCache += 1;
    },
    runSerializedLedgerSave(fn) {
      return runSerializedLedgerSave(host, fn);
    },
    async loadRateLocks() {
      calls.loadRateLocks += 1;
    },
    async getBillingPricingTable() {
      return { 'gemini-3.8-flash': makePrice() };
    },
    async readCurrentLedgerFileIdentity() {
      return 'dev:1:ino:2';
    },
    applyIncrementalWrittenLocks(writtenLocks) {
      calls.applyIncrementalWrittenLocks.push(writtenLocks);
      applyIncrementalWrittenLocks(host, writtenLocks);
    },
    async syncInMemoryRateLocks() {
      calls.syncInMemoryRateLocks += 1;
      await syncInMemoryRateLocks(host);
    },
    setCurrentAccountContext(ctx) {
      calls.setCurrentAccountContext.push(ctx);
    },
    async loadPersistentFileCache() {
      calls.loadPersistentFileCache += 1;
    },
    async loadUsageLedger() {
      calls.loadUsageLedger += 1;
    },
    async discoverDatabaseFiles() {
      return [];
    },
    async scanDatabaseEvents() {
      return { events: [], generationsScanned: 0, skippedLargeRecords: 0 };
    },
    recordExcludedForkedClones(dbPath, indices) {
      calls.recordedClones.push({ dbPath, indices });
      recordExcludedForkedClones(host, dbPath, indices);
    },
    async purgePendingForkedClones() {
      calls.purgePendingForkedClones += 1;
      await purgePendingForkedClones(host);
    },
    async saveUsageLedger(billingOverride, stamp) {
      calls.saveUsageLedger += 1;
      await saveUsageLedger(host, billingOverride, stamp);
    },
    ...overrides,
  };

  return { host, calls };
}

function createCacheState(overrides = {}) {
  const calls = {
    clearSummaryCache: 0,
    invalidateScanBaselines: 0,
    committedChecks: [],
  };
  const committedSourceIds = new Set();
  const state = {
    cachedSummariesByAccount: new Map(),
    lastAggregationKeysByAccount: new Map(),
    customSummaryKeysOrder: [],
    snapshots: new Map(),
    fileCache: new Map(),
    totalCachedEvents: 0,
    fileCacheDirty: false,
    largeLedger: false,
    ledgerUnavailable: false,
    largeLedgerBaselinePresent: false,
    knownAccounts: [{ id: 'acc-1', email: 'alice@example.invalid' }],
    remoteSyncRevision: 1,
    onlineRemoteEnvSig: 'local',
    calendarKey: () => '2026-12-21',
    clearSummaryCache() {
      calls.clearSummaryCache += 1;
    },
    invalidateScanBaselines() {
      calls.invalidateScanBaselines += 1;
    },
    isLocalSourceFingerprintCommitted(fp) {
      calls.committedChecks.push(fp);
      return committedSourceIds.has(fp.sourceId);
    },
    ...overrides,
  };
  return { state, calls, committedSourceIds };
}

test('runSerializedLedgerSave: 串行排队、等待 pricingRevalueApplying 且错误隔离', async () => {
  const { host } = createMockHost();
  const order = [];

  let releaseRevalue;
  host.pricingRevalueApplying = new Promise((resolve) => {
    releaseRevalue = resolve;
  });

  const p1 = runSerializedLedgerSave(host, async () => {
    order.push('first-start');
    await Promise.resolve();
    order.push('first-throw');
    throw new Error('simulated first failure');
  });

  const p2 = runSerializedLedgerSave(host, async () => {
    order.push('second-run');
    return 'second-ok';
  });

  const p3 = runSerializedLedgerSave(host, async () => {
    order.push('third-run');
    return 42;
  });

  await Promise.resolve();
  assert.deepEqual(order, []);

  host.pricingRevalueApplying = undefined;
  releaseRevalue();

  await assert.rejects(() => p1, /simulated first failure/);
  assert.equal(await p2, 'second-ok');
  assert.equal(await p3, 42);
  assert.deepEqual(order, ['first-start', 'first-throw', 'second-run', 'third-run']);
});

test('syncInMemoryRateLocks 与 applyIncrementalWrittenLocks: 正常同步、过滤键、大账本切换与瞬时容错', async () => {
  const { host } = createMockHost();
  const priceA = makePrice(1, 2);
  const priceB = makePrice(3, 6);

  // 未加载 / 不可用 / largeLedger 时直接早退
  host.rateLocksLoaded = false;
  let locksCalls = 0;
  host.ledger.locks = async () => {
    locksCalls += 1;
    return { k1: { usd: 0.5, price: priceA } };
  };
  await syncInMemoryRateLocks(host);
  assert.equal(locksCalls, 0);

  host.rateLocksLoaded = true;
  host.rateLocksUnavailable = true;
  await syncInMemoryRateLocks(host);
  assert.equal(locksCalls, 0);

  host.rateLocksUnavailable = false;
  host.largeLedger = true;
  await syncInMemoryRateLocks(host);
  assert.equal(locksCalls, 0);

  // 正常同步：跳过 pendingRemovedLockKeys、dirtyRateLockKeys、以及 fullSync 模式下已有键
  host.largeLedger = false;
  host.pendingRemovedLockKeys.add('removed-key');
  host.dirtyRateLockKeys.add('dirty-key');
  host.rateLocksFullSyncNeeded = true;
  host.rateLocks['existing-key'] = { usd: 9.9, price: host.cachedPriceRef(priceA) };
  host.ledger.locks = async () => {
    locksCalls += 1;
    return {
      'removed-key': { usd: 1, price: priceA },
      'dirty-key': { usd: 2, price: priceA },
      'existing-key': { usd: 3, price: priceB },
      'fresh-a': { usd: 0.25, price: makePrice(1, 2) },
      'fresh-b': { usd: 0.75, price: makePrice(1, 2) },
    };
  };

  await syncInMemoryRateLocks(host);
  assert.equal(locksCalls, 1);
  assert.equal(host.rateLocksRevision, 1);
  assert.equal(host.rateLocks['removed-key'], undefined);
  assert.equal(host.rateLocks['dirty-key'], undefined);
  assert.equal(host.rateLocks['existing-key'].usd, 9.9);
  assert.equal(host.rateLocks['fresh-a'].usd, 0.25);
  assert.equal(host.rateLocks['fresh-a'].price, host.rateLocks['fresh-b'].price);

  // 幂等二次同步不自增 revision
  await syncInMemoryRateLocks(host);
  assert.equal(host.rateLocksRevision, 1);

  // applyIncrementalWrittenLocks 覆盖更新并遵守过滤器
  host.rateLocksFullSyncNeeded = false;
  applyIncrementalWrittenLocks(host, {
    'removed-key': { usd: 1, price: priceA },
    'dirty-key': { usd: 1, price: priceA },
    'existing-key': { usd: 4.2, price: priceB },
  });
  assert.equal(host.rateLocksRevision, 2);
  assert.equal(host.rateLocks['existing-key'].usd, 4.2);

  // 瞬时错误不误切 largeLedger，保留现有 rateLocks
  host.ledger.locks = async () => {
    throw new Error('SQLITE_BUSY: database is locked');
  };
  await syncInMemoryRateLocks(host);
  assert.equal(host.largeLedger, false);
  assert.equal(host.rateLocks['fresh-a'].usd, 0.25);

  // RATE_LOCKS_EXCEED_MEMORY_LIMIT 切入 largeLedger 并彻底清空锁表状态
  host.rateLocksDirty = true;
  host.rateLocksFullSyncNeeded = true;
  host.ledger.locks = async () => {
    throw new Error('RATE_LOCKS_EXCEED_MEMORY_LIMIT: > 50000 locks');
  };
  await syncInMemoryRateLocks(host);
  assert.equal(host.largeLedger, true);
  assert.equal(host.largeLedgerBaselinePresent, true);
  assert.equal(Object.getPrototypeOf(host.rateLocks), null);
  assert.equal(Object.keys(host.rateLocks).length, 0);
  assert.equal(host.pendingRemovedLockKeys.size, 0);
  assert.equal(host.dirtyRateLockKeys.size, 0);
  assert.equal(host.rateLocksFullSyncNeeded, false);
  assert.equal(host.rateLocksDirty, false);
});

test('recordExcludedForkedClones: 规范化 basename、过滤非法索引并丢弃空集合', () => {
  const { host } = createMockHost();

  recordExcludedForkedClones(host, '/Users/demo/work/session-1.vscdb', undefined);
  recordExcludedForkedClones(host, '/Users/demo/work/session-1.vscdb', []);
  recordExcludedForkedClones(host, '   ', [0, 1]);
  assert.equal(host.pendingForkedClonePurges.size, 0);

  // 全非法索引时丢弃空集合
  recordExcludedForkedClones(host, '/Users/demo/work/bad.vscdb', [
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
  ]);
  assert.equal(host.pendingForkedClonePurges.has('bad.vscdb'), false);

  // 合法索引合并去重
  recordExcludedForkedClones(host, '/Users/demo/a/session-1.vscdb', [0, 3, -2, 3.14]);
  recordExcludedForkedClones(host, '/Users/demo/b/session-1.vscdb', [3, 7]);
  assert.deepEqual(
    [...host.pendingForkedClonePurges.get('session-1.vscdb')].sort((a, b) => a - b),
    [0, 3, 7],
  );
});

test('purgePendingForkedClones: 内存清理、legacyKey 引用计数淘汰、deferred 推迟与硬错误锁死', async () => {
  const { host, calls } = createMockHost();
  const price = host.cachedPriceRef(makePrice());

  // 共享 legacyKey：ev-clone-a 与 ev-keep 共用 legacy-shared；ev-clone-b 独占 legacy-orphan
  const evCloneA = makeEvent({
    event_key: 'ev-clone-a',
    db_file: 'dup.vscdb',
    generation_index: 2,
    legacy_event_key: 'legacy-shared',
  });
  const evKeep = makeEvent({
    event_key: 'ev-keep',
    db_file: 'orig.vscdb',
    generation_index: 2,
    legacy_event_key: 'legacy-shared',
  });
  const evClonePending = makeEvent({
    event_key: 'ev-clone-b',
    db_file: 'dup.vscdb',
    generation_index: 5,
    legacy_event_key: 'legacy-orphan',
  });
  const evKeepPending = makeEvent({
    event_key: 'ev-pending-stay',
    db_file: 'orig.vscdb',
    generation_index: 9,
  });

  host.usageLedgerEvents.set('ev-clone-a', evCloneA);
  host.usageLedgerEvents.set('ev-keep', evKeep);
  host.legacyKeyIndex.set('legacy-shared', new Set(['ev-clone-a', 'ev-keep']));
  host.legacyKeyIndex.set('legacy-orphan', new Set(['ev-clone-b']));
  host.pendingLedgerEvents.set('ev-clone-b', evClonePending);
  host.pendingLedgerEvents.set('ev-pending-stay', evKeepPending);
  host.usageLedgerDirty = true;

  host.rateLocks['ev-clone-a'] = { usd: 0.1, price };
  host.rateLocks['ev-clone-b'] = { usd: 0.2, price };
  host.rateLocks['legacy-shared'] = { usd: 0.3, price };
  host.rateLocks['legacy-orphan'] = { usd: 0.4, price };
  host.snapshots.set('snap-1', { expires: Date.now() + 60_000, pins: 0 });

  let purgedTargets = null;
  host.ledger.purgeForkedClones = async (targets) => {
    purgedTargets = targets;
    return { deleted: 2 };
  };
  host.ledger.ledgerState = async () => ({
    instanceId: 'inst-after-purge',
    maxSeq: 77,
    rateRevision: 9,
    eventsCount: 2,
  });

  recordExcludedForkedClones(host, '/Users/demo/dup.vscdb', [2, 5]);
  await purgePendingForkedClones(host);

  assert.equal(purgedTargets.length, 1);
  assert.equal(purgedTargets[0].dbFile, 'dup.vscdb');
  assert.deepEqual(
    purgedTargets[0].excludedGenIndices.sort((a, b) => a - b),
    [2, 5],
  );
  assert.equal(host.pendingForkedClonePurges.size, 0);
  assert.equal(host.usageLedgerEvents.has('ev-clone-a'), false);
  assert.equal(host.usageLedgerEvents.has('ev-keep'), true);
  assert.equal(host.pendingLedgerEvents.has('ev-clone-b'), false);
  assert.equal(host.pendingLedgerEvents.has('ev-pending-stay'), true);
  assert.equal(host.usageLedgerDirty, true);
  assert.equal(host.rateLocks['ev-clone-a'], undefined);
  assert.equal(host.rateLocks['ev-clone-b'], undefined);
  // legacy-shared 仍被 ev-keep 引用 -> 必须保留；legacy-orphan 无引用 -> 必须淘汰
  assert.ok(host.rateLocks['legacy-shared']);
  assert.equal(host.rateLocks['legacy-orphan'], undefined);
  assert.equal(host.pendingRemovedLockKeys.has('ev-clone-a'), true);
  assert.equal(host.pendingRemovedLockKeys.has('ev-clone-b'), true);
  assert.equal(calls.clearSummaryCache, 1);
  assert.equal(calls.invalidateScanBaselines, 1);
  assert.equal(host.snapshots.size, 0);
  assert.equal(host.loadedLedgerInstanceId, 'inst-after-purge');
  assert.equal(host.loadedLedgerMaxSeq, 77);
  assert.equal(host.loadedLedgerRateRevision, 9);
  assert.equal(host.loadedLedgerEventsCount, 2);

  // Deferred v3 migration 错误：保留待清理队列且不锁死 ledgerUnavailable
  recordExcludedForkedClones(host, '/Users/demo/deferred.vscdb', [4]);
  host.ledger.purgeForkedClones = async () => {
    throw new Error('LEDGER_V3_MIGRATION_DEFERRED_UPDATE_PENDING');
  };
  await purgePendingForkedClones(host);
  assert.equal(host.ledgerUnavailable, false);
  assert.equal(host.storageWarnings.size, 0);
  assert.equal(host.pendingForkedClonePurges.get('deferred.vscdb')?.has(4), true);

  // 硬错误：锁死 ledgerUnavailable 并写入 storageWarnings
  host.ledger.purgeForkedClones = async () => {
    throw new Error('SQLITE_IOERR: disk write failed');
  };
  await purgePendingForkedClones(host);
  assert.equal(host.ledgerUnavailable, true);
  assert.equal(host.storageWarnings.size, 1);
});

test('saveUsageLedger: 落盘事件/收据/印记、增量回填锁、deferred 推迟与硬错误', async () => {
  const { host, calls } = createMockHost();
  const ev1 = makeEvent({ event_key: 'ev-save-1' });
  const receipt1 = {
    source_id: 'src-1',
    mtime_ms: 1000,
    size: 2048,
    wal_mtime_ms: 0,
    wal_size: 0,
    projection_version: USAGE_PROJECTION_VERSION,
    committed_at: 1_750_000_000,
  };

  // 无脏数据时早退
  let saveCalls = 0;
  host.ledger.save = async () => {
    saveCalls += 1;
    return { locksWritten: 0 };
  };
  await saveUsageLedger(host);
  assert.equal(saveCalls, 0);

  // 正常落盘并应用 writtenLocks
  host.usageLedgerDirty = true;
  host.pendingLedgerEvents.set('ev-save-1', ev1);
  host.pendingLocalSourceReceipts.set('src-1', receipt1);
  host.ledger.save = async (pending, opts) => {
    saveCalls += 1;
    assert.equal(pending.length, 1);
    assert.equal(opts.archivedFileStamp, 'stamp-v1');
    assert.equal(opts.localSourceReceipts.length, 1);
    return {
      locksWritten: 1,
      writtenLocks: { 'ev-save-1': { usd: 0.42, price: makePrice() } },
      ledgerState: { instanceId: 'inst-save', maxSeq: 20, rateRevision: 4, eventsCount: 11 },
    };
  };

  await saveUsageLedger(host, undefined, 'stamp-v1');
  assert.equal(saveCalls, 1);
  assert.equal(host.committedArchivedFileStamp, 'stamp-v1');
  assert.equal(host.pendingLedgerEvents.size, 0);
  assert.equal(host.pendingLocalSourceReceipts.size, 0);
  assert.equal(host.committedLocalSourceReceipts.get('src-1'), receipt1);
  assert.equal(host.usageLedgerDirty, false);
  assert.equal(host.loadedLedgerFileIdentity, 'dev:1:ino:2');
  assert.equal(host.loadedLedgerMaxSeq, 20);
  assert.equal(calls.applyIncrementalWrittenLocks.length, 1);
  assert.equal(host.rateLocks['ev-save-1'].usd, 0.42);

  // 无 res.ledgerState 与无 writtenLocks 时走回退路径
  host.usageLedgerDirty = true;
  host.pendingLedgerEvents.set('ev-save-2', makeEvent({ event_key: 'ev-save-2' }));
  host.ledger.save = async () => ({ locksWritten: 2 });
  host.ledger.ledgerState = async () => ({
    instanceId: 'inst-fallback',
    maxSeq: 25,
    rateRevision: 5,
    eventsCount: 12,
  });
  await saveUsageLedger(host);
  assert.equal(host.loadedLedgerInstanceId, 'inst-fallback');
  assert.equal(calls.syncInMemoryRateLocks, 1);

  // deferred v3 migration 保持脏标志与队列，不置 unavailable
  host.usageLedgerDirty = true;
  host.pendingLedgerEvents.set('ev-save-3', makeEvent({ event_key: 'ev-save-3' }));
  host.ledger.save = async () => {
    throw new Error('UPDATE_PENDING: ledger migration deferred');
  };
  await saveUsageLedger(host);
  assert.equal(host.usageLedgerDirty, true);
  assert.equal(host.pendingLedgerEvents.has('ev-save-3'), true);
  assert.equal(host.ledgerUnavailable, false);

  // 硬错误置 ledgerUnavailable 并记录警告
  host.ledger.save = async () => {
    throw new Error('SQLITE_FULL');
  };
  await saveUsageLedger(host);
  assert.equal(host.ledgerUnavailable, true);
  assert.equal(host.storageWarnings.size, 1);
});

test('captureCurrentActiveSessions: 活跃窗口过滤、单库失败容错、清除克隆与大账本清理', async () => {
  const nowMs = Date.now();
  const scanned = [];
  const { host, calls } = createMockHost({
    largeLedger: true,
    usageLedgerDirty: true,
    discoverDatabaseFiles: async () => [
      '/Users/demo/recent.vscdb',
      '/Users/demo/stale-cached.vscdb',
      '/Users/demo/uncached-old.vscdb',
      '/Users/demo/broken.vscdb',
    ],
    scanDatabaseEvents: async (dbPath, bypassCache) => {
      scanned.push({ dbPath, bypassCache });
      if (dbPath.endsWith('broken.vscdb')) {
        throw new Error('corrupt sqlite');
      }
      if (dbPath.endsWith('recent.vscdb')) {
        return {
          events: [makeEvent({ event_key: 'r1' }), makeEvent({ event_key: 'r2' })],
          generationsScanned: 2,
          skippedLargeRecords: 0,
          excludedForkedGenIndices: [4],
        };
      }
      return {
        events: [makeEvent({ event_key: 'u1' })],
        generationsScanned: 1,
        skippedLargeRecords: 0,
      };
    },
  });

  host.discoveredStats.set('/Users/demo/recent.vscdb', { mtimeMs: nowMs - 5 * 60_000, walMtimeMs: 0 });
  host.discoveredStats.set('/Users/demo/stale-cached.vscdb', {
    mtimeMs: nowMs - 60 * 60_000,
    walMtimeMs: nowMs - 45 * 60_000,
  });
  host.discoveredStats.set('/Users/demo/uncached-old.vscdb', {
    mtimeMs: nowMs - 90 * 60_000,
    walMtimeMs: 0,
  });
  host.discoveredStats.set('/Users/demo/broken.vscdb', { mtimeMs: nowMs - 10_000, walMtimeMs: 0 });

  host.fileCache.set('/Users/demo/recent.vscdb', { mtimeMs: 1, size: 1, walMtimeMs: 0, walSize: 0, events: [] });
  host.fileCache.set('/Users/demo/stale-cached.vscdb', { mtimeMs: 1, size: 1, walMtimeMs: 0, walSize: 0, events: [] });
  host.fileCache.set('/Users/demo/broken.vscdb', { mtimeMs: 1, size: 1, walMtimeMs: 0, walSize: 0, events: [] });

  const result = await captureCurrentActiveSessions(host, {
    id: 'acc-1',
    email: 'alice@example.invalid',
  });

  assert.deepEqual(result, { captured: 3 });
  assert.deepEqual(calls.setCurrentAccountContext, [{ id: 'acc-1', email: 'alice@example.invalid' }]);
  assert.equal(calls.loadPersistentFileCache, 1);
  assert.equal(calls.loadUsageLedger, 1);
  assert.deepEqual(scanned.map((s) => s.dbPath).sort(), [
    '/Users/demo/broken.vscdb',
    '/Users/demo/recent.vscdb',
    '/Users/demo/uncached-old.vscdb',
  ]);
  assert.ok(scanned.every((s) => s.bypassCache === true));
  assert.equal(calls.purgePendingForkedClones, 1);
  assert.equal(calls.saveUsageLedger, 1);
  assert.equal(calls.clearLedgerEventsMap, 1);
  assert.equal(calls.invalidateCache, 1);
});

test('setSummaryCacheEntryOnState 与 touchCustomSummaryCacheOrderOnState: LRU 淘汰与 pinned 快照保护', () => {
  const { state } = createCacheState();
  const future = Date.now() + 60_000;

  // 非 custom 键不受 touchCustomSummaryCacheOrderOnState 影响
  setSummaryCacheEntryOnState(state, 'all|local', makeSummary('snap-default'), future, undefined, {
    diskFingerprint: 'fp-1',
    pinnedAtMs: 12345,
  });
  touchCustomSummaryCacheOrderOnState(state, 'all|local');
  assert.equal(state.customSummaryKeysOrder.length, 0);
  assert.equal(state.cachedSummariesByAccount.get('all|local').diskFingerprint, 'fp-1');
  assert.equal(state.cachedSummariesByAccount.get('all|local').pinnedAtMs, 12345);

  // 填满 MAX_CUSTOM_SUMMARY_CACHE_ENTRIES，再 touch 最旧的 key-0，使 key-1 成为淘汰目标
  for (let i = 0; i < MAX_CUSTOM_SUMMARY_CACHE_ENTRIES; i += 1) {
    const key = `all|local|custom:2026-12-0${i + 1}`;
    const snapId = `snap-${i}`;
    state.lastAggregationKeysByAccount.set(key, `agg-${i}`);
    state.snapshots.set(snapId, { expires: future, pins: i === 2 ? 1 : 0 });
    setSummaryCacheEntryOnState(state, key, makeSummary(snapId), future);
  }

  touchCustomSummaryCacheOrderOnState(state, 'all|local|custom:2026-12-01');
  assert.equal(state.customSummaryKeysOrder.at(-1), 'all|local|custom:2026-12-01');

  // 插入第 9 个：应淘汰 key-1（unpinned，快照一同清理）
  setSummaryCacheEntryOnState(state, 'all|local|custom:2026-12-10', makeSummary('snap-9'), future);
  assert.equal(state.customSummaryKeysOrder.length, MAX_CUSTOM_SUMMARY_CACHE_ENTRIES);
  assert.equal(state.cachedSummariesByAccount.has('all|local|custom:2026-12-02'), false);
  assert.equal(state.lastAggregationKeysByAccount.has('all|local|custom:2026-12-02'), false);
  assert.equal(state.snapshots.has('snap-1'), false);

  // 再插入第 10 个：淘汰 key-2（pinned = 1，快照必须保留）
  setSummaryCacheEntryOnState(state, 'all|local|custom:2026-12-11', makeSummary('snap-10'), future);
  assert.equal(state.cachedSummariesByAccount.has('all|local|custom:2026-12-03'), false);
  assert.equal(state.snapshots.has('snap-2'), true);
});

test('buildLargeLedgerAggregationKeyForState: 去重排序 liveFiles 并感知上下文变化', () => {
  const { state } = createCacheState();
  const pricing = { 'gemini-3.8-flash': makePrice() };

  const keyA = buildLargeLedgerAggregationKeyForState(state, 'rev-1', 'win-1', pricing, 'all', 'local', 0, 'none', [
    '/b.db',
    '/a.db',
    '/b.db',
    '   ',
    '',
  ]);
  const keyB = buildLargeLedgerAggregationKeyForState(state, 'rev-1', 'win-1', pricing, 'all', 'local', 0, 'none', [
    '/a.db',
    '/b.db',
  ]);
  assert.equal(keyA, keyB);
  assert.deepEqual(JSON.parse(keyA).at(-1), ['/a.db', '/b.db']);

  state.remoteSyncRevision = 2;
  const keyC = buildLargeLedgerAggregationKeyForState(state, 'rev-1', 'win-1', pricing, 'all', 'local', 0, 'none', [
    '/a.db',
    '/b.db',
  ]);
  assert.notEqual(keyA, keyC);
});

test('setFileCacheEntryOnState 与 compactFileCacheForLargeLedgerOnState: 超 50,000 事件压缩、淘汰与守卫', () => {
  const { state, committedSourceIds } = createCacheState({
    largeLedger: true,
    largeLedgerBaselinePresent: true,
    ledgerUnavailable: false,
  });
  committedSourceIds.add('src-committed');

  const bigEvents = Array.from({ length: 30_000 }, (_, i) =>
    makeEvent({ event_key: `e-${i}`, source_id: 'src-committed' }),
  );
  const uncommittedEvents = Array.from({ length: 25_000 }, (_, i) =>
    makeEvent({ event_key: `u-${i}`, source_id: 'src-uncommitted' }),
  );

  // 先塞入两个累计 55,000 事件的条目
  setFileCacheEntryOnState(state, '/Users/demo/committed.vscdb', {
    mtimeMs: 100,
    size: 1000,
    walMtimeMs: 0,
    walSize: 0,
    events: bigEvents,
    generationsScanned: 30_000,
    skippedLargeRecords: 0,
    projectionVersion: USAGE_PROJECTION_VERSION,
  });
  setFileCacheEntryOnState(state, '/Users/demo/uncommitted.vscdb', {
    mtimeMs: 100,
    size: 1000,
    walMtimeMs: 0,
    walSize: 0,
    events: uncommittedEvents,
    generationsScanned: 25_000,
    skippedLargeRecords: 0,
    projectionVersion: USAGE_PROJECTION_VERSION,
  });
  assert.equal(state.totalCachedEvents, 55_000);

  // 插入第 3 个条目触发 > 50,000 压缩：committed 被压缩为 ledgerFlushed=true，uncommitted 因总额已降到 <= 50,000 保留
  setFileCacheEntryOnState(state, '/Users/demo/new.vscdb', {
    mtimeMs: 200,
    size: 500,
    walMtimeMs: 0,
    walSize: 0,
    events: [makeEvent({ event_key: 'n-1', source_id: 'src-new' })],
    generationsScanned: 1,
    skippedLargeRecords: 0,
    projectionVersion: USAGE_PROJECTION_VERSION,
  });

  const compactedEntry = state.fileCache.get('/Users/demo/committed.vscdb');
  assert.equal(compactedEntry.ledgerFlushed, true);
  assert.equal(compactedEntry.events.length, 0);
  assert.equal(compactedEntry.sourceId, 'src-committed');
  assert.equal(state.fileCacheDirty, true);
  assert.equal(state.totalCachedEvents, 25_001);

  // 非 largeLedger 模式下超过 50,000 直接淘汰而非压缩
  const { state: smallState } = createCacheState({ largeLedger: false });
  smallState.fileCache.set('/Users/demo/old.vscdb', {
    mtimeMs: 1,
    size: 10,
    walMtimeMs: 0,
    walSize: 0,
    events: Array.from({ length: 50_001 }, (_, i) => makeEvent({ event_key: `s-${i}` })),
    generationsScanned: 50_001,
    skippedLargeRecords: 0,
    projectionVersion: USAGE_PROJECTION_VERSION,
  });
  smallState.totalCachedEvents = 50_001;
  setFileCacheEntryOnState(smallState, '/Users/demo/next.vscdb', {
    mtimeMs: 2,
    size: 10,
    walMtimeMs: 0,
    walSize: 0,
    events: [makeEvent({ event_key: 'next-1' })],
    generationsScanned: 1,
    skippedLargeRecords: 0,
    projectionVersion: USAGE_PROJECTION_VERSION,
  });
  assert.equal(smallState.fileCache.has('/Users/demo/old.vscdb'), false);
  assert.equal(smallState.totalCachedEvents, 1);

  // compactFileCacheForLargeLedgerOnState 守卫测试
  const { state: guardState, committedSourceIds: guardCommitted } = createCacheState({
    largeLedger: false,
    largeLedgerBaselinePresent: true,
    ledgerUnavailable: false,
  });
  guardCommitted.add('src-ok');
  guardCommitted.add('src-skip-large');
  guardCommitted.add('src-error');

  guardState.fileCache.set('/Users/demo/ok.vscdb', {
    mtimeMs: 1,
    size: 100,
    walMtimeMs: 0,
    walSize: 0,
    events: [makeEvent({ source_id: 'src-ok' })],
    generationsScanned: 1,
    skippedLargeRecords: 0,
    projectionVersion: USAGE_PROJECTION_VERSION,
  });
  guardState.fileCache.set('/Users/demo/skipped.vscdb', {
    mtimeMs: 1,
    size: 100,
    walMtimeMs: 0,
    walSize: 0,
    events: [makeEvent({ source_id: 'src-skip-large' })],
    generationsScanned: 1,
    skippedLargeRecords: 2,
    projectionVersion: USAGE_PROJECTION_VERSION,
  });
  guardState.fileCache.set('/Users/demo/errored.vscdb', {
    mtimeMs: 1,
    size: 100,
    walMtimeMs: 0,
    walSize: 0,
    events: [makeEvent({ source_id: 'src-error' })],
    generationsScanned: 1,
    skippedLargeRecords: 0,
    hasError: true,
    projectionVersion: USAGE_PROJECTION_VERSION,
  });
  guardState.fileCache.set('/Users/demo/uncommitted.vscdb', {
    mtimeMs: 1,
    size: 100,
    walMtimeMs: 0,
    walSize: 0,
    events: [makeEvent({ source_id: 'src-not-committed' })],
    generationsScanned: 1,
    skippedLargeRecords: 0,
    projectionVersion: USAGE_PROJECTION_VERSION,
  });
  guardState.totalCachedEvents = 4;

  // !largeLedger 时早退
  compactFileCacheForLargeLedgerOnState(guardState);
  assert.equal(guardState.fileCacheDirty, false);

  // ledgerUnavailable 时早退
  guardState.largeLedger = true;
  guardState.ledgerUnavailable = true;
  compactFileCacheForLargeLedgerOnState(guardState);
  assert.equal(guardState.fileCacheDirty, false);

  // !largeLedgerBaselinePresent 时早退
  guardState.ledgerUnavailable = false;
  guardState.largeLedgerBaselinePresent = false;
  compactFileCacheForLargeLedgerOnState(guardState);
  assert.equal(guardState.fileCacheDirty, false);

  // 全部条件满足：仅 ok.vscdb 被压缩
  guardState.largeLedgerBaselinePresent = true;
  compactFileCacheForLargeLedgerOnState(guardState);
  assert.equal(guardState.fileCacheDirty, true);
  assert.equal(guardState.fileCache.get('/Users/demo/ok.vscdb').ledgerFlushed, true);
  assert.equal(guardState.fileCache.get('/Users/demo/ok.vscdb').events.length, 0);
  assert.equal(guardState.fileCache.get('/Users/demo/skipped.vscdb').events.length, 1);
  assert.equal(guardState.fileCache.get('/Users/demo/errored.vscdb').events.length, 1);
  assert.equal(guardState.fileCache.get('/Users/demo/uncommitted.vscdb').events.length, 1);
  assert.equal(guardState.totalCachedEvents, 3);
});

test('normalizeArchivedDbKeyPath: POSIX/Windows 分隔符、最右目录匹配与默认兜底', () => {
  assert.deepEqual(normalizeArchivedDbKeyPath('/Users/demo/.gemini/antigravity/conversations/a.pb'), {
    key: 'antigravity/a.pb',
    dirName: 'antigravity',
  });
  assert.deepEqual(normalizeArchivedDbKeyPath('C:\\Users\\demo\\.gemini\\antigravity-cli\\sessions\\cli.pb'), {
    key: 'antigravity-cli/cli.pb',
    dirName: 'antigravity-cli',
  });
  // 外层目录偶然同名时选择最右合法目录段
  assert.deepEqual(normalizeArchivedDbKeyPath('/Users/demo/antigravity/backup/antigravity-cli/nested/s1.pb'), {
    key: 'antigravity-cli/s1.pb',
    dirName: 'antigravity-cli',
  });
  assert.deepEqual(normalizeArchivedDbKeyPath('/Users/demo/antigravity-cli/mirror/antigravity/s2.pb'), {
    key: 'antigravity/s2.pb',
    dirName: 'antigravity',
  });
  // 无合法目录段时兜底为 antigravity/<basename>
  assert.deepEqual(normalizeArchivedDbKeyPath('/Users/demo/other/custom.pb'), {
    key: 'antigravity/custom.pb',
    dirName: 'antigravity',
  });
});

test('invalidateUnresolvedModelCacheOnState: 清理占位符与非规范前缀模型并触发缓存失效', () => {
  const { state, calls } = createCacheState();
  state.fileCache.set('/Users/demo/clean.vscdb', {
    mtimeMs: 1,
    size: 10,
    walMtimeMs: 0,
    walSize: 0,
    events: [makeEvent({ model: 'gemini-3.8-flash' })],
    generationsScanned: 1,
    skippedLargeRecords: 0,
  });
  state.fileCache.set('/Users/demo/placeholder.vscdb', {
    mtimeMs: 2,
    size: 10,
    walMtimeMs: 0,
    walSize: 0,
    events: [makeEvent({ model: 'MODEL_PLACEHOLDER_M669' }), makeEvent({ model: 'gemini-3.8-flash' })],
    generationsScanned: 2,
    skippedLargeRecords: 0,
  });
  state.fileCache.set('/Users/demo/prefixed.vscdb', {
    mtimeMs: 3,
    size: 10,
    walMtimeMs: 0,
    walSize: 0,
    events: [makeEvent({ model: 'publishers/google/models/gemini-4-carbon' })],
    generationsScanned: 1,
    skippedLargeRecords: 0,
  });
  state.totalCachedEvents = 4;

  const removed = invalidateUnresolvedModelCacheOnState(state);
  assert.equal(removed, 2);
  assert.equal(state.fileCache.has('/Users/demo/clean.vscdb'), true);
  assert.equal(state.fileCache.has('/Users/demo/placeholder.vscdb'), false);
  assert.equal(state.fileCache.has('/Users/demo/prefixed.vscdb'), false);
  assert.equal(state.totalCachedEvents, 1);
  assert.equal(state.fileCacheDirty, true);
  assert.equal(calls.clearSummaryCache, 1);
  assert.equal(calls.invalidateScanBaselines, 1);

  // 再次调用无失效项时不再触发回调
  const removedAgain = invalidateUnresolvedModelCacheOnState(state);
  assert.equal(removedAgain, 0);
  assert.equal(calls.clearSummaryCache, 1);
});

test('pruneSnapshotsOnState 与 releaseSnapshotOnState: 清理过期/超额未固定快照并保护活跃快照', () => {
  const { state } = createCacheState();
  const now = Date.now();
  const future = now + 60_000;

  // 过期快照一律删除（即使 pins > 0）
  state.snapshots.set('expired-pinned', { expires: now - 1000, pins: 2 });
  // 活跃 summary 引用的快照受保护
  state.snapshots.set('active-ref', { expires: future, pins: 0 });
  state.cachedSummariesByAccount.set('all|local', {
    data: makeSummary('active-ref'),
    expiresAt: future,
  });
  // pinned 快照受保护
  state.snapshots.set('pinned-snap', { expires: future, pins: 1 });

  // 填充 18 个未固定、未引用快照，使总数超过 maxUnpinned (16)
  for (let i = 0; i < 18; i += 1) {
    state.snapshots.set(`unpinned-${i}`, { expires: future, pins: 0 });
  }

  pruneSnapshotsOnState(state);
  assert.equal(state.snapshots.has('expired-pinned'), false);
  assert.equal(state.snapshots.has('active-ref'), true);
  assert.equal(state.snapshots.has('pinned-snap'), true);
  assert.equal(state.snapshots.size, 16);

  // releaseSnapshotOnState 递减 pins 并延长过期时间
  releaseSnapshotOnState(state, 'pinned-snap');
  assert.equal(state.snapshots.get('pinned-snap').pins, 0);
  assert.ok(state.snapshots.get('pinned-snap').expires >= now + 500_000);
});
