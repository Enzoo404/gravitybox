import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  USAGE_LEDGER_CANCELLABLE_READ_OPERATIONS,
  USAGE_LEDGER_LEASELESS_READ_OPERATIONS,
  USAGE_LEDGER_LONG_TIMEOUT_OPERATIONS,
} from '../dist/usage-ledger-protocol.js';
import {
  analyzeTypeScriptFile,
  buildRatchetFromMetrics,
  evaluateArchitectureGate,
  findBarrelBoundaryViolations,
  findStronglyConnectedComponents,
  scanArchitectureMetrics,
  tightenRatchet,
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
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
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

test('batch1 架构与可靠性静态契约：切断层间倒挂、死代码清理与运行时卫生', () => {
  const readSrc = (rel) => readFileSync(join(REPO_ROOT, rel), 'utf8');

  assert.doesNotMatch(readSrc('src/ssh-context.ts'), /from\s+['"]\.\/dictionary\.js['"]/);
  assert.doesNotMatch(readSrc('src/release-update-checker.ts'), /from\s+['"]\.\/ipc\/utils\.js['"]/);
  assert.doesNotMatch(readSrc('src/release-update-downloader.ts'), /from\s+['"]\.\/ipc\/utils\.js['"]/);
  assert.doesNotMatch(readSrc('src/upstream/trajectory-mapper.ts'), /from\s+['"]\.\.\/hud\/cortex-status\.js['"]/);
  assert.doesNotMatch(readSrc('src/background-schedulers.ts'), /from\s+['"]\.\/ipc\/context\.js['"]/);

  assert.equal(existsSync(join(REPO_ROOT, 'src/poster/totems.ts')), false);
  assert.doesNotMatch(readSrc('src/poster/primitives.ts'), /function\s+renderGlassRect\b/);

  assert.match(readSrc('src/bootstrap/ipc-server.ts'), /'maintenance_smart_clear'/);
  assert.match(readSrc('src/main.ts'), /cancelReleaseUpdateDownloadIfLoaded\(\)/);
  assert.match(readSrc('src/ipc/handlers/read-system.ts'), /defaultReleaseUpdateDownloader\.cancelDownload\(\)/);
  assert.match(readSrc('src/sqlite/summaries-lookup.ts'), /INTERRUPTED/);

  assert.match(readSrc('src/controller/cdp-session-manager.ts'), /__GRAVITYBOX_OBS_FOCUS_DISPOSE__/);
  assert.match(readSrc('runtime/hud-bootstrap.js'), /__GRAVITYBOX_OBS_FOCUS_DISPOSE__/);
  assert.match(readSrc('runtime/hud-bootstrap.js'), /document\.hidden/);
});

test('batch2 架构契约：强类型 Worker 协议集合一致性与模块收敛接线', () => {
  for (const op of USAGE_LEDGER_LEASELESS_READ_OPERATIONS) {
    assert.equal(USAGE_LEDGER_CANCELLABLE_READ_OPERATIONS.has(op), true, `${op} 应包含在可取消只读集合中`);
  }
  assert.equal(USAGE_LEDGER_LONG_TIMEOUT_OPERATIONS.has('save'), true);
  assert.equal(USAGE_LEDGER_LONG_TIMEOUT_OPERATIONS.has('aggregate'), true);

  const readSrc = (rel) => readFileSync(join(REPO_ROOT, rel), 'utf8');
  assert.match(readSrc('src/usage/manager-ledger-sync.ts'), /from '\.\.\/usage-event-merge\.js'/);
  assert.match(readSrc('src/usage/worker-ops-save.ts'), /from '\.\.\/usage-event-merge\.js'/);
  assert.match(readSrc('src/usage/report-builder.ts'), /from '\.\.\/usage-summary-builder\.js'/);
  assert.match(readSrc('src/usage/aggregate-ledger.ts'), /from '\.\.\/usage-summary-builder\.js'/);
  assert.match(readSrc('src/accounts.ts'), /mergeLiveQuotaSnapshot/);
  assert.match(readSrc('src/hud/metrics-engine.ts'), /from '\.\.\/upstream\/generation-step-linker\.js'/);
  assert.match(readSrc('src/upstream/trajectory-mapper.ts'), /from '\.\/generation-step-linker\.js'/);
  assert.match(readSrc('src/usage-ledger.ts'), /from '\.\.\/usage-ledger-protocol\.js'|from '\.\/usage-ledger-protocol\.js'/);
  assert.match(readSrc('src/usage-ledger-worker.ts'), /from '\.\/usage-ledger-protocol\.js'/);
});

test('Phase 1A 性能契约：IPC 路由器按需懒加载冷门域，空账本只读操作零 Worker 启动', async (t) => {
  const readSrc = (rel) => readFileSync(join(REPO_ROOT, rel), 'utf8');
  const routerSrc = readSrc('src/ipc/router.ts');
  assert.doesNotMatch(routerSrc, /^import\s+.*from\s+['"]\.\/handlers\/read-insights\.js['"]/m);
  assert.doesNotMatch(routerSrc, /^import\s+.*from\s+['"]\.\/handlers\/write-accounts\.js['"]/m);
  assert.doesNotMatch(routerSrc, /^import\s+.*from\s+['"]\.\/handlers\/write-system\.js['"]/m);

  const { UsageLedger } = await import('../dist/usage-ledger.js');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'gb-empty-ledger-fastpath-'));
  const ledger = new UsageLedger(dir);
  t.after(async () => {
    await ledger.close().catch(() => {});
  });
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  assert.equal(await ledger.count(), 0);
  assert.deepEqual(await ledger.load(), []);
  assert.deepEqual(await ledger.receipts(), {});
  assert.deepEqual(await ledger.localSourceReceipts(), {});
  assert.deepEqual(await ledger.locks(), {});
  assert.deepEqual(await ledger.loadQuotaCycleSnapshots(), []);
  assert.deepEqual(await ledger.ledgerState(), {
    exists: false,
    instanceId: null,
    maxSeq: 0,
    rateRevision: 0,
    eventsCount: 0,
    localSourceReceipts: {},
  });
  // 验证上述只读查询全程零 Worker 启动
  assert.equal(ledger.worker, null);
});

test('Phase 2A 门禁契约：全栈棘轮覆盖 Swift/React/Rust 超行拦截，且 native-build 支持递归子目录', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-fullstack-arch-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  await mkdir(join(dir, 'src'), { recursive: true });
  await mkdir(join(dir, 'runtime'), { recursive: true });
  await mkdir(join(dir, 'native', 'Core'), { recursive: true });
  await mkdir(join(dir, 'windows', 'app', 'src', 'pages'), { recursive: true });
  await mkdir(join(dir, 'windows', 'app', 'src-tauri', 'src'), { recursive: true });

  await writeFile(join(dir, 'native', 'Root.swift'), 'struct Root {}\n');
  await writeFile(join(dir, 'native', 'Core', 'Sub.swift'), 'struct Sub {}\n');
  await writeFile(join(dir, 'windows', 'app', 'src', 'pages', 'Demo.tsx'), 'export const Demo = () => null;\n');
  await writeFile(join(dir, 'windows', 'app', 'src-tauri', 'src', 'mod.rs'), 'pub fn ok() {}\n');

  const { collectNativeSwiftSources } = await import('../tools/native-build.mjs');
  const swiftFiles = await collectNativeSwiftSources(dir);
  assert.deepEqual(swiftFiles.map((s) => s.rel), ['Core/Sub.swift', 'Root.swift']);

  const baseMetrics = scanArchitectureMetrics(dir);
  const ratchet = buildRatchetFromMetrics(baseMetrics);
  assert.equal(evaluateArchitectureGate(baseMetrics, ratchet, dir).ok, true);

  await writeFile(join(dir, 'native', 'Core', 'Sub.swift'), '// line\n'.repeat(810));
  await writeFile(join(dir, 'windows', 'app', 'src', 'pages', 'Demo.tsx'), '// line\n'.repeat(810));
  await writeFile(join(dir, 'windows', 'app', 'src-tauri', 'src', 'mod.rs'), '// line\n'.repeat(810));

  const broken = scanArchitectureMetrics(dir);
  const res = evaluateArchitectureGate(broken, ratchet, dir);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('native/Core/Sub.swift')));
  assert.ok(res.errors.some((e) => e.includes('windows/app/src/pages/Demo.tsx')));
  assert.ok(res.errors.some((e) => e.includes('windows/app/src-tauri/src/mod.rs')));
});

test('check-arch: arch/i18n-unused-keys 拦截死键并放行动态前缀与 .win 平台后缀', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-i18n-unused-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  await mkdir(join(dir, 'src'), { recursive: true });
  await mkdir(join(dir, 'assets', 'i18n'), { recursive: true });

  await writeFile(
    join(dir, 'src', 'app.ts'),
    "export const msg = ['live.key', 'platform.msg'];\n",
  );

  const writeBundles = async (appEntries, backendEntries) => {
    const en = { meta: { code: 'en' }, app: appEntries, backend: backendEntries, hud: {} };
    const zh = { meta: { code: 'zh-Hans' }, app: appEntries, backend: backendEntries, hud: {} };
    await writeFile(join(dir, 'assets', 'i18n', 'en.json'), JSON.stringify(en, null, 2));
    await writeFile(join(dir, 'assets', 'i18n', 'zh-Hans.json'), JSON.stringify(zh, null, 2));
  };

  // 1. 静态引用 + .win 平台后缀 + 注册动态前缀 => 通过
  await writeBundles(
    { 'live.key': 'Live', 'usage.custom.common.today': 'Today' },
    { 'platform.msg': 'Base', 'platform.msg.win': 'Win', 'annual_report.month.01': 'Jan' },
  );
  const baseMetrics = scanArchitectureMetrics(dir);
  const ratchet = {
    ...buildRatchetFromMetrics(baseMetrics),
    checkI18nUnusedKeys: true,
    i18nDynamicPrefixes: ['usage.custom.common.', 'annual_report.month.'],
    i18nPlatformSuffixes: ['.win'],
    i18nAllowedKeys: [],
  };
  const passRes = evaluateArchitectureGate(baseMetrics, ratchet, dir);
  assert.equal(passRes.ok, true, passRes.errors.join('\n'));
  assert.equal(passRes.summary.i18nUnusedViolations, 0);

  // 2. 注入未引用死键（含同名长键前缀 'live'，验证不会因裸子串误放行）=> 触发 arch/i18n-unused-keys
  await writeBundles(
    { 'live.key': 'Live', live: 'Short Prefix Dead', 'usage.custom.common.today': 'Today', 'orphan.dead.key': 'Dead' },
    { 'platform.msg': 'Base', 'platform.msg.win': 'Win', 'annual_report.month.01': 'Jan' },
  );
  const deadMetrics = scanArchitectureMetrics(dir);
  const failRes = evaluateArchitectureGate(deadMetrics, ratchet, dir);
  assert.equal(failRes.ok, false);
  assert.equal(failRes.summary.i18nUnusedViolations, 2);
  assert.ok(
    failRes.findings.some((f) => f.ruleId === 'arch/i18n-unused-keys' && f.message.includes('app.orphan.dead.key')),
    `expected arch/i18n-unused-keys finding, got: ${JSON.stringify(failRes.findings)}`,
  );
  assert.ok(
    failRes.findings.some((f) => f.ruleId === 'arch/i18n-unused-keys' && f.message.includes('app.live')),
    `expected prefix dead key app.live to be caught, got: ${JSON.stringify(failRes.findings)}`,
  );

  // 3. 将前缀与短键加入白名单后 => 再次通过
  const allowRes = evaluateArchitectureGate(deadMetrics, {
    ...ratchet,
    i18nDynamicPrefixes: [...ratchet.i18nDynamicPrefixes, 'orphan.dead.'],
    i18nAllowedKeys: ['live'],
  }, dir);
  assert.equal(allowRes.ok, true, allowRes.errors.join('\n'));
  assert.equal(allowRes.summary.i18nUnusedViolations, 0);
});

test('check-arch: evaluateArchitectureGate 对非数值或负数棘轮上限 fail-closed，不因 NaN 静默放行', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-arch-invalid-ratchet-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'src', 'a.ts'), "import { b } from './b.js';\nexport const a: any = b;\n");
  await writeFile(join(dir, 'src', 'b.ts'), "import { a } from './a.js';\nexport const b = a;\n");
  const metrics = scanArchitectureMetrics(dir);

  for (const badRatchet of [
    null,
    { maxCycles: '0', maxFileLines: 800, maxExplicitAny: 0, fileLineLimits: {}, explicitAnyLimits: {} },
    { maxCycles: 0, maxFileLines: '800px', maxExplicitAny: 0, fileLineLimits: {}, explicitAnyLimits: {} },
    { maxCycles: 0, maxFileLines: 800, maxExplicitAny: Number.NaN, fileLineLimits: {}, explicitAnyLimits: {} },
    { maxCycles: 0, maxFileLines: 800, maxExplicitAny: -1, fileLineLimits: {}, explicitAnyLimits: {} },
    { maxCycles: 0, maxFileLines: 800, maxExplicitAny: 0, fileLineLimits: { 'src/a.ts': 'bad' }, explicitAnyLimits: {} },
    { maxCycles: 0, maxFileLines: 800, maxExplicitAny: 0, fileLineLimits: [], explicitAnyLimits: {} },
    { maxCycles: 0, maxFileLines: 800, maxExplicitAny: 0, fileLineLimits: {}, explicitAnyLimits: { 'src/a.ts': null } },
  ]) {
    const res = evaluateArchitectureGate(metrics, badRatchet, dir);
    assert.equal(res.ok, false, `invalid ratchet ${JSON.stringify(badRatchet)} must fail closed`);
    assert.ok(
      res.findings.some((f) => f.ruleId === 'arch/invalid-ratchet'),
      `expected arch/invalid-ratchet finding for ${JSON.stringify(badRatchet)}, got ${JSON.stringify(res.findings)}`,
    );
  }
});

test('check-arch: tightenRatchet 仅向下收紧上限，绝不放松既有棘轮', () => {
  const current = {
    schemaVersion: 2,
    maxFileLines: 800,
    maxCycles: 2,
    maxExplicitAny: 5,
    fileLineLimits: { 'src/a.ts': 900, 'src/b.ts': 850 },
    explicitAnyLimits: { 'src/a.ts': 3, 'src/b.ts': 2 },
  };
  const next = {
    schemaVersion: 2,
    maxFileLines: 800,
    maxCycles: 0,
    maxExplicitAny: 1,
    fileLineLimits: { 'src/a.ts': 840, 'src/c.ts': 820 },
    explicitAnyLimits: { 'src/a.ts': 1 },
  };
  const tightened = tightenRatchet(current, next);
  assert.equal(tightened.maxCycles, 0);
  assert.equal(tightened.maxExplicitAny, 1);
  assert.deepEqual(tightened.fileLineLimits, { 'src/a.ts': 840 });
  assert.deepEqual(tightened.explicitAnyLimits, { 'src/a.ts': 1 });
});
