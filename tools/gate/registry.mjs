import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { computeSwiftInputsDigest, nativeBuildArgs } from '../native-build.mjs';
import {
  checkReleaseConsistency,
  collectReleaseArtifacts,
  renderReleaseConsistency,
  sourceDigest,
  vendorEvidence,
  windowsSourceDigest,
} from '../release-integrity.mjs';
import {
  describeValidationScope,
  recordedScopeFields,
  resolveValidationScope,
  VALIDATION_SCOPE_TARGETED,
} from '../release-scope.mjs';
import { resolveVerifiedWinBinaryHashes, verifiedReleasePath } from './paths.mjs';
import { classifyChangedFiles, resolveImpactedTestFiles } from './scope.mjs';

const runExec = promisify(execFile);
const MANAGED_JS_RE = /^(?:src|runtime|tools|test|windows\/app\/src|windows\/app\/scripts)\/.*\.(?:ts|tsx|js|mjs)$/;
const JSON_CHECK_RE =
  /^(?:dict\/.*\.json|assets\/i18n\/.*\.json|package\.json|biome\.json|tsconfig(?:\.runtime)?\.json|tools\/(?:arch-ratchet|coverage-ratchet)\.json|tools\/gate\/tool-versions\.json)$/;

function npmCommand(args) {
  const npmExecPath = process.env.npm_execpath;
  if (npmExecPath && existsSync(npmExecPath)) {
    return { binary: process.execPath, args: [npmExecPath, ...args] };
  }
  if (process.platform === 'win32') {
    return { binary: 'cmd.exe', args: ['/d', '/s', '/c', 'npm', ...args] };
  }
  return { binary: 'npm', args };
}

function biomeBinary(root) {
  return join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'biome.cmd' : 'biome');
}

async function runProcessStep(root, reportDir, logName, binary, args, { env, cwd } = {}) {
  try {
    const result = await runExec(binary, args, {
      cwd: cwd ?? root,
      maxBuffer: 24e6,
      windowsHide: true,
      ...(env ? { env } : {}),
    });
    const combined = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    if (reportDir && logName) {
      await mkdir(reportDir, { recursive: true });
      await writeFile(join(reportDir, `${logName}.log`), combined, 'utf8');
    }
    return combined;
  } catch (error) {
    const detail = `${error?.stdout ?? ''}${error?.stderr ?? ''}`;
    if (reportDir && logName) {
      await mkdir(reportDir, { recursive: true });
      await writeFile(join(reportDir, `${logName}.log`), detail, 'utf8');
    }
    const wrapped = new Error(error?.message || `${logName || binary} 执行失败`);
    wrapped.detail = detail;
    wrapped.code = error?.code ?? 1;
    throw wrapped;
  }
}

async function verifyMarkdownMediaLinks(root) {
  const missing = [];
  for (const doc of ['README.md', 'README_ZH.md', 'README.zh-CN.md', 'README_EN.md']) {
    const absDoc = join(root, doc);
    if (!existsSync(absDoc)) continue;
    const text = await readFile(absDoc, 'utf8');
    for (const m of text.matchAll(/(?:src=|srcset=|!\[[^\]]*\]\()(["']?)(?:\.\/)?(assets\/[^"')\s>#]+)/g)) {
      const target = m[2];
      if (!existsSync(resolve(root, target))) {
        missing.push(`${doc}: 缺少引用资源 ${target}`);
      }
    }
  }
  if (missing.length > 0) {
    const err = new Error(`Markdown 本地媒体链接缺失（${missing.length} 处）`);
    err.detail = missing.join('\n');
    throw err;
  }
}

async function verifyChangedJsonFiles(root, files) {
  const errors = [];
  for (const rel of files) {
    if (!JSON_CHECK_RE.test(rel)) continue;
    const abs = join(root, rel);
    if (!existsSync(abs)) continue;
    try {
      JSON.parse(await readFile(abs, 'utf8'));
    } catch (e) {
      errors.push(`${rel}: ${e.message}`);
    }
  }
  if (errors.length > 0) {
    const err = new Error(`JSON 语法校验失败（${errors.length} 个文件）`);
    err.detail = errors.join('\n');
    throw err;
  }
}

async function runDictGates(ctx) {
  const { root, reportDir, options } = ctx;
  const { SUPPORTED_BUNDLES } = await import(pathToFileURL(join(root, 'dist', 'bundle.js')).href);
  const supportedVersions = [...SUPPORTED_BUNDLES.keys()];
  const scope = resolveValidationScope(options.scopeArgv, supportedVersions);
  ctx.validationScope = scope;

  const extracted = new Set(
    (await readdir(join(root, 'ui-strings'))).filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -5)),
  );
  const uncovered = scope.targetAppVersions.filter((v) => !extracted.has(v));
  if (uncovered.length) {
    throw new Error(
      `词典门禁缺少界面串提取：${uncovered.join('、')}；请先运行 node tools/extract-ui-strings.mjs --version <版本>`,
    );
  }

  const latestVersion = scope.targetAppVersions[scope.targetAppVersions.length - 1];
  const latestSupportedVersion = supportedVersions[supportedVersions.length - 1];
  const gateTasks = [];
  for (const targetVersion of scope.targetAppVersions) {
    const cachedBundle = join(root, 'vendor', 'antigravity', targetVersion, 'main.js');
    const shouldVerifyVendor =
      !options.noVendor &&
      existsSync(cachedBundle) &&
      (options.fullVendor || scope.mode === VALIDATION_SCOPE_TARGETED || targetVersion === latestVersion);
    const file = `${targetVersion}.json`;
    const expected = SUPPORTED_BUNDLES.get(targetVersion);
    const stringsPath = join(root, 'ui-strings', file);
    const reportOut = join(reportDir, `coverage-${file}`);
    const gateArgs = [
      join(root, 'tools/coverage-report.mjs'),
      '--strings',
      stringsPath,
      '--gate',
      '--skip-advisory-scan',
      '--out',
      reportOut,
    ];
    if (expected) gateArgs.push('--expect-bundle-sha256', expected);
    if (shouldVerifyVendor) {
      gateArgs.push('--bundle', cachedBundle);
    } else {
      gateArgs.push('--no-vendor');
    }
    gateTasks.push({ targetVersion, shouldVerifyVendor, stringsPath, reportOut, expected, gateArgs });
  }

  const latestTask = gateTasks.find((t) => t.targetVersion === latestSupportedVersion);
  ctx.shouldVerifyLatestVendor = Boolean(!options.noVendor && latestTask?.shouldVerifyVendor);

  const vendorTasks = gateTasks.filter((t) => t.shouldVerifyVendor);
  const noVendorTasks = gateTasks.filter((t) => !t.shouldVerifyVendor);

  const runNoVendor = async () => {
    if (!noVendorTasks.length) return;
    const { loadDictLayers, properNounViolations, runCoverageReport } = await import(
      pathToFileURL(join(root, 'tools/coverage-report.mjs')).href
    );
    const { inlineSlotViolations } = await import(
      pathToFileURL(join(root, 'tools/extract-inline-groups-ast.mjs')).href
    );
    const dictDir = join(root, 'dict');
    const dictLoaded = await loadDictLayers(dictDir);
    const preloadedDict = {
      ...dictLoaded,
      violations: properNounViolations(dictLoaded.entries),
      slotViolations: inlineSlotViolations(dictLoaded.entries),
    };
    await mkdir(reportDir, { recursive: true });
    for (const task of noVendorTasks) {
      const result = await runCoverageReport({
        stringsPath: task.stringsPath,
        dictDir,
        expectSha256: task.expected,
        noVendor: true,
        skipAdvisoryScan: true,
        out: task.reportOut,
        gate: true,
        preloadedDict,
      });
      const detail = `${result.stdout}${result.stderr}`;
      await writeFile(join(reportDir, `词典门禁-${task.targetVersion}.log`), detail, 'utf8');
      if (result.exitCode !== 0) {
        const err = new Error(`词典门禁-${task.targetVersion} 未通过（exit ${result.exitCode}）`);
        err.detail = detail;
        throw err;
      }
    }
  };

  const runVendor = async () => {
    if (!vendorTasks.length) return;
    const concurrency = Math.max(1, Math.min(4, cpus().length || 2));
    let cursor = 0;
    await Promise.all(
      Array.from({ length: Math.min(concurrency, vendorTasks.length) }, async () => {
        while (cursor < vendorTasks.length) {
          const task = vendorTasks[cursor++];
          await runProcessStep(root, reportDir, `词典门禁-${task.targetVersion}`, process.execPath, task.gateArgs);
        }
      }),
    );
  };

  await Promise.all([runNoVendor(), runVendor()]);
  return {
    note: `${scope.targetAppVersions.length} 个版本（vendor=${vendorTasks.length}）`,
  };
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
      inputs: async (ctx) =>
        ctx.profile === 'commit'
          ? null
          : {
              dirs: ['src', 'runtime', 'native', 'tools', 'test', 'dict', 'assets', 'docs', '.github'],
              files: ['package.json', 'README.md', 'README_ZH.md', 'AGENTS.md', 'SECURITY.md', 'CHANGELOG.md'],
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
              dirs: ['src', 'runtime', 'tools', 'test', 'windows/app/src', 'windows/app/scripts'],
              files: ['biome.json', 'package-lock.json'],
              extra: { formatTargets: ctx.formatTargets },
            },
      run: async (ctx) => {
        const bin = biomeBinary(ctx.root);
        if (!existsSync(bin)) throw new Error('缺少 Biome 二进制，请运行 npm ci');
        if (ctx.profile === 'commit') {
          if (ctx.changedManagedJs.length === 0) return { note: '无暂存 TS/JS 变更' };
          await runProcessStep(ctx.root, ctx.reportDir, 'Biome检查', bin, [
            'lint',
            '--no-errors-on-unmatched',
            ...ctx.changedManagedJs,
          ]);
          if (ctx.formatTargets.length > 0) {
            await runProcessStep(ctx.root, ctx.reportDir, 'Biome格式检查', bin, [
              'format',
              '--no-errors-on-unmatched',
              ...ctx.formatTargets,
            ]);
          }
          return { note: `${ctx.changedManagedJs.length} 个暂存文件` };
        }
        await runProcessStep(ctx.root, ctx.reportDir, 'Biome检查', bin, ['lint']);
        if (ctx.formatTargets.length > 0) {
          await runProcessStep(ctx.root, ctx.reportDir, 'Biome格式检查', bin, [
            'format',
            '--no-errors-on-unmatched',
            ...ctx.formatTargets,
          ]);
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
          'windows/app/src',
          'windows/app/src-tauri/src',
          'windows/win-helper/src',
          'assets/i18n',
        ],
        files: ['tools/check-arch.mjs', 'tools/arch-ratchet.json', 'tsconfig.runtime.json'],
      }),
      run: async (ctx) => {
        await runProcessStep(ctx.root, ctx.reportDir, '架构门禁', process.execPath, [
          join(ctx.root, 'tools/check-arch.mjs'),
        ]);
        return { note: '棘轮通过' };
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
        files: [
          'package.json',
          'package-lock.json',
          'src/bundle.ts',
          'README.md',
          'README_ZH.md',
          'README.zh-CN.md',
          'README_EN.md',
          'CHANGELOG.md',
          'PROJECT.md',
          'SECURITY.md',
          'AGENTS.md',
          'assets/screenshots/README.md',
          'windows/app/package.json',
          'windows/app/package-lock.json',
          'windows/app/src-tauri/tauri.conf.json',
          'windows/app/src-tauri/Cargo.toml',
          'windows/win-helper/Cargo.toml',
          'tools/check-docs.mjs',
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
          'tools/smoke-test-mac-package.mjs',
          'tools/gate/scope.mjs',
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
        dirs: ['runtime', 'dict', 'test/browser', 'assets/i18n'],
        files: ['test/browser.mjs', 'test/fixture.html', 'src/bundle.ts', 'src/controller.ts'],
        extra: { chromeBin: process.env.CHROME_BIN || 'default' },
      }),
      run: async (ctx) => {
        await runProcessStep(ctx.root, ctx.reportDir, '浏览器回归', process.execPath, [
          join(ctx.root, 'test/browser.mjs'),
        ]);
        return { note: '4 路并行 CDP 通过' };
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
        return { note: '增量 GravityBoxCore 就绪' };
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
        return { note: 'Windows 前端类型与构建通过' };
      },
    },
  ];
}

/**
 * B05-11 强契约：macOS 必须在写入 `.cache/gate/verified-release.json` 之前先执行一致性校验（尤其是 `--strict`）；
 * strict 失败时立刻抛错中止，绝不写入或刷新旧验证凭证。
 */
export async function finalizeReleaseStamp({ root, version, initialDigest, initialWinDigest, strict, scope }) {
  const isWin = process.platform === 'win32';
  const isMac = process.platform === 'darwin';

  const digest = await sourceDigest(root);
  if (digest !== initialDigest) throw new Error('验证期间源码发生变化，请重新检查');
  const winDigest = isWin ? await windowsSourceDigest(root) : null;
  if (isWin && winDigest !== initialWinDigest) throw new Error('验证期间 Windows 源码发生变化，请重新检查');

  const verifiedPath = verifiedReleasePath(root);
  await mkdir(join(root, '.cache', 'gate'), { recursive: true });
  const tempVerifiedPath = join(root, '.cache', 'gate', `verified-release.${process.pid}.tmp`);

  let verifiedPayload;
  if (isWin) {
    const { winHelperSha256, desktopBinarySha256 } = await resolveVerifiedWinBinaryHashes(root, winDigest);
    verifiedPayload = {
      platform: 'win32',
      arch: 'x64',
      digest,
      windowsDigest: winDigest,
      vendorEvidence: await vendorEvidence(root),
      artifacts: await collectReleaseArtifacts(root),
      winHelperSha256,
      desktopBinarySha256,
      strictConsistency: strict,
      at: new Date().toISOString(),
      version,
      ...recordedScopeFields(scope),
    };
  } else if (isMac) {
    verifiedPayload = {
      digest,
      vendorEvidence: await vendorEvidence(root),
      artifacts: await collectReleaseArtifacts(root),
      nativeBinarySha256: createHash('sha256')
        .update(await readFile(join(root, '.cache/GravityBox-native-verified')))
        .digest('hex'),
      strictConsistency: strict,
      at: new Date().toISOString(),
      version,
      nativeUi: { included: false, command: 'npm run test:native-ui' },
      ...recordedScopeFields(scope),
    };
  } else {
    verifiedPayload = {
      platform: process.platform,
      arch: process.arch,
      digest,
      vendorEvidence: await vendorEvidence(root),
      artifacts: await collectReleaseArtifacts(root),
      strictConsistency: strict,
      at: new Date().toISOString(),
      version,
      ...recordedScopeFields(scope),
    };
  }

  if (isMac) {
    const release = await checkReleaseConsistency({ root, digest, strict });
    for (const line of renderReleaseConsistency(release)) process.stdout.write(`${line}\n`);
    if (strict && release.warnings.length) {
      throw new Error(`发布一致性检查未通过（--strict，${release.warnings.length} 项警告），已拒绝写入或刷新验证凭证`);
    }
  } else if (isWin) {
    process.stdout.write('[gate] Windows 平台跳过 macOS DMG 发布一致性检查\n');
  } else {
    process.stdout.write(`[gate] ${process.platform} 平台跳过 macOS DMG 发布一致性检查\n`);
  }

  await writeFile(tempVerifiedPath, `${JSON.stringify(verifiedPayload, null, 2)}\n`, 'utf8');
  await rename(tempVerifiedPath, verifiedPath);
  if (scope.mode === VALIDATION_SCOPE_TARGETED) {
    process.stdout.write(
      `[gate] 发布通过仅覆盖 ${scope.targetAppVersions.join('、')}；${scope.historicalUnverified.join('、') || '无历史版本'} 本轮未验证，不得宣称通过。\n`,
    );
  }
  return { digest, winDigest, verifiedPath, scopeDesc: describeValidationScope(scope) };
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
