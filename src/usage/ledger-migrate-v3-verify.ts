import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { LedgerVerificationSnapshot } from './ledger-compact-backup.js';
import { hasV3EventsTable, ledgerEventToV3BindParams, normalizeV2EventRowForV3 } from './ledger-schema-v3.js';
import { hasRateProfilesTable, hasTable, rateProfilesLeftJoinSql, resolvedRatePriceExpr } from './ledger-storage.js';

export interface ParityFingerprint {
  instanceId: string | null;
  snapshot: LedgerVerificationSnapshot;
  tableCounts: Record<string, number>;
  businessDigest: string;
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
                  COALESCE(SUM(CAST(json_extract(e.payload, '$.total_tokens') AS INTEGER)), 0) AS tot_tok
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

/**
 * Computes a deterministic SHA-256 business digest across events (key, timestamp, account,
 * environment, model, tokens, superseded), rate locks, aliases, alias sequences, sync/local
 * receipts, and quota cycle history. Produces byte-identical results across v2 and v3 schemas.
 */
export function computeLedgerBusinessDigest(db: DatabaseSync): string {
  const hash = createHash('sha256');
  const writeLine = (parts: Array<string | number | null | undefined>) => {
    hash.update(parts.map((p) => (p === null || p === undefined ? '' : String(p))).join('\x1f'));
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
        `SELECT event_key, timestamp, account_id, account_email_lower, env_kind, env_id, model,
                input_tokens, output_tokens, cached_tokens, cache_write_tokens, total_tokens,
                is_superseded
         FROM events ORDER BY event_key ASC`,
      )
      .iterate() as Iterable<Record<string, unknown>>) {
      writeLine([
        String(row.event_key ?? ''),
        Number(row.timestamp ?? 0),
        String(row.account_id ?? ''),
        String(row.account_email_lower ?? ''),
        String(row.env_kind ?? 'local'),
        String(row.env_id ?? 'local'),
        String(row.model ?? ''),
        Number(row.input_tokens ?? 0),
        Number(row.output_tokens ?? 0),
        Number(row.cached_tokens ?? 0),
        Number(row.cache_write_tokens ?? 0),
        Number(row.total_tokens ?? 0),
        Number(row.is_superseded ?? 0) === 1 ? 1 : 0,
      ]);
    }
  } else if (hasTable(db, 'events')) {
    for (const row of db
      .prepare('SELECT event_key, timestamp, account_id, model, payload FROM events ORDER BY event_key ASC')
      .iterate() as Iterable<Record<string, unknown>>) {
      const merged = normalizeV2EventRowForV3(row);
      const eventKey = merged.event_key!;
      const p = ledgerEventToV3BindParams(merged, {
        isSuperseded: supersededKeys.has(eventKey) ? 1 : 0,
      });
      writeLine([
        p[0], // event_key
        p[1], // timestamp
        p[7], // account_id (trimmed)
        p[9], // account_email_lower (trimmed + lowercased)
        p[13], // env_kind
        p[14], // env_id
        p[18], // model
        p[20], // input_tokens
        p[21], // output_tokens
        p[22], // cached_tokens
        p[23], // cache_write_tokens
        p[24], // total_tokens
        p[36], // is_superseded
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
      .prepare(
        'SELECT snapshot_key, account_id, account_email_lower, pool_key, window_kind, cycle_start_sec, cycle_reset_sec, min_remaining_pct, latest_remaining_pct, max_used_pct, observation_count FROM quota_cycle_snapshots ORDER BY snapshot_key ASC',
      )
      .iterate() as Iterable<Record<string, unknown>>) {
      writeLine([
        String(row.snapshot_key ?? ''),
        String(row.account_id ?? ''),
        String(row.account_email_lower ?? ''),
        String(row.pool_key ?? ''),
        String(row.window_kind ?? ''),
        Number(row.cycle_start_sec ?? 0),
        Number(row.cycle_reset_sec ?? 0),
        formatFloat(row.min_remaining_pct, 6),
        formatFloat(row.latest_remaining_pct, 6),
        formatFloat(row.max_used_pct, 6),
        Number(row.observation_count ?? 1),
      ]);
    }
  }

  writeLine(['SECTION', 'quota_cycle_snapshot_observations']);
  if (hasTable(db, 'quota_cycle_snapshot_observations')) {
    for (const row of db
      .prepare(
        'SELECT snapshot_key, observed_at, remaining_pct FROM quota_cycle_snapshot_observations ORDER BY snapshot_key ASC, observed_at ASC',
      )
      .iterate() as Iterable<Record<string, unknown>>) {
      writeLine([String(row.snapshot_key ?? ''), Number(row.observed_at ?? 0), formatFloat(row.remaining_pct, 6)]);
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
