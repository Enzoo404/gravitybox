import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  INSIGHT_CARD_ORDER,
  computeEventCacheSavedUsd,
  computeInsightsReport,
  modelMatchesInsightQuotaPool,
} from '../dist/usage-insights.js';
import { UsageLedger } from '../dist/usage-ledger.js';
import { UsageStatsManager } from '../dist/usage.js';

function makeSample(overrides = {}) {
  return {
    timestamp: Math.floor(Date.UTC(2026, 11, 1, 14, 0, 0) / 1000),
    account_id: 'acc_1',
    account_email_lower: 'dev@example.invalid',
    env_kind: 'local',
    env_id: 'local',
    model: 'claude-sonnet-4-6',
    thinking_effort: 'high',
    input_tokens: 20_000,
    output_tokens: 4_000,
    cached_tokens: 180_000,
    cache_write_tokens: 0,
    total_tokens: 204_000,
    streaming_duration_seconds: 50,
    ttft_seconds: 1.2,
    source_id: 'session_a',
    db_file: 'session_a.pb',
    usd: 0.45,
    priced: true,
    cache_saved_usd: 0.486,
    ...overrides,
  };
}

function makeSnapshot(overrides = {}) {
  const start = Math.floor(Date.UTC(2026, 11, 1, 10, 0, 0) / 1000);
  const reset = start + 5 * 3600;
  return {
    snapshot_key: `email:dev@example.invalid|claude|5h|${reset}`,
    account_id: 'acc_1',
    account_email: 'dev@example.invalid',
    account_email_lower: 'dev@example.invalid',
    subscription_tier: 'PRO',
    environment_kind: 'local',
    environment_id: 'local',
    pool_key: 'claude',
    pool_display_name: 'Claude',
    is_standalone: false,
    included_subfamilies: [],
    excluded_subfamilies: [],
    window_kind: '5h',
    cycle_start_sec: start,
    cycle_reset_sec: reset,
    cycle_bucket_sec: reset,
    min_remaining_pct: 50,
    latest_remaining_pct: 50,
    max_used_pct: 50,
    first_observed_at: start + 1800,
    last_observed_at: start + 7200,
    peak_observed_at: start + 7200,
    observation_count: 3,
    source: 'live',
    ...overrides,
  };
}

test('computeEventCacheSavedUsd accounts for cache write premium conservatively', () => {
  // input $3/M, cached $0.3/M, cacheWrite $3.75/M
  const saved = computeEventCacheSavedUsd(1_000_000, 100_000, { input: 3, cached: 0.3, cacheWrite: 3.75 });
  // gross saved = 2.7, write premium = 0.075 -> 2.625
  assert.equal(Math.round(saved * 1000) / 1000, 2.625);
  assert.equal(computeEventCacheSavedUsd(0, 100_000, { input: 3, cached: 0.3, cacheWrite: 3.75 }), 0);
  assert.equal(computeEventCacheSavedUsd(1_000_000, 0, { input: 1, cached: 2 }), 0);
});

test('modelMatchesInsightQuotaPool isolates pools and respects subfamilies', () => {
  assert.equal(modelMatchesInsightQuotaPool('gemini', 'gemini-3-pro'), true);
  assert.equal(modelMatchesInsightQuotaPool('gemini', 'gemini-4-carbon', { excludedSubfamilies: ['carbon'] }), false);
  assert.equal(modelMatchesInsightQuotaPool('claude', 'claude-sonnet-4-6'), true);
  assert.equal(modelMatchesInsightQuotaPool('claude', 'gpt-5-codex'), true);
  assert.equal(modelMatchesInsightQuotaPool('claude', 'gemini-pro-orchestrator'), false);
  assert.equal(modelMatchesInsightQuotaPool('carbon', 'gemini-4-carbon'), true);
});

test('computeInsightsReport builds all 8 geek-styled cards with bilingual titles and strict quota value guardrails', () => {
  const nowMs = Date.UTC(2026, 11, 5, 16, 0, 0);
  const c1Start = Math.floor(Date.UTC(2026, 11, 1, 10, 0, 0) / 1000);
  const c1Peak = c1Start + 2 * 3600;
  const c1Reset = c1Start + 5 * 3600;

  const c2Start = Math.floor(Date.UTC(2026, 11, 3, 10, 0, 0) / 1000);
  const c2Peak = c2Start + 2 * 3600;
  const c2Reset = c2Start + 5 * 3600;

  const cLowStart = Math.floor(Date.UTC(2026, 11, 4, 10, 0, 0) / 1000);
  const cLowReset = cLowStart + 5 * 3600;

  const snapshots = [
    // Cycle 1: 50% used, $10 spent before peak -> implied full = $20. Event after peak must be excluded!
    makeSnapshot({
      snapshot_key: `email:dev@example.invalid|claude|5h|${c1Reset}`,
      cycle_start_sec: c1Start,
      cycle_reset_sec: c1Reset,
      cycle_bucket_sec: c1Reset,
      peak_observed_at: c1Peak,
      max_used_pct: 50,
      min_remaining_pct: 50,
      subscription_tier: 'PRO',
    }),
    // Cycle 2: 15% used (rough point 10%-20%), high cache 90%, $1.50 spent -> implied full = $10 (lower than avg -> high cache note!)
    makeSnapshot({
      snapshot_key: `email:dev@example.invalid|claude|5h|${c2Reset}`,
      cycle_start_sec: c2Start,
      cycle_reset_sec: c2Reset,
      cycle_bucket_sec: c2Reset,
      peak_observed_at: c2Peak,
      max_used_pct: 15,
      min_remaining_pct: 85,
      subscription_tier: 'PRO',
    }),
    // Cycle 3: 6% used (<10% threshold -> filtered out)
    makeSnapshot({
      snapshot_key: `email:dev@example.invalid|claude|5h|${cLowReset}`,
      cycle_start_sec: cLowStart,
      cycle_reset_sec: cLowReset,
      cycle_bucket_sec: cLowReset,
      peak_observed_at: cLowStart + 1800,
      max_used_pct: 6,
      min_remaining_pct: 94,
      subscription_tier: 'PRO',
    }),
  ];

  const events = [
    // Cycle 1 inside [start, peak]
    makeSample({ timestamp: c1Start + 3600, usd: 10, input_tokens: 100_000, cached_tokens: 20_000, total_tokens: 130_000, cache_saved_usd: 0.05, source_id: 's1' }),
    // Cycle 1 AFTER peak_observed_at -> must NOT inflate Cycle 1 implied full value
    makeSample({ timestamp: c1Peak + 1800, usd: 8, input_tokens: 80_000, cached_tokens: 20_000, total_tokens: 110_000, cache_saved_usd: 0.05, source_id: 's1' }),
    // Cycle 2 inside [start, peak] with 90% cache hit
    makeSample({ timestamp: c2Start + 3600, usd: 1.5, input_tokens: 10_000, cached_tokens: 90_000, total_tokens: 105_000, cache_saved_usd: 0.24, source_id: 's2' }),
    // Streak day 2026-12-02 & 2026-12-04 & 2026-12-05 (with SSH & Gemini)
    makeSample({ timestamp: Math.floor(Date.UTC(2026, 11, 2, 1, 35, 0) / 1000), model: 'gemini-3-pro', thinking_effort: 'medium', env_kind: 'ssh', env_id: 'ssh:prod', usd: 2.0, cache_saved_usd: 0.4, streaming_duration_seconds: 20, output_tokens: 3000, ttft_seconds: 0.8, source_id: 's3' }),
    makeSample({ timestamp: Math.floor(Date.UTC(2026, 11, 4, 15, 0, 0) / 1000), model: 'claude-sonnet-4-6', env_kind: 'ssh', env_id: 'ssh:prod', usd: 3.0, cache_saved_usd: 0.8, source_id: 's3' }),
    makeSample({ timestamp: Math.floor(Date.UTC(2026, 11, 5, 11, 0, 0) / 1000), model: 'claude-sonnet-4-6', env_kind: 'local', env_id: 'local', usd: 1.0, cache_saved_usd: 0.2, source_id: 's4' }),
  ];

  const zhReport = computeInsightsReport(events, snapshots, { range: '30d', nowMs, locale: 'zh-Hans' });
  assert.deepEqual(zhReport.card_order, INSIGHT_CARD_ORDER);
  assert.equal(zhReport.cards.quota_value.title, '额度价值');
  assert.equal(zhReport.cards.compute_value.title, '算力账单');
  assert.equal(zhReport.cards.model_mix.title, '模型偏好');
  assert.equal(zhReport.cards.cache_hit.title, '缓存效率');
  assert.equal(zhReport.cards.coding_rhythm.title, '编码节律');
  assert.equal(zhReport.cards.token_velocity.title, '生成速度');
  assert.equal(zhReport.cards.session_depth.title, '会话深度');
  assert.equal(zhReport.cards.dev_profile.title, '开发画像');

  const qv = zhReport.cards.quota_value.data;
  assert.equal(qv.status, 'ready');
  assert.equal(qv.filtered_low_sample_count, 1);
  assert.equal(qv.valid_cycle_count, 2);
  assert.equal(qv.series.length, 1);
  assert.equal(qv.series[0].points[0].implied_full_usd, 20, 'events after peak_observed_at must not be counted');
  assert.equal(qv.series[0].points[0].is_rough, false);
  assert.equal(qv.series[0].points[1].implied_full_usd, 10);
  assert.equal(qv.series[0].points[1].is_rough, true);
  assert.ok(
    zhReport.cards.quota_value.narrative.some(line => line.includes('缓存命中率')),
    'high-cache low-USD cycle must explain cache savings rather than quota cut'
  );

  assert.equal(zhReport.cards.coding_rhythm.data.longest_streak_days, 5);
  assert.equal(zhReport.cards.coding_rhythm.data.active_days, 5);
  assert.equal(zhReport.cards.session_depth.data.environment_share.has_ssh, true);
  assert.equal(zhReport.cards.session_depth.data.environment_share.ssh_host_count, 1);
  assert.equal(zhReport.cards.dev_profile.data.archetype_id, 'multi_host_engineer');

  const enReport = computeInsightsReport(events, snapshots, { range: '30d', nowMs, locale: 'en' });
  assert.equal(enReport.cards.quota_value.title, 'Quota Value');
  assert.equal(enReport.cards.dev_profile.title, 'Dev Profile');
  assert.equal(enReport.cards.dev_profile.data.archetype_title, 'Multi-Host Engineer');
});

test('UsageLedger.queryInsights works end-to-end on real SQLite keeping user_version=2 and zero file creation on empty dir', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gb-insights-e2e-'));
  const ledger = new UsageLedger(dir);
  try {
    // Empty dir read must return empty report without creating sqlite file
    const emptyReport = await ledger.queryInsights({ range: '90d', locale: 'zh-Hans' });
    assert.equal(emptyReport.meta.total_requests, 0);
    assert.equal(emptyReport.cards.quota_value.data.status, 'empty');
    assert.equal(existsSync(ledger.path), false, 'readonly insights query must not create empty sqlite file');

    const nowSec = Math.floor(Date.UTC(2026, 11, 5, 14, 0, 0) / 1000);
    await ledger.save([
      {
        event_key: 'ev_1',
        source_id: 'conv_1',
        model: 'claude-sonnet-4-6',
        thinking_effort: 'high',
        input_tokens: 10_000,
        output_tokens: 2_000,
        cached_tokens: 90_000,
        cache_write_tokens: 0,
        total_tokens: 102_000,
        timestamp_seconds: nowSec - 3600,
        streaming_duration_seconds: 25,
        ttft_seconds: 1.1,
        account_id: 'acc_1',
        account_email: 'dev@example.invalid',
        environment_kind: 'local',
        environment_id: 'local',
      },
    ], {
      billingPrices: {
        'claude-sonnet-4-6': { model: 'claude-sonnet-4-6', input: 3, output: 15, cached: 0.3 },
      },
    });

    await ledger.recordQuotaCycleSnapshots([
      {
        snapshot_key: `email:dev@example.invalid|claude|5h|${nowSec + 3600}`,
        account_id: 'acc_1',
        account_email: 'dev@example.invalid',
        subscription_tier: 'PRO',
        environment_kind: 'local',
        environment_id: 'local',
        pool_key: 'claude',
        pool_display_name: 'Claude',
        is_standalone: false,
        included_subfamilies: [],
        excluded_subfamilies: [],
        window_kind: '5h',
        cycle_start_sec: nowSec - 4 * 3600,
        cycle_reset_sec: nowSec + 3600,
        cycle_bucket_sec: nowSec + 3600,
        remaining_pct: 75,
        used_pct: 25,
        observed_at: nowSec,
        source: 'live',
      },
    ]);

    const report = await ledger.queryInsights({ range: '30d', nowMs: nowSec * 1000, locale: 'zh-Hans' });
    assert.equal(report.meta.total_requests, 1);
    assert.equal(report.meta.total_tokens, 102_000);
    assert.ok(report.meta.total_usd > 0);
    assert.ok(report.meta.total_cache_saved_usd > 0);
    assert.equal(report.cards.quota_value.data.status, 'collecting');
    assert.equal(report.cards.quota_value.data.valid_cycle_count, 1);
    assert.equal(report.cards.token_velocity.data.avg_tps, 80);

    const db = new DatabaseSync(ledger.path, { readOnly: true });
    try {
      assert.equal(Number(db.prepare('PRAGMA user_version').get()?.user_version), 2);
    } finally {
      db.close();
    }
  } finally {
    await ledger.close(1000);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('UsageStatsManager.getInsightsSummary resolves account filters cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gb-insights-mgr-'));
  const geminiDir = mkdtempSync(join(tmpdir(), 'gb-insights-gem-'));
  const manager = new UsageStatsManager({ stateDir: dir, geminiDir });
  try {
    const res = await manager.getInsightsSummary({ range: '90d', locale: 'en' });
    assert.equal(res.meta.range, '90d');
    assert.equal(res.meta.locale, 'en');
    assert.equal(res.card_order.length, 8);
  } finally {
    await manager.shutdown(1000);
    rmSync(dir, { recursive: true, force: true });
    rmSync(geminiDir, { recursive: true, force: true });
  }
});
