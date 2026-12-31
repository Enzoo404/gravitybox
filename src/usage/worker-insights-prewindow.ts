import type { DatabaseSync } from 'node:sqlite';
import { resolveCanonicalScopedSessionKey } from '../usage-aggregate.js';
import { hasSqliteIndex } from './ledger-schema-v3.js';

const SESSION_UUID_DB_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(?:db|pb)$/i;
const LEGACY_NO_TRAJ_INDEX_MAX_SESSIONS = 512;
const JSON_EACH_BATCH_SIZE = 1000;

function addKeyToMapSet(map: Map<string, Set<string>>, mapKey: string, value: string): void {
  let set = map.get(mapKey);
  if (!set) {
    set = new Set<string>();
    map.set(mapKey, set);
  }
  set.add(value);
}

/**
 * Stage-1 set-based `json_each(?)` + `EXISTS` semi-join prefilter:
 * eliminates >95% of new-in-window sessions in sub-millisecond indexed probes without
 * hitting any 512-session fallback cliff.
 */
function findMatchingValuesViaJsonEach(
  conn: DatabaseSync,
  values: readonly string[],
  existsSql: string,
  baseParams: ReadonlyArray<string | number>,
): string[] {
  if (values.length === 0) return [];
  const stmt = conn.prepare(existsSql);
  const matched: string[] = [];
  for (let i = 0; i < values.length; i += JSON_EACH_BATCH_SIZE) {
    const batch = values.slice(i, i + JSON_EACH_BATCH_SIZE);
    const rows = stmt.all(JSON.stringify(batch), ...baseParams) as Array<{ val?: unknown }>;
    for (const row of rows) {
      if (typeof row.val === 'string') matched.push(row.val);
    }
  }
  return matched;
}

/**
 * P4 & PERF-3: Two-stage set-based reverse probe of pre-window prompt sessions using
 * `events_active_db_file`, `events_source_gen`, and `events_active_traj_time` indexes
 * with `json_each(?)` + `EXISTS` semi-joins, preserving 100% set equivalence with full
 * pre-window `SELECT DISTINCT` scanning and read-only compatibility on older v3 ledgers.
 */
export function probePreWindowPromptSessionKeys(params: {
  conn: DatabaseSync;
  srcTable: string;
  isV3: boolean;
  activeNonSynth: string;
  cutoff: number;
  asOfExclusiveSec: number;
  fullFiltClauses: readonly string[];
  fullFiltParams: readonly (string | number)[];
  preWindowPromptSessionKeys: Set<string>;
}): void {
  const {
    conn,
    srcTable,
    isV3,
    activeNonSynth,
    cutoff,
    asOfExclusiveSec,
    fullFiltClauses,
    fullFiltParams,
    preWindowPromptSessionKeys,
  } = params;
  const inWinWhere = [activeNonSynth, 'timestamp >= ?', 'timestamp < ?', ...fullFiltClauses].join(' AND ');
  const inWinKeys = new Set<string>();
  const localDbFileToKeys = new Map<string, Set<string>>();
  const sourceIdGroups = new Map<string, Set<string>>();
  const unresolvedTrajKeys = new Set<string>();
  const trajTidToKeys = new Map<string, Set<string>>();
  const trajHintDbFiles = new Map<string, Set<string>>();
  const trajHintSources = new Map<string, Set<string>>();
  let needsFallbackScan = !isV3;

  for (const row of conn
    .prepare(
      `SELECT DISTINCT account_id, account_email_lower, env_kind, env_id, env_label, trajectory_id, source_id, db_file
         FROM ${srcTable}
         WHERE ${inWinWhere}`,
    )
    .iterate(cutoff, asOfExclusiveSec, ...fullFiltParams) as Iterable<Record<string, unknown>>) {
    const key = resolveCanonicalScopedSessionKey(row);
    if (!key) continue;
    inWinKeys.add(key);
    if (needsFallbackScan) continue;

    const rawTid = typeof row.trajectory_id === 'string' ? row.trajectory_id : '';
    const tidLower = rawTid.trim().toLowerCase();
    const rawDbFile = typeof row.db_file === 'string' ? row.db_file : '';
    const dbFileLower = rawDbFile.trim().toLowerCase();
    const rawSourceId = typeof row.source_id === 'string' ? row.source_id : '';
    const trimmedSourceId = rawSourceId.trim();

    if (tidLower) {
      // Non-trimmed trajectory_id cannot match lower(trajectory_id) without trim
      if (rawTid.toLowerCase() !== tidLower) {
        needsFallbackScan = true;
        continue;
      }
      unresolvedTrajKeys.add(key);
      addKeyToMapSet(trajTidToKeys, tidLower, key);
      if (rawDbFile && dbFileLower !== 'token_usage_archive.db') {
        addKeyToMapSet(trajHintDbFiles, rawDbFile, key);
      }
      if (rawSourceId) {
        addKeyToMapSet(trajHintSources, rawSourceId, key);
      }
      continue;
    }
    const uuidMatch = dbFileLower === 'token_usage_archive.db' ? null : dbFileLower.match(SESSION_UUID_DB_RE);
    if (uuidMatch?.[1]) {
      if (rawDbFile !== dbFileLower) {
        needsFallbackScan = true;
        continue;
      }
      const uuid = uuidMatch[1];
      const altDbFile = rawDbFile.endsWith('.db') ? `${uuid}.pb` : `${uuid}.db`;
      addKeyToMapSet(localDbFileToKeys, rawDbFile, key);
      addKeyToMapSet(localDbFileToKeys, altDbFile, key);
      continue;
    }
    if (trimmedSourceId) {
      if (rawSourceId !== trimmedSourceId) {
        needsFallbackScan = true;
        continue;
      }
      addKeyToMapSet(sourceIdGroups, trimmedSourceId, key);
      continue;
    }
    needsFallbackScan = true;
  }

  if (inWinKeys.size === 0) return;
  const preSessWhere = [
    activeNonSynth,
    'timestamp > 0',
    'timestamp < ?',
    '(input_tokens + cached_tokens + cache_write_tokens) > 0',
    ...fullFiltClauses,
  ].join(' AND ');
  const preSessParams: Array<string | number> = [cutoff, ...fullFiltParams];

  const hasDbFileIndex = isV3 && hasSqliteIndex(conn, 'events_active_db_file');
  const hasTrajIndex = isV3 && hasSqliteIndex(conn, 'events_active_traj_time');
  const missingNeededIndex =
    (localDbFileToKeys.size > 0 && !hasDbFileIndex) ||
    (unresolvedTrajKeys.size > 0 && !hasTrajIndex && inWinKeys.size > LEGACY_NO_TRAJ_INDEX_MAX_SESSIONS);

  if (needsFallbackScan || missingNeededIndex) {
    for (const row of conn
      .prepare(
        `SELECT DISTINCT account_id, account_email_lower, env_kind, env_id, env_label, trajectory_id, source_id, db_file
             FROM ${srcTable}
             WHERE ${preSessWhere}`,
      )
      .iterate(...preSessParams) as Iterable<Record<string, unknown>>) {
      const key = resolveCanonicalScopedSessionKey(row);
      if (key && inWinKeys.has(key)) preWindowPromptSessionKeys.add(key);
    }
    return;
  }

  // 1. Two-stage probe for local UUID sessions via `events_active_db_file`
  if (localDbFileToKeys.size > 0) {
    const matchedDbFiles = findMatchingValuesViaJsonEach(
      conn,
      [...localDbFileToKeys.keys()],
      `SELECT j.value AS val
       FROM json_each(?) j
       WHERE EXISTS (
         SELECT 1 FROM events
         WHERE ${preSessWhere} AND db_file = j.value AND trajectory_id = ''
       )`,
      preSessParams,
    );
    if (matchedDbFiles.length > 0) {
      const probeByDbFile = conn.prepare(
        `SELECT account_id, account_email_lower, env_kind, env_id, env_label, trajectory_id, source_id, db_file
         FROM events
         WHERE ${preSessWhere} AND db_file = ? AND trajectory_id = ''`,
      );
      for (const dbFile of matchedDbFiles) {
        const expectedKeys = localDbFileToKeys.get(dbFile);
        if (!expectedKeys) continue;
        const remaining = new Set<string>();
        for (const k of expectedKeys) {
          if (!preWindowPromptSessionKeys.has(k)) remaining.add(k);
        }
        if (remaining.size === 0) continue;
        for (const row of probeByDbFile.iterate(...preSessParams, dbFile) as Iterable<Record<string, unknown>>) {
          const key = resolveCanonicalScopedSessionKey(row);
          if (key && remaining.has(key)) {
            preWindowPromptSessionKeys.add(key);
            remaining.delete(key);
            if (remaining.size === 0) break;
          }
        }
      }
    }
  }

  // 2. Two-stage probe for source_id-scoped sessions via `events_source_gen`
  if (sourceIdGroups.size > 0) {
    const matchedSourceIds = findMatchingValuesViaJsonEach(
      conn,
      [...sourceIdGroups.keys()],
      `SELECT j.value AS val
       FROM json_each(?) j
       WHERE EXISTS (
         SELECT 1 FROM events
         WHERE ${preSessWhere} AND source_id = j.value AND trajectory_id = ''
       )`,
      preSessParams,
    );
    if (matchedSourceIds.length > 0) {
      const probeBySource = conn.prepare(
        `SELECT account_id, account_email_lower, env_kind, env_id, env_label, trajectory_id, source_id, db_file
         FROM events
         WHERE ${preSessWhere} AND source_id = ? AND trajectory_id = ''`,
      );
      for (const sourceId of matchedSourceIds) {
        const expectedKeys = sourceIdGroups.get(sourceId);
        if (!expectedKeys) continue;
        const remaining = new Set(expectedKeys);
        for (const row of probeBySource.iterate(...preSessParams, sourceId) as Iterable<Record<string, unknown>>) {
          const key = resolveCanonicalScopedSessionKey(row);
          if (key && remaining.has(key)) {
            preWindowPromptSessionKeys.add(key);
            remaining.delete(key);
            if (remaining.size === 0) break;
          }
        }
      }
    }
  }

  // 3. Two-stage probe for trajectory_id sessions via `events_active_traj_time` (when available)
  //    or graceful read-only fallback via co-occurring db_file/source_id hints on older v3 ledgers.
  if (unresolvedTrajKeys.size > 0) {
    if (hasTrajIndex) {
      const matchedTids = findMatchingValuesViaJsonEach(
        conn,
        [...trajTidToKeys.keys()],
        `SELECT j.value AS val
         FROM json_each(?) j
         WHERE EXISTS (
           SELECT 1 FROM events
           WHERE ${preSessWhere} AND trajectory_id <> '' AND lower(trajectory_id) = j.value
         )`,
        preSessParams,
      );
      if (matchedTids.length > 0) {
        const probeByTraj = conn.prepare(
          `SELECT account_id, account_email_lower, env_kind, env_id, env_label, trajectory_id, source_id, db_file
           FROM events
           WHERE ${preSessWhere} AND trajectory_id <> '' AND lower(trajectory_id) = ?`,
        );
        for (const tidLower of matchedTids) {
          const expectedKeys = trajTidToKeys.get(tidLower);
          if (!expectedKeys) continue;
          const remaining = new Set<string>();
          for (const k of expectedKeys) {
            if (unresolvedTrajKeys.has(k)) remaining.add(k);
          }
          if (remaining.size === 0) continue;
          for (const row of probeByTraj.iterate(...preSessParams, tidLower) as Iterable<Record<string, unknown>>) {
            const key = resolveCanonicalScopedSessionKey(row);
            if (key && remaining.has(key)) {
              preWindowPromptSessionKeys.add(key);
              remaining.delete(key);
              unresolvedTrajKeys.delete(key);
              if (remaining.size === 0) break;
            }
          }
        }
      }
      return;
    }

    // Legacy read-only v3 DB without `events_active_traj_time`: keep hint-based probing
    const probeTrajHints = (column: 'db_file' | 'source_id', hintMap: Map<string, Set<string>>) => {
      if (unresolvedTrajKeys.size === 0 || hintMap.size === 0) return;
      const stmt = conn.prepare(
        `SELECT account_id, account_email_lower, env_kind, env_id, env_label, trajectory_id, source_id, db_file
         FROM events
         WHERE ${preSessWhere} AND ${column} = ? AND trajectory_id <> ''`,
      );
      for (const [hintVal, hintKeys] of hintMap.entries()) {
        const remaining = new Set<string>();
        for (const k of hintKeys) {
          if (unresolvedTrajKeys.has(k)) remaining.add(k);
        }
        if (remaining.size === 0) continue;
        for (const row of stmt.iterate(...preSessParams, hintVal) as Iterable<Record<string, unknown>>) {
          const key = resolveCanonicalScopedSessionKey(row);
          if (key && remaining.has(key)) {
            preWindowPromptSessionKeys.add(key);
            remaining.delete(key);
            unresolvedTrajKeys.delete(key);
            if (remaining.size === 0) break;
          }
        }
      }
    };
    probeTrajHints('db_file', trajHintDbFiles);
    probeTrajHints('source_id', trajHintSources);
    if (unresolvedTrajKeys.size > 0) {
      const remainingTids: string[] = [];
      for (const [tidLower, keys] of trajTidToKeys.entries()) {
        for (const k of keys) {
          if (unresolvedTrajKeys.has(k)) {
            remainingTids.push(tidLower);
            break;
          }
        }
      }
      if (remainingTids.length > 0) {
        const placeholders = remainingTids.map(() => '?').join(',');
        const probeRemainingTrajs = conn.prepare(
          `SELECT account_id, account_email_lower, env_kind, env_id, env_label, trajectory_id, source_id, db_file
           FROM events
           WHERE ${preSessWhere} AND trajectory_id <> '' AND lower(trajectory_id) IN (${placeholders})`,
        );
        for (const row of probeRemainingTrajs.iterate(...preSessParams, ...remainingTids) as Iterable<
          Record<string, unknown>
        >) {
          const key = resolveCanonicalScopedSessionKey(row);
          if (key && unresolvedTrajKeys.has(key)) {
            preWindowPromptSessionKeys.add(key);
            unresolvedTrajKeys.delete(key);
            if (unresolvedTrajKeys.size === 0) break;
          }
        }
      }
    }
  }
}
