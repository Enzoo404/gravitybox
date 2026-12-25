import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  biomeBinary,
  biomeCommand,
  listRepoPrivacyFiles,
  probeCliVersionTag,
  runProcessStep,
  verifyChangedJsonFiles,
  verifyMarkdownMediaLinks,
} from './runners.mjs';
import { expandTransitiveGateInputs } from './scope.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const DOCS_SOURCE_PUSH_TRIGGER_FILES = new Set([
  'package.json',
  'package-lock.json',
  'tools/check-docs.mjs',
  'tools/lib/supported-versions.mjs',
  'windows/app/package.json',
  'windows/app/package-lock.json',
  'windows/app/vite.config.ts',
  'windows/app/src-tauri/tauri.conf.json',
  'windows/app/src-tauri/Cargo.toml',
  'windows/app/src-tauri/Cargo.lock',
  'windows/win-helper/Cargo.toml',
  'windows/win-helper/Cargo.lock',
]);

/**
 * 静态治理、安全审计与发布契约门禁。
 */
export function buildGovernanceGates() {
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
          dirs: [
            'src',
            'runtime',
            'native',
            'tools',
            'test',
            'assets',
            'docs',
            '.github',
            '.githooks',
            'windows',
            'site',
            'licenses',
          ],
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
      inputs: async (ctx) =>
        expandTransitiveGateInputs(ctx?.root ?? REPO_ROOT, {
          dirs: [
            'src',
            'runtime',
            'native',
            'windows/app/src',
            'windows/app/src-tauri/src',
            'windows/app/src-tauri/capabilities',
            'windows/win-helper/src',
          ],
          files: ['windows/app/src-tauri/tauri.conf.json', 'tools/gate/invariants.mjs'],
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
        ctx.profile === 'push' &&
        !ctx.scope.docs &&
        !ctx.changedFiles.some((f) => DOCS_SOURCE_PUSH_TRIGGER_FILES.has(f))
          ? { run: false, reason: '未涉及文档或版本清单' }
          : true,
      inputs: async (ctx) =>
        expandTransitiveGateInputs(ctx?.root ?? REPO_ROOT, {
          dirs: ['assets/screenshots', '.github/ISSUE_TEMPLATE'],
          files: [
            'package.json',
            'package-lock.json',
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
            'windows/app/src-tauri/Cargo.lock',
            'windows/win-helper/Cargo.toml',
            'windows/win-helper/Cargo.lock',
            'tools/check-docs.mjs',
            'tools/lib/supported-versions.mjs',
            'tools/release-integrity.mjs',
            'tools/native-target.mjs',
            'tools/update-acceptance.mjs',
            'tools/gate/runners.mjs',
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
      inputs: async (ctx) =>
        expandTransitiveGateInputs(ctx?.root ?? REPO_ROOT, {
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
      inputs: async (ctx) =>
        expandTransitiveGateInputs(ctx?.root ?? REPO_ROOT, {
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
            online: Boolean(ctx.options?.online || process.env.CI === 'true'),
            strict: Boolean(ctx.options?.strict),
            requireExternal: Boolean(ctx.options?.requireExternal),
            utcDay: new Date().toISOString().slice(0, 10),
            cargoDeny: probeCliVersionTag('cargo-deny', ['--version']),
          },
        }),
      run: async (ctx) => {
        const { runDependencyAudit } = await import('./dep-audit.mjs');
        const online = Boolean(ctx.options?.online || process.env.CI === 'true');
        const strict = Boolean(ctx.options?.strict);
        const requireExternal = Boolean(ctx.options?.requireExternal);
        const requireNpmComplete = ctx.profile === 'release' && online;
        const res = runDependencyAudit(ctx.root, {
          online,
          strict,
          requireExternal,
          requireNpmComplete,
        });
        const sarifRun = { toolName: 'GravityBox Dependency Audit', findings: res.findings };
        if (!res.ok || ((strict || requireExternal) && !res.complete) || (requireNpmComplete && !res.npmComplete)) {
          const reason = !res.ok
            ? `依赖安全审计未通过（${res.findings.length} 项）`
            : `严格依赖安全审计未完整执行（跳过：${res.skippedChecks.join(', ')}）`;
          const err = new Error(reason);
          err.detail = res.findings.length
            ? res.findings.map((f) => `[${f.ruleId}] ${f.file} — ${f.message}`).join('\n')
            : `skippedChecks=${res.skippedChecks.join(', ')}`;
          err.sarifRun = sarifRun;
          throw err;
        }
        const prefix = !res.complete
          ? `未完整审计（跳过：${res.skippedChecks.join(', ')}）`
          : res.mode === 'online'
            ? '在线扫描完整通过'
            : '仅离线豁免校验';
        return { note: `${prefix}：${res.notes.join(', ')}`, sarifRun };
      },
    },
    {
      id: 'release-contracts',
      label: '发布与工作流安全契约',
      profiles: ['pr', 'release'],
      priority: 22,
      cacheable: true,
      inputs: async (ctx) =>
        expandTransitiveGateInputs(ctx?.root ?? REPO_ROOT, {
          dirs: ['.github/workflows', 'tools/homebrew', 'tools/scoop'],
          files: [
            'test/release-contracts.test.mjs',
            'tools/release-integrity.mjs',
            'tools/lib/manual-acceptance.mjs',
            'tools/release-scope.mjs',
            'tools/check-docs.mjs',
            'tools/package-mac.mjs',
            'tools/package-win.mjs',
            'tools/gravitybox-win.nsi',
            'tools/update-homebrew-cask.mjs',
            'tools/update-scoop-manifest.mjs',
            'tools/lib/package-manifest.mjs',
            'tools/smoke-test-mac-package.mjs',
            'tools/gate/registry.mjs',
            'tools/gate/registry-governance.mjs',
            'tools/gate/registry-platform.mjs',
            'tools/gate/scope.mjs',
            'tools/gate/runners.mjs',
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
  ];
}
