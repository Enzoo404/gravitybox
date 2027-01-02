import type { DatabaseSync } from 'node:sqlite';
import { getActiveLocale } from '../i18n.js';
import { getModelMappingEpoch, getRemoteRegistryRevision } from '../model-catalog.js';
import { resolveContextTierPricing } from '../pricing.js';
import type { CustomDateRange, LedgerEvent } from '../usage-types.js';
import {
  calculateLockedEventUsd,
  createCachedUnitPriceParser,
  isUnpricedZeroSentinel,
  type LedgerSnapshot,
} from './aggregate-env-pricing.js';
import { isEmailSharedAcrossMultipleIds } from './aggregate-identity.js';
import {
  createLegacyRateLockVerifier,
  hasLegacyEmailOnlyIndexRows,
} from './aggregate-index-query.js';
import {
  accumulateConversationEvent,
  materializeConversationEntries,
  queryInMemoryUsageConversationsPage,
  sliceMaterializedConversationsPage,
  type ConversationAccumulator,
  type MaterializedConversationEntry,
  type UsageConversationRow,
  type UsageConversationsPage,
} from './conversation-aggregator.js';
import {
  derivePublicConversationId,
  normalizeConversationSortBy,
  normalizePublicConversationIdFilter,
  type UsageConversationSortBy,
} from './conversation-id.js';
import { loadConversationMetadataIndex, type ConversationMetadataIndex } from './conversation-metadata.js';
import { resolveHydratedModelInfo } from './model-hydration-cache.js';
import { resolveNonAnonymousTupleConversationId } from './aggregate-events-helpers.js';
import {
  MAX_CACHED_CONV_TUPLES_PER_CONV,
  recordCachedAnonymousEventKey,
  tryRunConversationsSqlPushdown,
  type CachedConversationTupleIndex,
  type ConversationRawTuple,
} from './aggregate-conversations-sql-pushdown.js';
import {
  buildPinnedRevisionCte,
  rateProfilesLeftJoinSql,
  resolvedRatePriceExpr,
  selectRateLockByKeyStmt,
} from './ledger-storage.js';
import { resolvePinnedPageContext } from './pinned-snapshot.js';

export {
  derivePublicConversationId,
  normalizeConversationSortBy,
  normalizePublicConversationIdFilter,
  queryInMemoryUsageConversationsPage,
  type CachedConversationTupleIndex,
  type ConversationRawTuple,
  type UsageConversationRow,
  type UsageConversationSortBy,
  type UsageConversationsPage,
};

interface CachedConversationScope {
  metadataIndex: ConversationMetadataIndex;
  entries: MaterializedConversationEntry[];
  tupleIndex: CachedConversationTupleIndex | null;
}

const MAX_CACHED_CONVERSATION_SCOPES_PER_DB = 8;
const MAX_CACHED_CONVERSATION_SCOPES_GLOBAL = 8;
const V3_CONVERSATION_SELECT_COLS =
  'ei.event_key, ei.timestamp, ei.source_id, ei.legacy_event_key, ei.account_id, ei.account_email, ei.account_confidence, ei.env_kind, ei.env_id, ei.env_label, ei.trajectory_id, ei.model, ei.thinking_effort, ei.input_tokens, ei.output_tokens, ei.cached_tokens, ei.cache_write_tokens, ei.total_tokens, ei.streaming_duration_seconds, ei.turn_index, ei.db_file';
let conversationScopeCacheByDb = new WeakMap<DatabaseSync, Map<string, CachedConversationScope>>();
let conversationScopeCacheByKey = new Map<string, CachedConversationScope>();

export function buildConversationScopeCacheKey(params: {
  snapshot: LedgerSnapshot;
  period: string;
  effectiveCustomRange?: CustomDateRange;
  effectiveAccountId: string;
  effectiveTargetEmail: string;
  effectiveEnvId: string;
  effectiveLiveFiles: readonly string[];
}): string {
  const {
    snapshot,
    period,
    effectiveCustomRange,
    effectiveAccountId,
    effectiveTargetEmail,
    effectiveEnvId,
    effectiveLiveFiles,
  } = params;
  return JSON.stringify([
    snapshot.snapshotId ?? '',
    snapshot.revision,
    snapshot.rateRevision,
    snapshot.generatedAt,
    period,
    period === 'custom'
      ? [effectiveCustomRange?.startSec ?? 0, effectiveCustomRange?.endExclusiveSec ?? 0]
      : null,
    effectiveAccountId,
    effectiveTargetEmail,
    effectiveEnvId,
    effectiveLiveFiles,
    getModelMappingEpoch(),
    getRemoteRegistryRevision(),
    getActiveLocale(),
  ]);
}

function getCachedConversationScopeEntryFromMap(
  cache: Map<string, CachedConversationScope>,
  cacheKey: string,
  metadataIndex: ConversationMetadataIndex,
): CachedConversationScope | null {
  const hit = cache.get(cacheKey);
  if (!hit || hit.metadataIndex !== metadataIndex) return null;
  // Refresh LRU order
  cache.delete(cacheKey);
  cache.set(cacheKey, hit);
  return hit;
}

function setCachedConversationScopeInMap(
  cache: Map<string, CachedConversationScope>,
  cacheKey: string,
  metadataIndex: ConversationMetadataIndex,
  entries: MaterializedConversationEntry[],
  tupleIndex: CachedConversationTupleIndex | null,
  maxEntries: number,
): void {
  if (cache.has(cacheKey)) {
    cache.delete(cacheKey);
  } else if (cache.size >= maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(cacheKey, { metadataIndex, entries, tupleIndex });
}

function getCachedConversationScopeEntry(
  db: DatabaseSync,
  dbCacheKey: string | undefined,
  scopeKey: string,
  metadataIndex: ConversationMetadataIndex,
): CachedConversationScope | null {
  if (dbCacheKey) {
    return getCachedConversationScopeEntryFromMap(
      conversationScopeCacheByKey,
      `${dbCacheKey}\0${scopeKey}`,
      metadataIndex,
    );
  }
  const dbCache = conversationScopeCacheByDb.get(db);
  if (!dbCache) return null;
  return getCachedConversationScopeEntryFromMap(dbCache, scopeKey, metadataIndex);
}

export function lookupCachedConversationTuples(
  db: DatabaseSync,
  dbCacheKey: string | undefined,
  scopeKey: string,
  metadataIndex: ConversationMetadataIndex,
  conversationId: string,
):
  | { hit: false }
  | {
      hit: true;
      hasAnonymousRows: boolean;
      tuples: readonly ConversationRawTuple[] | null;
      anonEventKeys?: readonly string[] | null;
    } {
  const cleanDbKey = typeof dbCacheKey === 'string' && dbCacheKey.trim() ? dbCacheKey.trim() : undefined;
  const entry = getCachedConversationScopeEntry(db, cleanDbKey, scopeKey, metadataIndex);
  if (!entry || !entry.tupleIndex) return { hit: false };
  const { hasAnonymousRows, byConvId, anonEventKeysByConvId, anonIndexComplete } = entry.tupleIndex;
  const tuples = byConvId.get(conversationId);
  if (tuples !== undefined) {
    return { hit: true, hasAnonymousRows, tuples };
  }
  if (anonEventKeysByConvId.has(conversationId)) {
    return {
      hit: true,
      hasAnonymousRows: true,
      tuples: null,
      anonEventKeys: anonEventKeysByConvId.get(conversationId) ?? null,
    };
  }
  if (hasAnonymousRows && !anonIndexComplete) {
    return { hit: true, hasAnonymousRows: true, tuples: null, anonEventKeys: null };
  }
  return { hit: true, hasAnonymousRows, tuples: [] };
}

function setCachedConversationScope(
  db: DatabaseSync,
  dbCacheKey: string | undefined,
  scopeKey: string,
  metadataIndex: ConversationMetadataIndex,
  entries: MaterializedConversationEntry[],
  tupleIndex: CachedConversationTupleIndex | null,
): void {
  if (dbCacheKey) {
    setCachedConversationScopeInMap(
      conversationScopeCacheByKey,
      `${dbCacheKey}\0${scopeKey}`,
      metadataIndex,
      entries,
      tupleIndex,
      MAX_CACHED_CONVERSATION_SCOPES_GLOBAL,
    );
    return;
  }
  let dbCache = conversationScopeCacheByDb.get(db);
  if (!dbCache) {
    dbCache = new Map<string, CachedConversationScope>();
    conversationScopeCacheByDb.set(db, dbCache);
  }
  setCachedConversationScopeInMap(
    dbCache,
    scopeKey,
    metadataIndex,
    entries,
    tupleIndex,
    MAX_CACHED_CONVERSATION_SCOPES_PER_DB,
  );
}

function v3RowToSlimConversationEvent(row: Record<string, unknown>): LedgerEvent {
  const inputTokens = Number(row.input_tokens ?? 0);
  const outputTokens = Number(row.output_tokens ?? 0);
  const cachedTokens = Number(row.cached_tokens ?? 0);
  const cacheWriteTokens = Number(row.cache_write_tokens ?? 0);
  const totalTokens = Number(row.total_tokens ?? inputTokens + outputTokens + cachedTokens + cacheWriteTokens);
  const envKind = typeof row.env_kind === 'string' && row.env_kind === 'ssh' ? 'ssh' : 'local';
  const envId = typeof row.env_id === 'string' && row.env_id ? row.env_id : 'local';
  const envLabel = typeof row.env_label === 'string' ? row.env_label : '';
  const event: LedgerEvent = {
    event_key: String(row.event_key ?? ''),
    model: String(row.model ?? ''),
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cached_tokens: cachedTokens,
    total_tokens: totalTokens,
    timestamp_seconds: Number(row.timestamp ?? 0),
    environment_kind: envKind,
    environment_id: envId,
    ...(envLabel ? { environment_label: envLabel } : {}),
  };
  if (cacheWriteTokens > 0) event.cache_write_tokens = cacheWriteTokens;
  if (typeof row.source_id === 'string' && row.source_id) event.source_id = row.source_id;
  if (typeof row.legacy_event_key === 'string' && row.legacy_event_key) event.legacy_event_key = row.legacy_event_key;
  if (typeof row.account_id === 'string' && row.account_id) event.account_id = row.account_id;
  if (typeof row.account_email === 'string' && row.account_email) event.account_email = row.account_email;
  const accConf = typeof row.account_confidence === 'string' ? row.account_confidence : '';
  if (accConf === 'observed' || accConf === 'inferred' || accConf === 'unknown' || accConf === 'legacy') {
    event.account_confidence = accConf;
  }
  if (typeof row.trajectory_id === 'string' && row.trajectory_id) event.trajectory_id = row.trajectory_id;
  if (typeof row.thinking_effort === 'string' && row.thinking_effort) {
    event.thinking_effort = row.thinking_effort as LedgerEvent['thinking_effort'];
  }
  if (row.streaming_duration_seconds !== null && row.streaming_duration_seconds !== undefined) {
    const val = Number(row.streaming_duration_seconds);
    if (Number.isFinite(val)) event.streaming_duration_seconds = val;
  }
  if (row.turn_index !== null && row.turn_index !== undefined) {
    const val = Number(row.turn_index);
    if (Number.isSafeInteger(val)) event.turn_index = val;
  }
  if (typeof row.db_file === 'string' && row.db_file) event.db_file = row.db_file;
  return event;
}

export function clearLedgerConversationsCacheForDb(dbCacheKey?: string): void {
  if (!dbCacheKey) {
    conversationScopeCacheByKey.clear();
    return;
  }
  const prefix = `${dbCacheKey}\0`;
  for (const key of conversationScopeCacheByKey.keys()) {
    if (key.startsWith(prefix)) conversationScopeCacheByKey.delete(key);
  }
}

export function clearLedgerConversationsCacheForTests(): void {
  conversationScopeCacheByDb = new WeakMap<DatabaseSync, Map<string, CachedConversationScope>>();
  conversationScopeCacheByKey = new Map<string, CachedConversationScope>();
}

export function getLedgerConversationsCacheKeysForTests(): string[] {
  return [...conversationScopeCacheByKey.keys()];
}

export function ledgerConversationsPage(
  db: DatabaseSync,
  options: {
    snapshot: LedgerSnapshot;
    period: string;
    query: string;
    sortBy?: UsageConversationSortBy;
    offset: number;
    limit: number;
    targetEmail?: string;
    accountId?: string;
    environmentId?: string;
    customRange?: CustomDateRange;
    liveFiles?: string[];
    summariesDbPath?: string;
    dbCacheKey?: string;
  },
): UsageConversationsPage {
  const { snapshot } = options;
  const {
    effectiveCustomRange,
    snapshotAccId,
    effectiveAccountId,
    effectiveEnvId,
    start,
    end,
    colSrc,
    canUseAppendOnlyColumnar,
    canUseColumnarIndex: useColumnarIndex,
    hasProfiles,
  } = resolvePinnedPageContext(db, options);
  const pinnedMaxSeq = useColumnarIndex && canUseAppendOnlyColumnar ? snapshot.revision : null;
  const pinnedCte = useColumnarIndex ? null : buildPinnedRevisionCte(db, snapshot.revision);
  const profileJoin = rateProfilesLeftJoinSql('l', 'rp', hasProfiles);
  const priceExpr = resolvedRatePriceExpr('l', 'rp', hasProfiles);

  const effectiveLiveFiles = [
    ...new Set(
      (options.liveFiles ?? snapshot.liveFiles ?? []).filter(
        (f): f is string => typeof f === 'string' && f.trim().length > 0,
      ),
    ),
  ].sort();
  const effectiveIsEmailForm =
    effectiveAccountId !== 'all' && effectiveAccountId !== 'unattributed' && effectiveAccountId.includes('@');
  const rawEffectiveEmail =
    effectiveAccountId !== 'all' && effectiveAccountId !== 'unattributed'
      ? options.targetEmail?.trim().toLowerCase() || (effectiveIsEmailForm ? effectiveAccountId.toLowerCase() : '')
      : '';
  const canUsePinnedSnapshotEmail = Boolean(
    effectiveAccountId !== 'all' &&
      effectiveAccountId !== 'unattributed' &&
      !effectiveIsEmailForm &&
      effectiveAccountId === snapshotAccId &&
      typeof snapshot.resolvedAccountEmail === 'string' &&
      (!options.targetEmail?.trim() ||
        snapshot.resolvedAccountEmail === '' ||
        snapshot.resolvedAccountEmail === rawEffectiveEmail),
  );
  const effectiveTargetEmail = (() => {
    if (effectiveAccountId === 'all' || effectiveAccountId === 'unattributed') return '';
    if (canUsePinnedSnapshotEmail) return snapshot.resolvedAccountEmail!;
    if (!effectiveIsEmailForm && rawEffectiveEmail) {
      const conflicting = isEmailSharedAcrossMultipleIds(db, rawEffectiveEmail, {
        requestedAccountId: effectiveAccountId,
        useIndex: useColumnarIndex,
        maxRevision: useColumnarIndex ? (pinnedMaxSeq ?? undefined) : snapshot.revision,
        knownAccounts: snapshot.pinnedKnownAccounts,
        pinnedQuotaIdentityPairs: snapshot.pinnedQuotaIdentityPairs,
      });
      if (conflicting) return '';
    }
    return rawEffectiveEmail;
  })();

  const metadataIndex = loadConversationMetadataIndex(options.summariesDbPath);
  const scopeCacheKey = buildConversationScopeCacheKey({
    snapshot,
    period: options.period,
    effectiveCustomRange,
    effectiveAccountId,
    effectiveTargetEmail,
    effectiveEnvId,
    effectiveLiveFiles,
  });
  const dbCacheKey = typeof options.dbCacheKey === 'string' && options.dbCacheKey.trim()
    ? options.dbCacheKey.trim()
    : undefined;
  const cachedScope = getCachedConversationScopeEntry(db, dbCacheKey, scopeCacheKey, metadataIndex);
  if (cachedScope) {
    return sliceMaterializedConversationsPage(
      cachedScope.entries,
      normalizeConversationSortBy(options.sortBy),
      options.offset,
      options.limit,
      options.query,
    );
  }

  let rowIterable: Iterable<Record<string, unknown>>;
  if (useColumnarIndex) {
    const conditions = [colSrc.nonSyntheticActiveCond('ei')];
    const params: Array<string | number> = [];
    if (pinnedMaxSeq !== null) {
      conditions.push('ei.updated_seq <= ?');
      params.push(pinnedMaxSeq);
    }
    if (effectiveLiveFiles.length > 0) {
      conditions.push(`(ei.source_id<>'' OR ei.db_file NOT IN (${effectiveLiveFiles.map(() => '?').join(',')}))`);
      params.push(...effectiveLiveFiles);
    }
    if (options.period === 'custom' && effectiveCustomRange) {
      conditions.push('ei.timestamp>0 AND ei.timestamp>=? AND ei.timestamp<?');
      params.push(effectiveCustomRange.startSec, effectiveCustomRange.endExclusiveSec);
    } else if (options.period !== 'all') {
      conditions.push('ei.timestamp>=? AND ei.timestamp<?');
      params.push(start.getTime() / 1000, end.getTime() / 1000);
    }
    if (effectiveAccountId === 'unattributed') {
      conditions.push("ei.account_id='' AND ei.account_email=''");
    } else if (effectiveAccountId !== 'all') {
      if (effectiveIsEmailForm) {
        conditions.push('(ei.account_id=? OR ei.account_email_lower=?)');
        params.push(effectiveAccountId, effectiveTargetEmail || effectiveAccountId.toLowerCase());
      } else if (effectiveTargetEmail && hasLegacyEmailOnlyIndexRows(db, effectiveTargetEmail, pinnedMaxSeq)) {
        conditions.push("(ei.account_id=? OR (ei.account_id='' AND ei.account_email_lower=?))");
        params.push(effectiveAccountId, effectiveTargetEmail);
      } else {
        conditions.push('ei.account_id=?');
        params.push(effectiveAccountId);
      }
    }
    if (effectiveEnvId === 'local') {
      conditions.push("ei.env_kind='local'");
    } else if (effectiveEnvId !== 'all') {
      conditions.push("ei.env_kind='ssh' AND ei.env_id=?");
      params.push(effectiveEnvId);
    }
    const isUnfilteredFullScan =
      colSrc.isV3 &&
      pinnedMaxSeq === null &&
      options.period === 'all' &&
      effectiveAccountId === 'all' &&
      effectiveEnvId === 'all';
    const scanHint = isUnfilteredFullScan ? ' NOT INDEXED' : '';
    const whereSql = conditions.join(' AND ');
    if (colSrc.isV3 && pinnedMaxSeq === null) {
      const pushdown = tryRunConversationsSqlPushdown({
        db,
        revision: snapshot.revision,
        rateRevision: snapshot.rateRevision,
        whereSql,
        params,
        scanHint,
        hasProfiles,
        metadataIndex,
        canStampCleanRev: isUnfilteredFullScan && effectiveLiveFiles.length === 0,
      });
      if (pushdown.applied) {
        const materializedEntries = materializeConversationEntries(pushdown.buckets, metadataIndex);
        setCachedConversationScope(
          db,
          dbCacheKey,
          scopeCacheKey,
          metadataIndex,
          materializedEntries,
          pushdown.tupleIndex,
        );
        return sliceMaterializedConversationsPage(
          materializedEntries,
          normalizeConversationSortBy(options.sortBy),
          options.offset,
          options.limit,
          options.query,
        );
      }
    }
    const selectSql = colSrc.isV3
      ? `SELECT ${V3_CONVERSATION_SELECT_COLS}, ${priceExpr} AS unit_price, l.usd
         FROM events ei${scanHint}
         LEFT JOIN rate_locks l ON l.event_key=ei.event_key
         ${profileJoin}
         WHERE ${whereSql}`
      : `SELECT e.payload, ${priceExpr} AS unit_price, l.usd
         FROM event_index ei
         JOIN events e ON e.event_key=ei.event_key
         LEFT JOIN rate_locks l ON l.event_key=ei.event_key
         ${profileJoin}
         WHERE ${whereSql}`;
    rowIterable = db.prepare(selectSql).iterate(...params) as Iterable<Record<string, unknown>>;
  } else {
    const hasAnyAliases = Boolean(db.prepare('SELECT 1 AS ok FROM event_aliases LIMIT 1').get()?.ok);
    const hasAliasSequences =
      hasAnyAliases &&
      Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='event_alias_sequences'").get());
    const conditions = [
      ...(hasAnyAliases
        ? [
            hasAliasSequences
              ? 'NOT EXISTS(SELECT 1 FROM event_aliases a LEFT JOIN event_alias_sequences seq ON seq.legacy_key=a.legacy_key WHERE a.legacy_key=r.event_key AND COALESCE(seq.created_seq,0)<=?)'
              : 'NOT EXISTS(SELECT 1 FROM event_aliases a WHERE a.legacy_key=r.event_key)',
          ]
        : []),
      "(r.payload NOT LIKE '%recovered_%' OR COALESCE(json_extract(r.payload,'$.db_file'),'') NOT IN ('recovered_session.db','recovered_enterprise_session.db'))",
    ];
    const params: Array<string | number> = [...pinnedCte!.cteParams, ...(hasAliasSequences ? [snapshot.revision] : [])];
    if (effectiveLiveFiles.length > 0) {
      conditions.push(
        `(NULLIF(COALESCE(json_extract(r.payload,'$.source_id'),''),'') IS NOT NULL OR COALESCE(json_extract(r.payload,'$.db_file'),'') NOT IN (${effectiveLiveFiles.map(() => '?').join(',')}))`,
      );
      params.push(...effectiveLiveFiles);
    }
    if (options.period === 'custom' && effectiveCustomRange) {
      conditions.push('r.timestamp>0 AND r.timestamp>=? AND r.timestamp<?');
      params.push(effectiveCustomRange.startSec, effectiveCustomRange.endExclusiveSec);
    } else if (options.period !== 'all') {
      conditions.push('r.timestamp>=? AND r.timestamp<?');
      params.push(start.getTime() / 1000, end.getTime() / 1000);
    }
    db.function('gb_norm_trim', { deterministic: true }, (v: unknown) => (typeof v === 'string' ? v.trim() : ''));
    db.function('gb_norm_lower_trim', { deterministic: true }, (v: unknown) =>
      typeof v === 'string' ? v.trim().toLowerCase() : '',
    );
    if (effectiveAccountId === 'unattributed') {
      conditions.push("gb_norm_trim(json_extract(r.payload,'$.account_id'))=''");
      conditions.push("gb_norm_trim(json_extract(r.payload,'$.account_email'))=''");
    } else if (effectiveAccountId !== 'all') {
      if (effectiveIsEmailForm) {
        conditions.push(
          "(gb_norm_trim(json_extract(r.payload,'$.account_id'))=? OR gb_norm_lower_trim(json_extract(r.payload,'$.account_email'))=?)",
        );
        params.push(effectiveAccountId, effectiveTargetEmail || effectiveAccountId.toLowerCase());
      } else if (effectiveTargetEmail) {
        conditions.push(
          "(gb_norm_trim(json_extract(r.payload,'$.account_id'))=? OR (gb_norm_trim(json_extract(r.payload,'$.account_id'))='' AND gb_norm_lower_trim(json_extract(r.payload,'$.account_email'))=?))",
        );
        params.push(effectiveAccountId, effectiveTargetEmail);
      } else {
        conditions.push("gb_norm_trim(json_extract(r.payload,'$.account_id'))=?");
        params.push(effectiveAccountId);
      }
    }
    if (effectiveEnvId === 'local') {
      conditions.push("COALESCE(json_extract(r.payload,'$.environment_kind'),'local')='local'");
    } else if (effectiveEnvId !== 'all') {
      conditions.push("json_extract(r.payload,'$.environment_kind')='ssh'");
      conditions.push(
        "COALESCE(NULLIF(TRIM(json_extract(r.payload,'$.environment_id')),''), CASE WHEN NULLIF(TRIM(json_extract(r.payload,'$.environment_label')),'') IS NOT NULL THEN 'ssh:' || TRIM(json_extract(r.payload,'$.environment_label')) ELSE 'ssh' END)=?",
      );
      params.push(effectiveEnvId);
    }
    rowIterable = db
      .prepare(
        `${pinnedCte!.cteSql}
       SELECT r.payload, ${priceExpr} AS unit_price, l.usd
       FROM _pinned_revs r
       LEFT JOIN rate_locks l ON l.event_key=r.event_key
       ${profileJoin}
       WHERE ${conditions.join(' AND ')}`,
      )
      .iterate(...params) as Iterable<Record<string, unknown>>;
  }

  const selectLegacyLock = selectRateLockByKeyStmt(db, hasProfiles);
  const selectV3LegacyExtras =
    useColumnarIndex && colSrc.isV3 ? db.prepare('SELECT execution, extra_json FROM events WHERE event_key=?') : null;
  const parseUnitPriceCached = createCachedUnitPriceParser(256);
  const legacyLockVerifier = createLegacyRateLockVerifier(db);
  const buckets = new Map<string, ConversationAccumulator>();

  const collectTupleIndex = useColumnarIndex && colSrc.isV3;
  let scopeHasAnonymousRows = false;
  const tupleSetsByConvId = new Map<string, Map<string, ConversationRawTuple> | null>();
  const anonEventKeysByConvId = new Map<string, string[] | null>();
  const anonKeyState = { total: 0, complete: true };

  for (const row of rowIterable) {
    const isJsonPayload = typeof row.payload === 'string';
    const event = isJsonPayload ? (JSON.parse(row.payload as string) as LedgerEvent) : v3RowToSlimConversationEvent(row);
    const { resolved: resolvedModel, effort: resolvedEffort } = resolveHydratedModelInfo(
      event.model,
      event.thinking_effort,
    );
    let price = row.unit_price ? parseUnitPriceCached(String(row.unit_price)) : null;
    let existingUsd =
      row.usd !== null && row.usd !== undefined && Number.isFinite(Number(row.usd)) ? Number(row.usd) : null;
    if (!price && event.legacy_event_key) {
      let legacyCheckEvent: LedgerEvent = event;
      if (!isJsonPayload && selectV3LegacyExtras && event.event_key) {
        const extraRow = selectV3LegacyExtras.get(event.event_key) as
          | { execution?: unknown; extra_json?: unknown }
          | undefined;
        if (extraRow) {
          let aliasEnvs: string[] | undefined;
          if (typeof extraRow.extra_json === 'string' && extraRow.extra_json.length > 0) {
            try {
              const parsedExtra = JSON.parse(extraRow.extra_json) as { alias_environment_ids?: unknown };
              if (Array.isArray(parsedExtra?.alias_environment_ids)) {
                aliasEnvs = parsedExtra.alias_environment_ids.filter((v): v is string => typeof v === 'string');
              }
            } catch {
              // ignore malformed extra_json
            }
          }
          legacyCheckEvent = {
            ...event,
            ...(typeof extraRow.execution === 'string' && extraRow.execution ? { execution: extraRow.execution } : {}),
            ...(aliasEnvs ? { alias_environment_ids: aliasEnvs } : {}),
          };
        }
      }
      if (legacyLockVerifier.canInheritLegacyLock(event.event_key ?? '', event.legacy_event_key, legacyCheckEvent)) {
        const leg = selectLegacyLock.get(event.legacy_event_key) as { unit_price?: string; usd?: number } | undefined;
        if (leg?.unit_price) {
          price = parseUnitPriceCached(String(leg.unit_price));
          if (existingUsd === null && leg.usd !== null && leg.usd !== undefined && Number.isFinite(Number(leg.usd))) {
            existingUsd = Number(leg.usd);
          }
        }
      }
    }
    const cw = event.cache_write_tokens ?? 0;
    const lockedMissingCw = Boolean(
      price &&
        cw > 0 &&
        (() => {
          const eff = resolveContextTierPricing(price, event.input_tokens + event.cached_tokens + cw);
          return !Number.isFinite(eff.cacheWrite) || eff.cacheWrite! < 0;
        })(),
    );
    const cost =
      event.timestamp_seconds > 0
        ? !event.source_id && existingUsd !== null && price && !isUnpricedZeroSentinel(price) && !lockedMissingCw
          ? existingUsd
          : calculateLockedEventUsd(event, price)
        : null;
    accumulateConversationEvent(buckets, event, resolvedModel, cost, metadataIndex, resolvedEffort ?? '');

    if (collectTupleIndex) {
      const tupleConvId = resolveNonAnonymousTupleConversationId(row, metadataIndex.parentMap);
      if (tupleConvId === null) {
        scopeHasAnonymousRows = true;
        const anonConvId = derivePublicConversationId(event, metadataIndex.parentMap);
        recordCachedAnonymousEventKey(anonEventKeysByConvId, anonKeyState, anonConvId, event.event_key ?? '');
      } else {
        const existingMap = tupleSetsByConvId.get(tupleConvId);
        if (existingMap !== null) {
          const t0 = String(row.env_kind ?? 'local');
          const t1 = String(row.env_id ?? 'local');
          const t2 = String(row.env_label ?? '');
          const t3 = String(row.trajectory_id ?? '');
          const t4 = String(row.source_id ?? '');
          const t5 = String(row.db_file ?? '');
          const tupleKey = `${t0}\0${t1}\0${t2}\0${t3}\0${t4}\0${t5}`;
          let map = existingMap;
          if (!map) {
            map = new Map<string, ConversationRawTuple>();
            tupleSetsByConvId.set(tupleConvId, map);
          }
          if (!map.has(tupleKey)) {
            if (map.size >= MAX_CACHED_CONV_TUPLES_PER_CONV) {
              tupleSetsByConvId.set(tupleConvId, null);
            } else {
              map.set(tupleKey, [t0, t1, t2, t3, t4, t5]);
            }
          }
        }
      }
    }
  }

  let tupleIndex: CachedConversationTupleIndex | null = null;
  if (collectTupleIndex) {
    const byConvId = new Map<string, ConversationRawTuple[] | null>();
    for (const [cid, tMap] of tupleSetsByConvId.entries()) {
      byConvId.set(cid, tMap ? [...tMap.values()] : null);
    }
    tupleIndex = {
      hasAnonymousRows: scopeHasAnonymousRows,
      byConvId,
      anonEventKeysByConvId,
      anonIndexComplete: anonKeyState.complete,
    };
  }

  const materializedEntries = materializeConversationEntries(buckets, metadataIndex);
  setCachedConversationScope(db, dbCacheKey, scopeCacheKey, metadataIndex, materializedEntries, tupleIndex);

  return sliceMaterializedConversationsPage(
    materializedEntries,
    normalizeConversationSortBy(options.sortBy),
    options.offset,
    options.limit,
    options.query,
  );
}
