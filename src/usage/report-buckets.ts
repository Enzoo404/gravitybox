import { buildPeriodEnvironmentBreakdown } from '../usage-aggregate.js';
import { matchPricingKeys, priceStatus, type ApiPricing, type ApiPricingEntry } from '../pricing.js';
import type { ThinkingEffortLevel } from '../model-identity.js';
import {
  WeightedSpeedTracker,
  resolveLocalHourBucket,
} from '../usage-speed.js';
import type {
  AvailableAccountUsageOption,
  CustomDateRange,
  DailyTokenUsage,
  GenerationEvent,
  HourlyTokenUsage,
  KnownEnvironmentContext,
  ModelTokenUsage,
  TokenUsagePeriod,
  TokenUsageSummary,
} from '../usage-types.js';

export interface BuildUsageReportInput {
  allEvents: GenerationEvent[];
  effectiveEvents: GenerationEvent[];
  knownReceiptKeys: Set<string>;
  unattributedRequests: number;
  unattributedTokens: number;
  accountMap: Map<string, AvailableAccountUsageOption>;
  accountId: string | undefined;
  accKey: string;
  now: number;
  rawPricing: Record<string, ApiPricingEntry>;
  pricing: Record<string, ApiPricing>;
  calKey: string;
  rateLocks: Record<string, { usd: number; price: ApiPricing }>;
  resolvePricing: (table: Record<string, ApiPricingEntry>, modelName: string, ts: number) => ApiPricing | null;
  lockedCost: (ev: GenerationEvent, price: ApiPricing | null | (() => ApiPricing | null)) => number | null;
  dbPathsCount: number;
  archivedDbCount: number;
  lastDiscoveredDatabaseCount: number;
  cachedDatabasesCount: number;
  liveEventsCount: number;
  generationsScanned: number;
  skippedLargeRecords: number;
  failedDatabasesCount: number;
  diagnostics: NonNullable<TokenUsageSummary['database_diagnostics']>;
  ledgerCorrupt: boolean;
  archivedUnavailable: boolean;
  storageWarnings: Set<string>;
  pricingWarnings: string[];
  environmentId?: string;
  environments?: KnownEnvironmentContext[];
  remoteSyncRevision?: number;
  receiptSyncTimes?: ReadonlyMap<string, number>;
  customRange?: CustomDateRange;
  /** Optional precomputed digest over allEvents + rateLocks to avoid O(N) SHA-256 recomputation on date/scope switches. */
  precomputedEventsDigest?: string;
  /** Optional predicate evaluated after lockedCost side effects to confirm precomputedEventsDigest is still fresh. */
  canReusePrecomputedDigest?: () => boolean;
  /** Optional callback receiving the events digest computed during report building so callers can reuse it for caching. */
  onEventsDigest?: (digest: string) => void;
}

export interface ModelStatsBucket {
  model: string;
  thinkingEffort?: ThinkingEffortLevel;
  in: number;
  out: number;
  cached: number;
  write: number;
  total: number;
  count: number;
  cost: number;
  unpricedTokens: number;
  speedTracker: WeightedSpeedTracker;
}

export interface PeriodBucket {
  modelMap: Map<string, ModelStatsBucket>;
  effortModelMap: Map<string, ModelStatsBucket>;
  speedTracker: WeightedSpeedTracker;
  totalIn: number;
  totalOut: number;
  totalCached: number;
  totalWrite: number;
  totalAll: number;
  totalCount: number;
  periodUsd: number;
  localTokens: number;
  sshTokens: number;
  localRequests: number;
  sshRequests: number;
  localUsd: number;
  sshUsd: number;
}

export interface HourlyBucketEntry {
  hourStartSec: number;
  baseHourStr: string;
  offsetSuffix: string;
  bucket: HourlyTokenUsage;
}

export interface LocalDateParts {
  dateStr: string;
  hourStr: string;
  hourStartSec: number;
  offsetSuffix: string;
}

export function classifyUsageWarningCode(message: string): string {
  const text = String(message || '').trim();
  if (!text) return 'warning';
  if (/^(?:旧JSON|Legacy JSON)/i.test(text)) return 'legacy_json_migrated';
  if (/^(?:旧账本|Legacy ledger)/i.test(text)) return 'legacy_ledger_migrated';
  if (/^(?:历史金额凭据|Historical cost receipts)/i.test(text)) return 'historical_receipts_locked';
  if (/^(?:历史费率账本不可读|Historical rate ledger is unreadable)/i.test(text)) return 'rate_ledger_unreadable';
  if (/^(?:归档用量账本|Archive usage ledger)/i.test(text)) return 'archive_unreadable';
  if (/^(?:持久化用量总账|Persistent usage ledger)/i.test(text)) return 'ledger_unreadable';
  if (/^(?:用量总账未能保存|Failed to save usage ledger)/i.test(text)) return 'ledger_save_failed';
  return 'warning';
}

export function buildPricingWarningCodes(warnings: readonly string[]): string[] {
  return warnings.map(classifyUsageWarningCode);
}

export function makePeriodBucket(): PeriodBucket {
  return {
    modelMap: new Map(),
    effortModelMap: new Map(),
    speedTracker: new WeightedSpeedTracker(),
    totalIn: 0,
    totalOut: 0,
    totalCached: 0,
    totalWrite: 0,
    totalAll: 0,
    totalCount: 0,
    periodUsd: 0,
    localTokens: 0,
    sshTokens: 0,
    localRequests: 0,
    sshRequests: 0,
    localUsd: 0,
    sshUsd: 0,
  };
}

export function addEventToModelStats(
  map: Map<string, ModelStatsBucket>,
  bucketKey: string,
  modelName: string,
  ev: GenerationEvent,
  evCost: number | null,
  thinkingEffort?: ThinkingEffortLevel
): void {
  let entry = map.get(bucketKey);
  if (!entry) {
    entry = {
      model: modelName,
      ...(thinkingEffort ? { thinkingEffort } : {}),
      in: 0,
      out: 0,
      cached: 0,
      write: 0,
      total: 0,
      count: 0,
      cost: 0,
      unpricedTokens: 0,
      speedTracker: new WeightedSpeedTracker(),
    };
    map.set(bucketKey, entry);
  }
  entry.in += ev.input_tokens;
  entry.out += ev.output_tokens;
  entry.cached += ev.cached_tokens;
  entry.write += ev.cache_write_tokens ?? 0;
  entry.total += ev.total_tokens;
  entry.count++;
  if (evCost !== null) {
    entry.cost += evCost;
  } else {
    entry.unpricedTokens += ev.total_tokens;
  }
  entry.speedTracker.add(ev);
}

export function recordToBucket(
  bucket: PeriodBucket,
  ev: GenerationEvent,
  evCost: number | null,
  modelName: string,
  effort: ThinkingEffortLevel | undefined,
  envKind: 'local' | 'ssh'
): void {
  bucket.totalIn += ev.input_tokens;
  bucket.totalOut += ev.output_tokens;
  bucket.totalCached += ev.cached_tokens;
  bucket.totalWrite += ev.cache_write_tokens ?? 0;
  bucket.totalAll += ev.total_tokens;
  bucket.totalCount++;
  bucket.speedTracker.add(ev);
  if (envKind === 'ssh') {
    bucket.sshTokens += ev.total_tokens;
    bucket.sshRequests++;
    if (evCost !== null) bucket.sshUsd += evCost;
  } else {
    bucket.localTokens += ev.total_tokens;
    bucket.localRequests++;
    if (evCost !== null) bucket.localUsd += evCost;
  }
  if (evCost !== null) {
    bucket.periodUsd += evCost;
  }
  addEventToModelStats(bucket.modelMap, modelName, modelName, ev, evCost);
  addEventToModelStats(
    bucket.effortModelMap,
    `${modelName}\0${effort ?? ''}`,
    modelName,
    ev,
    evCost,
    effort
  );
}

export function addDailyTrendEvent(map: Map<string, DailyTokenUsage>, dateStr: string, ev: GenerationEvent): void {
  let dEntry = map.get(dateStr);
  if (!dEntry) {
    dEntry = {
      date: dateStr,
      input_tokens: 0,
      output_tokens: 0,
      cached_tokens: 0,
      total_tokens: 0,
      request_count: 0,
    };
    map.set(dateStr, dEntry);
  }
  dEntry.input_tokens += ev.input_tokens;
  dEntry.output_tokens += ev.output_tokens;
  dEntry.cached_tokens += ev.cached_tokens;
  if (ev.cache_write_tokens) dEntry.cache_write_tokens = (dEntry.cache_write_tokens ?? 0) + ev.cache_write_tokens;
  dEntry.total_tokens += ev.total_tokens;
  dEntry.request_count++;
}

export function addHourlyTrendEvent(
  map: Map<number, HourlyBucketEntry>,
  parts: LocalDateParts,
  ev: GenerationEvent
): void {
  let entry = map.get(parts.hourStartSec);
  if (!entry) {
    entry = {
      hourStartSec: parts.hourStartSec,
      baseHourStr: parts.hourStr,
      offsetSuffix: parts.offsetSuffix,
      bucket: {
        hour: parts.hourStr,
        input_tokens: 0,
        output_tokens: 0,
        cached_tokens: 0,
        total_tokens: 0,
        request_count: 0,
      },
    };
    map.set(parts.hourStartSec, entry);
  }
  const hEntry = entry.bucket;
  hEntry.input_tokens += ev.input_tokens;
  hEntry.output_tokens += ev.output_tokens;
  hEntry.cached_tokens += ev.cached_tokens;
  if (ev.cache_write_tokens) hEntry.cache_write_tokens = (hEntry.cache_write_tokens ?? 0) + ev.cache_write_tokens;
  hEntry.total_tokens += ev.total_tokens;
  hEntry.request_count++;
}

export function createLocalDatePartsResolver(): (tsSec: number) => LocalDateParts {
  const quarterDateCache = new Map<number, LocalDateParts>();
  return (tsSec: number): LocalDateParts => {
    const bucket = Math.floor(tsSec / 900);
    const hit = quarterDateCache.get(bucket);
    if (hit) return hit;
    const parts = resolveLocalHourBucket(tsSec);
    const next: LocalDateParts = {
      dateStr: parts.dateStr,
      hourStr: parts.baseHourStr,
      hourStartSec: parts.hourStartSec,
      offsetSuffix: parts.offsetSuffix,
    };
    if (quarterDateCache.size >= 32_768) {
      const oldest = quarterDateCache.keys().next().value;
      if (oldest !== undefined) quarterDateCache.delete(oldest);
    }
    quarterDateCache.set(bucket, next);
    return next;
  };
}

export function createPeriodFinalizer(options: {
  rawPricing: Record<string, ApiPricingEntry>;
  resolvePricing: (table: Record<string, ApiPricingEntry>, modelName: string, ts: number) => ApiPricing | null;
  now: number;
  offlineSshHosts: readonly string[];
}): (bucket: PeriodBucket) => TokenUsagePeriod {
  const { rawPricing, resolvePricing, now, offlineSshHosts } = options;
  const rawPricingKeys = Object.keys(rawPricing);
  const currentModelMetaCache = new Map<string, { currentPrice: ApiPricing | null; canonicalKey: string | null }>();
  const getCurrentModelMeta = (mName: string) => {
    let cachedMeta = currentModelMetaCache.get(mName);
    if (!cachedMeta) {
      cachedMeta = {
        currentPrice: resolvePricing(rawPricing, mName, now),
        canonicalKey: matchPricingKeys(mName, rawPricingKeys),
      };
      currentModelMetaCache.set(mName, cachedMeta);
    }
    return cachedMeta;
  };

  const finalizeModelMap = (
    map: Map<string, ModelStatsBucket>,
    countPricingStatus: boolean
  ): { items: ModelTokenUsage[]; pricedCount: number; unpricedCount: number } => {
    const items: ModelTokenUsage[] = [];
    let pricedCount = 0;
    let unpricedCount = 0;

    for (const stats of map.values()) {
      const mName = stats.model;
      const { currentPrice, canonicalKey } = getCurrentModelMeta(mName);
      const isPriced = stats.unpricedTokens === 0;
      const isPartial = stats.unpricedTokens > 0 && stats.unpricedTokens < stats.total;
      const speed = stats.speedTracker.summary();
      if (isPriced || isPartial) {
        if (countPricingStatus) {
          if (isPriced) pricedCount++; else unpricedCount++;
        }
        const mUsd = Math.round(stats.cost * 1e8) / 1e8;
        items.push({
          model: mName,
          ...(stats.thinkingEffort ? { thinking_effort: stats.thinkingEffort } : {}),
          input_tokens: stats.in,
          output_tokens: stats.out,
          cached_tokens: stats.cached,
          ...(stats.write > 0 ? { cache_write_tokens: stats.write } : {}),
          total_tokens: stats.total,
          request_count: stats.count,
          estimated_usd: mUsd,
          priced: isPriced,
          partiallyPriced: !isPriced,
          unpriced_tokens: stats.unpricedTokens,
          pricingKey: canonicalKey || mName,
          pricingStatus: currentPrice ? priceStatus(currentPrice, now * 1000) : 'historical',
          pricingProvenance: currentPrice?.provenance ?? null,
          avg_output_tps: speed.avg_output_tps,
          median_output_tps: speed.median_output_tps,
          speed_sample_count: speed.speed_sample_count,
          speed_output_tokens: speed.speed_output_tokens,
          speed_duration_seconds: speed.speed_duration_seconds,
        });
      } else {
        if (countPricingStatus) unpricedCount++;
        items.push({
          model: mName,
          ...(stats.thinkingEffort ? { thinking_effort: stats.thinkingEffort } : {}),
          input_tokens: stats.in,
          output_tokens: stats.out,
          cached_tokens: stats.cached,
          ...(stats.write > 0 ? { cache_write_tokens: stats.write } : {}),
          total_tokens: stats.total,
          request_count: stats.count,
          estimated_usd: 0,
          priced: false,
          unpriced_tokens: stats.unpricedTokens,
          avg_output_tps: speed.avg_output_tps,
          median_output_tps: speed.median_output_tps,
          speed_sample_count: speed.speed_sample_count,
          speed_output_tokens: speed.speed_output_tokens,
          speed_duration_seconds: speed.speed_duration_seconds,
        });
      }
    }

    items.sort((a, b) =>
      b.total_tokens - a.total_tokens ||
      a.model.localeCompare(b.model) ||
      (a.thinking_effort ?? '').localeCompare(b.thinking_effort ?? '')
    );
    return { items, pricedCount, unpricedCount };
  };

  return (bucket: PeriodBucket): TokenUsagePeriod => {
    const { items: byModel, pricedCount, unpricedCount } = finalizeModelMap(bucket.modelMap, true);
    const { items: byModelEffort } = finalizeModelMap(bucket.effortModelMap, false);
    const periodSpeed = bucket.speedTracker.summary();

    return {
      totals: {
        input_tokens: bucket.totalIn,
        output_tokens: bucket.totalOut,
        cached_tokens: bucket.totalCached,
        ...(bucket.totalWrite > 0 ? { cache_write_tokens: bucket.totalWrite } : {}),
        total_tokens: bucket.totalAll,
        request_count: bucket.totalCount,
        avg_output_tps: periodSpeed.avg_output_tps,
        median_output_tps: periodSpeed.median_output_tps,
        speed_sample_count: periodSpeed.speed_sample_count,
        speed_output_tokens: periodSpeed.speed_output_tokens,
        speed_duration_seconds: periodSpeed.speed_duration_seconds,
      },
      estimated_usd: Math.round(bucket.periodUsd * 1e8) / 1e8,
      avg_output_tps: periodSpeed.avg_output_tps,
      median_output_tps: periodSpeed.median_output_tps,
      speed_sample_count: periodSpeed.speed_sample_count,
      speed_output_tokens: periodSpeed.speed_output_tokens,
      speed_duration_seconds: periodSpeed.speed_duration_seconds,
      by_model: byModel,
      by_model_effort: byModelEffort,
      priced_models: pricedCount,
      unpriced_models: unpricedCount,
      environment_breakdown: buildPeriodEnvironmentBreakdown(
        bucket.localTokens,
        bucket.sshTokens,
        bucket.localRequests,
        bucket.sshRequests,
        bucket.localUsd,
        bucket.sshUsd,
        offlineSshHosts
      ),
    };
  };
}
