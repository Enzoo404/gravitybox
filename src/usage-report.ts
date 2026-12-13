import { createHash } from 'node:crypto';
import {
  buildAvailableEnvironments,
  buildPeriodEnvironmentBreakdown,
  calculateLockedEventUsd,
  collectConflictingEmailsFromEvents,
  formatLocalDate,
  matchesUsageAccountFilter,
  type EnvAggregateCounters,
} from './usage-aggregate.js';
import { matchPricingKeys, priceStatus, type ApiPricing, type ApiPricingEntry } from './pricing.js';
import { bt } from './i18n.js';
import { cleanHostLabel } from './ssh-context.js';
import {
  extractThinkingEffort,
  normalizeThinkingEffort,
  type ThinkingEffortLevel,
} from './model-identity.js';
import {
  WeightedSpeedTracker,
  finalizeHourlyTrendBuckets,
  formatCustomRangeCacheKey,
  resolveLocalHourBucket,
  resolveLocalPeriodBounds,
  startOfLocalDayOffset,
} from './usage-speed.js';
import {
  normalizeEventEnvironment,
  resolveDatabaseModelFullName,
  type AvailableAccountUsageOption,
  type CustomDateRange,
  type DailyTokenUsage,
  type GenerationEvent,
  type HourlyTokenUsage,
  type KnownEnvironmentContext,
  type ModelTokenUsage,
  type TokenUsagePeriod,
  type TokenUsageSummary,
} from './usage-types.js';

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

export function buildUsageSummaryReport(input: BuildUsageReportInput): TokenUsageSummary {
  const {
    allEvents,
    effectiveEvents,
    knownReceiptKeys,
    unattributedRequests,
    unattributedTokens,
    accountMap,
    accountId,
    accKey,
    now,
    rawPricing,
    pricing,
    calKey,
    rateLocks,
    resolvePricing,
    lockedCost,
    dbPathsCount,
    archivedDbCount,
    lastDiscoveredDatabaseCount,
    cachedDatabasesCount,
    liveEventsCount,
    generationsScanned,
    skippedLargeRecords,
    failedDatabasesCount,
    diagnostics,
    ledgerCorrupt,
    archivedUnavailable,
    storageWarnings,
    pricingWarnings,
    environmentId,
    environments,
    remoteSyncRevision,
    receiptSyncTimes,
    customRange,
    precomputedEventsDigest,
  } = input;

  // 局部浅拷贝防止本次计算的临时告警（如 receipts_unmatched）永久污染调用方的持久 storageWarnings 集合
  const reportStorageWarnings = new Set(storageWarnings);

  const selectedEnvId = environmentId && environmentId.trim() ? environmentId.trim() : 'all';
  const selectedAccountId = accountId && accountId.trim() ? accountId.trim() : 'all';
  const selectedIsEmailForm = selectedAccountId !== 'all' && selectedAccountId !== 'unattributed' && selectedAccountId.includes('@');
  const knownFromMap = [...accountMap.values()].filter(a => a.type === 'account');
  const conflictingEmails = collectConflictingEmailsFromEvents(allEvents, knownFromMap);
  const targetAccountOpt = selectedAccountId !== 'all' ? accountMap.get(selectedAccountId) : undefined;
  const rawTargetEmail =
    targetAccountOpt?.email?.trim().toLowerCase() ??
    (selectedIsEmailForm ? selectedAccountId.toLowerCase() : '');
  const targetEmail = !selectedIsEmailForm && rawTargetEmail && conflictingEmails.has(rawTargetEmail) ? '' : rawTargetEmail;
  const matchesAccount = (ev: GenerationEvent): boolean =>
    matchesUsageAccountFilter(
      ev.account_id,
      typeof ev.account_email === 'string' ? ev.account_email.trim().toLowerCase() : '',
      selectedAccountId,
      targetEmail,
    );
  const matchesEnv = (ev: GenerationEvent): boolean =>
    selectedEnvId === 'all' || normalizeEventEnvironment(ev).id === selectedEnvId;

  const filteredEffectiveEvents =
    selectedEnvId === 'all' && selectedAccountId === 'all'
      ? effectiveEvents
      : effectiveEvents.filter(ev => matchesAccount(ev) && matchesEnv(ev));

  const compareAscii = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  let alreadyOrdered = true;
  for (let i = 1; i < filteredEffectiveEvents.length; i += 1) {
    const prev = filteredEffectiveEvents[i - 1]!;
    const curr = filteredEffectiveEvents[i]!;
    const cmp = prev.timestamp_seconds - curr.timestamp_seconds;
    if (cmp > 0 || (cmp === 0 && compareAscii(prev.event_key ?? '', curr.event_key ?? '') > 0)) {
      alreadyOrdered = false;
      break;
    }
  }
  const orderedEvents = alreadyOrdered
    ? filteredEffectiveEvents
    : [...filteredEffectiveEvents].sort(
        (a, b) => a.timestamp_seconds - b.timestamp_seconds || compareAscii(a.event_key ?? '', b.event_key ?? '')
      );
  const anchorMs = Number.isFinite(now) && now > 0 ? now * 1000 : Date.now();
  const {
    todayDate,
    todayStart,
    tomorrowStart,
    sevenDaysStart,
    thirtyDaysDate,
    thirtyDaysStart,
  } = resolveLocalPeriodBounds(anchorMs);

  type ModelStatsBucket = {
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
  };
  type PeriodBucket = {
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
  };
  const makePeriodBucket = (): PeriodBucket => ({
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
  });
  const addEventToModelStats = (
    map: Map<string, ModelStatsBucket>,
    bucketKey: string,
    modelName: string,
    ev: GenerationEvent,
    evCost: number | null,
    thinkingEffort?: ThinkingEffortLevel
  ) => {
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
  };
  const recordToBucket = (
    bucket: PeriodBucket,
    ev: GenerationEvent,
    evCost: number | null,
    modelName: string,
    effort: ThinkingEffortLevel | undefined,
    envKind: 'local' | 'ssh'
  ) => {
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
  };

  const allTimeBucket = makePeriodBucket();
  const todayBucket = makePeriodBucket();
  const sevenDaysBucket = makePeriodBucket();
  const thirtyDaysBucket = makePeriodBucket();
  const customBucket = customRange ? makePeriodBucket() : null;

  const hourlyMap = new Map<number, { hourStartSec: number; baseHourStr: string; offsetSuffix: string; bucket: HourlyTokenUsage }>();
  const dailyMap = new Map<string, DailyTokenUsage>();
  const customDailyMap = customRange ? new Map<string, DailyTokenUsage>() : null;
  const customHourlyEnabled = Boolean(customRange && (customRange.isSingleDay || customRange.useHourly));
  const customHourlyMap = customHourlyEnabled
    ? new Map<number, { hourStartSec: number; baseHourStr: string; offsetSuffix: string; bucket: HourlyTokenUsage }>()
    : null;
  let earliestStartDate = new Date(thirtyDaysDate);
  const maxBackfillDate = startOfLocalDayOffset(anchorMs, -365);
  let capturedEarliestPositive = false;
  let unknownTimeRecords = 0;
  let unknownTimeTokens = 0;

  const envStats = new Map<string, EnvAggregateCounters>();
  const allSshEnvsSeen = new Map<string, string>();
  const recordEnvStat = (evEnv: { kind: 'local' | 'ssh'; id: string; label: string }, tokens: number, usd: number | null) => {
    const prev = envStats.get(evEnv.id) ?? {
      kind: evEnv.kind,
      hostLabel: evEnv.label,
      totalTokens: 0,
      requestCount: 0,
      estimatedUsd: 0,
    };
    if (evEnv.label && (!prev.hostLabel || prev.hostLabel === evEnv.id)) {
      prev.hostLabel = evEnv.label;
    }
    prev.totalTokens += tokens;
    prev.requestCount += 1;
    prev.estimatedUsd += usd ?? 0;
    envStats.set(evEnv.id, prev);
  };
  const readOnlyEventCost = (ev: GenerationEvent): number | null => {
    if (ev.timestamp_seconds <= 0) return null;
    const locked = ev.event_key ? rateLocks[ev.event_key] : undefined;
    if (locked?.price) {
      const lockedCostVal = calculateLockedEventUsd(ev, locked.price);
      if (lockedCostVal !== null) return lockedCostVal;
    }
    const modelName = resolveDatabaseModelFullName(ev.model, null);
    return calculateLockedEventUsd(ev, resolvePricing(rawPricing, modelName, ev.timestamp_seconds));
  };

  let effectiveAccountMap = accountMap;
  let effectiveUnattributedRequests = unattributedRequests;
  let effectiveUnattributedTokens = unattributedTokens;
  let emailToAccountKey: Map<string, string> | null = null;
  if (selectedEnvId !== 'all') {
    effectiveAccountMap = new Map<string, AvailableAccountUsageOption>();
    emailToAccountKey = new Map<string, string>();
    for (const [k, opt] of accountMap.entries()) {
      effectiveAccountMap.set(k, { ...opt, total_tokens: 0, request_count: 0 });
      const em = typeof opt.email === 'string' ? opt.email.trim().toLowerCase() : '';
      if (k !== 'all' && em && !conflictingEmails.has(em)) {
        emailToAccountKey.set(em, k);
      }
    }
    if (!effectiveAccountMap.has('all')) {
      effectiveAccountMap.set('all', { id: 'all', label: bt('usage.all_accounts'), type: 'all', total_tokens: 0, request_count: 0 });
    }
    effectiveUnattributedRequests = 0;
    effectiveUnattributedTokens = 0;
  }

  for (const ev of allEvents) {
    const evEnv = normalizeEventEnvironment(ev);
    if (evEnv.kind === 'ssh') {
      const cleanedLabel = cleanHostLabel(evEnv.label) || evEnv.label;
      const prevLabel = allSshEnvsSeen.get(evEnv.id);
      if (!prevLabel || (prevLabel === evEnv.id && cleanedLabel !== evEnv.id)) {
        allSshEnvsSeen.set(evEnv.id, cleanedLabel);
      }
    }
    const envHit = selectedEnvId === 'all' || evEnv.id === selectedEnvId;
    if (selectedEnvId !== 'all' && envHit) {
      const allOpt = effectiveAccountMap.get('all')!;
      allOpt.total_tokens = (allOpt.total_tokens ?? 0) + ev.total_tokens;
      allOpt.request_count = (allOpt.request_count ?? 0) + 1;
      const evAccId = typeof ev.account_id === 'string' && ev.account_id.trim() ? ev.account_id.trim() : '';
      const evEmailTrimmed = typeof ev.account_email === 'string' ? ev.account_email.trim() : '';
      const evEmailLower = evEmailTrimmed ? evEmailTrimmed.toLowerCase() : '';
      if (!evAccId && !evEmailLower) {
        effectiveUnattributedRequests++;
        effectiveUnattributedTokens += ev.total_tokens;
      } else {
        let targetKey: string | null = null;
        if (evAccId) {
          if (effectiveAccountMap.has(evAccId)) {
            targetKey = evAccId;
          } else {
            effectiveAccountMap.set(evAccId, {
              id: evAccId,
              label: evEmailTrimmed || evAccId,
              email: evEmailTrimmed || undefined,
              type: 'account',
              total_tokens: 0,
              request_count: 0,
            });
            if (evEmailLower && emailToAccountKey && !conflictingEmails.has(evEmailLower)) {
              emailToAccountKey.set(evEmailLower, evAccId);
            }
            targetKey = evAccId;
          }
        } else if (evEmailLower) {
          if (emailToAccountKey && !conflictingEmails.has(evEmailLower)) {
            targetKey = emailToAccountKey.get(evEmailLower) ?? null;
          }
          if (!targetKey) {
            const newKey = evEmailLower;
            if (!effectiveAccountMap.has(newKey)) {
              effectiveAccountMap.set(newKey, {
                id: newKey,
                label: evEmailTrimmed,
                email: evEmailTrimmed,
                type: 'account',
                total_tokens: 0,
                request_count: 0,
              });
            }
            if (emailToAccountKey && !conflictingEmails.has(evEmailLower)) {
              emailToAccountKey.set(evEmailLower, newKey);
            }
            targetKey = newKey;
          }
        }
        if (targetKey) {
          const item = effectiveAccountMap.get(targetKey)!;
          item.total_tokens = (item.total_tokens ?? 0) + ev.total_tokens;
          item.request_count = (item.request_count ?? 0) + 1;
        }
      }
    }
    // 非当前选定环境（被 environmentId 筛选排除）且符合当前账号的事件：只读补齐环境分布计数，不触发 rateLocks 写副作用
    if (!envHit && matchesAccount(ev)) {
      recordEnvStat(evEnv, ev.total_tokens, readOnlyEventCost(ev));
    }
  }

  const modelNameCache = new Map<string, string>();
  const modelEffortCache = new Map<string, ThinkingEffortLevel | undefined>();
  const quarterDateCache = new Map<number, { dateStr: string; hourStr: string; hourStartSec: number; offsetSuffix: string }>();
  const resolveLocalDateParts = (tsSec: number): { dateStr: string; hourStr: string; hourStartSec: number; offsetSuffix: string } => {
    const bucket = Math.floor(tsSec / 900);
    const hit = quarterDateCache.get(bucket);
    if (hit) return hit;
    const parts = resolveLocalHourBucket(tsSec);
    const next = {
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

  // 单遍分桶聚合：同时产出全部周期、每日趋势、今日分时与未知时间统计，且已锁事件跳过重复查价
  for (const ev of orderedEvents) {
    const evEnv = normalizeEventEnvironment(ev);
    if (evEnv.kind === 'ssh') {
      const cleanedLabel = cleanHostLabel(evEnv.label) || evEnv.label;
      const prevLabel = allSshEnvsSeen.get(evEnv.id);
      if (!prevLabel || (prevLabel === evEnv.id && cleanedLabel !== evEnv.id)) {
        allSshEnvsSeen.set(evEnv.id, cleanedLabel);
      }
    }
    const rawModel = ev.model;
    let effort = normalizeThinkingEffort(ev.thinking_effort);
    if (effort === undefined && rawModel) {
      if (modelEffortCache.has(rawModel)) {
        effort = modelEffortCache.get(rawModel);
      } else {
        effort = extractThinkingEffort(rawModel);
        modelEffortCache.set(rawModel, effort);
      }
    }
    let modelName = modelNameCache.get(rawModel);
    if (modelName === undefined) {
      modelName = resolveDatabaseModelFullName(rawModel, null);
      modelNameCache.set(rawModel, modelName);
    }
    const ts = ev.timestamp_seconds;
    const evCost = ts > 0
      ? lockedCost(ev, () => resolvePricing(rawPricing, modelName!, ts))
      : null;
    recordEnvStat(evEnv, ev.total_tokens, evCost);
    recordToBucket(allTimeBucket, ev, evCost, modelName, effort, evEnv.kind);

    if (ts <= 0) {
      unknownTimeRecords++;
      unknownTimeTokens += ev.total_tokens;
      continue;
    }

    const { dateStr, hourStr, hourStartSec, offsetSuffix } = resolveLocalDateParts(ts);
    const addDailyTrend = (map: Map<string, DailyTokenUsage>) => {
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
    };
    const addHourlyTrend = (map: Map<number, { hourStartSec: number; baseHourStr: string; offsetSuffix: string; bucket: HourlyTokenUsage }>) => {
      let entry = map.get(hourStartSec);
      if (!entry) {
        entry = {
          hourStartSec,
          baseHourStr: hourStr,
          offsetSuffix,
          bucket: {
            hour: hourStr,
            input_tokens: 0,
            output_tokens: 0,
            cached_tokens: 0,
            total_tokens: 0,
            request_count: 0,
          },
        };
        map.set(hourStartSec, entry);
      }
      const hEntry = entry.bucket;
      hEntry.input_tokens += ev.input_tokens;
      hEntry.output_tokens += ev.output_tokens;
      hEntry.cached_tokens += ev.cached_tokens;
      if (ev.cache_write_tokens) hEntry.cache_write_tokens = (hEntry.cache_write_tokens ?? 0) + ev.cache_write_tokens;
      hEntry.total_tokens += ev.total_tokens;
      hEntry.request_count++;
    };

    if (customRange && customBucket && ts >= customRange.startSec && ts < customRange.endExclusiveSec) {
      recordToBucket(customBucket, ev, evCost, modelName, effort, evEnv.kind);
      if (customDailyMap) addDailyTrend(customDailyMap);
      if (customHourlyMap) addHourlyTrend(customHourlyMap);
    }

    if (ts < tomorrowStart) {
      if (!capturedEarliestPositive) {
        capturedEarliestPositive = true;
        const evDay = startOfLocalDayOffset(ts * 1000, 0);
        const clamped = evDay < maxBackfillDate ? maxBackfillDate : evDay;
        if (clamped < earliestStartDate) earliestStartDate = clamped;
      }
      addDailyTrend(dailyMap);
    }

    if (ts >= thirtyDaysStart && ts < tomorrowStart) {
      recordToBucket(thirtyDaysBucket, ev, evCost, modelName, effort, evEnv.kind);
      if (ts >= sevenDaysStart) {
        recordToBucket(sevenDaysBucket, ev, evCost, modelName, effort, evEnv.kind);
        if (ts >= todayStart) {
          recordToBucket(todayBucket, ev, evCost, modelName, effort, evEnv.kind);
          addHourlyTrend(hourlyMap);
        }
      }
    }
  }

  // 连续自然日零值补齐（至少覆盖近 30 天，至多回溯 365 天）
  for (
    let cur = new Date(earliestStartDate.getFullYear(), earliestStartDate.getMonth(), earliestStartDate.getDate(), 0, 0, 0, 0);
    cur <= todayDate;
    cur = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + 1, 0, 0, 0, 0)
  ) {
    const curStr = formatLocalDate(cur);
    if (!dailyMap.has(curStr)) {
      dailyMap.set(curStr, {
        date: curStr,
        input_tokens: 0,
        output_tokens: 0,
        cached_tokens: 0,
        total_tokens: 0,
        request_count: 0,
      });
    }
  }
  if (customRange && customDailyMap && customRange.dayCount <= 366) {
    const [sy, sm, sd] = customRange.startDate.split('-').map(Number);
    for (let i = 0; i < customRange.dayCount; i++) {
      const cur = new Date(sy!, sm! - 1, sd! + i, 0, 0, 0, 0);
      const curStr = formatLocalDate(cur);
      if (!customDailyMap.has(curStr)) {
        customDailyMap.set(curStr, {
          date: curStr,
          input_tokens: 0,
          output_tokens: 0,
          cached_tokens: 0,
          total_tokens: 0,
          request_count: 0,
        });
      }
    }
  }
  if (customRange?.isExactTimestamp && customRange.useHourly && customHourlyMap) {
    // 15-minute buckets (900s) align cleanly with half-hour/45m timezones and 30m DST shifts (matching usage-aggregate.ts).
    const firstBucketSec = Math.floor(customRange.startSec / 900) * 900;
    const lastAllowedSec = Math.max(customRange.startSec, customRange.endExclusiveSec - 1);
    const maxSlots = 48;
    const maxSteps = maxSlots * 4 + 4;
    for (let ts = firstBucketSec, step = 0; ts <= lastAllowedSec && customHourlyMap.size < maxSlots && step < maxSteps; ts += 900, step++) {
      const { hourStr, hourStartSec, offsetSuffix } = resolveLocalDateParts(ts);
      if (!customHourlyMap.has(hourStartSec)) {
        customHourlyMap.set(hourStartSec, {
          hourStartSec,
          baseHourStr: hourStr,
          offsetSuffix,
          bucket: {
            hour: hourStr,
            input_tokens: 0,
            output_tokens: 0,
            cached_tokens: 0,
            total_tokens: 0,
            request_count: 0,
          },
        });
      }
    }
  }

  const { availableEnvironments, offlineSshHosts } = buildAvailableEnvironments(
    envStats,
    allSshEnvsSeen,
    environments,
    receiptSyncTimes
  );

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

  const finalizePeriod = (bucket: PeriodBucket): TokenUsagePeriod => {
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

  const totalDiscovered = (lastDiscoveredDatabaseCount || dbPathsCount) + archivedDbCount;
  const totalScanned = dbPathsCount + archivedDbCount;
  const allTimePeriod = finalizePeriod(allTimeBucket);
  const todayPeriod = finalizePeriod(todayBucket);
  const sevenDaysPeriod = finalizePeriod(sevenDaysBucket);
  const thirtyDaysPeriod = finalizePeriod(thirtyDaysBucket);
  const customPeriod = customBucket ? finalizePeriod(customBucket) : undefined;
  let unmatchedReceiptCount = 0;
  let unmatchedReceiptUsd = 0;
  for (const key in rateLocks) {
    if (!knownReceiptKeys.has(key)) {
      unmatchedReceiptCount++;
      unmatchedReceiptUsd += rateLocks[key]!.usd;
    }
  }
  if (unmatchedReceiptCount > 0) reportStorageWarnings.add(bt('usage.warn.receipts_unmatched'));
  const hasUnknownTime = unknownTimeRecords > 0;
  const combinedWarnings = [...pricingWarnings, ...reportStorageWarnings];
  const summary: TokenUsageSummary = {
    today: todayPeriod,
    last_7_days: sevenDaysPeriod,
    last_30_days: thirtyDaysPeriod,
    all_time: allTimePeriod,
    ...(customRange && customPeriod ? {
      custom: customPeriod,
      custom_range: customRange,
      custom_daily_trends: customDailyMap ? [...customDailyMap.values()].sort((a, b) => compareAscii(a.date, b.date)) : [],
      ...(customHourlyEnabled && customHourlyMap ? { custom_hourly: finalizeHourlyTrendBuckets(customHourlyMap.values()) } : {}),
    } : {}),
    unattributed_requests: effectiveUnattributedRequests,
    unattributed_tokens: effectiveUnattributedTokens,
    historical_amount_receipts: { unmatchedCount: unmatchedReceiptCount, unmatchedUsd: unmatchedReceiptUsd },
    daily_trends: [...dailyMap.values()].sort((a, b) => compareAscii(a.date, b.date)),
    today_hourly: finalizeHourlyTrendBuckets(hourlyMap.values()),
    available_accounts: [...effectiveAccountMap.values()],
    selected_account_id: selectedAccountId,
    available_environments: availableEnvironments,
    selected_environment_id: selectedEnvId,
    environment_breakdown: allTimePeriod.environment_breakdown,
    ...(remoteSyncRevision !== undefined ? { remote_sync_revision: remoteSyncRevision } : {}),
    databases_scanned: totalScanned,
    databases_discovered: totalDiscovered,
    scan_scope_description: totalDiscovered > totalScanned
      ? bt('usage.scope.partial_dbs', { scanned: totalScanned, discovered: totalDiscovered })
      : archivedDbCount > 0
        ? bt('usage.scope.all_dbs_with_archived', { scanned: totalScanned, archived: archivedDbCount })
        : bt('usage.scope.all_dbs', { count: dbPathsCount }),
    generations_scanned: generationsScanned,
    skipped_large_records: skippedLargeRecords,
    generated_at: now,
    priced_models: allTimePeriod.priced_models,
    unpriced_models: allTimePeriod.unpriced_models,
    failed_databases_count: failedDatabasesCount,
    has_error: ledgerCorrupt || archivedUnavailable || failedDatabasesCount > 0 || skippedLargeRecords > 0 || hasUnknownTime,
    hasError: ledgerCorrupt || archivedUnavailable || failedDatabasesCount > 0 || skippedLargeRecords > 0 || hasUnknownTime,
    availability: (failedDatabasesCount > 0 && allEvents.length === 0) || (failedDatabasesCount >= dbPathsCount && dbPathsCount > 0 && liveEventsCount === 0) ? 'unavailable'
      : cachedDatabasesCount === dbPathsCount && dbPathsCount > 0 ? 'cached' : reportStorageWarnings.size > 0 || failedDatabasesCount > 0 || skippedLargeRecords > 0 || hasUnknownTime ? 'partial' : 'complete',
    unknown_time_records: unknownTimeRecords,
    unknown_time_tokens: unknownTimeTokens,
    database_diagnostics: diagnostics,
    snapshot_id: (() => {
      const hash = createHash('sha256');
      hash.update(`account:${accKey}\n`);
      if (selectedEnvId !== 'all') hash.update(`env:${selectedEnvId}\n`);
      if (customRange) hash.update(`${formatCustomRangeCacheKey(customRange)}\n`);
      if (precomputedEventsDigest) {
        hash.update(`events-digest:${precomputedEventsDigest}\n`);
      } else {
        for (const ev of allEvents) {
          hash.update(`${ev.model}|${ev.thinking_effort ?? ''}|${ev.timestamp_seconds}|${ev.input_tokens}|${ev.output_tokens}|${ev.cached_tokens}|${ev.cache_write_tokens ?? 0}|${ev.total_tokens}|${ev.streaming_duration_seconds ?? ''}|${ev.ttft_seconds ?? ''}\n`);
          hash.update(`locked-cost:${ev.event_key ? rateLocks[ev.event_key]?.usd ?? 'unpriced' : 'unpriced'}\n`);
        }
      }
      hash.update(JSON.stringify([pricing, calKey]));
      return hash.digest('hex').slice(0, 20);
    })(),
    last_attempt_at: now,
    pricing_warnings: combinedWarnings,
    pricing_warning_codes: buildPricingWarningCodes(combinedWarnings),
  };

  return summary;
}
