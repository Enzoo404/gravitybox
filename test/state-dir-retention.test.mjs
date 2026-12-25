import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, readdirSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  formatSanitizedDiagError,
  resetDiagLogThrottleForTest,
  warnThrottled,
} from '../dist/diag-log.js';
import {
  SqliteReadSnapshot,
  closeSqliteReadPool,
  setIdleWorkerTtlForTest,
} from '../dist/sqlite-read.js';
import { atomicJson } from '../dist/files.js';
import {
  pruneReportsDirectory,
  pruneQuotaRejectedDirectory,
  trashRetiredLocalizationFiles,
  runStateDirRetentionMaintenance,
} from '../dist/state-dir-retention.js';
import { UsageStatsManager } from '../dist/usage.js';
import {
  canSkipArchivedEventsParse,
  computeArchivedEventsFileStamp,
  persistCommittedArchivedFileStamp,
} from '../dist/usage/manager-persistence.js';
import { inspectCleanableArtifacts } from '../tools/clean-artifacts.mjs';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('pruneReportsDirectory keeps latest N ui-strings/pending versions, protects currentVersion, and leaves manual reports intact', async (t) => {
  const dir = makeTempDir('gb-ret-reports-');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const baseSec = Math.floor(Date.now() / 1000) - 10_000;
  const versions = ['2.30.0', '2.31.0', '2.32.0', '2.33.0', '2.34.0', '2.35.0'];
  versions.forEach((v, idx) => {
    const uiPath = join(dir, `ui-strings-${v}.json`);
    const pendPath = join(dir, `pending-${v}.json`);
    writeFileSync(uiPath, `{"v":"${v}"}`);
    writeFileSync(pendPath, `{"v":"${v}"}`);
    const ts = new Date((baseSec + idx * 100) * 1000);
    utimesSync(uiPath, ts, ts);
    utimesSync(pendPath, ts, ts);
  });
  // Manual/offline report must never be deleted by automated version rotation
  writeFileSync(join(dir, 'coverage.json'), '{"manual":true}');
  writeFileSync(join(dir, '界面覆盖清单.md'), '# manual');

  // Protect older version 2.30.0 as currentVersion -> should keep 2.30.0 + newest 2 (2.35.0, 2.34.0)
  const res = await pruneReportsDirectory(dir, { keepVersions: 3, currentVersion: '2.30.0' });
  assert.equal(res.removedUiStrings, 3);
  assert.equal(res.removedPending, 3);

  const remaining = readdirSync(dir).sort();
  assert.deepEqual(remaining, [
    'coverage.json',
    'pending-2.30.0.json',
    'pending-2.34.0.json',
    'pending-2.35.0.json',
    'ui-strings-2.30.0.json',
    'ui-strings-2.34.0.json',
    'ui-strings-2.35.0.json',
    '界面覆盖清单.md',
  ]);
});

test('pruneQuotaRejectedDirectory enforces both 14-day TTL and max file count cap', async (t) => {
  const dir = makeTempDir('gb-ret-qr-');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const nowMs = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;
  // 4 stale files (20 days old)
  for (let i = 0; i < 4; i++) {
    const p = join(dir, `old-${i}.json`);
    writeFileSync(p, '{}');
    const oldTime = new Date(nowMs - (20 + i) * dayMs);
    utimesSync(p, oldTime, oldTime);
  }
  // 13 fresh files (within last 2 days)
  for (let i = 0; i < 13; i++) {
    const p = join(dir, `fresh-${String(i).padStart(2, '0')}.json`);
    writeFileSync(p, '{}');
    const freshTime = new Date(nowMs - (13 - i) * 60_000);
    utimesSync(p, freshTime, freshTime);
  }

  const res = await pruneQuotaRejectedDirectory(dir, { maxFiles: 10, maxAgeMs: 14 * dayMs, nowMs });
  assert.equal(res.removedExpired, 4);
  assert.equal(res.removedOverflow, 3);
  const remaining = readdirSync(dir).sort();
  assert.equal(remaining.length, 10);
  assert.equal(remaining[0], 'fresh-03.json');
  assert.equal(remaining[9], 'fresh-12.json');

  // runStateDirRetentionMaintenance handles missing dirs cleanly without throwing
  const emptyState = makeTempDir('gb-ret-empty-');
  t.after(() => rmSync(emptyState, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const emptyRes = await runStateDirRetentionMaintenance(emptyState);
  assert.deepEqual(emptyRes, { removedUiStrings: 0, removedPending: 0, removedQuotaRejected: 0, trashedRetiredFiles: 0 });
});

test('trashRetiredLocalizationFiles moves obsolete dictionary cache/backup files to Trash while preserving personal 词典 directory', async (t) => {
  const stateDir = makeTempDir('gb-ret-retired-state-');
  const trashDir = makeTempDir('gb-ret-retired-trash-');
  t.after(() => {
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(trashDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // Create retired files + personal dictionary folder + colliding filename already in trash
  writeFileSync(join(stateDir, 'last-valid-dictionary.json'), '{"retired":true}');
  writeFileSync(join(stateDir, 'native-language-backup.plist'), '<plist/>');
  mkdirSync(join(stateDir, '词典'), { recursive: true });
  writeFileSync(join(stateDir, '词典', 'personal.json'), '{"keep":true}');
  writeFileSync(join(trashDir, 'last-valid-dictionary.json'), '{"older":true}');

  const res = await runStateDirRetentionMaintenance(stateDir, { trashDir, nowMs: 1_798_174_899_000 });
  assert.equal(res.trashedRetiredFiles, 2);
  assert.equal(existsSync(join(stateDir, 'last-valid-dictionary.json')), false);
  assert.equal(existsSync(join(stateDir, 'native-language-backup.plist')), false);
  // Personal dictionary folder must never be touched
  assert.equal(existsSync(join(stateDir, '词典', 'personal.json')), true);
  // Both files landed safely in trash without overwriting existing trash file
  const trashedNames = readdirSync(trashDir).sort();
  assert.equal(trashedNames.length, 3);
  assert.ok(trashedNames.includes('native-language-backup.plist'));
  assert.ok(trashedNames.some((n) => n.startsWith('last-valid-dictionary.') && n.endsWith('.json')));
  assert.equal(readFileSync(join(trashDir, 'last-valid-dictionary.json'), 'utf8'), '{"older":true}');

  // Second run is a no-op
  const second = await trashRetiredLocalizationFiles(stateDir, { trashDir });
  assert.deepEqual(second.trashedFiles, []);
});

test('atomicJson supports compact single-line mode while keeping default pretty-print for human configs', async (t) => {
  const dir = makeTempDir('gb-compact-json-');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const sample = { a: 1, nested: { b: [1, 2, 3] } };
  const prettyPath = join(dir, 'pretty.json');
  const compactPath = join(dir, 'compact.json');
  await atomicJson(prettyPath, sample);
  await atomicJson(compactPath, sample, undefined, { compact: true });

  const prettyRaw = readFileSync(prettyPath, 'utf8');
  const compactRaw = readFileSync(compactPath, 'utf8');
  assert.ok(prettyRaw.includes('\n  '), 'default atomicJson stays pretty-printed');
  assert.equal(compactRaw.includes('\n  '), false, 'compact atomicJson omits indentation');
  assert.deepEqual(JSON.parse(compactRaw), sample);
});

test('loadRateLocksOnce checks authoritative SQLite before reading mirror: skips corrupt mirror in largeLedger and does not block DB locks', async (t) => {
  const dir = makeTempDir('gb-rl-order-');
  const geminiDir = makeTempDir('gb-rl-order-gem-');
  let dirB = null;
  let mgrA = null;
  let mgrB = null;
  t.after(async () => {
    if (mgrB) await mgrB.shutdown(1000);
    if (dirB) rmSync(dirB, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    if (mgrA) await mgrA.shutdown(1000);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(geminiDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // Case A: ledger.locks() throws RATE_LOCKS_EXCEED_MEMORY_LIMIT -> switches to largeLedger immediately even if mirror JSON is corrupt!
  writeFileSync(join(dir, 'usage-rate-locks.json'), '{broken-corrupt-mirror');
  mgrA = new UsageStatsManager({ stateDir: dir, geminiDir });
  mgrA.ledger.locks = async () => {
    throw new Error('RATE_LOCKS_EXCEED_MEMORY_LIMIT');
  };
  await mgrA.loadRateLocks();
  assert.equal(mgrA.largeLedger, true);
  assert.equal(mgrA.rateLocksFileFatal, false, 'must never parse dead mirror when DB exceeds memory limit');
  assert.equal(mgrA.rateLocksUnavailable, false);

  // Case B: SQLite has authoritative locks, legacy mirror is corrupt -> DB locks still load, mirror is fenced against overwrite
  dirB = makeTempDir('gb-rl-order-b-');
  const corruptRaw = '{corrupt-mirror-do-not-overwrite';
  writeFileSync(join(dirB, 'usage-rate-locks.json'), corruptRaw);
  mgrB = new UsageStatsManager({ stateDir: dirB, geminiDir });
  const key = 'a'.repeat(64);
  const price = { model: 'gemini-4-neon', input: 3, output: 15, cached: 0.15 };
  await mgrB.ledger.saveLocks({ [key]: { usd: 0.42, price } });
  await mgrB.loadRateLocks();
  assert.equal(mgrB.rateLocksUnavailable, false, 'authoritative DB locks must stay available despite corrupt mirror');
  assert.equal(mgrB.rateLocksFileFatal, true, 'mirror overwrite must remain fenced');
  assert.equal(mgrB.rateLocks[key]?.usd, 0.42);
  // Saving another lock must persist to SQLite without overwriting the corrupt external mirror file
  const key2 = 'b'.repeat(64);
  mgrB.rateLocks[key2] = { usd: 0.88, price };
  mgrB.dirtyRateLockKeys.add(key2);
  await mgrB.saveRateLocks();
  assert.equal(readFileSync(join(dirB, 'usage-rate-locks.json'), 'utf8'), corruptRaw, 'corrupt external mirror must not be overwritten');
  const dbLocksAfter = await mgrB.ledger.locks();
  assert.equal(dbLocksAfter[key2]?.usd, 0.88);
});

test('largeLedger skips re-parsing usage-archived-events.json when file stamp matches committed SQLite stamp', async (t) => {
  const dir = makeTempDir('gb-arch-skip-');
  const geminiDir = makeTempDir('gb-arch-skip-gem-');
  let mgr = null;
  let mgr2 = null;
  t.after(async () => {
    if (mgr2) await mgr2.shutdown(1000);
    if (mgr) await mgr.shutdown(1000);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(geminiDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const archivedPath = join(dir, 'usage-archived-events.json');
  writeFileSync(archivedPath, JSON.stringify({
    version: 1,
    databases: {
      'antigravity/old.db': {
        archivedAt: '2026-11-23T00:00:00.000Z',
        generationsScanned: 1,
        skippedLargeRecords: 0,
        events: [{
          event_key: 'c'.repeat(64),
          model: 'gemini-4-neon',
          input_tokens: 100,
          output_tokens: 50,
          cached_tokens: 0,
          total_tokens: 150,
          timestamp_seconds: Math.floor(Date.now() / 1000) - 3600,
        }],
      },
    },
  }));

  mgr = new UsageStatsManager({ stateDir: dir, geminiDir });
  await mgr.ledger.save([{
    event_key: 'c'.repeat(64),
    model: 'gemini-4-neon',
    input_tokens: 100,
    output_tokens: 50,
    cached_tokens: 0,
    total_tokens: 150,
    timestamp_seconds: Math.floor(Date.now() / 1000) - 3600,
  }]);
  await persistCommittedArchivedFileStamp(mgr);
  const stamp = await computeArchivedEventsFileStamp(archivedPath);
  assert.ok(stamp);

  // New manager in largeLedger mode reads committedArchivedFileStamp from ledgerState and skips parsing
  mgr2 = new UsageStatsManager({ stateDir: dir, geminiDir });
  const state = await mgr2.ledger.ledgerState();
  assert.equal(state.archivedFileStamp, stamp);
  mgr2.largeLedger = true;
  mgr2.largeLedgerBaselinePresent = true;
  mgr2.committedArchivedFileStamp = state.archivedFileStamp;
  assert.equal(await canSkipArchivedEventsParse(mgr2), true);

  // Modifying usage-archived-events.json invalidates the stamp immediately
  writeFileSync(archivedPath, JSON.stringify({ version: 1, databases: {} }) + ' ');
  assert.equal(await canSkipArchivedEventsParse(mgr2), false);
});

test('clean-artifacts inspect supports dry-run and --keep-rust', (t) => {
  const dir = makeTempDir('gb-clean-art-');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  mkdirSync(join(dir, 'build'), { recursive: true });
  writeFileSync(join(dir, 'build', 'a.bin'), Buffer.alloc(1024));
  mkdirSync(join(dir, 'windows/app/src-tauri/target'), { recursive: true });
  writeFileSync(join(dir, 'windows/app/src-tauri/target', 'b.bin'), Buffer.alloc(2048));

  const all = inspectCleanableArtifacts(dir, { keepRust: false });
  assert.equal(all.items.length, 2);
  assert.equal(all.totalBytes, 3072);
  assert.equal(existsSync(join(dir, 'build', 'a.bin')), true, 'inspect must never delete files');

  const noRust = inspectCleanableArtifacts(dir, { keepRust: true });
  assert.equal(noRust.items.length, 1);
  assert.equal(noRust.items[0].rel, 'build');
});

test('diag-log sanitizes emails, tokens, and local paths while throttling repeated errors', (t) => {
  resetDiagLogThrottleForTest();
  t.after(() => resetDiagLogThrottleForTest());

  const err = Object.assign(
    new Error('failed for alice@example.test at /Users/alice/app/state.vscdb and C:\\Users\\bob\\data with Bearer test-token-12345 and sk-test12345678'),
    { code: 'SQLITE_BUSY' },
  );
  const formatted = formatSanitizedDiagError(err);
  assert.equal(formatted.code, 'SQLITE_BUSY');
  assert.equal(formatted.message.includes('alice@example.test'), false);
  assert.equal(formatted.message.includes('/Users/alice'), false);
  assert.equal(formatted.message.includes('C:\\Users\\bob'), false);
  assert.equal(formatted.message.includes('test-token-12345'), false);
  assert.equal(formatted.message.includes('sk-test12345678'), false);
  assert.match(formatted.message, /\[REDACTED_EMAIL\]/);
  assert.match(formatted.message, /<path>/);

  const emitted = [];
  const origWarn = console.warn;
  console.warn = (...args) => emitted.push(args.join(' '));
  t.after(() => { console.warn = origWarn; });

  assert.equal(warnThrottled('usage-ledger', 'ledger save failed', err, { windowMs: 60_000, nowMs: 1_000 }), true);
  assert.equal(warnThrottled('usage-ledger', 'ledger save failed', err, { windowMs: 60_000, nowMs: 10_000 }), false);
  assert.equal(warnThrottled('usage-ledger', 'ledger save failed', err, { windowMs: 60_000, nowMs: 20_000 }), false);
  assert.equal(warnThrottled('usage-ledger', 'ledger save failed', err, { windowMs: 60_000, nowMs: 62_000 }), true);
  assert.equal(emitted.length, 2);
  assert.match(emitted[0], /\[GravityBox:diag\]\[usage-ledger\] ledger save failed \(SQLITE_BUSY\):/);
  assert.match(emitted[1], /\(\+2 suppressed\)$/);
});

test('diag-log ignoreMissing suppresses ENOENT/ENOTDIR without hiding real corruption or permission errors', (t) => {
  resetDiagLogThrottleForTest();
  t.after(() => resetDiagLogThrottleForTest());

  const emitted = [];
  const origWarn = console.warn;
  console.warn = (...args) => emitted.push(args.join(' '));
  t.after(() => { console.warn = origWarn; });

  const enoent = Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
  const enotdir = Object.assign(new Error('ENOTDIR: not a directory'), { code: 'ENOTDIR' });
  const corrupt = new SyntaxError('Unexpected token } in JSON');

  assert.equal(warnThrottled('usage-cache', 'load file cache failed', enoent, { ignoreMissing: true, nowMs: 1_000 }), false);
  assert.equal(warnThrottled('usage-cache', 'load file cache failed', enotdir, { ignoreMissing: true, nowMs: 1_001 }), false);
  assert.equal(warnThrottled('usage-cache', 'load file cache failed', corrupt, { ignoreMissing: true, nowMs: 1_002 }), true);
  assert.equal(emitted.length, 1);
  assert.match(emitted[0], /\(SyntaxError\):/);
});

test('sqlite-read cancels idle TTL timer when a pooled worker is re-acquired so active queries are never killed', async (t) => {
  const dir = makeTempDir('gb-sqlite-pool-ttl-');
  const dbPath = join(dir, 'sample.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY); INSERT INTO items VALUES (42);');
  db.close();

  await closeSqliteReadPool();
  setIdleWorkerTtlForTest(80);
  t.after(async () => {
    setIdleWorkerTtlForTest();
    await closeSqliteReadPool();
  });
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  // 1. Open and close a snapshot so its worker is parked in idleWorkers with an 80ms TTL timer.
  const first = new SqliteReadSnapshot(dbPath);
  const firstRes = await first.query('SELECT id FROM items');
  assert.equal(firstRes.ok, true);
  await first.close();

  // 2. Immediately re-acquire the same pooled worker and hold it past the 80ms TTL window.
  const second = new SqliteReadSnapshot(dbPath);
  try {
    await new Promise((resolve) => setTimeout(resolve, 180));

    // 3. The stale idle timer must have been cancelled; the active worker must remain alive and responsive.
    const secondRes = await second.query('SELECT id FROM items');
    assert.equal(secondRes.ok, true, `re-acquired pooled worker must not be terminated by stale idle TTL: ${secondRes.error ?? ''}`);
    assert.equal(Number(secondRes.rows[0]?.id), 42);
  } finally {
    await second.close();
  }
});
