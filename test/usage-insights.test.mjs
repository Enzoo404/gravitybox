import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  DEEP_THINKING_EFFORTS,
  INSIGHT_CARD_ORDER,
  LogTtftHistogram,
  buildShortModelName,
  computeEventCacheMetrics,
  computeEventCacheSavedUsd,
  computeInsightsReport,
  modelMatchesInsightQuotaPool,
  resolveSessionKey,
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
  const nowMs = Date.UTC(2026, 11, 5, 16, 0, 0);
  const c1Start = Math.floor(Date.UTC(2026, 11, 1, 10, 0, 0) / 1000);
  const c1Peak = c1Start + 2 * 3600;
  const c1Reset = c1Start + 5 * 3600;

  const c2Start = Math.floor(Date.UTC(2026, 11, 3, 10, 0, 0) / 1000);
  const c2Peak = c2Start + 2 * 3600;
  const c2Reset = c2Start + 5 * 3600;

  const cLowStart = Math.floor(Date.UTC(2026, 11, 4, 10, 0, 0) / 1000);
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
        timestamp: Math.floor(Date.UTC(2026, 11, 2, 10 + i, 15, 0) / 1000),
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
        timestamp: Math.floor(Date.UTC(2026, 11, 4, 11 + i, 0, 0) / 1000),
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
    makeSample({ account_email_lower: secretEmail, timestamp: Math.floor(Date.UTC(2026, 11, 5, 11, 0, 0) / 1000), model: 'claude-sonnet-4-6', env_kind: 'local', env_id: 'local', usd: 1.0, cache_saved_usd: 0.2, source_id: 's4' }),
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
  assert.equal(cardsJson.includes('4:5'), false, 'deprecated 4:5 poster copy must be purged');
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
  assert.equal(enReport.cards.dev_profile.data.archetype_title, 'Multi-Host Engineer');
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
  const nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);
  const t1 = Math.floor(Date.UTC(2026, 11, 1, 10, 0, 0) / 1000);
  const t2 = Math.floor(Date.UTC(2026, 11, 3, 10, 0, 0) / 1000);
  const t3 = Math.floor(Date.UTC(2026, 11, 5, 10, 0, 0) / 1000);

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
  assert.ok(velRep.cards.token_velocity.sparkline.every(v => v > 0), 'sparkline must drop null buckets instead of plotting 0 cliffs');

  // High-volume workhorse models (e.g. Neon) must never be crowded out of token_velocity.by_model by tiny-sample faster variants
  const manyModelEvents = [
    ...Array.from({ length: 40 }, (_, i) => makeSample({ timestamp: localTs(2026, 12, 1, 10, i % 59), model: 'gemini-4-neon', output_tokens: 1_500, streaming_duration_seconds: 10, ttft_seconds: 2.5 })),
    ...Array.from({ length: 4 }, (_, i) => makeSample({ timestamp: localTs(2026, 12, 1, 11, i), model: 'fast-variant-1', output_tokens: 6_000, streaming_duration_seconds: 10, ttft_seconds: 1.0 })),
    ...Array.from({ length: 4 }, (_, i) => makeSample({ timestamp: localTs(2026, 12, 1, 12, i), model: 'fast-variant-2', output_tokens: 5_500, streaming_duration_seconds: 10, ttft_seconds: 1.1 })),
    ...Array.from({ length: 4 }, (_, i) => makeSample({ timestamp: localTs(2026, 12, 1, 13, i), model: 'fast-variant-3', output_tokens: 5_000, streaming_duration_seconds: 10, ttft_seconds: 1.2 })),
    ...Array.from({ length: 4 }, (_, i) => makeSample({ timestamp: localTs(2026, 12, 1, 14, i), model: 'fast-variant-4', output_tokens: 4_500, streaming_duration_seconds: 10, ttft_seconds: 1.3 })),
    ...Array.from({ length: 4 }, (_, i) => makeSample({ timestamp: localTs(2026, 12, 1, 15, i), model: 'fast-variant-5', output_tokens: 4_200, streaming_duration_seconds: 10, ttft_seconds: 1.4 })),
    ...Array.from({ length: 4 }, (_, i) => makeSample({ timestamp: localTs(2026, 12, 1, 16, i), model: 'fast-variant-6', output_tokens: 4_000, streaming_duration_seconds: 10, ttft_seconds: 1.5 })),
    ...Array.from({ length: 4 }, (_, i) => makeSample({ timestamp: localTs(2026, 12, 1, 17, i), model: 'fast-variant-7', output_tokens: 3_800, streaming_duration_seconds: 10, ttft_seconds: 1.6 })),
    ...Array.from({ length: 4 }, (_, i) => makeSample({ timestamp: localTs(2026, 12, 1, 18, i), model: 'fast-variant-8', output_tokens: 3_600, streaming_duration_seconds: 10, ttft_seconds: 1.7 })),
  ];
  const manyRep = computeInsightsReport(manyModelEvents, [], { range: '30d', nowMs: localTs(2026, 12, 5, 12, 0) * 1000, locale: 'zh-Hans' });
  const manyByModel = manyRep.cards.token_velocity.data.by_model;
  assert.ok(manyByModel.some(m => m.model === 'gemini-4-neon'), 'high-sample workhorse model must be retained in by_model');
  assert.ok(manyByModel.some(m => m.model === 'fast-variant-1'), 'fastest reliable model must also be retained in by_model');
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

    const nowSec = Math.floor(Date.UTC(2026, 11, 5, 14, 0, 0) / 1000);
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

    // Backfill event_index v2 to completion and verify PRAGMA user_version remains strictly 2 AND new columns are populated
    let bf = { done: false, ready: false };
    for (let step = 0; step < 10 && !bf.done; step++) {
      bf = await ledger.backfillEventIndexStep({ batchSize: 100, timeBudgetMs: 2000 });
    }
    assert.equal(bf.ready, true);
    const db = new DatabaseSync(ledger.path, { readOnly: true });
    try {
      assert.equal(Number(db.prepare('PRAGMA user_version').get()?.user_version), 2);
      const cols = new Set(db.prepare('PRAGMA table_info(event_index)').all().map(r => r.name));
      for (const col of ['trajectory_id', 'generation_index', 'execution', 'account_type']) {
        assert.ok(cols.has(col), `event_index must have column ${col}`);
      }
      const row = db.prepare('SELECT trajectory_id, generation_index, execution, account_type FROM event_index WHERE event_key = ?').get('ev_1');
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
    rmSync(dir, { recursive: true, force: true });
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
    rmSync(dir, { recursive: true, force: true });
    rmSync(geminiDir, { recursive: true, force: true });
  }
});

test('A02/A03/A04/A05 audit credibility regressions: ongoing cycle isolation, signed cache baseline, scoped 513-turn sessions, and sparse-sample guards', () => {
  const makeEvent = (timestamp, overrides = {}) => makeSample({ timestamp, ...overrides });
  const nowMs = Date.UTC(2026, 10, 15, 12, 0, 0);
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
  const d1 = Math.floor(Date.UTC(2026, 10, 10, 10, 0, 0) / 1000);
  const d2 = Math.floor(Date.UTC(2026, 10, 11, 10, 0, 0) / 1000);
  const d3 = Math.floor(Date.UTC(2026, 10, 12, 10, 0, 0) / 1000);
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
    makeEvent(Math.floor(Date.UTC(2026, 9, 1, 12, 0, 0) / 1000), {
      model: 'gemini-3-pro',
      input_tokens: 1000,
      cached_tokens: 9000,
      output_tokens: 1200,
      total_tokens: 11200,
      streaming_duration_seconds: 10,
    }),
    makeEvent(Math.floor(Date.UTC(2026, 10, 10, 12, 0, 0) / 1000), {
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
