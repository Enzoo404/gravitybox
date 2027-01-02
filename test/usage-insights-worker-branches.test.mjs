import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  buildLocalYearCaseSql,
  clearInsightsFacetCacheForDb,
  clearInsightsFacetCacheForTests,
  getOrLoadGlobalInsightsFacets,
} from '../dist/usage/worker-insights-facet-cache.js';
import { preloadInsightsMetaFromIndex } from '../dist/usage/worker-insights-preload.js';
import {
  createPreWindowCandidateCollector,
  probePreWindowPromptSessionKeys,
  probePreWindowPromptSessionKeysFromCollector,
} from '../dist/usage/worker-insights-prewindow.js';
import {
  handleLoadQuotaSnapshotsOp,
  handleQueryAnnualReportOp,
  handleQueryInsightsOp,
} from '../dist/usage/worker-insights-query.js';
import { streamInsightEventSamples } from '../dist/usage/worker-insights-stream.js';
import { resolveActiveEventsSource } from '../dist/usage/ledger-schema-v3.js';
import { handleSaveOp } from '../dist/usage/worker-ops-save.js';
import { ensureLedgerSchemaInitialized } from '../dist/usage/worker-validation.js';
import { createSandbox } from './helpers/sandbox.mjs';

const TEST_PRICES = {
  'claude-sonnet-4-5': {
    model: 'claude-sonnet-4-5',
    input: 3,
    output: 15,
    cached: 0.3,
    cacheWrite: 3.75,
  },
};

function wrapDbWithoutReturnArrays(db) {
  return new Proxy(db, {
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
}

test('worker-insights-query: uninitialized/unsupported DB versions and non-indexed v2 fallback scope rollup', async (t) => {
  const sandbox = await createSandbox(t, 'gb-wiq-branches-');
  const emptyDb = new DatabaseSync(join(sandbox.dir, 'empty.sqlite'));
  sandbox.register(() => emptyDb.close());

  // Partial/uninitialized DB (user_version = 0)
  assert.deepEqual(handleLoadQuotaSnapshotsOp(emptyDb, 0, {}), []);
  const emptyInsights = handleQueryInsightsOp(emptyDb, { range: '30d', nowMs: Date.UTC(2026, 5, 15, 12, 0, 0) });
  assert.equal(emptyInsights.meta.total_requests, 0);
  const emptyAnnual = handleQueryAnnualReportOp(emptyDb, { year: 2026, nowMs: Date.UTC(2026, 5, 15, 12, 0, 0) });
  assert.equal(emptyAnnual.totals.total_requests, 0);

  // Unsupported schema version (user_version = 99)
  emptyDb.exec('PRAGMA user_version = 99;');
  assert.throws(() => handleLoadQuotaSnapshotsOp(emptyDb, 99, {}));
  assert.throws(() => handleQueryInsightsOp(emptyDb, { range: '30d' }));
  assert.throws(() => handleQueryAnnualReportOp(emptyDb, { year: 2026 }));

  // Frozen v2 DB without event_index: exercises createFallbackScopeAccumulator + v2 fallback stream (corrupt JSON & synthetic skip)
  const v2Path = join(sandbox.dir, 'v2-no-index.sqlite');
  const v2Db = new DatabaseSync(v2Path);
  sandbox.register(() => v2Db.close());
  v2Db.exec(`
    PRAGMA user_version = 2;
    CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp INTEGER, account_id TEXT, model TEXT, payload TEXT, observed_at INTEGER);
    CREATE TABLE event_revisions(seq INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT, timestamp INTEGER, payload TEXT);
  `);
  const nowSec = Math.floor(Date.UTC(2026, 5, 15, 12, 0, 0) / 1000);
  const ins = v2Db.prepare('INSERT INTO events VALUES(?, ?, ?, ?, ?, ?)');
  ins.run(
    'v2-local-1',
    nowSec - 1200,
    'acc-1',
    'claude-sonnet-4-5',
    JSON.stringify({
      event_key: 'v2-local-1',
      timestamp_seconds: nowSec - 1200,
      account_id: 'acc-1',
      account_email: 'u@example.invalid',
      environment_kind: 'local',
      environment_id: 'local',
      model: 'claude-sonnet-4-5',
      input_tokens: 500,
      output_tokens: 100,
      cached_tokens: 200,
      total_tokens: 800,
      db_file: 'conv.db',
      trajectory_id: 't-local',
    }),
    nowSec,
  );
  ins.run(
    'v2-local-2',
    nowSec - 900,
    'acc-1',
    'claude-sonnet-4-5',
    JSON.stringify({
      event_key: 'v2-local-2',
      timestamp_seconds: nowSec - 900,
      account_id: 'acc-1',
      account_email: 'u@example.invalid',
      environment_kind: 'local',
      environment_id: 'local',
      model: 'claude-sonnet-4-5',
      input_tokens: 300,
      output_tokens: 50,
      cached_tokens: 100,
      total_tokens: 450,
      db_file: 'conv.db',
      trajectory_id: 't-local',
    }),
    nowSec,
  );
  ins.run(
    'v2-ssh-1',
    nowSec - 600,
    'acc-1',
    'claude-sonnet-4-5',
    JSON.stringify({
      event_key: 'v2-ssh-1',
      timestamp_seconds: nowSec - 600,
      account_id: 'acc-1',
      account_email: 'u@example.invalid',
      environment_kind: 'ssh',
      environment_id: 'ssh:gpu-1',
      environment_label: 'gpu-1',
      model: 'claude-sonnet-4-5',
      input_tokens: 200,
      output_tokens: 50,
      cached_tokens: 0,
      total_tokens: 250,
      source_id: 'ssh-src-1',
      trajectory_id: 't-ssh',
    }),
    nowSec,
  );
  // Synthetic recovered DB row must be skipped safely during v2 fallback query
  ins.run(
    'v2-synth',
    nowSec - 400,
    'acc-1',
    'claude-sonnet-4-5',
    JSON.stringify({
      event_key: 'v2-synth',
      timestamp_seconds: nowSec - 400,
      model: 'claude-sonnet-4-5',
      total_tokens: 999,
      db_file: 'recovered_session.db',
    }),
    nowSec,
  );

  const insights = handleQueryInsightsOp(
    v2Db,
    { range: '30d', nowMs: nowSec * 1000, includeScopeRollup: true },
    v2Path,
  );
  assert.equal(insights.meta.total_requests, 3);
  assert.equal(insights._scope_rollup.accounts.length, 1);
  assert.equal(insights._scope_rollup.accounts[0].total_tokens, 1500);
  assert.equal(insights._scope_rollup.environments.length, 2);

  const annual = handleQueryAnnualReportOp(
    v2Db,
    { year: 2026, nowMs: nowSec * 1000, includeScopeRollup: true },
    v2Path,
  );
  assert.equal(annual.totals.total_requests, 3);
  assert.equal(annual._scope_rollup.environments.length, 2);

  // Corrupt JSON payload row is skipped cleanly by direct streamInsightEventSamples fallback
  ins.run('v2-corrupt', nowSec - 500, 'acc-1', 'claude-sonnet-4-5', '{broken-json', nowSec);
  const streamedV2 = [];
  streamInsightEventSamples(v2Db, (s) => streamedV2.push(s.model), { useIndex: false, orderBySessionGroup: false });
  assert.equal(streamedV2.length, 3);
});

test('worker-insights-prewindow & stream: legacy no-traj-index hints, rescan fallback, object-mode fallback, and facet cache LRU/eviction', async (t) => {
  const sandbox = await createSandbox(t, 'gb-wip-branches-');
  const dbPath = join(sandbox.dir, 'ledger.sqlite');
  const db = new DatabaseSync(dbPath);
  ensureLedgerSchemaInitialized(db);
  sandbox.register(() => {
    clearInsightsFacetCacheForTests();
    db.close();
  });

  const nowSec = Math.floor(Date.UTC(2026, 5, 15, 12, 0, 0) / 1000);
  const cutoff = nowSec - 10 * 86400;
  const asOf = nowSec + 1;

  handleSaveOp(
    db,
    dbPath,
    [
      // Trajectory matched via db_file hint when events_active_traj_time is dropped
      {
        event_key: 'hint-db-pre',
        source_id: 'src-h1',
        generation_index: 1,
        db_file: 'hint-file.db',
        trajectory_id: 'traj-hint-db',
        model: 'claude-sonnet-4-5',
        input_tokens: 100,
        output_tokens: 20,
        cached_tokens: 0,
        total_tokens: 120,
        timestamp_seconds: cutoff - 7200,
        account_id: 'acc-1',
        account_email: 'u@example.invalid',
      },
      {
        event_key: 'hint-db-win',
        source_id: 'src-h1',
        generation_index: 2,
        db_file: 'hint-file.db',
        trajectory_id: 'traj-hint-db',
        model: 'claude-sonnet-4-5',
        input_tokens: 100,
        output_tokens: 20,
        cached_tokens: 50,
        total_tokens: 170,
        timestamp_seconds: nowSec - 600,
        account_id: 'acc-1',
        account_email: 'u@example.invalid',
      },
      // Trajectory matched via source_id hint when db_file differs
      {
        event_key: 'hint-src-pre',
        source_id: 'src-hint-only',
        generation_index: 1,
        db_file: 'old.db',
        trajectory_id: 'traj-hint-src',
        model: 'claude-sonnet-4-5',
        input_tokens: 100,
        output_tokens: 20,
        cached_tokens: 0,
        total_tokens: 120,
        timestamp_seconds: cutoff - 7200,
        account_id: 'acc-1',
        account_email: 'u@example.invalid',
      },
      {
        event_key: 'hint-src-win',
        source_id: 'src-hint-only',
        generation_index: 2,
        db_file: 'new.db',
        trajectory_id: 'traj-hint-src',
        model: 'claude-sonnet-4-5',
        input_tokens: 100,
        output_tokens: 20,
        cached_tokens: 50,
        total_tokens: 170,
        timestamp_seconds: nowSec - 500,
        account_id: 'acc-1',
        account_email: 'u@example.invalid',
      },
      // Trajectory with neither matching db_file nor source_id -> falls through to remainingTids IN (...)
      {
        event_key: 'hint-rem-pre',
        source_id: 'src-rem-old',
        generation_index: 1,
        db_file: 'rem-old.db',
        trajectory_id: 'traj-rem-in',
        model: 'claude-sonnet-4-5',
        input_tokens: 100,
        output_tokens: 20,
        cached_tokens: 0,
        total_tokens: 120,
        timestamp_seconds: cutoff - 7200,
        account_id: 'acc-1',
        account_email: 'u@example.invalid',
      },
      {
        event_key: 'hint-rem-win',
        source_id: 'src-rem-new',
        generation_index: 2,
        db_file: 'rem-new.db',
        trajectory_id: 'traj-rem-in',
        model: 'claude-sonnet-4-5',
        input_tokens: 100,
        output_tokens: 20,
        cached_tokens: 50,
        total_tokens: 170,
        timestamp_seconds: nowSec - 400,
        account_id: 'acc-1',
        account_email: 'u@example.invalid',
      },
    ],
    { billingPrices: TEST_PRICES },
    () => [],
  );

  // Drop events_active_traj_time to exercise legacy read-only v3 hint probing + remainingTids IN (...)
  db.exec('DROP INDEX IF EXISTS events_active_traj_time;');
  const legacyPreKeys = new Set();
  probePreWindowPromptSessionKeys({
    conn: db,
    srcTable: 'events',
    isV3: true,
    activeNonSynth: 'is_superseded = 0 AND is_synthetic = 0',
    cutoff,
    asOfExclusiveSec: asOf,
    fullFiltClauses: [],
    fullFiltParams: [],
    preWindowPromptSessionKeys: legacyPreKeys,
  });
  assert.equal(legacyPreKeys.size, 3);

  // Trigger needsInWindowRescan on deferred collector (SSH row with empty env_id & env_label: undefined)
  const rescanCollector = createPreWindowCandidateCollector(true, false);
  rescanCollector.addRow({
    account_id: 'acc-1',
    account_email_lower: 'u@example.invalid',
    env_kind: 'ssh',
    env_id: '',
    trajectory_id: 'traj-hint-db',
    source_id: '',
    db_file: '',
  });
  assert.equal(rescanCollector.needsInWindowRescan, true);
  const rescanKeys = new Set();
  probePreWindowPromptSessionKeysFromCollector(
    db,
    {
      srcTable: 'events',
      isV3: true,
      activeNonSynth: 'is_superseded = 0 AND is_synthetic = 0',
      cutoff,
      asOfExclusiveSec: asOf,
      fullFiltClauses: [],
      fullFiltParams: [],
    },
    rescanCollector,
    rescanKeys,
  );
  assert.equal(rescanKeys.size, 3);

  // Exercise object-mode fallback (!setReturnArrays) in both streamInsightEventSamples and prewindow probe
  const noArrayDb = wrapDbWithoutReturnArrays(db);
  const streamedObjMode = [];
  streamInsightEventSamples(noArrayDb, (s) => streamedObjMode.push({ ts: s.timestamp, model: s.model }), {
    useIndex: true,
    orderBySessionGroup: true,
    projectionMode: 'insights',
    reuseSampleObject: true,
  });
  assert.equal(streamedObjMode.length, 6);
  const preObjKeys = new Set();
  probePreWindowPromptSessionKeys({
    conn: noArrayDb,
    srcTable: 'events',
    isV3: true,
    activeNonSynth: 'is_superseded = 0 AND is_synthetic = 0',
    cutoff,
    asOfExclusiveSec: asOf,
    fullFiltClauses: [],
    fullFiltParams: [],
    preWindowPromptSessionKeys: preObjKeys,
  });
  assert.equal(preObjKeys.size, 3);

  // Exercise worker-insights-facet-cache branches: >80 year span strftime fallback, coversAllRows=false, >8 LRU eviction, clear helpers
  const src = resolveActiveEventsSource(db);
  const wideSpan = buildLocalYearCaseSql(db, src.table, src.nonSyntheticActiveCond(), asOf, {
    minTs: Math.floor(Date.UTC(2020, 0, 2) / 1000),
    maxTs: Math.floor(Date.UTC(2100, 11, 20) / 1000),
  });
  assert.equal(wideSpan.hasRows, true);

  // Partial asOfExclusiveSec (coversAllRows === false) + >8 path cache entries triggering LRU eviction
  clearInsightsFacetCacheForDb();
  for (let i = 0; i < 10; i++) {
    const fakePath = join(sandbox.dir, `nonexistent-${i}.sqlite`);
    const res = getOrLoadGlobalInsightsFacets(db, src, src.nonSyntheticActiveCond(), cutoff + 1, fakePath);
    assert.ok(res.rows.length > 0);
  }
  clearInsightsFacetCacheForDb(join(sandbox.dir, 'nonexistent-0.sqlite'));
  // Memory cache hit path (no dbPath)
  const mem1 = getOrLoadGlobalInsightsFacets(db, src, src.nonSyntheticActiveCond(), asOf);
  const mem2 = getOrLoadGlobalInsightsFacets(db, src, src.nonSyntheticActiveCond(), asOf);
  assert.equal(mem1.rows, mem2.rows);
  // PreloadInsightsMetaFromIndex with explicit account filter exercising non-empty accOnlyFilt path
  const accFiltered = preloadInsightsMetaFromIndex(
    db,
    { accountId: 'acc-1', accountEmail: 'u@example.invalid', includeScopeRollup: true },
    cutoff,
    asOf,
    dbPath,
  );
  assert.equal(accFiltered.windowRowCount, 3);
  assert.ok(accFiltered.scopeRollup);
});
