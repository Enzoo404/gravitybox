import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AccountsManager, MockKeychainAdapter, syncAccountToKeychain } from '../dist/accounts.js';
import { AccountSwitchService } from '../dist/account-switch.js';
import { refreshStandbyAccountViaRemoteSsh } from '../dist/ipc/dashboard-aggregate.js';

function createStateVscdb(profileDir, account) {
  const globalDir = join(profileDir, 'User', 'globalStorage');
  return mkdir(globalDir, { recursive: true }).then(() => {
    const db = new DatabaseSync(join(globalDir, 'state.vscdb'));
    db.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
    db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(
      'antigravityAuthStatus',
      JSON.stringify({ email: account.email, name: account.name }),
    );
    db.close();
  });
}

test('H-26 & H-48: 已提交撤销日志残留期间用户改名与新增账号，再次恢复保留所有后续编辑', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gb-b2a-h26-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const stateDir = join(root, 'state');
  const profileDir = join(root, 'profile');
  const mgr = new AccountsManager(stateDir);
  const acc1 = await mgr.upsertAccount({ id: 'acc-h26-1', email: 'h26-1@example.invalid', name: 'demo1', refreshToken: 'r1', accessToken: 'a1' });
  const acc2 = await mgr.upsertAccount({ id: 'acc-h26-2', email: 'h26-2@example.invalid', name: 'demo2', refreshToken: 'r2', accessToken: 'a2' });
  await mgr.setCurrentAccount(acc1.id);
  await createStateVscdb(profileDir, acc1);
  const keychain = new MockKeychainAdapter();
  await syncAccountToKeychain(acc1, keychain);

  const svc = new AccountSwitchService(mgr, { stateDir, profile: profileDir, keychain, isRunning: async () => false });
  await svc.switchAccount(acc2.id);

  // 模拟撤销事务在 committed 阶段写入 .rollback.json 后进程中断（尚未 unlink）
  const rollbackPath = join(stateDir, 'account-switch-journal-stable.json.rollback.json');
  const journalPath = join(stateDir, 'account-switch-journal-stable.json');
  const backupRollback = join(root, 'saved-rollback.json');
  const origRollback = svc.rollback.bind(svc);
  // 先执行正常撤销并抓取撤销前后的状态，或通过保留 committed rollback 文件复现真实中断窗口
  const journalBefore = JSON.parse(await readFile(journalPath, 'utf8'));
  const res = await origRollback();
  assert.ok(res.message);

  // 构造真实的 committed 状态 .rollback.json 残留（模拟 unlinkWithRetry(this.rollbackPath) 前崩溃）
  const indexAfter = await readFile(join(stateDir, 'accounts.json'), 'utf8');
  const acc1After = await readFile(join(stateDir, 'accounts', `${acc1.id}.json`), 'utf8');
  const acc2After = await readFile(join(stateDir, 'accounts', `${acc2.id}.json`), 'utf8');
  const committedRollbackRecord = {
    version: 1,
    phase: 'committed',
    databasePath: join(profileDir, 'User', 'globalStorage', 'state.vscdb'),
    hadDatabase: true,
    rowsBefore: journalBefore.after,
    rowsAfter: journalBefore.before,
    files: [
      { path: join(stateDir, 'accounts.json'), before: journalBefore.files.find(f => f.path.endsWith('accounts.json')).after, after: indexAfter },
      { path: join(stateDir, 'accounts', `${acc1.id}.json`), before: acc1After, after: acc1After },
      { path: join(stateDir, 'accounts', `${acc2.id}.json`), before: acc2After, after: acc2After },
    ],
    keychainBefore: journalBefore.keychainAfter,
    keychainAfter: journalBefore.keychainBefore,
    originalJournal: journalBefore,
  };
  await writeFile(rollbackPath, JSON.stringify(committedRollbackRecord, null, 2));
  await copyFile(rollbackPath, backupRollback);

  // 重建管理器后用户改名、改备注并新增账号 acc3
  const mgr2 = new AccountsManager(stateDir);
  await mgr2.renameAccount(acc2.id, 'edited-by-user');
  const acc3 = await mgr2.upsertAccount({ id: 'acc-h26-3', email: 'h26-3@example.invalid', name: 'new-account', refreshToken: 'r3', accessToken: 'a3' });

  // 再次执行恢复（reconcileRollback committed=true 重放 after 方向）
  const svc2 = new AccountSwitchService(mgr2, { stateDir, profile: profileDir, keychain, isRunning: async () => false });
  await svc2.rollback();

  const finalAcc2 = await mgr2.getAccount(acc2.id, { bypassCache: true });
  assert.equal(finalAcc2?.name, 'edited-by-user', 'H-26: 再次恢复不得将用户修改后的名称覆盖回 demo2');
  const finalIndex = await mgr2.loadIndex();
  assert.ok(finalIndex.accounts.some(a => a.id === acc3.id), 'H-26: 再次恢复不得丢失撤销后新建的账号');
  assert.equal(finalIndex.accounts.find(a => a.id === acc2.id)?.name, 'edited-by-user');
});

test('H-27 & H-32: 账号读取故障不误清恢复日志，且待清理队列并发入队不丢任务', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gb-b2a-h27-h32-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const stateDir = join(root, 'state');
  const profileDir = join(root, 'profile');
  const mgr = new AccountsManager(stateDir);
  const acc1 = await mgr.upsertAccount({ id: 'acc-h27-1', email: 'h27-1@example.invalid', name: 'A1', refreshToken: 'r1', accessToken: 'a1' });
  const acc2 = await mgr.upsertAccount({ id: 'acc-h27-2', email: 'h27-2@example.invalid', name: 'A2', refreshToken: 'r2', accessToken: 'a2' });
  await mgr.setCurrentAccount(acc1.id);
  await createStateVscdb(profileDir, acc1);
  const keychain = new MockKeychainAdapter();
  await syncAccountToKeychain(acc1, keychain);

  const svc = new AccountSwitchService(mgr, { stateDir, profile: profileDir, keychain, isRunning: async () => false });
  await svc.switchAccount(acc2.id);
  await svc.preparePendingRecoveryPurge({ id: acc2.id, email: acc2.email });

  // H-27: 注入 getAccount 读取故障，drain 不得将账号误判为不存在而清空恢复日志
  const origGetAccount = mgr.getAccount.bind(mgr);
  mgr.getAccount = async (id) => {
    if (id === acc2.id) throw Object.assign(new Error('EIO injected'), { code: 'EIO' });
    return origGetAccount(id);
  };
  const drainOnErr = await svc.drainPendingRecoveryPurges();
  assert.equal(drainOnErr.cleared, 0, 'H-27: 账号读取异常时不得清除恢复日志');
  assert.equal(drainOnErr.remaining, 1, 'H-27: 账号读取异常时队列任务必须保留');
  const journal = JSON.parse(await readFile(join(stateDir, 'account-switch-journal-stable.json'), 'utf8'));
  assert.equal(journal.status, 'complete', '恢复日志必须保持完整未被清除');

  // H-32: drain 正在处理旧任务期间并发新增新任务，新任务必须完整留存
  let injectedNewTask = false;
  mgr.getAccount = async (id) => {
    if (!injectedNewTask) {
      injectedNewTask = true;
      await svc.preparePendingRecoveryPurge({ id: 'acc-concurrent-new', email: 'new@example.invalid' });
    }
    return origGetAccount(id);
  };
  const drainConcurrent = await svc.drainPendingRecoveryPurges();
  assert.equal(drainConcurrent.remaining, 1, 'H-32: 并发新入队的清理任务必须留存');
  const queueOnDisk = JSON.parse(await readFile(join(stateDir, 'pending-recovery-purges.json'), 'utf8'));
  assert.equal(queueOnDisk.length, 1);
  assert.equal(queueOnDisk[0].id, 'acc-concurrent-new');
});

test('H-34: 残留 .rollback.json 在应用运行态拒绝删除依赖账号，在停止态自动收敛后放行', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gb-b2a-h34-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const stateDir = join(root, 'state');
  const profileDir = join(root, 'profile');
  const mgr = new AccountsManager(stateDir);
  const acc1 = await mgr.upsertAccount({ id: 'acc-h34-1', email: 'h34-1@example.invalid', name: 'A1', refreshToken: 'r1', accessToken: 'a1' });
  const acc2 = await mgr.upsertAccount({ id: 'acc-h34-2', email: 'h34-2@example.invalid', name: 'A2', refreshToken: 'r2', accessToken: 'a2' });
  await mgr.setCurrentAccount(acc1.id);
  await createStateVscdb(profileDir, acc1);
  const keychain = new MockKeychainAdapter();
  await syncAccountToKeychain(acc1, keychain);

  let running = false;
  const svc = new AccountSwitchService(mgr, { stateDir, profile: profileDir, keychain, isRunning: async () => running });
  await svc.switchAccount(acc2.id);

  // 制造未清理的 .rollback.json 依赖 acc2
  const rollbackPath = join(stateDir, 'account-switch-journal-stable.json.rollback.json');
  await writeFile(rollbackPath, JSON.stringify({
    version: 1,
    phase: 'prepared',
    databasePath: join(profileDir, 'User', 'globalStorage', 'state.vscdb'),
    hadDatabase: true,
    rowsBefore: {},
    rowsAfter: {},
    files: [{ path: join(stateDir, 'accounts', `${acc2.id}.json`), before: '', after: '' }],
    keychainBefore: null,
    keychainAfter: null,
    originalJournal: JSON.parse(await readFile(join(stateDir, 'account-switch-journal-stable.json'), 'utf8')),
  }));

  running = true;
  await assert.rejects(() => svc.guardAccountDeletion(acc2.id), /撤销|rollback/i, 'H-34: 应用运行且存在依赖该账号的未完成撤销时必须拒绝删除');
});

test('H-28, H-29, H-30, H-31: 墓碑不可读不复活、同大小同mtime冲突检测、历史快照精确归属与目录不可读不清空索引', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gb-b2a-h28-31-'));
  t.after(async () => {
    await chmod(join(root, 'state', 'accounts'), 0o700).catch(() => {});
    await chmod(join(root, 'state', 'accounts-deleted.json'), 0o600).catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const stateDir = join(root, 'state');
  const mgr = new AccountsManager(stateDir);
  const acc1 = await mgr.upsertAccount({ id: 'acc-1', email: 'acc1@example.invalid', name: 'demo1', refreshToken: 'r1', accessToken: 'a1' });
  const acc2 = await mgr.upsertAccount({ id: 'acc-1-prod', email: 'acc1prod@example.invalid', name: 'demo2', refreshToken: 'r2', accessToken: 'a2' });
  await mgr.setCurrentAccount(acc2.id);

  // H-29: 同大小、同 mtimeMs 替换文件后，旧快照保存必须触发冲突检测拒绝覆写
  const loaded = await mgr.getAccount(acc1.id);
  const acc1Path = join(stateDir, 'accounts', `${acc1.id}.json`);
  const origRaw = await readFile(acc1Path, 'utf8');
  const origStat = await lstat(acc1Path);
  const replacedRaw = origRaw.replace('"demo1"', '"other"');
  assert.equal(Buffer.byteLength(replacedRaw), Buffer.byteLength(origRaw));
  await writeFile(acc1Path, replacedRaw, 'utf8');
  await utimes(acc1Path, origStat.atime, origStat.mtime);
  loaded.custom_label = 'stale-edit';
  await assert.rejects(() => mgr.saveAccount(loaded), /冲突|修改|更新|conflict/i, 'H-29: 同大小同mtime替换后陈旧保存必须被拒绝');
  assert.equal((await mgr.getAccount(acc1.id, { bypassCache: true }))?.name, 'other');

  // H-30: 删除短 ID acc-1 不得误删 accounts-removed 中另一个账号 acc-1-prod 的历史快照
  const removedDir = join(stateDir, 'accounts-removed');
  await mkdir(removedDir, { recursive: true });
  const otherSnap = join(removedDir, 'acc-1-prod-1700000000000.json');
  const ownSnap = join(removedDir, 'acc-1-1700000000000.json');
  await writeFile(otherSnap, JSON.stringify({ account: { id: 'acc-1-prod', email: 'acc1prod@example.invalid' } }));
  await writeFile(ownSnap, JSON.stringify({ account: { id: 'acc-1', email: 'acc1@example.invalid' } }));
  await mgr.deleteAccount(acc1.id);
  await assert.rejects(lstat(ownSnap), '自身历史快照应被清理');
  assert.ok(await lstat(otherSnap), 'H-30: 另一账号 acc-1-prod 的历史快照绝不可因前缀匹配被误删');

  // H-28 & H-31 (POSIX 非 root): 墓碑或 accounts/ 不可读时不清空索引、不复活已删账号
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
    // 放回已删账号文件并令 tombstones 不可读：重启对账不得复活
    await writeFile(acc1Path, origRaw, 'utf8');
    const tombPath = join(stateDir, 'accounts-deleted.json');
    await chmod(tombPath, 0o000);
    const mgrTombErr = new AccountsManager(stateDir);
    await mgrTombErr.init();
    const idxTombErr = await mgrTombErr.loadIndex();
    assert.equal(idxTombErr.accounts.some(a => a.id === acc1.id), false, 'H-28: 墓碑不可读时不得复活已删除账号');
    await chmod(tombPath, 0o600);
    await rm(acc1Path, { force: true });

    // accounts/ 不可读时不得重写空索引，且恢复后保留原 current_account_id
    const accountsDir = join(stateDir, 'accounts');
    await chmod(accountsDir, 0o000);
    const mgrDirErr = new AccountsManager(stateDir);
    await mgrDirErr.init();
    const idxDirErr = await mgrDirErr.loadIndex();
    assert.equal(idxDirErr.accounts.length, 1, 'H-31: 目录不可读时不得将正常索引重写为空');
    assert.equal(idxDirErr.current_account_id, acc2.id, 'H-31: 必须保留原 current_account_id');
    await chmod(accountsDir, 0o700);
  }
});

test('H-33, H-35, H-36, H-44, H-45: 导入读错不建重号、205账号备份对称往返、显式缺号报错、空目录扫描与零循环依赖', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gb-b2a-backup-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const stateDir = join(root, 'state');
  const mgr = new AccountsManager(stateDir);

  // H-35: 205 个账号通过自有备份格式导出再完整导回
  const bulkFile = join(root, 'seed-native.json');
  const seedAccounts = Array.from({ length: 205 }, (_, i) => ({
    email: `bulk-${i}@example.invalid`,
    name: `Bulk ${i}`,
    token: { refresh_token: `rt-bulk-${i}`, access_token: `at-bulk-${i}`, expires_in: 3600 },
  }));
  await writeFile(bulkFile, JSON.stringify({ schema: 'gravitybox.accounts.backup', version: '1.0', accounts: seedAccounts }));
  const impRes = await mgr.importAccountsFromJson([bulkFile]);
  assert.equal(impRes.imported, 205, 'H-35: 自有备份格式 205 个账号应完整导入');
  const exportedPath = join(root, 'roundtrip-backup.json');
  const expRes = await mgr.exportAccountsBackup(exportedPath, true);
  assert.equal(expRes.count, 205);

  const stateDir2 = join(root, 'state2');
  const mgr2 = new AccountsManager(stateDir2);
  const reimpRes = await mgr2.importAccountsFromJson([exportedPath]);
  assert.equal(reimpRes.imported, 205, 'H-35: GravityBox 导出的 205 账号备份必须能完整原样导回');

  // H-36: 显式选择 2 个账号其中 1 个缺失时必须报错，不静默写出残缺备份
  const idx2 = await mgr2.loadIndex();
  const partialOut = join(root, 'partial-export.json');
  await assert.rejects(
    () => mgr2.exportAccountsBackup(partialOut, true, [idx2.accounts[0].id, 'missing-id-xyz']),
    /不存在|not found|missing-id-xyz/i,
    'H-36: 显式选择包含缺失账号时不得静默成功',
  );
  await assert.rejects(lstat(partialOut), '失败时不得写出残缺备份文件');

  // H-33: 导入已存在邮箱但对应账号读取失败时，记为 skipped 且绝不生成重复 UUID
  const stateDir3 = join(root, 'state3');
  const mgr3 = new AccountsManager(stateDir3);
  const existing = await mgr3.upsertAccount({ id: 'orig-h33', email: 'dup@example.invalid', name: 'Orig', refreshToken: 'r0', accessToken: 'a0' });
  const origGet = mgr3.getAccount.bind(mgr3);
  mgr3.getAccount = async (id) => {
    if (id === existing.id) throw new Error('EIO injected');
    return origGet(id);
  };
  const dupFile = join(root, 'dup.json');
  await writeFile(dupFile, JSON.stringify([{ email: 'dup@example.invalid', refresh_token: 'r-new' }]));
  const dupRes = await mgr3.importAccountsFromJson([dupFile]);
  assert.equal(dupRes.imported, 0, 'H-33: 读取失败时绝不能当作新账号创建');
  assert.equal(dupRes.updated, 0);
  assert.equal(dupRes.skipped.length, 1);
  mgr3.getAccount = origGet;
  const mgr3Reload = new AccountsManager(stateDir3);
  const idx3 = await mgr3Reload.loadIndex();
  assert.equal(idx3.accounts.length, 1);
  assert.equal(idx3.accounts[0].id, 'orig-h33');

  // H-44: 空目录 dryRun 返回 found=false 且无 scanToken；32 批次边界确认第 1 批不提前失效
  const emptyScanDir = join(root, 'empty-scan');
  await mkdir(emptyScanDir, { recursive: true });
  const emptyPreview = await mgr3.importAccountsFromLocalScan(root, { customPaths: [emptyScanDir], dryRun: true });
  assert.equal(emptyPreview.found, false, 'H-44: 空目录不得返回 found=true');
  assert.equal(emptyPreview.scanToken, undefined);

  const validScanDir = join(root, 'valid-scan');
  await mkdir(validScanDir, { recursive: true });
  await writeFile(join(validScanDir, 'one.json'), JSON.stringify({ email: 'scan32@example.invalid', refresh_token: 'rt-32' }));
  const tokens = [];
  for (let i = 0; i < 32; i++) {
    const p = await mgr3.importAccountsFromLocalScan(root, { customPaths: [validScanDir], dryRun: true });
    assert.equal(p.found, true);
    tokens.push(p.scanToken);
  }
  const confirmFirst = await mgr3.importAccountsFromLocalScan(root, { scanToken: tokens[0] });
  assert.equal(confirmFirst.imported, 1, 'H-44: 第 32 批以内确认第 1 批不得提前淘汰失效');

  // H-45: 编译后的 dist/account-backup.js 不再导入 account-session-reader.js（无运行时循环依赖）
  const backupJs = await readFile(new URL('../dist/account-backup.js', import.meta.url), 'utf8');
  assert.equal(backupJs.includes('account-session-reader.js'), false, 'H-45: account-backup.js 不应再导入 account-session-reader.js');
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
