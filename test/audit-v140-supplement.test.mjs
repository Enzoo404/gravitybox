import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AccountsManager, MockKeychainAdapter, syncAccountToKeychain, buildGoOauthPayload } from '../dist/accounts.js';
import { AccountSwitchService } from '../dist/account-switch.js';
import { readLocalSessionCredentialsFromHost } from '../dist/account-session-reader.js';
import { IdempotencyStore } from '../dist/ipc-idempotency.js';
import {
  ANTIGRAVITY_VSCDB_KEYS,
  encodeOauthTokenTopicPayload,
  encodeUserStatusTopicPayload,
  replaceTopicRow,
} from '../dist/upstream/state-vscdb-schema.js';
import { setActiveLocale } from '../dist/i18n.js';
import { loadProxyConfigFromStateDir } from '../dist/proxy.js';
import { resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');

async function fileExists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function createStateVscdb(profileDir, account) {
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
  const dir = await mkdtemp(join(tmpdir(), 'gb-s01-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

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
  await createStateVscdb(profileDir, accA);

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

  // Switch A -> B: desktop & CLI both move to B.
  await service.switchAccount(accB.id);
  const cliAfterSwitch = await readFile(cliPath, 'utf8');
  assert.match(cliAfterSwitch, /s01-b@example\.invalid/);

  // Inject CLI write failure during rollback B -> A.
  failNextCliWrite = true;
  const partialRes = await service.rollback();
  assert.equal(partialRes.partial, true);
  assert.equal(partialRes.cliPending, 1);

  // Desktop rolled back to A, CLI still on B, journal enters cli-rollback-pending (not rolled-back).
  assert.equal((await manager.loadIndex()).current_account_id, accA.id);
  assert.match(await readFile(cliPath, 'utf8'), /s01-b@example\.invalid/);
  const infoWhilePending = await service.recoveryInfo();
  assert.equal(infoWhilePending.available, true);
  assert.equal(infoWhilePending.status, 'cli-rollback-pending');
  assert.equal(infoWhilePending.pending, true);
  assert.equal(infoWhilePending.containsCredentials, true);

  // Starting a new switch while CLI rollback is pending must be rejected.
  await assert.rejects(() => service.switchAccount(accB.id), /未完成/);

  // Clear fault and retry rollback: only CLI step runs, converges to rolled-back.
  failNextCliWrite = false;
  const retryRes = await service.rollback();
  assert.notEqual(retryRes.partial, true);
  assert.equal(await readFile(cliPath, 'utf8'), cliPayloadA);
  const infoAfterRetry = await service.recoveryInfo();
  assert.equal(infoAfterRetry.status, 'rolled-back');
  assert.equal(infoAfterRetry.pending, false);
  assert.equal(infoAfterRetry.containsCredentials, false);

  // Subsequent rollback now properly reports already rolled back.
  await assert.rejects(() => service.rollback(), /已撤销/);
});

test('S01: rollback preserves externally re-authenticated CLI credentials and reports partial warning', async (t) => {
  setActiveLocale('zh-Hans');
  const dir = await mkdtemp(join(tmpdir(), 'gb-s01-ext-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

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
  await createStateVscdb(profileDir, accA);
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
  // External user re-logged CLI into account C.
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
  const dir = await mkdtemp(join(tmpdir(), 'gb-s05-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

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

  await createStateVscdb(profileDir, accB);
  const keychain = new MockKeychainAdapter();
  await syncAccountToKeychain(accA, keychain);

  const manager = new AccountsManager(stateDir);
  await assert.rejects(
    () => manager.saveCurrentAccount({ keychain, homeDir, profileDir }),
    (err) => err?.code === 'session_identity_conflict',
  );
  assert.equal((await manager.loadIndex()).accounts.length, 0, 'conflicting session must not be saved');

  // Same email across keychain and state.vscdb merges cleanly and keeps fresher token.
  await syncAccountToKeychain({ ...accB, token: { ...accB.token, access_token: 'older-b', expiry_timestamp: nowSec + 10 } }, keychain);
  const saved = await manager.saveCurrentAccount({ keychain, homeDir, profileDir });
  assert.equal(saved.email, 'fresh-b@example.invalid');
  assert.equal(saved.token.access_token, 'access-b');
});

test('S06: local account scan confirmation binds scanToken to exact previewed files and rejects mid-flight changes', async (t) => {
  setActiveLocale('zh-Hans');
  const dir = await mkdtemp(join(tmpdir(), 'gb-s06-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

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

  // Another tool drops a second account file during the confirmation window.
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

  // Re-preview captures both files; even if another unrelated supported path appears during confirmation,
  // committing with preview2.scanToken imports ONLY the 2 previewed files (never the unpreviewed 3rd source).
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
  const dir = await mkdtemp(join(tmpdir(), 'gb-s07-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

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
  // Target account changes during confirmation window -> rejected.
  await manager.upsertAccount({
    id: acc.id,
    email: acc.email,
    token: { access_token: 'a2', refresh_token: 'r2', expiry_timestamp: Math.floor(Date.now() / 1000) + 7200 },
  });
  await assert.rejects(() => service.consumeAndVerifyPreflightToken(issued1.token, acc.id), /发生变化/);

  // Wrong target ID -> rejected.
  const issued2 = await service.issuePreflightToken(acc.id);
  await assert.rejects(() => service.consumeAndVerifyPreflightToken(issued2.token, 'other-id'), /已失效/);

  // Valid token succeeds once and cannot be replayed.
  const issued3 = await service.issuePreflightToken(acc.id);
  await service.consumeAndVerifyPreflightToken(issued3.token, acc.id);
  await assert.rejects(() => service.consumeAndVerifyPreflightToken(issued3.token, acc.id), /已失效/);
});

test('S08: internal account files and local CLI session files reject symbolic links', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-s08-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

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

test('S10: IdempotencyStore scrubs expired bytes on startup, honors persist:false, and enforces byte limits', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-s10-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const cachePath = join(dir, 'ipc-idempotency-cache.json');
  // 1. Expired disk record must be removed on hydration.
  await writeFile(
    cachePath,
    JSON.stringify({
      version: 1,
      entries: [{ key: 'expired-k', at: Date.now() - 120_000, fingerprint: 'fp1', result: { ok: true, secret: 'stale-bytes' } }],
    }),
    'utf8',
  );
  const store1 = new IdempotencyStore({ persistPath: cachePath, resultTtlMs: 60_000, maxEntryBytes: 512 });
  assert.equal(await fileExists(cachePath), false, 'expired cache file should be unlinked on startup');

  // 2. Non-persistable (sensitive) command replays in memory but never touches disk.
  const res1 = store1.reserveWithToken('sensitive-k', 'fp-sens', () => {});
  assert.equal(res1.state, 'owner');
  store1.complete('sensitive-k', { ok: true, authUrl: 'https://accounts.google.com/example' }, res1.token, { persist: false });
  assert.equal(await fileExists(cachePath), false, 'persist:false response must never be written to disk');

  // 3. Oversized entry is skipped on disk persistence while normal entry persists.
  const resBig = store1.reserveWithToken('big-k', 'fp-big', () => {});
  assert.equal(resBig.state, 'owner');
  store1.complete('big-k', { ok: true, blob: 'x'.repeat(2048) }, resBig.token, { persist: true });
  assert.equal(await fileExists(cachePath), false, 'oversized entry should not be persisted');

  const resSmall = store1.reserveWithToken('small-k', 'fp-small', () => {});
  assert.equal(resSmall.state, 'owner');
  store1.complete('small-k', { ok: true, id: 'ok-1' }, resSmall.token, { persist: true });
  assert.equal(await fileExists(cachePath), true);
  const raw = await readFile(cachePath, 'utf8');
  assert.match(raw, /ok-1/);
  assert.equal(raw.includes('accounts.google.com'), false);
});

test('S11: expired completed recovery journal auto-purges credentials while preserving pending/cli-rollback-pending', async (t) => {
  setActiveLocale('zh-Hans');
  const dir = await mkdtemp(join(tmpdir(), 'gb-s11-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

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

  // Advance clock beyond 7 days.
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

  // Pending cli-rollback-pending journal must NOT be pruned even after 8 days.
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
  const dir = await mkdtemp(join(tmpdir(), 'gb-10-handoff-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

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
  await createStateVscdb(profileDir, accA);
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

  // Trigger partial CLI rollback failure -> journal transitions to cli-rollback-pending.
  failCli = true;
  const partial = await svc1.rollback();
  assert.equal(partial.partial, true);

  // Reconstruct the exact crash window: journal is cli-rollback-pending AND rollbackPath was not unlinked yet.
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

  // Restart with a brand-new service instance after fault clears: must reconcile without journal_modified error!
  failCli = false;
  const svc2 = makeService();
  const recovered = await svc2.rollback();
  assert.notEqual(recovered.partial, true);
  assert.equal(await readFile(cliPath, 'utf8'), cliPayloadA);
  assert.equal(await fileExists(rollbackPath), false, 'stale rollbackPath must be unlinked after recovery');
  assert.equal((await svc2.recoveryInfo()).status, 'rolled-back');
});

test('03-prestage: preparePendingRecoveryPurge propagates write errors, skips live accounts on restart, and drains deleted accounts', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-03-prestage-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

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

  // 1) Queue write failure must throw (never swallowed) so account deletion can abort safely.
  await assert.rejects(
    () => service.preparePendingRecoveryPurge(
      { id: acc.id, email: acc.email },
      { writeQueue: async () => { throw new Error('ENOSPC: queue write failed'); } },
    ),
    /ENOSPC/,
  );

  // 2) Pre-staging before crash (account still exists): restart drain cancels intent and preserves journal.
  await service.preparePendingRecoveryPurge({ id: acc.id, email: acc.email });
  const drainLive = await service.drainPendingRecoveryPurges();
  assert.equal(drainLive.cleared, 0);
  assert.equal(drainLive.remaining, 0);
  assert.match(await readFile(journalPath, 'utf8'), /secret-pre03/);

  // 3) Pre-staging + account deleted + immediate crash before purge: restart drain scrubs journal cleanly.
  await service.preparePendingRecoveryPurge({ id: acc.id, email: acc.email });
  await manager.deleteAccount(acc.id);
  const drainDeleted = await service.drainPendingRecoveryPurges();
  assert.equal(drainDeleted.cleared, 1);
  assert.equal(drainDeleted.remaining, 0);
  assert.equal((await readFile(journalPath, 'utf8')).includes('secret-pre03'), false);
});

test('01/08/09 contracts: Node proxy Keychain authRef loader, NSIS post-lock re-verify, and strict backendRequest ok===true', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-01-proxy-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // 01: Node startup loader assembles manualUrl from clean endpoint + Keychain ref without writing secrets to config.json.
  const cfgPath = join(dir, 'config.json');
  await writeFile(
    cfgPath,
    JSON.stringify({
      antigravityProxyMode: 'manual',
      antigravityProxyManualUrl: 'http://127.0.0.1:7890',
      antigravityProxyAuthRef: 'manual-proxy-test-ref',
    }),
    'utf8',
  );
  const loaded = loadProxyConfigFromStateDir(dir, {
    readKeychainAuth: (ref) => (ref === 'manual-proxy-test-ref' ? 'proxyuser:proxypass' : null),
  });
  assert.equal(loaded.mode, 'manual');
  assert.equal(loaded.manualUrl, 'http://proxyuser:proxypass@127.0.0.1:7890');
  const diskCfg = await readFile(cfgPath, 'utf8');
  assert.equal(diskCfg.includes('proxypass'), false);

  // 08: NSIS Uninstall section re-verifies target ownership AFTER acquiring install dir lock.
  const nsi = await readFile(join(ROOT, 'tools', 'gravitybox-win.nsi'), 'utf8');
  const uninstallSection = nsi.slice(nsi.indexOf('Section "Uninstall"'));
  const lockIdx = uninstallSection.indexOf('Call un.AcquireInstallDirLock');
  const postLockVerifyIdx = uninstallSection.indexOf('Call un.VerifyUninstallTarget', lockIdx);
  const firstDeleteIdx = uninstallSection.indexOf('RMDir /r "$INSTDIR\\resources"');
  assert.ok(lockIdx > 0 && postLockVerifyIdx > lockIdx && postLockVerifyIdx < firstDeleteIdx, 'NSIS must re-verify target after lock and before deletion');

  // 09: Windows backendRequest strictly requires ok === true (rejects malformed/missing ok).
  const tauriTs = await readFile(join(ROOT, 'windows', 'app', 'src', 'lib', 'tauri.ts'), 'utf8');
  assert.match(tauriTs, /if \(!res \|\| typeof res !== 'object' \|\| Array\.isArray\(res\)\)/);
  assert.match(tauriTs, /if \(rec\.ok !== true\)/);
});
