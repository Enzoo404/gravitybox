import type { DatabaseSync } from 'node:sqlite';
import {
    type AvailableEnvironmentUsageOption,
    type CustomDateRange,
    type EnvironmentShareBreakdown,
    type HourlyTokenUsage,
    type KnownEnvironmentContext,
    type LedgerEvent,
    type TokenUsagePeriod,
    normalizeEventEnvironment,
    resolveDatabaseModelFullName,
} from '../usage-types.js';
import { getModelMappingEpoch } from '../model-catalog.js';
import {
    extractThinkingEffort,
    normalizeThinkingEffort,
    type ThinkingEffortLevel,
} from '../model-identity.js';
import type { WeightedSpeedTracker } from '../usage-speed.js';
import {
    calculateEstimatedUsd,
    resolveContextTierPricing,
    type ApiPricing,
    type ApiPricingEntry,
} from '../pricing.js';
import { bt, getActiveLocale } from '../i18n.js';
import { cleanHostLabel } from '../ssh-context.js';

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

export function createCachedUnitPriceParser(maxSize: number): (raw: string) => ApiPricing | null;
export function createCachedUnitPriceParser(
    maxSize: number,
    options: { includeUnpricedZero: true },
): (raw: unknown) => { price: ApiPricing | null; isUnpricedZero: boolean };
export function createCachedUnitPriceParser(
    maxSize: number,
    options?: { includeUnpricedZero?: boolean },
): ((raw: string) => ApiPricing | null) | ((raw: unknown) => { price: ApiPricing | null; isUnpricedZero: boolean }) {
    if (options?.includeUnpricedZero) {
        const cache = new Map<string, { price: ApiPricing | null; isUnpricedZero: boolean }>();
        return (raw: unknown): { price: ApiPricing | null; isUnpricedZero: boolean } => {
            if (typeof raw !== 'string' || !raw) return { price: null, isUnpricedZero: false };
            const cached = cache.get(raw);
            if (cached !== undefined) return cached;
            const parsed = parseValidRateLockPriceJson(raw);
            const entry = { price: parsed, isUnpricedZero: parsed !== null && isUnpricedZeroSentinel(parsed) };
            if (cache.size < maxSize) cache.set(raw, entry);
            return entry;
        };
    }
    const cache = new Map<string, ApiPricing | null>();
    return (raw: string): ApiPricing | null => {
        if (cache.has(raw)) return cache.get(raw) ?? null;
        const parsed = parseValidRateLockPriceJson(raw);
        if (cache.size < maxSize) cache.set(raw, parsed);
        return parsed;
    };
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

export function createEmptyPeriod(): TokenUsagePeriod {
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

let hydratedModelCacheEpoch = -1;
let hydratedModelCacheLocale = '';
const hydratedModelCache = new Map<string, { resolved: string; inferredEffort?: ThinkingEffortLevel }>();

export function resolveHydratedModelInfo(rawModel: string): { resolved: string; inferredEffort?: ThinkingEffortLevel } {
    const epoch = getModelMappingEpoch();
    const locale = getActiveLocale();
    if (epoch !== hydratedModelCacheEpoch || locale !== hydratedModelCacheLocale) {
        hydratedModelCache.clear();
        hydratedModelCacheEpoch = epoch;
        hydratedModelCacheLocale = locale;
    }
    const hit = hydratedModelCache.get(rawModel);
    if (hit) return hit;
    const entry = {
        resolved: resolveDatabaseModelFullName(rawModel, null),
        inferredEffort: rawModel ? extractThinkingEffort(rawModel) : undefined,
    };
    if (hydratedModelCache.size < 1024) {
        hydratedModelCache.set(rawModel, entry);
    }
    return entry;
}

export function hydrateIndexedLedgerEvent(event: LedgerEvent): void {
    const rawModel = event.model;
    const info = resolveHydratedModelInfo(rawModel);
    const effort = normalizeThinkingEffort(event.thinking_effort) ?? info.inferredEffort;
    if (effort) {
        event.thinking_effort = effort;
    } else if ('thinking_effort' in event && event.thinking_effort !== undefined) {
        delete event.thinking_effort;
    }
    event.model = info.resolved;
}

export interface IndexedLedgerRow {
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

export type AggHourlyBucketEntry = {
    hourStartSec: number;
    baseHourStr: string;
    offsetSuffix: string;
    bucket: HourlyTokenUsage;
};

export interface AggModelBucket {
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

export interface PeriodEnvCounter {
    localTokens: number;
    sshTokens: number;
    localRequests: number;
    sshRequests: number;
    localUsd: number;
    sshUsd: number;
}
