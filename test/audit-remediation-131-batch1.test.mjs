import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';

import { AccountSwitchService } from '../dist/account-switch.js';
import { AccountsManager, decodeKeychainOauthPayload } from '../dist/accounts.js';
import { CDP } from '../dist/cdp.js';
import { Controller } from '../dist/controller.js';
import { IdempotencyStore } from '../dist/ipc-idempotency.js';

async function initStateDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT);`);
  } finally {
    db.close();
  }
}

async function readDbOauthRow(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db
      .prepare(`SELECT value FROM ItemTable WHERE key='antigravityUnifiedStateSync.oauthToken';`)
      .get();
    return typeof row?.value === 'string' ? row.value.trim() : '';
  } finally {
    db.close();
  }
}

test('2-01: 切号 SQLite 已提交但 finish(true) 回执丢失时，不回滚索引与钥匙串且保留一致状态', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gb-201-'));
  try {
    const stateDir = join(root, 'state');
    const profileDir = join(root, 'profile');
    const homeDir = join(root, 'home');
    const dbDir = join(profileDir, 'User', 'globalStorage');
    await mkdir(join(stateDir, 'accounts'), { recursive: true });
    await mkdir(dbDir, { recursive: true });
    await mkdir(homeDir, { recursive: true });

    const dbPath = join(dbDir, 'state.vscdb');
    await initStateDb(dbPath);

    const accOld = {
      id: 'acc-old',
      email: 'old@example.invalid',
      name: 'Old',
      token: { access_token: 'old-access', refresh_token: 'old-refresh', expires_in: 3600, expiry_timestamp: 9999999999 },
      created_at: 1,
      last_used: 1,
    };
    const accNew = {
      id: 'acc-new',
      email: 'new@example.invalid',
      name: 'New',
      token: { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600, expiry_timestamp: 9999999999 },
      created_at: 2,
      last_used: 2,
    };
    await writeFile(join(stateDir, 'accounts', 'acc-old.json'), JSON.stringify(accOld, null, 2) + '\n');
    await writeFile(join(stateDir, 'accounts', 'acc-new.json'), JSON.stringify(accNew, null, 2) + '\n');
    await writeFile(
      join(stateDir, 'accounts.json'),
      JSON.stringify({
        version: '2.0',
        current_account_id: 'acc-old',
        current_target_ide: 'app',
        accounts: [
          { id: 'acc-old', email: 'old@example.invalid', name: 'Old', created_at: 1, last_used: 1 },
          { id: 'acc-new', email: 'new@example.invalid', name: 'New', created_at: 2, last_used: 2 },
        ],
      }, null, 2) + '\n',
    );

    const keychainStore = new Map([['gemini:antigravity', JSON.stringify({ access_token: 'old-access', refresh_token: 'old-refresh' })]]);
    const keychain = {
      payloadEncoding: 'utf8',
      async readPassword(s, a) { return keychainStore.get(`${s}:${a}`) ?? null; },
      async writePassword(s, a, v) { keychainStore.set(`${s}:${a}`, v); },
      async deletePassword(s, a) { keychainStore.delete(`${s}:${a}`); },
    };

    const manager = new AccountsManager(stateDir, { keychain });
    let firstDbOpen = true;
    const svc = new AccountSwitchService(manager, {
      stateDir,
      profile: profileDir,
      homeDir,
      keychain,
      isRunning: async () => false,
    });
    const origDatabase = svc.database.bind(svc);
    svc.database = (p) => {
      const tx = origDatabase(p);
      if (firstDbOpen) {
        firstDbOpen = false;
        const origFinish = tx.finish.bind(tx);
        tx.finish = async (commit) => {
          await origFinish(commit);
          if (commit) {
            throw new Error('simulated lost COMMIT ack after durable commit');
          }
        };
      }
      return tx;
    };

    const res = await svc.switchAccount('acc-new');
    assert.equal(res.switchedTo, 'new@example.invalid');
    const finalDbRow = await readDbOauthRow(dbPath);
    assert.ok(finalDbRow.length > 0, 'SQLite 应已提交为新账号 oauthToken');
    const finalIndex = JSON.parse(await readFile(join(stateDir, 'accounts.json'), 'utf8'));
    assert.equal(finalIndex.current_account_id, 'acc-new', 'accounts.json 不得被错误回滚为旧账号');
    const finalKeychain = keychainStore.get('gemini:antigravity') ?? '';
    const decodedKeychain = decodeKeychainOauthPayload(finalKeychain) ?? '';
    assert.ok(decodedKeychain.includes('new-access'), '钥匙串不得被错误回滚为旧凭据');
    const finalJournal = JSON.parse(await readFile(join(stateDir, 'account-switch-journal-stable.json'), 'utf8'));
    assert.equal(finalJournal.status, 'complete', '已落盘提交不得被错误写为 rolled-back');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('2-01b: 切号 finish(true) 回执丢失且无法复核 SQLite 时，保留 pending 与恢复凭据绝不盲目回滚', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gb-201b-'));
  try {
    const stateDir = join(root, 'state');
    const profileDir = join(root, 'profile');
    const homeDir = join(root, 'home');
    const dbDir = join(profileDir, 'User', 'globalStorage');
    await mkdir(join(stateDir, 'accounts'), { recursive: true });
    await mkdir(dbDir, { recursive: true });
    await mkdir(homeDir, { recursive: true });

    const dbPath = join(dbDir, 'state.vscdb');
    await initStateDb(dbPath);

    const accNew = {
      id: 'acc-new',
      email: 'new@example.invalid',
      name: 'New',
      token: { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600, expiry_timestamp: 9999999999 },
      created_at: 2,
      last_used: 2,
    };
    await writeFile(join(stateDir, 'accounts', 'acc-new.json'), JSON.stringify(accNew, null, 2) + '\n');
    await writeFile(
      join(stateDir, 'accounts.json'),
      JSON.stringify({
        version: '2.0',
        current_account_id: 'acc-old',
        current_target_ide: 'app',
        accounts: [{ id: 'acc-new', email: 'new@example.invalid', name: 'New', created_at: 2, last_used: 2 }],
      }, null, 2) + '\n',
    );

    const keychainStore = new Map([['gemini:antigravity', JSON.stringify({ access_token: 'old-access', refresh_token: 'old-refresh' })]]);
    const keychain = {
      payloadEncoding: 'utf8',
      async readPassword(s, a) { return keychainStore.get(`${s}:${a}`) ?? null; },
      async writePassword(s, a, v) { keychainStore.set(`${s}:${a}`, v); },
      async deletePassword(s, a) { keychainStore.delete(`${s}:${a}`); },
    };

    const manager = new AccountsManager(stateDir, { keychain });
    let openCount = 0;
    const svc = new AccountSwitchService(manager, {
      stateDir,
      profile: profileDir,
      homeDir,
      keychain,
      isRunning: async () => false,
    });
    const origDatabase = svc.database.bind(svc);
    svc.database = (p) => {
      openCount += 1;
      if (openCount === 1) {
        const tx = origDatabase(p);
        const origFinish = tx.finish.bind(tx);
        tx.finish = async (commit) => {
          await origFinish(commit);
          if (commit) throw new Error('commit ack lost');
        };
        return tx;
      }
      // 模拟第二次复核数据库不可读
      return {
        async begin() { throw new Error('db unreadable'); },
        async rows() { return {}; },
        async replace() {},
        async finish() {},
        async close() {},
      };
    };

    await assert.rejects(() => svc.switchAccount('acc-new'));
    const finalJournal = JSON.parse(await readFile(join(stateDir, 'account-switch-journal-stable.json'), 'utf8'));
    assert.equal(finalJournal.status, 'pending', '无法确认提交结果时必须保留 pending 状态');
    assert.ok(finalJournal.keychainBefore, '必须保留恢复用旧钥匙串凭据');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('6-01: CDP 拒绝双参 undefined/非法 contextId，且导航清上下文后启动脚本绝不落入 Main World', async () => {
  const cdp = new CDP('ws://127.0.0.1:9222/devtools/page/1');
  let sentCalls = [];
  cdp.send = async (method, params) => {
    sentCalls.push({ method, params });
    return { result: { value: true } };
  };

  await assert.rejects(
    () => cdp.evaluate('globalThis.__TEST__ = 1', undefined),
    /连接|closed|disconnect/i,
    '显式双参传入 undefined contextId 必须被拒绝',
  );
  await assert.rejects(
    () => cdp.evaluateIsolated('globalThis.__TEST__ = 1', 0),
    /连接|closed|disconnect/i,
    'evaluateIsolated 必须拒绝非正整数 contextId',
  );
  assert.equal(sentCalls.length, 0, '被拒绝的调用不得发出任何 Runtime.evaluate');

  // 模拟 Controller 启动流程中 DOM 探测期间触发上下文清除
  const mockCdp = new EventEmitter();
  const evalCalls = [];
  mockCdp.send = async (method, params = {}) => {
    if (method === 'Page.getFrameTree') {
      return { frameTree: { frame: { id: 'main-frame', url: 'http://127.0.0.1:43123/chat' } } };
    }
    if (method === 'Page.createIsolatedWorld') {
      return { executionContextId: 42 };
    }
    if (method === 'Runtime.evaluate') {
      evalCalls.push(params);
      if (String(params.expression).includes('document.querySelector')) {
        // 模拟在 DOM 契约探测返回的同时发生导航/上下文清除
        mockCdp.emit('Runtime.executionContextsCleared', {});
        return { result: { value: true } };
      }
      return { result: { value: { active: false } } };
    }
    if (method === 'Page.addScriptToEvaluateOnNewDocument') {
      return { identifier: 'reg-1' };
    }
    return {};
  };
  mockCdp.evaluateIsolated = async (expression, contextId) => {
    if (typeof contextId !== 'number' || !Number.isSafeInteger(contextId) || contextId <= 0) {
      throw new Error('invalid contextId');
    }
    const res = await mockCdp.send('Runtime.evaluate', { expression, contextId, returnByValue: true, awaitPromise: true });
    return res.result?.value;
  };
  mockCdp.evaluate = mockCdp.evaluateIsolated;
  mockCdp.close = () => {};

  const controller = new Controller({
    appPath: '/Applications/Antigravity.app',
    profile: '/tmp/unused-profile',
    stateDir: '/tmp/unused-state',
    dictionary: { version: 'test-1', entries: {}, raw: {} },
    fixture: { origin: 'http://127.0.0.1:43123' },
  });
  const session = {
    cdp: mockCdp,
    targetId: 'page-1',
    navigationGeneration: 0,
    url: 'http://127.0.0.1:43123/chat',
    updateChain: Promise.resolve(),
    verifiedBundle: false,
  };
  controller.pages.set('page-1', session);
  mockCdp.on('Runtime.executionContextsCleared', () => {
    session.navigationGeneration = (session.navigationGeneration ?? 0) + 1;
    session.contextId = undefined;
  });

  await controller.queueBootstrap(session, false);
  // 任何发往 Runtime.evaluate 的调用都必须携带明确的正整数 contextId，绝无省略
  for (const params of evalCalls) {
    assert.equal(typeof params.contextId, 'number', 'Runtime.evaluate 不得省略 contextId');
    assert.ok(Number.isSafeInteger(params.contextId) && params.contextId > 0);
  }
  // 并且清除上下文后不会再注入 boot 脚本
  assert.equal(evalCalls.some(p => String(p.expression).includes('__GRAVITYBOX_BOOT__')), false);
});

test('12-01: IdempotencyStore 超时后旧请求完成或失败不得污染新重试条目与等待者', async () => {
  const store = new IdempotencyStore({ inFlightTimeoutMs: 40, maxInFlightHoldMs: 60, resultTtlMs: 60_000, allowStaleOwnerEviction: true });
  const first = store.reserveWithToken('op-1', 'fp-1', () => {}, { ok: false, error: 'timeout' });
  assert.equal(first.state, 'owner');

  // 等待首个条目超时淘汰
  await new Promise(r => setTimeout(r, 70));

  // 新重试成为同一键的新 owner，并附带一个等待者
  const second = store.reserveWithToken('op-1', 'fp-1', () => {}, { ok: false, error: 'timeout' });
  assert.equal(second.state, 'owner');
  assert.notEqual(second.token, first.token);

  const waiterReplies = [];
  const waiterRes = store.reserveWithToken('op-1', 'fp-1', r => waiterReplies.push(r), { ok: false, error: 'timeout' });
  assert.equal(waiterRes.state, 'waiting');

  // 旧请求迟到并尝试 complete / fail：必须被拒绝，不得污染新条目或唤醒新等待者
  assert.equal(store.complete('op-1', { ok: true, from: 'stale-first' }, first.token), false);
  assert.equal(store.fail('op-1', { ok: false, from: 'stale-first' }, first.token), false);
  assert.equal(waiterReplies.length, 0, '新等待者不得收到旧请求的结果');

  // 新 owner 正常完成，等待者应收到新结果
  assert.equal(store.complete('op-1', { ok: true, from: 'fresh-second' }, second.token), true);
  assert.deepEqual(waiterReplies, [{ ok: true, from: 'fresh-second' }]);
});
