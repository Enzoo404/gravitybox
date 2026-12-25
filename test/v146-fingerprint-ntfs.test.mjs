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
