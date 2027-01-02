import { join } from 'node:path';
import { bt } from '../i18n.js';
import type { CustomDateRange } from '../usage-types.js';
import type { LedgerSnapshot } from './aggregate-env-pricing.js';
import { createAbortError, type UsageManagerHost, type UsageSnapshotEntry } from './manager-types.js';

export interface ResolvedUsageSnapshotPageScope {
  snapshot: UsageSnapshotEntry;
  effectiveCustomRange?: CustomDateRange;
  ledgerEffectiveSnapshot?: LedgerSnapshot;
  ledgerEffectiveEnvironmentId: string;
  ledgerTargetEmail?: string;
  summariesDbPath?: string;
  rollbackTempPin(): void;
}

/**
 * Shared fail-closed snapshot, customRange, account/environment scope validation,
 * and temporary pin-lifecycle guard for `getUsageEvents` and `getUsageConversations`.
 */
export async function resolveUsageSnapshotPageScope(params: {
  host: UsageManagerHost;
  period: string;
  snapshotId?: string;
  pin: boolean;
  force: boolean;
  accountId?: string;
  environmentId?: string;
  customRange?: CustomDateRange;
  signal?: AbortSignal;
  includeSummariesDbPath: boolean;
}): Promise<ResolvedUsageSnapshotPageScope> {
  const {
    host,
    period,
    snapshotId,
    pin,
    force,
    accountId,
    environmentId,
    customRange,
    signal,
    includeSummariesDbPath,
  } = params;
  if (signal?.aborted) throw createAbortError();
  if (period === 'custom' && !snapshotId && !customRange) {
    throw Error(bt('usage.err.custom_range_required', undefined, 'Custom date range is required'));
  }
  const inheritedCustomRange =
    period === 'custom' && !customRange && snapshotId
      ? (host.snapshots.get(snapshotId)?.ledger?.customRange ?? host.snapshots.get(snapshotId)?.summary.custom_range)
      : undefined;
  const resolvedCustomRange = period === 'custom' ? (customRange ?? inheritedCustomRange) : undefined;
  if (period === 'custom' && force && !resolvedCustomRange) {
    throw Error(bt('usage.err.custom_range_required', undefined, 'Custom date range is required'));
  }
  const accKey = accountId || 'all';
  const envKey = environmentId || 'all';
  const cacheKey = host.getSummaryCacheKey(accKey, envKey, resolvedCustomRange);
  if (!snapshotId || force) {
    await host.getUsageSummary(force, accountId, environmentId, resolvedCustomRange, signal);
  }
  let snapshot =
    !force && snapshotId
      ? host.snapshots.get(snapshotId)
      : host.snapshots.get(host.cachedSummariesByAccount.get(cacheKey)?.data.snapshot_id ?? '');
  if (!snapshotId && (!snapshot || snapshot.expires < Date.now())) {
    const refreshed = await host.getUsageSummary(true, accountId, environmentId, resolvedCustomRange, signal);
    snapshot = host.snapshots.get(refreshed.snapshot_id ?? '');
  }
  if (!snapshot || snapshot.expires < Date.now()) {
    throw Error(bt('usage.err.snapshot_expired'));
  }
  const effectiveCustomRange =
    period === 'custom'
      ? (resolvedCustomRange ?? snapshot.ledger?.customRange ?? snapshot.summary.custom_range)
      : undefined;
  if (period === 'custom' && !effectiveCustomRange) {
    throw Error(bt('usage.err.custom_range_required', undefined, 'Custom date range is required'));
  }

  let ledgerEffectiveSnapshot = snapshot.ledger;
  let ledgerEffectiveEnvironmentId = environmentId || 'all';
  let ledgerTargetEmail: string | undefined;
  if (snapshot.ledger) {
    const snapshotAccountId = snapshot.ledger.accountId ?? 'all';
    if (accountId && snapshotAccountId !== 'all' && accountId !== snapshotAccountId) {
      throw Error(bt('usage.err.snapshot_account_mismatch'));
    }
    const snapshotEnvId = snapshot.ledger.environmentId ?? 'all';
    if (environmentId && snapshotEnvId !== 'all' && environmentId !== snapshotEnvId) {
      throw Error(bt('usage.err.snapshot_account_mismatch'));
    }
    const effectiveAccountId = accountId || snapshotAccountId;
    ledgerEffectiveEnvironmentId = environmentId || snapshotEnvId;
    ledgerTargetEmail =
      snapshot.ledger.pinnedKnownAccounts !== undefined
        ? snapshot.ledger.pinnedKnownAccounts.find((account) => account.id === effectiveAccountId)?.email
        : host.knownAccounts.find((account) => account.id === effectiveAccountId)?.email;
    ledgerEffectiveSnapshot =
      effectiveAccountId === snapshotAccountId && ledgerEffectiveEnvironmentId === snapshotEnvId
        ? snapshot.ledger
        : {
            ...snapshot.ledger,
            ...(effectiveAccountId !== snapshotAccountId ? { resolvedAccountEmail: undefined } : {}),
            accountId: effectiveAccountId,
            environmentId: ledgerEffectiveEnvironmentId,
          };
  }

  const prevExpires = snapshot.expires;
  const pinnedHere = Boolean(pin);
  if (pinnedHere) {
    snapshot.pins++;
  }
  const rollbackTempPin = () => {
    if (!pinnedHere) return;
    snapshot.pins = Math.max(0, snapshot.pins - 1);
    if (snapshot.pins === 0) {
      snapshot.expires = prevExpires;
    }
  };
  const summariesDbPath =
    includeSummariesDbPath && typeof host.geminiDir === 'string' && host.geminiDir.trim()
      ? join(host.geminiDir, 'antigravity', 'conversation_summaries.db')
      : undefined;

  return {
    snapshot,
    ...(effectiveCustomRange ? { effectiveCustomRange } : {}),
    ...(ledgerEffectiveSnapshot ? { ledgerEffectiveSnapshot } : {}),
    ledgerEffectiveEnvironmentId,
    ...(ledgerTargetEmail !== undefined ? { ledgerTargetEmail } : {}),
    ...(summariesDbPath ? { summariesDbPath } : {}),
    rollbackTempPin,
  };
}
