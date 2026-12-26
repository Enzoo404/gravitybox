import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { bt, setActiveLocale } from './i18n.js';
import {
  projectProtobuf,
  GENERATION_PROJECTION,
  STEP_PROJECTION,
  USAGE_PROTO_LIMITS,
} from './protobuf-projection.js';
import {
  USAGE_MAX_MATERIALIZED_BLOB_BYTES,
  closeSqliteDatabase,
  createSqlBlobChunkReader,
} from './sqlite/blob-reader.js';
import { readForkParentMetadata } from './sqlite/fork-metadata.js';
import { executeHudScan } from './sqlite/hud-scan.js';
import { executeSummariesLookup } from './sqlite/summaries-lookup.js';
import { executeUsageScan, hasInlineGenerationTimestamp } from './sqlite/usage-scan.js';
import type {
  ForkParentMetadata,
  HudWorkerRawStepRow,
  HudWorkerScanRequest,
  HudWorkerScanResult,
  SqliteQueryRow,
  SummariesLookupRequest,
  SummariesLookupResult,
  UsageWorkerScanRequest,
  UsageWorkerScanResult,
  UsageWorkerScanRow,
} from './sqlite/types.js';

export type {
  ForkParentMetadata,
  HudWorkerRawStepRow,
  HudWorkerScanRequest,
  HudWorkerScanResult,
  SummariesLookupRequest,
  SummariesLookupResult,
  UsageWorkerScanRequest,
  UsageWorkerScanResult,
  UsageWorkerScanRow,
};
export {
  closeSqliteDatabase,
  createSqlBlobChunkReader,
  hasInlineGenerationTimestamp,
  readForkParentMetadata,
};

interface SqliteWorkerMessageRequest {
  id: string;
  locale?: string;
  open?: string;
  sql?: string;
  verify?: boolean;
  close?: boolean;
  reusable?: boolean;
  projection?: { table: string; column: string; idx: number };
  hudScan?: HudWorkerScanRequest;
  usageScan?: UsageWorkerScanRequest;
  summariesLookup?: SummariesLookupRequest;
}

// The bundled SQLite supports closed WAL databases that the older system CLI cannot open.
// readOnly protects database contents; SQLite manages its own read coordination sidecars.
let database: DatabaseSync | undefined;
let sessionError: string | undefined;
let sessionDataVersion = 0;

function openSession(path: string) {
  closeSession();
  try {
    database = new DatabaseSync(path, { readOnly: true });
    database.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=250;');
    sessionDataVersion = Number(database.prepare('PRAGMA data_version').get()?.data_version);
  } catch (error) {
    const msg = (error as Error).message;
    closeSession();
    sessionError = msg;
  }
}

function closeSession() {
  closeSqliteDatabase(database);
  database = undefined;
  sessionError = undefined;
}

const initialWorkerData = workerData as { locale?: unknown; path?: unknown } | null | undefined;
if (typeof initialWorkerData?.locale === 'string' && initialWorkerData.locale) {
  setActiveLocale(initialWorkerData.locale);
}
if (typeof initialWorkerData?.path === 'string' && initialWorkerData.path.length > 0) {
  openSession(initialWorkerData.path);
}

parentPort?.on('message', (request: SqliteWorkerMessageRequest) => {
  if (typeof request.locale === 'string' && request.locale) {
    setActiveLocale(request.locale);
  }
  if (request.summariesLookup) {
    try {
      const summariesResult = executeSummariesLookup(request.summariesLookup);
      parentPort?.postMessage({ id: request.id, ok: true, summariesResult });
    } catch (error) {
      parentPort?.postMessage({ id: request.id, ok: false, error: (error as Error).message });
    }
    return;
  }
  if (request.hudScan) {
    try {
      const { result, transfers } = executeHudScan(request.hudScan);
      parentPort?.postMessage({ id: request.id, ok: true, hudResult: result }, transfers);
    } catch (error) {
      parentPort?.postMessage({ id: request.id, ok: false, error: (error as Error).message });
    }
    return;
  }
  if (request.usageScan) {
    try {
      const { result, transfers } = executeUsageScan(request.usageScan);
      parentPort?.postMessage({ id: request.id, ok: true, usageResult: result }, transfers);
    } catch (error) {
      parentPort?.postMessage({ id: request.id, ok: false, error: (error as Error).message });
    }
    return;
  }
  if (typeof request.open === 'string') {
    openSession(request.open);
    return;
  }
  if (request.close) {
    closeSession();
    if (request.reusable) {
      parentPort?.postMessage({ id: request.id, closed: true });
    } else {
      parentPort?.close();
    }
    return;
  }
  if (sessionError || !database) {
    parentPort?.postMessage({ id: request.id, ok: false, rows: [], error: sessionError || bt('sqlite.err.connection_closed') });
    return;
  }
  try {
    let rows: SqliteQueryRow[];
    if (request.verify) {
      const unchanged = sessionDataVersion === Number(database.prepare('PRAGMA data_version').get()?.data_version);
      parentPort?.postMessage({ id: request.id, ok: unchanged, rows: [], ...(unchanged ? {} : { error: bt('sqlite.err.changed_during_read') }) });
      return;
    }
    if (request.projection) {
      database.exec('BEGIN;');
      try {
        const { table, column, idx } = request.projection;
        if (!Number.isSafeInteger(idx) || !((table === 'gen_metadata' && column === 'data') || (table === 'steps' && column === 'metadata'))) {
          throw Error(bt('sqlite.err.invalid_projection'));
        }
        const sizes = database.prepare(`SELECT length(${column}) AS size FROM ${table} WHERE idx=?`).all(idx);
        if (sizes.length !== 1) throw Error(bt('sqlite.err.projection_index_missing'));
        const statement = database.prepare(`SELECT substr(${column},?,?) AS chunk FROM ${table} WHERE idx=?`);
        let fullStatement: ReturnType<DatabaseSync['prepare']> | undefined;
        const blobSize = Number(sizes[0]!.size);
        const projected = projectProtobuf(
          blobSize,
          createSqlBlobChunkReader(
            blobSize,
            idx,
            () => statement,
            () => (fullStatement ??= database!.prepare(`SELECT ${column} AS data FROM ${table} WHERE idx=?`)),
            USAGE_MAX_MATERIALIZED_BLOB_BYTES
          ),
          table === 'gen_metadata' ? GENERATION_PROJECTION : STEP_PROJECTION,
          USAGE_PROTO_LIMITS
        );
        // Small Buffers may share Node's non-transferable slab. Give IPC its own ArrayBuffer.
        rows = [{ idx, size: sizes[0]!.size, data_blob: Uint8Array.from(projected.data), projected: true, projectionBytesRead: projected.bytesRead }];
      } finally {
        try {
          database.exec('ROLLBACK;');
        } catch {
          // 事务可能已被 SQLite 自动回滚，避免二次异常覆盖原始错误
        }
      }
    } else {
      rows = database.prepare(request.sql!).all() as SqliteQueryRow[];
    }
    const transfers = new Set<ArrayBuffer>();
    for (const row of rows) {
      for (const value of Object.values(row)) {
        if (value instanceof Uint8Array && value.buffer instanceof ArrayBuffer) transfers.add(value.buffer);
      }
    }
    parentPort?.postMessage({ id: request.id, ok: true, rows }, [...transfers]);
  } catch (error) {
    parentPort?.postMessage({ id: request.id, ok: false, rows: [], error: (error as Error).message });
  }
});
