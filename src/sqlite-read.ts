import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import type { HudWorkerScanRequest, HudWorkerScanResult, SummariesLookupRequest, SummariesLookupResult, UsageWorkerScanRequest, UsageWorkerScanResult } from './sqlite-worker.js';
import type { SqliteQueryResult, SqliteQueryRow } from './sqlite/types.js';
export type { HudWorkerScanRequest, HudWorkerScanResult, SummariesLookupRequest, SummariesLookupResult, UsageWorkerScanRequest, UsageWorkerScanResult, SqliteQueryResult, SqliteQueryRow };
import { bt, getActiveLocale } from './i18n.js';

const MAX_IDLE_WORKERS = 1;
const DEFAULT_IDLE_WORKER_TTL_MS = 15_000;
let idleWorkerTtlMs = DEFAULT_IDLE_WORKER_TTL_MS;
const idleWorkers: Array<{ worker: Worker; timer: NodeJS.Timeout; cleanup: () => void }> = [];
const noopWorkerErrorHandler = () => {};

/** Test-only hook to override the pooled idle worker TTL for deterministic timer regression tests. */
export function setIdleWorkerTtlForTest(ms?: number): void {
  idleWorkerTtlMs = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_IDLE_WORKER_TTL_MS;
}

/** Test-only probe for pooled idle SQLite workers. */
export function getIdleSqliteWorkerCountForTest(): number {
  return idleWorkers.length;
}

function terminateWorkerSafely(worker: Worker): Promise<number | undefined> {
  if (!worker.listeners('error').includes(noopWorkerErrorHandler)) {
    worker.on('error', noopWorkerErrorHandler);
  }
  return worker.terminate().catch(() => undefined);
}

/** Terminate all idle pooled SQLite read workers and clear their keepalive timers. */
export async function closeSqliteReadPool(): Promise<void> {
  const entries = idleWorkers.splice(0, idleWorkers.length);
  for (const entry of entries) {
    entry.cleanup();
  }
  await Promise.allSettled(entries.map((entry) => terminateWorkerSafely(entry.worker)));
}

function acquirePooledWorker(path: string): Worker {
  while (idleWorkers.length > 0) {
    const entry = idleWorkers.pop()!;
    entry.cleanup();
    if (entry.worker.threadId < 0) continue;
    entry.worker.ref();
    if (path.length > 0) {
      entry.worker.postMessage({ id: 'open', open: path, locale: getActiveLocale() });
    }
    return entry.worker;
  }
  return new Worker(new URL('./sqlite-worker.js', import.meta.url), {
    workerData: { path, locale: getActiveLocale() },
    execArgv: ['--disable-warning=ExperimentalWarning'],
    resourceLimits: { maxOldGenerationSizeMb: 128 },
  });
}

function releasePooledWorker(worker: Worker) {
  if (idleWorkers.length >= MAX_IDLE_WORKERS || worker.threadId < 0) {
    void terminateWorkerSafely(worker);
    return;
  }
  worker.unref();
  let inIdlePool = true;
  let timer: NodeJS.Timeout | undefined;
  const removeIdle = () => {
    inIdlePool = false;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    const idx = idleWorkers.findIndex(item => item.worker === worker);
    if (idx >= 0) {
      idleWorkers.splice(idx, 1);
    }
    worker.removeListener('exit', onIdleExit);
    worker.removeListener('error', onIdleError);
  };
  const onIdleExit = () => removeIdle();
  const onIdleError = () => { removeIdle(); void terminateWorkerSafely(worker); };
  worker.once('exit', onIdleExit);
  worker.once('error', onIdleError);
  timer = setTimeout(() => {
    if (!inIdlePool) return;
    removeIdle();
    void terminateWorkerSafely(worker);
  }, idleWorkerTtlMs);
  timer.unref();
  idleWorkers.push({ worker, timer, cleanup: removeIdle });
}

interface SqliteSnapshotWorkerMessage {
  id?: string;
  ok?: boolean;
  rows?: SqliteQueryRow[];
  error?: string;
  startupError?: string;
  closed?: boolean;
}

/** Bounded read-only statements; no transaction is retained while the caller parses batches. */
export class SqliteReadSnapshot {
  private worker?: Worker;
  private failure?: string;
  private ended = false;
  private tainted = false;
  private pending?: { id: string; resolve: (value: SqliteQueryResult) => void; timer: NodeJS.Timeout };
  private closeWaiter?: { id: string; resolve: () => void };
  private onExit: () => void;
  private onError: (error: Error) => void;
  private onMessage: (result: SqliteSnapshotWorkerMessage) => void;

  constructor(path: string, private signal?: AbortSignal) {
    this.onExit = () => {
      this.ended = true;
      this.tainted = true;
      this.fail(this.failure || bt('sqlite.err.connection_closed'));
      this.closeWaiter?.resolve();
    };
    this.onError = (error: Error) => {
      this.tainted = true;
      this.fail(error.message);
    };
    this.onMessage = (result: SqliteSnapshotWorkerMessage) => {
      if (result.startupError) { this.fail(result.startupError); return; }
      if (result.closed && result.id === this.closeWaiter?.id) {
        const waiter = this.closeWaiter;
        this.closeWaiter = undefined;
        waiter?.resolve();
        return;
      }
      if (result.id !== this.pending?.id) return;
      const pending = this.pending!;
      this.pending = undefined;
      clearTimeout(pending.timer);
      pending.resolve({
        ok: result.ok === true,
        rows: Array.isArray(result.rows) ? result.rows : [],
        ...(result.error !== undefined ? { error: result.error } : {}),
      });
    };
    if (signal?.aborted) {
      this.ended = true;
      this.tainted = true;
      this.failure = String((signal.reason as Error | undefined)?.message ?? bt('sqlite.err.read_cancelled'));
      return;
    }
    this.worker = acquirePooledWorker(path);
    this.worker.once('exit', this.onExit);
    this.worker.on('error', this.onError);
    this.worker.on('message', this.onMessage);
    signal?.addEventListener('abort', this.abort, { once: true });
  }
  private abort = () => {
    this.tainted = true;
    this.fail(String(this.signal?.reason?.message ?? bt('sqlite.err.read_cancelled')));
    if (this.worker) void terminateWorkerSafely(this.worker);
  };
  private fail(message: string) {
    this.failure = message;
    if (this.pending) {
      const p = this.pending;
      this.pending = undefined;
      clearTimeout(p.timer);
      p.resolve({ ok: false, rows: [], error: message });
    }
  }
  async query(sql: string): Promise<SqliteQueryResult> {
    return this.request({sql});
  }
  async verifyUnchanged(): Promise<boolean> { return (await this.request({ verify: true })).ok; }
  async projectBlob(table:'gen_metadata'|'steps', column:'data'|'metadata', idx:number): Promise<SqliteQueryResult> {
    return this.request({projection:{table,column,idx}});
  }
  private async request(payload: object): Promise<SqliteQueryResult> {
    if(this.signal?.aborted)return{ok:false,rows:[],error:String(this.signal.reason?.message??bt('sqlite.err.read_cancelled'))};
    if(this.ended||this.failure||!this.worker)return{ok:false,rows:[],error:this.failure||bt('sqlite.err.connection_closed')};
    if(this.pending)return{ok:false,rows:[],error:bt('sqlite.err.concurrent_query')};
    const worker=this.worker;
    const id=randomUUID();
    return new Promise(resolve=>{
      const timer=setTimeout(()=>{this.tainted=true;this.fail(bt('sqlite.err.batch_budget'));void terminateWorkerSafely(worker);},8000);
      this.pending={id,resolve,timer};worker.postMessage({id,locale:getActiveLocale(),...payload});
    });
  }
  async close() {
    if (this.ended) return;
    this.ended = true;
    this.signal?.removeEventListener('abort', this.abort);
    if (this.pending) {
      this.tainted = true;
      this.fail(bt('sqlite.err.connection_closed'));
    }
    const worker = this.worker;
    if (!worker) return;
    if (!this.tainted) {
      const closeId = `close-${randomUUID()}`;
      let timer: NodeJS.Timeout | undefined;
      const closedPromise = new Promise<boolean>(resolve => {
        this.closeWaiter = { id: closeId, resolve: () => resolve(true) };
        timer = setTimeout(() => { this.closeWaiter = undefined; resolve(false); }, 1000);
      });
      worker.postMessage({ id: closeId, close: true, reusable: true });
      const reusableOk = await closedPromise;
      clearTimeout(timer);
      this.detachListeners();
      if (reusableOk && !this.tainted) {
        releasePooledWorker(worker);
        return;
      }
    }
    this.detachListeners();
    await terminateWorkerSafely(worker);
  }
  private detachListeners() {
    if (!this.worker) return;
    this.worker.removeListener('exit', this.onExit);
    this.worker.removeListener('error', this.onError);
    this.worker.removeListener('message', this.onMessage);
  }
}

interface PooledSqliteWorkerResponse {
  id?: string;
  ok?: boolean;
  error?: string;
  hudResult?: HudWorkerScanResult;
  usageResult?: UsageWorkerScanResult;
  summariesResult?: SummariesLookupResult;
}

function runPooledSqliteTask<T>(params: {
  payload: Record<string, unknown>;
  timeoutMs: number;
  signal?: AbortSignal;
  onMessage: (msg: PooledSqliteWorkerResponse, resolve: (value: T) => void, reject: (err: Error) => void) => void;
  onError: (err: Error, resolve: (value: T) => void, reject: (err: Error) => void) => void;
  onExit: (resolve: (value: T) => void, reject: (err: Error) => void) => void;
  onTimeout: (resolve: (value: T) => void, reject: (err: Error) => void) => void;
  onAbort?: (resolve: (value: T) => void, reject: (err: Error) => void) => void;
}): Promise<T> {
  const { payload, timeoutMs, signal, onMessage, onError, onExit, onTimeout, onAbort } = params;
  const worker = acquirePooledWorker('');
  const id = randomUUID();
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      if (signal && handleAbort) signal.removeEventListener('abort', handleAbort);
      worker.removeListener('message', handleMessage);
      worker.removeListener('error', handleError);
      worker.removeListener('exit', handleExit);
    };
    const handleAbort = onAbort
      ? () => {
          if (settled) return;
          settled = true;
          cleanup();
          void terminateWorkerSafely(worker);
          onAbort(resolve, reject);
        }
      : undefined;
    const handleMessage = (msg: PooledSqliteWorkerResponse) => {
      if (!msg || msg.id !== id || settled) return;
      settled = true;
      cleanup();
      releasePooledWorker(worker);
      onMessage(msg, resolve, reject);
    };
    const handleError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      void terminateWorkerSafely(worker);
      onError(err, resolve, reject);
    };
    const handleExit = () => {
      if (settled) return;
      settled = true;
      cleanup();
      onExit(resolve, reject);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      void terminateWorkerSafely(worker);
      onTimeout(resolve, reject);
    }, timeoutMs);

    if (signal && handleAbort) {
      signal.addEventListener('abort', handleAbort, { once: true });
    }
    worker.on('message', handleMessage);
    worker.once('error', handleError);
    worker.once('exit', handleExit);
    worker.postMessage({ id, ...payload, locale: getActiveLocale() });
  });
}

/**
 * 在只读 Worker 线程池中执行单次无长事务 HUD 数据库增量/全量扫描，
 * 单次请求内自动提交并立即关闭 SQLite 句柄，绝不阻塞主进程事件循环或宿主 wal_checkpoint。
 */
export async function runHudDbScanInWorker(
  hudScan: HudWorkerScanRequest,
  timeoutMs = 3000
): Promise<HudWorkerScanResult> {
  return runPooledSqliteTask<HudWorkerScanResult>({
    payload: { hudScan },
    timeoutMs,
    onMessage: (msg, resolve, reject) => {
      if (msg.ok && msg.hudResult) resolve(msg.hudResult);
      else reject(new Error(msg.error || bt('sqlite.err.hud_read_failed')));
    },
    onError: (err, _resolve, reject) => reject(err),
    onExit: (_resolve, reject) => reject(new Error(bt('sqlite.err.hud_worker_crashed'))),
    onTimeout: (_resolve, reject) => reject(new Error(bt('sqlite.err.hud_timeout_budget'))),
  });
}

export async function runUsageDbScanInWorker(
  usageScan: UsageWorkerScanRequest,
  signal?: AbortSignal,
  timeoutMs = 8000
): Promise<UsageWorkerScanResult> {
  const cancelledResult = (): UsageWorkerScanResult => ({
    ok: false,
    error: String((signal?.reason as Error | undefined)?.message ?? bt('sqlite.err.read_cancelled')),
    genRows: [],
    stepSchemaOk: true,
    stepRows: [],
  });
  if (signal?.aborted) return cancelledResult();
  return runPooledSqliteTask<UsageWorkerScanResult>({
    payload: { usageScan },
    timeoutMs,
    signal,
    onAbort: (resolve) => resolve(cancelledResult()),
    onMessage: (msg, resolve) => {
      if (msg.ok && msg.usageResult) {
        resolve(msg.usageResult);
      } else {
        resolve({
          ok: false,
          error: msg.error || bt('sqlite.err.connection_closed'),
          genRows: [],
          stepSchemaOk: true,
          stepRows: [],
        });
      }
    },
    onError: (err, resolve) => resolve({ ok: false, error: err.message, genRows: [], stepSchemaOk: true, stepRows: [] }),
    onExit: (resolve) => resolve({ ok: false, error: bt('sqlite.err.connection_closed'), genRows: [], stepSchemaOk: true, stepRows: [] }),
    onTimeout: (resolve) => resolve({ ok: false, error: bt('sqlite.err.batch_budget'), genRows: [], stepSchemaOk: true, stepRows: [] }),
  });
}

export async function runSummariesLookupInWorker(
  summariesLookup: SummariesLookupRequest,
  timeoutMs = 1500
): Promise<SummariesLookupResult | null> {
  return runPooledSqliteTask<SummariesLookupResult | null>({
    payload: { summariesLookup },
    timeoutMs,
    onMessage: (msg, resolve) => resolve(msg.ok && msg.summariesResult ? msg.summariesResult : null),
    onError: (_err, resolve) => resolve(null),
    onExit: (resolve) => resolve(null),
    onTimeout: (resolve) => resolve(null),
  });
}
