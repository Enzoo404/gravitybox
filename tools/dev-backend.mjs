import { spawn } from 'node:child_process';
import { statSync, watch } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cleanDist } from './clean-dist.mjs';
import { copyRuntime } from './copy-runtime.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const tscBin = join(root, 'node_modules', 'typescript', 'bin', 'tsc');

function runOnce(args) {
  return new Promise((resolveDone, reject) => {
    const child = spawn(process.execPath, args, { cwd: root, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) resolveDone();
      else reject(new Error(`Command exited with code ${code ?? 1}: ${args.join(' ')}`));
    });
  });
}

function watchRuntimeSources() {
  const watchers = [];
  let timer = null;
  const sharedRuntimeDistFiles = ['metric-format.js'];
  const sharedRuntimeSrcFiles = new Set(['metric-format.ts']);
  const readSharedDistSig = () =>
    sharedRuntimeDistFiles
      .map((name) => {
        try {
          const st = statSync(join(root, 'dist', name));
          return `${name}:${st.mtimeMs}:${st.size}`;
        } catch {
          return `${name}:missing`;
        }
      })
      .join('|');
  let lastSharedDistSig = readSharedDistSig();

  const trigger = (delayMs = 200) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(async () => {
      timer = null;
      try {
        lastSharedDistSig = readSharedDistSig();
        await copyRuntime();
        process.stdout.write('[dev:backend] runtime/i18n/metric-format 已同步重建 dist/hud-runtime.js\n');
      } catch (error) {
        process.stderr.write(`[dev:backend] 重建 dist/hud-runtime.js 失败: ${error?.message ?? error}\n`);
      }
    }, delayMs);
  };
  for (const dir of [join(root, 'runtime'), join(root, 'assets', 'i18n')]) {
    try {
      watchers.push(watch(dir, () => trigger(200)));
    } catch {
      // ignore unavailable watcher
    }
  }
  // 监听 src/metric-format.ts 编译产物，修改共享逻辑时同步刷新内联的 dist/hud-runtime.js（避免因写入 dist/hud-runtime.js 触发死循环）
  try {
    watchers.push(
      watch(join(root, 'dist'), (_event, filename) => {
        if (filename && !sharedRuntimeDistFiles.includes(filename)) return;
        const nextSig = readSharedDistSig();
        if (!nextSig.includes(':missing') && nextSig !== lastSharedDistSig) {
          lastSharedDistSig = nextSig;
          trigger(150);
        }
      }),
    );
  } catch {
    // ignore unavailable watcher
  }
  try {
    watchers.push(
      watch(join(root, 'src'), (_event, filename) => {
        if (filename && !sharedRuntimeSrcFiles.has(filename)) return;
        trigger(400);
      }),
    );
  } catch {
    // ignore unavailable watcher
  }
  return () => {
    if (timer) clearTimeout(timer);
    for (const w of watchers) {
      try {
        w.close();
      } catch {}
    }
  };
}

async function main() {
  const passthroughArgs = process.argv.slice(2);
  process.stdout.write('[dev:backend] 执行首次编译...\n');
  await cleanDist();
  await runOnce([tscBin]);
  await copyRuntime();

  const stopRuntimeWatch = watchRuntimeSources();
  const tscWatch = spawn(process.execPath, [tscBin, '--watch', '--preserveWatchOutput'], {
    cwd: root,
    stdio: 'inherit',
  });
  const backendWatch = spawn(
    process.execPath,
    ['--watch', '--watch-preserve-output', join(root, 'dist', 'main.js'), ...passthroughArgs],
    {
      cwd: root,
      stdio: 'inherit',
    },
  );

  process.stdout.write(
    '[dev:backend] 热重载已启动：修改 src/*.ts 自动编译并重启 dist/main.js；修改 runtime/、assets/i18n/ 或 src/metric-format.ts 自动刷新 dist/hud-runtime.js\n',
  );

  let shuttingDown = false;
  const shutdown = (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopRuntimeWatch();
    for (const child of [backendWatch, tscWatch]) {
      try {
        child.kill('SIGTERM');
      } catch {}
    }
    setTimeout(() => process.exit(exitCode), 150).unref();
  };

  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));

  tscWatch.once('exit', (code) => {
    if (!shuttingDown) {
      process.stderr.write(`[dev:backend] tsc --watch 退出 (code=${code ?? 'null'})\n`);
      shutdown(code ?? 1);
    }
  });
  backendWatch.once('exit', (code) => {
    if (!shuttingDown) {
      process.stderr.write(`[dev:backend] node --watch 退出 (code=${code ?? 'null'})\n`);
      shutdown(code ?? 1);
    }
  });
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  if (process.platform === 'win32') {
    return resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase();
  }
  return import.meta.url === pathToFileURL(process.argv[1]).href;
}

if (isDirectEntry()) {
  main().catch((error) => {
    process.stderr.write(`[dev:backend] 启动失败: ${error?.message ?? error}\n`);
    process.exitCode = 1;
  });
}
