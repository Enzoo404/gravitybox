import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  fileSha256,
  sourceDigest,
  verifySha256Sidecar,
  windowsSourceDigest,
} from '../../tools/release-integrity.mjs';

export async function generateWindowsReleaseManifest({
  root = fileURLToPath(new URL('../../', import.meta.url)),
  includeInstaller = false,
  requireSmoke = false,
  requireInstallerSmoke = false,
  smokeReportPath = null,
} = {}) {
  const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const commit = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  if (!/^[0-9a-f]{40}$/.test(commit) || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error('Windows release metadata requires a full checkout SHA and a valid version');
  }

  const output = join(root, '成品');
  async function asset(name) {
    const { hash } = await verifySha256Sidecar(join(output, name));
    return { name, sha256: hash };
  }

  const assets = { zip: await asset(`GravityBox-${version}-win-x64.zip`) };
  if (includeInstaller) {
    assets.installer = await asset(`GravityBox-${version}-win-x64-setup.exe`);
  }

  const coreDigest = await sourceDigest(root);
  const winDigest = await windowsSourceDigest(root);

  const resolvedSmokePath = smokeReportPath
    ? resolve(smokeReportPath)
    : join(root, '.cache', 'gate', 'reports', version, 'win-package-smoke.json');

  let smokeTest = {
    executed: false,
    zipSmokePassed: false,
    installerSmokePassed: false,
    peArchVerified: false,
  };

  if (requireSmoke || requireInstallerSmoke) {
    if (!existsSync(resolvedSmokePath)) {
      throw new Error(`缺少 Windows 实运行冒烟报告，禁止宣称冒烟通过：${resolvedSmokePath}`);
    }
    const reportRaw = await readFile(resolvedSmokePath, 'utf8');
    const report = JSON.parse(reportRaw);
    if (report?.ok !== true) {
      throw new Error('Windows 冒烟报告 ok !== true，禁止生成通过清单');
    }
    if (report.version !== version) {
      throw new Error(`Windows 冒烟报告版本不匹配：期望 ${version}，实际 ${String(report.version)}`);
    }
    if (report.commit && report.commit !== commit) {
      throw new Error(`Windows 冒烟报告提交不匹配：期望 ${commit.slice(0, 12)}，实际 ${String(report.commit).slice(0, 12)}`);
    }
    if (report.sourceDigest !== coreDigest || report.windowsSourceDigest !== winDigest) {
      throw new Error('Windows 冒烟报告源码指纹与当前工作区不一致，禁止生成通过清单');
    }
    if (report.peArchVerified !== true || report.arch !== 'x64') {
      throw new Error('Windows 冒烟报告未确认 x64 PE 架构校验通过');
    }
    if (report.zipSha256 !== assets.zip.sha256 || report.zipSmokePassed !== true) {
      throw new Error('Windows 冒烟报告 ZIP SHA-256 或校验结果与当前成品不一致');
    }
    if (requireInstallerSmoke) {
      if (!includeInstaller || !assets.installer) {
        throw new Error('要求绑定安装器冒烟结果时必须同时包含 -setup.exe');
      }
      if (report.installerSmokePassed !== true || report.installerSha256 !== assets.installer.sha256) {
        throw new Error('Windows 冒烟报告安装器 SHA-256 或安装/卸载冒烟状态与当前成品不一致');
      }
    }
    smokeTest = {
      executed: true,
      zipSmokePassed: true,
      installerSmokePassed: Boolean(requireInstallerSmoke && report.installerSmokePassed === true),
      peArchVerified: true,
      zipSha256: assets.zip.sha256,
      ...(assets.installer && report.installerSmokePassed === true ? { installerSha256: assets.installer.sha256 } : {}),
      reportSha256: await fileSha256(resolvedSmokePath),
    };
  }

  const manifest = {
    schema: 1,
    version,
    commit,
    sourceDigest: coreDigest,
    windowsDigest: winDigest,
    arch: 'x64',
    smokeTest,
    assets,
  };
  await writeFile(join(output, 'release-manifest-win.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

if (typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2);
  const includeInstaller = argv.includes('--installer');
  const requireInstallerSmoke = argv.includes('--installer-smoke-passed');
  const requireSmoke = requireInstallerSmoke || argv.includes('--smoke-passed');
  const reportFlagIdx = argv.indexOf('--smoke-report');
  const smokeReportPath = reportFlagIdx >= 0 ? argv[reportFlagIdx + 1] ?? null : null;
  await generateWindowsReleaseManifest({
    includeInstaller,
    requireSmoke,
    requireInstallerSmoke,
    smokeReportPath,
  });
}
