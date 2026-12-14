import { DatabaseSync } from 'node:sqlite';
import { basename } from 'node:path';
import { bt } from '../i18n.js';
import { decodeVarint64, skipProtobufField } from '../protobuf.js';
import {
  projectProtobuf,
  GENERATION_PROJECTION,
  TURN_STEP_PROJECTION,
  USAGE_PROTO_LIMITS,
} from '../protobuf-projection.js';
import { parseStepMetadataBlob } from '../hud/step-parser.js';
import {
  MODEL_STEP_TYPE,
  NON_TOOL_STEP_TYPES,
  USER_INPUT_STEP_TYPE,
  type NormalizedTurnStep,
} from '../turn-task.js';
import {
  USAGE_MAX_MATERIALIZED_BLOB_BYTES,
  createSqlBlobChunkReader,
  detachBuf,
} from './blob-reader.js';
import { readForkParentMetadata } from './fork-metadata.js';
import {
  EXACT_UUID_RE,
  type UsageGenSqlRow,
  type UsageStepSqlRow,
  type UsageWorkerScanRequest,
  type UsageWorkerScanResult,
  type UsageWorkerScanRow,
} from './types.js';

function hasValidStartedAtField4(startBuf: Uint8Array, maxValidSec: number): boolean {
  const cStart = { pos: 0 };
  while (cStart.pos < startBuf.length) {
    let tagNum: number;
    try {
      tagNum = Number(decodeVarint64(startBuf, cStart));
    } catch {
      return false;
    }
    if (!tagNum) break;
    const fn = tagNum >>> 3;
    const wt = tagNum & 0x07;
    if (wt === 2 && fn === 4) {
      let len: number;
      try {
        len = Number(decodeVarint64(startBuf, cStart));
      } catch {
        return false;
      }
      if (!Number.isSafeInteger(len) || len <= 0 || cStart.pos + len > startBuf.length) return false;
      const tsBuf = startBuf.subarray(cStart.pos, cStart.pos + len);
      cStart.pos += len;
      const cTs = { pos: 0 };
      while (cTs.pos < tsBuf.length) {
        let tsTag: number;
        try {
          tsTag = Number(decodeVarint64(tsBuf, cTs));
        } catch {
          break;
        }
        if (!tsTag) break;
        if ((tsTag & 0x07) === 0 && (tsTag >>> 3) === 1) {
          try {
            const sec = Number(decodeVarint64(tsBuf, cTs));
            if (Number.isFinite(sec) && sec >= 946_684_800 && sec <= maxValidSec) return true;
          } catch {
            break;
          }
        } else if (!skipProtobufField(tsBuf, cTs, tsTag & 0x07)) {
          break;
        }
      }
    } else if (!skipProtobufField(startBuf, cStart, wt)) {
      break;
    }
  }
  return false;
}

function hasChatStartTimestamp(modelBuf: Uint8Array, maxValidSec: number): boolean {
  const cursor = { pos: 0 };
  while (cursor.pos < modelBuf.length) {
    let tagNum: number;
    try {
      tagNum = Number(decodeVarint64(modelBuf, cursor));
    } catch {
      return false;
    }
    if (!tagNum) break;
    const fn = tagNum >>> 3;
    const wt = tagNum & 0x07;
    if (wt === 2) {
      let len: number;
      try {
        len = Number(decodeVarint64(modelBuf, cursor));
      } catch {
        return false;
      }
      if (!Number.isSafeInteger(len) || len < 0 || cursor.pos + len > modelBuf.length) return false;
      const slice = modelBuf.subarray(cursor.pos, cursor.pos + len);
      cursor.pos += len;
      if (fn === 9 && hasValidStartedAtField4(slice, maxValidSec)) return true;
    } else if (!skipProtobufField(modelBuf, cursor, wt)) {
      return false;
    }
  }
  return false;
}

export function hasInlineGenerationTimestamp(buf: Uint8Array, maxValidSec = Math.floor(Date.now() / 1000) + 86400): boolean {
  if (!buf || buf.byteLength < 6) return false;
  const cursor = { pos: 0 };
  while (cursor.pos < buf.length) {
    const rawTag = decodeVarint64(buf, cursor);
    if (rawTag === 0n || rawTag > 0xffffffffn) break;
    const tagNum = Number(rawTag);
    const fn = tagNum >>> 3;
    const wt = tagNum & 0x07;
    if (fn < 1) break;
    if (wt === 2) {
      const rawLen = decodeVarint64(buf, cursor);
      if (rawLen > BigInt(buf.length - cursor.pos)) return false;
      const len = Number(rawLen);
      const slice = buf.subarray(cursor.pos, cursor.pos + len);
      cursor.pos += len;
      if (fn === 1 && hasChatStartTimestamp(slice, maxValidSec)) return true;
    } else if (!skipProtobufField(buf, cursor, wt)) {
      return false;
    }
  }
  return false;
}

export function executeUsageScan(req: UsageWorkerScanRequest): { result: UsageWorkerScanResult; transfers: ArrayBuffer[] } {
  const inlineLimit = req.inlineBlobLimitBytes ?? 262_144;
  const maxDirectBlob = 16_777_216;
  const db = new DatabaseSync(req.dbPath, { readOnly: true });
  const transfers = new Set<ArrayBuffer>();
  const detach = (u8: Uint8Array | null | undefined): Uint8Array | null => detachBuf(u8, transfers);

  let inReadTx = false;
  const endReadTx = () => {
    if (!inReadTx) return;
    inReadTx = false;
    try { db.exec('ROLLBACK;'); } catch {}
  };

  try {
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 250;');
    const dataVersionBefore = Number((db.prepare('PRAGMA data_version').get() as { data_version?: unknown } | undefined)?.data_version);
    db.exec('BEGIN;');
    inReadTx = true;
    const baseNameHint = basename(req.dbPath, '.db').toLowerCase();
    const forkMeta = readForkParentMetadata(
      db,
      EXACT_UUID_RE.test(baseNameHint) ? baseNameHint : undefined
    );
    const forkMetaFields = {
      ...(forkMeta.trajectoryId !== undefined ? { trajectoryId: forkMeta.trajectoryId } : {}),
      ...(forkMeta.cascadeId !== undefined ? { cascadeId: forkMeta.cascadeId } : {}),
      ...(forkMeta.trajectoryType !== undefined ? { trajectoryType: forkMeta.trajectoryType } : {}),
      ...(forkMeta.forkStepIndex !== undefined ? { forkStepIndex: forkMeta.forkStepIndex } : {}),
      ...(forkMeta.forkParentCascadeId !== undefined ? { forkParentCascadeId: forkMeta.forkParentCascadeId } : {}),
    };

    const rowCount = Number(
      (db.prepare('SELECT COUNT(*) AS count FROM gen_metadata WHERE data IS NOT NULL;').get() as { count?: unknown } | undefined)?.count ?? 0
    );

    if (rowCount > 50_000) {
      return {
        result: {
          ok: true,
          countExceeded: rowCount,
          ...forkMetaFields,
          genRows: [],
          stepSchemaOk: true,
          stepRows: [],
        },
        transfers: [],
      };
    }

    if (rowCount === 0) {
      endReadTx();
      const dataVersionAfterEmpty = Number((db.prepare('PRAGMA data_version').get() as { data_version?: unknown } | undefined)?.data_version);
      if (dataVersionBefore !== dataVersionAfterEmpty) {
        return {
          result: {
            ok: false,
            changedDuringRead: true,
            error: bt('sqlite.err.changed_during_read'),
            genRows: [],
            stepSchemaOk: true,
            stepRows: [],
          },
          transfers: [],
        };
      }
      return {
        result: {
          ok: true,
          ...forkMetaFields,
          genRows: [],
          stepSchemaOk: true,
          stepRows: [],
        },
        transfers: [],
      };
    }

    const genRows: UsageWorkerScanRow[] = [];
    let mayNeedSteps = false;
    const maxValidSec = Math.floor(Date.now() / 1000) + 86400;
    const inlineStmt = db.prepare(
      `SELECT idx, length(data) AS size, CASE WHEN length(data) <= ${inlineLimit} THEN data ELSE NULL END AS data_blob FROM gen_metadata WHERE data IS NOT NULL ORDER BY idx;`
    );
    let chunkStmt: ReturnType<DatabaseSync['prepare']> | undefined;
    let fullRowStmt: ReturnType<DatabaseSync['prepare']> | undefined;

    for (const raw of inlineStmt.iterate() as Iterable<UsageGenSqlRow>) {
      const idx = Number(raw.idx);
      const size = Number(raw.size ?? 0);
      if (!Number.isSafeInteger(idx)) {
        throw new Error(bt('scanner.err.unsupported_row_index'));
      }
      if (size <= inlineLimit) {
        const rawBlob = raw.data_blob;
        if (rawBlob && size > 16_384) {
          try {
            const projected = projectProtobuf(
              rawBlob.byteLength,
              (offset, length) => rawBlob.subarray(offset, offset + length),
              GENERATION_PROJECTION,
              USAGE_PROTO_LIMITS
            );
            const detached = detach(projected.data);
            if (!mayNeedSteps && (!detached || !hasInlineGenerationTimestamp(detached, maxValidSec))) {
              mayNeedSteps = true;
            }
            genRows.push({ idx, size, data_blob: detached, projected: true });
            continue;
          } catch {
            // 就地投影失败时回退原始内联 BLOB
          }
        }
        const detached = detach(rawBlob);
        if (!mayNeedSteps && (!detached || !hasInlineGenerationTimestamp(detached, maxValidSec))) {
          mayNeedSteps = true;
        }
        genRows.push({ idx, size, data_blob: detached });
        continue;
      }
      try {
        const projected = projectProtobuf(
          size,
          createSqlBlobChunkReader(
            size,
            idx,
            () => (chunkStmt ??= db.prepare('SELECT substr(data, ?, ?) AS chunk FROM gen_metadata WHERE idx = ?')),
            () => (fullRowStmt ??= db.prepare('SELECT data AS data FROM gen_metadata WHERE idx = ?')),
            USAGE_MAX_MATERIALIZED_BLOB_BYTES
          ),
          GENERATION_PROJECTION,
          USAGE_PROTO_LIMITS
        );
        const detached = detach(projected.data);
        if (!mayNeedSteps && (!detached || !hasInlineGenerationTimestamp(detached, maxValidSec))) {
          mayNeedSteps = true;
        }
        genRows.push({ idx, size, data_blob: detached, projected: true });
      } catch {
        if (size <= maxDirectBlob) {
          fullRowStmt ??= db.prepare('SELECT data AS data FROM gen_metadata WHERE idx = ?');
          const full = fullRowStmt.get(idx) as { data?: Uint8Array } | undefined;
          const detached = detach(full?.data);
          if (!mayNeedSteps && (!detached || !hasInlineGenerationTimestamp(detached, maxValidSec))) {
            mayNeedSteps = true;
          }
          genRows.push({ idx, size, data_blob: detached });
        } else {
          mayNeedSteps = true;
          genRows.push({ idx, size, data_blob: null });
        }
      }
    }

    let stepSchemaOk = true;
    let stepError: string | undefined;
    const stepRows: UsageWorkerScanRow[] = [];
    const turnSteps: NormalizedTurnStep[] = [];

    if (mayNeedSteps || genRows.length > 0) {
      try {
        const hasStepsTable = Boolean(
          db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'steps' LIMIT 1;").get()
        );
        if (!hasStepsTable) {
          if (mayNeedSteps) {
            stepSchemaOk = false;
            stepError = bt('scanner.err.missing_timestamp_schema');
          }
        } else {
          const stepCols = db.prepare('PRAGMA table_info(steps);').all() as Array<{ name?: unknown }>;
          const colSet = new Set(stepCols.map(c => String(c.name ?? '')));
          if (!['idx', 'metadata', 'step_type'].every(col => colSet.has(col))) {
            if (mayNeedSteps) {
              stepSchemaOk = false;
              stepError = bt('scanner.err.missing_timestamp_schema');
            }
          } else {
            const hasStatusCol = colSet.has('status');
            const statusExpr = hasStatusCol ? 'status' : '3 AS status';
            const stepStmt = db.prepare(
              `SELECT idx, step_type, ${statusExpr}, COALESCE(length(metadata), 0) AS size, CASE WHEN step_type != ${USER_INPUT_STEP_TYPE} AND length(metadata) <= ${inlineLimit} THEN metadata ELSE NULL END AS data_blob FROM steps ORDER BY idx;`
            );
            let stepChunkStmt: ReturnType<DatabaseSync['prepare']> | undefined;
            let stepFullStmt: ReturnType<DatabaseSync['prepare']> | undefined;
            const loadStepMetadata = (
              idx: number,
              size: number,
              inlineBlob: Uint8Array | null | undefined,
              projection: typeof TURN_STEP_PROJECTION
            ): { buf: Uint8Array | null; projected: boolean } => {
              if (size <= 0) return { buf: null, projected: false };
              if (size <= inlineLimit) {
                return { buf: inlineBlob ?? null, projected: false };
              }
              try {
                const projected = projectProtobuf(
                  size,
                  createSqlBlobChunkReader(
                    size,
                    idx,
                    () => (stepChunkStmt ??= db.prepare('SELECT substr(metadata, ?, ?) AS chunk FROM steps WHERE idx = ?')),
                    () => (stepFullStmt ??= db.prepare('SELECT metadata AS data FROM steps WHERE idx = ?')),
                    USAGE_MAX_MATERIALIZED_BLOB_BYTES
                  ),
                  projection,
                  USAGE_PROTO_LIMITS
                );
                return { buf: projected.data, projected: true };
              } catch {
                if (size <= maxDirectBlob) {
                  stepFullStmt ??= db.prepare('SELECT metadata AS data FROM steps WHERE idx = ?');
                  const full = stepFullStmt.get(idx) as { data?: Uint8Array } | undefined;
                  return { buf: full?.data ?? null, projected: false };
                }
                return { buf: null, projected: false };
              }
            };

            for (const sraw of stepStmt.iterate() as Iterable<UsageStepSqlRow>) {
              const idx = Number(sraw.idx);
              const stepType = Number(sraw.step_type ?? 0);
              const status = Number(sraw.status ?? 3);
              const size = Number(sraw.size ?? 0);
              if (!Number.isSafeInteger(idx)) {
                throw new Error(bt('scanner.err.unsupported_row_index'));
              }
              if (stepType === USER_INPUT_STEP_TYPE) {
                turnSteps.push({ idx, stepType, status, startSec: null, endSec: null });
                continue;
              }
              if (stepType === MODEL_STEP_TYPE) {
                if (size <= 0) {
                  turnSteps.push({ idx, stepType, status, startSec: null, endSec: null });
                  continue;
                }
                const { buf, projected } = loadStepMetadata(
                  idx,
                  size,
                  sraw.data_blob,
                  TURN_STEP_PROJECTION
                );
                if (buf && buf.byteLength > 0) {
                  try {
                    const parsed = parseStepMetadataBlob(idx, stepType, status, buf);
                    turnSteps.push({
                      idx,
                      stepType,
                      status,
                      startSec: parsed.startTimeSeconds,
                      endSec: parsed.endTimeSeconds,
                      ...(parsed.executionId ? { executionId: parsed.executionId } : {}),
                    });
                  } catch {
                    turnSteps.push({ idx, stepType, status, startSec: null, endSec: null });
                  }
                } else {
                  turnSteps.push({ idx, stepType, status, startSec: null, endSec: null });
                }
                if (mayNeedSteps) {
                  if (buf) {
                    stepRows.push({
                      idx,
                      size,
                      data_blob: detach(buf),
                      ...(projected ? { projected: true } : {}),
                    });
                  } else {
                    stepRows.push({ idx, size, data_blob: null });
                  }
                }
                continue;
              }
              if (!NON_TOOL_STEP_TYPES.has(stepType)) {
                const { buf } = loadStepMetadata(
                  idx,
                  size,
                  sraw.data_blob,
                  TURN_STEP_PROJECTION
                );
                if (buf && buf.byteLength > 0) {
                  try {
                    const parsed = parseStepMetadataBlob(idx, stepType, status, buf);
                    turnSteps.push({
                      idx,
                      stepType,
                      status,
                      startSec: parsed.startTimeSeconds,
                      endSec: parsed.endTimeSeconds,
                      ...(parsed.toolCallName ? { toolCallName: parsed.toolCallName } : {}),
                      ...(parsed.executionId ? { executionId: parsed.executionId } : {}),
                    });
                  } catch {
                    turnSteps.push({ idx, stepType, status, startSec: null, endSec: null });
                  }
                } else {
                  turnSteps.push({ idx, stepType, status, startSec: null, endSec: null });
                }
              }
            }
          }
        }
      } catch (err) {
        if (mayNeedSteps) {
          stepSchemaOk = false;
          stepError = (err as Error).message;
        }
      }
    }

    endReadTx();
    const dataVersionAfter = Number((db.prepare('PRAGMA data_version').get() as { data_version?: unknown } | undefined)?.data_version);
    if (dataVersionBefore !== dataVersionAfter) {
      return {
        result: {
          ok: false,
          changedDuringRead: true,
          error: bt('sqlite.err.changed_during_read'),
          genRows: [],
          stepSchemaOk: true,
          stepRows: [],
        },
        transfers: [],
      };
    }

    return {
      result: {
        ok: true,
        ...forkMetaFields,
        genRows,
        stepSchemaOk,
        stepError,
        stepRows,
        ...(turnSteps.length > 0 ? { turnSteps } : {}),
      },
      transfers: [...transfers],
    };
  } finally {
    endReadTx();
    try {
      db.close();
    } catch {}
  }
}
