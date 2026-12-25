import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  extractThinkingEffort,
  normalizeThinkingEffort,
} from '../dist/model-identity.js';
import {
  GENERATION_PROJECTION,
  USAGE_PROJECTION_VERSION,
} from '../dist/protobuf-projection.js';
import { ProtobufWriter as W } from '../dist/protobuf.js';
import {
  MAX_CUSTOM_DATE_RANGE_DAYS,
  MIN_SPEED_DURATION_SECONDS,
  MIN_SPEED_OUTPUT_TOKENS,
  WeightedSpeedTracker,
  computeEventOutputTps,
  parseLocalDateRange,
  roundOutputTps,
} from '../dist/usage-speed.js';
import {
  parseProtobufDurationSeconds,
  scanDatabaseEvents,
} from '../dist/usage-scanner.js';
import { syncRemoteSessionUsage } from '../dist/remote-usage-sync.js';
import { UsageLedger } from '../dist/usage-ledger.js';
import { ledgerEventPage } from '../dist/usage-aggregate.js';
import { buildUsageSummaryReport } from '../dist/usage-report.js';
import { UsageStatsManager } from '../dist/usage.js';
import { projectUsagePeriodSummary } from '../dist/ipc-projections.js';
import { sendBackendRpc, stopBackendChild } from './test-ipc.mjs';

function encodeDuration(seconds, nanos = 0) {
  const parts = [];
  if (seconds !== 0) parts.push(W.encodeVarintField(1, BigInt(seconds)));
  if (nanos !== 0) parts.push(W.encodeVarintField(2, BigInt(nanos)));
  return Buffer.concat(parts);
}

function makeGenBlob({
  model = 'gemini-3.8-flash',
  label,
  input = 1000,
  output = 200,
  cached = 0,
  cacheWrite = 0,
  timestampSec = 1763700000,
  ttft,
  streaming,
  execution = 'exec-1',
  paddingBytes = 0,
}) {
  const usageFields = [
    W.encodeField(1, 0, W.encodeVarint(0)),
    W.encodeField(2, 0, W.encodeVarint(input)),
    W.encodeField(3, 0, W.encodeVarint(output)),
  ];
  if (cacheWrite > 0) usageFields.push(W.encodeField(4, 0, W.encodeVarint(cacheWrite)));
  if (cached > 0) usageFields.push(W.encodeField(5, 0, W.encodeVarint(cached)));

  const wrappedFields = [
    W.encodeField(4, 2, Buffer.concat(usageFields)),
    W.encodeString(19, model),
  ];
  if (label) wrappedFields.push(W.encodeString(21, label));
  if (timestampSec > 0) {
    const innerTiming = W.encodeVarintField(1, timestampSec);
    wrappedFields.push(W.encodeField(9, 2, W.encodeField(4, 2, innerTiming)));
  }
  if (ttft) {
    wrappedFields.push(W.encodeLengthDelimited(11, encodeDuration(ttft.seconds ?? 0, ttft.nanos ?? 0)));
  }
  if (streaming) {
    wrappedFields.push(W.encodeLengthDelimited(12, encodeDuration(streaming.seconds ?? 0, streaming.nanos ?? 0)));
  }

  const rootFields = [];
  if (paddingBytes > 0) {
    rootFields.push(W.encodeLengthDelimited(8, Buffer.alloc(paddingBytes)));
  }
  rootFields.push(W.encodeField(1, 2, Buffer.concat(wrappedFields)));
  if (execution) rootFields.push(W.encodeString(4, execution));
  return Buffer.concat(rootFields);
}

async function withTempDir(t, fn) {
  const root = await mkdtemp(join(tmpdir(), 'gb-usage-enh-'));
  const cleanups = [];
  t.after(async () => {
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      try {
        await cleanups[i]();
      } catch {}
    }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return fn(root, (cleanup) => cleanups.push(cleanup));
}

test('normalizeThinkingEffort & extractThinkingEffort support all 8 levels and prefer specific effort over thinking', () => {
  assert.equal(normalizeThinkingEffort('Minimal'), 'minimal');
  assert.equal(normalizeThinkingEffort('(Extra Low)'), 'extra_low');
  assert.equal(normalizeThinkingEffort('extra-low'), 'extra_low');
  assert.equal(normalizeThinkingEffort('LOW'), 'low');
  assert.equal(normalizeThinkingEffort('medium'), 'medium');
  assert.equal(normalizeThinkingEffort('High'), 'high');
  assert.equal(normalizeThinkingEffort('XHigh'), 'xhigh');
  assert.equal(normalizeThinkingEffort('Extra High'), 'xhigh');
  assert.equal(normalizeThinkingEffort('extra-high'), 'xhigh');
  assert.equal(normalizeThinkingEffort('max'), 'max');
  assert.equal(normalizeThinkingEffort('Thinking'), 'thinking');
  assert.equal(normalizeThinkingEffort('unknown-mode'), undefined);
  assert.equal(normalizeThinkingEffort(null), undefined);

  assert.equal(extractThinkingEffort('gemini-3.8-flash-minimal', null), 'minimal');
  assert.equal(extractThinkingEffort('gemini-4-carbon-extra-low', null), 'extra_low');
  assert.equal(extractThinkingEffort('gemini-4-hydrogen-tiered-low', null), 'low');
  assert.equal(extractThinkingEffort('gpt-oss-120b-medium', null), 'medium');
  assert.equal(extractThinkingEffort('publishers/google/models/gemini-4-carbon-high:generateContent', null), 'high');
  assert.equal(extractThinkingEffort('gemini-4-hydrogen-tiered-extra-high', null), 'xhigh');
  assert.equal(extractThinkingEffort('gemini-4-neon-tiered-extra', null), 'xhigh');
  assert.equal(extractThinkingEffort('claude-opus-5-5-max', null), 'max');
  assert.equal(extractThinkingEffort('claude-3-7-sonnet-thinking', 'Claude 3.7 Sonnet (Thinking)'), 'thinking');

  assert.equal(extractThinkingEffort(null, 'Gemini 3.8 Flash (XHigh)'), 'xhigh');
  assert.equal(extractThinkingEffort(null, 'Gemini 3.8 Flash (Extra High)'), 'xhigh');
  assert.equal(extractThinkingEffort(null, 'Gemini 3.8 Flash (Extra Low)'), 'extra_low');
  assert.equal(extractThinkingEffort(null, 'Gemini 3.8 Flash (Minimal)'), 'minimal');
  assert.equal(extractThinkingEffort(null, 'Gemini 4 Argon (Max)'), 'max');
  assert.equal(extractThinkingEffort(null, 'Gemini 3.8 Flash Extra High'), 'xhigh');
  assert.equal(extractThinkingEffort('gemini-flash-worker-agy', 'Orchestrator (Gemini 3.8 Flash (High))'), 'high');
  assert.equal(extractThinkingEffort('gemini-flash-worker-agy', 'Gemini 3.8 Flash (Medium) (Orchestrator)'), 'medium');

  assert.equal(extractThinkingEffort('claude-opus-5-5-thinking-high', 'Claude Opus 5.5 (Thinking)'), 'high');
  assert.equal(extractThinkingEffort('claude-opus-5-5-thinking', 'Claude Opus 5.5 (Thinking) (XHigh)'), 'xhigh');
  assert.equal(extractThinkingEffort('claude-opus-5-5-high', 'Claude Opus 5.5 (Thinking)'), 'high');
  assert.equal(extractThinkingEffort('gemini-3.8-flash', 'Gemini 3.8 Flash'), undefined);
});

test('computeEventOutputTps & WeightedSpeedTracker enforce D4 noise floor, 1-decimal rounding, and full weighted throughput', () => {
  assert.equal(MIN_SPEED_DURATION_SECONDS, 0.1);
  assert.equal(MIN_SPEED_OUTPUT_TOKENS, 10);

  assert.equal(roundOutputTps(33.36), 33.4);
  assert.equal(roundOutputTps(33.34), 33.3);
  assert.equal(computeEventOutputTps({ output_tokens: 150, streaming_duration_seconds: 3 }), 50);
  assert.equal(computeEventOutputTps({ output_tokens: 10, streaming_duration_seconds: 0.1 }), 100);
  // D4 noise floor filters
  assert.equal(computeEventOutputTps({ output_tokens: 9, streaming_duration_seconds: 1 }), null);
  assert.equal(computeEventOutputTps({ output_tokens: 50, streaming_duration_seconds: 0.09 }), null);
  assert.equal(computeEventOutputTps({ output_tokens: 0, streaming_duration_seconds: 3 }), null);
  assert.equal(computeEventOutputTps({ output_tokens: 100, streaming_duration_seconds: 0 }), null);
  assert.equal(computeEventOutputTps({ output_tokens: 100, streaming_duration_seconds: -2 }), null);
  assert.equal(computeEventOutputTps({ output_tokens: 100, streaming_duration_seconds: Number.NaN }), null);
  assert.equal(computeEventOutputTps({ output_tokens: 100 }), null);

  const emptyTracker = new WeightedSpeedTracker();
  assert.deepEqual(emptyTracker.summary(), {
    avg_output_tps: null,
    median_output_tps: null,
    speed_sample_count: 0,
    speed_output_tokens: 0,
    speed_duration_seconds: 0,
  });

  // Rejects sub-threshold samples without polluting token/duration totals
  const tracker = new WeightedSpeedTracker();
  assert.equal(tracker.add({ output_tokens: 9, streaming_duration_seconds: 2, timestamp_seconds: 999 }), false);
  assert.equal(tracker.add({ output_tokens: 50, streaming_duration_seconds: 0.05, timestamp_seconds: 999 }), false);
  assert.equal(tracker.add({ output_tokens: 500, timestamp_seconds: 999 }), false);

  // Weighted throughput weights by streaming duration / output tokens: (100 + 1000) / (1 + 20) = 52.38 -> 52.4
  assert.equal(tracker.add({ output_tokens: 100, streaming_duration_seconds: 1, timestamp_seconds: 10 }), true);
  assert.equal(tracker.add({ output_tokens: 1000, streaming_duration_seconds: 20, timestamp_seconds: 20 }), true);
  assert.deepEqual(tracker.summary(), {
    avg_output_tps: 52.4,
    median_output_tps: 52.4,
    speed_sample_count: 2,
    speed_output_tokens: 1100,
    speed_duration_seconds: 21,
  });

  // 1-decimal rounding check
  const round1Tracker = new WeightedSpeedTracker();
  round1Tracker.add({ output_tokens: 100, streaming_duration_seconds: 3, timestamp_seconds: 10 }); // 33.333...
  assert.deepEqual(round1Tracker.summary(), {
    avg_output_tps: 33.3,
    median_output_tps: 33.3,
    speed_sample_count: 1,
    speed_output_tokens: 100,
    speed_duration_seconds: 3,
  });
  round1Tracker.add({ output_tokens: 104, streaming_duration_seconds: 3, timestamp_seconds: 11 }); // 204 / 6 = 34
  assert.deepEqual(round1Tracker.summary(), {
    avg_output_tps: 34,
    median_output_tps: 34,
    speed_sample_count: 2,
    speed_output_tokens: 204,
    speed_duration_seconds: 6,
  });
});

test('GENERATION_PROJECTION, parseProtobufDurationSeconds, and scanDatabaseEvents extract TTFT, streaming duration, and effort', async t => {
  assert.equal(USAGE_PROJECTION_VERSION, 7);
  assert.equal(GENERATION_PROJECTION[1][11], true);
  assert.equal(GENERATION_PROJECTION[1][12], true);

  assert.equal(parseProtobufDurationSeconds(encodeDuration(2, 487_000_000)), 2.487);
  assert.equal(parseProtobufDurationSeconds(encodeDuration(0, 350_000_000)), 0.35);
  assert.equal(parseProtobufDurationSeconds(encodeDuration(86400, 0)), 86400);
  assert.equal(parseProtobufDurationSeconds(encodeDuration(0, 0)), undefined);
  assert.equal(parseProtobufDurationSeconds(encodeDuration(86401, 0)), undefined);
  assert.equal(parseProtobufDurationSeconds(encodeDuration(86400, 1)), undefined);
  assert.equal(parseProtobufDurationSeconds(Buffer.from('ffffffffffffffffff01', 'hex')), undefined);
  assert.equal(parseProtobufDurationSeconds(Buffer.from([0x08, 0x80])), undefined);

  await withTempDir(t, async (root, defer) => {
    const convDir = join(root, 'antigravity', 'conversations');
    await mkdir(convDir, { recursive: true });
    const dbPath = join(convDir, 'speed-proj.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);');
    const ts = Math.floor(Date.now() / 1000) - 60;
    const blobWithoutDuration = makeGenBlob({
      model: 'gemini-4-hydrogen-tiered-high',
      label: 'Gemini 4 Hydrogen (High)',
      input: 100,
      output: 400,
      timestampSec: ts,
      execution: 'exec-same',
    });
    const blobWithDurationAndPadding = makeGenBlob({
      model: 'gemini-4-hydrogen-tiered-high',
      label: 'Gemini 4 Hydrogen (High)',
      input: 100,
      output: 400,
      timestampSec: ts,
      ttft: { seconds: 0, nanos: 420_000_000 },
      streaming: { seconds: 4, nanos: 0 },
      execution: 'exec-same',
      paddingBytes: 17 * 1024 * 1024,
    });
    db.prepare('INSERT INTO gen_metadata VALUES(?, ?)').run(0, blobWithoutDuration);
    db.prepare('INSERT INTO gen_metadata VALUES(?, ?)').run(1, blobWithDurationAndPadding);
    db.close();

    const mgr = new UsageStatsManager({ geminiDir: root, stateDir: join(root, 'state') });
    defer(() => mgr.shutdown());
    const scan = await mgr.scanDatabaseEvents(dbPath, true);
    assert.equal(scan.hasError, false);
    assert.equal(scan.skippedLargeRecords, 0);
    assert.equal(scan.events.length, 2);

    const [ev0, ev1] = scan.events;
    assert.equal(ev0.model, 'gemini-4-hydrogen');
    assert.equal(ev0.thinking_effort, 'high');
    assert.equal(ev0.ttft_seconds, undefined);
    assert.equal(ev0.streaming_duration_seconds, undefined);

    assert.equal(ev1.model, 'gemini-4-hydrogen');
    assert.equal(ev1.thinking_effort, 'high');
    assert.equal(ev1.ttft_seconds, 0.42);
    assert.equal(ev1.streaming_duration_seconds, 4);

    const refDir = join(root, 'ref-dir');
    await mkdir(refDir, { recursive: true });
    const dbRefPath = join(refDir, 'speed-proj.db');
    const dbRef = new DatabaseSync(dbRefPath);
    dbRef.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);');
    dbRef.prepare('INSERT INTO gen_metadata VALUES(?, ?)').run(1, makeGenBlob({
      model: 'gemini-4-hydrogen-tiered-high',
      label: 'Gemini 4 Hydrogen (High)',
      input: 100,
      output: 400,
      timestampSec: ts,
      execution: 'exec-same',
    }));
    dbRef.close();
    const scanRef = await scanDatabaseEvents({
      discoveredStats: new Map(),
      fileCache: new Map(),
      setFileCacheEntry: () => {},
      markFileCacheDirty: () => {},
      lookupObservedContext: () => null,
      loadUsageLedger: async () => {},
      upsertLedger: () => {},
      getLedgerEvent: () => undefined,
    }, dbRefPath, true);
    assert.equal(scanRef.events[0].legacy_event_key, ev1.legacy_event_key);
    assert.equal(scanRef.events[0].model, ev1.model);
  });
});

test('remote-usage-sync extracts durations & thinking_effort and ledger preserves them across merges', async t => {
  const t0 = Date.UTC(2026, 10, 22, 12, 0, 0);
  const res = await syncRemoteSessionUsage({
    target: {
      remoteKey: 'rk-speed-1',
      hostLabel: 'demo-ssh-host',
      email: 'remote@example.invalid',
      accountType: 'consumer',
      lastIdentityVerifiedAt: t0,
      rpcClient: {
        async getAllCascadeTrajectories() {
          return {
            ok: true,
            data: [
              {
                cascadeId: 'conv-remote-speed',
                trajectoryId: 'traj-remote-speed',
                trajectoryType: 2,
                stepCount: 2,
                lastModifiedTime: '2026-11-22T11:59:00Z',
              },
            ],
          };
        },
        async getGeneratorMetadata() {
          return {
            ok: true,
            data: [
              {
                stepIndices: [1],
                executionId: 'exec-rem-1',
                responseModel: 'gemini-4-hydrogen-tiered-extra-high',
                modelDisplayName: 'Gemini 4 Hydrogen (Thinking)',
                timeToFirstToken: '0.55s',
                streamingDuration: { seconds: 5, nanos: 0 },
                createdAt: '2026-11-22T11:58:00Z',
                usage: { inputTokens: '500', outputTokens: '250', cacheReadTokens: '0' },
              },
            ],
          };
        },
        async getTrajectorySteps() {
          return { ok: true, data: [] };
        },
      },
    },
    nowMs: t0,
  });

  assert.equal(res.ok, true);
  assert.equal(res.events.length, 1);
  const remEv = res.events[0];
  assert.equal(remEv.model, 'gemini-4-hydrogen');
  assert.equal(remEv.thinking_effort, 'xhigh');
  assert.equal(remEv.ttft_seconds, 0.55);
  assert.equal(remEv.streaming_duration_seconds, 5);

  await withTempDir(t, async (stateDir, defer) => {
    const mgr = new UsageStatsManager({ stateDir, geminiDir: join(stateDir, 'empty-gemini') });
    defer(() => mgr.shutdown());
    const legacyKey = createHash('sha256').update('remote-legacy-1').digest('hex');
    await mgr.ingestRemoteUsageBatch([
      {
        event_key: remEv.event_key,
        legacy_event_key: legacyKey,
        source_id: remEv.source_id,
        source_observed_at: t0,
        generation_index: 0,
        account_confidence: 'observed',
        account_email: 'remote@example.invalid',
        model: 'gemini-4-hydrogen-tiered-extra-high',
        input_tokens: 500,
        output_tokens: 250,
        cached_tokens: 0,
        total_tokens: 750,
        timestamp_seconds: Math.floor(t0 / 1000) - 60,
        streaming_duration_seconds: 5,
        ttft_seconds: 0.55,
        environment_kind: 'ssh',
        environment_id: 'ssh:demo',
        environment_label: 'demo-ssh-host',
      },
    ]);

    await mgr.ingestRemoteUsageBatch([
      {
        event_key: remEv.event_key,
        legacy_event_key: legacyKey,
        source_id: remEv.source_id,
        source_observed_at: t0 + 5000,
        generation_index: 0,
        account_confidence: 'observed',
        account_email: 'remote@example.invalid',
        model: 'gemini-4-hydrogen',
        input_tokens: 500,
        output_tokens: 250,
        cached_tokens: 0,
        total_tokens: 750,
        timestamp_seconds: Math.floor(t0 / 1000) - 60,
        environment_kind: 'ssh',
        environment_id: 'ssh:demo',
        environment_label: 'demo-ssh-host',
      },
    ]);

    const checkLedger = new UsageLedger(stateDir);
    defer(() => checkLedger.close());
    const reloaded = await checkLedger.load();
    assert.equal(reloaded.length, 1);
    assert.equal(reloaded[0].thinking_effort, 'xhigh');
    assert.equal(reloaded[0].streaming_duration_seconds, 5);
    assert.equal(reloaded[0].ttft_seconds, 0.55);
  });
});

test('by_model_effort, hasThinkingEffortVariants, speed medians, and custom date range align across report and ledger', async t => {
  await withTempDir(t, async (stateDir, defer) => {
    const prices = {
      'gemini-4-neon': { model: 'gemini-4-neon', input: 1, output: 4, cached: 0.1 },
      'gemini-4-hydrogen': { model: 'gemini-4-hydrogen', input: 4, output: 20, cached: 0.2, cacheWrite: 5 },
    };
    const day1 = '2026-11-10';
    const day2 = '2026-11-11';
    const day3 = '2026-11-12';
    const tsDay1H9 = Math.floor(new Date(2026, 10, 10, 9, 15, 0, 0).getTime() / 1000);
    const tsDay1H14 = Math.floor(new Date(2026, 10, 10, 14, 30, 0, 0).getTime() / 1000);
    const tsDay3H10 = Math.floor(new Date(2026, 10, 12, 10, 0, 0, 0).getTime() / 1000);
    const tsOutside = Math.floor(new Date(2026, 10, 15, 10, 0, 0, 0).getTime() / 1000);
    const now = tsOutside + 3600;

    const mkKey = label => createHash('sha256').update(label).digest('hex');
    const events = [
      {
        event_key: mkKey('ev-1'),
        source_id: 'src-1',
        model: 'gemini-4-hydrogen-tiered-high',
        input_tokens: 1000,
        output_tokens: 200,
        cached_tokens: 0,
        total_tokens: 1200,
        timestamp_seconds: tsDay1H9,
        streaming_duration_seconds: 4, // 50 tok/s
        ttft_seconds: 0.4,
      },
      {
        event_key: mkKey('ev-2'),
        source_id: 'src-1',
        model: 'gemini-4-hydrogen',
        thinking_effort: 'xhigh',
        input_tokens: 2000,
        output_tokens: 600,
        cached_tokens: 0,
        total_tokens: 2600,
        timestamp_seconds: tsDay1H14,
        streaming_duration_seconds: 6, // 100 tok/s
        ttft_seconds: 0.6,
      },
      {
        event_key: mkKey('ev-3'),
        source_id: 'src-1',
        model: 'gemini-4-hydrogen',
        input_tokens: 500,
        output_tokens: 100,
        cached_tokens: 0,
        total_tokens: 600,
        timestamp_seconds: tsDay3H10,
        streaming_duration_seconds: 5, // 20 tok/s
      },
      {
        event_key: mkKey('ev-4'),
        source_id: 'src-1',
        model: 'gemini-4-neon-tiered-medium',
        input_tokens: 400,
        output_tokens: 300,
        cached_tokens: 0,
        total_tokens: 700,
        timestamp_seconds: tsOutside,
        streaming_duration_seconds: 3, // 100 tok/s
      },
    ];

    const multiRange = parseLocalDateRange(day1, day3);
    assert.equal(multiRange.dayCount, 3);
    assert.equal(multiRange.isSingleDay, false);

    const smallReport = buildUsageSummaryReport({
      allEvents: events,
      effectiveEvents: events,
      knownReceiptKeys: new Set(events.map(e => e.event_key)),
      unattributedRequests: 4,
      unattributedTokens: 5100,
      accountMap: new Map([['all', { id: 'all', label: 'All Accounts', type: 'all', total_tokens: 5100, request_count: 4 }]]),
      accountId: 'all',
      accKey: 'all',
      now,
      rawPricing: prices,
      pricing: prices,
      calKey: '2026-11-15',
      rateLocks: {},
      resolvePricing: (table, name) => table[name] ?? null,
      lockedCost: () => 0.05,
      dbPathsCount: 1,
      archivedDbCount: 0,
      lastDiscoveredDatabaseCount: 1,
      cachedDatabasesCount: 0,
      liveEventsCount: 4,
      generationsScanned: 4,
      skippedLargeRecords: 0,
      failedDatabasesCount: 0,
      diagnostics: [],
      ledgerCorrupt: false,
      archivedUnavailable: false,
      storageWarnings: new Set(),
      pricingWarnings: [],
      customRange: multiRange,
    });

    const ledger = new UsageLedger(stateDir);
    defer(() => ledger.close());
    await ledger.save(events, { billingPrices: prices });
    const aggReport = await ledger.aggregate({
      prices,
      accounts: [],
      now,
      customRange: multiRange,
    });

    for (const report of [smallReport, aggReport]) {
      assert.deepEqual(
        report.all_time.by_model.map(m => m.model).sort(),
        ['gemini-4-hydrogen', 'gemini-4-neon']
      );
      const hydrogenModel = report.all_time.by_model.find(m => m.model === 'gemini-4-hydrogen');
      assert.equal(hydrogenModel.total_tokens, 4400);
      assert.equal(hydrogenModel.speed_sample_count, 3);
      assert.equal(hydrogenModel.speed_output_tokens, 900);
      assert.equal(hydrogenModel.speed_duration_seconds, 15);
      assert.equal(hydrogenModel.avg_output_tps, 60);
      assert.equal(hydrogenModel.median_output_tps, 60);

      assert.equal(report.all_time.by_model_effort.length, 4);
      assert.deepEqual(
        report.all_time.by_model_effort.map(m => `${m.model}::${m.thinking_effort ?? ''}`),
        [
          'gemini-4-hydrogen::xhigh',
          'gemini-4-hydrogen::high',
          'gemini-4-neon::medium',
          'gemini-4-hydrogen::',
        ]
      );
      assert.equal(report.all_time.by_model_effort[0].avg_output_tps, 100);
      assert.equal(report.all_time.by_model_effort[1].priced, true);
      assert.equal(report.all_time.by_model_effort[1].pricingKey, 'gemini-4-hydrogen');
      assert.equal(report.all_time.by_model_effort[1].avg_output_tps, 50);

      assert.equal(report.all_time.totals.speed_sample_count, 4);
      assert.equal(report.all_time.totals.speed_output_tokens, 1200);
      assert.equal(report.all_time.totals.speed_duration_seconds, 18);
      assert.equal(report.all_time.totals.avg_output_tps, 66.7);
      assert.equal(report.all_time.totals.median_output_tps, 66.7);

      assert.equal(report.custom.totals.total_tokens, 4400);
      assert.equal(report.custom.totals.request_count, 3);
      assert.equal(report.custom.totals.avg_output_tps, 60);
      assert.equal(report.custom.totals.median_output_tps, 60);
      assert.equal(report.custom.totals.speed_sample_count, 3);
      assert.equal(report.custom.totals.speed_output_tokens, 900);
      assert.equal(report.custom.totals.speed_duration_seconds, 15);
      assert.deepEqual(
        report.custom_daily_trends.map(d => [d.date, d.total_tokens]),
        [
          [day1, 3800],
          [day2, 0],
          [day3, 600],
        ]
      );
      assert.equal(report.custom_hourly, undefined);
    }

    const projectedMulti = projectUsagePeriodSummary(aggReport, 'custom', { includeAllPeriods: true });
    assert.equal(projectedMulti.period, 'custom');
    assert.equal(projectedMulti.summary.totalTokens, 4400);
    assert.equal(projectedMulti.summary.avgOutputTps, 60);
    assert.equal(projectedMulti.summary.medianOutputTps, 60);
    assert.equal(projectedMulti.summary.speedSampleCount, 3);
    assert.equal(projectedMulti.summary.speedOutputTokens, 900);
    assert.equal(projectedMulti.summary.speedDurationSeconds, 15);
    assert.equal(projectedMulti.hasThinkingEffortVariants, true);
    assert.equal(projectedMulti.has_thinking_effort_variants, true);
    assert.equal(projectedMulti.byModel.length, 1);
    assert.equal(projectedMulti.byModelEffort.length, 3);
    assert.equal(projectedMulti.dailyTrends.length, 3);
    assert.deepEqual(projectedMulti.todayHourly, []);
    assert.deepEqual(projectedMulti.customRange, multiRange);
    assert.deepEqual(Object.keys(projectedMulti.periods).sort(), ['30d', '7d', 'all', 'today']);

    // Day 3 only has ev-3 without thinking_effort -> hasThinkingEffortVariants must auto-hide (false)
    const day3Only = parseLocalDateRange(day3, day3);
    const aggDay3 = await ledger.aggregate({ prices, accounts: [], now, customRange: day3Only });
    const projectedDay3 = projectUsagePeriodSummary(aggDay3, 'custom');
    assert.equal(projectedDay3.hasThinkingEffortVariants, false);
    assert.equal(projectedDay3.has_thinking_effort_variants, false);

    // Single-day range builds custom_hourly + ledgerEventPage filtering
    const singleRange = parseLocalDateRange(day1, day1);
    assert.equal(singleRange.isSingleDay, true);
    const aggSingle = await ledger.aggregate({
      prices,
      accounts: [],
      now,
      customRange: singleRange,
    });
    assert.equal(aggSingle.custom.totals.total_tokens, 3800);
    assert.deepEqual(
      aggSingle.custom_hourly.map(h => [h.hour, h.total_tokens]),
      [
        ['2026-11-10 09:00', 1200],
        ['2026-11-10 14:00', 2600],
      ]
    );
    const projectedSingle = projectUsagePeriodSummary(aggSingle, 'custom');
    assert.equal(projectedSingle.todayHourly.length, 2);

    const dbRead = new DatabaseSync(ledger.path, { readOnly: false });
    try {
      const page = ledgerEventPage(dbRead, {
        snapshot: aggSingle.ledger_snapshot,
        period: 'custom',
        query: '',
        offset: 0,
        limit: 50,
        customRange: singleRange,
      });
      assert.equal(page.total, 2);
      assert.equal(page.rows[0].thinking_effort, 'xhigh');
      assert.equal(page.rows[0].streaming_duration_seconds, 6);
      assert.equal(page.rows[0].ttft_seconds, 0.6);
      assert.equal(page.rows[0].output_tps, 100);
      assert.equal(page.rows[1].thinking_effort, 'high');
      assert.equal(page.rows[1].output_tps, 50);
    } finally {
      dbRead.close();
    }

    const longRange = parseLocalDateRange('2020-01-01', '2026-11-15');
    assert.ok(longRange.dayCount > 366);
    const aggLong = await ledger.aggregate({ prices, accounts: [], now, customRange: longRange });
    assert.equal(aggLong.custom_daily_trends.length, 3);
  });
});

test('parseLocalDateRange validates calendar dates, ordering, leap years, and max 3660-day bound', () => {
  assert.equal(MAX_CUSTOM_DATE_RANGE_DAYS, 3660);
  assert.throws(() => parseLocalDateRange('2026-02-30', '2026-03-01'), /calendar|date|日期/i);
  assert.throws(() => parseLocalDateRange('2025-02-29', '2025-03-01'), /calendar|date|日期/i);
  assert.throws(() => parseLocalDateRange('2026-13-01', '2026-13-02'), /calendar|date|日期/i);
  assert.throws(() => parseLocalDateRange('2026/11/01', '2026-11-02'), /YYYY-MM-DD|format|格式/i);
  assert.throws(() => parseLocalDateRange('2026-11-10', '2026-11-05'), /Start date|before|after|开始日期|结束日期|早于|晚于|大于|小于/i);
  assert.throws(() => parseLocalDateRange('2010-01-01', '2025-01-01'), /3660/);

  const leap = parseLocalDateRange('2024-02-29', '2024-02-29');
  assert.equal(leap.isSingleDay, true);
  assert.equal(leap.dayCount, 1);

  const maxAllowed = parseLocalDateRange('2016-01-01', '2026-01-07');
  assert.equal(maxAllowed.dayCount, 3660);
});

test('UsageStatsManager caps custom:* summary cache entries at 8 LRU entries without evicting base period cache', async t => {
  await withTempDir(t, async (dir, defer) => {
    const mockGeminiDir = join(dir, 'gemini');
    await mkdir(join(mockGeminiDir, 'antigravity', 'conversations'), { recursive: true });
    const mgr = new UsageStatsManager({ geminiDir: mockGeminiDir, stateDir: dir });
    defer(() => mgr.shutdown());

    await mgr.getUsageSummary(false);
    for (let day = 1; day <= 10; day += 1) {
      const dateStr = `2026-11-${String(day).padStart(2, '0')}`;
      await mgr.getUsageSummary(false, undefined, undefined, parseLocalDateRange(dateStr, dateStr));
    }
    const keys = [...mgr.cachedSummariesByAccount.keys()];
    const customKeys = keys.filter(k => k.includes('|custom:'));
    assert.equal(customKeys.length, 8, 'custom:* 缓存必须严格限制为 8 组 LRU 上限');
    assert.equal(keys.includes('all|env:all'), true, '基础缓存条目不得被自定义范围缓存驱逐');
    assert.equal(customKeys.some(k => k.includes('2026-11-01')), false);
    assert.equal(customKeys.some(k => k.includes('2026-11-02')), false);
    assert.equal(customKeys.some(k => k.includes('2026-11-10')), true);
  });
});

test('UsageStatsManager.getUsageEvents & main.ts IPC support custom period and emit speed/effort fields', async t => {
  await withTempDir(t, async (dir, defer) => {
    const mockGeminiDir = join(dir, 'gemini');
    const mockHomeDir = join(dir, 'home');
    const mockAppSupportDir = join(dir, 'app-support');
    const convDir = join(mockGeminiDir, 'antigravity', 'conversations');
    await mkdir(join(dir, '词典'), { recursive: true });
    await mkdir(convDir, { recursive: true });
    await mkdir(mockHomeDir, { recursive: true });
    await mkdir(mockAppSupportDir, { recursive: true });

    const ts1 = Math.floor(new Date(2026, 10, 5, 11, 0, 0, 0).getTime() / 1000);
    const ts2 = Math.floor(new Date(2026, 10, 8, 16, 0, 0, 0).getTime() / 1000);
    const dbPath = join(convDir, 'ipc-custom.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);');
    db.prepare('INSERT INTO gen_metadata VALUES(?, ?)').run(0, makeGenBlob({
      model: 'gemini-3.8-flash-high',
      label: 'Gemini 3.8 Flash (High)',
      input: 100,
      output: 300,
      timestampSec: ts1,
      ttft: { seconds: 0, nanos: 250_000_000 },
      streaming: { seconds: 3, nanos: 0 },
      execution: 'ipc-ex-1',
    }));
    db.prepare('INSERT INTO gen_metadata VALUES(?, ?)').run(1, makeGenBlob({
      model: 'gemini-3.8-flash-low',
      label: 'Gemini 3.8 Flash (Low)',
      input: 200,
      output: 100,
      timestampSec: ts2,
      execution: 'ipc-ex-2',
    }));
    db.close();

    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL('../dist/main.js', import.meta.url)),
        '--state-dir', dir,
        '--app', '/nonexistent',
        '--profile', join(dir, 'profile'),
        '--gemini-dir', mockGeminiDir,
        '--home-dir', mockHomeDir,
        '--app-support-dir', mockAppSupportDir,
      ],
      {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...process.env, GRAVITYBOX_PROBE_LS: 'false' },
      }
    );
    let stderr = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 16_384) stderr += chunk;
    });
    defer(() => stopBackendChild(child));

    let ready = false;
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) break;
      try {
        const st = await sendBackendRpc(dir, { command: 'status', includeTasks: false }, { timeoutMs: 3000 });
        if (st.ok) {
          ready = true;
          break;
        }
      } catch {}
      await new Promise(r => setTimeout(r, 40));
    }
    assert.equal(ready, true, `backend did not become ready within 25s (exitCode=${child.exitCode}, signal=${child.signalCode}): ${stderr}`);

    const customSum = await sendBackendRpc(dir, {
      command: 'usage_summary',
      period: 'custom',
      startDate: '2026-11-05',
      endDate: '2026-11-05',
    }, { timeoutMs: 20_000 });
    assert.equal(customSum.ok, true);
    assert.equal(customSum.period, 'custom');
    assert.equal(customSum.summary.totalTokens, 400);
    assert.equal(customSum.summary.medianOutputTps, 100);
    assert.equal(customSum.summary.speedSampleCount, 1);
    assert.equal(customSum.hasThinkingEffortVariants, true);
    assert.equal(customSum.byModelEffort.length, 1);
    assert.equal(customSum.byModelEffort[0].thinkingEffort, 'high');
    assert.equal(customSum.todayHourly.length, 1);
    assert.equal(customSum.customRange.isSingleDay, true);

    const customEvents = await sendBackendRpc(dir, {
      command: 'usage_events',
      period: 'custom',
      startDate: '2026-11-05',
      endDate: '2026-11-05',
    }, { timeoutMs: 20_000 });
    assert.equal(customEvents.ok, true);
    assert.equal(customEvents.total, 1);
    assert.equal(customEvents.rows[0].thinking_effort, 'high');
    assert.equal(customEvents.rows[0].streaming_duration_seconds, 3);
    assert.equal(customEvents.rows[0].ttft_seconds, 0.25);
    assert.equal(customEvents.rows[0].output_tps, 100);

    const invalidCustom = await sendBackendRpc(dir, {
      command: 'usage_summary',
      period: 'custom',
      startDate: '2026-11-10',
      endDate: '2026-11-05',
    }, { timeoutMs: 20_000 });
    assert.equal(invalidCustom.ok, false);
  });
});

test('weighted throughput varies across today, 7d, 30d, and all_time even when today has >= 12 replies', async t => {
  await withTempDir(t, async (stateDir, defer) => {
    const prices = {
      'gemini-4-neon': { model: 'gemini-4-neon', input: 1, output: 4, cached: 0.1 },
    };
    const nowDate = new Date(2026, 10, 27, 15, 0, 0, 0);
    const now = Math.floor(nowDate.getTime() / 1000);
    const tsShiftDays = (daysAgo, hour) => {
      const d = new Date(2026, 10, 27 - daysAgo, hour, 0, 0, 0);
      return Math.floor(d.getTime() / 1000);
    };
    const mkKey = label => createHash('sha256').update(label).digest('hex');

    const events = [];
    // Today: 12 replies @ 200 tok/s -> 2400 / 12 = 200 tok/s
    for (let i = 0; i < 12; i++) {
      events.push({
        event_key: mkKey(`today-${i}`),
        source_id: 'src-period',
        model: 'gemini-4-neon',
        input_tokens: 500,
        output_tokens: 200,
        cached_tokens: 0,
        total_tokens: 700,
        timestamp_seconds: tsShiftDays(0, 9) + i * 60,
        streaming_duration_seconds: 1,
      });
    }
    // 3 days ago (in 7d): 2400 / 48s -> cumulative 4800 / 60s = 80 tok/s
    events.push({
      event_key: mkKey('day-minus-3'),
      source_id: 'src-period',
      model: 'gemini-4-neon',
      input_tokens: 500,
      output_tokens: 2400,
      cached_tokens: 0,
      total_tokens: 2900,
      timestamp_seconds: tsShiftDays(3, 12),
      streaming_duration_seconds: 48,
    });
    // 15 days ago (in 30d): 1200 / 40s -> cumulative 6000 / 100s = 60 tok/s
    events.push({
      event_key: mkKey('day-minus-15'),
      source_id: 'src-period',
      model: 'gemini-4-neon',
      input_tokens: 500,
      output_tokens: 1200,
      cached_tokens: 0,
      total_tokens: 1700,
      timestamp_seconds: tsShiftDays(15, 12),
      streaming_duration_seconds: 40,
    });
    // 45 days ago (all_time only): 1000 / 50s -> cumulative 7000 / 150s = 46.7 tok/s
    events.push({
      event_key: mkKey('day-minus-45'),
      source_id: 'src-period',
      model: 'gemini-4-neon',
      input_tokens: 500,
      output_tokens: 1000,
      cached_tokens: 0,
      total_tokens: 1500,
      timestamp_seconds: tsShiftDays(45, 12),
      streaming_duration_seconds: 50,
    });

    const reportFromBuilder = buildUsageSummaryReport({
      allEvents: events,
      effectiveEvents: events,
      knownReceiptKeys: new Set(events.map(e => e.event_key)),
      unattributedRequests: events.length,
      unattributedTokens: events.reduce((s, e) => s + e.total_tokens, 0),
      accountMap: new Map([['all', { id: 'all', label: 'All Accounts', type: 'all', total_tokens: 0, request_count: events.length }]]),
      accountId: 'all',
      accKey: 'all',
      now,
      rawPricing: prices,
      pricing: prices,
      calKey: '2026-11-27',
      rateLocks: {},
      resolvePricing: (table, name) => table[name] ?? null,
      lockedCost: () => 0.05,
      dbPathsCount: 1,
      archivedDbCount: 0,
      lastDiscoveredDatabaseCount: 1,
      cachedDatabasesCount: 0,
      liveEventsCount: events.length,
      generationsScanned: events.length,
      skippedLargeRecords: 0,
      failedDatabasesCount: 0,
      diagnostics: [],
      ledgerCorrupt: false,
      archivedUnavailable: false,
      storageWarnings: new Set(),
      pricingWarnings: [],
    });

    const ledger = new UsageLedger(stateDir);
    defer(() => ledger.close());
    await ledger.save(events, { billingPrices: prices });
    const reportFromLedger = await ledger.aggregate({ prices, accounts: [], now });

    for (const report of [reportFromBuilder, reportFromLedger]) {
      assert.equal(report.today.avg_output_tps, 200);
      assert.equal(report.today.speed_sample_count, 12);
      assert.equal(report.last_7_days.avg_output_tps, 80);
      assert.equal(report.last_7_days.speed_sample_count, 13);
      assert.equal(report.last_30_days.avg_output_tps, 60);
      assert.equal(report.last_30_days.speed_sample_count, 14);
      assert.equal(report.all_time.avg_output_tps, 46.7);
      assert.equal(report.all_time.speed_sample_count, 15);
    }
  });
});

test('大账本 SQL 路径按独立思考档词检索不污染同基座其他档位，且自定义区间明细 force 刷新正确继承快照日期', async t => {
  await withTempDir(t, async (stateDir, defer) => {
    const prices = {
      'claude-opus-4-6': { model: 'claude-opus-4-6', input: 5, output: 25, cached: 0.5 },
    };
    const ts = Math.floor(new Date(2026, 10, 15, 10, 0, 0, 0).getTime() / 1000);
    const mkKey = label => createHash('sha256').update(label).digest('hex');
    const events = [
      {
        event_key: mkKey('effort-high'),
        source_id: 'src-eff',
        model: 'claude-opus-4-6',
        thinking_effort: 'high',
        input_tokens: 100,
        output_tokens: 50,
        cached_tokens: 0,
        total_tokens: 150,
        timestamp_seconds: ts,
      },
      {
        event_key: mkKey('effort-low'),
        source_id: 'src-eff',
        model: 'claude-opus-4-6',
        thinking_effort: 'low',
        input_tokens: 100,
        output_tokens: 50,
        cached_tokens: 0,
        total_tokens: 150,
        timestamp_seconds: ts + 60,
      },
      {
        event_key: mkKey('effort-none'),
        source_id: 'src-eff',
        model: 'claude-opus-4-6',
        input_tokens: 100,
        output_tokens: 50,
        cached_tokens: 0,
        total_tokens: 150,
        timestamp_seconds: ts + 120,
      },
    ];
    const ledger = new UsageLedger(stateDir);
    defer(() => ledger.close());
    await ledger.save(events, { billingPrices: prices });
    const agg = await ledger.aggregate({ prices, accounts: [], now: ts + 300 });
    const dbRead = new DatabaseSync(ledger.path, { readOnly: false });
    try {
      const pageHigh = ledgerEventPage(dbRead, {
        snapshot: agg.ledger_snapshot,
        period: 'all',
        query: 'High',
        offset: 0,
        limit: 50,
      });
      assert.equal(pageHigh.total, 1, '搜独立思考档 High 时仅应返回 high 记录，不得混入同基座 low/无档位记录');
      assert.equal(pageHigh.rows[0].thinking_effort, 'high');
    } finally {
      dbRead.close();
    }

    // 验证 UsageStatsManager.getUsageEvents 在 custom + snapshotId + force: true 时自动继承快照日期范围
    const mgr = new UsageStatsManager({ stateDir, geminiDir: join(stateDir, 'empty-gemini') });
    defer(() => mgr.shutdown());
    const customRange = parseLocalDateRange('2026-11-15', '2026-11-15');
    const sum = await mgr.getUsageSummary(true, 'all', 'all', customRange);
    const forcedPage = await mgr.getUsageEvents('custom', '', 0, 50, sum.snapshot_id, false, true, 'all', 'all', undefined);
    assert.equal(forcedPage.total, 3);
    assert.equal(forcedPage.rows.length, 3);
    assert.ok(forcedPage.snapshot_id);
    await mgr.shutdown();
  });
});
