import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { LedgerEvent } from '../usage-types.js';
import {
  createV3IndexesAndTriggers,
  LEDGER_SCHEMA_VERSION_V3,
  ledgerEventToV3BindParams,
  V3_EVENTS_COLUMNS_SQL,
} from './ledger-schema-v3.js';
import {
  createRateProfileEncoder,
  hasEventSeqColumns,
  hasRateProfilesTable,
  hasTable,
  rateProfilesLeftJoinSql,
  resolvedRatePriceExpr,
} from './ledger-storage.js';

function getColumnSet(db: DatabaseSync, tableName: string): Set<string> {
  return new Set(
    (db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: unknown }>).map((c) => String(c.name ?? '')),
  );
}

function copyEventsTable(srcDb: DatabaseSync, stageDb: DatabaseSync): void {
  const eventCols = getColumnSet(srcDb, 'events');
  const hasObservedAt = eventCols.has('observed_at');
  const hasSeqCols = hasEventSeqColumns(srcDb);
  const hasAliases = hasTable(srcDb, 'event_aliases');
  const hasRevisions = hasTable(srcDb, 'event_revisions');

  const revisionBounds = new Map<string, { minSeq: number; maxSeq: number }>();
  if (hasRevisions && !hasSeqCols) {
    for (const row of srcDb
      .prepare('SELECT event_key, MIN(seq) AS min_seq, MAX(seq) AS max_seq FROM event_revisions GROUP BY event_key')
      .iterate() as Iterable<{ event_key?: unknown; min_seq?: unknown; max_seq?: unknown }>) {
      revisionBounds.set(String(row.event_key ?? ''), {
        minSeq: Number(row.min_seq ?? 0),
        maxSeq: Number(row.max_seq ?? 0),
      });
    }
  }

  const supersededKeys = new Set<string>();
  if (hasAliases) {
    for (const row of srcDb
      .prepare('SELECT legacy_key, event_key FROM event_aliases WHERE legacy_key <> event_key')
      .iterate() as Iterable<{ legacy_key?: unknown }>) {
      supersededKeys.add(String(row.legacy_key ?? ''));
    }
  }

  const insertEvent = stageDb.prepare(
    `INSERT INTO events(${V3_EVENTS_COLUMNS_SQL}) VALUES(${new Array(38).fill('?').join(',')})`,
  );
  const selectEventsSql = `SELECT event_key, timestamp, account_id, model, payload, ${
    hasObservedAt ? 'observed_at' : '0 AS observed_at'
  }, ${hasSeqCols ? 'created_seq, updated_seq' : '0 AS created_seq, 0 AS updated_seq'} FROM events`;

  for (const row of srcDb.prepare(selectEventsSql).iterate() as Iterable<Record<string, unknown>>) {
    const eventKey = String(row.event_key ?? '');
    const parsedRaw = JSON.parse(String(row.payload ?? '{}')) as Partial<LedgerEvent> | null;
    const base = parsedRaw && typeof parsedRaw === 'object' && !Array.isArray(parsedRaw) ? parsedRaw : {};
    const inputTokens = Number(base.input_tokens ?? 0);
    const outputTokens = Number(base.output_tokens ?? 0);
    const cachedTokens = Number(base.cached_tokens ?? 0);
    const cacheWriteTokens = Number(base.cache_write_tokens ?? 0);
    const totalTokens = Number(base.total_tokens ?? inputTokens + outputTokens + cachedTokens + cacheWriteTokens);
    const merged: LedgerEvent = {
      ...(base as LedgerEvent),
      event_key: eventKey,
      timestamp_seconds: Number(row.timestamp ?? base.timestamp_seconds ?? 0),
      model: typeof base.model === 'string' && base.model.length > 0 ? base.model : String(row.model ?? ''),
      ...(base.account_id === undefined && typeof row.account_id === 'string' && row.account_id.length > 0
        ? { account_id: row.account_id }
        : {}),
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cached_tokens: cachedTokens,
      ...(cacheWriteTokens > 0 ? { cache_write_tokens: cacheWriteTokens } : {}),
      total_tokens: totalTokens,
    };
    const bounds = revisionBounds.get(eventKey);
    const createdSeq = Number(row.created_seq ?? 0) || (bounds?.minSeq ?? 0);
    const updatedSeq = Number(row.updated_seq ?? 0) || (bounds?.maxSeq ?? 0);
    const params = ledgerEventToV3BindParams(merged, {
      observedAt: Number(row.observed_at ?? 0),
      createdSeq,
      updatedSeq,
      isSuperseded: supersededKeys.has(eventKey) ? 1 : 0,
    });
    insertEvent.run(...params);
  }
}

function copyRevisionsRatesAndAliases(srcDb: DatabaseSync, stageDb: DatabaseSync): void {
  if (hasTable(srcDb, 'event_revisions')) {
    const insertRev = stageDb.prepare(
      'INSERT INTO event_revisions(seq, event_key, timestamp, payload) VALUES(?, ?, ?, ?)',
    );
    for (const row of srcDb
      .prepare('SELECT seq, event_key, timestamp, payload FROM event_revisions ORDER BY seq')
      .iterate() as Iterable<Record<string, unknown>>) {
      insertRev.run(
        Number(row.seq ?? 0),
        String(row.event_key ?? ''),
        Number(row.timestamp ?? 0),
        String(row.payload ?? '{}'),
      );
    }
    if (hasTable(srcDb, 'sqlite_sequence')) {
      const seqRow = srcDb.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'event_revisions'").get() as
        | { seq?: unknown }
        | undefined;
      const srcSeqMax = Number(seqRow?.seq ?? 0);
      if (srcSeqMax > 0) {
        const curSeqRow = stageDb.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'event_revisions'").get() as
          | { seq?: unknown }
          | undefined;
        const curSeqMax = Number(curSeqRow?.seq ?? 0);
        if (curSeqRow === undefined) {
          stageDb.prepare("INSERT INTO sqlite_sequence(name, seq) VALUES('event_revisions', ?)").run(srcSeqMax);
        } else if (srcSeqMax > curSeqMax) {
          stageDb.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'event_revisions'").run(srcSeqMax);
        }
      }
    }
  }

  if (hasTable(srcDb, 'rate_locks')) {
    const hasProfiles = hasRateProfilesTable(srcDb);
    const joinProfiles = rateProfilesLeftJoinSql('l', 'rp', hasProfiles);
    const priceExpr = resolvedRatePriceExpr('l', 'rp', hasProfiles);
    const encoder = createRateProfileEncoder(stageDb);
    const insertLock = stageDb.prepare('INSERT OR REPLACE INTO rate_locks(event_key, unit_price, usd) VALUES(?, ?, ?)');
    for (const row of srcDb
      .prepare(`SELECT l.event_key, ${priceExpr} AS unit_price, l.usd FROM rate_locks l ${joinProfiles}`)
      .iterate() as Iterable<Record<string, unknown>>) {
      insertLock.run(String(row.event_key ?? ''), encoder.encode(String(row.unit_price ?? '')), Number(row.usd ?? 0));
    }
  }

  if (hasTable(srcDb, 'event_aliases')) {
    const aliasCols = getColumnSet(srcDb, 'event_aliases');
    const hasAliasCreatedSeq = aliasCols.has('created_seq');
    const insertAlias = stageDb.prepare('INSERT OR REPLACE INTO event_aliases(legacy_key, event_key) VALUES(?, ?)');
    const insertAliasSeq = stageDb.prepare(
      'INSERT OR IGNORE INTO event_alias_sequences(legacy_key, created_seq) VALUES(?, ?)',
    );
    for (const row of srcDb
      .prepare(
        hasAliasCreatedSeq
          ? 'SELECT legacy_key, event_key, created_seq FROM event_aliases'
          : 'SELECT legacy_key, event_key FROM event_aliases',
      )
      .iterate() as Iterable<Record<string, unknown>>) {
      const legacyKey = String(row.legacy_key ?? '');
      const eventKey = String(row.event_key ?? '');
      insertAlias.run(legacyKey, eventKey);
      if (hasAliasCreatedSeq) {
        insertAliasSeq.run(legacyKey, Number(row.created_seq ?? 0));
      }
    }
    if (hasTable(srcDb, 'event_alias_sequences')) {
      for (const row of srcDb
        .prepare('SELECT legacy_key, created_seq FROM event_alias_sequences')
        .iterate() as Iterable<Record<string, unknown>>) {
        insertAliasSeq.run(String(row.legacy_key ?? ''), Number(row.created_seq ?? 0));
      }
    }
  }
}

function copyMetaReceiptsAndQuota(srcDb: DatabaseSync, stageDb: DatabaseSync): void {
  if (hasTable(srcDb, 'rate_changes')) {
    const ins = stageDb.prepare('INSERT OR REPLACE INTO rate_changes(version, min_event_seq) VALUES(?, ?)');
    for (const row of srcDb.prepare('SELECT version, min_event_seq FROM rate_changes').all() as Array<
      Record<string, unknown>
    >) {
      ins.run(Number(row.version ?? 0), Number(row.min_event_seq ?? 0));
    }
  }
  if (hasTable(srcDb, 'snapshot_pins')) {
    const ins = stageDb.prepare('INSERT OR REPLACE INTO snapshot_pins(snapshot_id, revision, expires) VALUES(?, ?, ?)');
    for (const row of srcDb.prepare('SELECT snapshot_id, revision, expires FROM snapshot_pins').all() as Array<
      Record<string, unknown>
    >) {
      ins.run(String(row.snapshot_id ?? ''), Number(row.revision ?? 0), Number(row.expires ?? 0));
    }
  }
  if (hasTable(srcDb, 'ledger_maintenance')) {
    const ins = stageDb.prepare('INSERT OR REPLACE INTO ledger_maintenance(key, last_run) VALUES(?, ?)');
    for (const row of srcDb.prepare('SELECT key, last_run FROM ledger_maintenance').all() as Array<
      Record<string, unknown>
    >) {
      ins.run(String(row.key ?? ''), Number(row.last_run ?? 0));
    }
  }
  const insMeta = stageDb.prepare('INSERT OR REPLACE INTO ledger_meta(key, value) VALUES(?, ?)');
  if (hasTable(srcDb, 'ledger_meta')) {
    for (const row of srcDb.prepare('SELECT key, value FROM ledger_meta').all() as Array<Record<string, unknown>>) {
      const key = String(row.key ?? '');
      if (key.startsWith('event_index_')) continue;
      insMeta.run(key, String(row.value ?? ''));
    }
  }
  stageDb.prepare("INSERT OR IGNORE INTO ledger_meta(key, value) VALUES('ledger_instance_id', ?)").run(randomUUID());
  insMeta.run('ledger_v3_migrated_at', String(Date.now()));

  if (hasTable(srcDb, 'sync_receipts')) {
    const cols = getColumnSet(srcDb, 'sync_receipts');
    const ins = stageDb.prepare(
      'INSERT OR REPLACE INTO sync_receipts(source_id, environment_id, cursor_offset, step_offset, last_modified_sec, step_count, committed_at, incomplete, unresolved_ts_offset) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const sql = `SELECT source_id, environment_id, cursor_offset, step_offset, last_modified_sec, step_count, committed_at, ${
      cols.has('incomplete') ? 'incomplete' : '0 AS incomplete'
    }, ${cols.has('unresolved_ts_offset') ? 'unresolved_ts_offset' : '-1 AS unresolved_ts_offset'} FROM sync_receipts`;
    for (const row of srcDb.prepare(sql).all() as Array<Record<string, unknown>>) {
      ins.run(
        String(row.source_id ?? ''),
        String(row.environment_id ?? 'local'),
        Number(row.cursor_offset ?? 0),
        Number(row.step_offset ?? 0),
        Number(row.last_modified_sec ?? 0),
        Number(row.step_count ?? 0),
        Number(row.committed_at ?? 0),
        Number(row.incomplete ?? 0),
        Number(row.unresolved_ts_offset ?? -1),
      );
    }
  }
  if (hasTable(srcDb, 'sync_receipts_by_env')) {
    const ins = stageDb.prepare(
      'INSERT OR REPLACE INTO sync_receipts_by_env(environment_id, source_id, cursor_offset, step_offset, last_modified_sec, step_count, committed_at, incomplete, unresolved_ts_offset) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    for (const row of srcDb
      .prepare(
        'SELECT environment_id, source_id, cursor_offset, step_offset, last_modified_sec, step_count, committed_at, incomplete, unresolved_ts_offset FROM sync_receipts_by_env',
      )
      .all() as Array<Record<string, unknown>>) {
      ins.run(
        String(row.environment_id ?? 'local'),
        String(row.source_id ?? ''),
        Number(row.cursor_offset ?? 0),
        Number(row.step_offset ?? 0),
        Number(row.last_modified_sec ?? 0),
        Number(row.step_count ?? 0),
        Number(row.committed_at ?? 0),
        Number(row.incomplete ?? 0),
        Number(row.unresolved_ts_offset ?? -1),
      );
    }
  }
  if (hasTable(srcDb, 'local_source_receipts')) {
    const ins = stageDb.prepare(
      'INSERT OR REPLACE INTO local_source_receipts(source_id, mtime_ms, size, wal_mtime_ms, wal_size, projection_version, committed_at) VALUES(?, ?, ?, ?, ?, ?, ?)',
    );
    for (const row of srcDb
      .prepare(
        'SELECT source_id, mtime_ms, size, wal_mtime_ms, wal_size, projection_version, committed_at FROM local_source_receipts',
      )
      .all() as Array<Record<string, unknown>>) {
      ins.run(
        String(row.source_id ?? ''),
        Number(row.mtime_ms ?? 0),
        Number(row.size ?? 0),
        Number(row.wal_mtime_ms ?? 0),
        Number(row.wal_size ?? 0),
        Number(row.projection_version ?? 0),
        Number(row.committed_at ?? 0),
      );
    }
  }

  if (hasTable(srcDb, 'quota_cycle_snapshots')) {
    const ins = stageDb.prepare(
      'INSERT OR REPLACE INTO quota_cycle_snapshots(snapshot_key, account_id, account_email, account_email_lower, subscription_tier, environment_kind, environment_id, pool_key, pool_display_name, is_standalone, included_subfamilies, excluded_subfamilies, window_kind, cycle_start_sec, cycle_reset_sec, cycle_bucket_sec, min_remaining_pct, latest_remaining_pct, max_used_pct, first_observed_at, last_observed_at, peak_observed_at, observation_count, source) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    for (const row of srcDb.prepare('SELECT * FROM quota_cycle_snapshots').all() as Array<Record<string, unknown>>) {
      ins.run(
        String(row.snapshot_key ?? ''),
        String(row.account_id ?? ''),
        String(row.account_email ?? ''),
        String(row.account_email_lower ?? ''),
        String(row.subscription_tier ?? ''),
        String(row.environment_kind ?? 'local'),
        String(row.environment_id ?? 'local'),
        String(row.pool_key ?? ''),
        String(row.pool_display_name ?? ''),
        Number(row.is_standalone ?? 0),
        String(row.included_subfamilies ?? '[]'),
        String(row.excluded_subfamilies ?? '[]'),
        String(row.window_kind ?? ''),
        Number(row.cycle_start_sec ?? 0),
        Number(row.cycle_reset_sec ?? 0),
        Number(row.cycle_bucket_sec ?? 0),
        Number(row.min_remaining_pct ?? 0),
        Number(row.latest_remaining_pct ?? 0),
        Number(row.max_used_pct ?? 0),
        Number(row.first_observed_at ?? 0),
        Number(row.last_observed_at ?? 0),
        Number(row.peak_observed_at ?? 0),
        Number(row.observation_count ?? 1),
        String(row.source ?? 'live'),
      );
    }
  }
  if (hasTable(srcDb, 'quota_cycle_snapshot_observations')) {
    const cols = getColumnSet(srcDb, 'quota_cycle_snapshot_observations');
    const ins = stageDb.prepare(
      'INSERT OR REPLACE INTO quota_cycle_snapshot_observations(snapshot_key, observed_at, remaining_pct, subscription_tier, environment_kind, environment_id, pool_display_name, is_standalone, included_subfamilies, excluded_subfamilies, cycle_start_sec, cycle_reset_sec, has_meta) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const optCol = (name: string): string => (cols.has(name) ? name : `NULL AS ${name}`);
    const sql = `SELECT snapshot_key, observed_at, remaining_pct, ${optCol('subscription_tier')}, ${optCol(
      'environment_kind',
    )}, ${optCol('environment_id')}, ${optCol('pool_display_name')}, ${optCol('is_standalone')}, ${optCol(
      'included_subfamilies',
    )}, ${optCol('excluded_subfamilies')}, ${optCol('cycle_start_sec')}, ${optCol('cycle_reset_sec')}, ${
      cols.has('has_meta') ? 'has_meta' : '0 AS has_meta'
    } FROM quota_cycle_snapshot_observations`;
    for (const row of srcDb.prepare(sql).all() as Array<Record<string, unknown>>) {
      ins.run(
        String(row.snapshot_key ?? ''),
        Number(row.observed_at ?? 0),
        Number(row.remaining_pct ?? 0),
        row.subscription_tier === null || row.subscription_tier === undefined ? null : String(row.subscription_tier),
        row.environment_kind === null || row.environment_kind === undefined ? null : String(row.environment_kind),
        row.environment_id === null || row.environment_id === undefined ? null : String(row.environment_id),
        row.pool_display_name === null || row.pool_display_name === undefined ? null : String(row.pool_display_name),
        row.is_standalone === null || row.is_standalone === undefined ? null : Number(row.is_standalone),
        row.included_subfamilies === null || row.included_subfamilies === undefined
          ? null
          : String(row.included_subfamilies),
        row.excluded_subfamilies === null || row.excluded_subfamilies === undefined
          ? null
          : String(row.excluded_subfamilies),
        row.cycle_start_sec === null || row.cycle_start_sec === undefined ? null : Number(row.cycle_start_sec),
        row.cycle_reset_sec === null || row.cycle_reset_sec === undefined ? null : Number(row.cycle_reset_sec),
        Number(row.has_meta ?? 0),
      );
    }
  }
  if (hasTable(srcDb, 'quota_cycle_snapshot_legacy_bounds')) {
    const ins = stageDb.prepare(
      'INSERT OR REPLACE INTO quota_cycle_snapshot_legacy_bounds(snapshot_key, legacy_first_observed_at, legacy_last_observed_at) VALUES(?, ?, ?)',
    );
    for (const row of srcDb
      .prepare(
        'SELECT snapshot_key, legacy_first_observed_at, legacy_last_observed_at FROM quota_cycle_snapshot_legacy_bounds',
      )
      .all() as Array<Record<string, unknown>>) {
      ins.run(
        String(row.snapshot_key ?? ''),
        Number(row.legacy_first_observed_at ?? 0),
        Number(row.legacy_last_observed_at ?? 0),
      );
    }
  }
}

export function copyV2DataIntoV3Stage(srcDb: DatabaseSync, stageDb: DatabaseSync): void {
  stageDb.exec('BEGIN IMMEDIATE;');
  try {
    copyEventsTable(srcDb, stageDb);
    copyRevisionsRatesAndAliases(srcDb, stageDb);
    copyMetaReceiptsAndQuota(srcDb, stageDb);
    createV3IndexesAndTriggers(stageDb);
    stageDb.exec(`PRAGMA user_version = ${LEDGER_SCHEMA_VERSION_V3};`);
    stageDb.exec('COMMIT;');
  } catch (error) {
    try {
      stageDb.exec('ROLLBACK;');
    } catch {}
    throw error;
  }
}
