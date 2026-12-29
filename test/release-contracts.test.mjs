import test from "node:test";
import { describe as describeContractGroup } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sourceDigest, windowsSourceDigest, vendorEvidence, includeSourceDigestPath, collectReleaseArtifacts, assertReleaseArtifacts } from "../tools/release-integrity.mjs";
import {
  assertKnownVersions,
  buildInfoPayload,
  compareVersions,
  describeValidationScope,
  parseTargetAppVersionArg,
  readRecordedScope,
  recordedScopeFields,
  resolvePackagingScope,
  resolveValidationScope,
  VALIDATION_SCOPE_ALL,
  VALIDATION_SCOPE_TARGETED,
} from "../tools/release-scope.mjs";
import { SUPPORTED_APP_VERSIONS } from "../tools/lib/supported-versions.mjs";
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
 for(const name of ['src','runtime','native','tools','test','assets','licenses','.cache/gate'])await mkdir(join(dir,name),{recursive:true});
 for(const name of ['package-lock.json','tsconfig.json','README.md','THIRD_PARTY_NOTICES.md'])await writeFile(join(dir,name),'fixture');await writeFile(join(dir,'package.json'),'{"version":"0.9.0"}');const digest=await sourceDigest(dir);await writeFile(join(dir,'.cache','gate','verified-release.json'),JSON.stringify({digest}));await writeFile(join(dir,'src','change.ts'),'changed');const result=await checkDocs({root:dir,installedApp:join(dir,'missing'),accountsPath:join(dir,'missing.json')});assert.ok(result.issues.some(i=>i.code==='SOURCE_NOT_VERIFIED'));
}));
});

// Fixture state and hooks are scoped to this group; child cases run serially.
describeContractGroup("发行完整性 · repair-20261023", { concurrency: false }, async () => {
async function fixture(t){const d=await mkdtemp(join(tmpdir(),'gb-repair-'));t.after(async()=>{try{await rm(d,{recursive:true,force:true,maxRetries:10,retryDelay:50});}catch{}});return d;}
test('已验证脚本清单拒绝仅改dist，源码未变化也不能打包',async t=>{const d=await fixture(t);await mkdir(join(d,'src'));await mkdir(join(d,'dist'));await writeFile(join(d,'src/a.ts'),'source');await writeFile(join(d,'dist/a.js'),'A');await writeFile(join(d,'dist/hud-runtime.js'),'hud');const manifest=await collectReleaseArtifacts(d);await assertReleaseArtifacts(d,manifest);await writeFile(join(d,'dist/a.js'),'B');await assert.rejects(assertReleaseArtifacts(d,manifest),/已变化/);await writeFile(join(d,'dist/a.js'),'A');await writeFile(join(d,'dist/hud-runtime.js'),'hud-tampered');await assert.rejects(assertReleaseArtifacts(d,manifest),/已变化/);});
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
    for (const dirName of ['src', 'runtime', 'native', 'tools', 'test', 'assets/screenshots', 'licenses', '.github/workflows']) {
      await mkdir(join(d, dirName), { recursive: true });
    }
    for (const fileName of ['package-lock.json', 'tsconfig.json', 'LICENSE', 'README.md', 'README_ZH.md', 'THIRD_PARTY_NOTICES.md', 'CHANGELOG.md', 'PROJECT.md', 'SECURITY.md']) {
      await writeFile(join(d, fileName), 'fixture');
    }
    await writeFile(join(d, 'package.json'), '{"version":"1.1.1"}');
    await writeFile(join(d, '.github/workflows/ci.yml'), 'name: ci\n');

    const baseDigest = await sourceDigest(d);
    await writeFile(join(d, 'src/.DS_Store'), 'junk');
    await writeFile(join(d, 'assets/.DS_Store'), 'junk');
    await writeFile(join(d, 'assets/screenshots/about.png'), 'png-bytes');
    for (const doc of ['CHANGELOG.md', 'README.md', 'README_ZH.md', 'PROJECT.md', 'SECURITY.md']) {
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
    const afterWorkflow = await sourceDigest(d);
    assert.notEqual(afterWorkflow, afterNotices);

    await writeFile(join(d, 'tsconfig.runtime.json'), '{"compilerOptions":{"strict":false}}\n');
    const withRuntimeTsconfig = await sourceDigest(d);
    const winWithRuntimeTsconfig = await windowsSourceDigest(d);
    assert.notEqual(withRuntimeTsconfig, afterWorkflow);
    await writeFile(join(d, 'tsconfig.runtime.json'), '{"compilerOptions":{"strict":true}}\n');
    assert.notEqual(await sourceDigest(d), withRuntimeTsconfig, '修改 tsconfig.runtime.json 必须使核心 sourceDigest 失效');
    assert.notEqual(await windowsSourceDigest(d), winWithRuntimeTsconfig, '修改 tsconfig.runtime.json 必须使 Windows sourceDigest 失效');

    assert.equal(includeSourceDigestPath('assets/screenshots/settings.png'), false);
    assert.equal(includeSourceDigestPath('src/.DS_Store'), false);
    assert.equal(includeSourceDigestPath('assets/i18n/en.json'), true);
  });

  test('checkDocs --source-only 覆盖双语文档与 CHANGELOG，且不泄露账号明文', async t => {
    const d = await makeFixture(t);
    for (const dirName of ['src', 'runtime', 'native', 'tools', 'test', 'assets/screenshots', 'licenses']) {
      await mkdir(join(d, dirName), { recursive: true });
    }
    for (const fileName of ['package-lock.json', 'tsconfig.json', 'THIRD_PARTY_NOTICES.md']) {
      await writeFile(join(d, fileName), 'fixture');
    }
    await writeFile(join(d, 'package.json'), '{"version":"1.1.1"}');
    await writeFile(join(d, 'README.md'), '<h1>GravityBox</h1>\n(`GravityBox v1.1.1`)\n');
    await writeFile(join(d, 'README_ZH.md'), '<h1>GravityBox</h1>\n(`GravityBox v1.1.0`)\n');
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
    for (const dirName of ['src', 'runtime', 'native', 'tools', 'test', 'assets', 'licenses']) {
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
          const ref = match[1];
          if (/^\.\/\.github\/workflows\/[A-Za-z0-9_.-]+\.yml$/.test(ref)) {
            assert.ok(files.includes(ref.split('/').pop()), `${name} 引用的本地可复用工作流不存在：${ref}`);
            continue;
          }
          assert.match(ref, shaUsesRe, `${name} 存在未使用 40 位 commit SHA 锁定的 Action：${ref}`);
        }
      }
    }

    const ciYml = contentsByFile.get('ci.yml') ?? '';
    const changeScopeSrc = await readFile(new URL('../tools/gate/scope.mjs', import.meta.url), 'utf8');
    assert.match(ciYml, /node tools\/gate\/scope\.mjs --ci/);
    assert.match(changeScopeSrc, /windows\\\//);
    assert.match(changeScopeSrc, /smoke-test-win-package\\\.mjs/);
    assert.match(ciYml, /unit_tests:/);
    assert.match(ciYml, /^\s*unit-tests:\s*\r?\n\s+name:\s*Unit Tests & Coverage Gates$/m);
    assert.doesNotMatch(ciYml, /\bunit_dict\b|\bunit-and-dict\b/);
    assert.match(ciYml, /browser_e2e:/);
    assert.match(ciYml, /native_swift:/);
    assert.match(ciYml, /security-clis:/);
    assert.match(ciYml, /needs\.changes\.outputs\.workflow_sec == 'true' \|\| needs\.changes\.outputs\.dep_audit == 'true'/);
    assert.match(ciYml, /hashFiles\('tools\/gate\/tool-versions\.json'\)/);
    assert.match(ciYml, /node tools\/gate\/install-security-clis\.mjs --dest "\$BIN_DIR"/);
    assert.match(ciYml, /node tools\/gate\.mjs pr --only "\$ONLY" --no-cache --strict --require-external --sarif/);
    assert.match(ciYml, /name:\s*security-cli-sarif/);
    assert.match(ciYml, /check_required "security-clis"/);
    assert.match(ciYml, /check_required "unit-tests"/);
    const docsCheckBlock = /^  docs-check:\r?\n([\s\S]*?)(?=^  [a-z0-9_-]+:\r?\n)/m.exec(ciYml)?.[1] ?? '';
    assert.ok(docsCheckBlock, 'ci.yml 必须包含 docs-check 作业');
    assert.doesNotMatch(docsCheckBlock, /\bworkflow-sec\b|\bdep-audit\b|install-security-clis\.mjs/, 'docs-check 不得重复安装安全 CLI 或重复执行 workflow-sec/dep-audit');
    const platformRegistrySrc = await readFile(
      new URL('../tools/gate/registry-platform.mjs', import.meta.url),
      'utf8',
    );
    const governanceRegistrySrc = await readFile(
      new URL('../tools/gate/registry-governance.mjs', import.meta.url),
      'utf8',
    );
    assert.match(ciYml, /node tools\/gate\.mjs pr --only[^\n]*release-contracts/);
    assert.match(ciYml, /node tools\/gate\.mjs pr --only swift-ui-typecheck --no-cache/);
    const swiftUiTypecheckBlock = /id:\s*'swift-ui-typecheck'[\s\S]*?^    \},/m.exec(platformRegistrySrc)?.[0] ?? '';
    assert.ok(swiftUiTypecheckBlock, 'tools/gate/registry-platform.mjs 必须定义 swift-ui-typecheck 门禁');
    assert.match(swiftUiTypecheckBlock, /tools\/native-build\.mjs'\),\s*'--typecheck',\s*'--ui-test',/);
    assert.match(swiftUiTypecheckBlock, /tools\/native-build\.mjs'\),\s*'--typecheck',\s*\]/);
    assert.match(governanceRegistrySrc, /test\/release-contracts\.test\.mjs/);

    const pkg = JSON.parse(await readFile(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'));
    assert.equal(pkg.scripts['smoke:mac'], 'node tools/smoke-test-mac-package.mjs');
    assert.equal(pkg.scripts['smoke:win'], 'node tools/smoke-test-win-package.mjs');
    assert.match(pkg.scripts['package:mac:full'], /tools\/smoke-test-mac-package\.mjs/);

    const ciWinYml = contentsByFile.get('ci-windows.yml') ?? '';
    assert.match(ciWinYml, /node tools\/gate\/scope\.mjs --ci/, 'ci-windows.yml 必须共享单一路由真源 tools/gate/scope.mjs');
    assert.match(ciWinYml, /needs\.changes\.outputs\.windows == 'true'/);
    assert.equal(
      /paths-ignore:/.test(ciWinYml),
      false,
      'ci-windows.yml 不得维护易漂移的手工 paths-ignore，改由 tools/gate/scope.mjs 统一路由且 push 强制全量',
    );

    const pkgWinYml = contentsByFile.get('package-windows.yml') ?? '';
    assert.match(pkgWinYml, /node tools\/smoke-test-win-package\.mjs/);

    const releaseYml = contentsByFile.get('release.yml') ?? '';
    assert.match(releaseYml, /node tools\/smoke-test-mac-package\.mjs/);
    assert.match(releaseYml, /^on:\s*\r?\n\s+push:\s*\r?\n\s+tags:\s*\r?\n\s+-\s*'v\*\.\*\.\*'\s*\r?\n\r?\nenv:/m, 'release.yml 必须仅由 v*.*.* 标签 push 触发');
    assert.equal(/\bworkflow_dispatch\b/.test(releaseYml), false, 'release.yml 不得暴露 workflow_dispatch，避免签出分支 ref 的无效 SLSA 证明');
    assert.equal(/\binspect_only\b/.test(releaseYml), false, 'release.yml 不得保留 inspect_only 输入');
    assert.equal(/^\s*inspect-draft:/m.test(releaseYml), false, 'release.yml 不得保留 inspect-draft 作业');
    assert.equal(/\binputs\.tag\b/.test(releaseYml), false, 'release.yml 应直接使用 github.ref_name');
    assert.match(releaseYml, /group:\s*release-\$\{\{\s*github\.ref_name\s*\}\}/);
    assert.match(releaseYml, /node tools\/release-control\.mjs inspect --require-all-platforms/);
    const assembleIdx = releaseYml.indexOf('  assemble-draft:');
    assert.ok(assembleIdx > 0, 'release.yml 必须包含 assemble-draft 作业');
    assert.equal(/id-token:\s*write/.test(releaseYml.slice(0, assembleIdx)), false, 'id-token: write 仅允许授予 assemble-draft');
    assert.equal(/attestations:\s*write/.test(releaseYml.slice(0, assembleIdx)), false, 'attestations: write 仅允许授予 assemble-draft');
    assert.match(releaseYml.slice(assembleIdx), /id-token:\s*write/);
    assert.match(releaseYml.slice(assembleIdx), /attestations:\s*write/);

    const getReleaseJobBlock = (jobId) => {
      const m = new RegExp(`^  ${jobId}:\\r?\\n([\\s\\S]*?)(?=^  [a-z0-9_-]+:\\r?\\n|(?![\\s\\S]))`, 'm').exec(releaseYml);
      assert.ok(m, `release.yml 缺少 ${jobId} job`);
      return m[1];
    };
    const preflightJob = getReleaseJobBlock('preflight');
    assert.match(preflightJob, /^\s+runs-on:\s*ubuntu-latest$/m, 'preflight job 必须运行在 ubuntu-latest');
    assert.match(preflightJob, /^\s+permissions:\r?\n\s+contents:\s*write$/m, 'preflight job 必须使用 contents: write 以识别已有草稿');
    assert.match(preflightJob, /node tools\/release-control\.mjs preflight/, 'preflight job 必须执行 release-control preflight');

    const buildDraftJob = getReleaseJobBlock('build-draft');
    assert.match(buildDraftJob, /^\s+needs:\s*\[preflight\]$/m, 'build-draft 必须依赖 preflight');
    assert.match(buildDraftJob, /^\s+permissions:\r?\n\s+contents:\s*read$/m, 'build-draft 必须保持 contents: read');
    assert.doesNotMatch(buildDraftJob, /node tools\/release-control\.mjs preflight/, 'build-draft 不应重复执行 contents: read 下的 preflight');

    const buildWindowsJob = getReleaseJobBlock('build-windows');
    assert.match(buildWindowsJob, /^\s+needs:\s*\[preflight\]$/m, 'build-windows 必须依赖 preflight');

    const assembleDraftJob = getReleaseJobBlock('assemble-draft');
    assert.match(assembleDraftJob, /^\s+permissions:\r?\n\s+contents:\s*write$/m, 'assemble-draft 必须保留 contents: write');
    assert.match(assembleDraftJob, /node tools\/release-control\.mjs preflight/, 'assemble-draft 必须保留创建草稿前的第二次 preflight 检查');

    const inspectDraftYml = contentsByFile.get('inspect-draft-release.yml') ?? '';
    assert.ok(inspectDraftYml.length > 0, '必须提供独立的 .github/workflows/inspect-draft-release.yml 工作流');
    assert.match(inspectDraftYml, /^on:\s*\r?\n\s+workflow_dispatch:\s*\r?\n\s+inputs:\s*\r?\n\s+tag:/m);
    assert.match(inspectDraftYml, /tag:[\s\S]*?required:\s*true/);
    assert.equal(/^\s*push:/m.test(inspectDraftYml), false, 'inspect-draft-release.yml 仅允许 workflow_dispatch 触发');
    assert.match(inspectDraftYml, /refs\/heads\/main/, 'inspect-draft-release.yml 必须校验从 main 运行');
    assert.match(inspectDraftYml, /contents:\s*write/);
    assert.match(inspectDraftYml, /attestations:\s*read/);
    assert.equal(/id-token:\s*write/.test(inspectDraftYml), false, '只读检查工作流不得申请 id-token: write');
    assert.equal(/attestations:\s*write/.test(inspectDraftYml), false, '只读检查工作流不得申请 attestations: write');
    assert.match(inspectDraftYml, /node tools\/release-control\.mjs inspect --require-all-platforms/);

    assert.match(changeScopeSrc, /\$\{baseSha\}\.\.\.HEAD/, 'PR 变更路由必须使用三点 diff 防主分支推进误触发');
    assert.equal(ciWinYml.includes("'tools/native-target.mjs'"), false, 'ci-windows.yml 不得忽略 release-integrity 静态依赖的 tools/native-target.mjs');

    const macSmokeSrc = await readFile(new URL('../tools/smoke-test-mac-package.mjs', import.meta.url), 'utf8');
    assert.match(macSmokeSrc, /hdiutil',\s*\['attach',\s*'-nobrowse',\s*'-readonly'/, 'macOS 冒烟脚本在非 stage-only 模式下必须只读挂载校验 DMG 内部包');
    assert.match(macSmokeSrc, /HOME:\s*fakeHome/, 'macOS 冒烟子进程必须隔离 HOME');
    assert.match(macSmokeSrc, /GRAVITYBOX_DISABLE_AUTO_QUOTA_REFRESH:\s*'1'/);
  });

  test('checkDocs --source-only 校验 AGENTS.md 版本上限与 Windows 清单版本一致性', async t => {
    const d = await makeFixture(t);
    for (const dirName of [
      'src', 'runtime', 'native', 'tools/lib', 'test',
      'assets/screenshots', 'licenses', 'windows/app/src-tauri', 'windows/win-helper',
    ]) {
      await mkdir(join(d, dirName), { recursive: true });
    }
    for (const fileName of ['package-lock.json', 'tsconfig.json', 'THIRD_PARTY_NOTICES.md']) {
      await writeFile(join(d, fileName), 'fixture');
    }
    await writeFile(join(d, 'package.json'), JSON.stringify({ version: '1.3.0' }));
    await writeFile(
      join(d, 'tools/lib/supported-versions.mjs'),
      "export const SUPPORTED_APP_VERSIONS = Object.freeze(['2.23.0', '2.36.0']);\n",
    );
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

    // 正式同步 workflow 同样遵守 40 位 commit SHA 锁定
    const tapWorkflow = await readFile(join(repoRoot, '.github', 'workflows', 'sync-homebrew-tap.yml'), 'utf8');
    const shaUsesRe = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*@[0-9a-f]{40}$/;
    let usesCount = 0;
    for (const rawLine of tapWorkflow.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const m = /^(?:-\s*)?uses:\s*([^\s#]+)/.exec(line);
      if (m) {
        usesCount += 1;
        assert.match(m[1], shaUsesRe, `sync-homebrew-tap.yml 必须使用 40 位 SHA 锁定：${m[1]}`);
      }
    }
    assert.ok(usesCount >= 3);
    assert.match(
      tapWorkflow,
      /rel\.draft !== false \|\| rel\.prerelease !== false/,
      'sync-homebrew-tap.yml 必须拒绝 draft/prerelease 校验',
    );
    assert.match(
      tapWorkflow,
      /dmgAsset\.digest/,
      'sync-homebrew-tap.yml 必须包含 DMG 摘要与 sidecar 交叉校验逻辑',
    );
  });
});

test('Windows workflow uploads its checkout-bound provenance manifest', async () => {
  const workflow = await readFile(new URL('../.github/workflows/package-windows.yml', import.meta.url), 'utf8');
  assert.match(workflow, /node windows\/tools\/release-manifest\.mjs --installer/);
  assert.match(workflow, /成品\/release-manifest-win\.json/);
});

describeContractGroup("发行范围与文档对齐 · release-scope & docs", { concurrency: false }, () => {
  const ROOT = resolve(import.meta.dirname, '..');
  const SUPPORTED = ['2.23.0', '2.23.1', '2.24.0'];
  const TARGETED_RECORD = {
    digest: 'a'.repeat(64),
    version: '0.9.0',
    at: '2026-10-21T13:00:00.000Z',
    nativeBinarySha256: 'b'.repeat(64),
    validationScope: VALIDATION_SCOPE_TARGETED,
    targetAppVersions: ['2.24.0'],
    historicalUnverified: ['2.23.0', '2.23.1'],
  };
  const FULL_RECORD = {
    digest: 'c'.repeat(64),
    version: '0.9.0',
    at: '2026-10-21T13:00:00.000Z',
    validationScope: VALIDATION_SCOPE_ALL,
    targetAppVersions: [...SUPPORTED],
    historicalUnverified: [],
  };

  test('release scope：默认 verify 仍是全部受支持版本（不默认降门槛）', () => {
    const scope = resolveValidationScope([], SUPPORTED);
    assert.equal(scope.mode, VALIDATION_SCOPE_ALL);
    assert.deepEqual(scope.targetAppVersions, [...SUPPORTED].sort());
    assert.deepEqual(scope.historicalUnverified, []);
    assert.match(describeValidationScope(scope), /全部受支持版本/);
    assert.deepEqual(recordedScopeFields(scope), { validationScope: VALIDATION_SCOPE_ALL, targetAppVersions: [...SUPPORTED].sort(), historicalUnverified: [] });
  });

  test('release scope：显式 --target-app-version 2.24.0 只把目标作为通过条件，历史版本列为本轮未验证', () => {
    for (const argv of [['--target-app-version', '2.24.0'], ['--target-app-version=2.24.0']]) {
      const scope = resolveValidationScope(argv, SUPPORTED);
      assert.equal(scope.mode, VALIDATION_SCOPE_TARGETED);
      assert.deepEqual(scope.targetAppVersions, ['2.24.0']);
      assert.deepEqual(scope.historicalUnverified, ['2.23.0', '2.23.1']);
      const text = describeValidationScope(scope);
      assert.match(text, /定向 2\.24\.0/);
      assert.match(text, /本轮未验证历史版本：2\.23\.0、2\.23\.1/);
      assert.equal(text.includes('全部受支持版本'), false, '定向范围不得表述成全部版本通过');
      assert.deepEqual(recordedScopeFields(scope), { validationScope: VALIDATION_SCOPE_TARGETED, targetAppVersions: ['2.24.0'], historicalUnverified: ['2.23.0', '2.23.1'] });
    }
  });

  test('release scope：未知目标、缺值、重复声明、非法格式全部拒绝', () => {
    assert.throws(() => resolveValidationScope(['--target-app-version', '9.9.9'], SUPPORTED), /未知目标应用版本 9\.9\.9/);
    assert.throws(() => parseTargetAppVersionArg(['--target-app-version']), /需要一个明确的应用版本/);
    assert.throws(() => parseTargetAppVersionArg(['--target-app-version', '--strict']), /需要一个明确的应用版本/);
    assert.throws(() => parseTargetAppVersionArg(['--target-app-version', '2.24.0', '--target-app-version=2.24.0']), /只能指定一次/);
    assert.throws(() => parseTargetAppVersionArg(['--target-app-version', 'v2.24']), /版本格式无效/);
    assert.throws(() => assertKnownVersions([]), /受支持应用版本清单|受支持版本清单/);
    assert.deepEqual(resolveValidationScope([], []).targetAppVersions, [...SUPPORTED_APP_VERSIONS]);
    assert.deepEqual(resolveValidationScope([]).targetAppVersions, [...SUPPORTED_APP_VERSIONS]);
  });

  test('release scope：verified-release 范围读取（full/targeted/legacy/损坏）', () => {
    const full = readRecordedScope(FULL_RECORD, SUPPORTED);
    assert.equal(full.mode, VALIDATION_SCOPE_ALL);
    assert.equal(full.legacy, false);
    const targeted = readRecordedScope(TARGETED_RECORD, SUPPORTED);
    assert.equal(targeted.mode, VALIDATION_SCOPE_TARGETED);
    assert.deepEqual(targeted.targetAppVersions, ['2.24.0']);
    assert.deepEqual(targeted.historicalUnverified, ['2.23.0', '2.23.1']);
    const legacy = readRecordedScope({ digest: 'd'.repeat(64), version: '0.9.0' }, SUPPORTED);
    assert.equal(legacy.mode, VALIDATION_SCOPE_ALL);
    assert.equal(legacy.legacy, true);
    assert.throws(() => readRecordedScope({ validationScope: 'partial', targetAppVersions: ['2.24.0'] }, SUPPORTED), /validationScope 无效/);
    assert.throws(() => readRecordedScope({ validationScope: VALIDATION_SCOPE_TARGETED, targetAppVersions: [] }, SUPPORTED), /targetAppVersions/);
    assert.throws(() => readRecordedScope({ validationScope: VALIDATION_SCOPE_TARGETED, targetAppVersions: ['9.9.9'] }, SUPPORTED), /未知版本/);
    assert.throws(() => readRecordedScope({ validationScope: VALIDATION_SCOPE_ALL, targetAppVersions: ['2.24.0'] }, SUPPORTED), /未覆盖全部受支持版本/);
    assert.throws(() => readRecordedScope(undefined, SUPPORTED), /验证记录/);
  });

  test('release scope：定向 stamp 不能再当全版本打包；必须显式匹配 target', () => {
    assert.throws(() => resolvePackagingScope({ verification: TARGETED_RECORD, argv: [], supportedVersions: SUPPORTED }), /必须显式传 --target-app-version/);
    assert.throws(() => resolvePackagingScope({ verification: TARGETED_RECORD, argv: ['--target-app-version', '2.23.0'], supportedVersions: SUPPORTED }), /不匹配/);
    assert.throws(() => resolvePackagingScope({ verification: TARGETED_RECORD, argv: ['--target-app-version', '9.9.9'], supportedVersions: SUPPORTED }), /未知目标应用版本/);
    const allowed = resolvePackagingScope({ verification: TARGETED_RECORD, argv: ['--target-app-version', '2.24.0'], supportedVersions: SUPPORTED });
    assert.equal(allowed.mode, VALIDATION_SCOPE_TARGETED);
    assert.equal(allowed.packagingTarget, '2.24.0');
    assert.deepEqual(allowed.targetAppVersions, ['2.24.0']);
    assert.deepEqual(allowed.historicalUnverified, ['2.23.0', '2.23.1']);
    assert.notEqual(allowed.mode, VALIDATION_SCOPE_ALL, '定向验证不能被当成全版本通过');
    const viaEquals = resolvePackagingScope({ verification: TARGETED_RECORD, argv: ['--target-app-version=2.24.0'], supportedVersions: SUPPORTED });
    assert.equal(viaEquals.mode, VALIDATION_SCOPE_TARGETED);
  });

  test('release scope：全量/旧式记录默认允许全版本打包，显式 target 也不缩小声明', () => {
    const fullNoFlag = resolvePackagingScope({ verification: FULL_RECORD, argv: [], supportedVersions: SUPPORTED });
    assert.equal(fullNoFlag.mode, VALIDATION_SCOPE_ALL);
    assert.equal(fullNoFlag.packagingTarget, undefined);
    const fullWithFlag = resolvePackagingScope({ verification: FULL_RECORD, argv: ['--target-app-version', '2.24.0'], supportedVersions: SUPPORTED });
    assert.equal(fullWithFlag.mode, VALIDATION_SCOPE_ALL, '全量验证记录不因 CLI target 而缩小为全版本声明');
    assert.deepEqual(fullWithFlag.targetAppVersions, [...SUPPORTED].sort());
    const legacy = resolvePackagingScope({ verification: { digest: 'e'.repeat(64), version: '0.9.0' }, argv: [], supportedVersions: SUPPORTED });
    assert.equal(legacy.mode, VALIDATION_SCOPE_ALL);
    assert.equal(legacy.legacy, true);
    assert.throws(() => resolvePackagingScope({ verification: FULL_RECORD, argv: ['--target-app-version', '9.9.9'], supportedVersions: SUPPORTED }), /未知目标应用版本/);
  });

  test('release scope：build-info.validationScope 如实记录范围与未验证历史版本', () => {
    const targetedScope = resolvePackagingScope({ verification: TARGETED_RECORD, argv: ['--target-app-version', '2.24.0'], supportedVersions: SUPPORTED });
    const payload = buildInfoPayload({ version: '0.9.0', build: 900, verification: TARGETED_RECORD, scope: targetedScope, node: '22.23.2' });
    assert.equal(payload.version, '0.9.0');
    assert.equal(payload.build, 900);
    assert.equal(payload.revision, 'a'.repeat(8));
    assert.equal(payload.sourceDigest, TARGETED_RECORD.digest);
    assert.equal(payload.verifiedAt, TARGETED_RECORD.at);
    assert.equal(payload.signing, 'local ad-hoc; not notarized');
    assert.deepEqual(payload.validationScope, {
      scope: VALIDATION_SCOPE_TARGETED,
      targetAppVersions: ['2.24.0'],
      historicalUnverified: ['2.23.0', '2.23.1'],
      packagingTarget: '2.24.0',
    });
    const fullPayload = buildInfoPayload({ version: '0.9.0', build: 900, verification: FULL_RECORD, scope: resolvePackagingScope({ verification: FULL_RECORD, argv: [], supportedVersions: SUPPORTED }) });
    assert.equal(fullPayload.validationScope.scope, VALIDATION_SCOPE_ALL);
    assert.deepEqual(fullPayload.validationScope.historicalUnverified, []);
    assert.equal('packagingTarget' in fullPayload.validationScope, false);
    assert.throws(() => buildInfoPayload({ build: 1, verification: FULL_RECORD, scope: targetedScope }), /需要 version/);
    assert.throws(() => buildInfoPayload({ version: '0.9.0', verification: {}, scope: targetedScope }), /需要已验证记录/);
    assert.throws(() => buildInfoPayload({ version: '0.9.0', verification: FULL_RECORD }), /需要发布范围/);
  });

  test('release scope：gate/package-mac 顶层不执行，可安全 import（脚本只在直接运行时生效）', async () => {
    const gateModule = await import('../tools/gate.mjs');
    const packageModule = await import('../tools/package-mac.mjs');
    assert.equal(typeof gateModule, 'object');
    assert.equal(typeof packageModule, 'object');
  });

  test('B08 doc alignment contracts: SECURITY.md, README.md, README_ZH.md, PROJECT.md', async () => {
    const [security, readmeEn, readmeZh, project] = await Promise.all([
      readFile(join(ROOT, 'SECURITY.md'), 'utf8'),
      readFile(join(ROOT, 'README.md'), 'utf8'),
      readFile(join(ROOT, 'README_ZH.md'), 'utf8'),
      readFile(join(ROOT, 'PROJECT.md'), 'utf8'),
    ]);

    assert.match(security, /\|\s*`1\.4\.x`\s*\|[^\n]*Supported[^\n]*current public stable release series/i);
    assert.match(security, /\|\s*`1\.3\.x`\s*\|[^\n]*Upgrade to the latest public stable release recommended/i);
    assert.match(security, /%APPDATA%\\GravityBox\\accounts\\<id>\.json/);
    assert.match(security, /filesystem ACLs are not encryption/i);
    assert.match(security, /Pure-data sync/i);
    assert.match(security, /Downloading a macOS `\.dmg` or Windows `-setup\.exe`/i);
    assert.match(readmeEn, /Prefer inspecting before running\?/);
    assert.match(readmeZh, /如需先审阅再执行/);
    assert.doesNotMatch(security, /server-side same-user SID/i);
    assert.match(security, /client helper \(`gravitybox-win-helper\.exe`\) verifies the pipe server's PID, same-user SID, and integrity level/i);
    assert.match(readmeEn, /client-verified \(PID\/SID\/integrity\) Named Pipe/i);
    assert.match(readmeZh, /客户端助手（<code>win-helper<\/code>）单句柄核验服务端 PID\/SID\/完整性/);
    assert.match(project, /客户端 `win-helper` 核验服务端 PID\/SID\/完整性/);
    assert.match(security, /terminating an isolated windowless background Antigravity process happens only after explicit user confirmation/i);
    assert.match(readmeEn, /isolated windowless background process requires explicit user confirmation/i);
    assert.match(readmeZh, /仅在用户显式确认且复核无可见顶层窗口后/);
    assert.match(readmeEn, /modified only during an explicitly confirmed account switch/i);
    assert.match(readmeZh, /仅在用户主动确认切号时按事务写入官方/);
    assert.match(readmeEn, /6-Page Desktop Console/);
    assert.doesNotMatch(readmeEn, /5-Page Desktop Console|feature-parity/i);
    assert.match(readmeZh, /六页桌面主控制台/);
    assert.doesNotMatch(readmeZh, /五页桌面主控制台|功能对等/);
    assert.match(security, /maintenance-trash/);
    assert.match(readmeEn, /maintenance-trash/);
    assert.match(readmeZh, /maintenance-trash/);
    assert.doesNotMatch(readmeEn, /汉化|词典|dictionary|hot-sync|native_upstream/i);
  });
});

test('bilingual release README carries dynamic release badge, browser E2E prerequisite and export-masking guarantee without conflict markers', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const version = pkg.version;
  assert.ok(typeof version === 'string' && version.length > 0);
  const expectations = [
    ['README.md', /request-log exports/],
    ['README_ZH.md', /请求明细导出/],
  ];
  for (const [name, exportPattern] of expectations) {
    const content = await readFile(new URL(`../${name}`, import.meta.url), 'utf8');
    assert.doesNotMatch(content, /^(<<<<<<<|=======|>>>>>>>)/m);
    assert.equal(content.includes('**GravityBox v1.3.0**'), false, `${name} still mentions **GravityBox v1.3.0**`);
    for (const match of content.matchAll(/\*\*GravityBox\s+v?(\d+\.\d+\.\d+)\*\*/gi)) {
      assert.equal(match[1], version, `${name} contains stale inline version **GravityBox v${match[1]}**`);
    }
    assert.ok(
      content.includes('img.shields.io/github/v/release/Enzoo404/gravitybox'),
      `${name} missing dynamic release badge`,
    );
    assert.ok(content.includes('node tools/setup-test-browser.mjs'), `${name} missing setup-test-browser prerequisite`);
    assert.match(content, exportPattern);
  }
});

test('release docs specify single-week timing and manual Scoop dispatch; packaging pins and verifies checkout', async () => {
  for (const [file, patterns] of [
    ['CHANGELOG.md', [/10 万条账本索引就绪后的单周热筛选基准为 5–15 ms/]],
    ['tools/scoop/README.md', [/GITHUB_TOKEN/, /workflow_dispatch/, /PAT/]],
    ['.github/workflows/package-windows.yml', [/inputs\.ref \|\| github\.ref/, /git rev-parse --verify HEAD/, /Checked-out commit/, /GITHUB_STEP_SUMMARY/]],
  ]) {
    const content = await readFile(new URL('../' + file, import.meta.url), 'utf8');
    for (const pattern of patterns) assert.match(content, pattern);
  }
});

test('package-manifest CLI accepts --flag=value arguments and release-scope compareVersions preserves numeric + tie-break ordering', async () => {
  const { cliFlagValue, compareSemver, runPackageManifestCli } = await import('../tools/lib/package-manifest.mjs');

  assert.equal(cliFlagValue(['--version=1.4.5', '--out=/tmp/out.rb'], '--version'), '1.4.5');
  assert.equal(cliFlagValue(['--version=1.4.5', '--out=/tmp/out.rb'], '--out'), '/tmp/out.rb');
  assert.equal(cliFlagValue(['--version', '1.4.5'], '--version'), '1.4.5');
  assert.equal(cliFlagValue(['--check'], '--version'), null);
  assert.throws(() => cliFlagValue(['--version='], '--version'), /缺少有效值/);
  assert.throws(() => cliFlagValue(['--version', '--check'], '--version'), /缺少有效值/);

  // Strict X.Y.Z validation preserved in package-manifest compareSemver
  assert.ok(compareSemver('1.4.6', '1.4.5') > 0);
  assert.ok(compareSemver('1.10.0', '1.4.9') > 0);
  assert.throws(() => compareSemver('1.4.x', '1.4.5'), /严格的 X\.Y\.Z/);

  // release-scope compareVersions preserves numeric order + deterministic tie-breaking
  assert.ok(compareVersions('2.10.0', '2.9.9') > 0);
  assert.ok(compareVersions('2.9.0', '2.10.0') < 0);
  assert.equal(compareVersions('2.40.0', '2.40.0'), 0);
  assert.ok(compareVersions('v2.40.0', '2.40.0') !== 0);

  // End-to-end equals-style flags through runPackageManifestCli
  const dir = await mkdtemp(join(tmpdir(), 'gb-manifest-eq-'));
  try {
    const sha = 'a'.repeat(64);
    await writeFile(join(dir, 'package.json'), JSON.stringify({ version: '1.4.5' }));
    const tplPath = join(dir, 'tpl.json');
    const outPath = join(dir, 'custom-out.json');
    await writeFile(tplPath, '{"version":"{{VERSION}}","sha256":"{{SHA256}}"}\n');
    const prevWrite = process.stdout.write.bind(process.stdout);
    let logged = '';
    process.stdout.write = (chunk) => {
      logged += String(chunk);
      return true;
    };
    try {
      await runPackageManifestCli(
        {
          defaultProjectRoot: dir,
          defaultTemplateRel: 'missing-default.json',
          defaultOutputRel: 'default-out.json',
          manifestFileName: 'manifest.json',
          manifestLabel: 'test-manifest',
          assetLabel: 'ZIP',
          assetNameKey: 'zipName',
          missingTargetLabel: 'target',
          logPrefix: '[test-manifest]',
          helpLines: ['help'],
          formatAssetName: (v) => `asset-${v}.zip`,
          formatMissingHashError: () => 'missing hash',
          getManifestAsset: () => null,
          extractExistingVersion: (raw) => JSON.parse(raw).version,
          validateRendered: () => {},
        },
        [`--version=1.4.5`, `--sha256=${sha}`, `--template=${tplPath}`, `--out=${outPath}`],
      );
    } finally {
      process.stdout.write = prevWrite;
    }
    const rendered = JSON.parse(await readFile(outPath, 'utf8'));
    assert.equal(rendered.version, '1.4.5');
    assert.equal(rendered.sha256, sha);
    assert.match(logged, /v1\.4\.5/);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
