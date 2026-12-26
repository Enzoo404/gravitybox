import test from "node:test";
import { describe as describeContractGroup } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm, utimes, access, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { acquireProcessLease, withProcessLease } from "../dist/process-lock.js";
import { atomicJson } from "../dist/files.js";

// Fixture state and hooks are scoped to this group; child cases run serially.
describeContractGroup("锁与原子写入 · optimization-20261022", { concurrency: false }, async () => {
const pause=ms=>new Promise(r=>setTimeout(r,ms));
const fixture=async fn=>{const dir=await mkdtemp(join(tmpdir(),'gb-opt-'));try{return await fn(dir);}finally{await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:50});}};

test('跨进程写锁串行化、拒绝活锁、同上下文可重入且完成后释放',()=>fixture(async dir=>{
 const path=join(dir,'lock'); const lease=await acquireProcessLease(path,0);
 await assert.rejects(acquireProcessLease(path,30),/已有|等待|锁|占用/);await lease.release();
 let order=[];
 await Promise.all([withProcessLease(path,async()=>{order.push('a');await withProcessLease(path,async()=>order.push('nested'));await pause(50);order.push('b');}),withProcessLease(path,async()=>order.push('c'))]);
 assert.equal(order.indexOf('nested'),order.indexOf('a')+1);assert.equal(order.indexOf('b'),order.indexOf('a')+2);assert.ok(order.indexOf('c')<order.indexOf('a')||order.indexOf('c')>order.indexOf('b'),'锁保证互斥，不承诺两个调用的抢占顺序');await assert.rejects(access(path));
 const script=`import{withProcessLease}from ${JSON.stringify(pathToFileURL(join(process.cwd(),'dist/process-lock.js')).href)};await withProcessLease(process.argv[1],async()=>{await new Promise(r=>setTimeout(r,180));});`;
 const child=spawn(process.execPath,['--input-type=module','-e',script,path],{stdio:'ignore'});
 for(let i=0;i<100;i++){try{await access(path);break;}catch{}await pause(10);}
 await assert.rejects(acquireProcessLease(path,20));await once(child,'exit');assert.equal(child.exitCode,0);const final=await acquireProcessLease(path,0);await final.release();
}));
});

// Fixture state and hooks are scoped to this group; child cases run serially.
describeContractGroup("锁与原子写入 · refactor", { concurrency: false }, async () => {

async function state() { return mkdtemp(join(tmpdir(), 'gb-test-')); }
test('原子写入在提交前取消时保留原文件', async () => {
  const directory = await state(); try { const path = join(directory, 'personal.json'); await atomicJson(path, { Save: '原译文' }); const abort = new AbortController(); abort.abort(); await assert.rejects(atomicJson(path, { Save: '新译文' }, abort.signal)); assert.deepEqual(JSON.parse(await readFile(path)), { Save: '原译文' }); } finally { await rm(directory, { recursive: true, force: true }); }
});
});

// Fixture state and hooks are scoped to this group; child cases run serially.
describeContractGroup("锁与原子写入 · repair-20261023", { concurrency: false }, async () => {
async function fixture(t){const d=await mkdtemp(join(tmpdir(),'gb-repair-'));t.after(async()=>{try{await rm(d,{recursive:true,force:true,maxRetries:10,retryDelay:50});}catch{}});return d;}
test('旧空锁及死进程回收锁保留原件后恢复，活锁不被夺取',async t=>{const d=await fixture(t),path=join(d,'writer.lock');await writeFile(path,'');const old=new Date(Date.now()-60000);await utimes(path,old,old);const lease=await acquireProcessLease(path,3000);assert.ok((await readdir(d)).some(n=>n.includes('.orphan-')));await assert.rejects(acquireProcessLease(path,50),/已有/);await lease.release();});
test('B-06: cleanupStaleOrphanLocks 仅回收超过阈值的同源陈旧孤儿锁且保留新鲜孤儿与无关文件', async (t) => {
  const { cleanupStaleOrphanLocks } = await import('../dist/process-lock.js');
  const d = await fixture(t);
  const lockPath = join(d, 'writer.lock');
  const freshOrphan = join(d, 'writer.lock.orphan-fresh');
  const staleOrphan = join(d, 'writer.lock.orphan-stale');
  const unrelatedOrphan = join(d, 'other.lock.orphan-stale');
  await Promise.all([
    writeFile(freshOrphan, 'fresh'),
    writeFile(staleOrphan, 'stale'),
    writeFile(unrelatedOrphan, 'other'),
  ]);
  const thirtySecAgo = new Date(Date.now() - 30_000);
  const fifteenMinAgo = new Date(Date.now() - 15 * 60_000);
  await utimes(freshOrphan, thirtySecAgo, thirtySecAgo);
  await utimes(staleOrphan, fifteenMinAgo, fifteenMinAgo);
  await utimes(unrelatedOrphan, fifteenMinAgo, fifteenMinAgo);

  const removed = await cleanupStaleOrphanLocks(lockPath, 10 * 60_000);
  assert.equal(removed, 1);
  const names = await readdir(d);
  assert.equal(names.includes('writer.lock.orphan-fresh'), true);
  assert.equal(names.includes('writer.lock.orphan-stale'), false);
  assert.equal(names.includes('other.lock.orphan-stale'), true);
});
test('P2-04: cleanupStaleOrphanLocks 同步回收超期 .rel-* 残留锁并保留新鲜锁与无关文件', async (t) => {
  const { cleanupStaleOrphanLocks } = await import('../dist/process-lock.js');
  const d = await fixture(t);
  const lockPath = join(d, 'writer.lock');
  const freshRel = join(d, 'writer.lock.rel-fresh');
  const staleRel = join(d, 'writer.lock.rel-stale');
  const unrelatedRel = join(d, 'other.lock.rel-stale');
  await Promise.all([
    writeFile(freshRel, 'fresh'),
    writeFile(staleRel, 'stale'),
    writeFile(unrelatedRel, 'other'),
  ]);
  const thirtySecAgo = new Date(Date.now() - 30_000);
  const fifteenMinAgo = new Date(Date.now() - 15 * 60_000);
  await utimes(freshRel, thirtySecAgo, thirtySecAgo);
  await utimes(staleRel, fifteenMinAgo, fifteenMinAgo);
  await utimes(unrelatedRel, fifteenMinAgo, fifteenMinAgo);

  const removed = await cleanupStaleOrphanLocks(lockPath, 10 * 60_000);
  assert.equal(removed, 1);
  const names = await readdir(d);
  assert.equal(names.includes('writer.lock.rel-fresh'), true);
  assert.equal(names.includes('writer.lock.rel-stale'), false);
  assert.equal(names.includes('other.lock.rel-stale'), true);
});
test('[1-02] 零等待 acquireProcessLease(path, 0) 首次即回收死进程锁/死 reclaim 锁/超期残损锁，同时立即拒绝活进程锁', async (t) => {
  const d = await fixture(t);
  const deadPid = 99999999;

  // 1) 死 PID 主锁：timeoutMs === 0 首次调用即成功回收并拿到租约
  const lockPath = join(d, 'backend.lock');
  await writeFile(lockPath, JSON.stringify({ pid: deadPid, nonce: 'dead-main-nonce' }));
  const lease1 = await acquireProcessLease(lockPath, 0, 'lock busy');
  const owner1 = JSON.parse(await readFile(lockPath, 'utf8'));
  assert.equal(owner1.pid, process.pid, '零等待应首次回收死锁并写入当前进程 PID');

  // 2) 活进程锁：timeoutMs === 0 立即报忙拒绝，绝不误夺
  await assert.rejects(() => acquireProcessLease(lockPath, 0, 'lock busy'), /lock busy/);
  await lease1.release();

  // 3) 死 PID 主锁 + 死 PID .reclaim 残留锁并存：timeoutMs === 0 首次调用同样成功回收并拿到租约
  await writeFile(lockPath, JSON.stringify({ pid: deadPid, nonce: 'dead-main-2' }));
  await writeFile(`${lockPath}.reclaim`, JSON.stringify({ pid: deadPid, nonce: 'dead-reclaim-2' }));
  const lease2 = await acquireProcessLease(lockPath, 0, 'lock busy');
  const owner2 = JSON.parse(await readFile(lockPath, 'utf8'));
  assert.equal(owner2.pid, process.pid, '零等待应一次性清理死 .reclaim 锁并回收死主锁');
  await lease2.release();

  // 4) 超期无 PID 残损空锁：timeoutMs === 0 首次调用即移走 .orphan-* 并拿到租约
  const emptyLockPath = join(d, 'orphan-zero.lock');
  await writeFile(emptyLockPath, '');
  const old = new Date(Date.now() - 60_000);
  await utimes(emptyLockPath, old, old);
  const lease3 = await acquireProcessLease(emptyLockPath, 0, 'lock busy');
  assert.ok((await readdir(d)).some(n => n.startsWith('orphan-zero.lock.orphan-')));
  await lease3.release();
});
});
