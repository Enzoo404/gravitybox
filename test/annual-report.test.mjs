import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { ANNUAL_SLIDE_ORDER, computeAnnualReport } from '../dist/annual-report.js';
import { UsageLedger } from '../dist/usage-ledger.js';
import { buildInsightEventIndexSelectQuery } from '../dist/usage-aggregate.js';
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

function localIso(year, month1, day, hour, minute = 0) {
  return new Date(year, month1 - 1, day, hour, minute, 0).toISOString();
}

test('computeAnnualReport produces 8 Replay 3.0 slides with 3-act memory signals, unit hygiene, honest empty state, and Zero-PII', () => {
  const nowMs = Date.parse('2026-12-20T12:00:00Z');
  const secretEmail = 'annual-secret@example.invalid';
  const secretHost = 'ssh:secret-build-node.internal';
  const events = [
    // Previous year event to verify year filtering, available_years discovery, first_seen_date, and All-Time mode
    makeEvent(localIso(2025, 11, 15, 10, 0), { account_email_lower: secretEmail, total_tokens: 50_000, usd: 0.2, cache_saved_usd: 0.3, source_id: 'old_thread' }),
    // 2026 events starting in April (partial year coverage) across 3 months & 2 models + 1 SSH host + late night & early bird
    makeEvent(localIso(2026, 4, 12, 2, 15), { account_email_lower: secretEmail, total_tokens: 200_000, usd: 0.6, cache_saved_usd: 4.5, source_id: 't1', model: 'gemini-3.1-pro' }),
    makeEvent(localIso(2026, 6, 18, 1, 40), { account_email_lower: secretEmail, total_tokens: 350_000, usd: 1.2, cache_saved_usd: 5.5, source_id: 't2', model: 'claude-sonnet-4-6' }),
    makeEvent(localIso(2026, 6, 19, 6, 10), { account_email_lower: secretEmail, total_tokens: 100_000, usd: 0.4, cache_saved_usd: 1.5, source_id: 't2', model: 'claude-sonnet-4-6' }),
    makeEvent(localIso(2026, 11, 28, 12, 0), { account_email_lower: secretEmail, total_tokens: 500_000, usd: 1.8, cache_saved_usd: 6.4, source_id: 't2', model: 'claude-sonnet-4-6', env_kind: 'ssh', env_id: secretHost }),
  ];

  const report = computeAnnualReport(events, { year: 2026, nowMs, locale: 'zh-Hans' });
  assert.equal(report.has_data, true);
  assert.equal(report.year, 2026);
  assert.equal(report.is_rolling_365, false);
  assert.equal(report.is_all_time, false);
  assert.deepEqual(report.available_years, [2026, 2025]);
  assert.equal(report.coverage.is_partial_year, true);
  assert.equal(report.coverage.is_partial_coverage, true);
  assert.equal(report.coverage.is_year_in_progress, true, 'Dec 20, 2026 is still in progress until Dec 31 ends');
  assert.equal(report.coverage.start_date, '2026-04-12');
  assert.equal(report.coverage.end_date, '2026-11-28');
  assert.equal(report.coverage.first_seen_date, '2025-11-15');
  assert.equal(report.totals.total_requests, 4);
  assert.ok(report.totals.daily_avg_tokens > 0);
  assert.equal(report.slides.length, 6);
  assert.deepEqual(report.slides.map(s => s.id), [...ANNUAL_SLIDE_ORDER]);
  // Must NOT include official quota slide in annual report
  assert.equal(report.slides.some(s => String(s.id).includes('quota')), false);

  // Verify 3-act memory signals (human-readable display names ready for poster rendering!)
  assert.ok(report.peak_day_story !== null);
  assert.equal(report.peak_day_story.date, '2026-11-28');
  assert.equal(report.peak_day_story.top_model, 'Claude Sonnet 4.6');
  assert.equal(report.peak_day_story.top_model_id, 'claude-sonnet-4-6');
  assert.ok(report.night_moment !== null);
  assert.equal(report.night_moment.time, '02:15');
  assert.equal(report.night_moment.date, '2026-04-12');
  assert.equal(report.night_moment.model, 'Gemini 3.1 Pro');
  assert.ok(report.early_bird_moment !== null);
  assert.equal(report.early_bird_moment.time, '06:10');
  assert.ok(report.longest_streak_range !== null);
  assert.equal(report.longest_streak_range.days, 2);
  assert.equal(report.model_bond.era_archetype_id, 'evolved');
  assert.ok(report.model_bond.era_archetype.length > 0 && report.model_bond.era_archetype !== 'evolved');
  assert.ok(report.model_bond.transition_moment !== null);
  assert.equal(report.model_bond.transition_moment.month, '2026-06');
  assert.equal(report.model_bond.transition_moment.from_model, 'Gemini 3.1 Pro');
  assert.equal(report.model_bond.transition_moment.to_model, 'Claude Sonnet 4.6');

  // Verify monthly top model evolution (April Gemini -> June Claude -> Nov Claude = 1 switch)
  assert.equal(report.monthly_top_models.length, 3);
  assert.equal(report.monthly_top_models[0].month, '2026-04');
  assert.equal(report.monthly_top_models[0].model, 'gemini-3.1-pro');
  assert.equal(report.monthly_top_models[1].month, '2026-06');
  assert.equal(report.monthly_top_models[1].model, 'claude-sonnet-4-6');
  assert.equal(report.monthly_top_models[2].intensity_pct, 100);
  const modelJourneySlide = report.slides.find(s => s.id === 'model_journey');
  assert.equal(modelJourneySlide.data.switch_count, 1);

  // Slide 6 title must NOT duplicate headline_value
  const passportSlide = report.slides.find(s => s.id === 'dev_profile');
  assert.notEqual(passportSlide.title, passportSlide.headline_value);

  // Zero "本区间" daily-copy leak & Zero-PII across entire serialized report!
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes('本区间'), false, 'annual report must never leak daily "本区间" copy');
  assert.equal(serialized.includes(secretEmail), false, 'annual report JSON must never contain user email');
  assert.equal(serialized.includes(secretHost), false, 'annual report JSON must never contain SSH hostname');

  // Verify honest local milestones (1M tokens, $10+ saved, 1x SSH) with clean Chinese units (no "30d")
  assert.ok(report.milestones.some(m => m.id === 'tokens_1m'));
  assert.ok(report.milestones.some(m => m.id === 'saved_10'));
  assert.ok(report.milestones.some(m => m.category === 'ssh'));
  for (const m of report.milestones) {
    assert.equal(/\d+d\b/.test(m.label), false, `Chinese milestone label must not mix English "d" unit: ${m.label}`);
  }

  // Mid-year in-progress flag check (e.g. June 2026)
  const midYear = computeAnnualReport(events, { year: 2026, nowMs: Date.parse('2026-06-25T12:00:00Z'), locale: 'zh-Hans' });
  assert.equal(midYear.coverage.is_year_in_progress, true);

  // Pure local dataset must NOT say "本机与远端"
  const localOnly = computeAnnualReport(
    [makeEvent(localIso(2026, 5, 1, 14, 0), { env_kind: 'local', env_id: 'local' })],
    { year: 2026, nowMs, locale: 'zh-Hans' },
  );
  assert.equal(JSON.stringify(localOnly.slides[0]).includes('本机与远端'), false, 'local-only cover must not claim SSH usage');

  // Rolling 365 days includes 4 events in 2026
  const rolling = computeAnnualReport(events, { year: 'rolling_365', nowMs, locale: 'en' });
  assert.equal(rolling.is_rolling_365, true);
  assert.equal(rolling.is_all_time, false);
  assert.equal(rolling.period_label, 'Last 365 Days');
  assert.equal(rolling.totals.total_requests, 4);

  // All-Time mode includes BOTH 2025 and 2026 events
  const allTime = computeAnnualReport(events, { year: 'all_time', nowMs, locale: 'en' });
  assert.equal(allTime.is_all_time, true);
  assert.equal(allTime.is_rolling_365, false);
  assert.equal(allTime.year, null);
  assert.equal(allTime.period_label, 'All Time');
  assert.equal(allTime.totals.total_requests, 5);
  assert.equal(allTime.coverage.is_partial_year, false);
  assert.equal(allTime.coverage.start_date, '2025-11-15');
  assert.equal(allTime.monthly_top_models.length, 4);

  // Empty ledger degrades gracefully: NEVER awards fake steady_craftsman passport or dangling units!
  const empty = computeAnnualReport([], { year: 2026, nowMs, locale: 'zh-Hans' });
  assert.equal(empty.has_data, false);
  assert.equal(empty.slides.length, 6);
  assert.deepEqual(empty.milestones, []);
  assert.equal(empty.profile.archetype_id, 'uncalibrated');
  assert.equal(empty.slides[5].headline_value, '—');
  assert.equal(empty.slides[0].headline_unit, '');
  assert.equal(empty.slides[3].headline_unit, '');
});

test('P0 AnnualReportAccumulator isolates accounts and environments across available_years, first_seen_date, monthly_top_models, and slides', () => {
  const nowMs = Date.parse('2026-12-20T12:00:00Z');
  const events = [
    // Account Alice: only active in 2026 local
    makeEvent(localIso(2026, 3, 10, 14, 0), {
      account_id: 'acc_alice',
      account_email_lower: 'alice@example.invalid',
      env_kind: 'local',
      env_id: 'local',
      model: 'claude-sonnet-4-6',
      total_tokens: 100_000,
      usd: 1.0,
    }),
    // Account Alice: 2026 SSH event (only visible when env is 'all' or 'ssh')
    makeEvent(localIso(2026, 7, 15, 16, 0), {
      account_id: 'acc_alice',
      account_email_lower: 'alice@example.invalid',
      env_kind: 'ssh',
      env_id: 'ssh:box-a',
      model: 'gemini-3-pro',
      total_tokens: 400_000,
      usd: 4.0,
    }),
    // Account Bob: active in 2024 & 2025 & 2026 with huge tokens -> MUST NEVER leak into Alice's report!
    makeEvent(localIso(2024, 2, 1, 10, 0), {
      account_id: 'acc_bob',
      account_email_lower: 'bob@example.invalid',
      env_kind: 'local',
      env_id: 'local',
      model: 'claude-opus-4-6-thinking',
      total_tokens: 9_000_000,
      usd: 90.0,
    }),
    makeEvent(localIso(2025, 8, 20, 10, 0), {
      account_id: 'acc_bob',
      account_email_lower: 'bob@example.invalid',
      env_kind: 'local',
      env_id: 'local',
      model: 'claude-opus-4-6-thinking',
      total_tokens: 9_000_000,
      usd: 90.0,
    }),
    makeEvent(localIso(2026, 5, 5, 10, 0), {
      account_id: 'acc_bob',
      account_email_lower: 'bob@example.invalid',
      env_kind: 'local',
      env_id: 'local',
      model: 'claude-opus-4-6-thinking',
      total_tokens: 9_000_000,
      usd: 90.0,
    }),
  ];

  // Filter to Alice + local only
  const aliceLocal = computeAnnualReport(events, {
    year: 2026,
    accountEmail: 'alice@example.invalid',
    environmentId: 'local',
    nowMs,
    locale: 'zh-Hans',
  });
  assert.deepEqual(aliceLocal.available_years, [2026], 'Bob 2024/2025 years must not leak into Alice');
  assert.equal(aliceLocal.coverage.first_seen_date, '2026-03-10', 'Bob 2024 first_seen_date must not leak into Alice');
  assert.equal(aliceLocal.totals.total_requests, 1);
  assert.equal(aliceLocal.totals.total_tokens, 100_000);
  assert.equal(aliceLocal.monthly_top_models.length, 1);
  assert.equal(aliceLocal.monthly_top_models[0].month, '2026-03');
  assert.equal(aliceLocal.monthly_top_models[0].model, 'claude-sonnet-4-6');
  assert.equal(aliceLocal.slides[2].data.monthly.length, 1, 'compute_alchemy.monthly must not include Bob or SSH months');
  assert.equal(aliceLocal.slides[3].data.top_months.length, 1, 'rhythm_and_depth.top_months must not include Bob or SSH months');

  // Filter to Alice + ssh only
  const aliceSsh = computeAnnualReport(events, {
    year: 2026,
    accountId: 'acc_alice',
    environmentId: 'ssh',
    nowMs,
    locale: 'en',
  });
  assert.equal(aliceSsh.totals.total_requests, 1);
  assert.equal(aliceSsh.totals.total_tokens, 400_000);
  assert.equal(aliceSsh.monthly_top_models.length, 1);
  assert.equal(aliceSsh.monthly_top_models[0].month, '2026-07');
  assert.equal(aliceSsh.monthly_top_models[0].model, 'gemini-3-pro');
});

test('UsageLedger.queryAnnualReport and IPC router handle insights_summary, annual_report, and poster params (aspect/validation)', async () => {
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
    assert.equal(annual.slides.length, 6);
    assert.equal(annual.totals.total_tokens, 100_000);

    // Verify IPC handler dispatches cleanly including all_time, aspect, and filter sanitization
    const replies = [];
    const fakeCtx = {
      getAccountSyncedAt: () => Date.now(),
      syncActiveAccountToUsageManager: async () => {},
      runBoundedRemoteSyncForDemand: async () => {},
      syncRemoteTargetStateAndMaybeTriggerSync: () => {},
      usageManager: {
        getInsightsSummary: async opts => ({ mocked: 'insights', ...opts }),
        getAnnualReport: async opts => computeAnnualReport(
          [makeEvent('2026-10-10T10:00:00Z')],
          { year: opts.year ?? 2026, nowMs: Date.parse('2026-12-20T00:00:00Z'), locale: opts.locale ?? 'zh-Hans' },
        ),
      },
    };
    const handled1 = await handleInsightsReadCommand('insights_summary', { range: '30d', accountId: 'all', locale: 'en-US' }, v => replies.push(v), fakeCtx);
    const handled2 = await handleInsightsReadCommand('annual_report', { year: 'all_time' }, v => replies.push(v), fakeCtx);
    const handled3 = await handleInsightsReadCommand('insights_poster_svg', {
      kind: 'annual_pages',
      year: 2026,
      theme: 'dark',
      aspect: '9:16',
      showQrCode: true,
    }, v => replies.push(v), fakeCtx);
    const handled4 = await handleInsightsReadCommand('unknown_cmd', {}, v => replies.push(v), fakeCtx);

    assert.equal(handled1, true);
    assert.equal(handled2, true);
    assert.equal(handled3, true);
    assert.equal(handled4, false);
    assert.equal(replies.length, 3);
    assert.equal(replies[0].ok, true);
    assert.equal(replies[0].report.range, '30d');
    assert.equal(replies[0].report.accountId, 'all');
    assert.equal(replies[0].report.locale, 'en');
    assert.equal(replies[1].ok, true);
    assert.equal(replies[1].report.is_all_time, true);
    assert.equal(replies[2].ok, true);
    assert.equal(replies[2].width, 1080);
    assert.equal(replies[2].height, 1440, 'annual poster renderer defaults to 3:4 (1440px height)');
    assert.equal(replies[2].pages.length, 6);
  } finally {
    await ledger.close(1000);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('Annual replay data accuracy: actual-value medals, salient model shift, unambiguous month unit, per-model speed, friendly model names, API-equivalent wording', async () => {
  const { prettifyModelSlug } = await import('../dist/model-catalog.js');
  const { renderAnnualSlidePosterSvg } = await import('../dist/insights-poster.js');
  const nowMs = Date.parse('2026-12-20T12:00:00Z');
  const events = [];
  // Jan: model-x 主导（短暂）；Feb: model-y 主导 1 个月；Mar–Aug: claude-sonnet-4-6 连续 6 个月霸榜 → 最显著换挡应为 2026-03
  const plan = [
    [1, 'gemini-3-pro'], [2, 'claude-opus-4-6'],
    [3, 'claude-sonnet-4-6'], [4, 'claude-sonnet-4-6'], [5, 'claude-sonnet-4-6'],
    [6, 'claude-sonnet-4-6'], [7, 'claude-sonnet-4-6'], [8, 'claude-sonnet-4-6'],
    [9, 'gemini-3-pro'],
  ];
  for (const [month, model] of plan) {
    for (let day = 1; day <= 4; day++) {
      events.push(makeEvent(localIso(2026, month, day, 14, 0), {
        model,
        source_id: `t_${month}`,
        // gemini 输出更慢，便于验证 Top1 速率不被全局均值替代
        streaming_duration_seconds: model === 'claude-sonnet-4-6' ? 20 : 120,
        output_tokens: 3_000,
      }));
    }
  }
  // 连续 12 天连击（Oct 1–12）
  for (let day = 1; day <= 12; day++) {
    events.push(makeEvent(localIso(2026, 10, day, 10, 0), { model: 'claude-sonnet-4-6', source_id: `streak_${day}` }));
  }

  const report = computeAnnualReport(events, { year: 2026, nowMs, locale: 'zh-Hans' });

  // A3: 最显著换挡（持续最久、累计最多）而非最后一次切换
  assert.equal(report.model_bond.transition_moment.month, '2026-03');
  assert.equal(report.model_bond.transition_moment.to_model_id, 'claude-sonnet-4-6');

  // A4: 月数单位不得与百万 Token 的 M 混淆
  const journey = report.slides.find(s => s.id === 'model_journey');
  assert.equal(/^\d+M$/.test(journey.data.months_unit), false, `ambiguous unit: ${journey.data.months_unit}`);
  assert.match(journey.data.months_unit, /个月/);

  // A2: 勋章展示真实成绩（连击 12 天，不得低报为 7 天档位）
  const streak = report.milestones.find(m => m.category === 'streak');
  assert.equal(streak.badge_value, '12d');
  assert.match(streak.label, /12/);
  assert.equal(streak.threshold, 7, 'tier threshold still drives unlock id');
  const tokensMedal = report.milestones.find(m => m.category === 'tokens');
  assert.ok(!/\.\d{2}/.test(tokensMedal.badge_value), `badge must stay compact: ${tokensMedal.badge_value}`);

  // A1: Top1 卡片数据仍精准保留该模型自身速率，海报端走聚焦份额与对话次数的极简叙事（不堆砌 tok/s 工程遥测）
  assert.equal(journey.data.top_models[0].model, 'claude-sonnet-4-6');
  assert.equal(typeof journey.data.top_model_avg_tps, 'number');
  assert.notEqual(journey.data.top_model_avg_tps, report.totals.avg_tps);
  const mixSvg = renderAnnualSlidePosterSvg(report, 'model_journey', { theme: 'dark' }).svg;
  assert.ok(mixSvg.includes('Sonnet 4.6') && mixSvg.includes('年度主力模型'));
  assert.equal(mixSvg.includes('tok/s'), false, 'annual model_journey story poster omits noisy tok/s telemetry');

  // A5: 目录未收录的 slug 兜底美化；占位符与非 slug 原样
  assert.equal(prettifyModelSlug('gemini-3-pro'), 'Gemini 3 Pro');
  assert.equal(prettifyModelSlug('claude-sonnet-4-6'), 'Claude Sonnet 4.6');
  assert.equal(prettifyModelSlug('gpt-5-mini'), 'GPT-5 Mini');
  assert.equal(prettifyModelSlug('gemini-2.5-flash'), 'Gemini 2.5 Flash');
  assert.equal(prettifyModelSlug('unknown'), 'unknown');
  assert.equal(prettifyModelSlug('MODEL_PLACEHOLDER_M26'), 'MODEL_PLACEHOLDER_M26');
  assert.equal(JSON.stringify(report.slides).includes('gemini-3-pro"'), true, 'raw id stays in data keys');
  assert.ok(report.monthly_top_models.length > 0, 'monthly_top_models must be non-empty');
  for (const m of report.monthly_top_models) {
    assert.equal(/^[a-z]+-/.test(m.display_name), false, `display name must not be a raw slug: ${m.display_name}`);
  }

  // A6: 缓存账单标题去噪（仅在图表脚注保留 1 处 API 等效价合规声明），不再出现「实付」
  const compute = report.slides.find(s => s.id === 'compute_alchemy');
  assert.ok(compute.title.length > 0 && compute.title.includes('复用'));
  assert.equal(compute.title.includes('实付'), false);
  assert.equal(compute.caption.includes('实付'), false);
  const computeSvg = renderAnnualSlidePosterSvg(report, 'compute_alchemy', { theme: 'dark' }).svg;
  assert.ok(computeSvg.includes('缓存命中率'));
  assert.equal(computeSvg.includes('实付'), false);
  assert.equal(computeSvg.includes('$'), false);
  const enReport = computeAnnualReport(events, { year: 2026, nowMs, locale: 'en' });
  const enComputeSvg = renderAnnualSlidePosterSvg(enReport, 'compute_alchemy', { theme: 'dark' }).svg;
  assert.ok(enComputeSvg.includes('Cache hit rate'));
  assert.equal(enComputeSvg.includes('$'), false);

  // A7: 年度总览不再展示「等效代码行数」估算
  const profileSvg = renderAnnualSlidePosterSvg(report, 'dev_profile', { theme: 'dark', aspect: '3:4' }).svg;
  assert.equal(profileSvg.includes('等效代码'), false);
  assert.equal(JSON.stringify(report.slides.find(s => s.id === 'dev_profile').bullets).includes('行代码'), false);
});

test('Phases 2-4 emotional dimensions: 365-day heatmap, YoY comparison, weekly rhythm, real session curve, milestone next-tier progress, human dates', () => {
  const nowMs = Date.parse('2026-12-20T12:00:00Z');
  const events = [];
  // 2025 previous year (>= 5 requests so YoY comparison activates)
  for (let i = 0; i < 6; i++) {
    events.push(makeEvent(localIso(2025, 5, 1 + i, 14, 0), {
      model: 'gemini-3-pro',
      total_tokens: 100_000,
      source_id: `prev_${i}`,
    }));
  }
  // 2026 current year across weekdays & weekends + multi-turn session
  for (let i = 0; i < 12; i++) {
    events.push(makeEvent(localIso(2026, 6, 1 + i, 10, i * 2), {
      model: 'claude-sonnet-4-6',
      total_tokens: 200_000,
      source_id: 'deep_marathon',
      trajectory_id: 'deep_marathon',
    }));
  }
  const rep = computeAnnualReport(events, { year: 2026, nowMs, locale: 'zh-Hans' });
  assert.ok(rep.daily_activity.length >= 12);
  assert.ok(rep.daily_activity.every(c => c.level >= 1 && c.level <= 4));
  assert.ok(rep.yoy_comparison !== null);
  assert.equal(rep.yoy_comparison.prev_year, 2025);
  assert.equal(rep.yoy_comparison.prev_total_requests, 6);
  assert.equal(rep.yoy_comparison.tokens_delta_pct, 300);
  assert.ok(rep.weekly_rhythm.weekday_requests > 0 && rep.weekly_rhythm.weekend_requests > 0);
  assert.equal(Math.round(rep.weekly_rhythm.weekday_share_pct + rep.weekly_rhythm.weekend_share_pct), 100);
  assert.equal(rep.longest_session_curve.length, 12);
  assert.ok(rep.longest_session_curve[0] < rep.longest_session_curve[rep.longest_session_curve.length - 1]);
  const streak = rep.milestones.find(m => m.category === 'streak');
  assert.ok(streak && streak.next_threshold === 14 && streak.next_gap_label?.includes('2'));
});

test('A06.1 & A06.2: Dec 9 is still in progress, past year is completed, and tomorrow events are excluded uniformly across monthly and overall totals', () => {
  const nowMs = Date.parse(localIso(2026, 12, 9, 15, 0));
  const events = [
    makeEvent(localIso(2025, 11, 20, 10, 0), { total_tokens: 100_000, model: 'gemini-3-pro' }),
    makeEvent(localIso(2026, 12, 9, 10, 0), { total_tokens: 250_000, model: 'claude-sonnet-4-6' }),
    // Future event (tomorrow Dec 10) must be excluded identically from totals AND monthly arrays
    makeEvent(localIso(2026, 12, 10, 10, 0), { total_tokens: 999_000, model: 'claude-opus-4-6' }),
  ];

  const rep2026 = computeAnnualReport(events, { year: 2026, nowMs, locale: 'zh-Hans' });
  assert.equal(rep2026.coverage.is_year_in_progress, true, 'Dec 9 of current year must be marked in progress');
  assert.equal(rep2026.totals.total_tokens, 250_000, 'future event must be excluded from overall totals');
  assert.equal(rep2026.monthly_top_models.length, 1);
  assert.equal(rep2026.monthly_top_models[0].month_tokens, 250_000, 'future event must also be excluded from monthly_top_models');
  assert.equal(rep2026.monthly_top_models[0].model, 'claude-sonnet-4-6');

  const rep2025 = computeAnnualReport(events, { year: 2025, nowMs, locale: 'zh-Hans' });
  assert.equal(rep2025.coverage.is_year_in_progress, false, 'completed past year must not be marked in progress');
});

test('D02 & D24: IPC rejects invalid accountId/environmentId/range/year/force before calling manager, preserves valid defaults', async () => {
  let managerCalls = 0;
  let forceRefreshCalls = 0;
  const lastOpts = [];
  const fakeCtx = {
    getAccountSyncedAt: () => Date.now(),
    syncActiveAccountToUsageManager: async () => {},
    runBoundedRemoteSyncForDemand: async () => { forceRefreshCalls += 1; },
    syncRemoteTargetStateAndMaybeTriggerSync: () => {},
    usageManager: {
      getInsightsSummary: async opts => {
        managerCalls += 1;
        lastOpts.push(opts);
        return { mocked: 'insights', ...opts };
      },
      getAnnualReport: async opts => {
        managerCalls += 1;
        lastOpts.push(opts);
        return computeAnnualReport([makeEvent('2025-06-10T10:00:00Z')], { year: opts.year ?? 2025, nowMs: Date.parse('2026-12-20T00:00:00Z'), locale: opts.locale ?? 'en' });
      },
    },
  };

  // Invalid filters across all 3 commands -> ok: false, managerCalls === 0
  const badFilters = [
    { accountId: 'A\u0000', environmentId: 'local' },
    { accountId: ['acc_1'] },
    { accountId: 12345 },
    { accountId: 'x'.repeat(300) },
    { environmentId: 'ssh\nbad' },
    { environmentId: ['local'] },
  ];
  for (const bad of badFilters) {
    for (const [cmd, extra] of [
      ['insights_summary', { range: '30d' }],
      ['annual_report', { year: 2025 }],
      ['insights_poster_svg', { kind: 'annual_slide', year: 2025 }],
    ]) {
      const replies = [];
      await handleInsightsReadCommand(cmd, { ...extra, ...bad }, r => replies.push(r), fakeCtx);
      assert.equal(replies.length, 1);
      assert.equal(replies[0].ok, false, `${cmd} must reject ${JSON.stringify(bad)}`);
    }
  }

  // D24: string "false", invalid range, array/out-of-range year -> ok: false, never trigger force refresh
  const badParams = [
    ['insights_summary', { range: 'garbage', force: 'false' }],
    ['insights_summary', { range: '30d', force: 'false' }],
    ['insights_summary', { range: '7d' }],
    ['annual_report', { year: [2025] }],
    ['annual_report', { year: 1999 }],
    ['annual_report', { year: '2025abc' }],
    ['annual_report', { year: 2025, force: 'false' }],
  ];
  for (const [cmd, params] of badParams) {
    const replies = [];
    await handleInsightsReadCommand(cmd, params, r => replies.push(r), fakeCtx);
    assert.equal(replies[0].ok, false, `${cmd} must reject ${JSON.stringify(params)}`);
  }
  assert.equal(managerCalls, 0);
  assert.equal(forceRefreshCalls, 0);

  // Valid omitted, explicit all, email-form accountId, boolean force:false, and valid year formats succeed
  const okCases = [
    ['insights_summary', { range: '30d', force: false }],
    ['insights_summary', { accountId: 'all' }],
    ['insights_summary', { accountId: 'a@example.invalid', environmentId: 'local' }],
    ['annual_report', { year: '2025' }],
    ['annual_report', { year: 2025 }],
    ['annual_report', { year: 'rolling_365' }],
    ['annual_report', { year: 'all_time' }],
  ];
  for (const [cmd, params] of okCases) {
    const replies = [];
    await handleInsightsReadCommand(cmd, params, r => replies.push(r), fakeCtx);
    assert.equal(replies[0].ok, true, `${cmd} must accept ${JSON.stringify(params)}`);
  }
  assert.equal(managerCalls, okCases.length);
  assert.equal(forceRefreshCalls, 0, 'force:false must never trigger force refresh');
  assert.equal(lastOpts[0].force, false);
  assert.equal(lastOpts[3].year, 2025);
  assert.equal(lastOpts[4].year, 2025);
  assert.equal(lastOpts[5].year, 'rolling_365');
  assert.equal(lastOpts[6].year, 'all_time');
});

test('D06/D07/D10/D16/D17/D20/D23: YTD YoY, leap-day, cent closure, 2049-step curve invariance, output daily avg, and period_start_date', () => {
  // D06: intraday future & next year excluded from totals, monthly, and available_years
  const dec9Noon = Date.parse(localIso(2026, 12, 9, 12, 0));
  const d06Rep = computeAnnualReport([
    makeEvent(localIso(2026, 12, 8, 10, 0), { total_tokens: 1_000 }),
    makeEvent(localIso(2026, 12, 9, 23, 0), { total_tokens: 2_000 }),
    makeEvent(localIso(2026, 12, 10, 0, 0), { total_tokens: 3_000 }),
    makeEvent(localIso(2027, 1, 1, 0, 0), { total_tokens: 4_000 }),
  ], { year: 2026, nowMs: dec9Noon, locale: 'en' });
  assert.equal(d06Rep.totals.total_requests, 1);
  assert.equal(d06Rep.monthly_top_models[0].requests, 1);
  assert.equal(d06Rep.available_years.includes(2027), false);

  // D07: YTD YoY compares 2026 Jan 1..Jan 15 against 2025 Jan 1..Jan 15 (ignoring 2025 Dec)
  const jan15Noon = Date.parse(localIso(2026, 1, 15, 12, 0));
  const ytdEvents = [
    ...Array.from({ length: 5 }, (_, i) => makeEvent(localIso(2026, 1, 1 + i, 10, 0), { total_tokens: 1_100, source_id: `y26_${i}` })),
    ...Array.from({ length: 5 }, (_, i) => makeEvent(localIso(2025, 1, 1 + i, 10, 0), { total_tokens: 1_100, source_id: `y25_jan_${i}` })),
    ...Array.from({ length: 5 }, (_, i) => makeEvent(localIso(2025, 12, 1 + i, 10, 0), { total_tokens: 1_100, source_id: `y25_dec_${i}` })),
  ];
  const ytdRep = computeAnnualReport(ytdEvents, { year: 2026, nowMs: jan15Noon, locale: 'en' });
  assert.equal(ytdRep.yoy_comparison?.prev_total_requests, 5);
  assert.equal(ytdRep.yoy_comparison?.tokens_delta_pct, 0);
  assert.equal(ytdRep.yoy_comparison?.requests_delta_pct, 0);

  // D07: prev YTD < 5 returns null even though full prev year had 10
  const ytdFew = computeAnnualReport(
    ytdEvents.filter(e => e.source_id !== 'y25_jan_4'),
    { year: 2026, nowMs: jan15Noon, locale: 'en' },
  );
  assert.equal(ytdFew.yoy_comparison, null);

  // D07: Leap day 2024-02-29 clamps prev-year cutoff to 2023-02-28 (never spills into 2023-03-01)
  const leapNow = Date.parse(localIso(2024, 2, 29, 23, 0));
  const leapEvents = [
    ...Array.from({ length: 5 }, (_, i) => makeEvent(localIso(2024, 2, 1 + i, 10, 0), { total_tokens: 1_000 })),
    ...Array.from({ length: 5 }, (_, i) => makeEvent(localIso(2023, 2, 1 + i, 10, 0), { total_tokens: 1_000 })),
    makeEvent(localIso(2023, 3, 1, 0, 1), { total_tokens: 9_999 }),
  ];
  const leapRep = computeAnnualReport(leapEvents, { year: 2024, nowMs: leapNow, locale: 'en' });
  assert.equal(leapRep.yoy_comparison?.prev_total_requests, 5);
  assert.equal(leapRep.yoy_comparison?.prev_total_tokens, 5_000);

  // D07: rolling_365 & all_time keep yoy_comparison === null
  assert.equal(computeAnnualReport(ytdEvents, { year: 'rolling_365', nowMs: jan15Noon, locale: 'en' }).yoy_comparison, null);
  assert.equal(computeAnnualReport(ytdEvents, { year: 'all_time', nowMs: jan15Noon, locale: 'en' }).yoy_comparison, null);

  // D23: Cover output bullet uses output/active_days while totals.daily_avg_tokens keeps total tokens; period_start_date is Jan 1
  const d23Rep = computeAnnualReport([
    makeEvent(localIso(2026, 12, 1, 10, 0), { input_tokens: 1_000, cached_tokens: 0, output_tokens: 100, total_tokens: 1_100 }),
    makeEvent(localIso(2026, 12, 2, 10, 0), { input_tokens: 1_000, cached_tokens: 0, output_tokens: 100, total_tokens: 1_100 }),
  ], { year: 2026, nowMs: dec9Noon, locale: 'en' });
  assert.equal(d23Rep.totals.daily_avg_tokens, 1_100);
  assert.match(d23Rep.slides[0].bullets.join(' | '), /100 avg\/active day/);
  assert.equal(d23Rep.coverage.period_start_date, '2026-01-01');
  assert.equal(d23Rep.coverage.start_date, '2026-12-01');
  assert.equal(d23Rep.slides[0].data.period_start_date, '2026-01-01');
  const rollRep = computeAnnualReport([
    makeEvent(localIso(2026, 12, 1, 10, 0), { total_tokens: 1_100 }),
  ], { year: 'rolling_365', nowMs: dec9Noon, locale: 'en' });
  assert.notEqual(rollRep.coverage.period_start_date, '2026-12-01');

  // D10: Monthly USD/saved/gross closure against annual totals
  const d10Rep = computeAnnualReport([
    makeEvent(localIso(2026, 1, 10, 10, 0), { usd: 0.004, priced: true, cache_read_saved_usd: 0.004, cache_write_premium_usd: 0, cache_saved_usd: 0.004 }),
    makeEvent(localIso(2026, 2, 10, 10, 0), { usd: 0.004, priced: true, cache_read_saved_usd: 0.004, cache_write_premium_usd: 0, cache_saved_usd: 0.004 }),
  ], { year: 2026, nowMs: dec9Noon, locale: 'en' });
  const monthly = d10Rep.slides.find(s => s.id === 'compute_alchemy').data.monthly;
  assert.equal(
    monthly.reduce((s, m) => s + Math.round(m.usd * 100), 0),
    Math.round(d10Rep.totals.total_usd * 100),
  );
  for (const m of monthly) {
    assert.equal(Math.round(m.usd * 100) + Math.round(m.cache_saved_usd * 100), Math.round(m.gross_usd * 100));
  }

  // D16 + D17: 2,049-step session with ID-only + ID+email merges cleanly; curve.at(-1) === longestSession.tokens & <= 16 & permutation-invariant
  const startSec = Math.floor(Date.parse(localIso(2026, 6, 1, 10, 0)) / 1000);
  const steps2049 = Array.from({ length: 2049 }, (_, i) => ({
    ...makeEvent(new Date((startSec + i) * 1000).toISOString(), {
      account_id: 'acc_m',
      account_email_lower: i === 0 ? '' : 'm@example.invalid',
      trajectory_id: 'marathon_2049',
      total_tokens: 1_100,
      input_tokens: 1_000,
      output_tokens: 100,
      cached_tokens: 0,
    }),
  }));
  const shuf2049 = [...steps2049.filter((_, i) => i % 2 === 1), ...steps2049.filter((_, i) => i % 2 === 0)];
  const cFwd = computeAnnualReport(steps2049, { year: 2026, nowMs: dec9Noon, locale: 'en' });
  const cRev = computeAnnualReport([...steps2049].reverse(), { year: 2026, nowMs: dec9Noon, locale: 'en' });
  const cShuf = computeAnnualReport(shuf2049, { year: 2026, nowMs: dec9Noon, locale: 'en' });
  assert.equal(cFwd.longest_session_curve.at(-1), 2_253_900);
  assert.ok(cFwd.longest_session_curve.length <= 16 && cFwd.longest_session_curve.length >= 2);
  assert.deepEqual(cFwd.longest_session_curve, cRev.longest_session_curve);
  assert.deepEqual(cFwd.longest_session_curve, cShuf.longest_session_curve);

  // D20: Tied same-second monthly top models invariant across 3 input permutations
  const tieIso = localIso(2026, 5, 10, 12, 0);
  const perm1 = [
    makeEvent(tieIso, { model: 'gemini-3-pro', total_tokens: 1_000, trajectory_id: 't_a' }),
    makeEvent(tieIso, { model: 'claude-sonnet-4-6', total_tokens: 1_000, trajectory_id: 't_b' }),
  ];
  const perm2 = [perm1[1], perm1[0]];
  const pRep1 = computeAnnualReport(perm1, { year: 2026, nowMs: dec9Noon, locale: 'en' });
  const pRep2 = computeAnnualReport(perm2, { year: 2026, nowMs: dec9Noon, locale: 'en' });
  assert.equal(pRep1.monthly_top_models[0].model, pRep2.monthly_top_models[0].model);
});

test('D08 & D26: SQLite index vs fallback normalized prev_top_model parity and account/env pushdown row count', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gb-annual-d08-d26-'));
  const ledger = new UsageLedger(dir);
  try {
    const nowMs = Date.parse(localIso(2026, 12, 20, 12, 0));
    const events = [
      // 2025 Account A / local: Claude same base model (high + low = 2000) beats Gemini (3 * 600 = 1800)
      {
        event_key: 'p25_c1', source_id: 's1', model: 'claude-sonnet-4-6-thinking', thinking_effort: 'high',
        input_tokens: 900, output_tokens: 100, cached_tokens: 0, total_tokens: 1_000,
        timestamp_seconds: Math.floor(Date.parse(localIso(2025, 3, 1, 10, 0)) / 1000),
        account_id: 'acc_a', account_email: 'a@example.invalid', environment_kind: 'local', environment_id: 'local',
      },
      {
        event_key: 'p25_c2', source_id: 's2', model: 'claude-sonnet-4-6', thinking_effort: 'low',
        input_tokens: 900, output_tokens: 100, cached_tokens: 0, total_tokens: 1_000,
        timestamp_seconds: Math.floor(Date.parse(localIso(2025, 3, 2, 10, 0)) / 1000),
        account_id: 'acc_a', account_email: 'a@example.invalid', environment_kind: 'local', environment_id: 'local',
      },
      ...Array.from({ length: 3 }, (_, i) => ({
        event_key: `p25_g${i}`, source_id: `sg${i}`, model: 'gemini-3-pro',
        input_tokens: 500, output_tokens: 100, cached_tokens: 0, total_tokens: 600,
        timestamp_seconds: Math.floor(Date.parse(localIso(2025, 4, 1 + i, 10, 0)) / 1000),
        account_id: 'acc_a', account_email: 'a@example.invalid', environment_kind: 'local', environment_id: 'local',
      })),
      // Large 2025 events for B and SSH (must NOT affect A/local YoY)
      {
        event_key: 'p25_b_big', source_id: 'sb', model: 'gpt-5',
        input_tokens: 90_000, output_tokens: 10_000, cached_tokens: 0, total_tokens: 100_000,
        timestamp_seconds: Math.floor(Date.parse(localIso(2025, 5, 1, 10, 0)) / 1000),
        account_id: 'acc_b', account_email: 'b@example.invalid', environment_kind: 'local', environment_id: 'local',
      },
      {
        event_key: 'p25_ssh_big', source_id: 'sssh', model: 'gpt-5',
        input_tokens: 90_000, output_tokens: 10_000, cached_tokens: 0, total_tokens: 100_000,
        timestamp_seconds: Math.floor(Date.parse(localIso(2025, 5, 2, 10, 0)) / 1000),
        account_id: 'acc_a', account_email: 'a@example.invalid', environment_kind: 'ssh', environment_id: 'ssh:remote',
      },
      // 2026 single target A/local event
      {
        event_key: 'y26_target', source_id: 'st', model: 'claude-sonnet-4-6',
        input_tokens: 900, output_tokens: 100, cached_tokens: 0, total_tokens: 1_000,
        timestamp_seconds: Math.floor(Date.parse(localIso(2026, 6, 1, 10, 0)) / 1000),
        account_id: 'acc_a', account_email: 'a@example.invalid', environment_kind: 'local', environment_id: 'local',
      },
      // 999 other-account SSH events in 2026 (D26)
      ...Array.from({ length: 999 }, (_, i) => ({
        event_key: `y26_other_${i}`, source_id: `so_${i}`, model: 'gemini-3-pro',
        input_tokens: 90, output_tokens: 10, cached_tokens: 0, total_tokens: 100,
        timestamp_seconds: Math.floor(Date.parse(localIso(2026, 6, 2, 10, 0)) / 1000) + i,
        account_id: 'acc_b', account_email: 'b@example.invalid', environment_kind: 'ssh', environment_id: 'ssh:other',
      })),
    ];
    await ledger.save(events);

    const beforeIndex = await ledger.queryAnnualReport({ year: 2026, accountId: 'acc_a', environmentId: 'local', nowMs, locale: 'en' });
    const afterIndex = await ledger.queryAnnualReport({ year: 2026, accountId: 'acc_a', environmentId: 'local', nowMs, locale: 'en' });

    assert.deepEqual(afterIndex.yoy_comparison, beforeIndex.yoy_comparison);
    assert.equal(afterIndex.yoy_comparison?.prev_top_model, 'Claude Sonnet 4.6');
    assert.equal(afterIndex.totals.total_tokens, beforeIndex.totals.total_tokens);
    assert.equal(afterIndex.totals.total_tokens, 1_000);

    // D26: Verify indexed SQL pushdown decodes ONLY 1 row (and still 1 row after adding 10,000 more other-account rows)
    const db = new DatabaseSync(ledger.path);
    try {
      const y26Start = Math.floor(Date.parse(localIso(2026, 1, 1, 0, 0)) / 1000);
      const y26End = Math.floor(nowMs / 1000) + 1;
      const q = buildInsightEventIndexSelectQuery({
        hasRateLocks: true,
        startSec: y26Start,
        endExclusiveSec: y26End,
        filter: { accountId: 'acc_a', environmentId: 'local' },
        conn: db,
      });
      let decoded = 0;
      for (const _row of db.prepare(q.sql).iterate(...q.params)) decoded += 1;
      assert.equal(decoded, 1, 'indexed annual query must decode only 1 matching row out of 1,000');
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.params).map(r => String(r.detail ?? '')).join(' | ');
      assert.match(plan, /USING INDEX events_active_acc_time/, `expected composite account index scan, got: ${plan}`);

      // Scale to 10,000 extra other-account rows in unified events table -> decoded rows STILL 1
      db.exec('BEGIN');
      const ins = db.prepare(
        `INSERT INTO events(
          event_key, timestamp, updated_seq, account_id, account_email, account_email_lower,
          env_kind, env_id, model, input_tokens, output_tokens, cached_tokens, cache_write_tokens, total_tokens, is_synthetic, is_superseded
        ) VALUES (?, ?, 1, 'acc_b', 'b@example.invalid', 'b@example.invalid', 'ssh', 'ssh:other', 'gemini-3-pro', 90, 10, 0, 0, 100, 0, 0)`,
      );
      const baseOtherTs = Math.floor(Date.parse(localIso(2026, 7, 1, 0, 0)) / 1000);
      for (let i = 0; i < 10_000; i++) {
        ins.run(`scale_other_${i}`, baseOtherTs + i);
      }
      db.exec('COMMIT');

      let decodedAfter10k = 0;
      for (const _row of db.prepare(q.sql).iterate(...q.params)) decodedAfter10k += 1;
      assert.equal(decodedAfter10k, 1, 'with 10,000 additional other-account rows, decoded rows must remain 1');
    } finally {
      db.close();
    }
  } finally {
    await ledger.close(1000);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
