import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { isDirectEntry } from './lib/common.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const DEFAULT_RATCHET_REL = 'tools/arch-ratchet.json';

function toPosix(p) {
  return p.split('\\').join('/');
}

function walkFiles(dir, exts, rootDir) {
  if (!existsSync(dir)) return [];
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(abs, exts, rootDir));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      results.push({ abs, rel: toPosix(relative(rootDir, abs)) });
    }
  }
  return results.sort((a, b) => a.rel.localeCompare(b.rel));
}

function countLines(text) {
  if (!text) return 0;
  return text.split(/\r?\n/).length;
}

function resolveRelativeTarget(fromRel, specifier, relSet) {
  if (!specifier.startsWith('.')) return null;
  const baseDir = posix.dirname(fromRel);
  const rawJoined = posix.normalize(posix.join(baseDir, specifier));
  const candidates = [];
  if (rawJoined.endsWith('.js')) {
    const stem = rawJoined.slice(0, -3);
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}/index.ts`, `${stem}/index.tsx`);
  } else if (rawJoined.endsWith('.ts') || rawJoined.endsWith('.tsx')) {
    candidates.push(rawJoined);
  } else {
    candidates.push(`${rawJoined}.ts`, `${rawJoined}.tsx`, `${rawJoined}/index.ts`, `${rawJoined}/index.tsx`);
  }
  for (const candidate of candidates) {
    if (relSet.has(candidate)) return candidate;
  }
  return null;
}

function resolveRawRelativePath(fromRel, specifier) {
  if (!specifier.startsWith('.')) return specifier;
  return posix.normalize(posix.join(posix.dirname(fromRel), specifier));
}

/**
 * 使用 TypeScript AST 提取单文件的相对依赖边、显式 `any` 数量、裸导入详情与全部原始模块引用。
 */
export function analyzeTypeScriptFile(relPath, sourceText, srcRelSet) {
  const scriptKind = relPath.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : relPath.endsWith('.js') || relPath.endsWith('.mjs')
      ? ts.ScriptKind.JS
      : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.ES2022, false, scriptKind);
  const imports = new Set();
  const rawImports = [];
  const allSpecifiers = [];
  let explicitAnyCount = 0;

  function recordSpecifier(specifier, isTypeOnly, pos) {
    const line = sf.getLineAndCharacterOfPosition(pos).line + 1;
    allSpecifiers.push({ specifier, resolved: resolveRawRelativePath(relPath, specifier), isTypeOnly, line });
    const target = resolveRelativeTarget(relPath, specifier, srcRelSet);
    if (target && target !== relPath) {
      imports.add(target);
      rawImports.push({ specifier, target, isTypeOnly, line });
    }
  }

  function visit(node) {
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      explicitAnyCount += 1;
    } else if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const isTypeOnly = Boolean(node.importClause?.isTypeOnly);
      recordSpecifier(node.moduleSpecifier.text, isTypeOnly, node.moduleSpecifier.getStart(sf));
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const isTypeOnly = Boolean(node.isTypeOnly);
      recordSpecifier(node.moduleSpecifier.text, isTypeOnly, node.moduleSpecifier.getStart(sf));
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      recordSpecifier(node.arguments[0].text, false, node.arguments[0].getStart(sf));
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return {
    relPath,
    lines: countLines(sourceText),
    imports: [...imports].sort(),
    rawImports,
    allSpecifiers,
    explicitAnyCount,
  };
}

/**
 * Tarjan 强连通分量算法，返回全部节点数 > 1 的循环依赖分量（确定性排序）。
 */
export function findStronglyConnectedComponents(graph) {
  let index = 0;
  const indices = new Map();
  const lowlink = new Map();
  const onStack = new Set();
  const stack = [];
  const sccs = [];

  const nodes = [...graph.keys()].sort();

  function strongConnect(v) {
    indices.set(v, index);
    lowlink.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of graph.get(v) ?? []) {
      if (!graph.has(w)) continue;
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const component = [];
      while (true) {
        const w = stack.pop();
        onStack.delete(w);
        component.push(w);
        if (w === v) break;
      }
      if (component.length > 1) {
        sccs.push(component.sort());
      }
    }
  }

  for (const node of nodes) {
    if (!indices.has(node)) strongConnect(node);
  }

  return sccs.sort((a, b) => a[0].localeCompare(b[0]));
}

function extractPlaceholders(text) {
  if (typeof text !== 'string') return [];
  const found = [];
  for (const m of text.matchAll(/\{\{[A-Za-z0-9_.-]+\}\}|\{[A-Za-z0-9_.-]+\}|%(?:\d+\$)?(?:[+-]?0?\d*(?:\.\d+)?)?(?:ll|l)?[@dfsu]/g)) {
    found.push(m[0]);
  }
  return found.sort();
}

function flattenI18nLeaves(node, prefix, out, violations, fileRel) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    return;
  }
  for (const [key, value] of Object.entries(node)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      flattenI18nLeaves(value, path, out, violations, fileRel);
    } else if (typeof value === 'string') {
      out.set(path, value);
    } else {
      violations.push({
        file: fileRel,
        line: 1,
        message: `i18n 叶子值必须为字符串（${path}）：实际类型 ${Array.isArray(value) ? 'array' : typeof value}`,
      });
    }
  }
}

/**
 * 校验 `assets/i18n/en.json` 与 `assets/i18n/zh-Hans.json` 的递归键集对称性与插值占位符一致性。
 * 排除 `meta` 语种元信息节（语言名称、回退链等按语种不同）。
 */
export function checkI18nParity(rootDir) {
  const enPath = join(rootDir, 'assets', 'i18n', 'en.json');
  const zhPath = join(rootDir, 'assets', 'i18n', 'zh-Hans.json');
  if (!existsSync(enPath) || !existsSync(zhPath)) {
    return { checked: false, violations: [] };
  }
  const violations = [];
  let enObj;
  let zhObj;
  try {
    enObj = JSON.parse(readFileSync(enPath, 'utf8'));
  } catch (e) {
    return {
      checked: true,
      violations: [{ file: 'assets/i18n/en.json', line: 1, message: `en.json 解析失败：${e.message}` }],
    };
  }
  try {
    zhObj = JSON.parse(readFileSync(zhPath, 'utf8'));
  } catch (e) {
    return {
      checked: true,
      violations: [{ file: 'assets/i18n/zh-Hans.json', line: 1, message: `zh-Hans.json 解析失败：${e.message}` }],
    };
  }

  const stripMeta = (obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'meta') continue;
      out[k] = v;
    }
    return out;
  };

  const enLeaves = new Map();
  const zhLeaves = new Map();
  flattenI18nLeaves(stripMeta(enObj), '', enLeaves, violations, 'assets/i18n/en.json');
  flattenI18nLeaves(stripMeta(zhObj), '', zhLeaves, violations, 'assets/i18n/zh-Hans.json');

  const enKeys = new Set(enLeaves.keys());
  const zhKeys = new Set(zhLeaves.keys());
  for (const k of [...enKeys].sort()) {
    if (!zhKeys.has(k)) {
      violations.push({ file: 'assets/i18n/zh-Hans.json', line: 1, message: `i18n 缺键（zh-Hans.json 缺失）：${k}` });
    }
  }
  for (const k of [...zhKeys].sort()) {
    if (!enKeys.has(k)) {
      violations.push({ file: 'assets/i18n/en.json', line: 1, message: `i18n 缺键（en.json 缺失）：${k}` });
    }
  }
  for (const k of [...enKeys].sort()) {
    if (!zhKeys.has(k)) continue;
    const enPh = extractPlaceholders(enLeaves.get(k));
    const zhPh = extractPlaceholders(zhLeaves.get(k));
    if (enPh.join('|') !== zhPh.join('|')) {
      violations.push({
        file: 'assets/i18n/zh-Hans.json',
        line: 1,
        message: `i18n 占位符不一致（${k}）：en=[${enPh.join(', ')}] ≠ zh-Hans=[${zhPh.join(', ')}]`,
      });
    }
  }
  return { checked: true, keyCount: enKeys.size, enKeys: [...enKeys].sort(), violations };
}

/**
 * 提取源码中的精确字符串字面量与对象属性名，避免裸子串匹配导致短键被同名长键前缀误判为“已引用”。
 */
function extractI18nTokens(sourceCorpus) {
  const literals = new Set();
  const propIdentifiers = new Set();
  for (const m of sourceCorpus.matchAll(/['"`]([A-Za-z0-9_.-]+)['"`]/g)) {
    literals.add(m[1]);
  }
  for (const m of sourceCorpus.matchAll(/(?:\.|[?]\.|[\s,{(\[])([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    propIdentifiers.add(m[1]);
  }
  return { literals, propIdentifiers };
}

/**
 * 校验 `assets/i18n/en.json` 中的叶子键是否被源码引用或命中显式动态前缀 / 平台后缀白名单。
 */
export function checkI18nUnusedKeys(enKeys, sourceCorpus, options = {}) {
  const dynamicPrefixes = options.dynamicPrefixes ?? [];
  const platformSuffixes = options.platformSuffixes ?? ['.win'];
  const allowedKeys = new Set(options.allowedKeys ?? []);
  const { literals, propIdentifiers } = extractI18nTokens(sourceCorpus ?? '');
  const violations = [];

  const isKeyReferenced = (ns, key) => {
    if (literals.has(key)) return true;
    if (ns === 'hud' && propIdentifiers.has(key)) return true;
    return false;
  };

  for (const fullPath of enKeys ?? []) {
    const dotIdx = fullPath.indexOf('.');
    const ns = dotIdx >= 0 ? fullPath.slice(0, dotIdx) : '';
    const key = dotIdx >= 0 ? fullPath.slice(dotIdx + 1) : fullPath;
    if (allowedKeys.has(key) || allowedKeys.has(fullPath)) continue;
    if (dynamicPrefixes.some((prefix) => key.startsWith(prefix) || fullPath.startsWith(prefix))) continue;
    if (isKeyReferenced(ns, key)) continue;
    const matchedSuffix = platformSuffixes.some(
      (suffix) => suffix && key.endsWith(suffix) && isKeyReferenced(ns, key.slice(0, -suffix.length)),
    );
    if (matchedSuffix) continue;
    violations.push({
      file: 'assets/i18n/en.json',
      line: 1,
      key: fullPath,
      message: `i18n 未使用死键：${fullPath}（未在源码中引用，也未命中 i18nDynamicPrefixes/i18nAllowedKeys 白名单）`,
    });
  }
  return violations;
}

/**
 * 扫描仓库全部架构指标（不依赖 dist/ 构建产物）。
 */
export function scanArchitectureMetrics(rootDir = DEFAULT_ROOT) {
  const srcFiles = walkFiles(join(rootDir, 'src'), ['.ts'], rootDir);
  const runtimeFiles = walkFiles(join(rootDir, 'runtime'), ['.js'], rootDir);
  const nativeFiles = walkFiles(join(rootDir, 'native'), ['.swift'], rootDir);
  const winAppFiles = walkFiles(join(rootDir, 'windows', 'app', 'src'), ['.ts', '.tsx', '.css'], rootDir);
  const winAppTsFiles = winAppFiles.filter((f) => f.rel.endsWith('.ts') || f.rel.endsWith('.tsx'));
  const winTauriFiles = walkFiles(join(rootDir, 'windows', 'app', 'src-tauri', 'src'), ['.rs'], rootDir);
  const winHelperFiles = walkFiles(join(rootDir, 'windows', 'win-helper', 'src'), ['.rs'], rootDir);
  const toolFiles = walkFiles(join(rootDir, 'tools'), ['.mjs'], rootDir);

  const srcRelSet = new Set(srcFiles.map((f) => f.rel));
  const winAppRelSet = new Set(winAppTsFiles.map((f) => f.rel));

  const graph = new Map();
  const winAppGraph = new Map();
  const fileLineCounts = {};
  const explicitAnyByFile = {};
  const rawImportsByFile = new Map();
  const crossLayerViolations = [];
  const sourceChunks = [];
  let totalExplicitAny = 0;

  for (const file of srcFiles) {
    const content = readFileSync(file.abs, 'utf8');
    sourceChunks.push(content);
    const info = analyzeTypeScriptFile(file.rel, content, srcRelSet);
    graph.set(file.rel, info.imports);
    fileLineCounts[file.rel] = info.lines;
    rawImportsByFile.set(file.rel, info.rawImports);
    if (info.explicitAnyCount > 0) {
      explicitAnyByFile[file.rel] = info.explicitAnyCount;
      totalExplicitAny += info.explicitAnyCount;
    }
    for (const spec of info.allSpecifiers) {
      if (spec.resolved.startsWith('windows/') || spec.resolved.startsWith('tools/')) {
        crossLayerViolations.push({
          file: file.rel,
          line: spec.line,
          message: `跨层违规：核心层 ${file.rel} 禁止导入 ${spec.specifier}（解析为 ${spec.resolved}）`,
        });
      }
    }
  }

  for (const file of winAppTsFiles) {
    const content = readFileSync(file.abs, 'utf8');
    sourceChunks.push(content);
    const info = analyzeTypeScriptFile(file.rel, content, winAppRelSet);
    winAppGraph.set(file.rel, info.imports);
    fileLineCounts[file.rel] = info.lines;
    if (info.explicitAnyCount > 0) {
      explicitAnyByFile[file.rel] = info.explicitAnyCount;
      totalExplicitAny += info.explicitAnyCount;
    }
  }

  for (const file of runtimeFiles) {
    const content = readFileSync(file.abs, 'utf8');
    sourceChunks.push(content);
    fileLineCounts[file.rel] = countLines(content);
    const info = analyzeTypeScriptFile(file.rel, content, new Set());
    for (const spec of info.allSpecifiers) {
      if (spec.specifier.startsWith('node:')) {
        crossLayerViolations.push({
          file: file.rel,
          line: spec.line,
          message: `运行时隔离违规：browser/CDP 层 ${file.rel} 禁止导入 Node 内置模块 ${spec.specifier}`,
        });
      }
    }
  }

  const winAppCssFiles = winAppFiles.filter((f) => f.rel.endsWith('.css'));
  for (const file of [...nativeFiles, ...winTauriFiles, ...winHelperFiles]) {
    const content = readFileSync(file.abs, 'utf8');
    sourceChunks.push(content);
    fileLineCounts[file.rel] = countLines(content);
  }
  for (const file of [...winAppCssFiles, ...toolFiles]) {
    const content = readFileSync(file.abs, 'utf8');
    fileLineCounts[file.rel] = countLines(content);
  }

  const sccs = [...findStronglyConnectedComponents(graph), ...findStronglyConnectedComponents(winAppGraph)].sort((a, b) =>
    a[0].localeCompare(b[0]),
  );
  const i18nParity = checkI18nParity(rootDir);

  return {
    srcFileCount: srcFiles.length,
    runtimeFileCount: runtimeFiles.length,
    nativeFileCount: nativeFiles.length,
    winAppFileCount: winAppFiles.length,
    winRustFileCount: winTauriFiles.length + winHelperFiles.length,
    toolFileCount: toolFiles.length,
    sccs,
    fileLineCounts,
    explicitAnyByFile,
    totalExplicitAny,
    rawImportsByFile,
    crossLayerViolations,
    i18nParity,
    i18nSourceCorpus: sourceChunks.join('\n'),
  };
}

/**
 * 校验受封闭保护的域子目录是否被域外文件绕过顶层 barrel 深层导入。
 */
export function findBarrelBoundaryViolations(rawImportsByFile, barrelDomains = []) {
  const violations = [];
  for (const domain of barrelDomains) {
    const prefix = `src/${domain}/`;
    const topBarrel = `src/${domain}.ts`;
    const typesFile = `src/${domain}/types.ts`;

    for (const [fromRel, edges] of rawImportsByFile.entries()) {
      if (fromRel === topBarrel || fromRel.startsWith(prefix)) continue;
      for (const edge of edges) {
        if (!edge.target.startsWith(prefix)) continue;
        if (edge.target === typesFile && edge.isTypeOnly) continue;
        violations.push({
          from: fromRel,
          to: edge.target,
          line: edge.line ?? 1,
          domain,
          expectedBarrel: topBarrel,
        });
      }
    }
  }
  return violations.sort((a, b) => (a.from + a.to).localeCompare(b.from + b.to));
}

export function buildRatchetFromMetrics(metrics, existingRatchet = null) {
  const maxFileLines = existingRatchet?.maxFileLines ?? 800;
  const fileLineLimits = {};
  for (const [rel, lines] of Object.entries(metrics.fileLineCounts).sort((a, b) => a[0].localeCompare(b[0]))) {
    if (lines > maxFileLines) {
      fileLineLimits[rel] = lines;
    }
  }
  const explicitAnyLimits = {};
  for (const [rel, count] of Object.entries(metrics.explicitAnyByFile).sort((a, b) => a[0].localeCompare(b[0]))) {
    if (count > 0) {
      explicitAnyLimits[rel] = count;
    }
  }
  return {
    schemaVersion: 2,
    maxFileLines,
    maxCycles: metrics.sccs.length,
    maxExplicitAny: metrics.totalExplicitAny,
    barrelDomains: existingRatchet?.barrelDomains ?? ['proxy'],
    checkRuntimeJs: existingRatchet?.checkRuntimeJs ?? false,
    checkCrossLayer: existingRatchet?.checkCrossLayer ?? true,
    checkI18nParity: existingRatchet?.checkI18nParity ?? true,
    checkI18nUnusedKeys: existingRatchet?.checkI18nUnusedKeys ?? false,
    ...(existingRatchet?.i18nDynamicPrefixes ? { i18nDynamicPrefixes: existingRatchet.i18nDynamicPrefixes } : {}),
    ...(existingRatchet?.i18nPlatformSuffixes ? { i18nPlatformSuffixes: existingRatchet.i18nPlatformSuffixes } : {}),
    ...(existingRatchet?.i18nAllowedKeys ? { i18nAllowedKeys: existingRatchet.i18nAllowedKeys } : {}),
    fileLineLimits,
    explicitAnyLimits,
  };
}

function runRuntimeCheckJs(rootDir) {
  const configPath = join(rootDir, 'tsconfig.runtime.json');
  if (!existsSync(configPath)) {
    return { ok: false, output: '缺少 tsconfig.runtime.json（checkRuntimeJs 已启用）' };
  }
  const tscBin = join(rootDir, 'node_modules', 'typescript', 'bin', 'tsc');
  try {
    execFileSync(process.execPath, [tscBin, '-p', configPath, '--noEmit'], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, output: '' };
  } catch (error) {
    const out = `${error?.stdout ?? ''}${error?.stderr ?? ''}`.trim();
    return { ok: false, output: out || String(error) };
  }
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNonNegativeInt = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/**
 * 基于架构指标与棘轮配置文件执行全项门禁评估，同时输出结构化 SARIF findings。
 */
export function evaluateArchitectureGate(metrics, ratchet, rootDir = DEFAULT_ROOT) {
  const errors = [];
  const findings = [];
  const tightenHints = [];
  const addError = (ruleId, file, line, message) => {
    errors.push(message);
    findings.push({ ruleId, file, line: line || 1, level: 'error', message });
  };

  if (!isPlainObject(ratchet)) {
    addError('arch/invalid-ratchet', DEFAULT_RATCHET_REL, 1, `棘轮配置非法：${DEFAULT_RATCHET_REL} 必须为 JSON 对象`);
    ratchet = {};
  }
  const readIntLimit = (field, raw, fallback) => {
    if (raw === undefined) return fallback;
    if (isNonNegativeInt(raw)) return raw;
    addError('arch/invalid-ratchet', DEFAULT_RATCHET_REL, 1, `棘轮配置 ${field} 非法（须为非负整数）：${JSON.stringify(raw)}`);
    return 0;
  };
  const readIntLimitMap = (field, rawMap) => {
    if (rawMap === undefined) return {};
    if (!isPlainObject(rawMap)) {
      addError('arch/invalid-ratchet', DEFAULT_RATCHET_REL, 1, `棘轮配置 ${field} 非法（须为键值映射对象）`);
      return {};
    }
    const valid = {};
    for (const [rel, val] of Object.entries(rawMap)) {
      if (isNonNegativeInt(val)) valid[rel] = val;
      else {
        addError('arch/invalid-ratchet', rel, 1, `棘轮配置 ${field}[${rel}] 非法（须为非负整数）：${JSON.stringify(val)}`);
        valid[rel] = 0;
      }
    }
    return valid;
  };

  // 1. 循环依赖棘轮（src/ + windows/app/src/）
  const maxCycles = readIntLimit('maxCycles', ratchet.maxCycles, 0);
  if (metrics.sccs.length > maxCycles) {
    const detail =
      `循环依赖超限：发现 ${metrics.sccs.length} 个强连通分量（上限 ${maxCycles}）：\n` +
      metrics.sccs.map((scc) => `  - [${scc.length}] ${scc.join(' <-> ')}`).join('\n');
    addError('arch/circular-dependency', metrics.sccs[0]?.[0] ?? 'src', 1, detail);
  } else if (metrics.sccs.length < maxCycles) {
    tightenHints.push(`循环依赖已降至 ${metrics.sccs.length}（当前棘轮上限 ${maxCycles}），可运行 --tighten-ratchet 收紧`);
  }

  // 2. 单文件行数棘轮（含 tools/）
  const maxFileLines = readIntLimit('maxFileLines', ratchet.maxFileLines, 800);
  const lineLimits = readIntLimitMap('fileLineLimits', ratchet.fileLineLimits);
  for (const [rel, lines] of Object.entries(metrics.fileLineCounts)) {
    const allowed = Object.prototype.hasOwnProperty.call(lineLimits, rel) ? lineLimits[rel] : maxFileLines;
    if (lines > allowed) {
      if (Object.prototype.hasOwnProperty.call(lineLimits, rel)) {
        addError('arch/file-line-limit', rel, 1, `白名单大文件行数反弹：${rel} 当前 ${lines} 行 > 棘轮上限 ${allowed} 行`);
      } else {
        addError('arch/file-line-limit', rel, 1, `文件超过行数上限：${rel} 当前 ${lines} 行 > 上限 ${maxFileLines} 行（请拆分模块）`);
      }
    }
  }
  for (const [rel, allowed] of Object.entries(lineLimits)) {
    const actual = metrics.fileLineCounts[rel];
    if (actual === undefined) {
      tightenHints.push(`白名单文件已移除：${rel}，可从 fileLineLimits 清除`);
    } else if (actual <= maxFileLines) {
      tightenHints.push(`白名单文件已达标：${rel}（${actual} ≤ ${maxFileLines} 行），可从 fileLineLimits 清除`);
    } else if (actual < allowed) {
      tightenHints.push(`白名单文件已瘦身：${rel}（${actual} < ${allowed} 行），可收紧上限`);
    }
  }

  // 3. Explicit any 棘轮（src/ + windows/app/src/ 总数 + 单文件双锁）
  const maxExplicitAny = readIntLimit('maxExplicitAny', ratchet.maxExplicitAny, 0);
  const anyLimits = readIntLimitMap('explicitAnyLimits', ratchet.explicitAnyLimits);
  if (metrics.totalExplicitAny > maxExplicitAny) {
    const firstFile = Object.keys(metrics.explicitAnyByFile)[0] ?? 'src';
    addError(
      'arch/no-explicit-any',
      firstFile,
      1,
      `explicit any 总数超限：当前 ${metrics.totalExplicitAny} 处 > 棘轮上限 ${maxExplicitAny} 处`,
    );
  } else if (metrics.totalExplicitAny < maxExplicitAny) {
    tightenHints.push(`explicit any 总数已降至 ${metrics.totalExplicitAny}（当前上限 ${maxExplicitAny}），可收紧棘轮`);
  }
  for (const [rel, count] of Object.entries(metrics.explicitAnyByFile)) {
    const allowed = Object.prototype.hasOwnProperty.call(anyLimits, rel) ? anyLimits[rel] : 0;
    if (count > allowed) {
      addError('arch/no-explicit-any', rel, 1, `文件 explicit any 超限：${rel} 当前 ${count} 处 > 棘轮上限 ${allowed} 处`);
    }
  }

  // 4. 域 Barrel 边界检查
  const barrelViolations = findBarrelBoundaryViolations(metrics.rawImportsByFile, ratchet.barrelDomains ?? []);
  for (const v of barrelViolations) {
    addError(
      'arch/barrel-boundary',
      v.from,
      v.line,
      `越界深层导入（域 ${v.domain}）：${v.from} 直接导入 ${v.to}，请改走 ${v.expectedBarrel}`,
    );
  }

  // 5. 跨层隔离边界检查（src 禁入 windows/tools；runtime 禁 node:*）
  if (ratchet.checkCrossLayer !== false) {
    for (const v of metrics.crossLayerViolations ?? []) {
      addError('arch/cross-layer-isolation', v.file, v.line, v.message);
    }
  }

  // 6. assets/i18n 键与占位符对称检查
  if (ratchet.checkI18nParity !== false && metrics.i18nParity?.checked) {
    for (const v of metrics.i18nParity.violations ?? []) {
      addError('arch/i18n-parity', v.file, v.line, v.message);
    }
  }

  // 6b. assets/i18n 未使用死键检查
  let i18nUnusedViolations = [];
  if (ratchet.checkI18nUnusedKeys === true && metrics.i18nParity?.checked) {
    i18nUnusedViolations = checkI18nUnusedKeys(metrics.i18nParity.enKeys ?? [], metrics.i18nSourceCorpus ?? '', {
      dynamicPrefixes: ratchet.i18nDynamicPrefixes ?? [],
      platformSuffixes: ratchet.i18nPlatformSuffixes ?? ['.win'],
      allowedKeys: ratchet.i18nAllowedKeys ?? [],
    });
    for (const v of i18nUnusedViolations) {
      addError('arch/i18n-unused-keys', v.file, v.line, v.message);
    }
  }

  // 7. runtime/ checkJs 门禁
  if (ratchet.checkRuntimeJs === true) {
    const res = runRuntimeCheckJs(rootDir);
    if (!res.ok) {
      addError('arch/runtime-checkjs', 'tsconfig.runtime.json', 1, `runtime/ checkJs 校验失败：\n${res.output}`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    findings,
    tightenHints,
    summary: {
      srcFiles: metrics.srcFileCount,
      runtimeFiles: metrics.runtimeFileCount,
      nativeFiles: metrics.nativeFileCount ?? 0,
      winAppFiles: metrics.winAppFileCount ?? 0,
      winRustFiles: metrics.winRustFileCount ?? 0,
      toolFiles: metrics.toolFileCount ?? 0,
      cycles: metrics.sccs.length,
      maxCycles,
      oversizedFiles: Object.values(metrics.fileLineCounts).filter((n) => n > maxFileLines).length,
      explicitAny: metrics.totalExplicitAny,
      maxExplicitAny,
      barrelDomains: ratchet.barrelDomains ?? [],
      barrelViolations: barrelViolations.length,
      crossLayerViolations: (metrics.crossLayerViolations ?? []).length,
      i18nViolations: (metrics.i18nParity?.violations ?? []).length,
      i18nUnusedViolations: i18nUnusedViolations.length,
      checkRuntimeJs: Boolean(ratchet.checkRuntimeJs),
    },
  };
}

function tightenRatchet(currentRatchet, nextRatchet) {
  const tightenedLines = {};
  for (const [rel, lines] of Object.entries(nextRatchet.fileLineLimits)) {
    const prev = currentRatchet.fileLineLimits?.[rel];
    if (isNonNegativeInt(prev)) {
      tightenedLines[rel] = Math.min(prev, lines);
    }
  }
  const tightenedAny = {};
  for (const [rel, count] of Object.entries(nextRatchet.explicitAnyLimits)) {
    const prev = currentRatchet.explicitAnyLimits?.[rel];
    if (isNonNegativeInt(prev)) {
      tightenedAny[rel] = Math.min(prev, count);
    }
  }
  const prevMaxCycles = isNonNegativeInt(currentRatchet.maxCycles) ? currentRatchet.maxCycles : nextRatchet.maxCycles;
  const prevMaxAny = isNonNegativeInt(currentRatchet.maxExplicitAny)
    ? currentRatchet.maxExplicitAny
    : nextRatchet.maxExplicitAny;
  return {
    ...currentRatchet,
    schemaVersion: 2,
    maxCycles: Math.min(prevMaxCycles, nextRatchet.maxCycles),
    maxExplicitAny: Math.min(prevMaxAny, nextRatchet.maxExplicitAny),
    fileLineLimits: tightenedLines,
    explicitAnyLimits: tightenedAny,
  };
}

function main() {
  const argv = process.argv.slice(2);
  const initMode = argv.includes('--init-ratchet');
  const tightenMode = argv.includes('--tighten-ratchet');
  const jsonMode = argv.includes('--json');

  const rootDir = resolve(DEFAULT_ROOT);
  const ratchetPath = join(rootDir, DEFAULT_RATCHET_REL);
  const metrics = scanArchitectureMetrics(rootDir);

  if (initMode) {
    const existing = existsSync(ratchetPath) ? JSON.parse(readFileSync(ratchetPath, 'utf8')) : null;
    const ratchet = buildRatchetFromMetrics(metrics, existing);
    writeFileSync(ratchetPath, `${JSON.stringify(ratchet, null, 2)}\n`, 'utf8');
    process.stdout.write(
      `✅ [arch-gate] 已生成棘轮基线 ${DEFAULT_RATCHET_REL}（v2, cycles=${ratchet.maxCycles}, >${ratchet.maxFileLines}行=${Object.keys(ratchet.fileLineLimits).length}, any=${ratchet.maxExplicitAny}）\n`,
    );
    return;
  }

  if (!existsSync(ratchetPath)) {
    process.stderr.write(
      `❌ [arch-gate] 缺少棘轮基线文件 ${DEFAULT_RATCHET_REL}，请先运行 node tools/check-arch.mjs --init-ratchet\n`,
    );
    process.exitCode = 1;
    return;
  }

  const currentRatchet = JSON.parse(readFileSync(ratchetPath, 'utf8'));

  if (tightenMode) {
    const fresh = buildRatchetFromMetrics(metrics, currentRatchet);
    const tightened = tightenRatchet(currentRatchet, fresh);
    writeFileSync(ratchetPath, `${JSON.stringify(tightened, null, 2)}\n`, 'utf8');
    const result = evaluateArchitectureGate(metrics, tightened, rootDir);
    if (!result.ok) {
      for (const err of result.errors) process.stderr.write(`❌ ${err}\n`);
      process.exitCode = 1;
      return;
    }
    process.stdout.write(
      `✅ [arch-gate] 已收紧棘轮 ${DEFAULT_RATCHET_REL}（v2, cycles=${tightened.maxCycles}, >${tightened.maxFileLines}行=${Object.keys(tightened.fileLineLimits).length}, any=${tightened.maxExplicitAny}）\n`,
    );
    return;
  }

  const result = evaluateArchitectureGate(metrics, currentRatchet, rootDir);

  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (!result.ok) process.exitCode = 1;
    return;
  }

  if (!result.ok) {
    process.stderr.write('❌ [arch-gate] 架构门禁未通过：\n');
    for (const err of result.errors) {
      process.stderr.write(`  • ${err}\n`);
    }
    process.exitCode = 1;
    return;
  }

  const s = result.summary;
  process.stdout.write(
    `✅ [arch-gate] 架构门禁通过（v2: src=${s.srcFiles}, runtime=${s.runtimeFiles}, native=${s.nativeFiles}, winApp=${s.winAppFiles}, winRust=${s.winRustFiles}, tools=${s.toolFiles}, cycles=${s.cycles}/${s.maxCycles}, >${currentRatchet.maxFileLines}行=${s.oversizedFiles}, any=${s.explicitAny}/${s.maxExplicitAny}, barrel域=[${s.barrelDomains.join(',')}], crossLayer=${s.crossLayerViolations}, i18n=${s.i18nViolations}, i18nUnused=${s.i18nUnusedViolations}）\n`,
  );
  if (result.tightenHints.length > 0) {
    process.stdout.write(
      `💡 [arch-gate] 有 ${result.tightenHints.length} 项棘轮可收紧（运行 node tools/check-arch.mjs --tighten-ratchet）\n`,
    );
  }
}

if (isDirectEntry(import.meta.url)) {
  main();
}
