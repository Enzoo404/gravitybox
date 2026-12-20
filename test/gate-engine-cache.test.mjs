import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { computeGateInputHash, pruneGateCache, readGateCache, writeGateCache } from '../tools/gate/cache.mjs';
import { executeGateDag, readLastFailed, resolveDagSelection, writeLastFailed } from '../tools/gate/engine.mjs';
import { gateCacheDir, lastFailedPath } from '../tools/gate/paths.mjs';

async function makeSandbox(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

test('gate/engine: readLastFailed & writeLastFailed handle missing, valid, malformed, and non-array payloads', async (t) => {
  const root = await makeSandbox(t, 'gb-gate-lastfailed-');

  assert.deepEqual(await readLastFailed(root), { gateIds: [], testFiles: [] });

  await writeLastFailed(root, { gateIds: ['lint', 'unit'], testFiles: ['test/a.test.mjs'] });
  assert.deepEqual(await readLastFailed(root), {
    gateIds: ['lint', 'unit'],
    testFiles: ['test/a.test.mjs'],
  });

  await writeFile(lastFailedPath(root), '{broken-json', 'utf8');
  assert.deepEqual(await readLastFailed(root), { gateIds: [], testFiles: [] });

  await writeFile(lastFailedPath(root), JSON.stringify({ gateIds: 'not-array', testFiles: 42 }), 'utf8');
  assert.deepEqual(await readLastFailed(root), { gateIds: [], testFiles: [] });
});

test('gate/engine: resolveDagSelection expands transitive deps, deduplicates diamonds, and rejects unknown or cyclic graphs', () => {
  const allGates = [
    { id: 'base', dependsOn: [] },
    { id: 'left', dependsOn: ['base'] },
    { id: 'right', dependsOn: ['base'] },
    { id: 'top', dependsOn: ['left', 'right'] },
    { id: 'unused', dependsOn: [] },
  ];

  const selected = resolveDagSelection(allGates, ['top', 'left']);
  assert.deepEqual(
    selected.map((g) => g.id),
    ['base', 'left', 'right', 'top'],
  );

  assert.throws(() => resolveDagSelection(allGates, ['nonexistent']), /未知门禁 ID：nonexistent/);

  const cyclic = [
    { id: 'a', dependsOn: ['b'] },
    { id: 'b', dependsOn: ['c'] },
    { id: 'c', dependsOn: ['a'] },
  ];
  assert.throws(() => resolveDagSelection(cyclic, ['a']), /循环依赖/);
});

test('gate/cache: computeGateInputHash walks nested dirs, ignores skipped dirs, tracks missing files and extra salt', async (t) => {
  const root = await makeSandbox(t, 'gb-gate-hash-');
  await mkdir(join(root, 'src/nested'), { recursive: true });
  await mkdir(join(root, 'src/node_modules/pkg'), { recursive: true });
  await mkdir(join(root, 'src/.cache'), { recursive: true });
  await writeFile(join(root, 'src/a.ts'), 'export const a = 1;\n', 'utf8');
  await writeFile(join(root, 'src/nested/b.ts'), 'export const b = 2;\n', 'utf8');
  await writeFile(join(root, 'src/node_modules/pkg/ignored.js'), 'ignored\n', 'utf8');
  await writeFile(join(root, 'src/.cache/ignored.json'), '{}', 'utf8');

  const baseHash = await computeGateInputHash(root, {
    gateId: 'arch',
    files: ['./src\\a.ts', 'src/missing-file.ts'],
    dirs: ['./src/', 'nonexistent-dir'],
    extra: { mode: 'strict' },
  });

  // Mutating ignored dirs must not alter hash
  await writeFile(join(root, 'src/node_modules/pkg/ignored.js'), 'changed-ignored\n', 'utf8');
  await writeFile(join(root, 'src/.cache/ignored.json'), '{"changed":true}', 'utf8');
  const sameHash = await computeGateInputHash(root, {
    gateId: 'arch',
    files: ['src/a.ts', 'src/missing-file.ts'],
    dirs: ['src', 'nonexistent-dir'],
    extra: { mode: 'strict' },
  });
  assert.equal(sameHash, baseHash);

  // Extra salt change invalidates hash
  const diffExtraHash = await computeGateInputHash(root, {
    gateId: 'arch',
    files: ['src/a.ts', 'src/missing-file.ts'],
    dirs: ['src', 'nonexistent-dir'],
    extra: { mode: 'fast' },
  });
  assert.notEqual(diffExtraHash, baseHash);

  // Nested file mutation invalidates hash
  await writeFile(join(root, 'src/nested/b.ts'), 'export const b = 3;\n', 'utf8');
  const diffContentHash = await computeGateInputHash(root, {
    gateId: 'arch',
    files: ['src/a.ts', 'src/missing-file.ts'],
    dirs: ['src', 'nonexistent-dir'],
    extra: { mode: 'strict' },
  });
  assert.notEqual(diffContentHash, baseHash);
});

test('gate/cache: readGateCache rejects invalid entries and pruneGateCache deletes only expired json files', async (t) => {
  const root = await makeSandbox(t, 'gb-gate-prune-');

  // Missing cache directory is a safe no-op
  assert.deepEqual(await pruneGateCache(root), { removed: 0 });
  assert.equal(await readGateCache(root, 'unit', 'hash-missing'), null);

  const entryPath = await writeGateCache(root, 'unit/core', 'hash-ok', {
    durationMs: 123,
    summary: 'all green',
    metadata: { suite: 'unit' },
  });
  const loaded = await readGateCache(root, 'unit/core', 'hash-ok');
  assert.equal(loaded?.ok, true);
  assert.equal(loaded?.summary, 'all green');

  // Corrupt schema / hash / ok flag / invalid JSON
  const parsed = JSON.parse(await readFile(entryPath, 'utf8'));
  await writeFile(entryPath, JSON.stringify({ ...parsed, schemaVersion: 999 }), 'utf8');
  assert.equal(await readGateCache(root, 'unit/core', 'hash-ok'), null);

  await writeFile(entryPath, JSON.stringify({ ...parsed, inputHash: 'wrong-hash' }), 'utf8');
  assert.equal(await readGateCache(root, 'unit/core', 'hash-ok'), null);

  await writeFile(entryPath, JSON.stringify({ ...parsed, ok: false }), 'utf8');
  assert.equal(await readGateCache(root, 'unit/core', 'hash-ok'), null);

  await writeFile(entryPath, '{not-json', 'utf8');
  assert.equal(await readGateCache(root, 'unit/core', 'hash-ok'), null);

  // Prepare expired json, fresh json, and expired non-json
  const oldJson = await writeGateCache(root, 'lint', 'old-hash');
  const freshJson = await writeGateCache(root, 'lint', 'fresh-hash');
  const oldTxt = join(gateCacheDir(root), 'lint', 'keep.txt');
  await writeFile(oldTxt, 'keep me', 'utf8');

  const thirtyDaysAgo = new Date(Date.now() - 30 * 86_400_000);
  await utimes(oldJson, thirtyDaysAgo, thirtyDaysAgo);
  await utimes(oldTxt, thirtyDaysAgo, thirtyDaysAgo);

  const pruned = await pruneGateCache(root, { maxAgeDays: 14 });
  assert.equal(pruned.removed, 1);
  assert.equal(existsSync(oldJson), false);
  assert.equal(existsSync(freshJson), true);
  assert.equal(existsSync(oldTxt), true);
});

test('gate/engine: executeGateDag handles explain, when-skip, caching, noCache, sarifRuns, exclusiveSlot, failedFirst, failFast, and blocked dependents', async (t) => {
  const root = await makeSandbox(t, 'gb-gate-dag-');
  await writeFile(join(root, 'input.txt'), 'v1', 'utf8');

  let cacheableRuns = 0;
  const baseGates = [
    {
      id: 'skip-bool',
      label: 'Skip Bool',
      when: () => false,
      run: () => {
        throw new Error('must not run');
      },
    },
    {
      id: 'skip-obj',
      label: 'Skip Obj',
      when: () => ({ run: false, reason: 'docs only' }),
      run: () => {
        throw new Error('must not run');
      },
    },
    {
      id: 'cached-gate',
      label: 'Cached Gate',
      cacheable: true,
      inputs: () => ({ files: ['input.txt'] }),
      run: async () => {
        cacheableRuns += 1;
        return { note: 'computed', sarifRun: { tool: { driver: { name: 'cached-gate' } }, results: [] } };
      },
    },
    {
      id: 'plain-gate',
      label: 'Plain Gate',
      dependsOn: ['cached-gate'],
      run: async () => ({ note: 'ok' }),
    },
  ];

  // Explain before cache population
  const explainCold = await executeGateDag({ root, gates: baseGates, context: {}, explain: true });
  assert.equal(explainCold.ok, true);
  assert.equal(explainCold.explain, true);
  assert.deepEqual(
    explainCold.plan.map((p) => [p.id, p.action]),
    [
      ['skip-bool', 'skip'],
      ['skip-obj', 'skip'],
      ['cached-gate', 'run'],
      ['plain-gate', 'run'],
    ],
  );
  assert.equal(cacheableRuns, 0);

  // First real execution populates cache and collects SARIF
  const run1 = await executeGateDag({ root, gates: baseGates, context: {} });
  assert.equal(run1.ok, true);
  assert.equal(cacheableRuns, 1);
  assert.equal(run1.sarifRuns.length, 1);
  assert.equal(run1.results.find((r) => r.id === 'skip-obj')?.note, 'docs only');

  // Explain after cache population sees cache-hit
  const explainWarm = await executeGateDag({ root, gates: baseGates, context: {}, explain: true });
  assert.equal(explainWarm.plan.find((p) => p.id === 'cached-gate')?.action, 'cache-hit');

  // Second execution hits cache without re-running gate
  const run2 = await executeGateDag({ root, gates: baseGates, context: {} });
  assert.equal(run2.ok, true);
  assert.equal(cacheableRuns, 1);
  assert.equal(run2.results.find((r) => r.id === 'cached-gate')?.status, 'cached');

  // noCache forces re-run
  const run3 = await executeGateDag({ root, gates: baseGates, context: {}, noCache: true });
  assert.equal(run3.ok, true);
  assert.equal(cacheableRuns, 2);

  // exclusiveSlot mutual exclusion + failedFirst ordering
  await writeLastFailed(root, { gateIds: ['slot-b'], testFiles: [] });
  let inSlot = 0;
  let maxInSlot = 0;
  const startOrder = [];
  const slotGates = [
    {
      id: 'slot-a',
      priority: 10,
      exclusiveSlot: 'swiftc',
      run: async () => {
        startOrder.push('slot-a');
        inSlot += 1;
        maxInSlot = Math.max(maxInSlot, inSlot);
        await new Promise((r) => setTimeout(r, 25));
        inSlot -= 1;
        return { note: 'a' };
      },
    },
    {
      id: 'slot-b',
      priority: 90,
      exclusiveSlot: 'swiftc',
      run: async () => {
        startOrder.push('slot-b');
        inSlot += 1;
        maxInSlot = Math.max(maxInSlot, inSlot);
        await new Promise((r) => setTimeout(r, 25));
        inSlot -= 1;
        return { note: 'b' };
      },
    },
  ];
  const slotRes = await executeGateDag({
    root,
    gates: slotGates,
    context: {},
    failedFirst: true,
    maxConcurrency: 4,
  });
  assert.equal(slotRes.ok, true);
  assert.equal(maxInSlot, 1, 'exclusiveSlot gates must never overlap');
  assert.equal(startOrder[0], 'slot-b', 'failedFirst should schedule previously failed gate first');

  // Upstream failure blocks downstream, collects error sarifRun, and persists failedGate
  const failGates = [
    {
      id: 'upstream',
      run: async () => {
        const err = new Error('boom-upstream');
        err.sarifRun = { tool: { driver: { name: 'upstream' } }, results: [{ ruleId: 'R1' }] };
        throw err;
      },
    },
    {
      id: 'downstream',
      dependsOn: ['upstream'],
      run: async () => ({ note: 'should never run' }),
    },
  ];
  const failRes = await executeGateDag({ root, gates: failGates, context: {}, maxConcurrency: 2 });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.failedGate?.id, 'upstream');
  assert.equal(failRes.sarifRuns.length, 1);
  assert.equal(failRes.results.find((r) => r.id === 'downstream')?.status, 'skipped');
  assert.deepEqual((await readLastFailed(root)).gateIds, ['upstream']);

  // failFast prevents unstarted queued gates from running once a failure happens
  let lateStarted = false;
  const failFastGates = [
    {
      id: 'fast-fail',
      priority: 1,
      run: async () => {
        throw new Error('instant fail');
      },
    },
    {
      id: 'queued-later',
      priority: 2,
      run: async () => {
        lateStarted = true;
        return { note: 'late' };
      },
    },
  ];
  const ffRes = await executeGateDag({
    root,
    gates: failFastGates,
    context: {},
    failFast: true,
    maxConcurrency: 1,
  });
  assert.equal(ffRes.ok, false);
  assert.equal(lateStarted, false, 'failFast must abort before starting subsequent queued gates');
});
