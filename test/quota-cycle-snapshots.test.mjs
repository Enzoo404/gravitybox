import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  bucketCycleResetSec,
  extractQuotaCycleSnapshots,
  validQuotaCycleSnapshotInput,
} from '../dist/quota-cycle-snapshots.js';
import { UsageLedger } from '../dist/usage-ledger.js';
import { UsageStatsManager } from '../dist/usage.js';
import { AccountsManager } from '../dist/accounts.js';

function buildLiveQuotaFixture({
  nowSec,
  gemini5hFraction = 0.725,
  gemini5hResetSec = nowSec + 3 * 3600,
  geminiWeeklyFraction = 0.85,
  geminiWeeklyResetSec = nowSec + 4 * 86_400,
  claude5hFraction = 0.6,
  claude5hResetSec = nowSec + 2 * 3600,
  tier = 'PRO',
  source = 'live',
  stale = false,
  includeCarbonStandalone = false,
} = {}) {
  const quotaGroups = [
    {
      group_id: 'group_gemini',
      display_name: 'Gemini',
      family: 'gemini',
      observed_at: nowSec,
      stale,
      source,
      buckets: [
        {
          bucket_id: 'b_gemini_5h',
          window: '5h',
          remaining_fraction: gemini5hFraction,
          remaining_fraction_known: true,
          reset_time: new Date(gemini5hResetSec * 1000).toISOString(),
          observed_at: nowSec,
          stale,
          source,
        },
        {
          bucket_id: 'b_gemini_wk',
          window: 'weekly',
          remaining_fraction: geminiWeeklyFraction,
          remaining_fraction_known: true,
          reset_time: new Date(geminiWeeklyResetSec * 1000).toISOString(),
          observed_at: nowSec,
          stale,
          source,
        },
      ],
    },
    {
      group_id: 'group_claude',
      display_name: 'Claude',
      family: 'claude',
      observed_at: nowSec,
      stale,
      source,
      buckets: [
        {
          bucket_id: 'b_claude_5h',
          window: '5h',
          remaining_fraction: claude5hFraction,
          remaining_fraction_known: true,
          reset_time: new Date(claude5hResetSec * 1000).toISOString(),
          observed_at: nowSec,
          stale,
          source,
        },
      ],
    },
  ];
  const models = [
    {
      name: 'gemini-3-pro',
      model_id: 'gemini-3-pro',
      display_name: 'Gemini 3 Pro',
      percentage: Math.round(gemini5hFraction * 100),
      percentage_known: true,
      reset_time: new Date(gemini5hResetSec * 1000).toISOString(),
      quota_source: source,
    },
    {
      name: 'claude-sonnet-4-6',
      model_id: 'claude-sonnet-4-6',
      display_name: 'Claude Sonnet 4.6',
      percentage: Math.round(claude5hFraction * 100),
      percentage_known: true,
      reset_time: new Date(claude5hResetSec * 1000).toISOString(),
      quota_source: source,
    },
  ];
  if (includeCarbonStandalone) {
    const carbonResetSec = nowSec + 5 * 86_400;
    quotaGroups.push({
      group_id: 'group_carbon',
      display_name: 'Gemini 4 Carbon',
      family: 'carbon',
      observed_at: nowSec,
      stale,
      source,
      buckets: [
        {
          bucket_id: 'b_carbon_wk',
          window: 'weekly',
          remaining_fraction: 0.45,
          remaining_fraction_known: true,
          reset_time: new Date(carbonResetSec * 1000).toISOString(),
          observed_at: nowSec,
          stale,
          source,
        },
      ],
    });
    models.push({
      name: 'gemini-4-carbon',
      model_id: 'gemini-4-carbon',
      display_name: 'Gemini 4 Carbon',
      percentage: 45,
      percentage_known: true,
      reset_time: new Date(carbonResetSec * 1000).toISOString(),
      quota_source: source,
    });
  }
  return {
    models,
    quota_groups: quotaGroups,
    last_updated: nowSec,
    is_forbidden: false,
    subscription_tier: tier,
    model_forwarding_rules: {},
    source,
    refresh_state: {
      complete: true,
      endpointsAttempted: ['live:RetrieveUserQuotaSummary'],
      endpointsSucceeded: ['live:RetrieveUserQuotaSummary'],
      missingFamilies: [],
      missingWindows: [],
      carriedGroups: 0,
      refreshedAt: nowSec,
    },
  };
}

test('extractQuotaCycleSnapshots extracts active live pools and filters stale/cloud/expired windows', () => {
  const nowSec = Math.floor(Date.UTC(2026, 11, 5, 10, 0, 0) / 1000);
  const nowMs = nowSec * 1000;
  const quota = buildLiveQuotaFixture({
    nowSec,
    gemini5hFraction: 0.7234,
    includeCarbonStandalone: true,
  });

  const rows = extractQuotaCycleSnapshots({
    accountId: 'acc_1',
    accountEmail: 'DevUser@Example.Invalid',
    quota,
    nowMs,
  });

  assert.equal(rows.length, 4);
  for (const row of rows) {
    assert.equal(validQuotaCycleSnapshotInput(row), true);
    assert.equal(row.account_id, 'acc_1');
    assert.equal(row.subscription_tier, 'PRO');
    assert.equal(row.source, 'live');
    assert.ok(row.snapshot_key.startsWith('email:devuser@example.invalid|'));
  }

  const gem5h = rows.find(r => r.pool_key === 'gemini' && r.window_kind === '5h');
  assert.ok(gem5h);
  assert.equal(gem5h.remaining_pct, 72.34);
  assert.equal(gem5h.used_pct, 27.66);
  assert.equal(gem5h.cycle_reset_sec - gem5h.cycle_start_sec, 5 * 3600);
  assert.ok(gem5h.excluded_subfamilies.includes('carbon'));

  const carbon = rows.find(r => r.pool_key === 'carbon' && r.window_kind === 'weekly');
  assert.ok(carbon);
  assert.equal(carbon.is_standalone, true);
  assert.equal(carbon.remaining_pct, 45);
  assert.equal(carbon.used_pct, 55);

  // Cloud / carried / stale / expired quotas must be ignored
  const cloudRows = extractQuotaCycleSnapshots({
    accountId: 'acc_1',
    accountEmail: 'devuser@example.invalid',
    quota: buildLiveQuotaFixture({ nowSec, source: 'cloud' }),
    nowMs,
  });
  assert.equal(cloudRows.length, 0);

  const staleRows = extractQuotaCycleSnapshots({
    accountId: 'acc_1',
    accountEmail: 'devuser@example.invalid',
    quota: buildLiveQuotaFixture({ nowSec, stale: true }),
    nowMs,
  });
  assert.equal(staleRows.length, 0);

  const expiredRows = extractQuotaCycleSnapshots({
    accountId: 'acc_1',
    accountEmail: 'devuser@example.invalid',
    quota: buildLiveQuotaFixture({
      nowSec,
      gemini5hResetSec: nowSec - 60,
      geminiWeeklyResetSec: nowSec - 120,
      claude5hResetSec: nowSec - 30,
    }),
    nowMs,
  });
  assert.equal(expiredRows.length, 0);
});

test('quota_cycle_snapshots persists in usage-ledger-v2.sqlite keeping user_version=2 and monotonic peak_observed_at', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gb-quota-snap-'));
  const ledger = new UsageLedger(dir);
  try {
    // Empty/non-existent DB read returns [] without creating DB file
    const empty = await ledger.loadQuotaCycleSnapshots();
    assert.deepEqual(empty, []);

    const t1 = Math.floor(Date.UTC(2026, 11, 5, 10, 0, 0) / 1000);
    const resetBase = Math.floor(Date.UTC(2026, 11, 5, 14, 0, 0) / 1000);

    // 1st observation: 80% remaining (20% used)
    const snap1 = extractQuotaCycleSnapshots({
      accountEmail: 'alpha@example.invalid',
      quota: buildLiveQuotaFixture({
        nowSec: t1,
        gemini5hFraction: 0.8,
        gemini5hResetSec: resetBase + 3,
      }),
      nowMs: t1 * 1000,
    });
    const res1 = await ledger.recordQuotaCycleSnapshots(snap1);
    assert.equal(res1.recorded, snap1.length);

    // 2nd observation 30m later with reset_time jitter (-4s) and deeper usage: 35% remaining (65% used), now linked to account_id
    const t2 = t1 + 1800;
    const snap2 = extractQuotaCycleSnapshots({
      accountId: 'acc_alpha',
      accountEmail: 'alpha@example.invalid',
      quota: buildLiveQuotaFixture({
        nowSec: t2,
        gemini5hFraction: 0.35,
        gemini5hResetSec: resetBase - 4,
        tier: 'ULTRA',
      }),
      nowMs: t2 * 1000,
    });
    assert.equal(
      bucketCycleResetSec(resetBase + 3, '5h'),
      bucketCycleResetSec(resetBase - 4, '5h'),
      'small resetTime jitter must collapse to the same cycle bucket'
    );
    await ledger.recordQuotaCycleSnapshots(snap2);

    // 3rd observation 10m later: remaining unchanged (35%) -> peak_observed_at must stay at t2
    const t3 = t2 + 600;
    const snap3 = extractQuotaCycleSnapshots({
      accountId: 'acc_alpha',
      accountEmail: 'alpha@example.invalid',
      quota: buildLiveQuotaFixture({
        nowSec: t3,
        gemini5hFraction: 0.35,
        gemini5hResetSec: resetBase,
        tier: 'ULTRA',
      }),
      nowMs: t3 * 1000,
    });
    await ledger.recordQuotaCycleSnapshots(snap3);

    const loaded = await ledger.loadQuotaCycleSnapshots({
      accountEmail: 'ALPHA@example.invalid',
      poolKey: 'gemini',
      windowKind: '5h',
    });
    assert.equal(loaded.length, 1);
    const row = loaded[0];
    assert.equal(row.account_id, 'acc_alpha');
    assert.equal(row.subscription_tier, 'ULTRA');
    assert.equal(row.min_remaining_pct, 35);
    assert.equal(row.latest_remaining_pct, 35);
    assert.equal(row.max_used_pct, 65);
    assert.equal(row.first_observed_at, t1);
    assert.equal(row.peak_observed_at, t2);
    assert.equal(row.last_observed_at, t3);
    assert.equal(row.observation_count, 3);

    // Verify PRAGMA user_version stays 3 and 0600 permissions on POSIX
    const db = new DatabaseSync(ledger.path, { readOnly: true });
    try {
      const uv = Number(db.prepare('PRAGMA user_version').get()?.user_version);
      assert.equal(uv, 3);
    } finally {
      db.close();
    }
    if (process.platform !== 'win32') {
      const mode = statSync(ledger.path).mode & 0o777;
      assert.equal(mode, 0o600);
    }
  } finally {
    await ledger.close(1000);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('UsageStatsManager throttles unchanged observations and AccountsManager triggers silent hook only on live quota probes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gb-quota-hook-'));
  const geminiDir = mkdtempSync(join(tmpdir(), 'gb-gemini-empty-'));
  const usageManager = new UsageStatsManager({ stateDir: dir, geminiDir });
  const nowSec = Math.floor(Date.UTC(2026, 11, 5, 12, 0, 0) / 1000);
  const resetSec = nowSec + 3 * 3600;

  try {
    const quota1 = buildLiveQuotaFixture({ nowSec, gemini5hFraction: 0.7, gemini5hResetSec: resetSec });
    const first = await usageManager.recordQuotaCycleObservation({
      accountEmail: 'beta@example.invalid',
      environmentKind: 'ssh',
      environmentId: 'ssh:dev-box',
      quota: quota1,
      nowMs: nowSec * 1000,
    });
    assert.equal(first.recorded, 3);
    assert.equal(first.skipped, 0);

    // Same values 1 minute later should be deduplicated in memory
    const second = await usageManager.recordQuotaCycleObservation({
      accountEmail: 'beta@example.invalid',
      environmentKind: 'ssh',
      environmentId: 'ssh:dev-box',
      quota: buildLiveQuotaFixture({ nowSec: nowSec + 60, gemini5hFraction: 0.7, gemini5hResetSec: resetSec }),
      nowMs: (nowSec + 60) * 1000,
    });
    assert.equal(second.recorded, 0);
    assert.equal(second.skipped, 3);

    // Lower remaining percentage triggers immediate write for that pool
    const third = await usageManager.recordQuotaCycleObservation({
      accountEmail: 'beta@example.invalid',
      environmentKind: 'ssh',
      environmentId: 'ssh:dev-box',
      quota: buildLiveQuotaFixture({ nowSec: nowSec + 120, gemini5hFraction: 0.55, gemini5hResetSec: resetSec }),
      nowMs: (nowSec + 120) * 1000,
    });
    assert.equal(third.recorded, 1);
    assert.equal(third.skipped, 2);

    const rows = await usageManager.getQuotaCycleSnapshots({ accountEmail: 'beta@example.invalid', poolKey: 'gemini', windowKind: '5h' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].environment_kind, 'ssh');
    assert.equal(rows[0].environment_id, 'ssh:dev-box');
    assert.equal(rows[0].min_remaining_pct, 55);
    assert.equal(rows[0].observation_count, 2);

    // AccountsManager hook must NOT fire on identityOnly probe, and MUST fire on live quota probe
    const observed = [];
    const accountsManager = new AccountsManager(dir, {
      probeLiveOnce: async (_target, _fetch, opts) => ({
        email: 'gamma@example.invalid',
        name: 'Gamma',
        accountType: 'consumer',
        quota: opts?.identityOnly ? { models: [], quota_groups: [], last_updated: 0, is_forbidden: false, model_forwarding_rules: {}, source: 'live' } : quota1,
      }),
    });
    accountsManager.setOnLiveQuotaObserved(ev => observed.push(ev));

    await accountsManager.probeLiveLanguageServer(globalThis.fetch, { identityOnly: true });
    assert.equal(observed.length, 0, 'identityOnly probe must not emit quota cycle observation');

    await accountsManager.probeLiveLanguageServer(globalThis.fetch, { forceRefresh: true });
    assert.equal(observed.length, 1, 'live quota probe must emit quota cycle observation');
    assert.equal(observed[0].accountEmail, 'gamma@example.invalid');
    assert.equal(observed[0].environmentKind, 'local');
  } finally {
    await usageManager.shutdown(1000);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    rmSync(geminiDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('D25: validQuotaCycleSnapshotInput & recordQuotaCycleSnapshots reject contradictory pct and post-reset observations cleanly', async () => {
  const base = {
    snapshot_key: 'email:d25@example.invalid|claude|5h|200',
    account_id: 'acc_d25',
    account_email: 'd25@example.invalid',
    subscription_tier: 'PRO',
    environment_kind: 'local',
    environment_id: 'local',
    pool_key: 'claude',
    pool_display_name: 'Claude',
    is_standalone: false,
    included_subfamilies: [],
    excluded_subfamilies: [],
    window_kind: '5h',
    cycle_start_sec: 100,
    cycle_reset_sec: 200,
    cycle_bucket_sec: 200,
    remaining_pct: 50,
    used_pct: 50,
    observed_at: 150,
    source: 'live',
  };

  // Exact D25 reproduction: remaining=95, used=100, observed=300
  assert.equal(validQuotaCycleSnapshotInput({ ...base, observed_at: 300, remaining_pct: 95, used_pct: 100 }), false);
  // Contradictory pct alone
  assert.equal(validQuotaCycleSnapshotInput({ ...base, remaining_pct: 95, used_pct: 100 }), false);
  // Post-reset observation > reset + 60s
  assert.equal(validQuotaCycleSnapshotInput({ ...base, observed_at: 261 }), false);
  // Pre-start observation < start - 180s
  assert.equal(validQuotaCycleSnapshotInput({ ...base, cycle_start_sec: 500, cycle_reset_sec: 1000, cycle_bucket_sec: 1000, observed_at: 300 }), false);
  // Valid 4-decimal rounding & allowed clock tolerance
  assert.equal(validQuotaCycleSnapshotInput({ ...base, remaining_pct: 33.3333, used_pct: 66.6667, observed_at: 230 }), true);

  // Real SQLite write: mixed [valid, invalid] batch rejects atomically with 0 rows committed (no partial commit)
  const dir = mkdtempSync(join(tmpdir(), 'gb-d25-snap-'));
  const ledger = new UsageLedger(dir);
  try {
    await assert.rejects(
      () => ledger.recordQuotaCycleSnapshots([
        { ...base, snapshot_key: 'email:d25@example.invalid|gemini|5h|200', pool_key: 'gemini', observed_at: 180, remaining_pct: 50, used_pct: 50 },
        { ...base, observed_at: 300, remaining_pct: 95, used_pct: 100 },
      ]),
      /INVALID_QUOTA_CYCLE_SNAPSHOT/,
    );
    const loaded = await ledger.loadQuotaCycleSnapshots({ accountId: 'acc_d25' });
    assert.equal(loaded.length, 0, 'atomic rejection must not leave partial rows committed');
  } finally {
    await ledger.close(1000);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
