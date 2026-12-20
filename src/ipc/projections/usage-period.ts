import type {
  EnvironmentNode,
  ModelTokenUsage,
  TokenUsagePeriod,
  TokenUsageSummary,
} from '../../usage-types.js';
import { getUsageModelDisplayName } from '../../model-catalog.js';
import { localizePricingProvenance } from '../../pricing.js';

export interface UsageProjectionEnvironmentsSnapshot {
  environments: EnvironmentNode[];
  environmentsRevision: number;
  remoteSyncRevision?: number;
  focusedEnvironmentId: string;
}

const EMPTY_CUSTOM_USAGE_PERIOD: TokenUsagePeriod = {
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
  avg_output_tps: null,
  median_output_tps: null,
  speed_sample_count: 0,
  speed_output_tokens: 0,
  speed_duration_seconds: 0,
  by_model: [],
  by_model_effort: [],
  estimated_usd: 0,
  priced_models: 0,
  unpriced_models: 0,
};

const MAX_PROJECTED_DATABASE_DIAGNOSTICS = 50;

/**
 * 投影给 IPC/前端的数据库诊断仅保留非健康（state !== 'read'）条目并设上限，
 * 避免 400+ 健康库条目在多周期响应与 bootstrap 缓存中反复放大载荷。
 */
export function projectDatabaseDiagnostics(
  diagnostics?: TokenUsageSummary['database_diagnostics']
): NonNullable<TokenUsageSummary['database_diagnostics']> {
  if (!Array.isArray(diagnostics) || diagnostics.length === 0) return [];
  const nonHealthy = diagnostics.filter((item) => item && item.state !== 'read');
  return nonHealthy.length > MAX_PROJECTED_DATABASE_DIAGNOSTICS
    ? nonHealthy.slice(0, MAX_PROJECTED_DATABASE_DIAGNOSTICS)
    : nonHealthy;
}

export function projectSingleUsagePeriod(
  usage: TokenUsageSummary,
  periodInput: unknown,
  environmentsSnapshot?: UsageProjectionEnvironmentsSnapshot
) {
  const isCustomRequest = periodInput === 'custom';
  const p: TokenUsagePeriod = isCustomRequest
    ? (usage.custom ?? EMPTY_CUSTOM_USAGE_PERIOD)
    : periodInput === 'today'
      ? usage.today
      : periodInput === '7d'
        ? usage.last_7_days
        : periodInput === '30d'
          ? usage.last_30_days
          : usage.all_time;
  const projectModelRow = (m: ModelTokenUsage) => {
    const displayName = getUsageModelDisplayName(m.model);
    return {
    model: m.model,
    ...(displayName ? { displayName } : {}),
    ...(m.thinking_effort ? { thinkingEffort: m.thinking_effort, thinking_effort: m.thinking_effort } : {}),
    promptTokens: m.input_tokens,
    candidatesTokens: m.output_tokens,
    cachedTokens: m.cached_tokens,
    cacheWriteTokens: m.cache_write_tokens ?? 0,
    totalTokens: m.total_tokens,
    requestCount: m.request_count,
    estimatedUsd: m.estimated_usd,
    priced: m.priced === true,
    partiallyPriced: m.partiallyPriced === true,
    unpricedTokens: m.unpriced_tokens ?? 0,
    pricingKey: m.pricingKey,
    pricingStatus: m.pricingStatus,
    pricingProvenance: localizePricingProvenance(m.pricingProvenance) ?? null,
    avgOutputTps: m.avg_output_tps ?? m.median_output_tps ?? null,
    avg_output_tps: m.avg_output_tps ?? m.median_output_tps ?? null,
    medianOutputTps: m.median_output_tps ?? m.avg_output_tps ?? null,
    median_output_tps: m.median_output_tps ?? m.avg_output_tps ?? null,
    speedSampleCount: m.speed_sample_count ?? 0,
    speed_sample_count: m.speed_sample_count ?? 0,
    speedOutputTokens: m.speed_output_tokens ?? 0,
    speed_output_tokens: m.speed_output_tokens ?? 0,
    speedDurationSeconds: m.speed_duration_seconds ?? 0,
    speed_duration_seconds: m.speed_duration_seconds ?? 0,
    input_tokens: m.input_tokens,
    output_tokens: m.output_tokens,
    cached_tokens: m.cached_tokens,
    cache_write_tokens: m.cache_write_tokens ?? 0,
    total_tokens: m.total_tokens,
    request_count: m.request_count,
    estimated_usd: m.estimated_usd,
    };
  };
  const byModel = p.by_model.map(projectModelRow);
  const byModelEffort = (p.by_model_effort ?? p.by_model).map(projectModelRow);
  const hasThinkingEffortVariants = byModelEffort.some((m) => Boolean(m.thinkingEffort));
  const avgOutputTps =
    p.avg_output_tps ??
    p.totals.avg_output_tps ??
    p.median_output_tps ??
    p.totals.median_output_tps ??
    null;
  const speedSampleCount = p.speed_sample_count ?? p.totals.speed_sample_count ?? 0;
  const speedOutputTokens = p.speed_output_tokens ?? p.totals.speed_output_tokens ?? 0;
  const speedDurationSeconds = p.speed_duration_seconds ?? p.totals.speed_duration_seconds ?? 0;
  const cacheDenom = p.totals.input_tokens + p.totals.cached_tokens + (p.totals.cache_write_tokens ?? 0);
  const cacheHitRate = cacheDenom > 0 ? Math.round((p.totals.cached_tokens / cacheDenom) * 1000) / 10 : 0;
  const lastScannedAt = (usage.availability === 'cached'
    ? usage.generated_at
    : (usage.last_attempt_at ?? usage.generated_at)) ?? 0;
  const selectedAccountId = usage.selected_account_id ?? 'all';
  const availableAccounts = usage.available_accounts ?? [];
  const selectedEnvironmentId = usage.selected_environment_id ?? 'all';
  const availableEnvironments = usage.available_environments ?? [];
  const environmentBreakdown = isCustomRequest
    ? usage.custom?.environment_breakdown
    : (p.environment_breakdown ?? usage.environment_breakdown);
  const offlineSshHosts = environmentBreakdown?.offline_ssh_hosts ?? usage.environment_breakdown?.offline_ssh_hosts ?? [];
  const remoteSyncRevision = environmentsSnapshot?.remoteSyncRevision ?? usage.remote_sync_revision ?? 0;
  const environments = environmentsSnapshot?.environments ?? usage.environments;
  const environmentsRevision = environmentsSnapshot?.environmentsRevision ?? usage.environments_revision;
  const focusedEnvironmentId = environmentsSnapshot?.focusedEnvironmentId ?? usage.focused_environment_id;
  const projectedDiagnostics = projectDatabaseDiagnostics(usage.database_diagnostics);
  const periodSummary = {
    ...usage,
    totalTokens: p.totals.total_tokens,
    promptTokens: p.totals.input_tokens,
    candidatesTokens: p.totals.output_tokens,
    cachedTokens: p.totals.cached_tokens,
    cacheWriteTokens: p.totals.cache_write_tokens ?? 0,
    requestCount: p.totals.request_count,
    estimatedUsd: p.estimated_usd,
    cacheHitRate,
    avgOutputTps,
    avg_output_tps: avgOutputTps,
    medianOutputTps: avgOutputTps,
    median_output_tps: avgOutputTps,
    speedSampleCount,
    speed_sample_count: speedSampleCount,
    speedOutputTokens,
    speed_output_tokens: speedOutputTokens,
    speedDurationSeconds,
    speed_duration_seconds: speedDurationSeconds,
    hasThinkingEffortVariants,
    has_thinking_effort_variants: hasThinkingEffortVariants,
    total_tokens: p.totals.total_tokens,
    input_tokens: p.totals.input_tokens,
    output_tokens: p.totals.output_tokens,
    cached_tokens: p.totals.cached_tokens,
    cache_write_tokens: p.totals.cache_write_tokens ?? 0,
    request_count: p.totals.request_count,
    estimated_usd: p.estimated_usd,
    databasesScanned: usage.databases_scanned,
    databasesDiscovered: usage.databases_discovered,
    scanScopeDescription: usage.scan_scope_description,
    pricedModels: p.priced_models ?? usage.priced_models ?? 0,
    unpricedModels: p.unpriced_models ?? usage.unpriced_models ?? 0,
    failedDatabasesCount: usage.failed_databases_count ?? 0,
    skippedLargeRecords: usage.skipped_large_records ?? 0,
    lastScannedAt,
    hasError: usage.has_error === true,
    availability: usage.availability ?? 'complete',
    unknownTimeRecords: usage.unknown_time_records ?? 0,
    unknownTimeTokens: usage.unknown_time_tokens ?? 0,
    databaseDiagnostics: projectedDiagnostics,
    database_diagnostics: projectedDiagnostics,
    selectedAccountId,
    selected_account_id: selectedAccountId,
    availableAccounts,
    available_accounts: availableAccounts,
    selectedEnvironmentId,
    selected_environment_id: selectedEnvironmentId,
    availableEnvironments,
    available_environments: availableEnvironments,
    ...(environmentBreakdown ? { environmentBreakdown, environment_breakdown: environmentBreakdown } : {}),
    remoteSyncRevision,
    remote_sync_revision: remoteSyncRevision,
    ...(environmentsRevision !== undefined ? { environmentsRevision } : {}),
    ...(focusedEnvironmentId !== undefined ? { focusedEnvironmentId } : {}),
    offlineSshHosts,
    offline_ssh_hosts: offlineSshHosts,
    unattributedRequests: usage.unattributed_requests ?? 0,
    unattributed_requests: usage.unattributed_requests ?? 0,
    unattributedTokens: usage.unattributed_tokens ?? 0,
    unattributed_tokens: usage.unattributed_tokens ?? 0,
  };
  const {
    today: _t,
    last_7_days: _w,
    last_30_days: _m,
    all_time: _a,
    custom: _c,
    custom_range,
    custom_daily_trends,
    custom_hourly,
    daily_trends,
    today_hourly,
    ledger_snapshot: _ledgerSnapshot,
    environments: _summaryEnvironments,
    ...selectedSummary
  } = periodSummary as typeof periodSummary & { ledger_snapshot?: unknown };
  const safeDailyTrends = Array.isArray(daily_trends) ? daily_trends : [];
  const safeTodayHourly = Array.isArray(today_hourly) ? today_hourly : [];
  const days = periodInput === 'today' ? 1 : periodInput === '7d' ? 7 : periodInput === '30d' ? 30 : null;
  const selectedTrends =
    periodInput === 'custom'
      ? (Array.isArray(custom_daily_trends) ? custom_daily_trends : [])
      : (days ? safeDailyTrends.slice(-days) : safeDailyTrends);
  const selectedHourly =
    periodInput === 'custom'
      ? ((custom_range?.isSingleDay || custom_range?.useHourly) && Array.isArray(custom_hourly) ? custom_hourly : [])
      : (periodInput === 'today' ? safeTodayHourly : []);
  return {
    ok: true,
    period: typeof periodInput === 'string' ? periodInput : 'all',
    snapshotId: usage.snapshot_id,
    selectedAccountId,
    selected_account_id: selectedAccountId,
    availableAccounts,
    available_accounts: availableAccounts,
    selectedEnvironmentId,
    selected_environment_id: selectedEnvironmentId,
    availableEnvironments,
    available_environments: availableEnvironments,
    ...(environmentBreakdown ? { environmentBreakdown, environment_breakdown: environmentBreakdown } : {}),
    remoteSyncRevision,
    remote_sync_revision: remoteSyncRevision,
    ...(environments !== undefined ? { environments } : {}),
    ...(environmentsRevision !== undefined ? { environmentsRevision } : {}),
    ...(focusedEnvironmentId !== undefined ? { focusedEnvironmentId } : {}),
    offlineSshHosts,
    offline_ssh_hosts: offlineSshHosts,
    unattributedRequests: usage.unattributed_requests ?? 0,
    unattributed_requests: usage.unattributed_requests ?? 0,
    unattributedTokens: usage.unattributed_tokens ?? 0,
    unattributed_tokens: usage.unattributed_tokens ?? 0,
    summary: selectedSummary,
    byModel,
    models: byModel,
    byModelEffort,
    by_model_effort: byModelEffort,
    hasThinkingEffortVariants,
    has_thinking_effort_variants: hasThinkingEffortVariants,
    ...(periodInput === 'custom' && custom_range ? { customRange: custom_range, custom_range } : {}),
    dailyTrends: selectedTrends,
    todayHourly: selectedHourly,
  };
}

export function projectAllUsagePeriodSummaries(
  usage: TokenUsageSummary,
  environmentsSnapshot?: UsageProjectionEnvironmentsSnapshot
) {
  return {
    today: projectSingleUsagePeriod(usage, 'today', environmentsSnapshot),
    '7d': projectSingleUsagePeriod(usage, '7d', environmentsSnapshot),
    '30d': projectSingleUsagePeriod(usage, '30d', environmentsSnapshot),
    all: projectSingleUsagePeriod(usage, 'all', environmentsSnapshot),
  };
}

export function projectUsagePeriodSummary(
  usage: TokenUsageSummary,
  periodInput: unknown,
  options?: { includeAllPeriods?: boolean; environmentsSnapshot?: UsageProjectionEnvironmentsSnapshot }
) {
  const projected = projectSingleUsagePeriod(usage, periodInput, options?.environmentsSnapshot);
  const isUnfiltered =
    (usage.selected_account_id ?? 'all') === 'all' &&
    (usage.selected_environment_id ?? 'all') === 'all';
  if (options?.includeAllPeriods && isUnfiltered) {
    return {
      ...projected,
      periods: projectAllUsagePeriodSummaries(usage, options?.environmentsSnapshot),
    };
  }
  return projected;
}
