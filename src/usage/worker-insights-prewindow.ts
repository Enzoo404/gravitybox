import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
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

interface ScopedKeyTuple {
  account_id: unknown;
  account_email_lower: unknown;
  env_kind: unknown;
  env_id: unknown;
  env_label: unknown;
  trajectory_id: unknown;
  source_id: unknown;
  db_file: unknown;
}

function* iterateScopedKeyTuples(
  stmt: StatementSync,
  params: readonly SQLInputValue[],
): Generator<ScopedKeyTuple> {
  const arrayCapable = stmt as { setReturnArrays?: (enabled: boolean) => void };
  if (typeof arrayCapable.setReturnArrays === 'function') {
    arrayCapable.setReturnArrays(true);
    const scratch: ScopedKeyTuple = {
      account_id: '',
      account_email_lower: '',
      env_kind: '',
      env_id: '',
      env_label: '',
      trajectory_id: '',
      source_id: '',
      db_file: '',
    };
    for (const row of stmt.iterate(...params) as Iterable<unknown[]>) {
      scratch.account_id = row[0];
      scratch.account_email_lower = row[1];
      scratch.env_kind = row[2];
      scratch.env_id = row[3];
      scratch.env_label = row[4];
      scratch.trajectory_id = row[5];
      scratch.source_id = row[6];
      scratch.db_file = row[7];
      yield scratch;
    }
    return;
  }
  for (const row of stmt.iterate(...params) as Iterable<Record<string, unknown>>) {
    yield {
      account_id: row.account_id,
      account_email_lower: row.account_email_lower,
      env_kind: row.env_kind,
      env_id: row.env_id,
      env_label: row.env_label,
      trajectory_id: row.trajectory_id,
      source_id: row.source_id,
      db_file: row.db_file,
    };
  }
}

/**
 * Single-stage batched `json_each(?) CROSS JOIN events` probe using array-mode iteration:
 * replaces the Stage-1 `EXISTS` + Stage-2 N+1 per-key `stmt.iterate` loops with a single
 * indexed batch pass per 1000 keys while forcing SQLite to drive from `json_each` into `events`.
 */
function runBatchedJsonEachProbe(
  conn: DatabaseSync,
  values: readonly string[],
  sql: string,
  baseParams: readonly SQLInputValue[],
  onMatchedRow: (row: ScopedKeyTuple) => void,
): void {
  if (values.length === 0) return;
  const stmt = conn.prepare(sql);
  for (let i = 0; i < values.length; i += JSON_EACH_BATCH_SIZE) {
    const batch = values.slice(i, i + JSON_EACH_BATCH_SIZE);
    for (const row of iterateScopedKeyTuples(stmt, [JSON.stringify(batch), ...baseParams])) {
      onMatchedRow(row);
    }
  }
}

export interface PreWindowProbeSpec {
  srcTable: string;
  isV3: boolean;
  activeNonSynth: string;
  cutoff: number;
  asOfExclusiveSec: number;
  fullFiltClauses: readonly string[];
  fullFiltParams: readonly (string | number)[];
}

export interface PreWindowCandidateCollector {
  readonly inWinKeys: Set<string>;
  readonly localDbFileToKeys: Map<string, Set<string>>;
  readonly sourceIdGroups: Map<string, Set<string>>;
  readonly unresolvedTrajKeys: Set<string>;
  readonly trajTidToKeys: Map<string, Set<string>>;
  readonly trajHintDbFiles: Map<string, Set<string>>;
  readonly trajHintSources: Map<string, Set<string>>;
  needsFallbackScan: boolean;
  needsInWindowRescan: boolean;
  addRow(row: {
    account_id?: unknown;
    account_email_lower?: unknown;
    env_kind?: unknown;
    env_id?: unknown;
    env_label?: unknown;
    trajectory_id?: unknown;
    source_id?: unknown;
    db_file?: unknown;
  }): void;
}

export function createPreWindowCandidateCollector(
  isV3: boolean,
  collectTrajHints: boolean,
): PreWindowCandidateCollector {
  const inWinKeys = new Set<string>();
  const localDbFileToKeys = new Map<string, Set<string>>();
  const sourceIdGroups = new Map<string, Set<string>>();
  const unresolvedTrajKeys = new Set<string>();
  const trajTidToKeys = new Map<string, Set<string>>();
  const trajHintDbFiles = new Map<string, Set<string>>();
  const trajHintSources = new Map<string, Set<string>>();

  // 1-entry MRU dedup skips repeated hits for contiguous rows of the same session during streaming
  let hasLast = false;
  let lastAccId: unknown = '';
  let lastAccEmail: unknown = '';
  let lastEnvKind: unknown = '';
  let lastEnvId: unknown = '';
  let lastEnvLabel: unknown = '';
  let lastTrajId: unknown = '';
  let lastSourceId: unknown = '';
  let lastDbFile: unknown = '';

  const collector: PreWindowCandidateCollector = {
    inWinKeys,
    localDbFileToKeys,
    sourceIdGroups,
    unresolvedTrajKeys,
    trajTidToKeys,
    trajHintDbFiles,
    trajHintSources,
    needsFallbackScan: !isV3,
    needsInWindowRescan: false,
    addRow(row) {
      if (
        hasLast &&
        row.account_id === lastAccId &&
        row.account_email_lower === lastAccEmail &&
        row.env_kind === lastEnvKind &&
        row.env_id === lastEnvId &&
        row.env_label === lastEnvLabel &&
        row.trajectory_id === lastTrajId &&
        row.source_id === lastSourceId &&
        row.db_file === lastDbFile
      ) {
        return;
      }
      hasLast = true;
      lastAccId = row.account_id;
      lastAccEmail = row.account_email_lower;
      lastEnvKind = row.env_kind;
      lastEnvId = row.env_id;
      lastEnvLabel = row.env_label;
      lastTrajId = row.trajectory_id;
      lastSourceId = row.source_id;
      lastDbFile = row.db_file;

      // Streamed samples omit env_label; if an SSH row has an empty env_id without env_label,
      // fall back to full SQL in-window scan so env_label folding matches bit-for-bit.
      if (
        row.env_label === undefined &&
        String(row.env_kind ?? '') === 'ssh' &&
        !(typeof row.env_id === 'string' && row.env_id.trim())
      ) {
        collector.needsInWindowRescan = true;
        return;
      }

      const key = resolveCanonicalScopedSessionKey(row);
      if (!key) return;
      const alreadySeen = inWinKeys.has(key);
      if (alreadySeen && !collectTrajHints) return;
      inWinKeys.add(key);
      if (collector.needsFallbackScan) return;

      const rawTid = typeof row.trajectory_id === 'string' ? row.trajectory_id : '';
      const tidLower = rawTid.trim().toLowerCase();
      const rawDbFile = typeof row.db_file === 'string' ? row.db_file : '';
      const dbFileLower = rawDbFile.trim().toLowerCase();
      const rawSourceId = typeof row.source_id === 'string' ? row.source_id : '';
      const trimmedSourceId = rawSourceId.trim();

      if (tidLower) {
        // Non-trimmed trajectory_id cannot match lower(trajectory_id) without trim
        if (rawTid.toLowerCase() !== tidLower) {
          collector.needsFallbackScan = true;
          return;
        }
        unresolvedTrajKeys.add(key);
        addKeyToMapSet(trajTidToKeys, tidLower, key);
        if (collectTrajHints) {
          if (rawDbFile && dbFileLower !== 'token_usage_archive.db') {
            addKeyToMapSet(trajHintDbFiles, rawDbFile, key);
          }
          if (rawSourceId) {
            addKeyToMapSet(trajHintSources, rawSourceId, key);
          }
        }
        return;
      }
      if (alreadySeen) return;
      const uuidMatch = dbFileLower === 'token_usage_archive.db' ? null : dbFileLower.match(SESSION_UUID_DB_RE);
      if (uuidMatch?.[1]) {
        if (rawDbFile !== dbFileLower) {
          collector.needsFallbackScan = true;
          return;
        }
        const uuid = uuidMatch[1];
        const altDbFile = rawDbFile.endsWith('.db') ? `${uuid}.pb` : `${uuid}.db`;
        addKeyToMapSet(localDbFileToKeys, rawDbFile, key);
        addKeyToMapSet(localDbFileToKeys, altDbFile, key);
        return;
      }
      if (trimmedSourceId) {
        if (rawSourceId !== trimmedSourceId) {
          collector.needsFallbackScan = true;
          return;
        }
        addKeyToMapSet(sourceIdGroups, trimmedSourceId, key);
        return;
      }
      collector.needsFallbackScan = true;
    },
  };

  return collector;
}

/**
 * Execute pre-window reverse probes from an already-populated `PreWindowCandidateCollector`
 * (either populated from a post-stream single pass or from the pre-stream `SELECT DISTINCT` scan).
 */
export function probePreWindowPromptSessionKeysFromCollector(
  conn: DatabaseSync,
  spec: PreWindowProbeSpec,
  collector: PreWindowCandidateCollector,
  preWindowPromptSessionKeys: Set<string>,
): void {
  if (collector.needsInWindowRescan) {
    probePreWindowPromptSessionKeys({
      conn,
      ...spec,
      preWindowPromptSessionKeys,
    });
    return;
  }

  const { srcTable, isV3, activeNonSynth, cutoff, fullFiltClauses, fullFiltParams } = spec;
  const {
    inWinKeys,
    localDbFileToKeys,
    sourceIdGroups,
    unresolvedTrajKeys,
    trajTidToKeys,
    trajHintDbFiles,
    trajHintSources,
    needsFallbackScan,
  } = collector;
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
    const stmt = conn.prepare(
      `SELECT DISTINCT account_id, account_email_lower, env_kind, env_id, env_label, trajectory_id, source_id, db_file
       FROM ${srcTable}
       WHERE ${preSessWhere}`,
    );
    for (const row of iterateScopedKeyTuples(stmt, preSessParams)) {
      const key = resolveCanonicalScopedSessionKey(row);
      if (key && inWinKeys.has(key)) preWindowPromptSessionKeys.add(key);
    }
    return;
  }

  // 1. Single-stage batched probe for local UUID sessions via `events_active_db_file`
  if (localDbFileToKeys.size > 0) {
    runBatchedJsonEachProbe(
      conn,
      [...localDbFileToKeys.keys()],
      `SELECT DISTINCT events.account_id, events.account_email_lower, events.env_kind, events.env_id, events.env_label, events.trajectory_id, events.source_id, events.db_file
       FROM json_each(?) j
       CROSS JOIN events
       WHERE ${preSessWhere} AND events.db_file = j.value AND events.trajectory_id = ''`,
      preSessParams,
      (row) => {
        const key = resolveCanonicalScopedSessionKey(row);
        if (key && inWinKeys.has(key)) preWindowPromptSessionKeys.add(key);
      },
    );
  }

  // 2. Single-stage batched probe for source_id-scoped sessions via `events_source_gen`
  if (sourceIdGroups.size > 0) {
    runBatchedJsonEachProbe(
      conn,
      [...sourceIdGroups.keys()],
      `SELECT DISTINCT events.account_id, events.account_email_lower, events.env_kind, events.env_id, events.env_label, events.trajectory_id, events.source_id, events.db_file
       FROM json_each(?) j
       CROSS JOIN events
       WHERE ${preSessWhere} AND events.source_id = j.value AND events.trajectory_id = ''`,
      preSessParams,
      (row) => {
        const key = resolveCanonicalScopedSessionKey(row);
        if (key && inWinKeys.has(key)) preWindowPromptSessionKeys.add(key);
      },
    );
  }

  // 3. Single-stage batched probe for trajectory_id sessions via `events_active_traj_time` (when available)
  //    or graceful read-only fallback via co-occurring db_file/source_id hints on older v3 ledgers.
  if (unresolvedTrajKeys.size > 0) {
    if (hasTrajIndex) {
      runBatchedJsonEachProbe(
        conn,
        [...trajTidToKeys.keys()],
        `SELECT DISTINCT events.account_id, events.account_email_lower, events.env_kind, events.env_id, events.env_label, events.trajectory_id, events.source_id, events.db_file
         FROM json_each(?) j
         CROSS JOIN events
         WHERE ${preSessWhere} AND events.trajectory_id <> '' AND lower(events.trajectory_id) = j.value`,
        preSessParams,
        (row) => {
          const key = resolveCanonicalScopedSessionKey(row);
          if (key && unresolvedTrajKeys.has(key)) {
            preWindowPromptSessionKeys.add(key);
            unresolvedTrajKeys.delete(key);
          }
        },
      );
      return;
    }

    // Legacy read-only v3 DB without `events_active_traj_time`: batched hint-based probing
    const probeTrajHints = (column: 'db_file' | 'source_id', hintMap: Map<string, Set<string>>) => {
      if (unresolvedTrajKeys.size === 0 || hintMap.size === 0) return;
      const hintValues: string[] = [];
      for (const [hintVal, hintKeys] of hintMap.entries()) {
        for (const k of hintKeys) {
          if (unresolvedTrajKeys.has(k)) {
            hintValues.push(hintVal);
            break;
          }
        }
      }
      if (hintValues.length === 0) return;
      runBatchedJsonEachProbe(
        conn,
        hintValues,
        `SELECT DISTINCT events.account_id, events.account_email_lower, events.env_kind, events.env_id, events.env_label, events.trajectory_id, events.source_id, events.db_file
         FROM json_each(?) j
         CROSS JOIN events
         WHERE ${preSessWhere} AND events.${column} = j.value AND events.trajectory_id <> ''`,
        preSessParams,
        (row) => {
          const key = resolveCanonicalScopedSessionKey(row);
          if (key && unresolvedTrajKeys.has(key)) {
            preWindowPromptSessionKeys.add(key);
            unresolvedTrajKeys.delete(key);
          }
        },
      );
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
        const stmt = conn.prepare(
          `SELECT DISTINCT account_id, account_email_lower, env_kind, env_id, env_label, trajectory_id, source_id, db_file
           FROM events
           WHERE ${preSessWhere} AND trajectory_id <> '' AND lower(trajectory_id) IN (${placeholders})`,
        );
        for (const row of iterateScopedKeyTuples(stmt, [...preSessParams, ...remainingTids])) {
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

/**
 * P4 & PERF-1: Single-stage set-based reverse probe of pre-window prompt sessions using
 * `events_active_db_file`, `events_source_gen`, and `events_active_traj_time` indexes
 * with `json_each(?) CROSS JOIN events`, preserving 100% set equivalence with full
 * pre-window `SELECT DISTINCT` scanning and read-only compatibility on older v3 ledgers.
 */
export function probePreWindowPromptSessionKeys(params: PreWindowProbeSpec & {
  conn: DatabaseSync;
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
  const hasTrajIndex = isV3 && hasSqliteIndex(conn, 'events_active_traj_time');
  const collector = createPreWindowCandidateCollector(isV3, isV3 && !hasTrajIndex);
  const inWinWhere = [activeNonSynth, 'timestamp >= ?', 'timestamp < ?', ...fullFiltClauses].join(' AND ');
  const stmt = conn.prepare(
    `SELECT DISTINCT account_id, account_email_lower, env_kind, env_id, env_label, trajectory_id, source_id, db_file
     FROM ${srcTable}
     WHERE ${inWinWhere}`,
  );
  for (const row of iterateScopedKeyTuples(stmt, [cutoff, asOfExclusiveSec, ...fullFiltParams])) {
    collector.addRow(row);
  }
  probePreWindowPromptSessionKeysFromCollector(conn, params, collector, preWindowPromptSessionKeys);
}
