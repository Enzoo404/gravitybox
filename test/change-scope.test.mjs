import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifyChangedFiles,
  collectTransitiveDependencies,
  detectLocalChangedFiles,
  expandTransitiveGateInputs,
  resolveImpactedTestFiles,
} from '../tools/gate/scope.mjs';
import { buildGateRegistry } from '../tools/gate/registry.mjs';
import { parseDevMacArgs } from '../tools/dev-mac.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

test('change-scope: 文档与 Windows 变更在 macOS CI 与本地均严格隔离', () => {
  const docOnly = classifyChangedFiles(['README.md', 'docs/CONVERSATION_STATUS_HUD_ARCHITECTURE.md', 'assets/screenshots/macos/hero.png']);
  assert.equal(docOnly.docs, true);
  assert.equal(docOnly.ci.code, false);
  assert.equal(docOnly.ci.unit_tests, false);
  assert.equal(docOnly.ci.browser_e2e, false);
  assert.equal(docOnly.ci.native_swift, false);

  const winOnly = classifyChangedFiles(['windows/app/src/App.tsx', 'tools/package-win.mjs', '.github/workflows/ci-windows.yml']);
  assert.equal(winOnly.windows, true);
  assert.equal(winOnly.ci.code, false);
  assert.equal(winOnly.ci.native_swift, false);
});

test('change-scope: 原生 Swift、HUD runtime 与核心 TS 变更精确路由各 CI 作业', () => {
  const swiftOnly = classifyChangedFiles(['native/About.swift', 'test/native-ui/Harness.swift']);
  assert.equal(swiftOnly.native, true);
  assert.equal(swiftOnly.ci.unit_tests, true);
  assert.equal(swiftOnly.ci.native_swift, true);
  assert.equal(swiftOnly.ci.native_release_opt, true);
  assert.equal(swiftOnly.ci.browser_e2e, false);

  const runtimeOnly = classifyChangedFiles(['runtime/hud-layout.js', 'test/browser/hud-layout.mjs']);
  assert.equal(runtimeOnly.runtime, true);
  assert.equal(runtimeOnly.ci.unit_tests, true);
  assert.equal(runtimeOnly.ci.browser_e2e, true);
  assert.equal(runtimeOnly.ci.native_swift, false);
  assert.equal(runtimeOnly.ci.native_release_opt, false);

  const crossPlatformOnly = classifyChangedFiles(['src/poster/orbit.ts', 'tools/release-bump.mjs']);
  assert.equal(crossPlatformOnly.ci.unit_tests, true);
  assert.equal(crossPlatformOnly.ci.native_swift, false);
  assert.equal(crossPlatformOnly.ci.native_release_opt, false);

  const coreTs = classifyChangedFiles(['src/proxy.ts']);
  assert.equal(coreTs.coreTs, true);
  assert.equal(coreTs.ci.unit_tests, true);
  assert.equal(coreTs.ci.browser_e2e, true);
  assert.equal(coreTs.ci.native_swift, true);
  assert.equal(coreTs.ci.native_release_opt, false);
  assert.equal(coreTs.ci.workflow_sec, false);
  assert.equal(coreTs.ci.dep_audit, false);
});

test('change-scope: 安全 CLI 清单与审计脚本变更精确触发 workflow_sec / dep_audit，无关文档与代码跳过', () => {
  const toolVersions = classifyChangedFiles(['tools/gate/tool-versions.json']);
  assert.equal(toolVersions.workflows, true);
  assert.equal(toolVersions.deps, true);
  assert.equal(toolVersions.ci.workflow_sec, true);
  assert.equal(toolVersions.ci.dep_audit, true);

  const installer = classifyChangedFiles(['tools/gate/install-security-clis.mjs']);
  assert.equal(installer.workflows, true);
  assert.equal(installer.deps, true);
  assert.equal(installer.ci.workflow_sec, true);
  assert.equal(installer.ci.dep_audit, true);

  const wfAudit = classifyChangedFiles(['tools/gate/workflow-audit.mjs']);
  assert.equal(wfAudit.workflows, true);
  assert.equal(wfAudit.deps, false);
  assert.equal(wfAudit.ci.workflow_sec, true);
  assert.equal(wfAudit.ci.dep_audit, false);

  const depAudit = classifyChangedFiles(['tools/gate/dep-audit.mjs']);
  assert.equal(depAudit.workflows, false);
  assert.equal(depAudit.deps, true);
  assert.equal(depAudit.ci.workflow_sec, false);
  assert.equal(depAudit.ci.dep_audit, true);

  const wfFile = classifyChangedFiles(['.github/workflows/ci.yml']);
  assert.equal(wfFile.ci.workflow_sec, true);
  assert.equal(wfFile.ci.dep_audit, false);

  for (const depFile of ['package-lock.json', 'windows/win-helper/Cargo.lock', 'windows/deny.toml']) {
    const depScope = classifyChangedFiles([depFile]);
    assert.equal(depScope.ci.dep_audit, true, `${depFile} 应触发 dep_audit`);
    assert.equal(depScope.ci.workflow_sec, false, `${depFile} 不应触发 workflow_sec`);
  }

  for (const unrelated of ['README.md', 'src/main.ts']) {
    const uScope = classifyChangedFiles([unrelated]);
    assert.equal(uScope.ci.workflow_sec, false, `${unrelated} 不应触发 workflow_sec`);
    assert.equal(uScope.ci.dep_audit, false, `${unrelated} 不应触发 dep_audit`);
  }
});

test('change-scope: 静态依赖图精准映射小范围改动，高扇出或基座改动安全回退全量', () => {
  const posterImpact = resolveImpactedTestFiles(root, ['src/poster/orbit.ts']);
  assert.equal(posterImpact.fallbackToAll, false);
  assert.ok(posterImpact.tests.includes('test/poster-orbit.test.mjs'), `应命中 test/poster-orbit.test.mjs，实际：${posterImpact.tests.join(', ')}`);

  const bumpImpact = resolveImpactedTestFiles(root, ['tools/release-bump.mjs']);
  assert.equal(bumpImpact.fallbackToAll, false);
  assert.deepEqual(bumpImpact.tests, ['test/release-bump.test.mjs']);

  const highFanout = resolveImpactedTestFiles(root, ['src/proxy.ts']);
  assert.equal(highFanout.fallbackToAll, true);

  const foundationImpact = resolveImpactedTestFiles(root, ['package.json']);
  assert.equal(foundationImpact.fallbackToAll, true);

  const runtimeImpact = resolveImpactedTestFiles(root, ['runtime/hud-runtime.js']);
  assert.equal(runtimeImpact.fallbackToAll, true);
});

test('dev-mac: 参数解析正确区分沙盒/真实目录/监听/仅构建模式', () => {
  assert.deepEqual(parseDevMacArgs([]), {
    live: false,
    watch: false,
    buildOnly: false,
    skipBackend: false,
    help: false,
    stateDir: null,
  });
  const parsed = parseDevMacArgs(['--live', '--watch', '--build-only', '--skip-backend']);
  assert.equal(parsed.live, true);
  assert.equal(parsed.watch, true);
  assert.equal(parsed.buildOnly, true);
  assert.equal(parsed.skipBackend, true);
  assert.throws(() => parseDevMacArgs(['--unknown']), /未知参数/);
  assert.throws(() => parseDevMacArgs(['--state-dir']), /有效目录路径/);
});

test('change-scope: detectLocalChangedFiles 在 CI 下优先按 BASE_SHA 计算且默认不阻断无 BASE_SHA 的发布作业', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-scope-ci-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const git = (args) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    }).trim();

  git(['init', '-b', 'main']);
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'src/a.ts'), 'export const a = 1;\n');
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  const baseSha = git(['rev-parse', 'HEAD']);

  git(['checkout', '-b', 'feat/edit']);
  await writeFile(join(dir, 'src/a.ts'), 'export const a = 2;\n');
  git(['add', 'src/a.ts']);
  git(['commit', '-m', 'edit']);

  assert.deepEqual(
    detectLocalChangedFiles(dir, { env: { CI: 'true', GITHUB_EVENT_NAME: 'pull_request', BASE_SHA: baseSha } }),
    ['src/a.ts'],
  );
  assert.deepEqual(
    detectLocalChangedFiles(dir, { env: { CI: 'true', GITHUB_EVENT_NAME: 'push', BASE_SHA: '' } }),
    [],
  );
  assert.throws(
    () => detectLocalChangedFiles(dir, { env: { CI: 'true', GITHUB_EVENT_NAME: 'pull_request', BASE_SHA: '' }, strictCi: true }),
    /CI base commit resolution failed/,
  );
});

test('tools/privacy/ 规则或扫描器变更路由到 broad foundation 且跳过 native-swift', () => {
  const scope = classifyChangedFiles(['tools/privacy/rules.mjs']);
  assert.equal(scope.ci.unit_tests, true);
  assert.equal(scope.ci.native_swift, false);
  const impacted = resolveImpactedTestFiles(root, ['tools/privacy/rules.mjs']);
  assert.equal(impacted.fallbackToAll, true);
});

test('T-N2: 混合未映射文件必须触发全量回退、Windows dist 反斜杠路径正确映射、可缓存门禁包含传递依赖', async () => {
  // 1) resolveImpactedTestFiles 混合已映射文件 + 未映射工具文件时必须 fail-safe 回退全量
  const mixed = resolveImpactedTestFiles(root, ['tools/doctor.mjs', 'src/qr-svg.ts']);
  assert.equal(mixed.fallbackToAll, true, '包含未映射文件 tools/doctor.mjs 时不得被 src/qr-svg.ts 掩盖');
  assert.match(mixed.reason, /tools\/doctor\.mjs/);

  // 2) collectTransitiveDependencies 兼容 Windows 风格反斜杠 dist\\*.js 映射为 src/*.ts
  const deps = collectTransitiveDependencies(root, ['dist\\usage-ledger.js', './tools\\gate\\scope.mjs']);
  assert.ok(deps.includes('src/usage-ledger.ts'), 'dist\\usage-ledger.js 必须映射为 src/usage-ledger.ts');
  assert.ok(deps.includes('tools/gate/scope.mjs'), './tools\\gate\\scope.mjs 必须归一化为 POSIX 路径');
  assert.ok(deps.includes('tools/lib/common.mjs'), '必须递归收集传递依赖 tools/lib/common.mjs');

  // 3) 关键可缓存门禁必须通过 expandTransitiveGateInputs 纳入跨目录传递依赖
  const registry = buildGateRegistry();
  const byId = new Map(registry.map((g) => [g.id, g]));
  const ctx = { root, options: {} };

  const persistInputs = await byId.get('persistence-migration').inputs(ctx);
  assert.ok(persistInputs.files.includes('src/sqlite-read.ts'), 'persistence-migration 必须追踪 src/sqlite-read.ts');
  assert.ok(persistInputs.files.includes('tools/gate/runners.mjs'), 'persistence-migration 必须追踪 tools/gate/runners.mjs');

  const browserInputs = await byId.get('browser-e2e').inputs(ctx);
  assert.ok(browserInputs.files.includes('src/hud.ts'), 'browser-e2e 必须追踪 src/hud.ts');

  const posterInputs = await byId.get('poster-audit').inputs(ctx);
  assert.ok(posterInputs.files.includes('src/qr-svg.ts'), 'poster-audit 必须追踪 src/qr-svg.ts');

  const releaseInputs = await byId.get('release-contracts').inputs(ctx);
  assert.ok(releaseInputs.files.includes('tools/lib/common.mjs'), 'release-contracts 必须追踪 tools/lib/common.mjs');
  assert.ok(releaseInputs.files.includes('tools/gate/registry-node.mjs'), 'release-contracts 必须追踪 registry-node.mjs');

  // expandTransitiveGateInputs 独立验证
  const expanded = expandTransitiveGateInputs(root, { files: ['tools/gate/scope.mjs'] });
  assert.ok(expanded.files.includes('tools/lib/common.mjs'));
});
