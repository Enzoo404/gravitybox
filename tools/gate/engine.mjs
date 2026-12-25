import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import { dirname } from 'node:path';
import { computeGateInputHash, readGateCache, writeGateCache } from './cache.mjs';
import { lastFailedPath } from './paths.mjs';
import { formatDuration } from './reporter.mjs';

export async function readLastFailed(root) {
  const filePath = lastFailedPath(root);
  if (!existsSync(filePath)) return { gateIds: [], testFiles: [] };
  try {
    const parsed = JSON.parse(await readFile(filePath, 'utf8'));
    return {
      gateIds: Array.isArray(parsed?.gateIds) ? parsed.gateIds : [],
      testFiles: Array.isArray(parsed?.testFiles) ? parsed.testFiles : [],
    };
  } catch {
    return { gateIds: [], testFiles: [] };
  }
}

export async function writeLastFailed(root, { gateIds = [], testFiles = [] }) {
  const filePath = lastFailedPath(root);
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(
    filePath,
    `${JSON.stringify({ at: new Date().toISOString(), gateIds, testFiles }, null, 2)}\n`,
    'utf8',
  );
}

/**
 * 校验并展开 DAG 依赖闭包，确保选中门禁所需前置节点自动补齐且无循环依赖。
 */
export function resolveDagSelection(allGates, requestedIds) {
  const byId = new Map(allGates.map((g) => [g.id, g]));
  const selected = new Set();

  function addWithDeps(id, stack) {
    if (stack.has(id)) {
      throw new Error(`门禁 DAG 存在循环依赖：${[...stack, id].join(' -> ')}`);
    }
    const gate = byId.get(id);
    if (!gate) {
      throw new Error(`未知门禁 ID：${id}`);
    }
    if (selected.has(id)) return;
    stack.add(id);
    for (const dep of gate.dependsOn ?? []) {
      addWithDeps(dep, stack);
    }
    stack.delete(id);
    selected.add(id);
  }

  for (const id of requestedIds) {
    addWithDeps(id, new Set());
  }

  return allGates.filter((g) => selected.has(g.id));
}

/**
 * 拓扑 DAG 并行调度引擎：
 * - 支持重编译/独占资源槽（`exclusiveSlot`，如 `swiftc` 互斥，避免低核 runner 争锁）
 * - 支持确定性内容寻址缓存（`--no-cache` 或 `release` 强制关闭）
 * - 支持 `--failed-first`（上次失败节点优先起跑）与 `--explain`（零执行干跑预演）
 */
export async function executeGateDag({
  root,
  gates,
  context,
  noCache = false,
  failedFirst = false,
  explain = false,
  failFast = false,
  quiet = false,
  maxConcurrency = Math.max(2, Math.min(8, cpus().length || 4)),
}) {
  const lastFailed = failedFirst ? await readLastFailed(root) : { gateIds: [], testFiles: [] };
  const prioritySet = new Set(lastFailed.gateIds);

  const byId = new Map(gates.map((g) => [g.id, g]));
  const state = new Map();
  const results = [];
  const sarifRuns = [];

  for (const gate of gates) {
    state.set(gate.id, 'pending');
  }

  async function evaluatePlanForGate(gate) {
    if (typeof gate.when === 'function') {
      const decision = await gate.when(context);
      if (decision === false) return { skip: true, reason: '条件未命中' };
      if (typeof decision === 'object' && decision && decision.run === false) {
        return { skip: true, reason: decision.reason || '条件未命中' };
      }
    }
    let inputHash = null;
    let cachedEntry = null;
    if (gate.cacheable && !noCache && typeof gate.inputs === 'function') {
      const spec = await gate.inputs(context);
      if (spec) {
        inputHash = await computeGateInputHash(root, { gateId: gate.id, ...spec });
        cachedEntry = await readGateCache(root, gate.id, inputHash);
      }
    }
    return { skip: false, inputHash, cachedEntry };
  }

  if (explain) {
    const plan = [];
    for (const gate of gates) {
      const evalRes = await evaluatePlanForGate(gate);
      plan.push({
        id: gate.id,
        label: gate.label || gate.id,
        dependsOn: gate.dependsOn ?? [],
        exclusiveSlot: gate.exclusiveSlot ?? null,
        action: evalRes.skip ? 'skip' : evalRes.cachedEntry ? 'cache-hit' : 'run',
        reason: evalRes.skip
          ? evalRes.reason
          : evalRes.cachedEntry
            ? `缓存命中 (${evalRes.inputHash?.slice(0, 12)})`
            : noCache
              ? '已禁用缓存（强制重跑）'
              : gate.cacheable
                ? '缓存未命中'
                : '非缓存门禁',
      });
    }
    return { ok: true, explain: true, plan, results: [], sarifRuns: [], failedGate: null };
  }

  let activeCount = 0;
  const activeSlots = new Set();
  let aborted = false;
  let failedGate = null;

  function readyGates() {
    let changed;
    do {
      changed = false;
      for (const gate of gates) {
        if (state.get(gate.id) !== 'pending') continue;
        const deps = gate.dependsOn ?? [];
        if (deps.some((d) => state.get(d) === 'failed' || state.get(d) === 'blocked')) {
          state.set(gate.id, 'blocked');
          results.push({
            id: gate.id,
            label: gate.label || gate.id,
            status: 'skipped',
            durationMs: 0,
            cacheable: Boolean(gate.cacheable),
            note: '前置依赖失败，已跳过',
          });
          changed = true;
        }
      }
    } while (changed);

    const candidates = [];
    for (const gate of gates) {
      if (state.get(gate.id) !== 'pending') continue;
      const deps = gate.dependsOn ?? [];
      if (!deps.every((d) => state.get(d) === 'done')) continue;
      if (gate.exclusiveSlot && activeSlots.has(gate.exclusiveSlot)) continue;
      candidates.push(gate);
    }
    candidates.sort((a, b) => {
      const aPri = prioritySet.has(a.id) ? 0 : 1;
      const bPri = prioritySet.has(b.id) ? 0 : 1;
      if (aPri !== bPri) return aPri - bPri;
      return (a.priority ?? 50) - (b.priority ?? 50);
    });
    return candidates;
  }

  await new Promise((resolveDone) => {
    function pump() {
      if (aborted && activeCount === 0) {
        resolveDone();
        return;
      }
      while (!aborted && activeCount < maxConcurrency) {
        const ready = readyGates();
        if (ready.length === 0) break;
        const gate = ready[0];
        state.set(gate.id, 'running');
        activeCount += 1;
        if (gate.exclusiveSlot) activeSlots.add(gate.exclusiveSlot);

        (async () => {
          const started = performance.now();
          try {
            const evalRes = await evaluatePlanForGate(gate);
            if (evalRes.skip) {
              state.set(gate.id, 'done');
              results.push({
                id: gate.id,
                label: gate.label || gate.id,
                status: 'skipped',
                durationMs: 0,
                cacheable: Boolean(gate.cacheable),
                note: evalRes.reason,
              });
              return;
            }
            if (evalRes.cachedEntry) {
              state.set(gate.id, 'done');
              const note = `缓存命中 (${evalRes.inputHash.slice(0, 10)})`;
              if (!quiet) process.stdout.write(`⚡ [gate] ${gate.id}：${note}\n`);
              results.push({
                id: gate.id,
                label: gate.label || gate.id,
                status: 'cached',
                durationMs: 0,
                cacheable: true,
                note,
              });
              return;
            }

            if (!quiet) process.stdout.write(`▶ [gate] 开始：${gate.id}${gate.label ? ` (${gate.label})` : ''}\n`);
            const outcome = await gate.run(context);
            const durationMs = performance.now() - started;
            if (outcome?.sarifRun) sarifRuns.push(outcome.sarifRun);

            if (gate.cacheable && !noCache && evalRes.inputHash) {
              await writeGateCache(root, gate.id, evalRes.inputHash, {
                durationMs,
                summary: outcome?.note || '',
              });
            }
            state.set(gate.id, 'done');
            if (!quiet) process.stdout.write(`✅ [gate] 通过：${gate.id}（${formatDuration(durationMs)}）\n`);
            results.push({
              id: gate.id,
              label: gate.label || gate.id,
              status: 'passed',
              durationMs,
              cacheable: Boolean(gate.cacheable),
              note: outcome?.note || '',
            });
          } catch (error) {
            const durationMs = performance.now() - started;
            const detail = String(error?.detail ?? error?.stdout ?? '') + String(error?.stderr ?? '');
            state.set(gate.id, 'failed');
            if (!quiet) {
              process.stderr.write(
                `❌ [gate] 失败：${gate.id}（${formatDuration(durationMs)}）：${error?.message ?? error}\n`,
              );
            }
            if (error?.sarifRun) sarifRuns.push(error.sarifRun);
            const failureRecord = {
              id: gate.id,
              label: gate.label || gate.id,
              status: 'failed',
              durationMs,
              cacheable: Boolean(gate.cacheable),
              note: error?.message ?? String(error),
              detail: detail || error?.stack || String(error),
              error,
            };
            results.push(failureRecord);
            if (!failedGate) failedGate = failureRecord;
            if (failFast) aborted = true;
          } finally {
            activeCount -= 1;
            if (gate.exclusiveSlot) activeSlots.delete(gate.exclusiveSlot);
            pump();
          }
        })();
      }

      const allSettled = [...state.values()].every((s) => s === 'done' || s === 'failed' || s === 'blocked');
      if ((allSettled || aborted) && activeCount === 0) {
        resolveDone();
      }
    }

    pump();
  });

  const failedIds = results.filter((r) => r.status === 'failed').map((r) => r.id);
  const orderedResults = gates.map((g) => results.find((r) => r.id === g.id)).filter(Boolean);
  const diskLastFailed = await readLastFailed(root);
  const unitTestsResult = orderedResults.find((r) => r.id === 'unit-tests');
  const unitTestsPassed = unitTestsResult?.status === 'passed' || unitTestsResult?.status === 'cached';
  const preservedTestFiles = unitTestsPassed ? [] : diskLastFailed.testFiles;
  await writeLastFailed(root, { gateIds: failedIds, testFiles: preservedTestFiles });

  return {
    ok: failedIds.length === 0,
    explain: false,
    results: orderedResults,
    sarifRuns,
    failedGate,
    byId,
  };
}
