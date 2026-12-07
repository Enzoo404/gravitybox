import { execFile } from 'node:child_process';
import { existsSync, type Dirent } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { WorkspaceProjectSortOrder } from './workspace-prefs.js';
import {
  collectLanguageServerCandidates,
  extractCsrfTokenFromCommand,
  extractCsrfTokenFromPsEnv,
  localRpcFetch,
  type ExecFileLike,
} from './account-probe.js';
import {
  applicationTarget,
  matchingTargetForLanguageServerCommand,
  resolveBundleLayout,
  type ApplicationTarget,
} from './application-target.js';
import { inspectBundle, resolveVerifiedLanguageServerPorts } from './discovery.js';
import { isWindows, lsInspect, pathsEqual, type Win32LsProcess } from './platform/index.js';
import {
  ANTIGRAVITY_CSRF_HEADER,
  CONNECT_PROTOCOL_HEADER,
  CONVERSATION_RPC_METHODS,
  LS_RPC_METHODS,
  conversationRpcPath,
  lsRpcPath,
} from './upstream/ls-protocol.js';

const execFileAsync = promisify(execFile);
const defaultExecFile: ExecFileLike = (file, args, options) =>
  execFileAsync(file, args, { encoding: 'utf8', ...options });

export const UNASSIGNED_PROJECT_ID = 'outside-of-project';
export const DEFAULT_CONVERSATION_PAGE_SIZE = 30;
export const MAX_CONVERSATION_PAGE_SIZE = 100;
const MAX_PROJECT_FILE_BYTES = 2 * 1024 * 1024;
const SQLITE_OFFSET_TOKEN_PREFIX = 'sqlite_offset:';

export interface WorkspaceProject {
  id: string;
  projectIds: string[];
  name: string;
  folderPaths: string[];
  primaryFolder: string;
  mtimeMs: number;
  lastConversationTimeMs: number;
  isVirtualUnassigned: boolean;
}

export interface WorkspaceConversation {
  id: string;
  projectId: string;
  title: string;
  summary: string;
  runState: string;
  isRunning: boolean;
  pinned: boolean;
  starred: boolean;
  archived: boolean;
  createTime: string;
  updateTime: string;
  updateTimeMs: number;
}

export interface WorkspaceConversationPage {
  projectId: string;
  conversations: WorkspaceConversation[];
  nextPageToken: string;
  autoSelectedConversationId: string | null;
}

export type LocalConversationRpcFetch = (
  protocol: 'http' | 'https',
  port: number,
  path: string,
  csrfToken: string,
  body?: string,
  timeoutMs?: number,
  extraHeaders?: Record<string, string>
) => Promise<any>;

export interface WorkspaceServiceDeps {
  geminiDir?: string;
  target?: ApplicationTarget;
  lsInspectImpl?: () => Promise<Win32LsProcess[]>;
  execFileImpl?: ExecFileLike;
  rpcFetchImpl?: LocalConversationRpcFetch;
  isWindowsPlatform?: boolean;
  summariesDbPath?: string;
}

function parseFolderUriToPath(rawUri: unknown): string {
  if (typeof rawUri !== 'string' || !rawUri.trim()) return '';
  const trimmed = rawUri.trim();
  if (!trimmed.startsWith('file://')) return trimmed;
  try {
    return fileURLToPath(trimmed);
  } catch {
    try {
      return decodeURIComponent(trimmed.replace(/^file:\/\/\//i, '').replace(/^file:\/\//i, ''));
    } catch {
      return trimmed;
    }
  }
}

function extractFolderPathsFromProjectDoc(doc: any): string[] {
  const resources = doc?.projectResources?.resources;
  if (!Array.isArray(resources)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const res of resources) {
    if (!res || typeof res !== 'object') continue;
    const rawUri =
      res?.gitFolder?.folderUri ??
      res?.folder?.folderUri ??
      res?.localFolder?.folderUri ??
      res?.folderUri ??
      '';
    const parsed = parseFolderUriToPath(rawUri);
    if (parsed && !seen.has(parsed)) {
      seen.add(parsed);
      out.push(parsed);
    }
  }
  return out;
}

function normalizeFolderPathKey(folderPath: string, isWinPlatform = isWindows()): string {
  const unified = String(folderPath || '').trim().replaceAll('\\', '/');
  if (!unified) return '';
  // 保留 Windows 盘符根如 "d:/"，其余路径去掉末尾多余斜杠
  const trimmedTrailing = /^[a-zA-Z]:\/$/.test(unified) || unified === '/'
    ? unified
    : unified.replace(/\/+$/, '');
  return isWinPlatform ? trimmedTrailing.toLowerCase() : trimmedTrailing;
}

const TRAILING_NUMERIC_SUFFIX_RE = /^(.+?)\s+\d+$/;

function pickCleanProjectName(candidates: Array<{ name: string; primaryFolder: string; id: string }>): string {
  const nonNumbered = candidates.find((c) => !TRAILING_NUMERIC_SUFFIX_RE.test(c.name));
  if (nonNumbered) return nonNumbered.name;
  const first = candidates[0];
  if (!first) return '';
  const folderBase = first.primaryFolder ? basename(first.primaryFolder.replace(/[\\/]+$/, '')) : '';
  const match = TRAILING_NUMERIC_SUFFIX_RE.exec(first.name);
  const prefix = match && typeof match[1] === 'string' ? match[1].trim() : '';
  if (prefix && folderBase && prefix.toLowerCase() === folderBase.toLowerCase()) {
    return folderBase;
  }
  return first.name;
}

async function readProjectConversationStats(
  summariesDbPath: string
): Promise<Map<string, { count: number; lastConversationTimeMs: number }>> {
  const stats = new Map<string, { count: number; lastConversationTimeMs: number }>();
  if (!summariesDbPath || !existsSync(summariesDbPath)) return stats;
  let db: DatabaseSync | undefined;
  try {
    const { DatabaseSync: SqliteDatabaseSync } = await import('node:sqlite');
    db = new SqliteDatabaseSync(summariesDbPath, { readOnly: true, timeout: 1000 });
    const rows = db.prepare(`
      SELECT project_id, COUNT(*) AS cnt, MAX(last_modified_time) AS last_ts
      FROM conversation_summaries
      WHERE parent_conversation_id = ''
      GROUP BY project_id
    `).all() as Array<{ project_id?: unknown; cnt?: unknown; last_ts?: unknown }>;
    for (const row of rows) {
      const pid = typeof row.project_id === 'string' ? row.project_id.trim() : '';
      if (!pid) continue;
      const count = Number(row.cnt) || 0;
      const lastConversationTimeMs = parseTimestampMs(row.last_ts);
      stats.set(pid, { count, lastConversationTimeMs });
    }
  } catch {
    // 统计查询异常时安全回退空 Map，不影响项目列表展示
  } finally {
    try {
      db?.close();
    } catch {}
  }
  return stats;
}

export function sortWorkspaceProjects(
  projects: readonly WorkspaceProject[],
  sortOrder: WorkspaceProjectSortOrder = 'recent_desc'
): WorkspaceProject[] {
  const real: WorkspaceProject[] = [];
  const unassigned: WorkspaceProject[] = [];
  for (const p of projects) {
    if (p.isVirtualUnassigned) unassigned.push(p);
    else real.push(p);
  }

  real.sort((a, b) => {
    if (sortOrder === 'name_asc') {
      const cmp = a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
      return cmp !== 0 ? cmp : b.lastConversationTimeMs - a.lastConversationTimeMs;
    }
    if (sortOrder === 'name_desc') {
      const cmp = b.name.localeCompare(a.name, undefined, { sensitivity: 'base', numeric: true });
      return cmp !== 0 ? cmp : b.lastConversationTimeMs - a.lastConversationTimeMs;
    }
    if (sortOrder === 'recent_asc') {
      const aHas = a.lastConversationTimeMs > 0;
      const bHas = b.lastConversationTimeMs > 0;
      if (aHas !== bHas) return aHas ? -1 : 1;
      if (a.lastConversationTimeMs !== b.lastConversationTimeMs) {
        return a.lastConversationTimeMs - b.lastConversationTimeMs;
      }
      if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs;
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
    }
    // 默认 'recent_desc'：最近有对话的排在前面
    if (b.lastConversationTimeMs !== a.lastConversationTimeMs) {
      return b.lastConversationTimeMs - a.lastConversationTimeMs;
    }
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
  });

  return real.concat(unassigned);
}

/**
 * 读取本地 ~/.gemini/config/projects/*.json 列出全部真实项目：
 * - 自动排除插件 sidecar 虚拟条目
 * - 同物理路径的重复项目记录自动合并为一个展示项（保留全部关联 projectIds 供查询全部历史会话）
 * - 融合本地 conversation_summaries.db 对话时间统计并按指定方式排序，底部固定「无项目」虚拟分组
 */
export async function listLocalProjects(
  geminiDir: string = process.env.GRAVITYBOX_GEMINI_DIR || process.env.GEMINI_DIR || join(homedir(), '.gemini'),
  options: { summariesDbPath?: string; sortOrder?: WorkspaceProjectSortOrder; isWindowsPlatform?: boolean } = {}
): Promise<WorkspaceProject[]> {
  const projectsDir = join(geminiDir, 'config', 'projects');
  const summariesDbPath = options.summariesDbPath ?? join(geminiDir, 'antigravity', 'conversation_summaries.db');
  const sortOrder = options.sortOrder ?? 'recent_desc';
  const isWin = options.isWindowsPlatform ?? isWindows();

  let entries: Dirent[] = [];
  try {
    entries = await readdir(projectsDir, { withFileTypes: true });
  } catch {
    entries = [];
  }

  interface RawProjectEntry {
    id: string;
    name: string;
    folderPaths: string[];
    primaryFolder: string;
    mtimeMs: number;
    chatCount: number;
    lastConversationTimeMs: number;
    groupKey: string;
  }

  const convStats = await readProjectConversationStats(summariesDbPath);
  const grouped = new Map<string, RawProjectEntry[]>();

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const filePath = join(projectsDir, entry.name);
    try {
      const st = await lstat(filePath);
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_PROJECT_FILE_BYTES) continue;
      const raw = await readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      // 排除扩展内置 sidecar（如 swarm_board / compose-preview / device-hub）
      if (parsed?.sidecar && typeof parsed.sidecar === 'object') continue;
      const id = typeof parsed?.id === 'string' && parsed.id.trim()
        ? parsed.id.trim()
        : entry.name.replace(/\.json$/i, '');
      if (!id || id === UNASSIGNED_PROJECT_ID) continue;
      const name = typeof parsed?.name === 'string' && parsed.name.trim() ? parsed.name.trim() : id;
      const folderPaths = extractFolderPathsFromProjectDoc(parsed);
      const primaryFolder = folderPaths[0] ?? '';
      const pathKey = primaryFolder ? normalizeFolderPathKey(primaryFolder, isWin) : '';
      const groupKey = pathKey ? `path:${pathKey}` : `id:${id}`;
      const stat = convStats.get(id);
      const item: RawProjectEntry = {
        id,
        name,
        folderPaths,
        primaryFolder,
        mtimeMs: Number.isFinite(st.mtimeMs) ? st.mtimeMs : 0,
        chatCount: stat?.count ?? 0,
        lastConversationTimeMs: stat?.lastConversationTimeMs ?? 0,
        groupKey,
      };
      const bucket = grouped.get(groupKey);
      if (bucket) bucket.push(item);
      else grouped.set(groupKey, [item]);
    } catch {
      // 跳过损坏或无法解析的单条项目配置，避免影响整体项目列表加载
    }
  }

  const projects: WorkspaceProject[] = [];
  for (const bucket of grouped.values()) {
    bucket.sort((a, b) => {
      if (b.lastConversationTimeMs !== a.lastConversationTimeMs) {
        return b.lastConversationTimeMs - a.lastConversationTimeMs;
      }
      if (b.chatCount !== a.chatCount) return b.chatCount - a.chatCount;
      const aNum = TRAILING_NUMERIC_SUFFIX_RE.test(a.name);
      const bNum = TRAILING_NUMERIC_SUFFIX_RE.test(b.name);
      if (aNum !== bNum) return aNum ? 1 : -1;
      if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
      return a.id.localeCompare(b.id);
    });
    const primary = bucket[0]!;
    const mergedIds: string[] = [];
    const seenIds = new Set<string>();
    let maxMtime = 0;
    let maxConvTime = 0;
    for (const item of bucket) {
      if (!seenIds.has(item.id)) {
        seenIds.add(item.id);
        mergedIds.push(item.id);
      }
      if (item.mtimeMs > maxMtime) maxMtime = item.mtimeMs;
      if (item.lastConversationTimeMs > maxConvTime) maxConvTime = item.lastConversationTimeMs;
    }
    projects.push({
      id: primary.id,
      projectIds: mergedIds,
      name: pickCleanProjectName(bucket),
      folderPaths: primary.folderPaths,
      primaryFolder: primary.primaryFolder,
      mtimeMs: maxMtime,
      lastConversationTimeMs: maxConvTime,
      isVirtualUnassigned: false,
    });
  }

  const unassignedStat = convStats.get(UNASSIGNED_PROJECT_ID);
  const emptyStat = convStats.get('');
  const cliStat = convStats.get('default-cli-project');
  const unassignedLastConv = Math.max(
    unassignedStat?.lastConversationTimeMs ?? 0,
    emptyStat?.lastConversationTimeMs ?? 0,
    cliStat?.lastConversationTimeMs ?? 0
  );

  projects.push({
    id: UNASSIGNED_PROJECT_ID,
    projectIds: [UNASSIGNED_PROJECT_ID],
    name: UNASSIGNED_PROJECT_ID,
    folderPaths: [],
    primaryFolder: '',
    mtimeMs: 0,
    lastConversationTimeMs: unassignedLastConv,
    isVirtualUnassigned: true,
  });

  return sortWorkspaceProjects(projects, sortOrder);
}

function parseTimestampMs(raw: unknown): number {
  if (typeof raw !== 'string' || !raw.trim()) return 0;
  // 兼容 SQLite datetime 字符串（如 "2026-12-07 01:58:09.3113374+00:00"）
  const normalized = raw.includes(' ') && !raw.includes('T') ? raw.replace(' ', 'T') : raw;
  const ts = Date.parse(normalized);
  return Number.isFinite(ts) ? ts : 0;
}

export function normalizeConversationRecord(raw: any): WorkspaceConversation | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) return null;
  const meta = raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {};
  if (typeof meta.parentConversationId === 'string' && meta.parentConversationId.trim()) {
    return null;
  }
  const annotations = raw.annotations && typeof raw.annotations === 'object' ? raw.annotations : {};
  const state = raw.state && typeof raw.state === 'object' ? raw.state : {};
  const summary = typeof state.summary === 'string' ? state.summary.trim() : '';
  const titleRaw = typeof annotations.title === 'string' ? annotations.title.trim() : '';
  const title = titleRaw || summary || id;
  const runState = typeof state.runState === 'string' ? state.runState.trim() : 'RUN_STATE_IDLE';
  const createTime = typeof meta.createTime === 'string' ? meta.createTime : '';
  const updateTime = typeof state.updateTime === 'string' && state.updateTime ? state.updateTime : createTime;
  return {
    id,
    projectId: typeof meta.projectId === 'string' && meta.projectId.trim() ? meta.projectId.trim() : UNASSIGNED_PROJECT_ID,
    title,
    summary,
    runState,
    isRunning: runState === 'RUN_STATE_RUNNING',
    pinned: annotations.pinned === true,
    starred: annotations.starred === true,
    archived: annotations.archived === true,
    createTime,
    updateTime,
    updateTimeMs: parseTimestampMs(updateTime),
  };
}

export function sortWorkspaceConversations(conversations: readonly WorkspaceConversation[]): WorkspaceConversation[] {
  return [...conversations].sort((a, b) => {
    if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (b.updateTimeMs !== a.updateTimeMs) return b.updateTimeMs - a.updateTimeMs;
    return a.id.localeCompare(b.id);
  });
}

/**
 * 切换项目时自动选中规则：
 * 1. 优先选择最近更新的进行中会话（RUN_STATE_RUNNING）
 * 2. 无进行中会话时选择最近更新的非归档历史会话（兜底选第一条）
 */
export function pickAutoSelectedConversation(conversations: readonly WorkspaceConversation[]): string | null {
  if (!conversations.length) return null;
  let bestRunning: WorkspaceConversation | null = null;
  let bestLatest: WorkspaceConversation | null = null;
  for (const conv of conversations) {
    if (conv.isRunning && (!bestRunning || conv.updateTimeMs > bestRunning.updateTimeMs)) {
      bestRunning = conv;
    }
    if (!conv.archived && (!bestLatest || conv.updateTimeMs > bestLatest.updateTimeMs)) {
      bestLatest = conv;
    }
  }
  return bestRunning?.id ?? bestLatest?.id ?? conversations[0]?.id ?? null;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

interface VerifiedConversationEndpoint {
  pid: number;
  port: number;
  protocol: 'http' | 'https';
  csrfToken: string;
  verifiedAtMs: number;
}

interface LiveTrajectoryMeta {
  isRunning: boolean;
  summary: string;
  lastModifiedTime: string;
  annotationsTitle: string;
  pinned?: boolean;
  archived?: boolean;
}

const ENDPOINT_CACHE_TTL_MS = 15_000;

/**
 * 提供项目清单读取与高性能分页会话查询/创建/更新：
 * - 分页查询优先读取本地只读 SQLite (`conversation_summaries.db`) 并融合 12ms 实时轨迹状态，避免千级历史下 RPC 全量过滤超时；
 * - 无本地 SQLite（或单测 mock RPC 场景）时自动走官方 `ConversationService/ListConversations`；
 * - 新建会话与更新注解（置顶/归档）严格调用官方 `ConversationService`。
 */
export class WorkspaceService {
  private readonly geminiDir: string;
  private readonly summariesDbPath: string;
  private readonly target: ApplicationTarget;
  private readonly lsInspectImpl?: () => Promise<Win32LsProcess[]>;
  private readonly execFileImpl: ExecFileLike;
  private readonly rpcFetchImpl: LocalConversationRpcFetch;
  private readonly useWindowsInspect: boolean;
  private readonly hasExplicitSummariesDbPath: boolean;
  private cachedEndpoint: VerifiedConversationEndpoint | null = null;
  private readonly annotationOverrides = new Map<string, { pinned?: boolean; archived?: boolean; title?: string }>();
  private readonly recentCreatedByProject = new Map<string, WorkspaceConversation[]>();
  private archivedCache: { ids: Set<string>; expiresAtMs: number } | null = null;
  private aliasMapCache: { byId: Map<string, string[]>; expiresAtMs: number } | null = null;
  private readonly recentProjectActivityMs = new Map<string, number>();

  constructor(deps: WorkspaceServiceDeps = {}) {
    this.geminiDir =
      deps.geminiDir || process.env.GRAVITYBOX_GEMINI_DIR || process.env.GEMINI_DIR || join(homedir(), '.gemini');
    this.summariesDbPath = deps.summariesDbPath ?? join(this.geminiDir, 'antigravity', 'conversation_summaries.db');
    this.hasExplicitSummariesDbPath = Boolean(deps.summariesDbPath);
    this.target = deps.target ?? applicationTarget();
    this.lsInspectImpl = deps.lsInspectImpl;
    this.execFileImpl = deps.execFileImpl ?? defaultExecFile;
    this.rpcFetchImpl = deps.rpcFetchImpl ?? localRpcFetch;
    this.useWindowsInspect = deps.isWindowsPlatform ?? isWindows();
  }

  public clearEndpointCache(): void {
    this.cachedEndpoint = null;
  }

  private recordProjectActivity(projectIds: readonly string[], timestampMs: number): void {
    if (!Number.isFinite(timestampMs) || timestampMs <= 0) return;
    for (const rawId of projectIds) {
      const pid = typeof rawId === 'string' ? rawId.trim() : '';
      if (!pid) continue;
      const prev = this.recentProjectActivityMs.get(pid) || 0;
      if (timestampMs > prev) {
        this.recentProjectActivityMs.set(pid, timestampMs);
      }
    }
  }

  public async listProjects(sortOrder: WorkspaceProjectSortOrder = 'recent_desc'): Promise<WorkspaceProject[]> {
    const projects = await listLocalProjects(this.geminiDir, {
      summariesDbPath: this.summariesDbPath,
      sortOrder,
      isWindowsPlatform: this.useWindowsInspect,
    });
    let updatedActivity = false;
    if (this.recentProjectActivityMs.size > 0) {
      for (const proj of projects) {
        let maxTs = proj.lastConversationTimeMs;
        for (const pid of proj.projectIds) {
          const recentTs = this.recentProjectActivityMs.get(pid) || 0;
          if (recentTs > maxTs) {
            maxTs = recentTs;
          }
        }
        if (maxTs > proj.lastConversationTimeMs) {
          proj.lastConversationTimeMs = maxTs;
          updatedActivity = true;
        }
      }
    }
    const sortedProjects = updatedActivity ? sortWorkspaceProjects(projects, sortOrder) : projects;
    const byId = new Map<string, string[]>();
    for (const p of sortedProjects) {
      for (const pid of p.projectIds) {
        byId.set(pid, p.projectIds);
      }
    }
    this.aliasMapCache = { byId, expiresAtMs: Date.now() + 10_000 };
    return sortedProjects;
  }

  private async resolveAliasProjectIds(projectId: string, provided?: readonly string[]): Promise<string[]> {
    const clean = new Set<string>();
    if (projectId) clean.add(projectId);
    if (Array.isArray(provided)) {
      for (const item of provided) {
        if (typeof item === 'string' && item.trim()) clean.add(item.trim());
      }
    }
    if (clean.size > 1 || projectId === UNASSIGNED_PROJECT_ID) {
      return [...clean];
    }
    const now = Date.now();
    if (!this.aliasMapCache || this.aliasMapCache.expiresAtMs <= now) {
      await this.listProjects();
    }
    const mapped = this.aliasMapCache?.byId.get(projectId);
    if (mapped) {
      for (const pid of mapped) clean.add(pid);
    }
    return [...clean];
  }

  private buildHeaders(csrfToken: string): Record<string, string> {
    return {
      [CONNECT_PROTOCOL_HEADER]: '1',
      [ANTIGRAVITY_CSRF_HEADER]: csrfToken,
    };
  }

  private async probeEndpointPort(
    pid: number,
    csrfToken: string,
    ports: readonly number[],
    preferredProtocol?: 'http' | 'https'
  ): Promise<VerifiedConversationEndpoint | null> {
    const protocols: Array<'http' | 'https'> = preferredProtocol
      ? [preferredProtocol, preferredProtocol === 'http' ? 'https' : 'http']
      : ['http', 'https'];
    const probePath = lsRpcPath(LS_RPC_METHODS.GET_ALL_CASCADE_TRAJECTORIES);
    const headers = this.buildHeaders(csrfToken);
    const candidates: Array<{ port: number; protocol: 'http' | 'https' }> = [];
    for (const port of ports) {
      if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
      for (const protocol of protocols) {
        candidates.push({ port, protocol });
      }
    }
    if (candidates.length === 0) return null;

    try {
      return await Promise.any(
        candidates.map(async ({ port, protocol }) => {
          try {
            const data = await this.rpcFetchImpl(protocol, port, probePath, csrfToken, '{}', 1200, headers);
            if (data && typeof data === 'object' && ('trajectorySummaries' in data || Array.isArray(data.conversations))) {
              return { pid, port, protocol, csrfToken, verifiedAtMs: Date.now() };
            }
          } catch {
            // 仅实现 ListConversations 的 mock 或未就绪端口继续尝试 ListConversations 探测
          }
          // 某些测试 mock 只响应 ListConversations，补探一次轻量 pageSize=1
          try {
            const listPath = conversationRpcPath(CONVERSATION_RPC_METHODS.LIST_CONVERSATIONS);
            const listData = await this.rpcFetchImpl(
              protocol,
              port,
              listPath,
              csrfToken,
              JSON.stringify({ pageSize: 1 }),
              1200,
              headers
            );
            if (listData && typeof listData === 'object' && Array.isArray(listData.conversations)) {
              return { pid, port, protocol, csrfToken, verifiedAtMs: Date.now() };
            }
          } catch {
            // 探测失败交给 Promise.any 汇总
          }
          throw new Error('probe_mismatch');
        })
      );
    } catch {
      return null;
    }
  }

  private async resolveConversationEndpoint(): Promise<VerifiedConversationEndpoint | null> {
    const now = Date.now();
    if (
      this.cachedEndpoint &&
      now - this.cachedEndpoint.verifiedAtMs < ENDPOINT_CACHE_TTL_MS &&
      (this.lsInspectImpl !== undefined || isPidAlive(this.cachedEndpoint.pid))
    ) {
      return this.cachedEndpoint;
    }

    const useRealBundleCheck = this.rpcFetchImpl === localRpcFetch;

    if (this.lsInspectImpl || (this.useWindowsInspect && !this.lsInspectImpl)) {
      const inspectFn = this.lsInspectImpl ?? (() => lsInspect());
      const layout = resolveBundleLayout(this.target.appPath);
      const processes = await inspectFn().catch(() => [] as Win32LsProcess[]);
      const verifiedApps = new Set<string>();
      for (const proc of processes) {
        if (!Number.isSafeInteger(proc.pid) || proc.pid <= 0) continue;
        let matchedTarget: ApplicationTarget | null = null;
        if (proc.exePath && pathsEqual(proc.exePath, layout.languageServerPath, 'win32')) {
          const dataDirMatch = proc.cmdLine?.match(/(?:^|\s)--app_data_dir(?:=|\s+)(?:"([^"]+)"|([^\s"]+))/);
          const dataDirectory = dataDirMatch?.[1] ?? dataDirMatch?.[2];
          if (!dataDirectory || dataDirectory === this.target.dataDirectoryName) {
            matchedTarget = this.target;
          }
        }
        if (!matchedTarget && proc.cmdLine) {
          const cmdMatched = matchingTargetForLanguageServerCommand(proc.cmdLine, this.target);
          if (cmdMatched) {
            const matchedLayout = resolveBundleLayout(cmdMatched.appPath);
            if (!proc.exePath || pathsEqual(proc.exePath, matchedLayout.languageServerPath, 'win32')) {
              matchedTarget = cmdMatched;
            }
          }
        }
        if (!matchedTarget) continue;
        if (useRealBundleCheck && !verifiedApps.has(matchedTarget.appPath)) {
          try {
            await inspectBundle(matchedTarget.appPath);
            verifiedApps.add(matchedTarget.appPath);
          } catch {
            continue;
          }
        }
        const csrfToken = proc.csrfToken?.trim() || extractCsrfTokenFromCommand(proc.cmdLine || '');
        if (!csrfToken) continue;
        const ports = Array.from(new Set((proc.ports ?? []).filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535)));
        if (ports.length === 0) continue;
        const resolved = await this.probeEndpointPort(proc.pid, csrfToken, ports);
        if (resolved) {
          this.cachedEndpoint = resolved;
          return resolved;
        }
      }
      this.cachedEndpoint = null;
      return null;
    }

    try {
      const { stdout: psOut } = await this.execFileImpl('/bin/ps', ['-ax', '-ww', '-o', 'pid=,args='], {
        timeout: 3000,
        maxBuffer: 16 * 1024 * 1024,
      });
      const candidates = collectLanguageServerCandidates(psOut, this.target);
      for (const candidate of candidates) {
        let csrfToken = extractCsrfTokenFromCommand(candidate.cmd);
        if (!csrfToken) {
          try {
            const { stdout: envOut } = await this.execFileImpl(
              '/bin/ps',
              ['-E', '-p', String(candidate.pid), '-ww', '-o', 'args='],
              { timeout: 3000, maxBuffer: 16 * 1024 * 1024 }
            );
            csrfToken = extractCsrfTokenFromPsEnv(envOut, candidate.cmd);
          } catch {
            csrfToken = null;
          }
        }
        if (!csrfToken) continue;
        const ports = (await resolveVerifiedLanguageServerPorts(candidate.pid, candidate.appPath)) ?? [];
        if (ports.length === 0) continue;
        const resolved = await this.probeEndpointPort(candidate.pid, csrfToken, ports);
        if (resolved) {
          this.cachedEndpoint = resolved;
          return resolved;
        }
      }
    } catch {
      // 忽略探查异常
    }
    this.cachedEndpoint = null;
    return null;
  }

  private async callRpc(path: string, payload: object): Promise<any> {
    const endpoint = await this.resolveConversationEndpoint();
    if (!endpoint) {
      throw new Error('Antigravity language server is not reachable');
    }
    const body = JSON.stringify(payload);
    try {
      return await this.rpcFetchImpl(
        endpoint.protocol,
        endpoint.port,
        path,
        endpoint.csrfToken,
        body,
        4000,
        this.buildHeaders(endpoint.csrfToken)
      );
    } catch (err) {
      this.cachedEndpoint = null;
      const retried = await this.resolveConversationEndpoint();
      if (!retried) throw err;
      return this.rpcFetchImpl(
        retried.protocol,
        retried.port,
        path,
        retried.csrfToken,
        body,
        4000,
        this.buildHeaders(retried.csrfToken)
      );
    }
  }

  private async fetchLiveTrajectoryMeta(): Promise<Map<string, LiveTrajectoryMeta>> {
    const metaMap = new Map<string, LiveTrajectoryMeta>();
    try {
      const res = await this.callRpc(lsRpcPath(LS_RPC_METHODS.GET_ALL_CASCADE_TRAJECTORIES), {});
      const summaries = res && res.trajectorySummaries;
      if (summaries && typeof summaries === 'object') {
        for (const [id, info] of Object.entries<any>(summaries)) {
          const st = String((info && info.status) || '');
          const ann = info && info.annotations && typeof info.annotations === 'object' ? info.annotations : null;
          const annotationsTitle = ann && typeof ann.title === 'string' ? ann.title.trim() : '';
          const rawSummary =
            info && typeof info.summary === 'string' && info.summary.trim()
              ? info.summary.trim()
              : info && typeof info.title === 'string' && info.title.trim()
                ? info.title.trim()
                : '';
          const lastModifiedTime =
            info && typeof info.lastModifiedTime === 'string' ? info.lastModifiedTime : '';
          metaMap.set(id, {
            isRunning: st.includes('RUNNING'),
            summary: rawSummary,
            lastModifiedTime,
            annotationsTitle,
            pinned: ann && typeof ann.pinned === 'boolean' ? ann.pinned : undefined,
            archived: ann && typeof ann.archived === 'boolean' ? ann.archived : undefined,
          });
        }
      }
    } catch {
      // 运行态增强失败时回退使用数据库记录状态
    }
    return metaMap;
  }

  private applyOverrides(
    conv: WorkspaceConversation,
    liveMetaMap: ReadonlyMap<string, LiveTrajectoryMeta>
  ): WorkspaceConversation {
    const ov = this.annotationOverrides.get(conv.id);
    const live = liveMetaMap.get(conv.id);
    const isRunning = live ? live.isRunning : conv.isRunning;
    const isPlaceholderTitle = !conv.title || conv.title === conv.id;
    const resolvedTitle =
      ov && ov.title !== undefined
        ? ov.title
        : live && live.annotationsTitle
          ? live.annotationsTitle
          : isPlaceholderTitle && live && live.summary
            ? live.summary
            : conv.title;
    const resolvedSummary = !conv.summary && live && live.summary ? live.summary : conv.summary;
    const liveUpdateMs = live && live.lastModifiedTime ? parseTimestampMs(live.lastModifiedTime) : 0;
    const useLiveUpdate = liveUpdateMs > conv.updateTimeMs;
    const resolvedPinned =
      ov && ov.pinned !== undefined
        ? ov.pinned
        : live && live.pinned !== undefined
          ? live.pinned
          : conv.pinned;
    const resolvedArchived =
      ov && ov.archived !== undefined
        ? ov.archived
        : live && live.archived !== undefined
          ? live.archived
          : conv.archived;
    return {
      ...conv,
      title: resolvedTitle,
      summary: resolvedSummary,
      isRunning,
      pinned: resolvedPinned,
      archived: resolvedArchived,
      runState: isRunning ? 'RUN_STATE_RUNNING' : live ? 'RUN_STATE_IDLE' : conv.runState,
      ...(useLiveUpdate && live ? { updateTime: live.lastModifiedTime, updateTimeMs: liveUpdateMs } : {}),
    };
  }

  private getArchivedConversationIds(db: DatabaseSync): Set<string> {
    const now = Date.now();
    if (this.archivedCache && this.archivedCache.expiresAtMs > now) {
      return this.archivedCache.ids;
    }
    const ids = new Set<string>();
    try {
      const rows = db.prepare('SELECT DISTINCT conversation_id FROM conversations_fts WHERE archived != 0').all() as Array<{ conversation_id?: unknown }>;
      for (const r of rows) {
        if (typeof r?.conversation_id === 'string' && r.conversation_id) {
          ids.add(r.conversation_id);
        }
      }
    } catch {}
    this.archivedCache = { ids, expiresAtMs: now + 5000 };
    return ids;
  }

  private async listConversationsFromSqlite(options: {
    projectId: string;
    projectIds: string[];
    pageSize: number;
    offset: number;
    includeArchived: boolean;
    onlyArchived?: boolean;
  }): Promise<{ conversations: WorkspaceConversation[]; hasMore: boolean } | null> {
    if (!existsSync(this.summariesDbPath)) return null;
    let db: DatabaseSync | undefined;
    try {
      const { DatabaseSync: SqliteDatabaseSync } = await import('node:sqlite');
      db = new SqliteDatabaseSync(this.summariesDbPath, { readOnly: true, timeout: 1000 });
      const onlyArchived = options.onlyArchived === true;
      const includeArchived = onlyArchived || options.includeArchived === true;
      const archivedIds = this.getArchivedConversationIds(db);
      const liveMetaMap = await this.fetchLiveTrajectoryMeta();
      const effectiveArchivedIds = new Set<string>(archivedIds);
      for (const [id, live] of liveMetaMap) {
        if (live.archived === true) effectiveArchivedIds.add(id);
        else if (live.archived === false) effectiveArchivedIds.delete(id);
      }
      for (const [id, ov] of this.annotationOverrides) {
        if (ov.archived === true) effectiveArchivedIds.add(id);
        else if (ov.archived === false) effectiveArchivedIds.delete(id);
      }

      if (onlyArchived && effectiveArchivedIds.size === 0) {
        let hasPendingArchivedRecent = false;
        const recentCheckIds = options.projectIds.length > 0 ? options.projectIds : [options.projectId];
        for (const pid of recentCheckIds) {
          const recent = this.recentCreatedByProject.get(pid);
          if (!recent) continue;
          for (const item of recent) {
            if (this.applyOverrides(item, liveMetaMap).archived) {
              hasPendingArchivedRecent = true;
              break;
            }
          }
          if (hasPendingArchivedRecent) break;
        }
        if (!hasPendingArchivedRecent) {
          return { conversations: [], hasMore: false };
        }
      }

      const isUnassigned = options.projectId === UNASSIGNED_PROJECT_ID;
      const targetIds = options.projectIds.length > 0 ? options.projectIds.slice(0, 200) : [options.projectId];
      const whereClause = isUnassigned
        ? `parent_conversation_id = '' AND (project_id = ? OR project_id = '' OR project_id = 'default-cli-project')`
        : targetIds.length === 1
          ? `parent_conversation_id = '' AND project_id = ?`
          : `parent_conversation_id = '' AND project_id IN (${targetIds.map(() => '?').join(', ')})`;

      const includeOnlyIds = onlyArchived && effectiveArchivedIds.size > 0 && effectiveArchivedIds.size <= 400
        ? [...effectiveArchivedIds]
        : [];
      const excludeArchivedIds = !includeArchived && effectiveArchivedIds.size > 0 && effectiveArchivedIds.size <= 400
        ? [...effectiveArchivedIds]
        : [];
      const archivedFilterClause = includeOnlyIds.length > 0
        ? ` AND conversation_id IN (${includeOnlyIds.map(() => '?').join(', ')})`
        : excludeArchivedIds.length > 0
          ? ` AND conversation_id NOT IN (${excludeArchivedIds.map(() => '?').join(', ')})`
          : '';
      const filterIds = includeOnlyIds.length > 0 ? includeOnlyIds : excludeArchivedIds;

      const sql = `
        SELECT
          conversation_id,
          title,
          preview,
          project_id,
          status,
          not_fully_idle,
          last_modified_time
        FROM conversation_summaries
        WHERE ${whereClause}${archivedFilterClause}
        ORDER BY
          CASE WHEN status = 'CASCADE_RUN_STATUS_RUNNING' OR not_fully_idle = 1 THEN 0 ELSE 1 END ASC,
          last_modified_time DESC
        LIMIT ? OFFSET ?
      `;
      const queryParams: Array<string | number> = isUnassigned
        ? [options.projectId, ...filterIds, options.pageSize + 1, options.offset]
        : [...targetIds, ...filterIds, options.pageSize + 1, options.offset];
      const rows = db.prepare(sql).all(...queryParams) as Array<Record<string, any>>;
      const hasMore = rows.length > options.pageSize;
      const sliced = hasMore ? rows.slice(0, options.pageSize) : rows;
      const persistedIds = new Set<string>();
      const conversations: WorkspaceConversation[] = [];
      for (const row of sliced) {
        const id = String(row.conversation_id || '').trim();
        if (!id) continue;
        persistedIds.add(id);
        const rawStatus = String(row.status || '');
        const isRunning = rawStatus.includes('RUNNING') || Number(row.not_fully_idle) === 1;
        const summary = String(row.preview || '').trim();
        const title = String(row.title || '').trim() || summary || id;
        const updateTime = String(row.last_modified_time || '');
        const base: WorkspaceConversation = {
          id,
          projectId: String(row.project_id || '').trim() || UNASSIGNED_PROJECT_ID,
          title,
          summary,
          runState: isRunning ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE',
          isRunning,
          pinned: false,
          starred: false,
          archived: effectiveArchivedIds.has(id),
          createTime: updateTime,
          updateTime,
          updateTimeMs: parseTimestampMs(updateTime),
        };
        const merged = this.applyOverrides(base, liveMetaMap);
        if (onlyArchived && !merged.archived) continue;
        if (!includeArchived && merged.archived) continue;
        conversations.push(merged);
      }

      // 首页合入刚创建尚未落盘进 SQLite 的会话；已落盘到 SQLite 的会话（含被归档过滤者）及时从内存队列清理，避免回退为建会话时的 ID 占位快照
      if (options.offset === 0) {
        const idsToCheck = targetIds.length > 0 ? targetIds : [options.projectId];
        const unconfirmedIds = new Set<string>();
        for (const pid of idsToCheck) {
          const recent = this.recentCreatedByProject.get(pid);
          if (!recent || recent.length === 0) continue;
          for (const item of recent) {
            if (!persistedIds.has(item.id)) {
              unconfirmedIds.add(item.id);
            }
          }
        }
        if (unconfirmedIds.size > 0) {
          const probeIds = [...unconfirmedIds].slice(0, 200);
          try {
            const foundRows = db
              .prepare(`SELECT conversation_id FROM conversation_summaries WHERE conversation_id IN (${probeIds.map(() => '?').join(', ')})`)
              .all(...probeIds) as Array<{ conversation_id?: unknown }>;
            for (const fr of foundRows) {
              if (typeof fr.conversation_id === 'string' && fr.conversation_id) {
                persistedIds.add(fr.conversation_id);
              }
            }
          } catch {}
        }

        const existingIds = new Set(conversations.map((c) => c.id));
        for (const pid of idsToCheck) {
          const recent = this.recentCreatedByProject.get(pid);
          if (!recent || recent.length === 0) continue;
          const remaining: WorkspaceConversation[] = [];
          for (const item of recent) {
            if (persistedIds.has(item.id)) {
              continue;
            }
            remaining.push(item);
            if (existingIds.has(item.id)) continue;
            const mergedRecent = this.applyOverrides(item, liveMetaMap);
            if (onlyArchived && !mergedRecent.archived) continue;
            if (!includeArchived && mergedRecent.archived) continue;
            existingIds.add(item.id);
            conversations.unshift(mergedRecent);
          }
          if (remaining.length > 0) {
            this.recentCreatedByProject.set(pid, remaining);
          } else {
            this.recentCreatedByProject.delete(pid);
          }
        }
      }

      return {
        conversations: sortWorkspaceConversations(conversations),
        hasMore,
      };
    } catch {
      return null;
    } finally {
      try {
        db?.close();
      } catch {}
    }
  }

  public async listConversationsPage(options: {
    projectId: string;
    projectIds?: string[];
    pageSize?: number;
    pageToken?: string;
    includeArchived?: boolean;
    onlyArchived?: boolean;
  }): Promise<WorkspaceConversationPage> {
    const projectId = typeof options.projectId === 'string' && options.projectId.trim()
      ? options.projectId.trim()
      : UNASSIGNED_PROJECT_ID;
    const rawPageSize = Number(options.pageSize ?? DEFAULT_CONVERSATION_PAGE_SIZE);
    const pageSize = Number.isFinite(rawPageSize)
      ? Math.max(1, Math.min(MAX_CONVERSATION_PAGE_SIZE, Math.round(rawPageSize)))
      : DEFAULT_CONVERSATION_PAGE_SIZE;
    const pageToken = typeof options.pageToken === 'string' ? options.pageToken.trim() : '';
    const onlyArchived = options.onlyArchived === true;
    const includeArchived = onlyArchived || options.includeArchived === true;

    // 1. 若本地存在 conversation_summaries.db（未被外部 RPC mock 接管，或调用方显式指定了 summariesDbPath），优先走毫秒级 SQLite 参数化分页
    if ((this.rpcFetchImpl === localRpcFetch || this.hasExplicitSummariesDbPath) && existsSync(this.summariesDbPath)) {
      let offset = 0;
      if (pageToken.startsWith(SQLITE_OFFSET_TOKEN_PREFIX)) {
        const parsedOffset = Number.parseInt(pageToken.slice(SQLITE_OFFSET_TOKEN_PREFIX.length), 10);
        if (Number.isSafeInteger(parsedOffset) && parsedOffset >= 0) offset = parsedOffset;
      }
      const projectIds = await this.resolveAliasProjectIds(projectId, options.projectIds);
      const sqliteRes = await this.listConversationsFromSqlite({
        projectId,
        projectIds,
        pageSize,
        offset,
        includeArchived,
        onlyArchived,
      });
      if (sqliteRes) {
        const nextPageToken = sqliteRes.hasMore ? `${SQLITE_OFFSET_TOKEN_PREFIX}${offset + pageSize}` : '';
        const autoSelectedConversationId = offset === 0 ? pickAutoSelectedConversation(sqliteRes.conversations) : null;
        return {
          projectId,
          conversations: sqliteRes.conversations,
          nextPageToken,
          autoSelectedConversationId,
        };
      }
    }

    // 2. 回退至官方 ConversationService/ListConversations RPC 分页
    const emptyLiveMeta = new Map<string, LiveTrajectoryMeta>();
    const normalized: WorkspaceConversation[] = [];
    let currentToken = pageToken && !pageToken.startsWith(SQLITE_OFFSET_TOKEN_PREFIX) ? pageToken : '';
    let nextPageToken = '';
    const maxRpcPages = onlyArchived ? 5 : 1;

    for (let attempt = 0; attempt < maxRpcPages; attempt++) {
      const reqBody: Record<string, unknown> = {
        projectId,
        pageSize,
        includeArchived,
      };
      if (currentToken) {
        reqBody.pageToken = currentToken;
      }

      const res = await this.callRpc(conversationRpcPath(CONVERSATION_RPC_METHODS.LIST_CONVERSATIONS), reqBody);
      const rawList = Array.isArray(res?.conversations) ? res.conversations : [];
      for (const item of rawList) {
        const conv = normalizeConversationRecord(item);
        if (!conv) continue;
        const merged = this.applyOverrides(conv, emptyLiveMeta);
        if (onlyArchived && !merged.archived) continue;
        if (!includeArchived && merged.archived) continue;
        normalized.push(merged);
      }
      nextPageToken = typeof res?.nextPageToken === 'string' ? res.nextPageToken : '';
      if (!onlyArchived || normalized.length >= pageSize || !nextPageToken) {
        break;
      }
      currentToken = nextPageToken;
    }

    const sorted = sortWorkspaceConversations(normalized);
    if (!pageToken && sorted.length > 0) {
      let maxTs = 0;
      for (const conv of sorted) {
        if (conv.updateTimeMs > maxTs) maxTs = conv.updateTimeMs;
      }
      if (maxTs > 0) {
        const idsToRecord = Array.isArray(options.projectIds) && options.projectIds.length > 0
          ? [projectId, ...options.projectIds]
          : [projectId];
        this.recordProjectActivity(idsToRecord, maxTs);
      }
    }
    const autoSelectedConversationId = !pageToken ? pickAutoSelectedConversation(sorted) : null;

    return {
      projectId,
      conversations: sorted,
      nextPageToken,
      autoSelectedConversationId,
    };
  }

  public async createConversation(options: {
    projectId: string;
    title?: string;
    model?: string;
  }): Promise<WorkspaceConversation> {
    const projectId = typeof options.projectId === 'string' && options.projectId.trim()
      ? options.projectId.trim()
      : UNASSIGNED_PROJECT_ID;
    const reqBody: Record<string, unknown> = {
      projectId,
    };
    if (typeof options.title === 'string' && options.title.trim()) {
      reqBody.title = options.title.trim();
    }
    if (typeof options.model === 'string' && options.model.trim()) {
      reqBody.model = options.model.trim();
    }
    const res = await this.callRpc(conversationRpcPath(CONVERSATION_RPC_METHODS.CREATE_CONVERSATION), reqBody);
    const created = normalizeConversationRecord(res?.conversation ?? res);
    if (!created) {
      throw new Error('Failed to create conversation');
    }
    const list = this.recentCreatedByProject.get(projectId) ?? [];
    list.unshift(created);
    this.recentCreatedByProject.set(projectId, list.slice(0, 10));
    const activityMs = created.updateTimeMs > 0 ? created.updateTimeMs : Date.now();
    this.recordProjectActivity([projectId, created.projectId], activityMs);
    return created;
  }

  public async updateConversation(options: {
    conversationId: string;
    annotations: {
      title?: string;
      pinned?: boolean;
      archived?: boolean;
      starred?: boolean;
    };
  }): Promise<WorkspaceConversation> {
    const conversationId = typeof options.conversationId === 'string' ? options.conversationId.trim() : '';
    if (!conversationId) {
      throw new Error('conversationId is required');
    }
    const res = await this.callRpc(conversationRpcPath(CONVERSATION_RPC_METHODS.UPDATE_CONVERSATION), {
      conversationId,
      annotations: options.annotations,
    });
    const updated = normalizeConversationRecord(res?.conversation ?? res);
    if (!updated) {
      throw new Error('Failed to update conversation');
    }
    this.archivedCache = null;
    const prevOv = this.annotationOverrides.get(conversationId) ?? {};
    this.annotationOverrides.set(conversationId, {
      ...prevOv,
      ...(typeof options.annotations.title === 'string' ? { title: options.annotations.title } : {}),
      ...(typeof options.annotations.pinned === 'boolean' ? { pinned: options.annotations.pinned } : {}),
      ...(typeof options.annotations.archived === 'boolean' ? { archived: options.annotations.archived } : {}),
    });
    for (const [pid, list] of this.recentCreatedByProject) {
      const idx = list.findIndex((c) => c.id === conversationId);
      if (idx !== -1) {
        const nextList = [...list];
        const prevItem = nextList[idx]!;
        nextList[idx] = {
          ...prevItem,
          ...(updated.title && updated.title !== updated.id ? { title: updated.title } : {}),
          ...(typeof options.annotations.title === 'string' ? { title: options.annotations.title } : {}),
          pinned: updated.pinned,
          archived: updated.archived,
        };
        this.recentCreatedByProject.set(pid, nextList);
      }
    }
    return updated;
  }
}
