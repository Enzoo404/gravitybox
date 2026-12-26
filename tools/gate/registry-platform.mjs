import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { computeSwiftInputsDigest, nativeBuildArgs } from '../native-build.mjs';
import { npmCommand, runProcessStep } from './runners.mjs';

/**
 * macOS Swift 与 Windows Rust/Tauri 原生平台门禁。
 */
export function buildPlatformGates({ isMac, isWin }) {
  return [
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
        await runProcessStep(ctx.root, ctx.reportDir, '主程序入口类型检查', process.execPath, [
          join(ctx.root, 'tools/native-build.mjs'),
          '--typecheck',
        ]);
        return { note: '增量 GravityBoxCore + AppEntry 就绪' };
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
            const npmTest = npmCommand(['test']);
            await runProcessStep(ctx.root, ctx.reportDir, 'Windows桌面端-前端单测', npmTest.binary, npmTest.args, {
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
        const npmTest = npmCommand(['test']);
        await runProcessStep(ctx.root, ctx.reportDir, 'Windows前端单测', npmTest.binary, npmTest.args, {
          cwd: winAppDir,
        });
        return {
          note: '仅完成 Windows 前端构建与单测（非 Windows 宿主未校验 win-helper 与 src-tauri 的 Rust 编译/Clippy/单测，须在 Windows x64 独立验收）',
        };
      },
    },
  ];
}
