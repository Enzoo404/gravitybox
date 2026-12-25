import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { mkdtemp, readFile, mkdir, rm, writeFile, copyFile } from 'node:fs/promises';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectNativeUiTestSources, computeUiTestSwiftInputsDigest } from '../tools/native-build.mjs';
import { compileAgainstSwiftCore } from '../tools/swift-incremental.mjs';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const timeout = 600000;

const ALL_SUITES = ['core', 'accounts', 'ssh-usage', 'ssh-privacy', 'usage-quota', 'insights-annual'];

function resolveRequestedSuites() {
  const raw = (process.env.GRAVITYBOX_UI_SUITE || '').trim();
  if (!raw) return ALL_SUITES;
  const list = raw.split(',').map((s) => s.trim()).filter(Boolean);
  for (const name of list) {
    if (!ALL_SUITES.includes(name)) {
      throw new Error(`未知原生 UI 套件：${name}（可选：${ALL_SUITES.join(', ')}）`);
    }
  }
  return list;
}

test('当前六页原生布局、菜单完整身份、部分计价与真实切号控制流隔离检查', { timeout }, async () => {
  const temp = await mkdtemp(join(tmpdir(), 'gb-native-ui-'));
  const cacheDir = join(root, '.cache');
  await mkdir(cacheDir, { recursive: true });
  const cachedBinary = join(cacheDir, 'GravityBox-native-ui-test');
  const cachedMeta = join(cacheDir, 'GravityBox-native-ui-test.meta.json');
  const version = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version;
  const output = join(root, '.cache', 'gate', 'reports', version, '原生布局');
  await mkdir(output, { recursive: true });
  await rm(join(output, 'failure.log'), { force: true });

  const requestedSuites = resolveRequestedSuites();
  const isFullRun = requestedSuites.length === ALL_SUITES.length && ALL_SUITES.every((s) => requestedSuites.includes(s));

  try {
    const compileStart = performance.now();
    const forceSwift = process.env.GRAVITYBOX_FORCE_SWIFT === '1';
    const swiftInputsDigest = await computeUiTestSwiftInputsDigest(root, { optimize: false });
    let compileCacheHit = false;
    if (!forceSwift && existsSync(cachedBinary) && existsSync(cachedMeta)) {
      try {
        const meta = JSON.parse(await readFile(cachedMeta, 'utf8'));
        if (meta?.swiftInputsDigest === swiftInputsDigest && typeof meta?.binarySha256 === 'string') {
          const actualSha = createHash('sha256').update(await readFile(cachedBinary)).digest('hex');
          compileCacheHit = actualSha === meta.binarySha256;
        }
      } catch {
        compileCacheHit = false;
      }
    }
    if (!compileCacheHit) {
      const uiSources = (await collectNativeUiTestSources(root)).map((item) => item.abs);
      await compileAgainstSwiftCore(root, {
        sources: uiSources,
        output: cachedBinary,
        uiTest: true,
        optimize: false,
        timeout,
      });
      const binarySha256 = createHash('sha256').update(await readFile(cachedBinary)).digest('hex');
      await writeFile(
        cachedMeta,
        JSON.stringify({ swiftInputsDigest, binarySha256, at: new Date().toISOString() }, null, 2) + '\n',
      );
    }
    const compileMs = performance.now() - compileStart;

    const captureScreenshots =
      process.env.GRAVITYBOX_CAPTURE_SCREENSHOTS === '1' ||
      Boolean(process.env.GRAVITYBOX_COPY_SCREENSHOTS_TO);
    const renderStart = performance.now();

    const maxParallel = (() => {
      const raw = Number(process.env.GRAVITYBOX_UI_CONCURRENCY);
      if (Number.isInteger(raw) && raw > 0) return Math.min(raw, requestedSuites.length);
      if (process.env.CI === 'true' || process.env.GRAVITYBOX_CI_HEADLESS === '1') return 1;
      return Math.min(requestedSuites.length, Math.max(2, Math.min(6, cpus().length || 4)));
    })();

    const suiteResults = new Map();
    const suiteLogs = [];
    let cursor = 0;
    const workers = Array.from({ length: maxParallel }, async () => {
      while (cursor < requestedSuites.length) {
        const suiteName = requestedSuites[cursor++];
        const suiteState = join(temp, `state-${suiteName}`);
        const suiteResultPath = join(temp, `result-${suiteName}.json`);
        const suiteStart = performance.now();
        const args = [
          suiteState,
          output,
          '--suite',
          suiteName,
          '--result-out',
          suiteResultPath,
          ...(captureScreenshots ? ['--capture'] : []),
        ];
        const runResult = await run(cachedBinary, args, {
          cwd: root,
          timeout,
          maxBuffer: 8e6,
          env: { ...process.env, GRAVITYBOX_UI_RESOURCES: join(root, 'assets') },
        });
        const suiteMs = performance.now() - suiteStart;
        const parsed = JSON.parse(await readFile(suiteResultPath, 'utf8'));
        suiteResults.set(suiteName, { parsed, suiteMs });
        suiteLogs.push(`[${suiteName} ${(suiteMs / 1000).toFixed(2)}s] ${runResult.stdout}${runResult.stderr}`);
      }
    });
    await Promise.all(workers);

    const renderMs = performance.now() - renderStart;
    await writeFile(join(output, 'render.log'), suiteLogs.join('\n'));

    // Merge suite reports in canonical order
    const captures = [];
    const enCaptures = [];
    const enExtraCaptures = [];
    let totalAssertions = 0;
    let menuCaptures = 0;
    let allStableOnly = true;
    let allSafeSwitch = true;
    let allEmailWidth = true;
    let allPartialPricing = true;
    let allNoLeaks = true;
    const suiteTimings = {};

    for (const suiteName of requestedSuites) {
      const entry = suiteResults.get(suiteName);
      assert.ok(entry, `缺少套件报告：${suiteName}`);
      const r = entry.parsed;
      suiteTimings[suiteName] = Math.round(entry.suiteMs);
      if (Array.isArray(r.captures)) captures.push(...r.captures);
      if (Array.isArray(r.enCaptures)) enCaptures.push(...r.enCaptures);
      if (Array.isArray(r.enExtraCaptures)) enExtraCaptures.push(...r.enExtraCaptures);
      totalAssertions += Number(r.nativeAssertions ?? 0);
      menuCaptures += Number(r.menuCaptures ?? 0);
      allStableOnly &&= r.stableOnlySelectionPassed === true;
      allSafeSwitch &&= r.safeSwitchSharedFlowPassed === true;
      allEmailWidth &&= r.emailWidthPassed === true;
      allPartialPricing &&= r.partialPricingPassed === true;
      allNoLeaks &&= r.headlessNoVisibleWindowLeaksPassed === true;
    }

    const report = {
      suites: requestedSuites,
      stableOnlySelectionPassed: allStableOnly,
      nativeLayouts: captures.length,
      captures,
      enCaptures,
      enExtraCaptures,
      menuCaptures,
      safeSwitchSharedFlowPassed: allSafeSwitch,
      emailWidthPassed: allEmailWidth,
      partialPricingPassed: allPartialPricing,
      headlessNoVisibleWindowLeaksPassed: allNoLeaks,
      nativeAssertions: totalAssertions,
      scope: 'isolated synthetic AppKit fixture; not installed-app acceptance',
    };
    await writeFile(join(output, 'native-ui-results.json'), JSON.stringify(report, null, 2) + '\n');
    await writeFile(
      join(output, 'timings.json'),
      JSON.stringify({ compileMs, renderMs, compileCacheHit, captureScreenshots, suiteTimings }, null, 2) + '\n',
    );

    assert.equal(report.stableOnlySelectionPassed, true);
    assert.equal(report.safeSwitchSharedFlowPassed, true);
    assert.equal(report.emailWidthPassed, true);
    assert.equal(report.partialPricingPassed, true);
    assert.equal(report.headlessNoVisibleWindowLeaksPassed, true);
    assert.ok(report.nativeAssertions > 0);

    if (isFullRun) {
      assert.equal(report.nativeLayouts, 36);
      assert.equal(report.menuCaptures, 6);
      assert.ok(Array.isArray(report.enCaptures) && report.enCaptures.length === 14);
    }

    if (captureScreenshots && requestedSuites.includes('core')) {
      for (const name of report.captures) {
        const data = await readFile(join(output, name));
        assert.equal(data.subarray(1, 4).toString(), 'PNG');
        assert.ok(data.length > 10000);
      }
      for (const panel of [
        'light-menu-panel-usage.png',
        'light-menu-panel-quota.png',
        'light-menu-panel-accounts.png',
        'dark-menu-panel-usage.png',
        'dark-menu-panel-quota.png',
        'dark-menu-panel-accounts.png',
      ]) {
        const data = await readFile(join(output, panel));
        assert.equal(data.subarray(1, 4).toString(), 'PNG');
        assert.ok(data.length > 10000);
      }
      for (const sheet of ['light-maintenance-sheet.png', 'dark-maintenance-sheet.png']) {
        const data = await readFile(join(output, sheet));
        assert.equal(data.subarray(1, 4).toString(), 'PNG');
        assert.ok(data.length > 10000);
      }
      for (const name of report.enCaptures) {
        const data = await readFile(join(output, name));
        assert.equal(data.subarray(1, 4).toString(), 'PNG');
        assert.ok(data.length > 10000);
      }
      if (process.env.GRAVITYBOX_COPY_SCREENSHOTS_TO) {
        await mkdir(process.env.GRAVITYBOX_COPY_SCREENSHOTS_TO, { recursive: true });
        for (const file of [
          'en-light-880x580-5.png',
          'en-dark-880x580-5.png',
          'en-light-880x580-4.png',
          'en-dark-880x580-4.png',
          'en-light-880x580-3.png',
          'en-dark-880x580-3.png',
          'en-light-880x580-0.png',
          'en-dark-880x580-0.png',
          'en-light-menu-panel-usage.png',
          'en-dark-menu-panel-usage.png',
          'light-880x580-5.png',
          'dark-880x580-5.png',
          'light-880x580-4.png',
          'dark-880x580-4.png',
          'light-880x580-3.png',
          'dark-880x580-3.png',
        ]) {
          await copyFile(join(output, file), join(process.env.GRAVITYBOX_COPY_SCREENSHOTS_TO, file));
        }
      }
    }
    await rm(join(output, 'failure.log'), { force: true });
  } catch (error) {
    await writeFile(join(output, 'failure.log'), String(error.stdout ?? '') + String(error.stderr ?? '') + String(error));
    throw error;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
