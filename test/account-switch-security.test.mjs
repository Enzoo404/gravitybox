import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { AccountSwitchService, DatabaseTransaction } from '../dist/account-switch.js';
import { AccountsManager, MockKeychainAdapter, decodeKeychainOauthPayload } from '../dist/accounts.js';
import { sqliteExec, sqliteQueryAll } from './test-ipc.mjs';
import { existsSync as bdrSwExistsSync, mkdirSync as bdrSwMkdirSync, mkdtempSync as bdrSwMkdtempSync, readFileSync as bdrSwReadFileSync, rmSync as bdrSwRmSync, writeFileSync as bdrSwWriteFileSync } from 'node:fs';
import { sha256 as bdrSha256 } from '../dist/accounts/switch-db.js';
import { handleAccountsWriteCommand } from '../dist/ipc/handlers/write-accounts.js';
import { atomicRenameWithRetry } from '../dist/platform/fs.js';
import { fileURLToPath as v132SwFileURLToPath } from 'node:url';

function makeAccount(id, email, opts = {}) {
  return {
    id,
    email,
    name: '安全测试账号',
    refreshToken: `1//token-refresh-${id}`,
    accessToken: `token-access-${id}`,
    expiresIn: 3600,
    projectId: opts.projectId || null,
    isGcpTos: true,
  };
}

async function setupSandbox() {
  const root = await mkdtemp(join(tmpdir(), 'gb-switch-sec-'));
  const stateDir = join(root, 'state');
  const profile = join(root, 'profile');
  await mkdir(join(profile, 'User', 'globalStorage'), { recursive: true });

  const db = join(profile, 'User', 'globalStorage', 'state.vscdb');
  sqliteExec(db, 'CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT);');

  const manager = new AccountsManager(stateDir);
  await manager.init();

  const keychain = new MockKeychainAdapter();
  await keychain.writePassword('gemini', 'antigravity', 'initial-keychain-pass');

  return { root, stateDir, profile, db, manager, keychain };
}

test('S3 凭据安全: 切换历史归档自动脱敏，且最多保留最近 3 份历史快照', async (t) => {
  const env = await setupSandbox();
  try {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const acc1 = await env.manager.upsertAccount(makeAccount('acc1', 'user1@test.com'));
    const acc2 = await env.manager.upsertAccount(makeAccount('acc2', 'user2@test.com'));
    const acc3 = await env.manager.upsertAccount(makeAccount('acc3', 'user3@test.com'));
    const acc4 = await env.manager.upsertAccount(makeAccount('acc4', 'user4@test.com'));

    const service = new AccountSwitchService(env.manager, {
      stateDir: env.stateDir,
      profile: env.profile,
      keychain: env.keychain,
      isRunning: async () => false,
    });

    // 连续执行 4 次账号切换，推进虚拟时钟确保归档时间戳严格递增且不依赖真实休眠
    await service.switchAccount(acc1.id);
    t.mock.timers.tick(1000);
    await service.switchAccount(acc2.id);
    t.mock.timers.tick(1000);
    await service.switchAccount(acc3.id);
    t.mock.timers.tick(1000);
    await service.switchAccount(acc4.id);

    const backupsDir = join(env.stateDir, 'account-switch-backups');
    const backups = (await readdir(backupsDir)).filter(f => f.endsWith('.json'));

    // 1. 验证数量上限裁剪：不能无限膨胀，按时间戳最多保留最近 3 份
    assert.equal(backups.length, 3, `最多保留 3 份历史切号归档，实际为 ${backups.length}`);

    // 2. 验证文件名携带时间戳前缀
    for (const b of backups) {
      assert.match(b, /^\d+_[0-9a-f]{8}\.json$/, '归档文件命名必须为时间戳_uuid格式');
    }

    // 3. 验证凭据深度不可逆脱敏：不仅 keychainBefore/After，before 和 after 的数据库行也不得残留明文或可还原 Base64 凭据
    let sawRedactedBeforeToken = false;
    for (const b of backups) {
      const content = await readFile(join(backupsDir, b), 'utf8');
      const data = JSON.parse(content);

      // 绝不得包含原始明文 access_token / refresh_token
      assert.ok(!content.includes('token-access-'), '历史备份中绝不得包含明文 access_token');
      assert.ok(!content.includes('1//token-refresh-acc'), '历史备份中绝不得包含真实 refresh token');
      assert.ok(!content.includes('token-refresh-'), '历史备份中绝不得包含明文 refresh_token');
      assert.ok(content.includes('[REDACTED]'), '历史钥匙串凭据必须被明确脱敏为 [REDACTED]');

      // 验证 before/after 中的 TOKEN 键被彻底脱敏，绝不保留可还原的 Base64 编码
      if (data.before && data.before['antigravityUnifiedStateSync.oauthToken']) {
        sawRedactedBeforeToken = true;
        assert.equal(data.before['antigravityUnifiedStateSync.oauthToken'], '[REDACTED_OAUTH_TOKEN]', 'before 中的 oauthToken 必须脱敏为 [REDACTED_OAUTH_TOKEN]');
      }
      assert.equal(data.after?.['antigravityUnifiedStateSync.oauthToken'], '[REDACTED_OAUTH_TOKEN]', 'after 中的 oauthToken 必须脱敏为 [REDACTED_OAUTH_TOKEN]');

      assert.equal(data.keychainBefore, data.keychainBefore ? '[REDACTED]' : null);
      assert.equal(data.keychainAfter, '[REDACTED]');
    }
    assert.ok(sawRedactedBeforeToken, '历史归档中应至少包含一条带 before.oauthToken 的脱敏快照');
  } finally {
    await rm(env.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('S3 凭据安全: 撤销切号 (rollback) 完成后自动清除敏感凭据', async () => {
  const env = await setupSandbox();
  try {
    const acc = await env.manager.upsertAccount(makeAccount('acc-rb', 'rollback-sec@test.com'));

    const service = new AccountSwitchService(env.manager, {
      stateDir: env.stateDir,
      profile: env.profile,
      keychain: env.keychain,
      isRunning: async () => false,
    });

    await service.switchAccount(acc.id);

    const journalFile = join(env.stateDir, 'account-switch-journal-stable.json');
    let jData = JSON.parse(await readFile(journalFile, 'utf8'));
    assert.equal(jData.status, 'complete');
    assert.ok(jData.keychainBefore);

    // 执行回滚
    const res = await service.rollback();
    assert.ok(res.message);

    // 回滚完成后，journal 必须将 keychainBefore 与 keychainAfter 清空脱敏
    jData = JSON.parse(await readFile(journalFile, 'utf8'));
    assert.equal(jData.status, 'rolled-back');
    assert.equal(jData.keychainBefore, null, '回滚完成后 keychainBefore 必须被置空');
    assert.equal(jData.keychainAfter, '', '回滚完成后 keychainAfter 必须被置空');
  } finally {
    await rm(env.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('S3 切号事务: 从带有企业项目偏好的账号切换至个人账号无障碍 (H4 修复验证)', async () => {
  const env = await setupSandbox();
  try {
    // 预先在数据库中插入包含企业项目行的 ItemTable 数据
    sqliteExec(env.db, `INSERT INTO ItemTable VALUES('antigravityUnifiedStateSync.enterprisePreferences','old-enterprise-proj');`);

    const personalAcc = await env.manager.upsertAccount(makeAccount('pers-1', 'myuser@example.test', { projectId: null }));

    const service = new AccountSwitchService(env.manager, {
      stateDir: env.stateDir,
      profile: env.profile,
      keychain: env.keychain,
      isRunning: async () => false,
    });

    // 切换至无 project_id 的个人账号，必须成功并且把数据库中的企业项目偏好删除
    const switchRes = await service.switchAccount(personalAcc.id);
    assert.equal(switchRes.switchedTo, 'myuser@example.test');

    const dbRows = sqliteQueryAll(env.db, "SELECT key,value FROM ItemTable WHERE key='antigravityUnifiedStateSync.enterprisePreferences';");
    assert.equal(dbRows.length, 0, '切换至个人账号后，企业项目行必须被清理删除');
  } finally {
    await rm(env.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('S3 凭据安全: 初始钥匙串为空 (null) 时切号与回滚无障碍完成', async () => {
  const env = await setupSandbox();
  try {
    // 显式清除初始密码，模拟钥匙串原本为空的场景
    await env.keychain.deletePassword('gemini', 'antigravity');
    const acc = await env.manager.upsertAccount(makeAccount('acc-null-kc', 'null-kc@test.com'));

    const service = new AccountSwitchService(env.manager, {
      stateDir: env.stateDir,
      profile: env.profile,
      keychain: env.keychain,
      isRunning: async () => false,
    });

    await service.switchAccount(acc.id);
    const passAfterSwitch = await env.keychain.readPassword('gemini', 'antigravity');
    assert.ok(passAfterSwitch, '切号后钥匙串必须写入新凭据');

    // 执行回滚，即使 keychainBefore 为 null 也必须顺利通过
    const res = await service.rollback();
    assert.ok(res.message.includes('已恢复'));

    const passAfterRollback = await env.keychain.readPassword('gemini', 'antigravity');
    assert.equal(passAfterRollback, null, '回滚后钥匙串必须精确恢复为 null');
  } finally {
    await rm(env.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('S3 智能调度: Round-Robin 算法在多账号轮转时严格按序完整遍历，杜绝死循环振荡', async () => {
  const env = await setupSandbox();
  try {
    await env.manager.setAutoSwitchConfig({
      enabled: true,
      strategy: 'round_robin',
      reserve_percentage: 10,
      candidate_min_percentage: 20,
    });

    const a1 = await env.manager.upsertAccount(makeAccount('acc-rr-1', 'rr1@test.com'));
    const a2 = await env.manager.upsertAccount(makeAccount('acc-rr-2', 'rr2@test.com'));
    const a3 = await env.manager.upsertAccount(makeAccount('acc-rr-3', 'rr3@test.com'));
    const a4 = await env.manager.upsertAccount(makeAccount('acc-rr-4', 'rr4@test.com'));

    const richQuota = {
      last_updated: Math.floor(Date.now() / 1000),
      models: [{ name: 'gemini-3.8-flash', percentage: 90, percentage_known: true }],
    };
    for (const a of [a1, a2, a3, a4]) {
      a.quota = richQuota;
      await env.manager.saveAccount(a);
    }

    await env.manager.setCurrentAccount(a1.id);
    const chosenSequence = [];

    // 连续轮转 4 轮，确保 4 个账号每个都被完整遍历选中，绝不在前两个账号反复横跳
    for (let turn = 0; turn < 4; turn++) {
      const idx = await env.manager.loadIndex();
      const cur = await env.manager.getAccount(idx.current_account_id);
      // 当前账号额度降低，触发切号
      cur.quota = {
        last_updated: Math.floor(Date.now() / 1000),
        models: [{ name: 'gemini-3.8-flash', percentage: 5, percentage_known: true }],
      };
      await env.manager.saveAccount(cur);

      const decision = await env.manager.selectBestAccount();
      assert.equal(decision.shouldSwitch, true);
      assert.ok(decision.bestCandidate);
      chosenSequence.push(decision.bestCandidate.id);

      await env.manager.recordAutoSwitchChoice(decision.bestCandidate.id);
      await env.manager.setCurrentAccount(decision.bestCandidate.id);

      // 恢复旧账号额度为充裕状态
      cur.quota = richQuota;
      await env.manager.saveAccount(cur);
    }

    // 验证选中的账号集合包含全部 4 个账号，无一遗漏饥饿
    const uniqueChosen = new Set(chosenSequence);
    assert.equal(uniqueChosen.size, 4, `4 轮轮换必须包含全部候选账号，实际选择序列: ${chosenSequence.join(' -> ')}`);
  } finally {
    await rm(env.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('P0-09: switchAccount 提交前失败回滚时日志脱敏，且 reconcileRollback 复用 databaseFactory', async () => {
  const env = await setupSandbox();
  try {
    const acc1 = await env.manager.upsertAccount(makeAccount('acc-p009-1', 'p009-1@test.com'));
    const failService = new AccountSwitchService(env.manager, {
      stateDir: env.stateDir,
      profile: env.profile,
      keychain: env.keychain,
      isRunning: async () => false,
      databaseFactory: path => {
        const tx = new DatabaseTransaction(path);
        const origFinish = tx.finish.bind(tx);
        tx.finish = async commit => {
          await origFinish(false);
          if (commit) throw new Error('simulated pre-commit failure');
        };
        return tx;
      },
    });

    await assert.rejects(failService.switchAccount(acc1.id), /simulated pre-commit failure/);
    const journalPath = join(env.stateDir, 'account-switch-journal-stable.json');
    const journalRaw = await readFile(journalPath, 'utf8');
    const journal = JSON.parse(journalRaw);
    assert.equal(journal.status, 'rolled-back');
    assert.equal(journal.keychainBefore, null);
    assert.equal(journal.keychainAfter, '');
    assert.equal(journal.keychainAfterDigest, undefined);
    assert.ok(!journalRaw.includes('1//token-refresh-acc-p009-1'));
    assert.ok(!journalRaw.includes('token-access-acc-p009-1'));
    assert.ok(!journalRaw.includes('initial-keychain-pass'));
    assert.equal(await env.keychain.readPassword('gemini', 'antigravity'), 'initial-keychain-pass');

    const okService = new AccountSwitchService(env.manager, {
      stateDir: env.stateDir,
      profile: env.profile,
      keychain: env.keychain,
      isRunning: async () => false,
    });
    await okService.switchAccount(acc1.id);

    let factoryCalls = 0;
    const rollbackService = new AccountSwitchService(env.manager, {
      stateDir: env.stateDir,
      profile: env.profile,
      keychain: env.keychain,
      isRunning: async () => false,
      databaseFactory: path => {
        factoryCalls += 1;
        const tx = new DatabaseTransaction(path);
        if (factoryCalls === 1) {
          const origFinish = tx.finish.bind(tx);
          tx.finish = async commit => {
            if (commit) {
              await origFinish(false);
              throw new Error('simulated rollback crash');
            }
            return origFinish(commit);
          };
        }
        return tx;
      },
    });

    await assert.rejects(rollbackService.rollback(), /simulated rollback crash/);
    assert.equal(factoryCalls, 2, 'reconcileRollback 必须通过 this.database() 调用注入的 databaseFactory');
  } finally {
    await rm(env.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('v1.1.3 Issue #19 & 合规切号: 同源 agy CLI 凭据非侵入同步、无 .env 过期 access_token 切号放行、CLI 刷新后 7 天回滚兼容与双源对称还原', async () => {
  const env = await setupSandbox();
  const geminiDir = join(env.root, '.gemini');
  const agyCliTokenPath = join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token');
  const jetskiTokenPath = join(geminiDir, 'jetski-standalone-oauth-token');
  const geminiCliOauthPath = join(geminiDir, 'oauth_creds.json');
  const geminiCliAccountsPath = join(geminiDir, 'google_accounts.json');

  try {
    // 创建账号 A（当前账号）与账号 B（access_token 已过期，且未配置 .env，但有合法 refresh_token）
    const accA = await env.manager.upsertAccount({
      email: 'cli-a@example.test',
      name: 'CLI User A',
      refreshToken: '1//refresh-cli-a',
      accessToken: 'ya29.access-cli-a',
      expiryTimestamp: 1700000100,
      projectId: 'proj-cli-a',
    });
    const accB = await env.manager.upsertAccount({
      email: 'cli-b@example.test',
      name: 'CLI User B',
      refreshToken: '1//refresh-cli-b',
      accessToken: 'pending_refresh',
      expiryTimestamp: 1600000000, // 早已过期
      projectId: 'proj-cli-b',
    });

    const service = new AccountSwitchService(env.manager, {
      stateDir: env.stateDir,
      profile: env.profile,
      geminiDir,
      keychain: env.keychain,
      isRunning: async () => false,
    });

    // 1. 非侵入原则验证：当 ~/.gemini 下文件不存在时，切号绝不主动创建 CLI 凭据文件
    await service.switchAccount(accA.id);
    await assert.rejects(readFile(agyCliTokenPath, 'utf8'), { code: 'ENOENT' });
    await assert.rejects(readFile(jetskiTokenPath, 'utf8'), { code: 'ENOENT' });

    // 2. 预置已存在的同源 CLI 凭据文件与不应触碰的 gemini-cli 文件
    await mkdir(join(geminiDir, 'antigravity-cli'), { recursive: true });
    await writeFile(agyCliTokenPath, '{"initial":"agy"}', { mode: 0o600 });
    await writeFile(jetskiTokenPath, '{"initial":"jetski"}', { mode: 0o600 });
    await writeFile(geminiCliOauthPath, '{"gemini_cli":"untouched"}', { mode: 0o600 });
    await writeFile(geminiCliAccountsPath, '{"accounts":["untouched"]}', { mode: 0o600 });

    // 先切回 A 使钥匙串和 CLI 文件同步为 A，然后再切到 access_token 已过期的 B
    await service.switchAccount(accA.id);
    const cliAAfterFirst = JSON.parse(await readFile(agyCliTokenPath, 'utf8'));
    assert.equal(cliAAfterFirst.token.email, 'cli-a@example.test');
    assert.equal(cliAAfterFirst.id_token_email, 'cli-a@example.test');
    assert.equal(cliAAfterFirst.token.refresh_token, '1//refresh-cli-a');

    // 3. 验证无 .env 且 access_token 已过期的账号 B 切号不拦截，且同步写入两个同源 CLI 文件
    const switchBRes = await service.switchAccount(accB.id);
    assert.equal(switchBRes.switchedTo, 'cli-b@example.test');

    for (const cliPath of [agyCliTokenPath, jetskiTokenPath]) {
      const raw = await readFile(cliPath, 'utf8');
      assert.equal(raw.startsWith('go-keyring-base64:'), false, 'CLI 文件必须是纯 UTF-8 JSON，不得带 go-keyring-base64 前缀');
      const parsed = JSON.parse(raw);
      assert.equal(parsed.token.email, 'cli-b@example.test');
      assert.equal(parsed.id_token_email, 'cli-b@example.test');
      assert.equal(parsed.token.refresh_token, '1//refresh-cli-b');
      assert.equal(parsed.token.project_id, 'proj-cli-b');
      assert.equal(parsed.token.expiry_timestamp, 1600000000);
      assert.equal(typeof parsed.token.expiry, 'string');
    }

    // 验证 @google/gemini-cli 的文件完全未被触碰
    assert.equal(await readFile(geminiCliOauthPath, 'utf8'), '{"gemini_cli":"untouched"}');
    assert.equal(await readFile(geminiCliAccountsPath, 'utf8'), '{"accounts":["untouched"]}');

    // 4. 模拟用户在终端运行 agy 导致 CLI 凭据文件被外部自动刷新改写
    await writeFile(agyCliTokenPath, JSON.stringify({
      token: {
        access_token: 'ya29.refreshed-by-agy-cli',
        refresh_token: '1//refresh-cli-b',
        email: 'cli-b@example.test',
        expiry_timestamp: Math.floor(Date.now() / 1000) + 3600,
      },
      id_token_email: 'cli-b@example.test',
    }), { mode: 0o600 });

    // 验证 CLI 文件不在 journal.files 中，因此外部修改绝不阻断桌面端 7 天回滚，且回滚后 CLI 文件对称还原回账号 A
    const rbRes = await service.rollback();
    assert.ok(rbRes.message.includes('已恢复'));

    for (const cliPath of [agyCliTokenPath, jetskiTokenPath]) {
      const restored = JSON.parse(await readFile(cliPath, 'utf8'));
      assert.equal(restored.token.email, 'cli-a@example.test', `回滚后 ${cliPath} 必须对称还原为切号前账号 A`);
      assert.equal(restored.token.refresh_token, '1//refresh-cli-a');
    }

    // 5. 验证历史归档对任意非 accounts.json 文件（含无后缀路径）严格脱敏
    await service.switchAccount(accB.id);
    const backupsDir = join(env.stateDir, 'account-switch-backups');
    const backups = (await readdir(backupsDir)).filter(f => f.endsWith('.json'));
    assert.ok(backups.length > 0, '切号后必须至少生成一个归档快照文件');
    for (const b of backups) {
      const content = await readFile(join(backupsDir, b), 'utf8');
      assert.ok(!content.includes('1//refresh-cli-'), '归档快照严禁残留明文 refresh_token');
    }

    // 6. 崩溃中断恢复路径（reconcileRollback committed=true）也必须对称回滚已存在的 agy CLI 凭据文件
    // 读取当前真实 ItemTable 行构造合法的 interrupted rollback 状态（从 B 回滚到 A 时在 DB COMMIT 之后中断）
    const dbPath = join(env.profile, 'User', 'globalStorage', 'state.vscdb');
    const { DatabaseSync } = await import('node:sqlite');
    const dbConn = new DatabaseSync(dbPath);
    const currentDbRows = {};
    try {
      const rows = dbConn.prepare(
        "SELECT key, value FROM ItemTable WHERE key IN ('antigravityUnifiedStateSync.oauthToken','antigravityUnifiedStateSync.userStatus','jetskiStateSync.agentManagerInitState','antigravityUnifiedStateSync.enterprisePreferences','antigravityOnboarding')"
      ).all();
      for (const row of rows) currentDbRows[row.key] = row.value;
    } finally {
      dbConn.close();
    }
    const beforeDbRows = { ...currentDbRows, 'antigravityUnifiedStateSync.oauthToken': 'old-raw-a' };
    const indexPath = join(env.stateDir, 'accounts.json');
    const indexNow = await readFile(indexPath, 'utf8');
    const indexPrevObj = JSON.parse(indexNow);
    indexPrevObj.current_account_id = accA.id;
    const indexPrev = JSON.stringify(indexPrevObj);
    const keychainB = await env.keychain.readPassword('gemini', 'antigravity');
    // 构造一个带 Account A OAuth 的 go-keyring-base64 payload 放在 originalJournal.keychainBefore
    const keychainA = 'go-keyring-base64:' + Buffer.from(JSON.stringify({
      token: {
        access_token: 'ya29.restored-a',
        refresh_token: '1//refresh-cli-a',
        token_type: 'Bearer',
        expiry_timestamp: 1900000000,
        email: 'cli-a@example.test',
      },
      id_token_email: 'cli-a@example.test',
    })).toString('base64');

    const journalPath = join(env.stateDir, 'account-switch-journal-stable.json');
    const rollbackPath = `${journalPath}.rollback.json`;
    const originalJournal = {
      version: 1,
      status: 'rolling-back',
      at: new Date().toISOString(),
      fromId: accA.id,
      toId: accB.id,
      before: beforeDbRows,
      after: currentDbRows,
      files: [{ path: indexPath, before: indexPrev, after: indexNow }],
      keychainBefore: keychainA,
      keychainAfter: keychainB ?? '',
    };
    // 模拟 DB/文件/Keychain 已提交为 A，但进程在删除 rollback.json 及同步 CLI 前崩溃
    await writeFile(indexPath, indexPrev);
    await env.keychain.writePassword('gemini', 'antigravity', keychainA);
    const dbWriteConn = new DatabaseSync(dbPath);
    try {
      dbWriteConn.prepare('INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)').run(
        'antigravityUnifiedStateSync.oauthToken',
        'old-raw-a'
      );
    } finally {
      dbWriteConn.close();
    }
    await writeFile(journalPath, JSON.stringify(originalJournal));
    await writeFile(rollbackPath, JSON.stringify({
      version: 1,
      phase: 'committed',
      databasePath: dbPath,
      hadDatabase: true,
      rowsBefore: currentDbRows,
      rowsAfter: beforeDbRows,
      files: [{ path: indexPath, before: indexNow, after: indexPrev }],
      keychainBefore: keychainB ?? '',
      keychainAfter: keychainA,
      originalJournal,
    }));

    const interruptedRes = await service.rollback();
    assert.ok(interruptedRes.message.includes('中断') || interruptedRes.message.includes('恢复'));
    for (const cliPath of [agyCliTokenPath, jetskiTokenPath]) {
      const restored = JSON.parse(await readFile(cliPath, 'utf8'));
      assert.equal(restored.token.email, 'cli-a@example.test', `中断恢复后 ${cliPath} 也必须对称还原为账号 A`);
      assert.equal(restored.token.refresh_token, '1//refresh-cli-a');
    }
  } finally {
    await rm(env.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('P1-42: 切号归档与回滚日志采用白名单脱敏，agentManagerInitState 等非白名单行全部脱敏为 [REDACTED_STATE_ROW]', async () => {
  const env = await setupSandbox();
  try {
    const dbPath = join(env.profile, 'User', 'globalStorage', 'state.vscdb');
    const initDb = new DatabaseSync(dbPath);
    try {
      initDb.prepare('INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)').run(
        'jetskiStateSync.agentManagerInitState',
        'sensitive-init-state-payload'
      );
      initDb.prepare('INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)').run(
        'antigravityOnboarding',
        'true'
      );
    } finally {
      initDb.close();
    }

    const acc = await env.manager.upsertAccount(makeAccount('acc-wl', 'whitelist-redact@example.invalid'));
    const service = new AccountSwitchService(env.manager, {
      stateDir: env.stateDir,
      profile: env.profile,
      keychain: env.keychain,
      isRunning: async () => false,
    });
    await service.switchAccount(acc.id);
    await service.rollback();

    const journalPath = join(env.stateDir, 'account-switch-journal-stable.json');
    const raw = await readFile(journalPath, 'utf8');
    const journal = JSON.parse(raw);
    assert.equal(journal.status, 'rolled-back');
    assert.equal(raw.includes('sensitive-init-state-payload'), false, '归档/回滚日志绝不能保留 agentManagerInitState 明文');
    assert.equal(journal.before['jetskiStateSync.agentManagerInitState'], '[REDACTED_STATE_ROW]');
    assert.equal(journal.before['antigravityOnboarding'], 'true');
    assert.equal(journal.after['antigravityUnifiedStateSync.oauthToken'], '[REDACTED_OAUTH_TOKEN]');
    assert.equal(journal.after['antigravityUnifiedStateSync.userStatus'], '[REDACTED_STATE_ROW]');
  } finally {
    await rm(env.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('P0-02: 切入无 project_id 账号仅移除 enterpriseGcpProjectId，逐字节保留无关企业偏好并在撤销时完整还原', async () => {
  const env = await setupSandbox();
  try {
    const { replaceTopicRow } = await import('../dist/upstream/state-vscdb-schema.js');
    const { ProtobufWriter } = await import('../dist/protobuf.js');

    // 1. 纯 base64 形态：同时含无关 sentinel 与 enterpriseGcpProjectId
    const unrelatedPayload = Buffer.from('keep-unrelated-enterprise-pref-bytes', 'utf8');
    let mixedRaw = replaceTopicRow(undefined, 'unrelatedEnterprisePref', unrelatedPayload);
    mixedRaw = replaceTopicRow(mixedRaw, 'enterpriseGcpProjectId', ProtobufWriter.encodeString(3, 'proj-ent-1'));

    // 也验证 JSON wrapper 形态
    const wrappedMixed = JSON.stringify({ version: 1, data: mixedRaw });
    const dbConn = new DatabaseSync(env.db);
    try {
      dbConn.prepare('INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)').run(
        'antigravityUnifiedStateSync.enterprisePreferences',
        wrappedMixed
      );
    } finally {
      dbConn.close();
    }

    const personalAcc = await env.manager.upsertAccount(makeAccount('pers-keep', 'pers-keep@example.test', { projectId: null }));
    const service = new AccountSwitchService(env.manager, {
      stateDir: env.stateDir,
      profile: env.profile,
      keychain: env.keychain,
      isRunning: async () => false,
    });

    await service.switchAccount(personalAcc.id);
    const dbCheck = new DatabaseSync(env.db);
    let afterVal = '';
    try {
      const row = dbCheck.prepare("SELECT value FROM ItemTable WHERE key='antigravityUnifiedStateSync.enterprisePreferences'").get();
      assert.ok(row && typeof row.value === 'string', '存在无关偏好字段时，enterprisePreferences 行必须保留');
      afterVal = row.value;
    } finally {
      dbCheck.close();
    }

    const parsedAfter = JSON.parse(afterVal);
    assert.equal(parsedAfter.version, 1, 'JSON wrapper 其他属性必须保留');
    const { decodeTopicRow } = await import('../dist/upstream/state-vscdb-schema.js');
    assert.equal(decodeTopicRow(afterVal, 'enterpriseGcpProjectId'), null, 'enterpriseGcpProjectId 必须已被移除');
    assert.deepEqual(decodeTopicRow(afterVal, 'unrelatedEnterprisePref'), unrelatedPayload, '无关偏好字段必须逐字节相等');

    await service.rollback();
    const dbAfterRb = new DatabaseSync(env.db);
    try {
      const row = dbAfterRb.prepare("SELECT value FROM ItemTable WHERE key='antigravityUnifiedStateSync.enterprisePreferences'").get();
      assert.equal(row?.value, wrappedMixed, '撤销切号后必须逐字节还原完整原值');
    } finally {
      dbAfterRb.close();
    }
  } finally {
    await rm(env.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('P0-03 & P1-09: 首次切号/双 CLI 不同账号恢复、外部重登冲突不阻断回滚、以及常规刷新配额/备注后仍可撤销', async () => {
  const env = await setupSandbox();
  const geminiDir = join(env.root, '.gemini');
  const agyCliTokenPath = join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token');
  const jetskiTokenPath = join(geminiDir, 'jetski-standalone-oauth-token');

  try {
    // 模拟首次切号：桌面钥匙串为空，accounts.json 尚无 current_account_id
    await env.keychain.deletePassword('gemini', 'antigravity');
    await mkdir(join(geminiDir, 'antigravity-cli'), { recursive: true });
    const cliInitialA1 = '{"token":{"email":"cli-a1@example.test","refresh_token":"1//a1"}}\n';
    const cliInitialA2 = '{"token":{"email":"cli-a2@example.test","refresh_token":"1//a2"}}\n';
    await writeFile(agyCliTokenPath, cliInitialA1, { mode: 0o600 });
    await writeFile(jetskiTokenPath, cliInitialA2, { mode: 0o600 });

    const accB = await env.manager.upsertAccount(makeAccount('acc-b-cli', 'cli-b@example.test'));
    const service = new AccountSwitchService(env.manager, {
      stateDir: env.stateDir,
      profile: env.profile,
      geminiDir,
      keychain: env.keychain,
      isRunning: async () => false,
    });

    // 1. 首次切号到 B，再模拟期间只刷新了配额与自定义备注（P1-09）
    await service.switchAccount(accB.id);
    const updatedB = await env.manager.getAccount(accB.id);
    updatedB.custom_label = '已刷新配额备注';
    updatedB.quota = {
      last_updated: Math.floor(Date.now() / 1000),
      models: [{ name: 'gemini-3.8-flash', percentage: 88, percentage_known: true }],
    };
    await env.manager.saveAccount(updatedB);

    // 撤销必须成功（不被配额/备注刷新阻断），且两个 CLI 分别还原各自原本的不同账号，同时保留新配额与备注
    const rb1 = await service.rollback();
    assert.ok(rb1.message.includes('已恢复'));
    assert.equal(await readFile(agyCliTokenPath, 'utf8'), cliInitialA1, '第一个 CLI 必须精确恢复为原账号 A1');
    assert.equal(await readFile(jetskiTokenPath, 'utf8'), cliInitialA2, '第二个 CLI 必须精确恢复为原账号 A2');
    assert.equal(await env.keychain.readPassword('gemini', 'antigravity'), null, '桌面钥匙串恢复为 null');
    const bAfterRb = await env.manager.getAccount(accB.id);
    assert.equal(bAfterRb.custom_label, '已刷新配额备注', '撤销必须保留期间刷新的备注');
    assert.equal(bAfterRb.quota?.models?.[0]?.percentage, 88, '撤销必须保留期间刷新的配额');

    // 2. 再次切入 B，然后用户在外部 CLI 重新登录了账号 C（冲突场景）
    await service.switchAccount(accB.id);
    const cliExternalC = JSON.stringify({
      token: { email: 'cli-c-external@example.test', refresh_token: '1//c-ext', access_token: 'ya29.ext' },
      id_token_email: 'cli-c-external@example.test',
    }) + '\n';
    await writeFile(agyCliTokenPath, cliExternalC, { mode: 0o600 });

    const rb2 = await service.rollback();
    assert.ok(rb2.message.includes('已恢复'), 'CLI 外部重登绝不可阻断桌面主凭据回滚');
    assert.equal(await readFile(agyCliTokenPath, 'utf8'), cliExternalC, '外部重登的 CLI 文件 C 不得被静默覆盖');
    assert.equal(await readFile(jetskiTokenPath, 'utf8'), cliInitialA2, '未冲突的第二个 CLI 文件仍应正常恢复');
    assert.ok(Array.isArray(rb2.cliWarnings) && rb2.cliWarnings.some(w => w.includes('external')), '必须明确报告 CLI 外部变更冲突');

    // 3. 若发生真实身份变更（修改 current_account_id），撤销仍必须拦截
    await service.switchAccount(accB.id);
    const idxPath = join(env.stateDir, 'accounts.json');
    const idx = JSON.parse(await readFile(idxPath, 'utf8'));
    idx.current_account_id = 'external-other-account';
    await writeFile(idxPath, JSON.stringify(idx, null, 2));
    await assert.rejects(service.rollback(), /变化|阻止|changed/i, '真实 current_account_id 变更仍须拦截回滚');
  } finally {
    await rm(env.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('P1-01: DatabaseTransaction 跨管道块读取超长多字节 UTF-8 不产生解码损坏', async () => {
  const env = await setupSandbox();
  try {
    const chunk = '中文状态🚀测试';
    const largeUtf8 = 'x' + chunk.repeat(4500);
    const dbConn = new DatabaseSync(env.db);
    try {
      dbConn.prepare('INSERT INTO ItemTable(key, value) VALUES(?, ?)').run(
        'antigravityUnifiedStateSync.userStatus',
        largeUtf8
      );
    } finally {
      dbConn.close();
    }

    const tx = new DatabaseTransaction(env.db);
    try {
      await tx.begin();
      const rows = await tx.rows();
      await tx.finish(false);
      assert.equal(rows['antigravityUnifiedStateSync.userStatus'], largeUtf8);
      assert.equal(rows['antigravityUnifiedStateSync.userStatus'].includes('\uFFFD'), false);
    } finally {
      await tx.close();
    }
  } finally {
    await rm(env.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('Issue #66: Antigravity 2.40.0 Unified 槽位 -> Legacy 槽位切号清理 unified 标志与凭据，且可完整回滚', async () => {
  const env = await setupSandbox();
  try {
    const geminiDir = join(env.root, '.gemini');
    await mkdir(geminiDir, { recursive: true });
    const unifiedFlagPath = join(geminiDir, 'antigravity-unified-session');
    const unifiedTokenFilePath = join(geminiDir, 'jetski-standalone-oauth-token-unified');
    await writeFile(unifiedFlagPath, '', { mode: 0o600 });

    const nowSec = Math.floor(Date.now() / 1000);
    const unifiedPayloadA = JSON.stringify({
      token: {
        access_token: 'ya29.unified-a-live',
        token_type: 'Bearer',
        refresh_token: '1//unified-a-rt',
        expiry: new Date((nowSec + 3600) * 1000).toISOString(),
        email: 'unified-a@example.test',
      },
      auth_method: 'consumer',
      id_token_email: 'unified-a@example.test',
      unified: true,
    });
    const unifiedKeychainA = `go-keyring-base64:${Buffer.from(unifiedPayloadA, 'utf8').toString('base64')}`;
    await env.keychain.writePassword('gemini', 'antigravity-unified', unifiedKeychainA);
    await writeFile(unifiedTokenFilePath, `${unifiedPayloadA}\n`, { mode: 0o600 });

    // 账号 A 初始保存于旧版本（尚未标 unified），账号 B 为 Legacy 账号
    const accA = await env.manager.upsertAccount(makeAccount('acc-a', 'unified-a@example.test'));
    const accB = await env.manager.upsertAccount(makeAccount('acc-b', 'legacy-b@example.test'));
    await env.manager.setCurrentAccount(accA.id);

    const service = new AccountSwitchService(env.manager, {
      stateDir: env.stateDir,
      profile: env.profile,
      keychain: env.keychain,
      homeDir: env.root,
      isRunning: async () => false,
    });

    // 1. 从 Unified A 切到 Legacy B
    const res = await service.switchAccount(accB.id);
    assert.equal(res.switchedTo, 'legacy-b@example.test');

    // Legacy 槽位已写入 B，Unified 槽位与标志文件与回退文件均已清理
    const legacyAfter = decodeKeychainOauthPayload(await env.keychain.readPassword('gemini', 'antigravity'));
    assert.equal(JSON.parse(legacyAfter).id_token_email, 'legacy-b@example.test');
    assert.equal(await env.keychain.readPassword('gemini', 'antigravity-unified'), null, '切到 Legacy 后必须清除 antigravity-unified');
    await assert.rejects(access(unifiedFlagPath), { code: 'ENOENT' }, '切到 Legacy 后必须删除 antigravity-unified-session 标志');
    await assert.rejects(access(unifiedTokenFilePath), { code: 'ENOENT' }, '切到 Legacy 后必须清除 jetski-standalone-oauth-token-unified');

    // 切号前自动采集已将 A 补录为 unified=true，便于后续切回 A
    const harvestedA = await env.manager.getAccount(accA.id);
    assert.equal(harvestedA.token.unified, true, '切号前应自动采集出原账号 A 的 unified=true 槽位属性');
    assert.equal(harvestedA.token.refresh_token, '1//unified-a-rt');

    // 恢复信息识别包含 unified 凭据
    const infoBeforeRb = await service.recoveryInfo();
    assert.equal(infoBeforeRb.available, true);
    assert.equal(infoBeforeRb.containsCredentials, true);

    // 2. 撤销切号：应无损恢复到 Unified A（含 Keychain、标志文件、unified 回退文件）
    await service.rollback();
    assert.equal(await env.keychain.readPassword('gemini', 'antigravity-unified'), unifiedKeychainA);
    assert.equal(await env.keychain.readPassword('gemini', 'antigravity'), 'initial-keychain-pass');
    await access(unifiedFlagPath);
    assert.equal(await readFile(unifiedTokenFilePath, 'utf8'), `${unifiedPayloadA}\n`);

    const journalAfterRb = JSON.parse(await readFile(join(env.stateDir, 'account-switch-journal-stable.json'), 'utf8'));
    assert.equal(journalAfterRb.status, 'rolled-back');
    assert.equal(journalAfterRb.unifiedKeychainBefore, null, '回滚后必须清空 unifiedKeychainBefore');
    assert.equal(journalAfterRb.unifiedKeychainAfter, null, '回滚后必须清空 unifiedKeychainAfter');
  } finally {
    await rm(env.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('Issue #66: Legacy -> Unified 与 Unified -> Unified 切号、回滚、删除清理及越界标志拦截', async () => {
  const env = await setupSandbox();
  try {
    const geminiDir = join(env.root, '.gemini');
    await mkdir(geminiDir, { recursive: true });
    const unifiedFlagPath = join(geminiDir, 'antigravity-unified-session');
    const unifiedTokenFilePath = join(geminiDir, 'jetski-standalone-oauth-token-unified');

    const accLegacy = await env.manager.upsertAccount(makeAccount('leg-1', 'legacy-1@example.test'));
    const accUni1 = await env.manager.upsertAccount({ ...makeAccount('uni-1', 'unified-1@example.test'), unified: true });
    const accUni2 = await env.manager.upsertAccount({ ...makeAccount('uni-2', 'unified-2@example.test'), unified: true });
    await env.manager.setCurrentAccount(accLegacy.id);

    const service = new AccountSwitchService(env.manager, {
      stateDir: env.stateDir,
      profile: env.profile,
      keychain: env.keychain,
      homeDir: env.root,
      isRunning: async () => false,
    });

    // 1. Legacy -> Unified 1
    await service.switchAccount(accUni1.id);
    await access(unifiedFlagPath);
    const uni1Raw = decodeKeychainOauthPayload(await env.keychain.readPassword('gemini', 'antigravity-unified'));
    const uni1Parsed = JSON.parse(uni1Raw);
    assert.equal(uni1Parsed.id_token_email, 'unified-1@example.test');
    assert.equal(uni1Parsed.unified, true);
    assert.equal(
      await env.keychain.readPassword('gemini', 'antigravity'),
      'initial-keychain-pass',
      '切到 Unified 槽位时不应无故破坏原 Legacy Keychain',
    );

    // 撤销回 Legacy
    await service.rollback();
    assert.equal(await env.keychain.readPassword('gemini', 'antigravity-unified'), null);
    await assert.rejects(access(unifiedFlagPath), { code: 'ENOENT' });
    assert.equal(await env.keychain.readPassword('gemini', 'antigravity'), 'initial-keychain-pass');

    // 2. Unified 1 -> Unified 2（含 jetski-standalone-oauth-token-unified 文件同步）
    await service.switchAccount(accUni1.id);
    await writeFile(unifiedTokenFilePath, `${uni1Raw}\n`, { mode: 0o600 });
    await service.switchAccount(accUni2.id);

    await access(unifiedFlagPath);
    const uni2Raw = decodeKeychainOauthPayload(await env.keychain.readPassword('gemini', 'antigravity-unified'));
    assert.equal(JSON.parse(uni2Raw).id_token_email, 'unified-2@example.test');
    assert.equal(JSON.parse(await readFile(unifiedTokenFilePath, 'utf8')).id_token_email, 'unified-2@example.test');

    // 删除 Unified 1 时，应从 journal.unifiedKeychainBefore 识别并清除恢复记录
    const purgeRes = await service.purgeRecoveryForDeletedAccount({ id: 'other-id', email: 'unified-1@example.test' });
    assert.equal(purgeRes.cleared, true, '必须识别 unifiedKeychainBefore 中的已删账号邮箱并清除恢复记录');

    // 3. 伪造越界 unifiedFlagSnapshots 的 .rollback.json 必须被 reconcileRollback 拒绝
    const rollbackFile = join(env.stateDir, 'account-switch-journal-stable.json.rollback.json');
    const currentJournal = JSON.parse(await readFile(join(env.stateDir, 'account-switch-journal-stable.json'), 'utf8'));
    await writeFile(rollbackFile, JSON.stringify({
      version: 1,
      phase: 'prepared',
      databasePath: env.db,
      hadDatabase: true,
      rowsBefore: {},
      rowsAfter: {},
      files: [],
      keychainBefore: null,
      keychainAfter: null,
      legacyKeychainUntouched: true,
      unifiedKeychainBefore: null,
      unifiedKeychainAfter: null,
      unifiedFlagSnapshots: [{ path: join(env.root, 'outside-flag'), existedBefore: false, existsAfter: true }],
      originalJournal: currentJournal,
    }));
    await assert.rejects(service.switchAccount(accUni1.id), /身份|identity|非法|不一致/i);
  } finally {
    await rm(env.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

{
  const existsSync = bdrSwExistsSync, mkdirSync = bdrSwMkdirSync, mkdtempSync = bdrSwMkdtempSync, readFileSync = bdrSwReadFileSync, rmSync = bdrSwRmSync, writeFileSync = bdrSwWriteFileSync;
  const sha256 = bdrSha256;
test('BD-03: AccountSwitchService.rollback rejects out-of-bounds files and unifiedFlagSnapshots', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'gb-bd03-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const stateDir = join(workDir, 'state');
  const profileDir = join(workDir, 'profile');
  const geminiDir = join(workDir, 'gemini');
  const outsideDir = join(workDir, 'outside');
  mkdirSync(join(stateDir, 'accounts'), { recursive: true });
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(geminiDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  const victimOverwrite = join(outsideDir, 'important-note.txt');
  const victimDelete = join(outsideDir, 'must-not-delete.txt');
  writeFileSync(victimOverwrite, 'ORIGINAL_SAFE_CONTENT\n');
  writeFileSync(victimDelete, 'SENSITIVE_USER_FILE\n');

  const svc = new AccountSwitchService(new AccountsManager(stateDir), {
    stateDir,
    profile: profileDir,
    geminiDir,
    keychain: new MockKeychainAdapter(),
    isRunning: async () => false,
  });

  const journalPath = join(stateDir, 'account-switch-journal-stable.json');
  writeFileSync(
    journalPath,
    JSON.stringify({
      version: 1,
      status: 'complete',
      before: {},
      after: {},
      afterDigest: sha256(JSON.stringify([])),
      files: [
        {
          path: victimOverwrite,
          before: 'OVERWRITTEN_BY_ROLLBACK\n',
          after: 'ORIGINAL_SAFE_CONTENT\n',
          afterDigest: sha256('ORIGINAL_SAFE_CONTENT\n'),
        },
      ],
      keychainBefore: null,
      keychainAfter: '',
      legacyKeychainUntouched: true,
      unifiedKeychainBefore: null,
      unifiedKeychainAfter: null,
      unifiedFlagSnapshots: [{ path: victimDelete, existedBefore: false, existsAfter: true }],
      at: new Date().toISOString(),
    }),
  );

  await assert.rejects(() => svc.rollback());
  assert.equal(readFileSync(victimOverwrite, 'utf8'), 'ORIGINAL_SAFE_CONTENT\n');
  assert.equal(existsSync(victimDelete), true);
});

test('BD-08: account_delete uses shared exclusive lock scope & EXDEV cpSync passes verbatimSymlinks: true', async (t) => {
  const order = [];
  let replied = null;
  const mockCtx = {
    accountsManager: {
      getAccount: async () => ({ id: 'acc-1', email: 'a@example.com' }),
      loadIndex: async () => ({ accounts: [] }),
      deleteAccount: async () => {
        order.push('deleteAccount');
        return true;
      },
    },
    getSwitchService: async () => ({
      runAccountDeletionExclusive: async (op) => {
        order.push('lock:enter');
        try {
          return await op();
        } finally {
          order.push('lock:exit');
        }
      },
      guardAccountDeletion: async () => {
        order.push('guardAccountDeletion');
      },
      preparePendingRecoveryPurge: async () => {
        order.push('preparePendingRecoveryPurge');
      },
      purgeRecoveryForDeletedAccount: async () => ({ cleared: true, pending: false, reason: 'cleared' }),
    }),
    setCachedLocalAccountSnapshot: () => {
      order.push('clearLocalSnapshot');
    },
  };

  await handleAccountsWriteCommand(
    'account_delete',
    { id: 'acc-1' },
    (v) => {
      replied = v;
    },
    mockCtx,
  );
  assert.equal(replied?.ok, true);
  assert.deepEqual(order, [
    'lock:enter',
    'guardAccountDeletion',
    'preparePendingRecoveryPurge',
    'deleteAccount',
    'lock:exit',
    'clearLocalSnapshot',
  ]);

  const exdevDir = mkdtempSync(join(tmpdir(), 'gb-bd08-'));
  t.after(() => rmSync(exdevDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const fakeSrc = join(exdevDir, 'src-fake');
  const fakeDst = join(exdevDir, 'dst-fake');
  writeFileSync(fakeSrc, 'hello');

  let capturedCpOptions = null;
  await atomicRenameWithRetry(fakeSrc, fakeDst, {
    allowCrossDevice: true,
    renameFn: (src) => {
      if (src === fakeSrc) {
        const err = new Error('EXDEV');
        err.code = 'EXDEV';
        throw err;
      }
    },
    cpFn: (_src, dest, opts) => {
      capturedCpOptions = opts;
      writeFileSync(dest, 'hello');
    },
    rmFn: () => {},
  });
  assert.equal(capturedCpOptions?.verbatimSymlinks, true);
});
}

test('P1-06: guardAccountDeletionWithRollback 拦截 pending 态无 .rollback.json 时的目标账号删除', async () => {
  const { guardAccountDeletionWithRollback } = await import('../dist/accounts/switch-purges.js');
  const { ReentrantMutex } = await import('../dist/mutex.js');
  const dir = await mkdtemp(join(tmpdir(), 'gb-audit-p1-06-'));
  try {
    const journalPath = join(dir, 'account-switch-journal-stable.json');
    const rollbackPath = join(dir, 'account-switch-journal-stable.rollback.json');
    const accPath = join(dir, 'accounts', 'acc-target.json');
    await writeFile(
      journalPath,
      JSON.stringify({
        status: 'pending',
        targetAccountId: 'acc-target',
        files: [{ path: accPath }],
      }),
      'utf8',
    );
    await assert.rejects(
      () =>
        guardAccountDeletionWithRollback(
          {
            stateDir: dir,
            getJournalPath: () => journalPath,
            getRollbackPath: () => rollbackPath,
            purgeQueueMutex: new ReentrantMutex(),
            nowMs: () => Date.now(),
            locked: async (op) => op(),
            guardStopped: async () => {},
            reconcileRollback: async () => 'none',
            getAccount: async () => null,
          },
          'acc-target',
        ),
      /回滚|未完成|unfinished|rollback/i,
    );
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

{
  const repoRoot = v132SwFileURLToPath(new URL('../', import.meta.url));
function makeTempSandbox(t, prefix) {
  const cleanups = [];
  const promise = mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      await cleanups[i]();
    }
    const dir = await promise;
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return promise.then(dir => ({
    dir,
    defer(fn) {
      cleanups.push(fn);
    },
  }));
}

test('P1-03: account-switch 必须先完成 CLI 同步/恢复，再写入 complete / rolled-back 终态标记', async () => {
  const switchSrc = await readFile(join(repoRoot, 'src/accounts/switch-service.ts'), 'utf8');
  const finalizeStart = switchSrc.indexOf('const finalizeCommittedSwitch = async');
  assert.ok(finalizeStart > 0);
  const finalizeSlice = switchSrc.slice(finalizeStart, finalizeStart + 3500);
  const cliSyncIdx = finalizeSlice.indexOf('syncExistingCliCredentials(');
  const completeMarkIdx = finalizeSlice.indexOf("status: 'complete'");
  assert.ok(cliSyncIdx > 0 && completeMarkIdx > cliSyncIdx, 'finalizeCommittedSwitch 必须先同步 CLI 再落盘 status: complete');

  const rollbackStart = switchSrc.indexOf('async rollback(');
  assert.ok(rollbackStart > 0);
  const rollbackSlice = switchSrc.slice(rollbackStart);
  const cliRestoreIdx = rollbackSlice.indexOf('restoreCliSnapshots(');
  const rolledBackIdx = rollbackSlice.indexOf('this.completedRollback(journal)');
  const unlinkRollbackIdx = rollbackSlice.indexOf('unlinkWithRetry(this.rollbackPath)');
  assert.ok(
    cliRestoreIdx > 0 && rolledBackIdx > cliRestoreIdx && unlinkRollbackIdx > rolledBackIdx,
    'rollback 必须先恢复 CLI 快照再写 rolled-back 与删回滚日志',
  );
});

test('R2-P1-01: 回滚写出含 cliSyncedPaths/cliWarnings 终态后残留 rollbackPath，重建服务恢复必须收敛而非报 journal_modified', async t => {
  const sandbox = await makeTempSandbox(t, 'gb-r2-p101-sw-');
  const stateDir = join(sandbox.dir, 'state');
  const profileDir = join(sandbox.dir, 'profile');
  const accountsDir = join(stateDir, 'accounts');
  await mkdir(accountsDir, { recursive: true });
  await mkdir(join(profileDir, 'User', 'globalStorage'), { recursive: true });

  const idxPath = join(stateDir, 'accounts.json');
  await writeFile(idxPath, '{"current_account_id":"acc-old"}', 'utf8');
  const originalJournal = {
    version: 1,
    status: 'complete',
    before: {},
    after: {},
    files: [{ path: idxPath, before: '{"current_account_id":"acc-old"}', after: '{"current_account_id":"acc-new"}' }],
    keychainBefore: null,
    keychainAfter: '',
    at: new Date().toISOString(),
  };
  const completedJournalWithCli = {
    ...originalJournal,
    status: 'rolled-back',
    cliWarnings: ['synthetic-cli-warning'],
  };
  const rollbackRecord = {
    version: 1,
    phase: 'committed',
    databasePath: join(profileDir, 'User', 'globalStorage', 'state.vscdb'),
    hadDatabase: false,
    rowsBefore: {},
    rowsAfter: {},
    files: [{ path: idxPath, before: '{"current_account_id":"acc-new"}', after: '{"current_account_id":"acc-old"}' }],
    keychainBefore: null,
    keychainAfter: null,
    originalJournal,
  };
  const journalFile = join(stateDir, 'account-switch-journal-stable.json');
  const rollbackFile = `${journalFile}.rollback.json`;
  await writeFile(journalFile, JSON.stringify(completedJournalWithCli), 'utf8');
  await writeFile(rollbackFile, JSON.stringify(rollbackRecord), 'utf8');

  const fakeManager = {
    invalidateRuntimeCaches() {},
    runExclusive(fn) { return fn(); },
  };
  const svc = new AccountSwitchService(fakeManager, {
    stateDir,
    profile: profileDir,
    appPath: join(sandbox.dir, 'Fake.app'),
    isRunning: async () => false,
    keychain: {
      async readPassword() { return null; },
      async writePassword() {},
      async deletePassword() {},
    },
  });
  const outcome = await svc.rollback();
  assert.ok(outcome && typeof outcome.message === 'string', '恢复器必须接受自身写出的带 cliWarnings 终态日志并收敛');
  await assert.rejects(() => readFile(rollbackFile, 'utf8'), { code: 'ENOENT' });
});
}
