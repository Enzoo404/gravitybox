import type { DatabaseSync } from 'node:sqlite';
import {
    createLegacyRateLockVerifier,
    isUnpricedZeroSentinel,
    parseValidRateLockPriceJson,
    type AggregateOptions,
} from '../usage-aggregate.js';
import {
    calculateEstimatedUsd,
    lookupPricingEntry,
    resolveContextTierPricing,
    resolvePricingForTimestamp,
    type ApiPricing,
} from '../pricing.js';
import type { LedgerEvent } from '../usage-types.js';
import { resolveHydratedModelInfo } from './model-hydration-cache.js';
import { selectRateLockByKeyStmt } from './ledger-storage.js';
import {
    V3_EVENTS_SELECT_EVENT_COLS,
    hasV3EventsTable,
    v3RowToLedgerEvent,
} from './ledger-schema-v3.js';

export interface SuspiciousLegacyRateLockItem {
    event_key: string;
    legacy_event_key: string;
    model: string;
    timestamp_seconds: number;
    locked_usd: number;
    expected_usd: number;
    reason: 'matched_conflicting_legacy_peer_lock' | 'conflicting_legacy_key_price_mismatch';
}

export interface ConflictingLegacyRateLockAudit {
    scanned: number;
    conflictingKeyEvents: number;
    suspiciousCount: number;
    suspiciousEvents: SuspiciousLegacyRateLockItem[];
}

function canonicalPricingSignature(price: ApiPricing): string {
    return JSON.stringify({
        input: price.input,
        output: price.output,
        cached: price.cached,
        cacheWrite: price.cacheWrite ?? null,
        contextTiers: price.contextTiers ?? null,
    });
}

/**
 * R3-P0-4: Read-only evidence-based scanner for historical rate_locks contaminated by pre-fix legacy_event_key
 * collisions. Never mutates the database; surfaces concrete evidence for user-approved revaluation.
 */
export function inspectConflictingLegacyRateLocks(
    db: DatabaseSync,
    options: Pick<AggregateOptions, 'prices' | 'liveFiles'> & { rateLocksDb?: DatabaseSync },
): ConflictingLegacyRateLockAudit {
    const locksConn = options.rateLocksDb ?? db;
    const liveFileSet = options.liveFiles ? new Set(options.liveFiles) : null;
    const hasEvents = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='events'").get()?.ok);
    const hasLocks = Boolean(locksConn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='rate_locks'").get()?.ok);
    if (!hasEvents || !hasLocks) {
        return { scanned: 0, conflictingKeyEvents: 0, suspiciousCount: 0, suspiciousEvents: [] };
    }
    const isV3 = hasV3EventsTable(db);
    const hasAliases = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='event_aliases'").get()?.ok);
    const legacyLockVerifier = createLegacyRateLockVerifier(db);
    const selectLock = selectRateLockByKeyStmt(locksConn);
    const selectCols = isV3 ? V3_EVENTS_SELECT_EVENT_COLS('e') : 'e.event_key, e.payload';
    const selectPeerKeys = db.prepare(
        isV3
            ? `SELECT ${selectCols} FROM events e WHERE e.is_superseded = 0 AND (e.event_key = ? OR e.legacy_event_key = ?)`
            : hasAliases
                ? "SELECT e.event_key, e.payload FROM events e LEFT JOIN event_aliases a ON a.legacy_key = e.event_key WHERE a.legacy_key IS NULL AND (e.event_key = ? OR json_extract(e.payload, '$.legacy_event_key') = ?)"
                : "SELECT event_key, payload FROM events WHERE event_key = ? OR json_extract(payload, '$.legacy_event_key') = ?"
    );
    const iterSql = isV3
        ? `SELECT ${selectCols} FROM events e WHERE e.is_superseded = 0`
        : hasAliases
            ? 'SELECT e.event_key, e.payload FROM events e LEFT JOIN event_aliases a ON a.legacy_key = e.event_key WHERE a.legacy_key IS NULL'
            : 'SELECT event_key, payload FROM events';

    let scanned = 0;
    let conflictingKeyEvents = 0;
    const suspiciousEvents: SuspiciousLegacyRateLockItem[] = [];

    const decodeEventRow = (raw: Record<string, unknown>): Partial<LedgerEvent> | null => {
        if (isV3) {
            return typeof raw.event_key === 'string' && raw.event_key ? v3RowToLedgerEvent(raw) : null;
        }
        try {
            return JSON.parse(String(raw.payload)) as Partial<LedgerEvent> | null;
        } catch {
            return null;
        }
    };

    for (const row of db.prepare(iterSql).iterate() as Iterable<Record<string, unknown>>) {
        const event = decodeEventRow(row);
        if (!event || typeof event !== 'object' || event.db_file === 'recovered_session.db' || event.db_file === 'recovered_enterprise_session.db') {
            continue;
        }
        if (!event.source_id && event.db_file && liveFileSet?.has(event.db_file)) {
            continue;
        }
        scanned++;
        const eventKey = typeof row.event_key === 'string' ? row.event_key : '';
        const legacyKey = typeof event.legacy_event_key === 'string' ? event.legacy_event_key.trim() : '';
        if (!eventKey || !legacyKey || legacyKey === eventKey) continue;
        if (legacyLockVerifier.canInheritLegacyLock(eventKey, legacyKey, event as LedgerEvent)) continue;
        conflictingKeyEvents++;

        const ts = typeof event.timestamp_seconds === 'number' && Number.isFinite(event.timestamp_seconds) ? event.timestamp_seconds : 0;
        if (ts <= 0) continue;
        const rawLock = selectLock.get(eventKey) as { unit_price?: unknown; usd?: unknown } | undefined;
        const lockedPrice = typeof rawLock?.unit_price === 'string' ? parseValidRateLockPriceJson(rawLock.unit_price) : null;
        const lockedUsd = typeof rawLock?.usd === 'number' && Number.isFinite(rawLock.usd) ? rawLock.usd : null;
        if (!lockedPrice || lockedUsd === null || isUnpricedZeroSentinel(lockedPrice)) continue;

        const normalizedModel = resolveHydratedModelInfo(String(event.model ?? '')).resolved;
        const expectedPrice = resolvePricingForTimestamp(
            lookupPricingEntry(options.prices, normalizedModel)?.entry,
            ts,
            normalizedModel,
        );
        const cw = event.cache_write_tokens ?? 0;
        const effectiveExpected = expectedPrice
            ? resolveContextTierPricing(expectedPrice, (event.input_tokens ?? 0) + (event.cached_tokens ?? 0) + cw)
            : null;
        const expectedValid = Boolean(
            expectedPrice &&
            !isUnpricedZeroSentinel(expectedPrice) &&
            effectiveExpected &&
            !(cw > 0 && (!Number.isFinite(effectiveExpected.cacheWrite) || effectiveExpected.cacheWrite! < 0))
        );
        if (!expectedValid || !expectedPrice) continue;

        const expectedUsd = calculateEstimatedUsd(
            event.input_tokens ?? 0,
            event.output_tokens ?? 0,
            event.cached_tokens ?? 0,
            expectedPrice,
            cw,
        );
        if (Math.abs(lockedUsd - expectedUsd) <= 1e-6) continue;

        const lockedSig = canonicalPricingSignature(lockedPrice);
        const expectedSig = canonicalPricingSignature(expectedPrice);
        let matchedVerifiedConflictingPeer = false;
        for (const peerRow of selectPeerKeys.all(legacyKey, legacyKey) as Array<Record<string, unknown>>) {
            const peerKey = typeof peerRow.event_key === 'string' ? peerRow.event_key : '';
            if (!peerKey || peerKey === eventKey) continue;
            const peerLock = selectLock.get(peerKey) as { unit_price?: unknown } | undefined;
            const peerPrice = typeof peerLock?.unit_price === 'string' ? parseValidRateLockPriceJson(peerLock.unit_price) : null;
            if (!peerPrice || isUnpricedZeroSentinel(peerPrice)) continue;
            if (canonicalPricingSignature(peerPrice) !== lockedSig) continue;

            // Only treat a shared peer lock as contamination evidence when the peer's own catalog price
            // legitimately matches that locked rate AND differs from this event's expected catalog rate
            // (e.g., different model or different effective pricing window). Two independent events with the
            // same legitimate historical rate after an unversioned catalog price edit must not be flagged as
            // peer contamination.
            const peerEvent = decodeEventRow(peerRow);
            if (!peerEvent) continue;
            const peerTs = typeof peerEvent?.timestamp_seconds === 'number' && Number.isFinite(peerEvent.timestamp_seconds)
                ? peerEvent.timestamp_seconds
                : 0;
            if (peerTs <= 0) continue;
            const peerModel = resolveHydratedModelInfo(String(peerEvent?.model ?? '')).resolved;
            const peerExpected = resolvePricingForTimestamp(
                lookupPricingEntry(options.prices, peerModel)?.entry,
                peerTs,
                peerModel,
            );
            if (!peerExpected || isUnpricedZeroSentinel(peerExpected)) continue;
            const peerExpectedSig = canonicalPricingSignature(peerExpected);
            if (peerExpectedSig === lockedSig && peerExpectedSig !== expectedSig) {
                matchedVerifiedConflictingPeer = true;
                break;
            }
        }
        const reason = matchedVerifiedConflictingPeer
            ? 'matched_conflicting_legacy_peer_lock'
            : 'conflicting_legacy_key_price_mismatch';
        suspiciousEvents.push({
            event_key: eventKey,
            legacy_event_key: legacyKey,
            model: normalizedModel,
            timestamp_seconds: ts,
            locked_usd: Math.round(lockedUsd * 1e8) / 1e8,
            expected_usd: Math.round(expectedUsd * 1e8) / 1e8,
            reason,
        });
    }
    return {
        scanned,
        conflictingKeyEvents,
        suspiciousCount: suspiciousEvents.length,
        suspiciousEvents,
    };
}
