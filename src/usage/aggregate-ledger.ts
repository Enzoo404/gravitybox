import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import {
    addDailyTrendEvent,
    addHourlyTrendEvent,
    createLocalDatePartsResolver,
    fillDailyUsageGaps,
    sortDailyUsageTrends,
} from '../usage-summary-builder.js';
import type {
    AvailableAccountUsageOption,
    DailyTokenUsage,
    TokenUsageSummary,
} from '../usage-types.js';
import {
    finalizeHourlyTrendBuckets,
    formatCustomRangeCacheKey,
    resolveLocalPeriodBounds,
    startOfLocalDayOffset,
    WeightedSpeedTracker,
} from '../usage-speed.js';
import {
    calculateEstimatedUsd,
    computeActivePricingWindowSignature,
    lookupPricingEntry,
    resolveContextTierPricing,
    resolvePricingForTimestamp,
    type ApiPricing,
    type ApiPricingEntry,
} from '../pricing.js';
import { bt } from '../i18n.js';
import {
    buildAvailableEnvironments,
    buildPeriodEnvironmentBreakdown,
    createCachedUnitPriceParser,
    createEmptyPeriod,
    formatLocalDate,
    isUnpricedZeroSentinel,
    safeRollback,
    type AggHourlyBucketEntry,
    type AggModelBucket,
    type AggregateOptions,
    type EnvAggregateCounters,
    type IndexedLedgerRow,
    type LedgerSnapshot,
} from './aggregate-env-pricing.js';
import {
    MAX_BASE_SUMMARY_CACHE_ENTRIES,
    deleteAggregateIndexCacheKey,
    getOrCreateLedgerCacheMeta,
    resolveAggregateIndexCacheKey,
    type CachedLedgerIndex,
} from './aggregate-cache.js';
import {
    collectQuotaIdentityPairs,
    computePinnedIdentityDigest,
    isEmailSharedAcrossMultipleIds,
    matchesUsageAccountFilter,
    normalizePinnedKnownAccounts,
} from './aggregate-identity.js';
import {
    buildColumnarLedgerRangeWhere,
    createLegacyRateLockVerifier,
    isEventIndexCurrent,
} from './aggregate-index-query.js';
import {
    hydrateIndexRowFromColumnar,
    hydrateIndexRowFromPayload,
} from './aggregate-index-backfill.js';
import {
    addToAggModelMap,
    applyPeriodSpeedSummary,
    fillCustomRangeTrendGaps,
    finalizeAggModelMap,
    loadReceiptSyncTimes,
    runCustomRangeFastPath,
} from './aggregate-ledger-fastpath.js';
import { tryRunStandardSqlPushdown } from './aggregate-ledger-sql-pushdown.js';
import {
    createRateProfileEncoder,
    hasEventSeqColumns,
    hasRateProfilesTable,
    rateProfilesLeftJoinSql,
    resolvedRatePriceExpr,
    selectFirstEventSeq,
    selectRateLockByKeyStmt,
} from './ledger-storage.js';
import { resolveActiveEventsSource } from './ledger-schema-v3.js';

/** Streams indexed ledger rows on the worker. No full-history array reaches the UI process. */
export function aggregateLedger(db: DatabaseSync, options: AggregateOptions): TokenUsageSummary & {
    ledger_snapshot: LedgerSnapshot;
    healed_unpriced_count?: number;
} {
    const now = options.now;
    const {
        todayDate: today,
        tomorrowDate: tomorrow,
        sevenDaysDate: seven,
        thirtyDaysDate: thirty,
    } = resolveLocalPeriodBounds(now * 1000);
    const customRange = options.customRange;
    const periodCount = customRange ? 5 : 4;
    const periods = Array.from({ length: periodCount }, () => createEmptyPeriod());
    const periodEnvCounters = periods.map(() => ({
        localTokens: 0,
        sshTokens: 0,
        localRequests: 0,
        sshRequests: 0,
        localUsd: 0,
        sshUsd: 0,
    }));
    const models = periods.map(() => new Map<string, AggModelBucket>());
    const effortModels = periods.map(() => new Map<string, AggModelBucket>());
    const periodSpeedTrackers = periods.map(() => new WeightedSpeedTracker());
    const daily = new Map<string, DailyTokenUsage>(), hourly = new Map<number, AggHourlyBucketEntry>();
    const customDaily = customRange ? new Map<string, DailyTokenUsage>() : null;
    const customHourlyEnabled = Boolean(customRange && (customRange.isSingleDay || customRange.useHourly));
    const customHourly = customHourlyEnabled ? new Map<number, AggHourlyBucketEntry>() : null;
    const accounts = new Map<string, AvailableAccountUsageOption>();
    accounts.set('all', { id: 'all', label: bt('usage.all_accounts'), type: 'all', total_tokens: 0, request_count: 0 });
    for (const account of options.accounts)
        accounts.set(account.id, { ...account, label: account.email, type: 'account', total_tokens: 0, request_count: 0 });
    const dryRunLocks = options.dryRunRateLocks;
    const revision = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS revision FROM event_revisions').get()?.revision);
    let rateRevision = Number(db.prepare('SELECT COALESCE(MAX(version),0) AS version FROM rate_changes').get()?.version);
    const useColumnar = !dryRunLocks && isEventIndexCurrent(db, revision);
    const selectedAccountId = options.accountId && options.accountId.trim() ? options.accountId.trim() : 'all';
    const selectedEnvId = options.environmentId && options.environmentId.trim() ? options.environmentId.trim() : 'all';
    const selectedIsEmailForm = selectedAccountId !== 'all' && selectedAccountId !== 'unattributed' && selectedAccountId.includes('@');
    const rawTargetEmail = options.accounts.find(account => account.id === selectedAccountId)?.email.toLowerCase()
        ?? (selectedIsEmailForm ? selectedAccountId.toLowerCase() : '');
    const emailSharedAcrossIds = Boolean(
        selectedAccountId !== 'all' &&
        selectedAccountId !== 'unattributed' &&
        !selectedIsEmailForm &&
        rawTargetEmail &&
        isEmailSharedAcrossMultipleIds(db, rawTargetEmail, {
            requestedAccountId: selectedAccountId,
            useIndex: useColumnar,
            knownAccounts: options.accounts,
        })
    );
    const targetEmail = emailSharedAcrossIds ? '' : rawTargetEmail;
    const legacyLockVerifier = createLegacyRateLockVerifier(db);
    let unknownCount = 0, unknownTokens = 0, unattributedRequests = 0, unattributedTokens = 0;
    const extraPriceKeys = Object.keys(options.prices);
    const priceEntries = new Map<string, ApiPricingEntry | undefined>();
    const hasRateProfiles = !dryRunLocks && hasRateProfilesTable(db);
    const rateEncoder = dryRunLocks ? null : createRateProfileEncoder(db);
    const saveLock = dryRunLocks ? null : db.prepare('INSERT INTO rate_locks(event_key,unit_price,usd) VALUES(?,?,?) ON CONFLICT(event_key) DO UPDATE SET usd=excluded.usd,unit_price=excluded.unit_price');
    const liveFileSet = options.liveFiles ? new Set(options.liveFiles) : null;
    const knownById = new Map(options.accounts.map(acc => [acc.id, acc]));
    const knownEmailCounts = new Map<string, number>();
    for (const acc of options.accounts) {
        const em = acc.email.toLowerCase();
        knownEmailCounts.set(em, (knownEmailCounts.get(em) ?? 0) + 1);
    }
    const knownByEmail = new Map(
        options.accounts
            .filter(acc => (knownEmailCounts.get(acc.email.toLowerCase()) ?? 0) === 1)
            .map(acc => [acc.email.toLowerCase(), acc])
    );
    const sharedEmailCache = new Map<string, boolean>();
    const isSharedEmailCached = (em: string): boolean => {
        if (!em) return false;
        const hit = sharedEmailCache.get(em);
        if (hit !== undefined) return hit;
        const res = isEmailSharedAcrossMultipleIds(db, em, { useIndex: useColumnar, knownAccounts: options.accounts });
        sharedEmailCache.set(em, res);
        return res;
    };
    const envStats = new Map<string, EnvAggregateCounters>();
    const allSshEnvsSeen = new Map<string, string>();
    let minPositiveTs = Infinity;
    let changedRateMinSeq = Number.POSITIVE_INFINITY;
    let healedUnpricedCount = 0;
    const firstSequence = dryRunLocks ? null : db.prepare('SELECT MIN(seq) AS seq FROM event_revisions WHERE event_key=?');
    const firstSequenceFromEvents = !dryRunLocks && hasEventSeqColumns(db)
        ? db.prepare('SELECT created_seq AS seq FROM events WHERE event_key=?')
        : null;
    const compactPriceCache = new WeakMap<ApiPricing, { compact: ApiPricing; json: string }>();
    const getCompactPrice = (price: ApiPricing): { compact: ApiPricing; json: string } => {
        let hit = compactPriceCache.get(price);
        if (!hit) {
            const { intervals: _intervals, ...compact } = price as ApiPricing & { intervals?: unknown };
            const compactPrice = compact as ApiPricing;
            hit = { compact: compactPrice, json: JSON.stringify(compactPrice) };
            compactPriceCache.set(price, hit);
        }
        return hit;
    };
    let writeTxOpened = false;
    const ensureWriteTx = () => {
        if (!dryRunLocks && !writeTxOpened) {
            db.exec('BEGIN IMMEDIATE');
            writeTxOpened = true;
        }
    };
    const resolveIndexedCost = (
        rowItem: IndexedLedgerRow,
        allowWriteLock: boolean
    ): number | null => {
        const event = rowItem.event;
        if (event.timestamp_seconds <= 0 || !event.event_key) return null;
        let locked: ApiPricing | null = rowItem.lockedPrice;
        let existingUsd: number | null = rowItem.lockedUsd;
        let hasRawLock = rowItem.hasRawLock;
        let hasLegacyDryLock = false;
        if (dryRunLocks) {
            const dry = dryRunLocks.get(event.event_key);
            if (dry) {
                locked = parseUnitPrice(dry.unit_price);
                existingUsd = dry.usd;
                hasRawLock = true;
            } else if (!options.ignoreLegacyRates && event.legacy_event_key && legacyLockVerifier.canInheritLegacyLock(event.event_key, event.legacy_event_key, event)) {
                const legacyDry = dryRunLocks.get(event.legacy_event_key);
                if (legacyDry) {
                    locked = parseUnitPrice(legacyDry.unit_price);
                    if (existingUsd === null && legacyDry.usd !== undefined) existingUsd = Number(legacyDry.usd);
                    hasLegacyDryLock = true;
                }
            }
        }
        const key = event.model;
        let priceEntry = priceEntries.get(key);
        if (priceEntry === undefined && !priceEntries.has(key)) {
            priceEntry = lookupPricingEntry(options.prices, key)?.entry;
            priceEntries.set(key, priceEntry);
        }
        const zeroSentinel = isUnpricedZeroSentinel(locked);
        const cw = event.cache_write_tokens ?? 0;
        const promptTokens = event.input_tokens + event.cached_tokens + cw;
        const lockedEffective = locked && !zeroSentinel ? resolveContextTierPricing(locked, promptTokens) : null;
        const lockedMissingCw = Boolean(
            lockedEffective &&
            cw > 0 &&
            (!Number.isFinite(lockedEffective.cacheWrite) || lockedEffective.cacheWrite! < 0)
        );
        const canReuseLocked = Boolean(locked && !zeroSentinel && !lockedMissingCw);
        const price = canReuseLocked ? locked : resolvePricingForTimestamp(priceEntry, event.timestamp_seconds, key);
        const effectivePrice = canReuseLocked
            ? lockedEffective
            : (price ? resolveContextTierPricing(price, promptTokens) : null);
        if (
            !price ||
            (!canReuseLocked && isUnpricedZeroSentinel(price)) ||
            !effectivePrice ||
            (cw > 0 && (!Number.isFinite(effectivePrice.cacheWrite) || effectivePrice.cacheWrite! < 0))
        ) {
            return null;
        }
        const cost = canReuseLocked && !event.source_id && existingUsd !== null && existingUsd !== undefined
            ? Number(existingUsd)
            : calculateEstimatedUsd(event.input_tokens, event.output_tokens, event.cached_tokens, price, cw);
        if (allowWriteLock && !(dryRunLocks && hasLegacyDryLock && canReuseLocked) && (!hasRawLock || zeroSentinel || lockedMissingCw || existingUsd === null || Number(existingUsd) !== cost)) {
            const { compact, json: compactJson } = getCompactPrice(price);
            if (dryRunLocks) {
                dryRunLocks.set(event.event_key, { unit_price: compactJson, usd: cost });
            } else {
                ensureWriteTx();
                saveLock!.run(event.event_key, rateEncoder!.encode(compactJson), cost);
                rowItem.hasRawLock = true;
                rowItem.lockedPrice = compact;
                rowItem.lockedUsd = cost;
                if (changedRateMinSeq > 1) {
                    const firstSeq =
                        rowItem.createdSeq !== undefined && rowItem.createdSeq > 0
                            ? rowItem.createdSeq
                            : selectFirstEventSeq(db, event.event_key, {
                                  fromEvents: firstSequenceFromEvents,
                                  fromRevisions: firstSequence!,
                              });
                    changedRateMinSeq = Math.min(changedRateMinSeq, Number(firstSeq ?? 0));
                }
            }
            if (!canReuseLocked) healedUnpricedCount++;
        }
        return cost;
    };

    const tzOffset = today.getTimezoneOffset();
    const todayDateStr = formatLocalDate(today);
    const resolvedCacheKey = dryRunLocks ? null : resolveAggregateIndexCacheKey(db, options.cacheKey);
    const indexedCache: CachedLedgerIndex | null = resolvedCacheKey
        ? getOrCreateLedgerCacheMeta(resolvedCacheKey, revision, rateRevision, Boolean(options.ignoreLegacyRates), tzOffset)
        : null;
    const parseUnitPrice = createCachedUnitPriceParser(2048);
    const selectLock = dryRunLocks ? null : selectRateLockByKeyStmt(db, hasRateProfiles);
    const rateProfileJoin = rateProfilesLeftJoinSql('l', 'rp', hasRateProfiles);
    const ratePriceExpr = resolvedRatePriceExpr('l', 'rp', hasRateProfiles);
    const resolveLocalDateParts = createLocalDatePartsResolver();
    const ignoreLegacyRates = Boolean(options.ignoreLegacyRates);

    function* streamLedgerRows(range?: { startSec: number; endExclusiveSec: number }): Generator<IndexedLedgerRow> {
        const src = resolveActiveEventsSource(db);
        if (range) {
            if (useColumnar && !dryRunLocks) {
                const { whereSql, params } = buildColumnarLedgerRangeWhere({
                    db,
                    nonSyntheticActiveCond: src.nonSyntheticActiveCond('ei'),
                    startSec: range.startSec,
                    endExclusiveSec: range.endExclusiveSec,
                    selectedEnvId,
                    selectedAccountId,
                    selectedIsEmailForm,
                    targetEmail,
                });
                const createdSeqCol = src.isV3 ? ',ei.created_seq' : '';
                const stmt = db.prepare(
                    `SELECT ei.event_key,ei.timestamp,ei.account_id,ei.account_email,ei.account_email_lower,ei.account_confidence,
                            ei.env_kind,ei.env_id,ei.env_label,ei.model,ei.thinking_effort,
                            ei.input_tokens,ei.output_tokens,ei.cached_tokens,ei.cache_write_tokens,ei.total_tokens,
                            ei.streaming_duration_seconds,ei.ttft_seconds,ei.source_id,ei.db_file,ei.legacy_event_key,ei.is_synthetic,
                            ei.trajectory_id,ei.execution${createdSeqCol},
                            ${ratePriceExpr} AS unit_price,l.usd
                     FROM ${src.table} ei
                     LEFT JOIN rate_locks l ON l.event_key=ei.event_key
                     ${rateProfileJoin}
                     WHERE ${whereSql}`
                );
                for (const row of stmt.iterate(...params) as Iterable<Record<string, unknown>>) {
                    yield hydrateIndexRowFromColumnar(row, ignoreLegacyRates, selectLock, legacyLockVerifier, parseUnitPrice, resolveLocalDateParts);
                }
                return;
            }
            if (src.isV3) {
                const stmt = dryRunLocks
                    ? db.prepare(`SELECT e.event_key,e.timestamp,e.account_id,e.account_email,e.account_email_lower,e.account_confidence,
                                         e.env_kind,e.env_id,e.env_label,e.model,e.thinking_effort,
                                         e.input_tokens,e.output_tokens,e.cached_tokens,e.cache_write_tokens,e.total_tokens,
                                         e.streaming_duration_seconds,e.ttft_seconds,e.source_id,e.db_file,e.legacy_event_key,e.is_synthetic,
                                         e.trajectory_id,e.execution,e.created_seq
                                  FROM events e WHERE e.is_superseded=0 AND e.timestamp>=? AND e.timestamp<?`)
                    : db.prepare(`SELECT e.event_key,e.timestamp,e.account_id,e.account_email,e.account_email_lower,e.account_confidence,
                                         e.env_kind,e.env_id,e.env_label,e.model,e.thinking_effort,
                                         e.input_tokens,e.output_tokens,e.cached_tokens,e.cache_write_tokens,e.total_tokens,
                                         e.streaming_duration_seconds,e.ttft_seconds,e.source_id,e.db_file,e.legacy_event_key,e.is_synthetic,
                                         e.trajectory_id,e.execution,e.created_seq,
                                         ${ratePriceExpr} AS unit_price,l.usd
                                  FROM events e LEFT JOIN rate_locks l ON l.event_key=e.event_key ${rateProfileJoin}
                                  WHERE e.is_superseded=0 AND e.timestamp>=? AND e.timestamp<?`);
                for (const row of stmt.iterate(Math.max(1, range.startSec), range.endExclusiveSec) as Iterable<Record<string, unknown>>) {
                    yield hydrateIndexRowFromColumnar(row, ignoreLegacyRates, selectLock, legacyLockVerifier, parseUnitPrice, resolveLocalDateParts, dryRunLocks);
                }
                return;
            }
            const stmt = dryRunLocks
                ? db.prepare('SELECT e.payload FROM events e LEFT JOIN event_aliases a ON a.legacy_key=e.event_key WHERE a.legacy_key IS NULL AND e.timestamp>=? AND e.timestamp<?')
                : db.prepare(`SELECT e.payload,${ratePriceExpr} AS unit_price,l.usd FROM events e LEFT JOIN rate_locks l ON l.event_key=e.event_key ${rateProfileJoin} LEFT JOIN event_aliases a ON a.legacy_key=e.event_key WHERE a.legacy_key IS NULL AND e.timestamp>=? AND e.timestamp<?`);
            for (const row of stmt.iterate(Math.max(1, range.startSec), range.endExclusiveSec) as Iterable<Record<string, unknown>>) {
                yield hydrateIndexRowFromPayload(row, ignoreLegacyRates, selectLock, legacyLockVerifier, dryRunLocks, parseUnitPrice, resolveLocalDateParts);
            }
            return;
        }
        if (src.isV3) {
            // Unfiltered full-history v3 scan: bypass non-covering partial indexes (events_active_env_time)
            // so SQLite performs a sequential table scan instead of random primary-key lookups.
            const stmt = dryRunLocks
                ? db.prepare(`SELECT e.event_key,e.timestamp,e.account_id,e.account_email,e.account_email_lower,e.account_confidence,
                                     e.env_kind,e.env_id,e.env_label,e.model,e.thinking_effort,
                                     e.input_tokens,e.output_tokens,e.cached_tokens,e.cache_write_tokens,e.total_tokens,
                                     e.streaming_duration_seconds,e.ttft_seconds,e.source_id,e.db_file,e.legacy_event_key,e.is_synthetic,
                                     e.trajectory_id,e.execution,e.created_seq
                              FROM events e NOT INDEXED WHERE e.is_superseded=0`)
                : db.prepare(`SELECT e.event_key,e.timestamp,e.account_id,e.account_email,e.account_email_lower,e.account_confidence,
                                     e.env_kind,e.env_id,e.env_label,e.model,e.thinking_effort,
                                     e.input_tokens,e.output_tokens,e.cached_tokens,e.cache_write_tokens,e.total_tokens,
                                     e.streaming_duration_seconds,e.ttft_seconds,e.source_id,e.db_file,e.legacy_event_key,e.is_synthetic,
                                     e.trajectory_id,e.execution,e.created_seq,
                                     ${ratePriceExpr} AS unit_price,l.usd
                              FROM events e NOT INDEXED LEFT JOIN rate_locks l ON l.event_key=e.event_key ${rateProfileJoin}
                              WHERE e.is_superseded=0`);
            for (const row of stmt.iterate() as Iterable<Record<string, unknown>>) {
                yield hydrateIndexRowFromColumnar(row, ignoreLegacyRates, selectLock, legacyLockVerifier, parseUnitPrice, resolveLocalDateParts, dryRunLocks);
            }
            return;
        }
        // Full-ledger single-pass stream (frozen v2 fallback)
        const stmt = dryRunLocks
            ? db.prepare('SELECT e.payload FROM events e LEFT JOIN event_aliases a ON a.legacy_key=e.event_key WHERE a.legacy_key IS NULL')
            : db.prepare(`SELECT e.payload,${ratePriceExpr} AS unit_price,l.usd FROM events e LEFT JOIN rate_locks l ON l.event_key=e.event_key ${rateProfileJoin} LEFT JOIN event_aliases a ON a.legacy_key=e.event_key WHERE a.legacy_key IS NULL`);
        for (const row of stmt.iterate() as Iterable<Record<string, unknown>>) {
            yield hydrateIndexRowFromPayload(row, ignoreLegacyRates, selectLock, legacyLockVerifier, dryRunLocks, parseUnitPrice, resolveLocalDateParts);
        }
    }

    const getUnmatchedReceipts = (): { count: number; usd: number } => {
        if (indexedCache && !dryRunLocks && indexedCache.unmatchedReceipts) {
            return indexedCache.unmatchedReceipts;
        }
        const row = db.prepare('SELECT COUNT(*) AS count,COALESCE(SUM(l.usd),0) AS usd FROM rate_locks l LEFT JOIN events e ON e.event_key=l.event_key LEFT JOIN event_aliases a ON a.legacy_key=l.event_key WHERE e.event_key IS NULL AND a.legacy_key IS NULL').get();
        const res = { count: Number(row?.count ?? 0), usd: Number(row?.usd ?? 0) };
        if (indexedCache && !dryRunLocks) {
            indexedCache.unmatchedReceipts = res;
        }
        return res;
    };

    const { receiptSyncTimes, receiptStamp } = loadReceiptSyncTimes(db);
    const sortedLiveFiles = liveFileSet && liveFileSet.size > 0 ? [...liveFileSet].sort() : [];
    const pinnedKnownAccounts = normalizePinnedKnownAccounts(options.accounts);
    const pinnedQuotaIdentityPairs = collectQuotaIdentityPairs(db);
    const pinnedIdentityDigest = computePinnedIdentityDigest(pinnedKnownAccounts, pinnedQuotaIdentityPairs);

    const pricingWindowSig = computeActivePricingWindowSignature(options.prices, now);
    const baseSummaryKey = indexedCache && !dryRunLocks
        ? JSON.stringify([
            selectedAccountId,
            selectedEnvId,
            todayDateStr,
            tzOffset,
            pricingWindowSig,
            options.prices,
            sortedLiveFiles.length > 0 ? sortedLiveFiles : null,
            pinnedIdentityDigest,
            options.environments ?? null,
            options.remoteSyncRevision ?? 0,
            receiptStamp,
        ])
        : null;

    // Fast path: customRange query when base 4-period summary for the same scope/revision is already cached.
    // Streams only the target time window directly from SQLite indexes (events_active_* / event_index_* or events_time), keeping Worker memory O(1).
    const cachedBase = baseSummaryKey && customRange && indexedCache
        ? indexedCache.baseSummaryCache.get(baseSummaryKey)
        : undefined;
    if (cachedBase && customRange && indexedCache && baseSummaryKey) {
        return runCustomRangeFastPath({
            db,
            options,
            customRange,
            cachedBase,
            indexedCache,
            baseSummaryKey,
            resolvedCacheKey,
            revision,
            rateRevision,
            useColumnar,
            dryRunLocks,
            selectedAccountId,
            selectedEnvId,
            selectedIsEmailForm,
            targetEmail,
            liveFileSet,
            sortedLiveFiles,
            pinnedKnownAccounts,
            pinnedQuotaIdentityPairs,
            pinnedIdentityDigest,
            todayDateStr,
            tzOffset,
            extraPriceKeys,
            customDaily,
            customHourly,
            customHourlyEnabled,
            resolveLocalDateParts,
            streamLedgerRows,
            resolveIndexedCost,
            getWriteTxState: () => ({ writeTxOpened, changedRateMinSeq, healedUnpricedCount }),
            getUnmatchedReceipts,
        });
    }

    const todayStartSeconds = today.getTime() / 1000;
    const sevenStartSeconds = seven.getTime() / 1000;
    const thirtyStartSeconds = thirty.getTime() / 1000;
    const tomorrowStartSeconds = tomorrow.getTime() / 1000;

    let usedStandardSqlPushdown = false;
    if (useColumnar && !dryRunLocks) {
        const pushdownResult = tryRunStandardSqlPushdown({
            db,
            revision,
            rateRevision,
            selectedAccountId,
            selectedEnvId,
            selectedIsEmailForm,
            targetEmail,
            liveFileSet,
            customRange,
            todayStartSeconds,
            sevenStartSeconds,
            thirtyStartSeconds,
            tomorrowStartSeconds,
            periods,
            periodEnvCounters,
            models,
            effortModels,
            periodSpeedTrackers,
            daily,
            hourly,
            customDaily,
            customHourly,
            accounts,
            knownById,
            knownByEmail,
            isSharedEmailCached,
            envStats,
            allSshEnvsSeen,
            resolveLocalDateParts,
        });
        if (pushdownResult.applied) {
            usedStandardSqlPushdown = true;
            unknownCount = pushdownResult.unknownCount;
            unknownTokens = pushdownResult.unknownTokens;
            unattributedRequests = pushdownResult.unattributedRequests;
            unattributedTokens = pushdownResult.unattributedTokens;
            minPositiveTs = pushdownResult.minPositiveTs;
        }
    }

    try {
        if (!usedStandardSqlPushdown) {
            for (const rowItem of streamLedgerRows()) {
            const event = rowItem.event;
            if (rowItem.isSynthetic || (!event.source_id && event.db_file && liveFileSet?.has(event.db_file)))
                continue;

            const evEnv = rowItem.evEnv;
            if (evEnv.kind === 'ssh') {
                const prevLabel = allSshEnvsSeen.get(evEnv.id);
                if (!prevLabel || (prevLabel === evEnv.id && evEnv.label !== evEnv.id)) {
                    allSshEnvsSeen.set(evEnv.id, evEnv.label);
                }
            }

            const matchesEnv = selectedEnvId === 'all' || evEnv.id === selectedEnvId;
            const matchesAccount = matchesUsageAccountFilter(event.account_id, rowItem.accountEmailLower, selectedAccountId, targetEmail);

            if (event.account_id || event.account_email) {
                const owner = event.account_id
                    ? knownById.get(event.account_id)
                    : (rowItem.accountEmailLower && !isSharedEmailCached(rowItem.accountEmailLower)
                        ? knownByEmail.get(rowItem.accountEmailLower)
                        : undefined);
                const id = owner?.id ?? event.account_id ?? event.account_email!;
                const account = accounts.get(id) ?? { id, label: event.account_email ?? id, email: event.account_email, type: 'account' as const, total_tokens: 0, request_count: 0 };
                if (matchesEnv) {
                    account.total_tokens! += event.total_tokens;
                    account.request_count!++;
                }
                accounts.set(id, account);
            }
            if (matchesEnv) {
                if (!event.account_id && !event.account_email) { unattributedRequests++; unattributedTokens += event.total_tokens; }
                const all = accounts.get('all')!;
                all.total_tokens! += event.total_tokens;
                all.request_count!++;
            }

            if (!matchesAccount)
                continue;

            const cost = resolveIndexedCost(rowItem, matchesEnv);

            const prevEnvStat = envStats.get(evEnv.id) ?? {
                kind: evEnv.kind,
                hostLabel: evEnv.label,
                totalTokens: 0,
                requestCount: 0,
                estimatedUsd: 0,
            };
            if (evEnv.label && (!prevEnvStat.hostLabel || prevEnvStat.hostLabel === evEnv.id)) {
                prevEnvStat.hostLabel = evEnv.label;
            }
            prevEnvStat.totalTokens += event.total_tokens;
            prevEnvStat.requestCount += 1;
            prevEnvStat.estimatedUsd += cost ?? 0;
            envStats.set(evEnv.id, prevEnvStat);

            if (!matchesEnv)
                continue;

            const ts = event.timestamp_seconds;
            const inCustomRange = Boolean(
                customRange &&
                ts > 0 &&
                ts >= customRange.startSec &&
                ts < customRange.endExclusiveSec
            );
            const inToday = ts >= todayStartSeconds && ts < tomorrowStartSeconds;
            const inSeven = ts >= sevenStartSeconds && ts < tomorrowStartSeconds;
            const inThirty = ts >= thirtyStartSeconds && ts < tomorrowStartSeconds;
            const effort = event.thinking_effort;
            const effortBucketKey = effort ? `${event.model}\0${effort}` : `${event.model}\0`;
            const costVal = cost ?? 0;
            const cwVal = event.cache_write_tokens ?? 0;
            const isSsh = evEnv.kind === 'ssh';
            for (let index = 0; index < periodCount; index++) {
                const matchesPeriod =
                    index === 3 ||
                    (index === 0 ? inToday : index === 1 ? inSeven : index === 2 ? inThirty : inCustomRange);
                if (!matchesPeriod) continue;
                const result = periods[index]!;
                result.totals.input_tokens += event.input_tokens;
                result.totals.output_tokens += event.output_tokens;
                result.totals.cached_tokens += event.cached_tokens;
                result.totals.cache_write_tokens = (result.totals.cache_write_tokens ?? 0) + cwVal;
                result.totals.total_tokens += event.total_tokens;
                result.totals.request_count++;
                result.estimated_usd += costVal;
                periodSpeedTrackers[index]!.add(event);
                const envBucket = periodEnvCounters[index]!;
                if (isSsh) {
                    envBucket.sshTokens += event.total_tokens;
                    envBucket.sshRequests += 1;
                    envBucket.sshUsd += costVal;
                } else {
                    envBucket.localTokens += event.total_tokens;
                    envBucket.localRequests += 1;
                    envBucket.localUsd += costVal;
                }
                addToAggModelMap(models[index]!, event, cost, event.model);
                addToAggModelMap(effortModels[index]!, event, cost, effortBucketKey, effort);
            }
            if (ts <= 0) {
                unknownCount++;
                unknownTokens += event.total_tokens;
                continue;
            }
            if (inCustomRange && customDaily) {
                addDailyTrendEvent(customDaily, rowItem.localDate, event);
                if (customHourly) {
                    addHourlyTrendEvent(customHourly, { hourStartSec: rowItem.localHourStartSec, hourStr: rowItem.localHour, offsetSuffix: rowItem.localOffsetSuffix }, event);
                }
            }
            // 次日零点之后的轻微未来时钟偏移事件仍保留在 all_time 中，但不写入 daily_trends，防止 7/30 天趋势切片右移一天
            if (ts < tomorrowStartSeconds) {
                if (ts < minPositiveTs) minPositiveTs = ts;
                addDailyTrendEvent(daily, rowItem.localDate, event);
                if (inToday)
                    addHourlyTrendEvent(hourly, { hourStartSec: rowItem.localHourStartSec, hourStr: rowItem.localHour, offsetSuffix: rowItem.localOffsetSuffix }, event);
            }
            }
        }
        if (writeTxOpened) {
            if (Number.isFinite(changedRateMinSeq)) {
                db.prepare('INSERT INTO rate_changes VALUES((SELECT COALESCE(MAX(version),0)+1 FROM rate_changes),?)').run(changedRateMinSeq);
            }
            db.exec('COMMIT');
            rateRevision = Number(db.prepare('SELECT COALESCE(MAX(version),0) AS version FROM rate_changes').get()?.version);
            if (indexedCache) {
                indexedCache.rateRevision = rateRevision;
                indexedCache.unmatchedReceipts = undefined;
                indexedCache.baseSummaryCache.clear();
            }
        }
        if (!dryRunLocks && selectedAccountId === 'all' && selectedEnvId === 'all') {
            try {
                db.prepare("INSERT OR REPLACE INTO ledger_meta(key,value) VALUES('rates_reconciled_rev',?)").run(`${revision}:${rateRevision}`);
            } catch {
                // Read-only connection: leave rates_reconciled_rev unset so SQL pushdown stays safely disabled
            }
        }
    } catch (error) {
        if (writeTxOpened) {
            safeRollback(db);
            if (resolvedCacheKey) deleteAggregateIndexCacheKey(resolvedCacheKey);
        }
        throw error;
    }

    const { availableEnvironments, offlineSshHosts } = buildAvailableEnvironments(
        envStats,
        allSshEnvsSeen,
        options.environments,
        receiptSyncTimes
    );

    for (let index = 0; index < periodCount; index++) {
        const result = periods[index]!;
        const envCounter = periodEnvCounters[index]!;
        applyPeriodSpeedSummary(result, periodSpeedTrackers[index]!);
        result.by_model = finalizeAggModelMap(models[index]!, options.prices, extraPriceKeys, now);
        result.by_model_effort = finalizeAggModelMap(effortModels[index]!, options.prices, extraPriceKeys, now);
        result.priced_models = result.by_model.filter(model => model.priced).length;
        result.unpriced_models = result.by_model.length - result.priced_models;
        result.estimated_usd = Math.round(result.estimated_usd * 1e8) / 1e8;
        result.environment_breakdown = buildPeriodEnvironmentBreakdown(
            envCounter.localTokens,
            envCounter.sshTokens,
            envCounter.localRequests,
            envCounter.sshRequests,
            envCounter.localUsd,
            envCounter.sshUsd,
            offlineSshHosts
        );
    }
    let earliestStartDate = new Date(thirty);
    if (Number.isFinite(minPositiveTs)) {
        const minDate = startOfLocalDayOffset(minPositiveTs * 1000, 0);
        const maxHistoryCap = startOfLocalDayOffset(now * 1000, -365);
        const boundedMin = minDate < maxHistoryCap ? maxHistoryCap : minDate;
        if (boundedMin < earliestStartDate) earliestStartDate = boundedMin;
    }
    fillDailyUsageGaps(daily, earliestStartDate, today, formatLocalDate);
    fillCustomRangeTrendGaps(customRange, customDaily, customHourly, resolveLocalDateParts);
    const sortedDailyTrends = sortDailyUsageTrends(daily);
    const sortedTodayHourly = finalizeHourlyTrendBuckets(hourly.values());
    const availableAccountsList = [...accounts.values()];
    if (indexedCache && baseSummaryKey && !dryRunLocks) {
        indexedCache.baseSummaryCache.delete(baseSummaryKey);
        while (indexedCache.baseSummaryCache.size >= MAX_BASE_SUMMARY_CACHE_ENTRIES) {
            const oldestKey = indexedCache.baseSummaryCache.keys().next().value;
            if (oldestKey === undefined) break;
            indexedCache.baseSummaryCache.delete(oldestKey);
        }
        indexedCache.baseSummaryCache.set(baseSummaryKey, {
            today: periods[0]!,
            last_7_days: periods[1]!,
            last_30_days: periods[2]!,
            all_time: periods[3]!,
            daily_trends: sortedDailyTrends,
            today_hourly: sortedTodayHourly,
            available_accounts: availableAccountsList,
            available_environments: availableEnvironments,
            offlineSshHosts,
            unattributed_requests: unattributedRequests,
            unattributed_tokens: unattributedTokens,
            unknown_time_records: unknownCount,
            unknown_time_tokens: unknownTokens,
        });
    }
    const accountId = selectedAccountId;
    const snapshot: LedgerSnapshot = {
        revision,
        generatedAt: now,
        accountId,
        ...(accountId !== 'all' && accountId !== 'unattributed' ? { resolvedAccountEmail: targetEmail } : {}),
        pinnedKnownAccounts,
        pinnedQuotaIdentityPairs,
        environmentId: selectedEnvId,
        rateRevision,
        ...(customRange ? { customRange } : {}),
        ...(sortedLiveFiles.length > 0 ? { liveFiles: sortedLiveFiles } : {}),
    };
    const customHashPart = customRange ? [formatCustomRangeCacheKey(customRange)] : [];
    const hashInput = selectedEnvId === 'all'
        ? [revision, rateRevision, accountId, pinnedIdentityDigest, sortedLiveFiles, todayDateStr, tzOffset, options.prices, ...customHashPart]
        : [revision, rateRevision, accountId, selectedEnvId, pinnedIdentityDigest, sortedLiveFiles, todayDateStr, tzOffset, options.prices, ...customHashPart];
    const hash = createHash('sha256').update(JSON.stringify(hashInput)).digest('hex').slice(0, 20);
    snapshot.snapshotId = hash;
    if (!dryRunLocks) {
        db.prepare('INSERT INTO snapshot_pins VALUES(?,?,?) ON CONFLICT(snapshot_id) DO UPDATE SET expires=excluded.expires').run(hash, revision, Date.now() + 600000);
    }
    const receipts = getUnmatchedReceipts();
    return {
        unattributed_requests: unattributedRequests,
        unattributed_tokens: unattributedTokens,
        historical_amount_receipts: { unmatchedCount: receipts.count, unmatchedUsd: receipts.usd },
        today: periods[0]!,
        last_7_days: periods[1]!,
        last_30_days: periods[2]!,
        all_time: periods[3]!,
        ...(customRange ? {
            custom: periods[4]!,
            custom_range: customRange,
            custom_daily_trends: sortDailyUsageTrends(customDaily),
            ...(customHourlyEnabled && customHourly ? { custom_hourly: finalizeHourlyTrendBuckets(customHourly.values()) } : {}),
        } : {}),
        daily_trends: sortedDailyTrends,
        today_hourly: sortedTodayHourly,
        available_accounts: availableAccountsList,
        selected_account_id: accountId,
        available_environments: availableEnvironments,
        selected_environment_id: selectedEnvId,
        environment_breakdown: periods[3]!.environment_breakdown,
        ...(options.remoteSyncRevision !== undefined ? { remote_sync_revision: options.remoteSyncRevision } : {}),
        unknown_time_records: unknownCount,
        unknown_time_tokens: unknownTokens,
        databases_scanned: 0,
        generations_scanned: 0,
        skipped_large_records: 0,
        generated_at: now,
        snapshot_id: hash,
        availability: unknownCount ? 'partial' : 'complete',
        ledger_snapshot: snapshot,
        healed_unpriced_count: healedUnpricedCount,
    };
}
