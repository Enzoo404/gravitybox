import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  resolveBrowserChromeBin,
  root,
  runBrowserWorkerSession,
  sweepOrphanedBrowserBackends,
} from './browser/harness.mjs';
import { runCoreLifecycleChecks, runExitCheck } from './browser/core-lifecycle.mjs';
import { runInlineAndCatalogChecks } from './browser/inline-and-catalog.mjs';
import { runSettingsAndVersionsChecks } from './browser/settings-and-versions.mjs';
import { runHudLayoutChecks } from './browser/hud-layout.mjs';
import { runHudIsolationChecks } from './browser/hud-isolation.mjs';
import { runHudThemesChecks } from './browser/hud-themes.mjs';
import { runModernVersionsChecks } from './browser/modern-versions.mjs';

const releaseVersion = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;
const evidenceDir = join(root, '.cache', 'gate', 'reports', releaseVersion, '浏览器');
await mkdir(evidenceDir, { recursive: true });

function readCliOption(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1].trim() : '';
}

const browserFilter = readCliOption('--filter').toLowerCase();
const suiteFilterRaw = readCliOption('--suite');
const requestedSuites = suiteFilterRaw
  ? new Set(suiteFilterRaw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))
  : null;

const SUITES = [
  {
    name: 'core',
    run: async (ctx) => {
      await runCoreLifecycleChecks(ctx);
      await runInlineAndCatalogChecks(ctx);
      await runExitCheck(ctx);
    },
  },
  {
    name: 'settings',
    run: async (ctx) => {
      await runSettingsAndVersionsChecks(ctx);
    },
  },
  {
    name: 'hud',
    run: async (ctx) => {
      await runHudLayoutChecks(ctx);
      await runHudIsolationChecks(ctx);
    },
  },
  {
    name: 'modern',
    run: async (ctx) => {
      await runHudThemesChecks(ctx);
      await runModernVersionsChecks(ctx);
    },
  },
];

const selectedSuites = requestedSuites
  ? SUITES.filter((s) => requestedSuites.has(s.name))
  : SUITES;

if (selectedSuites.length === 0) {
  throw new Error(
    `未知浏览器回归套件：${suiteFilterRaw}（可选：${SUITES.map((s) => s.name).join(', ')}）`,
  );
}

// Preserve explicit CHROME_BIN / setup-test-browser.mjs guidance contract for release & v1.3.1 static checks.
let chromeBin;
try {
  chromeBin = resolveBrowserChromeBin();
} catch (error) {
  throw new Error(
    `${error?.message ?? error}\n` +
    '提示：可通过 CHROME_BIN 指定测试浏览器，或运行 node tools/setup-test-browser.mjs 下载固定版本无头测试浏览器。',
  );
}
if (!existsSync(chromeBin)) {
  throw new Error(
    `未找到可用的测试浏览器：${chromeBin}\n` +
    '请先运行 `node tools/setup-test-browser.mjs` 下载固定版本无头测试浏览器，或通过 CHROME_BIN 指定兼容浏览器路径。',
  );
}

const sweptOrphans = await sweepOrphanedBrowserBackends();
if (sweptOrphans.length > 0) {
  console.warn(`[browser] 已回收 ${sweptOrphans.length} 个历史中断遗留的孤儿后端进程`);
}

const concurrency = (() => {
  const raw = Number(process.env.GRAVITYBOX_BROWSER_CONCURRENCY);
  if (Number.isInteger(raw) && raw > 0) return Math.min(raw, selectedSuites.length);
  return Math.min(4, selectedSuites.length);
})();

const resultsBySuite = new Map();
try {
  let cursor = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    while (cursor < selectedSuites.length) {
      const suite = selectedSuites[cursor++];
      const res = await runBrowserWorkerSession({
        suiteName: suite.name,
        chromeBin,
        filter: browserFilter,
        runSuite: suite.run,
      });
      resultsBySuite.set(suite.name, res);
    }
  });
  await Promise.all(workers);

  const orderedResults = selectedSuites.map((s) => resultsBySuite.get(s.name)).filter(Boolean);
  const coreResult = resultsBySuite.get('core');
  const primaryResult = coreResult ?? orderedResults[0];

  const allChecks = [];
  let exitCheck = null;
  for (const res of orderedResults) {
    for (const item of res.checks) {
      if (res.suiteName === 'core' && item.name === '退出助手撤销翻译且不退出浏览器') {
        exitCheck = item;
      } else {
        allChecks.push(item);
      }
    }
  }
  if (exitCheck) allChecks.push(exitCheck);

  const warnings = orderedResults.map((r) => r.warnings).filter(Boolean).join('\n');
  const updateDuration = coreResult?.updateDurationMs;
  const resources = coreResult?.backendResources ?? '';
  const finalStatus = coreResult?.finalStatus;
  const initialHeap = primaryResult?.initialHeap;
  const finalHeap = coreResult?.finalHeap ?? primaryResult?.finalHeap;

  await writeFile(
    join(evidenceDir, 'browser-results.json'),
    JSON.stringify(
      {
        date: new Date().toISOString(),
        scope: 'isolated headless Chrome fixture, not real Antigravity',
        browser: primaryResult?.browser,
        checks: allChecks,
        updateDurationMs: updateDuration,
        backendResources: { ps: resources, statusRSSMB: finalStatus?.rssMB },
        rendererHeap: {
          initial: initialHeap,
          final: finalHeap,
          note: '整个测试页面的 JS 堆，包含测试操作，不能归因全部为翻译引擎；不是整个渲染进程 RSS',
        },
        warnings,
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ passed: allChecks.length, updateDurationMs: updateDuration, backendResources: resources }));
} catch (error) {
  const partialChecks = [...resultsBySuite.values()].flatMap((r) => r.checks);
  const diag = error?.suiteDiagnostics ?? {};
  await writeFile(
    join(evidenceDir, 'browser-failure.json'),
    JSON.stringify(
      {
        suiteName: diag.suiteName,
        checks: [...partialChecks, ...(diag.checks ?? [])],
        error: error?.stack ?? String(error),
        backendErrors: diag.backendErrors ?? '',
        chromeErrors: diag.chromeErrors ?? '',
        browserEndpoint: diag.browserEndpoint,
        chromeExit: diag.chromeExit,
      },
      null,
      2,
    ),
  );
  throw error;
}
