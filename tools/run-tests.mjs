import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

async function writeJsonAtomic(filePath, payload) {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    await rename(tmpPath, filePath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

const root = fileURLToPath(new URL('../', import.meta.url));
const TEST_TIMINGS_REL = join('.cache', 'gate', 'test-timings.json');
const LAST_FAILED_REL = join('.cache', 'gate', 'last-failed.json');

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

export const DARWIN_UNIT_TESTS = Object.freeze([
  'account-lifecycle.test.mjs',
  'accounts-infra-regressions.test.mjs',
  'gate-hardening.test.mjs',
  'i18n-foundation.test.mjs',
  'release-arch.test.mjs',
  'release-consistency.test.mjs',
]);

const DARWIN_UNIT_TEST_SET = new Set(DARWIN_UNIT_TESTS);

export function selectTestFiles(entries, mode = 'all') {
  if (!['all', 'native', 'fast', 'darwin'].includes(mode)) throw new Error(`未知测试范围：${mode}`);
  if (mode === 'darwin') {
    return entries
      .filter((name) => DARWIN_UNIT_TEST_SET.has(name))
      .sort()
      .map((name) => join('test', name));
  }
  return entries
    .filter((name) => name.endsWith('.test.mjs'))
    .filter((name) => mode === 'all' || name.startsWith('native-') === (mode === 'native'))
    .sort()
    .map((name) => join('test', name));
}

async function loadTestTimingMap(projectRoot) {
  const filePath = join(projectRoot, TEST_TIMINGS_REL);
  if (!existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(await readFile(filePath, 'utf8'));
    return parsed?.tests && typeof parsed.tests === 'object' ? parsed.tests : {};
  } catch {
    return {};
  }
}

async function loadLastFailedTests(projectRoot) {
  const filePath = join(projectRoot, LAST_FAILED_REL);
  if (!existsSync(filePath)) return new Set();
  try {
    const parsed = JSON.parse(await readFile(filePath, 'utf8'));
    return new Set(Array.isArray(parsed?.testFiles) ? parsed.testFiles : []);
  } catch {
    return new Set();
  }
}

/**
 * 历史实测耗时 LPT 装箱调度：优先按 `.cache/gate/test-timings.json` 滑动均值降序起跑重型套件，
 * 首次冷启动时回退文件体积启发式；开启 `--failed-first` 时将上次失败用例置顶优先验证。
 */
export async function orderTestFilesForParallelism(projectRoot, files, { failedFirst = false } = {}) {
  if (files.length <= 2) return files;
  const [timings, lastFailed] = await Promise.all([
    loadTestTimingMap(projectRoot),
    failedFirst ? loadLastFailedTests(projectRoot) : Promise.resolve(new Set()),
  ]);

  const weighted = await Promise.all(
    files.map(async (file) => {
      const norm = file.replaceAll('\\', '/');
      const histMs = Number(timings[norm]?.emaMs ?? 0);
      let weight;
      if (histMs > 0) {
        weight = histMs * 1000;
      } else {
        let size = 0;
        try {
          size = (await stat(resolve(projectRoot, file))).size;
        } catch {}
        weight = size;
      }
      const failedBoost = lastFailed.has(norm) ? 1e12 : 0;
      return { file, weight: weight + failedBoost };
    }),
  );
  weighted.sort((a, b) => b.weight - a.weight || a.file.localeCompare(b.file));
  return weighted.map((item) => item.file);
}

export function parseRunTestArgs(args) {
  let failedFirst = false;
  const modeFlags = [];
  const files = [];
  for (const arg of args) {
    if (arg === '--failed-first') {
      failedFirst = true;
      continue;
    }
    if (arg.startsWith('-')) {
      if (!['--native', '--fast', '--darwin'].includes(arg)) {
        throw new Error('用法：node tools/run-tests.mjs [--native | --fast | --darwin | <test-file.mjs> ...] [--failed-first]');
      }
      modeFlags.push(arg);
    } else {
      files.push(arg);
    }
  }
  if (modeFlags.length > 1 || (modeFlags.length > 0 && files.length > 0)) {
    throw new Error('用法：node tools/run-tests.mjs [--native | --fast | --darwin | <test-file.mjs> ...] [--failed-first]');
  }
  if (files.length > 0) {
    return failedFirst ? { mode: 'explicit', files, failedFirst } : { mode: 'explicit', files };
  }
  const mode = modeFlags[0]?.slice(2) ?? 'all';
  return failedFirst ? { mode, files: [], failedFirst } : { mode, files: [] };
}

async function persistTimingsFromTapOutput(projectRoot, outputText, ranFiles) {
  // 解析 Node --test spec/tap 中的顶层测试文件耗时（仅在存在真实仓库 .cache 或目录可写时持久化）
  const durations = new Map();
  const failedFiles = new Set();
  const fileSet = new Set(ranFiles.map((f) => f.replaceAll('\\', '/')));

  const lines = outputText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(ok|not ok)\s+\d+\s+-\s+(.+)$/.exec(lines[i]);
    if (!m || m[1] !== '') continue;
    const status = m[2];
    const rawName = m[3].trim();
    const norm = relative(projectRoot, resolve(projectRoot, rawName)).replaceAll('\\', '/');
    if (!fileSet.has(norm)) continue;
    if (status === 'not ok') failedFiles.add(norm);
    for (let j = i + 1; j < Math.min(lines.length, i + 8); j++) {
      const dm = /^\s*duration_ms:\s*([0-9.]+)/.exec(lines[j]);
      if (dm) {
        durations.set(norm, Number(dm[1]));
        break;
      }
      if (/^\s*\.\.\./.test(lines[j])) break;
    }
  }

  if (durations.size === 0 && failedFiles.size === 0) return;

  try {
    const timingsPath = join(projectRoot, TEST_TIMINGS_REL);
    const existing = await loadTestTimingMap(projectRoot);
    const next = { ...existing };
    for (const [file, ms] of durations.entries()) {
      const prev = Number(existing[file]?.emaMs ?? 0);
      const emaMs = prev > 0 ? Math.round(prev * 0.7 + ms * 0.3) : Math.round(ms);
      next[file] = {
        emaMs,
        prevEmaMs: prev || emaMs,
        lastMs: Math.round(ms),
        updatedAt: new Date().toISOString(),
      };
    }
    await writeJsonAtomic(timingsPath, { schemaVersion: 1, tests: next });

    const failedPath = join(projectRoot, LAST_FAILED_REL);
    let existingFailed = { gateIds: [], testFiles: [] };
    if (existsSync(failedPath)) {
      try {
        existingFailed = JSON.parse(await readFile(failedPath, 'utf8'));
      } catch {}
    }
    const prevTestFiles = Array.isArray(existingFailed.testFiles) ? existingFailed.testFiles : [];
    const mergedFailed = new Set(prevTestFiles.filter((f) => typeof f === 'string' && !fileSet.has(f)));
    for (const f of failedFiles) mergedFailed.add(f);
    await writeJsonAtomic(failedPath, {
      at: new Date().toISOString(),
      gateIds: Array.isArray(existingFailed.gateIds) ? existingFailed.gateIds : [],
      testFiles: [...mergedFailed].sort(),
    });
  } catch {
    // 非主仓库沙盒或只读目录时静默忽略
  }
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

  if (process.platform !== 'darwin') {
    if (parsed.mode === 'native') {
      process.stdout.write(`[run-tests] ${process.platform} 环境无 macOS Swift 工具链，跳过 macOS native-*.test.mjs\n`);
      return;
    }
    if (parsed.mode === 'darwin') {
      process.stdout.write(`[run-tests] ${process.platform} 环境跳过 macOS 专属单元测试（--darwin）\n`);
      return;
    }
    if (parsed.mode === 'all') {
      const macNative = selected.filter((file) => basename(file).startsWith('native-'));
      if (macNative.length > 0) {
        process.stdout.write(
          `[run-tests] ${process.platform} 环境自动跳过 ${macNative.length} 个 macOS Swift 原生测试（native-*.test.mjs）\n`,
        );
        selected = selected.filter((file) => !basename(file).startsWith('native-'));
      }
      if (selected.length === 0) throw new Error(`未找到匹配的测试文件（mode=${parsed.mode}）`);
    }
  }

  const ordered =
    parsed.mode === 'explicit'
      ? selected
      : await orderTestFilesForParallelism(root, selected, { failedFirst: Boolean(parsed.failedFirst) });

  const envConcurrency = Number(process.env.GRAVITYBOX_TEST_CONCURRENCY);
  const defaultConcurrency = Math.max(2, Math.min(8, availableParallelism?.() ?? 4));
  const concurrency = Number.isInteger(envConcurrency) && envConcurrency > 0 ? envConcurrency : defaultConcurrency;
  const nodeArgs = ['--test', '--test-reporter=tap'];
  if (ordered.length > 1) {
    nodeArgs.push(`--test-concurrency=${Math.min(concurrency, ordered.length)}`);
  }
  nodeArgs.push(...ordered);

  const child = spawn(process.execPath, nodeArgs, {
    cwd: root,
    stdio: ['inherit', 'pipe', 'inherit'],
    env: buildSanitizedTestEnv(process.env),
  });

  const chunks = [];
  child.stdout.on('data', (chunk) => {
    process.stdout.write(chunk);
    chunks.push(chunk);
  });

  const exitCode = await new Promise((resolveExit, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (signal) reject(new Error(`测试被 ${signal} 中断`));
      else resolveExit(code ?? 1);
    });
  });

  const stdoutText = Buffer.concat(chunks).toString('utf8');
  await persistTimingsFromTapOutput(root, stdoutText, ordered);
  process.exitCode = exitCode;
}

const entryPath = process.argv[1] ? await realpath(process.argv[1]).catch(() => null) : null;
const selfPath = await realpath(fileURLToPath(import.meta.url)).catch(() => fileURLToPath(import.meta.url));
const isMain = Boolean(
  entryPath &&
    (process.platform === 'win32'
      ? entryPath.toLowerCase() === selfPath.toLowerCase()
      : import.meta.url === pathToFileURL(entryPath).href),
);
if (isMain) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
