import test from "node:test";
import { describe as describeContractGroup } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, realpath } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { CacheMaintenance } from "../dist/maintenance.js";
import { copyFile as remMaintCopyFile, lstat as remMaintLstat, rename as remMaintRename, utimes as remMaintUtimes } from 'node:fs/promises';
import { DatabaseSync as RemMaintDatabaseSync } from 'node:sqlite';
import { executeMoves, readMaintenanceManifest, reconcileMoves } from '../dist/maintenance-journal.js';
import { ProtobufWriter as RemMaintW } from '../dist/protobuf.js';
import { UsageStatsManager as RemMaintUsageStatsManager } from '../dist/usage.js';

// Fixture state and hooks are scoped to this group; child cases run serially.
describeContractGroup("缓存与恢复 · evolution", { concurrency: false }, async () => {
test('缓存清理只操作三个白名单目录，应用运行时拒绝，登录和会话原样保留',async()=>{
 const temp=await realpath(await mkdtemp(join(tmpdir(),'gravity-maint-')));const profile=join(temp,'profile'),trash=join(temp,'trash');await mkdir(profile);await mkdir(trash);
 try{
  for(const n of ['Cache','Code Cache','GPUCache','Local Storage','User']){await mkdir(join(profile,n));await writeFile(join(profile,n,'data'),'preserve-'+n);}
  await writeFile(join(profile,'Cookies'),'session');let running=true;const m=new CacheMaintenance(profile,trash,async()=>running);
  const first=await m.scan();await assert.rejects(m.clear(first.token),/退出/);running=false;
  const second=await m.scan();await writeFile(join(profile,'Cache','extra'),'changed');await assert.rejects(m.clear(second.token),/变化/);
  const third=await m.scan();const result=await m.clear(third.token);assert.equal(result.moved,3);assert.equal(await readFile(join(profile,'Cookies'),'utf8'),'session');assert.equal(await readFile(join(profile,'Local Storage/data'),'utf8'),'preserve-Local Storage');assert.equal(await readFile(join(profile,'User/data'),'utf8'),'preserve-User');assert.match(await readFile(join(result.restorePath,'恢复清单.json'),'utf8'),/GPUCache/);
 }finally{await rm(temp,{ recursive: true, force: true, maxRetries: 10, retryDelay: 50 });}
});
test('缓存目录符号链接不会被跟随或清理',async()=>{
 const temp=await realpath(await mkdtemp(join(tmpdir(),'gravity-maint-link-')));try{
  const profile=join(temp,'profile'),outside=join(temp,'outside');await mkdir(profile);await mkdir(outside);await writeFile(join(outside,'important'),'keep');await symlink(outside,join(profile,'Cache'),process.platform==='win32'?'junction':undefined);
  const m=new CacheMaintenance(profile,join(temp,'trash'),async()=>false);const scan=await m.scan();assert.equal(scan.entries[0].clearable,false);await assert.rejects(m.clear(scan.token));assert.equal(await readFile(join(outside,'important'),'utf8'),'keep');
 }finally{await rm(temp,{ recursive: true, force: true, maxRetries: 10, retryDelay: 50 });}
});

test('清理中重开应用保留恢复计划，退出后才撤回移动', async () => {
 const temp=await realpath(await mkdtemp(join(tmpdir(),'gravity-maint-race-')));
 const profile=join(temp,'profile'),trash=join(temp,'trash');await mkdir(profile);await mkdir(trash);
 try {
  for(const name of ['Cache','Code Cache','GPUCache']) {await mkdir(join(profile,name));await writeFile(join(profile,name,'data'),name);}
  const m=new CacheMaintenance(profile,trash,async()=>!existsSync(join(profile,'Cache')));
  const scan=await m.scan();await assert.rejects(m.clear(scan.token),/恢复待处理/);
  const stopped=new CacheMaintenance(profile,trash,async()=>false);await stopped.history();
  for(const name of ['Cache','Code Cache','GPUCache']) assert.equal(await readFile(join(profile,name,'data'),'utf8'),name);
 } finally {await rm(temp,{ recursive: true, force: true, maxRetries: 10, retryDelay: 50 });}
});

test('缓存支持分项勾选清理、状态型缓存按需选择、受保护数据只读统计及废纸篓快照一键原位恢复',async()=>{
 const temp=await realpath(await mkdtemp(join(tmpdir(),'gravity-maint-selective-')));const profile=join(temp,'profile'),trash=join(temp,'trash'),stateDir=join(temp,'state');await mkdir(profile);await mkdir(trash);await mkdir(stateDir);
 try{
  for(const n of ['Cache','Code Cache','GPUCache','User']){await mkdir(join(profile,n));await writeFile(join(profile,n,'file.bin'),'content-'+n);}
  await writeFile(join(stateDir,'config.json'),'{"schema":2}');
  const m=new CacheMaintenance(profile,trash,async()=>false,{stateDir});
  const scan=await m.scan();
  assert.equal(scan.entries.length,3);
  assert.ok(scan.entries.every(e=>e.category==='safe'&&e.defaultSelected===true));
  assert.ok(scan.protectedBytes>0);
  assert.ok(scan.protectedEntries.some(e=>e.id==='workspace'&&e.bytes>0));
  const cleared=await m.clear(scan.token,['Cache','GPUCache']);
  assert.equal(cleared.moved,2);
  assert.equal(await readFile(join(profile,'Code Cache/file.bin'),'utf8'),'content-Code Cache');
  const history=await m.history();
  assert.equal(history.length,1);
  assert.equal(history[0].restorable,true);
  const restored=await m.restore(history[0].id);
  assert.equal(restored.restored,2);
  assert.equal(await readFile(join(profile,'Cache/file.bin'),'utf8'),'content-Cache');
  assert.equal(await readFile(join(profile,'GPUCache/file.bin'),'utf8'),'content-GPUCache');
 }finally{await rm(temp,{ recursive: true, force: true, maxRetries: 10, retryDelay: 50 });}
});

test('Phase 1 安全性: 状态型存储（Cookies / Local Storage）严格受保护拒绝清理，无状态缓存伴随 WAL/journal 整体移动绝无硬删除', async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'gravity-maint-safe-')));
  const profile = join(temp, 'profile'), trash = join(temp, 'trash');
  await mkdir(profile); await mkdir(trash);
  try {
    await writeFile(join(profile, 'Cookies'), 'main-cookie');
    await writeFile(join(profile, 'Cookies-wal'), 'wal-log');
    await writeFile(join(profile, 'CachedData'), 'main-cache-db');
    await writeFile(join(profile, 'CachedData-wal'), 'cache-wal-log');
    await writeFile(join(profile, 'CachedData-shm'), 'cache-shm-log');
    const m = new CacheMaintenance(profile, trash, async () => false);
    const scan = await m.scan();
    assert.ok(!scan.entries.some(e => e.name === 'Cookies'));
    assert.ok(scan.protectedBytes >= 11);
    await assert.rejects(m.clear(scan.token, ['Cookies']), /所选缓存项无效/);
    const scan2 = await m.scan();
    const result = await m.clear(scan2.token, ['CachedData']);
    assert.equal(result.moved, 1);
    assert.equal(await readFile(join(profile, 'Cookies'), 'utf8'), 'main-cookie');
    assert.equal(await readFile(join(result.restorePath, 'CachedData'), 'utf8'), 'main-cache-db');
    assert.equal(await readFile(join(result.restorePath, 'CachedData-wal'), 'utf8'), 'cache-wal-log');
    assert.equal(await readFile(join(result.restorePath, 'CachedData-shm'), 'utf8'), 'cache-shm-log');
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('Phase 1 安全性: restore 四阶段原子恢复引擎、冲突移位至 displaced 绝不硬删除、清单标记', async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'gravity-maint-atomic-restore-')));
  const profile = join(temp, 'profile'), trash = join(temp, 'trash');
  await mkdir(profile); await mkdir(trash);
  try {
    for (const n of ['Cache', 'GPUCache']) {
      await mkdir(join(profile, n));
      await writeFile(join(profile, n, 'old.bin'), 'old-' + n);
    }
    const m = new CacheMaintenance(profile, trash, async () => false);
    const scan = await m.scan();
    const cleared = await m.clear(scan.token, ['Cache', 'GPUCache']);
    assert.equal(cleared.moved, 2);

    // 模拟清理后原路径重新生成了新状态文件
    await mkdir(join(profile, 'Cache'));
    await writeFile(join(profile, 'Cache', 'new-generated.bin'), 'brand-new-state');

    // 执行四阶段原子恢复
    const history = await m.history();
    const restored = await m.restore(history[0].id);
    assert.equal(restored.restored, 2);
    assert.equal(restored.displacedCount, 1);

    // 原旧缓存成功还原
    assert.equal(await readFile(join(profile, 'Cache/old.bin'), 'utf8'), 'old-Cache');
    assert.equal(await readFile(join(profile, 'GPUCache/old.bin'), 'utf8'), 'old-GPUCache');

    // 冲突的新生成文件绝未被 rm 物理硬删除，而是安全保存在 displaced/ 目录中
    const displacedDir = join(cleared.restorePath, 'displaced');
    const displacedFiles = await (await import('node:fs/promises')).readdir(displacedDir);
    assert.ok(displacedFiles.some(f => f.startsWith('Cache.displaced-')));
    const displacedCachePath = join(displacedDir, displacedFiles.find(f => f.startsWith('Cache.displaced-')));
    assert.equal(await readFile(join(displacedCachePath, 'new-generated.bin'), 'utf8'), 'brand-new-state');

    // 恢复清单记录了 restoredAt 和 displacedCount
    const manifest = JSON.parse(await readFile(join(cleared.restorePath, '恢复清单.json'), 'utf8'));
    assert.ok(manifest.restoredAt);
    assert.equal(manifest.displacedCount, 1);
    assert.equal(manifest.displaced.length, 1);
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('Phase 1 安全性: clear 清理过程中断时，主缓存文件与 WAL/journal 事务文件完整双向回滚，绝无 WAL 孤儿遗留', async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'gravity-maint-cookies-rollback-')));
  const profile = join(temp, 'profile'), trash = join(temp, 'trash');
  await mkdir(profile); await mkdir(trash);
  try {
    await writeFile(join(profile, 'CachedData'), 'main-cache-content');
    await writeFile(join(profile, 'CachedData-wal'), 'wal-journal-content');
    await writeFile(join(profile, 'CachedData-shm'), 'shm-index-content');
    await mkdir(join(profile, 'GPUCache'));
    await writeFile(join(profile, 'GPUCache', 'data.bin'), 'gpu-data');

    for (const trigger of ['GPUCache', 'CachedData-wal']) {
      const maintenance = new CacheMaintenance(profile, trash, async () => !existsSync(join(profile, trigger)));
      const scan = await maintenance.scan();
      await assert.rejects(maintenance.clear(scan.token, ['GPUCache', 'CachedData']), /恢复待处理/);
      const stopped = new CacheMaintenance(profile, trash, async () => false);
      await stopped.history();
    }

    // 验证 CachedData 及其附属 WAL/SHM 文件均已原子移回 profile，绝无遗留在废纸篓中的 WAL 孤儿
    assert.equal(await readFile(join(profile, 'CachedData'), 'utf8'), 'main-cache-content');
    assert.equal(await readFile(join(profile, 'CachedData-wal'), 'utf8'), 'wal-journal-content');
    assert.equal(await readFile(join(profile, 'CachedData-shm'), 'utf8'), 'shm-index-content');

    // 废纸篓中的中断快照记录中无残留的孤儿 WAL
    const trashDirs = await (await import('node:fs/promises')).readdir(trash);
    assert.equal(trashDirs.length, 2);
    const trashFiles = await (await import('node:fs/promises')).readdir(join(trash, trashDirs[0]));
    assert.ok(!trashFiles.includes('CachedData-wal'));
    assert.ok(!trashFiles.includes('CachedData-shm'));
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('Phase 1 安全性: restore 预检阶段拦截目标路径符号链接及清单重复项', async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'gravity-maint-restore-precheck-')));
  const profile = join(temp, 'profile'), trash = join(temp, 'trash');
  await mkdir(profile); await mkdir(trash);
  try {
    await writeFile(join(profile, 'CachedData'), 'cache-original');
    await writeFile(join(profile, 'CachedData-wal'), 'wal-original');
    const m = new CacheMaintenance(profile, trash, async () => false);
    const scan = await m.scan();
    const cleared = await m.clear(scan.token, ['CachedData']);

    // 场景 A: 目标路径下 CachedData-wal 被植入了符号链接
    const outsideTarget = join(temp, 'outside');
    await writeFile(outsideTarget, 'malicious-file');
    let walSymlinkCreated = false;
    try {
      await (await import('node:fs/promises')).symlink(outsideTarget, join(profile, 'CachedData-wal'));
      walSymlinkCreated = true;
    } catch (err) {
      if (process.platform !== 'win32' || err?.code !== 'EPERM') throw err;
    }

    if (walSymlinkCreated) {
      await assert.rejects(m.restore(basename(cleared.restorePath)), /CachedData-wal 存在符号链接/);
      // 移除符号链接后，测试场景 B: 快照清单包含重复条目
      await (await import('node:fs/promises')).unlink(join(profile, 'CachedData-wal'));
    }
    const manifestPath = join(cleared.restorePath, '恢复清单.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    manifest.moved.push({ ...manifest.moved[0] });
    await writeFile(manifestPath, JSON.stringify(manifest));

    await assert.rejects(m.restore(basename(cleared.restorePath)), /包含重复的缓存项/);
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('Antigravity 2.36.0 新增无损缓存 GPUPersistentCache 支持安全扫描、移入废纸篓及原位恢复', async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'gravity-maint-gpu-persist-')));
  const profile = join(temp, 'profile'), trash = join(temp, 'trash');
  await mkdir(profile); await mkdir(trash);
  try {
    await mkdir(join(profile, 'GPUPersistentCache', 'GPUCache'), { recursive: true });
    await writeFile(join(profile, 'GPUPersistentCache', 'GPUCache', 'shader.bin'), 'gpu-persist-data');
    const m = new CacheMaintenance(profile, trash, async () => false);
    const scan = await m.scan();
    const item = scan.entries.find(e => e.name === 'GPUPersistentCache');
    assert.ok(item && item.clearable === true && item.category === 'safe' && item.defaultSelected === true && item.bytes > 0);
    const cleared = await m.clear(scan.token, ['GPUPersistentCache']);
    assert.equal(cleared.moved, 1);
    assert.equal(existsSync(join(profile, 'GPUPersistentCache')), false);
    const history = await m.history();
    const restored = await m.restore(history[0].id);
    assert.equal(restored.restored, 1);
    assert.equal(await readFile(join(profile, 'GPUPersistentCache', 'GPUCache', 'shader.bin'), 'utf8'), 'gpu-persist-data');
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
});

{
  const copyFile = remMaintCopyFile, lstat = remMaintLstat, rename = remMaintRename, utimes = remMaintUtimes;
  const DatabaseSync = RemMaintDatabaseSync, W = RemMaintW, UsageStatsManager = RemMaintUsageStatsManager;
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gb-remediation-'));
  const closables = [];
  t.after(async () => {
    await Promise.allSettled(closables.splice(0).map(item => (
      typeof item?.shutdown === 'function' ? item.shutdown(5000) : typeof item?.close === 'function' ? item.close(5000) : Promise.resolve()
    )));
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const track = (item) => { closables.push(item); return item; };
  const state = join(dir, 'state'), gemini = join(dir, 'gemini'), conv = join(gemini, 'antigravity', 'conversations');
  const profile = join(dir, 'profile'), trash = join(dir, 'trash');
  for (const path of [state, conv, profile, trash]) await mkdir(path, { recursive: true });
  return { dir, state, gemini, conv, profile, trash, track };
}
function blob(input, output, timestamp = Math.floor(Date.now() / 1000) - 3) {
  return W.encodeLengthDelimited(1, Buffer.concat([W.encodeString(19, 'gemini-2.5-flash'),
    W.encodeLengthDelimited(4, Buffer.concat([W.encodeVarintField(2, input), W.encodeVarintField(3, output)])),
    ...(timestamp ? [W.encodeLengthDelimited(9, W.encodeLengthDelimited(4, W.encodeVarintField(1, timestamp)))] : [])]));
}
function database(path, data) {
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB);CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,metadata BLOB,status INTEGER)');
  db.prepare('INSERT INTO gen_metadata VALUES(1,?)').run(data); db.close();
}

test('F04: failed manifest creation precedes every move; a prepared crash plan can reconcile without overwriting', async t => {
  const f = await fixture(t); await mkdir(join(f.profile, 'Cache')); await writeFile(join(f.profile, 'Cache', 'sample'), 'cache');
  const m = new CacheMaintenance(f.profile, f.trash, async () => false, { geminiDir: f.gemini });
  const scan = await m.scan();
  await rm(f.trash, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  await writeFile(f.trash, 'blocked-trash-file');
  await assert.rejects(m.clear(scan.token, ['Cache']));
  assert.equal(await readFile(join(f.profile, 'Cache', 'sample'), 'utf8'), 'cache');
  const source = join(f.dir, 'source'), target = join(f.dir, 'target'), journal = join(f.dir, 'journal.json');
  await writeFile(source, 'original');
  const stat = await (process.platform === 'win32' ? lstat(source, { bigint: true }) : lstat(source)); const identity = `${stat.dev}:${stat.ino}`;
  await writeFile(journal, JSON.stringify({ transaction: { phase: 'prepared', purpose: 'clear', moves: [{ from: source, to: target, identity }] } }));
  await rename(source, target);
  await reconcileMoves(journal, await readMaintenanceManifest(journal), async () => {});
  assert.equal(await readFile(source, 'utf8'), 'original');
  const original = join(f.dir, 'original'), displaced = join(f.dir, 'displaced'), snapshot = join(f.dir, 'snapshot');
  await writeFile(original, 'regenerated'); await writeFile(snapshot, 'old snapshot');
  await executeMoves(journal, {}, [{ from: original, to: displaced }, { from: snapshot, to: original }], async () => {}, { restoredAt: 'test' });
  assert.equal(await readFile(original, 'utf8'), 'old snapshot');
  assert.equal(await readFile(displaced, 'utf8'), 'regenerated');
});

test('F05/F08: missing summaries and missing parents never make a root DB safe; archived children protect siblings', async t => {
  const f = await fixture(t); const path = join(f.conv, '33333333-3333-4333-8333-333333333333.db'); database(path, blob(10, 1));
  const old = new Date(Date.now() - 10 * 86400000); await utimes(path, old, old);
  const db = new DatabaseSync(join(f.gemini, 'antigravity', 'conversation_summaries.db'));
  db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT,parent_conversation_id TEXT,status TEXT);CREATE TABLE conversations_fts(conversation_id TEXT,archived INTEGER);');
  const root = '44444444-4444-4444-8444-444444444444', archived = '55555555-5555-4555-8555-555555555555', sibling = '66666666-6666-4666-8666-666666666666';
  const insert = db.prepare('INSERT INTO conversation_summaries VALUES(?,?,?)');
  for (const [id, parent] of [[root, ''], [archived, root], [sibling, root]]) insert.run(id, parent, 'CASCADE_RUN_STATUS_IDLE');
  db.prepare('INSERT INTO conversations_fts VALUES(?,1)').run(archived); db.close();
  const m = new CacheMaintenance(f.profile, f.trash, async () => false, { geminiDir: f.gemini });
  const scan = await m.scan();
  assert.equal(scan.entries.some(e => e.name === 'OrphanAgentData'), false);
  assert.equal((await m.loadConversationIndex(join(f.gemini, 'antigravity'))).archivedTreeIds.has(sibling), true);
});

test('F04/F07: closed WAL database archives, clears and restores cleanly despite SHM read-mark updates', async t => {
  const f = await fixture(t);
  const agentDir = join(f.gemini, 'antigravity');
  const parent = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const child = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const index = new DatabaseSync(join(agentDir, 'conversation_summaries.db'));
  index.exec('CREATE TABLE conversation_summaries(conversation_id TEXT,parent_conversation_id TEXT,status TEXT);CREATE TABLE conversations_fts(conversation_id TEXT,archived INTEGER)');
  const ins = index.prepare('INSERT INTO conversation_summaries VALUES(?,?,?)');
  ins.run(parent, '', 'CASCADE_RUN_STATUS_IDLE');
  ins.run(child, parent, 'CASCADE_RUN_STATUS_IDLE');
  index.close();

  const livePath = join(f.dir, 'live-wal.db');
  const live = new DatabaseSync(livePath);
  live.exec('PRAGMA journal_mode=WAL;PRAGMA wal_autocheckpoint=0;CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB);CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,status INTEGER,metadata BLOB)');
  const ts = Math.floor(Date.now() / 1000) - 10 * 86400;
  live.prepare('INSERT INTO gen_metadata VALUES(1,?)').run(blob(100, 50, ts));
  const source = join(f.conv, `${child}.db`);
  for (const suffix of ['', '-wal', '-shm']) await copyFile(livePath + suffix, source + suffix);
  live.close();
  const old = new Date(Date.now() - 10 * 86400000);
  for (const suffix of ['', '-wal', '-shm']) await utimes(source + suffix, old, old);

  const usage = f.track(new UsageStatsManager({ stateDir: f.state, geminiDir: f.gemini }));
  const maintenance = new CacheMaintenance(f.profile, f.trash, async () => false, {
    geminiDir: f.gemini,
    stateDir: f.state,
    archiveDatabases: paths => usage.archiveDatabasesBeforeClear(paths),
    onMutated: () => usage.invalidateCache(),
  });
  const scan = await maintenance.scan({ retentionDays: 7 });
  const cleared = await maintenance.clear(scan.token, ['AgentSubagentDatabases']);
  assert.equal(cleared.moved, 1);
  assert.equal((await usage.getUsageSummary(true)).all_time.totals.total_tokens, 150);
  await maintenance.restore(basename(cleared.restorePath));
  assert.equal((await usage.getUsageSummary(true)).all_time.totals.total_tokens, 150);
});
}
