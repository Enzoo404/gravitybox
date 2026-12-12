import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AccountsManager } from '../dist/accounts.js';
import { AccountSwitchService } from '../dist/account-switch.js';
import { handleAccountsWriteCommand } from '../dist/ipc/handlers/write-accounts.js';
import { setActiveLocale } from '../dist/i18n.js';

const ROOT = resolve(import.meta.dirname, '..');

async function fileExists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

test('B08-02: purgeRecoveryForDeletedAccount queues pending cleanup on write failure and drains cleanly on recovery', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-b08-02-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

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

  // 1. Delete account and inject a write failure into journal purge.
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

  // 2. If an interrupted transaction ('pending') is active, drain must preserve it and keep queue.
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

  // 3. Once the transaction finishes ('complete'), drain scrubs credentials and clears the queue.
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
  const dir = await mkdtemp(join(tmpdir(), 'gb-b08-02-ipc-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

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

  // Interrupted journal must be preserved and reported as pending in account_delete reply.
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
      switchService: service,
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

test('B08 doc alignment contracts: SECURITY.md, README.md, README_ZH.md, PROJECT.md', async () => {
  const [security, readmeEn, readmeZh, project] = await Promise.all([
    readFile(join(ROOT, 'SECURITY.md'), 'utf8'),
    readFile(join(ROOT, 'README.md'), 'utf8'),
    readFile(join(ROOT, 'README_ZH.md'), 'utf8'),
    readFile(join(ROOT, 'PROJECT.md'), 'utf8'),
  ]);

  // B08-08 / v1.4.0 release: SECURITY.md marks 1.4.x as current public stable release series
  assert.match(security, /\|\s*`1\.4\.x`\s*\|[^\n]*Supported[^\n]*current public stable release series/i);
  assert.match(security, /\|\s*`1\.3\.x`\s*\|[^\n]*Upgrade to the latest public stable release recommended/i);

  // B08-01A: SECURITY.md discloses Windows accounts/<id>.json plaintext token storage
  assert.match(security, /%APPDATA%\\GravityBox\\accounts\\<id>\.json/);
  assert.match(security, /filesystem ACLs are not encryption/i);

  // B08-04: Pure-data sync separated from SHA-256-verified installer downloads
  assert.match(security, /Pure-data sync/i);
  assert.match(security, /Downloading a macOS `\.dmg` or Windows `-setup\.exe`/i);
  assert.match(readmeEn, /Prefer inspecting before running\?/);
  assert.match(readmeZh, /如需先审阅再执行/);

  // B08-05: Client verifies Named Pipe server PID/SID/integrity; Node validates authToken
  assert.doesNotMatch(security, /server-side same-user SID/i);
  assert.match(security, /client helper \(`gravitybox-win-helper\.exe`\) verifies the pipe server's PID, same-user SID, and integrity level/i);
  assert.match(readmeEn, /client-verified \(PID\/SID\/integrity\) Named Pipe/i);
  assert.match(readmeZh, /客户端助手（<code>win-helper<\/code>）单句柄核验服务端 PID\/SID\/完整性/);
  assert.match(project, /客户端 `win-helper` 核验服务端 PID\/SID\/完整性/);

  // B08-06: Windows explicit-confirmation background process termination disclosed accurately
  assert.match(security, /terminating an isolated windowless background Antigravity process happens only after explicit user confirmation/i);
  assert.match(readmeEn, /isolated windowless background process requires explicit user confirmation/i);
  assert.match(readmeZh, /仅在用户显式确认且复核无可见顶层窗口后/);

  // B08-07: Official bundle vs read-only analytics vs confirmed switch writes & ambiguous commit halt
  assert.match(readmeEn, /modified only during an explicitly confirmed account switch/i);
  assert.match(readmeZh, /仅在用户主动确认切号时按事务写入官方/);

  // B08-10: 6-page console & no absolute feature-parity overclaim
  assert.match(readmeEn, /6-Page Desktop Console/);
  assert.doesNotMatch(readmeEn, /5-Page Desktop Console|feature-parity/i);
  assert.match(readmeZh, /六页桌面主控制台/);
  assert.doesNotMatch(readmeZh, /五页桌面主控制台|功能对等/);

  // B08-11: Recycle Bin vs Windows in-app maintenance-trash fallback
  assert.match(security, /maintenance-trash/);
  assert.match(readmeEn, /maintenance-trash/);
  assert.match(readmeZh, /maintenance-trash/);

  // Audience isolation red line: README.md must never mention Chinese localization / dictionary / native_upstream
  assert.doesNotMatch(readmeEn, /汉化|词典|dictionary|hot-sync|native_upstream/i);
});
