import test from 'node:test';import assert from 'node:assert/strict';import{mkdir,mkdtemp,writeFile,readFile,rename,rm}from'node:fs/promises';import{tmpdir}from'node:os';import{join}from'node:path';import{execFile}from'node:child_process';import{promisify}from'node:util';
import{readMaintenanceManifest,reconcileMoves,executeMoves}from'../dist/maintenance-journal.js';import{atomicJson}from'../dist/files.js';
import { createSandbox } from './helpers/sandbox.mjs';
const run=promisify(execFile);
test('F04: every clear/restore crash boundary retains an executable reverse plan, including the final commit write',async t=>{
 for(const purpose of ['clear','restore'])for(let crash=1;crash<=5;crash++){
  const dir=await mkdtemp(join(tmpdir(),'gb-journal-crash-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const moves=Array.from({length:4},(_,i)=>({from:join(dir,'source-'+i),to:join(dir,'destination-'+i)}));for(const [i,m]of moves.entries())await writeFile(m.from,'payload-'+i);
  const journal=join(dir,'manifest.json');
  const script=`import{executeMoves}from ${JSON.stringify(new URL('../dist/maintenance-journal.js',import.meta.url).href)};import{atomicJson}from ${JSON.stringify(new URL('../dist/files.js',import.meta.url).href)};const moves=JSON.parse(process.argv[1]),path=process.argv[2],stage=Number(process.argv[3]);let calls=0;await executeMoves(path,{},moves,async()=>{if(++calls===moves.length+stage&&stage<=4)process.exit(72)},${purpose==='restore'?'{restoredAt:"test"}':'{}'},async(file,value)=>{if(value.transaction.phase==='committed'&&stage===5)process.exit(72);await atomicJson(file,value)});`;
  await assert.rejects(run(process.execPath,['--input-type=module','-e',script,JSON.stringify(moves),journal,String(crash)]),e=>e.code===72);
  await reconcileMoves(journal,await readMaintenanceManifest(journal),async()=>{});
  for(const [i,m]of moves.entries())assert.equal(await readFile(m.from,'utf8'),'payload-'+i);
 }
});
test('F04: final journal write failure rolls back bytes; an external replacement is retained for manual recovery',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'gb-journal-io-'));t.after(()=>rm(dir,{recursive:true,force:true}));const from=join(dir,'from'),to=join(dir,'to'),file=join(dir,'manifest.json');await writeFile(from,'original');
 await assert.rejects(executeMoves(file,{},[{from,to}],async()=>{}, {},async(path,value)=>{if(value.transaction.phase==='committed')throw Error('synthetic full disk');await atomicJson(path,value)}),/synthetic full disk/);
 assert.equal(await readFile(from,'utf8'),'original');
 let calls=0;await assert.rejects(executeMoves(file,{},[{from,to}],async()=>{if(++calls===2)await writeFile(to,'external') }),/路径/);assert.equal(await readFile(to,'utf8'),'external');assert.equal(await readFile(from,'utf8'),'original');
});

test('B-05: 维护日志默认移动策略统一启用 allowCrossDevice 并支持跨盘搬迁提交与恢复', async (t) => {
  const { atomicRenameWithRetry } = await import('../dist/platform/fs.js');
  const { renameSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const journalSrc = await readFile(fileURLToPath(new URL('../src/maintenance-journal.ts', import.meta.url)), 'utf8');
  assert.match(
    journalSrc,
    /async function defaultMovePath\([\s\S]*?atomicRenameWithRetry\(from,\s*to,\s*\{\s*allowCrossDevice:\s*true\s*\}\)/,
    'defaultMovePath 必须全平台统一委托 atomicRenameWithRetry(..., { allowCrossDevice: true })'
  );
  const dir = await mkdtemp(join(tmpdir(), 'gb-journal-exdev-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const from = join(dir, 'from.bin');
  const to = join(dir, 'to.bin');
  const manifest = join(dir, 'manifest.json');
  await writeFile(from, 'move-across-fs');
  await executeMoves(manifest, {}, [{ from, to }], async () => {}, {}, undefined, async (src, dst) => {
    await atomicRenameWithRetry(src, dst, {
      allowCrossDevice: true,
      baseDelayMs: 5,
      renameFn: (a, b) => {
        if (a === from && b === to) {
          const err = new Error('cross device');
          err.code = 'EXDEV';
          throw err;
        }
        renameSync(a, b);
      },
    });
  });
  assert.equal(await readFile(to, 'utf8'), 'move-across-fs');
});

test('H-04/H-16: 恢复事务在首次位移前中断时，同内容文件与超预算大目录均能可靠收敛为 rolled-back', async (t) => {
  const { mkdir } = await import('node:fs/promises');
  // 场景 A: 原路径与快照内容完全相同的小文件（原逻辑误判 toLooksLikeOurCopy 导致卡死 recovery-required）
  const dirSame = await mkdtemp(join(tmpdir(), 'gb-journal-h04-same-'));
  t.after(() => rm(dirSame, { recursive: true, force: true }));
  const origA = join(dirSame, 'orig.bin');
  const displacedA = join(dirSame, 'displaced', 'orig.bin');
  const snapA = join(dirSame, 'snap', 'orig.bin');
  await mkdir(join(dirSame, 'snap'), { recursive: true });
  await writeFile(origA, 'identical-payload');
  await writeFile(snapA, 'identical-payload');
  const manifestA = join(dirSame, 'manifest.json');
  let guardCallsA = 0;
  await assert.rejects(
    executeMoves(
      manifestA,
      {},
      [
        { from: origA, to: displacedA },
        { from: snapA, to: origA },
      ],
      async () => {
        // 模拟规划落盘后、第一个实际移动执行前即中断
        if (++guardCallsA === 3) throw new Error('abort-before-first-move');
      },
      { restoredAt: new Date().toISOString() },
    ),
    /abort-before-first-move/,
  );
  const parsedA = await readMaintenanceManifest(manifestA);
  assert.equal(parsedA.transaction.phase, 'rolled-back');
  assert.equal(await readFile(origA, 'utf8'), 'identical-payload');
  assert.equal(await readFile(snapA, 'utf8'), 'identical-payload');

  // 场景 B: 超过 4MB 完整摘要预算的大目录（原逻辑因 digestPrecision=partial 直接落入 recovery-required）
  const dirLarge = await mkdtemp(join(tmpdir(), 'gb-journal-h04-large-'));
  t.after(() => rm(dirLarge, { recursive: true, force: true }));
  const origDir = join(dirLarge, 'Cache');
  const displacedDir = join(dirLarge, 'displaced', 'Cache');
  const snapDir = join(dirLarge, 'snap', 'Cache');
  await mkdir(origDir, { recursive: true });
  await mkdir(snapDir, { recursive: true });
  await writeFile(join(origDir, 'big.bin'), Buffer.alloc(5 * 1024 * 1024, 1));
  await writeFile(join(snapDir, 'big.bin'), Buffer.alloc(5 * 1024 * 1024, 2));
  const manifestB = join(dirLarge, 'manifest.json');
  let guardCallsB = 0;
  await assert.rejects(
    executeMoves(
      manifestB,
      {},
      [
        { from: origDir, to: displacedDir },
        { from: snapDir, to: origDir },
      ],
      async () => {
        if (++guardCallsB === 3) throw new Error('abort-large-dir-before-first-move');
      },
      { restoredAt: new Date().toISOString() },
    ),
    /abort-large-dir-before-first-move/,
  );
  const parsedB = await readMaintenanceManifest(manifestB);
  assert.equal(parsedB.transaction.phase, 'rolled-back');
  assert.equal((await readFile(join(origDir, 'big.bin')))[0], 1);
  assert.equal((await readFile(join(snapDir, 'big.bin')))[0], 2);
});

test('7-02: 跨盘移动复制成功但源目录部分删除失败时，维护日志必须保持 recovery-required 不得误标 rolled-back', async (t) => {
  const { dir } = await createSandbox(t, 'gb-702-');
  const srcDir = join(dir, 'src-cache');
  const destDir = join(dir, 'vault', 'Cache');
  const manifestPath = join(dir, 'vault', '恢复清单.json');
  await mkdir(srcDir, { recursive: true });
  await mkdir(join(dir, 'vault'), { recursive: true });
  await writeFile(join(srcDir, 'a.bin'), 'file-a-content');
  await writeFile(join(srcDir, 'b.bin'), 'file-b-content');

  const manifest = { version: 1, items: ['Cache'] };
  const moves = [{ from: srcDir, to: destDir }];

  const partialCrossDeviceMove = async (from, to) => {
    await mkdir(to, { recursive: true });
    await writeFile(join(to, 'a.bin'), 'file-a-content');
    await writeFile(join(to, 'b.bin'), 'file-b-content');
    await rm(join(from, 'a.bin'));
    const err = new Error('simulated EIO during source cleanup');
    err.code = 'EIO';
    throw err;
  };

  await assert.rejects(
    () => executeMoves(manifestPath, manifest, moves, async () => {}, {}, undefined, partialCrossDeviceMove),
    /恢复|recovery|incomplete/i,
  );

  const saved = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal(saved.transaction?.phase, 'recovery-required', '源目录已残缺且目的副本存在时不得误标 rolled-back');
  assert.equal(await readFile(join(destDir, 'a.bin'), 'utf8'), 'file-a-content', '目的完整副本必须保留');
});

test('P0-07: maintenance recovery rejects 6MiB substitute file altered outside 64KiB sample windows', async (t) => {
  const { dir } = await createSandbox(t, 'gb-p007-');
  const srcFile = join(dir, 'big.bin');
  const dstFile = join(dir, 'backup.bin');
  const manifestPath = join(dir, 'manifest.json');
  const buf = Buffer.alloc(6 * 1024 * 1024, 0x33);
  await writeFile(srcFile, buf);

  const manifest = {};
  await executeMoves(manifestPath, manifest, [{ from: srcFile, to: dstFile }], async () => {});

  const altered = Buffer.from(buf);
  altered[1_000_000] = 0x99;
  const altTmp = join(dir, 'backup-alt.bin');
  // 先写入独立临时文件确保拿到不同 inode，避免 Linux ext4 复用已删 inode 误判同文件
  await writeFile(altTmp, altered);
  await rm(dstFile, { force: true });
  await rename(altTmp, dstFile);
  manifest.transaction.phase = 'prepared';
  delete manifest.transaction.moves[0].destIdentity;

  await assert.rejects(() => reconcileMoves(manifestPath, manifest, async () => {}));
  assert.equal(manifest.transaction.phase, 'recovery-required');
});
