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
    type IndexedLedgerRow,
} from './aggregate-env-pricing.js';
import type { LocalDateParts } from '../usage-summary-builder.js';
import type { LegacyRateLockVerifier } from './aggregate-index-query.js';

export const COLUMNAR_STREAM_COL = {
    event_key: 0,
    timestamp: 1,
    account_id: 2,
    account_email: 3,
    account_email_lower: 4,
    account_confidence: 5,
    env_kind: 6,
    env_id: 7,
    env_label: 8,
    model: 9,
    thinking_effort: 10,
    input_tokens: 11,
    output_tokens: 12,
    cached_tokens: 13,
    cache_write_tokens: 14,
    total_tokens: 15,
    streaming_duration_seconds: 16,
    ttft_seconds: 17,
    source_id: 18,
    db_file: 19,
    legacy_event_key: 20,
    is_synthetic: 21,
    trajectory_id: 22,
    execution: 23,
    created_seq: 24,
} as const;

export function hydrateIndexRowFromColumnarArray(
    arr: readonly unknown[],
    hasCreatedSeq: boolean,
    hasLockCols: boolean,
    ignoreLegacyRates: boolean,
    selectLock: ReturnType<DatabaseSync['prepare']> | null,
    legacyLockVerifier: LegacyRateLockVerifier | null,
    parseUnitPrice: (raw: string) => ApiPricing | null,
    resolveLocalDateParts: (ts: number) => LocalDateParts,
    dryRunLocks?: Map<string, { unit_price: string; usd: number }>,
): IndexedLedgerRow {
    const C = COLUMNAR_STREAM_COL;
    const rawModel = String(arr[C.model] ?? '');
    const rawEffortVal = arr[C.thinking_effort];
    const rawEffort = typeof rawEffortVal === 'string' && rawEffortVal ? rawEffortVal : undefined;
    const modelInfo = resolveHydratedModelInfo(rawModel);
    const effort = normalizeThinkingEffort(rawEffort) ?? modelInfo.inferredEffort;
    const resolvedModel = modelInfo.resolved;
    const rawAccId = arr[C.account_id];
    const accId = typeof rawAccId === 'string' && rawAccId ? rawAccId : undefined;
    const rawAccEmail = arr[C.account_email];
    const accEmail = typeof rawAccEmail === 'string' && rawAccEmail ? rawAccEmail : undefined;
    const rawAccEmailLower = arr[C.account_email_lower];
    const accEmailLower = typeof rawAccEmailLower === 'string' ? rawAccEmailLower : (accEmail ? accEmail.toLowerCase() : '');
    const envKind: 'local' | 'ssh' = arr[C.env_kind] === 'ssh' ? 'ssh' : 'local';
    const rawEnvId = arr[C.env_id];
    const envId = typeof rawEnvId === 'string' && rawEnvId ? rawEnvId : (envKind === 'ssh' ? 'ssh' : 'local');
    const rawEnvLabel = arr[C.env_label];
    const envLabel = typeof rawEnvLabel === 'string' ? rawEnvLabel : '';
    const cacheWrite = Number(arr[C.cache_write_tokens] ?? 0);
    const rawDur = arr[C.streaming_duration_seconds];
    const streamDur = rawDur !== null && rawDur !== undefined ? Number(rawDur) : undefined;
    const rawTtft = arr[C.ttft_seconds];
    const ttft = rawTtft !== null && rawTtft !== undefined ? Number(rawTtft) : undefined;
    const rawSourceId = arr[C.source_id];
    const sourceId = typeof rawSourceId === 'string' && rawSourceId ? rawSourceId : undefined;
    const rawDbFile = arr[C.db_file];
    const dbFile = typeof rawDbFile === 'string' && rawDbFile ? rawDbFile : undefined;
    const rawLegacyKey = arr[C.legacy_event_key];
    const legacyKey = typeof rawLegacyKey === 'string' && rawLegacyKey ? rawLegacyKey : undefined;
    const rawTrajId = arr[C.trajectory_id];
    const trajectoryId = typeof rawTrajId === 'string' && rawTrajId ? rawTrajId : undefined;
    const rawExecution = arr[C.execution];
    const execution = typeof rawExecution === 'string' && rawExecution ? rawExecution : undefined;
    const rawConfVal = arr[C.account_confidence];
    const rawConf = typeof rawConfVal === 'string' && rawConfVal ? rawConfVal : 'unknown';
    const ts = Number(arr[C.timestamp] ?? 0);
    const event: LedgerEvent = {
        event_key: String(arr[C.event_key]),
        model: resolvedModel,
        ...(effort ? { thinking_effort: effort } : {}),
        input_tokens: Number(arr[C.input_tokens] ?? 0),
        output_tokens: Number(arr[C.output_tokens] ?? 0),
        cached_tokens: Number(arr[C.cached_tokens] ?? 0),
        ...(cacheWrite > 0 ? { cache_write_tokens: cacheWrite } : {}),
        total_tokens: Number(arr[C.total_tokens] ?? 0),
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
    const isSynthetic = Number(arr[C.is_synthetic] ?? 0) !== 0;
    const lockColOffset = hasCreatedSeq ? 25 : 24;
    const rawUnitPrice = hasLockCols ? arr[lockColOffset] : undefined;
    const rawUsd = hasLockCols ? arr[lockColOffset + 1] : undefined;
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
        hasRawLock = Boolean(rawUnitPrice);
        lockPriceStr = hasRawLock ? String(rawUnitPrice) : null;
        lockedUsd = hasRawLock && rawUsd !== null && rawUsd !== undefined ? Number(rawUsd) : null;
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
    const rawCreatedSeq = hasCreatedSeq ? Number(arr[C.created_seq] ?? 0) : 0;
    const createdSeq = Number.isSafeInteger(rawCreatedSeq) && rawCreatedSeq > 0 ? rawCreatedSeq : undefined;
    const { dateStr: localDate, hourStr: localHour, hourStartSec: localHourStartSec, offsetSuffix: localOffsetSuffix } = resolveLocalDateParts(ts);
    return {
        event,
        evEnv,
        isSynthetic,
        lockedPrice,
        lockedUsd,
        hasRawLock,
        ...(createdSeq !== undefined ? { createdSeq } : {}),
        accountEmailLower: accEmailLower,
        localDate,
        localHour,
        localHourStartSec,
        localOffsetSuffix,
    };
}

export function hydrateIndexRowFromColumnar(
    row: Record<string, unknown>,
    ignoreLegacyRates: boolean,
    selectLock: ReturnType<DatabaseSync['prepare']> | null,
    legacyLockVerifier: LegacyRateLockVerifier | null,
    parseUnitPrice: (raw: string) => ApiPricing | null,
    resolveLocalDateParts: (ts: number) => LocalDateParts,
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
    const rawCreatedSeq = Number(row.created_seq ?? 0);
    const createdSeq = Number.isSafeInteger(rawCreatedSeq) && rawCreatedSeq > 0 ? rawCreatedSeq : undefined;
    const { dateStr: localDate, hourStr: localHour, hourStartSec: localHourStartSec, offsetSuffix: localOffsetSuffix } = resolveLocalDateParts(ts);
    return {
        event,
        evEnv,
        isSynthetic,
        lockedPrice,
        lockedUsd,
        hasRawLock,
        ...(createdSeq !== undefined ? { createdSeq } : {}),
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
    resolveLocalDateParts: (ts: number) => LocalDateParts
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
    const { dateStr: localDate, hourStr: localHour, hourStartSec: localHourStartSec, offsetSuffix: localOffsetSuffix } = resolveLocalDateParts(event.timestamp_seconds);
    const accountEmailLower = event.account_email ? event.account_email.toLowerCase() : '';
    return { event, evEnv, isSynthetic, lockedPrice, lockedUsd, hasRawLock, accountEmailLower, localDate, localHour, localHourStartSec, localOffsetSuffix };
}
