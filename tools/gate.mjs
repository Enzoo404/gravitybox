#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDirectEntry } from './lib/common.mjs';
import { executeGateDag, readLastFailed, resolveDagSelection } from './gate/engine.mjs';
import { runGateAutoFix } from './gate/fix.mjs';
import { recordGateHealth } from './gate/health.mjs';
import { gateReportsDir, resolveVerifiedWinBinaryHashes } from './gate/paths.mjs';
import { buildPushContext, buildGateRegistry, finalizeReleaseStamp } from './gate/registry.mjs';
import {
  renderTerminalSummary,
  writeGateTimingsReport,
  writeGitHubStepSummary,
  writeSarifReport,
} from './gate/reporter.mjs';
import { detectAddedManagedFiles, detectLocalChangedFiles } from './gate/scope.mjs';
import { sourceDigest, windowsSourceDigest } from './release-integrity.mjs';
import { parseTargetAppVersionArg, resolveValidationScope } from './release-scope.mjs';

export { resolveVerifiedWinBinaryHashes };

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const VALID_PROFILES = new Set(['commit', 'push', 'pr', 'release']);

export function parseGateArgs(argv = []) {
  let profile = 'pr';
  let profileSet = false;
  let only = [];
  let skip = [];
  let noCache = false;
  let failedFirst = false;
  let rerunFailed = false;
  let explain = false;
  let fix = false;
  let sarif = false;
  let json = false;
  let strict = false;
  let online = false;
  let requireExternal = false;
  let noVendor = process.env.GRAVITYBOX_NO_VENDOR === '1';
  let fullVendor = process.env.GRAVITYBOX_FULL_VENDOR === '1';
  let forceSwift = process.env.GRAVITYBOX_FORCE_SWIFT === '1';
  let skipBuild = false;
  let withBrowser = false;
  let forceAllTests = process.env.GRAVITYBOX_TEST_CHANGED_ALL === '1';
  let checkDiffFormat = false;
  const scopeArgv = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--auto-extract') {
      throw new Error('验证不修改适配输入；请先显式运行 i18n:extract -- --register-bundle，审阅后再验证');
    }
    if (!arg.startsWith('-') && VALID_PROFILES.has(arg)) {
      if (profileSet) throw new Error(`只能指定一个档位：${profile} / ${arg}`);
      profile = arg;
      profileSet = true;
      continue;
    }
    if (arg === '--only') {
      const val = argv[++i];
      if (!val || val.startsWith('-')) throw new Error('--only 需要逗号分隔的门禁 ID');
      only.push(
        ...val
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      );
      continue;
    }
    if (arg.startsWith('--only=')) {
      only.push(
        ...arg
          .slice('--only='.length)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      );
      continue;
    }
    if (arg === '--skip') {
      const val = argv[++i];
      if (!val || val.startsWith('-')) throw new Error('--skip 需要逗号分隔的门禁 ID');
      skip.push(
        ...val
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      );
      continue;
    }
    if (arg.startsWith('--skip=')) {
      skip.push(
        ...arg
          .slice('--skip='.length)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      );
      continue;
    }
    if (arg === '--target-app-version') {
      scopeArgv.push(arg);
      if (i + 1 < argv.length) scopeArgv.push(argv[++i]);
      continue;
    }
    if (arg.startsWith('--target-app-version=')) {
      scopeArgv.push(arg);
      continue;
    }
    if (arg === '--no-cache') {
      noCache = true;
      continue;
    }
    if (arg === '--failed-first') {
      failedFirst = true;
      continue;
    }
    if (arg === '--rerun-failed') {
      rerunFailed = true;
      failedFirst = true;
      continue;
    }
    if (arg === '--explain') {
      explain = true;
      continue;
    }
    if (arg === '--fix') {
      fix = true;
      continue;
    }
    if (arg === '--sarif') {
      sarif = true;
      continue;
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--strict') {
      strict = true;
      continue;
    }
    if (arg === '--online') {
      online = true;
      continue;
    }
    if (arg === '--require-external') {
      requireExternal = true;
      continue;
    }
    if (arg === '--no-vendor') {
      noVendor = true;
      continue;
    }
    if (arg === '--full-vendor') {
      fullVendor = true;
      continue;
    }
    if (arg === '--force-swift') {
      forceSwift = true;
      continue;
    }
    if (arg === '--skip-build') {
      skipBuild = true;
      continue;
    }
    if (arg === '--with-browser') {
      withBrowser = true;
      continue;
    }
    if (arg === '--all') {
      forceAllTests = true;
      continue;
    }
    if (arg === '--check-diff-format') {
      checkDiffFormat = true;
      continue;
    }
    if (arg === '--dict-only') {
      only.push('dict-gates');
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      return { help: true };
    }
    throw new Error(`未知参数：${arg}（运行 node tools/gate.mjs --help 查看用法）`);
  }

  parseTargetAppVersionArg(scopeArgv);

  return {
    help: false,
    profile,
    only: [...new Set(only)],
    skip: [...new Set(skip)],
    noCache: noCache || profile === 'release',
    failedFirst,
    rerunFailed,
    explain,
    fix,
    sarif,
    json,
    strict,
    online,
    requireExternal,
    noVendor,
    fullVendor,
    forceSwift,
    skipBuild,
    withBrowser,
    forceAllTests,
    checkDiffFormat,
    scopeArgv,
  };
}

function printHelp() {
  process.stdout.write(`GravityBox 统一门禁引擎

用法：
  npm run gate -- [commit|push|pr|release] [options]

档位：
  commit    pre-commit 暂存区毫秒检查（隐私 + Biome + 暂存 JSON）
  push      pre-push 变更感知并行门禁（AST 精准受影响单测 + 增量原生）
  pr        默认完整校验（静态 + 全量非原生单测 + 词典 + 浏览器 + 增量原生）
  release   发版强制无缓存全检（含 Swift -O WMO + strict 一致性 + verified-release 凭证）

常用选项：
  --only <id1,id2>            定向运行指定门禁及其前置依赖
  --skip <id1,id2>            跳过指定门禁（release 档禁用）
  --no-cache                  禁用 .cache/gate 内容寻址缓存
  --failed-first              将上次失败的门禁与测试文件置顶优先跑
  --rerun-failed              仅复跑上次失败的门禁
  --explain                   零执行干跑：输出 DAG 路由与缓存预测
  --fix                       自动修复变更文件格式、收紧棘轮并清理过期缓存
  --sarif                     输出 SARIF 2.1.0 报告至 .cache/gate/reports/<ver>/gate.sarif
  --json                      输出机器可读 JSON 汇总
  --strict                    release 档强制发布一致性零警告
  --online                    启用联网依赖漏洞审计（CI=true 默认开启）
  --require-external          强制外部安全 CLI（actionlint / zizmor / cargo-deny）存在并通过
  --target-app-version <v>    定向校验指定受支持 Antigravity 版本
  --no-vendor / --full-vendor 控制本地 vendor 官方包校验模式
`);
}

export async function runGateCli(argv = process.argv.slice(2), root = ROOT) {
  const options = parseGateArgs(argv);
  if (options.help) {
    printHelp();
    return { ok: true, help: true };
  }

  if (options.fix) {
    await runGateAutoFix(root);
    return { ok: true, fixed: true };
  }

  if (options.profile === 'release') {
    if (options.skip.length > 0) {
      throw new Error('release 档禁止使用 --skip 跳过门禁');
    }
    if (options.skipBuild) {
      throw new Error('release 档禁止使用 --skip-build 跳过构建（防止未编译源码与陈旧 dist 签发发布凭证）');
    }
    if (options.rerunFailed) {
      throw new Error('release 档禁止使用 --rerun-failed 局部复跑签发发布凭证');
    }
  }

  const startedAt = performance.now();
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const version = pkg.version;
  const reportDir = gateReportsDir(root, version);

  const initialDigest = options.profile === 'release' ? await sourceDigest(root) : null;
  const initialWinDigest =
    options.profile === 'release' && process.platform === 'win32' ? await windowsSourceDigest(root) : null;

  const changedFiles = detectLocalChangedFiles(root, { stagedOnly: options.profile === 'commit' });
  const addedFiles = detectAddedManagedFiles(root, { stagedOnly: options.profile === 'commit' });
  const pushCtx = buildPushContext(root, changedFiles, {
    addedFiles,
    checkDiffFormat: options.checkDiffFormat,
  });

  const allGates = buildGateRegistry();
  let requestedIds;
  if (options.rerunFailed) {
    const last = await readLastFailed(root);
    if (last.gateIds.length === 0) {
      process.stdout.write('✅ [gate] 上次运行无失败门禁，无需复跑。\n');
      return { ok: true, results: [] };
    }
    requestedIds = last.gateIds;
  } else if (options.only.length > 0) {
    requestedIds = options.only;
  } else {
    requestedIds = allGates.filter((g) => g.profiles.includes(options.profile)).map((g) => g.id);
  }

  const skipSet = new Set(options.skip);
  requestedIds = requestedIds.filter((id) => !skipSet.has(id));
  const selectedGates = resolveDagSelection(allGates, requestedIds);

  const context = {
    root,
    version,
    reportDir,
    profile: options.profile,
    options,
    changedFiles,
    ...pushCtx,
    validationScope: null,
    shouldVerifyLatestVendor: false,
  };

  const dagResult = await executeGateDag({
    root,
    gates: selectedGates,
    context,
    noCache: options.noCache,
    failedFirst: options.failedFirst,
    explain: options.explain,
    failFast: options.profile === 'commit',
  });

  if (dagResult.explain) {
    if (options.json) {
      process.stdout.write(`${JSON.stringify({ profile: options.profile, plan: dagResult.plan }, null, 2)}\n`);
    } else {
      process.stdout.write(`\n=== GravityBox Gate [${options.profile}] 执行计划预览 ===\n`);
      for (const item of dagResult.plan) {
        const deps = item.dependsOn.length ? ` (deps: ${item.dependsOn.join(',')})` : '';
        process.stdout.write(`  - ${item.id.padEnd(22)} [${item.action.padEnd(9)}] ${item.reason}${deps}\n`);
      }
    }
    return dagResult;
  }

  let releaseMeta = null;
  if (dagResult.ok && options.profile === 'release' && options.only.length === 0) {
    let scope = context.validationScope;
    if (!scope) {
      const { SUPPORTED_BUNDLES } = await import(pathToFileURL(join(root, 'dist', 'bundle.js')).href);
      scope = resolveValidationScope(options.scopeArgv, [...SUPPORTED_BUNDLES.keys()]);
    }
    releaseMeta = await finalizeReleaseStamp({
      root,
      version,
      initialDigest,
      initialWinDigest,
      strict: options.strict,
      scope,
    });
  }

  const totalMs = performance.now() - startedAt;
  const cacheHits = dagResult.results.filter((r) => r.status === 'cached').length;
  const cacheEligible = dagResult.results.filter((r) => r.cacheable && r.status !== 'skipped').length;

  await writeGateTimingsReport(reportDir, {
    profile: options.profile,
    totalMs,
    results: dagResult.results,
  });

  await recordGateHealth(root, {
    profile: options.profile,
    ok: dagResult.ok,
    totalMs,
    cacheHits,
    cacheEligible,
    failedIds: dagResult.results.filter((r) => r.status === 'failed').map((r) => r.id),
  });

  if (options.sarif) {
    await writeSarifReport(join(reportDir, 'gate.sarif'), dagResult.sarifRuns);
  }

  await writeGitHubStepSummary({
    root,
    profile: options.profile,
    version,
    scopeDesc: releaseMeta?.scopeDesc ?? '',
    digest: releaseMeta?.digest ?? '',
    totalMs,
    results: dagResult.results,
    failedGate: dagResult.failedGate,
  });

  if (options.json) {
    process.stdout.write(
      `${JSON.stringify({ ok: dagResult.ok, profile: options.profile, totalMs, results: dagResult.results }, null, 2)}\n`,
    );
  } else {
    process.stdout.write(
      renderTerminalSummary({
        profile: options.profile,
        totalMs,
        results: dagResult.results,
        cacheHits,
        cacheEligible,
      }),
    );
  }

  if (!dagResult.ok) {
    throw new Error(`门禁未通过（失败：${dagResult.failedGate?.id ?? 'unknown'}）`);
  }

  return { ok: true, totalMs, results: dagResult.results, releaseMeta };
}

if (isDirectEntry(import.meta.url)) {
  runGateCli().catch((error) => {
    console.error(`[gate] ${error?.message ?? error}`);
    process.exitCode = 1;
  });
}
