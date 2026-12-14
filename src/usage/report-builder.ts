import { createHash } from 'node:crypto';
import {
  buildAvailableEnvironments,
  calculateLockedEventUsd,
  collectConflictingEmailsFromEvents,
  formatLocalDate,
  matchesUsageAccountFilter,
  type EnvAggregateCounters,
} from '../usage-aggregate.js';
import { bt } from '../i18n.js';
import { cleanHostLabel } from '../ssh-context.js';
import {
  extractThinkingEffort,
  normalizeThinkingEffort,
  type ThinkingEffortLevel,
} from '../model-identity.js';
import {
  finalizeHourlyTrendBuckets,
  formatCustomRangeCacheKey,
  resolveLocalPeriodBounds,
  startOfLocalDayOffset,
} from '../usage-speed.js';
import {
  fillCustomDailyUsageGaps,
  fillCustomHourlyUsageGaps,
  fillDailyUsageGaps,
  sortDailyUsageTrends,
} from '../usage-summary-builder.js';
import {
  normalizeEventEnvironment,
  resolveDatabaseModelFullName,
  type AvailableAccountUsageOption,
  type DailyTokenUsage,
  type GenerationEvent,
  type TokenUsageSummary,
} from '../usage-types.js';
import {
  addDailyTrendEvent,
  addHourlyTrendEvent,
  buildPricingWarningCodes,
  createLocalDatePartsResolver,
  createPeriodFinalizer,
  makePeriodBucket,
  recordToBucket,
  type BuildUsageReportInput,
  type HourlyBucketEntry,
} from './report-buckets.js';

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

  const allTimeBucket = makePeriodBucket();
  const todayBucket = makePeriodBucket();
  const sevenDaysBucket = makePeriodBucket();
  const thirtyDaysBucket = makePeriodBucket();
  const customBucket = customRange ? makePeriodBucket() : null;

  const hourlyMap = new Map<number, HourlyBucketEntry>();
  const dailyMap = new Map<string, DailyTokenUsage>();
  const customDailyMap = customRange ? new Map<string, DailyTokenUsage>() : null;
  const customHourlyEnabled = Boolean(customRange && (customRange.isSingleDay || customRange.useHourly));
  const customHourlyMap = customHourlyEnabled ? new Map<number, HourlyBucketEntry>() : null;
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
  const resolveLocalDateParts = createLocalDatePartsResolver();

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

    const parts = resolveLocalDateParts(ts);
    if (customRange && customBucket && ts >= customRange.startSec && ts < customRange.endExclusiveSec) {
      recordToBucket(customBucket, ev, evCost, modelName, effort, evEnv.kind);
      if (customDailyMap) addDailyTrendEvent(customDailyMap, parts.dateStr, ev);
      if (customHourlyMap) addHourlyTrendEvent(customHourlyMap, parts, ev);
    }

    if (ts < tomorrowStart) {
      if (!capturedEarliestPositive) {
        capturedEarliestPositive = true;
        const evDay = startOfLocalDayOffset(ts * 1000, 0);
        const clamped = evDay < maxBackfillDate ? maxBackfillDate : evDay;
        if (clamped < earliestStartDate) earliestStartDate = clamped;
      }
      addDailyTrendEvent(dailyMap, parts.dateStr, ev);
    }

    if (ts >= thirtyDaysStart && ts < tomorrowStart) {
      recordToBucket(thirtyDaysBucket, ev, evCost, modelName, effort, evEnv.kind);
      if (ts >= sevenDaysStart) {
        recordToBucket(sevenDaysBucket, ev, evCost, modelName, effort, evEnv.kind);
        if (ts >= todayStart) {
          recordToBucket(todayBucket, ev, evCost, modelName, effort, evEnv.kind);
          addHourlyTrendEvent(hourlyMap, parts, ev);
        }
      }
    }
  }

  // 连续自然日零值补齐（至少覆盖近 30 天，至多回溯 365 天）
  fillDailyUsageGaps(dailyMap, earliestStartDate, todayDate, formatLocalDate);
  if (customRange && customDailyMap) {
    fillCustomDailyUsageGaps(customDailyMap, customRange, formatLocalDate);
  }
  if (customRange && customHourlyMap) {
    fillCustomHourlyUsageGaps(customHourlyMap, customRange, (ts) => resolveLocalDateParts(ts));
  }

  const { availableEnvironments, offlineSshHosts } = buildAvailableEnvironments(
    envStats,
    allSshEnvsSeen,
    environments,
    receiptSyncTimes
  );
  const finalizePeriod = createPeriodFinalizer({
    rawPricing,
    resolvePricing,
    now,
    offlineSshHosts,
  });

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
      custom_daily_trends: sortDailyUsageTrends(customDailyMap),
      ...(customHourlyEnabled && customHourlyMap ? { custom_hourly: finalizeHourlyTrendBuckets(customHourlyMap.values()) } : {}),
    } : {}),
    unattributed_requests: effectiveUnattributedRequests,
    unattributed_tokens: effectiveUnattributedTokens,
    historical_amount_receipts: { unmatchedCount: unmatchedReceiptCount, unmatchedUsd: unmatchedReceiptUsd },
    daily_trends: sortDailyUsageTrends(dailyMap),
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
