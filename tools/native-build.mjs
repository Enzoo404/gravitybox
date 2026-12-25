import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { nativeTargetTriple } from './native-target.mjs';

const run = promisify(execFile);

export const NATIVE_FRAMEWORKS = [
  'Cocoa',
  'ServiceManagement',
  'Security',
  'ApplicationServices',
  'CFNetwork',
  'WebKit',
  'CryptoKit',
];

/** 递归收集 `native/` 下全部 `.swift` 源文件（按相对 POSIX 路径确定性排序）。 */
export async function collectNativeSwiftSources(root) {
  const nativeRoot = join(root, 'native');
  const results = [];
  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.swift')) {
        const rel = relative(nativeRoot, fullPath).split('\\').join('/');
        results.push({ abs: fullPath, rel });
      }
    }
  }
  await walk(nativeRoot);
  results.sort((a, b) => a.rel.localeCompare(b.rel));
  return results;
}

/** 收集 `test/native-ui/` 下的全部 Swift UI 夹具源文件（按相对 POSIX 路径确定性排序）。 */
export async function collectNativeUiTestSources(root) {
  const uiDir = join(root, 'test', 'native-ui');
  if (existsSync(uiDir)) {
    const entries = await readdir(uiDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.swift'))
      .map((entry) => ({
        abs: join(uiDir, entry.name),
        rel: `test/native-ui/${entry.name}`,
      }))
      .sort((a, b) => a.rel.localeCompare(b.rel));
  }
  return [{ abs: join(root, 'test/native-ui.swift'), rel: 'test/native-ui.swift' }];
}

/** Release builds use -O -whole-module-optimization; UI harness defaults to -Onone for fast iteration. */
export async function nativeBuildArgs(root, output, { uiTest = false, typecheck = false, optimize = !uiTest } = {}) {
  const sources = (await collectNativeSwiftSources(root)).map((item) => item.abs);
  const uiSources = uiTest ? (await collectNativeUiTestSources(root)).map((item) => item.abs) : [];
  const threads = String(Math.max(2, Math.min(16, cpus().length || 4)));
  const modeFlags = typecheck
    ? ['-typecheck']
    : optimize
      ? ['-O', '-whole-module-optimization', '-num-threads', threads]
      : ['-Onone', '-num-threads', threads];
  return [
    ...modeFlags,
    '-warnings-as-errors',
    ...(uiTest ? ['-D', 'NATIVE_UI_TEST'] : []),
    '-parse-as-library',
    '-target',
    nativeTargetTriple(),
    ...NATIVE_FRAMEWORKS.flatMap((name) => ['-framework', name]),
    ...sources,
    ...uiSources,
    ...(typecheck || !output ? [] : ['-o', output]),
  ];
}

async function hashCommonSwiftInputs(hash, root) {
  // 编译目标必须进入指纹，避免跨架构或部署目标复用缓存。
  hash.update(`target:${nativeTargetTriple()}\n`);
  try {
    const { stdout } = await run('/usr/bin/swiftc', ['--version'], { cwd: root });
    hash.update(`swiftc:${stdout.trim()}\n`);
  } catch {
    hash.update('swiftc:unknown\n');
  }
  for (const relTool of ['tools/native-build.mjs', 'tools/native-target.mjs', 'tools/swift-incremental.mjs']) {
    const toolContent = await readFile(join(root, relTool));
    hash.update(`${relTool}\0`).update(toolContent);
  }
  const sources = await collectNativeSwiftSources(root);
  for (const item of sources) {
    hash.update(`native/${item.rel}\0`).update(await readFile(item.abs));
  }
}

/** 计算 Swift 原生发布构建的全部输入指纹，用于跳过未变更时的重复全量重编。 */
export async function computeSwiftInputsDigest(root) {
  const hash = createHash('sha256');
  await hashCommonSwiftInputs(hash, root);
  return hash.digest('hex');
}

/** 计算原生 UI 夹具（含 test/native-ui/*.swift）的编译输入指纹，支持区分 uiTest-Onone / uiTest-O。 */
export async function computeUiTestSwiftInputsDigest(root, { optimize = false } = {}) {
  const hash = createHash('sha256');
  hash.update(`mode:${optimize ? 'uiTest-O' : 'uiTest-Onone'}\n`);
  await hashCommonSwiftInputs(hash, root);
  for (const item of await collectNativeUiTestSources(root)) {
    hash.update(`${item.rel}\0`).update(await readFile(item.abs));
  }
  return hash.digest('hex');
}

async function runCli() {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const uiTest = process.argv.includes('--ui-test');
  const typecheck = process.argv.includes('--typecheck');
  const force = process.argv.includes('--force') || process.env.GRAVITYBOX_FORCE_SWIFT === '1';
  if (!typecheck) {
    console.error('用法: node tools/native-build.mjs --typecheck [--ui-test] [--force]');
    process.exit(1);
  }
  const started = performance.now();
  const cacheDir = join(root, '.cache');
  const cacheFile = join(cacheDir, uiTest ? 'swift-typecheck-uitest.meta.json' : 'swift-typecheck.meta.json');
  const digest = uiTest
    ? await computeUiTestSwiftInputsDigest(root, { optimize: false })
    : await computeSwiftInputsDigest(root);
  if (!force && existsSync(cacheFile)) {
    try {
      const meta = JSON.parse(await readFile(cacheFile, 'utf8'));
      if (meta?.digest === digest) {
        console.log(
          `Swift 类型检查通过（源码未变更，复用缓存，${((performance.now() - started) / 1000).toFixed(2)} 秒）`,
        );
        return;
      }
    } catch {}
  }
  const { compileAgainstSwiftCore } = await import('./swift-incremental.mjs');
  if (uiTest) {
    const uiSources = (await collectNativeUiTestSources(root)).map((item) => item.abs);
    await compileAgainstSwiftCore(root, {
      sources: uiSources,
      uiTest: true,
      optimize: false,
      typecheck: true,
    });
  } else {
    const appEntrySources = (await collectNativeSwiftSources(root))
      .filter((item) => item.rel.startsWith('AppEntry/'))
      .map((item) => item.abs);
    await compileAgainstSwiftCore(root, {
      sources: appEntrySources,
      uiTest: false,
      optimize: false,
      typecheck: true,
    });
  }
  await mkdir(cacheDir, { recursive: true });
  await writeFile(cacheFile, JSON.stringify({ digest, uiTest, at: new Date().toISOString() }, null, 2) + '\n', 'utf8');
  console.log(`Swift 类型检查通过（${((performance.now() - started) / 1000).toFixed(2)} 秒）`);
}

const entryPath = process.argv[1];
if (entryPath && import.meta.url === pathToFileURL(entryPath).href) {
  runCli().catch((err) => {
    console.error(err?.stderr || err?.message || err);
    process.exitCode = 1;
  });
}
