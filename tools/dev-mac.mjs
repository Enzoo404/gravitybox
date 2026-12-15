import { spawn } from 'node:child_process';
import { existsSync, watch } from 'node:fs';
import { chmod, lstat, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanDist } from './clean-dist.mjs';
import { copyRuntime } from './copy-runtime.mjs';
import { isDirectEntry } from './lib/common.mjs';
import { collectNativeSwiftSources } from './native-build.mjs';
import { computeMacBuildNumber, escapeXml, validateLocalizations } from './package-mac.mjs';
import { compileAgainstSwiftCore } from './swift-incremental.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const tscBin = join(root, 'node_modules', 'typescript', 'bin', 'tsc');

export function parseDevMacArgs(argv) {
  const args = new Set();
  let stateDir = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--live' || arg === '--watch' || arg === '--build-only' || arg === '--skip-backend') {
      args.add(arg);
    } else if (arg === '--state-dir') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw new Error('--state-dir 需要提供有效目录路径');
      stateDir = resolve(val);
    } else if (arg === '--help' || arg === '-h') {
      args.add('--help');
    } else {
      throw new Error(`未知参数：${arg}（用法：npm run dev:mac -- [--live] [--watch] [--build-only] [--state-dir <dir>]）`);
    }
  }
  return {
    live: args.has('--live'),
    watch: args.has('--watch'),
    buildOnly: args.has('--build-only'),
    skipBackend: args.has('--skip-backend'),
    help: args.has('--help'),
    stateDir,
  };
}

function runCommand(command, args, cwd = root) {
  return new Promise((resolveDone, rejectDone) => {
    const child = spawn(command, args, { cwd, stdio: 'inherit' });
    child.once('error', rejectDone);
    child.once('exit', (code) => {
      if (code === 0) resolveDone();
      else rejectDone(new Error(`命令失败 (exit ${code ?? 1}): ${command} ${args.join(' ')}`));
    });
  });
}

async function ensureSymlink(target, linkPath) {
  try {
    await lstat(linkPath);
    await rm(linkPath, { recursive: true, force: true });
  } catch {}
  await symlink(target, linkPath);
}

export async function buildDevMacApp(projectRoot = root, { skipBackend = false } = {}) {
  if (process.platform !== 'darwin') {
    throw new Error('dev:mac 仅支持在 macOS 环境下运行');
  }

  const startedAt = performance.now();
  const pkg = JSON.parse(await readFile(join(projectRoot, 'package.json'), 'utf8'));
  const version = pkg.version;

  if (!skipBackend) {
    await cleanDist({ projectRoot });
    await runCommand(process.execPath, [tscBin], projectRoot);
    await copyRuntime();
  }

  const appDir = join(projectRoot, '.cache', 'GravityBox-dev.app');
  const macosDir = join(appDir, 'Contents', 'MacOS');
  const resourcesDir = join(appDir, 'Contents', 'Resources');
  await mkdir(macosDir, { recursive: true });
  await mkdir(join(resourcesDir, 'runtime'), { recursive: true });
  await mkdir(join(resourcesDir, 'core'), { recursive: true });

  const appEntrySources = (await collectNativeSwiftSources(projectRoot))
    .filter((item) => item.rel.startsWith('AppEntry/'))
    .map((item) => item.abs);
  const binaryPath = join(macosDir, 'GravityBox');

  const swiftStats = await compileAgainstSwiftCore(projectRoot, {
    sources: appEntrySources,
    output: binaryPath,
    uiTest: false,
    optimize: false,
  });
  await chmod(binaryPath, 0o755);

  // Symlink runtime, dist, dict, and assets so TS/runtime/i18n edits reflect without re-copying
  await ensureSymlink(process.execPath, join(resourcesDir, 'runtime', 'node'));
  await ensureSymlink(join(projectRoot, 'dist'), join(resourcesDir, 'core', 'dist'));
  await ensureSymlink(join(projectRoot, 'dict'), join(resourcesDir, 'core', 'dict'));
  await ensureSymlink(join(projectRoot, 'assets', 'icons'), join(resourcesDir, 'icons'));
  await ensureSymlink(join(projectRoot, 'assets', 'model-icons'), join(resourcesDir, 'model-icons'));
  await ensureSymlink(join(projectRoot, 'assets', 'i18n'), join(resourcesDir, 'i18n'));
  await ensureSymlink(join(projectRoot, 'assets', 'model-catalog.json'), join(resourcesDir, 'model-catalog.json'));
  await ensureSymlink(join(projectRoot, 'assets', 'AppIcon.icns'), join(resourcesDir, 'AppIcon.icns'));

  await writeFile(
    join(resourcesDir, 'core', 'package.json'),
    `${JSON.stringify({ type: 'module', version })}\n`,
    'utf8',
  );

  const i18nFiles = (await readdir(join(projectRoot, 'assets', 'i18n')))
    .filter((n) => n.endsWith('.json'))
    .sort();
  const bundleLocalizations = [];
  for (const file of i18nFiles) {
    const parsed = JSON.parse(await readFile(join(projectRoot, 'assets', 'i18n', file), 'utf8'));
    if (typeof parsed?.meta?.code === 'string' && parsed.meta.code.trim()) {
      bundleLocalizations.push(parsed.meta.code.trim());
    }
  }
  const validatedLocalizations = validateLocalizations(bundleLocalizations);
  const localizationsXml = validatedLocalizations.map((code) => `<string>${escapeXml(code)}</string>`).join('');
  const build = computeMacBuildNumber(version);

  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>GravityBox</string>
<key>CFBundleIdentifier</key><string>local.gravitybox.dev</string>
<key>CFBundleName</key><string>GravityBox Dev</string>
<key>CFBundleDisplayName</key><string>GravityBox Dev</string>
<key>CFBundleIconFile</key><string>AppIcon</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>${escapeXml(version)}</string>
<key>CFBundleVersion</key><string>${escapeXml(String(build))}</string>
<key>CFBundleDevelopmentRegion</key><string>en</string>
<key>CFBundleLocalizations</key><array>${localizationsXml}</array>
<key>LSMinimumSystemVersion</key><string>14.0</string>
<key>LSUIElement</key><true/>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
`;
  await writeFile(join(appDir, 'Contents', 'Info.plist'), plist, 'utf8');
  await writeFile(
    join(resourcesDir, 'build-info.json'),
    `${JSON.stringify({ version, build, dev: true, node: process.versions.node, at: new Date().toISOString() }, null, 2)}\n`,
    'utf8',
  );

  return {
    appDir,
    binaryPath,
    version,
    totalMs: performance.now() - startedAt,
    swiftStats,
  };
}

async function main() {
  const opts = parseDevMacArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(
      '用法: npm run dev:mac -- [--live] [--watch] [--build-only] [--skip-backend] [--state-dir <dir>]\n' +
        '  默认使用隔离沙盒状态目录 .cache/dev-mac-state（保护日常账本与配置）\n' +
        '  --live        挂载用户真实状态目录（~/Library/Application Support/GravityBox）\n' +
        '  --watch       监听 src/、runtime/、assets/i18n/、native/ 自动增量重编并重启开发实例\n' +
        '  --build-only  仅增量构建 .cache/GravityBox-dev.app，不启动图形界面\n',
    );
    return;
  }

  process.stdout.write('[dev:mac] 增量构建 GravityBox-dev.app...\n');
  const built = await buildDevMacApp(root, { skipBackend: opts.skipBackend });
  process.stdout.write(
    `[dev:mac] 构建就绪 (${(built.totalMs / 1000).toFixed(2)}s，SwiftCore ${built.swiftStats.coreCacheHit ? '命中缓存' : `${(built.swiftStats.coreCompileMs / 1000).toFixed(2)}s`}，链接 ${(built.swiftStats.driverCompileMs / 1000).toFixed(2)}s)：${built.appDir}\n`,
  );

  if (opts.buildOnly) return;

  const sandboxStateDir = opts.stateDir ?? join(root, '.cache', 'dev-mac-state');
  const launchEnv = { ...process.env };
  if (opts.live) {
    delete launchEnv.GRAVITYBOX_STATE_DIR;
    process.stdout.write('[dev:mac] 状态目录：真实用户目录 (--live)\n');
  } else {
    await mkdir(sandboxStateDir, { recursive: true });
    launchEnv.GRAVITYBOX_STATE_DIR = sandboxStateDir;
    process.stdout.write(`[dev:mac] 状态目录：隔离沙盒 ${sandboxStateDir}（不触碰日常账本；加 --live 可挂真实目录）\n`);
  }

  let appProc = null;
  let shuttingDown = false;
  const startApp = () => {
    appProc = spawn(built.binaryPath, [], { cwd: root, env: launchEnv, stdio: 'inherit' });
    appProc.once('exit', (code, signal) => {
      if (!shuttingDown && !opts.watch) {
        process.exit(code ?? (signal ? 1 : 0));
      }
    });
  };
  const stopApp = async () => {
    if (!appProc || appProc.exitCode !== null) return;
    const target = appProc;
    target.kill('SIGTERM');
    await Promise.race([
      new Promise((r) => target.once('exit', r)),
      new Promise((r) => setTimeout(r, 1500)),
    ]);
    if (target.exitCode === null) {
      try { target.kill('SIGKILL'); } catch {}
    }
  };

  startApp();

  const watchers = [];
  let rebuildTimer = null;
  let rebuilding = false;
  if (opts.watch) {
    process.stdout.write('[dev:mac] 已开启 --watch：监听 src/、runtime/、assets/i18n/、native/ 变更自动增量重建\n');
    const scheduleRebuild = (kind) => {
      if (rebuildTimer) clearTimeout(rebuildTimer);
      rebuildTimer = setTimeout(async () => {
        if (rebuilding || shuttingDown) return;
        rebuilding = true;
        try {
          process.stdout.write(`[dev:mac] 检测到 ${kind} 变更，执行增量重建...\n`);
          if (kind === 'native') {
            await stopApp();
            const next = await buildDevMacApp(root, { skipBackend: true });
            process.stdout.write(`[dev:mac] Swift 重建完成 (${(next.totalMs / 1000).toFixed(2)}s)，重启开发实例\n`);
            startApp();
          } else {
            await cleanDist({ projectRoot: root });
            await runCommand(process.execPath, [tscBin], root);
            await copyRuntime();
            process.stdout.write('[dev:mac] 后端 dist/engine.js 已热更新（重连或重启生效）\n');
          }
        } catch (err) {
          process.stderr.write(`[dev:mac] 重建失败：${err?.message ?? err}\n`);
        } finally {
          rebuilding = false;
        }
      }, 300);
    };

    for (const [dir, kind] of [
      [join(root, 'native'), 'native'],
      [join(root, 'src'), 'backend'],
      [join(root, 'runtime'), 'runtime'],
      [join(root, 'assets', 'i18n'), 'i18n'],
    ]) {
      if (!existsSync(dir)) continue;
      try {
        watchers.push(watch(dir, { recursive: true }, () => scheduleRebuild(kind)));
      } catch {}
    }
  }

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (rebuildTimer) clearTimeout(rebuildTimer);
    for (const w of watchers) {
      try { w.close(); } catch {}
    }
    await stopApp();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (isDirectEntry(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`[dev:mac] ${error?.message ?? error}\n`);
    process.exitCode = 1;
  });
}
