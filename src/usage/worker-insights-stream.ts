import type { DatabaseSync } from 'node:sqlite';
import type { LedgerEvent } from '../usage-ledger.js';
import {
    buildInsightEventIndexSelectQuery,
    createLegacyRateLockVerifier,
    isUnpricedZeroSentinel,
    isValidRateLockPrice,
    parseValidRateLockPriceJson,
    registerSessionGroupKeyFunction,
    type EventIndexFilter,
} from '../usage-aggregate.js';
import type { ApiPricing } from '../pricing.js';
import { extractThinkingEffort, normalizeThinkingEffort } from '../model-identity.js';
import { normalizeEventEnvironment, resolveDatabaseModelFullName } from '../usage-types.js';
import {
    computeEventCacheMetrics,
    type InsightEventSample,
} from '../usage-insights.js';
import { isSyntheticRecoveredDb } from './worker-validation.js';
import { isEventIndexReadyForInsights } from './worker-insights-preload.js';
import {
    hasRateProfilesTable,
    rateProfilesLeftJoinSql,
    resolvedRatePriceExpr,
    selectRateLockByKeyStmt,
} from './ledger-storage.js';
import { hasV3EventsTable } from './ledger-schema-v3.js';

export function streamInsightEventSamples(
    conn: DatabaseSync,
    onSample: (sample: InsightEventSample) => void,
    pushdown?: { startSec?: number | null; endExclusiveSec?: number | null; useIndex?: boolean; filter?: EventIndexFilter; orderBySessionGroup?: boolean },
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
    const priceParseCache = new Map<string, { price: ApiPricing | null; isUnpricedZero: boolean }>();
    const parseUnitPrice = (raw: unknown): { price: ApiPricing | null; isUnpricedZero: boolean } => {
        if (typeof raw !== 'string' || !raw) return { price: null, isUnpricedZero: false };
        const cached = priceParseCache.get(raw);
        if (cached !== undefined) return cached;
        const parsed = parseValidRateLockPriceJson(raw);
        const entry = { price: parsed, isUnpricedZero: parsed !== null && isUnpricedZeroSentinel(parsed) };
        if (priceParseCache.size < 2048) priceParseCache.set(raw, entry);
        return entry;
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
    const resolveLock = (
        rawUsd: unknown,
        rawPrice: unknown,
        eventKey: string,
        legacyKey: string,
        eventMeta: Pick<LedgerEvent, 'db_file' | 'timestamp_seconds' | 'account_id' | 'account_email' | 'account_confidence' | 'environment_id' | 'trajectory_id' | 'execution'>,
        inputTokens: number,
        outputTokens: number,
        cachedTokens: number,
        cacheWriteTokens: number,
    ) => {
        let effectiveRawUsd = rawUsd;
        let effectiveRawPrice = rawPrice;
        if (
            (effectiveRawPrice === null || effectiveRawPrice === undefined) &&
            legacyKey &&
            selectLockByKey &&
            (!legacyLockVerifier || legacyLockVerifier.canInheritLegacyLock(eventKey, legacyKey, eventMeta))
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
        const { price, isUnpricedZero } = parseUnitPrice(effectiveRawPrice);
        const promptTokens = Math.max(0, inputTokens) + Math.max(0, cachedTokens) + Math.max(0, cacheWriteTokens);
        const priced = usdNum !== null
            && !isUnpricedZero
            && isValidRateLockPrice(price, cacheWriteTokens, promptTokens);
        if (!priced) {
            return {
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
        const metrics = computeEventCacheMetrics(
            inputTokens,
            outputTokens,
            cachedTokens,
            cacheWriteTokens,
            price,
            usdNum,
        );
        return {
            usd: usdNum,
            priced: true,
            ...metrics,
        };
    };

    if (useEventIndex) {
        const { sql, params } = buildInsightEventIndexSelectQuery({
            hasRateLocks,
            startSec: pushdown?.startSec,
            endExclusiveSec: pushdown?.endExclusiveSec,
            filter: pushdown?.filter,
            orderBySessionGroup: pushdown?.orderBySessionGroup,
            conn,
        });
        for (const row of conn.prepare(sql).iterate(...params)) {
            const rawModel = String(row.model ?? '');
            const rawEffort = typeof row.thinking_effort === 'string' ? row.thinking_effort : '';
            const hydratedModel = resolveCachedModel(rawModel);
            const effort = resolveCachedEffort(rawEffort, rawModel);
            const inputTokens = Number(row.input_tokens ?? 0);
            const outputTokens = Number(row.output_tokens ?? 0);
            const cachedTokens = Number(row.cached_tokens ?? 0);
            const cacheWriteTokens = Number(row.cache_write_tokens ?? 0);
            const eventKey = typeof row.event_key === 'string' ? row.event_key : '';
            const legacyKey = typeof row.legacy_event_key === 'string' ? row.legacy_event_key : '';
            const lock = resolveLock(
                row.lock_usd,
                row.lock_unit_price,
                eventKey,
                legacyKey,
                {
                    db_file: typeof row.db_file === 'string' ? row.db_file : undefined,
                    timestamp_seconds: Number(row.timestamp ?? 0),
                    account_id: typeof row.account_id === 'string' ? row.account_id : undefined,
                    account_email: typeof row.account_email_lower === 'string' ? row.account_email_lower : undefined,
                    account_confidence: (typeof row.account_confidence === 'string' ? row.account_confidence : 'unknown') as LedgerEvent['account_confidence'],
                    environment_id: typeof row.env_id === 'string' ? row.env_id : undefined,
                    trajectory_id: typeof row.trajectory_id === 'string' ? row.trajectory_id : undefined,
                    execution: typeof row.execution === 'string' ? row.execution : undefined,
                },
                inputTokens,
                outputTokens,
                cachedTokens,
                cacheWriteTokens,
            );
            const accType = row.account_type === 'consumer' || row.account_type === 'enterprise_vertex' ? row.account_type : 'unknown';
            onSample({
                timestamp: Number(row.timestamp ?? 0),
                ...(row.timestamp_kind === 'end' ? { timestamp_kind: 'end' as const } : row.timestamp_kind === 'start' ? { timestamp_kind: 'start' as const } : {}),
                account_id: String(row.account_id ?? ''),
                account_email_lower: String(row.account_email_lower ?? ''),
                env_kind: String(row.env_kind) === 'ssh' ? 'ssh' : 'local',
                env_id: String(row.env_id ?? 'local'),
                model: hydratedModel,
                thinking_effort: effort,
                input_tokens: inputTokens,
                output_tokens: outputTokens,
                cached_tokens: cachedTokens,
                cache_write_tokens: cacheWriteTokens,
                total_tokens: Number(row.total_tokens ?? 0),
                streaming_duration_seconds: typeof row.streaming_duration_seconds === 'number' ? row.streaming_duration_seconds : null,
                ttft_seconds: typeof row.ttft_seconds === 'number' ? row.ttft_seconds : null,
                ...(typeof row.turn_index === 'number' && Number.isSafeInteger(row.turn_index) && row.turn_index > 0 ? { turn_index: row.turn_index } : {}),
                ...(typeof row.turn_active_seconds === 'number' && Number.isFinite(row.turn_active_seconds) && row.turn_active_seconds >= 0 ? { turn_active_seconds: row.turn_active_seconds } : {}),
                ...(typeof row.turn_tool_calls === 'number' && Number.isSafeInteger(row.turn_tool_calls) && row.turn_tool_calls >= 0 ? { turn_tool_calls: row.turn_tool_calls } : {}),
                source_id: String(row.source_id ?? ''),
                db_file: String(row.db_file ?? ''),
                trajectory_id: typeof row.trajectory_id === 'string' ? row.trajectory_id : '',
                generation_index: typeof row.generation_index === 'number' && Number.isSafeInteger(row.generation_index) && row.generation_index >= 0 ? row.generation_index : null,
                execution: typeof row.execution === 'string' ? row.execution : '',
                account_type: accType,
                usd: lock.usd,
                priced: lock.priced,
                cache_saved_usd: lock.cache_saved_usd,
                cache_read_saved_usd: lock.cache_read_saved_usd,
                cache_read_premium_usd: lock.cache_read_premium_usd,
                cache_write_saved_usd: lock.cache_write_saved_usd,
                cache_write_premium_usd: lock.cache_write_premium_usd,
                input_usd: lock.input_usd,
                output_usd: lock.output_usd,
                cache_read_usd: lock.cache_read_usd,
                cache_write_usd: lock.cache_write_usd,
            });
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
        const lock = resolveLock(row.lock_usd, row.lock_unit_price, eventKey, legacyKey, ev, inputTokens, outputTokens, cachedTokens, cacheWriteTokens);
        const accType = ev.account_type === 'consumer' || ev.account_type === 'enterprise_vertex' ? ev.account_type : 'unknown';
        onSample({
            timestamp: Number(ev.timestamp_seconds ?? 0),
            ...(ev.timestamp_kind === 'end' ? { timestamp_kind: 'end' as const } : ev.timestamp_kind === 'start' ? { timestamp_kind: 'start' as const } : {}),
            account_id: typeof ev.account_id === 'string' ? ev.account_id.trim() : '',
            account_email_lower: typeof ev.account_email === 'string' ? ev.account_email.trim().toLowerCase() : '',
            env_kind: env.kind,
            env_id: env.id,
            model: hydratedModel,
            thinking_effort: effort,
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            cached_tokens: cachedTokens,
            cache_write_tokens: cacheWriteTokens,
            total_tokens: Number(ev.total_tokens ?? 0),
            streaming_duration_seconds: typeof ev.streaming_duration_seconds === 'number' ? ev.streaming_duration_seconds : null,
            ttft_seconds: typeof ev.ttft_seconds === 'number' ? ev.ttft_seconds : null,
            ...(typeof ev.turn_index === 'number' && Number.isSafeInteger(ev.turn_index) && ev.turn_index > 0 ? { turn_index: ev.turn_index } : {}),
            ...(typeof ev.turn_active_seconds === 'number' && Number.isFinite(ev.turn_active_seconds) && ev.turn_active_seconds >= 0 ? { turn_active_seconds: ev.turn_active_seconds } : {}),
            ...(typeof ev.turn_tool_calls === 'number' && Number.isSafeInteger(ev.turn_tool_calls) && ev.turn_tool_calls >= 0 ? { turn_tool_calls: ev.turn_tool_calls } : {}),
            source_id: typeof ev.source_id === 'string' ? ev.source_id : '',
            db_file: typeof ev.db_file === 'string' ? ev.db_file : '',
            trajectory_id: typeof ev.trajectory_id === 'string' ? ev.trajectory_id : '',
            generation_index: typeof ev.generation_index === 'number' && Number.isSafeInteger(ev.generation_index) && ev.generation_index >= 0 ? ev.generation_index : null,
            execution: typeof ev.execution === 'string' ? ev.execution : '',
            account_type: accType,
            usd: lock.usd,
            priced: lock.priced,
            cache_saved_usd: lock.cache_saved_usd,
            cache_read_saved_usd: lock.cache_read_saved_usd,
            cache_read_premium_usd: lock.cache_read_premium_usd,
            cache_write_saved_usd: lock.cache_write_saved_usd,
            cache_write_premium_usd: lock.cache_write_premium_usd,
            input_usd: lock.input_usd,
            output_usd: lock.output_usd,
            cache_read_usd: lock.cache_read_usd,
            cache_write_usd: lock.cache_write_usd,
        });
    }
}
