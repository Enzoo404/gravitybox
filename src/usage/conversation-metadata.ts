import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';

const requireFromHere = createRequire(import.meta.url);

function openReadOnlySqlite(dbPath: string): DatabaseSync {
  const { DatabaseSync: SqliteDatabaseSync } = requireFromHere('node:sqlite') as {
    DatabaseSync: new (location: string, options?: { readOnly?: boolean }) => DatabaseSync;
  };
  return new SqliteDatabaseSync(dbPath, { readOnly: true });
}

const EXACT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]+/g;
const MAX_TITLE_LEN = 160;
const MAX_WORKSPACE_NAME_LEN = 64;
const MAX_PARENT_DEPTH = 8;

export interface LocalConversationSummaryMeta {
  uuid: string;
  title?: string;
  workspaceName?: string;
  parentUuid?: string;
  agentName?: string;
}

export interface ConversationMetadataIndex {
  byUuid: ReadonlyMap<string, LocalConversationSummaryMeta>;
  parentMap: ReadonlyMap<string, string>;
  resolveRootUuid(uuid: string): string;
  getMeta(uuid: string): LocalConversationSummaryMeta | undefined;
}

const EMPTY_MAP = new Map<string, LocalConversationSummaryMeta>();
const EMPTY_PARENT_MAP = new Map<string, string>();

export const EMPTY_CONVERSATION_METADATA_INDEX: ConversationMetadataIndex = {
  byUuid: EMPTY_MAP,
  parentMap: EMPTY_PARENT_MAP,
  resolveRootUuid: (uuid: string) => uuid.trim().toLowerCase(),
  getMeta: () => undefined,
};

interface CachedMetadataEntry {
  dbPath: string;
  mtimeMs: number;
  size: number;
  walMtimeMs: number;
  walSize: number;
  index: ConversationMetadataIndex;
}

let cachedEntry: CachedMetadataEntry | null = null;

function sanitizeSingleLine(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function normalizeUuid(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().toLowerCase();
  return EXACT_UUID_RE.test(trimmed) ? trimmed : undefined;
}

/**
 * 仅提取工作区 URI 的末级目录名（例如 `gravitybox`），绝不暴露完整绝对路径或用户名。
 */
export function extractWorkspaceBasename(rawWorkspaceUris: unknown): string | undefined {
  if (typeof rawWorkspaceUris !== 'string') return undefined;
  const trimmed = rawWorkspaceUris.trim();
  if (!trimmed) return undefined;

  let candidates: string[] = [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        candidates = parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
      }
    } catch {
      candidates = [trimmed];
    }
  } else {
    candidates = trimmed
      .split(/[\r\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  for (const rawEntry of candidates) {
    let pathLike = rawEntry.trim();
    if (!pathLike) continue;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(pathLike)) {
      try {
        const parsedUrl = new URL(pathLike);
        pathLike = parsedUrl.pathname || '';
      } catch {
        pathLike = pathLike.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '');
      }
    }
    try {
      pathLike = decodeURIComponent(pathLike);
    } catch {
      // Keep raw percent-encoded text if malformed
    }
    const normalized = pathLike.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!normalized || normalized === '/' || /^\/?[a-z]:$/i.test(normalized)) continue;
    const segments = normalized.split('/').filter(Boolean);
    const last = segments[segments.length - 1];
    if (!last || /^[a-z]:$/i.test(last)) continue;
    const safe = sanitizeSingleLine(last, MAX_WORKSPACE_NAME_LEN);
    if (safe) return safe;
  }
  return undefined;
}

function buildMetadataIndex(
  byUuid: Map<string, LocalConversationSummaryMeta>,
  rawParentEdges: Map<string, string>,
): ConversationMetadataIndex {
  const resolvedRoots = new Map<string, string>();
  const resolveRootUuid = (rawUuid: string): string => {
    const start = rawUuid.trim().toLowerCase();
    if (!start) return '';
    const cached = resolvedRoots.get(start);
    if (cached !== undefined) return cached;
    let current = start;
    const visited = new Set<string>([start]);
    for (let depth = 0; depth < MAX_PARENT_DEPTH; depth += 1) {
      const parent = rawParentEdges.get(current);
      if (!parent || parent === current || visited.has(parent)) break;
      visited.add(parent);
      current = parent;
    }
    resolvedRoots.set(start, current);
    return current;
  };

  const parentMap = new Map<string, string>();
  for (const childUuid of rawParentEdges.keys()) {
    const rootUuid = resolveRootUuid(childUuid);
    if (rootUuid && rootUuid !== childUuid) {
      parentMap.set(childUuid, rootUuid);
    }
  }

  return {
    byUuid,
    parentMap,
    resolveRootUuid,
    getMeta: (uuid: string) => byUuid.get(uuid.trim().toLowerCase()),
  };
}

/**
 * 按需只读加载本机官方 `conversation_summaries.db` 的展示元数据（标题、工作区目录名、子智能体父子关系）。
 * 严禁写入、严禁落库、异常静默降级为空索引。
 */
export function loadConversationMetadataIndex(summariesDbPath?: string): ConversationMetadataIndex {
  const trimmedPath = typeof summariesDbPath === 'string' ? summariesDbPath.trim() : '';
  if (!trimmedPath) return EMPTY_CONVERSATION_METADATA_INDEX;

  let stat: { mtimeMs: number; size: number; walMtimeMs: number; walSize: number };
  try {
    const st = statSync(trimmedPath);
    if (!st.isFile() || st.size <= 0) return EMPTY_CONVERSATION_METADATA_INDEX;
    let walMtimeMs = 0;
    let walSize = 0;
    try {
      const walSt = statSync(`${trimmedPath}-wal`);
      if (walSt.isFile()) {
        walMtimeMs = walSt.mtimeMs;
        walSize = walSt.size;
      }
    } catch {
      // No active WAL file
    }
    stat = { mtimeMs: st.mtimeMs, size: st.size, walMtimeMs, walSize };
  } catch {
    return EMPTY_CONVERSATION_METADATA_INDEX;
  }

  if (
    cachedEntry &&
    cachedEntry.dbPath === trimmedPath &&
    cachedEntry.mtimeMs === stat.mtimeMs &&
    cachedEntry.size === stat.size &&
    cachedEntry.walMtimeMs === stat.walMtimeMs &&
    cachedEntry.walSize === stat.walSize
  ) {
    return cachedEntry.index;
  }

  let db: DatabaseSync | null = null;
  try {
    db = openReadOnlySqlite(trimmedPath);
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 250;');
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('conversation_summaries', 'conversation_parents')",
      )
      .all() as Array<{ name?: unknown }>;
    const tableSet = new Set(tables.map((t) => String(t.name ?? '')));
    if (tableSet.size === 0) return EMPTY_CONVERSATION_METADATA_INDEX;

    const byUuid = new Map<string, LocalConversationSummaryMeta>();
    const rawParentEdges = new Map<string, string>();

    if (tableSet.has('conversation_parents')) {
      const pCols = new Set(
        (db.prepare('PRAGMA table_info(conversation_parents)').all() as Array<{ name?: unknown }>).map((c) =>
          String(c.name ?? ''),
        ),
      );
      const childCol = pCols.has('conversation_id') ? 'conversation_id' : pCols.has('child_id') ? 'child_id' : '';
      const parentCol = pCols.has('parent_conversation_id')
        ? 'parent_conversation_id'
        : pCols.has('parent_id')
          ? 'parent_id'
          : '';
      if (childCol && parentCol) {
        const rows = db
          .prepare(`SELECT ${childCol} AS cid, ${parentCol} AS pid FROM conversation_parents`)
          .all() as Array<{
          cid?: unknown;
          pid?: unknown;
        }>;
        for (const row of rows) {
          const cid = normalizeUuid(row.cid);
          const pid = normalizeUuid(row.pid);
          if (cid && pid && cid !== pid) {
            rawParentEdges.set(cid, pid);
          }
        }
      }
    }

    if (tableSet.has('conversation_summaries')) {
      const cols = new Set(
        (db.prepare('PRAGMA table_info(conversation_summaries)').all() as Array<{ name?: unknown }>).map((c) =>
          String(c.name ?? ''),
        ),
      );
      const idCol = cols.has('conversation_id') ? 'conversation_id' : cols.has('id') ? 'id' : '';
      if (idCol) {
        const selectParts = [`${idCol} AS cid`];
        if (cols.has('title')) selectParts.push('title AS title');
        if (cols.has('workspace_uris')) selectParts.push('workspace_uris AS workspace_uris');
        const parentCol = cols.has('parent_conversation_id')
          ? 'parent_conversation_id'
          : cols.has('parent_id')
            ? 'parent_id'
            : '';
        if (parentCol) selectParts.push(`${parentCol} AS pid`);
        if (cols.has('agent_name')) selectParts.push('agent_name AS agent_name');

        const rows = db.prepare(`SELECT ${selectParts.join(', ')} FROM conversation_summaries`).all() as Array<{
          cid?: unknown;
          title?: unknown;
          workspace_uris?: unknown;
          pid?: unknown;
          agent_name?: unknown;
        }>;
        for (const row of rows) {
          const uuid = normalizeUuid(row.cid);
          if (!uuid) continue;
          const title = sanitizeSingleLine(row.title, MAX_TITLE_LEN);
          const workspaceName = extractWorkspaceBasename(row.workspace_uris);
          const parentUuid = normalizeUuid(row.pid);
          const agentName = sanitizeSingleLine(row.agent_name, 64);
          if (parentUuid && parentUuid !== uuid) {
            rawParentEdges.set(uuid, parentUuid);
          }
          byUuid.set(uuid, {
            uuid,
            ...(title ? { title } : {}),
            ...(workspaceName ? { workspaceName } : {}),
            ...(parentUuid && parentUuid !== uuid ? { parentUuid } : {}),
            ...(agentName ? { agentName } : {}),
          });
        }
      }
    }

    const index = buildMetadataIndex(byUuid, rawParentEdges);
    cachedEntry = {
      dbPath: trimmedPath,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      walMtimeMs: stat.walMtimeMs,
      walSize: stat.walSize,
      index,
    };
    return index;
  } catch {
    return EMPTY_CONVERSATION_METADATA_INDEX;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }
}

export function clearConversationMetadataCacheForTests(): void {
  cachedEntry = null;
}
