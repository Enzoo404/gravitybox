import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { UsageLedger } from '../dist/usage-ledger.js';
import { UsageStatsManager } from '../dist/usage.js';
import { resolvePricingForTimestamp } from '../dist/pricing.js';
import { isUnpricedZeroSentinel } from '../dist/usage-aggregate.js';
import {
  LogTtftHistogram,
  computeEventCacheMetrics,
  computeInsightsReport,
  InsightsAccumulator,
  sanitizePublicFilterEnvironmentId,
  sanitizePublicModelDisplayName,
  sanitizePublicModelId,
} from '../dist/usage-insights.js';
import { computeAnnualReport } from '../dist/annual-report.js';
import {
  renderAnnualLongPosterSvg,
  renderAnnualSlidePosterSvg,
  renderAnnualSummaryPosterSvg,
  renderInsightCardPosterSvg,
} from '../dist/insights-poster.js';
import { handleInsightsReadCommand } from '../dist/ipc/handlers/read-insights.js';

function sha(s) {
  return createHash('sha256').update(s).digest('hex');
}

function localTs(y, m, d, h = 12, min = 0, sec = 0) {
  return Math.floor(new Date(y, m - 1, d, h, min, sec, 0).getTime() / 1000);
}

function makeSample(overrides = {}) {
  return {
    timestamp: localTs(2026, 6, 15, 12, 0, 0),
    account_id: 'acc_a',
    account_email_lower: 'a@example.invalid',
    env_kind: 'local',
    env_id: 'local',
    model: 'claude-sonnet-4-6',
    thinking_effort: '',
    input_tokens: 1_000,
    output_tokens: 500,
    cached_tokens: 0,
    cache_write_tokens: 0,
    total_tokens: 1_500,
    streaming_duration_seconds: null,
    ttft_seconds: null,
    source_id: 'src_default',
    db_file: 'conv.db',
    trajectory_id: '',
    generation_index: null,
    execution: '',
    account_type: 'consumer',
    usd: 0.01,
    priced: true,
    cache_saved_usd: 0,
    cache_read_saved_usd: 0,
    cache_write_premium_usd: 0,
    input_usd: 0.003,
    output_usd: 0.007,
    cache_read_usd: 0,
    cache_write_usd: 0,
    ...overrides,
  };
}

const tempCleanups = new WeakMap();

function getTempCleanupBucket(t) {
  let bucket = tempCleanups.get(t);
  if (!bucket) {
    bucket = { dirs: [], closers: [] };
    tempCleanups.set(t, bucket);
    t.after(async () => {
      for (let i = bucket.closers.length - 1; i >= 0; i -= 1) {
        try {
          await bucket.closers[i]();
        } catch {
          // best-effort handle close before directory removal
        }
      }
      for (let i = bucket.dirs.length - 1; i >= 0; i -= 1) {
        rmSync(bucket.dirs[i], { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
      }
    });
  }
  return bucket;
}

function makeTempDir(t, prefix = 'gb-audit-d-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  getTempCleanupBucket(t).dirs.push(dir);
  return dir;
}

function registerCloser(t, fn) {
  getTempCleanupBucket(t).closers.push(fn);
}

// ============================================================================
// D01: Legacy fingerprint must not merge incompatible independent events + self-heal
// ============================================================================
test('D01: shared legacy_event_key with conflicting timestamp/account preserves both events in both orders and repairs historical mis-aliases', async t => {
  const legacyKey = sha('shared-legacy-fp');
  const baseEv = {
    db_file: 'token_usage_archive.db',
    generation_index: 1,
    legacy_event_key: legacyKey,
    model: 'claude-sonnet-4-6',
    input_tokens: 1000,
    output_tokens: 200,
    cached_tokens: 0,
    total_tokens: 1200,
  };
  const evA = {
    ...baseEv,
    event_key: 'canon-A',
    source_id: 'src-A',
    timestamp_seconds: localTs(2026, 6, 1, 10, 0, 0),
    account_id: 'acc_A',
    account_email: 'a@example.invalid',
    account_confidence: 'observed',
    source_observed_at: 100,
  };
  const evB = {
    ...baseEv,
    event_key: 'canon-B',
    source_id: 'src-B',
    timestamp_seconds: localTs(2026, 6, 1, 10, 0, 50),
    account_id: 'acc_B',
    account_email: 'b@example.invalid',
    account_confidence: 'observed',
    source_observed_at: 200,
  };

  for (const order of [[evA, evB], [evB, evA]]) {
    const dir = makeTempDir(t, 'gb-d01-');
    const ledger = new UsageLedger(dir);
    registerCloser(t, () => ledger.close(1000));
    await ledger.save([order[0]]);
    await ledger.save([order[1]]);
    await ledger.save(order);
    const loaded = await ledger.load();
    assert.deepEqual(loaded.map(e => e.event_key).sort(), ['canon-A', 'canon-B']);
  }

  // Backup-restore of the SAME event (same timestamp & account, changed source_id) MUST still deduplicate to 1 event
  const dirRestore = makeTempDir(t, 'gb-d01-restore-');
  const ledgerRestore = new UsageLedger(dirRestore);
  registerCloser(t, () => ledgerRestore.close(1000));
  await ledgerRestore.save([evA]);
  await ledgerRestore.save([{ ...evA, event_key: 'canon-A-restored', source_id: 'src-A-new-disk', source_observed_at: 300 }]);
  const restored = await ledgerRestore.load();
  assert.equal(restored.length, 1);

  // Repair historically mis-aliased DB where canon-A was aliased to canon-B despite conflicting timestamp/account
  const dirRepair = makeTempDir(t, 'gb-d01-repair-');
  const ledgerRepair = new UsageLedger(dirRepair);
  registerCloser(t, () => ledgerRepair.close(1000));
  await ledgerRepair.save([evA, evB]);
  await ledgerRepair.close(1000);
  const rawDb = new DatabaseSync(join(dirRepair, 'usage-ledger-v2.sqlite'));
  rawDb.prepare('INSERT OR REPLACE INTO event_aliases(legacy_key, event_key) VALUES (?, ?)').run('canon-A', 'canon-B');
  rawDb.prepare("DELETE FROM ledger_maintenance WHERE key = 'repair_conflicting_legacy_aliases_v1'").run();
  rawDb.close();
  const ledgerAfter = new UsageLedger(dirRepair);
  registerCloser(t, () => ledgerAfter.close(1000));
  // Trigger save path maintenance with a normal save call
  await ledgerAfter.save([evB]);
  const repaired = await ledgerAfter.load();
  assert.deepEqual(repaired.map(e => e.event_key).sort(), ['canon-A', 'canon-B']);
});

// ============================================================================
// D02: Conflicting non-empty account IDs sharing an email must never merge
// ============================================================================
test('D02: conflicting non-empty account_id sharing email isolates years, YoY, first_seen, and quota attribution', async t => {
  const dir = makeTempDir(t, 'gb-d02-');
  const ledger = new UsageLedger(dir);
  registerCloser(t, () => ledger.close(1000));
  const sharedEmail = 'shared@example.invalid';
  const nowMs = localTs(2026, 6, 20, 12, 0) * 1000;
  const events = [
    {
      event_key: 'a-2026',
      source_id: 'sa',
      db_file: 'a.db',
      model: 'claude-sonnet-4-6',
      input_tokens: 1000,
      output_tokens: 500,
      cached_tokens: 0,
      total_tokens: 1500,
      timestamp_seconds: localTs(2026, 6, 10, 12, 0),
      account_id: 'acc_A',
      account_email: sharedEmail,
      account_confidence: 'observed',
    },
    ...Array.from({ length: 6 }, (_, i) => ({
      event_key: `b-2025-${i}`,
      source_id: `sb-${i}`,
      db_file: 'b.db',
      model: 'claude-sonnet-4-6',
      input_tokens: 1000,
      output_tokens: 500,
      cached_tokens: 0,
      total_tokens: 1500,
      timestamp_seconds: localTs(2025, 5, 10 + i, 12, 0),
      account_id: 'acc_B',
      account_email: sharedEmail,
      account_confidence: 'observed',
    })),
  ];
  await ledger.save(events);

  const annualA = await ledger.queryAnnualReport({ year: 2026, accountId: 'acc_A', accountEmail: sharedEmail, nowMs, locale: 'en' });
  assert.deepEqual(annualA.available_years, [2026]);
  assert.equal(annualA.coverage.first_seen_date, '2026-06-10');
  assert.equal(annualA.yoy_comparison, null);

  // Pure aggregation quota attribution isolation: A's snapshot must NOT absorb B's $2 event via shared email
  const t0 = localTs(2026, 6, 15, 10, 0);
  const snapA = {
    snapshot_key: 'snap-a',
    account_id: 'acc_A',
    account_email: sharedEmail,
    account_email_lower: sharedEmail,
    subscription_tier: 'PRO',
    environment_kind: 'local',
    environment_id: 'local',
    pool_key: 'claude',
    pool_display_name: 'Claude',
    is_standalone: false,
    included_subfamilies: [],
    excluded_subfamilies: [],
    window_kind: '5h',
    cycle_start_sec: t0 - 3600,
    cycle_reset_sec: t0 + 3600,
    cycle_bucket_sec: 300,
    min_remaining_pct: 50,
    latest_remaining_pct: 50,
    max_used_pct: 50,
    first_observed_at: t0 - 1800,
    last_observed_at: t0 + 60,
    peak_observed_at: t0 + 60,
    observation_count: 2,
    source: 'live',
  };
  const rep = computeInsightsReport(
    [
      makeSample({ timestamp: t0, account_id: 'acc_A', account_email_lower: sharedEmail, usd: 1, priced: true }),
      makeSample({ timestamp: t0 + 10, account_id: 'acc_B', account_email_lower: sharedEmail, usd: 2, priced: true }),
    ],
    [snapA],
    { range: '30d', accountId: 'acc_A', nowMs: (t0 + 7200) * 1000, locale: 'en' },
  );
  const pt = rep.cards.quota_value.data.series[0]?.points[0];
  assert.ok(pt, 'expected quota point for A');
  assert.equal(pt.pool_usd, 1);

  // Unique email historical row (empty account_id) still attributes to A when no conflict exists
  const repUnique = computeInsightsReport(
    [
      makeSample({ timestamp: t0, account_id: 'acc_U', account_email_lower: 'unique@example.invalid', usd: 1 }),
      makeSample({ timestamp: t0 + 5, account_id: '', account_email_lower: 'unique@example.invalid', usd: 2 }),
    ],
    [],
    { range: '30d', accountId: 'acc_U', accountEmail: 'unique@example.invalid', nowMs: (t0 + 3600) * 1000, locale: 'en' },
  );
  assert.equal(repUnique.meta.total_requests, 2);
});

// ============================================================================
// D03: Zero-PII blocks private relative model paths & hashes concrete env IDs
// ============================================================================
test('D03: private relative model path and concrete SSH host ID never leak into reports or posters', () => {
  assert.notEqual(sanitizePublicModelDisplayName('private/team-project'), 'private/team-project');
  assert.ok(sanitizePublicModelId('private/team-project').startsWith('redacted:'));
  assert.ok(sanitizePublicFilterEnvironmentId('ssh:private-host.test').startsWith('env:'));
  assert.equal(sanitizePublicFilterEnvironmentId('ssh'), 'ssh');
  assert.equal(sanitizePublicFilterEnvironmentId('local'), 'local');
  // Standard public model name preserved
  assert.equal(sanitizePublicModelDisplayName('claude-sonnet-4-6'), 'Claude Sonnet 4.6');

  const nowMs = localTs(2026, 6, 20, 12, 0) * 1000;
  const samples = [
    makeSample({
      timestamp: localTs(2026, 6, 15, 12, 0),
      model: 'private/team-project',
      env_kind: 'ssh',
      env_id: 'ssh:private-host.test',
      account_email_lower: 'test@example.invalid',
    }),
  ];
  const ins = computeInsightsReport(samples, [], {
    range: '30d',
    environmentId: 'ssh:private-host.test',
    nowMs,
    locale: 'en',
  });
  const ann = computeAnnualReport(samples, {
    year: 2026,
    environmentId: 'ssh:private-host.test',
    nowMs,
    locale: 'en',
  });
  const leaks = /private\/team-project|private-host\.test|test@example\.invalid/;
  assert.doesNotMatch(JSON.stringify(ins), leaks);
  assert.doesNotMatch(JSON.stringify(ann), leaks);
  assert.doesNotMatch(renderInsightCardPosterSvg(ins, 'model_mix').svg, leaks);
  assert.doesNotMatch(renderAnnualSlidePosterSvg(ann, 'model_journey').svg, leaks);
  assert.doesNotMatch(renderAnnualSummaryPosterSvg(ann).svg, leaks);
  assert.doesNotMatch(renderAnnualLongPosterSvg(ann).svg, leaks);
});

// ============================================================================
// D04 & D20: Cache key delimiter collision & same-day wall clock rollback
// ============================================================================
test('D04 & D20: cache keys with "|" never collide across scopes and same-day clock rollback invalidates future cache', async t => {
  const dir = makeTempDir(t, 'gb-d04-d20-');
  const mgr = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'gemini') });
  registerCloser(t, () => mgr.shutdown(2000));
  // Stub ledger queries and getUsageSummary to isolate cache behavior
  let queryCalls = 0;
  mgr.getUsageSummary = async () => ({ available_accounts: [], available_environments: [] });
  mgr.ledger.queryInsights = async (opts) => {
    queryCalls += 1;
    return computeInsightsReport(
      [makeSample({ timestamp: Math.floor((opts.nowMs ?? Date.now()) / 1000) - 10, account_id: opts.accountId || 'all', env_id: opts.environmentId || 'local' })],
      [],
      opts,
    );
  };

  // D04: ('a||b', 'c') vs ('a', 'b||c') must produce distinct cache keys and snapshots
  const [r1, r2] = await Promise.all([
    mgr.getInsightsSummary({ range: '30d', accountId: 'a||b', environmentId: 'c', locale: 'en' }),
    mgr.getInsightsSummary({ range: '30d', accountId: 'a', environmentId: 'b||c', locale: 'en' }),
  ]);
  assert.equal(queryCalls, 2);
  assert.notEqual(r1.snapshot_id, r2.snapshot_id);
  assert.equal(r1.filters.selected_account_id, 'a||b');
  assert.equal(r2.filters.selected_account_id, 'a');
  assert.equal(
    mgr.resolveInsightsSnapshot(r1.snapshot_id, { range: '30d', accountId: 'a', environmentId: 'b||c', locale: 'en' }),
    null,
  );

  // D20: Same-day wall clock rollback (T+120s -> T) must invalidate cache and exclude T+100s event
  const baseT = localTs(2026, 6, 20, 12, 0, 0) * 1000;
  const futureEventTs = Math.floor(baseT / 1000) + 100;
  mgr.ledger.queryInsights = async (opts) => computeInsightsReport(
    [makeSample({ timestamp: futureEventTs })],
    [],
    opts,
  );
  mgr.ledger.queryAnnualReport = async (opts) => computeAnnualReport(
    [makeSample({ timestamp: futureEventTs })],
    opts,
  );

  const origNow = Date.now;
  try {
    Date.now = () => baseT + 120_000;
    const insAtFuture = await mgr.getInsightsSummary({ range: '30d', locale: 'en' });
    const annAtFuture = await mgr.getAnnualReport({ year: 2026, locale: 'en' });
    assert.equal(insAtFuture.meta.total_requests, 1);
    assert.equal(annAtFuture.totals.total_requests, 1);

    // Roll clock back 120s within the same local calendar day
    Date.now = () => baseT;
    const insAfterRollback = await mgr.getInsightsSummary({ range: '30d', locale: 'en' });
    const annAfterRollback = await mgr.getAnnualReport({ year: 2026, locale: 'en' });
    assert.equal(insAfterRollback.meta.total_requests, 0);
    assert.equal(annAfterRollback.totals.total_requests, 0);
    assert.notEqual(insAfterRollback.snapshot_id, insAtFuture.snapshot_id);
  } finally {
    Date.now = origNow;
  }
});

// ============================================================================
// D06, D07, D08: Quota future peak cutoff, cursor scan past 5000 empty cycles, fragment lifecycle & ongoing narrative
// ============================================================================
test('D06/D07/D08: quota cutoff excludes future peak, cursor scan rescues valid cycle behind 5000 empty cycles, fragment preserves latest reset and ongoing omits averaged narrative', async t => {
  const dir = makeTempDir(t, 'gb-d06-d08-');
  const ledger = new UsageLedger(dir);
  registerCloser(t, () => ledger.close(1000));
  const T = localTs(2026, 6, 20, 12, 0, 0);

  // D06: Cycle observed at T-100s (20%) then updated at T+100s (80%) must be excluded when querying as-of T
  await ledger.save([{
    event_key: 'd06-ev',
    source_id: 's1',
    db_file: 'd06.db',
    model: 'claude-sonnet-4-6',
    input_tokens: 100,
    output_tokens: 20,
    cached_tokens: 0,
    total_tokens: 120,
    timestamp_seconds: T - 100,
    account_id: 'acc_d06',
    account_email: 'd06@example.invalid',
  }]);
  await ledger.recordQuotaCycleSnapshots([{
    snapshot_key: 'd06-snap',
    account_id: 'acc_d06',
    account_email: 'd06@example.invalid',
    subscription_tier: 'PRO',
    environment_kind: 'local',
    environment_id: 'local',
    pool_key: 'claude',
    pool_display_name: 'Claude',
    is_standalone: false,
    included_subfamilies: [],
    excluded_subfamilies: [],
    window_kind: '5h',
    cycle_start_sec: T - 3600,
    cycle_reset_sec: T + 3600,
    cycle_bucket_sec: 300,
    remaining_pct: 80,
    used_pct: 20,
    observed_at: T - 100,
    source: 'live',
  }]);
  await ledger.recordQuotaCycleSnapshots([{
    snapshot_key: 'd06-snap',
    account_id: 'acc_d06',
    account_email: 'd06@example.invalid',
    subscription_tier: 'PRO',
    environment_kind: 'local',
    environment_id: 'local',
    pool_key: 'claude',
    pool_display_name: 'Claude',
    is_standalone: false,
    included_subfamilies: [],
    excluded_subfamilies: [],
    window_kind: '5h',
    cycle_start_sec: T - 3600,
    cycle_reset_sec: T + 3600,
    cycle_bucket_sec: 300,
    remaining_pct: 20,
    used_pct: 80,
    observed_at: T + 100,
    source: 'live',
  }]);
  const repAtT = await ledger.queryInsights({ range: '30d', accountId: 'acc_d06', nowMs: T * 1000, locale: 'en' });
  // P1-02: Historical as-of query reconstructs the valid T-100 observation (20% used) without leaking the future T+100 peak (80% used)
  const ptsAtT = repAtT.cards.quota_value.data.series.flatMap(s => s.points);
  assert.equal(ptsAtT.length, 1);
  assert.equal(ptsAtT[0]?.max_used_pct, 20);
  const repAtTPlus = await ledger.queryInsights({ range: '30d', accountId: 'acc_d06', nowMs: (T + 100) * 1000, locale: 'en' });
  assert.equal(repAtTPlus.cards.quota_value.data.series[0]?.points[0]?.max_used_pct, 80);

  // D07: 5,005 newer eventless snapshots from other accounts must not evict A's earlier valid cycle under 'all'
  const dir7 = makeTempDir(t, 'gb-d07-');
  const ledger7 = new UsageLedger(dir7);
  registerCloser(t, () => ledger7.close(1000));
  const earlyT = T - 10 * 86400;
  await ledger7.save([{
    event_key: 'd07-ev-a',
    source_id: 'sa',
    db_file: 'a.db',
    model: 'claude-sonnet-4-6',
    input_tokens: 1000,
    output_tokens: 500,
    cached_tokens: 0,
    total_tokens: 1500,
    timestamp_seconds: earlyT,
    account_id: 'acc_A',
    account_email: 'a@example.invalid',
  }]);
  await ledger7.recordQuotaCycleSnapshots([{
    snapshot_key: 'd07-valid-a',
    account_id: 'acc_A',
    account_email: 'a@example.invalid',
    subscription_tier: 'PRO',
    environment_kind: 'local',
    environment_id: 'local',
    pool_key: 'claude',
    pool_display_name: 'Claude',
    is_standalone: false,
    included_subfamilies: [],
    excluded_subfamilies: [],
    window_kind: '5h',
    cycle_start_sec: earlyT - 1800,
    cycle_reset_sec: earlyT + 1800,
    cycle_bucket_sec: 300,
    remaining_pct: 50,
    used_pct: 50,
    observed_at: earlyT + 60,
    source: 'live',
  }]);
  // Bulk insert 5,005 newer eventless snapshots for acc_noise
  await ledger7.close(1000);
  const db7 = new DatabaseSync(join(dir7, 'usage-ledger-v2.sqlite'));
  db7.exec('BEGIN IMMEDIATE');
  const insSnap = db7.prepare(`
    INSERT INTO quota_cycle_snapshots (
      snapshot_key, account_id, account_email, account_email_lower, subscription_tier,
      environment_kind, environment_id, pool_key, pool_display_name, is_standalone,
      included_subfamilies, excluded_subfamilies, window_kind,
      cycle_start_sec, cycle_reset_sec, cycle_bucket_sec,
      min_remaining_pct, latest_remaining_pct, max_used_pct,
      first_observed_at, last_observed_at, peak_observed_at, observation_count, source
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);
  for (let i = 0; i < 5005; i++) {
    const start = T - 5 * 86400 + i * 60;
    insSnap.run(
      `noise-${i}`, 'acc_noise', 'noise@example.invalid', 'noise@example.invalid', 'PRO',
      'local', 'local', 'claude', 'Claude', 0, '[]', '[]', '5h',
      start, start + 300, 300, 60, 60, 40, start + 10, start + 20, start + 20, 1, 'live',
    );
  }
  db7.exec('COMMIT');
  db7.close();
  const ledger7b = new UsageLedger(dir7);
  registerCloser(t, () => ledger7b.close(1000));
  const repAll7 = await ledger7b.queryInsights({ range: '30d', accountId: 'all', nowMs: T * 1000, locale: 'en' });
  assert.equal(repAll7.cards.quota_value.data.total_valid_cycle_count, 1);

  // D08: Fragment merge retains newer reset (is_ongoing=true) & 2 ongoing points never say "averaged"
  const fragOld = {
    snapshot_key: 'frag-1', account_id: 'acc_a', account_email: 'a@example.invalid', account_email_lower: 'a@example.invalid',
    subscription_tier: 'PRO', environment_kind: 'local', environment_id: 'local',
    pool_key: 'claude', pool_display_name: 'Claude', is_standalone: false, included_subfamilies: [], excluded_subfamilies: [],
    window_kind: '5h', cycle_start_sec: T - 3600, cycle_reset_sec: T - 10, cycle_bucket_sec: 300,
    min_remaining_pct: 20, latest_remaining_pct: 20, max_used_pct: 80,
    first_observed_at: T - 100, last_observed_at: T - 20, peak_observed_at: T - 20, observation_count: 1, source: 'live',
  };
  const fragNew = {
    ...fragOld, snapshot_key: 'frag-2', cycle_reset_sec: T + 10,
    min_remaining_pct: 40, latest_remaining_pct: 40, max_used_pct: 60,
    first_observed_at: T - 5, last_observed_at: T - 5, peak_observed_at: T - 5,
  };
  const repD08 = computeInsightsReport(
    [makeSample({ timestamp: T - 50, usd: 1 })],
    [fragOld, fragNew],
    { range: '30d', nowMs: T * 1000, locale: 'en' },
  );
  const s8 = repD08.cards.quota_value.data.series[0];
  assert.equal(s8.points[0].is_ongoing, true);
  assert.equal(s8.avg_implied_full_usd, null);

  // Two distinct ongoing points (e.g. different pools or windows merged? use 2 snapshots separated by >600s both > T)
  const ongoing1 = { ...fragNew, snapshot_key: 'ong-1', cycle_start_sec: T - 7200, cycle_reset_sec: T + 1000 };
  const ongoing2 = { ...fragNew, snapshot_key: 'ong-2', cycle_start_sec: T - 5000, cycle_reset_sec: T + 5000 };
  const repTwoOngoing = computeInsightsReport(
    [makeSample({ timestamp: T - 6000, usd: 1 }), makeSample({ timestamp: T - 4000, usd: 1 })],
    [ongoing1, ongoing2],
    { range: '30d', nowMs: T * 1000, locale: 'en' },
  );
  assert.doesNotMatch(repTwoOngoing.cards.quota_value.narrative.join(' '), /averaged/i);
});

// ============================================================================
// D09, D10, D11, D12: Tiered zero-base pricing, isolated validUntil, signed cache counterfactual, cent closure & partial pricing
// ============================================================================
test('D09/D10/D11/D12: pricing sentinel/expiry, signed cache metrics, cent conservation, raw milestone gate, and partial/unpriced semantics', () => {
  // D09: Free base tier + paid contextTier is NOT an unpriced sentinel
  const tieredFreeBase = {
    input: 0, output: 0, cached: 0, cacheWrite: 0,
    contextTiers: [{ thresholdTokens: 100, input: 2, output: 4, cached: 0.2, cacheWrite: 2.5 }],
  };
  assert.equal(isUnpricedZeroSentinel(tieredFreeBase), false);
  // Isolated interval validUntil=T returns price at T-1, null at T and T+1
  const isolatedInterval = [{
    input: 2, output: 4, cached: 0.2,
    validFrom: '2026-01-01T00:00:00Z',
    validUntil: '2026-06-01T00:00:00Z',
  }];
  const tExp = Math.floor(Date.parse('2026-06-01T00:00:00Z') / 1000);
  assert.equal(resolvePricingForTimestamp(isolatedInterval, tExp - 1)?.input, 2);
  assert.equal(resolvePricingForTimestamp(isolatedInterval, tExp), null);
  assert.equal(resolvePricingForTimestamp(isolatedInterval, tExp + 1), null);
  // Adjacent seam (23:59:59Z -> 00:00:00Z) still works
  const adjacentIntervals = [
    { input: 1, output: 2, cached: 0.1, validFrom: '2026-01-01T00:00:00Z', validUntil: '2026-05-31T23:59:59Z' },
    { input: 3, output: 6, cached: 0.3, validFrom: '2026-06-01T00:00:00Z' },
  ];
  assert.equal(resolvePricingForTimestamp(adjacentIntervals, tExp - 1)?.input, 1);
  assert.equal(resolvePricingForTimestamp(adjacentIntervals, tExp)?.input, 3);

  // D10: Signed cache counterfactual for read premium (cached > input) & write discount (write < input)
  const readPremMetrics = computeEventCacheMetrics(0, 0, 1_000_000, 0, { input: 3, output: 0, cached: 5, cacheWrite: 3 }, 5);
  assert.equal(readPremMetrics.signed_cache_saved_usd, -2);
  assert.equal(5 + readPremMetrics.signed_cache_saved_usd, 3);
  const writeDiscMetrics = computeEventCacheMetrics(0, 0, 0, 1_000_000, { input: 3, output: 0, cached: 0.3, cacheWrite: 1 }, 1);
  assert.equal(writeDiscMetrics.signed_cache_saved_usd, 2);
  assert.equal(1 + writeDiscMetrics.signed_cache_saved_usd, 3);

  // D11: Micro-amount horizontal + vertical cent conservation & raw milestone gate ($9.996 must NOT unlock saved_10)
  const d1 = localTs(2026, 6, 10, 12, 0);
  const d2 = localTs(2026, 6, 11, 12, 0);
  const microRep = computeInsightsReport(
    [
      makeSample({ timestamp: d1, usd: 0.004, cache_read_saved_usd: 0.004, cache_write_premium_usd: 0, cache_saved_usd: 0.004 }),
      makeSample({ timestamp: d2, usd: 0.004, cache_read_saved_usd: 0.004, cache_write_premium_usd: 0, cache_saved_usd: 0.004 }),
    ],
    [],
    { range: '30d', nowMs: localTs(2026, 6, 15, 12, 0) * 1000, locale: 'en' },
  );
  const cv = microRep.cards.compute_value.data;
  const toCents = v => Math.round(v * 100);
  assert.equal(cv.buckets.reduce((s, b) => s + toCents(b.usd), 0), toCents(cv.total_usd));
  assert.equal(cv.buckets.reduce((s, b) => s + toCents(b.cache_read_saved_usd ?? 0), 0), toCents(cv.cost_breakdown.cache_read_gross_saved_usd));
  for (const b of cv.buckets) {
    assert.equal(toCents(b.usd) + toCents(b.cache_saved_usd), toCents(b.gross_usd));
    assert.equal(toCents(b.cache_read_saved_usd ?? 0) - toCents(b.cache_write_premium_usd ?? 0), toCents(b.cache_saved_usd));
    assert.ok(b.cache_saved_usd >= 0);
  }
  const ann9996 = computeAnnualReport(
    [makeSample({ timestamp: d1, usd: 1, cache_read_saved_usd: 9.996, cache_saved_usd: 9.996 })],
    { year: 2026, nowMs: localTs(2026, 6, 15, 12, 0) * 1000, locale: 'en' },
  );
  assert.equal(ann9996.milestones.some(m => m.id === 'saved_10'), false);
  const ann10000 = computeAnnualReport(
    [makeSample({ timestamp: d1, usd: 1, cache_read_saved_usd: 10.0, cache_saved_usd: 10.0 })],
    { year: 2026, nowMs: localTs(2026, 6, 15, 12, 0) * 1000, locale: 'en' },
  );
  assert.equal(ann10000.milestones.some(m => m.id === 'saved_10'), true);

  // D12: Partial pricing coverage appears in posters & unpriced runner-up model never formats as "$0.00"
  const partialSamples = [
    makeSample({ timestamp: d1, source_id: 'src_p1', model: 'claude-sonnet-4-6', total_tokens: 1000, usd: 0.2, priced: true }),
    makeSample({ timestamp: d1 + 10, source_id: 'src_p2', model: 'mystery-unpriced-model', total_tokens: 1000, usd: 0, priced: false }),
  ];
  const partialIns = computeInsightsReport(partialSamples, [], { range: '30d', nowMs: localTs(2026, 6, 15, 12, 0) * 1000, locale: 'en' });
  const runnerUpMetric = partialIns.cards.model_mix.metrics.find(m => m.id === 'runner_up');
  assert.ok(runnerUpMetric, 'expected runner_up metric');
  assert.doesNotMatch(runnerUpMetric.detail, /\$0\.00/);
  const partialCardSvg = renderInsightCardPosterSvg(partialIns, 'compute_value').svg;
  assert.match(partialCardSvg, /\$0\.20/);
  assert.match(partialCardSvg, /50%/);
  const partialAnn = computeAnnualReport(partialSamples, { year: 2026, nowMs: localTs(2026, 6, 15, 12, 0) * 1000, locale: 'en' });
  assert.equal(partialAnn.totals.pricing_coverage, 'partial');
  assert.equal(partialAnn.totals.priced_token_pct, 50);
  assert.doesNotMatch(renderAnnualSlidePosterSvg(partialAnn, 'compute_alchemy').svg, /\$/);
  assert.doesNotMatch(renderAnnualLongPosterSvg(partialAnn).svg, /\$/);
});

// ============================================================================
// D13, D14, D15, D16, D17, D18, D21, D22, D23, D24
// ============================================================================
test('D13/D14/D15/D16/D17/D18/D21/D22/D23/D24: ordering, pre-window warm cache, TTFT 513, sparse gates, 04:01/DST, closure, heatmap 365d, memory & subMode', () => {
  const nowMs = localTs(2026, 6, 20, 12, 0) * 1000;

  // D13: Same-second cross-source 3-event permutations produce identical handoffs & warm/cold stats
  const tSame = localTs(2026, 6, 15, 12, 0, 0);
  const eX1 = makeSample({ timestamp: tSame, trajectory_id: 'tr1', source_id: 'X', generation_index: 1, model: 'gpt-4o-mini' });
  const eX2 = makeSample({ timestamp: tSame, trajectory_id: 'tr1', source_id: 'X', generation_index: 2, model: 'claude-3-5-haiku' });
  const eY1 = makeSample({ timestamp: tSame, trajectory_id: 'tr1', source_id: 'Y', generation_index: 1, model: 'gemini-3-flash' });
  const perms = [
    [eX1, eX2, eY1], [eX1, eY1, eX2], [eX2, eX1, eY1],
    [eX2, eY1, eX1], [eY1, eX1, eX2], [eY1, eX2, eX1],
  ];
  const results = perms.map(p => computeInsightsReport(p, [], { range: '30d', nowMs, locale: 'en' }));
  for (const r of results) {
    assert.deepEqual(r.cards.model_mix.data.handoff_pairs, results[0].cards.model_mix.data.handoff_pairs);
    assert.equal(r.cards.model_mix.data.handoff_pairs.length, 1);
    assert.equal(r.cards.model_mix.data.handoff_pairs[0].from_model, 'gpt-4o-mini');
    assert.equal(r.cards.model_mix.data.handoff_pairs[0].to_model, 'claude-3-5-haiku');
  }

  // D14: Session continuing across 30d window boundary is warm (50%), not 100% cold start
  const winStart = localTs(2026, 5, 22, 0, 0, 0); // 30d ending 2026-06-20 starts 2026-05-22 00:00
  const d14Rep = computeInsightsReport(
    [
      makeSample({ timestamp: winStart - 300, trajectory_id: 'cont_sess', input_tokens: 100, cached_tokens: 0, total_tokens: 100 }),
      makeSample({ timestamp: winStart + 300, trajectory_id: 'cont_sess', input_tokens: 100, cached_tokens: 100, total_tokens: 200 }),
    ],
    [],
    { range: '30d', nowMs, locale: 'en' },
  );
  assert.equal(d14Rep.meta.total_requests, 1);
  assert.equal(d14Rep.cards.cache_hit.data.warm_hit_rate_pct, 50);
  assert.equal(d14Rep.cards.cache_hit.data.cold_start_request_pct, 0);

  // D15: LogTtftHistogram at 513 samples (461x 1s + 52x 100s) gives exact R-7 P90 = 80.2s
  const hist = new LogTtftHistogram();
  for (let i = 0; i < 461; i++) hist.add(1);
  for (let i = 0; i < 52; i++) hist.add(100);
  hist.add(0);
  hist.add(Number.NaN);
  hist.add(700);
  assert.equal(hist.count, 513);
  assert.ok(Math.abs(hist.quantile(0.9) - 80.2) < 1e-9, `expected 80.2, got ${hist.quantile(0.9)}`);

  // D16: Sparse 3-week A,A,B -> primary_shift=null; 2-month Jan A / Dec B -> transition_moment=null; 1 call at 02:00 -> no Night Architect
  const sparseShift = computeInsightsReport(
    [
      makeSample({ timestamp: localTs(2026, 5, 25, 12, 0), model: 'claude-sonnet-4-6' }),
      makeSample({ timestamp: localTs(2026, 6, 1, 12, 0), model: 'claude-sonnet-4-6' }),
      makeSample({ timestamp: localTs(2026, 6, 8, 12, 0), model: 'gemini-3-pro' }),
    ],
    [],
    { range: '30d', nowMs, locale: 'en' },
  );
  assert.equal(sparseShift.cards.model_mix.data.primary_shift, null);
  assert.equal(sparseShift.cards.coding_rhythm.data.peak_flow_window, '—');

  const sparseAnn = computeAnnualReport(
    [
      makeSample({ timestamp: localTs(2026, 1, 10, 2, 0), model: 'claude-sonnet-4-6' }),
      makeSample({ timestamp: localTs(2026, 12, 10, 2, 0), model: 'gemini-3-pro' }),
    ],
    { year: 2026, nowMs: localTs(2026, 12, 20, 12, 0) * 1000, locale: 'en' },
  );
  assert.equal(sparseAnn.model_bond.transition_moment, null);
  assert.doesNotMatch(renderAnnualSummaryPosterSvg(sparseAnn).svg, /Night Architect/);

  // D17: 7th model with 100% cache hit wins over 6 high-volume 0% models; 1-prompt month cannot win best_cache_month; 1v1 TTFT delta is null
  const zeroPublicModels = [
    'gemini-3-flash',
    'gemini-3.5-flash',
    'gemini-3.6-flash',
    'gemini-3.7-flash',
    'gemini-3.8-flash',
    'gemini-3.9-flash',
  ];
  const cache7Samples = [];
  for (let m = 0; m < zeroPublicModels.length; m++) {
    for (let k = 0; k < 5; k++) {
      cache7Samples.push(makeSample({
        timestamp: localTs(2026, 6, 10, 12, (m + 1) * 5 + k),
        model: zeroPublicModels[m],
        input_tokens: 10_000,
        cached_tokens: 0,
        total_tokens: 10_000,
      }));
    }
  }
  for (let k = 0; k < 5; k++) {
    cache7Samples.push(makeSample({
      timestamp: localTs(2026, 6, 11, 12, k),
      model: 'gemini-4-argon',
      input_tokens: 0,
      cached_tokens: 1_000,
      total_tokens: 1_000,
    }));
  }
  const rep7 = computeInsightsReport(cache7Samples, [], { range: '30d', nowMs, locale: 'en' });
  const champEntry = rep7.cards.cache_hit.data.by_model.find(m => m.model === 'gemini-4-argon');
  assert.ok(champEntry && champEntry.hit_rate_pct === 100);

  const annOutputOnlyMonth = computeAnnualReport(
    [
      makeSample({ timestamp: localTs(2026, 4, 1, 12, 0), input_tokens: 0, cached_tokens: 100, output_tokens: 50, total_tokens: 150 }),
      ...Array.from({ length: 4 }, (_, i) => makeSample({
        timestamp: localTs(2026, 4, 1, 12, i + 1),
        input_tokens: 0, cached_tokens: 0, cache_write_tokens: 0, output_tokens: 100, total_tokens: 100,
      })),
    ],
    { year: 2026, nowMs, locale: 'en' },
  );
  assert.equal(annOutputOnlyMonth.slides.find(s => s.id === 'compute_alchemy')?.data?.best_cache_month ?? null, null);

  const ttft1v1 = computeInsightsReport(
    [
      makeSample({ timestamp: localTs(2026, 6, 15, 12, 0), thinking_effort: 'low', ttft_seconds: 1 }),
      makeSample({ timestamp: localTs(2026, 6, 15, 12, 1), thinking_effort: 'high', ttft_seconds: 90 }),
    ],
    [],
    { range: '30d', nowMs, locale: 'en' },
  );
  assert.equal(ttft1v1.cards.token_velocity.data.high_effort_ttft_delta_sec, null);

  // D18: 04:01 and 04:59 with no prior late-night continuity picks 04:01 for early_bird; with 23:30 continuity picks 04:59 for late_night
  const r04Early = computeInsightsReport(
    [
      makeSample({ timestamp: localTs(2026, 6, 15, 4, 1) }),
      makeSample({ timestamp: localTs(2026, 6, 15, 4, 59) }),
    ],
    [],
    { range: '30d', nowMs, locale: 'en' },
  );
  assert.equal(r04Early.cards.coding_rhythm.data.early_bird_moment?.time, '04:01');
  const r04Late = computeInsightsReport(
    [
      makeSample({ timestamp: localTs(2026, 6, 14, 23, 30) }),
      makeSample({ timestamp: localTs(2026, 6, 15, 4, 1) }),
      makeSample({ timestamp: localTs(2026, 6, 15, 4, 59) }),
    ],
    [],
    { range: '30d', nowMs, locale: 'en' },
  );
  assert.equal(r04Late.cards.coding_rhythm.data.latest_night_moment?.time, '04:59');

  // D18 DST spring-forward gap check in America/New_York subprocess
  const dstOut = execFileSync(process.execPath, [
    '-e',
    `import('./dist/annual-report.js').then(({ resolveAnnualReportBounds, resolveAnnualPrevYearBounds }) => {
      const nowMs = new Date(2026, 2, 9, 2, 30, 0, 0).getTime();
      const bounds = resolveAnnualReportBounds(2026, nowMs);
      const prev = resolveAnnualPrevYearBounds(bounds, nowMs);
      const prev0315 = Math.floor(new Date(2025, 2, 9, 3, 15, 0, 0).getTime() / 1000);
      const prev0159 = Math.floor(new Date(2025, 2, 9, 1, 59, 59, 0).getTime() / 1000);
      console.log(JSON.stringify({ included0315: prev0315 < prev.endExclusiveSec, included0159: prev0159 < prev.endExclusiveSec }));
    });`,
  ], { env: { ...process.env, TZ: 'America/New_York' }, encoding: 'utf8' });
  const dstRes = JSON.parse(dstOut.trim());
  assert.equal(dstRes.included0315, false, '2025-03-09 03:15 must be excluded past DST gap cutoff');
  assert.equal(dstRes.included0159, true, '2025-03-09 01:59:59 must remain included');

  // D21: __proto__ & __other__ model keys never drop/collide, and cache/effort/rhythm shares sum to 1000 tenths
  const d21Rep = computeInsightsReport(
    [
      makeSample({ timestamp: localTs(2026, 6, 15, 6, 0), model: '__proto__', thinking_effort: 'high', input_tokens: 0, cached_tokens: 1, cache_write_tokens: 15, total_tokens: 100 }),
      makeSample({ timestamp: localTs(2026, 6, 15, 12, 0), model: '__other__', thinking_effort: 'medium', input_tokens: 0, cached_tokens: 1, cache_write_tokens: 15, total_tokens: 100 }),
      makeSample({ timestamp: localTs(2026, 6, 15, 20, 0), model: 'claude-sonnet-4-6', thinking_effort: 'low', input_tokens: 0, cached_tokens: 1, cache_write_tokens: 15, total_tokens: 100 }),
    ],
    [],
    { range: '30d', nowMs, locale: 'en' },
  );
  const cd = d21Rep.cards.cache_hit.data;
  assert.equal(Math.round((cd.cached_share_pct + cd.write_share_pct + cd.uncached_share_pct) * 10), 1000);
  const es = d21Rep.cards.model_mix.data.effort_summary;
  assert.equal(Math.round((es.deep_pct + es.medium_pct + es.light_pct + es.untagged_pct) * 10), 1000);
  const ps = d21Rep.cards.coding_rhythm.data.period_shares;
  assert.equal(Math.round((ps.morning_pct + ps.daytime_pct + ps.evening_pct + ps.late_night_pct) * 10), 1000);
  const trendShares = d21Rep.cards.model_mix.data.trend_buckets[0].shares;
  assert.equal(Math.round(Object.values(trendShares).reduce((a, b) => a + b, 0) * 10), 1000);

  // D22: 13-month all_time peak month picks earliest $100 month & unrounded peak multiplier = 1.3
  const thirteenMonths = Array.from({ length: 13 }, (_, idx) => {
    const year = idx < 12 ? 2025 : 2026;
    const month = idx < 12 ? idx + 1 : 1;
    return makeSample({
      timestamp: localTs(year, month, 10, 12, 0),
      usd: idx === 0 ? 100 : 1,
      total_tokens: 1000,
    });
  });
  const ann13 = computeAnnualReport(thirteenMonths, { year: 'all_time', nowMs: localTs(2026, 2, 1, 12, 0) * 1000, locale: 'en' });
  const compSlide = ann13.slides.find(s => s.id === 'compute_alchemy');
  assert.ok(compSlide.bullets.some(b => /2025-01/.test(b) && /\$100/.test(b)), `expected 2025-01 $100 in bullets: ${JSON.stringify(compSlide.bullets)}`);

  const annMult = computeAnnualReport(
    [
      makeSample({ timestamp: localTs(2026, 6, 10, 12, 0), input_tokens: 1, output_tokens: 0, total_tokens: 1 }),
      makeSample({ timestamp: localTs(2026, 6, 11, 12, 0), input_tokens: 2, output_tokens: 0, total_tokens: 2 }),
    ],
    { year: 2026, nowMs, locale: 'en' },
  );
  assert.equal(annMult.peak_day_story?.multiplier, 1.3);

  // D23: Incomplete snapshot + accountIdentityPairsComplete=true produces zero deferred buffering even for unrelated events
  const acc23 = new InsightsAccumulator(
    { range: '30d', nowMs, locale: 'en' },
    [{
      snapshot_key: 'inc-1', account_id: 'acc_only_id', account_email: '', account_email_lower: '',
      subscription_tier: 'PRO', environment_kind: 'local', environment_id: 'local',
      pool_key: 'claude', pool_display_name: 'Claude', is_standalone: false, included_subfamilies: [], excluded_subfamilies: [],
      window_kind: '5h', cycle_start_sec: localTs(2026, 6, 15, 10, 0), cycle_reset_sec: localTs(2026, 6, 15, 15, 0),
      cycle_bucket_sec: 300, min_remaining_pct: 50, latest_remaining_pct: 50, max_used_pct: 50,
      first_observed_at: localTs(2026, 6, 15, 11, 0), last_observed_at: localTs(2026, 6, 15, 12, 0), peak_observed_at: localTs(2026, 6, 15, 12, 0),
      observation_count: 1, source: 'live',
    }],
    { accountIdentityPairs: [], accountIdentityPairsComplete: true },
  );
  for (let i = 0; i < 1000; i++) {
    acc23.addEvent(makeSample({ timestamp: localTs(2026, 6, 15, 11, 0) + i, account_id: `other_${i}`, account_email_lower: '' }));
  }
  assert.equal(acc23.deferredQuotaEvents.length, 0);
});

// ============================================================================
// D24: IPC subMode supports >64 quota series without clamping and rejects invalid/out-of-range subMode
// ============================================================================
test('D24: IPC insights_poster_svg resolves quota_value subMode=65 without clamping at 64 and rejects negative/out-of-range subMode', async () => {
  const baseReport = computeInsightsReport([makeSample()], [], { range: '30d', nowMs: localTs(2026, 6, 20, 12, 0) * 1000, locale: 'en' });
  const tPt = localTs(2026, 6, 15, 12, 0);
  const fakeSeries = Array.from({ length: 66 }, (_, i) => ({
    series_id: `pool_${i}|5h|PRO`,
    pool_key: `pool_${i}`,
    pool_display_name: `Series ${i}`,
    window_kind: '5h',
    subscription_tier: 'PRO',
    points: [
      {
        snapshot_key: `k_${i}_1`, cycle_id: `k_${i}_1`, pool_key: `pool_${i}`, pool_display_name: `Series ${i}`,
        window_kind: '5h', subscription_tier: 'PRO', cycle_start_sec: tPt - 7200, cycle_reset_sec: tPt - 3600,
        peak_observed_at: tPt - 4000, max_used_pct: 50, min_remaining_pct: 50, pool_usd: i + 1, pool_cache_saved_usd: 0,
        pool_tokens: 1000, priced_token_pct: 100, cache_rate_pct: 50, implied_full_usd: (i + 1) * 2,
        implied_full_gross_usd: (i + 1) * 2, implied_full_tokens: 2000, est_error_pct: 3, is_rough: false,
        is_partial_pricing: false, excluded_from_avg: false, is_ongoing: false, time_to_peak_minutes: 30,
        hit_limit: false, date_label: '06-15',
      },
      {
        snapshot_key: `k_${i}_2`, cycle_id: `k_${i}_2`, pool_key: `pool_${i}`, pool_display_name: `Series ${i}`,
        window_kind: '5h', subscription_tier: 'PRO', cycle_start_sec: tPt - 3600, cycle_reset_sec: tPt - 100,
        peak_observed_at: tPt - 200, max_used_pct: 50, min_remaining_pct: 50, pool_usd: i + 1, pool_cache_saved_usd: 0,
        pool_tokens: 1000, priced_token_pct: 100, cache_rate_pct: 50, implied_full_usd: (i + 1) * 2,
        implied_full_gross_usd: (i + 1) * 2, implied_full_tokens: 2000, est_error_pct: 3, is_rough: false,
        is_partial_pricing: false, excluded_from_avg: false, is_ongoing: false, time_to_peak_minutes: 30,
        hit_limit: false, date_label: '06-15',
      },
    ],
    headline_value: `$${(i + 1) * 2}.00`,
    headline_unit: `Series ${i} · 5h`,
    badge: '2 cycles',
    summary_line: `Series ${i}`,
    avg_implied_full_usd: i + 1,
    weighted_avg_implied_full_usd: i + 1,
    avg_implied_full_gross_usd: i + 1,
    latest_implied_full_usd: i + 1,
    min_implied_full_usd: i + 1,
    max_implied_full_usd: i + 1,
    delta_pct: null,
    delta_reliable: false,
    avg_cache_rate_pct: null,
    avg_used_pct: 50,
    priced_complete_count: 2,
    closed_priced_count: 2,
    ongoing_count: 0,
    observed_count: 2,
    ongoing_implied_full_usd: null,
    has_partial_pricing: false,
    takeaway: `Series ${i}`,
    metrics: [],
  }));
  baseReport.cards.quota_value.has_data = true;
  baseReport.cards.quota_value.data.status = 'ready';
  baseReport.cards.quota_value.data.series = fakeSeries;
  baseReport.cards.quota_value.data.series_summaries = fakeSeries;

  const fakeCtx = {
    usageManager: {
      getInsightsSummary: async () => baseReport,
    },
  };
  const replies = [];
  await handleInsightsReadCommand('insights_poster_svg', { kind: 'card', cardId: 'quota_value', subMode: 65, theme: 'dark' }, r => replies.push(r), fakeCtx);
  await handleInsightsReadCommand('insights_poster_svg', { kind: 'card', cardId: 'quota_value', subMode: 66, theme: 'dark' }, r => replies.push(r), fakeCtx);
  await handleInsightsReadCommand('insights_poster_svg', { kind: 'card', cardId: 'quota_value', subMode: -1, theme: 'dark' }, r => replies.push(r), fakeCtx);
  await handleInsightsReadCommand('insights_poster_svg', { kind: 'card', cardId: 'quota_value', subMode: 1.5, theme: 'dark' }, r => replies.push(r), fakeCtx);

  assert.equal(replies[0].ok, true);
  assert.match(replies[0].svg, /Series 65/);
  assert.doesNotMatch(replies[0].svg, /Series 64/);
  assert.equal(replies[1].ok, false);
  assert.equal(replies[2].ok, false);
  assert.equal(replies[3].ok, false);
});

test('P1-09: finalizeDeferredQuotaAttribution 不清零已归因的完整周期快照', async () => {
  const { computeInsightsReport } = await import('../dist/usage-insights.js');
  const baseTs = Math.floor(Date.parse('2026-12-10T00:00:00Z') / 1000);
  const events = [
    {
      timestamp: baseTs + 600,
      account_id: 'acc-a',
      account_email_lower: 'a@example.com',
      env_kind: 'local',
      env_id: 'local',
      model: 'claude-sonnet-4-6',
      thinking_effort: '',
      input_tokens: 1000,
      output_tokens: 500,
      cached_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 1500,
      streaming_duration_seconds: null,
      ttft_seconds: null,
      source_id: 's1',
      db_file: 'c1.sqlite',
      trajectory_id: 't1',
      generation_index: 0,
      execution: 'e1',
      account_type: 'consumer',
      usd: 1.25,
      priced: true,
    },
    {
      timestamp: baseTs + 7200,
      account_id: 'acc-b',
      account_email_lower: 'b@example.com',
      env_kind: 'local',
      env_id: 'local',
      model: 'claude-sonnet-4-6',
      thinking_effort: '',
      input_tokens: 2000,
      output_tokens: 500,
      cached_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 2500,
      streaming_duration_seconds: null,
      ttft_seconds: null,
      source_id: 's2',
      db_file: 'c2.sqlite',
      trajectory_id: 't2',
      generation_index: 0,
      execution: 'e2',
      account_type: 'consumer',
      usd: 2.5,
      priced: true,
    },
  ];
  const snapshots = [
    {
      snapshot_key: 'snap-a',
      account_id: 'acc-a',
      account_email: 'a@example.com',
      account_email_lower: 'a@example.com',
      pool_key: 'claude',
      window_kind: '5h',
      cycle_start_sec: baseTs,
      cycle_reset_sec: baseTs + 3600,
      first_observed_at: baseTs + 100,
      last_observed_at: baseTs + 1200,
      peak_observed_at: baseTs + 1200,
      min_remaining_pct: 50,
      max_used_pct: 50,
      latest_remaining_pct: 50,
      observation_count: 2,
    },
    {
      // 不完整身份快照（缺少 account_id）触发 hasIncompleteIdentitySnapshots = true
      snapshot_key: 'snap-b',
      account_id: '',
      account_email: 'b@example.com',
      account_email_lower: 'b@example.com',
      pool_key: 'claude',
      window_kind: '5h',
      cycle_start_sec: baseTs + 5000,
      cycle_reset_sec: baseTs + 9000,
      first_observed_at: baseTs + 5100,
      last_observed_at: baseTs + 8000,
      peak_observed_at: baseTs + 8000,
      min_remaining_pct: 50,
      max_used_pct: 50,
      latest_remaining_pct: 50,
      observation_count: 2,
    },
  ];
  const report = computeInsightsReport(events, snapshots, {
    range: 'all',
    nowMs: (baseTs + 10_000) * 1000,
    preferredQuotaAccountId: 'acc-a',
  });
  const quotaCard = report.cards.quota_value;
  assert.equal(quotaCard.data.multi_account_isolated, true, 'acc-a 与 acc-b 两个账号的有效周期应全部保留');
  assert.equal(quotaCard.data.observed_account_count, 2, '完整周期 acc-a 不应被 finalizeDeferredQuotaAttribution 清零');
  assert.ok(quotaCard.data.valid_cycle_count >= 1, 'acc-a 至少应有 1 个非零周期点');
});

test('accumulator-ingest: 含 NaN/Infinity/负值事件不得污染总览或任何下游分桶', () => {
  const nowMs = localTs(2026, 6, 20, 12, 0) * 1000;
  const good = makeSample({
    timestamp: localTs(2026, 6, 15, 10, 0),
    model: 'claude-sonnet-4-6',
    env_kind: 'ssh',
    env_id: 'ssh:host-a',
    input_tokens: 1000,
    output_tokens: 500,
    cached_tokens: 2000,
    cache_write_tokens: 100,
    total_tokens: 3600,
    usd: 1.5,
    priced: true,
    trajectory_id: 'traj-clean',
    turn_index: 1,
  });
  const corrupted = makeSample({
    timestamp: localTs(2026, 6, 15, 11, 0),
    model: 'claude-sonnet-4-6',
    env_kind: 'ssh',
    env_id: 'ssh:host-a',
    input_tokens: Number.NaN,
    output_tokens: -50,
    cached_tokens: Number.POSITIVE_INFINITY,
    cache_write_tokens: Number.NaN,
    total_tokens: Number.NaN,
    usd: Number.NaN,
    cache_saved_usd: Number.NaN,
    cache_read_saved_usd: Number.POSITIVE_INFINITY,
    cache_write_premium_usd: -3,
    priced: true,
    trajectory_id: 'traj-clean',
    turn_index: 1,
  });
  const report = computeInsightsReport([good, corrupted], [], { range: '30d', nowMs, locale: 'en' });
  const assertAllNumbersFinite = (val, path = 'report') => {
    if (typeof val === 'number') {
      assert.equal(Number.isFinite(val), true, `non-finite number at ${path}: ${val}`);
      return;
    }
    if (Array.isArray(val)) {
      val.forEach((item, idx) => assertAllNumbersFinite(item, `${path}[${idx}]`));
      return;
    }
    if (val && typeof val === 'object') {
      for (const [k, v] of Object.entries(val)) {
        assertAllNumbersFinite(v, `${path}.${k}`);
      }
    }
  };
  assertAllNumbersFinite(report);
  assert.equal(report.meta.total_tokens, 3600);
  assert.equal(report.meta.total_usd, 1.5);
  assert.equal(report.environment_breakdown?.ssh_tokens, 3600);
  assert.equal(report.cards.compute_value.data.total_usd, 1.5);
});
