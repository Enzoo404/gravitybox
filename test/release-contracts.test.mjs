import test from "node:test";
import { describe as describeContractGroup } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sourceDigest, vendorEvidence, includeSourceDigestPath, collectReleaseArtifacts, assertReleaseArtifacts } from "../tools/release-integrity.mjs";
import { checkDocs } from "../tools/check-docs.mjs";
import { includePackagedAssetPath, escapeXml, computeMacBuildNumber, validateLocalizations } from "../tools/package-mac.mjs";
import {
  REQUIRED_MAC_BUNDLE_FILES,
  validateMacBundleLayout,
  validateMacBuildInfo,
  renderMacSmokeSummaryMarkdown,
} from "../tools/smoke-test-mac-package.mjs";
import {
  DEFAULT_CASK_TEMPLATE_REL,
  renderHomebrewCask,
  updateHomebrewCask,
} from "../tools/update-homebrew-cask.mjs";

// Fixture state and hooks are scoped to this group; child cases run serially.
describeContractGroup("发行完整性 · optimization-20261022", { concurrency: false }, async () => {

const fixture=async fn=>{const dir=await mkdtemp(join(tmpdir(),'gb-opt-'));try{return await fn(dir);}finally{await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:50});}};

test('文档检查重算源码摘要，旧stamp不能掩盖当前修改',()=>fixture(async dir=>{
 for(const name of ['src','runtime','native','tools','test','dict','ui-strings','assets','licenses','.cache'])await mkdir(join(dir,name));
 for(const name of ['package-lock.json','tsconfig.json','README.md','THIRD_PARTY_NOTICES.md'])await writeFile(join(dir,name),'fixture');await writeFile(join(dir,'package.json'),'{"version":"0.9.0"}');const digest=await sourceDigest(dir);await writeFile(join(dir,'.cache','verified-release.json'),JSON.stringify({digest}));await writeFile(join(dir,'src','change.ts'),'changed');const result=await checkDocs({root:dir,installedApp:join(dir,'missing'),accountsPath:join(dir,'missing.json')});assert.ok(result.issues.some(i=>i.code==='SOURCE_NOT_VERIFIED'));
}));
});

// Fixture state and hooks are scoped to this group; child cases run serially.
describeContractGroup("发行完整性 · repair-20261023", { concurrency: false }, async () => {
async function fixture(t){const d=await mkdtemp(join(tmpdir(),'gb-repair-'));t.after(async()=>{try{await rm(d,{recursive:true,force:true,maxRetries:10,retryDelay:50});}catch{}});return d;}
test('已验证脚本清单拒绝仅改dist，源码未变化也不能打包',async t=>{const d=await fixture(t);await mkdir(join(d,'src'));await mkdir(join(d,'dist'));await writeFile(join(d,'src/a.ts'),'source');await writeFile(join(d,'dist/a.js'),'A');await writeFile(join(d,'dist/engine.js'),'runtime');await writeFile(join(d,'dist/hud-runtime.js'),'hud');await writeFile(join(d,'dist/workspace-runtime.js'),'workspace');const manifest=await collectReleaseArtifacts(d);await assertReleaseArtifacts(d,manifest);await writeFile(join(d,'dist/a.js'),'B');await assert.rejects(assertReleaseArtifacts(d,manifest),/已变化/);await writeFile(join(d,'dist/a.js'),'A');await writeFile(join(d,'dist/hud-runtime.js'),'hud-tampered');await assert.rejects(assertReleaseArtifacts(d,manifest),/已变化/);await writeFile(join(d,'dist/hud-runtime.js'),'hud');await writeFile(join(d,'dist/workspace-runtime.js'),'workspace-tampered');await assert.rejects(assertReleaseArtifacts(d,manifest),/已变化/);});
});

// Fixture state and hooks are scoped to this group; child cases run serially.
describeContractGroup("发行完整性 · release-1.1.1-contracts", { concurrency: false }, async () => {
  async function makeFixture(t) {
    const dir = await mkdtemp(join(tmpdir(), 'gb-rel111-'));
    t.after(async () => {
      try {
        await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch {}
    });
    return dir;
  }

  test('sourceDigest 忽略 .DS_Store、assets/screenshots 与不进包仓库文档，仍纳入随包法律文件与 workflow', async t => {
    const d = await makeFixture(t);
    for (const dirName of ['src', 'runtime', 'native', 'tools', 'test', 'dict', 'ui-strings', 'assets/screenshots', 'licenses', '.github/workflows']) {
      await mkdir(join(d, dirName), { recursive: true });
    }
    for (const fileName of ['package-lock.json', 'tsconfig.json', 'LICENSE', 'README.md', 'README_ZH.md', 'README.zh-CN.md', 'THIRD_PARTY_NOTICES.md', 'README_EN.md', 'CHANGELOG.md', 'PROJECT.md', 'SECURITY.md']) {
      await writeFile(join(d, fileName), 'fixture');
    }
    await writeFile(join(d, 'package.json'), '{"version":"1.1.1"}');
    await writeFile(join(d, '.github/workflows/ci.yml'), 'name: ci\n');

    const baseDigest = await sourceDigest(d);
    await writeFile(join(d, 'src/.DS_Store'), 'junk');
    await writeFile(join(d, 'assets/.DS_Store'), 'junk');
    await writeFile(join(d, 'assets/screenshots/about.png'), 'png-bytes');
    for (const doc of ['CHANGELOG.md', 'README.md', 'README_ZH.md', 'README.zh-CN.md', 'README_EN.md', 'PROJECT.md', 'SECURITY.md']) {
      await writeFile(join(d, doc), `updated ${doc}`);
    }
    assert.equal(await sourceDigest(d), baseDigest);

    await writeFile(join(d, 'LICENSE'), 'updated license');
    const afterLicense = await sourceDigest(d);
    assert.notEqual(afterLicense, baseDigest);

    await writeFile(join(d, 'THIRD_PARTY_NOTICES.md'), 'updated notices');
    const afterNotices = await sourceDigest(d);
    assert.notEqual(afterNotices, afterLicense);

    await writeFile(join(d, '.github/workflows/ci.yml'), 'name: ci-v2\n');
    assert.notEqual(await sourceDigest(d), afterNotices);

    assert.equal(includeSourceDigestPath('assets/screenshots/settings.png'), false);
    assert.equal(includeSourceDigestPath('src/.DS_Store'), false);
    assert.equal(includeSourceDigestPath('assets/i18n/en.json'), true);
  });

  test('checkDocs --source-only 覆盖双语文档与 CHANGELOG，且不泄露账号明文', async t => {
    const d = await makeFixture(t);
    for (const dirName of ['src', 'runtime', 'native', 'tools', 'test', 'dict', 'ui-strings', 'assets/screenshots', 'licenses']) {
      await mkdir(join(d, dirName), { recursive: true });
    }
    for (const fileName of ['package-lock.json', 'tsconfig.json', 'THIRD_PARTY_NOTICES.md']) {
      await writeFile(join(d, fileName), 'fixture');
    }
    await writeFile(join(d, 'package.json'), '{"version":"1.1.1"}');
    await writeFile(join(d, 'README.md'), '<h1>GravityBox</h1>\n(`GravityBox v1.1.1`)\n');
    await writeFile(join(d, 'README_ZH.md'), '<h1>GravityBox</h1>\n(`GravityBox v1.1.0`)\n');
    await writeFile(join(d, 'README.zh-CN.md'), '<h1>GravityBox</h1>\n(`GravityBox v1.1.0`)\n');
    await writeFile(join(d, 'README_EN.md'), '<h1>GravityBox</h1>\n(`GravityBox v1.1.0`)\n');
    await writeFile(join(d, 'CHANGELOG.md'), '## [Unreleased]\n\n## [1.1.0] - 2026-11-01\n\n[Unreleased]: https://github.com/example/repo/compare/v1.1.0...HEAD\n[1.1.0]: https://github.com/example/repo/compare/v1.0.0...v1.1.0\n');
    await writeFile(join(d, 'PROJECT.md'), '# PROJECT.md — GravityBox (`1.1.0`)\n');
    await writeFile(join(d, 'assets/screenshots/README.md'), '- `about.png`: About window (`v1.1.0`).\n');

    const sourceCheck = await checkDocs({
      root: d,
      installedApp: join(d, 'missing-app'),
      accountsPath: join(d, 'missing-accounts.json'),
      sourceOnly: true,
    });
    assert.equal(sourceCheck.ok, false);
    assert.ok(sourceCheck.checked >= 6);
    assert.ok(sourceCheck.issues.some(i => i.code === 'DOC_VERSION_MISMATCH' && i.file === 'README_ZH.md'));
    assert.ok(sourceCheck.issues.some(i => i.code === 'DOC_VERSION_MISMATCH' && i.file === 'README.zh-CN.md'));
    assert.ok(sourceCheck.issues.some(i => i.code === 'DOC_VERSION_MISMATCH' && i.file === 'README_EN.md'));
    assert.ok(sourceCheck.issues.some(i => i.code === 'DOC_VERSION_MISMATCH' && i.file === 'PROJECT.md'));
    assert.ok(sourceCheck.issues.some(i => i.code === 'DOC_VERSION_MISMATCH' && i.file === 'assets/screenshots/README.md'));
    assert.ok(sourceCheck.issues.some(i => i.code === 'CHANGELOG_VERSION_MISSING' && i.file === 'CHANGELOG.md'));
    assert.ok(sourceCheck.issues.some(i => i.code === 'CHANGELOG_UNRELEASED_LINK_STALE' && i.file === 'CHANGELOG.md'));
    assert.ok(sourceCheck.issues.some(i => i.code === 'CHANGELOG_VERSION_LINK_MISSING' && i.file === 'CHANGELOG.md'));

    await writeFile(join(d, 'README.md'), '<h1>GravityBox</h1>\n(`GravityBox v1.1.1`)\nold@example.test\nbot@users.noreply.github.com\n');
    await writeFile(join(d, 'accounts.json'), JSON.stringify({
      current_account_id: 'a',
      accounts: [
        { id: 'a', email: 'secret-pool@example.test' },
        { id: 'b', email: 'second@example.test' },
      ],
    }));
    const emailCheck = await checkDocs({
      root: d,
      installedApp: join(d, 'missing-app'),
      accountsPath: join(d, 'accounts.json'),
      sourceOnly: false,
    });
    const staleEmailIssue = emailCheck.issues.find(i => i.code === 'DOC_ACCOUNT_STALE');
    assert.ok(staleEmailIssue);
    assert.equal(staleEmailIssue.message.includes('secret-pool@example.test'), false);
    assert.equal(staleEmailIssue.message.includes('second@example.test'), false);
    assert.ok(staleEmailIssue.message.includes('号池共 2 个账号'));
  });

  test('package-mac.mjs 纯辅助函数校验资源过滤、XML 转义、构建号与本地化列表', () => {
    assert.equal(includePackagedAssetPath('model-icons/sources.json'), false);
    assert.equal(includePackagedAssetPath('i18n/.DS_Store'), false);
    assert.equal(includePackagedAssetPath('i18n/zh-Hans.json'), true);
    assert.equal(escapeXml('a&b<c>"d\'e'), 'a&amp;b&lt;c&gt;&quot;d&apos;e');
    assert.equal(computeMacBuildNumber('1.1.1'), 10101);
    assert.throws(() => computeMacBuildNumber('1.100.0'), /上限/);
    assert.throws(() => computeMacBuildNumber('1.1.1-beta'), /无效/);
    assert.deepEqual(validateLocalizations(['en', 'zh-Hans', 'en']), ['en', 'zh-Hans']);
    assert.throws(() => validateLocalizations([]), /不能为空/);
    assert.throws(() => validateLocalizations(['en<script>']), /无效/);
  });

  test('P1-29: sourceDigest 在有无 vendor/ 目录时完全一致，vendorEvidence 独立记录官方包校验和', async t => {
    const d = await makeFixture(t);
    for (const dirName of ['src', 'runtime', 'native', 'tools', 'test', 'dict', 'ui-strings', 'assets', 'licenses']) {
      await mkdir(join(d, dirName), { recursive: true });
    }
    for (const fileName of ['package.json', 'package-lock.json', 'tsconfig.json', 'README.md', 'THIRD_PARTY_NOTICES.md']) {
      await writeFile(join(d, fileName), 'fixture');
    }

    const digestWithoutVendor = await sourceDigest(d);
    const evBefore = await vendorEvidence(d);
    assert.equal(evBefore.present, false);
    assert.equal(evBefore.digest, null);

    await mkdir(join(d, 'vendor/antigravity/2.34.0'), { recursive: true });
    await writeFile(join(d, 'vendor/antigravity/2.34.0/main.js'), 'official bundle v1');
    assert.equal(await sourceDigest(d), digestWithoutVendor, '增加 vendor 官方包不得改变 sourceDigest');

    const evV1 = await vendorEvidence(d);
    assert.equal(evV1.present, true);
    assert.ok(evV1.versions['2.34.0']);
    assert.equal(evV1.versions['2.34.0'].files, 1);

    await writeFile(join(d, 'vendor/antigravity/2.34.0/main.js'), 'official bundle v2');
    assert.equal(await sourceDigest(d), digestWithoutVendor);
    const evV2 = await vendorEvidence(d);
    assert.notEqual(evV2.digest, evV1.digest, 'vendor 变动应反映在 vendorEvidence.digest 中');
    assert.notEqual(evV2.versions['2.34.0'].sha256, evV1.versions['2.34.0'].sha256);
  });

  test('smoke-test-mac-package 纯函数校验包布局、build-info 与摘要渲染', async t => {
    const appDir = await makeFixture(t);
    const missing = validateMacBundleLayout(appDir);
    assert.equal(missing.ok, false);
    assert.equal(missing.missing.length, REQUIRED_MAC_BUNDLE_FILES.length);

    for (const rel of REQUIRED_MAC_BUNDLE_FILES) {
      const target = join(appDir, ...rel.split('/'));
      await mkdir(join(target, '..'), { recursive: true });
      await writeFile(target, 'fixture\n', 'utf8');
    }
    assert.deepEqual(validateMacBundleLayout(appDir), { ok: true, missing: [] });

    const digest = 'a'.repeat(64);
    assert.deepEqual(
      validateMacBuildInfo(
        { version: '1.3.0', sourceDigest: digest, revision: digest.slice(0, 8) },
        { expectedVersion: '1.3.0', expectedSourceDigest: digest },
      ),
      { ok: true, errors: [] },
    );
    const mismatch = validateMacBuildInfo(
      { version: '1.2.9', sourceDigest: digest, revision: 'deadbeef' },
      { expectedVersion: '1.3.0', expectedSourceDigest: 'b'.repeat(64) },
    );
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.errors.length, 3);

    const md = renderMacSmokeSummaryMarkdown({
      ok: true,
      version: '1.3.0',
      steps: [{ name: 'Unix Socket | IPC', ok: true, durationMs: 185, detail: 'ok | socket=0600' }],
    });
    assert.match(md, /macOS 打包产物实运行冒烟测试 \(v1\.3\.0\)/);
    assert.match(md, /Unix Socket \\\| IPC/);
  });

  test('CI 工作流安全与双端隔离契约：全量 SHA 锁定、路径隔离与打包冒烟集成', async () => {
    const workflowsDir = fileURLToPath(new URL('../.github/workflows', import.meta.url));
    const files = (await readdir(workflowsDir)).filter(name => name.endsWith('.yml') || name.endsWith('.yaml')).sort();
    assert.ok(files.length >= 6);

    const shaUsesRe = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*@[0-9a-f]{40}$/;
    const contentsByFile = new Map();
    for (const name of files) {
      const text = await readFile(join(workflowsDir, name), 'utf8');
      contentsByFile.set(name, text);
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const match = /^(?:-\s*)?uses:\s*([^\s#]+)/.exec(line);
        if (match) {
          assert.match(match[1], shaUsesRe, `${name} 存在未使用 40 位 commit SHA 锁定的 Action：${match[1]}`);
        }
      }
    }

    const ciYml = contentsByFile.get('ci.yml') ?? '';
    assert.match(ciYml, /windows\/\*/);
    assert.match(ciYml, /tools\/smoke-test-win-package\.mjs/);
    assert.match(ciYml, /unit_dict:/);
    assert.match(ciYml, /browser_e2e:/);
    assert.match(ciYml, /native_swift:/);
    assert.match(ciYml, /node --test test\/release-contracts\.test\.mjs/);
    assert.match(ciYml, /assets\/ui-extraction-manifest\.json/);

    const pkg = JSON.parse(await readFile(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'));
    assert.equal(pkg.scripts['smoke:mac'], 'node tools/smoke-test-mac-package.mjs');
    assert.equal(pkg.scripts['smoke:win'], 'node tools/smoke-test-win-package.mjs');
    assert.match(pkg.scripts['package:mac:full'], /tools\/smoke-test-mac-package\.mjs/);

    const ciWinYml = contentsByFile.get('ci-windows.yml') ?? '';
    assert.match(ciWinYml, /paths-ignore:/);
    assert.match(ciWinYml, /native\/\*\*/);
    const ciWinPushSection = ciWinYml.split(/\r?\n\s*pull_request:/)[0] ?? '';
    assert.equal(
      /paths-ignore:/.test(ciWinPushSection),
      false,
      'ci-windows.yml 的 on.push 不得配置 paths-ignore，避免 main 合入跳过 Windows CI 阻塞 verifyDualPlatformCiSuccess',
    );

    const pkgWinYml = contentsByFile.get('package-windows.yml') ?? '';
    assert.match(pkgWinYml, /node tools\/smoke-test-win-package\.mjs/);

    const releaseYml = contentsByFile.get('release.yml') ?? '';
    assert.match(releaseYml, /node tools\/smoke-test-mac-package\.mjs/);

    assert.match(ciYml, /git diff --name-only "\$\{BASE\}\.\.\.HEAD"/, 'PR 变更路由必须使用三点 diff 防主分支推进误触发');
    assert.equal(ciWinYml.includes("'tools/native-target.mjs'"), false, 'ci-windows.yml 不得忽略 release-integrity 静态依赖的 tools/native-target.mjs');

    const macSmokeSrc = await readFile(new URL('../tools/smoke-test-mac-package.mjs', import.meta.url), 'utf8');
    assert.match(macSmokeSrc, /hdiutil',\s*\['attach',\s*'-nobrowse',\s*'-readonly'/, 'macOS 冒烟脚本在非 stage-only 模式下必须只读挂载校验 DMG 内部包');
    assert.match(macSmokeSrc, /HOME:\s*fakeHome/, 'macOS 冒烟子进程必须隔离 HOME');
    assert.match(macSmokeSrc, /GRAVITYBOX_DISABLE_AUTO_DICTIONARY_NETWORK:\s*'1'/);
    assert.match(macSmokeSrc, /GRAVITYBOX_DISABLE_AUTO_QUOTA_REFRESH:\s*'1'/);
  });

  test('checkDocs --source-only 校验 AGENTS.md 版本上限与 Windows 清单版本一致性', async t => {
    const d = await makeFixture(t);
    for (const dirName of [
      'src', 'runtime', 'native', 'tools', 'test', 'dict', 'ui-strings',
      'assets/screenshots', 'licenses', 'windows/app/src-tauri', 'windows/win-helper',
    ]) {
      await mkdir(join(d, dirName), { recursive: true });
    }
    for (const fileName of ['package-lock.json', 'tsconfig.json', 'THIRD_PARTY_NOTICES.md']) {
      await writeFile(join(d, fileName), 'fixture');
    }
    await writeFile(join(d, 'package.json'), JSON.stringify({ version: '1.3.0' }));
    await writeFile(join(d, 'src/bundle.ts'), "export const SUPPORTED_BUNDLES = new Map([['2.36.0', 'abc']]);\n");
    await writeFile(join(d, 'README.md'), '<h1>GravityBox</h1>\n(`GravityBox v1.3.0`)\n2.23.0–2.36.0\n');
    await writeFile(join(d, 'AGENTS.md'), '# GravityBox (`v1.3.0`)\n2.23.0–2.35.2\n');

    await writeFile(join(d, 'windows/app/package.json'), JSON.stringify({ name: 'win-app', version: '1.2.2' }));
    await writeFile(join(d, 'windows/app/package-lock.json'), JSON.stringify({ version: '1.3.0', packages: { '': { version: '1.2.2' } } }));
    await writeFile(join(d, 'windows/app/src-tauri/tauri.conf.json'), JSON.stringify({ version: '1.2.2' }));
    await writeFile(join(d, 'windows/app/src-tauri/Cargo.toml'), '[package]\nname = "gravitybox-desktop"\nversion = "1.2.2"\n[dependencies]\nserde = { version = "1" }\n');
    await writeFile(join(d, 'windows/win-helper/Cargo.toml'), '[package]\nname = "gravitybox-win-helper"\nversion = "1.2.2"\n');

    const bad = await checkDocs({ root: d, sourceOnly: true });
    assert.equal(bad.ok, false);
    assert.ok(bad.issues.some(i => i.code === 'DOC_SUPPORTED_BUNDLE_STALE' && i.file === 'AGENTS.md'));
    for (const winRel of [
      'windows/app/package.json',
      'windows/app/package-lock.json',
      'windows/app/src-tauri/tauri.conf.json',
      'windows/app/src-tauri/Cargo.toml',
      'windows/win-helper/Cargo.toml',
    ]) {
      assert.ok(
        bad.issues.some(i => i.code === 'WIN_MANIFEST_VERSION_MISMATCH' && i.file === winRel),
        `应检出 ${winRel} 版本不一致`,
      );
    }

    await writeFile(join(d, 'AGENTS.md'), '# GravityBox (`v1.3.0`)\n2.23.0–2.36.0\n');
    await writeFile(join(d, 'windows/app/package.json'), JSON.stringify({ name: 'win-app', version: '1.3.0' }));
    await writeFile(join(d, 'windows/app/package-lock.json'), JSON.stringify({ version: '1.3.0', packages: { '': { version: '1.3.0' } } }));
    await writeFile(join(d, 'windows/app/src-tauri/tauri.conf.json'), JSON.stringify({ version: '1.3.0' }));
    await writeFile(join(d, 'windows/app/src-tauri/Cargo.toml'), '[package]\nname = "gravitybox-desktop"\nversion = "1.3.0"\n[dependencies]\nserde = { version = "1" }\n');
    await writeFile(join(d, 'windows/win-helper/Cargo.toml'), '[package]\nname = "gravitybox-win-helper"\nversion = "1.3.0"\n');

    const good = await checkDocs({ root: d, sourceOnly: true });
    assert.equal(good.ok, true, `修正后不应再报错：${JSON.stringify(good.issues)}`);
  });

  test('Homebrew Cask 模板渲染、双重 SHA-256 交叉校验与同步 workflow 草案 SHA 锁定', async t => {
    const d = await makeFixture(t);
    const repoRoot = fileURLToPath(new URL('../', import.meta.url));
    const templatePath = join(repoRoot, DEFAULT_CASK_TEMPLATE_REL);
    const templateText = await readFile(templatePath, 'utf8');
    const hash = 'a'.repeat(64);

    const rendered = renderHomebrewCask({ template: templateText, version: '1.3.0', sha256: hash });
    assert.match(rendered, /version "1\.3\.0"/);
    assert.match(rendered, new RegExp(`sha256 "${hash}"`));
    assert.match(rendered, /depends_on arch: :arm64/);
    assert.match(rendered, /depends_on macos: :sonoma/);
    assert.match(rendered, /quit:\s+"local\.gravitybox\.app"/);
    assert.match(rendered, /launchctl:\s+"local\.gravitybox\.lifecycle"/);
    assert.match(rendered, /~\/Library\/Application Support\/GravityBox/);
    assert.match(rendered, /xattr -cr \/Applications\/GravityBox\.app/);

    await writeFile(join(d, 'package.json'), JSON.stringify({ version: '1.3.0' }));
    await mkdir(join(d, '成品'), { recursive: true });
    const manifestPath = join(d, '成品', 'release-manifest.json');
    const sidecarPath = join(d, '成品', 'GravityBox-1.3.0-arm64.dmg.sha256');
    const outPath = join(d, 'out', 'Casks', 'gravitybox.rb');
    await writeFile(
      manifestPath,
      JSON.stringify({
        schema: 1,
        tag: 'v1.3.0',
        version: '1.3.0',
        dmg: { name: 'GravityBox-1.3.0-arm64.dmg', sha256: hash },
      })
    );
    await writeFile(sidecarPath, `${hash}  GravityBox-1.3.0-arm64.dmg\n`);

    const written = await updateHomebrewCask({
      projectRoot: d,
      templatePath,
      outPath,
      manifestPath,
      sidecarPath,
    });
    assert.equal(written.changed, true);
    assert.equal(written.version, '1.3.0');
    assert.equal(written.sha256, hash);

    const checked = await updateHomebrewCask({
      projectRoot: d,
      templatePath,
      outPath,
      manifestPath,
      sidecarPath,
      check: true,
    });
    assert.equal(checked.changed, false);

    // manifest 与 sidecar 哈希不一致必须失败关闭
    await writeFile(sidecarPath, `${'b'.repeat(64)}  GravityBox-1.3.0-arm64.dmg\n`);
    await assert.rejects(
      () => updateHomebrewCask({ projectRoot: d, templatePath, outPath, manifestPath, sidecarPath }),
      /交叉校验不一致/
    );

    // 同步 workflow 草案同样遵守 40 位 commit SHA 锁定
    const tapDraft = await readFile(join(repoRoot, 'tools', 'homebrew', 'sync-homebrew-tap.yml.example'), 'utf8');
    const shaUsesRe = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*@[0-9a-f]{40}$/;
    let usesCount = 0;
    for (const rawLine of tapDraft.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const m = /^(?:-\s*)?uses:\s*([^\s#]+)/.exec(line);
      if (m) {
        usesCount += 1;
        assert.match(m[1], shaUsesRe, `sync-homebrew-tap.yml.example 必须使用 40 位 SHA 锁定：${m[1]}`);
      }
    }
    assert.ok(usesCount >= 3);
    assert.match(
      tapDraft,
      /rel\.draft !== false \|\| rel\.prerelease !== false/,
      'sync-homebrew-tap.yml.example 必须同步拒绝 draft/prerelease 校验',
    );
    assert.match(
      tapDraft,
      /dmgAsset\.digest/,
      'sync-homebrew-tap.yml.example 必须同步包含 DMG 摘要与 sidecar 交叉校验逻辑',
    );
  });
});

test('Windows workflow uploads its checkout-bound provenance manifest', async () => {
  const workflow = await readFile(new URL('../.github/workflows/package-windows.yml', import.meta.url), 'utf8');
  assert.match(workflow, /node windows\/tools\/release-manifest\.mjs --installer/);
  assert.match(workflow, /成品\/release-manifest-win\.json/);
});
