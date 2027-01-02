import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { auditPackagedArtifact } from '../tools/gate/artifact-forensics.mjs';
import { computeGateInputHash, readGateCache, writeGateCache } from '../tools/gate/cache.mjs';
import {
  buildRatchetPayload,
  CORE_COVERAGE_SUITES,
  evaluateCoverageRatchet,
  measureCoreCoverage,
  parseNodeCoverageReport,
  parseTapTestCounts,
  tightenRatchetPayload,
} from '../tools/gate/coverage-gate.mjs';
import { buildGateRegistry } from '../tools/gate/registry.mjs';

test('[13] 覆盖率门禁全矩阵：拒绝空结果/缺域/缺必需测试/未加载文件/全跳过/NaN/越界/解析失败/低阈值，并验证缓存随新文件改动失效', async (t) => {
  const suites = [
    { id: 'alpha', label: 'A', include: ['dist/a.js', 'dist/b.js'], tests: ['test/a.test.mjs'] },
    { id: 'beta', label: 'B', include: ['dist/c.js'], tests: ['test/b.test.mjs'] },
  ];
  const ratchet = {
    schemaVersion: 1,
    tolerancePct: 1,
    domains: {
      alpha: {
        label: 'A',
        minLinePct: 80,
        minBranchPct: 60,
        minFuncPct: 70,
        files: {
          'dist/a.js': { minLinePct: 75, minBranchPct: 55, minFuncPct: 70 },
          'dist/b.js': { minLinePct: 75, minBranchPct: 55, minFuncPct: 70 },
        },
      },
      beta: {
        label: 'B',
        minLinePct: 70,
        minBranchPct: 50,
        minFuncPct: 70,
        files: {
          'dist/c.js': { minLinePct: 70, minBranchPct: 50, minFuncPct: 70 },
        },
      },
    },
  };
  const validMeasured = {
    alpha: {
      label: 'A',
      linePct: 85,
      branchPct: 65,
      funcPct: 80,
      tests: { total: 4, pass: 4, fail: 0, skipped: 0, cancelled: 0 },
      files: {
        'dist/a.js': { linePct: 84, branchPct: 64, funcPct: 80 },
        'dist/b.js': { linePct: 86, branchPct: 66, funcPct: 80 },
      },
    },
    beta: {
      label: 'B',
      linePct: 75,
      branchPct: 55,
      funcPct: 75,
      tests: { total: 2, pass: 2, fail: 0, skipped: 0, cancelled: 0 },
      files: { 'dist/c.js': { linePct: 75, branchPct: 55, funcPct: 75 } },
    },
  };

  // 正例通过
  assert.equal(evaluateCoverageRatchet(validMeasured, ratchet, suites).ok, true);

  // 反例 1：空结果
  assert.equal(evaluateCoverageRatchet({}, ratchet, suites).ok, false);

  // 反例 2：只缺一个域
  const missBeta = evaluateCoverageRatchet({ alpha: validMeasured.alpha }, ratchet, suites);
  assert.equal(missBeta.ok, false);
  assert.ok(missBeta.errors.some((e) => e.includes('beta')));

  // 反例 3：文件存在但未加载（缺少 dist/b.js）
  const unloadedFile = evaluateCoverageRatchet(
    {
      ...validMeasured,
      alpha: { ...validMeasured.alpha, files: { 'dist/a.js': { linePct: 85, branchPct: 65, funcPct: 80 } } },
    },
    ratchet,
    suites,
  );
  assert.equal(unloadedFile.ok, false);
  assert.ok(unloadedFile.errors.some((e) => e.includes('dist/b.js')));

  // 反例 4：全跳过测试
  const allSkipped = evaluateCoverageRatchet(
    {
      ...validMeasured,
      alpha: { ...validMeasured.alpha, tests: { total: 3, pass: 0, fail: 0, skipped: 3, cancelled: 0 } },
    },
    ratchet,
    suites,
  );
  assert.equal(allSkipped.ok, false);
  assert.ok(allSkipped.errors.some((e) => e.includes('alpha')));

  // 反例 5：NaN 与越界数值（-1 / 101）
  for (const badVal of [Number.NaN, -1, 101, Number.POSITIVE_INFINITY]) {
    const res = evaluateCoverageRatchet(
      { ...validMeasured, beta: { ...validMeasured.beta, linePct: badVal } },
      ratchet,
      suites,
    );
    assert.equal(res.ok, false, `非法数值 ${badVal} 应被拒绝`);
  }

  // 反例 6：解析失败（无 all files 行或 NaN 输出）
  assert.equal(parseNodeCoverageReport('broken stdout without coverage table'), null);
  assert.equal(parseNodeCoverageReport('# all files | NaN | 50.00 | 50.00 |'), null);

  // 反例 7：低于阈值（域级与文件级）
  const lowDomain = evaluateCoverageRatchet(
    { ...validMeasured, beta: { ...validMeasured.beta, linePct: 65 } },
    ratchet,
    suites,
  );
  assert.equal(lowDomain.ok, false);
  assert.ok(lowDomain.errors.some((e) => e.includes('beta')));

  const lowFile = evaluateCoverageRatchet(
    {
      ...validMeasured,
      alpha: {
        ...validMeasured.alpha,
        files: {
          'dist/a.js': { linePct: 70, branchPct: 64, funcPct: 80 },
          'dist/b.js': { linePct: 95, branchPct: 80, funcPct: 90 },
        },
      },
    },
    ratchet,
    suites,
  );
  assert.equal(lowFile.ok, false);
  assert.ok(lowFile.errors.some((e) => e.includes('dist/a.js')));

  // 反例 8：真实 measureCoreCoverage 缺少必需测试文件、缺少目标文件、全跳过测试均报错
  const sandbox = await mkdtemp(join(tmpdir(), 'gb-cov-sandbox-'));
  t.after(() => rm(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  await mkdir(join(sandbox, 'dist'), { recursive: true });
  await mkdir(join(sandbox, 'test'), { recursive: true });
  await writeFile(join(sandbox, 'dist/x.js'), 'export const add = (a, b) => a + b;\n');
  await writeFile(
    join(sandbox, 'test/skip.test.mjs'),
    "import test from 'node:test';\ntest('skipped', { skip: true }, () => {});\n",
  );
  assert.throws(
    () =>
      measureCoreCoverage(sandbox, [
        { id: 'miss-test', label: 'M', include: ['dist/x.js'], tests: ['test/none.test.mjs'] },
      ]),
    /缺少必需测试文件/,
  );
  assert.throws(
    () =>
      measureCoreCoverage(sandbox, [
        { id: 'miss-file', label: 'M', include: ['dist/none.js'], tests: ['test/skip.test.mjs'] },
      ]),
    /缺少必需目标文件/,
  );
  assert.throws(
    () =>
      measureCoreCoverage(sandbox, [
        { id: 'all-skip', label: 'M', include: ['dist/x.js'], tests: ['test/skip.test.mjs'] },
      ]),
    /有效通过测试/,
  );

  // 核心域必须包含压缩、备份、保存与流下载，且 registry.mjs 缓存键随新纳入文件改动失效
  const included = new Set(CORE_COVERAGE_SUITES.flatMap((s) => s.include));
  for (const must of [
    'dist/usage/ledger-compact.js',
    'dist/usage/ledger-compact-backup.js',
    'dist/usage/worker-ops-save.js',
    'dist/proxy/stream-download.js',
    'dist/ipc/client.js',
    'dist/ssh-remote-rpc-normalizers.js',
    'tools/gate/engine.mjs',
    'tools/gate/coverage-gate.mjs',
    'tools/gate/artifact-forensics.mjs',
    'tools/check-privacy.mjs',
    'dist/usage/aggregate-ledger-fastpath.js',
    'dist/usage/aggregate-ledger-sql-pushdown.js',
    'dist/usage/summary-disk-fingerprint.js',
    'dist/usage/worker-insights-query.js',
    'dist/usage/worker-insights-prewindow.js',
    'dist/usage/worker-insights-stream.js',
    'dist/files.js',
    'dist/process-lock.js',
    'dist/account-probe.js',
    'dist/upstream/user-status-decoder.js',
  ]) {
    assert.ok(included.has(must), `核心域应包含 ${must}`);
  }

  const covGate = buildGateRegistry().find((g) => g.id === 'coverage-gate');
  const spec = await covGate.inputs({ root: sandbox, options: {} });
  assert.ok(spec.files.includes('src/usage/ledger-compact.ts'));
  assert.ok(spec.files.includes('src/proxy/stream-download.ts'));
  assert.ok(spec.files.includes('src/ipc/client.ts'));
  assert.ok(spec.files.includes('src/ssh-remote-rpc-normalizers.ts'));

  // 在隔离沙盒验证改动新纳入文件后旧缓存失效
  const cacheSandbox = await mkdtemp(join(tmpdir(), 'gb-cov-cache-'));
  t.after(() => rm(cacheSandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  await mkdir(join(cacheSandbox, 'src/proxy'), { recursive: true });
  await writeFile(join(cacheSandbox, 'src/proxy/stream-download.ts'), 'export const v = 1;\n');
  const hash1 = await computeGateInputHash(cacheSandbox, {
    gateId: 'coverage-gate',
    dirs: ['src/proxy'],
    files: ['src/proxy/stream-download.ts'],
  });
  await writeGateCache(cacheSandbox, 'coverage-gate', hash1, { durationMs: 10, summary: 'ok' });
  assert.ok(await readGateCache(cacheSandbox, 'coverage-gate', hash1));

  await writeFile(join(cacheSandbox, 'src/proxy/stream-download.ts'), 'export const v = 2;\n');
  const hash2 = await computeGateInputHash(cacheSandbox, {
    gateId: 'coverage-gate',
    dirs: ['src/proxy'],
    files: ['src/proxy/stream-download.ts'],
  });
  assert.notEqual(hash1, hash2);
  assert.equal(await readGateCache(cacheSandbox, 'coverage-gate', hash2), null);
});

test('coverage-gate: 覆盖目录树解析、畸形配置、紧缩提示、build/tighten 与 measureCoreCoverage 边界', async (t) => {
  assert.equal(parseTapTestCounts('no tap counts here'), null);
  const parsed = parseNodeCoverageReport([
    '# start of coverage report',
    '# file | line % | branch % | funcs % | uncovered lines',
    '# ---------------------------------------------------',
    '# dist | | | |',
    '#  usage | | | |',
    '#   foo.js | 91.50 | 82.25 | 100.00 | 12',
    '#  bar.js | 88.00 | 79.00 | 90.00 |',
    '# all files | 90.00 | 81.00 | 95.00 |',
    '# end of coverage report',
    '# tests 5',
    '# pass 5',
    '# fail 0',
    '# skipped 0',
    '# cancelled 0',
  ].join('\n'));
  assert.ok(parsed);
  assert.deepEqual(parsed.files['dist/usage/foo.js'], { linePct: 91.5, branchPct: 82.25, funcPct: 100 });
  assert.deepEqual(parsed.files['dist/bar.js'], { linePct: 88, branchPct: 79, funcPct: 90 });

  const suites = [{ id: 's1', label: 'S1', include: ['dist/a.js'], tests: ['test/a.test.mjs'] }];
  const baseRatchet = {
    schemaVersion: 1,
    tolerancePct: 1,
    domains: {
      s1: {
        label: 'S1',
        minLinePct: 80,
        minBranchPct: 70,
        minFuncPct: 75,
        files: { 'dist/a.js': { minLinePct: 80, minBranchPct: 70, minFuncPct: 75 } },
      },
    },
  };
  const baseMeasured = {
    s1: {
      label: 'S1',
      linePct: 90,
      branchPct: 85,
      funcPct: 90,
      tests: { total: 3, pass: 3, fail: 0, skipped: 0, cancelled: 0 },
      files: { 'dist/a.js': { linePct: 90, branchPct: 85, funcPct: 90 } },
    },
  };

  // 非法顶层输入、容差与未注册域检测
  assert.equal(evaluateCoverageRatchet(null, baseRatchet, suites).ok, false);
  assert.equal(evaluateCoverageRatchet(baseMeasured, null, suites).ok, false);
  assert.equal(evaluateCoverageRatchet(baseMeasured, { domains: {} }, suites).ok, false);
  assert.equal(evaluateCoverageRatchet(baseMeasured, { ...baseRatchet, tolerancePct: -1 }, suites).ok, false);
  assert.equal(evaluateCoverageRatchet(baseMeasured, { ...baseRatchet, tolerancePct: 25 }, suites).ok, false);
  assert.equal(evaluateCoverageRatchet(baseMeasured, baseRatchet, []).ok, false);

  const extraDomain = evaluateCoverageRatchet(
    { ...baseMeasured, ghost: baseMeasured.s1 },
    { ...baseRatchet, domains: { ...baseRatchet.domains, extra: baseRatchet.domains.s1 } },
    suites,
  );
  assert.equal(extraDomain.ok, false);
  assert.ok(extraDomain.errors.some((e) => e.includes('extra')));
  assert.ok(extraDomain.errors.some((e) => e.includes('ghost')));

  // 缺失 tests、失败 tests、缺失 files、非法 fileFloor、分支/函数退化与 tightenHints
  const noTests = evaluateCoverageRatchet({ s1: { ...baseMeasured.s1, tests: undefined } }, baseRatchet, suites);
  assert.equal(noTests.ok, false);
  const failedTests = evaluateCoverageRatchet(
    { s1: { ...baseMeasured.s1, tests: { total: 2, pass: 1, fail: 1, skipped: 0, cancelled: 0 } } },
    baseRatchet,
    suites,
  );
  assert.equal(failedTests.ok, false);
  const missingFiles = evaluateCoverageRatchet({ s1: { ...baseMeasured.s1, files: null } }, baseRatchet, suites);
  assert.equal(missingFiles.ok, false);
  const badFileFloor = evaluateCoverageRatchet(
    baseMeasured,
    { ...baseRatchet, domains: { s1: { ...baseRatchet.domains.s1, files: { 'dist/a.js': null } } } },
    suites,
  );
  assert.equal(badFileFloor.ok, false);
  const degradedBranchFunc = evaluateCoverageRatchet(
    {
      s1: {
        ...baseMeasured.s1,
        branchPct: 60,
        funcPct: 60,
        files: { 'dist/a.js': { linePct: 90, branchPct: 60, funcPct: 60 } },
      },
    },
    baseRatchet,
    suites,
  );
  assert.equal(degradedBranchFunc.ok, false);
  assert.ok(degradedBranchFunc.errors.length >= 4);

  // 高出 >=2% 时产生 tightenHints
  const tightenEval = evaluateCoverageRatchet(baseMeasured, baseRatchet, suites);
  assert.equal(tightenEval.ok, true);
  assert.ok(tightenEval.tightenHints.length >= 6);

  // buildRatchetPayload & tightenRatchetPayload 单调收紧
  const built = buildRatchetPayload(baseMeasured);
  assert.equal(built.domains.s1.minLinePct, 90);
  assert.equal(built.domains.s1.files['dist/a.js'].minBranchPct, 85);
  const tightened = tightenRatchetPayload(
    {
      s1: {
        ...baseMeasured.s1,
        linePct: 82.9,
        branchPct: 92.4,
        funcPct: 95.8,
        files: { 'dist/a.js': { linePct: 82.9, branchPct: 92.4, funcPct: 95.8 } },
      },
    },
    built,
  );
  assert.equal(tightened.domains.s1.minLinePct, 90, '收紧不得拉低既有更高基线');
  assert.equal(tightened.domains.s1.minBranchPct, 92);
  assert.equal(tightened.domains.s1.files['dist/a.js'].minFuncPct, 95);

  // measureCoreCoverage 参数校验与失败单测拦截
  assert.throws(() => measureCoreCoverage(process.cwd(), []), /配置为空/);
  assert.throws(() => measureCoreCoverage(process.cwd(), [{ id: 'x', include: ['a'], tests: [] }]), /必需测试文件/);
  assert.throws(() => measureCoreCoverage(process.cwd(), [{ id: 'x', include: [], tests: ['a'] }]), /必需目标文件/);

  const failDir = await mkdtemp(join(tmpdir(), 'gb-cov-fail-'));
  t.after(() => rm(failDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  await mkdir(join(failDir, 'dist'), { recursive: true });
  await mkdir(join(failDir, 'test'), { recursive: true });
  await writeFile(join(failDir, 'dist/x.js'), 'export const x = 1;\n');
  await writeFile(
    join(failDir, 'test/fail.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('boom', () => { assert.equal(1, 2); });\n",
  );
  assert.throws(
    () => measureCoreCoverage(failDir, [{ id: 'boom', label: 'B', include: ['dist/x.js'], tests: ['test/fail.test.mjs'] }]),
    /核心域覆盖率测试失败/,
  );
});

test('artifact-forensics: 覆盖空目录、符号链接、污染文件、build-info/scriptManifest 篡改、双平台架构与体积告警', async (t) => {
  await assert.rejects(() => auditPackagedArtifact(join(tmpdir(), 'gb-nonexistent-forensics-dir-999')), /不存在/);

  // 1) 空目录与符号链接 + 污染文件 + strict 缺 build-info.json
  const emptyDir = await mkdtemp(join(tmpdir(), 'gb-forensics-empty-'));
  t.after(() => rm(emptyDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const emptyRes = await auditPackagedArtifact(emptyDir, { expectedVersion: '1.4.5', expectedArch: 'arm64' });
  assert.equal(emptyRes.ok, false);
  assert.ok(emptyRes.errors.some((e) => e.includes('目录为空')));
  assert.ok(emptyRes.errors.some((e) => e.includes('缺少强制构建元数据')));

  // 2) Windows 产物：污染文件、符号链接、0 字节必需文件、坏 build-info.json、scriptManifest 校验与 PE x64 失败 + 体积告警
  const winDir = await mkdtemp(join(tmpdir(), 'gb-forensics-win-'));
  t.after(() => rm(winDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  await mkdir(join(winDir, 'resources/runtime'), { recursive: true });
  await mkdir(join(winDir, 'resources/core/dist'), { recursive: true });
  await writeFile(join(winDir, 'GravityBox.exe'), 'NOT-A-VALID-PE');
  await writeFile(join(winDir, 'resources/gravitybox-win-helper.exe'), '');
  await writeFile(join(winDir, 'resources/runtime/node.exe'), 'NOT-PE');
  await writeFile(join(winDir, 'resources/core/dist/main.js'), 'console.log("ok");\n');
  await writeFile(join(winDir, 'resources/core/dist/unlisted.js'), 'console.log("extra");\n');
  await writeFile(join(winDir, '.DS_Store'), 'junk');
  await writeFile(join(winDir, 'resources/core/dist/debug.map'), '{}');
  await symlink(join(winDir, 'GravityBox.exe'), join(winDir, 'bad-link.exe'));
  await writeFile(
    join(winDir, 'resources/build-info.json'),
    JSON.stringify({
      version: '0.0.1',
      sourceDigest: 'wrong-src',
      windowsSourceDigest: 'wrong-win',
      arch: 'arm64',
      scriptManifest: {
        'main.js': '0'.repeat(64),
        'missing.js': '1'.repeat(64),
        'bad-sha.js': 'not-hex',
      },
    }),
  );
  await writeFile(join(winDir, 'resources/core/dist/bad-sha.js'), 'x');

  const winRes = await auditPackagedArtifact(winDir, {
    expectedPlatform: 'win32',
    expectedArch: 'x64',
    expectedVersion: '1.4.5',
    expectedSourceDigest: 'expected-src',
    expectedWindowsSourceDigest: 'expected-win',
    baselineBytes: 10,
  });
  assert.equal(winRes.ok, false);
  assert.ok(winRes.errors.some((e) => e.includes('未授权符号链接')));
  assert.ok(winRes.errors.some((e) => e.includes('禁止随包分发的污染文件')));
  assert.ok(winRes.errors.some((e) => e.includes('必需产物文件为空')));
  assert.ok(winRes.errors.some((e) => e.includes('版本不匹配')));
  assert.ok(winRes.errors.some((e) => e.includes('sourceDigest')));
  assert.ok(winRes.errors.some((e) => e.includes('windowsSourceDigest')));
  assert.ok(winRes.errors.some((e) => e.includes('架构不匹配')));
  assert.ok(winRes.errors.some((e) => e.includes('脚本清单缺失或为空')));
  assert.ok(winRes.errors.some((e) => e.includes('脚本清单摘要格式无效')));
  assert.ok(winRes.errors.some((e) => e.includes('脚本清单 SHA-256 不匹配')));
  assert.ok(winRes.errors.some((e) => e.includes('多余文件')));
  assert.ok(winRes.warnings.some((w) => w.includes('包体体积较基准增长')));

  // 3) 损坏 JSON build-info.json & 缺失 arch/scriptManifest
  const badInfoDir = await mkdtemp(join(tmpdir(), 'gb-forensics-badinfo-'));
  t.after(() => rm(badInfoDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  await writeFile(join(badInfoDir, 'build-info.json'), '{broken');
  const badJsonRes = await auditPackagedArtifact(badInfoDir, { expectedVersion: '1.4.5' });
  assert.equal(badJsonRes.ok, false);
  assert.ok(badJsonRes.errors.some((e) => e.includes('解析失败')));

  await writeFile(join(badInfoDir, 'build-info.json'), JSON.stringify({ version: '1.4.5' }));
  const missingArchRes = await auditPackagedArtifact(badInfoDir, {
    expectedPlatform: 'darwin',
    expectedArch: 'arm64',
  });
  assert.equal(missingArchRes.ok, false);
  assert.ok(missingArchRes.errors.some((e) => e.includes('缺少必需架构字段')));
  assert.ok(missingArchRes.errors.some((e) => e.includes('缺少有效的 scriptManifest')));
});
