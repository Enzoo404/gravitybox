import type { DatabaseSync } from 'node:sqlite';
import { bt, getActiveLocale } from '../i18n.js';
import { getModelMappingEpoch, getRemoteRegistryRevision } from '../model-catalog.js';
import { resolveContextTierPricing } from '../pricing.js';
import { resolveLocalPeriodBounds } from '../usage-speed.js';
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
  isEventIndexCurrent,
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
import { V3_EVENTS_SELECT_EVENT_COLS, resolveActiveEventsSource, v3RowToLedgerEvent } from './ledger-schema-v3.js';
import {
  buildPinnedRevisionCte,
  hasEventSeqColumns,
  hasRateProfilesTable,
  isAppendOnlySinceRevision,
  rateProfilesLeftJoinSql,
  resolvedRatePriceExpr,
  selectRateLockByKeyStmt,
} from './ledger-storage.js';

export {
  derivePublicConversationId,
  normalizeConversationSortBy,
  normalizePublicConversationIdFilter,
  queryInMemoryUsageConversationsPage,
  type UsageConversationRow,
  type UsageConversationSortBy,
  type UsageConversationsPage,
};

interface CachedConversationScope {
  metadataIndex: ConversationMetadataIndex;
  entries: MaterializedConversationEntry[];
}

const MAX_CACHED_CONVERSATION_SCOPES_PER_DB = 8;
const MAX_CACHED_CONVERSATION_SCOPES_GLOBAL = 8;
let conversationScopeCacheByDb = new WeakMap<DatabaseSync, Map<string, CachedConversationScope>>();
let conversationScopeCacheByKey = new Map<string, CachedConversationScope>();

function getCachedConversationScopeFromMap(
  cache: Map<string, CachedConversationScope>,
  cacheKey: string,
  metadataIndex: ConversationMetadataIndex,
): MaterializedConversationEntry[] | null {
  const hit = cache.get(cacheKey);
  if (!hit || hit.metadataIndex !== metadataIndex) return null;
  // Refresh LRU order
  cache.delete(cacheKey);
  cache.set(cacheKey, hit);
  return hit.entries;
}

function setCachedConversationScopeInMap(
  cache: Map<string, CachedConversationScope>,
  cacheKey: string,
  metadataIndex: ConversationMetadataIndex,
  entries: MaterializedConversationEntry[],
  maxEntries: number,
): void {
  if (cache.has(cacheKey)) {
    cache.delete(cacheKey);
  } else if (cache.size >= maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(cacheKey, { metadataIndex, entries });
}

function getCachedConversationScope(
  db: DatabaseSync,
  dbCacheKey: string | undefined,
  scopeKey: string,
  metadataIndex: ConversationMetadataIndex,
): MaterializedConversationEntry[] | null {
  if (dbCacheKey) {
    return getCachedConversationScopeFromMap(
      conversationScopeCacheByKey,
      `${dbCacheKey}\0${scopeKey}`,
      metadataIndex,
    );
  }
  const dbCache = conversationScopeCacheByDb.get(db);
  if (!dbCache) return null;
  return getCachedConversationScopeFromMap(dbCache, scopeKey, metadataIndex);
}

function setCachedConversationScope(
  db: DatabaseSync,
  dbCacheKey: string | undefined,
  scopeKey: string,
  metadataIndex: ConversationMetadataIndex,
  entries: MaterializedConversationEntry[],
): void {
  if (dbCacheKey) {
    setCachedConversationScopeInMap(
      conversationScopeCacheByKey,
      `${dbCacheKey}\0${scopeKey}`,
      metadataIndex,
      entries,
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
    MAX_CACHED_CONVERSATION_SCOPES_PER_DB,
  );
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
  if (
    !snapshot.snapshotId ||
    !db
      .prepare('SELECT 1 AS pinned FROM snapshot_pins WHERE snapshot_id=? AND expires>=?')
      .get(snapshot.snapshotId, Date.now())
  ) {
    throw Error(bt('usage.err.snapshot_expired'));
  }
  db.prepare('UPDATE snapshot_pins SET expires=? WHERE snapshot_id=?').run(Date.now() + 600000, snapshot.snapshotId);
  if (
    db
      .prepare('SELECT 1 AS changed FROM rate_changes WHERE version>? AND min_event_seq<=? LIMIT 1')
      .get(snapshot.rateRevision, snapshot.revision)
  ) {
    throw Error(bt('usage.err.rates_changed_reexport'));
  }
  const effectiveCustomRange = options.period === 'custom' ? (options.customRange ?? snapshot.customRange) : undefined;
  if (options.period === 'custom' && !effectiveCustomRange) {
    throw Error(bt('usage.err.custom_range_required', undefined, 'Custom date range is required'));
  }
  const snapshotAccId = snapshot.accountId && snapshot.accountId.trim() ? snapshot.accountId.trim() : 'all';
  const requestedAccId = options.accountId && options.accountId.trim() ? options.accountId.trim() : undefined;
  if (snapshotAccId !== 'all' && requestedAccId && requestedAccId !== snapshotAccId) {
    throw Error(bt('usage.err.snapshot_account_mismatch'));
  }
  const effectiveAccountId = requestedAccId ?? snapshotAccId;
  const snapshotEnvId = snapshot.environmentId && snapshot.environmentId.trim() ? snapshot.environmentId.trim() : 'all';
  const requestedEnvId =
    options.environmentId && options.environmentId.trim() ? options.environmentId.trim() : undefined;
  if (snapshotEnvId !== 'all' && requestedEnvId && requestedEnvId !== snapshotEnvId) {
    throw Error(bt('usage.err.snapshot_account_mismatch'));
  }
  const effectiveEnvId = requestedEnvId ?? snapshotEnvId;
  const {
    todayDate,
    tomorrowDate: end,
    sevenDaysDate,
    thirtyDaysDate,
  } = resolveLocalPeriodBounds(snapshot.generatedAt * 1000);
  const start = options.period === '7d' ? sevenDaysDate : options.period === '30d' ? thirtyDaysDate : todayDate;

  const colSrc = resolveActiveEventsSource(db);
  const currentRevision = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
  const isExactRevision = snapshot.revision === currentRevision;
  const canUseAppendOnlyColumnar =
    !isExactRevision &&
    snapshot.revision > 0 &&
    snapshot.revision < currentRevision &&
    colSrc.isV3 &&
    hasEventSeqColumns(db) &&
    isAppendOnlySinceRevision(db, snapshot.revision);
  const useColumnarIndex = (isExactRevision && isEventIndexCurrent(db, currentRevision)) || canUseAppendOnlyColumnar;
  const pinnedMaxSeq = useColumnarIndex && canUseAppendOnlyColumnar ? snapshot.revision : null;
  const pinnedCte = useColumnarIndex ? null : buildPinnedRevisionCte(db, snapshot.revision);
  const hasProfiles = hasRateProfilesTable(db);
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
  const scopeCacheKey = JSON.stringify([
    snapshot.snapshotId ?? '',
    snapshot.revision,
    snapshot.rateRevision,
    snapshot.generatedAt,
    options.period,
    options.period === 'custom'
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
  const dbCacheKey = typeof options.dbCacheKey === 'string' && options.dbCacheKey.trim()
    ? options.dbCacheKey.trim()
    : undefined;
  const cachedEntries = getCachedConversationScope(db, dbCacheKey, scopeCacheKey, metadataIndex);
  if (cachedEntries) {
    return sliceMaterializedConversationsPage(
      cachedEntries,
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
    const selectSql = colSrc.isV3
      ? `SELECT ${V3_EVENTS_SELECT_EVENT_COLS('ei')}, ${priceExpr} AS unit_price, l.usd
         FROM events ei
         LEFT JOIN rate_locks l ON l.event_key=ei.event_key
         ${profileJoin}
         WHERE ${conditions.join(' AND ')}`
      : `SELECT e.payload, ${priceExpr} AS unit_price, l.usd
         FROM event_index ei
         JOIN events e ON e.event_key=ei.event_key
         LEFT JOIN rate_locks l ON l.event_key=ei.event_key
         ${profileJoin}
         WHERE ${conditions.join(' AND ')}`;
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
  const parseUnitPriceCached = createCachedUnitPriceParser(256);
  const legacyLockVerifier = createLegacyRateLockVerifier(db);
  const buckets = new Map<string, ConversationAccumulator>();

  for (const row of rowIterable) {
    const event = typeof row.payload === 'string' ? (JSON.parse(row.payload) as LedgerEvent) : v3RowToLedgerEvent(row);
    const resolvedModel = resolveHydratedModelInfo(event.model, event.thinking_effort).resolved;
    let price = row.unit_price ? parseUnitPriceCached(String(row.unit_price)) : null;
    let existingUsd =
      row.usd !== null && row.usd !== undefined && Number.isFinite(Number(row.usd)) ? Number(row.usd) : null;
    if (
      !price &&
      event.legacy_event_key &&
      legacyLockVerifier.canInheritLegacyLock(event.event_key ?? '', event.legacy_event_key, event)
    ) {
      const leg = selectLegacyLock.get(event.legacy_event_key) as { unit_price?: string; usd?: number } | undefined;
      if (leg?.unit_price) {
        price = parseUnitPriceCached(String(leg.unit_price));
        if (existingUsd === null && leg.usd !== null && leg.usd !== undefined && Number.isFinite(Number(leg.usd))) {
          existingUsd = Number(leg.usd);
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
    accumulateConversationEvent(buckets, event, resolvedModel, cost, metadataIndex);
  }

  const materializedEntries = materializeConversationEntries(buckets, metadataIndex);
  setCachedConversationScope(db, dbCacheKey, scopeCacheKey, metadataIndex, materializedEntries);

  return sliceMaterializedConversationsPage(
    materializedEntries,
    normalizeConversationSortBy(options.sortBy),
    options.offset,
    options.limit,
    options.query,
  );
}
