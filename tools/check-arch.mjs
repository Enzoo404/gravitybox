import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, relative, resolve } from 'node:path';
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

function resolveRelativeTsTarget(fromRel, specifier, srcRelSet) {
  if (!specifier.startsWith('.')) return null;
  const baseDir = posix.dirname(fromRel);
  const rawJoined = posix.normalize(posix.join(baseDir, specifier));
  const candidates = [];
  if (rawJoined.endsWith('.js')) {
    candidates.push(rawJoined.slice(0, -3) + '.ts');
    candidates.push(rawJoined.slice(0, -3) + '/index.ts');
  } else if (rawJoined.endsWith('.ts')) {
    candidates.push(rawJoined);
  } else {
    candidates.push(rawJoined + '.ts');
    candidates.push(rawJoined + '/index.ts');
  }
  for (const candidate of candidates) {
    if (srcRelSet.has(candidate)) return candidate;
  }
  return null;
}

/**
 * 使用 TypeScript AST 提取单文件的相对依赖边、显式 `any` 数量与裸导入详情。
 */
export function analyzeTypeScriptFile(relPath, sourceText, srcRelSet) {
  const sf = ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.ES2022, false, ts.ScriptKind.TS);
  const imports = new Set();
  const rawImports = [];
  let explicitAnyCount = 0;

  function recordSpecifier(specifier, isTypeOnly) {
    const target = resolveRelativeTsTarget(relPath, specifier, srcRelSet);
    if (target && target !== relPath) {
      imports.add(target);
      rawImports.push({ specifier, target, isTypeOnly });
    }
  }

  function visit(node) {
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      explicitAnyCount += 1;
    } else if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const isTypeOnly = Boolean(node.importClause?.isTypeOnly);
      recordSpecifier(node.moduleSpecifier.text, isTypeOnly);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const isTypeOnly = Boolean(node.isTypeOnly);
      recordSpecifier(node.moduleSpecifier.text, isTypeOnly);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      recordSpecifier(node.arguments[0].text, false);
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return {
    relPath,
    lines: countLines(sourceText),
    imports: [...imports].sort(),
    rawImports,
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

/**
 * 扫描仓库全部架构指标（不依赖 dist/ 构建产物）。
 */
export function scanArchitectureMetrics(rootDir = DEFAULT_ROOT) {
  const srcFiles = walkFiles(join(rootDir, 'src'), ['.ts'], rootDir);
  const runtimeFiles = walkFiles(join(rootDir, 'runtime'), ['.js'], rootDir);
  const nativeFiles = walkFiles(join(rootDir, 'native'), ['.swift'], rootDir);
  const winAppFiles = walkFiles(join(rootDir, 'windows', 'app', 'src'), ['.ts', '.tsx', '.css'], rootDir);
  const winTauriFiles = walkFiles(join(rootDir, 'windows', 'app', 'src-tauri', 'src'), ['.rs'], rootDir);
  const winHelperFiles = walkFiles(join(rootDir, 'windows', 'win-helper', 'src'), ['.rs'], rootDir);
  const srcRelSet = new Set(srcFiles.map((f) => f.rel));

  const graph = new Map();
  const fileLineCounts = {};
  const explicitAnyByFile = {};
  const rawImportsByFile = new Map();
  let totalExplicitAny = 0;

  for (const file of srcFiles) {
    const content = readFileSync(file.abs, 'utf8');
    const info = analyzeTypeScriptFile(file.rel, content, srcRelSet);
    graph.set(file.rel, info.imports);
    fileLineCounts[file.rel] = info.lines;
    rawImportsByFile.set(file.rel, info.rawImports);
    if (info.explicitAnyCount > 0) {
      explicitAnyByFile[file.rel] = info.explicitAnyCount;
      totalExplicitAny += info.explicitAnyCount;
    }
  }

  for (const file of [...runtimeFiles, ...nativeFiles, ...winAppFiles, ...winTauriFiles, ...winHelperFiles]) {
    const content = readFileSync(file.abs, 'utf8');
    fileLineCounts[file.rel] = countLines(content);
  }

  const sccs = findStronglyConnectedComponents(graph);

  return {
    srcFileCount: srcFiles.length,
    runtimeFileCount: runtimeFiles.length,
    nativeFileCount: nativeFiles.length,
    winAppFileCount: winAppFiles.length,
    winRustFileCount: winTauriFiles.length + winHelperFiles.length,
    sccs,
    fileLineCounts,
    explicitAnyByFile,
    totalExplicitAny,
    rawImportsByFile,
  };
}

/**
 * 校验受封闭保护的域子目录是否被域外文件绕过顶层 barrel 深层导入。
 * 允许：
 * - 同域内部互相导入（`src/<domain>/*` -> `src/<domain>/*`）
 * - 顶层 barrel 导入（`src/<domain>.ts` -> `src/<domain>/*`）
 * - 域外导入纯类型文件（`import type` 指向 `src/<domain>/types.ts`）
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
    schemaVersion: 1,
    maxFileLines,
    maxCycles: metrics.sccs.length,
    maxExplicitAny: metrics.totalExplicitAny,
    barrelDomains: existingRatchet?.barrelDomains ?? ['proxy'],
    checkRuntimeJs: existingRatchet?.checkRuntimeJs ?? false,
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

/**
 * 基于架构指标与棘轮配置文件执行全项门禁评估。
 */
export function evaluateArchitectureGate(metrics, ratchet, rootDir = DEFAULT_ROOT) {
  const errors = [];
  const tightenHints = [];

  // 1. 循环依赖棘轮
  const maxCycles = Number(ratchet.maxCycles ?? 0);
  if (metrics.sccs.length > maxCycles) {
    errors.push(
      `循环依赖超限：发现 ${metrics.sccs.length} 个强连通分量（上限 ${maxCycles}）：\n` +
        metrics.sccs.map((scc) => `  - [${scc.length}] ${scc.join(' <-> ')}`).join('\n')
    );
  } else if (metrics.sccs.length < maxCycles) {
    tightenHints.push(`循环依赖已降至 ${metrics.sccs.length}（当前棘轮上限 ${maxCycles}），可运行 --tighten-ratchet 收紧`);
  }

  // 2. 单文件行数棘轮
  const maxFileLines = Number(ratchet.maxFileLines ?? 800);
  const lineLimits = ratchet.fileLineLimits ?? {};
  for (const [rel, lines] of Object.entries(metrics.fileLineCounts)) {
    const allowed = Object.prototype.hasOwnProperty.call(lineLimits, rel) ? Number(lineLimits[rel]) : maxFileLines;
    if (lines > allowed) {
      if (Object.prototype.hasOwnProperty.call(lineLimits, rel)) {
        errors.push(`白名单大文件行数反弹：${rel} 当前 ${lines} 行 > 棘轮上限 ${allowed} 行`);
      } else {
        errors.push(`文件超过行数上限：${rel} 当前 ${lines} 行 > 上限 ${maxFileLines} 行（请拆分模块）`);
      }
    }
  }
  for (const [rel, allowed] of Object.entries(lineLimits)) {
    const actual = metrics.fileLineCounts[rel];
    if (actual === undefined) {
      tightenHints.push(`白名单文件已移除：${rel}，可从 fileLineLimits 清除`);
    } else if (actual <= maxFileLines) {
      tightenHints.push(`白名单文件已达标：${rel}（${actual} ≤ ${maxFileLines} 行），可从 fileLineLimits 清除`);
    } else if (actual < Number(allowed)) {
      tightenHints.push(`白名单文件已瘦身：${rel}（${actual} < ${allowed} 行），可收紧上限`);
    }
  }

  // 3. Explicit any 棘轮（总数 + 单文件双锁）
  const maxExplicitAny = Number(ratchet.maxExplicitAny ?? 0);
  const anyLimits = ratchet.explicitAnyLimits ?? {};
  if (metrics.totalExplicitAny > maxExplicitAny) {
    errors.push(`explicit any 总数超限：当前 ${metrics.totalExplicitAny} 处 > 棘轮上限 ${maxExplicitAny} 处`);
  } else if (metrics.totalExplicitAny < maxExplicitAny) {
    tightenHints.push(`explicit any 总数已降至 ${metrics.totalExplicitAny}（当前上限 ${maxExplicitAny}），可收紧棘轮`);
  }
  for (const [rel, count] of Object.entries(metrics.explicitAnyByFile)) {
    const allowed = Object.prototype.hasOwnProperty.call(anyLimits, rel) ? Number(anyLimits[rel]) : 0;
    if (count > allowed) {
      errors.push(`文件 explicit any 超限：${rel} 当前 ${count} 处 > 棘轮上限 ${allowed} 处`);
    }
  }

  // 4. 域 Barrel 边界检查
  const barrelViolations = findBarrelBoundaryViolations(metrics.rawImportsByFile, ratchet.barrelDomains ?? []);
  for (const v of barrelViolations) {
    errors.push(`越界深层导入（域 ${v.domain}）：${v.from} 直接导入 ${v.to}，请改走 ${v.expectedBarrel}`);
  }

  // 5. runtime/ checkJs 门禁（Batch 7 开启）
  if (ratchet.checkRuntimeJs === true) {
    const res = runRuntimeCheckJs(rootDir);
    if (!res.ok) {
      errors.push(`runtime/ checkJs 校验失败：\n${res.output}`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    tightenHints,
    summary: {
      srcFiles: metrics.srcFileCount,
      runtimeFiles: metrics.runtimeFileCount,
      nativeFiles: metrics.nativeFileCount ?? 0,
      winAppFiles: metrics.winAppFileCount ?? 0,
      winRustFiles: metrics.winRustFileCount ?? 0,
      cycles: metrics.sccs.length,
      maxCycles,
      oversizedFiles: Object.values(metrics.fileLineCounts).filter((n) => n > maxFileLines).length,
      explicitAny: metrics.totalExplicitAny,
      maxExplicitAny,
      barrelDomains: ratchet.barrelDomains ?? [],
      barrelViolations: barrelViolations.length,
      checkRuntimeJs: Boolean(ratchet.checkRuntimeJs),
    },
  };
}

function tightenRatchet(currentRatchet, nextRatchet) {
  const tightenedLines = {};
  for (const [rel, lines] of Object.entries(nextRatchet.fileLineLimits)) {
    const prev = currentRatchet.fileLineLimits?.[rel];
    if (prev !== undefined) {
      tightenedLines[rel] = Math.min(Number(prev), lines);
    }
  }
  const tightenedAny = {};
  for (const [rel, count] of Object.entries(nextRatchet.explicitAnyLimits)) {
    const prev = currentRatchet.explicitAnyLimits?.[rel];
    if (prev !== undefined) {
      tightenedAny[rel] = Math.min(Number(prev), count);
    }
  }
  return {
    ...currentRatchet,
    maxCycles: Math.min(Number(currentRatchet.maxCycles ?? 0), nextRatchet.maxCycles),
    maxExplicitAny: Math.min(Number(currentRatchet.maxExplicitAny ?? 0), nextRatchet.maxExplicitAny),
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
    writeFileSync(ratchetPath, JSON.stringify(ratchet, null, 2) + '\n', 'utf8');
    process.stdout.write(
      `✅ [arch-gate] 已生成棘轮基线 ${DEFAULT_RATCHET_REL}（cycles=${ratchet.maxCycles}, >${ratchet.maxFileLines}行=${Object.keys(ratchet.fileLineLimits).length}, any=${ratchet.maxExplicitAny}）\n`
    );
    return;
  }

  if (!existsSync(ratchetPath)) {
    process.stderr.write(`❌ [arch-gate] 缺少棘轮基线文件 ${DEFAULT_RATCHET_REL}，请先运行 node tools/check-arch.mjs --init-ratchet\n`);
    process.exitCode = 1;
    return;
  }

  const currentRatchet = JSON.parse(readFileSync(ratchetPath, 'utf8'));

  if (tightenMode) {
    const fresh = buildRatchetFromMetrics(metrics, currentRatchet);
    const tightened = tightenRatchet(currentRatchet, fresh);
    writeFileSync(ratchetPath, JSON.stringify(tightened, null, 2) + '\n', 'utf8');
    const result = evaluateArchitectureGate(metrics, tightened, rootDir);
    if (!result.ok) {
      for (const err of result.errors) process.stderr.write(`❌ ${err}\n`);
      process.exitCode = 1;
      return;
    }
    process.stdout.write(
      `✅ [arch-gate] 已收紧棘轮 ${DEFAULT_RATCHET_REL}（cycles=${tightened.maxCycles}, >${tightened.maxFileLines}行=${Object.keys(tightened.fileLineLimits).length}, any=${tightened.maxExplicitAny}）\n`
    );
    return;
  }

  const result = evaluateArchitectureGate(metrics, currentRatchet, rootDir);

  if (jsonMode) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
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
    `✅ [arch-gate] 架构门禁通过（src=${s.srcFiles}, runtime=${s.runtimeFiles}, native=${s.nativeFiles}, winApp=${s.winAppFiles}, winRust=${s.winRustFiles}, cycles=${s.cycles}/${s.maxCycles}, >${currentRatchet.maxFileLines}行=${s.oversizedFiles}, any=${s.explicitAny}/${s.maxExplicitAny}, barrel域=[${s.barrelDomains.join(',')}]）\n`
  );
  if (result.tightenHints.length > 0) {
    process.stdout.write(`💡 [arch-gate] 有 ${result.tightenHints.length} 项棘轮可收紧（运行 node tools/check-arch.mjs --tighten-ratchet）\n`);
  }
}

if (isDirectEntry(import.meta.url)) {
  main();
}
