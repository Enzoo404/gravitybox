import type { DatabaseSync } from 'node:sqlite';
import { skipProtobufField } from '../protobuf.js';
import { EXACT_UUID_RE, type ForkParentMetadata } from './types.js';

const MAX_VALID_FORK_STEP_INDEX = 10_000_000;

function readVarint64Strict(buf: Uint8Array, cursor: { pos: number }): bigint | null {
  let result = 0n;
  let shift = 0n;
  while (cursor.pos < buf.length && shift <= 63n) {
    const b = BigInt(buf[cursor.pos++]!);
    result |= (b & 0x7fn) << shift;
    shift += 7n;
    if ((b & 0x80n) === 0n) {
      return result;
    }
  }
  cursor.pos = buf.length;
  return null;
}

function parseParentReferenceBlob(buf: Uint8Array): {
  parentTrajectoryId?: string;
  forkStepIndex?: number;
  referenceType?: number;
  parentCascadeId?: string;
} | null {
  if (!buf || buf.byteLength === 0) return null;
  const cursor = { pos: 0 };
  let parentTrajectoryId: string | undefined;
  let forkStepIndex: number | undefined;
  let forkStepIndexInvalid = false;
  let referenceType: number | undefined;
  let parentCascadeId: string | undefined;

  while (cursor.pos < buf.length) {
    const tagVal = readVarint64Strict(buf, cursor);
    if (tagVal === null || tagVal === 0n || tagVal > 0xffffffffn) return null;
    const tag = Number(tagVal);
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x07;
    if (fieldNum < 1 || fieldNum > 16384) return null;

    if (wireType === 0) {
      const val = readVarint64Strict(buf, cursor);
      if (val === null) return null;
      if (fieldNum === 2) {
        if (val >= 0n && val < BigInt(MAX_VALID_FORK_STEP_INDEX)) {
          const n = Number(val);
          if (Number.isSafeInteger(n) && n >= 0 && n < MAX_VALID_FORK_STEP_INDEX) {
            forkStepIndex = n;
          } else {
            forkStepIndexInvalid = true;
          }
        } else {
          forkStepIndexInvalid = true;
        }
      } else if (fieldNum === 5) {
        if (val >= 0n && val <= 0x7fffffffn) {
          referenceType = Number(val);
        }
      }
    } else if (wireType === 2) {
      const lenVal = readVarint64Strict(buf, cursor);
      if (lenVal === null || lenVal < 0n || lenVal > BigInt(buf.length - cursor.pos)) return null;
      const len = Number(lenVal);
      const slice = buf.subarray(cursor.pos, cursor.pos + len);
      cursor.pos += len;
      if (fieldNum === 1) {
        parentTrajectoryId = Buffer.from(slice).toString('utf8').trim().toLowerCase();
      } else if (fieldNum === 6) {
        parentCascadeId = Buffer.from(slice).toString('utf8').trim().toLowerCase();
      }
    } else if (wireType === 1 || wireType === 5) {
      if (!skipProtobufField(buf, cursor, wireType)) return null;
    } else {
      return null;
    }
  }

  if (cursor.pos !== buf.length || forkStepIndexInvalid) return null;
  return {
    parentTrajectoryId,
    forkStepIndex,
    referenceType,
    parentCascadeId,
  };
}

export function readForkParentMetadata(
  db: DatabaseSync,
  selfCascadeIdHint?: string
): ForkParentMetadata {
  const out: ForkParentMetadata = {};
  const selfIds = new Set<string>();
  const cleanHint = typeof selfCascadeIdHint === 'string' ? selfCascadeIdHint.trim().toLowerCase() : '';
  if (cleanHint) selfIds.add(cleanHint);

  let hasParentReferencesTable = false;
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('trajectory_meta', 'parent_references')")
      .all() as Array<{ name?: unknown }>;
    const tableSet = new Set(tables.map(t => String(t.name ?? '')));
    hasParentReferencesTable = tableSet.has('parent_references');

    if (tableSet.has('trajectory_meta')) {
      const tmCols = new Set(
        (db.prepare('PRAGMA table_info(trajectory_meta)').all() as Array<{ name?: unknown }>).map(c => String(c.name ?? ''))
      );
      const selectCols = ['trajectory_id', 'cascade_id', 'trajectory_type'].filter(c => tmCols.has(c));
      if (selectCols.length > 0) {
        const tm = db
          .prepare(`SELECT ${selectCols.join(', ')} FROM trajectory_meta LIMIT 1`)
          .get() as { trajectory_id?: unknown; cascade_id?: unknown; trajectory_type?: unknown } | undefined;
        if (tm) {
          if (typeof tm.trajectory_id === 'string' && tm.trajectory_id.trim()) {
            out.trajectoryId = tm.trajectory_id.trim().toLowerCase();
            selfIds.add(out.trajectoryId);
          }
          if (typeof tm.cascade_id === 'string' && tm.cascade_id.trim()) {
            out.cascadeId = tm.cascade_id.trim().toLowerCase();
            selfIds.add(out.cascadeId);
          }
          if (tm.trajectory_type !== null && tm.trajectory_type !== undefined) {
            const tt = Number(tm.trajectory_type);
            if (Number.isSafeInteger(tt)) {
              out.trajectoryType = tt;
            }
          }
        }
      }
    }
  } catch {
    return out;
  }

  if (!hasParentReferencesTable) {
    return out;
  }

  try {
    const prCols = new Set(
      (db.prepare('PRAGMA table_info(parent_references)').all() as Array<{ name?: unknown }>).map(c => String(c.name ?? ''))
    );
    if (!prCols.has('data')) return out;
    const orderSql = prCols.has('idx') ? ' ORDER BY idx ASC' : '';
    const rows = db
      .prepare(`SELECT data FROM parent_references WHERE data IS NOT NULL${orderSql}`)
      .all() as Array<{ data?: unknown }>;

    let bestForkStepIndex: number | undefined;
    let bestParentCascadeId: string | undefined;

    for (const row of rows) {
      if (!(row.data instanceof Uint8Array) || row.data.byteLength === 0) continue;
      const parsed = parseParentReferenceBlob(row.data);
      if (!parsed) continue;
      const { parentCascadeId, forkStepIndex } = parsed;
      if (!parentCascadeId || !EXACT_UUID_RE.test(parentCascadeId)) continue;
      if (selfIds.has(parentCascadeId)) continue;
      if (
        forkStepIndex === undefined ||
        !Number.isSafeInteger(forkStepIndex) ||
        forkStepIndex < 0 ||
        forkStepIndex >= MAX_VALID_FORK_STEP_INDEX
      ) {
        continue;
      }
      if (bestForkStepIndex === undefined || forkStepIndex > bestForkStepIndex) {
        bestForkStepIndex = forkStepIndex;
        bestParentCascadeId = parentCascadeId;
      }
    }

    if (bestForkStepIndex !== undefined && bestParentCascadeId) {
      out.forkStepIndex = bestForkStepIndex;
      out.forkParentCascadeId = bestParentCascadeId;
    }
  } catch {
    // ignore corrupted or unreadable parent_references
  }

  return out;
}
