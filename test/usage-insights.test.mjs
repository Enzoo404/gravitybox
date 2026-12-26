import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  DEEP_THINKING_EFFORTS,
  INSIGHT_CARD_ORDER,
  LogTtftHistogram,
  allocateClosedCents,
  buildShortModelName,
  computeEventCacheMetrics,
  computeEventCacheSavedUsd,
  computeInsightsReport,
  modelMatchesInsightQuotaPool,
  resolveSessionKey,
} from '../dist/usage-insights.js';
import { UsageLedger } from '../dist/usage-ledger.js';
import { UsageStatsManager } from '../dist/usage.js';
import { computeAnnualReport } from '../dist/annual-report.js';
import {
  renderAnnualLongPosterSvg,
  renderAnnualSlidePosterSvg,
  renderAnnualSummaryPosterSvg,
  renderInsightCardPosterSvg,
} from '../dist/insights-poster.js';
import { readQuotaCycleSnapshotsForInsights } from '../dist/usage/worker-quota-reader.js';
import {
  V3_EVENTS_TABLE_SQL,
  V3_INDEXES_AND_TRIGGERS_SQL,
  V3_SECONDARY_TABLES_SQL,
} from '../dist/usage/ledger-schema-v3.js';

function localMs(year, month0, day, hour = 0, minute = 0, second = 0) {
  return new Date(year, month0, day, hour, minute, second, 0).getTime();
}

function makeSample(overrides = {}) {
  return {
    timestamp: Math.floor(localMs(2026, 11, 1, 14, 0, 0) / 1000),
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
  const start = Math.floor(localMs(2026, 11, 1, 10, 0, 0) / 1000);
  const reset = start + 5 * 3600;
  const maxUsed = typeof overrides.max_used_pct === 'number' ? overrides.max_used_pct : 50;
  const defaultRem = Math.round((100 - maxUsed) * 10000) / 10000;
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
    min_remaining_pct: defaultRem,
    latest_remaining_pct: defaultRem,
    max_used_pct: maxUsed,
    first_observed_at: start + 1800,
    last_observed_at: start + 7200,
    peak_observed_at: start + 7200,
    observation_count: 3,
    source: 'live',
    ...overrides,
  };
}

function localTs(year, month1, day, hour, minute = 0, second = 0) {
  return Math.floor(new Date(year, month1 - 1, day, hour, minute, second).getTime() / 1000);
}

test('computeEventCacheSavedUsd and computeEventCacheMetrics handle >200K context tiers and cold-start write premium', () => {
  // Standard tier: input $3/M, cached $0.3/M, cacheWrite $3.75/M
  const saved = computeEventCacheSavedUsd(1_000_000, 100_000, { input: 3, cached: 0.3, cacheWrite: 3.75 });
  // gross saved = 2.7, write premium = 0.075 -> 2.625
  assert.equal(Math.round(saved * 1000) / 1000, 2.625);
  assert.equal(computeEventCacheSavedUsd(0, 100_000, { input: 3, cached: 0.3, cacheWrite: 3.75 }), 0);
  assert.equal(computeEventCacheSavedUsd(1_000_000, 0, { input: 1, cached: 2 }), 0);

  // >200K context tier pricing (matching ApiPricing.contextTiers schema)
  const tieredPrice = {
    input: 2,
    output: 12,
    cached: 0.2,
    cacheWrite: 2.5,
    contextTiers: [
      { thresholdTokens: 200_000, input: 4, output: 18, cached: 0.4, cacheWrite: 5 },
    ],
  };
  const longCtx = computeEventCacheMetrics(100_000, 10_000, 200_000, 50_000, tieredPrice);
  // Prompt = 350_000 > 200_000 -> uses over-threshold rates: input=4, cached=0.4, cacheWrite=5, output=18
  // cacheReadSaved = 0.2M * (4 - 0.4) = 0.72
  // cacheWritePremium = 0.05M * (5 - 4) = 0.05
  assert.equal(Math.round(longCtx.cache_read_saved_usd * 1000) / 1000, 0.72);
  assert.equal(Math.round(longCtx.cache_write_premium_usd * 1000) / 1000, 0.05);
  assert.equal(Math.round(longCtx.cache_saved_usd * 1000) / 1000, 0.67);
  assert.equal(Math.round(longCtx.output_usd * 1000) / 1000, 0.18);
  assert.equal(Math.round(longCtx.input_usd * 1000) / 1000, 0.4);
  assert.equal(Math.round(longCtx.cache_read_usd * 1000) / 1000, 0.08);
  assert.equal(Math.round(longCtx.cache_write_usd * 1000) / 1000, 0.25);

  // Cold-start event with only cache_write preserves raw write premium without clamping away bucket identity
  const coldStart = computeEventCacheMetrics(10_000, 1_000, 0, 100_000, { input: 3, output: 15, cached: 0.3, cacheWrite: 3.75 });
  assert.equal(coldStart.cache_read_saved_usd, 0);
  assert.equal(Math.round(coldStart.cache_write_premium_usd * 10000) / 10000, 0.075);
  assert.equal(coldStart.cache_saved_usd, 0);
});

test('modelMatchesInsightQuotaPool isolates pools and respects subfamilies', () => {
  assert.equal(modelMatchesInsightQuotaPool('gemini', 'gemini-3-pro'), true);
  assert.equal(modelMatchesInsightQuotaPool('gemini', 'gemini-4-carbon', { excludedSubfamilies: ['carbon'] }), false);
  assert.equal(modelMatchesInsightQuotaPool('claude', 'claude-sonnet-4-6'), true);
  assert.equal(modelMatchesInsightQuotaPool('claude', 'gpt-5-codex'), true);
  assert.equal(modelMatchesInsightQuotaPool('claude', 'gemini-pro-orchestrator'), false);
  assert.equal(modelMatchesInsightQuotaPool('carbon', 'gemini-4-carbon'), true);
});

test('computeInsightsReport builds all 8 upgraded cards, card_groups, bilingual copy, strict quota guardrails, and Zero-PII payload', () => {
  const nowMs = localMs(2026, 11, 5, 16, 0, 0);
  const c1Start = Math.floor(localMs(2026, 11, 1, 10, 0, 0) / 1000);
  const c1Peak = c1Start + 2 * 3600;
  const c1Reset = c1Start + 5 * 3600;

  const c2Start = Math.floor(localMs(2026, 11, 3, 10, 0, 0) / 1000);
  const c2Peak = c2Start + 2 * 3600;
  const c2Reset = c2Start + 5 * 3600;

  const cLowStart = Math.floor(localMs(2026, 11, 4, 10, 0, 0) / 1000);
  const cLowReset = cLowStart + 5 * 3600;

  const secretEmail = 'secret-founder@example.invalid';
  const secretHost = 'ssh:prod-bastion-secret.internal';

  const snapshots = [
    // Cycle 1: 50% used, $10 spent before peak -> implied full = $20. Event after peak must be excluded!
    makeSnapshot({
      snapshot_key: `email:${secretEmail}|claude|5h|${c1Reset}`,
      account_email: secretEmail,
      account_email_lower: secretEmail,
      cycle_start_sec: c1Start,
      cycle_reset_sec: c1Reset,
      cycle_bucket_sec: c1Reset,
      peak_observed_at: c1Peak,
      max_used_pct: 50,
      min_remaining_pct: 50,
      subscription_tier: 'PRO',
    }),
    // Cycle 2: 15% used (rough point <35%), high cache 90%, $1.50 spent -> implied full = $10 (lower than avg -> high cache note!)
    makeSnapshot({
      snapshot_key: `email:${secretEmail}|claude|5h|${c2Reset}`,
      account_email: secretEmail,
      account_email_lower: secretEmail,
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
      snapshot_key: `email:${secretEmail}|claude|5h|${cLowReset}`,
      account_email: secretEmail,
      account_email_lower: secretEmail,
      cycle_start_sec: cLowStart,
      cycle_reset_sec: cLowReset,
      cycle_bucket_sec: cLowReset,
      peak_observed_at: cLowStart + 1800,
      max_used_pct: 6,
      min_remaining_pct: 94,
      subscription_tier: 'PRO',
    }),
  ];

  // 16 requests across 5 consecutive days (Dec 1..5) with strong SSH remote share (>= 15 req & >= 3 days -> ready!)
  const events = [
    makeSample({ account_email_lower: secretEmail, timestamp: c1Start + 3600, usd: 10, input_tokens: 100_000, cached_tokens: 20_000, total_tokens: 130_000, cache_saved_usd: 0.05, source_id: 's1' }),
    // Cycle 1 AFTER peak_observed_at -> must NOT inflate Cycle 1 implied full value
    makeSample({ account_email_lower: secretEmail, timestamp: c1Peak + 1800, usd: 8, input_tokens: 80_000, cached_tokens: 20_000, total_tokens: 110_000, cache_saved_usd: 0.05, source_id: 's1' }),
    // Cycle 2 inside [start, peak] with 90% cache hit
    makeSample({ account_email_lower: secretEmail, timestamp: c2Start + 3600, usd: 1.5, input_tokens: 10_000, cached_tokens: 90_000, total_tokens: 105_000, cache_saved_usd: 0.24, source_id: 's2' }),
    // Dec 2 & Dec 4 SSH heavy activity across 2 distinct hosts
    ...Array.from({ length: 6 }, (_, i) =>
      makeSample({
        account_email_lower: secretEmail,
        timestamp: Math.floor(localMs(2026, 11, 2, 10 + i, 15, 0) / 1000),
        model: 'gemini-3-pro',
        thinking_effort: 'medium',
        env_kind: 'ssh',
        env_id: secretHost,
        usd: 1.0,
        input_tokens: 40_000,
        cached_tokens: 120_000,
        total_tokens: 164_000,
        cache_saved_usd: 0.3,
        streaming_duration_seconds: 20,
        output_tokens: 3_000,
        ttft_seconds: 0.8,
        source_id: `ssh_s_${i % 2}`,
      }),
    ),
    ...Array.from({ length: 6 }, (_, i) =>
      makeSample({
        account_email_lower: secretEmail,
        timestamp: Math.floor(localMs(2026, 11, 4, 11 + i, 0, 0) / 1000),
        model: 'claude-sonnet-4-6',
        thinking_effort: 'medium',
        env_kind: 'ssh',
        env_id: 'ssh:gpu-worker-2',
        usd: 1.2,
        input_tokens: 50_000,
        cached_tokens: 100_000,
        total_tokens: 154_000,
        cache_saved_usd: 0.35,
        source_id: `ssh_s2_${i % 2}`,
      }),
    ),
    makeSample({ account_email_lower: secretEmail, timestamp: Math.floor(localMs(2026, 11, 5, 11, 0, 0) / 1000), model: 'claude-sonnet-4-6', env_kind: 'local', env_id: 'local', usd: 1.0, cache_saved_usd: 0.2, source_id: 's4' }),
  ];

  const zhReport = computeInsightsReport(events, snapshots, { range: '30d', nowMs, locale: 'zh-Hans' });
  assert.equal(zhReport.schema_version, 2);
  assert.deepEqual(zhReport.card_order, INSIGHT_CARD_ORDER);
  assert.equal(zhReport.card_groups.length, 3);
  assert.deepEqual(zhReport.card_groups.map(g => g.id), ['spotlight', 'efficiency_value', 'rhythm_experience']);
  assert.deepEqual(zhReport.card_groups[0].cards.map(c => c.id), ['dev_profile', 'model_mix']);
  assert.deepEqual(zhReport.card_groups[1].cards.map(c => c.id), ['compute_value', 'cache_hit']);
  assert.deepEqual(zhReport.card_groups[2].cards.map(c => c.id), ['coding_rhythm', 'session_depth', 'token_velocity', 'quota_value']);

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
  assert.equal(qv.series_summaries.length, 1);
  assert.equal(qv.series[0].points[0].implied_full_usd, 20, 'events after peak_observed_at must not be counted');
  assert.equal(qv.series[0].points[0].is_rough, false);
  assert.equal(qv.series[0].points[1].implied_full_usd, 10);
  assert.equal(qv.series[0].points[1].is_rough, true);
  // P0 Zero-PII: snapshot_key MUST be anonymized 16-hex hash with NO email
  for (const pt of qv.series[0].points) {
    assert.match(pt.snapshot_key, /^[a-f0-9]{16}$/);
    assert.equal(pt.snapshot_key.includes('@'), false);
  }
  assert.ok(
    zhReport.cards.quota_value.narrative.some(line => line.includes('缓存命中率')),
    'high-cache low-USD cycle must explain cache savings rather than quota cut'
  );

  // Full Zero-PII JSON assertion across all 8 cards (excluding explicit filter dropdown lists)
  const cardsJson = JSON.stringify(zhReport.cards);
  assert.equal(cardsJson.includes(secretEmail), false, 'cards JSON must never contain user email');
  assert.equal(cardsJson.includes(secretHost), false, 'cards JSON must never contain SSH hostname');
  assert.doesNotMatch(cardsJson, /\b4:5\b/, 'deprecated 4:5 poster copy must be purged');
  assert.equal(cardsJson.includes('海报预览'), false, 'deprecated poster preview copy must be purged');

  assert.equal(zhReport.cards.coding_rhythm.data.longest_streak_days, 5);
  assert.equal(zhReport.cards.coding_rhythm.data.active_days, 5);
  assert.equal(zhReport.cards.session_depth.data.environment_share.has_ssh, true);
  assert.equal(zhReport.cards.session_depth.data.environment_share.ssh_host_count, 2);
  assert.equal(zhReport.cards.dev_profile.data.status, 'ready');
  assert.equal(zhReport.cards.dev_profile.data.archetype_id, 'multi_host_engineer');
  for (const id of INSIGHT_CARD_ORDER) {
    const c = zhReport.cards[id];
    assert.ok(typeof c.badge === 'string' && c.badge.length > 0, `${id} must expose semantic badge`);
    assert.ok(Array.isArray(c.metrics) && c.metrics.length === 3, `${id} must expose 3 structured metrics`);
    assert.ok(Array.isArray(c.insights) && c.insights.length >= 1 && c.insights.length <= 2, `${id} must expose 1-2 dense takeaways`);
  }

  const enReport = computeInsightsReport(events, snapshots, { range: '30d', nowMs, locale: 'en' });
  assert.equal(enReport.cards.quota_value.title, 'Quota Value');
  assert.equal(enReport.cards.dev_profile.title, 'Dev Profile');
  assert.equal(enReport.cards.dev_profile.data.archetype_title, 'Multi-Host Voyager');
});

test('dev_profile: calibrating guardrail (<15 calls or <3 days), normalized archetype scoring, midnight calendar covered_days, and orthogonal 5 axes', () => {
  // 1) Cross-midnight 2 consecutive calendar days (Dec 1 23:30 and Dec 2 00:30 = only 1h apart) -> covered_days MUST be 2 (never 1!)
  const crossMidnight = [
    makeSample({ timestamp: localTs(2026, 12, 1, 23, 30), source_id: 's1' }),
    makeSample({ timestamp: localTs(2026, 12, 2, 0, 30), source_id: 's2' }),
  ];
  const smallRep = computeInsightsReport(crossMidnight, [], { range: '30d', nowMs: localTs(2026, 12, 3, 12, 0) * 1000, locale: 'zh-Hans' });
  assert.equal(smallRep.meta.active_days, 2);
  assert.equal(smallRep.meta.covered_days, 2, 'calendar-day covered_days must never be smaller than active_days');
  assert.equal(smallRep.cards.dev_profile.data.status, 'calibrating');
  assert.equal(smallRep.cards.dev_profile.data.archetype_id, 'calibrating');
  assert.ok(smallRep.cards.dev_profile.data.match_reasons.length >= 1);

  // 2) High cache (88% & >$20) + strong xhigh/max deep thinking (90%) -> MUST win deep_reasoner, NOT get swallowed by cache_architect!
  const deepReasonerEvents = [];
  for (let d = 1; d <= 6; d++) {
    for (let k = 0; k < 4; k++) {
      deepReasonerEvents.push(makeSample({
        timestamp: localTs(2026, 12, d, 10 + k, 0),
        model: k % 2 === 0 ? 'claude-opus-4-6-thinking' : 'claude-sonnet-4-6',
        thinking_effort: k % 2 === 0 ? 'max' : 'xhigh',
        input_tokens: 15_000,
        cached_tokens: 185_000,
        output_tokens: 4_000,
        total_tokens: 204_000,
        usd: 2.0,
        cache_saved_usd: 2.5,
        source_id: `dr_${d}_${k}`,
      }));
    }
  }
  const drRep = computeInsightsReport(deepReasonerEvents, [], { range: '30d', nowMs: localTs(2026, 12, 7, 12, 0) * 1000, locale: 'zh-Hans' });
  assert.deepEqual([...DEEP_THINKING_EFFORTS], ['high', 'xhigh', 'max']);
  assert.equal(drRep.cards.dev_profile.data.status, 'ready');
  assert.equal(drRep.cards.dev_profile.data.archetype_id, 'deep_reasoner', 'high-cache deep thinker must not be swallowed by cache_architect');
  assert.equal(drRep.cards.model_mix.data.deep_thinking_share_pct, 100);
  // Must stack high_cache modifier badge alongside primary archetype
  assert.ok(drRep.cards.dev_profile.data.modifiers.some(m => m.id === 'high_cache'));
  assert.equal(drRep.cards.dev_profile.data.dimensions.length, 5);
  assert.deepEqual(
    drRep.cards.dev_profile.data.dimensions.map(d => d.id),
    ['cache_reuse', 'deep_thinking', 'session_depth', 'model_agility', 'cadence_stability'],
  );
  // Every radar axis score is strictly bounded [0, 100]
  for (const dim of drRep.cards.dev_profile.data.dimensions) {
    assert.ok(dim.score_pct >= 0 && dim.score_pct <= 100, `axis ${dim.id} out of range: ${dim.score_pct}`);
    assert.ok(dim.axis_short_label.length <= 16);
  }
});

test('model_mix: max effort, untagged honesty, session handoffs, primary_shift, 0-token bucket guard, and non-colliding short_name', () => {
  assert.notEqual(buildShortModelName('Gemini 3 Pro'), buildShortModelName('Gemini 3 Flash'));
  assert.equal(buildShortModelName('Gemini 3 Pro (High)'), '3 Pro');
  assert.equal(buildShortModelName('Gemini 3 Flash'), '3 Flash');
  assert.equal(buildShortModelName('Gemini 4 Hydrogen'), 'Hydrogen');
  assert.equal(buildShortModelName('Gemini 4 Hydrogen (XHigh)'), 'Hydrogen');
  assert.equal(buildShortModelName('Gemini 4 Neon'), 'Neon');
  assert.equal(buildShortModelName('gemini-4-argon'), 'Argon');
  assert.equal(buildShortModelName('Claude Opus 4.6'), 'Opus 4.6');
  assert.equal(buildShortModelName('Claude 3.7 Sonnet'), '3.7 Sonnet');

  // Untagged thinking effort -> deep_thinking_share_pct MUST be null (never fake 100% standard!)
  const untagged = [
    makeSample({ timestamp: localTs(2026, 11, 1, 10, 0), model: 'gemini-3-pro', thinking_effort: '', source_id: 'u1' }),
    makeSample({ timestamp: localTs(2026, 11, 2, 10, 0), model: 'gemini-3-flash', thinking_effort: undefined, source_id: 'u2' }),
  ];
  const untaggedRep = computeInsightsReport(untagged, [], { range: '30d', nowMs: localTs(2026, 11, 5, 12, 0) * 1000, locale: 'en' });
  assert.equal(untaggedRep.cards.model_mix.data.deep_thinking_share_pct, null);
  assert.equal(untaggedRep.cards.model_mix.data.tagged_effort_request_pct, 0);

  // Handoff pairs + primary shift across days + 0-token bucket must NOT become 100% __other__
  const shiftEvents = [
    // Early days: Gemini 3 Pro leads
    makeSample({ timestamp: localTs(2026, 11, 1, 10, 0), model: 'gemini-3-pro', thinking_effort: 'low', total_tokens: 300_000, trajectory_id: 'traj_1' }),
    makeSample({ timestamp: localTs(2026, 11, 1, 10, 5), model: 'claude-opus-4-6-thinking', thinking_effort: 'max', total_tokens: 100_000, trajectory_id: 'traj_1' }),
    makeSample({ timestamp: localTs(2026, 11, 2, 10, 0), model: 'gemini-3-pro', thinking_effort: 'medium', total_tokens: 300_000, trajectory_id: 'traj_2' }),
    makeSample({ timestamp: localTs(2026, 11, 2, 10, 5), model: 'claude-opus-4-6-thinking', thinking_effort: 'max', total_tokens: 100_000, trajectory_id: 'traj_2' }),
    // 0-token bucket in its own week (Nov 18) -> must NOT become 100% __other__
    makeSample({ timestamp: localTs(2026, 11, 18, 10, 0), model: 'gemini-3-pro', thinking_effort: 'low', input_tokens: 0, output_tokens: 0, cached_tokens: 0, total_tokens: 0, trajectory_id: 'traj_zero' }),
    // Later days: Claude Opus 4.6 takes over
    makeSample({ timestamp: localTs(2026, 11, 10, 10, 0), model: 'claude-opus-4-6-thinking', thinking_effort: 'max', total_tokens: 600_000, trajectory_id: 'traj_3' }),
    makeSample({ timestamp: localTs(2026, 11, 11, 10, 0), model: 'claude-opus-4-6-thinking', thinking_effort: 'xhigh', total_tokens: 600_000, trajectory_id: 'traj_4' }),
  ];
  const rep = computeInsightsReport(shiftEvents, [], { range: '30d', nowMs: localTs(2026, 11, 20, 12, 0) * 1000, locale: 'zh-Hans' });
  const mm = rep.cards.model_mix.data;
  assert.ok(mm.effort_breakdown.some(e => e.effort === 'max' && e.requests === 3), 'max thinking effort must be tracked');
  assert.ok(mm.handoff_pairs.length >= 1);
  assert.equal(mm.handoff_pairs[0].from_model, 'gemini-3-pro');
  assert.equal(mm.handoff_pairs[0].to_model, 'claude-opus-4-6');
  assert.equal(mm.handoff_pairs[0].count, 2);
  assert.ok(mm.multi_model_session_pct > 0);
  assert.ok(mm.primary_shift !== null, 'primary model shift must be detected');
  assert.equal(mm.primary_shift.from_model, 'gemini-3-pro');
  assert.equal(mm.primary_shift.to_model, 'claude-opus-4-6');
  // 0-token week bucket must mark is_empty and have 0% __other__, never 100%
  const zeroBucket = mm.trend_buckets.find(b => b.total_tokens === 0);
  assert.ok(zeroBucket, 'expected a 0-token week bucket');
  assert.equal(zeroBucket.is_empty, true);
  assert.equal(zeroBucket.shares.__other__ ?? 0, 0, '0-token bucket must never inflate __other__ to 100%');
});

test('compute_value and cache_hit: unpriced guard, 4-part cost_breakdown, reuseMultiplier bounds, >=5 model gate, and prompt_size_buckets', () => {
  // 1) Completely unpriced models must NOT fabricate $0.00
  const unpricedEvents = [
    makeSample({ timestamp: localTs(2026, 11, 1, 10, 0), model: 'custom-unpriced-v1', usd: 0, priced: false, cache_saved_usd: 0, total_tokens: 50_000 }),
    makeSample({ timestamp: localTs(2026, 11, 2, 10, 0), model: 'custom-unpriced-v1', usd: 0, priced: false, cache_saved_usd: 0, total_tokens: 50_000 }),
  ];
  const unpricedRep = computeInsightsReport(unpricedEvents, [], { range: '30d', nowMs: localTs(2026, 11, 5, 12, 0) * 1000, locale: 'en' });
  assert.equal(unpricedRep.cards.compute_value.data.pricing_coverage, 'unpriced');
  assert.equal(unpricedRep.cards.compute_value.data.priced_token_pct, 0);
  assert.equal(unpricedRep.cards.compute_value.headline_value, 'Unpriced');
  assert.notEqual(unpricedRep.cards.compute_value.headline_value, '$0.00');

  // 2) Financial identity + 4-part cost_breakdown + cache_hit model sample gate (>=5) + prompt_size_buckets + zero-prompt exclusion
  const events = [
    // 1 single call on flash with 100% cache hit -> MUST NOT win best_model over >=5 call model!
    makeSample({
      timestamp: localTs(2026, 11, 1, 9, 0),
      model: 'gemini-3-flash',
      input_tokens: 0,
      cached_tokens: 100_000,
      cache_write_tokens: 0,
      output_tokens: 1_000,
      total_tokens: 101_000,
      usd: 0.05,
      cache_read_saved_usd: 0.1,
      cache_write_premium_usd: 0,
      cache_saved_usd: 0.1,
      output_usd: 0.01,
      input_usd: 0,
      cache_read_usd: 0.04,
      cache_write_usd: 0,
    }),
    // 0-prompt event -> excluded from high_hit_request_pct denominator!
    makeSample({
      timestamp: localTs(2026, 11, 1, 9, 5),
      model: 'claude-sonnet-4-6',
      input_tokens: 0,
      cached_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: 1_000,
      total_tokens: 1_000,
      usd: 0.015,
      cache_saved_usd: 0,
      cache_read_saved_usd: 0,
      cache_write_premium_usd: 0,
      output_usd: 0.015,
      input_usd: 0,
      cache_read_usd: 0,
      cache_write_usd: 0,
    }),
    // 5 calls on Claude Sonnet with 80% cache hit & cache_write across prompt size buckets
    ...[10_000, 50_000, 120_000, 220_000, 250_000].map((promptTot, i) => {
      const cached = Math.round(promptTot * 0.8);
      const cacheWrite = Math.round(promptTot * 0.1);
      const uncached = promptTot - cached - cacheWrite;
      return makeSample({
        timestamp: localTs(2026, 11, 1 + i, 12, 0),
        model: 'claude-sonnet-4-6',
        input_tokens: uncached,
        cached_tokens: cached,
        cache_write_tokens: cacheWrite,
        output_tokens: 2_000,
        total_tokens: promptTot + 2_000,
        usd: 0.5,
        cache_read_saved_usd: 0.8,
        cache_write_premium_usd: 0.05,
        cache_saved_usd: 0.75,
        output_usd: 0.15,
        input_usd: 0.1,
        cache_read_usd: 0.15,
        cache_write_usd: 0.1,
      });
    }),
  ];
  const rep = computeInsightsReport(events, [], { range: '30d', nowMs: localTs(2026, 11, 10, 12, 0) * 1000, locale: 'zh-Hans' });
  const cv = rep.cards.compute_value.data;
  // Financial identity: total_usd + total_cache_saved_usd == total_gross_usd
  assert.ok(Math.abs((cv.total_usd + cv.total_cache_saved_usd) - cv.total_gross_usd) < 0.02);
  assert.ok(cv.cost_breakdown.output_usd > 0);
  assert.ok(cv.cost_breakdown.input_usd > 0);
  assert.ok(cv.cost_breakdown.cache_read_usd > 0);
  assert.ok(cv.cost_breakdown.cache_write_usd > 0);

  const ch = rep.cards.cache_hit.data;
  const topCacheMetric = rep.cards.cache_hit.metrics.find(m => m.id === 'top_cache_model');
  assert.ok(topCacheMetric && topCacheMetric.detail.includes('Sonnet'), '1-call flash model must not beat >=5 call claude model');
  assert.equal(ch.by_model.find(m => m.model === 'gemini-3-flash')?.low_sample, true);
  assert.equal(ch.by_model.find(m => m.model === 'claude-sonnet-4-6')?.low_sample, false);
  assert.equal(ch.high_hit_request_pct, 100, 'zero-prompt event must be excluded from high_hit_request_pct denominator');
  assert.ok(ch.cache_write_reuse_ratio !== null && ch.cache_write_reuse_ratio > 0);
  assert.equal(ch.prompt_size_buckets.length, 4);
  assert.ok(ch.prompt_size_buckets.every(b => b.requests >= 1 && typeof b.hit_rate_pct === 'number' && b.hit_rate_pct > 0));
  assert.ok(typeof rep.cards.cache_hit.sub_takeaways?.prompt_size === 'string' && rep.cards.cache_hit.sub_takeaways.prompt_size.length > 0);
  assert.ok(typeof rep.cards.cache_hit.sub_takeaways?.model_compare === 'string' && rep.cards.cache_hit.sub_takeaways.model_compare.length > 0);

  // Monotonic reuseMultiplier / context_leverage check at 0% and 100%
  const zeroHitRep = computeInsightsReport([
    makeSample({ input_tokens: 50_000, cached_tokens: 0, cache_write_tokens: 0, total_tokens: 52_000 }),
  ], [], { range: '30d', nowMs: localTs(2026, 12, 5, 12, 0) * 1000 });
  assert.equal(zeroHitRep.cards.cache_hit.data.context_leverage, null);

  const fullHitRep = computeInsightsReport([
    makeSample({ input_tokens: 0, cached_tokens: 50_000, cache_write_tokens: 0, total_tokens: 52_000 }),
  ], [], { range: '30d', nowMs: localTs(2026, 12, 5, 12, 0) * 1000 });
  assert.equal(fullHitRep.cards.cache_hit.data.context_leverage, 50, '100% cache hit must cap monotonically at 50x (never 99x cliff or Infinity)');
});

test('quota_value: all-account isolation, collecting per-pool max (never 3/2), partial_pricing exclusion, and series_summaries', () => {
  const nowMs = localMs(2026, 11, 10, 12, 0, 0);
  const t1 = Math.floor(localMs(2026, 11, 1, 10, 0, 0) / 1000);
  const t2 = Math.floor(localMs(2026, 11, 3, 10, 0, 0) / 1000);
  const t3 = Math.floor(localMs(2026, 11, 5, 10, 0, 0) / 1000);

  // 1) 3 pools × 1 valid cycle each -> maxSinglePoolValidCount MUST be 1 (NEVER 3/2!)
  const onePerPoolSnapshots = [
    makeSnapshot({ snapshot_key: 'k1', pool_key: 'claude', pool_display_name: 'Claude', cycle_start_sec: t1, cycle_reset_sec: t1 + 18000, cycle_bucket_sec: t1 + 18000, peak_observed_at: t1 + 7200, max_used_pct: 40 }),
    makeSnapshot({ snapshot_key: 'k2', pool_key: 'gemini', pool_display_name: 'Gemini', cycle_start_sec: t1, cycle_reset_sec: t1 + 18000, cycle_bucket_sec: t1 + 18000, peak_observed_at: t1 + 7200, max_used_pct: 40 }),
    makeSnapshot({ snapshot_key: 'k3', pool_key: 'carbon', pool_display_name: 'Carbon', is_standalone: true, cycle_start_sec: t1, cycle_reset_sec: t1 + 18000, cycle_bucket_sec: t1 + 18000, peak_observed_at: t1 + 7200, max_used_pct: 40 }),
  ];
  const onePerPoolEvents = [
    makeSample({ timestamp: t1 + 3600, model: 'claude-sonnet-4-6', usd: 8 }),
    makeSample({ timestamp: t1 + 3700, model: 'gemini-3-pro', usd: 4 }),
    makeSample({ timestamp: t1 + 3800, model: 'gemini-4-carbon', usd: 6 }),
  ];
  const collectingRep = computeInsightsReport(onePerPoolEvents, onePerPoolSnapshots, { range: '30d', nowMs, locale: 'zh-Hans' });
  const qvCol = collectingRep.cards.quota_value.data;
  assert.equal(qvCol.status, 'collecting');
  assert.equal(qvCol.valid_cycle_count, 1, 'collecting progress must use max single-pool cycles (1/2), never cross-pool sum (3/2)');
  assert.equal(qvCol.total_valid_cycle_count, 3);
  assert.ok(qvCol.preview_point !== null, '1/2 collecting should provide first-cycle preview');

  // 2) Multi-account under filter 'all' -> MUST isolate and never mix avg across accounts
  const multiAccSnaps = [
    makeSnapshot({ snapshot_key: 'a1_c1', account_id: 'acc_a', account_email: 'a@example.invalid', account_email_lower: 'a@example.invalid', cycle_start_sec: t1, cycle_reset_sec: t1 + 18000, cycle_bucket_sec: t1 + 18000, peak_observed_at: t1 + 7200, max_used_pct: 50 }),
    makeSnapshot({ snapshot_key: 'a1_c2', account_id: 'acc_a', account_email: 'a@example.invalid', account_email_lower: 'a@example.invalid', cycle_start_sec: t2, cycle_reset_sec: t2 + 18000, cycle_bucket_sec: t2 + 18000, peak_observed_at: t2 + 7200, max_used_pct: 50 }),
    makeSnapshot({ snapshot_key: 'a2_c1', account_id: 'acc_b', account_email: 'b@example.invalid', account_email_lower: 'b@example.invalid', subscription_tier: 'ULTRA', cycle_start_sec: t1, cycle_reset_sec: t1 + 18000, cycle_bucket_sec: t1 + 18000, peak_observed_at: t1 + 7200, max_used_pct: 50 }),
    makeSnapshot({ snapshot_key: 'a2_c2', account_id: 'acc_b', account_email: 'b@example.invalid', account_email_lower: 'b@example.invalid', subscription_tier: 'ULTRA', cycle_start_sec: t2, cycle_reset_sec: t2 + 18000, cycle_bucket_sec: t2 + 18000, peak_observed_at: t2 + 7200, max_used_pct: 50 }),
  ];
  const multiAccEvents = [
    makeSample({ account_id: 'acc_a', account_email_lower: 'a@example.invalid', timestamp: t1 + 3600, usd: 10 }),
    makeSample({ account_id: 'acc_a', account_email_lower: 'a@example.invalid', timestamp: t2 + 3600, usd: 10 }),
    makeSample({ account_id: 'acc_b', account_email_lower: 'b@example.invalid', timestamp: t1 + 3600, usd: 50 }),
    makeSample({ account_id: 'acc_b', account_email_lower: 'b@example.invalid', timestamp: t2 + 3600, usd: 50 }),
  ];
  const allAccRep = computeInsightsReport(multiAccEvents, multiAccSnaps, { range: '30d', nowMs, locale: 'zh-Hans' });
  assert.equal(allAccRep.cards.quota_value.data.multi_account_isolated, true);
  assert.equal(allAccRep.cards.quota_value.data.observed_account_count, 2);
  // Isolated to one primary account's cycles (avg must be 20 or 100, NEVER mixed 60!)
  assert.equal(allAccRep.cards.quota_value.data.series.length, 1);
  assert.ok(
    allAccRep.cards.quota_value.data.series[0].avg_implied_full_usd === 20 ||
      allAccRep.cards.quota_value.data.series[0].avg_implied_full_usd === 100,
    'all-account view must isolate to a single account rather than mixing PRO ($20) and ULTRA ($100) into $60',
  );

  // 2b) Under 'all' view, preferredQuotaAccountId (currently signed-in account) MUST win even if another account has more cycles
  const extraUltraSnap = makeSnapshot({
    snapshot_key: 'a2_c3',
    account_id: 'acc_b',
    account_email: 'b@example.invalid',
    account_email_lower: 'b@example.invalid',
    subscription_tier: 'ULTRA',
    cycle_start_sec: t3,
    cycle_reset_sec: t3 + 18000,
    cycle_bucket_sec: t3 + 18000,
    peak_observed_at: t3 + 7200,
    max_used_pct: 50,
  });
  const extraUltraEvent = makeSample({ account_id: 'acc_b', account_email_lower: 'b@example.invalid', timestamp: t3 + 3600, usd: 50 });
  const prefActiveRep = computeInsightsReport(
    [...multiAccEvents, extraUltraEvent],
    [...multiAccSnaps, extraUltraSnap],
    {
      range: '30d',
      nowMs,
      locale: 'zh-Hans',
      preferredQuotaAccountId: 'acc_a',
      preferredQuotaAccountEmail: 'a@example.invalid',
    },
  );
  assert.equal(prefActiveRep.cards.quota_value.data.multi_account_isolated, true);
  assert.equal(prefActiveRep.cards.quota_value.data.series.length, 1);
  assert.equal(
    prefActiveRep.cards.quota_value.data.series[0].avg_implied_full_usd,
    20,
    'preferred currently signed-in PRO account ($20) must be selected over historical ULTRA account ($100) with more cycles',
  );
  assert.equal(
    JSON.stringify(prefActiveRep.cards).includes('a@example.invalid'),
    false,
    'preferredQuotaAccountEmail must never leak into public cards payload',
  );

  // 2c) When preferred signed-in account has NO snapshots in window, fall back cleanly to the most active single account (ULTRA $100)
  const prefFallbackRep = computeInsightsReport(
    [...multiAccEvents, extraUltraEvent],
    [...multiAccSnaps, extraUltraSnap],
    {
      range: '30d',
      nowMs,
      locale: 'zh-Hans',
      preferredQuotaAccountId: 'acc_new_empty',
      preferredQuotaAccountEmail: 'new-empty@example.invalid',
    },
  );
  assert.equal(prefFallbackRep.cards.quota_value.data.multi_account_isolated, true);
  assert.equal(prefFallbackRep.cards.quota_value.data.series[0].avg_implied_full_usd, 100);

  // Filtering to a single account unlocks accurate pool value + excludes is_partial_pricing from average!
  const partialSnaps = [
    makeSnapshot({ snapshot_key: 'p1', cycle_start_sec: t1, cycle_reset_sec: t1 + 18000, cycle_bucket_sec: t1 + 18000, peak_observed_at: t1 + 7200, max_used_pct: 50 }),
    makeSnapshot({ snapshot_key: 'p2', cycle_start_sec: t2, cycle_reset_sec: t2 + 18000, cycle_bucket_sec: t2 + 18000, peak_observed_at: t2 + 7200, max_used_pct: 50 }),
    makeSnapshot({ snapshot_key: 'p3', cycle_start_sec: t3, cycle_reset_sec: t3 + 18000, cycle_bucket_sec: t3 + 18000, peak_observed_at: t3 + 7200, max_used_pct: 50 }),
  ];
  const partialEvents = [
    makeSample({ timestamp: t1 + 3600, usd: 10, priced: true }),
    makeSample({ timestamp: t2 + 3600, usd: 10, priced: true }),
    // Cycle 3 contains an unpriced event -> is_partial_pricing = true, must NOT drag down avg_implied_full_usd!
    makeSample({ timestamp: t3 + 3600, usd: 1, priced: true }),
    makeSample({ timestamp: t3 + 3700, usd: 0, priced: false, total_tokens: 500_000 }),
  ];
  const singleRep = computeInsightsReport(partialEvents, partialSnaps, { range: '30d', accountId: 'acc_1', nowMs, locale: 'en' });
  const s0 = singleRep.cards.quota_value.data.series[0];
  assert.equal(s0.points.length, 3);
  assert.equal(s0.points[2].is_partial_pricing, true);
  assert.equal(s0.avg_implied_full_usd, 20, 'is_partial_pricing cycle must be excluded from average');
  assert.equal(singleRep.cards.quota_value.data.series_summaries.length, 1);
  assert.equal(singleRep.cards.quota_value.data.series_summaries[0].avg_implied_full_usd, 20);
  const utilMetric = s0.metrics.find(m => m.id === 'cycle_utilization');
  const rangeMetric = s0.metrics.find(m => m.id === 'value_range');
  assert.ok(utilMetric && utilMetric.value === '50%', 'cycle_utilization must reflect settled cycle usage');
  assert.ok(rangeMetric && rangeMetric.value.includes('$20'), 'value_range metric must replace redundant observed_pool');
  assert.equal(s0.metrics.some(m => m.id === 'observed_pool'), false);
});

test('coding_rhythm, session_depth, and token_velocity P0/P1 regressions', () => {
  // 1) Coding Rhythm: 05:50 early bird is NOT late night; unchained 04:20 is early bird; chained 04:20 after 23:30 IS late night; future date ignored
  const earlyOnlyEvents = [
    makeSample({ timestamp: localTs(2026, 12, 1, 5, 50), model: 'gemini-3-pro', source_id: 'e1' }),
    makeSample({ timestamp: localTs(2026, 12, 2, 4, 20), model: 'gemini-3-pro', source_id: 'e2' }), // unchained 04:20 -> early bird!
    makeSample({ timestamp: localTs(2026, 12, 3, 14, 0), model: 'claude-sonnet-4-6', source_id: 'e3' }),
    // Weekend (2026-12-05 is Saturday)
    makeSample({ timestamp: localTs(2026, 12, 5, 16, 0), model: 'claude-sonnet-4-6', source_id: 'e4' }),
    // Future date relative to nowMs (Dec 5 18:00) -> must NOT count toward streak!
    makeSample({ timestamp: localTs(2026, 12, 6, 10, 0), model: 'claude-sonnet-4-6', source_id: 'e5' }),
  ];
  const earlyRep = computeInsightsReport(earlyOnlyEvents, [], { range: '30d', nowMs: localTs(2026, 12, 5, 18, 0) * 1000, locale: 'zh-Hans' });
  const crEarly = earlyRep.cards.coding_rhythm.data;
  assert.equal(crEarly.latest_night_time, null, '05:50 and unchained 04:20 must never be flagged as late night');
  assert.equal(crEarly.earliest_morning_time, '04:20');
  assert.equal(crEarly.early_bird_moment.date, '2026-12-02');
  assert.equal(crEarly.longest_streak_days, 3);
  assert.deepEqual(crEarly.longest_streak_range, { start: '2026-12-01', end: '2026-12-03', days: 3 });
  assert.ok(crEarly.weekday_vs_weekend.weekday.requests > 0 && crEarly.weekday_vs_weekend.weekend.requests > 0);

  // Chained late night: Dec 1 23:40 + Dec 2 04:20 -> 04:20 IS late night!
  const nightChainedEvents = [
    makeSample({ timestamp: localTs(2026, 12, 1, 23, 40), model: 'claude-opus-4-6-thinking', source_id: 'n1' }),
    makeSample({ timestamp: localTs(2026, 12, 2, 4, 20), model: 'claude-opus-4-6-thinking', source_id: 'n1' }),
  ];
  const nightRep = computeInsightsReport(nightChainedEvents, [], { range: '30d', nowMs: localTs(2026, 12, 3, 12, 0) * 1000, locale: 'zh-Hans' });
  assert.equal(nightRep.cards.coding_rhythm.data.latest_night_time, '04:20');
  assert.equal(nightRep.cards.coding_rhythm.data.latest_night_moment.date, '2026-12-02');
  assert.equal(nightRep.cards.coding_rhythm.data.latest_night_moment.model, 'Claude Opus 4.6');

  // 2) Session Depth: resolveSessionKey priority (trajectory_id > UUID db_file excl. archive > source_id, NEVER day: stitching)
  assert.equal(
    resolveSessionKey({ trajectory_id: 'traj-123', db_file: 'token_usage_archive.db', source_id: 'src-1', account_id: 'a', env_id: 'local', timestamp: 1000 }),
    'traj:traj-123',
  );
  assert.equal(
    resolveSessionKey({ db_file: 'a1b2c3d4-e5f6-4789-a012-3456789abcde.pb', source_id: 'src-1', account_id: 'a', env_id: 'local', timestamp: 1000 }),
    'local:a1b2c3d4-e5f6-4789-a012-3456789abcde',
  );
  assert.equal(
    resolveSessionKey({ db_file: 'token_usage_archive.db', source_id: 'token_usage_archive', account_id: 'a', env_id: 'local', timestamp: 1000 }),
    null,
    'archive db must never collapse unrelated sessions into one giant day: session',
  );

  // Empty session_depth must return distribution: [] (never 4 fake 0% bars) & local-only subtitle must not mention SSH
  const emptyRep = computeInsightsReport([], [], { range: '30d', nowMs: localTs(2026, 12, 5, 12, 0) * 1000, locale: 'zh-Hans' });
  assert.deepEqual(emptyRep.cards.session_depth.data.distribution, []);
  assert.equal(emptyRep.cards.session_depth.subtitle.includes('SSH'), false);

  // Populated session_depth median_turns, p90_turns, by_model
  const sdEvents = [
    ...Array.from({ length: 3 }, (_, i) => makeSample({ trajectory_id: 't_short', timestamp: localTs(2026, 12, 1, 10, i), model: 'gemini-3-flash' })),
    ...Array.from({ length: 10 }, (_, i) => makeSample({ trajectory_id: 't_med', timestamp: localTs(2026, 12, 2, 10, i), model: 'claude-sonnet-4-6' })),
    ...Array.from({ length: 25 }, (_, i) => makeSample({ trajectory_id: 't_long', timestamp: localTs(2026, 12, 3, 10, i), model: 'claude-opus-4-6-thinking' })),
  ];
  const sdRep = computeInsightsReport(sdEvents, [], { range: '30d', nowMs: localTs(2026, 12, 5, 12, 0) * 1000, locale: 'zh-Hans' });
  assert.equal(sdRep.cards.session_depth.data.total_sessions, 3);
  assert.equal(sdRep.cards.session_depth.data.median_turns, 10);
  assert.ok(sdRep.cards.session_depth.data.p90_turns >= 20);
  assert.equal(sdRep.cards.session_depth.data.by_model.length, 3);
  assert.equal(sdRep.cards.session_depth.subtitle.includes('SSH'), false, 'local-only report must hide SSH from subtitle');

  // Half-point rounding guard: 56.5% local / 43.5% SSH must show single aligned SSH % (never "57% / 44%"), and weekday/weekend must sum to 100%
  const splitHalfEvents = [
    // 565_000 local tokens on weekday (Tue Dec 1) + 435_000 SSH tokens on weekend (Sat Dec 5)
    ...Array.from({ length: 113 }, (_, i) => makeSample({
      timestamp: localTs(2026, 12, 1, 10, i % 60),
      env_kind: 'local',
      env_id: 'local',
      total_tokens: 5_000,
      trajectory_id: 'half_local',
    })),
    ...Array.from({ length: 87 }, (_, i) => makeSample({
      timestamp: localTs(2026, 12, 5, 10, i % 60),
      env_kind: 'ssh',
      env_id: 'ssh:box-1',
      total_tokens: 5_000,
      trajectory_id: 'half_ssh',
    })),
  ];
  const halfRep = computeInsightsReport(splitHalfEvents, [], { range: '30d', nowMs: localTs(2026, 12, 6, 12, 0) * 1000, locale: 'zh-Hans' });
  const envSplitMetric = halfRep.cards.session_depth.metrics.find(m => m.id === 'env_split');
  assert.equal(envSplitMetric?.value, '43.5%', 'env_split metric under SSH Remote Share label must display exact SSH share without 101% sum bug');
  const wdWeMetric = halfRep.cards.coding_rhythm.metrics.find(m => m.id === 'weekday_weekend');
  assert.equal(wdWeMetric?.value, '57% / 43%', 'weekday/weekend split must use complementary rounding summing to exactly 100%');

  // 3) Token Velocity: LogTtftHistogram zero truncation on 60,000 samples + threshold parity + by_effort + >=3 model gate + sparkline no 0 cliff
  const hist = new LogTtftHistogram();
  for (let i = 0; i < 60_000; i++) {
    hist.add(i < 30_000 ? 0.8 : i < 52_000 ? 1.5 : 4.2);
  }
  assert.equal(hist.count, 60_000);
  const p50 = hist.quantile(0.5);
  const p90 = hist.quantile(0.9);
  assert.ok(p50 !== null && p50 >= 0.7 && p50 <= 1.7);
  assert.ok(p90 !== null && p90 >= 3.5 && p90 <= 5.0);

  const velEvents = [
    // Sub-threshold event (dur < 0.1 or out < 10) -> MUST be excluded from speed (matching usage-speed.ts!)
    makeSample({ timestamp: localTs(2026, 12, 1, 10, 0), model: 'gemini-3-flash', output_tokens: 5, streaming_duration_seconds: 0.05, ttft_seconds: 0.3 }),
    // 1 fast outlier on flash -> excluded from fastest_model (>=3 sample gate!)
    makeSample({ timestamp: localTs(2026, 12, 1, 11, 0), model: 'gemini-3-flash', thinking_effort: '', output_tokens: 5_000, streaming_duration_seconds: 10, ttft_seconds: 0.4 }),
    // 3 standard-effort calls on sonnet (100 tok/s, 0.8s TTFT)
    ...Array.from({ length: 3 }, (_, i) => makeSample({ timestamp: localTs(2026, 12, 2, 10 + i, 0), model: 'claude-sonnet-4-6', thinking_effort: 'low', output_tokens: 2_000, streaming_duration_seconds: 20, ttft_seconds: 0.8 })),
    // Gap day with NO timing samples on Dec 3 -> sparkline must NOT drop to 0!
    makeSample({ timestamp: localTs(2026, 12, 3, 12, 0), model: 'claude-sonnet-4-6', output_tokens: 1_000, streaming_duration_seconds: 0, ttft_seconds: 0 }),
    // 3 deep-effort calls on opus (50 tok/s, 3.0s TTFT)
    ...Array.from({ length: 3 }, (_, i) => makeSample({ timestamp: localTs(2026, 12, 4, 10 + i, 0), model: 'claude-opus-4-6-thinking', thinking_effort: 'high', output_tokens: 1_000, streaming_duration_seconds: 20, ttft_seconds: 3.0 })),
  ];
  const velRep = computeInsightsReport(velEvents, [], { range: '30d', nowMs: localTs(2026, 12, 5, 12, 0) * 1000, locale: 'en' });
  const tv = velRep.cards.token_velocity.data;
  const fastestMetric = velRep.cards.token_velocity.metrics.find(m => m.id === 'fastest_model');
  assert.ok(fastestMetric && fastestMetric.detail.includes('Sonnet'), '1-sample flash outlier must not beat >=3 sample sonnet');
  assert.equal(tv.by_model[0].model, 'claude-sonnet-4-6', 'by_model must sort by avg_tps DESC');
  assert.ok(tv.by_model[0].avg_tps >= tv.by_model[1].avg_tps);
  assert.ok(tv.p90_ttft_sec !== null && tv.p90_ttft_sec >= tv.median_ttft_sec);
  assert.ok(tv.total_ttft_seconds > 10);
  const stdEff = tv.by_effort.find(e => e.group === 'standard');
  const deepEff = tv.by_effort.find(e => e.group === 'deep');
  assert.ok(stdEff && stdEff.speed_sample_count === 4 && deepEff && deepEff.speed_sample_count === 3);
  assert.ok(tv.high_effort_ttft_delta_sec !== null && tv.high_effort_ttft_delta_sec > 1.5);
  assert.ok(velRep.cards.token_velocity.sparkline.length > 0, 'sparkline must contain non-empty buckets');
  assert.ok(velRep.cards.token_velocity.sparkline.every(v => v > 0), 'sparkline must drop null buckets instead of plotting 0 cliffs');

  // High-volume workhorse models (e.g. Neon) must never be crowded out of token_velocity.by_model by tiny-sample faster variants
  const manyModelEvents = [
    ...Array.from({ length: 40 }, (_, i) => makeSample({ timestamp: localTs(2026, 12, 1, 10, i % 59), model: 'gemini-4-neon', output_tokens: 1_500, streaming_duration_seconds: 10, ttft_seconds: 2.5 })),
    ...Array.from({ length: 4 }, (_, i) => makeSample({ timestamp: localTs(2026, 12, 1, 11, i), model: 'gemini-3-flash', output_tokens: 6_000, streaming_duration_seconds: 10, ttft_seconds: 1.0 })),
    ...Array.from({ length: 4 }, (_, i) => makeSample({ timestamp: localTs(2026, 12, 1, 12, i), model: 'gemini-3.5-flash', output_tokens: 5_500, streaming_duration_seconds: 10, ttft_seconds: 1.1 })),
    ...Array.from({ length: 4 }, (_, i) => makeSample({ timestamp: localTs(2026, 12, 1, 13, i), model: 'gemini-3.6-flash', output_tokens: 5_000, streaming_duration_seconds: 10, ttft_seconds: 1.2 })),
    ...Array.from({ length: 4 }, (_, i) => makeSample({ timestamp: localTs(2026, 12, 1, 14, i), model: 'gemini-3.7-flash', output_tokens: 4_500, streaming_duration_seconds: 10, ttft_seconds: 1.3 })),
    ...Array.from({ length: 4 }, (_, i) => makeSample({ timestamp: localTs(2026, 12, 1, 15, i), model: 'gemini-3.8-flash', output_tokens: 4_200, streaming_duration_seconds: 10, ttft_seconds: 1.4 })),
    ...Array.from({ length: 4 }, (_, i) => makeSample({ timestamp: localTs(2026, 12, 1, 16, i), model: 'gemini-3.9-flash', output_tokens: 4_000, streaming_duration_seconds: 10, ttft_seconds: 1.5 })),
    ...Array.from({ length: 4 }, (_, i) => makeSample({ timestamp: localTs(2026, 12, 1, 17, i), model: 'claude-3-5-haiku', output_tokens: 3_800, streaming_duration_seconds: 10, ttft_seconds: 1.6 })),
    ...Array.from({ length: 4 }, (_, i) => makeSample({ timestamp: localTs(2026, 12, 1, 18, i), model: 'gpt-4o-mini', output_tokens: 3_600, streaming_duration_seconds: 10, ttft_seconds: 1.7 })),
  ];
  const manyRep = computeInsightsReport(manyModelEvents, [], { range: '30d', nowMs: localTs(2026, 12, 5, 12, 0) * 1000, locale: 'zh-Hans' });
  const manyByModel = manyRep.cards.token_velocity.data.by_model;
  assert.ok(manyByModel.some(m => m.model === 'gemini-4-neon'), 'high-sample workhorse model must be retained in by_model');
  assert.ok(manyByModel.some(m => m.model === 'gemini-3-flash'), 'fastest reliable model must also be retained in by_model');
});

test('SQLite data foundation: event_index v2 columns keeping user_version=2, lazy legacyPath, DESC quota snapshot limit, and cache invalidation on snapshot write', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gb-insights-e2e-'));
  const ledger = new UsageLedger(dir);
  try {
    // Empty dir read must return empty report without creating sqlite file
    const emptyReport = await ledger.queryInsights({ range: '90d', locale: 'zh-Hans' });
    assert.equal(emptyReport.meta.total_requests, 0);
    assert.equal(emptyReport.cards.quota_value.data.status, 'empty');
    assert.equal(existsSync(ledger.path), false, 'readonly insights query must not create empty sqlite file');

    const nowSec = Math.floor(localMs(2026, 11, 5, 14, 0, 0) / 1000);
    await ledger.save([
      {
        event_key: 'ev_1',
        source_id: 'conv_1',
        trajectory_id: 'traj_uuid_1',
        execution: 'exec_01',
        generation_index: 3,
        account_type: 'enterprise_vertex',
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

    // Verify v3 single-table schema writes columnar fields directly with PRAGMA user_version = 3
    const db = new DatabaseSync(ledger.path, { readOnly: true });
    try {
      assert.equal(Number(db.prepare('PRAGMA user_version').get()?.user_version), 3);
      const cols = new Set(db.prepare('PRAGMA table_info(events)').all().map(r => r.name));
      for (const col of ['trajectory_id', 'generation_index', 'execution', 'account_type']) {
        assert.ok(cols.has(col), `events must have column ${col}`);
      }
      const row = db.prepare('SELECT trajectory_id, generation_index, execution, account_type FROM events WHERE event_key = ?').get('ev_1');
      assert.equal(row.trajectory_id, 'traj_uuid_1');
      assert.equal(row.generation_index, 3);
      assert.equal(row.execution, 'exec_01');
      assert.equal(row.account_type, 'enterprise_vertex');
    } finally {
      db.close();
    }

    // Write a corrupt legacy JSON AFTER SQLite exists -> read-only queryInsights & queryAnnualReport MUST still succeed (lazy legacyPath!)
    writeFileSync(join(dir, 'usage-ledger.json'), '{CORRUPT_JSON', 'utf8');

    await ledger.recordQuotaCycleSnapshots([
      {
        snapshot_key: `email:dev@example.invalid|claude|5h|${nowSec - 10 * 3600}`,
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
        cycle_start_sec: nowSec - 15 * 3600,
        cycle_reset_sec: nowSec - 10 * 3600,
        cycle_bucket_sec: nowSec - 10 * 3600,
        remaining_pct: 60,
        used_pct: 40,
        observed_at: nowSec - 12 * 3600,
        source: 'live',
      },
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

    // loadQuotaCycleSnapshots(limit: 1) MUST keep the LATEST cycle (DESC LIMIT then re-sorted ASC)!
    const latestOnly = await ledger.loadQuotaCycleSnapshots({ limit: 1 });
    assert.equal(latestOnly.length, 1);
    assert.equal(latestOnly[0].cycle_reset_sec, nowSec + 3600, 'snapshot limit must retain latest cycle, not oldest');

    const report = await ledger.queryInsights({ range: '30d', nowMs: nowSec * 1000, locale: 'zh-Hans' });
    assert.equal(report.meta.total_requests, 1);
    assert.equal(report.meta.total_tokens, 102_000);
    assert.ok(report.meta.total_usd > 0);
    assert.ok(report.meta.total_cache_saved_usd > 0);
    assert.equal(report.cards.quota_value.data.status, 'collecting');
    assert.equal(report.cards.quota_value.data.valid_cycle_count, 1);
    assert.equal(report.cards.token_velocity.data.avg_tps, 80);
  } finally {
    await ledger.close(1000);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('UsageStatsManager.getInsightsSummary resolves account filters and invalidates cache on quota snapshot writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gb-insights-mgr-'));
  const geminiDir = mkdtempSync(join(tmpdir(), 'gb-insights-gem-'));
  const manager = new UsageStatsManager({ stateDir: dir, geminiDir });
  try {
    const res1 = await manager.getInsightsSummary({ range: '90d', locale: 'en' });
    assert.equal(res1.meta.range, '90d');
    assert.equal(res1.meta.locale, 'en');
    assert.equal(res1.card_order.length, 8);
    assert.equal(res1.cards.quota_value.data.status, 'empty');

    const nowMs = Date.now();
    const rec = await manager.recordQuotaCycleObservation({
      accountId: 'acc_mgr',
      accountEmail: 'mgr@example.invalid',
      subscriptionTier: 'PRO',
      nowMs,
      overview: {
        projectedQuotaGroups: [
          {
            key: 'claude',
            displayName: 'Claude',
            isStandalone: false,
            windows: [
              {
                period: '5h',
                known: true,
                stale: false,
                remaining: 0.6,
                resetTime: new Date(nowMs + 3 * 3600 * 1000).toISOString(),
                source: 'live',
              },
            ],
          },
        ],
      },
    });
    assert.equal(rec.recorded, 1);

    // Cached report must have been invalidated immediately without forceRefresh!
    const res2 = await manager.getInsightsSummary({ range: '90d', locale: 'en' });
    assert.equal(res2.cards.quota_value.data.total_snapshot_count, 1);
  } finally {
    await manager.shutdown(1000);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    rmSync(geminiDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('A02/A03/A04/A05 audit credibility regressions: ongoing cycle isolation, signed cache baseline, scoped 513-turn sessions, and sparse-sample guards', () => {
  const makeEvent = (timestamp, overrides = {}) => makeSample({ timestamp, ...overrides });
  const nowMs = localMs(2026, 10, 15, 12, 0, 0);
  const nowSec = Math.floor(nowMs / 1000);

  // ── A02.1 + A02.2 + A02.4: ongoing cycle excluded from historical avg & tiny USD precision preserved ──
  const c1Start = nowSec - 30 * 3600;
  const c2Start = nowSec - 20 * 3600;
  const c3Start = nowSec - 1 * 3600;
  const quotaEvents = [
    makeEvent(c1Start + 600, { account_id: 'acc_q', account_email_lower: 'q@example.invalid', model: 'claude-sonnet-4-6', usd: 0.004, cache_saved_usd: 0, total_tokens: 1000 }),
    makeEvent(c2Start + 600, { account_id: 'acc_q', account_email_lower: 'q@example.invalid', model: 'claude-sonnet-4-6', usd: 0.004, cache_saved_usd: 0, total_tokens: 1000 }),
    makeEvent(c3Start + 600, { account_id: 'acc_q', account_email_lower: 'q@example.invalid', model: 'claude-sonnet-4-6', usd: 30, cache_saved_usd: 0, total_tokens: 100_000 }),
  ];
  const quotaSnaps = [
    {
      snapshot_key: `email:q@example.invalid|claude|5h|${c1Start + 18000}`,
      account_id: 'acc_q', account_email: 'q@example.invalid', account_email_lower: 'q@example.invalid',
      subscription_tier: 'PRO', environment_kind: 'local', environment_id: 'local',
      pool_key: 'claude', pool_display_name: 'Claude', is_standalone: false,
      included_subfamilies: [], excluded_subfamilies: [], window_kind: '5h',
      cycle_start_sec: c1Start, cycle_reset_sec: c1Start + 18000, cycle_bucket_sec: c1Start + 18000,
      min_remaining_pct: 50, latest_remaining_pct: 50, max_used_pct: 50,
      first_observed_at: c1Start + 300, last_observed_at: c1Start + 3600, peak_observed_at: c1Start + 3600,
      observation_count: 2, source: 'live',
    },
    {
      snapshot_key: `email:q@example.invalid|claude|5h|${c2Start + 18000}`,
      account_id: 'acc_q', account_email: 'q@example.invalid', account_email_lower: 'q@example.invalid',
      subscription_tier: 'PRO', environment_kind: 'local', environment_id: 'local',
      pool_key: 'claude', pool_display_name: 'Claude', is_standalone: false,
      included_subfamilies: [], excluded_subfamilies: [], window_kind: '5h',
      cycle_start_sec: c2Start, cycle_reset_sec: c2Start + 18000, cycle_bucket_sec: c2Start + 18000,
      min_remaining_pct: 50, latest_remaining_pct: 50, max_used_pct: 50,
      first_observed_at: c2Start + 300, last_observed_at: c2Start + 3600, peak_observed_at: c2Start + 3600,
      observation_count: 2, source: 'live',
    },
    {
      // Ongoing 10% cycle projecting $300 must NOT pollute the $0.008 historical average!
      snapshot_key: `email:q@example.invalid|claude|5h|${c3Start + 18000}`,
      account_id: 'acc_q', account_email: 'q@example.invalid', account_email_lower: 'q@example.invalid',
      subscription_tier: 'PRO', environment_kind: 'local', environment_id: 'local',
      pool_key: 'claude', pool_display_name: 'Claude', is_standalone: false,
      included_subfamilies: [], excluded_subfamilies: [], window_kind: '5h',
      cycle_start_sec: c3Start, cycle_reset_sec: c3Start + 18000, cycle_bucket_sec: c3Start + 18000,
      min_remaining_pct: 90, latest_remaining_pct: 90, max_used_pct: 10,
      first_observed_at: c3Start + 300, last_observed_at: nowSec - 60, peak_observed_at: nowSec - 60,
      observation_count: 2, source: 'live',
    },
  ];
  const qRep = computeInsightsReport(quotaEvents, quotaSnaps, {
    range: '30d',
    accountId: 'acc_q',
    accountEmail: 'q@example.invalid',
    environmentId: 'local',
    nowMs,
    locale: 'en',
  });
  const qSeries = qRep.cards.quota_value.data.series[0];
  assert.ok(qSeries, 'quota series must exist');
  assert.ok(qSeries.avg_implied_full_usd !== null && qSeries.avg_implied_full_usd > 0.005 && qSeries.avg_implied_full_usd < 0.02, `expected ~$0.008 historical avg, got ${qSeries.avg_implied_full_usd}`);
  assert.equal(qRep.cards.quota_value.data.series_summaries[0].closed_priced_count, 2);
  assert.equal(qRep.cards.quota_value.data.series_summaries[0].ongoing_count, 1);
  assert.ok(qRep.cards.quota_value.headline_value === '< $0.01', `tiny positive USD should format as < $0.01, got ${qRep.cards.quota_value.headline_value}`);
  assert.ok(
    qRep.cards.quota_value.narrative.some(line => line.includes('shared account-wide')),
    'environmentId !== all must explain account-wide quota scope',
  );

  // ── A03.1 + A03.2: signed cache_saved_usd / gross_usd additive baseline & unpriced bucket gap ──
  const d1 = Math.floor(localMs(2026, 10, 10, 10, 0, 0) / 1000);
  const d2 = Math.floor(localMs(2026, 10, 11, 10, 0, 0) / 1000);
  const d3 = Math.floor(localMs(2026, 10, 12, 10, 0, 0) / 1000);
  const computeEvents = [
    makeEvent(d1, { usd: 4, cache_read_saved_usd: 0, cache_write_premium_usd: 1, cache_saved_usd: 0, priced: true, total_tokens: 10_000 }),
    makeEvent(d2, { usd: 4, cache_read_saved_usd: 2, cache_write_premium_usd: 0, cache_saved_usd: 2, priced: true, total_tokens: 10_000 }),
    makeEvent(d3, { model: 'unpriced-experimental-x', usd: 0, cache_read_saved_usd: 0, cache_write_premium_usd: 0, cache_saved_usd: 0, priced: false, total_tokens: 10_000 }),
  ];
  const cRep = computeInsightsReport(computeEvents, [], { range: '30d', nowMs, locale: 'en' });
  const cData = cRep.cards.compute_value.data;
  const b1 = cData.buckets.find(b => b.key.endsWith('11-10'));
  const b2 = cData.buckets.find(b => b.key.endsWith('11-11'));
  const b3 = cData.buckets.find(b => b.key.endsWith('11-12'));
  assert.equal(b1.cache_saved_usd, -1);
  assert.equal(b1.gross_usd, 3);
  assert.equal(b2.cache_saved_usd, 2);
  assert.equal(b2.gross_usd, 6);
  assert.equal(b3.pricing_status, 'unpriced');
  assert.equal(b3.save_pct, null);
  const sumBucketGross = cData.buckets.reduce((s, b) => s + b.gross_usd, 0);
  const sumBucketSaved = cData.buckets.reduce((s, b) => s + b.cache_saved_usd, 0);
  assert.equal(Number(sumBucketGross.toFixed(2)), cData.total_gross_usd);
  assert.equal(Number(sumBucketSaved.toFixed(2)), cData.total_cache_saved_usd);

  // ── A04.1 + A04.2: cross-account session isolation & 513-turn handoff preservation ──
  const sessionEvents = [
    makeEvent(d1, { account_id: 'acc_a', account_email_lower: 'a@example.invalid', trajectory_id: 'shared_tid', model: 'claude-sonnet-4-6' }),
    makeEvent(d1 + 60, { account_id: 'acc_b', account_email_lower: 'b@example.invalid', trajectory_id: 'shared_tid', model: 'gemini-3-pro' }),
  ];
  const isoRep = computeInsightsReport(sessionEvents, [], { range: '30d', nowMs, locale: 'en' });
  assert.equal(isoRep.cards.session_depth.data.total_sessions, 2, 'same trajectory_id across 2 accounts must not merge');
  assert.equal(isoRep.cards.model_mix.data.handoff_pairs.length, 0, 'cross-account trajectory collision must not create phantom handoff');

  const longTurns = [];
  for (let i = 0; i < 513; i++) {
    longTurns.push(makeEvent(d1 + i * 10, {
      account_id: 'acc_long',
      trajectory_id: 'marathon_513',
      model: i === 512 ? 'claude-opus-4-6' : 'claude-sonnet-4-6',
    }));
  }
  const fwdLong = computeInsightsReport(longTurns, [], { range: '30d', nowMs, locale: 'en' });
  const revLong = computeInsightsReport([...longTurns].reverse(), [], { range: '30d', nowMs, locale: 'en' });
  assert.equal(fwdLong.cards.model_mix.data.handoff_pairs[0]?.count, 1, 'turn #513 handoff must be detected in forward order');
  assert.equal(revLong.cards.model_mix.data.handoff_pairs[0]?.count, 1, 'turn #513 handoff must be detected in reverse order');
  assert.equal(fwdLong.cards.session_depth.data.attributed_request_pct, 100);

  // ── A05.1 + A05.2 + A05.3 + A05.4 + A05.6: sparse sample guards & real output tokens ──
  const twoWeekEvents = [
    makeEvent(Math.floor(localMs(2026, 9, 1, 12, 0, 0) / 1000), {
      model: 'gemini-3-pro',
      input_tokens: 1000,
      cached_tokens: 9000,
      output_tokens: 1200,
      total_tokens: 11200,
      streaming_duration_seconds: 10,
    }),
    makeEvent(Math.floor(localMs(2026, 10, 10, 12, 0, 0) / 1000), {
      model: 'claude-sonnet-4-6',
      input_tokens: 1000,
      cached_tokens: 8000,
      output_tokens: 1500,
      total_tokens: 10500,
      streaming_duration_seconds: 12,
    }),
  ];
  const sparseRep = computeInsightsReport(twoWeekEvents, [], { range: '90d', nowMs, locale: 'en' });
  assert.equal(
    sparseRep.cards.model_mix.sub_takeaways?.evolution?.includes('remained your primary model'),
    false,
    '2-period top-model change must not claim steady primary model',
  );
  assert.equal(
    sparseRep.cards.cache_hit.sub_takeaways?.model_compare?.includes('leads cache reuse'),
    false,
    'low-sample models must not claim cross-model cache leadership',
  );
  assert.ok(
    sparseRep.cards.coding_rhythm.sub_takeaways?.hourly?.includes('more samples needed'),
    '2-call rhythm must not claim stable 3-hour golden flow window',
  );
  assert.equal(
    sparseRep.cards.token_velocity.narrative.some(line => line.includes('Fastest observed model')),
    false,
    '1-sample models must not be crowned fastest model',
  );

  // Singular English check for 1 call on 1 day + real output tokens on dev_profile
  const singleCallRep = computeInsightsReport([twoWeekEvents[0]], [], { range: '90d', nowMs, locale: 'en' });
  assert.ok(singleCallRep.cards.coding_rhythm.narrative[0].includes('1 call total'));
  assert.ok(singleCallRep.cards.coding_rhythm.summary_line.includes('1 active day'));
  const outputHl = singleCallRep.cards.dev_profile.data.highlights.find(h => h.id === 'code_scale');
  assert.equal(outputHl?.label, 'Output Tokens');
  assert.equal(outputHl?.value, '1.2K');
  assert.equal(singleCallRep.cards.dev_profile.data.total_output_tokens, 1200);
});

test('D01/D06/D09/D10/D11/D13/D14/D15/D26: SQLite Zero-PII, future cutoff, signed savings, cent closure, bad locks, quota SQL parity & attribution', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gb-insights-d-audit-'));
  const ledger = new UsageLedger(dir);
  try {
    const nowMs = localMs(2026, 11, 9, 12, 0, 0);
    const nowSec = Math.floor(nowMs / 1000);

    // D01: email-shaped model and accountId in SQLite must never leak into public cards or filters, while totals stay exact
    await ledger.save([
      {
        event_key: 'd01_evt',
        source_id: 'conv_d01',
        model: 'alice@example.invalid',
        input_tokens: 1_000,
        output_tokens: 200,
        cached_tokens: 0,
        total_tokens: 1_200,
        timestamp_seconds: nowSec - 3600,
        account_id: 'a@example.invalid',
        account_email: 'a@example.invalid',
      },
      // D06: exact nowSec is included; nowSec + 1, intraday future, tomorrow, and 2027 are excluded
      {
        event_key: 'd06_exact',
        source_id: 'conv_d06',
        model: 'claude-sonnet-4-6',
        input_tokens: 500,
        output_tokens: 100,
        cached_tokens: 0,
        total_tokens: 600,
        timestamp_seconds: nowSec,
        account_id: 'acc_d06',
        account_email: 'd06@example.invalid',
      },
      {
        event_key: 'd06_plus1',
        source_id: 'conv_d06',
        model: 'claude-sonnet-4-6',
        input_tokens: 500,
        output_tokens: 100,
        cached_tokens: 0,
        total_tokens: 600,
        timestamp_seconds: nowSec + 1,
        account_id: 'acc_d06',
        account_email: 'd06@example.invalid',
      },
      {
        event_key: 'd06_next_year',
        source_id: 'conv_d06',
        model: 'claude-sonnet-4-6',
        input_tokens: 500,
        output_tokens: 100,
        cached_tokens: 0,
        total_tokens: 600,
        timestamp_seconds: Math.floor(localMs(2027, 0, 1, 0, 0, 0) / 1000),
        account_id: 'acc_d06',
        account_email: 'd06@example.invalid',
      },
    ]);

    const repBeforeIndex = await ledger.queryInsights({ range: '30d', accountId: 'a@example.invalid', nowMs, locale: 'en' });
    assert.equal(repBeforeIndex.meta.total_tokens, 1_200);
    assert.doesNotMatch(JSON.stringify(repBeforeIndex.cards), /alice@example\.invalid|a@example\.invalid/i);
    assert.doesNotMatch(JSON.stringify(repBeforeIndex.filters), /a@example\.invalid/i);

    const repAfterIndex = await ledger.queryInsights({ range: '30d', accountId: 'a@example.invalid', nowMs, locale: 'en' });
    assert.equal(repAfterIndex.meta.total_tokens, 1_200);
    assert.doesNotMatch(JSON.stringify(repAfterIndex.cards), /alice@example\.invalid|a@example\.invalid/i);
    assert.doesNotMatch(JSON.stringify(repAfterIndex.filters), /a@example\.invalid/i);

    // D06 across ranges & simulated clock rollback
    for (const r of ['30d', '90d', '365d', 'all']) {
      const d06Rep = await ledger.queryInsights({ range: r, accountId: 'acc_d06', nowMs, locale: 'en' });
      assert.equal(d06Rep.meta.total_requests, 1, `range=${r} must include nowSec and exclude nowSec+1/2027`);
      assert.equal(d06Rep.meta.available_years.includes(2027), false, `range=${r} must not discover future year 2027`);
    }
    const rolledBack = await ledger.queryInsights({ range: '30d', accountId: 'acc_d06', nowMs: (nowSec - 1) * 1000, locale: 'en' });
    assert.equal(rolledBack.meta.total_requests, 0, 'clock rollback must exclude events now in the future');

    // D11: saveLocks rejects empty price object; historical bad lock degrades safely to unpriced without breakdown
    await assert.rejects(() => ledger.saveLocks({ d06_exact: { usd: 5, price: {} } }));
    const rawDb = new DatabaseSync(ledger.path);
    try {
      rawDb.prepare('INSERT OR REPLACE INTO rate_locks(event_key, unit_price, usd) VALUES(?, ?, ?)').run(
        'd06_exact',
        '{}',
        5,
      );
    } finally {
      rawDb.close();
    }
    const badLockRep = await ledger.queryInsights({ range: '30d', accountId: 'acc_d06', nowMs, locale: 'en' });
    assert.equal(badLockRep.cards.compute_value.data.pricing_coverage, 'unpriced');
    assert.equal(badLockRep.cards.compute_value.data.cost_breakdown.has_breakdown, false);
    assert.equal(badLockRep.cards.compute_value.data.total_usd, 0);

    // D11 valid confirmed $0 price lock stays full coverage (while unverified zero sentinel remains unpriced)
    await ledger.saveLocks({ d06_exact: { usd: 0, price: { input: 0, output: 0, cached: 0, provenance: { verification: 'confirmed' } } } });
    const zeroValidRep = await ledger.queryInsights({ range: '30d', accountId: 'acc_d06', nowMs, locale: 'en' });
    assert.equal(zeroValidRep.cards.compute_value.data.pricing_coverage, 'full');
    assert.equal(zeroValidRep.cards.compute_value.data.total_usd, 0);

    // D13: email-only accountId matches SQL quota snapshots identically, and 5,000 future snapshots do not evict historical cycles
    const histStart = nowSec - 4 * 3600;
    const histReset = nowSec - 1 * 3600;
    await ledger.save([
      {
        event_key: 'd13_local',
        source_id: 'conv_d13',
        model: 'claude-sonnet-4-6',
        input_tokens: 1_000,
        output_tokens: 100,
        cached_tokens: 0,
        total_tokens: 1_100,
        timestamp_seconds: histStart + 600,
        account_id: '',
        account_email: 'q13@example.invalid',
      },
      // D26: SSH event for same account must still be attributed to account-global quota under environmentId='local'
      {
        event_key: 'd26_ssh_quota',
        source_id: 'conv_d26_ssh',
        model: 'claude-sonnet-4-6',
        input_tokens: 2_000,
        output_tokens: 200,
        cached_tokens: 0,
        total_tokens: 2_200,
        timestamp_seconds: histStart + 900,
        account_id: '',
        account_email: 'q13@example.invalid',
        environment_kind: 'ssh',
        environment_id: 'ssh:remote-box',
      },
    ]);
    await ledger.recordQuotaCycleSnapshots([
      {
        snapshot_key: `email:q13@example.invalid|claude|5h|${histReset}`,
        account_id: '',
        account_email: 'q13@example.invalid',
        subscription_tier: 'PRO',
        environment_kind: 'local',
        environment_id: 'local',
        pool_key: 'claude',
        pool_display_name: 'Claude',
        is_standalone: false,
        included_subfamilies: [],
        excluded_subfamilies: [],
        window_kind: '5h',
        cycle_start_sec: histStart,
        cycle_reset_sec: histReset,
        cycle_bucket_sec: histReset,
        remaining_pct: 50,
        used_pct: 50,
        observed_at: histStart + 1800,
        source: 'live',
      },
    ]);

    const byEmail = await ledger.queryInsights({ range: '30d', accountId: 'q13@example.invalid', nowMs, locale: 'en' });
    const byBoth = await ledger.queryInsights({ range: '30d', accountId: 'q13@example.invalid', accountEmail: 'q13@example.invalid', nowMs, locale: 'en' });
    assert.deepEqual(byEmail.cards.quota_value, byBoth.cards.quota_value);
    assert.equal(byEmail.cards.quota_value.data.status, 'collecting');

    // D26: querying environmentId='local' filters regular cards to local (1,100) while keeping account-global quota (3,300)
    const localOnlyWithSshQuota = await ledger.queryInsights({
      range: '30d',
      accountId: 'q13@example.invalid',
      environmentId: 'local',
      nowMs,
      locale: 'en',
    });
    assert.equal(localOnlyWithSshQuota.meta.total_tokens, 1_100);
    assert.equal(localOnlyWithSshQuota.cards.quota_value.data.preview_point?.pool_tokens, 3_300);

    // Insert 5,000 future snapshots for same account AND 5,001 snapshots for another account -> historical snapshot survives
    const floodDb = new DatabaseSync(ledger.path);
    try {
      floodDb.exec('BEGIN');
      const ins = floodDb.prepare(
        `INSERT INTO quota_cycle_snapshots(
          snapshot_key, account_id, account_email, account_email_lower, subscription_tier,
          environment_kind, environment_id, pool_key, pool_display_name, is_standalone,
          included_subfamilies, excluded_subfamilies, window_kind, cycle_start_sec,
          cycle_reset_sec, cycle_bucket_sec, min_remaining_pct, latest_remaining_pct,
          max_used_pct, first_observed_at, last_observed_at, peak_observed_at, observation_count, source
        ) VALUES (?, ?, ?, ?, 'PRO', 'local', 'local', 'claude', 'Claude', 0, '[]', '[]', '5h', ?, ?, ?, 50, 50, 50, ?, ?, ?, 1, 'live')`,
      );
      for (let i = 0; i < 5000; i++) {
        const fStart = nowSec + 10_000 + i * 18_000;
        const fReset = fStart + 18_000;
        ins.run(`future_a_${i}`, '', 'q13@example.invalid', 'q13@example.invalid', fStart, fReset, fReset, fStart + 10, fStart + 10, fStart + 10);
      }
      for (let i = 0; i < 5001; i++) {
        const bStart = histStart - (i + 1) * 18_000;
        const bReset = bStart + 18_000;
        ins.run(`other_b_${i}`, 'acc_b', 'b@example.invalid', 'b@example.invalid', bStart, bReset, bReset, bStart + 10, bStart + 10, bStart + 10);
      }
      floodDb.exec('COMMIT');
    } finally {
      floodDb.close();
    }
    const afterFlood = await ledger.queryInsights({ range: '30d', accountId: 'q13@example.invalid', nowMs, locale: 'en' });
    assert.deepEqual(afterFlood.cards.quota_value, byEmail.cards.quota_value, 'future & other-account snapshots must not evict valid historical cycle');

    // Verify PRAGMA user_version stays 3
    const checkDb = new DatabaseSync(ledger.path, { readOnly: true });
    try {
      assert.equal(Number(checkDb.prepare('PRAGMA user_version').get()?.user_version), 3);
    } finally {
      checkDb.close();
    }
  } finally {
    await ledger.close(1000);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }

  // D09: Negative cache savings must match across meta, compute_value card, and net + saved === gross
  const nowMs = localMs(2026, 11, 9, 12, 0, 0);
  const ts1 = Math.floor(localMs(2026, 11, 8, 10, 0, 0) / 1000);
  const ts2 = Math.floor(localMs(2026, 11, 9, 10, 0, 0) / 1000);
  const negRep = computeInsightsReport([
    makeSample({
      timestamp: ts1,
      usd: 4,
      priced: true,
      cache_read_saved_usd: 0,
      cache_write_premium_usd: 1,
      cache_saved_usd: -1,
    }),
  ], [], { range: '30d', nowMs, locale: 'en' });
  assert.equal(negRep.meta.total_cache_saved_usd, -1);
  assert.equal(negRep.cards.compute_value.data.total_cache_saved_usd, -1);
  assert.equal(negRep.cards.compute_value.data.total_gross_usd, 3);
  assert.equal(negRep.cards.compute_value.data.cache_save_pct, -33.3);
  assert.equal(
    Math.round((negRep.cards.compute_value.data.total_usd + negRep.cards.compute_value.data.total_cache_saved_usd) * 100),
    Math.round(negRep.cards.compute_value.data.total_gross_usd * 100),
  );

  // D10: Micro-amount bucket closure (two $0.004 days sum to $0.01; single bucket net+saved===gross; unpriced stays 0)
  const microRep = computeInsightsReport([
    makeSample({ timestamp: ts1, usd: 0.004, priced: true, cache_read_saved_usd: 0.004, cache_write_premium_usd: 0, cache_saved_usd: 0.004 }),
    makeSample({ timestamp: ts2, usd: 0.004, priced: true, cache_read_saved_usd: 0.004, cache_write_premium_usd: 0, cache_saved_usd: 0.004 }),
    makeSample({ timestamp: ts1 - 86_400, usd: 0, priced: false, cache_read_saved_usd: 0, cache_write_premium_usd: 0, cache_saved_usd: 0 }),
  ], [], { range: '30d', nowMs, locale: 'en' });
  const cv = microRep.cards.compute_value.data;
  const sumUsdCents = cv.buckets.reduce((s, b) => s + Math.round(b.usd * 100), 0);
  const sumSavedCents = cv.buckets.reduce((s, b) => s + Math.round(b.cache_saved_usd * 100), 0);
  const sumGrossCents = cv.buckets.reduce((s, b) => s + Math.round(b.gross_usd * 100), 0);
  assert.equal(sumUsdCents, Math.round(cv.total_usd * 100));
  assert.equal(sumSavedCents, Math.round(cv.total_cache_saved_usd * 100));
  assert.equal(sumGrossCents, Math.round(cv.total_gross_usd * 100));
  assert.equal(Math.round(cv.total_usd * 100) + Math.round(cv.total_cache_saved_usd * 100), Math.round(cv.total_gross_usd * 100));
  for (const b of cv.buckets) {
    assert.equal(Math.round(b.usd * 100) + Math.round(b.cache_saved_usd * 100), Math.round(b.gross_usd * 100));
    if (b.pricing_status === 'unpriced') assert.equal(b.usd, 0);
  }
  const allocA = allocateClosedCents([{ key: 'b', rawUsd: 0.005 }, { key: 'a', rawUsd: 0.005 }]);
  const allocB = allocateClosedCents([{ key: 'a', rawUsd: 0.005 }, { key: 'b', rawUsd: 0.005 }]);
  assert.equal(allocA.get('a'), allocB.get('a'));
  assert.equal(allocA.get('b'), allocB.get('b'));

  // D14: Settled $0 cycle included in priced_complete_count & avg; partial single-cycle collecting omits USD headline
  const c1Start = Math.floor(localMs(2026, 11, 1, 5, 0, 0) / 1000);
  const c2Start = Math.floor(localMs(2026, 11, 2, 5, 0, 0) / 1000);
  const d14ZeroRep = computeInsightsReport(
    [
      makeSample({ timestamp: c1Start + 600, model: 'claude-sonnet-4-6', usd: 0, priced: true, total_tokens: 1_000 }),
      makeSample({ timestamp: c2Start + 600, model: 'claude-sonnet-4-6', usd: 2, priced: true, total_tokens: 1_000 }),
    ],
    [
      makeSnapshot({ snapshot_key: 'z1', cycle_start_sec: c1Start, cycle_reset_sec: c1Start + 18000, cycle_bucket_sec: c1Start + 18000, peak_observed_at: c1Start + 3600, max_used_pct: 50 }),
      makeSnapshot({ snapshot_key: 'z2', cycle_start_sec: c2Start, cycle_reset_sec: c2Start + 18000, cycle_bucket_sec: c2Start + 18000, peak_observed_at: c2Start + 3600, max_used_pct: 50 }),
    ],
    { range: '30d', nowMs, locale: 'en' },
  );
  const zSeries = d14ZeroRep.cards.quota_value.data.series[0];
  assert.equal(zSeries.priced_complete_count, 2);
  assert.equal(zSeries.weighted_avg_implied_full_usd, 2);

  const d14PartialRep = computeInsightsReport(
    [
      makeSample({ timestamp: c1Start + 600, model: 'claude-sonnet-4-6', usd: 1, priced: true, total_tokens: 1_000 }),
      makeSample({ timestamp: c1Start + 900, model: 'claude-sonnet-4-6', usd: 0, priced: false, total_tokens: 1_000 }),
    ],
    [
      makeSnapshot({ snapshot_key: 'p1', cycle_start_sec: c1Start, cycle_reset_sec: c1Start + 18000, cycle_bucket_sec: c1Start + 18000, peak_observed_at: c1Start + 3600, max_used_pct: 50 }),
    ],
    { range: '30d', nowMs, locale: 'en' },
  );
  assert.equal(d14PartialRep.cards.quota_value.data.preview_point?.is_partial_pricing, true);
  assert.equal(d14PartialRep.cards.quota_value.headline_value.includes('$'), false);

  // D15: Adjacent same-window cycle boundary credited once (half-open [start, reset)), while weekly window also observes
  const bStart1 = Math.floor(localMs(2026, 11, 5, 5, 0, 0) / 1000);
  const bBoundary = Math.floor(localMs(2026, 11, 5, 10, 0, 0) / 1000);
  const bReset2 = Math.floor(localMs(2026, 11, 5, 15, 0, 0) / 1000);
  const d15Rep = computeInsightsReport(
    [
      makeSample({ timestamp: bBoundary, model: 'claude-sonnet-4-6', total_tokens: 1_100, streaming_duration_seconds: null, usd: 1, priced: true }),
    ],
    [
      makeSnapshot({ snapshot_key: 'adj1', pool_key: 'claude', window_kind: '5h', cycle_start_sec: bStart1, cycle_reset_sec: bBoundary, cycle_bucket_sec: bBoundary, peak_observed_at: bBoundary - 60, max_used_pct: 50 }),
      makeSnapshot({ snapshot_key: 'adj2', pool_key: 'claude', window_kind: '5h', cycle_start_sec: bBoundary, cycle_reset_sec: bReset2, cycle_bucket_sec: bReset2, peak_observed_at: bBoundary + 60, max_used_pct: 50 }),
      makeSnapshot({ snapshot_key: 'wk1', pool_key: 'claude', window_kind: 'weekly', cycle_start_sec: bStart1 - 86400, cycle_reset_sec: bBoundary + 5 * 86400, cycle_bucket_sec: bBoundary + 5 * 86400, peak_observed_at: bBoundary + 60, max_used_pct: 20 }),
    ],
    { range: '30d', nowMs, locale: 'en' },
  );
  const s5h = d15Rep.cards.quota_value.data.series.find(s => s.window_kind === '5h');
  const sWk = d15Rep.cards.quota_value.data.series.find(s => s.window_kind === 'weekly');
  const sum5hTok = (s5h?.points ?? []).reduce((a, p) => a + p.pool_tokens, 0);
  assert.equal(sum5hTok, 1_100, 'boundary event must be credited only once across adjacent same-window cycles');
  assert.equal((sWk?.points ?? []).reduce((a, p) => a + p.pool_tokens, 0), 1_100, 'weekly window must still observe the same event');
});

test('D04: UsageStatsManager cache locks pre-query context across maxSeq, rateRevision, quotaRevision, instanceId, and midnight', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gb-d04-race-'));
  const geminiDir = mkdtempSync(join(tmpdir(), 'gb-d04-gem-'));
  const mgr = new UsageStatsManager({ stateDir: dir, geminiDir });
  try {
    let queryCount = 0;
    let releaseFirst = null;
    let signalFirstEntered = null;
    let firstEntered = new Promise(resolve => { signalFirstEntered = resolve; });
    let currentResultReq = 1;
    mgr.ledger = {
      queryInsights: async opts => {
        queryCount += 1;
        const snapReq = currentResultReq;
        if (queryCount === 1 && releaseFirst === null) {
          const gate = new Promise(resolve => { releaseFirst = resolve; });
          signalFirstEntered?.();
          await gate;
        }
        const rep = computeInsightsReport([], [], { range: opts.range ?? '90d', locale: opts.locale ?? 'en' });
        rep.meta.total_requests = snapReq;
        return rep;
      },
      queryAnnualReport: async opts => {
        queryCount += 1;
        const snapReq = currentResultReq;
        if (releaseFirst === null) {
          const gate = new Promise(resolve => { releaseFirst = resolve; });
          signalFirstEntered?.();
          await gate;
        }
        return { has_data: true, year: opts.year ?? 2026, totals: { total_requests: snapReq }, locale: opts.locale ?? 'en', slides: [] };
      },
      close: async () => {},
    };
    mgr.loadedLedgerInstanceId = 'inst_1';
    mgr.loadedLedgerMaxSeq = 1;
    mgr.loadedLedgerRateRevision = 1;
    mgr.quotaSnapshotRevision = 1;

    // 1) Coalescing when context is unchanged
    const p1 = mgr.getInsightsSummary({ range: '30d', locale: 'en' });
    const pCoalesced = mgr.getInsightsSummary({ range: '30d', locale: 'en' });
    await firstEntered;
    assert.equal(queryCount, 1);

    // Bump maxSeq while query 1 is in flight -> query 1 must NOT pollute rev=2 cache key
    mgr.loadedLedgerMaxSeq = 2;
    currentResultReq = 2;
    releaseFirst();
    const [r1, r1b] = await Promise.all([p1, pCoalesced]);
    assert.equal(r1.meta.total_requests, 1);
    assert.equal(r1b.meta.total_requests, 1);

    const r2 = await mgr.getInsightsSummary({ range: '30d', locale: 'en' });
    assert.equal(queryCount, 2);
    assert.equal(r2.meta.total_requests, 2);

    // 2) Parameterize rateRevision, quotaSnapshotRevision, and instanceId changes
    const mutations = [
      () => { mgr.loadedLedgerRateRevision += 1; },
      () => { mgr.quotaSnapshotRevision += 1; },
      () => { mgr.loadedLedgerInstanceId = 'inst_2'; },
    ];
    for (const mutate of mutations) {
      const prevQueries = queryCount;
      currentResultReq += 1;
      mutate();
      const res = await mgr.getInsightsSummary({ range: '30d', locale: 'en' });
      assert.equal(queryCount, prevQueries + 1);
      assert.equal(res.meta.total_requests, currentResultReq);
    }

    // 3) Annual report also isolates pre-query context across revision bump
    releaseFirst = null;
    firstEntered = new Promise(resolve => { signalFirstEntered = resolve; });
    const prevAnnualQueries = queryCount;
    currentResultReq = 10;
    const pa1 = mgr.getAnnualReport({ year: 2026, locale: 'en' });
    await firstEntered;
    mgr.loadedLedgerMaxSeq += 1;
    currentResultReq = 11;
    releaseFirst();
    const ra1 = await pa1;
    assert.equal(ra1.totals.total_requests, 10);
    const ra2 = await mgr.getAnnualReport({ year: 2026, locale: 'en' });
    assert.equal(queryCount, prevAnnualQueries + 2);
    assert.equal(ra2.totals.total_requests, 11);
  } finally {
    await mgr.shutdown(1000);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(geminiDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('D16/D17/D18/D19/D20/D21/D22: session identity, 8193-step invariance, full-model shift, cache prompt gate, tie-breaks, TTFT 513, paired wait, and closure', () => {
  const nowMs = localMs(2026, 11, 9, 12, 0, 0);
  const baseTs = Math.floor(localMs(2026, 11, 1, 10, 0, 0) / 1000);

  // D16: ID-only + ID+email merge; unambiguous 1-to-1 email-only merges; conflicting email stays separate; cross-account & SSH separate
  const d16Events = [
    makeSample({ timestamp: baseTs, account_id: 'A', account_email_lower: '', trajectory_id: 't1', env_kind: 'local', env_id: 'local' }),
    makeSample({ timestamp: baseTs + 10, account_id: 'A', account_email_lower: 'a@example.invalid', trajectory_id: 't1', env_kind: 'local', env_id: 'local' }),
    makeSample({ timestamp: baseTs + 20, account_id: '', account_email_lower: 'a@example.invalid', trajectory_id: 't1', env_kind: 'local', env_id: 'local' }),
    // Same trajectory on B and on SSH must stay separate
    makeSample({ timestamp: baseTs + 30, account_id: 'B', account_email_lower: 'b@example.invalid', trajectory_id: 't1', env_kind: 'local', env_id: 'local' }),
    makeSample({ timestamp: baseTs + 40, account_id: 'A', account_email_lower: 'a@example.invalid', trajectory_id: 't1', env_kind: 'ssh', env_id: 'ssh:box1' }),
    // Conflicting email (mapped to both C1 and C2) -> email-only session must NOT merge
    makeSample({ timestamp: baseTs + 50, account_id: 'C1', account_email_lower: 'shared@example.invalid', trajectory_id: 't_conflict' }),
    makeSample({ timestamp: baseTs + 60, account_id: 'C2', account_email_lower: 'shared@example.invalid', trajectory_id: 't_other' }),
    makeSample({ timestamp: baseTs + 70, account_id: '', account_email_lower: 'shared@example.invalid', trajectory_id: 't_conflict' }),
  ];
  const d16Rep = computeInsightsReport(d16Events, [], { range: '30d', nowMs, locale: 'en' });
  assert.equal(d16Rep.cards.session_depth.data.longest_session?.turns, 3);
  assert.equal(d16Rep.cards.session_depth.data.total_sessions, 6);

  // D17: 8,193-step session permutation invariance (forward, reverse, shuffled)
  const long8193 = [];
  for (let i = 0; i < 8193; i++) {
    long8193.push(makeSample({
      timestamp: baseTs + i,
      account_id: 'A',
      trajectory_id: 'mega_8193',
      model: i === 8192 ? 'gemini-3-pro' : 'claude-sonnet-4-6',
      total_tokens: 100,
      input_tokens: 80,
      output_tokens: 20,
      cached_tokens: 0,
    }));
  }
  const shuffled8193 = [...long8193.filter((_, idx) => idx % 2 === 1), ...long8193.filter((_, idx) => idx % 2 === 0)];
  const rFwd = computeInsightsReport(long8193, [], { range: '30d', nowMs, locale: 'en' });
  const rRev = computeInsightsReport([...long8193].reverse(), [], { range: '30d', nowMs, locale: 'en' });
  const rShuf = computeInsightsReport(shuffled8193, [], { range: '30d', nowMs, locale: 'en' });
  assert.deepEqual(rFwd.cards.model_mix.data.handoff_pairs, rRev.cards.model_mix.data.handoff_pairs);
  assert.deepEqual(rFwd.cards.model_mix.data.handoff_pairs, rShuf.cards.model_mix.data.handoff_pairs);
  assert.equal(rFwd.cards.model_mix.data.truncated_long_sessions, 1);
  assert.equal(rFwd.cards.session_depth.data.longest_session?.turns, 8193);

  // D18: 3-model shift pivot skips week where GPT leads; ties, double-zero, and single-bucket spike guarded
  const wk1 = localTs(2026, 11, 18, 12, 0); // week of 2026-11-16
  const wk2 = localTs(2026, 11, 25, 12, 0); // week of 2026-11-23
  const wk3 = localTs(2026, 12, 2, 12, 0);  // week of 2026-11-30
  const d18Rep = computeInsightsReport([
    makeSample({ timestamp: wk1, model: 'claude-sonnet-4-6', total_tokens: 1_000 }),
    makeSample({ timestamp: wk2, model: 'gemini-3-pro', total_tokens: 100 }),
    makeSample({ timestamp: wk2 + 60, model: 'gpt-5', total_tokens: 1_000 }),
    makeSample({ timestamp: wk3, model: 'gemini-3-pro', total_tokens: 1_000 }),
  ], [], { range: '30d', nowMs: localTs(2026, 12, 8, 12, 0) * 1000, locale: 'en' });
  const shift = d18Rep.cards.model_mix.data.primary_shift;
  assert.notEqual(shift?.pivot_bucket_key, '2026-11-23');
  if (shift) assert.equal(shift.pivot_bucket_key, '2026-11-30');

  // D18 tie + single-bucket late spike
  const tieRep = computeInsightsReport([
    makeSample({ timestamp: wk1, model: 'claude-sonnet-4-6', total_tokens: 500 }),
    makeSample({ timestamp: wk1 + 10, model: 'gemini-3-pro', total_tokens: 500 }),
    makeSample({ timestamp: wk2, model: 'gemini-3-pro', total_tokens: 1_000 }),
    makeSample({ timestamp: wk3, model: 'gemini-3-pro', total_tokens: 1_000 }),
  ], [], { range: '30d', nowMs: localTs(2026, 12, 8, 12, 0) * 1000, locale: 'en' });
  assert.equal(tieRep.cards.model_mix.data.primary_shift, null);

  const spikeEvents = [];
  for (let w = 0; w < 6; w++) {
    const ts = localTs(2026, 10, 12 + w * 7, 12, 0);
    spikeEvents.push(makeSample({
      timestamp: ts,
      model: w === 5 ? 'gemini-3-pro' : 'claude-sonnet-4-6',
      total_tokens: w === 5 ? 5_000 : 1_000,
    }));
  }
  const spikeRep = computeInsightsReport(spikeEvents, [], { range: '90d', nowMs: localTs(2026, 12, 8, 12, 0) * 1000, locale: 'en' });
  assert.equal(spikeRep.cards.model_mix.data.primary_shift, null, 'single-bucket late spike in 6-week series must not trigger confirmed primary_shift');

  // D19: output-only calls do not satisfy cache low_sample threshold; cold start is first promptTokens > 0
  const d19ModelEvents = [
    makeSample({ timestamp: baseTs, model: 'claude-sonnet-4-6', input_tokens: 100, cached_tokens: 900, cache_write_tokens: 0, output_tokens: 100, total_tokens: 1_100, trajectory_id: 'c_m1' }),
    ...Array.from({ length: 4 }, (_, i) => makeSample({
      timestamp: baseTs + (i + 1) * 10,
      model: 'claude-sonnet-4-6',
      input_tokens: 0,
      cached_tokens: 0,
      cache_write_tokens: 0,
      output_tokens: 100,
      total_tokens: 100,
      trajectory_id: `c_o${i}`,
    })),
  ];
  const d19Rep = computeInsightsReport(d19ModelEvents, [], { range: '30d', nowMs, locale: 'en' });
  assert.equal(d19Rep.cards.cache_hit.data.by_model[0].requests, 5);
  assert.equal(d19Rep.cards.cache_hit.data.by_model[0].low_sample, true);
  assert.equal(d19Rep.cards.cache_hit.data.buckets[0].low_sample, true);

  const d19ColdRep = computeInsightsReport([
    makeSample({ timestamp: baseTs, trajectory_id: 'cold_s', input_tokens: 0, cached_tokens: 0, cache_write_tokens: 0, output_tokens: 100, total_tokens: 100 }),
    makeSample({ timestamp: baseTs + 10, trajectory_id: 'cold_s', input_tokens: 0, cached_tokens: 1000, cache_write_tokens: 0, output_tokens: 100, total_tokens: 1100 }),
  ], [], { range: '30d', nowMs, locale: 'en' });
  assert.equal(d19ColdRep.cards.cache_hit.data.warm_hit_rate_pct, null);
  assert.equal(d19ColdRep.cards.cache_hit.data.cold_start_request_pct, 100);

  // D20: Same-second missing generation_index produces 0 directed handoffs; valid same-source generation_index is order-independent
  const sameSecNoGen = [
    makeSample({ timestamp: baseTs, trajectory_id: 'same_sec', source_id: 's1', generation_index: null, model: 'claude-sonnet-4-6', total_tokens: 1_000 }),
    makeSample({ timestamp: baseTs, trajectory_id: 'same_sec', source_id: 's1', generation_index: null, model: 'gemini-3-pro', total_tokens: 1_000 }),
  ];
  const noGenFwd = computeInsightsReport(sameSecNoGen, [], { range: '30d', nowMs, locale: 'en' });
  const noGenRev = computeInsightsReport([...sameSecNoGen].reverse(), [], { range: '30d', nowMs, locale: 'en' });
  assert.equal(noGenFwd.cards.model_mix.data.handoff_pairs.length, 0);
  assert.equal(noGenRev.cards.model_mix.data.handoff_pairs.length, 0);

  const sameSecWithGen = [
    makeSample({ timestamp: baseTs, trajectory_id: 'same_sec_gen', source_id: 's1', generation_index: 1, model: 'gemini-3-pro', total_tokens: 1_000 }),
    makeSample({ timestamp: baseTs, trajectory_id: 'same_sec_gen', source_id: 's1', generation_index: 0, model: 'claude-sonnet-4-6', total_tokens: 1_000 }),
  ];
  const withGenA = computeInsightsReport(sameSecWithGen, [], { range: '30d', nowMs, locale: 'en' });
  const withGenB = computeInsightsReport([...sameSecWithGen].reverse(), [], { range: '30d', nowMs, locale: 'en' });
  assert.equal(withGenA.cards.model_mix.data.handoff_pairs[0]?.from_model, 'claude-sonnet-4-6');
  assert.equal(withGenA.cards.model_mix.data.handoff_pairs[0]?.to_model, 'gemini-3-pro');
  assert.deepEqual(withGenA.cards.model_mix.data.handoff_pairs, withGenB.cards.model_mix.data.handoff_pairs);

  // D21: LogTtftHistogram 512/513 exact value + non-finite quantile guard + paired wait + speed boundaries
  const hist = new LogTtftHistogram();
  for (let i = 0; i < 512; i++) hist.add(600);
  assert.equal(hist.quantile(0.5), 600);
  assert.equal(hist.quantile(0.9), 600);
  hist.add(600);
  assert.equal(hist.quantile(0.5), 600);
  assert.equal(hist.quantile(0.9), 600);
  assert.equal(hist.quantile(Number.NaN), null);
  assert.equal(hist.quantile(Number.POSITIVE_INFINITY), null);

  const disjointVel = computeInsightsReport([
    makeSample({ timestamp: baseTs, ttft_seconds: 2, streaming_duration_seconds: null, output_tokens: 100 }),
    makeSample({ timestamp: baseTs + 10, ttft_seconds: null, streaming_duration_seconds: 3, output_tokens: 100 }),
    // Speed filter boundary checks: 0.099s / 9 tokens excluded, 0.100s / 10 tokens included
    makeSample({ timestamp: baseTs + 20, ttft_seconds: null, streaming_duration_seconds: 0.099, output_tokens: 50 }),
    makeSample({ timestamp: baseTs + 30, ttft_seconds: null, streaming_duration_seconds: 1.0, output_tokens: 9 }),
  ], [], { range: '30d', nowMs, locale: 'en' });
  assert.equal(disjointVel.cards.token_velocity.data.total_wait_seconds, 0);
  assert.equal(disjointVel.cards.token_velocity.data.paired_wait_sample_count, 0);
  assert.equal(disjointVel.cards.token_velocity.data.total_ttft_seconds, 2);
  assert.equal(disjointVel.cards.token_velocity.data.total_streaming_seconds, 3);
  assert.equal(disjointVel.cards.token_velocity.data.sample_count, 1);

  const boundOkVel = computeInsightsReport([
    makeSample({ timestamp: baseTs, ttft_seconds: 1, streaming_duration_seconds: 0.1, output_tokens: 10 }),
  ], [], { range: '30d', nowMs, locale: 'en' });
  assert.equal(boundOkVel.cards.token_velocity.data.sample_count, 1);
  assert.equal(boundOkVel.cards.token_velocity.data.paired_wait_sample_count, 1);
  assert.equal(boundOkVel.cards.token_velocity.data.total_wait_seconds, 1.1);

  // D22: Session distribution tenths closure, 9-model full entropy, single-session deepest guard, stability denominator
  const d22Sessions = [
    makeSample({ timestamp: baseTs, trajectory_id: 's_short', model: 'm1' }),
    ...Array.from({ length: 6 }, (_, i) => makeSample({ timestamp: baseTs + 100 + i, trajectory_id: 's_med', model: 'm2' })),
    ...Array.from({ length: 22 }, (_, i) => makeSample({ timestamp: baseTs + 200 + i, trajectory_id: 's_long', model: 'm3' })),
  ];
  const d22SessRep = computeInsightsReport(d22Sessions, [], { range: '30d', nowMs, locale: 'en' });
  const sumSessTenths = d22SessRep.cards.session_depth.data.distribution.reduce((s, b) => s + Math.round(b.share_pct * 10), 0);
  const sumTokTenths = d22SessRep.cards.session_depth.data.distribution.reduce((s, b) => s + Math.round(b.token_share_pct * 10), 0);
  assert.equal(sumSessTenths, 1000);
  assert.equal(sumTokTenths, 1000);
  assert.equal(d22SessRep.cards.session_depth.sub_takeaways?.depth_by_model, undefined, 'single-session models must not claim deepest model');

  const nineModels = Array.from({ length: 9 }, (_, i) => makeSample({
    timestamp: baseTs + i * 10,
    model: `custom-model-${i + 1}`,
    total_tokens: 1_000,
    trajectory_id: `nine_${i}`,
  }));
  const nineRep = computeInsightsReport(nineModels, [], { range: '30d', nowMs, locale: 'en' });
  assert.equal(nineRep.cards.model_mix.data.top_models.length, 8);
  const agilityDim = nineRep.cards.dev_profile.data.dimensions.find(d => d.id === 'model_agility');
  assert.equal(agilityDim?.score_pct, 100);
  assert.match(agilityDim?.value_label ?? '', /9\b/);
  const stabilityDim = nineRep.cards.dev_profile.data.dimensions.find(d => d.id === 'cadence_stability');
  assert.match(stabilityDim?.detail ?? '', /7/, 'stability detail must use the same >=7 denominator as activeStabilityPct');
});

test('D03: dual-platform client scope binding contract (A success -> B pending -> B fail -> B success)', () => {
  // Pure state-machine contract matching native/InsightsPage.swift & windows/app/src/pages/InsightsPage.tsx
  let selectedScope = { range: '90d', accountId: 'acc_a', environmentId: 'local' };
  let committed = null;
  let seq = 0;

  const startFetch = () => {
    const reqSeq = ++seq;
    const reqScope = { ...selectedScope };
    return {
      resolveSuccess(report) {
        if (reqSeq !== seq) return;
        committed = { report, scope: reqScope };
      },
      resolveError() {
        if (reqSeq !== seq) return;
        // On error for B, committed stays null or A — never rebind A's report to B's scope
      },
    };
  };
  const openDetail = () => {
    if (!committed) return null;
    const cardScope = committed.report.scopeTag;
    const exportScope = `${committed.scope.accountId}|${committed.scope.environmentId}|${committed.scope.range}`;
    return { cardScope, exportScope };
  };

  // Step 1: A succeeds
  const reqA = startFetch();
  reqA.resolveSuccess({ scopeTag: 'acc_a|local|90d', snapshot_id: 'snap_a' });
  assert.equal(openDetail().cardScope, openDetail().exportScope);

  // Step 2: Switch to B (pending) -> detail still strictly pairs A's card with A's export scope
  selectedScope = { range: '90d', accountId: 'acc_b', environmentId: 'ssh:box' };
  const reqB1 = startFetch();
  const detailWhilePending = openDetail();
  assert.equal(detailWhilePending.cardScope, detailWhilePending.exportScope);
  assert.equal(detailWhilePending.exportScope, 'acc_a|local|90d');

  // Step 3: B fails -> never mixes A's card with B's filter
  reqB1.resolveError();
  const detailAfterFail = openDetail();
  assert.equal(detailAfterFail.cardScope, detailAfterFail.exportScope);
  assert.notEqual(detailAfterFail.exportScope, 'acc_b|ssh:box|90d');

  // Step 4: B retries and succeeds -> both card and export scope move atomically to B
  const reqB2 = startFetch();
  reqB2.resolveSuccess({ scopeTag: 'acc_b|ssh:box|90d', snapshot_id: 'snap_b' });
  const detailAfterB = openDetail();
  assert.equal(detailAfterB.cardScope, 'acc_b|ssh:box|90d');
  assert.equal(detailAfterB.exportScope, 'acc_b|ssh:box|90d');

  // Verify real Swift & Windows client sources enforce committed scope binding & snapshotId forwarding
  const root = fileURLToPath(new URL('../', import.meta.url));
  const swiftInsights = readFileSync(join(root, 'native/InsightsPage.swift'), 'utf8');
  const winInsights = readFileSync(join(root, 'windows/app/src/pages/InsightsPage.tsx'), 'utf8');
  const swiftAnnual = readFileSync(join(root, 'native/AnnualReportSheet.swift'), 'utf8');
  const winAnnual = readFileSync(join(root, 'windows/app/src/sheets/AnnualReportModal.tsx'), 'utf8');
  const swiftDetail = readFileSync(join(root, 'native/InsightDetailSheet.swift'), 'utf8');
  const winDetail = [
    readFileSync(join(root, 'windows/app/src/sheets/InsightDetailModal.tsx'), 'utf8'),
    readFileSync(join(root, 'windows/app/src/sheets/insight-detail/card-charts-primary.tsx'), 'utf8'),
    readFileSync(join(root, 'windows/app/src/sheets/insight-detail/card-charts-secondary.tsx'), 'utf8'),
  ].join('\n');
  assert.match(swiftInsights, /struct CommittedInsightsScope/);
  assert.match(swiftInsights, /let scope = committedScope/);
  assert.match(winInsights, /const \[committedReport, setCommittedReport\]/);
  assert.match(winInsights, /setCommittedReport\(\{\s*report: reply\.report,\s*scope: \{ range, accountId, environmentId, locale \}/);
  assert.match(swiftAnnual, /reportSnapshotId/);
  assert.match(winAnnual, /snapshotId: report\.snapshot_id/);
  // D09 dual-platform negative save-rate & negative USD formatting contract
  const winSaveRateBlock = winDetail.slice(winDetail.indexOf("if (subTabId === 'save_rate')"), winDetail.indexOf("if (subTabId === 'save_rate')") + 1400);
  assert.doesNotMatch(winSaveRateBlock, /Math\.max\(0,\s*pct\)/);
  assert.match(winSaveRateBlock, /minAxis/);
  assert.doesNotMatch(swiftDetail, /value:\s*max\(0,\s*pct\)/);
});

test('E01: queryInsights isolates available_years by account+env and has_ssh_data by account without env self-locking', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gb-e01-'));
  const ledger = new UsageLedger(dir);
  try {
    const nowMs = localMs(2026, 11, 15, 12, 0, 0);
    await ledger.save([
      {
        event_key: 'e01_a_ssh_2024',
        source_id: 'src_a_1',
        model: 'claude-sonnet-4-6',
        input_tokens: 1000,
        output_tokens: 200,
        cached_tokens: 0,
        cache_write_tokens: 0,
        total_tokens: 1200,
        timestamp_seconds: Math.floor(localMs(2024, 5, 10, 12, 0, 0) / 1000),
        account_id: 'acc_a',
        account_email: 'a@example.invalid',
        environment_kind: 'ssh',
        environment_id: 'ssh:host1',
      },
      {
        event_key: 'e01_a_local_2025',
        source_id: 'src_a_2',
        model: 'claude-sonnet-4-6',
        input_tokens: 1000,
        output_tokens: 200,
        cached_tokens: 0,
        cache_write_tokens: 0,
        total_tokens: 1200,
        timestamp_seconds: Math.floor(localMs(2025, 6, 10, 12, 0, 0) / 1000),
        account_id: 'acc_a',
        account_email: 'a@example.invalid',
        environment_kind: 'local',
        environment_id: 'local',
      },
      {
        event_key: 'e01_b_local_2026',
        source_id: 'src_b_1',
        model: 'claude-sonnet-4-6',
        input_tokens: 1000,
        output_tokens: 200,
        cached_tokens: 0,
        cache_write_tokens: 0,
        total_tokens: 1200,
        timestamp_seconds: Math.floor(localMs(2026, 10, 10, 12, 0, 0) / 1000),
        account_id: 'acc_b',
        account_email: 'b@example.invalid',
        environment_kind: 'local',
        environment_id: 'local',
      },
    ]);

    const verifyScope = async (phase) => {
      const repB = await ledger.queryInsights({ range: '90d', accountId: 'acc_b', environmentId: 'all', nowMs, locale: 'en' });
      assert.deepEqual(repB.meta.available_years, [2026], `${phase}: acc_b years`);
      assert.equal(repB.filters.has_ssh_data, false, `${phase}: acc_b has_ssh_data`);

      const repALocal = await ledger.queryInsights({ range: '90d', accountId: 'acc_a', environmentId: 'local', nowMs, locale: 'en' });
      assert.deepEqual(repALocal.meta.available_years, [2025], `${phase}: acc_a local years`);
      assert.equal(repALocal.filters.has_ssh_data, true, `${phase}: selecting local must keep account-level has_ssh_data=true`);
    };

    await verifyScope('v3-indexed');
  } finally {
    await ledger.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('E02: UsageStatsManager syncs valid legacy JSON baseline & rate locks into SQLite for Insights and Annual Replay', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gb-e02-'));
  const geminiDir = mkdtempSync(join(tmpdir(), 'gb-e02-gem-'));
  const manager = new UsageStatsManager({ geminiDir, stateDir: dir });
  try {
    const ts1 = Math.floor(localMs(2025, 8, 10, 10, 0, 0) / 1000);
    const ts2 = Math.floor(localMs(2026, 9, 12, 12, 0, 0) / 1000);
    writeFileSync(join(dir, 'usage-ledger.json'), JSON.stringify({
      version: 1,
      events: [
        {
          event_key: 'legacy_ev_1',
          model: 'claude-sonnet-4-6',
          input_tokens: 100_000,
          output_tokens: 20_000,
          cached_tokens: 50_000,
          cache_write_tokens: 0,
          total_tokens: 170_000,
          timestamp_seconds: ts1,
          db_file: 'conv1.pb',
        },
        {
          event_key: 'legacy_ev_2',
          model: 'claude-sonnet-4-6',
          input_tokens: 200_000,
          output_tokens: 30_000,
          cached_tokens: 100_000,
          cache_write_tokens: 0,
          total_tokens: 330_000,
          timestamp_seconds: ts2,
          db_file: 'conv2.pb',
        },
      ],
    }), 'utf8');
    writeFileSync(join(dir, 'usage-rate-locks.json'), JSON.stringify({
      version: 1,
      entries: {
        legacy_ev_1: { usd: 0.615, price: { input: 3, output: 15, cached: 0.3 } },
        legacy_ev_2: { usd: 1.08, price: { input: 3, output: 15, cached: 0.3 } },
      },
    }), 'utf8');

    const nowMs = localMs(2026, 11, 15, 12, 0, 0);
    const summary = await manager.getUsageSummary(true);
    const insights = await manager.getInsightsSummary({ range: 'all', locale: 'en', nowMs });
    const annual = await manager.getAnnualReport({ year: 'all_time', locale: 'en', nowMs });
    assert.equal(summary.all_time.totals.request_count, 2);
    assert.equal(insights.meta.total_requests, summary.all_time.totals.request_count);
    assert.equal(annual.totals.total_requests, summary.all_time.totals.request_count);
    assert.ok(insights.meta.total_usd > 1.5, 'legacy locked USD must carry over into SQLite insights');
  } finally {
    await manager.shutdown(1000);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    rmSync(geminiDir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('E03: quota_value unifies ID-only and email-only snapshots/events regardless of arrival order without false multi-account isolation', () => {
  const nowMs = localMs(2026, 11, 10, 12, 0, 0);
  const start1 = Math.floor(localMs(2026, 11, 2, 10, 0, 0) / 1000);
  const start2 = Math.floor(localMs(2026, 11, 4, 10, 0, 0) / 1000);
  const snap1 = makeSnapshot({
    snapshot_key: `id:acc_1|claude|5h|${start1 + 5 * 3600}`,
    account_id: 'acc_1',
    account_email: '',
    account_email_lower: '',
    cycle_start_sec: start1,
    cycle_reset_sec: start1 + 5 * 3600,
    cycle_bucket_sec: start1 + 5 * 3600,
    peak_observed_at: start1 + 4 * 3600,
    first_observed_at: start1 + 60,
    last_observed_at: start1 + 4 * 3600,
    max_used_pct: 50,
    min_remaining_pct: 50,
  });
  const snap2 = makeSnapshot({
    snapshot_key: `email:a@example.invalid|claude|5h|${start2 + 5 * 3600}`,
    account_id: '',
    account_email: 'a@example.invalid',
    account_email_lower: 'a@example.invalid',
    cycle_start_sec: start2,
    cycle_reset_sec: start2 + 5 * 3600,
    cycle_bucket_sec: start2 + 5 * 3600,
    peak_observed_at: start2 + 4 * 3600,
    first_observed_at: start2 + 60,
    last_observed_at: start2 + 4 * 3600,
    max_used_pct: 50,
    min_remaining_pct: 50,
  });
  // Deliberately feed ID-only ev2 BEFORE dual-field ev1 to verify order-invariance
  const ev2 = makeSample({
    timestamp: start2 + 3600,
    account_id: 'acc_1',
    account_email_lower: '',
    usd: 10,
    cache_saved_usd: 0,
  });
  const ev1 = makeSample({
    timestamp: start1 + 3600,
    account_id: 'acc_1',
    account_email_lower: 'a@example.invalid',
    usd: 10,
    cache_saved_usd: 0,
  });

  const repAll = computeInsightsReport([ev2, ev1], [snap1, snap2], { range: '30d', accountId: 'all', nowMs, locale: 'en' });
  const qv = repAll.cards.quota_value.data;
  assert.equal(qv.observed_account_count, 1);
  assert.equal(qv.multi_account_isolated, false);
  assert.equal(qv.status, 'ready');
  assert.equal(qv.series[0].points.length, 2);
  assert.equal(qv.series[0].avg_implied_full_usd, 20);
});

test('E04: 5,005 idle (<10% used) snapshots in window do not evict earlier >=10% valid quota cycles', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gb-e04-'));
  const ledger = new UsageLedger(dir);
  try {
    const nowSec = Math.floor(localMs(2026, 11, 20, 12, 0, 0) / 1000);
    const valid1Start = nowSec - 30 * 86400;
    const valid2Start = nowSec - 28 * 86400;
    await ledger.save([
      {
        event_key: 'e04_ev_1',
        source_id: 'e04_s1',
        model: 'claude-sonnet-4-6',
        input_tokens: 100_000,
        output_tokens: 20_000,
        cached_tokens: 0,
        cache_write_tokens: 0,
        total_tokens: 120_000,
        timestamp_seconds: valid1Start + 3600,
        account_id: 'acc_1',
        account_email: 'dev@example.invalid',
        environment_kind: 'local',
        environment_id: 'local',
      },
      {
        event_key: 'e04_ev_2',
        source_id: 'e04_s2',
        model: 'claude-sonnet-4-6',
        input_tokens: 100_000,
        output_tokens: 20_000,
        cached_tokens: 0,
        cache_write_tokens: 0,
        total_tokens: 120_000,
        timestamp_seconds: valid2Start + 3600,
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
    // Record 2 valid cycles via normal API first to initialize schema
    await ledger.recordQuotaCycleSnapshots([
      {
        snapshot_key: `e04_valid_1`,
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
        cycle_start_sec: valid1Start,
        cycle_reset_sec: valid1Start + 5 * 3600,
        cycle_bucket_sec: valid1Start + 5 * 3600,
        remaining_pct: 50,
        used_pct: 50,
        observed_at: valid1Start + 4 * 3600,
        source: 'live',
      },
      {
        snapshot_key: `e04_valid_2`,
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
        cycle_start_sec: valid2Start,
        cycle_reset_sec: valid2Start + 5 * 3600,
        cycle_bucket_sec: valid2Start + 5 * 3600,
        remaining_pct: 50,
        used_pct: 50,
        observed_at: valid2Start + 4 * 3600,
        source: 'live',
      },
    ]);
    // Bulk-insert 5,005 newer idle (<10%) snapshots directly into SQLite
    const db = new DatabaseSync(ledger.path);
    try {
      const stmt = db.prepare(`
        INSERT INTO quota_cycle_snapshots(
          snapshot_key, account_id, account_email, account_email_lower, subscription_tier,
          environment_kind, environment_id, pool_key, pool_display_name, is_standalone,
          included_subfamilies, excluded_subfamilies, window_kind,
          cycle_start_sec, cycle_reset_sec, cycle_bucket_sec,
          min_remaining_pct, latest_remaining_pct, max_used_pct,
          first_observed_at, last_observed_at, peak_observed_at, observation_count, source
        ) VALUES (?,?,?,?,?,?,?,?,?,0,'[]','[]','5h',?,?,?,97,97,3,?,?,?,1,'live')
      `);
      db.exec('BEGIN IMMEDIATE');
      const baseIdle = nowSec - 20 * 86400;
      for (let i = 0; i < 5005; i++) {
        const s = baseIdle + i * 240;
        const r = s + 5 * 3600;
        stmt.run(`e04_idle_${i}`, 'acc_1', 'dev@example.invalid', 'dev@example.invalid', 'PRO', 'local', 'local', 'claude', 'Claude', s, r, r, s + 10, s + 60, s + 60);
      }
      db.exec('COMMIT');
    } finally {
      db.close();
    }

    const rep = await ledger.queryInsights({ range: '365d', accountId: 'acc_1', nowMs: nowSec * 1000, locale: 'en' });
    assert.equal(rep.cards.quota_value.data.status, 'ready');
    assert.equal(rep.cards.quota_value.data.valid_cycle_count, 2);
    assert.equal(rep.cards.quota_value.data.filtered_low_sample_count, 5005);
    assert.equal(rep.cards.quota_value.data.total_snapshot_count, 5007);
  } finally {
    await ledger.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('E05: compute_value cost_breakdown 4-part cents sum strictly equals total_usd and read_saved - write_premium === net_saved even for micro-amounts', () => {
  const nowMs = localMs(2026, 11, 10, 12, 0, 0);
  const rep1 = computeInsightsReport([
    makeSample({
      usd: 0.016,
      output_usd: 0.004,
      input_usd: 0.004,
      cache_write_usd: 0.004,
      cache_read_usd: 0.004,
      cache_read_saved_usd: 0.004,
      cache_write_premium_usd: 0,
      cache_saved_usd: 0.004,
      priced: true,
    }),
  ], [], { range: '30d', nowMs, locale: 'en' });
  const cv1 = rep1.cards.compute_value.data;
  const cb1 = cv1.cost_breakdown;
  assert.equal(Math.round((cb1.output_usd + cb1.input_usd + cb1.cache_write_usd + cb1.cache_read_usd) * 100), Math.round(cv1.total_usd * 100));
  assert.equal(Math.round((cb1.cache_read_gross_saved_usd - cb1.cache_write_premium_usd) * 100), Math.round(cb1.net_cache_saved_usd * 100));

  // Micro-amount edge case: totalUsd=0.004, readSaved=0.004, writePrem=0 => totalSavedCents=1, must still close without clamping error
  const rep2 = computeInsightsReport([
    makeSample({
      usd: 0.004,
      output_usd: 0.004,
      input_usd: 0,
      cache_write_usd: 0,
      cache_read_usd: 0,
      cache_read_saved_usd: 0.004,
      cache_write_premium_usd: 0,
      cache_saved_usd: 0.004,
      priced: true,
    }),
  ], [], { range: '30d', nowMs, locale: 'en' });
  const cv2 = rep2.cards.compute_value.data;
  const cb2 = cv2.cost_breakdown;
  assert.equal(Math.round((cb2.cache_read_gross_saved_usd - cb2.cache_write_premium_usd) * 100), Math.round(cb2.net_cache_saved_usd * 100));
  assert.ok(cv2.by_model_cost[0].usd > 0, 'micro-spend model entry must retain sub-cent precision');
});

test('E06: Annual Slide 4 bullet_peak_month selects highest USD month from closed monthly array rather than unpriced token-heavy month', () => {
  const nowMs = localMs(2026, 11, 20, 12, 0, 0);
  const rep = computeAnnualReport([
    makeSample({
      timestamp: Math.floor(localMs(2026, 0, 10, 10, 0, 0) / 1000),
      model: 'claude-opus-4-6',
      total_tokens: 200_000,
      usd: 25,
      cache_saved_usd: 0,
      cache_read_saved_usd: 0,
      cache_write_premium_usd: 0,
      priced: true,
    }),
    makeSample({
      timestamp: Math.floor(localMs(2026, 1, 10, 10, 0, 0) / 1000),
      model: 'unpriced-preview',
      total_tokens: 9_000_000,
      usd: 0,
      cache_saved_usd: 0,
      cache_read_saved_usd: 0,
      cache_write_premium_usd: 0,
      priced: false,
    }),
  ], { year: 2026, nowMs, locale: 'en' });
  const slide4 = rep.slides.find(s => s.id === 'compute_alchemy');
  assert.ok(slide4);
  assert.match(slide4.bullets[0], /2026-01/);
  assert.match(slide4.bullets[0], /\$25\.00/);
});

test('E07: negative net cache savings avoids double-negative copy and aligns annual posters (summary + long + slide 8)', () => {
  const nowMs = localMs(2026, 11, 15, 12, 0, 0);
  const ev = makeSample({
    timestamp: Math.floor(localMs(2026, 11, 5, 10, 0, 0) / 1000),
    usd: 4,
    priced: true,
    cache_read_saved_usd: 0,
    cache_write_premium_usd: 1,
    cache_saved_usd: -1,
  });
  const rep = computeInsightsReport([ev], [], { range: '30d', nowMs, locale: 'zh-Hans' });
  assert.doesNotMatch(rep.cards.compute_value.narrative[0], /节省约\s*-/);
  assert.doesNotMatch(rep.cards.compute_value.sub_takeaways?.save_rate ?? '', /压缩至.*\$4\.00/);

  const ann = computeAnnualReport([ev], { year: 2026, nowMs, locale: 'zh-Hans' });
  const shareSvg = renderAnnualSummaryPosterSvg(ann, { theme: 'dark' }).svg;
  const longSvg = renderAnnualLongPosterSvg(ann, { theme: 'dark' }).svg;
  assert.doesNotMatch(shareSvg, /缓存省下[\s\S]{0,160}-\$/);
  assert.match(shareSvg, /缓存净溢价/);
  assert.doesNotMatch(longSvg, /缓存省下[\s\S]{0,160}-\$/);
  assert.doesNotMatch(longSvg, />-\$1\.00<\//);
  assert.match(longSvg, /缓存净溢价/);
});

test('E08: quota_value poster excludes null/severely-partial USD cliffs and falls back to implied_full_tokens when unpriced', () => {
  const nowMs = localMs(2026, 11, 10, 12, 0, 0);
  const s1 = Math.floor(localMs(2026, 11, 2, 10, 0, 0) / 1000);
  const s2 = Math.floor(localMs(2026, 11, 4, 10, 0, 0) / 1000);
  const snaps = [
    makeSnapshot({ snapshot_key: 'e08_1', cycle_start_sec: s1, cycle_reset_sec: s1 + 5 * 3600, cycle_bucket_sec: s1 + 5 * 3600, peak_observed_at: s1 + 4 * 3600, first_observed_at: s1 + 60, last_observed_at: s1 + 4 * 3600 }),
    makeSnapshot({ snapshot_key: 'e08_2', cycle_start_sec: s2, cycle_reset_sec: s2 + 5 * 3600, cycle_bucket_sec: s2 + 5 * 3600, peak_observed_at: s2 + 4 * 3600, first_observed_at: s2 + 60, last_observed_at: s2 + 4 * 3600 }),
  ];
  const unpricedEvs = [
    makeSample({ timestamp: s1 + 3600, model: 'claude-unpriced-preview', total_tokens: 6_000_000, usd: 0, priced: false, cache_saved_usd: 0 }),
    makeSample({ timestamp: s2 + 3600, model: 'claude-unpriced-preview', total_tokens: 8_000_000, usd: 0, priced: false, cache_saved_usd: 0 }),
  ];
  const unpricedReport = computeInsightsReport(unpricedEvs, snaps, { range: '30d', nowMs, locale: 'en' });
  assert.equal(unpricedReport.cards.quota_value.data.status, 'ready');
  const poster = renderInsightCardPosterSvg(unpricedReport, 'quota_value', { theme: 'dark' });
  assert.doesNotMatch(poster.svg, />\$0(?:\.00)?<\//);
  assert.match(poster.svg, /Tokens/);
});

test('E09: 04:20 call on first day preserves 23:40 previous-night continuity (insights + annual), guards <5 calls chronotype, and aligns 22:00 persona', () => {
  const localTs = (y, m, d, hh, mm) => Math.floor(new Date(y, m - 1, d, hh, mm, 0, 0).getTime() / 1000);
  const nowMs = localTs(2026, 12, 30, 12, 0) * 1000; // 30d window starts 2026-12-01 00:00 local
  const evs = [
    makeSample({ timestamp: localTs(2026, 11, 30, 23, 40) }),
    makeSample({ timestamp: localTs(2026, 12, 1, 4, 20) }),
  ];
  const r30 = computeInsightsReport(evs, [], { range: '30d', nowMs, locale: 'en' });
  const r90 = computeInsightsReport(evs, [], { range: '90d', nowMs, locale: 'en' });
  assert.equal(r30.cards.coding_rhythm.data.latest_night_time, '04:20');
  assert.equal(r30.cards.coding_rhythm.data.latest_night_time, r90.cards.coding_rhythm.data.latest_night_time);
  assert.equal(r30.cards.coding_rhythm.data.chronotype_id, 'daylight_cadence', '<5 calls must not lock extreme chronotype');

  // Annual report Jan 1 04:20 continuity with Dec 31 23:40
  const annEvs = [
    makeSample({ timestamp: localTs(2025, 12, 31, 23, 40) }),
    makeSample({ timestamp: localTs(2026, 1, 1, 4, 20) }),
  ];
  const ann = computeAnnualReport(annEvs, { year: 2026, nowMs, locale: 'en' });
  const rhythmSlide = ann.slides.find(s => s.id === 'rhythm_and_depth');
  assert.equal(rhythmSlide?.data?.latest_night_time, '04:20');

  // 22:00 peak hour should map to Evening Sprinter, not Night Architect (23:00-04:59)
  const eveEvs = Array.from({ length: 6 }, (_, i) => makeSample({ timestamp: localTs(2026, 6, 1 + i, 22, 15) }));
  const ann22 = computeAnnualReport(eveEvs, { year: 2026, nowMs, locale: 'en' });
  const rhythm22 = renderAnnualSlidePosterSvg(ann22, 'rhythm_and_depth', { theme: 'dark' }).svg;
  assert.match(rhythm22, /Evening Sprinter/);
  assert.doesNotMatch(rhythm22, /Night Architect/);
});

test('E10: past-year AnnualReport preserves real generation timestamp in generated_at', () => {
  const nowMs = localMs(2026, 11, 9, 12, 0, 0);
  const rep = computeAnnualReport([
    makeSample({ timestamp: Math.floor(localMs(2025, 5, 1, 10, 0, 0) / 1000) }),
  ], { year: 2025, nowMs, locale: 'en' });
  assert.equal(rep.generated_at, Math.floor(nowMs / 1000));
});

test('E11: computeEventCacheMetrics scales cache_read_saved_usd and cache_write_premium_usd consistently with lockedUsd', () => {
  const zeroLocked = computeEventCacheMetrics(10_000, 2_000, 100_000, 0, { input: 3, output: 15, cached: 0.3 }, 0);
  assert.equal(zeroLocked.cache_read_saved_usd, 0);
  assert.equal(zeroLocked.cache_saved_usd, 0);
  const halfLocked = computeEventCacheMetrics(0, 0, 1_000_000, 0, { input: 3, output: 15, cached: 0.3 }, 0.15);
  assert.ok(Math.abs(halfLocked.cache_read_usd + halfLocked.cache_read_saved_usd - 1.5) < 1e-9);
});

test('E12: macOS InsightDetailSheet model_mix evolution slices suffix(16), respects has_other_trend_series, and avoids <100% inflation', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const swiftSrc = [
    readFileSync(join(root, 'native/InsightDetailSheet.swift'), 'utf8'),
    readFileSync(join(root, 'native/Sheets/InsightDetail/InsightDetailControllerOps2.swift'), 'utf8'),
    readFileSync(join(root, 'native/Sheets/InsightDetail/InsightDetailChartDraw1.swift'), 'utf8'),
  ].join('\n');
  assert.match(swiftSrc, /\.suffix\(16\)/);
  assert.match(swiftSrc, /has_other_trend_series/);
  assert.match(swiftSrc, /max\(100\.0,\s*tot\)/);
});

test('readQuotaCycleSnapshotsForInsights parity: dual-identity, legacy empty-account_id, emailConflict, anonymous, useIndex=false, truncation, and v2 event_index', () => {
  const nowSec = 1780000000;
  const baseStart = nowSec - 20 * 86400;

  const insertSnapRow = (db, {
    key,
    aid = '',
    email = '',
    start,
    reset = start + 5 * 3600,
    peak = reset - 60,
    maxUsed = 60,
  }) => {
    db.prepare(`
      INSERT INTO quota_cycle_snapshots(
        snapshot_key, account_id, account_email, account_email_lower,
        subscription_tier, environment_kind, environment_id,
        pool_key, pool_display_name, is_standalone,
        included_subfamilies, excluded_subfamilies, window_kind,
        cycle_start_sec, cycle_reset_sec, cycle_bucket_sec,
        min_remaining_pct, latest_remaining_pct, max_used_pct,
        first_observed_at, last_observed_at, peak_observed_at,
        observation_count, source
      ) VALUES (?, ?, ?, ?, 'PRO', 'local', 'local', 'claude', 'Claude', 0, '[]', '[]', '5h', ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'live')
    `).run(key, aid, email, email.toLowerCase(), start, reset, reset, 100 - maxUsed, 100 - maxUsed, maxUsed, start + 60, peak, peak);
  };

  // 1) v3 ledger parity across identity modes, emailConflict, anonymous, winEnd < winStart, and maxMatchedRows
  const v3Db = new DatabaseSync(':memory:');
  try {
    v3Db.exec(V3_EVENTS_TABLE_SQL);
    for (const sql of V3_SECONDARY_TABLES_SQL) v3Db.exec(sql);
    for (const sql of V3_INDEXES_AND_TRIGGERS_SQL) v3Db.exec(sql);
    v3Db.exec('PRAGMA user_version = 3;');

    const insertEv = v3Db.prepare(`
      INSERT INTO events(
        event_key, timestamp, account_id, account_email, account_email_lower,
        model, total_tokens, is_synthetic, is_superseded
      ) VALUES (?, ?, ?, ?, ?, 'claude-opus-4-6', 1000, ?, 0)
    `);
    const s1 = baseStart + 1 * 86400;
    const s2 = baseStart + 2 * 86400;
    const s3 = baseStart + 3 * 86400;
    const s4 = baseStart + 4 * 86400;
    const s5 = baseStart + 5 * 86400;
    const s6 = baseStart + 6 * 86400;
    const s7 = baseStart + 7 * 86400;
    const s8 = baseStart + 8 * 86400;

    // Dual-identity direct ID match
    insertEv.run('ev_1', s1 + 1800, 'acc_a', 'a@example.invalid', 'a@example.invalid', 0);
    insertSnapRow(v3Db, { key: 'snap_dual_id', aid: 'acc_a', email: 'a@example.invalid', start: s1 });

    // Dual-identity legacy empty-account_id fallback match
    insertEv.run('ev_2', s2 + 1800, '', 'b@example.invalid', 'b@example.invalid', 0);
    insertSnapRow(v3Db, { key: 'snap_dual_legacy', aid: 'acc_b', email: 'b@example.invalid', start: s2 });

    // Conflicting email (shared by acc_c1 & acc_c2): must NOT match legacy empty-ID event
    insertEv.run('ev_3_legacy', s3 + 1800, '', 'shared@example.invalid', 'shared@example.invalid', 0);
    insertSnapRow(v3Db, { key: 'snap_conflict_miss', aid: 'acc_c1', email: 'shared@example.invalid', start: s3 });

    // Conflicting email with matching account_id MUST match
    insertEv.run('ev_4_id', s4 + 1800, 'acc_c1', 'shared@example.invalid', 'shared@example.invalid', 0);
    insertSnapRow(v3Db, { key: 'snap_conflict_hit', aid: 'acc_c1', email: 'shared@example.invalid', start: s4 });

    // Anonymous snapshot matching anonymous event
    insertEv.run('ev_5_anon', s5 + 1800, '', '', '', 0);
    insertSnapRow(v3Db, { key: 'snap_anon_hit', aid: '', email: '', start: s5 });

    // Synthetic-only event must NOT match
    insertEv.run('ev_6_synth', s6 + 1800, 'acc_synth', 'synth@example.invalid', 'synth@example.invalid', 1);
    insertSnapRow(v3Db, { key: 'snap_synth_miss', aid: 'acc_synth', email: 'synth@example.invalid', start: s6 });

    // Invalid window (winEnd < winStart) must be skipped even if an event exists
    insertEv.run('ev_7', s7 + 1800, 'acc_a', 'a@example.invalid', 'a@example.invalid', 0);
    insertSnapRow(v3Db, { key: 'snap_invalid_win', aid: 'acc_a', email: 'a@example.invalid', start: s7, peak: s7 - 300 });

    // Snapshot with event only for a different account: misses in useIndex=true, matches in useIndex=false
    insertEv.run('ev_8_other', s8 + 1800, 'acc_other', 'other@example.invalid', 'other@example.invalid', 0);
    insertSnapRow(v3Db, { key: 'snap_other_acc', aid: 'acc_a', email: 'a@example.invalid', start: s8 });

    const identityPairs = [
      ['acc_a', 'a@example.invalid'],
      ['acc_b', 'b@example.invalid'],
      ['acc_c1', 'shared@example.invalid'],
      ['acc_c2', 'shared@example.invalid'],
    ];

    const matchedV3 = readQuotaCycleSnapshotsForInsights(
      v3Db,
      { sinceResetExclusiveSec: baseStart, maxCycleStartSec: nowSec + 1, maxObservedAtSec: nowSec + 1, minUsedPct: 10, limit: 5000 },
      nowSec + 1,
      true,
      identityPairs,
    );
    assert.deepEqual(
      matchedV3.map((r) => r.snapshot_key),
      ['snap_dual_id', 'snap_dual_legacy', 'snap_conflict_hit', 'snap_anon_hit'],
    );

    // maxMatchedRows truncation preserves newest snapshots in descending order before final ascending sort
    const truncated = readQuotaCycleSnapshotsForInsights(
      v3Db,
      { sinceResetExclusiveSec: baseStart, maxCycleStartSec: nowSec + 1, maxObservedAtSec: nowSec + 1, minUsedPct: 10, limit: 2 },
      nowSec + 1,
      true,
      identityPairs,
    );
    assert.deepEqual(
      truncated.map((r) => r.snapshot_key),
      ['snap_conflict_hit', 'snap_anon_hit'],
    );

    // useIndex = false fallback time-only mode matches snap_other_acc and snap_conflict_miss too
    const fallbackMatched = readQuotaCycleSnapshotsForInsights(
      v3Db,
      { sinceResetExclusiveSec: baseStart, maxCycleStartSec: nowSec + 1, maxObservedAtSec: nowSec + 1, minUsedPct: 10, limit: 5000 },
      nowSec + 1,
      false,
      identityPairs,
    );
    assert.deepEqual(
      fallbackMatched.map((r) => r.snapshot_key),
      ['snap_dual_id', 'snap_dual_legacy', 'snap_conflict_miss', 'snap_conflict_hit', 'snap_anon_hit', 'snap_synth_miss', 'snap_other_acc'],
    );
  } finally {
    v3Db.close();
  }

  // 2) v2 event_index ledger compatibility (no v3 events table)
  const v2Db = new DatabaseSync(':memory:');
  try {
    v2Db.exec(`
      CREATE TABLE event_index(
        event_key TEXT PRIMARY KEY,
        timestamp INTEGER NOT NULL,
        last_seq INTEGER NOT NULL DEFAULT 0,
        account_id TEXT NOT NULL DEFAULT '',
        account_email TEXT NOT NULL DEFAULT '',
        account_email_lower TEXT NOT NULL DEFAULT '',
        account_confidence TEXT NOT NULL DEFAULT 'unknown',
        env_kind TEXT NOT NULL DEFAULT 'local',
        env_id TEXT NOT NULL DEFAULT 'local',
        env_label TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL,
        thinking_effort TEXT NOT NULL DEFAULT '',
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cached_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        streaming_duration_seconds REAL,
        ttft_seconds REAL,
        source_id TEXT NOT NULL DEFAULT '',
        db_file TEXT NOT NULL DEFAULT '',
        legacy_event_key TEXT NOT NULL DEFAULT '',
        is_synthetic INTEGER NOT NULL DEFAULT 0,
        trajectory_id TEXT NOT NULL DEFAULT '',
        generation_index INTEGER,
        execution TEXT NOT NULL DEFAULT '',
        account_type TEXT NOT NULL DEFAULT 'unknown',
        timestamp_kind TEXT NOT NULL DEFAULT '',
        turn_index INTEGER,
        turn_active_seconds REAL,
        turn_tool_calls INTEGER
      );
    `);
    v2Db.exec(
      "CREATE TABLE IF NOT EXISTS quota_cycle_snapshots(snapshot_key TEXT PRIMARY KEY, account_id TEXT NOT NULL DEFAULT '', account_email TEXT NOT NULL DEFAULT '', account_email_lower TEXT NOT NULL DEFAULT '', subscription_tier TEXT NOT NULL DEFAULT '', environment_kind TEXT NOT NULL DEFAULT 'local', environment_id TEXT NOT NULL DEFAULT 'local', pool_key TEXT NOT NULL, pool_display_name TEXT NOT NULL DEFAULT '', is_standalone INTEGER NOT NULL DEFAULT 0, included_subfamilies TEXT NOT NULL DEFAULT '[]', excluded_subfamilies TEXT NOT NULL DEFAULT '[]', window_kind TEXT NOT NULL, cycle_start_sec INTEGER NOT NULL, cycle_reset_sec INTEGER NOT NULL, cycle_bucket_sec INTEGER NOT NULL, min_remaining_pct REAL NOT NULL, latest_remaining_pct REAL NOT NULL, max_used_pct REAL NOT NULL, first_observed_at INTEGER NOT NULL, last_observed_at INTEGER NOT NULL, peak_observed_at INTEGER NOT NULL, observation_count INTEGER NOT NULL DEFAULT 1, source TEXT NOT NULL DEFAULT 'live');",
    );
    v2Db.exec('PRAGMA user_version = 2;');

    const insertIdx = v2Db.prepare(`
      INSERT INTO event_index(
        event_key, timestamp, account_id, account_email, account_email_lower,
        model, total_tokens, is_synthetic
      ) VALUES (?, ?, ?, ?, ?, 'claude-opus-4-6', 1000, ?)
    `);
    const v2s1 = baseStart + 1 * 86400;
    const v2s2 = baseStart + 2 * 86400;
    const v2s3 = baseStart + 3 * 86400;

    insertIdx.run('v2_ev_1', v2s1 + 1800, 'acc_v2', 'v2@example.invalid', 'v2@example.invalid', 0);
    insertIdx.run('v2_ev_legacy', v2s2 + 1800, '', 'v2legacy@example.invalid', 'v2legacy@example.invalid', 0);
    insertIdx.run('v2_ev_synth', v2s3 + 1800, 'acc_v2', 'v2@example.invalid', 'v2@example.invalid', 1);

    insertSnapRow(v2Db, { key: 'v2_snap_id', aid: 'acc_v2', email: 'v2@example.invalid', start: v2s1 });
    insertSnapRow(v2Db, { key: 'v2_snap_legacy', aid: 'acc_v2_leg', email: 'v2legacy@example.invalid', start: v2s2 });
    insertSnapRow(v2Db, { key: 'v2_snap_synth_only', aid: 'acc_v2', email: 'v2@example.invalid', start: v2s3 });

    const matchedV2 = readQuotaCycleSnapshotsForInsights(
      v2Db,
      { sinceResetExclusiveSec: baseStart, maxCycleStartSec: nowSec + 1, maxObservedAtSec: nowSec + 1, minUsedPct: 10, limit: 5000 },
      nowSec + 1,
      true,
      [
        ['acc_v2', 'v2@example.invalid'],
        ['acc_v2_leg', 'v2legacy@example.invalid'],
      ],
    );
    assert.deepEqual(
      matchedV2.map((r) => r.snapshot_key),
      ['v2_snap_id', 'v2_snap_legacy'],
    );
  } finally {
    v2Db.close();
  }
});
