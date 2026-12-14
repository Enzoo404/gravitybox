import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyzeTypeScriptFile,
  buildRatchetFromMetrics,
  evaluateArchitectureGate,
  findBarrelBoundaryViolations,
  findStronglyConnectedComponents,
  scanArchitectureMetrics,
} from '../tools/check-arch.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));

test('check-arch: AST 精确区分真实 explicit any 与注释/字符串', () => {
  const srcSet = new Set(['src/a.ts', 'src/b.ts']);
  const code = [
    '// comment mentioning : any and as any',
    'import type { Foo } from "./b.js";',
    'const msg = "string with as any inside";',
    'export function fn(x: any): unknown { return x as any; }',
  ].join('\n');
  const info = analyzeTypeScriptFile('src/a.ts', code, srcSet);
  assert.equal(info.explicitAnyCount, 2);
  assert.deepEqual(info.imports, ['src/b.ts']);
  assert.equal(info.rawImports[0]?.isTypeOnly, true);
});

test('check-arch: Tarjan SCC 准确检出循环依赖', () => {
  const graph = new Map([
    ['src/a.ts', ['src/b.ts']],
    ['src/b.ts', ['src/c.ts']],
    ['src/c.ts', ['src/a.ts']],
    ['src/d.ts', ['src/e.ts']],
    ['src/e.ts', []],
  ]);
  const sccs = findStronglyConnectedComponents(graph);
  assert.deepEqual(sccs, [['src/a.ts', 'src/b.ts', 'src/c.ts']]);
});

test('check-arch: 域 Barrel 边界拦截越界深层导入并放行同域与 types.ts', () => {
  const rawImports = new Map([
    ['src/proxy.ts', [{ specifier: './proxy/url.js', target: 'src/proxy/url.ts', isTypeOnly: false }]],
    ['src/proxy/config.ts', [{ specifier: './url.js', target: 'src/proxy/url.ts', isTypeOnly: false }]],
    ['src/other.ts', [
      { specifier: './proxy/types.js', target: 'src/proxy/types.ts', isTypeOnly: true },
      { specifier: './proxy/transport.js', target: 'src/proxy/transport.ts', isTypeOnly: false },
    ]],
  ]);
  const violations = findBarrelBoundaryViolations(rawImports, ['proxy']);
  assert.equal(violations.length, 1);
  assert.equal(violations[0]?.from, 'src/other.ts');
  assert.equal(violations[0]?.to, 'src/proxy/transport.ts');
});

test('check-arch: 棘轮能拦截新增超行文件、any 增长与循环依赖增长', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-arch-gate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'src'), { recursive: true });
  await mkdir(join(dir, 'runtime'), { recursive: true });

  await writeFile(join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
  await writeFile(join(dir, 'src', 'b.ts'), 'import { a } from "./a.js";\nexport const b = a + 1;\n');
  const baseMetrics = scanArchitectureMetrics(dir);
  const ratchet = buildRatchetFromMetrics(baseMetrics);
  assert.equal(evaluateArchitectureGate(baseMetrics, ratchet, dir).ok, true);

  // 引入循环依赖 + any + 超 800 行
  await writeFile(
    join(dir, 'src', 'a.ts'),
    'import { b } from "./b.js";\nexport const a: any = b;\n' + '// pad\n'.repeat(810)
  );
  const brokenMetrics = scanArchitectureMetrics(dir);
  const res = evaluateArchitectureGate(brokenMetrics, ratchet, dir);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('循环依赖超限')));
  assert.ok(res.errors.some((e) => e.includes('超过行数上限')));
  assert.ok(res.errors.some((e) => e.includes('explicit any')));
});

test('check-arch: 当前仓库通过架构门禁与基线校验', async () => {
  const { readFile } = await import('node:fs/promises');
  const ratchet = JSON.parse(await readFile(join(REPO_ROOT, 'tools/arch-ratchet.json'), 'utf8'));
  const metrics = scanArchitectureMetrics(REPO_ROOT);
  const res = evaluateArchitectureGate(metrics, ratchet, REPO_ROOT);
  assert.equal(res.ok, true, res.errors.join('\n'));
});
