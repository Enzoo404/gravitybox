import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFileSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectEntry } from './lib/common.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../', import.meta.url));

const DOC_ONLY_RE =
  /^(?:README(?:_ZH|_EN|\.zh-CN)?\.md|CHANGELOG\.md|CODE_OF_CONDUCT\.md|CONTRIBUTING\.md|PROJECT\.md|SECURITY\.md|AGENTS\.md|docs\/|assets\/screenshots\/|assets\/model-icons\/sources\.json$|\.github\/(?:ISSUE_TEMPLATE\/|PULL_REQUEST_TEMPLATE\.md$))/;

const WINDOWS_ONLY_RE =
  /^(?:windows\/|tools\/(?:package-win\.mjs|gravitybox-win\.nsi|dev-win\.mjs|smoke-test-win-package\.mjs|install-win\.ps1|scoop\/|update-scoop-manifest\.mjs)|test\/windows-platform\.test\.mjs|\.github\/workflows\/(?:ci-windows\.yml|package-windows\.yml|sync-scoop-bucket\.yml)$)/;

const CI_IGNORED_AUX_WORKFLOWS_RE =
  /^\.github\/workflows\/(?:dictionary-cdn-purge\.yml|pricing-watch\.yml)$/;

const SKIP_BROWSER_E2E_RE =
  /^(?:native\/|test\/native-.*\.test\.mjs$|test\/native-ui(?:\/|\.)|tools\/(?:native-build\.mjs|swift-incremental\.mjs|dev-mac\.mjs|generate-screenshots\.swift|package-mac\.mjs|smoke-test-mac-package\.mjs|release-control\.mjs|release-bump\.mjs|homebrew\/|update-homebrew-cask\.mjs)|\.github\/workflows\/(?:release\.yml|publish-release\.yml|sync-homebrew-tap\.yml)$)/;

const SKIP_NATIVE_SWIFT_RE =
  /^(?:dict\/|ui-strings\/|assets\/ui-extraction-manifest\.json$|runtime\/|src\/(?:poster|insights|pricing|model-catalog|hud|usage)\/|tools\/(?:coverage-report\.mjs|extract-.*|merge-translations\.mjs|scan-ui\.mjs|setup-test-browser\.mjs|check-docs\.mjs|check-privacy\.mjs|check-arch\.mjs|release-bump\.mjs|release-prepare\.mjs|release-control\.mjs|sync-pricing-feed\.mjs|clean-artifacts\.mjs|benchmark-.*|poster-void-audit\.mjs|capture-hud-screenshots\.mjs|pre-push-gate\.mjs)|test\/browser(?:\.mjs$|\/)|test\/(?:hud|dictionary|l10n|poster|usage|pricing|insights|release-bump|change-scope|quota|turn-task)-.*\.test\.mjs$)/;

const NATIVE_RELEASE_OPT_RE =
  /^(?:native\/|tools\/(?:native-build\.mjs|native-target\.mjs|swift-incremental\.mjs)$)/;

const BROAD_FOUNDATION_RE =
  /^(?:package\.json|package-lock\.json|tsconfig\.json|biome\.json|dict\/|ui-strings\/|assets\/|tools\/(?:verify\.mjs|run-tests\.mjs|clean-dist\.mjs|copy-runtime\.mjs|check-arch\.mjs|check-privacy\.mjs|release-integrity\.mjs|change-scope\.mjs)|src\/(?:main\.ts|types\.ts|platform\/)|test\/helpers\/)/;

const MAX_TARGETED_TESTS = 24;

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
    ci: {
      code: false,
      unit_dict: false,
      browser_e2e: false,
      native_swift: false,
      native_release_opt: false,
    },
  };

  for (const raw of files) {
    const file = String(raw || '').trim().replaceAll('\\', '/');
    if (!file) continue;

    if (DOC_ONLY_RE.test(file)) {
      scope.docs = true;
      continue;
    }
    if (WINDOWS_ONLY_RE.test(file)) {
      scope.windows = true;
      continue;
    }
    if (CI_IGNORED_AUX_WORKFLOWS_RE.test(file)) {
      scope.unknown = true;
      continue;
    }

    if (file.startsWith('native/') || file.startsWith('test/native-')) {
      scope.native = true;
    } else if (file.startsWith('runtime/')) {
      scope.runtime = true;
    } else if (file.startsWith('dict/') || file.startsWith('ui-strings/')) {
      scope.dict = true;
    } else if (
      file.startsWith('src/') ||
      file === 'tsconfig.json' ||
      file === 'package.json' ||
      file === 'package-lock.json'
    ) {
      scope.coreTs = true;
    } else if (file.startsWith('tools/') || file.startsWith('test/') || file.startsWith('assets/')) {
      scope.toolsOrTests = true;
    } else {
      scope.unknown = true;
    }

    scope.ci.code = true;
    scope.ci.unit_dict = true;
    if (!SKIP_BROWSER_E2E_RE.test(file)) {
      scope.ci.browser_e2e = true;
    }
    if (!SKIP_NATIVE_SWIFT_RE.test(file)) {
      scope.ci.native_swift = true;
    }
    if (NATIVE_RELEASE_OPT_RE.test(file)) {
      scope.ci.native_release_opt = true;
    }
  }

  return scope;
}

const IMPORT_SPEC_RE =
  /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

function walkSourceFiles(root, relDir, exts, out) {
  const absDir = join(root, relDir);
  if (!existsSync(absDir)) return;
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      walkSourceFiles(root, rel, exts, out);
    } else if (entry.isFile() && exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(rel);
    }
  }
}

function resolveRelativeImport(root, fromRel, specifier) {
  if (!specifier.startsWith('.')) return null;
  const baseDir = dirname(join(root, fromRel));
  const rawTarget = resolve(baseDir, specifier);
  const relRaw = relative(root, rawTarget).replaceAll('\\', '/');

  // Map dist/*.js imports from tests/tools back to src/*.ts
  const candidates = [];
  if (relRaw.startsWith('dist/')) {
    const tsPath = `src/${relRaw.slice('dist/'.length)}`.replace(/\.js$/, '.ts');
    candidates.push(tsPath, tsPath.replace(/\.ts$/, '/index.ts'));
  }
  candidates.push(
    relRaw,
    relRaw.replace(/\.js$/, '.ts'),
    `${relRaw}.ts`,
    `${relRaw}.mjs`,
    `${relRaw}.js`,
    `${relRaw}/index.ts`,
    `${relRaw}/index.mjs`,
  );

  for (const candidate of candidates) {
    const clean = normalize(candidate).replaceAll('\\', '/');
    if (!clean.startsWith('..') && existsSync(join(root, clean))) {
      return clean;
    }
  }
  return null;
}

/**
 * 构建 `src/`、`tools/`、`test/` 之间的静态反向依赖图，将小范围变更精准映射到受影响的 `test/*.test.mjs`（非 native）。
 * 命中基础底座、高扇出核心模块或无法定位对应测试时，fail-safe 自动回退至全量 `test:fast`。
 */
export function resolveImpactedTestFiles(root, changedFiles) {
  const relevant = changedFiles
    .map((f) => String(f || '').trim().replaceAll('\\', '/'))
    .filter((f) => f && !DOC_ONLY_RE.test(f) && !WINDOWS_ONLY_RE.test(f) && !f.startsWith('native/') && !f.startsWith('test/native-'));

  if (relevant.length === 0) {
    return { fallbackToAll: false, reason: '无非原生后端/工具变更', tests: [] };
  }

  for (const file of relevant) {
    if (BROAD_FOUNDATION_RE.test(file) || file.startsWith('runtime/') || file.startsWith('.github/')) {
      return { fallbackToAll: true, reason: `变更命中核心/运行时/配置基座：${file}`, tests: [] };
    }
  }

  // Build reverse dependency graph: target -> Set<importers>
  const allFiles = [];
  walkSourceFiles(root, 'src', ['.ts'], allFiles);
  walkSourceFiles(root, 'tools', ['.mjs'], allFiles);
  walkSourceFiles(root, 'test', ['.mjs'], allFiles);

  const reverseDeps = new Map();
  const addEdge = (target, importer) => {
    let set = reverseDeps.get(target);
    if (!set) {
      set = new Set();
      reverseDeps.set(target, set);
    }
    set.add(importer);
  };

  for (const rel of allFiles) {
    let content;
    try {
      content = readFileSync(join(root, rel), 'utf8');
    } catch {
      continue;
    }
    for (const m of content.matchAll(IMPORT_SPEC_RE)) {
      const spec = m[1] || m[2];
      if (!spec || !spec.startsWith('.')) continue;
      const target = resolveRelativeImport(root, rel, spec);
      if (target) addEdge(target, rel);
    }
  }

  const visited = new Set();
  const queue = [...relevant];
  const impactedTests = new Set();

  while (queue.length > 0) {
    const cur = queue.shift();
    if (visited.has(cur)) continue;
    visited.add(cur);

    if (/^test\/[^/]+\.test\.mjs$/.test(cur) && !cur.startsWith('test/native-')) {
      impactedTests.add(cur);
    }

    const importers = reverseDeps.get(cur);
    if (importers) {
      for (const next of importers) {
        if (!visited.has(next)) queue.push(next);
      }
    }
  }

  if (impactedTests.size === 0) {
    return { fallbackToAll: true, reason: '未映射到直接单测，保守回退全量 test:fast', tests: [] };
  }
  if (impactedTests.size > MAX_TARGETED_TESTS) {
    return {
      fallbackToAll: true,
      reason: `受影响单测数（${impactedTests.size}）超过阈值 ${MAX_TARGETED_TESTS}，自动切换全量 test:fast`,
      tests: [],
    };
  }

  return {
    fallbackToAll: false,
    reason: `精准命中 ${impactedTests.size} 个受影响测试文件`,
    tests: [...impactedTests].sort(),
  };
}

function runCiCli() {
  const eventName = process.env.GITHUB_EVENT_NAME || '';
  const baseSha = process.env.BASE_SHA || '';
  const outputPath = process.env.GITHUB_OUTPUT || '';

  const emit = (ci) => {
    const lines = [
      `code=${ci.code}`,
      `unit_dict=${ci.unit_dict}`,
      `browser_e2e=${ci.browser_e2e}`,
      `native_swift=${ci.native_swift}`,
      `native_release_opt=${ci.native_release_opt}`,
    ];
    process.stdout.write(`Scope classification -> ${lines.join(' ')}\n`);
    if (outputPath) {
      appendFileSync(outputPath, `${lines.join('\n')}\n`, 'utf8');
    }
  };

  if (eventName === 'workflow_dispatch' || eventName === 'push') {
    emit({ code: true, unit_dict: true, browser_e2e: true, native_swift: true, native_release_opt: true });
    return;
  }

  const zeroSha = '0000000000000000000000000000000000000000';
  let hasBase = false;
  if (baseSha && baseSha !== zeroSha) {
    try {
      execFileSync('git', ['cat-file', '-e', `${baseSha}^{commit}`], { cwd: DEFAULT_ROOT, stdio: 'ignore' });
      hasBase = true;
    } catch {
      hasBase = false;
    }
  }
  if (!hasBase) {
    emit({ code: true, unit_dict: true, browser_e2e: true, native_swift: true, native_release_opt: true });
    return;
  }

  const diffArgs = eventName === 'pull_request' ? ['diff', '--name-only', `${baseSha}...HEAD`] : ['diff', '--name-only', baseSha, 'HEAD'];
  const changed = execFileSync('git', diffArgs, { cwd: DEFAULT_ROOT, encoding: 'utf8' })
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (changed.length === 0) {
    emit({ code: true, unit_dict: true, browser_e2e: true, native_swift: true, native_release_opt: true });
    return;
  }

  const scope = classifyChangedFiles(changed);
  emit(scope.ci);
}

if (isDirectEntry(import.meta.url)) {
  if (process.argv.includes('--ci')) {
    runCiCli();
  } else {
    const files = process.argv.slice(2).filter((a) => !a.startsWith('-'));
    const scope = classifyChangedFiles(files);
    const impacted = resolveImpactedTestFiles(DEFAULT_ROOT, files);
    process.stdout.write(`${JSON.stringify({ scope, impacted }, null, 2)}\n`);
  }
}
