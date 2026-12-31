import type { DatabaseSync } from 'node:sqlite';
import { normalizeThinkingEffort } from '../model-identity.js';
import { type LedgerEvent, normalizeEventEnvironment } from '../usage-types.js';

export const V3_RATE_PROFILES_TABLE_SQL =
  'CREATE TABLE IF NOT EXISTS rate_profiles(ref TEXT PRIMARY KEY, unit_price TEXT NOT NULL UNIQUE) WITHOUT ROWID;';
export const V3_RATE_LOCKS_TABLE_SQL =
  'CREATE TABLE IF NOT EXISTS rate_locks(event_key TEXT PRIMARY KEY, unit_price TEXT NOT NULL, usd REAL NOT NULL) WITHOUT ROWID;';
export const V3_EVENT_ALIASES_TABLE_SQL =
  'CREATE TABLE IF NOT EXISTS event_aliases(legacy_key TEXT PRIMARY KEY, event_key TEXT NOT NULL) WITHOUT ROWID;';
export const V3_EVENT_ALIAS_SEQUENCES_TABLE_SQL =
  'CREATE TABLE IF NOT EXISTS event_alias_sequences(legacy_key TEXT PRIMARY KEY, created_seq INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;';

export const LEDGER_SCHEMA_VERSION_V2 = 2;
export const LEDGER_SCHEMA_VERSION_V3 = 3;

export const V3_EVENTS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS events(
  event_key TEXT PRIMARY KEY,
  timestamp INTEGER NOT NULL,
  timestamp_kind TEXT NOT NULL DEFAULT '',
  source_id TEXT NOT NULL DEFAULT '',
  source_observed_at REAL,
  generation_index INTEGER,
  legacy_event_key TEXT NOT NULL DEFAULT '',
  account_id TEXT NOT NULL DEFAULT '',
  account_email TEXT NOT NULL DEFAULT '',
  account_email_lower TEXT NOT NULL DEFAULT '',
  account_confidence TEXT NOT NULL DEFAULT '',
  account_type TEXT NOT NULL DEFAULT '',
  project_id TEXT NOT NULL DEFAULT '',
  env_kind TEXT NOT NULL DEFAULT 'local',
  env_id TEXT NOT NULL DEFAULT 'local',
  env_label TEXT NOT NULL DEFAULT '',
  trajectory_id TEXT NOT NULL DEFAULT '',
  execution TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL,
  thinking_effort TEXT NOT NULL DEFAULT '',
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  streaming_duration_seconds REAL,
  ttft_seconds REAL,
  turn_index INTEGER,
  turn_active_seconds REAL,
  turn_tool_calls INTEGER,
  db_file TEXT NOT NULL DEFAULT '',
  ingested_at TEXT NOT NULL DEFAULT '',
  observed_at REAL NOT NULL DEFAULT 0,
  created_seq INTEGER NOT NULL DEFAULT 0,
  updated_seq INTEGER NOT NULL DEFAULT 0,
  is_synthetic INTEGER NOT NULL DEFAULT 0,
  is_superseded INTEGER NOT NULL DEFAULT 0,
  extra_json TEXT
);`;

export const V3_SECONDARY_TABLES_SQL: readonly string[] = [
  'CREATE TABLE IF NOT EXISTS event_revisions(seq INTEGER PRIMARY KEY AUTOINCREMENT,event_key TEXT NOT NULL,timestamp INTEGER NOT NULL,payload TEXT NOT NULL);',
  V3_RATE_PROFILES_TABLE_SQL,
  V3_RATE_LOCKS_TABLE_SQL,
  V3_EVENT_ALIASES_TABLE_SQL,
  V3_EVENT_ALIAS_SEQUENCES_TABLE_SQL,
  'CREATE TABLE IF NOT EXISTS rate_changes(version INTEGER PRIMARY KEY,min_event_seq INTEGER NOT NULL);',
  'CREATE TABLE IF NOT EXISTS snapshot_pins(snapshot_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,expires INTEGER NOT NULL);',
  'CREATE TABLE IF NOT EXISTS ledger_maintenance(key TEXT PRIMARY KEY,last_run INTEGER NOT NULL);',
  'CREATE TABLE IF NOT EXISTS ledger_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);',
  "CREATE TABLE IF NOT EXISTS sync_receipts(source_id TEXT PRIMARY KEY, environment_id TEXT NOT NULL DEFAULT 'local', cursor_offset INTEGER NOT NULL DEFAULT 0, step_offset INTEGER NOT NULL DEFAULT 0, last_modified_sec REAL NOT NULL DEFAULT 0, step_count INTEGER NOT NULL DEFAULT 0, committed_at INTEGER NOT NULL DEFAULT 0, incomplete INTEGER NOT NULL DEFAULT 0, unresolved_ts_offset INTEGER NOT NULL DEFAULT -1);",
  'CREATE TABLE IF NOT EXISTS sync_receipts_by_env(environment_id TEXT NOT NULL, source_id TEXT NOT NULL, cursor_offset INTEGER NOT NULL DEFAULT 0, step_offset INTEGER NOT NULL DEFAULT 0, last_modified_sec REAL NOT NULL DEFAULT 0, step_count INTEGER NOT NULL DEFAULT 0, committed_at INTEGER NOT NULL DEFAULT 0, incomplete INTEGER NOT NULL DEFAULT 0, unresolved_ts_offset INTEGER NOT NULL DEFAULT -1, PRIMARY KEY(environment_id, source_id));',
  'CREATE TABLE IF NOT EXISTS local_source_receipts(source_id TEXT PRIMARY KEY, mtime_ms REAL NOT NULL DEFAULT 0, size INTEGER NOT NULL DEFAULT 0, wal_mtime_ms REAL NOT NULL DEFAULT 0, wal_size INTEGER NOT NULL DEFAULT 0, projection_version INTEGER NOT NULL DEFAULT 0, committed_at INTEGER NOT NULL DEFAULT 0);',
  "CREATE TABLE IF NOT EXISTS quota_cycle_snapshots(snapshot_key TEXT PRIMARY KEY, account_id TEXT NOT NULL DEFAULT '', account_email TEXT NOT NULL DEFAULT '', account_email_lower TEXT NOT NULL DEFAULT '', subscription_tier TEXT NOT NULL DEFAULT '', environment_kind TEXT NOT NULL DEFAULT 'local', environment_id TEXT NOT NULL DEFAULT 'local', pool_key TEXT NOT NULL, pool_display_name TEXT NOT NULL DEFAULT '', is_standalone INTEGER NOT NULL DEFAULT 0, included_subfamilies TEXT NOT NULL DEFAULT '[]', excluded_subfamilies TEXT NOT NULL DEFAULT '[]', window_kind TEXT NOT NULL, cycle_start_sec INTEGER NOT NULL, cycle_reset_sec INTEGER NOT NULL, cycle_bucket_sec INTEGER NOT NULL, min_remaining_pct REAL NOT NULL, latest_remaining_pct REAL NOT NULL, max_used_pct REAL NOT NULL, first_observed_at INTEGER NOT NULL, last_observed_at INTEGER NOT NULL, peak_observed_at INTEGER NOT NULL, observation_count INTEGER NOT NULL DEFAULT 1, source TEXT NOT NULL DEFAULT 'live');",
  'CREATE TABLE IF NOT EXISTS quota_cycle_snapshot_observations(snapshot_key TEXT NOT NULL, observed_at INTEGER NOT NULL, remaining_pct REAL NOT NULL, subscription_tier TEXT, environment_kind TEXT, environment_id TEXT, pool_display_name TEXT, is_standalone INTEGER, included_subfamilies TEXT, excluded_subfamilies TEXT, cycle_start_sec INTEGER, cycle_reset_sec INTEGER, has_meta INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(snapshot_key, observed_at));',
  'CREATE TABLE IF NOT EXISTS quota_cycle_snapshot_legacy_bounds(snapshot_key TEXT PRIMARY KEY, legacy_first_observed_at INTEGER NOT NULL, legacy_last_observed_at INTEGER NOT NULL);',
];

export const V3_INDEXES_AND_TRIGGERS_SQL: readonly string[] = [
  'CREATE INDEX IF NOT EXISTS events_active_order ON events(timestamp, updated_seq, event_key) WHERE is_superseded = 0 AND is_synthetic = 0;',
  'CREATE INDEX IF NOT EXISTS events_active_acc_time ON events(account_id, timestamp) WHERE is_superseded = 0 AND is_synthetic = 0;',
  'CREATE INDEX IF NOT EXISTS events_active_email_time ON events(account_email_lower, timestamp) WHERE is_superseded = 0 AND is_synthetic = 0;',
  'CREATE INDEX IF NOT EXISTS events_active_env_time ON events(env_id, timestamp) WHERE is_superseded = 0;',
  'CREATE INDEX IF NOT EXISTS events_active_db_file ON events(db_file, timestamp) WHERE is_superseded = 0 AND is_synthetic = 0;',
  "CREATE INDEX IF NOT EXISTS events_active_traj_time ON events(lower(trajectory_id), timestamp) WHERE is_superseded = 0 AND is_synthetic = 0 AND trajectory_id <> '';",
  'CREATE INDEX IF NOT EXISTS events_active_model_effort_order ON events(model, thinking_effort, timestamp, updated_seq, event_key) WHERE is_superseded = 0 AND is_synthetic = 0;',
  'CREATE INDEX IF NOT EXISTS events_active_conv_identity ON events(db_file, source_id, trajectory_id, env_kind, env_id, env_label) WHERE is_superseded = 0 AND is_synthetic = 0;',
  'CREATE INDEX IF NOT EXISTS events_legacy_key ON events(legacy_event_key);',
  'CREATE INDEX IF NOT EXISTS events_source_gen ON events(source_id, generation_index);',
  'CREATE INDEX IF NOT EXISTS revisions_key ON event_revisions(event_key, seq);',
  'CREATE INDEX IF NOT EXISTS revisions_time_order ON event_revisions(timestamp, seq, event_key);',
  'CREATE INDEX IF NOT EXISTS aliases_event_key ON event_aliases(event_key);',
  'CREATE INDEX IF NOT EXISTS quota_cycle_snapshots_reset ON quota_cycle_snapshots(cycle_reset_sec, pool_key, window_kind);',
  'CREATE INDEX IF NOT EXISTS quota_cycle_snapshots_acc_reset ON quota_cycle_snapshots(account_id, cycle_reset_sec);',
  'CREATE INDEX IF NOT EXISTS quota_cycle_snapshots_email_reset ON quota_cycle_snapshots(account_email_lower, cycle_reset_sec);',
  'CREATE TRIGGER IF NOT EXISTS alias_sequence_on_insert BEFORE INSERT ON event_aliases BEGIN DELETE FROM event_alias_sequences WHERE legacy_key=NEW.legacy_key; END;',
  'CREATE TRIGGER IF NOT EXISTS alias_sequence_on_delete AFTER DELETE ON event_aliases BEGIN DELETE FROM event_alias_sequences WHERE legacy_key=OLD.legacy_key; END;',
  'CREATE TRIGGER IF NOT EXISTS v3_events_superseded_on_alias_insert AFTER INSERT ON event_aliases BEGIN UPDATE events SET is_superseded = 1 WHERE event_key = NEW.legacy_key AND NEW.legacy_key <> NEW.event_key; END;',
  'CREATE TRIGGER IF NOT EXISTS v3_events_superseded_on_alias_delete AFTER DELETE ON event_aliases BEGIN UPDATE events SET is_superseded = 0 WHERE event_key = OLD.legacy_key; END;',
  'CREATE TRIGGER IF NOT EXISTS v3_events_superseded_on_alias_update AFTER UPDATE OF legacy_key, event_key ON event_aliases BEGIN UPDATE events SET is_superseded = 0 WHERE event_key = OLD.legacy_key; UPDATE events SET is_superseded = 1 WHERE event_key = NEW.legacy_key AND NEW.legacy_key <> NEW.event_key; END;',
  'CREATE TRIGGER IF NOT EXISTS v3_events_superseded_on_event_insert AFTER INSERT ON events WHEN NEW.is_superseded = 0 AND EXISTS(SELECT 1 FROM event_aliases WHERE legacy_key = NEW.event_key AND legacy_key <> event_key) BEGIN UPDATE events SET is_superseded = 1 WHERE event_key = NEW.event_key; END;',
];

const V3_EVENT_COLUMN_NAMES = [
  'event_key', 'timestamp', 'timestamp_kind', 'source_id', 'source_observed_at', 'generation_index',
  'legacy_event_key', 'account_id', 'account_email', 'account_email_lower', 'account_confidence',
  'account_type', 'project_id', 'env_kind', 'env_id', 'env_label', 'trajectory_id', 'execution',
  'model', 'thinking_effort', 'input_tokens', 'output_tokens', 'cached_tokens', 'cache_write_tokens',
  'total_tokens', 'streaming_duration_seconds', 'ttft_seconds', 'turn_index', 'turn_active_seconds',
  'turn_tool_calls', 'db_file', 'ingested_at', 'observed_at', 'created_seq', 'updated_seq',
  'is_synthetic', 'is_superseded', 'extra_json',
] as const;

export const V3_EVENTS_COLUMNS_SQL = V3_EVENT_COLUMN_NAMES.join(',');

const V3_SELECT_EVENT_COL_NAMES = V3_EVENT_COLUMN_NAMES.filter(
  (col) => col !== 'account_email_lower' && col !== 'is_synthetic' && col !== 'is_superseded',
);

export const V3_EVENTS_SELECT_EVENT_COLS = (alias: string): string =>
  V3_SELECT_EVENT_COL_NAMES.map((col) => `${alias}.${col}`).join(', ');

export const V3_UPSERT_EVENT_SQL = `INSERT INTO events(${V3_EVENTS_COLUMNS_SQL})
VALUES(${new Array(38).fill('?').join(',')})
ON CONFLICT(event_key) DO UPDATE SET
  timestamp=excluded.timestamp,
  timestamp_kind=excluded.timestamp_kind,
  source_id=excluded.source_id,
  source_observed_at=excluded.source_observed_at,
  generation_index=excluded.generation_index,
  legacy_event_key=excluded.legacy_event_key,
  account_id=excluded.account_id,
  account_email=excluded.account_email,
  account_email_lower=excluded.account_email_lower,
  account_confidence=excluded.account_confidence,
  account_type=excluded.account_type,
  project_id=excluded.project_id,
  env_kind=excluded.env_kind,
  env_id=excluded.env_id,
  env_label=excluded.env_label,
  trajectory_id=excluded.trajectory_id,
  execution=excluded.execution,
  model=excluded.model,
  thinking_effort=excluded.thinking_effort,
  input_tokens=excluded.input_tokens,
  output_tokens=excluded.output_tokens,
  cached_tokens=excluded.cached_tokens,
  cache_write_tokens=excluded.cache_write_tokens,
  total_tokens=excluded.total_tokens,
  streaming_duration_seconds=excluded.streaming_duration_seconds,
  ttft_seconds=excluded.ttft_seconds,
  turn_index=excluded.turn_index,
  turn_active_seconds=excluded.turn_active_seconds,
  turn_tool_calls=excluded.turn_tool_calls,
  db_file=excluded.db_file,
  ingested_at=excluded.ingested_at,
  observed_at=MAX(events.observed_at, excluded.observed_at),
  created_seq=CASE WHEN events.created_seq>0 THEN events.created_seq ELSE excluded.created_seq END,
  updated_seq=CASE WHEN excluded.updated_seq>0 THEN excluded.updated_seq ELSE events.updated_seq END,
  is_synthetic=excluded.is_synthetic,
  is_superseded=excluded.is_superseded,
  extra_json=excluded.extra_json`;

const KNOWN_V3_EVENT_KEYS = new Set<string>([
  'event_key',
  'timestamp_seconds',
  'timestamp_kind',
  'source_id',
  'source_observed_at',
  'generation_index',
  'legacy_event_key',
  'account_id',
  'account_email',
  'account_confidence',
  'account_type',
  'project_id',
  'environment_kind',
  'environment_id',
  'environment_label',
  'trajectory_id',
  'execution',
  'model',
  'thinking_effort',
  'input_tokens',
  'output_tokens',
  'cached_tokens',
  'cache_write_tokens',
  'total_tokens',
  'streaming_duration_seconds',
  'ttft_seconds',
  'turn_index',
  'turn_active_seconds',
  'turn_tool_calls',
  'db_file',
  'ingested_at',
]);

export function getLedgerUserVersion(db: DatabaseSync): number {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
}

export function hasV3EventsTable(db: DatabaseSync): boolean {
  try {
    const cols = new Set(
      (db.prepare('PRAGMA table_info(events)').all() as Array<{ name?: unknown }>).map((c) => String(c.name ?? '')),
    );
    return cols.has('is_superseded') && cols.has('is_synthetic') && cols.has('input_tokens') && !cols.has('payload');
  } catch {
    return false;
  }
}

export function createV3BaseTables(db: DatabaseSync): void {
  db.exec([V3_EVENTS_TABLE_SQL, ...V3_SECONDARY_TABLES_SQL].join('\n'));
}

export function createV3IndexesAndTriggers(db: DatabaseSync): void {
  db.exec(V3_INDEXES_AND_TRIGGERS_SQL.join('\n'));
}

function isSyntheticDbFile(dbFile: string): boolean {
  return dbFile === 'recovered_session.db' || dbFile === 'recovered_enterprise_session.db';
}

function toOptionalFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function toOptionalSafeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

export function encodeEventExtraJson(event: LedgerEvent): string | null {
  const rec = event as unknown as Record<string, unknown>;
  let extra: Record<string, unknown> | null = null;
  for (const [key, value] of Object.entries(rec)) {
    if (value === undefined) continue;
    if (KNOWN_V3_EVENT_KEYS.has(key)) continue;
    if (!extra) extra = {};
    extra[key] = value;
  }
  // Preserve explicit local environment fields if caller set non-default shape
  if (
    event.environment_kind !== 'ssh' &&
    (event.environment_kind === 'local' ||
      (typeof event.environment_id === 'string' && event.environment_id.trim() === 'local'))
  ) {
    if (!extra) extra = {};
    if (event.environment_kind === 'local') extra.__explicit_env_kind = 'local';
    if (typeof event.environment_id === 'string' && event.environment_id.trim() === 'local') {
      extra.__explicit_env_id = event.environment_id;
    }
    if (typeof event.environment_label === 'string' && event.environment_label.length > 0) {
      extra.__explicit_env_label = event.environment_label;
    }
  }
  return extra ? JSON.stringify(extra) : null;
}

export type V3EventBindParams = [
  string, // event_key
  number, // timestamp
  string, // timestamp_kind
  string, // source_id
  number | null, // source_observed_at
  number | null, // generation_index
  string, // legacy_event_key
  string, // account_id
  string, // account_email
  string, // account_email_lower
  string, // account_confidence
  string, // account_type
  string, // project_id
  string, // env_kind
  string, // env_id
  string, // env_label
  string, // trajectory_id
  string, // execution
  string, // model
  string, // thinking_effort
  number, // input_tokens
  number, // output_tokens
  number, // cached_tokens
  number, // cache_write_tokens
  number, // total_tokens
  number | null, // streaming_duration_seconds
  number | null, // ttft_seconds
  number | null, // turn_index
  number | null, // turn_active_seconds
  number | null, // turn_tool_calls
  string, // db_file
  string, // ingested_at
  number, // observed_at
  number, // created_seq
  number, // updated_seq
  number, // is_synthetic
  number, // is_superseded
  string | null, // extra_json
];

const FORBIDDEN_EXTRA_JSON_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);

const V2_NON_NEG_TOKEN_FIELDS = [
  'input_tokens',
  'output_tokens',
  'cached_tokens',
  'cache_write_tokens',
  'total_tokens',
] as const;

function parseV2TokenCount(
  value: unknown,
  field: string,
  eventKey: string,
  options?: { clampNegativeToZero?: boolean },
): number {
  if (value === undefined || value === null) return 0;
  let parsed: number | null = null;
  if (typeof value === 'number') {
    parsed = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed) parsed = Number(trimmed);
  }
  if (parsed !== null && Number.isFinite(parsed)) {
    if (parsed >= 0) return parsed;
    if (options?.clampNegativeToZero) return 0;
  }
  throw new Error(
    `Invalid v2 ledger event token field "${field}" for key=${eventKey || '(empty)'}: expected finite non-negative number`,
  );
}

export function validateV2EventPayloadNumbers(
  record: Record<string, unknown>,
  rowTimestamp: unknown,
  eventKey: string,
): void {
  for (const field of V2_NON_NEG_TOKEN_FIELDS) {
    parseV2TokenCount(record[field], field, eventKey, {
      clampNegativeToZero: field === 'cache_write_tokens',
    });
  }
  const resolvedTs = Number(rowTimestamp ?? record.timestamp_seconds ?? 0);
  if (!Number.isFinite(resolvedTs)) {
    throw new Error(`Invalid v2 ledger event timestamp for key=${eventKey || '(empty)'}: expected finite number`);
  }
}

/**
 * 唯一真源：将 v2 `events` 表的原始行（含 JSON `payload`）归一化为待写入 v3 的标准 `LedgerEvent`。
 * 同时供迁移拷贝（`copyEventsTable`）与跨版本业务摘要（`computeLedgerBusinessDigest`）复用，
 * 保证两处字段规整口径 100% 一致。
 */
export function normalizeV2EventRowForV3(row: Record<string, unknown>): LedgerEvent {
  const eventKey = String(row.event_key ?? '');
  let parsedRaw: Partial<LedgerEvent> | null = null;
  try {
    const raw = JSON.parse(String(row.payload ?? '{}'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      parsedRaw = raw as Partial<LedgerEvent>;
    }
  } catch {
    parsedRaw = null;
  }
  const base: Partial<LedgerEvent> = parsedRaw ?? {};
  const inputTokens = parseV2TokenCount(base.input_tokens, 'input_tokens', eventKey);
  const outputTokens = parseV2TokenCount(base.output_tokens, 'output_tokens', eventKey);
  const cachedTokens = parseV2TokenCount(base.cached_tokens, 'cached_tokens', eventKey);
  const cacheWriteTokens = parseV2TokenCount(base.cache_write_tokens, 'cache_write_tokens', eventKey, {
    clampNegativeToZero: true,
  });
  const totalTokens =
    base.total_tokens === undefined || base.total_tokens === null
      ? inputTokens + outputTokens + cachedTokens + cacheWriteTokens
      : parseV2TokenCount(base.total_tokens, 'total_tokens', eventKey);
  const resolvedTimestamp = Number(row.timestamp ?? base.timestamp_seconds ?? 0);
  if (!Number.isFinite(resolvedTimestamp)) {
    throw new Error(`Invalid v2 ledger event timestamp for key=${eventKey || '(empty)'}: expected finite number`);
  }
  const resolvedAccountId =
    typeof base.account_id === 'string'
      ? base.account_id
      : base.account_id === undefined && typeof row.account_id === 'string' && row.account_id.length > 0
        ? row.account_id
        : undefined;
  return {
    ...(base as LedgerEvent),
    event_key: eventKey,
    timestamp_seconds: resolvedTimestamp,
    model: typeof base.model === 'string' && base.model.length > 0 ? base.model : String(row.model ?? ''),
    account_id: resolvedAccountId,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cached_tokens: cachedTokens,
    cache_write_tokens: cacheWriteTokens > 0 ? cacheWriteTokens : undefined,
    total_tokens: totalTokens,
  };
}

export function ledgerEventToV3BindParams(
  event: LedgerEvent,
  meta?: {
    observedAt?: number;
    createdSeq?: number;
    updatedSeq?: number;
    isSuperseded?: number;
  },
): V3EventBindParams {
  const env = normalizeEventEnvironment(event);
  const rawAccountId = typeof event.account_id === 'string' ? event.account_id.trim() : '';
  const rawEmail = typeof event.account_email === 'string' ? event.account_email.trim() : '';
  const dbFile = typeof event.db_file === 'string' ? event.db_file : '';
  const rawTrajectoryId = typeof event.trajectory_id === 'string' ? event.trajectory_id.trim() : '';
  const rawEffort = normalizeThinkingEffort(event.thinking_effort) ?? '';
  const inputTokens = Number(event.input_tokens ?? 0);
  const outputTokens = Number(event.output_tokens ?? 0);
  const cachedTokens = Number(event.cached_tokens ?? 0);
  const cacheWriteTokens = Number(event.cache_write_tokens ?? 0);
  const totalTokens = Number(event.total_tokens ?? inputTokens + outputTokens + cachedTokens + cacheWriteTokens);
  const sourceObservedAt = toOptionalFiniteNumber(event.source_observed_at);
  const observedAt = Math.max(Number(meta?.observedAt ?? 0), sourceObservedAt ?? 0);
  return [
    String(event.event_key ?? ''),
    Number(event.timestamp_seconds ?? 0),
    typeof event.timestamp_kind === 'string' ? event.timestamp_kind : '',
    typeof event.source_id === 'string' ? event.source_id : '',
    sourceObservedAt,
    toOptionalSafeInt(event.generation_index),
    typeof event.legacy_event_key === 'string' ? event.legacy_event_key : '',
    rawAccountId,
    rawEmail,
    rawEmail.toLowerCase(),
    typeof event.account_confidence === 'string' ? event.account_confidence : '',
    typeof event.account_type === 'string' ? event.account_type : '',
    typeof event.project_id === 'string' ? event.project_id : '',
    env.kind,
    env.id,
    env.label,
    rawTrajectoryId,
    typeof event.execution === 'string' ? event.execution : '',
    String(event.model ?? ''),
    rawEffort,
    inputTokens,
    outputTokens,
    cachedTokens,
    cacheWriteTokens,
    totalTokens,
    toOptionalFiniteNumber(event.streaming_duration_seconds),
    toOptionalFiniteNumber(event.ttft_seconds),
    toOptionalSafeInt(event.turn_index),
    toOptionalFiniteNumber(event.turn_active_seconds),
    toOptionalSafeInt(event.turn_tool_calls),
    dbFile,
    typeof event.ingested_at === 'string' ? event.ingested_at : '',
    observedAt,
    Number(meta?.createdSeq ?? 0),
    Number(meta?.updatedSeq ?? 0),
    isSyntheticDbFile(dbFile) ? 1 : 0,
    meta?.isSuperseded ? 1 : 0,
    encodeEventExtraJson(event),
  ];
}

export function v3RowToLedgerEvent(
  row: Record<string, unknown>,
  options?: { applyObservedAtFallback?: boolean },
): LedgerEvent {
  const inputTokens = Number(row.input_tokens ?? 0);
  const outputTokens = Number(row.output_tokens ?? 0);
  const cachedTokens = Number(row.cached_tokens ?? 0);
  const cacheWriteTokens = Number(row.cache_write_tokens ?? 0);
  const totalTokens = Number(row.total_tokens ?? inputTokens + outputTokens + cachedTokens + cacheWriteTokens);

  const event: LedgerEvent = {
    event_key: String(row.event_key ?? ''),
    model: String(row.model ?? ''),
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cached_tokens: cachedTokens,
    total_tokens: totalTokens,
    timestamp_seconds: Number(row.timestamp ?? 0),
  };

  if (cacheWriteTokens > 0) event.cache_write_tokens = cacheWriteTokens;

  const strField = (col: string): string => (typeof row[col] === 'string' ? (row[col] as string) : '');
  const tsKind = strField('timestamp_kind');
  if (tsKind === 'start' || tsKind === 'end') event.timestamp_kind = tsKind;

  const sourceId = strField('source_id');
  if (sourceId) event.source_id = sourceId;

  if (row.source_observed_at !== null && row.source_observed_at !== undefined) {
    const val = Number(row.source_observed_at);
    if (Number.isFinite(val)) event.source_observed_at = val;
  }
  if (options?.applyObservedAtFallback) {
    const obs = Number(row.observed_at ?? 0);
    if (obs > 0) event.source_observed_at = obs;
  }

  if (row.generation_index !== null && row.generation_index !== undefined) {
    const gen = Number(row.generation_index);
    if (Number.isSafeInteger(gen)) event.generation_index = gen;
  }

  const legacyKey = strField('legacy_event_key');
  if (legacyKey) event.legacy_event_key = legacyKey;

  const accountId = strField('account_id');
  if (accountId) event.account_id = accountId;

  const accountEmail = strField('account_email');
  if (accountEmail) event.account_email = accountEmail;

  const accConf = strField('account_confidence');
  if (accConf === 'observed' || accConf === 'inferred' || accConf === 'unknown' || accConf === 'legacy') {
    event.account_confidence = accConf;
  }

  const accType = strField('account_type');
  if (accType === 'consumer' || accType === 'enterprise_vertex' || accType === 'unknown') {
    event.account_type = accType;
  }

  const projectId = strField('project_id');
  if (projectId) event.project_id = projectId;

  const envKind = strField('env_kind');
  const envId = strField('env_id');
  const envLabel = strField('env_label');
  if (envKind === 'ssh') {
    event.environment_kind = 'ssh';
    if (envId) event.environment_id = envId;
    if (envLabel) event.environment_label = envLabel;
  } else {
    if (envId && envId !== 'local') event.environment_id = envId;
    if (envLabel) event.environment_label = envLabel;
  }

  const trajectoryId = strField('trajectory_id');
  if (trajectoryId) event.trajectory_id = trajectoryId;

  const execution = strField('execution');
  if (execution) event.execution = execution;

  const effort = normalizeThinkingEffort(strField('thinking_effort'));
  if (effort) event.thinking_effort = effort;

  if (row.streaming_duration_seconds !== null && row.streaming_duration_seconds !== undefined) {
    const val = Number(row.streaming_duration_seconds);
    if (Number.isFinite(val)) event.streaming_duration_seconds = val;
  }
  if (row.ttft_seconds !== null && row.ttft_seconds !== undefined) {
    const val = Number(row.ttft_seconds);
    if (Number.isFinite(val)) event.ttft_seconds = val;
  }
  if (row.turn_index !== null && row.turn_index !== undefined) {
    const val = Number(row.turn_index);
    if (Number.isSafeInteger(val)) event.turn_index = val;
  }
  if (row.turn_active_seconds !== null && row.turn_active_seconds !== undefined) {
    const val = Number(row.turn_active_seconds);
    if (Number.isFinite(val)) event.turn_active_seconds = val;
  }
  if (row.turn_tool_calls !== null && row.turn_tool_calls !== undefined) {
    const val = Number(row.turn_tool_calls);
    if (Number.isSafeInteger(val)) event.turn_tool_calls = val;
  }

  const dbFile = strField('db_file');
  if (dbFile) event.db_file = dbFile;

  const ingestedAt = strField('ingested_at');
  if (ingestedAt) event.ingested_at = ingestedAt;

  if (typeof row.extra_json === 'string' && row.extra_json.length > 0) {
    try {
      const parsed = JSON.parse(row.extra_json) as Record<string, unknown> | null;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const target = event as unknown as Record<string, unknown>;
        for (const [k, v] of Object.entries(parsed)) {
          if (k === '__explicit_env_kind') {
            if (v === 'local') event.environment_kind = 'local';
            continue;
          }
          if (k === '__explicit_env_id') {
            if (typeof v === 'string') event.environment_id = v;
            continue;
          }
          if (k === '__explicit_env_label') {
            if (typeof v === 'string') event.environment_label = v;
            continue;
          }
          if (FORBIDDEN_EXTRA_JSON_KEYS.has(k) || KNOWN_V3_EVENT_KEYS.has(k)) {
            continue;
          }
          target[k] = v;
        }
      }
    } catch {
      // ignore malformed extra_json
    }
  }

  return event;
}

export interface ActiveEventsSource {
  readonly isV3: boolean;
  readonly table: 'events' | 'event_index';
  readonly activeCond: (alias?: string) => string;
  readonly nonSyntheticActiveCond: (alias?: string) => string;
  readonly seqCol: 'updated_seq' | 'last_seq';
}

export function resolveActiveEventsSource(db: DatabaseSync): ActiveEventsSource {
  if (hasV3EventsTable(db)) {
    return {
      isV3: true,
      table: 'events',
      activeCond: (alias = '') => `${alias ? `${alias}.` : ''}is_superseded = 0`,
      nonSyntheticActiveCond: (alias = '') => {
        const p = alias ? `${alias}.` : '';
        return `${p}is_superseded = 0 AND ${p}is_synthetic = 0`;
      },
      seqCol: 'updated_seq',
    };
  }
  return {
    isV3: false,
    table: 'event_index',
    activeCond: () => '1 = 1',
    nonSyntheticActiveCond: (alias = '') => `${alias ? `${alias}.` : ''}is_synthetic = 0`,
    seqCol: 'last_seq',
  };
}

export function v3EventJsonSqlExpr(alias: string): string {
  const p = alias ? `${alias}.` : '';
  return `gb_v3_event_json(${[
    'event_key',
    'timestamp',
    'timestamp_kind',
    'source_id',
    'source_observed_at',
    'generation_index',
    'legacy_event_key',
    'account_id',
    'account_email',
    'account_confidence',
    'account_type',
    'project_id',
    'env_kind',
    'env_id',
    'env_label',
    'trajectory_id',
    'execution',
    'model',
    'thinking_effort',
    'input_tokens',
    'output_tokens',
    'cached_tokens',
    'cache_write_tokens',
    'total_tokens',
    'streaming_duration_seconds',
    'ttft_seconds',
    'turn_index',
    'turn_active_seconds',
    'turn_tool_calls',
    'db_file',
    'ingested_at',
    'observed_at',
    'extra_json',
  ]
    .map((col) => `${p}${col}`)
    .join(', ')})`;
}

export function registerV3EventJsonFunction(conn: DatabaseSync): void {
  conn.function('gb_v3_event_json', { deterministic: true, varargs: true }, (...args: unknown[]): string => {
    const row: Record<string, unknown> = {
      event_key: args[0],
      timestamp: args[1],
      timestamp_kind: args[2],
      source_id: args[3],
      source_observed_at: args[4],
      generation_index: args[5],
      legacy_event_key: args[6],
      account_id: args[7],
      account_email: args[8],
      account_confidence: args[9],
      account_type: args[10],
      project_id: args[11],
      env_kind: args[12],
      env_id: args[13],
      env_label: args[14],
      trajectory_id: args[15],
      execution: args[16],
      model: args[17],
      thinking_effort: args[18],
      input_tokens: args[19],
      output_tokens: args[20],
      cached_tokens: args[21],
      cache_write_tokens: args[22],
      total_tokens: args[23],
      streaming_duration_seconds: args[24],
      ttft_seconds: args[25],
      turn_index: args[26],
      turn_active_seconds: args[27],
      turn_tool_calls: args[28],
      db_file: args[29],
      ingested_at: args[30],
      observed_at: args[31],
      extra_json: args[32],
    };
    return JSON.stringify(v3RowToLedgerEvent(row));
  });
}

export function areLedgerEventsEqualIgnoringObservedAt(a: LedgerEvent, b: LedgerEvent): boolean {
  const envA = normalizeEventEnvironment(a);
  const envB = normalizeEventEnvironment(b);
  if (
    a.event_key !== b.event_key ||
    a.timestamp_seconds !== b.timestamp_seconds ||
    (a.timestamp_kind ?? '') !== (b.timestamp_kind ?? '') ||
    (a.source_id ?? '') !== (b.source_id ?? '') ||
    (a.generation_index ?? null) !== (b.generation_index ?? null) ||
    (a.legacy_event_key ?? '') !== (b.legacy_event_key ?? '') ||
    (a.account_id ?? '') !== (b.account_id ?? '') ||
    (a.account_email ?? '') !== (b.account_email ?? '') ||
    (a.account_confidence ?? '') !== (b.account_confidence ?? '') ||
    (a.account_type ?? '') !== (b.account_type ?? '') ||
    (a.project_id ?? '') !== (b.project_id ?? '') ||
    envA.kind !== envB.kind ||
    envA.id !== envB.id ||
    envA.label !== envB.label ||
    (a.trajectory_id ?? '') !== (b.trajectory_id ?? '') ||
    (a.execution ?? '') !== (b.execution ?? '') ||
    a.model !== b.model ||
    (normalizeThinkingEffort(a.thinking_effort) ?? '') !== (normalizeThinkingEffort(b.thinking_effort) ?? '') ||
    a.input_tokens !== b.input_tokens ||
    a.output_tokens !== b.output_tokens ||
    a.cached_tokens !== b.cached_tokens ||
    (a.cache_write_tokens ?? 0) !== (b.cache_write_tokens ?? 0) ||
    a.total_tokens !== b.total_tokens ||
    (a.streaming_duration_seconds ?? null) !== (b.streaming_duration_seconds ?? null) ||
    (a.ttft_seconds ?? null) !== (b.ttft_seconds ?? null) ||
    (a.turn_index ?? null) !== (b.turn_index ?? null) ||
    (a.turn_active_seconds ?? null) !== (b.turn_active_seconds ?? null) ||
    (a.turn_tool_calls ?? null) !== (b.turn_tool_calls ?? null) ||
    (a.db_file ?? '') !== (b.db_file ?? '') ||
    (a.ingested_at ?? '') !== (b.ingested_at ?? '')
  ) {
    return false;
  }
  return encodeEventExtraJson(a) === encodeEventExtraJson(b);
}

/**
 * Runtime index existence check so read-only connections on older v3 ledgers
 * gracefully fall back without mutating the database file.
 */
export function hasSqliteIndex(db: DatabaseSync, indexName: string): boolean {
  try {
    return Boolean(
      db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'index' AND name = ? LIMIT 1").get(indexName)?.ok,
    );
  } catch {
    return false;
  }
}
