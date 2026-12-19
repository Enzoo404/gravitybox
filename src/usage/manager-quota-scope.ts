import { existsSync } from 'node:fs';
import { bt } from '../i18n.js';
import { getModelMappingEpoch } from '../model-catalog.js';
import {
  extractQuotaCycleSnapshots,
  type QuotaCycleObservationInput,
  type QuotaCycleSnapshotInput,
  type QuotaCycleSnapshotQueryOptions,
  type QuotaCycleSnapshotRow,
} from '../quota-cycle-snapshots.js';
import {
  buildAvailableEnvironments,
  formatLocalDate,
  type EnvAggregateCounters,
} from '../usage-aggregate.js';
import type { LedgerScopeRollup } from '../usage-insights.js';
import type {
  AvailableAccountUsageOption,
  AvailableEnvironmentUsageOption,
  TokenUsageSummary,
} from '../usage-types.js';
import {
  awaitSharedInFlight,
  createAbortError,
  type QuotaSnapshotDedupEntry,
  type ReportFreshnessResult,
  type UsageManagerHost,
} from './manager-types.js';

/**
 * 静默记录单次实时配额周期快照至本地 SQLite (`quota_cycle_snapshots`)。
 * 仅被动消费已有新鲜 live 配额观测，带内存去重节流且异常静默隔离，绝不影响主流程。
 */
export async function recordQuotaCycleObservation(
  host: UsageManagerHost,
  input: QuotaCycleObservationInput,
): Promise<{ recorded: number; skipped: number }> {
  if (host.ledgerCorrupt) return { recorded: 0, skipped: 0 };
  let candidates: QuotaCycleSnapshotInput[];
  try {
    candidates = extractQuotaCycleSnapshots(input);
  } catch {
    return { recorded: 0, skipped: 0 };
  }
  if (candidates.length === 0) return { recorded: 0, skipped: 0 };

  const nowMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) && input.nowMs > 0
    ? input.nowMs
    : Date.now();
  const HEARTBEAT_MS = 10 * 60_000;
  const toPersist: QuotaCycleSnapshotInput[] = [];
  const appliedEntries: Array<[string, QuotaSnapshotDedupEntry, number]> = [];

  for (const item of candidates) {
    const prev = host.quotaSnapshotDedupCache.get(item.snapshot_key);
    const shouldPersist = !prev
      || item.remaining_pct < prev.minRemainingPct - 0.005
      || Math.abs(item.remaining_pct - prev.latestRemainingPct) >= 0.01
      || (item.subscription_tier !== '' && item.subscription_tier !== prev.subscriptionTier)
      || (item.account_id !== '' && item.account_id !== prev.accountId)
      || (nowMs - prev.lastPersistedAtMs >= HEARTBEAT_MS);
    if (!shouldPersist) continue;

    const nextEntry: QuotaSnapshotDedupEntry = {
      minRemainingPct: prev ? Math.min(prev.minRemainingPct, item.remaining_pct) : item.remaining_pct,
      latestRemainingPct: item.remaining_pct,
      subscriptionTier: item.subscription_tier || prev?.subscriptionTier || '',
      accountId: item.account_id || prev?.accountId || '',
      lastPersistedAtMs: nowMs,
    };
    appliedEntries.push([item.snapshot_key, nextEntry, item.remaining_pct]);
    host.quotaSnapshotDedupCache.set(item.snapshot_key, nextEntry);
    toPersist.push(item);
  }

  if (host.quotaSnapshotDedupCache.size > 2000) {
    let toDelete = host.quotaSnapshotDedupCache.size - 1000;
    for (const key of host.quotaSnapshotDedupCache.keys()) {
      host.quotaSnapshotDedupCache.delete(key);
      if (--toDelete <= 0) break;
    }
  }

  const skipped = candidates.length - toPersist.length;
  if (toPersist.length === 0) return { recorded: 0, skipped };

  const runWrite = async () => {
    const res = await host.ledger.recordQuotaCycleSnapshots(toPersist);
    return res.recorded;
  };
  const queued = host.ledgerSaveQueue.catch(() => {}).then(runWrite);
  host.ledgerSaveQueue = queued.catch(() => {});
  try {
    const recorded = await queued;
    if (recorded > 0) {
      host.quotaSnapshotRevision += 1;
      host.insightsReportCache.clear();
    }
    for (const [key, entry, rawRemainingPct] of appliedEntries) {
      const committedPrev = host.committedQuotaSnapshotCache.get(key);
      // R3-P2-01: Derive committed minRemainingPct strictly from committedPrev and this batch's
      // raw observation so an earlier failed optimistic write can never pollute the committed cache.
      const committedNext: QuotaSnapshotDedupEntry = {
        minRemainingPct: committedPrev ? Math.min(committedPrev.minRemainingPct, rawRemainingPct) : rawRemainingPct,
        latestRemainingPct: rawRemainingPct,
        subscriptionTier: entry.subscriptionTier || committedPrev?.subscriptionTier || '',
        accountId: entry.accountId || committedPrev?.accountId || '',
        lastPersistedAtMs: entry.lastPersistedAtMs,
      };
      host.committedQuotaSnapshotCache.set(key, committedNext);
      if (host.quotaSnapshotDedupCache.get(key) === entry) {
        host.quotaSnapshotDedupCache.set(key, committedNext);
      }
    }
    if (host.committedQuotaSnapshotCache.size > 2000) {
      let toDelete = host.committedQuotaSnapshotCache.size - 1000;
      for (const key of host.committedQuotaSnapshotCache.keys()) {
        host.committedQuotaSnapshotCache.delete(key);
        if (--toDelete <= 0) break;
      }
    }
    return { recorded, skipped };
  } catch (error) {
    host.lastQuotaSnapshotError = error instanceof Error ? error.message : String(error);
    for (const [key, nextEntry] of appliedEntries) {
      if (host.quotaSnapshotDedupCache.get(key) !== nextEntry) continue;
      const committed = host.committedQuotaSnapshotCache.get(key);
      if (committed) host.quotaSnapshotDedupCache.set(key, committed);
      else host.quotaSnapshotDedupCache.delete(key);
    }
    return { recorded: 0, skipped };
  }
}

export function getReportHealthDiagnostics(
  host: UsageManagerHost,
): { lastReportScanDegraded: boolean; lastQuotaSnapshotError: string | null } {
  return {
    lastReportScanDegraded: host.lastReportScanDegraded,
    lastQuotaSnapshotError: host.lastQuotaSnapshotError,
  };
}

export async function getQuotaCycleSnapshots(
  host: UsageManagerHost,
  options?: QuotaCycleSnapshotQueryOptions,
): Promise<QuotaCycleSnapshotRow[]> {
  try {
    return await host.ledger.loadQuotaCycleSnapshots(options);
  } catch (error) {
    host.lastQuotaSnapshotError = error instanceof Error ? error.message : String(error);
    return [];
  }
}

function isKnownAccountEmailConflicting(host: UsageManagerHost, emailLower: string): boolean {
  const cleanEmail = emailLower.trim().toLowerCase();
  if (!cleanEmail) return false;
  const distinctIds = new Set<string>();
  for (const acc of host.knownAccounts) {
    const aid = typeof acc.id === 'string' ? acc.id.trim() : '';
    const em = typeof acc.email === 'string' ? acc.email.trim().toLowerCase() : '';
    if (aid && !aid.includes('@') && em === cleanEmail) {
      distinctIds.add(aid);
      if (distinctIds.size > 1) return true;
    }
  }
  return false;
}

export function resolveAccountEmailForFilter(
  host: UsageManagerHost,
  accountId?: string,
  explicitEmail?: string,
): string | undefined {
  const raw = typeof accountId === 'string' ? accountId.trim() : '';
  if (!raw || raw === 'all' || raw === 'unattributed') return undefined;
  if (raw.includes('@')) return raw.toLowerCase();
  const candidate = (typeof explicitEmail === 'string' && explicitEmail.trim())
    ? explicitEmail.trim().toLowerCase()
    : (() => {
        for (const acc of host.knownAccounts) {
          if (acc.id === raw && acc.email) return acc.email.trim().toLowerCase();
        }
        return undefined;
      })();
  if (!candidate) return undefined;
  // R3-P0-1: If configured knownAccounts already bind multiple distinct explicit IDs to the same email
  // (or bind another explicit ID different from `raw` to `candidate`), do not allow email-only backfill.
  const distinctIds = new Set<string>([raw]);
  for (const acc of host.knownAccounts) {
    const aid = typeof acc.id === 'string' ? acc.id.trim() : '';
    const em = typeof acc.email === 'string' ? acc.email.trim().toLowerCase() : '';
    if (aid && !aid.includes('@') && em === candidate) {
      distinctIds.add(aid);
      if (distinctIds.size > 1) return undefined;
    }
  }
  if (isKnownAccountEmailConflicting(host, candidate)) return undefined;
  return candidate;
}

export function buildInsightsCacheContextKey(
  host: UsageManagerHost,
  options?: { includeQuotaRevision?: boolean },
): string {
  const nowDate = new Date();
  const todayDate = formatLocalDate(nowDate);
  const tzOffset = nowDate.getTimezoneOffset();
  const tzName = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    } catch {
      return '';
    }
  })();
  const pricingRev = host.getPricingRevision(Math.floor(nowDate.getTime() / 1000));
  const catalogEpoch = getModelMappingEpoch();
  const inst = host.loadedLedgerInstanceId || '';
  const includeQuota = options?.includeQuotaRevision !== false;
  return `${todayDate}|tz:${tzOffset}|tzName:${tzName}|inst:${inst}|seq:${host.loadedLedgerMaxSeq}|rr:${host.loadedLedgerRateRevision}${includeQuota ? `|qr:${host.quotaSnapshotRevision}` : ''}|deg:${host.reportScanDegradedEpoch}|ep:${catalogEpoch}|pr:${pricingRev}`;
}

export function invalidateReportCachesForScanDegradation(
  host: UsageManagerHost,
  clearSummaryCache = false,
): void {
  host.reportScanDegradedEpoch++;
  host.insightsReportCache.clear();
  host.annualReportCache.clear();
  if (clearSummaryCache) {
    host.cachedSummariesByAccount.clear();
  }
}

export function isSummaryLiveScanDegraded(
  host: UsageManagerHost,
  summary: TokenUsageSummary,
): boolean {
  if (summary.availability === 'unavailable' || summary.availability === 'cached') {
    return true;
  }
  if ((summary.failed_databases_count ?? 0) > 0 || (summary.skipped_large_records ?? 0) > 0) {
    return true;
  }
  if (
    summary.databases_discovered !== undefined &&
    summary.databases_scanned !== undefined &&
    summary.databases_discovered > summary.databases_scanned
  ) {
    return true;
  }
  if (host.ledgerUnavailable || host.ledgerCorrupt || host.archivedUnavailable) {
    return true;
  }
  const warningCodes = summary.pricing_warning_codes ?? [];
  if (warningCodes.some((code) => code === 'ledger_save_failed' || code === 'ledger_unreadable' || code === 'archive_unreadable')) {
    return true;
  }
  const hasErrorFlag = summary.has_error === true || summary.hasError === true;
  if (hasErrorFlag && (summary.unknown_time_records ?? 0) === 0) {
    return true;
  }
  return false;
}

export interface AccountScopeRollupEntry {
  account_id?: string | null;
  account_email?: string | null;
  account_email_lower?: string | null;
  total_tokens: number;
  request_count?: number;
}

export function accumulateAccountScopeOptions<T extends AccountScopeRollupEntry>(
  host: UsageManagerHost,
  entries: ReadonlyArray<T>,
  onEntry?: (entry: T) => void,
): {
  accountMap: Map<string, AvailableAccountUsageOption>;
  conflictingEmails: Set<string>;
  unattributedRequests: number;
  unattributedTokens: number;
} {
  const accountMap = new Map<string, AvailableAccountUsageOption>();
  accountMap.set('all', { id: 'all', label: bt('usage.all_accounts'), type: 'all', total_tokens: 0, request_count: 0 });
  for (const acc of host.knownAccounts) {
    const key = acc.id || acc.email;
    if (!key || accountMap.has(key)) continue;
    accountMap.set(key, {
      id: key,
      label: acc.email || acc.name || key,
      email: acc.email,
      name: acc.name,
      type: 'account',
      total_tokens: 0,
      request_count: 0,
    });
  }
  if (host.currentAccountContext?.id || host.currentAccountContext?.email) {
    const curId = host.currentAccountContext.id || host.currentAccountContext.email!;
    const curEmail = host.currentAccountContext.email;
    let alreadyExists = false;
    for (const [k, opt] of accountMap.entries()) {
      if (k === 'all') continue;
      if (k === curId || (curEmail && opt.email && opt.email.toLowerCase() === curEmail.toLowerCase())) {
        alreadyExists = true;
        break;
      }
    }
    if (!alreadyExists) {
      accountMap.set(curId, {
        id: curId,
        label: curEmail || curId,
        email: curEmail,
        type: 'account',
        total_tokens: 0,
        request_count: 0,
      });
    }
  }

  const emailIds = new Map<string, Set<string>>();
  const noteEmailId = (rawId: unknown, rawEmail: unknown) => {
    const aid = typeof rawId === 'string' ? rawId.trim() : '';
    const em = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
    if (!aid || !em || aid === 'all' || aid === 'unattributed' || aid.includes('@')) return;
    let set = emailIds.get(em);
    if (!set) {
      set = new Set();
      emailIds.set(em, set);
    }
    set.add(aid);
  };
  for (const acc of host.knownAccounts) {
    noteEmailId(acc.id, acc.email);
  }
  for (const entry of entries) {
    noteEmailId(entry.account_id, entry.account_email ?? entry.account_email_lower);
  }
  const conflictingEmails = new Set<string>();
  for (const [em, ids] of emailIds.entries()) {
    if (ids.size > 1) conflictingEmails.add(em);
  }
  const emailToAccountKey = new Map<string, string>();
  for (const [k, opt] of accountMap.entries()) {
    if (k !== 'all' && opt.email) {
      const em = opt.email.toLowerCase();
      if (!conflictingEmails.has(em) && !emailToAccountKey.has(em)) {
        emailToAccountKey.set(em, k);
      }
    }
  }

  let unattributedRequests = 0;
  let unattributedTokens = 0;
  const allOpt = accountMap.get('all')!;
  for (const entry of entries) {
    onEntry?.(entry);
    const reqCount = entry.request_count ?? 1;
    allOpt.total_tokens = (allOpt.total_tokens ?? 0) + entry.total_tokens;
    allOpt.request_count = (allOpt.request_count ?? 0) + reqCount;

    const rawEmail = entry.account_email ?? entry.account_email_lower ?? '';
    if (!entry.account_id && !rawEmail) {
      unattributedRequests += reqCount;
      unattributedTokens += entry.total_tokens;
      continue;
    }

    const evAccId = typeof entry.account_id === 'string' ? entry.account_id.trim() : '';
    const evEmailLower = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
    let targetKey: string | null = null;
    if (evAccId) {
      targetKey = accountMap.has(evAccId) ? evAccId : null;
    } else if (evEmailLower && !conflictingEmails.has(evEmailLower)) {
      targetKey = emailToAccountKey.get(evEmailLower) ?? null;
    }
    if (!targetKey) {
      const newKey = evAccId || rawEmail;
      const label = rawEmail || evAccId;
      if (!accountMap.has(newKey)) {
        accountMap.set(newKey, {
          id: newKey,
          label,
          email: rawEmail || undefined,
          type: 'account',
          total_tokens: 0,
          request_count: 0,
        });
      }
      if (evEmailLower && !conflictingEmails.has(evEmailLower) && !emailToAccountKey.has(evEmailLower)) {
        emailToAccountKey.set(evEmailLower, newKey);
      }
      targetKey = newKey;
    }
    const target = accountMap.get(targetKey)!;
    target.total_tokens = (target.total_tokens ?? 0) + entry.total_tokens;
    target.request_count = (target.request_count ?? 0) + reqCount;
  }

  return { accountMap, conflictingEmails, unattributedRequests, unattributedTokens };
}

export function buildScopeOptionsFromRollup(
  host: UsageManagerHost,
  rollup: LedgerScopeRollup,
): {
  availableAccounts: AvailableAccountUsageOption[];
  availableEnvironments: AvailableEnvironmentUsageOption[];
} {
  const { accountMap } = accumulateAccountScopeOptions(host, rollup.accounts);

  const envStats = new Map<string, EnvAggregateCounters>();
  const allSshEnvsSeen = new Map<string, string>();
  for (const row of rollup.environments) {
    const key = row.env_kind === 'ssh' ? row.env_id : 'local';
    if (!key) continue;
    if (row.env_kind === 'ssh') {
      if (!allSshEnvsSeen.has(key) || (row.env_label && allSshEnvsSeen.get(key) === key)) {
        allSshEnvsSeen.set(key, row.env_label || key);
      }
    }
    const existing = envStats.get(key);
    if (existing) {
      existing.totalTokens += row.total_tokens;
      existing.requestCount += row.request_count;
      if (!existing.hostLabel && row.env_label) existing.hostLabel = row.env_label;
    } else {
      envStats.set(key, {
        kind: row.env_kind,
        hostLabel: row.env_label || (row.env_kind === 'ssh' ? key : ''),
        totalTokens: row.total_tokens,
        requestCount: row.request_count,
        estimatedUsd: 0,
      });
    }
  }
  const { availableEnvironments } = buildAvailableEnvironments(
    envStats,
    allSshEnvsSeen,
    host.onlineRemoteEnvironments,
  );
  return {
    availableAccounts: [...accountMap.values()],
    availableEnvironments,
  };
}

export function hasFreshLocalIngestionWindow(host: UsageManagerHost, nowMs: number): boolean {
  const freshSummary = host.cachedSummariesByAccount.get(host.getSummaryCacheKey('all', 'all'));
  if (freshSummary && freshSummary.expiresAt > nowMs && !host.isSummaryLiveScanDegraded(freshSummary.data)) {
    return true;
  }
  return Boolean(
    host.largeLedger &&
    host.largeLedgerBaselinePresent &&
    !host.ledgerUnavailable &&
    host.lastLargeLedgerScanMeta &&
    host.lastLargeLedgerScanMeta.failedDatabasesCount === 0 &&
    host.lastLargeLedgerScanMeta.skippedLargeRecords === 0 &&
    (nowMs - host.lastLargeLedgerScanAtMs) < 30_000,
  );
}

export async function ensureFreshLedgerForReport(
  host: UsageManagerHost,
  force: boolean,
  effectiveSignal?: AbortSignal,
): Promise<ReportFreshnessResult> {
  const allSummaryKey = host.getSummaryCacheKey('all', 'all');
  const freshSummary = !force ? host.cachedSummariesByAccount.get(allSummaryKey) : undefined;
  if (freshSummary && freshSummary.expiresAt > Date.now()) {
    return {
      availableAccounts: freshSummary.data.available_accounts,
      availableEnvironments: freshSummary.data.available_environments,
      liveScanDegraded: host.isSummaryLiveScanDegraded(freshSummary.data),
    };
  }
  try {
    while (host.pricingMutation) {
      await host.pricingMutation.catch(() => {});
      if (effectiveSignal?.aborted) throw createAbortError();
    }
    if (!host.usageLedgerLoaded && host.ledger?.path && existsSync(host.ledger.path)) {
      await host.loadUsageLedger().catch(() => {});
      if (effectiveSignal?.aborted) throw createAbortError();
    }
    const existingSummaryInFlight = host.inFlightByKey.get(allSummaryKey);
    const summary = existingSummaryInFlight && (!force || existingSummaryInFlight.forced)
      ? await awaitSharedInFlight(existingSummaryInFlight, effectiveSignal)
      : (host.largeLedger && !host.ledgerUnavailable)
        ? await host.collectUsage(force, undefined, undefined, undefined, effectiveSignal, true)
        : await host.getUsageSummary(force, undefined, undefined, undefined, effectiveSignal);
    const liveScanDegraded = host.isSummaryLiveScanDegraded(summary);
    if (liveScanDegraded) {
      host.invalidateReportCachesForScanDegradation(false);
    }
    return {
      availableAccounts: summary.available_accounts,
      availableEnvironments: summary.available_environments,
      liveScanDegraded,
    };
  } catch (err) {
    if ((err as Error)?.name === 'AbortError' || effectiveSignal?.aborted) throw err;
    // 即使本机实时扫描暂不可用，仍允许基于已持久化 SQLite 账本只读出报告；但不写入成功缓存并立即失效旧成功缓存
    host.invalidateReportCachesForScanDegradation(true);
    return {
      availableAccounts: undefined,
      availableEnvironments: undefined,
      liveScanDegraded: true,
    };
  }
}
