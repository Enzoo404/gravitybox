import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import {
  publishAcceptedDraft,
  verifyAcceptedFiles,
  verifyDualPlatformCiSuccess,
  releaseAssetNames,
  optionalReleaseAssetNames,
  REQUIRED_RELEASE_CI_JOBS,
} from '../tools/release-control.mjs';
import { fileSha256, writeSha256Sidecar } from '../tools/release-integrity.mjs';
import { updateHomebrewCask } from '../tools/update-homebrew-cask.mjs';
import { updateScoopManifest } from '../tools/update-scoop-manifest.mjs';
import { runPrivacyCheck } from '../tools/check-privacy.mjs';

const execFileAsync = promisify(execFile);

test('11-01 & 11-02: 公开门禁强校验双端 CI 绿灯、Windows 冒烟通过标记与双端源码摘要一致', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-1101-'));
  try {
    const version = '1.3.1';
    const tag = `v${version}`;
    const commit = 'a'.repeat(40);
    const macDigest = 'b'.repeat(64);
    const winDigest = 'c'.repeat(64);
    const [dmg, dmgSha, macManifest] = releaseAssetNames(version);
    const [zip, zipSha, installer, installerSha, winManifest] = optionalReleaseAssetNames(version);

    await writeFile(join(dir, dmg), 'synthetic dmg');
    const dmgHash = (await writeSha256Sidecar(join(dir, dmg))).hash;
    await writeFile(join(dir, macManifest), JSON.stringify({
      schema: 1, tag, version, commit, sourceDigest: macDigest,
      dmg: { name: dmg, sha256: dmgHash },
    }));

    await writeFile(join(dir, zip), 'synthetic zip');
    const zipHash = (await writeSha256Sidecar(join(dir, zip))).hash;
    await writeFile(join(dir, installer), 'synthetic setup');
    const installerHash = (await writeSha256Sidecar(join(dir, installer))).hash;
    await writeFile(join(dir, winManifest), JSON.stringify({
      schema: 1, version, commit, sourceDigest: macDigest, windowsDigest: winDigest, arch: 'x64',
      smokeTest: { executed: false, installerSmokePassed: false },
      assets: {
        zip: { name: zip, sha256: zipHash },
        installer: { name: installer, sha256: installerHash },
      },
    }));

    const context = { tag, version, commit };

    // 11-02: 源码摘要不匹配必须拒绝
    await assert.rejects(
      () => verifyAcceptedFiles(dir, context, dmgHash, {
        expectedSourceDigests: { sourceDigest: '0'.repeat(64), windowsDigest: winDigest },
      }),
      /sourceDigest/,
    );
    await assert.rejects(
      () => verifyAcceptedFiles(dir, context, dmgHash, {
        expectedSourceDigests: { sourceDigest: macDigest, windowsDigest: '0'.repeat(64) },
      }),
      /windowsDigest/,
    );

    // 11-01: 未记录 Windows 安装器冒烟通过必须拒绝
    await assert.rejects(
      () => verifyAcceptedFiles(dir, context, dmgHash, {
        expectedSourceDigests: { sourceDigest: macDigest, windowsDigest: winDigest },
        requireWindowsSmoke: true,
      }),
      /installerSmokePassed/,
    );

    // 11-01: 双端 CI 缺任一工作流绿灯必须拒绝
    await assert.rejects(
      () => verifyDualPlatformCiSuccess(async path => {
        if (path.startsWith('actions/runs/101/attempts/1/jobs')) {
          return {
            jobs: REQUIRED_RELEASE_CI_JOBS['.github/workflows/ci.yml'].map(name => ({
              name,
              status: 'completed',
              conclusion: 'success',
            })),
          };
        }
        return {
          workflow_runs: [
            { id: 101, run_attempt: 1, head_sha: commit, path: '.github/workflows/ci.yml', conclusion: 'success' },
          ],
        };
      }, commit),
      /ci-windows\.yml/,
    );

    // 补全 installerSmokePassed=true 与双端 CI 绿灯后可通过公开
    await writeFile(join(dir, winManifest), JSON.stringify({
      schema: 1, version, commit, sourceDigest: macDigest, windowsDigest: winDigest, arch: 'x64',
      smokeTest: {
        executed: true,
        zipSmokePassed: true,
        installerSmokePassed: true,
        peArchVerified: true,
        zipSha256: zipHash,
        installerSha256: installerHash,
      },
      assets: {
        zip: { name: zip, sha256: zipHash },
        installer: { name: installer, sha256: installerHash },
      },
    }));

    const allNames = [dmg, dmgSha, macManifest, zip, zipSha, installer, installerSha, winManifest];
    const assets = await Promise.all(allNames.map(async (name, idx) => ({
      id: 100 + idx,
      name,
      state: 'uploaded',
      size: (await readFile(join(dir, name))).length,
      digest: `sha256:${await fileSha256(join(dir, name))}`,
    })));
    const draft = { id: 99, tag_name: tag, draft: true, prerelease: false, assets };
    const api = async (path, opts) => {
      if (path.startsWith('actions/runs?')) {
        return {
          workflow_runs: [
            { id: 201, run_attempt: 1, head_sha: commit, path: '.github/workflows/ci.yml', conclusion: 'success' },
            { id: 202, run_attempt: 1, head_sha: commit, path: '.github/workflows/ci-windows.yml', conclusion: 'success' },
          ],
        };
      }
      if (path.startsWith('actions/runs/201/attempts/1/jobs')) {
        return {
          jobs: REQUIRED_RELEASE_CI_JOBS['.github/workflows/ci.yml'].map(name => ({
            name,
            status: 'completed',
            conclusion: 'success',
          })),
        };
      }
      if (path.startsWith('actions/runs/202/attempts/1/jobs')) {
        return {
          jobs: REQUIRED_RELEASE_CI_JOBS['.github/workflows/ci-windows.yml'].map(name => ({
            name,
            status: 'completed',
            conclusion: 'success',
          })),
        };
      }
      if (path.startsWith('commits/')) return { sha: commit };
      if (path.startsWith('releases?')) return [draft];
      if (opts?.method === 'PATCH') return { ...draft, draft: false, html_url: 'https://github.com/Enzoo404/gravitybox/releases/tag/v1.3.1' };
      return draft;
    };

    const published = await publishAcceptedDraft({
      api,
      directory: dir,
      context,
      expectedHash: dmgHash,
      expectedSourceDigests: { sourceDigest: macDigest, windowsDigest: winDigest },
      requireCiChecks: true,
      requireWindowsSmoke: true,
      expectedWinInstallerHash: installerHash,
    });
    assert.equal(published.sha256, dmgHash);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('11-03 & 11-04: Homebrew Cask 与 Scoop manifest 拒绝版本降级，且工作流共享单并发组并校验缺失摘要', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-1103-'));
  try {
    const caskOut = join(dir, 'gravitybox.rb');
    await updateHomebrewCask({
      version: '1.3.2',
      sha256: 'a'.repeat(64),
      outPath: caskOut,
      allowVersionMismatch: true,
    });
    await assert.rejects(
      () => updateHomebrewCask({
        version: '1.3.1',
        sha256: 'b'.repeat(64),
        outPath: caskOut,
        allowVersionMismatch: true,
      }),
      /降级/,
      'Homebrew Cask 必须拒绝从 1.3.2 降级回 1.3.1',
    );

    const scoopOut = join(dir, 'gravitybox.json');
    await updateScoopManifest({
      version: '1.3.2',
      sha256: 'a'.repeat(64),
      outPath: scoopOut,
      allowVersionMismatch: true,
    });
    await assert.rejects(
      () => updateScoopManifest({
        version: '1.3.1',
        sha256: 'b'.repeat(64),
        outPath: scoopOut,
        allowVersionMismatch: true,
      }),
      /降级/,
      'Scoop manifest 必须拒绝从 1.3.2 降级回 1.3.1',
    );

    const tapYml = await readFile(new URL('../.github/workflows/sync-homebrew-tap.yml', import.meta.url), 'utf8');
    const scoopYml = await readFile(new URL('../.github/workflows/sync-scoop-bucket.yml', import.meta.url), 'utf8');
    assert.match(tapYml, /group:\s*sync-homebrew-tap\s*\n/);
    assert.match(scoopYml, /group:\s*sync-scoop-bucket\s*\n/);
    assert.ok(tapYml.includes('actualHash !== sidecar'), 'Tap 同步缺失摘要时必须下载复算');
    assert.ok(scoopYml.includes('actualHash !== sidecar'), 'Scoop 同步缺失摘要时必须下载复算');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('10-02: 隐私扫描流式读取超 16 MiB 暂存文本不漏检，且读取失败显式报错不静默跳过', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'gb-1002-'));
  try {
    await execFileAsync('git', ['init', '-q'], { cwd: repo });
    // 构造超过 16 MiB 的暂存文本并在末尾动态拼入合成私有路径（避免测试源文件触发静态隐私门禁）
    const padding = '0123456789\n'.repeat(1_600_000);
    const syntheticLeakedPath = ['/', 'Users', '/', 'real_owner_fixture', '/secret.txt'].join('');
    const bigFile = join(repo, 'big-note.txt');
    await writeFile(bigFile, `${padding}${syntheticLeakedPath}\n`);
    await execFileAsync('git', ['add', 'big-note.txt'], { cwd: repo });

    const stagedRes = await runPrivacyCheck({ repoRoot: repo, staged: true });
    assert.equal(stagedRes.scannedCount, 1, '超 16 MiB 暂存文本必须被流式扫描而非静默跳过');
    assert.ok(stagedRes.issues.length > 0, '超 16 MiB 暂存文本末尾的敏感路径必须被检出');

    // 工作区存在不可读文本文件时，必须报告 UNREADABLE_WORKSPACE_FILE 而非静默忽略
    const unreadable = join(repo, 'locked.txt');
    await writeFile(unreadable, 'normal content');
    try {
      if (process.platform === 'win32') {
        await execFileAsync('icacls', [unreadable, '/deny', '*S-1-1-0:(R)']);
      } else {
        await chmod(unreadable, 0o000);
      }
      const wsRes = await runPrivacyCheck({ repoRoot: repo, staged: false });
      assert.ok(
        wsRes.issues.some(i => i.code === 'UNREADABLE_WORKSPACE_FILE'),
        '不可读文本文件必须显式计入扫描问题',
      );
    } finally {
      if (process.platform === 'win32') {
        await execFileAsync('icacls', [unreadable, '/remove:d', '*S-1-1-0']).catch(() => {});
      } else {
        await chmod(unreadable, 0o600).catch(() => {});
      }
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
