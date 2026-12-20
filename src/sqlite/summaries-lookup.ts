import { DatabaseSync } from 'node:sqlite';
import { EXACT_UUID_RE, type SummariesLookupRequest, type SummariesLookupResult } from './types.js';

const NON_RUNNING_SUMMARY_STATUS_RE =
  /^(?:CASCADE_RUN_STATUS_)?(?:IDLE|UNSPECIFIED|DONE|COMPLETED|CLEARED|ERROR|CANCELL?ED|INTERRUPTED|KILLED|WAITING|PAUSED|BLOCKED|STANDING[_ -]?BY)$/i;
const RUNNING_SUMMARY_STATUS_RE =
  /^(?:CASCADE_RUN_STATUS_)?(?:RUNNING|IN_PROGRESS|ACTIVE)$/i;
const SQLITE_IN_CHUNK_SIZE = 400;

function chunkIds(ids: readonly string[], size = SQLITE_IN_CHUNK_SIZE): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += size) {
    chunks.push(ids.slice(i, i + size));
  }
  return chunks;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

function querySummariesByChildId(
  db: DatabaseSync,
  childCol: string,
  selectStatusSql: string,
  ids: readonly string[],
  onRow: (cid: string, status: unknown) => boolean | void,
): void {
  const matched = new Set<string>();
  let stopEarly = false;
  // Exact match first so SQLite uses the primary key / index on childCol directly.
  for (const chunk of chunkIds(ids)) {
    const stmt = db.prepare(
      `SELECT ${childCol} AS cid${selectStatusSql} FROM conversation_summaries WHERE ${childCol} IN (${placeholders(chunk.length)})`,
    );
    for (const r of stmt.all(...chunk) as Array<{ cid?: unknown; status?: unknown }>) {
      const cid = String(r.cid ?? '').trim().toLowerCase();
      if (!cid) continue;
      matched.add(cid);
      if (onRow(cid, r.status) === true) {
        stopEarly = true;
        break;
      }
    }
    if (stopEarly) return;
  }
  // Fallback to case-insensitive scan only for IDs not matched by exact lookup (e.g. uppercase UUIDs).
  const remaining = ids.filter(id => !matched.has(id));
  if (remaining.length === 0) return;
  for (const chunk of chunkIds(remaining)) {
    const stmt = db.prepare(
      `SELECT ${childCol} AS cid${selectStatusSql} FROM conversation_summaries WHERE lower(${childCol}) IN (${placeholders(chunk.length)})`,
    );
    for (const r of stmt.all(...chunk) as Array<{ cid?: unknown; status?: unknown }>) {
      const cid = String(r.cid ?? '').trim().toLowerCase();
      if (!cid) continue;
      if (onRow(cid, r.status) === true) return;
    }
  }
}

export function executeSummariesLookup(req: SummariesLookupRequest): SummariesLookupResult {
  const cleanParents = [...new Set((req.parentIds ?? []).map(p => String(p ?? '').trim().toLowerCase()).filter(Boolean))];
  const cleanSelfIds = [...new Set((req.selfIds ?? []).map(s => String(s ?? '').trim().toLowerCase()).filter(Boolean))];
  if (cleanParents.length === 0 && cleanSelfIds.length === 0) {
    return { foundTable: false, childIds: [], terminalChildIds: [], runningChildIds: [], selfRunning: false };
  }
  const db = new DatabaseSync(req.dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 400;');
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('conversation_parents', 'conversation_summaries')")
      .all() as Array<{ name?: unknown }>;
    const tableSet = new Set(tables.map(t => String(t.name ?? '')));
    if (tableSet.size === 0) {
      return { foundTable: false, childIds: [], terminalChildIds: [], runningChildIds: [], selfRunning: false };
    }
    const childIds = new Set<string>();
    const parentTableChildIds = new Set<string>();
    const terminalChildIds = new Set<string>();
    const runningChildIds = new Set<string>();
    let selfRunning = false;
    if (cleanParents.length > 0 && tableSet.has('conversation_parents')) {
      const pCols = new Set(
        (db.prepare('PRAGMA table_info(conversation_parents)').all() as Array<{ name?: unknown }>).map(c => String(c.name ?? ''))
      );
      const childCol = pCols.has('conversation_id') ? 'conversation_id' : pCols.has('child_id') ? 'child_id' : '';
      const parentCol = pCols.has('parent_id') ? 'parent_id' : pCols.has('parent_conversation_id') ? 'parent_conversation_id' : '';
      if (childCol && parentCol) {
        for (const chunk of chunkIds(cleanParents)) {
          const stmt = db.prepare(
            `SELECT ${childCol} AS cid FROM conversation_parents WHERE lower(${parentCol}) IN (${placeholders(chunk.length)})`,
          );
          for (const r of stmt.all(...chunk) as Array<{ cid?: unknown }>) {
            const cid = String(r.cid ?? '').trim().toLowerCase();
            if (EXACT_UUID_RE.test(cid)) {
              parentTableChildIds.add(cid);
            }
          }
        }
      }
    }
    if (!tableSet.has('conversation_summaries')) {
      for (const cid of parentTableChildIds) {
        childIds.add(cid);
      }
    } else {
      const cols = new Set(
        (db.prepare('PRAGMA table_info(conversation_summaries)').all() as Array<{ name?: unknown }>).map(c => String(c.name ?? ''))
      );
      const childCol = cols.has('conversation_id') ? 'conversation_id' : cols.has('id') ? 'id' : '';
      const parentCol = cols.has('parent_conversation_id') ? 'parent_conversation_id' : cols.has('parent_id') ? 'parent_id' : '';
      const hasStatus = cols.has('status');
      const selectStatusSql = hasStatus ? ', status' : '';
      const classifySummaryStatus = (cid: string, rawStatus: unknown) => {
        if (!hasStatus || rawStatus === null || rawStatus === undefined) return;
        const rawSt = String(rawStatus).trim();
        if (NON_RUNNING_SUMMARY_STATUS_RE.test(rawSt) || rawSt === '0' || rawSt === '1') {
          terminalChildIds.add(cid);
        } else if (RUNNING_SUMMARY_STATUS_RE.test(rawSt) || rawSt === '2') {
          runningChildIds.add(cid);
        }
      };
      if (cleanParents.length > 0 && childCol && parentCol) {
        for (const chunk of chunkIds(cleanParents)) {
          const stmt = db.prepare(
            `SELECT ${childCol} AS cid${selectStatusSql} FROM conversation_summaries WHERE lower(${parentCol}) IN (${placeholders(chunk.length)})`,
          );
          for (const r of stmt.all(...chunk) as Array<{ cid?: unknown; status?: unknown }>) {
            const cid = String(r.cid ?? '').trim().toLowerCase();
            if (EXACT_UUID_RE.test(cid)) {
              childIds.add(cid);
              classifySummaryStatus(cid, r.status);
            }
          }
        }
      }
      if (cleanParents.length > 0 && childCol && parentTableChildIds.size > 0) {
        querySummariesByChildId(
          db,
          childCol,
          selectStatusSql,
          [...parentTableChildIds],
          (cid, status) => {
            childIds.add(cid);
            if (hasStatus) classifySummaryStatus(cid, status);
          },
        );
      }
      if (cleanSelfIds.length > 0 && childCol && hasStatus) {
        querySummariesByChildId(
          db,
          childCol,
          ', status',
          cleanSelfIds,
          (_cid, rawStatus) => {
            if (rawStatus !== null && rawStatus !== undefined) {
              const rawSt = String(rawStatus).trim();
              if (RUNNING_SUMMARY_STATUS_RE.test(rawSt) || rawSt === '2') {
                selfRunning = true;
                return true;
              }
            }
            return false;
          },
        );
      }
    }
    return {
      foundTable: true,
      childIds: [...childIds],
      terminalChildIds: [...terminalChildIds],
      runningChildIds: [...runningChildIds],
      selfRunning,
    };
  } finally {
    try { db.close(); } catch {}
  }
}
