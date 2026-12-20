import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { UsageLedger } from '../dist/usage-ledger.js';
import { acquireProcessLease } from '../dist/process-lock.js';
import { syncRemoteSessionUsage } from '../dist/remote-usage-sync.js';
import { extractQuotaCycleSnapshots } from '../dist/quota-cycle-snapshots.js';
import {
  InsightsAccumulator,
  containsUnsafePublicPii,
  sanitizePublicModelDisplayName,
  sanitizePublicModelId,
  sanitizePublicPoolDisplayName,
} from '../dist/usage-insights.js';
import { buildInsightEventIndexSelectQuery } from '../dist/usage-aggregate.js';
import { inspectConflictingLegacyRateLocks, revalueLedger } from '../dist/usage-revalue.js';
import { IdempotencyStore } from '../dist/ipc-idempotency.js';
import { UsageStatsManager } from '../dist/usage.js';
import { handleUsageWriteCommand } from '../dist/ipc/handlers/write-usage.js';
import { parseCustomTimeRange } from '../dist/usage-speed.js';
import { readQuotaCycleSnapshotsForInsights } from '../dist/usage/worker-quota-reader.js';
import {
  V3_EVENTS_TABLE_SQL,
  V3_INDEXES_AND_TRIGGERS_SQL,
  V3_SECONDARY_TABLES_SQL,
} from '../dist/usage/ledger-schema-v3.js';
import { rmRetry } from './helpers/sandbox.mjs';

const createdTempDirs = [];
after(async () => {
  for (const dir of createdTempDirs) {
    await rmRetry(dir, { maxRetries: 10, retryDelay: 50 }).catch(() => {});
  }
});

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  createdTempDirs.push(dir);
  return dir;
}

test('P0-01: purgeForkedClones preserves independent canonical event sharing the same legacy_event_key', async (t) => {
  const dir = makeTempDir('gb-p0-01-');
  const ledger = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger.close(1000));

  const sharedLegacyKey = 'shared-legacy-key-01';
  const ts1 = Math.floor(Date.UTC(2026, 5, 1, 10, 0, 0) / 1000);
  const ts2 = Math.floor(Date.UTC(2026, 5, 2, 12, 0, 0) / 1000);
  const prices = {
    'gemini-3-pro': {
      input: 2,
      output: 10,
      cached: 0.2,
      cacheWrite: 0.5,
      provenance: { source: 'test', verification: 'confirmed' },
    },
  };

  // Event A: independent historical canonical event (stored under legacy key directly or distinct canonical key)
  await ledger.save([
    {
      event_key: sharedLegacyKey,
      source_id: 'src_independent',
      db_file: 'independent.db',
      generation_index: 0,
      trajectory_id: 'traj_independent',
      model: 'gemini-3-pro',
      input_tokens: 1000,
      output_tokens: 0,
      cached_tokens: 0,
      total_tokens: 1000,
      timestamp_seconds: ts1,
      account_id: 'acc_a',
      account_email: 'a@example.invalid',
      account_confidence: 'observed',
      environment_kind: 'local',
      environment_id: 'local',
    },
  ], { billingPrices: prices });

  // Event B: forked clone from a different db, timestamp, and trajectory that happens to share legacy_event_key
  await ledger.save([
    {
      event_key: 'canon_fork_clone_1',
      legacy_event_key: sharedLegacyKey,
      source_id: 'src_forked',
      db_file: 'forked.db',
      generation_index: 3,
      trajectory_id: 'traj_forked',
      model: 'gemini-3-pro',
      input_tokens: 500,
      output_tokens: 0,
      cached_tokens: 0,
      total_tokens: 500,
      timestamp_seconds: ts2,
      account_id: 'acc_a',
      account_email: 'a@example.invalid',
      account_confidence: 'observed',
      environment_kind: 'local',
      environment_id: 'local',
    },
  ], { billingPrices: prices });

  while (!(await ledger.backfillEventIndexStep({ batchSize: 100, timeBudgetMs: 2000 })).ready) {}

  // Purge only forked.db generation 3
  const purge1 = await ledger.purgeForkedClones([{ dbFile: 'forked.db', excludedGenIndices: [3] }]);
  assert.equal(purge1.deleted, 1, 'must delete only the targeted forked clone, not the conflicting independent event');

  // Second purge must be idempotent (0 deleted)
  const purge2 = await ledger.purgeForkedClones([{ dbFile: 'forked.db', excludedGenIndices: [3] }]);
  assert.equal(purge2.deleted, 0);

  const db = new DatabaseSync(ledger.path, { readOnly: true });
  try {
    const remaining = db.prepare('SELECT event_key FROM events ORDER BY event_key').all();
    assert.deepEqual(remaining.map(r => r.event_key), [sharedLegacyKey]);
    const remainingActive = db.prepare('SELECT event_key FROM events WHERE is_superseded = 0 ORDER BY event_key').all();
    assert.deepEqual(remainingActive.map(r => r.event_key), [sharedLegacyKey]);
    const remainingLock = db.prepare('SELECT usd FROM rate_locks WHERE event_key = ?').get(sharedLegacyKey);
    assert.ok(remainingLock && Math.abs(Number(remainingLock.usd) - 0.002) < 1e-9, 'independent event rate lock must remain intact');
  } finally {
    db.close();
  }
});

test('P0-02: conflicting independent events sharing legacy_event_key never cross-inherit rate locks across save/aggregate/page/insights/revalue', async (t) => {
  const dir = makeTempDir('gb-p0-02-');
  const ledger = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger.close(1000));

  const sharedLegacyKey = 'shared-legacy-rate-key';
  const tsOld = Math.floor(Date.UTC(2026, 0, 10, 10, 0, 0) / 1000);
  const tsNew = Math.floor(Date.UTC(2026, 5, 10, 10, 0, 0) / 1000);
  const nowSec = Math.floor(Date.UTC(2026, 5, 11, 10, 0, 0) / 1000);

  const oldPrices = {
    'gemini-3-pro': {
      input: 10,
      output: 10,
      cached: 1,
      cacheWrite: 2,
      provenance: { source: 'test-old', verification: 'confirmed' },
    },
  };
  const newPrices = {
    'gemini-3-pro': {
      input: 1,
      output: 1,
      cached: 0.1,
      cacheWrite: 0.2,
      provenance: { source: 'test-new', verification: 'confirmed' },
    },
  };

  // Old independent event locked at $10/M -> 1,000 input tokens = $0.010
  await ledger.save([
    {
      event_key: sharedLegacyKey,
      source_id: 'src_old',
      db_file: 'old.db',
      trajectory_id: 'traj_old',
      model: 'gemini-3-pro',
      input_tokens: 1000,
      output_tokens: 0,
      cached_tokens: 0,
      total_tokens: 1000,
      timestamp_seconds: tsOld,
      account_id: 'acc_a',
      account_email: 'a@example.invalid',
      account_confidence: 'observed',
      environment_kind: 'local',
      environment_id: 'local',
    },
  ], { billingPrices: oldPrices });

  // New independent event sharing legacy_event_key with different db/ts/trajectory -> must lock at $1/M = $0.001
  await ledger.save([
    {
      event_key: 'canon_new_event',
      legacy_event_key: sharedLegacyKey,
      source_id: 'src_new',
      db_file: 'new.db',
      trajectory_id: 'traj_new',
      model: 'gemini-3-pro',
      input_tokens: 1000,
      output_tokens: 0,
      cached_tokens: 0,
      total_tokens: 1000,
      timestamp_seconds: tsNew,
      account_id: 'acc_a',
      account_email: 'a@example.invalid',
      account_confidence: 'observed',
      environment_kind: 'local',
      environment_id: 'local',
    },
  ], { billingPrices: newPrices });

  while (!(await ledger.backfillEventIndexStep({ batchSize: 100, timeBudgetMs: 2000 })).ready) {}

  const db = new DatabaseSync(ledger.path, { readOnly: true });
  try {
    const oldLock = db.prepare('SELECT usd FROM rate_locks WHERE event_key = ?').get(sharedLegacyKey);
    const newLock = db.prepare('SELECT usd FROM rate_locks WHERE event_key = ?').get('canon_new_event');
    assert.ok(Math.abs(Number(oldLock?.usd) - 0.01) < 1e-9, `expected old lock $0.010, got ${oldLock?.usd}`);
    assert.ok(Math.abs(Number(newLock?.usd) - 0.001) < 1e-9, `expected new lock $0.001, got ${newLock?.usd}`);
  } finally {
    db.close();
  }

  // Also test read paths when canon_new_event has no direct lock yet (deleted directly):
  // aggregate/page/insights must NOT silently fall back to the conflicting sharedLegacyKey ($0.010).
  const dbW = new DatabaseSync(ledger.path);
  try {
    dbW.prepare('DELETE FROM rate_locks WHERE event_key = ?').run('canon_new_event');
  } finally {
    dbW.close();
  }

  const insights = await ledger.queryInsights({ range: '30d', accountId: 'acc_a', nowMs: nowSec * 1000, locale: 'en' });
  assert.equal(insights.cards.compute_value.data.total_usd, 0, 'unpriced new event must not inherit conflicting legacy lock in insights');
  assert.equal(insights.cards.compute_value.data.priced_requests, 0);

  const agg = await ledger.aggregate({
    prices: newPrices,
    accounts: [{ id: 'acc_a', email: 'a@example.invalid' }],
    now: nowSec,
  });
  assert.ok(Math.abs(agg.all_time.estimated_usd - 0.011) < 1e-6, `expected $0.010 + $0.001 = $0.011, got ${agg.all_time.estimated_usd}`);
  const page = await ledger.events({
    snapshot: agg.ledger_snapshot,
    period: 'all',
    query: '',
    offset: 0,
    limit: 10,
  });
  const costs = page.rows.map(e => Number(e.estimated_usd)).sort((a, b) => a - b);
  assert.equal(costs.length, 2);
  assert.ok(Math.abs(costs[0] - 0.001) < 1e-9);
  assert.ok(Math.abs(costs[1] - 0.01) < 1e-9);
});

test('P0-03: account filtering matches across aggregate, event page, insights, annual report, and index vs fallback parity', async (t) => {
  const dir = makeTempDir('gb-p0-03-');
  const ledger = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger.close(1000));

  const tsBase = Math.floor(Date.UTC(2026, 5, 10, 10, 0, 0) / 1000);
  const nowMs = Date.UTC(2026, 5, 11, 10, 0, 0);
  const sharedEmail = 'shared@example.invalid';

  await ledger.save([
    // Account A: 200 tokens
    {
      event_key: 'ev_a1',
      source_id: 's1',
      model: 'gemini-3-pro',
      input_tokens: 150,
      output_tokens: 50,
      cached_tokens: 0,
      total_tokens: 200,
      timestamp_seconds: tsBase,
      account_id: 'acc_a',
      account_email: sharedEmail,
      account_confidence: 'observed',
      environment_kind: 'local',
      environment_id: 'local',
    },
    // Account B with same email: 100 tokens
    {
      event_key: 'ev_b1',
      source_id: 's2',
      model: 'gemini-3-pro',
      input_tokens: 80,
      output_tokens: 20,
      cached_tokens: 0,
      total_tokens: 100,
      timestamp_seconds: tsBase + 60,
      account_id: 'acc_b',
      account_email: sharedEmail,
      account_confidence: 'observed',
      environment_kind: 'local',
      environment_id: 'local',
    },
    // Legacy email-only event (empty account_id): 100 tokens
    {
      event_key: 'ev_email_only',
      source_id: 's3',
      model: 'gemini-3-pro',
      input_tokens: 70,
      output_tokens: 30,
      cached_tokens: 0,
      total_tokens: 100,
      timestamp_seconds: tsBase + 120,
      account_email: sharedEmail,
      account_confidence: 'legacy',
      environment_kind: 'local',
      environment_id: 'local',
    },
  ]);

  const accounts = [
    { id: 'acc_a', email: sharedEmail },
    { id: 'acc_b', email: sharedEmail },
  ];

  const checkAllViews = async (label) => {
    const agg = await ledger.aggregate({
      prices: {},
      accountId: 'acc_a',
      accounts,
      now: Math.floor(nowMs / 1000),
    });
    const page = await ledger.events({
      snapshot: agg.ledger_snapshot,
      period: 'all',
      query: '',
      offset: 0,
      limit: 20,
      accountId: 'acc_a',
      targetEmail: sharedEmail,
    });
    const insights = await ledger.queryInsights({
      range: '30d',
      accountId: 'acc_a',
      accountEmail: sharedEmail,
      nowMs,
      locale: 'en',
    });
    const annual = await ledger.queryAnnualReport({
      year: 2026,
      accountId: 'acc_a',
      accountEmail: sharedEmail,
      nowMs,
      locale: 'en',
    });

    assert.equal(agg.all_time.totals.total_tokens, 200, `${label}: aggregate must return 200`);
    assert.equal(page.total, 1, `${label}: event page total must be 1`);
    assert.equal(page.rows[0].total_tokens, 200, `${label}: event page row must be 200`);
    assert.equal(insights.meta.total_tokens, 200, `${label}: insights must return 200`);
    assert.equal(annual.totals.total_tokens, 200, `${label}: annual report must return 200`);
  };

  // 1) Before index is ready (fallback main-table scan)
  await checkAllViews('fallback_no_index');

  // 2) After index backfill completes (columnar index scan)
  while (!(await ledger.backfillEventIndexStep({ batchSize: 100, timeBudgetMs: 2000 })).ready) {}
  await checkAllViews('columnar_index_ready');
});

test('P0-04: SSH sync keeps timestamp_seconds=0 when gen/step timestamps are absent even as lastModifiedTime moves', async () => {
  const t0 = Date.UTC(2026, 10, 22, 14, 0, 0);
  const runRound = async (lastModIso, steps = []) =>
    syncRemoteSessionUsage({
      target: {
        remoteKey: 'rk-p0-04',
        hostLabel: 'ssh-box',
        email: 'ssh@example.invalid',
        accountType: 'consumer',
        lastIdentityVerifiedAt: t0,
        rpcClient: {
          async getAllCascadeTrajectories() {
            return {
              ok: true,
              data: [{ cascadeId: 'c1', trajectoryId: 't1', trajectoryType: 2, stepCount: 2, lastModifiedTime: lastModIso }],
            };
          },
          async getGeneratorMetadata() {
            return {
              ok: true,
              data: [{ stepIndices: [0], executionId: 'exec-1', responseModel: 'gemini-3-pro', usage: { inputTokens: '100', outputTokens: '20' } }],
            };
          },
          async getTrajectorySteps() {
            return { ok: true, data: steps };
          },
        },
      },
      nowMs: t0,
    });

  const r1 = await runRound('2026-11-22T12:00:00Z');
  const r2 = await runRound('2026-11-22T13:00:00Z');
  assert.equal(r1.events[0].timestamp_seconds, 0);
  assert.equal(r2.events[0].timestamp_seconds, 0);
  assert.equal(r1.receipts[0].unresolved_ts_offset, 0);
  assert.equal(r2.receipts[0].unresolved_ts_offset, 0);

  const realStepIso = '2026-11-22T11:30:00Z';
  const r3 = await runRound('2026-11-22T13:00:00Z', [
    { index: 0, metadata: { createdAt: realStepIso, executionId: 'exec-1' } },
  ]);
  assert.equal(r3.events[0].timestamp_seconds, Math.floor(Date.parse(realStepIso) / 1000));
  assert.equal(r3.receipts[0].unresolved_ts_offset, undefined);
});

test('P1-01: out-of-order quota snapshots never regress identity/tier and duplicate replays are idempotent', async (t) => {
  const dir = makeTempDir('gb-p1-01-');
  const ledger = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger.close(1000));

  const t1 = Math.floor(Date.UTC(2026, 11, 5, 10, 0, 0) / 1000);
  const t2 = t1 + 1200;
  const resetSec = t1 + 4 * 3600;
  const makeQuota = (remaining, nowSec, tier) => ({
    source: 'live',
    last_updated: nowSec,
    subscription_tier: tier,
    is_forbidden: false,
    model_forwarding_rules: {},
    models: [],
    quota_groups: [
      {
        group_id: 'group_gemini',
        display_name: 'Gemini',
        family: 'gemini',
        observed_at: nowSec,
        stale: false,
        source: 'live',
        buckets: [
          {
            bucket_id: 'b_gemini_5h',
            window: '5h',
            remaining_fraction: remaining,
            remaining_fraction_known: true,
            reset_time: new Date(resetSec * 1000).toISOString(),
            observed_at: nowSec,
            stale: false,
            source: 'live',
          },
        ],
      },
    ],
  });

  // Case 1: New ID / ULTRA / 30% at t2, followed by two older replays of a conflicting Old ID / PRO / 40% at t1
  const newSnap = extractQuotaCycleSnapshots({ accountId: 'acc_new', accountEmail: 'same@example.invalid', subscriptionTier: 'ULTRA', quota: makeQuota(0.3, t2, 'ULTRA'), nowMs: t2 * 1000 });
  const oldConflictSnap = extractQuotaCycleSnapshots({ accountId: 'acc_old', accountEmail: 'same@example.invalid', subscriptionTier: 'PRO', quota: makeQuota(0.4, t1, 'PRO'), nowMs: t1 * 1000 });

  await ledger.recordQuotaCycleSnapshots(newSnap);
  await ledger.recordQuotaCycleSnapshots(oldConflictSnap);
  await ledger.recordQuotaCycleSnapshots(oldConflictSnap);

  const allSameEmail = await ledger.loadQuotaCycleSnapshots({ accountEmail: 'same@example.invalid', poolKey: 'gemini', windowKind: '5h' });
  assert.equal(allSameEmail.length, 2, 'conflicting explicit account_ids sharing email must not merge into one snapshot row');
  const rowNew = allSameEmail.find(r => r.account_id === 'acc_new');
  const rowOld = allSameEmail.find(r => r.account_id === 'acc_old');
  assert.ok(rowNew && rowOld);
  assert.equal(rowNew.subscription_tier, 'ULTRA');
  assert.equal(rowNew.latest_remaining_pct, 30);
  assert.equal(rowNew.observation_count, 1);
  assert.equal(rowOld.subscription_tier, 'PRO');
  assert.equal(rowOld.observation_count, 1, 'duplicate replay of the same observation timestamp must not inflate observation_count');

  // Case 2: Same account_id out-of-order replay must preserve newer tier & latest_remaining_pct and deduplicate count
  const sameIdOlder = extractQuotaCycleSnapshots({ accountId: 'acc_new', accountEmail: 'same@example.invalid', subscriptionTier: 'PRO', quota: makeQuota(0.4, t1, 'PRO'), nowMs: t1 * 1000 });
  await ledger.recordQuotaCycleSnapshots(sameIdOlder);
  await ledger.recordQuotaCycleSnapshots(sameIdOlder);
  const reloadedNew = await ledger.loadQuotaCycleSnapshots({ accountId: 'acc_new', poolKey: 'gemini', windowKind: '5h' });
  assert.equal(reloadedNew.length, 1);
  assert.equal(reloadedNew[0].subscription_tier, 'ULTRA');
  assert.equal(reloadedNew[0].latest_remaining_pct, 30);
  assert.equal(reloadedNew[0].observation_count, 2);
});

test('P1-07: public PII filter redacts IPv4 and IPv6 literals while keeping normal model names', () => {
  assert.equal(containsUnsafePublicPii('198.51.100.42'), true);
  assert.equal(containsUnsafePublicPii('proxy-10.0.0.15-gpu'), true);
  assert.equal(containsUnsafePublicPii('2001:db8::1'), true);
  assert.equal(containsUnsafePublicPii('[fe80::1]'), true);
  assert.equal(sanitizePublicModelDisplayName('198.51.100.42'), 'Custom Model');
  assert.match(sanitizePublicModelId('2001:db8::1'), /^redacted:/);
  assert.equal(sanitizePublicPoolDisplayName('192.0.2.99'), 'Quota Pool');

  assert.equal(containsUnsafePublicPii('Gemini 3.1 Pro'), false);
  assert.equal(containsUnsafePublicPii('Claude Sonnet 4.6'), false);
  assert.equal(containsUnsafePublicPii('gpt-5.3-codex'), false);
});

test('P2-03: parseCustomTimeRange rejects out-of-Date-range finite timestamps instead of producing NaN dates', () => {
  assert.throws(
    () => parseCustomTimeRange({ startSec: 9e12, endExclusiveSec: 9e12 + 60 }),
    /Start date|日期|range/i,
  );
});

test('P1-02: InsightsAccumulator produces identical model handoffs regardless of event arrival order above 100k budget', () => {
  const nowMs = Date.UTC(2026, 5, 20, 12, 0, 0);
  const baseTs = Math.floor(Date.UTC(2026, 5, 10, 10, 0, 0) / 1000);
  const makeSample = (traj, model, tsOffset) => ({
    timestamp: baseTs + tsOffset,
    account_id: 'acc_ord',
    account_email_lower: 'ord@example.invalid',
    env_kind: 'local',
    env_id: 'local',
    model,
    thinking_effort: '',
    input_tokens: 100,
    output_tokens: 20,
    cached_tokens: 0,
    cache_write_tokens: 0,
    total_tokens: 120,
    streaming_duration_seconds: 1,
    ttft_seconds: 0.2,
    source_id: `s_${traj}`,
    db_file: 'ord.db',
    trajectory_id: traj,
    generation_index: tsOffset,
    execution: '',
    account_type: 'consumer',
    usd: 0.001,
    priced: true,
    cache_saved_usd: 0,
    cache_read_saved_usd: 0,
    cache_write_premium_usd: 0,
    input_usd: 0.0005,
    output_usd: 0.0005,
    cache_read_usd: 0,
    cache_write_usd: 0,
  });

  // 2 handoff events in lexically-early session 'aaa_handoff' + 100,000 filler events across 200 later sessions
  const handoffEvents = [
    makeSample('aaa_handoff', 'gemini-3-pro', 1),
    makeSample('aaa_handoff', 'claude-sonnet-4-6', 2),
  ];
  const fillers = [];
  for (let i = 0; i < 100_000; i++) {
    fillers.push(makeSample(`zzz_fill_${String(i % 200).padStart(3, '0')}`, 'gemini-3-pro', (i % 500) + 10));
  }

  const runOrder = (list) => {
    const acc = new InsightsAccumulator({ range: '30d', accountId: 'acc_ord', nowMs, locale: 'en' }, []);
    for (const ev of list) acc.addEvent(ev);
    return acc.finalize();
  };

  const firstOrder = runOrder([...handoffEvents, ...fillers]);
  const reversedOrder = runOrder([...fillers, ...handoffEvents]);
  assert.deepEqual(
    firstOrder.cards.model_mix.data.handoff_pairs,
    reversedOrder.cards.model_mix.data.handoff_pairs,
    'model handoffs must be identical regardless of iteration order',
  );
  assert.equal(firstOrder.cards.model_mix.data.handoff_pairs.length, 1);
  assert.equal(firstOrder.cards.model_mix.data.handoff_pairs[0].count, 1);
});

test('P1-03: account+email filter keeps event_index_synth_acc_time composite index when no email-only legacy rows exist', async (t) => {
  const dir = makeTempDir('gb-p1-03-');
  const ledger = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger.close(1000));

  const ts = Math.floor(Date.UTC(2026, 5, 10, 10, 0, 0) / 1000);
  await ledger.save([
    {
      event_key: 'idx_ev_1',
      source_id: 's1',
      model: 'gemini-3-pro',
      input_tokens: 100,
      output_tokens: 20,
      cached_tokens: 0,
      total_tokens: 120,
      timestamp_seconds: ts,
      account_id: 'acc_idx',
      account_email: 'idx@example.invalid',
      account_confidence: 'observed',
      environment_kind: 'local',
      environment_id: 'local',
    },
  ]);
  while (!(await ledger.backfillEventIndexStep({ batchSize: 100, timeBudgetMs: 2000 })).ready) {}

  const db = new DatabaseSync(ledger.path, { readOnly: true });
  try {
    const q = buildInsightEventIndexSelectQuery({
      hasRateLocks: true,
      startSec: ts - 3600,
      endExclusiveSec: ts + 3600,
      filter: { accountId: 'acc_idx', accountEmail: 'idx@example.invalid' },
      conn: db,
    });
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.params).map(r => String(r.detail ?? '')).join(' | ');
    assert.match(plan, /USING INDEX events_active_acc_time/, `expected composite account index scan, got: ${plan}`);
  } finally {
    db.close();
  }
});

test('P1-04: SSH sync propagates remaining budgetMs into RPC calls and stops dispatching once exhausted', async () => {
  const observedBudgets = [];
  const res = await syncRemoteSessionUsage({
    budgetMs: 600,
    target: {
      remoteKey: 'rk-p1-04',
      hostLabel: 'ssh-budget',
      email: 'b@example.invalid',
      accountType: 'consumer',
      lastIdentityVerifiedAt: Date.now(),
      rpcClient: {
        async getAllCascadeTrajectories(opts) {
          observedBudgets.push(['trajectories', opts?.budgetMs]);
          return {
            ok: true,
            data: [{ cascadeId: 'c1', trajectoryId: 't1', trajectoryType: 2, stepCount: 2, lastModifiedTime: new Date().toISOString() }],
          };
        },
        async getGeneratorMetadata(_cid, _offset, opts) {
          observedBudgets.push(['gen', opts?.budgetMs]);
          return { ok: true, data: [] };
        },
        async getTrajectorySteps(_cid, _offset, _exp, opts) {
          observedBudgets.push(['steps', opts?.budgetMs]);
          return { ok: true, data: [] };
        },
      },
    },
  });
  assert.equal(res.ok, true);
  assert.ok(observedBudgets.length >= 2);
  for (const [label, b] of observedBudgets) {
    assert.ok(typeof b === 'number' && b > 0 && b <= 600, `${label} must receive bounded budgetMs <= 600, got ${b}`);
  }
});

test('P1-08: degraded live scan fallback does not poison the 45s insights success cache', async (t) => {
  const dir = makeTempDir('gb-p1-08-');
  const geminiDir = makeTempDir('gb-p1-08-gem-');
  const mgr = new UsageStatsManager({ stateDir: dir, geminiDir });
  t.after(() => mgr.shutdown(1000));

  let summaryCalls = 0;
  mgr.getUsageSummary = async () => {
    summaryCalls += 1;
    if (summaryCalls === 1) throw new Error('simulated_live_scan_failure');
    return {
      available_accounts: [],
      available_environments: [],
      availability: 'complete',
      failed_databases_count: 0,
    };
  };

  await mgr.getInsightsSummary({ range: '30d' });
  assert.equal(mgr.getReportHealthDiagnostics().lastReportScanDegraded, true);
  await mgr.getInsightsSummary({ range: '30d' });
  assert.equal(summaryCalls, 2, 'degraded report must not be cached for 45s; second call must retry live scan');
  assert.equal(mgr.getReportHealthDiagnostics().lastReportScanDegraded, false);
});

test('P0-05: streaming grouped insights & annual queries handle 50k distinct sessions across BOTH indexed and fallback paths within low memory', async (t) => {
  const dir = makeTempDir('gb-p0-05-');
  const ledger = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger.close(1000));

  const nowMs = Date.UTC(2026, 5, 20, 12, 0, 0);
  const baseTs = Math.floor(Date.UTC(2026, 5, 1, 0, 0, 0) / 1000);
  const TOTAL = 50_000;
  // Seed full events + event_revisions + event_index so both indexed and fallback paths read identical real rows
  await ledger.save([{
    event_key: 'seed_0',
    source_id: 'seed_0',
    trajectory_id: 'traj_0',
    model: 'gemini-3-pro',
    input_tokens: 100,
    output_tokens: 20,
    cached_tokens: 0,
    total_tokens: 120,
    timestamp_seconds: baseTs,
    account_id: 'acc_hc',
    account_email: 'hc@example.invalid',
    account_confidence: 'observed',
    environment_kind: 'local',
    environment_id: 'local',
  }]);
  while (!(await ledger.backfillEventIndexStep({ batchSize: 100, timeBudgetMs: 2000 })).ready) {}
  await ledger.close(1000);

  const db = new DatabaseSync(ledger.path);
  try {
    db.exec('PRAGMA synchronous=OFF; BEGIN IMMEDIATE;');
    const insEv = db.prepare(
      `INSERT INTO events(
        event_key, timestamp, source_id, source_observed_at, generation_index,
        account_id, account_email, account_email_lower, account_confidence, account_type,
        env_kind, env_id, env_label, trajectory_id, execution, model, thinking_effort,
        input_tokens, output_tokens, cached_tokens, cache_write_tokens, total_tokens,
        streaming_duration_seconds, ttft_seconds, db_file, observed_at, created_seq, updated_seq,
        is_synthetic, is_superseded
      ) VALUES (?, ?, ?, ?, 0, 'acc_hc', 'hc@example.invalid', 'hc@example.invalid', 'observed', 'consumer',
        'local', 'local', 'Local', ?, '', 'gemini-3-pro', '',
        100, 20, 0, 0, 120, 1.0, 0.2, 'hc.db', ?, ?, ?, 0, 0)`
    );
    const insRev = db.prepare('INSERT INTO event_revisions(event_key, timestamp, payload) VALUES (?, ?, ?)');
    for (let i = 1; i < TOTAL; i++) {
      const ts = baseTs + (i % 864000);
      const key = `hc_${i}`;
      const payload = JSON.stringify({
        event_key: key,
        source_id: `src_${i}`,
        db_file: 'hc.db',
        trajectory_id: `traj_${i}`,
        generation_index: 0,
        model: 'gemini-3-pro',
        input_tokens: 100,
        output_tokens: 20,
        cached_tokens: 0,
        total_tokens: 120,
        timestamp_seconds: ts,
        streaming_duration_seconds: 1.0,
        ttft_seconds: 0.2,
        account_id: 'acc_hc',
        account_email: 'hc@example.invalid',
        account_confidence: 'observed',
        account_type: 'consumer',
        environment_kind: 'local',
        environment_id: 'local',
      });
      const revInfo = insRev.run(key, ts, payload);
      const seq = Number(revInfo.lastInsertRowid);
      insEv.run(key, ts, `src_${i}`, ts, `traj_${i}`, ts, seq, seq);
    }
    db.exec('COMMIT');
  } finally {
    db.close();
  }

  const ledger2 = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger2.close(1000));
  const insightsIdx = await ledger2.queryInsights({ range: '30d', accountId: 'acc_hc', nowMs, locale: 'en' });
  const annualIdx = await ledger2.queryAnnualReport({ year: 2026, accountId: 'acc_hc', nowMs, locale: 'en' });
  assert.equal(insightsIdx.meta.total_requests, TOTAL);
  assert.equal(insightsIdx.cards.session_depth.data.total_sessions, TOTAL);
  assert.equal(annualIdx.totals.total_requests, TOTAL);
  const rssMiB = process.memoryUsage().rss / 1048576;
  assert.ok(rssMiB < 512, `expected bounded RSS under 512 MiB, observed ${rssMiB.toFixed(1)} MiB`);
});

test('R2-P0-A: small-ledger UsageStatsManager summary & events match D02 account isolation with insights & annual report', async (t) => {
  const dir = makeTempDir('gb-r2-p0-a-');
  const geminiDir = makeTempDir('gb-r2-p0-a-gem-');
  const mgr = new UsageStatsManager({ stateDir: dir, geminiDir });
  t.after(() => mgr.shutdown(1000));

  const tsBase = Math.floor(Date.UTC(2026, 5, 10, 10, 0, 0) / 1000);
  const nowMs = Date.UTC(2026, 5, 11, 10, 0, 0);
  const sharedEmail = 'dup-small@example.invalid';
  mgr.setKnownAccounts([
    { id: 'acc_small_a', email: sharedEmail, name: 'A' },
    { id: 'acc_small_b', email: sharedEmail, name: 'B' },
  ]);

  await mgr.ledger.save([
    {
      event_key: 'sm_a1', source_id: 's1', model: 'gemini-3-pro',
      input_tokens: 80, output_tokens: 20, cached_tokens: 0, total_tokens: 100,
      timestamp_seconds: tsBase, account_id: 'acc_small_a', account_email: sharedEmail,
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
    {
      event_key: 'sm_a2', source_id: 's2', model: 'gemini-3-pro',
      input_tokens: 80, output_tokens: 20, cached_tokens: 0, total_tokens: 100,
      timestamp_seconds: tsBase + 60, account_id: 'acc_small_a', account_email: sharedEmail,
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
    {
      event_key: 'sm_b1', source_id: 's3', model: 'gemini-3-pro',
      input_tokens: 80, output_tokens: 20, cached_tokens: 0, total_tokens: 100,
      timestamp_seconds: tsBase + 120, account_id: 'acc_small_b', account_email: sharedEmail,
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
  ]);

  const summary = await mgr.getUsageSummary(true, 'acc_small_a', 'all');
  const page = await mgr.getUsageEvents('all', '', 0, 20, summary.snapshot_id, false, false, 'acc_small_a', 'all');
  const insights = await mgr.getInsightsSummary({ range: '30d', accountId: 'acc_small_a', nowMs, locale: 'en', force: true });
  const annual = await mgr.getAnnualReport({ year: 2026, accountId: 'acc_small_a', nowMs, locale: 'en', force: true });

  assert.equal(summary.all_time.totals.total_tokens, 200, 'small-ledger summary must exclude acc_small_b');
  assert.equal(page.total, 2, 'small-ledger event page must return only 2 events for acc_small_a');
  assert.equal(insights.meta.total_tokens, 200);
  assert.equal(annual.totals.total_tokens, 200);
});

test('R2-P0-B: pinned snapshot event page & cursor stay stable after appending a conflicting second account sharing the same email', async (t) => {
  const dir = makeTempDir('gb-r2-p0-b-');
  const ledger = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger.close(1000));

  const ts = Math.floor(Date.UTC(2026, 5, 10, 10, 0, 0) / 1000);
  const sharedEmail = 'pin-conflict@example.invalid';
  await ledger.save([
    {
      event_key: 'pin_a1', source_id: 's1', model: 'gemini-3-pro',
      input_tokens: 100, output_tokens: 0, cached_tokens: 0, total_tokens: 100,
      timestamp_seconds: ts + 10, account_id: 'acc_pin_a', account_email: sharedEmail,
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
    {
      event_key: 'pin_legacy_email', source_id: 's2', model: 'gemini-3-pro',
      input_tokens: 100, output_tokens: 0, cached_tokens: 0, total_tokens: 100,
      timestamp_seconds: ts, account_email: sharedEmail,
      account_confidence: 'legacy', environment_kind: 'local', environment_id: 'local',
    },
  ]);
  while (!(await ledger.backfillEventIndexStep({ batchSize: 100, timeBudgetMs: 2000 })).ready) {}

  const aggBefore = await ledger.aggregate({
    prices: {},
    accountId: 'acc_pin_a',
    accounts: [{ id: 'acc_pin_a', email: sharedEmail }],
    now: ts + 600,
  });
  assert.equal(aggBefore.all_time.totals.total_tokens, 200);
  const firstPage = await ledger.events({
    snapshot: aggBefore.ledger_snapshot,
    period: 'all',
    query: '',
    offset: 0,
    limit: 1,
    accountId: 'acc_pin_a',
    targetEmail: sharedEmail,
  });
  assert.equal(firstPage.total, 2);
  assert.ok(firstPage.next_cursor);

  // Append a new account B sharing the same email AFTER snapshot creation
  await ledger.save([
    {
      event_key: 'pin_b_later', source_id: 's3', model: 'gemini-3-pro',
      input_tokens: 100, output_tokens: 0, cached_tokens: 0, total_tokens: 100,
      timestamp_seconds: ts + 100, account_id: 'acc_pin_b', account_email: sharedEmail,
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
  ]);

  // Re-reading first page and continuing with the old cursor on the pinned snapshot MUST stay at total=2 without snapshot_expired
  const firstPageAfter = await ledger.events({
    snapshot: aggBefore.ledger_snapshot,
    period: 'all',
    query: '',
    offset: 0,
    limit: 1,
    accountId: 'acc_pin_a',
    targetEmail: sharedEmail,
  });
  assert.equal(firstPageAfter.total, 2, 'pinned snapshot total must not shrink after later conflicting append');
  const secondPageAfter = await ledger.events({
    snapshot: aggBefore.ledger_snapshot,
    period: 'all',
    query: '',
    offset: 1,
    limit: 1,
    cursor: firstPage.next_cursor,
    accountId: 'acc_pin_a',
    targetEmail: sharedEmail,
  });
  assert.equal(secondPageAfter.total, 2);
  assert.equal(secondPageAfter.rows.length, 1);
});

test('R2-P0-C: purgeForkedClones re-indexes revived independent event when unbinding a historical mis-alias', async (t) => {
  const dir = makeTempDir('gb-r2-p0-c-');
  const ledger = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger.close(1000));

  const ts1 = Math.floor(Date.UTC(2026, 5, 1, 10, 0, 0) / 1000);
  const ts2 = Math.floor(Date.UTC(2026, 5, 2, 10, 0, 0) / 1000);
  const nowMs = Date.UTC(2026, 5, 10, 10, 0, 0);

  await ledger.save([
    {
      event_key: 'legacy_indep_key', source_id: 'src_indep', db_file: 'indep.db', generation_index: 0,
      trajectory_id: 'traj_indep', model: 'gemini-3-pro',
      input_tokens: 400, output_tokens: 100, cached_tokens: 0, total_tokens: 500,
      timestamp_seconds: ts1, account_id: 'acc_c', account_email: 'c@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
    {
      event_key: 'canon_fork_key', legacy_event_key: 'legacy_indep_key', source_id: 'src_fork', db_file: 'fork.db', generation_index: 2,
      trajectory_id: 'traj_fork', model: 'gemini-3-pro',
      input_tokens: 100, output_tokens: 50, cached_tokens: 0, total_tokens: 150,
      timestamp_seconds: ts2, account_id: 'acc_c', account_email: 'c@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
  ]);
  while (!(await ledger.backfillEventIndexStep({ batchSize: 100, timeBudgetMs: 2000 })).ready) {}
  await ledger.close(1000);

  // Simulate historical bug from previous version: event_aliases pointed legacy_indep_key -> canon_fork_key (trigger marks is_superseded=1)
  const dbW = new DatabaseSync(ledger.path);
  try {
    dbW.prepare("INSERT OR REPLACE INTO event_aliases(legacy_key, event_key) VALUES('legacy_indep_key', 'canon_fork_key')").run();
  } finally {
    dbW.close();
  }

  const ledger2 = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger2.close(1000));
  const purgeRes = await ledger2.purgeForkedClones([{ dbFile: 'fork.db', excludedGenIndices: [2] }]);
  assert.equal(purgeRes.deleted, 1);

  const dbR = new DatabaseSync(ledger.path, { readOnly: true });
  try {
    assert.equal(Number(dbR.prepare('SELECT COUNT(*) AS n FROM events').get().n), 1);
    assert.equal(Number(dbR.prepare('SELECT COUNT(*) AS n FROM events WHERE is_superseded = 0').get().n), 1, 'revived independent event must be active (is_superseded=0)');
  } finally {
    dbR.close();
  }

  const insights = await ledger2.queryInsights({ range: '30d', accountId: 'acc_c', nowMs, locale: 'en' });
  assert.equal(insights.meta.total_requests, 1, 'insights must see the revived independent event');
  assert.equal(insights.meta.total_tokens, 500);
});

test('R2-P0-D: SQL streaming session grouping matches canonical case-folded trajectory keys across index and fallback', async (t) => {
  const dir = makeTempDir('gb-r2-p0-d-');
  const ledger = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger.close(1000));

  const ts = Math.floor(Date.UTC(2026, 5, 10, 10, 0, 0) / 1000);
  const nowMs = Date.UTC(2026, 5, 11, 10, 0, 0);
  await ledger.save([
    {
      event_key: 'e_upper', source_id: 's1', trajectory_id: 'ABC', generation_index: 0,
      model: 'gemini-3-pro', input_tokens: 100, output_tokens: 20, cached_tokens: 0, total_tokens: 120,
      timestamp_seconds: ts, account_id: 'acc_d', account_email: 'd@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
    {
      event_key: 'e_mid', source_id: 's2', trajectory_id: 'ZZZ', generation_index: 0,
      model: 'gemini-3-pro', input_tokens: 100, output_tokens: 20, cached_tokens: 0, total_tokens: 120,
      timestamp_seconds: ts + 10, account_id: 'acc_d', account_email: 'd@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
    {
      event_key: 'e_lower', source_id: 's3', trajectory_id: 'abc', generation_index: 1,
      model: 'claude-sonnet-4-6', input_tokens: 100, output_tokens: 20, cached_tokens: 0, total_tokens: 120,
      timestamp_seconds: ts + 20, account_id: 'acc_d', account_email: 'd@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
  ]);

  const insFallback = await ledger.queryInsights({ range: '30d', accountId: 'acc_d', nowMs, locale: 'en' });
  while (!(await ledger.backfillEventIndexStep({ batchSize: 100, timeBudgetMs: 2000 })).ready) {}
  const insIndexed = await ledger.queryInsights({ range: '30d', accountId: 'acc_d', nowMs, locale: 'en' });

  assert.equal(insFallback.cards.session_depth.data.total_sessions, 2);
  assert.equal(insIndexed.cards.session_depth.data.total_sessions, 2, 'indexed grouping must not split ABC and abc');
  assert.equal(insFallback.cards.model_mix.data.handoff_pairs[0]?.count, 1);
  assert.equal(insIndexed.cards.model_mix.data.handoff_pairs[0]?.count, 1, 'indexed grouping must preserve handoff across ABC/abc');
});

test('R2-P1-02: overflowing >8192-turn session arriving before vs after normal sessions yields identical handoffs', () => {
  const nowMs = Date.UTC(2026, 5, 20, 12, 0, 0);
  const baseTs = Math.floor(Date.UTC(2026, 5, 10, 10, 0, 0) / 1000);
  const makeSample = (traj, model, idx) => ({
    timestamp: baseTs + idx,
    account_id: 'acc_over',
    account_email_lower: 'over@example.invalid',
    env_kind: 'local',
    env_id: 'local',
    model,
    thinking_effort: '',
    input_tokens: 50,
    output_tokens: 10,
    cached_tokens: 0,
    cache_write_tokens: 0,
    total_tokens: 60,
    streaming_duration_seconds: 1,
    ttft_seconds: 0.2,
    source_id: `s_${traj}`,
    db_file: 'over.db',
    trajectory_id: traj,
    generation_index: idx,
    execution: '',
    account_type: 'consumer',
    usd: 0.001,
    priced: true,
    cache_saved_usd: 0,
    cache_read_saved_usd: 0,
    cache_write_premium_usd: 0,
    input_usd: 0.0005,
    output_usd: 0.0005,
    cache_read_usd: 0,
    cache_write_usd: 0,
  });

  // 8,193-turn overflowing session + 92,000 filler events + 2-turn handoff session = 100,195 total events
  const mega = Array.from({ length: 8193 }, (_, i) => makeSample('mmm_mega', 'gemini-3-pro', i));
  const fillers = Array.from({ length: 92_000 }, (_, i) => makeSample(`bbb_fill_${String(i % 200).padStart(3, '0')}`, 'gemini-3-pro', i % 500));
  const handoff = [
    makeSample('zzz_handoff', 'gemini-3-pro', 1),
    makeSample('zzz_handoff', 'claude-sonnet-4-6', 2),
  ];

  const run = (events) => {
    const acc = new InsightsAccumulator({ range: '30d', accountId: 'acc_over', nowMs, locale: 'en' }, []);
    for (const ev of events) acc.addEvent(ev);
    return acc.finalize().cards.model_mix.data.handoff_pairs;
  };

  const megaFirst = run([...mega, ...fillers, ...handoff]);
  const megaLast = run([...fillers, ...handoff, ...mega]);
  assert.deepEqual(megaFirst, megaLast);
  assert.equal(megaFirst[0]?.count, 1);
});

test('R2-P1-03: account+email query with existing email-only legacy rows uses UNION ALL hitting both composite indexes', async (t) => {
  const dir = makeTempDir('gb-r2-p1-03-');
  const ledger = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger.close(1000));

  const ts = Math.floor(Date.UTC(2026, 5, 10, 10, 0, 0) / 1000);
  await ledger.save([
    {
      event_key: 'u_id', source_id: 's1', model: 'gemini-3-pro',
      input_tokens: 100, output_tokens: 0, cached_tokens: 0, total_tokens: 100,
      timestamp_seconds: ts, account_id: 'acc_u', account_email: 'u@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
    {
      event_key: 'u_legacy', source_id: 's2', model: 'gemini-3-pro',
      input_tokens: 100, output_tokens: 0, cached_tokens: 0, total_tokens: 100,
      timestamp_seconds: ts + 60, account_email: 'u@example.invalid',
      account_confidence: 'legacy', environment_kind: 'local', environment_id: 'local',
    },
  ]);
  while (!(await ledger.backfillEventIndexStep({ batchSize: 100, timeBudgetMs: 2000 })).ready) {}

  const db = new DatabaseSync(ledger.path, { readOnly: true });
  try {
    const q = buildInsightEventIndexSelectQuery({
      hasRateLocks: true,
      startSec: ts - 3600,
      endExclusiveSec: ts + 3600,
      filter: { accountId: 'acc_u', accountEmail: 'u@example.invalid' },
      conn: db,
    });
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.params).map(r => String(r.detail ?? '')).join(' | ');
    assert.match(plan, /USING INDEX events_active_acc_time/, `expected acc_time index, got: ${plan}`);
    assert.match(plan, /USING INDEX events_active_email_time/, `expected email_time index, got: ${plan}`);
    const rows = db.prepare(q.sql).all(...q.params);
    assert.equal(rows.length, 2);
  } finally {
    db.close();
  }
});

test('R2-P1-01: same-second quota replays stay monotonic and no-op replay returns recorded=0', async (t) => {
  const dir = makeTempDir('gb-r2-p1-01-');
  const ledger = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger.close(1000));

  const t1 = Math.floor(Date.UTC(2026, 11, 5, 10, 0, 0) / 1000);
  const resetSec = t1 + 4 * 3600;
  const makeSnap = (remaining) => extractQuotaCycleSnapshots({
    accountId: 'acc_mono',
    accountEmail: 'mono@example.invalid',
    subscriptionTier: 'PRO',
    nowMs: t1 * 1000,
    quota: {
      source: 'live',
      last_updated: t1,
      subscription_tier: 'PRO',
      is_forbidden: false,
      model_forwarding_rules: {},
      models: [],
      quota_groups: [{
        group_id: 'group_gemini',
        display_name: 'Gemini',
        family: 'gemini',
        observed_at: t1,
        stale: false,
        source: 'live',
        buckets: [{
          bucket_id: 'b1',
          window: '5h',
          remaining_fraction: remaining,
          remaining_fraction_known: true,
          reset_time: new Date(resetSec * 1000).toISOString(),
          observed_at: t1,
          stale: false,
          source: 'live',
        }],
      }],
    },
  });

  const r1 = await ledger.recordQuotaCycleSnapshots(makeSnap(0.5));
  const r2 = await ledger.recordQuotaCycleSnapshots(makeSnap(0.3));
  const r3 = await ledger.recordQuotaCycleSnapshots(makeSnap(0.5));
  assert.equal(r1.recorded, 1);
  assert.equal(r2.recorded, 1);
  assert.equal(r3.recorded, 0, 'stale/shallower same-second replay must not report recorded=1');

  const rows = await ledger.loadQuotaCycleSnapshots({ accountId: 'acc_mono', poolKey: 'gemini', windowKind: '5h' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].observation_count, 1);
  assert.equal(rows[0].min_remaining_pct, 30);
  assert.equal(rows[0].latest_remaining_pct, 30, 'same-second replay of 50% must not regress latest_remaining_pct from 30%');
});

test('R2-P1-05: acquireProcessLease recovers when both corrupt main lock and corrupt .reclaim lock are stale', async (t) => {
  const dir = makeTempDir('gb-r2-p1-05-');

  const lockPath = join(dir, 'config.json.lock');
  const reclaimPath = `${lockPath}.reclaim`;
  writeFileSync(lockPath, '{corrupt-main');
  writeFileSync(reclaimPath, '{corrupt-reclaim');
  const past = new Date(Date.now() - 25_000);
  utimesSync(lockPath, past, past);
  utimesSync(reclaimPath, past, past);

  const lease = await acquireProcessLease(lockPath, 3000);
  await lease.release();
});

test('R2-P1-08: cached availability with hasError=true marks report degraded and skips 45s cache', async (t) => {
  const dir = makeTempDir('gb-r2-p1-08-');
  const geminiDir = makeTempDir('gb-r2-p1-08-gem-');
  const mgr = new UsageStatsManager({ stateDir: dir, geminiDir });
  t.after(() => mgr.shutdown(1000));

  let calls = 0;
  mgr.getUsageSummary = async () => {
    calls += 1;
    return {
      available_accounts: [],
      available_environments: [],
      availability: 'cached',
      hasError: true,
      has_error: true,
      failed_databases_count: 0,
    };
  };

  await mgr.getInsightsSummary({ range: '30d' });
  assert.equal(mgr.getReportHealthDiagnostics().lastReportScanDegraded, true);
  await mgr.getInsightsSummary({ range: '30d' });
  assert.equal(calls, 2, 'cached/hasError degraded summary must not populate 45s report cache');
});

test('R2-P2-01: corrupt historical rate_locks JSON does not abort saving valid sibling events in the same batch', async (t) => {
  const dir = makeTempDir('gb-r2-p2-01-');
  const ledger = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger.close(1000));

  const ts = Math.floor(Date.UTC(2026, 5, 10, 10, 0, 0) / 1000);
  const prices = {
    'gemini-3-pro': {
      input: 2,
      output: 10,
      cached: 0.2,
      cacheWrite: 0.5,
      provenance: { source: 'test', verification: 'confirmed' },
    },
  };
  await ledger.save([{
    event_key: 'bad_lock_ev', source_id: 's1', model: 'gemini-3-pro',
    input_tokens: 1000, output_tokens: 0, cached_tokens: 0, total_tokens: 1000,
    timestamp_seconds: ts, account_id: 'acc_z', account_email: 'z@example.invalid',
    account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
  }], { billingPrices: prices });
  await ledger.close(1000);

  // Inject corrupt JSON directly into rate_locks for bad_lock_ev
  const dbW = new DatabaseSync(ledger.path);
  try {
    dbW.prepare("UPDATE rate_locks SET unit_price = '{broken-json' WHERE event_key = 'bad_lock_ev'").run();
  } finally {
    dbW.close();
  }

  const ledger2 = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger2.close(1000));
  const saveRes = await ledger2.save([
    {
      event_key: 'bad_lock_ev', source_id: 's1', model: 'gemini-3-pro',
      input_tokens: 1000, output_tokens: 0, cached_tokens: 0, total_tokens: 1000,
      timestamp_seconds: ts, account_id: 'acc_z', account_email: 'z@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
    {
      event_key: 'good_sibling_ev', source_id: 's2', model: 'gemini-3-pro',
      input_tokens: 1000, output_tokens: 0, cached_tokens: 0, total_tokens: 1000,
      timestamp_seconds: ts + 60, account_id: 'acc_z', account_email: 'z@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
  ], { billingPrices: prices });
  assert.equal(saveRes.saved, 2);

  const dbR = new DatabaseSync(ledger.path, { readOnly: true });
  try {
    const badRehealed = dbR.prepare("SELECT usd FROM rate_locks WHERE event_key = 'bad_lock_ev'").get();
    const siblingLock = dbR.prepare("SELECT usd FROM rate_locks WHERE event_key = 'good_sibling_ev'").get();
    assert.ok(Math.abs(Number(badRehealed?.usd) - 0.002) < 1e-9);
    assert.ok(Math.abs(Number(siblingLock?.usd) - 0.002) < 1e-9);
  } finally {
    dbR.close();
  }
});

test('P1-06: IdempotencyStore never grants a second owner while the original task is still in-flight past maxInFlightHoldMs', async () => {
  const store = new IdempotencyStore({ inFlightTimeoutMs: 25, maxInFlightHoldMs: 50, resultTtlMs: 60_000 });
  const r1 = store.reserveWithToken('k-long', 'fp-long', () => {});
  assert.equal(r1.state, 'owner');
  await new Promise(r => setTimeout(r, 80));

  const retryReplies = [];
  const r2 = store.reserveWithToken('k-long', 'fp-long', res => retryReplies.push(res), { ok: false, error: 'timeout' });
  assert.equal(r2.state, 'waiting', 'in-flight key must never grant a second owner while original task has not completed');
  assert.deepEqual(retryReplies, [{ ok: false, error: 'timeout' }]);

  assert.equal(store.complete('k-long', { ok: true, done: 1 }, r1.token), true);
  const replay = [];
  const r3 = store.reserveWithToken('k-long', 'fp-long', res => replay.push(res));
  assert.equal(r3.state, 'waiting');
  assert.deepEqual(replay, [{ ok: true, done: 1 }]);
});

test('R3-P0-1: unrecorded configured account A sharing email with recorded account B gets 0 across summary, events, insights, and annual', async (t) => {
  const dir = makeTempDir('gb-r3-p0-1-');
  const geminiDir = makeTempDir('gb-r3-p0-1-gem-');
  const mgr = new UsageStatsManager({ stateDir: dir, geminiDir });
  t.after(() => mgr.shutdown(1000));

  const ts = Math.floor(Date.UTC(2026, 5, 10, 10, 0, 0) / 1000);
  const nowMs = Date.UTC(2026, 5, 11, 10, 0, 0);
  // Only A is configured; B has an explicit event and there is a legacy email-only event with the same email.
  mgr.setKnownAccounts([{ id: 'acc_cfg_a', email: 'shared-r3@example.invalid' }]);
  await mgr.ledger.save([
    {
      event_key: 'r3_b_1', source_id: 's1', model: 'gemini-3-pro',
      input_tokens: 100, output_tokens: 0, cached_tokens: 0, total_tokens: 100,
      timestamp_seconds: ts, account_id: 'acc_rec_b', account_email: 'shared-r3@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
    {
      event_key: 'r3_legacy_email_only', source_id: 's2', model: 'gemini-3-pro',
      input_tokens: 100, output_tokens: 0, cached_tokens: 0, total_tokens: 100,
      timestamp_seconds: ts + 60, account_email: 'shared-r3@example.invalid',
      account_confidence: 'legacy', environment_kind: 'local', environment_id: 'local',
    },
  ]);

  const summaryA = await mgr.getUsageSummary(true, 'acc_cfg_a', 'all');
  const eventsA = await mgr.getUsageEvents('all', '', 0, 20, summaryA.snapshot_id, false, false, 'acc_cfg_a', 'all');
  const insightsA = await mgr.getInsightsSummary({ range: '30d', accountId: 'acc_cfg_a', nowMs, locale: 'en', force: true });
  const annualA = await mgr.getAnnualReport({ year: 2026, accountId: 'acc_cfg_a', nowMs, locale: 'en', force: true });

  assert.equal(summaryA.all_time.totals.total_tokens, 0);
  assert.equal(eventsA.total, 0);
  assert.equal(insightsA.meta.total_tokens, 0, 'insights must not attribute B email-only legacy usage to unrecorded configured account A');
  assert.equal(annualA.totals.total_tokens, 0, 'annual report must not attribute B email-only legacy usage to unrecorded configured account A');
});

test('R3-P0-2: all-account snapshot drill-down preserves quota-based email conflict and cursor after unrelated append', async (t) => {
  const dir = makeTempDir('gb-r3-p0-2-');
  const ledger = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger.close(1000));

  const ts = Math.floor(Date.UTC(2026, 5, 10, 10, 0, 0) / 1000);
  const resetSec = ts + 4 * 3600;
  await ledger.save([
    {
      event_key: 'r3_snap_a1', source_id: 's1', model: 'gemini-3-pro',
      input_tokens: 100, output_tokens: 0, cached_tokens: 0, total_tokens: 100,
      timestamp_seconds: ts, account_id: 'acc_drill_a', account_email: 'drill@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
    {
      event_key: 'r3_snap_a2', source_id: 's2', model: 'gemini-3-pro',
      input_tokens: 100, output_tokens: 0, cached_tokens: 0, total_tokens: 100,
      timestamp_seconds: ts + 10, account_id: 'acc_drill_a', account_email: 'drill@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
    {
      event_key: 'r3_snap_email_only', source_id: 's3', model: 'gemini-3-pro',
      input_tokens: 100, output_tokens: 0, cached_tokens: 0, total_tokens: 100,
      timestamp_seconds: ts + 20, account_email: 'drill@example.invalid',
      account_confidence: 'legacy', environment_kind: 'local', environment_id: 'local',
    },
  ]);
  await ledger.recordQuotaCycleSnapshots(extractQuotaCycleSnapshots({
    accountId: 'acc_drill_b',
    accountEmail: 'drill@example.invalid',
    subscriptionTier: 'PRO',
    nowMs: (ts + 30) * 1000,
    quota: {
      source: 'live',
      last_updated: ts + 30,
      subscription_tier: 'PRO',
      is_forbidden: false,
      model_forwarding_rules: {},
      models: [],
      quota_groups: [{
        group_id: 'group_gemini',
        display_name: 'Gemini',
        family: 'gemini',
        observed_at: ts + 30,
        stale: false,
        source: 'live',
        buckets: [{
          bucket_id: 'b1',
          window: '5h',
          remaining_fraction: 0.7,
          remaining_fraction_known: true,
          reset_time: new Date(resetSec * 1000).toISOString(),
          observed_at: ts + 30,
          stale: false,
          source: 'live',
        }],
      }],
    },
  }));
  while (!(await ledger.backfillEventIndexStep({ batchSize: 100, timeBudgetMs: 2000 })).ready) {}

  // Create an ALL-ACCOUNT snapshot, then drill down to account A.
  const aggAll = await ledger.aggregate({
    prices: {},
    accounts: [{ id: 'acc_drill_a', email: 'drill@example.invalid' }],
    accountId: 'all',
  });
  const drillSnap = { ...aggAll.ledger_snapshot, accountId: 'acc_drill_a' };
  const page1Before = await ledger.events({
    snapshot: drillSnap,
    period: 'all',
    query: '',
    offset: 0,
    limit: 1,
    targetEmail: 'drill@example.invalid',
  });
  assert.equal(page1Before.total, 2, 'before append, B quota conflict must exclude email-only row from A');
  assert.ok(page1Before.next_cursor);

  // Append an unrelated account C event (advances revision -> forces event_revisions pinned path).
  await ledger.save([{
    event_key: 'r3_snap_c1', source_id: 's4', model: 'gemini-3-pro',
    input_tokens: 100, output_tokens: 0, cached_tokens: 0, total_tokens: 100,
    timestamp_seconds: ts + 40, account_id: 'acc_drill_c', account_email: 'other-c@example.invalid',
    account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
  }]);

  const page1After = await ledger.events({
    snapshot: drillSnap,
    period: 'all',
    query: '',
    offset: 0,
    limit: 1,
    targetEmail: 'drill@example.invalid',
  });
  assert.equal(page1After.total, 2, 'after unrelated C append, pinned all-account drill-down total must remain 2');

  const page2After = await ledger.events({
    snapshot: drillSnap,
    period: 'all',
    query: '',
    offset: 1,
    limit: 1,
    cursor: page1Before.next_cursor,
    targetEmail: 'drill@example.invalid',
  });
  assert.equal(page2After.total, 2);
  assert.equal(page2After.rows.length, 1);
});

test('R3-P0-3: legacy label-only SSH row and newer id-bearing SSH row stay unified in both indexed and fallback paths', async (t) => {
  const dir = makeTempDir('gb-r3-p0-3-');
  const ledger = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger.close(1000));

  const ts = Math.floor(Date.UTC(2026, 5, 10, 10, 0, 0) / 1000);
  const nowMs = Date.UTC(2026, 5, 11, 10, 0, 0);
  await ledger.save([
    {
      event_key: 'r3_ssh_z_legacy', source_id: 's1', trajectory_id: 'traj-z', generation_index: 0,
      model: 'gemini-3-pro', input_tokens: 100, output_tokens: 20, cached_tokens: 0, total_tokens: 120,
      timestamp_seconds: ts, account_id: 'acc_ssh', account_email: 'ssh@example.invalid',
      account_confidence: 'observed', environment_kind: 'ssh', environment_label: 'prod-z',
    },
    {
      event_key: 'r3_ssh_a_mid', source_id: 's2', trajectory_id: 'traj-a', generation_index: 0,
      model: 'gemini-3-pro', input_tokens: 100, output_tokens: 20, cached_tokens: 0, total_tokens: 120,
      timestamp_seconds: ts + 10, account_id: 'acc_ssh', account_email: 'ssh@example.invalid',
      account_confidence: 'observed', environment_kind: 'ssh', environment_id: 'ssh:prod-a', environment_label: 'prod-a',
    },
    {
      event_key: 'r3_ssh_z_modern', source_id: 's3', trajectory_id: 'traj-z', generation_index: 1,
      model: 'claude-sonnet-4-6', input_tokens: 100, output_tokens: 20, cached_tokens: 0, total_tokens: 120,
      timestamp_seconds: ts + 20, account_id: 'acc_ssh', account_email: 'ssh@example.invalid',
      account_confidence: 'observed', environment_kind: 'ssh', environment_id: 'ssh:prod-z', environment_label: 'prod-z',
    },
  ]);

  const insFallback = await ledger.queryInsights({ range: '30d', accountId: 'acc_ssh', nowMs, locale: 'en' });
  const annFallback = await ledger.queryAnnualReport({ year: 2026, accountId: 'acc_ssh', nowMs, locale: 'en' });
  while (!(await ledger.backfillEventIndexStep({ batchSize: 100, timeBudgetMs: 2000 })).ready) {}
  const insIndexed = await ledger.queryInsights({ range: '30d', accountId: 'acc_ssh', nowMs, locale: 'en' });
  const annIndexed = await ledger.queryAnnualReport({ year: 2026, accountId: 'acc_ssh', nowMs, locale: 'en' });

  assert.equal(insIndexed.cards.session_depth.data.total_sessions, 2);
  assert.equal(insFallback.cards.session_depth.data.total_sessions, 2, 'fallback must not split legacy label-only SSH session');
  assert.equal(insIndexed.cards.model_mix.data.handoff_pairs[0]?.count, 1);
  assert.equal(insFallback.cards.model_mix.data.handoff_pairs[0]?.count, 1);
  const annIndexedSessions = annIndexed.slides.find(s => s.id === 'rhythm_and_depth')?.data?.total_sessions;
  const annFallbackSessions = annFallback.slides.find(s => s.id === 'rhythm_and_depth')?.data?.total_sessions;
  assert.equal(annIndexedSessions, 2);
  assert.equal(annFallbackSessions, 2);
});

test('R3-Edge-1: pre-window warm-session detection matches across trajectory case and source_id changes in indexed and fallback paths', async (t) => {
  const dir = makeTempDir('gb-r3-edge-1-');
  const ledger = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger.close(1000));

  const nowMs = Date.UTC(2026, 6, 20, 12, 0, 0);
  const preTs = Math.floor(Date.UTC(2026, 5, 1, 10, 0, 0) / 1000); // > 30d before nowMs
  const inTs = Math.floor(Date.UTC(2026, 6, 15, 10, 0, 0) / 1000); // inside 30d window
  await ledger.save([
    {
      event_key: 'r3_cold_pre', source_id: 'src_old', trajectory_id: 'WARM-TRAJ', generation_index: 0,
      model: 'gemini-3-pro', input_tokens: 100, output_tokens: 20, cached_tokens: 0, total_tokens: 120,
      timestamp_seconds: preTs, account_id: 'acc_cold', account_email: 'cold@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
    {
      event_key: 'r3_cold_in', source_id: 'src_new', trajectory_id: 'warm-traj', generation_index: 1,
      model: 'gemini-3-pro', input_tokens: 50, output_tokens: 20, cached_tokens: 200, total_tokens: 270,
      timestamp_seconds: inTs, account_id: 'acc_cold', account_email: 'cold@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
  ]);

  const insFallback = await ledger.queryInsights({ range: '30d', accountId: 'acc_cold', nowMs, locale: 'en' });
  while (!(await ledger.backfillEventIndexStep({ batchSize: 100, timeBudgetMs: 2000 })).ready) {}
  const insIndexed = await ledger.queryInsights({ range: '30d', accountId: 'acc_cold', nowMs, locale: 'en' });

  assert.equal(insFallback.cards.cache_hit.data.cold_start_request_pct, 0);
  assert.equal(insIndexed.cards.cache_hit.data.cold_start_request_pct, 0, 'indexed INTERSECT must fold trajectory case & ignore source_id drift');
  assert.equal(insIndexed.cards.cache_hit.data.warm_cache_hit_pct, insFallback.cards.cache_hit.data.warm_cache_hit_pct);
});

test('R3-Edge-2: replaying an identical pre-upgrade quota snapshot stays idempotent without bumping observation_count', async (t) => {
  const dir = makeTempDir('gb-r3-edge-2-');
  const ledger = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger.close(1000));

  const t1 = Math.floor(Date.UTC(2026, 11, 5, 10, 0, 0) / 1000);
  const resetSec = t1 + 4 * 3600;
  const snaps = extractQuotaCycleSnapshots({
    accountId: 'acc_upg',
    accountEmail: 'upg@example.invalid',
    subscriptionTier: 'PRO',
    nowMs: t1 * 1000,
    quota: {
      source: 'live',
      last_updated: t1,
      subscription_tier: 'PRO',
      is_forbidden: false,
      model_forwarding_rules: {},
      models: [],
      quota_groups: [{
        group_id: 'group_gemini',
        display_name: 'Gemini',
        family: 'gemini',
        observed_at: t1,
        stale: false,
        source: 'live',
        buckets: [{
          bucket_id: 'b1',
          window: '5h',
          remaining_fraction: 0.4,
          remaining_fraction_known: true,
          reset_time: new Date(resetSec * 1000).toISOString(),
          observed_at: t1,
          stale: false,
          source: 'live',
        }],
      }],
    },
  });
  await ledger.recordQuotaCycleSnapshots(snaps);
  await ledger.close(1000);

  // Simulate pre-upgrade DB: observation deduplication table does not have rows for existing snapshot.
  const dbW = new DatabaseSync(ledger.path);
  try {
    dbW.exec('DROP TABLE IF EXISTS quota_cycle_snapshot_observations');
  } finally {
    dbW.close();
  }

  const ledger2 = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger2.close(1000));
  const replayRes = await ledger2.recordQuotaCycleSnapshots(snaps);
  assert.equal(replayRes.recorded, 0, 'first replay of identical pre-upgrade snapshot must be a no-op');
  const rows = await ledger2.loadQuotaCycleSnapshots({ accountId: 'acc_upg', poolKey: 'gemini', windowKind: '5h' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].observation_count, 1, 'observation_count must remain 1 after identical pre-upgrade replay');
});

test('R3-P0-4: read-only inspectConflictingLegacyRateLocks detects pre-fix contaminated locks and conflicting_legacy_only repairs selectively', async (t) => {
  const dir = makeTempDir('gb-r3-p0-4-');
  const ledger = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger.close(1000));

  const tsOld = Math.floor(Date.UTC(2026, 0, 10, 10, 0, 0) / 1000);
  const tsNew = Math.floor(Date.UTC(2026, 6, 10, 10, 0, 0) / 1000);
  const prices = {
    'gemini-3-pro': [
      {
        model: 'gemini-3-pro',
        validFrom: '2026-01-01T00:00:00Z',
        validUntil: '2026-04-01T00:00:00Z',
        input: 10,
        output: 10,
        cached: 1,
        cacheWrite: 2.5,
      },
      {
        model: 'gemini-3-pro',
        validFrom: '2026-04-01T00:00:00Z',
        validUntil: null,
        input: 1,
        output: 1,
        cached: 0.1,
        cacheWrite: 0.25,
      },
    ],
  };
  await ledger.save([
    {
      event_key: 'legacy-shared-r3', legacy_event_key: 'legacy-shared-r3', db_file: 'old.db',
      source_id: 's1', model: 'gemini-3-pro',
      input_tokens: 1000, output_tokens: 0, cached_tokens: 0, total_tokens: 1000,
      timestamp_seconds: tsOld, account_id: 'acc_r3', account_email: 'r3@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
    {
      event_key: 'canonical-new-r3', legacy_event_key: 'legacy-shared-r3', db_file: 'new.db',
      source_id: 's2', model: 'gemini-3-pro',
      input_tokens: 1000, output_tokens: 0, cached_tokens: 0, total_tokens: 1000,
      timestamp_seconds: tsNew, account_id: 'acc_r3', account_email: 'r3@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
  ], { billingPrices: prices });
  await ledger.close(1000);

  // Inject pre-fix contaminated rate_locks on canonical-new-r3 (copied $10/M peer lock -> $0.010 instead of $0.001).
  const db = new DatabaseSync(ledger.path);
  try {
    const oldLock = db.prepare("SELECT unit_price, usd FROM rate_locks WHERE event_key = 'legacy-shared-r3'").get();
    db.prepare("UPDATE rate_locks SET unit_price = ?, usd = ? WHERE event_key = 'canonical-new-r3'").run(oldLock.unit_price, oldLock.usd);

    const audit = inspectConflictingLegacyRateLocks(db, { prices });
    assert.equal(audit.suspiciousCount, 1);
    assert.equal(audit.suspiciousEvents[0].event_key, 'canonical-new-r3');
    assert.equal(audit.suspiciousEvents[0].reason, 'matched_conflicting_legacy_peer_lock');
    assert.ok(Math.abs(audit.suspiciousEvents[0].locked_usd - 0.01) < 1e-9);
    assert.ok(Math.abs(audit.suspiciousEvents[0].expected_usd - 0.001) < 1e-9);

    assert.throws(
      () => revalueLedger(db, ledger.path, {
        action: 'preview',
        mode: 'conflicting_legacy_only',
        prices,
        accounts: [{ id: 'acc_r3', email: 'r3@example.invalid' }],
      }),
      /requires explicit approved targetEventKeys/i,
      'selective preview without explicit targetEventKeys must be rejected',
    );

    const preview = revalueLedger(db, ledger.path, {
      action: 'preview',
      mode: 'conflicting_legacy_only',
      targetEventKeys: ['canonical-new-r3'],
      prices,
      accounts: [{ id: 'acc_r3', email: 'r3@example.invalid' }],
    });
    assert.deepEqual(preview.approvedTargetKeys, ['canonical-new-r3']);
    assert.ok(Math.abs(preview.before - 0.02) < 1e-9);
    assert.ok(Math.abs(preview.after - 0.011) < 1e-9);

    revalueLedger(db, ledger.path, {
      action: 'apply',
      mode: 'conflicting_legacy_only',
      targetEventKeys: ['canonical-new-r3'],
      previewId: preview.previewId,
      confirmed: true,
      prices,
      accounts: [{ id: 'acc_r3', email: 'r3@example.invalid' }],
    });
    const oldAfter = db.prepare("SELECT usd FROM rate_locks WHERE event_key = 'legacy-shared-r3'").get();
    const newAfter = db.prepare("SELECT usd FROM rate_locks WHERE event_key = 'canonical-new-r3'").get();
    assert.ok(Math.abs(Number(oldAfter.usd) - 0.01) < 1e-9, 'legitimate peer lock must stay untouched');
    assert.ok(Math.abs(Number(newAfter.usd) - 0.001) < 1e-9, 'contaminated lock must be repaired to $0.001');

    // Rollback restores exact pre-apply state
    revalueLedger(db, ledger.path, {
      action: 'restore',
      previewId: preview.previewId,
      confirmed: true,
      prices,
      accounts: [{ id: 'acc_r3', email: 'r3@example.invalid' }],
    });
    const newRestored = db.prepare("SELECT usd FROM rate_locks WHERE event_key = 'canonical-new-r3'").get();
    assert.ok(Math.abs(Number(newRestored.usd) - 0.01) < 1e-9);
  } finally {
    db.close();
  }
});

test('R4-P0-03a: pinned all-account snapshot ignores later-added account config and keeps old cursor readable across rebuild', async (t) => {
  const dir = makeTempDir('gb-r4-p0-03a-');
  const geminiDir = makeTempDir('gb-r4-p0-03a-gem-');
  const manager = new UsageStatsManager({ stateDir: dir, geminiDir });
  t.after(() => manager.shutdown(1000));

  const ts = Math.floor(Date.UTC(2026, 6, 15, 10, 0, 0) / 1000);
  const events = [
    {
      event_key: 'r4-p03a-1', db_file: 'a.db', source_id: 's1', model: 'gemini-3-pro',
      input_tokens: 100, output_tokens: 50, cached_tokens: 0, total_tokens: 150,
      timestamp_seconds: ts, account_id: 'acc_A', account_email: 'shared-r4@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
    {
      event_key: 'r4-p03a-2', db_file: 'a.db', source_id: 's2', model: 'gemini-3-pro',
      input_tokens: 100, output_tokens: 50, cached_tokens: 0, total_tokens: 150,
      timestamp_seconds: ts + 10, account_id: 'acc_A', account_email: 'shared-r4@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
    {
      event_key: 'r4-p03a-email-only', db_file: 'a.db', source_id: 's3', model: 'gemini-3-pro',
      input_tokens: 100, output_tokens: 50, cached_tokens: 0, total_tokens: 150,
      timestamp_seconds: ts + 20, account_id: '', account_email: 'shared-r4@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
  ];
  await manager.ledger.save(events);
  // Force large-ledger SQLite snapshot path without needing 50k synthetic rows
  manager.largeLedger = true;
  manager.setKnownAccounts([]);

  const snap1 = await manager.getUsageSummary(true, 'all', 'all');
  const page1 = await manager.getUsageEvents('all', '', 0, 1, snap1.snapshot_id, false, false, 'acc_A', 'all');
  assert.equal(page1.total, 2, 'before acc_A is configured, all-account snapshot drill-down sees only explicit acc_A rows');
  assert.ok(page1.next_cursor, 'page 1 must produce a cursor');

  // Now add acc_A -> shared-r4@example.invalid to live config without writing any ledger events
  manager.setKnownAccounts([{ id: 'acc_A', email: 'shared-r4@example.invalid' }]);

  // Same old snapshot + old cursor must keep exact pinned scope (total = 2, no expiration)
  const page2OldSnap = await manager.getUsageEvents('all', '', 0, 1, snap1.snapshot_id, false, false, 'acc_A', 'all', undefined, page1.next_cursor);
  assert.equal(page2OldSnap.total, 2, 'old snapshot must not fall back to later-added live knownAccounts');
  assert.equal(page2OldSnap.rows.length, 1);

  // Rebuilding all-account summary with updated knownAccounts must produce a distinct snapshot_id
  const snap2 = await manager.getUsageSummary(true, 'all', 'all');
  assert.notEqual(snap2.snapshot_id, snap1.snapshot_id, 'updated knownAccounts must produce a new snapshot_id');
  const pageNewSnap = await manager.getUsageEvents('all', '', 0, 10, snap2.snapshot_id, false, false, 'acc_A', 'all');
  assert.equal(pageNewSnap.total, 3, 'new snapshot with acc_A configured sees email-only history too');

  // Old snapshot remains intact in snapshot map and still serves old cursor
  const page2OldSnapAgain = await manager.getUsageEvents('all', '', 0, 1, snap1.snapshot_id, false, false, 'acc_A', 'all', undefined, page1.next_cursor);
  assert.equal(page2OldSnapAgain.total, 2);
});

test('R4-P0-03b: quota identity change produces a distinct snapshot_id without clobbering prior snapshot or cursor', async (t) => {
  const dir = makeTempDir('gb-r4-p0-03b-');
  const geminiDir = makeTempDir('gb-r4-p0-03b-gem-');
  const manager = new UsageStatsManager({ stateDir: dir, geminiDir });
  t.after(() => manager.shutdown(1000));

  const ts = Math.floor(Date.UTC(2026, 6, 16, 10, 0, 0) / 1000);
  await manager.ledger.save([
    {
      event_key: 'r4-p03b-1', db_file: 'q.db', source_id: 's1', model: 'gemini-3-pro',
      input_tokens: 100, output_tokens: 50, cached_tokens: 0, total_tokens: 150,
      timestamp_seconds: ts, account_id: 'acc_A', account_email: 'quota-r4@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
    {
      event_key: 'r4-p03b-2', db_file: 'q.db', source_id: 's2', model: 'gemini-3-pro',
      input_tokens: 100, output_tokens: 50, cached_tokens: 0, total_tokens: 150,
      timestamp_seconds: ts + 10, account_id: 'acc_A', account_email: 'quota-r4@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
    {
      event_key: 'r4-p03b-email-only', db_file: 'q.db', source_id: 's3', model: 'gemini-3-pro',
      input_tokens: 100, output_tokens: 50, cached_tokens: 0, total_tokens: 150,
      timestamp_seconds: ts + 20, account_id: '', account_email: 'quota-r4@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
  ]);
  manager.largeLedger = true;
  manager.setKnownAccounts([{ id: 'acc_A', email: 'quota-r4@example.invalid' }]);

  const snap1 = await manager.getUsageSummary(true, 'all', 'all');
  const page1 = await manager.getUsageEvents('all', '', 0, 1, snap1.snapshot_id, false, false, 'acc_A', 'all');
  assert.equal(page1.total, 3);
  assert.ok(page1.next_cursor);

  // Write ONLY a conflicting quota snapshot with same email but another explicit account_id (no new ledger events)
  const conflictQuota = extractQuotaCycleSnapshots({
    accountId: 'acc_B',
    accountEmail: 'quota-r4@example.invalid',
    subscriptionTier: 'PRO',
    nowMs: (ts + 60) * 1000,
    quota: {
      source: 'live',
      last_updated: ts + 60,
      subscription_tier: 'PRO',
      is_forbidden: false,
      model_forwarding_rules: {},
      models: [],
      quota_groups: [{
        group_id: 'group_gemini',
        display_name: 'Gemini',
        family: 'gemini',
        observed_at: ts + 60,
        stale: false,
        source: 'live',
        buckets: [{
          bucket_id: 'b1',
          window: '5h',
          remaining_fraction: 0.75,
          remaining_fraction_known: true,
          reset_time: new Date((ts + 18000) * 1000).toISOString(),
          observed_at: ts + 60,
          stale: false,
          source: 'live',
        }],
      }],
    },
  });
  await manager.ledger.recordQuotaCycleSnapshots(conflictQuota);

  // Re-fetch all-account summary: must detect quota identity change and allocate a NEW snapshot_id
  const snap2 = await manager.getUsageSummary(true, 'all', 'all');
  assert.notEqual(snap2.snapshot_id, snap1.snapshot_id, 'quota identity change must yield a new snapshot_id');

  // New snapshot sees isolated count = 2 (email-only row excluded due to conflict with acc_B)
  const pageNew = await manager.getUsageEvents('all', '', 0, 10, snap2.snapshot_id, false, false, 'acc_A', 'all');
  assert.equal(pageNew.total, 2);

  // Old snapshot_id was NOT overwritten, so old cursor continues cleanly with total = 3
  const page2Old = await manager.getUsageEvents('all', '', 0, 1, snap1.snapshot_id, false, false, 'acc_A', 'all', undefined, page1.next_cursor);
  assert.equal(page2Old.total, 3);
  assert.equal(page2Old.rows.length, 1);
});

test('R4-P0-02a: conflicting_legacy_only with zero suspicious locks leaves unrelated unpriced events untouched', async (t) => {
  const dir = makeTempDir('gb-r4-p0-02a-');
  const ledger = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger.close(1000));

  const ts = Math.floor(Date.UTC(2026, 6, 10, 10, 0, 0) / 1000);
  // Save one normal event WITHOUT billingPrices so it has no rate_lock
  await ledger.save([
    {
      event_key: 'normal-unpriced-event', db_file: 'u.db', source_id: 's1', model: 'gemini-3-pro',
      input_tokens: 1000, output_tokens: 0, cached_tokens: 0, total_tokens: 1000,
      timestamp_seconds: ts, account_id: 'acc_u', account_email: 'u@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
  ]);
  await ledger.close(1000);

  const prices = {
    'gemini-3-pro': { input: 1, output: 1, cached: 0.1, cacheWrite: 0.25 },
  };
  const db = new DatabaseSync(ledger.path);
  try {
    db.prepare("DELETE FROM rate_locks WHERE event_key = 'normal-unpriced-event'").run();
    const audit = inspectConflictingLegacyRateLocks(db, { prices });
    assert.equal(audit.suspiciousCount, 0);

    const preview = revalueLedger(db, ledger.path, {
      action: 'preview',
      mode: 'conflicting_legacy_only',
      targetEventKeys: [],
      prices,
      accounts: [],
    });
    assert.equal(preview.changedCount, 0, 'zero suspicious events must produce zero candidate changes');
    assert.equal(preview.samples.length, 0);
    assert.equal(preview.before, 0);
    assert.equal(preview.after, 0);

    revalueLedger(db, ledger.path, {
      action: 'apply',
      mode: 'conflicting_legacy_only',
      targetEventKeys: [],
      previewId: preview.previewId,
      confirmed: true,
      prices,
      accounts: [],
    });
    const lockAfter = db.prepare("SELECT * FROM rate_locks WHERE event_key = 'normal-unpriced-event'").get();
    assert.equal(lockAfter, undefined, 'unrelated unpriced event must remain untouched after selective apply');
  } finally {
    db.close();
  }
});

test('R4-P0-02b: two independent events with legitimate shared historical rate are not misclassified as peer contamination', async (t) => {
  const dir = makeTempDir('gb-r4-p0-02b-');
  const ledger = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger.close(1000));

  const ts1 = Math.floor(Date.UTC(2026, 2, 10, 10, 0, 0) / 1000);
  const ts2 = Math.floor(Date.UTC(2026, 2, 11, 10, 0, 0) / 1000);
  const originalPrices = {
    'gemini-3-pro': { input: 10, output: 10, cached: 1, cacheWrite: 2.5 },
  };
  // Both independent events share a legacy_event_key collision and each legitimately locks at $10/M ($0.010)
  await ledger.save([
    {
      event_key: 'canon-legit-1', legacy_event_key: 'shared-legit-legacy', db_file: 'a.db',
      source_id: 's1', model: 'gemini-3-pro',
      input_tokens: 1000, output_tokens: 0, cached_tokens: 0, total_tokens: 1000,
      timestamp_seconds: ts1, account_id: 'acc_l', account_email: 'l@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
    {
      event_key: 'canon-legit-2', legacy_event_key: 'shared-legit-legacy', db_file: 'b.db',
      source_id: 's2', model: 'gemini-3-pro',
      input_tokens: 1000, output_tokens: 0, cached_tokens: 0, total_tokens: 1000,
      timestamp_seconds: ts2, account_id: 'acc_l', account_email: 'l@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
  ], { billingPrices: originalPrices });
  await ledger.close(1000);

  // Later catalog is replaced with a lower unversioned $1/M price
  const lowerCurrentPrices = {
    'gemini-3-pro': { input: 1, output: 1, cached: 0.1, cacheWrite: 0.25 },
  };
  const db = new DatabaseSync(ledger.path);
  try {
    const audit = inspectConflictingLegacyRateLocks(db, { prices: lowerCurrentPrices });
    const peerMatched = audit.suspiciousEvents.filter(item => item.reason === 'matched_conflicting_legacy_peer_lock');
    assert.equal(peerMatched.length, 0, 'legitimate same-price historical locks must not be flagged as peer contamination');

    const preview = revalueLedger(db, ledger.path, {
      action: 'preview',
      mode: 'conflicting_legacy_only',
      targetEventKeys: [],
      prices: lowerCurrentPrices,
      accounts: [],
    });
    assert.equal(preview.changedCount, 0);
    assert.ok(Math.abs(preview.before - 0.02) < 1e-9);
    assert.ok(Math.abs(preview.after - 0.02) < 1e-9);

    revalueLedger(db, ledger.path, {
      action: 'apply',
      mode: 'conflicting_legacy_only',
      targetEventKeys: [],
      previewId: preview.previewId,
      confirmed: true,
      prices: lowerCurrentPrices,
      accounts: [],
    });
    const lock1 = db.prepare("SELECT usd FROM rate_locks WHERE event_key = 'canon-legit-1'").get();
    const lock2 = db.prepare("SELECT usd FROM rate_locks WHERE event_key = 'canon-legit-2'").get();
    assert.ok(Math.abs(Number(lock1.usd) - 0.01) < 1e-9, 'legitimate lock 1 must remain $0.010');
    assert.ok(Math.abs(Number(lock2.usd) - 0.01) < 1e-9, 'legitimate lock 2 must remain $0.010');
  } finally {
    db.close();
  }
});

test('R4-P0-02c: IPC and UsageStatsManager reject unsupported selective/unknown revalue modes instead of silently widening to force_all', async () => {
  let calledPreview = false;
  let calledApply = false;
  const fakeCtx = {
    stateDir: '/tmp/never-used',
    usageManager: {
      async previewRevalueHistory() {
        calledPreview = true;
        return { previewId: 'unused' };
      },
      async revalueHistory() {
        calledApply = true;
        return { before: 0, after: 0, message: 'unused' };
      },
    },
  };
  await assert.rejects(
    () => handleUsageWriteCommand('api_pricing_revalue_preview', { mode: 'conflicting_legacy_only' }, () => {}, fakeCtx),
    /Unsupported revalue mode/i,
  );
  await assert.rejects(
    () => handleUsageWriteCommand('api_pricing_revalue', { mode: 'conflicting_legacy_only', confirm: true, previewId: '11111111-1111-1111-1111-111111111111' }, () => {}, fakeCtx),
    /Unsupported revalue mode/i,
  );
  await assert.rejects(
    () => handleUsageWriteCommand('api_pricing_revalue_preview', { mode: 'bogus_mode' }, () => {}, fakeCtx),
    /Unsupported revalue mode/i,
  );
  assert.equal(calledPreview, false);
  assert.equal(calledApply, false);
});

test('R4-P1-01: pre-upgrade multi-observation quota migration never fabricates first_observed_at pct or inflates count on mid-window replay', async (t) => {
  const dir = makeTempDir('gb-r4-p1-01-');
  const ledgerPath = join(dir, 'ledger.sqlite');
  const ledger = new UsageLedger(ledgerPath);
  t.after(() => ledger.close(1000));

  const resetSec = Math.floor(Date.UTC(2026, 7, 1, 12, 0, 0) / 1000);
  const t1 = resetSec - 4000;
  const t2 = resetSec - 3000;
  const t3 = resetSec - 2000;
  const t4 = resetSec - 1000;
  const t5 = resetSec - 500;

  const makeSnap = (obsSec, pct) => extractQuotaCycleSnapshots({
    accountId: 'acc_mig',
    accountEmail: 'mig@example.invalid',
    subscriptionTier: 'PRO',
    nowMs: obsSec * 1000,
    quota: {
      source: 'live',
      last_updated: obsSec,
      subscription_tier: 'PRO',
      is_forbidden: false,
      model_forwarding_rules: {},
      models: [],
      quota_groups: [{
        group_id: 'group_gemini',
        display_name: 'Gemini',
        family: 'gemini',
        observed_at: obsSec,
        stale: false,
        source: 'live',
        buckets: [{
          bucket_id: 'b1',
          window: '5h',
          remaining_fraction: pct / 100,
          remaining_fraction_known: true,
          reset_time: new Date(resetSec * 1000).toISOString(),
          observed_at: obsSec,
          stale: false,
          source: 'live',
        }],
      }],
    },
  });

  // Simulate legacy pre-upgrade sequence: 80% -> 70% -> 50% -> 60% (4 observations), then drop observations table
  await ledger.recordQuotaCycleSnapshots(makeSnap(t1, 80));
  await ledger.recordQuotaCycleSnapshots(makeSnap(t2, 70));
  await ledger.recordQuotaCycleSnapshots(makeSnap(t3, 50));
  await ledger.recordQuotaCycleSnapshots(makeSnap(t4, 60));
  await ledger.close(1000);

  const db = new DatabaseSync(ledger.path);
  try {
    db.exec('DROP TABLE IF EXISTS quota_cycle_snapshot_observations');
    db.exec('DROP TABLE IF EXISTS quota_cycle_snapshot_legacy_bounds');
  } finally {
    db.close();
  }

  const ledger2 = new UsageLedger(ledgerPath);
  t.after(() => ledger2.close(1000));

  // Replay 2nd observation (70% at t2): must not inflate observation_count from 4 to 5
  const replay2 = await ledger2.recordQuotaCycleSnapshots(makeSnap(t2, 70));
  assert.equal(replay2.recorded, 0, 'replaying legacy mid-window observation must be a no-op');
  let rows = await ledger2.loadQuotaCycleSnapshots({ accountId: 'acc_mig', poolKey: 'gemini', windowKind: '5h' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].observation_count, 4, 'observation_count must remain 4 after replaying 2nd observation');

  // Inspect observations table: first_observed_at (t1) must NOT have been fabricated with latest pct (60%)
  const dbCheck = new DatabaseSync(ledger.path);
  try {
    const obsAtT1 = dbCheck.prepare('SELECT remaining_pct FROM quota_cycle_snapshot_observations WHERE observed_at = ?').get(t1);
    assert.equal(obsAtT1, undefined, 'migration must not fabricate remaining_pct=60% for first_observed_at');
  } finally {
    dbCheck.close();
  }

  // Replaying 1st observation (80% at t1) also keeps count = 4 and records authentic 80%
  const replay1 = await ledger2.recordQuotaCycleSnapshots(makeSnap(t1, 80));
  assert.equal(replay1.recorded, 0);
  rows = await ledger2.loadQuotaCycleSnapshots({ accountId: 'acc_mig', poolKey: 'gemini', windowKind: '5h' });
  assert.equal(rows[0].observation_count, 4);

  // Genuine new post-upgrade observation (45% at t5 > t4) must increment count to 5
  const nextObs = await ledger2.recordQuotaCycleSnapshots(makeSnap(t5, 45));
  assert.equal(nextObs.recorded, 1);
  rows = await ledger2.loadQuotaCycleSnapshots({ accountId: 'acc_mig', poolKey: 'gemini', windowKind: '5h' });
  assert.equal(rows[0].observation_count, 5);
  assert.equal(rows[0].min_remaining_pct, 45);
  assert.equal(rows[0].latest_remaining_pct, 45);
});

test('R5-P0-03a: renaming account display name and refreshing keeps same snapshot_id and preserves old cursor', async (t) => {
  const dir = makeTempDir('gb-r5-p0-03a-');
  const geminiDir = makeTempDir('gb-r5-p0-03a-gem-');
  const manager = new UsageStatsManager({ stateDir: dir, geminiDir });
  t.after(() => manager.shutdown(1000));

  const ts = Math.floor(Date.UTC(2026, 6, 20, 10, 0, 0) / 1000);
  await manager.ledger.save([
    {
      event_key: 'r5-rename-1', db_file: 'r.db', source_id: 's1', model: 'gemini-3-pro',
      input_tokens: 100, output_tokens: 50, cached_tokens: 0, total_tokens: 150,
      timestamp_seconds: ts, account_id: 'acc_R', account_email: 'rename@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
    {
      event_key: 'r5-rename-2', db_file: 'r.db', source_id: 's2', model: 'gemini-3-pro',
      input_tokens: 100, output_tokens: 50, cached_tokens: 0, total_tokens: 150,
      timestamp_seconds: ts + 10, account_id: 'acc_R', account_email: 'rename@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
  ]);
  manager.largeLedger = true;
  manager.setKnownAccounts([{ id: 'acc_R', email: 'rename@example.invalid', name: 'Name One' }]);

  const snap1 = await manager.getUsageSummary(true, 'all', 'all');
  const page1 = await manager.getUsageEvents('all', '', 0, 1, snap1.snapshot_id, false, false, 'acc_R', 'all');
  assert.equal(page1.total, 2);
  assert.ok(page1.next_cursor);

  // Rename display name only and wait >1s so internal Date.now()/1000 advances
  manager.setKnownAccounts([{ id: 'acc_R', email: 'rename@example.invalid', name: 'Name Two' }]);
  await new Promise(resolve => setTimeout(resolve, 1100));

  const snap2 = await manager.getUsageSummary(true, 'all', 'all');
  assert.equal(snap2.snapshot_id, snap1.snapshot_id, 'display name change alone must keep identical snapshot_id');
  assert.equal(snap2.generated_at, snap1.generated_at, 'reused same-ID snapshot must keep original generated_at');

  const page2 = await manager.getUsageEvents('all', '', 0, 1, snap1.snapshot_id, false, false, 'acc_R', 'all', undefined, page1.next_cursor);
  assert.equal(page2.total, 2);
  assert.equal(page2.rows.length, 1);
});

test('R5-P0-03b: same-day ledger.aggregate rebuild with newer now keeps same snapshot_id and compatible cursor', async (t) => {
  const dir = makeTempDir('gb-r5-p0-03b-');
  const ledger = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger.close(1000));

  const ts = Math.floor(Date.UTC(2026, 6, 21, 10, 0, 0) / 1000);
  await ledger.save([
    {
      event_key: 'r5-day-1', db_file: 'd.db', source_id: 's1', model: 'gemini-3-pro',
      input_tokens: 100, output_tokens: 50, cached_tokens: 0, total_tokens: 150,
      timestamp_seconds: ts, account_id: 'acc_D', account_email: 'day@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
    {
      event_key: 'r5-day-2', db_file: 'd.db', source_id: 's2', model: 'gemini-3-pro',
      input_tokens: 100, output_tokens: 50, cached_tokens: 0, total_tokens: 150,
      timestamp_seconds: ts + 10, account_id: 'acc_D', account_email: 'day@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
  ]);

  const agg1 = await ledger.aggregate({ prices: {}, accounts: [{ id: 'acc_D', email: 'day@example.invalid' }], now: ts + 100 });
  const agg2 = await ledger.aggregate({ prices: {}, accounts: [{ id: 'acc_D', email: 'day@example.invalid' }], now: ts + 105 });
  assert.equal(agg2.snapshot_id, agg1.snapshot_id);

  const page1 = await ledger.events({
    snapshot: agg1.ledger_snapshot,
    period: 'all',
    query: '',
    offset: 0,
    limit: 1,
    accountId: 'acc_D',
    targetEmail: 'day@example.invalid',
  });
  assert.equal(page1.total, 2);
  assert.ok(page1.next_cursor);

  // Cursor created on agg1 must remain valid on same-ID agg2 even though agg2.ledger_snapshot.generatedAt advanced by 5s
  const page2OnAgg2 = await ledger.events({
    snapshot: agg2.ledger_snapshot,
    period: 'all',
    query: '',
    offset: 0,
    limit: 1,
    accountId: 'acc_D',
    targetEmail: 'day@example.invalid',
    cursor: page1.next_cursor,
  });
  assert.equal(page2OnAgg2.total, 2);
  assert.equal(page2OnAgg2.rows.length, 1);
});

test('R5-P0-03c: changing liveFiles produces distinct snapshot_id and keeps prior snapshot and cursor intact', async (t) => {
  const dir = makeTempDir('gb-r5-p0-03c-');
  const ledger = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger.close(1000));

  const ts = Math.floor(Date.UTC(2026, 6, 22, 10, 0, 0) / 1000);
  await ledger.save([
    {
      event_key: 'r5-lf-1', db_file: 'live.db', source_id: 's1', model: 'gemini-3-pro',
      input_tokens: 100, output_tokens: 50, cached_tokens: 0, total_tokens: 150,
      timestamp_seconds: ts, account_id: 'acc_L', account_email: 'lf@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
    {
      event_key: 'r5-lf-2', db_file: 'live.db', source_id: 's2', model: 'gemini-3-pro',
      input_tokens: 100, output_tokens: 50, cached_tokens: 0, total_tokens: 150,
      timestamp_seconds: ts + 10, account_id: 'acc_L', account_email: 'lf@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
    {
      event_key: 'r5-lf-legacy-nosource', db_file: 'legacy.db', model: 'gemini-3-pro',
      input_tokens: 100, output_tokens: 50, cached_tokens: 0, total_tokens: 150,
      timestamp_seconds: ts + 20, account_id: 'acc_L', account_email: 'lf@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
  ]);

  const aggWithoutLegacyLive = await ledger.aggregate({
    prices: {},
    accounts: [{ id: 'acc_L', email: 'lf@example.invalid' }],
    liveFiles: ['live.db'],
    now: ts + 100,
  });
  const aggWithLegacyLive = await ledger.aggregate({
    prices: {},
    accounts: [{ id: 'acc_L', email: 'lf@example.invalid' }],
    liveFiles: ['live.db', 'legacy.db'],
    now: ts + 100,
  });

  assert.equal(aggWithoutLegacyLive.all_time.totals.request_count, 3);
  assert.equal(aggWithLegacyLive.all_time.totals.request_count, 2);
  assert.notEqual(
    aggWithLegacyLive.snapshot_id,
    aggWithoutLegacyLive.snapshot_id,
    'changing liveFiles must generate a distinct snapshot_id so snapshots never collide',
  );

  const p1 = await ledger.events({
    snapshot: aggWithoutLegacyLive.ledger_snapshot,
    period: 'all',
    query: '',
    offset: 0,
    limit: 1,
  });
  assert.equal(p1.total, 3);
  const p2 = await ledger.events({
    snapshot: aggWithoutLegacyLive.ledger_snapshot,
    period: 'all',
    query: '',
    offset: 0,
    limit: 1,
    cursor: p1.next_cursor,
  });
  assert.equal(p2.total, 3);
  assert.equal(p2.rows.length, 1);
});

test('R5-P0-02a: retroactive versioned catalog revision never auto-mutates legitimate locks without explicit approval', async (t) => {
  const dir = makeTempDir('gb-r5-p0-02a-');
  const ledger = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger.close(1000));

  const tsJan = Math.floor(Date.UTC(2026, 0, 15, 10, 0, 0) / 1000);
  const tsJul = Math.floor(Date.UTC(2026, 6, 15, 10, 0, 0) / 1000);
  const originalCatalog = {
    'gemini-3-pro': { input: 10, output: 10, cached: 1, cacheWrite: 2.5 },
  };
  // Both independent events legitimately locked at $10/M ($0.010) under the catalog active at ingest time
  await ledger.save([
    {
      event_key: 'r5-ver-jan', legacy_event_key: 'shared-ver-legacy', db_file: 'jan.db',
      source_id: 's1', model: 'gemini-3-pro',
      input_tokens: 1000, output_tokens: 0, cached_tokens: 0, total_tokens: 1000,
      timestamp_seconds: tsJan, account_id: 'acc_v', account_email: 'v@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
    {
      event_key: 'r5-ver-jul', legacy_event_key: 'shared-ver-legacy', db_file: 'jul.db',
      source_id: 's2', model: 'gemini-3-pro',
      input_tokens: 1000, output_tokens: 0, cached_tokens: 0, total_tokens: 1000,
      timestamp_seconds: tsJul, account_id: 'acc_v', account_email: 'v@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
  ], { billingPrices: originalCatalog });
  await ledger.close(1000);

  // Later, a retroactive versioned catalog lowers the post-April window to $1/M
  const retroactiveCatalog = {
    'gemini-3-pro': [
      { model: 'gemini-3-pro', validFrom: '2026-01-01T00:00:00Z', validUntil: '2026-04-01T00:00:00Z', input: 10, output: 10, cached: 1, cacheWrite: 2.5 },
      { model: 'gemini-3-pro', validFrom: '2026-04-01T00:00:00Z', validUntil: null, input: 1, output: 1, cached: 0.1, cacheWrite: 0.25 },
    ],
  };

  const db = new DatabaseSync(ledger.path);
  try {
    // Without explicit approved targetEventKeys, selective preview MUST reject rather than auto-mutating
    assert.throws(
      () => revalueLedger(db, ledger.path, {
        action: 'preview',
        mode: 'conflicting_legacy_only',
        prices: retroactiveCatalog,
        accounts: [],
      }),
      /requires explicit approved targetEventKeys/i,
    );

    // Explicit empty approval list produces 0 changes and preserves both legitimate $0.010 locks
    const emptyPreview = revalueLedger(db, ledger.path, {
      action: 'preview',
      mode: 'conflicting_legacy_only',
      targetEventKeys: [],
      prices: retroactiveCatalog,
      accounts: [],
    });
    assert.equal(emptyPreview.changedCount, 0);
    revalueLedger(db, ledger.path, {
      action: 'apply',
      mode: 'conflicting_legacy_only',
      targetEventKeys: [],
      previewId: emptyPreview.previewId,
      confirmed: true,
      prices: retroactiveCatalog,
      accounts: [],
    });
    const julLock = db.prepare("SELECT usd FROM rate_locks WHERE event_key = 'r5-ver-jul'").get();
    assert.ok(Math.abs(Number(julLock.usd) - 0.01) < 1e-9, 'legitimate July lock must remain $0.010');
  } finally {
    db.close();
  }
});

test('R5-P0-02b: selective revaluation ignores non-conflicting keys and blocks apply with mismatched targetEventKeys', async (t) => {
  const dir = makeTempDir('gb-r5-p0-02b-');
  const ledger = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger.close(1000));

  const tsJan = Math.floor(Date.UTC(2026, 0, 15, 10, 0, 0) / 1000);
  const tsJul = Math.floor(Date.UTC(2026, 6, 15, 10, 0, 0) / 1000);
  const prices = {
    'gemini-3-pro': [
      { model: 'gemini-3-pro', validFrom: '2026-01-01T00:00:00Z', validUntil: '2026-04-01T00:00:00Z', input: 10, output: 10, cached: 1, cacheWrite: 2.5 },
      { model: 'gemini-3-pro', validFrom: '2026-04-01T00:00:00Z', validUntil: null, input: 1, output: 1, cached: 0.1, cacheWrite: 0.25 },
    ],
  };
  await ledger.save([
    {
      event_key: 'r5-b-normal', db_file: 'n.db', source_id: 's0', model: 'gemini-3-pro',
      input_tokens: 1000, output_tokens: 0, cached_tokens: 0, total_tokens: 1000,
      timestamp_seconds: tsJul, account_id: 'acc_b', account_email: 'b@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
  ]);
  await ledger.save([
    {
      event_key: 'r5-b-old', legacy_event_key: 'r5-b-old', db_file: 'old.db',
      source_id: 's1', model: 'gemini-3-pro',
      input_tokens: 1000, output_tokens: 0, cached_tokens: 0, total_tokens: 1000,
      timestamp_seconds: tsJan, account_id: 'acc_b', account_email: 'b@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
    {
      event_key: 'r5-b-new', legacy_event_key: 'r5-b-old', db_file: 'new.db',
      source_id: 's2', model: 'gemini-3-pro',
      input_tokens: 1000, output_tokens: 0, cached_tokens: 0, total_tokens: 1000,
      timestamp_seconds: tsJul, account_id: 'acc_b', account_email: 'b@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
  ], { billingPrices: prices });
  await ledger.close(1000);

  const db = new DatabaseSync(ledger.path);
  try {
    const oldLock = db.prepare("SELECT unit_price, usd FROM rate_locks WHERE event_key = 'r5-b-old'").get();
    db.prepare("UPDATE rate_locks SET unit_price = ?, usd = ? WHERE event_key = 'r5-b-new'").run(oldLock.unit_price, oldLock.usd);

    // Passing both an unrelated normal key and the approved conflicting key must ONLY approve/mutate the conflicting key
    const preview = revalueLedger(db, ledger.path, {
      action: 'preview',
      mode: 'conflicting_legacy_only',
      targetEventKeys: ['r5-b-normal', 'r5-b-new'],
      prices,
      accounts: [],
    });
    assert.deepEqual(preview.approvedTargetKeys, ['r5-b-new']);
    assert.equal(preview.changedCount, 1);

    // Passing mismatched targetEventKeys on apply must be rejected
    assert.throws(
      () => revalueLedger(db, ledger.path, {
        action: 'apply',
        mode: 'conflicting_legacy_only',
        targetEventKeys: [],
        previewId: preview.previewId,
        confirmed: true,
        prices,
        accounts: [],
      }),
      /missing approved key/i,
    );

    revalueLedger(db, ledger.path, {
      action: 'apply',
      mode: 'conflicting_legacy_only',
      targetEventKeys: ['r5-b-new'],
      previewId: preview.previewId,
      confirmed: true,
      prices,
      accounts: [],
    });
    assert.equal(db.prepare("SELECT * FROM rate_locks WHERE event_key = 'r5-b-normal'").get(), undefined);
    const repaired = db.prepare("SELECT usd FROM rate_locks WHERE event_key = 'r5-b-new'").get();
    assert.ok(Math.abs(Number(repaired.usd) - 0.001) < 1e-9);
  } finally {
    db.close();
  }
});

test('R6-P1: zero-change selective revaluation apply/restore preserves rate_changes version and keeps pinned snapshot cursor valid', async (t) => {
  const dir = makeTempDir('gb-r6-p1-');
  const ledger = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger.close(1000));

  const ts = Math.floor(Date.UTC(2026, 6, 25, 10, 0, 0) / 1000);
  const prices = {
    'gemini-3-pro': { input: 1, output: 1, cached: 0.1, cacheWrite: 0.25 },
  };
  await ledger.save([
    {
      event_key: 'r6-p1-1', db_file: 'z.db', source_id: 's1', model: 'gemini-3-pro',
      input_tokens: 1000, output_tokens: 0, cached_tokens: 0, total_tokens: 1000,
      timestamp_seconds: ts, account_id: 'acc_z', account_email: 'z@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
    {
      event_key: 'r6-p1-2', db_file: 'z.db', source_id: 's2', model: 'gemini-3-pro',
      input_tokens: 1000, output_tokens: 0, cached_tokens: 0, total_tokens: 1000,
      timestamp_seconds: ts + 10, account_id: 'acc_z', account_email: 'z@example.invalid',
      account_confidence: 'observed', environment_kind: 'local', environment_id: 'local',
    },
  ], { billingPrices: prices });

  const agg = await ledger.aggregate({ prices, accounts: [{ id: 'acc_z', email: 'z@example.invalid' }], now: ts + 60 });
  const versionBefore = await ledger.version();
  const page1 = await ledger.events({
    snapshot: agg.ledger_snapshot,
    period: 'all',
    query: '',
    offset: 0,
    limit: 1,
  });
  assert.equal(page1.total, 2);
  assert.ok(page1.next_cursor);

  // Close worker before direct SQLite revalueLedger call, then reopen to verify cursor continuity
  await ledger.close(1000);
  const db = new DatabaseSync(ledger.path);
  try {
    const preview = revalueLedger(db, ledger.path, {
      action: 'preview',
      mode: 'conflicting_legacy_only',
      targetEventKeys: [],
      prices,
      accounts: [{ id: 'acc_z', email: 'z@example.invalid' }],
    });
    assert.equal(preview.changedCount, 0);

    revalueLedger(db, ledger.path, {
      action: 'apply',
      mode: 'conflicting_legacy_only',
      targetEventKeys: [],
      previewId: preview.previewId,
      confirmed: true,
      prices,
      accounts: [{ id: 'acc_z', email: 'z@example.invalid' }],
    });
  } finally {
    db.close();
  }

  const ledger2 = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger2.close(1000));
  const versionAfter = await ledger2.version();
  assert.equal(versionAfter, versionBefore, 'zero-change revaluation must not advance rate_changes version');

  const page2 = await ledger2.events({
    snapshot: agg.ledger_snapshot,
    period: 'all',
    query: '',
    offset: 0,
    limit: 1,
    cursor: page1.next_cursor,
  });
  assert.equal(page2.total, 2);
  assert.equal(page2.rows.length, 1);
});

test('readQuotaCycleSnapshotsForInsights batched probes use covering account/email indexes without events_active_order fallback', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(V3_EVENTS_TABLE_SQL);
    for (const sql of V3_SECONDARY_TABLES_SQL) db.exec(sql);
    for (const sql of V3_INDEXES_AND_TRIGGERS_SQL) db.exec(sql);
    db.exec('PRAGMA user_version = 3;');

    const nowSec = 1780000000;
    const baseStart = nowSec - 7 * 86400;
    const insertEv = db.prepare(`
      INSERT INTO events(
        event_key, timestamp, account_id, account_email, account_email_lower,
        model, total_tokens, is_synthetic, is_superseded
      ) VALUES (?, ?, ?, ?, ?, 'claude-opus-4-6', 1000, 0, 0)
    `);
    insertEv.run('ev_dual_id', baseStart + 3600, 'acc_1', 'u1@example.invalid', 'u1@example.invalid');
    insertEv.run('ev_legacy_email', baseStart + 86400 + 3600, '', 'u2@example.invalid', 'u2@example.invalid');
    insertEv.run('ev_email_only', baseStart + 2 * 86400 + 3600, 'acc_3', 'u3@example.invalid', 'u3@example.invalid');
    insertEv.run('ev_anon', baseStart + 3 * 86400 + 3600, '', '', '');

    const insertSnap = db.prepare(`
      INSERT INTO quota_cycle_snapshots(
        snapshot_key, account_id, account_email, account_email_lower,
        subscription_tier, environment_kind, environment_id,
        pool_key, pool_display_name, is_standalone,
        included_subfamilies, excluded_subfamilies, window_kind,
        cycle_start_sec, cycle_reset_sec, cycle_bucket_sec,
        min_remaining_pct, latest_remaining_pct, max_used_pct,
        first_observed_at, last_observed_at, peak_observed_at,
        observation_count, source
      ) VALUES (?, ?, ?, ?, 'PRO', 'local', 'local', 'claude', 'Claude', 0, '[]', '[]', '5h', ?, ?, ?, 40, 40, 60, ?, ?, ?, 1, 'live')
    `);
    const addSnap = (key, aid, email, start) => {
      const reset = start + 5 * 3600;
      insertSnap.run(key, aid, email, email, start, reset, reset, start + 60, reset - 60, reset - 60);
    };
    addSnap('snap_dual_id', 'acc_1', 'u1@example.invalid', baseStart);
    addSnap('snap_dual_legacy', 'acc_2', 'u2@example.invalid', baseStart + 86400);
    addSnap('snap_email_only', '', 'u3@example.invalid', baseStart + 2 * 86400);
    addSnap('snap_anon', '', '', baseStart + 3 * 86400);

    const capturedBatchedProbes = [];
    const origPrepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      const stmt = origPrepare(sql);
      if (sql.includes('json_each(?)')) {
        const origAll = stmt.all.bind(stmt);
        stmt.all = (...args) => {
          capturedBatchedProbes.push({ sql, args });
          return origAll(...args);
        };
      }
      return stmt;
    };

    const matched = readQuotaCycleSnapshotsForInsights(
      db,
      { sinceResetExclusiveSec: baseStart - 3600, maxCycleStartSec: nowSec + 1, maxObservedAtSec: nowSec + 1, minUsedPct: 10, limit: 5000 },
      nowSec + 1,
      true,
      [
        ['acc_1', 'u1@example.invalid'],
        ['acc_2', 'u2@example.invalid'],
      ],
    );
    db.prepare = origPrepare;

    assert.deepEqual(
      matched.map((r) => r.snapshot_key),
      ['snap_dual_id', 'snap_dual_legacy', 'snap_email_only', 'snap_anon'],
    );
    assert.ok(
      capturedBatchedProbes.some((p) => p.sql.includes('e.account_id = json_extract')),
      'must run batched account_id probe',
    );
    assert.ok(
      capturedBatchedProbes.some((p) => p.sql.includes("e.account_id = '' AND e.account_email_lower = json_extract")),
      'must run batched legacy empty-account_id email probe',
    );

    for (const { sql, args } of capturedBatchedProbes) {
      const planRows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args);
      const planText = planRows.map((r) => String(r.detail ?? '')).join('\n');
      assert.match(
        planText,
        /events_active_(?:acc|email)_time/,
        `expected events_active_acc_time or events_active_email_time in query plan:\n${planText}`,
      );
      assert.doesNotMatch(
        planText,
        /events_active_order/,
        `batched probe must not fall back to events_active_order:\n${planText}`,
      );
    }
  } finally {
    db.close();
  }
});

test('readQuotaCycleSnapshotsForInsights query count stays O(pages) on 2,500 snapshots instead of scaling linearly', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(V3_EVENTS_TABLE_SQL);
    for (const sql of V3_SECONDARY_TABLES_SQL) db.exec(sql);
    for (const sql of V3_INDEXES_AND_TRIGGERS_SQL) db.exec(sql);
    db.exec('PRAGMA user_version = 3;');

    const nowSec = 1780000000;
    const startSec = nowSec - 90 * 86400;
    db.exec('BEGIN IMMEDIATE');
    const insertEv = db.prepare(`
      INSERT INTO events(
        event_key, timestamp, account_id, account_email, account_email_lower,
        model, total_tokens, is_synthetic, is_superseded
      ) VALUES (?, ?, ?, ?, ?, 'claude-opus-4-6', 1000, 0, 0)
    `);
    const insertSnap = db.prepare(`
      INSERT INTO quota_cycle_snapshots(
        snapshot_key, account_id, account_email, account_email_lower,
        subscription_tier, environment_kind, environment_id,
        pool_key, pool_display_name, is_standalone,
        included_subfamilies, excluded_subfamilies, window_kind,
        cycle_start_sec, cycle_reset_sec, cycle_bucket_sec,
        min_remaining_pct, latest_remaining_pct, max_used_pct,
        first_observed_at, last_observed_at, peak_observed_at,
        observation_count, source
      ) VALUES (?, ?, ?, ?, 'PRO', 'local', 'local', 'claude', 'Claude', 0, '[]', '[]', '5h', ?, ?, ?, 40, 40, 60, ?, ?, ?, 1, 'live')
    `);
    for (let i = 0; i < 2500; i++) {
      const aid = `acc_${i % 4}`;
      const email = `u${i % 4}@example.invalid`;
      const s = startSec + i * 2400;
      const r = s + 5 * 3600;
      insertEv.run(`ev_${i}`, s + 1200, aid, email, email);
      insertSnap.run(`snap_${i}`, aid, email, email, s, r, r, s + 60, r - 60, r - 60);
    }
    db.exec('COMMIT');

    let totalExecCount = 0;
    let probeExecCount = 0;
    const origPrepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      const stmt = origPrepare(sql);
      const isProbe = sql.includes('FROM events');
      for (const fn of ['get', 'all']) {
        const orig = stmt[fn].bind(stmt);
        stmt[fn] = (...args) => {
          totalExecCount++;
          if (isProbe) probeExecCount++;
          return orig(...args);
        };
      }
      return stmt;
    };

    const matched = readQuotaCycleSnapshotsForInsights(
      db,
      { sinceResetExclusiveSec: startSec, maxCycleStartSec: nowSec + 1, maxObservedAtSec: nowSec + 1, minUsedPct: 10, limit: 5000 },
      nowSec + 1,
      true,
      [
        ['acc_0', 'u0@example.invalid'],
        ['acc_1', 'u1@example.invalid'],
        ['acc_2', 'u2@example.invalid'],
        ['acc_3', 'u3@example.invalid'],
      ],
    );
    db.prepare = origPrepare;

    assert.equal(matched.length, 2500);
    assert.ok(probeExecCount < 10, `expected O(pages) probe queries (<10), got ${probeExecCount}`);
    assert.ok(totalExecCount < 20, `expected bounded total SQLite queries (<20), got ${totalExecCount}`);
  } finally {
    db.close();
  }
});

test('F06: getUsageEvents only retains snapshot pins on successful queries and never leaks pins on validation or read failures', async () => {
  const { getUsageEvents } = await import('../dist/usage/manager-collect-summary.js');
  const { releaseSnapshotOnState } = await import('../dist/usage/manager-state-caches.js');

  const initialExpires = Date.now() + 5_000;
  const snap = {
    pins: 0,
    expires: initialExpires,
    ledger: { accountId: 'acc-a', environmentId: 'local' },
    summary: { generated_at: 1, snapshot_id: 's1', availability: 'live', scan_scope_description: 'test' },
  };
  let shouldThrow = true;
  const host = {
    getSummaryCacheKey: () => '',
    snapshots: new Map([['s1', snap]]),
    cachedSummariesByAccount: new Map(),
    knownAccounts: [],
    ledger: {
      events: async () => {
        if (shouldThrow) throw new Error('ledger read failed');
        return { rows: [], total: 0, next_cursor: null };
      },
    },
  };

  await assert.rejects(() => getUsageEvents(host, 'today', '', 0, 50, 's1', true, false, 'acc-b'), /账号范围|mismatch/i);
  assert.equal(snap.pins, 0);
  assert.equal(snap.expires, initialExpires);

  await assert.rejects(() => getUsageEvents(host, 'today', '', 0, 50, 's1', true, false, 'acc-a', 'ssh:other'), /mismatch|范围/i);
  assert.equal(snap.pins, 0);
  assert.equal(snap.expires, initialExpires);

  await assert.rejects(() => getUsageEvents(host, 'custom', '', 0, 50, 's1', true, false, 'acc-a'), /range|日期/i);
  assert.equal(snap.pins, 0);
  assert.equal(snap.expires, initialExpires);

  await assert.rejects(() => getUsageEvents(host, 'today', '', 0, 50, 's1', true, false, 'acc-a'), /ledger read failed/);
  assert.equal(snap.pins, 0);
  assert.equal(snap.expires, initialExpires);

  shouldThrow = false;
  await getUsageEvents(host, 'today', '', 0, 50, 's1', true, false, 'acc-a');
  assert.equal(snap.pins, 1);
  assert.ok(snap.expires > Date.now() + 500_000);
  releaseSnapshotOnState(host, 's1');
  assert.equal(snap.pins, 0);

  const memExpires = Date.now() + 5_000;
  const memSnap = {
    pins: 0,
    expires: memExpires,
    events: [],
    prices: {},
    rawPricing: {},
    summary: { generated_at: 1, snapshot_id: 'm1', availability: 'live', scan_scope_description: 'test' },
  };
  const memHost = {
    ...host,
    snapshots: new Map([['m1', memSnap]]),
    memoryCursorKey: 'secret',
    resolvePricing: () => null,
    lockedCost: () => null,
    rateLocksDirty: false,
    saveRateLocks: async () => {},
  };
  await assert.rejects(() => getUsageEvents(memHost, 'today', '', 0, 50, 'm1', true, false, undefined, undefined, undefined, 'invalid-cursor'));
  assert.equal(memSnap.pins, 0);
  assert.equal(memSnap.expires, memExpires);
});
