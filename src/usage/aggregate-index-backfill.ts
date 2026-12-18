import type { DatabaseSync } from 'node:sqlite';
import {
    normalizeEventEnvironment,
    type LedgerEvent,
} from '../usage-types.js';
import {
    normalizeThinkingEffort,
} from '../model-identity.js';
import type { ApiPricing } from '../pricing.js';
import {
    hydrateIndexedLedgerEvent,
    resolveHydratedModelInfo,
    safeRollback,
    type IndexedLedgerRow,
} from './aggregate-env-pricing.js';
import type { AggLocalDateParts } from './aggregate-cache.js';
import {
    EVENT_INDEX_SCHEMA_VERSION,
    UPSERT_EVENT_INDEX_SQL,
    ensureEventIndexSchema,
    isEventIndexCurrent,
    runUpsertEventIndex,
    type LegacyRateLockVerifier,
} from './aggregate-index-query.js';
import { hasEventSeqColumns } from './ledger-storage.js';
import { hasV3EventsTable } from './ledger-schema-v3.js';

const BACKFILL_META_KEYS_SQL = [
    "'event_index_backfill_cursor'",
    "'event_index_backfill_target_rev'",
    "'event_index_backfill_schema'",
    "'event_index_backfill_phase'",
    "'event_index_backfill_active_n'",
    "'event_index_backfill_index_n'",
    "'event_index_backfill_target_aliases'",
    "'event_index_backfill_target_events_n'",
    "'event_index_backfill_verify_retry'",
].join(',');

export function markEventIndexSynced(
    db: DatabaseSync,
    revision: number,
    options?: { skipCounts?: boolean },
): void {
    const put = db.prepare('INSERT OR REPLACE INTO ledger_meta(key,value) VALUES(?,?)');
    put.run('event_index_schema', EVENT_INDEX_SCHEMA_VERSION);
    put.run('event_index_rev', String(revision));
    if (!options?.skipCounts) {
        const aliasCount = Number(db.prepare('SELECT COUNT(*) AS n FROM event_aliases').get()?.n ?? 0);
        const eventsCount = Number(db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n ?? 0);
        put.run('event_index_aliases', String(aliasCount));
        put.run('event_index_events_n', String(eventsCount));
    }
    db.prepare(`DELETE FROM ledger_meta WHERE key IN (${BACKFILL_META_KEYS_SQL})`).run();
}

export function resetEventIndexBackfillState(db: DatabaseSync): void {
    try {
        db.prepare(
            `DELETE FROM ledger_meta WHERE key IN ('event_index_schema','event_index_rev','event_index_aliases','event_index_events_n',${BACKFILL_META_KEYS_SQL})`
        ).run();
    } catch {
        // ignore if ledger_meta absent
    }
}

export function getActiveEventIndexBackfillCursor(db: DatabaseSync): string | null {
    try {
        const schemaRow = db.prepare("SELECT value FROM ledger_meta WHERE key='event_index_backfill_schema'").get() as { value?: unknown } | undefined;
        if (schemaRow?.value !== EVENT_INDEX_SCHEMA_VERSION) return null;
        const phaseRow = db.prepare("SELECT value FROM ledger_meta WHERE key='event_index_backfill_phase'").get() as { value?: unknown } | undefined;
        const phase = typeof phaseRow?.value === 'string' ? phaseRow.value : 'fill';
        if (phase === 'verify_missing' || phase === 'verify_extra') {
            return '\uffff';
        }
        const row = db.prepare("SELECT value FROM ledger_meta WHERE key='event_index_backfill_cursor'").get() as { value?: unknown } | undefined;
        return typeof row?.value === 'string' && row.value.length > 0 ? row.value : null;
    } catch {
        return null;
    }
}

export function stepEventIndexBackfill(
    db: DatabaseSync,
    revision: number,
    options?: { batchSize?: number; timeBudgetMs?: number }
): { done: boolean; processed: number; ready: boolean; progressed: boolean } {
    if (hasV3EventsTable(db) || isEventIndexCurrent(db, revision)) {
        return { done: true, processed: 0, ready: true, progressed: true };
    }
    const maxBatchRows = Math.max(100, Math.min(20_000, Math.floor(options?.batchSize ?? 2000)));
    const timeBudgetMs = options?.timeBudgetMs ?? 25;
    const hasBudget = Number.isFinite(timeBudgetMs) && timeBudgetMs > 0;
    const chunkSize = hasBudget ? Math.max(100, Math.min(maxBatchRows, 500)) : maxBatchRows;
    const startedAt = Date.now();
    const budgetExceeded = () => hasBudget && Date.now() - startedAt >= timeBudgetMs;
    let processed = 0;

    try {
        ensureEventIndexSchema(db);
        if (isEventIndexCurrent(db, revision)) {
            return { done: true, processed: 0, ready: true, progressed: true };
        }
        const getMeta = db.prepare('SELECT value FROM ledger_meta WHERE key=?');
        const putMeta = db.prepare('INSERT OR REPLACE INTO ledger_meta(key,value) VALUES(?,?)');
        const readStrMeta = (key: string, fallback = '') => {
            const row = getMeta.get(key) as { value?: unknown } | undefined;
            return typeof row?.value === 'string' ? row.value : fallback;
        };
        const readIntMeta = (key: string, fallback = 0) => {
            const parsed = Number(readStrMeta(key, String(fallback)));
            return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
        };

        const schemaTag = readStrMeta('event_index_backfill_schema');
        let phase = readStrMeta('event_index_backfill_phase', 'fill');
        let cursor = readStrMeta('event_index_backfill_cursor');
        if (schemaTag !== EVENT_INDEX_SCHEMA_VERSION || !['fill', 'verify_missing', 'verify_extra'].includes(phase)) {
            db.exec('BEGIN IMMEDIATE');
            try {
                db.exec('DELETE FROM event_index');
                putMeta.run('event_index_backfill_schema', EVENT_INDEX_SCHEMA_VERSION);
                putMeta.run('event_index_backfill_phase', 'fill');
                putMeta.run('event_index_backfill_cursor', '');
                putMeta.run('event_index_backfill_active_n', '0');
                putMeta.run('event_index_backfill_index_n', '0');
                putMeta.run('event_index_backfill_verify_retry', '0');
                db.exec('COMMIT');
            } catch (err) {
                safeRollback(db);
                throw err;
            }
            phase = 'fill';
            cursor = '';
        }

        if (phase === 'fill') {
            const hasSeqCols = hasEventSeqColumns(db);
            const maxSeqExpr = hasSeqCols
                ? 'MAX(COALESCE(e.updated_seq, 0), COALESCE((SELECT MAX(r.seq) FROM event_revisions r WHERE r.event_key=e.event_key), 0))'
                : 'COALESCE((SELECT MAX(r.seq) FROM event_revisions r WHERE r.event_key=e.event_key), 0)';
            const upsertStmt = db.prepare(UPSERT_EVENT_INDEX_SQL);
            const selectBatch = db.prepare(
                `SELECT e.event_key, e.payload,
                        ${maxSeqExpr} AS max_seq
                 FROM events e
                 LEFT JOIN event_aliases a ON a.legacy_key=e.event_key
                 WHERE a.legacy_key IS NULL AND e.event_key > ?
                 ORDER BY e.event_key
                 LIMIT ?`
            );

            db.exec('BEGIN IMMEDIATE');
            try {
                putMeta.run('event_index_backfill_target_rev', String(revision));
                let exhausted = false;
                while (true) {
                    const remainingBudgetRows = maxBatchRows - processed;
                    if (remainingBudgetRows <= 0) break;
                    const fetchLimit = Math.min(chunkSize, remainingBudgetRows);
                    const batch = selectBatch.all(cursor, fetchLimit) as Array<{
                        event_key: unknown;
                        payload: unknown;
                        max_seq: unknown;
                    }>;
                    for (const row of batch) {
                        const key = String(row.event_key);
                        const event = JSON.parse(String(row.payload)) as LedgerEvent;
                        if (!event.event_key) event.event_key = key;
                        runUpsertEventIndex(upsertStmt, event, Number(row.max_seq ?? 0));
                        cursor = key;
                        processed++;
                    }
                    if (batch.length < fetchLimit) {
                        exhausted = true;
                        break;
                    }
                    putMeta.run('event_index_backfill_cursor', cursor);
                    if (budgetExceeded()) {
                        break;
                    }
                }

                if (exhausted) {
                    const latestRev = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? revision);
                    const aliasCount = Number(db.prepare('SELECT COUNT(*) AS n FROM event_aliases').get()?.n ?? 0);
                    const eventsCount = Number(db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n ?? 0);
                    putMeta.run('event_index_backfill_phase', 'verify_missing');
                    putMeta.run('event_index_backfill_cursor', '');
                    putMeta.run('event_index_backfill_active_n', '0');
                    putMeta.run('event_index_backfill_index_n', '0');
                    putMeta.run('event_index_backfill_target_rev', String(latestRev));
                    putMeta.run('event_index_backfill_target_aliases', String(aliasCount));
                    putMeta.run('event_index_backfill_target_events_n', String(eventsCount));
                    putMeta.run('event_index_backfill_verify_retry', '0');
                    db.exec('COMMIT');
                    return { done: false, processed, ready: false, progressed: true };
                }

                putMeta.run('event_index_backfill_cursor', cursor);
                db.exec('COMMIT');
                return { done: false, processed, ready: false, progressed: true };
            } catch (err) {
                safeRollback(db);
                throw err;
            }
        }

        if (phase === 'verify_missing') {
            let activeN = readIntMeta('event_index_backfill_active_n', 0);
            const hasSeqCols = hasEventSeqColumns(db);
            const expectedSeqExpr = hasSeqCols
                ? 'MAX(COALESCE(e.updated_seq, 0), COALESCE((SELECT MAX(r.seq) FROM event_revisions r WHERE r.event_key=e.event_key), 0))'
                : 'COALESCE((SELECT MAX(r.seq) FROM event_revisions r WHERE r.event_key=e.event_key), 0)';
            const selectMissingBatch = db.prepare(
                `SELECT e.event_key,
                        (CASE WHEN ei.event_key IS NULL OR ei.last_seq <> ${expectedSeqExpr} THEN 1 ELSE 0 END) AS is_missing
                 FROM events e
                 LEFT JOIN event_aliases a ON a.legacy_key=e.event_key
                 LEFT JOIN event_index ei ON ei.event_key=e.event_key
                 WHERE a.legacy_key IS NULL AND e.event_key > ?
                 ORDER BY e.event_key
                 LIMIT ?`
            );
            let mismatch = false;
            let exhausted = false;
            while (true) {
                const remainingBudgetRows = maxBatchRows - processed;
                if (remainingBudgetRows <= 0) break;
                const fetchLimit = Math.min(chunkSize, remainingBudgetRows);
                const batch = selectMissingBatch.all(cursor, fetchLimit) as Array<{ event_key: unknown; is_missing: unknown }>;
                for (const row of batch) {
                    if (Number(row.is_missing) === 1) {
                        mismatch = true;
                        break;
                    }
                    cursor = String(row.event_key);
                    activeN += 1;
                    processed += 1;
                }
                if (mismatch) break;
                if (batch.length < fetchLimit) {
                    exhausted = true;
                    break;
                }
                if (budgetExceeded()) {
                    break;
                }
            }

            db.exec('BEGIN IMMEDIATE');
            try {
                if (mismatch) {
                    db.exec('DELETE FROM event_index');
                    putMeta.run('event_index_backfill_phase', 'fill');
                    putMeta.run('event_index_backfill_cursor', '');
                    putMeta.run('event_index_backfill_active_n', '0');
                    putMeta.run('event_index_backfill_index_n', '0');
                    putMeta.run('event_index_backfill_verify_retry', '0');
                } else if (exhausted) {
                    putMeta.run('event_index_backfill_phase', 'verify_extra');
                    putMeta.run('event_index_backfill_cursor', '');
                    putMeta.run('event_index_backfill_active_n', String(activeN));
                    putMeta.run('event_index_backfill_index_n', '0');
                } else {
                    putMeta.run('event_index_backfill_cursor', cursor);
                    putMeta.run('event_index_backfill_active_n', String(activeN));
                }
                db.exec('COMMIT');
            } catch (err) {
                safeRollback(db);
                throw err;
            }
            return { done: false, processed, ready: false, progressed: true };
        }

        // phase === 'verify_extra'
        let indexN = readIntMeta('event_index_backfill_index_n', 0);
        const activeN = readIntMeta('event_index_backfill_active_n', 0);
        const targetRev = readIntMeta('event_index_backfill_target_rev', revision);
        const targetAliases = readIntMeta('event_index_backfill_target_aliases', -1);
        const targetEventsN = readIntMeta('event_index_backfill_target_events_n', -1);
        const verifyRetry = readIntMeta('event_index_backfill_verify_retry', 0);

        const selectExtraBatch = db.prepare(
            `SELECT ei.event_key,
                    (CASE WHEN e.event_key IS NULL OR a.legacy_key IS NOT NULL THEN 1 ELSE 0 END) AS is_extra
             FROM event_index ei
             LEFT JOIN events e ON e.event_key=ei.event_key
             LEFT JOIN event_aliases a ON a.legacy_key=ei.event_key
             WHERE ei.event_key > ?
             ORDER BY ei.event_key
             LIMIT ?`
        );
        let mismatch = false;
        let exhausted = false;
        while (true) {
            const remainingBudgetRows = maxBatchRows - processed;
            if (remainingBudgetRows <= 0) break;
            const fetchLimit = Math.min(chunkSize, remainingBudgetRows);
            const batch = selectExtraBatch.all(cursor, fetchLimit) as Array<{ event_key: unknown; is_extra: unknown }>;
            for (const row of batch) {
                if (Number(row.is_extra) === 1) {
                    mismatch = true;
                    break;
                }
                cursor = String(row.event_key);
                indexN += 1;
                processed += 1;
            }
            if (mismatch) break;
            if (batch.length < fetchLimit) {
                exhausted = true;
                break;
            }
            if (budgetExceeded()) {
                break;
            }
        }

        db.exec('BEGIN IMMEDIATE');
        try {
            if (mismatch) {
                db.exec('DELETE FROM event_index');
                putMeta.run('event_index_backfill_phase', 'fill');
                putMeta.run('event_index_backfill_cursor', '');
                putMeta.run('event_index_backfill_active_n', '0');
                putMeta.run('event_index_backfill_index_n', '0');
                putMeta.run('event_index_backfill_verify_retry', '0');
                db.exec('COMMIT');
                return { done: false, processed, ready: false, progressed: true };
            }
            if (exhausted) {
                const latestRev = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? revision);
                const aliasCount = Number(db.prepare('SELECT COUNT(*) AS n FROM event_aliases').get()?.n ?? 0);
                const eventsCount = Number(db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n ?? 0);
                if (
                    activeN === indexN &&
                    latestRev === targetRev &&
                    aliasCount === targetAliases &&
                    eventsCount === targetEventsN
                ) {
                    markEventIndexSynced(db, latestRev);
                    db.exec('COMMIT');
                    return { done: true, processed, ready: true, progressed: true };
                }
                const maxVerifyRetries = activeN === indexN ? 3 : 1;
                if (verifyRetry < maxVerifyRetries) {
                    putMeta.run('event_index_backfill_phase', 'verify_missing');
                    putMeta.run('event_index_backfill_cursor', '');
                    putMeta.run('event_index_backfill_active_n', '0');
                    putMeta.run('event_index_backfill_index_n', '0');
                    putMeta.run('event_index_backfill_target_rev', String(latestRev));
                    putMeta.run('event_index_backfill_target_aliases', String(aliasCount));
                    putMeta.run('event_index_backfill_target_events_n', String(eventsCount));
                    putMeta.run('event_index_backfill_verify_retry', String(verifyRetry + 1));
                } else {
                    db.exec('DELETE FROM event_index');
                    putMeta.run('event_index_backfill_phase', 'fill');
                    putMeta.run('event_index_backfill_cursor', '');
                    putMeta.run('event_index_backfill_active_n', '0');
                    putMeta.run('event_index_backfill_index_n', '0');
                    putMeta.run('event_index_backfill_verify_retry', '0');
                }
                db.exec('COMMIT');
                return { done: false, processed, ready: false, progressed: true };
            }
            putMeta.run('event_index_backfill_cursor', cursor);
            putMeta.run('event_index_backfill_index_n', String(indexN));
            db.exec('COMMIT');
            return { done: false, processed, ready: false, progressed: true };
        } catch (err) {
            safeRollback(db);
            throw err;
        }
    } catch {
        // Read-only connection or transient lock: safely leave compatible query path active
        return { done: false, processed, ready: false, progressed: false };
    }
}

export function ensureEventIndexSynced(db: DatabaseSync, revision: number): boolean {
    if (isEventIndexCurrent(db, revision)) return true;
    try {
        for (let iter = 0; iter < 100_000; iter++) {
            const step = stepEventIndexBackfill(db, revision, {
                batchSize: 10_000,
                timeBudgetMs: Number.POSITIVE_INFINITY,
            });
            if (step.ready) return true;
            if (step.done || !step.progressed) return isEventIndexCurrent(db, revision);
        }
        return isEventIndexCurrent(db, revision);
    } catch {
        // Read-only connection or transient lock: safely fall back to events table scan
        return false;
    }
}

export function hydrateIndexRowFromColumnar(
    row: Record<string, unknown>,
    ignoreLegacyRates: boolean,
    selectLock: ReturnType<DatabaseSync['prepare']> | null,
    legacyLockVerifier: LegacyRateLockVerifier | null,
    parseUnitPrice: (raw: string) => ApiPricing | null,
    resolveLocalDateParts: (ts: number) => AggLocalDateParts,
    dryRunLocks?: Map<string, { unit_price: string; usd: number }>,
): IndexedLedgerRow {
    const rawModel = String(row.model ?? '');
    const rawEffort = typeof row.thinking_effort === 'string' && row.thinking_effort ? row.thinking_effort : undefined;
    const modelInfo = resolveHydratedModelInfo(rawModel);
    const effort = normalizeThinkingEffort(rawEffort) ?? modelInfo.inferredEffort;
    const resolvedModel = modelInfo.resolved;
    const accId = typeof row.account_id === 'string' && row.account_id ? row.account_id : undefined;
    const accEmail = typeof row.account_email === 'string' && row.account_email ? row.account_email : undefined;
    const accEmailLower = typeof row.account_email_lower === 'string' ? row.account_email_lower : (accEmail ? accEmail.toLowerCase() : '');
    const envKind: 'local' | 'ssh' = row.env_kind === 'ssh' ? 'ssh' : 'local';
    const envId = typeof row.env_id === 'string' && row.env_id ? row.env_id : (envKind === 'ssh' ? 'ssh' : 'local');
    const envLabel = typeof row.env_label === 'string' ? row.env_label : '';
    const cacheWrite = Number(row.cache_write_tokens ?? 0);
    const streamDur = row.streaming_duration_seconds !== null && row.streaming_duration_seconds !== undefined
        ? Number(row.streaming_duration_seconds)
        : undefined;
    const ttft = row.ttft_seconds !== null && row.ttft_seconds !== undefined
        ? Number(row.ttft_seconds)
        : undefined;
    const sourceId = typeof row.source_id === 'string' && row.source_id ? row.source_id : undefined;
    const dbFile = typeof row.db_file === 'string' && row.db_file ? row.db_file : undefined;
    const legacyKey = typeof row.legacy_event_key === 'string' && row.legacy_event_key ? row.legacy_event_key : undefined;
    const trajectoryId = typeof row.trajectory_id === 'string' && row.trajectory_id ? row.trajectory_id : undefined;
    const execution = typeof row.execution === 'string' && row.execution ? row.execution : undefined;
    const rawConf = typeof row.account_confidence === 'string' && row.account_confidence ? row.account_confidence : 'unknown';
    const ts = Number(row.timestamp ?? 0);
    const event: LedgerEvent = {
        event_key: String(row.event_key),
        model: resolvedModel,
        ...(effort ? { thinking_effort: effort } : {}),
        input_tokens: Number(row.input_tokens ?? 0),
        output_tokens: Number(row.output_tokens ?? 0),
        cached_tokens: Number(row.cached_tokens ?? 0),
        ...(cacheWrite > 0 ? { cache_write_tokens: cacheWrite } : {}),
        total_tokens: Number(row.total_tokens ?? 0),
        timestamp_seconds: ts,
        ...(streamDur !== undefined ? { streaming_duration_seconds: streamDur } : {}),
        ...(ttft !== undefined ? { ttft_seconds: ttft } : {}),
        ...(accId ? { account_id: accId } : {}),
        ...(accEmail ? { account_email: accEmail } : {}),
        account_confidence: rawConf as LedgerEvent['account_confidence'],
        environment_kind: envKind,
        environment_id: envId,
        environment_label: envLabel,
        ...(sourceId ? { source_id: sourceId } : {}),
        ...(dbFile ? { db_file: dbFile } : {}),
        ...(legacyKey ? { legacy_event_key: legacyKey } : {}),
        ...(trajectoryId ? { trajectory_id: trajectoryId } : {}),
        ...(execution ? { execution } : {}),
    };
    const evEnv = { kind: envKind, id: envId, label: envLabel };
    const isSynthetic = Number(row.is_synthetic ?? 0) !== 0;
    let hasRawLock = false;
    let lockPriceStr: string | null = null;
    let lockedUsd: number | null = null;
    if (dryRunLocks) {
        const dryEntry = event.event_key ? dryRunLocks.get(event.event_key) : undefined;
        hasRawLock = Boolean(dryEntry);
        lockPriceStr = dryEntry ? dryEntry.unit_price : null;
        lockedUsd = dryEntry && dryEntry.usd !== null && dryEntry.usd !== undefined ? Number(dryEntry.usd) : null;
        if (!lockPriceStr && !ignoreLegacyRates && legacyKey && (!legacyLockVerifier || legacyLockVerifier.canInheritLegacyLock(event.event_key!, legacyKey, event))) {
            const lr = dryRunLocks.get(legacyKey);
            if (lr?.unit_price) {
                lockPriceStr = lr.unit_price;
                if (lockedUsd === null && lr.usd !== null && lr.usd !== undefined) lockedUsd = Number(lr.usd);
            }
        }
    } else {
        hasRawLock = Boolean(row.unit_price);
        lockPriceStr = hasRawLock ? String(row.unit_price) : null;
        lockedUsd = hasRawLock && row.usd !== null && row.usd !== undefined ? Number(row.usd) : null;
        if (!ignoreLegacyRates && !hasRawLock && legacyKey && selectLock && (!legacyLockVerifier || legacyLockVerifier.canInheritLegacyLock(event.event_key!, legacyKey, event))) {
            const legacyRow = selectLock.get(legacyKey);
            if (legacyRow && legacyRow.unit_price !== null && legacyRow.unit_price !== undefined) {
                lockPriceStr = String(legacyRow.unit_price);
                if (lockedUsd === null && legacyRow.usd !== null && legacyRow.usd !== undefined) {
                    lockedUsd = Number(legacyRow.usd);
                }
            }
        }
    }
    const lockedPrice = lockPriceStr ? parseUnitPrice(lockPriceStr) : null;
    const { localDate, localHour, localHourStartSec, localOffsetSuffix } = resolveLocalDateParts(ts);
    return {
        event,
        evEnv,
        isSynthetic,
        lockedPrice,
        lockedUsd,
        hasRawLock,
        accountEmailLower: accEmailLower,
        localDate,
        localHour,
        localHourStartSec,
        localOffsetSuffix,
    };
}

export function hydrateIndexRowFromPayload(
    row: Record<string, unknown>,
    ignoreLegacyRates: boolean,
    selectLock: ReturnType<DatabaseSync['prepare']> | null,
    legacyLockVerifier: LegacyRateLockVerifier | null,
    dryRunLocks: Map<string, { unit_price: string; usd: number }> | undefined,
    parseUnitPrice: (raw: string) => ApiPricing | null,
    resolveLocalDateParts: (ts: number) => AggLocalDateParts
): IndexedLedgerRow {
    const event = JSON.parse(String(row.payload)) as LedgerEvent;
    hydrateIndexedLedgerEvent(event);
    const isSynthetic = event.db_file === 'recovered_session.db' || event.db_file === 'recovered_enterprise_session.db';
    const evEnv = normalizeEventEnvironment(event);
    let hasRawLock = false;
    let lockPriceStr: string | null = null;
    let lockedUsd: number | null = null;
    if (dryRunLocks) {
        const dryEntry = event.event_key ? dryRunLocks.get(event.event_key) : undefined;
        hasRawLock = Boolean(dryEntry);
        lockPriceStr = dryEntry ? dryEntry.unit_price : null;
        lockedUsd = dryEntry && dryEntry.usd !== null && dryEntry.usd !== undefined ? Number(dryEntry.usd) : null;
        if (!lockPriceStr && !ignoreLegacyRates && event.legacy_event_key && (!legacyLockVerifier || legacyLockVerifier.canInheritLegacyLock(event.event_key ?? '', event.legacy_event_key, event))) {
            const lr = dryRunLocks.get(event.legacy_event_key);
            if (lr?.unit_price) {
                lockPriceStr = lr.unit_price;
                if (lockedUsd === null && lr.usd !== null && lr.usd !== undefined) lockedUsd = Number(lr.usd);
            }
        }
    } else {
        hasRawLock = Boolean(row.unit_price);
        lockPriceStr = hasRawLock ? String(row.unit_price) : null;
        lockedUsd = hasRawLock && row.usd !== null && row.usd !== undefined ? Number(row.usd) : null;
        if (!ignoreLegacyRates && !hasRawLock && event.legacy_event_key && selectLock && (!legacyLockVerifier || legacyLockVerifier.canInheritLegacyLock(event.event_key ?? '', event.legacy_event_key, event))) {
            const legacyRow = selectLock.get(event.legacy_event_key);
            if (legacyRow && legacyRow.unit_price !== null && legacyRow.unit_price !== undefined) {
                lockPriceStr = String(legacyRow.unit_price);
                if (lockedUsd === null && legacyRow.usd !== null && legacyRow.usd !== undefined) {
                    lockedUsd = Number(legacyRow.usd);
                }
            }
        }
    }
    const lockedPrice = lockPriceStr ? parseUnitPrice(lockPriceStr) : null;
    const { localDate, localHour, localHourStartSec, localOffsetSuffix } = resolveLocalDateParts(event.timestamp_seconds);
    const accountEmailLower = event.account_email ? event.account_email.toLowerCase() : '';
    return { event, evEnv, isSynthetic, lockedPrice, lockedUsd, hasRawLock, accountEmailLower, localDate, localHour, localHourStartSec, localOffsetSuffix };
}
