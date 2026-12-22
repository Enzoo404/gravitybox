import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  LEDGER_SCHEMA_VERSION_V3,
  V3_EVENTS_TABLE_SQL,
  V3_INDEXES_AND_TRIGGERS_SQL,
  V3_SECONDARY_TABLES_SQL,
} from '../dist/usage/ledger-schema-v3.js';
import { preloadAnnualMetaFromIndex, preloadInsightsMetaFromIndex } from '../dist/usage/worker-insights-preload.js';
import { aggregateLedger, buildInsightEventIndexSelectQuery } from '../dist/usage-aggregate.js';

function createV3Db() {
  const db = new DatabaseSync(':memory:');
  db.exec(V3_EVENTS_TABLE_SQL);
  for (const sql of V3_SECONDARY_TABLES_SQL) db.exec(sql);
  for (const sql of V3_INDEXES_AND_TRIGGERS_SQL) db.exec(sql);
  db.exec(`PRAGMA user_version = ${LEDGER_SCHEMA_VERSION_V3};`);
  return db;
}

function seedV3Event(db, { eventKey, timestamp, seq, model = 'gemini-3-flash', accountId = 'acc-1', envId = 'local' }) {
  db.prepare(
    `INSERT INTO events(
      event_key, timestamp, account_id, account_email, account_email_lower, account_confidence,
      env_kind, env_id, env_label, model, input_tokens, output_tokens, cached_tokens, cache_write_tokens, total_tokens,
      created_seq, updated_seq, is_synthetic, is_superseded
    ) VALUES (?, ?, ?, ?, ?, 'observed', ?, ?, '', ?, 1000, 500, 0, 0, 1500, ?, ?, 0, 0)`,
  ).run(
    eventKey,
    timestamp,
    accountId,
    `${accountId}@example.invalid`,
    `${accountId}@example.invalid`,
    envId === 'local' ? 'local' : 'ssh',
    envId,
    model,
    seq,
    seq,
  );
  const revSeq = seq > 0 ? seq : 10;
  db.prepare('INSERT INTO event_revisions(seq, event_key, timestamp, payload) VALUES (?, ?, ?, ?)').run(
    revSeq,
    eventKey,
    timestamp,
    JSON.stringify({ event_key: eventKey, timestamp_seconds: timestamp, model, total_tokens: 1500 }),
  );
}

test('Perf-1: v3 无过滤全历史查询使用顺序表扫描，带选择性过滤查询保留索引计划', () => {
  const db = createV3Db();
  try {
    const middaySec = Math.floor(new Date(2026, 5, 15, 12, 0, 0, 0).getTime() / 1000);
    seedV3Event(db, { eventKey: 'e-1', timestamp: middaySec - 3600, seq: 1 });
    seedV3Event(db, { eventKey: 'e-2', timestamp: middaySec - 60, seq: 2, accountId: 'acc-2', envId: 'ssh:box' });

    const unfiltered = buildInsightEventIndexSelectQuery({
      hasRateLocks: true,
      endExclusiveSec: middaySec + 1,
      conn: db,
    });
    assert.match(unfiltered.sql, /FROM events ei NOT INDEXED/);
    const unfilteredPlan = db
      .prepare(`EXPLAIN QUERY PLAN ${unfiltered.sql}`)
      .all(...unfiltered.params)
      .map((r) => String(r.detail ?? ''))
      .join(' | ');
    assert.match(unfilteredPlan, /SCAN ei\b/);
    assert.doesNotMatch(unfilteredPlan, /USING INDEX events_active_/);

    const timeFiltered = buildInsightEventIndexSelectQuery({
      hasRateLocks: true,
      startSec: middaySec - 7200,
      endExclusiveSec: middaySec + 1,
      conn: db,
    });
    assert.doesNotMatch(timeFiltered.sql, /NOT INDEXED/);
    const timePlan = db
      .prepare(`EXPLAIN QUERY PLAN ${timeFiltered.sql}`)
      .all(...timeFiltered.params)
      .map((r) => String(r.detail ?? ''))
      .join(' | ');
    assert.match(timePlan, /USING INDEX events_active_order/);

    const accountFiltered = buildInsightEventIndexSelectQuery({
      hasRateLocks: false,
      endExclusiveSec: middaySec + 1,
      filter: { accountId: 'acc-1' },
      conn: db,
    });
    assert.doesNotMatch(accountFiltered.sql, /NOT INDEXED/);

    const insightsMeta = preloadInsightsMetaFromIndex(
      db,
      { range: 'all', includeScopeRollup: true },
      null,
      middaySec + 1,
    );
    assert.equal(insightsMeta.windowRowCount, 2);
    assert.equal(insightsMeta.meta.hasAnySshData, true);

    const annualMeta = preloadAnnualMetaFromIndex(
      db,
      { year: 2026, includeScopeRollup: true },
      {
        year: 2026,
        startSec: Math.floor(new Date(2026, 0, 1).getTime() / 1000),
        endExclusiveSec: Math.floor(new Date(2027, 0, 1).getTime() / 1000),
      },
      middaySec * 1000,
    );
    assert.equal(annualMeta.windowRowCount, 2);
  } finally {
    db.close();
  }
});

test('Perf-2: v3 aggregateLedger 写锁直接复用流式 created_seq 避免逐行回查，且 created_seq=0 正确回退 event_revisions', () => {
  const db = createV3Db();
  try {
    const middaySec = Math.floor(new Date(2026, 5, 15, 12, 0, 0, 0).getTime() / 1000);
    seedV3Event(db, { eventKey: 'seq-5', timestamp: middaySec - 120, seq: 5 });
    seedV3Event(db, { eventKey: 'seq-3', timestamp: middaySec - 60, seq: 3 });

    // Wrap prepare() to count per-row created_seq / event_revisions sequence lookups during lock writes.
    let seqLookupCount = 0;
    const origPrepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      const stmt = origPrepare(sql);
      if (
        typeof sql === 'string' &&
        (sql.includes('SELECT created_seq AS seq FROM events WHERE event_key=?') ||
          sql.includes('SELECT MIN(seq) AS seq FROM event_revisions WHERE event_key=?'))
      ) {
        const origGet = stmt.get.bind(stmt);
        stmt.get = (...args) => {
          seqLookupCount += 1;
          return origGet(...args);
        };
      }
      return stmt;
    };

    const prices = { 'gemini-3-flash': { model: 'gemini-3-flash', input: 1, output: 2, cached: 0.1 } };
    const summary = aggregateLedger(db, {
      prices,
      accountId: 'all',
      accounts: [],
      now: middaySec,
    });
    assert.equal(summary.all_time.totals.request_count, 2);
    assert.equal(seqLookupCount, 0, 'v3 流式投影 created_seq > 0 时不得回查 events/event_revisions');

    const rateChange = origPrepare('SELECT min_event_seq FROM rate_changes ORDER BY version DESC LIMIT 1').get();
    assert.equal(Number(rateChange?.min_event_seq), 3, 'rate_changes.min_event_seq 必须记录最小 created_seq');

    // 再插入一条 created_seq=0（旧迁移缺列场景）事件，验证回退到 event_revisions(seq=2)
    db.prepare(
      `INSERT INTO events(
        event_key, timestamp, account_id, account_email, account_email_lower, account_confidence,
        env_kind, env_id, env_label, model, input_tokens, output_tokens, cached_tokens, cache_write_tokens, total_tokens,
        created_seq, updated_seq, is_synthetic, is_superseded
      ) VALUES ('seq-zero', ?, 'acc-1', 'acc-1@example.invalid', 'acc-1@example.invalid', 'observed', 'local', 'local', '', 'gemini-3-flash', 1000, 500, 0, 0, 1500, 0, 0, 0, 0)`,
    ).run(middaySec - 30);
    db.prepare('INSERT INTO event_revisions(seq, event_key, timestamp, payload) VALUES (2, ?, ?, ?)').run(
      'seq-zero',
      middaySec - 30,
      JSON.stringify({
        event_key: 'seq-zero',
        timestamp_seconds: middaySec - 30,
        model: 'gemini-3-flash',
        total_tokens: 1500,
      }),
    );

    aggregateLedger(db, {
      prices,
      accountId: 'all',
      accounts: [],
      now: middaySec,
    });
    assert.ok(seqLookupCount >= 1, 'created_seq = 0 时必须安全回退查询 event_revisions');
    const rateChange2 = origPrepare('SELECT min_event_seq FROM rate_changes ORDER BY version DESC LIMIT 1').get();
    assert.equal(Number(rateChange2?.min_event_seq), 2, '回退路径必须精确捕获 event_revisions 中的 MIN(seq)');
  } finally {
    db.close();
  }
});
