import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import ts from 'typescript';

import { UsageStatsManager } from '../dist/usage.js';
import { UsageLedger } from '../dist/usage-ledger.js';
import {
  buildInsightEventIndexSelectQuery,
  ensureEventIndexSchema,
  EVENT_INDEX_SCHEMA_VERSION,
  hasRequiredEventIndexColumns,
  isEventIndexCurrent,
} from '../dist/usage-aggregate.js';
import { buildRemoteEventKey } from '../dist/remote-observation-store.js';
import { AccountsManager } from '../dist/accounts.js';
import { AccountSwitchService, DatabaseTransaction } from '../dist/account-switch.js';

const rootDir = fileURLToPath(new URL('..', import.meta.url));

async function importTranspiledTs(relPath) {
  const source = await readFile(join(rootDir, relPath), 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  return import(`data:text/javascript;base64,${Buffer.from(transpiled, 'utf8').toString('base64')}`);
}

test('B07-02: 未登记离线无点 user@host SSH 历史明细在遮挡 JSON/CSV 最终字节中彻底消失，计数保持精确', async () => {
  const csvMod = await importTranspiledTs('windows/app/src/lib/csv.ts');
  const {
    createUsageExportMask,
    createUsageExportRedactionState,
    redactUsageExport,
    buildUsageEventsCsv,
  } = csvMod;

  // 注册列表中刻意不包含历史离线 SSH 身份和无点主机名
  const maskText = createUsageExportMask(
    [{ id: 'acc-known', email: 'known-active@example.invalid', name: 'KnownActive' }],
    'all',
  );

  const syntheticUnregisteredRow = {
    id: 'evt-unreg-ssh-1',
    timestamp: '2026-11-28T08:15:00Z',
    environment_id: 'ssh:offline999999',
    environment_kind: 'ssh',
    environment_label: 'sshdeploy@gpuhost',
    hostLabel: 'sshdeploy@gpuhost',
    account_id: 'acc-offline-9',
    account_email: 'hidden-remote@example.invalid',
    account_confidence: 'observed',
    model: 'claude-sonnet-4-6',
    displayName: 'Claude Sonnet 4.6',
    input_tokens: 1000,
    cached_tokens: 400,
    cache_write_tokens: 100,
    output_tokens: 250,
    total_tokens: 1750,
    estimated_usd: 0.0125,
    priced: true,
    trajectory_id: 'traj-secret-sshdeploy@gpuhost',
  };

  const state = createUsageExportRedactionState();
  const redactedMeta = redactUsageExport(
    {
      period: '30d',
      environmentId: 'ssh:offline999999',
      accountId: 'acc-offline-9',
      scope: 'sshdeploy@gpuhost · 近期请求明细',
      scanScopeDescription: 'SSH host sshdeploy@gpuhost (/home/demo/work)',
      total: 1,
    },
    maskText,
    state,
  );
  const redactedRow = redactUsageExport(syntheticUnregisteredRow, maskText, state);
  const jsonBytes = JSON.stringify({ ...redactedMeta, rows: [redactedRow] });
  const parsedJson = JSON.parse(jsonBytes);

  for (const forbidden of ['sshdeploy', 'gpuhost', 'hidden-remote@example.invalid', 'offline999999', 'acc-offline-9']) {
    assert.ok(!jsonBytes.includes(forbidden), `JSON 导出字节泄露敏感标识 ${forbidden}: ${jsonBytes}`);
  }
  assert.equal(parsedJson.total, 1);
  assert.equal(parsedJson.rows.length, 1);
  assert.equal(parsedJson.rows[0].total_tokens, 1750);

  const csvBytes = buildUsageEventsCsv({
    rows: [syntheticUnregisteredRow],
    period: '30d',
    environmentId: 'ssh:offline999999',
    accountId: 'acc-offline-9',
    maskAccountText: maskText,
  });
  for (const forbidden of ['sshdeploy', 'gpuhost', 'hidden-remote@example.invalid', 'offline999999', 'acc-offline-9']) {
    assert.ok(!csvBytes.includes(forbidden), `CSV 导出字节泄露敏感标识 ${forbidden}: ${csvBytes}`);
  }
  const csvLines = csvBytes.replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  assert.equal(csvLines.length, 2, 'CSV 必须包含表头与 1 条数据行');
  assert.ok(csvLines[1].includes(',1000,400,100,250,1750,'), `CSV Token 计数应保持精确: ${csvLines[1]}`);

  const swiftUsageLogSrc = await readFile(join(rootDir, 'native/UsageLog.swift'), 'utf8');
  assert.match(swiftUsageLogSrc, /@\[A-Za-z0-9\]\[A-Za-z0-9\._-\]\*/, 'macOS UsageLog.swift 自由文本正则须同步覆盖无点 user@host');
});

test('B07-03: SSH 同键冲突观测（异账号异 Token）在 A→B 与 B→A 两种顺序下均独立保留，总额与归属不随顺序漂移', async (t) => {
  const runOrder = async (order) => {
    const dir = await mkdtemp(join(tmpdir(), 'gb-b0703-'));
    const manager = new UsageStatsManager({ stateDir: dir, geminiDir: join(dir, 'gemini') });
    t.after(async () => {
      await manager.shutdown();
    });
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

    const nowSec = Math.floor(Date.now() / 1000) - 600;
    const sharedKey = buildRemoteEventKey('remote-src-shared', 0, 'exec-shared-1', 'ssh:env-a');
    const eventA = {
      event_key: sharedKey,
      source_id: 'remote-src-shared',
      trajectory_id: 'traj-shared-1',
      generation_index: 0,
      execution: 'exec-shared-1',
      source_observed_at: Date.now() - 2000,
      timestamp_seconds: nowSec,
      environment_kind: 'ssh',
      environment_id: 'ssh:env-a',
      environment_label: 'host-a.example.invalid',
      account_id: 'acc-a',
      account_email: 'acct-a@example.invalid',
      account_confidence: 'observed',
      model: 'claude-sonnet-4-6',
      input_tokens: 100,
      output_tokens: 20,
      cached_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 120,
    };
    const eventB = {
      event_key: sharedKey,
      source_id: 'remote-src-shared',
      trajectory_id: 'traj-shared-1',
      generation_index: 0,
      execution: 'exec-shared-1',
      source_observed_at: Date.now() - 1000,
      timestamp_seconds: nowSec,
      environment_kind: 'ssh',
      environment_id: 'ssh:env-b',
      environment_label: 'host-b.example.invalid',
      account_id: 'acc-b',
      account_email: 'acct-b@example.invalid',
      account_confidence: 'observed',
      model: 'claude-sonnet-4-6',
      input_tokens: 300,
      output_tokens: 20,
      cached_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 320,
    };
    const sameHostAliasDup = {
      ...eventA,
      environment_id: 'ssh:env-a-alias',
      environment_label: 'host-a-alias.example.invalid',
    };

    const sequence = order === 'AB' ? [eventA, sameHostAliasDup, eventB] : [eventB, eventA, sameHostAliasDup];
    for (const ev of sequence) {
      await manager.ingestRemoteUsageBatch([ev], []);
    }

    const summaryAll = await manager.getUsageSummary(true);
    const summaryA = await manager.getUsageSummary(true, 'acc-a');
    const summaryB = await manager.getUsageSummary(true, 'acc-b');
    const ledgerDb = new DatabaseSync(join(dir, 'usage-ledger-v2.sqlite'), { readOnly: true });
    let totalRows = 0;
    try {
      totalRows = Number(ledgerDb.prepare('SELECT COUNT(*) AS n FROM events').get()?.n ?? 0);
    } finally {
      ledgerDb.close();
    }
    return {
      totalRows,
      allTokens: summaryAll.last_30_days.totals.total_tokens,
      tokensA: summaryA.last_30_days.totals.total_tokens,
      tokensB: summaryB.last_30_days.totals.total_tokens,
    };
  };

  const ab = await runOrder('AB');
  const ba = await runOrder('BA');
  assert.equal(ab.totalRows, 2, `A→B 应对同账号别名去重并保留 2 条冲突归属记录，实得 ${ab.totalRows}`);
  assert.equal(ba.totalRows, 2, `B→A 应对同账号别名去重并保留 2 条冲突归属记录，实得 ${ba.totalRows}`);
  assert.equal(ab.tokensA, 120);
  assert.equal(ba.tokensA, 120);
  assert.equal(ab.tokensB, 320);
  assert.equal(ba.tokensB, 320);
  assert.equal(ab.allTokens, 440);
  assert.equal(ba.allTokens, 440);
});

test('B07-04: 切号事务真实双实例锁竞争拒绝后发者，且 SQLite COMMIT 已落盘后抛错仍保持账本与索引一致', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gb-b0704-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const stateDir = join(root, 'state');
  const profile = join(root, 'profile');
  const dbDir = join(profile, 'User', 'globalStorage');
  await mkdir(stateDir, { recursive: true });
  await mkdir(dbDir, { recursive: true });
  const dbPath = join(dbDir, 'state.vscdb');
  const seedDb = new DatabaseSync(dbPath);
  seedDb.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);');
  seedDb.close();

  const keychainMap = new Map([['gemini:antigravity', 'initial-keychain-pass']]);
  const keychain = {
    async readPassword(service, account) {
      return keychainMap.get(`${service}:${account}`) ?? null;
    },
    async writePassword(service, account, password) {
      keychainMap.set(`${service}:${account}`, password);
    },
    async deletePassword(service, account) {
      keychainMap.delete(`${service}:${account}`);
    },
  };

  const manager = new AccountsManager(stateDir);
  const acc1 = await manager.upsertAccount({
    id: 'acc-b0704-1',
    email: 'b0704-1@example.invalid',
    name: 'First',
    token: { access_token: 'synthetic-access-1', refresh_token: '1//synthetic-refresh-1', expires_in: 3600 },
  });
  const acc2 = await manager.upsertAccount({
    id: 'acc-b0704-2',
    email: 'b0704-2@example.invalid',
    name: 'Second',
    token: { access_token: 'synthetic-access-2', refresh_token: '1//synthetic-refresh-2', expires_in: 3600 },
  });

  // 1) 双实例锁竞争：实例 1 持锁停留在数据库提交阶段，实例 2 发起切换必须被锁拒绝
  let releaseFirstCommit;
  const firstEnteredCommit = new Promise(resolve => {
    releaseFirstCommit = resolve;
  });
  let unblockFirstCommit;
  const holdFirstCommit = new Promise(resolve => {
    unblockFirstCommit = resolve;
  });

  const svc1 = new AccountSwitchService(manager, {
    stateDir,
    profile,
    keychain,
    isRunning: async () => false,
    databaseFactory: path => {
      const tx = new DatabaseTransaction(path);
      const origFinish = tx.finish.bind(tx);
      tx.finish = async commit => {
        if (commit) {
          releaseFirstCommit();
          await holdFirstCommit;
        }
        return origFinish(commit);
      };
      return tx;
    },
  });
  const svc2 = new AccountSwitchService(manager, {
    stateDir,
    profile,
    keychain,
    isRunning: async () => false,
  });

  const p1 = svc1.switchAccount(acc1.id);
  try {
    await firstEnteredCommit;
    await assert.rejects(() => svc2.switchAccount(acc2.id), /已有账号切换|正在进行|锁|busy|in progress|already/i);
  } finally {
    unblockFirstCommit();
    await p1.catch(() => {});
  }

  const indexAfterLock = await manager.loadIndex();
  assert.equal(indexAfterLock.current_account_id, acc1.id);

  // 2) SQLite 已 COMMIT 后丢失确认（finish(true) 提交后再抛错）
  const postCommitSvc = new AccountSwitchService(manager, {
    stateDir,
    profile,
    keychain,
    isRunning: async () => false,
    databaseFactory: path => {
      const tx = new DatabaseTransaction(path);
      const origFinish = tx.finish.bind(tx);
      tx.finish = async commit => {
        const res = await origFinish(commit);
        if (commit) {
          throw new Error('simulated post-commit ack lost');
        }
        return res;
      };
      return tx;
    },
  });

  try {
    await postCommitSvc.switchAccount(acc2.id);
  } catch (err) {
    assert.match(String(err?.message ?? err), /simulated post-commit ack lost/);
  }
  const journal = JSON.parse(await readFile(join(stateDir, 'account-switch-journal-stable.json'), 'utf8'));
  assert.ok(['complete', 'rolled-back'].includes(journal.status), `事务日志须收敛到明确终态，实得 ${journal.status}`);
});

test('B07-05: 混合结构 event_index（新版 schema 标记但物理缺列）冷只读安全回退不改写主库，写端自动补齐列', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-b0705-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const dbPath = join(dir, 'usage-ledger-v2.sqlite');
  const nowSec = Math.floor(Date.now() / 1000) - 3600;
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA user_version = 2;
    CREATE TABLE ledger_meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE events (
      event_key TEXT PRIMARY KEY,
      timestamp INTEGER NOT NULL,
      account_id TEXT,
      model TEXT NOT NULL,
      payload TEXT NOT NULL,
      source_observed_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE event_revisions (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event_key TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      payload TEXT NOT NULL
    );
    CREATE TABLE event_aliases (
      legacy_key TEXT PRIMARY KEY,
      event_key TEXT NOT NULL,
      created_seq INTEGER NOT NULL
    );
    CREATE TABLE rate_locks (
      event_key TEXT PRIMARY KEY,
      usd REAL,
      unit_price TEXT
    );
    CREATE TABLE rate_changes (
      version INTEGER PRIMARY KEY AUTOINCREMENT,
      min_seq INTEGER NOT NULL
    );
    CREATE TABLE snapshot_pins (
      snapshot_id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL,
      expires INTEGER NOT NULL
    );
    CREATE TABLE event_index (
      event_key TEXT PRIMARY KEY,
      last_seq INTEGER NOT NULL,
      timestamp INTEGER NOT NULL,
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
      is_synthetic INTEGER NOT NULL DEFAULT 0
    );
  `);

  const payload = JSON.stringify({
    event_key: 'evt-mixed-1',
    timestamp_seconds: nowSec,
    account_id: 'acc-mixed',
    account_email: 'mixed@example.invalid',
    account_confidence: 'observed',
    environment_kind: 'local',
    environment_id: 'local',
    model: 'claude-sonnet-4-6',
    input_tokens: 500,
    output_tokens: 150,
    cached_tokens: 0,
    cache_write_tokens: 0,
    total_tokens: 650,
    trajectory_id: 'traj-mixed-1',
    generation_index: 0,
  });
  db.prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?)').run('evt-mixed-1', nowSec, 'acc-mixed', 'claude-sonnet-4-6', payload, Date.now());
  db.prepare('INSERT INTO event_revisions (event_key, timestamp, payload) VALUES (?, ?, ?)').run('evt-mixed-1', nowSec, payload);
  db.prepare('INSERT INTO event_index VALUES (?,1,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,?,?,?,0)').run(
    'evt-mixed-1', nowSec, 'acc-mixed', 'mixed@example.invalid', 'mixed@example.invalid', 'observed',
    'local', 'local', '', 'claude-sonnet-4-6', '', 500, 150, 0, 0, 650, 'src-mixed', 'conv.pb', '',
  );
  db.prepare('INSERT INTO ledger_meta VALUES (?, ?)').run('event_index_schema', EVENT_INDEX_SCHEMA_VERSION);
  db.prepare('INSERT INTO ledger_meta VALUES (?, ?)').run('event_index_rev', '1');

  // 1) isEventIndexCurrent 必须因物理缺列返回 false，且兼容查询构造器也不崩
  assert.equal(hasRequiredEventIndexColumns(db), false);
  assert.equal(isEventIndexCurrent(db, 1), false);
  const query = buildInsightEventIndexSelectQuery({ hasRateLocks: true, conn: db });
  const rows = db.prepare(query.sql).all(...query.params);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].trajectory_id, '');
  db.close();

  // 2) 冷只读 Insights 与 Annual Report 查询不报 no such column，且主库文件字节不被改写
  const bytesBefore = await readFile(dbPath);
  const roLedger = new UsageLedger(dir);
  t.after(async () => {
    await roLedger.close(2000);
  });
  const insights = await roLedger.queryInsights({ range: '30d', locale: 'en' });
  assert.equal(insights.meta.total_requests, 1, '混合结构冷读 Insights 应安全回退成功');
  const annual = await roLedger.queryAnnualReport({ year: new Date(nowSec * 1000).getFullYear(), locale: 'en' });
  assert.equal(annual.totals.total_requests, 1, '混合结构冷读 Annual Report 应安全回退成功');
  await roLedger.close(2000);
  const bytesAfter = await readFile(dbPath);
  assert.equal(Buffer.compare(bytesBefore, bytesAfter), 0, '只读冷查询不得改写混合结构主库字节');

  // 3) 写端 ensureEventIndexSchema 修复后补齐列并保持 user_version=2
  const rwDb = new DatabaseSync(dbPath);
  try {
    ensureEventIndexSchema(rwDb);
    assert.equal(hasRequiredEventIndexColumns(rwDb), true);
    const uv = rwDb.prepare('PRAGMA user_version').get();
    assert.equal(uv.user_version, 2);
  } finally {
    rwDb.close();
  }
});
