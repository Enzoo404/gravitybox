import type { DatabaseSync } from 'node:sqlite';
import { bt } from '../i18n.js';
import { resolveLocalPeriodBounds } from '../usage-speed.js';
import type { CustomDateRange } from '../usage-types.js';
import type { LedgerSnapshot } from './aggregate-env-pricing.js';
import { isEventIndexCurrent } from './aggregate-index-query.js';
import { resolveActiveEventsSource, type ActiveEventsSource } from './ledger-schema-v3.js';
import { hasEventSeqColumns, hasRateProfilesTable, isAppendOnlySinceRevision } from './ledger-storage.js';

export interface PinnedPageContext {
  effectiveCustomRange?: CustomDateRange;
  snapshotAccId: string;
  effectiveAccountId: string;
  effectiveEnvId: string;
  start: Date;
  end: Date;
  colSrc: ActiveEventsSource;
  currentRevision: number;
  isExactRevision: boolean;
  canUseAppendOnlyColumnar: boolean;
  canUseColumnarIndex: boolean;
  hasProfiles: boolean;
}

/**
 * Validates and renews a pinned snapshot, enforces rate/scope invariants, and resolves
 * whether the query can read directly from the columnar v3/event_index path.
 */
export function resolvePinnedPageContext(
  db: DatabaseSync,
  options: {
    snapshot: LedgerSnapshot;
    period: string;
    accountId?: string;
    environmentId?: string;
    customRange?: CustomDateRange;
    allowAppendOnlyColumnar?: boolean;
  },
): PinnedPageContext {
  const { snapshot } = options;
  if (
    !snapshot.snapshotId ||
    !db
      .prepare('SELECT 1 AS pinned FROM snapshot_pins WHERE snapshot_id=? AND expires>=?')
      .get(snapshot.snapshotId, Date.now())
  ) {
    throw Error(bt('usage.err.snapshot_expired'));
  }
  db.prepare('UPDATE snapshot_pins SET expires=? WHERE snapshot_id=?').run(Date.now() + 600000, snapshot.snapshotId);
  if (
    db
      .prepare('SELECT 1 AS changed FROM rate_changes WHERE version>? AND min_event_seq<=? LIMIT 1')
      .get(snapshot.rateRevision, snapshot.revision)
  ) {
    throw Error(bt('usage.err.rates_changed_reexport'));
  }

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
  const requestedEnvId =
    options.environmentId && options.environmentId.trim() ? options.environmentId.trim() : undefined;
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
  const start = options.period === '7d' ? sevenDaysDate : options.period === '30d' ? thirtyDaysDate : todayDate;

  const colSrc = resolveActiveEventsSource(db);
  const currentRevision = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
  const isExactRevision = snapshot.revision === currentRevision;
  const allowAppendOnly = options.allowAppendOnlyColumnar ?? true;
  const canUseAppendOnlyColumnar =
    allowAppendOnly &&
    !isExactRevision &&
    snapshot.revision > 0 &&
    snapshot.revision < currentRevision &&
    colSrc.isV3 &&
    hasEventSeqColumns(db) &&
    isAppendOnlySinceRevision(db, snapshot.revision);
  const canUseColumnarIndex = (isExactRevision && isEventIndexCurrent(db, currentRevision)) || canUseAppendOnlyColumnar;
  const hasProfiles = hasRateProfilesTable(db);

  return {
    effectiveCustomRange,
    snapshotAccId,
    effectiveAccountId,
    effectiveEnvId,
    start,
    end,
    colSrc,
    currentRevision,
    isExactRevision,
    canUseAppendOnlyColumnar,
    canUseColumnarIndex,
    hasProfiles,
  };
}
