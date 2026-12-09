import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { withProcessLease } from './process-lock.js';
import type { CustomDateRange, GenerationEvent, LocalSourceReceipt, SyncReceipt, TokenUsageSummary } from './usage-types.js';
import type { ApiPricing, ApiPricingEntry } from './pricing.js';
import type {
    QuotaCycleSnapshotInput,
    QuotaCycleSnapshotQueryOptions,
    QuotaCycleSnapshotRow,
} from './quota-cycle-snapshots.js';
import type { InsightsQueryOptions, InsightsReport } from './usage-insights.js';
import type { AnnualReport, AnnualReportQueryOptions } from './annual-report.js';
import type { AggregateOptions, LedgerSnapshot } from './usage-aggregate.js';
import { bt, getActiveLocale } from './i18n.js';
export type LedgerEvent = GenerationEvent & {
    db_file?: string;
    ingested_at?: string;
};
/** The legacy JSON is a read-only recovery baseline; only changed rows enter the indexed store. */
const LEDGER_IDLE_TTL_MS = 300_000;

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
    private closed = false;
    private closedAndDrained = false;
    private pendingTerminate: Promise<void> | null = null;
    private workerQueue: Promise<unknown> = Promise.resolve();
    private inflight: {
        id: string;
        resolve: (value: any) => void;
        reject: (reason: Error) => void;
        timer: NodeJS.Timeout;
    } | null = null;

    constructor(readonly stateDir: string) { this.path = join(stateDir, 'usage-ledger-v2.sqlite'); }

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
            resourceLimits: { maxOldGenerationSizeMb: 256 },
        });
        worker.on('message', (result: any) => {
            const active = this.inflight;
            if (!active || result?.id !== active.id) return;
            this.inflight = null;
            clearTimeout(active.timer);
            this.scheduleIdlePark();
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
        if (!this.worker || this.inflight) return;
        this.worker.unref();
        if (this.idleTimer) clearTimeout(this.idleTimer);
        this.idleTimer = setTimeout(() => {
            if (!this.inflight) this.destroyWorker();
        }, LEDGER_IDLE_TTL_MS);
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

    private request<T>(operation: string, events?: LedgerEvent[], options?: unknown): Promise<T> {
        if (this.closed) {
            return Promise.reject(new Error('UsageLedger is closed'));
        }
        if (operation !== 'backfill-index-step') {
            if (this.backfillPending && !this.backfillQueued && this.backfillDeferredSinceMs === null) {
                this.backfillDeferredSinceMs = Date.now();
            }
            this.cancelIdleBackfill();
        }
        const runWithTerminateBarrier = async (): Promise<T> => {
            if (this.pendingTerminate) await this.pendingTerminate;
            try {
                return await this.performRequest<T>(operation, events, options);
            } finally {
                if (this.pendingTerminate) await this.pendingTerminate;
            }
        };
        const execute = async (): Promise<T> => {
            if (operation === 'backfill-index-step') {
                this.backfillDeferredSinceMs = null;
                if (this.closed || !existsSync(this.stateDir) || !existsSync(this.path)) {
                    this.backfillPending = false;
                    return { done: true, processed: 0, ready: false, progressed: false } as unknown as T;
                }
                try {
                    return await withProcessLease(this.path + '.lock', runWithTerminateBarrier);
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && (!existsSync(this.stateDir) || !existsSync(this.path))) {
                        this.backfillPending = false;
                        return { done: true, processed: 0, ready: false, progressed: false } as unknown as T;
                    }
                    throw error;
                }
            }
            if (!['load', 'review', 'locks', 'receipts', 'local-source-receipts', 'load-quota-snapshots', 'query-insights', 'query-annual-report', 'ledger-state', 'version'].includes(operation)) {
                await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
                return withProcessLease(this.path + '.lock', runWithTerminateBarrier);
            }
            return runWithTerminateBarrier();
        };
        const next = this.workerQueue.catch(() => {}).then(execute);
        this.workerQueue = next.catch(() => {});
        if (operation === 'aggregate' || operation === 'save' || operation === 'import-legacy-baseline') {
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
        return next;
    }

    private performRequest<T>(operation: string, events?: LedgerEvent[], options?: unknown): Promise<T> {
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
            const timeoutMs = ['save', 'aggregate', 'revalue', 'purge-forked-clones', 'query-insights', 'query-annual-report', 'import-legacy-baseline'].includes(operation) ? 90000 : 30000;
            const timer = setTimeout(() => {
                if (this.inflight?.id === id) {
                    this.destroyWorker(new Error(bt('ledger.err.timeout')));
                }
            }, timeoutMs);
            this.inflight = { id, resolve, reject, timer };
            worker.postMessage({
                id,
                locale: getActiveLocale(),
                path: this.path,
                legacyPath: join(this.stateDir, 'usage-ledger.json'),
                operation,
                events,
                options,
            });
        });
    }
    load(): Promise<LedgerEvent[]> { return this.request('load'); }
    async prune(): Promise<void> { await this.request('prune'); }
    review(): Promise<Record<string, any>> { return this.request('review'); }
    locks(): Promise<Record<string, {
        usd: number;
        price: any;
    }>> { return this.request('locks'); }
    receipts(): Promise<Record<string, SyncReceipt>> { return this.request('receipts'); }
    localSourceReceipts(): Promise<Record<string, LocalSourceReceipt>> { return this.request('local-source-receipts'); }
    ledgerState(options?: { includeReceipts?: boolean }): Promise<{
        exists: boolean;
        instanceId: string | null;
        maxSeq: number;
        rateRevision: number;
        eventsCount: number;
        localSourceReceipts: Record<string, LocalSourceReceipt>;
    }> { return this.request('ledger-state', undefined, options); }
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
        action: 'preview' | 'apply' | 'restore';
        mode?: 'force_all' | 'unpriced_only';
        previewId?: string;
        confirmed?: boolean;
    }): Promise<any> { return this.request('revalue', undefined, options); }
    version(): Promise<string> { return this.request('version'); }
    renew(snapshot: LedgerSnapshot): Promise<boolean> { return this.request('renew', undefined, snapshot); }
    count(): Promise<number> { return this.request('count'); }
    aggregate(options: AggregateOptions): Promise<TokenUsageSummary & {
        ledger_snapshot: LedgerSnapshot;
    }> { return this.request('aggregate', undefined, options); }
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
    }): Promise<{
        rows: any[];
        total: number;
        offset: number;
        limit: number;
        next_cursor: string | null;
        has_more: boolean;
    }> { return this.request('events', undefined, options); }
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
        if (eventList.length === 0 && receiptList.length === 0 && localSourceReceiptList.length === 0) {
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
        return this.request('load-quota-snapshots', undefined, options);
    }
    queryInsights(options?: InsightsQueryOptions): Promise<InsightsReport> {
        return this.request('query-insights', undefined, options);
    }
    queryAnnualReport(options?: AnnualReportQueryOptions): Promise<AnnualReport> {
        return this.request('query-annual-report', undefined, options);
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
