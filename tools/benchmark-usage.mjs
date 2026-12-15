import { mkdtemp, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance, monitorEventLoopDelay } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { UsageLedger } from '../dist/usage-ledger.js';
import { UsageStatsManager } from '../dist/usage.js';
import { parseCustomTimeRange } from '../dist/usage-speed.js';

export function parseBenchmarkArgs(argv = process.argv.slice(2)) {
  const counts = [];
  let outPath = null;
  let scenario = 'default';
  let highCollision = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--high-collision') {
      highCollision = true;
      continue;
    }
    if (arg === '--out') {
      const next = argv[i + 1];
      if (next === undefined || next === '' || next.startsWith('--')) {
        throw new Error('参数 --out 缺少有效输出路径');
      }
      outPath = next;
      i += 1;
      continue;
    }
    if (arg.startsWith('--out=')) {
      const val = arg.slice('--out='.length);
      if (!val || val.startsWith('--')) {
        throw new Error('参数 --out 缺少有效输出路径');
      }
      outPath = val;
      continue;
    }
    if (arg === '--scenario') {
      const next = argv[i + 1];
      if (!next || !['default', 'realistic'].includes(next)) {
        throw new Error('参数 --scenario 仅支持 default 或 realistic');
      }
      scenario = next;
      i += 1;
      continue;
    }
    if (arg.startsWith('--scenario=')) {
      const val = arg.slice('--scenario='.length);
      if (!['default', 'realistic'].includes(val)) {
        throw new Error('参数 --scenario 仅支持 default 或 realistic');
      }
      scenario = val;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new Error(`不支持的参数：${arg}`);
    }
    if (/^\d+$/.test(arg)) {
      const parsed = Number(arg);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new Error(`无效的压测条数：${arg}`);
      }
      counts.push(parsed);
      continue;
    }
    throw new Error(`无效的参数：${arg}`);
  }
  if (!counts.length) counts.push(10000, 100000, 1000000);
  const parsed = scenario === 'default' ? { counts, outPath } : { counts, outPath, scenario };
  return highCollision ? { ...parsed, highCollision: true } : parsed;
}

async function main() {
  const { counts, outPath, scenario = 'default', highCollision = false } = parseBenchmarkArgs(process.argv.slice(2));
  const results = [];
  for (const count of counts) {
    const directory = await mkdtemp(join(tmpdir(), 'gb-ledger-benchmark-'));
    const delay = monitorEventLoopDelay({ resolution: 10 });
    let ledger = null;
    let manager = null;
    let peakProcessRssBytes = process.memoryUsage().rss;
    const sampleRss = () => {
      const cur = process.memoryUsage().rss;
      if (cur > peakProcessRssBytes) peakProcessRssBytes = cur;
    };
    const rssTimer = setInterval(sampleRss, 100);
    rssTimer.unref?.();
    try {
      ledger = new UsageLedger(directory);
      const now = Math.floor(Date.now() / 1000), batchSize = 5000;
      const models = ['benchmark-model', 'benchmark-tiered', 'benchmark-zero'];
      const _daySpanSec = 400 * 86400;
      const sessionCount = Math.max(100, Math.min(20000, Math.floor(count / 4)));
      const maxTurnsPerSession = Math.max(1, Math.ceil(count / sessionCount));
      const targetSpanSec = maxTurnsPerSession > 1 ? 140 * 86400 : 0;
      const stepSec = maxTurnsPerSession > 1 ? Math.max(60, Math.floor(targetSpanSec / (maxTurnsPerSession - 1))) : 0;
      const actualSpanSec = (maxTurnsPerSession - 1) * stepSec;
      const minStartAgeSec = actualSpanSec + 60;
      const maxStartAgeSec = Math.max(minStartAgeSec + 86400, 399 * 86400);
      const anchorSpreadSec = Math.max(1, maxStartAgeSec - minStartAgeSec);
      let expectedTotalTokens = 0;
      const lastTsBySession = new Int32Array(sessionCount);
      delay.enable();
      const start = performance.now();
      for (let offset = 0; offset < count; offset += batchSize) {
        const batch = Array.from({ length: Math.min(batchSize, count - offset) }, (_, j) => {
          const index = offset + j;
          if (scenario !== 'realistic') {
            expectedTotalTokens += 6;
            return { event_key: index.toString(16).padStart(64, '0'), source_id: 'benchmark', generation_index: index, model: 'benchmark-model', input_tokens: 1, output_tokens: 2, cached_tokens: 3, total_tokens: 6, timestamp_seconds: now - 3, account_confidence: 'unknown' };
          }
          const sessionIdx = index % sessionCount;
          const genIdx = Math.floor(index / sessionCount);
          // Scale per-turn step to keep total trajectory span bounded (~140d) at any scale
          // (10k..1.24M+), guaranteeing strictly monotonic non-future timestamps crossing 30d/90d/year.
          const startAgeSec = minStartAgeSec + (((sessionIdx * 397) % 365) * Math.floor(anchorSpreadSec / 365));
          const ts = now - startAgeSec + genIdx * stepSec;
          if (ts > now || (genIdx > 0 && ts <= lastTsBySession[sessionIdx])) {
            throw Error(`Benchmark timestamp invariant failed (session=${sessionIdx}, gen=${genIdx}, ts=${ts}, prev=${lastTsBySession[sessionIdx]}, now=${now})`);
          }
          lastTsBySession[sessionIdx] = ts;
          const model = models[index % models.length];
          const cw = model === 'benchmark-tiered' ? 1 : 0;
          expectedTotalTokens += 6 + cw;
          return {
            event_key: index.toString(16).padStart(64, '0'),
            source_id: highCollision ? `bench-src-${sessionIdx % 64}` : `bench-src-${sessionIdx}`,
            trajectory_id: `traj-${sessionIdx}`,
            generation_index: genIdx,
            model,
            input_tokens: 1,
            output_tokens: 2,
            cached_tokens: 3,
            ...(cw > 0 ? { cache_write_tokens: cw } : {}),
            total_tokens: 6 + cw,
            timestamp_seconds: ts,
            streaming_duration_seconds: 1.5,
            ttft_seconds: 0.4,
            account_id: `acc-${index % 3}`,
            account_email: `user${index % 3}@example.invalid`,
            account_confidence: 'observed',
            environment_kind: index % 5 === 0 ? 'ssh' : 'local',
            environment_id: index % 5 === 0 ? 'ssh:bench' : 'local',
          };
        });
        await ledger.save(batch);
        sampleRss();
      }
      const seededMs = performance.now() - start;
      manager = new UsageStatsManager({ stateDir: directory, geminiDir: join(directory, 'absent') });
      await manager.savePricingTable({
        'benchmark-model': { model: 'benchmark-model', input: 1, output: 2, cached: 0.1, cacheWrite: 1.25 },
        'benchmark-tiered': {
          model: 'benchmark-tiered',
          input: 2,
          output: 12,
          cached: 0.2,
          cacheWrite: 2.5,
          contextTiers: [{ thresholdTokens: 200_000, input: 4, output: 18, cached: 0.4, cacheWrite: 5 }],
        },
        'benchmark-zero': {
          model: 'benchmark-zero',
          input: 0,
          output: 0,
          cached: 0,
          provenance: { verification: 'confirmed', source: 'benchmark' },
        },
      });
      const scanStart = performance.now(), report = await manager.getUsageSummary(true), summaryMs = performance.now() - scanStart;
      sampleRss();
      if (report.all_time.totals.request_count !== count) throw Error('Benchmark request count mismatch');
      if (report.all_time.totals.total_tokens !== expectedTotalTokens) throw Error('Benchmark totals mismatch');
      const pageStart = performance.now(), page = await manager.getUsageEvents('all', '', 0, 500, report.snapshot_id), pageMs = performance.now() - pageStart;
      if (page.total !== count || page.rows.length !== Math.min(500, count)) throw Error('Benchmark pagination mismatch');

      let insightsMs = null;
      let annualMs = null;
      let customRangeMs = null;
      let cancelledReadOk = null;
      if (scenario === 'realistic') {
        const insStart = performance.now();
        const ins = await manager.getInsightsSummary({ range: '90d', locale: 'en' });
        insightsMs = performance.now() - insStart;
        sampleRss();
        if (!ins?.meta) throw Error('Benchmark insights report missing meta');

        const annStart = performance.now();
        const ann = await manager.getAnnualReport({ year: 'all_time', locale: 'en' });
        annualMs = performance.now() - annStart;
        sampleRss();
        if (ann.totals.total_requests !== count) throw Error('Benchmark annual request count mismatch');
        if (ann.totals.total_tokens !== expectedTotalTokens) throw Error('Benchmark annual tokens mismatch');

        const crStart = performance.now();
        await manager.getUsageSummary(false, 'all', 'all', parseCustomTimeRange({
          startDate: new Date((now - 30 * 86400) * 1000).toISOString().slice(0, 10),
          endDate: new Date(now * 1000).toISOString().slice(0, 10),
        }));
        customRangeMs = performance.now() - crStart;
        sampleRss();

        const abortCtrl = new AbortController();
        abortCtrl.abort();
        try {
          await manager.getInsightsSummary({ range: '30d', locale: 'en', force: true, signal: abortCtrl.signal });
          cancelledReadOk = false;
        } catch (err) {
          cancelledReadOk = err?.name === 'AbortError';
        }
        if (!cancelledReadOk) throw Error('Benchmark cancelled read did not abort');
      }

      const sizeBefore = (await stat(ledger.path)).size;
      const updateStart = performance.now();
      await ledger.save([{ event_key: 'f'.repeat(64), source_id: 'benchmark', generation_index: count, model: 'benchmark-model', input_tokens: 1, output_tokens: 2, cached_tokens: 3, total_tokens: 6, timestamp_seconds: now - 2 }]);
      const updateMs = performance.now() - updateStart;
      const oldPage = await manager.getUsageEvents('all', '', 0, 500, report.snapshot_id);
      if (oldPage.total !== count) throw Error('Pinned revision changed after append');
      sampleRss();
      const mem = process.memoryUsage();
      results.push({
        scenario,
        highCollision,
        count,
        seededMs,
        summaryMs,
        pageMs,
        ...(scenario === 'realistic' ? { insightsMs, annualMs, customRangeMs, cancelledReadOk } : {}),
        oneEventUpdateMs: updateMs,
        // Note: Node worker_threads share the same OS process, so process RSS includes both main and ledger worker threads,
        // whereas mainHeapMb measures only the main thread's V8 heap.
        mainRssMb: mem.rss / 1048576,
        peakProcessRssMb: peakProcessRssBytes / 1048576,
        mainHeapMb: mem.heapUsed / 1048576,
        eventLoopMaxMs: delay.max / 1e6,
        indexBytesBeforeUpdate: sizeBefore,
        indexBytesAfterUpdate: (await stat(ledger.path)).size,
        correct: true,
      });
      console.log(JSON.stringify(results.at(-1)));
    } finally {
      clearInterval(rssTimer);
      try { delay.disable(); } catch {}
      try { await manager?.shutdown?.(5000); } catch {}
      try { await ledger?.close?.(5000); } catch {}
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
  if (outPath) await writeFile(outPath, JSON.stringify(results, null, 2));
}

function isDirectEntry() {
  if (typeof process.argv[1] !== 'string') return false;
  if (process.platform === 'win32') {
    return resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase();
  }
  return import.meta.url === pathToFileURL(process.argv[1]).href;
}

if (isDirectEntry()) {
  main().catch((error) => {
    console.error(`[benchmark-usage] ${error?.message ?? error}`);
    process.exitCode = 1;
  });
}
