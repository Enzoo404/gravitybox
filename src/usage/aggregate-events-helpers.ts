import { createHmac, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { bt } from '../i18n.js';
import { resolveCanonicalSessionGroupKey } from './aggregate-identity.js';
import {
  type ConversationIdentityLike,
  derivePublicConversationIdForGroupKey,
  derivePublicConversationIdForRootUuid,
  extractLocalConversationUuid,
  resolveConversationSourceKind,
  type UsageConversationSourceKind,
} from './conversation-id.js';
import {
  type ActiveEventsSource,
  hasSqliteIndex,
} from './ledger-schema-v3.js';

const PROCESS_CURSOR_HMAC_FALLBACK = randomBytes(32).toString('hex');

export type EncodedEventPageCursor = {
  k: 'idx' | 'rev';
  ts: number;
  seq: number;
  key: string;
  total: number;
  f: string;
  sig: string;
};

export function resolveCursorHmacKey(db: DatabaseSync): string {
  try {
    const row = db.prepare("SELECT value FROM ledger_meta WHERE key='ledger_instance_id'").get() as
      | { value?: unknown }
      | undefined;
    if (typeof row?.value === 'string' && row.value.length > 0) {
      return `gb-cursor-v2:${row.value}`;
    }
  } catch {
    // fallback when ledger_meta is absent (e.g., unit-test fixture without worker init)
  }
  return `gb-cursor-v2:${PROCESS_CURSOR_HMAC_FALLBACK}`;
}

export function signEventPageCursor(hmacKey: string, payload: Omit<EncodedEventPageCursor, 'sig'>): string {
  return createHmac('sha256', hmacKey)
    .update(JSON.stringify([payload.k, payload.ts, payload.seq, payload.key, payload.total, payload.f]))
    .digest('base64url')
    .slice(0, 24);
}

export function encodeEventPageCursor(hmacKey: string, payload: Omit<EncodedEventPageCursor, 'sig'>): string {
  const cursor: EncodedEventPageCursor = {
    ...payload,
    sig: signEventPageCursor(hmacKey, payload),
  };
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

export function decodeEventPageCursor(raw: string): EncodedEventPageCursor {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (
      (parsed?.k === 'idx' || parsed?.k === 'rev') &&
      typeof parsed.ts === 'number' &&
      Number.isFinite(parsed.ts) &&
      typeof parsed.seq === 'number' &&
      Number.isSafeInteger(parsed.seq) &&
      parsed.seq >= 0 &&
      typeof parsed.key === 'string' &&
      typeof parsed.total === 'number' &&
      Number.isSafeInteger(parsed.total) &&
      parsed.total >= 0 &&
      typeof parsed.f === 'string' &&
      parsed.f.length > 0 &&
      typeof parsed.sig === 'string' &&
      parsed.sig.length > 0
    ) {
      return {
        k: parsed.k,
        ts: parsed.ts,
        seq: parsed.seq,
        key: parsed.key,
        total: parsed.total,
        f: parsed.f,
        sig: parsed.sig,
      };
    }
  } catch {
    // fall through
  }
  throw Error(bt('usage.err.snapshot_expired'));
}

export function collectSinglePassEventPage(
  iter: Iterable<Record<string, unknown>>,
  offset: number,
  limit: number,
): { rows: Array<Record<string, unknown>>; total: number; hasMore: boolean } {
  const rows: Array<Record<string, unknown>> = [];
  let matchedCount = 0;
  let hasMore = false;
  for (const row of iter) {
    const idx = matchedCount;
    matchedCount += 1;
    if (idx >= offset && rows.length < limit) {
      rows.push({ ...row });
    } else if (idx === offset + limit) {
      hasMore = true;
    }
  }
  return { rows, total: matchedCount, hasMore };
}

export interface ResolvedConversationTupleIdentity {
  convId: string | null;
  localUuid: string | null;
  rootUuid: string | null;
  isSubagent: boolean;
  sourceKind: UsageConversationSourceKind;
}

/**
 * Single-pass identity resolver for a 6-column conversation tuple:
 * runs `extractLocalConversationUuid`, `resolveCanonicalSessionGroupKey`, and
 * `resolveConversationSourceKind` once per tuple instead of repeating across callers.
 */
export function resolveConversationTupleIdentity(
  row: ConversationIdentityLike,
  parentMap?: ReadonlyMap<string, string>,
  resolveRootUuid?: (uuid: string) => string,
): ResolvedConversationTupleIdentity {
  const sourceKind = resolveConversationSourceKind(row);
  if (sourceKind === 'ide') {
    const localUuid = extractLocalConversationUuid(row);
    if (localUuid) {
      const rootUuid = resolveRootUuid ? resolveRootUuid(localUuid) : (parentMap?.get(localUuid) ?? localUuid);
      return {
        convId: derivePublicConversationIdForRootUuid(rootUuid),
        localUuid,
        rootUuid,
        isSubagent: rootUuid !== localUuid,
        sourceKind: 'ide',
      };
    }
  }
  const groupKey = resolveCanonicalSessionGroupKey({
    env_kind: row.env_kind ?? row.environment_kind,
    env_id: row.env_id ?? row.environment_id,
    env_label: row.env_label ?? row.environment_label,
    trajectory_id: row.trajectory_id,
    source_id: row.source_id,
    db_file: row.db_file,
  });
  return {
    convId: groupKey ? derivePublicConversationIdForGroupKey(groupKey) : null,
    localUuid: null,
    rootUuid: null,
    isSubagent: false,
    sourceKind,
  };
}

/**
 * Single source of truth for classifying whether a 6-column session tuple is non-anonymous
 * and deriving its public 12-hex conversation ID.
 * Returns `null` for any anonymous tuple (including non-UUID `db_file` and whitespace-only
 * `source_id`/`trajectory_id`), which cannot be represented as a 6-column pushdown tuple.
 */
export function resolveNonAnonymousTupleConversationId(
  row: ConversationIdentityLike,
  parentMap?: ReadonlyMap<string, string>,
): string | null {
  return resolveConversationTupleIdentity(row, parentMap).convId;
}

export interface DistinctModelEffortPair {
  m: string;
  eff: string;
}

const MAX_DISTINCT_MODEL_CACHE_PER_DB = 4;
const MAX_DISTINCT_MODEL_CACHE_GLOBAL = 8;
let distinctModelCacheByDb = new WeakMap<DatabaseSync, Map<string, DistinctModelEffortPair[]>>();
let distinctModelCacheByKey = new Map<string, DistinctModelEffortPair[]>();

function getCachedPairsFromMap(
  cache: Map<string, DistinctModelEffortPair[]>,
  cacheKey: string,
): DistinctModelEffortPair[] | null {
  const hit = cache.get(cacheKey);
  if (!hit) return null;
  cache.delete(cacheKey);
  cache.set(cacheKey, hit);
  return hit;
}

function setCachedPairsInMap(
  cache: Map<string, DistinctModelEffortPair[]>,
  cacheKey: string,
  pairs: DistinctModelEffortPair[],
  maxEntries: number,
): void {
  if (cache.has(cacheKey)) {
    cache.delete(cacheKey);
  } else if (cache.size >= maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(cacheKey, pairs);
}

export function clearDistinctModelEffortCacheForDb(dbCacheKey?: string): void {
  if (!dbCacheKey) {
    distinctModelCacheByKey.clear();
    return;
  }
  const prefix = `${dbCacheKey}\0`;
  for (const key of distinctModelCacheByKey.keys()) {
    if (key.startsWith(prefix)) distinctModelCacheByKey.delete(key);
  }
}

export function clearDistinctModelEffortCacheForTests(): void {
  distinctModelCacheByDb = new WeakMap<DatabaseSync, Map<string, DistinctModelEffortPair[]>>();
  distinctModelCacheByKey = new Map<string, DistinctModelEffortPair[]>();
}

export function getDistinctModelEffortCacheKeysForTests(): string[] {
  return [...distinctModelCacheByKey.keys()];
}

export function getCachedDistinctModelEffortRows(
  db: DatabaseSync,
  params: {
    dbCacheKey?: string;
    revision: number;
    useColumnarIndex: boolean;
    pinnedMaxSeq: number | null;
    colSrc: ActiveEventsSource;
    pinnedCte: { cteSql: string; cteParams: number[] } | null;
  },
): DistinctModelEffortPair[] {
  const { dbCacheKey, revision, useColumnarIndex, pinnedMaxSeq, colSrc, pinnedCte } = params;
  const scopeKey = `${revision}|${useColumnarIndex ? 'idx' : 'rev'}|${pinnedMaxSeq ?? 'all'}|${colSrc.table}`;
  const cleanDbKey = typeof dbCacheKey === 'string' && dbCacheKey.trim() ? dbCacheKey.trim() : undefined;
  const cached = cleanDbKey
    ? getCachedPairsFromMap(distinctModelCacheByKey, `${cleanDbKey}\0${scopeKey}`)
    : (() => {
        const dbMap = distinctModelCacheByDb.get(db);
        return dbMap ? getCachedPairsFromMap(dbMap, scopeKey) : null;
      })();
  if (cached) return cached;

  const hasModelEffortOrderIdx =
    useColumnarIndex &&
    colSrc.isV3 &&
    pinnedMaxSeq === null &&
    hasSqliteIndex(db, 'events_active_model_effort_order');
  const scanHint = useColumnarIndex && colSrc.isV3 && pinnedMaxSeq === null ? ' NOT INDEXED' : '';
  const rawRows = (
    hasModelEffortOrderIdx
      ? db
          .prepare(
            `WITH RECURSIVE models(m) AS (
               SELECT (SELECT model FROM events WHERE is_superseded = 0 AND is_synthetic = 0 ORDER BY model LIMIT 1)
               UNION ALL
               SELECT (
                 SELECT model FROM events
                 WHERE is_superseded = 0 AND is_synthetic = 0 AND model > models.m
                 ORDER BY model LIMIT 1
               )
               FROM models WHERE models.m IS NOT NULL
             ),
             pairs(m, eff) AS (
               SELECT m, (
                 SELECT thinking_effort FROM events
                 WHERE is_superseded = 0 AND is_synthetic = 0 AND model = models.m
                 ORDER BY thinking_effort LIMIT 1
               )
               FROM models WHERE m IS NOT NULL
               UNION ALL
               SELECT p.m, (
                 SELECT thinking_effort FROM events
                 WHERE is_superseded = 0 AND is_synthetic = 0 AND model = p.m AND thinking_effort > p.eff
                 ORDER BY thinking_effort LIMIT 1
               )
               FROM pairs p WHERE p.eff IS NOT NULL
             )
             SELECT m, eff FROM pairs WHERE m IS NOT NULL AND eff IS NOT NULL`,
          )
          .all()
      : useColumnarIndex
        ? pinnedMaxSeq !== null
          ? db
              .prepare(
                `SELECT DISTINCT model AS m, thinking_effort AS eff FROM ${colSrc.table} WHERE ${colSrc.nonSyntheticActiveCond()} AND updated_seq <= ?`,
              )
              .all(pinnedMaxSeq)
          : db
              .prepare(
                `SELECT DISTINCT model AS m, thinking_effort AS eff FROM ${colSrc.table}${scanHint} WHERE ${colSrc.nonSyntheticActiveCond()}`,
              )
              .all()
        : db
            .prepare(
              `${pinnedCte!.cteSql}
           SELECT DISTINCT json_extract(r.payload,'$.model') AS m, COALESCE(json_extract(r.payload,'$.thinking_effort'), '') AS eff
           FROM _pinned_revs r`,
            )
            .all(...pinnedCte!.cteParams)
  ) as Array<{ m?: unknown; eff?: unknown }>;

  const pairs: DistinctModelEffortPair[] = [];
  for (const row of rawRows) {
    if (typeof row.m !== 'string' || !row.m) continue;
    pairs.push({ m: row.m, eff: typeof row.eff === 'string' ? row.eff : '' });
  }

  if (cleanDbKey) {
    setCachedPairsInMap(distinctModelCacheByKey, `${cleanDbKey}\0${scopeKey}`, pairs, MAX_DISTINCT_MODEL_CACHE_GLOBAL);
  } else {
    let dbMap = distinctModelCacheByDb.get(db);
    if (!dbMap) {
      dbMap = new Map<string, DistinctModelEffortPair[]>();
      distinctModelCacheByDb.set(db, dbMap);
    }
    setCachedPairsInMap(dbMap, scopeKey, pairs, MAX_DISTINCT_MODEL_CACHE_PER_DB);
  }
  return pairs;
}

function sqlAsciiLower(input: string): string {
  return input.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

function matchesSqlSubstringLike(candidate: string, needle: string): boolean {
  if (!needle) return true;
  return sqlAsciiLower(candidate).includes(sqlAsciiLower(needle));
}

/**
 * PERF-4: Build index-friendly exact `ei.model IN (...)` / grouped `(ei.model = ? AND ei.thinking_effort IN (...))`
 * predicates from the ledger's complete distinct `(model, thinking_effort)` catalog so SQLite uses
 * `events_active_model_effort_order` without `LIKE '%...%'` or `lower(...)` full-table scans.
 */
export function buildColumnarModelSearchPredicate(params: {
  distinctModelRows: readonly DistinctModelEffortPair[];
  rawQuery: string;
  qLower: string;
  qCleanNorm: string;
  requiresExactEffortPairs: boolean;
  modelMatchesQuery: (candidate: string, candidateEffort?: string | null) => boolean;
  aliasMatchSet: ReadonlySet<string>;
  exactModelEffortPairs: ReadonlyArray<{ modelLower: string; effortLower: string }>;
  likePatterns: readonly string[];
}): { clause: string; clauseParams: Array<string | number>; usedExactIndexableClause: boolean } {
  const {
    distinctModelRows,
    rawQuery,
    qLower,
    qCleanNorm,
    requiresExactEffortPairs,
    modelMatchesQuery,
    aliasMatchSet,
    exactModelEffortPairs,
    likePatterns,
  } = params;
  if (!qLower) {
    return { clause: '1=1', clauseParams: [], usedExactIndexableClause: false };
  }
  if (requiresExactEffortPairs) {
    if (exactModelEffortPairs.length === 0) {
      return { clause: '1=0', clauseParams: [], usedExactIndexableClause: true };
    }
    if (exactModelEffortPairs.length < 500) {
      const byRawModel = new Map<string, Set<string>>();
      let totalPairs = 0;
      for (const row of distinctModelRows) {
        if (!modelMatchesQuery(row.m, row.eff || undefined)) continue;
        let effSet = byRawModel.get(row.m);
        if (!effSet) {
          effSet = new Set<string>();
          byRawModel.set(row.m, effSet);
        }
        if (!effSet.has(row.eff)) {
          effSet.add(row.eff);
          totalPairs += 1;
        }
      }
      if (totalPairs === 0) {
        return { clause: '1=0', clauseParams: [], usedExactIndexableClause: true };
      }
      if (totalPairs < 500) {
        const parts: string[] = [];
        const clauseParams: Array<string | number> = [];
        for (const [rawModel, effSet] of byRawModel.entries()) {
          const effs = [...effSet];
          if (effs.length === 1) {
            parts.push('(ei.model=? AND ei.thinking_effort=?)');
            clauseParams.push(rawModel, effs[0]!);
          } else {
            parts.push(`(ei.model=? AND ei.thinking_effort IN (${effs.map(() => '?').join(',')}))`);
            clauseParams.push(rawModel, ...effs);
          }
        }
        return {
          clause: parts.length === 1 ? parts[0]! : `(${parts.join(' OR ')})`,
          clauseParams,
          usedExactIndexableClause: true,
        };
      }
    }
    const clauseParams: Array<string | number> = [];
    for (const pair of exactModelEffortPairs) {
      clauseParams.push(pair.modelLower, pair.effortLower);
    }
    return {
      clause: `(${exactModelEffortPairs.map(() => '(lower(ei.model)=? AND lower(ei.thinking_effort)=?)').join(' OR ')})`,
      clauseParams,
      usedExactIndexableClause: false,
    };
  }

  // Non-effort query: resolve exact raw `model` values present in the ledger
  const matchedRawModels = new Set<string>();
  const extraLikeNeedle = qCleanNorm && qCleanNorm !== qLower ? qCleanNorm : '';
  let overflowed = false;
  for (const row of distinctModelRows) {
    if (matchedRawModels.has(row.m)) continue;
    const matched =
      modelMatchesQuery(row.m) ||
      aliasMatchSet.has(row.m.toLowerCase()) ||
      matchesSqlSubstringLike(row.m, rawQuery) ||
      (extraLikeNeedle.length > 0 && matchesSqlSubstringLike(row.m, extraLikeNeedle));
    if (!matched) continue;
    matchedRawModels.add(row.m);
    if (matchedRawModels.size >= 500) {
      overflowed = true;
      break;
    }
  }
  if (!overflowed) {
    if (matchedRawModels.size === 0) {
      return { clause: '1=0', clauseParams: [], usedExactIndexableClause: true };
    }
    const rawList = [...matchedRawModels];
    return {
      clause:
        rawList.length === 1
          ? 'ei.model=?'
          : `ei.model IN (${rawList.map(() => '?').join(',')})`,
      clauseParams: rawList,
      usedExactIndexableClause: true,
    };
  }

  const aliasMatches = [...aliasMatchSet];
  const likeClauses = likePatterns.map(() => "ei.model LIKE ? ESCAPE '\\'").join(' OR ');
  const parts = [likeClauses];
  const clauseParams: Array<string | number> = [...likePatterns];
  if (aliasMatches.length > 0) {
    parts.push(`lower(ei.model) IN (${aliasMatches.map(() => '?').join(',')})`);
    clauseParams.push(...aliasMatches);
  }
  return { clause: `(${parts.join(' OR ')})`, clauseParams, usedExactIndexableClause: false };
}

/**
 * PERF-5: Build index-safe SQL predicates for 6-column conversation drill-down tuples:
 * - Wraps empty `source_id` with unary `+ei.source_id=?` when `db_file` is non-empty so SQLite
 *   never selects `events_source_gen(source_id='')` over `events_active_db_file`/`events_active_conv_identity`.
 * - Adds leading `ei.db_file IN (...)` or `ei.source_id IN (...)` guards for multi-tuple `OR` lists
 *   (e.g., parent + subagent conversations) so SQLite uses B-tree index seeks instead of full index scans.
 */
export function buildConvTuplePushdownPredicate(
  tuples: ReadonlyArray<readonly [string, string, string, string, string, string]>,
): { clause: string; clauseParams: Array<string | number> } {
  if (tuples.length === 0) {
    return { clause: '1=0', clauseParams: [] };
  }
  const clauseParams: Array<string | number> = [];
  const leadGuards: string[] = [];
  if (tuples.length > 1) {
    if (tuples.every((t) => t[5].length > 0)) {
      const dbFiles = [...new Set(tuples.map((t) => t[5]))];
      leadGuards.push(`ei.db_file IN (${dbFiles.map(() => '?').join(',')})`);
      clauseParams.push(...dbFiles);
    } else if (tuples.every((t) => t[5].length === 0 && t[4].length > 0)) {
      const sourceIds = [...new Set(tuples.map((t) => t[4]))];
      leadGuards.push(`ei.source_id IN (${sourceIds.map(() => '?').join(',')})`);
      clauseParams.push(...sourceIds);
    }
  }
  const tupleClauses: string[] = [];
  for (const tuple of tuples) {
    const sourcePred = tuple[4] === '' && tuple[5] !== '' ? '+ei.source_id=?' : 'ei.source_id=?';
    tupleClauses.push(
      `(ei.env_kind=? AND ei.env_id=? AND ei.env_label=? AND ei.trajectory_id=? AND ${sourcePred} AND ei.db_file=?)`,
    );
    clauseParams.push(...tuple);
  }
  const orExpr = tupleClauses.length === 1 ? tupleClauses[0]! : `(${tupleClauses.join(' OR ')})`;
  const clause = leadGuards.length > 0 ? `(${leadGuards.join(' AND ')} AND ${orExpr})` : orExpr;
  return { clause, clauseParams };
}
