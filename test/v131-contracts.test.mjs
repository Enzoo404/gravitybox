import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as metricsEngine from '../dist/hud/metrics-engine.js';
import * as stepParser from '../dist/hud/step-parser.js';
import * as contextStages from '../dist/hud/context-stages.js';
import * as metricsBuilder from '../dist/hud/metrics-builder.js';

test('v1.3.1: HUD metrics-engine 模块拆分保持全量导出兼容与单向子模块可用', () => {
  const expectedExports = [
    'formatTurnDurationCompact',
    'parseProtobufTimestamp',
    'parseModelUsageStatsField9',
    'parseStepMetadataBlob',
    'parseLatestGenMetadataBlob',
    'parseExecutorMetadataBlob',
    'mergeExecutorMetadataHistory',
    'computeTps',
    'formatCompactTokenNumber',
    'formatThousandsTokens',
    'formatDurationSeconds',
    'formatTurnDurationCard',
    'formatHudUsd',
    'buildConversationHudMetrics',
    'ConversationMetricsEngine',
  ];
  for (const name of expectedExports) {
    assert.equal(typeof metricsEngine[name], 'function', `metrics-engine 必须保持导出 ${name}`);
  }
  assert.equal(typeof stepParser.parseStepMetadataBlob, 'function');
  assert.equal(typeof contextStages.resolveContextStagesAndActiveSlot, 'function');
  assert.equal(typeof metricsBuilder.buildConversationHudMetrics, 'function');
  assert.equal(metricsEngine.buildConversationHudMetrics, metricsBuilder.buildConversationHudMetrics);
  assert.equal(metricsEngine.parseStepMetadataBlob, stepParser.parseStepMetadataBlob);
});

test('v1.3.1: test/browser.mjs 缺少测试浏览器时提前给出 setup-test-browser.mjs 友好指引', async () => {
  const browserSrc = await readFile(new URL('./browser.mjs', import.meta.url), 'utf8');
  assert.match(browserSrc, /if\s*\(\s*!existsSync\(chromeBin\)\s*\)/);
  assert.match(browserSrc, /node tools\/setup-test-browser\.mjs/);
  assert.match(browserSrc, /CHROME_BIN/);
});

test('[02] Windows 汇总和流式明细 JSON/CSV 最终文件隐去完整账号身份', async t => {
  const { mkdtemp, writeFile, appendFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const ts = (await import('typescript')).default;
  const directory = await mkdtemp(join(tmpdir(), 'gb-usage-export-privacy-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const moduleUrl = source => `data:text/javascript;base64,${Buffer.from(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText).toString('base64')}`;
  const csvUrl = moduleUrl(await readFile(new URL('../windows/app/src/lib/csv.ts', import.meta.url), 'utf8'));
  const csv = await import(csvUrl);
  const streamSource = await readFile(new URL('../windows/app/src/lib/usage-log-export.ts', import.meta.url), 'utf8');
  const { exportUsageEventsStream } = await import(moduleUrl(streamSource.replace("'./csv'", `'${csvUrl}'`)));
  const account = { email: 'private-fixture@example.invalid', name: 'Fixture Private Nickname', id: 'fixture-account-id' };
  const maskAccountText = csv.createUsageExportMask([account], account.id);
  const report = { availableAccounts: [account], selected_account_id: account.id, available_accounts: [account],
    summary: { totalTokens: 12, scanScopeDescription: account.email + ' ' + account.name },
    models: [{ model: account.name + ' ' + account.email, total_tokens: 12 }],
    offlineSshHosts: [account.name + ' ' + account.email] };
  const summaryJSON = join(directory, 'summary.json'), summaryCSV = join(directory, 'summary.csv');
  await writeFile(summaryJSON, JSON.stringify(csv.redactUsageExport(report, maskAccountText)));
  await writeFile(summaryCSV, csv.buildUsageSummaryCsv({ report, period: 'all', startDate: '', endDate: '',
    environmentId: account.name, accountId: account.id, effortSplit: false, maskAccountText }));
  const files = [summaryJSON, summaryCSV];
  for (const format of ['json', 'csv']) {
    const path = join(directory, `detail.${format}`);
    await exportUsageEventsStream({
      format, targetPath: path, period: 'all', environmentId: account.name, accountId: account.id, query: account.email + account.name,
      initialSnapshotId: 'fixture', defaultScope: account.email, maskAccountText,
      fetchPage: async () => ({ total: 1, generated_at: 1, snapshot_id: 'fixture', rows: [{
        account_email: account.email, accountName: account.name, environment_label: account.name + account.email, model: account.name + account.email,
      }] }),
      stream: { open: async target => { await writeFile(target, ''); return target; }, write: appendFile,
        commit: async () => {}, abort: async () => {} },
      messages: { snapshotChanged: 'changed', incomplete: () => 'incomplete' },
    });
    files.push(path);
  }
  for (const file of files) {
    const contents = await readFile(file, 'utf8');
    for (const raw of Object.values(account)) assert.ok(!contents.includes(raw), file);
  }
  const shortAccount = { id: '1', email: 'pro-user@example.invalid', name: 'Pro', label: '张三' };
  const shortMask = csv.createUsageExportMask([shortAccount], shortAccount.id);
  const shortRedacted = JSON.stringify(csv.redactUsageExport({
    availableAccounts: [shortAccount],
    selected_account_id: shortAccount.id,
    timestamp: '2026-12-01T12:00:00Z',
    byModel: [{ model: 'gemini-3-pro', total_tokens: 5 }],
    summary: { scanScopeDescription: 'User 张三 (Pro)' },
  }, shortMask));
  assert.ok(shortRedacted.includes('gemini-3-pro'));
  assert.ok(shortRedacted.includes('2026-12-01T12:00:00Z'));
  assert.ok(!shortRedacted.includes(shortAccount.email));
  assert.ok(!shortRedacted.includes('张三'));
  assert.ok(!shortRedacted.includes('"Pro"'));
  assert.ok(!shortRedacted.includes('"1"'));
  assert.equal(csv.redactUsageExport(report), report);
});

test('[08] 隐私导出兜底脱敏无 email 历史账号、保留全部账号哨兵，并拦截换行与特殊空白公式注入', async t => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const ts = (await import('typescript')).default;
  const dir = await mkdtemp(join(tmpdir(), 'gb-csv-closure-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const moduleUrl = source => `data:text/javascript;base64,${Buffer.from(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText).toString('base64')}`;
  const csv = await import(moduleUrl(await readFile(new URL('../windows/app/src/lib/csv.ts', import.meta.url), 'utf8')));

  const allSentinel = { id: 'all', label: '全部账号', type: 'all' };
  const legacyNoEmail = { id: '9', label: 'XY', type: 'account' };
  const mask = csv.createUsageExportMask([allSentinel, legacyNoEmail], 'all');
  const redacted = csv.redactUsageExport({
    availableAccounts: [allSentinel, legacyNoEmail],
    note: '全部账号概览',
  }, mask);
  assert.equal(redacted.note, '全部账号概览');
  assert.equal(redacted.availableAccounts[0].label, '全部账号');
  assert.equal(redacted.availableAccounts[1].id, '•••');
  assert.equal(redacted.availableAccounts[1].label, '•••');

  assert.equal(csv.escapeCsvCell('\n=1+1'), '"\'\n=1+1"');
  assert.ok(csv.escapeCsvCell('\n=1+1').startsWith('"\''));
  assert.ok(csv.escapeCsvCell('\u00A0=CMD()').startsWith('\''));
  assert.equal(csv.escapeCsvCell(-42.5, true), '-42.5');
});

test('[09] Windows 用量缓存剥离嵌套 periods 并支持失效，Scoop 清单交叉校验 manifest，且 Rust 敏感结构体安全红线就绪', async t => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const ts = (await import('typescript')).default;
  const cacheSrc = await readFile(new URL('../windows/app/src/lib/usage-cache-state.ts', import.meta.url), 'utf8');
  const cacheModUrl = `data:text/javascript;base64,${Buffer.from(ts.transpileModule(cacheSrc, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText).toString('base64')}`;
  const { UsageCacheCoordinator } = await import(cacheModUrl);
  const coord = new UsageCacheCoordinator({ maxEntries: 8, ttlMs: 15_000 });
  const tok = coord.beginRequest('today', 'today', false);
  const reply = { summary: { totalTokens: 10 }, periods: { today: { summary: { totalTokens: 10 } }, '7d': { summary: { totalTokens: 20 } } } };
  const committed = coord.commitSuccess(tok, reply, { isAllEnv: true, isAllAcc: true, remoteSyncRevision: 1 });
  assert.equal(committed.accepted, true);
  assert.equal('periods' in committed.latestCached, false);
  assert.equal('periods' in committed.acceptedPeriods['7d'], false);
  coord.invalidate();
  assert.equal(coord.getFreshCache('today', 1), null);

  const dir = await mkdtemp(join(tmpdir(), 'gb-scoop-manifest-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { updateScoopManifest } = await import('../tools/update-scoop-manifest.mjs');
  const pkgVersion = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;
  const hash = 'a'.repeat(64);
  const manifestPath = join(dir, 'release-manifest-win.json');
  const sidecarPath = join(dir, `GravityBox-${pkgVersion}-win-x64.zip.sha256`);
  const outPath = join(dir, 'gravitybox.json');
  await writeFile(manifestPath, JSON.stringify({
    schema: 1, version: pkgVersion, commit: 'b'.repeat(40), windowsDigest: 'c'.repeat(64),
    assets: { zip: { name: `GravityBox-${pkgVersion}-win-x64.zip`, sha256: hash } },
  }));
  await writeFile(sidecarPath, `${hash} *GravityBox-${pkgVersion}-win-x64.zip\n`);
  const res = await updateScoopManifest({ version: pkgVersion, manifestPath, sidecarPath, outPath });
  assert.equal(res.sha256, hash);
  assert.ok(res.sources.includes('release-manifest-win.json'));
  await writeFile(manifestPath, JSON.stringify({
    schema: 1, version: pkgVersion, commit: 'b'.repeat(40), windowsDigest: 'c'.repeat(64),
    assets: { zip: { name: `GravityBox-${pkgVersion}-win-x64.zip`, sha256: 'd'.repeat(64) } },
  }));
  await assert.rejects(updateScoopManifest({ version: pkgVersion, manifestPath, sidecarPath, outPath }), /交叉校验不一致/);

  const ps1 = await readFile(new URL('../tools/install-win.ps1', import.meta.url), 'utf8');
  assert.match(ps1, /\$release\.draft\s*-or\s*\$release\.prerelease/);

  const netRs = await readFile(new URL('../windows/win-helper/src/network.rs', import.meta.url), 'utf8');
  const procRs = await readFile(new URL('../windows/win-helper/src/process/env_scan.rs', import.meta.url), 'utf8');
  assert.doesNotMatch(netRs, /#\[derive\([^\]]*Debug[^\]]*\)\]\s*(?:#\[[^\]]*\]\s*)*pub struct (?:LanguageServerProcess|LsInspectResponse)/);
  assert.doesNotMatch(procRs, /#\[derive\([^\]]*Debug[^\]]*\)\]\s*pub struct EnvCsrfScan/);
  assert.match(procRs, /impl Drop for EnvCsrfScan/);
});
