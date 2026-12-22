import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { DictionaryStore } from '../dist/dictionary.js';
import { handleLocalizationWriteCommand } from '../dist/ipc/handlers/write-localization.js';
import { setActiveLocale, getActiveLocale } from '../dist/i18n.js';
import { UsageStatsManager } from '../dist/usage.js';
import { aggregateLedger } from '../dist/usage-aggregate.js';
import { extractQuotaCycleSnapshots } from '../dist/quota-cycle-snapshots.js';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

test('v1.3.2 审计 P0-1: native_upstream 退让使用 dispose({keepHud:true}) 而非不存在的 .stop()，且 boot() 遵守避让态', async () => {
  const controllerSrc = await readFile(join(repoRoot, 'src/controller.ts'), 'utf8');
  assert.equal(controllerSrc.includes('__GRAVITYBOX_ENGINE_V1__?.stop'), false, '严禁调用 runtime/engine.js 不存在的 .stop()');
  assert.match(controllerSrc, /__GRAVITYBOX_ENGINE_V1__\?\.dispose\?\.\(\{keepHud:true\}\)/);
  assert.match(controllerSrc, /if\s*\(session\?\.upstreamNativeLocalized\)/);
});

test('v1.3.2 审计 P1-2: DictionaryStore.startDeferred 下 selectVersion 保持零加载，ensureLoaded 时按目标版本与远端层加载', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gb-v132-dict-'));
  let store;
  t.after(async () => {
    store?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const baseDir = join(root, 'dict');
  const userDir = join(root, 'user');
  await mkdir(baseDir, { recursive: true });
  await mkdir(userDir, { recursive: true });
  await writeFile(join(baseDir, 'base.json'), JSON.stringify({ Settings: '设置' }), 'utf8');
  await writeFile(join(baseDir, '2.38.0.json'), JSON.stringify({ 'Live Browser': '实时浏览器' }), 'utf8');

  store = new DictionaryStore(baseDir, userDir);
  store.startDeferred(async () => undefined);
  assert.equal(store.isLoaded, false);

  const deferredRes = await store.selectVersion('2.38.0');
  assert.equal(store.isLoaded, false, 'deferred 模式下 selectVersion 不得触发磁盘全量加载');
  assert.equal(deferredRes.entries.Settings, undefined);

  store.setInitialRemoteLayer({ 'Remote Key': '远端词条' });
  const loaded = await store.ensureLoaded();
  assert.equal(store.isLoaded, true);
  assert.equal(loaded.entries.Settings, '设置');
  assert.equal(loaded.entries['Live Browser'], '实时浏览器');
  assert.equal(loaded.entries['Remote Key'], '远端词条');
});

test('v1.3.2/v1.4.0 审计 B06-09: 英文界面下开启汉化（translation_set / resume）拒绝改写显示语言并返回明确错误码', async t => {
  const prevLocale = getActiveLocale();
  t.after(() => setActiveLocale(prevLocale));
  setActiveLocale('en');

  const localeCalls = [];
  const replies = [];
  const fakeCtx = {
    setExplicitTranslationPreference() {
      throw new Error('should not mutate translation preference when locale is en');
    },
    async ensureDictionaryReady() {},
    async applyLocalePreference(requested, resolved, options) {
      localeCalls.push({ requested, resolved, options });
      return true;
    },
    async saveRuntimePreferences() {
      throw new Error('should not persist runtime preferences when rejected in en');
    },
    cancelRunningDeepScan() {},
    controller: { async pause() {}, async resume() {} },
  };

  const out1 = await handleLocalizationWriteCommand(
    'translation_set',
    { command: 'translation_set', enabled: true },
    r => replies.push(r),
    fakeCtx,
  );
  const out2 = await handleLocalizationWriteCommand(
    'resume',
    { command: 'resume' },
    r => replies.push(r),
    fakeCtx,
  );
  assert.equal(out1, 'replied');
  assert.equal(out2, 'replied');
  assert.equal(localeCalls.length, 0);
  assert.equal(replies.length, 2);
  assert.equal(replies[0].ok, false);
  assert.equal(replies[0].errorCode, 'translation_unavailable_in_english');
  assert.equal(replies[1].ok, false);
  assert.equal(replies[1].errorCode, 'translation_unavailable_in_english');
});

test('v1.3.2 审计 P1-4: usage-aggregate SQL 下推不得放行含 contextTiers 但缺 cacheWrite 的 cache_write_tokens 事件', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE events(event_key TEXT PRIMARY KEY, timestamp_seconds INTEGER, account_id TEXT, model TEXT, payload TEXT, source_observed_at INTEGER);
    CREATE TABLE event_revisions(seq INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT, timestamp_seconds INTEGER, payload TEXT);
    CREATE TABLE event_aliases(legacy_key TEXT PRIMARY KEY, canonical_key TEXT, created_seq INTEGER);
    CREATE TABLE rate_locks(event_key TEXT PRIMARY KEY, usd REAL, unit_price TEXT);
    CREATE TABLE rate_changes(version INTEGER PRIMARY KEY, min_seq INTEGER);
    CREATE TABLE snapshot_pins(snapshot_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, expires INTEGER NOT NULL);
    CREATE TABLE event_index(
      event_key TEXT PRIMARY KEY,
      seq INTEGER NOT NULL,
      timestamp_seconds INTEGER NOT NULL,
      account_id TEXT NOT NULL,
      account_email_lower TEXT NOT NULL,
      model TEXT NOT NULL,
      thinking_effort TEXT NOT NULL,
      env_kind TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      cached_tokens INTEGER NOT NULL,
      cache_write_tokens INTEGER NOT NULL,
      total_tokens INTEGER NOT NULL,
      streaming_duration_seconds REAL,
      ttft_seconds REAL,
      has_source_id INTEGER NOT NULL,
      db_file TEXT NOT NULL,
      is_synthetic_recovered INTEGER NOT NULL
    );
  `);
  const middaySec = Math.floor(new Date(2026, 5, 15, 12, 0, 0, 0).getTime() / 1000);
  const nowSec = middaySec - 60;
  const payload = JSON.stringify({
    event_key: 'k-tier-cw',
    source_id: 'src-1',
    model: 'gemini-3.1-pro',
    input_tokens: 1000,
    output_tokens: 200,
    cached_tokens: 0,
    cache_write_tokens: 500,
    total_tokens: 1700,
    timestamp_seconds: nowSec,
  });
  db.prepare('INSERT INTO events VALUES(?,?,?,?,?,?)').run('k-tier-cw', nowSec, null, 'gemini-3.1-pro', payload, nowSec);
  db.prepare('INSERT INTO event_revisions(seq, event_key, timestamp_seconds, payload) VALUES(1,?,?,?)').run('k-tier-cw', nowSec, payload);
  db.prepare(`INSERT INTO event_index VALUES('k-tier-cw',1,?,'','','gemini-3.1-pro','','local','local',1000,200,0,500,1700,NULL,NULL,1,'a.db',0)`).run(nowSec);
  db.prepare(`INSERT INTO rate_locks VALUES('k-tier-cw', 0.01, ?)`).run(JSON.stringify({
    input: 2,
    output: 12,
    cached: 0.2,
    contextTiers: [{ maxInputTokens: 200000, input: 2, output: 12, cached: 0.2 }, { input: 4, output: 18, cached: 0.4 }],
  }));
  db.prepare(`INSERT INTO meta VALUES('event_index_status', 'ready')`).run();
  db.prepare(`INSERT INTO meta VALUES('event_index_synced_seq', '1')`).run();
  db.prepare(`INSERT INTO meta VALUES('rates_reconciled_rev', '1')`).run();

  const res = aggregateLedger(db, {
    prices: {
      'gemini-3.1-pro': {
        input: 2,
        output: 12,
        cached: 0.2,
        contextTiers: [{ maxInputTokens: 200000, input: 2, output: 12, cached: 0.2 }, { input: 4, output: 18, cached: 0.4 }],
      },
    },
    accounts: [],
    now: nowSec + 60,
    period: 'today',
  });
  db.close();
  // 若被 SQL 下推误放行，estimated_usd 会是 0.01 且 priced_status='priced'；正确回退逐行后因缺 cacheWrite 单价不得盲信旧锁
  assert.equal(res.today.totals.request_count, 1, '目标事件必须命中 today 区间，避免空结果虚空通过');
  assert.notEqual(res.today.totals.pricing_status, 'priced', '含 contextTiers 但无 cacheWrite 的 cache_write_tokens 事件不得走 SQL 下推盲信旧锁');
});

test('v1.3.2 审计 P1-5 & P2-20: applyIncrementalWrittenLocks 键级脏检查并递增 rateLocksRevision；getSyncReceipts 抗并发陈旧回写', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gb-v132-usage-'));
  let mgr;
  t.after(async () => {
    await mgr?.shutdown(2000).catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  mgr = new UsageStatsManager({ geminiDir: join(root, 'gemini'), stateDir: join(root, 'state') });

  // P1-5: 其他键 k1 脏时，非脏键 k2 仍应被 writtenLocks 更新且 rateLocksRevision 递增
  const price = { input: 1, output: 2, cached: 0.1 };
  mgr.rateLocksDirty = true;
  mgr.dirtyRateLockKeys.add('k1');
  mgr.rateLocks['k1'] = { usd: 0.1, price };
  mgr.rateLocks['k2'] = { usd: 0.2, price };
  const revBefore = mgr.rateLocksRevision;
  mgr.applyIncrementalWrittenLocks({
    k1: { usd: 0.99, price },
    k2: { usd: 0.55, price },
  });
  assert.equal(mgr.rateLocks['k1'].usd, 0.1, '本地未落盘脏键 k1 保持本地值');
  assert.equal(mgr.rateLocks['k2'].usd, 0.55, '非脏键 k2 必须接受 worker 写回的新锁金额');
  assert.equal(mgr.rateLocksRevision, revBefore + 1, 'rateLocksRevision 必须递增');

  // P2-20: getSyncReceipts 在途期间若 syncReceiptsEpoch 推进，旧快照不得钉死 syncReceiptsCache
  let resolveOld;
  const oldPromise = new Promise(resolve => { resolveOld = resolve; });
  mgr.ledger.receipts = () => oldPromise;
  const inflight = mgr.getSyncReceipts({ force: true });
  mgr.syncReceiptsEpoch += 1;
  resolveOld({ stale: { source_id: 'stale', environment_id: 'ssh:x', cursor_offset: 1, step_offset: 1, last_modified_sec: 1, step_count: 1, committed_at: 1 } });
  await inflight;
  assert.equal(mgr.syncReceiptsCache, undefined, '过期的 receipts 快照不得写回 syncReceiptsCache');
});

test('v1.3.2 审计 P2-21: 独立配额池 excluded_subfamilies 不得按键名长度误排无关同级独立池', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const rows = extractQuotaCycleSnapshots({
    accountId: 'acc-1',
    accountEmail: 'tester@example.invalid',
    subscriptionTier: 'ULTRA',
    environmentKind: 'local',
    environmentId: 'local',
    observedAtSec: nowSec,
    quota: {
      last_updated: nowSec,
      subscription_tier: 'ULTRA',
      is_forbidden: false,
      model_forwarding_rules: {},
      models: [
        {
          name: 'gemini-4-argon',
          model_id: 'gemini-4-argon',
          display_name: 'Gemini 4 Argon',
          percentage: 80,
          percentage_known: true,
          reset_time: new Date((nowSec + 3600) * 1000).toISOString(),
          quota_source: 'live',
        },
        {
          name: 'gemini-4-carbon',
          model_id: 'gemini-4-carbon',
          display_name: 'Gemini 4 Carbon',
          percentage: 90,
          percentage_known: true,
          reset_time: new Date((nowSec + 3600) * 1000).toISOString(),
          quota_source: 'live',
        },
      ],
      quota_groups: [
        {
          group_id: 'group_argon',
          display_name: 'Gemini 4 Argon',
          family: 'argon',
          observed_at: nowSec,
          stale: false,
          source: 'live',
          buckets: [
            {
              bucket_id: 'b_argon_wk',
              window: 'weekly',
              remaining_fraction: 0.8,
              remaining_fraction_known: true,
              reset_time: new Date((nowSec + 3600) * 1000).toISOString(),
              observed_at: nowSec,
              stale: false,
              source: 'live',
            },
          ],
        },
        {
          group_id: 'group_carbon',
          display_name: 'Gemini 4 Carbon',
          family: 'carbon',
          observed_at: nowSec,
          stale: false,
          source: 'live',
          buckets: [
            {
              bucket_id: 'b_carbon_wk',
              window: 'weekly',
              remaining_fraction: 0.9,
              remaining_fraction_known: true,
              reset_time: new Date((nowSec + 3600) * 1000).toISOString(),
              observed_at: nowSec,
              stale: false,
              source: 'live',
            },
          ],
        },
      ],
    },
  });
  const argonRow = rows.find(r => r.pool_key === 'argon');
  const carbonRow = rows.find(r => r.pool_key === 'carbon');
  assert.ok(argonRow && carbonRow, '应提取出 argon 与 carbon 两个独立池快照');
  assert.equal(argonRow.excluded_subfamilies.includes('carbon'), false, 'argon 独立池不得按长度把无关 carbon 写入 excluded_subfamilies');
  assert.equal(carbonRow.excluded_subfamilies.includes('argon'), false);
});

test('v1.3.2 审计 P1/P2 静态契约回归: HUD dispose 守卫、双端英文词典行隐藏、macOS 构建号与 Windows 可选配置', async () => {
  const hudManager = await readFile(join(repoRoot, 'runtime/hud-manager.js'), 'utf8');
  assert.match(hudManager, /if\s*\(globalThis\.__GRAVITYBOX_ATTACH_HUD__\s*===\s*attachGlobalHudController\)/);
  assert.match(hudManager, /this\.externalRouteExcluded\s*\|\|\s*this\.internalRouteExcluded/);
  assert.match(hudManager, /attr\s*===\s*'data-theme'/);

  const macAssistant = await readFile(join(repoRoot, 'native/Assistant.swift'), 'utf8');
  assert.equal(macAssistant.includes('hudToggle.isEnabled = reachable && statusValue.mode != "unsupported"'), false);

  const macPrefs =
    (await readFile(join(repoRoot, 'native/Preferences.swift'), 'utf8')) +
    '\n' +
    (await readFile(join(repoRoot, 'native/Pages/PreferencesActions.swift'), 'utf8'));
  assert.match(macPrefs, /let hideDictionarySyncRow = \(!translationEffective && !isNativeUpstream\) \|\| isEnglishUI/);

  const pkgJson = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'));
  const [maj = 0, min = 0, pat = 0] = String(pkgJson.version || '').split('.').map(Number);
  const expectedMacBuild = String(maj * 10000 + min * 100 + pat);
  const macUpdate = (
    await Promise.all([
      readFile(join(repoRoot, 'native/AppUpdateManager.swift'), 'utf8'),
      readFile(join(repoRoot, 'native/Updater/AppUpdateManagerOps1.swift'), 'utf8'),
      readFile(join(repoRoot, 'native/Updater/AppUpdateManagerOps2.swift'), 'utf8'),
    ])
  ).join('\n');
  assert.match(macUpdate, new RegExp(`return buildStr\\.isEmpty \\? "${expectedMacBuild}" : buildStr`));
  assert.match(macUpdate, /func stripBalancedHtmlBlocks/);

  const winSettings = await readFile(join(repoRoot, 'windows/app/src/pages/SettingsPage.tsx'), 'utf8');
  assert.match(winSettings, /const hideDictionarySyncRow = \(!translationOn && !isNativeUpstream\) \|\| isEnglishUI/);

  const winConfigRs = await readFile(join(repoRoot, 'windows/app/src-tauri/src/config.rs'), 'utf8');
  assert.match(winConfigRs, /pub translation_enabled:\s*Option<bool>/);

  const winTokensCss = await readFile(join(repoRoot, 'windows/app/src/styles/tokens.css'), 'utf8');
  assert.match(winTokensCss, /\[data-backdrop\]\[data-theme="light"\]/);
  assert.match(winTokensCss, /--tray-bg:\s*#f3f5f9/);
});
