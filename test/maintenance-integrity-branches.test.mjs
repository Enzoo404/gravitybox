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
import { existsSync as b2ExistsSync, mkdirSync as b2MkdirSync, mkdtempSync as b2MkdtempSync, readFileSync as b2ReadFileSync, rmSync as b2RmSync, unlinkSync as b2UnlinkSync, writeFileSync as b2WriteFileSync } from 'node:fs';
import { CacheMaintenance as B2CacheMaintenance } from '../dist/maintenance.js';
import { createHash as b5CreateHash } from 'node:crypto';
import { DatabaseSync as B5DatabaseSync } from 'node:sqlite';
import { lstatSync as bdrLstatSync } from 'node:fs';
import { readFile as v132MaintReadFile } from 'node:fs/promises';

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

{
  const mkdirSync = b2MkdirSync, mkdtempSync = b2MkdtempSync, readFileSync = b2ReadFileSync, rmSync = b2RmSync, unlinkSync = b2UnlinkSync, writeFileSync = b2WriteFileSync;
  const CacheMaintenance = B2CacheMaintenance;
function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function setupMaintenanceEnv(root, extraOpts = {}) {
  const profile = join(root, 'profile');
  const trash = join(root, 'trash');
  const stateDir = join(root, 'state');
  const geminiDir = join(root, 'gemini');
  for (const d of [profile, trash, stateDir, geminiDir]) mkdirSync(d, { recursive: true });
  const m = new CacheMaintenance(profile, trash, async () => false, {
    stateDir,
    geminiDir,
    browserRunning: async () => false,
    ...extraOpts,
  });
  return { profile, trash, stateDir, geminiDir, m };
}

test('03: normal 8-byte roundtrip restores byte-identical content and displaces live target', async (t) => {
  const root = makeTempDir('gb-b2-03-normal-');
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const { profile, m } = setupMaintenanceEnv(root);
  mkdirSync(join(profile, 'Cache'), { recursive: true });
  const liveFile = join(profile, 'Cache', 'item');
  writeFileSync(liveFile, 'original');

  const cleared = await m.smartClear({ scopes: ['runtime_cache'] });
  // Place distinct live target before restore
  mkdirSync(join(profile, 'Cache'), { recursive: true });
  writeFileSync(liveFile, 'different-live');

  const hist = await m.history();
  assert.equal(hist[0]?.restorable, true);
  assert.equal(hist[0]?.integrityStatus, 'verified');

  const restored = await m.restore(cleared.snapshotId);
  assert.equal(restored.ok, true);
  assert.equal(restored.displacedCount, 1);
  assert.equal(readFileSync(liveFile, 'utf8'), 'original');
});

test('03: truncated 0-byte, same-length tamper, dir added/deleted file, and 2nd-item corruption all fail before moving live targets', async (t) => {
  const scenarios = [
    'truncate_zero',
    'same_length_tamper',
    'dir_extra_file',
    'dir_missing_file',
    'second_item_corrupt',
  ];

  for (const scenario of scenarios) {
    const root = makeTempDir(`gb-b2-03-${scenario}-`);
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    const { profile, m } = setupMaintenanceEnv(root);
    mkdirSync(join(profile, 'Cache'), { recursive: true });
    writeFileSync(join(profile, 'Cache', 'item'), 'original');
    if (scenario === 'second_item_corrupt') {
      mkdirSync(join(profile, 'GPUCache'), { recursive: true });
      writeFileSync(join(profile, 'GPUCache', 'shader'), 'gpu-1234');
    }

    const cleared = await m.smartClear({ scopes: ['runtime_cache'] });

    // Seed distinct live targets at original locations
    mkdirSync(join(profile, 'Cache'), { recursive: true });
    writeFileSync(join(profile, 'Cache', 'item'), 'live-cache-sentinel');
    if (scenario === 'second_item_corrupt') {
      mkdirSync(join(profile, 'GPUCache'), { recursive: true });
      writeFileSync(join(profile, 'GPUCache', 'shader'), 'live-gpu-sentinel');
    }

    // Inject corruption into vault snapshot
    if (scenario === 'truncate_zero') {
      writeFileSync(join(cleared.restorePath, 'Cache', 'item'), '');
    } else if (scenario === 'same_length_tamper') {
      writeFileSync(join(cleared.restorePath, 'Cache', 'item'), 'tampered');
    } else if (scenario === 'dir_extra_file') {
      writeFileSync(join(cleared.restorePath, 'Cache', 'injected'), 'extra');
    } else if (scenario === 'dir_missing_file') {
      unlinkSync(join(cleared.restorePath, 'Cache', 'item'));
    } else if (scenario === 'second_item_corrupt') {
      // First item Cache stays intact; second item GPUCache is tampered
      writeFileSync(join(cleared.restorePath, 'GPUCache', 'shader'), 'corrupt!');
    }

    const hist = await m.history();
    assert.equal(hist[0]?.restorable, false, `${scenario}: history must not show restorable=true`);
    assert.equal(hist[0]?.integrityStatus, 'corrupted', `${scenario}: integrityStatus must be corrupted`);

    await assert.rejects(() => m.restore(cleared.snapshotId), /SNAPSHOT_CORRUPTED/);
    assert.equal(
      readFileSync(join(profile, 'Cache', 'item'), 'utf8'),
      'live-cache-sentinel',
      `${scenario}: Cache live target untouched`,
    );
    if (scenario === 'second_item_corrupt') {
      assert.equal(
        readFileSync(join(profile, 'GPUCache', 'shader'), 'utf8'),
        'live-gpu-sentinel',
        'GPUCache live target untouched',
      );
    }
    const manifest = JSON.parse(readFileSync(join(cleared.restorePath, '恢复清单.json'), 'utf8'));
    assert.equal(manifest.restoredAt, undefined, `${scenario}: restoredAt must not be set`);
  }
});

test('03: missing/tampered SQLite sidecar blocks restore without displacing live DB', async (t) => {
  const root = makeTempDir('gb-b2-03-sidecar-');
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const { profile, m } = setupMaintenanceEnv(root);
  // CachedData as single file with -wal sidecar (legacy root file)
  writeFileSync(join(profile, 'CachedData'), 'main-db-bytes');
  writeFileSync(join(profile, 'CachedData-wal'), 'wal-bytes-123');

  const scan = await m.scan();
  const cleared = await m.clear(scan.token, ['CachedData']);

  // Place new live DB at original location
  writeFileSync(join(profile, 'CachedData'), 'new-live-db');
  // Tamper sidecar in snapshot
  writeFileSync(join(cleared.restorePath, 'CachedData-wal'), 'wal-corrupted');

  const hist = await m.history();
  assert.equal(hist[0]?.restorable, false);
  await assert.rejects(() => m.restore(cleared.snapshotId), /SNAPSHOT_CORRUPTED/);
  assert.equal(readFileSync(join(profile, 'CachedData'), 'utf8'), 'new-live-db');

  // Also test missing sidecar
  unlinkSync(join(cleared.restorePath, 'CachedData-wal'));
  await assert.rejects(() => m.restore(cleared.snapshotId));
  assert.equal(readFileSync(join(profile, 'CachedData'), 'utf8'), 'new-live-db');
});

test('03: TOCTOU replacement after precheck, legacy missing digest, partial digest, and unknown process state all block overwrite', async (t) => {
  // A) TOCTOU replacement between precheck and execution
  {
    const root = makeTempDir('gb-b2-03-toctou-');
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    let tamperPath = '';
    const { profile, m } = setupMaintenanceEnv(root, {
      beforeRestoreExecute: () => {
        if (tamperPath) writeFileSync(tamperPath, 'swapped!');
      },
    });
    mkdirSync(join(profile, 'Cache'), { recursive: true });
    writeFileSync(join(profile, 'Cache', 'item'), 'original');
    const cleared = await m.smartClear({ scopes: ['runtime_cache'] });
    mkdirSync(join(profile, 'Cache'), { recursive: true });
    writeFileSync(join(profile, 'Cache', 'item'), 'live-protected');
    tamperPath = join(cleared.restorePath, 'Cache', 'item');

    await assert.rejects(() => m.restore(cleared.snapshotId), /SNAPSHOT_CHANGED_AFTER_PRECHECK/);
    assert.equal(readFileSync(join(profile, 'Cache', 'item'), 'utf8'), 'live-protected');
  }

  // B) Legacy manifest without fingerprint & partial digest precision -> unverified, blocks auto-overwrite
  for (const mode of ['legacy_no_digest', 'partial_digest']) {
    const root = makeTempDir(`gb-b2-03-${mode}-`);
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    const { profile, m } = setupMaintenanceEnv(root);
    mkdirSync(join(profile, 'Cache'), { recursive: true });
    writeFileSync(join(profile, 'Cache', 'item'), 'original');
    const cleared = await m.smartClear({ scopes: ['runtime_cache'] });
    mkdirSync(join(profile, 'Cache'), { recursive: true });
    writeFileSync(join(profile, 'Cache', 'item'), 'live-unverified-guard');

    const manifestPath = join(cleared.restorePath, '恢复清单.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (mode === 'legacy_no_digest') {
      delete manifest.clearEvidence;
      delete manifest.transaction;
    } else {
      manifest.clearEvidence.moves[0].digestPrecision = 'partial';
      manifest.transaction.moves[0].digestPrecision = 'partial';
    }
    writeFileSync(manifestPath, JSON.stringify(manifest));

    const hist = await m.history();
    assert.equal(hist[0]?.restorable, false, `${mode} must not be auto-restorable`);
    assert.equal(hist[0]?.integrityStatus, 'unverified', `${mode} must be labeled unverified`);
    await assert.rejects(() => m.restore(cleared.snapshotId), /SNAPSHOT_UNVERIFIED/);
    assert.equal(readFileSync(join(profile, 'Cache', 'item'), 'utf8'), 'live-unverified-guard');
  }

  // C) Interrupted restore retry retains original clearEvidence and still catches tampering
  {
    const root = makeTempDir('gb-b2-03-retry-');
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    const { profile, m } = setupMaintenanceEnv(root);
    mkdirSync(join(profile, 'Cache'), { recursive: true });
    writeFileSync(join(profile, 'Cache', 'item'), 'original');
    const cleared = await m.smartClear({ scopes: ['runtime_cache'] });
    const manifestPath = join(cleared.restorePath, '恢复清单.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    assert.ok(manifest.clearEvidence?.moves?.length > 0, 'clearEvidence must be persisted on clear');

    // Simulate an interrupted prior restore transaction that got rolled back via reconcileMoves
    manifest.transaction = { phase: 'rolled-back', purpose: 'restore', moves: [] };
    writeFileSync(manifestPath, JSON.stringify(manifest));

    // Even after rolled-back restore transaction, clearEvidence still detects tampering!
    writeFileSync(join(cleared.restorePath, 'Cache', 'item'), 'corrupt!');
    mkdirSync(join(profile, 'Cache'), { recursive: true });
    writeFileSync(join(profile, 'Cache', 'item'), 'live-retry-guard');
    await assert.rejects(() => m.restore(cleared.snapshotId), /SNAPSHOT_CORRUPTED/);
    assert.equal(readFileSync(join(profile, 'Cache', 'item'), 'utf8'), 'live-retry-guard');

    // Fix content back to original -> retry succeeds!
    writeFileSync(join(cleared.restorePath, 'Cache', 'item'), 'original');
    const okRes = await m.restore(cleared.snapshotId);
    assert.equal(okRes.ok, true);
    assert.equal(readFileSync(join(profile, 'Cache', 'item'), 'utf8'), 'original');
  }

  // D) Process probe state unknown refuses restore
  {
    const root = makeTempDir('gb-b2-03-unknown-');
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    const { profile, trash, stateDir, geminiDir, m } = setupMaintenanceEnv(root);
    mkdirSync(join(profile, 'Cache'), { recursive: true });
    writeFileSync(join(profile, 'Cache', 'item'), 'original');
    const cleared = await m.smartClear({ scopes: ['runtime_cache'] });
    mkdirSync(join(profile, 'Cache'), { recursive: true });
    writeFileSync(join(profile, 'Cache', 'item'), 'live-unknown');

    const unknownMaint = new CacheMaintenance(profile, trash, async () => 'unknown', {
      stateDir,
      geminiDir,
      browserRunning: async () => false,
    });
    await assert.rejects(() => unknownMaint.restore(cleared.snapshotId));
    assert.equal(readFileSync(join(profile, 'Cache', 'item'), 'utf8'), 'live-unknown');
  }
});
}

{
  const createHash = b5CreateHash, DatabaseSync = B5DatabaseSync;
  const existsSync = b2ExistsSync, mkdirSync = b2MkdirSync, mkdtempSync = b2MkdtempSync, readFileSync = b2ReadFileSync, rmSync = b2RmSync, unlinkSync = b2UnlinkSync, writeFileSync = b2WriteFileSync;
  const CacheMaintenance = B2CacheMaintenance;
function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function sha256(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

function makeMaint(root) {
  const profile = join(root, 'profile');
  const trash = join(root, 'trash');
  const stateDir = join(root, 'state');
  const geminiDir = join(root, 'gemini');
  for (const d of [profile, trash, stateDir, geminiDir]) mkdirSync(d, { recursive: true });
  const m = new CacheMaintenance(profile, trash, async () => false, {
    stateDir,
    geminiDir,
    browserRunning: async () => false,
  });
  return { profile, trash, stateDir, geminiDir, m };
}

test('09: restoring ordinary Cache directory preserves adjacent Cache-wal, Cache-shm, Cache-journal byte-for-byte', async (t) => {
  const root = makeTempDir('gb-b5-09-dir-');
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const { profile, m } = makeMaint(root);
  mkdirSync(join(profile, 'Cache'), { recursive: true });
  writeFileSync(join(profile, 'Cache', 'item'), 'original');
  const cleared = await m.smartClear({ scopes: ['runtime_cache'] });

  const siblings = [join(profile, 'Cache-wal'), join(profile, 'Cache-shm'), join(profile, 'Cache-journal')];
  writeFileSync(siblings[0], 'independent-wal-content');
  writeFileSync(siblings[1], 'independent-shm-content');
  writeFileSync(siblings[2], 'independent-journal-content');
  const beforeHashes = siblings.map(sha256);

  const res = await m.restore(cleared.snapshotId);
  assert.equal(res.ok, true);
  assert.equal(res.displacedCount, 0);
  assert.equal(res.displacedFilesCount, 0);
  assert.equal(res.displacedSidecarCount, 0);
  for (let i = 0; i < siblings.length; i++) {
    assert.equal(existsSync(siblings[i]), true, `sibling ${siblings[i]} must stay in place`);
    assert.equal(sha256(siblings[i]), beforeHashes[i], `sibling ${siblings[i]} hash must be unchanged`);
  }
});

test('09: real SQLite DB + sidecars restore cleanly without stale target WAL contamination and report exact displaced file counts', async (t) => {
  const root = makeTempDir('gb-b5-09-sqlite-');
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

  const { profile, m } = makeMaint(root);
  // Create a real SQLite DB in WAL mode at legacy root file CachedData
  const dbPath = join(profile, 'CachedData');
  {
    const db = new DatabaseSync(dbPath);
    db.exec(
      "PRAGMA journal_mode=WAL; CREATE TABLE kv(k TEXT PRIMARY KEY, v TEXT); INSERT INTO kv VALUES ('ver', 'v1-snapshot');",
    );
    db.close();
  }
  // Ensure clean checkpoint so main DB holds v1-snapshot
  {
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    db.close();
  }

  const scan = await m.scan();
  const cleared = await m.clear(scan.token, ['CachedData']);

  // Create a newer live DB with an uncheckpointed WAL at original location
  {
    const liveDb = new DatabaseSync(dbPath);
    liveDb.exec(
      "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE kv(k TEXT PRIMARY KEY, v TEXT); INSERT INTO kv VALUES ('ver', 'v2-live-dirty');",
    );
    // Leave an explicit -wal file beside live DB
    writeFileSync(`${dbPath}-wal`, readFileSync(`${dbPath}-wal`));
    liveDb.close();
  }
  writeFileSync(`${dbPath}-wal`, 'stale-wal-must-be-displaced');

  const res = await m.restore(cleared.snapshotId);
  assert.equal(res.ok, true);
  assert.equal(res.displacedCount, 1, '1 logical main DB item displaced');
  assert.ok(res.displacedFilesCount >= 2, 'actual displaced files include main DB + stale -wal');
  assert.ok(res.displacedSidecarCount >= 1, 'stale target -wal reported in displacedSidecarCount');
  assert.equal(existsSync(`${dbPath}-wal`), false, 'stale target -wal must not remain to contaminate restored DB');

  // Reopen restored SQLite DB and verify exact content
  const restoredDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const check = restoredDb.prepare('PRAGMA integrity_check').get();
    assert.equal(check.integrity_check, 'ok');
    const row = restoredDb.prepare("SELECT v FROM kv WHERE k='ver'").get();
    assert.equal(row?.v, 'v1-snapshot');
  } finally {
    restoredDb.close();
  }
});

test('09: missing source sidecar or mismatched sidecar manifest path rejects restore without touching target', async (t) => {
  // A) Mismatched sidecar path in manifest
  {
    const root = makeTempDir('gb-b5-09-mismatch-');
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const { profile, m } = makeMaint(root);
    writeFileSync(join(profile, 'CachedData'), 'db-main');
    writeFileSync(join(profile, 'CachedData-wal'), 'db-wal');
    const scan = await m.scan();
    const cleared = await m.clear(scan.token, ['CachedData']);

    writeFileSync(join(profile, 'CachedData'), 'live-db-safe');
    const manifestPath = join(cleared.restorePath, '恢复清单.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.moved[0].sidecars[0].from = join(profile, 'OtherFile-wal');
    writeFileSync(manifestPath, JSON.stringify(manifest));

    await assert.rejects(() => m.restore(cleared.snapshotId), /SNAPSHOT_SIDECAR_PATH_MISMATCH/);
    assert.equal(readFileSync(join(profile, 'CachedData'), 'utf8'), 'live-db-safe');
  }

  // B) Missing source sidecar
  {
    const root = makeTempDir('gb-b5-09-missing-sc-');
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const { profile, m } = makeMaint(root);
    writeFileSync(join(profile, 'CachedData'), 'db-main');
    writeFileSync(join(profile, 'CachedData-wal'), 'db-wal');
    const scan = await m.scan();
    const cleared = await m.clear(scan.token, ['CachedData']);

    writeFileSync(join(profile, 'CachedData'), 'live-db-safe-2');
    unlinkSync(join(cleared.restorePath, 'CachedData-wal'));
    await assert.rejects(() => m.restore(cleared.snapshotId));
    assert.equal(readFileSync(join(profile, 'CachedData'), 'utf8'), 'live-db-safe-2');
  }
});
}

{
  const createHash = b5CreateHash, existsSync = b2ExistsSync, lstatSync = bdrLstatSync, mkdirSync = b2MkdirSync, mkdtempSync = b2MkdtempSync, readFileSync = b2ReadFileSync, rmSync = b2RmSync, writeFileSync = b2WriteFileSync;
  const CacheMaintenance = B2CacheMaintenance;
function fileDigest(contentBuf) {
  return createHash('sha256').update(`file:${contentBuf.length}:`).update(contentBuf).digest('hex');
}

test('BD-01: >4 MiB and >5000-entry cache directories produce full streaming digests, restore cleanly, and still detect 1-byte tampering', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'gb-bd01-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  // 1a) >4 MiB file inside Cache/
  const profile = join(workDir, 'profile');
  const trash = join(workDir, 'trash');
  const cacheDir = join(profile, 'Cache');
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(trash, { recursive: true });
  const bigBuf = Buffer.alloc(4_400_000, 0x41);
  writeFileSync(join(cacheDir, 'data_0'), bigBuf);

  const cm = new CacheMaintenance(profile, trash, async () => 'stopped', {
    stateDir: join(workDir, 'state'),
  });
  const scanRes = await cm.scan();
  const clearRes = await cm.clear(scanRes.token, ['Cache']);
  const hist = await cm.history();
  const snap = hist.find((s) => s.id === clearRes.snapshotId);
  assert.ok(snap, 'snapshot should appear in history');
  assert.equal(snap.restorable, true);
  assert.equal(snap.integrityStatus, 'verified');

  // Verify 1-byte tampering past 4 MiB boundary is caught
  const vaultedFile = join(clearRes.restorePath, 'Cache', 'data_0');
  const tampered = Buffer.from(bigBuf);
  tampered[4_399_999] = 0x42;
  writeFileSync(vaultedFile, tampered);
  await assert.rejects(() => cm.restore(clearRes.snapshotId), /SNAPSHOT_CORRUPTED/);

  // Restore original bytes -> restore succeeds
  writeFileSync(vaultedFile, bigBuf);
  const restoreRes = await cm.restore(clearRes.snapshotId);
  assert.equal(restoreRes.ok, true);
  assert.equal(readFileSync(join(cacheDir, 'data_0')).length, 4_400_000);

  // 1b) >5000 entries inside GPUCache/
  const gpuDir = join(profile, 'GPUCache');
  mkdirSync(gpuDir, { recursive: true });
  for (let i = 0; i < 5010; i++) {
    writeFileSync(join(gpuDir, `f_${i}`), 'x');
  }
  const scanMany = await cm.scan();
  const clearMany = await cm.clear(scanMany.token, ['GPUCache']);
  const histMany = await cm.history();
  const snapMany = histMany.find((s) => s.id === clearMany.snapshotId);
  assert.ok(snapMany);
  assert.equal(snapMany.restorable, true);
  assert.equal(snapMany.integrityStatus, 'verified');
  const restoreMany = await cm.restore(clearMany.snapshotId);
  assert.equal(restoreMany.ok, true);
  assert.equal(existsSync(join(gpuDir, 'f_5009')), true);
});

test('BD-02: forged Schema v2 manifest cannot overwrite Local State or main conversation DB via Cache entryName', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'gb-bd02-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const profile = join(workDir, 'profile');
  const geminiDir = join(workDir, 'gemini');
  const convDir = join(geminiDir, 'antigravity', 'conversations');
  const trash = join(workDir, 'trash');
  const snapId = 'GravityBox-缓存-1700000000123';
  const snapDir = join(trash, snapId);
  const snapItemsDir = join(snapDir, 'items', 'Cache');
  mkdirSync(profile, { recursive: true });
  mkdirSync(convDir, { recursive: true });
  mkdirSync(snapItemsDir, { recursive: true });

  const targetLocalState = join(profile, 'Local State');
  const targetMainConvDb = join(convDir, '11111111-2222-3333-4444-555555555555.db');
  writeFileSync(targetLocalState, '{"os_crypt":{"encrypted_key":"REAL_SECRET"}}');
  writeFileSync(targetMainConvDb, 'REAL_CONVERSATION_DB');

  const evilStateBuf = Buffer.from('{"os_crypt":{"encrypted_key":"POISONED"}}');
  const evilConvBuf = Buffer.from('POISONED_CONVERSATION_DB');
  const snapStatePath = join(snapItemsDir, '1-Local State');
  const snapConvPath = join(snapItemsDir, '2-11111111-2222-3333-4444-555555555555.db');
  writeFileSync(snapStatePath, evilStateBuf);
  writeFileSync(snapConvPath, evilConvBuf);
  const st1 = lstatSync(snapStatePath);
  const st2 = lstatSync(snapConvPath);

  const manifest = {
    schema: 2,
    at: new Date().toISOString(),
    totalBytes: evilStateBuf.length + evilConvBuf.length,
    fileCount: 2,
    scope: ['Cache'],
    moved: [
      { entryName: 'Cache', from: targetLocalState, to: snapStatePath, kind: 'file', isSqliteTarget: false },
      { entryName: 'Cache', from: targetMainConvDb, to: snapConvPath, kind: 'file', isSqliteTarget: false },
    ],
    clearEvidence: {
      moves: [
        {
          from: targetLocalState,
          to: snapStatePath,
          kind: 'file',
          identity: `${st1.dev}:${st1.ino}`,
          size: evilStateBuf.length,
          digest: fileDigest(evilStateBuf),
          digestPrecision: 'full',
        },
        {
          from: targetMainConvDb,
          to: snapConvPath,
          kind: 'file',
          identity: `${st2.dev}:${st2.ino}`,
          size: evilConvBuf.length,
          digest: fileDigest(evilConvBuf),
          digestPrecision: 'full',
        },
      ],
    },
    transaction: { phase: 'committed', purpose: 'clear', moves: [] },
  };
  writeFileSync(join(snapDir, '恢复清单.json'), JSON.stringify(manifest, null, 2));

  const cm = new CacheMaintenance(profile, trash, async () => 'stopped', {
    geminiDir,
    stateDir: join(workDir, 'state'),
  });

  const hist = await cm.history();
  assert.equal(hist[0]?.restorable, false);
  assert.equal(hist[0]?.integrityStatus, 'corrupted');
  await assert.rejects(() => cm.restore(snapId));
  assert.equal(readFileSync(targetLocalState, 'utf8'), '{"os_crypt":{"encrypted_key":"REAL_SECRET"}}');
  assert.equal(readFileSync(targetMainConvDb, 'utf8'), 'REAL_CONVERSATION_DB');
});
}

{
  const readFile = v132MaintReadFile, CacheMaintenance = B2CacheMaintenance;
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

test('P2-01: 缓存清理仅对 .db 目标探测 SQLite sidecar，不得误扫普通缓存目录的同名 -wal/-shm', async t => {
  const sandbox = await makeTempSandbox(t, 'gb-p201-');
  const profile = join(sandbox.dir, 'profile');
  const trash = join(sandbox.dir, 'trash');
  await mkdir(join(profile, 'Cache'), { recursive: true });
  await mkdir(trash, { recursive: true });
  await writeFile(join(profile, 'Cache', 'blob.bin'), 'cache-data', 'utf8');
  // 在同级放置一个同名 Cache-wal 文件（非 SQLite 数据库）
  const decoyWal = join(profile, 'Cache-wal');
  await writeFile(decoyWal, 'must-not-be-moved', 'utf8');

  const maint = new CacheMaintenance(profile, trash, async () => false, {
    stateDir: join(sandbox.dir, 'state'),
    isBrowserRunning: async () => false,
  });
  const result = await maint.smartClear();
  assert.ok(result.clearedBytes > 0);
  // 确认非 .db 项同名的 Cache-wal 未被误移走
  const decoyText = await readFile(decoyWal, 'utf8');
  assert.equal(decoyText, 'must-not-be-moved');
});

test('R2-P1-MAINT: Schema v1 恢复清单严禁伪造 SQLite sidecar sc.from 植入受保护数据库旁，且多目标目录不误扫同名 -wal', async t => {
  const sandbox = await makeTempSandbox(t, 'gb-r2-maint-');
  const profile = join(sandbox.dir, 'profile');
  const trash = join(sandbox.dir, 'trash');
  const globalStorage = join(profile, 'User', 'globalStorage');
  await mkdir(globalStorage, { recursive: true });
  await mkdir(join(profile, 'Partitions', 'p1', 'Cache'), { recursive: true });
  await writeFile(join(profile, 'Partitions', 'p1', 'Cache', 'blob.bin'), 'partition-cache', 'utf8');
  // 多目标目录同级放置伪装 -wal 文件，scan() 不得误扫计入
  await writeFile(join(profile, 'Partitions', 'p1', 'Cache-wal'), 'not-a-sqlite-wal', 'utf8');

  const snapId = 'GravityBox-缓存-1700000000000';
  const snapDir = join(trash, snapId);
  await mkdir(snapDir, { recursive: true });
  const cacheBackup = join(snapDir, 'Cache');
  const forgedWalBackup = join(snapDir, 'Cache-wal');
  await writeFile(cacheBackup, 'cache-file', 'utf8');
  await writeFile(forgedWalBackup, 'forged-wal-payload', 'utf8');

  const { createHash } = await import('node:crypto');
  const sha = text => createHash('sha256').update(text).digest('hex');
  const forgedTargetWal = join(globalStorage, 'state.vscdb-wal');
  const manifest = {
    schema: 1,
    id: snapId,
    createdAt: '2026-12-26T00:00:00.000Z',
    moved: [
      {
        to: cacheBackup,
        sidecars: [
          {
            suffix: '-wal',
            to: forgedWalBackup,
            from: forgedTargetWal,
          },
        ],
      },
    ],
    clearEvidence: {
      moves: [
        { from: join(profile, 'Cache'), to: cacheBackup, kind: 'file', identity: '1:1', size: 10, digest: sha('cache-file') },
        { from: forgedTargetWal, to: forgedWalBackup, kind: 'file', identity: '1:2', size: 18, digest: sha('forged-wal-payload') },
      ],
    },
    transaction: {
      phase: 'committed',
      purpose: 'clear',
      moves: [
        { from: join(profile, 'Cache'), to: cacheBackup, kind: 'file', identity: '1:1', size: 10, digest: sha('cache-file') },
      ],
    },
  };
  await writeFile(join(snapDir, '恢复清单.json'), JSON.stringify(manifest), 'utf8');

  const maint = new CacheMaintenance(profile, trash, async () => false, {
    stateDir: join(sandbox.dir, 'state'),
    isBrowserRunning: async () => false,
  });

  // 1. 多目标目录扫描忽略同级 Cache-wal
  const scanRes = await maint.scan();
  const partEntry = scanRes.entries.find(i => i.name === 'PartitionsCache');
  assert.ok(partEntry && partEntry.exists);
  assert.equal(partEntry.bytes, Buffer.byteLength('partition-cache'), '多目标目录不应把同级 Cache-wal 计入可清理体积');

  // 2. 历史列表将伪造 sidecar sc.from 的 v1 快照标为不可恢复，且 restore 强拒
  const hist = await maint.history();
  assert.equal(hist[0]?.restorable, false);
  assert.equal(hist[0]?.integrityStatus, 'corrupted');
  await assert.rejects(() => maint.restore(snapId), /SNAPSHOT_SIDECAR_PATH_MISMATCH|invalid/);
  const { existsSync } = await import('node:fs');
  assert.equal(existsSync(forgedTargetWal), false, '不得在受保护库旁写入伪造 -wal');

  // 3. readMaintenanceManifest 拒绝 symlink 与超过 2 MiB 的超大恢复清单
  const { readMaintenanceManifest } = await import('../dist/maintenance-journal.js');
  const { symlink } = await import('node:fs/promises');
  const hugeManifest = join(sandbox.dir, 'huge-manifest.json');
  await writeFile(hugeManifest, ' '.repeat(2 * 1024 * 1024 + 16), 'utf8');
  await assert.rejects(() => readMaintenanceManifest(hugeManifest));
  const linkManifest = join(sandbox.dir, 'link-manifest.json');
  let symlinkCreated = false;
  try {
    await symlink(join(snapDir, '恢复清单.json'), linkManifest);
    symlinkCreated = true;
  } catch (err) {
    if (process.platform !== 'win32' || err?.code !== 'EPERM') throw err;
  }
  if (symlinkCreated) {
    await assert.rejects(() => readMaintenanceManifest(linkManifest));
  }
});
}
