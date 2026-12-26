import { createHmac, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { bt } from '../i18n.js';
import { resolveCanonicalSessionGroupKey } from './aggregate-identity.js';
import {
  type ConversationIdentityLike,
  derivePublicConversationId,
  derivePublicConversationIdForRootUuid,
  extractLocalConversationUuid,
} from './conversation-id.js';
import type { ActiveEventsSource } from './ledger-schema-v3.js';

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
  const localUuid = extractLocalConversationUuid(row);
  if (localUuid) {
    const rootUuid = parentMap?.get(localUuid) ?? localUuid;
    return derivePublicConversationIdForRootUuid(rootUuid);
  }
  const groupKey = resolveCanonicalSessionGroupKey({
    env_kind: row.env_kind ?? row.environment_kind,
    env_id: row.env_id ?? row.environment_id,
    env_label: row.env_label ?? row.environment_label,
    trajectory_id: row.trajectory_id,
    source_id: row.source_id,
    db_file: row.db_file,
  });
  if (!groupKey) return null;
  return derivePublicConversationId(row, parentMap);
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

  const scanHint = useColumnarIndex && colSrc.isV3 && pinnedMaxSeq === null ? ' NOT INDEXED' : '';
  const rawRows = (
    useColumnarIndex
      ? pinnedMaxSeq !== null
        ? db
            .prepare(
              `SELECT DISTINCT model AS m, thinking_effort AS eff FROM ${colSrc.table} WHERE ${colSrc.activeCond()} AND updated_seq <= ?`,
            )
            .all(pinnedMaxSeq)
        : db
            .prepare(
              `SELECT DISTINCT model AS m, thinking_effort AS eff FROM ${colSrc.table}${scanHint} WHERE ${colSrc.activeCond()}`,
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
