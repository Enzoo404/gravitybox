import type { DatabaseSync } from 'node:sqlite';
import { existsSync, lstatSync } from 'node:fs';
import type {
    AvailableAccountUsageOption,
    AvailableEnvironmentUsageOption,
    DailyTokenUsage,
    HourlyTokenUsage,
    TokenUsagePeriod,
} from '../usage-types.js';
import { getActiveLocale } from '../i18n.js';

export interface CachedBaseSummary {
    today: TokenUsagePeriod;
    last_7_days: TokenUsagePeriod;
    last_30_days: TokenUsagePeriod;
    all_time: TokenUsagePeriod;
    daily_trends: DailyTokenUsage[];
    today_hourly: HourlyTokenUsage[];
    available_accounts: AvailableAccountUsageOption[];
    available_environments: AvailableEnvironmentUsageOption[];
    offlineSshHosts: string[];
    unattributed_requests: number;
    unattributed_tokens: number;
    unknown_time_records: number;
    unknown_time_tokens: number;
}

export interface CachedLedgerIndex {
    revision: number;
    rateRevision: number;
    ignoreLegacyRates: boolean;
    locale: string;
    tzOffset: number;
    unmatchedReceipts?: { count: number; usd: number };
    baseSummaryCache: Map<string, CachedBaseSummary>;
}

const MAX_AGGREGATE_INDEX_CACHE_ENTRIES = 2;
export const MAX_BASE_SUMMARY_CACHE_ENTRIES = 8;
const aggregateIndexCache = new Map<string, CachedLedgerIndex>();

const memoryDbCacheIds = new WeakMap<DatabaseSync, number>();
let nextMemoryDbCacheId = 1;
let aggregateModelCatalogEpoch = 0;
let aggregateIndexCacheHits = 0;
let aggregateIndexCacheMisses = 0;

export function bumpAggregateModelCatalogEpoch(): number {
    aggregateModelCatalogEpoch += 1;
    aggregateIndexCache.clear();
    return aggregateModelCatalogEpoch;
}

export function invalidateAggregateIndexCache(dbIdentityPrefix?: string): void {
    if (!dbIdentityPrefix) {
        aggregateIndexCache.clear();
        return;
    }
    for (const key of aggregateIndexCache.keys()) {
        if (key === dbIdentityPrefix || key.startsWith(`${dbIdentityPrefix}|`)) {
            aggregateIndexCache.delete(key);
        }
    }
}

export function deleteAggregateIndexCacheKey(cacheKey: string): void {
    aggregateIndexCache.delete(cacheKey);
}

export function getAggregateIndexCacheStats(): {
    size: number;
    maxSize: number;
    epoch: number;
    hits: number;
    misses: number;
    keys: string[];
} {
    return {
        size: aggregateIndexCache.size,
        maxSize: MAX_AGGREGATE_INDEX_CACHE_ENTRIES,
        epoch: aggregateModelCatalogEpoch,
        hits: aggregateIndexCacheHits,
        misses: aggregateIndexCacheMisses,
        keys: [...aggregateIndexCache.keys()],
    };
}

export function resolveAggregateIndexCacheKey(db: DatabaseSync, explicitCacheKey?: string): string {
    const cleanExplicit = typeof explicitCacheKey === 'string' ? explicitCacheKey.trim() : '';
    if (cleanExplicit) {
        return `${cleanExplicit}|ep=${aggregateModelCatalogEpoch}`;
    }
    try {
        const list = db.prepare('PRAGMA database_list').all() as Array<{ name?: string; file?: string }>;
        const main = list.find(entry => entry.name === 'main') ?? list[0];
        const filePath = typeof main?.file === 'string' ? main.file.trim() : '';
        if (filePath) {
            const stat = existsSync(filePath) ? lstatSync(filePath) : null;
            const identity = stat ? `${filePath}|${stat.dev}:${stat.ino}` : filePath;
            let instanceSuffix = '';
            try {
                const instRow = db.prepare("SELECT value FROM ledger_meta WHERE key='ledger_instance_id'").get() as { value?: unknown } | undefined;
                if (typeof instRow?.value === 'string' && instRow.value) {
                    instanceSuffix = `|${instRow.value}`;
                }
            } catch {
                // ignore if ledger_meta absent
            }
            return `${identity}${instanceSuffix}|ep=${aggregateModelCatalogEpoch}`;
        }
    } catch {
        // fallback to in-memory database id
    }
    let memId = memoryDbCacheIds.get(db);
    if (!memId) {
        memId = nextMemoryDbCacheId++;
        memoryDbCacheIds.set(db, memId);
    }
    return `memory:${memId}|ep=${aggregateModelCatalogEpoch}`;
}

export function getOrCreateLedgerCacheMeta(
    cacheKey: string,
    revision: number,
    rateRevision: number,
    ignoreLegacyRates: boolean,
    tzOffset: number
): CachedLedgerIndex {
    const locale = getActiveLocale();
    const existing = aggregateIndexCache.get(cacheKey);
    if (
        existing &&
        existing.revision === revision &&
        existing.rateRevision === rateRevision &&
        existing.ignoreLegacyRates === ignoreLegacyRates &&
        existing.locale === locale
    ) {
        if (existing.tzOffset !== tzOffset) {
            existing.tzOffset = tzOffset;
            existing.baseSummaryCache.clear();
        }
        // Refresh MRU insertion order
        aggregateIndexCache.delete(cacheKey);
        aggregateIndexCache.set(cacheKey, existing);
        aggregateIndexCacheHits += 1;
        return existing;
    }
    aggregateIndexCacheMisses += 1;
    const next: CachedLedgerIndex = {
        revision,
        rateRevision,
        ignoreLegacyRates,
        locale,
        tzOffset,
        baseSummaryCache: new Map(),
    };
    aggregateIndexCache.delete(cacheKey);
    while (aggregateIndexCache.size >= MAX_AGGREGATE_INDEX_CACHE_ENTRIES) {
        const oldestKey = aggregateIndexCache.keys().next().value;
        if (oldestKey === undefined) break;
        aggregateIndexCache.delete(oldestKey);
    }
    aggregateIndexCache.set(cacheKey, next);
    return next;
}
