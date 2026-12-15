import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectEntry } from './lib/common.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

const DOC_ONLY_RE = /^(?:README(?:_ZH|_EN|\.zh-CN)?\.md|CHANGELOG\.md|CODE_OF_CONDUCT\.md|CONTRIBUTING\.md|PROJECT\.md|SECURITY\.md|AGENTS\.md|docs\/|assets\/screenshots\/|\.github\/(?:ISSUE_TEMPLATE|PULL_REQUEST_TEMPLATE\.md))/;

export function classifyChangedFiles(files) {
  const scope = {
    docs: false,
    coreTs: false,
    runtime: false,
    native: false,
    windows: false,
    dict: false,
    toolsOrTests: false,
    unknown: false,
  };
  for (const raw of files) {
    const file = String(raw || '').trim().replaceAll('\\', '/');
    if (!file) continue;
    if (DOC_ONLY_RE.test(file)) {
      scope.docs = true;
    } else if (file.startsWith('native/') || file.startsWith('test/native-')) {
      scope.native = true;
    } else if (file.startsWith('windows/')) {
      scope.windows = true;
    } else if (file.startsWith('runtime/')) {
      scope.runtime = true;
    } else if (file.startsWith('dict/') || file.startsWith('ui-strings/')) {
      scope.dict = true;
    } else if (file.startsWith('src/') || file === 'tsconfig.json' || file === 'package.json' || file === 'package-lock.json') {
      scope.coreTs = true;
    } else if (file.startsWith('tools/') || file.startsWith('test/') || file.startsWith('assets/')) {
      scope.toolsOrTests = true;
    } else {
      scope.unknown = true;
    }
  }
  return scope;
}

function detectChangedFiles() {
  try {
    const base = execFileSync('git', ['merge-base', 'HEAD', 'origin/main'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (base) {
      const out = execFileSync('git', ['diff', '--name-only', `${base}...HEAD`], { cwd: root, encoding: 'utf8' });
      const files = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (files.length > 0) return files;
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
  const changed = detectChangedFiles();
  if (changed.length === 0) {
    runCmd('npm', ['run', 'test:fast'], '未检测到差异基线，执行快速单元与集成测试');
    return;
  }

  const scope = classifyChangedFiles(changed);
  const onlyDocs = scope.docs && !scope.coreTs && !scope.runtime && !scope.native && !scope.windows && !scope.dict && !scope.toolsOrTests && !scope.unknown;

  runCmd(process.execPath, [join(root, 'tools/check-privacy.mjs')], '隐私门禁');

  if (onlyDocs) {
    runCmd(process.execPath, [join(root, 'tools/check-docs.mjs'), '--source-only'], '源码文档一致性检查');
    return;
  }

  runCmd(process.execPath, [join(root, 'tools/check-arch.mjs')], '架构棘轮门禁');

  if (scope.coreTs || scope.runtime || scope.dict || scope.toolsOrTests || scope.unknown) {
    runCmd('npm', ['run', 'test:fast'], '快速后端/运行时单元与集成测试');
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
