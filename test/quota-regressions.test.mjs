import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AccountsManager } from '../dist/accounts.js';
import {
  buildAccountQuotaOverview,
  computeAccountRemaining,
  evaluateStandbyCandidate,
} from '../dist/account-quota.js';
import { classifyWindow, normalizeResetTime } from '../dist/quota.js';
import { extractQuotaCycleSnapshots } from '../dist/quota-cycle-snapshots.js';
import {
  EnvironmentRegistry,
  fuseAccountQuotaAcrossEnvironments,
  mergeLiveQuotaWithSaved,
  normalizeSubscriptionTier,
} from '../dist/ipc-projections.js';
import { RemoteSessionRegistry } from '../dist/controller/remote-session-registry.js';
import { RemoteEnvCoordinator } from '../dist/remote-env-coordinator.js';
import { QuotaRefreshScheduler } from '../dist/background-schedulers.js';
import { buildLiveProbeResultFromRpc } from '../dist/upstream/user-status-decoder.js';
import { UsageLedger } from '../dist/usage-ledger.js';
import { refreshStandbyAccountViaRemoteSsh } from '../dist/ipc/dashboard-aggregate.js';
import { computeInsightsReport } from '../dist/usage-insights.js';
import { rmRetry } from './helpers/sandbox.mjs';
import { createTestLedger } from './helpers/ledger.mjs';

const createdTmpDirs = [];
after(async () => {
  for (const dir of createdTmpDirs) {
    await rmRetry(dir, { maxRetries: 10, retryDelay: 50 }).catch(() => {});
  }
});

async function makeTmpDir(prefix = 'gb-batch2b-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  createdTmpDirs.push(dir);
  return dir;
}

test('H-37 闭环: 较慢本机刷新不覆盖更新的 SSH 配额，且返回值与 onLiveQuotaObserved 不回放陈旧额度', async () => {
  const dir = await makeTmpDir('gb-h37-loop-');
  const mgr = new AccountsManager(dir);
  const nowSec = Math.floor(Date.now() / 1000);
  const resetIso = new Date((nowSec + 4 * 3600) * 1000).toISOString();

  const acc = await mgr.upsertAccount({
    email: 'h37-loop@example.invalid',
    refreshToken: 'rt-h37',
    accessToken: 'at-h37',
    expiresIn: 3600,
  });

  const makeQuota = (pct, observedSec) => ({
    models: [{ name: 'gemini-3.8-flash', percentage: pct, percentage_known: true, reset_time: resetIso }],
    quota_groups: [{
      group_id: 'group_gemini',
      display_name: 'Gemini',
      family: 'gemini',
      observed_at: observedSec,
      buckets: [{
        bucket_id: 'gemini-5h',
        window: '5h',
        remaining_fraction: pct / 100,
        remaining_fraction_known: true,
        reset_time: resetIso,
        observed_at: observedSec,
      }],
    }],
    last_updated: observedSec,
    is_forbidden: false,
    model_forwarding_rules: {},
    subscription_tier: 'PRO',
    source: 'live',
  });

  const emittedPcts = [];
  mgr.setOnLiveQuotaObserved((payload) => {
    const pct = payload.quota?.models?.[0]?.percentage;
    emittedPcts.push(pct);
  });

  let releaseSlowLocal;
  const localStarted = new Promise((resolve) => {
    mgr.probeLiveLanguageServer = async () => {
      resolve();
      await new Promise((r) => { releaseSlowLocal = r; });
      return {
        email: acc.email,
        tier: 'PRO',
        quota: makeQuota(20, nowSec - 20),
      };
    };
  });

  const localPromise = mgr.refreshQuota(acc.id);
  await localStarted;

  // Concurrent newer SSH observation persists 90% at nowSec
  await mgr.syncRemoteObservedQuota(acc.id, makeQuota(90, nowSec), 'PRO', { environmentId: 'ssh:box' });

  releaseSlowLocal();
  const returned = await localPromise;

  assert.equal(returned.quota?.last_updated, nowSec, '返回值必须反映磁盘上更新后的 SSH 快照');
  assert.equal(returned.quota?.quota_groups?.[0]?.buckets?.[0]?.remaining_fraction, 0.9);
  assert.equal(emittedPcts.includes(20), false, '陈旧本机快照不得再次触发 onLiveQuotaObserved');
  const persisted = await mgr.getAccount(acc.id);
  assert.equal(persisted?.quota?.quota_groups?.[0]?.buckets?.[0]?.remaining_fraction, 0.9);
});

test('H-55: SSH 远端切换身份后立即清空旧账号配额，不继承旧额度也不写入新账号账本', async (t) => {
  const dir = await makeTmpDir('gb-h55-');
  const mgr = new AccountsManager(dir);
  const ledger = new UsageLedger(join(dir, 'ledger.sqlite'));
  t.after(() => ledger.close(1000));

  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const resetIso = new Date((nowSec + 4 * 3600) * 1000).toISOString();

  const accA = await mgr.upsertAccount({
    email: 'alice@example.invalid',
    refreshToken: 'rt-a',
    accessToken: 'at-a',
    expiresIn: 3600,
  });
  const accB = await mgr.upsertAccount({
    email: 'bob@example.invalid',
    refreshToken: 'rt-b',
    accessToken: 'at-b',
    expiresIn: 3600,
  });

  const pages = new Map();
  const pageSession = {
    targetId: 'target-ssh-1',
    url: 'http://127.0.0.1:41234/',
    sourceKind: 'remote',
    remoteKey: 'ssh-host:41234',
    hostLabel: 'dev-box',
    environmentId: 'ssh:dev-box',
    lastFocusedAt: nowMs,
  };
  pages.set(pageSession.targetId, pageSession);

  const registry = new RemoteSessionRegistry(() => pages);
  registry.upsertConnectedRemoteSession(pageSession);

  const quotaA = {
    models: [{ name: 'gemini-3.8-flash', percentage: 12, percentage_known: true, reset_time: resetIso }],
    quota_groups: [{
      group_id: 'group_gemini',
      display_name: 'Gemini',
      family: 'gemini',
      observed_at: nowSec,
      buckets: [{
        bucket_id: 'gemini-5h',
        window: '5h',
        remaining_fraction: 0.12,
        remaining_fraction_known: true,
        reset_time: resetIso,
        observed_at: nowSec,
      }],
    }],
    last_updated: nowSec,
    is_forbidden: false,
    model_forwarding_rules: {},
    subscription_tier: 'PRO',
    source: 'live',
  };

  // Step 1: Account A observed with 12%
  registry.applyObservedRemoteIdentity({
    remoteKey: pageSession.remoteKey,
    live: { email: accA.email, tier: 'PRO', quota: quotaA },
    observedAtMs: nowMs,
    quotaIncluded: true,
    matchedLocalAccountId: accA.id,
  });
  const snapA = registry.getRemoteSessionsSnapshot(nowMs)[0];
  assert.equal(snapA.email, accA.email);
  assert.equal(snapA.quota?.quota_groups?.[0]?.buckets?.[0]?.remaining_fraction, 0.12);

  // Step 2: Identity changes to B without quotaIncluded
  registry.applyObservedRemoteIdentity({
    remoteKey: pageSession.remoteKey,
    live: { email: accB.email, tier: 'ULTRA', quota: null },
    observedAtMs: nowMs + 5000,
    quotaIncluded: false,
    matchedLocalAccountId: accB.id,
  });
  const snapB1 = registry.getRemoteSessionsSnapshot(nowMs + 5000)[0];
  assert.equal(snapB1.email, accB.email);
  assert.equal(snapB1.quota, null, '远端身份切换后必须清空旧账号 A 的 quota');
  assert.equal(snapB1.quotaOverview, null, '远端身份切换后必须清空旧账号 A 的 quotaOverview');

  // Step 3: B gets a subsequent probe with missing summary groups (empty quota_groups)
  const emptyProbeB = {
    models: [{ name: 'gemini-3.8-flash', percentage: 0, percentage_known: false, reset_time: '' }],
    quota_groups: [],
    last_updated: nowSec + 10,
    is_forbidden: false,
    model_forwarding_rules: {},
    subscription_tier: 'ULTRA',
    source: 'live',
    refresh_state: { complete: false },
  };
  registry.applyObservedRemoteIdentity({
    remoteKey: pageSession.remoteKey,
    live: { email: accB.email, tier: 'ULTRA', quota: emptyProbeB },
    observedAtMs: nowMs + 10_000,
    quotaIncluded: true,
    matchedLocalAccountId: accB.id,
  });
  const snapB2 = registry.getRemoteSessionsSnapshot(nowMs + 10_000)[0];
  assert.equal(snapB2.quota?.quota_groups?.length ?? 0, 0, 'B 缺分组时绝不能继承 A 的 12% 分组');

  // Step 4: Recording snapshots for B produces zero rows (never A's 12%)
  const snapsB = extractQuotaCycleSnapshots({
    accountId: accB.id,
    accountEmail: accB.email,
    subscriptionTier: 'ULTRA',
    environmentKind: 'ssh',
    environmentId: 'ssh:dev-box',
    quota: snapB2.quota,
    nowMs: nowMs + 10_000,
  });
  assert.equal(snapsB.length, 0);
  await ledger.recordQuotaCycleSnapshots(snapsB);
  const rowsB = await ledger.loadQuotaCycleSnapshots({ accountEmail: accB.email });
  assert.equal(rowsB.length, 0, 'SQLite 中 B 不得出现任何来自 A 的周期快照');
});

test('H-56 & H-66: 不同 other 独立池隔离缓存键不串池，且部分实时返回保留缺失历史核心窗口并标 incomplete', () => {
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const expiredIso = new Date((nowSec - 120) * 1000).toISOString();
  const futureWeekIso = new Date((nowSec + 5 * 86400) * 1000).toISOString();
  const future5hIso = new Date((nowSec + 4 * 3600) * 1000).toISOString();

  // H-56: Neon (24%) vs Indigo (95%) both family:'other' weekly
  const savedStandalone = {
    models: [],
    quota_groups: [
      {
        group_id: 'pool_neon',
        display_name: 'Neon',
        family: 'other',
        observed_at: nowSec - 60,
        buckets: [{ bucket_id: 'neon-weekly', window: 'weekly', remaining_fraction: 0.24, remaining_fraction_known: true, reset_time: futureWeekIso, observed_at: nowSec - 60 }],
      },
      {
        group_id: 'pool_indigo',
        display_name: 'Indigo',
        family: 'other',
        observed_at: nowSec - 60,
        buckets: [{ bucket_id: 'indigo-weekly', window: 'weekly', remaining_fraction: 0.95, remaining_fraction_known: true, reset_time: futureWeekIso, observed_at: nowSec - 60 }],
      },
    ],
    last_updated: nowSec - 60,
    is_forbidden: false,
    model_forwarding_rules: {},
    subscription_tier: 'PRO',
    source: 'live',
  };
  const liveExpiredNeon = {
    models: [],
    quota_groups: [
      {
        group_id: 'pool_neon',
        display_name: 'Neon',
        family: 'other',
        observed_at: nowSec,
        buckets: [{ bucket_id: 'neon-weekly', window: 'weekly', remaining_fraction: 0.24, remaining_fraction_known: true, reset_time: expiredIso, observed_at: nowSec }],
      },
    ],
    last_updated: nowSec,
    is_forbidden: false,
    model_forwarding_rules: {},
    subscription_tier: 'PRO',
    source: 'live',
  };
  const mergedStandalone = mergeLiveQuotaWithSaved(savedStandalone, liveExpiredNeon, nowMs);
  const neonGroup = mergedStandalone.quota_groups.find(g => g.group_id === 'pool_neon');
  assert.ok(neonGroup);
  assert.equal(neonGroup.buckets[0].remaining_fraction, 0.24, 'Neon 绝不能被 Indigo 的 95% 覆盖');
  assert.equal(neonGroup.buckets[0].bucket_id, 'neon-weekly');

  // H-66: Live only returns 5h bucket; saved weekly 0% must be carried as stale and complete=false
  const savedCore = {
    models: [{ name: 'gemini-3.8-flash', percentage: 0, percentage_known: true, reset_time: futureWeekIso }],
    quota_groups: [{
      group_id: 'group_gemini',
      display_name: 'Gemini',
      family: 'gemini',
      observed_at: nowSec - 300,
      buckets: [
        { bucket_id: 'gemini-5h', window: '5h', remaining_fraction: 0.5, remaining_fraction_known: true, reset_time: future5hIso, observed_at: nowSec - 300 },
        { bucket_id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0, remaining_fraction_known: true, reset_time: futureWeekIso, observed_at: nowSec - 300 },
      ],
    }],
    last_updated: nowSec - 300,
    is_forbidden: false,
    model_forwarding_rules: {},
    subscription_tier: 'PRO',
    source: 'live',
  };
  const partialLive = {
    models: [{ name: 'gemini-3.8-flash', percentage: 80, percentage_known: true, reset_time: future5hIso }],
    quota_groups: [{
      group_id: 'group_gemini',
      display_name: 'Gemini',
      family: 'gemini',
      observed_at: nowSec,
      buckets: [
        { bucket_id: 'gemini-5h', window: '5h', remaining_fraction: 0.8, remaining_fraction_known: true, reset_time: future5hIso, observed_at: nowSec },
      ],
    }],
    last_updated: nowSec,
    is_forbidden: false,
    model_forwarding_rules: {},
    subscription_tier: 'PRO',
    source: 'live',
    refresh_state: { complete: true },
  };
  const mergedCore = mergeLiveQuotaWithSaved(savedCore, partialLive, nowMs);
  const geminiGroup = mergedCore.quota_groups.find(g => g.family === 'gemini');
  const carriedWeekly = geminiGroup?.buckets.find(b => b.window === 'weekly');
  assert.ok(carriedWeekly, '缺失的历史周桶必须沿用保留');
  assert.equal(carriedWeekly.remaining_fraction, 0);
  assert.equal(carriedWeekly.stale, true);
  assert.equal(carriedWeekly.source, 'carried');
  assert.equal(mergedCore.refresh_state?.complete, false, '沿用缺失历史窗口时不得标为 complete:true');
});

test('H-57, H-58, H-59, H-68, H-75: SQLite 周期快照身份同秒合并、防浅回放篡改元数据、旧库 ID 迁移边界、四位小数精度与游标分页', async (t) => {
  const dir = await makeTmpDir('gb-sqlite-b2b-');
  const ledgerPath = join(dir, 'ledger.sqlite');
  const ledger = new UsageLedger(ledgerPath);
  t.after(() => ledger.close(1000));

  const baseSec = Math.floor(Date.UTC(2026, 8, 10, 10, 0, 0) / 1000);
  const resetSec = baseSec + 4 * 3600;
  const makeSnap = ({
    accountId = '',
    accountEmail = '',
    tier = 'PRO',
    envKind = 'local',
    envId = 'local',
    remainingFraction,
    observedAtSec,
    cycleResetSec = resetSec,
  }) => extractQuotaCycleSnapshots({
    accountId,
    accountEmail,
    subscriptionTier: tier,
    environmentKind: envKind,
    environmentId: envId,
    nowMs: observedAtSec * 1000,
    quota: {
      source: 'live',
      last_updated: observedAtSec,
      subscription_tier: tier,
      is_forbidden: false,
      model_forwarding_rules: {},
      models: [],
      quota_groups: [{
        group_id: 'group_gemini',
        display_name: 'Gemini',
        family: 'gemini',
        observed_at: observedAtSec,
        stale: false,
        source: 'live',
        buckets: [{
          bucket_id: 'gemini-5h',
          window: '5h',
          remaining_fraction: remainingFraction,
          remaining_fraction_known: true,
          reset_time: new Date(cycleResetSec * 1000).toISOString(),
          observed_at: observedAtSec,
          stale: false,
          source: 'live',
        }],
      }],
    },
  });

  // H-57: Same-second id-only (20%) + email-only (80%), then merged by identity-bearing observation (90%)
  await ledger.recordQuotaCycleSnapshots(makeSnap({
    accountId: 'acc_h57',
    accountEmail: '',
    remainingFraction: 0.2,
    observedAtSec: baseSec,
  }));
  await ledger.recordQuotaCycleSnapshots(makeSnap({
    accountId: '',
    accountEmail: 'h57@example.invalid',
    remainingFraction: 0.8,
    observedAtSec: baseSec,
  }));
  await ledger.recordQuotaCycleSnapshots(makeSnap({
    accountId: 'acc_h57',
    accountEmail: 'h57@example.invalid',
    remainingFraction: 0.9,
    observedAtSec: baseSec + 60,
  }));
  const h57Summary = await ledger.loadQuotaCycleSnapshots({ accountEmail: 'h57@example.invalid', poolKey: 'gemini', windowKind: '5h' });
  const h57AsOf = await ledger.loadQuotaCycleSnapshots({
    accountEmail: 'h57@example.invalid',
    poolKey: 'gemini',
    windowKind: '5h',
    maxPeakObservedAtSec: baseSec + 1,
  });
  assert.equal(h57Summary.length, 1);
  assert.equal(h57Summary[0].max_used_pct, 80);
  assert.equal(h57AsOf.length, 1);
  assert.equal(h57AsOf[0].max_used_pct, 80, 'H-57: 历史时点回看也必须保留 20% 剩余（80% 使用）峰值');

  // H-58: Same-second shallower replay (80% ULTRA SSH) after deeper (20% PRO local) returns recorded=0 and keeps PRO/local
  await ledger.recordQuotaCycleSnapshots(makeSnap({
    accountId: 'acc_h58',
    accountEmail: 'h58@example.invalid',
    tier: 'PRO',
    envKind: 'local',
    envId: 'local',
    remainingFraction: 0.2,
    observedAtSec: baseSec,
  }));
  const replayShallow = await ledger.recordQuotaCycleSnapshots(makeSnap({
    accountId: 'acc_h58',
    accountEmail: 'h58@example.invalid',
    tier: 'ULTRA',
    envKind: 'ssh',
    envId: 'ssh:remote-1',
    remainingFraction: 0.8,
    observedAtSec: baseSec,
  }));
  assert.equal(replayShallow.recorded, 0, 'H-58: 同秒更浅回放必须返回 recorded=0');
  // Add a later observation so as-of query reconstructs from observations table
  await ledger.recordQuotaCycleSnapshots(makeSnap({
    accountId: 'acc_h58',
    accountEmail: 'h58@example.invalid',
    tier: 'PRO',
    envKind: 'local',
    envId: 'local',
    remainingFraction: 0.1,
    observedAtSec: baseSec + 120,
  }));
  const h58AsOf = await ledger.loadQuotaCycleSnapshots({
    accountEmail: 'h58@example.invalid',
    poolKey: 'gemini',
    windowKind: '5h',
    maxPeakObservedAtSec: baseSec + 1,
  });
  assert.equal(h58AsOf.length, 1);
  assert.equal(h58AsOf[0].subscription_tier, 'PRO', 'H-58: 历史重建不得被浅回放篡改为 ULTRA');
  assert.equal(h58AsOf[0].environment_kind, 'local', 'H-58: 历史重建不得被浅回放篡改为 ssh');

  // H-68: 9.996% used (remaining_fraction = 0.90004) must stay 9.996% (< 10%) on historical replay
  await ledger.recordQuotaCycleSnapshots(makeSnap({
    accountId: 'acc_h68',
    accountEmail: 'h68@example.invalid',
    remainingFraction: 0.90004,
    observedAtSec: baseSec,
  }));
  await ledger.recordQuotaCycleSnapshots(makeSnap({
    accountId: 'acc_h68',
    accountEmail: 'h68@example.invalid',
    remainingFraction: 0.5,
    observedAtSec: baseSec + 60,
  }));
  const h68AsOf = await ledger.loadQuotaCycleSnapshots({
    accountEmail: 'h68@example.invalid',
    poolKey: 'gemini',
    windowKind: '5h',
    maxPeakObservedAtSec: baseSec + 1,
  });
  assert.equal(h68AsOf.length, 1);
  assert.equal(h68AsOf[0].max_used_pct, 9.996, 'H-68: 历史回放精度必须与实时四位小数一致，不四舍五入跨过 10%');
  const h68Filtered = await ledger.loadQuotaCycleSnapshots({
    accountEmail: 'h68@example.invalid',
    poolKey: 'gemini',
    windowKind: '5h',
    maxPeakObservedAtSec: baseSec + 1,
    minUsedPct: 10,
  });
  assert.equal(h68Filtered.length, 0, 'H-68: 9.996% 不得跨过 minUsedPct=10 阈值');

  // H-75: limit=1 + maxPeakObservedAtSec + minUsedPct=10 must not be evicted by a newer cycle that fails minUsedPct at cutoff
  const olderCycleReset = baseSec + 4 * 3600;
  const newerCycleStart = baseSec + 24 * 3600;
  const newerCycleReset = newerCycleStart + 4 * 3600;
  // Older cycle: 40% used before cutoff
  await ledger.recordQuotaCycleSnapshots(makeSnap({
    accountId: 'acc_h75',
    accountEmail: 'h75@example.invalid',
    remainingFraction: 0.6,
    observedAtSec: baseSec,
    cycleResetSec: olderCycleReset,
  }));
  // Newer cycle: only 2% used at cutoff, later reaches 50% used AFTER cutoff
  const cutoffSec = newerCycleStart + 60;
  await ledger.recordQuotaCycleSnapshots(makeSnap({
    accountId: 'acc_h75',
    accountEmail: 'h75@example.invalid',
    remainingFraction: 0.98,
    observedAtSec: newerCycleStart,
    cycleResetSec: newerCycleReset,
  }));
  await ledger.recordQuotaCycleSnapshots(makeSnap({
    accountId: 'acc_h75',
    accountEmail: 'h75@example.invalid',
    remainingFraction: 0.5,
    observedAtSec: cutoffSec + 300,
    cycleResetSec: newerCycleReset,
  }));
  const h75Page = await ledger.loadQuotaCycleSnapshots({
    accountEmail: 'h75@example.invalid',
    poolKey: 'gemini',
    windowKind: '5h',
    maxPeakObservedAtSec: cutoffSec,
    minUsedPct: 10,
    limit: 1,
  });
  assert.equal(h75Page.length, 1, 'H-75: 新周期在 cutoff 不满足 minUsedPct 时，limit=1 仍应翻页找到更早的达标周期');
  assert.equal(h75Page[0].max_used_pct, 40);

  // H-59: Pre-upgrade ID-only snapshot (without observations/legacy_bounds tables) folded to email preserves legacy bounds
  const dir59 = await makeTmpDir('gb-h59-');
  const path59 = join(dir59, 'ledger59.sqlite');
  const ledger59a = new UsageLedger(path59);
  for (let i = 0; i < 4; i++) {
    await ledger59a.recordQuotaCycleSnapshots(makeSnap({
      accountId: 'acc_h59',
      accountEmail: '',
      remainingFraction: 0.9 - i * 0.1,
      observedAtSec: baseSec + i * 60,
    }));
  }
  await ledger59a.close(1000);

  const dbW = new DatabaseSync(ledger59a.path);
  try {
    dbW.exec('DROP TABLE IF EXISTS quota_cycle_snapshot_observations');
    dbW.exec('DROP TABLE IF EXISTS quota_cycle_snapshot_legacy_bounds');
  } finally {
    dbW.close();
  }

  const ledger59b = new UsageLedger(path59);
  t.after(() => ledger59b.close(1000));
  // Identity-bearing new observation at t+300s folds ID-only -> email (count 4 -> 5)
  await ledger59b.recordQuotaCycleSnapshots(makeSnap({
    accountId: 'acc_h59',
    accountEmail: 'h59@example.invalid',
    remainingFraction: 0.5,
    observedAtSec: baseSec + 300,
  }));
  // Replay mid-window historical observation at t+60s: must NOT bump count from 5 to 6
  await ledger59b.recordQuotaCycleSnapshots(makeSnap({
    accountId: 'acc_h59',
    accountEmail: 'h59@example.invalid',
    remainingFraction: 0.8,
    observedAtSec: baseSec + 60,
  }));
  const h59Rows = await ledger59b.loadQuotaCycleSnapshots({ accountEmail: 'h59@example.invalid', poolKey: 'gemini', windowKind: '5h' });
  assert.equal(h59Rows.length, 1);
  assert.equal(h59Rows[0].observation_count, 5, 'H-59: 旧库 ID-only 折叠至 email 后，重放窗口内历史观测不得重复计数');
});

test('H-60, H-61, H-70, H-73: 陈旧/沿用分组不生成实时快照、严格周期正则、待确认/MAX 归一与超界时间戳防异常', () => {
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const future5hIso = new Date((nowSec + 4 * 3600) * 1000).toISOString();

  // H-60: Carried / stale group with unmarked child bucket must NOT be extracted as live cycle snapshot
  for (const flags of [{ stale: true }, { source: 'carried' }, { stale: true, source: 'carried' }]) {
    const snaps = extractQuotaCycleSnapshots({
      accountId: 'acc_h60',
      accountEmail: 'h60@example.invalid',
      subscriptionTier: '待确认',
      nowMs,
      quota: {
        source: 'live',
        last_updated: nowSec,
        subscription_tier: '待确认',
        is_forbidden: false,
        model_forwarding_rules: {},
        models: [],
        quota_groups: [{
          group_id: 'group_gemini',
          display_name: 'Gemini',
          family: 'gemini',
          observed_at: nowSec,
          ...flags,
          buckets: [{
            bucket_id: 'gemini-5h',
            window: '5h',
            remaining_fraction: 0.5,
            remaining_fraction_known: true,
            reset_time: future5hIso,
            observed_at: nowSec,
          }],
        }],
      },
    });
    assert.equal(snaps.length, 0, `H-60: ${JSON.stringify(flags)} 分组不得生成实时周期快照`);
  }

  // H-61: Strict window classification rejects 15h / 17 days / biweekly
  assert.equal(classifyWindow('15h'), 'unspecified');
  assert.equal(classifyWindow('17 days'), 'unspecified');
  assert.equal(classifyWindow('biweekly'), 'unspecified');
  assert.equal(classifyWindow('2 weeks'), 'unspecified');
  assert.equal(classifyWindow('5h'), '5h');
  assert.equal(classifyWindow('5 hours'), '5h');
  assert.equal(classifyWindow('weekly'), 'weekly');
  assert.equal(classifyWindow('7 days'), 'weekly');
  assert.equal(classifyWindow('daily'), 'daily');

  // H-70: '待确认' filtered out from SQLite snapshot tier, and MAX tier preserved in normalizeSubscriptionTier
  const validSnaps = extractQuotaCycleSnapshots({
    accountId: 'acc_h70',
    accountEmail: 'h70@example.invalid',
    subscriptionTier: '待确认',
    nowMs,
    quota: {
      source: 'live',
      last_updated: nowSec,
      subscription_tier: '待确认',
      is_forbidden: false,
      model_forwarding_rules: {},
      models: [],
      quota_groups: [{
        group_id: 'group_gemini',
        display_name: 'Gemini',
        family: 'gemini',
        observed_at: nowSec,
        stale: false,
        source: 'live',
        buckets: [{
          bucket_id: 'gemini-5h',
          window: '5h',
          remaining_fraction: 0.5,
          remaining_fraction_known: true,
          reset_time: future5hIso,
          observed_at: nowSec,
        }],
      }],
    },
  });
  assert.equal(validSnaps.length, 1);
  assert.equal(validSnaps[0].subscription_tier, '', 'H-70: 中文占位词“待确认”不得写入 SQLite subscription_tier');
  assert.equal(normalizeSubscriptionTier('g1-max-tier'), 'MAX', 'H-70: normalizeSubscriptionTier 必须保留 MAX 等级');

  // H-73: Out-of-range numeric timestamp returns null instead of throwing RangeError
  assert.equal(normalizeResetTime(1e20), null);
  assert.equal(normalizeResetTime(-1e20), null);
  assert.equal(normalizeResetTime(Number.MAX_SAFE_INTEGER), null);
});

test('H-62, H-63, H-64: 禁用独立池不参选、动态独立池支持智能切换推荐、显式 null own_reset_time 不借共享池时间', async () => {
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const future5hIso = new Date((nowSec + 4 * 3600) * 1000).toISOString();
  const expiredIso = new Date((nowSec - 10) * 1000).toISOString();

  // H-62: Disabled Argon pool with remaining fraction must yield availability:'disabled' & remaining:null and never be recommended
  const disabledArgonAcc = {
    id: 'acc_disabled_argon',
    email: 'disabled-argon@example.invalid',
    quota: {
      source: 'live',
      last_updated: nowSec,
      subscription_tier: 'PRO',
      is_forbidden: false,
      model_forwarding_rules: {},
      models: [{
        name: 'gemini-4-argon',
        display_name: 'Gemini 4 Argon',
        family: 'argon',
        is_argon: true,
        percentage: 70,
        percentage_known: true,
        disabled: true,
        reset_time: future5hIso,
      }],
      quota_groups: [{
        group_id: 'group_argon',
        display_name: 'Gemini 4 Argon',
        family: 'argon',
        disabled: true,
        observed_at: nowSec,
        buckets: [{
          bucket_id: 'argon-weekly',
          window: 'weekly',
          remaining_fraction: 0.7,
          remaining_fraction_known: true,
          disabled: true,
          reset_time: future5hIso,
          observed_at: nowSec,
        }],
      }],
    },
  };
  const argonOverview = buildAccountQuotaOverview(disabledArgonAcc, { nowMs });
  assert.equal(argonOverview.argonStatus.mode, 'disabled');
  assert.equal(argonOverview.argonStatus.availability, 'disabled');
  assert.equal(argonOverview.argonStatus.remaining, null);
  assert.equal(computeAccountRemaining(disabledArgonAcc, 'argon', { nowMs }), null);
  assert.equal(evaluateStandbyCandidate(disabledArgonAcc, 'argon', 10, { nowMs }), null);

  // H-63: Dynamic standalone pool ('Nova') participates in AccountsManager.selectBestAccount recommendation
  const novaDir = await makeTmpDir('gb-h63-');
  const novaMgr = new AccountsManager(novaDir);
  const makeNovaQuota = (pct) => ({
    source: 'live',
    last_updated: nowSec,
    subscription_tier: 'PRO',
    is_forbidden: false,
    model_forwarding_rules: {},
    models: [],
    quota_groups: [{
      group_id: 'pool_nova',
      display_name: 'Nova',
      family: 'other',
      observed_at: nowSec,
      buckets: [{
        bucket_id: 'nova-weekly',
        window: 'weekly',
        remaining_fraction: pct / 100,
        remaining_fraction_known: true,
        reset_time: future5hIso,
        observed_at: nowSec,
      }],
    }],
  });
  const novaCurrent = await novaMgr.upsertAccount({
    email: 'nova1@example.invalid',
    refreshToken: 'rt-n1',
    accessToken: 'at-n1',
    expiresIn: 3600,
  });
  novaCurrent.quota = makeNovaQuota(0);
  await novaMgr.saveAccount(novaCurrent);
  const novaStandby = await novaMgr.upsertAccount({
    email: 'nova2@example.invalid',
    refreshToken: 'rt-n2',
    accessToken: 'at-n2',
    expiresIn: 3600,
  });
  novaStandby.quota = makeNovaQuota(78);
  await novaMgr.saveAccount(novaStandby);

  const novaRec = await novaMgr.selectBestAccount(
    {
      enabled: true,
      reserve_percentage: 20,
      candidate_min_percentage: 30,
      monitored_model: 'Nova',
      strategy: 'priority',
    },
    { currentId: novaCurrent.id, currentEmail: novaCurrent.email, currentQuota: novaCurrent.quota },
  );
  assert.equal(novaRec.shouldSwitch, true, 'H-63: 动态独立池 Nova 必须能够触发候选推荐');
  assert.equal(novaRec.bestCandidate?.id, novaStandby.id);

  // H-64: Explicit own_reset_time: null must NOT inherit expired shared pool reset_time
  const accOwnNull = {
    id: 'acc_h64',
    email: 'h64@example.invalid',
    quota: {
      source: 'live',
      last_updated: nowSec,
      subscription_tier: 'PRO',
      is_forbidden: false,
      model_forwarding_rules: {},
      models: [{
        name: 'gemini-3.8-flash',
        display_name: 'Gemini 3.8 Flash',
        family: 'gemini',
        percentage: 1,
        percentage_known: true,
        own_percentage: 82,
        own_percentage_known: true,
        own_reset_time: null,
        reset_time: expiredIso,
      }],
      quota_groups: [{
        group_id: 'group_gemini',
        display_name: 'Gemini',
        family: 'gemini',
        observed_at: nowSec,
        buckets: [{
          bucket_id: 'gemini-5h',
          window: '5h',
          remaining_fraction: 0.01,
          remaining_fraction_known: true,
          reset_time: expiredIso,
          observed_at: nowSec,
        }],
      }],
    },
  };
  const h64Overview = buildAccountQuotaOverview(accOwnNull, { nowMs });
  const h64Model = h64Overview.models.find(m => m.name === 'gemini-3.8-flash');
  assert.ok(h64Model);
  assert.equal(h64Model.own_reset_time, null, 'H-64: 显式 null 的 own_reset_time 不得被共享池 reset_time 替代');
  assert.equal(h64Model.own_stale, false, 'H-64: own_reset_time 为 null 时模型自身额度不得因共享池过期而标 stale');
});

test('H-65, H-67, H-69, H-71, H-72: 空本机不压过 SSH、SSH 概览按 nowMs 重算、独立池逐项完整性校验、环境变量禁用纠偏与远端去重', async () => {
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const future5hIso = new Date((nowSec + 4 * 3600) * 1000).toISOString();

  // H-65: Empty real local QuotaData must NOT beat fresher valid SSH quota
  const savedLocal = {
    models: [{ name: 'gemini-3.8-flash', percentage: 75, percentage_known: true, reset_time: future5hIso }],
    quota_groups: [{
      group_id: 'group_gemini',
      display_name: 'Gemini',
      family: 'gemini',
      observed_at: nowSec - 300,
      buckets: [{ bucket_id: 'gemini-5h', window: '5h', remaining_fraction: 0.75, remaining_fraction_known: true, reset_time: future5hIso, observed_at: nowSec - 300 }],
    }],
    last_updated: nowSec - 300,
    is_forbidden: false,
    model_forwarding_rules: {},
    subscription_tier: 'PRO',
    source: 'live',
  };
  const emptyLocal = {
    models: [],
    quota_groups: [],
    last_updated: nowSec,
    is_forbidden: false,
    model_forwarding_rules: {},
    subscription_tier: 'PRO',
    source: 'live',
    refresh_state: { complete: false },
  };
  const sshQuota = {
    models: [{ name: 'gemini-3.8-flash', percentage: 9, percentage_known: true, reset_time: future5hIso }],
    quota_groups: [{
      group_id: 'group_gemini',
      display_name: 'Gemini',
      family: 'gemini',
      observed_at: nowSec - 100,
      buckets: [{ bucket_id: 'gemini-5h', window: '5h', remaining_fraction: 0.09, remaining_fraction_known: true, reset_time: future5hIso, observed_at: nowSec - 100 }],
    }],
    last_updated: nowSec - 100,
    is_forbidden: false,
    model_forwarding_rules: {},
    subscription_tier: 'PRO',
    source: 'live',
  };
  const fused = fuseAccountQuotaAcrossEnvironments({
    email: 'h65@example.invalid',
    savedQuota: savedLocal,
    liveLocalQuota: emptyLocal,
    remoteSessions: [{
      environmentId: 'ssh:box',
      email: 'h65@example.invalid',
      lifecycleState: 'online',
      quota: sshQuota,
      observedAtMs: (nowSec - 100) * 1000,
    }],
    nowMs,
  });
  assert.equal(fused.quotaSourceEnvironmentId, 'ssh:box', 'H-65: 空本机响应不得压过更新且有效的 SSH 配额');
  assert.equal(fused.quota?.quota_groups?.[0]?.buckets?.[0]?.remaining_fraction, 0.09);

  // H-67: EnvironmentRegistry.buildSnapshot recomputes SSH quotaOverview at nowMs
  const envReg = new EnvironmentRegistry();
  const soonResetIso = new Date((nowSec + 60) * 1000).toISOString();
  const sshQuota60s = {
    models: [{ name: 'gemini-3.8-flash', percentage: 73, percentage_known: true, reset_time: soonResetIso }],
    quota_groups: [{
      group_id: 'group_gemini',
      display_name: 'Gemini',
      family: 'gemini',
      observed_at: nowSec,
      buckets: [{ bucket_id: 'gemini-5h', window: '5h', remaining_fraction: 0.73, remaining_fraction_known: true, reset_time: soonResetIso, observed_at: nowSec }],
    }],
    last_updated: nowSec,
    is_forbidden: false,
    model_forwarding_rules: {},
    subscription_tier: 'PRO',
    source: 'live',
  };
  const staleCachedOverview = buildAccountQuotaOverview({ id: 'ssh', email: 'h67@example.invalid', quota: sshQuota60s }, { nowMs });
  assert.equal(staleCachedOverview.familyWindows.gemini.fiveHour?.stale, false);

  const laterMs = nowMs + 61_000;
  const envSnap = envReg.buildSnapshot({
    nowMs: laterMs,
    getQuotaOverview: (q, ts) => buildAccountQuotaOverview({ id: 'ssh', email: 'h67@example.invalid', quota: q }, { nowMs: ts }),
    remoteSessions: [{
      remoteKey: 'ssh-67:1',
      targetId: 't-67',
      hostLabel: 'box-67',
      environmentId: 'ssh:box-67',
      origin: 'http://127.0.0.1:41067',
      state: 'connected',
      email: 'h67@example.invalid',
      tier: 'PRO',
      quota: sshQuota60s,
      quotaOverview: staleCachedOverview,
      observedAt: nowMs,
      disconnectedAt: null,
      lastFocusedAt: nowMs,
      lastError: '',
      needsIdentityVerify: false,
      initialProbeAttempted: true,
      reconnectedAt: null,
    }],
  });
  const sshEnv = envSnap.environments.find(e => e.environmentId === 'ssh:box-67');
  assert.ok(sshEnv);
  assert.equal(sshEnv.quota?.five_hour_remaining, null, 'H-67: 窗口过期后 SSH 投影额度必须按当前 nowMs 重算为 null，而非沿用旧 73%');
  assert.equal(sshEnv.quota?.familyWindows?.gemini?.fiveHour?.stale, true, 'H-67: 窗口过期后 SSH 概览必须按当前 nowMs 现算为 stale');

  // H-69: Missing Neon standalone pool must not be masked by unrelated valid Indigo other pool
  const probeH69 = buildLiveProbeResultFromRpc(
    {
      email: 'h69@example.invalid',
      userTier: { id: 'g1-pro-tier' },
      cascadeModelConfigData: {
        clientModelConfigs: [
          { modelId: 'neon-x1', label: 'Neon X1', quotaBucketName: 'Neon', quotaInfo: {} },
          { modelId: 'indigo-x1', label: 'Indigo X1', quotaBucketName: 'Indigo', quotaInfo: { remainingFraction: 0.9, resetTime: future5hIso } },
        ],
      },
    },
    {
      groups: [{
        groupId: 'pool_indigo',
        displayName: 'Indigo',
        buckets: [{ bucketId: 'indigo-weekly', window: 'weekly', remainingFraction: 0.9, resetTime: future5hIso }],
      }],
    },
  );
  assert.equal(probeH69.quota?.refresh_state?.complete, false, 'H-69: Neon 独立池缺额度时不得因 Indigo 有效而返回 complete:true');
  assert.ok(probeH69.quota?.refresh_state?.missingFamilies?.includes('other'));

  // H-71: QuotaRefreshScheduler.scheduleExpiredQuotaCorrection respects isAutoQuotaRefreshDisabled
  let correctionTriggered = false;
  const scheduler = new QuotaRefreshScheduler({
    stateDir: await makeTmpDir('gb-h71-'),
    accountsManager: {
      getConfiguredQuotaRefreshMinutes: () => 5,
      getConfiguredQuotaStaleSeconds: () => 900,
      loadIndex: async () => ({ accounts: [] }),
      getAccount: async () => null,
      refreshQuota: async () => { correctionTriggered = true; return null; },
      probeLiveLanguageServer: async () => { correctionTriggered = true; return null; },
    },
    getRemoteSessionsSnapshot: () => [],
    hasRunningTask: () => false,
    hasLocalOAuthClientConfigured: () => false,
    resolveActiveIdentityForIpc: async () => ({ email: null, accountId: null, live: null }),
    probeOverdueRemoteSessions: async () => { correctionTriggered = true; },
    startQuotaRefreshTask: () => { correctionTriggered = true; },
    persistLiveIdeModelsIfPresent: async () => {},
    isStopping: () => false,
    isFixture: () => false,
    isAutoQuotaRefreshDisabled: () => true,
  });
  scheduler.scheduleExpiredQuotaCorrection('acc_h71', {
    models: [],
    quota_groups: [{
      group_id: 'group_gemini',
      display_name: 'Gemini',
      family: 'gemini',
      buckets: [{ bucket_id: 'g-5h', window: '5h', remaining_fraction: 0.5, remaining_fraction_known: true, reset_time: new Date((nowSec - 60) * 1000).toISOString() }],
    }],
    last_updated: nowSec - 120,
    is_forbidden: false,
    model_forwarding_rules: {},
    subscription_tier: 'PRO',
    source: 'live',
  }, nowMs);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(correctionTriggered, false, 'H-71: 禁用自动配额刷新时，过期窗口纠偏不得触发刷新');

  // H-72: probeOverdueRemoteSessions deduplicates repeated full-snapshot returns across N overdue remotes
  const remoteList = ['rk1', 'rk2', 'rk3'].map((rk, i) => ({
    remoteKey: rk,
    targetId: `t-${i}`,
    hostLabel: `host-${i}`,
    environmentId: `ssh:host-${i}`,
    origin: `http://127.0.0.1:${42000 + i}`,
    state: 'connected',
    email: `u${i}@example.invalid`,
    tier: 'PRO',
    quota: sshQuota,
    quotaOverview: null,
    observedAt: nowMs,
    disconnectedAt: null,
    lastFocusedAt: nowMs,
    lastError: '',
    needsIdentityVerify: false,
    initialProbeAttempted: true,
    reconnectedAt: null,
  }));
  const recordedEnvIds = [];
  const coordinator = new RemoteEnvCoordinator({
    controller: {
      getConnectedRemoteRpcTargets: () => [],
      getRemoteSessionsSnapshot: () => remoteList,
      getEnvironmentWindowCounts: () => new Map(),
      getLocalWindowsCount: () => 0,
      getLocalFocusedAt: () => 0,
      getFocusedEnvironmentId: () => 'local',
      // probeRemoteSessions returns ALL sessions on every call (simulating current contract)
      probeRemoteSessions: async () => remoteList,
      snapshot: () => ({}),
    },
    accountsManager: {
      loadIndex: async () => ({ accounts: [] }),
      getAccountQuotaOverview: (a, opts) => buildAccountQuotaOverview(a, opts),
      getConfiguredQuotaRefreshMinutes: () => 5,
      getConfiguredQuotaStaleSeconds: () => 900,
      syncRemoteObservedQuota: async () => {},
    },
    usageManager: {
      getRemoteSyncRevision: () => 0,
      setOnlineRemoteEnvironments: () => {},
      recordQuotaCycleObservation: async (obs) => {
        recordedEnvIds.push(obs.environmentId);
      },
    },
    environmentRegistry: new EnvironmentRegistry(),
    remoteSyncCoordinator: {
      getRevision: () => 0,
      getLastReceipts: () => [],
    },
    isStopping: () => false,
    isFixture: () => false,
    isAutoQuotaRefreshEnabled: () => true,
    matchCachedAccountId: () => null,
    refreshCachedAccountIds: () => {},
    onStatus: () => {},
  });
  await coordinator.probeOverdueRemoteSessions(['rk1', 'rk2', 'rk3']);
  assert.equal(recordedEnvIds.length, 3, 'H-72: 3 个逾期远端探测只应产生 3 次快照观测而非 O(N²)=9 次');
  assert.deepEqual([...recordedEnvIds].sort(), ['ssh:host-0', 'ssh:host-1', 'ssh:host-2']);
});

test('H-37, H-38, H-39, H-43: 配额防倒退、SSH 失败不伪报最新、批量刷新单账号隔离与单次探测单次回调', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gb-b2a-quota-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const stateDir = join(root, 'state');
  const mgr = new AccountsManager(stateDir);
  const nowSec = Math.floor(Date.now() / 1000);
  const acc1 = await mgr.upsertAccount({ id: 'acc-q1', email: 'q1@example.invalid', name: 'Q1', refreshToken: 'r1', accessToken: 'a1' });
  const acc2 = await mgr.upsertAccount({ id: 'acc-q2', email: 'q2@example.invalid', name: 'Q2', refreshToken: 'r2', accessToken: 'a2' });
  await mgr.setCurrentAccount(acc1.id);

  // H-37: 先写入较新 SSH 配额 (nowSec, 90%)，再落盘较旧本机刷新 (nowSec - 20, 20%)，磁盘必须保留 90%
  const newerQuota = {
    models: [{ name: 'gemini-3.8-flash', percentage: 90, percentage_known: true, reset_time: new Date((nowSec + 3600) * 1000).toISOString() }],
    quota_groups: [],
    last_updated: nowSec,
    is_forbidden: false,
    subscription_tier: 'PRO',
    model_forwarding_rules: {},
    source: 'live',
  };
  await mgr.syncRemoteObservedQuota(acc1.id, newerQuota, 'PRO');
  const olderLocalAcc = await mgr.getAccount(acc1.id);
  olderLocalAcc.quota = {
    ...newerQuota,
    models: [{ name: 'gemini-3.8-flash', percentage: 20, percentage_known: true, reset_time: new Date((nowSec + 3600) * 1000).toISOString() }],
    last_updated: nowSec - 20,
  };
  await mgr.saveAccount(olderLocalAcc, { expectedRefreshToken: acc1.token.refresh_token, isRefreshUpdate: true });
  const afterStaleWrite = await mgr.getAccount(acc1.id, { bypassCache: true });
  assert.equal(afterStaleWrite?.quota?.models[0]?.percentage, 90, 'H-37: 旧本机配额不得覆盖更新的 SSH 配额');
  assert.equal(afterStaleWrite?.quota?.last_updated, nowSec);

  // H-38: 远程探测与持久化均失败时，refreshStandbyAccountViaRemoteSsh 不得伪报 partial=false 最新成功
  const standby = await mgr.getAccount(acc2.id);
  const remoteRes = await refreshStandbyAccountViaRemoteSsh({
    targetAcc: standby,
    targetIsLocalActive: false,
    hasLocalOAuthClient: false,
    nowMs: nowSec * 1000,
    getRemoteSessionsSnapshot: () => [{
      remoteKey: 'rk',
      environmentId: 'env-1',
      hostLabel: 'host',
      origin: 'http://127.0.0.1:1',
      targetId: 't1',
      state: 'connected',
      probing: false,
      email: acc2.email,
      name: 'Q2',
      tier: 'PRO',
      accountType: 'individual',
      quota: newerQuota,
      quotaOverview: null,
      observedAt: (nowSec - 60) * 1000,
      disconnectedAt: null,
      lastFocusedAt: nowSec * 1000,
      matchedLocalAccountId: acc2.id,
      lastError: '',
      needsIdentityVerify: false,
    }],
    probeRemoteByEnvironmentId: async () => { throw new Error('ssh timeout'); },
    syncRemoteObservedQuota: async () => { throw new Error('disk EIO'); },
    getAccount: id => mgr.getAccount(id),
    toRemoteCandidates: () => [],
    getAccountQuotaOverview: () => ({ fiveHourRemaining: 90, weeklyRemaining: null, subscriptionTier: 'PRO', models: [], quotaGroups: [], projectedQuotaGroups: [], staleGroups: [], lastUpdated: nowSec, refreshState: { complete: true } }),
    projectAccount: a => a,
    buildEnvironmentSnapshot: () => ({ remoteSessions: [], environments: [], environmentsRevision: 1, remoteSyncRevision: 1, focusedEnvironmentId: null }),
    publishSnapshot: () => {},
  });
  assert.equal(remoteRes, null, 'H-38: 远程探测与同步均失败时应返回 null 交由上层错误处理，绝不伪报最新成功');

  // H-43: refreshAllQuotas 对 1 在线 + 1 备用账号仅执行 1 次实时探测与 1 次观测回调
  let probeCount = 0;
  let observeCount = 0;
  mgr.setOnLiveQuotaObserved(() => { observeCount += 1; });
  mgr.probeLiveLanguageServer = async (_fetch, opts) => {
    probeCount += 1;
    const status = {
      email: acc1.email,
      name: 'Q1',
      tier: 'PRO',
      quota: {
        ...newerQuota,
        last_updated: nowSec + 10,
      },
    };
    if (!opts?.skipObserveEmit) observeCount += 1;
    return status;
  };
  const allRes = await mgr.refreshAllQuotas(globalThis.fetch);
  assert.equal(allRes.accounts.length, 1);
  assert.equal(allRes.skippedStandby, 1);
  assert.equal(probeCount, 1, 'H-43: 全量刷新对同一在线账号只应执行 1 次实时探测');
  assert.equal(observeCount, 1, 'H-43: 全量刷新只应触发 1 次观测回调');

  // H-39: 单个账号 getAccount 失败进入 failures，不让其他 worker 成为脱离管控的后台孤儿
  const origGet = mgr.getAccount.bind(mgr);
  mgr.getAccount = async (id, opts) => {
    if (id === acc2.id) throw new Error('read fault on acc2');
    return origGet(id, opts);
  };
  const resWithFault = await mgr.refreshAllQuotas(globalThis.fetch);
  assert.equal(resWithFault.accounts.length, 1);
  assert.equal(resWithFault.failures.length, 1);
  assert.equal(resWithFault.failures[0].id, acc2.id);
});

test('3-01: probeLiveLanguageServer 在 identityOnly=true 时跳过配额 RPC，仅手动模式零配额轮询', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-301-'));
  try {
    const manager = new AccountsManager(dir);
    await manager.init();
    const calls = [];
    manager.probeLiveOnceOverride = async (_target, _fetchImpl, options) => {
      calls.push({ forceRefresh: Boolean(options.forceRefresh), identityOnly: Boolean(options.identityOnly) });
      return {
        email: 'user@example.invalid',
        name: 'User',
        tier: 'PRO',
        models: [],
        groups: [],
        quota: null,
        observedAt: Date.now(),
      };
    };

    const res1 = await manager.probeLiveLanguageServer(globalThis.fetch, { identityOnly: true });
    assert.equal(res1?.email, 'user@example.invalid');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].identityOnly, true);
    assert.equal(calls[0].forceRefresh, false);

    // 模拟 30s 缓存过期后再次身份探测：仍为 identityOnly
    manager.identityProbeCache = null;
    await manager.probeLiveLanguageServer(globalThis.fetch, { identityOnly: true });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].identityOnly, true);

    // 手动强刷：identityOnly=false 且 forceRefresh=true
    await manager.probeLiveLanguageServer(globalThis.fetch, { forceRefresh: true });
    assert.equal(calls.length, 3);
    assert.equal(calls[2].identityOnly, false);
    assert.equal(calls[2].forceRefresh, true);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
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
  const { ledger } = await createTestLedger(t, { prefix: 'gb-p101-' });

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

test('buildLiveProbeResultFromRpc: empty model list emits single NO_MODEL_RECORDS prefix without duplication', () => {
  const result = buildLiveProbeResultFromRpc(
    {
      email: 'empty-models@example.invalid',
      userTier: { id: 'g1-pro-tier' },
      cascadeModelConfigData: { clientModelConfigs: [] },
    },
    null,
  );
  assert.ok(result?.quota);
  const warnings = result.quota.quota_warnings ?? [];
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].startsWith('NO_MODEL_RECORDS: '), `expected single prefix, got: ${warnings[0]}`);
  assert.ok(!warnings[0].startsWith('NO_MODEL_RECORDS:NO_MODEL_RECORDS:'), `duplicated prefix: ${warnings[0]}`);
});
