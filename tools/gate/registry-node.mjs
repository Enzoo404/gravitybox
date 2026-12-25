import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CORE_COVERAGE_SUITES } from './coverage-gate.mjs';
import { runDictGates, runProcessStep } from './runners.mjs';
import { collectTransitiveDependencies, expandTransitiveGateInputs, resolveImpactedTestFiles } from './scope.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

function collectCoverageGateInputFiles(root = REPO_ROOT) {
  const seeds = new Set([
    'tools/coverage-ratchet.json',
    'tools/gate/coverage-gate.mjs',
    'src/usage-ledger-worker.ts',
    'src/release-update-downloader.ts',
  ]);
  for (const suite of CORE_COVERAGE_SUITES) {
    for (const rel of suite.include ?? []) {
      seeds.add(rel);
      if (rel.startsWith('dist/') && rel.endsWith('.js')) {
        seeds.add(`src/${rel.slice('dist/'.length, -3)}.ts`);
      }
    }
    for (const rel of suite.tests ?? []) seeds.add(rel);
  }
  for (const dep of collectTransitiveDependencies(root, [...seeds])) {
    seeds.add(dep);
  }
  return [...seeds].sort();
}

/**
 * Node / TypeScript 构建、单测、词典、浏览器与覆盖率门禁。
 */
export function buildNodeGates({ isMac, isWin }) {
  return [
    {
      id: 'build-ts',
      label: '构建 TypeScript 与运行时',
      profiles: ['push', 'pr', 'release'],
      priority: 25,
      cacheable: false,
      when: (ctx) => {
        if (ctx.options.skipBuild) return { run: false, reason: '已显式跳过构建 (--skip-build)' };
        if (ctx.profile === 'push' && ctx.onlyDocs) return { run: false, reason: '纯文档变更' };
        if (ctx.profile === 'push' && !ctx.needsBackendTests) return { run: false, reason: '无后端/工具变更' };
        return true;
      },
      run: async (ctx) => {
        await runProcessStep(ctx.root, ctx.reportDir, '清理孤儿构建产物', process.execPath, [
          join(ctx.root, 'tools/clean-dist.mjs'),
        ]);
        await runProcessStep(ctx.root, ctx.reportDir, '构建', process.execPath, [
          join(ctx.root, 'node_modules/typescript/bin/tsc'),
        ]);
        await runProcessStep(ctx.root, ctx.reportDir, '运行时', process.execPath, [
          join(ctx.root, 'tools/copy-runtime.mjs'),
        ]);
        await runProcessStep(ctx.root, ctx.reportDir, '价格资产', process.execPath, [
          join(ctx.root, 'tools/sync-pricing-feed.mjs'),
        ]);
        return { note: 'dist + runtime + pricing 就绪' };
      },
    },
    {
      id: 'unit-tests',
      label: '单元与集成测试',
      profiles: ['push', 'pr', 'release'],
      dependsOn: ['build-ts'],
      exclusiveSlot: 'heavy-test',
      priority: 30,
      cacheable: false,
      when: (ctx) => {
        if (ctx.profile === 'push' && (!ctx.needsBackendTests || ctx.onlyDocs)) {
          return { run: false, reason: '无受影响后端单测' };
        }
        return true;
      },
      run: async (ctx) => {
        const env = {
          ...process.env,
          GRAVITYBOX_SKIP_REPO_PRIVACY_TEST: '1',
          ...(ctx.shouldVerifyLatestVendor ? { GRAVITYBOX_SKIP_VENDOR_PROVENANCE_TEST: '1' } : {}),
        };
        const args = [join(ctx.root, 'tools/run-tests.mjs')];
        if (ctx.options.failedFirst) args.push('--failed-first');
        let note = 'fast';
        if (ctx.profile === 'push' && !ctx.options.forceAllTests) {
          const impacted = resolveImpactedTestFiles(ctx.root, ctx.changedFiles);
          if (impacted.fallbackToAll) {
            args.push('--fast');
            note = `回退 fast (${impacted.reason})`;
          } else if (impacted.tests.length > 0) {
            args.push(...impacted.tests);
            note = `AST 精准命中 ${impacted.tests.length} 文件`;
          } else {
            return { note: '无受影响单测' };
          }
        } else {
          args.push(isMac ? '--fast' : '--fast');
          note = isMac ? '全量非原生单测 (LPT)' : '全量跨平台单测 (LPT)';
        }
        await runProcessStep(ctx.root, ctx.reportDir, '单元与集成', process.execPath, args, { env });
        return { note };
      },
    },
    {
      id: 'persistence-migration',
      label: 'SQLite 持久化迁移防破坏门禁',
      profiles: ['pr', 'release'],
      dependsOn: ['build-ts'],
      priority: 31,
      cacheable: true,
      inputs: async (ctx) =>
        expandTransitiveGateInputs(ctx?.root ?? REPO_ROOT, {
          dirs: ['src/sqlite', 'src/usage'],
          files: [
            'src/usage-ledger.ts',
            'src/usage-ledger-worker.ts',
            'src/usage-ledger-protocol.ts',
            'src/process-lock.ts',
            'src/i18n.ts',
            'test/persistence-migration.test.mjs',
            'tools/gate/runners.mjs',
          ],
        }),
      run: async (ctx) => {
        await runProcessStep(ctx.root, ctx.reportDir, '持久化迁移门禁', process.execPath, [
          '--test',
          join(ctx.root, 'test/persistence-migration.test.mjs'),
        ]);
        return { note: 'v2 守恒与失败关闭通过' };
      },
    },
    {
      id: 'dict-gates',
      label: '受支持版本词典门禁',
      profiles: ['pr', 'release'],
      dependsOn: ['build-ts'],
      priority: 32,
      cacheable: true,
      inputs: async (ctx) =>
        expandTransitiveGateInputs(ctx?.root ?? REPO_ROOT, {
          dirs: ['dict', 'ui-strings', 'vendor/antigravity'],
          files: [
            'src/bundle.ts',
            'src/dictionary.ts',
            'src/regex-safety.ts',
            'src/coverage.ts',
            'tools/coverage-report.mjs',
            'tools/extract-ui-ast.mjs',
            'tools/extract-inline-groups-ast.mjs',
            'tools/extraction-snapshot.mjs',
            'tools/gate/runners.mjs',
          ],
          extra: {
            noVendor: ctx.options.noVendor,
            fullVendor: ctx.options.fullVendor,
            scopeArgv: ctx.options.scopeArgv,
          },
        }),
      run: async (ctx) => runDictGates(ctx),
    },
    {
      id: 'browser-e2e',
      label: '无头浏览器 CDP 回归',
      profiles: ['pr', 'release'],
      dependsOn: ['build-ts'],
      exclusiveSlot: 'heavy-test',
      priority: 35,
      cacheable: true,
      when: (ctx) => {
        if (isWin) {
          const hasBrowser = Boolean(
            ctx.options.withBrowser ||
              process.env.CHROME_BIN ||
              process.env.CHROME_PATH ||
              process.env.PUPPETEER_EXECUTABLE_PATH,
          );
          if (!hasBrowser) return { run: false, reason: 'Windows 未指定 CHROME_BIN' };
        }
        return true;
      },
      inputs: async (ctx) =>
        expandTransitiveGateInputs(ctx?.root ?? REPO_ROOT, {
          dirs: ['runtime', 'dict', 'test/browser', 'assets/i18n', 'src/controller', 'src/hud', 'src/ipc'],
          files: [
            'package.json',
            'test/browser.mjs',
            'test/fixture.html',
            'src/bundle.ts',
            'src/cdp.ts',
            'src/controller.ts',
            'src/dictionary.ts',
            'src/main.ts',
            'src/metric-format.ts',
            'src/regex-safety.ts',
            'tools/copy-runtime.mjs',
            'tools/setup-test-browser.mjs',
            'tools/lib/chrome.mjs',
            'tools/gate/runners.mjs',
          ],
          extra: { chromeBin: process.env.CHROME_BIN || process.env.GRAVITYBOX_CHROME || 'default' },
        }),
      run: async (ctx) => {
        await runProcessStep(ctx.root, ctx.reportDir, '浏览器回归', process.execPath, [
          join(ctx.root, 'test/browser.mjs'),
        ]);
        return { note: '4 路并行 CDP 通过' };
      },
    },
    {
      id: 'poster-audit',
      label: '海报视觉空洞与文本碰撞审计 (G1/G2/G3)',
      profiles: ['pr', 'release'],
      dependsOn: ['build-ts'],
      exclusiveSlot: 'heavy-test',
      priority: 36,
      cacheable: true,
      when: (ctx) => {
        if (ctx.profile === 'pr' && !ctx.scope.poster && process.env.CI !== 'true') {
          return { run: false, reason: '未涉及海报或洞察模块' };
        }
        return true;
      },
      inputs: async (ctx) =>
        expandTransitiveGateInputs(ctx?.root ?? REPO_ROOT, {
          dirs: ['src/poster', 'src/insights', 'assets/i18n'],
          files: [
            'src/annual-report.ts',
            'src/usage-insights.ts',
            'tools/poster-void-audit.mjs',
            'tools/poster-void-geometry.mjs',
            'tools/poster-audit-fixtures.mjs',
            'tools/setup-test-browser.mjs',
            'tools/lib/chrome.mjs',
            'tools/gate/runners.mjs',
          ],
          extra: { chromeBin: process.env.CHROME_BIN || process.env.GRAVITYBOX_CHROME || 'default' },
        }),
      run: async (ctx) => {
        await runProcessStep(ctx.root, ctx.reportDir, '海报视觉审计', process.execPath, [
          join(ctx.root, 'tools/poster-void-audit.mjs'),
          '--require-chrome',
        ]);
        return { note: 'G1/G2/G3 视觉审计通过' };
      },
    },
    {
      id: 'coverage-gate',
      label: '高风险核心域覆盖率棘轮',
      profiles: ['pr', 'release'],
      dependsOn: ['build-ts'],
      exclusiveSlot: 'heavy-test',
      priority: 37,
      cacheable: true,
      inputs: async (ctx) => ({
        dirs: ['src/usage', 'src/sqlite', 'src/proxy'],
        files: collectCoverageGateInputFiles(ctx?.root ?? REPO_ROOT),
      }),
      run: async (ctx) => {
        await runProcessStep(ctx.root, ctx.reportDir, '核心域覆盖率棘轮', process.execPath, [
          join(ctx.root, 'tools/gate/coverage-gate.mjs'),
        ]);
        return { note: '核心域覆盖率达标' };
      },
    },
  ];
}
