/**
 * SQLite 账本流式行读取器（兼容 v3 列存、v2 event_index 与 v2 payload 回退）与按行费率锁解析器。
 */

import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  type ApiPricing,
  type ApiPricingEntry,
  calculateEstimatedUsd,
  lookupPricingEntry,
  resolveContextTierPricing,
  resolvePricingForTimestamp,
} from '../pricing.js';
import type { LocalDateParts } from '../usage-summary-builder.js';
import { type AggregateOptions, type IndexedLedgerRow, isUnpricedZeroSentinel } from './aggregate-env-pricing.js';
import {
  hydrateIndexRowFromColumnar,
  hydrateIndexRowFromColumnarArray,
  hydrateIndexRowFromPayload,
} from './aggregate-index-backfill.js';
import { buildColumnarLedgerRangeWhere, type LegacyRateLockVerifier } from './aggregate-index-query.js';
import { resolveActiveEventsSource } from './ledger-schema-v3.js';
import {
  createRateProfileEncoder,
  hasEventSeqColumns,
  rateProfilesLeftJoinSql,
  resolvedRatePriceExpr,
  selectFirstEventSeq,
} from './ledger-storage.js';

export interface LedgerRowStreamParams {
  db: DatabaseSync;
  useColumnar: boolean;
  dryRunLocks: AggregateOptions['dryRunRateLocks'];
  hasRateProfiles: boolean;
  ignoreLegacyRates: boolean;
  selectedEnvId: string;
  selectedAccountId: string;
  selectedIsEmailForm: boolean;
  targetEmail: string;
  selectLock: StatementSync | null;
  legacyLockVerifier: LegacyRateLockVerifier;
  parseUnitPrice: (raw: string) => ApiPricing | null;
  resolveLocalDateParts: (tsSec: number) => LocalDateParts;
}

export function* streamLedgerRowsWithParams(
  params: LedgerRowStreamParams,
  range?: { startSec: number; endExclusiveSec: number },
): Generator<IndexedLedgerRow> {
  const {
    db,
    useColumnar,
    dryRunLocks,
    hasRateProfiles,
    ignoreLegacyRates,
    selectedEnvId,
    selectedAccountId,
    selectedIsEmailForm,
    targetEmail,
    selectLock,
    legacyLockVerifier,
    parseUnitPrice,
    resolveLocalDateParts,
  } = params;
  const rateProfileJoin = rateProfilesLeftJoinSql('l', 'rp', hasRateProfiles);
  const ratePriceExpr = resolvedRatePriceExpr('l', 'rp', hasRateProfiles);
  const src = resolveActiveEventsSource(db);
  if (range) {
    if (useColumnar && !dryRunLocks) {
      const { whereSql, params: whereParams } = buildColumnarLedgerRangeWhere({
        db,
        nonSyntheticActiveCond: src.nonSyntheticActiveCond('ei'),
        startSec: range.startSec,
        endExclusiveSec: range.endExclusiveSec,
        selectedEnvId,
        selectedAccountId,
        selectedIsEmailForm,
        targetEmail,
      });
      const createdSeqCol = src.isV3 ? ',ei.created_seq' : '';
      const stmt = db.prepare(
        `SELECT ei.event_key,ei.timestamp,ei.account_id,ei.account_email,ei.account_email_lower,ei.account_confidence,
                            ei.env_kind,ei.env_id,ei.env_label,ei.model,ei.thinking_effort,
                            ei.input_tokens,ei.output_tokens,ei.cached_tokens,ei.cache_write_tokens,ei.total_tokens,
                            ei.streaming_duration_seconds,ei.ttft_seconds,ei.source_id,ei.db_file,ei.legacy_event_key,ei.is_synthetic,
                            ei.trajectory_id,ei.execution${createdSeqCol},
                            ${ratePriceExpr} AS unit_price,l.usd
                     FROM ${src.table} ei
                     LEFT JOIN rate_locks l ON l.event_key=ei.event_key
                     ${rateProfileJoin}
                     WHERE ${whereSql}`,
      );
      const canReturnArrays =
        typeof (stmt as { setReturnArrays?: (enabled: boolean) => void }).setReturnArrays === 'function';
      if (canReturnArrays) {
        (stmt as { setReturnArrays: (enabled: boolean) => void }).setReturnArrays(true);
        for (const row of stmt.iterate(...whereParams) as Iterable<unknown[]>) {
          yield hydrateIndexRowFromColumnarArray(
            row,
            src.isV3,
            true,
            ignoreLegacyRates,
            selectLock,
            legacyLockVerifier,
            parseUnitPrice,
            resolveLocalDateParts,
          );
        }
      } else {
        for (const row of stmt.iterate(...whereParams) as Iterable<Record<string, unknown>>) {
          yield hydrateIndexRowFromColumnar(
            row,
            ignoreLegacyRates,
            selectLock,
            legacyLockVerifier,
            parseUnitPrice,
            resolveLocalDateParts,
          );
        }
      }
      return;
    }
    if (src.isV3) {
      const stmt = dryRunLocks
        ? db.prepare(`SELECT e.event_key,e.timestamp,e.account_id,e.account_email,e.account_email_lower,e.account_confidence,
                                         e.env_kind,e.env_id,e.env_label,e.model,e.thinking_effort,
                                         e.input_tokens,e.output_tokens,e.cached_tokens,e.cache_write_tokens,e.total_tokens,
                                         e.streaming_duration_seconds,e.ttft_seconds,e.source_id,e.db_file,e.legacy_event_key,e.is_synthetic,
                                         e.trajectory_id,e.execution,e.created_seq
                                  FROM events e WHERE e.is_superseded=0 AND e.timestamp>=? AND e.timestamp<?`)
        : db.prepare(`SELECT e.event_key,e.timestamp,e.account_id,e.account_email,e.account_email_lower,e.account_confidence,
                                         e.env_kind,e.env_id,e.env_label,e.model,e.thinking_effort,
                                         e.input_tokens,e.output_tokens,e.cached_tokens,e.cache_write_tokens,e.total_tokens,
                                         e.streaming_duration_seconds,e.ttft_seconds,e.source_id,e.db_file,e.legacy_event_key,e.is_synthetic,
                                         e.trajectory_id,e.execution,e.created_seq,
                                         ${ratePriceExpr} AS unit_price,l.usd
                                  FROM events e LEFT JOIN rate_locks l ON l.event_key=e.event_key ${rateProfileJoin}
                                  WHERE e.is_superseded=0 AND e.timestamp>=? AND e.timestamp<?`);
      const canReturnArrays =
        typeof (stmt as { setReturnArrays?: (enabled: boolean) => void }).setReturnArrays === 'function';
      if (canReturnArrays) {
        (stmt as { setReturnArrays: (enabled: boolean) => void }).setReturnArrays(true);
        for (const row of stmt.iterate(Math.max(1, range.startSec), range.endExclusiveSec) as Iterable<unknown[]>) {
          yield hydrateIndexRowFromColumnarArray(
            row,
            true,
            !dryRunLocks,
            ignoreLegacyRates,
            selectLock,
            legacyLockVerifier,
            parseUnitPrice,
            resolveLocalDateParts,
            dryRunLocks,
          );
        }
      } else {
        for (const row of stmt.iterate(Math.max(1, range.startSec), range.endExclusiveSec) as Iterable<
          Record<string, unknown>
        >) {
          yield hydrateIndexRowFromColumnar(
            row,
            ignoreLegacyRates,
            selectLock,
            legacyLockVerifier,
            parseUnitPrice,
            resolveLocalDateParts,
            dryRunLocks,
          );
        }
      }
      return;
    }
    const stmt = dryRunLocks
      ? db.prepare(
          'SELECT e.payload FROM events e LEFT JOIN event_aliases a ON a.legacy_key=e.event_key WHERE a.legacy_key IS NULL AND e.timestamp>=? AND e.timestamp<?',
        )
      : db.prepare(
          `SELECT e.payload,${ratePriceExpr} AS unit_price,l.usd FROM events e LEFT JOIN rate_locks l ON l.event_key=e.event_key ${rateProfileJoin} LEFT JOIN event_aliases a ON a.legacy_key=e.event_key WHERE a.legacy_key IS NULL AND e.timestamp>=? AND e.timestamp<?`,
        );
    for (const row of stmt.iterate(Math.max(1, range.startSec), range.endExclusiveSec) as Iterable<
      Record<string, unknown>
    >) {
      yield hydrateIndexRowFromPayload(
        row,
        ignoreLegacyRates,
        selectLock,
        legacyLockVerifier,
        dryRunLocks,
        parseUnitPrice,
        resolveLocalDateParts,
      );
    }
    return;
  }
  if (src.isV3) {
    // Unfiltered full-history v3 scan: bypass non-covering partial indexes (events_active_env_time)
    // so SQLite performs a sequential table scan instead of random primary-key lookups.
    const stmt = dryRunLocks
      ? db.prepare(`SELECT e.event_key,e.timestamp,e.account_id,e.account_email,e.account_email_lower,e.account_confidence,
                                     e.env_kind,e.env_id,e.env_label,e.model,e.thinking_effort,
                                     e.input_tokens,e.output_tokens,e.cached_tokens,e.cache_write_tokens,e.total_tokens,
                                     e.streaming_duration_seconds,e.ttft_seconds,e.source_id,e.db_file,e.legacy_event_key,e.is_synthetic,
                                     e.trajectory_id,e.execution,e.created_seq
                              FROM events e NOT INDEXED WHERE e.is_superseded=0`)
      : db.prepare(`SELECT e.event_key,e.timestamp,e.account_id,e.account_email,e.account_email_lower,e.account_confidence,
                                     e.env_kind,e.env_id,e.env_label,e.model,e.thinking_effort,
                                     e.input_tokens,e.output_tokens,e.cached_tokens,e.cache_write_tokens,e.total_tokens,
                                     e.streaming_duration_seconds,e.ttft_seconds,e.source_id,e.db_file,e.legacy_event_key,e.is_synthetic,
                                     e.trajectory_id,e.execution,e.created_seq,
                                     ${ratePriceExpr} AS unit_price,l.usd
                              FROM events e NOT INDEXED LEFT JOIN rate_locks l ON l.event_key=e.event_key ${rateProfileJoin}
                              WHERE e.is_superseded=0`);
    const canReturnArrays =
      typeof (stmt as { setReturnArrays?: (enabled: boolean) => void }).setReturnArrays === 'function';
    if (canReturnArrays) {
      (stmt as { setReturnArrays: (enabled: boolean) => void }).setReturnArrays(true);
      for (const row of stmt.iterate() as Iterable<unknown[]>) {
        yield hydrateIndexRowFromColumnarArray(
          row,
          true,
          !dryRunLocks,
          ignoreLegacyRates,
          selectLock,
          legacyLockVerifier,
          parseUnitPrice,
          resolveLocalDateParts,
          dryRunLocks,
        );
      }
    } else {
      for (const row of stmt.iterate() as Iterable<Record<string, unknown>>) {
        yield hydrateIndexRowFromColumnar(
          row,
          ignoreLegacyRates,
          selectLock,
          legacyLockVerifier,
          parseUnitPrice,
          resolveLocalDateParts,
          dryRunLocks,
        );
      }
    }
    return;
  }
  // Full-ledger single-pass stream (frozen v2 fallback)
  const stmt = dryRunLocks
    ? db.prepare(
        'SELECT e.payload FROM events e LEFT JOIN event_aliases a ON a.legacy_key=e.event_key WHERE a.legacy_key IS NULL',
      )
    : db.prepare(
        `SELECT e.payload,${ratePriceExpr} AS unit_price,l.usd FROM events e LEFT JOIN rate_locks l ON l.event_key=e.event_key ${rateProfileJoin} LEFT JOIN event_aliases a ON a.legacy_key=e.event_key WHERE a.legacy_key IS NULL`,
      );
  for (const row of stmt.iterate() as Iterable<Record<string, unknown>>) {
    yield hydrateIndexRowFromPayload(
      row,
      ignoreLegacyRates,
      selectLock,
      legacyLockVerifier,
      dryRunLocks,
      parseUnitPrice,
      resolveLocalDateParts,
    );
  }
}

export interface IndexedCostResolverHandle {
  resolveIndexedCost(rowItem: IndexedLedgerRow, allowWriteLock: boolean): number | null;
  getWriteTxState(): {
    writeTxOpened: boolean;
    changedRateMinSeq: number;
    healedUnpricedCount: number;
  };
  resetWriteTxState(): void;
}

export function createIndexedCostResolver(params: {
  db: DatabaseSync;
  options: AggregateOptions;
  dryRunLocks: AggregateOptions['dryRunRateLocks'];
  legacyLockVerifier: LegacyRateLockVerifier;
  parseUnitPrice: (raw: string) => ApiPricing | null;
}): IndexedCostResolverHandle {
  const { db, options, dryRunLocks, legacyLockVerifier, parseUnitPrice } = params;
  const priceEntries = new Map<string, ApiPricingEntry | undefined>();
  const rateEncoder = dryRunLocks ? null : createRateProfileEncoder(db);
  const saveLock = dryRunLocks
    ? null
    : db.prepare(
        'INSERT INTO rate_locks(event_key,unit_price,usd) VALUES(?,?,?) ON CONFLICT(event_key) DO UPDATE SET usd=excluded.usd,unit_price=excluded.unit_price',
      );
  const firstSequence = dryRunLocks
    ? null
    : db.prepare('SELECT MIN(seq) AS seq FROM event_revisions WHERE event_key=?');
  const firstSequenceFromEvents =
    !dryRunLocks && hasEventSeqColumns(db)
      ? db.prepare('SELECT created_seq AS seq FROM events WHERE event_key=?')
      : null;
  const compactPriceCache = new WeakMap<ApiPricing, { compact: ApiPricing; json: string }>();
  const getCompactPrice = (price: ApiPricing): { compact: ApiPricing; json: string } => {
    let hit = compactPriceCache.get(price);
    if (!hit) {
      const { intervals: _intervals, ...compact } = price as ApiPricing & { intervals?: unknown };
      const compactPrice = compact as ApiPricing;
      hit = { compact: compactPrice, json: JSON.stringify(compactPrice) };
      compactPriceCache.set(price, hit);
    }
    return hit;
  };

  let writeTxOpened = false;
  let changedRateMinSeq = Number.POSITIVE_INFINITY;
  let healedUnpricedCount = 0;

  const ensureWriteTx = () => {
    if (!dryRunLocks && !writeTxOpened) {
      db.exec('BEGIN IMMEDIATE');
      writeTxOpened = true;
    }
  };

  const resolveIndexedCost = (rowItem: IndexedLedgerRow, allowWriteLock: boolean): number | null => {
    const event = rowItem.event;
    if (event.timestamp_seconds <= 0 || !event.event_key) return null;
    let locked: ApiPricing | null = rowItem.lockedPrice;
    let existingUsd: number | null = rowItem.lockedUsd;
    let hasRawLock = rowItem.hasRawLock;
    let hasLegacyDryLock = false;
    if (dryRunLocks) {
      const dry = dryRunLocks.get(event.event_key);
      if (dry) {
        locked = parseUnitPrice(dry.unit_price);
        existingUsd = dry.usd;
        hasRawLock = true;
      } else if (
        !options.ignoreLegacyRates &&
        event.legacy_event_key &&
        legacyLockVerifier.canInheritLegacyLock(event.event_key, event.legacy_event_key, event)
      ) {
        const legacyDry = dryRunLocks.get(event.legacy_event_key);
        if (legacyDry) {
          locked = parseUnitPrice(legacyDry.unit_price);
          if (existingUsd === null && legacyDry.usd !== undefined) {
            existingUsd = Number(legacyDry.usd);
          }
          hasLegacyDryLock = true;
        }
      }
    }
    const key = event.model;
    let priceEntry = priceEntries.get(key);
    if (priceEntry === undefined && !priceEntries.has(key)) {
      priceEntry = lookupPricingEntry(options.prices, key)?.entry;
      priceEntries.set(key, priceEntry);
    }
    const zeroSentinel = isUnpricedZeroSentinel(locked);
    const cw = event.cache_write_tokens ?? 0;
    const promptTokens = event.input_tokens + event.cached_tokens + cw;
    const lockedEffective = locked && !zeroSentinel ? resolveContextTierPricing(locked, promptTokens) : null;
    const lockedMissingCw = Boolean(
      lockedEffective && cw > 0 && (!Number.isFinite(lockedEffective.cacheWrite) || lockedEffective.cacheWrite! < 0),
    );
    const canReuseLocked = Boolean(locked && !zeroSentinel && !lockedMissingCw);
    const price = canReuseLocked ? locked : resolvePricingForTimestamp(priceEntry, event.timestamp_seconds, key);
    const effectivePrice = canReuseLocked
      ? lockedEffective
      : price
        ? resolveContextTierPricing(price, promptTokens)
        : null;
    if (
      !price ||
      (!canReuseLocked && isUnpricedZeroSentinel(price)) ||
      !effectivePrice ||
      (cw > 0 && (!Number.isFinite(effectivePrice.cacheWrite) || effectivePrice.cacheWrite! < 0))
    ) {
      return null;
    }
    const cost =
      canReuseLocked && !event.source_id && existingUsd !== null && existingUsd !== undefined
        ? Number(existingUsd)
        : calculateEstimatedUsd(event.input_tokens, event.output_tokens, event.cached_tokens, price, cw);
    if (
      allowWriteLock &&
      !(dryRunLocks && hasLegacyDryLock && canReuseLocked) &&
      (!hasRawLock || zeroSentinel || lockedMissingCw || existingUsd === null || Number(existingUsd) !== cost)
    ) {
      const { compact, json: compactJson } = getCompactPrice(price);
      if (dryRunLocks) {
        dryRunLocks.set(event.event_key, { unit_price: compactJson, usd: cost });
      } else {
        ensureWriteTx();
        saveLock!.run(event.event_key, rateEncoder!.encode(compactJson), cost);
        rowItem.hasRawLock = true;
        rowItem.lockedPrice = compact;
        rowItem.lockedUsd = cost;
        if (changedRateMinSeq > 1) {
          const firstSeq =
            rowItem.createdSeq !== undefined && rowItem.createdSeq > 0
              ? rowItem.createdSeq
              : selectFirstEventSeq(db, event.event_key, {
                  fromEvents: firstSequenceFromEvents,
                  fromRevisions: firstSequence!,
                });
          changedRateMinSeq = Math.min(changedRateMinSeq, Number(firstSeq ?? 0));
        }
      }
      if (!canReuseLocked) healedUnpricedCount++;
    }
    return cost;
  };

  return {
    resolveIndexedCost,
    getWriteTxState: () => ({ writeTxOpened, changedRateMinSeq, healedUnpricedCount }),
    resetWriteTxState: () => {
      writeTxOpened = false;
      changedRateMinSeq = Number.POSITIVE_INFINITY;
    },
  };
}
