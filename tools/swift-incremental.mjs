import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, rm, stat, unlink } from 'node:fs/promises';
import { cpus } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { writeJsonAtomic } from './lib/common.mjs';
import { collectNativeSwiftSources, NATIVE_FRAMEWORKS } from './native-build.mjs';
import { nativeTargetTriple } from './native-target.mjs';

export { NATIVE_FRAMEWORKS };

const run = promisify(execFile);

const CORE_MODULE_NAME = 'GravityBoxCore';

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function readLockOwner(lockPath) {
  try {
    const raw = (await readFile(lockPath, 'utf8')).trim();
    if (!raw) return null;
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw);
      return {
        pid: Number(parsed?.pid),
        nonce: typeof parsed?.nonce === 'string' ? parsed.nonce : '',
      };
    }
    const legacyPid = Number(raw);
    return Number.isInteger(legacyPid) ? { pid: legacyPid, nonce: '' } : null;
  } catch {
    return null;
  }
}

async function withDirLock(lockPath, fn) {
  await mkdir(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + 240_000;
  const nonce = randomBytes(8).toString('hex');
  const payload = JSON.stringify({ pid: process.pid, nonce, at: Date.now() });
  let handle = null;
  while (Date.now() < deadline) {
    try {
      handle = await open(lockPath, 'wx');
      await handle.writeFile(payload, 'utf8');
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const [st, owner] = await Promise.all([stat(lockPath), readLockOwner(lockPath)]);
        const ageMs = Date.now() - st.mtimeMs;
        const ownerDead = owner && Number.isInteger(owner.pid) && owner.pid > 0 && !isPidAlive(owner.pid);
        const staleUnknown = !owner && ageMs > 180_000;
        if ((ownerDead && ageMs > 1_000) || staleUnknown) {
          const latestOwner = await readLockOwner(lockPath);
          const sameStale =
            (!owner && !latestOwner) ||
            (owner && latestOwner && owner.pid === latestOwner.pid && owner.nonce === latestOwner.nonce);
          if (sameStale) {
            await unlink(lockPath).catch(() => {});
            continue;
          }
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  if (!handle) {
    throw new Error(`等待 Swift 增量构建锁超时：${lockPath}`);
  }
  try {
    return await fn();
  } finally {
    await handle.close().catch(() => {});
    const current = await readLockOwner(lockPath);
    if (!current || (current.pid === process.pid && current.nonce === nonce)) {
      await unlink(lockPath).catch(() => {});
    }
  }
}

async function computeCoreSourcesDigest(root, coreSources, { uiTest, optimize }) {
  const hash = createHash('sha256');
  hash.update(`core-module:v1:${CORE_MODULE_NAME}\n`);
  hash.update(`target:${nativeTargetTriple()}\n`);
  hash.update(`uiTest:${uiTest ? '1' : '0'}:opt:${optimize ? '1' : '0'}\n`);
  try {
    const { stdout } = await run('/usr/bin/swiftc', ['--version'], { cwd: root });
    hash.update(`swiftc:${stdout.trim()}\n`);
  } catch {
    hash.update('swiftc:unknown\n');
  }
  for (const relTool of ['tools/native-build.mjs', 'tools/native-target.mjs', 'tools/swift-incremental.mjs']) {
    if (existsSync(join(root, relTool))) {
      hash.update(`${relTool}\0`).update(await readFile(join(root, relTool)));
    }
  }
  for (const item of coreSources) {
    hash.update(`native/${item.rel}\0`).update(await readFile(item.abs));
  }
  return hash.digest('hex');
}

function safeStem(relPath) {
  return relPath.replace(/\.swift$/, '').replace(/[^A-Za-z0-9_.-]/g, '__');
}

/**
 * 使用 `swiftc -incremental -output-file-map` 增量编译共享 `GravityBoxCore` 模块
 * （产出 `GravityBoxCore.swiftmodule` + `libGravityBoxCore.a`），供所有原生测试、UI 夹具与类型检查复用，
 * 将多处重复全量裸编 135 个文件收敛为单次文件级增量编译。
 */
export async function ensureSwiftCoreModule(root, { uiTest = true, optimize = false, force = false } = {}) {
  const cacheTag = `swift-core-${uiTest ? 'test' : 'prod'}-${optimize ? 'O' : 'Onone'}-${process.arch}`;
  const buildDir = join(root, '.cache', cacheTag);
  const lockPath = join(root, '.cache', `${cacheTag}.lock`);

  return withDirLock(lockPath, async () => {
    const allSources = await collectNativeSwiftSources(root);
    const coreSources = allSources.filter((item) => !item.rel.startsWith('AppEntry/'));
    const digest = await computeCoreSourcesDigest(root, coreSources, { uiTest, optimize });
    const metaPath = join(buildDir, 'meta.json');
    const modulePath = join(buildDir, `${CORE_MODULE_NAME}.swiftmodule`);
    const archivePath = join(buildDir, `lib${CORE_MODULE_NAME}.a`);

    if (!force && existsSync(metaPath) && existsSync(modulePath) && existsSync(archivePath)) {
      try {
        const meta = JSON.parse(await readFile(metaPath, 'utf8'));
        if (meta?.digest === digest) {
          return {
            cacheHit: true,
            buildDir,
            moduleName: CORE_MODULE_NAME,
            moduleDir: buildDir,
            modulePath,
            archivePath,
            digest,
            compileMs: 0,
          };
        }
      } catch {}
    }

    const objDir = join(buildDir, 'obj');
    await mkdir(objDir, { recursive: true });

    const outputFileMap = {
      '': {
        'swift-dependencies': join(buildDir, 'master.swiftdeps'),
      },
    };
    const objectFiles = [];
    for (const item of coreSources) {
      const stem = safeStem(item.rel);
      const objPath = join(objDir, `${stem}.o`);
      const depsPath = join(objDir, `${stem}.swiftdeps`);
      const dPath = join(objDir, `${stem}.d`);
      const partialModPath = join(objDir, `${stem}.partial.swiftmodule`);
      outputFileMap[item.abs] = {
        object: objPath,
        dependencies: dPath,
        'swift-dependencies': depsPath,
        swiftmodule: partialModPath,
      };
      objectFiles.push(objPath);
    }

    const mapPath = join(buildDir, 'output-file-map.json');
    await writeJsonAtomic(mapPath, outputFileMap);

    const threads = String(Math.max(2, Math.min(16, cpus().length || 4)));
    const args = [
      '-incremental',
      '-enable-testing',
      '-parse-as-library',
      '-warnings-as-errors',
      '-module-name',
      CORE_MODULE_NAME,
      optimize ? '-O' : '-Onone',
      '-j',
      threads,
      ...(uiTest ? ['-D', 'NATIVE_UI_TEST'] : []),
      '-target',
      nativeTargetTriple(),
      '-output-file-map',
      mapPath,
      '-emit-object',
      '-emit-module',
      '-emit-module-path',
      modulePath,
      ...coreSources.map((item) => item.abs),
    ];

    const started = performance.now();
    await run('/usr/bin/swiftc', args, { cwd: root, maxBuffer: 16e6 });

    await rm(archivePath, { force: true });
    await run('/usr/bin/ar', ['rcs', archivePath, ...objectFiles], { cwd: root, maxBuffer: 8e6 });
    const compileMs = performance.now() - started;

    await writeJsonAtomic(metaPath, {
      digest,
      target: nativeTargetTriple(),
      fileCount: coreSources.length,
      at: new Date().toISOString(),
    });

    return {
      cacheHit: false,
      buildDir,
      moduleName: CORE_MODULE_NAME,
      moduleDir: buildDir,
      modulePath,
      archivePath,
      digest,
      compileMs,
    };
  });
}

/**
 * 复用已增量编译的 `GravityBoxCore` 模块，仅编译并链接指定的 Swift 测试入口文件（秒级完成）。
 */
export async function compileAgainstSwiftCore(
  root,
  { sources, output, uiTest = true, optimize = false, typecheck = false, extraFrameworks = [], timeout = 180_000 },
) {
  const core = await ensureSwiftCoreModule(root, { uiTest, optimize });
  const frameworks = [...new Set([...NATIVE_FRAMEWORKS, ...extraFrameworks])];
  const args = [
    ...(typecheck ? ['-typecheck'] : [optimize ? '-O' : '-Onone']),
    '-warnings-as-errors',
    '-parse-as-library',
    ...(uiTest ? ['-D', 'NATIVE_UI_TEST'] : []),
    '-target',
    nativeTargetTriple(),
    '-I',
    core.moduleDir,
    ...sources,
    ...(typecheck ? [] : [core.archivePath, ...frameworks.flatMap((name) => ['-framework', name]), '-o', output]),
  ];

  const started = performance.now();
  await run('/usr/bin/swiftc', args, { cwd: root, timeout, maxBuffer: 16e6 });
  return {
    coreCacheHit: core.cacheHit,
    coreCompileMs: core.compileMs,
    driverCompileMs: performance.now() - started,
    moduleName: core.moduleName,
  };
}
