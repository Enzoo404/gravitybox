import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { computeSwiftInputsDigest, nativeBuildArgs } from '../native-build.mjs';
import { CORE_COVERAGE_SUITES } from './coverage-gate.mjs';
import {
  biomeBinary,
  biomeCommand,
  npmCommand,
  runDictGates,
  runProcessStep,
  verifyChangedJsonFiles,
  verifyMarkdownMediaLinks,
} from './runners.mjs';
import { classifyChangedFiles, resolveImpactedTestFiles } from './scope.mjs';

export { finalizeReleaseStamp } from './release-stamp.mjs';

const MANAGED_JS_RE = /^(?:src|runtime|tools|test|windows\/app\/src|windows\/app\/scripts|windows\/tools)\/.*\.(?:ts|tsx|js|mjs)$/;

function probeCliVersionTag(cmd, args = ['--version']) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5000,
    windowsHide: true,
  });
  if (res.error || res.status !== 0) return 'missing';
  return `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim().split(/\r?\n/)[0] || 'present';
}

function listRepoPrivacyFiles(root) {
  if (!root || !existsSync(join(root, '.git'))) return null;
  try {
    const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
      .split('\0')
      .filter(Boolean);
    const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    })
      .split('\0')
      .filter(Boolean);
    return [...new Set([...tracked, ...untracked])];
  } catch {
    return null;
  }
}

function collectCoverageGateInputFiles() {
  const files = new Set(['tools/coverage-ratchet.json', 'tools/gate/coverage-gate.mjs']);
  for (const suite of CORE_COVERAGE_SUITES) {
    for (const rel of suite.include ?? []) {
      files.add(rel);
      if (rel.startsWith('dist/') && rel.endsWith('.js')) {
        files.add(`src/${rel.slice('dist/'.length, -3)}.ts`);
      }
    }
    for (const rel of suite.tests ?? []) files.add(rel);
  }
  return [...files].sort();
}

/**
 * 声明式全仓门禁注册表（commit / push / pr / release 唯一真源）。
 */
export function buildGateRegistry() {
  const isMac = process.platform === 'darwin';
  const isWin = process.platform === 'win32';

  return [
    {
      id: 'privacy',
      label: '隐私门禁',
      profiles: ['commit', 'push', 'pr', 'release'],
      priority: 10,
      cacheable: true,
      inputs: async (ctx) => {
        if (ctx.profile === 'commit') return null;
        const gitFiles = listRepoPrivacyFiles(ctx.root);
        return {
          dirs: ['src', 'runtime', 'native', 'tools', 'test', 'dict', 'ui-strings', 'assets', 'docs', '.github', '.githooks', 'windows', 'site', 'licenses'],
          files:
            gitFiles && gitFiles.length > 0
              ? gitFiles
              : [
                  'package.json',
                  'package-lock.json',
                  'biome.json',
                  'tsconfig.json',
                  'tsconfig.runtime.json',
                  'README.md',
                  'README_ZH.md',
                  'AGENTS.md',
                  'SECURITY.md',
                  'CHANGELOG.md',
                  'CONTRIBUTING.md',
                  'PROJECT.md',
                  'THIRD_PARTY_NOTICES.md',
                  'CODE_OF_CONDUCT.md',
                ],
        };
      },
      run: async (ctx) => {
        const args = [join(ctx.root, 'tools/check-privacy.mjs')];
        if (ctx.profile === 'commit') args.push('--staged');
        await runProcessStep(ctx.root, ctx.reportDir, '隐私门禁', process.execPath, args);
        return { note: ctx.profile === 'commit' ? 'staged' : 'full repo' };
      },
    },
    {
      id: 'json-syntax',
      label: 'JSON 语法检查',
      profiles: ['commit'],
      priority: 12,
      cacheable: false,
      run: async (ctx) => {
        await verifyChangedJsonFiles(ctx.root, ctx.changedFiles);
        return { note: 'staged JSON' };
      },
    },
    {
      id: 'biome',
      label: 'Biome 静态 Lint 与变更格式',
      profiles: ['commit', 'push', 'pr', 'release'],
      priority: 15,
      cacheable: true,
      inputs: async (ctx) =>
        ctx.profile === 'commit'
          ? null
          : {
              dirs: ['src', 'runtime', 'tools', 'test', 'windows/app/src', 'windows/app/scripts', 'windows/tools'],
              files: ['biome.json', 'package-lock.json'],
              extra: { formatTargets: ctx.formatTargets },
            },
      run: async (ctx) => {
        if (!existsSync(biomeBinary(ctx.root))) throw new Error('缺少 Biome 二进制，请运行 npm ci');
        const execBiome = (logName, args) => {
          const cmd = biomeCommand(ctx.root, args);
          return runProcessStep(ctx.root, ctx.reportDir, logName, cmd.binary, cmd.args);
        };
        if (ctx.profile === 'commit') {
          if (ctx.changedManagedJs.length === 0) return { note: '无暂存 TS/JS 变更' };
          await execBiome('Biome检查', ['lint', '--no-errors-on-unmatched', ...ctx.changedManagedJs]);
          if (ctx.formatTargets.length > 0) {
            await execBiome('Biome格式检查', ['format', '--no-errors-on-unmatched', ...ctx.formatTargets]);
          }
          return { note: `${ctx.changedManagedJs.length} 个暂存文件` };
        }
        await execBiome('Biome检查', ['lint']);
        if (ctx.formatTargets.length > 0) {
          await execBiome('Biome格式检查', ['format', '--no-errors-on-unmatched', ...ctx.formatTargets]);
        }
        return {
          note: ctx.formatTargets.length > 0 ? `lint 零错 + ${ctx.formatTargets.length} 个新文件格式通过` : 'lint 零错',
        };
      },
    },
    {
      id: 'arch',
      label: '架构棘轮门禁',
      profiles: ['push', 'pr', 'release'],
      priority: 18,
      cacheable: true,
      when: (ctx) => (ctx.profile === 'push' && ctx.onlyDocs ? { run: false, reason: '纯文档变更' } : true),
      inputs: async () => ({
        dirs: [
          'src',
          'runtime',
          'native',
          'tools',
          'windows/app/src',
          'windows/app/src-tauri/src',
          'windows/win-helper/src',
          'assets/i18n',
        ],
        files: ['tsconfig.runtime.json'],
      }),
      run: async (ctx) => {
        await runProcessStep(ctx.root, ctx.reportDir, '架构门禁', process.execPath, [
          join(ctx.root, 'tools/check-arch.mjs'),
        ]);
        return { note: '棘轮通过' };
      },
    },
    {
      id: 'invariants',
      label: '领域安全红线与三端 IPC 契约',
      profiles: ['push', 'pr', 'release'],
      priority: 19,
      cacheable: true,
      when: (ctx) => (ctx.profile === 'push' && ctx.onlyDocs ? { run: false, reason: '纯文档变更' } : true),
      inputs: async () => ({
        dirs: [
          'src',
          'runtime',
          'native',
          'windows/app/src',
          'windows/app/src-tauri/src',
          'windows/app/src-tauri/capabilities',
          'windows/win-helper/src',
        ],
        files: [
          'windows/app/src-tauri/tauri.conf.json',
          'tools/gate/invariants.mjs',
          'dict/base.json',
          'assets/ui-extraction-manifest.json',
        ],
      }),
      run: async (ctx) => {
        const { evaluateSecurityInvariants } = await import('./invariants.mjs');
        const res = evaluateSecurityInvariants(ctx.root);
        const sarifRun = { toolName: 'GravityBox Invariants', findings: res.findings };
        if (!res.ok) {
          const err = new Error(`领域安全红线门禁未通过（${res.findings.length} 项违规）`);
          err.detail = res.findings.map((f) => `[${f.ruleId}] ${f.file}:${f.line} — ${f.message}`).join('\n');
          err.sarifRun = sarifRun;
          throw err;
        }
        return {
          note: `IPC=${res.summary.backendCommandCount}/${res.summary.tauriCommandCount}, 0 违规`,
          sarifRun,
        };
      },
    },
    {
      id: 'docs-source',
      label: '源码文档与媒体链接一致性',
      profiles: ['push', 'pr', 'release'],
      priority: 20,
      cacheable: true,
      when: (ctx) =>
        ctx.profile === 'push' && !ctx.scope.docs && !ctx.changedFiles.includes('package.json')
          ? { run: false, reason: '未涉及文档或版本清单' }
          : true,
      inputs: async () => ({
        dirs: ['assets/screenshots', '.github/ISSUE_TEMPLATE'],
        files: [
          'package.json',
          'package-lock.json',
          'src/bundle.ts',
          'assets/master-1024.png',
          'README.md',
          'README_ZH.md',
          'README.zh-CN.md',
          'README_EN.md',
          'CHANGELOG.md',
          'PROJECT.md',
          'SECURITY.md',
          'CONTRIBUTING.md',
          'AGENTS.md',
          'docs/CONVERSATION_STATUS_HUD_ARCHITECTURE.md',
          'windows/app/package.json',
          'windows/app/package-lock.json',
          'windows/app/vite.config.ts',
          'windows/app/src/lib/tauri.ts',
          'windows/app/src/pages/AboutPage.tsx',
          'windows/app/src-tauri/tauri.conf.json',
          'windows/app/src-tauri/Cargo.toml',
          'windows/win-helper/Cargo.toml',
          'tools/check-docs.mjs',
          'tools/release-integrity.mjs',
          'tools/native-target.mjs',
          'tools/update-acceptance.mjs',
        ],
      }),
      run: async (ctx) => {
        await runProcessStep(ctx.root, ctx.reportDir, '文档一致性', process.execPath, [
          join(ctx.root, 'tools/check-docs.mjs'),
          '--source-only',
        ]);
        await verifyMarkdownMediaLinks(ctx.root);
        return { note: '文档与链接一致' };
      },
    },
    {
      id: 'workflow-sec',
      label: 'GitHub Workflows 安全审计',
      profiles: ['push', 'pr', 'release'],
      priority: 21,
      cacheable: true,
      when: (ctx) => (ctx.profile === 'push' && !ctx.scope.workflows ? { run: false, reason: '未修改工作流' } : true),
      inputs: async (ctx) => ({
        dirs: ['.github/workflows'],
        files: ['tools/gate/workflow-audit.mjs', '.github/dependabot.yml'],
        extra: {
          requireExternal: Boolean(ctx.options?.requireExternal),
          actionlint: probeCliVersionTag('actionlint', ['-version']),
          zizmor: probeCliVersionTag('zizmor', ['--version']),
        },
      }),
      run: async (ctx) => {
        const { auditWorkflows } = await import('./workflow-audit.mjs');
        const res = auditWorkflows(ctx.root, { requireExternal: Boolean(ctx.options?.requireExternal) });
        const sarifRun = { toolName: 'GravityBox Workflow Security', findings: res.findings };
        if (!res.ok) {
          const err = new Error(`Workflow 安全审计未通过（${res.findings.length} 项）`);
          err.detail = res.findings.map((f) => `[${f.ruleId}] ${f.file}:${f.line} — ${f.message}`).join('\n');
          err.sarifRun = sarifRun;
          throw err;
        }
        return {
          note: `${res.fileCount} 工作流通过（${res.externalRan.length ? `内置+${res.externalRan.join('+')}` : '仅内置离线校验，未跑外部 actionlint/zizmor'}）`,
          sarifRun,
        };
      },
    },
    {
      id: 'dep-audit',
      label: '依赖漏洞与安全豁免审计',
      profiles: ['push', 'pr', 'release'],
      priority: 21,
      cacheable: true,
      when: (ctx) => (ctx.profile === 'push' && !ctx.scope.deps ? { run: false, reason: '未修改依赖清单' } : true),
      inputs: async (ctx) => ({
        files: [
          'package-lock.json',
          'windows/app/package-lock.json',
          'windows/win-helper/Cargo.lock',
          'windows/app/src-tauri/Cargo.lock',
          'windows/deny.toml',
          '.github/security-allowlist.json',
          'tools/gate/dep-audit.mjs',
        ],
        extra: {
          online: process.env.CI === 'true',
          strict: Boolean(ctx.options?.strict),
          requireExternal: Boolean(ctx.options?.requireExternal),
          utcDay: new Date().toISOString().slice(0, 10),
          cargoDeny: probeCliVersionTag('cargo-deny', ['--version']),
        },
      }),
      run: async (ctx) => {
        const { runDependencyAudit } = await import('./dep-audit.mjs');
        const res = runDependencyAudit(ctx.root, {
          online: process.env.CI === 'true',
          strict: ctx.options?.strict,
          requireExternal: Boolean(ctx.options?.requireExternal),
        });
        const sarifRun = { toolName: 'GravityBox Dependency Audit', findings: res.findings };
        if (!res.ok) {
          const err = new Error(`依赖安全审计未通过（${res.findings.length} 项）`);
          err.detail = res.findings.map((f) => `[${f.ruleId}] ${f.file} — ${f.message}`).join('\n');
          err.sarifRun = sarifRun;
          throw err;
        }
        return { note: `${res.mode === 'online' ? '在线扫描' : '仅离线豁免校验'}：${res.notes.join(', ')}`, sarifRun };
      },
    },
    {
      id: 'release-contracts',
      label: '发布与工作流安全契约',
      profiles: ['pr', 'release'],
      priority: 22,
      cacheable: true,
      inputs: async () => ({
        dirs: ['.github/workflows', 'tools/homebrew', 'tools/scoop'],
        files: [
          'test/release-contracts.test.mjs',
          'tools/release-integrity.mjs',
          'tools/release-scope.mjs',
          'tools/check-docs.mjs',
          'tools/package-mac.mjs',
          'tools/package-win.mjs',
          'tools/gravitybox-win.nsi',
          'tools/update-homebrew-cask.mjs',
          'tools/update-scoop-manifest.mjs',
          'tools/smoke-test-mac-package.mjs',
          'tools/gate/scope.mjs',
          'windows/app/src-tauri/tauri.conf.json',
          'package.json',
          'SECURITY.md',
          'README.md',
          'README_ZH.md',
          'PROJECT.md',
        ],
      }),
      run: async (ctx) => {
        await runProcessStep(ctx.root, ctx.reportDir, '发布契约', process.execPath, [
          '--test',
          join(ctx.root, 'test/release-contracts.test.mjs'),
        ]);
        return { note: '40位 SHA 与契约通过' };
      },
    },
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
      inputs: async () => ({
        dirs: ['src/sqlite', 'src/usage'],
        files: [
          'src/usage-ledger.ts',
          'src/usage-ledger-worker.ts',
          'src/usage-ledger-protocol.ts',
          'src/process-lock.ts',
          'src/i18n.ts',
          'test/persistence-migration.test.mjs',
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
      inputs: async (ctx) => ({
        dirs: ['dict', 'ui-strings', 'vendor/antigravity'],
        files: [
          'src/bundle.ts',
          'src/dictionary.ts',
          'src/coverage.ts',
          'tools/coverage-report.mjs',
          'tools/extract-ui-ast.mjs',
          'tools/extract-inline-groups-ast.mjs',
          'tools/extraction-snapshot.mjs',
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
      inputs: async () => ({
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
          'tools/copy-runtime.mjs',
          'tools/setup-test-browser.mjs',
          'tools/lib/chrome.mjs',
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
      inputs: async () => ({
        dirs: ['src/poster', 'src/insights'],
        files: [
          'src/annual-report.ts',
          'src/usage-insights.ts',
          'tools/poster-void-audit.mjs',
          'tools/poster-audit-fixtures.mjs',
          'tools/lib/chrome.mjs',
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
      inputs: async () => ({
        dirs: ['src/usage', 'src/sqlite', 'src/proxy'],
        files: [
          ...collectCoverageGateInputFiles(),
          'src/usage-ledger-worker.ts',
          'src/release-update-downloader.ts',
        ],
      }),
      run: async (ctx) => {
        await runProcessStep(ctx.root, ctx.reportDir, '核心域覆盖率棘轮', process.execPath, [
          join(ctx.root, 'tools/gate/coverage-gate.mjs'),
        ]);
        return { note: '核心域覆盖率达标' };
      },
    },
    {
      id: 'swift-ui-typecheck',
      label: 'Swift 增量核心与 UI 夹具类型检查',
      profiles: ['push', 'pr', 'release'],
      exclusiveSlot: 'swiftc',
      priority: 28,
      cacheable: false,
      when: (ctx) => {
        if (!isMac) return { run: false, reason: `非 macOS 平台 (${process.platform})` };
        if (ctx.profile === 'push' && !ctx.scope.native) return { run: false, reason: '无 native/ 变更' };
        return true;
      },
      run: async (ctx) => {
        await runProcessStep(ctx.root, ctx.reportDir, 'UI测试类型检查', process.execPath, [
          join(ctx.root, 'tools/native-build.mjs'),
          '--typecheck',
          '--ui-test',
        ]);
        await runProcessStep(ctx.root, ctx.reportDir, '主程序入口类型检查', process.execPath, [
          join(ctx.root, 'tools/native-build.mjs'),
          '--typecheck',
        ]);
        return { note: '增量 GravityBoxCore + AppEntry 就绪' };
      },
    },
    {
      id: 'native-unit',
      label: 'macOS 原生 Swift 单测',
      profiles: ['push', 'pr', 'release'],
      dependsOn: ['build-ts', 'swift-ui-typecheck'],
      exclusiveSlot: 'swiftc',
      priority: 40,
      cacheable: false,
      when: (ctx) => {
        if (!isMac) return { run: false, reason: `非 macOS 平台 (${process.platform})` };
        if (ctx.profile === 'push' && !ctx.scope.native) return { run: false, reason: '无 native/ 变更' };
        return true;
      },
      run: async (ctx) => {
        const env = { ...process.env, GRAVITYBOX_SKIP_REPO_PRIVACY_TEST: '1' };
        await runProcessStep(
          ctx.root,
          ctx.reportDir,
          '原生单测',
          process.execPath,
          [join(ctx.root, 'tools/run-tests.mjs'), '--native'],
          { env },
        );
        return { note: 'Swift 行为测试通过' };
      },
    },
    {
      id: 'swift-release-opt',
      label: 'Swift 发布模式 (-O WMO) 编译检查',
      profiles: ['release'],
      exclusiveSlot: 'swiftc',
      priority: 45,
      cacheable: false,
      when: () => (!isMac ? { run: false, reason: `非 macOS 平台 (${process.platform})` } : true),
      run: async (ctx) => {
        await mkdir(join(ctx.root, '.cache'), { recursive: true });
        const swiftBinaryPath = join(ctx.root, '.cache/GravityBox-native-verified');
        const swiftMetaPath = join(ctx.root, '.cache/GravityBox-native-verified.meta.json');
        const forceSwift = ctx.options.forceSwift || process.env.GRAVITYBOX_FORCE_SWIFT === '1';
        const swiftInputsDigest = await computeSwiftInputsDigest(ctx.root);

        let hit = false;
        if (!forceSwift && existsSync(swiftBinaryPath) && existsSync(swiftMetaPath)) {
          try {
            const meta = JSON.parse(await readFile(swiftMetaPath, 'utf8'));
            if (meta?.swiftInputsDigest === swiftInputsDigest && typeof meta?.binarySha256 === 'string') {
              const actualBinSha = createHash('sha256')
                .update(await readFile(swiftBinaryPath))
                .digest('hex');
              hit = actualBinSha === meta.binarySha256;
            }
          } catch {
            hit = false;
          }
        }
        if (hit) return { note: '源码未变更，复用已校验 -O 二进制' };

        const swiftArgs = await nativeBuildArgs(ctx.root, swiftBinaryPath);
        await runProcessStep(ctx.root, ctx.reportDir, 'Swift检查', '/usr/bin/swiftc', swiftArgs);
        const binarySha256 = createHash('sha256')
          .update(await readFile(swiftBinaryPath))
          .digest('hex');
        await writeFile(
          swiftMetaPath,
          `${JSON.stringify({ swiftInputsDigest, binarySha256, at: new Date().toISOString() }, null, 2)}\n`,
          'utf8',
        );
        return { note: '-O WMO 编译通过' };
      },
    },
    {
      id: 'win-stack',
      label: 'Windows 前端与 Rust/Tauri 校验',
      profiles: ['push', 'pr', 'release'],
      priority: 38,
      cacheable: false,
      when: (ctx) => {
        if (isWin) return true;
        if (ctx.scope.windows && existsSync(join(ctx.root, 'windows/app/node_modules'))) return true;
        return { run: false, reason: '非 Windows 且无 windows/ 变更或未安装前端依赖' };
      },
      run: async (ctx) => {
        const winAppDir = join(ctx.root, 'windows', 'app');
        if (isWin) {
          const winHelperDir = join(ctx.root, 'windows', 'win-helper');
          if (existsSync(join(winHelperDir, 'Cargo.toml'))) {
            await runProcessStep(ctx.root, ctx.reportDir, 'WinHelper-Rust格式', 'cargo', ['fmt', '--check'], {
              cwd: winHelperDir,
            });
            await runProcessStep(
              ctx.root,
              ctx.reportDir,
              'WinHelper-Clippy',
              'cargo',
              ['clippy', '--all-targets', '--', '-D', 'warnings'],
              { cwd: winHelperDir },
            );
            await runProcessStep(ctx.root, ctx.reportDir, 'WinHelper-Cargo测试', 'cargo', ['test'], {
              cwd: winHelperDir,
            });
          }
          if (existsSync(join(winAppDir, 'package.json'))) {
            if (!existsSync(join(winAppDir, 'node_modules'))) {
              throw new Error('Windows 桌面端缺少 node_modules，请先在 windows/app 执行 npm ci');
            }
            const npmBuild = npmCommand(['run', 'build']);
            await runProcessStep(ctx.root, ctx.reportDir, 'Windows桌面端-前端构建', npmBuild.binary, npmBuild.args, {
              cwd: winAppDir,
            });
          }
          const tauriDir = join(winAppDir, 'src-tauri');
          if (existsSync(join(tauriDir, 'Cargo.toml'))) {
            await runProcessStep(ctx.root, ctx.reportDir, 'Windows桌面端-Rust格式', 'cargo', ['fmt', '--check'], {
              cwd: tauriDir,
            });
            await runProcessStep(
              ctx.root,
              ctx.reportDir,
              'Windows桌面端-Clippy',
              'cargo',
              ['clippy', '--all-targets', '--', '-D', 'warnings'],
              { cwd: tauriDir },
            );
            await runProcessStep(ctx.root, ctx.reportDir, 'Windows桌面端-Cargo测试', 'cargo', ['test'], {
              cwd: tauriDir,
            });
          }
          return { note: 'Windows Rust + 前端通过' };
        }
        const npmBuild = npmCommand(['run', 'build']);
        await runProcessStep(ctx.root, ctx.reportDir, 'Windows前端构建', npmBuild.binary, npmBuild.args, {
          cwd: winAppDir,
        });
        return {
          note: '仅完成 Windows 前端构建（非 Windows 宿主未校验 win-helper 与 src-tauri 的 Rust 编译/Clippy/单测，须在 Windows x64 独立验收）',
        };
      },
    },
  ];
}

export function buildPushContext(root, changedFiles, { addedFiles = [], checkDiffFormat = false } = {}) {
  const scope = classifyChangedFiles(changedFiles);
  const onlyDocs =
    scope.docs &&
    !scope.coreTs &&
    !scope.runtime &&
    !scope.native &&
    !scope.windows &&
    !scope.dict &&
    !scope.toolsOrTests &&
    !scope.unknown;
  const needsBackendTests = Boolean(
    scope.coreTs || scope.runtime || scope.dict || scope.toolsOrTests || scope.unknown || changedFiles.length === 0,
  );
  const changedManagedJs = changedFiles.filter((f) => MANAGED_JS_RE.test(f) && existsSync(join(root, f)));
  const addedManagedJs = addedFiles.filter((f) => MANAGED_JS_RE.test(f) && existsSync(join(root, f)));
  const formatTargets = checkDiffFormat ? changedManagedJs : addedManagedJs;
  return { scope, onlyDocs, needsBackendTests, changedManagedJs, addedManagedJs, formatTargets };
}
