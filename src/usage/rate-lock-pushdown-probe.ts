import type { DatabaseSync } from 'node:sqlite';
import type { ApiPricing } from '../pricing.js';
import type { LedgerEvent } from '../usage-types.js';
import {
  isUnpricedZeroSentinel,
  isValidRateLockPrice,
  parseValidRateLockPriceJson,
  type IndexedLedgerRow,
} from './aggregate-env-pricing.js';
import type { LegacyRateLockVerifier } from './aggregate-index-query.js';
import type { IndexedCostResolverHandle } from './aggregate-ledger-stream.js';
import { resolveActiveEventsSource } from './ledger-schema-v3.js';
import { hasRateProfilesTable } from './ledger-storage.js';
import { resolveHydratedModelInfo } from './model-hydration-cache.js';

export interface PushdownRateMeta {
  ratesReconciledForCurrentRev: boolean;
  ratesCleanForCurrentRev: boolean;
}

export interface ClassifiedRateProfiles {
  hasProfiles: boolean;
  validAllRefs: string[];
  validNoCwRefs: string[];
}

export function readPushdownRateMeta(db: DatabaseSync, expectedRevStamp: string): PushdownRateMeta {
  let ratesReconciledForCurrentRev = false;
  let ratesCleanForCurrentRev = false;
  try {
    const metaRows = db
      .prepare("SELECT key, value FROM ledger_meta WHERE key IN ('rates_reconciled_rev', 'rates_clean_rev')")
      .all() as Array<{ key?: unknown; value?: unknown }>;
    for (const row of metaRows) {
      if (row.key === 'rates_reconciled_rev' && row.value === expectedRevStamp) {
        ratesReconciledForCurrentRev = true;
      } else if (row.key === 'rates_clean_rev' && row.value === expectedRevStamp) {
        ratesCleanForCurrentRev = true;
      }
    }
  } catch {
    ratesReconciledForCurrentRev = false;
    ratesCleanForCurrentRev = false;
  }
  return { ratesReconciledForCurrentRev, ratesCleanForCurrentRev };
}

export function stampLedgerRateMeta(
  db: DatabaseSync,
  key: 'rates_reconciled_rev' | 'rates_clean_rev',
  expectedRevStamp: string,
): void {
  try {
    db.prepare('INSERT OR REPLACE INTO ledger_meta(key,value) VALUES(?,?)').run(key, expectedRevStamp);
  } catch {
    // Read-only connection: leave watermark unset
  }
}

export function hasPushdownSafeCacheWrite(price: ApiPricing): boolean {
  if (typeof price.cacheWrite !== 'number' || !Number.isFinite(price.cacheWrite) || price.cacheWrite < 0) {
    return false;
  }
  if (Array.isArray(price.contextTiers)) {
    for (const tier of price.contextTiers) {
      if (tier && typeof tier.cacheWrite === 'number' && (!Number.isFinite(tier.cacheWrite) || tier.cacheWrite < 0)) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Classifies the small deduplicated `rate_profiles` lookup table in JS once using the
 * exact same `parseValidRateLockPriceJson` / `isUnpricedZeroSentinel` / `cacheWrite` rules
 * as row-by-row streaming, eliminating per-row `LEFT JOIN rate_profiles` + `json_each` scans.
 */
export function classifyRateProfilesForPushdown(db: DatabaseSync, hasProfiles: boolean): ClassifiedRateProfiles {
  const validAllRefs: string[] = [];
  const validNoCwRefs: string[] = [];
  if (!hasProfiles) {
    return { hasProfiles: false, validAllRefs, validNoCwRefs };
  }
  const rows = db.prepare('SELECT ref, unit_price FROM rate_profiles').all() as Array<{
    ref?: unknown;
    unit_price?: unknown;
  }>;
  for (const row of rows) {
    const ref = typeof row.ref === 'string' ? row.ref : '';
    if (!ref) continue;
    const raw = typeof row.unit_price === 'string' ? row.unit_price : '';
    const parsed = parseValidRateLockPriceJson(raw);
    if (!parsed || isUnpricedZeroSentinel(parsed)) continue;
    if (hasPushdownSafeCacheWrite(parsed)) {
      validAllRefs.push(ref);
    } else {
      validNoCwRefs.push(ref);
    }
  }
  return { hasProfiles: true, validAllRefs, validNoCwRefs };
}

/**
 * Fail-closed inline JSON validation SQL executed ONLY when `l.unit_price` is NOT an `@id`
 * profile ref (0% of rows on normal v3 ledgers; short-circuited by SQLite `CASE`).
 * Always guards `json_extract`/`json_each` behind `NOT json_valid(l.unit_price)` first so
 * corrupt JSON never raises `ERR_SQLITE_ERROR: malformed JSON`.
 */
function buildInlineUnitPriceSuspectSql(lockAlias: string, evAlias: string): string {
  const col = `${lockAlias}.unit_price`;
  const ev = evAlias;
  return `CASE
    WHEN NOT json_valid(${col}) THEN 1
    WHEN json_type(${col}) <> 'object' THEN 1
    WHEN json_type(${col}, '$.input') NOT IN ('integer', 'real') OR json_extract(${col}, '$.input') < 0 THEN 1
    WHEN json_type(${col}, '$.output') NOT IN ('integer', 'real') OR json_extract(${col}, '$.output') < 0 THEN 1
    WHEN json_type(${col}, '$.cached') NOT IN ('integer', 'real') OR json_extract(${col}, '$.cached') < 0 THEN 1
    WHEN json_extract(${col}, '$.cacheWrite') IS NOT NULL
      AND (json_type(${col}, '$.cacheWrite') NOT IN ('integer', 'real') OR json_extract(${col}, '$.cacheWrite') < 0) THEN 1
    WHEN json_extract(${col}, '$.contextTiers') IS NOT NULL
      AND json_type(${col}, '$.contextTiers') <> 'array' THEN 1
    WHEN (
      COALESCE(json_extract(${col}, '$.provenance.verification'), '') NOT IN ('user', 'confirmed') AND
      json_extract(${col}, '$.input') = 0 AND
      json_extract(${col}, '$.output') = 0 AND
      json_extract(${col}, '$.cached') = 0 AND
      COALESCE(json_extract(${col}, '$.cacheWrite'), 0) = 0 AND
      NOT (
        json_extract(${col}, '$.contextTiers') IS NOT NULL AND
        EXISTS (
          SELECT 1 FROM json_each(${col}, '$.contextTiers') jt
          WHERE COALESCE(json_extract(jt.value, '$.input'), 0) > 0
             OR COALESCE(json_extract(jt.value, '$.output'), 0) > 0
             OR COALESCE(json_extract(jt.value, '$.cached'), 0) > 0
             OR COALESCE(json_extract(jt.value, '$.cacheWrite'), 0) > 0
        )
      )
    ) THEN 1
    WHEN (
      ${ev}.cache_write_tokens > 0 AND (
        json_extract(${col}, '$.cacheWrite') IS NULL OR
        json_extract(${col}, '$.cacheWrite') < 0 OR
        (
          json_extract(${col}, '$.contextTiers') IS NOT NULL AND
          EXISTS (
            SELECT 1 FROM json_each(${col}, '$.contextTiers') jt
            WHERE json_extract(jt.value, '$.cacheWrite') IS NOT NULL
              AND (
                json_type(jt.value, '$.cacheWrite') NOT IN ('integer', 'real') OR
                json_extract(jt.value, '$.cacheWrite') < 0
              )
          )
        )
      )
    ) THEN 1
    ELSE 0
  END`;
}

/**
 * Builds the non-NULL lock suspect condition (`l.event_key IS NOT NULL AND ...`) and its
 * bound parameters using preclassified `rate_profiles` refs + fail-closed inline JSON fallback.
 */
export function buildNonNullLockSuspectClause(
  classification: ClassifiedRateProfiles,
  lockAlias = 'l',
  evAlias = 'ei',
): { sql: string; params: string[] } {
  const params: string[] = [];
  const cleanRefChecks: string[] = [];
  if (classification.validAllRefs.length > 0) {
    cleanRefChecks.push(`${lockAlias}.unit_price IN (SELECT value FROM json_each(?))`);
    params.push(JSON.stringify(classification.validAllRefs));
  }
  if (classification.validNoCwRefs.length > 0) {
    cleanRefChecks.push(
      `(${evAlias}.cache_write_tokens <= 0 AND ${lockAlias}.unit_price IN (SELECT value FROM json_each(?)))`,
    );
    params.push(JSON.stringify(classification.validNoCwRefs));
  }
  const refSuspectExpr = cleanRefChecks.length > 0 ? `NOT (${cleanRefChecks.join(' OR ')})` : '1';
  const inlineSuspectSql = buildInlineUnitPriceSuspectSql(lockAlias, evAlias);
  const priceSuspectSql = `CASE WHEN (${lockAlias}.unit_price LIKE '@%' OR ${lockAlias}.unit_price LIKE 'p:%') THEN (${refSuspectExpr}) ELSE (${inlineSuspectSql}) END`;
  return {
    sql: `(${lockAlias}.usd IS NULL OR ${lockAlias}.usd < 0 OR ${priceSuspectSql})`,
    params,
  };
}

export interface ScopePricingProbeParams {
  db: DatabaseSync;
  table: string;
  scanHint?: string;
  whereSql: string;
  params: ReadonlyArray<string | number>;
  hasProfiles?: boolean;
  /**
   * Standard & custom-range pushdowns require every `timestamp > 0` row to have a lock (`false`).
   * Conversations pushdown tolerates missing non-legacy locks (`true`), computing `unpriced_cnt`.
   */
  allowMissingNonLegacyLock: boolean;
  /**
   * When `allowMissingNonLegacyLock` is `true` and caller wants to know whether the scope also
   * has zero missing locks (strict prerequisite before stamping `rates_clean_rev`).
   */
  checkMissingLockForCleanStamp?: boolean;
}

export interface ScopePricingProbeResult {
  needsJsPricing: boolean;
  hasAnyMissingLock: boolean;
}

/**
 * Unified SQL pricing readiness probe shared across standard ledger pushdown, custom-range
 * fastpath pushdown, and conversations GROUP BY pushdown.
 */
export function probeScopeNeedsJsPricing(ctx: ScopePricingProbeParams): ScopePricingProbeResult {
  const hasProfiles = ctx.hasProfiles ?? hasRateProfilesTable(ctx.db);
  const classification = classifyRateProfilesForPushdown(ctx.db, hasProfiles);
  const { sql: badLockSql, params: refParams } = buildNonNullLockSuspectClause(classification, 'l', 'ei');
  const scanHint = ctx.scanHint ?? '';
  const missingLockCond = ctx.allowMissingNonLegacyLock
    ? "(l.event_key IS NULL AND ei.legacy_event_key <> '')"
    : 'l.event_key IS NULL';
  const suspectCond = `(${missingLockCond} OR (l.event_key IS NOT NULL AND ${badLockSql}))`;

  if (ctx.allowMissingNonLegacyLock && ctx.checkMissingLockForCleanStamp) {
    // Single pass: find any row that either needs JS pricing OR lacks a lock.
    // Note: if any row lacks a lock (legacy or non-legacy), we only need to distinguish whether
    // a JS-requiring row also exists. Using MAX over the minimal hit set avoids a second table scan
    // when the ledger is clean (0 rows match the WHERE clause!).
    const row = ctx.db
      .prepare(
        `SELECT MAX(CASE WHEN ${suspectCond} THEN 1 ELSE 0 END) AS needs_js,
                MAX(CASE WHEN l.event_key IS NULL THEN 1 ELSE 0 END) AS has_missing
         FROM ${ctx.table} ei${scanHint}
         LEFT JOIN rate_locks l ON l.event_key=ei.event_key
         WHERE ${ctx.whereSql} AND ei.timestamp > 0 AND (l.event_key IS NULL OR ${badLockSql})`,
      )
      .get(...refParams, ...ctx.params, ...refParams) as { needs_js?: unknown; has_missing?: unknown } | undefined;
    return {
      needsJsPricing: Number(row?.needs_js ?? 0) !== 0,
      hasAnyMissingLock: Number(row?.has_missing ?? 0) !== 0,
    };
  }

  const hit = ctx.db
    .prepare(
      `SELECT 1 AS hit
       FROM ${ctx.table} ei${scanHint}
       LEFT JOIN rate_locks l ON l.event_key=ei.event_key
       WHERE ${ctx.whereSql} AND ei.timestamp > 0 AND ${suspectCond}
       LIMIT 1`,
    )
    .get(...ctx.params, ...refParams);
  const needsJsPricing = Boolean(hit);
  return {
    needsJsPricing,
    hasAnyMissingLock: needsJsPricing && !ctx.allowMissingNonLegacyLock,
  };
}

const PRE_RECONCILE_COL = {
  event_key: 0,
  timestamp: 1,
  model: 2,
  thinking_effort: 3,
  input_tokens: 4,
  output_tokens: 5,
  cached_tokens: 6,
  cache_write_tokens: 7,
  total_tokens: 8,
  source_id: 9,
  db_file: 10,
  legacy_event_key: 11,
  created_seq: 12,
  unit_price: 13,
  usd: 14,
} as const;

export interface PreReconcileResult {
  attempted: boolean;
  reconciled: boolean;
  clean: boolean;
}

/**
 * PERF-3: Targeted 15-column array-mode pre-pushdown rate-lock reconciliation for v3 ledgers.
 * Scans ONLY rows missing or holding invalid/sentinel/missing-cacheWrite rate locks so cold
 * ledgers or ledgers with a handful of newly saved unpriced rows stay on SQL pushdown instead
 * of falling back to full 27-column JS object streaming.
 */
export function preReconcileV3RateLocks(params: {
  db: DatabaseSync;
  hasRateProfiles: boolean;
  ignoreLegacyRates: boolean;
  selectLock: ReturnType<DatabaseSync['prepare']> | null;
  legacyLockVerifier: LegacyRateLockVerifier;
  parseUnitPrice: (raw: string) => ApiPricing | null;
  resolveIndexedCost: IndexedCostResolverHandle['resolveIndexedCost'];
}): PreReconcileResult {
  const { db, hasRateProfiles, ignoreLegacyRates, selectLock, legacyLockVerifier, parseUnitPrice, resolveIndexedCost } =
    params;
  const src = resolveActiveEventsSource(db);
  if (!src.isV3) {
    return { attempted: false, reconciled: false, clean: false };
  }

  const classification = classifyRateProfilesForPushdown(db, hasRateProfiles);
  const { sql: badLockSql, params: refParams } = buildNonNullLockSuspectClause(classification, 'l', 'ei');

  const profileLookup = new Map<string, string>();
  if (hasRateProfiles) {
    for (const row of db.prepare('SELECT ref, unit_price FROM rate_profiles').all() as Array<{
      ref?: unknown;
      unit_price?: unknown;
    }>) {
      if (typeof row.ref === 'string' && row.ref && typeof row.unit_price === 'string') {
        profileLookup.set(row.ref, row.unit_price);
      }
    }
  }

  const stmt = db.prepare(
    `SELECT ei.event_key, ei.timestamp, ei.model, ei.thinking_effort,
            ei.input_tokens, ei.output_tokens, ei.cached_tokens, ei.cache_write_tokens, ei.total_tokens,
            ei.source_id, ei.db_file, ei.legacy_event_key, ei.created_seq,
            l.unit_price, l.usd
     FROM events ei NOT INDEXED
     LEFT JOIN rate_locks l ON l.event_key=ei.event_key
     WHERE ${src.nonSyntheticActiveCond('ei')} AND ei.timestamp > 0
       AND (l.event_key IS NULL OR ${badLockSql})`,
  );
  const canReturnArrays =
    typeof (stmt as { setReturnArrays?: (enabled: boolean) => void }).setReturnArrays === 'function';
  if (canReturnArrays) {
    (stmt as { setReturnArrays: (enabled: boolean) => void }).setReturnArrays(true);
  }

  let unhealedCount = 0;
  let allHealedClean = true;
  const C = PRE_RECONCILE_COL;
  const iter = stmt.iterate(...refParams) as Iterable<unknown>;
  for (const rawRow of iter) {
    const arr = canReturnArrays ? (rawRow as unknown[]) : null;
    const obj = arr ? null : (rawRow as Record<string, unknown>);
    const eventKey = String((arr ? arr[C.event_key] : obj!.event_key) ?? '');
    const ts = Number((arr ? arr[C.timestamp] : obj!.timestamp) ?? 0);
    const rawModel = String((arr ? arr[C.model] : obj!.model) ?? '');
    const rawEffortVal = arr ? arr[C.thinking_effort] : obj!.thinking_effort;
    const rawEffort = typeof rawEffortVal === 'string' && rawEffortVal ? rawEffortVal : undefined;
    const { resolved: resolvedModel, effort } = resolveHydratedModelInfo(rawModel, rawEffort);
    const inputTokens = Number((arr ? arr[C.input_tokens] : obj!.input_tokens) ?? 0);
    const outputTokens = Number((arr ? arr[C.output_tokens] : obj!.output_tokens) ?? 0);
    const cachedTokens = Number((arr ? arr[C.cached_tokens] : obj!.cached_tokens) ?? 0);
    const cacheWriteTokens = Number((arr ? arr[C.cache_write_tokens] : obj!.cache_write_tokens) ?? 0);
    const totalTokens = Number((arr ? arr[C.total_tokens] : obj!.total_tokens) ?? 0);
    const rawSourceId = arr ? arr[C.source_id] : obj!.source_id;
    const sourceId = typeof rawSourceId === 'string' && rawSourceId ? rawSourceId : undefined;
    const rawDbFile = arr ? arr[C.db_file] : obj!.db_file;
    const dbFile = typeof rawDbFile === 'string' && rawDbFile ? rawDbFile : undefined;
    const rawLegacyKey = arr ? arr[C.legacy_event_key] : obj!.legacy_event_key;
    const legacyKey = typeof rawLegacyKey === 'string' && rawLegacyKey ? rawLegacyKey : undefined;
    const rawCreatedSeq = Number((arr ? arr[C.created_seq] : obj!.created_seq) ?? 0);
    const createdSeq = Number.isSafeInteger(rawCreatedSeq) && rawCreatedSeq > 0 ? rawCreatedSeq : undefined;
    const rawUnitPrice = arr ? arr[C.unit_price] : obj!.unit_price;
    const rawUsd = arr ? arr[C.usd] : obj!.usd;

    const event: LedgerEvent = {
      event_key: eventKey,
      model: resolvedModel,
      ...(effort ? { thinking_effort: effort } : {}),
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cached_tokens: cachedTokens,
      ...(cacheWriteTokens > 0 ? { cache_write_tokens: cacheWriteTokens } : {}),
      total_tokens: totalTokens,
      timestamp_seconds: ts,
      environment_kind: 'local',
      environment_id: 'local',
      environment_label: '',
      ...(sourceId ? { source_id: sourceId } : {}),
      ...(dbFile ? { db_file: dbFile } : {}),
      ...(legacyKey ? { legacy_event_key: legacyKey } : {}),
    };

    const hasRawLock = typeof rawUnitPrice === 'string' && rawUnitPrice.length > 0;
    let lockPriceStr: string | null = hasRawLock
      ? rawUnitPrice.startsWith('@') || rawUnitPrice.startsWith('p:')
        ? (profileLookup.get(rawUnitPrice) ?? null)
        : rawUnitPrice
      : null;
    let lockedUsd: number | null = hasRawLock && rawUsd !== null && rawUsd !== undefined ? Number(rawUsd) : null;
    if (
      !ignoreLegacyRates &&
      !hasRawLock &&
      legacyKey &&
      selectLock &&
      legacyLockVerifier.canInheritLegacyLock(eventKey, legacyKey, event)
    ) {
      const legacyRow = selectLock.get(legacyKey) as { unit_price?: unknown; usd?: unknown } | undefined;
      if (legacyRow && legacyRow.unit_price !== null && legacyRow.unit_price !== undefined) {
        lockPriceStr = String(legacyRow.unit_price);
        if (lockedUsd === null && legacyRow.usd !== null && legacyRow.usd !== undefined) {
          lockedUsd = Number(legacyRow.usd);
        }
      }
    }
    const lockedPrice = lockPriceStr ? parseUnitPrice(lockPriceStr) : null;
    const rowItem: IndexedLedgerRow = {
      event,
      evEnv: { kind: 'local', id: 'local', label: '' },
      isSynthetic: false,
      lockedPrice,
      lockedUsd,
      hasRawLock,
      ...(createdSeq !== undefined ? { createdSeq } : {}),
      accountEmailLower: '',
      localDate: '',
      localHour: '',
      localHourStartSec: 0,
      localOffsetSuffix: '',
    };

    const cost = resolveIndexedCost(rowItem, true);
    if (cost === null) {
      unhealedCount += 1;
      allHealedClean = false;
    } else if (
      !rowItem.lockedPrice ||
      !isValidRateLockPrice(rowItem.lockedPrice, cacheWriteTokens, inputTokens + cachedTokens + cacheWriteTokens) ||
      isUnpricedZeroSentinel(rowItem.lockedPrice) ||
      (cacheWriteTokens > 0 && !hasPushdownSafeCacheWrite(rowItem.lockedPrice)) ||
      rowItem.lockedUsd === null ||
      !Number.isFinite(rowItem.lockedUsd) ||
      rowItem.lockedUsd < 0
    ) {
      allHealedClean = false;
    }
  }

  return {
    attempted: true,
    reconciled: true,
    clean: unhealedCount === 0 && allHealedClean,
  };
}
