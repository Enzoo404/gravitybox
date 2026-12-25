import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  ALLOWED_DATA_DIRECTORY_NAMES,
  USAGE_DATA_DIRECTORY_NAMES,
  applicationChannel,
  savedApplicationChannel,
  allApplicationTargets,
  applicationTarget,
  detectInstalledChannels,
  matchingTargetForLanguageServerCommand,
  probeBundleCapabilities,
  resolveBundleLayout,
  targetForApp,
} from '../dist/application-target.js';
import { ProtobufWriter as W } from '../dist/protobuf.js';
import { defaultAntigravityProfileDir } from '../dist/platform/index.js';
import { UsageStatsManager } from '../dist/usage.js';
import { AccountsManager, MockKeychainAdapter, cloudProviderContextFromCommand, validCachedCloudProviderContext } from '../dist/accounts.js';
import { AccountSwitchService } from '../dist/account-switch.js';
import { sendBackendRpc, stopBackendChild, waitForBackendReady } from './test-ipc.mjs';

const temporary = async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-channel-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
};
const quota = fraction => ({ models: [], last_updated: 1700000000, is_forbidden: false, model_forwarding_rules: {}, subscription_tier: fraction });
const account = {
  id: 'fixture',
  email: 'fixture@example.invalid',
  token: { access_token: 'synthetic', refresh_token: 'synthetic-refresh', expiry_timestamp: 9999999999 },
  disabled: false,
  protected_models: [],
  validation_blocked: false,
  created_at: 1,
  last_used: 1,
};

test('仅正式版可作为运行目标，旧持久配置可迁移而显式 Insiders 请求失败', () => {
  assert.equal(applicationChannel(undefined), 'stable');
  assert.equal(savedApplicationChannel('insiders'), 'stable');
  assert.throws(() => applicationChannel('preview'));
  assert.throws(() => applicationChannel('insiders'), /仅支持/);
  assert.throws(() => applicationTarget('insiders'), /仅支持/);
  assert.throws(() => targetForApp('/Applications/Antigravity - Insiders.app'), /仅支持/);
  assert.throws(() => applicationTarget('stable', undefined, { profile: '/tmp/Antigravity - Insiders' }), /仅支持/);
  const stable = applicationTarget('stable', '/synthetic-home');
  assert.equal(stable.bundleId, 'com.google.antigravity');
  assert.equal(stable.profile, defaultAntigravityProfileDir('/synthetic-home', {}));
  assert.equal(allApplicationTargets().length, 1);
});

test('只发现正式版，不向仅安装的 Insiders 回落；保留正式版 WCV 架构兼容', async t => {
  const appsDir = await temporary(t);
  await mkdir(join(appsDir, 'Antigravity.app', 'Contents', 'Resources'), { recursive: true });
  const onlyStable = detectInstalledChannels('stable', appsDir);
  assert.equal(onlyStable.bothInstalled, false);
  assert.deepEqual(onlyStable.channels, ['stable']);
  assert.equal(onlyStable.effectiveChannel, 'stable');

  await mkdir(join(appsDir, 'Antigravity - Insiders.app', 'Contents', 'Resources'), { recursive: true });
  const both = detectInstalledChannels('stable', appsDir);
  assert.equal(both.bothInstalled, false);
  assert.deepEqual(both.channels, ['stable']);
  assert.equal(both.effectiveChannel, 'stable');

  await rm(join(appsDir, 'Antigravity.app'), { recursive: true, force: true });
  const onlyInsiders = detectInstalledChannels('stable', appsDir);
  assert.equal(onlyInsiders.bothInstalled, false);
  assert.deepEqual(onlyInsiders.channels, []);
  assert.equal(onlyInsiders.effectiveChannel, 'stable');

  // Stable 2.29 uses WCV as well; removing Insiders must not remove this support.
  const futureStableApp = join(appsDir, 'Antigravity.app');
  await mkdir(join(futureStableApp, 'Contents', 'Resources'), { recursive: true });
  const pkgJson = Buffer.from(JSON.stringify({ version: '2.29.0', productName: 'Antigravity' }), 'utf8');
  const headerObj = {
    files: {
      'package.json': { size: pkgJson.length, offset: '0' },
      dist: { files: { 'wcvBrowserRegistry.js': { size: 10, offset: String(pkgJson.length) } } },
    },
  };
  const headerBuf = Buffer.from(JSON.stringify(headerObj), 'utf8');
  const alignedHeaderSize = Math.ceil((headerBuf.length + 4) / 4) * 4;
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(alignedHeaderSize + 4, 4);
  prefix.writeUInt32LE(alignedHeaderSize, 8);
  prefix.writeUInt32LE(headerBuf.length, 12);
  const paddedHeader = Buffer.alloc(alignedHeaderSize - 4);
  headerBuf.copy(paddedHeader, 0);
  await writeFile(join(futureStableApp, 'Contents', 'Resources', 'app.asar'), Buffer.concat([prefix, paddedHeader, pkgJson]));

  const futureCaps = probeBundleCapabilities(futureStableApp, 'stable');
  assert.equal(futureCaps.architecture, 'wcv-hub');
  assert.equal(futureCaps.supportsAccountSwitch, true);
  assert.equal(futureCaps.dataDirectoryName, 'antigravity');
});

test('仅统计正式版与同源 agy CLI 会话库，排除 Insiders、备份、旧 IDE、非同源目录和符号链接', async t => {
  assert.deepEqual([...ALLOWED_DATA_DIRECTORY_NAMES], ['antigravity']);
  assert.deepEqual([...USAGE_DATA_DIRECTORY_NAMES], ['antigravity', 'antigravity-cli']);

  const root = await temporary(t);
  for (const name of ['antigravity', 'antigravity-cli', 'antigravity-insiders', 'antigravity-backup', 'antigravity-ide', 'antigravity-acp']) {
    await mkdir(join(root, name, 'conversations'), { recursive: true });
    await writeFile(join(root, name, 'conversations', 'same.db'), 'synthetic');
    await writeFile(join(root, name, 'token_usage_archive.db'), 'synthetic');
  }
  try {
    await symlink(join(root, 'antigravity-backup', 'conversations', 'same.db'), join(root, 'antigravity-insiders', 'conversations', 'linked.db'));
    await symlink(join(root, 'antigravity-backup', 'conversations', 'same.db'), join(root, 'antigravity-cli', 'conversations', 'linked.db'));
  } catch (err) {
    if (!(process.platform === 'win32' && err?.code === 'EPERM')) throw err;
  }

  // Default discovery includes Desktop (`antigravity`) and same-origin `agy` CLI (`antigravity-cli`),
  // while strictly excluding Insiders, backups, legacy IDE, other dirs, and symlinks.
  const unifiedManager = new UsageStatsManager({ geminiDir: root, stateDir: root });
  const unifiedPaths = await unifiedManager.discoverDatabaseFiles();
  assert.deepEqual(
    unifiedPaths.sort(),
    [
      join(root, 'antigravity', 'conversations', 'same.db'),
      join(root, 'antigravity', 'token_usage_archive.db'),
      join(root, 'antigravity-cli', 'conversations', 'same.db'),
      join(root, 'antigravity-cli', 'token_usage_archive.db'),
    ].sort(),
  );

  // Explicit single-directory filter works for both official Desktop and same-origin CLI directories
  for (const name of ['antigravity', 'antigravity-cli']) {
    const manager = new UsageStatsManager({ geminiDir: root, stateDir: root, dataDirectoryName: name });
    const paths = await manager.discoverDatabaseFiles();
    assert.deepEqual(paths.sort(), [join(root, name, 'conversations', 'same.db'), join(root, name, 'token_usage_archive.db')].sort());
  }
});

test('默认汇总桌面端与同源 agy CLI SQLite 用量（含 step 时间戳反查与归档键隔离）', async t => {
  const outerRoot = await mkdtemp(join(tmpdir(), 'gb-channel-'));
  const managers = [];
  // node:test 的 t.after 为 FIFO 顺序，必须先关闭全部 UsageStatsManager SQLite Worker 句柄，再清理临时目录（防止 Windows EBUSY）
  t.after(async () => {
    await Promise.allSettled(managers.map(m => m.shutdown(2000)));
    await rm(outerRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  // 故意把测试目录嵌套在名为 antigravity 的父目录下，验证归档键匹配最深目录段而非外层同名目录
  const geminiDir = join(outerRoot, 'antigravity', 'gemini');
  const stateDir = join(outerRoot, 'state');
  const desktopConvDir = join(geminiDir, 'antigravity', 'conversations');
  const cliConvDir = join(geminiDir, 'antigravity-cli', 'conversations');
  await mkdir(desktopConvDir, { recursive: true });
  await mkdir(cliConvDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });

  const nowSec = Math.floor(Date.now() / 1000) - 60;
  const makeUsageBuf = ({ input, output, cached = 0 }) => Buffer.concat([
    W.encodeField(1, 0, W.encodeVarint(0)),
    W.encodeField(2, 0, W.encodeVarint(input)),
    W.encodeField(3, 0, W.encodeVarint(output)),
    ...(cached > 0 ? [W.encodeField(5, 0, W.encodeVarint(cached))] : []),
  ]);
  const makeGenRow = ({ model, usageBuf, execution, timestampSec = 0, stepIndices = [] }) => {
    const wrappedFields = [
      W.encodeField(4, 2, usageBuf),
      W.encodeString(19, model),
    ];
    if (timestampSec > 0) {
      wrappedFields.push(W.encodeField(9, 2, W.encodeField(4, 2, W.encodeVarintField(1, timestampSec))));
    }
    return Buffer.concat([
      W.encodeField(1, 2, Buffer.concat(wrappedFields)),
      ...stepIndices.map(idx => W.encodeField(2, 0, W.encodeVarint(idx))),
      W.encodeString(4, execution),
    ]);
  };
  const makeStepMeta = ({ timestampSec, usageBuf, execution }) => Buffer.concat([
    W.encodeField(1, 2, W.encodeVarintField(1, timestampSec)),
    W.encodeField(9, 2, usageBuf),
    W.encodeString(12, execution),
  ]);

  const desktopDbPath = join(desktopConvDir, '11111111-1111-4111-8111-111111111111.db');
  const cliDbPath = join(cliConvDir, '22222222-2222-4222-8222-222222222222.db');

  {
    const db = new DatabaseSync(desktopDbPath);
    db.exec('CREATE TABLE trajectory_meta(trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER); CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);');
    db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, ?, ?)').run('traj-desktop', '11111111-1111-4111-8111-111111111111', 4, 1);
    const usageBuf = makeUsageBuf({ input: 1000, output: 200, cached: 300 });
    db.prepare('INSERT INTO gen_metadata(idx, data) VALUES (?, ?)').run(0, makeGenRow({ model: 'gemini-3.8-flash', usageBuf, execution: 'exec-desktop-0', timestampSec: nowSec - 10 }));
    db.close();
  }

  {
    // 模拟真实 agy CLI 库（trajectory_meta.source = 17，时间戳存于 step_type=15 的 steps.metadata）
    const db = new DatabaseSync(cliDbPath);
    db.exec('CREATE TABLE trajectory_meta(trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER); CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);');
    db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, ?, ?)').run('traj-cli', '22222222-2222-4222-8222-222222222222', 4, 17);
    const usageBuf = makeUsageBuf({ input: 2000, output: 500, cached: 1000 });
    db.prepare('INSERT INTO gen_metadata(idx, data) VALUES (?, ?)').run(0, makeGenRow({ model: 'gemini-3.8-flash', usageBuf, execution: 'exec-cli-0', stepIndices: [2] }));
    db.prepare('INSERT INTO steps(idx, step_type, metadata) VALUES (?, ?, ?)').run(2, 15, makeStepMeta({ timestampSec: nowSec, usageBuf, execution: 'exec-cli-0' }));
    db.close();
  }

  const manager = new UsageStatsManager({ geminiDir, stateDir });
  managers.push(manager);

  const combined = await manager.getUsageSummary(true);
  assert.equal(combined.databases_scanned, 2);
  assert.equal(combined.unknown_time_records ?? 0, 0);
  assert.equal(combined.today.totals.request_count, 2);
  assert.equal(combined.all_time.totals.request_count, 2);
  assert.equal(combined.all_time.totals.input_tokens, 3000);
  assert.equal(combined.all_time.totals.output_tokens, 700);
  assert.equal(combined.all_time.totals.cached_tokens, 1300);
  assert.equal(combined.all_time.totals.total_tokens, 5000);

  // 显式过滤单目录可分别隔离桌面端与 CLI
  const desktopOnly = new UsageStatsManager({ geminiDir, stateDir: join(outerRoot, 'state-desktop'), dataDirectoryName: 'antigravity' });
  managers.push(desktopOnly);
  const desktopSummary = await desktopOnly.getUsageSummary(true);
  assert.equal(desktopSummary.all_time.totals.request_count, 1);
  assert.equal(desktopSummary.all_time.totals.total_tokens, 1500);

  const cliOnly = new UsageStatsManager({ geminiDir, stateDir: join(outerRoot, 'state-cli'), dataDirectoryName: 'antigravity-cli' });
  managers.push(cliOnly);
  const cliSummary = await cliOnly.getUsageSummary(true);
  assert.equal(cliSummary.all_time.totals.request_count, 1);
  assert.equal(cliSummary.all_time.totals.total_tokens, 3500);

  // 归档 CLI 库后删除物理文件，归档键应准确落到 antigravity-cli/<file> 且历史用量不丢失
  const archiveRes = await manager.archiveDatabasesBeforeClear([cliDbPath]);
  assert.equal(archiveRes.archivedCount, 1);
  assert.equal(archiveRes.eventCount, 1);
  const archiveJson = JSON.parse(await readFile(join(stateDir, 'usage-archived-events.json'), 'utf8'));
  assert.ok(archiveJson.databases['antigravity-cli/22222222-2222-4222-8222-222222222222.db']);
  assert.equal(archiveJson.databases['antigravity/22222222-2222-4222-8222-222222222222.db'], undefined);

  await rm(cliDbPath, { force: true });
  const afterRemove = await manager.getUsageSummary(true);
  assert.equal(afterRemove.all_time.totals.request_count, 2);
  assert.equal(afterRemove.all_time.totals.total_tokens, 5000);
});

test('正式版 WCV 无 state.vscdb 时仍支持保存、切号和回滚', async t => {
  const state = await temporary(t);
  const profileDir = await temporary(t);
  const stable = new AccountsManager(state);
  const manager = new AccountsManager(state, { target: applicationTarget('stable') });

  await stable.saveAccount({ ...account, quota: quota('PRO') });
  const fromInsiders = await manager.getAccount(account.id);
  assert.equal(fromInsiders.quota.subscription_tier, 'PRO');

  // Switch account and rollback on stable WCV 2.29+ profile where state.vscdb does NOT exist
  const keychain = new MockKeychainAdapter();
  await keychain.writePassword('gemini', 'antigravity', 'go-keyring-base64:previous-session');
  const switchService = new AccountSwitchService(manager, {
    stateDir: state,
    profile: profileDir,
    channel: 'stable',
    keychain,
    isRunning: async () => false,
  });

  const switched = await switchService.switchAccount(account.id);
  assert.equal(switched.switchedTo, account.email);
  const writtenKeychain = await keychain.readPassword('gemini', 'antigravity');
  assert.match(writtenKeychain ?? '', /^go-keyring-base64:/);

  // Rollback restores previous Keychain credential and account records even without state.vscdb
  const rolledBack = await switchService.rollback();
  assert.match(rolledBack.message, /已恢复切换前的账号记录/);
  assert.equal(await keychain.readPassword('gemini', 'antigravity'), 'go-keyring-base64:previous-session');

  // Re-switch and verify saveCurrentAccount from Keychain in stable mode
  await switchService.switchAccount(account.id);
  const captured = await manager.saveCurrentAccount({
    keychain,
    homeDir: profileDir,
    appSupportDir: profileDir,
  });
  assert.equal(captured.email, account.email);
});

test('旧共享恢复记录原样保留，不能被正式版自动回滚', async t => {
  const state = await temporary(t);
  const manager = new AccountsManager(state);
  const legacyPath = join(state, 'account-switch-journal.json');
  const legacy = JSON.stringify({ version: 1, status: 'complete', at: new Date().toISOString(),
    before: { oauthToken: 'synthetic-old-channel' }, after: {}, files: [],
    keychainBefore: 'synthetic-previous', keychainAfter: 'synthetic-next' });
  await writeFile(legacyPath, legacy);
  const service = new AccountSwitchService(manager, { stateDir: state, profile: state,
    keychain: new MockKeychainAdapter(), isRunning: async () => false });
  assert.equal((await service.recoveryInfo()).available, false);
  await assert.rejects(service.rollback(), /ENOENT/);
  assert.equal(await readFile(legacyPath, 'utf8'), legacy);
  await manager.saveAccount(account);
  await service.switchAccount(account.id);
  assert.equal((await service.recoveryInfo()).available, true);
  assert.equal(await readFile(legacyPath, 'utf8'), legacy);
});

test('语言服务只匹配正式版并保留 WCV hub 身份，拒绝 Insiders 进程', () => {
  const target = applicationTarget('stable');
  const version = '2.29.0';
  const lsPath = resolveBundleLayout(target.appPath).languageServerPath;
  const lsPrefix = /\s/.test(lsPath) ? `"${lsPath}"` : lsPath;
  const command = lsPrefix + ' --cloud_code_endpoint https://daily-cloudcode-pa.googleapis.com --subclient_type hub --override_ide_version ' + version;
  assert.equal(matchingTargetForLanguageServerCommand(command)?.channel, 'stable');
  const context = cloudProviderContextFromCommand(command, version, target);
  assert.equal(cloudProviderContextFromCommand(command + ' --app_data_dir antigravity-insiders', version, target), null);
  assert.equal(cloudProviderContextFromCommand(command + ' --app_data_dir antigravity-cli', version, target), null);
  assert.equal(context.userAgent, 'antigravity/hub/' + version);
  assert.equal(validCachedCloudProviderContext(context, version, target), true);
  const unsupported = command.includes('Antigravity.app')
    ? command.replace('Antigravity.app', 'Antigravity - Insiders.app')
    : command.replace(/antigravity/i, 'Antigravity - Insiders');
  assert.equal(matchingTargetForLanguageServerCommand(unsupported), null);
  assert.equal(cloudProviderContextFromCommand(unsupported, version), null);
});

test('历史 Insiders 配额原样保留但不作为正式版配额展示', async t => {
  const state = await temporary(t);
  const manager = new AccountsManager(state);
  await manager.saveAccount({ ...account, insiders_quota: quota('ULTRA') });
  const loaded = await manager.getAccount(account.id);
  assert.equal(loaded.quota ?? null, null);
  assert.equal(loaded.insiders_quota.subscription_tier, 'ULTRA');
  assert.throws(() => new UsageStatsManager({ stateDir: state, dataDirectoryName: 'antigravity-insiders' }), /仅统计/);
  assert.throws(() => new UsageStatsManager({ stateDir: state, dataDirectoryName: 'antigravity-ide' }), /仅统计/);
  const usage = new UsageStatsManager({ stateDir: state });
  assert.throws(() => usage.setDataDirectoryName('antigravity-insiders'), /仅统计/);
  assert.throws(() => usage.setDataDirectoryName('antigravity-ide'), /仅统计/);
});

function request(stateDir, command) {
  return sendBackendRpc(stateDir, command, { timeoutMs: 4000 });
}

test('IPC 将旧 Insiders 配置备份后迁移到正式版，拒绝通道切换', { timeout: 15000 }, async t => {
  const state = await mkdtemp(join(tmpdir(), 'gb-channel-'));
  let child = null;
  t.after(async () => {
    if (child) await stopBackendChild(child);
    await rm(state, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await mkdir(join(state, 'profile'));
  await writeFile(join(state, 'config.json'), JSON.stringify({ applicationChannel: 'insiders', futureSetting: 'preserve' }));
  child = spawn(
    process.execPath,
    [
      'dist/main.js',
      '--state-dir',
      state,
      '--app',
      '/nonexistent',
      '--profile',
      join(state, 'profile'),
      '--home-dir',
      join(state, 'home'),
      '--app-support-dir',
      join(state, 'app-support'),
      '--gemini-dir',
      join(state, 'gemini'),
    ],
    { env: { ...process.env, GRAVITYBOX_PROBE_LS: 'false' }, stdio: 'ignore' },
  );
  await waitForBackendReady(state, { timeoutMs: 10000 });
  const ping = await request(state, { command: 'ping' });
  assert.equal(ping.ok, true);

  const preflight = await request(state, { command: 'account_switch_preflight', id: 'fixture' });
  assert.equal(preflight.ok, true);

  const status = await request(state, { command: 'status', includeAccounts: false });
  assert.equal(status.status.accountSwitchSupported, true);
  assert.equal(status.status.applicationLabel, 'Antigravity');

  assert.equal(status.status.applicationChannel, 'stable');
  assert.equal(status.status.bothApplicationsInstalled, false);
  const persisted = JSON.parse(await readFile(join(state, 'config.json'), 'utf8'));
  assert.equal(persisted.applicationChannel, 'stable');
  assert.equal(persisted.futureSetting, 'preserve');
  const backup = JSON.parse(await readFile(join(state, 'config-before-stable-only.json'), 'utf8'));
  assert.equal(backup.applicationChannel, 'insiders');
  const rejected = await request(state, { command: 'set_application_channel', channel: 'insiders' });
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /仅支持/);
  const beforePid = status.status.pid;
  const switched = await request(state, { command: 'set_application_channel', channel: 'stable' });
  assert.equal(switched.ok, true);
  assert.equal(switched.applicationLabel, 'Antigravity');
  assert.equal(switched.accountSwitchSupported, true);
  const statusAfter = await request(state, { command: 'status', includeAccounts: false });
  assert.equal(statusAfter.status.pid, beforePid);
  assert.equal(statusAfter.status.applicationLabel, 'Antigravity');
  assert.equal(statusAfter.status.accountSwitchSupported, true);

  await request(state, { command: 'stop' });
  if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
});
