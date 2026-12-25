import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkDocs,
  isChineseMarkdownDoc,
  parseCargoLockOwnCrateVersion,
  parseSwiftFallbackBuildNumber,
  parseSwiftFallbackVersion,
} from '../tools/check-docs.mjs';
import {
  LATEST_SUPPORTED_APP_VERSION,
  MIN_SUPPORTED_APP_VERSION,
  parseSupportedAppVersionsSource,
  SUPPORTED_APP_VERSIONS,
  SUPPORTED_BUNDLES,
} from '../tools/lib/supported-versions.mjs';
import { REQUIRED_WIN_PORTABLE_FILES, validateWinPortableLayout } from '../tools/lib/win-smoke-contracts.mjs';
import {
  matchesGitHubRepoDependencyUri,
  verifyArtifactProvenanceAttestations,
} from '../tools/release-publish-checks.mjs';
import {
  assertKnownVersions,
  resolvePackagingScope,
  resolveValidationScope,
  VALIDATION_SCOPE_ALL,
  VALIDATION_SCOPE_TARGETED,
} from '../tools/release-scope.mjs';
import { buildSummary, collectAcceptance } from '../tools/update-acceptance.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));

async function makeTempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

async function createMinimalDocRepo(t, { version = '1.4.5', minVer = '2.23.0', maxVer = '2.43.1' } = {}) {
  const root = await makeTempDir(t, 'gb-doc-contract-');
  for (const dirName of [
    'src',
    'runtime',
    'native',
    'tools/lib',
    'test',
    'assets/screenshots',
    'licenses',
    'docs',
    'windows/app/src-tauri',
    'windows/win-helper',
    '.github/ISSUE_TEMPLATE',
  ]) {
    await mkdir(join(root, dirName), { recursive: true });
  }
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'gravitybox', version }, null, 2));
  await writeFile(join(root, 'package-lock.json'), JSON.stringify({ version, packages: { '': { version } } }));
  await writeFile(join(root, 'tsconfig.json'), '{}');
  await writeFile(
    join(root, 'tools/lib/supported-versions.mjs'),
    `export const SUPPORTED_APP_VERSIONS = Object.freeze(['${minVer}', '${maxVer}']);\n`,
  );
  await writeFile(
    join(root, 'README.md'),
    `# GravityBox v${version}\n\n[中文](./README_ZH.md)\n\nRequires official stable **Antigravity** (verified \`${minVer}\`–\`${maxVer}\`).\n`,
  );
  await writeFile(
    join(root, 'README_ZH.md'),
    `# GravityBox v${version}\n\n[English](./README.md)\n\n需官方正式版 **Antigravity**（已验证 \`${minVer}\`–\`${maxVer}\`）。\n`,
  );
  await writeFile(
    join(root, 'CONTRIBUTING.md'),
    '# Contributing Guide\n\nKeep runtime instrumentation strictly in `runtime/` and backend code in `src/`.\n',
  );
  await writeFile(
    join(root, 'THIRD_PARTY_NOTICES.md'),
    '# Third-Party Notices\n\nNo upstream binaries are distributed.\n',
  );
  await writeFile(
    join(root, 'SECURITY.md'),
    `# Security Policy\n\n| Version | Supported |\n| :--- | :--- |\n| \`${version.split('.').slice(0, 2).join('.')}.x\` | :white_check_mark: Supported |\n`,
  );
  await writeFile(
    join(root, 'CHANGELOG.md'),
    `# Changelog\n\n## [Unreleased]\n\n## [${version}] - 2026-12-25\n- Retired legacy localization dictionary and dict/ layout.\n\n[Unreleased]: https://github.com/Enzoo404/gravitybox/compare/v${version}...HEAD\n[${version}]: https://github.com/Enzoo404/gravitybox/compare/v1.4.4...v${version}\n`,
  );
  await writeFile(
    join(root, 'docs/CONVERSATION_STATUS_HUD_ARCHITECTURE.md'),
    `# Conversation Status HUD 指标与展示合同\n\n受支持官方正式版 \`${minVer}\`–\`${maxVer}\`。第三方界面汉化已退役，历史词典已彻底下线，仅保留独立 HUD 运行时与只读统计。\n`,
  );
  await writeFile(
    join(root, 'docs/ARCHITECTURE_EN.md'),
    `# Architecture Notes\n\nVerified Antigravity range: \`${minVer}\`–\`${maxVer}\`.\n`,
  );
  await writeFile(
    join(root, '.github/ISSUE_TEMPLATE/bug_report.yml'),
    `name: Bug Report\nbody:\n  - type: dropdown\n    attributes:\n      options:\n        - "Stable (${minVer} – ${maxVer})"\n`,
  );
  await writeFile(join(root, 'windows/app/package.json'), JSON.stringify({ name: 'win-app', version }));
  await writeFile(
    join(root, 'windows/app/package-lock.json'),
    JSON.stringify({ version, packages: { '': { version } } }),
  );
  await writeFile(join(root, 'windows/app/src-tauri/tauri.conf.json'), JSON.stringify({ version }));
  await writeFile(
    join(root, 'windows/app/src-tauri/Cargo.toml'),
    `[package]\nname = "gravitybox-desktop"\nversion = "${version}"\n`,
  );
  await writeFile(
    join(root, 'windows/win-helper/Cargo.toml'),
    `[package]\nname = "gravitybox-win-helper"\nversion = "${version}"\n`,
  );
  await writeFile(
    join(root, 'windows/app/src-tauri/Cargo.lock'),
    `version = 4\n\n[[package]]\nname = "serde"\nversion = "1.0.210"\n\n[[package]]\nname = "gravitybox-desktop"\nversion = "${version}"\n`,
  );
  await writeFile(
    join(root, 'windows/win-helper/Cargo.lock'),
    `version = 4\n\n[[package]]\nname = "gravitybox-win-helper"\nversion = "${version}"\n`,
  );
  const [maj, min, pat] = version.split('.').map(Number);
  const buildNum = String(maj * 10000 + min * 100 + pat);
  await writeFile(
    join(root, 'native/AppUpdateManager.swift'),
    `final class AppUpdateManager {\n  var currentVersion: String {\n    return "${version}"\n  }\n  var currentBuildDisplay: String {\n    let buildStr = ""\n    return buildStr.isEmpty ? "${buildNum}" : buildStr\n  }\n}\n`,
  );
  return root;
}

test('XPLAT-01: supported-versions.mjs 真源完整，resolveValidationScope 对空数组/省略安全回退', () => {
  assert.equal(MIN_SUPPORTED_APP_VERSION, '2.23.0');
  assert.equal(LATEST_SUPPORTED_APP_VERSION, '2.43.1');
  assert.equal(SUPPORTED_APP_VERSIONS[0], '2.23.0');
  assert.equal(SUPPORTED_APP_VERSIONS.at(-1), '2.43.1');
  assert.deepEqual([...SUPPORTED_BUNDLES], [...SUPPORTED_APP_VERSIONS]);
  assert.equal(new Set(SUPPORTED_APP_VERSIONS).size, SUPPORTED_APP_VERSIONS.length);
  assert.ok(SUPPORTED_APP_VERSIONS.includes('2.43.0'));
  assert.ok(SUPPORTED_APP_VERSIONS.includes('2.43.1'));

  // assertKnownVersions 自身仍对空数组 fail-closed
  assert.throws(() => assertKnownVersions([]), /缺少受支持应用版本清单/);

  // resolveValidationScope 省略或传 [] 时自动回退到 SUPPORTED_APP_VERSIONS
  const fromOmitted = resolveValidationScope([]);
  const fromEmpty = resolveValidationScope([], []);
  assert.equal(fromOmitted.mode, VALIDATION_SCOPE_ALL);
  assert.deepEqual(fromOmitted.targetAppVersions, [...SUPPORTED_APP_VERSIONS]);
  assert.deepEqual(fromEmpty, fromOmitted);

  const targeted = resolveValidationScope(['--target-app-version', '2.43.1'], []);
  assert.equal(targeted.mode, VALIDATION_SCOPE_TARGETED);
  assert.deepEqual(targeted.targetAppVersions, ['2.43.1']);
  assert.equal(targeted.historicalUnverified.includes('2.43.1'), false);
  assert.equal(targeted.historicalUnverified.includes('2.23.0'), true);

  // resolvePackagingScope 省略 supportedVersions 时也使用默认真源
  const packScope = resolvePackagingScope({
    verification: {
      digest: 'a'.repeat(64),
      version: '1.4.5',
      validationScope: VALIDATION_SCOPE_ALL,
      targetAppVersions: [...SUPPORTED_APP_VERSIONS],
      historicalUnverified: [],
    },
    argv: [],
  });
  assert.equal(packScope.mode, VALIDATION_SCOPE_ALL);
  assert.equal(packScope.targetAppVersions.at(-1), '2.43.1');
});

test('XPLAT-02: package-mac.mjs 与 package-win.mjs 移除 dist/bundle.js 导入且可安全 ESM 加载', async () => {
  const [macMod, winMod, macSrc, winSrc] = await Promise.all([
    import('../tools/package-mac.mjs'),
    import('../tools/package-win.mjs'),
    readFile(join(REPO_ROOT, 'tools/package-mac.mjs'), 'utf8'),
    readFile(join(REPO_ROOT, 'tools/package-win.mjs'), 'utf8'),
  ]);
  assert.equal(typeof macMod.computeMacBuildNumber, 'function');
  assert.equal(typeof winMod.computeWinBuildNumber, 'function');
  assert.ok(Array.isArray(winMod.WIN_PACKAGED_CORE_FILES));
  for (const [label, src] of [
    ['package-mac.mjs', macSrc],
    ['package-win.mjs', winSrc],
  ]) {
    assert.equal(src.includes("dist', 'bundle.js"), false, `${label} 不得导入已删 dist/bundle.js`);
    assert.equal(src.includes('SUPPORTED_BUNDLES.keys'), false, `${label} 不得依赖旧 SUPPORTED_BUNDLES Map`);
    assert.equal(src.includes('dict/base.json'), false, `${label} 不得引用已删 dict/base.json`);
    assert.match(src, /lib\/supported-versions\.mjs/, `${label} 必须引用统一版本真源`);
  }
  // GATE-06 协同契约：package-mac.mjs 写入 build-info.json 必须带 arch 与 platform 字段
  assert.match(
    macSrc,
    /platform:\s*'darwin'[\s\S]*?arch:\s*archSuffix/,
    'package-mac.mjs build-info.json 必须写入 platform 与 arch 字段',
  );
});

test('XPLAT-03: win-smoke-contracts.mjs 不含 dict/base.json，真实布局校验通过', async (t) => {
  assert.equal(REQUIRED_WIN_PORTABLE_FILES.includes('resources/core/dict/base.json'), false);
  const root = await makeTempDir(t, 'gb-win-layout-');
  for (const rel of [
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
  ]) {
    const abs = join(root, ...rel.split('/'));
    await mkdir(join(abs, '..'), { recursive: true });
    await writeFile(abs, 'ok', 'utf8');
  }
  assert.deepEqual(validateWinPortableLayout(root), { ok: true, missing: [] });
});

test('XPLAT-04 & GATE-14 (check-docs): 干净文档 100% 通过；版本真源缺失/损坏 fail-closed；英文受众隔离与 Cargo.lock/Swift fallback 全检出', async (t) => {
  // 1. 干净文档（含中文 docs/ 与 CHANGELOG 历史词典记录）必须 100% 通过
  const cleanRoot = await createMinimalDocRepo(t, { version: '1.4.5', minVer: '2.23.0', maxVer: '2.43.1' });
  const cleanRes = await checkDocs({ root: cleanRoot, sourceOnly: true });
  assert.equal(cleanRes.ok, true, `干净文档应 100% 通过：${JSON.stringify(cleanRes.issues)}`);

  // 2. 自定义最小/最大受支持版本（移除硬编码 2.23.0 验证）
  const customRangeRoot = await createMinimalDocRepo(t, { version: '1.5.0', minVer: '3.0.0', maxVer: '3.4.2' });
  const customOk = await checkDocs({ root: customRangeRoot, sourceOnly: true });
  assert.equal(customOk.ok, true, `非 2.23.0 最小版本应正常校验通过：${JSON.stringify(customOk.issues)}`);
  await writeFile(
    join(customRangeRoot, 'README.md'),
    '# GravityBox v1.5.0\n\n[中文](./README_ZH.md)\n\nRequires official stable **Antigravity** (verified `3.0.0`–`3.4.0`).\n',
  );
  const customStale = await checkDocs({ root: customRangeRoot, sourceOnly: true });
  assert.equal(customStale.ok, false);
  assert.ok(customStale.issues.some((i) => i.code === 'DOC_SUPPORTED_BUNDLE_STALE' && i.file === 'README.md'));

  // 3. 版本真源缺失或损坏时必须 fail-closed 报错，严禁静默跳过
  const missingSourceRes = await checkDocs({
    root: cleanRoot,
    sourceOnly: true,
    supportedVersionsPath: join(cleanRoot, 'tools/lib/does-not-exist.mjs'),
  });
  assert.equal(missingSourceRes.ok, false);
  assert.ok(missingSourceRes.issues.some((i) => i.code === 'SUPPORTED_VERSIONS_MISSING'));

  await writeFile(join(cleanRoot, 'tools/lib/supported-versions.mjs'), 'export const SUPPORTED_APP_VERSIONS = [];\n');
  const invalidSourceRes = await checkDocs({ root: cleanRoot, sourceOnly: true });
  assert.equal(invalidSourceRes.ok, false);
  assert.ok(invalidSourceRes.issues.some((i) => i.code === 'SUPPORTED_VERSIONS_INVALID'));
  await writeFile(
    join(cleanRoot, 'tools/lib/supported-versions.mjs'),
    "export const SUPPORTED_APP_VERSIONS = Object.freeze(['2.23.0', '2.43.1']);\n",
  );

  // 4. 英文受众隔离覆盖 CONTRIBUTING.md / THIRD_PARTY_NOTICES.md / SECURITY.md / docs/*.md（英文）
  await writeFile(
    join(cleanRoot, 'CONTRIBUTING.md'),
    '# Contributing\n\nSync pure-data dictionaries under `dict/` and `ui-strings/`.\n',
  );
  await writeFile(
    join(cleanRoot, 'THIRD_PARTY_NOTICES.md'),
    '# Notices\n\nSee `ui-strings/` and `tools/coverage-report.mjs`.\n',
  );
  await writeFile(
    join(cleanRoot, 'SECURITY.md'),
    '# Security\n\n| Version | Supported |\n| :--- | :--- |\n| `1.4.x` | :white_check_mark: Supported |\n\nLegacy 汉化 mention.\n',
  );
  await writeFile(join(cleanRoot, 'docs/ARCHITECTURE_EN.md'), '# Architecture\n\nUses localization dictionary.\n');
  const leakRes = await checkDocs({ root: cleanRoot, sourceOnly: true });
  assert.equal(leakRes.ok, false);
  for (const leakedFile of ['CONTRIBUTING.md', 'THIRD_PARTY_NOTICES.md', 'SECURITY.md', 'docs/ARCHITECTURE_EN.md']) {
    assert.ok(
      leakRes.issues.some((i) => i.code === 'DOC_EN_AUDIENCE_LEAK' && i.file === leakedFile),
      `应检出 ${leakedFile} 英文受众隔离违规`,
    );
  }
  assert.equal(
    leakRes.issues.some((i) => i.file === 'CHANGELOG.md' || i.file === 'docs/CONVERSATION_STATUS_HUD_ARCHITECTURE.md'),
    false,
    '不得误伤 CHANGELOG.md 历史记录或中文技术文档',
  );

  // 5. Cargo.lock 自有 crate 与 native/AppUpdateManager.swift fallback 版本/构建号校验
  const manifestRoot = await createMinimalDocRepo(t, { version: '1.4.5' });
  await writeFile(
    join(manifestRoot, 'windows/app/src-tauri/Cargo.lock'),
    'version = 4\n\n[[package]]\nname = "gravitybox-desktop"\nversion = "1.4.4"\n',
  );
  await writeFile(
    join(manifestRoot, 'windows/win-helper/Cargo.lock'),
    'version = 4\n\n[[package]]\nname = "gravitybox-win-helper"\nversion = "1.4.3"\n',
  );
  await writeFile(
    join(manifestRoot, 'native/AppUpdateManager.swift'),
    'final class AppUpdateManager {\n  var currentVersion: String {\n    return "1.4.4"\n  }\n  var currentBuildDisplay: String {\n    let buildStr = ""\n    return buildStr.isEmpty ? "10404" : buildStr\n  }\n}\n',
  );
  await writeFile(
    join(manifestRoot, '.github/ISSUE_TEMPLATE/bug_report.yml'),
    'options:\n  - "Stable (2.23.0 – 2.43.0)"\n',
  );
  const driftRes = await checkDocs({ root: manifestRoot, sourceOnly: true });
  assert.equal(driftRes.ok, false);
  assert.ok(
    driftRes.issues.some(
      (i) => i.code === 'WIN_MANIFEST_VERSION_MISMATCH' && i.file === 'windows/app/src-tauri/Cargo.lock',
    ),
  );
  assert.ok(
    driftRes.issues.some(
      (i) => i.code === 'WIN_MANIFEST_VERSION_MISMATCH' && i.file === 'windows/win-helper/Cargo.lock',
    ),
  );
  assert.equal(
    driftRes.issues.filter(
      (i) => i.code === 'MAC_MANIFEST_VERSION_MISMATCH' && i.file === 'native/AppUpdateManager.swift',
    ).length,
    2,
    '应同时检出 Swift currentVersion 与 currentBuildDisplay fallback 漂移',
  );
  assert.ok(
    driftRes.issues.some(
      (i) => i.code === 'DOC_SUPPORTED_BUNDLE_STALE' && i.file === '.github/ISSUE_TEMPLATE/bug_report.yml',
    ),
  );

  // 真实仓内 native/AppUpdateManager.swift 与两份 Cargo.lock 解析校验
  const [realPkg, realSwift, realDesktopLock, realHelperLock] = await Promise.all([
    readFile(join(REPO_ROOT, 'package.json'), 'utf8').then((s) => JSON.parse(s)),
    readFile(join(REPO_ROOT, 'native/AppUpdateManager.swift'), 'utf8'),
    readFile(join(REPO_ROOT, 'windows/app/src-tauri/Cargo.lock'), 'utf8'),
    readFile(join(REPO_ROOT, 'windows/win-helper/Cargo.lock'), 'utf8'),
  ]);
  const [rmaj, rmin, rpat] = realPkg.version.split('.').map(Number);
  const expectedRealBuild = String(rmaj * 10000 + rmin * 100 + rpat);
  assert.equal(parseSwiftFallbackVersion(realSwift), realPkg.version);
  assert.equal(parseSwiftFallbackBuildNumber(realSwift), expectedRealBuild);
  assert.equal(parseCargoLockOwnCrateVersion(realDesktopLock, 'gravitybox-desktop'), realPkg.version);
  assert.equal(parseCargoLockOwnCrateVersion(realHelperLock, 'gravitybox-win-helper'), realPkg.version);

  // 纯解析辅助单测
  assert.equal(
    parseCargoLockOwnCrateVersion(
      '[[package]]\nname = "gravitybox-desktop"\nversion = "1.4.5"\n',
      'gravitybox-desktop',
    ),
    '1.4.5',
  );
  assert.equal(parseSwiftFallbackVersion('var currentVersion: String {\n return "1.4.5"\n}\n'), '1.4.5');
  assert.equal(
    parseSwiftFallbackBuildNumber(
      'var currentBuildDisplay: String {\n return buildStr.isEmpty ? "10405" : buildStr\n}\n',
    ),
    '10405',
  );
  assert.equal(
    isChineseMarkdownDoc(
      'CONVERSATION_STATUS_HUD_ARCHITECTURE.md',
      '这是一份超过三十个中文字符的中文架构技术说明文档，用于校验中英文文档识别准确无误，不产生误报。',
    ),
    true,
  );
  assert.equal(
    isChineseMarkdownDoc('ARCHITECTURE_EN.md', '# Architecture\n\nEnglish documentation with accidental 汉化 leak.\n'),
    false,
  );
  assert.deepEqual(
    parseSupportedAppVersionsSource("export const SUPPORTED_APP_VERSIONS = Object.freeze(['2.23.0', '2.43.1']);"),
    { versions: ['2.23.0', '2.43.1'], minVersion: '2.23.0', latestVersion: '2.43.1' },
  );
});

test('XPLAT-06: dev-backend、dev-win、real-acceptance、update-acceptance、serve-fixture 清除退役脚本与旧全局标记', async (t) => {
  const [devSrc, devWinSrc, realSrc, updateSrc, serveSrc] = await Promise.all([
    readFile(join(REPO_ROOT, 'tools/dev-backend.mjs'), 'utf8'),
    readFile(join(REPO_ROOT, 'tools/dev-win.mjs'), 'utf8'),
    readFile(join(REPO_ROOT, 'tools/real-acceptance.mjs'), 'utf8'),
    readFile(join(REPO_ROOT, 'tools/update-acceptance.mjs'), 'utf8'),
    readFile(join(REPO_ROOT, 'test/serve-fixture.mjs'), 'utf8'),
  ]);
  assert.equal(devSrc.includes('regex-safety'), false);
  assert.equal(devSrc.includes('dist/engine.js'), false);
  assert.match(devSrc, /dist\/hud-runtime\.js/);
  assert.equal(devWinSrc.includes('regex-safety'), false);

  assert.equal(realSrc.includes('__GRAVITYBOX_ENGINE_V1__'), false);
  assert.equal(realSrc.includes('__gravitybox_micro_patch__'), false);
  assert.match(realSrc, /__GRAVITYBOX_HUD_V1__/);
  assert.match(realSrc, /\[data-gravitybox-hud\]/);

  assert.equal(updateSrc.includes('词典门禁-'), false);
  assert.equal(updateSrc.includes('绝不触碰词典'), false);

  assert.equal(serveSrc.includes('runtime/engine.js'), false);
  assert.equal(serveSrc.includes('dict/base.json'), false);
  assert.match(serveSrc, /dist\/hud-runtime\.js/);
  assert.match(serveSrc, /__GRAVITYBOX_HUD_BOOT__/);

  // update-acceptance 剥离旧摘要中的退役 dictionaryGates 字段
  const dir = await makeTempDir(t, 'gb-upd-acc-');
  await writeFile(join(dir, 'package.json'), JSON.stringify({ version: '1.4.5' }));
  const collected = await collectAcceptance({
    root: dir,
    installedApp: join(dir, 'missing-app'),
    stagingApp: join(dir, 'missing-stage'),
    signatureProbe: async () => ({ available: false, strictVerified: false, identity: [] }),
  });
  assert.equal('dictionaryGates' in collected.automated, false);
  const merged = buildSummary(
    { automated: { dictionaryGates: ['2.42.0'], dictionaryGateFailed: ['2.41.0'], nativePageLayouts: 36 } },
    collected,
  );
  assert.equal('dictionaryGates' in merged.automated, false);
  assert.equal('dictionaryGateFailed' in merged.automated, false);
  assert.equal(merged.automated.nativePageLayouts, 36);
});

test('GATE-14 (release-publish-checks): SLSA resolvedDependencies URI 精确前缀与路径边界校验，阻断伪造域名与仓库后缀', async () => {
  const repo = 'Enzoo404/gravitybox';
  for (const good of [
    `git+https://github.com/${repo}@refs/tags/v1.4.5`,
    `https://github.com/${repo}`,
    `https://github.com/${repo}/`,
    `git+https://github.com/${repo}.git@refs/tags/v1.4.5`,
    `https://GITHUB.COM/enzoo404/GRAVITYBOX@refs/tags/v1.4.5`,
  ]) {
    assert.equal(matchesGitHubRepoDependencyUri(good, repo), true, `合法 URI 应匹配：${good}`);
  }
  for (const bad of [
    `git+https://evil-github.com/${repo}@refs/tags/v1.4.5`,
    `https://evil.example/github.com/${repo}@refs/tags/v1.4.5`,
    `git+https://github.com/${repo}-fork@refs/tags/v1.4.5`,
    `git+https://github.com/${repo}.evil.com@refs/tags/v1.4.5`,
    `http://github.com/${repo}@refs/tags/v1.4.5`,
    `git+https://github.com/other/repo?next=github.com/${repo}`,
  ]) {
    assert.equal(matchesGitHubRepoDependencyUri(bad, repo), false, `伪造 URI 必须拒绝：${bad}`);
  }

  // 端到端校验 verifyArtifactProvenanceAttestations 拒绝伪造依赖 URI
  const commit = 'a'.repeat(40);
  const version = '1.4.5';
  const tag = `v${version}`;
  const shas = { dmg: '1'.repeat(64), zip: '2'.repeat(64), exe: '3'.repeat(64) };
  const makeRecord = (name, sha256, depUri) => ({
    statement: {
      predicateType: 'https://slsa.dev/provenance/v1',
      subject: [{ name, digest: { sha256 } }],
      predicate: {
        buildDefinition: {
          externalParameters: {
            workflow: {
              repository: `https://github.com/${repo}`,
              path: '.github/workflows/release.yml',
              ref: `refs/tags/${tag}`,
            },
          },
          resolvedDependencies: [{ uri: depUri, digest: { gitCommit: commit } }],
        },
      },
    },
  });

  const spoofedApi = async (path) => {
    if (path.endsWith(shas.dmg)) {
      return {
        attestations: [
          makeRecord(
            `GravityBox-${version}-arm64.dmg`,
            shas.dmg,
            `git+https://github.com/${repo}-spoofed@refs/tags/${tag}`,
          ),
        ],
      };
    }
    if (path.endsWith(shas.zip)) {
      return {
        attestations: [
          makeRecord(
            `GravityBox-${version}-win-x64.zip`,
            shas.zip,
            `git+https://evil-github.com/${repo}@refs/tags/${tag}`,
          ),
        ],
      };
    }
    return {
      attestations: [
        makeRecord(
          `GravityBox-${version}-win-x64-setup.exe`,
          shas.exe,
          `git+https://github.com/${repo}@refs/tags/${tag}`,
        ),
      ],
    };
  };

  await assert.rejects(
    verifyArtifactProvenanceAttestations({
      api: spoofedApi,
      context: { version, tag, commit },
      expectedShas: shas,
      repository: repo,
    }),
    /签发提交与标签提交/,
  );
});
