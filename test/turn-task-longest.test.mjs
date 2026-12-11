import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { computeTurnTasksFromSteps } from '../dist/turn-task.js';
import { scanDatabaseEvents } from '../dist/usage-scanner.js';
import { UsageLedger } from '../dist/usage-ledger.js';
import { computeInsightsReport, formatTaskDurationCompact } from '../dist/usage-insights.js';
import { computeAnnualReport } from '../dist/annual-report.js';
import {
  renderInsightCardPosterSvg,
  renderAnnualSlidePosterSvg,
  renderAnnualLongPosterSvg,
} from '../dist/insights-poster.js';
import { ProtobufWriter as W } from '../dist/protobuf.js';

function encodeTimestamp(sec) {
  return W.encodeVarintField(1, sec);
}

function encodeDuration(sec) {
  return W.encodeVarintField(1, sec);
}

function makeStepMetaBlob({ createdAt, startedAt, finishedGenAt, completedAt, toolCallName, executionId }) {
  const parts = [];
  if (createdAt) parts.push(W.encodeField(1, 2, encodeTimestamp(createdAt)));
  if (toolCallName) parts.push(W.encodeField(4, 2, W.encodeString(2, toolCallName)));
  if (finishedGenAt) parts.push(W.encodeField(7, 2, encodeTimestamp(finishedGenAt)));
  if (completedAt) parts.push(W.encodeField(8, 2, encodeTimestamp(completedAt)));
  if (executionId) parts.push(W.encodeString(12, executionId));
  if (startedAt) parts.push(W.encodeField(32, 2, encodeTimestamp(startedAt)));
  return Buffer.concat(parts);
}

function makeGenBlob({
  model = 'claude-opus-4-6',
  input = 20_000,
  output = 2_400,
  cached = 80_000,
  timestampSec = 1791980000,
  ttftSec = 2,
  streamingSec = 18,
  execution = 'exec-1',
  stepIndices = [1],
}) {
  const usageBuf = Buffer.concat([
    W.encodeField(1, 0, W.encodeVarint(0)),
    W.encodeField(2, 0, W.encodeVarint(input)),
    W.encodeField(3, 0, W.encodeVarint(output)),
    W.encodeField(5, 0, W.encodeVarint(cached)),
  ]);
  const wrappedFields = [
    W.encodeField(4, 2, usageBuf),
    W.encodeString(19, model),
    W.encodeField(9, 2, W.encodeField(4, 2, W.encodeVarintField(1, timestampSec))),
  ];
  if (ttftSec > 0) wrappedFields.push(W.encodeField(11, 2, encodeDuration(ttftSec)));
  if (streamingSec > 0) wrappedFields.push(W.encodeField(12, 2, encodeDuration(streamingSec)));
  const rootFields = [W.encodeField(1, 2, Buffer.concat(wrappedFields))];
  for (const idx of stepIndices) rootFields.push(W.encodeField(2, 0, W.encodeVarint(idx)));
  if (execution) rootFields.push(W.encodeString(4, execution));
  return Buffer.concat(rootFields);
}

test('computeTurnTasksFromSteps isolates USER_INPUT turns, merges parallel intervals, excludes approval waits and SSH tail fragments', () => {
  const base = 1791980000;
  const lookup = computeTurnTasksFromSteps(
    [
      // Leading step before first USER_INPUT (simulating incremental SSH tail): must be omitted!
      { idx: 0, stepType: 15, status: 3, startSec: base - 100, endSec: base - 80, executionId: 'orphan-exec' },
      // Turn 1 starts at idx = 2 (turnIndex = 3): model 20s + parallel tools [20..80] & [40..100] + approval wait 1800s skipped + swarm_wait skipped
      { idx: 2, stepType: 14, status: 3, startSec: null, endSec: null },
      { idx: 3, stepType: 15, status: 3, startSec: base, endSec: base + 20, executionId: 't1-m1' },
      { idx: 4, stepType: 16, status: 3, startSec: base + 20, endSec: base + 80, toolCallName: 'run_command' },
      { idx: 5, stepType: 16, status: 3, startSec: base + 40, endSec: base + 100, toolCallName: 'read_file' },
      // Approval wait: created at +100, user approved at +1900 (startedAt), finished at +1930 -> only 30s active!
      { idx: 6, stepType: 16, status: 3, startSec: base + 1900, endSec: base + 1930, toolCallName: 'write_file' },
      // Waiting subagent tool must be excluded from both toolCalls and activeSeconds
      { idx: 7, stepType: 16, status: 3, startSec: base + 1930, endSec: base + 2500, toolCallName: 'swarm_wait' },
      // Turn 2 starts at idx = 10 (turnIndex = 11): 15s model call only
      { idx: 10, stepType: 14, status: 3, startSec: null, endSec: null },
      { idx: 11, stepType: 15, status: 3, startSec: base + 3000, endSec: base + 3015, executionId: 't2-m1' },
    ],
    {
      genDurationsByStepIdx: new Map([
        [3, { ttftSeconds: 2, streamingDurationSeconds: 18 }],
        [11, { ttftSeconds: 1, streamingDurationSeconds: 14 }],
      ]),
    }
  );

  assert.equal(lookup.resolveForGeneration([0], 'orphan-exec'), null, 'pre-boundary incremental step must not be misattributed');
  const t1 = lookup.resolveForGeneration([3], 't1-m1');
  assert.ok(t1);
  assert.equal(t1.turnIndex, 3);
  assert.equal(t1.activeSeconds, 130, 'merged [0..100] (100s) + [1900..1930] (30s) = 130s, excluding 1800s approval wait & swarm_wait');
  assert.equal(t1.toolCalls, 3);

  const t2 = lookup.resolveForGeneration([11], 't2-m1');
  assert.ok(t2);
  assert.equal(t2.turnIndex, 11);
  assert.equal(t2.activeSeconds, 15);
  assert.equal(t2.toolCalls, 0);
});

test('scanDatabaseEvents + UsageLedger persist turn_index/turn_active_seconds/turn_tool_calls with index-vs-fallback parity and monotonic rescan updates', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-turn-task-'));
  const ledger = new UsageLedger(dir);
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  t.after(() => ledger.close(1000));

  const convDbPath = join(dir, '11111111-2222-3333-4444-555555555555.db');
  const baseTs = Math.floor(Date.UTC(2026, 9, 14, 14, 0, 0) / 1000);
  const convDb = new DatabaseSync(convDbPath);
  convDb.exec(`
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
  `);
  // Turn 1 (idx 0): 18m 24s = 1104s (model 24s + tool started_at excluding 30m approval wait -> 1080s)
  convDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(0, 14, 3, Buffer.alloc(0));
  convDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(
    1,
    15,
    3,
    makeStepMetaBlob({ createdAt: baseTs, finishedGenAt: baseTs + 24, executionId: 'exec-t1-a' })
  );
  convDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(
    2,
    16,
    3,
    makeStepMetaBlob({
      createdAt: baseTs + 24,
      startedAt: baseTs + 1824, // 30m user approval gap excluded!
      completedAt: baseTs + 2904, // 1080s actual tool execution
      toolCallName: 'run_command',
    })
  );
  convDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
    0,
    makeGenBlob({
      model: 'claude-opus-4-6',
      timestampSec: baseTs,
      ttftSec: 4,
      streamingSec: 20,
      execution: 'exec-t1-a',
      stepIndices: [1],
    })
  );
  convDb.close();

  const storedMap = new Map();
  const scanRes = await scanDatabaseEvents(
    {
      discoveredStats: new Map(),
      fileCache: new Map(),
      setFileCacheEntry: () => {},
      markFileCacheDirty: () => {},
      lookupObservedContext: () => ({ id: 'acc_1', email: 'dev@example.invalid', account_type: 'consumer' }),
      loadUsageLedger: async () => {},
      upsertLedger: (ev) => {
        storedMap.set(ev.event_key, ev);
        return ev;
      },
      getLedgerEvent: (k) => storedMap.get(k),
    },
    convDbPath,
    true
  );

  assert.equal(scanRes.hasError, false);
  assert.equal(scanRes.events.length, 1);
  assert.equal(scanRes.events[0].turn_index, 1);
  assert.equal(scanRes.events[0].turn_active_seconds, 1104);
  assert.equal(scanRes.events[0].turn_tool_calls, 1);

  await ledger.save(scanRes.events);
  const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0);

  // Fallback path (before backfill) vs indexed path (after backfill) must match bit-for-bit
  const insFallback = await ledger.queryInsights({ range: '90d', nowMs, locale: 'zh-Hans' });
  while (!(await ledger.backfillEventIndexStep({ batchSize: 100, timeBudgetMs: 2000 })).ready) {}
  const insIndexed = await ledger.queryInsights({ range: '90d', nowMs, locale: 'zh-Hans' });

  for (const rep of [insFallback, insIndexed]) {
    assert.equal(rep.cards.session_depth.data.longest_task?.duration_sec, 1104);
    assert.equal(rep.cards.session_depth.data.longest_task?.tool_calls, 1);
    assert.equal(rep.cards.session_depth.data.longest_task?.llm_steps, 1);
    assert.equal(rep.cards.session_depth.metrics[0]?.id, 'longest_task');
    assert.equal(rep.cards.session_depth.metrics[0]?.value, '18m 24s');
    assert.ok(rep.cards.session_depth.sub_takeaways?.longest_tasks?.includes('18m 24s'));
  }

  // Monotonic update: when the same in-progress turn later finishes with longer duration, rescan updates stored value
  const updatedEvent = {
    ...scanRes.events[0],
    source_observed_at: Date.now() + 5000,
    turn_active_seconds: 1500,
    turn_tool_calls: 4,
  };
  await ledger.save([updatedEvent]);
  const insAfterUpdate = await ledger.queryInsights({ range: '90d', nowMs, locale: 'zh-Hans' });
  assert.equal(insAfterUpdate.cards.session_depth.data.longest_task?.duration_sec, 1500);
  assert.equal(insAfterUpdate.cards.session_depth.data.longest_task?.tool_calls, 4);
});

test('Insights, Annual Report, single-card subMode=2, Ch.04 (9:16 & 3:4), and Long Scroll render longest single-turn task and degrade cleanly when absent', () => {
  assert.equal(formatTaskDurationCompact(0), '—');
  assert.equal(formatTaskDurationCompact(0.4), '<1s');
  assert.equal(formatTaskDurationCompact(42), '42s');
  assert.equal(formatTaskDurationCompact(1104), '18m 24s');
  assert.equal(formatTaskDurationCompact(4920), '1h 22m');

  const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0);
  const eventsWithTasks = [];
  for (let i = 0; i < 12; i++) {
    eventsWithTasks.push({
      timestamp: Math.floor(Date.UTC(2026, 9, 14, 21, i * 2, 0) / 1000),
      account_id: 'acc_1',
      account_email_lower: 'private@example.invalid',
      env_kind: 'local',
      env_id: 'local',
      model: 'claude-opus-4-6',
      thinking_effort: 'high',
      input_tokens: 30_000,
      output_tokens: 4_000,
      cached_tokens: 200_000,
      cache_write_tokens: 0,
      total_tokens: 234_000,
      streaming_duration_seconds: 22,
      ttft_seconds: 1.2,
      turn_index: i < 8 ? 1 : 20,
      turn_active_seconds: i < 8 ? 1104 : 420,
      turn_tool_calls: i < 8 ? 24 : 9,
      source_id: 'sess_oct14',
      db_file: 'sess_oct14.pb',
      usd: 0.65,
      priced: true,
      cache_saved_usd: 1.85,
    });
  }

  const insZh = computeInsightsReport(eventsWithTasks, [], { range: '90d', nowMs, locale: 'zh-Hans' });
  const annZh = computeAnnualReport(eventsWithTasks, { year: 2026, nowMs, locale: 'zh-Hans' });
  const annEn = computeAnnualReport(eventsWithTasks, { year: 2026, nowMs, locale: 'en' });

  assert.equal(insZh.cards.session_depth.data.top_tasks?.length, 2);
  assert.equal(insZh.cards.session_depth.data.longest_task?.duration_sec, 1104);
  assert.equal(insZh.cards.session_depth.data.longest_task?.llm_steps, 8);
  assert.equal(insZh.cards.session_depth.data.longest_task?.tool_calls, 24);
  assert.equal(annZh.longest_task?.duration_sec, 1104);

  // Single-card poster subMode=2 ("最长任务")
  const cardPoster = renderInsightCardPosterSvg(insZh, 'session_depth', { theme: 'dark', subMode: 2 });
  assert.ok(cardPoster.svg.includes('18m 24s') && cardPoster.svg.includes('最长任务'));
  assert.equal(cardPoster.svg.includes('private@example.invalid'), false);

  // Annual Ch.04 (9:16 ZH + EN, legacy 3:4 silently coerced) and Long Scroll ACT V
  const ch4Zh916 = renderAnnualSlidePosterSvg(annZh, 'rhythm_and_depth', { theme: 'dark', aspect: '9:16' });
  const ch4EnCoerced = renderAnnualSlidePosterSvg(annEn, 'rhythm_and_depth', { theme: 'light', aspect: '3:4' });
  const longZh = renderAnnualLongPosterSvg(annZh, { theme: 'dark' });
  assert.equal(ch4EnCoerced.height, 1920);
  assert.ok(ch4Zh916.svg.includes('最长单轮任务') && ch4Zh916.svg.includes('18m 24s') && ch4Zh916.svg.includes('24 工具'));
  assert.ok(ch4EnCoerced.svg.includes('LONGEST TURN') && ch4EnCoerced.svg.includes('18m 24s') && ch4EnCoerced.svg.includes('24 tools'));
  assert.ok(longZh.svg.includes('最长单轮任务：18m 24s'));

  // Legacy events without turn_index must gracefully omit longest-turn labels without showing 0s
  const legacyEvents = eventsWithTasks.map(({ turn_index: _a, turn_active_seconds: _b, turn_tool_calls: _c, ...rest }) => rest);
  const insLegacy = computeInsightsReport(legacyEvents, [], { range: '90d', nowMs, locale: 'zh-Hans' });
  const annLegacy = computeAnnualReport(legacyEvents, { year: 2026, nowMs, locale: 'zh-Hans' });
  assert.equal(insLegacy.cards.session_depth.data.longest_task, null);
  assert.equal(insLegacy.cards.session_depth.metrics[0]?.id, 'longest_session');
  const ch4Legacy = renderAnnualSlidePosterSvg(annLegacy, 'rhythm_and_depth', { theme: 'dark' });
  const longLegacy = renderAnnualLongPosterSvg(annLegacy, { theme: 'dark' });
  assert.equal(ch4Legacy.svg.includes('最长单轮任务'), false);
  assert.equal(longLegacy.svg.includes('最长单轮任务'), false);
});
