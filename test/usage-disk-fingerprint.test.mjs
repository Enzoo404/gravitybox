import assert from 'node:assert/strict';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { computeSummaryDiskFingerprint } from '../dist/usage/summary-disk-fingerprint.js';

async function makeSandbox(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

test('T9: computeSummaryDiskFingerprint samples DB and WAL head/tail when discoveredStats cache hits with identical dev/ino/mtimeMs/size', async (t) => {
  const dir = await makeSandbox(t, 'gb-v146-fp-ntfs-');
  const ledgerPath = join(dir, 'usage-ledger-v2.sqlite');
  const dbPath = join(dir, 'state.vscdb');
  const walPath = `${dbPath}-wal`;
  const archivedPath = join(dir, 'usage-archived-events.json');
  const rateLocksPath = join(dir, 'usage-rate-locks.json');

  const fixedTime = new Date('2026-06-15T12:00:00.000Z');
  const fixedMs = fixedTime.getTime();

  const makeBuf = (fillByte, headCounter, tailByte) => {
    const buf = Buffer.alloc(256, fillByte);
    buf.writeUInt32BE(headCounter, 24);
    buf[255] = tailByte;
    return buf;
  };

  await writeFile(ledgerPath, makeBuf(0x10, 1, 0x01));
  await utimes(ledgerPath, fixedTime, fixedTime);
  await writeFile(dbPath, makeBuf(0x20, 1, 0x11));
  await utimes(dbPath, fixedTime, fixedTime);
  await writeFile(walPath, makeBuf(0x30, 1, 0x21));
  await utimes(walPath, fixedTime, fixedTime);

  const discoveredStats = new Map([
    [
      dbPath,
      {
        dev: 1001,
        ino: 2002,
        birthtimeMs: fixedMs,
        mtimeMs: fixedMs,
        size: 256,
        walMtimeMs: fixedMs,
        walSize: 256,
        at: fixedMs,
      },
    ],
  ]);

  const mockHost = {
    ledger: { path: ledgerPath },
    archivedEventsPath: archivedPath,
    rateLocksPath,
    calendarKey: () => '2026-06-15',
    remoteSyncRevision: 0,
    getPricingRevision: () => '1',
    rateLocksRevision: 0,
    onlineRemoteEnvSig: '',
    discoveryErrors: [],
    archivedUnavailable: false,
    knownAccounts: [],
    discoveredStats,
  };

  const fpBase = await computeSummaryDiskFingerprint(mockHost, [dbPath], 1, 1_781_524_800);
  const fpRepeat = await computeSummaryDiskFingerprint(mockHost, [dbPath], 1, 1_781_524_800);
  assert.equal(
    fpBase,
    fpRepeat,
    'unchanged files with identical discoveredStats must produce deterministic fingerprint',
  );

  // 1) Equal-size same-tick DB head overwrite (SQLite file_change_counter)
  await writeFile(dbPath, makeBuf(0x20, 2, 0x11));
  await utimes(dbPath, fixedTime, fixedTime);
  const fpDbHead = await computeSummaryDiskFingerprint(mockHost, [dbPath], 1, 1_781_524_800);
  assert.notEqual(fpDbHead, fpBase, 'DB head overwrite must invalidate fingerprint even when discoveredStats matches');

  // 2) Equal-size same-tick DB tail overwrite (last 64 bytes)
  await writeFile(dbPath, makeBuf(0x20, 2, 0x99));
  await utimes(dbPath, fixedTime, fixedTime);
  const fpDbTail = await computeSummaryDiskFingerprint(mockHost, [dbPath], 1, 1_781_524_800);
  assert.notEqual(
    fpDbTail,
    fpDbHead,
    'DB tail overwrite must invalidate fingerprint even when discoveredStats matches',
  );

  // 3) Equal-size same-tick WAL head overwrite
  await writeFile(walPath, makeBuf(0x30, 2, 0x21));
  await utimes(walPath, fixedTime, fixedTime);
  const fpWalHead = await computeSummaryDiskFingerprint(mockHost, [dbPath], 1, 1_781_524_800);
  assert.notEqual(
    fpWalHead,
    fpDbTail,
    'WAL head overwrite must invalidate fingerprint even when discoveredStats matches',
  );

  // 4) Equal-size same-tick WAL tail overwrite
  await writeFile(walPath, makeBuf(0x30, 2, 0x88));
  await utimes(walPath, fixedTime, fixedTime);
  const fpWalTail = await computeSummaryDiskFingerprint(mockHost, [dbPath], 1, 1_781_524_800);
  assert.notEqual(
    fpWalTail,
    fpWalHead,
    'WAL tail overwrite must invalidate fingerprint even when discoveredStats matches',
  );

  // 5) walSize === 0 skips WAL sampling while still detecting DB content mutations
  discoveredStats.set(dbPath, {
    dev: 1001,
    ino: 2002,
    birthtimeMs: fixedMs,
    mtimeMs: fixedMs,
    size: 256,
    walMtimeMs: 0,
    walSize: 0,
    at: fixedMs,
  });
  const fpNoWal1 = await computeSummaryDiskFingerprint(mockHost, [dbPath], 1, 1_781_524_800);
  await writeFile(walPath, makeBuf(0x30, 99, 0x77));
  await utimes(walPath, fixedTime, fixedTime);
  const fpNoWal2 = await computeSummaryDiskFingerprint(mockHost, [dbPath], 1, 1_781_524_800);
  assert.equal(fpNoWal1, fpNoWal2, 'walSize === 0 branch must not sample -wal');

  await writeFile(dbPath, makeBuf(0x20, 3, 0x99));
  await utimes(dbPath, fixedTime, fixedTime);
  const fpNoWal3 = await computeSummaryDiskFingerprint(mockHost, [dbPath], 1, 1_781_524_800);
  assert.notEqual(fpNoWal3, fpNoWal2, 'walSize === 0 branch must still sample DB content');
});

test('PERF-1: bounded async pool preserves deterministic SHA-256 across 64 DBs and safely scopes sampledDbTags reuse', async (t) => {
  const dir = await makeSandbox(t, 'gb-perf1-fp-pool-');
  const ledgerPath = join(dir, 'usage-ledger-v2.sqlite');
  const ledgerWalPath = `${ledgerPath}-wal`;
  const archivedPath = join(dir, 'usage-archived-events.json');
  const rateLocksPath = join(dir, 'usage-rate-locks.json');
  const fixedTime = new Date('2026-06-15T12:00:00.000Z');
  const fixedMs = fixedTime.getTime();

  const makeBuf = (seed, counter) => {
    const buf = Buffer.alloc(256, seed & 0xff);
    buf.writeUInt32BE(counter, 24);
    buf[255] = (seed ^ counter) & 0xff;
    return buf;
  };

  await writeFile(ledgerPath, makeBuf(0x10, 1));
  await utimes(ledgerPath, fixedTime, fixedTime);

  const dbPaths = [];
  const discoveredStats = new Map();
  for (let i = 0; i < 64; i++) {
    const p = join(dir, `conv-${String(i).padStart(3, '0')}.db`);
    await writeFile(p, makeBuf(i + 1, 1));
    await utimes(p, fixedTime, fixedTime);
    const hasWal = i % 2 === 0;
    if (hasWal) {
      await writeFile(`${p}-wal`, makeBuf(i + 101, 1));
      await utimes(`${p}-wal`, fixedTime, fixedTime);
    }
    dbPaths.push(p);
    discoveredStats.set(p, {
      dev: 1001,
      ino: 3000 + i,
      birthtimeMs: fixedMs,
      mtimeMs: fixedMs,
      size: 256,
      walMtimeMs: hasWal ? fixedMs : 0,
      walSize: hasWal ? 256 : 0,
      at: fixedMs,
    });
  }

  const mockHost = {
    ledger: { path: ledgerPath },
    archivedEventsPath: archivedPath,
    rateLocksPath,
    calendarKey: () => '2026-06-15',
    remoteSyncRevision: 0,
    getPricingRevision: () => '1',
    rateLocksRevision: 0,
    onlineRemoteEnvSig: '',
    discoveryErrors: [],
    archivedUnavailable: false,
    knownAccounts: [],
    discoveredStats,
  };

  // Reversed input order must yield bit-for-bit identical digest to sorted order
  const fpSorted = await computeSummaryDiskFingerprint(mockHost, dbPaths, 1, 1_781_524_800);
  const sampledDbTags = new Map();
  const fpReversedWithCache = await computeSummaryDiskFingerprint(
    mockHost,
    [...dbPaths].reverse(),
    1,
    1_781_524_800,
    { sampledDbTags },
  );
  assert.equal(fpReversedWithCache, fpSorted, 'pooled hashing must be order-invariant and deterministic');
  assert.equal(sampledDbTags.size, 64, 'single-request tag map must capture all 64 discovered DBs');

  // Reusing sampledDbTags on unchanged DBs still produces identical fingerprint
  const fpReused = await computeSummaryDiskFingerprint(mockHost, dbPaths, 1, 1_781_524_800, { sampledDbTags });
  assert.equal(fpReused, fpSorted);

  // Mutating ledger-wal (as happens during cache-miss save/pin) MUST still change fingerprint even with sampledDbTags!
  await writeFile(ledgerWalPath, makeBuf(0x77, 9));
  await utimes(ledgerWalPath, fixedTime, fixedTime);
  const fpAfterLedgerWal = await computeSummaryDiskFingerprint(mockHost, dbPaths, 1, 1_781_524_800, { sampledDbTags });
  assert.notEqual(
    fpAfterLedgerWal,
    fpSorted,
    'single-request sampledDbTags reuse must always freshly sample ledger and ledger-wal metadata',
  );
  // A fresh probe without sampledDbTags must match fpAfterLedgerWal (next 30s check hits!)
  const fpFreshNextProbe = await computeSummaryDiskFingerprint(mockHost, dbPaths, 1, 1_781_524_800);
  assert.equal(fpFreshNextProbe, fpAfterLedgerWal, 'subsequent fresh probe must match post-miss fingerprint');

  // Updating statKey on 1 of 64 DBs forces re-sampling of that DB even when sampledDbTags is provided
  const targetDb = dbPaths[41];
  await writeFile(targetDb, makeBuf(42, 77));
  discoveredStats.set(targetDb, {
    ...discoveredStats.get(targetDb),
    mtimeMs: fixedMs + 5000,
  });
  const fpDbChanged = await computeSummaryDiskFingerprint(mockHost, dbPaths, 1, 1_781_524_800, { sampledDbTags });
  const fpDbChangedFresh = await computeSummaryDiskFingerprint(mockHost, dbPaths, 1, 1_781_524_800);
  assert.equal(fpDbChanged, fpDbChangedFresh);
  assert.notEqual(fpDbChanged, fpFreshNextProbe);
});
