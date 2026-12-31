import { statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { ActiveEventsSource } from './ledger-schema-v3.js';

export interface GlobalInsightsFacetRow {
  env_kind: 'local' | 'ssh';
  env_id: string;
  env_label: string;
  account_id: string;
  account_email_lower: string;
  y: number;
  min_ts: number;
  tok: number;
  req: number;
}

interface CachedGlobalFacetsEntry {
  cacheKey: string;
  rows: GlobalInsightsFacetRow[];
}

const MAX_GLOBAL_FACET_CACHE_ENTRIES = 8;
let facetCacheByDb = new WeakMap<DatabaseSync, CachedGlobalFacetsEntry>();
let facetCacheByPath = new Map<string, CachedGlobalFacetsEntry>();

export function clearInsightsFacetCacheForDb(dbPath?: string): void {
  if (!dbPath) {
    facetCacheByPath.clear();
    return;
  }
  facetCacheByPath.delete(dbPath);
}

export function clearInsightsFacetCacheForTests(): void {
  facetCacheByDb = new WeakMap<DatabaseSync, CachedGlobalFacetsEntry>();
  facetCacheByPath = new Map<string, CachedGlobalFacetsEntry>();
}

function getFileFreshnessTag(dbPath: string): string {
  try {
    const st = statSync(dbPath);
    let walTag = '0:0';
    try {
      const walSt = statSync(`${dbPath}-wal`);
      walTag = `${walSt.size}:${walSt.mtimeMs}`;
    } catch {
      // No active WAL file
    }
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}|${walTag}`;
  } catch {
    return 'missing';
  }
}

function getConnWatermark(conn: DatabaseSync, dbPath?: string): string {
  let maxSeq = 0;
  try {
    maxSeq = Number(
      (conn.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM event_revisions').get() as { n?: unknown } | undefined)
        ?.n ?? 0,
    );
  } catch {
    maxSeq = 0;
  }
  let totalChanges = 0;
  try {
    totalChanges = Number((conn.prepare('SELECT total_changes() AS n').get() as { n?: unknown } | undefined)?.n ?? 0);
  } catch {
    totalChanges = 0;
  }
  let dataVersion = 0;
  try {
    dataVersion = Number(
      (conn.prepare('PRAGMA data_version').get() as { data_version?: unknown } | undefined)?.data_version ?? 0,
    );
  } catch {
    dataVersion = 0;
  }
  const fileTag = dbPath ? getFileFreshnessTag(dbPath) : 'mem';
  return `${fileTag}|seq=${maxSeq}|tc=${totalChanges}|dv=${dataVersion}`;
}

/**
 * Build an integer `CASE WHEN timestamp >= ? THEN <year> ... END` expression covering the ledger's
 * local calendar years `[minYear..maxYear]`, eliminating per-row SQLite `strftime(..., 'localtime')` syscalls.
 */
export function buildLocalYearCaseSql(
  conn: DatabaseSync,
  table: string,
  activeNonSynth: string,
  asOfExclusiveSec: number,
  precomputedBounds?: { minTs: number; maxTs: number },
): { expr: string; params: number[]; hasRows: boolean } {
  let minTs: number;
  let maxTs: number;
  if (precomputedBounds) {
    minTs = precomputedBounds.minTs;
    maxTs = precomputedBounds.maxTs;
  } else {
    const boundsRow = conn
      .prepare(
        `SELECT MIN(timestamp) AS min_ts, MAX(timestamp) AS max_ts FROM ${table} WHERE ${activeNonSynth} AND timestamp > 0 AND timestamp < ?`,
      )
      .get(asOfExclusiveSec) as { min_ts?: unknown; max_ts?: unknown } | undefined;
    minTs = Number(boundsRow?.min_ts ?? 0);
    maxTs = Number(boundsRow?.max_ts ?? 0);
  }
  if (!Number.isFinite(minTs) || !Number.isFinite(maxTs) || minTs <= 0 || maxTs <= 0 || maxTs < minTs) {
    return { expr: '0', params: [], hasRows: false };
  }
  const minYear = Math.max(2020, Math.min(2100, new Date(minTs * 1000).getFullYear()));
  const maxYear = Math.max(minYear, Math.min(2100, new Date(maxTs * 1000).getFullYear()));
  if (maxYear - minYear > 80) {
    return {
      expr: "CAST(strftime('%Y', timestamp, 'unixepoch', 'localtime') AS INTEGER)",
      params: [],
      hasRows: true,
    };
  }
  const clauses: string[] = [];
  const params: number[] = [];
  const nextYearAfterMaxStart = Math.floor(new Date(maxYear + 1, 0, 1, 0, 0, 0, 0).getTime() / 1000);
  clauses.push('WHEN timestamp >= ? THEN 0');
  params.push(nextYearAfterMaxStart);
  for (let y = maxYear; y >= minYear; y--) {
    const yearStartSec = Math.floor(new Date(y, 0, 1, 0, 0, 0, 0).getTime() / 1000);
    clauses.push(`WHEN timestamp >= ? THEN ${y}`);
    params.push(yearStartSec);
  }
  return {
    expr: `CASE ${clauses.join(' ')} ELSE 0 END`,
    params,
    hasRows: true,
  };
}

/**
 * Snapshot-scoped cache for window-independent Q1 global Insights & Annual Report facets
 * `(env_kind, env_id, env_label, account_id, account_email_lower, y, min_ts, tok, req)`.
 * Eliminates repeated 100k-row full-table scans when switching ranges, accounts, environments,
 * or toggling between Insights and Annual Report on an unchanged ledger snapshot.
 */
export function getOrLoadGlobalInsightsFacets(
  conn: DatabaseSync,
  src: ActiveEventsSource,
  activeNonSynth: string,
  asOfExclusiveSec: number,
  dbPath?: string,
): { rows: readonly GlobalInsightsFacetRow[]; yearCase: { expr: string; params: number[]; hasRows: boolean } } {
  const globalBounds = conn
    .prepare(
      `SELECT MIN(timestamp) AS min_ts, MAX(timestamp) AS max_ts FROM ${src.table} WHERE ${activeNonSynth} AND timestamp > 0`,
    )
    .get() as { min_ts?: unknown; max_ts?: unknown } | undefined;
  const globalMinTs = Number(globalBounds?.min_ts ?? 0);
  const globalMaxTs = Number(globalBounds?.max_ts ?? 0);
  const coversAllRows = !Number.isFinite(globalMaxTs) || globalMaxTs <= 0 || asOfExclusiveSec > globalMaxTs;

  const yearCase = coversAllRows
    ? buildLocalYearCaseSql(conn, src.table, activeNonSynth, asOfExclusiveSec, {
        minTs: globalMinTs,
        maxTs: globalMaxTs,
      })
    : buildLocalYearCaseSql(conn, src.table, activeNonSynth, asOfExclusiveSec);

  if (!yearCase.hasRows) {
    return { rows: [], yearCase };
  }

  const cleanPath = typeof dbPath === 'string' && dbPath.trim() ? dbPath.trim() : undefined;
  const watermark = getConnWatermark(conn, cleanPath);
  const asOfKey = coversAllRows ? 'all' : String(asOfExclusiveSec);
  const cacheKey = `${src.isV3 ? 'v3' : 'v2'}:${src.table}|${watermark}|asof=${asOfKey}|yb=${yearCase.params.join(',')}`;

  if (cleanPath) {
    const hit = facetCacheByPath.get(cleanPath);
    if (hit && hit.cacheKey === cacheKey) {
      facetCacheByPath.delete(cleanPath);
      facetCacheByPath.set(cleanPath, hit);
      return { rows: hit.rows, yearCase };
    }
  } else {
    const hit = facetCacheByDb.get(conn);
    if (hit && hit.cacheKey === cacheKey) {
      return { rows: hit.rows, yearCase };
    }
  }

  const fullScanHint = src.isV3 ? ' NOT INDEXED' : '';
  const sql = coversAllRows
    ? `SELECT env_kind, env_id, env_label, account_id, account_email_lower,
              ${yearCase.expr} AS y,
              MIN(timestamp) AS min_ts,
              COALESCE(SUM(total_tokens), 0) AS tok,
              COUNT(*) AS req
       FROM ${src.table}${fullScanHint}
       WHERE ${activeNonSynth} AND timestamp > 0
       GROUP BY env_kind, env_id, env_label, account_id, account_email_lower, y`
    : `SELECT env_kind, env_id, env_label, account_id, account_email_lower,
              ${yearCase.expr} AS y,
              MIN(timestamp) AS min_ts,
              COALESCE(SUM(total_tokens), 0) AS tok,
              COUNT(*) AS req
       FROM ${src.table}${fullScanHint}
       WHERE ${activeNonSynth} AND timestamp > 0 AND timestamp < ?
       GROUP BY env_kind, env_id, env_label, account_id, account_email_lower, y`;

  const rawRows = (
    coversAllRows
      ? conn.prepare(sql).all(...yearCase.params)
      : conn.prepare(sql).all(...yearCase.params, asOfExclusiveSec)
  ) as Array<{
    env_kind?: unknown;
    env_id?: unknown;
    env_label?: unknown;
    account_id?: unknown;
    account_email_lower?: unknown;
    y?: unknown;
    min_ts?: unknown;
    tok?: unknown;
    req?: unknown;
  }>;

  const rows: GlobalInsightsFacetRow[] = [];
  for (const row of rawRows) {
    const kind: 'local' | 'ssh' = String(row.env_kind) === 'ssh' ? 'ssh' : 'local';
    const eid = kind === 'local' ? 'local' : String(row.env_id ?? '').trim();
    const elabel = typeof row.env_label === 'string' ? row.env_label.trim() : '';
    const aid = typeof row.account_id === 'string' ? row.account_id.trim() : '';
    const aem = typeof row.account_email_lower === 'string' ? row.account_email_lower.trim().toLowerCase() : '';
    const y = Number(row.y ?? 0);
    const mts = row.min_ts !== null && row.min_ts !== undefined ? Number(row.min_ts) : 0;
    const tok = Math.max(0, Number(row.tok ?? 0));
    const req = Math.max(0, Number(row.req ?? 0));
    rows.push({
      env_kind: kind,
      env_id: eid,
      env_label: elabel,
      account_id: aid,
      account_email_lower: aem,
      y: Number.isInteger(y) ? y : 0,
      min_ts: Number.isFinite(mts) && mts > 0 ? mts : 0,
      tok,
      req,
    });
  }

  const entry: CachedGlobalFacetsEntry = { cacheKey, rows };
  if (cleanPath) {
    if (facetCacheByPath.has(cleanPath)) {
      facetCacheByPath.delete(cleanPath);
    } else if (facetCacheByPath.size >= MAX_GLOBAL_FACET_CACHE_ENTRIES) {
      const oldest = facetCacheByPath.keys().next().value;
      if (oldest !== undefined) facetCacheByPath.delete(oldest);
    }
    facetCacheByPath.set(cleanPath, entry);
  } else {
    facetCacheByDb.set(conn, entry);
  }
  return { rows, yearCase };
}
