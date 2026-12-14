import type { SQLInputValue } from './types.js';

// SQLite 的 substr(blob, start, len) 每次调用都会经由 OP_Column 物化整列 BLOB；
// 对含大量重复分块的中等 BLOB（<=64MB），在连续 chunk 读取超过阈值后只物化一次并用 subarray 零拷贝切片，
// 避免百次内存分配与页错误开销，同时保持超大 BLOB（>64MB）的内存有界性。
export const MAX_MATERIALIZED_BLOB_BYTES = 64 * 1024 * 1024;
// 用量离线扫描单行只投影一次并随即释放，允许更高临时物化上限以消除 >64MB 行数百次 SQLite substr 整列拷贝导致的 4s+ 超时。
export const USAGE_MAX_MATERIALIZED_BLOB_BYTES = 256 * 1024 * 1024;
export const SUBSTR_FALLBACK_CALL_THRESHOLD = 3;

export function createSqlBlobChunkReader(
  size: number,
  key: number | string,
  getSubstrStmt: () => { get(...args: SQLInputValue[]): unknown },
  getFullStmt: () => { get(...args: SQLInputValue[]): unknown },
  maxMaterializedBytes = MAX_MATERIALIZED_BLOB_BYTES
): (offset: number, length: number) => Uint8Array {
  let calls = 0;
  let fullBlob: Uint8Array | null | undefined;
  return (offset: number, length: number): Uint8Array => {
    calls += 1;
    if (fullBlob === undefined && calls > SUBSTR_FALLBACK_CALL_THRESHOLD && size <= maxMaterializedBytes) {
      const row = getFullStmt().get(key) as { data?: Uint8Array | null } | undefined;
      fullBlob = row?.data instanceof Uint8Array ? row.data : null;
    }
    if (fullBlob) {
      return fullBlob.subarray(offset, offset + length);
    }
    return ((getSubstrStmt().get(offset + 1, length, key) as { chunk?: Uint8Array } | undefined)?.chunk) ?? new Uint8Array(0);
  };
}

/**
 * 将 Uint8Array 分离为可零拷贝转移给 postMessage transferList 的独立 ArrayBuffer 视图。
 */
export function detachBuf(
  u8: Uint8Array | null | undefined,
  transfers: Set<ArrayBuffer>
): Uint8Array | null {
  if (!u8 || u8.byteLength === 0) return null;
  if (u8.buffer instanceof ArrayBuffer && u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength) {
    transfers.add(u8.buffer);
    return u8;
  }
  const copy = Uint8Array.from(u8);
  if (copy.buffer instanceof ArrayBuffer) transfers.add(copy.buffer);
  return copy;
}

export function closeSqliteDatabase(db: { exec(sql: string): unknown; close(): unknown } | undefined): void {
  if (!db) return;
  try { db.exec('ROLLBACK;'); } catch {}
  try { db.close(); } catch {}
}
