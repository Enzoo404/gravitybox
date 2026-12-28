import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY,
  ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED,
  ANTIGRAVITY_KEYCHAIN_SERVICE,
  ANTIGRAVITY_KEYRING_UNAVAILABLE_MARKER,
  ANTIGRAVITY_LEGACY_TOKEN_FILE,
  ANTIGRAVITY_UNIFIED_SESSION_FLAG_FILE,
  ANTIGRAVITY_UNIFIED_SESSION_FLAG_KEYRING,
  ANTIGRAVITY_UNIFIED_TOKEN_FILE,
  encodeKeychainOauthPayload,
} from '../dist/account-keychain.js';
import {
  archivePreviousJournal,
  assertRegularOwnedFile,
  getCliCredentialPaths,
  guardAntigravityStopped,
  isAllowedCliCredentialPath,
  isOptionalRegularOwnedFile,
  reconcileRollbackTransaction,
  resolveAllowedCliCredentialPath,
  resolveRollbackCliPayload,
  restoreCliSnapshots,
  restoreManagedFilesAndKeychain,
  snapshotExistingCliCredentials,
  syncExistingCliCredentials,
} from '../dist/accounts/switch-cli-and-reconcile.js';
import { SWITCH_TOKEN_KEY, SWITCH_USER_KEY, sha256 } from '../dist/accounts/switch-db.js';
import {
  completedRollbackJournal,
  computeAccountIdentityPin,
  computeAccountTargetRevision,
  expiredJournalRecord,
  isNonSensitiveIndexFile,
  journalReferencesAccount,
  pendingCliRollbackJournal,
  resolveManagedFileTarget,
  sanitizeJournalCliSnapshots,
  sanitizeJournalFiles,
  sanitizeJournalRows,
  tryParseJsonRecord,
  valueContainsEmail,
  writeJournalWithTransientRetry,
} from '../dist/accounts/switch-journal.js';
import {
  applyKeychainSlotTransition,
  applyUnifiedFlagSnapshots,
  digestSecretValue,
  getAllowedUnifiedFlagPaths,
  hasRecordedUnifiedSlotState,
  isAllowedUnifiedFlagPath,
  matchesRecordedKeychainValue,
  planKeychainSlotTransition,
  resolveSwitchGeminiDir,
  verifySecretDigest,
} from '../dist/accounts/switch-slots.js';
import { bt } from '../dist/i18n.js';
import {
  ANTIGRAVITY_TOPIC_SENTINELS,
  ANTIGRAVITY_VSCDB_KEYS,
  encodeUserStatusTopicPayload,
  replaceTopicRow,
} from '../dist/upstream/state-vscdb-schema.js';
import { MockKeychainAdapter as PreMockKeychainAdapter } from '../dist/accounts.js';

const IS_WINDOWS = process.platform === 'win32';

async function makeTempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return dir;
}

function createMemoryKeychain(initial = {}, encoding = 'go-keyring-base64') {
  const store = new Map(Object.entries(initial));
  const ops = [];
  return {
    payloadEncoding: encoding,
    store,
    ops,
    async readPassword(service, account) {
      ops.push(['read', service, account]);
      return store.has(`${service}/${account}`) ? store.get(`${service}/${account}`) : null;
    },
    async writePassword(service, account, password) {
      ops.push(['write', service, account, password]);
      store.set(`${service}/${account}`, password);
    },
    async deletePassword(service, account) {
      ops.push(['delete', service, account]);
      store.delete(`${service}/${account}`);
    },
  };
}

function makeAccount(id, email, { unified = false, refreshToken = 'rt-1' } = {}) {
  return {
    id,
    email,
    name: `User ${id}`,
    last_used: 1_750_000_000,
    token: {
      access_token: `at-${id}`,
      refresh_token: refreshToken,
      token_type: 'Bearer',
      expiry_timestamp: 1_900_000_000,
      email,
      ...(unified ? { unified: true } : {}),
    },
  };
}

function createMemoryDbTx(initialRows) {
  let rowsData = { ...initialRows };
  const log = [];
  return {
    log,
    setRows(next) {
      rowsData = { ...next };
    },
    async begin() {
      log.push('begin');
    },
    async rows() {
      log.push('rows');
      return { ...rowsData };
    },
    async replace(next) {
      log.push('replace');
      rowsData = { ...next };
    },
    async finish(commit) {
      log.push(`finish:${commit}`);
    },
    async close() {
      log.push('close');
    },
  };
}

async function exists(filePath) {
  try {
    await lstat(filePath);
    return true;
  } catch {
    return false;
  }
}

test('switch-slots: scrypt 摘要校验、路径白名单、双槽位规划与应用、标志文件与状态判定', async (t) => {
  // 1) digestSecretValue & verifySecretDigest
  const digest1 = digestSecretValue('super-secret-oauth-value');
  const digest2 = digestSecretValue('super-secret-oauth-value');
  assert.match(digest1, /^scrypt:v1:[0-9a-f]{32}:[0-9a-f]{64}$/);
  assert.notEqual(digest1, digest2);
  assert.equal(verifySecretDigest('super-secret-oauth-value', digest1), true);
  assert.equal(verifySecretDigest('wrong-secret', digest1), false);
  assert.equal(verifySecretDigest('super-secret-oauth-value', 'scrypt:v2:aa:bb'), false);
  assert.equal(verifySecretDigest('super-secret-oauth-value', 'scrypt:v1::aabb'), false);
  assert.equal(verifySecretDigest('super-secret-oauth-value', 'scrypt:v1:aa:zzzz'), false);
  assert.equal(verifySecretDigest('super-secret-oauth-value', 'scrypt:v1:aa:abc'), false);

  // 2) resolveSwitchGeminiDir & allowed unified flag paths
  const root = await makeTempDir(t, 'gb-switch-slots-');
  const geminiDir = join(root, '.gemini');
  const stateDir = join(root, 'state');
  assert.equal(resolveSwitchGeminiDir({ stateDir }), undefined);
  assert.equal(resolveSwitchGeminiDir({ stateDir, homeDir: root }), geminiDir);
  assert.equal(resolveSwitchGeminiDir({ stateDir, homeDir: '/Users/demo', geminiDir }), geminiDir);

  const flagPaths = getAllowedUnifiedFlagPaths({ stateDir, geminiDir });
  assert.equal(flagPaths.length, 2);
  assert.equal(isAllowedUnifiedFlagPath({ stateDir, geminiDir }, flagPaths[0]), true);
  assert.equal(isAllowedUnifiedFlagPath({ stateDir, geminiDir }, join(root, 'evil-flag')), false);
  assert.deepEqual(getAllowedUnifiedFlagPaths({ stateDir }), []);

  // 3) Legacy -> Legacy（无 unified 状态）
  const kc = createMemoryKeychain({
    [`${ANTIGRAVITY_KEYCHAIN_SERVICE}/${ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY}`]: 'old-legacy-payload',
  });
  const legacyAcc = makeAccount('acc-legacy', 'legacy@example.invalid', { unified: false });
  const planL2L = await planKeychainSlotTransition({ stateDir, geminiDir }, kc, legacyAcc);
  assert.equal(planL2L.targetUnified, false);
  assert.equal(planL2L.hasUnifiedTransition, false);
  assert.equal(planL2L.legacyKeychainUntouched, false);
  assert.equal(planL2L.keychainBefore, 'old-legacy-payload');
  assert.equal(verifySecretDigest(planL2L.keychainAfter, planL2L.keychainAfterDigest), true);

  await applyKeychainSlotTransition(kc, planL2L);
  assert.equal(
    kc.store.get(`${ANTIGRAVITY_KEYCHAIN_SERVICE}/${ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY}`),
    planL2L.keychainAfter,
  );

  // 4) Legacy -> Unified（文件模式激活：存在 keyring-unavailable marker）
  await mkdir(join(geminiDir, 'cache'), { recursive: true });
  await writeFile(join(geminiDir, 'cache', ANTIGRAVITY_KEYRING_UNAVAILABLE_MARKER), '', 'utf8');
  const unifiedAcc = makeAccount('acc-unified', 'unified@example.invalid', { unified: true });
  const planL2U = await planKeychainSlotTransition({ stateDir, geminiDir }, kc, unifiedAcc);
  assert.equal(planL2U.targetUnified, true);
  assert.equal(planL2U.hasUnifiedTransition, true);
  assert.equal(planL2U.legacyKeychainUntouched, true);
  assert.equal(planL2U.unifiedFlagSnapshots.length, 2);

  await applyKeychainSlotTransition(kc, planL2U);
  assert.equal(
    kc.store.get(`${ANTIGRAVITY_KEYCHAIN_SERVICE}/${ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED}`),
    planL2U.unifiedKeychainAfter,
  );
  assert.equal(await exists(join(geminiDir, ANTIGRAVITY_UNIFIED_SESSION_FLAG_KEYRING)), true);
  assert.equal(await exists(join(geminiDir, ANTIGRAVITY_UNIFIED_SESSION_FLAG_FILE)), true);

  // 5) Unified -> Legacy（清理 unified 槽位与双标志文件）
  const planU2L = await planKeychainSlotTransition({ stateDir, geminiDir }, kc, legacyAcc);
  assert.equal(planU2L.targetUnified, false);
  assert.equal(planU2L.hasUnifiedTransition, true);
  assert.equal(planU2L.unifiedKeychainAfter, null);
  assert.equal(planU2L.unifiedFlagSnapshots.length, 2);

  await applyKeychainSlotTransition(kc, planU2L);
  assert.equal(kc.store.has(`${ANTIGRAVITY_KEYCHAIN_SERVICE}/${ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED}`), false);
  assert.equal(await exists(join(geminiDir, ANTIGRAVITY_UNIFIED_SESSION_FLAG_KEYRING)), false);
  assert.equal(await exists(join(geminiDir, ANTIGRAVITY_UNIFIED_SESSION_FLAG_FILE)), false);

  // 恢复标志文件（targetDirection = 'before'）
  await applyUnifiedFlagSnapshots(planU2L.unifiedFlagSnapshots, 'before');
  assert.equal(await exists(join(geminiDir, ANTIGRAVITY_UNIFIED_SESSION_FLAG_KEYRING)), true);
  assert.equal(await exists(join(geminiDir, ANTIGRAVITY_UNIFIED_SESSION_FLAG_FILE)), true);

  // 6) hasRecordedUnifiedSlotState & matchesRecordedKeychainValue
  assert.equal(hasRecordedUnifiedSlotState(undefined), false);
  assert.equal(hasRecordedUnifiedSlotState({ unifiedFlagSnapshots: [] }), false);
  assert.equal(hasRecordedUnifiedSlotState({ legacyKeychainUntouched: true }), true);
  assert.equal(hasRecordedUnifiedSlotState({ unifiedKeychainBefore: null }), true);
  assert.equal(hasRecordedUnifiedSlotState({ unifiedKeychainAfterDigest: digest1 }), true);

  assert.deepEqual(matchesRecordedKeychainValue('before-val', 'before-val', 'after-val'), {
    matchesBefore: true,
    matchesAfter: false,
  });
  assert.deepEqual(matchesRecordedKeychainValue(null, 'before-val', null), {
    matchesBefore: false,
    matchesAfter: true,
  });
  assert.deepEqual(matchesRecordedKeychainValue('super-secret-oauth-value', 'before-val', '[REDACTED]', digest1), {
    matchesBefore: false,
    matchesAfter: true,
  });
  assert.deepEqual(matchesRecordedKeychainValue('external-other', 'before-val', '[REDACTED]', digest1), {
    matchesBefore: false,
    matchesAfter: false,
  });
});

test('switch-journal: 脱敏、多格式邮箱引用检测、托管文件智能合并与状态转换', async () => {
  // 1) sanitizeJournalRows / Files / CliSnapshots
  const sanitizedRows = sanitizeJournalRows({
    [ANTIGRAVITY_VSCDB_KEYS.ONBOARDING]: 'true',
    [SWITCH_TOKEN_KEY]: 'raw-oauth',
    customTokenKey: 'raw-tok',
    [SWITCH_USER_KEY]: 'raw-user-proto',
  });
  assert.deepEqual(sanitizedRows, {
    [ANTIGRAVITY_VSCDB_KEYS.ONBOARDING]: 'true',
    [SWITCH_TOKEN_KEY]: '[REDACTED_OAUTH_TOKEN]',
    customTokenKey: '[REDACTED_OAUTH_TOKEN]',
    [SWITCH_USER_KEY]: '[REDACTED_STATE_ROW]',
  });

  assert.equal(isNonSensitiveIndexFile('/Users/demo/state/accounts.json'), true);
  assert.equal(isNonSensitiveIndexFile('C:\\Users\\demo\\state\\accounts.json'), true);
  assert.equal(isNonSensitiveIndexFile('/Users/demo/state/accounts/acc-1.json'), false);

  const sanitizedFiles = sanitizeJournalFiles([
    { path: '/Users/demo/state/accounts.json', before: '{"a":1}', after: '{"a":2}' },
    { path: '/Users/demo/state/accounts/acc-1.json', before: '{"token":"x"}', after: '{"token":"y"}' },
  ]);
  assert.equal(sanitizedFiles[0].before, '{"a":1}');
  assert.equal(sanitizedFiles[1].before, '[REDACTED_ACCOUNT]');
  assert.equal(sanitizedFiles[1].after, '[REDACTED_ACCOUNT]');

  assert.equal(sanitizeJournalCliSnapshots(undefined), undefined);
  assert.deepEqual(
    sanitizeJournalCliSnapshots([
      { path: '/a', existedBefore: true, before: 'secret' },
      { path: '/b', existedBefore: false, before: null },
    ]),
    [
      { path: '/a', existedBefore: true, before: '[REDACTED_CLI]' },
      { path: '/b', existedBefore: false, before: null },
    ],
  );

  // 2) tryParseJsonRecord
  assert.deepEqual(tryParseJsonRecord('{"k":1}'), { k: 1 });
  assert.equal(tryParseJsonRecord('[1,2]'), null);
  assert.equal(tryParseJsonRecord('invalid'), null);

  // 3) valueContainsEmail：明文、go-keyring-base64、Topic Protobuf、JSON+嵌套 Base64 与脱敏忽略
  const targetEmail = 'alice@example.invalid';
  assert.equal(valueContainsEmail(null, targetEmail), false);
  assert.equal(valueContainsEmail('[REDACTED_OAUTH_TOKEN]', targetEmail), false);
  assert.equal(valueContainsEmail('logged in as ALICE@EXAMPLE.INVALID', targetEmail), true);

  const kcPayload = encodeKeychainOauthPayload(makeAccount('a1', targetEmail), 'go-keyring-base64');
  assert.equal(valueContainsEmail(kcPayload, targetEmail), true);

  const topicRow = replaceTopicRow(
    undefined,
    ANTIGRAVITY_TOPIC_SENTINELS.USER_STATUS,
    encodeUserStatusTopicPayload({ displayName: 'Alice', email: targetEmail }),
  );
  assert.equal(valueContainsEmail(topicRow, targetEmail), true);

  const innerB64 = Buffer.from(`email=${targetEmail}`, 'utf8').toString('base64');
  const outerB64 = Buffer.from(`prefix ${innerB64} suffix`, 'utf8').toString('base64');
  assert.equal(valueContainsEmail(JSON.stringify({ data: outerB64 }), targetEmail), true);
  assert.equal(valueContainsEmail(Buffer.from('bob@example.test', 'utf8').toString('base64'), targetEmail), false);

  // 4) journalReferencesAccount
  const idxBefore = JSON.stringify({
    current_account_id: 'acc-1',
    accounts: [
      { id: 'acc-1', email: 'alice@example.invalid' },
      { id: 'acc-2', email: 'bob@example.test' },
    ],
  });
  const baseJournal = {
    version: 1,
    status: 'completed',
    at: '2026-12-21T00:00:00.000Z',
    before: {},
    after: {},
    files: [{ path: '/Users/demo/state/accounts.json', before: idxBefore, after: idxBefore }],
    keychainBefore: null,
    keychainAfter: '',
  };
  assert.equal(journalReferencesAccount(baseJournal, { id: 'acc-1', email: 'other@example.test' }), true);
  assert.equal(journalReferencesAccount(baseJournal, { id: 'other-id', email: 'alice@example.invalid' }), true);
  // 非激活条目 bob 不触发误命中
  assert.equal(journalReferencesAccount(baseJournal, { id: 'other-id', email: 'bob@example.test' }), false);
  assert.equal(
    journalReferencesAccount(
      { ...baseJournal, files: [{ path: 'C:\\state\\accounts\\acc-9.json', before: '{}', after: '{}' }] },
      { id: 'acc-9' },
    ),
    true,
  );
  assert.equal(
    journalReferencesAccount(
      {
        ...baseJournal,
        files: [],
        cliSnapshots: [{ path: '/p', existedBefore: true, before: null, afterEmail: 'cli@example.test' }],
      },
      { id: 'x', email: 'cli@example.test' },
    ),
    true,
  );
  assert.equal(
    journalReferencesAccount(
      { ...baseJournal, files: [], unifiedKeychainBefore: kcPayload },
      { id: 'x', email: targetEmail },
    ),
    true,
  );

  // 5) resolveManagedFileTarget: 精确/摘要匹配、accounts.json 合并、单账号文件合并与外部冲突
  const idxFileBefore = JSON.stringify({
    current_account_id: 'acc-1',
    current_target_ide: 'antigravity',
    accounts: [
      { id: 'acc-1', email: 'alice@example.invalid', last_used: 100 },
      { id: 'acc-2', email: 'bob@example.test', last_used: 50 },
    ],
  });
  const idxFileAfter = JSON.stringify({
    current_account_id: 'acc-2',
    current_target_ide: 'antigravity',
    accounts: [
      { id: 'acc-1', email: 'alice@example.invalid', last_used: 100 },
      { id: 'acc-2', email: 'bob@example.test', last_used: 200 },
    ],
  });
  const savedIdx = {
    path: '/Users/demo/state/accounts.json',
    before: idxFileBefore,
    after: idxFileAfter,
    afterDigest: sha256(idxFileAfter),
  };
  assert.equal(resolveManagedFileTarget(savedIdx, idxFileAfter, 'before'), idxFileBefore);

  // accounts.json 被额外新增了第 3 个账号但 current_account_id 仍匹配 after -> 智能合并保留第 3 个账号
  const curIdxWithExtra = JSON.stringify({
    current_account_id: 'acc-2',
    current_target_ide: 'antigravity',
    accounts: [
      { id: 'acc-1', email: 'alice@example.invalid', last_used: 100 },
      { id: 'acc-2', email: 'bob@example.test', last_used: 200 },
      { id: 'acc-3', email: 'carol@example.test', last_used: 300 },
    ],
  });
  const mergedIdx = JSON.parse(resolveManagedFileTarget(savedIdx, curIdxWithExtra, 'before'));
  assert.equal(mergedIdx.current_account_id, 'acc-1');
  assert.equal(mergedIdx.accounts.length, 3);
  assert.equal(mergedIdx.accounts[1].last_used, 50);

  // accounts.json 外部切到 acc-3 -> 冲突返回 null
  const externalIdx = JSON.stringify({ current_account_id: 'acc-3', current_target_ide: 'antigravity', accounts: [] });
  assert.equal(resolveManagedFileTarget(savedIdx, externalIdx, 'before'), null);

  // 单账号文件仅 access_token 刷新 -> 智能合并 last_used
  const accBefore = JSON.stringify({
    id: 'acc-1',
    email: 'alice@example.invalid',
    last_used: 100,
    token: { access_token: 'old-at', refresh_token: 'rt-1', project_id: 'p1' },
  });
  const accAfter = JSON.stringify({
    id: 'acc-1',
    email: 'alice@example.invalid',
    last_used: 200,
    token: { access_token: 'old-at', refresh_token: 'rt-1', project_id: 'p1' },
  });
  const accCurrentRefreshed = JSON.stringify({
    id: 'acc-1',
    email: 'alice@example.invalid',
    last_used: 200,
    token: { access_token: 'new-at', refresh_token: 'rt-1', project_id: 'p1' },
  });
  const savedAcc = { path: '/Users/demo/state/accounts/acc-1.json', before: accBefore, after: accAfter };
  const mergedAcc = JSON.parse(resolveManagedFileTarget(savedAcc, accCurrentRefreshed, 'before'));
  assert.equal(mergedAcc.last_used, 100);
  assert.equal(mergedAcc.token.access_token, 'new-at');

  // 单账号文件 refresh_token 变化 -> 外部冲突返回 null
  const accTokenChanged = JSON.stringify({
    id: 'acc-1',
    email: 'alice@example.invalid',
    last_used: 200,
    token: { access_token: 'new-at', refresh_token: 'rt-DIFFERENT', project_id: 'p1' },
  });
  assert.equal(resolveManagedFileTarget(savedAcc, accTokenChanged, 'before'), null);

  // 6) completedRollbackJournal / pendingCliRollbackJournal / expiredJournalRecord
  const richJournal = {
    ...baseJournal,
    before: { [SWITCH_TOKEN_KEY]: 'secret' },
    after: { [SWITCH_TOKEN_KEY]: 'secret2' },
    afterDigest: 'abc',
    keychainBefore: 'kb',
    keychainAfter: 'ka',
    keychainAfterDigest: 'kd',
    unifiedKeychainBefore: 'ukb',
    unifiedKeychainAfter: 'uka',
    unifiedKeychainAfterDigest: 'ukd',
    cliSnapshots: [{ path: '/p', existedBefore: true, before: 'cli-secret' }],
  };
  const rolled = completedRollbackJournal(richJournal);
  assert.equal(rolled.status, 'rolled-back');
  assert.equal(rolled.before[SWITCH_TOKEN_KEY], '[REDACTED_OAUTH_TOKEN]');
  assert.equal(rolled.keychainBefore, null);
  assert.equal(rolled.unifiedKeychainBefore, null);
  assert.equal(rolled.cliSnapshots[0].before, '[REDACTED_CLI]');

  const pending = pendingCliRollbackJournal(richJournal, [{ path: '/p', existedBefore: true, before: 'retry-me' }]);
  assert.equal(pending.status, 'cli-rollback-pending');
  assert.equal(pending.cliSnapshots[0].before, 'retry-me');

  const expired = expiredJournalRecord(richJournal, Date.UTC(2026, 11, 21, 0, 0, 0));
  assert.equal(expired.status, 'expired');
  assert.equal(expired.expiredAt, '2026-12-21T00:00:00.000Z');
  assert.deepEqual(expired.files, []);

  // 7) computeAccountTargetRevision / computeAccountIdentityPin / writeJournalWithTransientRetry
  const baseAcc = makeAccount('acc-pin', 'pin@example.invalid', { refreshToken: 'rt-1' });
  const refreshedAcc = {
    ...baseAcc,
    token: { ...baseAcc.token, access_token: 'at-new', expiry_timestamp: baseAcc.token.expiry_timestamp + 3600 },
  };
  const rotatedAcc = makeAccount('acc-pin', 'pin@example.invalid', { refreshToken: 'rt-2' });
  assert.notEqual(computeAccountTargetRevision(baseAcc), computeAccountTargetRevision(refreshedAcc));
  assert.equal(computeAccountIdentityPin(baseAcc), computeAccountIdentityPin(refreshedAcc));
  assert.notEqual(computeAccountIdentityPin(baseAcc), computeAccountIdentityPin(rotatedAcc));

  let attempts = 0;
  let lastSaved = null;
  await writeJournalWithTransientRetry('/tmp/j.json', { ok: true }, async (_p, val) => {
    attempts += 1;
    if (attempts === 1) {
      const err = new Error('transient');
      err.code = 'EBUSY';
      throw err;
    }
    lastSaved = val;
  });
  assert.equal(attempts, 2);
  assert.deepEqual(lastSaved, { ok: true });

  await assert.rejects(
    () =>
      writeJournalWithTransientRetry('/tmp/j.json', { ok: false }, async () => {
        const err = new Error('disk full');
        err.code = 'ENOSPC';
        throw err;
      }),
    /disk full/,
  );
});

test('switch-cli-and-reconcile: 路径白名单、CLI 快照捕获/同步/恢复与 fallback 回退', async (t) => {
  const root = await makeTempDir(t, 'gb-switch-cli-');
  const stateDir = join(root, 'state');
  const geminiDir = join(root, '.gemini');
  await mkdir(join(geminiDir, 'antigravity-cli'), { recursive: true });
  await mkdir(stateDir, { recursive: true });

  const ctx = {
    stateDir,
    geminiDir,
    async getAccount(id) {
      if (id === 'acc-prev') return makeAccount('acc-prev', 'prev@example.invalid', { refreshToken: 'rt-prev' });
      return null;
    },
  };

  // 1) 白名单校验
  const legacyPaths = getCliCredentialPaths(ctx, { targetUnified: false });
  const unifiedPaths = getCliCredentialPaths(ctx, { targetUnified: true });
  assert.equal(legacyPaths.length, 2);
  assert.equal(unifiedPaths.length, 2);
  assert.equal(isAllowedCliCredentialPath(ctx, legacyPaths[0]), true);
  assert.equal(isAllowedCliCredentialPath(ctx, unifiedPaths[1]), true);
  assert.equal(resolveAllowedCliCredentialPath(ctx, `${geminiDir}/../outside`), null);
  assert.equal(resolveAllowedCliCredentialPath(ctx, ''), null);
  assert.equal(resolveAllowedCliCredentialPath(ctx, join(root, 'other-token')), null);

  // assertRegularOwnedFile & isOptionalRegularOwnedFile
  assert.equal(await isOptionalRegularOwnedFile(join(root, 'absent.txt')), false);
  const regFile = join(root, 'regular.txt');
  await writeFile(regFile, 'ok', 'utf8');
  await assertRegularOwnedFile(regFile);
  assert.equal(await isOptionalRegularOwnedFile(regFile), true);
  await assert.rejects(
    () => assertRegularOwnedFile(root),
    (err) => err?.message === bt('switch.err.invalid_login_file'),
  );

  // 2) 非侵入同步：文件不存在时不创建
  const emptySync = await syncExistingCliCredentials(ctx, '{"token":{"email":"a@example.invalid"}}');
  assert.deepEqual(emptySync, { syncedPaths: [], warnings: [] });

  // 3) 创建现有 CLI 凭据 + 残留 unified 文件，测试快照与切换到 Legacy 同步
  const cliTokenPath = join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token');
  const legacyTokenPath = join(geminiDir, ANTIGRAVITY_LEGACY_TOKEN_FILE);
  const unifiedTokenPath = join(geminiDir, ANTIGRAVITY_UNIFIED_TOKEN_FILE);
  const origCliContent = `${JSON.stringify({ token: { email: 'prev@example.invalid', refresh_token: 'rt-prev' } })}\n`;
  const origUnifiedContent = `${JSON.stringify({ token: { email: 'prev@example.invalid', refresh_token: 'rt-prev-u' } })}\n`;
  await writeFile(cliTokenPath, origCliContent, 'utf8');
  await writeFile(legacyTokenPath, origCliContent, 'utf8');
  await writeFile(unifiedTokenPath, origUnifiedContent, 'utf8');

  const nextAcc = makeAccount('acc-next', 'next@example.invalid', { unified: false, refreshToken: 'rt-next' });
  const nextPayload = JSON.stringify({
    token: { email: 'next@example.invalid', access_token: 'at-next', refresh_token: 'rt-next' },
  });

  const snapshots = await snapshotExistingCliCredentials(ctx, nextPayload, nextAcc);
  assert.equal(snapshots.length, 3);
  assert.equal(snapshots.find((s) => s.path === unifiedTokenPath)?.deletedAfter, true);

  const syncRes = await syncExistingCliCredentials(ctx, nextPayload, { targetUnified: false });
  assert.equal(syncRes.warnings.length, 0);
  assert.equal(syncRes.syncedPaths.length, 3);
  assert.equal(await exists(unifiedTokenPath), false);

  // 模拟同账号刷新了 access_token（legacyTokenPath），而 cliTokenPath 被外部切成了 third@example.test
  await writeFile(
    legacyTokenPath,
    `${JSON.stringify({ token: { email: 'next@example.invalid', access_token: 'refreshed-at', refresh_token: 'rt-next' } })}\n`,
    'utf8',
  );
  await writeFile(
    cliTokenPath,
    `${JSON.stringify({ token: { email: 'third@example.test', refresh_token: 'rt-third' } })}\n`,
    'utf8',
  );

  // 加入一个非法路径 snapshot 验证拦截
  const restoreRes = await restoreCliSnapshots(ctx, [
    ...snapshots,
    { path: join(root, 'illegal-path'), existedBefore: true, before: 'x' },
  ]);
  // legacyTokenPath 同账号刷新恢复成功 + unifiedTokenPath(deletedAfter) 重建恢复成功
  assert.ok(restoreRes.syncedPaths.includes(legacyTokenPath));
  assert.ok(restoreRes.syncedPaths.includes(unifiedTokenPath));
  assert.equal(await readFile(legacyTokenPath, 'utf8'), origCliContent);
  assert.equal(await readFile(unifiedTokenPath, 'utf8'), origUnifiedContent);
  // cliTokenPath 外部冲突跳过 + illegal-path 拦截
  assert.ok(restoreRes.externalConflictPaths.includes(cliTokenPath));
  assert.ok(restoreRes.externalConflictPaths.includes(join(root, 'illegal-path')));
  assert.equal(restoreRes.retryableSnapshots.length, 0);

  // 4) 写入 I/O 失败 -> 收入 retryableSnapshots
  await writeFile(legacyTokenPath, `${nextPayload}\n`, 'utf8');
  const failRestore = await restoreCliSnapshots(
    {
      ...ctx,
      async writeCliText() {
        throw new Error('EBUSY simulated');
      },
    },
    [snapshots.find((s) => s.path === legacyTokenPath)],
  );
  assert.equal(failRestore.retryableSnapshots.length, 1);
  assert.equal(failRestore.warnings.length, 1);

  // 5) resolveRollbackCliPayload 优先级 + fallbackJournal 模式
  const prevKc = encodeKeychainOauthPayload(makeAccount('acc-prev', 'prev@example.invalid', { refreshToken: 'rt-kc' }));
  const fromKc = await resolveRollbackCliPayload(ctx, {
    files: [],
    keychainBefore: prevKc,
    unifiedKeychainBefore: null,
  });
  assert.ok(fromKc.includes('rt-kc'));

  const fromIndex = await resolveRollbackCliPayload(ctx, {
    files: [
      {
        path: join(stateDir, 'accounts.json'),
        before: JSON.stringify({ current_account_id: 'acc-prev' }),
        after: JSON.stringify({
          current_account_id: 'acc-next',
          accounts: [{ id: 'acc-next', email: 'next@example.invalid' }],
        }),
      },
    ],
    keychainBefore: null,
  });
  assert.ok(fromIndex.includes('rt-prev'));

  // fallbackJournal 模式恢复 legacyTokenPath，跳过已被外部修改的 cliTokenPath
  await writeFile(legacyTokenPath, `${nextPayload}\n`, 'utf8');
  const fbRes = await restoreCliSnapshots(ctx, undefined, {
    files: [
      {
        path: join(stateDir, 'accounts.json'),
        before: JSON.stringify({ current_account_id: 'acc-prev' }),
        after: JSON.stringify({
          current_account_id: 'acc-next',
          accounts: [{ id: 'acc-next', email: 'next@example.invalid' }],
        }),
      },
    ],
    keychainBefore: null,
  });
  assert.deepEqual(fbRes.syncedPaths, [legacyTokenPath]);
  assert.deepEqual(fbRes.externalConflictPaths, [cliTokenPath]);
});

test('reconcileRollbackTransaction: 全状态机分支（none / 校验失败 / committed / cli-pending / restored）', async (t) => {
  const root = await makeTempDir(t, 'gb-reconcile-');
  const stateDir = join(root, 'state');
  const profileDir = join(root, 'profile');
  const geminiDir = join(root, '.gemini');
  const dbDir = join(profileDir, 'User', 'globalStorage');
  const dbPath = join(dbDir, 'state.vscdb');
  const journalPath = join(stateDir, 'account-switch-journal.json');
  const rollbackPath = join(stateDir, 'account-switch-rollback.json');
  const accountsIndexPath = join(stateDir, 'accounts.json');
  const cliTokenPath = join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token');
  const unifiedFlagPath = join(geminiDir, ANTIGRAVITY_UNIFIED_SESSION_FLAG_KEYRING);

  await mkdir(dbDir, { recursive: true });
  await mkdir(join(geminiDir, 'antigravity-cli'), { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await writeFile(dbPath, 'mock-sqlite-placeholder', 'utf8');

  const rowsSwitched = { [SWITCH_TOKEN_KEY]: 'switched-token' };
  const rowsOrig = { [SWITCH_TOKEN_KEY]: 'orig-token' };
  const idxSwitched = JSON.stringify({
    current_account_id: 'acc-2',
    accounts: [{ id: 'acc-2', email: 'b@example.test' }],
  });
  const idxOrig = JSON.stringify({
    current_account_id: 'acc-1',
    accounts: [{ id: 'acc-1', email: 'a@example.invalid' }],
  });
  const cliOrig = `${JSON.stringify({ token: { email: 'a@example.invalid', refresh_token: 'rt-1' } })}\n`;
  const cliSwitched = `${JSON.stringify({ token: { email: 'b@example.test', refresh_token: 'rt-2' } })}\n`;

  const cliSnap = {
    path: cliTokenPath,
    existedBefore: true,
    before: cliOrig,
    afterDigest: digestSecretValue(cliSwitched),
    afterEmail: 'b@example.test',
  };
  const unifiedFlagSnap = { path: unifiedFlagPath, existedBefore: false, existsAfter: true };

  const originalJournal = {
    version: 1,
    status: 'completed',
    at: '2026-12-21T00:00:00.000Z',
    before: rowsOrig,
    after: rowsSwitched,
    files: [{ path: accountsIndexPath, before: idxOrig, after: idxSwitched }],
    cliSnapshots: [cliSnap],
    keychainBefore: 'kc-orig',
    keychainAfter: 'kc-switched',
    unifiedKeychainBefore: null,
    unifiedKeychainAfter: 'ukc-switched',
    unifiedFlagSnapshots: [unifiedFlagSnap],
  };

  const makeRollbackRecord = (overrides = {}) => ({
    version: 1,
    phase: 'committed',
    databasePath: dbPath,
    hadDatabase: true,
    rowsBefore: rowsSwitched,
    rowsAfter: rowsOrig,
    files: [{ path: accountsIndexPath, before: idxSwitched, after: idxOrig }],
    cliSnapshots: [cliSnap],
    keychainBefore: 'kc-switched',
    keychainAfter: 'kc-orig',
    unifiedKeychainBefore: 'ukc-switched',
    unifiedKeychainAfter: null,
    unifiedFlagSnapshots: [unifiedFlagSnap],
    originalJournal,
    ...overrides,
  });

  const dbTx = createMemoryDbTx(rowsOrig);
  const kc = createMemoryKeychain({
    [`${ANTIGRAVITY_KEYCHAIN_SERVICE}/${ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY}`]: 'kc-switched',
    [`${ANTIGRAVITY_KEYCHAIN_SERVICE}/${ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED}`]: 'ukc-switched',
  });
  let invalidatedCount = 0;
  let customWriteCli;

  const ctx = {
    stateDir,
    geminiDir,
    keychain: kc,
    getProfile: () => profileDir,
    getTarget: () => ({ appPath: '/Users/demo/Antigravity.app', profile: profileDir }),
    getJournalPath: () => journalPath,
    getRollbackPath: () => rollbackPath,
    database: () => dbTx,
    getAccount: async () => null,
    get writeCliText() {
      return customWriteCli;
    },
    invalidateRuntimeCaches() {
      invalidatedCount += 1;
    },
  };

  // 1) 无 rollback 文件 -> 'none'
  assert.equal(await reconcileRollbackTransaction(ctx), 'none');

  // 2) 非法 identity（version / 路径不在白名单）-> 抛 rollback_identity
  await writeFile(rollbackPath, JSON.stringify(makeRollbackRecord({ version: 2 })), 'utf8');
  await assert.rejects(
    () => reconcileRollbackTransaction(ctx),
    (err) => err?.message === bt('switch.err.rollback_identity'),
  );

  await writeFile(
    rollbackPath,
    JSON.stringify(makeRollbackRecord({ files: [{ path: join(root, 'outside.json'), before: '{}', after: '{}' }] })),
    'utf8',
  );
  await assert.rejects(
    () => reconcileRollbackTransaction(ctx),
    (err) => err?.message === bt('switch.err.rollback_identity'),
  );

  // 3) Journal 被外部篡改 -> 抛 journal_modified
  await writeFile(rollbackPath, JSON.stringify(makeRollbackRecord()), 'utf8');
  await writeFile(journalPath, JSON.stringify({ ...originalJournal, status: 'tampered' }), 'utf8');
  await assert.rejects(
    () => reconcileRollbackTransaction(ctx),
    (err) => err?.message === bt('switch.err.journal_modified'),
  );

  // 4) DB 行被外部修改 -> 抛 db_external_modified
  await writeFile(journalPath, JSON.stringify({ ...originalJournal, status: 'rolling-back' }), 'utf8');
  dbTx.setRows({ [SWITCH_TOKEN_KEY]: 'external-unknown' });
  await assert.rejects(
    () => reconcileRollbackTransaction(ctx),
    (err) => err?.message === bt('switch.err.db_external_modified'),
  );

  // 5) 托管文件被外部修改 -> 抛 account_file_external
  dbTx.setRows(rowsOrig);
  await writeFile(accountsIndexPath, '{"current_account_id":"stranger"}', 'utf8');
  await assert.rejects(
    () => reconcileRollbackTransaction(ctx),
    (err) => err?.message === bt('switch.err.account_file_external'),
  );

  // 6) Keychain 被外部修改 -> 抛 keychain_external
  await writeFile(accountsIndexPath, idxSwitched, 'utf8');
  kc.store.set(`${ANTIGRAVITY_KEYCHAIN_SERVICE}/${ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY}`, 'kc-external');
  await assert.rejects(
    () => reconcileRollbackTransaction(ctx),
    (err) => err?.message === bt('switch.err.keychain_external'),
  );

  // 7) Committed 分支 + CLI 写入失败 -> 返回 'cli-rollback-pending'
  kc.store.set(`${ANTIGRAVITY_KEYCHAIN_SERVICE}/${ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY}`, 'kc-switched');
  await writeFile(unifiedFlagPath, '', 'utf8');
  await writeFile(cliTokenPath, cliSwitched, 'utf8');
  customWriteCli = async () => {
    throw new Error('EIO cli locked');
  };
  const pendingStatus = await reconcileRollbackTransaction(ctx);
  assert.equal(pendingStatus, 'cli-rollback-pending');
  assert.equal(await exists(rollbackPath), false);
  assert.equal(await readFile(accountsIndexPath, 'utf8'), idxOrig);
  assert.equal(kc.store.get(`${ANTIGRAVITY_KEYCHAIN_SERVICE}/${ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY}`), 'kc-orig');
  assert.equal(kc.store.has(`${ANTIGRAVITY_KEYCHAIN_SERVICE}/${ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED}`), false);
  assert.equal(await exists(unifiedFlagPath), false);
  const pendingJournalOnDisk = JSON.parse(await readFile(journalPath, 'utf8'));
  assert.equal(pendingJournalOnDisk.status, 'cli-rollback-pending');
  assert.equal(pendingJournalOnDisk.cliSnapshots.length, 1);

  // 8) 从 cli-rollback-pending 重试恢复 -> 返回 'rolled-back'
  customWriteCli = undefined;
  await writeFile(rollbackPath, JSON.stringify(makeRollbackRecord()), 'utf8');
  const rolledStatus = await reconcileRollbackTransaction(ctx);
  assert.equal(rolledStatus, 'rolled-back');
  assert.equal(await readFile(cliTokenPath, 'utf8'), cliOrig);
  const rolledJournalOnDisk = JSON.parse(await readFile(journalPath, 'utf8'));
  assert.equal(rolledJournalOnDisk.status, 'rolled-back');
  assert.ok(rolledJournalOnDisk.cliSyncedPaths.includes(cliTokenPath));

  // 9) Prepared 且 DB 仍在 rowsBefore -> 放弃回滚，恢复到切换后状态，返回 'restored'
  dbTx.setRows(rowsSwitched);
  await writeFile(accountsIndexPath, idxOrig, 'utf8');
  await writeFile(journalPath, JSON.stringify({ ...originalJournal, status: 'rolling-back' }), 'utf8');
  await writeFile(rollbackPath, JSON.stringify(makeRollbackRecord({ phase: 'prepared' })), 'utf8');
  const restoredStatus = await reconcileRollbackTransaction(ctx);
  assert.equal(restoredStatus, 'restored');
  assert.equal(await exists(rollbackPath), false);
  assert.equal(await readFile(accountsIndexPath, 'utf8'), idxSwitched);
  assert.equal(kc.store.get(`${ANTIGRAVITY_KEYCHAIN_SERVICE}/${ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY}`), 'kc-switched');
  assert.equal(kc.store.get(`${ANTIGRAVITY_KEYCHAIN_SERVICE}/${ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED}`), 'ukc-switched');
  assert.equal(await exists(unifiedFlagPath), true);
  assert.equal(JSON.parse(await readFile(journalPath, 'utf8')).status, 'completed');
  assert.equal(invalidatedCount, 3);
});

test('guardAntigravityStopped / archivePreviousJournal / restoreManagedFilesAndKeychain: 守卫、归档轮转与回滚恢复', async (t) => {
  // 1) guardAntigravityStopped
  await guardAntigravityStopped({ getTarget: () => ({ appPath: '/app' }), isRunning: async () => false });
  await assert.rejects(
    () => guardAntigravityStopped({ getTarget: () => ({ appPath: '/app' }), isRunning: async () => true }),
    (err) => err?.message === bt('switch.err.stop_app_first'),
  );
  await assert.rejects(
    () =>
      guardAntigravityStopped({
        getTarget: () => ({ appPath: '/app' }),
        inspectProcesses: async () => ({
          uiRunning: false,
          insidersRunning: true,
          detachedDaemons: [],
          detachedDaemonKinds: [],
        }),
      }),
    (err) => err?.message === bt('switch.err.stop_app_first'),
  );
  await assert.rejects(
    () =>
      guardAntigravityStopped({
        getTarget: () => ({ appPath: '/app' }),
        inspectProcesses: async () => ({
          uiRunning: false,
          insidersRunning: false,
          detachedDaemons: [{ pid: 1234, kind: 'language_server' }],
          detachedDaemonKinds: ['language_server'],
        }),
      }),
    /1234/,
  );

  // 2) archivePreviousJournal: 脱敏并只保留最近 3 份
  const root = await makeTempDir(t, 'gb-archive-restore-');
  const stateDir = join(root, 'state');
  const sampleJournal = {
    version: 1,
    status: 'completed',
    at: '2026-12-21T00:00:00.000Z',
    before: { [SWITCH_TOKEN_KEY]: 'raw-secret' },
    after: { [SWITCH_TOKEN_KEY]: 'raw-secret-2' },
    files: [{ path: join(stateDir, 'accounts', 'acc-1.json'), before: 's1', after: 's2' }],
    keychainBefore: 'kc-secret',
    keychainAfter: 'kc-secret-2',
    unifiedKeychainBefore: 'ukc-secret',
    unifiedKeychainAfter: null,
  };
  for (let i = 0; i < 5; i += 1) {
    await archivePreviousJournal(stateDir, sampleJournal);
    await new Promise((r) => setTimeout(r, 5));
  }
  const backupDir = join(stateDir, 'account-switch-backups');
  const backupFiles = (await readdir(backupDir)).filter((f) => f.endsWith('.json'));
  assert.equal(backupFiles.length, 3);
  const archivedContent = JSON.parse(await readFile(join(backupDir, backupFiles[0]), 'utf8'));
  assert.equal(archivedContent.keychainBefore, '[REDACTED]');
  assert.equal(archivedContent.keychainAfter, '[REDACTED]');
  assert.equal(archivedContent.unifiedKeychainBefore, '[REDACTED]');
  assert.equal(archivedContent.unifiedKeychainAfter, null);
  assert.equal(archivedContent.before[SWITCH_TOKEN_KEY], '[REDACTED_OAUTH_TOKEN]');
  assert.equal(archivedContent.files[0].before, '[REDACTED_ACCOUNT]');

  // 3) restoreManagedFilesAndKeychain
  const filePath = join(stateDir, 'accounts.json');
  const beforeIdx = JSON.stringify({ current_account_id: 'acc-1', accounts: [] });
  const afterIdx = JSON.stringify({ current_account_id: 'acc-2', accounts: [] });
  await writeFile(filePath, afterIdx, 'utf8');

  const kc = createMemoryKeychain({
    [`${ANTIGRAVITY_KEYCHAIN_SERVICE}/${ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY}`]: 'kc-after',
    [`${ANTIGRAVITY_KEYCHAIN_SERVICE}/${ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED}`]: 'ukc-after',
  });
  const flagFile = join(root, ANTIGRAVITY_UNIFIED_SESSION_FLAG_KEYRING);
  await writeFile(flagFile, '', 'utf8');

  await restoreManagedFilesAndKeychain(
    kc,
    [{ path: filePath, before: beforeIdx, after: afterIdx }],
    'kc-before',
    '[REDACTED]',
    digestSecretValue('kc-after'),
    {
      unifiedKeychainBefore: null,
      unifiedKeychainAfter: '[REDACTED]',
      unifiedKeychainAfterDigest: digestSecretValue('ukc-after'),
      unifiedFlagSnapshots: [{ path: flagFile, existedBefore: false, existsAfter: true }],
    },
  );
  assert.equal(await readFile(filePath, 'utf8'), beforeIdx);
  assert.equal(kc.store.get(`${ANTIGRAVITY_KEYCHAIN_SERVICE}/${ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY}`), 'kc-before');
  assert.equal(kc.store.has(`${ANTIGRAVITY_KEYCHAIN_SERVICE}/${ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED}`), false);
  assert.equal(await exists(flagFile), false);

  // 外部修改文件与钥匙串均拒绝
  await writeFile(filePath, JSON.stringify({ current_account_id: 'external-acc' }), 'utf8');
  await assert.rejects(
    () =>
      restoreManagedFilesAndKeychain(
        kc,
        [{ path: filePath, before: beforeIdx, after: afterIdx }],
        'kc-before',
        'kc-after',
      ),
    (err) => err?.message === bt('switch.err.files_changed_after'),
  );

  await writeFile(filePath, afterIdx, 'utf8');
  kc.store.set(`${ANTIGRAVITY_KEYCHAIN_SERVICE}/${ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY}`, 'kc-stranger');
  await assert.rejects(
    () =>
      restoreManagedFilesAndKeychain(
        kc,
        [{ path: filePath, before: beforeIdx, after: afterIdx }],
        'kc-before',
        'kc-after',
      ),
    (err) => err?.message === bt('switch.err.keychain_updated'),
  );

  // 非常规文件（目录）标志拒绝（跨平台覆盖 applyUnifiedFlagSnapshots 与 inspectOptionalRegularOwnedFlag）
  const dirFlag = join(root, 'dir-flag');
  const dirFlagRemove = join(root, 'dir-flag-remove');
  await mkdir(dirFlag, { recursive: true });
  await mkdir(dirFlagRemove, { recursive: true });
  await assert.rejects(
    () =>
      applyUnifiedFlagSnapshots(
        [
          { path: dirFlag, existedBefore: false, existsAfter: true },
          { path: dirFlagRemove, existedBefore: true, existsAfter: false },
        ],
        'after',
      ),
    (err) => err?.message === bt('switch.err.invalid_login_file'),
  );

  // POSIX 符号链接拒绝（补充覆盖 applyUnifiedFlagSnapshots 与 assertRegularOwnedFile）
  if (!IS_WINDOWS) {
    const targetFile = join(root, 'real-target');
    const symFlag = join(root, 'sym-flag');
    await writeFile(targetFile, '', 'utf8');
    await symlink(targetFile, symFlag);
    await assert.rejects(
      () => applyUnifiedFlagSnapshots([{ path: symFlag, existedBefore: false, existsAfter: true }], 'after'),
      (err) => err?.message === bt('switch.err.invalid_login_file'),
    );
  }
});

test('switch-cli-and-reconcile: 补充覆盖 CLI 非常规文件/幂等/缺失分支、回滚校验失败、无库事务与补偿错误收集', async (t) => {
  const root = await makeTempDir(t, 'gb-switch-extra-');
  const stateDir = join(root, 'state');
  const profileDir = join(root, 'profile');
  const geminiDir = join(root, '.gemini');
  const dbDir = join(profileDir, 'User', 'globalStorage');
  const dbPath = join(dbDir, 'state.vscdb');
  const journalPath = join(stateDir, 'account-switch-journal.json');
  const rollbackPath = join(stateDir, 'account-switch-rollback.json');
  const accountsIndexPath = join(stateDir, 'accounts.json');

  await mkdir(join(geminiDir, 'antigravity-cli'), { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await mkdir(dbDir, { recursive: true });

  // 1) 无 geminiDir / 无 payloadJson / 非 ENOENT 错误重抛
  assert.deepEqual(getCliCredentialPaths({ stateDir }), []);
  assert.deepEqual(await syncExistingCliCredentials({ stateDir, geminiDir }, null), { syncedPaths: [], warnings: [] });
  await assert.rejects(
    () => isOptionalRegularOwnedFile(root),
    (err) => err?.message === bt('switch.err.invalid_login_file'),
  );

  // 2) CLI 路径为目录（非常规文件）时：syncExistingCliCredentials 记 warning，snapshotExistingCliCredentials 跳过
  const cliTokenPath = join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token');
  const staleUnifiedPath = join(geminiDir, ANTIGRAVITY_UNIFIED_TOKEN_FILE);
  await mkdir(cliTokenPath, { recursive: true });
  await mkdir(staleUnifiedPath, { recursive: true });
  const nonRegSync = await syncExistingCliCredentials({ stateDir, geminiDir }, '{"token":{"refresh_token":"r"}}', {
    targetUnified: false,
  });
  assert.equal(nonRegSync.syncedPaths.length, 0);
  assert.equal(nonRegSync.warnings.length, 2);

  const nonRegSnaps = await snapshotExistingCliCredentials(
    { stateDir, geminiDir },
    null,
    makeAccount('a1', 'a@example.invalid', { unified: false }),
  );
  assert.deepEqual(nonRegSnaps, []);

  // 3) restoreCliSnapshots 边界：空数组、无 fallback、fallback 无 payload/无 email/写入失败、
  //    快照跳过（existedBefore=false / [REDACTED_CLI]）、缺失非 deletedAfter、非常规文件、已幂等相等、afterDigest 精确匹配
  const baseCtx = {
    stateDir,
    geminiDir,
    async getAccount() {
      return null;
    },
  };
  assert.deepEqual(await restoreCliSnapshots(baseCtx, []), {
    syncedPaths: [],
    warnings: [],
    retryableSnapshots: [],
    externalConflictPaths: [],
  });
  assert.deepEqual(await restoreCliSnapshots(baseCtx, undefined, undefined), {
    syncedPaths: [],
    warnings: [],
    retryableSnapshots: [],
    externalConflictPaths: [],
  });
  assert.equal(await resolveRollbackCliPayload(baseCtx, { files: [], keychainBefore: 'not-valid', unifiedKeychainBefore: null }), null);

  // unifiedKeychainBefore 优先解析
  const unifiedKc = encodeKeychainOauthPayload(makeAccount('u1', 'u@example.invalid', { unified: true, refreshToken: 'rt-u' }));
  const fromUnified = await resolveRollbackCliPayload(baseCtx, {
    files: [],
    keychainBefore: null,
    unifiedKeychainBefore: unifiedKc,
  });
  assert.ok(fromUnified?.includes('rt-u'));

  // fallback 无 payload / 有 payload 但无 switchedToEmail
  assert.equal((await restoreCliSnapshots(baseCtx, undefined, { files: [], keychainBefore: null })).syncedPaths.length, 0);
  assert.equal(
    (await restoreCliSnapshots(baseCtx, undefined, { files: [], keychainBefore: unifiedKc })).syncedPaths.length,
    0,
  );

  // 准备合法普通文件 legacyTokenPath 测 fallback 写入异常 + snapshot 幂等/缺失/afterDigest
  const legacyTokenPath = join(geminiDir, ANTIGRAVITY_LEGACY_TOKEN_FILE);
  const beforeText = `${JSON.stringify({ token: { email: 'a@example.invalid', refresh_token: 'rt-a' } })}\n`;
  const afterText = `${JSON.stringify({ token: { email: 'b@example.test', refresh_token: 'rt-b' } })}\n`;
  await writeFile(legacyTokenPath, afterText, 'utf8');

  const fbWriteFail = await restoreCliSnapshots(
    {
      ...baseCtx,
      async writeCliText() {
        throw new Error('EACCES mock');
      },
    },
    undefined,
    {
      files: [
        {
          path: accountsIndexPath,
          before: '{}',
          after: JSON.stringify({
            current_account_id: 'b1',
            accounts: [{ id: 'b1', email: 'b@example.test' }],
          }),
        },
      ],
      keychainBefore: unifiedKc,
    },
  );
  assert.equal(fbWriteFail.retryableSnapshots.length, 1);
  assert.equal(fbWriteFail.warnings.length, 1);

  // snapshot 综合：跳过 redacted/existedBefore=false，非普通文件 cliTokenPath，缺失文件，afterDigest 匹配恢复，随后再跑一次命中幂等相等
  const restoreEdge = await restoreCliSnapshots(baseCtx, [
    { path: legacyTokenPath, existedBefore: false, before: null },
    { path: legacyTokenPath, existedBefore: true, before: '[REDACTED_CLI]' },
    { path: cliTokenPath, existedBefore: true, before: beforeText },
    { path: legacyTokenPath, existedBefore: true, before: beforeText, afterDigest: digestSecretValue(afterText) },
  ]);
  assert.deepEqual(restoreEdge.syncedPaths, [legacyTokenPath]);
  assert.ok(restoreEdge.externalConflictPaths.includes(cliTokenPath));

  const idempotentRes = await restoreCliSnapshots(baseCtx, [
    { path: legacyTokenPath, existedBefore: true, before: beforeText, afterDigest: digestSecretValue(afterText) },
  ]);
  assert.deepEqual(idempotentRes.syncedPaths, [legacyTokenPath]);

  await rm(legacyTokenPath, { force: true });
  const missingNonDeleted = await restoreCliSnapshots(baseCtx, [
    { path: legacyTokenPath, existedBefore: true, before: beforeText },
  ]);
  assert.deepEqual(missingNonDeleted.externalConflictPaths, [legacyTokenPath]);

  // 4) reconcileRollbackTransaction 边界：
  //    非法 unifiedFlagSnapshots / cliSnapshots、非法 cliSyncedPaths 类型、db 存在性变化、
  //    unifiedKeychain 外部篡改、hadDatabase=false + keychainAfter=null 删除 legacy keychain
  const origIdx = JSON.stringify({ current_account_id: 'a1', accounts: [] });
  const nextIdx = JSON.stringify({ current_account_id: 'b1', accounts: [] });
  await writeFile(accountsIndexPath, nextIdx, 'utf8');
  const kc = createMemoryKeychain({
    [`${ANTIGRAVITY_KEYCHAIN_SERVICE}/${ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY}`]: 'kc-after',
    [`${ANTIGRAVITY_KEYCHAIN_SERVICE}/${ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED}`]: 'ukc-external',
  });
  const baseJournal = {
    version: 1,
    status: 'completed',
    at: '2026-12-24T00:00:00.000Z',
    before: {},
    after: {},
    files: [{ path: accountsIndexPath, before: origIdx, after: nextIdx }],
    keychainBefore: null,
    keychainAfter: 'kc-after',
    unifiedKeychainBefore: null,
    unifiedKeychainAfter: 'ukc-after',
  };
  const makeRec = (overrides = {}) => ({
    version: 1,
    phase: 'committed',
    databasePath: dbPath,
    hadDatabase: false,
    rowsBefore: {},
    rowsAfter: {},
    files: [{ path: accountsIndexPath, before: nextIdx, after: origIdx }],
    keychainBefore: 'kc-after',
    keychainAfter: null,
    unifiedKeychainBefore: 'ukc-after',
    unifiedKeychainAfter: null,
    originalJournal: baseJournal,
    ...overrides,
  });
  const reconcileCtx = {
    stateDir,
    geminiDir,
    keychain: kc,
    getProfile: () => profileDir,
    getTarget: () => ({ appPath: '/app', profile: profileDir }),
    getJournalPath: () => journalPath,
    getRollbackPath: () => rollbackPath,
    database: () => createMemoryDbTx({}),
    getAccount: async () => null,
    invalidateRuntimeCaches() {},
  };

  // 非法 unifiedFlagSnapshots / cliSnapshots
  await writeFile(
    rollbackPath,
    JSON.stringify(makeRec({ unifiedFlagSnapshots: [{ path: join(root, 'evil'), existedBefore: false, existsAfter: true }] })),
    'utf8',
  );
  await assert.rejects(
    () => reconcileRollbackTransaction(reconcileCtx),
    (err) => err?.message === bt('switch.err.rollback_identity'),
  );
  await writeFile(
    rollbackPath,
    JSON.stringify(makeRec({ cliSnapshots: [{ path: join(root, 'evil-cli'), existedBefore: true, before: 'x' }] })),
    'utf8',
  );
  await assert.rejects(
    () => reconcileRollbackTransaction(reconcileCtx),
    (err) => err?.message === bt('switch.err.rollback_identity'),
  );

  // 非法 cliSyncedPaths 类型
  await writeFile(rollbackPath, JSON.stringify(makeRec()), 'utf8');
  await writeFile(journalPath, JSON.stringify({ ...baseJournal, cliSyncedPaths: [123] }), 'utf8');
  await assert.rejects(
    () => reconcileRollbackTransaction(reconcileCtx),
    (err) => err?.message === bt('switch.err.journal_modified'),
  );

  // db 存在性与 hadDatabase 不一致
  await writeFile(journalPath, JSON.stringify(baseJournal), 'utf8');
  await writeFile(dbPath, 'unexpected-db', 'utf8');
  await assert.rejects(
    () => reconcileRollbackTransaction(reconcileCtx),
    (err) => err?.message === bt('switch.err.db_changed_rollback_kept'),
  );
  await rm(dbPath, { force: true });

  // unifiedKeychain 被外部篡改
  await assert.rejects(
    () => reconcileRollbackTransaction(reconcileCtx),
    (err) => err?.message === bt('switch.err.keychain_external'),
  );

  // hadDatabase=false + keychainAfter=null 删除 legacy & unified keychain 并提交回滚
  kc.store.set(`${ANTIGRAVITY_KEYCHAIN_SERVICE}/${ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED}`, 'ukc-after');
  assert.equal(await reconcileRollbackTransaction(reconcileCtx), 'rolled-back');
  assert.equal(kc.store.has(`${ANTIGRAVITY_KEYCHAIN_SERVICE}/${ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY}`), false);
  assert.equal(kc.store.has(`${ANTIGRAVITY_KEYCHAIN_SERVICE}/${ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED}`), false);

  // 5) archivePreviousJournal: 含非时间戳前缀的旧备份文件按 mtime 清理
  const backupsDir = join(stateDir, 'account-switch-backups');
  await mkdir(backupsDir, { recursive: true });
  await writeFile(join(backupsDir, 'legacy-manual-backup.json'), '{}', 'utf8');
  for (let i = 0; i < 4; i += 1) {
    await archivePreviousJournal(stateDir, {
      ...baseJournal,
      cliSnapshots: [{ path: legacyTokenPath, existedBefore: true, before: 'sec' }],
    });
  }
  const keptBackups = (await readdir(backupsDir)).filter((f) => f.endsWith('.json'));
  assert.equal(keptBackups.length, 3);

  // 6) restoreManagedFilesAndKeychain: unified 外部篡改拒绝、keychainBefore=null 删除 legacy、多阶段报错收集首个错误
  await writeFile(accountsIndexPath, nextIdx, 'utf8');
  kc.store.set(`${ANTIGRAVITY_KEYCHAIN_SERVICE}/${ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY}`, 'kc-after');
  kc.store.set(`${ANTIGRAVITY_KEYCHAIN_SERVICE}/${ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED}`, 'ukc-tampered');
  await assert.rejects(
    () =>
      restoreManagedFilesAndKeychain(
        kc,
        [{ path: accountsIndexPath, before: origIdx, after: nextIdx }],
        null,
        'kc-after',
        undefined,
        { unifiedKeychainBefore: null, unifiedKeychainAfter: 'ukc-after' },
      ),
    (err) => err?.message === bt('switch.err.keychain_updated'),
  );

  // deletePassword / writePassword 报错时收集 firstError 并继续执行后续补偿
  const failingKc = {
    payloadEncoding: 'go-keyring-base64',
    async readPassword(_s, account) {
      return account === ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY ? 'kc-after' : 'ukc-after';
    },
    async deletePassword() {
      throw new Error('delete-kc-failed');
    },
    async writePassword() {
      throw new Error('write-kc-failed');
    },
  };
  const badFlagDir = join(root, 'bad-flag-dir');
  await mkdir(badFlagDir, { recursive: true });
  await assert.rejects(
    () =>
      restoreManagedFilesAndKeychain(
        failingKc,
        [{ path: accountsIndexPath, before: origIdx, after: nextIdx }],
        null,
        'kc-after',
        undefined,
        {
          unifiedKeychainBefore: 'ukc-before',
          unifiedKeychainAfter: 'ukc-after',
          unifiedFlagSnapshots: [{ path: badFlagDir, existedBefore: true, existsAfter: false }],
        },
      ),
    /delete-kc-failed/,
  );
  // 即使 keychain 报错，文件补偿仍然成功落盘
  assert.equal(await readFile(accountsIndexPath, 'utf8'), origIdx);

  // 7) restoreManagedFilesAndKeychain 带 pathGuardCtx 严检托管文件与 unifiedFlagSnapshots 路径边界
  const guardCtx = { stateDir, geminiDir };
  await assert.rejects(
    () =>
      restoreManagedFilesAndKeychain(
        kc,
        [{ path: join(root, 'outside.json'), before: '{}', after: '{}' }],
        null,
        null,
        undefined,
        undefined,
        guardCtx,
      ),
    (err) => err?.message === bt('switch.err.rollback_identity'),
  );
  await assert.rejects(
    () =>
      restoreManagedFilesAndKeychain(
        kc,
        [{ path: accountsIndexPath, before: origIdx, after: nextIdx }],
        null,
        null,
        undefined,
        {
          unifiedKeychainBefore: null,
          unifiedKeychainAfter: null,
          unifiedFlagSnapshots: [{ path: join(root, 'outside-flag'), existedBefore: false, existsAfter: true }],
        },
        guardCtx,
      ),
    (err) => err?.message === bt('switch.err.rollback_identity'),
  );
  // 合法路径 + 合法 unifiedFlagSnapshots 通过 pathGuardCtx 校验并正常恢复
  const [legalFlagPath] = getAllowedUnifiedFlagPaths(guardCtx);
  await mkdir(geminiDir, { recursive: true });
  await writeFile(legalFlagPath, '1', 'utf8');
  await writeFile(accountsIndexPath, nextIdx, 'utf8');
  kc.store.set(`${ANTIGRAVITY_KEYCHAIN_SERVICE}/${ANTIGRAVITY_KEYCHAIN_ACCOUNT_LEGACY}`, 'kc-after');
  kc.store.set(`${ANTIGRAVITY_KEYCHAIN_SERVICE}/${ANTIGRAVITY_KEYCHAIN_ACCOUNT_UNIFIED}`, 'ukc-after');
  await restoreManagedFilesAndKeychain(
    kc,
    [{ path: accountsIndexPath, before: origIdx, after: nextIdx }],
    'kc-before',
    'kc-after',
    undefined,
    {
      unifiedKeychainBefore: 'ukc-before',
      unifiedKeychainAfter: 'ukc-after',
      unifiedFlagSnapshots: [{ path: legalFlagPath, existedBefore: false, existsAfter: true }],
    },
    guardCtx,
  );
  assert.equal(await readFile(accountsIndexPath, 'utf8'), origIdx);
  assert.equal(await exists(legalFlagPath), false);
});

{
  const MockKeychainAdapter = PreMockKeychainAdapter;
const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 };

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
}
