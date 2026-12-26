import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { hasV3EventsTable, ledgerEventToV3BindParams, normalizeV2EventRowForV3 } from './ledger-schema-v3.js';
import { hasRateProfilesTable, hasTable, rateProfilesLeftJoinSql, resolvedRatePriceExpr } from './ledger-storage.js';

export function getColumnSet(db: DatabaseSync, tableName: string): Set<string> {
  if (!hasTable(db, tableName)) return new Set();
  return new Set(
    (db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: unknown }>).map((c) => String(c.name ?? '')),
  );
}

export function getNormalizedAliasSequenceMap(db: DatabaseSync): Map<string, number> {
  const map = new Map<string, number>();
  if (hasTable(db, 'event_aliases')) {
    const aliasCols = getColumnSet(db, 'event_aliases');
    if (aliasCols.has('created_seq')) {
      for (const row of db
        .prepare('SELECT legacy_key, created_seq FROM event_aliases WHERE legacy_key <> event_key')
        .iterate() as Iterable<{ legacy_key?: unknown; created_seq?: unknown }>) {
        const key = String(row.legacy_key ?? '');
        if (!map.has(key)) map.set(key, Number(row.created_seq ?? 0));
      }
    }
  }
  if (hasTable(db, 'event_alias_sequences')) {
    for (const row of db.prepare('SELECT legacy_key, created_seq FROM event_alias_sequences').iterate() as Iterable<{
      legacy_key?: unknown;
      created_seq?: unknown;
    }>) {
      const key = String(row.legacy_key ?? '');
      if (!map.has(key)) map.set(key, Number(row.created_seq ?? 0));
    }
  }
  return map;
}

function formatFloat(value: unknown, digits = 8): string {
  const num = Number(value ?? 0);
  if (!Number.isFinite(num)) return '0';
  return num.toFixed(digits);
}

function formatDigestPart(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return 'Z';
  if (typeof value === 'number') return Number.isFinite(value) ? `N:${value}` : 'N:NaN';
  return `S:${value}`;
}

function getRevisionBoundsMap(db: DatabaseSync): Map<string, { minSeq: number; maxSeq: number }> {
  const bounds = new Map<string, { minSeq: number; maxSeq: number }>();
  if (!hasTable(db, 'event_revisions')) return bounds;
  for (const row of db
    .prepare('SELECT event_key, MIN(seq) AS min_seq, MAX(seq) AS max_seq FROM event_revisions GROUP BY event_key')
    .iterate() as Iterable<{ event_key?: unknown; min_seq?: unknown; max_seq?: unknown }>) {
    bounds.set(String(row.event_key ?? ''), {
      minSeq: Number(row.min_seq ?? 0),
      maxSeq: Number(row.max_seq ?? 0),
    });
  }
  return bounds;
}

function getEventRevisionSequenceWatermark(db: DatabaseSync): number {
  let watermark = 0;
  if (hasTable(db, 'sqlite_sequence')) {
    const row = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'event_revisions'").get() as
      | { seq?: unknown }
      | undefined;
    const seqVal = Number(row?.seq ?? 0);
    if (Number.isFinite(seqVal) && seqVal > watermark) watermark = seqVal;
  }
  if (hasTable(db, 'event_revisions')) {
    const maxRow = db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM event_revisions').get() as
      | { max_seq?: unknown }
      | undefined;
    const maxVal = Number(maxRow?.max_seq ?? 0);
    if (Number.isFinite(maxVal) && maxVal > watermark) watermark = maxVal;
  }
  return watermark;
}

/**
 * Computes a deterministic SHA-256 business digest across all persisted v2/v3 columns of events
 * (all 38 v3 columns including project/trajectory/source/timing/extra_json), event_revisions rows
 * and sequence watermark, rate locks/changes, aliases/sequences, snapshot_pins, ledger_maintenance,
 * ledger_meta (excluding migration-only keys), sync/local receipts, and full quota cycle history.
 * Produces byte-identical results across v2 and v3 schemas.
 */
export function computeLedgerBusinessDigest(db: DatabaseSync): string {
  const hash = createHash('sha256');
  const writeLine = (parts: Array<string | number | null | undefined>) => {
    hash.update(parts.map((p) => formatDigestPart(p)).join('\x1f'));
    hash.update('\x1e');
  };

  const isV3 = hasV3EventsTable(db);
  const hasAliases = hasTable(db, 'event_aliases');
  const supersededKeys = new Set<string>();
  if (hasAliases) {
    for (const row of db
      .prepare('SELECT legacy_key FROM event_aliases WHERE legacy_key <> event_key')
      .iterate() as Iterable<{ legacy_key?: unknown }>) {
      supersededKeys.add(String(row.legacy_key ?? ''));
    }
  }

  writeLine(['SECTION', 'events']);
  if (isV3) {
    for (const row of db
      .prepare(
        `SELECT event_key, timestamp, timestamp_kind, source_id, source_observed_at, generation_index,
                legacy_event_key, account_id, account_email, account_email_lower, account_confidence,
                account_type, project_id, env_kind, env_id, env_label, trajectory_id, execution,
                model, thinking_effort, input_tokens, output_tokens, cached_tokens, cache_write_tokens,
                total_tokens, streaming_duration_seconds, ttft_seconds, turn_index, turn_active_seconds,
                turn_tool_calls, db_file, ingested_at, observed_at, created_seq, updated_seq,
                is_synthetic, is_superseded, extra_json
         FROM events ORDER BY event_key ASC`,
      )
      .iterate() as Iterable<Record<string, unknown>>) {
      writeLine([
        String(row.event_key ?? ''),
        Number(row.timestamp ?? 0),
        String(row.timestamp_kind ?? ''),
        String(row.source_id ?? ''),
        row.source_observed_at === null || row.source_observed_at === undefined ? null : Number(row.source_observed_at),
        row.generation_index === null || row.generation_index === undefined ? null : Number(row.generation_index),
        String(row.legacy_event_key ?? ''),
        String(row.account_id ?? ''),
        String(row.account_email ?? ''),
        String(row.account_email_lower ?? ''),
        String(row.account_confidence ?? ''),
        String(row.account_type ?? ''),
        String(row.project_id ?? ''),
        String(row.env_kind ?? 'local'),
        String(row.env_id ?? 'local'),
        String(row.env_label ?? ''),
        String(row.trajectory_id ?? ''),
        String(row.execution ?? ''),
        String(row.model ?? ''),
        String(row.thinking_effort ?? ''),
        Number(row.input_tokens ?? 0),
        Number(row.output_tokens ?? 0),
        Number(row.cached_tokens ?? 0),
        Number(row.cache_write_tokens ?? 0),
        Number(row.total_tokens ?? 0),
        row.streaming_duration_seconds === null || row.streaming_duration_seconds === undefined
          ? null
          : Number(row.streaming_duration_seconds),
        row.ttft_seconds === null || row.ttft_seconds === undefined ? null : Number(row.ttft_seconds),
        row.turn_index === null || row.turn_index === undefined ? null : Number(row.turn_index),
        row.turn_active_seconds === null || row.turn_active_seconds === undefined
          ? null
          : Number(row.turn_active_seconds),
        row.turn_tool_calls === null || row.turn_tool_calls === undefined ? null : Number(row.turn_tool_calls),
        String(row.db_file ?? ''),
        String(row.ingested_at ?? ''),
        Number(row.observed_at ?? 0),
        Number(row.created_seq ?? 0),
        Number(row.updated_seq ?? 0),
        Number(row.is_synthetic ?? 0) === 1 ? 1 : 0,
        Number(row.is_superseded ?? 0) === 1 ? 1 : 0,
        row.extra_json === null || row.extra_json === undefined ? null : String(row.extra_json),
      ]);
    }
  } else if (hasTable(db, 'events')) {
    const eventCols = getColumnSet(db, 'events');
    const hasObservedAt = eventCols.has('observed_at');
    const hasSeqCols = eventCols.has('created_seq') && eventCols.has('updated_seq');
    const revisionBounds = !hasSeqCols ? getRevisionBoundsMap(db) : null;
    const selectSql = `SELECT event_key, timestamp, account_id, model, payload, ${
      hasObservedAt ? 'observed_at' : '0 AS observed_at'
    }, ${hasSeqCols ? 'created_seq, updated_seq' : '0 AS created_seq, 0 AS updated_seq'} FROM events ORDER BY event_key ASC`;
    for (const row of db.prepare(selectSql).iterate() as Iterable<Record<string, unknown>>) {
      const merged = normalizeV2EventRowForV3(row);
      const eventKey = merged.event_key!;
      const bounds = revisionBounds?.get(eventKey);
      const createdSeq = Number(row.created_seq ?? 0) || (bounds?.minSeq ?? 0);
      const updatedSeq = Number(row.updated_seq ?? 0) || (bounds?.maxSeq ?? 0);
      const p = ledgerEventToV3BindParams(merged, {
        observedAt: Number(row.observed_at ?? 0),
        createdSeq,
        updatedSeq,
        isSuperseded: supersededKeys.has(eventKey) ? 1 : 0,
      });
      writeLine(p);
    }
  }

  writeLine(['SECTION', 'event_revisions']);
  writeLine(['watermark', hasTable(db, 'event_revisions') ? getEventRevisionSequenceWatermark(db) : 0]);
  if (hasTable(db, 'event_revisions')) {
    for (const row of db
      .prepare('SELECT seq, event_key, timestamp, payload FROM event_revisions ORDER BY seq ASC')
      .iterate() as Iterable<Record<string, unknown>>) {
      writeLine([
        Number(row.seq ?? 0),
        String(row.event_key ?? ''),
        Number(row.timestamp ?? 0),
        String(row.payload ?? '{}'),
      ]);
    }
  }

  writeLine(['SECTION', 'rate_locks']);
  if (hasTable(db, 'rate_locks')) {
    const hasProfiles = hasRateProfilesTable(db);
    const joinProfiles = rateProfilesLeftJoinSql('l', 'rp', hasProfiles);
    const priceExpr = resolvedRatePriceExpr('l', 'rp', hasProfiles);
    for (const row of db
      .prepare(
        `SELECT l.event_key, ${priceExpr} AS unit_price, l.usd FROM rate_locks l ${joinProfiles} ORDER BY l.event_key ASC`,
      )
      .iterate() as Iterable<Record<string, unknown>>) {
      writeLine([String(row.event_key ?? ''), String(row.unit_price ?? ''), formatFloat(row.usd, 8)]);
    }
  }

  writeLine(['SECTION', 'rate_changes']);
  if (hasTable(db, 'rate_changes')) {
    for (const row of db
      .prepare('SELECT version, min_event_seq FROM rate_changes ORDER BY version ASC')
      .iterate() as Iterable<Record<string, unknown>>) {
      writeLine([Number(row.version ?? 0), Number(row.min_event_seq ?? 0)]);
    }
  }

  writeLine(['SECTION', 'snapshot_pins']);
  if (hasTable(db, 'snapshot_pins')) {
    for (const row of db
      .prepare('SELECT snapshot_id, revision, expires FROM snapshot_pins ORDER BY snapshot_id ASC')
      .iterate() as Iterable<Record<string, unknown>>) {
      writeLine([String(row.snapshot_id ?? ''), Number(row.revision ?? 0), Number(row.expires ?? 0)]);
    }
  }

  writeLine(['SECTION', 'ledger_maintenance']);
  if (hasTable(db, 'ledger_maintenance')) {
    for (const row of db.prepare('SELECT key, last_run FROM ledger_maintenance ORDER BY key ASC').iterate() as Iterable<
      Record<string, unknown>
    >) {
      writeLine([String(row.key ?? ''), Number(row.last_run ?? 0)]);
    }
  }

  writeLine(['SECTION', 'ledger_meta']);
  if (hasTable(db, 'ledger_meta')) {
    for (const row of db
      .prepare(
        "SELECT key, value FROM ledger_meta WHERE key NOT LIKE 'event_index_%' AND key NOT IN ('ledger_instance_id', 'ledger_v3_migrated_at') ORDER BY key ASC",
      )
      .iterate() as Iterable<Record<string, unknown>>) {
      writeLine([String(row.key ?? ''), String(row.value ?? '')]);
    }
  }

  writeLine(['SECTION', 'event_aliases']);
  if (hasAliases) {
    for (const row of db
      .prepare('SELECT legacy_key, event_key FROM event_aliases WHERE legacy_key <> event_key ORDER BY legacy_key ASC')
      .iterate() as Iterable<Record<string, unknown>>) {
      writeLine([String(row.legacy_key ?? ''), String(row.event_key ?? '')]);
    }
  }

  writeLine(['SECTION', 'event_alias_sequences']);
  const aliasSeqEntries = [...getNormalizedAliasSequenceMap(db).entries()].sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
  );
  for (const [legacyKey, createdSeq] of aliasSeqEntries) {
    writeLine([legacyKey, createdSeq]);
  }

  writeLine(['SECTION', 'sync_receipts']);
  if (hasTable(db, 'sync_receipts')) {
    const cols = getColumnSet(db, 'sync_receipts');
    const sql = `SELECT source_id, environment_id, cursor_offset, step_offset, last_modified_sec, step_count, committed_at, ${
      cols.has('incomplete') ? 'incomplete' : '0 AS incomplete'
    }, ${cols.has('unresolved_ts_offset') ? 'unresolved_ts_offset' : '-1 AS unresolved_ts_offset'} FROM sync_receipts ORDER BY source_id ASC`;
    for (const row of db.prepare(sql).iterate() as Iterable<Record<string, unknown>>) {
      writeLine([
        String(row.source_id ?? ''),
        String(row.environment_id ?? 'local'),
        Number(row.cursor_offset ?? 0),
        Number(row.step_offset ?? 0),
        formatFloat(row.last_modified_sec, 4),
        Number(row.step_count ?? 0),
        Number(row.committed_at ?? 0),
        Number(row.incomplete ?? 0),
        Number(row.unresolved_ts_offset ?? -1),
      ]);
    }
  }

  writeLine(['SECTION', 'sync_receipts_by_env']);
  if (hasTable(db, 'sync_receipts_by_env')) {
    for (const row of db
      .prepare(
        'SELECT environment_id, source_id, cursor_offset, step_offset, last_modified_sec, step_count, committed_at, incomplete, unresolved_ts_offset FROM sync_receipts_by_env ORDER BY environment_id ASC, source_id ASC',
      )
      .iterate() as Iterable<Record<string, unknown>>) {
      writeLine([
        String(row.environment_id ?? 'local'),
        String(row.source_id ?? ''),
        Number(row.cursor_offset ?? 0),
        Number(row.step_offset ?? 0),
        formatFloat(row.last_modified_sec, 4),
        Number(row.step_count ?? 0),
        Number(row.committed_at ?? 0),
        Number(row.incomplete ?? 0),
        Number(row.unresolved_ts_offset ?? -1),
      ]);
    }
  }

  writeLine(['SECTION', 'local_source_receipts']);
  if (hasTable(db, 'local_source_receipts')) {
    for (const row of db
      .prepare(
        'SELECT source_id, mtime_ms, size, wal_mtime_ms, wal_size, projection_version, committed_at FROM local_source_receipts ORDER BY source_id ASC',
      )
      .iterate() as Iterable<Record<string, unknown>>) {
      writeLine([
        String(row.source_id ?? ''),
        formatFloat(row.mtime_ms, 3),
        Number(row.size ?? 0),
        formatFloat(row.wal_mtime_ms, 3),
        Number(row.wal_size ?? 0),
        Number(row.projection_version ?? 0),
        Number(row.committed_at ?? 0),
      ]);
    }
  }

  writeLine(['SECTION', 'quota_cycle_snapshots']);
  if (hasTable(db, 'quota_cycle_snapshots')) {
    for (const row of db.prepare('SELECT * FROM quota_cycle_snapshots ORDER BY snapshot_key ASC').iterate() as Iterable<
      Record<string, unknown>
    >) {
      writeLine([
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
        formatFloat(row.min_remaining_pct, 6),
        formatFloat(row.latest_remaining_pct, 6),
        formatFloat(row.max_used_pct, 6),
        Number(row.first_observed_at ?? 0),
        Number(row.last_observed_at ?? 0),
        Number(row.peak_observed_at ?? 0),
        Number(row.observation_count ?? 1),
        String(row.source ?? 'live'),
      ]);
    }
  }

  writeLine(['SECTION', 'quota_cycle_snapshot_observations']);
  if (hasTable(db, 'quota_cycle_snapshot_observations')) {
    const obsCols = getColumnSet(db, 'quota_cycle_snapshot_observations');
    const optObsCol = (name: string): string => (obsCols.has(name) ? name : `NULL AS ${name}`);
    const obsSql = `SELECT snapshot_key, observed_at, remaining_pct, ${optObsCol('subscription_tier')}, ${optObsCol(
      'environment_kind',
    )}, ${optObsCol('environment_id')}, ${optObsCol('pool_display_name')}, ${optObsCol('is_standalone')}, ${optObsCol(
      'included_subfamilies',
    )}, ${optObsCol('excluded_subfamilies')}, ${optObsCol('cycle_start_sec')}, ${optObsCol('cycle_reset_sec')}, ${
      obsCols.has('has_meta') ? 'has_meta' : '0 AS has_meta'
    } FROM quota_cycle_snapshot_observations ORDER BY snapshot_key ASC, observed_at ASC`;
    for (const row of db.prepare(obsSql).iterate() as Iterable<Record<string, unknown>>) {
      writeLine([
        String(row.snapshot_key ?? ''),
        Number(row.observed_at ?? 0),
        formatFloat(row.remaining_pct, 6),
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
      ]);
    }
  }

  writeLine(['SECTION', 'quota_cycle_snapshot_legacy_bounds']);
  if (hasTable(db, 'quota_cycle_snapshot_legacy_bounds')) {
    for (const row of db
      .prepare(
        'SELECT snapshot_key, legacy_first_observed_at, legacy_last_observed_at FROM quota_cycle_snapshot_legacy_bounds ORDER BY snapshot_key ASC',
      )
      .iterate() as Iterable<Record<string, unknown>>) {
      writeLine([
        String(row.snapshot_key ?? ''),
        Number(row.legacy_first_observed_at ?? 0),
        Number(row.legacy_last_observed_at ?? 0),
      ]);
    }
  }

  return hash.digest('hex');
}
