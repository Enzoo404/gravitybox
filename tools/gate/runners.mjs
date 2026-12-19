import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { resolveValidationScope, VALIDATION_SCOPE_TARGETED } from '../release-scope.mjs';

const runExec = promisify(execFile);

const JSON_CHECK_RE =
  /^(?:dict\/.*\.json|assets\/i18n\/.*\.json|package\.json|biome\.json|tsconfig(?:\.runtime)?\.json|tools\/(?:arch-ratchet|coverage-ratchet)\.json|tools\/gate\/tool-versions\.json|\.github\/security-allowlist\.json)$/;

export function npmCommand(args) {
  const npmExecPath = process.env.npm_execpath;
  if (npmExecPath && existsSync(npmExecPath)) {
    return { binary: process.execPath, args: [npmExecPath, ...args] };
  }
  if (process.platform === 'win32') {
    return { binary: 'cmd.exe', args: ['/d', '/s', '/c', 'npm', ...args] };
  }
  return { binary: 'npm', args };
}

export function biomeBinary(root) {
  if (process.platform === 'win32') {
    const nativeExe = join(root, 'node_modules', '@biomejs', `cli-win32-${process.arch}`, 'biome.exe');
    if (existsSync(nativeExe)) return nativeExe;
    const jsEntry = join(root, 'node_modules', '@biomejs', 'biome', 'bin', 'biome');
    if (existsSync(jsEntry)) return jsEntry;
  }
  return join(root, 'node_modules', '.bin', 'biome');
}

export function biomeCommand(root, args) {
  const jsEntry = join(root, 'node_modules', '@biomejs', 'biome', 'bin', 'biome');
  if (process.platform === 'win32') {
    const nativeExe = join(root, 'node_modules', '@biomejs', `cli-win32-${process.arch}`, 'biome.exe');
    if (existsSync(nativeExe)) return { binary: nativeExe, args };
    if (existsSync(jsEntry)) return { binary: process.execPath, args: [jsEntry, ...args] };
  }
  const bin = join(root, 'node_modules', '.bin', 'biome');
  if (existsSync(bin)) return { binary: bin, args };
  return { binary: process.execPath, args: [jsEntry, ...args] };
}

export async function runProcessStep(root, reportDir, logName, binary, args, { env, cwd } = {}) {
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

export async function verifyMarkdownMediaLinks(root) {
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

export async function verifyChangedJsonFiles(root, files) {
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

export async function runDictGates(ctx) {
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
  const vendorVersions = vendorTasks.map((t) => t.targetVersion);
  const snapshotOnlyVersions = noVendorTasks.map((t) => t.targetVersion);
  const summaryLines = [
    `[dict-gate] 支持范围=${scope.targetAppVersions.length} 个版本`,
    `官方字节核验(${vendorVersions.length}): ${vendorVersions.join(', ') || '无'}`,
    `快照核验/缺源(${snapshotOnlyVersions.length}): ${snapshotOnlyVersions.join(', ') || '无'}`,
  ];
  process.stdout.write(`${summaryLines.join(' | ')}\n`);
  return {
    note: `${scope.targetAppVersions.length} 个版本（字节核验=${vendorVersions.length}, 快照核验=${snapshotOnlyVersions.length}）`,
  };
}

export function probeCliVersionTag(cmd, args = ['--version']) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5000,
    windowsHide: true,
  });
  if (res.error || res.status !== 0) return 'missing';
  return `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim().split(/\r?\n/)[0] || 'present';
}

export function listRepoPrivacyFiles(root) {
  if (!root || !existsSync(join(root, '.git'))) return null;
  try {
    const tracked = execFileSync('git', ['ls-files', '-z'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    })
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
