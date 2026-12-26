import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, normalize, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectEntry } from '../lib/common.mjs';

const require = createRequire(import.meta.url);
let cachedTs;
function loadTypeScript() {
  if (cachedTs !== undefined) return cachedTs;
  try {
    cachedTs = require('typescript');
  } catch {
    cachedTs = null;
  }
  return cachedTs;
}

const IMPORT_SPEC_FALLBACK_RE =
  /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

const DEFAULT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const DOC_ONLY_RE =
  /^(?:README(?:_ZH|_EN|\.zh-CN)?\.md|CHANGELOG\.md|CODE_OF_CONDUCT\.md|CONTRIBUTING\.md|PROJECT\.md|SECURITY\.md|AGENTS\.md|docs\/|assets\/screenshots\/|assets\/model-icons\/sources\.json$|\.github\/(?:ISSUE_TEMPLATE\/|PULL_REQUEST_TEMPLATE\.md$))/;

const WINDOWS_ONLY_RE =
  /^(?:windows\/|tools\/(?:package-win\.mjs|gravitybox-win\.nsi|dev-win\.mjs|smoke-test-win-package\.mjs|lib\/win-smoke-contracts\.mjs|install-win\.ps1|scoop\/|update-scoop-manifest\.mjs)|test\/windows-platform\.test\.mjs|\.github\/workflows\/(?:ci-windows\.yml|package-windows\.yml|sync-scoop-bucket\.yml)$)/;

const WINDOWS_CROSS_PLATFORM_JS_RE =
  /^(?:tools\/(?:package-win\.mjs|dev-win\.mjs|smoke-test-win-package\.mjs|lib\/win-smoke-contracts\.mjs|update-scoop-manifest\.mjs)|test\/windows-platform\.test\.mjs)$/;

const MAC_ONLY_FOR_WINDOWS_RE =
  /^(?:native\/|tools\/(?:package-mac\.mjs|native-build\.mjs|swift-incremental\.mjs|dev-mac\.mjs|capture-hud-screenshots\.mjs|poster-(?:audit-fixtures|void-(?:audit|geometry))\.mjs|generate-screenshots\.swift|smoke-test-mac-package\.mjs|homebrew\/|update-homebrew-cask\.mjs)|test\/native-.*\.test\.mjs$|test\/native-ui(?:\.|\/)|test\/browser(?:\.mjs$|\/)|\.github\/workflows\/(?:release\.yml|publish-release\.yml|sync-homebrew-tap\.yml|pricing-watch\.yml)$)/;

const CI_IGNORED_AUX_WORKFLOWS_RE = /^\.github\/workflows\/(?:pricing-watch\.yml)$/;

const SKIP_BROWSER_E2E_RE =
  /^(?:native\/|test\/native-.*\.test\.mjs$|test\/native-ui(?:\/|\.)|tools\/(?:native-build\.mjs|swift-incremental\.mjs|dev-mac\.mjs|generate-screenshots\.swift|package-mac\.mjs|smoke-test-mac-package\.mjs|release-control\.mjs|release-bump\.mjs|homebrew\/|update-homebrew-cask\.mjs)|\.github\/workflows\/(?:release\.yml|publish-release\.yml|sync-homebrew-tap\.yml)$)/;

const SKIP_NATIVE_SWIFT_RE =
  /^(?:runtime\/|src\/(?:poster|hud)\/|tools\/(?:privacy\/|setup-test-browser\.mjs|check-docs\.mjs|check-privacy\.mjs|check-arch\.mjs|release-bump\.mjs|release-prepare\.mjs|release-control\.mjs|sync-pricing-feed\.mjs|clean-artifacts\.mjs|benchmark-.*|poster-void-(?:audit|geometry)\.mjs|capture-hud-screenshots\.mjs)|test\/browser(?:\.mjs$|\/)|test\/(?:hud|poster|usage|pricing|insights|release-bump|change-scope|quota|turn-task)-.*\.test\.mjs$|\.github\/(?:dependabot\.yml|security-allowlist\.json)$)/;

const NATIVE_RELEASE_OPT_RE = /^(?:native\/|tools\/(?:native-build\.mjs|native-target\.mjs|swift-incremental\.mjs)$)/;

const POSTER_AUDIT_RE =
  /^(?:src\/(?:poster|insights)\/|src\/usage-insights\.ts$|src\/annual-report\.ts$|src\/metric-format\.ts$|assets\/i18n\/|tools\/poster-.*\.mjs$|test\/poster-.*\.test\.mjs$)/;

const WORKFLOW_SEC_RE =
  /^(?:\.github\/(?:workflows\/|dependabot\.yml$|security-allowlist\.json$)|tools\/gate\/(?:tool-versions\.json|install-security-clis\.mjs|workflow-audit\.mjs)$)/;

const DEP_AUDIT_RE =
  /^(?:package\.json|package-lock\.json|windows\/app\/package\.json|windows\/app\/package-lock\.json|windows\/win-helper\/Cargo\.(?:toml|lock)|windows\/app\/src-tauri\/Cargo\.(?:toml|lock)|windows\/deny\.toml|\.github\/security-allowlist\.json|tools\/gate\/(?:tool-versions\.json|install-security-clis\.mjs|dep-audit\.mjs))$/;

const BROAD_FOUNDATION_RE =
  /^(?:package\.json|package-lock\.json|tsconfig\.json|tsconfig\.runtime\.json|biome\.json|assets\/|tools\/(?:privacy\/|gate\.mjs|run-tests\.mjs|clean-dist\.mjs|copy-runtime\.mjs|check-arch\.mjs|check-privacy\.mjs|release-integrity\.mjs)|tools\/gate\/|src\/(?:main\.ts|types\.ts|platform\/|ipc\/router\.ts$)|test\/helpers\/)/;

const MAX_TARGETED_TESTS = 30;

export function classifyChangedFiles(files) {
  const scope = {
    docs: false,
    coreTs: false,
    runtime: false,
    native: false,
    windows: false,
    winJsTools: false,
    toolsOrTests: false,
    workflows: false,
    deps: false,
    poster: false,
    unknown: false,
    ci: {
      code: false,
      unit_tests: false,
      browser_e2e: false,
      poster_audit: false,
      native_swift: false,
      native_release_opt: false,
      windows: false,
      workflow_sec: false,
      dep_audit: false,
    },
  };

  for (const raw of files) {
    const file = String(raw || '')
      .trim()
      .replaceAll('\\', '/');
    if (!file) continue;

    if (WORKFLOW_SEC_RE.test(file)) {
      scope.workflows = true;
      scope.ci.workflow_sec = true;
    }
    if (DEP_AUDIT_RE.test(file)) {
      scope.deps = true;
      scope.ci.dep_audit = true;
    }
    if (POSTER_AUDIT_RE.test(file)) {
      scope.poster = true;
      scope.ci.poster_audit = true;
    }

    if (DOC_ONLY_RE.test(file)) {
      scope.docs = true;
      continue;
    }
    if (WINDOWS_ONLY_RE.test(file)) {
      scope.windows = true;
      scope.ci.windows = true;
      if (WINDOWS_CROSS_PLATFORM_JS_RE.test(file)) {
        scope.winJsTools = true;
      }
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
    } else if (
      file.startsWith('src/') ||
      file === 'tsconfig.json' ||
      file === 'tsconfig.runtime.json' ||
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
    scope.ci.unit_tests = true;
    if (!SKIP_BROWSER_E2E_RE.test(file)) {
      scope.ci.browser_e2e = true;
    }
    if (!SKIP_NATIVE_SWIFT_RE.test(file)) {
      scope.ci.native_swift = true;
    }
    if (NATIVE_RELEASE_OPT_RE.test(file)) {
      scope.ci.native_release_opt = true;
    }
    if (!MAC_ONLY_FOR_WINDOWS_RE.test(file)) {
      scope.ci.windows = true;
    }
  }

  return scope;
}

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

function extractRelativeSpecifiersAst(relPath, content) {
  const ts = loadTypeScript();
  if (!ts) {
    const fallback = new Set();
    for (const m of content.matchAll(IMPORT_SPEC_FALLBACK_RE)) {
      const spec = m[1] || m[2];
      if (spec?.startsWith('.')) fallback.add(spec);
    }
    return [...fallback];
  }
  const scriptKind = relPath.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : relPath.endsWith('.ts')
      ? ts.ScriptKind.TS
      : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.ES2022, false, scriptKind);
  const specifiers = new Set();

  function extractDynamicSpecifier(expr) {
    if (!expr) return null;
    if (ts.isStringLiteral(expr)) return expr.text;
    // 支持 new URL('../dist/foo.js', import.meta.url) 或 new URL(...).href
    const unwrapped = ts.isPropertyAccessExpression(expr) && expr.name.text === 'href' ? expr.expression : expr;
    if (
      ts.isNewExpression(unwrapped) &&
      ts.isIdentifier(unwrapped.expression) &&
      unwrapped.expression.text === 'URL' &&
      unwrapped.arguments?.length &&
      ts.isStringLiteral(unwrapped.arguments[0])
    ) {
      return unwrapped.arguments[0].text;
    }
    // 支持 pathToFileURL(join(..., 'dist', 'foo.js')).href / join(root, 'dist/foo.js')
    if (ts.isCallExpression(unwrapped) && ts.isIdentifier(unwrapped.expression)) {
      const fn = unwrapped.expression.text;
      if (fn === 'pathToFileURL' && unwrapped.arguments.length === 1) {
        return extractDynamicSpecifier(unwrapped.arguments[0]);
      }
      if ((fn === 'join' || fn === 'resolve') && unwrapped.arguments.length >= 2) {
        const parts = unwrapped.arguments
          .slice(1)
          .filter(ts.isStringLiteral)
          .map((a) => a.text);
        if (parts.length > 0 && parts.length === unwrapped.arguments.length - 1) {
          const joined = parts.join('/').replaceAll('\\', '/').replace(/^\/+/, '');
          if (
            joined.startsWith('dist/') ||
            joined.startsWith('src/') ||
            joined.startsWith('tools/') ||
            joined.startsWith('runtime/')
          ) {
            const depth = relPath.split('/').length - 1;
            const prefix = depth > 0 ? '../'.repeat(depth) : './';
            return `${prefix}${joined}`;
          }
        }
      }
    }
    return null;
  }

  function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.add(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.add(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1
    ) {
      const dyn = extractDynamicSpecifier(node.arguments[0]);
      if (dyn) specifiers.add(dyn);
    } else if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'URL' &&
      node.arguments?.length === 2 &&
      ts.isStringLiteral(node.arguments[0]) &&
      node.arguments[0].text.startsWith('.')
    ) {
      specifiers.add(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return [...specifiers].filter((s) => s.startsWith('.'));
}

function isExistingFile(absPath) {
  try {
    return statSync(absPath).isFile();
  } catch {
    return false;
  }
}

function resolveRelativeImport(root, fromRel, specifier) {
  if (!specifier.startsWith('.')) return null;
  const baseDir = dirname(join(root, fromRel));
  const rawTarget = resolve(baseDir, specifier);
  const relRaw = relative(root, rawTarget).replaceAll('\\', '/');

  const candidates = [];
  if (relRaw.startsWith('dist/')) {
    const tsPath = `src/${relRaw.slice('dist/'.length)}`.replace(/\.js$/, '.ts');
    candidates.push(tsPath, tsPath.replace(/\.ts$/, '/index.ts'));
  }
  candidates.push(
    relRaw,
    relRaw.replace(/\.js$/, '.ts'),
    `${relRaw}.ts`,
    `${relRaw}.tsx`,
    `${relRaw}.mjs`,
    `${relRaw}.js`,
    `${relRaw}/index.ts`,
    `${relRaw}/index.tsx`,
    `${relRaw}/index.mjs`,
  );

  for (const candidate of candidates) {
    const clean = normalize(candidate).replaceAll('\\', '/').replace(/^\.\//, '');
    if (!clean.startsWith('..') && isExistingFile(join(root, clean))) {
      return clean;
    }
  }
  return null;
}

/**
 * 使用 TypeScript AST 构建 `src/`、`tools/`、`test/` 的精准静态反向依赖图，
 * 将小范围变更精确映射至受影响的 `test/*.test.mjs`（非 native）；
 * 命中基础底座、高扇出模块或无法映射时 fail-safe 回退至全量 `fast`。
 */
export function resolveImpactedTestFiles(root, changedFiles) {
  const relevant = changedFiles
    .map((f) =>
      String(f || '')
        .trim()
        .replaceAll('\\', '/'),
    )
    .filter(
      (f) =>
        f &&
        !DOC_ONLY_RE.test(f) &&
        (!WINDOWS_ONLY_RE.test(f) || WINDOWS_CROSS_PLATFORM_JS_RE.test(f)) &&
        !f.startsWith('native/') &&
        !f.startsWith('test/native-'),
    );

  if (relevant.length === 0) {
    return { fallbackToAll: false, reason: '无非原生后端/工具变更', tests: [] };
  }

  for (const file of relevant) {
    if (BROAD_FOUNDATION_RE.test(file) || file.startsWith('runtime/') || file.startsWith('.github/')) {
      return { fallbackToAll: true, reason: `变更命中核心/运行时/配置基座：${file}`, tests: [] };
    }
  }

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
    for (const spec of extractRelativeSpecifiersAst(rel, content)) {
      const target = resolveRelativeImport(root, rel, spec);
      if (target) addEdge(target, rel);
    }
  }

  const impactedTests = new Set();

  for (const startFile of relevant) {
    const fileVisited = new Set();
    const queue = [startFile];
    const fileTests = new Set();

    while (queue.length > 0) {
      const cur = queue.shift();
      if (fileVisited.has(cur)) continue;
      fileVisited.add(cur);

      if (/^test\/[^/]+\.test\.mjs$/.test(cur) && !cur.startsWith('test/native-')) {
        fileTests.add(cur);
      }

      const importers = reverseDeps.get(cur);
      if (importers) {
        for (const next of importers) {
          if (!fileVisited.has(next)) queue.push(next);
        }
      }
    }

    if (fileTests.size === 0) {
      return { fallbackToAll: true, reason: `未映射到直接单测，保守回退全量 fast：${startFile}`, tests: [] };
    }
    for (const testFile of fileTests) impactedTests.add(testFile);
  }

  if (impactedTests.size > MAX_TARGETED_TESTS) {
    return {
      fallbackToAll: true,
      reason: `受影响单测数（${impactedTests.size}）超过阈值 ${MAX_TARGETED_TESTS}，自动切换全量 fast`,
      tests: [],
    };
  }

  return {
    fallbackToAll: false,
    reason: `AST 精准命中 ${impactedTests.size} 个受影响测试文件`,
    tests: [...impactedTests].sort(),
  };
}

/**
 * 沿静态相对导入图向前遍历 `entryFiles` 的完整传递依赖闭包（含 dist/*.js -> src/*.ts 映射），
 * 供 `coverage-gate` 等缓存门禁精确感知跨目录传递依赖变更。
 */
export function collectTransitiveDependencies(root = DEFAULT_ROOT, entryFiles = []) {
  const visited = new Set();
  const queue = [];
  for (const raw of entryFiles) {
    const clean = normalize(String(raw || '').trim())
      .replaceAll('\\', '/')
      .replace(/^\.\//, '');
    if (!clean || clean.startsWith('..')) continue;
    const mapped =
      clean.startsWith('dist/') && clean.endsWith('.js') ? `src/${clean.slice('dist/'.length, -3)}.ts` : clean;
    if (isExistingFile(join(root, mapped))) {
      queue.push(mapped);
    } else if (isExistingFile(join(root, clean))) {
      queue.push(clean);
    }
  }

  while (queue.length > 0) {
    const cur = queue.shift();
    if (visited.has(cur)) continue;
    visited.add(cur);
    if (!/\.(?:ts|tsx|mjs|js)$/.test(cur)) continue;
    let content;
    try {
      content = readFileSync(join(root, cur), 'utf8');
    } catch {
      continue;
    }
    for (const spec of extractRelativeSpecifiersAst(cur, content)) {
      const target = resolveRelativeImport(root, cur, spec);
      if (target && !visited.has(target)) {
        queue.push(target);
      }
    }
  }

  return [...visited].sort();
}

/**
 * 为可缓存门禁自动展开 `files` 与 `dirs` 中所有 JS/TS 入口文件的传递依赖闭包，
 * 避免仅哈希静态白名单在修改深层依赖模块时命中陈旧缓存造成假绿。
 */
export function expandTransitiveGateInputs(root = DEFAULT_ROOT, spec = {}) {
  const dirs = Array.isArray(spec.dirs) ? [...spec.dirs] : [];
  const files = new Set(Array.isArray(spec.files) ? spec.files : []);
  const seeds = new Set();
  for (const f of files) {
    if (/\.(?:ts|tsx|mjs|js)$/.test(String(f || ''))) seeds.add(f);
  }
  const walked = [];
  for (const dir of dirs) {
    const cleanDir = String(dir || '')
      .replaceAll('\\', '/')
      .replace(/^\.\//, '')
      .replace(/\/$/, '');
    if (cleanDir) walkSourceFiles(root, cleanDir, ['.ts', '.tsx', '.mjs', '.js'], walked);
  }
  for (const rel of walked) seeds.add(rel);
  for (const dep of collectTransitiveDependencies(root, [...seeds])) {
    files.add(dep);
  }
  return {
    ...spec,
    dirs,
    files: [...files].sort(),
  };
}

export function detectAddedManagedFiles(root = DEFAULT_ROOT, { stagedOnly = false } = {}) {
  const results = new Set();
  const addLines = (out) => {
    for (const line of out.split(/\r?\n/)) {
      const clean = line.trim().replaceAll('\\', '/');
      if (clean) results.add(clean);
    }
  };
  try {
    addLines(
      execFileSync('git', ['diff', '--cached', '--name-only', '--diff-filter=A'], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    );
  } catch {}
  if (!stagedOnly) {
    try {
      const base = execFileSync('git', ['merge-base', 'HEAD', 'origin/main'], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (base) {
        addLines(
          execFileSync('git', ['diff', '--name-only', '--diff-filter=A', `${base}...HEAD`], {
            cwd: root,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
          }),
        );
      }
    } catch {}
    try {
      addLines(
        execFileSync('git', ['ls-files', '--others', '--exclude-standard'], {
          cwd: root,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }),
      );
    } catch {}
  }
  return [...results].sort();
}

const ZERO_SHA = '0000000000000000000000000000000000000000';

function isCiEnvironment(env = process.env) {
  const ci = String(env?.CI ?? '')
    .trim()
    .toLowerCase();
  const gha = String(env?.GITHUB_ACTIONS ?? '')
    .trim()
    .toLowerCase();
  return (ci !== '' && ci !== '0' && ci !== 'false') || gha === 'true' || gha === '1';
}

function commitExists(root, ref) {
  try {
    execFileSync('git', ['cat-file', '-e', `${ref}^{commit}`], { cwd: root, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function parseGitFileLines(output) {
  return String(output || '')
    .split(/\r?\n/)
    .map((s) => s.trim().replaceAll('\\', '/'))
    .filter(Boolean);
}

export function detectLocalChangedFiles(
  root = DEFAULT_ROOT,
  { stagedOnly = false, env = process.env, strictCi = false } = {},
) {
  if (stagedOnly) {
    try {
      return parseGitFileLines(
        execFileSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR'], {
          cwd: root,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }),
      );
    } catch {
      return [];
    }
  }

  if (isCiEnvironment(env)) {
    const eventName = String(env?.GITHUB_EVENT_NAME ?? '').trim();
    const baseSha = String(env?.BASE_SHA ?? '').trim();

    if (baseSha && baseSha !== ZERO_SHA) {
      if (!commitExists(root, baseSha)) {
        if (strictCi) {
          throw new Error(
            `CI base commit resolution failed: BASE_SHA (${baseSha}) is not available in git history. Ensure actions/checkout uses fetch-depth: 0.`,
          );
        }
        return [];
      }
      const diffArgs =
        eventName === 'pull_request'
          ? ['diff', '--name-only', `${baseSha}...HEAD`]
          : ['diff', '--name-only', baseSha, 'HEAD'];
      return parseGitFileLines(
        execFileSync('git', diffArgs, {
          cwd: root,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      );
    }

    if ((eventName === 'push' && baseSha === ZERO_SHA) || eventName === 'workflow_dispatch') {
      if (commitExists(root, 'HEAD~1')) {
        return parseGitFileLines(
          execFileSync('git', ['diff', '--name-only', 'HEAD~1', 'HEAD'], {
            cwd: root,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          }),
        );
      }
    }

    if (strictCi) {
      throw new Error(
        `CI base commit resolution failed: BASE_SHA is missing or invalid (event=${eventName || 'unknown'}, BASE_SHA=${baseSha || '<empty>'}). Ensure actions/checkout uses fetch-depth: 0 and pass BASE_SHA and GITHUB_EVENT_NAME.`,
      );
    }
    return [];
  }

  const readGitLinesSafe = (args) => {
    try {
      return parseGitFileLines(
        execFileSync('git', args, {
          cwd: root,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }),
      );
    } catch {
      return [];
    }
  };

  const working = readGitLinesSafe(['diff', '--name-only']);
  const staged = readGitLinesSafe(['diff', '--cached', '--name-only']);

  try {
    const base = execFileSync('git', ['merge-base', 'HEAD', 'origin/main'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (base) {
      const committed = readGitLinesSafe(['diff', '--name-only', `${base}...HEAD`]);
      const merged = [...new Set([...committed, ...working, ...staged])];
      if (merged.length > 0) return merged;
    }
  } catch {
    // fall through to HEAD~1
  }

  const headDiff = readGitLinesSafe(['diff', '--name-only', 'HEAD~1', 'HEAD']);
  return [...new Set([...headDiff, ...working, ...staged])];
}

function runCiCli() {
  const eventName = process.env.GITHUB_EVENT_NAME || '';
  const baseSha = process.env.BASE_SHA || '';
  const outputPath = process.env.GITHUB_OUTPUT || '';

  const allTrue = {
    code: true,
    unit_tests: true,
    browser_e2e: true,
    poster_audit: true,
    native_swift: true,
    native_release_opt: true,
    windows: true,
    workflow_sec: true,
    dep_audit: true,
  };

  const emit = (ci) => {
    const lines = [
      `code=${ci.code}`,
      `unit_tests=${ci.unit_tests}`,
      `browser_e2e=${ci.browser_e2e}`,
      `poster_audit=${ci.poster_audit}`,
      `native_swift=${ci.native_swift}`,
      `native_release_opt=${ci.native_release_opt}`,
      `windows=${ci.windows}`,
      `workflow_sec=${ci.workflow_sec}`,
      `dep_audit=${ci.dep_audit}`,
    ];
    process.stdout.write(`Scope classification -> ${lines.join(' ')}\n`);
    if (outputPath) {
      appendFileSync(outputPath, `${lines.join('\n')}\n`, 'utf8');
    }
  };

  if (eventName === 'workflow_dispatch' || eventName === 'push') {
    emit(allTrue);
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
    emit(allTrue);
    return;
  }

  const diffArgs =
    eventName === 'pull_request'
      ? ['diff', '--name-only', `${baseSha}...HEAD`]
      : ['diff', '--name-only', baseSha, 'HEAD'];
  const changed = execFileSync('git', diffArgs, { cwd: DEFAULT_ROOT, encoding: 'utf8' })
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (changed.length === 0) {
    emit(allTrue);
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
