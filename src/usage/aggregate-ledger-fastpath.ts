import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import {
    fillCustomDailyUsageGaps,
    fillCustomHourlyUsageGaps,
    sortDailyUsageTrends,
} from '../usage-summary-builder.js';
import {
    resolveDatabaseModelFullName,
    type CustomDateRange,
    type DailyTokenUsage,
    type LedgerEvent,
    type ModelTokenUsage,
    type TokenUsagePeriod,
    type TokenUsageSummary,
} from '../usage-types.js';
import {
    extractThinkingEffort,
    normalizeThinkingEffort,
    type ThinkingEffortLevel,
} from '../model-identity.js';
import {
    finalizeHourlyTrendBuckets,
    formatCustomRangeCacheKey,
    WeightedSpeedTracker,
} from '../usage-speed.js';
import {
    lookupPricingEntry,
    matchPricingKeys,
    priceStatus,
    resolvePricingForTimestamp,
    type ApiPricingEntry,
} from '../pricing.js';
import {
    buildPeriodEnvironmentBreakdown,
    createEmptyPeriod,
    formatLocalDate,
    safeRollback,
    type AggHourlyBucketEntry,
    type AggModelBucket,
    type AggregateOptions,
    type IndexedLedgerRow,
    type LedgerSnapshot,
} from './aggregate-env-pricing.js';
import {
    deleteAggregateIndexCacheKey,
    type AggLocalDateParts,
    type CachedBaseSummary,
    type CachedLedgerIndex,
} from './aggregate-cache.js';
import { matchesUsageAccountFilter } from './aggregate-identity.js';
import { hasLegacyEmailOnlyIndexRows } from './aggregate-index-query.js';
import {
    hasRateProfilesTable,
    rateProfilesLeftJoinSql,
    resolvedRatePriceExpr,
} from './ledger-storage.js';
import { resolveActiveEventsSource } from './ledger-schema-v3.js';

export function finalizeAggModelMap(
    map: Map<string, AggModelBucket>,
    prices: Record<string, ApiPricingEntry>,
    extraPriceKeys: string[],
    now: number
): ModelTokenUsage[] {
    return [...map.values()].map(({ speedTracker, thinking_effort, ...model }) => {
        const isPriced = model.unpriced_tokens === 0;
        const isPartial = model.unpriced_tokens > 0 && model.unpriced_tokens < model.total_tokens;
        const matchedPricingKey = matchPricingKeys(model.model, extraPriceKeys);
        const entry = lookupPricingEntry(prices, model.model)?.entry;
        const price = resolvePricingForTimestamp(entry, now, model.model);
        const speed = speedTracker.summary();
        return {
            ...model,
            ...(thinking_effort ? { thinking_effort } : {}),
            estimated_usd: Math.round(model.estimated_usd * 1e8) / 1e8,
            priced: isPriced,
            ...(isPartial ? { partiallyPriced: true } : {}),
            ...(isPriced || isPartial ? {
                pricingKey: matchedPricingKey,
                pricingStatus: price ? priceStatus(price, now * 1000) : 'historical',
                pricingProvenance: price?.provenance ?? null,
            } : {}),
            avg_output_tps: speed.avg_output_tps,
            median_output_tps: speed.median_output_tps,
            speed_sample_count: speed.speed_sample_count,
            speed_output_tokens: speed.speed_output_tokens,
            speed_duration_seconds: speed.speed_duration_seconds,
        };
    }).sort((a, b) =>
        b.total_tokens - a.total_tokens ||
        a.model.localeCompare(b.model) ||
        (a.thinking_effort ?? '').localeCompare(b.thinking_effort ?? '')
    );
}

export function addToAggModelMap(
    map: Map<string, AggModelBucket>,
    event: LedgerEvent,
    cost: number | null,
    bucketKey: string,
    thinkingEffort?: ThinkingEffortLevel
): void {
    let bucket = map.get(bucketKey);
    if (!bucket) {
        bucket = {
            model: event.model,
            ...(thinkingEffort ? { thinking_effort: thinkingEffort } : {}),
            input_tokens: 0,
            output_tokens: 0,
            cached_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 0,
            request_count: 0,
            estimated_usd: 0,
            unpriced_tokens: 0,
            speedTracker: new WeightedSpeedTracker(),
        };
        map.set(bucketKey, bucket);
    }
    bucket.input_tokens += event.input_tokens;
    bucket.output_tokens += event.output_tokens;
    bucket.cached_tokens += event.cached_tokens;
    bucket.cache_write_tokens += event.cache_write_tokens ?? 0;
    bucket.total_tokens += event.total_tokens;
    bucket.request_count++;
    bucket.estimated_usd += cost ?? 0;
    if (cost === null) bucket.unpriced_tokens += event.total_tokens;
    bucket.speedTracker.add(event);
}

export function addDailyTrendEvent(map: Map<string, DailyTokenUsage>, dateKey: string, event: LedgerEvent): void {
    let value = map.get(dateKey);
    if (!value) {
        value = { date: dateKey, input_tokens: 0, output_tokens: 0, cached_tokens: 0, cache_write_tokens: 0, total_tokens: 0, request_count: 0 };
        map.set(dateKey, value);
    }
    value.input_tokens += event.input_tokens;
    value.output_tokens += event.output_tokens;
    value.cached_tokens += event.cached_tokens;
    value.cache_write_tokens = (value.cache_write_tokens ?? 0) + (event.cache_write_tokens ?? 0);
    value.total_tokens += event.total_tokens;
    value.request_count++;
}

export function addHourlyBucketEvent(
    map: Map<number, AggHourlyBucketEntry>,
    hourStartSec: number,
    baseHourStr: string,
    offsetSuffix: string,
    event: LedgerEvent
): void {
    let entry = map.get(hourStartSec);
    if (!entry) {
        entry = {
            hourStartSec,
            baseHourStr,
            offsetSuffix,
            bucket: { hour: baseHourStr, input_tokens: 0, output_tokens: 0, cached_tokens: 0, cache_write_tokens: 0, total_tokens: 0, request_count: 0 },
        };
        map.set(hourStartSec, entry);
    }
    const value = entry.bucket;
    value.input_tokens += event.input_tokens;
    value.output_tokens += event.output_tokens;
    value.cached_tokens += event.cached_tokens;
    value.cache_write_tokens = (value.cache_write_tokens ?? 0) + (event.cache_write_tokens ?? 0);
    value.total_tokens += event.total_tokens;
    value.request_count++;
}

export function fillCustomRangeTrendGaps(
    customRange: CustomDateRange | undefined,
    customDaily: Map<string, DailyTokenUsage> | null,
    customHourly: Map<number, AggHourlyBucketEntry> | null,
    resolveLocalDateParts: (ts: number) => AggLocalDateParts
): void {
    if (customRange && customDaily) {
        fillCustomDailyUsageGaps(customDaily, customRange, formatLocalDate);
    }
    if (customRange && customHourly) {
        fillCustomHourlyUsageGaps(customHourly, customRange, (ts) => {
            const { localHour, localHourStartSec, localOffsetSuffix } = resolveLocalDateParts(ts);
            return localHour ? { hourStr: localHour, hourStartSec: localHourStartSec, offsetSuffix: localOffsetSuffix } : null;
        });
    }
}

export function applyPeriodSpeedSummary(result: TokenUsagePeriod, tracker: WeightedSpeedTracker): void {
    const periodSpeed = tracker.summary();
    result.totals.avg_output_tps = periodSpeed.avg_output_tps;
    result.totals.median_output_tps = periodSpeed.median_output_tps;
    result.totals.speed_sample_count = periodSpeed.speed_sample_count;
    result.totals.speed_output_tokens = periodSpeed.speed_output_tokens;
    result.totals.speed_duration_seconds = periodSpeed.speed_duration_seconds;
    result.avg_output_tps = periodSpeed.avg_output_tps;
    result.median_output_tps = periodSpeed.median_output_tps;
    result.speed_sample_count = periodSpeed.speed_sample_count;
    result.speed_output_tokens = periodSpeed.speed_output_tokens;
    result.speed_duration_seconds = periodSpeed.speed_duration_seconds;
}

export function loadReceiptSyncTimes(db: DatabaseSync): {
    receiptSyncTimes: Map<string, number>;
    receiptStamp: string;
} {
    let receiptStamp = '0';
    const receiptSyncTimes = new Map<string, number>();
    const hasEnvReceipts = Boolean(
        db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='sync_receipts_by_env'").get()?.ok
    );
    const hasSyncReceipts = Boolean(
        db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='sync_receipts'").get()?.ok
    );
    if (hasEnvReceipts) {
        for (const r of db.prepare('SELECT environment_id, MAX(committed_at) AS committed_at FROM sync_receipts_by_env GROUP BY environment_id').all() as Array<{ environment_id: string; committed_at: number }>) {
            if (typeof r.environment_id === 'string' && r.environment_id && Number(r.committed_at) > 0) {
                const ts = Number(r.committed_at);
                const prev = receiptSyncTimes.get(r.environment_id) ?? 0;
                if (ts > prev) receiptSyncTimes.set(r.environment_id, ts);
            }
        }
    }
    if (hasSyncReceipts) {
        const legacyReceiptSql = hasEnvReceipts
            ? 'SELECT s.environment_id, MAX(s.committed_at) AS committed_at FROM sync_receipts s WHERE NOT EXISTS (SELECT 1 FROM sync_receipts_by_env e WHERE e.environment_id = s.environment_id AND e.source_id = s.source_id) GROUP BY s.environment_id'
            : 'SELECT environment_id, MAX(committed_at) AS committed_at FROM sync_receipts GROUP BY environment_id';
        for (const r of db.prepare(legacyReceiptSql).all() as Array<{ environment_id: string; committed_at: number }>) {
            if (typeof r.environment_id === 'string' && r.environment_id && Number(r.committed_at) > 0) {
                const ts = Number(r.committed_at);
                const prev = receiptSyncTimes.get(r.environment_id) ?? 0;
                if (ts > prev) receiptSyncTimes.set(r.environment_id, ts);
            }
        }
    }
    if (receiptSyncTimes.size > 0) {
        const receiptPairs = [...receiptSyncTimes.entries()]
            .map(([envId, ts]) => `${envId}:${ts}`)
            .sort();
        receiptStamp = receiptPairs.join(',');
    }
    return { receiptSyncTimes, receiptStamp };
}

export interface CustomRangeFastPathParams {
    db: DatabaseSync;
    options: AggregateOptions;
    customRange: CustomDateRange;
    cachedBase: CachedBaseSummary;
    indexedCache: CachedLedgerIndex;
    baseSummaryKey: string;
    resolvedCacheKey: string | null;
    revision: number;
    rateRevision: number;
    useColumnar: boolean;
    dryRunLocks: Map<string, { unit_price: string; usd: number }> | undefined;
    selectedAccountId: string;
    selectedEnvId: string;
    selectedIsEmailForm: boolean;
    targetEmail: string;
    liveFileSet: Set<string> | null;
    sortedLiveFiles: string[];
    pinnedKnownAccounts: Array<{ id: string; email: string }>;
    pinnedQuotaIdentityPairs: Array<[string, string]>;
    pinnedIdentityDigest: string;
    todayDateStr: string;
    tzOffset: number;
    extraPriceKeys: string[];
    customDaily: Map<string, DailyTokenUsage> | null;
    customHourly: Map<number, AggHourlyBucketEntry> | null;
    customHourlyEnabled: boolean;
    resolveLocalDateParts: (ts: number) => AggLocalDateParts;
    streamLedgerRows: (range?: { startSec: number; endExclusiveSec: number }) => Generator<IndexedLedgerRow>;
    resolveIndexedCost: (rowItem: IndexedLedgerRow, allowWriteLock: boolean) => number | null;
    getWriteTxState: () => { writeTxOpened: boolean; changedRateMinSeq: number; healedUnpricedCount: number };
    getUnmatchedReceipts: () => { count: number; usd: number };
}

export function runCustomRangeFastPath(ctx: CustomRangeFastPathParams): TokenUsageSummary & {
    ledger_snapshot: LedgerSnapshot;
    healed_unpriced_count?: number;
} {
    const {
        db,
        options,
        customRange,
        cachedBase,
        indexedCache,
        baseSummaryKey,
        resolvedCacheKey,
        revision,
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
        getWriteTxState,
        getUnmatchedReceipts,
    } = ctx;
    let { rateRevision } = ctx;
    const now = options.now;

    indexedCache.baseSummaryCache.delete(baseSummaryKey);
    indexedCache.baseSummaryCache.set(baseSummaryKey, cachedBase);

    const customResult = createEmptyPeriod();
    const customEnvCounter = {
        localTokens: 0,
        sshTokens: 0,
        localRequests: 0,
        sshRequests: 0,
        localUsd: 0,
        sshUsd: 0,
    };
    const customModelMap = new Map<string, AggModelBucket>();
    const customEffortMap = new Map<string, AggModelBucket>();
    const customSpeedTracker = new WeightedSpeedTracker();

    let usedSqlPushdown = false;
    let ratesReconciledForCurrentRev = false;
    if (useColumnar && !dryRunLocks) {
        try {
            const recRow = db.prepare("SELECT value FROM ledger_meta WHERE key='rates_reconciled_rev'").get() as { value?: unknown } | undefined;
            ratesReconciledForCurrentRev = recRow?.value === `${revision}:${rateRevision}`;
        } catch {
            ratesReconciledForCurrentRev = false;
        }
    }
    if (useColumnar && !dryRunLocks && ratesReconciledForCurrentRev) {
        const src = resolveActiveEventsSource(db);
        const conds = [src.nonSyntheticActiveCond('ei'), 'ei.timestamp>=?', 'ei.timestamp<?'];
        const params: Array<string | number> = [Math.max(1, customRange.startSec), customRange.endExclusiveSec];
        if (liveFileSet && liveFileSet.size > 0) {
            const liveList = [...liveFileSet];
            conds.push(`(ei.source_id<>'' OR ei.db_file NOT IN (${liveList.map(() => '?').join(',')}))`);
            params.push(...liveList);
        }
        if (selectedEnvId === 'local') {
            conds.push("ei.env_kind='local'");
        } else if (selectedEnvId !== 'all') {
            conds.push("ei.env_kind='ssh' AND ei.env_id=?");
            params.push(selectedEnvId);
        }
        if (selectedAccountId === 'unattributed') {
            conds.push("ei.account_id='' AND ei.account_email=''");
        } else if (selectedAccountId !== 'all') {
            if (selectedIsEmailForm) {
                conds.push('(ei.account_id=? OR ei.account_email_lower=?)');
                params.push(selectedAccountId, targetEmail || selectedAccountId.toLowerCase());
            } else if (targetEmail && hasLegacyEmailOnlyIndexRows(db, targetEmail)) {
                conds.push("(ei.account_id=? OR (ei.account_id='' AND ei.account_email_lower=?))");
                params.push(selectedAccountId, targetEmail);
            } else {
                conds.push('ei.account_id=?');
                params.push(selectedAccountId);
            }
        }
        const whereSql = conds.join(' AND ');
        const hasProfiles = hasRateProfilesTable(db);
        const profileJoin = rateProfilesLeftJoinSql('l', 'rp', hasProfiles);
        const priceExpr = resolvedRatePriceExpr('l', 'rp', hasProfiles);
        // P1-12: Allow SQL pushdown for verified zero-price locks (provenance.verification IN ('user','confirmed')
        // or zero-token rows) and for contextTiers locks where top-level cacheWrite is valid non-negative and
        // no tier explicitly overrides cacheWrite with a negative value (omitted tier cacheWrite inherits top-level per resolveContextTierPricing).
        const needsPerRowPricing = db.prepare(
            `SELECT 1 AS hit FROM ${src.table} ei
             LEFT JOIN rate_locks l ON l.event_key=ei.event_key
             ${profileJoin}
             WHERE ${whereSql} AND (
               l.event_key IS NULL OR
               l.usd < 0 OR
               (l.usd = 0 AND ei.total_tokens > 0 AND COALESCE(json_extract(${priceExpr}, '$.provenance.verification'), '') NOT IN ('user', 'confirmed')) OR
               (ei.cache_write_tokens > 0 AND (
                 json_extract(${priceExpr}, '$.cacheWrite') IS NULL OR
                 json_extract(${priceExpr}, '$.cacheWrite') < 0 OR
                 (
                   json_extract(${priceExpr}, '$.contextTiers') IS NOT NULL AND
                   EXISTS (
                     SELECT 1 FROM json_each(${priceExpr}, '$.contextTiers') jt
                     WHERE json_extract(jt.value, '$.cacheWrite') IS NOT NULL
                       AND json_extract(jt.value, '$.cacheWrite') < 0
                   )
                 )
               ))
             )
             LIMIT 1`
        ).get(...params);

        if (!needsPerRowPricing) {
            usedSqlPushdown = true;
            const groupedRows = db.prepare(
                `SELECT ei.model, ei.thinking_effort, ei.env_kind,
                        COUNT(*) AS req_cnt,
                        TOTAL(ei.input_tokens) AS in_tok,
                        TOTAL(ei.output_tokens) AS out_tok,
                        TOTAL(ei.cached_tokens) AS ca_tok,
                        TOTAL(ei.cache_write_tokens) AS cw_tok,
                        TOTAL(ei.total_tokens) AS tot_tok,
                        TOTAL(l.usd) AS sum_usd,
                        TOTAL(CASE WHEN ei.output_tokens>=10 AND ei.streaming_duration_seconds>=0.1 THEN ei.output_tokens ELSE 0 END) AS spd_out,
                        TOTAL(CASE WHEN ei.output_tokens>=10 AND ei.streaming_duration_seconds>=0.1 THEN ei.streaming_duration_seconds ELSE 0 END) AS spd_dur,
                        TOTAL(CASE WHEN ei.output_tokens>=10 AND ei.streaming_duration_seconds>=0.1 THEN 1 ELSE 0 END) AS spd_cnt
                 FROM ${src.table} ei
                 JOIN rate_locks l ON l.event_key=ei.event_key
                 WHERE ${whereSql}
                 GROUP BY ei.model, ei.thinking_effort, ei.env_kind`
            ).all(...params) as Array<Record<string, unknown>>;

            const mergeBucket = (
                map: Map<string, AggModelBucket>,
                bucketKey: string,
                model: string,
                thinkingEffort: ThinkingEffortLevel | undefined,
                reqCnt: number,
                inTok: number,
                outTok: number,
                caTok: number,
                cwTok: number,
                totTok: number,
                sumUsd: number,
                spdOut: number,
                spdDur: number,
                spdCnt: number
            ) => {
                let bucket = map.get(bucketKey);
                if (!bucket) {
                    bucket = {
                        model,
                        ...(thinkingEffort ? { thinking_effort: thinkingEffort } : {}),
                        input_tokens: 0,
                        output_tokens: 0,
                        cached_tokens: 0,
                        cache_write_tokens: 0,
                        total_tokens: 0,
                        request_count: 0,
                        estimated_usd: 0,
                        unpriced_tokens: 0,
                        speedTracker: new WeightedSpeedTracker(),
                    };
                    map.set(bucketKey, bucket);
                }
                bucket.input_tokens += inTok;
                bucket.output_tokens += outTok;
                bucket.cached_tokens += caTok;
                bucket.cache_write_tokens += cwTok;
                bucket.total_tokens += totTok;
                bucket.request_count += reqCnt;
                bucket.estimated_usd += sumUsd;
                if (spdCnt > 0 && spdDur > 0 && spdOut > 0) {
                    bucket.speedTracker.addAggregate(spdOut, spdDur, spdCnt);
                }
            };

            for (const g of groupedRows) {
                const rawModel = String(g.model ?? '');
                const rawEff = typeof g.thinking_effort === 'string' && g.thinking_effort ? g.thinking_effort : undefined;
                const effort = normalizeThinkingEffort(rawEff) ?? (rawModel ? extractThinkingEffort(rawModel) : undefined);
                const model = resolveDatabaseModelFullName(rawModel, null);
                const reqCnt = Number(g.req_cnt ?? 0);
                const inTok = Number(g.in_tok ?? 0);
                const outTok = Number(g.out_tok ?? 0);
                const caTok = Number(g.ca_tok ?? 0);
                const cwTok = Number(g.cw_tok ?? 0);
                const totTok = Number(g.tot_tok ?? 0);
                const sumUsd = Number(g.sum_usd ?? 0);
                const spdOut = Number(g.spd_out ?? 0);
                const spdDur = Number(g.spd_dur ?? 0);
                const spdCnt = Number(g.spd_cnt ?? 0);

                customResult.totals.input_tokens += inTok;
                customResult.totals.output_tokens += outTok;
                customResult.totals.cached_tokens += caTok;
                customResult.totals.cache_write_tokens = (customResult.totals.cache_write_tokens ?? 0) + cwTok;
                customResult.totals.total_tokens += totTok;
                customResult.totals.request_count += reqCnt;
                customResult.estimated_usd += sumUsd;
                if (spdCnt > 0 && spdDur > 0 && spdOut > 0) {
                    customSpeedTracker.addAggregate(spdOut, spdDur, spdCnt);
                }
                if (g.env_kind === 'ssh') {
                    customEnvCounter.sshTokens += totTok;
                    customEnvCounter.sshRequests += reqCnt;
                    customEnvCounter.sshUsd += sumUsd;
                } else {
                    customEnvCounter.localTokens += totTok;
                    customEnvCounter.localRequests += reqCnt;
                    customEnvCounter.localUsd += sumUsd;
                }
                mergeBucket(customModelMap, model, model, undefined, reqCnt, inTok, outTok, caTok, cwTok, totTok, sumUsd, spdOut, spdDur, spdCnt);
                mergeBucket(customEffortMap, `${model}\0${effort ?? ''}`, model, effort, reqCnt, inTok, outTok, caTok, cwTok, totTok, sumUsd, spdOut, spdDur, spdCnt);
            }

            if (customDaily) {
                const quarterBuckets = db.prepare(
                    `SELECT CAST(ei.timestamp / 900 AS INTEGER) AS q_bucket,
                            COUNT(*) AS req_cnt,
                            TOTAL(ei.input_tokens) AS in_tok,
                            TOTAL(ei.output_tokens) AS out_tok,
                            TOTAL(ei.cached_tokens) AS ca_tok,
                            TOTAL(ei.cache_write_tokens) AS cw_tok,
                            TOTAL(ei.total_tokens) AS tot_tok
                     FROM ${src.table} ei
                     WHERE ${whereSql}
                     GROUP BY q_bucket`
                ).all(...params) as Array<Record<string, unknown>>;
                const addAggDailyTrend = (map: Map<string, DailyTokenUsage>, dateKey: string, row: Record<string, unknown>) => {
                    let value = map.get(dateKey);
                    if (!value) {
                        value = { date: dateKey, input_tokens: 0, output_tokens: 0, cached_tokens: 0, cache_write_tokens: 0, total_tokens: 0, request_count: 0 };
                        map.set(dateKey, value);
                    }
                    value.input_tokens += Number(row.in_tok ?? 0);
                    value.output_tokens += Number(row.out_tok ?? 0);
                    value.cached_tokens += Number(row.ca_tok ?? 0);
                    value.cache_write_tokens = (value.cache_write_tokens ?? 0) + Number(row.cw_tok ?? 0);
                    value.total_tokens += Number(row.tot_tok ?? 0);
                    value.request_count += Number(row.req_cnt ?? 0);
                };
                for (const qb of quarterBuckets) {
                    const tsSample = Number(qb.q_bucket ?? 0) * 900;
                    const { localDate, localHour, localHourStartSec, localOffsetSuffix } = resolveLocalDateParts(tsSample);
                    if (!localDate) continue;
                    addAggDailyTrend(customDaily, localDate, qb);
                    if (customHourly) {
                        let hEntry = customHourly.get(localHourStartSec);
                        if (!hEntry) {
                            hEntry = {
                                hourStartSec: localHourStartSec,
                                baseHourStr: localHour,
                                offsetSuffix: localOffsetSuffix,
                                bucket: { hour: localHour, input_tokens: 0, output_tokens: 0, cached_tokens: 0, cache_write_tokens: 0, total_tokens: 0, request_count: 0 },
                            };
                            customHourly.set(localHourStartSec, hEntry);
                        }
                        hEntry.bucket.input_tokens += Number(qb.in_tok ?? 0);
                        hEntry.bucket.output_tokens += Number(qb.out_tok ?? 0);
                        hEntry.bucket.cached_tokens += Number(qb.ca_tok ?? 0);
                        hEntry.bucket.cache_write_tokens = (hEntry.bucket.cache_write_tokens ?? 0) + Number(qb.cw_tok ?? 0);
                        hEntry.bucket.total_tokens += Number(qb.tot_tok ?? 0);
                        hEntry.bucket.request_count += Number(qb.req_cnt ?? 0);
                    }
                }
            }
        }
    }

    try {
        if (!usedSqlPushdown) {
            for (const rowItem of streamLedgerRows({ startSec: customRange.startSec, endExclusiveSec: customRange.endExclusiveSec })) {
                const event = rowItem.event;
                if (rowItem.isSynthetic || (!event.source_id && event.db_file && liveFileSet?.has(event.db_file)))
                    continue;
                const evEnv = rowItem.evEnv;
                if (selectedEnvId !== 'all' && evEnv.id !== selectedEnvId)
                    continue;
                if (selectedAccountId !== 'all') {
                    if (!matchesUsageAccountFilter(event.account_id, rowItem.accountEmailLower, selectedAccountId, targetEmail)) {
                        continue;
                    }
                }
                const cost = resolveIndexedCost(rowItem, true);
                customResult.totals.input_tokens += event.input_tokens;
                customResult.totals.output_tokens += event.output_tokens;
                customResult.totals.cached_tokens += event.cached_tokens;
                customResult.totals.cache_write_tokens = (customResult.totals.cache_write_tokens ?? 0) + (event.cache_write_tokens ?? 0);
                customResult.totals.total_tokens += event.total_tokens;
                customResult.totals.request_count++;
                customResult.estimated_usd += cost ?? 0;
                customSpeedTracker.add(event);
                if (evEnv.kind === 'ssh') {
                    customEnvCounter.sshTokens += event.total_tokens;
                    customEnvCounter.sshRequests += 1;
                    customEnvCounter.sshUsd += cost ?? 0;
                } else {
                    customEnvCounter.localTokens += event.total_tokens;
                    customEnvCounter.localRequests += 1;
                    customEnvCounter.localUsd += cost ?? 0;
                }
                addToAggModelMap(customModelMap, event, cost, event.model);
                const effort = event.thinking_effort;
                addToAggModelMap(customEffortMap, event, cost, `${event.model}\0${effort ?? ''}`, effort);
                if (customDaily) {
                    addDailyTrendEvent(customDaily, rowItem.localDate, event);
                    if (customHourly) {
                        addHourlyBucketEvent(customHourly, rowItem.localHourStartSec, rowItem.localHour, rowItem.localOffsetSuffix, event);
                    }
                }
            }
        }
        const txState = getWriteTxState();
        if (txState.writeTxOpened) {
            if (Number.isFinite(txState.changedRateMinSeq)) {
                db.prepare('INSERT INTO rate_changes VALUES((SELECT COALESCE(MAX(version),0)+1 FROM rate_changes),?)').run(txState.changedRateMinSeq);
            }
            db.exec('COMMIT');
            rateRevision = Number(db.prepare('SELECT COALESCE(MAX(version),0) AS version FROM rate_changes').get()?.version);
            indexedCache.rateRevision = rateRevision;
            indexedCache.unmatchedReceipts = undefined;
            indexedCache.baseSummaryCache.clear();
        }
    } catch (error) {
        if (getWriteTxState().writeTxOpened) {
            safeRollback(db);
            if (resolvedCacheKey) deleteAggregateIndexCacheKey(resolvedCacheKey);
        }
        throw error;
    }

    applyPeriodSpeedSummary(customResult, customSpeedTracker);
    customResult.by_model = finalizeAggModelMap(customModelMap, options.prices, extraPriceKeys, now);
    customResult.by_model_effort = finalizeAggModelMap(customEffortMap, options.prices, extraPriceKeys, now);
    customResult.priced_models = customResult.by_model.filter(model => model.priced).length;
    customResult.unpriced_models = customResult.by_model.length - customResult.priced_models;
    customResult.estimated_usd = Math.round(customResult.estimated_usd * 1e8) / 1e8;
    customResult.environment_breakdown = buildPeriodEnvironmentBreakdown(
        customEnvCounter.localTokens,
        customEnvCounter.sshTokens,
        customEnvCounter.localRequests,
        customEnvCounter.sshRequests,
        customEnvCounter.localUsd,
        customEnvCounter.sshUsd,
        cachedBase.offlineSshHosts
    );
    fillCustomRangeTrendGaps(customRange, customDaily, customHourly, resolveLocalDateParts);

    const snapshot: LedgerSnapshot = {
        revision,
        generatedAt: now,
        accountId: selectedAccountId,
        ...(selectedAccountId !== 'all' && selectedAccountId !== 'unattributed' ? { resolvedAccountEmail: targetEmail } : {}),
        pinnedKnownAccounts,
        pinnedQuotaIdentityPairs,
        environmentId: selectedEnvId,
        rateRevision,
        customRange,
        ...(sortedLiveFiles.length > 0 ? { liveFiles: sortedLiveFiles } : {}),
    };
    const customHashPart = [formatCustomRangeCacheKey(customRange)];
    const hashInput = selectedEnvId === 'all'
        ? [revision, rateRevision, selectedAccountId, pinnedIdentityDigest, sortedLiveFiles, todayDateStr, tzOffset, options.prices, ...customHashPart]
        : [revision, rateRevision, selectedAccountId, selectedEnvId, pinnedIdentityDigest, sortedLiveFiles, todayDateStr, tzOffset, options.prices, ...customHashPart];
    const hash = createHash('sha256').update(JSON.stringify(hashInput)).digest('hex').slice(0, 20);
    snapshot.snapshotId = hash;
    db.prepare('INSERT INTO snapshot_pins VALUES(?,?,?) ON CONFLICT(snapshot_id) DO UPDATE SET expires=excluded.expires').run(hash, revision, Date.now() + 600000);
    const receipts = getUnmatchedReceipts();
    return {
        unattributed_requests: cachedBase.unattributed_requests,
        unattributed_tokens: cachedBase.unattributed_tokens,
        historical_amount_receipts: { unmatchedCount: receipts.count, unmatchedUsd: receipts.usd },
        today: cachedBase.today,
        last_7_days: cachedBase.last_7_days,
        last_30_days: cachedBase.last_30_days,
        all_time: cachedBase.all_time,
        custom: customResult,
        custom_range: customRange,
        custom_daily_trends: sortDailyUsageTrends(customDaily),
        ...(customHourlyEnabled && customHourly ? { custom_hourly: finalizeHourlyTrendBuckets(customHourly.values()) } : {}),
        daily_trends: cachedBase.daily_trends,
        today_hourly: cachedBase.today_hourly,
        available_accounts: cachedBase.available_accounts,
        selected_account_id: selectedAccountId,
        available_environments: cachedBase.available_environments,
        selected_environment_id: selectedEnvId,
        environment_breakdown: cachedBase.all_time.environment_breakdown,
        ...(options.remoteSyncRevision !== undefined ? { remote_sync_revision: options.remoteSyncRevision } : {}),
        unknown_time_records: cachedBase.unknown_time_records,
        unknown_time_tokens: cachedBase.unknown_time_tokens,
        databases_scanned: 0,
        generations_scanned: 0,
        skipped_large_records: 0,
        generated_at: now,
        snapshot_id: hash,
        availability: cachedBase.unknown_time_records ? 'partial' : 'complete',
        ledger_snapshot: snapshot,
        healed_unpriced_count: getWriteTxState().healedUnpricedCount,
    };
}
