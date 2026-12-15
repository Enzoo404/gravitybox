import { readdir, realpath, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const LOCAL_GIT_ENV_VARS = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_CONFIG',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GIT_DIR',
  'GIT_GRAFT_FILE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_OBJECT_DIRECTORY',
  'GIT_PREFIX',
  'GIT_REPLACE_REF_BASE',
  'GIT_SHALLOW_FILE',
  'GIT_WORK_TREE',
];

export function buildSanitizedTestEnv(baseEnv = process.env) {
  const env = { ...baseEnv, GRAVITYBOX_TEST_ISOLATION: '1' };
  for (const key of LOCAL_GIT_ENV_VARS) {
    delete env[key];
  }
  return env;
}

export function selectTestFiles(entries, mode = 'all') {
  if (!['all', 'native', 'fast'].includes(mode)) throw new Error(`未知测试范围：${mode}`);
  return entries.filter(name => name.endsWith('.test.mjs'))
    .filter(name => mode === 'all' || name.startsWith('native-') === (mode === 'native'))
    .sort().map(name => join('test', name));
}

/** 按文件体积降序调度（LPT 装箱），让重型集成测试先占 worker，减少并行尾部空转。 */
export async function orderTestFilesForParallelism(projectRoot, files) {
  if (files.length <= 2) return files;
  const weighted = await Promise.all(
    files.map(async (file) => {
      let size = 0;
      try {
        size = (await stat(resolve(projectRoot, file))).size;
      } catch {}
      // 含浏览器/原生编译的高耗时套件给与额外权重，优先起跑
      const boost = /(?:poster-layout|ssh-usage|usage-ledger|v131-audit|windows-platform|native-core|privacy-gate)/.test(file)
        ? 500_000
        : 0;
      return { file, weight: size + boost };
    }),
  );
  weighted.sort((a, b) => b.weight - a.weight || a.file.localeCompare(b.file));
  return weighted.map((item) => item.file);
}

export function parseRunTestArgs(args) {
  const flags = args.filter(arg => arg.startsWith('-'));
  const files = args.filter(arg => !arg.startsWith('-'));
  if (flags.some(arg => !['--native', '--fast'].includes(arg))) {
    throw new Error('用法：node tools/run-tests.mjs [--native | --fast | <test-file.mjs> ...]');
  }
  if (flags.length > 1 || (flags.length > 0 && files.length > 0)) {
    throw new Error('用法：node tools/run-tests.mjs [--native | --fast | <test-file.mjs> ...]');
  }
  if (files.length > 0) {
    return { mode: 'explicit', files };
  }
  return { mode: flags[0]?.slice(2) ?? 'all', files: [] };
}

async function main() {
  const parsed = parseRunTestArgs(process.argv.slice(2));
  let selected;
  if (parsed.mode === 'explicit') {
    selected = parsed.files.map((f) => {
      const abs = resolve(root, f);
      if (!f.endsWith('.mjs') || !existsSync(abs)) {
        throw new Error(`未找到测试文件：${f}`);
      }
      return f;
    });
  } else {
    selected = selectTestFiles(await readdir(join(root, 'test')), parsed.mode);
    if (selected.length === 0) throw new Error(`未找到匹配的测试文件（mode=${parsed.mode}）`);
  }

  if (process.platform === 'win32') {
    if (parsed.mode === 'native') {
      process.stdout.write('[run-tests] Windows 环境无 macOS Swift 工具链，跳过 macOS native-*.test.mjs\n');
      return;
    }
    if (parsed.mode === 'all') {
      const macNative = selected.filter(file => basename(file).startsWith('native-'));
      if (macNative.length > 0) {
        process.stdout.write(`[run-tests] Windows 环境自动跳过 ${macNative.length} 个 macOS Swift 原生测试（native-*.test.mjs）\n`);
        selected = selected.filter(file => !basename(file).startsWith('native-'));
      }
      if (selected.length === 0) throw new Error(`未找到匹配的测试文件（mode=${parsed.mode}）`);
    }
  }

  const ordered = parsed.mode === 'explicit'
    ? selected
    : await orderTestFilesForParallelism(root, selected);

  const envConcurrency = Number(process.env.GRAVITYBOX_TEST_CONCURRENCY);
  const defaultConcurrency = Math.max(4, Math.min(16, (availableParallelism?.() ?? 4) + 4));
  const concurrency = Number.isInteger(envConcurrency) && envConcurrency > 0 ? envConcurrency : defaultConcurrency;
  const nodeArgs = ['--test'];
  if (ordered.length > 1) {
    nodeArgs.push(`--test-concurrency=${Math.min(concurrency, ordered.length)}`);
  }
  nodeArgs.push(...ordered);

  const child = spawn(process.execPath, nodeArgs, {
    cwd: root,
    stdio: 'inherit',
    env: buildSanitizedTestEnv(process.env),
  });
  process.exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (signal) reject(new Error(`测试被 ${signal} 中断`));
      else resolve(code ?? 1);
    });
  });
}

const entryPath = process.argv[1] ? await realpath(process.argv[1]).catch(() => null) : null;
const selfPath = await realpath(fileURLToPath(import.meta.url)).catch(() => fileURLToPath(import.meta.url));
const isMain = Boolean(
  entryPath && (
    process.platform === 'win32'
      ? entryPath.toLowerCase() === selfPath.toLowerCase()
      : import.meta.url === pathToFileURL(entryPath).href
  )
);
if (isMain) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
