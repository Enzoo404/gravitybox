import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { LedgerEvent } from './usage-ledger.js';
import type {
    UsageLedgerWorkerMessage,
    UsageLedgerWorkerRequestPayload,
} from './usage-ledger-protocol.js';
import { ledgerConversationsPage, ledgerEventPage } from './usage-aggregate.js';
import { clearLedgerConversationsCacheForDb } from './usage/aggregate-conversations-page.js';
import { clearDistinctModelEffortCacheForDb } from './usage/aggregate-events-helpers.js';
import { InsightsAccumulator, type InsightsQueryOptions } from './usage-insights.js';
import { AnnualReportAccumulator, type AnnualReportQueryOptions } from './annual-report.js';
import { bt, setActiveLocale } from './i18n.js';
import {
    acquirePooledReadConn,
    closePooledReadConn,
    ensureLedgerSchemaInitialized,
    isUninitializedOrPartialDb,
    parkPooledReadConn,
    regular,
    syncWorkerObservedIdeModels,
    syncWorkerRemoteMetadata,
    validLedgerEvent,
    validLocalSourceReceipt,
    validSyncReceipt,
} from './usage/worker-validation.js';
import { readValidatedLegacyEvents } from './usage/worker-legacy-migration.js';
import {
    handleLoadQuotaSnapshotsOp,
    handleQueryAnnualReportOp,
    handleQueryInsightsOp,
} from './usage/worker-insights-query.js';
import {
    handleAggregateOp,
    handleBackfillIndexStepOp,
    handleCountOp,
    handleLedgerStateOp,
    handleLoadOp,
    handleLocalSourceReceiptsOp,
    handleLocksOp,
    handleReceiptsOp,
    handleRenewOp,
    handleReviewOp,
    handleVersionOp,
    runPruneMaintenance,
} from './usage/worker-ops-read.js';
import {
    handleImportLegacyBaselineOp,
    handlePurgeForkedClonesOp,
    handleRecordQuotaSnapshotsOp,
    handleSaveLocksOp,
} from './usage/worker-ops-write.js';
import { handleSaveOp } from './usage/worker-ops-save.js';
import {
    getActivePinBounds,
} from './usage/ledger-storage.js';
import {
    LedgerCompactionError,
    compactLedgerFileWithRollback,
    isLedgerStorageCompacted,
    verifyDatabaseIntegrity,
} from './usage/ledger-compact.js';
import { invalidateAggregateIndexCache } from './usage-aggregate.js';
import { getDbIdentity, initializedDbIdentities } from './usage/worker-validation.js';
import {
    hasPendingAppUpdateTransaction,
    migrateLedgerV2ToV3,
    recoverInterruptedV3MigrationIfNeeded,
} from './usage/ledger-migrate-v3.js';
import {
    LEDGER_SCHEMA_VERSION_V2,
    LEDGER_SCHEMA_VERSION_V3,
    hasV3EventsTable,
} from './usage/ledger-schema-v3.js';

export { validLedgerEvent, validSyncReceipt, validLocalSourceReceipt };

function clearDbCachesForTransition(path: string, prevDbId: string, nextDbId: string): void {
    const ids = new Set<string>();
    for (const candidate of [prevDbId, nextDbId, path]) {
        if (candidate) ids.add(candidate);
    }
    for (const id of ids) {
        invalidateAggregateIndexCache(id);
        clearLedgerConversationsCacheForDb(id);
        clearDistinctModelEffortCacheForDb(id);
    }
    if (prevDbId && prevDbId !== nextDbId) {
        for (const key of initializedDbIdentities) {
            if (key === prevDbId || key.startsWith(`${prevDbId}|`)) {
                initializedDbIdentities.delete(key);
            }
        }
    }
}

export function runLedgerWorkerRequestForTest(
    payload: UsageLedgerWorkerRequestPayload,
    outMeta?: { schemaVersion?: number },
): unknown {
    return runRequest(payload, outMeta);
}

function runRequest(payload: UsageLedgerWorkerRequestPayload, outMeta?: { schemaVersion?: number }): unknown {
    if (typeof payload.locale === 'string' && payload.locale) setActiveLocale(payload.locale);
    const { path, legacyPath, operation, events, options } = payload;
    syncWorkerRemoteMetadata(path);
    syncWorkerObservedIdeModels(path);
    let cachedLegacyEvents: LedgerEvent[] | null = null;
    const getLegacyEvents = (): LedgerEvent[] => {
        if (cachedLegacyEvents === null) cachedLegacyEvents = readValidatedLegacyEvents(legacyPath);
        return cachedLegacyEvents;
    };
    const isReadOnlyWithoutLegacy = [
        'locks', 'receipts', 'local-source-receipts', 'load-quota-snapshots',
        'query-insights', 'query-annual-report', 'ledger-state', 'version',
        'backfill-index-step', 'record-quota-snapshots', 'renew', 'events', 'conversations',
        'save-locks', 'purge-forked-clones', 'prune', 'compact',
    ].includes(operation);
    if (!isReadOnlyWithoutLegacy && operation !== 'load' && operation !== 'review' && !existsSync(path)) {
        if (operation === 'import-legacy-baseline') {
            if (getLegacyEvents().length === 0 && !existsSync(join(dirname(path), 'usage-rate-locks.json'))) {
                return { imported: false, ledgerState: null };
            }
        } else {
            getLegacyEvents();
        }
    }
    if (operation === 'review') return handleReviewOp(legacyPath, getLegacyEvents);
    // Only recover/clean up migration artifacts when the caller holds the cross-process ledger lease.
    // Leaseless reads must never mutate the state directory or delete another process's active `.v3-stage.tmp`.
    if (payload.hasProcessLease === true) {
        recoverInterruptedV3MigrationIfNeeded(path);
    }
    if (!existsSync(path)) {
        if (operation === 'count') return getLegacyEvents().length;
        if (operation === 'locks' || operation === 'receipts' || operation === 'local-source-receipts') return {};
        if (operation === 'load-quota-snapshots') return [];
        if (operation === 'query-insights') return new InsightsAccumulator((options ?? {}) as InsightsQueryOptions, []).finalize();
        if (operation === 'query-annual-report') return new AnnualReportAccumulator((options ?? {}) as AnnualReportQueryOptions).finalize();
        if (operation === 'ledger-state') return { exists: false, instanceId: null, maxSeq: 0, rateRevision: 0, eventsCount: 0, localSourceReceipts: {} };
        if (operation === 'version') return JSON.stringify([0, 0]);
        if (operation === 'events' || operation === 'conversations') throw Error(bt('ledger.err.snapshot_unavailable'));
        if (operation === 'load') {
            const out = new Map<string, LedgerEvent>();
            for (const event of getLegacyEvents()) {
                out.set(event.event_key!, { ...event, account_id: undefined, account_email: undefined, account_confidence: 'legacy' });
            }
            return [...out.values()];
        }
        if (operation === 'purge-forked-clones') return { deleted: 0 };
        if (operation === 'compact') {
            return {
                compacted: false,
                alreadyCompacted: true,
                backupPath: null,
                keptBackup: false,
            };
        }
        if (operation === 'backfill-index-step') return { done: true, processed: 0, ready: false };
    }
    const backfillOnly = operation === 'backfill-index-step';
    const isReadOnlyOp = ['load', 'count', 'locks', 'receipts', 'local-source-receipts', 'load-quota-snapshots', 'query-insights', 'query-annual-report', 'ledger-state', 'version'].includes(operation);
    const canPoolReadOnly = isReadOnlyOp && process.platform !== 'win32' && !workerData;
    let db: DatabaseSync;
    let reusedPooledRead = false;
    let pooledIdentity: string | null = null;
    if (!isReadOnlyOp) closePooledReadConn();
    try {
        if (existsSync(path)) regular(path);
        if (!isReadOnlyOp && !backfillOnly) {
            mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
            if (!existsSync(path)) writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
        }
        if (canPoolReadOnly) {
            const acquired = acquirePooledReadConn(path);
            db = acquired.db;
            reusedPooledRead = acquired.reused;
            pooledIdentity = acquired.identity;
        } else {
            const openPath = backfillOnly ? `${pathToFileURL(path).href}?mode=rw` : path;
            db = new DatabaseSync(openPath, { readOnly: isReadOnlyOp });
        }
    } catch (error) {
        if (backfillOnly && ((error as NodeJS.ErrnoException).code === 'ENOENT' || ((error as { errcode?: number }).errcode ?? 0) % 256 === 14)) {
            return { done: true, processed: 0, ready: false };
        }
        throw error;
    }
    let failedDuringOp = false;
    try {
        if (!reusedPooledRead) {
            // 8 MB 页缓存 + 32 MB 只读 mmap 上限（此前 256 MB 会将整份大账本映射到进程地址空间，拉高冷启动峰值至 300+ MB）。
            db.exec('PRAGMA busy_timeout=3000; PRAGMA cache_size=-8192; PRAGMA temp_store=MEMORY;');
            if (isReadOnlyOp && process.platform !== 'win32') {
                try { db.exec('PRAGMA mmap_size=33554432;'); } catch {}
            }
        } else if (isReadOnlyOp && process.platform !== 'win32') {
            try { db.exec('PRAGMA mmap_size=33554432;'); } catch {}
        }
        if (operation === 'load') return handleLoadOp(db, getLegacyEvents);
        let version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
        if (outMeta && (version === LEDGER_SCHEMA_VERSION_V2 || version === LEDGER_SCHEMA_VERSION_V3)) {
            outMeta.schemaVersion = version;
        }
        if (operation === 'receipts') return handleReceiptsOp(db, version, options);
        if (operation === 'local-source-receipts') return handleLocalSourceReceiptsOp(db, version);
        if (operation === 'load-quota-snapshots') return handleLoadQuotaSnapshotsOp(db, version, options);
        if (operation === 'query-insights') return handleQueryInsightsOp(db, options);
        if (operation === 'query-annual-report') return handleQueryAnnualReportOp(db, options);
        if (operation === 'ledger-state') return handleLedgerStateOp(db, options as Parameters<typeof handleLedgerStateOp>[1]);
        if (
            (version !== 0 && version !== LEDGER_SCHEMA_VERSION_V2 && version !== LEDGER_SCHEMA_VERSION_V3) ||
            (version === 0 && !isUninitializedOrPartialDb(db, version))
        ) {
            throw Error(bt('ledger.err.unsupported_structure'));
        }
        if (operation === 'version') return handleVersionOp(db);
        if (operation === 'locks') return handleLocksOp(db, version);
        if (operation === 'count') return handleCountOp(db, version, getLegacyEvents);
        // V2-compatible query/pin operations stay on v2 without triggering irreversible v2 -> v3 migration,
        // keeping rollback to v1.4.2 safe when the user only inspects summaries/events or updates are pending.
        const v2CompatibleNonMigratingOps = new Set(['aggregate', 'events', 'conversations', 'renew', 'backfill-index-step']);
        if (version === LEDGER_SCHEMA_VERSION_V2 && v2CompatibleNonMigratingOps.has(operation)) {
            db.exec('PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL;');
            if (operation === 'events') {
                return ledgerEventPage(db, {
                    ...(options as Parameters<typeof ledgerEventPage>[1]),
                    dbCacheKey: getDbIdentity(path) || path,
                });
            }
            if (operation === 'conversations') {
                return ledgerConversationsPage(db, {
                    ...(options as Parameters<typeof ledgerConversationsPage>[1]),
                    dbCacheKey: getDbIdentity(path) || path,
                });
            }
            if (operation === 'backfill-index-step') return handleBackfillIndexStepOp(db, options as Parameters<typeof handleBackfillIndexStepOp>[1]);
            if (operation === 'renew') return handleRenewOp(db, options as Parameters<typeof handleRenewOp>[1]);
            return handleAggregateOp(db, path, legacyPath, options as Parameters<typeof handleAggregateOp>[3], getLegacyEvents);
        }
        // Seamless v2 -> v3 out-of-place atomic migration on first real write access (deferred while an update tx is unconfirmed)
        if (version === LEDGER_SCHEMA_VERSION_V2) {
            if (hasPendingAppUpdateTransaction(dirname(path))) {
                throw new Error('LEDGER_V3_MIGRATION_DEFERRED_UPDATE_PENDING');
            }
            const prevDbId = getDbIdentity(path);
            db.close();
            closePooledReadConn();
            migrateLedgerV2ToV3(path);
            clearDbCachesForTransition(path, prevDbId, getDbIdentity(path));
            initializedDbIdentities.clear();
            db = new DatabaseSync(path);
            db.exec('PRAGMA busy_timeout=3000; PRAGMA cache_size=-8192; PRAGMA temp_store=MEMORY;');
            version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
        }
        ensureLedgerSchemaInitialized(db, path, version);
        if (outMeta) {
            outMeta.schemaVersion = hasV3EventsTable(db)
                ? LEDGER_SCHEMA_VERSION_V3
                : LEDGER_SCHEMA_VERSION_V2;
        }
        if (operation === 'events') {
            return ledgerEventPage(db, {
                ...(options as Parameters<typeof ledgerEventPage>[1]),
                dbCacheKey: getDbIdentity(path) || path,
            });
        }
        if (operation === 'conversations') {
            return ledgerConversationsPage(db, {
                ...(options as Parameters<typeof ledgerConversationsPage>[1]),
                dbCacheKey: getDbIdentity(path) || path,
            });
        }
        if (operation === 'record-quota-snapshots') return handleRecordQuotaSnapshotsOp(db, path, options as Parameters<typeof handleRecordQuotaSnapshotsOp>[2]);
        if (operation === 'backfill-index-step') return handleBackfillIndexStepOp(db, options as Parameters<typeof handleBackfillIndexStepOp>[1]);
        if (operation === 'renew') return handleRenewOp(db, options as Parameters<typeof handleRenewOp>[1]);
        if (operation === 'compact') {
            const prevDbId = getDbIdentity(path);
            db.close();
            const compactOpts = (options && typeof options === 'object')
                ? (options as { force?: boolean; keepBackup?: boolean; backupPath?: string })
                : undefined;
            const res = compactLedgerFileWithRollback(path, p => new DatabaseSync(p), compactOpts);
            if (res.compacted) {
                clearDbCachesForTransition(path, prevDbId, getDbIdentity(path));
            }
            return res;
        }
        const lastPrune = Number(db.prepare("SELECT last_run FROM ledger_maintenance WHERE key='revisions'").get()?.last_run ?? 0);
        if (operation === 'prune' || (operation === 'save' && Date.now() - lastPrune > 60000)) {
            const needsOneTimeCompact = !isLedgerStorageCompacted(db) && (
                operation === 'prune' ||
                (!getActivePinBounds(db).hasActivePins &&
                    Date.now() - Number(db.prepare("SELECT last_run FROM ledger_maintenance WHERE key='alias_dead_rows'").get()?.last_run ?? 0) > 3600 * 1000)
            );
            if (needsOneTimeCompact) {
                const prevDbId = getDbIdentity(path);
                db.close();
                let compactedOk = false;
                try {
                    const compactRes = compactLedgerFileWithRollback(path, p => new DatabaseSync(p));
                    compactedOk = true;
                    if (compactRes.compacted) {
                        clearDbCachesForTransition(path, prevDbId, getDbIdentity(path));
                    }
                } catch (compactErr) {
                    const canSafelyContinue =
                        compactErr instanceof LedgerCompactionError &&
                        compactErr.safeToContinueWrites &&
                        (compactErr.recoveryStatus === 'not_needed' ||
                            compactErr.recoveryStatus === 'restored' ||
                            compactErr.recoveryStatus === 'preserved_live' ||
                            compactErr.recoveryStatus === 'preserved_live_newer_data');
                    if (!canSafelyContinue) {
                        throw compactErr;
                    }
                }
                db = new DatabaseSync(path);
                db.exec('PRAGMA busy_timeout=3000; PRAGMA cache_size=-8192; PRAGMA temp_store=MEMORY; PRAGMA synchronous=FULL;');
                if (!compactedOk) {
                    const integrity = verifyDatabaseIntegrity(db);
                    if (!integrity.ok) {
                        throw new LedgerCompactionError({
                            code: 'LEDGER_COMPACT_POST_RECOVERY_UNHEALTHY',
                            message: `Refusing to continue ledger write after compaction failure: ${integrity.detail}`,
                            phase: 'recovery',
                            recoveryStatus: 'failed',
                            safeToContinueWrites: false,
                            backupPath: null,
                        });
                    }
                }
                if (operation === 'prune') {
                    if (!compactedOk) runPruneMaintenance(db, operation);
                    return { pruned: true };
                }
            }
            if (!needsOneTimeCompact) {
                runPruneMaintenance(db, operation);
                if (operation === 'prune') return { pruned: true };
            }
        }
        if (operation === 'purge-forked-clones') return handlePurgeForkedClonesOp(db, path, options as Parameters<typeof handlePurgeForkedClonesOp>[2]);
        if (operation === 'save-locks') return handleSaveLocksOp(db, path, options as Parameters<typeof handleSaveLocksOp>[2]);
        if (operation === 'import-legacy-baseline') return handleImportLegacyBaselineOp(db, path, legacyPath, getLegacyEvents);
        if (operation === 'aggregate') return handleAggregateOp(db, path, legacyPath, options as Parameters<typeof handleAggregateOp>[3], getLegacyEvents);
        return handleSaveOp(db, path, events, options as Parameters<typeof handleSaveOp>[3], getLegacyEvents);
    } catch (err) {
        failedDuringOp = true;
        throw err;
    } finally {
        if (canPoolReadOnly && !failedDuringOp && pooledIdentity) {
            parkPooledReadConn(path, pooledIdentity, db);
        } else if (reusedPooledRead) {
            closePooledReadConn();
        } else {
            try { db.close(); } catch {}
        }
    }
}

if (workerData && typeof workerData === 'object' && typeof workerData.operation === 'string') {
    const meta: { schemaVersion?: number } = {};
    try {
        const value = runRequest(workerData, meta);
        parentPort?.postMessage({ ok: true, value, ...(meta.schemaVersion ? { schemaVersion: meta.schemaVersion } : {}) });
    } catch (error) {
        parentPort?.postMessage({ ok: false, error: (error as Error).message });
    }
} else {
    parentPort?.on('message', (req: UsageLedgerWorkerMessage) => {
        const id = req?.id;
        const meta: { schemaVersion?: number } = {};
        try {
            const value = runRequest(req, meta);
            parentPort?.postMessage({ id, ok: true, value, ...(meta.schemaVersion ? { schemaVersion: meta.schemaVersion } : {}) });
        } catch (error) {
            parentPort?.postMessage({ id, ok: false, error: (error as Error).message });
        }
    });
}
