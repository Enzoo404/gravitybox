import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountsManager } from '../dist/accounts.js';
import { isAllowedCliCredentialPath, reconcileRollbackTransaction, restoreCliSnapshots } from '../dist/accounts/switch-cli-and-reconcile.js';
import { IdempotencyStore } from '../dist/ipc-idempotency.js';
import { executeRemotePricingSync } from '../dist/usage/pricing-remote-sync.js';
import { loadPricingSyncState } from '../dist/usage/pricing-local.js';
import { MockKeychainAdapter } from '../dist/accounts.js';
import { hudInstanceApplyMetricsToDom } from '../runtime/hud-instance-render.js';
import { tickTurnClockStep } from '../runtime/hud-clock.js';
import { resolveActivityPhaseFromDom } from '../runtime/hud-dom-activity-probe.js';

const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 };

test('H1 + L3: 2.40 unified OAuth 备份导出/导入往返保留 unified 标记，且邮箱校验拒绝超长与控制字符', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gb-audit-h1-'));
  t.after(() => rm(root, RM_OPTS));

  const srcState = join(root, 'src-state');
  const dstState = join(root, 'dst-state');
  const exportDir = join(root, 'export');
  await mkdir(exportDir, { recursive: true });
  const backupPath = join(exportDir, 'accounts-backup.json');

  const srcMgr = new AccountsManager(srcState);
  await srcMgr.init();
  await srcMgr.upsertAccount({
    email: 'unified-user@example.test',
    refreshToken: 'refresh-unified-1',
    accessToken: 'access-unified-1',
    expiresIn: 3600,
    unified: true,
  });
  await srcMgr.upsertAccount({
    email: 'legacy-user@example.test',
    refreshToken: 'refresh-legacy-1',
    accessToken: 'access-legacy-1',
    expiresIn: 3600,
    unified: false,
  });

  const exported = await srcMgr.exportAccountsBackup(backupPath, true);
  assert.equal(exported.count, 2);
  const rawBackup = JSON.parse(await readFile(backupPath, 'utf8'));
  const expUnified = rawBackup.accounts.find((a) => a.email === 'unified-user@example.test');
  const expLegacy = rawBackup.accounts.find((a) => a.email === 'legacy-user@example.test');
  assert.equal(expUnified?.token?.unified, true, '导出备份必须保留 2.40 unified: true 标记');
  assert.equal(expLegacy?.token?.unified, undefined, 'Legacy 账号不应误写 unified: true');

  const dstMgr = new AccountsManager(dstState);
  await dstMgr.init();
  const imported = await dstMgr.importAccountsFromJson([backupPath]);
  assert.equal(imported.imported, 2);
  const idx = await dstMgr.loadIndex();
  const impUnified = await dstMgr.getAccount(idx.accounts.find((a) => a.email === 'unified-user@example.test').id);
  const impLegacy = await dstMgr.getAccount(idx.accounts.find((a) => a.email === 'legacy-user@example.test').id);
  assert.equal(impUnified?.token?.unified, true, '导入后必须还原 unified: true');
  assert.equal(impLegacy?.token?.unified, undefined, '导入 Legacy 账号不应带 unified');

  // 更新账号显式切回 legacy 时必须清除粘滞 unified
  const downgradePath = join(exportDir, 'downgrade.json');
  await writeFile(downgradePath, JSON.stringify({
    accounts: [
      {
        email: 'unified-user@example.test',
        token: { refresh_token: 'refresh-unified-1', access_token: 'access-legacy-2', unified: false },
      },
    ],
  }));
  const updated = await dstMgr.importAccountsFromJson([downgradePath]);
  assert.equal(updated.updated, 1);
  const afterDowngrade = await dstMgr.getAccount(impUnified.id);
  assert.equal(afterDowngrade?.token?.unified, undefined, '显式导入 unified: false 必须清除粘滞标记');

  // L3: 超长邮箱与含控制字符邮箱必须被跳过
  const badPath = join(exportDir, 'bad-emails.json');
  await writeFile(badPath, JSON.stringify({
    accounts: [
      { email: `${'a'.repeat(315)}@example.test`, refresh_token: 'tok-long' },
      { email: 'bad\x07ctrl@example.test', refresh_token: 'tok-ctrl' },
    ],
  }));
  const badResult = await dstMgr.importAccountsFromJson([badPath]);
  assert.equal(badResult.imported, 0);
  assert.equal(badResult.skipped.length, 2);
});

test('L1: 配额刷新收割本机 Legacy 会话时清除粘滞 unified: true', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gb-audit-l1-'));
  t.after(() => rm(root, RM_OPTS));

  const mgr = new AccountsManager(join(root, 'state'));
  await mgr.init();
  const nowSec = Math.floor(Date.now() / 1000);
  const saved = await mgr.upsertAccount({
    email: 'slot-flip@example.test',
    refreshToken: 'refresh-unified-old',
    accessToken: 'access-unified-old',
    expiryTimestamp: nowSec + 3600,
    unified: true,
  });
  assert.equal(saved.token.unified, true);

  mgr.probeLiveLanguageServer = async () => ({
    email: 'slot-flip@example.test',
    name: 'Slot Flip',
    accountType: 'consumer',
    quota: {
      models: [{ name: 'gemini-test', percentage: 88, percentage_known: true, reset_time: '' }],
      quota_groups: [],
      last_updated: nowSec + 10,
      is_forbidden: false,
      model_forwarding_rules: {},
      refresh_state: { complete: true },
    },
  });
  mgr.harvestActiveSessionTokenIfMatched = async () => ({
    email: 'slot-flip@example.test',
    token: {
      access_token: 'access-legacy-new',
      refresh_token: 'refresh-legacy-new',
      expires_in: 3600,
      expiry_timestamp: nowSec + 3600,
      token_type: 'Bearer',
      email: 'slot-flip@example.test',
      project_id: null,
      oauth_client_key: null,
      is_gcp_tos: false,
      id_token: null,
    },
  });

  await mgr.refreshQuota(saved.id, { force: true });
  const reloaded = await mgr.getAccount(saved.id, { bypassCache: true });
  assert.equal(reloaded?.token?.refresh_token, 'refresh-legacy-new');
  assert.equal(reloaded?.token?.unified, undefined, '收割 Legacy 会话并落盘后不得保留粘滞 unified: true');
});

test('M1: 远程定价同步失败错误脱敏落盘与水合，不泄露带账密代理 URL', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gb-audit-m1-'));
  t.after(() => rm(root, RM_OPTS));

  const statePath = join(root, 'pricing-sync-state.json');
  const cachePath = join(root, 'pricing-remote-cache.json');
  const state = {
    lastRemoteSyncAt: 0,
    lastSyncSuccess: false,
    lastCheckAt: 0,
    lastCheckSuccess: false,
    nextAutoSyncAt: 0,
    lastSyncError: null,
    lastSyncedSourceUrl: '',
    lastSyncedVersion: '',
  };
  const leakedSecret = 'super-secret-proxy-pass';
  const originalFetch = globalThis.fetch;
  let fetchCalled = 0;
  globalThis.fetch = async () => {
    fetchCalled += 1;
    throw new Error(`connect failed via http://alice:${leakedSecret}@127.0.0.1:7890/proxy`);
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const now = Date.now();
  const result = await executeRemotePricingSync({
    candidateUrls: ['https://raw.githubusercontent.com/Enzoo404/gravitybox/main/pricing.json'],
    state,
    remotePricingCachePath: cachePath,
    pricingSyncStatePath: statePath,
    now,
  });
  assert.equal(fetchCalled, 1, '应通过本地 stub fetch 执行而不发真实外网请求');
  assert.equal(result.synced, false);
  assert.ok(result.error && !result.error.includes(leakedSecret), 'IPC 返回错误不得包含代理密码');
  assert.ok(result.error.includes('REDACTED') || result.error.includes('***'), `应命中脱敏逻辑: ${result.error}`);
  const persisted = await readFile(statePath, 'utf8');
  assert.ok(!persisted.includes(leakedSecret), '落盘 pricing-sync-state.json 不得包含代理密码');
  assert.ok(persisted.includes('REDACTED') || persisted.includes('***'), `落盘错误应为脱敏文本: ${persisted}`);

  // 水合历史残留未脱敏错误时同样脱敏
  await writeFile(statePath, JSON.stringify({
    version: 1,
    lastCheckAt: Date.now(),
    lastCheckSuccess: false,
    lastSyncError: `proxy http://bob:${leakedSecret}@127.0.0.1:8080 failed`,
  }));
  const hydratedState = { ...state, lastSyncError: null };
  await loadPricingSyncState(cachePath, statePath, hydratedState);
  assert.ok(hydratedState.lastSyncError && !hydratedState.lastSyncError.includes(leakedSecret));
});

test('M2: 切号回滚与 restoreCliSnapshots 强制校验 cliSnapshots[].path 白名单', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gb-audit-m2-'));
  t.after(() => rm(root, RM_OPTS));

  const stateDir = join(root, 'state');
  const geminiDir = join(root, 'gemini');
  const profile = join(root, 'profile');
  const evilTarget = join(root, 'evil-outside.txt');
  await mkdir(stateDir, { recursive: true });
  await mkdir(join(profile, 'User', 'globalStorage'), { recursive: true });

  const ctx = {
    stateDir,
    geminiDir,
    getProfile: () => profile,
    getTarget: () => ({ id: 'stable', appPath: '/Applications/Antigravity.app', dataDirName: 'antigravity' }),
    getJournalPath: () => join(stateDir, 'switch-journal.json'),
    getRollbackPath: () => join(stateDir, 'switch-rollback.json'),
    keychain: new MockKeychainAdapter(),
    database: () => { throw new Error('unexpected db open'); },
    getAccount: async () => null,
    invalidateRuntimeCaches: () => {},
  };

  assert.equal(isAllowedCliCredentialPath(ctx, evilTarget), false);
  assert.equal(isAllowedCliCredentialPath(ctx, `${geminiDir}/evil-symlink/../antigravity-cli/antigravity-oauth-token`), false);
  assert.equal(isAllowedCliCredentialPath(ctx, join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token')), true);

  // 1) restoreCliSnapshots 跳过非法路径，绝不创建外部文件
  const restoreRes = await restoreCliSnapshots(ctx, [
    { path: evilTarget, existedBefore: true, deletedAfter: true, before: 'pwned' },
  ]);
  assert.deepEqual(restoreRes.syncedPaths, []);
  assert.deepEqual(restoreRes.externalConflictPaths, [evilTarget]);
  await assert.rejects(() => readFile(evilTarget, 'utf8'));

  // 2) reconcileRollbackTransaction 拒绝非法 cliSnapshots 路径
  const dbPath = join(profile, 'User', 'globalStorage', 'state.vscdb');
  await writeFile(ctx.getRollbackPath(), JSON.stringify({
    version: 1,
    phase: 'committed',
    databasePath: dbPath,
    hadDatabase: false,
    rowsBefore: {},
    rowsAfter: {},
    files: [],
    keychainBefore: null,
    keychainAfter: null,
    cliSnapshots: [{ path: evilTarget, existedBefore: true, deletedAfter: true, before: 'pwned' }],
    originalJournal: { version: 1, status: 'completed', files: [], rowsBefore: {}, rowsAfter: {} },
  }));
  await assert.rejects(() => reconcileRollbackTransaction(ctx));
});

test('L5: IdempotencyStore 拒绝从符号链接 hydrate 或删除符号链接', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gb-audit-l5-'));
  t.after(() => rm(root, RM_OPTS));

  const realTarget = join(root, 'victim.json');
  const linkPath = join(root, 'idempotency-link.json');
  await writeFile(realTarget, JSON.stringify({
    version: 1,
    entries: [{
      key: 'injected-key',
      at: Date.now(),
      fingerprint: 'fp-1',
      result: { ok: true, injected: true },
    }],
  }));
  await symlink(realTarget, linkPath);

  const store = new IdempotencyStore({ persistPath: linkPath });
  // 1) 符号链接本身不得被 unlink，且真实文件完好
  const linkStat = await lstat(linkPath);
  assert.equal(linkStat.isSymbolicLink(), true, '符号链接不应被静默删除');
  // 2) 不得从符号链接水合任何条目（必须作为新 owner 而非 replay）
  let replayed = false;
  const reservedState = store.reserve('injected-key', 'fp-1', () => { replayed = true; });
  assert.equal(reservedState, 'owner', '不得通过符号链接水合幂等缓存');
  assert.equal(replayed, false);
});

test('L12: HUD 渲染边界（Infinity/负值/非法时间戳）与浮动输入框按钮隔离', () => {
  const attrs = new Map();
  const styles = new Map();
  const makeEl = (id) => ({
    textContent: '',
    className: '',
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    style: new Proxy({}, {
      set(_t, prop, val) {
        styles.set(`${id}.${String(prop)}`, val);
        return true;
      },
    }),
    setAttribute(k, v) {
      attrs.set(`${id}@${k}`, v);
    },
    removeAttribute(k) {
      attrs.delete(`${id}@${k}`);
    },
  });
  const els = new Map();
  const q = (sel) => {
    if (!els.has(sel)) els.set(sel, makeEl(sel));
    return els.get(sel);
  };

  const inst = {
    shadow: {},
    locale: 'zh-Hans',
    languageMode: 'zh-Hans',
    activityPhase: 'idle',
    isDark: true,
    isStreaming: false,
    hasActiveWork: false,
    isSubagentRunning: false,
    runningSubagentCount: 0,
    turnClockAnchor: null,
    contextPopoverNeedsWideLayout: false,
    activePopoverId: null,
    getShadowEl: q,
    getShadowCapsules: () => [],
    syncStreamingClass: () => {},
    isAwaitingPostIdleNewTurnFlush: () => false,
    isSameOrMigratedFirstTurn: () => false,
    capPostIdleBackendTurnSec: (v) => v,
    syncTurnClock: () => {},
    formatCompactTurnDuration: () => '0s',
    setTurnDurationText: () => {},
    syncSubagentTagElement: () => {},
    repositionActivePopover: () => {},
    t: (k, params) => (params ? `${k}:${JSON.stringify(params)}` : k),
    renderModelStagesList: () => {},
    buildSessionReadoutForAria: () => '0t',
    positionActivePopover: () => {},
    syncToolbarTier: () => {},
    getIsDark: () => true,
  };

  hudInstanceApplyMetricsToDom(inst, {
    availability: 'partial',
    observedAt: 'not-a-date',
    session: {
      turns: -3,
      steps: Infinity,
      compactionCount: Infinity,
      modelDurationSeconds: Infinity,
      toolDurationSeconds: -5,
      averageTtftSeconds: Infinity,
      outputTps: -99,
    },
    tokens: {
      totalTokens: Infinity,
      cacheWriteTokens: Infinity,
      reasoningTokens: Infinity,
      candidateTokens: -10,
    },
    context: {
      usedTokens: 500,
      capacityTokens: 1000,
      usedRatio: 0.5,
      breakdown: {
        cachedContextRatio: Infinity,
        uncachedContextRatio: -20,
      },
    },
  });

  const note = els.get('#hud-session-status-note')?.textContent || '';
  assert.ok(!note.includes('Invalid Date'), `非法时间戳不得渲染 Invalid Date: ${note}`);
  assert.equal(styles.get('#seg-sys.width'), '0.000%');
  assert.equal(styles.get('#seg-tool.width'), '0.000%');
  const exactSession = attrs.get('#hud-popover-session@data-exact-summary') || '';
  const exactTokens = attrs.get('#hud-popover-tokens@data-exact-summary') || '';
  assert.ok(!/Infinity|NaN|-\d/.test(exactSession), `session exact summary 不得含异常数: ${exactSession}`);
  assert.ok(!/Infinity|NaN|-\d/.test(exactTokens), `tokens exact summary 不得含异常数: ${exactTokens}`);

  // observedAt: 0 哨兵值不得渲染 1970-01-01 Epoch 时间
  hudInstanceApplyMetricsToDom(inst, {
    availability: 'cached',
    observedAt: 0,
    session: { turns: 1, steps: 1 },
    tokens: { totalTokens: 10 },
    context: { usedTokens: 10, capacityTokens: 100, usedRatio: 0.1 },
  });
  const zeroTsNote = els.get('#hud-session-status-note')?.textContent || '';
  assert.ok(!zeroTsNote.includes('noteTimeParen'), `observedAt: 0 不得渲染时间戳: ${zeroTsNote}`);

  // hud-clock.js tickTurnClockStep 同样防护 Infinity 与负值
  const clockInst = {
    ...inst,
    isStreaming: true,
    hasActiveWork: true,
    host: { hasAttribute: () => false },
    hostMountedInDom: false,
    turnClockAnchor: { baseSeconds: 1, anchorMs: 0, turns: 1 },
    modelClockAnchor: { baseSeconds: 2.5, anchorMs: 0 },
    toolClockAnchor: null,
    lastMetrics: {
      session: {
        turns: -2,
        steps: Infinity,
        compactionCount: Infinity,
        modelDurationSeconds: 2.5,
        toolDurationSeconds: -5,
        averageTtftSeconds: Infinity,
        outputTps: -99,
      },
    },
    stopTurnClock: () => {},
    updateSubClockDom: () => true,
    getLiveClockSeconds: () => 2.5,
    turnHighWaterMark: null,
  };
  tickTurnClockStep(clockInst);
  const clockExactSession = attrs.get('#hud-popover-session@data-exact-summary') || '';
  assert.ok(clockExactSession.includes('modelSec=2.50'), `hud-clock 应写入精确摘要: ${clockExactSession}`);
  assert.ok(!/Infinity|NaN|-\d/.test(clockExactSession), `hud-clock exact summary 不得含异常数: ${clockExactSession}`);

  // 浮动输入框里的 Stop 按钮不得触发前台生成态
  const floatingStopBtn = {
    getAttribute: (k) => (k === 'aria-label' ? 'Stop generating' : ''),
    className: '',
    textContent: 'Stop generating',
    closest: (sel) => (sel.includes('aux-pane-floating-composer') ? {} : null),
  };
  const mockView = {
    matches: () => false,
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: (sel) => (sel.includes('button') ? [floatingStopBtn] : []),
  };
  const phase = resolveActivityPhaseFromDom(mockView, null, { isSubpane: true, buttons: [floatingStopBtn] });
  assert.equal(phase, 'idle', '浮动输入框内的 Stop 按钮不得触发活动态');
});
