import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  areAccountIdentitiesCompatible,
  computeEmptyExecutionCandidateKeys,
  confidenceRank,
  mergeOlderObservationInPlace,
  mergeOlderObservationIntoNewer,
  olderObservationEnrichesNewer,
} from '../dist/usage-event-merge.js';
import {
  createZeroDailyUsage,
  fillCustomDailyUsageGaps,
  fillDailyUsageGaps,
  sortDailyUsageTrends,
} from '../dist/usage-summary-builder.js';
import { mergeLiveQuotaSnapshot } from '../dist/account-quota.js';
import { linkGenerationsToConversationSteps } from '../dist/upstream/generation-step-linker.js';
import {
  USAGE_LEDGER_CANCELLABLE_READ_OPERATIONS,
  USAGE_LEDGER_LEASELESS_READ_OPERATIONS,
  USAGE_LEDGER_LONG_TIMEOUT_OPERATIONS,
} from '../dist/usage-ledger-protocol.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function makeEvent(overrides = {}) {
  return {
    event_key: 'k1',
    source_id: 'src-1',
    generation_index: 0,
    model: 'Gemini 3 Pro',
    timestamp_seconds: 1_770_000_000,
    input_tokens: 100,
    output_tokens: 50,
    cached_tokens: 0,
    total_tokens: 150,
    ...overrides,
  };
}

test('usage-event-merge: 消除主线程与 Worker 漂移（无身份高置信度不降级写入 unknown，冲突身份绝不串号）', () => {
  assert.ok(confidenceRank('observed') > confidenceRank('inferred'));
  assert.ok(confidenceRank('inferred') > confidenceRank('unknown'));
  assert.ok(confidenceRank('unknown') > confidenceRank('legacy'));
  assert.ok(confidenceRank('legacy') > confidenceRank(undefined));

  // 1. 旧观测虽然 confidence 更高但没有 account_id/account_email，不得覆盖 account_confidence 或写入 unknown
  const target = makeEvent({ account_confidence: 'inferred', account_type: 'personal' });
  const olderNoId = makeEvent({ account_confidence: 'observed', account_type: 'unknown' });
  const changed = mergeOlderObservationInPlace(target, olderNoId, { preserveTargetEnvironment: true });
  assert.equal(changed, false);
  assert.equal(target.account_confidence, 'inferred');
  assert.equal(target.account_type, 'personal');

  // 2. 冲突显式账号绝不跨号回填
  const a = makeEvent({ account_id: 'acc-a', account_confidence: 'observed' });
  const b = makeEvent({ account_id: 'acc-b', account_email: 'b@example.test', account_confidence: 'observed' });
  assert.equal(areAccountIdentitiesCompatible(a, b), false);
  assert.equal(olderObservationEnrichesNewer(a, b), false);
  assert.equal(mergeOlderObservationIntoNewer(a, b), null);

  // 3. 兼容同账号允许补全缺失字段与非 unknown account_type，并遵循 preserveTargetEnvironment
  const newer = makeEvent({
    account_id: 'acc-a',
    account_confidence: 'observed',
    account_type: 'unknown',
    environment_kind: 'local',
    environment_id: 'local',
  });
  const olderCompat = makeEvent({
    account_id: 'acc-a',
    account_email: 'a@example.test',
    account_confidence: 'observed',
    account_type: 'enterprise_vertex',
    environment_kind: 'ssh',
    environment_id: 'ssh:node-1',
    environment_label: 'node-1',
  });
  assert.equal(olderObservationEnrichesNewer(newer, olderCompat), true);
  const merged = mergeOlderObservationIntoNewer(newer, olderCompat, { preserveTargetEnvironment: true });
  assert.ok(merged);
  assert.equal(merged.account_email, 'a@example.test');
  assert.equal(merged.account_type, 'enterprise_vertex');
  assert.equal(merged.environment_kind, 'local');
  assert.equal(merged.environment_id, 'local');

  // 4. 空执行候选键：SSH 环境包含基础键与环境限定键
  const localKeys = computeEmptyExecutionCandidateKeys('src-1', 2, 'local');
  const sshKeys = computeEmptyExecutionCandidateKeys('src-1', 2, 'ssh:prod-1');
  assert.equal(localKeys.length, 1);
  assert.equal(sshKeys.length, 2);
  assert.equal(sshKeys[0], localKeys[0]);
});

test('usage-summary-builder: 零填充日桶统一带 cache_write_tokens: 0 并按 ASCII 升序排列', () => {
  const map = new Map();
  map.set('2026-04-03', { ...createZeroDailyUsage('2026-04-03'), total_tokens: 500, request_count: 2 });
  const fmt = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  fillDailyUsageGaps(map, new Date(2026, 3, 1), new Date(2026, 3, 3), fmt);
  const sorted = sortDailyUsageTrends(map);
  assert.deepEqual(sorted.map((d) => d.date), ['2026-04-01', '2026-04-02', '2026-04-03']);
  assert.equal(sorted[0].cache_write_tokens, 0);
  assert.equal(sorted[1].cache_write_tokens, 0);

  const customMap = new Map();
  fillCustomDailyUsageGaps(
    customMap,
    { startDate: '2026-04-01', endDate: '2026-04-02', dayCount: 2, startSec: 0, endExclusiveSec: 172800 },
    fmt,
  );
  assert.deepEqual(sortDailyUsageTrends(customMap).map((d) => d.date), ['2026-04-01', '2026-04-02']);
  assert.equal(sortDailyUsageTrends(null).length, 0);
});

test('account-quota: mergeLiveQuotaSnapshot 统一保留缺失历史分组为 stale 并保守取最早 last_updated', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const futureIso = new Date(Date.now() + 3600_000).toISOString();
  const prevQuota = {
    last_updated: nowSec - 600,
    models: [],
    quota_groups: [
      {
        group_id: 'claude',
        display_name: 'Claude',
        family: 'claude',
        observed_at: nowSec - 600,
        buckets: [{ bucket_id: 'claude-5h', window: '5h', remaining_fraction: 0.7, reset_time: futureIso }],
      },
      {
        group_id: 'gemini',
        display_name: 'Gemini',
        family: 'gemini',
        observed_at: nowSec - 600,
        buckets: [{ bucket_id: 'gemini-5h', window: '5h', remaining_fraction: 0.9, reset_time: futureIso }],
      },
    ],
  };
  const freshPartialQuota = {
    last_updated: nowSec,
    models: [],
    quota_groups: [
      {
        group_id: 'gemini',
        display_name: 'Gemini',
        family: 'gemini',
        observed_at: nowSec,
        buckets: [{ bucket_id: 'gemini-5h', window: '5h', remaining_fraction: 0.85, reset_time: futureIso }],
      },
    ],
  };

  const merged = mergeLiveQuotaSnapshot({
    fresh: freshPartialQuota,
    previous: prevQuota,
    subscriptionTier: 'PRO',
    baseRefreshState: { complete: true, missingWindows: [], carriedGroups: 0, carriedModels: 0 },
    staleSeconds: 1800,
    nowMs: nowSec * 1000,
    source: 'live',
  });

  assert.equal(merged.complete, false);
  assert.equal(merged.carriedGroups, 1);
  assert.equal(merged.quota.source, 'live');
  assert.equal(merged.quota.subscription_tier, 'PRO');
  assert.equal(merged.quota.last_updated, nowSec - 600);
  assert.equal(merged.quota.quota_groups.length, 2);
  assert.equal(merged.quota.refresh_state.carriedGroups, 1);
});

test('upstream/generation-step-linker: local 与 remote 共享 3 趟对齐（精确匹配、重试竞争仲裁与压缩步归属）', () => {
  for (const mode of ['local', 'remote']) {
    const steps = [
      {
        idx: 1,
        stepType: 15,
        status: 3,
        executionId: 'exec-1',
        hasUsage: false,
        rawInputTokens: 0,
        outputTokens: 0,
        cachedReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        candidateTokens: 0,
        startTimeSeconds: 1_770_000_010,
      },
      {
        idx: 2,
        stepType: 23,
        status: 3,
        executionId: 'exec-1',
        hasUsage: false,
        rawInputTokens: 0,
        outputTokens: 0,
        cachedReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        candidateTokens: 0,
      },
    ];
    const gens = [
      [
        0,
        {
          executionId: 'exec-1',
          stepIndices: [1, 2],
          responseModel: 'claude-sonnet-4-6',
          usage: {
            rawInputTokens: 1000,
            outputTokens: 0, // 失败重试
            cachedReadTokens: 0,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            candidateTokens: 0,
          },
        },
      ],
      [
        1,
        {
          executionId: 'exec-1',
          stepIndices: [1, 2],
          responseModel: 'claude-sonnet-4-6',
          streamingDurationSeconds: 2.5,
          usage: {
            rawInputTokens: 1000,
            outputTokens: 320, // 最终成功响应
            cachedReadTokens: 200,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            candidateTokens: 0,
          },
        },
      ],
    ];
    const res = linkGenerationsToConversationSteps({
      baseSteps: steps,
      sortedGenerations: gens,
      mode,
      summaryLastModifiedSeconds: 1_770_000_020,
      isChildTrajectory: false,
    });
    assert.equal(steps[0].hasUsage, true, `${mode}: step 1 应回填成功响应 usage`);
    assert.equal(steps[0].outputTokens, 320, `${mode}: 竞争仲裁应优先选择 outputTokens > 0 的最终响应`);
    assert.equal(steps[0].generation?.streamingDurationSeconds, 2.5, `${mode}: 权威计时应保留`);
    assert.equal(res.unmatchedUsageGenerations.length, 1, `${mode}: 失败重试应进入 unmatchedUsageGenerations`);
    assert.equal(res.unmatchedUsageGenerations[0].generation.usage?.outputTokens, 0);
    assert.equal(res.genMetadata?.responseModel, 'claude-sonnet-4-6');
  }
});

test('batch2 架构契约：强类型 Worker 协议集合一致性与模块收敛接线', () => {
  for (const op of USAGE_LEDGER_LEASELESS_READ_OPERATIONS) {
    assert.equal(USAGE_LEDGER_CANCELLABLE_READ_OPERATIONS.has(op), true, `${op} 应包含在可取消只读集合中`);
  }
  assert.equal(USAGE_LEDGER_LONG_TIMEOUT_OPERATIONS.has('save'), true);
  assert.equal(USAGE_LEDGER_LONG_TIMEOUT_OPERATIONS.has('aggregate'), true);

  const readSrc = (rel) => readFileSync(join(REPO_ROOT, rel), 'utf8');
  assert.match(readSrc('src/usage/manager-ledger-sync.ts'), /from '\.\.\/usage-event-merge\.js'/);
  assert.match(readSrc('src/usage/worker-ops-save.ts'), /from '\.\.\/usage-event-merge\.js'/);
  assert.match(readSrc('src/usage/report-builder.ts'), /from '\.\.\/usage-summary-builder\.js'/);
  assert.match(readSrc('src/usage/aggregate-ledger.ts'), /from '\.\.\/usage-summary-builder\.js'/);
  assert.match(readSrc('src/accounts.ts'), /mergeLiveQuotaSnapshot/);
  assert.match(readSrc('src/hud/metrics-engine.ts'), /from '\.\.\/upstream\/generation-step-linker\.js'/);
  assert.match(readSrc('src/upstream/trajectory-mapper.ts'), /from '\.\/generation-step-linker\.js'/);
  assert.match(readSrc('src/usage-ledger.ts'), /from '\.\/usage-ledger-protocol\.js'/);
  assert.match(readSrc('src/usage-ledger-worker.ts'), /from '\.\/usage-ledger-protocol\.js'/);
});
