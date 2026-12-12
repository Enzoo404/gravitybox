import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { DatabaseSync } from 'node:sqlite';

import { UsageLedger } from '../dist/usage-ledger.js';
import { UsageStatsManager } from '../dist/usage.js';
import { RemoteUsageSyncCoordinator, syncRemoteSessionUsage } from '../dist/remote-usage-sync.js';
import { buildRemoteEventKey } from '../dist/remote-observation-store.js';
import { SshRemoteRpcClient } from '../dist/ssh-remote-rpc.js';
import { handleInsightsReadCommand } from '../dist/ipc/handlers/read-insights.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = dirname(__dirname);

function encodeVarint(raw) {
  let n = BigInt(raw);
  const out = [];
  while (n >= 128n) {
    out.push(Number(n & 127n) | 128);
    n >>= 7n;
  }
  out.push(Number(n));
  return Buffer.from(out);
}
function pbBytes(fieldNum, buf) {
  return Buffer.concat([encodeVarint(fieldNum * 8 + 2), encodeVarint(buf.length), buf]);
}
function pbVarint(fieldNum, val) {
  return Buffer.concat([encodeVarint(fieldNum * 8), encodeVarint(val)]);
}
function makeGenBlob({ model = 'gemini-3.1-pro', inputTokens = 100000, outputTokens = 20000, ts, executionId }) {
  const usage = pbBytes(
    1,
    Buffer.concat([
      pbBytes(19, Buffer.from(model)),
      pbBytes(4, Buffer.concat([pbVarint(2, inputTokens), pbVarint(3, outputTokens)])),
      pbBytes(9, pbBytes(4, pbVarint(1, ts))),
    ]),
  );
  return executionId ? Buffer.concat([usage, pbBytes(4, Buffer.from(executionId))]) : usage;
}

test('A1-01: SSH 同键冲突在归属已确认与归属未知两种模式下，同账本多轮换序、单机暂离再加入与重开 SQLite 均保持恒定', async (t) => {
  for (const firmMode of [true, false]) {
    const dir = await mkdtemp(join(tmpdir(), `gb-a1-order-${firmMode ? 'firm' : 'unknown'}-`));
    let ledger = new UsageLedger(dir);
    let sync = null;
    t.after(async () => {
      if (sync) await sync.shutdown();
      if (ledger) await ledger.close(3000);
    });
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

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
      [hostB], // A 暂离
      [hostA], // B 暂离、A 回归
      [hostB, hostA], // 双机再合流且反序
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
  const dir = await mkdtemp(join(tmpdir(), 'gb-a1-complex-'));
  let manager = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'gemini') });
  t.after(async () => {
    if (manager) await manager.shutdown(3000);
  });
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const nowSec = Math.floor(Date.now() / 1000) - 600;
  const baseObserved = Date.now() - 10_000;
  const srcId = 'remote-src-a1-complex';
  const sharedKey = buildRemoteEventKey(srcId, 0, 'exec-shared-a1', 'ssh:host-a');
  const emptyKeyA = buildRemoteEventKey(srcId, 0, '', 'ssh:host-a');

  // 1) 主机 B 先带着显式 execution 占住原键 sharedKey；主机 A 先带着空 execution 落库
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

  // 2) 主机 A 执行 ID 后补（进入冲突分流键），旧 emptyKeyA 必须被归并而非双计
  const evABackfilled = {
    ...evAEmpty,
    event_key: sharedKey,
    execution: 'exec-shared-a1',
    source_observed_at: baseObserved + 1000,
  };
  await manager.ingestRemoteUsageBatch([evABackfilled], []);

  // 3) 同机多 SSH 别名（ssh:host-a-alias）与反序 [evA, evB] 重放必须去重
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

  // 4) 主机 A 在冲突键上修订 Token（120 -> 150），不得分裂出第 3 条记录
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

  // 5) 重启 UsageStatsManager 后，汇总、洞察与年度回顾保持完全一致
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

test('A2-01: SSH getGeneratorMetadata 与 getTrajectorySteps 拒绝矛盾分页、未知嵌套与无效元素，且兼容合法 Proto3 空对象 {}', async () => {
  const makeRpc = (responder) =>
    new SshRemoteRpcClient({
      getContextId: () => 1,
      cdp: {
        evaluate: async (expression) =>
          runInNewContext(expression, {
            localStorage: { getItem: () => 'fixture' },
            fetch: async (_url, init) => ({
              ok: true,
              status: 200,
              json: async () => responder(JSON.parse(init.body)),
            }),
            AbortController,
            setTimeout,
            clearTimeout,
          }),
      },
    });

  // 1) getGeneratorMetadata: 合法 {} 允许完成；各类异常结构拒绝并允许下一轮普通同步补采
  const ts = Math.floor(Date.now() / 1000) - 60;
  const emptyOk = await makeRpc(() => ({})).getGeneratorMetadata('sample', 0);
  assert.equal(emptyOk.ok, true);
  assert.equal(emptyOk.complete, true);

  const invalidGenPayloads = [
    { generatorMetadata: [], hasMore: true },
    { generatorMetadata: [], nextOffset: 3 },
    { unexpectedObject: { records: [{}] } },
    { generatorMetadata: [null] },
    { generatorMetadata: [{}], nextOffset: 3, totalCount: 3 },
  ];
  for (const payload of invalidGenPayloads) {
    const reply = await makeRpc(() => payload).getGeneratorMetadata('sample', 0);
    assert.equal(reply.ok, false, `异常载荷应返回 ok=false: ${JSON.stringify(payload)}`);
    assert.equal(reply.reason, 'schema_mismatch');

    let calls = 0;
    const target = {
      remoteKey: 'remote',
      hostLabel: 'remote',
      environmentId: 'ssh:remote',
      state: 'connected',
      email: 'test@example.invalid',
      rpcClient: {
        getUserStatus: async () => ({ ok: true, data: { email: 'test@example.invalid' } }),
        getAllCascadeTrajectories: async () => ({
          ok: true,
          data: [{ cascadeId: 'sample', trajectoryId: 'sample', stepCount: 3, lastModifiedTime: { seconds: ts } }],
        }),
        getGeneratorMetadata: async () =>
          ++calls === 1
            ? reply
            : {
                ok: true,
                data: [
                  {
                    stepIndices: [0],
                    createdAt: { seconds: ts },
                    model: 'gemini-3.1-pro',
                    usage: { inputTokens: 100, outputTokens: 20 },
                  },
                ],
                complete: true,
                nextOffset: 1,
              },
        getTrajectorySteps: async () => ({ ok: true, data: [], complete: true }),
      },
    };
    const first = await syncRemoteSessionUsage({ target });
    assert.equal(first.receipts.length, 0, '异常响应不得落下完成回执');
    const receipts = Object.fromEntries(first.receipts.map((v) => [`${v.environment_id}::${v.source_id}`, v]));
    const normalRetry = await syncRemoteSessionUsage({ target, receipts });
    assert.equal(normalRetry.events.length, 1, `下一轮普通同步应自动补采: ${JSON.stringify(payload)}`);
  }

  // 2) getTrajectorySteps 对称路径验证
  const emptyStepsOk = await makeRpc(() => ({})).getTrajectorySteps('sample', 0);
  assert.equal(emptyStepsOk.ok, true);
  assert.equal(emptyStepsOk.complete, true);

  const invalidStepPayloads = [
    { steps: [], hasMore: true },
    { steps: [], nextStepOffset: 3 },
    { unexpectedObject: { records: [{}] } },
    { steps: [null] },
    { steps: [{}], nextStepOffset: 3, totalSteps: 3 },
  ];
  for (const payload of invalidStepPayloads) {
    const reply = await makeRpc(() => payload).getTrajectorySteps('sample', 0);
    assert.equal(reply.ok, false, `异常步骤载荷应返回 ok=false: ${JSON.stringify(payload)}`);
    assert.equal(reply.reason, 'schema_mismatch');
  }

  // 3) 第二页出现异常时保留第一页已确认游标，不推进到矛盾偏移并标记 incomplete
  let pageCall = 0;
  const partialGen = await makeRpc(() => {
    pageCall++;
    if (pageCall === 1) {
      return {
        generatorMetadata: [{ executionId: 'e1', stepIndices: [0], chatModel: { model: 'gemini-3.1-pro' } }],
        nextOffset: 1,
        hasMore: true,
      };
    }
    return { generatorMetadata: [], nextOffset: 5 };
  }).getGeneratorMetadata('sample-p2', 0);
  assert.equal(partialGen.ok, true);
  assert.equal(partialGen.complete, false);
  assert.equal(partialGen.partialReason, 'schema_mismatch');
  assert.equal(partialGen.nextOffset, 1);
});

test('A3-01: 扫描降级后立即失效洞察与年度报告成功缓存、阻止早发并发回填，且恢复后正常切回 complete', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-a3-cache-'));
  const root = join(dir, 'gemini');
  const conv = join(root, 'antigravity', 'conversations');
  await mkdir(conv, { recursive: true });
  const manager = new UsageStatsManager({ stateDir: join(dir, 'state'), geminiDir: root });
  t.after(async () => {
    await manager.shutdown(3000);
  });
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const ts = Math.floor(Date.now() / 1000) - 100;
  const goodDbPath = join(conv, 'good.db');
  const db = new DatabaseSync(goodDbPath);
  db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,metadata BLOB)');
  db.prepare('INSERT INTO gen_metadata VALUES(0,?)').run(makeGenBlob({ ts, executionId: 'a3-exec-1' }));
  db.close();

  // 1) 成功预热
  const ins1 = await manager.getInsightsSummary({ range: '30d', locale: 'en', force: false });
  const ann1 = await manager.getAnnualReport({ year: 'all_time', locale: 'en', force: false });
  assert.equal(ins1.data_availability, 'complete');
  assert.equal(ann1.data_availability, 'complete');

  // 2) 放入不可读数据库，强刷降级并清除缓存
  const badDbPath = join(conv, 'unreadable.db');
  await writeFile(badDbPath, Buffer.alloc(8192, 7));
  const insDegForce = await manager.getInsightsSummary({ range: '30d', locale: 'en', force: true });
  const annDegForce = await manager.getAnnualReport({ year: 'all_time', locale: 'en', force: true });
  assert.equal(insDegForce.data_availability, 'historical_only');
  assert.equal(annDegForce.data_availability, 'historical_only');

  // 3) 紧接着普通查询仍必须保持 historical_only，不得回命中旧成功缓存
  const insDegNormal = await manager.getInsightsSummary({ range: '30d', locale: 'en', force: false });
  const annDegNormal = await manager.getAnnualReport({ year: 'all_time', locale: 'en', force: false });
  assert.equal(insDegNormal.data_availability, 'historical_only');
  assert.equal(annDegNormal.data_availability, 'historical_only');

  // 4) 并发防回填：较早启动的成功查询尚未结束期间触发降级，其完成时不得回填旧成功缓存
  await rm(badDbPath, { force: true });
  await manager.getInsightsSummary({ range: '30d', locale: 'en', force: true });
  manager.insightsReportCache.clear();
  const origQueryInsights = manager.ledger.queryInsights.bind(manager.ledger);
  let releaseEarlyQuery;
  let earlyEnteredQuery;
  const earlyInQueryPromise = new Promise((r) => { earlyEnteredQuery = r; });
  let interceptFirst = true;
  manager.ledger.queryInsights = async (...args) => {
    if (interceptFirst) {
      interceptFirst = false;
      earlyEnteredQuery();
      await new Promise((r) => { releaseEarlyQuery = r; });
    }
    return origQueryInsights(...args);
  };
  try {
    const earlyPromise = manager.getInsightsSummary({ range: '30d', locale: 'en', force: false });
    await earlyInQueryPromise;
    await writeFile(badDbPath, Buffer.alloc(8192, 7));
    const degradedDuringRace = await manager.getInsightsSummary({ range: '30d', locale: 'en', force: true });
    assert.equal(degradedDuringRace.data_availability, 'historical_only');
    releaseEarlyQuery();
    await earlyPromise;
    assert.equal(manager.insightsReportCache.size, 0, '较早并发成功请求不得在降级后回填 insightsReportCache');
    const afterRaceNormal = await manager.getInsightsSummary({ range: '30d', locale: 'en', force: false });
    assert.equal(afterRaceNormal.data_availability, 'historical_only');
  } finally {
    manager.ledger.queryInsights = origQueryInsights;
  }

  // 5) 移除损坏库后强刷恢复为 complete
  await rm(badDbPath, { force: true });
  const insRec = await manager.getInsightsSummary({ range: '30d', locale: 'en', force: true });
  const annRec = await manager.getAnnualReport({ year: 'all_time', locale: 'en', force: true });
  assert.equal(insRec.data_availability, 'complete');
  assert.equal(annRec.data_availability, 'complete');

  // 6) 仅含未定价模型（历史价格未匹配但全部库可读）仍保持 complete
  const unpricedDbPath = join(conv, 'unpriced-model.db');
  const udb = new DatabaseSync(unpricedDbPath);
  udb.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,metadata BLOB)');
  udb.prepare('INSERT INTO gen_metadata VALUES(0,?)').run(
    makeGenBlob({ model: 'synthetic-unpriced-model-x', ts: ts + 10, executionId: 'a3-unpriced-1' }),
  );
  udb.close();
  const insUnpriced = await manager.getInsightsSummary({ range: '30d', locale: 'en', force: true });
  assert.equal(insUnpriced.data_availability, 'complete', '仅价格未匹配不得降级为 historical_only');
});

test('A4-01: 导出快照强绑定合约与双端客户端防无快照回退守卫', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-a4-snap-'));
  const root = join(dir, 'gemini');
  const conv = join(root, 'antigravity', 'conversations');
  await mkdir(conv, { recursive: true });
  const manager = new UsageStatsManager({ stateDir: join(dir, 'state'), geminiDir: root });
  t.after(async () => {
    await manager.shutdown(3000);
  });
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const ts = Math.floor(Date.now() / 1000) - 100;
  const dbPath = join(conv, 'snap.db');
  let db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,metadata BLOB)');
  db.prepare('INSERT INTO gen_metadata VALUES(0,?)').run(makeGenBlob({ ts, executionId: 'a4-exec-1' }));
  db.close();

  const report1 = await manager.getInsightsSummary({ range: '30d', locale: 'en', force: false });
  assert.ok(report1.snapshot_id);

  // 后台新入账
  db = new DatabaseSync(dbPath);
  db.prepare('INSERT INTO gen_metadata VALUES(1,?)').run(makeGenBlob({ ts: ts + 5, executionId: 'a4-exec-2' }));
  db.close();
  await manager.getInsightsSummary({ range: '30d', locale: 'en', force: true });

  // 绑定旧 snapshotId 仍严格导出旧预览金额，过期/不存在的 snapshotId 必须返回 snapshot_expired
  let pinnedReply;
  await handleInsightsReadCommand(
    'insights_poster_svg',
    { range: '30d', locale: 'en', kind: 'card', cardId: 'compute_value', showQrCode: false, snapshotId: report1.snapshot_id },
    (res) => { pinnedReply = res; },
    { usageManager: manager },
  );
  assert.equal(pinnedReply.ok, true);
  assert.match(pinnedReply.svg, /\$0\.44/);

  let expiredReply;
  await handleInsightsReadCommand(
    'insights_poster_svg',
    { range: '30d', locale: 'en', kind: 'card', cardId: 'compute_value', showQrCode: false, snapshotId: 'ins_expired_nonexistent' },
    (res) => { expiredReply = res; },
    { usageManager: manager },
  );
  assert.equal(expiredReply.ok, false);
  assert.equal(expiredReply.errorCode, 'snapshot_expired');

  // 源码守卫：macOS InsightDetailSheet、AnnualReportSheet 与 Windows AnnualReportModal 均强制带 snapshotId，绝不省略回退重查
  const detailSwift = await readFile(join(rootDir, 'native/InsightDetailSheet.swift'), 'utf8');
  assert.match(detailSwift, /guard let boundSnapshotId = snapshotId, !boundSnapshotId\.isEmpty else/);
  assert.match(detailSwift, /"snapshotId": boundSnapshotId/);
  assert.match(detailSwift, /func syncFromCommittedReport\(/);

  const pageSwift = await readFile(join(rootDir, 'native/InsightsPage.swift'), 'utf8');
  assert.match(pageSwift, /sheet\.syncFromCommittedReport\(/);
  assert.match(pageSwift, /sheet\.notifySnapshotRefreshFailed\(/);

  const annualSwift = await readFile(join(rootDir, 'native/AnnualReportSheet.swift'), 'utf8');
  assert.match(annualSwift, /guard let activeSnapId = reportSnapshotId, !activeSnapId\.isEmpty else/);

  const annualTsx = await readFile(join(rootDir, 'windows/app/src/sheets/AnnualReportModal.tsx'), 'utf8');
  assert.match(annualTsx, /if \(!committedSnapshotId\)/);
});

test('A5-01: Windows 导航 5→6 迁移覆盖 1.3.2 首次升级、二次启动与 1.4.0 预览版配置', async () => {
  const navSrc = await readFile(join(rootDir, 'windows/app/src/lib/navigation.ts'), 'utf8');
  // 编译/提取纯 JS 逻辑并校验与 Rust config.rs 一致
  const stripped = navSrc
    .replace(/import type[^;]+;\n?/g, '')
    .replace(/export interface[\s\S]*?\n\}\n/g, '')
    .replace(/: readonly PageKey\[\]/g, '')
    .replace(/as readonly string\[\]/g, '')
    .replace(/: PageKey\b/g, '')
    .replace(/: unknown\b/g, '')
    .replace(/: number\b/g, '')
    .replace(/: Record<number, number>/g, '')
    .replace(/: MigratedNavigationState/g, '')
    .replace(/value is PageKey/g, 'boolean')
    .replace(/:\s*boolean/g, '')
    .replace(/cfg:\s*Pick<UiConfig,[^>]+>/g, 'cfg')
    .replace(/\[rawLastPage\]!/g, '[rawLastPage]')
    .replace(/legacyMap\[rawLastPage\]!/g, 'legacyMap[rawLastPage]')
    .replace(/export const /g, 'const ')
    .replace(/export function /g, 'function ');
  const mod = runInNewContext(`${stripped}\n({ resolveMigratedNavigation, NAVIGATION_VERSION });`, {});

  const runNav = (cfg) => ({ ...mod.resolveMigratedNavigation(cfg) });

  // 1.3.2 首次升级：0..4 -> overview, accounts, usage, settings, about
  assert.deepEqual(runNav({ lastPage: 0 }), {
    page: 'overview', lastPage: 0, lastPageKey: 'overview', navigationVersion: 6, migrated: true,
  });
  assert.deepEqual(runNav({ lastPage: 2 }), {
    page: 'usage', lastPage: 2, lastPageKey: 'usage', navigationVersion: 6, migrated: true,
  });
  assert.deepEqual(runNav({ lastPage: 3 }), {
    page: 'settings', lastPage: 4, lastPageKey: 'settings', navigationVersion: 6, migrated: true,
  });
  assert.deepEqual(runNav({ lastPage: 4 }), {
    page: 'about', lastPage: 5, lastPageKey: 'about', navigationVersion: 6, migrated: true,
  });

  // 二次启动：navigationVersion === 6 不再二次映射
  assert.deepEqual(runNav({ lastPage: 3, lastPageKey: 'insights', navigationVersion: 6 }), {
    page: 'insights', lastPage: 3, lastPageKey: 'insights', navigationVersion: 6, migrated: false,
  });
  assert.deepEqual(runNav({ lastPage: 4, lastPageKey: 'settings', navigationVersion: 6 }), {
    page: 'settings', lastPage: 4, lastPageKey: 'settings', navigationVersion: 6, migrated: false,
  });

  // 1.4.0 预览版（无 navigationVersion 但 lastPage === 5）保留 About
  assert.deepEqual(runNav({ lastPage: 5 }), {
    page: 'about', lastPage: 5, lastPageKey: 'about', navigationVersion: 6, migrated: true,
  });

  // Rust config.rs 同步包含 navigationVersion = 6 迁移实现与单测
  const configRs = await readFile(join(rootDir, 'windows/app/src-tauri/src/config.rs'), 'utf8');
  assert.match(configRs, /const CURRENT_NAVIGATION_VERSION: u32 = 6;/);
  assert.match(configRs, /fn migrate_navigation\(cfg: &mut UiConfig\)/);
  assert.match(configRs, /fn migrates_legacy_five_page_navigation_to_six_pages_once\(/);
});
