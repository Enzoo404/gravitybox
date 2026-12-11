import type { LedgerEvent } from './usage-ledger.js';
import type { DatabaseSync } from 'node:sqlite';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import {
    normalizeEventEnvironment,
    resolveDatabaseModelFullName,
    type AvailableAccountUsageOption,
    type AvailableEnvironmentUsageOption,
    type CustomDateRange,
    type DailyTokenUsage,
    type EnvironmentShareBreakdown,
    type HourlyTokenUsage,
    type KnownEnvironmentContext,
    type ModelTokenUsage,
    type TokenUsagePeriod,
    type TokenUsageSummary,
} from './usage-types.js';
import { getEffectiveModelAliasKeys } from './model-catalog.js';
import {
    extractThinkingEffort,
    normalizeModelId,
    normalizeThinkingEffort,
    THINKING_EFFORT_OR_LATEST_SUFFIX_RE,
    type ThinkingEffortLevel,
} from './model-identity.js';
import {
    computeEventOutputTps,
    finalizeHourlyTrendBuckets,
    formatCustomRangeCacheKey,
    resolveLocalHourBucket,
    resolveLocalPeriodBounds,
    roundOutputTps,
    startOfLocalDayOffset,
    WeightedSpeedTracker,
} from './usage-speed.js';
import { DEFAULT_API_PRICES, computeActivePricingWindowSignature, lookupPricingEntry, resolveContextTierPricing, resolvePricingForTimestamp, matchPricingKeys, calculateEstimatedUsd, priceStatus, type ApiPricing, type ApiPricingEntry } from './pricing.js';
import { bt, getActiveLocale } from './i18n.js';
import { cleanHostLabel } from './ssh-context.js';

export function envDisplayLabel(
    key: 'usage.all_environments' | 'usage.env.local' | 'usage.env.ssh',
    params?: Record<string, string>
): string {
    const isEn = getActiveLocale() === 'en';
    const fallbackMap: Record<'usage.all_environments' | 'usage.env.local' | 'usage.env.ssh', string> = isEn
        ? {
            'usage.all_environments': 'All Environments',
            'usage.env.local': 'Local',
            'usage.env.ssh': 'SSH: {host}',
        }
        : {
            'usage.all_environments': '全部环境',
            'usage.env.local': '本机',
            'usage.env.ssh': 'SSH: {host}',
        };
    return bt(key, params, fallbackMap[key]);
}

export interface EnvAggregateCounters {
    kind: 'local' | 'ssh';
    hostLabel: string;
    totalTokens: number;
    requestCount: number;
    estimatedUsd: number;
    lastSyncedAt?: number;
}

export function buildPeriodEnvironmentBreakdown(
    localTokens: number,
    sshTokens: number,
    localRequests: number,
    sshRequests: number,
    localUsd: number,
    sshUsd: number,
    offlineSshHosts: readonly string[]
): EnvironmentShareBreakdown {
    const totalTokens = localTokens + sshTokens;
    const totalReqs = localRequests + sshRequests;
    let localSharePct = 0;
    let sshSharePct = 0;
    if (totalTokens > 0) {
        localSharePct = Math.round((localTokens / totalTokens) * 1000) / 10;
        sshSharePct = Math.round((100 - localSharePct) * 10) / 10;
    } else if (totalReqs > 0) {
        localSharePct = Math.round((localRequests / totalReqs) * 1000) / 10;
        sshSharePct = Math.round((100 - localSharePct) * 10) / 10;
    }
    return {
        local_tokens: localTokens,
        ssh_tokens: sshTokens,
        local_requests: localRequests,
        ssh_requests: sshRequests,
        local_usd: Math.round(localUsd * 1e8) / 1e8,
        ssh_usd: Math.round(sshUsd * 1e8) / 1e8,
        local_share_pct: localSharePct,
        ssh_share_pct: sshSharePct,
        has_ssh_data: sshTokens > 0 || sshRequests > 0,
        offline_ssh_hosts: [...offlineSshHosts],
    };
}

export function buildAvailableEnvironments(
    envStats: ReadonlyMap<string, EnvAggregateCounters>,
    allSshEnvsSeen: ReadonlyMap<string, string>,
    knownEnvironments?: readonly KnownEnvironmentContext[],
    receiptSyncTimes?: ReadonlyMap<string, number>
): { availableEnvironments: AvailableEnvironmentUsageOption[]; offlineSshHosts: string[] } {
    const knownMap = new Map<string, KnownEnvironmentContext>();
    if (Array.isArray(knownEnvironments)) {
        for (const item of knownEnvironments) {
            if (item && typeof item.id === 'string' && item.id.trim()) {
                knownMap.set(item.id.trim(), item);
            }
        }
    }

    const sshEnvIds = new Set<string>(allSshEnvsSeen.keys());
    for (const [id, meta] of knownMap.entries()) {
        if (meta.kind === 'ssh') sshEnvIds.add(id);
    }

    const localStat = envStats.get('local') ?? {
        kind: 'local' as const,
        hostLabel: '',
        totalTokens: 0,
        requestCount: 0,
        estimatedUsd: 0,
    };

    let allTokens = localStat.totalTokens;
    let allRequests = localStat.requestCount;
    let allUsd = localStat.estimatedUsd;
    const sshOptions: AvailableEnvironmentUsageOption[] = [];
    const offlineSshHosts: string[] = [];
    const offlineSet = new Set<string>();

    for (const envId of sshEnvIds) {
        const st = envStats.get(envId);
        const known = knownMap.get(envId);
        const online = known ? known.online !== false : false;
        const rawHostLabel =
            known?.host_label?.trim() ||
            known?.label?.trim() ||
            (st?.hostLabel && st.hostLabel !== envId ? st.hostLabel : '') ||
            allSshEnvsSeen.get(envId) ||
            envId;
        const hostLabel = cleanHostLabel(rawHostLabel) || rawHostLabel;
        const lifecycleState = known?.lifecycle_state ?? (online ? 'online' : 'historical_only');
        const windowCount = typeof known?.window_count === 'number' ? known.window_count : (online ? 1 : 0);
        const totalTokens = st?.totalTokens ?? 0;
        const requestCount = st?.requestCount ?? 0;
        const estimatedUsd = Math.round((st?.estimatedUsd ?? 0) * 1e8) / 1e8;
        const lastSyncedAt = known?.last_synced_at ?? st?.lastSyncedAt ?? receiptSyncTimes?.get(envId);

        allTokens += totalTokens;
        allRequests += requestCount;
        allUsd += st?.estimatedUsd ?? 0;

        if (!online && !offlineSet.has(hostLabel)) {
            offlineSet.add(hostLabel);
            offlineSshHosts.push(hostLabel);
        }

        sshOptions.push({
            id: envId,
            kind: 'ssh',
            label: envDisplayLabel('usage.env.ssh', { host: hostLabel }),
            host_label: hostLabel,
            total_tokens: totalTokens,
            request_count: requestCount,
            estimated_usd: estimatedUsd,
            online,
            lifecycle_state: lifecycleState,
            window_count: windowCount,
            ...(lastSyncedAt !== undefined && lastSyncedAt > 0 ? { last_synced_at: lastSyncedAt } : {}),
        });
    }

    sshOptions.sort((a, b) => {
        const onlineDiff = (b.online ? 1 : 0) - (a.online ? 1 : 0);
        if (onlineDiff !== 0) return onlineDiff;
        return (a.host_label ?? a.label).localeCompare(b.host_label ?? b.label);
    });

    const allOption: AvailableEnvironmentUsageOption = {
        id: 'all',
        kind: 'all',
        label: envDisplayLabel('usage.all_environments'),
        total_tokens: allTokens,
        request_count: allRequests,
        estimated_usd: Math.round(allUsd * 1e8) / 1e8,
    };

    const localKnown = knownMap.get('local');
    const localOption: AvailableEnvironmentUsageOption = {
        id: 'local',
        kind: 'local',
        label: envDisplayLabel('usage.env.local'),
        total_tokens: localStat.totalTokens,
        request_count: localStat.requestCount,
        estimated_usd: Math.round(localStat.estimatedUsd * 1e8) / 1e8,
        online: localKnown ? localKnown.online !== false : true,
        lifecycle_state: localKnown?.lifecycle_state ?? 'online',
        ...(typeof localKnown?.window_count === 'number' ? { window_count: localKnown.window_count } : {}),
        ...(localKnown?.last_synced_at ? { last_synced_at: localKnown.last_synced_at } : {}),
    };

    const availableEnvironments: AvailableEnvironmentUsageOption[] =
        sshOptions.length > 0 ? [allOption, localOption, ...sshOptions] : [allOption, localOption];

    return { availableEnvironments, offlineSshHosts };
}

export function safeRollback(db: DatabaseSync): void {
    try {
        db.exec('ROLLBACK');
    } catch {
        // 事务可能已由 SQLite 自动回滚或未开启，吞掉二次异常以保留原始错误
    }
}

export function parseValidRateLockPriceJson(raw: unknown): ApiPricing | null {
    if (typeof raw !== 'string' || !raw) return null;
    try {
        const parsed = JSON.parse(raw) as Record<string, unknown> | null;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
        const input = parsed.input;
        const output = parsed.output;
        const cached = parsed.cached;
        if (
            typeof input !== 'number' || !Number.isFinite(input) || input < 0 ||
            typeof output !== 'number' || !Number.isFinite(output) || output < 0 ||
            typeof cached !== 'number' || !Number.isFinite(cached) || cached < 0
        ) {
            return null;
        }
        return parsed as unknown as ApiPricing;
    } catch {
        return null;
    }
}

export function isValidRateLockPrice(
    price: unknown,
    cacheWriteTokens = 0,
    promptTokens = 0,
): price is ApiPricing {
    if (!price || typeof price !== 'object' || Array.isArray(price)) return false;
    const p = price as Record<string, unknown>;
    if (
        typeof p.input !== 'number' || !Number.isFinite(p.input) || p.input < 0 ||
        typeof p.output !== 'number' || !Number.isFinite(p.output) || p.output < 0 ||
        typeof p.cached !== 'number' || !Number.isFinite(p.cached) || p.cached < 0
    ) {
        return false;
    }
    if (p.cacheWrite !== undefined && (typeof p.cacheWrite !== 'number' || !Number.isFinite(p.cacheWrite) || p.cacheWrite < 0)) {
        return false;
    }
    if (p.contextTiers !== undefined) {
        if (!Array.isArray(p.contextTiers)) return false;
        for (const tier of p.contextTiers) {
            if (!tier || typeof tier !== 'object' || Array.isArray(tier)) return false;
            const t = tier as Record<string, unknown>;
            if (
                typeof t.thresholdTokens !== 'number' || !Number.isFinite(t.thresholdTokens) || t.thresholdTokens <= 0 ||
                typeof t.input !== 'number' || !Number.isFinite(t.input) || t.input < 0 ||
                typeof t.output !== 'number' || !Number.isFinite(t.output) || t.output < 0 ||
                typeof t.cached !== 'number' || !Number.isFinite(t.cached) || t.cached < 0
            ) {
                return false;
            }
            if (t.cacheWrite !== undefined && (typeof t.cacheWrite !== 'number' || !Number.isFinite(t.cacheWrite) || t.cacheWrite < 0)) {
                return false;
            }
        }
    }
    if (cacheWriteTokens > 0) {
        const eff = resolveContextTierPricing(price as ApiPricing, promptTokens);
        if (typeof eff.cacheWrite !== 'number' || !Number.isFinite(eff.cacheWrite) || eff.cacheWrite < 0) {
            return false;
        }
    }
    return true;
}

export function isUnpricedZeroSentinel(price: ApiPricing | null | undefined): boolean {
    if (!price) return false;
    if (['user', 'confirmed'].includes(price.provenance?.verification ?? '')) return false;
    const baseAllZero = [price.input, price.output, price.cached, price.cacheWrite ?? 0].every(value => value === 0);
    if (!baseAllZero) return false;
    // D09: Free base tier + paid context overage tier is a valid priced schedule, never an unpriced sentinel
    if (
        Array.isArray(price.contextTiers) &&
        price.contextTiers.some(
            tier =>
                (tier.input ?? 0) > 0 ||
                (tier.output ?? 0) > 0 ||
                (tier.cached ?? 0) > 0 ||
                (tier.cacheWrite ?? 0) > 0,
        )
    ) {
        return false;
    }
    return true;
}

export function calculateLockedEventUsd(
    event: Pick<LedgerEvent, 'input_tokens' | 'output_tokens' | 'cached_tokens' | 'cache_write_tokens'>,
    price: ApiPricing | null | undefined
): number | null {
    if (!price || isUnpricedZeroSentinel(price)) return null;
    const cw = event.cache_write_tokens ?? 0;
    const effective = resolveContextTierPricing(price, event.input_tokens + event.cached_tokens + cw);
    if (cw > 0 && (!Number.isFinite(effective.cacheWrite) || effective.cacheWrite! < 0)) return null;
    return calculateEstimatedUsd(event.input_tokens, event.output_tokens, event.cached_tokens, price, cw);
}

export function formatLocalDate(d: Date): string {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}
export interface AggregateOptions {
    prices: Record<string, ApiPricingEntry>;
    accountId?: string;
    environmentId?: string;
    environments?: KnownEnvironmentContext[];
    remoteSyncRevision?: number;
    accounts: Array<{
        id: string;
        email: string;
        name?: string | null;
    }>;
    now: number;
    liveFiles?: string[];
    ignoreLegacyRates?: boolean;
    dryRunRateLocks?: Map<string, { unit_price: string; usd: number }>;
    cacheKey?: string;
    customRange?: CustomDateRange;
}
export interface LedgerSnapshot {
    revision: number;
    generatedAt: number;
    accountId: string;
    /** P0-B: Fixed account email backfill resolved at snapshot creation revision so later appends cannot drift snapshot scope or invalidate cursors. */
    resolvedAccountEmail?: string;
    /** R3-P0-2: Pinned known-account & quota-snapshot identity pairs captured at snapshot creation so all-account drill-downs never drift after later appends. */
    pinnedKnownAccounts?: Array<{ id: string; email: string }>;
    pinnedQuotaIdentityPairs?: Array<[string, string]>;
    environmentId?: string;
    rateRevision: number;
    snapshotId?: string;
    customRange?: CustomDateRange;
    liveFiles?: string[];
}
function period(): TokenUsagePeriod {
    return {
        totals: {
            input_tokens: 0,
            output_tokens: 0,
            cached_tokens: 0,
            cache_write_tokens: 0,
            total_tokens: 0,
            request_count: 0,
            avg_output_tps: null,
            median_output_tps: null,
            speed_sample_count: 0,
            speed_output_tokens: 0,
            speed_duration_seconds: 0,
        },
        estimated_usd: 0,
        avg_output_tps: null,
        median_output_tps: null,
        speed_sample_count: 0,
        speed_output_tokens: 0,
        speed_duration_seconds: 0,
        by_model: [],
        by_model_effort: [],
    };
}

function hydrateIndexedLedgerEvent(event: LedgerEvent): void {
    const rawModel = event.model;
    const effort =
        normalizeThinkingEffort(event.thinking_effort) ??
        (rawModel ? extractThinkingEffort(rawModel) : undefined);
    if (effort) {
        event.thinking_effort = effort;
    } else if ('thinking_effort' in event && event.thinking_effort !== undefined) {
        delete event.thinking_effort;
    }
    event.model = resolveDatabaseModelFullName(rawModel, null);
}

interface IndexedLedgerRow {
    event: LedgerEvent;
    evEnv: ReturnType<typeof normalizeEventEnvironment>;
    isSynthetic: boolean;
    lockedPrice: ApiPricing | null;
    lockedUsd: number | null;
    hasRawLock: boolean;
    accountEmailLower: string;
    localDate: string;
    localHour: string;
    localHourStartSec: number;
    localOffsetSuffix: string;
}

type AggHourlyBucketEntry = {
    hourStartSec: number;
    baseHourStr: string;
    offsetSuffix: string;
    bucket: HourlyTokenUsage;
};

interface CachedBaseSummary {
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

interface CachedLedgerIndex {
    revision: number;
    rateRevision: number;
    ignoreLegacyRates: boolean;
    locale: string;
    tzOffset: number;
    unmatchedReceipts?: { count: number; usd: number };
    baseSummaryCache: Map<string, CachedBaseSummary>;
}

const MAX_AGGREGATE_INDEX_CACHE_ENTRIES = 2;
const MAX_BASE_SUMMARY_CACHE_ENTRIES = 8;
const aggregateIndexCache = new Map<string, CachedLedgerIndex>();

function createLocalDatePartsResolver() {
    // 15-minute buckets (900s) align cleanly with every IANA timezone offset and DST shift
    // (including UTC+5:30 Kolkata, UTC+9:30 Darwin, UTC+5:45 Kathmandu, and 30m Lord Howe DST).
    const quarterCache = new Map<number, { localDate: string; localHour: string; localHourStartSec: number; localOffsetSuffix: string }>();
    return (ts: number): { localDate: string; localHour: string; localHourStartSec: number; localOffsetSuffix: string } => {
        if (ts <= 0) return { localDate: '', localHour: '', localHourStartSec: 0, localOffsetSuffix: '' };
        const quarterBucket = Math.floor(ts / 900);
        const hit = quarterCache.get(quarterBucket);
        if (hit) return hit;
        const resolved = resolveLocalHourBucket(ts);
        const parts = {
            localDate: resolved.dateStr,
            localHour: resolved.baseHourStr,
            localHourStartSec: resolved.hourStartSec,
            localOffsetSuffix: resolved.offsetSuffix,
        };
        if (quarterCache.size >= 32_768) {
            const oldest = quarterCache.keys().next().value;
            if (oldest !== undefined) quarterCache.delete(oldest);
        }
        quarterCache.set(quarterBucket, parts);
        return parts;
    };
}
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

function resolveAggregateIndexCacheKey(db: DatabaseSync, explicitCacheKey?: string): string {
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

export const EVENT_INDEX_SCHEMA_VERSION = '2';

export function ensureEventIndexSchema(db: DatabaseSync): void {
    db.exec([
        "CREATE TABLE IF NOT EXISTS ledger_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);",
        `CREATE TABLE IF NOT EXISTS event_index(
            event_key TEXT PRIMARY KEY,
            timestamp INTEGER NOT NULL,
            last_seq INTEGER NOT NULL DEFAULT 0,
            account_id TEXT NOT NULL DEFAULT '',
            account_email TEXT NOT NULL DEFAULT '',
            account_email_lower TEXT NOT NULL DEFAULT '',
            account_confidence TEXT NOT NULL DEFAULT 'unknown',
            env_kind TEXT NOT NULL DEFAULT 'local',
            env_id TEXT NOT NULL DEFAULT 'local',
            env_label TEXT NOT NULL DEFAULT '',
            model TEXT NOT NULL,
            thinking_effort TEXT NOT NULL DEFAULT '',
            input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0,
            cached_tokens INTEGER NOT NULL DEFAULT 0,
            cache_write_tokens INTEGER NOT NULL DEFAULT 0,
            total_tokens INTEGER NOT NULL DEFAULT 0,
            streaming_duration_seconds REAL,
            ttft_seconds REAL,
            source_id TEXT NOT NULL DEFAULT '',
            db_file TEXT NOT NULL DEFAULT '',
            legacy_event_key TEXT NOT NULL DEFAULT '',
            is_synthetic INTEGER NOT NULL DEFAULT 0,
            trajectory_id TEXT NOT NULL DEFAULT '',
            generation_index INTEGER,
            execution TEXT NOT NULL DEFAULT '',
            account_type TEXT NOT NULL DEFAULT 'unknown',
            timestamp_kind TEXT NOT NULL DEFAULT '',
            turn_index INTEGER,
            turn_active_seconds REAL,
            turn_tool_calls INTEGER
        );`,
        "CREATE INDEX IF NOT EXISTS event_index_time ON event_index(timestamp, last_seq, event_key);",
        "CREATE INDEX IF NOT EXISTS event_index_env_time ON event_index(env_id, timestamp);",
        "CREATE INDEX IF NOT EXISTS event_index_acc_time ON event_index(account_id, timestamp);",
        "CREATE INDEX IF NOT EXISTS event_index_synth_acc_time ON event_index(is_synthetic, account_id, timestamp);",
        "CREATE INDEX IF NOT EXISTS event_index_synth_email_time ON event_index(is_synthetic, account_email_lower, timestamp);",
        "CREATE INDEX IF NOT EXISTS event_index_synth_time ON event_index(is_synthetic, timestamp);",
    ].join('\n'));
    const existingCols = new Set(
        (db.prepare('PRAGMA table_info(event_index)').all() as Array<{ name?: unknown }>).map(c => String(c.name ?? ''))
    );
    if (!existingCols.has('trajectory_id')) {
        db.exec("ALTER TABLE event_index ADD COLUMN trajectory_id TEXT NOT NULL DEFAULT '';");
    }
    if (!existingCols.has('generation_index')) {
        db.exec('ALTER TABLE event_index ADD COLUMN generation_index INTEGER;');
    }
    if (!existingCols.has('execution')) {
        db.exec("ALTER TABLE event_index ADD COLUMN execution TEXT NOT NULL DEFAULT '';");
    }
    if (!existingCols.has('account_type')) {
        db.exec("ALTER TABLE event_index ADD COLUMN account_type TEXT NOT NULL DEFAULT 'unknown';");
    }
    if (!existingCols.has('timestamp_kind')) {
        db.exec("ALTER TABLE event_index ADD COLUMN timestamp_kind TEXT NOT NULL DEFAULT '';");
    }
    if (!existingCols.has('turn_index')) {
        db.exec('ALTER TABLE event_index ADD COLUMN turn_index INTEGER;');
    }
    if (!existingCols.has('turn_active_seconds')) {
        db.exec('ALTER TABLE event_index ADD COLUMN turn_active_seconds REAL;');
    }
    if (!existingCols.has('turn_tool_calls')) {
        db.exec('ALTER TABLE event_index ADD COLUMN turn_tool_calls INTEGER;');
    }
}

export interface LegacyRateLockVerifier {
    canInheritLegacyLock(eventKey: string, legacyKey: string, eventMeta?: Pick<LedgerEvent, 'db_file' | 'timestamp_seconds' | 'account_id' | 'account_email' | 'account_confidence' | 'environment_id' | 'trajectory_id' | 'execution'>): boolean;
}

/**
 * 统一判定某规范事件是否允许回退继承 `legacyKey` 对应的费率锁：
 * 1. `event_aliases` 明确将 `legacyKey` 指向 `eventKey` 时允许（但若存在不兼容的独立 `events[legacyKey]` 行则拒绝）；
 * 2. `event_aliases` 将 `legacyKey` 指向其他规范事件时拒绝；
 * 3. `event_aliases` 无记录时，仅当 `events` 中既无不兼容的 `events[legacyKey]` 主行、也无其他活跃事件共享同一 `legacy_event_key` 时，才允许继承孤立历史锁。
 */
export function createLegacyRateLockVerifier(
    db: DatabaseSync,
    options?: { cacheResults?: boolean },
): LegacyRateLockVerifier {
    const cacheResults = options?.cacheResults !== false;
    const hasAliases = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='event_aliases'").get()?.ok);
    const hasEvents = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='events'").get()?.ok);
    const hasEventIndex = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='event_index'").get()?.ok);
    const useIndexForSiblingCheck = cacheResults && hasEventIndex && (() => {
        try {
            const rev = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
            return isEventIndexCurrent(db, rev);
        } catch {
            return false;
        }
    })();
    const tryPrepare = (sql: string) => {
        try {
            return db.prepare(sql);
        } catch {
            return null;
        }
    };
    const selectAlias = hasAliases ? tryPrepare('SELECT event_key FROM event_aliases WHERE legacy_key = ?') : null;
    const selectEventByKey = hasEvents ? tryPrepare('SELECT payload FROM events WHERE event_key = ?') : null;
    const selectSiblingFromIndex = useIndexForSiblingCheck
        ? tryPrepare('SELECT event_key FROM event_index WHERE legacy_event_key = ? AND event_key <> ? LIMIT 1')
        : null;
    const selectSiblingFromEvents = !useIndexForSiblingCheck && hasEvents
        ? tryPrepare(
            hasAliases
                ? "SELECT e.event_key FROM events e LEFT JOIN event_aliases a ON a.legacy_key = e.event_key WHERE a.legacy_key IS NULL AND e.event_key <> ? AND json_extract(e.payload, '$.legacy_event_key') = ? LIMIT 1"
                : "SELECT e.event_key FROM events e WHERE e.event_key <> ? AND json_extract(e.payload, '$.legacy_event_key') = ? LIMIT 1"
        )
        : null;
    const cache = cacheResults ? new Map<string, boolean>() : null;

    const check = (
        eventKey: string,
        legacyKey: string,
        eventMeta?: Pick<LedgerEvent, 'db_file' | 'timestamp_seconds' | 'account_id' | 'account_email' | 'account_confidence' | 'environment_id' | 'trajectory_id' | 'execution'>,
    ): boolean => {
        if (!eventKey || !legacyKey || eventKey === legacyKey) return false;
        const aliasRow = selectAlias?.get(legacyKey) as { event_key?: unknown } | undefined;
        if (aliasRow && typeof aliasRow.event_key === 'string' && aliasRow.event_key) {
            if (aliasRow.event_key !== eventKey) return false;
            if (selectEventByKey && eventMeta) {
                const legacyEvRow = selectEventByKey.get(legacyKey) as { payload?: unknown } | undefined;
                if (legacyEvRow?.payload) {
                    try {
                        const parsed = JSON.parse(String(legacyEvRow.payload)) as LedgerEvent;
                        if (!isCompatibleLegacyEventMatch(eventMeta, parsed)) return false;
                    } catch {
                        return false;
                    }
                }
            }
            return true;
        }
        if (selectEventByKey) {
            const legacyEvRow = selectEventByKey.get(legacyKey) as { payload?: unknown } | undefined;
            if (legacyEvRow?.payload) {
                if (!eventMeta) return false;
                try {
                    const parsed = JSON.parse(String(legacyEvRow.payload)) as LedgerEvent;
                    if (!isCompatibleLegacyEventMatch(eventMeta, parsed)) return false;
                } catch {
                    return false;
                }
            }
        }
        if (selectSiblingFromIndex) {
            if (selectSiblingFromIndex.get(legacyKey, eventKey)) return false;
        } else if (selectSiblingFromEvents) {
            if (selectSiblingFromEvents.get(eventKey, legacyKey)) return false;
        }
        return true;
    };

    return {
        canInheritLegacyLock(eventKey, legacyKey, eventMeta) {
            if (!eventKey || !legacyKey || eventKey === legacyKey) return false;
            if (!cache) return check(eventKey, legacyKey, eventMeta);
            const cacheKey = `${eventKey}\0${legacyKey}`;
            const cached = cache.get(cacheKey);
            if (cached !== undefined) return cached;
            const allowed = check(eventKey, legacyKey, eventMeta);
            if (cache.size < 8192) cache.set(cacheKey, allowed);
            return allowed;
        },
    };
}

const SESSION_UUID_DB_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(?:db|pb)$/i;

/**
 * Single source of truth for canonical session base key (shared by SQLite ORDER BY and JS accumulators).
 */
export function resolveCanonicalSessionBaseKey(ev: {
    trajectory_id?: unknown;
    db_file?: unknown;
    source_id?: unknown;
}): string | null {
    const tid = typeof ev.trajectory_id === 'string' ? ev.trajectory_id.trim().toLowerCase() : '';
    if (tid) return `traj:${tid}`;
    const dbLower = typeof ev.db_file === 'string' ? ev.db_file.trim().toLowerCase() : '';
    if (dbLower === 'token_usage_archive.db') return null;
    const uuidMatch = dbLower.match(SESSION_UUID_DB_RE);
    if (uuidMatch?.[1]) return `local:${uuidMatch[1]}`;
    const src = typeof ev.source_id === 'string' ? ev.source_id.trim() : '';
    if (src) return `src:${src}`;
    return null;
}

/**
 * Single source of truth for streaming session group key: `${envScope}\0${baseKey}` (or `''` for untracked).
 * Delegates SSH normalization to `normalizeEventEnvironment` so legacy label-only SSH rows and newer id-bearing
 * SSH rows share the exact same SQLite ORDER BY & JS grouping key.
 */
export function resolveCanonicalSessionGroupKey(ev: {
    env_kind?: unknown;
    env_id?: unknown;
    env_label?: unknown;
    trajectory_id?: unknown;
    source_id?: unknown;
    db_file?: unknown;
}): string {
    const baseKey = resolveCanonicalSessionBaseKey(ev);
    if (!baseKey) return '';
    const rawEnvId = typeof ev.env_id === 'string' ? ev.env_id.trim() : '';
    const rawEnvLabel = typeof ev.env_label === 'string' ? ev.env_label.trim() : '';
    const isSsh = String(ev.env_kind ?? '') === 'ssh' || rawEnvId.startsWith('ssh:');
    const normalizedEnv = isSsh
        ? normalizeEventEnvironment({
            environment_kind: 'ssh',
            environment_id: rawEnvId,
            environment_label: rawEnvLabel,
        })
        : { kind: 'local' as const, id: 'local', label: '' };
    const envScope = normalizedEnv.kind === 'ssh' ? `ssh:${normalizedEnv.id || 'remote'}` : 'local';
    return `${envScope}\0${baseKey}`;
}

/**
 * Canonical account+environment scoped session key matching `resolveScopedSessionKey` bit-for-bit,
 * used by SQLite `gb_scoped_session_key` for cold-start pre-window INTERSECT parity.
 */
export function resolveCanonicalScopedSessionKey(ev: {
    account_id?: unknown;
    account_email_lower?: unknown;
    env_kind?: unknown;
    env_id?: unknown;
    env_label?: unknown;
    trajectory_id?: unknown;
    source_id?: unknown;
    db_file?: unknown;
}): string {
    const groupKey = resolveCanonicalSessionGroupKey(ev);
    if (!groupKey) return '';
    const rawId = typeof ev.account_id === 'string' ? ev.account_id.trim() : '';
    const rawEmail = typeof ev.account_email_lower === 'string' ? ev.account_email_lower.trim().toLowerCase() : '';
    const accScope = rawId
        ? `id:${rawId}`
        : rawEmail
            ? `email:${rawEmail}`
            : 'anon';
    return `${accScope}\0${groupKey}`;
}

/**
 * Register deterministic SQLite scalar function `gb_session_group_key(env_kind, env_id, env_label, trajectory_id, source_id, db_file)`
 * so SQL ORDER BY grouping matches JS session key folding & priority bit-for-bit.
 * Uses JSON.stringify to eliminate embedded NUL bytes so node:sqlite never C-string-truncates the returned key.
 */
export function registerSessionGroupKeyFunction(conn: DatabaseSync): void {
    conn.function(
        'gb_session_group_key',
        { deterministic: true },
        (envKind: unknown, envId: unknown, envLabel: unknown, trajectoryId: unknown, sourceId: unknown, dbFile: unknown): string => {
            const key = resolveCanonicalSessionGroupKey({
                env_kind: envKind,
                env_id: envId,
                env_label: envLabel,
                trajectory_id: trajectoryId,
                source_id: sourceId,
                db_file: dbFile,
            });
            return key ? JSON.stringify(key) : '';
        },
    );
}

/**
 * Register deterministic SQLite scalar function `gb_scoped_session_key(...)` for canonical cold-start INTERSECT queries.
 * Uses JSON.stringify so embedded NUL separators survive node:sqlite result/column round-trips losslessly.
 */
export function registerScopedSessionKeyFunction(conn: DatabaseSync): void {
    conn.function(
        'gb_scoped_session_key',
        { deterministic: true },
        (
            accountId: unknown,
            accountEmailLower: unknown,
            envKind: unknown,
            envId: unknown,
            envLabel: unknown,
            trajectoryId: unknown,
            sourceId: unknown,
            dbFile: unknown,
        ): string => {
            const key = resolveCanonicalScopedSessionKey({
                account_id: accountId,
                account_email_lower: accountEmailLower,
                env_kind: envKind,
                env_id: envId,
                env_label: envLabel,
                trajectory_id: trajectoryId,
                source_id: sourceId,
                db_file: dbFile,
            });
            return key ? JSON.stringify(key) : '';
        },
    );
}

/**
 * Collect emails that belong to more than one distinct explicit non-email account_id across events & known accounts.
 * Used by in-memory small-ledger paths to guarantee parity with SQLite D02 account isolation.
 */
export function collectConflictingEmailsFromEvents(
    events: ReadonlyArray<{ account_id?: string | null; account_email?: string | null }>,
    knownAccounts?: ReadonlyArray<{ id: string; email?: string | null }>,
): Set<string> {
    const emailToIds = new Map<string, Set<string>>();
    const record = (rawId: unknown, rawEmail: unknown) => {
        const aid = typeof rawId === 'string' ? rawId.trim() : '';
        const em = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
        if (!aid || !em || aid === 'all' || aid === 'unattributed' || aid.includes('@')) return;
        let set = emailToIds.get(em);
        if (!set) {
            set = new Set<string>();
            emailToIds.set(em, set);
        }
        set.add(aid);
    };
    if (knownAccounts) {
        for (const acc of knownAccounts) record(acc.id, acc.email);
    }
    for (const ev of events) {
        record(ev.account_id, ev.account_email);
    }
    const conflicting = new Set<string>();
    for (const [em, ids] of emailToIds.entries()) {
        if (ids.size > 1) conflicting.add(em);
    }
    return conflicting;
}

export function normalizePinnedKnownAccounts(
    accounts?: ReadonlyArray<{ id: string; email?: string | null }>,
): Array<{ id: string; email: string }> {
    if (!accounts || accounts.length === 0) return [];
    const byId = new Map<string, string>();
    for (const acc of accounts) {
        const id = typeof acc.id === 'string' ? acc.id.trim() : '';
        const email = typeof acc.email === 'string' ? acc.email.trim() : '';
        if (!id || !email) continue;
        byId.set(id, email);
    }
    return [...byId.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]) || a[1].toLowerCase().localeCompare(b[1].toLowerCase()))
        .map(([id, email]) => ({ id, email }));
}

export function normalizeQuotaIdentityPairs(
    pairs?: ReadonlyArray<readonly [string, string]>,
): Array<[string, string]> {
    if (!pairs || pairs.length === 0) return [];
    const seen = new Set<string>();
    const out: Array<[string, string]> = [];
    for (const [rawId, rawEmail] of pairs) {
        const aid = typeof rawId === 'string' ? rawId.trim() : '';
        const em = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
        if (!aid || !em || aid === 'all' || aid === 'unattributed' || aid.includes('@')) continue;
        const key = `${aid}\0${em}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push([aid, em]);
    }
    out.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    return out;
}

export function computePinnedIdentityDigest(
    pinnedKnownAccounts: ReadonlyArray<{ id: string; email?: string | null }>,
    pinnedQuotaIdentityPairs: ReadonlyArray<readonly [string, string]>,
): string {
    const normAccounts = normalizePinnedKnownAccounts(pinnedKnownAccounts)
        .map(acc => [acc.id, acc.email.toLowerCase()]);
    const normQuota = normalizeQuotaIdentityPairs(pinnedQuotaIdentityPairs);
    return createHash('sha256')
        .update(JSON.stringify([normAccounts, normQuota]))
        .digest('hex')
        .slice(0, 16);
}

export function collectQuotaIdentityPairs(conn: DatabaseSync): Array<[string, string]> {
    const hasSnapshots = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='quota_cycle_snapshots'").get()?.ok);
    if (!hasSnapshots) return [];
    const pairs: Array<[string, string]> = [];
    for (const row of conn.prepare(
        "SELECT DISTINCT account_id, account_email_lower FROM quota_cycle_snapshots WHERE account_id <> '' AND account_email_lower <> ''"
    ).all() as Array<{ account_id?: unknown; account_email_lower?: unknown }>) {
        const aid = typeof row.account_id === 'string' ? row.account_id.trim() : '';
        const em = typeof row.account_email_lower === 'string' ? row.account_email_lower.trim().toLowerCase() : '';
        if (aid && em && aid !== 'all' && aid !== 'unattributed' && !aid.includes('@')) {
            pairs.push([aid, em]);
        }
    }
    return normalizeQuotaIdentityPairs(pairs);
}

/**
 * 统一检查邮箱是否在多个显式 `account_id` 之间共享（含索引路径、主表/固定修订降级路径、配额快照、请求账号 ID 与已知账号清单）。
 * 保证索引就绪与索引回填/降级期间、以及单账号/全账户固定修订快照期间冲突判定严格一致。
 */
export function isEmailSharedAcrossMultipleIds(
    conn: DatabaseSync,
    emailLower: string,
    options?: {
        requestedAccountId?: string;
        asOfExclusiveSec?: number;
        useIndex?: boolean;
        maxRevision?: number;
        knownAccounts?: ReadonlyArray<{ id: string; email?: string | null }>;
        pinnedQuotaIdentityPairs?: ReadonlyArray<readonly [string, string]>;
    },
): boolean {
    const cleanEmail = typeof emailLower === 'string' ? emailLower.trim().toLowerCase() : '';
    if (!cleanEmail) return false;
    const distinctIds = new Set<string>();
    const addId = (raw: unknown) => {
        const aid = typeof raw === 'string' ? raw.trim() : '';
        if (aid && aid !== 'all' && aid !== 'unattributed' && !aid.includes('@')) {
            distinctIds.add(aid);
        }
    };
    // R3-P0-1: Seed the caller's explicit requested account_id so an unrecorded configured account A
    // never inherits email-only history when the ledger already attributes that email to another explicit ID B.
    addId(options?.requestedAccountId);
    if (options?.knownAccounts) {
        for (const acc of options.knownAccounts) {
            if (typeof acc.email === 'string' && acc.email.trim().toLowerCase() === cleanEmail) {
                addId(acc.id);
                if (distinctIds.size > 1) return true;
            }
        }
    }
    const asOf = typeof options?.asOfExclusiveSec === 'number' && Number.isFinite(options.asOfExclusiveSec)
        ? options.asOfExclusiveSec
        : null;
    const maxRev = typeof options?.maxRevision === 'number' && Number.isSafeInteger(options.maxRevision) && options.maxRevision >= 0
        ? options.maxRevision
        : null;
    if (maxRev !== null) {
        // When evaluating against a pinned historical revision, derive event identity conflicts strictly from that revision
        // AND still combine with pinned/as-of quota snapshot identities below so pre- and post-append drill-downs stay identical.
        const hasRevisions = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='event_revisions'").get()?.ok);
        if (hasRevisions) {
            const hasAliases = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='event_aliases'").get()?.ok);
            const hasAliasSeq = hasAliases && Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='event_alias_sequences'").get()?.ok);
            const aliasFilter = !hasAliases
                ? ''
                : hasAliasSeq
                    ? 'AND NOT EXISTS(SELECT 1 FROM event_aliases a LEFT JOIN event_alias_sequences seq ON seq.legacy_key=a.legacy_key WHERE a.legacy_key=r.event_key AND COALESCE(seq.created_seq,0)<=?)'
                    : 'AND NOT EXISTS(SELECT 1 FROM event_aliases a WHERE a.legacy_key=r.event_key)';
            const tsFilter = asOf !== null ? 'AND r.timestamp > 0 AND r.timestamp < ?' : '';
            const sql = `
                SELECT DISTINCT trim(COALESCE(json_extract(r.payload, '$.account_id'), '')) AS account_id
                FROM event_revisions r
                WHERE r.seq <= ?
                  AND NOT EXISTS(SELECT 1 FROM event_revisions n WHERE n.event_key = r.event_key AND n.seq > r.seq AND n.seq <= ?)
                  ${aliasFilter}
                  ${tsFilter}
                  AND COALESCE(json_extract(r.payload, '$.db_file'), '') NOT IN ('recovered_session.db', 'recovered_enterprise_session.db')
                  AND trim(COALESCE(json_extract(r.payload, '$.account_id'), '')) <> ''
                  AND lower(trim(COALESCE(json_extract(r.payload, '$.account_email'), ''))) = ?
                LIMIT 2
            `;
            const params: Array<string | number> = [
                maxRev,
                maxRev,
                ...(hasAliasSeq ? [maxRev] : []),
                ...(asOf !== null ? [asOf] : []),
                cleanEmail,
            ];
            for (const row of conn.prepare(sql).all(...params) as Array<{ account_id?: unknown }>) {
                addId(row.account_id);
                if (distinctIds.size > 1) return true;
            }
        }
    } else if (options?.useIndex) {
        const sql = asOf !== null
            ? "SELECT DISTINCT account_id FROM event_index WHERE is_synthetic = 0 AND timestamp > 0 AND timestamp < ? AND account_id <> '' AND account_email_lower = ? LIMIT 2"
            : "SELECT DISTINCT account_id FROM event_index WHERE is_synthetic = 0 AND account_id <> '' AND account_email_lower = ? LIMIT 2";
        const rows = (asOf !== null
            ? conn.prepare(sql).all(asOf, cleanEmail)
            : conn.prepare(sql).all(cleanEmail)) as Array<{ account_id?: unknown }>;
        for (const row of rows) addId(row.account_id);
        if (distinctIds.size > 1) return true;
    } else {
        const hasEvents = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='events'").get()?.ok);
        if (hasEvents) {
            const hasAliases = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='event_aliases'").get()?.ok);
            const aliasJoin = hasAliases ? 'LEFT JOIN event_aliases a ON a.legacy_key = e.event_key' : '';
            const aliasCond = hasAliases ? 'a.legacy_key IS NULL AND ' : '';
            const tsCond = asOf !== null ? 'e.timestamp > 0 AND e.timestamp < ? AND ' : '';
            const sql = `
                SELECT DISTINCT trim(COALESCE(json_extract(e.payload, '$.account_id'), COALESCE(e.account_id, ''))) AS account_id
                FROM events e
                ${aliasJoin}
                WHERE ${aliasCond}${tsCond}
                  COALESCE(json_extract(e.payload, '$.db_file'), '') NOT IN ('recovered_session.db', 'recovered_enterprise_session.db')
                  AND trim(COALESCE(json_extract(e.payload, '$.account_id'), COALESCE(e.account_id, ''))) <> ''
                  AND lower(trim(COALESCE(json_extract(e.payload, '$.account_email'), ''))) = ?
                LIMIT 2
            `;
            const rows = (asOf !== null
                ? conn.prepare(sql).all(asOf, cleanEmail)
                : conn.prepare(sql).all(cleanEmail)) as Array<{ account_id?: unknown }>;
            for (const row of rows) addId(row.account_id);
            if (distinctIds.size > 1) return true;
        }
    }
    if (options?.pinnedQuotaIdentityPairs) {
        for (const [aid, em] of options.pinnedQuotaIdentityPairs) {
            if (em === cleanEmail) {
                addId(aid);
                if (distinctIds.size > 1) return true;
            }
        }
        return distinctIds.size > 1;
    }
    const hasSnapshots = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='quota_cycle_snapshots'").get()?.ok);
    if (hasSnapshots) {
        const snapRows = (asOf !== null
            ? conn.prepare(
                "SELECT DISTINCT account_id FROM quota_cycle_snapshots WHERE account_id <> '' AND account_email_lower = ? AND first_observed_at < ? LIMIT 2"
            ).all(cleanEmail, asOf)
            : conn.prepare(
                "SELECT DISTINCT account_id FROM quota_cycle_snapshots WHERE account_id <> '' AND account_email_lower = ? LIMIT 2"
            ).all(cleanEmail)) as Array<{ account_id?: unknown }>;
        for (const row of snapRows) {
            addId(row.account_id);
            if (distinctIds.size > 1) return true;
        }
    }
    return distinctIds.size > 1;
}

/**
 * D02 统一账号归属匹配：显式非空 `account_id` 优先，仅当 `account_id` 为空且 `effectiveTargetEmail` 非空时回填历史邮箱行。
 */
export function matchesUsageAccountFilter(
    eventAccountId: string | undefined | null,
    eventEmailLower: string,
    selectedAccountId: string,
    effectiveTargetEmail: string,
): boolean {
    if (selectedAccountId === 'all') return true;
    const aid = typeof eventAccountId === 'string' ? eventAccountId.trim() : '';
    if (selectedAccountId === 'unattributed') {
        return !aid && !eventEmailLower;
    }
    const isEmailFormFilter = selectedAccountId.includes('@');
    if (aid && aid === selectedAccountId) return true;
    if (aid && !isEmailFormFilter) return false;
    const target = effectiveTargetEmail || (isEmailFormFilter ? selectedAccountId.toLowerCase() : '');
    return Boolean(target && eventEmailLower && eventEmailLower === target);
}

export function isCompatibleLegacyEventMatch(
    a: Pick<LedgerEvent, 'db_file' | 'timestamp_seconds' | 'account_id' | 'account_email' | 'account_confidence' | 'environment_id' | 'trajectory_id' | 'execution'>,
    b: Pick<LedgerEvent, 'db_file' | 'timestamp_seconds' | 'account_id' | 'account_email' | 'account_confidence' | 'environment_id' | 'trajectory_id' | 'execution'>,
): boolean {
    const dbA = typeof a.db_file === 'string' ? a.db_file.trim() : '';
    const dbB = typeof b.db_file === 'string' ? b.db_file.trim() : '';
    if (dbA && dbB && dbA !== dbB) return false;

    const tsA = typeof a.timestamp_seconds === 'number' && Number.isFinite(a.timestamp_seconds) ? a.timestamp_seconds : 0;
    const tsB = typeof b.timestamp_seconds === 'number' && Number.isFinite(b.timestamp_seconds) ? b.timestamp_seconds : 0;
    if (tsA > 0 && tsB > 0 && tsA !== tsB) return false;

    const confA = a.account_confidence;
    const confB = b.account_confidence;
    const isFirmAccount = (conf: LedgerEvent['account_confidence']) =>
        conf !== 'inferred' && conf !== 'unknown' && conf !== 'legacy';
    const firmA = isFirmAccount(confA);
    const firmB = isFirmAccount(confB);

    const accIdA = typeof a.account_id === 'string' ? a.account_id.trim() : '';
    const accIdB = typeof b.account_id === 'string' ? b.account_id.trim() : '';
    if (firmA && firmB && accIdA && accIdB && accIdA !== accIdB) return false;

    const emailA = typeof a.account_email === 'string' ? a.account_email.trim().toLowerCase() : '';
    const emailB = typeof b.account_email === 'string' ? b.account_email.trim().toLowerCase() : '';
    if (firmA && firmB && emailA && emailB && emailA !== emailB) return false;

    const envA = typeof a.environment_id === 'string' ? a.environment_id.trim() : '';
    const envB = typeof b.environment_id === 'string' ? b.environment_id.trim() : '';
    if (envA && envB && envA !== envB) return false;

    const trajA = typeof a.trajectory_id === 'string' ? a.trajectory_id.trim() : '';
    const trajB = typeof b.trajectory_id === 'string' ? b.trajectory_id.trim() : '';
    if (trajA && trajB && trajA !== trajB) return false;

    const execA = typeof a.execution === 'string' ? a.execution.trim() : '';
    const execB = typeof b.execution === 'string' ? b.execution.trim() : '';
    if (execA && execB && execA !== execB) return false;

    return true;
}

export interface EventIndexFilter {
    accountId?: string;
    accountEmail?: string;
    environmentId?: string;
}

/**
 * P1-03: 亚毫秒探查 `event_index` 中是否存在指定邮箱的无 `account_id` 历史行。
 * 当不存在时，账号筛选可直接下推纯 `account_id = ?`，避免 `OR` 导致 SQLite 放弃 `event_index_synth_acc_time` 复合索引。
 */
export function hasLegacyEmailOnlyIndexRows(conn: DatabaseSync, emailLower: string): boolean {
    const clean = typeof emailLower === 'string' ? emailLower.trim().toLowerCase() : '';
    if (!clean) return false;
    try {
        return Boolean(
            conn.prepare(
                "SELECT 1 AS ok FROM event_index WHERE is_synthetic = 0 AND account_id = '' AND account_email_lower = ? LIMIT 1"
            ).get(clean)?.ok
        );
    } catch {
        return true;
    }
}

export function buildEventIndexFilterWhere(
    filter: EventIndexFilter,
    aliasPrefix = '',
    conn?: DatabaseSync,
): { clauses: string[]; params: Array<string | number> } {
    const p = aliasPrefix ? `${aliasPrefix}.` : '';
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    const accId = (filter.accountId ?? 'all').trim() || 'all';
    const accEmail = (filter.accountEmail ?? '').trim().toLowerCase();
    if (accId === 'unattributed') {
        clauses.push(`${p}account_id = '' AND ${p}account_email_lower = ''`);
    } else if (accId !== 'all' || accEmail) {
        const isEmailFormId = accId !== 'all' && accId.includes('@');
        const targetEmail = accEmail || (isEmailFormId ? accId.toLowerCase() : '');
        if (accId !== 'all' && targetEmail) {
            if (isEmailFormId) {
                clauses.push(`(${p}account_id = ? OR ${p}account_email_lower = ?)`);
                params.push(accId, targetEmail);
            } else if (conn && !hasLegacyEmailOnlyIndexRows(conn, targetEmail)) {
                // P1-03: No email-only legacy rows exist for this email; keep pure composite index predicate.
                clauses.push(`${p}account_id = ?`);
                params.push(accId);
            } else {
                // D02: Explicit non-empty account_id takes precedence; email only backfills legacy rows with empty account_id
                clauses.push(`(${p}account_id = ? OR (${p}account_id = '' AND ${p}account_email_lower = ?))`);
                params.push(accId, targetEmail);
            }
        } else if (targetEmail) {
            clauses.push(`${p}account_email_lower = ?`);
            params.push(targetEmail);
        } else if (accId !== 'all') {
            clauses.push(`${p}account_id = ?`);
            params.push(accId);
        }
    }
    const envId = (filter.environmentId ?? 'all').trim() || 'all';
    if (envId === 'local') {
        clauses.push(`${p}env_kind = 'local'`);
    } else if (envId === 'ssh') {
        clauses.push(`${p}env_kind = 'ssh'`);
    } else if (envId !== 'all') {
        clauses.push(`${p}env_id = ?`);
        params.push(envId);
    }
    return { clauses, params };
}

export function buildInsightEventIndexSelectQuery(options: {
    hasRateLocks: boolean;
    startSec?: number | null;
    endExclusiveSec?: number | null;
    filter?: EventIndexFilter;
    orderBySessionGroup?: boolean;
    conn?: DatabaseSync;
}): { sql: string; params: Array<string | number> } {
    const baseWhereParts = ['ei.is_synthetic = 0'];
    const baseParams: Array<string | number> = [];
    if (typeof options.startSec === 'number' && Number.isFinite(options.startSec) && options.startSec > 0) {
        baseWhereParts.push('ei.timestamp >= ?');
        baseParams.push(Math.floor(options.startSec));
    }
    if (typeof options.endExclusiveSec === 'number' && Number.isFinite(options.endExclusiveSec) && options.endExclusiveSec > 0) {
        baseWhereParts.push('ei.timestamp < ?');
        baseParams.push(Math.floor(options.endExclusiveSec));
    }
    let hasTrajectoryIdCol = true;
    let hasGenerationIndexCol = true;
    let hasExecutionCol = true;
    let hasAccountTypeCol = true;
    let hasTimestampKindCol = true;
    let hasTurnIndexCol = true;
    let hasTurnActiveCol = true;
    let hasTurnToolCallsCol = true;
    if (options.conn) {
        try {
            const colNames = new Set(
                (options.conn.prepare('PRAGMA table_info(event_index)').all() as Array<{ name?: unknown }>)
                    .map(c => String(c.name ?? ''))
            );
            hasTrajectoryIdCol = colNames.has('trajectory_id');
            hasGenerationIndexCol = colNames.has('generation_index');
            hasExecutionCol = colNames.has('execution');
            hasAccountTypeCol = colNames.has('account_type');
            hasTimestampKindCol = colNames.has('timestamp_kind');
            hasTurnIndexCol = colNames.has('turn_index');
            hasTurnActiveCol = colNames.has('turn_active_seconds');
            hasTurnToolCallsCol = colNames.has('turn_tool_calls');
        } catch {
            hasTrajectoryIdCol = false;
            hasGenerationIndexCol = false;
            hasExecutionCol = false;
            hasAccountTypeCol = false;
            hasTimestampKindCol = false;
            hasTurnIndexCol = false;
            hasTurnActiveCol = false;
            hasTurnToolCallsCol = false;
        }
    }
    const extColsSelect = [
        hasTrajectoryIdCol ? 'ei.trajectory_id' : "'' AS trajectory_id",
        hasGenerationIndexCol ? 'ei.generation_index' : 'NULL AS generation_index',
        hasExecutionCol ? 'ei.execution' : "'' AS execution",
        hasAccountTypeCol ? 'ei.account_type' : "'unknown' AS account_type",
    ].join(', ');
    const tsKindSelect = hasTimestampKindCol ? 'ei.timestamp_kind' : "'' AS timestamp_kind";
    const turnColsSelect = [
        hasTurnIndexCol ? 'ei.turn_index' : 'NULL AS turn_index',
        hasTurnActiveCol ? 'ei.turn_active_seconds' : 'NULL AS turn_active_seconds',
        hasTurnToolCallsCol ? 'ei.turn_tool_calls' : 'NULL AS turn_tool_calls',
    ].join(', ');
    const selectCols = options.hasRateLocks
        ? `SELECT ei.event_key, ei.timestamp, ei.account_id, ei.account_email_lower, ei.account_confidence, ei.env_kind, ei.env_id, ei.env_label, ei.model, ei.thinking_effort,
                  ei.input_tokens, ei.output_tokens, ei.cached_tokens, ei.cache_write_tokens, ei.total_tokens,
                  ei.streaming_duration_seconds, ei.ttft_seconds, ei.source_id, ei.db_file, ei.legacy_event_key,
                  ${extColsSelect}, ${tsKindSelect}, ${turnColsSelect},
                  rl.usd AS lock_usd, rl.unit_price AS lock_unit_price
           FROM event_index ei
           LEFT JOIN rate_locks rl ON rl.event_key = ei.event_key`
        : `SELECT ei.event_key, ei.timestamp, ei.account_id, ei.account_email_lower, ei.account_confidence, ei.env_kind, ei.env_id, ei.env_label, ei.model, ei.thinking_effort,
                  ei.input_tokens, ei.output_tokens, ei.cached_tokens, ei.cache_write_tokens, ei.total_tokens,
                  ei.streaming_duration_seconds, ei.ttft_seconds, ei.source_id, ei.db_file, ei.legacy_event_key,
                  ${extColsSelect}, ${tsKindSelect}, ${turnColsSelect},
                  NULL AS lock_usd, NULL AS lock_unit_price
           FROM event_index ei`;
    if (options.orderBySessionGroup && options.conn) {
        registerSessionGroupKeyFunction(options.conn);
    }

    // P1-03: When filtering by explicit accountId + non-conflicting legacy email that DOES have email-only index rows,
    // split into two mutually exclusive UNION ALL branches so SQLite uses event_index_synth_acc_time and
    // event_index_synth_email_time instead of degrading to a full time-window scan.
    const filterAccId = (options.filter?.accountId ?? 'all').trim() || 'all';
    const filterAccEmail = (options.filter?.accountEmail ?? '').trim().toLowerCase();
    const shouldUseDisjointUnion = Boolean(
        options.conn &&
        filterAccId !== 'all' &&
        filterAccId !== 'unattributed' &&
        !filterAccId.includes('@') &&
        filterAccEmail &&
        hasLegacyEmailOnlyIndexRows(options.conn, filterAccEmail)
    );
    if (shouldUseDisjointUnion) {
        const envFilt = buildEventIndexFilterWhere({ environmentId: options.filter?.environmentId }, 'ei', options.conn);
        const branch1Where = [...baseWhereParts, 'ei.account_id = ?', ...envFilt.clauses].join(' AND ');
        const branch2Where = [...baseWhereParts, "ei.account_id = ''", 'ei.account_email_lower = ?', ...envFilt.clauses].join(' AND ');
        const branch1Params = [...baseParams, filterAccId, ...envFilt.params];
        const branch2Params = [...baseParams, filterAccEmail, ...envFilt.params];
        const unionSql = `${selectCols} WHERE ${branch1Where} UNION ALL ${selectCols} WHERE ${branch2Where}`;
        if (options.orderBySessionGroup) {
            const sql = `SELECT * FROM (${unionSql}) u ORDER BY gb_session_group_key(u.env_kind, u.env_id, u.env_label, u.trajectory_id, u.source_id, u.db_file), u.timestamp`;
            return { sql, params: [...branch1Params, ...branch2Params] };
        }
        return { sql: unionSql, params: [...branch1Params, ...branch2Params] };
    }

    const whereParts = [...baseWhereParts];
    const params = [...baseParams];
    if (options.filter) {
        const filt = buildEventIndexFilterWhere(options.filter, 'ei', options.conn);
        whereParts.push(...filt.clauses);
        params.push(...filt.params);
    }
    const whereSql = `WHERE ${whereParts.join(' AND ')}`;
    const orderSql = options.orderBySessionGroup
        ? ' ORDER BY gb_session_group_key(ei.env_kind, ei.env_id, ei.env_label, ei.trajectory_id, ei.source_id, ei.db_file), ei.timestamp'
        : '';
    return { sql: `${selectCols} ${whereSql}${orderSql}`, params };
}

export function extractEventIndexTuple(event: LedgerEvent, lastSeq = 0) {
    const evEnv = normalizeEventEnvironment(event);
    const isSynthetic =
        event.db_file === 'recovered_session.db' || event.db_file === 'recovered_enterprise_session.db' ? 1 : 0;
    const accId = typeof event.account_id === 'string' ? event.account_id.trim() : '';
    const accEmail = typeof event.account_email === 'string' ? event.account_email.trim() : '';
    const genIndex =
        typeof event.generation_index === 'number' && Number.isSafeInteger(event.generation_index) && event.generation_index >= 0
            ? event.generation_index
            : null;
    const accType =
        event.account_type === 'consumer' || event.account_type === 'enterprise_vertex'
            ? event.account_type
            : 'unknown';
    return {
        event_key: event.event_key!,
        timestamp: event.timestamp_seconds ?? 0,
        last_seq: lastSeq,
        account_id: accId,
        account_email: accEmail,
        account_email_lower: accEmail.toLowerCase(),
        account_confidence: event.account_confidence ?? 'unknown',
        env_kind: evEnv.kind,
        env_id: evEnv.id,
        env_label: evEnv.label,
        model: event.model,
        thinking_effort: event.thinking_effort ?? '',
        input_tokens: event.input_tokens ?? 0,
        output_tokens: event.output_tokens ?? 0,
        cached_tokens: event.cached_tokens ?? 0,
        cache_write_tokens: event.cache_write_tokens ?? 0,
        total_tokens: event.total_tokens ?? 0,
        streaming_duration_seconds:
            typeof event.streaming_duration_seconds === 'number' && Number.isFinite(event.streaming_duration_seconds)
                ? event.streaming_duration_seconds
                : null,
        ttft_seconds:
            typeof event.ttft_seconds === 'number' && Number.isFinite(event.ttft_seconds)
                ? event.ttft_seconds
                : null,
        source_id: typeof event.source_id === 'string' ? event.source_id : '',
        db_file: typeof event.db_file === 'string' ? event.db_file : '',
        legacy_event_key: typeof event.legacy_event_key === 'string' ? event.legacy_event_key : '',
        is_synthetic: isSynthetic,
        trajectory_id: typeof event.trajectory_id === 'string' ? event.trajectory_id.trim() : '',
        generation_index: genIndex,
        execution: typeof event.execution === 'string' ? event.execution : '',
        account_type: accType,
        timestamp_kind: event.timestamp_kind === 'end' ? 'end' : event.timestamp_kind === 'start' ? 'start' : '',
        turn_index:
            typeof event.turn_index === 'number' && Number.isSafeInteger(event.turn_index) && event.turn_index > 0
                ? event.turn_index
                : null,
        turn_active_seconds:
            typeof event.turn_active_seconds === 'number' && Number.isFinite(event.turn_active_seconds) && event.turn_active_seconds >= 0 && event.turn_active_seconds <= 86400
                ? event.turn_active_seconds
                : null,
        turn_tool_calls:
            typeof event.turn_tool_calls === 'number' && Number.isSafeInteger(event.turn_tool_calls) && event.turn_tool_calls >= 0
                ? event.turn_tool_calls
                : null,
    };
}

export const UPSERT_EVENT_INDEX_SQL = `INSERT OR REPLACE INTO event_index(
    event_key,timestamp,last_seq,account_id,account_email,account_email_lower,account_confidence,
    env_kind,env_id,env_label,model,thinking_effort,
    input_tokens,output_tokens,cached_tokens,cache_write_tokens,total_tokens,
    streaming_duration_seconds,ttft_seconds,source_id,db_file,legacy_event_key,is_synthetic,
    trajectory_id,generation_index,execution,account_type,timestamp_kind,
    turn_index,turn_active_seconds,turn_tool_calls
) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;

export function runUpsertEventIndex(
    stmt: ReturnType<DatabaseSync['prepare']>,
    event: LedgerEvent,
    lastSeq = 0
): void {
    const t = extractEventIndexTuple(event, lastSeq);
    stmt.run(
        t.event_key,
        t.timestamp,
        t.last_seq,
        t.account_id,
        t.account_email,
        t.account_email_lower,
        t.account_confidence,
        t.env_kind,
        t.env_id,
        t.env_label,
        t.model,
        t.thinking_effort,
        t.input_tokens,
        t.output_tokens,
        t.cached_tokens,
        t.cache_write_tokens,
        t.total_tokens,
        t.streaming_duration_seconds,
        t.ttft_seconds,
        t.source_id,
        t.db_file,
        t.legacy_event_key,
        t.is_synthetic,
        t.trajectory_id,
        t.generation_index,
        t.execution,
        t.account_type,
        t.timestamp_kind,
        t.turn_index,
        t.turn_active_seconds,
        t.turn_tool_calls
    );
}

const REQUIRED_EVENT_INDEX_COLUMNS = [
    'event_key',
    'timestamp',
    'account_id',
    'account_email_lower',
    'account_confidence',
    'env_kind',
    'env_id',
    'env_label',
    'model',
    'thinking_effort',
    'input_tokens',
    'output_tokens',
    'cached_tokens',
    'cache_write_tokens',
    'total_tokens',
    'source_id',
    'db_file',
    'legacy_event_key',
    'is_synthetic',
    'trajectory_id',
    'generation_index',
    'execution',
    'account_type',
    'timestamp_kind',
    'turn_index',
    'turn_active_seconds',
    'turn_tool_calls',
] as const;

export function hasRequiredEventIndexColumns(db: DatabaseSync): boolean {
    try {
        const cols = new Set(
            (db.prepare('PRAGMA table_info(event_index)').all() as Array<{ name?: unknown }>)
                .map(c => String(c.name ?? ''))
        );
        return REQUIRED_EVENT_INDEX_COLUMNS.every(col => cols.has(col));
    } catch {
        return false;
    }
}

export function isEventIndexCurrent(
    db: DatabaseSync,
    revision: number,
    options?: { verifyCounts?: boolean },
): boolean {
    try {
        const schemaRow = db.prepare("SELECT value FROM ledger_meta WHERE key='event_index_schema'").get() as { value?: unknown } | undefined;
        if (schemaRow?.value !== EVENT_INDEX_SCHEMA_VERSION) return false;
        const revRow = db.prepare("SELECT value FROM ledger_meta WHERE key='event_index_rev'").get() as { value?: unknown } | undefined;
        if (revRow?.value !== String(revision)) return false;
        const phaseRow = db.prepare("SELECT value FROM ledger_meta WHERE key='event_index_backfill_phase'").get() as { value?: unknown } | undefined;
        if (phaseRow?.value) return false;
        // B07-05: Verify physical columns match the advertised schema version so mixed-schema ledgers fall back cleanly.
        if (!hasRequiredEventIndexColumns(db)) return false;
        // P1-03: Avoid full-table COUNT(*) scans on hot read/write paths; full table verification runs on maintenance/backfill checks.
        if (options?.verifyCounts) {
            const aliasRow = db.prepare("SELECT value FROM ledger_meta WHERE key='event_index_aliases'").get() as { value?: unknown } | undefined;
            if (aliasRow?.value !== undefined) {
                const aliasCount = Number(db.prepare('SELECT COUNT(*) AS n FROM event_aliases').get()?.n ?? 0);
                if (aliasRow.value !== String(aliasCount)) return false;
            }
            const evCountRow = db.prepare("SELECT value FROM ledger_meta WHERE key='event_index_events_n'").get() as { value?: unknown } | undefined;
            if (evCountRow?.value !== undefined) {
                const eventsCount = Number(db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n ?? 0);
                if (evCountRow.value !== String(eventsCount)) return false;
            }
        }
        return true;
    } catch {
        return false;
    }
}

const BACKFILL_META_KEYS_SQL = [
    "'event_index_backfill_cursor'",
    "'event_index_backfill_target_rev'",
    "'event_index_backfill_schema'",
    "'event_index_backfill_phase'",
    "'event_index_backfill_active_n'",
    "'event_index_backfill_index_n'",
    "'event_index_backfill_target_aliases'",
    "'event_index_backfill_target_events_n'",
    "'event_index_backfill_verify_retry'",
].join(',');

export function markEventIndexSynced(
    db: DatabaseSync,
    revision: number,
    options?: { skipCounts?: boolean },
): void {
    const put = db.prepare('INSERT OR REPLACE INTO ledger_meta(key,value) VALUES(?,?)');
    put.run('event_index_schema', EVENT_INDEX_SCHEMA_VERSION);
    put.run('event_index_rev', String(revision));
    if (!options?.skipCounts) {
        const aliasCount = Number(db.prepare('SELECT COUNT(*) AS n FROM event_aliases').get()?.n ?? 0);
        const eventsCount = Number(db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n ?? 0);
        put.run('event_index_aliases', String(aliasCount));
        put.run('event_index_events_n', String(eventsCount));
    }
    db.prepare(`DELETE FROM ledger_meta WHERE key IN (${BACKFILL_META_KEYS_SQL})`).run();
}

export function resetEventIndexBackfillState(db: DatabaseSync): void {
    try {
        db.prepare(
            `DELETE FROM ledger_meta WHERE key IN ('event_index_schema','event_index_rev','event_index_aliases','event_index_events_n',${BACKFILL_META_KEYS_SQL})`
        ).run();
    } catch {
        // ignore if ledger_meta absent
    }
}

export function getActiveEventIndexBackfillCursor(db: DatabaseSync): string | null {
    try {
        const schemaRow = db.prepare("SELECT value FROM ledger_meta WHERE key='event_index_backfill_schema'").get() as { value?: unknown } | undefined;
        if (schemaRow?.value !== EVENT_INDEX_SCHEMA_VERSION) return null;
        const phaseRow = db.prepare("SELECT value FROM ledger_meta WHERE key='event_index_backfill_phase'").get() as { value?: unknown } | undefined;
        const phase = typeof phaseRow?.value === 'string' ? phaseRow.value : 'fill';
        if (phase === 'verify_missing' || phase === 'verify_extra') {
            return '\uffff';
        }
        const row = db.prepare("SELECT value FROM ledger_meta WHERE key='event_index_backfill_cursor'").get() as { value?: unknown } | undefined;
        return typeof row?.value === 'string' && row.value.length > 0 ? row.value : null;
    } catch {
        return null;
    }
}

export function stepEventIndexBackfill(
    db: DatabaseSync,
    revision: number,
    options?: { batchSize?: number; timeBudgetMs?: number }
): { done: boolean; processed: number; ready: boolean; progressed: boolean } {
    if (isEventIndexCurrent(db, revision)) {
        return { done: true, processed: 0, ready: true, progressed: true };
    }
    const maxBatchRows = Math.max(100, Math.min(20_000, Math.floor(options?.batchSize ?? 2000)));
    const timeBudgetMs = options?.timeBudgetMs ?? 25;
    const hasBudget = Number.isFinite(timeBudgetMs) && timeBudgetMs > 0;
    const chunkSize = hasBudget ? Math.max(100, Math.min(maxBatchRows, 500)) : maxBatchRows;
    const startedAt = Date.now();
    const budgetExceeded = () => hasBudget && Date.now() - startedAt >= timeBudgetMs;
    let processed = 0;

    try {
        ensureEventIndexSchema(db);
        if (isEventIndexCurrent(db, revision)) {
            return { done: true, processed: 0, ready: true, progressed: true };
        }
        const getMeta = db.prepare('SELECT value FROM ledger_meta WHERE key=?');
        const putMeta = db.prepare('INSERT OR REPLACE INTO ledger_meta(key,value) VALUES(?,?)');
        const readStrMeta = (key: string, fallback = '') => {
            const row = getMeta.get(key) as { value?: unknown } | undefined;
            return typeof row?.value === 'string' ? row.value : fallback;
        };
        const readIntMeta = (key: string, fallback = 0) => {
            const parsed = Number(readStrMeta(key, String(fallback)));
            return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
        };

        const schemaTag = readStrMeta('event_index_backfill_schema');
        let phase = readStrMeta('event_index_backfill_phase', 'fill');
        let cursor = readStrMeta('event_index_backfill_cursor');
        if (schemaTag !== EVENT_INDEX_SCHEMA_VERSION || !['fill', 'verify_missing', 'verify_extra'].includes(phase)) {
            db.exec('BEGIN IMMEDIATE');
            try {
                db.exec('DELETE FROM event_index');
                putMeta.run('event_index_backfill_schema', EVENT_INDEX_SCHEMA_VERSION);
                putMeta.run('event_index_backfill_phase', 'fill');
                putMeta.run('event_index_backfill_cursor', '');
                putMeta.run('event_index_backfill_active_n', '0');
                putMeta.run('event_index_backfill_index_n', '0');
                putMeta.run('event_index_backfill_verify_retry', '0');
                db.exec('COMMIT');
            } catch (err) {
                safeRollback(db);
                throw err;
            }
            phase = 'fill';
            cursor = '';
        }

        if (phase === 'fill') {
            const upsertStmt = db.prepare(UPSERT_EVENT_INDEX_SQL);
            const selectBatch = db.prepare(
                `SELECT e.event_key, e.payload,
                        COALESCE((SELECT MAX(r.seq) FROM event_revisions r WHERE r.event_key=e.event_key), 0) AS max_seq
                 FROM events e
                 LEFT JOIN event_aliases a ON a.legacy_key=e.event_key
                 WHERE a.legacy_key IS NULL AND e.event_key > ?
                 ORDER BY e.event_key
                 LIMIT ?`
            );

            db.exec('BEGIN IMMEDIATE');
            try {
                putMeta.run('event_index_backfill_target_rev', String(revision));
                let exhausted = false;
                while (true) {
                    const remainingBudgetRows = maxBatchRows - processed;
                    if (remainingBudgetRows <= 0) break;
                    const fetchLimit = Math.min(chunkSize, remainingBudgetRows);
                    const batch = selectBatch.all(cursor, fetchLimit) as Array<{
                        event_key: unknown;
                        payload: unknown;
                        max_seq: unknown;
                    }>;
                    for (const row of batch) {
                        const key = String(row.event_key);
                        const event = JSON.parse(String(row.payload)) as LedgerEvent;
                        if (!event.event_key) event.event_key = key;
                        runUpsertEventIndex(upsertStmt, event, Number(row.max_seq ?? 0));
                        cursor = key;
                        processed++;
                    }
                    if (batch.length < fetchLimit) {
                        exhausted = true;
                        break;
                    }
                    putMeta.run('event_index_backfill_cursor', cursor);
                    if (budgetExceeded()) {
                        break;
                    }
                }

                if (exhausted) {
                    const latestRev = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? revision);
                    const aliasCount = Number(db.prepare('SELECT COUNT(*) AS n FROM event_aliases').get()?.n ?? 0);
                    const eventsCount = Number(db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n ?? 0);
                    putMeta.run('event_index_backfill_phase', 'verify_missing');
                    putMeta.run('event_index_backfill_cursor', '');
                    putMeta.run('event_index_backfill_active_n', '0');
                    putMeta.run('event_index_backfill_index_n', '0');
                    putMeta.run('event_index_backfill_target_rev', String(latestRev));
                    putMeta.run('event_index_backfill_target_aliases', String(aliasCount));
                    putMeta.run('event_index_backfill_target_events_n', String(eventsCount));
                    putMeta.run('event_index_backfill_verify_retry', '0');
                    db.exec('COMMIT');
                    return { done: false, processed, ready: false, progressed: true };
                }

                putMeta.run('event_index_backfill_cursor', cursor);
                db.exec('COMMIT');
                return { done: false, processed, ready: false, progressed: true };
            } catch (err) {
                safeRollback(db);
                throw err;
            }
        }

        if (phase === 'verify_missing') {
            let activeN = readIntMeta('event_index_backfill_active_n', 0);
            const selectMissingBatch = db.prepare(
                `SELECT e.event_key,
                        (CASE WHEN ei.event_key IS NULL OR ei.last_seq <> COALESCE(
                            (SELECT MAX(r.seq) FROM event_revisions r WHERE r.event_key=e.event_key), 0
                        ) THEN 1 ELSE 0 END) AS is_missing
                 FROM events e
                 LEFT JOIN event_aliases a ON a.legacy_key=e.event_key
                 LEFT JOIN event_index ei ON ei.event_key=e.event_key
                 WHERE a.legacy_key IS NULL AND e.event_key > ?
                 ORDER BY e.event_key
                 LIMIT ?`
            );
            let mismatch = false;
            let exhausted = false;
            while (true) {
                const remainingBudgetRows = maxBatchRows - processed;
                if (remainingBudgetRows <= 0) break;
                const fetchLimit = Math.min(chunkSize, remainingBudgetRows);
                const batch = selectMissingBatch.all(cursor, fetchLimit) as Array<{ event_key: unknown; is_missing: unknown }>;
                for (const row of batch) {
                    if (Number(row.is_missing) === 1) {
                        mismatch = true;
                        break;
                    }
                    cursor = String(row.event_key);
                    activeN += 1;
                    processed += 1;
                }
                if (mismatch) break;
                if (batch.length < fetchLimit) {
                    exhausted = true;
                    break;
                }
                if (budgetExceeded()) {
                    break;
                }
            }

            db.exec('BEGIN IMMEDIATE');
            try {
                if (mismatch) {
                    db.exec('DELETE FROM event_index');
                    putMeta.run('event_index_backfill_phase', 'fill');
                    putMeta.run('event_index_backfill_cursor', '');
                    putMeta.run('event_index_backfill_active_n', '0');
                    putMeta.run('event_index_backfill_index_n', '0');
                    putMeta.run('event_index_backfill_verify_retry', '0');
                } else if (exhausted) {
                    putMeta.run('event_index_backfill_phase', 'verify_extra');
                    putMeta.run('event_index_backfill_cursor', '');
                    putMeta.run('event_index_backfill_active_n', String(activeN));
                    putMeta.run('event_index_backfill_index_n', '0');
                } else {
                    putMeta.run('event_index_backfill_cursor', cursor);
                    putMeta.run('event_index_backfill_active_n', String(activeN));
                }
                db.exec('COMMIT');
            } catch (err) {
                safeRollback(db);
                throw err;
            }
            return { done: false, processed, ready: false, progressed: true };
        }

        // phase === 'verify_extra'
        let indexN = readIntMeta('event_index_backfill_index_n', 0);
        const activeN = readIntMeta('event_index_backfill_active_n', 0);
        const targetRev = readIntMeta('event_index_backfill_target_rev', revision);
        const targetAliases = readIntMeta('event_index_backfill_target_aliases', -1);
        const targetEventsN = readIntMeta('event_index_backfill_target_events_n', -1);
        const verifyRetry = readIntMeta('event_index_backfill_verify_retry', 0);

        const selectExtraBatch = db.prepare(
            `SELECT ei.event_key,
                    (CASE WHEN e.event_key IS NULL OR a.legacy_key IS NOT NULL THEN 1 ELSE 0 END) AS is_extra
             FROM event_index ei
             LEFT JOIN events e ON e.event_key=ei.event_key
             LEFT JOIN event_aliases a ON a.legacy_key=ei.event_key
             WHERE ei.event_key > ?
             ORDER BY ei.event_key
             LIMIT ?`
        );
        let mismatch = false;
        let exhausted = false;
        while (true) {
            const remainingBudgetRows = maxBatchRows - processed;
            if (remainingBudgetRows <= 0) break;
            const fetchLimit = Math.min(chunkSize, remainingBudgetRows);
            const batch = selectExtraBatch.all(cursor, fetchLimit) as Array<{ event_key: unknown; is_extra: unknown }>;
            for (const row of batch) {
                if (Number(row.is_extra) === 1) {
                    mismatch = true;
                    break;
                }
                cursor = String(row.event_key);
                indexN += 1;
                processed += 1;
            }
            if (mismatch) break;
            if (batch.length < fetchLimit) {
                exhausted = true;
                break;
            }
            if (budgetExceeded()) {
                break;
            }
        }

        db.exec('BEGIN IMMEDIATE');
        try {
            if (mismatch) {
                db.exec('DELETE FROM event_index');
                putMeta.run('event_index_backfill_phase', 'fill');
                putMeta.run('event_index_backfill_cursor', '');
                putMeta.run('event_index_backfill_active_n', '0');
                putMeta.run('event_index_backfill_index_n', '0');
                putMeta.run('event_index_backfill_verify_retry', '0');
                db.exec('COMMIT');
                return { done: false, processed, ready: false, progressed: true };
            }
            if (exhausted) {
                const latestRev = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? revision);
                const aliasCount = Number(db.prepare('SELECT COUNT(*) AS n FROM event_aliases').get()?.n ?? 0);
                const eventsCount = Number(db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n ?? 0);
                if (
                    activeN === indexN &&
                    latestRev === targetRev &&
                    aliasCount === targetAliases &&
                    eventsCount === targetEventsN
                ) {
                    markEventIndexSynced(db, latestRev);
                    db.exec('COMMIT');
                    return { done: true, processed, ready: true, progressed: true };
                }
                const maxVerifyRetries = activeN === indexN ? 3 : 1;
                if (verifyRetry < maxVerifyRetries) {
                    putMeta.run('event_index_backfill_phase', 'verify_missing');
                    putMeta.run('event_index_backfill_cursor', '');
                    putMeta.run('event_index_backfill_active_n', '0');
                    putMeta.run('event_index_backfill_index_n', '0');
                    putMeta.run('event_index_backfill_target_rev', String(latestRev));
                    putMeta.run('event_index_backfill_target_aliases', String(aliasCount));
                    putMeta.run('event_index_backfill_target_events_n', String(eventsCount));
                    putMeta.run('event_index_backfill_verify_retry', String(verifyRetry + 1));
                } else {
                    db.exec('DELETE FROM event_index');
                    putMeta.run('event_index_backfill_phase', 'fill');
                    putMeta.run('event_index_backfill_cursor', '');
                    putMeta.run('event_index_backfill_active_n', '0');
                    putMeta.run('event_index_backfill_index_n', '0');
                    putMeta.run('event_index_backfill_verify_retry', '0');
                }
                db.exec('COMMIT');
                return { done: false, processed, ready: false, progressed: true };
            }
            putMeta.run('event_index_backfill_cursor', cursor);
            putMeta.run('event_index_backfill_index_n', String(indexN));
            db.exec('COMMIT');
            return { done: false, processed, ready: false, progressed: true };
        } catch (err) {
            safeRollback(db);
            throw err;
        }
    } catch {
        // Read-only connection or transient lock: safely leave compatible query path active
        return { done: false, processed, ready: false, progressed: false };
    }
}

export function ensureEventIndexSynced(db: DatabaseSync, revision: number): boolean {
    if (isEventIndexCurrent(db, revision)) return true;
    try {
        for (let iter = 0; iter < 100_000; iter++) {
            const step = stepEventIndexBackfill(db, revision, {
                batchSize: 10_000,
                timeBudgetMs: Number.POSITIVE_INFINITY,
            });
            if (step.ready) return true;
            if (step.done || !step.progressed) return isEventIndexCurrent(db, revision);
        }
        return isEventIndexCurrent(db, revision);
    } catch {
        // Read-only connection or transient lock: safely fall back to events table scan
        return false;
    }
}

function hydrateIndexRowFromColumnar(
    row: Record<string, unknown>,
    ignoreLegacyRates: boolean,
    selectLock: ReturnType<DatabaseSync['prepare']>,
    legacyLockVerifier: LegacyRateLockVerifier | null,
    parseUnitPrice: (raw: string) => ApiPricing | null,
    resolveLocalDateParts: (ts: number) => { localDate: string; localHour: string; localHourStartSec: number; localOffsetSuffix: string }
): IndexedLedgerRow {
    const rawModel = String(row.model ?? '');
    const rawEffort = typeof row.thinking_effort === 'string' && row.thinking_effort ? row.thinking_effort : undefined;
    const effort =
        normalizeThinkingEffort(rawEffort) ??
        (rawModel ? extractThinkingEffort(rawModel) : undefined);
    const resolvedModel = resolveDatabaseModelFullName(rawModel, null);
    const accId = typeof row.account_id === 'string' && row.account_id ? row.account_id : undefined;
    const accEmail = typeof row.account_email === 'string' && row.account_email ? row.account_email : undefined;
    const accEmailLower = typeof row.account_email_lower === 'string' ? row.account_email_lower : (accEmail ? accEmail.toLowerCase() : '');
    const envKind: 'local' | 'ssh' = row.env_kind === 'ssh' ? 'ssh' : 'local';
    const envId = typeof row.env_id === 'string' && row.env_id ? row.env_id : (envKind === 'ssh' ? 'ssh' : 'local');
    const envLabel = typeof row.env_label === 'string' ? row.env_label : '';
    const cacheWrite = Number(row.cache_write_tokens ?? 0);
    const streamDur = row.streaming_duration_seconds !== null && row.streaming_duration_seconds !== undefined
        ? Number(row.streaming_duration_seconds)
        : undefined;
    const ttft = row.ttft_seconds !== null && row.ttft_seconds !== undefined
        ? Number(row.ttft_seconds)
        : undefined;
    const sourceId = typeof row.source_id === 'string' && row.source_id ? row.source_id : undefined;
    const dbFile = typeof row.db_file === 'string' && row.db_file ? row.db_file : undefined;
    const legacyKey = typeof row.legacy_event_key === 'string' && row.legacy_event_key ? row.legacy_event_key : undefined;
    const ts = Number(row.timestamp ?? 0);
    const event: LedgerEvent = {
        event_key: String(row.event_key),
        model: resolvedModel,
        ...(effort ? { thinking_effort: effort } : {}),
        input_tokens: Number(row.input_tokens ?? 0),
        output_tokens: Number(row.output_tokens ?? 0),
        cached_tokens: Number(row.cached_tokens ?? 0),
        ...(cacheWrite > 0 ? { cache_write_tokens: cacheWrite } : {}),
        total_tokens: Number(row.total_tokens ?? 0),
        timestamp_seconds: ts,
        ...(streamDur !== undefined ? { streaming_duration_seconds: streamDur } : {}),
        ...(ttft !== undefined ? { ttft_seconds: ttft } : {}),
        ...(accId ? { account_id: accId } : {}),
        ...(accEmail ? { account_email: accEmail } : {}),
        account_confidence: (typeof row.account_confidence === 'string' ? row.account_confidence : 'unknown') as LedgerEvent['account_confidence'],
        environment_kind: envKind,
        environment_id: envId,
        environment_label: envLabel,
        ...(sourceId ? { source_id: sourceId } : {}),
        ...(dbFile ? { db_file: dbFile } : {}),
        ...(legacyKey ? { legacy_event_key: legacyKey } : {}),
    };
    const evEnv = { kind: envKind, id: envId, label: envLabel };
    const isSynthetic = Number(row.is_synthetic ?? 0) !== 0;
    const hasRawLock = Boolean(row.unit_price);
    let lockPriceStr: string | null = hasRawLock ? String(row.unit_price) : null;
    let lockedUsd: number | null = hasRawLock && row.usd !== null && row.usd !== undefined ? Number(row.usd) : null;
    if (!ignoreLegacyRates && !hasRawLock && legacyKey && (!legacyLockVerifier || legacyLockVerifier.canInheritLegacyLock(event.event_key!, legacyKey, event))) {
        const legacyRow = selectLock.get(legacyKey);
        if (legacyRow && legacyRow.unit_price !== null && legacyRow.unit_price !== undefined) {
            lockPriceStr = String(legacyRow.unit_price);
            if (lockedUsd === null && legacyRow.usd !== null && legacyRow.usd !== undefined) {
                lockedUsd = Number(legacyRow.usd);
            }
        }
    }
    const lockedPrice = lockPriceStr ? parseUnitPrice(lockPriceStr) : null;
    const { localDate, localHour, localHourStartSec, localOffsetSuffix } = resolveLocalDateParts(ts);
    return {
        event,
        evEnv,
        isSynthetic,
        lockedPrice,
        lockedUsd,
        hasRawLock,
        accountEmailLower: accEmailLower,
        localDate,
        localHour,
        localHourStartSec,
        localOffsetSuffix,
    };
}

function hydrateIndexRowFromPayload(
    row: Record<string, unknown>,
    ignoreLegacyRates: boolean,
    selectLock: ReturnType<DatabaseSync['prepare']> | null,
    legacyLockVerifier: LegacyRateLockVerifier | null,
    dryRunLocks: Map<string, { unit_price: string; usd: number }> | undefined,
    parseUnitPrice: (raw: string) => ApiPricing | null,
    resolveLocalDateParts: (ts: number) => { localDate: string; localHour: string; localHourStartSec: number; localOffsetSuffix: string }
): IndexedLedgerRow {
    const event = JSON.parse(String(row.payload)) as LedgerEvent;
    hydrateIndexedLedgerEvent(event);
    const isSynthetic = event.db_file === 'recovered_session.db' || event.db_file === 'recovered_enterprise_session.db';
    const evEnv = normalizeEventEnvironment(event);
    let hasRawLock = false;
    let lockPriceStr: string | null = null;
    let lockedUsd: number | null = null;
    if (dryRunLocks) {
        const dryEntry = event.event_key ? dryRunLocks.get(event.event_key) : undefined;
        hasRawLock = Boolean(dryEntry);
        lockPriceStr = dryEntry ? dryEntry.unit_price : null;
        lockedUsd = dryEntry && dryEntry.usd !== null && dryEntry.usd !== undefined ? Number(dryEntry.usd) : null;
        if (!lockPriceStr && !ignoreLegacyRates && event.legacy_event_key && (!legacyLockVerifier || legacyLockVerifier.canInheritLegacyLock(event.event_key ?? '', event.legacy_event_key, event))) {
            const lr = dryRunLocks.get(event.legacy_event_key);
            if (lr?.unit_price) {
                lockPriceStr = lr.unit_price;
                if (lockedUsd === null && lr.usd !== null && lr.usd !== undefined) lockedUsd = Number(lr.usd);
            }
        }
    } else {
        hasRawLock = Boolean(row.unit_price);
        lockPriceStr = hasRawLock ? String(row.unit_price) : null;
        lockedUsd = hasRawLock && row.usd !== null && row.usd !== undefined ? Number(row.usd) : null;
        if (!ignoreLegacyRates && !hasRawLock && event.legacy_event_key && selectLock && (!legacyLockVerifier || legacyLockVerifier.canInheritLegacyLock(event.event_key ?? '', event.legacy_event_key, event))) {
            const legacyRow = selectLock.get(event.legacy_event_key);
            if (legacyRow && legacyRow.unit_price !== null && legacyRow.unit_price !== undefined) {
                lockPriceStr = String(legacyRow.unit_price);
                if (lockedUsd === null && legacyRow.usd !== null && legacyRow.usd !== undefined) {
                    lockedUsd = Number(legacyRow.usd);
                }
            }
        }
    }
    const lockedPrice = lockPriceStr ? parseUnitPrice(lockPriceStr) : null;
    const { localDate, localHour, localHourStartSec, localOffsetSuffix } = resolveLocalDateParts(event.timestamp_seconds);
    const accountEmailLower = event.account_email ? event.account_email.toLowerCase() : '';
    return { event, evEnv, isSynthetic, lockedPrice, lockedUsd, hasRawLock, accountEmailLower, localDate, localHour, localHourStartSec, localOffsetSuffix };
}

function getOrCreateLedgerCacheMeta(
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
    const periods = Array.from({ length: periodCount }, () => period());
    const periodEnvCounters = periods.map(() => ({
        localTokens: 0,
        sshTokens: 0,
        localRequests: 0,
        sshRequests: 0,
        localUsd: 0,
        sshUsd: 0,
    }));
    interface AggModelBucket {
        model: string;
        thinking_effort?: ThinkingEffortLevel;
        input_tokens: number;
        output_tokens: number;
        cached_tokens: number;
        cache_write_tokens: number;
        total_tokens: number;
        request_count: number;
        estimated_usd: number;
        unpriced_tokens: number;
        speedTracker: WeightedSpeedTracker;
    }
    const models = periods.map(() => new Map<string, AggModelBucket>());
    const effortModels = periods.map(() => new Map<string, AggModelBucket>());
    const periodSpeedTrackers = periods.map(() => new WeightedSpeedTracker());
    const daily = new Map<string, any>(), hourly = new Map<number, AggHourlyBucketEntry>();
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
                locked = JSON.parse(dry.unit_price) as ApiPricing;
                existingUsd = dry.usd;
                hasRawLock = true;
            } else if (!options.ignoreLegacyRates && event.legacy_event_key && legacyLockVerifier.canInheritLegacyLock(event.event_key, event.legacy_event_key, event)) {
                const legacyDry = dryRunLocks.get(event.legacy_event_key);
                if (legacyDry) {
                    locked = JSON.parse(legacyDry.unit_price) as ApiPricing;
                    if (existingUsd === null && legacyDry.usd !== undefined) existingUsd = Number(legacyDry.usd);
                    hasLegacyDryLock = true;
                }
            }
        }
        const key = event.model;
        if (!priceEntries.has(key))
            priceEntries.set(key, lookupPricingEntry(options.prices, key)?.entry);
        const zeroSentinel = isUnpricedZeroSentinel(locked);
        const cw = event.cache_write_tokens ?? 0;
        const lockedMissingCw = Boolean(
            locked &&
            cw > 0 &&
            (() => {
                const eff = resolveContextTierPricing(locked, event.input_tokens + event.cached_tokens + cw);
                return !Number.isFinite(eff.cacheWrite) || eff.cacheWrite! < 0;
            })()
        );
        const canReuseLocked = Boolean(locked && !zeroSentinel && !lockedMissingCw);
        const price = canReuseLocked ? locked : resolvePricingForTimestamp(priceEntries.get(key), event.timestamp_seconds, key);
        const effectivePrice = price ? resolveContextTierPricing(price, event.input_tokens + event.cached_tokens + cw) : null;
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
            const { intervals: _intervals, ...compactPrice } = price as any;
            const compactJson = JSON.stringify(compactPrice);
            if (dryRunLocks) {
                dryRunLocks.set(event.event_key, { unit_price: compactJson, usd: cost });
            } else {
                ensureWriteTx();
                saveLock!.run(event.event_key, compactJson, cost);
                rowItem.hasRawLock = true;
                rowItem.lockedPrice = compactPrice as ApiPricing;
                rowItem.lockedUsd = cost;
                changedRateMinSeq = Math.min(changedRateMinSeq, Number(firstSequence!.get(event.event_key)?.seq ?? 0));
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
    const priceJsonCache = new Map<string, ApiPricing | null>();
    const parseUnitPrice = (raw: string): ApiPricing | null => {
        if (priceJsonCache.has(raw)) return priceJsonCache.get(raw) ?? null;
        const parsed = parseValidRateLockPriceJson(raw);
        if (priceJsonCache.size < 2048) priceJsonCache.set(raw, parsed);
        return parsed;
    };
    const selectLock = dryRunLocks ? null : db.prepare('SELECT unit_price,usd FROM rate_locks WHERE event_key=?');
    const resolveLocalDateParts = createLocalDatePartsResolver();
    const ignoreLegacyRates = Boolean(options.ignoreLegacyRates);

    function* streamLedgerRows(range?: { startSec: number; endExclusiveSec: number }): Generator<IndexedLedgerRow> {
        if (range) {
            if (useColumnar) {
                const conds = ['ei.is_synthetic=0', 'ei.timestamp>=?', 'ei.timestamp<?'];
                const params: Array<string | number> = [Math.max(1, range.startSec), range.endExclusiveSec];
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
                const stmt = db.prepare(
                    `SELECT ei.event_key,ei.timestamp,ei.account_id,ei.account_email,ei.account_email_lower,ei.account_confidence,
                            ei.env_kind,ei.env_id,ei.env_label,ei.model,ei.thinking_effort,
                            ei.input_tokens,ei.output_tokens,ei.cached_tokens,ei.cache_write_tokens,ei.total_tokens,
                            ei.streaming_duration_seconds,ei.ttft_seconds,ei.source_id,ei.db_file,ei.legacy_event_key,ei.is_synthetic,
                            l.unit_price,l.usd
                     FROM event_index ei
                     LEFT JOIN rate_locks l ON l.event_key=ei.event_key
                     WHERE ${conds.join(' AND ')}`
                );
                for (const row of stmt.iterate(...params) as Iterable<Record<string, unknown>>) {
                    yield hydrateIndexRowFromColumnar(row, ignoreLegacyRates, selectLock!, legacyLockVerifier, parseUnitPrice, resolveLocalDateParts);
                }
                return;
            }
            const stmt = dryRunLocks
                ? db.prepare('SELECT e.payload FROM events e LEFT JOIN event_aliases a ON a.legacy_key=e.event_key WHERE a.legacy_key IS NULL AND e.timestamp>=? AND e.timestamp<?')
                : db.prepare('SELECT e.payload,l.unit_price,l.usd FROM events e LEFT JOIN rate_locks l ON l.event_key=e.event_key LEFT JOIN event_aliases a ON a.legacy_key=e.event_key WHERE a.legacy_key IS NULL AND e.timestamp>=? AND e.timestamp<?');
            for (const row of stmt.iterate(Math.max(1, range.startSec), range.endExclusiveSec) as Iterable<Record<string, unknown>>) {
                yield hydrateIndexRowFromPayload(row, ignoreLegacyRates, selectLock, legacyLockVerifier, dryRunLocks, parseUnitPrice, resolveLocalDateParts);
            }
            return;
        }
        // Full-ledger single-pass stream: reading 3 columns (payload + rate_lock) avoids 24-column N-API boxing overhead.
        const stmt = dryRunLocks
            ? db.prepare('SELECT e.payload FROM events e LEFT JOIN event_aliases a ON a.legacy_key=e.event_key WHERE a.legacy_key IS NULL')
            : db.prepare('SELECT e.payload,l.unit_price,l.usd FROM events e LEFT JOIN rate_locks l ON l.event_key=e.event_key LEFT JOIN event_aliases a ON a.legacy_key=e.event_key WHERE a.legacy_key IS NULL');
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

    const finalizeModelMap = (map: Map<string, AggModelBucket>): ModelTokenUsage[] =>
        [...map.values()].map(({ speedTracker, thinking_effort, ...model }) => {
            const isPriced = model.unpriced_tokens === 0;
            const isPartial = model.unpriced_tokens > 0 && model.unpriced_tokens < model.total_tokens;
            const matchedPricingKey = matchPricingKeys(model.model, extraPriceKeys);
            const entry = lookupPricingEntry(options.prices, model.model)?.entry;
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

    const addToModelMap = (
        map: Map<string, AggModelBucket>,
        event: LedgerEvent,
        cost: number | null,
        bucketKey: string,
        thinkingEffort?: ThinkingEffortLevel
    ) => {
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
        if (cost === null)
            bucket.unpriced_tokens += event.total_tokens;
        bucket.speedTracker.add(event);
    };

    const addTrend = (map: Map<string, any>, key: string, attribute: string, event: LedgerEvent) => {
        let value = map.get(key);
        if (!value) {
            value = { [attribute]: key, input_tokens: 0, output_tokens: 0, cached_tokens: 0, cache_write_tokens: 0, total_tokens: 0, request_count: 0 };
            map.set(key, value);
        }
        value.input_tokens += event.input_tokens;
        value.output_tokens += event.output_tokens;
        value.cached_tokens += event.cached_tokens;
        value.cache_write_tokens += event.cache_write_tokens ?? 0;
        value.total_tokens += event.total_tokens;
        value.request_count++;
    };

    const addHourlyBucket = (
        map: Map<number, AggHourlyBucketEntry>,
        hourStartSec: number,
        baseHourStr: string,
        offsetSuffix: string,
        event: LedgerEvent
    ) => {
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
    };

    const fillCustomDailyGaps = () => {
        if (customRange && customDaily && customRange.dayCount <= 366) {
            const [sy, sm, sd] = customRange.startDate.split('-').map(Number);
            for (let i = 0; i < customRange.dayCount; i++) {
                const cur = new Date(sy!, sm! - 1, sd! + i, 0, 0, 0, 0);
                const key = formatLocalDate(cur);
                if (!customDaily.has(key)) {
                    customDaily.set(key, { date: key, input_tokens: 0, output_tokens: 0, cached_tokens: 0, cache_write_tokens: 0, total_tokens: 0, request_count: 0 });
                }
            }
        }
        if (customRange?.isExactTimestamp && customRange.useHourly && customHourly) {
            const firstBucketSec = Math.floor(customRange.startSec / 900) * 900;
            const lastAllowedSec = Math.max(customRange.startSec, customRange.endExclusiveSec - 1);
            const maxSlots = 48;
            const maxSteps = maxSlots * 4 + 4;
            for (let ts = firstBucketSec, step = 0; ts <= lastAllowedSec && customHourly.size < maxSlots && step < maxSteps; ts += 900, step++) {
                const { localHour, localHourStartSec, localOffsetSuffix } = resolveLocalDateParts(ts);
                if (localHour && !customHourly.has(localHourStartSec)) {
                    customHourly.set(localHourStartSec, {
                        hourStartSec: localHourStartSec,
                        baseHourStr: localHour,
                        offsetSuffix: localOffsetSuffix,
                        bucket: { hour: localHour, input_tokens: 0, output_tokens: 0, cached_tokens: 0, cache_write_tokens: 0, total_tokens: 0, request_count: 0 },
                    });
                }
            }
        }
    };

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
    // Streams only the target time window directly from SQLite indexes (event_index_time or events_time), keeping Worker memory O(1).
    const cachedBase = baseSummaryKey && customRange && indexedCache
        ? indexedCache.baseSummaryCache.get(baseSummaryKey)
        : undefined;
    if (cachedBase && customRange && indexedCache) {
        indexedCache.baseSummaryCache.delete(baseSummaryKey!);
        indexedCache.baseSummaryCache.set(baseSummaryKey!, cachedBase);

        const customResult = period();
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
            const conds = ['ei.is_synthetic=0', 'ei.timestamp>=?', 'ei.timestamp<?'];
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
            // P1-12: Allow SQL pushdown for verified zero-price locks (provenance.verification IN ('user','confirmed')
            // or zero-token rows) and for contextTiers locks where top-level cacheWrite is valid non-negative and
            // no tier explicitly overrides cacheWrite with a negative value (omitted tier cacheWrite inherits top-level per resolveContextTierPricing).
            const needsPerRowPricing = db.prepare(
                `SELECT 1 AS hit FROM event_index ei
                 LEFT JOIN rate_locks l ON l.event_key=ei.event_key
                 WHERE ${whereSql} AND (
                   l.event_key IS NULL OR
                   l.usd < 0 OR
                   (l.usd = 0 AND ei.total_tokens > 0 AND COALESCE(json_extract(l.unit_price, '$.provenance.verification'), '') NOT IN ('user', 'confirmed')) OR
                   (ei.cache_write_tokens > 0 AND (
                     json_extract(l.unit_price, '$.cacheWrite') IS NULL OR
                     json_extract(l.unit_price, '$.cacheWrite') < 0 OR
                     (
                       json_extract(l.unit_price, '$.contextTiers') IS NOT NULL AND
                       EXISTS (
                         SELECT 1 FROM json_each(l.unit_price, '$.contextTiers') jt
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
                     FROM event_index ei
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
                         FROM event_index ei
                         WHERE ${whereSql}
                         GROUP BY q_bucket`
                    ).all(...params) as Array<Record<string, unknown>>;
                    const addAggTrend = (map: Map<string, any>, key: string, attribute: string, row: Record<string, unknown>) => {
                        let value = map.get(key);
                        if (!value) {
                            value = { [attribute]: key, input_tokens: 0, output_tokens: 0, cached_tokens: 0, cache_write_tokens: 0, total_tokens: 0, request_count: 0 };
                            map.set(key, value);
                        }
                        value.input_tokens += Number(row.in_tok ?? 0);
                        value.output_tokens += Number(row.out_tok ?? 0);
                        value.cached_tokens += Number(row.ca_tok ?? 0);
                        value.cache_write_tokens += Number(row.cw_tok ?? 0);
                        value.total_tokens += Number(row.tot_tok ?? 0);
                        value.request_count += Number(row.req_cnt ?? 0);
                    };
                    for (const qb of quarterBuckets) {
                        const tsSample = Number(qb.q_bucket ?? 0) * 900;
                        const { localDate, localHour, localHourStartSec, localOffsetSuffix } = resolveLocalDateParts(tsSample);
                        if (!localDate) continue;
                        addAggTrend(customDaily, localDate, 'date', qb);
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
                addToModelMap(customModelMap, event, cost, event.model);
                const effort = event.thinking_effort;
                addToModelMap(customEffortMap, event, cost, `${event.model}\0${effort ?? ''}`, effort);
                if (customDaily) {
                    addTrend(customDaily, rowItem.localDate, 'date', event);
                    if (customHourly) {
                        addHourlyBucket(customHourly, rowItem.localHourStartSec, rowItem.localHour, rowItem.localOffsetSuffix, event);
                    }
                }
            }
            }
            if (writeTxOpened) {
                if (Number.isFinite(changedRateMinSeq)) {
                    db.prepare('INSERT INTO rate_changes VALUES((SELECT COALESCE(MAX(version),0)+1 FROM rate_changes),?)').run(changedRateMinSeq);
                }
                db.exec('COMMIT');
                rateRevision = Number(db.prepare('SELECT COALESCE(MAX(version),0) AS version FROM rate_changes').get()?.version);
                indexedCache.rateRevision = rateRevision;
                indexedCache.unmatchedReceipts = undefined;
                indexedCache.baseSummaryCache.clear();
            }
        } catch (error) {
            if (writeTxOpened) {
                safeRollback(db);
                if (resolvedCacheKey) aggregateIndexCache.delete(resolvedCacheKey);
            }
            throw error;
        }

        const customSpeed = customSpeedTracker.summary();
        customResult.totals.avg_output_tps = customSpeed.avg_output_tps;
        customResult.totals.median_output_tps = customSpeed.median_output_tps;
        customResult.totals.speed_sample_count = customSpeed.speed_sample_count;
        customResult.totals.speed_output_tokens = customSpeed.speed_output_tokens;
        customResult.totals.speed_duration_seconds = customSpeed.speed_duration_seconds;
        customResult.avg_output_tps = customSpeed.avg_output_tps;
        customResult.median_output_tps = customSpeed.median_output_tps;
        customResult.speed_sample_count = customSpeed.speed_sample_count;
        customResult.speed_output_tokens = customSpeed.speed_output_tokens;
        customResult.speed_duration_seconds = customSpeed.speed_duration_seconds;
        customResult.by_model = finalizeModelMap(customModelMap);
        customResult.by_model_effort = finalizeModelMap(customEffortMap);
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
        fillCustomDailyGaps();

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
            custom_daily_trends: customDaily ? [...customDaily.values()].sort((a, b) => a.date.localeCompare(b.date)) : [],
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
            healed_unpriced_count: healedUnpricedCount,
        };
    }

    const todayStartSeconds = today.getTime() / 1000;
    const sevenStartSeconds = seven.getTime() / 1000;
    const thirtyStartSeconds = thirty.getTime() / 1000;
    const tomorrowStartSeconds = tomorrow.getTime() / 1000;

    try {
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
            const flags = customRange
                ? [inToday, inSeven, inThirty, true, inCustomRange]
                : [inToday, inSeven, inThirty, true];
            for (let index = 0; index < periodCount; index++)
                if (flags[index]) {
                    const result = periods[index]!;
                    result.totals.input_tokens += event.input_tokens;
                    result.totals.output_tokens += event.output_tokens;
                    result.totals.cached_tokens += event.cached_tokens;
                    result.totals.cache_write_tokens = (result.totals.cache_write_tokens ?? 0) + (event.cache_write_tokens ?? 0);
                    result.totals.total_tokens += event.total_tokens;
                    result.totals.request_count++;
                    result.estimated_usd += cost ?? 0;
                    periodSpeedTrackers[index]!.add(event);
                    const envBucket = periodEnvCounters[index]!;
                    if (evEnv.kind === 'ssh') {
                        envBucket.sshTokens += event.total_tokens;
                        envBucket.sshRequests += 1;
                        envBucket.sshUsd += cost ?? 0;
                    } else {
                        envBucket.localTokens += event.total_tokens;
                        envBucket.localRequests += 1;
                        envBucket.localUsd += cost ?? 0;
                    }
                    addToModelMap(models[index]!, event, cost, event.model);
                    const effort = event.thinking_effort;
                    addToModelMap(effortModels[index]!, event, cost, `${event.model}\0${effort ?? ''}`, effort);
                }
            if (ts <= 0) {
                unknownCount++;
                unknownTokens += event.total_tokens;
                continue;
            }
            if (inCustomRange && customDaily) {
                addTrend(customDaily, rowItem.localDate, 'date', event);
                if (customHourly) {
                    addHourlyBucket(customHourly, rowItem.localHourStartSec, rowItem.localHour, rowItem.localOffsetSuffix, event);
                }
            }
            // 次日零点之后的轻微未来时钟偏移事件仍保留在 all_time 中，但不写入 daily_trends，防止 7/30 天趋势切片右移一天
            if (ts < tomorrowStartSeconds) {
                if (ts < minPositiveTs) minPositiveTs = ts;
                addTrend(daily, rowItem.localDate, 'date', event);
                if (inToday)
                    addHourlyBucket(hourly, rowItem.localHourStartSec, rowItem.localHour, rowItem.localOffsetSuffix, event);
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
    }
    catch (error) {
        if (writeTxOpened) {
            safeRollback(db);
            if (resolvedCacheKey) aggregateIndexCache.delete(resolvedCacheKey);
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
        const periodSpeed = periodSpeedTrackers[index]!.summary();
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
        result.by_model = finalizeModelMap(models[index]!);
        result.by_model_effort = finalizeModelMap(effortModels[index]!);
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
    for (
        let date = new Date(earliestStartDate.getFullYear(), earliestStartDate.getMonth(), earliestStartDate.getDate(), 0, 0, 0, 0);
        date <= today;
        date = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1, 0, 0, 0, 0)
    ) {
        const key = formatLocalDate(date);
        if (!daily.has(key))
            daily.set(key, { date: key, input_tokens: 0, output_tokens: 0, cached_tokens: 0, cache_write_tokens: 0, total_tokens: 0, request_count: 0 });
    }
    fillCustomDailyGaps();
    const sortedDailyTrends = [...daily.values()].sort((a, b) => a.date.localeCompare(b.date));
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
    return { unattributed_requests: unattributedRequests, unattributed_tokens: unattributedTokens, historical_amount_receipts: { unmatchedCount: receipts.count, unmatchedUsd: receipts.usd }, today: periods[0]!, last_7_days: periods[1]!, last_30_days: periods[2]!, all_time: periods[3]!,
        ...(customRange ? {
            custom: periods[4]!,
            custom_range: customRange,
            custom_daily_trends: customDaily ? [...customDaily.values()].sort((a, b) => a.date.localeCompare(b.date)) : [],
            ...(customHourlyEnabled && customHourly ? { custom_hourly: finalizeHourlyTrendBuckets(customHourly.values()) } : {}),
        } : {}),
        daily_trends: sortedDailyTrends, today_hourly: sortedTodayHourly,
        available_accounts: availableAccountsList, selected_account_id: accountId,
        available_environments: availableEnvironments, selected_environment_id: selectedEnvId,
        environment_breakdown: periods[3]!.environment_breakdown,
        ...(options.remoteSyncRevision !== undefined ? { remote_sync_revision: options.remoteSyncRevision } : {}),
        unknown_time_records: unknownCount, unknown_time_tokens: unknownTokens,
        databases_scanned: 0, generations_scanned: 0, skipped_large_records: 0, generated_at: now, snapshot_id: hash,
        availability: unknownCount ? 'partial' : 'complete', ledger_snapshot: snapshot, healed_unpriced_count: healedUnpricedCount };
}
function parseModelQueryEffort(rawQuery: string): {
    qLower: string;
    qNorm: string;
    qCleanNorm: string;
    standaloneEffort?: ThinkingEffortLevel;
    explicitEffort?: ThinkingEffortLevel;
} {
    const qTrim = rawQuery.trim();
    const qLower = qTrim.toLowerCase();
    const qNorm = qLower ? normalizeModelId(rawQuery) : '';
    const qCleanNorm = qNorm.replace(THINKING_EFFORT_OR_LATEST_SUFFIX_RE, '');
    const standaloneEffort = qTrim ? normalizeThinkingEffort(qTrim) : undefined;
    const explicitEffort = !standaloneEffort && qTrim ? extractThinkingEffort(qTrim) : undefined;
    return { qLower, qNorm, qCleanNorm, standaloneEffort, explicitEffort };
}

export function createModelQueryMatcher(rawQuery: string): (candidate: string, candidateEffort?: string | null) => boolean {
    const { qLower, qNorm, qCleanNorm, standaloneEffort, explicitEffort } = parseModelQueryEffort(rawQuery);
    if (!qLower) return () => true;
    const matchCache = new Map<string, boolean>();
    return (candidate: string, candidateEffort?: string | null): boolean => {
        const cacheKey = `${candidate}\0${candidateEffort ?? ''}`;
        const hit = matchCache.get(cacheKey);
        if (hit !== undefined) return hit;
        const candLower = candidate.toLowerCase();
        const resolvedLower = resolveDatabaseModelFullName(candidate, null).toLowerCase();
        const candNorm = normalizeModelId(candidate);
        const resolvedNorm = normalizeModelId(resolvedLower);
        const candEffort = normalizeThinkingEffort(candidateEffort) ?? extractThinkingEffort(candidate);

        let matched = false;
        if (standaloneEffort) {
            matched = candEffort === standaloneEffort || candLower.includes(qLower) || resolvedLower.includes(qLower);
        } else if (explicitEffort) {
            if (candEffort === explicitEffort) {
                const candBaseNorm = candNorm.replace(THINKING_EFFORT_OR_LATEST_SUFFIX_RE, '');
                const resolvedBaseNorm = resolvedNorm.replace(THINKING_EFFORT_OR_LATEST_SUFFIX_RE, '');
                const baseTarget = qCleanNorm || qNorm;
                matched =
                    !baseTarget ||
                    candBaseNorm.includes(baseTarget) ||
                    resolvedBaseNorm.includes(baseTarget) ||
                    candNorm.includes(qNorm) ||
                    resolvedNorm.includes(qNorm);
            }
        } else {
            matched =
                candLower.includes(qLower) ||
                resolvedLower.includes(qLower) ||
                Boolean(qNorm && (candNorm.includes(qNorm) || resolvedNorm.includes(qNorm))) ||
                Boolean(qCleanNorm && (candNorm.includes(qCleanNorm) || resolvedNorm.includes(qCleanNorm)));
        }
        if (matchCache.size < 2048) {
            matchCache.set(cacheKey, matched);
        }
        return matched;
    };
}

const PROCESS_CURSOR_HMAC_FALLBACK = randomBytes(32).toString('hex');

type EncodedEventPageCursor = {
    k: 'idx' | 'rev';
    ts: number;
    seq: number;
    key: string;
    total: number;
    f: string;
    sig: string;
};

function resolveCursorHmacKey(db: DatabaseSync): string {
    try {
        const row = db.prepare("SELECT value FROM ledger_meta WHERE key='ledger_instance_id'").get() as { value?: unknown } | undefined;
        if (typeof row?.value === 'string' && row.value.length > 0) {
            return `gb-cursor-v2:${row.value}`;
        }
    } catch {
        // fallback when ledger_meta is absent (e.g., unit-test fixture without worker init)
    }
    return `gb-cursor-v2:${PROCESS_CURSOR_HMAC_FALLBACK}`;
}

function signEventPageCursor(hmacKey: string, payload: Omit<EncodedEventPageCursor, 'sig'>): string {
    return createHmac('sha256', hmacKey)
        .update(JSON.stringify([payload.k, payload.ts, payload.seq, payload.key, payload.total, payload.f]))
        .digest('base64url')
        .slice(0, 24);
}

function encodeEventPageCursor(hmacKey: string, payload: Omit<EncodedEventPageCursor, 'sig'>): string {
    const cursor: EncodedEventPageCursor = {
        ...payload,
        sig: signEventPageCursor(hmacKey, payload),
    };
    return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeEventPageCursor(raw: string): EncodedEventPageCursor {
    try {
        const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Record<string, unknown>;
        if (
            (parsed?.k === 'idx' || parsed?.k === 'rev') &&
            typeof parsed.ts === 'number' && Number.isFinite(parsed.ts) &&
            typeof parsed.seq === 'number' && Number.isSafeInteger(parsed.seq) && parsed.seq >= 0 &&
            typeof parsed.key === 'string' &&
            typeof parsed.total === 'number' && Number.isSafeInteger(parsed.total) && parsed.total >= 0 &&
            typeof parsed.f === 'string' && parsed.f.length > 0 &&
            typeof parsed.sig === 'string' && parsed.sig.length > 0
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

export function ledgerEventPage(db: DatabaseSync, options: {
    snapshot: LedgerSnapshot;
    period: string;
    query: string;
    offset: number;
    limit: number;
    cursor?: string;
    targetEmail?: string;
    accountId?: string;
    environmentId?: string;
    customRange?: CustomDateRange;
    liveFiles?: string[];
}) {
    const { snapshot } = options;
    if (!snapshot.snapshotId || !db.prepare('SELECT 1 AS pinned FROM snapshot_pins WHERE snapshot_id=? AND expires>=?').get(snapshot.snapshotId, Date.now()))
        throw Error(bt('usage.err.snapshot_expired'));
    db.prepare('UPDATE snapshot_pins SET expires=? WHERE snapshot_id=?').run(Date.now() + 600000, snapshot.snapshotId);
    if (db.prepare('SELECT 1 AS changed FROM rate_changes WHERE version>? AND min_event_seq<=? LIMIT 1').get(snapshot.rateRevision, snapshot.revision))
        throw Error(bt('usage.err.rates_changed_reexport'));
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
    const requestedEnvId = options.environmentId && options.environmentId.trim() ? options.environmentId.trim() : undefined;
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
    const start = options.period === '7d'
        ? sevenDaysDate
        : options.period === '30d'
            ? thirtyDaysDate
            : todayDate;
    const decodedCursor = typeof options.cursor === 'string' && options.cursor.trim().length > 0
        ? decodeEventPageCursor(options.cursor.trim())
        : null;
    const currentRevision = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
    const canUseColumnarIndex = snapshot.revision === currentRevision && isEventIndexCurrent(db, currentRevision);
    const useColumnarIndex = decodedCursor
        ? (decodedCursor.k === 'idx' && canUseColumnarIndex)
        : canUseColumnarIndex;

    const rawQuery = options.query ?? '';
    const { qLower, qCleanNorm, standaloneEffort, explicitEffort } = parseModelQueryEffort(rawQuery);
    const modelMatchesQuery = createModelQueryMatcher(rawQuery);
    const aliasMatchSet = new Set<string>();
    const exactModelEffortPairs: Array<{ modelLower: string; effortLower: string }> = [];
    const exactPairSeen = new Set<string>();
    const requiresExactEffortPairs = Boolean(explicitEffort || standaloneEffort);
    if (qLower) {
        if (!requiresExactEffortPairs) {
            for (const candidate of [...getEffectiveModelAliasKeys(), ...Object.keys(DEFAULT_API_PRICES)]) {
                if (modelMatchesQuery(candidate)) {
                    aliasMatchSet.add(candidate.toLowerCase());
                    aliasMatchSet.add(resolveDatabaseModelFullName(candidate, null).toLowerCase());
                    const norm = normalizeModelId(candidate);
                    if (norm) aliasMatchSet.add(norm);
                }
            }
            if (modelMatchesQuery('未知模型') || modelMatchesQuery('Unknown Model')) {
                aliasMatchSet.add('未知模型');
                aliasMatchSet.add('unknown model');
            }
        }
        const distinctModelRows = useColumnarIndex
            ? db.prepare('SELECT DISTINCT model AS m, thinking_effort AS eff FROM event_index').all()
            : db.prepare("SELECT DISTINCT json_extract(payload,'$.model') AS m, COALESCE(json_extract(payload,'$.thinking_effort'), '') AS eff FROM event_revisions WHERE seq<=?").all(snapshot.revision);
        for (const row of distinctModelRows) {
            if (typeof row.m !== 'string' || !row.m) continue;
            const rawEff = typeof row.eff === 'string' ? row.eff : '';
            if (!modelMatchesQuery(row.m, rawEff || undefined)) continue;
            if (requiresExactEffortPairs) {
                const pairKey = `${row.m.toLowerCase()}\0${rawEff.toLowerCase()}`;
                if (!exactPairSeen.has(pairKey) && exactModelEffortPairs.length < 500) {
                    exactPairSeen.add(pairKey);
                    exactModelEffortPairs.push({ modelLower: row.m.toLowerCase(), effortLower: rawEff.toLowerCase() });
                }
            } else if (aliasMatchSet.size < 500) {
                aliasMatchSet.add(row.m.toLowerCase());
            }
        }
    }
    const aliasMatches = [...aliasMatchSet];
    const likePatterns = ['%' + rawQuery.replace(/[\\%_]/g, '\\$&') + '%'];
    if (!requiresExactEffortPairs && qCleanNorm && qCleanNorm !== qLower) {
        likePatterns.push('%' + qCleanNorm.replace(/[\\%_]/g, '\\$&') + '%');
    }
    const effectiveLiveFiles = [...new Set(
        (options.liveFiles ?? snapshot.liveFiles ?? []).filter(
            (f): f is string => typeof f === 'string' && f.trim().length > 0
        )
    )].sort();
    const effectiveIsEmailForm = effectiveAccountId !== 'all' && effectiveAccountId !== 'unattributed' && effectiveAccountId.includes('@');
    const rawEffectiveEmail =
        effectiveAccountId !== 'all' && effectiveAccountId !== 'unattributed'
            ? (options.targetEmail?.trim().toLowerCase() || (effectiveIsEmailForm ? effectiveAccountId.toLowerCase() : ''))
            : '';
    // P0-B: When querying the snapshot's own account, trust the identity resolution pinned at snapshot creation;
    // otherwise resolve conflicts strictly against snapshot.revision so newer appends never drift totals or break cursors.
    const canUsePinnedSnapshotEmail = Boolean(
        effectiveAccountId !== 'all' &&
        effectiveAccountId !== 'unattributed' &&
        !effectiveIsEmailForm &&
        effectiveAccountId === snapshotAccId &&
        typeof snapshot.resolvedAccountEmail === 'string' &&
        (!options.targetEmail?.trim() || snapshot.resolvedAccountEmail === '' || snapshot.resolvedAccountEmail === rawEffectiveEmail)
    );
    const effectiveTargetEmail = (() => {
        if (effectiveAccountId === 'all' || effectiveAccountId === 'unattributed') return '';
        if (canUsePinnedSnapshotEmail) return snapshot.resolvedAccountEmail!;
        if (!effectiveIsEmailForm && rawEffectiveEmail) {
            const conflicting = isEmailSharedAcrossMultipleIds(db, rawEffectiveEmail, {
                requestedAccountId: effectiveAccountId,
                useIndex: useColumnarIndex,
                maxRevision: useColumnarIndex ? undefined : snapshot.revision,
                knownAccounts: snapshot.pinnedKnownAccounts,
                pinnedQuotaIdentityPairs: snapshot.pinnedQuotaIdentityPairs,
            });
            if (conflicting) return '';
        }
        return rawEffectiveEmail;
    })();
    const filterDigest = createHash('sha256')
        .update(JSON.stringify([
            snapshot.snapshotId ?? '',
            snapshot.revision,
            snapshot.rateRevision,
            options.period,
            options.period === 'custom'
                ? [effectiveCustomRange?.startSec ?? 0, effectiveCustomRange?.endExclusiveSec ?? 0]
                : (options.period === 'all' ? null : [start.getTime(), end.getTime()]),
            rawQuery,
            effectiveAccountId,
            effectiveTargetEmail,
            effectiveEnvId,
            effectiveLiveFiles,
        ]))
        .digest('hex')
        .slice(0, 24);
    const cursorHmacKey = resolveCursorHmacKey(db);
    if (decodedCursor) {
        if (decodedCursor.f !== filterDigest) {
            throw Error(bt('usage.err.snapshot_expired'));
        }
        const expectedSig = signEventPageCursor(cursorHmacKey, {
            k: decodedCursor.k,
            ts: decodedCursor.ts,
            seq: decodedCursor.seq,
            key: decodedCursor.key,
            total: decodedCursor.total,
            f: decodedCursor.f,
        });
        const actualBuf = Buffer.from(decodedCursor.sig, 'utf8');
        const expectedBuf = Buffer.from(expectedSig, 'utf8');
        if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
            throw Error(bt('usage.err.snapshot_expired'));
        }
    }
    const reusableCursorTotal = decodedCursor ? decodedCursor.total : null;

    let total: number;
    let rawPageRows: Array<Record<string, unknown>>;
    let nextCursor: string | null = null;
    let hasMore = false;

    if (useColumnarIndex) {
        const modelClauseParams: Array<string | number> = [];
        let modelClause = '1=1';
        if (qLower) {
            if (requiresExactEffortPairs) {
                if (exactModelEffortPairs.length === 0) {
                    modelClause = '1=0';
                } else {
                    modelClause = `(${exactModelEffortPairs.map(() => '(lower(ei.model)=? AND lower(ei.thinking_effort)=?)').join(' OR ')})`;
                    for (const pair of exactModelEffortPairs) {
                        modelClauseParams.push(pair.modelLower, pair.effortLower);
                    }
                }
            } else {
                const likeClauses = likePatterns.map(() => "ei.model LIKE ? ESCAPE '\\'").join(' OR ');
                const parts = [likeClauses];
                modelClauseParams.push(...likePatterns);
                if (aliasMatches.length > 0) {
                    parts.push(`lower(ei.model) IN (${aliasMatches.map(() => '?').join(',')})`);
                    modelClauseParams.push(...aliasMatches);
                }
                modelClause = `(${parts.join(' OR ')})`;
            }
        }
        const conditions = ['ei.is_synthetic=0', modelClause];
        const params: Array<string | number> = [...modelClauseParams];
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
            } else if (effectiveTargetEmail && hasLegacyEmailOnlyIndexRows(db, effectiveTargetEmail)) {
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
        const where = conditions.join(' AND ');
        total = reusableCursorTotal !== null
            ? reusableCursorTotal
            : Number(db.prepare(`SELECT COUNT(*) AS count FROM event_index ei WHERE ${where}`).get(...params)?.count ?? 0);
        if (decodedCursor) {
            const pageWhere = `${where} AND (ei.timestamp < ? OR (ei.timestamp = ? AND (ei.last_seq < ? OR (ei.last_seq = ? AND ei.event_key < ?))))`;
            const fetched = db.prepare(
                `SELECT e.payload, l.unit_price, l.usd, ei.timestamp AS _cur_ts, ei.last_seq AS _cur_seq, ei.event_key AS _cur_key
                 FROM event_index ei
                 JOIN events e ON e.event_key=ei.event_key
                 LEFT JOIN rate_locks l ON l.event_key=ei.event_key
                 WHERE ${pageWhere}
                 ORDER BY ei.timestamp DESC, ei.last_seq DESC, ei.event_key DESC
                 LIMIT ?`
            ).all(...params, decodedCursor.ts, decodedCursor.ts, decodedCursor.seq, decodedCursor.seq, decodedCursor.key, options.limit + 1) as Array<Record<string, unknown>>;
            hasMore = fetched.length > options.limit;
            rawPageRows = hasMore ? fetched.slice(0, options.limit) : fetched;
        } else {
            const fetched = db.prepare(
                `SELECT e.payload, l.unit_price, l.usd, ei.timestamp AS _cur_ts, ei.last_seq AS _cur_seq, ei.event_key AS _cur_key
                 FROM event_index ei
                 JOIN events e ON e.event_key=ei.event_key
                 LEFT JOIN rate_locks l ON l.event_key=ei.event_key
                 WHERE ${where}
                 ORDER BY ei.timestamp DESC, ei.last_seq DESC, ei.event_key DESC
                 LIMIT ? OFFSET ?`
            ).all(...params, options.limit + 1, options.offset) as Array<Record<string, unknown>>;
            hasMore = fetched.length > options.limit;
            rawPageRows = hasMore ? fetched.slice(0, options.limit) : fetched;
        }
        if (hasMore && rawPageRows.length > 0) {
            const last = rawPageRows[rawPageRows.length - 1]!;
            nextCursor = encodeEventPageCursor(cursorHmacKey, {
                k: 'idx',
                ts: Number(last._cur_ts ?? 0),
                seq: Number(last._cur_seq ?? 0),
                key: String(last._cur_key ?? ''),
                total,
                f: filterDigest,
            });
        }
    } else {
        const likeClauses = likePatterns.map(() => "json_extract(r.payload,'$.model') LIKE ? ESCAPE '\\'").join(' OR ');
        let modelClause: string;
        const modelClauseParams: Array<string | number> = [];
        if (requiresExactEffortPairs) {
            if (exactModelEffortPairs.length === 0) {
                modelClause = '1=0';
            } else {
                modelClause = `(${exactModelEffortPairs.map(() => "(lower(json_extract(r.payload,'$.model'))=? AND lower(COALESCE(json_extract(r.payload,'$.thinking_effort'),''))=?)").join(' OR ')})`;
                for (const pair of exactModelEffortPairs) {
                    modelClauseParams.push(pair.modelLower, pair.effortLower);
                }
            }
        } else {
            const parts = [likeClauses];
            modelClauseParams.push(...likePatterns);
            if (aliasMatches.length > 0) {
                parts.push(`lower(json_extract(r.payload,'$.model')) IN (${aliasMatches.map(() => '?').join(',')})`);
                modelClauseParams.push(...aliasMatches);
            }
            modelClause = `(${parts.join(' OR ')})`;
        }
        const hasAliasSequences = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='event_alias_sequences'").get());
        const conditions = [
            'r.seq<=?',
            'NOT EXISTS(SELECT 1 FROM event_revisions n WHERE n.event_key=r.event_key AND n.seq>r.seq AND n.seq<=?)',
            hasAliasSequences
                ? 'NOT EXISTS(SELECT 1 FROM event_aliases a LEFT JOIN event_alias_sequences seq ON seq.legacy_key=a.legacy_key WHERE a.legacy_key=r.event_key AND COALESCE(seq.created_seq,0)<=?)'
                : 'NOT EXISTS(SELECT 1 FROM event_aliases a WHERE a.legacy_key=r.event_key)',
            "COALESCE(json_extract(r.payload,'$.db_file'),'') NOT IN ('recovered_session.db','recovered_enterprise_session.db')",
            modelClause,
        ];
        const params: Array<string | number> = [
            snapshot.revision,
            snapshot.revision,
            ...(hasAliasSequences ? [snapshot.revision] : []),
            ...modelClauseParams,
        ];
        if (effectiveLiveFiles.length > 0) {
            conditions.push(
                `(NULLIF(COALESCE(json_extract(r.payload,'$.source_id'),''),'') IS NOT NULL OR COALESCE(json_extract(r.payload,'$.db_file'),'') NOT IN (${effectiveLiveFiles.map(() => '?').join(',')}))`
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
        db.function('gb_norm_trim', { deterministic: true }, (v: unknown) =>
            typeof v === 'string' ? v.trim() : ''
        );
        db.function('gb_norm_lower_trim', { deterministic: true }, (v: unknown) =>
            typeof v === 'string' ? v.trim().toLowerCase() : ''
        );
        if (effectiveAccountId === 'unattributed') {
            conditions.push("gb_norm_trim(json_extract(r.payload,'$.account_id'))=''");
            conditions.push("gb_norm_trim(json_extract(r.payload,'$.account_email'))=''");
        } else if (effectiveAccountId !== 'all') {
            if (effectiveIsEmailForm) {
                conditions.push("(gb_norm_trim(json_extract(r.payload,'$.account_id'))=? OR gb_norm_lower_trim(json_extract(r.payload,'$.account_email'))=?)");
                params.push(effectiveAccountId, effectiveTargetEmail || effectiveAccountId.toLowerCase());
            } else if (effectiveTargetEmail) {
                conditions.push("(gb_norm_trim(json_extract(r.payload,'$.account_id'))=? OR (gb_norm_trim(json_extract(r.payload,'$.account_id'))='' AND gb_norm_lower_trim(json_extract(r.payload,'$.account_email'))=?))");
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
                "COALESCE(NULLIF(TRIM(json_extract(r.payload,'$.environment_id')),''), CASE WHEN NULLIF(TRIM(json_extract(r.payload,'$.environment_label')),'') IS NOT NULL THEN 'ssh:' || TRIM(json_extract(r.payload,'$.environment_label')) ELSE 'ssh' END)=?"
            );
            params.push(effectiveEnvId);
        }
        const where = conditions.join(' AND ');
        total = reusableCursorTotal !== null
            ? reusableCursorTotal
            : Number(db.prepare(`SELECT COUNT(*) AS count FROM event_revisions r WHERE ${where}`).get(...params)?.count ?? 0);
        if (decodedCursor) {
            const pageWhere = `${where} AND (r.timestamp < ? OR (r.timestamp = ? AND (r.seq < ? OR (r.seq = ? AND r.event_key < ?))))`;
            const fetched = db.prepare(
                `SELECT r.payload,l.unit_price,l.usd,r.timestamp AS _cur_ts,r.seq AS _cur_seq,r.event_key AS _cur_key
                 FROM event_revisions r
                 LEFT JOIN rate_locks l ON l.event_key=r.event_key
                 WHERE ${pageWhere}
                 ORDER BY r.timestamp DESC,r.seq DESC,r.event_key DESC
                 LIMIT ?`
            ).all(...params, decodedCursor.ts, decodedCursor.ts, decodedCursor.seq, decodedCursor.seq, decodedCursor.key, options.limit + 1) as Array<Record<string, unknown>>;
            hasMore = fetched.length > options.limit;
            rawPageRows = hasMore ? fetched.slice(0, options.limit) : fetched;
        } else {
            const fetched = db.prepare(
                `SELECT r.payload,l.unit_price,l.usd,r.timestamp AS _cur_ts,r.seq AS _cur_seq,r.event_key AS _cur_key
                 FROM event_revisions r
                 LEFT JOIN rate_locks l ON l.event_key=r.event_key
                 WHERE ${where}
                 ORDER BY r.timestamp DESC,r.seq DESC,r.event_key DESC
                 LIMIT ? OFFSET ?`
            ).all(...params, options.limit + 1, options.offset) as Array<Record<string, unknown>>;
            hasMore = fetched.length > options.limit;
            rawPageRows = hasMore ? fetched.slice(0, options.limit) : fetched;
        }
        if (hasMore && rawPageRows.length > 0) {
            const last = rawPageRows[rawPageRows.length - 1]!;
            nextCursor = encodeEventPageCursor(cursorHmacKey, {
                k: 'rev',
                ts: Number(last._cur_ts ?? 0),
                seq: Number(last._cur_seq ?? 0),
                key: String(last._cur_key ?? ''),
                total,
                f: filterDigest,
            });
        }
    }
    const selectLegacyLock = db.prepare('SELECT unit_price, usd FROM rate_locks WHERE event_key=?');
    const priceJsonCache = new Map<string, ApiPricing | null>();
    const parseUnitPriceCached = (raw: string): ApiPricing | null => {
        if (priceJsonCache.has(raw)) return priceJsonCache.get(raw) ?? null;
        const parsed = parseValidRateLockPriceJson(raw);
        if (priceJsonCache.size < 256) priceJsonCache.set(raw, parsed);
        return parsed;
    };
    const legacyLockVerifier = createLegacyRateLockVerifier(db);
    const modelNameCache = new Map<string, string>();
    const rows = rawPageRows.map(row => {
        const event = JSON.parse(String(row.payload)) as LedgerEvent;
        const rawModel = event.model;
        const thinkingEffort =
            normalizeThinkingEffort(event.thinking_effort) ??
            (rawModel ? extractThinkingEffort(rawModel) : undefined);
        let resolvedModel = modelNameCache.get(rawModel);
        if (resolvedModel === undefined) {
            resolvedModel = resolveDatabaseModelFullName(rawModel, null);
            modelNameCache.set(rawModel, resolvedModel);
        }
        event.model = resolvedModel;
        let price = row.unit_price ? parseUnitPriceCached(String(row.unit_price)) : null;
        let existingUsd = row.usd !== null && row.usd !== undefined && Number.isFinite(Number(row.usd)) ? Number(row.usd) : null;
        if (!price && event.legacy_event_key && legacyLockVerifier.canInheritLegacyLock(event.event_key ?? '', event.legacy_event_key, event)) {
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
            })()
        );
        const cost = event.timestamp_seconds > 0
            ? (!event.source_id && existingUsd !== null && price && !isUnpricedZeroSentinel(price) && !lockedMissingCw
                ? existingUsd
                : calculateLockedEventUsd(event, price))
            : null;
        const env = normalizeEventEnvironment(event);
        const outputTpsRaw = computeEventOutputTps(event);
        const outputTps = outputTpsRaw !== null ? roundOutputTps(outputTpsRaw) : null;
        const {
            event_key: _key,
            source_id: _source,
            legacy_event_key: _legacy,
            db_file: _dbFile,
            trajectory_id: _traj,
            execution: _exec,
            thinking_effort: _rawEffort,
            ...publicEvent
        } = event;
        return {
            ...publicEvent,
            ...(thinkingEffort ? { thinking_effort: thinkingEffort } : {}),
            ...(outputTps !== null ? { output_tps: outputTps } : {}),
            environment_kind: env.kind,
            environment_id: env.id,
            environment_label: env.label,
            account_email: event.account_email ?? null,
            account_confidence: event.account_confidence ?? 'unknown',
            estimated_usd: cost,
            priced: cost !== null,
        };
    });
    return {
        rows,
        total,
        offset: options.offset,
        limit: options.limit,
        next_cursor: nextCursor,
        has_more: hasMore,
    };
}
