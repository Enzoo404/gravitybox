import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyChangedFiles, resolveImpactedTestFiles } from './change-scope.mjs';
import { isDirectEntry } from './lib/common.mjs';

export { classifyChangedFiles };

const root = fileURLToPath(new URL('../', import.meta.url));

function detectChangedFiles() {
  try {
    const base = execFileSync('git', ['merge-base', 'HEAD', 'origin/main'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (base) {
      const committed = execFileSync('git', ['diff', '--name-only', `${base}...HEAD`], { cwd: root, encoding: 'utf8' })
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const working = execFileSync('git', ['diff', '--name-only'], { cwd: root, encoding: 'utf8' })
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const staged = execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: root, encoding: 'utf8' })
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const merged = [...new Set([...committed, ...working, ...staged])];
      if (merged.length > 0) return merged;
    }
  } catch {}
  try {
    const out = execFileSync('git', ['diff', '--name-only', 'HEAD~1', 'HEAD'], { cwd: root, encoding: 'utf8' });
    return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function runCmd(cmd, args, label) {
  const started = performance.now();
  process.stdout.write(`⚡ [pre-push] ${label}...\n`);
  const res = spawnSync(cmd, args, { cwd: root, stdio: 'inherit' });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
  process.stdout.write(`✅ [pre-push] ${label} 通过（${((performance.now() - started) / 1000).toFixed(1)}s）\n`);
}

function main() {
  const forceAll = process.argv.includes('--all') || process.env.GRAVITYBOX_TEST_CHANGED_ALL === '1';
  const changed = detectChangedFiles();
  if (changed.length === 0) {
    runCmd('npm', ['run', 'test:fast'], '未检测到差异基线，执行快速单元与集成测试');
    return;
  }

  const scope = classifyChangedFiles(changed);
  const onlyDocs =
    scope.docs &&
    !scope.coreTs &&
    !scope.runtime &&
    !scope.native &&
    !scope.windows &&
    !scope.dict &&
    !scope.toolsOrTests &&
    !scope.unknown;

  runCmd(process.execPath, [join(root, 'tools/check-privacy.mjs')], '隐私门禁');

  if (onlyDocs) {
    runCmd(process.execPath, [join(root, 'tools/check-docs.mjs'), '--source-only'], '源码文档一致性检查');
    return;
  }

  runCmd('npm', ['run', 'lint'], 'Biome 静态 Lint');
  runCmd(process.execPath, [join(root, 'tools/check-arch.mjs')], '架构棘轮门禁');

  if (scope.coreTs || scope.runtime || scope.dict || scope.toolsOrTests || scope.unknown) {
    if (forceAll) {
      runCmd('npm', ['run', 'test:fast'], '快速后端/运行时单元与集成测试 (--all)');
    } else {
      const impacted = resolveImpactedTestFiles(root, changed);
      if (impacted.fallbackToAll) {
        process.stdout.write(`ℹ️  [pre-push] ${impacted.reason}\n`);
        runCmd('npm', ['run', 'test:fast'], '快速后端/运行时单元与集成测试');
      } else if (impacted.tests.length > 0) {
        runCmd('npm', ['run', 'build'], '增量 TypeScript/Runtime 构建');
        runCmd(
          process.execPath,
          [join(root, 'tools/run-tests.mjs'), ...impacted.tests],
          `精准受影响单测（${impacted.tests.length} 文件：${impacted.tests.slice(0, 4).join(', ')}${impacted.tests.length > 4 ? ' ...' : ''}）`,
        );
      }
    }
  }

  if (scope.native && process.platform === 'darwin') {
    runCmd('npm', ['run', 'test:native'], 'macOS 增量原生行为测试');
  }

  if (scope.windows && existsSync(join(root, 'windows/app/node_modules'))) {
    runCmd('npm', ['--prefix', 'windows/app', 'run', 'build'], 'Windows 前端类型与构建检查');
  }
}

if (isDirectEntry(import.meta.url)) {
  main();
}
