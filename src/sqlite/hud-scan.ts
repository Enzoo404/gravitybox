import { DatabaseSync } from 'node:sqlite';
import { createHash, type Hash } from 'node:crypto';
import { basename } from 'node:path';
import {
  projectProtobuf,
  HUD_GEN_PROTO_LIMITS,
  HUD_STEP_METADATA_PROJECTION,
  HUD_STEP_METADATA_MINIMAL_PROJECTION,
  HUD_STEP_RENDER_INFO_PROJECTION,
  HUD_GEN_METADATA_PROJECTION,
  HUD_EXECUTOR_METADATA_PROJECTION,
} from '../protobuf-projection.js';
import { createSqlBlobChunkReader, detachBuf } from './blob-reader.js';
import { readForkParentMetadata } from './fork-metadata.js';
import {
  EXACT_UUID_RE,
  type HudWorkerRawStepRow,
  type HudWorkerScanRequest,
  type HudWorkerScanResult,
  type RawGenMetaSqlRow,
  type RawHudStepSqlRow,
} from './types.js';

const HUD_EXECUTOR_HISTORY_MAX_ROWS = 512;
const TERMINAL_STEP_STATUSES = new Set([3, 5]);
const MAX_PROJECTED_GEN_CACHE_ENTRIES = 128;
const PREFIX_SAMPLE_BYTES = 64;
const PREFIX_MID_MIN_BYTES = PREFIX_SAMPLE_BYTES * 2;
const projectedGenBlobCache = new Map<string, Uint8Array | null>();

interface HudStepSampledSqlRow extends RawHudStepSqlRow {
  metadata_mid?: Uint8Array | null;
  data_len?: number | bigint | null;
  data_head?: Uint8Array | null;
  data_mid?: Uint8Array | null;
  data_tail?: Uint8Array | null;
  render_info_fp_len?: number | bigint | null;
  render_info_mid?: Uint8Array | null;
  step_payload_len?: number | bigint | null;
  step_payload_head?: Uint8Array | null;
  step_payload_mid?: Uint8Array | null;
  step_payload_tail?: Uint8Array | null;
}

interface GenMetaSampledSqlRow extends RawGenMetaSqlRow {
  dataMid?: Uint8Array | null;
}

function buildSampledBlobColsSql(col: string, aliasPrefix: string, guardCond: string): string {
  const condPrefix = guardCond ? `(${guardCond}) AND ` : '';
  return [
    `CASE WHEN ${condPrefix}length(${col}) > 0 THEN substr(${col}, 1, ${PREFIX_SAMPLE_BYTES}) ELSE NULL END AS ${aliasPrefix}_head`,
    `CASE WHEN ${condPrefix}length(${col}) > ${PREFIX_MID_MIN_BYTES} THEN substr(${col}, (length(${col}) / 2) + 1, ${PREFIX_SAMPLE_BYTES}) ELSE NULL END AS ${aliasPrefix}_mid`,
    `CASE WHEN ${condPrefix}length(${col}) > ${PREFIX_SAMPLE_BYTES} THEN substr(${col}, -${PREFIX_SAMPLE_BYTES}, ${PREFIX_SAMPLE_BYTES}) ELSE NULL END AS ${aliasPrefix}_tail`,
  ].join(', ');
}

function updateBlobFingerprint(
  hash: Hash,
  blobLen: number,
  inlineBuf?: Uint8Array | null,
  sampleHead?: Uint8Array | null,
  sampleMid?: Uint8Array | null,
  sampleTail?: Uint8Array | null,
): void {
  const len = Number.isFinite(blobLen) && blobLen > 0 ? Math.trunc(blobLen) : 0;
  hash.update(`${len}:`);
  if (len <= 0) return;
  if (inlineBuf instanceof Uint8Array && inlineBuf.byteLength === len) {
    hash.update(inlineBuf.subarray(0, Math.min(len, PREFIX_SAMPLE_BYTES)));
    if (len > PREFIX_MID_MIN_BYTES) {
      hash.update('|');
      const midOffset = Math.floor(len / 2);
      hash.update(inlineBuf.subarray(midOffset, Math.min(len, midOffset + PREFIX_SAMPLE_BYTES)));
    }
    if (len > PREFIX_SAMPLE_BYTES) {
      hash.update('|');
      hash.update(inlineBuf.subarray(len - PREFIX_SAMPLE_BYTES));
    }
    return;
  }
  if (sampleHead && sampleHead.byteLength > 0) hash.update(sampleHead);
  if (len > PREFIX_MID_MIN_BYTES) {
    hash.update('|');
    if (sampleMid && sampleMid.byteLength > 0) hash.update(sampleMid);
  }
  if (len > PREFIX_SAMPLE_BYTES) {
    hash.update('|');
    if (sampleTail && sampleTail.byteLength > 0) hash.update(sampleTail);
  }
}

function getCachedProjectedGenBlob(cacheKey: string): Uint8Array | null | undefined {
  if (!projectedGenBlobCache.has(cacheKey)) return undefined;
  const val = projectedGenBlobCache.get(cacheKey)!;
  projectedGenBlobCache.delete(cacheKey);
  projectedGenBlobCache.set(cacheKey, val);
  return val;
}

function setCachedProjectedGenBlob(cacheKey: string, value: Uint8Array | null): void {
  if (projectedGenBlobCache.has(cacheKey)) {
    projectedGenBlobCache.delete(cacheKey);
  }
  projectedGenBlobCache.set(cacheKey, value);
  while (projectedGenBlobCache.size > MAX_PROJECTED_GEN_CACHE_ENTRIES) {
    const oldest = projectedGenBlobCache.keys().next().value;
    if (oldest === undefined) break;
    projectedGenBlobCache.delete(oldest);
  }
}

function hashRawStepRow(hash: Hash, r: HudStepSampledSqlRow): void {
  hash.update(`${r.idx}:${r.step_type}:${r.status}:`);
  updateBlobFingerprint(hash, Number(r.metadata_len ?? 0), r.metadata, r.metadata_head, r.metadata_mid, r.metadata_tail);
  hash.update(':');
  updateBlobFingerprint(hash, Number(r.data_len ?? r.data?.byteLength ?? 0), r.data, r.data_head, r.data_mid, r.data_tail);
  hash.update(':');
  updateBlobFingerprint(hash, Number(r.render_info_fp_len ?? r.render_info_len ?? r.render_info?.byteLength ?? 0), r.render_info, r.render_info_head, r.render_info_mid, r.render_info_tail);
  hash.update(':');
  updateBlobFingerprint(hash, Number(r.step_payload_len ?? r.step_payload?.byteLength ?? 0), r.step_payload, r.step_payload_head, r.step_payload_mid, r.step_payload_tail);
  hash.update('\n');
}

function hashRawGenRow(hash: Hash, r: GenMetaSampledSqlRow, allowInline = true): void {
  hash.update(`${Number(r.idx)}:`);
  updateBlobFingerprint(hash, Number(r.dataLen ?? 0), allowInline ? r.inlineData : null, r.dataHead, r.dataMid, r.dataTail);
  hash.update('\n');
}

export function executeHudScan(req: HudWorkerScanRequest): { result: HudWorkerScanResult; transfers: ArrayBuffer[] } {
  const inlineLimit = req.inlineBlobLimitBytes || 65_536;
  const db = new DatabaseSync(req.dbPath, { readOnly: true });
  const transfers = new Set<ArrayBuffer>();
  const detach = (u8: Uint8Array | null | undefined): Uint8Array | null => detachBuf(u8, transfers);

  try {
    // 单语句自动提交 (Auto-Commit)，严禁长事务 BEGIN，确保宿主 wal_checkpoint 零阻塞
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 800;');

    let hasDataColumn = req.knownColumns?.hasDataColumn;
    let hasRenderInfoColumn = req.knownColumns?.hasRenderInfoColumn;
    let hasStepPayloadColumn = req.knownColumns?.hasStepPayloadColumn;
    if (
      hasDataColumn === undefined ||
      hasRenderInfoColumn === undefined ||
      hasStepPayloadColumn === undefined
    ) {
      try {
        const cols = db.prepare('PRAGMA table_info(steps)').all() as Array<{ name?: string }>;
        const colSet = new Set(cols.map(c => String(c.name ?? '')));
        hasDataColumn = colSet.has('data');
        hasRenderInfoColumn = colSet.has('render_info');
        hasStepPayloadColumn = colSet.has('step_payload');
      } catch {
        hasDataColumn = false;
        hasRenderInfoColumn = false;
        hasStepPayloadColumn = false;
      }
    }

    let hasTrajectoryMeta = false;
    let hasParentMetadataBlob = false;
    let parentMetaReadError = false;
    let parentMetaUnchanged = false;
    let parentMetaDigest = '';
    let trajectoryId = req.cachedTrajectoryId;
    const metaBlobProjectedSlices: Uint8Array[] = [];

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('trajectory_meta', 'trajectory_metadata_blob', 'gen_metadata', 'executor_metadata')")
      .all() as Array<{ name?: string }>;
    const tableSet = new Set(tables.map(t => String(t.name ?? '')));
    hasTrajectoryMeta = tableSet.has('trajectory_meta');
    const hasGenTable = tableSet.has('gen_metadata');
    const hasExecutorMetaTable = tableSet.has('executor_metadata');
    const baseNameHint = basename(req.dbPath, '.db').toLowerCase();
    const selfCascadeIdHint =
      req.selfCascadeIdHint?.trim().toLowerCase() ||
      (EXACT_UUID_RE.test(baseNameHint) ? baseNameHint : undefined);
    const forkMeta = readForkParentMetadata(db, selfCascadeIdHint);
    if (!trajectoryId && forkMeta.trajectoryId) {
      trajectoryId = forkMeta.trajectoryId;
    }

    if (tableSet.has('trajectory_metadata_blob')) {
      try {
        const tmbRows = db
          .prepare(
            `SELECT id, length(data) AS size, CASE WHEN length(data) <= ${inlineLimit} THEN data ELSE NULL END AS inlineData FROM trajectory_metadata_blob WHERE data IS NOT NULL ORDER BY id ASC LIMIT 4`
          )
          .all() as Array<{ id: string; size: number; inlineData: Uint8Array | null }>;
        if (tmbRows.length > 0) {
          hasParentMetadataBlob = true;
          let allInline = true;
          const pmHash = createHash('sha256');
          for (const r of tmbRows) {
            const sz = Number(r.size ?? 0);
            pmHash.update(`${r.id}:${sz}:`);
            if (r.inlineData && sz <= inlineLimit) {
              if (r.inlineData.byteLength > 0) pmHash.update(r.inlineData);
            } else if (sz > 0) {
              allInline = false;
            }
            pmHash.update('\n');
          }
          if (allInline) {
            parentMetaDigest = pmHash.digest('hex');
          }
          if (allInline && req.prevParentMetaDigest && parentMetaDigest === req.prevParentMetaDigest) {
            parentMetaUnchanged = true;
          } else {
            let chunkStmt: ReturnType<DatabaseSync['prepare']> | undefined;
            let fullStmt: ReturnType<DatabaseSync['prepare']> | undefined;
            for (const r of tmbRows) {
              const sz = Number(r.size ?? 0);
              const inlineBuf = r.inlineData && sz <= inlineLimit ? r.inlineData : null;
              const readChunk = inlineBuf
                ? (offset: number, length: number) => inlineBuf.subarray(offset, offset + length)
                : createSqlBlobChunkReader(
                    sz,
                    r.id,
                    () => (chunkStmt ??= db.prepare('SELECT substr(data, ?, ?) AS chunk FROM trajectory_metadata_blob WHERE id = ?')),
                    () => (fullStmt ??= db.prepare('SELECT data AS data FROM trajectory_metadata_blob WHERE id = ?'))
                  );
              const projected = projectProtobuf(sz, readChunk, { 5: true, 6: true }, HUD_GEN_PROTO_LIMITS);
              const slice = detach(projected.data);
              if (slice) metaBlobProjectedSlices.push(slice);
            }
          }
        }
      } catch {
        parentMetaReadError = true;
      }
    }

    const riFpCond = `step_type IN (85, 127, 132) OR (step_type NOT IN (14, 15, 23, 85, 101, 127, 132) AND length(metadata) > ${inlineLimit})`;
    const buildStepColumns = (prefixOnly: boolean) => {
      const cols = ['idx', 'step_type', 'status'];
      if (!prefixOnly) {
        cols.push(`CASE WHEN step_type != 101 AND length(metadata) <= ${inlineLimit} THEN metadata ELSE NULL END AS metadata`);
      }
      cols.push(
        'CASE WHEN step_type != 101 THEN COALESCE(length(metadata), 0) ELSE 0 END AS metadata_len',
        buildSampledBlobColsSql('metadata', 'metadata', prefixOnly ? 'step_type != 101' : `step_type != 101 AND length(metadata) > ${inlineLimit}`),
      );
      if (hasDataColumn) {
        if (!prefixOnly) {
          cols.push(`CASE WHEN step_type IN (85, 127, 132) THEN substr(data, 1, ${inlineLimit}) ELSE NULL END AS data`);
        }
        cols.push(
          'CASE WHEN step_type IN (85, 127, 132) THEN COALESCE(length(data), 0) ELSE 0 END AS data_len',
          buildSampledBlobColsSql('data', 'data', prefixOnly ? 'step_type IN (85, 127, 132)' : `step_type IN (85, 127, 132) AND length(data) > ${inlineLimit}`),
        );
      }
      if (hasRenderInfoColumn) {
        if (!prefixOnly) {
          cols.push(
            `CASE WHEN step_type IN (85, 127, 132) AND length(render_info) <= ${inlineLimit} THEN render_info WHEN step_type NOT IN (14, 15, 23, 85, 101, 127, 132) AND length(metadata) > ${inlineLimit} THEN substr(render_info, 1, 16384) ELSE NULL END AS render_info`,
            'CASE WHEN step_type IN (85, 127, 132) THEN COALESCE(length(render_info), 0) ELSE 0 END AS render_info_len',
          );
        }
        const riSampleCond = prefixOnly
          ? riFpCond
          : `(step_type IN (85, 127, 132) AND length(render_info) > ${inlineLimit}) OR (step_type NOT IN (14, 15, 23, 85, 101, 127, 132) AND length(metadata) > ${inlineLimit} AND length(render_info) > 16384)`;
        cols.push(
          `CASE WHEN ${riFpCond} THEN COALESCE(length(render_info), 0) ELSE 0 END AS render_info_fp_len`,
          buildSampledBlobColsSql('render_info', 'render_info', riSampleCond),
        );
      }
      if (hasStepPayloadColumn) {
        if (!prefixOnly) {
          cols.push(`CASE WHEN step_type IN (85, 127, 132) THEN substr(step_payload, 1, ${inlineLimit}) ELSE NULL END AS step_payload`);
        }
        cols.push(
          'CASE WHEN step_type IN (85, 127, 132) THEN COALESCE(length(step_payload), 0) ELSE 0 END AS step_payload_len',
          buildSampledBlobColsSql('step_payload', 'step_payload', prefixOnly ? 'step_type IN (85, 127, 132)' : `step_type IN (85, 127, 132) AND length(step_payload) > ${inlineLimit}`),
        );
      }
      return cols.join(', ');
    };

    const stepPrefixColumnsSql = buildStepColumns(true);
    const stepColumnsSql = buildStepColumns(false);
    let projectStepMetaStmt: ReturnType<DatabaseSync['prepare']> | undefined;
    let projectStepMetaFullStmt: ReturnType<DatabaseSync['prepare']> | undefined;
    let projectRenderInfoStmt: ReturnType<DatabaseSync['prepare']> | undefined;
    let projectRenderInfoFullStmt: ReturnType<DatabaseSync['prepare']> | undefined;
    const canIncludeStepInPrefix = (row: RawHudStepSqlRow | null | undefined): boolean => {
      if (!row) return false;
      const st = Number(row.status);
      return TERMINAL_STEP_STATUSES.has(st);
    };
    const normalizeRawStep = (row: RawHudStepSqlRow): HudWorkerRawStepRow => {
      const idx = Number(row.idx);
      const metadataLen = Number(row.metadata_len ?? 0);
      let effectiveMeta: Uint8Array | null = row.metadata && row.metadata.byteLength > 0 ? detach(row.metadata) : null;
      if (!effectiveMeta && Number.isSafeInteger(metadataLen) && metadataLen > inlineLimit) {
        const readMetaChunk = createSqlBlobChunkReader(
          metadataLen,
          idx,
          () => (projectStepMetaStmt ??= db.prepare('SELECT substr(metadata, ?, ?) AS chunk FROM steps WHERE idx = ?')),
          () => (projectStepMetaFullStmt ??= db.prepare('SELECT metadata AS data FROM steps WHERE idx = ?'))
        );
        try {
          const projected = projectProtobuf(
            metadataLen,
            readMetaChunk,
            HUD_STEP_METADATA_PROJECTION,
            HUD_GEN_PROTO_LIMITS
          );
          effectiveMeta = detach(projected.data);
        } catch {
          try {
            const minimal = projectProtobuf(
              metadataLen,
              readMetaChunk,
              HUD_STEP_METADATA_MINIMAL_PROJECTION,
              HUD_GEN_PROTO_LIMITS
            );
            effectiveMeta = detach(minimal.data);
          } catch {
            // 单步超大/损坏元数据就地降级，保留 idx/step_type/status 避免整库扫描回退
            effectiveMeta = null;
          }
        }
      }
      const renderInfoLen = Number(row.render_info_len ?? 0);
      let effectiveRenderInfo: Uint8Array | null =
        row.render_info && row.render_info.byteLength > 0 ? detach(row.render_info) : null;
      if (!effectiveRenderInfo && Number.isSafeInteger(renderInfoLen) && renderInfoLen > inlineLimit) {
        try {
          const projectedRenderInfo = projectProtobuf(
            renderInfoLen,
            createSqlBlobChunkReader(
              renderInfoLen,
              idx,
              () => (projectRenderInfoStmt ??= db.prepare('SELECT substr(render_info, ?, ?) AS chunk FROM steps WHERE idx = ?')),
              () => (projectRenderInfoFullStmt ??= db.prepare('SELECT render_info AS data FROM steps WHERE idx = ?'))
            ),
            HUD_STEP_RENDER_INFO_PROJECTION,
            HUD_GEN_PROTO_LIMITS
          );
          effectiveRenderInfo = detach(projectedRenderInfo.data);
        } catch {
          projectRenderInfoStmt ??= db.prepare('SELECT substr(render_info, ?, ?) AS chunk FROM steps WHERE idx = ?');
          effectiveRenderInfo = detach(
            (projectRenderInfoStmt.get(1, inlineLimit, idx) as { chunk?: Uint8Array } | undefined)?.chunk ?? null
          );
        }
      }
      return {
        idx,
        step_type: Number(row.step_type),
        status: Number(row.status),
        metadata: effectiveMeta,
        metadata_len: metadataLen,
        data: detach(row.data),
        render_info: effectiveRenderInfo,
        render_info_len: renderInfoLen,
        step_payload: detach(row.step_payload),
      };
    };

    let stepsMode: 'full' | 'append' = 'full';
    let stepPrefixCutoffIdx = -1;
    let stepPrefixDigest = '';
    let maxIdx = -1;
    const appendedSteps: HudWorkerRawStepRow[] = [];

    if (
      req.prevStepPrefixCutoffIdx !== undefined &&
      req.prevStepPrefixCutoffIdx >= 0 &&
      req.prevStepPrefixDigest
    ) {
      const prefixHasher = createHash('sha256');
      let prefixRowCount = 0;
      let prefixMaxIdx = -1;
      let prefixAllInline = true;
      for (const r of db
        .prepare(`SELECT ${stepPrefixColumnsSql} FROM steps WHERE idx < ? ORDER BY idx ASC`)
        .iterate(req.prevStepPrefixCutoffIdx) as Iterable<HudStepSampledSqlRow>) {
        if (!canIncludeStepInPrefix(r)) {
          prefixAllInline = false;
          break;
        }
        hashRawStepRow(prefixHasher, r);
        prefixRowCount++;
        prefixMaxIdx = Number(r.idx);
      }
      if (
        prefixAllInline &&
        prefixRowCount > 0 &&
        prefixHasher.copy().digest('hex') === req.prevStepPrefixDigest
      ) {
        stepsMode = 'append';
        const tailRows = db
          .prepare(`SELECT ${stepColumnsSql} FROM steps WHERE idx >= ? ORDER BY idx ASC`)
          .all(req.prevStepPrefixCutoffIdx) as unknown as HudStepSampledSqlRow[];
        maxIdx = tailRows.length > 0 ? Number(tailRows[tailRows.length - 1]!.idx) : prefixMaxIdx;
        let advanceCount = 0;
        while (advanceCount < tailRows.length - 2 && canIncludeStepInPrefix(tailRows[advanceCount])) {
          hashRawStepRow(prefixHasher, tailRows[advanceCount]!);
          advanceCount++;
        }
        if (advanceCount > 0) {
          stepPrefixCutoffIdx = Number(tailRows[advanceCount]!.idx);
          stepPrefixDigest = prefixHasher.digest('hex');
        } else {
          stepPrefixCutoffIdx = req.prevStepPrefixCutoffIdx;
          stepPrefixDigest = req.prevStepPrefixDigest;
        }
        for (const r of tailRows) {
          appendedSteps.push(normalizeRawStep(r));
        }
      }
    }

    if (stepsMode === 'full') {
      const rows = db
        .prepare(`SELECT ${stepColumnsSql} FROM steps ORDER BY idx ASC`)
        .all() as unknown as Array<HudStepSampledSqlRow | null>;
      maxIdx = rows.length > 0 ? Number(rows[rows.length - 1]!.idx) : -1;
      let prefixEnd = 0;
      const prefixHasher = createHash('sha256');
      while (prefixEnd < rows.length - 2 && canIncludeStepInPrefix(rows[prefixEnd])) {
        hashRawStepRow(prefixHasher, rows[prefixEnd]!);
        prefixEnd++;
      }
      if (prefixEnd > 0) {
        stepPrefixCutoffIdx = Number(rows[prefixEnd]!.idx);
        stepPrefixDigest = prefixHasher.digest('hex');
      }
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        rows[i] = null;
        if (r) appendedSteps.push(normalizeRawStep(r));
      }
      rows.length = 0;
    }

    const genColsSql = [
      'idx',
      'length(data) AS dataLen',
      `CASE WHEN length(data) <= ${inlineLimit} THEN data ELSE NULL END AS inlineData`,
      `CASE WHEN length(data) > ${inlineLimit} THEN substr(data, 1, ${PREFIX_SAMPLE_BYTES}) ELSE NULL END AS dataHead`,
      `CASE WHEN length(data) > ${inlineLimit} AND length(data) > ${PREFIX_MID_MIN_BYTES} THEN substr(data, (length(data) / 2) + 1, ${PREFIX_SAMPLE_BYTES}) ELSE NULL END AS dataMid`,
      `CASE WHEN length(data) > ${inlineLimit} AND length(data) > ${PREFIX_SAMPLE_BYTES} THEN substr(data, -${PREFIX_SAMPLE_BYTES}, ${PREFIX_SAMPLE_BYTES}) ELSE NULL END AS dataTail`,
    ].join(', ');
    const genPrefixColsSql = [
      'idx',
      'length(data) AS dataLen',
      `CASE WHEN length(data) > 0 THEN substr(data, 1, ${PREFIX_SAMPLE_BYTES}) ELSE NULL END AS dataHead`,
      `CASE WHEN length(data) > ${PREFIX_MID_MIN_BYTES} THEN substr(data, (length(data) / 2) + 1, ${PREFIX_SAMPLE_BYTES}) ELSE NULL END AS dataMid`,
      `CASE WHEN length(data) > ${PREFIX_SAMPLE_BYTES} THEN substr(data, -${PREFIX_SAMPLE_BYTES}, ${PREFIX_SAMPLE_BYTES}) ELSE NULL END AS dataTail`,
    ].join(', ');

    let executorMetaUnchanged = false;
    let executorMetaDigest = '';
    let executorMetaBlob: Uint8Array | null = null;
    let latestExecIdx = -1;
    if (hasExecutorMetaTable) {
      try {
        const execRow = db
          .prepare(`SELECT ${genColsSql} FROM executor_metadata WHERE data IS NOT NULL ORDER BY idx DESC LIMIT 1`)
          .get() as GenMetaSampledSqlRow | undefined;
        if (execRow && Number(execRow.dataLen ?? 0) > 0) {
          const execIdx = Number(execRow.idx);
          latestExecIdx = execIdx;
          const execLen = Number(execRow.dataLen ?? 0);
          const execHasher = createHash('sha256');
          hashRawGenRow(execHasher, execRow);
          executorMetaDigest = execHasher.digest('hex');
          if (req.prevExecutorMetaDigest && executorMetaDigest === req.prevExecutorMetaDigest) {
            executorMetaUnchanged = true;
          } else {
            const inlineBuf = execRow.inlineData && execLen <= inlineLimit ? execRow.inlineData : null;
            let execChunkStmt: ReturnType<DatabaseSync['prepare']> | undefined;
            let execFullStmt: ReturnType<DatabaseSync['prepare']> | undefined;
            const projected = projectProtobuf(
              execLen,
              inlineBuf
                ? (offset, length) => inlineBuf.subarray(offset, offset + length)
                : createSqlBlobChunkReader(
                    execLen,
                    execIdx,
                    () => (execChunkStmt ??= db.prepare('SELECT substr(data, ?, ?) AS chunk FROM executor_metadata WHERE idx = ?')),
                    () => (execFullStmt ??= db.prepare('SELECT data AS data FROM executor_metadata WHERE idx = ?'))
                  ),
              HUD_EXECUTOR_METADATA_PROJECTION,
              HUD_GEN_PROTO_LIMITS
            );
            executorMetaBlob = detach(projected.data);
          }
        }
      } catch {
        // 兼容无 executor_metadata 表或损坏行，就地降级
      }
    }

    let executorMetaHistoryBlobs: Uint8Array[] | undefined;
    let executorMetaHistoryMaxIdx: number | undefined;
    let executorMetaHistoryMode: 'full' | 'append' | undefined;
    if (hasExecutorMetaTable && executorMetaDigest && !executorMetaUnchanged) {
      try {
        const sinceIdx =
          typeof req.prevExecutorHistoryMaxIdx === 'number' &&
          Number.isSafeInteger(req.prevExecutorHistoryMaxIdx) &&
          req.prevExecutorHistoryMaxIdx >= 0
            ? req.prevExecutorHistoryMaxIdx
            : -1;
        const stepsRewound =
          req.prevStepPrefixCutoffIdx !== undefined &&
          req.prevStepPrefixCutoffIdx >= 0 &&
          Boolean(req.prevStepPrefixDigest) &&
          stepsMode === 'full';
        const resetHistory = stepsRewound || (sinceIdx >= 0 && latestExecIdx >= 0 && latestExecIdx < sinceIdx);
        const effectiveSinceIdx = resetHistory ? -1 : sinceIdx;
        const histRows = db
          .prepare(
            `SELECT idx, length(data) AS dataLen, CASE WHEN length(data) <= ${inlineLimit} THEN data ELSE NULL END AS inlineData FROM executor_metadata WHERE data IS NOT NULL AND idx > ? ORDER BY idx DESC LIMIT ${HUD_EXECUTOR_HISTORY_MAX_ROWS}`
          )
          .all(effectiveSinceIdx) as Array<{
          idx: number;
          dataLen: number;
          inlineData: Uint8Array | null;
        }>;
        histRows.reverse();
        const blobs: Uint8Array[] = [];
        let maxHistIdx = effectiveSinceIdx;
        let histChunkStmt: ReturnType<DatabaseSync['prepare']> | undefined;
        let histFullStmt: ReturnType<DatabaseSync['prepare']> | undefined;
        for (const hr of histRows) {
          const hIdx = Number(hr.idx);
          const hLen = Number(hr.dataLen ?? 0);
          if (hIdx > maxHistIdx) maxHistIdx = hIdx;
          if (hLen <= 0) continue;
          const inlineBuf = hr.inlineData && hLen <= inlineLimit ? hr.inlineData : null;
          try {
            const projected = projectProtobuf(
              hLen,
              inlineBuf
                ? (offset, length) => inlineBuf.subarray(offset, offset + length)
                : createSqlBlobChunkReader(
                    hLen,
                    hIdx,
                    () => (histChunkStmt ??= db.prepare('SELECT substr(data, ?, ?) AS chunk FROM executor_metadata WHERE idx = ?')),
                    () => (histFullStmt ??= db.prepare('SELECT data AS data FROM executor_metadata WHERE idx = ?'))
                  ),
              HUD_EXECUTOR_METADATA_PROJECTION,
              HUD_GEN_PROTO_LIMITS
            );
            const detached = detach(projected.data);
            if (detached) blobs.push(detached);
          } catch {
            // 单行损坏或超出预算时就地跳过，保留其余历史执行元数据
          }
        }
        executorMetaHistoryBlobs = blobs;
        executorMetaHistoryMaxIdx = maxHistIdx;
        executorMetaHistoryMode = effectiveSinceIdx >= 0 ? 'append' : 'full';
      } catch {
        executorMetaHistoryBlobs = undefined;
        executorMetaHistoryMaxIdx = undefined;
        executorMetaHistoryMode = undefined;
      }
    }

    let genMode: 'full' | 'append' | 'unchanged' = 'full';
    let lastGenIdx = -1;
    let genDigest = '';
    let genPrefixCutoffIdx = -1;
    let genPrefixDigest = '';
    const genBlobs: Array<{ idx: number; data: Uint8Array }> = [];

    if (hasGenTable) {
      let chunkStmt: ReturnType<DatabaseSync['prepare']> | undefined;
      let fullGenStmt: ReturnType<DatabaseSync['prepare']> | undefined;
      const resolveRawGenBlob = (r: GenMetaSampledSqlRow): Uint8Array | null => {
        const idx = Number(r.idx);
        const dataLen = Number(r.dataLen ?? 0);
        if (dataLen <= 0) return null;
        if (dataLen <= inlineLimit) {
          return r.inlineData && r.inlineData.byteLength > 0 ? r.inlineData : null;
        }
        const keyHasher = createHash('sha256');
        keyHasher.update(`${req.dbPath}|${idx}|${dataLen}|`);
        if (r.dataHead && r.dataHead.byteLength > 0) keyHasher.update(r.dataHead);
        if (r.dataMid && r.dataMid.byteLength > 0) keyHasher.update(r.dataMid);
        if (r.dataTail && r.dataTail.byteLength > 0) keyHasher.update(r.dataTail);
        const cacheKey = keyHasher.digest('hex');
        const cached = getCachedProjectedGenBlob(cacheKey);
        if (cached !== undefined) return cached ? Uint8Array.from(cached) : null;
        try {
          const projected = projectProtobuf(
            dataLen,
            createSqlBlobChunkReader(
              dataLen,
              idx,
              () => (chunkStmt ??= db.prepare('SELECT substr(data, ?, ?) AS chunk FROM gen_metadata WHERE idx = ?')),
              () => (fullGenStmt ??= db.prepare('SELECT data AS data FROM gen_metadata WHERE idx = ?'))
            ),
            HUD_GEN_METADATA_PROJECTION,
            HUD_GEN_PROTO_LIMITS
          );
          const cachedBuf = Uint8Array.from(projected.data);
          setCachedProjectedGenBlob(cacheKey, cachedBuf);
          // 必须返回独立副本：调用方经 detachBuf() 会把底层 ArrayBuffer 放入 postMessage transferList，
          // 若直接返回 cachedBuf 会将常驻 Worker 缓存抽空为 0 字节僵尸缓冲区。
          return Uint8Array.from(cachedBuf);
        } catch {
          // 单行生成元数据投影异常就地降级，避免阻断整库读取
          return null;
        }
      };
      const collectGenBlobs = (rows: Array<GenMetaSampledSqlRow | null>) => {
        for (let i = 0; i < rows.length; i++) {
          const r = rows[i];
          rows[i] = null;
          if (!r) continue;
          const detached = detach(resolveRawGenBlob(r));
          if (detached) genBlobs.push({ idx: Number(r.idx), data: detached });
        }
      };

      let usedIncrementalGen = false;

      if (
        req.prevGenPrefixCutoffIdx !== undefined &&
        req.prevGenPrefixCutoffIdx >= 0 &&
        req.prevGenPrefixDigest
      ) {
        const genPrefixHasher = createHash('sha256');
        let prefixGenCount = 0;
        let prefixMaxGenIdx = -1;
        for (const r of db
          .prepare(`SELECT ${genPrefixColsSql} FROM gen_metadata WHERE data IS NOT NULL AND idx < ? ORDER BY idx ASC`)
          .iterate(req.prevGenPrefixCutoffIdx) as Iterable<GenMetaSampledSqlRow>) {
          hashRawGenRow(genPrefixHasher, r, false);
          prefixGenCount++;
          prefixMaxGenIdx = Number(r.idx);
        }
        if (prefixGenCount > 0 && genPrefixHasher.copy().digest('hex') === req.prevGenPrefixDigest) {
          usedIncrementalGen = true;
          const tailGenRows = db
            .prepare(`SELECT ${genColsSql} FROM gen_metadata WHERE data IS NOT NULL AND idx >= ? ORDER BY idx ASC`)
            .all(req.prevGenPrefixCutoffIdx) as unknown as Array<GenMetaSampledSqlRow | null>;
          lastGenIdx = tailGenRows.length > 0 ? Number(tailGenRows[tailGenRows.length - 1]!.idx) : prefixMaxGenIdx;
          const fullGenHasher = genPrefixHasher.copy();
          for (const r of tailGenRows) {
            if (r) hashRawGenRow(fullGenHasher, r);
          }
          genDigest = fullGenHasher.digest('hex');
          let advanceGen = 0;
          while (advanceGen < tailGenRows.length - 1) {
            const r = tailGenRows[advanceGen];
            if (r) hashRawGenRow(genPrefixHasher, r);
            advanceGen++;
          }
          if (advanceGen > 0) {
            genPrefixCutoffIdx = Number(tailGenRows[advanceGen]!.idx);
            genPrefixDigest = genPrefixHasher.digest('hex');
          } else {
            genPrefixCutoffIdx = req.prevGenPrefixCutoffIdx;
            genPrefixDigest = req.prevGenPrefixDigest;
          }
          if (req.prevGenDigest && genDigest === req.prevGenDigest) {
            genMode = 'unchanged';
          } else {
            genMode = 'append';
            collectGenBlobs(tailGenRows);
          }
          tailGenRows.length = 0;
        }
      }

      if (!usedIncrementalGen) {
        const allGenRows = db
          .prepare(`SELECT ${genColsSql} FROM gen_metadata WHERE data IS NOT NULL ORDER BY idx ASC`)
          .all() as unknown as Array<GenMetaSampledSqlRow | null>;
        lastGenIdx = allGenRows.length > 0 ? Number(allGenRows[allGenRows.length - 1]!.idx) : -1;
        const fullGenHasher = createHash('sha256');
        const prefixGenHasher = createHash('sha256');
        for (const r of allGenRows) {
          if (r) hashRawGenRow(fullGenHasher, r);
        }
        genDigest = fullGenHasher.digest('hex');
        let prefixEnd = 0;
        while (prefixEnd < allGenRows.length - 1) {
          const r = allGenRows[prefixEnd];
          if (r) hashRawGenRow(prefixGenHasher, r);
          prefixEnd++;
        }
        if (prefixEnd > 0) {
          genPrefixCutoffIdx = Number(allGenRows[prefixEnd]!.idx);
          genPrefixDigest = prefixGenHasher.digest('hex');
        }
        if (req.prevGenDigest !== undefined && genDigest === req.prevGenDigest) {
          genMode = 'unchanged';
        } else {
          genMode = 'full';
          collectGenBlobs(allGenRows);
        }
        allGenRows.length = 0;
      }
    }

    return {
      result: {
        hasDataColumn: Boolean(hasDataColumn),
        hasRenderInfoColumn: Boolean(hasRenderInfoColumn),
        hasStepPayloadColumn: Boolean(hasStepPayloadColumn),
        hasTrajectoryMeta,
        hasParentMetadataBlob,
        parentMetaReadError,
        parentMetaUnchanged,
        parentMetaDigest,
        executorMetaUnchanged,
        executorMetaDigest,
        executorMetaBlob,
        executorMetaHistoryBlobs,
        executorMetaHistoryMaxIdx,
        executorMetaHistoryMode,
        trajectoryId,
        ...(forkMeta.cascadeId !== undefined ? { cascadeId: forkMeta.cascadeId } : {}),
        ...(forkMeta.trajectoryType !== undefined ? { trajectoryType: forkMeta.trajectoryType } : {}),
        ...(forkMeta.forkStepIndex !== undefined ? { forkStepIndex: forkMeta.forkStepIndex } : {}),
        ...(forkMeta.forkParentCascadeId !== undefined ? { forkParentCascadeId: forkMeta.forkParentCascadeId } : {}),
        metaBlobProjectedSlices,
        maxIdx,
        stepsMode,
        stepPrefixCutoffIdx,
        stepPrefixDigest,
        appendedSteps,
        genMode,
        lastGenIdx,
        genDigest,
        genPrefixCutoffIdx,
        genPrefixDigest,
        genBlobs,
      },
      transfers: [...transfers],
    };
  } finally {
    try {
      db.close();
    } catch {}
  }
}
