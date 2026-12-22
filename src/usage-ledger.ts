import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { withProcessLease } from './process-lock.js';
import type { CustomDateRange, LedgerEvent, LocalSourceReceipt, SyncReceipt, TokenUsageSummary } from './usage-types.js';
import type { ApiPricing, ApiPricingEntry } from './pricing.js';
import type {
    QuotaCycleSnapshotInput,
    QuotaCycleSnapshotQueryOptions,
    QuotaCycleSnapshotRow,
} from './quota-cycle-snapshots.js';
import type { InsightsQueryOptions, InsightsReport } from './usage-insights.js';
import type { AnnualReport, AnnualReportQueryOptions } from './annual-report.js';
import type {
    AggregateOptions,
    LedgerSnapshot,
    UsageConversationSortBy,
    ledgerConversationsPage,
    ledgerEventPage,
} from './usage-aggregate.js';
import type { CompactLedgerResult } from './usage/ledger-compact.js';
import { bt, getActiveLocale } from './i18n.js';
import {
    USAGE_LEDGER_CANCELLABLE_READ_OPERATIONS,
    USAGE_LEDGER_LEASELESS_READ_OPERATIONS,
    USAGE_LEDGER_LONG_TIMEOUT_OPERATIONS,
    type UsageLedgerOperation,
    type UsageLedgerWorkerMessage,
    type UsageLedgerWorkerResponse,
} from './usage-ledger-protocol.js';
export type { LedgerEvent };
/** The legacy JSON is a read-only recovery baseline; only changed rows enter the indexed store. */
export const DEFAULT_LEDGER_IDLE_TTL_MS = 90_000;
let ledgerIdleTtlMs = DEFAULT_LEDGER_IDLE_TTL_MS;

/** Test-only hook to override UsageLedger worker idle TTL for deterministic regression tests. */
export function setLedgerWorkerIdleTtlForTest(ms?: number): void {
    ledgerIdleTtlMs = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_LEDGER_IDLE_TTL_MS;
}

export interface LedgerRequestControl {
    signal?: AbortSignal;
    deadlineMs?: number;
}

function createAbortError(): Error {
    const err = new Error('Operation cancelled');
    err.name = 'AbortError';
    return err;
}

function hasPendingV3MigrationArtifacts(dbPath: string): boolean {
    if (existsSync(`${dbPath}.v3-swap.journal`)) return true;
    if (!existsSync(dbPath) && existsSync(`${dbPath}.v2-pre-v3.bak`)) return true;
    return false;
}

export class UsageLedger {
    readonly path: string;
    private worker: Worker | null = null;
    private idleTimer: NodeJS.Timeout | null = null;
    private backfillTimer: NodeJS.Timeout | null = null;
    private backfillPending = false;
    private backfillQueued = false;
    private backfillDeferredSinceMs: number | null = null;
    private backfillRetryDelayMs = 120;
    private backfillFailureCount = 0;
    private knownV3 = false;
    private activeRequestCount = 0;
    private closed = false;
    private closedAndDrained = false;
    private pendingTerminate: Promise<void> | null = null;
    private workerQueue: Promise<unknown> = Promise.resolve();
    private inflight: {
        id: string;
        resolve: (value: unknown) => void;
        reject: (reason: Error) => void;
        timer: NodeJS.Timeout;
    } | null = null;

    constructor(readonly stateDir: string) { this.path = join(stateDir, 'usage-ledger-v2.sqlite'); }

    private hasPersistedLedgerStore(includeRateLocks = false): boolean {
        if (existsSync(this.path)) return true;
        if (hasPendingV3MigrationArtifacts(this.path)) return true;
        if (existsSync(join(this.stateDir, 'usage-ledger.json'))) return true;
        if (includeRateLocks && existsSync(join(this.stateDir, 'usage-rate-locks.json'))) return true;
        return false;
    }

    private canShortCircuitEmptyRead(control?: LedgerRequestControl, includeRateLocks = false): boolean {
        if (this.closedAndDrained || this.worker || this.inflight) return false;
        if (control?.signal?.aborted) return false;
        return !this.hasPersistedLedgerStore(includeRateLocks);
    }

    private destroyWorker(reason?: Error): void {
        if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = null;
        }
        const active = this.inflight;
        this.inflight = null;
        if (active) {
            clearTimeout(active.timer);
            active.reject(reason ?? new Error(bt('ledger.err.worker_exited')));
        }
        const w = this.worker;
        this.worker = null;
        if (w) {
            w.removeAllListeners();
            w.on('error', () => {});
            const term = w.terminate().then(() => undefined, () => undefined);
            this.pendingTerminate = term;
            term.finally(() => {
                if (this.pendingTerminate === term) this.pendingTerminate = null;
            });
        }
    }

    hasActiveWorkerForTest(): boolean {
        return Boolean(this.worker && this.worker.threadId >= 0);
    }

    private ensureWorker(): Worker {
        if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = null;
        }
        if (this.worker && this.worker.threadId >= 0) {
            this.worker.ref();
            return this.worker;
        }
        const worker = new Worker(new URL('./usage-ledger-worker.js', import.meta.url), {
            execArgv: ['--disable-warning=ExperimentalWarning'],
            resourceLimits: { maxOldGenerationSizeMb: 192 },
        });
        worker.on('message', (result: UsageLedgerWorkerResponse) => {
            const active = this.inflight;
            if (!active || result?.id !== active.id) return;
            this.inflight = null;
            clearTimeout(active.timer);
            if (result.ok) {
                if (result.schemaVersion === 3) {
                    this.knownV3 = true;
                    this.backfillPending = false;
                    this.backfillDeferredSinceMs = null;
                    this.cancelIdleBackfill();
                } else if (result.schemaVersion === 2) {
                    this.knownV3 = false;
                }
            }
            if (this.activeRequestCount === 0) {
                this.scheduleIdlePark();
            }
            if (result.ok) active.resolve(result.value);
            else active.reject(new Error(result.error));
        });
        worker.on('error', (error: Error) => {
            this.destroyWorker(error);
        });
        worker.on('exit', (code: number) => {
            if (this.worker === worker) this.worker = null;
            if (this.inflight) {
                this.destroyWorker(new Error(code !== 0 ? bt('ledger.err.worker_crashed') : bt('ledger.err.worker_exited')));
            }
        });
        this.worker = worker;
        return worker;
    }

    private scheduleIdlePark(): void {
        if (!this.worker || this.inflight || this.activeRequestCount > 0) return;
        this.worker.unref();
        if (this.idleTimer) clearTimeout(this.idleTimer);
        this.idleTimer = setTimeout(() => {
            if (!this.inflight && this.activeRequestCount === 0) this.destroyWorker();
        }, ledgerIdleTtlMs);
        this.idleTimer.unref();
    }

    private cancelIdleBackfill(): void {
        if (this.backfillTimer) {
            clearTimeout(this.backfillTimer);
            this.backfillTimer = null;
        }
    }

    private dispatchBackfillStep(): void {
        if (this.closed || this.backfillQueued || !this.backfillPending) return;
        if (!existsSync(this.stateDir) || !existsSync(this.path)) {
            this.backfillPending = false;
            this.backfillDeferredSinceMs = null;
            this.cancelIdleBackfill();
            return;
        }
        this.cancelIdleBackfill();
        this.backfillQueued = true;
        this.backfillDeferredSinceMs = null;
        void this.backfillEventIndexStep({ batchSize: 2000, timeBudgetMs: 25 })
            .then(step => {
                this.backfillQueued = false;
                if (this.closed) return;
                if (!existsSync(this.stateDir) || !existsSync(this.path)) {
                    this.backfillPending = false;
                    this.backfillDeferredSinceMs = null;
                    return;
                }
                if ((step as { schemaVersion?: number }).schemaVersion === 3) {
                    this.knownV3 = true;
                }
                if (step.ready) {
                    this.backfillPending = false;
                    this.backfillDeferredSinceMs = null;
                    this.backfillFailureCount = 0;
                    this.backfillRetryDelayMs = 300;
                    return;
                }
                this.backfillFailureCount = 0;
                this.backfillRetryDelayMs = 300;
                if (!step.done && step.processed > 0) {
                    this.scheduleIdleBackfill(40);
                } else if (this.backfillPending && existsSync(this.stateDir) && existsSync(this.path)) {
                    this.scheduleIdleBackfill(250);
                }
            })
            .catch(() => {
                this.backfillQueued = false;
                if (this.closed || !this.backfillPending || !existsSync(this.stateDir) || !existsSync(this.path)) {
                    this.backfillPending = false;
                    return;
                }
                this.backfillFailureCount += 1;
                if (this.backfillFailureCount <= 5) {
                    const backoff = Math.min(5000, this.backfillRetryDelayMs * 2);
                    this.backfillRetryDelayMs = backoff;
                    this.scheduleIdleBackfill(backoff);
                }
            });
    }

    private scheduleIdleBackfill(delayMs = 300): void {
        if (this.closed || !this.backfillPending || this.backfillQueued) return;
        if (!existsSync(this.stateDir) || !existsSync(this.path)) {
            this.backfillPending = false;
            this.cancelIdleBackfill();
            return;
        }
        this.cancelIdleBackfill();
        this.backfillTimer = setTimeout(() => {
            this.backfillTimer = null;
            if (this.closed || this.inflight || this.backfillQueued || !this.backfillPending || !existsSync(this.stateDir) || !existsSync(this.path)) return;
            this.dispatchBackfillStep();
        }, delayMs);
        this.backfillTimer.unref?.();
    }

    private request<T>(operation: UsageLedgerOperation, events?: LedgerEvent[], options?: unknown, control?: LedgerRequestControl): Promise<T> {
        if (this.closed) {
            return Promise.reject(new Error('UsageLedger is closed'));
        }
        const cancellable = USAGE_LEDGER_CANCELLABLE_READ_OPERATIONS.has(operation);
        const signal = cancellable ? control?.signal : undefined;
        const baseTimeoutMs = USAGE_LEDGER_LONG_TIMEOUT_OPERATIONS.has(operation) ? 90000 : 30000;
        const effectiveDeadlineMs = cancellable
            ? (typeof control?.deadlineMs === 'number' && Number.isFinite(control.deadlineMs)
                ? control.deadlineMs
                : Date.now() + baseTimeoutMs)
            : undefined;
        if (signal?.aborted) {
            return Promise.reject(createAbortError());
        }
        if (effectiveDeadlineMs !== undefined && Date.now() >= effectiveDeadlineMs) {
            return Promise.reject(new Error(bt('ledger.err.timeout')));
        }
        if (operation !== 'backfill-index-step') {
            if (this.backfillPending && !this.backfillQueued && this.backfillDeferredSinceMs === null) {
                this.backfillDeferredSinceMs = Date.now();
            }
            this.cancelIdleBackfill();
        }
        let cancelledBeforeDispatch = false;
        let startedInWorker = false;
        const runWithTerminateBarrier = async (hasProcessLease: boolean): Promise<T> => {
            if (this.pendingTerminate) await this.pendingTerminate;
            if (signal?.aborted || cancelledBeforeDispatch) {
                throw createAbortError();
            }
            if (effectiveDeadlineMs !== undefined && Date.now() >= effectiveDeadlineMs) {
                throw new Error(bt('ledger.err.timeout'));
            }
            const remainingBudgetMs = effectiveDeadlineMs !== undefined
                ? Math.max(50, Math.min(baseTimeoutMs, effectiveDeadlineMs - Date.now()))
                : baseTimeoutMs;
            startedInWorker = true;
            try {
                return await this.performRequest<T>(operation, events, options, remainingBudgetMs, hasProcessLease);
            } finally {
                if (this.pendingTerminate) await this.pendingTerminate;
            }
        };
        const execute = async (): Promise<T> => {
            if (signal?.aborted || cancelledBeforeDispatch) {
                throw createAbortError();
            }
            if (effectiveDeadlineMs !== undefined && Date.now() >= effectiveDeadlineMs) {
                throw new Error(bt('ledger.err.timeout'));
            }
            this.activeRequestCount += 1;
            try {
                if (operation === 'backfill-index-step') {
                    this.backfillDeferredSinceMs = null;
                    if (this.closed || !existsSync(this.stateDir) || (!existsSync(this.path) && !hasPendingV3MigrationArtifacts(this.path))) {
                        this.backfillPending = false;
                        return { done: true, processed: 0, ready: false, progressed: false } as unknown as T;
                    }
                    try {
                        return await withProcessLease(this.path + '.lock', () => runWithTerminateBarrier(true));
                    } catch (error) {
                        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && (!existsSync(this.stateDir) || !existsSync(this.path))) {
                            this.backfillPending = false;
                            return { done: true, processed: 0, ready: false, progressed: false } as unknown as T;
                        }
                        throw error;
                    }
                }
                const needsRecoveryLease = hasPendingV3MigrationArtifacts(this.path);
                if (!USAGE_LEDGER_LEASELESS_READ_OPERATIONS.has(operation) || needsRecoveryLease) {
                    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
                    return await withProcessLease(this.path + '.lock', () => runWithTerminateBarrier(true));
                }
                return await runWithTerminateBarrier(false);
            } finally {
                this.activeRequestCount = Math.max(0, this.activeRequestCount - 1);
                if (this.activeRequestCount === 0 && !this.inflight && this.worker && !this.closed) {
                    this.scheduleIdlePark();
                }
            }
        };
        const next = this.workerQueue.catch(() => {}).then(execute);
        this.workerQueue = next.catch(() => {});
        if (!this.knownV3 && (operation === 'aggregate' || operation === 'save' || operation === 'import-legacy-baseline')) {
            this.backfillPending = true;
            this.backfillFailureCount = 0;
            this.backfillRetryDelayMs = 300;
        }
        if (operation !== 'backfill-index-step') {
            const starvedNow =
                !this.closed &&
                this.backfillPending &&
                !this.backfillQueued &&
                this.backfillDeferredSinceMs !== null &&
                Date.now() - this.backfillDeferredSinceMs >= 1500 &&
                existsSync(this.path);
            if (starvedNow) {
                this.dispatchBackfillStep();
            } else {
                void next.then(
                    () => {
                        if (!this.closed && this.backfillPending && !this.backfillQueued && !this.inflight) {
                            const starved = this.backfillDeferredSinceMs !== null && (Date.now() - this.backfillDeferredSinceMs >= 1500);
                            this.scheduleIdleBackfill(starved ? 20 : 300);
                        }
                    },
                    () => {
                        if (!this.closed && this.backfillPending && !this.backfillQueued && !this.inflight) {
                            const starved = this.backfillDeferredSinceMs !== null && (Date.now() - this.backfillDeferredSinceMs >= 1500);
                            this.scheduleIdleBackfill(starved ? 50 : 350);
                        }
                    }
                );
            }
        }
        if (!cancellable || (!signal && effectiveDeadlineMs === undefined)) {
            return next;
        }
        return new Promise<T>((resolve, reject) => {
            let settled = false;
            let deadlineTimer: NodeJS.Timeout | undefined;
            const cleanup = () => {
                if (deadlineTimer) {
                    clearTimeout(deadlineTimer);
                    deadlineTimer = undefined;
                }
                if (signal) {
                    signal.removeEventListener('abort', onAbort);
                }
            };
            const onAbort = () => {
                if (settled) return;
                settled = true;
                if (!startedInWorker) cancelledBeforeDispatch = true;
                cleanup();
                reject(createAbortError());
            };
            if (signal) {
                if (signal.aborted) {
                    onAbort();
                    return;
                }
                signal.addEventListener('abort', onAbort, { once: true });
            }
            if (effectiveDeadlineMs !== undefined) {
                const remain = Math.max(0, effectiveDeadlineMs - Date.now());
                deadlineTimer = setTimeout(() => {
                    if (settled || startedInWorker) return;
                    settled = true;
                    cancelledBeforeDispatch = true;
                    cleanup();
                    reject(new Error(bt('ledger.err.timeout')));
                }, remain);
                deadlineTimer.unref?.();
            }
            next.then(
                value => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    resolve(value);
                },
                err => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    reject(err);
                }
            );
        });
    }

    private performRequest<T>(operation: UsageLedgerOperation, events?: LedgerEvent[], options?: unknown, timeoutOverrideMs?: number, hasProcessLease = false): Promise<T> {
        if (this.closedAndDrained) {
            return Promise.reject(new Error('UsageLedger is closed'));
        }
        return new Promise((resolve, reject) => {
            let worker: Worker;
            try {
                worker = this.ensureWorker();
            } catch (error) {
                reject(error);
                return;
            }
            const id = randomUUID();
            const defaultTimeoutMs = USAGE_LEDGER_LONG_TIMEOUT_OPERATIONS.has(operation) ? 90000 : 30000;
            const timeoutMs = typeof timeoutOverrideMs === 'number' && Number.isFinite(timeoutOverrideMs) && timeoutOverrideMs > 0
                ? Math.min(defaultTimeoutMs, Math.floor(timeoutOverrideMs))
                : defaultTimeoutMs;
            const timer = setTimeout(() => {
                if (this.inflight?.id === id) {
                    this.destroyWorker(new Error(bt('ledger.err.timeout')));
                }
            }, timeoutMs);
            this.inflight = {
                id,
                resolve: (value: unknown) => resolve(value as T),
                reject,
                timer,
            };
            const message: UsageLedgerWorkerMessage = {
                id,
                locale: getActiveLocale(),
                path: this.path,
                legacyPath: join(this.stateDir, 'usage-ledger.json'),
                operation,
                events,
                options,
                hasProcessLease,
            };
            worker.postMessage(message);
        });
    }
    load(control?: LedgerRequestControl): Promise<LedgerEvent[]> {
        if (this.canShortCircuitEmptyRead(control)) return Promise.resolve([]);
        return this.request('load', undefined, undefined, control);
    }
    async prune(): Promise<void> { await this.request('prune'); }
    compact(options?: { force?: boolean; keepBackup?: boolean; backupPath?: string }): Promise<CompactLedgerResult> {
        return this.request('compact', undefined, options);
    }
    review(control?: LedgerRequestControl): Promise<Record<string, unknown>> { return this.request('review', undefined, undefined, control); }
    locks(): Promise<Record<string, {
        usd: number;
        price: ApiPricing;
    }>> {
        if (this.canShortCircuitEmptyRead(undefined, true)) return Promise.resolve({});
        return this.request('locks');
    }
    receipts(options?: { scopedByEnvironment?: boolean }): Promise<Record<string, SyncReceipt>> {
        if (this.canShortCircuitEmptyRead()) return Promise.resolve({});
        return this.request('receipts', undefined, options);
    }
    localSourceReceipts(): Promise<Record<string, LocalSourceReceipt>> {
        if (this.canShortCircuitEmptyRead()) return Promise.resolve({});
        return this.request('local-source-receipts');
    }
    ledgerState(options?: { includeReceipts?: boolean }): Promise<{
        exists: boolean;
        instanceId: string | null;
        maxSeq: number;
        rateRevision: number;
        eventsCount: number;
        schemaVersion?: number;
        legacyImportCompleted?: boolean;
        archivedFileStamp?: string;
        localSourceReceipts: Record<string, LocalSourceReceipt>;
    }> {
        if (this.canShortCircuitEmptyRead()) {
            return Promise.resolve({
                exists: false,
                instanceId: null,
                maxSeq: 0,
                rateRevision: 0,
                eventsCount: 0,
                localSourceReceipts: {},
            });
        }
        return this.request('ledger-state', undefined, options);
    }
    async saveLocks(
        entries: Record<string, {
            usd: number;
            price: unknown;
        }>,
        options?: { removeKeys?: string[] }
    ): Promise<void> {
        await this.request('save-locks', undefined, {
            entries,
            ...(options?.removeKeys && options.removeKeys.length > 0 ? { removeKeys: options.removeKeys } : {}),
        });
    }
    revalue(options: AggregateOptions & {
        action: 'apply';
        mode?: 'force_all' | 'unpriced_only';
        previewId?: string;
        confirmed?: boolean;
    }): Promise<{ before: number; after: number; message: string }>;
    revalue(options: AggregateOptions & {
        action: 'preview' | 'apply' | 'restore';
        mode?: 'force_all' | 'unpriced_only';
        previewId?: string;
        confirmed?: boolean;
    }): Promise<Record<string, unknown>>;
    revalue(options: AggregateOptions & {
        action: 'preview' | 'apply' | 'restore';
        mode?: 'force_all' | 'unpriced_only';
        previewId?: string;
        confirmed?: boolean;
    }): Promise<Record<string, unknown>> { return this.request('revalue', undefined, options); }
    version(): Promise<string> { return this.request('version'); }
    renew(snapshot: LedgerSnapshot): Promise<boolean> { return this.request('renew', undefined, snapshot); }
    count(): Promise<number> {
        if (this.canShortCircuitEmptyRead()) return Promise.resolve(0);
        return this.request('count');
    }
    aggregate(options: AggregateOptions, control?: LedgerRequestControl): Promise<TokenUsageSummary & {
        ledger_snapshot: LedgerSnapshot;
        legacy_import_pending?: boolean;
    }> { return this.request('aggregate', undefined, options, control); }
    importLegacyBaseline(): Promise<{
        imported: boolean;
        ledgerState: {
            exists: boolean;
            instanceId: string | null;
            maxSeq: number;
            rateRevision: number;
            eventsCount: number;
        } | null;
    }> { return this.request('import-legacy-baseline'); }
    backfillEventIndexStep(options?: { batchSize?: number; timeBudgetMs?: number }): Promise<{
        done: boolean;
        processed: number;
        ready: boolean;
        progressed?: boolean;
    }> { return this.request('backfill-index-step', undefined, options); }
    events(options: {
        snapshot: LedgerSnapshot;
        period: string;
        query: string;
        offset: number;
        limit: number;
        cursor?: string;
        targetEmail?: string;
        accountId?: string;
        environmentId?: string;
        customRange?: CustomDateRange;
        conversationId?: string;
        summariesDbPath?: string;
    }, control?: LedgerRequestControl): Promise<ReturnType<typeof ledgerEventPage>> { return this.request('events', undefined, options, control); }
    conversations(options: {
        snapshot: LedgerSnapshot;
        period: string;
        query: string;
        sortBy?: UsageConversationSortBy;
        offset: number;
        limit: number;
        targetEmail?: string;
        accountId?: string;
        environmentId?: string;
        customRange?: CustomDateRange;
        summariesDbPath?: string;
    }, control?: LedgerRequestControl): Promise<ReturnType<typeof ledgerConversationsPage>> { return this.request('conversations', undefined, options, control); }
    async purgeForkedClones(
        targets: Array<{ dbFile: string; excludedGenIndices: number[] }>
    ): Promise<{ deleted: number }> {
        const normalized = Array.isArray(targets)
            ? targets
                .map(t => ({
                    dbFile: typeof t?.dbFile === 'string' ? t.dbFile.trim() : '',
                    excludedGenIndices: Array.isArray(t?.excludedGenIndices)
                        ? [...new Set(t.excludedGenIndices.filter(n => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0))]
                        : [],
                }))
                .filter(t => t.dbFile.length > 0 && t.excludedGenIndices.length > 0)
            : [];
        if (normalized.length === 0) {
            return { deleted: 0 };
        }
        return this.request('purge-forked-clones', undefined, { targets: normalized });
    }
    async save(
        events: LedgerEvent[],
        options?: {
            billingPrices?: Record<string, ApiPricingEntry>;
            receipts?: SyncReceipt[];
            localSourceReceipts?: LocalSourceReceipt[];
            archivedFileStamp?: string;
        }
    ): Promise<{
        saved: number;
        locksWritten?: number;
        receiptsWritten?: number;
        localSourceReceiptsWritten?: number;
        writtenLocks?: Record<string, { usd: number; price: ApiPricing }>;
        ledgerState?: {
            instanceId: string | null;
            maxSeq: number;
            rateRevision: number;
            eventsCount: number;
        };
    }> {
        const eventList = Array.isArray(events) ? events : [];
        const receiptList = Array.isArray(options?.receipts) ? options.receipts : [];
        const localSourceReceiptList = Array.isArray(options?.localSourceReceipts) ? options.localSourceReceipts : [];
        const hasArchivedStamp = typeof options?.archivedFileStamp === 'string' && options.archivedFileStamp.length > 0;
        if (eventList.length === 0 && receiptList.length === 0 && localSourceReceiptList.length === 0 && !hasArchivedStamp) {
            return { saved: 0, locksWritten: 0, receiptsWritten: 0, localSourceReceiptsWritten: 0 };
        }
        return this.request('save', eventList, options);
    }
    async recordQuotaCycleSnapshots(
        snapshots: QuotaCycleSnapshotInput[]
    ): Promise<{ recorded: number }> {
        const list = Array.isArray(snapshots) ? snapshots : [];
        if (list.length === 0) return { recorded: 0 };
        return this.request('record-quota-snapshots', undefined, { snapshots: list });
    }
    loadQuotaCycleSnapshots(
        options?: QuotaCycleSnapshotQueryOptions
    ): Promise<QuotaCycleSnapshotRow[]> {
        if (!this.closedAndDrained && !this.worker && !this.inflight && !existsSync(this.path) && !hasPendingV3MigrationArtifacts(this.path)) {
            return Promise.resolve([]);
        }
        return this.request('load-quota-snapshots', undefined, options);
    }
    queryInsights(options?: InsightsQueryOptions, control?: LedgerRequestControl): Promise<InsightsReport> {
        return this.request('query-insights', undefined, options, control);
    }
    queryAnnualReport(options?: AnnualReportQueryOptions, control?: LedgerRequestControl): Promise<AnnualReport> {
        return this.request('query-annual-report', undefined, options, control);
    }

    private async drainAndTerminateWorker(timeoutMs: number, markClosed: boolean): Promise<void> {
        if (markClosed) {
            this.closed = true;
        }
        this.backfillPending = false;
        this.backfillQueued = false;
        this.backfillDeferredSinceMs = null;
        this.cancelIdleBackfill();
        const waitMs = Math.max(0, Math.floor(timeoutMs));
        let queueTimer: NodeJS.Timeout | undefined;
        try {
            await Promise.race([
                this.workerQueue.catch(() => {}),
                new Promise<void>((resolve) => {
                    queueTimer = setTimeout(resolve, waitMs);
                    queueTimer.unref?.();
                }),
            ]);
        } finally {
            if (queueTimer) clearTimeout(queueTimer);
        }
        if (markClosed) {
            this.closedAndDrained = true;
        }
        this.destroyWorker();
        if (this.pendingTerminate) {
            let termTimer: NodeJS.Timeout | undefined;
            try {
                await Promise.race([
                    this.pendingTerminate.catch(() => {}),
                    new Promise<void>((resolve) => {
                        termTimer = setTimeout(resolve, Math.min(1000, waitMs));
                        termTimer.unref?.();
                    }),
                ]);
            } finally {
                if (termTimer) clearTimeout(termTimer);
            }
        }
    }

    /** Recycle the active worker after an external restore while keeping the UsageLedger instance usable. */
    async recycleWorker(timeoutMs = 1000): Promise<void> {
        if (this.closed) return;
        await this.drainAndTerminateWorker(timeoutMs, false);
    }

    /** Drain queued ledger mutations up to `timeoutMs` and terminate the worker cleanly. */
    async close(timeoutMs = 3000): Promise<void> {
        await this.drainAndTerminateWorker(timeoutMs, true);
    }
}
