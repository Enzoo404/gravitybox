import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
import {
  assetSnapshot,
  optionalReleaseAssetNames,
  publishAcceptedDraft,
  releaseAssetNames,
  REQUIRED_RELEASE_CI_JOBS,
  requireAcceptance,
  validateDraft,
  validateDraftReleaseNotes,
  verifyArtifactProvenanceAttestations,
  verifyDualPlatformCiSuccess,
  verifyPrepublishReadiness,
} from '../tools/release-control.mjs';
import { fileSha256, writeSha256Sidecar } from '../tools/release-integrity.mjs';
import { renderReleaseNotes } from '../tools/release-prepare.mjs';
import { matchesGitHubRepoDependencyUri } from '../tools/release-publish-checks.mjs';

const VERSION = '1.4.2';
const TAG = `v${VERSION}`;
const COMMIT = 'a'.repeat(40);
const REPO = 'Enzoo404/gravitybox';

function allSuccessJobs(wfPath) {
  return REQUIRED_RELEASE_CI_JOBS[wfPath].map((name) => ({
    name,
    status: 'completed',
    conclusion: 'success',
  }));
}

function makeFilledNotes(shas, version = VERSION) {
  return renderReleaseNotes({
    version,
    repo: REPO,
    prevTag: 'v1.4.1',
    dmgSha: shas.dmg,
    zipSha: shas.zip,
    exeSha: shas.exe,
  })
    .replace(
      '<!-- TODO(release-notes): English bullets only; do not mention localization, dictionaries, hot sync, or native_upstream -->',
      '- Hardened release controls and local storage integrity.',
    )
    .replace('<!-- TODO(release-notes): 中文亮点与加固要点 -->', '- 加固本地账本与发布前双端校验。')
    .replace('<!-- TODO(release-notes): short English bullet -->', 'Hardened release controls')
    .replace('<!-- TODO(release-notes): 简短中文要点 -->', '加固发布前校验');
}

function makeAttestationBundle({
  sha256,
  name,
  repository = REPO,
  workflowPath = '.github/workflows/release.yml',
  ref = `refs/tags/${TAG}`,
  commit = COMMIT,
  predicateType = 'https://slsa.dev/provenance/v1',
  verificationResult,
  status,
}) {
  const statement = {
    _type: 'https://in-toto.io/Statement/v1',
    subject: [{ name, digest: { sha256 } }],
    predicateType,
    predicate: {
      buildDefinition: {
        buildType: 'https://actions.github.io/buildtypes/workflow/v1',
        externalParameters: {
          workflow: {
            ref,
            repository: `https://github.com/${repository}`,
            path: workflowPath,
          },
        },
        resolvedDependencies: [
          {
            uri: `git+https://github.com/${repository}@${ref}`,
            digest: { gitCommit: commit },
          },
        ],
      },
    },
  };
  return {
    ...(verificationResult ? { verificationResult } : {}),
    ...(status ? { status } : {}),
    bundle: {
      mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json',
      dsseEnvelope: {
        payloadType: 'application/vnd.in-toto+json',
        payload: Buffer.from(JSON.stringify(statement), 'utf8').toString('base64'),
      },
    },
  };
}

async function createPublishFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gb-audit-b7-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const macNames = releaseAssetNames(VERSION);
  const winNames = optionalReleaseAssetNames(VERSION);
  const [dmgName, , macManifestName] = macNames;
  const [zipName, , exeName, , winManifestName] = winNames;

  await writeFile(join(dir, dmgName), 'synthetic-dmg-v142');
  const dmgSha = (await writeSha256Sidecar(join(dir, dmgName))).hash;
  await writeFile(
    join(dir, macManifestName),
    JSON.stringify({
      schema: 1,
      tag: TAG,
      version: VERSION,
      commit: COMMIT,
      sourceDigest: 'b'.repeat(64),
      dmg: { name: dmgName, sha256: dmgSha },
    }),
  );

  await writeFile(join(dir, zipName), 'synthetic-win-zip-v142');
  const zipSha = (await writeSha256Sidecar(join(dir, zipName))).hash;
  await writeFile(join(dir, exeName), 'synthetic-win-exe-v142');
  const exeSha = (await writeSha256Sidecar(join(dir, exeName))).hash;
  await writeFile(
    join(dir, winManifestName),
    JSON.stringify({
      schema: 1,
      version: VERSION,
      arch: 'x64',
      commit: COMMIT,
      sourceDigest: 'b'.repeat(64),
      windowsDigest: 'c'.repeat(64),
      smokeTest: {
        executed: true,
        zipSmokePassed: true,
        installerSmokePassed: true,
        peArchVerified: true,
        zipSha256: zipSha,
        installerSha256: exeSha,
      },
      assets: {
        zip: { name: zipName, sha256: zipSha },
        installer: { name: exeName, sha256: exeSha },
      },
    }),
  );

  const allNames = [...macNames, ...winNames];
  const assets = await Promise.all(
    allNames.map(async (name, idx) => ({
      id: 100 + idx,
      name,
      state: 'uploaded',
      size: (await readFile(join(dir, name))).length,
      digest: `sha256:${await fileSha256(join(dir, name))}`,
      updated_at: '2026-12-17T00:00:00Z',
    })),
  );

  const shas = { dmg: dmgSha, zip: zipSha, exe: exeSha };
  const validBody = makeFilledNotes(shas);
  const draft = {
    id: 7001,
    tag_name: TAG,
    draft: true,
    prerelease: false,
    body: validBody,
    assets,
  };
  return {
    dir,
    shas,
    validBody,
    draft,
    context: { tag: TAG, version: VERSION, commit: COMMIT },
    names: { dmgName, zipName, exeName },
  };
}

function makeGoodCiRuns() {
  return [
    {
      id: 501,
      run_attempt: 1,
      head_sha: COMMIT,
      head_branch: 'main',
      event: 'push',
      path: '.github/workflows/ci.yml',
      status: 'completed',
      conclusion: 'success',
      created_at: '2026-12-17T03:00:00Z',
      repository: { full_name: REPO },
    },
    {
      id: 502,
      run_attempt: 1,
      head_sha: COMMIT,
      head_branch: 'main',
      event: 'push',
      path: '.github/workflows/ci-windows.yml',
      status: 'completed',
      conclusion: 'success',
      created_at: '2026-12-17T03:00:00Z',
      repository: { full_name: REPO },
    },
  ];
}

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

test('[14] 双端 CI 校验全矩阵：仅认最新有效运行及最新尝试，处理分页/乱序/无关分支/PR，支持 main 与 release/**', async () => {
  const mkApi =
    ({ pages, jobsByRunAttempt }) =>
    async (path) => {
      if (path.startsWith('actions/runs?')) {
        const m = /[?&]page=(\d+)/.exec(path);
        const pageNum = m ? Number(m[1]) : 1;
        return { workflow_runs: pages[pageNum - 1] ?? [] };
      }
      const jm = /^actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs/.exec(path);
      if (jm) {
        const key = `${jm[1]}:${jm[2]}`;
        return { jobs: jobsByRunAttempt[key] ?? [] };
      }
      throw new Error(`unexpected api path: ${path}`);
    };

  const baseWinRun = {
    id: 102,
    run_attempt: 1,
    head_sha: COMMIT,
    head_branch: 'main',
    event: 'push',
    path: '.github/workflows/ci-windows.yml',
    status: 'completed',
    conclusion: 'success',
    created_at: '2026-12-17T01:00:00Z',
    repository: { full_name: REPO },
  };
  const baseMacOldGreen = {
    id: 101,
    run_attempt: 3, // 旧 run 多次重试，attempt 数值更高
    head_sha: COMMIT,
    head_branch: 'main',
    event: 'push',
    path: '.github/workflows/ci.yml',
    status: 'completed',
    conclusion: 'success',
    created_at: '2026-12-17T01:00:00Z',
    repository: { full_name: REPO },
  };

  const jobsFull = {
    '101:3': allSuccessJobs('.github/workflows/ci.yml'),
    '102:1': allSuccessJobs('.github/workflows/ci-windows.yml'),
  };

  // 1) 旧绿新红（且旧 run attempt=3 > 新 run attempt=1，绝不可按 attempt 跨 run 排序）
  await assert.rejects(
    () =>
      verifyDualPlatformCiSuccess(
        mkApi({
          pages: [
            [
              baseMacOldGreen,
              {
                ...baseMacOldGreen,
                id: 201,
                run_attempt: 1,
                conclusion: 'failure',
                created_at: '2026-12-17T02:00:00Z',
              },
              baseWinRun,
            ],
          ],
          jobsByRunAttempt: jobsFull,
        }),
        COMMIT,
        { repository: REPO, strictMetadata: true },
      ),
    /run #201 attempt 1.*failure/,
  );

  // 2) 旧绿新排队
  await assert.rejects(
    () =>
      verifyDualPlatformCiSuccess(
        mkApi({
          pages: [
            [
              baseMacOldGreen,
              {
                ...baseMacOldGreen,
                id: 202,
                run_attempt: 1,
                status: 'queued',
                conclusion: null,
                created_at: '2026-12-17T02:00:00Z',
              },
              baseWinRun,
            ],
          ],
          jobsByRunAttempt: jobsFull,
        }),
        COMMIT,
        { repository: REPO, strictMetadata: true },
      ),
    /run #202 attempt 1.*queued/,
  );

  // 3) 旧绿新取消
  await assert.rejects(
    () =>
      verifyDualPlatformCiSuccess(
        mkApi({
          pages: [
            [
              baseMacOldGreen,
              {
                ...baseMacOldGreen,
                id: 203,
                run_attempt: 1,
                status: 'completed',
                conclusion: 'cancelled',
                created_at: '2026-12-17T02:00:00Z',
              },
              baseWinRun,
            ],
          ],
          jobsByRunAttempt: jobsFull,
        }),
        COMMIT,
        { repository: REPO, strictMetadata: true },
      ),
    /run #203 attempt 1.*cancelled/,
  );

  // 4) 同 run 最新 attempt 失败（不可拿 attempt 1 绿灯拼凑）
  await assert.rejects(
    () =>
      verifyDualPlatformCiSuccess(
        mkApi({
          pages: [
            [
              {
                ...baseMacOldGreen,
                id: 204,
                run_attempt: 2,
                status: 'completed',
                conclusion: 'failure',
                created_at: '2026-12-17T02:00:00Z',
              },
              baseWinRun,
            ],
          ],
          jobsByRunAttempt: { ...jobsFull, '204:1': allSuccessJobs('.github/workflows/ci.yml') },
        }),
        COMMIT,
        { repository: REPO, strictMetadata: true },
      ),
    /run #204 attempt 2.*failure/,
  );

  // 5) 同 run 最新 attempt 缺作业或作业跳过
  await assert.rejects(
    () =>
      verifyDualPlatformCiSuccess(
        mkApi({
          pages: [[{ ...baseMacOldGreen, id: 205, run_attempt: 2 }, baseWinRun]],
          jobsByRunAttempt: {
            ...jobsFull,
            '205:2': allSuccessJobs('.github/workflows/ci.yml').slice(0, -1),
          },
        }),
        COMMIT,
        { repository: REPO, strictMetadata: true },
      ),
    /CI Gate:missing/,
  );

  await assert.rejects(
    () =>
      verifyDualPlatformCiSuccess(
        mkApi({
          pages: [[{ ...baseMacOldGreen, id: 206, run_attempt: 2 }, baseWinRun]],
          jobsByRunAttempt: {
            ...jobsFull,
            '206:2': allSuccessJobs('.github/workflows/ci.yml').map((j) =>
              j.name === 'Browser CDP E2E' ? { ...j, conclusion: 'skipped' } : j,
            ),
          },
        }),
        COMMIT,
        { repository: REPO, strictMetadata: true },
      ),
    /Browser CDP E2E:skipped/,
  );

  // 6) 同 SHA 只有无关分支或 PR 事件：必须拒绝
  await assert.rejects(
    () =>
      verifyDualPlatformCiSuccess(
        mkApi({
          pages: [
            [
              { ...baseMacOldGreen, head_branch: 'feature/random', event: 'pull_request' },
              { ...baseWinRun, head_branch: 'feature/random', event: 'pull_request' },
            ],
          ],
          jobsByRunAttempt: jobsFull,
        }),
        COMMIT,
        { repository: REPO, strictMetadata: true },
      ),
    /非发布分支或不受信任触发事件/,
  );

  // 6b) strictMetadata 下缺失 repository 或畸形 repository.full_name 不得绕过仓库校验
  for (const badRepo of [undefined, null, {}, { full_name: '' }, { full_name: 123 }, { full_name: 'OtherOrg/gravitybox' }]) {
    await assert.rejects(
      () =>
        verifyDualPlatformCiSuccess(
          mkApi({
            pages: [
              [
                { ...baseMacOldGreen, repository: badRepo },
                { ...baseWinRun, repository: badRepo },
              ],
            ],
            jobsByRunAttempt: jobsFull,
          }),
          COMMIT,
          { repository: REPO, strictMetadata: true },
        ),
      /非发布分支或不受信任触发事件/,
    );
  }

  // 7) 分页乱序：第 1 页放满 100 条旧绿/噪音，第 2 页放最新失败，必须翻页发现并拒绝
  const filler = Array.from({ length: 99 }, (_, i) => ({
    id: 10 + i,
    head_sha: COMMIT,
    head_branch: 'feature/noise',
    event: 'pull_request',
    path: '.github/workflows/ci.yml',
    status: 'completed',
    conclusion: 'success',
    created_at: '2026-12-17T00:00:00Z',
  }));
  await assert.rejects(
    () =>
      verifyDualPlatformCiSuccess(
        mkApi({
          pages: [
            [baseMacOldGreen, ...filler],
            [
              {
                ...baseMacOldGreen,
                id: 999,
                run_attempt: 1,
                status: 'completed',
                conclusion: 'failure',
                created_at: '2026-12-17T05:00:00Z',
              },
              baseWinRun,
            ],
          ],
          jobsByRunAttempt: jobsFull,
        }),
        COMMIT,
        { repository: REPO, strictMetadata: true },
      ),
    /run #999 attempt 1.*failure/,
  );

  // 8) 正例：同 run 重试转绿 + 维护分支 release/1.4.2 + 分页乱序，返回选中详情且不含 token
  const okRes = await verifyDualPlatformCiSuccess(
    mkApi({
      pages: [
        [baseMacOldGreen, ...filler],
        [
          {
            ...baseMacOldGreen,
            id: 300,
            run_attempt: 2,
            head_branch: 'release/1.4.2',
            event: 'push',
            status: 'completed',
            conclusion: 'success',
            created_at: '2026-12-17T04:00:00Z',
          },
          { ...baseWinRun, id: 301, head_branch: 'release/1.4.2', created_at: '2026-12-17T04:00:00Z' },
        ],
      ],
      jobsByRunAttempt: {
        '300:2': allSuccessJobs('.github/workflows/ci.yml'),
        '301:1': allSuccessJobs('.github/workflows/ci-windows.yml'),
      },
    }),
    COMMIT,
    { repository: REPO, strictMetadata: true },
  );
  assert.equal(okRes.commit, COMMIT);
  assert.equal(okRes.selectedRuns.length, 2);
  assert.equal(okRes.selectedRuns[0].runId, 300);
  assert.equal(okRes.selectedRuns[0].attempt, 2);
  assert.equal(okRes.selectedRuns[1].runId, 301);

  // 9) 新旧单测作业名兼容性：新名 'Unit Tests & Coverage Gates' 为主，历史旧名 'Unit Tests & Dictionary Gates' 回溯校验同样放行，旧名失败仍拦截
  assert.ok(
    REQUIRED_RELEASE_CI_JOBS['.github/workflows/ci.yml'].includes('Unit Tests & Coverage Gates'),
    'REQUIRED_RELEASE_CI_JOBS 应使用新作业名 Unit Tests & Coverage Gates',
  );
  const legacyJobs = allSuccessJobs('.github/workflows/ci.yml').map((j) =>
    j.name === 'Unit Tests & Coverage Gates' ? { ...j, name: 'Unit Tests & Dictionary Gates' } : j,
  );
  const legacyOk = await verifyDualPlatformCiSuccess(
    mkApi({
      pages: [[{ ...baseMacOldGreen, id: 310, run_attempt: 1 }, baseWinRun]],
      jobsByRunAttempt: {
        '310:1': legacyJobs,
        '102:1': allSuccessJobs('.github/workflows/ci-windows.yml'),
      },
    }),
    COMMIT,
    { repository: REPO, strictMetadata: true },
  );
  assert.equal(legacyOk.selectedRuns[0].runId, 310);

  await assert.rejects(
    () =>
      verifyDualPlatformCiSuccess(
        mkApi({
          pages: [[{ ...baseMacOldGreen, id: 311, run_attempt: 1 }, baseWinRun]],
          jobsByRunAttempt: {
            '311:1': legacyJobs.map((j) =>
              j.name === 'Unit Tests & Dictionary Gates' ? { ...j, conclusion: 'skipped' } : j,
            ),
            '102:1': allSuccessJobs('.github/workflows/ci-windows.yml'),
          },
        }),
        COMMIT,
        { repository: REPO, strictMetadata: true },
      ),
    /Unit Tests & Coverage Gates:skipped/,
  );

  await assert.rejects(
    () =>
      verifyDualPlatformCiSuccess(
        mkApi({
          pages: [[{ ...baseMacOldGreen, id: 312, run_attempt: 1 }, baseWinRun]],
          jobsByRunAttempt: {
            '312:1': legacyJobs.filter((j) => j.name !== 'Unit Tests & Dictionary Gates'),
            '102:1': allSuccessJobs('.github/workflows/ci-windows.yml'),
          },
        }),
        COMMIT,
        { repository: REPO, strictMetadata: true },
      ),
    /Unit Tests & Coverage Gates:missing/,
  );
});

test('[15] 发布前校验全矩阵：初建草稿可编辑，12 类独立异常全阻断且 PATCH=0，完整正例仅 1 次 PATCH', async (t) => {
  const { dir, shas, validBody, draft, context, names } = await createPublishFixture(t);

  // 初建草稿（仅有自动生成简短正文）在 inspect/validateDraft 阶段允许编辑，不立即要求最终正文
  const freshDraft = { ...draft, body: 'Auto-generated draft notes before editing' };
  assert.equal(validateDraft(freshDraft, TAG, { requireAllPlatforms: true }), freshDraft);
  assert.throws(() => validateDraftReleaseNotes(freshDraft, context, shas), /Release Notes/);

  // 人工确认缺失直接被 requireAcceptance 拦截
  assert.throws(() => requireAcceptance('false', shas.dmg, shas.exe, { requireWindowsInstaller: true }), /实际验收/);
  assert.throws(() => requireAcceptance('true', shas.dmg, '', { requireWindowsInstaller: true }), /Windows 安装器/);

  const goodAttestations = {
    [shas.dmg]: [makeAttestationBundle({ sha256: shas.dmg, name: names.dmgName })],
    [shas.zip]: [makeAttestationBundle({ sha256: shas.zip, name: names.zipName })],
    [shas.exe]: [makeAttestationBundle({ sha256: shas.exe, name: names.exeName })],
  };

  function buildScenarioApi({
    initialDraft = draft,
    rereadDraft = null,
    attestationsBySha = goodAttestations,
    initialRuns = makeGoodCiRuns(),
    rereadRuns = null,
    remoteTagCommit = COMMIT,
  } = {}) {
    let patchCalls = 0;
    let runQueries = 0;
    const api = async (path, options) => {
      if (options?.method) {
        patchCalls += 1;
        return {
          ...(rereadDraft ?? initialDraft),
          draft: false,
          html_url: `https://github.com/${REPO}/releases/tag/${TAG}`,
        };
      }
      if (path.startsWith('releases?')) return [initialDraft];
      if (path === `releases/${initialDraft.id}`) return rereadDraft ?? initialDraft;
      if (path.startsWith('commits/')) return { sha: remoteTagCommit };
      if (path.startsWith('attestations/sha256:')) {
        const digest = path.split('sha256:')[1];
        return { attestations: attestationsBySha[digest] ?? [] };
      }
      if (path.startsWith('actions/runs?')) {
        runQueries += 1;
        const list = runQueries >= 2 && rereadRuns ? rereadRuns : initialRuns;
        return { workflow_runs: list };
      }
      if (path.startsWith('actions/runs/501/attempts/1/jobs'))
        return { jobs: allSuccessJobs('.github/workflows/ci.yml') };
      if (path.startsWith('actions/runs/502/attempts/1/jobs'))
        return { jobs: allSuccessJobs('.github/workflows/ci-windows.yml') };
      throw new Error(`unexpected api path: ${path}`);
    };
    return { api, getPatchCalls: () => patchCalls };
  }

  const runPublish = (api) =>
    publishAcceptedDraft({
      api,
      directory: dir,
      context,
      expectedHash: shas.dmg,
      expectedWinInstallerHash: shas.exe,
      requireWinInstallerHash: true,
      requireWindowsSmoke: true,
      requireCiChecks: true,
      requireNotesLint: true,
      requireAttestations: true,
      strictCiMetadata: true,
      repository: REPO,
    });

  const negativeCases = [
    {
      name: '空正文',
      cfg: { initialDraft: { ...draft, body: '' } },
      expectErr: /正文.*为空/,
    },
    {
      name: '缺少英文更新块',
      cfg: { initialDraft: { ...draft, body: validBody.replace(/<!-- app-update-en[\s\S]*?-->/, '') } },
      expectErr: /app-update-en/,
    },
    {
      name: '缺少中文更新块',
      cfg: { initialDraft: { ...draft, body: validBody.replace(/<!-- app-update-zh[\s\S]*?-->/, '') } },
      expectErr: /app-update-zh/,
    },
    {
      name: '正文含错误版本文件名',
      cfg: { initialDraft: { ...draft, body: validBody.replaceAll(VERSION, '1.4.1') } },
      expectErr: /DMG 文件名/,
    },
    {
      name: '正文缺真实哈希',
      cfg: { initialDraft: { ...draft, body: validBody.replaceAll(shas.zip, '0'.repeat(64)) } },
      expectErr: /zip 的真实 SHA-256/,
    },
    {
      name: 'ZIP 产物缺来源证明',
      cfg: { attestationsBySha: { ...goodAttestations, [shas.zip]: [] } },
      expectErr: /缺少可信 SLSA 来源证明/,
    },
    {
      name: 'EXE 证明签发状态失败',
      cfg: {
        attestationsBySha: {
          ...goodAttestations,
          [shas.exe]: [makeAttestationBundle({ sha256: shas.exe, name: names.exeName, status: 'failed' })],
        },
      },
      expectErr: /失败或未验证/,
    },
    {
      name: 'DMG 证明来自其他仓库',
      cfg: {
        attestationsBySha: {
          ...goodAttestations,
          [shas.dmg]: [makeAttestationBundle({ sha256: shas.dmg, name: names.dmgName, repository: 'attacker/fork' })],
        },
      },
      expectErr: /来源仓库不匹配/,
    },
    {
      name: 'DMG 证明来自其他提交',
      cfg: {
        attestationsBySha: {
          ...goodAttestations,
          [shas.dmg]: [makeAttestationBundle({ sha256: shas.dmg, name: names.dmgName, commit: 'f'.repeat(40) })],
        },
      },
      expectErr: /签发提交/,
    },
    {
      name: '校验后改写正文',
      cfg: { rereadDraft: { ...draft, body: `${draft.body}\n<!-- mutated -->` } },
      expectErr: /草稿正文或附件.*发生变化/,
    },
    {
      name: '校验后替换附件',
      cfg: {
        rereadDraft: {
          ...draft,
          assets: draft.assets.map((a, idx) => (idx === 0 ? { ...a, id: a.id + 50 } : a)),
        },
      },
      expectErr: /草稿正文或附件.*发生变化/,
    },
    {
      name: '校验后远端标签移动',
      cfg: { remoteTagCommit: 'e'.repeat(40) },
      expectErr: /远端标签提交发生变化/,
    },
    {
      name: '公开前复查出现新的失败 CI',
      cfg: {
        rereadRuns: [
          ...makeGoodCiRuns(),
          {
            id: 601,
            run_attempt: 1,
            head_sha: COMMIT,
            head_branch: 'main',
            event: 'push',
            path: '.github/workflows/ci.yml',
            status: 'completed',
            conclusion: 'failure',
            created_at: '2026-12-17T04:00:00Z',
            repository: { full_name: REPO },
          },
        ],
      },
      expectErr: /run #601 attempt 1.*failure/,
    },
  ];

  for (const sc of negativeCases) {
    const { api, getPatchCalls } = buildScenarioApi(sc.cfg);
    await assert.rejects(() => runPublish(api), sc.expectErr, `反例 [${sc.name}] 应阻断发布`);
    assert.equal(getPatchCalls(), 0, `反例 [${sc.name}] 模拟公开调用次数必须为 0`);
  }

  // prepublish 与 publish 共用相同正文/证明/CI 检查
  const { api: preApi, getPatchCalls: prePatches } = buildScenarioApi();
  const readiness = await verifyPrepublishReadiness({
    api: preApi,
    context,
    repository: REPO,
    expectedHash: shas.dmg,
    expectedWinInstallerHash: shas.exe,
    strictCiMetadata: true,
  });
  assert.equal(prePatches(), 0);
  assert.equal(readiness.attestations.dmg.sha256, shas.dmg);
  assert.equal(readiness.attestations.zip.sha256, shas.zip);
  assert.equal(readiness.attestations.exe.sha256, shas.exe);

  // 独立验证 assetSnapshot 包含正文摘要
  assert.notEqual(assetSnapshot(draft), assetSnapshot({ ...draft, body: `${draft.body}\nchanged` }));

  // 独立验证三件产物证明摘要返回值
  const attested = await verifyArtifactProvenanceAttestations({
    api: preApi,
    context,
    expectedShas: shas,
    repository: REPO,
  });
  assert.deepEqual(Object.keys(attested).sort(), ['dmg', 'exe', 'zip']);

  // 完整正例：仅对原草稿发起 1 次模拟公开 PATCH，无重建或替换附件
  const { api: okApi, getPatchCalls: okPatches } = buildScenarioApi();
  const published = await runPublish(okApi);
  assert.equal(okPatches(), 1);
  assert.equal(published.sha256, shas.dmg);
  assert.equal(published.attestations.dmg.sha256, shas.dmg);
  assert.equal(published.attestations.zip.sha256, shas.zip);
  assert.equal(published.attestations.exe.sha256, shas.exe);
  assert.equal(published.ci.selectedRuns.length, 2);
});

test('[16] release-publish-checks 边界分支：非法 SHA/仓库、分页超限、自定义分支、失真/直传 statement 与多证明回退', async () => {
  // 1) verifyDualPlatformCiSuccess: 非法 commit SHA
  await assert.rejects(() => verifyDualPlatformCiSuccess(async () => ({}), 'not-a-sha'), /提交 SHA 无效/);

  // 2) workflow_runs 响应结构非法 / 超出 10 页上限
  await assert.rejects(
    () => verifyDualPlatformCiSuccess(async () => ({ workflow_runs: null }), COMMIT),
    /运行列表响应无效/,
  );
  await assert.rejects(
    () =>
      verifyDualPlatformCiSuccess(
        async () => ({ workflow_runs: Array.from({ length: 100 }, (_, i) => ({ id: i + 1 })) }),
        COMMIT,
      ),
    /超出查询上限/,
  );

  // 3) jobs 超出 10 页上限 & 翻页合并 + run.id 缺失 + 非 strictMetadata status 回退 + 自定义 allowedBranches (RegExp & string)
  const goodRunsCustom = [
    {
      id: 801,
      run_attempt: 1,
      head_sha: COMMIT,
      head_branch: 'hotfix/1.4.2',
      event: 'workflow_dispatch',
      path: '.github/workflows/ci.yml',
      conclusion: 'success', // 非 strictMetadata 时由 conclusion 推断 completed
      created_at: '2026-12-17T03:00:00Z',
    },
    {
      id: 802,
      run_attempt: 1,
      head_sha: COMMIT,
      head_branch: 'custom-release',
      event: 'push',
      path: '.github/workflows/ci-windows.yml',
      status: 'completed',
      conclusion: 'success',
      created_at: '2026-12-17T03:00:00Z',
    },
  ];
  const pagedOk = await verifyDualPlatformCiSuccess(
    async (path) => {
      if (path.startsWith('actions/runs?')) return { workflow_runs: goodRunsCustom };
      if (path.includes('801/attempts/1/jobs?per_page=100') && !path.includes('page=2')) {
        return {
          jobs: [
            ...Array.from({ length: 99 }, (_, i) => ({ name: `Extra ${i}`, status: 'completed', conclusion: 'success' })),
            allSuccessJobs('.github/workflows/ci.yml')[0],
          ],
        };
      }
      if (path.includes('801/attempts/1/jobs?per_page=100&page=2')) {
        return { jobs: allSuccessJobs('.github/workflows/ci.yml').slice(1) };
      }
      if (path.includes('802/attempts/1/jobs')) {
        return { jobs: allSuccessJobs('.github/workflows/ci-windows.yml') };
      }
      throw new Error(`unexpected ${path}`);
    },
    COMMIT,
    { allowedBranches: [/^hotfix\//, 'custom-release'], strictMetadata: false },
  );
  assert.equal(pagedOk.selectedRuns.length, 2);

  // jobs 列表超过 10 页上限抛错
  await assert.rejects(
    () =>
      verifyDualPlatformCiSuccess(
        async (path) => {
          if (path.startsWith('actions/runs?')) return { workflow_runs: makeGoodCiRuns() };
          return { jobs: Array.from({ length: 100 }, (_, i) => ({ name: `j-${i}`, status: 'completed', conclusion: 'success' })) };
        },
        COMMIT,
        { repository: REPO, strictMetadata: true },
      ),
    /作业列表超出查询上限/,
  );

  // 最新运行缺少有效 run.id & 空分支名
  await assert.rejects(
    () =>
      verifyDualPlatformCiSuccess(
        async () => ({
          workflow_runs: [
            { ...makeGoodCiRuns()[0], id: 0 },
            { ...makeGoodCiRuns()[1], head_branch: '   ' },
          ],
        }),
        COMMIT,
        { repository: REPO, strictMetadata: true },
      ),
    /缺少有效 run\.id/,
  );

  // 4) verifyArtifactProvenanceAttestations: 非法 repo / 非法 SHA / API 抛错 / 多条不良证明解析与末条成功回退
  const shas = { dmg: '1'.repeat(64), zip: '2'.repeat(64), exe: '3'.repeat(64) };
  const context = { tag: TAG, version: VERSION, commit: COMMIT };
  const dmgName = `GravityBox-${VERSION}-arm64.dmg`;
  const zipName = `GravityBox-${VERSION}-win-x64.zip`;
  const exeName = `GravityBox-${VERSION}-win-x64-setup.exe`;

  await assert.rejects(
    () => verifyArtifactProvenanceAttestations({ api: async () => ({}), context, expectedShas: shas, repository: 'bad-repo' }),
    /缺少有效的 GitHub 仓库标识/,
  );

  await assert.rejects(
    () =>
      verifyArtifactProvenanceAttestations({
        api: async () => {
          throw new Error('network down');
        },
        context,
        expectedShas: { dmg: 'short', zip: shas.zip, exe: shas.exe },
        repository: REPO,
      }),
    /缺少有效 SHA-256.*查询来源证明失败/,
  );

  // 多条证明：依次覆盖 verificationResult.verified=false、缺 payload、损坏 JSON、非对象 JSON、
  // 非 SLSA predicateType、subject 不匹配、workflow.path 不匹配、workflow.ref 不匹配，
  // 最终由直接 statement 对象 + subject 无 name + workflow.commit 直接匹配通过！
  const badRecords = [
    { verificationResult: { verified: false } },
    { bundle: { dsseEnvelope: {} } },
    { bundle: { dsseEnvelope: { payload: Buffer.from('{bad-json', 'utf8').toString('base64') } } },
    { bundle: { dsseEnvelope: { payload: Buffer.from('"just-a-string"', 'utf8').toString('base64') } } },
    makeAttestationBundle({ sha256: shas.dmg, name: dmgName, predicateType: 'https://example.invalid/other' }),
    makeAttestationBundle({ sha256: shas.dmg, name: 'wrong-name.dmg' }),
    makeAttestationBundle({ sha256: shas.dmg, name: dmgName, workflowPath: '.github/workflows/other.yml' }),
    makeAttestationBundle({ sha256: shas.dmg, name: dmgName, ref: 'refs/tags/v0.0.1' }),
  ];

  // 先验证全部不良记录时汇总失败原因
  await assert.rejects(
    () =>
      verifyArtifactProvenanceAttestations({
        api: async (path) => {
          if (path.endsWith(shas.dmg)) return { attestations: badRecords };
          if (path.endsWith(shas.zip)) return { attestations: [makeAttestationBundle({ sha256: shas.zip, name: zipName })] };
          return { attestations: [makeAttestationBundle({ sha256: shas.exe, name: exeName })] };
        },
        context,
        expectedShas: shas,
        repository: REPO,
      }),
    /predicateType 非 SLSA.*subject 摘要或文件名.*签发工作流不匹配.*签发标签 ref 不匹配/,
  );

  // 再验证直接 statement + 无 subject.name + workflow.commit 在末尾兜底成功
  const directStatementRecord = {
    statement: {
      predicateType: 'https://slsa.dev/provenance/v1',
      subject: [{ digest: { sha256: shas.dmg } }],
      predicate: {
        buildDefinition: {
          externalParameters: {
            workflow: {
              repository: `https://github.com/${REPO}/`,
              path: '.github/workflows/release.yml',
              ref: `refs/tags/${TAG}`,
              commit: COMMIT,
            },
          },
        },
      },
    },
  };
  const verified = await verifyArtifactProvenanceAttestations({
    api: async (path) => {
      if (path.endsWith(shas.dmg)) return { attestations: [...badRecords, directStatementRecord] };
      if (path.endsWith(shas.zip)) return { attestations: [makeAttestationBundle({ sha256: shas.zip, name: zipName })] };
      return { attestations: [makeAttestationBundle({ sha256: shas.exe, name: exeName })] };
    },
    context,
    expectedShas: shas,
    repository: REPO,
  });
  assert.equal(verified.dmg.sha256, shas.dmg);
  assert.equal(verified.zip.sha256, shas.zip);
  assert.equal(verified.exe.sha256, shas.exe);

  // 5) matchesGitHubRepoDependencyUri: 覆盖所有合法分隔符与前缀碰撞拒斥边界
  assert.equal(matchesGitHubRepoDependencyUri('', REPO), false);
  assert.equal(matchesGitHubRepoDependencyUri(null, REPO), false);
  assert.equal(matchesGitHubRepoDependencyUri(`https://github.com/${REPO}`, ''), false);
  assert.equal(matchesGitHubRepoDependencyUri(`https://github.com/${REPO}`, null), false);

  for (const base of [`git+https://github.com/${REPO}`, `https://github.com/${REPO}`]) {
    for (const suffix of [
      '',
      `@refs/tags/${TAG}`,
      '/tree/main',
      '?ref=main',
      '#readme',
      '.git',
      `.git@refs/tags/${TAG}`,
      '.git/info/refs',
      '.git?service=git-upload-pack',
      '.git#head',
    ]) {
      assert.equal(matchesGitHubRepoDependencyUri(`${base}${suffix}`, REPO), true, `应匹配 ${base}${suffix}`);
    }
    for (const badSuffix of ['-evil', '2@refs/tags/v1.4.2', '.git2', '.github.io', '_fork/repo']) {
      assert.equal(matchesGitHubRepoDependencyUri(`${base}${badSuffix}`, REPO), false, `应拒绝 ${base}${badSuffix}`);
    }
  }
  assert.equal(matchesGitHubRepoDependencyUri(`https://evil.example/${REPO}`, REPO), false);
});
