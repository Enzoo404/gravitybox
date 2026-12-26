import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { computeGateInputHash, readGateCache, writeGateCache } from '../tools/gate/cache.mjs';
import {
  CORE_COVERAGE_SUITES,
  evaluateCoverageRatchet,
  measureCoreCoverage,
  parseNodeCoverageReport,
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
