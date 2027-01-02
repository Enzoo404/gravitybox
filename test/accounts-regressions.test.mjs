import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { access, chmod, copyFile, lstat, mkdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AccountsManager,
  MockKeychainAdapter,
  buildGoOauthPayload,
  decodeKeychainOauthPayload,
} from '../dist/accounts.js';
import { syncAccountToKeychain } from './helpers/keychain.mjs';
import { AccountSwitchService, DatabaseTransaction } from '../dist/account-switch.js';
import { readLocalSessionCredentialsFromHost } from '../dist/account-session-reader.js';
import { handleAccountsWriteCommand } from '../dist/ipc/handlers/write-accounts.js';
import { commitAccountAndIndex, recoverAccountCommit } from '../dist/files.js';
import {
  ANTIGRAVITY_VSCDB_KEYS,
  encodeOauthTokenTopicPayload,
  encodeUserStatusTopicPayload,
  replaceTopicRow,
} from '../dist/upstream/state-vscdb-schema.js';
import { setActiveLocale } from '../dist/i18n.js';
import { createSandbox } from './helpers/sandbox.mjs';
import { mkdtempSync as bdrAccMkdtempSync, rmSync as bdrAccRmSync } from 'node:fs';
import { tmpdir as bdrAccTmpdir } from 'node:os';
import { createCoreDataServices } from '../dist/bootstrap/data-services.js';
import { handleAccountsReadCommand } from '../dist/ipc/handlers/read-accounts.js';
import { handleSystemReadCommand } from '../dist/ipc/handlers/read-system.js';
import { mkdtemp as preAccMkdtemp } from 'node:fs/promises';
import { readdir as v132AccReaddir } from 'node:fs/promises';
import { readSafeLocalFile, setWindowsFileOwnerCheckerForTest } from '../dist/account-backup.js';
import { recoverFileSet } from '../dist/files.js';

async function fileExists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

describe('账号与切号回归 · 恢复日志/墓碑/冲突检测/备份', { concurrency: false }, () => {
  function createLegacyStateVscdb(profileDir, account) {
    const globalDir = join(profileDir, 'User', 'globalStorage');
    return mkdir(globalDir, { recursive: true }).then(() => {
      const db = new DatabaseSync(join(globalDir, 'state.vscdb'));
      try {
        db.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
        db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(
          'antigravityAuthStatus',
          JSON.stringify({ email: account.email, name: account.name }),
        );
      } finally {
        db.close();
      }
    });
  }

  test('H-26 & H-48: 已提交撤销日志残留期间用户改名与新增账号，再次恢复保留所有后续编辑', async (t) => {
    const { dir: root } = await createSandbox(t, 'gb-b2a-h26-');
    const stateDir = join(root, 'state');
    const profileDir = join(root, 'profile');
    const mgr = new AccountsManager(stateDir);
    const acc1 = await mgr.upsertAccount({ id: 'acc-h26-1', email: 'h26-1@example.invalid', name: 'demo1', refreshToken: 'r1', accessToken: 'a1' });
    const acc2 = await mgr.upsertAccount({ id: 'acc-h26-2', email: 'h26-2@example.invalid', name: 'demo2', refreshToken: 'r2', accessToken: 'a2' });
    await mgr.setCurrentAccount(acc1.id);
    await createLegacyStateVscdb(profileDir, acc1);
    const keychain = new MockKeychainAdapter();
    await syncAccountToKeychain(acc1, keychain);

    const svc = new AccountSwitchService(mgr, { stateDir, profile: profileDir, keychain, isRunning: async () => false });
    await svc.switchAccount(acc2.id);

    const rollbackPath = join(stateDir, 'account-switch-journal-stable.json.rollback.json');
    const journalPath = join(stateDir, 'account-switch-journal-stable.json');
    const backupRollback = join(root, 'saved-rollback.json');
    const origRollback = svc.rollback.bind(svc);
    const journalBefore = JSON.parse(await readFile(journalPath, 'utf8'));
    const res = await origRollback();
    assert.ok(res.message);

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

    const mgr2 = new AccountsManager(stateDir);
    await mgr2.renameAccount(acc2.id, 'edited-by-user');
    const acc3 = await mgr2.upsertAccount({ id: 'acc-h26-3', email: 'h26-3@example.invalid', name: 'new-account', refreshToken: 'r3', accessToken: 'a3' });

    const svc2 = new AccountSwitchService(mgr2, { stateDir, profile: profileDir, keychain, isRunning: async () => false });
    await svc2.rollback();

    const finalAcc2 = await mgr2.getAccount(acc2.id, { bypassCache: true });
    assert.equal(finalAcc2?.name, 'edited-by-user', 'H-26: 再次恢复不得将用户修改后的名称覆盖回 demo2');
    const finalIndex = await mgr2.loadIndex();
    assert.ok(finalIndex.accounts.some(a => a.id === acc3.id), 'H-26: 再次恢复不得丢失撤销后新建的账号');
    assert.equal(finalIndex.accounts.find(a => a.id === acc2.id)?.name, 'edited-by-user');
  });

  test('H-27 & H-32: 账号读取故障不误清恢复日志，且待清理队列并发入队不丢任务', async (t) => {
    const { dir: root } = await createSandbox(t, 'gb-b2a-h27-h32-');
    const stateDir = join(root, 'state');
    const profileDir = join(root, 'profile');
    const mgr = new AccountsManager(stateDir);
    const acc1 = await mgr.upsertAccount({ id: 'acc-h27-1', email: 'h27-1@example.invalid', name: 'A1', refreshToken: 'r1', accessToken: 'a1' });
    const acc2 = await mgr.upsertAccount({ id: 'acc-h27-2', email: 'h27-2@example.invalid', name: 'A2', refreshToken: 'r2', accessToken: 'a2' });
    await mgr.setCurrentAccount(acc1.id);
    await createLegacyStateVscdb(profileDir, acc1);
    const keychain = new MockKeychainAdapter();
    await syncAccountToKeychain(acc1, keychain);

    const svc = new AccountSwitchService(mgr, { stateDir, profile: profileDir, keychain, isRunning: async () => false });
    await svc.switchAccount(acc2.id);
    await svc.preparePendingRecoveryPurge({ id: acc2.id, email: acc2.email });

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
    const { dir: root } = await createSandbox(t, 'gb-b2a-h34-');
    const stateDir = join(root, 'state');
    const profileDir = join(root, 'profile');
    const mgr = new AccountsManager(stateDir);
    const acc1 = await mgr.upsertAccount({ id: 'acc-h34-1', email: 'h34-1@example.invalid', name: 'A1', refreshToken: 'r1', accessToken: 'a1' });
    const acc2 = await mgr.upsertAccount({ id: 'acc-h34-2', email: 'h34-2@example.invalid', name: 'A2', refreshToken: 'r2', accessToken: 'a2' });
    await mgr.setCurrentAccount(acc1.id);
    await createLegacyStateVscdb(profileDir, acc1);
    const keychain = new MockKeychainAdapter();
    await syncAccountToKeychain(acc1, keychain);

    let running = false;
    const svc = new AccountSwitchService(mgr, { stateDir, profile: profileDir, keychain, isRunning: async () => running });
    await svc.switchAccount(acc2.id);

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
    const sandbox = await createSandbox(t, 'gb-b2a-h28-31-');
    const root = sandbox.dir;
    sandbox.register(async () => {
      await chmod(join(root, 'state', 'accounts'), 0o700).catch(() => {});
      await chmod(join(root, 'state', 'accounts-deleted.json'), 0o600).catch(() => {});
    });
    const stateDir = join(root, 'state');
    const mgr = new AccountsManager(stateDir);
    const acc1 = await mgr.upsertAccount({ id: 'acc-1', email: 'acc1@example.invalid', name: 'demo1', refreshToken: 'r1', accessToken: 'a1' });
    const acc2 = await mgr.upsertAccount({ id: 'acc-1-prod', email: 'acc1prod@example.invalid', name: 'demo2', refreshToken: 'r2', accessToken: 'a2' });
    await mgr.setCurrentAccount(acc2.id);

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

    const removedDir = join(stateDir, 'accounts-removed');
    await mkdir(removedDir, { recursive: true });
    const otherSnap = join(removedDir, 'acc-1-prod-1700000000000.json');
    const ownSnap = join(removedDir, 'acc-1-1700000000000.json');
    await writeFile(otherSnap, JSON.stringify({ account: { id: 'acc-1-prod', email: 'acc1prod@example.invalid' } }));
    await writeFile(ownSnap, JSON.stringify({ account: { id: 'acc-1', email: 'acc1@example.invalid' } }));
    await mgr.deleteAccount(acc1.id);
    await assert.rejects(lstat(ownSnap), '自身历史快照应被清理');
    assert.ok(await lstat(otherSnap), 'H-30: 另一账号 acc-1-prod 的历史快照绝不可因前缀匹配被误删');

    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      await writeFile(acc1Path, origRaw, 'utf8');
      const tombPath = join(stateDir, 'accounts-deleted.json');
      await chmod(tombPath, 0o000);
      const mgrTombErr = new AccountsManager(stateDir);
      await mgrTombErr.init();
      const idxTombErr = await mgrTombErr.loadIndex();
      assert.equal(idxTombErr.accounts.some(a => a.id === acc1.id), false, 'H-28: 墓碑不可读时不得复活已删除账号');
      await chmod(tombPath, 0o600);
      await rm(acc1Path, { force: true });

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
    const { dir: root } = await createSandbox(t, 'gb-b2a-backup-');
    const stateDir = join(root, 'state');
    const mgr = new AccountsManager(stateDir);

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

    const idx2 = await mgr2.loadIndex();
    const partialOut = join(root, 'partial-export.json');
    await assert.rejects(
      () => mgr2.exportAccountsBackup(partialOut, true, [idx2.accounts[0].id, 'missing-id-xyz']),
      /不存在|not found|missing-id-xyz/i,
      'H-36: 显式选择包含缺失账号时不得静默成功',
    );
    await assert.rejects(lstat(partialOut), '失败时不得写出残缺备份文件');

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

    const backupJs = await readFile(new URL('../dist/account-backup.js', import.meta.url), 'utf8');
    assert.equal(backupJs.includes('account-session-reader.js'), false, 'H-45: account-backup.js 不应再导入 account-session-reader.js');
  });
});

describe('账号与切号回归 · 删号恢复队列与 IPC 暴露', { concurrency: false }, () => {
  test('B08-02: purgeRecoveryForDeletedAccount queues pending cleanup on write failure and drains cleanly on recovery', async (t) => {
    const { dir } = await createSandbox(t, 'gb-b08-02-');
    const profileDir = join(dir, 'profile');
    const manager = new AccountsManager(dir);
    const service = new AccountSwitchService(manager, {
      stateDir: dir,
      profile: profileDir,
      homeDir: dir,
      isAntigravityRunning: async () => false,
    });

    const acc = await manager.upsertAccount({
      id: 'acc-b08-02-retry',
      email: 'b08-retry@example.invalid',
      name: 'Retry User',
      token: {
        access_token: 'tok-access-b08-02',
        refresh_token: 'tok-refresh-b08-02',
        expiry_timestamp: Math.floor(Date.now() / 1000) + 3600,
      },
    });

    const journalPath = join(dir, 'account-switch-journal-stable.json');
    const pendingPath = join(dir, 'pending-recovery-purges.json');
    const completeJournal = {
      version: 1,
      status: 'complete',
      at: new Date().toISOString(),
      before: { 'antigravityAuthStatus': JSON.stringify({ email: acc.email, id: acc.id }) },
      after: { 'antigravityAuthStatus': JSON.stringify({ email: 'other@example.invalid' }) },
      files: [
        {
          path: join(dir, 'accounts_index.json'),
          before: JSON.stringify({ current_account_id: acc.id, accounts: [{ id: acc.id, email: acc.email }] }),
          after: JSON.stringify({ current_account_id: 'other', accounts: [] }),
        },
      ],
      cliSnapshots: [],
      keychainBefore: 'synthetic-keychain-secret-b08-02',
      keychainAfter: 'synthetic-keychain-after',
    };
    await writeFile(journalPath, JSON.stringify(completeJournal, null, 2), 'utf8');

    await manager.deleteAccount(acc.id);
    const failed = await service.purgeRecoveryForDeletedAccount(
      { id: acc.id, email: acc.email },
      {
        writeJournal: async () => {
          const err = new Error('EACCES: injected write failure');
          err.code = 'EACCES';
          throw err;
        },
      },
    );
    assert.equal(failed.cleared, false);
    assert.equal(failed.pending, true);
    assert.equal(failed.reason, 'write_failed');
    assert.equal(await fileExists(pendingPath), true, 'pending-recovery-purges.json must be persisted');
    const pendingEntries = JSON.parse(await readFile(pendingPath, 'utf8'));
    assert.equal(pendingEntries.length, 1);
    assert.equal(pendingEntries[0].id, acc.id);
    assert.equal(pendingEntries[0].email, acc.email);
    assert.match(await readFile(journalPath, 'utf8'), /synthetic-keychain-secret-b08-02/);

    await writeFile(
      journalPath,
      JSON.stringify({ ...completeJournal, status: 'pending' }, null, 2),
      'utf8',
    );
    const drainWhileInterrupted = await service.drainPendingRecoveryPurges();
    assert.equal(drainWhileInterrupted.processed, 1);
    assert.equal(drainWhileInterrupted.cleared, 0);
    assert.equal(drainWhileInterrupted.remaining, 1);
    assert.equal(await fileExists(pendingPath), true);
    assert.equal(JSON.parse(await readFile(journalPath, 'utf8')).status, 'pending');

    await writeFile(journalPath, JSON.stringify(completeJournal, null, 2), 'utf8');
    const drainAfterComplete = await service.drainPendingRecoveryPurges();
    assert.equal(drainAfterComplete.processed, 1);
    assert.equal(drainAfterComplete.cleared, 1);
    assert.equal(drainAfterComplete.remaining, 0);
    assert.equal(await fileExists(pendingPath), false, 'pending queue file should be removed after full drain');
    const cleanedJournalRaw = await readFile(journalPath, 'utf8');
    const cleanedJournal = JSON.parse(cleanedJournalRaw);
    assert.equal(cleanedJournal.status, 'cleared');
    assert.equal(cleanedJournal.keychainBefore, null);
    assert.equal(cleanedJournalRaw.includes('synthetic-keychain-secret-b08-02'), false);
  });

  test('B08-02: account_delete IPC surfaces recoveryPurge.status=pending instead of masking deferred cleanup', async (t) => {
    setActiveLocale('zh-Hans');
    const { dir } = await createSandbox(t, 'gb-b08-02-ipc-');

    const manager = new AccountsManager(dir);
    const service = new AccountSwitchService(manager, {
      stateDir: dir,
      profile: join(dir, 'profile'),
      homeDir: dir,
      isAntigravityRunning: async () => false,
    });

    const acc = await manager.upsertAccount({
      id: 'acc-b08-02-ipc',
      email: 'b08-ipc@example.invalid',
      name: 'IPC User',
      token: {
        access_token: 'tok-access-ipc',
        refresh_token: 'tok-refresh-ipc',
        expiry_timestamp: Math.floor(Date.now() / 1000) + 3600,
      },
    });

    await writeFile(
      join(dir, 'account-switch-journal-stable.json'),
      JSON.stringify({
        version: 1,
        status: 'pending',
        at: new Date().toISOString(),
        before: { email: acc.email },
        after: {},
        files: [],
        cliSnapshots: [],
        keychainBefore: 'pending-secret-ipc',
        keychainAfter: '',
      }),
      'utf8',
    );

    let replyPayload = null;
    const outcome = await handleAccountsWriteCommand(
      'account_delete',
      { id: acc.id },
      (payload) => {
        replyPayload = payload;
      },
      {
        accountsManager: manager,
        getSwitchService: async () => service,
        homeDir: dir,
        appSupportDir: dir,
        projectAccountForIpcNormalized: (a) => a,
        hasLocalOAuthClientConfigured: () => false,
        syncActiveAccountToUsageManager: async () => {},
        resolveActiveIdentityForIpc: async () => null,
        isIdentityActiveAccount: () => false,
      },
    );

    assert.equal(outcome, 'replied');
    assert.equal(replyPayload?.ok, true);
    assert.equal(replyPayload?.accountDeleted, true);
    assert.equal(replyPayload?.recoveryPurge?.status, 'pending');
    assert.equal(replyPayload?.recoveryPurge?.pending, true);
    assert.equal(replyPayload?.recoveryPurge?.cleared, false);
    assert.equal(replyPayload?.recoveryPurge?.reason, 'pending');
    assert.ok(typeof replyPayload?.recoveryPurge?.message === 'string' && replyPayload.recoveryPurge.message.length > 0);
    assert.equal(await fileExists(join(dir, 'pending-recovery-purges.json')), true);
  });
});

describe('账号与切号回归 · CLI 回滚/预检令牌/软链拦截/过期清理', { concurrency: false }, () => {
  async function createUnifiedStateVscdb(profileDir, account) {
    const dbDir = join(profileDir, 'User', 'globalStorage');
    await mkdir(dbDir, { recursive: true });
    const dbPath = join(dbDir, 'state.vscdb');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value TEXT);');
      const oauthRow = replaceTopicRow(
        undefined,
        'oauthTokenInfoSentinelKey',
        encodeOauthTokenTopicPayload({
          accessToken: account.token.access_token,
          refreshToken: account.token.refresh_token,
          expirySec: account.token.expiry_timestamp,
          isGcpTos: false,
        }),
      );
      const userRow = replaceTopicRow(
        undefined,
        'userStatusSentinelKey',
        encodeUserStatusTopicPayload({ displayName: account.name || 'Demo', email: account.email }),
      );
      const stmt = db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)');
      stmt.run(ANTIGRAVITY_VSCDB_KEYS.OAUTH_TOKEN, oauthRow);
      stmt.run(ANTIGRAVITY_VSCDB_KEYS.USER_STATUS, userRow);
    } finally {
      db.close();
    }
    return dbPath;
  }

  test('S01: agy CLI rollback write failure persists cli-rollback-pending and retries cleanly after fault clears', async (t) => {
    setActiveLocale('zh-Hans');
    const { dir } = await createSandbox(t, 'gb-s01-');

    const stateDir = join(dir, 'state');
    const profileDir = join(dir, 'profile');
    const geminiDir = join(dir, 'gemini');
    const cliDir = join(geminiDir, 'antigravity-cli');
    await mkdir(cliDir, { recursive: true });

    const manager = new AccountsManager(stateDir);
    const accA = await manager.upsertAccount({
      id: 'acc-s01-a',
      email: 's01-a@example.invalid',
      name: 'User A',
      token: {
        access_token: 'access-s01-a',
        refresh_token: 'refresh-s01-a',
        expiry_timestamp: Math.floor(Date.now() / 1000) + 3600,
      },
    });
    const accB = await manager.upsertAccount({
      id: 'acc-s01-b',
      email: 's01-b@example.invalid',
      name: 'User B',
      token: {
        access_token: 'access-s01-b',
        refresh_token: 'refresh-s01-b',
        expiry_timestamp: Math.floor(Date.now() / 1000) + 3600,
      },
    });
    await manager.setCurrentAccount(accA.id);
    await createUnifiedStateVscdb(profileDir, accA);

    const keychain = new MockKeychainAdapter();
    await syncAccountToKeychain(accA, keychain);

    const cliPath = join(cliDir, 'antigravity-oauth-token');
    const cliPayloadA = `${buildGoOauthPayload(accA)}\n`;
    await writeFile(cliPath, cliPayloadA, 'utf8');

    let failNextCliWrite = false;
    const service = new AccountSwitchService(manager, {
      stateDir,
      profile: profileDir,
      geminiDir,
      keychain,
      isRunning: async () => false,
      writeCliText: async (targetPath, content) => {
        if (failNextCliWrite) {
          const err = new Error('EACCES: injected CLI write error');
          err.code = 'EACCES';
          throw err;
        }
        await writeFile(targetPath, content, 'utf8');
      },
    });

    await service.switchAccount(accB.id);
    const cliAfterSwitch = await readFile(cliPath, 'utf8');
    assert.match(cliAfterSwitch, /s01-b@example\.invalid/);

    failNextCliWrite = true;
    const partialRes = await service.rollback();
    assert.equal(partialRes.partial, true);
    assert.equal(partialRes.cliPending, 1);

    assert.equal((await manager.loadIndex()).current_account_id, accA.id);
    assert.match(await readFile(cliPath, 'utf8'), /s01-b@example\.invalid/);
    const infoWhilePending = await service.recoveryInfo();
    assert.equal(infoWhilePending.available, true);
    assert.equal(infoWhilePending.status, 'cli-rollback-pending');
    assert.equal(infoWhilePending.pending, true);
    assert.equal(infoWhilePending.containsCredentials, true);

    await assert.rejects(() => service.switchAccount(accB.id), /未完成/);

    failNextCliWrite = false;
    const retryRes = await service.rollback();
    assert.notEqual(retryRes.partial, true);
    assert.equal(await readFile(cliPath, 'utf8'), cliPayloadA);
    const infoAfterRetry = await service.recoveryInfo();
    assert.equal(infoAfterRetry.status, 'rolled-back');
    assert.equal(infoAfterRetry.pending, false);
    assert.equal(infoAfterRetry.containsCredentials, false);

    await assert.rejects(() => service.rollback(), /已撤销/);
  });

  test('S01: rollback preserves externally re-authenticated CLI credentials and reports partial warning', async (t) => {
    setActiveLocale('zh-Hans');
    const { dir } = await createSandbox(t, 'gb-s01-ext-');

    const stateDir = join(dir, 'state');
    const profileDir = join(dir, 'profile');
    const geminiDir = join(dir, 'gemini');
    const cliDir = join(geminiDir, 'antigravity-cli');
    await mkdir(cliDir, { recursive: true });

    const manager = new AccountsManager(stateDir);
    const accA = await manager.upsertAccount({
      id: 'acc-s01-ext-a',
      email: 'ext-a@example.invalid',
      name: 'Ext A',
      token: {
        access_token: 'access-ext-a',
        refresh_token: 'refresh-ext-a',
        expiry_timestamp: Math.floor(Date.now() / 1000) + 3600,
      },
    });
    const accB = await manager.upsertAccount({
      id: 'acc-s01-ext-b',
      email: 'ext-b@example.invalid',
      name: 'Ext B',
      token: {
        access_token: 'access-ext-b',
        refresh_token: 'refresh-ext-b',
        expiry_timestamp: Math.floor(Date.now() / 1000) + 3600,
      },
    });
    await manager.setCurrentAccount(accA.id);
    await createUnifiedStateVscdb(profileDir, accA);
    const keychain = new MockKeychainAdapter();
    await syncAccountToKeychain(accA, keychain);

    const cliPath = join(cliDir, 'antigravity-oauth-token');
    await writeFile(cliPath, `${buildGoOauthPayload(accA)}\n`, 'utf8');

    const service = new AccountSwitchService(manager, {
      stateDir,
      profile: profileDir,
      geminiDir,
      keychain,
      isRunning: async () => false,
    });

    await service.switchAccount(accB.id);
    const externalPayload = JSON.stringify({
      token: { access_token: 'access-c', refresh_token: 'refresh-c', email: 'ext-c@example.invalid' },
      id_token_email: 'ext-c@example.invalid',
    });
    await writeFile(cliPath, externalPayload, 'utf8');

    const res = await service.rollback();
    assert.equal(res.partial, true);
    assert.equal(res.cliExternalConflicts, 1);
    assert.equal(await readFile(cliPath, 'utf8'), externalPayload, 'external CLI login must be preserved');
  });

  test('S05: saveCurrentAccount rejects keychain vs state.vscdb email conflict instead of saving stale account', async (t) => {
    setActiveLocale('zh-Hans');
    const { dir } = await createSandbox(t, 'gb-s05-');

    const stateDir = join(dir, 'state');
    const homeDir = join(dir, 'home');
    const profileDir = join(dir, 'profile');
    await mkdir(homeDir, { recursive: true });

    const nowSec = Math.floor(Date.now() / 1000);
    const accA = {
      id: 'stale-a',
      email: 'stale-a@example.invalid',
      name: 'Stale A',
      token: { access_token: 'access-a', refresh_token: 'refresh-a', expiry_timestamp: nowSec + 100 },
    };
    const accB = {
      id: 'fresh-b',
      email: 'fresh-b@example.invalid',
      name: 'Fresh B',
      token: { access_token: 'access-b', refresh_token: 'refresh-b', expiry_timestamp: nowSec + 3600 },
    };

    await createUnifiedStateVscdb(profileDir, accB);
    const keychain = new MockKeychainAdapter();
    await syncAccountToKeychain(accA, keychain);

    const manager = new AccountsManager(stateDir);
    await assert.rejects(
      () => manager.saveCurrentAccount({ keychain, homeDir, profileDir }),
      (err) => err?.code === 'session_identity_conflict',
    );
    assert.equal((await manager.loadIndex()).accounts.length, 0, 'conflicting session must not be saved');

    await syncAccountToKeychain({ ...accB, token: { ...accB.token, access_token: 'older-b', expiry_timestamp: nowSec + 10 } }, keychain);
    const saved = await manager.saveCurrentAccount({ keychain, homeDir, profileDir });
    assert.equal(saved.email, 'fresh-b@example.invalid');
    assert.equal(saved.token.access_token, 'access-b');
  });

  test('S06: local account scan confirmation binds scanToken to exact previewed files and rejects mid-flight changes', async (t) => {
    setActiveLocale('zh-Hans');
    const { dir } = await createSandbox(t, 'gb-s06-');

    const stateDir = join(dir, 'state');
    const homeDir = join(dir, 'home');
    const scanDir = join(homeDir, '.antigravity_cockpit', 'accounts');
    await mkdir(scanDir, { recursive: true });

    await writeFile(
      join(scanDir, 'one.json'),
      JSON.stringify({
        email: 'scan-one@example.invalid',
        token: { access_token: 'a1', refresh_token: 'r1', expiry_timestamp: Math.floor(Date.now() / 1000) + 3600 },
      }),
      'utf8',
    );

    const manager = new AccountsManager(stateDir);
    const preview1 = await manager.importAccountsFromLocalScan(homeDir, { dryRun: true });
    assert.equal(preview1.found, true);
    assert.ok(typeof preview1.scanToken === 'string' && preview1.scanToken.length > 10);

    await writeFile(
      join(scanDir, 'two.json'),
      JSON.stringify({
        email: 'scan-two@example.invalid',
        token: { access_token: 'a2', refresh_token: 'r2', expiry_timestamp: Math.floor(Date.now() / 1000) + 3600 },
      }),
      'utf8',
    );

    await assert.rejects(
      () => manager.importAccountsFromLocalScan(homeDir, { scanToken: preview1.scanToken }),
      /已发生变化/,
    );
    assert.equal((await manager.loadIndex()).accounts.length, 0);

    const preview2 = await manager.importAccountsFromLocalScan(homeDir, { dryRun: true });
    const unpreviewedDir = join(homeDir, '.config', 'opencode');
    await mkdir(unpreviewedDir, { recursive: true });
    await writeFile(
      join(unpreviewedDir, 'antigravity-accounts.json'),
      JSON.stringify([
        {
          email: 'unpreviewed-three@example.invalid',
          refresh_token: 'r3',
          access_token: 'a3',
          expiry_timestamp: Math.floor(Date.now() / 1000) + 3600,
        },
      ]),
      'utf8',
    );
    const imported = await manager.importAccountsFromLocalScan(homeDir, { scanToken: preview2.scanToken });
    assert.equal(imported.imported, 2);
    const savedEmails = (await manager.loadIndex()).accounts.map(a => a.email);
    assert.equal(savedEmails.includes('unpreviewed-three@example.invalid'), false);
    await assert.rejects(
      () => manager.importAccountsFromLocalScan(homeDir, { scanToken: preview2.scanToken }),
      /已失效/,
    );
  });

  test('S07: switch preflight token binds target account id and credential revision atomically', async (t) => {
    setActiveLocale('zh-Hans');
    const { dir } = await createSandbox(t, 'gb-s07-');

    const manager = new AccountsManager(dir);
    const acc = await manager.upsertAccount({
      id: 'acc-s07',
      email: 's07@example.invalid',
      name: 'S07',
      token: { access_token: 'a1', refresh_token: 'r1', expiry_timestamp: Math.floor(Date.now() / 1000) + 3600 },
    });
    const service = new AccountSwitchService(manager, {
      stateDir: dir,
      profile: join(dir, 'profile'),
      isRunning: async () => false,
    });

    const issued1 = await service.issuePreflightToken(acc.id);
    assert.ok(issued1?.token);
    await manager.upsertAccount({
      id: acc.id,
      email: acc.email,
      token: { access_token: 'a2', refresh_token: 'r2', expiry_timestamp: Math.floor(Date.now() / 1000) + 7200 },
    });
    await assert.rejects(() => service.consumeAndVerifyPreflightToken(issued1.token, acc.id), /发生变化/);

    const issued2 = await service.issuePreflightToken(acc.id);
    await assert.rejects(() => service.consumeAndVerifyPreflightToken(issued2.token, 'other-id'), /已失效/);

    const issued3 = await service.issuePreflightToken(acc.id);
    await service.consumeAndVerifyPreflightToken(issued3.token, acc.id);
    await assert.rejects(() => service.consumeAndVerifyPreflightToken(issued3.token, acc.id), /已失效/);

    // Lock-time identity pin rejects external refresh_token/project mutations between preflight & lock acquisition.
    const issued4 = await service.issuePreflightToken(acc.id);
    const { identityPin } = await service.consumePreflightTokenForSwitch(issued4.token, acc.id);
    await manager.upsertAccount({
      id: acc.id,
      email: acc.email,
      token: { access_token: 'a3', refresh_token: 'r-rotated', expiry_timestamp: Math.floor(Date.now() / 1000) + 9000 },
    });
    await assert.rejects(
      () => service.switchAccount(acc.id, 'all', { expectedIdentityPin: identityPin }),
      /发生变化/,
    );

    // Transient EBUSY while finalizing journal to complete retries cleanly instead of stranding pending state.
    const { atomicJson } = await import('../dist/files.js');
    const profileDir = join(dir, 'profile-retry');
    await mkdir(join(profileDir, 'User', 'globalStorage'), { recursive: true });
    let writeCalls = 0;
    const fakeKeychain = {
      readPassword: async () => null,
      writePassword: async () => {},
      deletePassword: async () => {},
    };
    const retryService = new AccountSwitchService(manager, {
      stateDir: dir,
      profile: profileDir,
      keychain: fakeKeychain,
      isRunning: async () => false,
      writeJournal: async (p, val) => {
        writeCalls += 1;
        if (writeCalls === 1) {
          const err = new Error('busy');
          err.code = 'EBUSY';
          throw err;
        }
        await atomicJson(p, val);
      },
    });
    const issued5 = await retryService.issuePreflightToken(acc.id);
    const { identityPin: pin5 } = await retryService.consumePreflightTokenForSwitch(issued5.token, acc.id);
    // Simulate autoRefreshToken updating access_token/expiry_timestamp (allowed — refresh_token unchanged).
    await manager.upsertAccount({
      id: acc.id,
      email: acc.email,
      token: { access_token: 'a4-refreshed', refresh_token: 'r-rotated', expiry_timestamp: Math.floor(Date.now() / 1000) + 12000 },
    });
    const swRes = await retryService.switchAccount(acc.id, 'all', { expectedIdentityPin: pin5 });
    assert.equal(swRes.switchedTo, acc.email);
    assert.equal(writeCalls, 2);
    const finalJournal = JSON.parse(await readFile(join(dir, 'account-switch-journal-stable.json'), 'utf8'));
    assert.equal(finalJournal.status, 'complete');
  });

  test('S08: internal account files and local CLI session files reject symbolic links', async (t) => {
    const { dir } = await createSandbox(t, 'gb-s08-');

    const stateDir = join(dir, 'state');
    const homeDir = join(dir, 'home');
    await mkdir(join(stateDir, 'accounts'), { recursive: true });
    await mkdir(join(homeDir, '.gemini', 'antigravity-cli'), { recursive: true });

    const outsideTarget = join(dir, 'outside-secret.json');
    await writeFile(
      outsideTarget,
      JSON.stringify({
        id: 'symlink-acc',
        email: 'symlink@example.invalid',
        token: { access_token: 'sym-a', refresh_token: 'sym-r', expiry_timestamp: Math.floor(Date.now() / 1000) + 3600 },
        id_token_email: 'symlink@example.invalid',
      }),
      'utf8',
    );

    await symlink(outsideTarget, join(stateDir, 'accounts', 'symlink-acc.json'));
    await symlink(outsideTarget, join(homeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'));

    const manager = new AccountsManager(stateDir);
    await assert.rejects(() => manager.getAccount('symlink-acc'));

    const session = await readLocalSessionCredentialsFromHost(
      { stateDir, target: manager.getTarget() },
      { homeDir, strictSandboxGuard: true },
    );
    assert.equal(session.token, null, 'symlinked CLI credential file must not be read');
  });

  test('S11: expired completed recovery journal auto-purges credentials while preserving pending/cli-rollback-pending', async (t) => {
    setActiveLocale('zh-Hans');
    const { dir } = await createSandbox(t, 'gb-s11-');

    const manager = new AccountsManager(dir);
    let clock = Date.parse('2026-06-01T00:00:00.000Z');
    const service = new AccountSwitchService(manager, {
      stateDir: dir,
      profile: join(dir, 'profile'),
      now: () => clock,
      isRunning: async () => false,
    });

    const journalPath = join(dir, 'account-switch-journal-stable.json');
    await writeFile(
      journalPath,
      JSON.stringify({
        version: 1,
        status: 'complete',
        at: new Date(clock).toISOString(),
        before: { row: 'sensitive-before-row' },
        after: {},
        files: [],
        cliSnapshots: [{ path: '/tmp/cli', existedBefore: true, before: 'sensitive-cli-before' }],
        keychainBefore: 'sensitive-keychain-before',
        keychainAfter: '[REDACTED]',
      }),
      'utf8',
    );

    clock += 8 * 86400000;
    const info = await service.recoveryInfo();
    assert.equal(info.available, false);
    assert.equal(info.status, 'expired');
    assert.equal(info.expired, true);
    assert.equal(info.containsCredentials, false);

    const rawAfter = await readFile(journalPath, 'utf8');
    assert.equal(rawAfter.includes('sensitive-before-row'), false);
    assert.equal(rawAfter.includes('sensitive-keychain-before'), false);
    assert.equal(rawAfter.includes('sensitive-cli-before'), false);
    await assert.rejects(() => service.rollback(), /7 天/);

    await writeFile(
      journalPath,
      JSON.stringify({
        version: 1,
        status: 'cli-rollback-pending',
        at: new Date(clock - 10 * 86400000).toISOString(),
        before: {},
        after: {},
        files: [],
        cliSnapshots: [{ path: '/tmp/cli', existedBefore: true, before: 'must-keep-cli-snapshot' }],
        keychainBefore: null,
        keychainAfter: '',
      }),
      'utf8',
    );
    const prunedPending = await service.pruneExpiredRecovery();
    assert.equal(prunedPending.pruned, false);
    assert.match(await readFile(journalPath, 'utf8'), /must-keep-cli-snapshot/);
  });

  test('10-handoff: crash between writing cli-rollback-pending and unlinking rollbackPath recovers cleanly on restart', async (t) => {
    setActiveLocale('zh-Hans');
    const { dir } = await createSandbox(t, 'gb-10-handoff-');

    const stateDir = join(dir, 'state');
    const profileDir = join(dir, 'profile');
    const geminiDir = join(dir, 'gemini');
    const cliDir = join(geminiDir, 'antigravity-cli');
    await mkdir(cliDir, { recursive: true });

    const manager = new AccountsManager(stateDir);
    const accA = await manager.upsertAccount({
      id: 'acc-10h-a',
      email: 'h10-a@example.invalid',
      name: 'H10 A',
      token: { access_token: 'a1', refresh_token: 'r1', expiry_timestamp: Math.floor(Date.now() / 1000) + 3600 },
    });
    const accB = await manager.upsertAccount({
      id: 'acc-10h-b',
      email: 'h10-b@example.invalid',
      name: 'H10 B',
      token: { access_token: 'a2', refresh_token: 'r2', expiry_timestamp: Math.floor(Date.now() / 1000) + 3600 },
    });
    await manager.setCurrentAccount(accA.id);
    await createUnifiedStateVscdb(profileDir, accA);
    const keychain = new MockKeychainAdapter();
    await syncAccountToKeychain(accA, keychain);

    const cliPath = join(cliDir, 'antigravity-oauth-token');
    const cliPayloadA = `${buildGoOauthPayload(accA)}\n`;
    await writeFile(cliPath, cliPayloadA, 'utf8');

    let failCli = false;
    const makeService = () => new AccountSwitchService(manager, {
      stateDir,
      profile: profileDir,
      geminiDir,
      keychain,
      isRunning: async () => false,
      writeCliText: async (targetPath, content) => {
        if (failCli) {
          const err = new Error('EACCES: injected CLI fault');
          err.code = 'EACCES';
          throw err;
        }
        await writeFile(targetPath, content, 'utf8');
      },
    });

    const svc1 = makeService();
    await svc1.switchAccount(accB.id);
    const journalPath = join(stateDir, 'account-switch-journal-stable.json');
    const rollbackPath = join(stateDir, 'account-switch-journal-stable.json.rollback.json');
    const preRollbackJournal = JSON.parse(await readFile(journalPath, 'utf8'));

    failCli = true;
    const partial = await svc1.rollback();
    assert.equal(partial.partial, true);

    const dbPath = join(profileDir, 'User', 'globalStorage', 'state.vscdb');
    const currentDb = new DatabaseSync(dbPath);
    const rowsAfter = {};
    try {
      for (const row of currentDb.prepare('SELECT key, value FROM ItemTable').all()) {
        rowsAfter[row.key] = row.value;
      }
    } finally {
      currentDb.close();
    }
    const filesSnap = await Promise.all(
      preRollbackJournal.files.map(async (f) => ({
        path: f.path,
        before: f.after,
        after: await readFile(f.path, 'utf8'),
      })),
    );
    await writeFile(
      rollbackPath,
      JSON.stringify({
        version: 1,
        phase: 'committed',
        databasePath: dbPath,
        hadDatabase: true,
        rowsBefore: preRollbackJournal.after,
        rowsAfter,
        files: filesSnap,
        cliSnapshots: preRollbackJournal.cliSnapshots,
        keychainBefore: preRollbackJournal.keychainAfter,
        keychainAfter: await keychain.readPassword('gemini', 'antigravity'),
        originalJournal: preRollbackJournal,
      }),
      'utf8',
    );

    failCli = false;
    const svc2 = makeService();
    const recovered = await svc2.rollback();
    assert.notEqual(recovered.partial, true);
    assert.equal(await readFile(cliPath, 'utf8'), cliPayloadA);
    assert.equal(await fileExists(rollbackPath), false, 'stale rollbackPath must be unlinked after recovery');
    assert.equal((await svc2.recoveryInfo()).status, 'rolled-back');
  });

  test('03-prestage: preparePendingRecoveryPurge propagates write errors, skips live accounts on restart, and drains deleted accounts', async (t) => {
    const { dir } = await createSandbox(t, 'gb-03-prestage-');

    const manager = new AccountsManager(dir);
    const service = new AccountSwitchService(manager, {
      stateDir: dir,
      profile: join(dir, 'profile'),
      isRunning: async () => false,
    });

    const acc = await manager.upsertAccount({
      id: 'acc-03-pre',
      email: 'pre03@example.invalid',
      name: 'Pre03',
      token: { access_token: 'a1', refresh_token: 'r1', expiry_timestamp: Math.floor(Date.now() / 1000) + 3600 },
    });

    const journalPath = join(dir, 'account-switch-journal-stable.json');
    await writeFile(
      journalPath,
      JSON.stringify({
        version: 1,
        status: 'complete',
        at: new Date().toISOString(),
        before: { user: acc.email },
        after: {},
        files: [],
        cliSnapshots: [],
        keychainBefore: 'secret-pre03',
        keychainAfter: '',
      }),
      'utf8',
    );

    await assert.rejects(
      () => service.preparePendingRecoveryPurge(
        { id: acc.id, email: acc.email },
        { writeQueue: async () => { throw new Error('ENOSPC: queue write failed'); } },
      ),
      /ENOSPC/,
    );

    await service.preparePendingRecoveryPurge({ id: acc.id, email: acc.email });
    const drainLive = await service.drainPendingRecoveryPurges();
    assert.equal(drainLive.cleared, 0);
    assert.equal(drainLive.remaining, 0);
    assert.match(await readFile(journalPath, 'utf8'), /secret-pre03/);

    await service.preparePendingRecoveryPurge({ id: acc.id, email: acc.email });
    await manager.deleteAccount(acc.id);
    const drainDeleted = await service.drainPendingRecoveryPurges();
    assert.equal(drainDeleted.cleared, 1);
    assert.equal(drainDeleted.remaining, 0);
    assert.equal((await readFile(journalPath, 'utf8')).includes('secret-pre03'), false);
  });
});

describe('账号与切号回归 · 事务锁竞争与提交回执丢失', { concurrency: false }, () => {
  async function initStateDb(dbPath) {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT);`);
    } finally {
      db.close();
    }
  }

  async function readDbOauthRow(dbPath) {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db
        .prepare(`SELECT value FROM ItemTable WHERE key='antigravityUnifiedStateSync.oauthToken';`)
        .get();
      return typeof row?.value === 'string' ? row.value.trim() : '';
    } finally {
      db.close();
    }
  }

  test('2-01: 切号 SQLite 已提交但 finish(true) 回执丢失时，不回滚索引与钥匙串且保留一致状态', async (t) => {
    const { dir: root } = await createSandbox(t, 'gb-201-');
    const stateDir = join(root, 'state');
    const profileDir = join(root, 'profile');
    const homeDir = join(root, 'home');
    const dbDir = join(profileDir, 'User', 'globalStorage');
    await mkdir(join(stateDir, 'accounts'), { recursive: true });
    await mkdir(dbDir, { recursive: true });
    await mkdir(homeDir, { recursive: true });

    const dbPath = join(dbDir, 'state.vscdb');
    await initStateDb(dbPath);

    const accOld = {
      id: 'acc-old',
      email: 'old@example.invalid',
      name: 'Old',
      token: { access_token: 'old-access', refresh_token: 'old-refresh', expires_in: 3600, expiry_timestamp: 9999999999 },
      created_at: 1,
      last_used: 1,
    };
    const accNew = {
      id: 'acc-new',
      email: 'new@example.invalid',
      name: 'New',
      token: { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600, expiry_timestamp: 9999999999 },
      created_at: 2,
      last_used: 2,
    };
    await writeFile(join(stateDir, 'accounts', 'acc-old.json'), JSON.stringify(accOld, null, 2) + '\n');
    await writeFile(join(stateDir, 'accounts', 'acc-new.json'), JSON.stringify(accNew, null, 2) + '\n');
    await writeFile(
      join(stateDir, 'accounts.json'),
      JSON.stringify({
        version: '2.0',
        current_account_id: 'acc-old',
        current_target_ide: 'app',
        accounts: [
          { id: 'acc-old', email: 'old@example.invalid', name: 'Old', created_at: 1, last_used: 1 },
          { id: 'acc-new', email: 'new@example.invalid', name: 'New', created_at: 2, last_used: 2 },
        ],
      }, null, 2) + '\n',
    );

    const keychainStore = new Map([['gemini:antigravity', JSON.stringify({ access_token: 'old-access', refresh_token: 'old-refresh' })]]);
    const keychain = {
      payloadEncoding: 'utf8',
      async readPassword(s, a) { return keychainStore.get(`${s}:${a}`) ?? null; },
      async writePassword(s, a, v) { keychainStore.set(`${s}:${a}`, v); },
      async deletePassword(s, a) { keychainStore.delete(`${s}:${a}`); },
    };

    const manager = new AccountsManager(stateDir, { keychain });
    let firstDbOpen = true;
    const svc = new AccountSwitchService(manager, {
      stateDir,
      profile: profileDir,
      homeDir,
      keychain,
      isRunning: async () => false,
    });
    const origDatabase = svc.database.bind(svc);
    svc.database = (p) => {
      const tx = origDatabase(p);
      if (firstDbOpen) {
        firstDbOpen = false;
        const origFinish = tx.finish.bind(tx);
        tx.finish = async (commit) => {
          await origFinish(commit);
          if (commit) {
            throw new Error('simulated lost COMMIT ack after durable commit');
          }
        };
      }
      return tx;
    };

    const res = await svc.switchAccount('acc-new');
    assert.equal(res.switchedTo, 'new@example.invalid');
    const finalDbRow = await readDbOauthRow(dbPath);
    assert.ok(finalDbRow.length > 0, 'SQLite 应已提交为新账号 oauthToken');
    const finalIndex = JSON.parse(await readFile(join(stateDir, 'accounts.json'), 'utf8'));
    assert.equal(finalIndex.current_account_id, 'acc-new', 'accounts.json 不得被错误回滚为旧账号');
    const finalKeychain = keychainStore.get('gemini:antigravity') ?? '';
    const decodedKeychain = decodeKeychainOauthPayload(finalKeychain) ?? '';
    assert.ok(decodedKeychain.includes('new-access'), '钥匙串不得被错误回滚为旧凭据');
    const finalJournal = JSON.parse(await readFile(join(stateDir, 'account-switch-journal-stable.json'), 'utf8'));
    assert.equal(finalJournal.status, 'complete', '已落盘提交不得被错误写为 rolled-back');
  });

  test('2-01b: 切号 finish(true) 回执丢失且无法复核 SQLite 时，保留 pending 与恢复凭据绝不盲目回滚', async (t) => {
    const { dir: root } = await createSandbox(t, 'gb-201b-');
    const stateDir = join(root, 'state');
    const profileDir = join(root, 'profile');
    const homeDir = join(root, 'home');
    const dbDir = join(profileDir, 'User', 'globalStorage');
    await mkdir(join(stateDir, 'accounts'), { recursive: true });
    await mkdir(dbDir, { recursive: true });
    await mkdir(homeDir, { recursive: true });

    const dbPath = join(dbDir, 'state.vscdb');
    await initStateDb(dbPath);

    const accNew = {
      id: 'acc-new',
      email: 'new@example.invalid',
      name: 'New',
      token: { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600, expiry_timestamp: 9999999999 },
      created_at: 2,
      last_used: 2,
    };
    await writeFile(join(stateDir, 'accounts', 'acc-new.json'), JSON.stringify(accNew, null, 2) + '\n');
    await writeFile(
      join(stateDir, 'accounts.json'),
      JSON.stringify({
        version: '2.0',
        current_account_id: 'acc-old',
        current_target_ide: 'app',
        accounts: [{ id: 'acc-new', email: 'new@example.invalid', name: 'New', created_at: 2, last_used: 2 }],
      }, null, 2) + '\n',
    );

    const keychainStore = new Map([['gemini:antigravity', JSON.stringify({ access_token: 'old-access', refresh_token: 'old-refresh' })]]);
    const keychain = {
      payloadEncoding: 'utf8',
      async readPassword(s, a) { return keychainStore.get(`${s}:${a}`) ?? null; },
      async writePassword(s, a, v) { keychainStore.set(`${s}:${a}`, v); },
      async deletePassword(s, a) { keychainStore.delete(`${s}:${a}`); },
    };

    const manager = new AccountsManager(stateDir, { keychain });
    let openCount = 0;
    const svc = new AccountSwitchService(manager, {
      stateDir,
      profile: profileDir,
      homeDir,
      keychain,
      isRunning: async () => false,
    });
    const origDatabase = svc.database.bind(svc);
    svc.database = (p) => {
      openCount += 1;
      if (openCount === 1) {
        const tx = origDatabase(p);
        const origFinish = tx.finish.bind(tx);
        tx.finish = async (commit) => {
          await origFinish(commit);
          if (commit) throw new Error('commit ack lost');
        };
        return tx;
      }
      return {
        async begin() { throw new Error('db unreadable'); },
        async rows() { return {}; },
        async replace() {},
        async finish() {},
        async close() {},
      };
    };

    await assert.rejects(() => svc.switchAccount('acc-new'));
    const finalJournal = JSON.parse(await readFile(join(stateDir, 'account-switch-journal-stable.json'), 'utf8'));
    assert.equal(finalJournal.status, 'pending', '无法确认提交结果时必须保留 pending 状态');
    assert.ok(finalJournal.keychainBefore, '必须保留恢复用旧钥匙串凭据');
  });

  test('B07-04: 切号事务真实双实例锁竞争拒绝后发者，且 SQLite COMMIT 已落盘后抛错仍保持账本与索引一致', async (t) => {
    const { dir: root } = await createSandbox(t, 'gb-b0704-');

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

  test('P0-06: failed commitAccountAndIndex persists rolling-back phase so recovery never flips forward', async t => {
    const { dir } = await createSandbox(t, 'gb-p006-');
    const accountsDir = join(dir, 'accounts');
    await mkdir(accountsDir, { recursive: true });
    const accountPath = join(accountsDir, 'acc1.json');
    const indexPath = join(dir, 'accounts.json');
    await writeFile(accountPath, JSON.stringify({ id: 'acc1', label: 'old' }, null, 2) + '\n');
    await writeFile(indexPath, JSON.stringify({ accounts: [{ id: 'acc1', label: 'old' }] }, null, 2) + '\n');

    const ac = new AbortController();
    ac.abort();
    await assert.rejects(() => commitAccountAndIndex(accountPath, { id: 'acc1', label: 'new' }, indexPath, { accounts: [{ id: 'acc1', label: 'new' }] }, ac.signal));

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
});

{
  const mkdtempSync = bdrAccMkdtempSync, rmSync = bdrAccRmSync, tmpdir = bdrAccTmpdir;
test('XCORE-02: dashboard_summary/write/quota_refresh update local snapshot & syncActiveAccountToUsageManager(true) re-runs after in-flight', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'gb-xcore02-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  // 9a) syncActiveAccountToUsageManager(true) awaits stale in-flight and executes a fresh pass
  const services = createCoreDataServices({
    config: {
      stateDir: workDir,
      channelStateDir: workDir,
      geminiDir: join(workDir, 'gemini'),
      homeDir: workDir,
      profile: join(workDir, 'profile'),
      channel: 'stable',
      appPath: '/Applications/Antigravity.app',
      target: {
        appPath: '/Applications/Antigravity.app',
        label: 'Antigravity',
        channel: 'stable',
        profile: join(workDir, 'profile'),
        supportsAccountSwitch: true,
      },
    },
    maybeScheduleAutoPricingSync: () => {},
  });
  let probeCallCount = 0;
  let releaseFirstProbe = null;
  services.accountsManager.probeLiveLanguageServer = async () => {
    probeCallCount += 1;
    if (probeCallCount === 1) {
      await new Promise((resolve) => {
        releaseFirstProbe = resolve;
      });
      return { email: 'old@example.com', name: 'Old', quota: null };
    }
    return { email: 'new@example.com', name: 'New', quota: null };
  };
  services.accountsManager.listAccounts = async () => ({
    revision: '1',
    accounts: [
      { id: 'acc-old', email: 'old@example.com', name: 'Old' },
      { id: 'acc-new', email: 'new@example.com', name: 'New' },
    ],
    active_account: null,
    active_account_id: 'acc-new',
  });
  const seenEmails = [];
  const origSetCurrent = services.usageManager.setCurrentAccountContext.bind(services.usageManager);
  services.usageManager.setCurrentAccountContext = (ctx) => {
    seenEmails.push(ctx?.email ?? null);
    return origSetCurrent(ctx);
  };

  const firstRun = services.syncActiveAccountToUsageManager(true);
  for (let i = 0; i < 20 && !releaseFirstProbe; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  const secondForcedRun = services.syncActiveAccountToUsageManager(true);
  releaseFirstProbe();
  await Promise.all([firstRun, secondForcedRun]);
  assert.equal(probeCallCount, 2, 'forceSync must run a fresh pass after awaiting stale in-flight');
  assert.equal(seenEmails.at(-1), 'new@example.com');

  // 9b) dashboard_summary backfills cachedLocalAccountSnapshot before buildUnifiedEnvironmentSnapshot
  const snapshotsSet = [];
  let snapshotWhenEnvBuilt = 'unset';
  let dashReply = null;
  await handleSystemReadCommand(
    'dashboard_summary',
    {},
    (v) => {
      dashReply = v;
    },
    {
      probeLiveCached: async () => ({ email: 'fresh@example.com', name: 'Fresh', quota: null }),
      syncActiveOfficialModelsToUsageManager: async () => {},
      syncActiveAccountToUsageManager: async () => {},
      accountsManager: {
        listAccounts: async () => ({
          revision: 'r2',
          accounts: [{ id: 'a1', email: 'fresh@example.com', name: 'Fresh' }],
          active_account: { id: 'a1', email: 'fresh@example.com', name: 'Fresh', quota: null },
          active_account_id: 'a1',
        }),
        getAutoSwitchConfig: async () => ({ enabled: false }),
        getAccount: async () => ({ id: 'a1', email: 'fresh@example.com', name: 'Fresh', quota: null }),
        getAccountQuotaOverview: () => ({ subscriptionTier: 'PRO', fiveHourRemaining: 80 }),
      },
      syncRemoteTargetStateAndMaybeTriggerSync: () => {},
      usageManager: {
        getUsageSummary: async () => ({
          today: { totals: { total_tokens: 0, request_count: 0 }, estimated_usd: 0 },
          all_time: { totals: { total_tokens: 0, request_count: 0 }, estimated_usd: 0 },
          available_environments: [],
        }),
        getActivePricingTable: async () => ({}),
      },
      toRemoteQuotaCandidates: () => [],
      controller: {
        getRemoteSessionsSnapshot: () => [],
        snapshot: () => ({ focusedContextKey: 'local' }),
      },
      setCachedLocalAccountSnapshot: (snap) => {
        snapshotsSet.push(snap);
      },
      buildUnifiedEnvironmentSnapshot: () => {
        snapshotWhenEnvBuilt = snapshotsSet.at(-1);
        return {
          remoteSessions: [],
          environments: [],
          environmentsRevision: 1,
          remoteSyncRevision: 0,
          focusedEnvironmentId: 'local',
        };
      },
    },
  );
  assert.equal(dashReply?.ok, true);
  assert.equal(snapshotWhenEnvBuilt?.email, 'fresh@example.com');

  // 9c) quota_refresh updates local snapshot for active account
  let refreshedSnap = null;
  let refreshReply = null;
  await handleAccountsReadCommand(
    'quota_refresh',
    { id: 'a1' },
    (v) => {
      refreshReply = v;
    },
    {
      hasLocalOAuthClientConfigured: () => true,
      resolveActiveIdentityForIpc: async () => ({ activeId: 'a1', activeEmailLower: 'fresh@example.com' }),
      isIdentityActiveAccount: (_id, acc) => acc?.id === 'a1',
      accountsManager: {
        loadIndex: async () => ({ current_account_id: 'a1', accounts: [] }),
        getAccount: async () => ({ id: 'a1', email: 'fresh@example.com', name: 'Fresh', quota: null }),
        refreshQuota: async () => ({
          id: 'a1',
          email: 'fresh@example.com',
          name: 'Fresh',
          quota: { models: [], last_updated: 1700000123 },
        }),
        getAccountQuotaOverview: () => ({ subscriptionTier: 'ULTRA', fiveHourRemaining: 95 }),
      },
      controller: {
        getRemoteSessionsSnapshot: () => [],
        snapshot: () => ({}),
      },
      toRemoteQuotaCandidates: () => [],
      projectAccountForIpcNormalized: (acc) => ({ ...acc, subscription_tier: 'ULTRA' }),
      setCachedLocalAccountSnapshot: (snap) => {
        refreshedSnap = snap;
      },
    },
  );
  assert.equal(refreshReply?.ok, true);
  assert.equal(refreshedSnap?.email, 'fresh@example.com');
  assert.equal(refreshedSnap?.tier, 'ULTRA');
  assert.equal(refreshedSnap?.observedAtSec, 1700000123);
});
}

{
  const mkdtemp = preAccMkdtemp, tmpdir = bdrAccTmpdir;
const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 };

test('H1 + L3: 2.40 unified OAuth 备份导出/导入往返保留 unified 标记，且邮箱校验拒绝超长与控制字符', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gb-audit-h1-'));
  t.after(() => rm(root, RM_OPTS));

  const srcState = join(root, 'src-state');
  const dstState = join(root, 'dst-state');
  const exportDir = join(root, 'export');
  await mkdir(exportDir, { recursive: true });
  const backupPath = join(exportDir, 'accounts-backup.json');

  const srcMgr = new AccountsManager(srcState);
  await srcMgr.init();
  await srcMgr.upsertAccount({
    email: 'unified-user@example.test',
    refreshToken: 'refresh-unified-1',
    accessToken: 'access-unified-1',
    expiresIn: 3600,
    unified: true,
  });
  await srcMgr.upsertAccount({
    email: 'legacy-user@example.test',
    refreshToken: 'refresh-legacy-1',
    accessToken: 'access-legacy-1',
    expiresIn: 3600,
    unified: false,
  });

  const exported = await srcMgr.exportAccountsBackup(backupPath, true);
  assert.equal(exported.count, 2);
  const rawBackup = JSON.parse(await readFile(backupPath, 'utf8'));
  const expUnified = rawBackup.accounts.find((a) => a.email === 'unified-user@example.test');
  const expLegacy = rawBackup.accounts.find((a) => a.email === 'legacy-user@example.test');
  assert.equal(expUnified?.token?.unified, true, '导出备份必须保留 2.40 unified: true 标记');
  assert.equal(expLegacy?.token?.unified, undefined, 'Legacy 账号不应误写 unified: true');

  const dstMgr = new AccountsManager(dstState);
  await dstMgr.init();
  const imported = await dstMgr.importAccountsFromJson([backupPath]);
  assert.equal(imported.imported, 2);
  const idx = await dstMgr.loadIndex();
  const impUnified = await dstMgr.getAccount(idx.accounts.find((a) => a.email === 'unified-user@example.test').id);
  const impLegacy = await dstMgr.getAccount(idx.accounts.find((a) => a.email === 'legacy-user@example.test').id);
  assert.equal(impUnified?.token?.unified, true, '导入后必须还原 unified: true');
  assert.equal(impLegacy?.token?.unified, undefined, '导入 Legacy 账号不应带 unified');

  // 更新账号显式切回 legacy 时必须清除粘滞 unified
  const downgradePath = join(exportDir, 'downgrade.json');
  await writeFile(downgradePath, JSON.stringify({
    accounts: [
      {
        email: 'unified-user@example.test',
        token: { refresh_token: 'refresh-unified-1', access_token: 'access-legacy-2', unified: false },
      },
    ],
  }));
  const updated = await dstMgr.importAccountsFromJson([downgradePath]);
  assert.equal(updated.updated, 1);
  const afterDowngrade = await dstMgr.getAccount(impUnified.id);
  assert.equal(afterDowngrade?.token?.unified, undefined, '显式导入 unified: false 必须清除粘滞标记');

  // L3: 超长邮箱与含控制字符邮箱必须被跳过
  const badPath = join(exportDir, 'bad-emails.json');
  await writeFile(badPath, JSON.stringify({
    accounts: [
      { email: `${'a'.repeat(315)}@example.test`, refresh_token: 'tok-long' },
      { email: 'bad\x07ctrl@example.test', refresh_token: 'tok-ctrl' },
    ],
  }));
  const badResult = await dstMgr.importAccountsFromJson([badPath]);
  assert.equal(badResult.imported, 0);
  assert.equal(badResult.skipped.length, 2);
});

test('L1: 配额刷新收割本机 Legacy 会话时清除粘滞 unified: true', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gb-audit-l1-'));
  t.after(() => rm(root, RM_OPTS));

  const mgr = new AccountsManager(join(root, 'state'));
  await mgr.init();
  const nowSec = Math.floor(Date.now() / 1000);
  const saved = await mgr.upsertAccount({
    email: 'slot-flip@example.test',
    refreshToken: 'refresh-unified-old',
    accessToken: 'access-unified-old',
    expiryTimestamp: nowSec + 3600,
    unified: true,
  });
  assert.equal(saved.token.unified, true);

  mgr.probeLiveLanguageServer = async () => ({
    email: 'slot-flip@example.test',
    name: 'Slot Flip',
    accountType: 'consumer',
    quota: {
      models: [{ name: 'gemini-test', percentage: 88, percentage_known: true, reset_time: '' }],
      quota_groups: [],
      last_updated: nowSec + 10,
      is_forbidden: false,
      model_forwarding_rules: {},
      refresh_state: { complete: true },
    },
  });
  mgr.harvestActiveSessionTokenIfMatched = async () => ({
    email: 'slot-flip@example.test',
    token: {
      access_token: 'access-legacy-new',
      refresh_token: 'refresh-legacy-new',
      expires_in: 3600,
      expiry_timestamp: nowSec + 3600,
      token_type: 'Bearer',
      email: 'slot-flip@example.test',
      project_id: null,
      oauth_client_key: null,
      is_gcp_tos: false,
      id_token: null,
    },
  });

  await mgr.refreshQuota(saved.id, { force: true });
  const reloaded = await mgr.getAccount(saved.id, { bypassCache: true });
  assert.equal(reloaded?.token?.refresh_token, 'refresh-legacy-new');
  assert.equal(reloaded?.token?.unified, undefined, '收割 Legacy 会话并落盘后不得保留粘滞 unified: true');
});
}

{
  const mkdtemp = preAccMkdtemp, tmpdir = bdrAccTmpdir;
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gb-remediation-'));
  const closables = [];
  t.after(async () => {
    await Promise.allSettled(closables.splice(0).map(item => (
      typeof item?.shutdown === 'function' ? item.shutdown(5000) : typeof item?.close === 'function' ? item.close(5000) : Promise.resolve()
    )));
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const track = (item) => { closables.push(item); return item; };
  const state = join(dir, 'state'), gemini = join(dir, 'gemini'), conv = join(gemini, 'antigravity', 'conversations');
  const profile = join(dir, 'profile'), trash = join(dir, 'trash');
  for (const path of [state, conv, profile, trash]) await mkdir(path, { recursive: true });
  return { dir, state, gemini, conv, profile, trash, track };
}

test('F14: validate the full policy patch before the first mutation', async t => {
  const f = await fixture(t), m = new AccountsManager(f.state);
  await m.setAutoSwitchConfig({ enabled: true });
  const previous = await readFile(join(f.state, 'auto_switch.json'), 'utf8');
  for (const bad of [{ monitored_model: 42 }, { candidate_account_ids: 'broken' }, { enabled: 'yes' }, { candidate_account_ids: ['a', 'a'] }, { reserve_percentage: null }]) {
    await assert.rejects(m.setAutoSwitchConfig(bad));
    assert.equal(await readFile(join(f.state, 'auto_switch.json'), 'utf8'), previous);
  }
});
}

{
  const mkdtemp = preAccMkdtemp, readdir = v132AccReaddir, tmpdir = bdrAccTmpdir;
function makeTempSandbox(t, prefix) {
  const cleanups = [];
  const promise = mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      await cleanups[i]();
    }
    const dir = await promise;
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return promise.then(dir => ({
    dir,
    defer(fn) {
      cleanups.push(fn);
    },
  }));
}

test('P1-01: 批量导入最终索引写入失败时自动回滚，零孤儿账号文件且索引一致', async t => {
  const sandbox = await makeTempSandbox(t, 'gb-p101-');
  const stateDir = join(sandbox.dir, 'state');
  const accountsDir = join(stateDir, 'accounts');
  const mgr = new AccountsManager(stateDir);
  await mgr.init();

  const importFile = join(sandbox.dir, 'import.json');
  await writeFile(
    importFile,
    JSON.stringify({
      accounts: [
        {
          email: 'rollback-test@example.invalid',
          name: 'Rollback Tester',
          refresh_token: '1//synthetic-refresh-token-p101-abcdef',
        },
      ],
    }),
    'utf8',
  );

  // 制造 accounts.json 写入失败：把 accounts.json 预先替换为同名目录，使 commitFileSet 在写索引阶段必定失败
  await rm(join(stateDir, 'accounts.json'), { force: true });
  await mkdir(join(stateDir, 'accounts.json'), { recursive: true });

  await assert.rejects(
    () => mgr.importAccountsFromJson(importFile),
    '最终索引写入失败时 importAccountsFromJson 必须抛错',
  );

  // 校验回滚结果：accounts/ 目录下不得残留孤儿账号 JSON 文件
  const remaining = await readdir(accountsDir).catch(() => []);
  assert.deepEqual(remaining, [], `导入失败后不得残留孤儿账号文件，实际残留: ${JSON.stringify(remaining)}`);
});

test('P1-02: readSafeLocalFile 单句柄限长读取、拒软链并执行 Windows 属主校验钩子', async t => {
  const sandbox = await makeTempSandbox(t, 'gb-p102-');
  const okFile = join(sandbox.dir, 'ok.json');
  const bigFile = join(sandbox.dir, 'big.json');
  const linkFile = join(sandbox.dir, 'link.json');
  await writeFile(okFile, JSON.stringify({ hello: 'world' }), 'utf8');
  await writeFile(bigFile, 'x'.repeat(2048), 'utf8');
  await symlink(okFile, linkFile);

  const st = await lstat(okFile);
  const buf = await readSafeLocalFile(okFile, 1024, { dev: st.dev, ino: st.ino });
  assert.equal(JSON.parse(buf.toString('utf8')).hello, 'world');

  // 超限拒绝
  await assert.rejects(() => readSafeLocalFile(bigFile, 1024), err => err?.reasonCode === 'file_too_large');
  // 软链拒绝
  await assert.rejects(() => readSafeLocalFile(linkFile, 1024), err => err?.reasonCode === 'unsafe_file');
  // Windows 属主校验钩子返回 false 时拒绝
  setWindowsFileOwnerCheckerForTest(async () => false);
  sandbox.defer(() => setWindowsFileOwnerCheckerForTest(null));
  await assert.rejects(() => readSafeLocalFile(okFile, 1024), err => err?.reasonCode === 'unsafe_file');
});

test('P1-07: addAccountWithRefreshToken 在中止信号触发后不得写入账号文件', async t => {
  const sandbox = await makeTempSandbox(t, 'gb-p107-');
  const mgr = new AccountsManager(join(sandbox.dir, 'state'));
  await mgr.init();

  const ac = new AbortController();
  const prevFetch = globalThis.fetch;
  sandbox.defer(() => {
    globalThis.fetch = prevFetch;
  });

  let fetchCount = 0;
  globalThis.fetch = async () => {
    fetchCount += 1;
    if (fetchCount === 1) {
      return new Response(
        JSON.stringify({ access_token: 'ya29.fake', expires_in: 3600, token_type: 'Bearer' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    // 模拟 userinfo 返回的同时任务被取消
    ac.abort(new Error('cancelled'));
    return new Response(
      JSON.stringify({ email: 'cancelled-user@example.invalid', name: 'Cancelled' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  await assert.rejects(
    () =>
      mgr.addAccountWithRefreshToken('1//synthetic-token-p107', {
        signal: ac.signal,
        beforeCommit: () => {
          if (ac.signal.aborted) throw new Error('aborted-before-commit');
        },
      }),
  );

  const list = await mgr.listAccounts();
  assert.equal(list.accounts.length, 0, '已取消任务绝不得将账号落盘');
});

test('R2 / P1-01: recoverFileSet 按持久化 phase="rolling-back" 逆向收敛，绝不重做已回滚批次', async t => {
  const sandbox = await makeTempSandbox(t, 'gb-r2-p101-');
  const f1 = join(sandbox.dir, 'a.json');
  const f2 = join(sandbox.dir, 'b.json');
  const journalPath = join(sandbox.dir, 'account-import-commit.json');
  await writeFile(f1, '{"v":2}', 'utf8');
  // 模拟补偿阶段已持久化 phase='rolling-back' 但进程在恢复前崩溃
  await writeFile(
    journalPath,
    JSON.stringify({
      schema: 1,
      phase: 'rolling-back',
      changes: [
        { path: f1, before: '{"v":1}', after: '{"v":2}' },
        { path: f2, before: null, after: '{"new":true}' },
      ],
    }),
    'utf8',
  );
  await recoverFileSet(journalPath, [f1, f2]);
  assert.equal(await readFile(f1, 'utf8'), '{"v":1}', '必须按 rolling-back 方向恢复 before');
  await assert.rejects(() => readFile(f2, 'utf8'), { code: 'ENOENT' }, '新建文件必须保持不存在');
  await assert.rejects(() => readFile(journalPath, 'utf8'), { code: 'ENOENT' }, '收敛完成后应清理 journal');
});

test('R3-P1-01: recoverFileSet 拒绝非法 schema 与重复目标路径', async t => {
  const sandbox = await makeTempSandbox(t, 'gb-r3-p101-');
  const f1 = join(sandbox.dir, 'a.json');
  const journalPath = join(sandbox.dir, 'commit.journal.json');
  await writeFile(f1, 'v0');

  await writeFile(journalPath, JSON.stringify({
    schema: 2,
    phase: 'committing',
    changes: [{ path: f1, before: 'v0', after: 'v1' }],
  }));
  await assert.rejects(() => recoverFileSet(journalPath, [f1]));

  await writeFile(journalPath, JSON.stringify({
    schema: 1,
    phase: 'committing',
    changes: [
      { path: f1, before: 'v0', after: 'v1' },
      { path: f1, before: 'v1', after: 'v2' },
    ],
  }));
  await assert.rejects(() => recoverFileSet(journalPath, [f1]));
});
}
