import type { DatabaseSync } from 'node:sqlite';
import type { LedgerEvent } from '../usage-ledger.js';
import type { ApiPricing } from '../pricing.js';
import {
    buildInsightEventIndexSelectQuery,
    createLegacyRateLockVerifier,
    isValidRateLockPrice,
    registerSessionGroupKeyFunction,
    type EventIndexFilter,
} from '../usage-aggregate.js';
import type { InsightProjectionMode } from './aggregate-index-query.js';
import { createCachedUnitPriceParser } from './aggregate-env-pricing.js';
import { extractThinkingEffort, normalizeThinkingEffort } from '../model-identity.js';
import { normalizeEventEnvironment, resolveDatabaseModelFullName } from '../usage-types.js';
import { computeEventCacheMetricsInto, type EventCacheAndCostMetrics } from '../insights/helpers-pricing.js';
import type { InsightEventSample } from '../usage-insights.js';
import { isSyntheticRecoveredDb } from './worker-validation.js';
import { isEventIndexReadyForInsights } from './worker-insights-preload.js';
import {
    hasRateProfilesTable,
    rateProfilesLeftJoinSql,
    resolvedRatePriceExpr,
    selectRateLockByKeyStmt,
} from './ledger-storage.js';
import { hasV3EventsTable } from './ledger-schema-v3.js';

interface ScratchLockResult {
    usd: number;
    priced: boolean;
    cache_saved_usd: number;
    cache_read_saved_usd: number;
    cache_read_premium_usd: number;
    cache_write_saved_usd: number;
    cache_write_premium_usd: number;
    input_usd: number;
    output_usd: number;
    cache_read_usd: number;
    cache_write_usd: number;
}

const UNPRICED_LOCK_RESULT: Readonly<ScratchLockResult> = Object.freeze({
    usd: 0,
    priced: false,
    cache_saved_usd: 0,
    cache_read_saved_usd: 0,
    cache_read_premium_usd: 0,
    cache_write_saved_usd: 0,
    cache_write_premium_usd: 0,
    input_usd: 0,
    output_usd: 0,
    cache_read_usd: 0,
    cache_write_usd: 0,
});

function createMonomorphicSample(): InsightEventSample {
    return {
        timestamp: 0,
        timestamp_kind: undefined,
        account_id: '',
        account_email_lower: '',
        env_kind: 'local',
        env_id: 'local',
        model: '',
        thinking_effort: '',
        input_tokens: 0,
        output_tokens: 0,
        cached_tokens: 0,
        cache_write_tokens: 0,
        total_tokens: 0,
        streaming_duration_seconds: null,
        ttft_seconds: null,
        turn_index: undefined,
        turn_active_seconds: undefined,
        turn_tool_calls: undefined,
        source_id: '',
        db_file: '',
        trajectory_id: '',
        generation_index: null,
        execution: '',
        account_type: 'unknown',
        usd: 0,
        priced: false,
        cache_saved_usd: 0,
        cache_read_saved_usd: 0,
        cache_read_premium_usd: 0,
        cache_write_saved_usd: 0,
        cache_write_premium_usd: 0,
        input_usd: 0,
        output_usd: 0,
        cache_read_usd: 0,
        cache_write_usd: 0,
    };
}

export function streamInsightEventSamples(
    conn: DatabaseSync,
    onSample: (sample: InsightEventSample) => void,
    pushdown?: {
        startSec?: number | null;
        endExclusiveSec?: number | null;
        useIndex?: boolean;
        filter?: EventIndexFilter;
        orderBySessionGroup?: boolean;
        projectionMode?: InsightProjectionMode;
        includeTimestampKind?: boolean;
        /**
         * When true, reuses a single monomorphic sample object across callbacks to eliminate
         * per-row heap allocations (callers MUST NOT retain references to the sample).
         */
        reuseSampleObject?: boolean;
    },
): void {
    const hasRateLocks = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='rate_locks'").get()?.ok);
    const hasProfiles = hasRateLocks && hasRateProfilesTable(conn);
    const useEventIndex = hasV3EventsTable(conn)
        ? true
        : (pushdown?.useIndex !== undefined ? pushdown.useIndex : isEventIndexReadyForInsights(conn));
    const selectLockByKey = hasRateLocks
        ? selectRateLockByKeyStmt(conn, hasProfiles)
        : null;
    const legacyLockVerifier = hasRateLocks ? createLegacyRateLockVerifier(conn) : null;
    const parseUnitPrice = createCachedUnitPriceParser(2048, { includeUnpricedZero: true });
    // PERF-6: Preload compact `rate_profiles` once to skip 100k+ SQLite LEFT JOIN lookups and per-row JSON copies.
    const preloadedProfiles = new Map<string, { price: ApiPricing | null; isUnpricedZero: boolean }>();
    if (hasProfiles && useEventIndex) {
        try {
            for (const pRow of conn.prepare('SELECT ref, unit_price FROM rate_profiles').all() as Array<{
                ref?: unknown;
                unit_price?: unknown;
            }>) {
                if (typeof pRow.ref === 'string' && pRow.ref) {
                    preloadedProfiles.set(pRow.ref, parseUnitPrice(pRow.unit_price));
                }
            }
        } catch {
            // Fall back to inline parsing if rate_profiles is unreadable
        }
    }
    const resolveParsedPrice = (rawPrice: unknown): { price: ApiPricing | null; isUnpricedZero: boolean } => {
        if (typeof rawPrice === 'string' && rawPrice.length > 0 && preloadedProfiles.size > 0) {
            const hit = preloadedProfiles.get(rawPrice);
            if (hit !== undefined) return hit;
        }
        return parseUnitPrice(rawPrice);
    };

    const hydratedModelCache = new Map<string, string>();
    const resolveCachedModel = (rawModel: string): string => {
        const cached = hydratedModelCache.get(rawModel);
        if (cached !== undefined) return cached;
        const hydrated = resolveDatabaseModelFullName(rawModel, null);
        if (hydratedModelCache.size < 512) hydratedModelCache.set(rawModel, hydrated);
        return hydrated;
    };
    const effortCache = new Map<string, string>();
    const resolveCachedEffort = (rawEffort: string, rawModel: string): string => {
        const key = rawEffort ? `${rawEffort}\0${rawModel}` : rawModel;
        const cached = effortCache.get(key);
        if (cached !== undefined) return cached;
        const effort = normalizeThinkingEffort(rawEffort) ?? (rawModel ? extractThinkingEffort(rawModel) : undefined) ?? '';
        if (effortCache.size < 512) effortCache.set(key, effort);
        return effort;
    };

    const scratchMetrics: EventCacheAndCostMetrics = {
        cache_read_saved_usd: 0,
        cache_read_premium_usd: 0,
        cache_write_saved_usd: 0,
        cache_write_premium_usd: 0,
        cache_saved_usd: 0,
        input_usd: 0,
        output_usd: 0,
        cache_read_usd: 0,
        cache_write_usd: 0,
    };
    const scratchLock: ScratchLockResult = {
        usd: 0,
        priced: true,
        cache_saved_usd: 0,
        cache_read_saved_usd: 0,
        cache_read_premium_usd: 0,
        cache_write_saved_usd: 0,
        cache_write_premium_usd: 0,
        input_usd: 0,
        output_usd: 0,
        cache_read_usd: 0,
        cache_write_usd: 0,
    };

    const resolveLock = (
        rawUsd: unknown,
        rawPrice: unknown,
        eventKey: string,
        legacyKey: string,
        buildEventMeta: (() => Pick<LedgerEvent, 'db_file' | 'timestamp_seconds' | 'account_id' | 'account_email' | 'account_confidence' | 'environment_id' | 'trajectory_id' | 'execution'>) | undefined,
        inputTokens: number,
        outputTokens: number,
        cachedTokens: number,
        cacheWriteTokens: number,
    ): Readonly<ScratchLockResult> => {
        let effectiveRawUsd = rawUsd;
        let effectiveRawPrice = rawPrice;
        if (
            (effectiveRawPrice === null || effectiveRawPrice === undefined) &&
            legacyKey &&
            selectLockByKey &&
            (!legacyLockVerifier || legacyLockVerifier.canInheritLegacyLock(eventKey, legacyKey, buildEventMeta?.()))
        ) {
            const legacyRow = selectLockByKey.get(legacyKey) as { usd?: unknown; unit_price?: unknown } | undefined;
            if (legacyRow && legacyRow.unit_price !== null && legacyRow.unit_price !== undefined) {
                effectiveRawPrice = legacyRow.unit_price;
                if (effectiveRawUsd === null || effectiveRawUsd === undefined) {
                    effectiveRawUsd = legacyRow.usd;
                }
            }
        }
        const usdNum = typeof effectiveRawUsd === 'number' && Number.isFinite(effectiveRawUsd) && effectiveRawUsd >= 0 ? effectiveRawUsd : null;
        if (usdNum === null || effectiveRawPrice === null || effectiveRawPrice === undefined) {
            return UNPRICED_LOCK_RESULT;
        }
        const { price, isUnpricedZero } = resolveParsedPrice(effectiveRawPrice);
        const promptTokens = Math.max(0, inputTokens) + Math.max(0, cachedTokens) + Math.max(0, cacheWriteTokens);
        const priced = !isUnpricedZero && isValidRateLockPrice(price, cacheWriteTokens, promptTokens);
        if (!priced) {
            return UNPRICED_LOCK_RESULT;
        }
        computeEventCacheMetricsInto(
            scratchMetrics,
            inputTokens,
            outputTokens,
            cachedTokens,
            cacheWriteTokens,
            price,
            usdNum,
        );
        scratchLock.usd = usdNum;
        scratchLock.priced = true;
        scratchLock.cache_saved_usd = scratchMetrics.cache_saved_usd;
        scratchLock.cache_read_saved_usd = scratchMetrics.cache_read_saved_usd;
        scratchLock.cache_read_premium_usd = scratchMetrics.cache_read_premium_usd;
        scratchLock.cache_write_saved_usd = scratchMetrics.cache_write_saved_usd;
        scratchLock.cache_write_premium_usd = scratchMetrics.cache_write_premium_usd;
        scratchLock.input_usd = scratchMetrics.input_usd;
        scratchLock.output_usd = scratchMetrics.output_usd;
        scratchLock.cache_read_usd = scratchMetrics.cache_read_usd;
        scratchLock.cache_write_usd = scratchMetrics.cache_write_usd;
        return scratchLock;
    };

    const reuseSample = pushdown?.reuseSampleObject === true;
    const scratchSample = reuseSample ? createMonomorphicSample() : null;
    let prevSamplePriced = true;
    let lastSqlGroupKey = '';
    let lastJsGroupKey = '';

    if (useEventIndex) {
        const { sql, params, columns: C } = buildInsightEventIndexSelectQuery({
            hasRateLocks,
            startSec: pushdown?.startSec,
            endExclusiveSec: pushdown?.endExclusiveSec,
            filter: pushdown?.filter,
            orderBySessionGroup: pushdown?.orderBySessionGroup,
            preloadRateProfiles: preloadedProfiles.size > 0 || !hasProfiles,
            projectionMode: pushdown?.projectionMode,
            includeTimestampKind: pushdown?.includeTimestampKind,
            conn,
        });
        const stmt = conn.prepare(sql);
        const canReturnArrays = typeof (stmt as { setReturnArrays?: (enabled: boolean) => void }).setReturnArrays === 'function';
        const hasEventKeyCol = C.event_key >= 0;
        const hasLegacyKeyCol = C.legacy_event_key >= 0;
        const hasAccConfCol = C.account_confidence >= 0;
        const hasSourceIdCol = C.source_id >= 0;
        const hasDbFileCol = C.db_file >= 0;
        const hasTrajIdCol = C.trajectory_id >= 0;
        const hasGenIdxCol = C.generation_index >= 0;
        const hasExecCol = C.execution >= 0;
        const hasAccTypeCol = C.account_type >= 0;
        const hasTsKindCol = C.timestamp_kind >= 0;
        const hasGroupKeyCol = C.session_group_key >= 0;

        const emitArrayRow = (arr: unknown[]): void => {
            const rawModelVal = arr[C.model];
            const rawEffortVal = arr[C.thinking_effort];
            const rawModel = String(rawModelVal ?? '');
            const rawEffort = typeof rawEffortVal === 'string' ? rawEffortVal : '';
            const hydratedModel = resolveCachedModel(rawModel);
            const effort = resolveCachedEffort(rawEffort, rawModel);
            const inputTokens = Number(arr[C.input_tokens] ?? 0);
            const outputTokens = Number(arr[C.output_tokens] ?? 0);
            const cachedTokens = Number(arr[C.cached_tokens] ?? 0);
            const cacheWriteTokens = Number(arr[C.cache_write_tokens] ?? 0);
            const rawLockUsd = arr[C.lock_usd];
            const rawLockPrice = arr[C.lock_unit_price];
            const rawTs = Number(arr[C.timestamp] ?? 0);
            const rawAccountId = arr[C.account_id];
            const rawAccountEmail = arr[C.account_email_lower];
            const rawEnvKind = arr[C.env_kind];
            const rawEnvId = arr[C.env_id];
            const rawDbFile = hasDbFileCol ? arr[C.db_file] : '';
            const rawTrajId = hasTrajIdCol ? arr[C.trajectory_id] : '';
            const rawExec = hasExecCol ? arr[C.execution] : '';

            let lock: Readonly<ScratchLockResult>;
            if (rawLockPrice === null || rawLockPrice === undefined) {
                const rawLegacyKey = hasLegacyKeyCol ? arr[C.legacy_event_key] : '';
                const legacyKey = typeof rawLegacyKey === 'string' ? rawLegacyKey : '';
                if (legacyKey && selectLockByKey) {
                    const rawEventKey = hasEventKeyCol ? arr[C.event_key] : '';
                    const eventKey = typeof rawEventKey === 'string' ? rawEventKey : '';
                    const rawAccConf = hasAccConfCol ? arr[C.account_confidence] : 'unknown';
                    lock = resolveLock(
                        rawLockUsd,
                        rawLockPrice,
                        eventKey,
                        legacyKey,
                        () => ({
                            db_file: typeof rawDbFile === 'string' ? rawDbFile : undefined,
                            timestamp_seconds: rawTs,
                            account_id: typeof rawAccountId === 'string' ? rawAccountId : undefined,
                            account_email: typeof rawAccountEmail === 'string' ? rawAccountEmail : undefined,
                            account_confidence: (typeof rawAccConf === 'string' ? rawAccConf : 'unknown') as LedgerEvent['account_confidence'],
                            environment_id: typeof rawEnvId === 'string' ? rawEnvId : undefined,
                            trajectory_id: typeof rawTrajId === 'string' ? rawTrajId : undefined,
                            execution: typeof rawExec === 'string' ? rawExec : undefined,
                        }),
                        inputTokens,
                        outputTokens,
                        cachedTokens,
                        cacheWriteTokens,
                    );
                } else {
                    lock = UNPRICED_LOCK_RESULT;
                }
            } else {
                lock = resolveLock(
                    rawLockUsd,
                    rawLockPrice,
                    '',
                    '',
                    undefined,
                    inputTokens,
                    outputTokens,
                    cachedTokens,
                    cacheWriteTokens,
                );
            }

            const rawAccType = hasAccTypeCol ? arr[C.account_type] : 'unknown';
            const accType = rawAccType === 'consumer' || rawAccType === 'enterprise_vertex' ? rawAccType : 'unknown';
            const rawTsKind = hasTsKindCol ? arr[C.timestamp_kind] : undefined;
            const tsKind = rawTsKind === 'end' ? ('end' as const) : rawTsKind === 'start' ? ('start' as const) : undefined;
            const rawDur = arr[C.streaming_duration_seconds];
            const rawTtft = arr[C.ttft_seconds];
            const rawTurnIdx = arr[C.turn_index];
            const rawTurnActive = arr[C.turn_active_seconds];
            const rawTurnTools = arr[C.turn_tool_calls];
            const rawGenIdx = hasGenIdxCol ? arr[C.generation_index] : null;
            const rawSourceId = hasSourceIdCol ? arr[C.source_id] : '';
            const rawTotalTok = Number(arr[C.total_tokens] ?? 0);

            const sample = scratchSample ?? createMonomorphicSample();
            sample.timestamp = rawTs;
            sample.timestamp_kind = tsKind;
            sample.account_id = String(rawAccountId ?? '');
            sample.account_email_lower = String(rawAccountEmail ?? '');
            sample.env_kind = String(rawEnvKind) === 'ssh' ? 'ssh' : 'local';
            sample.env_id = String(rawEnvId ?? 'local');
            sample.model = hydratedModel;
            sample.thinking_effort = effort;
            sample.input_tokens = inputTokens;
            sample.output_tokens = outputTokens;
            sample.cached_tokens = cachedTokens;
            sample.cache_write_tokens = cacheWriteTokens;
            sample.total_tokens = rawTotalTok;
            sample.streaming_duration_seconds = typeof rawDur === 'number' ? rawDur : null;
            sample.ttft_seconds = typeof rawTtft === 'number' ? rawTtft : null;
            sample.turn_index =
                typeof rawTurnIdx === 'number' && Number.isSafeInteger(rawTurnIdx) && rawTurnIdx > 0
                    ? rawTurnIdx
                    : undefined;
            sample.turn_active_seconds =
                typeof rawTurnActive === 'number' && Number.isFinite(rawTurnActive) && rawTurnActive >= 0
                    ? rawTurnActive
                    : undefined;
            sample.turn_tool_calls =
                typeof rawTurnTools === 'number' && Number.isSafeInteger(rawTurnTools) && rawTurnTools >= 0
                    ? rawTurnTools
                    : undefined;
            sample.source_id = String(rawSourceId ?? '');
            sample.db_file = String(rawDbFile ?? '');
            sample.trajectory_id = typeof rawTrajId === 'string' ? rawTrajId : '';
            sample.generation_index =
                typeof rawGenIdx === 'number' && Number.isSafeInteger(rawGenIdx) && rawGenIdx >= 0 ? rawGenIdx : null;
            sample.execution = typeof rawExec === 'string' ? rawExec : '';
            sample.account_type = accType;
            if (hasGroupKeyCol) {
                const rawSqlKey = typeof arr[C.session_group_key] === 'string' ? (arr[C.session_group_key] as string) : '';
                if (rawSqlKey === '') {
                    sample.session_group_key = '';
                } else if (rawSqlKey === lastSqlGroupKey) {
                    sample.session_group_key = lastJsGroupKey;
                } else {
                    const sepIdx = rawSqlKey.indexOf('\x1f');
                    const converted = sepIdx >= 0 ? `${rawSqlKey.slice(0, sepIdx)}\0${rawSqlKey.slice(sepIdx + 1)}` : '';
                    lastSqlGroupKey = rawSqlKey;
                    lastJsGroupKey = converted;
                    sample.session_group_key = converted;
                }
            }
            if (lock.priced) {
                sample.usd = lock.usd;
                sample.priced = true;
                sample.cache_saved_usd = lock.cache_saved_usd;
                sample.cache_read_saved_usd = lock.cache_read_saved_usd;
                sample.cache_read_premium_usd = lock.cache_read_premium_usd;
                sample.cache_write_saved_usd = lock.cache_write_saved_usd;
                sample.cache_write_premium_usd = lock.cache_write_premium_usd;
                sample.input_usd = lock.input_usd;
                sample.output_usd = lock.output_usd;
                sample.cache_read_usd = lock.cache_read_usd;
                sample.cache_write_usd = lock.cache_write_usd;
                prevSamplePriced = true;
            } else if (!reuseSample || prevSamplePriced) {
                sample.usd = 0;
                sample.priced = false;
                sample.cache_saved_usd = 0;
                sample.cache_read_saved_usd = 0;
                sample.cache_read_premium_usd = 0;
                sample.cache_write_saved_usd = 0;
                sample.cache_write_premium_usd = 0;
                sample.input_usd = 0;
                sample.output_usd = 0;
                sample.cache_read_usd = 0;
                sample.cache_write_usd = 0;
                prevSamplePriced = false;
            }
            onSample(sample);
        };

        if (canReturnArrays) {
            (stmt as { setReturnArrays: (enabled: boolean) => void }).setReturnArrays(true);
            for (const row of stmt.iterate(...params) as Iterable<unknown[]>) {
                emitArrayRow(row);
            }
        } else {
            const colNames = C.colNames;
            const objScratch = new Array<unknown>(colNames.length);
            for (const obj of stmt.iterate(...params) as Iterable<Record<string, unknown>>) {
                for (let i = 0; i < colNames.length; i++) {
                    objScratch[i] = obj[colNames[i]!];
                }
                emitArrayRow(objScratch);
            }
        }
        return;
    }

    const hasEvents = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='events'").get()?.ok);
    if (!hasEvents) return;
    const hasAliases = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='event_aliases'").get()?.ok);
    const aliasTbl = hasAliases ? 'e' : 'events';
    // D23 & P0-05: Push down upper as-of timestamp bound AND sort by canonical session group key on fallback scans
    // so even unindexed 1M-session ledgers stream in O(1) JS memory without 90s timeouts.
    if (pushdown?.orderBySessionGroup) {
        registerSessionGroupKeyFunction(conn);
    }
    const fallbackWhereParts: string[] = [];
    const fallbackParams: Array<string | number> = [];
    if (hasAliases) fallbackWhereParts.push('a.legacy_key IS NULL');
    if (typeof pushdown?.endExclusiveSec === 'number' && Number.isFinite(pushdown.endExclusiveSec) && pushdown.endExclusiveSec > 0) {
        fallbackWhereParts.push(`${aliasTbl}.timestamp > 0 AND ${aliasTbl}.timestamp < ?`);
        fallbackParams.push(Math.floor(pushdown.endExclusiveSec));
    }
    const fallbackWhereSql = fallbackWhereParts.length > 0 ? ` WHERE ${fallbackWhereParts.join(' AND ')}` : '';
    const fallbackOrderSql = pushdown?.orderBySessionGroup
        ? ` ORDER BY gb_session_group_key(COALESCE(json_extract(${aliasTbl}.payload,'$.environment_kind'),'local'), COALESCE(json_extract(${aliasTbl}.payload,'$.environment_id'),''), COALESCE(json_extract(${aliasTbl}.payload,'$.environment_label'),''), COALESCE(json_extract(${aliasTbl}.payload,'$.trajectory_id'),''), COALESCE(json_extract(${aliasTbl}.payload,'$.source_id'),''), COALESCE(json_extract(${aliasTbl}.payload,'$.db_file'),'')), ${aliasTbl}.timestamp`
        : '';
    const rateProfileJoin = rateProfilesLeftJoinSql('rl', 'rp', hasProfiles);
    const ratePriceExpr = resolvedRatePriceExpr('rl', 'rp', hasProfiles);
    const fallbackSql = hasAliases
        ? (hasRateLocks
            ? `SELECT e.event_key, e.payload, rl.usd AS lock_usd, ${ratePriceExpr} AS lock_unit_price FROM events e LEFT JOIN event_aliases a ON a.legacy_key=e.event_key LEFT JOIN rate_locks rl ON rl.event_key=e.event_key ${rateProfileJoin}${fallbackWhereSql}${fallbackOrderSql}`
            : `SELECT e.event_key, e.payload, NULL AS lock_usd, NULL AS lock_unit_price FROM events e LEFT JOIN event_aliases a ON a.legacy_key=e.event_key${fallbackWhereSql}${fallbackOrderSql}`)
        : (hasRateLocks
            ? `SELECT events.event_key, events.payload, rl.usd AS lock_usd, ${ratePriceExpr} AS lock_unit_price FROM events LEFT JOIN rate_locks rl ON rl.event_key=events.event_key ${rateProfileJoin}${fallbackWhereSql}${fallbackOrderSql}`
            : `SELECT events.event_key, events.payload, NULL AS lock_usd, NULL AS lock_unit_price FROM events${fallbackWhereSql}${fallbackOrderSql}`);
    for (const row of conn.prepare(fallbackSql).iterate(...fallbackParams)) {
        let ev: LedgerEvent;
        try {
            ev = JSON.parse(String(row.payload)) as LedgerEvent;
        } catch {
            continue;
        }
        if (!ev || isSyntheticRecoveredDb(ev.db_file)) continue;
        const env = normalizeEventEnvironment(ev);
        const rawModel = String(ev.model ?? '');
        const rawEffort = typeof ev.thinking_effort === 'string' ? ev.thinking_effort : '';
        const hydratedModel = resolveCachedModel(rawModel);
        const effort = resolveCachedEffort(rawEffort, rawModel);
        const inputTokens = Number(ev.input_tokens ?? 0);
        const outputTokens = Number(ev.output_tokens ?? 0);
        const cachedTokens = Number(ev.cached_tokens ?? 0);
        const cacheWriteTokens = Number(ev.cache_write_tokens ?? 0);
        const eventKey = typeof row.event_key === 'string' && row.event_key ? row.event_key : (typeof ev.event_key === 'string' ? ev.event_key : '');
        const legacyKey = typeof ev.legacy_event_key === 'string' ? ev.legacy_event_key : '';
        const lock = resolveLock(row.lock_usd, row.lock_unit_price, eventKey, legacyKey, () => ev, inputTokens, outputTokens, cachedTokens, cacheWriteTokens);
        const accType = ev.account_type === 'consumer' || ev.account_type === 'enterprise_vertex' ? ev.account_type : 'unknown';
        const sample = scratchSample ?? createMonomorphicSample();
        sample.timestamp = Number(ev.timestamp_seconds ?? 0);
        sample.timestamp_kind = ev.timestamp_kind === 'end' ? 'end' : ev.timestamp_kind === 'start' ? 'start' : undefined;
        sample.account_id = typeof ev.account_id === 'string' ? ev.account_id.trim() : '';
        sample.account_email_lower = typeof ev.account_email === 'string' ? ev.account_email.trim().toLowerCase() : '';
        sample.env_kind = env.kind;
        sample.env_id = env.id;
        sample.model = hydratedModel;
        sample.thinking_effort = effort;
        sample.input_tokens = inputTokens;
        sample.output_tokens = outputTokens;
        sample.cached_tokens = cachedTokens;
        sample.cache_write_tokens = cacheWriteTokens;
        sample.total_tokens = Number(ev.total_tokens ?? 0);
        sample.streaming_duration_seconds = typeof ev.streaming_duration_seconds === 'number' ? ev.streaming_duration_seconds : null;
        sample.ttft_seconds = typeof ev.ttft_seconds === 'number' ? ev.ttft_seconds : null;
        sample.turn_index =
            typeof ev.turn_index === 'number' && Number.isSafeInteger(ev.turn_index) && ev.turn_index > 0
                ? ev.turn_index
                : undefined;
        sample.turn_active_seconds =
            typeof ev.turn_active_seconds === 'number' && Number.isFinite(ev.turn_active_seconds) && ev.turn_active_seconds >= 0
                ? ev.turn_active_seconds
                : undefined;
        sample.turn_tool_calls =
            typeof ev.turn_tool_calls === 'number' && Number.isSafeInteger(ev.turn_tool_calls) && ev.turn_tool_calls >= 0
                ? ev.turn_tool_calls
                : undefined;
        sample.source_id = typeof ev.source_id === 'string' ? ev.source_id : '';
        sample.db_file = typeof ev.db_file === 'string' ? ev.db_file : '';
        sample.trajectory_id = typeof ev.trajectory_id === 'string' ? ev.trajectory_id : '';
        sample.generation_index =
            typeof ev.generation_index === 'number' && Number.isSafeInteger(ev.generation_index) && ev.generation_index >= 0
                ? ev.generation_index
                : null;
        sample.execution = typeof ev.execution === 'string' ? ev.execution : '';
        sample.account_type = accType;
        sample.usd = lock.usd;
        sample.priced = lock.priced;
        sample.cache_saved_usd = lock.cache_saved_usd;
        sample.cache_read_saved_usd = lock.cache_read_saved_usd;
        sample.cache_read_premium_usd = lock.cache_read_premium_usd;
        sample.cache_write_saved_usd = lock.cache_write_saved_usd;
        sample.cache_write_premium_usd = lock.cache_write_premium_usd;
        sample.input_usd = lock.input_usd;
        sample.output_usd = lock.output_usd;
        sample.cache_read_usd = lock.cache_read_usd;
        sample.cache_write_usd = lock.cache_write_usd;
        onSample(sample);
    }
}
