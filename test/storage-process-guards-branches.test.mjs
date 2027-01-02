import assert from 'node:assert/strict';
import { mkdir, readFile, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import {
  applicationChannel,
  detectInstalledChannels,
  isLanguageServerCommandForTarget,
  isLanguageServerExecutableForApp,
  probeBundleCapabilities,
  savedApplicationChannel,
  targetForApp,
} from '../dist/application-target.js';
import {
  atomicJson,
  atomicText,
  commitAccountAndIndex,
  commitFileSet,
  readJsonStrictOrMissing,
  readOptionalJson,
  recoverAccountCommit,
  recoverFileSet,
  sanitizeError,
} from '../dist/files.js';
import { acquireProcessLease, cleanupStaleOrphanLocks, withProcessLease } from '../dist/process-lock.js';
import { createSandbox } from './helpers/sandbox.mjs';

test('files.ts: strict/optional JSON readers, compact relaxed writes, file-set rollback & account commit recovery, and URL credential redaction', async (t) => {
  const sandbox = await createSandbox(t, 'gb-files-branches-');

  // readJsonStrictOrMissing & readOptionalJson
  const missingPath = join(sandbox.dir, 'missing.json');
  assert.equal(await readJsonStrictOrMissing(missingPath), null);
  assert.equal(await readOptionalJson(missingPath), null);

  const arrayPath = join(sandbox.dir, 'arr.json');
  await atomicJson(arrayPath, [1, 2, 3], undefined, { compact: true, durability: 'relaxed' });
  assert.equal(await readFile(arrayPath, 'utf8'), '[1,2,3]\n');
  await assert.rejects(() => readJsonStrictOrMissing(arrayPath), /Expected JSON object/);

  const corruptPath = join(sandbox.dir, 'corrupt.json');
  await atomicText(corruptPath, '{not-json', undefined, { durability: 'relaxed' });
  assert.equal(await readOptionalJson(corruptPath, 'corrupt-label'), null);
  await assert.rejects(() => readJsonStrictOrMissing(corruptPath));

  const validObjPath = join(sandbox.dir, 'obj.json');
  await atomicJson(validObjPath, { ok: true });
  assert.deepEqual(await readJsonStrictOrMissing(validObjPath), { ok: true });

  // recoverFileSet invalid journal shapes (bad schema, bad phase, duplicate path, out-of-scope path, external modification)
  const journalPath = join(sandbox.dir, 'set.journal.json');
  const fileA = join(sandbox.dir, 'a.txt');
  const fileB = join(sandbox.dir, 'b.txt');
  await writeFile(fileA, 'orig-a');
  await writeFile(fileB, 'orig-b');

  await writeFile(
    journalPath,
    JSON.stringify({ schema: 2, changes: [{ path: fileA, before: 'orig-a', after: 'new-a' }] }),
  );
  await assert.rejects(() => recoverFileSet(journalPath, [fileA]));

  await writeFile(
    journalPath,
    JSON.stringify({ schema: 1, phase: 'unknown', changes: [{ path: fileA, before: 'orig-a', after: 'new-a' }] }),
  );
  await assert.rejects(() => recoverFileSet(journalPath, [fileA]));

  await writeFile(
    journalPath,
    JSON.stringify({
      schema: 1,
      phase: 'committing',
      changes: [
        { path: fileA, before: 'orig-a', after: 'new-a' },
        { path: fileA, before: 'new-a', after: 'final-a' },
      ],
    }),
  );
  await assert.rejects(() => recoverFileSet(journalPath, [fileA]));

  await writeFile(
    journalPath,
    JSON.stringify({ schema: 1, phase: 'committing', changes: [{ path: fileB, before: 'orig-b', after: 'new-b' }] }),
  );
  await assert.rejects(() => recoverFileSet(journalPath, [fileA]));

  // Rolling-back phase restores files in reverse order
  await writeFile(fileA, 'new-a');
  await writeFile(
    journalPath,
    JSON.stringify({
      schema: 1,
      phase: 'rolling-back',
      changes: [
        { path: fileA, before: 'orig-a', after: 'new-a' },
        { path: fileB, before: null, after: 'orig-b' },
      ],
    }),
  );
  await recoverFileSet(journalPath, [fileA, fileB]);
  assert.equal(await readFile(fileA, 'utf8'), 'orig-a');
  assert.equal(await readOptionalJson(fileB), null);

  // commitFileSet normal commit & delete
  await commitFileSet(journalPath, [
    { path: fileA, after: 'updated-a' },
    { path: fileB, after: null },
  ]);
  assert.equal(await readFile(fileA, 'utf8'), 'updated-a');

  // commitAccountAndIndex + recoverAccountCommit (rolling-back + invalid journal)
  const accountsDir = join(sandbox.dir, 'accounts');
  await mkdir(accountsDir, { recursive: true });
  const accPath = join(accountsDir, 'acc-1.json');
  const idxPath = join(sandbox.dir, 'index.json');
  await commitAccountAndIndex(accPath, { id: 'acc-1' }, idxPath, { activeId: 'acc-1' });
  assert.deepEqual(await readJsonStrictOrMissing(accPath), { id: 'acc-1' });

  const commitJournal = `${idxPath}.commit.json`;
  await writeFile(
    commitJournal,
    JSON.stringify({
      accountPath: accPath,
      indexPath: idxPath,
      phase: 'rolling-back',
      beforeAccount: '{"id":"acc-0"}\n',
      beforeIndex: '{"activeId":"acc-0"}\n',
      afterAccount: '{"id":"acc-1"}\n',
      afterIndex: '{"activeId":"acc-1"}\n',
    }),
  );
  await writeFile(accPath, '{"id":"acc-1"}\n');
  await writeFile(idxPath, '{"activeId":"acc-1"}\n');
  await recoverAccountCommit(idxPath);
  assert.deepEqual(await readJsonStrictOrMissing(accPath), { id: 'acc-0' });

  await writeFile(
    commitJournal,
    JSON.stringify({
      accountPath: join(sandbox.dir, 'outside.txt'),
      indexPath: idxPath,
      beforeAccount: null,
      beforeIndex: null,
      afterAccount: '{}',
      afterIndex: '{}',
    }),
  );
  await assert.rejects(() => recoverAccountCommit(idxPath));

  // sanitizeError edge cases: email username, @ in query/path, proxy-authorization, long error truncation
  const s1 = sanitizeError('proxy failed at http://user@example.invalid:secretPass@example.invalid:8080/p');
  assert.ok(!s1.includes('secretPass') && s1.includes('[REDACTED_API_KEY]@example.invalid:8080'));
  const s2 = sanitizeError('curl http://alice:p@ss/word@127.0.0.1:8888/api');
  assert.ok(!s2.includes('p@ss/word') && s2.includes('127.0.0.1:8888'));
  const s3 = sanitizeError('https://api.example.invalid/v1?email=demo@example.invalid');
  assert.ok(s3.includes('https://api.example.invalid/v1?email=demo@example.invalid'));
  const s4 = sanitizeError('Proxy-Authorization: Basic dXNlcjpwYXNz and Bearer tok_123456', ['custom-secret']);
  assert.ok(s4.includes('[REDACTED_TOKEN]') && !s4.includes('dXNlcjpwYXNz'));
  const s5 = sanitizeError('x'.repeat(350));
  assert.equal(s5.length, 303);
  assert.ok(s5.endsWith('...'));
});

test('process-lock.ts: cleanupStaleOrphanLocks, releaseSync, re-entrant lease, corrupt/dead-PID reclaim, and symlink rejection', async (t) => {
  const sandbox = await createSandbox(t, 'gb-lock-branches-');
  const lockPath = join(sandbox.dir, 'accounts.lock');

  // cleanupStaleOrphanLocks on nonexistent dir -> 0
  assert.equal(await cleanupStaleOrphanLocks(join(sandbox.dir, 'no-such-dir', 'a.lock')), 0);

  // Create stale & fresh orphan/rel remnants plus symlink remnant
  const staleOrphan = `${lockPath}.orphan-old`;
  const freshRel = `${lockPath}.rel-new`;
  const linkOrphan = `${lockPath}.orphan-link`;
  await writeFile(staleOrphan, 'x');
  await writeFile(freshRel, 'y');
  await symlink(freshRel, linkOrphan);
  const oldDate = new Date(Date.now() - 20 * 60_000);
  await utimes(staleOrphan, oldDate, oldDate);

  const removed = await cleanupStaleOrphanLocks(lockPath, 60_000);
  assert.equal(removed, 1);

  // acquireProcessLease + releaseSync
  const syncLease = await acquireProcessLease(lockPath, 1000);
  syncLease.releaseSync();
  // Calling releaseSync twice is a safe no-op
  syncLease.releaseSync();

  // Re-entrant withProcessLease
  let innerRan = false;
  await withProcessLease(lockPath, async () => {
    await withProcessLease(lockPath, async () => {
      innerRan = true;
    });
  });
  assert.equal(innerRan, true);

  // Reclaim stale lock owned by provably dead PID
  await writeFile(lockPath, JSON.stringify({ pid: 99999999, nonce: 'dead-owner' }));
  const deadReclaimed = await acquireProcessLease(lockPath, 2000);
  await deadReclaimed.release();

  // Reclaim corrupt old lock file (mtime > 15s ago, invalid PID)
  await writeFile(lockPath, 'corrupt-content');
  const past = new Date(Date.now() - 30_000);
  await utimes(lockPath, past, past);
  const corruptReclaimed = await acquireProcessLease(lockPath, 2000);
  await corruptReclaimed.release();

  // Symlink lock path must be rejected
  await symlink(freshRel, lockPath);
  await assert.rejects(() => acquireProcessLease(lockPath, 500));
});

test('application-target.ts: channel validation, Windows/macOS LS executable & command matching, and bundle capability fallback', async (t) => {
  const sandbox = await createSandbox(t, 'gb-apptarget-branches-');

  assert.equal(applicationChannel(undefined), 'stable');
  assert.equal(applicationChannel('stable'), 'stable');
  assert.throws(() => applicationChannel('insiders'));
  assert.throws(() => applicationChannel('nightly'));
  assert.equal(savedApplicationChannel('insiders'), 'stable');

  // detectInstalledChannels with custom applicationsDir (missing vs present)
  const emptyApps = join(sandbox.dir, 'AppsEmpty');
  await mkdir(emptyApps, { recursive: true });
  assert.deepEqual(detectInstalledChannels('stable', emptyApps).channels, []);

  const withApp = join(sandbox.dir, 'AppsFull');
  await mkdir(join(withApp, 'Antigravity.app'), { recursive: true });
  assert.deepEqual(detectInstalledChannels('stable', withApp).channels, ['stable']);

  // probeBundleCapabilities fallback when asar is absent + rejects Insiders path
  const missingBundle = join(sandbox.dir, 'Antigravity.app');
  const caps = probeBundleCapabilities(missingBundle);
  assert.equal(caps.architecture, 'wcv-hub');
  assert.equal(caps.dataDirectoryName, 'antigravity');
  assert.throws(() => probeBundleCapabilities('/Applications/Antigravity - Insiders.app'));

  // Windows path & architecture-suffixed language_server matching (cross-platform)
  const winApp = 'C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity';
  const winTarget = targetForApp(winApp, sandbox.dir);
  assert.equal(
    isLanguageServerExecutableForApp(
      'C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity\\resources\\language_server_windows_x64.exe',
      winApp,
      true,
    ),
    true,
  );
  assert.equal(
    isLanguageServerExecutableForApp('C:\\Users\\demo\\Other\\language_server_windows_x64.exe', winApp, true),
    false,
  );
  assert.equal(isLanguageServerExecutableForApp('', winApp, true), false);
  assert.equal(
    isLanguageServerCommandForTarget(
      '"C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity\\resources\\language_server_windows_x64.exe" --app_data_dir antigravity',
      winTarget,
    ),
    true,
  );
  assert.equal(
    isLanguageServerCommandForTarget(
      '\\\\?\\C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity\\resources\\language_server_windows_x64.exe --app_data_dir=antigravity',
      winTarget,
    ),
    true,
  );
  assert.equal(
    isLanguageServerCommandForTarget(
      '"C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity\\resources\\language_server_windows_x64.exe" --app_data_dir other-dir',
      winTarget,
    ),
    false,
  );
});
