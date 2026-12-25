import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { scanDirectoryForPrivacy } from './check-privacy.mjs';
import { isDirectEntry, SHA256_HEX_RE } from './lib/common.mjs';
import { SUPPORTED_APP_VERSIONS } from './lib/supported-versions.mjs';
import {
  assertPeX64,
  assertReleaseArtifacts,
  fileSha256,
  listCompiledScripts,
  sourceDigest,
  verifySha256Sidecar,
  WIN_RELEASE_BUILD_META_REL,
  windowsSourceDigest,
  writeSha256Sidecar,
} from './release-integrity.mjs';
import {
  buildInfoPayload,
  describeValidationScope,
  resolvePackagingScope,
  VALIDATION_SCOPE_ALL,
} from './release-scope.mjs';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));

export { WIN_RELEASE_BUILD_META_REL };
export const WINDOWS_TARGET_ARCH = 'x64';
export const WINDOWS_CARGO_TARGET = 'x86_64-pc-windows-msvc';

/** Core files guaranteed to be materialized inside the staged `GravityBox/` directory by `package-win.mjs`. */
export const WIN_PACKAGED_CORE_FILES = Object.freeze([
  'GravityBox.exe',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  'resources/gravitybox-win-helper.exe',
  'resources/runtime/node.exe',
  'resources/runtime/LICENSE',
  'resources/core/dist/main.js',
  'resources/core/package.json',
  'resources/model-catalog.json',
  'resources/i18n/zh-Hans.json',
  'resources/i18n/en.json',
  'resources/build-info.json',
]);

/** Records the release binary hashes bound to the exact windowsSourceDigest used to build them. */
export async function writeWinReleaseBuildMeta({ projectRoot = root, windowsDigest, winHelperBin, winDesktopBin }) {
  if (!SHA256_HEX_RE.test(String(windowsDigest ?? ''))) {
    throw new Error('写入 Windows 构建记录失败：缺少有效的 windowsDigest');
  }
  const [winHelperSha256, desktopBinarySha256] = await Promise.all([
    fileSha256(winHelperBin),
    fileSha256(winDesktopBin),
  ]);
  const metaPath = join(projectRoot, WIN_RELEASE_BUILD_META_REL);
  await mkdir(dirname(metaPath), { recursive: true });
  const payload = {
    windowsDigest,
    winHelperSha256,
    desktopBinarySha256,
    at: new Date().toISOString(),
  };
  await writeFile(metaPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return payload;
}

/**
 * Fail-closed verification for `--skip-build`: refuses to mark a package `verified: true` unless
 * both release `.exe` binaries match `.cache/win-release-build.meta.json` bound to the current
 * `windowsSourceDigest` (and any non-null hashes recorded in `verification`).
 */
export async function verifyWinSkipBuildBinaries({
  projectRoot = root,
  currentWindowsDigest,
  winHelperBin,
  winDesktopBin,
  verification = null,
}) {
  if (!existsSync(winHelperBin)) {
    throw new Error(`--skip-build 缺少 Win32 Helper 产物：${winHelperBin}`);
  }
  if (!existsSync(winDesktopBin)) {
    throw new Error(`--skip-build 缺少 Windows 桌面端产物：${winDesktopBin}`);
  }
  const metaPath = join(projectRoot, WIN_RELEASE_BUILD_META_REL);
  if (!existsSync(metaPath)) {
    throw new Error(
      `--skip-build 缺少 ${WIN_RELEASE_BUILD_META_REL} 校验记录，无法确认 release 二进制与当前源码匹配，拒绝标记 verified: true；请移除 --skip-build 重新编译`,
    );
  }
  let meta;
  try {
    meta = JSON.parse(await readFile(metaPath, 'utf8'));
  } catch (error) {
    throw new Error(`--skip-build 无法解析 ${WIN_RELEASE_BUILD_META_REL}：${error?.message ?? error}`);
  }
  if (
    !meta ||
    meta.windowsDigest !== currentWindowsDigest ||
    !SHA256_HEX_RE.test(String(meta.winHelperSha256 ?? '')) ||
    !SHA256_HEX_RE.test(String(meta.desktopBinarySha256 ?? ''))
  ) {
    throw new Error(
      '--skip-build 拒绝复用陈旧二进制：构建记录 windowsDigest 与当前源码指纹不一致，禁止标记 verified: true；请移除 --skip-build 重新编译',
    );
  }
  const [actualWinHelperSha256, actualDesktopSha256] = await Promise.all([
    fileSha256(winHelperBin),
    fileSha256(winDesktopBin),
  ]);
  if (actualWinHelperSha256 !== meta.winHelperSha256 || actualDesktopSha256 !== meta.desktopBinarySha256) {
    throw new Error('--skip-build 二进制哈希与构建记录不符，拒绝标记 verified: true；请移除 --skip-build 重新编译');
  }
  if (verification?.winHelperSha256 && actualWinHelperSha256 !== verification.winHelperSha256) {
    throw new Error(
      '--skip-build Win32 Helper 哈希与 .cache/gate/verified-release.json 记录不符，拒绝标记 verified: true',
    );
  }
  if (verification?.desktopBinarySha256 && actualDesktopSha256 !== verification.desktopBinarySha256) {
    throw new Error(
      '--skip-build Windows 桌面端二进制哈希与 .cache/gate/verified-release.json 记录不符，拒绝标记 verified: true',
    );
  }
  return {
    winHelperSha256: actualWinHelperSha256,
    desktopBinarySha256: actualDesktopSha256,
    meta,
  };
}

/** Filters Finder/Explorer metadata and asset attribution manifests out of packaged resources. */
export function includePackagedWinAssetPath(relativePath) {
  const normalized = String(relativePath).replaceAll('\\', '/');
  const parts = normalized.split('/');
  if (parts.includes('.DS_Store') || parts.includes('Thumbs.db') || parts.includes('desktop.ini')) return false;
  if (normalized === 'model-icons/sources.json' || normalized === 'assets/model-icons/sources.json') return false;
  return true;
}

/** Computes a strictly bounded numeric build number from a three-part semver string. */
export function computeWinBuildNumber(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version ?? '').trim());
  if (!match) {
    throw new Error(`无效的应用版本号，无法生成构建号：${String(version)}`);
  }
  const [, majorText, minorText, patchText] = match;
  const major = Number(majorText);
  const minor = Number(minorText);
  const patch = Number(patchText);
  if (minor > 99 || patch > 99) {
    throw new Error(`版本号超出构建号两位段上限（minor/patch <= 99）：${version}`);
  }
  return major * 10000 + minor * 100 + patch;
}

export function resolveWindowsPackagePaths({ projectRoot = root, version, arch = process.arch }) {
  const outputDir = join(projectRoot, '成品');
  const stageDir = join(projectRoot, 'build', 'win-stage');
  const appDir = join(stageDir, 'GravityBox');
  const resourcesDir = join(appDir, 'resources');
  const zipPath = join(outputDir, `GravityBox-${version}-win-${arch}.zip`);
  const installerPath = join(outputDir, `GravityBox-${version}-win-${arch}-setup.exe`);
  return {
    outputDir,
    stageDir,
    appDir,
    resourcesDir,
    zipPath,
    sidecarPath: `${zipPath}.sha256`,
    installerPath,
    installerSidecarPath: `${installerPath}.sha256`,
  };
}

function resolveWindowsSystemRoot(env = process.env) {
  return env.SystemRoot?.trim() || env.WINDIR?.trim() || 'C:\\Windows';
}

export async function resolveMakensisPath(env = process.env, existsFn = existsSync) {
  const explicit = env.MAKENSIS_PATH?.trim();
  if (explicit && existsFn(explicit)) return explicit;

  const standardPaths = ['C:\\Program Files (x86)\\NSIS\\makensis.exe', 'C:\\Program Files\\NSIS\\makensis.exe'];
  for (const candidate of standardPaths) {
    if (existsFn(candidate)) return candidate;
  }

  try {
    const whereExe = join(resolveWindowsSystemRoot(env), 'System32', 'where.exe');
    const { stdout } = await run(whereExe, ['makensis'], { windowsHide: true });
    const first = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line && existsFn(line));
    if (first) return first;
  } catch {
    // not in PATH
  }
  return null;
}

function npmExecSpec(args) {
  const npmExecPath = process.env.npm_execpath;
  if (npmExecPath && existsSync(npmExecPath)) {
    return { binary: process.execPath, args: [npmExecPath, ...args] };
  }
  return {
    binary: join(resolveWindowsSystemRoot(), 'System32', 'cmd.exe'),
    args: ['/d', '/s', '/c', 'npm', ...args],
  };
}

async function createZipFromDirectory(sourceDir, destZip) {
  await rm(destZip, { force: true, maxRetries: 3, retryDelay: 50 });
  const psScript = [
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    '$src = $env:GB_ZIP_SRC',
    '$dst = $env:GB_ZIP_DST',
    '[System.IO.Compression.ZipFile]::CreateFromDirectory($src, $dst, [System.IO.Compression.CompressionLevel]::Optimal, $true, [System.Text.Encoding]::UTF8)',
  ].join('; ');
  const fallbackPowerShell = join(
    resolveWindowsSystemRoot(),
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const shellExe = existsSync('C:\\Program Files\\PowerShell\\7\\pwsh.exe')
    ? 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
    : fallbackPowerShell;
  await run(shellExe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', psScript], {
    cwd: root,
    maxBuffer: 16e6,
    windowsHide: true,
    env: {
      ...process.env,
      GB_ZIP_SRC: sourceDir,
      GB_ZIP_DST: destZip,
    },
  });
}

async function buildSelfContainedNsisInstaller({ version, arch, appDir, installerPath, iconPath, licensePath }) {
  const makensis = await resolveMakensisPath();
  if (!makensis) {
    throw new Error(
      '未找到 NSIS 编译器 makensis.exe。请在 Windows 上安装 NSIS（如 `winget install NSIS.NSIS` 或 `choco install nsis`）或设置环境变量 MAKENSIS_PATH 后重试。',
    );
  }
  const nsiScript = join(root, 'tools', 'gravitybox-win.nsi');
  if (!existsSync(nsiScript)) {
    throw new Error(`缺少 NSIS 打包脚本：${nsiScript}`);
  }
  if (!existsSync(iconPath)) {
    throw new Error(`缺少应用图标文件：${iconPath}`);
  }
  await rm(installerPath, { force: true, maxRetries: 3, retryDelay: 50 });

  // Compile to a pure-ASCII staging path first so makensis.exe never encounters non-ASCII
  // codepage issues on en-US (CP1252) runners when writing into the localized output folder.
  const asciiOutFile = join(dirname(appDir), basename(installerPath));
  await rm(asciiOutFile, { force: true, maxRetries: 3, retryDelay: 50 });

  const args = [
    '/INPUTCHARSET',
    'UTF8',
    '/V3',
    `/DAPP_VERSION=${version}`,
    `/DAPP_VI_VERSION=${version}.0`,
    `/DAPP_ARCH=${arch}`,
    `/DSTAGE_DIR=${appDir}`,
    `/DOUT_FILE=${asciiOutFile}`,
    `/DAPP_ICON=${iconPath}`,
    `/DLICENSE_FILE=${licensePath}`,
    nsiScript,
  ];
  await run(makensis, args, {
    cwd: root,
    maxBuffer: 16e6,
    windowsHide: true,
  });

  if (!existsSync(asciiOutFile)) {
    throw new Error(`NSIS 编译完成但未生成安装包：${asciiOutFile}`);
  }
  await copyFile(asciiOutFile, installerPath);
  await rm(asciiOutFile, { force: true, maxRetries: 3, retryDelay: 50 });
}

async function main() {
  if (process.platform !== 'win32') {
    throw new Error('package-win 仅支持在 Windows 平台上执行');
  }
  if (!process.versions.node.startsWith('22.')) {
    throw new Error('请使用 Node 22 构建 Windows 自包含包');
  }

  const argv = process.argv.slice(2);
  const skipBuild = argv.includes('--skip-build');
  const withInstaller = argv.includes('--installer');
  const skipVerifyStamp = argv.includes('--skip-verify-stamp');

  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const version = pkg.version;
  const currentDigest = await sourceDigest(root);
  const currentWindowsDigest = await windowsSourceDigest(root);
  const supportedVersions = [...SUPPORTED_APP_VERSIONS];

  let verification;
  let scope;
  if (skipVerifyStamp) {
    process.stdout.write('[package-win] 警告：已启用 --skip-verify-stamp，仅限本地开发冒烟打包，不可用于正式发布\n');
    verification = {
      digest: currentDigest,
      windowsDigest: currentWindowsDigest,
      version,
      at: new Date().toISOString(),
      artifacts: null,
    };
    scope = {
      mode: VALIDATION_SCOPE_ALL,
      targetAppVersions: supportedVersions,
      historicalUnverified: [],
    };
  } else {
    const verifiedPath = join(root, '.cache/gate/verified-release.json');
    if (!existsSync(verifiedPath)) {
      throw new Error('未找到 .cache/gate/verified-release.json，请先运行 npm run gate -- release');
    }
    verification = JSON.parse(await readFile(verifiedPath, 'utf8'));
    if (
      verification.digest !== currentDigest ||
      verification.windowsDigest !== currentWindowsDigest ||
      verification.version !== version
    ) {
      throw new Error('源码已变化或未通过检查，请先运行 npm run gate -- release');
    }
    await assertReleaseArtifacts(root, verification.artifacts);
    scope = resolvePackagingScope({ verification, argv, supportedVersions });
    process.stdout.write(`[package-win] ${describeValidationScope(scope)}\n`);
  }

  const winHelperManifest = join(root, 'windows', 'win-helper', 'Cargo.toml');
  const winHelperBin = join(
    root,
    'windows',
    'win-helper',
    'target',
    WINDOWS_CARGO_TARGET,
    'release',
    'gravitybox-win-helper.exe',
  );
  const winAppDir = join(root, 'windows', 'app');
  const winAppCargo = join(winAppDir, 'src-tauri', 'Cargo.toml');
  const winDesktopBin = join(
    winAppDir,
    'src-tauri',
    'target',
    WINDOWS_CARGO_TARGET,
    'release',
    'gravitybox-desktop.exe',
  );

  if (skipBuild && !skipVerifyStamp) {
    await verifyWinSkipBuildBinaries({
      projectRoot: root,
      currentWindowsDigest,
      winHelperBin,
      winDesktopBin,
      verification,
    });
  } else {
    let builtAny = false;
    if (!skipBuild || !existsSync(winHelperBin)) {
      process.stdout.write(`[package-win] 构建 gravitybox-win-helper.exe (${WINDOWS_CARGO_TARGET} release)...\n`);
      await run('cargo', ['build', '--release', '--target', WINDOWS_CARGO_TARGET], {
        cwd: dirname(winHelperManifest),
        maxBuffer: 16e6,
        windowsHide: true,
      });
      builtAny = true;
    }
    if (!existsSync(winHelperBin)) {
      throw new Error(`缺少 Win32 Helper 产物：${winHelperBin}`);
    }

    if (!skipBuild || !existsSync(winDesktopBin)) {
      process.stdout.write(`[package-win] 构建 Windows 桌面端前端与 Tauri (${WINDOWS_CARGO_TARGET} release)...\n`);
      const feBuild = npmExecSpec(['run', 'build']);
      await run(feBuild.binary, feBuild.args, {
        cwd: winAppDir,
        maxBuffer: 16e6,
        windowsHide: true,
      });
      await run('cargo', ['build', '--release', '--target', WINDOWS_CARGO_TARGET, '--manifest-path', winAppCargo], {
        cwd: winAppDir,
        maxBuffer: 16e6,
        windowsHide: true,
      });
      builtAny = true;
    }
    if (!existsSync(winDesktopBin)) {
      throw new Error(`缺少 Windows 桌面端产物：${winDesktopBin}`);
    }
    if (!skipBuild && builtAny) {
      await writeWinReleaseBuildMeta({
        projectRoot: root,
        windowsDigest: currentWindowsDigest,
        winHelperBin,
        winDesktopBin,
      });
    }
  }

  const { outputDir, stageDir, appDir, resourcesDir, zipPath, installerPath } = resolveWindowsPackagePaths({
    projectRoot: root,
    version,
    arch: WINDOWS_TARGET_ARCH,
  });

  await rm(stageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  await mkdir(join(resourcesDir, 'runtime'), { recursive: true });
  await mkdir(join(resourcesDir, 'core', 'dist'), { recursive: true });
  await mkdir(join(resourcesDir, 'icons'), { recursive: true });
  await mkdir(outputDir, { recursive: true });

  // 1. Desktop shell & top-level license files
  await copyFile(winDesktopBin, join(appDir, 'GravityBox.exe'));
  await copyFile(join(root, 'LICENSE'), join(appDir, 'LICENSE'));
  await copyFile(join(root, 'THIRD_PARTY_NOTICES.md'), join(appDir, 'THIRD_PARTY_NOTICES.md'));

  // 2. Native Win32 helper
  await copyFile(winHelperBin, join(resourcesDir, 'gravitybox-win-helper.exe'));

  // 3. Bundled portable Node 22 runtime
  await copyFile(process.execPath, join(resourcesDir, 'runtime', 'node.exe'));
  await copyFile(join(root, 'licenses', 'NODE-LICENSE'), join(resourcesDir, 'runtime', 'LICENSE'));

  // 4. Compiled backend scripts (strictly from listCompiledScripts, no stale files)
  for (const name of await listCompiledScripts(root)) {
    const dest = join(resourcesDir, 'core', 'dist', ...name.split('/'));
    await mkdir(join(dest, '..'), { recursive: true });
    await copyFile(join(root, 'dist', ...name.split('/')), dest);
  }
  await writeFile(
    join(resourcesDir, 'core', 'package.json'),
    JSON.stringify({ type: 'module', version }) + '\n',
    'utf8',
  );

  // 5. Model catalog, i18n, icons
  await copyFile(join(root, 'assets', 'model-catalog.json'), join(resourcesDir, 'model-catalog.json'));

  const filterAsset = (source) => includePackagedWinAssetPath(relative(join(root, 'assets'), source));
  await cp(join(root, 'assets', 'i18n'), join(resourcesDir, 'i18n'), { recursive: true, filter: filterAsset });
  await cp(join(root, 'assets', 'model-icons'), join(resourcesDir, 'model-icons'), {
    recursive: true,
    filter: filterAsset,
  });
  await copyFile(
    join(root, 'assets', 'icons', 'menu-connected.png'),
    join(resourcesDir, 'icons', 'menu-connected.png'),
  );
  const tauriIconIco = join(winAppDir, 'src-tauri', 'icons', 'icon.ico');
  const stagedIconIco = join(resourcesDir, 'icons', 'icon.ico');
  if (existsSync(tauriIconIco)) {
    await copyFile(tauriIconIco, stagedIconIco);
  }

  // 6. Verify x64 PE Machine across all 3 packaged Windows executables before metadata & archive
  const stagedDesktopExe = join(appDir, 'GravityBox.exe');
  const stagedHelperExe = join(resourcesDir, 'gravitybox-win-helper.exe');
  const stagedNodeExe = join(resourcesDir, 'runtime', 'node.exe');
  await Promise.all([
    assertPeX64(stagedDesktopExe, 'GravityBox.exe'),
    assertPeX64(stagedHelperExe, 'gravitybox-win-helper.exe'),
    assertPeX64(stagedNodeExe, 'resources/runtime/node.exe'),
  ]);

  const build = computeWinBuildNumber(version);
  const [winHelperSha256, desktopBinarySha256, nodeSha256] = await Promise.all([
    fileSha256(stagedHelperExe),
    fileSha256(stagedDesktopExe),
    fileSha256(stagedNodeExe),
  ]);
  const buildInfo = {
    ...buildInfoPayload({ version, build, verification, scope, node: process.versions.node }),
    signing: 'unsigned',
    windowsSourceDigest: currentWindowsDigest,
    platform: 'win32',
    arch: WINDOWS_TARGET_ARCH,
    cargoTarget: WINDOWS_CARGO_TARGET,
    verified: !skipVerifyStamp,
    winHelperSha256,
    desktopBinarySha256,
    nodeSha256,
  };
  await writeFile(join(resourcesDir, 'build-info.json'), JSON.stringify(buildInfo, null, 2) + '\n', 'utf8');

  // 7. Privacy gate over staged bundle before archiving
  const bundlePrivacy = await scanDirectoryForPrivacy(appDir, {
    excludePrefixes: ['GravityBox.exe', 'resources/gravitybox-win-helper.exe', 'resources/runtime/'],
  });
  if (bundlePrivacy.issues.length > 0) {
    const summary = bundlePrivacy.issues.map((i) => `${i.file}:${i.line} [${i.code}] ${i.detail}`).join('\n');
    throw new Error(`Windows 应用包隐私检查未通过，已中止打包:\n${summary}`);
  }

  // 8. Archive portable zip & verify SHA-256 sidecar
  process.stdout.write(`[package-win] 生成便携压缩包：${zipPath}\n`);
  await createZipFromDirectory(appDir, zipPath);
  const sidecar = await writeSha256Sidecar(zipPath);
  const sidecarCheck = await verifySha256Sidecar(zipPath);
  if (sidecarCheck.hash !== sidecar.hash) {
    throw new Error('ZIP sha256 校验文件写入后复核不一致，已中止发布');
  }

  // 9. Self-contained NSIS installer (packs exact same verified appDir tree)
  const installers = [];
  if (withInstaller) {
    process.stdout.write(`[package-win] 构建自包含 NSIS 安装包：${installerPath}\n`);
    await buildSelfContainedNsisInstaller({
      version,
      arch: WINDOWS_TARGET_ARCH,
      appDir,
      installerPath,
      iconPath: existsSync(stagedIconIco) ? stagedIconIco : tauriIconIco,
      licensePath: join(appDir, 'LICENSE'),
    });
    const instSidecar = await writeSha256Sidecar(installerPath);
    const instVerify = await verifySha256Sidecar(installerPath);
    if (instVerify.hash !== instSidecar.hash) {
      throw new Error(`NSIS 安装包 sha256 校验失败：${installerPath}`);
    }
    installers.push({ path: installerPath, sha256: instVerify.hash, sha256File: instSidecar.sidecarPath });
  }

  console.log(
    JSON.stringify(
      {
        appDir,
        zip: zipPath,
        sha256: sidecarCheck.hash,
        sha256File: sidecar.sidecarPath,
        winHelperSha256,
        desktopBinarySha256,
        nodeVersion: process.versions.node,
        platform: 'win32',
        arch: WINDOWS_TARGET_ARCH,
        verified: !skipVerifyStamp,
        installers,
        validationScope: {
          scope: scope.mode,
          targetAppVersions: scope.targetAppVersions,
          historicalUnverified: scope.historicalUnverified,
        },
      },
      null,
      2,
    ),
  );
}

if (isDirectEntry(import.meta.url)) {
  main().catch((error) => {
    console.error(`[package-win] ${error?.message ?? error}`);
    process.exitCode = 1;
  });
}
