import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  assertPeX64,
  checkReleaseConsistency,
  evaluateManualAcceptanceEvidence,
  fileSha256,
  formatSha256Sidecar,
  parseSha256Sidecar,
  PE_MACHINE_AMD64,
  PE_MACHINE_ARM64,
  PE_MACHINE_I386,
  readPeMachine,
  renderReleaseConsistency,
  sourceDigest,
  validateAcceptanceSummary,
  verifySha256Sidecar,
  windowsSourceDigest,
  writeSha256Sidecar,
} from '../tools/release-integrity.mjs';
import { normalizeRecordedValidationScope } from '../tools/release-scope.mjs';
import { releaseDmgName } from '../tools/native-target.mjs';
import {
  buildNsisSilentInstallArgs,
  buildNsisSilentUninstallArgs,
  buildNsisSilentUpgradeArgs,
  validateWinBuildInfo,
} from '../tools/smoke-test-win-package.mjs';
import {
  optionalReleaseAssetNames,
  publishAcceptedDraft,
  releaseAssetNames,
  requireAcceptance,
  REQUIRED_RELEASE_CI_JOBS,
  verifyAcceptedFiles,
  verifyDualPlatformCiSuccess,
} from '../tools/release-control.mjs';
import { updateHomebrewCask } from '../tools/update-homebrew-cask.mjs';
import { updateScoopManifest } from '../tools/update-scoop-manifest.mjs';
import { generateWindowsReleaseManifest } from '../windows/tools/release-manifest.mjs';
import { checkLatestGitHubRelease } from '../dist/main.js';
import { buildWindowsInstallerAssetNames } from '../dist/release-update-checker.js';
import { ReleaseUpdateDownloader } from '../dist/release-update-downloader.js';
import { loadProxyConfigFromStateDir } from '../dist/proxy.js';
import { createSandbox } from './helpers/sandbox.mjs';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../', import.meta.url));

function buildSyntheticPe(machine, size = 1024) {
  const buf = Buffer.alloc(size, 0);
  buf[0] = 0x4d; // 'M'
  buf[1] = 0x5a; // 'Z'
  const peOffset = 0x80;
  buf.writeUInt32LE(peOffset, 0x3c);
  buf[peOffset] = 0x50; // 'P'
  buf[peOffset + 1] = 0x45; // 'E'
  buf[peOffset + 2] = 0x00;
  buf[peOffset + 3] = 0x00;
  buf.writeUInt16LE(machine, peOffset + 4);
  return buf;
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

test('9-04: checkLatestGitHubRelease 区分仅含 macOS 资产与含完整 Windows x64 资产的 Release', async () => {
  const macOnlyFetch = async () =>
    new Response(
      JSON.stringify({
        tag_name: 'v9.9.9',
        html_url: 'https://github.com/Enzoo404/gravitybox/releases/tag/v9.9.9',
        published_at: '2026-12-01T00:00:00Z',
        draft: false,
        prerelease: false,
        assets: [
          { name: 'GravityBox-9.9.9-arm64.dmg' },
          { name: 'GravityBox-9.9.9-arm64.dmg.sha256' },
          { name: 'release-manifest.json' },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );

  const macOnlyRes = await checkLatestGitHubRelease({ fetchImpl: macOnlyFetch, currentVersion: '1.3.1', webProbe: false });
  assert.equal(macOnlyRes.ok, true);
  assert.equal(macOnlyRes.hasUpdate, true);
  assert.equal(macOnlyRes.windowsAssetAvailable, false, '仅有 macOS 资产时必须标记 windowsAssetAvailable=false');

  const dualPlatformFetch = async () =>
    new Response(
      JSON.stringify({
        tag_name: 'v9.9.9',
        html_url: 'https://github.com/Enzoo404/gravitybox/releases/tag/v9.9.9',
        published_at: '2026-12-01T00:00:00Z',
        draft: false,
        prerelease: false,
        assets: [
          { name: 'GravityBox-9.9.9-arm64.dmg' },
          { name: 'GravityBox-9.9.9-arm64.dmg.sha256' },
          { name: 'GravityBox-9.9.9-win-x64.zip' },
          { name: 'GravityBox-9.9.9-win-x64.zip.sha256' },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );

  const dualRes = await checkLatestGitHubRelease({ fetchImpl: dualPlatformFetch, currentVersion: '1.3.1', webProbe: false });
  assert.equal(dualRes.ok, true);
  assert.equal(dualRes.windowsAssetAvailable, true, '含配对 Windows ZIP 与 .sha256 时必须标记 windowsAssetAvailable=true');
});

test('9-03: NSIS 安装脚本先展开到同卷暂存目录并验哨兵再原子切换，绝不先删旧 resources', async () => {
  const nsi = await readFile(new URL('../tools/gravitybox-win.nsi', import.meta.url), 'utf8');
  const stageIdx = nsi.indexOf('CreateDirectory "$GB_STAGE_DIR"');
  const backupIdx = nsi.indexOf('Rename "$INSTDIR\\resources" "$INSTDIR\\.gb-upgrade-backup\\resources"');
  const promoteIdx = nsi.indexOf('Rename "$GB_STAGE_DIR\\resources" "$INSTDIR\\resources"');
  assert.ok(stageIdx > 0, '必须先创建同卷暂存目录');
  assert.ok(backupIdx > stageIdx, '必须先完成暂存展开与校验，再备份旧 resources');
  assert.ok(promoteIdx > backupIdx, '必须在备份旧 resources 后再迁入新 resources');
  assert.equal(nsi.includes('RMDir /r "$INSTDIR\\resources"\n  ${EndIf}\n\n  SetOutPath "$INSTDIR"'), false);
});

test('9-05: Windows 更新弹窗 UpdateSheetModal 严格遵守 Apple HIG 零 Star CTA', async () => {
  const src = await readFile(new URL('../windows/app/src/sheets/UpdateSheetModal.tsx', import.meta.url), 'utf8');
  assert.equal(src.includes('update.sheet.star_cta'), false);
  assert.equal(src.includes('shouldShowUpdateModalStar'), false);
  assert.equal(src.includes('recordUpdateModalStarShown'), false);
});

test('11-01 & 11-02: 公开门禁强校验双端 CI 绿灯、Windows 冒烟通过标记与双端源码摘要一致', async (t) => {
  const { dir } = await createSandbox(t, 'gb-1101-');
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
});

test('11-03 & 11-04: Homebrew Cask 与 Scoop manifest 拒绝版本降级，且工作流共享单并发组并校验缺失摘要', async (t) => {
  const { dir } = await createSandbox(t, 'gb-1103-');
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
  for (const [label, yml] of [
    ['sync-homebrew-tap.yml', tapYml],
    ['sync-scoop-bucket.yml', scoopYml],
  ]) {
    assert.match(yml, /release:\s*\n\s*types:\s*\[published\]/, `${label} 必须支持 GitHub Releases 页面发布自动触发`);
    assert.match(yml, /workflow_call:/, `${label} 必须保留 publish-release.yml 链式调用`);
    assert.match(yml, /workflow_dispatch:/, `${label} 必须保留手动派发补同步`);
    assert.match(
      yml,
      /RELEASE_TAG:\s*\$\{\{\s*inputs\.tag\s*\|\|\s*github\.event\.release\.tag_name\s*\}\}/,
      `${label} 必须经 env 安全接收 inputs.tag 或 release.tag_name`,
    );
    assert.match(
      yml,
      /ALLOW_SKIP_MISSING_TOKEN:\s*\$\{\{\s*inputs\.allow_skip_missing_token\s*==\s*true\s*\|\|\s*\(github\.event_name\s*==\s*'release'\s*&&\s*inputs\.tag\s*==\s*''\)\s*\}\}/,
      `${label} 必须在 release 自动触发与显式 workflow_call 下允许缺 Token 跳过，且手动派发严格失败`,
    );
  }
});

test('B05-01 / B05-05 / B05-06 / B05-10 / B05-12: NSIS 安装与卸载安全门禁契约完整且顺序正确', async () => {
  const nsi = await readFile(join(repoRoot, 'tools/gravitybox-win.nsi'), 'utf8');

  // B05-01: 卸载前必须做路径/注册表/载荷身份验证，且先删除核心载荷并验证成功后再清注册表与快捷方式
  assert.match(nsi, /Function un\.VerifyUninstallTarget/);
  const uninstallSectionIdx = nsi.indexOf('Section "Uninstall"');
  const verifyCallIdx = nsi.indexOf('Call un.VerifyUninstallTarget', uninstallSectionIdx);
  const removePayloadIdx = nsi.indexOf('Delete "$INSTDIR\\${APP_EXE}"', uninstallSectionIdx);
  const verifyRemovedIdx = nsi.indexOf('${OrIf} ${FileExists} "$INSTDIR\\resources\\core\\dist\\main.js"', removePayloadIdx);
  const removeRegIdx = nsi.indexOf('DeleteRegKey HKCU "${REG_UNINSTALL_KEY}"', uninstallSectionIdx);
  assert.ok(verifyCallIdx > uninstallSectionIdx, 'Uninstall 节必须调用 un.VerifyUninstallTarget');
  assert.ok(removePayloadIdx > verifyCallIdx, '必须在校验目标归属之后再删除核心载荷');
  assert.ok(verifyRemovedIdx > removePayloadIdx, '必须在删除后确认核心载荷未残留');
  assert.ok(removeRegIdx > verifyRemovedIdx, '必须在确认载荷清理之后再删除 HKCU 卸载登记');
  assert.match(nsi, /resources\\core\\dist\\main\.js/);

  // B05-05: 目录级跨进程互斥锁与 PID 独立暂存目录
  assert.match(nsi, /CreateMutexW/);
  assert.match(nsi, /StrCpy \$GB_STAGE_DIR "\$INSTDIR\\\.gb-upgrade-stage-\$0"/);

  // B05-06: 静默升级延后清理 .gb-upgrade-backup，拉起失败立即回滚
  assert.match(nsi, /--post-update/);
  assert.match(nsi, /staged_relaunch/);
  assert.match(nsi, /WriteSilentUpdateResult "rolled_back"/);
  assert.match(nsi, /WriteSilentUpdateResult "rollback_failed"/);

  // B05-10: 隔离冒烟参数不污染真实 HKCU 与快捷方式
  assert.match(nsi, /\/SMOKE_ISOLATED/);
  assert.match(nsi, /Software\\GravityBox-Smoke/);
  assert.deepEqual(
    buildNsisSilentInstallArgs('C:\\Temp\\gb-smoke\\inst', { isolated: true }),
    ['/S', '/SMOKE_ISOLATED', '/D=C:\\Temp\\gb-smoke\\inst'],
  );
  assert.deepEqual(
    buildNsisSilentUpgradeArgs(4242, 'C:\\Temp\\gb-smoke\\inst', { isolated: true }),
    ['/S', '/WAITPID=4242', '/SMOKE_ISOLATED', '/D=C:\\Temp\\gb-smoke\\inst'],
  );
  assert.deepEqual(
    buildNsisSilentUninstallArgs('C:\\Temp\\gb-smoke\\inst', { isolated: true }),
    ['/S', '/SMOKE_ISOLATED', '_?=C:\\Temp\\gb-smoke\\inst'],
  );

  // B05-12: 独立安装器防降级，除非显式传入 /ALLOW_DOWNGRADE
  assert.match(nsi, /\/ALLOW_DOWNGRADE/);
  assert.match(nsi, /VersionCompare/);
  assert.match(nsi, /ReadInstalledVersionFromDirOrReg/);
});

test('B05-02 & B05-06: ReleaseUpdateDownloader 在 ready 时暴露权威 expectedSha256，并在取消/失败时清空', async t => {
  const { dir: cacheDir } = await createSandbox(t, 'gb-b0502-dl-');

  const version = '1.5.0';
  const { setup } = buildWindowsInstallerAssetNames(version);
  const fakeExe = buildSyntheticPe(PE_MACHINE_AMD64, 4096);
  const expectedHash = sha256Hex(fakeExe);

  const downloader = new ReleaseUpdateDownloader({
    currentVersion: '1.4.0',
    cacheDir,
    minInstallerBytes: 512,
    fetchImpl: async () => new Response(`${expectedHash}  ${setup}\n`, { status: 200 }),
    streamDownloadImpl: async (opts) => {
      await writeFile(opts.destinationPath, fakeExe);
      return { finalUrl: opts.url, bytesWritten: fakeExe.length, sha256: expectedHash };
    },
  });

  const started = downloader.startDownload({ version, silent: false });
  assert.equal(started.ok, true);
  await downloader.waitForIdle();
  const ready = downloader.getStatus();
  assert.equal(ready.phase, 'ready');
  assert.equal(ready.expectedSha256, expectedHash);

  // 触发失败后 expectedSha256 必须清空，禁止沿用上一版预期摘要
  const failing = new ReleaseUpdateDownloader({
    currentVersion: '1.4.0',
    cacheDir,
    minInstallerBytes: 512,
    fetchImpl: async () => new Response('invalid-sidecar', { status: 200 }),
  });
  const failStart = failing.startDownload({ version: '1.6.0', silent: false });
  assert.equal(failStart.ok, true);
  await failing.waitForIdle();
  const failedStatus = failing.getStatus();
  assert.equal(failedStatus.phase, 'failed');
  assert.equal(failedStatus.expectedSha256, null);

  // Rust 源码契约：commands.rs 先从运行中后端读取 live expectedSha256，lib.rs 握手后再清理备份
  const commandsRs = await readFile(join(repoRoot, 'windows/app/src-tauri/src/commands.rs'), 'utf8');
  const libRs = await readFile(join(repoRoot, 'windows/app/src-tauri/src/lib.rs'), 'utf8');
  assert.match(commandsRs, /release_update_download_status/);
  assert.match(commandsRs, /verify_cached_installer_production/);
  assert.match(libRs, /"command"\s*:\s*"status"/);
  assert.doesNotMatch(libRs, /live_status/);
  assert.match(libRs, /commit_post_update_after_backend_ready/);
  assert.match(libRs, /mark_post_update_backend_failed/);
});

test('B05-03: macOS AppUpdateManager.stageAndVerifyDMGForMount 静态契约完整且原生回归已纳入 native 套件', async () => {
  const hasMainGuard = (await readFile(join(repoRoot, 'native/Assistant.swift'), 'utf8')).includes('#if !NATIVE_UI_TEST');
  assert.equal(hasMainGuard, true, 'native/Assistant.swift 需要保留 #if !NATIVE_UI_TEST');

  const mgrSrc = (
    await Promise.all([
      readFile(join(repoRoot, 'native/AppUpdateManager.swift'), 'utf8'),
      readFile(join(repoRoot, 'native/Updater/AppUpdateManagerOps1.swift'), 'utf8'),
      readFile(join(repoRoot, 'native/Updater/AppUpdateManagerOps2.swift'), 'utf8'),
      readFile(join(repoRoot, 'native/Updater/AppUpdateManagerOps3.swift'), 'utf8'),
    ])
  ).join('\n');
  assert.match(mgrSrc, /(?:private )?func executeInstall\(release: AppReleaseInfo, dmgFile: URL, expectedHash: String\?\)/);
  assert.match(mgrSrc, /let stagedDMG = try Self\.stageAndVerifyDMGForMount\(/);

  const nativeUpdateTest = await readFile(join(repoRoot, 'test/native-update.test.mjs'), 'utf8');
  assert.match(nativeUpdateTest, /B05-03:/);
  assert.match(nativeUpdateTest, /AppUpdateManager\.stageAndVerifyDMGForMount/);
});

test('B05-04: PE 架构校验精确识别 x64 并拒绝 arm64 / x86，构建脚本与工作流锁定 x86_64-pc-windows-msvc', async t => {
  const { dir } = await createSandbox(t, 'gb-b0504-pe-');

  const x64Exe = join(dir, 'x64.exe');
  const arm64Exe = join(dir, 'arm64.exe');
  const x86Exe = join(dir, 'x86.exe');
  const badExe = join(dir, 'bad.exe');
  await writeFile(x64Exe, buildSyntheticPe(PE_MACHINE_AMD64));
  await writeFile(arm64Exe, buildSyntheticPe(PE_MACHINE_ARM64));
  await writeFile(x86Exe, buildSyntheticPe(PE_MACHINE_I386));
  await writeFile(badExe, Buffer.from('not-a-pe'));

  assert.equal(await readPeMachine(x64Exe), PE_MACHINE_AMD64);
  assert.equal(await readPeMachine(arm64Exe), PE_MACHINE_ARM64);
  assert.equal(await readPeMachine(x86Exe), PE_MACHINE_I386);
  await assertPeX64(x64Exe, 'x64.exe');
  await assert.rejects(assertPeX64(arm64Exe, 'arm64.exe'), /0xaa64/);
  await assert.rejects(assertPeX64(x86Exe, 'x86.exe'), /0x014c/);
  await assert.rejects(assertPeX64(badExe, 'bad.exe'), /PE/);

  const armBuildInfoCheck = validateWinBuildInfo({
    version: '1.4.0',
    platform: 'win32',
    arch: 'arm64',
    verified: true,
    sourceDigest: 'a'.repeat(64),
    windowsSourceDigest: 'b'.repeat(64),
    desktopBinarySha256: '1'.repeat(64),
    winHelperSha256: '2'.repeat(64),
    nodeSha256: '3'.repeat(64),
  }, { expectedVersion: '1.4.0' });
  assert.equal(armBuildInfoCheck.ok, false);
  assert.match(armBuildInfoCheck.errors.join('\n'), /arch 不匹配/);

  const pkgWin = await readFile(join(repoRoot, 'tools/package-win.mjs'), 'utf8');
  const ciWin = await readFile(join(repoRoot, '.github/workflows/ci-windows.yml'), 'utf8');
  const pkgWinYml = await readFile(join(repoRoot, '.github/workflows/package-windows.yml'), 'utf8');
  assert.match(pkgWin, /x86_64-pc-windows-msvc/);
  assert.match(ciWin, /--target x86_64-pc-windows-msvc/);
  assert.match(pkgWinYml, /--target x86_64-pc-windows-msvc/);
});

test('B05-07: verifyDualPlatformCiSuccess 按同一 run attempt 校验所有必跑作业，拒绝 skipped；ci.yml push 强制全量', async () => {
  const commit = 'b'.repeat(40);
  const allJobsSuccess = (wfPath) => REQUIRED_RELEASE_CI_JOBS[wfPath].map(name => ({
    name,
    status: 'completed',
    conclusion: 'success',
  }));

  // workflow 总结论 success 但其中 Native Swift Compile & Tests 被跳过：必须拦截
  await assert.rejects(
    () => verifyDualPlatformCiSuccess(async path => {
      if (path.startsWith('actions/runs?')) {
        return {
          workflow_runs: [
            { id: 11, run_attempt: 1, head_sha: commit, path: '.github/workflows/ci.yml', conclusion: 'success' },
            { id: 12, run_attempt: 1, head_sha: commit, path: '.github/workflows/ci-windows.yml', conclusion: 'success' },
          ],
        };
      }
      if (path.startsWith('actions/runs/11/attempts/1/jobs')) {
        return {
          jobs: REQUIRED_RELEASE_CI_JOBS['.github/workflows/ci.yml'].map(name => ({
            name,
            status: 'completed',
            conclusion: name === 'Native Swift Compile & Tests' ? 'skipped' : 'success',
          })),
        };
      }
      if (path.startsWith('actions/runs/12/attempts/1/jobs')) {
        return { jobs: allJobsSuccess('.github/workflows/ci-windows.yml') };
      }
      throw new Error(`unexpected api path ${path}`);
    }, commit),
    /Native Swift Compile & Tests:skipped/,
  );

  // 全部必跑作业在同一 attempt 实际 completed + success：通过
  const ok = await verifyDualPlatformCiSuccess(async path => {
    if (path.startsWith('actions/runs?')) {
      return {
        workflow_runs: [
          { id: 21, run_attempt: 2, head_sha: commit, path: '.github/workflows/ci.yml', conclusion: 'success' },
          { id: 22, run_attempt: 1, head_sha: commit, path: '.github/workflows/ci-windows.yml', conclusion: 'success' },
        ],
      };
    }
    if (path.startsWith('actions/runs/21/attempts/2/jobs')) {
      return { jobs: allJobsSuccess('.github/workflows/ci.yml') };
    }
    if (path.startsWith('actions/runs/22/attempts/1/jobs')) {
      return { jobs: allJobsSuccess('.github/workflows/ci-windows.yml') };
    }
    throw new Error(`unexpected api path ${path}`);
  }, commit);
  assert.equal(ok.commit, commit);

  const ciYml = await readFile(join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
  const changeScopeSrc = await readFile(join(repoRoot, 'tools/gate/scope.mjs'), 'utf8');
  assert.match(ciYml, /node tools\/gate\/scope\.mjs --ci/);
  assert.match(changeScopeSrc, /eventName === 'workflow_dispatch' \|\| eventName === 'push'/);
});

test('B05-08 & B05-09: 强制绑定人工验收 Windows 安装器哈希与冒烟-清单-附件全链证据', async t => {
  const dmgHash = 'a'.repeat(64);
  assert.throws(
    () => requireAcceptance('true', dmgHash, '', { requireWindowsInstaller: true }),
    /Windows 安装器/,
  );
  assert.throws(
    () => requireAcceptance('true', dmgHash, 'bad-hex', { requireWindowsInstaller: true }),
    /Windows 安装器/,
  );
  assert.equal(
    requireAcceptance('true', dmgHash, 'C'.repeat(64), { requireWindowsInstaller: true }),
    dmgHash,
  );

  const publishYml = await readFile(join(repoRoot, '.github/workflows/publish-release.yml'), 'utf8');
  assert.match(publishYml, /win_installer_sha256:[\s\S]*?required:\s*true/);
  assert.match(publishYml, /EXPECTED_WIN_INSTALLER_SHA256/);

  // 临时 Git 工作区测试 generateWindowsReleaseManifest 与 verifyAcceptedFiles 全链绑定
  const { dir: repo } = await createSandbox(t, 'gb-b0509-manifest-');
  const { dir: distDir } = await createSandbox(t, 'gb-b0509-dist-');

  const version = '1.4.0';
  for (const dirName of ['src', 'runtime', 'native', 'tools', 'test', 'dict', 'ui-strings', 'assets', 'licenses', 'windows/app/src']) {
    await mkdir(join(repo, dirName), { recursive: true });
  }
  await mkdir(join(repo, '成品'), { recursive: true });
  await mkdir(join(repo, '.cache', 'gate', 'reports', version), { recursive: true });
  await writeFile(join(repo, 'package.json'), JSON.stringify({ name: 'gravitybox', version }, null, 2));
  await writeFile(join(repo, 'package-lock.json'), JSON.stringify({ name: 'gravitybox', version, lockfileVersion: 3, packages: { '': { version } } }, null, 2));
  await writeFile(join(repo, 'tsconfig.json'), '{}\n');
  await writeFile(join(repo, 'THIRD_PARTY_NOTICES.md'), '# Notices\n');
  await writeFile(join(repo, 'LICENSE'), 'MIT\n');
  await writeFile(join(repo, 'src/main.ts'), 'export const ok = true;\n');
  await writeFile(join(repo, 'windows/app/src/App.tsx'), 'export const App = () => null;\n');

  await execFileAsync('git', ['init'], { cwd: repo });
  await execFileAsync('git', ['config', 'user.email', 'ci@example.invalid'], { cwd: repo });
  await execFileAsync('git', ['config', 'user.name', 'CI Test'], { cwd: repo });
  await execFileAsync('git', ['add', '.'], { cwd: repo });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repo });
  const commit = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' })).stdout.trim();

  const [zipName, , setupName, , winManifestName] = optionalReleaseAssetNames(version);
  await writeFile(join(repo, '成品', zipName), 'zip-content');
  const zipHash = (await writeSha256Sidecar(join(repo, '成品', zipName))).hash;
  await writeFile(join(repo, '成品', setupName), 'setup-content');
  const setupHash = (await writeSha256Sidecar(join(repo, '成品', setupName))).hash;

  // 缺少 win-package-smoke.json 时不得声明安装器冒烟通过
  await assert.rejects(
    generateWindowsReleaseManifest({ root: repo, includeInstaller: true, requireInstallerSmoke: true }),
    /缺少 Windows 实运行冒烟报告/,
  );

  const macDigest = await sourceDigest(repo);
  const winDigest = await windowsSourceDigest(repo);
  const smokeReportPath = join(repo, '.cache', 'gate', 'reports', version, 'win-package-smoke.json');
  await writeFile(smokeReportPath, JSON.stringify({
    ok: true,
    version,
    commit,
    arch: 'x64',
    sourceDigest: macDigest,
    windowsSourceDigest: winDigest,
    peArchVerified: true,
    zipSmokePassed: true,
    installerSmokePassed: true,
    zipSha256: zipHash,
    installerSha256: setupHash,
  }, null, 2));

  const generated = await generateWindowsReleaseManifest({
    root: repo,
    includeInstaller: true,
    requireInstallerSmoke: true,
  });
  assert.equal(generated.sourceDigest, macDigest);
  assert.equal(generated.windowsDigest, winDigest);
  assert.equal(generated.arch, 'x64');
  assert.equal(generated.smokeTest.executed, true);
  assert.equal(generated.smokeTest.installerSha256, setupHash);

  // 用真实生成的 Windows 清单 + 合成 DMG 进入 verifyAcceptedFiles 验证
  const tag = `v${version}`;
  const context = { tag, version, commit };
  const [dmgName, , macManifestName] = releaseAssetNames(version);
  await writeFile(join(distDir, dmgName), 'dmg-content');
  const realDmgHash = (await writeSha256Sidecar(join(distDir, dmgName))).hash;
  await writeFile(join(distDir, macManifestName), JSON.stringify({
    schema: 1, tag, version, commit, sourceDigest: macDigest,
    dmg: { name: dmgName, sha256: realDmgHash },
  }));
  await writeFile(join(distDir, zipName), 'zip-content');
  await writeSha256Sidecar(join(distDir, zipName));
  await writeFile(join(distDir, setupName), 'setup-content');
  await writeSha256Sidecar(join(distDir, setupName));
  await writeFile(join(distDir, winManifestName), JSON.stringify(generated, null, 2));

  // 正常双端绑定 + 人工 Windows 安装器哈希通过
  assert.equal(
    await verifyAcceptedFiles(distDir, context, realDmgHash, {
      expectedSourceDigests: { sourceDigest: macDigest, windowsDigest: winDigest },
      requireWindowsSmoke: true,
      requireWinInstallerHash: true,
      expectedWinInstallerHash: setupHash,
    }),
    realDmgHash,
  );

  // 缺少或错配人工验收 Windows 安装器哈希时拒绝
  await assert.rejects(
    verifyAcceptedFiles(distDir, context, realDmgHash, {
      expectedSourceDigests: { sourceDigest: macDigest, windowsDigest: winDigest },
      requireWindowsSmoke: true,
      requireWinInstallerHash: true,
      expectedWinInstallerHash: '',
    }),
    /Windows 安装器 SHA-256/,
  );

  // publishAcceptedDraft 开启 requireWinInstallerHash 时同样强制要求提供匹配的人工验收 Windows 安装器哈希
  const draftAssets = await Promise.all(
    [...releaseAssetNames(version), ...optionalReleaseAssetNames(version)].map(async (name, idx) => ({
      id: 300 + idx,
      name,
      state: 'uploaded',
      size: (await readFile(join(distDir, name))).length,
      digest: `sha256:${await fileSha256(join(distDir, name))}`,
    })),
  );
  const mockDraft = { id: 88, tag_name: tag, draft: true, prerelease: false, assets: draftAssets };
  await assert.rejects(
    publishAcceptedDraft({
      api: async path => (path.startsWith('releases?') ? [mockDraft] : mockDraft),
      directory: distDir,
      context,
      expectedHash: realDmgHash,
      expectedSourceDigests: { sourceDigest: macDigest, windowsDigest: winDigest },
      requireWindowsSmoke: true,
      requireWinInstallerHash: true,
      expectedWinInstallerHash: '',
    }),
    /Windows 安装器 SHA-256/,
  );

  // 自相矛盾清单（executed: false, installerSmokePassed: true）即使未开 requireWindowsSmoke 也拒绝
  const badContradict = structuredClone(generated);
  badContradict.smokeTest.executed = false;
  await writeFile(join(distDir, winManifestName), JSON.stringify(badContradict, null, 2));
  await assert.rejects(
    verifyAcceptedFiles(distDir, context, realDmgHash, {
      expectedSourceDigests: { sourceDigest: macDigest, windowsDigest: winDigest },
      requireWindowsSmoke: true,
      requireWinInstallerHash: true,
      expectedWinInstallerHash: setupHash,
    }),
    /自相矛盾/,
  );

  // smokeTest.installerSha256 与实际附件不匹配时拒绝
  const badBoundHash = structuredClone(generated);
  badBoundHash.smokeTest.installerSha256 = '0'.repeat(64);
  await writeFile(join(distDir, winManifestName), JSON.stringify(badBoundHash, null, 2));
  await assert.rejects(
    verifyAcceptedFiles(distDir, context, realDmgHash, {
      expectedSourceDigests: { sourceDigest: macDigest, windowsDigest: winDigest },
      requireWindowsSmoke: true,
      requireWinInstallerHash: true,
      expectedWinInstallerHash: setupHash,
    }),
    /smokeTest\.installerSha256/,
  );
});

test('B05-11: gate release-stamp 先完成 strict 发布一致性检查，失败时不刷新 .cache/gate/verified-release.json', async () => {
  const stampSrc = await readFile(join(repoRoot, 'tools/gate/release-stamp.mjs'), 'utf8');
  const strictCheckIdx = stampSrc.indexOf('const release = await checkReleaseConsistency({ root, digest, strict');
  const strictThrowIdx = stampSrc.indexOf('if (strict && release.warnings.length)');
  const writeTmpIdx = stampSrc.indexOf('await writeFile(tempVerifiedPath');
  const renameIdx = stampSrc.indexOf('await rename(tempVerifiedPath, verifiedPath)');
  assert.ok(strictCheckIdx > 0 && strictThrowIdx > strictCheckIdx);
  assert.ok(writeTmpIdx > strictThrowIdx, '必须在 strict 告警抛错之后再写出 verified-release 临时文件');
  assert.ok(renameIdx > writeTmpIdx, '必须在校验全数通过后再原子替换 .cache/gate/verified-release.json');
  assert.equal(existsSync(join(repoRoot, 'tools/gate.mjs')), true);
});

test('01/08/09 contracts: Node proxy Keychain authRef loader, NSIS post-lock re-verify, and strict backendRequest ok===true', async (t) => {
  const { dir } = await createSandbox(t, 'gb-01-proxy-');

  // 01: Node startup loader assembles manualUrl from clean endpoint + Keychain ref without writing secrets to config.json.
  const cfgPath = join(dir, 'config.json');
  await writeFile(
    cfgPath,
    JSON.stringify({
      antigravityProxyMode: 'manual',
      antigravityProxyManualUrl: 'http://127.0.0.1:7890',
      antigravityProxyAuthRef: 'manual-proxy-test-ref',
    }),
    'utf8',
  );
  const loaded = loadProxyConfigFromStateDir(dir, {
    readKeychainAuth: (ref) => (ref === 'manual-proxy-test-ref' ? 'proxyuser:proxypass' : null),
  });
  assert.equal(loaded.mode, 'manual');
  assert.equal(loaded.manualUrl, 'http://proxyuser:proxypass@127.0.0.1:7890');
  const diskCfg = await readFile(cfgPath, 'utf8');
  assert.equal(diskCfg.includes('proxypass'), false);

  // 08: NSIS Uninstall section re-verifies target ownership AFTER acquiring install dir lock.
  const nsi = await readFile(join(repoRoot, 'tools', 'gravitybox-win.nsi'), 'utf8');
  const uninstallSection = nsi.slice(nsi.indexOf('Section "Uninstall"'));
  const lockIdx = uninstallSection.indexOf('Call un.AcquireInstallDirLock');
  const postLockVerifyIdx = uninstallSection.indexOf('Call un.VerifyUninstallTarget', lockIdx);
  const firstDeleteIdx = uninstallSection.indexOf('RMDir /r "$INSTDIR\\resources"');
  assert.ok(lockIdx > 0 && postLockVerifyIdx > lockIdx && postLockVerifyIdx < firstDeleteIdx, 'NSIS must re-verify target after lock and before deletion');

  // 09: Windows backendRequest strictly requires ok === true (rejects malformed/missing ok).
  const tauriTs = await readFile(join(repoRoot, 'windows', 'app', 'src', 'lib', 'tauri.ts'), 'utf8');
  const backendResponseTs = await readFile(
    join(repoRoot, 'windows', 'app', 'src', 'lib', 'backend-response.ts'),
    'utf8',
  );
  assert.match(tauriTs, /export\s*\{[^}]*\bBackendRequestError\b[^}]*\}/);
  assert.match(tauriTs, /return unwrapBackendResponse<T>\(res\)/);
  assert.match(backendResponseTs, /if \(!res \|\| typeof res !== 'object' \|\| Array\.isArray\(res\)\)/);
  assert.match(backendResponseTs, /if \(rec\.ok !== true\)/);
});

test('TR2: release-integrity & release-scope fail-closed branches (sidecar, manual evidence, summary, consistency, PE headers, scope)', async (t) => {
  const { dir } = await createSandbox(t, 'gb-tr2-release-');

  // 1) formatSha256Sidecar / parseSha256Sidecar / verifySha256Sidecar
  const validHash = 'a'.repeat(64);
  assert.equal(formatSha256Sidecar(validHash, 'GravityBox.dmg'), `${validHash}  GravityBox.dmg\n`);
  assert.throws(() => formatSha256Sidecar('not-a-hash', 'a.dmg'), /64 位小写十六进制/);
  assert.throws(() => formatSha256Sidecar(validHash, 'sub/a.dmg'), /不含路径/);
  assert.throws(() => formatSha256Sidecar(validHash, ''), /不含路径/);

  assert.deepEqual(parseSha256Sidecar(`${validHash.toUpperCase()} *GravityBox.dmg\n`, 'GravityBox.dmg'), {
    hash: validHash,
    fileName: 'GravityBox.dmg',
  });
  assert.throws(() => parseSha256Sidecar(''), /应只有一行/);
  assert.throws(() => parseSha256Sidecar(`${validHash}  a.dmg\n${validHash}  b.dmg\n`), /应只有一行/);
  assert.throws(() => parseSha256Sidecar('malformed-line'), /格式无效/);
  assert.throws(() => parseSha256Sidecar(`${validHash}  other.dmg`, 'expected.dmg'), /文件名不符/);

  const dmgPath = join(dir, 'sample.dmg');
  await writeFile(dmgPath, 'release-artifact-bytes', 'utf8');
  const sidecarRes = await writeSha256Sidecar(dmgPath);
  const verifiedRes = await verifySha256Sidecar(dmgPath, { sidecarPath: sidecarRes.sidecarPath });
  assert.equal(verifiedRes.ok, true);
  assert.equal(verifiedRes.hash, sidecarRes.hash);

  // Tampered file fails verifySha256Sidecar
  await writeFile(dmgPath, 'tampered-artifact-bytes', 'utf8');
  await assert.rejects(verifySha256Sidecar(dmgPath, { sidecarPath: sidecarRes.sidecarPath }), /sha256 校验失败/);

  // 2) evaluateManualAcceptanceEvidence fail-closed branches
  assert.deepEqual(evaluateManualAcceptanceEvidence(null), {
    hasEvidence: false,
    failed: false,
    validSlots: [],
    failedReasons: [],
  });
  const badSlotType = evaluateManualAcceptanceEvidence({ liveAcceptance: 'yes' });
  assert.equal(badSlotType.failed, true);
  assert.ok(badSlotType.failedReasons.some((r) => r.includes('必须为非空对象')));

  for (const badStatus of ['failed', 'fail', 'rejected', 'error']) {
    const res = evaluateManualAcceptanceEvidence({ preservation: { status: badStatus } });
    assert.equal(res.failed, true, `status=${badStatus} must fail`);
    assert.ok(res.failedReasons.some((r) => r.includes(badStatus)));
  }
  const emptyAndNotesOnly = evaluateManualAcceptanceEvidence({
    liveAcceptance: {},
    preservation: { notes: 'only notes' },
    rollback: { count: 2, list: [1], meta: { ok: true } },
  });
  assert.equal(emptyAndNotesOnly.failed, false);
  assert.equal(emptyAndNotesOnly.hasEvidence, true);
  assert.deepEqual(emptyAndNotesOnly.validSlots, ['rollback']);

  // 3) validateAcceptanceSummary fail-closed branches
  const digestA = '1'.repeat(64);
  const digestB = '2'.repeat(64);
  const dmgHashA = '3'.repeat(64);
  const dmgHashB = '4'.repeat(64);

  const badBuildInfo = validateAcceptanceSummary(
    {
      version: '1.4.3',
      dmgSHA256: dmgHashA,
      buildInfo: { installed: 'bad-slot', staging: { version: '1.4.0', sourceDigest: digestB, revision: 'deadbeef' } },
      validationScope: 'targeted',
      targetAppVersions: ['2.42.0'],
      historicalUnverified: ['2.40.0'],
      liveAcceptance: { passed: true },
      manualAcceptanceStatus: 'pending',
      manualAcceptanceDmgSHA256: 'short',
    },
    {
      version: '1.4.3',
      currentDigest: digestA,
      dmgHash: dmgHashA,
      verified: {
        validationScope: 'targeted',
        targetAppVersions: ['2.41.1'],
        historicalUnverified: ['2.39.0'],
      },
    },
  );
  const codes = new Set(badBuildInfo.map((w) => w.code));
  assert.ok(codes.has('SUMMARY_BUILD_INFO_INVALID'));
  assert.ok(codes.has('SUMMARY_BUILD_INFO_MISMATCH'));
  assert.ok(codes.has('SUMMARY_SCOPE_MISMATCH'));
  assert.ok(codes.has('SUMMARY_MANUAL_ACCEPTANCE_UNBOUND'));

  const invalidVerifiedScope = validateAcceptanceSummary(
    {
      version: '1.4.3',
      dmgSHA256: dmgHashA,
      buildInfo: {},
      validationScope: 'full',
      liveAcceptance: { passed: true },
      manualAcceptanceStatus: 'pending',
      manualAcceptanceDmgSHA256: dmgHashA,
    },
    {
      version: '1.4.3',
      currentDigest: digestA,
      dmgHash: dmgHashA,
      verified: { validationScope: 'unknown-mode' },
    },
  );
  const codes2 = new Set(invalidVerifiedScope.map((w) => w.code));
  assert.ok(codes2.has('SUMMARY_BUILD_INFO_MISSING'));
  assert.ok(codes2.has('SUMMARY_SCOPE_MISMATCH'));
  assert.ok(codes2.has('SUMMARY_MANUAL_ACCEPTANCE_PENDING'));

  const staleManualDmg = validateAcceptanceSummary(
    {
      version: '1.4.3',
      dmgSHA256: dmgHashA,
      buildInfo: { installed: { version: '1.4.3', sourceDigest: digestA, revision: digestA.slice(0, 8) } },
      validationScope: 'full',
      liveAcceptance: { passed: true },
      manualAcceptanceStatus: 'verified',
      manualAcceptanceDmgSHA256: dmgHashB,
    },
    { version: '1.4.3', currentDigest: digestA, dmgHash: dmgHashA, verified: { validationScope: 'full' } },
  );
  assert.ok(staleManualDmg.some((w) => w.code === 'SUMMARY_MANUAL_ACCEPTANCE_STALE'));

  // 4) checkReleaseConsistency + renderReleaseConsistency on malformed verified-release.json
  const fakeRoot = join(dir, 'repo');
  await mkdir(join(fakeRoot, '.cache', 'gate'), { recursive: true });
  await writeFile(join(fakeRoot, 'package.json'), JSON.stringify({ version: '1.4.3' }), 'utf8');
  await writeFile(join(fakeRoot, '.cache', 'gate', 'verified-release.json'), JSON.stringify(['not-object']), 'utf8');
  const consInvalid = await checkReleaseConsistency({
    root: fakeRoot,
    digest: digestA,
    strict: true,
    installedApp: join(dir, 'missing-app'),
    stagingApp: join(dir, 'missing-stage'),
  });
  assert.equal(consInvalid.ok, false);
  assert.ok(consInvalid.warnings.some((w) => w.code === 'VERIFIED_INVALID'));
  assert.ok(renderReleaseConsistency(consInvalid).some((l) => l.includes('--strict')));

  await writeFile(
    join(fakeRoot, '.cache', 'gate', 'verified-release.json'),
    JSON.stringify({ version: '1.4.2', digest: digestB }),
    'utf8',
  );
  const consMismatch = await checkReleaseConsistency({
    root: fakeRoot,
    digest: digestA,
    strict: false,
    installedApp: join(dir, 'missing-app'),
    stagingApp: join(dir, 'missing-stage'),
  });
  assert.equal(consMismatch.ok, true);
  assert.ok(consMismatch.warnings.some((w) => w.code === 'VERIFIED_VERSION_MISMATCH'));
  assert.ok(consMismatch.warnings.some((w) => w.code === 'VERIFIED_STALE'));
  assert.ok(renderReleaseConsistency(consMismatch).some((l) => l.includes('开发阶段不阻断')));

  await writeFile(
    join(fakeRoot, '.cache', 'gate', 'verified-release.json'),
    JSON.stringify({ version: '', digest: 'bad' }),
    'utf8',
  );
  const consMissingFields = await checkReleaseConsistency({
    root: fakeRoot,
    digest: digestA,
    strict: false,
    installedApp: join(dir, 'missing-app'),
    stagingApp: join(dir, 'missing-stage'),
  });
  assert.ok(consMissingFields.warnings.some((w) => w.code === 'VERIFIED_VERSION_MISSING'));
  assert.ok(consMissingFields.warnings.some((w) => w.code === 'VERIFIED_DIGEST_MISSING'));

  // 5) readPeMachine / assertPeX64 malformed PE headers & unknown machine formatting
  const noMz = Buffer.alloc(160, 0);
  const noMzPath = join(dir, 'no-mz.exe');
  await writeFile(noMzPath, noMz);
  await assert.rejects(readPeMachine(noMzPath), /DOS MZ/);

  const badOff = Buffer.alloc(160, 0);
  badOff[0] = 0x4d;
  badOff[1] = 0x5a;
  badOff.writeUInt32LE(32, 60); // < 64
  const badOffPath = join(dir, 'bad-offset.exe');
  await writeFile(badOffPath, badOff);
  await assert.rejects(readPeMachine(badOffPath), /无效的 PE 头偏移/);

  const badSig = Buffer.alloc(160, 0);
  badSig[0] = 0x4d;
  badSig[1] = 0x5a;
  badSig.writeUInt32LE(80, 60);
  badSig.write('NOPE', 80, 'ascii');
  const badSigPath = join(dir, 'bad-sig.exe');
  await writeFile(badSigPath, badSig);
  await assert.rejects(readPeMachine(badSigPath), /PE\\0\\0/);

  const unknownMach = Buffer.alloc(160, 0);
  unknownMach[0] = 0x4d;
  unknownMach[1] = 0x5a;
  unknownMach.writeUInt32LE(80, 60);
  unknownMach[80] = 0x50;
  unknownMach[81] = 0x45;
  unknownMach.writeUInt16LE(0x1234, 84);
  const unknownMachPath = join(dir, 'unknown-mach.exe');
  await writeFile(unknownMachPath, unknownMach);
  assert.equal(await readPeMachine(unknownMachPath), 0x1234);
  await assert.rejects(assertPeX64(unknownMachPath, 'unknown.exe'), /0x1234/);

  // 6) normalizeRecordedValidationScope fail-closed branches
  assert.equal(normalizeRecordedValidationScope(null).valid, false);
  assert.equal(normalizeRecordedValidationScope([]).valid, false);
  assert.equal(normalizeRecordedValidationScope({ validationScope: { mode: 'bogus' } }).valid, false);
  assert.equal(normalizeRecordedValidationScope({ validationScopeMode: 'full' }).valid, true);
  assert.equal(normalizeRecordedValidationScope({ validationScopeMode: 'bogus' }).valid, false);
  assert.equal(normalizeRecordedValidationScope({ validationScope: 123 }).valid, false);
  assert.equal(
    normalizeRecordedValidationScope({ validationScope: 'targeted', targetAppVersions: ['not-semver'] }).valid,
    false,
  );
  assert.equal(
    normalizeRecordedValidationScope({ validationScope: 'targeted', targetAppVersions: ['2.42.0'], historicalUnverified: 'bad' }).valid,
    false,
  );
  assert.equal(
    normalizeRecordedValidationScope({ validationScope: 'targeted', targetAppVersions: [] }).valid,
    false,
  );
  assert.equal(
    normalizeRecordedValidationScope({ validationScope: 'full', historicalUnverified: ['2.40.0'] }).valid,
    false,
  );
});

test('F03: strict release consistency and evaluateManualAcceptanceEvidence reject contradictory or non-passing manual records', async (t) => {
  const { dir } = await createSandbox(t, 'gb-f03-manual-');

  const v = '1.4.4';
  const digest = 'b'.repeat(64);
  const dmgSha = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  const dmgName = releaseDmgName(v);
  const buildInfo = { version: v, sourceDigest: digest, revision: digest.slice(0, 8) };

  const writeJson = async (rel, body) => {
    const abs = join(dir, rel);
    await mkdir(join(abs, '..'), { recursive: true });
    await writeFile(abs, JSON.stringify(body, null, 2), 'utf8');
  };

  await writeJson('package.json', { version: v });
  await writeJson('.cache/gate/verified-release.json', {
    version: v,
    digest,
    stage: 'build_verified',
    manualAcceptanceVerified: false,
    validationScopeMode: 'full',
    validationScope: { mode: 'full', targetAppVersions: ['2.42.0'], historicalUnverified: [] },
  });
  await writeJson('old/Contents/Resources/build-info.json', buildInfo);
  await writeJson('staged/Contents/Resources/build-info.json', buildInfo);
  await mkdir(join(dir, '成品'), { recursive: true });
  await writeFile(join(dir, '成品', dmgName), 'abc', 'utf8');
  await writeFile(join(dir, '成品', `${dmgName}.sha256`), `${dmgSha}  ${dmgName}\n`, 'utf8');

  const deepObj = {};
  let cur = deepObj;
  for (let i = 0; i < 18; i += 1) {
    cur.nested = {};
    cur = cur.nested;
  }
  cur.passed = true;

  const negativeEvidence = [
    [{ passed: false }, 'liveAcceptance.passed=false'],
    [{ status: 'failed' }, 'liveAcceptance.status=failed'],
    [{ status: 'pending' }, 'liveAcceptance.status=pending'],
    [{ status: 'skipped' }, 'liveAcceptance.status=skipped'],
    [{ status: 'custom_unknown' }, 'liveAcceptance.status=custom_unknown'],
    [{ verified: false }, 'liveAcceptance.verified=false'],
    [{ accepted: false }, 'liveAcceptance.accepted=false'],
    [{ success: false }, 'liveAcceptance.success=false'],
    [{ result: 'skipped' }, 'liveAcceptance.result=skipped'],
    [{ outcome: 'unverified' }, 'liveAcceptance.outcome=unverified'],
    [{ result: { passed: false } }, 'liveAcceptance.result.passed=false'],
    [{ status: 'passed', steps: [{ result: { ok: false } }] }, 'liveAcceptance.steps[0].result.ok=false'],
    [{ passed: 'false' }, 'liveAcceptance.passed'],
    [{ passed: 'true' }, 'liveAcceptance.passed'],
    [{ failed: true }, 'liveAcceptance.failed=true'],
    [{ aborted: true }, 'liveAcceptance.aborted=true'],
    [{ steps: [{ status: 'aborted' }] }, 'liveAcceptance.steps[0].status=aborted'],
    [{ steps: [{ status: 'mystery' }] }, 'liveAcceptance.steps[0].status=mystery'],
    [{ steps: [] }, 'liveAcceptance.steps'],
    [{ error: 'upgrade crashed' }, 'liveAcceptance.error'],
    [{ result: {} }, 'liveAcceptance.result'],
    [{ steps: [{ name: 'install' }] }, 'liveAcceptance.steps[0]'],
    [{ steps: [{ name: 'install', completed: true }] }, 'liveAcceptance.steps[0]'],
    [{ steps: [{ name: 'install', completed: true, exitCode: 1 }] }, 'liveAcceptance.steps[0].exitCode=1'],
    [{ steps: [{ passed: true, exitCode: 1 }] }, 'liveAcceptance.steps[0].exitCode=1'],
    [{ result: { passed: true, exitCode: 1 } }, 'liveAcceptance.result.exitCode=1'],
    [{ status: 'passed', code: 1 }, 'liveAcceptance.code=1'],
    [{ checks: [{ notes: 'pending' }] }, 'liveAcceptance.checks[0]'],
    [{ status: { value: 'failed' } }, 'liveAcceptance.status.value=failed'],
    [{ result: { code: 1, message: 'failed' } }, 'liveAcceptance.result.code=1'],
    [{ result: { detail: 'opaque-only' } }, 'liveAcceptance.result'],
    [deepObj, '嵌套深度超过上限'],
    [{ steps: [{ name: 'install', passed: true }, { name: 'switch', passed: false }] }, 'liveAcceptance.steps[1].passed=false'],
    [{ steps: [{ name: 'rollback', status: 'pending' }] }, 'liveAcceptance.steps[0].status=pending'],
  ];

  for (const [liveAcceptance, expectedPathFragment] of negativeEvidence) {
    await writeJson('文档/当前版本验收摘要.json', {
      at: '2026-12-20T12:00:00.000+08:00',
      acceptanceStage: 'final_manual_verified',
      version: v,
      revision: digest.slice(0, 8),
      sourceDigest: digest,
      dmgSHA256: dmgSha,
      validationScope: { mode: 'full', targetAppVersions: ['2.42.0'], historicalUnverified: [] },
      buildInfo: { installed: buildInfo, staging: buildInfo },
      liveAcceptance,
      manualAcceptanceDmgSHA256: dmgSha,
      manualAcceptanceStatus: 'verified',
    });
    const res = await checkReleaseConsistency({
      root: dir,
      digest,
      strict: true,
      installedApp: join(dir, 'old'),
      stagingApp: join(dir, 'staged'),
    });
    assert.equal(res.ok, false, `contradictory evidence must fail strict gate: ${JSON.stringify(liveAcceptance)}`);
    const failWarning = res.warnings.find((w) => w.code === 'SUMMARY_MANUAL_ACCEPTANCE_FAILED');
    assert.ok(
      failWarning,
      `expected SUMMARY_MANUAL_ACCEPTANCE_FAILED for ${JSON.stringify(liveAcceptance)}, got ${res.warnings.map((w) => w.code).join(',')}`,
    );
    assert.ok(
      failWarning.message.includes(expectedPathFragment),
      `expected failure message to mention "${expectedPathFragment}", got: ${failWarning.message}`,
    );
  }

  // Summary generator & stamp finalizer must share the same rejection semantics for missing-conclusion steps
  {
    const { buildSummary } = await import('../tools/update-acceptance.mjs');
    const summaryWithIncompleteStep = buildSummary(
      {
        dmgSHA256: dmgSha,
        manualAcceptanceDmgSHA256: dmgSha,
        manualAcceptanceStatus: 'verified',
        liveAcceptance: { steps: [{ name: 'install' }] },
      },
      {
        at: '2026-12-20T12:00:00.000+08:00',
        version: v,
        verifiedAt: null,
        digest,
        dmg: join(dir, '成品', dmgName),
        dmgSHA256: dmgSha,
        installed: join(dir, 'old'),
        installedFilesVerified: 1,
        validationScope: { mode: 'full', targetAppVersions: ['2.42.0'], historicalUnverified: [] },
        automated: {},
        signatures: {},
        buildInfo: { installed: buildInfo, staging: buildInfo },
      },
    );
    assert.equal(summaryWithIncompleteStep.manualAcceptanceStatus, 'failed');
    assert.equal(summaryWithIncompleteStep.acceptanceStage, 'manual_failed');
  }

  // Negative-only or opaque non-proof blocks must NOT count as valid manual evidence
  for (const nonProof of [{ failed: false }, { foo: 'bar' }, { notes: 'looks ok' }]) {
    await writeJson('文档/当前版本验收摘要.json', {
      at: '2026-12-20T12:00:00.000+08:00',
      acceptanceStage: 'final_manual_verified',
      version: v,
      revision: digest.slice(0, 8),
      sourceDigest: digest,
      dmgSHA256: dmgSha,
      validationScope: { mode: 'full', targetAppVersions: ['2.42.0'], historicalUnverified: [] },
      buildInfo: { installed: buildInfo, staging: buildInfo },
      liveAcceptance: nonProof,
      manualAcceptanceDmgSHA256: dmgSha,
      manualAcceptanceStatus: 'verified',
    });
    const nonProofRes = await checkReleaseConsistency({
      root: dir,
      digest,
      strict: true,
      installedApp: join(dir, 'old'),
      stagingApp: join(dir, 'staged'),
    });
    assert.equal(nonProofRes.ok, false, `non-proof block must not pass: ${JSON.stringify(nonProof)}`);
    assert.ok(nonProofRes.warnings.some((w) => w.code === 'SUMMARY_MANUAL_ACCEPTANCE_MISSING'));
  }

  // Positive controls: legacy explicit format + structured nested passing steps must succeed
  for (const liveAcceptance of [
    { verifiedBy: 'human', screenshots: ['ok.png'] },
    { passed: true, status: 'verified', steps: [{ name: 'upgrade', passed: true, status: 'passed', result: { ok: true } }] },
  ]) {
    await writeJson('文档/当前版本验收摘要.json', {
      at: '2026-12-20T12:00:00.000+08:00',
      acceptanceStage: 'final_manual_verified',
      version: v,
      revision: digest.slice(0, 8),
      sourceDigest: digest,
      dmgSHA256: dmgSha,
      validationScope: { mode: 'full', targetAppVersions: ['2.42.0'], historicalUnverified: [] },
      buildInfo: { installed: buildInfo, staging: buildInfo },
      liveAcceptance,
      manualAcceptanceDmgSHA256: dmgSha,
      manualAcceptanceStatus: 'verified',
    });
    const okRes = await checkReleaseConsistency({
      root: dir,
      digest,
      strict: true,
      installedApp: join(dir, 'old'),
      stagingApp: join(dir, 'staged'),
    });
    assert.equal(okRes.ok, true, `valid evidence must pass: ${JSON.stringify(liveAcceptance)}`);
    assert.deepEqual(okRes.warnings, []);
  }
});
