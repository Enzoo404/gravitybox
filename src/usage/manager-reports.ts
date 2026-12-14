import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { AnnualReportQueryOptions } from '../annual-report.js';
import { bt, getActiveLocale } from '../i18n.js';
import type { InsightsQueryOptions } from '../usage-insights.js';
import type { AvailableEnvironmentUsageOption } from '../usage-types.js';
import {
  awaitSharedInFlight,
  createAbortError,
  type AnnualReportWithScope,
  type InsightsReportWithScope,
  type UsageManagerHost,
} from './manager-types.js';

function registerInsightsSnapshot(
  host: UsageManagerHost,
  report: InsightsReportWithScope,
  scope: { range: string; accountId: string; environmentId: string; locale: string },
): InsightsReportWithScope {
  const now = Date.now();
  const ttlMs = 15 * 60_000;
  const existingId = typeof report.snapshot_id === 'string' && report.snapshot_id ? report.snapshot_id : '';
  if (existingId) {
    const existing = host.insightsSnapshotCache.get(existingId);
    if (existing && existing.expiresAt > now) {
      existing.expiresAt = now + ttlMs;
      return existing.report;
    }
  }
  const snapshotId = `ins_${randomBytes(12).toString('hex')}`;
  const stamped = { ...report, snapshot_id: snapshotId };
  for (const [k, v] of host.insightsSnapshotCache.entries()) {
    if (v.expiresAt <= now) host.insightsSnapshotCache.delete(k);
  }
  while (host.insightsSnapshotCache.size >= 16) {
    const oldest = host.insightsSnapshotCache.keys().next().value;
    if (oldest === undefined) break;
    host.insightsSnapshotCache.delete(oldest);
  }
  host.insightsSnapshotCache.set(snapshotId, {
    report: stamped,
    range: scope.range,
    accountId: scope.accountId,
    environmentId: scope.environmentId,
    locale: scope.locale,
    expiresAt: now + ttlMs,
  });
  return stamped;
}

function registerAnnualSnapshot(
  host: UsageManagerHost,
  report: AnnualReportWithScope,
  scope: { requestedYearKey: string; accountId: string; environmentId: string; locale: string },
): AnnualReportWithScope {
  const now = Date.now();
  const ttlMs = 15 * 60_000;
  const existingId = typeof report.snapshot_id === 'string' && report.snapshot_id ? report.snapshot_id : '';
  if (existingId) {
    const existing = host.annualSnapshotCache.get(existingId);
    if (existing && existing.expiresAt > now) {
      existing.expiresAt = now + ttlMs;
      return existing.report;
    }
  }
  const snapshotId = `ann_${randomBytes(12).toString('hex')}`;
  const stamped = { ...report, snapshot_id: snapshotId };
  const resolvedYearKey = stamped.is_all_time
    ? 'all_time'
    : stamped.is_rolling_365
      ? 'rolling_365'
      : String(stamped.year ?? '');
  for (const [k, v] of host.annualSnapshotCache.entries()) {
    if (v.expiresAt <= now) host.annualSnapshotCache.delete(k);
  }
  while (host.annualSnapshotCache.size >= 16) {
    const oldest = host.annualSnapshotCache.keys().next().value;
    if (oldest === undefined) break;
    host.annualSnapshotCache.delete(oldest);
  }
  host.annualSnapshotCache.set(snapshotId, {
    report: stamped,
    requestedYearKey: scope.requestedYearKey,
    resolvedYearKey,
    accountId: scope.accountId,
    environmentId: scope.environmentId,
    locale: scope.locale,
    expiresAt: now + ttlMs,
  });
  return stamped;
}

export function resolveInsightsSnapshot(
  host: UsageManagerHost,
  snapshotId: string,
  scope: { range: string; accountId: string; environmentId: string; locale?: string },
): InsightsReportWithScope | null {
  const entry = host.insightsSnapshotCache.get(snapshotId);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    host.insightsSnapshotCache.delete(snapshotId);
    return null;
  }
  if (
    entry.range !== scope.range ||
    entry.accountId !== scope.accountId ||
    entry.environmentId !== scope.environmentId ||
    (scope.locale !== undefined && entry.locale !== scope.locale)
  ) {
    return null;
  }
  return entry.report;
}

export function resolveAnnualSnapshot(
  host: UsageManagerHost,
  snapshotId: string,
  scope: { year?: AnnualReportQueryOptions['year']; accountId: string; environmentId: string; locale?: string },
): AnnualReportWithScope | null {
  const entry = host.annualSnapshotCache.get(snapshotId);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    host.annualSnapshotCache.delete(snapshotId);
    return null;
  }
  const yearMatches = scope.year === undefined
    ? (entry.requestedYearKey === '' || entry.resolvedYearKey === String(new Date().getFullYear()))
    : (String(scope.year) === entry.resolvedYearKey || String(scope.year) === entry.requestedYearKey);
  if (
    !yearMatches ||
    entry.accountId !== scope.accountId ||
    entry.environmentId !== scope.environmentId ||
    (scope.locale !== undefined && entry.locale !== scope.locale)
  ) {
    return null;
  }
  return entry.report;
}

export async function getInsightsSummary(
  host: UsageManagerHost,
  options: InsightsQueryOptions & { force?: boolean; signal?: AbortSignal } = {},
): Promise<InsightsReportWithScope> {
  if (options.signal?.aborted) throw createAbortError();
  const resolvedRange = options.range ?? '90d';
  const resolvedAccountId = options.accountId ?? 'all';
  const resolvedEnvId = options.environmentId ?? 'all';
  const resolvedLocale = options.locale ?? getActiveLocale();
  const resolvedEmail = host.resolveAccountEmailForFilter(resolvedAccountId, options.accountEmail);
  const preferredQuotaAccountId = resolvedAccountId === 'all'
    ? (options.preferredQuotaAccountId ?? host.currentAccountContext?.id ?? '').trim() || undefined
    : undefined;
  const preferredQuotaAccountEmail = resolvedAccountId === 'all'
    ? (options.preferredQuotaAccountEmail ?? host.currentAccountContext?.email ?? '').trim().toLowerCase() || undefined
    : undefined;
  const cacheable = options.force !== true && options.nowMs === undefined;
  const nowWallMs = Date.now();
  const nowMonoMs = performance.now();
  const contextKey = host.buildInsightsCacheContextKey();
  const cacheKey = host.buildReportCacheKey([
    resolvedRange,
    resolvedAccountId,
    resolvedEmail ?? '',
    preferredQuotaAccountId ?? '',
    preferredQuotaAccountEmail ?? '',
    resolvedEnvId,
    resolvedLocale,
    contextKey,
  ]);
  if (cacheable) {
    const hit = host.insightsReportCache.get(cacheKey);
    if (hit) {
      if (hit.expiresAt > nowWallMs && hit.monoExpiresAt > nowMonoMs && nowWallMs >= hit.cachedWallMs) {
        if (nowWallMs - hit.cachedWallMs < 30_000 || host.hasFreshLocalIngestionWindow(nowWallMs)) {
          return registerInsightsSnapshot(host, hit.data, {
            range: resolvedRange,
            accountId: resolvedAccountId,
            environmentId: resolvedEnvId,
            locale: resolvedLocale,
          });
        }
      } else {
        host.insightsReportCache.delete(cacheKey);
      }
    }
    const inFlight = host.insightsInFlight.get(cacheKey);
    if (inFlight && nowWallMs >= inFlight.startedWallMs) {
      return awaitSharedInFlight(inFlight, options.signal);
    }
  }

  const run = async (effectiveSignal?: AbortSignal): Promise<InsightsReportWithScope> => {
    if (effectiveSignal?.aborted) throw createAbortError();
    const freshness = await host.ensureFreshLedgerForReport(options.force === true, effectiveSignal);
    let availableAccounts = freshness.availableAccounts;
    let availableEnvironments = freshness.availableEnvironments;
    const liveScanDegraded = freshness.liveScanDegraded;
    if (effectiveSignal?.aborted) throw createAbortError();
    if (liveScanDegraded && (host.insightsReportCache.size > 0 || host.annualReportCache.size > 0)) {
      host.invalidateReportCachesForScanDegradation(false);
    }
    host.lastReportScanDegraded = liveScanDegraded;
    await host.ledgerSaveQueue.catch(() => {});
    if (effectiveSignal?.aborted) throw createAbortError();
    // D04/D20: Lock context & wall clock AFTER save queue drains and BEFORE dispatching worker query
    const queryWallStartMs = Date.now();
    const queryMonoStartMs = performance.now();
    const preQueryContextKey = host.buildInsightsCacheContextKey();
    const postScanEmail = host.resolveAccountEmailForFilter(resolvedAccountId, options.accountEmail);
    const postScanPrefId = resolvedAccountId === 'all'
      ? (options.preferredQuotaAccountId ?? host.currentAccountContext?.id ?? '').trim() || undefined
      : undefined;
    const postScanPrefEmail = resolvedAccountId === 'all'
      ? (options.preferredQuotaAccountEmail ?? host.currentAccountContext?.email ?? '').trim().toLowerCase() || undefined
      : undefined;
    const preQueryKey = host.buildReportCacheKey([
      resolvedRange,
      resolvedAccountId,
      postScanEmail ?? '',
      postScanPrefId ?? '',
      postScanPrefEmail ?? '',
      resolvedEnvId,
      resolvedLocale,
      preQueryContextKey,
    ]);
    // P2: If incremental local ingestion confirmed zero ledger/watermark changes, reuse the 5-minute watermarked cache immediately.
    if (cacheable && !liveScanDegraded) {
      const postScanHit = host.insightsReportCache.get(preQueryKey);
      if (postScanHit) {
        if (postScanHit.expiresAt > queryWallStartMs && postScanHit.monoExpiresAt > queryMonoStartMs && queryWallStartMs >= postScanHit.cachedWallMs) {
          return registerInsightsSnapshot(host, postScanHit.data, {
            range: resolvedRange,
            accountId: resolvedAccountId,
            environmentId: resolvedEnvId,
            locale: resolvedLocale,
          });
        }
        host.insightsReportCache.delete(preQueryKey);
      }
    }
    const rawReport = await host.ledger.queryInsights({
      range: resolvedRange,
      accountId: resolvedAccountId,
      ...(postScanEmail ? { accountEmail: postScanEmail } : {}),
      ...(postScanPrefId ? { preferredQuotaAccountId: postScanPrefId } : {}),
      ...(postScanPrefEmail ? { preferredQuotaAccountEmail: postScanPrefEmail } : {}),
      environmentId: resolvedEnvId,
      nowMs: options.nowMs ?? queryWallStartMs,
      locale: resolvedLocale,
      includeEnvironmentTotals: true,
      includeScopeRollup: true,
    }, effectiveSignal ? { signal: effectiveSignal } : undefined);
    const { _scope_rollup: scopeRollup, ...report } = rawReport;
    if (scopeRollup) {
      const built = host.buildScopeOptionsFromRollup(scopeRollup);
      availableAccounts = built.availableAccounts;
      availableEnvironments = built.availableEnvironments;
    }
    const breakdown = report.environment_breakdown;
    const scopedEnvironments: AvailableEnvironmentUsageOption[] | undefined = (() => {
      if (!availableEnvironments && !breakdown?.by_environment?.length) return availableEnvironments;
      const envMetrics = new Map<string, { total_tokens: number; request_count: number; kind: 'local' | 'ssh' }>();
      for (const item of breakdown?.by_environment ?? []) {
        envMetrics.set(item.id, {
          total_tokens: item.total_tokens,
          request_count: item.request_count,
          kind: item.kind,
        });
      }
      const totalWindowTokens = (breakdown?.local_tokens ?? 0) + (breakdown?.ssh_tokens ?? 0);
      const totalWindowReqs = (breakdown?.by_environment ?? []).reduce((sum, item) => sum + item.request_count, 0);
      const mapped: AvailableEnvironmentUsageOption[] = [];
      const seen = new Set<string>();
      for (const env of availableEnvironments ?? []) {
        const id = String(env.id ?? '').trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        if (id === 'all' || env.kind === 'all') {
          mapped.push({
            ...env,
            ...(breakdown ? { total_tokens: totalWindowTokens, request_count: totalWindowReqs } : {}),
          });
        } else if (breakdown) {
          const metric = envMetrics.get(id);
          mapped.push({
            ...env,
            total_tokens: metric?.total_tokens ?? 0,
            request_count: metric?.request_count ?? 0,
          });
        } else {
          mapped.push({ ...env });
        }
      }
      for (const [id, metric] of envMetrics.entries()) {
        if (seen.has(id)) continue;
        seen.add(id);
        mapped.push({
          id,
          kind: metric.kind,
          label: metric.kind === 'local' ? bt('usage.env.local') : id,
          online: metric.kind === 'local',
          total_tokens: metric.total_tokens,
          request_count: metric.request_count,
        });
      }
      return mapped;
    })();
    const publicBreakdown = breakdown
      ? {
          local_tokens: breakdown.local_tokens,
          ssh_tokens: breakdown.ssh_tokens,
          local_usd: breakdown.local_usd,
          ssh_usd: breakdown.ssh_usd,
          local_share_pct: breakdown.local_share_pct,
          ssh_share_pct: breakdown.ssh_share_pct,
          has_ssh_data: breakdown.has_ssh_data,
          offline_ssh_hosts: breakdown.offline_ssh_hosts,
        }
      : undefined;
    const result = registerInsightsSnapshot(
      host,
      {
        ...report,
        data_availability: !liveScanDegraded
          ? 'complete'
          : report.meta.total_requests > 0
            ? 'historical_only'
            : 'unavailable',
        ...(publicBreakdown ? { environment_breakdown: publicBreakdown } : {}),
        ...(availableAccounts ? { available_accounts: availableAccounts } : {}),
        ...(scopedEnvironments ? { available_environments: scopedEnvironments } : {}),
      },
      {
        range: resolvedRange,
        accountId: resolvedAccountId,
        environmentId: resolvedEnvId,
        locale: resolvedLocale,
      },
    );
    const finishedWallMs = Date.now();
    if (
      cacheable &&
      !liveScanDegraded &&
      finishedWallMs >= queryWallStartMs &&
      host.buildInsightsCacheContextKey() === preQueryContextKey
    ) {
      if (host.insightsReportCache.size > 24) host.insightsReportCache.clear();
      host.insightsReportCache.set(preQueryKey, {
        data: result,
        expiresAt: finishedWallMs + 300_000,
        monoExpiresAt: performance.now() + 300_000,
        cachedWallMs: Math.max(queryWallStartMs, finishedWallMs),
      });
    }
    return result;
  };

  if (!cacheable) {
    return run(options.signal);
  }
  const controller = new AbortController();
  const entry = {
    startedWallMs: nowWallMs,
    controller,
    waiters: 0,
    promise: null as unknown as Promise<InsightsReportWithScope>,
  };
  entry.promise = run(controller.signal).finally(() => {
    if (host.insightsInFlight.get(cacheKey) === entry) {
      host.insightsInFlight.delete(cacheKey);
    }
  });
  void entry.promise.catch(() => {});
  host.insightsInFlight.set(cacheKey, entry);
  return awaitSharedInFlight(entry, options.signal);
}

export async function getAnnualReport(
  host: UsageManagerHost,
  options: AnnualReportQueryOptions & { force?: boolean; signal?: AbortSignal } = {},
): Promise<AnnualReportWithScope> {
  if (options.signal?.aborted) throw createAbortError();
  const resolvedAccountId = options.accountId ?? 'all';
  const resolvedEnvId = options.environmentId ?? 'all';
  const resolvedLocale = options.locale ?? getActiveLocale();
  const resolvedEmail = host.resolveAccountEmailForFilter(resolvedAccountId, options.accountEmail);
  const cacheable = options.force !== true && options.nowMs === undefined;
  const nowWallMs = Date.now();
  const nowMonoMs = performance.now();
  // P1-13: Annual report never consumes quota_cycle_snapshots; exclude quotaSnapshotRevision from its cache key
  const contextKey = host.buildInsightsCacheContextKey({ includeQuotaRevision: false });
  const requestedYearKey = String(options.year ?? '');
  const cacheKey = host.buildReportCacheKey([requestedYearKey, resolvedAccountId, resolvedEmail ?? '', resolvedEnvId, resolvedLocale, contextKey]);
  if (cacheable) {
    const hit = host.annualReportCache.get(cacheKey);
    if (hit) {
      if (hit.expiresAt > nowWallMs && hit.monoExpiresAt > nowMonoMs && nowWallMs >= hit.cachedWallMs) {
        if (nowWallMs - hit.cachedWallMs < 30_000 || host.hasFreshLocalIngestionWindow(nowWallMs)) {
          return registerAnnualSnapshot(host, hit.data, {
            requestedYearKey,
            accountId: resolvedAccountId,
            environmentId: resolvedEnvId,
            locale: resolvedLocale,
          });
        }
      } else {
        host.annualReportCache.delete(cacheKey);
      }
    }
    const inFlight = host.annualReportInFlight.get(cacheKey);
    if (inFlight && nowWallMs >= inFlight.startedWallMs) {
      return awaitSharedInFlight(inFlight, options.signal);
    }
  }

  const run = async (effectiveSignal?: AbortSignal): Promise<AnnualReportWithScope> => {
    if (effectiveSignal?.aborted) throw createAbortError();
    const freshness = await host.ensureFreshLedgerForReport(options.force === true, effectiveSignal);
    let availableAccounts = freshness.availableAccounts;
    let availableEnvironments = freshness.availableEnvironments;
    const liveScanDegraded = freshness.liveScanDegraded;
    if (effectiveSignal?.aborted) throw createAbortError();
    if (liveScanDegraded && (host.insightsReportCache.size > 0 || host.annualReportCache.size > 0)) {
      host.invalidateReportCachesForScanDegradation(false);
    }
    host.lastReportScanDegraded = liveScanDegraded;
    await host.ledgerSaveQueue.catch(() => {});
    if (effectiveSignal?.aborted) throw createAbortError();
    const queryWallStartMs = Date.now();
    const queryMonoStartMs = performance.now();
    const preQueryContextKey = host.buildInsightsCacheContextKey({ includeQuotaRevision: false });
    const postScanEmail = host.resolveAccountEmailForFilter(resolvedAccountId, options.accountEmail);
    const preQueryKey = host.buildReportCacheKey([requestedYearKey, resolvedAccountId, postScanEmail ?? '', resolvedEnvId, resolvedLocale, preQueryContextKey]);
    // P2: If incremental local ingestion confirmed zero ledger/watermark changes, reuse the 5-minute watermarked cache immediately.
    if (cacheable && !liveScanDegraded) {
      const postScanHit = host.annualReportCache.get(preQueryKey);
      if (postScanHit) {
        if (postScanHit.expiresAt > queryWallStartMs && postScanHit.monoExpiresAt > queryMonoStartMs && queryWallStartMs >= postScanHit.cachedWallMs) {
          return registerAnnualSnapshot(host, postScanHit.data, {
            requestedYearKey,
            accountId: resolvedAccountId,
            environmentId: resolvedEnvId,
            locale: resolvedLocale,
          });
        }
        host.annualReportCache.delete(preQueryKey);
      }
    }
    const rawReport = await host.ledger.queryAnnualReport({
      year: options.year,
      accountId: resolvedAccountId,
      ...(postScanEmail ? { accountEmail: postScanEmail } : {}),
      environmentId: resolvedEnvId,
      nowMs: options.nowMs ?? queryWallStartMs,
      locale: resolvedLocale,
      includeScopeRollup: true,
    }, effectiveSignal ? { signal: effectiveSignal } : undefined);
    const { _scope_rollup: scopeRollup, ...report } = rawReport;
    if (scopeRollup) {
      const built = host.buildScopeOptionsFromRollup(scopeRollup);
      availableAccounts = built.availableAccounts;
      availableEnvironments = built.availableEnvironments;
    }
    const result = registerAnnualSnapshot(
      host,
      {
        ...report,
        data_availability: !liveScanDegraded
          ? 'complete'
          : report.has_data
            ? 'historical_only'
            : 'unavailable',
        ...(availableAccounts ? { available_accounts: availableAccounts } : {}),
        ...(availableEnvironments ? { available_environments: availableEnvironments } : {}),
      },
      {
        requestedYearKey,
        accountId: resolvedAccountId,
        environmentId: resolvedEnvId,
        locale: resolvedLocale,
      },
    );
    const finishedWallMs = Date.now();
    if (
      cacheable &&
      !liveScanDegraded &&
      finishedWallMs >= queryWallStartMs &&
      host.buildInsightsCacheContextKey({ includeQuotaRevision: false }) === preQueryContextKey
    ) {
      if (host.annualReportCache.size > 16) host.annualReportCache.clear();
      host.annualReportCache.set(preQueryKey, {
        data: result,
        expiresAt: finishedWallMs + 300_000,
        monoExpiresAt: performance.now() + 300_000,
        cachedWallMs: Math.max(queryWallStartMs, finishedWallMs),
      });
    }
    return result;
  };

  if (!cacheable) {
    return run(options.signal);
  }
  const controller = new AbortController();
  const entry = {
    startedWallMs: nowWallMs,
    controller,
    waiters: 0,
    promise: null as unknown as Promise<AnnualReportWithScope>,
  };
  entry.promise = run(controller.signal).finally(() => {
    if (host.annualReportInFlight.get(cacheKey) === entry) {
      host.annualReportInFlight.delete(cacheKey);
    }
  });
  void entry.promise.catch(() => {});
  host.annualReportInFlight.set(cacheKey, entry);
  return awaitSharedInFlight(entry, options.signal);
}
