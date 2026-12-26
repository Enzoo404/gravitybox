import type { DatabaseSync } from 'node:sqlite';
import { resolveCanonicalScopedSessionKey } from '../usage-aggregate.js';

const SESSION_UUID_DB_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(?:db|pb)$/i;
const MAX_ACTIVE_SESSIONS_FOR_INDEXED_PROBE = 512;

function addKeyToMapSet(map: Map<string, Set<string>>, mapKey: string, value: string): void {
  let set = map.get(mapKey);
  if (!set) {
    set = new Set<string>();
    map.set(mapKey, set);
  }
  set.add(value);
}

/**
 * P4: Reverse-probe pre-window prompt sessions using active window sessions via
 * `events_active_db_file` / `events_source_gen` indexes with early termination,
 * preserving 100% set equivalence with full pre-window `SELECT DISTINCT` scanning.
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
  const localUuidGroups = new Map<string, { preferredDbFile: string; altDbFile: string; keys: Set<string> }>();
  const sourceIdGroups = new Map<string, Set<string>>();
  const unresolvedTrajKeys = new Set<string>();
  const trajTidByKey = new Map<string, string>();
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
      unresolvedTrajKeys.add(key);
      trajTidByKey.set(key, tidLower);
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
      let group = localUuidGroups.get(uuid);
      if (!group) {
        group = { preferredDbFile: rawDbFile, altDbFile, keys: new Set<string>() };
        localUuidGroups.set(uuid, group);
      }
      group.keys.add(key);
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

  if (needsFallbackScan || inWinKeys.size > MAX_ACTIVE_SESSIONS_FOR_INDEXED_PROBE) {
    for (const row of conn
      .prepare(
        `SELECT DISTINCT account_id, account_email_lower, env_kind, env_id, env_label, trajectory_id, source_id, db_file
             FROM ${srcTable}
             WHERE ${preSessWhere}`,
      )
      .iterate(cutoff, ...fullFiltParams) as Iterable<Record<string, unknown>>) {
      const key = resolveCanonicalScopedSessionKey(row);
      if (key && inWinKeys.has(key)) preWindowPromptSessionKeys.add(key);
    }
    return;
  }

  // 1. Probe local UUID sessions via `events_active_db_file` partial index with early stop
  if (localUuidGroups.size > 0) {
    const probeByDbFile = conn.prepare(
      `SELECT account_id, account_email_lower, env_kind, env_id, env_label, trajectory_id, source_id, db_file
             FROM events
             WHERE ${preSessWhere} AND db_file = ? AND trajectory_id = ''`,
    );
    for (const group of localUuidGroups.values()) {
      const remaining = new Set(group.keys);
      for (const candidateDbFile of [group.preferredDbFile, group.altDbFile]) {
        if (remaining.size === 0) break;
        for (const row of probeByDbFile.iterate(cutoff, ...fullFiltParams, candidateDbFile) as Iterable<
          Record<string, unknown>
        >) {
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

  // 2. Probe source_id-scoped sessions via `events_source_gen` index with early stop
  if (sourceIdGroups.size > 0) {
    const probeBySource = conn.prepare(
      `SELECT account_id, account_email_lower, env_kind, env_id, env_label, trajectory_id, source_id, db_file
             FROM events
             WHERE ${preSessWhere} AND source_id = ? AND trajectory_id = ''`,
    );
    for (const [sourceId, expectedKeys] of sourceIdGroups.entries()) {
      const remaining = new Set(expectedKeys);
      for (const row of probeBySource.iterate(cutoff, ...fullFiltParams, sourceId) as Iterable<
        Record<string, unknown>
      >) {
        const key = resolveCanonicalScopedSessionKey(row);
        if (key && remaining.has(key)) {
          preWindowPromptSessionKeys.add(key);
          remaining.delete(key);
          if (remaining.size === 0) break;
        }
      }
    }
  }

  // 3. Probe trajectory_id sessions: fast indexed check via co-occurring db_file / source_id first,
  //    then narrow `lower(trajectory_id) IN (...)` fallback only for any still-unresolved trajectories.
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
      for (const row of stmt.iterate(cutoff, ...fullFiltParams, hintVal) as Iterable<Record<string, unknown>>) {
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
    const remainingTids = [
      ...new Set([...unresolvedTrajKeys].map((k) => trajTidByKey.get(k)).filter((v): v is string => Boolean(v))),
    ];
    if (remainingTids.length > 0) {
      const placeholders = remainingTids.map(() => '?').join(',');
      const probeRemainingTrajs = conn.prepare(
        `SELECT account_id, account_email_lower, env_kind, env_id, env_label, trajectory_id, source_id, db_file
                 FROM events
                 WHERE ${preSessWhere} AND trajectory_id <> '' AND lower(trajectory_id) IN (${placeholders})`,
      );
      for (const row of probeRemainingTrajs.iterate(cutoff, ...fullFiltParams, ...remainingTids) as Iterable<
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
