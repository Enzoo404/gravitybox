import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { UsageLedger } from '../dist/usage-ledger.js';

function makeEvent(seed, overrides = {}) {
  const input = overrides.input_tokens ?? 1000;
  const output = overrides.output_tokens ?? 400;
  const cached = overrides.cached_tokens ?? 200;
  const cw = overrides.cache_write_tokens ?? 0;
  return {
    event_key: createHash('sha256').update(String(seed)).digest('hex'),
    source_id: 'src-migration-fixture',
    db_file: 'conv-mig.db',
    generation_index: 0,
    model: 'gemini-2.5-pro',
    input_tokens: input,
    output_tokens: output,
    cached_tokens: cached,
    ...(cw > 0 ? { cache_write_tokens: cw } : {}),
    total_tokens: input + output + cached + cw,
    timestamp_seconds: 1_760_000_000,
    ...overrides,
  };
}

test('persistence-migration: 冻结 v3 SQLite 账本在当前运行时无损读取且只读路径不破坏 user_version', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-mig-v2-'));
  const ledger = new UsageLedger(dir);
  t.after(async () => {
    await ledger.close().catch(() => {});
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const evt1 = makeEvent('mig-save-001', { environment_id: 'local', model: 'gemini-2.5-pro' });
  const evt2 = makeEvent('mig-save-002', {
    environment_id: 'ssh:host-a',
    model: 'claude-sonnet-4',
    generation_index: 1,
    timestamp_seconds: 1_760_000_060,
  });

  await ledger.save([evt1, evt2]);
  await ledger.close();

  const beforeStat = await stat(ledger.path);
  const reader = new UsageLedger(dir);
  t.after(async () => {
    await reader.close().catch(() => {});
  });

  const count = await reader.count();
  const state = await reader.ledgerState();
  const events = await reader.load();

  assert.equal(count, 2);
  assert.equal(state.exists, true);
  assert.equal(events.length, 2);
  assert.deepEqual(events.map((e) => e.event_key).sort(), [evt1.event_key, evt2.event_key].sort());

  const dbCheck = new DatabaseSync(ledger.path, { readOnly: true });
  try {
    const ver = Number(dbCheck.prepare('PRAGMA user_version').get()?.user_version);
    assert.equal(ver, 3, 'SQLite 账本必须严格保持 user_version = 3');
  } finally {
    dbCheck.close();
  }
  const afterStat = await stat(ledger.path);
  assert.equal(afterStat.size, beforeStat.size);
});

test('persistence-migration: 未来或损坏的 SQLite user_version 必须失败关闭，绝不静默清空账本', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-mig-future-'));
  const ledger = new UsageLedger(dir);
  t.after(async () => {
    await ledger.close().catch(() => {});
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  await ledger.save([makeEvent('mig-future-001'), makeEvent('mig-future-002', { generation_index: 1 })]);
  await ledger.close();

  const db = new DatabaseSync(ledger.path);
  db.exec('PRAGMA user_version=99;');
  db.close();

  const probe = new UsageLedger(dir);
  t.after(async () => {
    await probe.close().catch(() => {});
  });

  await assert.rejects(() => probe.count(), /不支持|unsupported|结构|schema|version/i);

  const verifyDb = new DatabaseSync(ledger.path, { readOnly: true });
  try {
    const rows = verifyDb.prepare('SELECT COUNT(*) AS c FROM events').get();
    assert.equal(Number(rows?.c), 2, '失败关闭不得破坏或清空原有账本行');
    assert.equal(Number(verifyDb.prepare('PRAGMA user_version').get()?.user_version), 99);
  } finally {
    verifyDb.close();
  }
});

test('persistence-migration: 非空但 user_version=0 的未知结构数据库必须失败关闭', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gb-mig-unknown0-'));
  const ledger = new UsageLedger(dir);
  t.after(async () => {
    await ledger.close().catch(() => {});
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const db = new DatabaseSync(ledger.path);
  db.exec(
    "PRAGMA user_version=0; CREATE TABLE foreign_data (id TEXT PRIMARY KEY); INSERT INTO foreign_data VALUES ('keep');",
  );
  db.close();

  await assert.rejects(() => ledger.save([makeEvent('mig-unknown0-probe')]), /不支持|unsupported|结构|schema|version/i);
});
