import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectEntry } from '../lib/common.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DEFAULT_RATCHET_REL = 'tools/coverage-ratchet.json';

/**
 * 高风控核心域覆盖率测试矩阵（零外部依赖，直接基于 Node 22 原生 --experimental-test-coverage）。
 */
export const CORE_COVERAGE_SUITES = [
  {
    id: 'release-integrity',
    label: '发布与范围完整性',
    include: ['tools/release-integrity.mjs', 'tools/release-scope.mjs'],
    tests: ['test/release-contracts.test.mjs', 'test/release-gate-regressions.test.mjs'],
  },
  {
    id: 'gate-security',
    label: '领域安全红线与门禁内核',
    include: ['tools/gate/invariants.mjs', 'tools/gate/workflow-audit.mjs', 'tools/gate/dep-audit.mjs'],
    tests: ['test/gate-meta.test.mjs'],
  },
  {
    id: 'usage-ledger',
    label: 'SQLite 统一账本与迁移',
    include: ['dist/usage-ledger.js', 'dist/usage-ledger-protocol.js'],
    tests: ['test/persistence-migration.test.mjs', 'test/fix-usage-ledger.test.mjs'],
  },
];

/**
 * 解析 Node 22 `--experimental-test-coverage` 默认输出中的 `all files | line% | branch% | funcs%` 汇总行。
 */
export function parseNodeCoverageSummary(outputText) {
  const clean = String(outputText || '').replace(/\x1b\[[0-9;]*m/g, '');
  const m = /all files\s*\|\s*([0-9.]+)\s*\|\s*([0-9.]+)\s*\|\s*([0-9.]+)/i.exec(clean);
  if (!m) return null;
  return {
    linePct: Number(m[1]),
    branchPct: Number(m[2]),
    funcPct: Number(m[3]),
  };
}

export function measureCoreCoverage(rootDir = DEFAULT_ROOT) {
  const results = {};
  for (const suite of CORE_COVERAGE_SUITES) {
    const existingTests = suite.tests.filter((t) => existsSync(join(rootDir, t)));
    if (existingTests.length === 0) continue;
    const args = [
      '--test',
      '--experimental-test-coverage',
      ...suite.include.map((inc) => `--test-coverage-include=${inc}`),
      ...existingTests,
    ];
    let stdout = '';
    try {
      stdout = execFileSync(process.execPath, args, {
        cwd: rootDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 16e6,
      });
    } catch (err) {
      const detail = `${err?.stdout ?? ''}${err?.stderr ?? ''}`.trim();
      throw new Error(`核心域覆盖率测试失败 (${suite.id})：\n${detail.slice(-3000)}`);
    }
    const summary = parseNodeCoverageSummary(stdout);
    if (!summary) {
      throw new Error(`无法解析 Node 22 覆盖率汇总输出 (${suite.id})`);
    }
    results[suite.id] = {
      label: suite.label,
      linePct: summary.linePct,
      branchPct: summary.branchPct,
      funcPct: summary.funcPct,
    };
  }
  return results;
}

export function evaluateCoverageRatchet(measured, ratchet) {
  const errors = [];
  const tightenHints = [];
  const domains = ratchet?.domains ?? {};
  // 允许 1.0% 波动缓冲，避免无关重构行号微调误报，但拦截实质性覆盖率退化
  const tolerance = Number(ratchet?.tolerancePct ?? 1.0);

  for (const [id, actual] of Object.entries(measured)) {
    const floor = domains[id];
    if (!floor) continue;
    if (actual.linePct + tolerance < Number(floor.minLinePct ?? 0)) {
      errors.push(
        `核心域 [${id}] 行覆盖率退化：当前 ${actual.linePct.toFixed(1)}% < 棘轮下限 ${Number(floor.minLinePct).toFixed(1)}%（容差 ${tolerance}%）`,
      );
    }
    if (actual.branchPct + tolerance < Number(floor.minBranchPct ?? 0)) {
      errors.push(
        `核心域 [${id}] 分支覆盖率退化：当前 ${actual.branchPct.toFixed(1)}% < 棘轮下限 ${Number(floor.minBranchPct).toFixed(1)}%（容差 ${tolerance}%）`,
      );
    }
    if (actual.linePct >= Number(floor.minLinePct ?? 0) + 2) {
      tightenHints.push(`[${id}] 行覆盖率已升至 ${actual.linePct.toFixed(1)}%（基线 ${floor.minLinePct}%），可收紧`);
    }
  }

  return { ok: errors.length === 0, errors, tightenHints, measured };
}

function buildRatchetPayload(measured) {
  const domains = {};
  for (const [id, actual] of Object.entries(measured).sort((a, b) => a[0].localeCompare(b[0]))) {
    domains[id] = {
      label: actual.label,
      minLinePct: Math.floor(actual.linePct),
      minBranchPct: Math.floor(actual.branchPct),
    };
  }
  return { schemaVersion: 1, tolerancePct: 1.0, domains };
}

function main() {
  const argv = process.argv.slice(2);
  const rootDir = resolve(DEFAULT_ROOT);
  const ratchetPath = join(rootDir, DEFAULT_RATCHET_REL);
  const measured = measureCoreCoverage(rootDir);

  if (argv.includes('--init-ratchet')) {
    const payload = buildRatchetPayload(measured);
    writeFileSync(ratchetPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    process.stdout.write(`✅ [coverage-gate] 已生成高风险核心域覆盖率棘轮 ${DEFAULT_RATCHET_REL}\n`);
    return;
  }

  if (!existsSync(ratchetPath)) {
    process.stderr.write(`❌ [coverage-gate] 缺少 ${DEFAULT_RATCHET_REL}，请先运行 --init-ratchet\n`);
    process.exitCode = 1;
    return;
  }

  const current = JSON.parse(readFileSync(ratchetPath, 'utf8'));
  if (argv.includes('--tighten-ratchet')) {
    const next = { ...current, domains: { ...current.domains } };
    for (const [id, actual] of Object.entries(measured)) {
      const prev = current.domains?.[id];
      next.domains[id] = {
        label: actual.label,
        minLinePct: Math.max(Number(prev?.minLinePct ?? 0), Math.floor(actual.linePct)),
        minBranchPct: Math.max(Number(prev?.minBranchPct ?? 0), Math.floor(actual.branchPct)),
      };
    }
    writeFileSync(ratchetPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    process.stdout.write(`✅ [coverage-gate] 已收紧高风险核心域覆盖率棘轮 ${DEFAULT_RATCHET_REL}\n`);
    return;
  }

  const evaluated = evaluateCoverageRatchet(measured, current);
  if (!evaluated.ok) {
    process.stderr.write('❌ [coverage-gate] 核心域覆盖率棘轮未通过：\n');
    for (const err of evaluated.errors) process.stderr.write(`  • ${err}\n`);
    process.exitCode = 1;
    return;
  }

  const summary = Object.entries(measured)
    .map(([id, m]) => `${id}=${m.linePct.toFixed(1)}%/${m.branchPct.toFixed(1)}%`)
    .join(', ');
  process.stdout.write(`✅ [coverage-gate] 核心域覆盖率棘轮通过（${summary}）\n`);
}

if (isDirectEntry(import.meta.url)) {
  main();
}
