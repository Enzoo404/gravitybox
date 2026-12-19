import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanDist } from './clean-dist.mjs';
import { copyRuntime } from './copy-runtime.mjs';
import { isDirectEntry } from './lib/common.mjs';
import { watchRuntimeSources } from './lib/runtime-watch.mjs';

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

async function main() {
  const passthroughArgs = process.argv.slice(2);
  process.stdout.write('[dev:backend] 执行首次编译...\n');
  await cleanDist();
  await runOnce([tscBin]);
  await copyRuntime();

  const stopRuntimeWatch = watchRuntimeSources({
    root,
    copyRuntime,
    onRebuild: () => process.stdout.write('[dev:backend] runtime/i18n/metric-format 已同步重建 dist/engine.js\n'),
    onError: (error) => process.stderr.write(`[dev:backend] 重建 dist/engine.js 失败: ${error?.message ?? error}\n`),
  });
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

  process.stdout.write('[dev:backend] 热重载已启动：修改 src/*.ts 自动编译并重启 dist/main.js；修改 runtime/、assets/i18n/ 或 src/metric-format.ts 自动刷新 dist/engine.js\n');

  let shuttingDown = false;
  const shutdown = (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    stopRuntimeWatch();
    for (const child of [backendWatch, tscWatch]) {
      try { child.kill('SIGTERM'); } catch {}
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

if (isDirectEntry(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`[dev:backend] 启动失败: ${error?.message ?? error}\n`);
    process.exitCode = 1;
  });
}
