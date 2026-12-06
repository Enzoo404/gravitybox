import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { computeAnnualReport } from '../dist/annual-report.js';
import { UsageLedger } from '../dist/usage-ledger.js';
import { handleInsightsReadCommand } from '../dist/ipc/handlers/read-insights.js';
import { CONCURRENT_ASYNC_READ_COMMANDS } from '../dist/ipc/router.js';

function makeEvent(dateIso, overrides = {}) {
  return {
    timestamp: Math.floor(Date.parse(dateIso) / 1000),
    account_id: 'acc_1',
    account_email_lower: 'builder@example.invalid',
    env_kind: 'local',
    env_id: 'local',
    model: 'gemini-3-pro',
    thinking_effort: 'high',
    input_tokens: 15_000,
    output_tokens: 3_000,
    cached_tokens: 135_000,
    cache_write_tokens: 0,
    total_tokens: 153_000,
    streaming_duration_seconds: 30,
    ttft_seconds: 0.9,
    source_id: 'thread_1',
    db_file: 'thread_1.pb',
    usd: 0.32,
    priced: true,
    cache_saved_usd: 0.25,
    ...overrides,
  };
}

test('computeAnnualReport produces exactly 7 personal slides with zero quota_value slide and honest partial-year coverage', () => {
  const nowMs = Date.parse('2026-12-20T12:00:00Z');
  const events = [
    // Previous year event to verify year filtering & available_years discovery
    makeEvent('2025-11-15T10:00:00Z', { total_tokens: 50_000, source_id: 'old_thread' }),
    // 2026 events starting in April (partial year coverage)
    makeEvent('2026-04-12T02:15:00Z', { total_tokens: 200_000, usd: 0.6, cache_saved_usd: 0.5, source_id: 't1' }),
    makeEvent('2026-06-18T01:40:00Z', { total_tokens: 350_000, usd: 1.2, cache_saved_usd: 0.9, source_id: 't2', model: 'claude-sonnet-4-6' }),
    makeEvent('2026-11-28T12:00:00Z', { total_tokens: 500_000, usd: 1.8, cache_saved_usd: 1.4, source_id: 't2', model: 'claude-sonnet-4-6' }),
  ];

  const report = computeAnnualReport(events, { year: 2026, nowMs, locale: 'zh-Hans' });
  assert.equal(report.has_data, true);
  assert.equal(report.year, 2026);
  assert.equal(report.is_rolling_365, false);
  assert.deepEqual(report.available_years, [2026, 2025]);
  assert.equal(report.coverage.is_partial_year, true);
  assert.equal(report.coverage.start_date, '2026-04-12');
  assert.equal(report.coverage.end_date, '2026-11-28');
  assert.equal(report.totals.total_requests, 3);
  assert.equal(report.slides.length, 7);
  assert.deepEqual(
    report.slides.map(s => s.id),
    ['cover', 'compute_value', 'model_mix', 'cache_and_speed', 'coding_rhythm', 'session_depth', 'dev_profile'],
  );
  // Must NOT include official quota slide in annual report
  assert.equal(report.slides.some(s => String(s.id).includes('quota')), false);

  // Rolling 365 days includes 2025-11-15? No, > 365 days before 2026-12-20; should include 3 events in 2026
  const rolling = computeAnnualReport(events, { year: 'rolling_365', nowMs, locale: 'en' });
  assert.equal(rolling.is_rolling_365, true);
  assert.equal(rolling.period_label, 'Last 365 Days');
  assert.equal(rolling.totals.total_requests, 3);
});

test('UsageLedger.queryAnnualReport and IPC router handle insights_summary and annual_report concurrently', async () => {
  assert.equal(CONCURRENT_ASYNC_READ_COMMANDS.has('insights_summary'), true);
  assert.equal(CONCURRENT_ASYNC_READ_COMMANDS.has('annual_report'), true);

  const dir = mkdtempSync(join(tmpdir(), 'gb-annual-e2e-'));
  const ledger = new UsageLedger(dir);
  try {
    const ts = Math.floor(Date.parse('2026-10-10T10:00:00Z') / 1000);
    await ledger.save([
      {
        event_key: 'ann_1',
        source_id: 'conv_ann',
        model: 'gemini-3-pro',
        input_tokens: 12_000,
        output_tokens: 4_000,
        cached_tokens: 84_000,
        total_tokens: 100_000,
        timestamp_seconds: ts,
        account_id: 'acc_1',
        account_email: 'builder@example.invalid',
      },
    ], {
      billingPrices: {
        'gemini-3-pro': { model: 'gemini-3-pro', input: 2, output: 12, cached: 0.2 },
      },
    });

    const annual = await ledger.queryAnnualReport({ year: 2026, nowMs: Date.parse('2026-12-20T00:00:00Z'), locale: 'zh-Hans' });
    assert.equal(annual.has_data, true);
    assert.equal(annual.slides.length, 7);
    assert.equal(annual.totals.total_tokens, 100_000);

    // Verify IPC handler dispatches cleanly
    const replies = [];
    const fakeCtx = {
      getAccountSyncedAt: () => Date.now(),
      syncActiveAccountToUsageManager: async () => {},
      runBoundedRemoteSyncForDemand: async () => {},
      syncRemoteTargetStateAndMaybeTriggerSync: () => {},
      usageManager: {
        getInsightsSummary: async opts => ({ mocked: 'insights', ...opts }),
        getAnnualReport: async opts => ({ mocked: 'annual', ...opts }),
      },
    };
    const handled1 = await handleInsightsReadCommand('insights_summary', { range: '30d' }, v => replies.push(v), fakeCtx);
    const handled2 = await handleInsightsReadCommand('annual_report', { year: 2026 }, v => replies.push(v), fakeCtx);
    const handled3 = await handleInsightsReadCommand('unknown_cmd', {}, v => replies.push(v), fakeCtx);

    assert.equal(handled1, true);
    assert.equal(handled2, true);
    assert.equal(handled3, false);
    assert.equal(replies.length, 2);
    assert.equal(replies[0].ok, true);
    assert.equal(replies[0].report.range, '30d');
    assert.equal(replies[1].ok, true);
    assert.equal(replies[1].report.year, 2026);
  } finally {
    await ledger.close(1000);
    rmSync(dir, { recursive: true, force: true });
  }
});
