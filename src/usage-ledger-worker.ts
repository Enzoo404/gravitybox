import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { existsSync, lstatSync, readFileSync, writeFileSync, chmodSync, mkdirSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join, dirname } from 'node:path';
import type { LedgerEvent } from './usage-ledger.js';
import type {
    UsageLedgerWorkerMessage,
    UsageLedgerWorkerRequestPayload,
} from './usage-ledger-protocol.js';
import {
    computeEmptyExecutionCandidateKeys,
    confidenceRank,
    isCompatibleExecutionBackfillMatch,
    mergeOlderObservationInPlace,
    olderObservationEnrichesNewer,
} from './usage-event-merge.js';
import { isOwnedByCurrentUser } from './platform/index.js';
import {
    aggregateLedger,
    buildEventIndexFilterWhere,
    buildInsightEventIndexSelectQuery,
    bumpAggregateModelCatalogEpoch,
    collectQuotaIdentityPairs,
    computePinnedIdentityDigest,
    createLegacyRateLockVerifier,
    ensureEventIndexSchema,
    type EventIndexFilter,
    getActiveEventIndexBackfillCursor,
    invalidateAggregateIndexCache,
    isCompatibleLegacyEventMatch,
    isEmailSharedAcrossMultipleIds,
    isEventIndexCurrent,
    isUnpricedZeroSentinel,
    isValidRateLockPrice,
    ledgerEventPage,
    markEventIndexSynced,
    parseValidRateLockPriceJson,
    registerScopedSessionKeyFunction,
    registerSessionGroupKeyFunction,
    resetEventIndexBackfillState,
    runUpsertEventIndex,
    safeRollback,
    stepEventIndexBackfill,
    UPSERT_EVENT_INDEX_SQL,
} from './usage-aggregate.js';
import { readRateMirror, revalueLedger, settlePendingRevalueJournal, syncRateLocksJsonMirrorBounded } from './usage-revalue.js';
import {
    registerObservedIdeModels,
    resetAndRegisterRemoteModelMetadata,
    type ObservedIdeModelEntry,
} from './model-catalog.js';
import {
    calculateEstimatedUsd,
    lookupPricingEntry,
    PRICING_METADATA,
    resolveContextTierPricing,
    resolvePricingForTimestamp,
    type ApiPricing,
    type ApiPricingEntry,
} from './pricing.js';
import { extractThinkingEffort, normalizeThinkingEffort } from './model-identity.js';
import { resolveDatabaseModelFullName, type LocalSourceReceipt, type SyncReceipt } from './usage-types.js';
import {
    areSameKeyEventsCompatible,
    buildConflictScopedEventKey,
    resolveConflictScopedEventKey,
    selectCompatibleConflictCandidate,
} from './remote-observation-store.js';
import {
    validQuotaCycleSnapshotInput,
    type QuotaCycleSnapshotInput,
    type QuotaCycleSnapshotQueryOptions,
    type QuotaCycleSnapshotRow,
} from './quota-cycle-snapshots.js';
import {
    InsightsAccumulator,
    computeEventCacheMetrics,
    matchesInsightEnvironmentFilter,
    normalizeInsightBaseModel,
    resolveInsightsWindowBounds,
    sanitizePublicModelDisplayName,
    type InsightEventSample,
    type InsightsPreloadedMeta,
    type InsightsQueryOptions,
    type LedgerScopeRollup,
    type LedgerScopeRollupAccount,
    type LedgerScopeRollupEnvironment,
} from './usage-insights.js';
import {
    AnnualReportAccumulator,
    resolveAnnualPrevYearBounds,
    resolveAnnualReportBounds,
    type AnnualReportPreloadedMeta,
    type AnnualReportQueryOptions,
} from './annual-report.js';
import { normalizeEventEnvironment } from './usage-types.js';
import { compareFeedFreshness } from './usage-pricing.js';
import { bt, setActiveLocale } from './i18n.js';
function isValidOptionalDuration(value: unknown): boolean {
    return value === undefined || (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 86400);
}
export function validLedgerEvent(event: unknown): event is LedgerEvent {
    if (!event || typeof event !== 'object')
        return false;
    const row = event as LedgerEvent;
    return typeof row.event_key === 'string' && row.event_key.length > 0 && typeof row.model === 'string'
        && ['input_tokens', 'output_tokens', 'cached_tokens', 'total_tokens', 'timestamp_seconds'].every(key => {
            const value = row[key as keyof LedgerEvent];
            return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
        }) && (row.cache_write_tokens === undefined || Number.isSafeInteger(row.cache_write_tokens) && row.cache_write_tokens >= 0)
        && (row.thinking_effort === undefined || normalizeThinkingEffort(row.thinking_effort) !== undefined)
        && isValidOptionalDuration(row.streaming_duration_seconds)
        && isValidOptionalDuration(row.ttft_seconds)
        && (row.turn_index === undefined || (typeof row.turn_index === 'number' && Number.isSafeInteger(row.turn_index) && row.turn_index > 0))
        && isValidOptionalDuration(row.turn_active_seconds)
        && (row.turn_tool_calls === undefined || (typeof row.turn_tool_calls === 'number' && Number.isSafeInteger(row.turn_tool_calls) && row.turn_tool_calls >= 0))
        && row.total_tokens === row.input_tokens + row.output_tokens + row.cached_tokens + (row.cache_write_tokens ?? 0);
}
export function validSyncReceipt(item: unknown): item is SyncReceipt {
    if (!item || typeof item !== 'object')
        return false;
    const r = item as SyncReceipt;
    return typeof r.source_id === 'string' && r.source_id.length > 0
        && typeof r.environment_id === 'string' && r.environment_id.length > 0
        && typeof r.cursor_offset === 'number' && Number.isSafeInteger(r.cursor_offset) && r.cursor_offset >= 0
        && typeof r.step_offset === 'number' && Number.isSafeInteger(r.step_offset) && r.step_offset >= 0
        && typeof r.last_modified_sec === 'number' && Number.isFinite(r.last_modified_sec) && r.last_modified_sec >= 0
        && typeof r.step_count === 'number' && Number.isSafeInteger(r.step_count) && r.step_count >= 0
        && typeof r.committed_at === 'number' && Number.isFinite(r.committed_at) && r.committed_at >= 0
        && (r.unresolved_ts_offset === undefined || (typeof r.unresolved_ts_offset === 'number' && Number.isSafeInteger(r.unresolved_ts_offset) && r.unresolved_ts_offset >= 0));
}
export function validLocalSourceReceipt(item: unknown): item is LocalSourceReceipt {
    if (!item || typeof item !== 'object')
        return false;
    const r = item as LocalSourceReceipt;
    return typeof r.source_id === 'string' && r.source_id.length > 0
        && typeof r.mtime_ms === 'number' && Number.isFinite(r.mtime_ms) && r.mtime_ms >= 0
        && typeof r.size === 'number' && Number.isSafeInteger(r.size) && r.size >= 0
        && typeof r.wal_mtime_ms === 'number' && Number.isFinite(r.wal_mtime_ms) && r.wal_mtime_ms >= 0
        && typeof r.wal_size === 'number' && Number.isSafeInteger(r.wal_size) && r.wal_size >= 0
        && typeof r.projection_version === 'number' && Number.isSafeInteger(r.projection_version) && r.projection_version >= 0
        && typeof r.committed_at === 'number' && Number.isFinite(r.committed_at) && r.committed_at >= 0;
}
const isSyntheticRecoveredDb = (dbFile?: string) =>
    dbFile === 'recovered_session.db' || dbFile === 'recovered_enterprise_session.db';

function compactUnitPrice(price: any) {
    if (!price || typeof price !== 'object') return price;
    const { intervals: _intervals, ...rest } = price;
    return rest;
}

function regular(path: string) {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || !isOwnedByCurrentUser(stat))
        throw Error(bt('ledger.err.file_identity_mismatch'));
}
interface LegacyBaselineCache {
    path: string;
    dev: number;
    ino: number;
    size: number;
    mtimeMs: number;
    events: LedgerEvent[];
}
let cachedLegacyBaseline: LegacyBaselineCache | null = null;
const initializedDbIdentities = new Set<string>();


let cachedWorkerRemoteMeta: {
    path: string;
    dev: number;
    ino: number;
    size: number;
    mtimeMs: number;
} | null = null;

let cachedWorkerObservedIdeModels: {
    path: string;
    dev: number;
    ino: number;
    size: number;
    mtimeMs: number;
} | null = null;

function syncWorkerObservedIdeModels(ledgerPath: string): void {
    const ideModelsPath = join(dirname(ledgerPath), 'live-ide-models.json');
    if (!existsSync(ideModelsPath)) {
        return;
    }
    try {
        regular(ideModelsPath);
        const stat = lstatSync(ideModelsPath);
        if (stat.size > 2 * 1024 * 1024) return;
        if (
            cachedWorkerObservedIdeModels &&
            cachedWorkerObservedIdeModels.path === ideModelsPath &&
            cachedWorkerObservedIdeModels.dev === stat.dev &&
            cachedWorkerObservedIdeModels.ino === stat.ino &&
            cachedWorkerObservedIdeModels.size === stat.size &&
            cachedWorkerObservedIdeModels.mtimeMs === stat.mtimeMs
        ) {
            return;
        }
        const parsed = JSON.parse(readFileSync(ideModelsPath, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || (parsed.schema !== 1 && parsed.schema !== 2) || !Array.isArray(parsed.models)) {
            return;
        }
        const entries: ObservedIdeModelEntry[] = [];
        for (const raw of parsed.models.slice(0, 256)) {
            if (!raw || typeof raw !== 'object') continue;
            const m = raw as Record<string, unknown>;
            const modelId = typeof m.id === 'string'
                ? m.id.trim()
                : (typeof m.model_id === 'string' ? m.model_id.trim() : '');
            const modelOrAlias = typeof m.modelOrAlias === 'string' && m.modelOrAlias.trim()
                ? m.modelOrAlias.trim()
                : (typeof m.model_or_alias === 'string' && m.model_or_alias.trim() ? m.model_or_alias.trim() : null);
            if (!modelId && !modelOrAlias) continue;
            const displayName = typeof m.displayName === 'string' && m.displayName.trim()
                ? m.displayName.trim()
                : (typeof m.display_name === 'string' && m.display_name.trim() ? m.display_name.trim() : null);
            const rawMaxTokens = m.maxTokens ?? m.max_tokens;
            const rawMaxOut = m.maxOutputTokens ?? m.max_output_tokens;
            const rawProvider = m.modelProvider ?? m.model_provider;
            const rawIsInternal = m.isInternal ?? m.is_internal;
            const rawDeprecated = m.deprecated;
            const rawNonChat = m.nonChatSpecialized ?? m.non_chat_specialized;
            const rawInSelector = m.inModelSelector ?? m.in_model_selector;
            entries.push({
                modelId: modelId || modelOrAlias!,
                displayName,
                modelOrAlias,
                ...(typeof rawMaxTokens === 'number' && Number.isFinite(rawMaxTokens) ? { maxTokens: Math.trunc(rawMaxTokens) } : {}),
                ...(typeof rawMaxOut === 'number' && Number.isFinite(rawMaxOut) ? { maxOutputTokens: Math.trunc(rawMaxOut) } : {}),
                ...(typeof rawProvider === 'string' && rawProvider.trim() ? { modelProvider: rawProvider.trim() } : {}),
                ...(typeof rawIsInternal === 'boolean' ? { isInternal: rawIsInternal } : {}),
                ...(typeof rawDeprecated === 'boolean' ? { deprecated: rawDeprecated } : {}),
                ...(typeof rawNonChat === 'boolean' ? { nonChatSpecialized: rawNonChat } : {}),
                ...(typeof rawInSelector === 'boolean' || rawInSelector === null ? { inModelSelector: rawInSelector } : {}),
            });
        }
        if (entries.length > 0) {
            registerObservedIdeModels(entries);
            bumpAggregateModelCatalogEpoch();
        }
        cachedWorkerObservedIdeModels = {
            path: ideModelsPath,
            dev: stat.dev,
            ino: stat.ino,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
        };
    } catch {
        // live-ide-models.json 可读性异常时降级保留已有元数据
    }
}

function syncWorkerRemoteMetadata(ledgerPath: string): void {
    const remotePath = join(dirname(ledgerPath), 'remote_pricing.json');
    if (!existsSync(remotePath)) {
        if (cachedWorkerRemoteMeta) {
            cachedWorkerRemoteMeta = null;
            resetAndRegisterRemoteModelMetadata({});
            bumpAggregateModelCatalogEpoch();
        }
        return;
    }
    try {
        regular(remotePath);
        const stat = lstatSync(remotePath);
        if (stat.size > 2 * 1024 * 1024) return;
        if (
            cachedWorkerRemoteMeta &&
            cachedWorkerRemoteMeta.path === remotePath &&
            cachedWorkerRemoteMeta.dev === stat.dev &&
            cachedWorkerRemoteMeta.ino === stat.ino &&
            cachedWorkerRemoteMeta.size === stat.size &&
            cachedWorkerRemoteMeta.mtimeMs === stat.mtimeMs
        ) {
            return;
        }
        const parsed = JSON.parse(readFileSync(remotePath, 'utf8'));
        const remoteVer = typeof parsed?.feedVersion === 'string' ? parsed.feedVersion.trim() : '';
        const remoteUpdatedAt = typeof parsed?.feedUpdatedAt === 'string'
          ? parsed.feedUpdatedAt.trim()
          : (typeof parsed?.updatedAt === 'string' ? parsed.updatedAt.trim() : '');
        const verCmp = compareFeedFreshness(
          { version: remoteVer, updatedAt: remoteUpdatedAt },
          { version: PRICING_METADATA.version, updatedAt: PRICING_METADATA.updatedAt }
        );
        const isOlderDatedFeed = verCmp !== null && verCmp < 0;
        resetAndRegisterRemoteModelMetadata(parsed, {
          onlyNewEntries: isOlderDatedFeed,
          authoritativeSnapshot: !isOlderDatedFeed,
        });
        bumpAggregateModelCatalogEpoch();
        cachedWorkerRemoteMeta = {
            path: remotePath,
            dev: stat.dev,
            ino: stat.ino,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
        };
    } catch {
        // 远端缓存可读性异常时降级保留已有静态元数据
    }
}

function syncRateLocksJsonMirrorIfBounded(db: DatabaseSync, dbPath: string, ratesPath: string): void {
    if (!syncRateLocksJsonMirrorBounded(db, ratesPath)) {
        return;
    }
    refreshImportedRatesStamp(dbPath, db);
}

function getDbIdentity(dbPath: string): string {
    const dbStat = existsSync(dbPath) ? lstatSync(dbPath) : null;
    return dbStat ? `${dbPath}|${dbStat.dev}:${dbStat.ino}` : dbPath;
}

function getDbRuntimeIdentity(db: DatabaseSync, dbPath: string): string {
    const instanceId = readLedgerMeta(db, 'ledger_instance_id') ?? '';
    return instanceId ? `${getDbIdentity(dbPath)}|${instanceId}` : getDbIdentity(dbPath);
}

function readLedgerMeta(db: DatabaseSync, key: string): string | null {
    try {
        const row = db.prepare('SELECT value FROM ledger_meta WHERE key=?').get(key) as { value?: unknown } | undefined;
        return typeof row?.value === 'string' ? row.value : null;
    } catch {
        return null;
    }
}

function writeLedgerMeta(db: DatabaseSync, key: string, value: string): void {
    try {
        db.prepare('INSERT OR REPLACE INTO ledger_meta(key,value) VALUES(?,?)').run(key, value);
    } catch {
        // ignore if read-only or table absent
    }
}

function refreshImportedRatesStamp(dbPath: string, db?: DatabaseSync): void {
    const ratesPath = join(dirname(dbPath), 'usage-rate-locks.json');
    if (!existsSync(ratesPath)) return;
    try {
        regular(ratesPath);
        const ratesStat = lstatSync(ratesPath);
        const stamp = `${ratesStat.dev}:${ratesStat.ino}:${ratesStat.size}:${ratesStat.mtimeMs}`;
        if (db) {
            writeLedgerMeta(db, 'imported_rates_stamp', stamp);
        }
    } catch {
        // ignore stamp refresh error
    }
}

function ensureImportedLegacyRates(db: DatabaseSync, dbPath: string): void {
    const dbIdentity = getDbIdentity(dbPath);
    const ratesPath = join(dirname(dbPath), 'usage-rate-locks.json');
    if (!existsSync(ratesPath)) return;
    regular(ratesPath);
    const ratesStat = lstatSync(ratesPath);
    const ratesStamp = `${ratesStat.dev}:${ratesStat.ino}:${ratesStat.size}:${ratesStat.mtimeMs}`;
    if (readLedgerMeta(db, 'imported_rates_stamp') === ratesStamp) {
        return;
    }
    const bytes = readRateMirror(ratesPath);
    if (!bytes) return;
    const rates = JSON.parse(bytes.toString('utf8'));
    if (rates.version !== 1 || !rates.entries || typeof rates.entries !== 'object')
        throw Error(bt('ledger.err.legacy_rates_invalid'));
    const entries = Object.entries<any>(rates.entries);
    let insertedCount = 0;
    if (entries.length > 0) {
        const insertRate = db.prepare('INSERT OR IGNORE INTO rate_locks VALUES(?,?,?)');
        db.exec('BEGIN IMMEDIATE');
        try {
            for (const [key, item] of entries) {
                const price = compactUnitPrice(item.price ?? rates.profiles?.[item.p]);
                if (!price || !Number.isFinite(item.usd) || item.usd < 0)
                    throw Error(bt('ledger.err.legacy_rate_entry_invalid'));
                insertedCount += Number(insertRate.run(key, JSON.stringify(price), item.usd).changes ?? 0);
            }
            if (insertedCount > 0) {
                db.prepare('INSERT INTO rate_changes VALUES((SELECT COALESCE(MAX(version),0)+1 FROM rate_changes),0)').run();
                db.prepare("DELETE FROM ledger_meta WHERE key='rates_reconciled_rev'").run();
            }
            writeLedgerMeta(db, 'imported_rates_stamp', ratesStamp);
            db.exec('COMMIT');
        }
        catch (error) {
            safeRollback(db);
            throw error;
        }
    } else {
        writeLedgerMeta(db, 'imported_rates_stamp', ratesStamp);
    }
    if (insertedCount > 0) {
        invalidateAggregateIndexCache(dbIdentity);
    }
}

const KNOWN_LEDGER_INIT_TABLES = new Set([
    'events',
    'event_revisions',
    'rate_locks',
    'event_aliases',
    'rate_changes',
    'snapshot_pins',
    'ledger_maintenance',
    'ledger_meta',
    'sync_receipts',
    'sync_receipts_by_env',
    'local_source_receipts',
    'quota_cycle_snapshots',
    'quota_cycle_snapshot_observations',
    'quota_cycle_snapshot_legacy_bounds',
    'event_index',
]);

function hasCompletedLegacyImport(conn: DatabaseSync): boolean {
    const stamp = readLedgerMeta(conn, 'imported_legacy_stamp');
    return typeof stamp === 'string' && stamp.length > 0;
}

function isRecoverablePartialInitDb(conn: DatabaseSync, uv: number): boolean {
    if (uv !== 0) return false;
    try {
        const tableRows = conn
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
            .all() as Array<{ name?: unknown }>;
        if (tableRows.length === 0) return false;
        const tableNames = tableRows.map(r => String(r.name ?? ''));
        if (!tableNames.every(name => KNOWN_LEDGER_INIT_TABLES.has(name))) {
            return false;
        }
        if (tableNames.includes('events')) {
            const cols = new Set(
                (conn.prepare('PRAGMA table_info(events)').all() as Array<{ name?: unknown }>).map(c => String(c.name ?? ''))
            );
            if (!['event_key', 'timestamp', 'model', 'payload'].every(col => cols.has(col))) {
                return false;
            }
        }
        for (const name of tableNames) {
            const countRow = conn.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n?: unknown } | undefined;
            if (Number(countRow?.n ?? 0) > 0) {
                return false;
            }
        }
        return true;
    } catch {
        return false;
    }
}

function ensureImportedLegacyBaseline(db: DatabaseSync, dbPath: string, legacyPath: string, legacyEvents: LedgerEvent[], importRates = true): void {
    const dbIdentity = getDbIdentity(dbPath);
    if (importRates) ensureImportedLegacyRates(db, dbPath);
    const legacyStamp = cachedLegacyBaseline?.path === legacyPath
        ? `${cachedLegacyBaseline.dev}:${cachedLegacyBaseline.ino}:${cachedLegacyBaseline.size}:${cachedLegacyBaseline.mtimeMs}`
        : `len:${legacyEvents.length}`;
    if (legacyEvents.length > 0) {
        if (readLedgerMeta(db, 'imported_legacy_stamp') === legacyStamp) {
            return;
        }
        const importable = legacyEvents.filter(event => !isSyntheticRecoveredDb(event.db_file));
        let insertedLegacy = 0;
        if (importable.length > 0) {
            const insert = db.prepare('INSERT OR IGNORE INTO events(event_key,timestamp,account_id,model,payload) VALUES(?,?,?,?,?)');
            const revision = db.prepare('INSERT INTO event_revisions(event_key,timestamp,payload) VALUES(?,?,?)');
            db.exec('BEGIN IMMEDIATE');
            try {
                for (const event of importable) {
                    const payload = JSON.stringify({ ...event, account_id: undefined, account_email: undefined, account_confidence: 'legacy' });
                    if (insert.run(event.event_key!, event.timestamp_seconds, null, event.model, payload).changes) {
                        revision.run(event.event_key!, event.timestamp_seconds, payload);
                        insertedLegacy++;
                    }
                }
                if (insertedLegacy > 0) {
                    resetEventIndexBackfillState(db);
                    db.prepare("DELETE FROM ledger_meta WHERE key='rates_reconciled_rev'").run();
                }
                writeLedgerMeta(db, 'imported_legacy_stamp', legacyStamp);
                db.exec('COMMIT');
            }
            catch (error) {
                safeRollback(db);
                throw error;
            }
        } else {
            writeLedgerMeta(db, 'imported_legacy_stamp', legacyStamp);
        }
        if (insertedLegacy > 0) {
            invalidateAggregateIndexCache(dbIdentity);
        }
    }
}

function readValidatedLegacyEvents(legacyPath: string): LedgerEvent[] {
    if (!existsSync(legacyPath)) {
        if (cachedLegacyBaseline?.path === legacyPath) cachedLegacyBaseline = null;
        return [];
    }
    const stat = lstatSync(legacyPath);
    if (!stat.isFile() || stat.isSymbolicLink() || !isOwnedByCurrentUser(stat))
        throw Error(bt('ledger.err.file_identity_mismatch'));
    if (stat.size > 64 * 1024 * 1024)
        throw Error(bt('ledger.err.legacy_json_budget'));
    if (
        cachedLegacyBaseline &&
        cachedLegacyBaseline.path === legacyPath &&
        cachedLegacyBaseline.dev === stat.dev &&
        cachedLegacyBaseline.ino === stat.ino &&
        cachedLegacyBaseline.size === stat.size &&
        cachedLegacyBaseline.mtimeMs === stat.mtimeMs
    ) {
        return cachedLegacyBaseline.events;
    }
    const legacy = JSON.parse(readFileSync(legacyPath, 'utf8'));
    if (![1, 2].includes(legacy?.version) || !Array.isArray(legacy.events) || !legacy.events.every(validLedgerEvent)) {
        throw Error(bt('ledger.err.legacy_corrupt'));
    }
    cachedLegacyBaseline = {
        path: legacyPath,
        dev: stat.dev,
        ino: stat.ino,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        events: legacy.events,
    };
    return legacy.events;
}

function mergeLegacyMetadataIntoEvent(
    target: LedgerEvent,
    old: LedgerEvent,
    options?: { preserveTargetEnvironment?: boolean }
): void {
    mergeOlderObservationInPlace(target, old, {
        preserveTargetEnvironment: options?.preserveTargetEnvironment ?? false,
    });
}

interface LegacyCandidateRow {
    event_key: string;
    payload: string;
    observed_at: number;
    parsed: LedgerEvent;
}

function findMatchingLegacyRows(
    stmt: ReturnType<DatabaseSync['prepare']>,
    incoming: LedgerEvent,
    selectByKey?: ReturnType<DatabaseSync['prepare']>,
): { matched: LegacyCandidateRow[]; hasConflict: boolean } {
    const legacyKey = incoming.legacy_event_key;
    const excludeKey = incoming.event_key!;
    if (!legacyKey) return { matched: [], hasConflict: false };
    const rows = stmt.all(legacyKey, excludeKey) as Array<{ event_key: string; payload: string; observed_at: number }>;
    const matched: LegacyCandidateRow[] = [];
    const seenKeys = new Set<string>();
    let hasConflict = false;
    const considerRow = (row: { event_key: string; payload: string; observed_at: number }, requireLegacyFieldMatch: boolean) => {
        const rowKey = String(row.event_key);
        if (!rowKey || rowKey === excludeKey || seenKeys.has(rowKey)) return;
        seenKeys.add(rowKey);
        try {
            const parsed = JSON.parse(String(row.payload)) as LedgerEvent;
            if (requireLegacyFieldMatch && parsed.legacy_event_key !== legacyKey) return;
            // D01: Require conservative equivalence (db_file, timestamp, account, env, trajectory, execution)
            if (isCompatibleLegacyEventMatch(incoming, parsed)) {
                matched.push({
                    event_key: rowKey,
                    payload: String(row.payload),
                    observed_at: Number(row.observed_at ?? 0),
                    parsed,
                });
            } else {
                hasConflict = true;
            }
        } catch {
            // ignore unparseable historical row
        }
    };
    for (const row of rows) {
        considerRow(row, true);
    }
    if (selectByKey && legacyKey !== excludeKey) {
        const directRow = selectByKey.get(legacyKey) as { payload?: string; observed_at?: number } | undefined;
        if (directRow?.payload) {
            considerRow({ event_key: legacyKey, payload: String(directRow.payload), observed_at: Number(directRow.observed_at ?? 0) }, false);
        }
    }
    matched.sort((a, b) => a.observed_at - b.observed_at);
    return { matched, hasConflict };
}

const DEDUP_MAINTENANCE_KEY = 'dedup_legacy_aliases_v1';
const REPAIR_CONFLICTING_ALIASES_KEY = 'repair_conflicting_legacy_aliases_v1';

function withReadTransaction<T>(conn: DatabaseSync, fn: () => T): T {
    conn.exec('BEGIN DEFERRED');
    try {
        const out = fn();
        safeRollback(conn);
        return out;
    } catch (error) {
        safeRollback(conn);
        throw error;
    }
}

function repairConflictingLegacyAliases(db: DatabaseSync): void {
    const done = db.prepare('SELECT last_run FROM ledger_maintenance WHERE key=?').get(REPAIR_CONFLICTING_ALIASES_KEY);
    if (done) return;
    const hasAliases = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='event_aliases'").get()?.ok);
    if (!hasAliases) {
        db.prepare('INSERT OR REPLACE INTO ledger_maintenance VALUES(?,?)').run(REPAIR_CONFLICTING_ALIASES_KEY, Date.now());
        return;
    }
    const rows = db.prepare(`
        SELECT a.legacy_key, a.event_key AS target_key,
               e1.payload AS src_payload, e1.timestamp AS src_ts,
               e2.payload AS dst_payload
        FROM event_aliases a
        JOIN events e1 ON e1.event_key = a.legacy_key
        JOIN events e2 ON e2.event_key = a.event_key
        WHERE a.legacy_key <> a.event_key
    `).all() as Array<{
        legacy_key: string;
        target_key: string;
        src_payload: string;
        src_ts: number;
        dst_payload: string;
    }>;

    const toUnbind: Array<{ legacy_key: string; src_ts: number; src_payload: string; ambiguous_legacy_key?: string }> = [];
    for (const row of rows) {
        try {
            const srcParsed = JSON.parse(String(row.src_payload)) as LedgerEvent;
            const dstParsed = JSON.parse(String(row.dst_payload)) as LedgerEvent;
            // D01: Only unbind when both rows are distinct canonical events with explicit incompatible evidence
            if (srcParsed.source_id && dstParsed.source_id && !isCompatibleLegacyEventMatch(srcParsed, dstParsed)) {
                toUnbind.push({
                    legacy_key: String(row.legacy_key),
                    src_ts: Number(row.src_ts ?? srcParsed.timestamp_seconds ?? 0),
                    src_payload: String(row.src_payload),
                    ...(srcParsed.legacy_event_key && srcParsed.legacy_event_key === dstParsed.legacy_event_key
                        ? { ambiguous_legacy_key: srcParsed.legacy_event_key }
                        : {}),
                });
            }
        } catch {
            // ignore unparseable rows
        }
    }

    db.exec('BEGIN IMMEDIATE');
    try {
        if (toUnbind.length > 0) {
            const deleteAlias = db.prepare('DELETE FROM event_aliases WHERE legacy_key=?');
            const insertRevision = db.prepare('INSERT INTO event_revisions(event_key,timestamp,payload) VALUES(?,?,?)');
            const hasCanonicalEvent = db.prepare('SELECT 1 AS ok FROM events WHERE event_key=?');
            for (const item of toUnbind) {
                deleteAlias.run(item.legacy_key);
                insertRevision.run(item.legacy_key, item.src_ts, item.src_payload);
                if (item.ambiguous_legacy_key && !hasCanonicalEvent.get(item.ambiguous_legacy_key)) {
                    deleteAlias.run(item.ambiguous_legacy_key);
                }
            }
            resetEventIndexBackfillState(db);
        }
        db.prepare('INSERT OR REPLACE INTO ledger_maintenance VALUES(?,?)').run(REPAIR_CONFLICTING_ALIASES_KEY, Date.now());
        db.exec('COMMIT');
    } catch (error) {
        safeRollback(db);
        throw error;
    }
}

function prepareAliasWrite(db: DatabaseSync) {
    const writeAlias = db.prepare('INSERT OR REPLACE INTO event_aliases VALUES(?,?)');
    const writeSequence = db.prepare('INSERT OR REPLACE INTO event_alias_sequences VALUES(?,?)');
    return (legacyKey: string, eventKey: string, createdSeq: number) => {
        const result = writeAlias.run(legacyKey, eventKey);
        writeSequence.run(legacyKey, createdSeq);
        return result;
    };
}

function ensureAliasSequenceSchema(db: DatabaseSync): void {
    db.exec('CREATE TABLE IF NOT EXISTS event_alias_sequences(legacy_key TEXT PRIMARY KEY, created_seq INTEGER NOT NULL DEFAULT 0)');
    const columns = db.prepare('PRAGMA table_info(event_aliases)').all();
    if (columns.some(column => column.name === 'created_seq')) {
        db.exec(`
            INSERT OR IGNORE INTO event_alias_sequences SELECT legacy_key, COALESCE(created_seq,0) FROM event_aliases;
            CREATE TABLE event_aliases_two_columns(legacy_key TEXT PRIMARY KEY,event_key TEXT NOT NULL);
            INSERT INTO event_aliases_two_columns SELECT legacy_key,event_key FROM event_aliases;
            DROP TABLE event_aliases;
            ALTER TABLE event_aliases_two_columns RENAME TO event_aliases;
        `);
    }
    // Old writers can still replace or delete an alias. Clear its sidecar even with recursive_triggers disabled.
    db.exec(`
        CREATE INDEX IF NOT EXISTS aliases_event_key ON event_aliases(event_key);
        CREATE TRIGGER IF NOT EXISTS alias_sequence_on_insert BEFORE INSERT ON event_aliases
        BEGIN DELETE FROM event_alias_sequences WHERE legacy_key=NEW.legacy_key; END;
        CREATE TRIGGER IF NOT EXISTS alias_sequence_on_delete AFTER DELETE ON event_aliases
        BEGIN DELETE FROM event_alias_sequences WHERE legacy_key=OLD.legacy_key; END;
        DELETE FROM event_aliases WHERE legacy_key=event_key;
    `);
}

function ensureQuotaObsMetaColumns(conn: DatabaseSync): void {
    const existingCols = new Set(
        (conn.prepare('PRAGMA table_info(quota_cycle_snapshot_observations)').all() as Array<{ name?: unknown }>).map(c => String(c.name ?? ''))
    );
    const colDefs: Array<[string, string]> = [
        ['subscription_tier', 'TEXT'],
        ['environment_kind', 'TEXT'],
        ['environment_id', 'TEXT'],
        ['pool_display_name', 'TEXT'],
        ['is_standalone', 'INTEGER'],
        ['included_subfamilies', 'TEXT'],
        ['excluded_subfamilies', 'TEXT'],
        ['cycle_start_sec', 'INTEGER'],
        ['cycle_reset_sec', 'INTEGER'],
        ['has_meta', 'INTEGER NOT NULL DEFAULT 0'],
    ];
    for (const [col, def] of colDefs) {
        if (!existingCols.has(col)) {
            conn.exec(`ALTER TABLE quota_cycle_snapshot_observations ADD COLUMN ${col} ${def}`);
        }
    }
}

function reconcileDuplicateLegacyAliases(db: DatabaseSync): void {
    const done = db.prepare('SELECT last_run FROM ledger_maintenance WHERE key=?').get(DEDUP_MAINTENANCE_KEY);
    if (done) return;

    const dupRows = db.prepare(`
        SELECT e.event_key, e.timestamp, e.observed_at, e.payload,
               json_extract(e.payload, '$.legacy_event_key') AS leg
        FROM events e
        JOIN (
            SELECT json_extract(e2.payload, '$.legacy_event_key') AS leg
            FROM events e2
            LEFT JOIN event_aliases a2 ON a2.legacy_key = e2.event_key
            WHERE a2.legacy_key IS NULL
              AND COALESCE(json_extract(e2.payload, '$.db_file'), '') NOT IN ('recovered_session.db', 'recovered_enterprise_session.db')
              AND json_extract(e2.payload, '$.legacy_event_key') IS NOT NULL
            GROUP BY leg
            HAVING COUNT(*) > 1
        ) d ON json_extract(e.payload, '$.legacy_event_key') = d.leg
        LEFT JOIN event_aliases a ON a.legacy_key = e.event_key
        WHERE a.legacy_key IS NULL
          AND COALESCE(json_extract(e.payload, '$.db_file'), '') NOT IN ('recovered_session.db', 'recovered_enterprise_session.db')
    `).all() as Array<{ event_key: string; timestamp: number; observed_at: number; payload: string; leg: string }>;

    if (dupRows.length === 0) {
        db.prepare('INSERT OR REPLACE INTO ledger_maintenance VALUES(?,?)').run(DEDUP_MAINTENANCE_KEY, Date.now());
        return;
    }

    const byLegacy = new Map<string, Array<{ event_key: string; timestamp: number; observed_at: number; payload: string; parsed: LedgerEvent }>>();
    for (const row of dupRows) {
        try {
            const parsed = JSON.parse(String(row.payload)) as LedgerEvent;
            const arr = byLegacy.get(row.leg) ?? [];
            arr.push({
                event_key: String(row.event_key),
                timestamp: Number(row.timestamp ?? 0),
                observed_at: Number(row.observed_at ?? 0),
                payload: String(row.payload),
                parsed,
            });
            byLegacy.set(row.leg, arr);
        } catch {
            // ignore
        }
    }

    const alias = prepareAliasWrite(db);
    const redirectAlias = db.prepare('UPDATE event_aliases SET event_key=? WHERE event_key=?');
    const deleteSelfAlias = db.prepare('DELETE FROM event_aliases WHERE legacy_key=?');
    const copyLock = db.prepare('INSERT OR IGNORE INTO rate_locks(event_key,unit_price,usd) SELECT ?,unit_price,usd FROM rate_locks WHERE event_key=?');
    const updateWinner = db.prepare('UPDATE events SET timestamp=?,account_id=?,payload=?,observed_at=? WHERE event_key=?');
    const insertRevision = db.prepare('INSERT INTO event_revisions(event_key,timestamp,payload) VALUES(?,?,?)');

    const scoreCandidate = (item: { event_key: string; timestamp: number; observed_at: number; parsed: LedgerEvent }): [number, number, number, number] => [
        item.parsed.source_id ? 1 : 0,
        item.observed_at,
        item.timestamp > 0 ? 1 : 0,
        confidenceRank(item.parsed.account_confidence),
    ];
    const compareCandidate = (
        a: { event_key: string; timestamp: number; observed_at: number; parsed: LedgerEvent },
        b: { event_key: string; timestamp: number; observed_at: number; parsed: LedgerEvent }
    ): number => {
        const sa = scoreCandidate(a);
        const sb = scoreCandidate(b);
        for (let i = 0; i < sa.length; i++) {
            if (sb[i]! !== sa[i]!) return sb[i]! - sa[i]!;
        }
        return b.event_key < a.event_key ? -1 : b.event_key > a.event_key ? 1 : 0;
    };

    let reconciledGroups = 0;
    let revisionsInserted = 0;
    let lastWinner: { event_key: string; timestamp: number; payload: string } | null = null;

    db.exec('BEGIN IMMEDIATE');
    try {
        for (const [leg, items] of byLegacy.entries()) {
            const buckets = new Map<string, typeof items>();
            for (const item of items) {
                const dbName = typeof item.parsed.db_file === 'string' ? item.parsed.db_file : '';
                const list = buckets.get(dbName) ?? [];
                list.push(item);
                buckets.set(dbName, list);
            }
            const emptyBucket = buckets.get('');
            if (emptyBucket && buckets.size === 2) {
                for (const [dbName, list] of buckets.entries()) {
                    if (dbName !== '') {
                        list.push(...emptyBucket);
                        buckets.delete('');
                        break;
                    }
                }
            }
            const allClusters: Array<typeof items> = [];
            for (const bucket of buckets.values()) {
                // D01: Partition each db_file bucket into pairwise-compatible clusters so distinct events never merge
                const clusters: Array<typeof items> = [];
                for (const item of bucket) {
                    let placed = false;
                    for (const cluster of clusters) {
                        if (cluster.every(existing => isCompatibleLegacyEventMatch(existing.parsed, item.parsed))) {
                            cluster.push(item);
                            placed = true;
                            break;
                        }
                    }
                    if (!placed) clusters.push([item]);
                }
                allClusters.push(...clusters);
            }
            const hasMultipleDistinctClusters = allClusters.length > 1;
            for (const cluster of allClusters) {
                if (cluster.length <= 1) continue;
                cluster.sort(compareCandidate);
                const winner = cluster[0]!;
                const merged: LedgerEvent = { ...winner.parsed };
                let maxObserved = winner.observed_at;
                for (let i = cluster.length - 1; i >= 1; i--) {
                    const loser = cluster[i]!;
                    mergeLegacyMetadataIntoEvent(merged, loser.parsed, { preserveTargetEnvironment: true });
                    if (loser.observed_at > maxObserved) maxObserved = loser.observed_at;
                }
                if (maxObserved > (merged.source_observed_at ?? 0)) {
                    merged.source_observed_at = maxObserved;
                }
                const nextPayload = JSON.stringify(merged);
                const nextTs = merged.timestamp_seconds || winner.timestamp;
                if (nextPayload !== winner.payload || nextTs !== winner.timestamp || maxObserved !== winner.observed_at) {
                    updateWinner.run(nextTs, merged.account_id ?? null, nextPayload, maxObserved, winner.event_key);
                }
                const revInfo = insertRevision.run(winner.event_key, nextTs, nextPayload);
                const aliasSeq = Number(revInfo.lastInsertRowid ?? 0);
                revisionsInserted++;
                lastWinner = { event_key: winner.event_key, timestamp: nextTs, payload: nextPayload };
                for (let i = 1; i < cluster.length; i++) {
                    const loser = cluster[i]!;
                    copyLock.run(winner.event_key, loser.event_key);
                    alias(loser.event_key, winner.event_key, aliasSeq);
                    redirectAlias.run(winner.event_key, loser.event_key);
                }
                if (!hasMultipleDistinctClusters && leg && leg !== winner.event_key) {
                    alias(leg, winner.event_key, aliasSeq);
                }
                deleteSelfAlias.run(winner.event_key);
                reconciledGroups++;
            }
        }
        if (reconciledGroups > 0 && revisionsInserted === 0 && lastWinner) {
            insertRevision.run(lastWinner.event_key, lastWinner.timestamp, lastWinner.payload);
        }
        if (reconciledGroups > 0) {
            resetEventIndexBackfillState(db);
        }
        db.prepare('INSERT OR REPLACE INTO ledger_maintenance VALUES(?,?)').run(DEDUP_MAINTENANCE_KEY, Date.now());
        db.exec('COMMIT');
    } catch (error) {
        safeRollback(db);
        throw error;
    }
}

// POSIX read-only SQLite connection pool: preserves SQLite's 64MB page cache across consecutive read queries
// (e.g., switching Insights ranges or opening Annual Report) while releasing promptly on writes or after 2.5s idle.
// Disabled on Windows to guarantee zero EBUSY contention when external processes/tests remove DB files.
let pooledReadConn: { path: string; identity: string; db: DatabaseSync; timer: NodeJS.Timeout | null } | null = null;

function closePooledReadConn(): void {
    const entry = pooledReadConn;
    pooledReadConn = null;
    if (!entry) return;
    if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
    }
    try {
        entry.db.close();
    } catch {
        // ignore close errors
    }
}

function getFileDevIno(filePath: string): string | null {
    try {
        const st = lstatSync(filePath);
        return `${st.dev}:${st.ino}`;
    } catch {
        return null;
    }
}

function schedulePooledReadClose(): void {
    if (!pooledReadConn) return;
    if (pooledReadConn.timer) clearTimeout(pooledReadConn.timer);
    pooledReadConn.timer = setTimeout(() => {
        closePooledReadConn();
    }, 2500);
    pooledReadConn.timer.unref?.();
}

function runRequest(payload: UsageLedgerWorkerRequestPayload): unknown {
    if (typeof payload.locale === 'string' && payload.locale) {
        setActiveLocale(payload.locale);
    }
    const { path, legacyPath, operation, events, options } = payload;
    syncWorkerRemoteMetadata(path);
    syncWorkerObservedIdeModels(path);
    const result = new Map<string, LedgerEvent>();
    // Lazy legacy baseline loader: read-only insights / annual-report / snapshot queries never touch legacyPath.
    let cachedLegacyEvents: LedgerEvent[] | null = null;
    const getLegacyEvents = (): LedgerEvent[] => {
        if (cachedLegacyEvents === null) {
            cachedLegacyEvents = readValidatedLegacyEvents(legacyPath);
        }
        return cachedLegacyEvents;
    };
    const isReadOnlyWithoutLegacy = [
        'locks', 'receipts', 'local-source-receipts', 'load-quota-snapshots',
        'query-insights', 'query-annual-report', 'ledger-state', 'version',
        'backfill-index-step', 'record-quota-snapshots', 'renew', 'events',
        'save-locks', 'purge-forked-clones', 'prune',
    ].includes(operation);
    // B03-03: 仅在尚未存在 SQLite 库时先验证旧 JSON；库已存在时先打开 SQLite 检查是否已完成迁移，
    // 防止已迁入 SQLite 的健康账本被后来截断/损坏的旧 usage-ledger.json 拖垮。
    if (!isReadOnlyWithoutLegacy && operation !== 'load' && operation !== 'review' && !existsSync(path)) {
        if (operation === 'import-legacy-baseline') {
            const legacyEvents = getLegacyEvents();
            const ratesPath = join(dirname(path), 'usage-rate-locks.json');
            if (legacyEvents.length === 0 && !existsSync(ratesPath)) {
                return { imported: false, ledgerState: null };
            }
        } else {
            getLegacyEvents();
        }
    }
    if (operation === 'review') {
        const legacyEvents = getLegacyEvents();
        const suspicious = legacyEvents.filter(event => isSyntheticRecoveredDb(event.db_file) || !event.source_id);
        const synthetic = suspicious.filter(event => isSyntheticRecoveredDb(event.db_file));
        return { readOnly: true, baselinePath: existsSync(legacyPath) ? legacyPath : null,
            baselineSha256: existsSync(legacyPath) ? createHash('sha256').update(readFileSync(legacyPath)).digest('hex') : null,
            originalEventCount: legacyEvents.length, syntheticCount: synthetic.length, identityReviewCount: suspicious.length - synthetic.length,
            proposedExcludedTokens: synthetic.reduce((sum, event) => sum + event.total_tokens, 0),
            proposedExcludedRequests: synthetic.length,
            samples: suspicious.slice(0, 50).map(event => ({ eventKey: event.event_key, reason: isSyntheticRecoveredDb(event.db_file) ? bt('ledger.review.reason_synthetic') : bt('ledger.review.reason_missing_attribution'),
                before: { model: event.model, tokens: event.total_tokens, timestamp: event.timestamp_seconds, account: event.account_email ?? event.account_id ?? null }, after: isSyntheticRecoveredDb(event.db_file) ? bt('ledger.review.after_synthetic') : bt('ledger.review.after_unverified') })),
            message: bt('ledger.review.message') };
    }
    if (!existsSync(path) && operation === 'count')
        return getLegacyEvents().length;
    if (!existsSync(path) && operation === 'locks')
        return {};
    if (!existsSync(path) && operation === 'receipts')
        return {};
    if (!existsSync(path) && operation === 'local-source-receipts')
        return {};
    if (!existsSync(path) && operation === 'load-quota-snapshots')
        return [];
    if (!existsSync(path) && operation === 'query-insights')
        return new InsightsAccumulator((options ?? {}) as InsightsQueryOptions, []).finalize();
    if (!existsSync(path) && operation === 'query-annual-report')
        return new AnnualReportAccumulator((options ?? {}) as AnnualReportQueryOptions).finalize();
    if (!existsSync(path) && operation === 'ledger-state')
        return { exists: false, instanceId: null, maxSeq: 0, rateRevision: 0, eventsCount: 0, localSourceReceipts: {} };
    if (!existsSync(path) && operation === 'version')
        return JSON.stringify([0, 0]);
    if (!existsSync(path) && operation === 'events')
        throw Error(bt('ledger.err.snapshot_unavailable'));
    if (!existsSync(path) && operation === 'load') {
        for (const event of getLegacyEvents()) {
            result.set(event.event_key!, {
                ...event, account_id: undefined, account_email: undefined, account_confidence: 'legacy',
            });
        }
        return [...result.values()];
    }
    if (!existsSync(path) && operation === 'purge-forked-clones')
        return { deleted: 0 };
    const backfillOnly = operation === 'backfill-index-step';
    const noBackfill = { done: true, processed: 0, ready: false };
    if (backfillOnly && !existsSync(path)) return noBackfill;
    const isReadOnlyOp = ['load', 'locks', 'receipts', 'local-source-receipts', 'load-quota-snapshots', 'query-insights', 'query-annual-report', 'ledger-state', 'version'].includes(operation);
    const canPoolReadOnly = isReadOnlyOp && process.platform !== 'win32' && !workerData;
    let db: DatabaseSync;
    let reusedPooledRead = false;
    let pooledIdentity: string | null = null;
    if (!isReadOnlyOp) {
        closePooledReadConn();
    }
    try {
        if (existsSync(path)) regular(path);
        if (!isReadOnlyOp && !backfillOnly) {
            mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
            if (!existsSync(path)) writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
        }
        if (canPoolReadOnly) {
            pooledIdentity = getFileDevIno(path);
            if (pooledReadConn && pooledIdentity && pooledReadConn.path === path && pooledReadConn.identity === pooledIdentity) {
                if (pooledReadConn.timer) {
                    clearTimeout(pooledReadConn.timer);
                    pooledReadConn.timer = null;
                }
                db = pooledReadConn.db;
                reusedPooledRead = true;
            } else {
                closePooledReadConn();
                db = new DatabaseSync(path, { readOnly: true });
            }
        } else {
            // SQLite URI mode=rw omits CREATE even if deletion races this open.
            const openPath = backfillOnly ? `${pathToFileURL(path).href}?mode=rw` : path;
            db = new DatabaseSync(openPath, { readOnly: isReadOnlyOp });
        }
    } catch (error) {
        if (backfillOnly && ((error as NodeJS.ErrnoException).code === 'ENOENT'
            || ((error as { errcode?: number }).errcode ?? 0) % 256 === 14)) return noBackfill;
        throw error;
    }
    let failedDuringOp = false;
    try {
        if (!reusedPooledRead) {
            db.exec('PRAGMA busy_timeout=3000; PRAGMA cache_size=-65536; PRAGMA temp_store=MEMORY;');
            if (isReadOnlyOp && process.platform !== 'win32') {
                try {
                    db.exec('PRAGMA mmap_size=268435456;');
                } catch {
                    // ignore on filesystems/sandboxes that disallow mmap
                }
            }
        }
        const isEmptyUninitializedDb = (conn: DatabaseSync, uv: number) =>
            uv === 0 && Number(conn.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get()?.n ?? 0) === 0;
        const isUninitializedOrPartialDb = (conn: DatabaseSync, uv: number) =>
            isEmptyUninitializedDb(conn, uv) || isRecoverablePartialInitDb(conn, uv);
        if (operation === 'load') {
            return withReadTransaction(db, () => {
                const uv = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
                if (isUninitializedOrPartialDb(db, uv)) {
                    for (const event of getLegacyEvents()) {
                        result.set(event.event_key!, {
                            ...event, account_id: undefined, account_email: undefined, account_confidence: 'legacy',
                        });
                    }
                    return [...result.values()];
                }
                if (uv !== 2)
                    throw Error(bt('ledger.err.unsupported_version'));
                if (!hasCompletedLegacyImport(db)) {
                    for (const event of getLegacyEvents()) {
                        result.set(event.event_key!, {
                            ...event, account_id: undefined, account_email: undefined, account_confidence: 'legacy',
                        });
                    }
                }
                const hasAliases = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='event_aliases'").get()?.ok);
                const loadSql = hasAliases
                    ? 'SELECT e.payload,e.observed_at FROM events e LEFT JOIN event_aliases a ON a.legacy_key=e.event_key WHERE a.legacy_key IS NULL ORDER BY e.timestamp, e.event_key'
                    : 'SELECT payload,observed_at FROM events ORDER BY timestamp, event_key';
                for (const row of db.prepare(loadSql).iterate()) {
                    const event = JSON.parse(String(row.payload));
                    if (!validLedgerEvent(event))
                        throw Error(bt('ledger.err.corrupt_event_stop'));
                    if (Number(row.observed_at) > 0) event.source_observed_at = Number(row.observed_at);
                    result.set(event.event_key!, event);
                }
                return [...result.values()];
            });
        }
        const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
        if (operation === 'receipts') {
            if (isUninitializedOrPartialDb(db, version)) {
                return {};
            }
            if (version !== 2)
                throw Error(bt('ledger.err.unsupported_version'));
            const hasReceipts = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='sync_receipts'").get()?.ok);
            if (!hasReceipts) return {};
            const receiptCols = new Set((db.prepare('PRAGMA table_info(sync_receipts)').all() as Array<{ name: string }>).map(c => c.name));
            const incompleteExpr = receiptCols.has('incomplete') ? 'incomplete' : '0 AS incomplete';
            const unresolvedTsExpr = receiptCols.has('unresolved_ts_offset') ? 'unresolved_ts_offset' : '-1 AS unresolved_ts_offset';
            const selectSql = `SELECT source_id,environment_id,cursor_offset,step_offset,last_modified_sec,step_count,committed_at,${incompleteExpr},${unresolvedTsExpr} FROM sync_receipts`;
            const mapReceiptRow = (row: Record<string, unknown>): SyncReceipt => {
                const unresolvedTsOffset = Number(row.unresolved_ts_offset ?? -1);
                return {
                    source_id: String(row.source_id),
                    environment_id: String(row.environment_id ?? 'local'),
                    cursor_offset: Number(row.cursor_offset ?? 0),
                    step_offset: Number(row.step_offset ?? 0),
                    last_modified_sec: Number(row.last_modified_sec ?? 0),
                    step_count: Number(row.step_count ?? 0),
                    committed_at: Number(row.committed_at ?? 0),
                    ...(Number(row.incomplete ?? 0) === 1 ? { incomplete: true } : {}),
                    ...(Number.isSafeInteger(unresolvedTsOffset) && unresolvedTsOffset >= 0 ? { unresolved_ts_offset: unresolvedTsOffset } : {}),
                };
            };
            const scopedByEnv = Boolean((options as { scopedByEnvironment?: unknown } | undefined)?.scopedByEnvironment);
            const out: Record<string, SyncReceipt> = {};
            for (const row of db.prepare(selectSql).all() as Array<Record<string, unknown>>) {
                const rec = mapReceiptRow(row);
                out[rec.source_id] = rec;
                if (scopedByEnv && rec.environment_id) {
                    out[`${rec.environment_id}::${rec.source_id}`] = rec;
                }
            }
            if (scopedByEnv) {
                const hasEnvReceipts = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='sync_receipts_by_env'").get()?.ok);
                if (hasEnvReceipts) {
                    for (const row of db.prepare(
                        'SELECT source_id,environment_id,cursor_offset,step_offset,last_modified_sec,step_count,committed_at,incomplete,unresolved_ts_offset FROM sync_receipts_by_env'
                    ).all() as Array<Record<string, unknown>>) {
                        const rec = mapReceiptRow(row);
                        if (rec.environment_id) {
                            out[`${rec.environment_id}::${rec.source_id}`] = rec;
                        }
                        if (!out[rec.source_id]) {
                            out[rec.source_id] = rec;
                        }
                    }
                }
            }
            return out;
        }
        if (operation === 'local-source-receipts') {
            if (isUninitializedOrPartialDb(db, version)) {
                return {};
            }
            if (version !== 2)
                throw Error(bt('ledger.err.unsupported_version'));
            const hasLocalReceipts = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='local_source_receipts'").get()?.ok);
            if (!hasLocalReceipts) return {};
            return Object.fromEntries(
                db.prepare('SELECT source_id,mtime_ms,size,wal_mtime_ms,wal_size,projection_version,committed_at FROM local_source_receipts').all().map(row => [
                    String(row.source_id),
                    {
                        source_id: String(row.source_id),
                        mtime_ms: Number(row.mtime_ms ?? 0),
                        size: Number(row.size ?? 0),
                        wal_mtime_ms: Number(row.wal_mtime_ms ?? 0),
                        wal_size: Number(row.wal_size ?? 0),
                        projection_version: Number(row.projection_version ?? 0),
                        committed_at: Number(row.committed_at ?? 0),
                    } satisfies LocalSourceReceipt,
                ])
            );
        }
        const buildQuotaCycleSnapshotFilter = (
            query: QuotaCycleSnapshotQueryOptions = {},
            options?: { hasObservationsTable?: boolean; deferAsOfMinUsedCheck?: boolean }
        ) => {
            const clauses: string[] = [];
            const params: Array<string | number> = [];
            // D13: Unify account identity matching with buildIndexFilterWhere (all / unattributed / email-form accountId / accountEmail)
            const rawAccId = typeof query.accountId === 'string' ? query.accountId.trim() : '';
            const rawAccEmail = typeof query.accountEmail === 'string' ? query.accountEmail.trim().toLowerCase() : '';
            if (rawAccId === 'unattributed') {
                clauses.push("account_id = '' AND account_email_lower = ''");
            } else if ((rawAccId && rawAccId !== 'all') || rawAccEmail) {
                const isEmailFormId = Boolean(rawAccId && rawAccId !== 'all' && rawAccId.includes('@'));
                const targetEmail = rawAccEmail || (isEmailFormId ? rawAccId.toLowerCase() : '');
                if (rawAccId && rawAccId !== 'all' && targetEmail) {
                    if (isEmailFormId) {
                        clauses.push('(account_id = ? OR account_email_lower = ?)');
                        params.push(rawAccId, targetEmail);
                    } else {
                        // D02: Explicit non-empty account_id takes precedence over shared email
                        clauses.push("(account_id = ? OR (account_id = '' AND account_email_lower = ?))");
                        params.push(rawAccId, targetEmail);
                    }
                } else if (targetEmail) {
                    clauses.push('account_email_lower = ?');
                    params.push(targetEmail);
                } else if (rawAccId && rawAccId !== 'all') {
                    clauses.push('account_id = ?');
                    params.push(rawAccId);
                }
            }
            if (typeof query.poolKey === 'string' && query.poolKey.trim()) {
                clauses.push('pool_key = ?');
                params.push(query.poolKey.trim().toLowerCase());
            }
            if (query.windowKind === '5h' || query.windowKind === 'weekly' || query.windowKind === 'daily') {
                clauses.push('window_kind = ?');
                params.push(query.windowKind);
            }
            if (typeof query.sinceResetSec === 'number' && Number.isFinite(query.sinceResetSec)) {
                clauses.push('cycle_reset_sec >= ?');
                params.push(Math.floor(query.sinceResetSec));
            }
            if (typeof query.sinceResetExclusiveSec === 'number' && Number.isFinite(query.sinceResetExclusiveSec)) {
                clauses.push('cycle_reset_sec > ?');
                params.push(Math.floor(query.sinceResetExclusiveSec));
            }
            if (typeof query.untilResetSec === 'number' && Number.isFinite(query.untilResetSec)) {
                clauses.push('cycle_reset_sec <= ?');
                params.push(Math.floor(query.untilResetSec));
            }
            if (typeof query.maxCycleStartSec === 'number' && Number.isFinite(query.maxCycleStartSec)) {
                clauses.push('cycle_start_sec < ?');
                params.push(Math.floor(query.maxCycleStartSec));
            }
            if (typeof query.maxObservedAtSec === 'number' && Number.isFinite(query.maxObservedAtSec)) {
                clauses.push('first_observed_at < ?');
                params.push(Math.floor(query.maxObservedAtSec));
            }
            if (typeof query.maxPeakObservedAtSec === 'number' && Number.isFinite(query.maxPeakObservedAtSec)) {
                const cutoff = Math.floor(query.maxPeakObservedAtSec);
                if (options?.hasObservationsTable) {
                    // P1-02: Keep cycles that have valid observations before `cutoff` even if a later observation updated peak_observed_at
                    clauses.push('(peak_observed_at < ? OR EXISTS (SELECT 1 FROM quota_cycle_snapshot_observations obs WHERE obs.snapshot_key = quota_cycle_snapshots.snapshot_key AND obs.observed_at < ?))');
                    params.push(cutoff, cutoff);
                } else {
                    clauses.push('peak_observed_at < ?');
                    params.push(cutoff);
                }
            }
            if (!options?.deferAsOfMinUsedCheck && typeof query.minUsedPct === 'number' && Number.isFinite(query.minUsedPct) && query.minUsedPct > 0) {
                clauses.push('max_used_pct >= ?');
                params.push(query.minUsedPct);
            }
            // D25: Non-destructively exclude historically persisted contradictory or out-of-window rows before LIMIT
            clauses.push('cycle_reset_sec > cycle_start_sec');
            clauses.push('min_remaining_pct >= 0 AND min_remaining_pct <= 100 AND max_used_pct >= 0 AND max_used_pct <= 100');
            clauses.push('ABS((min_remaining_pct + max_used_pct) - 100) <= 0.15');
            clauses.push('peak_observed_at >= cycle_start_sec - 180 AND peak_observed_at <= cycle_reset_sec + 60');
            return { whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '', params };
        };
        const getObservationSelectClause = (conn: DatabaseSync): string => {
            try {
                const cols = new Set(
                    (conn.prepare('PRAGMA table_info(quota_cycle_snapshot_observations)').all() as Array<{ name?: unknown }>).map(c => String(c.name ?? ''))
                );
                if (cols.has('has_meta')) {
                    return 'observed_at, remaining_pct, subscription_tier, environment_kind, environment_id, pool_display_name, is_standalone, included_subfamilies, excluded_subfamilies, cycle_start_sec, cycle_reset_sec, has_meta';
                }
            } catch {}
            return 'observed_at, remaining_pct, NULL AS subscription_tier, NULL AS environment_kind, NULL AS environment_id, NULL AS pool_display_name, NULL AS is_standalone, NULL AS included_subfamilies, NULL AS excluded_subfamilies, NULL AS cycle_start_sec, NULL AS cycle_reset_sec, 0 AS has_meta';
        };
        const reconstructSnapshotAsOf = (
            _conn: DatabaseSync,
            snap: QuotaCycleSnapshotRow,
            asOfCutoffSec: number | undefined,
            obsStmt: ReturnType<DatabaseSync['prepare']> | null,
        ): QuotaCycleSnapshotRow | null => {
            if (asOfCutoffSec === undefined || !Number.isFinite(asOfCutoffSec)) return snap;
            const cutoff = Math.floor(asOfCutoffSec);
            if (snap.first_observed_at >= cutoff) return null;
            if (snap.peak_observed_at < cutoff && snap.last_observed_at < cutoff) {
                return snap;
            }
            if (!obsStmt) {
                return snap.peak_observed_at < cutoff ? snap : null;
            }
            const obsRows = obsStmt.all(snap.snapshot_key, cutoff) as Array<{
                observed_at?: unknown;
                remaining_pct?: unknown;
                subscription_tier?: unknown;
                environment_kind?: unknown;
                environment_id?: unknown;
                pool_display_name?: unknown;
                is_standalone?: unknown;
                included_subfamilies?: unknown;
                excluded_subfamilies?: unknown;
                cycle_start_sec?: unknown;
                cycle_reset_sec?: unknown;
                has_meta?: unknown;
            }>;
            if (obsRows.length === 0) {
                return snap.peak_observed_at < cutoff ? snap : null;
            }
            const parseArraySafe = (raw: unknown, fallback: string[]): string[] => {
                if (typeof raw !== 'string' || !raw) return fallback;
                try {
                    const parsed = JSON.parse(raw);
                    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : fallback;
                } catch {
                    return fallback;
                }
            };
            let minRem = Number.POSITIVE_INFINITY;
            let peakAt = 0;
            let firstAt = Number.POSITIVE_INFINITY;
            let lastAt = 0;
            let latestRem = 100;
            let latestMetaObs: (typeof obsRows)[number] | null = null;
            for (const obs of obsRows) {
                const at = Number(obs.observed_at ?? 0);
                const rem = Number(obs.remaining_pct ?? 100);
                if (!Number.isFinite(at) || at <= 0 || !Number.isFinite(rem) || rem < 0 || rem > 100) continue;
                if (at < firstAt) firstAt = at;
                if (at >= lastAt) {
                    lastAt = at;
                    latestRem = rem;
                    latestMetaObs = obs;
                }
                if (rem < minRem - 0.000001) {
                    minRem = rem;
                    peakAt = at;
                }
            }
            let effectiveTier = snap.subscription_tier;
            let effectiveEnvKind = snap.environment_kind;
            let effectiveEnvId = snap.environment_id;
            let effectivePoolDisplayName = snap.pool_display_name;
            let effectiveIsStandalone = snap.is_standalone;
            let effectiveIncluded = snap.included_subfamilies;
            let effectiveExcluded = snap.excluded_subfamilies;
            let effectiveCycleStart = snap.cycle_start_sec;
            let effectiveCycleReset = snap.cycle_reset_sec;
            if (snap.last_observed_at >= cutoff && latestMetaObs) {
                if (Number(latestMetaObs.has_meta ?? 0) === 1) {
                    effectiveTier = typeof latestMetaObs.subscription_tier === 'string' ? latestMetaObs.subscription_tier : '';
                    if (latestMetaObs.environment_kind === 'ssh' || latestMetaObs.environment_kind === 'local') {
                        effectiveEnvKind = latestMetaObs.environment_kind;
                    }
                    if (typeof latestMetaObs.environment_id === 'string' && latestMetaObs.environment_id) {
                        effectiveEnvId = latestMetaObs.environment_id;
                    }
                    if (typeof latestMetaObs.pool_display_name === 'string' && latestMetaObs.pool_display_name) {
                        effectivePoolDisplayName = latestMetaObs.pool_display_name;
                    }
                    if (latestMetaObs.is_standalone !== null && latestMetaObs.is_standalone !== undefined) {
                        effectiveIsStandalone = Number(latestMetaObs.is_standalone) === 1;
                    }
                    effectiveIncluded = parseArraySafe(latestMetaObs.included_subfamilies, effectiveIncluded);
                    effectiveExcluded = parseArraySafe(latestMetaObs.excluded_subfamilies, effectiveExcluded);
                    const obsStart = Number(latestMetaObs.cycle_start_sec ?? 0);
                    const obsReset = Number(latestMetaObs.cycle_reset_sec ?? 0);
                    if (Number.isFinite(obsStart) && Number.isFinite(obsReset) && obsReset > obsStart) {
                        effectiveCycleStart = obsStart;
                        effectiveCycleReset = obsReset;
                    }
                } else {
                    // 历史未携带时间点元数据的观测在主行已被未来观测覆盖时，不能沿用截止点后的订阅档位
                    effectiveTier = '';
                }
            }
            if (!Number.isFinite(minRem) || peakAt <= 0 || peakAt < effectiveCycleStart - 180 || peakAt > effectiveCycleReset + 60) {
                return null;
            }
            // H-68: Match write-side 4-decimal precision (roundPct4) so historical replay never drifts across thresholds.
            const maxUsed = Math.round((100 - minRem) * 10_000) / 10_000;
            return {
                ...snap,
                subscription_tier: effectiveTier,
                environment_kind: effectiveEnvKind,
                environment_id: effectiveEnvId,
                pool_display_name: effectivePoolDisplayName,
                is_standalone: effectiveIsStandalone,
                included_subfamilies: effectiveIncluded,
                excluded_subfamilies: effectiveExcluded,
                cycle_start_sec: effectiveCycleStart,
                cycle_reset_sec: effectiveCycleReset,
                min_remaining_pct: minRem,
                latest_remaining_pct: latestRem,
                max_used_pct: maxUsed,
                first_observed_at: Number.isFinite(firstAt) ? firstAt : snap.first_observed_at,
                last_observed_at: lastAt > 0 ? lastAt : snap.last_observed_at,
                peak_observed_at: peakAt,
                observation_count: obsRows.length,
            };
        };
        const countQuotaCycleSnapshots = (
            conn: DatabaseSync,
            query: QuotaCycleSnapshotQueryOptions = {},
            minUsedThreshold = 10,
        ): { totalSnapshotCount: number; filteredLowSampleCount: number } => {
            const hasSnapshots = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='quota_cycle_snapshots'").get()?.ok);
            if (!hasSnapshots) return { totalSnapshotCount: 0, filteredLowSampleCount: 0 };
            const hasObsTable = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='quota_cycle_snapshot_observations'").get()?.ok);
            const cutoff = typeof query.maxPeakObservedAtSec === 'number' && Number.isFinite(query.maxPeakObservedAtSec)
                ? Math.floor(query.maxPeakObservedAtSec)
                : undefined;
            const { whereSql, params } = buildQuotaCycleSnapshotFilter(
                { ...query, minUsedPct: undefined },
                { hasObservationsTable: hasObsTable }
            );
            if (cutoff === undefined || !hasObsTable) {
                const row = conn.prepare(
                    `SELECT COUNT(*) AS total_cnt, COALESCE(SUM(CASE WHEN max_used_pct < ? THEN 1 ELSE 0 END), 0) AS low_cnt FROM quota_cycle_snapshots ${whereSql}`
                ).get(minUsedThreshold, ...params) as { total_cnt?: unknown; low_cnt?: unknown } | undefined;
                return {
                    totalSnapshotCount: Number(row?.total_cnt ?? 0),
                    filteredLowSampleCount: Number(row?.low_cnt ?? 0),
                };
            }
            // Fast SQL count for rows entirely before cutoff, plus exact observation reconstruction only for straddling rows
            const directRow = conn.prepare(
                `SELECT COUNT(*) AS total_cnt, COALESCE(SUM(CASE WHEN max_used_pct < ? THEN 1 ELSE 0 END), 0) AS low_cnt FROM quota_cycle_snapshots ${whereSql} AND peak_observed_at < ? AND last_observed_at < ?`
            ).get(minUsedThreshold, ...params, cutoff, cutoff) as { total_cnt?: unknown; low_cnt?: unknown } | undefined;
            let totalSnapshotCount = Number(directRow?.total_cnt ?? 0);
            let filteredLowSampleCount = Number(directRow?.low_cnt ?? 0);
            const obsStmt = conn.prepare(
                `SELECT ${getObservationSelectClause(conn)} FROM quota_cycle_snapshot_observations WHERE snapshot_key = ? AND observed_at < ? ORDER BY observed_at ASC`
            );
            const straddlingRows = conn.prepare(
                `SELECT snapshot_key,account_id,account_email,account_email_lower,subscription_tier,environment_kind,environment_id,pool_key,pool_display_name,is_standalone,included_subfamilies,excluded_subfamilies,window_kind,cycle_start_sec,cycle_reset_sec,cycle_bucket_sec,min_remaining_pct,latest_remaining_pct,max_used_pct,first_observed_at,last_observed_at,peak_observed_at,observation_count,source FROM quota_cycle_snapshots ${whereSql} AND (peak_observed_at >= ? OR last_observed_at >= ?)`
            ).all(...params, cutoff, cutoff) as Array<Record<string, unknown>>;
            for (const raw of straddlingRows) {
                const reconstructed = reconstructSnapshotAsOf(conn, mapQuotaCycleSnapshotRow(raw), cutoff, obsStmt);
                if (!reconstructed) continue;
                totalSnapshotCount += 1;
                if (reconstructed.max_used_pct < minUsedThreshold) {
                    filteredLowSampleCount += 1;
                }
            }
            return { totalSnapshotCount, filteredLowSampleCount };
        };
        const mapQuotaCycleSnapshotRow = (row: Record<string, unknown>): QuotaCycleSnapshotRow => {
            const parseStringArray = (raw: unknown): string[] => {
                if (typeof raw !== 'string' || !raw) return [];
                try {
                    const parsed = JSON.parse(raw);
                    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
                } catch {
                    return [];
                }
            };
            return {
                snapshot_key: String(row.snapshot_key),
                account_id: String(row.account_id ?? ''),
                account_email: String(row.account_email ?? ''),
                account_email_lower: String(row.account_email_lower ?? ''),
                subscription_tier: String(row.subscription_tier ?? ''),
                environment_kind: String(row.environment_kind) === 'ssh' ? 'ssh' : 'local',
                environment_id: String(row.environment_id ?? 'local'),
                pool_key: String(row.pool_key),
                pool_display_name: String(row.pool_display_name ?? ''),
                is_standalone: Number(row.is_standalone ?? 0) === 1,
                included_subfamilies: parseStringArray(row.included_subfamilies),
                excluded_subfamilies: parseStringArray(row.excluded_subfamilies),
                window_kind: (row.window_kind === 'weekly' || row.window_kind === 'daily' ? row.window_kind : '5h'),
                cycle_start_sec: Number(row.cycle_start_sec ?? 0),
                cycle_reset_sec: Number(row.cycle_reset_sec ?? 0),
                cycle_bucket_sec: Number(row.cycle_bucket_sec ?? 0),
                min_remaining_pct: Number(row.min_remaining_pct ?? 100),
                latest_remaining_pct: Number(row.latest_remaining_pct ?? 100),
                max_used_pct: Number(row.max_used_pct ?? 0),
                first_observed_at: Number(row.first_observed_at ?? 0),
                last_observed_at: Number(row.last_observed_at ?? 0),
                peak_observed_at: Number(row.peak_observed_at ?? 0),
                observation_count: Number(row.observation_count ?? 1),
                source: String(row.source ?? 'live'),
            };
        };
        const readQuotaCycleSnapshotRows = (conn: DatabaseSync, query: QuotaCycleSnapshotQueryOptions = {}): QuotaCycleSnapshotRow[] => {
            const hasSnapshots = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='quota_cycle_snapshots'").get()?.ok);
            if (!hasSnapshots) return [];
            const hasObsTable = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='quota_cycle_snapshot_observations'").get()?.ok);
            const cutoff = typeof query.maxPeakObservedAtSec === 'number' && Number.isFinite(query.maxPeakObservedAtSec)
                ? Math.floor(query.maxPeakObservedAtSec)
                : undefined;
            const minUsed = typeof query.minUsedPct === 'number' && Number.isFinite(query.minUsedPct) && query.minUsedPct > 0
                ? query.minUsedPct
                : 0;
            const { whereSql, params } = buildQuotaCycleSnapshotFilter(query, {
                hasObservationsTable: hasObsTable,
                deferAsOfMinUsedCheck: cutoff !== undefined && hasObsTable && minUsed > 0,
            });
            const obsStmt = cutoff !== undefined && hasObsTable
                ? conn.prepare(`SELECT ${getObservationSelectClause(conn)} FROM quota_cycle_snapshot_observations WHERE snapshot_key = ? AND observed_at < ? ORDER BY observed_at ASC`)
                : null;
            const limit = typeof query.limit === 'number' && Number.isFinite(query.limit) && query.limit > 0
                ? Math.min(5000, Math.floor(query.limit))
                : 1000;
            // Query newest cycles first (DESC LIMIT) then re-sort ASC so long-running ledgers never truncate latest cycles.
            // H-75: When cutoff + post-filter minUsed is active, page via cursor until `limit` matching rows are collected
            // so unfiltered rows above the cutoff never evict valid cycles below `limit`.
            const rows: QuotaCycleSnapshotRow[] = [];
            if (cutoff !== undefined && hasObsTable && minUsed > 0) {
                const pageSize = Math.min(500, Math.max(limit * 2, 100));
                const baseWhere = whereSql ? `${whereSql} AND` : 'WHERE';
                const pageSql = `SELECT snapshot_key,account_id,account_email,account_email_lower,subscription_tier,environment_kind,environment_id,pool_key,pool_display_name,is_standalone,included_subfamilies,excluded_subfamilies,window_kind,cycle_start_sec,cycle_reset_sec,cycle_bucket_sec,min_remaining_pct,latest_remaining_pct,max_used_pct,first_observed_at,last_observed_at,peak_observed_at,observation_count,source FROM quota_cycle_snapshots ${baseWhere} (cycle_reset_sec < ? OR (cycle_reset_sec = ? AND (pool_key < ? OR (pool_key = ? AND snapshot_key < ?)))) ORDER BY cycle_reset_sec DESC, pool_key DESC, snapshot_key DESC LIMIT ?`;
                const firstPageSql = `SELECT snapshot_key,account_id,account_email,account_email_lower,subscription_tier,environment_kind,environment_id,pool_key,pool_display_name,is_standalone,included_subfamilies,excluded_subfamilies,window_kind,cycle_start_sec,cycle_reset_sec,cycle_bucket_sec,min_remaining_pct,latest_remaining_pct,max_used_pct,first_observed_at,last_observed_at,peak_observed_at,observation_count,source FROM quota_cycle_snapshots ${whereSql} ORDER BY cycle_reset_sec DESC, pool_key DESC, snapshot_key DESC LIMIT ?`;
                const firstStmt = conn.prepare(firstPageSql);
                const pageStmt = conn.prepare(pageSql);
                let cursor: { resetSec: number; poolKey: string; snapshotKey: string } | null = null;
                while (rows.length < limit) {
                    const batch = (cursor === null
                        ? firstStmt.all(...params, pageSize)
                        : pageStmt.all(...params, cursor.resetSec, cursor.resetSec, cursor.poolKey, cursor.poolKey, cursor.snapshotKey, pageSize)
                    ) as Array<Record<string, unknown>>;
                    if (batch.length === 0) break;
                    for (const rawRow of batch) {
                        const snap = mapQuotaCycleSnapshotRow(rawRow);
                        const effective = reconstructSnapshotAsOf(conn, snap, cutoff, obsStmt);
                        if (!effective) continue;
                        if (effective.max_used_pct < minUsed) continue;
                        rows.push(effective);
                        if (rows.length >= limit) break;
                    }
                    if (batch.length < pageSize) break;
                    const last = mapQuotaCycleSnapshotRow(batch[batch.length - 1]!);
                    cursor = { resetSec: last.cycle_reset_sec, poolKey: last.pool_key, snapshotKey: last.snapshot_key };
                }
            } else {
                const sql = `SELECT snapshot_key,account_id,account_email,account_email_lower,subscription_tier,environment_kind,environment_id,pool_key,pool_display_name,is_standalone,included_subfamilies,excluded_subfamilies,window_kind,cycle_start_sec,cycle_reset_sec,cycle_bucket_sec,min_remaining_pct,latest_remaining_pct,max_used_pct,first_observed_at,last_observed_at,peak_observed_at,observation_count,source FROM quota_cycle_snapshots ${whereSql} ORDER BY cycle_reset_sec DESC, pool_key DESC, snapshot_key DESC LIMIT ?`;
                const rawRows = (conn.prepare(sql).all(...params, limit) as Array<Record<string, unknown>>).map(mapQuotaCycleSnapshotRow);
                for (const snap of rawRows) {
                    const effective = reconstructSnapshotAsOf(conn, snap, cutoff, obsStmt);
                    if (!effective) continue;
                    if (minUsed > 0 && effective.max_used_pct < minUsed) continue;
                    rows.push(effective);
                }
            }
            rows.sort((a, b) => a.cycle_reset_sec - b.cycle_reset_sec || a.pool_key.localeCompare(b.pool_key) || a.snapshot_key.localeCompare(b.snapshot_key));
            return rows;
        };
        // D07: Cursor-paginated quota snapshot reader for Insights reports.
        // Pre-screens snapshots for matching in-cutoff events before applying the 5,000-row result budget so thousands
        // of eventless cycles from other accounts or web-only usage never evict earlier valid cycles.
        const readQuotaCycleSnapshotsForInsights = (
            conn: DatabaseSync,
            query: QuotaCycleSnapshotQueryOptions,
            asOfExclusiveSec: number,
            useIndex: boolean,
            identityPairs: Iterable<readonly [string, string]> | undefined,
        ): QuotaCycleSnapshotRow[] => {
            const hasSnapshots = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='quota_cycle_snapshots'").get()?.ok);
            if (!hasSnapshots) return [];
            const hasObsTable = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='quota_cycle_snapshot_observations'").get()?.ok);
            const cutoff = typeof query.maxPeakObservedAtSec === 'number' && Number.isFinite(query.maxPeakObservedAtSec)
                ? Math.floor(query.maxPeakObservedAtSec)
                : undefined;
            const minUsed = typeof query.minUsedPct === 'number' && Number.isFinite(query.minUsedPct) && query.minUsedPct > 0
                ? query.minUsedPct
                : 0;
            const { whereSql, params } = buildQuotaCycleSnapshotFilter(query, {
                hasObservationsTable: hasObsTable,
                deferAsOfMinUsedCheck: cutoff !== undefined && hasObsTable && minUsed > 0,
            });
            const obsStmt = cutoff !== undefined && hasObsTable
                ? conn.prepare(`SELECT ${getObservationSelectClause(conn)} FROM quota_cycle_snapshot_observations WHERE snapshot_key = ? AND observed_at < ? ORDER BY observed_at ASC`)
                : null;
            const maxMatchedRows = typeof query.limit === 'number' && Number.isFinite(query.limit) && query.limit > 0
                ? Math.min(5000, Math.floor(query.limit))
                : 5000;
            const pageSize = 2000;
            const cols = 'snapshot_key,account_id,account_email,account_email_lower,subscription_tier,environment_kind,environment_id,pool_key,pool_display_name,is_standalone,included_subfamilies,excluded_subfamilies,window_kind,cycle_start_sec,cycle_reset_sec,cycle_bucket_sec,min_remaining_pct,latest_remaining_pct,max_used_pct,first_observed_at,last_observed_at,peak_observed_at,observation_count,source';
            const firstPageSql = `SELECT ${cols} FROM quota_cycle_snapshots ${whereSql} ORDER BY cycle_reset_sec DESC, pool_key DESC, snapshot_key DESC LIMIT ?`;
            const nextPageWhere = whereSql
                ? `${whereSql} AND (cycle_reset_sec < ? OR (cycle_reset_sec = ? AND (pool_key < ? OR (pool_key = ? AND snapshot_key < ?))))`
                : 'WHERE (cycle_reset_sec < ? OR (cycle_reset_sec = ? AND (pool_key < ? OR (pool_key = ? AND snapshot_key < ?))))';
            const nextPageSql = `SELECT ${cols} FROM quota_cycle_snapshots ${nextPageWhere} ORDER BY cycle_reset_sec DESC, pool_key DESC, snapshot_key DESC LIMIT ?`;
            const firstStmt = conn.prepare(firstPageSql);
            const nextStmt = conn.prepare(nextPageSql);

            // Build unambiguous 1:1 identity lookup from preloaded event_index pairs so E03 ID-only/email-only rows match
            const emailToIds = new Map<string, Set<string>>();
            const idToEmails = new Map<string, Set<string>>();
            if (identityPairs) {
                for (const [aid, aem] of identityPairs) {
                    const ids = emailToIds.get(aem) ?? new Set<string>();
                    ids.add(aid);
                    emailToIds.set(aem, ids);
                    const ems = idToEmails.get(aid) ?? new Set<string>();
                    ems.add(aem);
                    idToEmails.set(aid, ems);
                }
            }

            const probeIndexByIdAndEmail = useIndex
                ? conn.prepare(
                    "SELECT 1 AS ok FROM event_index WHERE is_synthetic = 0 AND timestamp >= ? AND timestamp <= ? AND timestamp < ? AND (account_id = ? OR (account_id = '' AND account_email_lower = ?)) LIMIT 1"
                )
                : null;
            const probeIndexByIdOnly = useIndex
                ? conn.prepare(
                    'SELECT 1 AS ok FROM event_index WHERE is_synthetic = 0 AND timestamp >= ? AND timestamp <= ? AND timestamp < ? AND account_id = ? LIMIT 1'
                )
                : null;
            const probeIndexByEmailOnly = useIndex
                ? conn.prepare(
                    'SELECT 1 AS ok FROM event_index WHERE is_synthetic = 0 AND timestamp >= ? AND timestamp <= ? AND timestamp < ? AND account_email_lower = ? LIMIT 1'
                )
                : null;
            const probeIndexAnon = useIndex
                ? conn.prepare(
                    "SELECT 1 AS ok FROM event_index WHERE is_synthetic = 0 AND timestamp >= ? AND timestamp <= ? AND timestamp < ? AND account_id = '' AND account_email_lower = '' LIMIT 1"
                )
                : null;
            const probeFallbackEventsTime = !useIndex
                ? conn.prepare(
                    'SELECT 1 AS ok FROM events WHERE timestamp >= ? AND timestamp <= ? AND timestamp < ? LIMIT 1'
                )
                : null;

            const hasPotentialMatchingEvent = (snap: QuotaCycleSnapshotRow): boolean => {
                const winStart = snap.cycle_start_sec - 60;
                const winEnd = Math.min(snap.cycle_reset_sec, snap.peak_observed_at + 120);
                if (winEnd < winStart) return false;
                if (!useIndex) {
                    return Boolean(probeFallbackEventsTime!.get(winStart, winEnd, asOfExclusiveSec)?.ok);
                }
                let aid = snap.account_id.trim();
                let aem = snap.account_email_lower.trim().toLowerCase();
                const emailConflict = Boolean(aem && (emailToIds.get(aem)?.size ?? 0) > 1);
                if (!aid && aem && !emailConflict) {
                    const ids = emailToIds.get(aem);
                    if (ids && ids.size === 1) aid = [...ids][0]!;
                }
                if (aid && !aem) {
                    const ems = idToEmails.get(aid);
                    if (ems && ems.size === 1) {
                        const onlyEm = [...ems][0]!;
                        if ((emailToIds.get(onlyEm)?.size ?? 0) <= 1) aem = onlyEm;
                    }
                }
                if (aid && aem && !emailConflict) {
                    return Boolean(probeIndexByIdAndEmail!.get(winStart, winEnd, asOfExclusiveSec, aid, aem)?.ok);
                }
                if (aid) {
                    return Boolean(probeIndexByIdOnly!.get(winStart, winEnd, asOfExclusiveSec, aid)?.ok);
                }
                if (aem) {
                    return Boolean(probeIndexByEmailOnly!.get(winStart, winEnd, asOfExclusiveSec, aem)?.ok);
                }
                return Boolean(probeIndexAnon!.get(winStart, winEnd, asOfExclusiveSec)?.ok);
            };

            const matched: QuotaCycleSnapshotRow[] = [];
            let cursor: { reset: number; pool: string; key: string } | null = null;
            while (matched.length < maxMatchedRows) {
                const rawPage = (cursor === null
                    ? firstStmt.all(...params, pageSize)
                    : nextStmt.all(...params, cursor.reset, cursor.reset, cursor.pool, cursor.pool, cursor.key, pageSize)
                ) as Array<Record<string, unknown>>;
                if (rawPage.length === 0) break;
                for (const rawRow of rawPage) {
                    const mapped = mapQuotaCycleSnapshotRow(rawRow);
                    const snap = reconstructSnapshotAsOf(conn, mapped, cutoff, obsStmt);
                    if (!snap) continue;
                    if (minUsed > 0 && snap.max_used_pct < minUsed) continue;
                    if (hasPotentialMatchingEvent(snap)) {
                        matched.push(snap);
                        if (matched.length >= maxMatchedRows) break;
                    }
                }
                if (rawPage.length < pageSize) break;
                const last = rawPage[rawPage.length - 1]!;
                cursor = {
                    reset: Number(last.cycle_reset_sec ?? 0),
                    pool: String(last.pool_key ?? ''),
                    key: String(last.snapshot_key ?? ''),
                };
            }
            matched.sort((a, b) => a.cycle_reset_sec - b.cycle_reset_sec || a.pool_key.localeCompare(b.pool_key) || a.snapshot_key.localeCompare(b.snapshot_key));
            return matched;
        };
        const buildIndexFilterWhere = buildEventIndexFilterWhere;
        const isEventIndexReadyForInsights = (conn: DatabaseSync): boolean => {
            const hasRevisions = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='event_revisions'").get()?.ok);
            const currentRev = hasRevisions
                ? Number(conn.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0)
                : 0;
            return isEventIndexCurrent(conn, currentRev);
        };
        const ADAPTIVE_ORDERED_STREAM_ROW_THRESHOLD = 90_000;
        const mergeScopeRollupRows = (
            rows: Array<{
                account_id?: unknown;
                account_email_lower?: unknown;
                env_kind?: unknown;
                env_id?: unknown;
                env_label?: unknown;
                tok?: unknown;
                req?: unknown;
            }>,
        ): LedgerScopeRollup => {
            const accMap = new Map<string, LedgerScopeRollupAccount>();
            const envMap = new Map<string, LedgerScopeRollupEnvironment>();
            for (const row of rows) {
                const aid = typeof row.account_id === 'string' ? row.account_id.trim() : '';
                const aem = typeof row.account_email_lower === 'string' ? row.account_email_lower.trim().toLowerCase() : '';
                const tok = Math.max(0, Number(row.tok ?? 0));
                const req = Math.max(0, Number(row.req ?? 0));
                const accKey = `${aid}\0${aem}`;
                const prevAcc = accMap.get(accKey);
                if (prevAcc) {
                    prevAcc.total_tokens += tok;
                    prevAcc.request_count += req;
                } else {
                    accMap.set(accKey, { account_id: aid, account_email_lower: aem, total_tokens: tok, request_count: req });
                }
                const kind: 'local' | 'ssh' = String(row.env_kind) === 'ssh' ? 'ssh' : 'local';
                const eid = kind === 'local' ? 'local' : String(row.env_id ?? '').trim();
                const elabel = typeof row.env_label === 'string' ? row.env_label.trim() : '';
                if (eid) {
                    const prevEnv = envMap.get(eid);
                    if (prevEnv) {
                        prevEnv.total_tokens += tok;
                        prevEnv.request_count += req;
                        if (!prevEnv.env_label && elabel) prevEnv.env_label = elabel;
                    } else {
                        envMap.set(eid, { env_kind: kind, env_id: eid, env_label: elabel, total_tokens: tok, request_count: req });
                    }
                }
            }
            return {
                accounts: [...accMap.values()],
                environments: [...envMap.values()],
            };
        };
        const preloadInsightsMetaFromIndex = (
            conn: DatabaseSync,
            queryOpts: InsightsQueryOptions,
            windowStartSec: number | null,
            asOfExclusiveSec: number,
        ): { meta: InsightsPreloadedMeta; windowRowCount: number; scopeRollup?: LedgerScopeRollup } => {
            const fullFilt = buildIndexFilterWhere(queryOpts, '', conn);
            const accOnlyFilt = buildIndexFilterWhere({
                accountId: queryOpts.accountId,
                accountEmail: queryOpts.accountEmail,
            }, '', conn);
            const filterEnvId = (queryOpts.environmentId ?? 'all').trim() || 'all';
            const years = new Set<number>();
            let hasSsh = false;
            const envTotalsMap = new Map<string, { id: string; kind: 'local' | 'ssh'; total_tokens: number; request_count: number }>();
            const pairKeySet = new Set<string>();
            const accountIdentityPairs: Array<readonly [string, string]> = [];
            let windowRowCount = 0;
            let scopeRollup: LedgerScopeRollup | undefined;

            const addEnvTotal = (kind: 'local' | 'ssh', id: string, tok: number, req: number) => {
                if (!id) return;
                const prev = envTotalsMap.get(id);
                if (prev) {
                    prev.total_tokens += tok;
                    prev.request_count += req;
                } else {
                    envTotalsMap.set(id, { id, kind, total_tokens: tok, request_count: req });
                }
            };

            if (accOnlyFilt.clauses.length === 0) {
                // Single-pass merged rollup: computes years, hasSsh, envTotals, accountIdentityPairs, windowRowCount, and scopeRollup in ONE scan.
                const inWinExpr = windowStartSec !== null ? 'CASE WHEN timestamp >= ? THEN 1 ELSE 0 END' : '1';
                const sql = `SELECT env_kind, env_id, env_label, account_id, account_email_lower,
                                    CAST(strftime('%Y', timestamp, 'unixepoch', 'localtime') AS INTEGER) AS y,
                                    ${inWinExpr} AS in_win,
                                    COALESCE(SUM(total_tokens), 0) AS tok,
                                    COUNT(*) AS req
                             FROM event_index
                             WHERE is_synthetic = 0 AND timestamp > 0 AND timestamp < ?
                             GROUP BY env_kind, env_id, env_label, account_id, account_email_lower, y, in_win`;
                const rows = (windowStartSec !== null
                    ? conn.prepare(sql).all(windowStartSec, asOfExclusiveSec)
                    : conn.prepare(sql).all(asOfExclusiveSec)) as Array<{
                        env_kind?: unknown;
                        env_id?: unknown;
                        env_label?: unknown;
                        account_id?: unknown;
                        account_email_lower?: unknown;
                        y?: unknown;
                        in_win?: unknown;
                        tok?: unknown;
                        req?: unknown;
                    }>;
                for (const row of rows) {
                    const kind: 'local' | 'ssh' = String(row.env_kind) === 'ssh' ? 'ssh' : 'local';
                    const eid = kind === 'local' ? 'local' : String(row.env_id ?? '').trim();
                    const tok = Math.max(0, Number(row.tok ?? 0));
                    const req = Math.max(0, Number(row.req ?? 0));
                    const inWin = Number(row.in_win ?? 0) === 1;
                    if (kind === 'ssh') hasSsh = true;
                    const envMatches = matchesInsightEnvironmentFilter(kind, eid, filterEnvId);
                    if (envMatches) {
                        const y = Number(row.y);
                        if (Number.isInteger(y) && y >= 2020 && y <= 2100) years.add(y);
                        if (inWin) windowRowCount += req;
                    }
                    if (inWin && eid) {
                        addEnvTotal(kind, eid, tok, req);
                    }
                    const aid = typeof row.account_id === 'string' ? row.account_id.trim() : '';
                    const aem = typeof row.account_email_lower === 'string' ? row.account_email_lower.trim().toLowerCase() : '';
                    if (aid && aem) {
                        const pk = `${aid}\0${aem}`;
                        if (!pairKeySet.has(pk)) {
                            pairKeySet.add(pk);
                            accountIdentityPairs.push([aid, aem]);
                        }
                    }
                }
                if (queryOpts.includeScopeRollup) {
                    scopeRollup = mergeScopeRollupRows(rows);
                }
            } else {
                const inWinExpr = windowStartSec !== null ? 'CASE WHEN timestamp >= ? THEN 1 ELSE 0 END' : '1';
                const accWhere = ['is_synthetic = 0', 'timestamp > 0', 'timestamp < ?', ...accOnlyFilt.clauses].join(' AND ');
                const sql = `SELECT env_kind, env_id,
                                    CAST(strftime('%Y', timestamp, 'unixepoch', 'localtime') AS INTEGER) AS y,
                                    ${inWinExpr} AS in_win,
                                    COALESCE(SUM(total_tokens), 0) AS tok,
                                    COUNT(*) AS req
                             FROM event_index
                             WHERE ${accWhere}
                             GROUP BY env_kind, env_id, y, in_win`;
                const params: Array<string | number> = windowStartSec !== null
                    ? [windowStartSec, asOfExclusiveSec, ...accOnlyFilt.params]
                    : [asOfExclusiveSec, ...accOnlyFilt.params];
                for (const row of conn.prepare(sql).all(...params) as Array<{
                    env_kind?: unknown;
                    env_id?: unknown;
                    y?: unknown;
                    in_win?: unknown;
                    tok?: unknown;
                    req?: unknown;
                }>) {
                    const kind: 'local' | 'ssh' = String(row.env_kind) === 'ssh' ? 'ssh' : 'local';
                    const eid = kind === 'local' ? 'local' : String(row.env_id ?? '').trim();
                    const tok = Math.max(0, Number(row.tok ?? 0));
                    const req = Math.max(0, Number(row.req ?? 0));
                    const inWin = Number(row.in_win ?? 0) === 1;
                    if (kind === 'ssh') hasSsh = true;
                    if (matchesInsightEnvironmentFilter(kind, eid, filterEnvId)) {
                        const y = Number(row.y);
                        if (Number.isInteger(y) && y >= 2020 && y <= 2100) years.add(y);
                        if (inWin) windowRowCount += req;
                    }
                    if (inWin && eid) {
                        addEnvTotal(kind, eid, tok, req);
                    }
                }
                if (queryOpts.includeScopeRollup) {
                    const globalRows = conn.prepare(
                        `SELECT account_id, account_email_lower, env_kind, env_id, env_label,
                                COALESCE(SUM(total_tokens), 0) AS tok, COUNT(*) AS req
                         FROM event_index
                         WHERE is_synthetic = 0 AND timestamp > 0 AND timestamp < ?
                         GROUP BY account_id, account_email_lower, env_kind, env_id, env_label`
                    ).all(asOfExclusiveSec) as Array<{
                        account_id?: unknown;
                        account_email_lower?: unknown;
                        env_kind?: unknown;
                        env_id?: unknown;
                        env_label?: unknown;
                        tok?: unknown;
                        req?: unknown;
                    }>;
                    scopeRollup = mergeScopeRollupRows(globalRows);
                    for (const row of globalRows) {
                        const aid = typeof row.account_id === 'string' ? row.account_id.trim() : '';
                        const aem = typeof row.account_email_lower === 'string' ? row.account_email_lower.trim().toLowerCase() : '';
                        if (aid && aem) {
                            const pk = `${aid}\0${aem}`;
                            if (!pairKeySet.has(pk)) {
                                pairKeySet.add(pk);
                                accountIdentityPairs.push([aid, aem]);
                            }
                        }
                    }
                } else {
                    for (const row of conn.prepare(
                        "SELECT DISTINCT account_id, account_email_lower FROM event_index WHERE is_synthetic = 0 AND timestamp > 0 AND timestamp < ? AND account_id <> '' AND account_email_lower <> ''"
                    ).all(asOfExclusiveSec) as Array<{ account_id?: unknown; account_email_lower?: unknown }>) {
                        const aid = typeof row.account_id === 'string' ? row.account_id.trim() : '';
                        const aem = typeof row.account_email_lower === 'string' ? row.account_email_lower.trim().toLowerCase() : '';
                        if (aid && aem) accountIdentityPairs.push([aid, aem]);
                    }
                }
            }

            const environmentTotals = [...envTotalsMap.values()];
            const priorActiveDates = new Set<string>();
            const preWindowPromptSessionKeys = new Set<string>();
            if (windowStartSec !== null) {
                const cutoff = Math.min(windowStartSec, asOfExclusiveSec);
                const whereParts = ['is_synthetic = 0', 'timestamp > 0', 'timestamp < ?', ...fullFilt.clauses];
                const sql = `SELECT DISTINCT strftime('%Y-%m-%d', timestamp, 'unixepoch', 'localtime') AS d FROM event_index WHERE ${whereParts.join(' AND ')}`;
                for (const row of conn.prepare(sql).all(cutoff, ...fullFilt.params) as Array<{ d?: unknown }>) {
                    if (typeof row.d === 'string' && row.d.length === 10) priorActiveDates.add(row.d);
                }
                // D14 & P0-05: Detect sessions that had prompt-bearing requests before windowStartSec AND also appear in window.
                // Pre-deduplicate raw session columns in C (SELECT DISTINCT) before invoking JS UDF gb_scoped_session_key
                // so UDF callbacks scale with unique sessions (~hundreds) rather than raw events (~100k+).
                const preSessWhere = [
                    'is_synthetic = 0',
                    'timestamp > 0',
                    'timestamp < ?',
                    '(input_tokens + cached_tokens + cache_write_tokens) > 0',
                    ...fullFilt.clauses,
                ].join(' AND ');
                const hasAnyPrePrompt = Boolean(
                    conn.prepare(`SELECT 1 AS ok FROM event_index WHERE ${preSessWhere} LIMIT 1`).get(cutoff, ...fullFilt.params)?.ok
                );
                if (hasAnyPrePrompt) {
                    registerScopedSessionKeyFunction(conn);
                    const inWinWhere = [
                        'is_synthetic = 0',
                        'timestamp >= ?',
                        'timestamp < ?',
                        ...fullFilt.clauses,
                    ].join(' AND ');
                    const intersectSql = `
                        SELECT gb_scoped_session_key(account_id, account_email_lower, env_kind, env_id, env_label, trajectory_id, source_id, db_file) AS sk
                        FROM (
                            SELECT DISTINCT account_id, account_email_lower, env_kind, env_id, env_label, trajectory_id, source_id, db_file
                            FROM event_index
                            WHERE ${inWinWhere}
                        )
                        INTERSECT
                        SELECT gb_scoped_session_key(account_id, account_email_lower, env_kind, env_id, env_label, trajectory_id, source_id, db_file) AS sk
                        FROM (
                            SELECT DISTINCT account_id, account_email_lower, env_kind, env_id, env_label, trajectory_id, source_id, db_file
                            FROM event_index
                            WHERE ${preSessWhere}
                        )
                    `;
                    for (const row of conn.prepare(intersectSql).iterate(cutoff, asOfExclusiveSec, ...fullFilt.params, cutoff, ...fullFilt.params) as Iterable<{ sk?: unknown }>) {
                        if (typeof row.sk === 'string' && row.sk) {
                            try {
                                const decoded = JSON.parse(row.sk);
                                if (typeof decoded === 'string' && decoded) preWindowPromptSessionKeys.add(decoded);
                            } catch {
                                preWindowPromptSessionKeys.add(row.sk);
                            }
                        }
                    }
                }
            }
            const useOrderedStream = windowRowCount > ADAPTIVE_ORDERED_STREAM_ROW_THRESHOLD;
            return {
                meta: {
                    availableYears: years,
                    hasAnySshData: hasSsh,
                    environmentTotals,
                    priorActiveDates,
                    preWindowPromptSessionKeys,
                    accountIdentityPairs,
                    accountIdentityPairsComplete: true,
                    streamOrderedBySessionGroup: useOrderedStream,
                },
                windowRowCount,
                ...(scopeRollup ? { scopeRollup } : {}),
            };
        };
        const preloadAnnualMetaFromIndex = (
            conn: DatabaseSync,
            queryOpts: AnnualReportQueryOptions,
            bounds: ReturnType<typeof resolveAnnualReportBounds>,
            nowMs: number,
        ): { meta: AnnualReportPreloadedMeta; windowRowCount: number; scopeRollup?: LedgerScopeRollup } => {
            const asOfExclusiveSec = Math.floor(nowMs / 1000) + 1;
            const effectiveEndExclusiveSec = Math.min(bounds.endExclusiveSec, asOfExclusiveSec);
            const filt = buildIndexFilterWhere(queryOpts, '', conn);
            const whereParts = ['is_synthetic = 0', 'timestamp > 0', 'timestamp < ?', ...filt.clauses];
            const whereSql = whereParts.join(' AND ');
            const baseParams: Array<string | number> = [asOfExclusiveSec, ...filt.params];
            const years = new Set<number>();
            let minTs: number | null = null;
            let windowRowCount = 0;
            const pairKeySet = new Set<string>();
            const accountIdentityPairs: Array<readonly [string, string]> = [];
            let scopeRollup: LedgerScopeRollup | undefined;

            const inWinExpr = bounds.startSec > 0
                ? 'CASE WHEN timestamp >= ? AND timestamp < ? THEN 1 ELSE 0 END'
                : 'CASE WHEN timestamp < ? THEN 1 ELSE 0 END';
            const inWinParams: number[] = bounds.startSec > 0
                ? [bounds.startSec, effectiveEndExclusiveSec]
                : [effectiveEndExclusiveSec];

            if (filt.clauses.length === 0) {
                const sql = `SELECT account_id, account_email_lower, env_kind, env_id, env_label,
                                    CAST(strftime('%Y', timestamp, 'unixepoch', 'localtime') AS INTEGER) AS y,
                                    ${inWinExpr} AS in_win,
                                    MIN(timestamp) AS min_ts,
                                    COALESCE(SUM(total_tokens), 0) AS tok,
                                    COUNT(*) AS req
                             FROM event_index
                             WHERE is_synthetic = 0 AND timestamp > 0 AND timestamp < ?
                             GROUP BY account_id, account_email_lower, env_kind, env_id, env_label, y, in_win`;
                const rows = conn.prepare(sql).all(...inWinParams, asOfExclusiveSec) as Array<{
                    account_id?: unknown;
                    account_email_lower?: unknown;
                    env_kind?: unknown;
                    env_id?: unknown;
                    env_label?: unknown;
                    y?: unknown;
                    in_win?: unknown;
                    min_ts?: unknown;
                    tok?: unknown;
                    req?: unknown;
                }>;
                for (const row of rows) {
                    const y = Number(row.y);
                    if (Number.isInteger(y) && y >= 2020 && y <= 2100) years.add(y);
                    const mts = row.min_ts !== null && row.min_ts !== undefined ? Number(row.min_ts) : NaN;
                    if (Number.isFinite(mts) && mts > 0 && (minTs === null || mts < minTs)) minTs = mts;
                    if (Number(row.in_win ?? 0) === 1) windowRowCount += Math.max(0, Number(row.req ?? 0));
                    const aid = typeof row.account_id === 'string' ? row.account_id.trim() : '';
                    const aem = typeof row.account_email_lower === 'string' ? row.account_email_lower.trim().toLowerCase() : '';
                    if (aid && aem) {
                        const pk = `${aid}\0${aem}`;
                        if (!pairKeySet.has(pk)) {
                            pairKeySet.add(pk);
                            accountIdentityPairs.push([aid, aem]);
                        }
                    }
                }
                if (queryOpts.includeScopeRollup) {
                    scopeRollup = mergeScopeRollupRows(rows);
                }
            } else {
                const sql = `SELECT CAST(strftime('%Y', timestamp, 'unixepoch', 'localtime') AS INTEGER) AS y,
                                    ${inWinExpr} AS in_win,
                                    MIN(timestamp) AS min_ts,
                                    COUNT(*) AS req
                             FROM event_index
                             WHERE ${whereSql}
                             GROUP BY y, in_win`;
                for (const row of conn.prepare(sql).all(...inWinParams, ...baseParams) as Array<{
                    y?: unknown;
                    in_win?: unknown;
                    min_ts?: unknown;
                    req?: unknown;
                }>) {
                    const y = Number(row.y);
                    if (Number.isInteger(y) && y >= 2020 && y <= 2100) years.add(y);
                    const mts = row.min_ts !== null && row.min_ts !== undefined ? Number(row.min_ts) : NaN;
                    if (Number.isFinite(mts) && mts > 0 && (minTs === null || mts < minTs)) minTs = mts;
                    if (Number(row.in_win ?? 0) === 1) windowRowCount += Math.max(0, Number(row.req ?? 0));
                }
                if (queryOpts.includeScopeRollup) {
                    const globalRows = conn.prepare(
                        `SELECT account_id, account_email_lower, env_kind, env_id, env_label,
                                COALESCE(SUM(total_tokens), 0) AS tok, COUNT(*) AS req
                         FROM event_index
                         WHERE is_synthetic = 0 AND timestamp > 0 AND timestamp < ?
                         GROUP BY account_id, account_email_lower, env_kind, env_id, env_label`
                    ).all(asOfExclusiveSec) as Array<{
                        account_id?: unknown;
                        account_email_lower?: unknown;
                        env_kind?: unknown;
                        env_id?: unknown;
                        env_label?: unknown;
                        tok?: unknown;
                        req?: unknown;
                    }>;
                    scopeRollup = mergeScopeRollupRows(globalRows);
                    for (const row of globalRows) {
                        const aid = typeof row.account_id === 'string' ? row.account_id.trim() : '';
                        const aem = typeof row.account_email_lower === 'string' ? row.account_email_lower.trim().toLowerCase() : '';
                        if (aid && aem) {
                            const pk = `${aid}\0${aem}`;
                            if (!pairKeySet.has(pk)) {
                                pairKeySet.add(pk);
                                accountIdentityPairs.push([aid, aem]);
                            }
                        }
                    }
                } else {
                    for (const row of conn.prepare(
                        "SELECT DISTINCT account_id, account_email_lower FROM event_index WHERE is_synthetic = 0 AND timestamp > 0 AND timestamp < ? AND account_id <> '' AND account_email_lower <> ''"
                    ).all(asOfExclusiveSec) as Array<{ account_id?: unknown; account_email_lower?: unknown }>) {
                        const aid = typeof row.account_id === 'string' ? row.account_id.trim() : '';
                        const aem = typeof row.account_email_lower === 'string' ? row.account_email_lower.trim().toLowerCase() : '';
                        if (aid && aem) accountIdentityPairs.push([aid, aem]);
                    }
                }
            }

            let prevYearSummary: AnnualReportPreloadedMeta['prevYearSummary'] = null;
            const prevBounds = resolveAnnualPrevYearBounds(bounds, nowMs);
            if (prevBounds && years.has(prevBounds.year)) {
                const prevWhere = `timestamp >= ? AND timestamp < ? AND ${whereSql}`;
                const prevParams: Array<string | number> = [prevBounds.startSec, prevBounds.endExclusiveSec, ...baseParams];
                const agg = conn.prepare(
                    `SELECT COUNT(*) AS reqs, COALESCE(SUM(total_tokens), 0) AS tokens, COUNT(DISTINCT strftime('%Y-%m-%d', timestamp, 'unixepoch', 'localtime')) AS active_days FROM event_index WHERE ${prevWhere}`
                ).get(...prevParams) as { reqs?: unknown; tokens?: unknown; active_days?: unknown } | undefined;
                const reqs = Number(agg?.reqs ?? 0);
                if (reqs > 0) {
                    // D08: Aggregate by raw model in SQL, then normalize to base model in worker so index and fallback paths match identically
                    const modelRows = conn.prepare(
                        `SELECT model, COALESCE(SUM(total_tokens), 0) AS tok FROM event_index WHERE ${prevWhere} GROUP BY model`
                    ).all(...prevParams) as Array<{ model?: unknown; tok?: unknown }>;
                    const normalizedTotals = new Map<string, number>();
                    for (const r of modelRows) {
                        const rawM = typeof r.model === 'string' ? r.model : '';
                        const tok = Number(r.tok ?? 0);
                        if (!rawM || !Number.isFinite(tok)) continue;
                        const baseM = normalizeInsightBaseModel(resolveDatabaseModelFullName(rawM, null));
                        normalizedTotals.set(baseM, (normalizedTotals.get(baseM) ?? 0) + tok);
                    }
                    let bestBaseModel: string | null = null;
                    let bestTok = -1;
                    for (const [m, tok] of normalizedTotals.entries()) {
                        if (tok > bestTok || (tok === bestTok && (bestBaseModel === null || m.localeCompare(bestBaseModel) < 0))) {
                            bestTok = tok;
                            bestBaseModel = m;
                        }
                    }
                    prevYearSummary = {
                        year: prevBounds.year,
                        total_tokens: Number(agg?.tokens ?? 0),
                        total_requests: reqs,
                        active_days: Number(agg?.active_days ?? 0),
                        top_model: bestBaseModel ? sanitizePublicModelDisplayName(bestBaseModel) : null,
                    };
                }
            }
            const useOrderedStream = windowRowCount > ADAPTIVE_ORDERED_STREAM_ROW_THRESHOLD;
            return {
                meta: {
                    availableYears: years,
                    firstEverTimestampSec: minTs && Number.isFinite(minTs) && minTs > 0 ? minTs : null,
                    prevYearSummary,
                    accountIdentityPairs,
                    accountIdentityPairsComplete: true,
                    streamOrderedBySessionGroup: useOrderedStream,
                },
                windowRowCount,
                ...(scopeRollup ? { scopeRollup } : {}),
            };
        };
        const preloadFallbackAccountIdentityPairs = (
            conn: DatabaseSync,
            asOfExclusiveSec: number,
        ): Array<readonly [string, string]> => {
            const hasEvents = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='events'").get()?.ok);
            if (!hasEvents) return [];
            const hasAliases = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='event_aliases'").get()?.ok);
            const sql = hasAliases
                ? `SELECT DISTINCT
                       trim(COALESCE(json_extract(e.payload, '$.account_id'), COALESCE(e.account_id, ''))) AS account_id,
                       lower(trim(COALESCE(json_extract(e.payload, '$.account_email'), ''))) AS account_email_lower
                   FROM events e
                   LEFT JOIN event_aliases a ON a.legacy_key = e.event_key
                   WHERE a.legacy_key IS NULL
                     AND e.timestamp > 0 AND e.timestamp < ?
                     AND COALESCE(json_extract(e.payload, '$.db_file'), '') NOT IN ('recovered_session.db', 'recovered_enterprise_session.db')
                     AND trim(COALESCE(json_extract(e.payload, '$.account_id'), COALESCE(e.account_id, ''))) <> ''
                     AND lower(trim(COALESCE(json_extract(e.payload, '$.account_email'), ''))) <> ''`
                : `SELECT DISTINCT
                       trim(COALESCE(json_extract(events.payload, '$.account_id'), COALESCE(events.account_id, ''))) AS account_id,
                       lower(trim(COALESCE(json_extract(events.payload, '$.account_email'), ''))) AS account_email_lower
                   FROM events
                   WHERE events.timestamp > 0 AND events.timestamp < ?
                     AND COALESCE(json_extract(events.payload, '$.db_file'), '') NOT IN ('recovered_session.db', 'recovered_enterprise_session.db')
                     AND trim(COALESCE(json_extract(events.payload, '$.account_id'), COALESCE(events.account_id, ''))) <> ''
                     AND lower(trim(COALESCE(json_extract(events.payload, '$.account_email'), ''))) <> ''`;
            const pairs: Array<readonly [string, string]> = [];
            for (const row of conn.prepare(sql).all(asOfExclusiveSec) as Array<{ account_id?: unknown; account_email_lower?: unknown }>) {
                const aid = typeof row.account_id === 'string' ? row.account_id.trim() : '';
                const aem = typeof row.account_email_lower === 'string' ? row.account_email_lower.trim().toLowerCase() : '';
                if (aid && aem) pairs.push([aid, aem]);
            }
            return pairs;
        };
        const streamInsightEventSamples = (
            conn: DatabaseSync,
            onSample: (sample: InsightEventSample) => void,
            pushdown?: { startSec?: number | null; endExclusiveSec?: number | null; useIndex?: boolean; filter?: EventIndexFilter; orderBySessionGroup?: boolean },
        ): void => {
            const hasRateLocks = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='rate_locks'").get()?.ok);
            const useEventIndex = pushdown?.useIndex !== undefined ? pushdown.useIndex : isEventIndexReadyForInsights(conn);
            const selectLockByKey = hasRateLocks
                ? conn.prepare('SELECT usd, unit_price FROM rate_locks WHERE event_key = ?')
                : null;
            const legacyLockVerifier = hasRateLocks ? createLegacyRateLockVerifier(conn) : null;
            const priceParseCache = new Map<string, { price: ApiPricing | null; isUnpricedZero: boolean }>();
            const parseUnitPrice = (raw: unknown): { price: ApiPricing | null; isUnpricedZero: boolean } => {
                if (typeof raw !== 'string' || !raw) return { price: null, isUnpricedZero: false };
                const cached = priceParseCache.get(raw);
                if (cached !== undefined) return cached;
                const parsed = parseValidRateLockPriceJson(raw);
                const entry = { price: parsed, isUnpricedZero: parsed !== null && isUnpricedZeroSentinel(parsed) };
                if (priceParseCache.size < 2048) priceParseCache.set(raw, entry);
                return entry;
            };
            const hydratedModelCache = new Map<string, string>();
            const resolveCachedModel = (rawModel: string): string => {
                const cached = hydratedModelCache.get(rawModel);
                if (cached !== undefined) return cached;
                const hydrated = resolveDatabaseModelFullName(rawModel, null);
                if (hydratedModelCache.size < 512) hydratedModelCache.set(rawModel, hydrated);
                return hydrated;
            };
            const effortCache = new Map<string, string>();
            const resolveCachedEffort = (rawEffort: string, rawModel: string): string => {
                const key = rawEffort ? `${rawEffort}\0${rawModel}` : rawModel;
                const cached = effortCache.get(key);
                if (cached !== undefined) return cached;
                const effort = normalizeThinkingEffort(rawEffort) ?? (rawModel ? extractThinkingEffort(rawModel) : undefined) ?? '';
                if (effortCache.size < 512) effortCache.set(key, effort);
                return effort;
            };
            const resolveLock = (
                rawUsd: unknown,
                rawPrice: unknown,
                eventKey: string,
                legacyKey: string,
                eventMeta: Pick<LedgerEvent, 'db_file' | 'timestamp_seconds' | 'account_id' | 'account_email' | 'account_confidence' | 'environment_id' | 'trajectory_id' | 'execution'>,
                inputTokens: number,
                outputTokens: number,
                cachedTokens: number,
                cacheWriteTokens: number,
            ) => {
                let effectiveRawUsd = rawUsd;
                let effectiveRawPrice = rawPrice;
                if (
                    (effectiveRawPrice === null || effectiveRawPrice === undefined) &&
                    legacyKey &&
                    selectLockByKey &&
                    (!legacyLockVerifier || legacyLockVerifier.canInheritLegacyLock(eventKey, legacyKey, eventMeta))
                ) {
                    const legacyRow = selectLockByKey.get(legacyKey) as { usd?: unknown; unit_price?: unknown } | undefined;
                    if (legacyRow && legacyRow.unit_price !== null && legacyRow.unit_price !== undefined) {
                        effectiveRawPrice = legacyRow.unit_price;
                        if (effectiveRawUsd === null || effectiveRawUsd === undefined) {
                            effectiveRawUsd = legacyRow.usd;
                        }
                    }
                }
                const usdNum = typeof effectiveRawUsd === 'number' && Number.isFinite(effectiveRawUsd) && effectiveRawUsd >= 0 ? effectiveRawUsd : null;
                const { price, isUnpricedZero } = parseUnitPrice(effectiveRawPrice);
                const promptTokens = Math.max(0, inputTokens) + Math.max(0, cachedTokens) + Math.max(0, cacheWriteTokens);
                const priced = usdNum !== null
                    && !isUnpricedZero
                    && isValidRateLockPrice(price, cacheWriteTokens, promptTokens);
                if (!priced) {
                    return {
                        usd: 0,
                        priced: false,
                        cache_saved_usd: 0,
                        cache_read_saved_usd: 0,
                        cache_read_premium_usd: 0,
                        cache_write_saved_usd: 0,
                        cache_write_premium_usd: 0,
                        input_usd: 0,
                        output_usd: 0,
                        cache_read_usd: 0,
                        cache_write_usd: 0,
                    };
                }
                const metrics = computeEventCacheMetrics(
                    inputTokens,
                    outputTokens,
                    cachedTokens,
                    cacheWriteTokens,
                    price,
                    usdNum,
                );
                return {
                    usd: usdNum,
                    priced: true,
                    ...metrics,
                };
            };

            if (useEventIndex) {
                const { sql, params } = buildInsightEventIndexSelectQuery({
                    hasRateLocks,
                    startSec: pushdown?.startSec,
                    endExclusiveSec: pushdown?.endExclusiveSec,
                    filter: pushdown?.filter,
                    orderBySessionGroup: pushdown?.orderBySessionGroup,
                    conn,
                });
                for (const row of conn.prepare(sql).iterate(...params)) {
                    const rawModel = String(row.model ?? '');
                    const rawEffort = typeof row.thinking_effort === 'string' ? row.thinking_effort : '';
                    const hydratedModel = resolveCachedModel(rawModel);
                    const effort = resolveCachedEffort(rawEffort, rawModel);
                    const inputTokens = Number(row.input_tokens ?? 0);
                    const outputTokens = Number(row.output_tokens ?? 0);
                    const cachedTokens = Number(row.cached_tokens ?? 0);
                    const cacheWriteTokens = Number(row.cache_write_tokens ?? 0);
                    const eventKey = typeof row.event_key === 'string' ? row.event_key : '';
                    const legacyKey = typeof row.legacy_event_key === 'string' ? row.legacy_event_key : '';
                    const lock = resolveLock(
                        row.lock_usd,
                        row.lock_unit_price,
                        eventKey,
                        legacyKey,
                        {
                            db_file: typeof row.db_file === 'string' ? row.db_file : undefined,
                            timestamp_seconds: Number(row.timestamp ?? 0),
                            account_id: typeof row.account_id === 'string' ? row.account_id : undefined,
                            account_email: typeof row.account_email_lower === 'string' ? row.account_email_lower : undefined,
                            account_confidence: (typeof row.account_confidence === 'string' ? row.account_confidence : 'unknown') as LedgerEvent['account_confidence'],
                            environment_id: typeof row.env_id === 'string' ? row.env_id : undefined,
                            trajectory_id: typeof row.trajectory_id === 'string' ? row.trajectory_id : undefined,
                            execution: typeof row.execution === 'string' ? row.execution : undefined,
                        },
                        inputTokens,
                        outputTokens,
                        cachedTokens,
                        cacheWriteTokens,
                    );
                    const accType = row.account_type === 'consumer' || row.account_type === 'enterprise_vertex' ? row.account_type : 'unknown';
                    onSample({
                        timestamp: Number(row.timestamp ?? 0),
                        ...(row.timestamp_kind === 'end' ? { timestamp_kind: 'end' as const } : row.timestamp_kind === 'start' ? { timestamp_kind: 'start' as const } : {}),
                        account_id: String(row.account_id ?? ''),
                        account_email_lower: String(row.account_email_lower ?? ''),
                        env_kind: String(row.env_kind) === 'ssh' ? 'ssh' : 'local',
                        env_id: String(row.env_id ?? 'local'),
                        model: hydratedModel,
                        thinking_effort: effort,
                        input_tokens: inputTokens,
                        output_tokens: outputTokens,
                        cached_tokens: cachedTokens,
                        cache_write_tokens: cacheWriteTokens,
                        total_tokens: Number(row.total_tokens ?? 0),
                        streaming_duration_seconds: typeof row.streaming_duration_seconds === 'number' ? row.streaming_duration_seconds : null,
                        ttft_seconds: typeof row.ttft_seconds === 'number' ? row.ttft_seconds : null,
                        ...(typeof row.turn_index === 'number' && Number.isSafeInteger(row.turn_index) && row.turn_index > 0 ? { turn_index: row.turn_index } : {}),
                        ...(typeof row.turn_active_seconds === 'number' && Number.isFinite(row.turn_active_seconds) && row.turn_active_seconds >= 0 ? { turn_active_seconds: row.turn_active_seconds } : {}),
                        ...(typeof row.turn_tool_calls === 'number' && Number.isSafeInteger(row.turn_tool_calls) && row.turn_tool_calls >= 0 ? { turn_tool_calls: row.turn_tool_calls } : {}),
                        source_id: String(row.source_id ?? ''),
                        db_file: String(row.db_file ?? ''),
                        trajectory_id: typeof row.trajectory_id === 'string' ? row.trajectory_id : '',
                        generation_index: typeof row.generation_index === 'number' && Number.isSafeInteger(row.generation_index) && row.generation_index >= 0 ? row.generation_index : null,
                        execution: typeof row.execution === 'string' ? row.execution : '',
                        account_type: accType,
                        usd: lock.usd,
                        priced: lock.priced,
                        cache_saved_usd: lock.cache_saved_usd,
                        cache_read_saved_usd: lock.cache_read_saved_usd,
                        cache_write_premium_usd: lock.cache_write_premium_usd,
                        input_usd: lock.input_usd,
                        output_usd: lock.output_usd,
                        cache_read_usd: lock.cache_read_usd,
                        cache_write_usd: lock.cache_write_usd,
                    });
                }
                return;
            }

            const hasEvents = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='events'").get()?.ok);
            if (!hasEvents) return;
            const hasAliases = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='event_aliases'").get()?.ok);
            const aliasTbl = hasAliases ? 'e' : 'events';
            // D23 & P0-05: Push down upper as-of timestamp bound AND sort by canonical session group key on fallback scans
            // so even unindexed 1M-session ledgers stream in O(1) JS memory without 90s timeouts.
            if (pushdown?.orderBySessionGroup) {
                registerSessionGroupKeyFunction(conn);
            }
            const fallbackWhereParts: string[] = [];
            const fallbackParams: Array<string | number> = [];
            if (hasAliases) fallbackWhereParts.push('a.legacy_key IS NULL');
            if (typeof pushdown?.endExclusiveSec === 'number' && Number.isFinite(pushdown.endExclusiveSec) && pushdown.endExclusiveSec > 0) {
                fallbackWhereParts.push(`${aliasTbl}.timestamp > 0 AND ${aliasTbl}.timestamp < ?`);
                fallbackParams.push(Math.floor(pushdown.endExclusiveSec));
            }
            const fallbackWhereSql = fallbackWhereParts.length > 0 ? ` WHERE ${fallbackWhereParts.join(' AND ')}` : '';
            const fallbackOrderSql = pushdown?.orderBySessionGroup
                ? ` ORDER BY gb_session_group_key(COALESCE(json_extract(${aliasTbl}.payload,'$.environment_kind'),'local'), COALESCE(json_extract(${aliasTbl}.payload,'$.environment_id'),''), COALESCE(json_extract(${aliasTbl}.payload,'$.environment_label'),''), COALESCE(json_extract(${aliasTbl}.payload,'$.trajectory_id'),''), COALESCE(json_extract(${aliasTbl}.payload,'$.source_id'),''), COALESCE(json_extract(${aliasTbl}.payload,'$.db_file'),'')), ${aliasTbl}.timestamp`
                : '';
            const fallbackSql = hasAliases
                ? (hasRateLocks
                    ? `SELECT e.event_key, e.payload, rl.usd AS lock_usd, rl.unit_price AS lock_unit_price FROM events e LEFT JOIN event_aliases a ON a.legacy_key=e.event_key LEFT JOIN rate_locks rl ON rl.event_key=e.event_key${fallbackWhereSql}${fallbackOrderSql}`
                    : `SELECT e.event_key, e.payload, NULL AS lock_usd, NULL AS lock_unit_price FROM events e LEFT JOIN event_aliases a ON a.legacy_key=e.event_key${fallbackWhereSql}${fallbackOrderSql}`)
                : (hasRateLocks
                    ? `SELECT events.event_key, events.payload, rl.usd AS lock_usd, rl.unit_price AS lock_unit_price FROM events LEFT JOIN rate_locks rl ON rl.event_key=events.event_key${fallbackWhereSql}${fallbackOrderSql}`
                    : `SELECT events.event_key, events.payload, NULL AS lock_usd, NULL AS lock_unit_price FROM events${fallbackWhereSql}${fallbackOrderSql}`);
            for (const row of conn.prepare(fallbackSql).iterate(...fallbackParams)) {
                let ev: LedgerEvent;
                try {
                    ev = JSON.parse(String(row.payload));
                } catch {
                    continue;
                }
                if (!ev || isSyntheticRecoveredDb(ev.db_file)) continue;
                const env = normalizeEventEnvironment(ev);
                const rawModel = String(ev.model ?? '');
                const rawEffort = typeof ev.thinking_effort === 'string' ? ev.thinking_effort : '';
                const hydratedModel = resolveCachedModel(rawModel);
                const effort = resolveCachedEffort(rawEffort, rawModel);
                const inputTokens = Number(ev.input_tokens ?? 0);
                const outputTokens = Number(ev.output_tokens ?? 0);
                const cachedTokens = Number(ev.cached_tokens ?? 0);
                const cacheWriteTokens = Number(ev.cache_write_tokens ?? 0);
                const eventKey = typeof row.event_key === 'string' && row.event_key ? row.event_key : (typeof ev.event_key === 'string' ? ev.event_key : '');
                const legacyKey = typeof ev.legacy_event_key === 'string' ? ev.legacy_event_key : '';
                const lock = resolveLock(row.lock_usd, row.lock_unit_price, eventKey, legacyKey, ev, inputTokens, outputTokens, cachedTokens, cacheWriteTokens);
                const accType = ev.account_type === 'consumer' || ev.account_type === 'enterprise_vertex' ? ev.account_type : 'unknown';
                onSample({
                    timestamp: Number(ev.timestamp_seconds ?? 0),
                    ...(ev.timestamp_kind === 'end' ? { timestamp_kind: 'end' as const } : ev.timestamp_kind === 'start' ? { timestamp_kind: 'start' as const } : {}),
                    account_id: typeof ev.account_id === 'string' ? ev.account_id.trim() : '',
                    account_email_lower: typeof ev.account_email === 'string' ? ev.account_email.trim().toLowerCase() : '',
                    env_kind: env.kind,
                    env_id: env.id,
                    model: hydratedModel,
                    thinking_effort: effort,
                    input_tokens: inputTokens,
                    output_tokens: outputTokens,
                    cached_tokens: cachedTokens,
                    cache_write_tokens: cacheWriteTokens,
                    total_tokens: Number(ev.total_tokens ?? 0),
                    streaming_duration_seconds: typeof ev.streaming_duration_seconds === 'number' ? ev.streaming_duration_seconds : null,
                    ttft_seconds: typeof ev.ttft_seconds === 'number' ? ev.ttft_seconds : null,
                    ...(typeof ev.turn_index === 'number' && Number.isSafeInteger(ev.turn_index) && ev.turn_index > 0 ? { turn_index: ev.turn_index } : {}),
                    ...(typeof ev.turn_active_seconds === 'number' && Number.isFinite(ev.turn_active_seconds) && ev.turn_active_seconds >= 0 ? { turn_active_seconds: ev.turn_active_seconds } : {}),
                    ...(typeof ev.turn_tool_calls === 'number' && Number.isSafeInteger(ev.turn_tool_calls) && ev.turn_tool_calls >= 0 ? { turn_tool_calls: ev.turn_tool_calls } : {}),
                    source_id: typeof ev.source_id === 'string' ? ev.source_id : '',
                    db_file: typeof ev.db_file === 'string' ? ev.db_file : '',
                    trajectory_id: typeof ev.trajectory_id === 'string' ? ev.trajectory_id : '',
                    generation_index: typeof ev.generation_index === 'number' && Number.isSafeInteger(ev.generation_index) && ev.generation_index >= 0 ? ev.generation_index : null,
                    execution: typeof ev.execution === 'string' ? ev.execution : '',
                    account_type: accType,
                    usd: lock.usd,
                    priced: lock.priced,
                    cache_saved_usd: lock.cache_saved_usd,
                    cache_read_saved_usd: lock.cache_read_saved_usd,
                    cache_write_premium_usd: lock.cache_write_premium_usd,
                    input_usd: lock.input_usd,
                    output_usd: lock.output_usd,
                    cache_read_usd: lock.cache_read_usd,
                    cache_write_usd: lock.cache_write_usd,
                });
            }
        };
        if (operation === 'load-quota-snapshots') {
            if (isUninitializedOrPartialDb(db, version)) {
                return [];
            }
            if (version !== 2)
                throw Error(bt('ledger.err.unsupported_version'));
            return readQuotaCycleSnapshotRows(db, (options ?? {}) as QuotaCycleSnapshotQueryOptions);
        }
        const isEmailConflictingInLedger = (
            conn: DatabaseSync,
            emailLower: string,
            asOfExclusiveSec: number,
            useIndex: boolean,
            requestedAccountId?: string,
        ): boolean => isEmailSharedAcrossMultipleIds(conn, emailLower, {
            requestedAccountId,
            asOfExclusiveSec,
            useIndex,
        });
        if (operation === 'query-insights') {
            const queryOpts = (options ?? {}) as InsightsQueryOptions;
            const nowMs = typeof queryOpts.nowMs === 'number' && Number.isFinite(queryOpts.nowMs) && queryOpts.nowMs > 0
                ? queryOpts.nowMs
                : Date.now();
            // D05: Run all metadata, snapshot, and streaming reads inside a single read-only SQLite snapshot transaction
            const acc = withReadTransaction(db, () => {
                const txVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
                if (isUninitializedOrPartialDb(db, txVersion)) {
                    return { accumulator: new InsightsAccumulator({ ...queryOpts, nowMs }, []), scopeRollup: undefined };
                }
                if (txVersion !== 2)
                    throw Error(bt('ledger.err.unsupported_version'));
                const asOfExclusiveSec = Math.floor(nowMs / 1000) + 1;
                const bounds = resolveInsightsWindowBounds(queryOpts.range ?? '90d', nowMs);
                const effectiveEndExclusiveSec = Math.min(bounds.endExclusiveSec, asOfExclusiveSec);
                const useIndex = isEventIndexReadyForInsights(db);
                const filterAccId = typeof queryOpts.accountId === 'string' ? queryOpts.accountId.trim() : '';
                const rawFilterAccEmail = typeof queryOpts.accountEmail === 'string' ? queryOpts.accountEmail.trim().toLowerCase() : '';
                const emailIsConflicting = Boolean(
                    filterAccId &&
                    filterAccId !== 'all' &&
                    filterAccId !== 'unattributed' &&
                    !filterAccId.includes('@') &&
                    rawFilterAccEmail &&
                    isEmailConflictingInLedger(db, rawFilterAccEmail, asOfExclusiveSec, useIndex, filterAccId)
                );
                const filterAccEmail = emailIsConflicting ? '' : rawFilterAccEmail;
                const resolvedOpts: InsightsQueryOptions = {
                    ...queryOpts,
                    nowMs,
                    accountEmail: filterAccEmail || undefined,
                };
                const snapshotBaseQuery: QuotaCycleSnapshotQueryOptions = {
                    // D08: Half-open window intersection requires cycle_reset_sec > startSec (strict)
                    ...(bounds.startSec !== null ? { sinceResetExclusiveSec: bounds.startSec } : {}),
                    maxCycleStartSec: effectiveEndExclusiveSec,
                    // D06: Enforce the exact report as-of cutoff on both first_observed_at and peak_observed_at
                    maxObservedAtSec: asOfExclusiveSec,
                    maxPeakObservedAtSec: asOfExclusiveSec,
                    ...(filterAccId && filterAccId !== 'all' ? { accountId: filterAccId } : {}),
                    ...(filterAccEmail && filterAccId !== 'unattributed' ? { accountEmail: filterAccEmail } : {}),
                };
                // E04: Count total & <10% idle snapshots in window before pushing down minUsedPct=10 + cursor scan
                const quotaSnapshotCounts = countQuotaCycleSnapshots(db, snapshotBaseQuery, 10);
                const preloadResult = useIndex ? preloadInsightsMetaFromIndex(db, resolvedOpts, bounds.startSec, asOfExclusiveSec) : undefined;
                const indexMeta = preloadResult?.meta;
                const fallbackPairs = useIndex ? undefined : preloadFallbackAccountIdentityPairs(db, asOfExclusiveSec);
                const snapshots = readQuotaCycleSnapshotsForInsights(
                    db,
                    {
                        ...snapshotBaseQuery,
                        minUsedPct: 10,
                        limit: 5000,
                    },
                    asOfExclusiveSec,
                    useIndex,
                    indexMeta?.accountIdentityPairs ?? fallbackPairs,
                );
                const useOrderedStream = useIndex ? (indexMeta?.streamOrderedBySessionGroup === true) : true;
                const preloadedMeta: InsightsPreloadedMeta = {
                    ...(indexMeta ?? {
                        accountIdentityPairs: fallbackPairs,
                        accountIdentityPairsComplete: true,
                        streamOrderedBySessionGroup: true,
                    }),
                    quotaSnapshotCounts,
                    takePreWindowSessionKeysOwnership: true,
                };
                const accumulator = new InsightsAccumulator(resolvedOpts, snapshots, preloadedMeta);
                // P1-11: Drop worker-side references immediately after ownership transfer so only one Set stays live
                if (indexMeta) {
                    indexMeta.preWindowPromptSessionKeys = undefined;
                }
                preloadedMeta.preWindowPromptSessionKeys = undefined;
                const minCycleStart = accumulator.getMinCycleStartSec();
                // E09: Look back 2h (22:00-23:59) before window start so 04:00-04:59 on day 1 preserves late-night continuity
                const rhythmLookbackStart = bounds.startSec !== null ? Math.max(0, bounds.startSec - 7200) : null;
                const pushStart = useIndex && rhythmLookbackStart !== null
                    ? (minCycleStart !== null ? Math.min(rhythmLookbackStart, minCycleStart - 120) : rhythmLookbackStart)
                    : null;
                // D26/D02: Push down account & environment filters while preserving account-global cross-environment
                // quota attribution, without leaking conflicting emails across distinct account IDs.
                const hasQuotaMatchers = accumulator.hasActiveCycleMatchers();
                const extraQuotaEmails = new Set<string>();
                if (hasQuotaMatchers && filterAccId && filterAccId !== 'all' && filterAccId !== 'unattributed') {
                    for (const snap of snapshots) {
                        const em = snap.account_email_lower.trim().toLowerCase();
                        if (
                            em &&
                            em !== filterAccEmail &&
                            em !== filterAccId.toLowerCase() &&
                            !isEmailConflictingInLedger(db, em, asOfExclusiveSec, useIndex, filterAccId)
                        ) {
                            extraQuotaEmails.add(em);
                        }
                    }
                }
                const insightsPushFilter: EventIndexFilter | undefined = useIndex
                    ? {
                        ...(extraQuotaEmails.size <= 1
                            ? {
                                accountId: resolvedOpts.accountId,
                                accountEmail: filterAccEmail || (extraQuotaEmails.size === 1 ? [...extraQuotaEmails][0] : undefined),
                            }
                            : {}),
                        ...(!hasQuotaMatchers ? { environmentId: resolvedOpts.environmentId } : {}),
                    }
                    : undefined;
                const fallbackScopeAcc = !useIndex && queryOpts.includeScopeRollup
                    ? new Map<string, LedgerScopeRollupAccount>()
                    : null;
                const fallbackScopeEnv = !useIndex && queryOpts.includeScopeRollup
                    ? new Map<string, LedgerScopeRollupEnvironment>()
                    : null;
                streamInsightEventSamples(
                    db,
                    sample => {
                        if (fallbackScopeAcc && fallbackScopeEnv && sample.timestamp > 0 && sample.timestamp < asOfExclusiveSec) {
                            const ak = `${sample.account_id}\0${sample.account_email_lower}`;
                            const pa = fallbackScopeAcc.get(ak);
                            if (pa) {
                                pa.total_tokens += sample.total_tokens;
                                pa.request_count += 1;
                            } else {
                                fallbackScopeAcc.set(ak, { account_id: sample.account_id, account_email_lower: sample.account_email_lower, total_tokens: sample.total_tokens, request_count: 1 });
                            }
                            const ek = sample.env_kind === 'ssh' ? sample.env_id : 'local';
                            if (ek) {
                                const pe = fallbackScopeEnv.get(ek);
                                if (pe) {
                                    pe.total_tokens += sample.total_tokens;
                                    pe.request_count += 1;
                                } else {
                                    fallbackScopeEnv.set(ek, { env_kind: sample.env_kind, env_id: ek, env_label: sample.env_kind === 'ssh' ? ek : '', total_tokens: sample.total_tokens, request_count: 1 });
                                }
                            }
                        }
                        accumulator.addEvent(sample);
                    },
                    useIndex
                        ? {
                            startSec: pushStart,
                            endExclusiveSec: effectiveEndExclusiveSec,
                            useIndex: true,
                            filter: insightsPushFilter,
                            orderBySessionGroup: useOrderedStream,
                        }
                        : { useIndex: false, endExclusiveSec: asOfExclusiveSec, orderBySessionGroup: true },
                );
                const resolvedScopeRollup: LedgerScopeRollup | undefined = preloadResult?.scopeRollup ?? (
                    fallbackScopeAcc && fallbackScopeEnv
                        ? { accounts: [...fallbackScopeAcc.values()], environments: [...fallbackScopeEnv.values()] }
                        : undefined
                );
                return { accumulator, scopeRollup: resolvedScopeRollup };
            });
            const finalized = acc.accumulator.finalize();
            if (acc.scopeRollup) {
                return { ...finalized, _scope_rollup: acc.scopeRollup };
            }
            return finalized;
        }
        if (operation === 'query-annual-report') {
            const queryOpts = (options ?? {}) as AnnualReportQueryOptions;
            const nowMs = typeof queryOpts.nowMs === 'number' && Number.isFinite(queryOpts.nowMs) && queryOpts.nowMs > 0
                ? queryOpts.nowMs
                : Date.now();
            // D05: Run all metadata and streaming reads inside a single read-only SQLite snapshot transaction
            const acc = withReadTransaction(db, () => {
                const txVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
                if (isUninitializedOrPartialDb(db, txVersion)) {
                    return { accumulator: new AnnualReportAccumulator({ ...queryOpts, nowMs }), scopeRollup: undefined };
                }
                if (txVersion !== 2)
                    throw Error(bt('ledger.err.unsupported_version'));
                const asOfExclusiveSec = Math.floor(nowMs / 1000) + 1;
                const bounds = resolveAnnualReportBounds(queryOpts.year, nowMs);
                const effectiveEndExclusiveSec = Math.min(bounds.endExclusiveSec, asOfExclusiveSec);
                const useIndex = isEventIndexReadyForInsights(db);
                const filterAccId = typeof queryOpts.accountId === 'string' ? queryOpts.accountId.trim() : '';
                const rawFilterAccEmail = typeof queryOpts.accountEmail === 'string' ? queryOpts.accountEmail.trim().toLowerCase() : '';
                const emailIsConflicting = Boolean(
                    filterAccId &&
                    filterAccId !== 'all' &&
                    filterAccId !== 'unattributed' &&
                    !filterAccId.includes('@') &&
                    rawFilterAccEmail &&
                    isEmailConflictingInLedger(db, rawFilterAccEmail, asOfExclusiveSec, useIndex, filterAccId)
                );
                const resolvedOpts: AnnualReportQueryOptions = {
                    ...queryOpts,
                    nowMs,
                    accountEmail: emailIsConflicting ? undefined : (rawFilterAccEmail || undefined),
                };
                const preloadResult = useIndex
                    ? preloadAnnualMetaFromIndex(db, resolvedOpts, bounds, nowMs)
                    : undefined;
                const useOrderedStream = useIndex ? (preloadResult?.meta.streamOrderedBySessionGroup === true) : true;
                const preloadedMeta: AnnualReportPreloadedMeta = preloadResult?.meta ?? {
                    accountIdentityPairs: preloadFallbackAccountIdentityPairs(db, asOfExclusiveSec),
                    accountIdentityPairsComplete: true,
                    streamOrderedBySessionGroup: true,
                };
                const accumulator = new AnnualReportAccumulator(resolvedOpts, preloadedMeta);
                const fallbackScopeAcc = !useIndex && queryOpts.includeScopeRollup
                    ? new Map<string, LedgerScopeRollupAccount>()
                    : null;
                const fallbackScopeEnv = !useIndex && queryOpts.includeScopeRollup
                    ? new Map<string, LedgerScopeRollupEnvironment>()
                    : null;
                streamInsightEventSamples(
                    db,
                    sample => {
                        if (fallbackScopeAcc && fallbackScopeEnv && sample.timestamp > 0 && sample.timestamp < asOfExclusiveSec) {
                            const ak = `${sample.account_id}\0${sample.account_email_lower}`;
                            const pa = fallbackScopeAcc.get(ak);
                            if (pa) {
                                pa.total_tokens += sample.total_tokens;
                                pa.request_count += 1;
                            } else {
                                fallbackScopeAcc.set(ak, { account_id: sample.account_id, account_email_lower: sample.account_email_lower, total_tokens: sample.total_tokens, request_count: 1 });
                            }
                            const ek = sample.env_kind === 'ssh' ? sample.env_id : 'local';
                            if (ek) {
                                const pe = fallbackScopeEnv.get(ek);
                                if (pe) {
                                    pe.total_tokens += sample.total_tokens;
                                    pe.request_count += 1;
                                } else {
                                    fallbackScopeEnv.set(ek, { env_kind: sample.env_kind, env_id: ek, env_label: sample.env_kind === 'ssh' ? ek : '', total_tokens: sample.total_tokens, request_count: 1 });
                                }
                            }
                        }
                        accumulator.addEvent(sample);
                    },
                    useIndex
                        ? {
                            // E09: Look back 2h before Jan 1 00:00 so Jan 1 04:00-04:59 preserves Dec 31 22:00-23:59 continuity
                            startSec: bounds.startSec > 0 ? Math.max(0, bounds.startSec - 7200) : null,
                            endExclusiveSec: effectiveEndExclusiveSec,
                            useIndex: true,
                            filter: {
                                accountId: resolvedOpts.accountId,
                                accountEmail: resolvedOpts.accountEmail,
                                environmentId: resolvedOpts.environmentId,
                            },
                            orderBySessionGroup: useOrderedStream,
                        }
                        : { useIndex: false, endExclusiveSec: asOfExclusiveSec, orderBySessionGroup: true },
                );
                const resolvedScopeRollup: LedgerScopeRollup | undefined = preloadResult?.scopeRollup ?? (
                    fallbackScopeAcc && fallbackScopeEnv
                        ? { accounts: [...fallbackScopeAcc.values()], environments: [...fallbackScopeEnv.values()] }
                        : undefined
                );
                return { accumulator, scopeRollup: resolvedScopeRollup };
            });
            const finalized = acc.accumulator.finalize();
            if (acc.scopeRollup) {
                return { ...finalized, _scope_rollup: acc.scopeRollup };
            }
            return finalized;
        }
        if (operation === 'ledger-state') {
            return withReadTransaction(db, () => {
                const txVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
                if (isUninitializedOrPartialDb(db, txVersion)) {
                    return { exists: false, instanceId: null, maxSeq: 0, rateRevision: 0, eventsCount: 0, localSourceReceipts: {} };
                }
                if (txVersion !== 2)
                    throw Error(bt('ledger.err.unsupported_version'));
                const hasMeta = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='ledger_meta'").get()?.ok);
                const hasRevisions = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='event_revisions'").get()?.ok);
                const hasRateChanges = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='rate_changes'").get()?.ok);
                const hasEvents = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='events'").get()?.ok);
                const includeReceipts = options?.includeReceipts !== false;
                const hasLocalReceipts = includeReceipts && Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='local_source_receipts'").get()?.ok);
                const instanceId = hasMeta
                    ? ((db.prepare("SELECT value FROM ledger_meta WHERE key='ledger_instance_id'").get() as { value?: unknown } | undefined)?.value as string | undefined) ?? null
                    : null;
                const maxSeq = hasRevisions ? Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0) : 0;
                const rateRevision = hasRateChanges ? Number(db.prepare('SELECT COALESCE(MAX(version),0) AS n FROM rate_changes').get()?.n ?? 0) : 0;
                const eventsCount = hasEvents ? Number(db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n ?? 0) : 0;
                const localSourceReceipts = hasLocalReceipts
                    ? Object.fromEntries(
                        db.prepare('SELECT source_id,mtime_ms,size,wal_mtime_ms,wal_size,projection_version,committed_at FROM local_source_receipts').all().map(row => [
                            String(row.source_id),
                            {
                                source_id: String(row.source_id),
                                mtime_ms: Number(row.mtime_ms ?? 0),
                                size: Number(row.size ?? 0),
                                wal_mtime_ms: Number(row.wal_mtime_ms ?? 0),
                                wal_size: Number(row.wal_size ?? 0),
                                projection_version: Number(row.projection_version ?? 0),
                                committed_at: Number(row.committed_at ?? 0),
                            } satisfies LocalSourceReceipt,
                        ])
                    )
                    : {};
                return { exists: true, instanceId, maxSeq, rateRevision, eventsCount, localSourceReceipts };
            });
        }
        if ((version !== 0 && version !== 2) || (version === 0 && !isUninitializedOrPartialDb(db, version)))
            throw Error(bt('ledger.err.unsupported_structure'));
        if (operation === 'version') {
            return withReadTransaction(db, () => {
                const txVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
                if (isUninitializedOrPartialDb(db, txVersion)) return JSON.stringify([0, 0]);
                return JSON.stringify([db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n, db.prepare('SELECT COALESCE(MAX(version),0) AS n FROM rate_changes').get()?.n]);
            });
        }
        if (operation === 'locks') {
            if (isUninitializedOrPartialDb(db, version)) return {};
            if (version !== 2)
                throw Error(bt('ledger.err.rate_index_unsupported'));
            const lockRows = db.prepare('SELECT event_key,usd,unit_price FROM rate_locks LIMIT 50001').all();
            if (lockRows.length > 50000) {
                throw Error('RATE_LOCKS_EXCEED_MEMORY_LIMIT');
            }
            return Object.fromEntries(lockRows.map(row => {
                const price = JSON.parse(String(row.unit_price));
                if (!Number.isFinite(row.usd) || Number(row.usd) < 0 || !['input', 'output', 'cached'].every(key => Number.isFinite(price[key]) && price[key] >= 0))
                    throw Error(bt('ledger.err.rate_index_corrupt'));
                return [String(row.event_key), { usd: Number(row.usd), price }];
            }));
        }
        const dbIdentity = getDbIdentity(path);
        const currentInstanceId = (() => {
            try {
                const row = db.prepare("SELECT value FROM ledger_meta WHERE key='ledger_instance_id'").get() as { value?: unknown } | undefined;
                return typeof row?.value === 'string' && row.value.length > 0 ? row.value : '';
            } catch {
                return '';
            }
        })();
        const schemaCacheKey = currentInstanceId ? `${dbIdentity}|${currentInstanceId}` : '';
        const alreadyInitialized = Boolean(
            version === 2 &&
            schemaCacheKey &&
            initializedDbIdentities.has(schemaCacheKey)
        );
        if (!alreadyInitialized) {
            db.exec('PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
            let assignedInstance = '';
            // B03-01: 将全套建表、索引、兼容补列、实例标识与最终 PRAGMA user_version=2 放入同一事务，
            // 防止中断导致库停留在「有表但 user_version=0」或「user_version=2 但缺核心表」的半成品状态。
            db.exec('BEGIN IMMEDIATE;');
            try {
                db.exec([
                    "CREATE TABLE IF NOT EXISTS events(event_key TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, account_id TEXT, model TEXT NOT NULL, payload TEXT NOT NULL);",
                    "CREATE INDEX IF NOT EXISTS events_time ON events(timestamp);",
                    "CREATE INDEX IF NOT EXISTS events_account_time ON events(account_id,timestamp);",
                    "CREATE INDEX IF NOT EXISTS events_legacy_key ON events(json_extract(payload,'$.legacy_event_key'));",
                    "CREATE INDEX IF NOT EXISTS events_source_gen ON events(json_extract(payload,'$.source_id'), json_extract(payload,'$.generation_index')) WHERE json_extract(payload,'$.source_id') IS NOT NULL;",
                ].join('\n'));
                db.exec([
                    "CREATE TABLE IF NOT EXISTS event_revisions(seq INTEGER PRIMARY KEY AUTOINCREMENT,event_key TEXT NOT NULL,timestamp INTEGER NOT NULL,payload TEXT NOT NULL);",
                    "CREATE INDEX IF NOT EXISTS revisions_key ON event_revisions(event_key,seq);",
                    "CREATE INDEX IF NOT EXISTS revisions_time ON event_revisions(timestamp,seq);",
                    "CREATE TABLE IF NOT EXISTS rate_locks(event_key TEXT PRIMARY KEY,unit_price TEXT NOT NULL,usd REAL NOT NULL);",
                    "CREATE TABLE IF NOT EXISTS event_aliases(legacy_key TEXT PRIMARY KEY,event_key TEXT NOT NULL);",
                    "CREATE TABLE IF NOT EXISTS rate_changes(version INTEGER PRIMARY KEY,min_event_seq INTEGER NOT NULL);",
                    "CREATE TABLE IF NOT EXISTS snapshot_pins(snapshot_id TEXT PRIMARY KEY,revision INTEGER NOT NULL,expires INTEGER NOT NULL);",
                    "CREATE TABLE IF NOT EXISTS ledger_maintenance(key TEXT PRIMARY KEY,last_run INTEGER NOT NULL);",
                    "CREATE TABLE IF NOT EXISTS ledger_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);",
                    "CREATE TABLE IF NOT EXISTS sync_receipts(source_id TEXT PRIMARY KEY, environment_id TEXT NOT NULL DEFAULT 'local', cursor_offset INTEGER NOT NULL DEFAULT 0, step_offset INTEGER NOT NULL DEFAULT 0, last_modified_sec REAL NOT NULL DEFAULT 0, step_count INTEGER NOT NULL DEFAULT 0, committed_at INTEGER NOT NULL DEFAULT 0, incomplete INTEGER NOT NULL DEFAULT 0, unresolved_ts_offset INTEGER NOT NULL DEFAULT -1);",
                    "CREATE TABLE IF NOT EXISTS sync_receipts_by_env(environment_id TEXT NOT NULL, source_id TEXT NOT NULL, cursor_offset INTEGER NOT NULL DEFAULT 0, step_offset INTEGER NOT NULL DEFAULT 0, last_modified_sec REAL NOT NULL DEFAULT 0, step_count INTEGER NOT NULL DEFAULT 0, committed_at INTEGER NOT NULL DEFAULT 0, incomplete INTEGER NOT NULL DEFAULT 0, unresolved_ts_offset INTEGER NOT NULL DEFAULT -1, PRIMARY KEY(environment_id, source_id));",
                    "CREATE TABLE IF NOT EXISTS local_source_receipts(source_id TEXT PRIMARY KEY, mtime_ms REAL NOT NULL DEFAULT 0, size INTEGER NOT NULL DEFAULT 0, wal_mtime_ms REAL NOT NULL DEFAULT 0, wal_size INTEGER NOT NULL DEFAULT 0, projection_version INTEGER NOT NULL DEFAULT 0, committed_at INTEGER NOT NULL DEFAULT 0);",
                    "CREATE TABLE IF NOT EXISTS quota_cycle_snapshots(snapshot_key TEXT PRIMARY KEY, account_id TEXT NOT NULL DEFAULT '', account_email TEXT NOT NULL DEFAULT '', account_email_lower TEXT NOT NULL DEFAULT '', subscription_tier TEXT NOT NULL DEFAULT '', environment_kind TEXT NOT NULL DEFAULT 'local', environment_id TEXT NOT NULL DEFAULT 'local', pool_key TEXT NOT NULL, pool_display_name TEXT NOT NULL DEFAULT '', is_standalone INTEGER NOT NULL DEFAULT 0, included_subfamilies TEXT NOT NULL DEFAULT '[]', excluded_subfamilies TEXT NOT NULL DEFAULT '[]', window_kind TEXT NOT NULL, cycle_start_sec INTEGER NOT NULL, cycle_reset_sec INTEGER NOT NULL, cycle_bucket_sec INTEGER NOT NULL, min_remaining_pct REAL NOT NULL, latest_remaining_pct REAL NOT NULL, max_used_pct REAL NOT NULL, first_observed_at INTEGER NOT NULL, last_observed_at INTEGER NOT NULL, peak_observed_at INTEGER NOT NULL, observation_count INTEGER NOT NULL DEFAULT 1, source TEXT NOT NULL DEFAULT 'live');",
                    "CREATE TABLE IF NOT EXISTS quota_cycle_snapshot_observations(snapshot_key TEXT NOT NULL, observed_at INTEGER NOT NULL, remaining_pct REAL NOT NULL, subscription_tier TEXT, environment_kind TEXT, environment_id TEXT, pool_display_name TEXT, is_standalone INTEGER, included_subfamilies TEXT, excluded_subfamilies TEXT, cycle_start_sec INTEGER, cycle_reset_sec INTEGER, has_meta INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(snapshot_key, observed_at));",
                    "CREATE TABLE IF NOT EXISTS quota_cycle_snapshot_legacy_bounds(snapshot_key TEXT PRIMARY KEY, legacy_first_observed_at INTEGER NOT NULL, legacy_last_observed_at INTEGER NOT NULL);",
                    "CREATE INDEX IF NOT EXISTS quota_cycle_snapshots_reset ON quota_cycle_snapshots(cycle_reset_sec, pool_key, window_kind);",
                    "CREATE INDEX IF NOT EXISTS quota_cycle_snapshots_acc_reset ON quota_cycle_snapshots(account_id, cycle_reset_sec);",
                    "CREATE INDEX IF NOT EXISTS quota_cycle_snapshots_email_reset ON quota_cycle_snapshots(account_email_lower, cycle_reset_sec);",
                ].join('\n'));
                ensureQuotaObsMetaColumns(db);
                ensureAliasSequenceSchema(db);
                const syncReceiptCols = new Set((db.prepare('PRAGMA table_info(sync_receipts)').all() as Array<{ name: string }>).map(column => column.name));
                if (!syncReceiptCols.has('incomplete')) db.exec('ALTER TABLE sync_receipts ADD COLUMN incomplete INTEGER NOT NULL DEFAULT 0');
                if (!syncReceiptCols.has('unresolved_ts_offset')) db.exec('ALTER TABLE sync_receipts ADD COLUMN unresolved_ts_offset INTEGER NOT NULL DEFAULT -1');
                if (!(db.prepare('PRAGMA table_info(events)').all() as Array<{ name: string }>).some(column => column.name === 'observed_at')) db.exec('ALTER TABLE events ADD COLUMN observed_at REAL NOT NULL DEFAULT 0');
                db.exec('INSERT INTO event_revisions(event_key,timestamp,payload) SELECT event_key,timestamp,payload FROM events WHERE NOT EXISTS(SELECT 1 FROM event_revisions LIMIT 1);');
                ensureEventIndexSchema(db);
                db.prepare("INSERT OR IGNORE INTO ledger_meta(key,value) VALUES('ledger_instance_id', ?)").run(randomUUID());
                assignedInstance = String((db.prepare("SELECT value FROM ledger_meta WHERE key='ledger_instance_id'").get() as { value?: unknown } | undefined)?.value ?? '');
                db.exec('PRAGMA user_version=2;');
                db.exec('COMMIT;');
            } catch (error) {
                safeRollback(db);
                throw error;
            }
            if (assignedInstance) {
                initializedDbIdentities.add(`${dbIdentity}|${assignedInstance}`);
            }
        } else {
            db.exec('PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL;');
        }
        if (operation === 'events')
            return ledgerEventPage(db, options);
        if (operation === 'record-quota-snapshots') {
            const rawList = Array.isArray(options?.snapshots) ? options.snapshots : [];
            const snapshots: QuotaCycleSnapshotInput[] = [];
            for (const item of rawList) {
                if (!validQuotaCycleSnapshotInput(item)) {
                    throw Error('INVALID_QUOTA_CYCLE_SNAPSHOT');
                }
                snapshots.push(item);
            }
            if (snapshots.length === 0) return { recorded: 0 };
            db.exec(
                "CREATE TABLE IF NOT EXISTS quota_cycle_snapshot_observations(snapshot_key TEXT NOT NULL, observed_at INTEGER NOT NULL, remaining_pct REAL NOT NULL, subscription_tier TEXT, environment_kind TEXT, environment_id TEXT, pool_display_name TEXT, is_standalone INTEGER, included_subfamilies TEXT, excluded_subfamilies TEXT, cycle_start_sec INTEGER, cycle_reset_sec INTEGER, has_meta INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(snapshot_key, observed_at));" +
                "CREATE TABLE IF NOT EXISTS quota_cycle_snapshot_legacy_bounds(snapshot_key TEXT PRIMARY KEY, legacy_first_observed_at INTEGER NOT NULL, legacy_last_observed_at INTEGER NOT NULL);"
            );
            ensureQuotaObsMetaColumns(db);
            const selectExistingSnap = db.prepare(
                'SELECT account_id, account_email, account_email_lower, subscription_tier, environment_kind, environment_id, pool_display_name, is_standalone, included_subfamilies, excluded_subfamilies, cycle_start_sec, cycle_reset_sec, min_remaining_pct, latest_remaining_pct, max_used_pct, first_observed_at, last_observed_at, peak_observed_at, observation_count, source FROM quota_cycle_snapshots WHERE snapshot_key = ?'
            );
            const selectEmailSnapByAccBucket = db.prepare(
                "SELECT snapshot_key FROM quota_cycle_snapshots WHERE account_id = ? AND pool_key = ? AND window_kind = ? AND cycle_bucket_sec = ? AND snapshot_key LIKE 'email:%' LIMIT 1"
            );
            // H-57: On same-second conflict during identity migration, keep the lower remaining_pct and its matching metadata.
            const migrateObsToTargetKey = db.prepare(`
                INSERT INTO quota_cycle_snapshot_observations(
                    snapshot_key, observed_at, remaining_pct, subscription_tier, environment_kind, environment_id,
                    pool_display_name, is_standalone, included_subfamilies, excluded_subfamilies, cycle_start_sec, cycle_reset_sec, has_meta
                )
                SELECT ?, observed_at, remaining_pct, subscription_tier, environment_kind, environment_id,
                       pool_display_name, is_standalone, included_subfamilies, excluded_subfamilies, cycle_start_sec, cycle_reset_sec, has_meta
                FROM quota_cycle_snapshot_observations WHERE snapshot_key = ?
                ON CONFLICT(snapshot_key, observed_at) DO UPDATE SET
                    subscription_tier = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR (quota_cycle_snapshot_observations.has_meta = 0 AND excluded.has_meta = 1) THEN excluded.subscription_tier ELSE quota_cycle_snapshot_observations.subscription_tier END,
                    environment_kind = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR (quota_cycle_snapshot_observations.has_meta = 0 AND excluded.has_meta = 1) THEN excluded.environment_kind ELSE quota_cycle_snapshot_observations.environment_kind END,
                    environment_id = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR (quota_cycle_snapshot_observations.has_meta = 0 AND excluded.has_meta = 1) THEN excluded.environment_id ELSE quota_cycle_snapshot_observations.environment_id END,
                    pool_display_name = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR (quota_cycle_snapshot_observations.has_meta = 0 AND excluded.has_meta = 1) THEN excluded.pool_display_name ELSE quota_cycle_snapshot_observations.pool_display_name END,
                    is_standalone = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR (quota_cycle_snapshot_observations.has_meta = 0 AND excluded.has_meta = 1) THEN excluded.is_standalone ELSE quota_cycle_snapshot_observations.is_standalone END,
                    included_subfamilies = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR (quota_cycle_snapshot_observations.has_meta = 0 AND excluded.has_meta = 1) THEN excluded.included_subfamilies ELSE quota_cycle_snapshot_observations.included_subfamilies END,
                    excluded_subfamilies = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR (quota_cycle_snapshot_observations.has_meta = 0 AND excluded.has_meta = 1) THEN excluded.excluded_subfamilies ELSE quota_cycle_snapshot_observations.excluded_subfamilies END,
                    cycle_start_sec = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR (quota_cycle_snapshot_observations.has_meta = 0 AND excluded.has_meta = 1) THEN excluded.cycle_start_sec ELSE quota_cycle_snapshot_observations.cycle_start_sec END,
                    cycle_reset_sec = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR (quota_cycle_snapshot_observations.has_meta = 0 AND excluded.has_meta = 1) THEN excluded.cycle_reset_sec ELSE quota_cycle_snapshot_observations.cycle_reset_sec END,
                    has_meta = MAX(quota_cycle_snapshot_observations.has_meta, excluded.has_meta),
                    remaining_pct = MIN(quota_cycle_snapshot_observations.remaining_pct, excluded.remaining_pct)
            `);
            const deleteObsForKey = db.prepare(
                'DELETE FROM quota_cycle_snapshot_observations WHERE snapshot_key = ?'
            );
            const deleteLegacyBoundsForKey = db.prepare(
                'DELETE FROM quota_cycle_snapshot_legacy_bounds WHERE snapshot_key = ?'
            );
            const deleteSnapshotRow = db.prepare(
                'DELETE FROM quota_cycle_snapshots WHERE snapshot_key = ?'
            );
            const countObsForKey = db.prepare(
                'SELECT COUNT(*) AS n FROM quota_cycle_snapshot_observations WHERE snapshot_key = ?'
            );
            const hasAnyObservationForKey = db.prepare(
                'SELECT 1 AS ok FROM quota_cycle_snapshot_observations WHERE snapshot_key = ? LIMIT 1'
            );
            const selectLegacyBounds = db.prepare(
                'SELECT legacy_first_observed_at, legacy_last_observed_at FROM quota_cycle_snapshot_legacy_bounds WHERE snapshot_key = ?'
            );
            const upsertLegacyBounds = db.prepare(
                'INSERT INTO quota_cycle_snapshot_legacy_bounds(snapshot_key, legacy_first_observed_at, legacy_last_observed_at) VALUES(?,?,?) ON CONFLICT(snapshot_key) DO UPDATE SET legacy_first_observed_at = MIN(quota_cycle_snapshot_legacy_bounds.legacy_first_observed_at, excluded.legacy_first_observed_at), legacy_last_observed_at = MAX(quota_cycle_snapshot_legacy_bounds.legacy_last_observed_at, excluded.legacy_last_observed_at)'
            );
            const selectObservationAtTimestamp = db.prepare(
                'SELECT remaining_pct, has_meta FROM quota_cycle_snapshot_observations WHERE snapshot_key = ? AND observed_at = ? LIMIT 1'
            );
            const recordLegacySeedObservationKey = db.prepare(
                'INSERT INTO quota_cycle_snapshot_observations(snapshot_key, observed_at, remaining_pct, has_meta) VALUES(?,?,?,0) ON CONFLICT(snapshot_key, observed_at) DO UPDATE SET remaining_pct = MIN(quota_cycle_snapshot_observations.remaining_pct, excluded.remaining_pct)'
            );
            // H-58: Same-second shallower replay must never overwrite metadata of the deeper winning observation.
            const recordObservationKey = db.prepare(`
                INSERT INTO quota_cycle_snapshot_observations(
                    snapshot_key, observed_at, remaining_pct, subscription_tier, environment_kind, environment_id,
                    pool_display_name, is_standalone, included_subfamilies, excluded_subfamilies, cycle_start_sec, cycle_reset_sec, has_meta
                ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1)
                ON CONFLICT(snapshot_key, observed_at) DO UPDATE SET
                    subscription_tier = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR quota_cycle_snapshot_observations.has_meta = 0 THEN excluded.subscription_tier ELSE quota_cycle_snapshot_observations.subscription_tier END,
                    environment_kind = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR quota_cycle_snapshot_observations.has_meta = 0 THEN excluded.environment_kind ELSE quota_cycle_snapshot_observations.environment_kind END,
                    environment_id = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR quota_cycle_snapshot_observations.has_meta = 0 THEN excluded.environment_id ELSE quota_cycle_snapshot_observations.environment_id END,
                    pool_display_name = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR quota_cycle_snapshot_observations.has_meta = 0 THEN excluded.pool_display_name ELSE quota_cycle_snapshot_observations.pool_display_name END,
                    is_standalone = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR quota_cycle_snapshot_observations.has_meta = 0 THEN excluded.is_standalone ELSE quota_cycle_snapshot_observations.is_standalone END,
                    included_subfamilies = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR quota_cycle_snapshot_observations.has_meta = 0 THEN excluded.included_subfamilies ELSE quota_cycle_snapshot_observations.included_subfamilies END,
                    excluded_subfamilies = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR quota_cycle_snapshot_observations.has_meta = 0 THEN excluded.excluded_subfamilies ELSE quota_cycle_snapshot_observations.excluded_subfamilies END,
                    cycle_start_sec = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR quota_cycle_snapshot_observations.has_meta = 0 THEN excluded.cycle_start_sec ELSE quota_cycle_snapshot_observations.cycle_start_sec END,
                    cycle_reset_sec = CASE WHEN excluded.remaining_pct < quota_cycle_snapshot_observations.remaining_pct - 0.000001 OR quota_cycle_snapshot_observations.has_meta = 0 THEN excluded.cycle_reset_sec ELSE quota_cycle_snapshot_observations.cycle_reset_sec END,
                    has_meta = 1,
                    remaining_pct = MIN(quota_cycle_snapshot_observations.remaining_pct, excluded.remaining_pct)
            `);
            // H-59: Shared legacy seeding helper used by both normal and ID-only -> email migration paths.
            const ensureLegacySeedAndBounds = (
                snapKey: string,
                row: {
                    first_observed_at?: unknown;
                    last_observed_at?: unknown;
                    peak_observed_at?: unknown;
                    latest_remaining_pct?: unknown;
                    min_remaining_pct?: unknown;
                },
            ): { legacy_first_observed_at: number; legacy_last_observed_at: number } | undefined => {
                const existingBounds = selectLegacyBounds.get(snapKey) as { legacy_first_observed_at?: unknown; legacy_last_observed_at?: unknown } | undefined;
                if (existingBounds && Number.isFinite(Number(existingBounds.legacy_first_observed_at)) && Number.isFinite(Number(existingBounds.legacy_last_observed_at))) {
                    return {
                        legacy_first_observed_at: Number(existingBounds.legacy_first_observed_at),
                        legacy_last_observed_at: Number(existingBounds.legacy_last_observed_at),
                    };
                }
                if (hasAnyObservationForKey.get(snapKey)?.ok) return undefined;
                const prevLast = Number(row.last_observed_at ?? 0);
                const prevPeak = Number(row.peak_observed_at ?? 0);
                const prevFirst = Number(row.first_observed_at ?? 0);
                const prevLatest = Number(row.latest_remaining_pct ?? 100);
                const prevMin = Number(row.min_remaining_pct ?? 100);
                if (Number.isFinite(prevLast) && prevLast > 0) {
                    recordLegacySeedObservationKey.run(snapKey, Math.floor(prevLast), prevLatest);
                }
                if (Number.isFinite(prevPeak) && prevPeak > 0 && Math.floor(prevPeak) !== Math.floor(prevLast)) {
                    recordLegacySeedObservationKey.run(snapKey, Math.floor(prevPeak), prevMin);
                }
                if (Number.isFinite(prevFirst) && prevFirst > 0 && Number.isFinite(prevLast) && prevLast >= prevFirst) {
                    const f = Math.floor(prevFirst);
                    const l = Math.floor(prevLast);
                    upsertLegacyBounds.run(snapKey, f, l);
                    return { legacy_first_observed_at: f, legacy_last_observed_at: l };
                }
                return undefined;
            };
            const upsertSnapshot = db.prepare(`
                INSERT INTO quota_cycle_snapshots(
                    snapshot_key, account_id, account_email, account_email_lower, subscription_tier,
                    environment_kind, environment_id, pool_key, pool_display_name, is_standalone,
                    included_subfamilies, excluded_subfamilies, window_kind,
                    cycle_start_sec, cycle_reset_sec, cycle_bucket_sec,
                    min_remaining_pct, latest_remaining_pct, max_used_pct,
                    first_observed_at, last_observed_at, peak_observed_at,
                    observation_count, source
                ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)
                ON CONFLICT(snapshot_key) DO UPDATE SET
                    account_id = CASE
                        WHEN quota_cycle_snapshots.account_id = '' AND excluded.account_id <> '' THEN excluded.account_id
                        WHEN excluded.last_observed_at > quota_cycle_snapshots.last_observed_at AND excluded.account_id <> '' THEN excluded.account_id
                        ELSE quota_cycle_snapshots.account_id
                    END,
                    account_email = CASE
                        WHEN quota_cycle_snapshots.account_email = '' AND excluded.account_email <> '' THEN excluded.account_email
                        WHEN excluded.last_observed_at > quota_cycle_snapshots.last_observed_at AND excluded.account_email <> '' THEN excluded.account_email
                        ELSE quota_cycle_snapshots.account_email
                    END,
                    account_email_lower = CASE
                        WHEN quota_cycle_snapshots.account_email_lower = '' AND excluded.account_email_lower <> '' THEN excluded.account_email_lower
                        WHEN excluded.last_observed_at > quota_cycle_snapshots.last_observed_at AND excluded.account_email_lower <> '' THEN excluded.account_email_lower
                        ELSE quota_cycle_snapshots.account_email_lower
                    END,
                    subscription_tier = CASE
                        WHEN quota_cycle_snapshots.subscription_tier = '' AND excluded.subscription_tier <> '' THEN excluded.subscription_tier
                        WHEN excluded.last_observed_at > quota_cycle_snapshots.last_observed_at AND excluded.subscription_tier <> '' THEN excluded.subscription_tier
                        ELSE quota_cycle_snapshots.subscription_tier
                    END,
                    environment_kind = CASE WHEN excluded.last_observed_at > quota_cycle_snapshots.last_observed_at THEN excluded.environment_kind ELSE quota_cycle_snapshots.environment_kind END,
                    environment_id = CASE WHEN excluded.last_observed_at > quota_cycle_snapshots.last_observed_at THEN excluded.environment_id ELSE quota_cycle_snapshots.environment_id END,
                    pool_display_name = CASE WHEN excluded.last_observed_at > quota_cycle_snapshots.last_observed_at AND excluded.pool_display_name <> '' THEN excluded.pool_display_name ELSE quota_cycle_snapshots.pool_display_name END,
                    is_standalone = CASE WHEN excluded.last_observed_at > quota_cycle_snapshots.last_observed_at THEN excluded.is_standalone ELSE quota_cycle_snapshots.is_standalone END,
                    included_subfamilies = CASE WHEN excluded.last_observed_at > quota_cycle_snapshots.last_observed_at THEN excluded.included_subfamilies ELSE quota_cycle_snapshots.included_subfamilies END,
                    excluded_subfamilies = CASE WHEN excluded.last_observed_at > quota_cycle_snapshots.last_observed_at THEN excluded.excluded_subfamilies ELSE quota_cycle_snapshots.excluded_subfamilies END,
                    cycle_start_sec = CASE WHEN excluded.last_observed_at > quota_cycle_snapshots.last_observed_at THEN excluded.cycle_start_sec ELSE quota_cycle_snapshots.cycle_start_sec END,
                    cycle_reset_sec = CASE WHEN excluded.last_observed_at > quota_cycle_snapshots.last_observed_at THEN excluded.cycle_reset_sec ELSE quota_cycle_snapshots.cycle_reset_sec END,
                    min_remaining_pct = MIN(quota_cycle_snapshots.min_remaining_pct, excluded.min_remaining_pct),
                    latest_remaining_pct = CASE
                        WHEN excluded.last_observed_at > quota_cycle_snapshots.last_observed_at THEN excluded.latest_remaining_pct
                        WHEN excluded.last_observed_at = quota_cycle_snapshots.last_observed_at THEN MIN(quota_cycle_snapshots.latest_remaining_pct, excluded.latest_remaining_pct)
                        ELSE quota_cycle_snapshots.latest_remaining_pct
                    END,
                    max_used_pct = MAX(quota_cycle_snapshots.max_used_pct, excluded.max_used_pct),
                    first_observed_at = MIN(quota_cycle_snapshots.first_observed_at, excluded.first_observed_at),
                    last_observed_at = MAX(quota_cycle_snapshots.last_observed_at, excluded.last_observed_at),
                    peak_observed_at = CASE
                        WHEN excluded.min_remaining_pct < quota_cycle_snapshots.min_remaining_pct - 0.000001
                        THEN excluded.peak_observed_at
                        ELSE quota_cycle_snapshots.peak_observed_at
                    END,
                    observation_count = quota_cycle_snapshots.observation_count + ?
            `);
            let recordedCount = 0;
            db.exec('BEGIN IMMEDIATE');
            try {
                for (const item of snapshots) {
                    let effectiveKey = item.snapshot_key;
                    let existingRow = selectExistingSnap.get(effectiveKey) as {
                        account_id?: unknown;
                        account_email_lower?: unknown;
                        subscription_tier?: unknown;
                        min_remaining_pct?: unknown;
                        latest_remaining_pct?: unknown;
                        first_observed_at?: unknown;
                        last_observed_at?: unknown;
                        peak_observed_at?: unknown;
                    } | undefined;
                    const existingAccId = typeof existingRow?.account_id === 'string' ? existingRow.account_id.trim() : '';
                    const incomingAccId = item.account_id.trim();
                    // P1-01: Conflicting explicit account_id sharing the same email must never collapse into one row.
                    if (existingAccId && incomingAccId && existingAccId !== incomingAccId) {
                        effectiveKey = `id:${incomingAccId}|${item.pool_key}|${item.window_kind}|${item.cycle_bucket_sec}`;
                        existingRow = selectExistingSnap.get(effectiveKey) as typeof existingRow;
                    } else if (incomingAccId && effectiveKey.startsWith('id:')) {
                        // Reverse arrival: an email-keyed row already exists for this explicit account_id in the same cycle bucket
                        const existingEmailRow = selectEmailSnapByAccBucket.get(
                            incomingAccId,
                            item.pool_key,
                            item.window_kind,
                            item.cycle_bucket_sec
                        ) as { snapshot_key?: unknown } | undefined;
                        if (typeof existingEmailRow?.snapshot_key === 'string' && existingEmailRow.snapshot_key) {
                            effectiveKey = existingEmailRow.snapshot_key;
                            existingRow = selectExistingSnap.get(effectiveKey) as typeof existingRow;
                        }
                    } else if (incomingAccId && effectiveKey.startsWith('email:')) {
                        // P1-01 forward merge: an earlier ID-only row (`id:<accountId>|...`) exists for the same cycle;
                        // atomically fold it and its observations into the canonical `email:` row so the cycle never splits.
                        const idOnlyKey = `id:${incomingAccId}|${item.pool_key}|${item.window_kind}|${item.cycle_bucket_sec}`;
                        if (idOnlyKey !== effectiveKey) {
                            const idOnlyRow = selectExistingSnap.get(idOnlyKey) as Record<string, unknown> | undefined;
                            if (idOnlyRow) {
                                // H-59: Seed both idOnlyRow and any pre-existing target email row BEFORE migrating observations,
                                // so pre-upgrade legacy time bounds are preserved across the ID->email fold.
                                const idLegacyBounds = ensureLegacySeedAndBounds(idOnlyKey, idOnlyRow);
                                if (existingRow) {
                                    ensureLegacySeedAndBounds(effectiveKey, existingRow);
                                }
                                migrateObsToTargetKey.run(effectiveKey, idOnlyKey);
                                deleteObsForKey.run(idOnlyKey);
                                if (idLegacyBounds) {
                                    upsertLegacyBounds.run(
                                        effectiveKey,
                                        idLegacyBounds.legacy_first_observed_at,
                                        idLegacyBounds.legacy_last_observed_at,
                                    );
                                    deleteLegacyBoundsForKey.run(idOnlyKey);
                                }
                                // Seed or merge idOnlyRow summary into effectiveKey before applying incoming observation
                                const mergedObsCount = Math.max(
                                    Number(idOnlyRow.observation_count ?? 1),
                                    Number((countObsForKey.get(effectiveKey) as { n?: unknown } | undefined)?.n ?? 0)
                                );
                                upsertSnapshot.run(
                                    effectiveKey,
                                    incomingAccId,
                                    item.account_email,
                                    item.account_email.trim().toLowerCase(),
                                    String(idOnlyRow.subscription_tier || item.subscription_tier || ''),
                                    String(idOnlyRow.environment_kind || item.environment_kind || 'local'),
                                    String(idOnlyRow.environment_id || item.environment_id || 'local'),
                                    item.pool_key,
                                    String(idOnlyRow.pool_display_name || item.pool_display_name || ''),
                                    Number(idOnlyRow.is_standalone ?? (item.is_standalone ? 1 : 0)),
                                    String(idOnlyRow.included_subfamilies || JSON.stringify(item.included_subfamilies)),
                                    String(idOnlyRow.excluded_subfamilies || JSON.stringify(item.excluded_subfamilies)),
                                    item.window_kind,
                                    Number(idOnlyRow.cycle_start_sec ?? item.cycle_start_sec),
                                    Number(idOnlyRow.cycle_reset_sec ?? item.cycle_reset_sec),
                                    item.cycle_bucket_sec,
                                    Number(idOnlyRow.min_remaining_pct ?? 100),
                                    Number(idOnlyRow.latest_remaining_pct ?? 100),
                                    Number(idOnlyRow.max_used_pct ?? 0),
                                    Number(idOnlyRow.first_observed_at ?? item.observed_at),
                                    Number(idOnlyRow.last_observed_at ?? item.observed_at),
                                    Number(idOnlyRow.peak_observed_at ?? item.observed_at),
                                    String(idOnlyRow.source || item.source || 'live'),
                                    0,
                                );
                                db.prepare('UPDATE quota_cycle_snapshots SET observation_count = MAX(observation_count, ?) WHERE snapshot_key = ?')
                                    .run(mergedObsCount, effectiveKey);
                                deleteSnapshotRow.run(idOnlyKey);
                                existingRow = selectExistingSnap.get(effectiveKey) as typeof existingRow;
                                recordedCount += 1;
                            }
                        }
                    }
                    // P1-01 / R4 / H-59: Seed pre-upgrade snapshot rows via the shared helper before recording incoming observation.
                    const legacyBounds = existingRow
                        ? ensureLegacySeedAndBounds(effectiveKey, existingRow)
                        : undefined;
                    const inLegacyCoveredWindow = Boolean(
                        legacyBounds &&
                        Number.isFinite(Number(legacyBounds.legacy_first_observed_at)) &&
                        Number.isFinite(Number(legacyBounds.legacy_last_observed_at)) &&
                        item.observed_at >= Number(legacyBounds.legacy_first_observed_at) &&
                        item.observed_at <= Number(legacyBounds.legacy_last_observed_at)
                    );
                    const existingObsAtSec = selectObservationAtTimestamp.get(effectiveKey, item.observed_at) as {
                        remaining_pct?: unknown;
                        has_meta?: unknown;
                    } | undefined;
                    const existedObservationAtSec = Boolean(existingObsAtSec);
                    const obsDeepens = Boolean(existingObsAtSec)
                        && item.remaining_pct < Number(existingObsAtSec!.remaining_pct ?? 100) - 0.000001;
                    const obsWouldMutate = !existingObsAtSec
                        || obsDeepens
                        || Number(existingObsAtSec.has_meta ?? 0) === 0;
                    const isNewObservation = !existedObservationAtSec;
                    const countsAsNewObservation = isNewObservation && !inLegacyCoveredWindow;
                    const didMutate = !existingRow || (() => {
                        const prevLast = Number(existingRow.last_observed_at ?? 0);
                        const prevFirst = Number(existingRow.first_observed_at ?? 0);
                        const prevMin = Number(existingRow.min_remaining_pct ?? 100);
                        const prevLatest = Number(existingRow.latest_remaining_pct ?? 100);
                        const prevAccId = typeof existingRow.account_id === 'string' ? existingRow.account_id.trim() : '';
                        const prevTier = typeof existingRow.subscription_tier === 'string' ? existingRow.subscription_tier.trim() : '';
                        return (
                            countsAsNewObservation ||
                            item.observed_at > prevLast ||
                            item.observed_at < prevFirst ||
                            item.remaining_pct < prevMin - 0.000001 ||
                            (item.observed_at === prevLast && item.remaining_pct < prevLatest - 0.000001) ||
                            (prevAccId === '' && incomingAccId !== '') ||
                            (prevTier === '' && item.subscription_tier.trim() !== '') ||
                            obsDeepens
                        );
                    })();
                    if (!didMutate) continue;
                    if (obsWouldMutate) {
                        recordObservationKey.run(
                            effectiveKey,
                            item.observed_at,
                            item.remaining_pct,
                            item.subscription_tier,
                            item.environment_kind,
                            item.environment_id,
                            item.pool_display_name,
                            item.is_standalone ? 1 : 0,
                            JSON.stringify(item.included_subfamilies),
                            JSON.stringify(item.excluded_subfamilies),
                            item.cycle_start_sec,
                            item.cycle_reset_sec,
                        );
                    }
                    upsertSnapshot.run(
                        effectiveKey,
                        incomingAccId,
                        item.account_email,
                        item.account_email.trim().toLowerCase(),
                        item.subscription_tier,
                        item.environment_kind,
                        item.environment_id,
                        item.pool_key,
                        item.pool_display_name,
                        item.is_standalone ? 1 : 0,
                        JSON.stringify(item.included_subfamilies),
                        JSON.stringify(item.excluded_subfamilies),
                        item.window_kind,
                        item.cycle_start_sec,
                        item.cycle_reset_sec,
                        item.cycle_bucket_sec,
                        item.remaining_pct,
                        item.remaining_pct,
                        item.used_pct,
                        item.observed_at,
                        item.observed_at,
                        item.observed_at,
                        item.source,
                        countsAsNewObservation ? 1 : 0,
                    );
                    recordedCount += 1;
                }
                db.exec('COMMIT');
            } catch (error) {
                safeRollback(db);
                throw error;
            }
            if (recordedCount > 0 && process.platform !== 'win32') chmodSync(path, 0o600);
            return { recorded: recordedCount };
        }
        if (operation === 'backfill-index-step') {
            const currentRev = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
            return stepEventIndexBackfill(db, currentRev, {
                batchSize: typeof options?.batchSize === 'number' ? options.batchSize : undefined,
                timeBudgetMs: typeof options?.timeBudgetMs === 'number' ? options.timeBudgetMs : undefined,
            });
        }
        if (operation === 'renew') {
            const revision = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n);
            if (options.revision !== revision || !options.snapshotId)
                return false;
            if (Array.isArray(options.pinnedQuotaIdentityPairs)) {
                const pinnedDigest = computePinnedIdentityDigest([], options.pinnedQuotaIdentityPairs);
                const currentDigest = computePinnedIdentityDigest([], collectQuotaIdentityPairs(db));
                if (pinnedDigest !== currentDigest) {
                    return false;
                }
            }
            db.prepare('INSERT INTO snapshot_pins VALUES(?,?,?) ON CONFLICT(snapshot_id) DO UPDATE SET expires=excluded.expires').run(options.snapshotId, revision, Date.now() + 600000);
            return true;
        }
        const lastPrune = Number(db.prepare("SELECT last_run FROM ledger_maintenance WHERE key='revisions'").get()?.last_run ?? 0);
        if (operation === 'prune' || operation === 'save' && Date.now() - lastPrune > 60000) {
            db.prepare('DELETE FROM snapshot_pins WHERE expires<?').run(Date.now());
            const currentRevBeforePrune = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
            const indexWasCurrentBeforePrune = isEventIndexCurrent(db, currentRevBeforePrune);
            const cutoff = Number(db.prepare('SELECT COALESCE(MIN(revision),(SELECT COALESCE(MAX(seq),0) FROM event_revisions)) AS revision FROM snapshot_pins').get()?.revision);
            const lastDeadRowCompaction = Number(db.prepare("SELECT last_run FROM ledger_maintenance WHERE key='alias_dead_rows'").get()?.last_run ?? 0);
            const shouldCompactAliasedDeadRows = operation === 'prune' || (Date.now() - lastDeadRowCompaction > 3600 * 1000);
            db.exec('BEGIN IMMEDIATE');
            try {
                db.prepare('DELETE FROM event_revisions WHERE seq<? AND seq<>(SELECT MAX(n.seq) FROM event_revisions n WHERE n.event_key=event_revisions.event_key AND n.seq<=?)').run(cutoff, cutoff);
                if (shouldCompactAliasedDeadRows) {
                    // Preserve all historical locked rates on canonical keys before compacting superseded alias payload rows.
                    db.exec(`INSERT OR IGNORE INTO rate_locks(event_key, unit_price, usd)
                             SELECT a.event_key, l.unit_price, l.usd
                             FROM event_aliases a
                             JOIN events ce ON ce.event_key = a.event_key
                             JOIN rate_locks l ON l.event_key = a.legacy_key
                             WHERE a.legacy_key <> a.event_key`);
                    // Remove historical revision payloads belonging strictly to aliases already superseded at or before the active pin cutoff.
                    db.prepare(`DELETE FROM event_revisions
                                WHERE seq < ?
                                  AND EXISTS (
                                      SELECT 1 FROM event_aliases a
                                      JOIN events ce ON ce.event_key = a.event_key
                                      LEFT JOIN event_alias_sequences seq ON seq.legacy_key = a.legacy_key
                                      WHERE a.legacy_key = event_revisions.event_key
                                        AND a.legacy_key <> a.event_key
                                        AND COALESCE(seq.created_seq,0) <= ?
                                  )`).run(cutoff, cutoff);
                    // Remove superseded alias payload rows from events when no active pinned revision still references them.
                    db.prepare(`DELETE FROM events
                                WHERE EXISTS (
                                    SELECT 1 FROM event_aliases a
                                    JOIN events ce ON ce.event_key = a.event_key
                                    LEFT JOIN event_alias_sequences seq ON seq.legacy_key = a.legacy_key
                                    WHERE a.legacy_key = events.event_key
                                      AND a.legacy_key <> a.event_key
                                      AND COALESCE(seq.created_seq,0) <= ?
                                )
                                AND NOT EXISTS (
                                    SELECT 1 FROM event_revisions r
                                    WHERE r.event_key = events.event_key
                                      AND r.seq >= ?
                                )`).run(cutoff, cutoff);
                    db.prepare("INSERT OR REPLACE INTO ledger_maintenance VALUES('alias_dead_rows',?)").run(Date.now());
                }
                if (indexWasCurrentBeforePrune) {
                    const currentRevAfterPrune = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
                    markEventIndexSynced(db, currentRevAfterPrune, { skipCounts: true });
                }
                db.prepare("INSERT OR REPLACE INTO ledger_maintenance VALUES('revisions',?)").run(Date.now());
                db.exec('COMMIT');
            }
            catch (error) {
                safeRollback(db);
                throw error;
            }
            try {
                db.exec('PRAGMA wal_checkpoint(PASSIVE);');
                const pageSize = Number(db.prepare('PRAGMA page_size').get()?.page_size ?? 4096);
                const pageCount = Number(db.prepare('PRAGMA page_count').get()?.page_count ?? 0);
                const freePages = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0);
                const freeBytes = freePages * pageSize;
                const lastVacuum = Number(db.prepare("SELECT last_run FROM ledger_maintenance WHERE key='vacuum'").get()?.last_run ?? 0);
                const shouldVacuum =
                    (operation === 'prune' && freeBytes >= 4 * 1024 * 1024) ||
                    (Date.now() - lastVacuum > 6 * 3600 * 1000 &&
                        freeBytes >= 32 * 1024 * 1024 &&
                        pageCount > 0 &&
                        freePages / pageCount >= 0.25);
                if (shouldVacuum) {
                    db.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');
                    db.prepare("INSERT OR REPLACE INTO ledger_maintenance VALUES('vacuum',?)").run(Date.now());
                }
            } catch {
                // 只读并发持有快照时延后至下个维护周期执行物理紧缩，不阻断写入
            }
            if (operation === 'prune')
                return { pruned: true };
        }
        if (operation === 'count') {
            const dbCount = Number(
                db.prepare('SELECT COUNT(*) AS count FROM events e LEFT JOIN event_aliases a ON a.legacy_key=e.event_key WHERE a.legacy_key IS NULL').get()?.count ?? 0
            );
            if (hasCompletedLegacyImport(db)) return dbCount;
            const legacyEvents = getLegacyEvents();
            if (legacyEvents.length === 0) return dbCount;
            const checkExists = db.prepare('SELECT 1 AS ok FROM events WHERE event_key=? UNION ALL SELECT 1 AS ok FROM event_aliases WHERE legacy_key=? LIMIT 1');
            let unimported = 0;
            for (const ev of legacyEvents) {
                if (isSyntheticRecoveredDb(ev.db_file) || !ev.event_key) continue;
                if (!checkExists.get(ev.event_key, ev.event_key)) unimported++;
            }
            return dbCount + unimported;
        }
        if (operation === 'purge-forked-clones') {
            const rawTargets = Array.isArray(options?.targets) ? options.targets : [];
            const targets: Array<{ dbFile: string; excludedSet: Set<number> }> = [];
            for (const item of rawTargets) {
                if (!item || typeof item !== 'object') continue;
                const dbFile = typeof item.dbFile === 'string' ? item.dbFile.trim() : '';
                if (!dbFile) continue;
                const rawIndices = Array.isArray(item.excludedGenIndices) ? item.excludedGenIndices : [];
                const excludedSet = new Set<number>();
                for (const n of rawIndices) {
                    if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) {
                        excludedSet.add(n);
                    }
                }
                if (excludedSet.size > 0) {
                    targets.push({ dbFile, excludedSet });
                }
            }
            if (targets.length === 0) {
                return { deleted: 0 };
            }

            const selectByDb = db.prepare(
                "SELECT event_key, payload, json_extract(payload, '$.generation_index') AS gen_idx, json_extract(payload, '$.legacy_event_key') AS legacy_event_key FROM events WHERE json_extract(payload, '$.db_file') = ? AND json_extract(payload, '$.generation_index') IS NOT NULL"
            );
            const selectEventByKey = db.prepare('SELECT payload FROM events WHERE event_key = ?');
            const selectAliasByEvent = db.prepare('SELECT legacy_key FROM event_aliases WHERE event_key = ?');
            const selectAliasOwner = db.prepare('SELECT event_key FROM event_aliases WHERE legacy_key = ?');
            const deleteEvent = db.prepare('DELETE FROM events WHERE event_key = ?');
            const deleteEventIndex = db.prepare('DELETE FROM event_index WHERE event_key = ?');
            const deleteRevision = db.prepare('DELETE FROM event_revisions WHERE event_key = ?');
            const deleteRateLock = db.prepare('DELETE FROM rate_locks WHERE event_key = ?');
            const deleteAlias = db.prepare('DELETE FROM event_aliases WHERE event_key = ? OR legacy_key = ?');
            const deleteAliasPair = db.prepare('DELETE FROM event_aliases WHERE legacy_key = ? AND event_key = ?');

            let deleted = 0;
            const eventKeysToDelete = new Set<string>();
            const allCleanupKeys = new Set<string>();
            const aliasPairsToUnbind: Array<[string, string]> = [];
            const revBeforePurge = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
            const indexWasCurrentBeforePurge = isEventIndexCurrent(db, revBeforePurge);

            db.exec('BEGIN IMMEDIATE');
            try {
                for (const target of targets) {
                    const rows = selectByDb.all(target.dbFile) as Array<{
                        event_key: unknown;
                        payload: unknown;
                        gen_idx: unknown;
                        legacy_event_key: unknown;
                    }>;
                    for (const row of rows) {
                        const genIdx = typeof row.gen_idx === 'number' ? row.gen_idx : Number.NaN;
                        if (!Number.isSafeInteger(genIdx) || !target.excludedSet.has(genIdx)) continue;
                        const eventKey = typeof row.event_key === 'string' ? row.event_key : '';
                        if (!eventKey) continue;
                        let targetParsed: LedgerEvent | null = null;
                        try {
                            targetParsed = JSON.parse(String(row.payload)) as LedgerEvent;
                        } catch {
                            targetParsed = null;
                        }
                        eventKeysToDelete.add(eventKey);
                        allCleanupKeys.add(eventKey);
                        // P0-01: Only follow verified aliases pointing to this canonical eventKey; never unconditionally
                        // delete row.legacy_event_key when it belongs to an independent/conflicting canonical row.
                        for (const aliasRow of selectAliasByEvent.all(eventKey) as Array<{ legacy_key?: unknown }>) {
                            const legacyKey = typeof aliasRow.legacy_key === 'string' ? aliasRow.legacy_key : '';
                            if (!legacyKey || legacyKey === eventKey) continue;
                            const legacyEvRow = selectEventByKey.get(legacyKey) as { payload?: unknown } | undefined;
                            if (legacyEvRow?.payload) {
                                let compatible = false;
                                if (targetParsed) {
                                    try {
                                        const legacyParsed = JSON.parse(String(legacyEvRow.payload)) as LedgerEvent;
                                        compatible = isCompatibleLegacyEventMatch(targetParsed, legacyParsed);
                                    } catch {
                                        compatible = false;
                                    }
                                }
                                if (compatible) {
                                    eventKeysToDelete.add(legacyKey);
                                    allCleanupKeys.add(legacyKey);
                                } else {
                                    aliasPairsToUnbind.push([legacyKey, eventKey]);
                                }
                            } else {
                                // Pure alias row with no independent event row in events table
                                const owner = selectAliasOwner.get(legacyKey) as { event_key?: unknown } | undefined;
                                if (owner?.event_key === eventKey) {
                                    allCleanupKeys.add(legacyKey);
                                }
                            }
                        }
                    }
                }

                const upsertEventIndex = db.prepare(UPSERT_EVENT_INDEX_SQL);
                const selectMaxSeqByKey = db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM event_revisions WHERE event_key = ?');
                const insertRev = db.prepare('INSERT INTO event_revisions(event_key,timestamp,payload) VALUES(?,?,?)');
                let indexRepairIncomplete = false;
                for (const [legacyKey, targetKey] of aliasPairsToUnbind) {
                    deleteAliasPair.run(legacyKey, targetKey);
                    // P0-C: Re-index revived independent event in the same transaction so event_index never misses it.
                    if (indexWasCurrentBeforePurge && !eventKeysToDelete.has(legacyKey)) {
                        const revivedRow = selectEventByKey.get(legacyKey) as { payload?: unknown } | undefined;
                        if (revivedRow?.payload) {
                            try {
                                const revivedEvent = JSON.parse(String(revivedRow.payload)) as LedgerEvent;
                                let revivedSeq = Number((selectMaxSeqByKey.get(legacyKey) as { seq?: unknown } | undefined)?.seq ?? 0);
                                if (revivedSeq <= 0) {
                                    const revInfo = insertRev.run(legacyKey, Number(revivedEvent.timestamp_seconds ?? 0), String(revivedRow.payload));
                                    revivedSeq = Number(revInfo.lastInsertRowid ?? 0);
                                }
                                runUpsertEventIndex(upsertEventIndex, { ...revivedEvent, event_key: legacyKey }, revivedSeq);
                            } catch {
                                indexRepairIncomplete = true;
                            }
                        }
                    }
                }
                for (const eventKey of eventKeysToDelete) {
                    deleted += Number(deleteEvent.run(eventKey).changes ?? 0);
                    deleteEventIndex.run(eventKey);
                    deleteRevision.run(eventKey);
                }
                for (const key of allCleanupKeys) {
                    deleteEventIndex.run(key);
                    deleteRateLock.run(key);
                    deleteAlias.run(key, key);
                }

                if (deleted > 0) {
                    db.prepare('INSERT INTO rate_changes VALUES((SELECT COALESCE(MAX(version),0)+1 FROM rate_changes),?)').run(0);
                }
                if (indexWasCurrentBeforePurge && !indexRepairIncomplete) {
                    const revAfterPurge = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
                    markEventIndexSynced(db, revAfterPurge, { skipCounts: true });
                } else if (deleted > 0 || indexRepairIncomplete) {
                    resetEventIndexBackfillState(db);
                }
                db.exec('COMMIT');
            } catch (error) {
                safeRollback(db);
                throw error;
            }

            if (deleted > 0) {
                invalidateAggregateIndexCache(getDbIdentity(path));
                if (process.platform !== 'win32') chmodSync(path, 0o600);
                const ratesPath = join(dirname(path), 'usage-rate-locks.json');
                if (existsSync(ratesPath)) {
                    syncRateLocksJsonMirrorIfBounded(db, path, ratesPath);
                }
            }
            return { deleted };
        }
        if (operation === 'revalue') {
            if (!hasCompletedLegacyImport(db)) {
                ensureImportedLegacyBaseline(db, path, legacyPath, getLegacyEvents(), options?.action === 'preview');
            } else if (options?.action === 'preview') {
                try { ensureImportedLegacyRates(db, path); } catch {}
            }
            reconcileDuplicateLegacyAliases(db);
            repairConflictingLegacyAliases(db);
            const revResult = revalueLedger(db, path, options);
            if (options?.action === 'apply' || options?.action === 'restore') {
                invalidateAggregateIndexCache(getDbIdentity(path));
                refreshImportedRatesStamp(path, db);
            }
            return revResult;
        }
        if (operation === 'save-locks') {
            const sequence = db.prepare('SELECT MIN(seq) AS seq FROM event_revisions WHERE event_key=?');
            const put = db.prepare('INSERT INTO rate_locks VALUES(?,?,?) ON CONFLICT(event_key) DO UPDATE SET unit_price=excluded.unit_price,usd=excluded.usd');
            const remove = db.prepare('DELETE FROM rate_locks WHERE event_key=?');
            let minSeq = Number.POSITIVE_INFINITY;
            let changed = false;
            db.exec('BEGIN IMMEDIATE');
            try {
                const entryList = Object.entries<any>(options.entries);
                const removeKeys: string[] = Array.isArray(options?.removeKeys) ? options.removeKeys : [];
                const usePointLookup = entryList.length + removeKeys.length <= 512;
                const selectOneLock = usePointLookup
                    ? db.prepare('SELECT unit_price,usd FROM rate_locks WHERE event_key=?')
                    : null;
                const existing = usePointLookup ? null : new Map<string, { unit_price: string; usd: number }>();
                if (existing) {
                    for (const row of db.prepare('SELECT event_key,unit_price,usd FROM rate_locks').iterate() as Iterable<any>) {
                        existing.set(String(row.event_key), { unit_price: String(row.unit_price), usd: Number(row.usd) });
                    }
                }
                const getPrevLock = (key: string): { unit_price: string; usd: number } | undefined => {
                    if (existing) return existing.get(key);
                    const row = selectOneLock!.get(key) as { unit_price?: unknown; usd?: unknown } | undefined;
                    return row ? { unit_price: String(row.unit_price), usd: Number(row.usd) } : undefined;
                };
                for (const [key, entry] of entryList) {
                    if (
                        !entry ||
                        typeof entry !== 'object' ||
                        typeof entry.usd !== 'number' ||
                        !Number.isFinite(entry.usd) ||
                        entry.usd < 0 ||
                        !isValidRateLockPrice(entry.price)
                    ) {
                        throw Error(bt('ledger.err.invalid_rate_lock'));
                    }
                    const price = JSON.stringify(compactUnitPrice(entry.price));
                    const prev = getPrevLock(key);
                    if (!prev || prev.unit_price !== price || prev.usd !== Number(entry.usd)) {
                        changed = true;
                        const seq = sequence.get(key)?.seq;
                        if (typeof seq === 'number')
                            minSeq = Math.min(minSeq, seq);
                        put.run(key, price, entry.usd);
                    }
                }
                for (const key of removeKeys) {
                    if (!Object.hasOwn(options.entries, key) && getPrevLock(key)) {
                        remove.run(key);
                        changed = true;
                        const seq = sequence.get(key)?.seq;
                        if (typeof seq === 'number')
                            minSeq = Math.min(minSeq, seq);
                    }
                }
                if (changed) {
                    const effectiveMinSeq = Number.isFinite(minSeq) ? minSeq : 0;
                    db.prepare('INSERT INTO rate_changes VALUES((SELECT COALESCE(MAX(version),0)+1 FROM rate_changes),?)').run(effectiveMinSeq);
                }
                db.exec('COMMIT');
            }
            catch (error) {
                safeRollback(db);
                throw error;
            }
            if (changed) {
                invalidateAggregateIndexCache(getDbIdentity(path));
            }
            return { saved: Object.keys(options.entries).length };
        }
        if (operation === 'import-legacy-baseline') {
            if (!hasCompletedLegacyImport(db)) {
                const legacyEvents = getLegacyEvents();
                ensureImportedLegacyBaseline(db, path, legacyPath, legacyEvents, true);
            } else {
                try { ensureImportedLegacyRates(db, path); } catch {}
            }
            reconcileDuplicateLegacyAliases(db);
            repairConflictingLegacyAliases(db);
            if (process.platform !== 'win32') chmodSync(path, 0o600);
            const instanceId = ((db.prepare("SELECT value FROM ledger_meta WHERE key='ledger_instance_id'").get() as { value?: unknown } | undefined)?.value as string | undefined) ?? null;
            const maxSeq = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
            const rateRevision = Number(db.prepare('SELECT COALESCE(MAX(version),0) AS n FROM rate_changes').get()?.n ?? 0);
            const eventsCount = Number(db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n ?? 0);
            return {
                imported: true,
                ledgerState: {
                    exists: true,
                    instanceId,
                    maxSeq,
                    rateRevision,
                    eventsCount,
                },
            };
        }
        if (operation === 'aggregate') {
            let legacyEvents: LedgerEvent[] = [];
            if (!hasCompletedLegacyImport(db)) {
                legacyEvents = getLegacyEvents();
                ensureImportedLegacyBaseline(db, path, legacyPath, legacyEvents);
            } else {
                try {
                    legacyEvents = getLegacyEvents();
                } catch {
                    legacyEvents = [];
                }
            }
            reconcileDuplicateLegacyAliases(db);
            repairConflictingLegacyAliases(db);
            return {
                ...aggregateLedger(db, { ...options, cacheKey: getDbRuntimeIdentity(db, path) }),
                ledger_review_records: legacyEvents.filter(event => !event.source_id || isSyntheticRecoveredDb(event.db_file)).length,
            };
        }
        if (!hasCompletedLegacyImport(db)) {
            getLegacyEvents();
        }
        try {
            settlePendingRevalueJournal(db, path);
            refreshImportedRatesStamp(path, db);
        } catch {
            // 磁盘异常导致重估回执暂无法落盘时，不阻断正常使用事件入账；后续 revalue 入口会再次结算
        }
        reconcileDuplicateLegacyAliases(db);
        repairConflictingLegacyAliases(db);
        const eventList: LedgerEvent[] = Array.isArray(events) ? events : [];
        if (!eventList.every(validLedgerEvent))
            throw Error(bt('ledger.err.invalid_usage_event'));
        const receiptList: SyncReceipt[] = Array.isArray(options?.receipts) ? options.receipts : [];
        if (!receiptList.every(validSyncReceipt))
            throw Error(bt('ledger.err.invalid_usage_event'));
        const localSourceReceiptList: LocalSourceReceipt[] = Array.isArray(options?.localSourceReceipts) ? options.localSourceReceipts : [];
        if (!localSourceReceiptList.every(validLocalSourceReceipt))
            throw Error(bt('ledger.err.invalid_usage_event'));
        const billingPrices: Record<string, ApiPricingEntry> | undefined =
            options?.billingPrices && typeof options.billingPrices === 'object' ? options.billingPrices : undefined;
        const ratesPath = join(dirname(path), 'usage-rate-locks.json');
        if (billingPrices) {
            ensureImportedLegacyRates(db, path);
        } else if (existsSync(ratesPath)) {
            try { ensureImportedLegacyRates(db, path); } catch {}
        }

        const upsert = db.prepare('INSERT INTO events(event_key,timestamp,account_id,model,payload,observed_at) VALUES(?,?,?,?,?,?) ON CONFLICT(event_key) DO UPDATE SET timestamp=excluded.timestamp,account_id=excluded.account_id,model=excluded.model,payload=excluded.payload,observed_at=excluded.observed_at WHERE payload<>excluded.payload');
        const updateObserved = db.prepare('UPDATE events SET observed_at=MAX(observed_at,?) WHERE event_key=?');
        const revision = db.prepare('INSERT INTO event_revisions(event_key,timestamp,payload) VALUES(?,?,?)');
        const previous = db.prepare('SELECT payload,observed_at FROM events WHERE event_key=?');
        const byLegacyKey = db.prepare("SELECT event_key,payload,observed_at FROM events WHERE json_extract(payload,'$.legacy_event_key')=? AND event_key<>?");
        const bySourceGen = db.prepare("SELECT event_key,payload,observed_at FROM events WHERE json_extract(payload,'$.source_id')=? AND json_extract(payload,'$.generation_index')=? AND event_key<>?");
        const copyLock = db.prepare('INSERT OR IGNORE INTO rate_locks(event_key,unit_price,usd) SELECT ?,unit_price,usd FROM rate_locks WHERE event_key=?');
        const alias = prepareAliasWrite(db);
        const redirectAlias = db.prepare('UPDATE event_aliases SET event_key=? WHERE event_key=?');
        const deleteSelfAlias = db.prepare('DELETE FROM event_aliases WHERE legacy_key=?');
        const selectCanonicalByAlias = db.prepare('SELECT a.event_key, e.payload, e.observed_at FROM event_aliases a JOIN events e ON e.event_key=a.event_key WHERE a.legacy_key=? AND a.event_key<>?');
        const selectExistingAlias = db.prepare('SELECT event_key FROM event_aliases WHERE legacy_key=?');
        const selectRateLock = db.prepare('SELECT unit_price,usd FROM rate_locks WHERE event_key=?');
        const saveRateLock = db.prepare('INSERT INTO rate_locks(event_key,unit_price,usd) VALUES(?,?,?) ON CONFLICT(event_key) DO UPDATE SET unit_price=excluded.unit_price,usd=excluded.usd');
        const firstSequence = db.prepare('SELECT MIN(seq) AS seq FROM event_revisions WHERE event_key=?');
        db.exec(
            "CREATE TABLE IF NOT EXISTS sync_receipts_by_env(environment_id TEXT NOT NULL, source_id TEXT NOT NULL, cursor_offset INTEGER NOT NULL DEFAULT 0, step_offset INTEGER NOT NULL DEFAULT 0, last_modified_sec REAL NOT NULL DEFAULT 0, step_count INTEGER NOT NULL DEFAULT 0, committed_at INTEGER NOT NULL DEFAULT 0, incomplete INTEGER NOT NULL DEFAULT 0, unresolved_ts_offset INTEGER NOT NULL DEFAULT -1, PRIMARY KEY(environment_id, source_id));"
        );
        const upsertReceipt = db.prepare(
            'INSERT INTO sync_receipts(source_id,environment_id,cursor_offset,step_offset,last_modified_sec,step_count,committed_at,incomplete,unresolved_ts_offset) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET environment_id=excluded.environment_id,cursor_offset=excluded.cursor_offset,step_offset=excluded.step_offset,last_modified_sec=excluded.last_modified_sec,step_count=excluded.step_count,committed_at=excluded.committed_at,incomplete=excluded.incomplete,unresolved_ts_offset=excluded.unresolved_ts_offset WHERE excluded.committed_at > sync_receipts.committed_at OR (excluded.committed_at = sync_receipts.committed_at AND (excluded.cursor_offset > sync_receipts.cursor_offset OR (excluded.cursor_offset = sync_receipts.cursor_offset AND excluded.incomplete < sync_receipts.incomplete)))'
        );
        const upsertEnvReceipt = db.prepare(
            'INSERT INTO sync_receipts_by_env(environment_id,source_id,cursor_offset,step_offset,last_modified_sec,step_count,committed_at,incomplete,unresolved_ts_offset) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(environment_id,source_id) DO UPDATE SET cursor_offset=excluded.cursor_offset,step_offset=excluded.step_offset,last_modified_sec=excluded.last_modified_sec,step_count=excluded.step_count,committed_at=excluded.committed_at,incomplete=excluded.incomplete,unresolved_ts_offset=excluded.unresolved_ts_offset WHERE excluded.committed_at > sync_receipts_by_env.committed_at OR (excluded.committed_at = sync_receipts_by_env.committed_at AND (excluded.cursor_offset > sync_receipts_by_env.cursor_offset OR (excluded.cursor_offset = sync_receipts_by_env.cursor_offset AND excluded.incomplete < sync_receipts_by_env.incomplete)))'
        );
        const upsertLocalSourceReceipt = db.prepare(
            'INSERT INTO local_source_receipts(source_id,mtime_ms,size,wal_mtime_ms,wal_size,projection_version,committed_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET mtime_ms=excluded.mtime_ms,size=excluded.size,wal_mtime_ms=excluded.wal_mtime_ms,wal_size=excluded.wal_size,projection_version=excluded.projection_version,committed_at=excluded.committed_at'
        );

        let locksWritten = 0;
        let copiedLocks = 0;
        let aliasesWritten = 0;
        let receiptsWritten = 0;
        let localSourceReceiptsWritten = 0;
        let changedRateMinSeq = Number.POSITIVE_INFINITY;

        const writtenLocks: Record<string, { usd: number; price: ApiPricing }> = Object.create(null);
        const MAX_RETURNED_WRITTEN_LOCKS = 2048;
        let writtenLocksTruncated = false;
        const recordWrittenLock = (key: string, usd: number, price: ApiPricing) => {
            if (writtenLocksTruncated) return;
            if (!Object.hasOwn(writtenLocks, key) && Object.keys(writtenLocks).length >= MAX_RETURNED_WRITTEN_LOCKS) {
                writtenLocksTruncated = true;
                return;
            }
            writtenLocks[key] = { usd, price };
        };
        const saveLegacyLockVerifier = createLegacyRateLockVerifier(db, { cacheResults: false });
        const applyRateLockForEvent = (finalKey: string, finalEvent: LedgerEvent) => {
            if (!billingPrices || finalEvent.timestamp_seconds <= 0 || isSyntheticRecoveredDb(finalEvent.db_file)) return;
            const rawLockRow = selectRateLock.get(finalKey) as { unit_price?: string; usd?: number } | undefined;
            const rawLock = rawLockRow && rawLockRow.unit_price !== undefined
                ? { unit_price: String(rawLockRow.unit_price), usd: Number(rawLockRow.usd) }
                : undefined;
            const canInheritLegacy = Boolean(
                !rawLock &&
                finalEvent.legacy_event_key &&
                saveLegacyLockVerifier.canInheritLegacyLock(finalKey, finalEvent.legacy_event_key, finalEvent)
            );
            const legacyLockRow = canInheritLegacy
                ? (selectRateLock.get(finalEvent.legacy_event_key!) as { unit_price?: string; usd?: number } | undefined)
                : undefined;
            const legacyLock = legacyLockRow && legacyLockRow.unit_price !== undefined
                ? { unit_price: String(legacyLockRow.unit_price), usd: Number(legacyLockRow.usd) }
                : undefined;
            const lockPriceJson = rawLock?.unit_price ?? legacyLock?.unit_price;
            // P2-01: Validate lock JSON shape safely so one corrupt historical lock never aborts an entire save batch.
            const locked = lockPriceJson ? parseValidRateLockPriceJson(lockPriceJson) : null;
            const zeroSentinel = isUnpricedZeroSentinel(locked);
            const cw = finalEvent.cache_write_tokens ?? 0;
            const lockedMissingCw = Boolean(
                locked &&
                cw > 0 &&
                (() => {
                    const eff = resolveContextTierPricing(locked, finalEvent.input_tokens + finalEvent.cached_tokens + cw);
                    return !Number.isFinite(eff.cacheWrite) || eff.cacheWrite! < 0;
                })()
            );
            const canReuseLocked = Boolean(locked && !zeroSentinel && !lockedMissingCw);
            if (canReuseLocked && locked) {
                const preservedUsd = !finalEvent.source_id && rawLock?.usd !== undefined && rawLock?.usd !== null
                    ? Number(rawLock.usd)
                    : null;
                const nextUsd = preservedUsd !== null && Number.isFinite(preservedUsd)
                    ? preservedUsd
                    : calculateEstimatedUsd(
                        finalEvent.input_tokens,
                        finalEvent.output_tokens,
                        finalEvent.cached_tokens,
                        locked,
                        cw
                    );
                if (!rawLock || Number(rawLock.usd) !== nextUsd) {
                    saveRateLock.run(finalKey, lockPriceJson!, nextUsd);
                    recordWrittenLock(finalKey, nextUsd, locked);
                    locksWritten++;
                    const seqRow = firstSequence.get(finalKey) as { seq?: number } | undefined;
                    if (typeof seqRow?.seq === 'number') {
                        changedRateMinSeq = Math.min(changedRateMinSeq, seqRow.seq);
                    }
                }
                return;
            }
            const normalizedModel = resolveDatabaseModelFullName(finalEvent.model, null);
            const priceEntry = lookupPricingEntry(billingPrices, normalizedModel)?.entry;
            const resolvedPrice = resolvePricingForTimestamp(priceEntry, finalEvent.timestamp_seconds, normalizedModel);
            const effectivePrice = resolvedPrice
                ? resolveContextTierPricing(resolvedPrice, finalEvent.input_tokens + finalEvent.cached_tokens + cw)
                : null;
            if (
                resolvedPrice &&
                !isUnpricedZeroSentinel(resolvedPrice) &&
                effectivePrice &&
                (cw === 0 || (Number.isFinite(effectivePrice.cacheWrite) && effectivePrice.cacheWrite! >= 0))
            ) {
                const nextUsd = calculateEstimatedUsd(
                    finalEvent.input_tokens,
                    finalEvent.output_tokens,
                    finalEvent.cached_tokens,
                    resolvedPrice,
                    cw
                );
                const compactPriceObj = compactUnitPrice(resolvedPrice);
                const compactJson = JSON.stringify(compactPriceObj);
                saveRateLock.run(finalKey, compactJson, nextUsd);
                recordWrittenLock(finalKey, nextUsd, compactPriceObj);
                locksWritten++;
                const seqRow = firstSequence.get(finalKey) as { seq?: number } | undefined;
                if (typeof seqRow?.seq === 'number') {
                    changedRateMinSeq = Math.min(changedRateMinSeq, seqRow.seq);
                }
            }
        };

        const revBeforeSave = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
        const indexWasCurrentBeforeSave = isEventIndexCurrent(db, revBeforeSave);
        const activeBackfillCursor = indexWasCurrentBeforeSave ? null : getActiveEventIndexBackfillCursor(db);
        const shouldMaintainIndexForKey = (key: string): boolean =>
            indexWasCurrentBeforeSave || (activeBackfillCursor !== null && key <= activeBackfillCursor);
        const upsertEventIndex = (indexWasCurrentBeforeSave || activeBackfillCursor !== null)
            ? db.prepare(UPSERT_EVENT_INDEX_SQL)
            : null;
        const deleteEventIndex = (indexWasCurrentBeforeSave || activeBackfillCursor !== null)
            ? db.prepare('DELETE FROM event_index WHERE event_key=?')
            : null;
        const upsertEventIndexIfNeeded = (ev: LedgerEvent, seq: number) => {
            if (upsertEventIndex && ev.event_key && shouldMaintainIndexForKey(ev.event_key)) {
                runUpsertEventIndex(upsertEventIndex, ev, seq);
            }
        };
        const deleteEventIndexIfNeeded = (key: string) => {
            if (deleteEventIndex && key && shouldMaintainIndexForKey(key)) {
                deleteEventIndex.run(key);
            }
        };

        const bindAliases = (
            targetKey: string,
            targetEvent: LedgerEvent,
            legacyKey: string | undefined,
            matches: LegacyCandidateRow[],
            existingRevisionSeq: number | null,
            hasLegacyConflict: boolean
        ) => {
            const matchedKeySet = new Set(matches.map(m => m.event_key));
            const newAliasKeys: string[] = [];
            for (let i = matches.length - 1; i >= 0; i--) {
                const match = matches[i]!;
                if (match.event_key === targetKey) continue;
                const existing = selectExistingAlias.get(match.event_key) as { event_key?: unknown } | undefined;
                if (!existing) {
                    newAliasKeys.push(match.event_key);
                }
            }
            const needsLegacyAlias = Boolean(
                !hasLegacyConflict &&
                legacyKey &&
                legacyKey !== targetKey &&
                !selectExistingAlias.get(legacyKey)
            );
            let aliasSeq = existingRevisionSeq;
            let wroteTargetIndex = existingRevisionSeq !== null;
            if ((newAliasKeys.length > 0 || needsLegacyAlias) && aliasSeq === null) {
                const payload = JSON.stringify(targetEvent);
                const revInfo = revision.run(targetKey, targetEvent.timestamp_seconds, payload);
                aliasSeq = Number(revInfo.lastInsertRowid ?? 0);
                upsertEventIndexIfNeeded({ ...targetEvent, event_key: targetKey }, aliasSeq);
                wroteTargetIndex = true;
            }
            const effectiveSeq = aliasSeq ?? Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
            for (let i = matches.length - 1; i >= 0; i--) {
                const match = matches[i]!;
                if (match.event_key === targetKey) continue;
                copiedLocks += Number(copyLock.run(targetKey, match.event_key).changes ?? 0);
                const existing = selectExistingAlias.get(match.event_key) as { event_key?: unknown } | undefined;
                if (!existing) {
                    aliasesWritten += Number(alias(match.event_key, targetKey, effectiveSeq).changes ?? 0);
                } else if (existing.event_key !== targetKey) {
                    aliasesWritten += Number(redirectAlias.run(targetKey, String(existing.event_key)).changes ?? 0);
                }
                aliasesWritten += Number(redirectAlias.run(targetKey, match.event_key).changes ?? 0);
                deleteEventIndexIfNeeded(match.event_key);
            }
            if (legacyKey && legacyKey !== targetKey) {
                if (hasLegacyConflict) {
                    // D01: Ambiguous legacy_event_key shared by incompatible canonical events must not redirect/claim alias
                    if (!previous.get(legacyKey)) {
                        deleteSelfAlias.run(legacyKey);
                    }
                } else {
                    const existing = selectExistingAlias.get(legacyKey) as { event_key?: unknown } | undefined;
                    if (!existing) {
                        aliasesWritten += Number(alias(legacyKey, targetKey, effectiveSeq).changes ?? 0);
                        deleteEventIndexIfNeeded(legacyKey);
                    } else if (existing.event_key !== targetKey && matchedKeySet.has(String(existing.event_key))) {
                        aliasesWritten += Number(redirectAlias.run(targetKey, String(existing.event_key)).changes ?? 0);
                        deleteEventIndexIfNeeded(legacyKey);
                    }
                }
            }
            const removedSelfAlias = Number(deleteSelfAlias.run(targetKey).changes ?? 0) > 0;
            if (removedSelfAlias && !wroteTargetIndex) {
                const targetSeq = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions WHERE event_key=?').get(targetKey)?.n ?? 0);
                upsertEventIndexIfNeeded({ ...targetEvent, event_key: targetKey }, targetSeq);
            }
        };
        db.exec('BEGIN IMMEDIATE');
        try {
            for (const rawEvent of eventList) {
                let event: LedgerEvent = { ...rawEvent };
                let existingCanonical = selectCanonicalByAlias.get(event.event_key!, event.event_key!) as { event_key: string; payload: string; observed_at: number } | undefined;
                let bindIncomingKeyToCanonical = false;
                // P0-01 reverse arrival: an observation missing `execution` arrives after the same
                // (source_id, generation_index) slot was already committed with an explicit `execution`.
                // Only merge when there is a single unambiguous compatible canonical event (never across reused slots).
                if (
                    !existingCanonical &&
                    !event.execution &&
                    event.source_id &&
                    typeof event.generation_index === 'number' &&
                    Number.isSafeInteger(event.generation_index) &&
                    !previous.get(event.event_key!)
                ) {
                    const slotRows = bySourceGen.all(event.source_id, event.generation_index, event.event_key!) as Array<{
                        event_key: string;
                        payload: string;
                        observed_at: number;
                    }>;
                    const compatibleExecRows: Array<{ event_key: string; payload: string; observed_at: number }> = [];
                    for (const row of slotRows) {
                        if (selectExistingAlias.get(row.event_key)) continue;
                        try {
                            const parsedRow = JSON.parse(String(row.payload)) as LedgerEvent;
                            if (isCompatibleExecutionBackfillMatch(parsedRow, event)) {
                                compatibleExecRows.push(row);
                            }
                        } catch {}
                    }
                    if (compatibleExecRows.length === 1) {
                        existingCanonical = compatibleExecRows[0]!;
                        bindIncomingKeyToCanonical = true;
                    }
                }
                if (existingCanonical) {
                    try {
                        const canonicalParsed = JSON.parse(String(existingCanonical.payload)) as LedgerEvent;
                        const compatibleCanonical = bindIncomingKeyToCanonical
                            ? isCompatibleExecutionBackfillMatch(canonicalParsed, event)
                            : isCompatibleLegacyEventMatch(event, canonicalParsed);
                        if (!compatibleCanonical) {
                            // D01: Existing alias points to an incompatible canonical event — unbind and keep incoming independent
                            if (!bindIncomingKeyToCanonical) deleteSelfAlias.run(event.event_key!);
                        } else if (canonicalParsed.source_id || !event.source_id) {
                            copiedLocks += Number(copyLock.run(existingCanonical.event_key, event.event_key!).changes ?? 0);
                            const canonicalObservedAt = Number(existingCanonical.observed_at ?? 0);
                            const incomingObservedAt = event.source_observed_at ?? 0;
                            const incomingIsNewer = incomingObservedAt > canonicalObservedAt;
                            const mergedCanonical: LedgerEvent = incomingIsNewer && !bindIncomingKeyToCanonical
                                ? { ...event, event_key: existingCanonical.event_key, execution: canonicalParsed.execution ?? event.execution }
                                : { ...canonicalParsed };
                            if (incomingIsNewer && !bindIncomingKeyToCanonical) {
                                mergeLegacyMetadataIntoEvent(mergedCanonical, canonicalParsed, { preserveTargetEnvironment: true });
                            } else {
                                mergeLegacyMetadataIntoEvent(mergedCanonical, event, { preserveTargetEnvironment: true });
                            }
                            const nextObserved = Math.max(canonicalObservedAt, incomingObservedAt);
                            if (nextObserved > (mergedCanonical.source_observed_at ?? 0)) {
                                mergedCanonical.source_observed_at = nextObserved;
                            }
                            const nextTs = mergedCanonical.timestamp_seconds || canonicalParsed.timestamp_seconds || 0;
                            mergedCanonical.timestamp_seconds = nextTs;
                            const nextCanonicalPayload = JSON.stringify(mergedCanonical);
                            let canonicalRevSeq: number | null = null;
                            if (nextCanonicalPayload !== String(existingCanonical.payload) || nextObserved > canonicalObservedAt) {
                                if (upsert.run(existingCanonical.event_key, nextTs, mergedCanonical.account_id ?? null, mergedCanonical.model, nextCanonicalPayload, nextObserved).changes) {
                                    const revInfo = revision.run(existingCanonical.event_key, nextTs, nextCanonicalPayload);
                                    canonicalRevSeq = Number(revInfo.lastInsertRowid ?? 0);
                                    upsertEventIndexIfNeeded({ ...mergedCanonical, event_key: existingCanonical.event_key }, canonicalRevSeq);
                                } else if (nextObserved > canonicalObservedAt) {
                                    updateObserved.run(nextObserved, existingCanonical.event_key);
                                }
                            }
                            if (bindIncomingKeyToCanonical && event.event_key && event.event_key !== existingCanonical.event_key) {
                                if (canonicalRevSeq === null) {
                                    const revInfo = revision.run(existingCanonical.event_key, nextTs, nextCanonicalPayload);
                                    canonicalRevSeq = Number(revInfo.lastInsertRowid ?? 0);
                                    upsertEventIndexIfNeeded({ ...mergedCanonical, event_key: existingCanonical.event_key }, canonicalRevSeq);
                                }
                                aliasesWritten += Number(alias(event.event_key, existingCanonical.event_key, canonicalRevSeq).changes ?? 0);
                            }
                            if (event.legacy_event_key && event.legacy_event_key !== existingCanonical.event_key) {
                                const { hasConflict: legacyConflictOnCanonical } = findMatchingLegacyRows(byLegacyKey, mergedCanonical, previous);
                                if (!legacyConflictOnCanonical) {
                                    const existingLegacy = selectExistingAlias.get(event.legacy_event_key) as { event_key?: unknown } | undefined;
                                    if (!existingLegacy) {
                                        if (canonicalRevSeq === null) {
                                            const revInfo = revision.run(existingCanonical.event_key, nextTs, nextCanonicalPayload);
                                            canonicalRevSeq = Number(revInfo.lastInsertRowid ?? 0);
                                            upsertEventIndexIfNeeded({ ...mergedCanonical, event_key: existingCanonical.event_key }, canonicalRevSeq);
                                        }
                                        aliasesWritten += Number(alias(event.legacy_event_key, existingCanonical.event_key, canonicalRevSeq).changes ?? 0);
                                    } else if (existingLegacy.event_key !== existingCanonical.event_key && String(existingLegacy.event_key) === event.event_key) {
                                        aliasesWritten += Number(redirectAlias.run(existingCanonical.event_key, String(existingLegacy.event_key)).changes ?? 0);
                                    }
                                    deleteEventIndexIfNeeded(event.legacy_event_key);
                                }
                            }
                            deleteEventIndexIfNeeded(event.event_key!);
                            deleteSelfAlias.run(existingCanonical.event_key);
                            applyRateLockForEvent(existingCanonical.event_key, mergedCanonical);
                            continue;
                        }
                    } catch {
                        // fall through to standard upsert
                    }
                }
                let sameKeyStored = previous.get(event.event_key!) as { payload: string; observed_at: number } | undefined;
                if (sameKeyStored) {
                    try {
                        const existingSameKey = JSON.parse(String(sameKeyStored.payload)) as LedgerEvent;
                        const isCrossEnvCollision = Boolean(
                            existingSameKey.environment_id &&
                            event.environment_id &&
                            existingSameKey.environment_id !== event.environment_id
                        );
                        const hasRemoteExecKeyCollision = Boolean(existingSameKey.execution || event.execution);
                        const existingObservedAt = Math.max(
                            typeof existingSameKey.source_observed_at === 'number' ? existingSameKey.source_observed_at : 0,
                            Number(sameKeyStored.observed_at ?? 0)
                        );
                        const incomingObservedAt = typeof event.source_observed_at === 'number' ? event.source_observed_at : 0;
                        const isStaleSameSourceReplay = Boolean(
                            existingSameKey.source_id &&
                            event.source_id &&
                            existingSameKey.source_id === event.source_id &&
                            incomingObservedAt > 0 &&
                            existingObservedAt > 0 &&
                            incomingObservedAt < existingObservedAt
                        );
                        if (
                            !areSameKeyEventsCompatible(existingSameKey, event) &&
                            isCrossEnvCollision &&
                            (hasRemoteExecKeyCollision || !isStaleSameSourceReplay)
                        ) {
                            const baseKey = event.event_key!;
                            const conflictCandidates: Array<{
                                event_key: string;
                                event: LedgerEvent;
                                observed_at: number;
                                row: { payload: string; observed_at: number };
                            }> = [];
                            const seenCandKeys = new Set<string>([baseKey]);
                            const pushCand = (candKey: string, row: { payload: string; observed_at: number } | undefined) => {
                                if (!candKey || seenCandKeys.has(candKey) || !row?.payload) return;
                                if (selectExistingAlias.get(candKey)) return;
                                seenCandKeys.add(candKey);
                                try {
                                    const parsedCand = JSON.parse(String(row.payload)) as LedgerEvent;
                                    conflictCandidates.push({
                                        event_key: candKey,
                                        event: parsedCand,
                                        observed_at: Number(row.observed_at ?? 0),
                                        row,
                                    });
                                } catch {}
                            };
                            if (
                                event.source_id &&
                                typeof event.generation_index === 'number' &&
                                Number.isSafeInteger(event.generation_index)
                            ) {
                                const slotRows = bySourceGen.all(event.source_id, event.generation_index, baseKey) as Array<{
                                    event_key: string;
                                    payload: string;
                                    observed_at: number;
                                }>;
                                for (const slotRow of slotRows) {
                                    pushCand(slotRow.event_key, { payload: slotRow.payload, observed_at: slotRow.observed_at });
                                }
                            }
                            const stableScopedKey = resolveConflictScopedEventKey(baseKey, event);
                            pushCand(stableScopedKey, previous.get(stableScopedKey) as { payload: string; observed_at: number } | undefined);
                            if (event.environment_id) {
                                const legacyEnvScopedKey = buildConflictScopedEventKey(baseKey, event.environment_id);
                                pushCand(legacyEnvScopedKey, previous.get(legacyEnvScopedKey) as { payload: string; observed_at: number } | undefined);
                            }
                            const matchedConflict = selectCompatibleConflictCandidate(baseKey, event, conflictCandidates);
                            if (event.legacy_event_key === baseKey) {
                                delete event.legacy_event_key;
                            }
                            if (matchedConflict) {
                                event.event_key = matchedConflict.event_key;
                                sameKeyStored = matchedConflict.row;
                            } else {
                                event.event_key = stableScopedKey;
                                sameKeyStored = previous.get(stableScopedKey) as { payload: string; observed_at: number } | undefined;
                            }
                        }
                    } catch {}
                }
                const legacyLookup = event.legacy_event_key
                    ? findMatchingLegacyRows(byLegacyKey, event, previous)
                    : { matched: [], hasConflict: false };
                const legacyMatches = legacyLookup.matched;
                const hasLegacyConflict = legacyLookup.hasConflict;
                // P0-01 forward arrival: executionId appeared later for an existing empty-execution record
                // at the same (source_id, generation_index). Merge it via the existing alias + rate-lock pipeline.
                if (
                    event.execution &&
                    event.source_id &&
                    typeof event.generation_index === 'number' &&
                    Number.isSafeInteger(event.generation_index)
                ) {
                    const emptyExecKeys = computeEmptyExecutionCandidateKeys(
                        event.source_id,
                        event.generation_index,
                        event.environment_id
                    );
                    for (const emptyExecKey of emptyExecKeys) {
                        if (
                            emptyExecKey === event.event_key ||
                            legacyMatches.some(m => m.event_key === emptyExecKey)
                        ) {
                            continue;
                        }
                        const existingEmptyAlias = selectExistingAlias.get(emptyExecKey) as { event_key?: unknown } | undefined;
                        if (!existingEmptyAlias || String(existingEmptyAlias.event_key) === event.event_key) {
                            const emptyRow = previous.get(emptyExecKey) as { payload?: string; observed_at?: number } | undefined;
                            if (emptyRow?.payload) {
                                try {
                                    const parsedEmpty = JSON.parse(String(emptyRow.payload)) as LedgerEvent;
                                    if (isCompatibleExecutionBackfillMatch(event, parsedEmpty)) {
                                        legacyMatches.push({
                                            event_key: emptyExecKey,
                                            payload: String(emptyRow.payload),
                                            observed_at: Number(emptyRow.observed_at ?? 0),
                                            parsed: parsedEmpty,
                                        });
                                        legacyMatches.sort((a, b) => a.observed_at - b.observed_at);
                                    }
                                } catch {}
                            }
                        }
                    }
                }
                if (sameKeyStored) {
                    const old = JSON.parse(String(sameKeyStored.payload)) as LedgerEvent;
                    const storedObservedAt = Number(sameKeyStored.observed_at ?? 0);
                    const incomingObservedAt = event.source_observed_at ?? 0;
                    const isOlderObservation = storedObservedAt > incomingObservedAt;
                    const enrichesOlderObservation = isOlderObservation && olderObservationEnrichesNewer(old, event);
                    if (isOlderObservation && legacyMatches.length === 0 && !enrichesOlderObservation) {
                        try {
                            applyRateLockForEvent(event.event_key!, old);
                        } catch {}
                        continue;
                    }
                    const maxObserved = Math.max(
                        incomingObservedAt,
                        storedObservedAt,
                        ...legacyMatches.map(m => m.observed_at)
                    );
                    if (isOlderObservation) {
                        if (!enrichesOlderObservation) {
                            // 当前事件观测更旧且无补全增量时，不覆写新观测的 payload，仅完成孤立旧别名归并
                            const preserved: LedgerEvent = { ...old };
                            for (const legacyMatch of legacyMatches) {
                                mergeLegacyMetadataIntoEvent(preserved, legacyMatch.parsed, { preserveTargetEnvironment: true });
                            }
                            bindAliases(event.event_key!, preserved, event.legacy_event_key, legacyMatches, null, hasLegacyConflict);
                            applyRateLockForEvent(event.event_key!, preserved);
                            continue;
                        }
                        // P0-03: Never let a stale observation become the base record or overwrite newer tokens/account/env/model.
                        const enriched: LedgerEvent = { ...old };
                        mergeLegacyMetadataIntoEvent(enriched, event, { preserveTargetEnvironment: true });
                        for (const legacyMatch of legacyMatches) {
                            mergeLegacyMetadataIntoEvent(enriched, legacyMatch.parsed, { preserveTargetEnvironment: true });
                        }
                        enriched.source_observed_at = maxObserved;
                        event = enriched;
                    } else {
                        for (const legacyMatch of legacyMatches) {
                            mergeLegacyMetadataIntoEvent(event, legacyMatch.parsed);
                        }
                        mergeLegacyMetadataIntoEvent(event, old);
                        const comparable = { ...event, source_observed_at: old.source_observed_at };
                        if (JSON.stringify(comparable) === String(sameKeyStored.payload)) {
                            if (maxObserved > storedObservedAt) {
                                updateObserved.run(maxObserved, event.event_key!);
                            }
                            bindAliases(event.event_key!, old, event.legacy_event_key, legacyMatches, null, hasLegacyConflict);
                            applyRateLockForEvent(event.event_key!, old);
                            continue;
                        }
                        if (maxObserved > (event.source_observed_at ?? 0)) {
                            event.source_observed_at = maxObserved;
                        }
                    }
                } else if (legacyMatches.length > 0) {
                    // 换机、备份恢复或空执行键补齐导致主键变化时，归并全部兼容旧版本；若旧行观测更新，保留较新观测的业务字段
                    const incomingObservedAt = event.source_observed_at ?? 0;
                    const newestMatch = legacyMatches[legacyMatches.length - 1]!;
                    let maxObserved = Math.max(incomingObservedAt, ...legacyMatches.map(m => m.observed_at));
                    if (newestMatch.observed_at > incomingObservedAt) {
                        const base: LedgerEvent = {
                            ...newestMatch.parsed,
                            event_key: event.event_key,
                            ...(event.execution ? { execution: event.execution } : {}),
                            ...(event.legacy_event_key ? { legacy_event_key: event.legacy_event_key } : {}),
                        };
                        mergeLegacyMetadataIntoEvent(base, event, { preserveTargetEnvironment: true });
                        for (const legacyMatch of legacyMatches) {
                            if (legacyMatch.event_key !== newestMatch.event_key) {
                                mergeLegacyMetadataIntoEvent(base, legacyMatch.parsed, { preserveTargetEnvironment: true });
                            }
                        }
                        base.source_observed_at = maxObserved;
                        event = base;
                    } else {
                        for (const legacyMatch of legacyMatches) {
                            mergeLegacyMetadataIntoEvent(event, legacyMatch.parsed);
                        }
                        if (maxObserved > incomingObservedAt) {
                            event.source_observed_at = maxObserved;
                        }
                    }
                }
                const payload = JSON.stringify(event);
                let insertedSeq: number | null = null;
                if (upsert.run(event.event_key!, event.timestamp_seconds, event.account_id ?? null, event.model, payload, event.source_observed_at ?? 0).changes) {
                    const revInfo = revision.run(event.event_key!, event.timestamp_seconds, payload);
                    insertedSeq = Number(revInfo.lastInsertRowid ?? 0);
                    upsertEventIndexIfNeeded(event, insertedSeq);
                }
                bindAliases(event.event_key!, event, event.legacy_event_key, legacyMatches, insertedSeq, hasLegacyConflict);
                applyRateLockForEvent(event.event_key!, event);
            }
            if (Number.isFinite(changedRateMinSeq)) {
                db.prepare('INSERT INTO rate_changes VALUES((SELECT COALESCE(MAX(version),0)+1 FROM rate_changes),?)').run(changedRateMinSeq);
            } else if (locksWritten > 0) {
                db.prepare('INSERT INTO rate_changes VALUES((SELECT COALESCE(MAX(version),0)+1 FROM rate_changes),?)').run(0);
            }
            for (const rec of receiptList) {
                const unresolvedTsOffset =
                    typeof rec.unresolved_ts_offset === 'number' && Number.isSafeInteger(rec.unresolved_ts_offset) && rec.unresolved_ts_offset >= 0
                        ? rec.unresolved_ts_offset
                        : -1;
                upsertReceipt.run(
                    rec.source_id,
                    rec.environment_id,
                    rec.cursor_offset,
                    rec.step_offset,
                    rec.last_modified_sec,
                    rec.step_count,
                    rec.committed_at,
                    rec.incomplete ? 1 : 0,
                    unresolvedTsOffset
                );
                upsertEnvReceipt.run(
                    rec.environment_id,
                    rec.source_id,
                    rec.cursor_offset,
                    rec.step_offset,
                    rec.last_modified_sec,
                    rec.step_count,
                    rec.committed_at,
                    rec.incomplete ? 1 : 0,
                    unresolvedTsOffset
                );
                receiptsWritten++;
            }
            for (const lrec of localSourceReceiptList) {
                upsertLocalSourceReceipt.run(
                    lrec.source_id,
                    lrec.mtime_ms,
                    lrec.size,
                    lrec.wal_mtime_ms,
                    lrec.wal_size,
                    lrec.projection_version,
                    lrec.committed_at
                );
                localSourceReceiptsWritten++;
            }
            if (indexWasCurrentBeforeSave) {
                const revAfterSave = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
                markEventIndexSynced(db, revAfterSave, { skipCounts: true });
            }
            db.exec('COMMIT');
        }
        catch (error) {
            safeRollback(db);
            throw error;
        }
        if (process.platform !== 'win32') chmodSync(path, 0o600);
        if (locksWritten > 0 || copiedLocks > 0 || aliasesWritten > 0) {
            invalidateAggregateIndexCache(getDbIdentity(path));
        }
        if (locksWritten > 0 || (copiedLocks > 0 && existsSync(ratesPath))) {
            syncRateLocksJsonMirrorIfBounded(db, path, ratesPath);
        }
        const postSaveInstanceId = ((db.prepare("SELECT value FROM ledger_meta WHERE key='ledger_instance_id'").get() as { value?: unknown } | undefined)?.value as string | undefined) ?? null;
        const postSaveMaxSeq = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM event_revisions').get()?.n ?? 0);
        const postSaveRateRev = Number(db.prepare('SELECT COALESCE(MAX(version),0) AS n FROM rate_changes').get()?.n ?? 0);
        const postSaveEventsCount = Number(db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n ?? 0);
        return {
            saved: eventList.length,
            locksWritten,
            receiptsWritten,
            localSourceReceiptsWritten,
            ...(locksWritten > 0 && !writtenLocksTruncated && copiedLocks === 0 ? { writtenLocks } : {}),
            ledgerState: {
                instanceId: postSaveInstanceId,
                maxSeq: postSaveMaxSeq,
                rateRevision: postSaveRateRev,
                eventsCount: postSaveEventsCount,
            },
        };
    }
    catch (err) {
        failedDuringOp = true;
        throw err;
    }
    finally {
        if (canPoolReadOnly && !failedDuringOp && pooledIdentity) {
            pooledReadConn = { path, identity: pooledIdentity, db, timer: null };
            schedulePooledReadClose();
        } else {
            if (reusedPooledRead) {
                closePooledReadConn();
            } else {
                try {
                    db.close();
                } catch {
                    // ignore close errors
                }
            }
        }
    }
}
if (workerData && typeof workerData === 'object' && typeof workerData.operation === 'string') {
    try {
        parentPort?.postMessage({ ok: true, value: runRequest(workerData) });
    }
    catch (error) {
        parentPort?.postMessage({ ok: false, error: (error as Error).message });
    }
}
else {
    parentPort?.on('message', (req: UsageLedgerWorkerMessage) => {
        const id = req?.id;
        try {
            parentPort?.postMessage({ id, ok: true, value: runRequest(req) });
        }
        catch (error) {
            parentPort?.postMessage({ id, ok: false, error: (error as Error).message });
        }
    });
}
