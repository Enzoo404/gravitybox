import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  resolveClearEvidenceMoves,
  reverifySnapshotSourceBeforeMove,
  verifySnapshotIntegrity,
} from '../dist/maintenance-integrity.js';
import { computePathFingerprint } from '../dist/maintenance-journal.js';

function makeManifest(overrides = {}) {
  return {
    id: 'snap-test-1',
    createdAt: '2026-06-15T12:00:00.000Z',
    entries: [],
    ...overrides,
  };
}

test('resolveClearEvidenceMoves 优先不可变 clearEvidence，其次已提交 clear 事务，其余返回 null', () => {
  const clearMoves = [{ from: '/a', to: '/b', status: 'moved' }];
  const txMoves = [{ from: '/c', to: '/d', status: 'moved' }];

  assert.deepEqual(
    resolveClearEvidenceMoves(
      makeManifest({
        clearEvidence: { moves: clearMoves },
        transaction: { purpose: 'clear', phase: 'committed', moves: txMoves },
      }),
    ),
    clearMoves,
  );

  assert.deepEqual(
    resolveClearEvidenceMoves(
      makeManifest({
        transaction: { purpose: 'clear', phase: 'committed', moves: txMoves },
      }),
    ),
    txMoves,
  );

  assert.equal(
    resolveClearEvidenceMoves(
      makeManifest({
        transaction: { purpose: 'restore', phase: 'committed', moves: txMoves },
      }),
    ),
    null,
  );

  assert.equal(
    resolveClearEvidenceMoves(
      makeManifest({
        transaction: { purpose: 'clear', phase: 'prepared', moves: txMoves },
      }),
    ),
    null,
  );

  assert.equal(resolveClearEvidenceMoves(makeManifest()), null);
});

test('verifySnapshotIntegrity 覆盖空目标、缺失/符号链接、无证据、路径/类型/指纹/部分精度与 sidecar 校验', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-maint-int-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const origFile = join(dir, 'orig', 'sample.db');
  const vaultFile = join(dir, 'vault', 'sample.db');
  const origWal = join(dir, 'orig', 'sample.db-wal');
  const vaultWal = join(dir, 'vault', 'sample.db-wal');
  await mkdir(join(dir, 'vault'), { recursive: true });
  await writeFile(vaultFile, 'sqlite-main-bytes');
  await writeFile(vaultWal, 'sqlite-wal-bytes');

  const mainFp = await computePathFingerprint(vaultFile);
  const walFp = await computePathFingerprint(vaultWal);
  assert.ok(mainFp && walFp);

  const validMove = {
    from: origFile,
    to: vaultFile,
    status: 'moved',
    kind: mainFp.kind,
    size: mainFp.size,
    digest: mainFp.digest,
    digestPrecision: mainFp.precision,
  };
  const validWalMove = {
    from: origWal,
    to: vaultWal,
    status: 'moved',
    kind: walFp.kind,
    size: walFp.size,
    digest: walFp.digest,
    digestPrecision: walFp.precision,
  };

  // 1) Empty targets -> corrupted
  const emptyRes = await verifySnapshotIntegrity(makeManifest({ clearEvidence: { moves: [validMove] } }), []);
  assert.equal(emptyRes.status, 'corrupted');

  // 2) Valid target + requiredSidecars -> verified
  const okRes = await verifySnapshotIntegrity(makeManifest({ clearEvidence: { moves: [validMove, validWalMove] } }), [
    { from: origFile, to: vaultFile, requiredSidecars: [{ from: origWal, to: vaultWal }] },
  ]);
  assert.equal(okRes.status, 'verified');
  assert.equal(okRes.verifiedPaths.size, 2);

  // 3) Missing artifact -> corrupted
  const missingRes = await verifySnapshotIntegrity(makeManifest({ clearEvidence: { moves: [validMove] } }), [
    { from: origFile, to: join(dir, 'vault', 'missing.db') },
  ]);
  assert.equal(missingRes.status, 'corrupted');

  // 4) Symlink artifact -> corrupted
  if (process.platform !== 'win32') {
    const symPath = join(dir, 'vault', 'sym.db');
    await symlink(vaultFile, symPath);
    const symRes = await verifySnapshotIntegrity(
      makeManifest({ clearEvidence: { moves: [{ ...validMove, to: symPath }] } }),
      [{ from: origFile, to: symPath }],
    );
    assert.equal(symRes.status, 'corrupted');
  }

  // 5) Legacy manifest missing clearEvidence -> unverified
  const noEvRes = await verifySnapshotIntegrity(makeManifest(), [{ from: origFile, to: vaultFile }]);
  assert.equal(noEvRes.status, 'unverified');

  // 6) Evidence missing matching record -> unverified
  const unmatchedRes = await verifySnapshotIntegrity(makeManifest({ clearEvidence: { moves: [validWalMove] } }), [
    { from: origFile, to: vaultFile },
  ]);
  assert.equal(unmatchedRes.status, 'unverified');

  // 7) Source path mismatch -> corrupted
  const wrongFromRes = await verifySnapshotIntegrity(
    makeManifest({ clearEvidence: { moves: [{ ...validMove, from: join(dir, 'orig', 'other.db') }] } }),
    [{ from: origFile, to: vaultFile }],
  );
  assert.equal(wrongFromRes.status, 'corrupted');

  // 8) Artifact kind mismatch (recorded directory, actual file) -> corrupted
  const wrongKindRes = await verifySnapshotIntegrity(
    makeManifest({ clearEvidence: { moves: [{ ...validMove, kind: 'directory' }] } }),
    [{ from: origFile, to: vaultFile }],
  );
  assert.equal(wrongKindRes.status, 'corrupted');

  // 9) Malformed digest / negative size -> unverified
  const badMetaRes = await verifySnapshotIntegrity(
    makeManifest({ clearEvidence: { moves: [{ ...validMove, digest: 'not-hex' }] } }),
    [{ from: origFile, to: vaultFile }],
  );
  assert.equal(badMetaRes.status, 'unverified');

  // 10) Partial digest precision -> unverified
  const partialRes = await verifySnapshotIntegrity(
    makeManifest({ clearEvidence: { moves: [{ ...validMove, digestPrecision: 'partial' }] } }),
    [{ from: origFile, to: vaultFile }],
  );
  assert.equal(partialRes.status, 'unverified');

  // 11) Tampered sidecar content -> corrupted
  await writeFile(vaultWal, 'tampered-wal-bytes');
  const tamperedRes = await verifySnapshotIntegrity(
    makeManifest({ clearEvidence: { moves: [validMove, validWalMove] } }),
    [{ from: origFile, to: vaultFile, requiredSidecars: [{ from: origWal, to: vaultWal }] }],
  );
  assert.equal(tamperedRes.status, 'corrupted');
  assert.equal(tamperedRes.failedPath, vaultWal);
});

test('reverifySnapshotSourceBeforeMove 检测搬运前 TOCTOU 内容替换与删除', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-maint-toctou-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const target = join(dir, 'snap.bin');
  await writeFile(target, 'original-content');
  const fp = await computePathFingerprint(target);
  assert.ok(fp);
  const expected = { size: fp.size, digest: fp.digest, kind: fp.kind };

  // Unchanged file passes
  await reverifySnapshotSourceBeforeMove(target, expected);

  // Content modified after precheck -> throws SNAPSHOT_CHANGED_AFTER_PRECHECK
  await writeFile(target, 'mutated-content!');
  await assert.rejects(() => reverifySnapshotSourceBeforeMove(target, expected), /SNAPSHOT_CHANGED_AFTER_PRECHECK/);

  // Deleted file -> throws SNAPSHOT_CHANGED_AFTER_PRECHECK
  await unlink(target);
  await assert.rejects(() => reverifySnapshotSourceBeforeMove(target, expected), /SNAPSHOT_CHANGED_AFTER_PRECHECK/);
});
