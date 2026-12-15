import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { classifyChangedFiles, resolveImpactedTestFiles } from '../tools/change-scope.mjs';
import { parseDevMacArgs } from '../tools/dev-mac.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

test('change-scope: 文档与 Windows 变更在 macOS CI 与本地均严格隔离', () => {
  const docOnly = classifyChangedFiles(['README.md', 'docs/CONVERSATION_STATUS_HUD_ARCHITECTURE.md', 'assets/screenshots/macos/hero.png']);
  assert.equal(docOnly.docs, true);
  assert.equal(docOnly.ci.code, false);
  assert.equal(docOnly.ci.unit_dict, false);
  assert.equal(docOnly.ci.browser_e2e, false);
  assert.equal(docOnly.ci.native_swift, false);

  const winOnly = classifyChangedFiles(['windows/app/src/App.tsx', 'tools/package-win.mjs', '.github/workflows/ci-windows.yml']);
  assert.equal(winOnly.windows, true);
  assert.equal(winOnly.ci.code, false);
  assert.equal(winOnly.ci.native_swift, false);
});

test('change-scope: 原生 Swift、词典/runtime 与核心 TS 变更精确路由各 CI 作业', () => {
  const swiftOnly = classifyChangedFiles(['native/About.swift', 'test/native-ui/Harness.swift']);
  assert.equal(swiftOnly.native, true);
  assert.equal(swiftOnly.ci.unit_dict, true);
  assert.equal(swiftOnly.ci.native_swift, true);
  assert.equal(swiftOnly.ci.native_release_opt, true);
  assert.equal(swiftOnly.ci.browser_e2e, false);

  const dictOnly = classifyChangedFiles(['dict/base.json', 'test/browser/hud-layout.mjs']);
  assert.equal(dictOnly.dict, true);
  assert.equal(dictOnly.ci.unit_dict, true);
  assert.equal(dictOnly.ci.browser_e2e, true);
  assert.equal(dictOnly.ci.native_swift, false);
  assert.equal(dictOnly.ci.native_release_opt, false);

  const crossPlatformOnly = classifyChangedFiles(['src/poster/orbit.ts', 'tools/release-bump.mjs']);
  assert.equal(crossPlatformOnly.ci.unit_dict, true);
  assert.equal(crossPlatformOnly.ci.native_swift, false);
  assert.equal(crossPlatformOnly.ci.native_release_opt, false);

  const coreTs = classifyChangedFiles(['src/proxy.ts']);
  assert.equal(coreTs.coreTs, true);
  assert.equal(coreTs.ci.unit_dict, true);
  assert.equal(coreTs.ci.browser_e2e, true);
  assert.equal(coreTs.ci.native_swift, true);
  assert.equal(coreTs.ci.native_release_opt, false);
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
