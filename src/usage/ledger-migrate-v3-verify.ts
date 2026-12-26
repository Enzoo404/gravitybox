import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { LedgerVerificationSnapshot } from './ledger-compact-backup.js';
import {
  computeLedgerBusinessDigest,
  getColumnSet,
  getNormalizedAliasSequenceMap,
} from './ledger-migrate-v3-digest.js';
import { hasV3EventsTable, validateV2EventPayloadNumbers } from './ledger-schema-v3.js';
import { hasRateProfilesTable, hasTable, rateProfilesLeftJoinSql, resolvedRatePriceExpr } from './ledger-storage.js';

export { computeLedgerBusinessDigest };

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
