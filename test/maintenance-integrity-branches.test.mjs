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
import {
  assertSafeDirectoryChain,
  collectSupersededFallbackSnapshots,
  ensureSafeAncestors,
  extractExpectedSidecars,
  formatClearedBytesLabel,
  hasAllExpectedSidecarsPresent,
  hasForbiddenRelativeSegment,
  inspectProcessStateForHost,
  isAllowedMaintenanceEntryPath,
  isSqliteSidecarTarget,
  isTrashPermissionError,
  probeBrowserStateForHost,
  probeHostStateForHost,
} from '../dist/maintenance-safety.js';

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

test('maintenance-safety: sidecar 判定与严格提取、禁区段检测、目录链守卫、快照回收与进程探针回退', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-maint-safety-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  // 1) isSqliteSidecarTarget / hasForbiddenRelativeSegment / isTrashPermissionError / formatClearedBytesLabel
  assert.equal(isSqliteSidecarTarget('directory', { isUsageDb: true, explicitFlag: true }), false);
  assert.equal(isSqliteSidecarTarget('file', { explicitFlag: false, isUsageDb: true }), false);
  assert.equal(isSqliteSidecarTarget('file', { explicitFlag: true }), true);
  assert.equal(isSqliteSidecarTarget('file', { hasRecordedSidecars: true }), true);
  assert.equal(isSqliteSidecarTarget('file', { isUsageDb: true }), true);
  assert.equal(isSqliteSidecarTarget('file', { isSingleLegacyRoot: true }), true);
  assert.equal(isSqliteSidecarTarget('file', { filePath: '/tmp/foo.sqlite3' }), true);
  assert.equal(isSqliteSidecarTarget('file', { filePath: '/tmp/foo.txt' }), false);

  assert.equal(hasForbiddenRelativeSegment(dir, dir), true);
  assert.equal(hasForbiddenRelativeSegment(dir, join(dir, '..', 'outside')), true);
  assert.equal(hasForbiddenRelativeSegment(dir, join(dir, 'sub', 'State.VSCDB')), true);
  assert.equal(hasForbiddenRelativeSegment(dir, join(dir, 'sub', 'Local Storage', 'x')), true);
  assert.equal(hasForbiddenRelativeSegment(dir, join(dir, 'cache', 'safe.bin')), false);

  assert.equal(isTrashPermissionError({ code: 'EPERM' }), true);
  assert.equal(isTrashPermissionError({ code: 'EACCES' }), true);
  assert.equal(isTrashPermissionError({ code: 'ENOENT' }), false);
  assert.equal(isTrashPermissionError(null), false);

  assert.equal(formatClearedBytesLabel(Number.NaN), '0 B');
  assert.equal(formatClearedBytesLabel(0), '0 B');
  assert.equal(formatClearedBytesLabel(-5), '0 B');
  assert.equal(formatClearedBytesLabel(512), '512 B');
  assert.equal(formatClearedBytesLabel(2_500), '3 KB');
  assert.equal(formatClearedBytesLabel(2_500_000), '2.5 MB');
  assert.equal(formatClearedBytesLabel(1_250_000_000), '1.25 GB');

  // 2) assertSafeDirectoryChain & ensureSafeAncestors
  const rootDir = join(dir, 'root');
  const fileAsRoot = join(dir, 'root-file');
  await mkdir(join(rootDir, 'a', 'b'), { recursive: true });
  await writeFile(fileAsRoot, 'x', 'utf8');
  await writeFile(join(rootDir, 'not-a-dir'), 'x', 'utf8');

  await ensureSafeAncestors(rootDir, join(rootDir, 'a', 'b', 'leaf.bin'));
  await assert.rejects(
    () =>
      assertSafeDirectoryChain(rootDir, join(dir, 'outside.bin'), {
        boundaryError: 'BOUNDARY',
        rootError: 'ROOT',
        segmentError: 'SEG',
      }),
    /BOUNDARY/,
  );
  await assert.rejects(
    () =>
      assertSafeDirectoryChain(fileAsRoot, join(fileAsRoot, 'child'), {
        boundaryError: 'BOUNDARY',
        rootError: 'ROOT',
        segmentError: 'SEG',
      }),
    /ROOT/,
  );
  await assert.rejects(
    () =>
      assertSafeDirectoryChain(rootDir, join(rootDir, 'not-a-dir', 'leaf'), {
        boundaryError: 'BOUNDARY',
        rootError: 'ROOT',
        segmentError: 'SEG',
      }),
    /SEG/,
  );
  // allowMissing: true skips ENOENT intermediate segment; allowMissing: false rejects ENOENT
  await assertSafeDirectoryChain(rootDir, join(rootDir, 'missing-seg', 'leaf'), {
    allowMissing: true,
    boundaryError: 'BOUNDARY',
    rootError: 'ROOT',
    segmentError: 'SEG',
  });
  await assert.rejects(() => ensureSafeAncestors(rootDir, join(rootDir, 'missing-seg', 'leaf')));

  // 3) extractExpectedSidecars & hasAllExpectedSidecarsPresent
  const fromDb = join(dir, 'orig', 'data.db');
  const toDb = join(dir, 'vault', 'data.db');
  await mkdir(join(dir, 'vault'), { recursive: true });
  await writeFile(`${toDb}-wal`, 'wal', 'utf8');

  assert.deepEqual(extractExpectedSidecars(makeManifest(), { to: '' }), []);
  assert.deepEqual(extractExpectedSidecars(makeManifest(), { to: toDb }), []);

  const goodWal = { suffix: '-wal', from: `${fromDb}-wal`, to: `${toDb}-wal` };
  const badSuffix = { suffix: '-evil', from: `${fromDb}-evil`, to: `${toDb}-evil` };
  const badPath = { suffix: '-shm', from: `${fromDb}-shm`, to: join(dir, 'other', 'data.db-shm') };
  const nonStrict = extractExpectedSidecars(makeManifest(), {
    from: fromDb,
    to: toDb,
    sidecars: [goodWal, goodWal, badSuffix, badPath, null],
  });
  assert.deepEqual(nonStrict, [goodWal]);
  assert.throws(
    () =>
      extractExpectedSidecars(
        makeManifest(),
        { from: fromDb, to: toDb, sidecars: [badPath] },
        { strict: true },
      ),
    /SNAPSHOT_SIDECAR_PATH_MISMATCH/,
  );

  // Legacy clearEvidence / transaction.moves 兼容 + strict 错位抛错
  const legacyManifest = makeManifest({
    transaction: {
      purpose: 'clear',
      phase: 'committed',
      moves: [
        { from: `${fromDb}-wal`, to: `${toDb}-wal`, status: 'moved' },
        { from: join(dir, 'wrong', 'data.db-shm'), to: `${toDb}-shm`, status: 'moved' },
      ],
    },
  });
  assert.equal(extractExpectedSidecars(legacyManifest, { from: fromDb, to: toDb }).length, 1);
  assert.throws(
    () => extractExpectedSidecars(legacyManifest, { from: fromDb, to: toDb }, { strict: true }),
    /SNAPSHOT_SIDECAR_PATH_MISMATCH/,
  );

  assert.equal(await hasAllExpectedSidecarsPresent(makeManifest(), { from: fromDb, to: toDb, sidecars: [goodWal] }), true);
  assert.equal(
    await hasAllExpectedSidecarsPresent(makeManifest(), {
      from: fromDb,
      to: toDb,
      sidecars: [goodWal, { suffix: '-shm', from: `${fromDb}-shm`, to: `${toDb}-shm` }],
    }),
    false,
  );

  // 4) collectSupersededFallbackSnapshots
  assert.deepEqual(await collectSupersededFallbackSnapshots(join(dir, 'does-not-exist'), 'x', 1), []);
  const fallbackRoot = join(dir, 'fallback');
  await mkdir(fallbackRoot, { recursive: true });
  await mkdir(join(fallbackRoot, 'unrelated-dir'), { recursive: true });
  await writeFile(join(fallbackRoot, 'GravityBox-缓存-9999'), 'file-not-dir', 'utf8');

  const writeSnap = async (id, manifestObj) => {
    const p = join(fallbackRoot, id);
    await mkdir(p, { recursive: true });
    await writeFile(
      join(p, '恢复清单.json'),
      typeof manifestObj === 'string' ? manifestObj : JSON.stringify(manifestObj),
      'utf8',
    );
    return p;
  };
  await writeSnap('GravityBox-缓存-5000', { id: '5000', transaction: { purpose: 'clear', phase: 'prepared' } });
  await writeSnap('GravityBox-缓存-4500', '{corrupt-json');
  await writeSnap('GravityBox-缓存-4000', { id: '4000', transaction: { purpose: 'clear', phase: 'committed' } });
  const supersededOld = await writeSnap('GravityBox-缓存-3000', {
    id: '3000',
    transaction: { purpose: 'clear', phase: 'committed' },
  });
  const rolledBackClear = await writeSnap('GravityBox-缓存-2000', {
    id: '2000',
    transaction: { purpose: 'clear', phase: 'rolled-back' },
  });
  const restoredSnap = await writeSnap('GravityBox-缓存-1000', {
    id: '1000',
    restoredAt: '2026-12-24T00:00:00.000Z',
    transaction: { purpose: 'restore', phase: 'committed' },
  });
  const superseded = await collectSupersededFallbackSnapshots(fallbackRoot, 'GravityBox-缓存-4000', 1);
  assert.deepEqual(superseded.sort(), [supersededOld, rolledBackClear, restoredSnap].sort());

  // 5) probeHostStateForHost / probeBrowserStateForHost / inspectProcessStateForHost
  const customThrowHost = {
    useDefaultRunningProbe: false,
    running: async () => {
      throw new Error('probe fail');
    },
    options: {
      appPath: '/Applications/Antigravity.app',
      browserRunning: async () => {
        throw new Error('browser fail');
      },
    },
    officialAgentDir: () => undefined,
  };
  assert.equal(await probeHostStateForHost(customThrowHost), 'unknown');
  assert.equal(await probeBrowserStateForHost(customThrowHost), 'unknown');
  const customRes = await inspectProcessStateForHost(customThrowHost);
  assert.equal(customRes.processProbeUnknown, true);
  assert.equal(customRes.browserState, 'unknown');

  const noAgentHost = {
    useDefaultRunningProbe: true,
    running: async () => false,
    options: {
      appPath: '/Applications/Antigravity.app',
      processProbe: async () => {
        throw new Error('ps unavailable');
      },
    },
    officialAgentDir: () => undefined,
  };
  assert.equal(await probeBrowserStateForHost(noAgentHost), 'stopped');
  const probeErrRes = await inspectProcessStateForHost(noAgentHost);
  assert.equal(probeErrRes.hostState, 'unknown');
  assert.equal(probeErrRes.browserState, 'stopped');
  assert.equal(probeErrRes.processProbeUnknown, true);

  const agentDir = join(dir, 'agent');
  const defaultOkHost = {
    useDefaultRunningProbe: true,
    running: async () => false,
    options: {
      appPath: '/Applications/Antigravity.app',
      processProbe: async () => [
        '/Applications/Antigravity.app/Contents/MacOS/Antigravity --type=renderer',
        `chrome --user-data-dir=${join(agentDir, 'browser_profile')}`,
      ],
    },
    officialAgentDir: () => agentDir,
  };
  const runningRes = await inspectProcessStateForHost(defaultOkHost);
  assert.equal(runningRes.running, true);
  assert.equal(runningRes.browserBusy, true);
  assert.equal(runningRes.processProbeUnknown, false);

  // 6) isAllowedMaintenanceEntryPath 全量 entryName 精确白名单与越界拒斥
  const profileRoot = join(dir, 'profile');
  const roots = { profile: profileRoot, agentDir };
  const validUuid = '12345678-1234-4123-8123-123456789abc';

  assert.equal(isAllowedMaintenanceEntryPath('', profileRoot, join(profileRoot, 'Cache'), roots), false);
  assert.equal(isAllowedMaintenanceEntryPath('Cache', profileRoot, join(dir, 'outside'), roots), false);
  assert.equal(isAllowedMaintenanceEntryPath('Cache', profileRoot, join(profileRoot, 'Cache'), roots), true);
  assert.equal(isAllowedMaintenanceEntryPath('Cache', profileRoot, join(profileRoot, 'Local State'), roots), false);
  assert.equal(isAllowedMaintenanceEntryPath('Cache', agentDir, join(agentDir, 'Cache'), roots), false);

  assert.equal(
    isAllowedMaintenanceEntryPath('PartitionsCache', profileRoot, join(profileRoot, 'Partitions', 'p1', 'Cache'), roots),
    true,
  );
  assert.equal(
    isAllowedMaintenanceEntryPath('PartitionsCache', profileRoot, join(profileRoot, 'Partitions', 'p1', 'Cookies'), roots),
    false,
  );

  assert.equal(
    isAllowedMaintenanceEntryPath('AgentBrowserCache', agentDir, join(agentDir, 'browser_profile', 'ShaderCache'), roots),
    true,
  );
  assert.equal(
    isAllowedMaintenanceEntryPath(
      'AgentBrowserCache',
      agentDir,
      join(agentDir, 'browser_profile', 'Default', 'Cache'),
      roots,
    ),
    true,
  );
  assert.equal(
    isAllowedMaintenanceEntryPath(
      'AgentBrowserCache',
      agentDir,
      join(agentDir, 'browser_profile', 'Profile 1', 'Service Worker', 'CacheStorage'),
      roots,
    ),
    true,
  );
  assert.equal(
    isAllowedMaintenanceEntryPath(
      'AgentBrowserCache',
      agentDir,
      join(agentDir, 'browser_profile', 'Default', 'Cache', 'a', 'b'),
      roots,
    ),
    false,
  );
  assert.equal(
    isAllowedMaintenanceEntryPath('AgentBrowserCache', profileRoot, join(profileRoot, 'browser_profile', 'ShaderCache'), roots),
    false,
  );

  assert.equal(
    isAllowedMaintenanceEntryPath('OrphanAgentData', agentDir, join(agentDir, 'crashes', 'dump-1'), roots),
    true,
  );
  assert.equal(
    isAllowedMaintenanceEntryPath('OrphanAgentData', agentDir, join(agentDir, 'brain', 'tempmediaStorage', 'a.png'), roots),
    true,
  );
  assert.equal(
    isAllowedMaintenanceEntryPath(
      'OrphanAgentData',
      agentDir,
      join(agentDir, 'brain', validUuid, '.tempmediaStorage'),
      roots,
    ),
    true,
  );
  assert.equal(
    isAllowedMaintenanceEntryPath('OrphanAgentData', agentDir, join(agentDir, 'brain', 'other'), roots),
    false,
  );
  assert.equal(
    isAllowedMaintenanceEntryPath('OrphanAgentData', profileRoot, join(profileRoot, 'crashes', 'dump-1'), roots),
    false,
  );

  assert.equal(
    isAllowedMaintenanceEntryPath(
      'AgentTaskStepLogs',
      agentDir,
      join(agentDir, 'brain', validUuid, '.system_generated', 'tasks'),
      roots,
    ),
    true,
  );
  assert.equal(
    isAllowedMaintenanceEntryPath(
      'AgentVerboseTranscripts',
      agentDir,
      join(agentDir, 'brain', validUuid, '.system_generated', 'logs', 'transcript_full.jsonl'),
      roots,
    ),
    true,
  );
  assert.equal(
    isAllowedMaintenanceEntryPath(
      'AgentSubagentDatabases',
      agentDir,
      join(agentDir, 'conversations', `${validUuid}.db`),
      roots,
    ),
    true,
  );
  assert.equal(
    isAllowedMaintenanceEntryPath('AgentSubagentDatabases', agentDir, join(agentDir, 'conversations', 'main.db'), roots),
    false,
  );
  assert.equal(
    isAllowedMaintenanceEntryPath('UnknownEntry', profileRoot, join(profileRoot, 'Cache'), roots),
    false,
  );
});
