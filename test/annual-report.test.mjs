import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ANNUAL_SLIDE_ORDER, computeAnnualReport } from '../dist/annual-report.js';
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
  assert.equal(report.slides.length, 8);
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
  const monthlySlide = report.slides.find(s => s.id === 'monthly_models');
  assert.equal(monthlySlide.data.switch_count, 1);

  // Slide 8 title must NOT duplicate headline_value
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
  assert.equal(empty.slides.length, 8);
  assert.deepEqual(empty.milestones, []);
  assert.equal(empty.profile.archetype_id, 'uncalibrated');
  assert.equal(empty.slides[7].headline_value, '—');
  assert.equal(empty.slides[0].headline_unit, '');
  assert.equal(empty.slides[4].headline_unit, '');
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
  assert.equal(aliceLocal.slides[3].data.monthly.length, 1, 'compute_value.monthly must not include Bob or SSH months');
  assert.equal(aliceLocal.slides[5].data.top_months.length, 1, 'session_depth.top_months must not include Bob or SSH months');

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

test('UsageLedger.queryAnnualReport and IPC router handle insights_summary, annual_report, and poster params (qrOnAllPages/aspect/validation)', async () => {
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
    assert.equal(annual.slides.length, 8);
    assert.equal(annual.totals.total_tokens, 100_000);

    // Verify IPC handler dispatches cleanly including all_time, qrOnAllPages, aspect, and filter sanitization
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
    const handled1 = await handleInsightsReadCommand('insights_summary', { range: '30d', account: 'bad\u0000acct', locale: 'en-US' }, v => replies.push(v), fakeCtx);
    const handled2 = await handleInsightsReadCommand('annual_report', { year: 'all_time' }, v => replies.push(v), fakeCtx);
    const handled3 = await handleInsightsReadCommand('insights_poster_svg', {
      kind: 'annual_pdf_pages',
      year: 2026,
      theme: 'dark',
      aspect: '9:16',
      showQrCode: true,
      qrOnAllPages: true,
    }, v => replies.push(v), fakeCtx);
    const handled4 = await handleInsightsReadCommand('unknown_cmd', {}, v => replies.push(v), fakeCtx);

    assert.equal(handled1, true);
    assert.equal(handled2, true);
    assert.equal(handled3, true);
    assert.equal(handled4, false);
    assert.equal(replies.length, 3);
    assert.equal(replies[0].ok, true);
    assert.equal(replies[0].report.range, '30d');
    assert.equal(replies[0].report.account, undefined, 'control-char account filter must be dropped (sanitized to undefined -> default all)');
    assert.equal(replies[0].report.locale, 'en');
    assert.equal(replies[1].ok, true);
    assert.equal(replies[1].report.is_all_time, true);
    assert.equal(replies[2].ok, true);
    assert.equal(replies[2].width, 1080);
    assert.equal(replies[2].height, 1440, 'annual poster renderer locks to canonical 3:4 (1440px height)');
    assert.equal(replies[2].pages.length, 8);
  } finally {
    await ledger.close(1000);
    rmSync(dir, { recursive: true, force: true });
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
  const monthly = report.slides.find(s => s.id === 'monthly_models');
  assert.equal(/^\d+M$/.test(monthly.headline_unit), false, `ambiguous unit: ${monthly.headline_unit}`);
  assert.match(monthly.headline_unit, /个月/);

  // A2: 勋章展示真实成绩（连击 12 天，不得低报为 7 天档位）
  const streak = report.milestones.find(m => m.category === 'streak');
  assert.equal(streak.badge_value, '12d');
  assert.match(streak.label, /12/);
  assert.equal(streak.threshold, 7, 'tier threshold still drives unlock id');
  const tokensMedal = report.milestones.find(m => m.category === 'tokens');
  assert.ok(!/\.\d{2}/.test(tokensMedal.badge_value), `badge must stay compact: ${tokensMedal.badge_value}`);

  // A1: Top1 卡片速率为该模型自身速率，不是全局均值
  const mix = report.slides.find(s => s.id === 'model_mix');
  assert.equal(mix.data.top_models[0].model, 'claude-sonnet-4-6');
  assert.equal(typeof mix.data.top_model_avg_tps, 'number');
  assert.notEqual(mix.data.top_model_avg_tps, report.totals.avg_tps);
  const mixSvg = renderAnnualSlidePosterSvg(report, 'model_mix', { theme: 'dark', aspect: '3:4' }).svg;
  assert.ok(mixSvg.includes(`${mix.data.top_model_avg_tps} tok/s`));

  // A5: 目录未收录的 slug 兜底美化；占位符与非 slug 原样
  assert.equal(prettifyModelSlug('gemini-3-pro'), 'Gemini 3 Pro');
  assert.equal(prettifyModelSlug('claude-sonnet-4-6'), 'Claude Sonnet 4.6');
  assert.equal(prettifyModelSlug('gpt-5-mini'), 'GPT-5 Mini');
  assert.equal(prettifyModelSlug('gemini-2.5-flash'), 'Gemini 2.5 Flash');
  assert.equal(prettifyModelSlug('unknown'), 'unknown');
  assert.equal(prettifyModelSlug('MODEL_PLACEHOLDER_M26'), 'MODEL_PLACEHOLDER_M26');
  assert.equal(JSON.stringify(report.slides).includes('gemini-3-pro"'), true, 'raw id stays in data keys');
  for (const m of report.monthly_top_models) {
    assert.equal(/^[a-z]+-/.test(m.display_name), false, `display name must not be a raw slug: ${m.display_name}`);
  }

  // A6: 缓存账单统一使用「API 等效价」口径，不再出现「实付」
  const compute = report.slides.find(s => s.id === 'compute_value');
  assert.match(compute.title, /API 等效价/);
  assert.equal(compute.caption.includes('实付'), false);
  const computeSvg = renderAnnualSlidePosterSvg(report, 'compute_value', { theme: 'dark', aspect: '3:4' }).svg;
  assert.ok(computeSvg.includes('API 等效价'));
  assert.equal(computeSvg.includes('实付'), false);
  const enReport = computeAnnualReport(events, { year: 2026, nowMs, locale: 'en' });
  const enComputeSvg = renderAnnualSlidePosterSvg(enReport, 'compute_value', { theme: 'dark', aspect: '3:4' }).svg;
  assert.ok(/API-Equiv|API Rates|API list rates/i.test(enComputeSvg));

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
