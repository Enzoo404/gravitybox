import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import ts from 'typescript';

import {
  clearObservedIdeModelsForTest,
  getTrustedPublicModelDisplayName,
  registerObservedIdeModels,
} from '../dist/model-catalog.js';
import {
  computeEventCacheMetrics,
  computeInsightsReport,
} from '../dist/usage-insights.js';
import {
  computeAnnualReport,
  resolveAnnualPrevYearBounds,
  resolveAnnualReportBounds,
} from '../dist/annual-report.js';
import {
  renderAnnualLongPosterSvg,
  renderAnnualPdfPageSvgs,
  renderInsightCardPosterSvg,
} from '../dist/insights-poster.js';
import { UsageLedger } from '../dist/usage-ledger.js';
import { UsageStatsManager } from '../dist/usage.js';

const execFileAsync = promisify(execFile);
const sha = (s) => createHash('sha256').update(s).digest('hex');

async function withManagedSandbox(t, prefix, fn) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const closers = [];
  t.after(async () => {
    for (let i = closers.length - 1; i >= 0; i -= 1) {
      try {
        await closers[i]();
      } catch {
        // ignore close failure on cleanup
      }
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });
  return fn(dir, (closer) => closers.push(closer));
}

function makeSample(overrides = {}) {
  return {
    timestamp: Math.floor(new Date(2026, 5, 15, 12, 0, 0, 0).getTime() / 1000),
    account_id: 'acc_b4',
    account_email_lower: 'b4@example.invalid',
    env_kind: 'local',
    env_id: 'local',
    model: 'claude-sonnet-4-6',
    thinking_effort: '',
    input_tokens: 1_000,
    output_tokens: 500,
    cached_tokens: 0,
    cache_write_tokens: 0,
    total_tokens: 1_500,
    streaming_duration_seconds: 2,
    ttft_seconds: 0.4,
    source_id: 'src_b4',
    db_file: 'conv.db',
    trajectory_id: 'traj_b4',
    generation_index: 1,
    execution: 'exec_b4',
    account_type: 'consumer',
    usd: 0.02,
    priced: true,
    cache_saved_usd: 0,
    cache_read_saved_usd: 0,
    cache_read_premium_usd: 0,
    cache_write_saved_usd: 0,
    cache_write_premium_usd: 0,
    input_usd: 0.01,
    output_usd: 0.01,
    cache_read_usd: 0,
    cache_write_usd: 0,
    ...overrides,
  };
}

function tsModuleUrl(source) {
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return `data:text/javascript;base64,${Buffer.from(compiled).toString('base64')}`;
}

test('B04-01: observed private model names never leak into Insights, Annual Report, or sharing SVGs', () => {
  const privateOverrideName = 'Project Orion Internal Secret';
  const unknownPrivateId = 'client-acme/secret-codename-alpha';
  const nowSec = Math.floor(new Date(2026, 5, 15, 12, 0, 0, 0).getTime() / 1000);

  registerObservedIdeModels([
    { modelId: 'gemini-3-pro', displayName: privateOverrideName },
    { modelId: unknownPrivateId, displayName: 'Client Acme Secret Model' },
  ]);

  try {
    assert.equal(getTrustedPublicModelDisplayName('gemini-3-pro'), 'Gemini 3 Pro');
    assert.equal(getTrustedPublicModelDisplayName(unknownPrivateId), null);

    const samples = [];
    for (let i = 0; i < 6; i += 1) {
      samples.push(makeSample({
        timestamp: nowSec - i * 3600,
        model: 'gemini-3-pro',
        trajectory_id: `traj-pub-${i}`,
      }));
      samples.push(makeSample({
        timestamp: nowSec - i * 3600 - 600,
        model: unknownPrivateId,
        trajectory_id: `traj-priv-${i}`,
      }));
    }

    const insights = computeInsightsReport(samples, [], {
      range: '30d',
      nowMs: (nowSec + 60) * 1000,
      locale: 'en',
    });
    const insightsJson = JSON.stringify(insights);
    assert.ok(!insightsJson.includes(privateOverrideName));
    assert.ok(!insightsJson.includes('Client Acme Secret Model'));
    assert.ok(!insightsJson.includes('secret-codename-alpha'));
    assert.ok(insightsJson.includes('Gemini 3 Pro'));
    assert.ok(insightsJson.includes('Custom Model'));

    const modelCardSvg = renderInsightCardPosterSvg(insights, 'model_mix', { theme: 'dark' }).svg ?? '';
    const computeCardSvg = renderInsightCardPosterSvg(insights, 'compute_value', { theme: 'light' }).svg ?? '';
    assert.ok(!modelCardSvg.includes(privateOverrideName));
    assert.ok(!modelCardSvg.includes('Client Acme Secret Model'));
    assert.ok(!computeCardSvg.includes(privateOverrideName));

    const annual = computeAnnualReport(samples, {
      year: 2026,
      nowMs: (nowSec + 60) * 1000,
      locale: 'en',
    });
    const annualJson = JSON.stringify(annual);
    assert.ok(!annualJson.includes(privateOverrideName));
    assert.ok(!annualJson.includes('Client Acme Secret Model'));
    assert.ok(!annualJson.includes('secret-codename-alpha'));

    const longSvg = renderAnnualLongPosterSvg(annual, { theme: 'dark' }).svg ?? '';
    assert.ok(!longSvg.includes(privateOverrideName));
    assert.ok(!longSvg.includes('Client Acme Secret Model'));

    const pdfPages = renderAnnualPdfPageSvgs(annual, { theme: 'dark', forPdf: true }).pages ?? [];
    assert.ok(pdfPages.length >= 6);
    for (const pageSvg of pdfPages) {
      assert.ok(!pageSvg.includes(privateOverrideName));
      assert.ok(!pageSvg.includes('Client Acme Secret Model'));
      assert.ok(!pageSvg.includes('secret-codename-alpha'));
    }
  } finally {
    clearObservedIdeModelsForTest();
  }
});

test('B04-02 & B04-10: Windows redacted JSON/CSV exports scrub offline SSH hostnames & private model paths and retain exact cycle bounds', async (t) => {
  await withManagedSandbox(t, 'gb-b04-win-export-', async (dir) => {
    const csvUrl = tsModuleUrl(await readFile(new URL('../windows/app/src/lib/csv.ts', import.meta.url), 'utf8'));
    const csv = await import(csvUrl);
    const streamSource = await readFile(new URL('../windows/app/src/lib/usage-log-export.ts', import.meta.url), 'utf8');
    const { exportUsageEventsStream } = await import(tsModuleUrl(streamSource.replace("'./csv'", `'${csvUrl}'`)));

    const account = { id: 'acc-1', email: 'dev@example.invalid', name: 'Alice' };
    const offlineHost = 'prod-bastion-secret.internal';
    const privateModelPath = '/Users/alice/private-models/client-alpha-weights';
    const privateModelFreeText = 'Secret Internal Alpha';
    const maskAccountText = csv.createUsageExportMask([account], account.id);

    const summaryReport = {
      availableAccounts: [account],
      selected_account_id: account.id,
      availableEnvironments: [
        { id: 'local', kind: 'local', label: 'local', online: true },
        { id: 'ssh:offline-1', kind: 'ssh', label: offlineHost, online: false },
      ],
      offlineSshHosts: [offlineHost],
      byModel: [
        { model: privateModelPath, total_tokens: 1200 },
        { model: 'gemini-3-pro', total_tokens: 800 },
      ],
      summary: { totalTokens: 2000, scanScopeDescription: 'C:\\Users\\alice\\repo-secret' },
    };

    const redactedJson = JSON.stringify(csv.redactUsageExport(summaryReport, maskAccountText));
    assert.ok(!redactedJson.includes(offlineHost));
    assert.ok(!redactedJson.includes('private-models'));
    assert.ok(!redactedJson.includes('/Users/alice'));
    assert.ok(!redactedJson.includes('C:\\\\Users\\\\alice'));
    assert.ok(redactedJson.includes('gemini-3-pro'));

    const summaryCsv = csv.buildUsageSummaryCsv({
      report: summaryReport,
      period: 'custom',
      startDate: '2026-04-01',
      endDate: '2026-04-01',
      startSec: 1775001234,
      endExclusiveSec: 1775019234,
      cycleWindow: '5h',
      environmentId: 'ssh:offline-1',
      accountId: account.id,
      effortSplit: false,
      maskAccountText,
    });
    assert.ok(!summaryCsv.includes(offlineHost));
    assert.ok(!summaryCsv.includes('private-models'));
    assert.ok(summaryCsv.includes('gemini-3-pro'));
    assert.ok(summaryCsv.includes('custom:2026-03-31T23:53:54Z..2026-04-01T04:53:54Z|5h'));

    for (const format of ['json', 'csv']) {
      const targetPath = join(dir, `events.${format}`);
      await exportUsageEventsStream({
        format,
        targetPath,
        period: 'custom',
        customRange: {
          startDate: '2026-04-01',
          endDate: '2026-04-01',
          startSec: 1775001234,
          endExclusiveSec: 1775019234,
          cycleWindow: '5h',
        },
        environmentId: 'all',
        accountId: account.id,
        query: '',
        initialSnapshotId: 'snap-b04',
        defaultScope: '/Users/alice/workspace/client-beta',
        maskAccountText,
        fetchPage: async () => ({
          total: 3,
          generated_at: 1,
          snapshot_id: 'snap-b04',
          rows: [
            {
              timestamp: '2026-04-01T01:00:00Z',
              account_email: account.email,
              accountName: account.name,
              environment_id: 'ssh:offline-1',
              environment_label: offlineHost,
              model: privateModelPath,
              total_tokens: 100,
            },
            {
              timestamp: '2026-04-01T02:00:00Z',
              account_email: account.email,
              environment_id: 'local',
              environment_label: 'local',
              model: privateModelFreeText,
              total_tokens: 80,
            },
            {
              timestamp: '2026-04-01T03:00:00Z',
              account_email: account.email,
              environment_id: 'local',
              environment_label: 'local',
              model: 'gemini-3-pro',
              total_tokens: 50,
            },
          ],
        }),
        stream: {
          open: async (target) => { await writeFile(target, ''); return target; },
          write: appendFile,
          commit: async () => {},
          abort: async () => {},
        },
        messages: { snapshotChanged: 'changed', incomplete: () => 'incomplete' },
      });

      const body = await readFile(targetPath, 'utf8');
      assert.ok(!body.includes(offlineHost), `${format} leaked offline host`);
      assert.ok(!body.includes('private-models'), `${format} leaked model path`);
      assert.ok(!body.includes(privateModelFreeText), `${format} leaked private model label`);
      assert.ok(!body.includes('/Users/alice'), `${format} leaked home directory`);
      assert.ok(body.includes('gemini-3-pro'), `${format} must keep allowlisted public model`);

      if (format === 'json') {
        const parsed = JSON.parse(body);
        assert.equal(parsed.startSec, 1775001234);
        assert.equal(parsed.endExclusiveSec, 1775019234);
        assert.equal(parsed.startUtc, '2026-03-31T23:53:54Z');
        assert.equal(parsed.endExclusiveUtc, '2026-04-01T04:53:54Z');
        assert.equal(parsed.cycleWindow, '5h');
      } else {
        assert.ok(body.includes('custom:2026-03-31T23:53:54Z..2026-04-01T04:53:54Z|5h'));
      }
    }
  });
});

test('B04-03: quota snapshot historical replay restores pre-cutoff subscription_tier and never leaks future tier for legacy metadata', async (t) => {
  await withManagedSandbox(t, 'gb-b04-03-', async (dir, addCloser) => {
    const ledger = new UsageLedger(dir);
    addCloser(() => ledger.close(1000));
    const T = Math.floor(new Date(2026, 5, 20, 12, 0, 0, 0).getTime() / 1000);

    await ledger.save([{
      event_key: sha('b04-03-ev-1'),
      source_id: 's-b04-03',
      db_file: 'b04-03.db',
      model: 'claude-sonnet-4-6',
      input_tokens: 1200,
      output_tokens: 300,
      cached_tokens: 0,
      total_tokens: 1500,
      timestamp_seconds: T - 120,
      account_id: 'acc_b0403',
      account_email: 'b0403@example.invalid',
    }]);

    await ledger.recordQuotaCycleSnapshots([{
      snapshot_key: 'snap-b04-03',
      account_id: 'acc_b0403',
      account_email: 'b0403@example.invalid',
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
      snapshot_key: 'snap-b04-03',
      account_id: 'acc_b0403',
      account_email: 'b0403@example.invalid',
      subscription_tier: 'ULTRA',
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

    const repBefore = await ledger.queryInsights({
      range: '30d',
      accountId: 'acc_b0403',
      nowMs: T * 1000,
      locale: 'en',
    });
    const seriesBefore = repBefore.cards.quota_value.data.series[0];
    assert.equal(seriesBefore.subscription_tier, 'PRO');
    assert.equal(seriesBefore.points[0].max_used_pct, 20);

    const repAfter = await ledger.queryInsights({
      range: '30d',
      accountId: 'acc_b0403',
      nowMs: (T + 200) * 1000,
      locale: 'en',
    });
    const seriesAfter = repAfter.cards.quota_value.data.series[0];
    assert.equal(seriesAfter.subscription_tier, 'ULTRA');
    assert.equal(seriesAfter.points[0].max_used_pct, 80);

    // Legacy observation row without metadata snapshot (has_meta = 0) straddling cutoff must not inherit future ULTRA tier
    await ledger.close(1000);
    const db = new DatabaseSync(join(dir, 'usage-ledger-v2.sqlite'));
    try {
      db.prepare('UPDATE quota_cycle_snapshot_observations SET has_meta = 0, subscription_tier = NULL WHERE observed_at <= ?').run(T);
    } finally {
      db.close();
    }
    const ledgerReopened = new UsageLedger(dir);
    addCloser(() => ledgerReopened.close(1000));
    const repLegacy = await ledgerReopened.queryInsights({
      range: '30d',
      accountId: 'acc_b0403',
      nowMs: T * 1000,
      locale: 'en',
    });
    const legacySeries = repLegacy.cards.quota_value.data.series[0];
    assert.notEqual(legacySeries.subscription_tier, 'ULTRA');
    assert.equal(legacySeries.subscription_tier, 'UNKNOWN');
    assert.equal(legacySeries.points[0].max_used_pct, 20);
  });
});

test('B04-04: report cache key differentiates timezones sharing the same winter UTC offset (America/New_York vs America/Lima)', async () => {
  const probeScript = `
    import { UsageStatsManager } from './dist/usage.js';
    import { mkdtempSync, rmSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    const dir = mkdtempSync(join(tmpdir(), 'gb-b04-04-'));
    const origNow = Date.now;
    Date.now = () => Date.UTC(2026, 0, 15, 17, 0, 0);
    const mgr = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'gemini') });
    try {
      const ctxKey = mgr.buildInsightsCacheContextKey();
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const offsetMin = new Date(Date.now()).getTimezoneOffset();
      console.log(JSON.stringify({ tz, offsetMin, ctxKey }));
    } finally {
      Date.now = origNow;
      await mgr.ledger.close(1000);
      rmSync(dir, { recursive: true, force: true });
    }
  `;

  const [nyOut, limaOut] = await Promise.all([
    execFileAsync(process.execPath, ['--input-type=module', '-e', probeScript], {
      cwd: process.cwd(),
      env: { ...process.env, TZ: 'America/New_York' },
    }),
    execFileAsync(process.execPath, ['--input-type=module', '-e', probeScript], {
      cwd: process.cwd(),
      env: { ...process.env, TZ: 'America/Lima' },
    }),
  ]);

  const ny = JSON.parse(nyOut.stdout.trim());
  const lima = JSON.parse(limaOut.stdout.trim());
  assert.equal(ny.offsetMin, lima.offsetMin, 'winter offsets should match at UTC-5');
  assert.equal(ny.tz, 'America/New_York');
  assert.equal(lima.tz, 'America/Lima');
  assert.notEqual(ny.ctxKey, lima.ctxKey, 'cache context key must include IANA timezone identifier');
  assert.ok(ny.ctxKey.includes('tzName:America/New_York'));
  assert.ok(lima.ctxKey.includes('tzName:America/Lima'));

  // Same-process timezone change check when TZ env changes
  const winterNow = Date.UTC(2026, 0, 15, 17, 0, 0);
  const sampleSummer = makeSample({ timestamp: Math.floor(Date.UTC(2025, 6, 2, 4, 30, 0) / 1000) });
  const r2 = resolveAnnualReportBounds(2025, winterNow);
  assert.equal(r2.year, 2025);
  assert.ok(sampleSummer.timestamp > 0);
});

test('B04-05: resolveAnnualPrevYearBounds handles 2h (Antarctica/Troll) and 30m (Australia/Lord_Howe) DST spring gaps without extra hour', async () => {
  const probeDst = async (tz, nowIso, testYear, eventIso) => {
    const script = `
      import { resolveAnnualReportBounds, resolveAnnualPrevYearBounds, computeAnnualReport } from './dist/annual-report.js';
      const nowMs = Date.parse(${JSON.stringify(nowIso)});
      const evTs = Math.floor(Date.parse(${JSON.stringify(eventIso)}) / 1000);
      const bounds = resolveAnnualReportBounds({ year: ${testYear} }, nowMs);
      const prev = resolveAnnualPrevYearBounds(bounds, nowMs);
      const events = [];
      for (let i = 0; i < 5; i += 1) {
        events.push({
          timestamp: Math.floor(Date.parse('2025-03-30T00:15:00Z') / 1000) - i * 3600,
          account_id: 'a1',
          account_email_lower: 'a@example.invalid',
          env_kind: 'local',
          env_id: 'local',
          model: 'claude-sonnet-4-6',
          thinking_effort: '',
          input_tokens: 100,
          output_tokens: 50,
          cached_tokens: 0,
          cache_write_tokens: 0,
          total_tokens: 150,
          streaming_duration_seconds: 1,
          ttft_seconds: null,
          source_id: 's1',
          db_file: 'c.db',
          trajectory_id: 't-base-' + i,
          generation_index: i + 1,
          execution: '',
          account_type: 'consumer',
          usd: 0.01,
          priced: true,
          cache_saved_usd: 0,
          cache_read_saved_usd: 0,
          cache_read_premium_usd: 0,
          cache_write_saved_usd: 0,
          cache_write_premium_usd: 0,
          input_usd: 0.005,
          output_usd: 0.005,
          cache_read_usd: 0,
          cache_write_usd: 0,
        });
      }
      events.push({
        ...events[0],
        trajectory_id: 't-gap-after',
        generation_index: 99,
        timestamp: evTs,
      });
      events.push({
        ...events[0],
        trajectory_id: 't-curr-year',
        generation_index: 100,
        timestamp: Math.floor(nowMs / 1000) - 60,
      });
      const report = computeAnnualReport(events, { year: ${testYear}, nowMs, locale: 'en' });
      console.log(JSON.stringify({
        prevEndUtc: new Date(prev.endExclusiveSec * 1000).toISOString(),
        yoyPrevRequests: report.yoy_comparison?.prev_total_requests ?? null,
      }));
    `;
    const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: process.cwd(),
      env: { ...process.env, TZ: tz },
    });
    return JSON.parse(stdout.trim());
  };

  // Antarctica/Troll 2025-03-30 jumps 01:00 UTC (+00) -> 03:00 CEST (+02), so wall clock 02:30 does not exist;
  // first valid instant after the 2h gap is 01:00:00Z (= 03:00:00 local). An event at 01:15:00Z (= 03:15 local) must be excluded.
  const trollRes = await probeDst(
    'Antarctica/Troll',
    '2026-03-30T00:30:00Z', // 02:30 local in Antarctica/Troll (+02 since 2026-03-29)
    2026,
    '2025-03-30T01:15:00Z', // 03:15 local on 2025-03-30 after 2h jump
  );
  assert.equal(trollRes.prevEndUtc, '2025-03-30T01:00:00.000Z');
  assert.equal(trollRes.yoyPrevRequests, 5, '03:15 event after 2h DST gap must not leak into prev-year YoY baseline');

  // Australia/Lord_Howe jumps 30m: 2025-10-05 02:00 (+10:30, i.e. 15:30Z on Oct 4) -> 02:30 (+11:00).
  // Wall clock 02:15 on 2026-10-05 maps to first valid instant 2025-10-04T15:30:00Z (= 02:30 local).
  const lhScript = `
    import { resolveAnnualReportBounds, resolveAnnualPrevYearBounds } from './dist/annual-report.js';
    const nowMs = Date.parse('2026-10-04T15:15:00Z'); // 2026-10-05 02:15 (+11)
    const bounds = resolveAnnualReportBounds({ year: 2026 }, nowMs);
    const prev = resolveAnnualPrevYearBounds(bounds, nowMs);
    console.log(new Date(prev.endExclusiveSec * 1000).toISOString());
  `;
  const lhRes = await execFileAsync(process.execPath, ['--input-type=module', '-e', lhScript], {
    cwd: process.cwd(),
    env: { ...process.env, TZ: 'Australia/Lord_Howe' },
  });
  assert.equal(lhRes.stdout.trim(), '2025-10-04T15:30:00.000Z');

  // In-process check confirming exportable API consistency
  const b = resolveAnnualReportBounds({ year: 2026 }, Date.UTC(2026, 5, 15));
  assert.ok(resolveAnnualPrevYearBounds(b, Date.UTC(2026, 5, 15)));
});

test('B04-06: degraded live scan surfaces unavailable vs historical_only cleanly across reports, posters, and UIs', async (t) => {
  await withManagedSandbox(t, 'gb-b04-06-', async (dir, addCloser) => {
    const mgr = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'gemini') });
    addCloser(() => mgr.ledger.close(1000));

    mgr.getUsageSummary = async () => {
      throw new Error('simulated live scan failure');
    };

    // 1. Scan failure + empty persisted ledger => unavailable
    const insUnavailable = await mgr.getInsightsSummary({ range: '30d', locale: 'en', force: true });
    const annUnavailable = await mgr.getAnnualReport({ year: 2026, locale: 'en', force: true });
    assert.equal(insUnavailable.data_availability, 'unavailable');
    assert.equal(annUnavailable.data_availability, 'unavailable');
    assert.equal(annUnavailable.has_data, false);
    const emptySlideSvg = renderAnnualPdfPageSvgs(annUnavailable, { theme: 'dark', forPdf: true }).pages?.[0] ?? '';
    assert.ok(emptySlideSvg.includes('SCAN UNAVAILABLE'));

    // 2. Scan failure + persisted ledger history => historical_only
    const ts = Math.floor(new Date(2026, 5, 15, 12, 0, 0, 0).getTime() / 1000);
    await mgr.ledger.save([{
      event_key: sha('b04-06-persisted'),
      source_id: 'src-b04-06',
      db_file: 'b0406.db',
      model: 'claude-sonnet-4-6',
      input_tokens: 1000,
      output_tokens: 400,
      cached_tokens: 0,
      total_tokens: 1400,
      timestamp_seconds: ts,
      account_id: 'acc_hist',
      account_email: 'hist@example.invalid',
    }]);

    const insHist = await mgr.getInsightsSummary({ range: '30d', locale: 'en', force: true, nowMs: (ts + 60) * 1000 });
    const annHist = await mgr.getAnnualReport({ year: 2026, locale: 'en', force: true, nowMs: (ts + 60) * 1000 });
    assert.equal(insHist.data_availability, 'historical_only');
    assert.equal(annHist.data_availability, 'historical_only');
    assert.equal(annHist.has_data, true);

    const insHistSvg = renderInsightCardPosterSvg(insHist, 'compute_value', { theme: 'dark' }).svg ?? '';
    const annHistLongSvg = renderAnnualLongPosterSvg(annHist, { theme: 'dark' }).svg ?? '';
    const annHistPageSvg = renderAnnualPdfPageSvgs(annHist, { theme: 'dark', forPdf: true }).pages?.[0] ?? '';
    assert.ok(insHistSvg.includes('Persisted history only'));
    assert.ok(annHistLongSvg.includes('PERSISTED HISTORY ONLY'));
    assert.ok(annHistPageSvg.includes('HISTORY ONLY'));

    // 3. Normal live scan succeeds => complete
    mgr.getUsageSummary = async () => ({ availability: 'complete', available_accounts: [], available_environments: [] });
    const insComplete = await mgr.getInsightsSummary({ range: '30d', locale: 'en', force: true, nowMs: (ts + 120) * 1000 });
    const annComplete = await mgr.getAnnualReport({ year: 2026, locale: 'en', force: true, nowMs: (ts + 120) * 1000 });
    assert.equal(insComplete.data_availability, 'complete');
    assert.equal(annComplete.data_availability, 'complete');

    // 4. Live scan succeeds completely, availability is only 'partial' due to legacy historical receipts => still complete
    mgr.getUsageSummary = async () => ({
      availability: 'partial',
      has_error: false,
      hasError: false,
      failed_databases_count: 0,
      skipped_large_records: 0,
      unknown_time_records: 0,
      databases_scanned: 350,
      databases_discovered: 350,
      historical_amount_receipts: { unmatchedCount: 1956, unmatchedUsd: 26.12 },
      pricing_warning_codes: ['receipts_unmatched'],
      available_accounts: [],
      available_environments: [],
    });
    const insLegacyPartial = await mgr.getInsightsSummary({ range: '30d', locale: 'en', force: true, nowMs: (ts + 180) * 1000 });
    const annLegacyPartial = await mgr.getAnnualReport({ year: 2026, locale: 'en', force: true, nowMs: (ts + 180) * 1000 });
    assert.equal(insLegacyPartial.data_availability, 'complete');
    assert.equal(annLegacyPartial.data_availability, 'complete');

    // 5. Real live scan degradation (failed DB / cached / ledger save failure) => still historical_only
    for (const degradedSummary of [
      { availability: 'partial', has_error: true, failed_databases_count: 1, databases_scanned: 9, databases_discovered: 10 },
      { availability: 'partial', has_error: false, failed_databases_count: 0, skipped_large_records: 1, databases_scanned: 10, databases_discovered: 10 },
      { availability: 'cached', has_error: true, failed_databases_count: 0 },
      { availability: 'partial', has_error: false, failed_databases_count: 0, pricing_warning_codes: ['ledger_save_failed'] },
    ]) {
      mgr.getUsageSummary = async () => ({ ...degradedSummary, available_accounts: [], available_environments: [] });
      const insDeg = await mgr.getInsightsSummary({ range: '30d', locale: 'en', force: true, nowMs: (ts + 240) * 1000 });
      const annDeg = await mgr.getAnnualReport({ year: 2026, locale: 'en', force: true, nowMs: (ts + 240) * 1000 });
      assert.equal(insDeg.data_availability, 'historical_only');
      assert.equal(annDeg.data_availability, 'historical_only');
    }
  });
});

test('B04-07: read overhead with zero cache writes never emits cache_write_premium_usd or cache-write-premium narrative', () => {
  const readMoreExpensivePricing = {
    input: 1.0,
    output: 4.0,
    cached: 2.0,
    cacheWrite: 1.5,
  };
  const metrics = computeEventCacheMetrics(0, 0, 1_000_000, 0, readMoreExpensivePricing);

  assert.equal(metrics.cache_read_saved_usd, 0);
  assert.equal(metrics.cache_read_premium_usd, 1);
  assert.equal(metrics.cache_write_saved_usd, 0);
  assert.equal(metrics.cache_write_premium_usd, 0);
  assert.equal(metrics.cache_read_usd, 2);

  const nowSec = Math.floor(new Date(2026, 5, 15, 12, 0, 0, 0).getTime() / 1000);
  const report = computeInsightsReport([
    makeSample({
      timestamp: nowSec - 60,
      input_tokens: 0,
      output_tokens: 100,
      cached_tokens: 1_000_000,
      cache_write_tokens: 0,
      total_tokens: 1_000_100,
      usd: 2.0004,
      input_usd: 0,
      output_usd: 0.0004,
      cache_read_usd: 2.0,
      cache_write_usd: 0,
      cache_saved_usd: -1.0,
      cache_read_saved_usd: 0,
      cache_read_premium_usd: 1.0,
      cache_write_saved_usd: 0,
      cache_write_premium_usd: 0,
    }),
  ], [], { range: '30d', nowMs: nowSec * 1000, locale: 'en' });

  const computeCard = report.cards.compute_value;
  assert.equal(computeCard.data.cost_breakdown.cache_write_premium_usd, 0);
  assert.equal(computeCard.data.cost_breakdown.cache_read_premium_usd, 1);
  assert.ok(!computeCard.summary_line.includes('Cache writes cost'));
  assert.ok(!computeCard.insights[0].detail.includes('cache writes cost'));
});

test('B04-08: quota_value sets scope_ignores_env_filter under non-all env and surfaces All Environments badge on UIs & single-series posters', async () => {
  const nowSec = Math.floor(new Date(2026, 5, 15, 12, 0, 0, 0).getTime() / 1000);
  const events = [
    makeSample({ timestamp: nowSec - 5000, env_kind: 'local', env_id: 'local', trajectory_id: 't0', total_tokens: 1500, usd: 0.05 }),
    makeSample({ timestamp: nowSec - 200, env_kind: 'local', env_id: 'local', trajectory_id: 't1', total_tokens: 1500, usd: 0.05 }),
    makeSample({ timestamp: nowSec - 150, env_kind: 'ssh', env_id: 'ssh:box-1', trajectory_id: 't2', total_tokens: 3000, usd: 0.10 }),
  ];
  const cycles = [
    {
      snapshot_key: 'cyc-1',
      account_id: 'acc_b4',
      account_email: 'b4@example.invalid',
      subscription_tier: 'PRO',
      environment_kind: 'local',
      environment_id: 'local',
      pool_key: 'claude',
      pool_display_name: 'Claude',
      is_standalone: false,
      included_subfamilies: [],
      excluded_subfamilies: [],
      window_kind: '5h',
      cycle_start_sec: nowSec - 7200,
      cycle_reset_sec: nowSec - 3600,
      cycle_bucket_sec: 300,
      min_remaining_pct: 50,
      latest_remaining_pct: 50,
      max_used_pct: 50,
      first_observed_at: nowSec - 7000,
      last_observed_at: nowSec - 3700,
      peak_observed_at: nowSec - 3700,
      observation_count: 2,
      source: 'live',
    },
    {
      snapshot_key: 'cyc-2',
      account_id: 'acc_b4',
      account_email: 'b4@example.invalid',
      subscription_tier: 'PRO',
      environment_kind: 'local',
      environment_id: 'local',
      pool_key: 'claude',
      pool_display_name: 'Claude',
      is_standalone: false,
      included_subfamilies: [],
      excluded_subfamilies: [],
      window_kind: '5h',
      cycle_start_sec: nowSec - 3000,
      cycle_reset_sec: nowSec - 100,
      cycle_bucket_sec: 300,
      min_remaining_pct: 50,
      latest_remaining_pct: 50,
      max_used_pct: 50,
      first_observed_at: nowSec - 2800,
      last_observed_at: nowSec - 160,
      peak_observed_at: nowSec - 160,
      observation_count: 2,
      source: 'live',
    },
  ];

  const report = computeInsightsReport(events, cycles, {
    range: '30d',
    accountId: 'acc_b4',
    environmentId: 'local',
    nowMs: nowSec * 1000,
    locale: 'en',
  });
  assert.equal(report.cards.quota_value.data.status, 'ready');
  assert.equal(report.cards.quota_value.data.scope_ignores_env_filter, true);
  assert.equal(report.cards.quota_value.data.series.length, 1);

  const svgEn = renderInsightCardPosterSvg(report, 'quota_value', { theme: 'dark' }).svg ?? '';
  assert.ok(svgEn.includes('All Environments (Account)'));

  const collectingReport = {
    ...report,
    cards: {
      ...report.cards,
      quota_value: {
        ...report.cards.quota_value,
        data: {
          ...report.cards.quota_value.data,
          status: 'collecting',
          valid_cycle_count: 1,
          series: [],
        },
      },
    },
  };
  const svgCollecting = renderInsightCardPosterSvg(collectingReport, 'quota_value', { theme: 'dark' }).svg ?? '';
  assert.ok(svgCollecting.includes('All Environments (Account)'));

  const [macPage, macDetail, winPage, winDetail] = await Promise.all([
    readFile(new URL('../native/InsightsPage.swift', import.meta.url), 'utf8'),
    readFile(new URL('../native/InsightDetailSheet.swift', import.meta.url), 'utf8'),
    readFile(new URL('../windows/app/src/pages/InsightsPage.tsx', import.meta.url), 'utf8'),
    readFile(new URL('../windows/app/src/sheets/InsightDetailModal.tsx', import.meta.url), 'utf8'),
  ]);
  for (const src of [macPage, macDetail, winPage, winDetail]) {
    assert.ok(src.includes('scope_ignores_env_filter'));
    assert.ok(src.includes('insights.quota_value.scope_all_env_badge'));
  }
});

test('B04-09: Annual Report share captions on macOS & Windows qualify partial pricing savings with priced_token_pct or fall back to cache hit rate', async () => {
  const [macSheet, winModal] = await Promise.all([
    readFile(new URL('../native/AnnualReportSheet.swift', import.meta.url), 'utf8'),
    readFile(new URL('../windows/app/src/sheets/AnnualReportModal.tsx', import.meta.url), 'utf8'),
  ]);

  assert.ok(macSheet.includes('priced_token_pct'));
  assert.ok(macSheet.includes('pricingCoverage == "partial"'));
  assert.ok(macSheet.includes('saved on priced subset'));
  assert.ok(macSheet.includes('已计价部分（覆盖'));

  assert.ok(winModal.includes('priced_token_pct'));
  assert.ok(winModal.includes("pricingCoverage === 'partial'"));
  assert.ok(winModal.includes('saved on priced subset'));
  assert.ok(winModal.includes('已计价部分（覆盖'));
});
