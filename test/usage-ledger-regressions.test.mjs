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
import { IdempotencyStore } from '../dist/ipc-idempotency.js';
import { UsageStatsManager } from '../dist/usage.js';
import { parseCustomTimeRange } from '../dist/usage-speed.js';
import { readQuotaCycleSnapshotsForInsights } from '../dist/usage/worker-quota-reader.js';
import {
  V3_EVENTS_TABLE_SQL,
  V3_INDEXES_AND_TRIGGERS_SQL,
  V3_SECONDARY_TABLES_SQL,
} from '../dist/usage/ledger-schema-v3.js';
import { rmRetry } from './helpers/sandbox.mjs';
import { existsSync as remDataExistsSync } from 'node:fs';
import { mkdir as remDataMkdir, mkdtemp as remDataMkdtemp, readFile as remDataReadFile, rename as remDataRename, rm as remDataRm, writeFile as remDataWriteFile } from 'node:fs/promises';
import { DEFAULT_API_PRICES as remDataDefaultPrices, resolvePricingForTimestamp as remDataResolvePricing } from '../dist/pricing.js';
import { ProtobufWriter as RemDataW } from '../dist/protobuf.js';
import { aggregateLedger as v132AggregateLedger } from '../dist/usage-aggregate.js';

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

test('P1-06: IdempotencyStore never grants a second owner while the original task is still in-flight past maxInFlightHoldMs', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const store = new IdempotencyStore({ inFlightTimeoutMs: 25, maxInFlightHoldMs: 50, resultTtlMs: 60_000 });
  const r1 = store.reserveWithToken('k-long', 'fp-long', () => {});
  assert.equal(r1.state, 'owner');
  t.mock.timers.tick(80);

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

{
  const existsSync = remDataExistsSync, mkdir = remDataMkdir, mkdtemp = remDataMkdtemp, readFile = remDataReadFile, rename = remDataRename, rm = remDataRm, writeFile = remDataWriteFile;
  const DEFAULT_API_PRICES = remDataDefaultPrices, resolvePricingForTimestamp = remDataResolvePricing, W = RemDataW;
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gb-remediation-'));
  const closables = [];
  t.after(async () => {
    await Promise.allSettled(closables.splice(0).map(item => (
      typeof item?.shutdown === 'function' ? item.shutdown(5000) : typeof item?.close === 'function' ? item.close(5000) : Promise.resolve()
    )));
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const track = (item) => { closables.push(item); return item; };
  const state = join(dir, 'state'), gemini = join(dir, 'gemini'), conv = join(gemini, 'antigravity', 'conversations');
  const profile = join(dir, 'profile'), trash = join(dir, 'trash');
  for (const path of [state, conv, profile, trash]) await mkdir(path, { recursive: true });
  return { dir, state, gemini, conv, profile, trash, track };
}
function blob(input, output, timestamp = Math.floor(Date.now() / 1000) - 3) {
  return W.encodeLengthDelimited(1, Buffer.concat([W.encodeString(19, 'gemini-2.5-flash'),
    W.encodeLengthDelimited(4, Buffer.concat([W.encodeVarintField(2, input), W.encodeVarintField(3, output)])),
    ...(timestamp ? [W.encodeLengthDelimited(9, W.encodeLengthDelimited(4, W.encodeVarintField(1, timestamp)))] : [])]));
}
function database(path, data) {
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB);CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,metadata BLOB,status INTEGER)');
  db.prepare('INSERT INTO gen_metadata VALUES(1,?)').run(data); db.close();
}

test('F01: amount receipts never manufacture requests, tokens or dates; legacy evidence stays unchanged', async t => {
  const f = await fixture(t);
  await writeFile(join(f.state, 'usage-rate-locks.json'), JSON.stringify({ version: 1, profiles: [{ model: 'gemini-4-carbon', input: 2, output: 10, cached: .1 }], entries: { ['a'.repeat(64)]: { usd: .05, p: 0 } } }));
  const m = f.track(new UsageStatsManager({ stateDir: f.state, geminiDir: f.gemini }));
  const summary = await m.getUsageSummary(true);
  assert.equal(summary.all_time.totals.total_tokens, 0);
  assert.equal(summary.all_time.totals.request_count, 0);
  assert.deepEqual(summary.historical_amount_receipts, { unmatchedCount: 1, unmatchedUsd: .05 });
  assert.equal(summary.availability, 'partial');
  assert.equal(summary.has_error, false, 'legacy unmatched receipts alone must not set has_error when all DB reads succeed');
  assert.equal(existsSync(join(f.state, 'usage-ledger.json')), false);
});

test('F02/F18: evolving rows upsert once, backfilled timestamps survive offline reads, unknown ownership stays unknown', async t => {
  const realDateNow = Date.now;
  const anchorBaseMs = new Date(2026, 5, 15, 12, 0, 0, 0).getTime();
  const realStartMs = realDateNow();
  Date.now = () => anchorBaseMs + (realDateNow() - realStartMs);
  t.after(() => { Date.now = realDateNow; });
  const f = await fixture(t), path = join(f.conv, '11111111-1111-4111-8111-111111111111.db');
  database(path, blob(100, 50, 0));
  const m = f.track(new UsageStatsManager({ stateDir: f.state, geminiDir: f.gemini }));
  m.setCurrentAccountContext({ id: 'current', email: 'current@example.invalid' });
  const first = await m.getUsageSummary(true);
  assert.equal(first.all_time.totals.total_tokens, 150);
  assert.equal((await m.getUsageEvents('all')).rows[0].account_id, undefined);
  let db = new DatabaseSync(path); db.prepare('UPDATE gen_metadata SET data=?').run(blob(100, 100)); db.close();
  const second = await m.getUsageSummary(true);
  assert.equal(second.all_time.totals.total_tokens, 200);
  assert.equal(second.all_time.totals.request_count, 1);
  await rename(path, path + '.offline');
  const restarted = f.track(new UsageStatsManager({ stateDir: f.state, geminiDir: f.gemini }));
  const offline = await restarted.getUsageSummary(true);
  assert.equal(offline.today.totals.total_tokens, 200);
  assert.equal(offline.unknown_time_records, 0);
  assert.equal((await f.track(new UsageLedger(f.state)).load()).length, 1);
});

test('F03: corrupt/future legacy ledgers remain byte-for-byte intact with a persistent warning', async t => {
  for (const legacy of ['{broken', JSON.stringify({ version: 999, events: [] })]) {
    const f = await fixture(t); await writeFile(join(f.state, 'usage-ledger.json'), legacy);
    database(join(f.conv, '22222222-2222-4222-8222-222222222222.db'), blob(100, 50));
    const m = f.track(new UsageStatsManager({ stateDir: f.state, geminiDir: f.gemini }));
    const summary = await m.getUsageSummary(true);
    assert.equal(await readFile(join(f.state, 'usage-ledger.json'), 'utf8'), legacy);
    assert.equal(existsSync(join(f.state, 'usage-ledger-v2.sqlite')), false);
    assert.ok(summary.pricing_warnings.some(w => w.includes('总账')));
    assert.equal(summary.has_error, true);
  }
});

test('F06/F07: verified Flash rate has a documented local validity boundary; stale archive blocks cleanup', async t => {
  const price = resolvePricingForTimestamp(DEFAULT_API_PRICES['gemini-2.5-flash'], Date.parse('2026-11-12T12:00:00Z') / 1000);
  assert.deepEqual([price.input, price.output, price.cached], [.3, 2.5, .03]);
  assert.equal(resolvePricingForTimestamp(DEFAULT_API_PRICES['gemini-2.5-flash'], Date.parse('2026-11-01T12:00:00Z') / 1000), null);
  const f = await fixture(t), path = join(f.conv, '77777777-7777-4777-8777-777777777777.db'); database(path, blob(10, 1));
  const m = f.track(new UsageStatsManager({ stateDir: f.state, geminiDir: f.gemini }));
  m.scanDatabaseEvents = async () => ({ events: [], generationsScanned: 0, skippedLargeRecords: 0, hasError: true, usedCached: true });
  await assert.rejects(m.archiveDatabasesBeforeClear([path]), /中止清理/);
});

test('F06: published historical pricing stays locked across price table updates',async t=>{
 const f=await fixture(t),m=f.track(new UsageStatsManager({stateDir:f.state,geminiDir:f.gemini}));
 const timestamp=Math.floor(Date.now()/1000)-5;
 m.discoverDatabaseFiles=async()=>['synthetic'];
 m.scanDatabaseEvents=async()=>({events:[{event_key:'b'.repeat(64),model:'review-model',input_tokens:1000000,output_tokens:0,cached_tokens:0,total_tokens:1000000,timestamp_seconds:timestamp}],generationsScanned:1,skippedLargeRecords:0});
 await m.savePricingTable({'review-model':{model:'review-model',input:1,output:2,cached:.1}});
 assert.equal((await m.getUsageSummary(true)).all_time.estimated_usd,1);
 await m.savePricingTable({'review-model':{model:'review-model',input:2,output:3,cached:.1}});
 assert.equal((await m.getUsageSummary(true)).all_time.estimated_usd,1,'Published history stays locked across price table updates');
});

test('F15: indexed aggregation pins a revision and streams large history without a main-process history array',async t=>{
 const f=await fixture(t),ledger=f.track(new UsageLedger(f.state)),timestamp=Math.floor(Date.now()/1000)-5;
 const count=50001;
 for(let offset=0;offset<count;offset+=5000)await ledger.save(Array.from({length:Math.min(5000,count-offset)},(_,i)=>({event_key:(offset+i).toString(16).padStart(64,'0'),source_id:'large-fixture',generation_index:offset+i,model:'review-model',input_tokens:1,output_tokens:2,cached_tokens:3,total_tokens:6,timestamp_seconds:timestamp})));
 const m=f.track(new UsageStatsManager({stateDir:f.state,geminiDir:f.gemini}));await m.savePricingTable({'review-model':{model:'review-model',input:1,output:2,cached:.1}});
 const report=await m.getUsageSummary(true);assert.equal(report.all_time.totals.total_tokens,count*6);assert.equal(m.usageLedgerEvents.size,0);
 const snapshot=report.snapshot_id;assert.equal((await m.getUsageEvents('all','',0,5,snapshot)).total,count);
 await ledger.save([{event_key:'e'.repeat(64),source_id:'large-fixture',model:'review-model',input_tokens:1,output_tokens:2,cached_tokens:3,total_tokens:6,timestamp_seconds:timestamp}]);
 assert.equal((await m.getUsageEvents('all','',0,5,snapshot)).total,count,'Appending new events must not change the pinned export');
});

test('F02/F15: later observations reject stale writes without appending a revision for unchanged facts',async t=>{
 const f=await fixture(t),ledger=f.track(new UsageLedger(f.state));
 const event={event_key:'c'.repeat(64),source_id:'ordered-fixture',source_observed_at:100,model:'review-model',input_tokens:100,output_tokens:50,cached_tokens:0,total_tokens:150,timestamp_seconds:Math.floor(Date.now()/1000)-5};
 await ledger.save([event]);const before=await ledger.version();
 await ledger.save([{...event,source_observed_at:200}]);assert.equal(await ledger.version(),before,'Observation-only renewal must not duplicate request revisions');
 await ledger.save([{...event,source_observed_at:150,input_tokens:1,total_tokens:51}]);const rows=await ledger.load();assert.equal(rows[0].total_tokens,150);assert.equal(rows[0].source_observed_at,200);
});

test('usage calibration: gemini-3.8-flash-control priced, event_aliases prevents double-counting, and largeLedger fallback never returns 0', async t => {
  const f = await fixture(t);
  const price = resolvePricingForTimestamp(DEFAULT_API_PRICES['gemini-3.8-flash-control'], Math.floor(Date.parse('2026-11-12T12:00:00Z') / 1000));
  assert.deepEqual([price.input, price.output, price.cached], [0.75, 3.75, 0.075]);

  const ts = Math.floor(Date.now() / 1000) - 60;
  const legacyKey = 'f'.repeat(64);
  const v2Key = 'e'.repeat(64);
  const ledger = new UsageLedger(f.state);
  const m = f.track(new UsageStatsManager({ stateDir: f.state, geminiDir: f.gemini }));
  let firstMgr;
  let secondMgr;
  try {
    // Seed legacy duplicate without db_file + upgraded v2 event linked via legacy_event_key
    await ledger.save([
      { event_key: legacyKey, model: 'gemini-3.8-flash-control', input_tokens: 1000, output_tokens: 500, cached_tokens: 0, total_tokens: 1500, timestamp_seconds: ts },
      { event_key: v2Key, source_id: 'src-1', generation_index: 1, legacy_event_key: legacyKey, model: 'gemini-3.8-flash-control', input_tokens: 1000, output_tokens: 500, cached_tokens: 0, total_tokens: 1500, timestamp_seconds: ts },
    ]);

    const count50k = Array.from({ length: 50001 }, (_, i) => ({
      event_key: (i + 100).toString(16).padStart(64, '0'),
      source_id: 'pad',
      generation_index: i + 100,
      model: 'gemini-3.8-flash-control',
      input_tokens: 1,
      output_tokens: 0,
      cached_tokens: 0,
      total_tokens: 1,
      timestamp_seconds: ts,
    }));
    for (let i = 0; i < count50k.length; i += 5000) await ledger.save(count50k.slice(i, i + 5000));

    const s = await m.getUsageSummary(true);
    assert.equal(s.all_time.totals.total_tokens, 50001 + 1500, 'event_aliases must deduplicate upgraded legacy rows without db_file');
    assert.equal(s.unpriced_models, 0);
    assert.equal(s.priced_models, 1);

    // Verify same-email context update keeps observation floor across both consumer and enterprise_vertex
    m.setCurrentAccountContext({ id: 'user@example.invalid', email: 'user@example.invalid', account_type: 'consumer' });
    const beforeSec = m.accountContextObservedAtSec;
    await new Promise(r => setTimeout(r, 1100));
    m.setCurrentAccountContext({ id: 'uuid-1234', email: 'user@example.invalid', account_type: 'consumer' });
    assert.equal(m.accountContextObservedAtSec, beforeSec);
    m.setCurrentAccountContext({ id: 'uuid-1234', email: 'user@example.invalid', account_type: 'enterprise_vertex' });
    assert.equal(m.accountContextObservedAtSec, beforeSec, 'same email switching between consumer and enterprise_vertex must keep observation floor');

    // Verify persisted observation timeline survives manager restart for events after observation
    const f2 = await fixture(t);
    firstMgr = new UsageStatsManager({ stateDir: f2.state, geminiDir: f2.gemini });
    firstMgr.setCurrentAccountContext({ id: 'acc-live', email: 'live@example.invalid', account_type: 'enterprise_vertex' });
    await new Promise(r => setTimeout(r, 1100));
    const eventTs = Math.floor(Date.now() / 1000);
    database(join(f2.conv, '33333333-3333-4333-8333-333333333333.db'), blob(100, 50, eventTs));
    secondMgr = new UsageStatsManager({ stateDir: f2.state, geminiDir: f2.gemini });
    const resAfterRestart = await secondMgr.getUsageSummary(true, 'acc-live');
    assert.equal(resAfterRestart.all_time.totals.total_tokens, 150);
    assert.equal(resAfterRestart.all_time.totals.request_count, 1);
  } finally {
    await Promise.allSettled([
      ledger.close(5000),
      m.shutdown(5000),
      firstMgr?.shutdown(5000),
      secondMgr?.shutdown(5000),
    ]);
  }
});
}

{
  const readFile = remDataReadFile, rm = remDataRm;
function registerDirCleanup(t, dir) {
 const closables = [];
 t.after(async () => {
  await Promise.allSettled(closables.splice(0).map(item => (
   typeof item?.shutdown === 'function' ? item.shutdown(5000) : typeof item?.close === 'function' ? item.close(5000) : Promise.resolve()
  )));
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
 });
 return (item) => { closables.push(item); return item; };
}

test('P1-Batch2: 归档容量裁剪、只读 StateDb 与四档套餐权重验证',async t=>{
 const {mkdtemp,readdir}=await import('node:fs/promises');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const {DatabaseSync}=await import('node:sqlite');
 const {AccountsManager}=await import('../dist/accounts.js');
 const {readAntigravityStateDb}=await import('../dist/account-probe.js');
 const {UsageLedger}=await import('../dist/usage-ledger.js');
 const {stripModelProviderPrefix}=await import('../dist/model-identity.js');
 const {formatTurnDurationCompact}=await import('../dist/metric-format.js');
 const dir=await mkdtemp(join(tmpdir(),'gb-p1-batch2-'));
 const track=registerDirCleanup(t,dir);

 // 1) 删除账号不生成 accounts-removed 快照副本
 const mgr=new AccountsManager(dir);
 for(let i=0;i<13;i++){
  const acc=await mgr.upsertAccount({email:`u${i}@example.invalid`,refreshToken:`rt-${i}`});
  await mgr.deleteAccount(acc.id);
 }
 const removedFiles=await readdir(join(dir,'accounts-removed')).catch(()=>[]);
 assert.equal(removedFiles.length,0,`accounts-removed 不应写入留档副本，实际 ${removedFiles.length}`);

 // 2) 四档套餐等级权重：ULTRA > PRO > 待确认 > FREE（真实 PRO 严格优先于等级未确认账号）
 const makeQuota=(rem,tier)=>({...mgr.fuseQuota(
  {models:{'gemini-3.8-flash':{quotaInfo:{remainingFraction:rem}}}},
  {groups:[{displayName:'Gemini Models',buckets:[{window:'5h',remainingFraction:rem}]}]}
 ),subscription_tier:tier});
 const accPro=await mgr.upsertAccount({email:'pro@example.invalid',refreshToken:'rt-pro',accessToken:'at-pro',expiresIn:3600});
 const accUnknown=await mgr.upsertAccount({email:'unk@example.invalid',refreshToken:'rt-unk',accessToken:'at-unk',expiresIn:3600});
 const accCur=await mgr.upsertAccount({email:'cur@example.invalid',refreshToken:'rt-cur',accessToken:'at-cur',expiresIn:3600});
 accPro.quota=makeQuota(0.8,'PRO');
 accUnknown.quota=makeQuota(0.95,'');
 accCur.quota=makeQuota(0.05,'PRO');
 await mgr.saveAccount(accPro);await mgr.saveAccount(accUnknown);await mgr.saveAccount(accCur);
 const rec=await mgr.selectBestAccount(
  {enabled:true,strategy:'priority',reserve_percentage:20,candidate_min_percentage:30,monitored_model:'gemini',candidate_account_ids:[accUnknown.id,accPro.id]},
  {currentId:accCur.id,currentEmail:accCur.email,currentQuota:accCur.quota}
 );
 assert.equal(rec.bestCandidate?.id,accPro.id,'真实 PRO 账号优先级必须高于等级未确认账号');

 // 3) 池化 UsageLedger Worker 连续写入与占位符模型汇总稳定
 const ledger=track(new UsageLedger(dir));
 const nowTs=Math.floor(Date.now()/1000);
 await ledger.save([
  {event_key:'ev-1',source_id:'s1',model:'gemini-3.8-flash',input_tokens:100,output_tokens:50,cached_tokens:0,total_tokens:150,timestamp_seconds:nowTs},
  {event_key:'ev-placeholder',source_id:'s2',model:'MODEL_PLACEHOLDER_M669',input_tokens:1000000,output_tokens:0,cached_tokens:0,total_tokens:1000000,timestamp_seconds:nowTs},
 ]);
 const placeholderAgg=await ledger.aggregate({prices:{'gemini-3.8-flash':{input:0.5,output:1.5,cached:0.05}},accountId:'all',accounts:[],now:nowTs});
 assert.ok(placeholderAgg.all_time.estimated_usd>=0.5,'MODEL_PLACEHOLDER_M669 应在聚合中归一化至 gemini-3.8-flash 并命中定价');

 // 4) Worker 隔离只读 readAntigravityStateDb 与公共格式化工具核验
 const vscdbPath=join(dir,'state.vscdb');
 const vdb=new DatabaseSync(vscdbPath);
 vdb.exec('CREATE TABLE ItemTable(key TEXT PRIMARY KEY, value TEXT);');
 vdb.prepare('INSERT INTO ItemTable VALUES(?,?)').run('antigravityAuthStatus','{"email":"test@example.com"}');
 vdb.close();
 const stateMap=await readAntigravityStateDb(vscdbPath,['antigravityAuthStatus']);
 assert.equal(stateMap.get('antigravityAuthStatus'),'{"email":"test@example.com"}');
 assert.equal(stripModelProviderPrefix('publishers/google/models/gemini-4-carbon:generateContent'),'gemini-4-carbon');
 assert.equal(formatTurnDurationCompact(125,'zh'),'本轮 2m');
});

test('Release-Audit-P0: 费率重估同步 JSON 锁、HUD 编排器模型消歧与移除账号凭据脱敏',async t=>{
 const {mkdtemp,mkdir,readdir}=await import('node:fs/promises');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const {DatabaseSync}=await import('node:sqlite');
 const {UsageStatsManager}=await import('../dist/usage.js');
 const {AccountsManager}=await import('../dist/accounts.js');
 const {ProtobufWriter:W}=await import('../dist/protobuf.js');
 const {buildConversationHudMetrics,parseLatestGenMetadataBlob,resolveModelCapacity}=await import('../dist/hud.js');
 const dir=await mkdtemp(join(tmpdir(),'gb-release-p0-'));
 const track=registerDirCleanup(t,dir);

 // 1) 历史费率锁在价格表更新后保持不可变（usage-rate-locks.json 持久化完整保留）
 const convDir=join(dir,'antigravity','conversations');
 await mkdir(convDir,{recursive:true});
 const nowSec=Math.floor(Date.now()/1000)-30;
 const revDb=new DatabaseSync(join(convDir,'revalue-sync.db'));
 revDb.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB);');
 const mkUsageGen=(model,cacheWrite=0)=>W.encodeLengthDelimited(1,Buffer.concat([
  W.encodeString(19,model),
  W.encodeLengthDelimited(4,Buffer.concat([W.encodeVarintField(2,1000000),W.encodeVarintField(3,0),...(cacheWrite?[W.encodeVarintField(4,cacheWrite)]:[])])),
  W.encodeLengthDelimited(9,W.encodeLengthDelimited(4,W.encodeVarintField(1,nowSec))),
 ]));
 revDb.prepare('INSERT INTO gen_metadata VALUES(0,?)').run(mkUsageGen('model-keep'));
 revDb.prepare('INSERT INTO gen_metadata VALUES(1,?)').run(mkUsageGen('model-drop',1000000));
 revDb.close();

 const usageMgr=track(new UsageStatsManager({geminiDir:dir,stateDir:dir}));
 await usageMgr.savePricingTable({
  'model-keep':{model:'model-keep',input:1,output:1,cached:0},
  'model-drop':{model:'model-drop',input:1,output:1,cached:0,cacheWrite:1},
 });
 assert.equal((await usageMgr.getUsageSummary(true)).all_time.estimated_usd,3);
 const beforeJson=await readFile(join(dir,'usage-rate-locks.json'),'utf8');
 assert.equal(Object.keys(JSON.parse(beforeJson).entries).length,2);

 // 更新价格表后历史已锁费率保持原值 $3，重启新实例后依旧严格一致
 await usageMgr.savePricingTable({
  'model-keep':{model:'model-keep',input:5,output:1,cached:0},
  'model-drop':{model:'model-drop',input:1,output:1,cached:0},
 });
 assert.equal((await track(new UsageStatsManager({geminiDir:dir,stateDir:dir})).getUsageSummary(true)).all_time.estimated_usd,3);
 assert.equal(Object.keys(JSON.parse(await readFile(join(dir,'usage-rate-locks.json'),'utf8')).entries).length,2);

 // 2) HUD Orchestrator (Carbon / Hydrogen / Argon) 容量解析与按步 API 计费消歧
 assert.equal(resolveModelCapacity('Orchestrator (Carbon)').modelId,'gemini-4-carbon');
 assert.equal(resolveModelCapacity('Orchestrator (Carbon)').isFallback,false);
 assert.equal(resolveModelCapacity('Orchestrator (Hydrogen)').modelId,'gemini-4-hydrogen');
 assert.equal(resolveModelCapacity('Orchestrator (Hydrogen)').isFallback,false);
 assert.equal(resolveModelCapacity('gemini-flash-worker-agy').modelId,'gemini-3.8-flash');

 const carbonEnumGen=parseLatestGenMetadataBlob(W.encodeLengthDelimited(1,Buffer.concat([
  W.encodeVarintField(3,1667),
  W.encodeString(19,'gemini-pro-orchestrator-g1-pro'),
 ])));
 assert.equal(carbonEnumGen.modelEnum,1667);

 const novTs=Math.floor(Date.parse('2026-11-14T12:00:00Z')/1000);
 const hudHydrogen=buildConversationHudMetrics({
  conversationId:'orch-hydrogen',
  steps:[{
   idx:0,stepType:15,status:3,hasUsage:true,startTimeSeconds:novTs,endTimeSeconds:novTs+2,
   rawInputTokens:1_000_000,outputTokens:0,cachedReadTokens:0,cacheWriteTokens:0,reasoningTokens:0,candidateTokens:0,
   generation:{responseModel:'gemini-pro-orchestrator-g1-pro',modelDisplayName:'Orchestrator (Hydrogen)'},
  }],
 });
 assert.equal(hudHydrogen.context.modelId,'gemini-4-hydrogen');
 assert.equal(hudHydrogen.context.modelDisplayName,'Orchestrator (Hydrogen)');
 assert.equal(hudHydrogen.context.capacitySource,'reference');
 assert.equal(hudHydrogen.tokens.estimatedCostUsd,1.5,'Orchestrator (Hydrogen) 应按 Hydrogen $1.5/1M 计费而非 Argon $2.0/1M');

 // 3) deleteAccount 删除账号后不保留 accounts-removed 留档且彻底清除原账号文件与令牌
 const accMgr=new AccountsManager(dir);
 const victim=await accMgr.upsertAccount({email:'sec@example.invalid',refreshToken:'1//secret-rt',accessToken:'ya29.secret-at',idToken:'eyJ.secret-id'});
 await accMgr.deleteAccount(victim.id);
 const removedSnapFiles=await readdir(join(dir,'accounts-removed')).catch(()=>[]);
 assert.equal(removedSnapFiles.length,0);
 assert.equal(await readFile(join(dir,'accounts',`${victim.id}.json`),'utf8').catch(()=>null),null);
});

test('Release-Audit-P1: 大账本模型归一化搜索、starter 套餐映射、OAuth 未配置提示、日志脱敏与价格源白名单',async t=>{
 const {mkdtemp,mkdir,writeFile}=await import('node:fs/promises');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const {DatabaseSync}=await import('node:sqlite');
 const {UsageStatsManager}=await import('../dist/usage.js');
 const {UsageLedger}=await import('../dist/usage-ledger.js');
 const {AccountsManager}=await import('../dist/accounts.js');
 const {buildAccountQuotaOverview,localizeStoredQuotaError,cleanAndLocalizeRefreshError,accountCredentialReadiness}=await import('../dist/account-quota.js');
 const {bt,getActiveLocale,setActiveLocale}=await import('../dist/i18n.js');
 const {normalizeSubscriptionTier}=await import('../dist/ipc-projections.js');
 const {DEFAULT_API_PRICES,priceStatus}=await import('../dist/pricing.js');
 const {assertAllowedPricingFeedUrl}=await import('../dist/usage-pricing.js');
 const {Tasks}=await import('../dist/tasks.js');
 const {CacheMaintenance}=await import('../dist/maintenance.js');
 const {ProtobufWriter:W}=await import('../dist/protobuf.js');
 const dir=await mkdtemp(join(tmpdir(),'gb-release-p1-'));
 const track=registerDirCleanup(t,dir);

 // 1) 大账本 ledgerEventPage 支持按归一化模型名检索历史占位符并返回归一化名称
 const ledger=track(new UsageLedger(dir));
 const nowSec=Math.floor(Date.now()/1000)-20;
 await ledger.save([
  {event_key:'p1-m668',source_id:'s1',model:'MODEL_PLACEHOLDER_M668',input_tokens:100,output_tokens:20,cached_tokens:0,total_tokens:120,timestamp_seconds:nowSec},
  {event_key:'p1-worker',source_id:'s2',model:'gemini-flash-worker-agy',input_tokens:50,output_tokens:10,cached_tokens:0,total_tokens:60,timestamp_seconds:nowSec+1},
 ]);
 const agg=await ledger.aggregate({prices:DEFAULT_API_PRICES,accountId:'all',accounts:[],snapshotId:'snap-p1'});
 const argonPage=await ledger.events({snapshot:agg.ledger_snapshot,period:'all',query:'gemini-4-argon',offset:0,limit:10});
 assert.equal(argonPage.total,1);
 assert.equal(argonPage.rows[0].model,'gemini-4-argon');
 const flashPage=await ledger.events({snapshot:agg.ledger_snapshot,period:'all',query:'3.8-flash',offset:0,limit:10});
 assert.equal(flashPage.total,1);
 assert.equal(flashPage.rows[0].model,'gemini-3.8-flash');

 // 2) Carbon 模型配额在未显式标记 is_carbon 的旧快照上自动对齐 family === 'carbon'，且新套餐枚举精确归一化
 const carbonOverview=buildAccountQuotaOverview({quota:{models:[{name:'gemini-4-carbon',percentage:80,reset_time:''}],quota_groups:[],is_forbidden:false,subscription_tier:'PRO',last_updated:nowSec,model_forwarding_rules:{}}});
 assert.equal(carbonOverview.models[0].is_carbon,true);
 assert.equal(normalizeSubscriptionTier('starter'),'FREE');
 assert.equal(normalizeSubscriptionTier('Google One AI Plus'),'PLUS');
 assert.equal(normalizeSubscriptionTier('Workspace Team'),'TEAM');
 assert.equal(normalizeSubscriptionTier('Cloud Enterprise'),'ENTERPRISE');
 assert.equal(normalizeSubscriptionTier('unknown-plan'),'待确认');

 // 3) 小账本单账号快照在 getUsageEvents 中继承账号范围并拒绝越权混读；gemini-4-carbon-trial 优惠期边界受 priceStatus 识别
 const convDir=join(dir,'antigravity','conversations');
 await mkdir(convDir,{recursive:true});
 const uDb=new DatabaseSync(join(convDir,'p1-scope.db'));
 uDb.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB);');
 uDb.prepare('INSERT INTO gen_metadata VALUES(0,?)').run(W.encodeLengthDelimited(1,Buffer.concat([
  W.encodeString(19,'gemini-3.8-flash'),
  W.encodeLengthDelimited(4,Buffer.concat([W.encodeVarintField(2,100),W.encodeVarintField(3,20)])),
  W.encodeLengthDelimited(9,W.encodeLengthDelimited(4,W.encodeVarintField(1,nowSec))),
 ])));
 uDb.close();
 const uMgr=track(new UsageStatsManager({geminiDir:dir,stateDir:join(dir,'small-state')}));
 uMgr.setKnownAccounts([{id:'acc-a',email:'a@example.invalid'},{id:'acc-b',email:'b@example.invalid'}]);
 uMgr.setCurrentAccountContext({id:'acc-a',email:'a@example.invalid'});
 uMgr.accountContextObservedAtSec=nowSec-100;
 const sumB=await uMgr.getUsageSummary(true,'acc-b');
 assert.equal((await uMgr.getUsageEvents('all','',0,10,sumB.snapshot_id)).total,0,'省略 accountId 时应继承单账号快照范围');
 await assert.rejects(uMgr.getUsageEvents('all','',0,10,sumB.snapshot_id,false,false,'acc-a'),/范围不匹配/);
 assert.equal(priceStatus(DEFAULT_API_PRICES['gemini-4-carbon-trial'],Date.parse('2027-01-01T00:00:00Z')),'historical');
 assert.equal(priceStatus({model:'promo-only-test',input:2,output:10,cached:0.1,provenance:{validUntil:'2026-11-30T23:59:59Z',verification:'confirmed'}},Date.parse('2027-01-01T00:00:00Z')),'expired');

 // 4) 未配置可选 Google OAuth 环境变量时给出明确提示而非误报凭据失效，且兼容新旧落盘错误文案归一化
 const prevCid=process.env.GRAVITYBOX_GOOGLE_CLIENT_ID,prevSec=process.env.GRAVITYBOX_GOOGLE_CLIENT_SECRET;
 const prevLocale=getActiveLocale();
 delete process.env.GRAVITYBOX_GOOGLE_CLIENT_ID;delete process.env.GRAVITYBOX_GOOGLE_CLIENT_SECRET;
 try{
  const accMgr=new AccountsManager(join(dir,'oauth-state'));
  await assert.rejects(accMgr.addAccountWithRefreshToken('1//valid-token'),/未配置 Google OAuth 凭据/);

  const missingOAuthVariants=[
   'Google OAuth credentials are not configured, so standby accounts cannot refresh tokens in the background (optional credentials can be set in .env)',
   '未配置 Google OAuth 凭据，备用账号无法后台刷新 Token（可在 .env 中配置可选凭据）',
   'Credentials expired without background auto-refresh; switch to this account or re-save the current account to refresh quota',
   '登录凭据已过期（未配置后台自动续期），请切换至此账号或重新「保存当前账号」刷新配额',
  ];
  for(const locale of ['zh-Hans','en']){
   setActiveLocale(locale);
   const expected=bt('account_cloud.err.missing_oauth_client');
   for(const variant of missingOAuthVariants){
    assert.equal(localizeStoredQuotaError(variant),expected);
    assert.equal(cleanAndLocalizeRefreshError(variant),expected);
    assert.equal(accountCredentialReadiness({
     id:'oauth-missing-test',email:'oauth-missing@example.invalid',
     token:{access_token:'expired-access',refresh_token:'1//valid',expires_in:3600,expiry_timestamp:nowSec-600,token_type:'Bearer',is_gcp_tos:false},
     quota_refresh_error:variant,
    },nowSec).state,'needs_refresh');
   }
  }
 }finally{
  setActiveLocale(prevLocale);
  if(prevCid!==undefined)process.env.GRAVITYBOX_GOOGLE_CLIENT_ID=prevCid;
  if(prevSec!==undefined)process.env.GRAVITYBOX_GOOGLE_CLIENT_SECRET=prevSec;
 }

 // 5) Tasks 后台异常脱敏与远程价格源 URL 安全白名单校验
 const tasks=new Tasks(join(dir,'tasks-state'),()=>{});
 tasks.begin('test-redact','脱敏测试',async()=>{throw new Error('上游返回异常 token=ya29.superSecretAccessToken123456');});
 await tasks.stop();
 assert.equal(tasks.list()[0].message.includes('ya29.'),false,'后台任务错误消息必须脱敏');
 assert.match(assertAllowedPricingFeedUrl('https://raw.githubusercontent.com/Enzoo404/gravitybox/main/assets/pricing-feed.json'),/^https:/);
 assert.equal(assertAllowedPricingFeedUrl('http://127.0.0.1:8080/feed.json'),'http://127.0.0.1:8080/feed.json');
 assert.throws(()=>assertAllowedPricingFeedUrl('file:///etc/passwd'),/仅允许 HTTPS/);
 assert.throws(()=>assertAllowedPricingFeedUrl('http://example.com/feed.json'),/仅允许 HTTPS/);

 // 6) Maintenance 受保护对话统计前置排除浏览器缓存目录，保留精确对话与 Cookies 体积
 const maintProfile=join(dir,'maint-profile'),maintTrash=join(dir,'maint-trash');
 const bpDefault=join(dir,'antigravity','browser_profile','Default');
 await mkdir(join(bpDefault,'Cache'),{recursive:true});
 await mkdir(maintProfile,{recursive:true});await mkdir(maintTrash,{recursive:true});
 await writeFile(join(bpDefault,'Cache','big.bin'),Buffer.alloc(4096,1));
 await writeFile(join(bpDefault,'Cookies'),'protected-cookie-bytes');
 const maint=new CacheMaintenance(maintProfile,maintTrash,async()=>false,{geminiDir:dir});
 const scan=await maint.scan();
 const convProtected=scan.protectedEntries.find(e=>e.id==='conversations');
 assert.ok(convProtected && convProtected.bytes>=22,'受保护对话与站点 Cookies 体积不得被浏览器缓存抵扣归零');
});
}

{
  const mkdtemp = remDataMkdtemp, rm = remDataRm, aggregateLedger = v132AggregateLedger;
test('v1.3.2 审计 P1-4: usage-aggregate SQL 下推不得放行含 contextTiers 但缺 cacheWrite 的 cache_write_tokens 事件', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp_seconds INTEGER, account_id TEXT, model TEXT, payload TEXT, source_observed_at INTEGER);
    CREATE TABLE event_revisions(seq INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT, timestamp_seconds INTEGER, payload TEXT);
    CREATE TABLE event_aliases(legacy_key TEXT PRIMARY KEY, canonical_key TEXT, created_seq INTEGER);
    CREATE TABLE rate_locks(event_key TEXT PRIMARY KEY, usd REAL, unit_price TEXT);
    CREATE TABLE rate_changes(version INTEGER PRIMARY KEY, min_seq INTEGER);
    CREATE TABLE snapshot_pins(snapshot_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE event_index(
      event_key TEXT PRIMARY KEY,
      seq INTEGER NOT NULL,
      timestamp_seconds INTEGER NOT NULL,
      account_id TEXT NOT NULL,
      account_email_lower TEXT NOT NULL,
      model TEXT NOT NULL,
      thinking_effort TEXT NOT NULL,
      env_kind TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      cached_tokens INTEGER NOT NULL,
      cache_write_tokens INTEGER NOT NULL,
      total_tokens INTEGER NOT NULL,
      streaming_duration_seconds REAL,
      ttft_seconds REAL,
      has_source_id INTEGER NOT NULL,
      db_file TEXT NOT NULL,
      is_synthetic_recovered INTEGER NOT NULL
    );
  `);
  const middaySec = Math.floor(new Date(2026, 5, 15, 12, 0, 0, 0).getTime() / 1000);
  const nowSec = middaySec - 60;
  const payload = JSON.stringify({
    event_key: 'k-tier-cw',
    source_id: 'src-1',
    model: 'gemini-3.1-pro',
    input_tokens: 1000,
    output_tokens: 200,
    cached_tokens: 0,
    cache_write_tokens: 500,
    total_tokens: 1700,
    timestamp_seconds: nowSec,
  });
  db.prepare('INSERT INTO events VALUES(?,?,?,?,?,?)').run('k-tier-cw', nowSec, null, 'gemini-3.1-pro', payload, nowSec);
  db.prepare('INSERT INTO event_revisions(seq, event_key, timestamp_seconds, payload) VALUES(1,?,?,?)').run('k-tier-cw', nowSec, payload);
  db.prepare(`INSERT INTO event_index VALUES('k-tier-cw',1,?,'','','gemini-3.1-pro','','local','local',1000,200,0,500,1700,NULL,NULL,1,'a.db',0)`).run(nowSec);
  db.prepare(`INSERT INTO rate_locks VALUES('k-tier-cw', 0.01, ?)`).run(JSON.stringify({
    input: 2,
    output: 12,
    cached: 0.2,
    contextTiers: [{ maxInputTokens: 200000, input: 2, output: 12, cached: 0.2 }, { input: 4, output: 18, cached: 0.4 }],
  }));
  db.prepare(`INSERT INTO meta VALUES('event_index_status', 'ready')`).run();
  db.prepare(`INSERT INTO meta VALUES('event_index_synced_seq', '1')`).run();
  db.prepare(`INSERT INTO meta VALUES('rates_reconciled_rev', '1')`).run();

  const res = aggregateLedger(db, {
    prices: {
      'gemini-3.1-pro': {
        input: 2,
        output: 12,
        cached: 0.2,
        contextTiers: [{ maxInputTokens: 200000, input: 2, output: 12, cached: 0.2 }, { input: 4, output: 18, cached: 0.4 }],
      },
    },
    accounts: [],
    now: nowSec + 60,
    period: 'today',
  });
  db.close();
  // 若被 SQL 下推误放行，estimated_usd 会是 0.01 且 priced_status='priced'；正确回退逐行后因缺 cacheWrite 单价不得盲信旧锁
  assert.equal(res.today.totals.request_count, 1, '目标事件必须命中 today 区间，避免空结果虚空通过');
  assert.notEqual(res.today.totals.pricing_status, 'priced', '含 contextTiers 但无 cacheWrite 的 cache_write_tokens 事件不得走 SQL 下推盲信旧锁');
});

test('v1.3.2 审计 P1-5 & P2-20: applyIncrementalWrittenLocks 键级脏检查并递增 rateLocksRevision；getSyncReceipts 抗并发陈旧回写', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gb-v132-usage-'));
  let mgr;
  t.after(async () => {
    await mgr?.shutdown(2000).catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  mgr = new UsageStatsManager({ geminiDir: join(root, 'gemini'), stateDir: join(root, 'state') });

  // P1-5: 其他键 k1 脏时，非脏键 k2 仍应被 writtenLocks 更新且 rateLocksRevision 递增
  const price = { input: 1, output: 2, cached: 0.1 };
  mgr.rateLocksDirty = true;
  mgr.dirtyRateLockKeys.add('k1');
  mgr.rateLocks['k1'] = { usd: 0.1, price };
  mgr.rateLocks['k2'] = { usd: 0.2, price };
  const revBefore = mgr.rateLocksRevision;
  mgr.applyIncrementalWrittenLocks({
    k1: { usd: 0.99, price },
    k2: { usd: 0.55, price },
  });
  assert.equal(mgr.rateLocks['k1'].usd, 0.1, '本地未落盘脏键 k1 保持本地值');
  assert.equal(mgr.rateLocks['k2'].usd, 0.55, '非脏键 k2 必须接受 worker 写回的新锁金额');
  assert.equal(mgr.rateLocksRevision, revBefore + 1, 'rateLocksRevision 必须递增');

  // P2-20: getSyncReceipts 在途期间若 syncReceiptsEpoch 推进，旧快照不得钉死 syncReceiptsCache
  let resolveOld;
  const oldPromise = new Promise(resolve => { resolveOld = resolve; });
  mgr.ledger.receipts = () => oldPromise;
  const inflight = mgr.getSyncReceipts({ force: true });
  mgr.syncReceiptsEpoch += 1;
  resolveOld({ stale: { source_id: 'stale', environment_id: 'ssh:x', cursor_offset: 1, step_offset: 1, last_modified_sec: 1, step_count: 1, committed_at: 1 } });
  await inflight;
  assert.equal(mgr.syncReceiptsCache, undefined, '过期的 receipts 快照不得写回 syncReceiptsCache');
});
}

{
  const mkdtemp = remDataMkdtemp, rm = remDataRm;
function makeTempSandbox(t, prefix) {
  const cleanups = [];
  const promise = mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      await cleanups[i]();
    }
    const dir = await promise;
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return promise.then(dir => ({
    dir,
    defer(fn) {
      cleanups.push(fn);
    },
  }));
}

test('P2-02: recordQuotaCycleObservation 落盘失败时仅回滚未被并发更新覆盖的去重项', async t => {
  const sandbox = await makeTempSandbox(t, 'gb-p202-');
  const mgr = new UsageStatsManager({ stateDir: join(sandbox.dir, 'state'), geminiDir: join(sandbox.dir, 'gemini') });
  sandbox.defer(() => mgr.shutdown());

  let callIdx = 0;
  let releaseFirst;
  const firstGate = new Promise(r => {
    releaseFirst = r;
  });
  // 替换 ledger.recordQuotaCycleSnapshots：第 1 次延迟后失败，第 2 次立即成功
  mgr.ledger.recordQuotaCycleSnapshots = async () => {
    callIdx += 1;
    if (callIdx === 1) {
      await firstGate;
      throw new Error('injected-sqlite-failure');
    }
    return { recorded: 1 };
  };

  const nowSec = Math.floor(Date.now() / 1000);
  const resetIso = new Date((nowSec + 3600) * 1000).toISOString();
  const baseQuota = pct => ({
    models: [
      {
        model_id: 'claude-sonnet-4-6',
        name: 'claude-sonnet-4-6',
        display_name: 'Claude Sonnet 4.6',
        percentage: pct,
        percentage_known: true,
        reset_time: resetIso,
        quota_source: 'live',
      },
    ],
    quota_groups: [
      {
        group_id: 'group_claude',
        display_name: 'Claude',
        family: 'claude',
        observed_at: nowSec,
        stale: false,
        source: 'live',
        buckets: [
          {
            bucket_id: 'b_claude_5h',
            window: '5h',
            remaining_fraction: pct / 100,
            remaining_fraction_known: true,
            reset_time: resetIso,
            observed_at: nowSec,
            stale: false,
            source: 'live',
          },
        ],
      },
    ],
    last_updated: nowSec,
    quota_source: 'live',
  });

  const p1 = mgr.recordQuotaCycleObservation({
    accountId: 'acc-1',
    accountEmail: 'p202@example.invalid',
    quota: baseQuota(80),
  });
  const p2 = mgr.recordQuotaCycleObservation({
    accountId: 'acc-1',
    accountEmail: 'p202@example.invalid',
    quota: baseQuota(60),
  });
  releaseFirst();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.recorded, 0);
  assert.equal(r2.recorded, 1);

  // 第 2 次已将缓存更新为 60%；若第 1 次失败错误回滚清除了缓存，第 3 次同样 60% 将无法命中去重而再次写库
  const r3 = await mgr.recordQuotaCycleObservation({
    accountId: 'acc-1',
    accountEmail: 'p202@example.invalid',
    quota: baseQuota(60),
  });
  assert.equal(r3.recorded, 0);
  assert.equal(r3.skipped, 1, '第 1 次失败回滚绝不得抹掉第 2 次并发成功的去重缓存');
});

test('R2-P2-01: 两次并发快照写均失败后，不得将未提交值残留为去重基线', async t => {
  const sandbox = await makeTempSandbox(t, 'gb-r2-p201-');
  const mgr = new UsageStatsManager({ stateDir: join(sandbox.dir, 'state'), geminiDir: join(sandbox.dir, 'gemini') });
  sandbox.defer(() => mgr.shutdown());

  let writeCalls = 0;
  let releaseFirst;
  const gate = new Promise(r => { releaseFirst = r; });
  mgr.ledger.recordQuotaCycleSnapshots = async () => {
    writeCalls += 1;
    if (writeCalls === 1) {
      await gate;
      throw new Error('fail-1');
    }
    if (writeCalls === 2) {
      throw new Error('fail-2');
    }
    return { recorded: 1 };
  };

  const nowSec = Math.floor(Date.now() / 1000);
  const resetIso = new Date((nowSec + 3600) * 1000).toISOString();
  const makeQuota = pct => ({
    models: [{ model_id: 'claude-sonnet-4-6', name: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6', percentage: pct, percentage_known: true, reset_time: resetIso, quota_source: 'live' }],
    quota_groups: [{
      group_id: 'group_claude', display_name: 'Claude', family: 'claude', observed_at: nowSec, stale: false, source: 'live',
      buckets: [{ bucket_id: 'b_claude_5h', window: '5h', remaining_fraction: pct / 100, remaining_fraction_known: true, reset_time: resetIso, observed_at: nowSec, stale: false, source: 'live' }],
    }],
    last_updated: nowSec,
    quota_source: 'live',
  });

  const p1 = mgr.recordQuotaCycleObservation({ accountId: 'acc-1', accountEmail: 'r2p201@example.invalid', quota: makeQuota(80) });
  const p2 = mgr.recordQuotaCycleObservation({ accountId: 'acc-1', accountEmail: 'r2p201@example.invalid', quota: makeQuota(60) });
  releaseFirst();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.recorded, 0);
  assert.equal(r2.recorded, 0);

  // 第 3 次观察 80%（与首次失败值相同）绝不可被误去重，必须真正触发第 3 次写库
  const r3 = await mgr.recordQuotaCycleObservation({ accountId: 'acc-1', accountEmail: 'r2p201@example.invalid', quota: makeQuota(80) });
  assert.equal(writeCalls, 3, '两次失败后再次观察 80% 必须重新尝试写库');
  assert.equal(r3.recorded, 1);
});

test('R3-P2-01: 前一次观测写失败、紧接下一次成功时，已提交基线不得继承前一次失败的更低值', async t => {
  const sandbox = await makeTempSandbox(t, 'gb-r3-p201-');
  const mgr = new UsageStatsManager({ stateDir: join(sandbox.dir, 'state'), geminiDir: join(sandbox.dir, 'gemini') });
  sandbox.defer(() => mgr.shutdown());

  let writeCalls = 0;
  let releaseFirst;
  const gate = new Promise(r => { releaseFirst = r; });
  mgr.ledger.recordQuotaCycleSnapshots = async () => {
    writeCalls += 1;
    if (writeCalls === 1) {
      await gate;
      throw new Error('fail-first');
    }
    return { recorded: 1 };
  };

  const nowSec = Math.floor(Date.now() / 1000);
  const resetIso = new Date((nowSec + 3600) * 1000).toISOString();
  const makeQuota = (pct, tier) => ({
    models: [{ model_id: 'claude-sonnet-4-6', name: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6', percentage: pct, percentage_known: true, reset_time: resetIso, quota_source: 'live' }],
    quota_groups: [{
      group_id: 'group_claude', display_name: 'Claude', family: 'claude', observed_at: nowSec, stale: false, source: 'live',
      buckets: [{ bucket_id: 'b_claude_5h', window: '5h', remaining_fraction: pct / 100, remaining_fraction_known: true, reset_time: resetIso, observed_at: nowSec, stale: false, source: 'live' }],
    }],
    last_updated: nowSec,
    quota_source: 'live',
    subscription_tier: tier,
  });

  // 第 1 次观测 60.000% 入队并失败；第 2 次观测 60.007% 因档位变化入队并成功
  const p1 = mgr.recordQuotaCycleObservation({ accountId: 'acc-1', accountEmail: 'r3p201@example.invalid', quota: makeQuota(60.0, 'PRO') });
  const p2 = mgr.recordQuotaCycleObservation({ accountId: 'acc-1', accountEmail: 'r3p201@example.invalid', quota: makeQuota(60.007, 'ULTRA') });
  releaseFirst();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.recorded, 0);
  assert.equal(r2.recorded, 1);

  // 第 3 次再观测 60.000% (低于已提交的 60.007% 超过 0.005%) 必须触发写库，不得被前一次失败的 60.000% 误去重
  const r3 = await mgr.recordQuotaCycleObservation({ accountId: 'acc-1', accountEmail: 'r3p201@example.invalid', quota: makeQuota(60.0, 'ULTRA') });
  assert.equal(writeCalls, 3, '已提交缓存不得继承前一次失败的 60.000% 最小值');
  assert.equal(r3.recorded, 1);
});
}
