import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, copyFile, cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { scanDirectoryForPrivacy } from './check-privacy.mjs';
import { SUPPORTED_APP_VERSIONS } from './lib/supported-versions.mjs';
import { isSupportedMacArch, releaseArchSuffix, releaseDmgName } from './native-target.mjs';
import {
  assertReleaseArtifacts,
  listCompiledScripts,
  sourceDigest,
  verifySha256Sidecar,
  writeSha256Sidecar,
} from './release-integrity.mjs';
import { buildInfoPayload, describeValidationScope, resolvePackagingScope } from './release-scope.mjs';

const run = promisify(execFile),
  root = fileURLToPath(new URL('../', import.meta.url));

/** 返回 Mach-O 文件的实际架构列表（lipo 输出的空格分隔架构名）。 */
async function machOArchs(file) {
  const { stdout } = await run('/usr/bin/lipo', ['-archs', file]);
  return stdout.trim().split(/\s+/).filter(Boolean);
}

/** 断言可执行文件是单一目标架构，避免把 Intel 运行时与 arm64 主程序混装进同一个包。 */
async function assertMachOArch(file, expected, label) {
  const archs = await machOArchs(file);
  if (archs.length !== 1 || archs[0] !== expected) {
    throw new Error(
      `${label} 架构为 ${archs.join('+') || '未知'}，与目标 ${expected} 不一致；请使用与主程序同架构的 Node 运行环境`,
    );
  }
}

/** Copies an executable binary and explicitly marks it 0o755 so strip/codesign succeed even when the source is 0o555/0o444. */
export async function copyExecutableFile(src, dest) {
  await copyFile(src, dest);
  await chmod(dest, 0o755);
}

/** Filters Finder metadata and asset attribution manifests out of packaged app resources. */
export function includePackagedAssetPath(relativePath) {
  const normalized = String(relativePath).replaceAll('\\', '/');
  const parts = normalized.split('/');
  if (parts.includes('.DS_Store')) return false;
  if (normalized === 'model-icons/sources.json' || normalized === 'assets/model-icons/sources.json') return false;
  return true;
}

/** Escapes XML special characters for safe Info.plist interpolation. */
export function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/** Computes a strictly bounded numeric CFBundleVersion from a three-part semver string. */
export function computeMacBuildNumber(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version ?? '').trim());
  if (!match) {
    throw new Error(`无效的应用版本号，无法生成 CFBundleVersion：${String(version)}`);
  }
  const [, majorText, minorText, patchText] = match;
  const major = Number(majorText);
  const minor = Number(minorText);
  const patch = Number(patchText);
  if (minor > 99 || patch > 99) {
    throw new Error(`版本号超出 macOS 构建号两位段上限（minor/patch <= 99）：${version}`);
  }
  return major * 10000 + minor * 100 + patch;
}

/** Validates and deduplicates CFBundleLocalizations language identifiers extracted from assets/i18n. */
export function validateLocalizations(codes) {
  if (!Array.isArray(codes) || codes.length === 0) {
    throw new Error('CFBundleLocalizations 不能为空：assets/i18n/*.json 缺少有效的 meta.code');
  }
  const result = [];
  const seen = new Set();
  for (const raw of codes) {
    const code = typeof raw === 'string' ? raw.trim() : '';
    if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(code)) {
      throw new Error(`无效的 CFBundleLocalizations 语言代码：${String(raw)}`);
    }
    if (!seen.has(code)) {
      seen.add(code);
      result.push(code);
    }
  }
  return result;
}

/**
 * 打包。默认要求 `.cache/gate/verified-release.json` 是**全量**验证记录；若记录为定向（targeted）范围，
 * 必须显式传 `--target-app-version <x.y.z>` 且与记录一致，否则拒绝打包——
 * 不能把单版本验证 stamp 当全版本通过。build-info.json 始终写入 validationScope 供发布一致性核对。
 */
async function main() {
  const pkg = JSON.parse(await readFile(join(root, 'package.json'))),
    version = pkg.version;
  const verification = JSON.parse(await readFile(join(root, '.cache/gate/verified-release.json')));
  if (verification.digest !== (await sourceDigest(root)) || verification.version !== version)
    throw new Error('源码已变化或未通过检查，请先运行 npm run gate -- release');
  await assertReleaseArtifacts(root, verification.artifacts);
  const supportedVersions = [...SUPPORTED_APP_VERSIONS];
  const scope = resolvePackagingScope({ verification, argv: process.argv.slice(2), supportedVersions });
  process.stdout.write(`[package-mac] ${describeValidationScope(scope)}\n`);
  if (!process.versions.node.startsWith('22.') || !isSupportedMacArch())
    throw new Error('请使用 macOS (arm64 / x64) 的 Node 22 构建自包含包');
  const archSuffix = releaseArchSuffix();
  const output = join(root, '成品'),
    stage = join(root, 'build', 'dmg-stage'),
    app = join(stage, 'GravityBox.app'),
    resources = join(app, 'Contents/Resources');
  await rm(stage, { recursive: true, force: true });
  await mkdir(join(app, 'Contents/MacOS'), { recursive: true });
  await mkdir(join(resources, 'runtime'), { recursive: true });
  await mkdir(output, { recursive: true });
  await writeFile(join(stage, '.metadata_never_index'), '');
  const bundledNode = join(resources, 'runtime/node');
  await copyExecutableFile(process.execPath, bundledNode);
  await assertMachOArch(bundledNode, archSuffix, '内置 Node 运行环境');
  await run('/usr/bin/strip', ['-x', bundledNode]);
  await run('/usr/bin/codesign', ['--force', '--sign', '-', bundledNode]);
  await copyFile(join(root, 'licenses/NODE-LICENSE'), join(resources, 'runtime/LICENSE'));
  await mkdir(join(resources, 'core/dist'), { recursive: true });
  await mkdir(join(resources, 'icons'), { recursive: true });
  await copyFile(join(root, 'assets/icons/menu-connected.png'), join(resources, 'icons/menu-connected.png'));
  await cp(join(root, 'assets/model-icons'), join(resources, 'model-icons'), {
    recursive: true,
    filter: (source) => includePackagedAssetPath(relative(join(root, 'assets'), source)),
  });
  // Copy only build outputs derived from the current source list; stale experimental scripts stay out.
  for (const name of await listCompiledScripts(root)) {
    const dest = join(resources, 'core/dist', name);
    await mkdir(join(dest, '..'), { recursive: true });
    await copyFile(join(root, 'dist', name), dest);
  }
  await copyFile(join(root, 'assets/model-catalog.json'), join(resources, 'model-catalog.json'));
  const filterPackagedAsset = (source) => includePackagedAssetPath(relative(join(root, 'assets'), source));
  await cp(join(root, 'assets/i18n'), join(resources, 'i18n'), { recursive: true, filter: filterPackagedAsset });
  const i18nFiles = (await readdir(join(root, 'assets/i18n'))).filter((n) => n.endsWith('.json')).sort();
  const bundleLocalizations = [];
  for (const file of i18nFiles) {
    const parsed = JSON.parse(await readFile(join(root, 'assets/i18n', file), 'utf8'));
    if (typeof parsed?.meta?.code === 'string' && parsed.meta.code.trim()) {
      bundleLocalizations.push(parsed.meta.code.trim());
    }
  }
  const validatedLocalizations = validateLocalizations(bundleLocalizations);
  const localizationsXml = validatedLocalizations.map((code) => `<string>${escapeXml(code)}</string>`).join('');
  await writeFile(join(resources, 'core/package.json'), JSON.stringify({ type: 'module', version }) + '\n');
  for (const [from, to] of [
    ['THIRD_PARTY_NOTICES.md', 'THIRD_PARTY_NOTICES.md'],
    ['LICENSE', 'LICENSE'],
    ['assets/AppIcon.icns', 'AppIcon.icns'],
  ])
    await copyFile(join(root, from), join(resources, to));
  const build = computeMacBuildNumber(version);
  await writeFile(
    join(app, 'Contents/Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>GravityBox</string><key>CFBundleIdentifier</key><string>local.gravitybox.app</string><key>CFBundleName</key><string>GravityBox</string><key>CFBundleDisplayName</key><string>GravityBox</string><key>CFBundleIconFile</key><string>AppIcon</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleShortVersionString</key><string>${escapeXml(version)}</string><key>CFBundleVersion</key><string>${escapeXml(String(build))}</string><key>CFBundleDevelopmentRegion</key><string>en</string><key>CFBundleLocalizations</key><array>${localizationsXml}</array><key>LSMinimumSystemVersion</key><string>14.0</string><key>LSUIElement</key><true/><key>NSHighResolutionCapable</key><true/></dict></plist>`,
  );
  const nativeBinary = join(root, '.cache/GravityBox-native-verified');
  if (
    !verification.nativeBinarySha256 ||
    createHash('sha256')
      .update(await readFile(nativeBinary))
      .digest('hex') !== verification.nativeBinarySha256
  )
    throw new Error('发行编译产物未通过校验，请先运行完整验证');
  const destMainBinary = join(app, 'Contents/MacOS/GravityBox');
  await copyExecutableFile(nativeBinary, destMainBinary);
  await assertMachOArch(destMainBinary, archSuffix, 'GravityBox 主程序');
  await run('/usr/bin/strip', ['-x', destMainBinary]);
  await writeFile(
    join(resources, 'build-info.json'),
    JSON.stringify(
      {
        ...buildInfoPayload({ version, build, verification, scope, node: process.versions.node }),
        platform: 'darwin',
        arch: archSuffix,
      },
      null,
      2,
    ),
  );
  const bundlePrivacy = await scanDirectoryForPrivacy(join(app, 'Contents'), {
    excludePrefixes: ['MacOS/', 'Resources/runtime/'],
  });
  if (bundlePrivacy.issues.length > 0) {
    const summary = bundlePrivacy.issues.map((i) => `${i.file}:${i.line} [${i.code}] ${i.detail}`).join('\n');
    throw new Error(`应用包隐私检查未通过，已中止打包:\n${summary}`);
  }
  await run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', '--timestamp=none', app]);
  await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
  await run('/bin/ln', ['-s', '/Applications', join(stage, 'Applications')]);
  // macOS 10.15+ 原生支持 ULMO (LZMA)，本应用最低要求 macOS 14.0，较 ULFO 缩减 ~25% DMG 体积。
  const dmg = join(output, releaseDmgName(version));
  await run(
    '/usr/bin/hdiutil',
    ['create', '-ov', '-volname', 'GravityBox', '-fs', 'HFS+', '-srcfolder', stage, '-format', 'ULMO', dmg],
    { maxBuffer: 2e6 },
  );
  await run('/usr/bin/hdiutil', ['verify', dmg], { maxBuffer: 2e6 });
  // hdiutil 校验通过后生成并复核 sidecar（与 `shasum -a 256` 完全一致，覆盖旧文件）；复核失败立即中止，避免发布不可校验的包。
  const sidecar = await writeSha256Sidecar(dmg);
  const sidecarCheck = await verifySha256Sidecar(dmg);
  if (sidecarCheck.hash !== sidecar.hash) throw new Error('DMG sha256 校验文件写入后复核不一致，已中止发布');
  // Keep one staging app for final installed-app acceptance, not a duplicate release app.
  console.log(
    JSON.stringify({
      app,
      dmg,
      sha256: sidecarCheck.hash,
      sha256File: sidecar.sidecarPath,
      signing: 'local ad-hoc; not notarized',
      stagingOnly: true,
      validationScope: {
        scope: scope.mode,
        targetAppVersions: scope.targetAppVersions,
        historicalUnverified: scope.historicalUnverified,
      },
    }),
  );
}

const invokedDirectly = typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((error) => {
    console.error(`[package-mac] ${error?.message ?? error}`);
    process.exitCode = 1;
  });
}
