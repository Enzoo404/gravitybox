import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { LedgerVerificationSnapshot } from './ledger-compact-backup.js';
import {
  hasV3EventsTable,
  ledgerEventToV3BindParams,
  normalizeV2EventRowForV3,
  validateV2EventPayloadNumbers,
} from './ledger-schema-v3.js';
import { hasRateProfilesTable, hasTable, rateProfilesLeftJoinSql, resolvedRatePriceExpr } from './ledger-storage.js';

export interface ParityFingerprint {
  instanceId: string | null;
  snapshot: LedgerVerificationSnapshot;
  tableCounts: Record<string, number>;
  businessDigest: string;
}

export const KNOWN_V2_LEDGER_TABLES = new Set<string>([
  'events', 'event_index', 'event_revisions', 'rate_profiles', 'rate_locks', 'event_aliases',
  'event_alias_sequences', 'rate_changes', 'snapshot_pins', 'ledger_maintenance', 'ledger_meta',
  'sync_receipts', 'sync_receipts_by_env', 'local_source_receipts', 'quota_cycle_snapshots',
  'quota_cycle_snapshot_observations', 'quota_cycle_snapshot_legacy_bounds',
]);

export const KNOWN_V2_TABLE_COLUMNS: Record<string, ReadonlySet<string>> = {
  events: new Set(['event_key', 'timestamp', 'account_id', 'model', 'payload', 'observed_at', 'created_seq', 'updated_seq']),
  event_revisions: new Set(['seq', 'event_key', 'timestamp', 'payload']),
  rate_profiles: new Set(['ref', 'unit_price']),
  rate_locks: new Set(['event_key', 'unit_price', 'usd']),
  event_aliases: new Set(['legacy_key', 'event_key', 'created_seq']),
  event_alias_sequences: new Set(['legacy_key', 'created_seq']),
  rate_changes: new Set(['version', 'min_event_seq']),
  snapshot_pins: new Set(['snapshot_id', 'revision', 'expires']),
  ledger_maintenance: new Set(['key', 'last_run']),
  ledger_meta: new Set(['key', 'value']),
  sync_receipts: new Set(['source_id', 'environment_id', 'cursor_offset', 'step_offset', 'last_modified_sec', 'step_count', 'committed_at', 'incomplete', 'unresolved_ts_offset']),
  sync_receipts_by_env: new Set(['environment_id', 'source_id', 'cursor_offset', 'step_offset', 'last_modified_sec', 'step_count', 'committed_at', 'incomplete', 'unresolved_ts_offset']),
  local_source_receipts: new Set(['source_id', 'mtime_ms', 'size', 'wal_mtime_ms', 'wal_size', 'projection_version', 'committed_at']),
  quota_cycle_snapshots: new Set(['snapshot_key', 'account_id', 'account_email', 'account_email_lower', 'subscription_tier', 'environment_kind', 'environment_id', 'pool_key', 'pool_display_name', 'is_standalone', 'included_subfamilies', 'excluded_subfamilies', 'window_kind', 'cycle_start_sec', 'cycle_reset_sec', 'cycle_bucket_sec', 'min_remaining_pct', 'latest_remaining_pct', 'max_used_pct', 'first_observed_at', 'last_observed_at', 'peak_observed_at', 'observation_count', 'source']),
  quota_cycle_snapshot_observations: new Set(['snapshot_key', 'observed_at', 'remaining_pct', 'subscription_tier', 'environment_kind', 'environment_id', 'pool_display_name', 'is_standalone', 'included_subfamilies', 'excluded_subfamilies', 'cycle_start_sec', 'cycle_reset_sec', 'has_meta']),
  quota_cycle_snapshot_legacy_bounds: new Set(['snapshot_key', 'legacy_first_observed_at', 'legacy_last_observed_at']),
};

/**
 * Rejects non-standard v2 inputs before migration or swap so unknown tables, unexpected columns,
 * or malformed JSON event payloads are never silently dropped or zeroed out.
 * Returns non-fatal diagnostic notices (e.g. corrupt historical revision JSON preserved verbatim).
 */
export function validateV2SourceForMigration(db: DatabaseSync): string[] {
  const diagnostics: string[] = [];
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name ASC")
    .all() as Array<{ name?: unknown }>;
  const tableNames = tables.map((row) => String(row.name ?? '')).filter((name) => name && !name.startsWith('sqlite_'));
  const unexpectedTables = tableNames.filter((name) => !KNOWN_V2_LEDGER_TABLES.has(name));
  if (unexpectedTables.length > 0) {
    throw new Error(`Unsupported v2 ledger contains unexpected tables: ${unexpectedTables.join(', ')}`);
  }

  for (const tableName of tableNames) {
    const allowedCols = KNOWN_V2_TABLE_COLUMNS[tableName];
    if (!allowedCols) continue;
    const actualCols = getColumnSet(db, tableName);
    const unexpectedCols = [...actualCols].filter((col) => !allowedCols.has(col)).sort();
    if (unexpectedCols.length > 0) {
      throw new Error(`Unsupported v2 ledger table "${tableName}" contains unexpected columns: ${unexpectedCols.join(', ')}`);
    }
  }

  if (hasTable(db, 'events')) {
    for (const row of db.prepare('SELECT event_key, timestamp, payload FROM events').iterate() as Iterable<{
      event_key?: unknown;
      timestamp?: unknown;
      payload?: unknown;
    }>) {
      const eventKey = String(row.event_key ?? '');
      if (typeof row.payload !== 'string') {
        throw new Error(`Unsupported v2 ledger event payload type for key=${eventKey || '(empty)'}`);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.payload);
      } catch {
        throw new Error(`Corrupt v2 ledger event payload JSON for key=${eventKey || '(empty)'}`);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`Unsupported v2 ledger event payload shape (expected JSON object) for key=${eventKey || '(empty)'}`);
      }
      validateV2EventPayloadNumbers(parsed as Record<string, unknown>, row.timestamp, eventKey);
    }
  }

  if (hasTable(db, 'event_revisions')) {
    let invalidRevisionCount = 0;
    for (const row of db.prepare('SELECT payload FROM event_revisions').iterate() as Iterable<{ payload?: unknown }>) {
      if (typeof row.payload !== 'string') {
        invalidRevisionCount += 1;
        continue;
      }
      try {
        const parsed = JSON.parse(row.payload) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) invalidRevisionCount += 1;
      } catch {
        invalidRevisionCount += 1;
      }
    }
    if (invalidRevisionCount > 0) {
      diagnostics.push(
        `event_revisions contains ${invalidRevisionCount} non-JSON-object payload row(s); preserved verbatim during v2->v3 migration`,
      );
    }
  }

  return diagnostics;
}

export const SECONDARY_COUNT_TABLES = [
  'event_revisions',
  'event_aliases',
  'event_alias_sequences',
  'rate_locks',
  'rate_changes',
  'snapshot_pins',
  'sync_receipts',
  'sync_receipts_by_env',
  'local_source_receipts',
  'quota_cycle_snapshots',
  'quota_cycle_snapshot_observations',
  'quota_cycle_snapshot_legacy_bounds',
] as const;

const PENDING_UPDATE_TX_MAX_AGE_MS = 24 * 3600 * 1000;
const UNCONFIRMED_MAC_UPDATE_PHASES = new Set(['staged', 'installing', 'installed', 'launching', 'pending']);

function getColumnSet(db: DatabaseSync, tableName: string): Set<string> {
  if (!hasTable(db, tableName)) return new Set();
  return new Set(
    (db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: unknown }>).map((c) => String(c.name ?? '')),
  );
}

function getNormalizedAliasSequenceMap(db: DatabaseSync): Map<string, number> {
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

export function captureUnifiedVerificationSnapshot(db: DatabaseSync): LedgerVerificationSnapshot {
  const isV3 = hasV3EventsTable(db);
  const hasAliases = hasTable(db, 'event_aliases');
  const hasRateLocks = hasTable(db, 'rate_locks');
  const hasRevisions = hasTable(db, 'event_revisions');
  const hasProfiles = hasRateProfilesTable(db);
  const aliasJoin = hasAliases
    ? 'LEFT JOIN event_aliases a ON a.legacy_key = e.event_key AND a.legacy_key <> a.event_key'
    : '';
  const aliasWhere = hasAliases ? 'WHERE a.legacy_key IS NULL' : '';

  const totalEventsRows = Number(db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n ?? 0);
  const evRow = isV3
    ? (db
        .prepare(
          `SELECT COUNT(*) AS cnt,
                  COALESCE(SUM(e.input_tokens), 0) AS in_tok,
                  COALESCE(SUM(e.output_tokens), 0) AS out_tok,
                  COALESCE(SUM(e.cached_tokens), 0) AS ca_tok,
                  COALESCE(SUM(e.cache_write_tokens), 0) AS cw_tok,
                  COALESCE(SUM(e.total_tokens), 0) AS tot_tok
           FROM events e
           ${aliasJoin}
           ${aliasWhere}`,
        )
        .get() as Record<string, unknown>)
    : (db
        .prepare(
          `SELECT COUNT(*) AS cnt,
                  COALESCE(SUM(CAST(json_extract(e.payload, '$.input_tokens') AS INTEGER)), 0) AS in_tok,
                  COALESCE(SUM(CAST(json_extract(e.payload, '$.output_tokens') AS INTEGER)), 0) AS out_tok,
                  COALESCE(SUM(CAST(json_extract(e.payload, '$.cached_tokens') AS INTEGER)), 0) AS ca_tok,
                  COALESCE(SUM(MAX(0, COALESCE(CAST(json_extract(e.payload, '$.cache_write_tokens') AS INTEGER), 0))), 0) AS cw_tok,
                  COALESCE(SUM(CASE
                    WHEN json_extract(e.payload, '$.total_tokens') IS NOT NULL
                      THEN CAST(json_extract(e.payload, '$.total_tokens') AS INTEGER)
                    ELSE COALESCE(CAST(json_extract(e.payload, '$.input_tokens') AS INTEGER), 0)
                      + COALESCE(CAST(json_extract(e.payload, '$.output_tokens') AS INTEGER), 0)
                      + COALESCE(CAST(json_extract(e.payload, '$.cached_tokens') AS INTEGER), 0)
                      + MAX(0, COALESCE(CAST(json_extract(e.payload, '$.cache_write_tokens') AS INTEGER), 0))
                  END), 0) AS tot_tok
           FROM events e
           ${aliasJoin}
           ${aliasWhere}`,
        )
        .get() as Record<string, unknown>);

  let activeLockedCount = 0;
  let activeLockedUsd = 0;
  let unmatchedReceiptCount = 0;
  let unmatchedReceiptUsd = 0;
  if (hasRateLocks) {
    const joinProfiles = rateProfilesLeftJoinSql('l', 'rp', hasProfiles);
    const priceExpr = resolvedRatePriceExpr('l', 'rp', hasProfiles);
    const lockRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt, COALESCE(SUM(l.usd), 0) AS usd
         FROM events e
         ${aliasJoin}
         JOIN rate_locks l ON l.event_key = e.event_key
         ${joinProfiles}
         ${aliasWhere ? `${aliasWhere} AND` : 'WHERE'} ${priceExpr} IS NOT NULL`,
      )
      .get() as { cnt?: unknown; usd?: unknown };
    activeLockedCount = Number(lockRow?.cnt ?? 0);
    activeLockedUsd = Number(lockRow?.usd ?? 0);

    const unmatchedRow = db
      .prepare(
        hasAliases
          ? 'SELECT COUNT(*) AS cnt, COALESCE(SUM(l.usd), 0) AS usd FROM rate_locks l LEFT JOIN events e ON e.event_key = l.event_key LEFT JOIN event_aliases a ON a.legacy_key = l.event_key AND a.legacy_key <> a.event_key WHERE e.event_key IS NULL AND a.legacy_key IS NULL'
          : 'SELECT COUNT(*) AS cnt, COALESCE(SUM(l.usd), 0) AS usd FROM rate_locks l LEFT JOIN events e ON e.event_key = l.event_key WHERE e.event_key IS NULL',
      )
      .get() as { cnt?: unknown; usd?: unknown };
    unmatchedReceiptCount = Number(unmatchedRow?.cnt ?? 0);
    unmatchedReceiptUsd = Number(unmatchedRow?.usd ?? 0);
  }

  const maxSeq = hasRevisions
    ? Number(db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM event_revisions').get()?.n ?? 0)
    : 0;

  return {
    activeEventCount: Number(evRow?.cnt ?? 0),
    totalEventsRows,
    totalInputTokens: Number(evRow?.in_tok ?? 0),
    totalOutputTokens: Number(evRow?.out_tok ?? 0),
    totalCachedTokens: Number(evRow?.ca_tok ?? 0),
    totalCacheWriteTokens: Number(evRow?.cw_tok ?? 0),
    totalTokens: Number(evRow?.tot_tok ?? 0),
    activeLockedCount,
    activeLockedUsd,
    unmatchedReceiptCount,
    unmatchedReceiptUsd,
    maxSeq,
  };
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
    const row = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'event_revisions'").get() as { seq?: unknown } | undefined;
    const seqVal = Number(row?.seq ?? 0);
    if (Number.isFinite(seqVal) && seqVal > watermark) watermark = seqVal;
  }
  if (hasTable(db, 'event_revisions')) {
    const maxRow = db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM event_revisions').get() as { max_seq?: unknown } | undefined;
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
  // Treat an absent v2 event_revisions table identically to an empty v3 table with watermark 0.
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
    for (const row of db
      .prepare('SELECT key, last_run FROM ledger_maintenance ORDER BY key ASC')
      .iterate() as Iterable<Record<string, unknown>>) {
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
    for (const row of db
      .prepare('SELECT * FROM quota_cycle_snapshots ORDER BY snapshot_key ASC')
      .iterate() as Iterable<Record<string, unknown>>) {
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

export function captureParityFingerprint(db: DatabaseSync): ParityFingerprint {
  let instanceId: string | null = null;
  if (hasTable(db, 'ledger_meta')) {
    const row = db.prepare("SELECT value FROM ledger_meta WHERE key = 'ledger_instance_id'").get() as
      | { value?: unknown }
      | undefined;
    if (typeof row?.value === 'string' && row.value.length > 0) instanceId = row.value;
  }
  const tableCounts: Record<string, number> = {};
  for (const tableName of SECONDARY_COUNT_TABLES) {
    if (tableName === 'event_alias_sequences') {
      tableCounts[tableName] = getNormalizedAliasSequenceMap(db).size;
      continue;
    }
    if (tableName === 'event_aliases') {
      tableCounts[tableName] = hasTable(db, 'event_aliases')
        ? Number(db.prepare('SELECT COUNT(*) AS n FROM event_aliases WHERE legacy_key <> event_key').get()?.n ?? 0)
        : 0;
      continue;
    }
    tableCounts[tableName] = hasTable(db, tableName)
      ? Number(db.prepare(`SELECT COUNT(*) AS n FROM ${tableName}`).get()?.n ?? 0)
      : 0;
  }
  return {
    instanceId,
    snapshot: captureUnifiedVerificationSnapshot(db),
    tableCounts,
    businessDigest: computeLedgerBusinessDigest(db),
  };
}

export function isValidParityFingerprint(value: unknown): value is ParityFingerprint {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const fp = value as Partial<ParityFingerprint>;
  if (typeof fp.businessDigest !== 'string' || !/^[0-9a-f]{64}$/i.test(fp.businessDigest)) return false;
  if (!fp.snapshot || typeof fp.snapshot !== 'object') return false;
  if (!fp.tableCounts || typeof fp.tableCounts !== 'object') return false;
  if (typeof fp.snapshot.totalEventsRows !== 'number' || typeof fp.snapshot.activeEventCount !== 'number') return false;
  return true;
}

export function diffParityFingerprints(before: ParityFingerprint, after: ParityFingerprint): string[] {
  const diffs: string[] = [];
  if (before.instanceId && before.instanceId !== after.instanceId) {
    diffs.push(`instanceId: before=${before.instanceId} after=${after.instanceId}`);
  }
  const exactKeys: Array<keyof LedgerVerificationSnapshot> = [
    'activeEventCount',
    'totalEventsRows',
    'totalInputTokens',
    'totalOutputTokens',
    'totalCachedTokens',
    'totalCacheWriteTokens',
    'totalTokens',
    'activeLockedCount',
    'unmatchedReceiptCount',
    'maxSeq',
  ];
  for (const key of exactKeys) {
    if (before.snapshot[key] !== after.snapshot[key]) {
      diffs.push(`${key}: before=${before.snapshot[key]} after=${after.snapshot[key]}`);
    }
  }
  for (const key of ['activeLockedUsd', 'unmatchedReceiptUsd'] as const) {
    if (Math.abs(before.snapshot[key] - after.snapshot[key]) > 1e-6) {
      diffs.push(`${key}: before=${before.snapshot[key]} after=${after.snapshot[key]}`);
    }
  }
  for (const tableName of SECONDARY_COUNT_TABLES) {
    if ((before.tableCounts[tableName] ?? 0) !== (after.tableCounts[tableName] ?? 0)) {
      diffs.push(`table[${tableName}]: before=${before.tableCounts[tableName]} after=${after.tableCounts[tableName]}`);
    }
  }
  if (before.businessDigest !== after.businessDigest) {
    diffs.push(
      `businessDigest: before=${before.businessDigest.slice(0, 12)} after=${after.businessDigest.slice(0, 12)}`,
    );
  }
  return diffs;
}

/**
 * Checks whether an unconfirmed application update transaction is active in `stateDir`
 * (macOS `updates/transactions/install-* /install-receipt.json` or Windows `update-pending.json`
 * / `staged_relaunch` result). While an update has not yet been confirmed, irreversible v2 -> v3
 * ledger migration is deferred so an automatic rollback to v1.4.2 retains full v2 readability.
 */
export function hasPendingAppUpdateTransaction(stateDir: string, nowMs = Date.now()): boolean {
  if (!stateDir || !existsSync(stateDir)) return false;

  const winPending = join(stateDir, 'update-pending.json');
  if (existsSync(winPending)) {
    try {
      const st = statSync(winPending);
      if (nowMs - st.mtimeMs <= PENDING_UPDATE_TX_MAX_AGE_MS) {
        return true;
      }
    } catch {
      return true;
    }
  }

  const winLastResult = join(stateDir, 'update-last-result.json');
  if (existsSync(winLastResult)) {
    try {
      const parsed = JSON.parse(readFileSync(winLastResult, 'utf8')) as { status?: unknown };
      if (parsed?.status === 'staged_relaunch') {
        const st = statSync(winLastResult);
        if (nowMs - st.mtimeMs <= PENDING_UPDATE_TX_MAX_AGE_MS) {
          return true;
        }
      }
    } catch {
      // ignore unreadable result file
    }
  }

  const macTxRoot = join(stateDir, 'updates', 'transactions');
  if (existsSync(macTxRoot)) {
    try {
      for (const entry of readdirSync(macTxRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith('install-')) continue;
        const receiptPath = join(macTxRoot, entry.name, 'install-receipt.json');
        if (!existsSync(receiptPath)) continue;
        try {
          const st = statSync(receiptPath);
          if (nowMs - st.mtimeMs > PENDING_UPDATE_TX_MAX_AGE_MS) continue;
          const parsed = JSON.parse(readFileSync(receiptPath, 'utf8')) as { phase?: unknown };
          const phase = typeof parsed?.phase === 'string' ? parsed.phase.trim().toLowerCase() : '';
          if (phase && UNCONFIRMED_MAC_UPDATE_PHASES.has(phase)) {
            return true;
          }
        } catch {
          // ignore malformed receipt
        }
      }
    } catch {
      // ignore directory read errors
    }
  }

  return false;
}
