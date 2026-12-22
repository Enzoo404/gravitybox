import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getActiveLocale, setActiveLocale } from '../dist/i18n.js';
import { handleUsageReadCommand } from '../dist/ipc/handlers/read-usage.js';
import { handleLocalizationWriteCommand } from '../dist/ipc/handlers/write-localization.js';
import { handleSystemWriteCommand } from '../dist/ipc/handlers/write-system.js';
import { handleUsageWriteCommand } from '../dist/ipc/handlers/write-usage.js';
import { setRuntimeProxyConfig } from '../dist/proxy.js';

function createMockCtx(overrides = {}) {
  const calls = [];
  const stateDir = overrides.stateDir ?? '';
  const controller = {
    snapshot: () => ({ running: true, hud: true }),
    configureHud: async (enabled) => {
      calls.push(['configureHud', enabled]);
    },
    setPrivacyMaskAccounts: async (enabled) => {
      calls.push(['setPrivacyMaskAccounts', enabled]);
    },
    maintenancePreflight: async () => ({ ok: true, preflight: 'ready' }),
    configureShortcut: async (enabled) => {
      calls.push(['configureShortcut', enabled]);
    },
    pause: async () => {
      calls.push(['pause']);
    },
    resume: async () => {
      calls.push(['resume']);
    },
    toggleLanguage: async () => {
      calls.push(['toggleLanguage']);
    },
    ...(overrides.controller ?? {}),
  };

  const usageManager = {
    getPricingSyncStatus: async () => ({ enabled: false, version: '2026-06-15' }),
    ledgerReview: async () => ({ totalEvents: 10 }),
    releaseSnapshot: (id) => {
      calls.push(['releaseSnapshot', id]);
    },
    getUsageEvents: async (...args) => {
      calls.push(['getUsageEvents', ...args]);
      return { rows: [], total: 0, offset: 0, limit: 50, has_more: false };
    },
    getUsageConversations: async (...args) => {
      calls.push(['getUsageConversations', ...args]);
      return { rows: [], total: 0, offset: 0, limit: 50, has_more: false, sort_by: args[2] };
    },
    getUsageSummary: async (...args) => {
      calls.push(['getUsageSummary', ...args]);
      const emptyPeriod = {
        totals: {
          request_count: 1,
          input_tokens: 100,
          output_tokens: 50,
          cached_tokens: 0,
          cache_write_tokens: 0,
          total_tokens: 150,
          estimated_usd: 0.01,
        },
        by_model: [],
      };
      return {
        generated_at: 1_780_000_000,
        snapshot_id: 'snap-1',
        available_environments: [{ id: 'local', kind: 'local' }],
        available_accounts: [],
        daily_trends: [],
        today_hourly: [],
        today: emptyPeriod,
        last_7_days: emptyPeriod,
        last_30_days: emptyPeriod,
        all_time: emptyPeriod,
      };
    },
    previewRevalueHistory: async (mode) => ({ previewId: 'prev-1', mode, affected: 3 }),
    revalueHistory: async (confirm, opts) => ({ confirm, ...opts, updated: 3 }),
    restoreRevalueHistory: async (previewId, confirm) => ({ previewId, confirm, restored: 3 }),
    setAutoRemotePricingSync: (enabled) => {
      calls.push(['setAutoRemotePricingSync', enabled]);
    },
    syncRemotePricing: async (url, force) => {
      calls.push(['syncRemotePricing', url, force]);
      return { synced: true };
    },
    resetRemotePricingFailureCooldown: () => true,
    isAutoRemotePricingSyncEnabled: () => true,
    ...(overrides.usageManager ?? {}),
  };

  const dictionaryFeed = {
    getStatus: () => ({ enabled: true, version: 'dict-1' }),
    resetFailureCooldown: () => true,
    isAutoSyncEnabled: () => true,
    setAutoSyncEnabled: async (enabled) => {
      calls.push(['setAutoSyncEnabled', enabled]);
    },
    syncNow: async (opts) => {
      calls.push(['dictSyncNow', opts]);
      return { updated: true };
    },
    clearRemoteCache: async () => {
      calls.push(['clearRemoteCache']);
      return { enabled: false, version: 'bundled' };
    },
    ...(overrides.dictionaryFeed ?? {}),
  };

  const cacheMaintenance = {
    smartClear: async (opts) => ({ ok: true, cleared: opts }),
    clear: async (token, selectedNames) => ({ ok: true, token, selectedNames }),
    restore: async (id) => ({ ok: true, restoredId: id }),
    hasRunningConversation: async () => false,
    ...(overrides.cacheMaintenance ?? {}),
  };

  const ctx = {
    stateDir,
    fixture: Boolean(overrides.fixture),
    signal: overrides.signal,
    controller,
    usageManager,
    dictionaryFeed,
    tasks: {
      list: () => overrides.runningTasks ?? [],
    },
    store: {
      reload: async () => {
        calls.push(['store.reload']);
      },
    },
    getAccountSyncedAt: () => overrides.accountSyncedAt ?? 1,
    syncActiveOfficialModelsToUsageManager: async () => {
      calls.push(['syncActiveOfficialModelsToUsageManager']);
    },
    ensureDictionaryFeedHydrated: async () => {
      calls.push(['ensureDictionaryFeedHydrated']);
    },
    syncActiveAccountToUsageManager: async () => {
      calls.push(['syncActiveAccountToUsageManager']);
    },
    runBoundedRemoteSyncForDemand: async (timeoutMs) => {
      calls.push(['runBoundedRemoteSyncForDemand', timeoutMs]);
    },
    syncRemoteTargetStateAndMaybeTriggerSync: () => {
      calls.push(['syncRemoteTargetStateAndMaybeTriggerSync']);
    },
    setCachedLocalUsageSyncedAtSec: (sec) => {
      calls.push(['setCachedLocalUsageSyncedAtSec', sec]);
    },
    buildUnifiedEnvironmentSnapshot: (input) => ({ environments: input.availableEnvironments ?? [] }),
    buildPricingCatalogPayload: async () => ({ pricingVersion: '2026-06-15' }),
    maybeScheduleAutoPricingSync: (reason) => {
      calls.push(['maybeScheduleAutoPricingSync', reason]);
    },
    maybeScheduleAutoDictionarySync: (reason) => {
      calls.push(['maybeScheduleAutoDictionarySync', reason]);
    },
    saveRuntimePreferences: async (prefs) => {
      calls.push(['saveRuntimePreferences', prefs]);
    },
    awaitWriteChain: async () => {
      calls.push(['awaitWriteChain']);
    },
    awaitWriteAndCacheChains: async () => {
      calls.push(['awaitWriteAndCacheChains']);
    },
    getCacheMaintenance: async () => cacheMaintenance,
    applyLocalePreference: async (requested, resolved) => {
      calls.push(['applyLocalePreference', requested, resolved]);
    },
    setExplicitTranslationPreference: (enabled) => {
      calls.push(['setExplicitTranslationPreference', enabled]);
    },
    cancelRunningDeepScan: () => {
      calls.push(['cancelRunningDeepScan']);
    },
    ensureDictionaryReady: async () => {
      calls.push(['ensureDictionaryReady']);
    },
    runShutdownCleanup: async (opts) => {
      calls.push(['runShutdownCleanup', opts]);
    },
  };

  return { ctx, calls };
}

test('handleUsageReadCommand 覆盖状态、事件分页、对话排序、自定义区间、取消信号与未知命令', async () => {
  const { ctx, calls } = createMockCtx();
  const replies = [];
  const reply = (payload) => replies.push(payload);

  assert.equal(await handleUsageReadCommand('unknown_cmd', {}, reply, ctx), false);

  assert.equal(await handleUsageReadCommand('pricing_sync_status', {}, reply, ctx), true);
  assert.equal(replies.at(-1).ok, true);
  assert.equal(await handleUsageReadCommand('dictionary_sync_status', {}, reply, ctx), true);
  assert.equal(await handleUsageReadCommand('usage_ledger_review', {}, reply, ctx), true);
  assert.equal(await handleUsageReadCommand('usage_snapshot_release', { snapshotId: 'snap-9' }, reply, ctx), true);
  assert.ok(calls.some((c) => c[0] === 'releaseSnapshot' && c[1] === 'snap-9'));

  // usage_events: custom range with snapshotId omits redundant customRange parsing when no explicit dates
  assert.equal(
    await handleUsageReadCommand(
      'usage_events',
      { period: 'custom', snapshotId: 'snap-1', offset: 0, limit: 20, conversationId: 'abcdef123456' },
      reply,
      ctx,
    ),
    true,
  );
  const evCall = calls.find((c) => c[0] === 'getUsageEvents');
  assert.equal(evCall[1], 'custom');
  assert.equal(evCall[10], undefined);
  assert.equal(evCall[13], 'abcdef123456');

  // usage_conversations: normalizes invalid sortBy to 'cost' and forces remote sync when force=true
  assert.equal(
    await handleUsageReadCommand(
      'usage_conversations',
      { period: '7d', sortBy: 'invalid_sort', force: true, offset: 0, limit: 50 },
      reply,
      ctx,
    ),
    true,
  );
  const convCall = calls.find((c) => c[0] === 'getUsageConversations');
  assert.equal(convCall[3], 'cost');
  assert.ok(calls.some((c) => c[0] === 'runBoundedRemoteSyncForDemand'));

  // usage_summary updates local sync timestamp
  assert.equal(await handleUsageReadCommand('usage_summary', { period: 'today' }, reply, ctx), true);
  assert.ok(calls.some((c) => c[0] === 'setCachedLocalUsageSyncedAtSec' && c[1] === 1_780_000_000));

  // api_pricing_get merges catalog payload and status
  assert.equal(await handleUsageReadCommand('api_pricing_get', {}, reply, ctx), true);
  assert.equal(replies.at(-1).pricingVersion, '2026-06-15');

  // Aborted signal returns ok:false aborted without calling usageManager
  const ac = new AbortController();
  ac.abort();
  const aborted = createMockCtx({ signal: ac.signal });
  const abortedReplies = [];
  assert.equal(
    await handleUsageReadCommand('usage_events', { period: 'today' }, (p) => abortedReplies.push(p), aborted.ctx),
    true,
  );
  assert.deepEqual(abortedReplies[0], { ok: false, error: 'aborted' });

  // usage_events: explicit custom range without snapshotId, force=true, invalid period fallback, sync rejection swallowed
  const evForce = createMockCtx({
    accountSyncedAt: 0,
  });
  evForce.ctx.syncActiveAccountToUsageManager = async () => {
    throw new Error('transient account sync failure');
  };
  const evForceReplies = [];
  assert.equal(
    await handleUsageReadCommand(
      'usage_events',
      {
        period: 'custom',
        startDate: '2026-06-01',
        endDate: '2026-06-03',
        force: true,
        accountId: 'acc-1',
        environmentId: 'ssh:box',
        pinSnapshot: true,
        cursor: 'cur-1',
        offset: 0,
        limit: 10,
      },
      (p) => evForceReplies.push(p),
      evForce.ctx,
    ),
    true,
  );
  const evCustomCall = evForce.calls.find((c) => c[0] === 'getUsageEvents');
  assert.equal(evCustomCall[1], 'custom');
  assert.ok(evCustomCall[10] && evCustomCall[10].startDate === '2026-06-01');
  assert.equal(evCustomCall[6], true);
  assert.equal(evCustomCall[7], true);
  assert.equal(evCustomCall[8], 'acc-1');
  assert.equal(evCustomCall[9], 'ssh:box');
  assert.equal(evCustomCall[11], 'cur-1');

  // usage_events: invalid period falls back to 'today', background sync failure swallowed
  const evFallback = createMockCtx({ accountSyncedAt: 100 });
  evFallback.ctx.syncActiveAccountToUsageManager = async () => {
    throw new Error('bg sync failure');
  };
  assert.equal(
    await handleUsageReadCommand(
      'usage_events',
      { period: 'invalid_period', query: 'flash', offset: 0, limit: 5 },
      () => {},
      evFallback.ctx,
    ),
    true,
  );
  const evFbCall = evFallback.calls.find((c) => c[0] === 'getUsageEvents');
  assert.equal(evFbCall[1], 'today');
  assert.ok(evFallback.calls.some((c) => c[0] === 'syncRemoteTargetStateAndMaybeTriggerSync'));

  // usage_conversations: custom range with explicit startSec/endExclusiveSec, accountSyncedAt=0 sync rejection, invalid period fallback, aborted signal
  const convCustom = createMockCtx({ accountSyncedAt: 0 });
  convCustom.ctx.syncActiveAccountToUsageManager = async () => {
    throw new Error('conv sync fail');
  };
  assert.equal(
    await handleUsageReadCommand(
      'usage_conversations',
      {
        period: 'custom',
        startSec: 1_780_000_000,
        endExclusiveSec: 1_780_086_400,
        sortBy: 'tokens',
        accountId: 'acc-2',
        environmentId: 'local',
        pinSnapshot: true,
        offset: 0,
        limit: 25,
      },
      () => {},
      convCustom.ctx,
    ),
    true,
  );
  const convCustomCall = convCustom.calls.find((c) => c[0] === 'getUsageConversations');
  assert.equal(convCustomCall[1], 'custom');
  assert.equal(convCustomCall[3], 'tokens');
  assert.ok(convCustomCall[11] && convCustomCall[11].startSec === 1_780_000_000);
  assert.ok(convCustom.calls.some((c) => c[0] === 'syncRemoteTargetStateAndMaybeTriggerSync'));

  const convBgFail = createMockCtx({ accountSyncedAt: 100 });
  convBgFail.ctx.syncActiveAccountToUsageManager = async () => {
    throw new Error('conv bg fail');
  };
  assert.equal(
    await handleUsageReadCommand('usage_conversations', { period: 'bogus', snapshotId: 'snap-x' }, () => {}, convBgFail.ctx),
    true,
  );
  assert.equal(convBgFail.calls.find((c) => c[0] === 'getUsageConversations')[1], 'today');

  const convAbortReplies = [];
  assert.equal(
    await handleUsageReadCommand(
      'usage_conversations',
      { period: 'today' },
      (p) => convAbortReplies.push(p),
      aborted.ctx,
    ),
    true,
  );
  assert.deepEqual(convAbortReplies[0], { ok: false, error: 'aborted' });

  // usage_summary: custom range, force=true, accountSyncedAt=0 sync fail, generated_at=0 skips sync timestamp, filtered scope, aborted signal
  const sumCustom = createMockCtx({
    accountSyncedAt: 0,
    usageManager: {
      getUsageSummary: async (...args) => {
        sumCustom.calls.push(['getUsageSummary', ...args]);
        const emptyPeriod = {
          totals: {
            request_count: 0,
            input_tokens: 0,
            output_tokens: 0,
            cached_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 0,
            estimated_usd: 0,
          },
          by_model: [],
        };
        return {
          generated_at: 0,
          snapshot_id: 'snap-custom',
          available_environments: [],
          available_accounts: [],
          daily_trends: [],
          today_hourly: [],
          today: emptyPeriod,
          last_7_days: emptyPeriod,
          last_30_days: emptyPeriod,
          all_time: emptyPeriod,
          custom: emptyPeriod,
        };
      },
    },
  });
  sumCustom.ctx.syncActiveAccountToUsageManager = async () => {
    throw new Error('sum sync fail');
  };
  const sumReplies = [];
  assert.equal(
    await handleUsageReadCommand(
      'usage_summary',
      {
        period: 'custom',
        startDate: '2026-06-01',
        endDate: '2026-06-02',
        force: true,
        accountId: 'acc-1',
        environmentId: 'local',
      },
      (p) => sumReplies.push(p),
      sumCustom.ctx,
    ),
    true,
  );
  assert.equal(sumCustom.calls.some((c) => c[0] === 'setCachedLocalUsageSyncedAtSec'), false);
  assert.equal(sumCustom.calls.some((c) => c[0] === 'runBoundedRemoteSyncForDemand'), true);
  const sumCall = sumCustom.calls.find((c) => c[0] === 'getUsageSummary');
  assert.equal(sumCall[1], true);
  assert.equal(sumCall[2], 'acc-1');
  assert.equal(sumCall[3], 'local');
  assert.ok(sumCall[4] && sumCall[4].startDate === '2026-06-01');

  const sumBgFail = createMockCtx({ accountSyncedAt: 100 });
  sumBgFail.ctx.syncActiveAccountToUsageManager = async () => {
    throw new Error('sum bg fail');
  };
  assert.equal(await handleUsageReadCommand('usage_summary', { period: '7d' }, () => {}, sumBgFail.ctx), true);

  const sumAbortReplies = [];
  assert.equal(
    await handleUsageReadCommand('usage_summary', { period: 'today' }, (p) => sumAbortReplies.push(p), aborted.ctx),
    true,
  );
  assert.deepEqual(sumAbortReplies[0], { ok: false, error: 'aborted' });
});

test('handleUsageWriteCommand 校验重估模式、落盘偏好并严格拦截外部 feedUrl/url 安全红线', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-ipc-usage-write-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const { ctx, calls } = createMockCtx({ stateDir: dir });
  const replies = [];
  const reply = (p) => replies.push(p);

  assert.equal(await handleUsageWriteCommand('unknown_write', {}, reply, ctx), 'unhandled');

  assert.equal(await handleUsageWriteCommand('api_pricing_revalue_preview', {}, reply, ctx), 'replied');
  assert.equal(replies.at(-1).preview.mode, 'force_all');

  assert.equal(
    await handleUsageWriteCommand(
      'api_pricing_revalue',
      { mode: 'unpriced_only', confirm: true, previewId: 'p1' },
      reply,
      ctx,
    ),
    'replied',
  );
  assert.equal(replies.at(-1).mode, 'unpriced_only');

  await assert.rejects(
    () => handleUsageWriteCommand('api_pricing_revalue_preview', { mode: 'bogus_mode' }, reply, ctx),
    /Unsupported revalue mode/,
  );

  assert.equal(
    await handleUsageWriteCommand('api_pricing_revalue_rollback', { previewId: 'p1', confirm: true }, reply, ctx),
    'replied',
  );
  assert.equal(replies.at(-1).restored, 3);

  assert.equal(await handleUsageWriteCommand('pricing_sync_set', { enabled: true }, reply, ctx), 'replied');
  const savedPref = JSON.parse(await readFile(join(dir, 'pricing-preferences.json'), 'utf8'));
  assert.deepEqual(savedPref, { enabled: true });
  assert.ok(calls.some((c) => c[0] === 'maybeScheduleAutoPricingSync' && c[1] === 'enabled'));

  // Security redline: reject external feedUrl or url
  await assert.rejects(() =>
    handleUsageWriteCommand('pricing_sync_check', { feedUrl: 'https://evil.example.invalid/feed.json' }, reply, ctx),
  );
  await assert.rejects(() =>
    handleUsageWriteCommand('pricing_sync_check', { url: 'https://evil.example.invalid/feed.json' }, reply, ctx),
  );

  assert.equal(await handleUsageWriteCommand('pricing_sync_check', {}, reply, ctx), 'replied');
  assert.equal(replies.at(-1).synced, true);
});

test('handleSystemWriteCommand 覆盖代理脱敏与同步触发、HUD/隐私开关与维护前置门禁', async (t) => {
  t.after(() => setRuntimeProxyConfig({ mode: 'off', manualUrl: '' }));
  const { ctx, calls } = createMockCtx();
  const replies = [];
  const reply = (p) => replies.push(p);

  assert.equal(await handleSystemWriteCommand('unknown_sys', {}, reply, ctx), 'unhandled');

  assert.equal(
    await handleSystemWriteCommand(
      'proxy_set',
      { mode: 'manual', manualUrl: 'http://alice:super-secret@127.0.0.1:7890' },
      reply,
      ctx,
    ),
    'replied',
  );
  const proxyReply = replies.at(-1).proxy;
  assert.equal(proxyReply.mode, 'manual');
  assert.equal(proxyReply.hasCredentials, true);
  assert.equal(proxyReply.manualUrl.includes('super-secret'), false);
  assert.ok(calls.some((c) => c[0] === 'maybeScheduleAutoDictionarySync' && c[1] === 'proxy_updated'));
  assert.ok(calls.some((c) => c[0] === 'maybeScheduleAutoPricingSync' && c[1] === 'proxy_updated'));

  assert.equal(await handleSystemWriteCommand('hud_set', { enabled: false }, reply, ctx), 'replied');
  assert.ok(calls.some((c) => c[0] === 'configureHud' && c[1] === false));

  assert.equal(await handleSystemWriteCommand('privacy_mask_set', { enabled: true }, reply, ctx), 'replied');
  assert.equal(replies.at(-1).privacyMaskAccounts, true);

  assert.equal(await handleSystemWriteCommand('maintenance_smart_clear', { scopes: ['cache'] }, reply, ctx), 'replied');
  assert.equal(
    await handleSystemWriteCommand('maintenance_clear', { token: 'tok-1', selectedNames: ['a'] }, reply, ctx),
    'replied',
  );
  assert.equal(await handleSystemWriteCommand('maintenance_restore', { id: 'snap-2' }, reply, ctx), 'replied');
  assert.equal(replies.at(-1).restoredId, 'snap-2');
  assert.equal(await handleSystemWriteCommand('maintenance_preflight', {}, reply, ctx), 'replied');

  // Running task or running conversation blocks maintenance_preflight
  const busyTask = createMockCtx({ runningTasks: [{ state: 'running' }] });
  await assert.rejects(() => handleSystemWriteCommand('maintenance_preflight', {}, reply, busyTask.ctx));

  const busyConv = createMockCtx({ cacheMaintenance: { hasRunningConversation: async () => true } });
  await assert.rejects(() => handleSystemWriteCommand('maintenance_preflight', {}, reply, busyConv.ctx));
});

test('handleLocalizationWriteCommand 覆盖英文模式阻断汉化、语言偏好、词典同步与 fixture 快捷键保护', async (t) => {
  const prevLocale = getActiveLocale();
  t.after(() => setActiveLocale(prevLocale));

  const { ctx, calls } = createMockCtx({ fixture: false });
  const replies = [];
  const reply = (p) => replies.push(p);

  assert.equal(await handleLocalizationWriteCommand('unknown_l10n', {}, reply, ctx), 'unhandled');
  await assert.rejects(() => handleLocalizationWriteCommand('shortcut_set', { enabled: true }, reply, ctx));
  await assert.rejects(() => handleLocalizationWriteCommand('toggle', {}, reply, ctx));

  assert.equal(await handleLocalizationWriteCommand('dictionary_sync_set', { enabled: true }, reply, ctx), 'replied');
  assert.equal(await handleLocalizationWriteCommand('dictionary_sync_check', {}, reply, ctx), 'replied');
  assert.equal(await handleLocalizationWriteCommand('dictionary_sync_clear', {}, reply, ctx), 'replied');
  assert.equal(await handleLocalizationWriteCommand('language_set', { language: 'en' }, reply, ctx), 'status');
  assert.ok(calls.some((c) => c[0] === 'applyLocalePreference' && c[1] === 'en' && c[2] === 'en'));

  // English UI locale refuses enabling translation
  setActiveLocale('en');
  assert.equal(await handleLocalizationWriteCommand('translation_set', { enabled: true }, reply, ctx), 'replied');
  assert.equal(replies.at(-1).ok, false);
  assert.equal(replies.at(-1).errorCode, 'translation_unavailable_in_english');

  assert.equal(await handleLocalizationWriteCommand('resume', {}, reply, ctx), 'replied');
  assert.equal(replies.at(-1).errorCode, 'translation_unavailable_in_english');

  // Disabling translation is always allowed even in English
  assert.equal(await handleLocalizationWriteCommand('translation_set', { enabled: false }, reply, ctx), 'status');
  assert.equal(await handleLocalizationWriteCommand('pause', {}, reply, ctx), 'status');

  // zh-Hans allows enabling translation and reload
  setActiveLocale('zh-Hans');
  assert.equal(await handleLocalizationWriteCommand('translation_set', { enabled: true }, reply, ctx), 'status');
  assert.equal(await handleLocalizationWriteCommand('reapply', {}, reply, ctx), 'status');
  assert.equal(await handleLocalizationWriteCommand('reload', {}, reply, ctx), 'status');

  // Fixture mode permits shortcut_set and toggle
  const fix = createMockCtx({ fixture: true });
  assert.equal(await handleLocalizationWriteCommand('shortcut_set', { enabled: true }, reply, fix.ctx), 'replied');
  assert.equal(await handleLocalizationWriteCommand('toggle', {}, reply, fix.ctx), 'status');
});
