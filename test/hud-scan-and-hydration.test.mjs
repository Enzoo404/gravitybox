import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { mkdtemp as zHudMkdtemp, rm as zHudRm } from 'node:fs/promises';
import { tmpdir as zHudTmpdir } from 'node:os';
import { join as zHudJoin } from 'node:path';

function makeDeterministicBlob(size, seed = 0x31) {
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i += 1) {
    buf[i] = (seed + i * 31 + (i >> 4)) & 0xff;
  }
  return buf;
}

function flipByte(buf, offset) {
  const copy = Buffer.from(buf);
  copy[offset] = copy[offset] ^ 0x5a;
  return copy;
}

function createHudTestDb(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, '11111111-1111-4111-8111-111111111111.db');
  const db = new DatabaseSync(dbPath);
  t.after(() => {
    try {
      db.close();
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER NOT NULL,
      status INTEGER NOT NULL,
      metadata BLOB,
      data BLOB,
      render_info BLOB,
      step_payload BLOB
    );
    CREATE TABLE gen_metadata (
      idx INTEGER PRIMARY KEY,
      data BLOB,
      size INTEGER NOT NULL DEFAULT 0
    );
  `);
  return { db, dbPath };
}

test('model-hydration-cache: caches resolution, preserves effort semantics, and invalidates on mapping epoch & locale changes', async (t) => {
  const { clearModelHydrationCache, getModelHydrationCacheSize, resolveHydratedModelInfo } = await import(
    '../dist/usage/model-hydration-cache.js'
  );
  const { getActiveLocale, setActiveLocale } = await import('../dist/i18n.js');
  const { getModelMappingEpoch, resetAndRegisterRemoteModelMetadata } = await import('../dist/model-catalog.js');
  const { CANONICAL_UNKNOWN_MODEL } = await import('../dist/usage-types.js');

  const prevLocale = getActiveLocale();
  t.after(() => {
    setActiveLocale(prevLocale);
    resetAndRegisterRemoteModelMetadata({});
    clearModelHydrationCache();
  });

  clearModelHydrationCache();
  assert.equal(getModelHydrationCacheSize(), 0);

  // 1. Effort precedence & caching
  const inferred = resolveHydratedModelInfo('claude-opus-4-6-thinking-low');
  assert.equal(inferred.inferredEffort, 'low');
  assert.equal(inferred.effort, 'low');
  assert.equal(getModelHydrationCacheSize(), 1);

  const sameRefHit = resolveHydratedModelInfo('claude-opus-4-6-thinking-low');
  assert.equal(sameRefHit, inferred, '无显式 effort 命中缓存应直接复用对象');

  const explicitHigh = resolveHydratedModelInfo('claude-opus-4-6-thinking-low', 'HIGH');
  assert.equal(explicitHigh.resolved, inferred.resolved);
  assert.equal(explicitHigh.inferredEffort, 'low');
  assert.equal(explicitHigh.effort, 'high');

  const invalidFallback = resolveHydratedModelInfo('claude-opus-4-6-thinking-low', 'not-an-effort');
  assert.equal(invalidFallback.effort, 'low', '非法 effort 应回退至模型名推断的 effort');

  // 2. Mapping epoch invalidation
  const aliasKey = 'MODEL_PLACEHOLDER_M777_HYDRATION_TEST';
  const beforeEpoch = getModelMappingEpoch();
  const unresolved = resolveHydratedModelInfo(aliasKey);
  assert.equal(unresolved.resolved, aliasKey);

  resetAndRegisterRemoteModelMetadata({
    aliases: { [aliasKey]: 'gemini-4-neon' },
  });
  assert.ok(getModelMappingEpoch() > beforeEpoch, '注册新远程别名应递增 modelMappingEpoch');
  const resolvedAfterEpoch = resolveHydratedModelInfo(aliasKey);
  assert.equal(resolvedAfterEpoch.resolved, 'gemini-4-neon', 'epoch 变更后缓存必须自动失效并返回新映射');

  // 3. Locale invalidation & canonicalUnknown separation
  setActiveLocale('zh-Hans');
  const unknownZh = resolveHydratedModelInfo('');
  const canonicalZh = resolveHydratedModelInfo('', undefined, { canonicalUnknown: true });
  assert.equal(canonicalZh.resolved, CANONICAL_UNKNOWN_MODEL);
  assert.notEqual(unknownZh.resolved, 'Unknown Model');

  setActiveLocale('en');
  const unknownEn = resolveHydratedModelInfo('');
  const canonicalEn = resolveHydratedModelInfo('', undefined, { canonicalUnknown: true });
  assert.equal(unknownEn.resolved, 'Unknown Model', '切换 locale 后未知模型文案缓存必须自动失效');
  assert.notEqual(unknownEn.resolved, unknownZh.resolved);
  assert.equal(canonicalEn.resolved, CANONICAL_UNKNOWN_MODEL);

  // 4. Bounded size <= 2048
  clearModelHydrationCache();
  for (let i = 0; i < 2200; i += 1) {
    resolveHydratedModelInfo(`synthetic-test-model-${i}`);
  }
  assert.ok(
    getModelHydrationCacheSize() <= 2048,
    `缓存条目数不得超过上限 2048（实际 ${getModelHydrationCacheSize()}）`,
  );
});

test('hud-scan: lightweight prefix fingerprint matches across full -> incremental -> append without spurious rescan', async (t) => {
  const { executeHudScan } = await import('../dist/sqlite/hud-scan.js');
  const { db, dbPath } = createHudTestDb(t, 'gb-hud-prefix-hit-');

  const insertStep = db.prepare(
    'INSERT INTO steps (idx, step_type, status, metadata, data, render_info, step_payload) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const insertGen = db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)');

  // Cover all sampling length buckets: <=64B, 65..128B, 129..65536B (20KB), and >65536B (70KB)
  insertStep.run(0, 14, 3, makeDeterministicBlob(32, 1), null, null, null);
  insertStep.run(
    1,
    132,
    3,
    makeDeterministicBlob(100, 2),
    makeDeterministicBlob(20_000, 3),
    makeDeterministicBlob(12_000, 4),
    makeDeterministicBlob(8_192, 5),
  );
  insertStep.run(
    2,
    132,
    3,
    makeDeterministicBlob(24_000, 6),
    makeDeterministicBlob(70_000, 7),
    makeDeterministicBlob(70_000, 8),
    makeDeterministicBlob(70_000, 9),
  );
  insertStep.run(3, 15, 3, makeDeterministicBlob(70_000, 10), null, null, null);
  insertStep.run(4, 15, 3, makeDeterministicBlob(512, 11), null, null, null);

  const g0 = makeDeterministicBlob(96, 20);
  const g1 = makeDeterministicBlob(20_000, 21);
  const g2 = makeDeterministicBlob(70_000, 22);
  insertGen.run(0, g0, g0.length);
  insertGen.run(1, g1, g1.length);
  insertGen.run(2, g2, g2.length);

  // 1. Initial full scan
  const scan1 = executeHudScan({ dbPath, inlineBlobLimitBytes: 65_536 }).result;
  assert.equal(scan1.stepsMode, 'full');
  assert.equal(scan1.stepPrefixCutoffIdx, 3);
  assert.ok(scan1.stepPrefixDigest.length > 0);
  assert.equal(scan1.genMode, 'full');
  assert.equal(scan1.genPrefixCutoffIdx, 2);
  assert.ok(scan1.genPrefixDigest.length > 0);

  // 2. Immediate re-scan with no DB changes: full-mode prefix digest must match incremental lightweight query
  const scan2 = executeHudScan({
    dbPath,
    inlineBlobLimitBytes: 65_536,
    prevStepPrefixCutoffIdx: scan1.stepPrefixCutoffIdx,
    prevStepPrefixDigest: scan1.stepPrefixDigest,
    prevGenDigest: scan1.genDigest,
    prevGenPrefixCutoffIdx: scan1.genPrefixCutoffIdx,
    prevGenPrefixDigest: scan1.genPrefixDigest,
  }).result;
  assert.equal(scan2.stepsMode, 'append', 'full 首次产出的 stepPrefixDigest 必须与增量轻量指纹严格匹配');
  assert.equal(scan2.stepPrefixCutoffIdx, scan1.stepPrefixCutoffIdx);
  assert.equal(scan2.stepPrefixDigest, scan1.stepPrefixDigest);
  assert.deepEqual(
    scan2.appendedSteps.map((s) => s.idx),
    [3, 4],
  );
  assert.equal(scan2.genMode, 'unchanged', 'gen_metadata 无变更时增量轻量指纹必须命中 unchanged');
  assert.equal(scan2.genBlobs.length, 0);

  // 3. Append new rows and verify prefix advances cleanly on both steps and gen_metadata
  insertStep.run(5, 132, 3, makeDeterministicBlob(18_000, 30), makeDeterministicBlob(1024, 31), null, null);
  const g3 = makeDeterministicBlob(18_000, 32);
  insertGen.run(3, g3, g3.length);

  const scan3 = executeHudScan({
    dbPath,
    inlineBlobLimitBytes: 65_536,
    prevStepPrefixCutoffIdx: scan2.stepPrefixCutoffIdx,
    prevStepPrefixDigest: scan2.stepPrefixDigest,
    prevGenDigest: scan2.genDigest,
    prevGenPrefixCutoffIdx: scan2.genPrefixCutoffIdx,
    prevGenPrefixDigest: scan2.genPrefixDigest,
  }).result;
  assert.equal(scan3.stepsMode, 'append');
  assert.equal(scan3.stepPrefixCutoffIdx, 4, '追加新步后 stepPrefixCutoffIdx 应推进至 4');
  assert.equal(scan3.genMode, 'append');
  assert.equal(scan3.genPrefixCutoffIdx, 3, '追加 gen_metadata 后 genPrefixCutoffIdx 应推进至 3');

  // 4. Verify the advanced prefix digest ALSO matches incremental query on the next poll
  const scan4 = executeHudScan({
    dbPath,
    inlineBlobLimitBytes: 65_536,
    prevStepPrefixCutoffIdx: scan3.stepPrefixCutoffIdx,
    prevStepPrefixDigest: scan3.stepPrefixDigest,
    prevGenDigest: scan3.genDigest,
    prevGenPrefixCutoffIdx: scan3.genPrefixCutoffIdx,
    prevGenPrefixDigest: scan3.genPrefixDigest,
  }).result;
  assert.equal(scan4.stepsMode, 'append');
  assert.equal(scan4.stepPrefixDigest, scan3.stepPrefixDigest);
  assert.equal(scan4.genMode, 'unchanged');
  assert.equal(scan4.genPrefixDigest, scan3.genPrefixDigest);
});

test('hud-scan: in-place equal-length head/mid/tail mutations & historical deletions force full fallback', async (t) => {
  const { executeHudScan } = await import('../dist/sqlite/hud-scan.js');
  const { db, dbPath } = createHudTestDb(t, 'gb-hud-prefix-fallback-');

  const insertStep = db.prepare(
    'INSERT INTO steps (idx, step_type, status, metadata, data, render_info, step_payload) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const insertGen = db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)');

  const meta1 = makeDeterministicBlob(20_000, 40);
  const gen1 = makeDeterministicBlob(20_000, 50);

  insertStep.run(0, 14, 3, makeDeterministicBlob(64, 41), null, null, null);
  insertStep.run(1, 132, 3, meta1, makeDeterministicBlob(10_000, 42), null, null);
  insertStep.run(2, 15, 3, makeDeterministicBlob(512, 43), null, null, null);
  insertStep.run(3, 15, 3, makeDeterministicBlob(512, 44), null, null, null);

  const gen0 = makeDeterministicBlob(256, 51);
  const gen2 = makeDeterministicBlob(512, 52);
  insertGen.run(0, gen0, gen0.length);
  insertGen.run(1, gen1, gen1.length);
  insertGen.run(2, gen2, gen2.length);

  const baseline = executeHudScan({ dbPath, inlineBlobLimitBytes: 65_536 }).result;
  assert.equal(baseline.stepPrefixCutoffIdx, 2);
  assert.equal(baseline.genPrefixCutoffIdx, 2);

  // 1. Equal-length in-place mutation at HEAD (byte 0), MIDDLE (len/2), and TAIL (len-1) of historical step metadata
  for (const [label, offset] of [
    ['head', 0],
    ['middle', Math.floor(meta1.length / 2)],
    ['tail', meta1.length - 1],
  ]) {
    const mutated = flipByte(meta1, offset);
    assert.equal(mutated.length, meta1.length);
    db.prepare('UPDATE steps SET metadata = ? WHERE idx = 1').run(mutated);
    const res = executeHudScan({
      dbPath,
      inlineBlobLimitBytes: 65_536,
      prevStepPrefixCutoffIdx: baseline.stepPrefixCutoffIdx,
      prevStepPrefixDigest: baseline.stepPrefixDigest,
    }).result;
    assert.equal(res.stepsMode, 'full', `历史步骤 ${label} 字节等长原地修改必须触发 full 回退`);
    // Restore original blob and confirm incremental resumes
    db.prepare('UPDATE steps SET metadata = ? WHERE idx = 1').run(meta1);
    const restored = executeHudScan({
      dbPath,
      inlineBlobLimitBytes: 65_536,
      prevStepPrefixCutoffIdx: baseline.stepPrefixCutoffIdx,
      prevStepPrefixDigest: baseline.stepPrefixDigest,
    }).result;
    assert.equal(restored.stepsMode, 'append', `恢复原始字节后应重新命中 append（${label}）`);
  }

  // 2. Equal-length in-place mutation at MIDDLE of historical gen_metadata row
  const mutatedGen1 = flipByte(gen1, Math.floor(gen1.length / 2));
  assert.equal(mutatedGen1.length, gen1.length);
  db.prepare('UPDATE gen_metadata SET data = ? WHERE idx = 1').run(mutatedGen1);
  const genMutRes = executeHudScan({
    dbPath,
    inlineBlobLimitBytes: 65_536,
    prevGenDigest: baseline.genDigest,
    prevGenPrefixCutoffIdx: baseline.genPrefixCutoffIdx,
    prevGenPrefixDigest: baseline.genPrefixDigest,
  }).result;
  assert.equal(genMutRes.genMode, 'full', '历史 gen_metadata 中部等长原地修改必须触发 full 回退');
  db.prepare('UPDATE gen_metadata SET data = ? WHERE idx = 1').run(gen1);

  // 3. Historical row deletion / truncation forces full fallback on both tables
  db.prepare('DELETE FROM steps WHERE idx = 0').run();
  db.prepare('DELETE FROM gen_metadata WHERE idx = 0').run();
  const delRes = executeHudScan({
    dbPath,
    inlineBlobLimitBytes: 65_536,
    prevStepPrefixCutoffIdx: baseline.stepPrefixCutoffIdx,
    prevStepPrefixDigest: baseline.stepPrefixDigest,
    prevGenDigest: baseline.genDigest,
    prevGenPrefixCutoffIdx: baseline.genPrefixCutoffIdx,
    prevGenPrefixDigest: baseline.genPrefixDigest,
  }).result;
  assert.equal(delRes.stepsMode, 'full', '历史 steps 行删除必须触发 full 回退');
  assert.equal(delRes.genMode, 'full', '历史 gen_metadata 行删除必须触发 full 回退');
});

{
  const mkdtemp = zHudMkdtemp, rm = zHudRm, tmpdir = zHudTmpdir, join = zHudJoin;
test('P0-01: hud-scan projectedGenBlobCache 经 postMessage transfer 后二次扫描仍保持完整数据', async () => {
  const { executeHudScan } = await import('../dist/sqlite/hud-scan.js');
  const dir = await mkdtemp(join(tmpdir(), 'gb-audit-p0-01-'));
  const dbPath = join(dir, 'conv.sqlite');
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE steps (
        idx INTEGER PRIMARY KEY,
        step_type INTEGER,
        status INTEGER,
        metadata BLOB,
        data BLOB,
        render_info BLOB,
        step_payload BLOB
      );
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE chat_turn (idx INTEGER PRIMARY KEY, data BLOB);
    `);
    // 构造 > 64KB 的 protobuf gen_metadata 行：顶层保留字段 2 (0x12) + 大填充未知字段 99
    const modelBytes = Buffer.from('gemini-3.8-pro', 'utf8');
    const field2 = Buffer.concat([Buffer.from([0x12, modelBytes.length]), modelBytes]);
    const paddingLen = 70_000;
    const varintLen = [];
    let v = paddingLen;
    while (v >= 0x80) {
      varintLen.push((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    varintLen.push(v);
    // field 99 wire type 2 => (99 << 3) | 2 = 794 => varint [0x9a, 0x06]
    const field99 = Buffer.concat([Buffer.from([0x9a, 0x06, ...varintLen]), Buffer.alloc(paddingLen, 0x41)]);
    const bigBlob = Buffer.concat([field2, field99]);
    db.prepare('INSERT INTO gen_metadata(idx, data) VALUES(?, ?)').run(0, bigBlob);
    db.close();

    // 第一次扫描 + 模拟 sqlite-worker postMessage transfer 转移所有权
    const out1 = executeHudScan({ dbPath, genMode: 'full', maxGenBytes: 1024 * 1024 });
    assert.equal(out1.result.genBlobs.length, 1);
    assert.ok(out1.result.genBlobs[0].data.byteLength > 0);
    const { port1, port2 } = new MessageChannel();
    port1.postMessage({ res: out1.result }, out1.transfers);
    port1.close();
    port2.close();

    // 第二次扫描命中同一常驻 projectedGenBlobCache：不得因前次 transfer 变成 0 字节僵尸缓存
    const out2 = executeHudScan({ dbPath, genMode: 'full', maxGenBytes: 1024 * 1024 });
    assert.equal(out2.result.genBlobs.length, 1);
    assert.ok(out2.result.genBlobs[0].data.byteLength > 0, '二次扫描命中的缓存数据不得被抽空为 0 字节');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
}
