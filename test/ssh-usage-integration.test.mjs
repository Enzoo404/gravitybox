import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { UsageStatsManager } from '../dist/usage.js';
import { UsageLedger } from '../dist/usage-ledger.js';
import { projectUsagePeriodSummary } from '../dist/ipc-projections.js';
import {
  RemoteUsageSyncCoordinator,
  buildRemoteEnvironmentId,
  buildRemoteEventKey,
  buildRemoteTrajectorySourceId,
  syncRemoteSessionUsage,
} from '../dist/remote-usage-sync.js';
import { matchMainLogRemotePort } from '../dist/ssh-context.js';
import { isAnySupportedBundleHash, listAllSupportedBundleVersions, SUPPORTED_BUNDLES } from '../dist/bundle.js';
import { linkGenerationsToConversationSteps } from '../dist/upstream/generation-step-linker.js';
import { createSandbox } from './helpers/sandbox.mjs';

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

async function createIsolatedWorkspace(t, prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const geminiDir = join(root, 'gemini');
  const stateDir = join(root, 'state');
  await mkdir(geminiDir, { recursive: true, mode: 0o700 });
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  t.after(async () => {
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });
  return { root, geminiDir, stateDir };
}

function makeLocalEvent({
  id,
  ts,
  model = 'claude-sonnet-4-5',
  input = 600,
  output = 300,
  cached = 100,
  accountId = 'acc-a',
  accountEmail = 'local-a@example.invalid',
  confidence = 'observed',
}) {
  const total = input + output + cached;
  return {
    event_key: sha256(`local:${id}`),
    source_id: sha256(`local-source:${id}`),
    source_observed_at: ts,
    model,
    input_tokens: input,
    output_tokens: output,
    cached_tokens: cached,
    total_tokens: total,
    timestamp_seconds: ts,
    account_id: accountId,
    account_email: accountEmail,
    account_confidence: confidence,
    account_type: 'consumer',
  };
}

function makeRemoteRpcTarget({
  remoteKey,
  hostLabel,
  email,
  matchedLocalAccountId = null,
  trajectories,
}) {
  const envId = buildRemoteEnvironmentId(hostLabel);
  return {
    remoteKey,
    hostLabel,
    environmentId: envId,
    origin: 'https://127.0.0.1:44901',
    email,
    name: hostLabel,
    accountType: 'consumer',
    matchedLocalAccountId,
    state: 'connected',
    rpcClient: {
      async getAllCascadeTrajectories() {
        return {
          ok: true,
          data: trajectories.map(tr => ({
            cascadeId: tr.cascadeId,
            trajectoryId: tr.trajectoryId,
            stepCount: tr.stepCount,
            lastModifiedTime: tr.lastModifiedTime,
          })),
        };
      },
      async getGeneratorMetadata(cascadeId) {
        const found = trajectories.find(tr => tr.cascadeId === cascadeId);
        return { ok: true, data: found ? found.generators : [] };
      },
      async getTrajectorySteps(cascadeId) {
        const found = trajectories.find(tr => tr.cascadeId === cascadeId);
        return { ok: true, data: found ? found.steps : [] };
      },
    },
  };
}

function createWiredCoordinator({ stateDir, usageManager, getTargets, resolveMatchedLocalAccountId }) {
  return new RemoteUsageSyncCoordinator({
    stateDir,
    getTargets,
    ledger: {
      receipts: () => usageManager.getSyncReceipts(),
      save: (events, options) =>
        usageManager.ingestRemoteUsageBatch(events, options?.receipts ?? [], {
          billingPrices: options?.billingPrices,
        }),
    },
    resolveMatchedLocalAccountId,
    getBillingPrices: () => usageManager.getBillingPricingTable(),
  });
}

test('M2-E2E-1: 本地账号A + 远端SSH账号B混账并账、默认加总占比、离线主机提示与IPC投影', async t => {
  const { geminiDir, stateDir } = await createIsolatedWorkspace(t, 'gb-m2-e2e-1-');
  const nowSec = Math.floor(Date.now() / 1000) - 60;
  const ledger = new UsageLedger(stateDir);
  await ledger.save([
    makeLocalEvent({ id: 'a1', ts: nowSec - 120, input: 3000, output: 1000, cached: 0 }),
    makeLocalEvent({ id: 'a2', ts: nowSec - 60, input: 1500, output: 500, cached: 0 }),
  ]);

  const usageManager = new UsageStatsManager({ geminiDir, stateDir });
  usageManager.setKnownAccounts([
    { id: 'acc-a', email: 'local-a@example.invalid', name: 'Local A' },
  ]);

  const sshEnvId = buildRemoteEnvironmentId('demo-ssh-host');
  let onlineTargets = [
    makeRemoteRpcTarget({
      remoteKey: 'rk-demo-1',
      hostLabel: 'demo-ssh-host',
      email: 'remote-b@example.invalid',
      trajectories: [
        {
          cascadeId: 'casc-1',
          trajectoryId: 'traj-demo-host-1',
          stepCount: 2,
          lastModifiedTime: new Date((nowSec - 30) * 1000).toISOString(),
          generators: [
            {
              stepIndices: [1],
              executionId: 'exec-r1',
              model: 'gemini-2.5-pro',
              usage: { inputTokens: '2500', outputTokens: '1000', cacheReadTokens: '500' },
            },
          ],
          steps: [
            {
              idx: 1,
              type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
              status: 'CORTEX_STEP_STATUS_DONE',
              metadata: {
                createdAt: new Date((nowSec - 30) * 1000).toISOString(),
                executionId: 'exec-r1',
              },
            },
          ],
        },
      ],
    }),
  ];

  const coordinator = createWiredCoordinator({
    stateDir,
    usageManager,
    getTargets: () => onlineTargets,
  });

  const round = await coordinator.syncNow({ nowMs: nowSec * 1000 });
  assert.equal(round.ok, true);
  assert.equal(round.eventsSaved, 1);
  assert.equal(round.receiptsUpdated, 1);
  assert.equal(usageManager.getRemoteSyncRevision(), 1);

  const receipts = await usageManager.getSyncReceipts();
  const expectedSourceId = buildRemoteTrajectorySourceId('traj-demo-host-1');
  assert.equal(receipts[expectedSourceId]?.environment_id, sshEnvId);

  usageManager.setOnlineRemoteEnvironments([
    { id: sshEnvId, kind: 'ssh', host_label: 'demo-ssh-host', online: true },
  ]);

  const summary = await usageManager.getUsageSummary(false, 'all', 'all');
  assert.equal(summary.all_time.totals.total_tokens, 10000);
  assert.equal(summary.all_time.totals.request_count, 3);
  assert.equal(summary.remote_sync_revision, 1);
  assert.equal(summary.selected_environment_id, 'all');
  assert.equal(summary.environment_breakdown?.local_tokens, 6000);
  assert.equal(summary.environment_breakdown?.ssh_tokens, 4000);
  assert.equal(summary.environment_breakdown?.local_share_pct, 60);
  assert.equal(summary.environment_breakdown?.ssh_share_pct, 40);
  assert.equal(summary.environment_breakdown?.has_ssh_data, true);
  assert.deepEqual(summary.environment_breakdown?.offline_ssh_hosts, []);

  const sshOpt = summary.available_environments?.find(e => e.id === sshEnvId);
  assert.ok(sshOpt);
  assert.equal(sshOpt.online, true);
  assert.equal(sshOpt.total_tokens, 4000);
  assert.ok((sshOpt.last_synced_at ?? 0) > 0);

  const ipcAll = projectUsagePeriodSummary(summary, 'all', { includeAllPeriods: true });
  assert.equal(ipcAll.remoteSyncRevision, 1);
  assert.equal(ipcAll.remote_sync_revision, 1);
  assert.equal(ipcAll.selectedEnvironmentId, 'all');
  assert.equal(ipcAll.selected_environment_id, 'all');
  assert.deepEqual(ipcAll.offlineSshHosts, []);
  assert.deepEqual(ipcAll.summary.offline_ssh_hosts, []);
  assert.ok(ipcAll.periods);

  // 远端下线：无需 forceRefresh，TTL 缓存应立即失效并露出离线提示
  onlineTargets = [];
  usageManager.setOnlineRemoteEnvironments([]);
  const offlineSummary = await usageManager.getUsageSummary(false, 'all', 'all');
  assert.deepEqual(offlineSummary.environment_breakdown?.offline_ssh_hosts, ['demo-ssh-host']);
  assert.equal(offlineSummary.available_environments?.find(e => e.id === sshEnvId)?.online, false);

  const ipcOffline = projectUsagePeriodSummary(offlineSummary, 'today', { includeAllPeriods: true });
  assert.deepEqual(ipcOffline.offlineSshHosts, ['demo-ssh-host']);
  assert.deepEqual(ipcOffline.summary.offlineSshHosts, ['demo-ssh-host']);
});

test('M2-E2E-2: 小账本与大账本双路径正交 environmentId × accountId 筛选、缓存隔离与 IPC periods 约束', async t => {
  const { geminiDir, stateDir } = await createIsolatedWorkspace(t, 'gb-m2-e2e-2-');
  const nowSec = Math.floor(Date.now() / 1000) - 120;
  const ledger = new UsageLedger(stateDir);
  await ledger.save([
    makeLocalEvent({ id: 'la', ts: nowSec - 10, input: 700, output: 200, cached: 100, accountId: 'acc-a', accountEmail: 'local-a@example.invalid' }),
    makeLocalEvent({ id: 'lb', ts: nowSec - 5, input: 300, output: 150, cached: 50, accountId: 'acc-b', accountEmail: 'remote-b@example.invalid' }),
  ]);

  const ssh1Id = buildRemoteEnvironmentId('demo-ssh-host');
  const ssh2Id = buildRemoteEnvironmentId('demo-ssh-host-b');
  const usageManager = new UsageStatsManager({ geminiDir, stateDir });
  usageManager.setKnownAccounts([
    { id: 'acc-a', email: 'local-a@example.invalid' },
    { id: 'acc-b', email: 'remote-b@example.invalid' },
  ]);

  const coordinator = createWiredCoordinator({
    stateDir,
    usageManager,
    resolveMatchedLocalAccountId: email =>
      email === 'local-a@example.invalid' ? 'acc-a' : email === 'remote-b@example.invalid' ? 'acc-b' : null,
    getTargets: () => [
      makeRemoteRpcTarget({
        remoteKey: 'rk-h1',
        hostLabel: 'demo-ssh-host',
        email: 'remote-b@example.invalid',
        matchedLocalAccountId: 'acc-b',
        trajectories: [
          {
            cascadeId: 'c-h1',
            trajectoryId: 'traj-h1',
            stepCount: 1,
            lastModifiedTime: new Date(nowSec * 1000).toISOString(),
            generators: [
              { stepIndices: [0], executionId: 'e-h1', model: 'claude-sonnet-4-5', usage: { inputTokens: '1500', outputTokens: '500', cacheReadTokens: '0' } },
            ],
            steps: [
              { idx: 0, metadata: { createdAt: new Date(nowSec * 1000).toISOString(), executionId: 'e-h1' } },
            ],
          },
        ],
      }),
      makeRemoteRpcTarget({
        remoteKey: 'rk-h2',
        hostLabel: 'demo-ssh-host-b',
        email: 'local-a@example.invalid',
        matchedLocalAccountId: 'acc-a',
        trajectories: [
          {
            cascadeId: 'c-h2',
            trajectoryId: 'traj-h2',
            stepCount: 1,
            lastModifiedTime: new Date(nowSec * 1000).toISOString(),
            generators: [
              { stepIndices: [0], executionId: 'e-h2', model: 'gemini-2.5-pro', usage: { inputTokens: '200', outputTokens: '100', cacheReadTokens: '0' } },
            ],
            steps: [
              { idx: 0, metadata: { createdAt: new Date(nowSec * 1000).toISOString(), executionId: 'e-h2' } },
            ],
          },
        ],
      }),
    ],
  });

  await coordinator.syncNow({ nowMs: nowSec * 1000 });
  usageManager.setOnlineRemoteEnvironments([
    { id: ssh1Id, kind: 'ssh', host_label: 'demo-ssh-host', online: true },
    { id: ssh2Id, kind: 'ssh', host_label: 'demo-ssh-host-b', online: true },
  ]);

  // 先查询 ssh1 筛选，验证缓存不会串给后续 all / local
  const sSsh1 = await usageManager.getUsageSummary(false, 'all', ssh1Id);
  assert.equal(sSsh1.all_time.totals.total_tokens, 2000);
  assert.equal(sSsh1.selected_environment_id, ssh1Id);

  const sAll = await usageManager.getUsageSummary(false, 'all', 'all');
  const sLocal = await usageManager.getUsageSummary(false, 'all', 'local');
  const sAccBAll = await usageManager.getUsageSummary(false, 'acc-b', 'all');
  const sAccBLocal = await usageManager.getUsageSummary(false, 'acc-b', 'local');
  const sAccBSsh1 = await usageManager.getUsageSummary(false, 'acc-b', ssh1Id);
  const sAccASsh1 = await usageManager.getUsageSummary(false, 'acc-a', ssh1Id);

  assert.equal(sAll.all_time.totals.total_tokens, 3800);
  assert.equal(sLocal.all_time.totals.total_tokens, 1500);
  assert.equal(sAccBAll.all_time.totals.total_tokens, 2500);
  assert.equal(sAccBLocal.all_time.totals.total_tokens, 500);
  assert.equal(sAccBSsh1.all_time.totals.total_tokens, 2000);
  assert.equal(sAccASsh1.all_time.totals.total_tokens, 0);

  // 非 all+all 筛选时 IPC 投影不附带 periods
  const ipcFiltered = projectUsagePeriodSummary(sAccBSsh1, 'all', { includeAllPeriods: true });
  assert.equal(ipcFiltered.selectedEnvironmentId, ssh1Id);
  assert.equal(ipcFiltered.selectedAccountId, 'acc-b');
  assert.equal('periods' in ipcFiltered, false);

  // 切换至大账本路径（> 50,000 行）并验证双路径对齐
  const { geminiDir: lgGemini, stateDir: lgState } = await createIsolatedWorkspace(t, 'gb-m2-e2e-2-lg-');
  const lgLedger = new UsageLedger(lgState);
  await lgLedger.save([
    makeLocalEvent({ id: 'lg-init', ts: nowSec - 20, input: 700, output: 200, cached: 100, accountId: 'acc-a', accountEmail: 'local-a@example.invalid' }),
  ]);
  const dbPath = lgLedger.path;
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('BEGIN IMMEDIATE');
    const insEvt = db.prepare(`INSERT INTO events(
      event_key,timestamp,source_id,source_observed_at,account_id,account_email,account_email_lower,account_confidence,
      model,input_tokens,output_tokens,cached_tokens,total_tokens,observed_at,is_synthetic,is_superseded
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,0)`);
    const insRev = db.prepare('INSERT INTO event_revisions(event_key,timestamp,payload) VALUES(?,?,?)');
    for (let i = 0; i < 50_005; i++) {
      const ek = sha256(`lg-bulk:${i}`);
      const acc = i % 2 === 0 ? 'acc-a' : 'acc-b';
      const email = acc === 'acc-a' ? 'local-a@example.invalid' : 'remote-b@example.invalid';
      const srcId = sha256(`lg-bulk-src:${i}`);
      const payload = JSON.stringify({
        event_key: ek,
        source_id: srcId,
        source_observed_at: nowSec - 1000,
        model: 'claude-sonnet-4-5',
        input_tokens: 1,
        output_tokens: 0,
        cached_tokens: 0,
        total_tokens: 1,
        timestamp_seconds: nowSec - 1000,
        account_id: acc,
        account_email: email,
        account_confidence: 'observed',
      });
      insEvt.run(ek, nowSec - 1000, srcId, nowSec - 1000, acc, email, email.toLowerCase(), 'observed', 'claude-sonnet-4-5', 1, 0, 0, 1, nowSec - 1000);
      insRev.run(ek, nowSec - 1000, payload);
    }
    db.exec('COMMIT');
  } finally {
    db.close();
  }

  const lgManager = new UsageStatsManager({ geminiDir: lgGemini, stateDir: lgState });
  lgManager.setKnownAccounts([
    { id: 'acc-a', email: 'local-a@example.invalid' },
    { id: 'acc-b', email: 'remote-b@example.invalid' },
  ]);
  const lgCoordinator = createWiredCoordinator({
    stateDir: lgState,
    usageManager: lgManager,
    resolveMatchedLocalAccountId: email => (email === 'remote-b@example.invalid' ? 'acc-b' : null),
    getTargets: () => [
      makeRemoteRpcTarget({
        remoteKey: 'rk-lg',
        hostLabel: 'demo-ssh-host',
        email: 'remote-b@example.invalid',
        matchedLocalAccountId: 'acc-b',
        trajectories: [
          {
            cascadeId: 'c-lg',
            trajectoryId: 'traj-lg-1',
            stepCount: 1,
            lastModifiedTime: new Date(nowSec * 1000).toISOString(),
            generators: [
              { stepIndices: [0], executionId: 'e-lg', model: 'claude-sonnet-4-5', usage: { inputTokens: '1500', outputTokens: '500', cacheReadTokens: '0' } },
            ],
            steps: [
              { idx: 0, metadata: { createdAt: new Date(nowSec * 1000).toISOString(), executionId: 'e-lg' } },
            ],
          },
        ],
      }),
    ],
  });
  await lgCoordinator.syncNow({ nowMs: nowSec * 1000 });
  lgManager.setOnlineRemoteEnvironments([
    { id: ssh1Id, kind: 'ssh', host_label: 'demo-ssh-host', online: true },
  ]);

  const lgSsh = await lgManager.getUsageSummary(false, 'acc-b', ssh1Id);
  const lgLocalA = await lgManager.getUsageSummary(false, 'acc-a', 'local');
  const lgAll = await lgManager.getUsageSummary(false, 'all', 'all');
  assert.equal(lgSsh.all_time.totals.total_tokens, 2000);
  assert.equal(lgSsh.all_time.totals.request_count, 1);
  assert.equal(lgLocalA.all_time.totals.total_tokens, 1000 + 25003);
  assert.equal(lgAll.all_time.totals.total_tokens, 50005 + 1000 + 2000);

  await assert.rejects(
    lgManager.getUsageEvents('all', '', 0, 50, lgSsh.snapshot_id, false, false, 'acc-b', 'local'),
    /不匹配|mismatch/i
  );
});

test('M2-E2E-3: usage_events 小账本与大账本脱敏字段与环境/置信度字段对齐', async t => {
  const { geminiDir, stateDir } = await createIsolatedWorkspace(t, 'gb-m2-e2e-3-');
  const nowSec = Math.floor(Date.now() / 1000) - 90;
  const ledger = new UsageLedger(stateDir);
  await ledger.save([
    {
      ...makeLocalEvent({ id: 'loc-1', ts: nowSec - 20, input: 100, output: 50, cached: 0 }),
      db_file: 'conv-local.db',
    },
  ]);

  const sshEnvId = buildRemoteEnvironmentId('demo-ssh-host');
  const usageManager = new UsageStatsManager({ geminiDir, stateDir });
  usageManager.setKnownAccounts([{ id: 'acc-a', email: 'local-a@example.invalid' }]);
  const coordinator = createWiredCoordinator({
    stateDir,
    usageManager,
    getTargets: () => [
      makeRemoteRpcTarget({
        remoteKey: 'rk-ev',
        hostLabel: 'demo-ssh-host',
        email: 'remote-b@example.invalid',
        trajectories: [
          {
            cascadeId: 'c-ev',
            trajectoryId: 'traj-ev-secret',
            stepCount: 1,
            lastModifiedTime: new Date(nowSec * 1000).toISOString(),
            generators: [
              { stepIndices: [0], executionId: 'exec-ev-secret', model: 'claude-sonnet-4-5', usage: { inputTokens: '400', outputTokens: '100', cacheReadTokens: '0' } },
            ],
            steps: [
              { idx: 0, metadata: { createdAt: new Date(nowSec * 1000).toISOString(), executionId: 'exec-ev-secret' } },
            ],
          },
        ],
      }),
    ],
  });
  await coordinator.syncNow({ nowMs: nowSec * 1000 });
  usageManager.setOnlineRemoteEnvironments([
    { id: sshEnvId, kind: 'ssh', host_label: 'demo-ssh-host', online: true },
  ]);

  const pageAll = await usageManager.getUsageEvents('all', '', 0, 50);
  assert.equal(pageAll.total, 2);
  for (const row of pageAll.rows) {
    for (const forbidden of ['event_key', 'source_id', 'legacy_event_key', 'db_file', 'trajectory_id', 'execution']) {
      assert.equal(Object.hasOwn(row, forbidden), false, `禁止泄漏字段 ${forbidden}`);
    }
  }
  const sshRow = pageAll.rows.find(r => r.environment_kind === 'ssh');
  const localRow = pageAll.rows.find(r => r.environment_kind === 'local');
  assert.ok(sshRow);
  assert.ok(localRow);
  assert.equal(sshRow.environment_id, sshEnvId);
  assert.equal(sshRow.environment_label, 'demo-ssh-host');
  assert.equal(sshRow.account_email, 'remote-b@example.invalid');
  assert.equal(sshRow.account_confidence, 'observed');
  assert.equal(localRow.environment_id, 'local');
  assert.equal(localRow.environment_label, '');
  assert.equal(localRow.account_confidence, 'observed');

  const pageSshOnly = await usageManager.getUsageEvents('all', '', 0, 50, undefined, false, false, undefined, sshEnvId);
  assert.equal(pageSshOnly.total, 1);
  assert.equal(pageSshOnly.rows[0].environment_id, sshEnvId);

  const pageLocalAccA = await usageManager.getUsageEvents('all', '', 0, 50, undefined, false, false, 'acc-a', 'local');
  assert.equal(pageLocalAccA.total, 1);
  assert.equal(pageLocalAccA.rows[0].environment_kind, 'local');
});

test('M2-E2E-4: 混合账本 usage-revalue preview/apply/restore 与 save 互斥', async t => {
  const { geminiDir, stateDir } = await createIsolatedWorkspace(t, 'gb-m2-e2e-4-');
  const nowSec = Math.floor(Date.now() / 1000) - 100;
  const usageManager = new UsageStatsManager({ geminiDir, stateDir });
  await usageManager.savePricingTable({
    'claude-sonnet-4-5': { model: 'Claude Sonnet 4.5', input: 3, output: 15, cached: 0.3, cacheWrite: 3.75 },
    'gemini-2.5-pro': { model: 'Gemini 2.5 Pro', input: 1.25, output: 10, cached: 0.125 },
  });

  const ledger = new UsageLedger(stateDir);
  await ledger.save([
    makeLocalEvent({ id: 'rev-local', ts: nowSec - 10, model: 'claude-sonnet-4-5', input: 1_000_000, output: 0, cached: 0 }),
  ], { billingPrices: await usageManager.getBillingPricingTable() });

  const coordinator = createWiredCoordinator({
    stateDir,
    usageManager,
    getTargets: () => [
      makeRemoteRpcTarget({
        remoteKey: 'rk-rev',
        hostLabel: 'demo-ssh-host',
        email: 'remote-b@example.invalid',
        trajectories: [
          {
            cascadeId: 'c-rev',
            trajectoryId: 'traj-rev-1',
            stepCount: 1,
            lastModifiedTime: new Date(nowSec * 1000).toISOString(),
            generators: [
              { stepIndices: [0], executionId: 'e-rev', model: 'gemini-2.5-pro', usage: { inputTokens: '1000000', outputTokens: '0', cacheReadTokens: '0' } },
            ],
            steps: [
              { idx: 0, metadata: { createdAt: new Date(nowSec * 1000).toISOString(), executionId: 'e-rev' } },
            ],
          },
        ],
      }),
    ],
  });
  await coordinator.syncNow({ nowMs: nowSec * 1000 });
  const sshEnvId = buildRemoteEnvironmentId('demo-ssh-host');
  usageManager.setOnlineRemoteEnvironments([
    { id: sshEnvId, kind: 'ssh', host_label: 'demo-ssh-host', online: true },
  ]);

  const beforeSummary = await usageManager.getUsageSummary(true, 'all', 'all');
  // 1M claude-sonnet-4-5 ($3) + 1M gemini-2.5-pro ($1.25) = $4.25
  assert.ok(Math.abs(beforeSummary.all_time.estimated_usd - 4.25) < 1e-6);
  assert.ok(Math.abs((beforeSummary.environment_breakdown?.local_usd ?? 0) - 3) < 1e-6);
  assert.ok(Math.abs((beforeSummary.environment_breakdown?.ssh_usd ?? 0) - 1.25) < 1e-6);

  // 修改价格表并执行混合账本 preview -> apply -> restore 全流程
  await usageManager.savePricingTable({
    'claude-sonnet-4-5': { model: 'Claude Sonnet 4.5', input: 6, output: 30, cached: 0.6, cacheWrite: 7.5 },
    'gemini-2.5-pro': { model: 'Gemini 2.5 Pro', input: 2.5, output: 20, cached: 0.25 },
  });
  const preview = await usageManager.previewRevalueHistory('force_all');
  assert.ok(Math.abs(preview.before - 4.25) < 1e-6);
  assert.ok(Math.abs(preview.after - 8.5) < 1e-6);

  const applied = await usageManager.revalueHistory(true, { mode: 'force_all', previewId: preview.previewId });
  assert.ok(Math.abs(applied.after - 8.5) < 1e-6);
  const appliedSummary = await usageManager.getUsageSummary(true, 'all', 'all');
  assert.ok(Math.abs(appliedSummary.all_time.estimated_usd - 8.5) < 1e-6);
  assert.ok(Math.abs((appliedSummary.environment_breakdown?.local_usd ?? 0) - 6) < 1e-6);
  assert.ok(Math.abs((appliedSummary.environment_breakdown?.ssh_usd ?? 0) - 2.5) < 1e-6);

  await usageManager.restoreRevalueHistory(preview.previewId, true);
  const restoredSummary = await usageManager.getUsageSummary(true, 'all', 'all');
  assert.ok(Math.abs(restoredSummary.all_time.estimated_usd - 4.25) < 1e-6);
  assert.ok(Math.abs((restoredSummary.environment_breakdown?.local_usd ?? 0) - 3) < 1e-6);
  assert.ok(Math.abs((restoredSummary.environment_breakdown?.ssh_usd ?? 0) - 1.25) < 1e-6);

  // 验证 revalueHistory 与 ingestRemoteUsageBatch 并发互斥序列化（先启动的重估先完成，后到的远端入账排队按新价落锁）
  const preview2 = await usageManager.previewRevalueHistory('force_all');
  const [applied2, concurrentSave] = await Promise.all([
    usageManager.revalueHistory(true, { mode: 'force_all', previewId: preview2.previewId }),
    usageManager.ingestRemoteUsageBatch(
      [
        {
          event_key: buildRemoteEventKey(buildRemoteTrajectorySourceId('traj-rev-extra'), 0, 'e-extra'),
          source_id: buildRemoteTrajectorySourceId('traj-rev-extra'),
          source_observed_at: nowSec,
          environment_kind: 'ssh',
          environment_id: sshEnvId,
          environment_label: 'demo-ssh-host',
          trajectory_id: 'traj-rev-extra',
          execution: 'e-extra',
          model: 'gemini-2.5-pro',
          input_tokens: 1_000_000,
          output_tokens: 0,
          cached_tokens: 0,
          total_tokens: 1_000_000,
          timestamp_seconds: nowSec,
          account_email: 'remote-b@example.invalid',
          account_confidence: 'observed',
        },
      ],
      []
    ),
  ]);
  assert.ok(Math.abs(applied2.after - 8.5) < 1e-6);
  assert.equal(concurrentSave.saved, 1);

  const afterSummary = await usageManager.getUsageSummary(true, 'all', 'all');
  // 8.5 (重估后) + 2.5 (互斥排队后按新价锁定的 extra) = 11.0
  assert.ok(Math.abs(afterSummary.all_time.estimated_usd - 11.0) < 1e-6);
});

test('M2-E2E-5: 断线重连后尾重叠 10 -> 12 流式修订锁价不漂移与重放幂等', async t => {
  const { geminiDir, stateDir } = await createIsolatedWorkspace(t, 'gb-m2-e2e-5-');
  const t0 = Math.floor(Date.now() / 1000) - 300;
  const usageManager = new UsageStatsManager({ geminiDir, stateDir });
  await usageManager.savePricingTable({
    'claude-sonnet-4-5': { model: 'Claude Sonnet 4.5', input: 3, output: 15, cached: 0.3, cacheWrite: 3.75 },
  });

  const sshEnvId = buildRemoteEnvironmentId('demo-ssh-host');
  let stepCount = 10;
  let outputTokens = 100;
  let lastModifiedIso = new Date(t0 * 1000).toISOString();

  const coordinator = createWiredCoordinator({
    stateDir,
    usageManager,
    getTargets: () => [
      makeRemoteRpcTarget({
        remoteKey: 'rk-stream',
        hostLabel: 'demo-ssh-host',
        email: 'remote-b@example.invalid',
        trajectories: [
          {
            cascadeId: 'c-stream',
            trajectoryId: 'traj-stream-10-12',
            stepCount,
            lastModifiedTime: lastModifiedIso,
            generators: [
              {
                stepIndices: [0],
                executionId: 'exec-stream-1',
                model: 'claude-sonnet-4-5',
                usage: { inputTokens: '1000000', outputTokens: String(outputTokens), cacheReadTokens: '0' },
              },
            ],
            steps: [
              { idx: 0, metadata: { createdAt: new Date(t0 * 1000).toISOString(), executionId: 'exec-stream-1' } },
            ],
          },
        ],
      }),
    ],
  });

  // 第 1 轮同步（10 步，output=100）
  const r1 = await coordinator.syncNow({ nowMs: t0 * 1000 });
  assert.equal(r1.ok, true);
  assert.equal(r1.eventsSaved, 1);
  usageManager.setOnlineRemoteEnvironments([
    { id: sshEnvId, kind: 'ssh', host_label: 'demo-ssh-host', online: true },
  ]);

  const s1 = await usageManager.getUsageSummary(true, 'all', 'all');
  // 1M * $3 + 100 * $15 / 1M = 3.0015
  assert.ok(Math.abs(s1.all_time.estimated_usd - 3.0015) < 1e-7);

  // 断线 + 期间后台价格表涨价 10 倍，随后重连（12 步，outputTokens -> 100000）
  coordinator.markEnvironmentDisconnected(sshEnvId, t0 + 10);
  await usageManager.savePricingTable({
    'claude-sonnet-4-5': { model: 'Claude Sonnet 4.5', input: 30, output: 150, cached: 3, cacheWrite: 37.5 },
  });

  stepCount = 12;
  outputTokens = 100_000;
  lastModifiedIso = new Date((t0 + 60) * 1000).toISOString();
  const r2 = await coordinator.syncNow({ nowMs: (t0 + 65) * 1000 });
  assert.equal(r2.ok, true);
  assert.equal(r2.eventsSaved, 1);

  const s2 = await usageManager.getUsageSummary(true, 'all', 'all');
  // 仍只计 1 条请求（零双计），且保留原锁定单价 $3/$15：1M * $3 + 100k * $15 / 1M = 3 + 1.5 = 4.5
  assert.equal(s2.all_time.totals.request_count, 1);
  assert.equal(s2.all_time.totals.total_tokens, 1_100_000);
  assert.ok(Math.abs(s2.all_time.estimated_usd - 4.5) < 1e-6);

  const evPage = await usageManager.getUsageEvents('all', '', 0, 10);
  assert.equal(evPage.total, 1);
  // 原先 observed 归属不可被降级
  assert.equal(evPage.rows[0].account_confidence, 'observed');

  // 再次幂等重放（lastModifiedTime/stepCount 未变）
  const r3 = await coordinator.syncNow({ nowMs: (t0 + 120) * 1000 });
  assert.equal(r3.eventsSaved, 0);
  const s3 = await usageManager.getUsageSummary(false, 'all', 'all');
  assert.equal(s3.all_time.totals.request_count, 1);
  assert.ok(Math.abs(s3.all_time.estimated_usd - 4.5) < 1e-6);
});

test('M2-E2E-6: SSH 未关联归属精确筛选、单账号提示计数透传与 receipt-only 不抬升 remoteSyncRevision', async t => {
  const { geminiDir, stateDir } = await createIsolatedWorkspace(t, 'gb-m2-e2e-6-');
  const nowSec = Math.floor(Date.now() / 1000) - 60;
  const ledger = new UsageLedger(stateDir);
  await ledger.save([
    makeLocalEvent({ id: 'e6-local', ts: nowSec - 120, input: 100_000, output: 0, cached: 0 }),
  ]);

  const usageManager = new UsageStatsManager({ geminiDir, stateDir });
  usageManager.setKnownAccounts([
    { id: 'acc-a', email: 'local-a@example.invalid', name: 'Local A' },
    { id: 'acc-remote', email: 'remote-b@example.invalid', name: 'Remote B' },
  ]);
  await usageManager.savePricingTable({
    'claude-sonnet-4-5': { model: 'Claude Sonnet 4.5', input: 3, output: 15, cached: 0.3, cacheWrite: 3.75 },
  });

  const sshEnvId = buildRemoteEnvironmentId('demo-ssh-host');
  usageManager.setOnlineRemoteEnvironments([
    { id: sshEnvId, kind: 'ssh', host_label: 'demo-ssh-host', online: true },
  ]);

  const billingPrices = await usageManager.getBillingPricingTable();
  const initialSave = await usageManager.ingestRemoteUsageBatch(
    [
      {
        event_key: buildRemoteEventKey(buildRemoteTrajectorySourceId('traj-e6-obs'), 0, 'e-obs'),
        source_id: buildRemoteTrajectorySourceId('traj-e6-obs'),
        source_observed_at: nowSec,
        environment_kind: 'ssh',
        environment_id: sshEnvId,
        environment_label: 'demo-ssh-host',
        trajectory_id: 'traj-e6-obs',
        execution: 'e-obs',
        model: 'claude-sonnet-4-5',
        input_tokens: 1_000_000,
        output_tokens: 0,
        cached_tokens: 0,
        total_tokens: 1_000_000,
        timestamp_seconds: nowSec,
        account_id: 'acc-remote',
        account_email: 'remote-b@example.invalid',
        account_confidence: 'observed',
      },
      {
        event_key: buildRemoteEventKey(buildRemoteTrajectorySourceId('traj-e6-unattr'), 0, 'e-unattr'),
        source_id: buildRemoteTrajectorySourceId('traj-e6-unattr'),
        source_observed_at: nowSec - 10,
        environment_kind: 'ssh',
        environment_id: sshEnvId,
        environment_label: 'demo-ssh-host',
        trajectory_id: 'traj-e6-unattr',
        execution: 'e-unattr',
        model: 'claude-sonnet-4-5',
        input_tokens: 500_000,
        output_tokens: 0,
        cached_tokens: 0,
        total_tokens: 500_000,
        timestamp_seconds: nowSec - 10,
        account_id: null,
        account_email: null,
        account_confidence: 'unknown',
      },
    ],
    [
      {
        source_id: buildRemoteTrajectorySourceId('traj-e6-obs'),
        environment_id: sshEnvId,
        cursor_offset: 1,
        step_offset: 2,
        last_modified_sec: nowSec,
        step_count: 2,
        committed_at: nowSec,
      },
    ],
    { billingPrices }
  );
  assert.equal(initialSave.saved, 2);

  // 1. SSH + 具体单账号（当前无记录）时：summary 返回 0，同时 IPC 透传 unattributedRequests/Tokens 且 availableAccounts 不含 unattributed 哨兵
  const sumLocalAccInSsh = await usageManager.getUsageSummary(true, 'acc-a', sshEnvId);
  const ipcAccA = projectUsagePeriodSummary(sumLocalAccInSsh, 'today');
  assert.equal(ipcAccA.summary.requestCount, 0);
  assert.equal(ipcAccA.summary.totalTokens, 0);
  assert.equal(ipcAccA.unattributedRequests, 1);
  assert.equal(ipcAccA.unattributedTokens, 500_000);
  assert.equal(ipcAccA.availableAccounts.some(a => a.id === 'unattributed'), false);
  const initialRev = sumLocalAccInSsh.remote_sync_revision ?? 0;
  assert.equal(initialRev, 1);

  // 2. accountId = 'unattributed' 精确拉取未关联事件（汇总 + 明细分页）
  const sumUnattr = await usageManager.getUsageSummary(false, 'unattributed', sshEnvId);
  const ipcUnattr = projectUsagePeriodSummary(sumUnattr, 'today');
  assert.equal(ipcUnattr.selectedAccountId, 'unattributed');
  assert.equal(ipcUnattr.summary.requestCount, 1);
  assert.equal(ipcUnattr.summary.totalTokens, 500_000);

  const evUnattr = await usageManager.getUsageEvents('all', '', 0, 10, undefined, false, false, 'unattributed', sshEnvId);
  assert.equal(evUnattr.total, 1);
  assert.equal(evUnattr.rows[0].account_confidence, 'unknown');
  assert.equal(evUnattr.rows[0].account_email, null);

  // 3. 仅推进 sync receipt 且零新增事件时：绝不抬升 remoteSyncRevision
  const noopRes = await usageManager.ingestRemoteUsageBatch(
    [],
    [
      {
        source_id: buildRemoteTrajectorySourceId('traj-e6-obs'),
        environment_id: sshEnvId,
        cursor_offset: 1,
        step_offset: 3,
        last_modified_sec: nowSec + 5,
        step_count: 3,
        committed_at: nowSec + 5,
      },
    ],
    { billingPrices }
  );
  assert.equal(noopRes.saved, 0);
  const sumAfterNoop = await usageManager.getUsageSummary(false, 'acc-a', sshEnvId);
  assert.equal(sumAfterNoop.remote_sync_revision, initialRev);

  // 4. 真正保存新远端事件时，remoteSyncRevision 才顺次递增
  const extraSave = await usageManager.ingestRemoteUsageBatch(
    [
      {
        event_key: buildRemoteEventKey(buildRemoteTrajectorySourceId('traj-e6-extra'), 0, 'e-extra'),
        source_id: buildRemoteTrajectorySourceId('traj-e6-extra'),
        source_observed_at: nowSec + 10,
        environment_kind: 'ssh',
        environment_id: sshEnvId,
        environment_label: 'demo-ssh-host',
        trajectory_id: 'traj-e6-extra',
        execution: 'e-extra',
        model: 'claude-sonnet-4-5',
        input_tokens: 100_000,
        output_tokens: 0,
        cached_tokens: 0,
        total_tokens: 100_000,
        timestamp_seconds: nowSec + 10,
        account_id: 'acc-remote',
        account_email: 'remote-b@example.invalid',
        account_confidence: 'observed',
      },
    ],
    [],
    { billingPrices }
  );
  assert.equal(extraSave.saved, 1);
  const sumAfterExtra = await usageManager.getUsageSummary(false, 'all', 'all');
  assert.equal(sumAfterExtra.remote_sync_revision, initialRev + 1);
});

test('A1-01: SSH 同键冲突在归属已确认与归属未知两种模式下，同账本多轮换序、单机暂离再加入与重开 SQLite 均保持恒定', async (t) => {
  for (const firmMode of [true, false]) {
    const sandbox = await createSandbox(t, `gb-a1-order-${firmMode ? 'firm' : 'unknown'}-`);
    const dir = sandbox.dir;
    let ledger = new UsageLedger(dir);
    let sync = null;
    sandbox.register(async () => {
      if (sync) await sync.shutdown();
      if (ledger) await ledger.close(3000);
    });

    const sec = Math.floor(Date.now() / 1000) - 300;
    const makeHost = (label, inputTokens, createdSec) => ({
      remoteKey: label,
      hostLabel: label,
      environmentId: `ssh:${label}`,
      state: 'connected',
      email: `${label}@example.invalid`,
      rpcClient: {
        getUserStatus: async () => ({ ok: true, data: { email: `${label}@example.invalid` } }),
        getAllCascadeTrajectories: async () => ({
          ok: true,
          data: [{ cascadeId: 'c1', trajectoryId: 'same-copy', stepCount: 1, lastModifiedTime: { seconds: sec - 10 } }],
        }),
        getGeneratorMetadata: async (_cid, off) => ({
          ok: true,
          data: off
            ? []
            : [
                {
                  executionId: 'copied-exec',
                  stepIndices: [0],
                  createdAt: { seconds: createdSec },
                  model: 'gemini-3.1-pro',
                  usage: { inputTokens, outputTokens: 20 },
                },
              ],
          complete: true,
          nextOffset: 1,
        }),
      },
    });

    const hostA = makeHost('a', 100, sec - 100);
    const hostB = makeHost('b', 300, sec - 50);
    let active = [hostA, hostB];
    sync = new RemoteUsageSyncCoordinator({ stateDir: dir, ledger, getTargets: () => active });
    if (firmMode) {
      for (const h of [hostA, hostB]) {
        sync.recordObservation({
          environmentId: h.environmentId,
          hostLabel: h.hostLabel,
          email: h.email,
          observedAtSec: sec - 150,
        });
      }
    }

    const rounds = [
      [hostA, hostB],
      [hostA, hostB],
      [hostB, hostA],
      [hostB],
      [hostA],
      [hostB, hostA],
      [hostA, hostB],
    ];
    for (const [idx, hosts] of rounds.entries()) {
      active = hosts;
      await sync.syncNow({ nowMs: (sec + 60 * idx) * 1000, force: true });
      const events = await ledger.load();
      const annualAll = await ledger.queryAnnualReport({ year: 'all_time' });
      const annualA = await ledger.queryAnnualReport({ year: 'all_time', environmentId: 'ssh:a' });
      const annualB = await ledger.queryAnnualReport({ year: 'all_time', environmentId: 'ssh:b' });
      const insights = await ledger.queryInsights({ range: 'all' });
      assert.equal(events.length, 2, `firm=${firmMode} round=${idx} 实体数应恒定为 2`);
      assert.equal(annualAll.totals.total_requests, 2);
      assert.equal(annualAll.totals.total_tokens, 440);
      assert.equal(annualA.totals.total_tokens, 120);
      assert.equal(annualB.totals.total_tokens, 320);
      assert.equal(insights.meta.total_requests, 2);
    }

    await sync.shutdown();
    sync = null;
    await ledger.close(3000);
    ledger = new UsageLedger(dir);
    const afterReopen = await ledger.queryAnnualReport({ year: 'all_time' });
    assert.equal(afterReopen.totals.total_requests, 2);
    assert.equal(afterReopen.totals.total_tokens, 440);
  }
});

test('A1-02: 冲突状态下支持同一记录 Token 修订、同机多 SSH 别名去重、执行 ID 后补及内存/SQLite 重启一致', async (t) => {
  const sandbox = await createSandbox(t, 'gb-a1-complex-');
  const dir = sandbox.dir;
  let manager = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'gemini') });
  sandbox.register(async () => {
    if (manager) await manager.shutdown(3000);
  });

  const nowSec = Math.floor(Date.now() / 1000) - 600;
  const baseObserved = Date.now() - 10_000;
  const srcId = 'remote-src-a1-complex';
  const sharedKey = buildRemoteEventKey(srcId, 0, 'exec-shared-a1', 'ssh:host-a');
  const emptyKeyA = buildRemoteEventKey(srcId, 0, '', 'ssh:host-a');

  const evB = {
    event_key: sharedKey,
    source_id: srcId,
    trajectory_id: 'traj-complex',
    generation_index: 0,
    execution: 'exec-shared-a1',
    source_observed_at: baseObserved,
    timestamp_seconds: nowSec,
    environment_kind: 'ssh',
    environment_id: 'ssh:host-b',
    environment_label: 'host-b.example.invalid',
    account_id: 'acc-b',
    account_email: 'b@example.invalid',
    account_confidence: 'observed',
    model: 'claude-sonnet-4-6',
    input_tokens: 300,
    output_tokens: 20,
    cached_tokens: 0,
    cache_write_tokens: 0,
    total_tokens: 320,
  };
  const evAEmpty = {
    event_key: emptyKeyA,
    source_id: srcId,
    trajectory_id: 'traj-complex',
    generation_index: 0,
    source_observed_at: baseObserved + 500,
    timestamp_seconds: nowSec - 30,
    environment_kind: 'ssh',
    environment_id: 'ssh:host-a',
    environment_label: 'host-a.example.invalid',
    account_id: 'acc-a',
    account_email: 'a@example.invalid',
    account_confidence: 'observed',
    model: 'claude-sonnet-4-6',
    input_tokens: 100,
    output_tokens: 20,
    cached_tokens: 0,
    cache_write_tokens: 0,
    total_tokens: 120,
  };
  await manager.ingestRemoteUsageBatch([evB, evAEmpty], []);

  const evABackfilled = {
    ...evAEmpty,
    event_key: sharedKey,
    execution: 'exec-shared-a1',
    source_observed_at: baseObserved + 1000,
  };
  await manager.ingestRemoteUsageBatch([evABackfilled], []);

  const evAAlias = {
    ...evABackfilled,
    environment_id: 'ssh:host-a-alias',
    environment_label: 'host-a-alias.example.invalid',
    source_observed_at: baseObserved + 1500,
  };
  await manager.ingestRemoteUsageBatch([evAAlias, evB, evABackfilled], []);

  let sumAll = await manager.getUsageSummary(true);
  let sumA = await manager.getUsageSummary(true, 'acc-a');
  let sumB = await manager.getUsageSummary(true, 'acc-b');
  assert.equal(sumAll.last_30_days.totals.total_tokens, 440);
  assert.equal(sumA.last_30_days.totals.total_tokens, 120);
  assert.equal(sumB.last_30_days.totals.total_tokens, 320);

  const evARevised = {
    ...evABackfilled,
    input_tokens: 130,
    output_tokens: 20,
    total_tokens: 150,
    source_observed_at: baseObserved + 2000,
  };
  await manager.ingestRemoteUsageBatch([evB, evARevised], []);
  await manager.ingestRemoteUsageBatch([evARevised, evB], []);

  sumAll = await manager.getUsageSummary(true);
  sumA = await manager.getUsageSummary(true, 'acc-a');
  sumB = await manager.getUsageSummary(true, 'acc-b');
  assert.equal(sumAll.last_30_days.totals.total_tokens, 470, '修订后总额应为 150+320=470');
  assert.equal(sumA.last_30_days.totals.total_tokens, 150);
  assert.equal(sumB.last_30_days.totals.total_tokens, 320);

  await manager.shutdown(3000);
  manager = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'gemini') });
  const reopenedSummary = await manager.getUsageSummary(true);
  const reopenedInsights = await manager.getInsightsSummary({ range: 'all', force: true });
  const reopenedAnnual = await manager.getAnnualReport({ year: 'all_time', force: true });
  assert.equal(reopenedSummary.last_30_days.totals.total_tokens, 470);
  assert.equal(reopenedInsights.meta.total_requests, 2);
  assert.equal(reopenedAnnual.totals.total_requests, 2);
  assert.equal(reopenedAnnual.totals.total_tokens, 470);
});

test('R-05: matchMainLogRemotePort 支持 SSH Host 回退按端口匹配且 isAnySupportedBundleHash 支持跨版本哈希', async (t) => {
  const { dir } = await createSandbox(t, 'gb-r05-');
  const logPath = join(dir, 'main.log');
  const now = new Date();
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  const nowLocal = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}`;
  await writeFile(logPath, `${nowLocal} [info] [SSH] Connected to dev-box at https://127.0.0.1:43210/\n`, 'utf8');
  assert.equal(await matchMainLogRemotePort('43210', 'SSH Host', { logPath, sinceMs: Date.now() - 60_000 }), true);
  assert.equal(await matchMainLogRemotePort('43211', 'SSH Host', { logPath, sinceMs: Date.now() - 60_000 }), false);

  const versions = listAllSupportedBundleVersions();
  assert.ok(versions.length > 0);
  const firstHash = SUPPORTED_BUNDLES.get(versions[0]);
  assert.equal(isAnySupportedBundleHash(firstHash), true);
  assert.equal(isAnySupportedBundleHash('0'.repeat(64)), false);
});

test('R-06: SSH duplicate_page 在 offset>0 时触发 offset=0 重扫以保留新增尾部记录且不标 incomplete', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const remoteSourceId = buildRemoteTrajectorySourceId('traj-dup-1');
  const genOffsets = [];
  const stepOffsets = [];
  const makeRec = (idx) => ({
    model: 'gemini-3-pro-high',
    usage: { inputTokens: 100 + idx, outputTokens: 20 + idx },
    stepIndices: [idx],
    createdAt: new Date((nowSec - 60 + idx) * 1000).toISOString(),
  });
  const fakeRpc = {
    async getUserStatus() {
      return { ok: true, data: { email: 'alice@example.test', subscriptionTier: 'PRO' } };
    },
    async getAllCascadeTrajectories() {
      return {
        ok: true,
        data: [
          {
            cascadeId: 'cas-dup-1',
            trajectoryId: 'traj-dup-1',
            stepCount: 4,
            lastModifiedTime: new Date(nowSec * 1000).toISOString(),
          },
        ],
      };
    },
    async getGeneratorMetadata(_cascadeId, offset) {
      genOffsets.push(offset);
      if (offset > 0) {
        return {
          ok: true,
          complete: false,
          partialReason: 'duplicate_page',
          data: [makeRec(0), makeRec(1)],
          nextOffset: offset + 2,
        };
      }
      return {
        ok: true,
        complete: false,
        partialReason: 'duplicate_page',
        data: [makeRec(0), makeRec(1), makeRec(2)],
        nextOffset: 3,
      };
    },
    async getTrajectorySteps(_cascadeId, offset) {
      stepOffsets.push(offset);
      return {
        ok: true,
        complete: false,
        partialReason: 'duplicate_page',
        data: [
          { idx: 0, type: 'PLANNER', metadata: { createdAt: new Date((nowSec - 60) * 1000).toISOString() } },
          { idx: 1, type: 'PLANNER', metadata: { createdAt: new Date((nowSec - 59) * 1000).toISOString() } },
          { idx: 2, type: 'PLANNER', metadata: { createdAt: new Date((nowSec - 58) * 1000).toISOString() } },
        ],
      };
    },
  };
  const res = await syncRemoteSessionUsage({
    target: {
      hostLabel: 'dev-box',
      environmentId: 'ssh:dev-box',
      rpcClient: fakeRpc,
    },
    receipts: {
      [`ssh:dev-box::${remoteSourceId}`]: {
        source_id: remoteSourceId,
        environment_id: 'ssh:dev-box',
        cursor_offset: 2,
        step_offset: 2,
        last_modified_sec: nowSec - 120,
        step_count: 2,
        committed_at: nowSec - 120,
        incomplete: true,
      },
    },
    nowMs: nowSec * 1000,
  });
  assert.deepEqual(genOffsets, [2, 0], 'offset>0 命中 duplicate_page 应触发一次 offset=0 重扫');
  assert.equal(res.events.length, 3, '应完整保留尾部新增第 3 条记录');
  assert.equal(res.receipts.length, 1);
  assert.equal(res.receipts[0].incomplete, undefined, 'duplicate_page 收口后不应保留 incomplete 造成死循环');
  assert.equal(res.receipts[0].step_count, 4);
});

test('T3-01: SSH genRes page_limit 不得被 stepsRes duplicate_page 误掩盖为已完成', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const fakeRpc = {
    async getUserStatus() {
      return { ok: true, data: { email: 'alice@example.test', subscriptionTier: 'PRO' } };
    },
    async getAllCascadeTrajectories() {
      return {
        ok: true,
        data: [
          {
            cascadeId: 'cas-page-limit',
            trajectoryId: 'traj-page-limit',
            stepCount: 10,
            lastModifiedTime: new Date(nowSec * 1000).toISOString(),
          },
        ],
      };
    },
    async getGeneratorMetadata() {
      return {
        ok: true,
        complete: false,
        partialReason: 'page_limit',
        data: [
          {
            model: 'gemini-3-pro-high',
            usage: { inputTokens: 100, outputTokens: 20 },
            stepIndices: [0],
            createdAt: new Date((nowSec - 30) * 1000).toISOString(),
          },
        ],
        nextOffset: 1,
      };
    },
    async getTrajectorySteps() {
      return {
        ok: true,
        complete: false,
        partialReason: 'duplicate_page',
        data: [{ idx: 0, type: 'PLANNER', metadata: { createdAt: new Date((nowSec - 30) * 1000).toISOString() } }],
      };
    },
  };
  const res = await syncRemoteSessionUsage({
    target: { hostLabel: 'dev-box', environmentId: 'ssh:dev-box', rpcClient: fakeRpc },
    receipts: {},
    nowMs: nowSec * 1000,
  });
  assert.equal(res.receipts.length, 1);
  assert.equal(res.receipts[0].incomplete, true, 'genRes page_limit 必须保留 incomplete: true');
  assert.equal(res.receipts[0].step_count, 0, '未完成分页不得提前推进 step_count 水位');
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
            outputTokens: 0,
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
            outputTokens: 320,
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

test('P1-regression: 跨环境无 execution 兼容键在账号补全与 SSH 别名重放后重启不重复记账', async (t) => {
  const src = buildRemoteTrajectorySourceId('traj-empty-exec-conflict');
  const cases = [
    { kind: 'legacy-upgrade', legacyKey: true, exec: '', aliasReplay: false, upgradeAccount: true, reverseOrder: false },
    { kind: 'legacy-upgrade-reverse', legacyKey: true, exec: '', aliasReplay: false, upgradeAccount: true, reverseOrder: true },
    { kind: 'legacy-alias', legacyKey: true, exec: '', aliasReplay: true, upgradeAccount: false, reverseOrder: false },
    { kind: 'legacy-fixed', legacyKey: true, exec: '', aliasReplay: false, upgradeAccount: false, reverseOrder: false },
    { kind: 'current-upgrade', legacyKey: false, exec: '', aliasReplay: false, upgradeAccount: true, reverseOrder: false },
    { kind: 'current-exec', legacyKey: false, exec: 'exec-1', aliasReplay: false, upgradeAccount: true, reverseOrder: false },
  ];

  for (const c of cases) {
    const { dir } = await createSandbox(t, `gb-p1-reopen-${c.kind}-`);
    const makeEv = (env, amount, accountId, obsOffset) => ({
      event_key: buildRemoteEventKey(src, 1, c.exec, c.legacyKey ? undefined : `ssh:${env}`),
      source_id: src,
      trajectory_id: 'traj-empty-exec-conflict',
      generation_index: 1,
      environment_kind: 'ssh',
      environment_id: `ssh:${env}`,
      source_observed_at: 1_770_100_000_000 + obsOffset,
      timestamp_seconds: 1_770_100_000 + (env === 'A' ? 0 : 10),
      account_confidence: accountId ? 'observed' : 'unknown',
      ...(accountId ? { account_id: accountId } : {}),
      model: 'claude-sonnet-4-6',
      input_tokens: amount - 20,
      output_tokens: 20,
      cached_tokens: 0,
      total_tokens: amount,
      ...(c.exec ? { execution: c.exec } : {}),
    });

    const evA = makeEv('A', 120, 'a', c.reverseOrder ? 2000 : 1000);
    const evB1 = makeEv('B', 320, c.upgradeAccount || c.exec ? null : 'b', c.reverseOrder ? 1000 : 2000);
    const evB2 = makeEv(c.aliasReplay ? 'B2' : 'B', 320, 'b', 3000);
    const seq = c.reverseOrder ? [evB1, evA, evB2] : [evA, evB1, evB2];

    let manager = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'gemini') });
    try {
      for (const ev of seq) {
        await manager.ingestRemoteUsageBatch([ev], []);
      }
      const beforeSummary = await manager.getUsageSummary(true);
      assert.equal(beforeSummary.all_time.totals.request_count, 2, `${c.kind}: 重启前请求数应为 2`);
      assert.equal(beforeSummary.all_time.totals.total_tokens, 440, `${c.kind}: 重启前 Token 应为 440`);

      await manager.shutdown(5000);
      manager = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'gemini') });
      const afterSummary = await manager.getUsageSummary(true);
      const afterInsights = await manager.getInsightsSummary({ range: 'all', force: true });
      const afterAnnual = await manager.getAnnualReport({ year: 'all_time', force: true });

      assert.equal(afterSummary.all_time.totals.request_count, 2, `${c.kind}: 重启后汇总请求数应保持 2`);
      assert.equal(afterSummary.all_time.totals.total_tokens, 440, `${c.kind}: 重启后汇总 Token 应保持 440`);
      assert.equal(afterInsights.meta.total_requests, 2, `${c.kind}: 重启后洞察请求数应保持 2`);
      assert.equal(afterInsights.meta.total_tokens, 440, `${c.kind}: 重启后洞察 Token 应保持 440`);
      assert.equal(afterAnnual.totals.total_requests, 2, `${c.kind}: 重启后年度请求数应保持 2`);
      assert.equal(afterAnnual.totals.total_tokens, 440, `${c.kind}: 重启后年度 Token 应保持 440`);
    } finally {
      await manager.shutdown(5000);
    }
  }
});

test('F02: 旧共享空执行键在固定观测时间任意乱序到达时仍独立保留两环境记录（不影响 P0-03）', async (t) => {
  const src = buildRemoteTrajectorySourceId('traj-fixed-order');
  for (const kind of ['legacy-upgrade', 'legacy-fixed', 'current-upgrade', 'current-exec']) {
    for (const perm of ['012', '102', '021', '120', '201', '210']) {
      const { dir } = await createSandbox(t, `gb-f02-${kind}-${perm}-`);
      const exec = kind === 'current-exec' ? 'exec-1' : '';
      const makeEv = (env, amount, accountId, obsOffset) => ({
        event_key: buildRemoteEventKey(src, 1, exec, kind.startsWith('legacy') ? undefined : `ssh:${env}`),
        source_id: src,
        trajectory_id: 'traj-fixed-order',
        generation_index: 1,
        environment_kind: 'ssh',
        environment_id: `ssh:${env}`,
        source_observed_at: 1_770_100_000_000 + obsOffset,
        timestamp_seconds: 1_770_100_000 + (env === 'A' ? 0 : 10),
        account_confidence: accountId ? 'observed' : 'unknown',
        ...(accountId ? { account_id: accountId } : {}),
        model: 'claude-sonnet-4-6',
        input_tokens: amount - 20,
        output_tokens: 20,
        cached_tokens: 0,
        total_tokens: amount,
        ...(exec ? { execution: exec } : {}),
      });
      // 固定每条记录的观测时间，不随排列交换
      const events = [
        makeEv('A', 120, 'a', 1000),
        makeEv('B', 320, kind.endsWith('upgrade') || exec ? null : 'b', 2000),
        makeEv('B', 320, 'b', 3000),
      ];
      let manager = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'gemini') });
      try {
        for (const ch of perm) {
          await manager.ingestRemoteUsageBatch([events[Number(ch)]], []);
        }
        const before = (await manager.getUsageSummary(true)).all_time.totals;
        assert.deepEqual([before.request_count, before.total_tokens], [2, 440], `${kind}/${perm}: 重启前应为 [2, 440]`);
        await manager.shutdown(5000);
        manager = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'gemini') });
        const after = (await manager.getUsageSummary(true)).all_time.totals;
        const ins = await manager.getInsightsSummary({ range: 'all', force: true });
        assert.deepEqual([after.request_count, after.total_tokens], [2, 440], `${kind}/${perm}: 重启后汇总应为 [2, 440]`);
        assert.deepEqual([ins.meta.total_requests, ins.meta.total_tokens], [2, 440], `${kind}/${perm}: 重启后洞察应为 [2, 440]`);
      } finally {
        await manager.shutdown(5000);
      }
    }
  }
});

test('F01: 同机多 SSH 别名缺失 executionId 零重复记账（含重启后再缺 ID、价格核对与独立主机隔离）', async (t) => {
  const sec = 1_770_100_000;
  // 1) 同机多别名 B/C（及独立主机 A）的 9 组排列，含重启后再次缺失 executionId
  for (const order of ['CBb', 'BCc', 'CBbb', 'CBbB', 'CBbBCb', 'ACBb', 'BBb', 'BCb', 'BCcC']) {
    const { dir } = await createSandbox(t, `gb-f01-${order}-`);
    const mk = () => new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'gemini') });
    let manager = mk();
    let active = [];
    let sync = new RemoteUsageSyncCoordinator({
      stateDir: dir,
      getTargets: () => active,
      ledger: {
        receipts: (o) => manager.getSyncReceipts(o),
        save: (events, o) => manager.ingestRemoteUsageBatch(events, o?.receipts ?? []),
      },
      includeQuotaInIdentityProbe: false,
    });
    const runStep = async (letter, stepIdx) => {
      const env = letter.toUpperCase();
      const account = env === 'A' ? 'a' : 'b';
      const hostLabel = `box-${env}`;
      const environmentId = buildRemoteEnvironmentId(hostLabel);
      const rpcClient = {
        getUserStatus: async () => ({ ok: true, data: { email: `${account}@example.invalid` } }),
        getAllCascadeTrajectories: async () => ({
          ok: true,
          data: [{ cascadeId: 'one', trajectoryId: 'same-copy', stepCount: 1, lastModifiedTime: { seconds: sec + stepIdx + 20 } }],
        }),
        getGeneratorMetadata: async (_cid, offset) => ({
          ok: true,
          data: offset
            ? []
            : [{
                ...(letter === env ? { executionId: 'shared-X' } : {}),
                stepIndices: [0],
                createdAt: { seconds: sec + (env === 'A' ? 0 : 10) },
                model: 'gemini-3.1-pro',
                usage: { inputTokens: env === 'A' ? 100 : 300, outputTokens: 20 },
              }],
          complete: true,
          nextOffset: 1,
        }),
        getTrajectorySteps: async () => ({ ok: true, data: [], complete: true, nextOffset: 0 }),
      };
      active = [{ environmentId, hostLabel, remoteKey: hostLabel, rpcClient, state: 'connected', email: `${account}@example.invalid` }];
      const r = await sync.syncNow({ nowMs: (sec + 100 + 60 * stepIdx) * 1000 });
      assert.equal(r.ok, true);
      assert.equal(r.eventsSaved, 1);
    };
    try {
      const expectedFinal = order.includes('A') ? 440 : 320;
      const expectedReqs = order.includes('A') ? 2 : 1;
      for (const [idx, letter] of Array.from(order).entries()) {
        await runStep(letter, idx);
        const cur = (await manager.getUsageSummary(true)).all_time.totals;
        const expTokens = idx === 0 && letter === 'A' ? 120 : expectedFinal;
        assert.deepEqual([cur.request_count, cur.total_tokens], [expTokens === 440 ? 2 : 1, expTokens], `${order}[${idx}]`);
      }
      const usdBefore = (await manager.getUsageSummary(true)).all_time.estimated_usd;
      await sync.shutdown();
      await manager.shutdown(5000);

      // 重启后校验汇总、洞察、年度、金额与对外明细零内部字段泄露
      manager = mk();
      const afterSum = await manager.getUsageSummary(true);
      const afterIns = await manager.getInsightsSummary({ range: 'all', force: true });
      const afterAnn = await manager.getAnnualReport({ year: 'all_time', force: true });
      const page = await manager.getUsageEvents('all', '', 0, 50, afterSum.snapshot_id);
      assert.deepEqual([afterSum.all_time.totals.request_count, afterSum.all_time.totals.total_tokens], [expectedReqs, expectedFinal], `${order}: after reopen`);
      assert.equal(afterIns.meta.total_tokens, expectedFinal);
      assert.equal(afterAnn.totals.total_tokens, expectedFinal);
      assert.equal(afterSum.all_time.estimated_usd, usdBefore, `${order}: 计价锁金额不得漂移`);
      assert.equal(page.rows.every((row) => !('alias_environment_ids' in row)), true, '对外 IPC 明细不得泄露 alias_environment_ids');

      // 重启后再缺失 executionId（以 B 别名重读）依然零重复记账
      sync = new RemoteUsageSyncCoordinator({
        stateDir: dir,
        getTargets: () => active,
        ledger: {
          receipts: (o) => manager.getSyncReceipts(o),
          save: (events, o) => manager.ingestRemoteUsageBatch(events, o?.receipts ?? []),
        },
        includeQuotaInIdentityProbe: false,
      });
      await runStep('b', order.length + 1);
      const afterMissing = (await manager.getUsageSummary(true)).all_time.totals;
      assert.deepEqual([afterMissing.request_count, afterMissing.total_tokens], [expectedReqs, expectedFinal], `${order}: 重启后再次缺失 executionId 仍须无重复`);
    } finally {
      await sync.shutdown();
      await manager.shutdown(5000);
    }
  }

  // 2) 负向隔离：从未通过相同 executionId 证实关联的独立主机 D 缺失 executionId 时，绝不可与 C 误合并
  {
    const { dir } = await createSandbox(t, 'gb-f01-isolation-');
    const src = buildRemoteTrajectorySourceId('copied-traj-isolated');
    const manager = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'gemini') });
    try {
      await manager.ingestRemoteUsageBatch([
        {
          event_key: buildRemoteEventKey(src, 0, 'exec-C'),
          source_id: src,
          trajectory_id: 'copied-traj-isolated',
          generation_index: 0,
          environment_kind: 'ssh',
          environment_id: 'ssh:box-C',
          source_observed_at: sec * 1000,
          timestamp_seconds: sec,
          account_confidence: 'observed',
          account_email: 'b@example.invalid',
          model: 'gemini-3.1-pro',
          execution: 'exec-C',
          input_tokens: 300,
          output_tokens: 20,
          cached_tokens: 0,
          total_tokens: 320,
        },
      ], []);
      await manager.ingestRemoteUsageBatch([
        {
          event_key: buildRemoteEventKey(src, 0, '', 'ssh:box-D'),
          source_id: src,
          trajectory_id: 'copied-traj-isolated',
          generation_index: 0,
          environment_kind: 'ssh',
          environment_id: 'ssh:box-D',
          source_observed_at: (sec + 60) * 1000,
          timestamp_seconds: sec,
          account_confidence: 'observed',
          account_email: 'b@example.invalid',
          model: 'gemini-3.1-pro',
          input_tokens: 300,
          output_tokens: 20,
          cached_tokens: 0,
          total_tokens: 320,
        },
      ], []);
      const totals = (await manager.getUsageSummary(true)).all_time.totals;
      assert.deepEqual([totals.request_count, totals.total_tokens], [2, 640], '未证实关联的独立主机 D 不得与 C 误合并');
    } finally {
      await manager.shutdown(5000);
    }
  }
});

test('F05 & F06: 执行 ID 缺失及已确认 SSH 别名用量修订后重启不回退、不双计，且独立主机与旧观测隔离严密', async (t) => {
  const sec = 1_770_100_000;
  // 1) 13 组最后一轮 output 20 -> 40 修订，验证重启前后汇总/明细/洞察/年度/金额一致且零内部字段泄露
  for (const order of ['BBB', 'bbb', 'Bb', 'Bbb', 'Bbbb', 'CBb', 'CBbb', 'CBbbb', 'CBbB', 'CBB', 'BCC', 'CBC', 'BCB']) {
    const { dir } = await createSandbox(t, `gb-f0506-${order}-`);
    const mk = () => new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'gemini') });
    let manager = mk();
    let active = [];
    const sync = new RemoteUsageSyncCoordinator({
      stateDir: dir,
      getTargets: () => active,
      ledger: {
        receipts: (o) => manager.getSyncReceipts(o),
        save: (events, o) => manager.ingestRemoteUsageBatch(events, o?.receipts ?? []),
      },
      includeQuotaInIdentityProbe: false,
    });
    const readSnapshot = async () => {
      const sum = await manager.getUsageSummary(true);
      const page = await manager.getUsageEvents('all', '', 0, 50, sum.snapshot_id);
      return {
        n: sum.all_time.totals.request_count,
        total: sum.all_time.totals.total_tokens,
        usd: sum.all_time.estimated_usd,
        pageTokens: page.rows.map((r) => r.total_tokens),
        aliasExposed: page.rows.some((r) => 'alias_environment_ids' in r),
      };
    };
    try {
      let lastBefore = null;
      for (const [idx, letter] of Array.from(order).entries()) {
        const env = letter.toUpperCase();
        const hostLabel = `box-${env}`;
        const environmentId = buildRemoteEnvironmentId(hostLabel);
        const isLast = idx === order.length - 1;
        const rpcClient = {
          getUserStatus: async () => ({ ok: true, data: { email: 'b@example.invalid' } }),
          getAllCascadeTrajectories: async () => ({
            ok: true,
            data: [{ cascadeId: 'one', trajectoryId: 'same-copy', stepCount: 1, lastModifiedTime: { seconds: sec + idx + 20 } }],
          }),
          getGeneratorMetadata: async (_cid, offset) => ({
            ok: true,
            data: offset
              ? []
              : [{
                  ...(letter === env ? { executionId: 'shared-X' } : {}),
                  stepIndices: [0],
                  createdAt: { seconds: sec + 10 },
                  model: 'gemini-3.1-pro',
                  usage: { inputTokens: 300, outputTokens: isLast ? 40 : 20 },
                }],
            complete: true,
            nextOffset: 1,
          }),
          getTrajectorySteps: async () => ({ ok: true, data: [], complete: true, nextOffset: 0 }),
        };
        active = [{ environmentId, hostLabel, remoteKey: hostLabel, rpcClient, state: 'connected', email: 'b@example.invalid' }];
        const r = await sync.syncNow({ nowMs: (sec + 100 + 60 * idx) * 1000 });
        assert.equal(r.ok, true);
        assert.equal(r.eventsSaved, 1);
        const snap = await readSnapshot();
        const expected = isLast ? 340 : 320;
        assert.equal(snap.n, 1, `${order}[${idx}]: request_count`);
        assert.equal(snap.total, expected, `${order}[${idx}]: total_tokens`);
        assert.deepEqual(snap.pageTokens, [expected], `${order}[${idx}]: usage_events`);
        assert.equal(snap.aliasExposed, false);
        lastBefore = snap;
      }
      await sync.shutdown();
      await manager.shutdown(5000);
      manager = mk();
      const after = await readSnapshot();
      const ins = await manager.getInsightsSummary({ range: 'all', force: true });
      const ann = await manager.getAnnualReport({ year: 'all_time', force: true });
      assert.equal(after.n, 1, `${order}: reopen request_count`);
      assert.equal(after.total, 340, `${order}: reopen total_tokens`);
      assert.deepEqual(after.pageTokens, [340], `${order}: reopen page`);
      assert.equal(after.usd, lastBefore.usd, `${order}: reopen estimated_usd must match`);
      assert.equal(after.aliasExposed, false);
      assert.equal(ins.meta.total_tokens, 340, `${order}: reopen insights`);
      assert.equal(ann.totals.total_tokens, 340, `${order}: reopen annual`);
    } finally {
      await sync.shutdown();
      await manager.shutdown(5000);
    }
  }

  // 2) 7 组环境隔离与旧观测回放对照
  const src = buildRemoteTrajectorySourceId('shared-iso');
  for (const mode of ['other-environment', 'other-account', 'other-execution', 'other-time', 'other-source', 'older', 'second-slot']) {
    const { dir } = await createSandbox(t, `gb-f06-iso-${mode}-`);
    let manager = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'absent') });
    try {
      for (const i of [0, 1, 2]) {
        const last = i === 2;
        const env = `ssh:${i === 0 ? 'C' : (last && mode === 'other-environment' ? 'D' : 'B')}`;
        const execution = last && mode === 'other-execution' ? 'Y' : 'X';
        const gen = last && mode === 'second-slot' ? 2 : 1;
        const source = last && mode === 'other-source' ? buildRemoteTrajectorySourceId('shared-iso-2') : src;
        await manager.ingestRemoteUsageBatch([{
          event_key: buildRemoteEventKey(source, gen, execution, env),
          source_id: source,
          trajectory_id: last && mode === 'other-source' ? 'shared-iso-2' : 'shared-iso',
          generation_index: gen,
          environment_kind: 'ssh',
          environment_id: env,
          source_observed_at: sec * 1000 + (last && mode === 'older' ? 0 : i + 1) * 1000,
          timestamp_seconds: sec + (last && mode === 'other-time' ? 30 : 0),
          account_confidence: 'observed',
          account_id: last && mode === 'other-account' ? 'z' : 'b',
          model: 'gemini-3.1-pro',
          input_tokens: 300,
          output_tokens: last ? 40 : 20,
          cached_tokens: 0,
          total_tokens: last ? 340 : 320,
          execution,
        }], []);
      }
      const expected = mode === 'older' ? [1, 320] : [2, 660];
      const before = (await manager.getUsageSummary(true)).all_time.totals;
      assert.deepEqual([before.request_count, before.total_tokens], expected, `${mode}: before reopen`);
      await manager.shutdown(5000);
      manager = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'absent') });
      const after = (await manager.getUsageSummary(true)).all_time.totals;
      assert.deepEqual([after.request_count, after.total_tokens], expected, `${mode}: after reopen`);
    } finally {
      await manager.shutdown(5000);
    }
  }
});

test('F08 & F09: 同轮多 SSH 别名去重保留关联（含三别名与轮间重启）及同毫秒观测内存/SQLite 重启一致', async (t) => {
  const sec = 1_770_100_000;

  // 1) F08: 同轮 2/3 个别名采集后，后续任意别名修订用量或缺失 executionId 均不重复记账
  for (const [order, restartBetween] of [
    ['BC+B', false],
    ['BC+C', false],
    ['CB+B', false],
    ['CB+C', false],
    ['BC+b', false],
    ['BC+c', false],
    ['CB+b', false],
    ['CB+c', false],
    ['BCD+b', false],
    ['BC+B', true],
    ['BC+b', true],
  ]) {
    const { dir } = await createSandbox(t, `gb-f08-${order}-${restartBetween ? 'r' : 'c'}-`);
    const rounds = order.split('+');
    let active = [];
    let manager;
    let sync;
    const open = () => {
      manager = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'empty') });
      sync = new RemoteUsageSyncCoordinator({
        stateDir: dir,
        getTargets: () => active,
        includeQuotaInIdentityProbe: false,
        ledger: {
          receipts: (o) => manager.getSyncReceipts(o),
          save: (events, o) => manager.ingestRemoteUsageBatch(events, o?.receipts ?? []),
        },
      });
    };
    const close = async () => {
      await sync.shutdown();
      await manager.shutdown(5000);
    };
    const read = async () => {
      const sum = await manager.getUsageSummary(true);
      const page = await manager.getUsageEvents('all', '', 0, 50, sum.snapshot_id);
      return {
        n: sum.all_time.totals.request_count,
        total: sum.all_time.totals.total_tokens,
        usd: sum.all_time.estimated_usd,
        pageTokens: page.rows.map((r) => r.total_tokens),
      };
    };
    open();
    try {
      let lastBefore = null;
      for (const [idx, round] of rounds.entries()) {
        if (idx > 0 && restartBetween) {
          await close();
          open();
        }
        active = [...round].map((letter) => {
          const env = letter.toUpperCase();
          const hostLabel = `box-${env}`;
          const environmentId = buildRemoteEnvironmentId(hostLabel);
          const outputTokens = idx === rounds.length - 1 ? 40 : 20;
          const rpcClient = {
            getUserStatus: async () => ({ ok: true, data: { email: 'b@example.invalid' } }),
            getAllCascadeTrajectories: async () => ({
              ok: true,
              data: [{ cascadeId: 'one', trajectoryId: 'same-copy', stepCount: 1, lastModifiedTime: { seconds: sec + idx + 20 } }],
            }),
            getGeneratorMetadata: async (_cid, offset) => ({
              ok: true,
              data: offset
                ? []
                : [{
                    ...(letter === env ? { executionId: 'shared-X' } : {}),
                    stepIndices: [0],
                    createdAt: { seconds: sec + 10 },
                    model: 'gemini-3.1-pro',
                    usage: { inputTokens: 300, outputTokens },
                  }],
              complete: true,
              nextOffset: 1,
            }),
            getTrajectorySteps: async () => ({ ok: true, data: [], complete: true, nextOffset: 0 }),
          };
          return { environmentId, hostLabel, remoteKey: hostLabel, rpcClient, state: 'connected', email: 'b@example.invalid' };
        });
        const r = await sync.syncNow({ nowMs: (sec + 100 + idx * 60) * 1000 });
        assert.equal(r.ok, true);
        assert.ok(r.eventsSaved >= 1);
        const snap = await read();
        const expected = idx === rounds.length - 1 ? 340 : 320;
        assert.equal(snap.n, 1, `F08 ${order}[${idx}]: request_count`);
        assert.equal(snap.total, expected, `F08 ${order}[${idx}]: total_tokens`);
        assert.deepEqual(snap.pageTokens, [expected]);
        lastBefore = snap;
      }
      await close();
      open();
      const after = await read();
      const ins = await manager.getInsightsSummary({ range: 'all', force: true });
      const ann = await manager.getAnnualReport({ year: 'all_time', force: true });
      assert.equal(after.n, 1, `F08 ${order}: reopen request_count`);
      assert.equal(after.total, 340, `F08 ${order}: reopen total_tokens`);
      assert.equal(after.usd, lastBefore.usd, `F08 ${order}: reopen usd`);
      assert.equal(ins.meta.total_tokens, 340);
      assert.equal(ann.totals.total_tokens, 340);
    } finally {
      await close();
    }
  }

  // 2) F09: 同毫秒混合到达（一方有 executionId、另一方缺 executionId），4 组顺序下重启前后数值/金额/明细/报表完全一致
  for (const order of ['C+B+Cb', 'B+C+Bc', 'C+B+bC', 'B+C+cB']) {
    const { dir } = await createSandbox(t, `gb-f09-${order}-`);
    const rounds = order.split('+');
    let active = [];
    let manager;
    let sync;
    const open = () => {
      manager = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'empty') });
      sync = new RemoteUsageSyncCoordinator({
        stateDir: dir,
        getTargets: () => active,
        includeQuotaInIdentityProbe: false,
        ledger: {
          receipts: (o) => manager.getSyncReceipts(o),
          save: (events, o) => manager.ingestRemoteUsageBatch(events, o?.receipts ?? []),
        },
      });
    };
    const close = async () => {
      await sync.shutdown();
      await manager.shutdown(5000);
    };
    const read = async () => {
      const sum = await manager.getUsageSummary(true);
      const page = await manager.getUsageEvents('all', '', 0, 50, sum.snapshot_id);
      return {
        n: sum.all_time.totals.request_count,
        total: sum.all_time.totals.total_tokens,
        usd: sum.all_time.estimated_usd,
        pageTokens: page.rows.map((r) => r.total_tokens),
      };
    };
    open();
    try {
      let lastBefore = null;
      for (const [idx, round] of rounds.entries()) {
        active = [...round].map((letter) => {
          const env = letter.toUpperCase();
          const hostLabel = `box-${env}`;
          const environmentId = buildRemoteEnvironmentId(hostLabel);
          const outputTokens = letter !== env && idx === rounds.length - 1 ? 40 : 20;
          const rpcClient = {
            getUserStatus: async () => ({ ok: true, data: { email: 'b@example.invalid' } }),
            getAllCascadeTrajectories: async () => ({
              ok: true,
              data: [{ cascadeId: 'one', trajectoryId: 'same-copy', stepCount: 1, lastModifiedTime: { seconds: sec + idx + 20 } }],
            }),
            getGeneratorMetadata: async (_cid, offset) => ({
              ok: true,
              data: offset
                ? []
                : [{
                    ...(letter === env ? { executionId: 'shared-X' } : {}),
                    stepIndices: [0],
                    createdAt: { seconds: sec + 10 },
                    model: 'gemini-3.1-pro',
                    usage: { inputTokens: 300, outputTokens },
                  }],
              complete: true,
              nextOffset: 1,
            }),
            getTrajectorySteps: async () => ({ ok: true, data: [], complete: true, nextOffset: 0 }),
          };
          return { environmentId, hostLabel, remoteKey: hostLabel, rpcClient, state: 'connected', email: 'b@example.invalid' };
        });
        const r = await sync.syncNow({ nowMs: (sec + 100 + idx * 60) * 1000 });
        assert.equal(r.ok, true);
        lastBefore = await read();
        assert.equal(lastBefore.n, 1, `F09 ${order}[${idx}]: request_count`);
      }
      await close();
      open();
      const after = await read();
      const ins = await manager.getInsightsSummary({ range: 'all', force: true });
      const ann = await manager.getAnnualReport({ year: 'all_time', force: true });
      assert.equal(after.n, 1, `F09 ${order}: reopen request_count`);
      assert.equal(after.total, lastBefore.total, `F09 ${order}: reopen total must match before`);
      assert.deepEqual(after.pageTokens, [lastBefore.total], `F09 ${order}: reopen page must match`);
      assert.equal(after.usd, lastBefore.usd, `F09 ${order}: reopen usd must match`);
      assert.equal(ins.meta.total_tokens, lastBefore.total);
      assert.equal(ann.totals.total_tokens, lastBefore.total);
    } finally {
      await close();
    }
  }
});

test('F10 & F11: 先缺 executionId 后多别名同轮补齐零双计，及同槽位多执行候选歧义重启前后一致', async (t) => {
  const sec = 1_770_100_000;

  // 1) F10: 先缺 ID 后由 2/3 个别名同轮补齐（含轮间重启与恒定/修订用量）
  for (const [order, restartBetween] of [
    ['b+BC', false],
    ['b+CB', false],
    ['c+BC', false],
    ['c+CB', false],
    ['b+BCD', false],
    ['d+BCD', false],
    ['b+DCB', false],
    ['b+BC+b', false],
    ['b+BC', true],
    ['d+BCD', true],
  ]) {
    const { dir } = await createSandbox(t, `gb-f10-${order}-${restartBetween ? 'r' : 'c'}-`);
    const rounds = order.split('+');
    let active = [];
    let manager;
    let sync;
    const open = () => {
      manager = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'empty') });
      sync = new RemoteUsageSyncCoordinator({
        stateDir: dir,
        getTargets: () => active,
        includeQuotaInIdentityProbe: false,
        ledger: {
          receipts: (o) => manager.getSyncReceipts(o),
          save: (events, o) => manager.ingestRemoteUsageBatch(events, o?.receipts ?? []),
        },
      });
    };
    const close = async () => {
      await sync.shutdown();
      await manager.shutdown(5000);
    };
    const read = async () => {
      const sum = await manager.getUsageSummary(true);
      const page = await manager.getUsageEvents('all', '', 0, 50, sum.snapshot_id);
      return {
        n: sum.all_time.totals.request_count,
        total: sum.all_time.totals.total_tokens,
        usd: sum.all_time.estimated_usd,
        pageTokens: page.rows.map((r) => r.total_tokens),
      };
    };
    open();
    try {
      let lastBefore = null;
      for (const [idx, round] of rounds.entries()) {
        if (idx > 0 && restartBetween) {
          await close();
          open();
        }
        active = [...round].map((letter) => {
          const env = letter.toUpperCase();
          const hostLabel = `box-${env}`;
          const environmentId = buildRemoteEnvironmentId(hostLabel);
          const outputTokens = idx === rounds.length - 1 ? 40 : 20;
          const rpcClient = {
            getUserStatus: async () => ({ ok: true, data: { email: 'b@example.invalid' } }),
            getAllCascadeTrajectories: async () => ({
              ok: true,
              data: [{ cascadeId: 'one', trajectoryId: 'same-copy', stepCount: 1, lastModifiedTime: { seconds: sec + idx + 20 } }],
            }),
            getGeneratorMetadata: async (_cid, offset) => ({
              ok: true,
              data: offset
                ? []
                : [{
                    ...(letter === env ? { executionId: 'shared-X' } : {}),
                    stepIndices: [0],
                    createdAt: { seconds: sec + 10 },
                    model: 'gemini-3.1-pro',
                    usage: { inputTokens: 300, outputTokens },
                  }],
              complete: true,
              nextOffset: 1,
            }),
            getTrajectorySteps: async () => ({ ok: true, data: [], complete: true, nextOffset: 0 }),
          };
          return { environmentId, hostLabel, remoteKey: hostLabel, rpcClient, state: 'connected', email: 'b@example.invalid' };
        });
        const r = await sync.syncNow({ nowMs: (sec + 100 + idx * 60) * 1000 });
        assert.equal(r.ok, true);
        const snap = await read();
        const expected = idx === rounds.length - 1 ? 340 : 320;
        assert.equal(snap.n, 1, `F10 ${order}[${idx}]: request_count`);
        assert.equal(snap.total, expected, `F10 ${order}[${idx}]: total_tokens`);
        assert.deepEqual(snap.pageTokens, [expected]);
        lastBefore = snap;
      }
      await close();
      open();
      const after = await read();
      const ins = await manager.getInsightsSummary({ range: 'all', force: true });
      const ann = await manager.getAnnualReport({ year: 'all_time', force: true });
      assert.equal(after.n, 1, `F10 ${order}: reopen request_count`);
      assert.equal(after.total, 340, `F10 ${order}: reopen total_tokens`);
      assert.equal(after.usd, lastBefore.usd, `F10 ${order}: reopen usd`);
      assert.equal(ins.meta.total_tokens, 340);
      assert.equal(ann.totals.total_tokens, 340);
    } finally {
      await close();
    }
  }

  // 2) F11: 同槽位先后出现 X/Y 两个兼容执行 ID 后再缺失 ID，内存与 SQLite 重启前后严格一致且不污染明确执行
  for (const [pattern, diffTime, restartBetween] of [
    ['X_Y_', false, false],
    ['Y_X_', false, false],
    ['_XY_', false, false],
    ['XY_', false, false],
    ['X_YX_', false, false],
    ['X_Y_X', false, false],
    ['X_X_', false, false],
    ['X_Y_', false, true],
    ['X_Y_', true, false],
  ]) {
    const { dir } = await createSandbox(t, `gb-f11-${pattern}-${diffTime ? 'dt' : 'st'}-${restartBetween ? 'r' : 'c'}-`);
    const rounds = [...pattern];
    let active = [];
    let manager;
    let sync;
    const open = () => {
      manager = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'empty') });
      sync = new RemoteUsageSyncCoordinator({
        stateDir: dir,
        getTargets: () => active,
        includeQuotaInIdentityProbe: false,
        ledger: {
          receipts: (o) => manager.getSyncReceipts(o),
          save: (events, o) => manager.ingestRemoteUsageBatch(events, o?.receipts ?? []),
        },
      });
    };
    const close = async () => {
      await sync.shutdown();
      await manager.shutdown(5000);
    };
    const read = async () => {
      const sum = await manager.getUsageSummary(true);
      const page = await manager.getUsageEvents('all', '', 0, 50, sum.snapshot_id);
      return {
        n: sum.all_time.totals.request_count,
        total: sum.all_time.totals.total_tokens,
        usd: sum.all_time.estimated_usd,
        pageTokens: page.rows.map((r) => r.total_tokens),
      };
    };
    open();
    try {
      let lastBefore = null;
      for (const [idx, letter] of rounds.entries()) {
        if (idx > 0 && restartBetween) {
          await close();
          open();
        }
        const hostLabel = 'box-B';
        const environmentId = buildRemoteEnvironmentId(hostLabel);
        const outputTokens = letter === 'X' ? 20 : letter === 'Y' ? 70 : idx === rounds.length - 1 ? 40 : 20;
        const rpcClient = {
          getUserStatus: async () => ({ ok: true, data: { email: 'b@example.invalid' } }),
          getAllCascadeTrajectories: async () => ({
            ok: true,
            data: [{ cascadeId: 'one', trajectoryId: 'same-copy', stepCount: 1, lastModifiedTime: { seconds: sec + idx + 20 } }],
          }),
          getGeneratorMetadata: async (_cid, offset) => ({
            ok: true,
            data: offset
              ? []
              : [{
                  ...(letter !== '_' ? { executionId: letter } : {}),
                  stepIndices: [0],
                  createdAt: { seconds: sec + 10 + (diffTime && letter === 'Y' ? 5 : 0) },
                  model: 'gemini-3.1-pro',
                  usage: { inputTokens: 300, outputTokens },
                }],
            complete: true,
            nextOffset: 1,
          }),
          getTrajectorySteps: async () => ({ ok: true, data: [], complete: true, nextOffset: 0 }),
        };
        active = [{ environmentId, hostLabel, remoteKey: hostLabel, rpcClient, state: 'connected', email: 'b@example.invalid' }];
        const r = await sync.syncNow({ nowMs: (sec + 100 + idx * 60) * 1000 });
        assert.equal(r.ok, true);
        lastBefore = await read();
      }
      await close();
      open();
      const after = await read();
      const ins = await manager.getInsightsSummary({ range: 'all', force: true });
      const ann = await manager.getAnnualReport({ year: 'all_time', force: true });
      assert.equal(after.n, lastBefore.n, `F11 ${pattern}: reopen request_count must match`);
      assert.equal(after.total, lastBefore.total, `F11 ${pattern}: reopen total_tokens must match`);
      assert.equal(after.usd, lastBefore.usd, `F11 ${pattern}: reopen usd must match`);
      assert.equal(ins.meta.total_tokens, lastBefore.total);
      assert.equal(ann.totals.total_tokens, lastBefore.total);
    } finally {
      await close();
    }
  }
});
