import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { UsageLedger } from '../dist/usage-ledger.js';
import { UsageStatsManager } from '../dist/usage.js';
import { buildRemoteEventKey, buildRemoteTrajectorySourceId, buildRemoteEnvironmentId } from '../dist/remote-observation-store.js';
import { RemoteUsageSyncCoordinator, syncRemoteSessionUsage } from '../dist/remote-usage-sync.js';
import { resolvePricingForTimestamp, validateRawPrices } from '../dist/pricing.js';
import { GENERATION_PROJECTION, USAGE_PROTO_LIMITS, projectProtobuf } from '../dist/protobuf-projection.js';
import { commitAccountAndIndex, recoverAccountCommit } from '../dist/files.js';
import { executeMoves, reconcileMoves } from '../dist/maintenance-journal.js';
import { computeInsightsReport, InsightsAccumulator } from '../dist/usage-insights.js';
import { computeAnnualReport } from '../dist/annual-report.js';
import {
  renderAnnualLongPosterSvg,
  renderAnnualPdfPageSvgs,
  renderAnnualSlidePosterSvg,
  renderAnnualSummaryPosterSvg,
  sanitizePosterNickname,
} from '../dist/insights-poster.js';
import { IdempotencyStore } from '../dist/ipc-idempotency.js';
import { handleInsightsReadCommand } from '../dist/ipc/handlers/read-insights.js';
import { parseBenchmarkArgs } from '../tools/benchmark-usage.mjs';
import { parseCustomTimeRange } from '../dist/usage-speed.js';
import { resolveAnnualSpanTone } from '../dist/poster/text-layout.js';

const createdTmpDirs = [];
after(async () => {
  for (const dir of createdTmpDirs) {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => {});
  }
});

function makeTmpDir(_t, prefix = 'gb-audit-v140-') {
  return mkdtemp(join(tmpdir(), prefix)).then(dir => {
    createdTmpDirs.push(dir);
    return dir;
  });
}

function encodeVarint(n) {
  let v = BigInt(n);
  const bytes = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    bytes.push(b);
  } while (v > 0n);
  return Buffer.from(bytes);
}

function encodeVarintField(fieldNum, value) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(value)]);
}

function encodeBytesField(fieldNum, buf) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
}

test('P0-01: missing->backfilled executionId, reverse arrival, and genuine slot reuse behave accurately', async t => {
  const dir = await makeTmpDir(t, 'gb-p001-');
  const ledger = new UsageLedger(dir);
  t.after(async () => { await ledger.close(2000); });

  const sourceId = buildRemoteTrajectorySourceId('traj-p001');
  const ts = 1_770_000_100;
  const emptyKey = buildRemoteEventKey(sourceId, 0, undefined);
  const execKey1 = buildRemoteEventKey(sourceId, 0, 'exec-aaa');
  const execKey2 = buildRemoteEventKey(sourceId, 0, 'exec-bbb');

  // 1) Forward arrival: first without executionId, then backfilled with exec-aaa
  await ledger.save([{
    event_key: emptyKey,
    source_id: sourceId,
    source_observed_at: 1000,
    generation_index: 0,
    model: 'claude-sonnet-4-6',
    input_tokens: 80,
    output_tokens: 40,
    cached_tokens: 0,
    total_tokens: 120,
    timestamp_seconds: ts,
    account_confidence: 'observed',
    account_id: 'acc-1',
    account_email: 'dev@example.invalid',
    environment_kind: 'ssh',
    environment_id: 'ssh:host-a',
  }]);
  await ledger.save([{
    event_key: execKey1,
    source_id: sourceId,
    source_observed_at: 2000,
    generation_index: 0,
    execution: 'exec-aaa',
    model: 'claude-sonnet-4-6',
    input_tokens: 80,
    output_tokens: 40,
    cached_tokens: 0,
    total_tokens: 120,
    timestamp_seconds: ts,
    account_confidence: 'observed',
    account_id: 'acc-1',
    account_email: 'dev@example.invalid',
    environment_kind: 'ssh',
    environment_id: 'ssh:host-a',
  }]);

  let loaded = await ledger.load();
  assert.equal(loaded.length, 1, 'backfilling executionId must not double-count');
  assert.equal(loaded[0].event_key, execKey1);
  assert.equal(loaded[0].total_tokens, 120);

  // 2) Reverse arrival: slot 1 arrives first WITH executionId, then late WITHOUT executionId
  const emptyKeySlot1 = buildRemoteEventKey(sourceId, 1, undefined);
  const execKeySlot1 = buildRemoteEventKey(sourceId, 1, 'exec-slot1');
  await ledger.save([{
    event_key: execKeySlot1,
    source_id: sourceId,
    source_observed_at: 3000,
    generation_index: 1,
    execution: 'exec-slot1',
    model: 'claude-sonnet-4-6',
    input_tokens: 100,
    output_tokens: 50,
    cached_tokens: 0,
    total_tokens: 150,
    timestamp_seconds: ts + 60,
    account_confidence: 'observed',
    account_id: 'acc-1',
    account_email: 'dev@example.invalid',
  }]);
  await ledger.save([{
    event_key: emptyKeySlot1,
    source_id: sourceId,
    source_observed_at: 2500,
    generation_index: 1,
    model: 'claude-sonnet-4-6',
    input_tokens: 100,
    output_tokens: 50,
    cached_tokens: 0,
    total_tokens: 150,
    timestamp_seconds: ts + 60,
    account_confidence: 'observed',
    account_id: 'acc-1',
    account_email: 'dev@example.invalid',
  }]);
  loaded = await ledger.load();
  assert.equal(loaded.length, 2, 'reverse arrival without executionId must merge into canonical execution record');

  // 3) Genuine slot reuse: same (sourceId, 0) regenerated with a DIFFERENT executionId must stay independent
  await ledger.save([{
    event_key: execKey2,
    source_id: sourceId,
    source_observed_at: 4000,
    generation_index: 0,
    execution: 'exec-bbb',
    model: 'claude-sonnet-4-6',
    input_tokens: 200,
    output_tokens: 100,
    cached_tokens: 0,
    total_tokens: 300,
    timestamp_seconds: ts + 120,
    account_confidence: 'observed',
    account_id: 'acc-1',
    account_email: 'dev@example.invalid',
    environment_kind: 'ssh',
    environment_id: 'ssh:host-a',
  }]);
  loaded = await ledger.load();
  assert.equal(loaded.length, 3, 'different executionId at same slot must count independently');
});

test('P0-02: distinct SSH environments keep isolated sync cursors while shared trajectory events stay deduplicated', async t => {
  const dir = await makeTmpDir(t, 'gb-p002-');
  const ledger = new UsageLedger(dir);
  t.after(async () => { await ledger.close(2000); });

  const envA = buildRemoteEnvironmentId('host-a');
  const envB = buildRemoteEnvironmentId('host-b');
  const nowSec = 1_770_010_000;
  const makeTarget = (hostLabel, envId, extraGen) => ({
    hostLabel,
    environmentId: envId,
    state: 'connected',
    rpcClient: {
      getUserStatus: async () => ({ ok: true, data: { email: 'dev@example.invalid' }, latencyMs: 1 }),
      getAllCascadeTrajectories: async () => ({
        ok: true,
        data: [{
          cascadeId: 'c-shared',
          trajectoryId: 'traj-copied-1',
          stepCount: extraGen ? 2 : 1,
          lastModifiedTime: { seconds: nowSec },
        }],
        latencyMs: 1,
      }),
      getGeneratorMetadata: async (_cid, offset = 0) => {
        const list = [
          {
            stepIndices: [0],
            executionId: 'exec-shared-0',
            createdAt: { seconds: nowSec - 60 },
            usage: { inputTokens: 100, outputTokens: 20 },
            model: 'claude-sonnet-4-6',
          },
          ...(extraGen ? [{
            stepIndices: [1],
            executionId: 'exec-hostb-1',
            createdAt: { seconds: nowSec - 10 },
            usage: { inputTokens: 200, outputTokens: 50 },
            model: 'claude-sonnet-4-6',
          }] : []),
        ];
        return { ok: true, data: list.slice(offset), complete: true, nextOffset: list.length, latencyMs: 1 };
      },
      getTrajectorySteps: async () => ({ ok: true, data: [], complete: true, nextOffset: 0, latencyMs: 1 }),
    },
  });

  let activeTargets = [makeTarget('host-a', envA, false)];
  const coord = new RemoteUsageSyncCoordinator({
    stateDir: dir,
    ledger,
    getTargets: () => activeTargets,
  });
  // Sync Host A first (1 event)
  const r1 = await coord.syncNow({ nowMs: nowSec * 1000 });
  assert.equal(r1.eventsSaved, 1);

  // Sync Host B with copied trajectoryId + independent new event -> must NOT skip using Host A's receipt
  activeTargets = [makeTarget('host-b', envB, true)];
  const r2 = await coord.syncNow({ nowMs: (nowSec + 10) * 1000 });
  assert.equal(r2.eventsSaved, 2);
  assert.equal(r2.receiptsUpdated, 1);

  // Verify ledger deduplicated shared event (exec-shared-0) while retaining Host B's new event (exec-hostb-1)
  const events = await ledger.load();
  assert.equal(events.length, 2);
  const receipts = await ledger.receipts({ scopedByEnvironment: true });
  assert.equal(receipts[`${envA}::${buildRemoteTrajectorySourceId('traj-copied-1')}`]?.cursor_offset, 1);
  assert.equal(receipts[`${envB}::${buildRemoteTrajectorySourceId('traj-copied-1')}`]?.cursor_offset, 2);
});

test('P0-03: stale observation with larger tokens never overwrites newer event or regresses receipt cursor', async t => {
  const dir = await makeTmpDir(t, 'gb-p003-');
  const ledger = new UsageLedger(dir);
  t.after(async () => { await ledger.close(2000); });

  const key = createHash('sha256').update('p003-key').digest('hex');
  const srcId = 'src-p003';
  // Newer observation: 120 tokens, acc-new, cursor 10
  await ledger.save([{
    event_key: key,
    source_id: srcId,
    source_observed_at: 20_000,
    generation_index: 0,
    model: 'claude-sonnet-4-6',
    input_tokens: 80,
    output_tokens: 40,
    cached_tokens: 0,
    total_tokens: 120,
    timestamp_seconds: 1_770_020_000,
    account_confidence: 'observed',
    account_id: 'acc-new',
    account_email: 'new@example.invalid',
    environment_kind: 'ssh',
    environment_id: 'ssh:new',
  }], {
    receipts: [{
      source_id: srcId,
      environment_id: 'ssh:new',
      cursor_offset: 10,
      step_offset: 20,
      last_modified_sec: 1_770_020_000,
      step_count: 20,
      committed_at: 200,
    }],
  });

  // Stale observation arrives later: 220 tokens, acc-old, cursor 3, committed_at 100
  await ledger.save([{
    event_key: key,
    source_id: srcId,
    source_observed_at: 10_000,
    generation_index: 0,
    model: 'claude-opus-4-6',
    input_tokens: 120,
    output_tokens: 100,
    cached_tokens: 0,
    total_tokens: 220,
    timestamp_seconds: 1_770_019_000,
    account_confidence: 'observed',
    account_id: 'acc-old',
    account_email: 'old@example.invalid',
    environment_kind: 'ssh',
    environment_id: 'ssh:old',
    streaming_duration_seconds: 3.5, // missing field can still be enriched
  }], {
    receipts: [{
      source_id: srcId,
      environment_id: 'ssh:new',
      cursor_offset: 3,
      step_offset: 6,
      last_modified_sec: 1_770_019_000,
      step_count: 6,
      committed_at: 100,
    }],
  });

  const [ev] = await ledger.load();
  assert.equal(ev.total_tokens, 120);
  assert.equal(ev.account_id, 'acc-new');
  assert.equal(ev.environment_id, 'ssh:new');
  assert.equal(ev.model, 'claude-sonnet-4-6');
  assert.equal(ev.streaming_duration_seconds, 3.5, 'missing optional metadata may still be enriched safely');
  const receipts = await ledger.receipts({ scopedByEnvironment: true });
  assert.equal(receipts[`ssh:new::${srcId}`].cursor_offset, 10, 'stale receipt must not regress cursor');

  // Explicit newer truncation (higher committed_at) IS allowed to lower cursor
  await ledger.save([], {
    receipts: [{
      source_id: srcId,
      environment_id: 'ssh:new',
      cursor_offset: 2,
      step_offset: 4,
      last_modified_sec: 1_770_020_500,
      step_count: 4,
      committed_at: 201,
    }],
  });
  const afterTrunc = await ledger.receipts({ scopedByEnvironment: true });
  assert.equal(afterTrunc[`ssh:new::${srcId}`].cursor_offset, 2);
});

test('P0-04: single-entry top-level provenance validFrom/validUntil is enforced at billing time', () => {
  const entry = {
    model: 'promo-model',
    input: 1,
    output: 2,
    cached: 0.1,
    provenance: {
      source: 'test',
      verification: 'confirmed',
      validFrom: '2026-01-01T00:00:00Z',
      validUntil: '2026-02-01T00:00:00Z',
    },
  };
  const beforeFrom = Math.floor(Date.parse('2025-12-31T23:59:59Z') / 1000);
  const atFrom = Math.floor(Date.parse('2026-01-01T00:00:00Z') / 1000);
  const atUntil = Math.floor(Date.parse('2026-02-01T00:00:00Z') / 1000);
  assert.equal(resolvePricingForTimestamp(entry, beforeFrom), null);
  assert.equal(resolvePricingForTimestamp(entry, atFrom)?.input, 1);
  assert.equal(resolvePricingForTimestamp(entry, atUntil), null, 'expired top-level rate must not resolve');
  assert.throws(() => validateRawPrices({
    bad: { ...entry, provenance: { source: 'test', validFrom: 'not-a-date' } },
  }));
});

test('P0-05: usage sub-projection extracts billing fields from oversized usage message (>64KiB unknown field)', () => {
  const bigUnknownInUsage = encodeBytesField(99, Buffer.alloc(75 * 1024, 0x41));
  const usageMsg = Buffer.concat([
    encodeVarintField(1, 10),
    encodeVarintField(2, 1234),
    encodeVarintField(3, 567),
    encodeVarintField(4, 89),
    encodeVarintField(5, 4321),
    bigUnknownInUsage,
  ]);
  const wrapped = Buffer.concat([
    encodeBytesField(4, usageMsg),
    encodeBytesField(19, Buffer.from('claude-sonnet-4-6')),
  ]);
  const fullBlob = encodeBytesField(1, wrapped);
  const projected = projectProtobuf(
    fullBlob.length,
    (offset, length) => fullBlob.subarray(offset, offset + length),
    GENERATION_PROJECTION,
    USAGE_PROTO_LIMITS
  );
  assert.ok(projected.data.length > 0 && projected.data.length < 1024, 'projected blob should drop the 75KiB unknown field');
});

test('P0-06: failed commitAccountAndIndex persists rolling-back phase so recovery never flips forward', async t => {
  const dir = await makeTmpDir(t, 'gb-p006-');
  const accountsDir = join(dir, 'accounts');
  await mkdir(accountsDir, { recursive: true });
  const accountPath = join(accountsDir, 'acc1.json');
  const indexPath = join(dir, 'accounts.json');
  await writeFile(accountPath, JSON.stringify({ id: 'acc1', label: 'old' }, null, 2) + '\n');
  await writeFile(indexPath, JSON.stringify({ accounts: [{ id: 'acc1', label: 'old' }] }, null, 2) + '\n');

  // Simulate an aborted commit (throws before completing) -> journal should not remain and files remain old
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(() => commitAccountAndIndex(accountPath, { id: 'acc1', label: 'new' }, indexPath, { accounts: [{ id: 'acc1', label: 'new' }] }, ac.signal));

  // Simulate crash during rollback after phase='rolling-back' was persisted with accountPath already overwritten to 'new'
  const journalPath = `${indexPath}.commit.json`;
  const beforeAcc = await readFile(accountPath, 'utf8');
  const beforeIdx = await readFile(indexPath, 'utf8');
  const afterAcc = JSON.stringify({ id: 'acc1', label: 'new' }, null, 2) + '\n';
  const afterIdx = JSON.stringify({ accounts: [{ id: 'acc1', label: 'new' }] }, null, 2) + '\n';
  await writeFile(accountPath, afterAcc);
  await writeFile(journalPath, JSON.stringify({
    accountPath,
    indexPath,
    phase: 'rolling-back',
    beforeAccount: beforeAcc,
    beforeIndex: beforeIdx,
    afterAccount: afterAcc,
    afterIndex: afterIdx,
  }));

  await recoverAccountCommit(indexPath);
  assert.equal(await readFile(accountPath, 'utf8'), beforeAcc, 'rolling-back journal must converge back to before');
  assert.equal(await readFile(indexPath, 'utf8'), beforeIdx);
});

test('P0-07: maintenance recovery rejects 6MiB substitute file altered outside 64KiB sample windows', async t => {
  const dir = await makeTmpDir(t, 'gb-p007-');
  const srcFile = join(dir, 'big.bin');
  const dstFile = join(dir, 'backup.bin');
  const manifestPath = join(dir, 'manifest.json');
  const buf = Buffer.alloc(6 * 1024 * 1024, 0x33);
  await writeFile(srcFile, buf);

  const manifest = {};
  await executeMoves(manifestPath, manifest, [{ from: srcFile, to: dstFile }], async () => {});

  // Simulate cross-device move where destIdentity wasn't persisted yet and dstFile was replaced by a NEW-inode 6MiB file
  // whose first/mid/last 64KiB match, differing only at byte offset 1_000_000 (outside sample windows).
  const altered = Buffer.from(buf);
  altered[1_000_000] = 0x99;
  await rm(dstFile, { force: true });
  await writeFile(dstFile, altered);
  manifest.transaction.phase = 'prepared';
  delete manifest.transaction.moves[0].destIdentity;

  await assert.rejects(() => reconcileMoves(manifestPath, manifest, async () => {}));
  assert.equal(manifest.transaction.phase, 'recovery-required');
});

test('P0-08: request starting after quota peak is never attributed to earlier peak; only end-time fallback subtracts duration', () => {
  const cycleStart = 1_770_000_000;
  const peakAt = cycleStart + 3600;
  const cycleReset = cycleStart + 18000;
  const snap = {
    snapshot_key: 'email:dev@example.invalid|claude|5h|' + cycleReset,
    account_id: 'acc-1',
    account_email: 'dev@example.invalid',
    account_email_lower: 'dev@example.invalid',
    subscription_tier: 'PRO',
    environment_kind: 'local',
    environment_id: 'local',
    pool_key: 'claude',
    pool_display_name: 'Claude',
    is_standalone: false,
    included_subfamilies: ['claude'],
    excluded_subfamilies: [],
    window_kind: '5h',
    cycle_start_sec: cycleStart,
    cycle_reset_sec: cycleReset,
    cycle_bucket_sec: cycleReset,
    min_remaining_pct: 50,
    latest_remaining_pct: 50,
    max_used_pct: 50,
    first_observed_at: cycleStart + 60,
    last_observed_at: peakAt,
    peak_observed_at: peakAt,
    observation_count: 2,
    source: 'live',
  };
  const baseEvent = {
    account_id: 'acc-1',
    account_email_lower: 'dev@example.invalid',
    env_kind: 'local',
    env_id: 'local',
    model: 'claude-sonnet-4-6',
    thinking_effort: '',
    input_tokens: 100,
    output_tokens: 20,
    cached_tokens: 0,
    cache_write_tokens: 0,
    total_tokens: 120,
    streaming_duration_seconds: 60,
    ttft_seconds: 1,
    source_id: 's1',
    db_file: 's1.db',
    usd: 1.0,
    priced: true,
    cache_saved_usd: 0,
  };

  // Start timestamp 10s AFTER peakAt with 60s streaming duration must NOT be attributed to the earlier peak
  const repStartAfter = computeInsightsReport(
    [{ ...baseEvent, timestamp: peakAt + 10 }],
    [snap],
    { range: '30d', nowMs: (cycleReset + 3600) * 1000, locale: 'en' },
  );
  const pts1 = repStartAfter.cards.quota_value.data.series.flatMap(s => s.points);
  assert.equal(pts1.length, 0, 'request starting after peak must not be credited to earlier peak');

  // Explicit end-time fallback 10s after peakAt with 60s streaming duration started 50s before peakAt -> attributed
  const repEndFallback = computeInsightsReport(
    [{ ...baseEvent, timestamp: peakAt + 10, timestamp_kind: 'end' }],
    [snap],
    { range: '30d', nowMs: (cycleReset + 3600) * 1000, locale: 'en' },
  );
  const pts2 = repEndFallback.cards.quota_value.data.series.flatMap(s => s.points);
  assert.equal(pts2.length, 1);
  assert.equal(pts2[0].pool_tokens, 120);
});

test('P1-01 & P1-02: quota cycle folds id->email atomically and historical as-of survives later peak updates', async t => {
  const dir = await makeTmpDir(t, 'gb-p101-');
  const ledger = new UsageLedger(dir);
  t.after(async () => { await ledger.close(2000); });

  const nowSec = 1_770_050_000;
  const cycleStart = nowSec - 3600;
  const cycleReset = nowSec + 14400;
  const makeSnap = ({ key, email, rem, observedAt }) => ({
    snapshot_key: key,
    account_id: 'acc-merge',
    account_email: email,
    subscription_tier: 'PRO',
    environment_kind: 'local',
    environment_id: 'local',
    pool_key: 'claude',
    pool_display_name: 'Claude',
    is_standalone: false,
    included_subfamilies: ['claude'],
    excluded_subfamilies: [],
    window_kind: '5h',
    cycle_start_sec: cycleStart,
    cycle_reset_sec: cycleReset,
    cycle_bucket_sec: cycleReset,
    remaining_pct: rem,
    used_pct: 100 - rem,
    observed_at: observedAt,
    source: 'live',
  });

  // P1-01: first record with ID only (70% remaining), then record with ID + email (60% remaining)
  await ledger.recordQuotaCycleSnapshots([
    makeSnap({ key: `id:acc-merge|claude|5h|${cycleReset}`, email: '', rem: 70, observedAt: nowSec }),
  ]);
  await ledger.recordQuotaCycleSnapshots([
    makeSnap({ key: `email:merge@example.invalid|claude|5h|${cycleReset}`, email: 'merge@example.invalid', rem: 60, observedAt: nowSec + 60 }),
  ]);
  let rows = await ledger.loadQuotaCycleSnapshots({ accountId: 'acc-merge' });
  assert.equal(rows.length, 1, 'id-only and email-enriched rows for same accountId must merge into 1 row');
  assert.equal(rows[0].max_used_pct, 40);

  // P1-02: query at as-of = nowSec + 120 -> sees 1 cycle with max_used_pct 40
  const asOfCutoff = nowSec + 120;
  const beforeLaterPeak = await ledger.loadQuotaCycleSnapshots({
    accountId: 'acc-merge',
    maxObservedAtSec: asOfCutoff,
    maxPeakObservedAtSec: asOfCutoff,
  });
  assert.equal(beforeLaterPeak.length, 1);
  assert.equal(beforeLaterPeak[0].max_used_pct, 40);

  // Record a deeper usage peak AFTER asOfCutoff (remaining 20% -> used 80%)
  await ledger.recordQuotaCycleSnapshots([
    makeSnap({ key: `email:merge@example.invalid|claude|5h|${cycleReset}`, email: 'merge@example.invalid', rem: 20, observedAt: nowSec + 600 }),
  ]);

  // Re-query same historical as-of cutoff -> must still reconstruct the 1 cycle with max_used_pct 40
  const afterLaterPeak = await ledger.loadQuotaCycleSnapshots({
    accountId: 'acc-merge',
    maxObservedAtSec: asOfCutoff,
    maxPeakObservedAtSec: asOfCutoff,
  });
  assert.equal(afterLaterPeak.length, 1, 'later peak must not erase valid historical as-of cycle');
  assert.equal(afterLaterPeak[0].max_used_pct, 40);
  assert.equal(afterLaterPeak[0].peak_observed_at, nowSec + 60);
});

test('P1-04: IdempotencyStore never evicts unexpired completed results under capacity pressure', () => {
  const store = new IdempotencyStore({ maxEntries: 2, resultTtlMs: 60_000 });
  const r1 = store.reserveWithToken('k1', 'fp1', () => {});
  assert.equal(r1.state, 'owner');
  store.complete('k1', { ok: true, id: 1 }, r1.token);

  const r2 = store.reserveWithToken('k2', 'fp2', () => {});
  assert.equal(r2.state, 'owner');
  store.complete('k2', { ok: true, id: 2 }, r2.token);

  // Store is full with 2 unexpired completed results -> new key k3 gets 'full', k1 stays cached and never re-becomes 'owner'
  const r3 = store.reserveWithToken('k3', 'fp3', () => {});
  assert.equal(r3.state, 'full');

  let replayed = null;
  const r1Retry = store.reserveWithToken('k1', 'fp1', val => { replayed = val; });
  assert.equal(r1Retry.state, 'waiting');
  assert.deepEqual(replayed, { ok: true, id: 1 });
});

test('P1-05: aborted read skips worker queue and shared in-flight read survives single caller abort', async t => {
  const dir = await makeTmpDir(t, 'gb-p105-');
  const ledger = new UsageLedger(dir);
  t.after(async () => { await ledger.close(2000); });

  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(() => ledger.load({ signal: preAborted.signal }), err => err.name === 'AbortError');

  // Shared in-flight insights query: caller 1 aborts, caller 2 still completes cleanly
  const mgr = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'absent') });
  t.after(async () => { await mgr.shutdown?.(2000); });
  let release = null;
  let workerSignal = null;
  mgr.ledger = {
    queryInsights: async (_opts, control) => {
      workerSignal = control?.signal ?? null;
      await new Promise(resolve => { release = resolve; });
      return computeInsightsReport([], [], { range: '30d', locale: 'en' });
    },
    close: async () => {},
  };
  const c1 = new AbortController();
  const c2 = new AbortController();
  const p1 = mgr.getInsightsSummary({ range: '30d', locale: 'en', signal: c1.signal });
  const p2 = mgr.getInsightsSummary({ range: '30d', locale: 'en', signal: c2.signal });
  // Wait for mock to enter
  while (!release) await new Promise(r => setTimeout(r, 5));
  c1.abort();
  await assert.rejects(() => p1, err => err.name === 'AbortError');
  assert.equal(workerSignal?.aborted, false, 'shared worker request must remain active while caller 2 waits');
  release();
  const res2 = await p2;
  assert.ok(res2.meta);
});

test('P1-06: SSH sync rejects schema_mismatch without advancing receipt while allowing legal empty {} page', async t => {
  const dir = await makeTmpDir(t, 'gb-p106-');
  const envId = buildRemoteEnvironmentId('schema-host');
  const nowSec = 1_770_060_000;
  const resMismatch = await syncRemoteSessionUsage({
    target: {
      hostLabel: 'schema-host',
      environmentId: envId,
      state: 'connected',
      rpcClient: {
        getUserStatus: async () => ({ ok: true, data: { email: 'dev@example.invalid' }, latencyMs: 1 }),
        getAllCascadeTrajectories: async () => ({
          ok: true,
          data: [{ cascadeId: 'c1', trajectoryId: 't-schema', stepCount: 5, lastModifiedTime: { seconds: nowSec } }],
          latencyMs: 1,
        }),
        getGeneratorMetadata: async () => ({ ok: false, reason: 'schema_mismatch', authExpired: false, status: 200, latencyMs: 1 }),
        getTrajectorySteps: async () => ({ ok: true, data: [], complete: true, nextOffset: 0, latencyMs: 1 }),
      },
    },
    receipts: {},
    nowMs: nowSec * 1000,
  });
  assert.equal(resMismatch.receipts.length, 0, 'schema_mismatch must not advance receipt');
  assert.equal(resMismatch.trajectoriesFailed, 1);
  assert.equal(resMismatch.error, 'schema_mismatch');
});

test('P1-07/08/09/10, P2-01 & 3:4 Chapter 03 layout: poster accuracy, Zero-PII nickname, and explicit showQrCode=false', async () => {
  // P1-09: nickname filter blocks IPv4, IPv6, internal hostnames, ssh: labels
  const samplePrivateIp = ['192', '168', '1', '10'].join('.');
  assert.equal(sanitizePosterNickname(samplePrivateIp), '');
  assert.equal(sanitizePosterNickname('fe80::1'), '');
  assert.equal(sanitizePosterNickname('dev.internal'), '');
  assert.equal(sanitizePosterNickname('ssh:prod'), '');
  assert.equal(sanitizePosterNickname('Alice Dev'), 'Alice Dev');

  // Build 16-month all_time fixture (global peak in truncated month 0)
  const samples = [];
  for (let m = 0; m < 16; m++) {
    const year = 2025 + Math.floor(m / 12);
    const month = (m % 12) + 1;
    const ts = Math.floor(Date.UTC(year, month - 1, 10, 12, 0, 0) / 1000);
    const model = m < 5 ? 'claude-sonnet-4-5' : m < 11 ? 'claude-opus-4-6' : 'gemini-3.1-pro';
    const tokens = m === 0 ? 900_000 : (m === 10 ? 500_000 : 120_000 + m * 10_000);
    samples.push({
      timestamp: ts,
      account_id: 'a1',
      account_email_lower: 'dev@example.invalid',
      env_kind: 'local',
      env_id: 'local',
      model,
      thinking_effort: '',
      input_tokens: Math.round(tokens * 0.4),
      output_tokens: Math.round(tokens * 0.2),
      cached_tokens: Math.round(tokens * 0.4),
      cache_write_tokens: 0,
      total_tokens: tokens,
      streaming_duration_seconds: 5,
      ttft_seconds: 1,
      source_id: 's1',
      db_file: 's1.db',
      usd: 1.5,
      priced: true,
      cache_saved_usd: 0.5,
    });
  }
  const repAll = computeAnnualReport(samples, { year: 'all_time', locale: 'zh-Hans', nowMs: Date.UTC(2026, 6, 1) });

  // P1-07: all_time cover must not say 全年 XX% 日子在编程; sole heatmap on dev_profile shows 全历史编码热力图
  const cover = renderAnnualSlidePosterSvg(repAll, 'cover', { aspect: '9:16', theme: 'light' });
  assert.equal(cover.svg.includes('全年 '), false);
  const passportAll = renderAnnualSlidePosterSvg(repAll, 'dev_profile', { aspect: '9:16', theme: 'light' });
  assert.equal(passportAll.svg.includes('全历史编码热力图'), true);

  // P1-08 + Replay 6.0 canonical 3:4 Editorial format (1080×1440, no -3x4 suffix)
  const ch02 = renderAnnualSlidePosterSvg(repAll, 'model_journey', { aspect: '3:4', theme: 'dark' });
  assert.equal(ch02.height, 1440);
  assert.equal(ch02.suggestedFilename.includes('-3x4'), false);
  assert.equal(ch02.svg.includes('★ '), true, 'visible 12-month window must highlight its own peak');
  assert.equal(ch02.svg.includes('近 12 个活跃月'), true);
  assert.equal(ch02.svg.includes('全年巅峰'), false);

  // P1-10: Ch.05 renders 3 clean editorial keepsake frames without medal-cabinet clutter
  const rep100k = computeAnnualReport([samples[2], samples[3]], { year: 2025, locale: 'zh-Hans', nowMs: Date.UTC(2025, 11, 20) });
  const ch05 = renderAnnualSlidePosterSvg(rep100k, 'memorable_moments', { aspect: '3:4', theme: 'dark' });
  assert.equal(ch05.height, 1440);
  assert.equal(ch05.svg.includes('三帧值得记住的时间切片'), true);
  assert.equal(ch05.svg.includes('年度荣耀勋章柜'), false);

  // P2-01: Gravity Replay 5.0 omits QR and repo URL across annual_summary, annual_long, annual_pdf_pages & IPC handler
  const sumNoQr = renderAnnualSummaryPosterSvg(repAll, { showQrCode: false, qrOnAllPages: true });
  assert.equal(sumNoQr.svg.includes('aria-label="QR Code"'), false);
  assert.equal(sumNoQr.svg.includes('github.com/'), false);
  const pdfNoQr = renderAnnualPdfPageSvgs(repAll, { showQrCode: false, qrOnAllPages: true });
  assert.equal(pdfNoQr.pages.length, 6);
  assert.equal(pdfNoQr.pages.every(p => !p.includes('aria-label="QR Code"') && !p.includes('github.com/')), true);
  const longNoQr = renderAnnualLongPosterSvg(repAll, { showQrCode: false });
  assert.equal(longNoQr.svg.includes('aria-label="QR Code"'), false);
  assert.equal(longNoQr.svg.includes('github.com/'), false);

  let ipcReply = null;
  await handleInsightsReadCommand(
    'insights_poster_svg',
    { kind: 'annual_summary', year: 'all_time', showQrCode: false, locale: 'zh-Hans' },
    val => { ipcReply = val; },
    {
      usageManager: {
        getAnnualReport: async () => repAll,
      },
    }
  );
  assert.equal(ipcReply?.ok, true);
  assert.equal(String(ipcReply?.svg ?? '').includes('aria-label="QR Code"'), false);
});

test('P1-11, P1-12, P1-13 & P2-04: Set ownership transfer, SQL pushdown with zero/tiered locks, annual cache isolation, realistic bench args', async t => {
  // P1-11: InsightsAccumulator takes ownership of Set without cloning when requested
  const sharedSet = new Set(['sess-1', 'sess-2']);
  const acc = new InsightsAccumulator(
    { range: '30d', locale: 'en' },
    [],
    { preWindowPromptSessionKeys: sharedSet, takePreWindowSessionKeysOwnership: true }
  );
  assert.ok(acc.finalize());

  // P1-13: quotaSnapshotRevision bump invalidates insights cache, NOT annual report cache
  const dir = await makeTmpDir(t, 'gb-p113-');
  const mgr = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'absent') });
  t.after(async () => { await mgr.shutdown?.(2000); });
  let annualCalls = 0;
  let insightsCalls = 0;
  mgr.getUsageSummary = async () => ({
    availability: 'complete',
    has_error: false,
    hasError: false,
    failed_databases_count: 0,
    available_accounts: [],
    available_environments: [],
  });
  mgr.ledger = {
    queryAnnualReport: async () => {
      annualCalls += 1;
      return { has_data: true, year: 2026, totals: { total_requests: 1 }, locale: 'en', slides: [] };
    },
    queryInsights: async () => {
      insightsCalls += 1;
      return computeInsightsReport([], [], { range: '30d', locale: 'en' });
    },
    close: async () => {},
  };
  await mgr.getAnnualReport({ year: 2026, locale: 'en' });
  await mgr.getInsightsSummary({ range: '30d', locale: 'en' });
  assert.equal(annualCalls, 1);
  assert.equal(insightsCalls, 1);

  // Pure quota revision bump
  mgr.quotaSnapshotRevision += 1;
  await mgr.getAnnualReport({ year: 2026, locale: 'en' });
  await mgr.getInsightsSummary({ range: '30d', locale: 'en' });
  assert.equal(annualCalls, 1, 'pure quota write must not invalidate annual report cache');
  assert.equal(insightsCalls, 2, 'insights report must still refresh on quota snapshot revision');

  // P1-12: verified zero-price & valid tiered cacheWrite locks aggregate accurately on customRange
  const ledgerDir = await makeTmpDir(t, 'gb-p112-');
  const ledger = new UsageLedger(ledgerDir);
  t.after(async () => { await ledger.close(2000); });
  const nowSec = Math.floor(Date.now() / 1000) - 60;
  const billingPrices = {
    'free-model': { model: 'free-model', input: 0, output: 0, cached: 0, provenance: { source: 'test', verification: 'confirmed' } },
    'tiered-model': {
      model: 'tiered-model',
      input: 2,
      output: 12,
      cached: 0.2,
      cacheWrite: 2.5,
      contextTiers: [{ thresholdTokens: 200_000, input: 4, output: 18, cached: 0.4, cacheWrite: 5 }],
    },
  };
  await ledger.save([
    {
      event_key: createHash('sha256').update('p112-1').digest('hex'),
      source_id: 's1',
      generation_index: 0,
      model: 'free-model',
      input_tokens: 1000,
      output_tokens: 500,
      cached_tokens: 0,
      total_tokens: 1500,
      timestamp_seconds: nowSec,
      account_confidence: 'observed',
    },
    {
      event_key: createHash('sha256').update('p112-2').digest('hex'),
      source_id: 's1',
      generation_index: 1,
      model: 'tiered-model',
      input_tokens: 1000,
      output_tokens: 500,
      cached_tokens: 0,
      cache_write_tokens: 200,
      total_tokens: 1700,
      timestamp_seconds: nowSec,
      account_confidence: 'observed',
    },
  ], { billingPrices });
  await ledger.backfillEventIndexStep({ batchSize: 100, timeBudgetMs: 5000 });
  const dayStr = new Date(nowSec * 1000).toISOString().slice(0, 10);
  const agg = await ledger.aggregate({
    prices: billingPrices,
    accounts: [],
    environments: [],
    now: nowSec + 10,
    customRange: parseCustomTimeRange({ startDate: dayStr, endDate: dayStr }),
  });
  assert.equal(agg.custom?.totals.request_count, 2);
  assert.equal(agg.custom?.totals.total_tokens, 3200);
  assert.equal(agg.custom?.unpriced_models, 0);

  // P2-04: benchmark parser supports --scenario realistic
  const parsed = parseBenchmarkArgs(['--scenario=realistic', '500']);
  assert.equal(parsed.scenario, 'realistic');
  assert.deepEqual(parsed.counts, [500]);
});

// ==================== Round 2 Audit Probes ====================

test('P0-09: legacy indexed SQLite v2 ledger (without timestamp_kind column) succeeds on first read-only insights & annual queries', async t => {
  const dir = await makeTmpDir(t, 'gb-p009-');
  const dbPath = join(dir, 'usage-ledger-v2.sqlite');
  const nowSec = Math.floor(Date.now() / 1000) - 120;
  const evKey = createHash('sha256').update('legacy-head-event').digest('hex');
  const payload = JSON.stringify({
    event_key: evKey,
    source_id: 'legacy-src',
    generation_index: 0,
    model: 'claude-sonnet-4-6',
    input_tokens: 100,
    output_tokens: 50,
    cached_tokens: 0,
    total_tokens: 150,
    timestamp_seconds: nowSec,
    account_confidence: 'observed',
    account_id: 'acc-legacy',
    account_email: 'legacy@example.invalid',
  });

  // Construct an exact HEAD-era indexed SQLite v2 DB WITHOUT `timestamp_kind` column
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec(`
    PRAGMA user_version=2;
    CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, account_id TEXT, model TEXT NOT NULL, payload TEXT NOT NULL, observed_at REAL NOT NULL DEFAULT 0);
    CREATE TABLE event_revisions(seq INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL, timestamp INTEGER NOT NULL, payload TEXT NOT NULL);
    CREATE TABLE event_aliases(legacy_key TEXT PRIMARY KEY, event_key TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE rate_locks(event_key TEXT PRIMARY KEY, unit_price TEXT NOT NULL, usd REAL NOT NULL);
    CREATE TABLE ledger_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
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
      account_type TEXT NOT NULL DEFAULT 'unknown'
    );
  `);
  rawDb.prepare('INSERT INTO events VALUES(?,?,?,?,?,?)').run(evKey, nowSec, 'acc-legacy', 'claude-sonnet-4-6', payload, nowSec * 1000);
  rawDb.prepare('INSERT INTO event_revisions(event_key,timestamp,payload) VALUES(?,?,?)').run(evKey, nowSec, payload);
  rawDb.prepare(
    `INSERT INTO event_index(event_key,timestamp,last_seq,account_id,account_email,account_email_lower,account_confidence,env_kind,env_id,env_label,model,thinking_effort,input_tokens,output_tokens,cached_tokens,cache_write_tokens,total_tokens,streaming_duration_seconds,ttft_seconds,source_id,db_file,legacy_event_key,is_synthetic,trajectory_id,generation_index,execution,account_type)
     VALUES(?,?,1,'acc-legacy','legacy@example.invalid','legacy@example.invalid','observed','local','local','','claude-sonnet-4-6','',100,50,0,0,150,2.0,0.5,'legacy-src','legacy.db','',0,'',0,'','unknown')`
  ).run(evKey, nowSec);
  rawDb.prepare("INSERT INTO ledger_meta VALUES('event_index_schema', '2')").run();
  rawDb.prepare("INSERT INTO ledger_meta VALUES('event_index_rev', '1')").run();
  rawDb.prepare("INSERT INTO ledger_meta VALUES('ledger_instance_id', 'legacy-inst-1')").run();
  rawDb.close();

  // First operations MUST be pure read-only queries without any prior write/aggregate initialization
  const ledger = new UsageLedger(dir);
  t.after(async () => { await ledger.close(2000); });
  const ins = await ledger.queryInsights({ range: '30d', locale: 'en' });
  assert.equal(ins.meta.total_requests, 1);
  const ann = await ledger.queryAnnualReport({ year: 'all_time', locale: 'en' });
  assert.equal(ann.totals.total_requests, 1);
});

test('P0-01 R2: local in-memory upsertLedger reverse-merges empty-execution rescan consistently with SQLite ledger', async t => {
  const dir = await makeTmpDir(t, 'gb-p001-r2-');
  const mgr = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'absent') });
  t.after(async () => { await mgr.shutdown?.(2000); });

  const sourceId = createHash('sha256').update('local-src-r2').digest('hex');
  const ts = Math.floor(Date.now() / 1000) - 60;
  const execKey = createHash('sha256').update(JSON.stringify([sourceId, 0, 'abcd1234'])).digest('hex');
  const emptyKey = createHash('sha256').update(JSON.stringify([sourceId, 0, ''])).digest('hex');

  // First local scan sees executionId
  mgr.upsertLedger({
    event_key: execKey,
    source_id: sourceId,
    source_observed_at: 2000,
    generation_index: 0,
    execution: 'abcd1234',
    model: 'claude-sonnet-4-6',
    input_tokens: 80,
    output_tokens: 40,
    cached_tokens: 0,
    total_tokens: 120,
    timestamp_seconds: ts,
    account_confidence: 'observed',
    account_id: 'acc-local',
    db_file: 'conv.db',
  });
  // Second local rescan of same slot misses executionId
  const merged = mgr.upsertLedger({
    event_key: emptyKey,
    source_id: sourceId,
    source_observed_at: 3000,
    generation_index: 0,
    model: 'claude-sonnet-4-6',
    input_tokens: 80,
    output_tokens: 40,
    cached_tokens: 0,
    total_tokens: 120,
    timestamp_seconds: ts,
    account_confidence: 'observed',
    account_id: 'acc-local',
    db_file: 'conv.db',
  });
  assert.equal(merged?.event_key, execKey, 'local reverse merge must resolve back to canonical execution key');
  assert.equal(mgr.usageLedgerEvents.size, 1, 'in-memory ledger map must keep 1 event, not 2');
});

test('P0-02 R2: two SSH hosts independently generating at same slot without executionId stay isolated in both arrival orders', async t => {
  for (const order of ['AB', 'BA']) {
    const dir = await makeTmpDir(t, `gb-p002-r2-${order}-`);
    const ledger = new UsageLedger(dir);
    t.after(async () => { await ledger.close(2000); });

    const envA = buildRemoteEnvironmentId('ssh-box-a');
    const envB = buildRemoteEnvironmentId('ssh-box-b');
    const baseSec = 1_770_100_000;
    const makeHost = (label, envId, tokens, tsOffset) => ({
      hostLabel: label,
      environmentId: envId,
      state: 'connected',
      rpcClient: {
        getUserStatus: async () => ({ ok: true, data: { email: 'dev@example.invalid' }, latencyMs: 1 }),
        getAllCascadeTrajectories: async () => ({
          ok: true,
          data: [{ cascadeId: 'c1', trajectoryId: 'copied-traj-noid', stepCount: 1, lastModifiedTime: { seconds: baseSec + tsOffset } }],
          latencyMs: 1,
        }),
        getGeneratorMetadata: async () => ({
          ok: true,
          data: [{
            stepIndices: [0],
            // intentionally missing executionId on both hosts
            createdAt: { seconds: baseSec + tsOffset },
            usage: { inputTokens: tokens - 20, outputTokens: 20 },
            model: 'claude-sonnet-4-6',
          }],
          complete: true,
          nextOffset: 1,
          latencyMs: 1,
        }),
        getTrajectorySteps: async () => ({ ok: true, data: [], complete: true, nextOffset: 0, latencyMs: 1 }),
      },
    });

    const targets = order === 'AB'
      ? [makeHost('ssh-box-a', envA, 120, 10), makeHost('ssh-box-b', envB, 320, 90)]
      : [makeHost('ssh-box-b', envB, 320, 90), makeHost('ssh-box-a', envA, 120, 10)];

    const coord = new RemoteUsageSyncCoordinator({ stateDir: dir, ledger, getTargets: () => targets });
    await coord.syncNow({ nowMs: (baseSec + 200) * 1000 });

    const events = await ledger.load();
    assert.equal(events.length, 2, `order ${order}: both hosts' unverified-id events must be preserved`);
    const byEnv = new Map(events.map(e => [e.environment_id, e]));
    assert.equal(byEnv.get(envA)?.total_tokens, 120);
    assert.equal(byEnv.get(envB)?.total_tokens, 320);
  }
});

test('P0-03 & P0-08 R2: conflicting explicit accounts never cross-stitch email, and backfilled timestamp preserves timestamp_kind', async t => {
  const dir = await makeTmpDir(t, 'gb-p003-r2-');
  const ledger = new UsageLedger(dir);
  t.after(async () => { await ledger.close(2000); });

  const key = createHash('sha256').update('p003-r2-stitch').digest('hex');
  // Newer record explicitly belongs to B (no email, timestamp missing = 0)
  await ledger.save([{
    event_key: key,
    source_id: 's-r2',
    source_observed_at: 50_000,
    generation_index: 0,
    model: 'claude-sonnet-4-6',
    input_tokens: 100,
    output_tokens: 20,
    cached_tokens: 0,
    total_tokens: 120,
    timestamp_seconds: 0,
    account_confidence: 'observed',
    account_id: 'acc-B',
  }]);
  // Older record explicitly belongs to A WITH email and carries an explicit 'end' timestamp
  await ledger.save([{
    event_key: key,
    source_id: 's-r2',
    source_observed_at: 40_000,
    generation_index: 0,
    model: 'claude-sonnet-4-6',
    input_tokens: 100,
    output_tokens: 20,
    cached_tokens: 0,
    total_tokens: 120,
    timestamp_seconds: 1_770_200_000,
    timestamp_kind: 'end',
    account_confidence: 'observed',
    account_id: 'acc-A',
    account_email: 'a@example.invalid',
  }]);

  const [ev] = await ledger.load();
  assert.equal(ev.account_id, 'acc-B');
  assert.equal(ev.account_email, undefined, 'must NEVER stitch acc-A email onto acc-B');
  assert.equal(ev.timestamp_seconds, 1_770_200_000);
  assert.equal(ev.timestamp_kind, 'end', 'backfilled timestamp must preserve timestamp_kind=end');
});

test('P1-02 R2, P1-04 R2, P1-05 R2, P1-07 R2 & P1-12 R2: same-sec quota MIN, persisted idempotency, deferred force abort, 340d year, inherited tier cacheWrite', async t => {
  // P1-02 R2: same-second 80% -> 60% remaining keeps 60% in observations table for as-of reconstruction
  const dir = await makeTmpDir(t, 'gb-r2-all-');
  const ledger = new UsageLedger(dir);
  t.after(async () => { await ledger.close(2000); });
  const t0 = 1_770_300_000;
  const makeSnap = (rem, obsAt) => ({
    snapshot_key: `email:samesec@example.invalid|claude|5h|${t0 + 14400}`,
    account_id: 'acc-samesec',
    account_email: 'samesec@example.invalid',
    subscription_tier: 'PRO',
    environment_kind: 'local',
    environment_id: 'local',
    pool_key: 'claude',
    pool_display_name: 'Claude',
    is_standalone: false,
    included_subfamilies: ['claude'],
    excluded_subfamilies: [],
    window_kind: '5h',
    cycle_start_sec: t0 - 3600,
    cycle_reset_sec: t0 + 14400,
    cycle_bucket_sec: t0 + 14400,
    remaining_pct: rem,
    used_pct: 100 - rem,
    observed_at: obsAt,
    source: 'live',
  });
  await ledger.recordQuotaCycleSnapshots([makeSnap(80, t0)]);
  await ledger.recordQuotaCycleSnapshots([makeSnap(60, t0)]); // same second, deeper usage
  await ledger.recordQuotaCycleSnapshots([makeSnap(20, t0 + 600)]); // later observation after cutoff
  const asOfRows = await ledger.loadQuotaCycleSnapshots({
    accountId: 'acc-samesec',
    maxObservedAtSec: t0 + 60,
    maxPeakObservedAtSec: t0 + 60,
  });
  assert.equal(asOfRows.length, 1);
  assert.equal(asOfRows[0].max_used_pct, 40, 'same-second observation must reflect 60% remaining (40% used), not stale 80%');
  assert.equal(asOfRows[0].observation_count, 1, 'same-second update must not inflate observation_count');

  // P1-04 R2: persisted IdempotencyStore survives restart within TTL
  const idemPath = join(dir, 'ipc-idempotency.json');
  const s1 = new IdempotencyStore({ persistPath: idemPath, resultTtlMs: 60_000 });
  const res1 = s1.reserveWithToken('restart-key', 'fp-1', () => {});
  assert.equal(res1.state, 'owner');
  s1.complete('restart-key', { ok: true, persisted: 42 }, res1.token);

  const s2 = new IdempotencyStore({ persistPath: idemPath, resultTtlMs: 60_000 });
  let replayed = null;
  const res2 = s2.reserveWithToken('restart-key', 'fp-1', v => { replayed = v; });
  assert.equal(res2.state, 'waiting', 'restarted store must replay completed key instead of granting a second owner');
  assert.deepEqual(replayed, { ok: true, persisted: 42 });

  // P1-05 R2: cancelling a deferred force refresh while normal refresh is in-flight prevents launching the deferred force run
  const mgr = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'absent') });
  t.after(async () => { await mgr.shutdown?.(2000); });
  let collectCalls = 0;
  let releaseNormal = null;
  mgr.collectUsage = async () => {
    collectCalls += 1;
    if (collectCalls === 1) {
      await new Promise(resolve => { releaseNormal = resolve; });
    }
    return { snapshot_id: 'snap-1', all_time: { totals: { request_count: 0, total_tokens: 0 } } };
  };
  const pNormal = mgr.getUsageSummary(false);
  while (!releaseNormal) await new Promise(r => setTimeout(r, 5));
  const forceAc = new AbortController();
  const pForce = mgr.getUsageSummary(true, undefined, undefined, undefined, forceAc.signal);
  forceAc.abort();
  await assert.rejects(() => pForce, err => err.name === 'AbortError');
  releaseNormal();
  await pNormal;
  await new Promise(r => setTimeout(r, 15));
  assert.equal(collectCalls, 1, 'cancelled deferred force refresh must NOT invoke a second collectUsage');

  // P1-07 R2: 340-day calendar year span must resolve as partial_span, not full_year
  const span340 = resolveAnnualSpanTone({
    year: 2025,
    is_all_time: false,
    is_rolling_365: false,
    coverage: {
      covered_days: 340,
      active_days: 340,
      is_partial_coverage: false,
      is_year_in_progress: false,
      is_year_end_review_season: false,
    },
  });
  assert.equal(span340, 'partial_span', '340-day calendar year must not be described as full_year');

  // P1-12 R2: contextTiers omitting tier-level cacheWrite (inheriting valid top-level cacheWrite) aggregates cleanly on SQL pushdown
  const pricesInherit = {
    'inherit-tiered': {
      model: 'inherit-tiered',
      input: 2,
      output: 12,
      cached: 0.2,
      cacheWrite: 2.5,
      contextTiers: [{ thresholdTokens: 200_000, input: 4, output: 18, cached: 0.4 }], // omits cacheWrite -> inherits 2.5
    },
  };
  const nowSec = Math.floor(Date.now() / 1000) - 60;
  await ledger.save([{
    event_key: createHash('sha256').update('p112-r2-inherit').digest('hex'),
    source_id: 's-inherit',
    generation_index: 0,
    model: 'inherit-tiered',
    input_tokens: 1000,
    output_tokens: 500,
    cached_tokens: 0,
    cache_write_tokens: 200,
    total_tokens: 1700,
    timestamp_seconds: nowSec,
    account_confidence: 'observed',
  }], { billingPrices: pricesInherit });
  await ledger.backfillEventIndexStep({ batchSize: 100, timeBudgetMs: 5000 });
  const dayStr = new Date(nowSec * 1000).toISOString().slice(0, 10);
  const aggInherit = await ledger.aggregate({
    prices: pricesInherit,
    accounts: [],
    environments: [],
    now: nowSec + 10,
    customRange: parseCustomTimeRange({ startDate: dayStr, endDate: dayStr }),
  });
  assert.equal(aggInherit.custom?.totals.request_count, 1);
  assert.equal(aggInherit.custom?.unpriced_models, 0);
});

test('UsageStatsManager rejects non-object constructor options and enforces test stateDir isolation', () => {
  assert.throws(
    () => new UsageStatsManager('/tmp/wrong-positional-state-dir'),
    /plain object/i,
    'positional string path must throw instead of silently falling back to live user stateDir',
  );
  assert.throws(
    () => new UsageStatsManager(null),
    /plain object/i,
    'null options must throw TypeError',
  );
  assert.throws(
    () => new UsageStatsManager(['/tmp/bad-array']),
    /plain object/i,
    'array options must throw TypeError',
  );

  const prevIsolation = process.env.GRAVITYBOX_TEST_ISOLATION;
  process.env.GRAVITYBOX_TEST_ISOLATION = '1';
  try {
    assert.throws(
      () => new UsageStatsManager({}),
      /Test isolation violation/i,
      'empty options under GRAVITYBOX_TEST_ISOLATION=1 must block fallback to live user stateDir',
    );
  } finally {
    if (prevIsolation === undefined) delete process.env.GRAVITYBOX_TEST_ISOLATION;
    else process.env.GRAVITYBOX_TEST_ISOLATION = prevIsolation;
  }
});

test('getInsightsReport returns window-scoped environment_breakdown and per-env tokens even when filtered to local', async t => {
  const dir = await makeTmpDir(t, 'gb-insights-env-breakdown-');
  const geminiDir = await makeTmpDir(t, 'gb-insights-env-gem-');
  const mgr = new UsageStatsManager({ stateDir: dir, geminiDir });
  t.after(async () => { await mgr.shutdown(2000); });

  const nowSec = Math.floor(Date.now() / 1000);
  await mgr.ledger.save([
    {
      event_key: createHash('sha256').update('ins-env-local-1').digest('hex'),
      db_file: 'local.db',
      source_id: 'src-local-1',
      model: 'gemini-3-pro',
      input_tokens: 800,
      output_tokens: 200,
      cached_tokens: 0,
      total_tokens: 1000,
      timestamp_seconds: nowSec - 3600,
      account_id: 'acc-1',
      account_email: 'user1@example.invalid',
      account_confidence: 'observed',
      environment_kind: 'local',
      environment_id: 'local',
    },
    {
      event_key: createHash('sha256').update('ins-env-ssh-1').digest('hex'),
      db_file: 'remote.db',
      source_id: 'src-ssh-1',
      model: 'gemini-3-pro',
      input_tokens: 150,
      output_tokens: 100,
      cached_tokens: 0,
      total_tokens: 250,
      timestamp_seconds: nowSec - 1800,
      account_id: 'acc-1',
      account_email: 'user1@example.invalid',
      account_confidence: 'observed',
      environment_kind: 'ssh',
      environment_id: 'ssh:abcdef123456',
      environment_label: 'demo-remote-host',
    },
  ]);

  // Even when scoped to 'local', environment_breakdown keeps full account-level local vs SSH comparison
  const report = await mgr.getInsightsSummary({
    range: '30d',
    accountId: 'acc-1',
    environmentId: 'local',
    locale: 'zh-Hans',
    force: true,
  });
  assert.equal(report.environment_breakdown?.local_tokens, 1000);
  assert.equal(report.environment_breakdown?.ssh_tokens, 250);
  assert.equal(report.environment_breakdown?.local_share_pct, 80);
  assert.equal(report.environment_breakdown?.ssh_share_pct, 20);
  assert.equal(report.environment_breakdown?.has_ssh_data, true);
  assert.equal('by_environment' in (report.environment_breakdown ?? {}), false, 'public breakdown must stay aligned with Usage breakdown schema');

  const localEnv = (report.available_environments ?? []).find(e => e.id === 'local');
  const sshEnv = (report.available_environments ?? []).find(e => e.id === 'ssh:abcdef123456');
  assert.equal(localEnv?.total_tokens, 1000);
  assert.equal(sshEnv?.total_tokens, 250);
});
